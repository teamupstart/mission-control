import { basename } from "node:path";
import { parseGitHubRemoteUrl } from "@shared/github-repository.mjs";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import {
  REPO_SETUP_PR_MARKER_LINES,
  REPO_SETUP_SKILL_FIX,
  repoSetupFirstStepBlock,
  repoSetupGitPathspecs,
} from "@shared/repo-setup.ts";
import type { AgentType, Task } from "@shared/types.ts";
import { sourceRef } from "../diff.ts";
import { advertisedRemoteDefault } from "../git/remote-default.ts";
import { skillInvocationForAgent, type RequiredSkillCommand } from "../skills/invoke.ts";
import { run, type RunResult } from "../util/exec.ts";
import { findPreviousSetupRun, repoSetupGitHubOrigin, type FindPreviousSetupRunOptions } from "./open-pr.ts";
import { isRepoSetupTask, repoSetupMergeCommits, repoSetupTaskRepoKey, resolveRepoSetupRepoAsync } from "./state.ts";

export { repoSetupTaskRepoKey } from "./state.ts";

/**
 * What core code calls for a setup task (`docs/repo-setup.md`, "The setup task"): the one
 * per-repository lock, the setup skill gate, the launch recheck and the Pull Request stage
 * checks. Core code calls these as it calls `planDispatchBlock`, and this module never imports
 * `tasks.ts` or `dispatcher.ts`, so there is no import cycle and no second guard mechanism.
 * Every function answers for a setup task only (`isRepoSetupTask`) and is a no-op otherwise.
 */

/** The setup skill's catalog id (FR-03 phase 1, #2170: `skills/setup/SKILL.md`). */
export const REPO_SETUP_SKILL_ID = "setup";

/* ------------------------------------------------------------------------- the lock */

const lockQueues = new Map<string, Promise<void>>();

/**
 * One filing or launch decision at a time per repository, keyed by the `repo_setup_tasks` row's
 * `repo_root` (the main checkout). A plain promise queue like `withRegistrationLock`, and not
 * re-entrant: a Start holds it from its first check through the dispatch door's answer, and the
 * launch that door starts detached takes it again only after the Start releases it.
 */
export function withRepoSetupLock<T>(repoKey: string, operation: () => Promise<T>): Promise<T> {
  const result = (lockQueues.get(repoKey) ?? Promise.resolve()).then(operation);
  const settled = result.then(() => {}, () => {});
  lockQueues.set(repoKey, settled);
  void settled.then(() => { if (lockQueues.get(repoKey) === settled) lockQueues.delete(repoKey); });
  return result;
}

/**
 * Run `operation` under the setup lock when `taskId` is a setup task, and directly otherwise.
 * `TaskManager.requeue` runs inside it, so a requeue lands before or after a Start's or a
 * launch's decision, never between its open-task check and what it decides.
 */
export function withRepoSetupTaskLock<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
  const key = repoSetupTaskRepoKey(taskId);
  return key ? withRepoSetupLock(key, operation) : operation();
}

/* ------------------------------------------------------------------- the skill gate */

/** The setup skill's invocation for a harness that is about to launch, or why it cannot run. */
export function repoSetupSkillInvocation(
  agent: AgentType,
  resolve: typeof skillInvocationForAgent = skillInvocationForAgent,
): RequiredSkillCommand {
  const resolved = resolve(agent, REPO_SETUP_SKILL_ID);
  return resolved.ok ? resolved : { ...resolved, message: resolved.reason === "skills-off" ? REPO_SETUP_SKILL_FIX : `${resolved.message} ${REPO_SETUP_SKILL_FIX}` };
}

/**
 * Why a setup task cannot launch on its harness, or null when it can (and for any other task).
 * The setup skill must be invocable for the task's agent, and the intent filed for it must still
 * carry that agent's invocation: a harness changed since filing would be told to run a skill
 * command another harness speaks.
 */
export function repoSetupDispatchBlock(
  task: Pick<Task, "id" | "agent" | "intent">,
  resolve: typeof skillInvocationForAgent = skillInvocationForAgent,
): string | null {
  if (!isRepoSetupTask(task.id)) return null;
  const invocation = repoSetupSkillInvocation(task.agent, resolve);
  if (!invocation.ok) return invocation.message;
  if (!task.intent.split("\n").some((line) => line.trim() === invocation.command)) {
    return `This agent setup task was filed for another harness, so its setup skill invocation does not match ${AGENT_IDENTITY[task.agent].label}. Cancel it and start agent setup again.`;
  }
  return null;
}

/* --------------------------------------------------------------- the launch recheck */

export interface RepoSetupLaunchDeps extends Pick<FindPreviousSetupRunOptions, "run" | "timeoutMs"> {
  resolveSkill?: typeof skillInvocationForAgent;
}

/** The reason a launch recheck refuses, as it lands on the task's card. */
function launchRefusal(answer: Exclude<Awaited<ReturnType<typeof findPreviousSetupRun>>, { kind: "none" }>): string {
  switch (answer.kind) {
    case "existing":
      return `Agent setup for this repository is already open in "${answer.task.title}", so this setup task did not start.`;
    case "open":
      return `An earlier agent setup pull request is still open: ${answer.url}`;
    case "unknown":
      return `Agent setup did not start: ${answer.reason}.`;
  }
}

/**
 * The launch recheck (plan 4.3, "Again at every launch"), for `Dispatcher.dispatch` before
 * anything is provisioned. Null for any other task. For a setup task it asks the skill gate (the
 * backstop for every door but `TaskManager.dispatch`'s), then `findPreviousSetupRun` with
 * `launching`, inside the repository's lock for the check and decision only. It throws on another
 * open setup task, an open previous-run pull request or `unknown`, so the task lands in `failed`
 * with the reason on its card, and answers the turn-one block on `none`.
 */
export async function repoSetupLaunchRecheck(
  task: Pick<Task, "id" | "agent" | "intent" | "repoRoot">,
  deps: RepoSetupLaunchDeps = {},
): Promise<{ firstStepBlock: string } | null> {
  const key = repoSetupTaskRepoKey(task.id);
  if (!key) return null;
  const gate = repoSetupDispatchBlock(task, deps.resolveSkill);
  if (gate) throw new Error(gate);
  // The lock, the open-task exclusion and the pull request lookup all name the repository the
  // task was filed for. A backlog edit that moved the task to another repository would split them,
  // so such a task is refused rather than launched under the old repository's exclusion.
  const current = await resolveRepoSetupRepoAsync(task.repoRoot);
  if (current.key !== key) {
    throw new Error(`This agent setup task was filed for ${basename(key) || key}, but its repository is now ${current.name}. Cancel it and start agent setup for ${current.name} instead.`);
  }
  return withRepoSetupLock(key, async () => {
    const answer = await findPreviousSetupRun(
      { key, name: basename(key) || key, path: task.repoRoot },
      { launching: task.id, ...(deps.run ? { run: deps.run } : {}), ...(deps.timeoutMs ? { timeoutMs: deps.timeoutMs } : {}) },
    );
    if (answer.kind !== "none") throw new Error(launchRefusal(answer));
    return { firstStepBlock: repoSetupFirstStepBlock(answer.candidates, answer.repository) };
  });
}

/* ------------------------------------------------------------ the Pull Request stage */

export const REPO_SETUP_STAGE_NO_GITHUB = "Agent setup opens its draft pull request on GitHub only; the changes are on the task branch";
export const REPO_SETUP_STAGE_DEFAULT_BRANCH = "Agent setup work reached the default branch without a pull request";
export const REPO_SETUP_STAGE_DEFAULT_UNCONFIRMED = "Agent setup could not confirm the repository's default branch, so no push was asked for";
export const REPO_SETUP_STAGE_PUSH_ELSEWHERE = "Agent setup pushes only to origin's GitHub repository, but origin's push URL names somewhere else, so no push was asked for";
export const REPO_SETUP_STAGE_BRANCH_MOVED = "Agent setup's Pull Request action named a branch the checkout is no longer on, so no push was asked for; run the workflow again to prepare a fresh action";
export const REPO_SETUP_STAGE_NOT_DRAFT = "Agent setup pull request must be a draft";
/** How long the stage keeps asking GitHub whether a setup pull request is a draft before it fails. */
export const REPO_SETUP_DRAFT_READ_WINDOW_MS = 10 * 60_000;

type Runner = (bin: string, args: string[], options: { cwd: string; timeoutMs: number }) => Promise<RunResult>;

export interface RepoSetupStageDeps {
  run?: Runner;
  /** Origin's advertised HEAD branch. A seam for the tests' fake probe. */
  advertisedDefaultBranch?: (checkout: string) => Promise<{ ok: true; branch: string } | { ok: false; reason: string }>;
  /** The local `sourceRef` branch. A seam like the probe. */
  localDefaultBranch?: (checkout: string) => Promise<string | null>;
  /** Origin's GitHub repository (`owner/name`), or null off GitHub. A seam so a test's origin can be local. */
  githubRepository?: (checkout: string, execute: Runner) => Promise<string | null>;
}

const STAGE_TIMEOUT_MS = 20_000;

async function advertisedBranch(checkout: string, execute: Runner): Promise<{ ok: true; branch: string } | { ok: false; reason: string }> {
  const probe = await advertisedRemoteDefault(checkout, (bin, args, options) => execute(bin, args, { cwd: checkout, timeoutMs: options?.timeoutMs ?? STAGE_TIMEOUT_MS }));
  return probe.ok ? { ok: true, branch: probe.value.branch } : { ok: false, reason: probe.reason };
}

async function localBranch(checkout: string): Promise<string | null> {
  const ref = await sourceRef(checkout);
  return ref ? ref.replace(/^origin\//, "") : null;
}

/**
 * Why origin's push destination is not `repository` on GitHub, or null: every URL
 * `git remote get-url --push --all origin` reports (the push URLs when set, else the fetch URL)
 * must be that same GitHub repository. Unreadable fails closed.
 */
async function pushDestinationProblem(checkout: string, repository: string, execute: Runner): Promise<string | null> {
  const result = await execute("git", ["remote", "get-url", "--push", "--all", "origin"], { cwd: checkout, timeoutMs: STAGE_TIMEOUT_MS });
  if (result.code !== 0 || result.outcomeUnknown) return REPO_SETUP_STAGE_PUSH_ELSEWHERE;
  const urls = result.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  if (urls.length === 0) return REPO_SETUP_STAGE_PUSH_ELSEWHERE;
  const elsewhere = urls.some((url) => {
    const identity = parseGitHubRemoteUrl(url);
    return !identity || `${identity.owner}/${identity.repo}`.toLowerCase() !== repository.toLowerCase();
  });
  return elsewhere ? REPO_SETUP_STAGE_PUSH_ELSEWHERE : null;
}

/**
 * The checks before a setup task's Pull Request action is sent, in the order plan 4.3 states
 * them: an `origin` still on GitHub, then the branch the action will name (`branch`, the
 * checkout's own; null on a detached head, which names none) must be neither origin's advertised
 * HEAD branch nor the local `sourceRef` branch. An unanswered remote fails closed. Each refusal
 * fails the stage before any push is asked for.
 */
export async function repoSetupPrePushProblem(
  input: { checkout: string; branch: string | null },
  deps: RepoSetupStageDeps = {},
): Promise<string | null> {
  const execute = deps.run ?? run;
  const origin = await repoSetupGitHubOrigin(input.checkout, { run: execute });
  if (!origin.ok) return REPO_SETUP_STAGE_NO_GITHUB;
  // Where a push actually goes: git lets origin push somewhere other than it fetches from, and
  // may push to several URLs. Every one must be origin's own GitHub repository.
  const pushProblem = await pushDestinationProblem(input.checkout, origin.repository, execute);
  if (pushProblem) return pushProblem;
  const advertised = await (deps.advertisedDefaultBranch ?? ((checkout) => advertisedBranch(checkout, execute)))(input.checkout);
  if (!advertised.ok) return REPO_SETUP_STAGE_DEFAULT_UNCONFIRMED;
  if (!input.branch) return null;
  const local = await (deps.localDefaultBranch ?? localBranch)(input.checkout).catch(() => null);
  const protectedBranches = new Set([advertised.branch, ...(local ? [local] : [])]);
  return protectedBranches.has(input.branch) ? REPO_SETUP_STAGE_DEFAULT_BRANCH : null;
}

/** The heading of the lines a setup task's Pull Request packet carries, which ask for a push. */
export const REPO_SETUP_PACKET_HEADING = "## Agent setup pull request";

/**
 * The lines a setup task's Pull Request action packet carries, whatever the workflow and
 * `alwaysDraftPr`: a draft pull request, the marker lines, and only the task's own branch pushed.
 */
export function repoSetupPacketInstruction(branch: string | null): string {
  const [hidden, visible] = REPO_SETUP_PR_MARKER_LINES;
  return [
    REPO_SETUP_PACKET_HEADING,
    "This is an agent setup task. Create its pull request as a draft (`gh pr create --draft`, or `-F draft=true` through the API), whatever `alwaysDraftPr` says.",
    `Put these two lines in its description: \`${hidden}\` and \`${visible}\`.`,
    branch
      ? `Push only this task's branch \`${branch}\`. Never push the default branch.`
      : "Push only a new branch for this task. Never push the default branch.",
  ].join("\n");
}

/**
 * The pull request policy a session's Pull Request skill reads (`get_pull_request_policy`): for
 * an agent setup task's session `alwaysDraftPr` is true, whatever this machine's preference, so
 * the skill and the packet's draft line agree. Unchanged for every other session.
 */
export function repoSetupPullRequestPolicy<T extends { alwaysDraftPr: boolean }>(policy: T, taskId: string | null | undefined): T {
  return taskId && isRepoSetupTask(taskId) ? { ...policy, alwaysDraftPr: true } : policy;
}

/**
 * The branch a prepared setup Pull Request packet tells the agent to push, read back from the
 * packet itself (the line `repoSetupPacketInstruction` writes), so the send-time check validates
 * exactly what the agent will receive. Null when the packet names no branch (a detached
 * checkout, told to push a new one), undefined when it is not a setup packet.
 */
export function repoSetupPacketBranch(payload: string): string | null | undefined {
  if (!payload.includes(REPO_SETUP_PACKET_HEADING)) return undefined;
  const named = /Push only this task's branch `(.+?)`\. Never push the default branch\./.exec(payload);
  return named ? named[1]! : null;
}

/** Whether a published setup pull request is a draft, by `gh pr view --json isDraft`. */
export async function repoSetupPrIsDraft(url: string, checkout: string, deps: Pick<RepoSetupStageDeps, "run"> = {}): Promise<boolean | null> {
  const result = await (deps.run ?? run)("gh", ["pr", "view", url, "--json", "isDraft"], { cwd: checkout, timeoutMs: STAGE_TIMEOUT_MS });
  if (result.code !== 0 || result.outcomeUnknown) return null;
  try {
    const parsed = JSON.parse(result.stdout) as { isDraft?: unknown };
    return typeof parsed.isDraft === "boolean" ? parsed.isDraft : null;
  } catch {
    return null;
  }
}

/**
 * Whether setup work reached origin's default branch outside one of this task's pull requests,
 * whether the stage ends beside a draft pull request or unchanged. `reached` and `clear` are
 * positive answers; `unknown` is git or origin not answering, which the stage treats as no answer
 * yet, never as clear.
 *
 * Read by content, not by the task's commit ids, because those prove nothing about the default
 * branch: a cherry-pick or a rebase copies setup work under new ids, and upstream history a task
 * merges or rebases onto is not its work. The question is which commits on the default branch,
 * since the base the task was provisioned from, changed a setup file (`REPO_SETUP_PATHS`, as
 * `repoSetupGitPathspecs` names them), and every merge commit there whose change against its
 * first parent touches one, a conflict resolution that writes AGENTS.md included. Each must have been
 * brought there by the merge commit of a pull request, this task's first: one that is itself
 * on the default branch, and that the commit was not already on the default branch just before
 * (its first parent). Another person's change is excused the same way, by a pull request GitHub
 * reports as merged into the default branch with that commit, once git shows its merge commit
 * brought it. Any other setup change there, a direct push, a cherry-picked copy, or one excused
 * only by a merge into another branch, is `reached`. A merge with no recorded merge commit cannot be asked, so the
 * answer is then `unknown`; one whose merge commit is not in the default branch's history excuses
 * nothing.
 *
 * Origin's head is read with `ls-remote` and fetched (into `FETCH_HEAD` only) when this checkout
 * does not hold it.
 */
/** The most merge commits since a task's base the default-branch check reads one by one. */
export const REPO_SETUP_MERGE_SCAN_LIMIT = 500;

export async function repoSetupReachedDefault(
  input: { task: Pick<Task, "id" | "baseSha">; checkout: string },
  deps: RepoSetupStageDeps = {},
): Promise<"reached" | "clear" | "unknown"> {
  const { task, checkout } = input;
  const base = task.baseSha;
  if (!base) return "clear";
  const execute = deps.run ?? run;
  const git = (args: string[]) => execute("git", ["-C", checkout, ...args], { cwd: checkout, timeoutMs: STAGE_TIMEOUT_MS });
  const present = async (oid: string) => (await git(["cat-file", "-e", `${oid}^{commit}`])).code === 0;
  const lines = (stdout: string) => stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  const advertised = await advertisedRemoteDefault(checkout, (bin, args, options) => execute(bin, args, { cwd: checkout, timeoutMs: options?.timeoutMs ?? STAGE_TIMEOUT_MS }));
  if (!advertised.ok) return "unknown";
  const { branch, head: defaultHead } = advertised.value;
  if (!(await present(defaultHead))) {
    const fetched = await git(["fetch", "--no-tags", "--quiet", "origin", `refs/heads/${branch}`]);
    if (fetched.code !== 0 || !(await present(defaultHead))) return "unknown";
  }
  if (!(await present(base))) return "unknown";
  // Every non-merge commit on the default branch since the task's base that changed a setup file.
  const changed = await git(["rev-list", "--full-history", "--no-merges", defaultHead, "--not", base, "--", ...repoSetupGitPathspecs()]);
  if (changed.code !== 0 || changed.outcomeUnknown) return "unknown";
  const setupChanges = lines(changed.stdout);
  // And every merge commit there whose own change, against its first parent (the line it was
  // merged onto), touches a setup file: what it brought in, or wrote while resolving a conflict.
  // A merge that adds AGENTS.md in its resolution, with neither parent touching it, shows only here.
  const merges = await git(["rev-list", "--merges", defaultHead, "--not", base]);
  if (merges.code !== 0 || merges.outcomeUnknown) return "unknown";
  const mergeList = lines(merges.stdout);
  if (mergeList.length > REPO_SETUP_MERGE_SCAN_LIMIT) return "unknown";
  for (const merge of mergeList) {
    const diff = await git(["diff", "--name-only", "--no-renames", `${merge}^1`, merge, "--", ...repoSetupGitPathspecs()]);
    if (diff.code !== 0 || diff.outcomeUnknown) return "unknown";
    if (lines(diff.stdout).length > 0) setupChanges.push(merge);
  }
  if (setupChanges.length === 0) return "clear";
  // What pull requests brought onto the default branch: a merge commit on the default branch,
  // and everything it carried that was not on the default branch just before it (its first parent).
  const brought = new Set<string>();
  const bring = async (merge: string): Promise<boolean> => {
    // The default branch's whole history is here now, so a merge commit this checkout does not
    // hold is not on it. Neither it, nor a merge into some other branch, brought anything there.
    if (!(await present(merge))) return true;
    const onDefault = await git(["merge-base", "--is-ancestor", merge, defaultHead]);
    if (onDefault.code === 1) return true;
    if (onDefault.code !== 0) return false;
    const hasParent = (await git(["rev-parse", "--verify", "--quiet", `${merge}^1`])).code === 0;
    const carried = await git(["rev-list", merge, ...(hasParent ? ["--not", `${merge}^1`] : [])]);
    if (carried.code !== 0 || carried.outcomeUnknown) return false;
    for (const oid of lines(carried.stdout)) brought.add(oid);
    return true;
  };
  // This task's own merged pull requests, from Mission Control's record.
  let unreadable = false;
  for (const merge of repoSetupMergeCommits(task.id)) {
    if (!merge) unreadable = true;
    else if (!(await bring(merge))) return "unknown";
  }
  let unexcused = setupChanges.filter((oid) => !brought.has(oid));
  if (unexcused.length === 0) return "clear";
  // Anyone else's: a pull request GitHub reports as merged into the default branch with each
  // remaining change, whose merge commit git then shows brought it. GitHub's word that a pull
  // request contains a commit is not enough: a commit pushed straight to the default branch and
  // later carried by a merged pull request was there before that merge, so it is not brought.
  const repository = await (deps.githubRepository ?? originGitHubRepository)(checkout, execute);
  if (repository) {
    if (unexcused.length > REPO_SETUP_PR_VERIFY_LIMIT) return "unknown";
    for (const oid of unexcused) {
      const merges = await mergedPullRequestCommits(execute, checkout, repository, oid, branch);
      if (!merges) return "unknown";
      for (const merge of merges) if (!(await bring(merge))) return "unknown";
    }
    unexcused = unexcused.filter((oid) => !brought.has(oid));
    if (unexcused.length === 0) return "clear";
  }
  return unreadable ? "unknown" : "reached";
}

/** The most setup changes the default-branch check asks GitHub about, one call each. */
export const REPO_SETUP_PR_VERIFY_LIMIT = 50;

/** Origin's GitHub repository (`owner/name`), or null when origin is not on GitHub. */
async function originGitHubRepository(checkout: string, execute: Runner): Promise<string | null> {
  const result = await execute("git", ["remote", "get-url", "origin"], { cwd: checkout, timeoutMs: STAGE_TIMEOUT_MS });
  const identity = result.code === 0 && !result.outcomeUnknown ? parseGitHubRemoteUrl(result.stdout.trim()) : null;
  return identity ? `${identity.owner}/${identity.repo}` : null;
}

/**
 * The merge commits of the pull requests GitHub lists for a commit that merged into `branch`
 * (`GET /repos/{repo}/commits/{sha}/pulls`), or null when GitHub did not answer readably.
 */
async function mergedPullRequestCommits(execute: Runner, checkout: string, repository: string, oid: string, branch: string): Promise<string[] | null> {
  const result = await execute("gh", ["api", "--hostname", "github.com", `repos/${repository}/commits/${oid}/pulls`], { cwd: checkout, timeoutMs: STAGE_TIMEOUT_MS });
  if (result.code !== 0 || result.outcomeUnknown) return null;
  try {
    const prs = JSON.parse(result.stdout) as unknown;
    if (!Array.isArray(prs)) return null;
    return prs.flatMap((pr) => {
      const entry = pr as { merged_at?: unknown; merge_commit_sha?: unknown; base?: { ref?: unknown } };
      return entry.merged_at && entry.base?.ref === branch && typeof entry.merge_commit_sha === "string" ? [entry.merge_commit_sha] : [];
    });
  } catch {
    return null;
  }
}
