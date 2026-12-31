import { randomUUID } from "node:crypto";
import { NO_MISTAKES_REVIEW_WORKFLOW_ID } from "@shared/builtin-workflow.ts";
import {
  REPO_SETUP_TASK_LABEL,
  repoSetupTaskIntent,
  repoSetupTaskTitle,
  type RepoSetupRefusalKind,
} from "@shared/repo-setup.ts";
import { taskDefaultWorkflowId } from "@shared/task.ts";
import type { Task } from "@shared/types.ts";
import { openDb } from "../db.ts";
import { resolveTaskAgent } from "../harnesses.ts";
import { stampTaskOrigin } from "../home-dispatch/drafts.ts";
import { checkRepositorySetup, type RepositorySetupCheckOptions } from "../shaping/builtin/repository-files.ts";
import type { skillInvocationForAgent } from "../skills/invoke.ts";
import { prepareTaskRepositories } from "../task-repository-preparation.ts";
import type { TaskManager } from "../tasks.ts";
import { builtinWorkflowDefaults, getWorkflowPolicy } from "../workflows/config.ts";
import type { WorkflowEngineRouter } from "../workflow-engines/index.ts";
import { repoSetupSkillInvocation, withRepoSetupLock } from "./guards.ts";
import { findPreviousSetupRun, type FindPreviousSetupRunOptions } from "./open-pr.ts";
import type { RepoSetupRepo } from "./state.ts";

/**
 * The one setup task filer (`docs/repo-setup.md`, "The setup task"; plan 4.3 steps 1 to 6),
 * behind both Starts: `POST /api/repos/setup` and `POST /dispatch/repo-setup`. The only writer of
 * `repo_setup_tasks`, and the only repository setup module that imports `TaskManager`.
 */

/** Where a Start came from. A home session's task is stamped with its origin. */
export type RepoSetupFilerOrigin =
  | { surface: "dashboard" }
  | { surface: "home-session"; repoRoot: string | null; sessionId: string };

export type RepoSetupWorkflowReader = Pick<WorkflowEngineRouter, "facts" | "launchBlock">;

export interface RepoSetupFilerDeps {
  tasks: Pick<TaskManager, "create" | "dispatch" | "prepareCreationPolicy">;
  workflows?: RepoSetupWorkflowReader | undefined;
  /** Emits `repo_setup_changed` for the repository once a task is filed. */
  announce: (repoKey: string) => void;
  /** The pull request lookup's runner and deadline: the tests' fake `gh`. */
  lookup?: Pick<FindPreviousSetupRunOptions, "run" | "timeoutMs">;
  check?: RepositorySetupCheckOptions;
  resolveSkill?: typeof skillInvocationForAgent;
  /** Test hooks at the two points a stop or a change between steps matters. */
  hooks?: {
    /** After the reservation row, before `create`. */
    beforeCreate?: () => void | Promise<void>;
    /** After `create`, before the dispatch door. Returning `"stop"` ends the filing there. */
    beforeDispatch?: (task: Task) => void | "stop" | Promise<void | "stop">;
  };
}

/** The filer's answer, which both routes serialize the same way (`choice.ts`). */
export type RepoSetupFileResult =
  | { kind: "filed"; task: Task; held: string | null }
  | { kind: "existing"; task: Task }
  | { kind: "refused"; status: 409 | 503; refusal: RepoSetupRefusalKind; error: string; url?: string };

const refuse = (status: 409 | 503, refusal: RepoSetupRefusalKind, error: string, url?: string): RepoSetupFileResult =>
  ({ kind: "refused", status, refusal, error, ...(url ? { url } : {}) });

/**
 * The workflow a setup task arms: the operator's `ship` default when its current version has a
 * Pull Request action, and otherwise the built-in No-Mistakes Review of the engine tasks use by
 * default, so every setup task has the action that opens its draft pull request.
 */
export function repoSetupWorkflowId(workflows: RepoSetupFilerDeps["workflows"]): string {
  const builtins = builtinWorkflowDefaults();
  const shipped = builtins.kinds.ship ?? NO_MISTAKES_REVIEW_WORKFLOW_ID;
  const configured = taskDefaultWorkflowId("ship", getWorkflowPolicy().kindWorkflowDefaults, builtins);
  if (!configured || configured === shipped || !workflows) return shipped;
  return workflows.facts(configured)?.opensPullRequest ? configured : shipped;
}

/**
 * File one setup task for a repository, and with `start` dispatch it, in plan 4.3's order: the
 * first step that answers decides.
 *
 * 1. The check: `not-applicable` (409), `error` (503), no commit yet (409 `no-commits`).
 * 2. Already set up (409 `set-up`), even while a setup task is open.
 * 3-4. `findPreviousSetupRun`: an open setup task is `existing`; an open previous-run pull request
 *    409 `open-pr`; a lookup that cannot answer, or no GitHub origin, 503.
 * 5. The setup skill gate (503 with its fix), and the workflow's own launch block.
 * 6. Reserve the `repo_setup_tasks` row, then create the `ship` backlog task under that id. A
 *    failed `create` leaves an unused reservation and answers 503 with no task.
 *
 * Everything from step 1 to the dispatch door's answer runs under the repository's lock, so two
 * Starts for one repository run one after the other and the second is decided by the state the
 * first left. The door starts the launch detached, and its recheck takes the lock after this
 * filing releases it.
 */
export function fileRepoSetupTask(
  input: { repo: RepoSetupRepo; origin: RepoSetupFilerOrigin; start: boolean },
  deps: RepoSetupFilerDeps,
): Promise<RepoSetupFileResult> {
  return withRepoSetupLock(input.repo.key, () => fileUnderLock(input, deps));
}

async function fileUnderLock(
  { repo, origin, start }: { repo: RepoSetupRepo; origin: RepoSetupFilerOrigin; start: boolean },
  deps: RepoSetupFilerDeps,
): Promise<RepoSetupFileResult> {
  const check = await checkRepositorySetup(repo.path, deps.check ?? {});
  if (check.state === "not-applicable") return refuse(409, "not-applicable", "this directory is not a git checkout Mission Control can read");
  if (check.state === "error") return refuse(503, "unavailable", check.reason);
  if (check.state === "needed" && check.baseOid === null) return refuse(409, "no-commits", "this repository has no commits yet");
  if (check.state === "set-up") return refuse(409, "set-up", "this repository is already set up for agents");

  const previous = await findPreviousSetupRun(repo, deps.lookup ?? {});
  if (previous.kind === "existing") return { kind: "existing", task: previous.task };
  if (previous.kind === "open") return refuse(409, "open-pr", "an earlier agent setup pull request is still open", previous.url);
  if (previous.kind === "unknown") return refuse(503, "unavailable", previous.reason);

  const agent = resolveTaskAgent("ship", undefined);
  const invocation = repoSetupSkillInvocation(agent, deps.resolveSkill);
  if (!invocation.ok) return refuse(503, "unavailable", invocation.message);
  const workflowId = repoSetupWorkflowId(deps.workflows);
  if (!deps.workflows) return refuse(503, "unavailable", "the workflow manager is not running");
  const workflowBlock = deps.workflows.launchBlock(
    workflowId,
    start ? { agent, repoRoot: repo.path } : undefined,
  );
  if (workflowBlock) return refuse(503, "unavailable", workflowBlock.message);

  const prepared = await prepareTaskRepositories({ primary: repo.path, extras: [], kind: "ship", agent, shortNameSelectors: "none" });
  if (!prepared.ok) return refuse(503, "unavailable", prepared.error);
  let policy;
  try {
    policy = deps.tasks.prepareCreationPolicy({ kind: "ship", workflowId });
  } catch (error) {
    return refuse(503, "unavailable", error instanceof Error ? error.message : String(error));
  }

  // Reserve first: no setup task exists without its row. A stop between the two writes leaves an
  // unused reservation, which contributes nothing to any later lookup.
  const id = randomUUID();
  openDb().prepare("INSERT INTO repo_setup_tasks (task_id, repo_root, filed_at) VALUES (?, ?, ?)").run(id, repo.key, Date.now());
  let task: Task;
  try {
    await deps.hooks?.beforeCreate?.();
    task = deps.tasks.create({
      repoRoot: prepared.repoRoot,
      intent: repoSetupTaskIntent({ repoName: repo.name, invocation: invocation.command }),
      title: repoSetupTaskTitle(repo.name),
      kind: "ship",
      agent,
      labels: [REPO_SETUP_TASK_LABEL],
      workflowId,
      enabled: false,
      backlog: true,
    }, { id }, undefined, policy);
  } catch (error) {
    return refuse(503, "unavailable", `the setup task could not be created: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (origin.surface === "home-session") stampTaskOrigin(task.id, "home-session", origin.repoRoot, origin.sessionId);
  deps.announce(repo.key);
  if ((await deps.hooks?.beforeDispatch?.(task)) === "stop" || !start) return { kind: "filed", task, held: null };

  // The door answers synchronously: a launch it holds (the launch hold, the skill gate) leaves the
  // task in the backlog, and Start still answers `filed`, naming the hold.
  const door = await deps.tasks.dispatch(task.id, { overrideDisabled: true })
    .catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error), task: undefined }));
  const current = door.task ?? task;
  return { kind: "filed", task: current, held: door.ok ? null : door.error ?? "it could not be started" };
}
