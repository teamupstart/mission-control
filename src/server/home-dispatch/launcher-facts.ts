import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Handler } from "hono";
import { kindAfterWork } from "@shared/after-work.ts";
import { repoAllowlisted } from "@shared/allowlist.ts";
import { UNAVAILABLE_WORKFLOW_LABEL } from "@shared/dispatch-options.ts";
import { effortPickerLevels } from "@shared/harness-capabilities.ts";
import {
  HomeDispatchLauncherChoicesRequestSchema,
  HomeDispatchLauncherReposRequestSchema,
  HomeDispatchLauncherTrustRequestSchema,
  type HomeDispatchLauncherChoicesResponse,
  type HomeDispatchLauncherRepo,
  type HomeDispatchLauncherReposResponse,
  type HomeDispatchLauncherTrustResponse,
} from "@shared/home-dispatch.ts";
import type { RunRequest } from "@shared/home-dispatch-run.ts";
import { TASK_KIND_INFO, hasReviewableDiff } from "@shared/task.ts";
import { parseBody } from "../http-body.ts";
import { resolveRepoRoot } from "../repos.ts";
import { existingWriterBroadEntryRefusal } from "../trust/folder-validation.ts";
import { getWorkflowPolicy } from "../workflows/config.ts";
import { repoNameOf } from "./inbox.ts";
import { runnableLauncherAgents } from "./launch-choices.ts";
import { liveRunFacts, planRun } from "./run.ts";
import { requireHomeSession } from "./sessions.ts";
import { changeRepositoryTrust } from "./trust.ts";
import type { HomeDispatchDeps, HomeDispatchHandler } from "./stub.ts";

// What the step launcher asks the daemon, all under `/dispatch/`: the Repo step's nearby list, the
// kind's After work / Model / Effort choices, and the two trust changes. Each answer is read from the
// rules `POST /dispatch/run` applies (`planRun`'s facts, `liveDeliveryLaunchBlock`'s trust test) and
// from the policy as it stands, so the launcher never keeps a second copy of a default.

/** The most checkouts one Repo step lists, so a folder of thousands stays a short, scannable list. */
export const NEARBY_REPOS_MAX = 50;

const isDirectory = (path: string): boolean => {
  try { return statSync(path).isDirectory(); } catch { return false; }
};

/** A git checkout: a `.git` directory, or the `.git` file a linked worktree and a submodule hold. */
const isCheckout = (dir: string): boolean => {
  try { lstatSync(join(dir, ".git")); return true; } catch { return false; }
};

const realPath = (path: string): string => {
  try { return realpathSync.native(path); } catch { return path; }
};

/** One list entry. The guard is the one `mctl trust` and auto-trust ask, so a refused folder is never grantable. */
function repoEntry(path: string, allowlist: readonly string[]): HomeDispatchLauncherRepo {
  const refusal = existingWriterBroadEntryRefusal(path);
  return {
    name: repoNameOf(path) ?? path,
    path,
    trusted: refusal === null && repoAllowlisted(path, path, allowlist),
    refusal,
  };
}

/** The checkouts directly inside `folder`: visible, sorted by name, each at most one level down. */
function checkoutsIn(folder: string): string[] {
  let names: string[];
  try { names = readdirSync(folder); } catch { return []; }
  return names
    .filter((name) => !name.startsWith("."))
    .sort((a, b) => a.localeCompare(b, "en"))
    .map((name) => join(folder, name))
    .filter((path) => isDirectory(path) && isCheckout(path));
}

/**
 * The Repo step's list for a working directory. Inside a repository: that repository (`current`) and
 * its sibling checkouts in the parent folder. Elsewhere: the checkouts directly inside the folder.
 */
export async function nearbyRepos(cwd: string, allowlist: readonly string[]): Promise<HomeDispatchLauncherReposResponse> {
  const root = await resolveRepoRoot(cwd);
  const folder = root === null ? cwd : dirname(root);
  const here = root === null ? null : realPath(root);
  const siblings = checkoutsIn(folder).filter((path) => realPath(path) !== here);
  return {
    current: root === null ? null : repoEntry(root, allowlist),
    nearby: siblings.slice(0, NEARBY_REPOS_MAX).map((path) => repoEntry(path, allowlist)),
    truncated: siblings.length > NEARBY_REPOS_MAX,
  };
}

export const launcherReposHandler: HomeDispatchHandler = (deps): Handler => async (c) => {
  const parsed = await parseBody(c, HomeDispatchLauncherReposRequestSchema);
  if (!parsed.ok) return parsed.res;
  const home = requireHomeSession(deps, parsed.data.sessionId);
  if (!home.ok) return c.json({ error: home.refusal.reason }, home.refusal.status);
  return c.json(await nearbyRepos(parsed.data.cwd, getWorkflowPolicy().repoAllowlist));
};

/** Whether a published workflow's current version delivers Live, as `dispatchWorkflowBlock` reads it. */
function workflowNeedsLive(deps: HomeDispatchDeps, id: string): boolean {
  const detail = deps.workflows?.get(id);
  const current = detail?.versions.find((version) => version.id === detail.workflow.currentVersionId);
  return current?.bindingDefaults.deliveryMode === "live";
}

/** The choices for a kind: `planRun`'s own facts, so what is offered is what a run accepts. */
export async function launcherChoices(deps: HomeDispatchDeps, kind: HomeDispatchLauncherChoicesResponse["kind"]): Promise<HomeDispatchLauncherChoicesResponse> {
  const facts = await liveRunFacts(deps);
  const applies = hasReviewableDiff(kind);
  const defaultId = kindAfterWork(kind, facts.configured, facts.planStorage);
  const known = new Set(facts.workflows.map((workflow) => workflow.id));
  const afterWork = !applies ? [] : [
    ...(defaultId !== null && !known.has(defaultId) ? [{ value: defaultId, label: UNAVAILABLE_WORKFLOW_LABEL, default: true, needsLive: false }] : []),
    ...facts.workflows.map((workflow) => ({ value: workflow.id as string | null, label: workflow.name, default: workflow.id === defaultId, needsLive: workflowNeedsLive(deps, workflow.id) })),
    { value: null, label: "None", default: defaultId === null, needsLive: false },
  ].sort((a, b) => Number(b.default) - Number(a.default));
  const agents = (await runnableLauncherAgents(kind)).map((agent) => {
    const defaultModel = facts.defaultModel(agent.value, kind);
    return {
      value: agent.value,
      label: agent.label,
      defaultModel,
      defaultEfforts: [...effortPickerLevels(agent.value, defaultModel)] as string[],
      defaultEffort: facts.defaultEffort(agent.value, kind, defaultModel),
      models: facts.modelChoices(agent.value).map((model) => ({
        id: model.id,
        label: model.label,
        efforts: [...effortPickerLevels(agent.value, model.id)] as string[],
        defaultEffort: facts.defaultEffort(agent.value, kind, model.id),
      })),
    };
  });
  return {
    kind,
    kindLabel: TASK_KIND_INFO[kind].label,
    afterWorkApplies: applies,
    afterWork,
    agents,
    liveEnabled: getWorkflowPolicy().liveEnabled,
  };
}

export const launcherChoicesHandler: HomeDispatchHandler = (deps): Handler => async (c) => {
  const parsed = await parseBody(c, HomeDispatchLauncherChoicesRequestSchema);
  if (!parsed.ok) return parsed.res;
  const home = requireHomeSession(deps, parsed.data.sessionId);
  if (!home.ok) return c.json({ error: home.refusal.reason }, home.refusal.status);
  const { kind } = parsed.data;
  // A kind a run does not start from here is refused with the sentence `POST /dispatch/run` gives it
  // (`planRun` is the one owner), so the two routes never word the same refusal twice.
  const planned = planRun({ kind, repo: "", prompt: "" } as RunRequest, await liveRunFacts(deps));
  if (!planned.ok) return c.json({ error: planned.refusal.error }, 400);
  return c.json(await launcherChoices(deps, kind));
};

/**
 * `POST /dispatch/launcher/trust`: trusts one repository (never touching Live delivery) or turns
 * Live delivery on (touching nothing else). Applied by the one change `mctl trust` uses, against the
 * policy as it stands. A folder the guard refuses is answered 409 with the guard's sentence.
 */
export const launcherTrustHandler: HomeDispatchHandler = (deps): Handler => async (c) => {
  const parsed = await parseBody(c, HomeDispatchLauncherTrustRequestSchema);
  if (!parsed.ok) return parsed.res;
  const home = requireHomeSession(deps, parsed.data.sessionId);
  if (!home.ok) return c.json({ error: home.refusal.reason }, home.refusal.status);
  const request = parsed.data;
  try {
    if (request.op === "enable-live") {
      const { policy, liveChanged, repoChanged } = changeRepositoryTrust({ op: "enable-live" });
      return c.json({ liveEnabled: policy.liveEnabled, repoTrusted: null, repoChanged, liveChanged } satisfies HomeDispatchLauncherTrustResponse);
    }
    const root = await resolveRepoRoot(request.repo);
    if (root === null) return c.json({ error: `${request.repo} is not in a git repository`, code: "not-a-repo" }, 400);
    const guarded = existingWriterBroadEntryRefusal(root);
    if (guarded) return c.json({ error: guarded, code: "guarded" }, 409);
    const { policy, liveChanged, repoChanged } = changeRepositoryTrust({ op: "grant", repo: root, enableLive: false });
    return c.json({ liveEnabled: policy.liveEnabled, repoTrusted: repoAllowlisted(root, root, policy.repoAllowlist), repoChanged, liveChanged } satisfies HomeDispatchLauncherTrustResponse);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error), code: "refused" }, 409);
  }
};
