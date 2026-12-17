import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mkTask as baseTask } from "./helpers/session-fixture.ts";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type { PrMatch } from "../src/server/registry.ts";
import type { Task } from "../src/shared/types.ts";
import type { TaskArchiveGate } from "../src/server/tasks.ts";
import { tempDir } from "./temp-root.mjs";

// #1955: one ship session splits its change into several same-repository pull requests.
//
// The session opens PR A on its task branch, then PR B and PR C stacked on A. Before this, the
// work episode accepted one URL, B and C were never recorded, and A's merge completed the
// task, closed its session and released its dependents while B and C sat open with no owner.
// These cases replay the whole attribution-to-completion sequence through the production
// Registry, database and TaskManager. Every GitHub observation is supplied by the test.

// Cases that assert automatic close or a failed task on departure select the unmanaged
// lifecycle explicitly. An enrolled session stays open or recoverable instead.
const home = tempDir("mission-stacked-session-prs-");
process.env.HARNESS_HOME = home;
const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
const { Registry, SDK_SESSION_ID_PREFIX } = await import("../src/server/registry.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { setShippingConfig } = await import("../src/server/shipping/config.ts");
const { taskReadSnapshot } = await import("../src/server/mcp-task-reads.ts");
const { pollAndReconcilePrs, PrUrlPollState } = await import("../src/server/pr.ts");
const { StackMergeWatch } = await import("../src/server/stacking/merges.ts");
const { replaceStackGitHub } = await import("../src/server/stacking/github.ts");
const {
  closeDb,
  getTask: getDurableTask, bindTaskWorkEpisode, workEpisodeSiblingPrsForTask, unresolvedSiblingPrsForTask,
  recordWorkEpisodeRepoPr, openDb, openStackCreationsForEpisode, pullRequestKey, gitHubRepoKeys,
  inTransaction, rebindWorkEpisodeSession,
} = await import("../src/server/db.ts");

const checkouts = tempDir("mission-stacked-session-checkouts-");
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
  rmSync(checkouts, { recursive: true, force: true });
});

/**
 * A real git checkout whose origin is `example/repo` on GitHub, which is what lets a created
 * pull request be recognized as being in the session's own repository. `feat/a` carries a
 * commit past `main`; `feat/b` and `feat/c` are cut from it, as a stack's next branches are,
 * and `feat/elsewhere` and `fix/unrelated` are cut from `main`, as unrelated work is.
 */
function checkoutDir(id: string): string {
  const cwd = join(checkouts, id);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=/dev/null", ...args,
  ], { cwd, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "base");
  git("branch", "feat/elsewhere");
  git("branch", "fix/unrelated");
  git("checkout", "-q", "-b", "feat/a");
  git("commit", "-q", "--allow-empty", "-m", "A");
  git("branch", "feat/b");
  git("branch", "feat/c");
  git("remote", "add", "origin", "git@github.com:example/repo.git");
  return cwd;
}
let restoreGitHub: (() => void) | null = null;
afterEach(() => {
  restoreGitHub?.();
  restoreGitHub = null;
});

const A = "https://github.com/example/repo/pull/101";
const B = "https://github.com/example/repo/pull/102";
const C = "https://github.com/example/repo/pull/103";

function discovered(id: string, cwd: string, gitBranch = "feat/a"): DiscoveredSession {
  return {
    syntheticId: id,
    agent: "claude",
    name: `agent-${id}`,
    nameSource: "process",
    cwd,
    gitBranch,
    gitRoot: "/repo",
    repoRoot: "/repo",
    pid: 100,
    tty: null,
    terminals: [],
    startedAt: 1_000,
  };
}

function settleTicks(): Promise<void> {
  return new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
}

/**
 * An idle agent whose session is executing one ship task, and a backlog task declared to
 * depend on it. `killed` records every attempt to close the session after a merge.
 */
function fleet(id: string, closeAfterMerge = false, scoutArchive?: TaskArchiveGate) {
  setShippingConfig({ closeSessionAfterMerge: closeAfterMerge });
  const registry = new Registry();
  for (const stale of registry.listTasks()) registry.removeTask(stale.id);
  const killed: string[] = [];
  const tasks = new TaskManager(registry, {
    // Keep the invented checkout out of reclaim: these cases are about lifecycle ordering.
    resetWouldDestroyWork: async () => "an untracked test file",
    kill: async (session) => {
      killed.push(session.id);
      return { ok: true };
    },
  }, undefined, undefined, scoutArchive);
  const cwd = checkoutDir(id);
  const taskId = `task-${id}`;
  const agent = `${id}-agent`;
  registry.applyDiscovery([discovered(id, cwd)]);
  const hook = (over: Record<string, unknown>) => registry.applyHook({
    agent: "claude", event: "Stop", sessionId: agent, cwd, transcriptPath: null, env: {}, ...over,
  });
  hook({});
  registry.upsertTask(baseTask({
    id: taskId,
    title: "Split a large change",
    status: "running",
    sessionId: id,
    worktreePath: null,
    ...(scoutArchive ? { kind: "scout" as const } : {}),
  }));
  registry.bindTaskToWorkEpisode(taskId, id);
  const episode = registry.workEpisodeForSession(id)!;
  registry.upsertTask(baseTask({
    id: `dependent-${id}`,
    title: "Later phase",
    status: "backlog",
    sessionId: null,
    dependencies: [{
      type: "task", taskId, title: "Split a large change",
      sessionId: id, episodeId: episode.episodeId, agentSessionId: agent, branch: "feat/a",
      prUrl: null, selectedAt: 1, satisfiedAt: null,
    }],
  }));

  /** The agent's own `gh pr create`, as the hook reports it, then back to idle. */
  const created = (...urls: string[]) => {
    hook({ event: "PostToolUse", toolName: "Bash", prCreated: true, prUrl: urls[0], prUrls: urls });
    hook({});
  };
  /** The session's checkout moves to another branch, as discovery reads it. */
  const checkout = (branch: string) => {
    writeFileSync(join(cwd, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
    registry.applyDiscovery([discovered(id, cwd, branch)]);
  };
  /** The branch poller's tick for the session's own checkout (A's branch unless told). */
  const poll = (over: Partial<PrMatch> = {}) => {
    const current = registry.workEpisodeForSession(id) ?? episode;
    const match: PrMatch = {
      url: A, number: 101, state: "open", checks: "passing", branch: "feat/a",
      agentSessionId: agent, episodeId: current.episodeId, createdAt: episode.startedAt + 10,
      mergedAt: null, headSha: "head-a", worktreeHeadSha: "head-a", ...over,
    };
    if (match.state === "merged" && match.mergedAt === null) match.mergedAt = episode.startedAt + 1_000;
    registry.reconcilePrs(new Map([[id, match]]), new Set());
  };
  /** The by-URL poller's tick: pull requests no session has checked out still land or close. */
  const byUrl = (merged: Array<[string, number]>, closed: string[] = []) => {
    registry.reconcilePrMerges(new Map(merged));
    registry.reconcileClosedSiblingPrs(new Set(closed));
  };
  const task = (): Task => registry.getTask(taskId) ?? getDurableTask(taskId)!;
  const dependentSatisfied = () => {
    const edge = registry.getTask(`dependent-${id}`)?.dependencies[0];
    return edge !== undefined && "satisfiedAt" in edge && edge.satisfiedAt !== null;
  };
  return { registry, tasks, id, taskId, cwd, episode, killed, hook, created, checkout, poll, byUrl, task, dependentSatisfied };
}

test("a driver that watched A, B and C open attributes all three: A primary, B and C held siblings", async () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry, { resetWouldDestroyWork: async () => "an untracked test file" });
  const cwd = checkoutDir("driver-attribution");
  const sdkId = `${SDK_SESSION_ID_PREFIX}44444444-4444-4444-8444-444444444444`;
  registry.registerSdkSession({ id: sdkId, agent: "claude", name: "driver", cwd, agentSessionId: "driver-agent" });
  registry.applyDriverEvent(sdkId, { kind: "bound", agentSessionId: "driver-agent", transcriptPath: null, pid: null, modelId: null });
  const taskId = "task-driver-attribution";
  registry.upsertTask(baseTask({ id: taskId, title: "Driver stack", status: "running", sessionId: sdkId, worktreePath: null }));
  assert.ok(registry.bindTaskToWorkEpisode(taskId, sdkId));
  const episode = registry.workEpisodeForSession(sdkId)!;
  // The driver's own tool stream saw one `gh pr create` run report three pull requests.
  registry.applyDriverEvent(sdkId, { kind: "pr_created", urls: [A, B, C] });
  assert.deepEqual(openStackCreationsForEpisode(episode.episodeId, taskId, null).map((row) => row.prUrl), [A, B, C],
    "every URL the driver reported is a recorded creation, not only the first");
  // The poller adopts A from the session's branch, then A merges.
  const poll = (state: "open" | "merged") => registry.reconcilePrs(new Map([[sdkId, {
    url: A, number: 101, state, checks: "passing", branch: "feat/a", agentSessionId: "driver-agent",
    episodeId: episode.episodeId, createdAt: episode.startedAt + 10, mergedAt: state === "merged" ? episode.startedAt + 1_000 : null,
    headSha: "head-a", worktreeHeadSha: "head-a",
  } satisfies PrMatch]]), new Set());
  poll("open");
  assert.equal(registry.workEpisodeForTask(taskId)?.prUrl, A, "A stays the episode's primary pull request");
  const read = () => taskReadSnapshot(registry.getTask(taskId)!).stackedPrs?.map((pr) => [pr.prUrl, pr.state, pr.holdsCompletion]);
  assert.deepEqual(read(), [[B, "open", true], [C, "open", true]]);
  assert.deepEqual(workEpisodeSiblingPrsForTask(taskId).map((row) => row.prUrl), [B, C], "B and C are persisted");
  poll("merged");
  await settleTicks();
  void tasks;
  assert.equal(registry.getTask(taskId)?.status, "running", "B and C hold the task after A merges");
});

/** A opened on the task branch and adopted by the poller, then B and C beside it. */
function openStack(f: ReturnType<typeof fleet>): void {
  f.created(A);
  f.poll();
  f.created(B);
  f.created(C);
}

const stacked = (f: ReturnType<typeof fleet>) =>
  taskReadSnapshot(f.task()).stackedPrs?.map((pr) => [pr.prUrl, pr.state, pr.holdsCompletion]);

test("every pull request the session's agent created is attributed to the task", () => {
  const f = fleet("record");
  openStack(f);
  assert.equal(f.registry.workEpisodeForTask(f.taskId)?.prUrl, A, "A stays the episode's primary pull request");
  assert.equal(f.task().status, "running");
  assert.deepEqual(workEpisodeSiblingPrsForTask(f.taskId).map((row) => row.prUrl), [B, C]);
  const snapshot = taskReadSnapshot(f.task());
  assert.equal(snapshot.prUrl, A);
  assert.deepEqual(stacked(f), [[B, "open", true], [C, "open", true]]);
});

test("the order of creation and poller adoption does not change which pull request is primary", () => {
  const f = fleet("one-command");
  // One command opened all three before the poller had adopted anything.
  f.created(A, B, C);
  f.poll();
  assert.equal(f.registry.workEpisodeForTask(f.taskId)?.prUrl, A);
  assert.deepEqual(stacked(f), [[B, "open", true], [C, "open", true]]);
});

test("an idle owner whose primary merged keeps its task, its session and its dependents' hold while siblings are open", async (t) => {
  overrideFeatureFlag(t, "managed-session-completion", false);
  const f = fleet("idle-owner", true);
  openStack(f);
  f.poll({ state: "merged" });
  await settleTicks();
  assert.equal(f.task().status, "running", "A merged, B and C have not: the task is not done");
  assert.deepEqual(f.killed, [], "the session that owns B and C is not closed");
  assert.ok(f.registry.getSession(f.id), "the owner session is still live");
  assert.equal(f.dependentSatisfied(), false, "merge-dependent work is not released on A alone");
  const targets = f.registry.taskPrPollTargets();
  assert.ok(targets.includes(B) && targets.includes(C), "the by-URL poller watches the open siblings");

  // B lands by URL while the session sits idle on A's branch: one sibling still open.
  f.byUrl([[B, f.episode.startedAt + 2_000]]);
  await settleTicks();
  assert.equal(f.task().status, "running");
  assert.equal(f.dependentSatisfied(), false);
  assert.deepEqual(stacked(f), [[B, "merged", false], [C, "open", true]]);

  // C lands: everything the session owned has landed, so the ordinary completion runs.
  f.byUrl([[C, f.episode.startedAt + 3_000]]);
  await settleTicks();
  const done = f.task();
  assert.equal(done.status, "done");
  assert.equal(done.outcomeUrl, A);
  assert.equal(f.dependentSatisfied(), true, "the dependent is released once all owned work landed");
  assert.deepEqual(f.killed, [f.id], "the session is closed only after the whole stack landed");
});

test("a sibling closed without merging is resolved and no longer holds the task", async () => {
  const f = fleet("closed-sibling");
  openStack(f);
  f.poll({ state: "merged" });
  f.byUrl([[B, f.episode.startedAt + 2_000]], [C]);
  await settleTicks();
  assert.equal(f.task().status, "done");
  assert.equal(f.dependentSatisfied(), true);
  assert.deepEqual(stacked(f), [[B, "merged", false], [C, "closed", false]]);
});

test("a departed owner leaves a recoverable, explained hold that completes when the siblings land", async (t) => {
  overrideFeatureFlag(t, "managed-session-completion", false);
  const f = fleet("departed");
  openStack(f);
  f.poll({ state: "merged" });
  f.registry.emit("event", { type: "session_remove", id: f.id });
  await settleTicks();
  const held = f.task();
  assert.equal(held.status, "failed", "the task is not done while B and C are open");
  assert.match(held.error ?? "", /pull\/101 merged/);
  assert.match(held.error ?? "", /pull\/102, .*pull\/103/);
  assert.match(held.error ?? "", /Mark done/);
  assert.equal(f.dependentSatisfied(), false);

  // The session is gone; the by-URL poller still owns the follow-through.
  const targets = f.registry.taskPrPollTargets();
  assert.ok(targets.includes(B) && targets.includes(C));
  f.byUrl([[B, f.episode.startedAt + 2_000], [C, f.episode.startedAt + 3_000]]);
  await settleTicks();
  const done = f.task();
  assert.equal(done.status, "done", "the merges outrank the hold once every owned pull request landed");
  assert.equal(done.outcomeUrl, A);
  assert.equal(f.dependentSatisfied(), true);
});

test("an operator's Mark done explicitly resolves open siblings and releases dependents", async () => {
  const f = fleet("mark-done");
  openStack(f);
  f.poll({ state: "merged" });
  await settleTicks();
  assert.equal(f.task().status, "running");
  await f.tasks.complete(f.taskId, `merged ${A}`, A);
  await settleTicks();
  assert.equal(f.task().status, "done");
  assert.equal(f.dependentSatisfied(), true);
  assert.deepEqual(stacked(f), [[B, "resolved", false], [C, "resolved", false]]);
});

test("Mark done commits its sibling resolutions with the task's done status, or neither", async () => {
  const f = fleet("mark-done-atomic");
  openStack(f);
  f.poll({ state: "merged" });
  await settleTicks();
  // Recording the operator's resolution fails: the task's done status must not commit without it.
  openDb().exec(`CREATE TEMP TRIGGER fail_resolution BEFORE UPDATE OF resolved_at ON work_episode_sibling_prs
    WHEN NEW.resolved_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'injected write failure'); END`);
  try {
    await assert.rejects(f.tasks.complete(f.taskId, `merged ${A}`, A), /injected write failure/);
  } finally {
    openDb().exec("DROP TRIGGER fail_resolution");
  }
  assert.equal(getDurableTask(f.taskId)?.status, "running", "the task is not done");
  assert.deepEqual(stacked(f), [[B, "open", true], [C, "open", true]], "nor is any sibling resolved");
  assert.equal(f.dependentSatisfied(), false);
  // Retried, it commits both.
  await f.tasks.complete(f.taskId, `merged ${A}`, A);
  await settleTicks();
  assert.equal(getDurableTask(f.taskId)?.status, "done");
  assert.deepEqual(stacked(f), [[B, "resolved", false], [C, "resolved", false]]);
  assert.equal(f.dependentSatisfied(), true);
});

test("an exit between Mark done's commit and its dependent release is repaired by the existing merge sweep", async () => {
  const f = fleet("mark-done-interrupted");
  openStack(f);
  f.poll({ state: "merged" });
  await settleTicks();
  await f.tasks.complete(f.taskId, `merged ${A}`, A);
  await settleTicks();
  assert.equal(f.dependentSatisfied(), true);
  // The state an exit right after the completion's commit leaves: done, resolved, dependent still blocked.
  const dependent = f.registry.getTask(`dependent-${f.id}`)!;
  f.registry.upsertTask({ ...dependent, dependencies: dependent.dependencies.map((edge) => ({ ...edge, satisfiedAt: null })) });
  assert.equal(f.dependentSatisfied(), false);
  // The resolution committed with the done status, so the stack no longer holds A's merge:
  // the existing merge sweep, as a restart runs it, releases the dependent on A.
  f.tasks.reconcileMergedTasks();
  assert.equal(f.dependentSatisfied(), true);
});

test("a dependency declared after A merged while B and C are open starts blocked and releases with the stack", async () => {
  const f = fleet("late-dependent", true);
  openStack(f);
  f.poll({ state: "merged" });
  await settleTicks();
  assert.equal(f.task().status, "running");
  // A new dependent, through the ordinary task API, after A merged and while B and C are open.
  const late = f.tasks.create({
    repoRoot: "/repo", intent: "do the later work", title: "Declared late", kind: "ship", agent: "claude",
    backlog: true, dependencies: [{ type: "task", taskId: f.taskId }],
  });
  const edge = () => f.registry.getTask(late.id)?.dependencies.find((d) => d.type === "task" && d.taskId === f.taskId);
  assert.equal(edge()?.satisfiedAt ?? null, null, "A alone is not the task's delivery");
  f.byUrl([[B, f.episode.startedAt + 2_000]]);
  await settleTicks();
  assert.equal(edge()?.satisfiedAt ?? null, null, "C is still open");
  f.byUrl([[C, f.episode.startedAt + 3_000]]);
  await settleTicks();
  assert.equal(f.task().status, "done");
  assert.notEqual(edge()?.satisfiedAt ?? null, null, "the last sibling landing releases it");
});

test("Mark done after a follow-up prompt rolled the work over releases the dependents once A has landed", async () => {
  const f = fleet("mark-done-after-rollover");
  openStack(f);
  f.poll({ state: "merged" });
  // A follow-up prompt after A merged rolls the work onto a new episode with no pull request.
  f.hook({ event: "UserPromptSubmit", prompt: "address the review on B" });
  f.hook({});
  await settleTicks();
  assert.notEqual(f.registry.workEpisodeForTask(f.taskId)?.episodeId, f.episode.episodeId, "the work rolled over");
  assert.equal(f.task().status, "running", "B and C still hold the task");
  assert.equal(f.dependentSatisfied(), false);

  // The operator decides: Mark done resolves B and C, and A, the stack's primary, has landed.
  await f.tasks.complete(f.taskId, `merged ${A}`, A);
  await settleTicks();
  assert.equal(f.task().status, "done");
  assert.deepEqual(stacked(f), [[B, "resolved", false], [C, "resolved", false]]);
  assert.equal(f.dependentSatisfied(), true, "the merge-dependent work proceeds after the explicit resolution");
});

test("Mark done after a rollover keeps a dependent blocked while its follow-up episode's pull request is open", async () => {
  const f = fleet("mark-done-followup-pr");
  openStack(f);
  f.poll({ state: "merged" });
  f.hook({ event: "UserPromptSubmit", prompt: "one more change on top" });
  f.hook({});
  await settleTicks();
  const followUp = f.registry.workEpisodeForTask(f.taskId)!;
  assert.notEqual(followUp.episodeId, f.episode.episodeId, "the work rolled over");
  // The follow-up episode opens its own pull request D, and the dependent now waits on it.
  const D = "https://github.com/example/repo/pull/104";
  f.created(D);
  f.poll({ url: D, number: 104, headSha: "head-d", worktreeHeadSha: "head-d", createdAt: f.registry.workEpisodeForSession(f.id)!.startedAt + 10 });
  assert.equal(f.registry.workEpisodeForTask(f.taskId)?.prUrl, D);
  const edge = f.registry.getTask(`dependent-${f.id}`)!.dependencies[0]!;
  assert.equal("episodeId" in edge ? edge.episodeId : null, followUp.episodeId, "the dependent is pinned to D's episode");

  // Mark done resolves B and C, and A landed, but D, the selected episode's own work, is open.
  await f.tasks.complete(f.taskId, `merged ${A}`, A);
  await settleTicks();
  assert.equal(f.task().status, "done");
  assert.equal(f.dependentSatisfied(), false, "D has not merged, so merge-dependent work stays blocked");
});

test("Mark done after a rollover releases the dependent when the follow-up episode only created unrelated pull requests", async () => {
  const f = fleet("mark-done-followup-unrelated");
  openStack(f);
  f.poll({ state: "merged" });
  f.hook({ event: "UserPromptSubmit", prompt: "file the docs fix elsewhere" });
  f.hook({});
  await settleTicks();
  assert.notEqual(f.registry.workEpisodeForTask(f.taskId)?.episodeId, f.episode.episodeId, "the work rolled over");
  // The follow-up episode opens a pull request only in a repository the checkout does not push to.
  f.created("https://github.com/example/elsewhere/pull/9");

  await f.tasks.complete(f.taskId, `merged ${A}`, A);
  await settleTicks();
  assert.equal(f.task().status, "done");
  assert.equal(f.dependentSatisfied(), true, "an unrelated creation does not hold the dependent once the stack is resolved");
});

test("Mark done after a rollover keeps the dependent blocked on a follow-up pull request created but not yet adopted", async () => {
  const f = fleet("mark-done-followup-created");
  openStack(f);
  f.poll({ state: "merged" });
  f.hook({ event: "UserPromptSubmit", prompt: "one more change on top" });
  f.hook({});
  await settleTicks();
  // The follow-up episode's agent opens D in the checkout's own repository; no poll adopted it yet.
  f.created("https://github.com/example/repo/pull/104");

  await f.tasks.complete(f.taskId, `merged ${A}`, A);
  await settleTicks();
  assert.equal(f.task().status, "done");
  assert.equal(f.dependentSatisfied(), false, "D is the follow-up episode's own work, so the dependent waits for it");
});

test("Mark done after a rollover still waits for the cross-repository merge quorum", async () => {
  const f = fleet("mark-done-quorum");
  // The task also changes a second repository, whose pull request this episode opened.
  f.registry.upsertTask({
    ...f.task(),
    extraRepos: [{
      repoRoot: "/other", worktreePath: "/wt/other", branch: "feat/a", provider: "git", worktreeLeaseId: null,
      baseSha: "b".repeat(40), prUrl: null, prState: null, mergedAt: null,
    }],
  });
  const secondary = "https://github.com/example/other/pull/7";
  recordWorkEpisodeRepoPr({ taskId: f.taskId, sessionId: f.id, episodeId: f.episode.episodeId, repoRoot: "/other",
    prUrl: secondary, prState: "open", prHeadSha: "other-head" }, Date.now());
  openStack(f);
  f.poll({ state: "merged" });
  f.hook({ event: "UserPromptSubmit", prompt: "address the review on B" });
  f.hook({});
  await settleTicks();
  assert.equal(f.task().status, "running");

  // Mark done resolves B and C and A has landed, but the second repository's pull request has not.
  await f.tasks.complete(f.taskId, `merged ${A}`, A);
  await settleTicks();
  assert.equal(f.task().status, "done");
  assert.deepEqual(stacked(f), [[B, "resolved", false], [C, "resolved", false]]);
  assert.equal(f.dependentSatisfied(), false, "the quorum is not met: the secondary pull request is still open");
});

test("Mark done with no landed primary does not release merge-dependent work", async () => {
  const f = fleet("mark-done-unmerged");
  openStack(f);
  // A has not merged: the operator's Mark done resolves the siblings but proves no delivery.
  await f.tasks.complete(f.taskId, "done by hand");
  await settleTicks();
  assert.equal(f.task().status, "done");
  assert.deepEqual(stacked(f), [[B, "resolved", false], [C, "resolved", false]]);
  assert.equal(f.dependentSatisfied(), false, "nothing landed, so merge-dependent work stays blocked");
});

test("unrelated, stale and unverified pull requests stay out of the decision", async () => {
  const f = fleet("rejections");
  f.created(A);
  f.poll();
  // A URL the agent only printed or viewed (`gh pr view`): no creation proof.
  f.hook({ event: "PostToolUse", toolName: "Bash", prUrl: "https://github.com/example/repo/pull/90" });
  f.hook({});
  // A pull request in another repository is not part of this repository's stack.
  f.created("https://github.com/example/elsewhere/pull/91");
  // A pull request another task owns as its own (a stack built as separate tasks).
  f.registry.upsertTask(baseTask({ id: "task-stack-child", title: "Child", status: "running", sessionId: null }));
  bindTaskWorkEpisode({
    taskId: "task-stack-child", episodeId: "child-episode", sessionId: "child-session", agentSessionId: "child-agent",
    branch: "feat/child", prUrl: "https://github.com/example/repo/pull/92", prHeadSha: "x", mergedAt: null,
    boundAt: 1, updatedAt: 1,
  });
  f.created("https://github.com/example/repo/pull/92");
  assert.deepEqual(workEpisodeSiblingPrsForTask(f.taskId), [], "nothing unverified became a sibling");
  assert.equal(taskReadSnapshot(f.task()).stackedPrs, undefined);

  // So the one pull request completes the task exactly as it always did.
  f.poll({ state: "merged" });
  await settleTicks();
  assert.equal(f.task().status, "done");
  assert.equal(f.task().outcomeUrl, A);
  assert.equal(f.dependentSatisfied(), true);

  // A pull request opened after the task is already done is new work, not this task's stack.
  f.created("https://github.com/example/repo/pull/93");
  assert.deepEqual(workEpisodeSiblingPrsForTask(f.taskId), []);
  assert.equal(f.task().status, "done");
});

test("a delayed creation event older than the current episode is not its sibling; one at its start is", () => {
  const f = fleet("delayed-creation");
  f.created(A);
  f.poll();
  const startedAt = f.registry.workEpisodeForSession(f.id)!.startedAt;
  const reported = (url: string, ts: number) =>
    f.hook({ event: "PostToolUse", toolName: "Bash", prCreated: true, prUrl: url, prUrls: [url], ts });
  // Delivered late: B's creation happened just before this episode began.
  reported(B, startedAt - 1);
  // C's creation happened exactly as it began.
  reported(C, startedAt);
  f.hook({});
  assert.deepEqual(workEpisodeSiblingPrsForTask(f.taskId).map((row) => row.prUrl), [C],
    "only the creation inside the episode is its sibling");
  const targets = f.registry.taskPrPollTargets();
  assert.equal(targets.includes(B), false, "the stale candidate is not polled as the task's work");
  assert.equal(targets.includes(C), true, "the boundary candidate is");
  assert.deepEqual(stacked(f), [[C, "open", true]]);
});

test("a stale creation from an earlier episode no longer holds the task once it moved on", async () => {
  const f = fleet("stale");
  openStack(f);
  // A reset invalidates the binding (the task row is cancelled with it). Its rows leave the
  // decision with the episode, so nothing about them can hold a later run of the task.
  const { invalidateTaskWorkEpisodeBindings } = await import("../src/server/db.ts");
  invalidateTaskWorkEpisodeBindings(f.id);
  assert.deepEqual(workEpisodeSiblingPrsForTask(f.taskId), []);
  assert.equal(unresolvedSiblingPrsForTask(f.taskId).length, 0);
});

test("every member of a same-session stack is held by the stacked-merge gate, the primary included", () => {
  const lone = fleet("lone-primary");
  lone.created(A);
  lone.poll();
  assert.equal(lone.registry.isStackedTaskPr(A, lone.taskId), false,
    "a task with one pull request keeps the ordinary rule and costs no GitHub read");

  const f = fleet("stray");
  openStack(f);
  assert.equal(f.registry.isStackedTaskPr(B, f.taskId), true,
    "an off-default merge of a recorded sibling is not its work landing");
  assert.equal(f.registry.isStackedTaskPr(A, f.taskId), true,
    "once the episode has siblings, the primary's merge must also be shown to reach the default branch");
});

test("pull requests on two hosts with the same owner, repository and number stay distinct", async () => {
  const elsewhere = "https://ghe.example.com/example/repo/pull/102";
  assert.notEqual(pullRequestKey(elsewhere), pullRequestKey(B), "two hosts are two servers");
  assert.equal(pullRequestKey("https://WWW.GitHub.com/Example/repo/pull/102/"), pullRequestKey(B),
    "one host spelled differently is still one pull request");
  // The one rule: github.com and www.github.com are one host; every other host is compared as
  // its lowercased host plus any explicit port, with nothing removed.
  for (const same of [
    "https://www.github.com/example/repo/pull/102", "http://github.com/example/repo/pull/102",
    "https://github.com/EXAMPLE/REPO/pull/102/", "https://github.com/example/repo/pull/102?tab=files#top",
  ]) assert.equal(pullRequestKey(same), pullRequestKey(B), `${same} is B`);
  for (const other of [
    "https://www.ghe.example.com/example/repo/pull/102", "https://ghe.example.com:80/example/repo/pull/102",
    "https://ghe.example.com:443/example/repo/pull/102", "https://github.com:443/example/repo/pull/102",
  ]) assert.notEqual(pullRequestKey(other), pullRequestKey(other.includes("github.com") ? B : elsewhere), `${other} is another host`);
  assert.equal(pullRequestKey("http://GHE.example.com/Example/repo/pull/102/"), pullRequestKey(elsewhere),
    "another host still matches itself across scheme, case and trailing slash");
  const f = fleet("two-hosts");
  openStack(f);
  // Another task owns the other host's #102: that does not make this task's B anyone else's.
  f.registry.upsertTask(baseTask({ id: "task-other-host", title: "Other host", status: "running", sessionId: null }));
  bindTaskWorkEpisode({
    taskId: "task-other-host", episodeId: "other-host-episode", sessionId: "other-host-session",
    agentSessionId: "other-host-agent", branch: "feat/other", prUrl: elsewhere, prHeadSha: "x", mergedAt: null,
    boundAt: 1, updatedAt: 1,
  });
  assert.deepEqual(stacked(f), [[B, "open", true], [C, "open", true]], "B stays this task's sibling");
  // A close, a reopen and a merge of the other host's #102 leave B where it is.
  f.registry.reconcileClosedSiblingPrs(new Set([elsewhere]));
  assert.deepEqual(stacked(f), [[B, "open", true], [C, "open", true]], "another host's close does not close B");
  f.registry.reconcilePrMerges(new Map([[elsewhere, Date.now()]]));
  await settleTicks();
  assert.deepEqual(stacked(f), [[B, "open", true], [C, "open", true]], "another host's merge does not land B");
  assert.equal(f.task().status, "running", "B still holds the task");
  // The same observation for B itself, under this host, still applies.
  f.registry.reconcileClosedSiblingPrs(new Set([B]));
  assert.deepEqual(stacked(f), [[B, "closed", false], [C, "open", true]]);
});

test("a checkout remote on another port is another host, so its creations are not a stack before adoption", () => {
  // The same rule for checkout remotes: host and explicit port as written.
  assert.deepEqual(gitHubRepoKeys(["https://github.com:8443/example/repo.git"]), []);
  assert.deepEqual(gitHubRepoKeys([
    "https://github.com/example/repo.git", "git@github.com:Example/repo.git", "https://www.github.com/example/repo",
  ]), ["github.com/example/repo"]);
  const f = fleet("remote-on-another-port");
  // The checkout's only remote is github.com on port 8443, not github.com.
  execFileSync("git", ["remote", "set-url", "origin", "https://github.com:8443/example/repo.git"], { cwd: f.cwd, stdio: "ignore" });
  f.created(A);
  f.created(B);
  assert.equal(f.registry.isStackedTaskPr(A, f.taskId), false, "A is not in a repository the checkout pushes to");
  assert.equal(f.registry.isStackedTaskPr(B, f.taskId), false, "B is not in a repository the checkout pushes to");
});

test("the stacked-merge gate recognizes a stack member under any spelling of its URL", () => {
  const f = fleet("gate-spellings");
  // The poller adopted A; nothing recorded A's creation. Only B has a creation record, and the
  // agent reported it with a trailing slash.
  f.poll();
  f.created(`${B}/`);
  assert.deepEqual(workEpisodeSiblingPrsForTask(f.taskId).map((row) => row.prUrl), [`${B}/`]);
  for (const spelling of [B, `${B}/`, "https://github.com/Example/Repo/pull/102", `${B}/files`]) {
    assert.equal(f.registry.isStackedTaskPr(spelling, f.taskId), true, `B as ${spelling} is a stack member`);
    assert.equal(f.registry.isStackedTaskPr(spelling, null), true, `B as ${spelling}, with no task named`);
  }
  for (const spelling of [A, `${A}/`, "https://github.com/EXAMPLE/repo/pull/101"]) {
    assert.equal(f.registry.isStackedTaskPr(spelling, f.taskId), true, `the primary as ${spelling} is a stack member`);
  }
  assert.equal(f.registry.isStackedTaskPr("https://github.com/example/repo/pull/1020", f.taskId), false,
    "a pull request whose number only starts with B's is not B");
});

// ---- the real poller tick: a closed sibling can be reopened ----------------------------------

/** GitHub behind the stacking seam: every merge it is asked about reached the default branch. */
function githubLandsOnMain(): void {
  restoreGitHub = replaceStackGitHub({
    prRefs: async () => ({ ok: true, value: { state: "MERGED", isDraft: false, headSha: "h".repeat(40),
      headRefName: "feat/x", baseRefName: "main", defaultBranch: "main", mergeCommitSha: null } }),
    isAncestor: async () => ({ ok: false, error: "unused" }),
    compare: async () => ({ ok: false, error: "unused" }),
    mergeBase: async () => ({ ok: false, error: "unused" }),
    branchSha: async () => ({ ok: false, reason: "unused", outcomeUnknown: false }),
    repositories: async () => [{ owner: "example", repo: "repo" }],
    primaryRepository: async () => ({ owner: "example", repo: "repo" }),
    retarget: async () => ({ ok: true }),
  });
}

/** One full poller tick: `gh` reports merged A on the session's branch and `byUrl` for the rest. */
async function tick(
  f: ReturnType<typeof fleet>,
  urlState: InstanceType<typeof PrUrlPollState>,
  at: number,
  byUrl: Record<string, { state: "open" | "closed" | "merged"; mergedAt?: number }>,
  asked: string[] = [],
): Promise<void> {
  await pollAndReconcilePrs(
    f.registry,
    async () => ({ url: A, number: 101, state: "merged", checks: "passing", createdAt: f.episode.startedAt + 10,
      mergedAt: f.episode.startedAt + 1_000, headSha: "head-a", worktreeHeadSha: "head-a" }),
    async (url) => {
      asked.push(url);
      const seen = byUrl[url];
      return seen ? { state: seen.state, mergedAt: seen.state === "merged" ? seen.mergedAt ?? at : null } : null;
    },
    urlState,
    at,
    async () => null,
    () => [],
    new StackMergeWatch(),
  );
  await settleTicks();
}

test("a closed sibling is re-read every tick, past the by-URL backoff", async () => {
  githubLandsOnMain();
  const f = fleet("closed-recheck");
  openStack(f);
  const urlState = new PrUrlPollState();
  const t0 = 10_000_000;
  await tick(f, urlState, t0, { [B]: { state: "closed" }, [C]: { state: "open" } });
  assert.deepEqual(stacked(f), [[B, "closed", false], [C, "open", true]]);
  // One second later nothing is due on the backoff - except the closed sibling.
  const asked: string[] = [];
  await tick(f, urlState, t0 + 1_000, { [B]: { state: "closed" }, [C]: { state: "open" } }, asked);
  assert.deepEqual(asked, [B], "only the closed sibling skips the backoff");
});

test("a sibling reopened before another lands holds the task again, even within one tick", async (t) => {
  overrideFeatureFlag(t, "managed-session-completion", false);
  githubLandsOnMain();
  const f = fleet("reopened", true);
  openStack(f);
  const urlState = new PrUrlPollState();
  const t0 = 10_000_000;
  await tick(f, urlState, t0, { [B]: { state: "closed" }, [C]: { state: "open" } });
  assert.equal(f.task().status, "running");
  assert.deepEqual(stacked(f), [[B, "closed", false], [C, "open", true]]);

  // In the same tick B reopens and C merges: B's reopening is applied first, so C's merge
  // finds B holding and completes nothing.
  await tick(f, urlState, t0 + 60_000, { [B]: { state: "open" }, [C]: { state: "merged", mergedAt: t0 + 30_000 } });
  assert.equal(f.task().status, "running", "C's merge does not complete a task B holds again");
  assert.equal(f.dependentSatisfied(), false);
  assert.deepEqual(f.killed, [], "the session that owns the reopened B stays open");
  assert.deepEqual(stacked(f), [[B, "open", true], [C, "merged", false]]);

  // B lands: now everything has.
  await tick(f, urlState, t0 + 600_000, { [B]: { state: "merged", mergedAt: t0 + 500_000 } });
  assert.equal(f.task().status, "done");
  assert.equal(f.dependentSatisfied(), true);
  assert.deepEqual(f.killed, [f.id]);
});

// ---- the session moves between its own branches ------------------------------------------------

test("a session that checks out a new branch for B keeps its task, and B is attributed to it", async () => {
  const f = fleet("checkout-b");
  f.created(A);
  f.poll();
  const before = f.registry.workEpisodeForTask(f.taskId)!;
  f.checkout("feat/b");
  assert.equal(f.task().status, "running", "moving to the stack's next branch is not abandoning the task");
  f.created(B);
  // The poller now asks about B's branch: a second URL for the episode, refused as primary.
  f.poll({ url: B, number: 102, branch: "feat/b", headSha: "head-b", worktreeHeadSha: "head-b" });
  f.checkout("feat/c");
  f.created(C);
  f.checkout("feat/a");
  assert.equal(f.task().status, "running");
  const after = f.registry.workEpisodeForTask(f.taskId)!;
  assert.equal(after.episodeId, before.episodeId, "one episode spans the whole stack");
  assert.equal(after.prUrl, A);
  assert.deepEqual(stacked(f), [[B, "open", true], [C, "open", true]]);

  f.poll({ state: "merged" });
  await settleTicks();
  assert.equal(f.task().status, "running", "A's merge alone does not finish the task");
  assert.equal(f.dependentSatisfied(), false);
});

test("a session that leaves A's branch before the poller adopted A still keeps both", async () => {
  const f = fleet("checkout-early");
  f.created(A);
  f.checkout("feat/b");
  f.created(B);
  // The poller first sees the session on B's branch, so B becomes the primary; A, which its
  // agent also created, is the sibling. The task holds for both either way.
  f.poll({ url: B, number: 102, branch: "feat/b", headSha: "head-b", worktreeHeadSha: "head-b" });
  assert.equal(f.task().status, "running");
  assert.equal(f.registry.workEpisodeForTask(f.taskId)?.prUrl, B);
  assert.deepEqual(stacked(f), [[A, "open", true]]);
});

test("after A merged and a follow-up prompt, checking out B to fix it keeps the held task", async () => {
  const f = fleet("checkout-after-merge");
  openStack(f);
  f.poll({ state: "merged" });
  // A new prompt after the merge rolls the work onto a new episode.
  f.hook({ event: "UserPromptSubmit", prompt: "address the review on B" });
  f.checkout("feat/b");
  f.hook({});
  await settleTicks();
  assert.equal(f.task().status, "running", "B and C still hold the task through the rollover and the move");
  assert.deepEqual(stacked(f), [[B, "open", true], [C, "open", true]]);
  f.byUrl([[B, f.episode.startedAt + 2_000], [C, f.episode.startedAt + 3_000]]);
  await settleTicks();
  assert.equal(f.task().status, "done");
  assert.equal(f.dependentSatisfied(), true);
});

test("a single pull request's session moving to unrelated work keeps the ordinary rule and ends the claim", async () => {
  const f = fleet("single-pr-unrelated", true);
  f.created(A);
  f.poll();
  // The agent opened only A, then moves to a branch cut from main for something else.
  f.checkout("fix/unrelated");
  assert.equal(f.task().status, "cancelled", "an unrelated branch is not a stack continuation");
  // A's later merge does not settle the task against the session's unrelated work.
  f.poll({ state: "merged", branch: "fix/unrelated" });
  await settleTicks();
  assert.notEqual(f.task().status, "done");
  assert.deepEqual(f.killed, [], "the session now doing unrelated work is not closed for A's merge");
});

test("a session that splits B out from the default branch mid-turn keeps B recoverable, flagged for a decision", async () => {
  const f = fleet("split-independent", true);
  f.created(A);
  f.poll();
  // A new turn: the agent splits part of the change into its own pull request, on a branch it
  // cuts from main rather than from A's branch.
  f.hook({ event: "UserPromptSubmit", prompt: "split the migration into its own pull request" });
  f.checkout("fix/unrelated");
  assert.equal(f.task().status, "running", "mid-turn, the move may be the split itself: nothing is decided yet");
  f.hook({ event: "PostToolUse", toolName: "Bash", prCreated: true, prUrl: B, prUrls: [B] });
  f.hook({});
  await settleTicks();
  assert.equal(f.task().status, "running", "B's verified creation keeps the task once the turn ends");
  const read = taskReadSnapshot(f.task()).stackedPrs;
  assert.deepEqual(read, [{ prUrl: B, state: "open", holdsCompletion: true, awaitingDecision: true }],
    "B is attributed and flagged: it was cut from main, so whether it belongs here is the operator's call");

  // A merges, read by URL now that the session sits on B's branch: B still holds the task,
  // its session and its dependents.
  assert.ok(f.registry.taskPrPollTargets().includes(B), "the by-URL poller watches B");
  // Both merges are read after the prompt that started this turn, as they happen.
  f.byUrl([[A, Date.now() + 1_000]]);
  await settleTicks();
  assert.equal(f.task().status, "running");
  assert.equal(f.dependentSatisfied(), false);
  assert.deepEqual(f.killed, []);

  // B lands: everything the session opened has landed, so the ordinary completion runs.
  f.byUrl([[B, Date.now() + 2_000]]);
  await settleTicks();
  assert.equal(f.task().status, "done");
  assert.equal(f.dependentSatisfied(), true, "the dependent is released once A and B have both landed");
});

test("an operator's Mark done is the decision on a pull request split out from the default branch", async () => {
  const f = fleet("split-independent-decided");
  f.created(A);
  f.poll();
  f.hook({ event: "UserPromptSubmit", prompt: "split the migration into its own pull request" });
  f.checkout("fix/unrelated");
  f.hook({ event: "PostToolUse", toolName: "Bash", prCreated: true, prUrl: B, prUrls: [B] });
  f.hook({});
  await settleTicks();
  assert.equal(taskReadSnapshot(f.task()).stackedPrs?.[0]?.awaitingDecision, true);
  await f.tasks.complete(f.taskId, `merged ${A}`, A);
  await settleTicks();
  assert.equal(f.task().status, "done");
  assert.deepEqual(taskReadSnapshot(f.task()).stackedPrs,
    [{ prUrl: B, state: "resolved", holdsCompletion: false, awaitingDecision: false }],
    "Mark done resolves B for this task: it no longer holds anything");
});

test("a split-out pull request the poller adopts as the primary keeps its decision visible", async (t) => {
  overrideFeatureFlag(t, "managed-session-completion", false);
  const f = fleet("split-independent-primary");
  // A is created but not adopted; mid-turn, the agent cuts a branch from main and opens B there.
  f.created(A);
  f.hook({ event: "UserPromptSubmit", prompt: "split the migration into its own pull request" });
  f.checkout("fix/unrelated");
  f.hook({ event: "PostToolUse", toolName: "Bash", prCreated: true, prUrl: B, prUrls: [B] });
  // The poller sees the session on B's branch first, so B becomes the primary and A its sibling.
  f.poll({ url: B, number: 102, branch: "fix/unrelated", headSha: "head-b", worktreeHeadSha: "head-b" });
  f.hook({});
  await settleTicks();
  assert.equal(f.task().status, "running");
  assert.equal(f.registry.workEpisodeForTask(f.taskId)?.prUrl, B);
  const read = taskReadSnapshot(f.task());
  assert.deepEqual(read.stackedPrs, [{ prUrl: A, state: "open", holdsCompletion: true, awaitingDecision: false }]);
  assert.deepEqual(read.stackDecisionPrs, [B], "B came from a branch not built on A's: still the operator's call as the primary");

  // The session ends: the hold names the undecided pull request.
  f.registry.emit("event", { type: "session_remove", id: f.id });
  await settleTicks();
  assert.match(f.task().error ?? "", /pull\/102 came from a branch not built on the task's own/);

  // Mark done is the decision.
  await f.tasks.complete(f.taskId, `merged ${B}`, B);
  await settleTicks();
  assert.equal(f.task().status, "done");
  assert.equal(taskReadSnapshot(f.task()).stackDecisionPrs, undefined, "the decision is recorded");
});

/** A is created first, then B on a branch cut from main, and the poller adopts B as primary. */
async function splitOutPrimary(name: string, createdAs = B) {
  const f = fleet(name);
  f.created(A);
  f.hook({ event: "UserPromptSubmit", prompt: "split the migration into its own pull request" });
  f.checkout("fix/unrelated");
  f.hook({ event: "PostToolUse", toolName: "Bash", prCreated: true, prUrl: createdAs, prUrls: [createdAs] });
  f.poll({ url: B, number: 102, branch: "fix/unrelated", headSha: "head-b", worktreeHeadSha: "head-b" });
  f.hook({});
  await settleTicks();
  assert.equal(f.registry.workEpisodeForTask(f.taskId)?.prUrl, B);
  return f;
}

test("a split-out primary stays the operator's decision after its sibling closes first", async (t) => {
  overrideFeatureFlag(t, "managed-session-completion", false);
  const f = await splitOutPrimary("split-primary-sibling-closes");
  // A closes while B is still open: nothing about A settles whether B belongs to this task.
  f.registry.reconcileClosedSiblingPrs(new Set([A]));
  await settleTicks();
  const read = taskReadSnapshot(f.task());
  assert.deepEqual(read.stackedPrs, [{ prUrl: A, state: "closed", holdsCompletion: false, awaitingDecision: false }]);
  assert.deepEqual(read.stackDecisionPrs, [B], "B is still open and its ownership is still undecided");

  // The idle session moves to a third branch, cut from main, whose history has neither A's nor
  // B's branch tip: no sibling is open, no other task tracks B and nothing merged, but B's
  // ownership is still the operator's call.
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=/dev/null", ...args,
  ], { cwd: f.cwd, stdio: "ignore" });
  git("checkout", "-q", "fix/unrelated");
  git("commit", "-q", "--allow-empty", "-m", "B");
  git("checkout", "-q", "-b", "feat/third", "main");
  git("commit", "-q", "--allow-empty", "-m", "third");
  f.checkout("feat/third");
  await settleTicks();
  assert.equal(f.task().status, "running", "the branch move does not end the claim B's decision is read from");
  assert.equal(f.registry.workEpisodeForTask(f.taskId)?.prUrl, B);
  assert.deepEqual(taskReadSnapshot(f.task()).stackDecisionPrs, [B], "the pending decision survives the branch move");

  // The session ends: the message names B as open and as the operator's decision.
  f.registry.emit("event", { type: "session_remove", id: f.id });
  await settleTicks();
  assert.match(f.task().error ?? "", /still open: https:\/\/github\.com\/example\/repo\/pull\/102\./);
  assert.match(f.task().error ?? "", /pull\/102 came from a branch not built on the task's own/);

  // Mark done is the decision.
  await f.tasks.complete(f.taskId, `merged ${B}`, B);
  await settleTicks();
  assert.equal(f.task().status, "done");
  assert.equal(taskReadSnapshot(f.task()).stackDecisionPrs, undefined, "the decision is recorded");
});

test("a split-out primary's confirmed close clears its decision whichever spelling the close names", async () => {
  // The agent reported B with its owner cased differently from the URL the poller bound.
  const f = await splitOutPrimary("split-primary-close-spelling", "https://github.com/Example/repo/pull/102");
  f.registry.reconcileClosedSiblingPrs(new Set([A]));
  await settleTicks();
  assert.deepEqual(taskReadSnapshot(f.task()).stackDecisionPrs, [B], "one pull request, however spelled, still undecided");
  // GitHub confirms B closed, reported under the bound spelling.
  f.registry.reconcileClosedSiblingPrs(new Set([B]));
  await settleTicks();
  assert.equal(taskReadSnapshot(f.task()).stackDecisionPrs, undefined, "a closed pull request is no longer a decision");
  // Read open again under the bound spelling: the decision is owed once more.
  f.registry.reconcileReopenedSiblingPrs(new Set([B]));
  assert.deepEqual(taskReadSnapshot(f.task()).stackDecisionPrs, [B]);
});

test("one canonical key matches a pull request however it is spelled, for every state change", async () => {
  assert.equal(pullRequestKey("https://github.com/Example/Repo/pull/102/files"), pullRequestKey(B));
  assert.notEqual(pullRequestKey(C), pullRequestKey(B));
  const f = fleet("canonical-key-states");
  f.created(A);
  f.poll();
  // B's creation was reported with the owner and repository cased differently and a trailing path.
  const spelledB = "https://github.com/Example/Repo/pull/102/";
  f.created(spelledB);
  f.created(C);
  assert.deepEqual(stacked(f), [[spelledB, "open", true], [C, "open", true]]);
  // Every observation below names B the way the poller reads it, not the way it was recorded.
  f.registry.reconcileClosedSiblingPrs(new Set([B]));
  assert.deepEqual(stacked(f), [[spelledB, "closed", false], [C, "open", true]]);
  assert.deepEqual(f.registry.closedStackedPrUrls(), [spelledB], "polled once, under one spelling");
  f.registry.reconcileReopenedSiblingPrs(new Set([B]));
  assert.deepEqual(stacked(f), [[spelledB, "open", true], [C, "open", true]]);
  f.registry.reconcilePrMerges(new Map([[B, Date.now()], [C, Date.now()]]));
  await settleTicks();
  assert.deepEqual(stacked(f), [[spelledB, "merged", false], [C, "merged", false]]);
});

test("a split-out primary leaves the decision list once it closes itself", async () => {
  const f = await splitOutPrimary("split-primary-closes");
  f.registry.reconcileClosedSiblingPrs(new Set([A]));
  await settleTicks();
  assert.deepEqual(taskReadSnapshot(f.task()).stackDecisionPrs, [B]);
  // B closes unmerged: nobody is going to land it, so nothing is left to decide.
  f.registry.reconcileClosedSiblingPrs(new Set([B]));
  await settleTicks();
  assert.equal(taskReadSnapshot(f.task()).stackDecisionPrs, undefined);
});

test("a mid-turn move to unrelated work with no second pull request ends the claim when the turn ends", async () => {
  const f = fleet("split-never-happened", true);
  f.created(A);
  f.poll();
  f.hook({ event: "UserPromptSubmit", prompt: "now look at something else" });
  f.checkout("fix/unrelated");
  assert.equal(f.task().status, "running", "mid-turn, the claim is not ended yet");
  // The turn ends and the agent opened nothing more: a branch switch alone is unrelated work.
  f.hook({});
  await settleTicks();
  assert.equal(f.task().status, "cancelled", "the ordinary branch-change rule applies at the turn's end");
  f.poll({ state: "merged", branch: "fix/unrelated" });
  await settleTicks();
  assert.notEqual(f.task().status, "done");
  assert.deepEqual(f.killed, [], "the session now doing unrelated work is not closed for A's merge");
});

test("two spellings of one pull request are still one pull request when the session moves to unrelated work", async () => {
  const f = fleet("single-pr-two-spellings", true);
  f.created(A);
  // The same creation is reported again with the owner spelled differently.
  f.created("https://github.com/Example/repo/pull/101");
  f.poll();
  f.checkout("fix/unrelated");
  assert.equal(f.task().status, "cancelled", "one pull request, however spelled, is not a stack");
  assert.deepEqual(workEpisodeSiblingPrsForTask(f.taskId), [], "the second spelling is not a sibling of A");
});

test("rows already stored under two spellings of one pull request count as one open creation", () => {
  const f = fleet("stored-two-spellings");
  f.created(A);
  // A row written before spellings were folded together, under the owner spelled differently.
  openDb().prepare(
    `INSERT INTO work_episode_sibling_prs (episode_id, pr_url, session_id, task_id, branch, in_checkout_repo,
       needs_decision, pr_state, recorded_at, updated_at)
     VALUES (?, ?, ?, ?, 'feat/a', 1, 0, 'open', ?, ?)`,
  ).run(f.episode.episodeId, "https://github.com/Example/repo/pull/101", f.id, f.taskId, Date.now(), Date.now());
  assert.equal(openStackCreationsForEpisode(f.episode.episodeId, f.taskId, null).length, 1);
  f.checkout("fix/unrelated");
  assert.equal(f.task().status, "cancelled", "the stored second spelling does not make a stack");
});

test("one pull request in each of two checkout remotes is not a stack when the session moves to unrelated work", () => {
  const f = fleet("two-remotes-one-each", true);
  // The checkout pushes to a second GitHub repository as well.
  execFileSync("git", ["remote", "add", "upstream", "git@github.com:example/other.git"], { cwd: f.cwd, stdio: "ignore" });
  f.created(A);
  f.created("https://github.com/example/other/pull/5");
  f.checkout("fix/unrelated");
  assert.equal(f.task().status, "cancelled", "one pull request per repository is no same-repository stack");
});

test("a single pull request's session cutting the stack's next branch from it keeps its task", () => {
  const f = fleet("single-pr-continues");
  f.created(A);
  f.poll();
  // feat/b is cut from feat/a: its HEAD contains A's branch tip.
  f.checkout("feat/b");
  assert.equal(f.task().status, "running", "B's branch builds on A, so the session is continuing its stack");
  assert.equal(f.registry.workEpisodeForTask(f.taskId)?.prUrl, A);
});

test("a branch move with no creation evidence keeps the existing rule and ends the claim", () => {
  const f = fleet("checkout-unproven");
  // The poller adopted A, but nothing watched this session's agent create it.
  f.poll();
  f.checkout("feat/elsewhere");
  assert.equal(f.task().status, "cancelled");
});

test("a pull request in another repository, or one another task owns, never keeps a branch move", async () => {
  const other = fleet("checkout-other-repo");
  // The only creation this episode has is in a repository the checkout does not push to.
  other.created("https://github.com/example/elsewhere/pull/7");
  other.checkout("feat/b");
  assert.equal(other.task().status, "cancelled", "the existing branch-change rule applies");

  const owned = fleet("checkout-owned-elsewhere");
  owned.registry.upsertTask(baseTask({ id: "task-owner-of-8", title: "Owner", status: "running", sessionId: null }));
  bindTaskWorkEpisode({
    taskId: "task-owner-of-8", episodeId: "owner-episode", sessionId: "owner-session", agentSessionId: "owner-agent",
    branch: "feat/owner", prUrl: "https://github.com/example/repo/pull/8", prHeadSha: "x", mergedAt: null,
    boundAt: 1, updatedAt: 1,
  });
  // Same repository, but another task tracks it as its own pull request.
  owned.created("https://github.com/example/repo/pull/8");
  owned.checkout("feat/b");
  assert.equal(owned.task().status, "cancelled", "a pull request another task owns is not this session's stack");
});

test("a closed sibling whose state this tick cannot confirm holds the task while another lands", async (t) => {
  overrideFeatureFlag(t, "managed-session-completion", false);
  githubLandsOnMain();
  const f = fleet("unconfirmed-close", true);
  openStack(f);
  const urlState = new PrUrlPollState();
  const t0 = 10_000_000;
  await tick(f, urlState, t0, { [B]: { state: "closed" }, [C]: { state: "open" } });
  assert.deepEqual(stacked(f), [[B, "closed", false], [C, "open", true]]);

  // B's lookup returns nothing this tick (it may have been reopened), while C merges.
  await tick(f, urlState, t0 + 60_000, { [C]: { state: "merged", mergedAt: t0 + 30_000 } });
  assert.equal(f.task().status, "running", "an unconfirmed close does not let C finish the task");
  assert.equal(f.dependentSatisfied(), false);
  assert.deepEqual(f.killed, []);
  assert.deepEqual(stacked(f), [[B, "open", true], [C, "merged", false]]);

  // The next tick reads B closed again: the close is confirmed and the task completes.
  await tick(f, urlState, t0 + 120_000, { [B]: { state: "closed" } });
  assert.equal(f.task().status, "done");
  assert.equal(f.dependentSatisfied(), true);
  assert.deepEqual(f.killed, [f.id]);
});

/** GitHub, for the stacked-merge gate: B merged into A's branch, A based on the default branch. */
function bMergedIntoA(): () => void {
  return replaceStackGitHub({
    prRefs: async (_cwd, url) => ({ ok: true, value: { state: "MERGED", isDraft: false, headSha: "h".repeat(40),
      headRefName: url === B ? "feat/b" : "feat/a", baseRefName: url === B ? "feat/a" : "main", defaultBranch: "main",
      mergeCommitSha: null } }),
    isAncestor: async () => ({ ok: false, error: "unused" }),
    compare: async () => ({ ok: false, error: "unused" }),
    mergeBase: async () => ({ ok: false, error: "unused" }),
    branchSha: async () => ({ ok: false, reason: "unused", outcomeUnknown: false }),
    repositories: async () => [{ owner: "example", repo: "repo" }],
    primaryRepository: async () => ({ owner: "example", repo: "repo" }),
    retarget: async () => ({ ok: true }),
  });
}

test("a closed sibling read merged into A's branch holds the task again while C lands in the same tick", async () => {
  restoreGitHub = bMergedIntoA();
  const f = fleet("closed-then-held-merge", true);
  openStack(f);
  const urlState = new PrUrlPollState();
  const t0 = 10_000_000;
  await tick(f, urlState, t0, { [B]: { state: "closed" }, [C]: { state: "open" } });
  assert.deepEqual(stacked(f), [[B, "closed", false], [C, "open", true]]);
  // B is reopened and merged into A's branch, not the default branch; C lands on main in the same tick.
  await tick(f, urlState, t0 + 60_000, {
    [B]: { state: "merged", mergedAt: t0 + 20_000 }, [C]: { state: "merged", mergedAt: t0 + 30_000 },
  });
  assert.deepEqual(stacked(f), [[B, "open", true], [C, "merged", false]], "B's held merge is not a confirmed close");
  assert.equal(f.task().status, "running", "B holds the task");
  assert.deepEqual(f.killed, [], "the session is not closed");
  assert.equal(f.dependentSatisfied(), false, "the dependent stays blocked");
});

test("the poll that first adopts a primary already merged into its parent's branch does not land it", async () => {
  restoreGitHub = bMergedIntoA();
  const f = fleet("first-adoption-stray", true);
  f.created(A);
  f.checkout("feat/b");
  f.created(B);
  // No poll has adopted anything yet: the first tick on B's branch already reads B merged.
  assert.equal(f.registry.workEpisodeForTask(f.taskId)?.prUrl ?? null, null, "no primary is bound before the tick");
  await pollAndReconcilePrs(
    f.registry,
    async () => ({ url: B, number: 102, state: "merged", checks: "passing", createdAt: f.episode.startedAt + 10,
      mergedAt: f.episode.startedAt + 1_000, headSha: "head-b", worktreeHeadSha: "head-b" }),
    async (url) => (url === A ? { state: "closed", mergedAt: null } : null),
    new PrUrlPollState(),
    10_000_000,
    async () => null,
    () => [],
    new StackMergeWatch(),
  );
  await settleTicks();
  assert.equal(f.registry.workEpisodeForTask(f.taskId)?.mergedAt ?? null, null,
    "B's merge into A's branch is not recorded as the task's work landing on its first adoption");

  // A later tick: A is read closed without merging. Nothing of the stack reached the default branch.
  await pollAndReconcilePrs(
    f.registry,
    async () => ({ url: B, number: 102, state: "merged", checks: "passing", createdAt: f.episode.startedAt + 10,
      mergedAt: f.episode.startedAt + 1_000, headSha: "head-b", worktreeHeadSha: "head-b" }),
    async (url) => (url === A ? { state: "closed", mergedAt: null } : null),
    new PrUrlPollState(),
    10_000_001,
    async () => null,
    () => [],
    new StackMergeWatch(),
  );
  await settleTicks();
  assert.equal(f.registry.workEpisodeForTask(f.taskId)?.mergedAt ?? null, null);
  assert.notEqual(f.task().status, "done", "nothing of the stack reached the default branch");
  assert.equal(f.dependentSatisfied(), false);
  assert.deepEqual(f.killed, []);
});

test("before any primary is bound, pull requests outside the checkout's repository never join the merge gate", () => {
  const f = fleet("other-repo-pair-unadopted");
  // The session's checkout is example/repo. Before any poll adopted a primary, it opens two
  // pull requests together in an unrelated repository.
  const X = "https://github.com/example/elsewhere/pull/7";
  const Y = "https://github.com/example/elsewhere/pull/8";
  f.created(X);
  f.created(Y);
  assert.equal(f.registry.workEpisodeForTask(f.taskId)?.prUrl ?? null, null, "no primary is bound yet");
  assert.equal(f.registry.isStackedTaskPr(X, null), false, "X is not part of the checkout's stack");
  assert.equal(f.registry.isStackedTaskPr(Y, null), false, "Y is not part of the checkout's stack");

  // A verified pair in the checkout's own repository still holds from the first poll.
  f.created(A);
  f.created(B);
  assert.equal(f.registry.isStackedTaskPr(A, null), true);
  assert.equal(f.registry.isStackedTaskPr(B, null), true);
  assert.equal(f.registry.isStackedTaskPr(X, null), false, "the unrelated pair stays out after the real stack appears");
});

test("pull requests in another repository than the bound primary never join its stack's merge gate", () => {
  const f = fleet("other-repo-pair");
  f.created(A);
  f.poll();
  assert.equal(f.registry.workEpisodeForTask(f.taskId)?.prUrl, A, "A, in example/repo, is the bound primary");
  // The same session also opens two pull requests together in an unrelated repository.
  const X = "https://github.com/example/elsewhere/pull/7";
  const Y = "https://github.com/example/elsewhere/pull/8";
  f.created(X);
  f.created(Y);
  assert.equal(f.registry.isStackedTaskPr(X, null), false, "X is not part of example/repo's stack");
  assert.equal(f.registry.isStackedTaskPr(Y, null), false, "Y is not part of example/repo's stack");
  assert.equal(f.registry.isStackedTaskPr(A, null), false, "a pair in another repository does not make A stacked");
  assert.deepEqual(workEpisodeSiblingPrsForTask(f.taskId), []);
});

test("a pull request another task owns keeps its own merge handling when this session also recorded it", () => {
  const f = fleet("owned-elsewhere-gate");
  f.created(A);
  f.checkout("feat/b");
  f.created(B);
  // Before any poll adopted a primary, A and B together are this task's stack.
  assert.equal(f.registry.isStackedTaskPr(B, null), true, "an unowned companion makes B part of this stack");

  // Another task already owns B as its own pull request, as an ordinary task with no stack.
  f.registry.upsertTask(baseTask({ id: "task-owns-b", title: "Owns B", status: "running", sessionId: null }));
  bindTaskWorkEpisode({
    taskId: "task-owns-b", episodeId: "owns-b-episode", sessionId: "owns-b-session", agentSessionId: "owns-b-agent",
    branch: "feat/b", prUrl: "https://github.com/Example/repo/pull/102", prHeadSha: "x", mergedAt: null,
    boundAt: 1, updatedAt: 1,
  });
  assert.equal(f.registry.isStackedTaskPr(B, null), false,
    "this task's creation record does not put the other task's pull request under the stack gate");
  assert.equal(f.registry.isStackedTaskPr(B, "task-owns-b"), false, "B keeps its owner's ordinary merge handling");
  assert.equal(f.registry.isStackedTaskPr(A, null), false, "A has no unowned companion left, so it is not a stack");
});

test("a primary another task also tracks keeps that task's merge handling and needs an explicit decision here", async (t) => {
  overrideFeatureFlag(t, "managed-session-completion", false);
  const f = fleet("disputed-primary", true);
  // The session left A's branch before A was adopted: B is this task's primary, A its sibling.
  f.created(A);
  f.checkout("feat/b");
  f.created(B);
  f.poll({ url: B, number: 102, branch: "feat/b", headSha: "head-b", worktreeHeadSha: "head-b" });
  assert.equal(f.registry.workEpisodeForTask(f.taskId)?.prUrl, B);
  assert.equal(f.registry.isStackedTaskPr(B, null), true, "undisputed, B is a member of this task's stack");

  // Another, ordinary task also tracks B as its own pull request: the association is disputed.
  f.registry.upsertTask(baseTask({ id: "task-also-b", title: "Also B", status: "running", sessionId: null }));
  bindTaskWorkEpisode({
    taskId: "task-also-b", episodeId: "also-b-episode", sessionId: "also-b-session", agentSessionId: "also-b-agent",
    branch: "feat/b", prUrl: B, prHeadSha: "x", mergedAt: null, boundAt: 1, updatedAt: 1,
  });
  assert.equal(f.registry.isStackedTaskPr(B, "task-also-b"), false, "the other task keeps its ordinary merge handling");
  assert.equal(f.registry.isStackedTaskPr(B, null), false, "this task's stack does not extend its rule to a disputed pull request");
  assert.deepEqual(taskReadSnapshot(f.task()).stackOwnershipConflicts, [{ prUrl: B, otherTaskIds: ["task-also-b"] }],
    "the decision the operator owes is visible on the task");

  // B merges and A closes: nothing settles on its own while ownership of B is undecided.
  f.poll({ url: B, number: 102, branch: "feat/b", state: "merged", headSha: "head-b", worktreeHeadSha: "head-b" });
  f.byUrl([], [A]);
  await settleTicks();
  assert.equal(f.task().status, "running", "a disputed primary does not complete the task");
  assert.equal(f.dependentSatisfied(), false, "dependents wait for the operator's decision");
  assert.deepEqual(f.killed, [], "the session is not closed");

  // The session goes away: the hold names the disputed pull request, the other task and Mark done.
  f.registry.emit("event", { type: "session_remove", id: f.id });
  await settleTicks();
  const held = f.task();
  assert.equal(held.status, "failed");
  assert.match(held.error ?? "", /pull\/102/);
  assert.match(held.error ?? "", /Also B/);
  assert.match(held.error ?? "", /Mark done resolves the stack hold/);
  assert.match(held.error ?? "", /still waits for its selected episode's verified delivery/,
    "the message does not promise a release that merge prerequisites may still block");
  assert.doesNotMatch(held.error ?? "", /releases its dependents/);
  assert.equal(f.dependentSatisfied(), false);

  // Mark done is the explicit decision: it resolves the stack hold, and B has merged, so the
  // dependent's selected episode has its verified delivery.
  await f.tasks.complete(f.taskId, `merged ${B}`, B);
  await settleTicks();
  assert.equal(f.task().status, "done");
  assert.equal(f.dependentSatisfied(), true);
  assert.equal(taskReadSnapshot(f.task()).stackOwnershipConflicts, undefined, "the decision is recorded");
});

test("a disputed primary's pending decision survives the idle owner switching to an independent branch", async () => {
  const f = fleet("disputed-branch-move", true);
  f.created(A);
  f.checkout("feat/b");
  f.created(B);
  f.poll({ url: B, number: 102, branch: "feat/b", headSha: "head-b", worktreeHeadSha: "head-b" });
  f.registry.upsertTask(baseTask({ id: "task-also-b-2", title: "Also B", status: "running", sessionId: null }));
  bindTaskWorkEpisode({
    taskId: "task-also-b-2", episodeId: "also-b-2-episode", sessionId: "also-b-2-session", agentSessionId: "also-b-2-agent",
    branch: "feat/b", prUrl: B, prHeadSha: "x", mergedAt: null, boundAt: 1, updatedAt: 1,
  });
  // A, the only sibling, closes while B is still open: no sibling holds the task, the dispute does.
  f.byUrl([], [A]);
  await settleTicks();
  assert.deepEqual(stacked(f), [[A, "closed", false]]);
  assert.deepEqual(taskReadSnapshot(f.task()).stackOwnershipConflicts, [{ prUrl: B, otherTaskIds: ["task-also-b-2"] }]);
  // The idle owner switches to a branch cut from main, as discovery reads it.
  f.checkout("fix/unrelated");
  await settleTicks();
  assert.equal(f.task().status, "running", "the branch move does not end the claim the decision is read from");
  assert.equal(f.registry.workEpisodeForTask(f.taskId)?.prUrl, B);
  assert.deepEqual(taskReadSnapshot(f.task()).stackOwnershipConflicts, [{ prUrl: B, otherTaskIds: ["task-also-b-2"] }],
    "the operator's pending decision is still on the task");
  assert.equal(f.dependentSatisfied(), false);
});

test("a pull request another task owns stays out of the sibling set however its URL is cased", async () => {
  const f = fleet("owned-elsewhere-case");
  f.created(A);
  f.poll();
  f.registry.upsertTask(baseTask({ id: "task-case-child", title: "Child", status: "running", sessionId: null }));
  bindTaskWorkEpisode({
    taskId: "task-case-child", episodeId: "case-child-episode", sessionId: "case-child-session",
    agentSessionId: "case-child-agent", branch: "feat/child", prUrl: "https://github.com/example/repo/pull/92",
    prHeadSha: "x", mergedAt: null, boundAt: 1, updatedAt: 1,
  });
  // The agent's own creation names the same pull request with the owner spelled differently.
  f.created("https://github.com/Example/repo/pull/92");
  assert.deepEqual(workEpisodeSiblingPrsForTask(f.taskId), [], "the other task's pull request gets no second owner");
  assert.deepEqual(unresolvedSiblingPrsForTask(f.taskId), []);

  f.poll({ state: "merged" });
  await settleTicks();
  assert.equal(f.task().status, "done", "the task completes on its one pull request as it always did");
  assert.equal(f.dependentSatisfied(), true);
});

test("a primary adopted after leaving its parent's branch does not land by merging into that branch", async () => {
  // GitHub: B, the primary here, merged into A's branch rather than the default branch.
  restoreGitHub = bMergedIntoA();
  const f = fleet("primary-stray", true);
  f.created(A);
  f.checkout("feat/b");
  f.created(B);
  f.poll({ url: B, number: 102, branch: "feat/b", headSha: "head-b", worktreeHeadSha: "head-b" });
  assert.equal(f.registry.workEpisodeForTask(f.taskId)?.prUrl, B, "B became the primary, A its sibling");

  // One real poller tick: the session's branch reports B merged (into A's branch), and A, the
  // only sibling, is read closed without merging.
  await pollAndReconcilePrs(
    f.registry,
    async () => ({ url: B, number: 102, state: "merged", checks: "passing", createdAt: f.episode.startedAt + 10,
      mergedAt: f.episode.startedAt + 1_000, headSha: "head-b", worktreeHeadSha: "head-b" }),
    async (url) => (url === A ? { state: "closed", mergedAt: null } : null),
    new PrUrlPollState(),
    10_000_000,
    async () => null,
    () => [],
    new StackMergeWatch(),
  );
  await settleTicks();
  assert.equal(f.registry.workEpisodeForTask(f.taskId)?.mergedAt, null,
    "B's merge into A's branch is not recorded as the task's work landing");
  assert.deepEqual(stacked(f), [[A, "closed", false]]);
  assert.notEqual(f.task().status, "done", "nothing of the stack reached the default branch");
  assert.equal(f.dependentSatisfied(), false);
  assert.deepEqual(f.killed, []);
});

test("a sibling read closed under one spelling and open under another still holds while C lands", async () => {
  githubLandsOnMain();
  const f = fleet("conflicting-spellings", true);
  openStack(f);
  // A row stored before spellings were folded together: the poller now reads B under two URLs.
  const spelledB = "https://github.com/Example/Repo/pull/102";
  openDb().prepare(
    `INSERT INTO work_episode_sibling_prs (episode_id, pr_url, session_id, task_id, branch, in_checkout_repo,
       needs_decision, pr_state, recorded_at, updated_at)
     VALUES (?, ?, ?, ?, 'feat/a', 1, 0, 'open', ?, ?)`,
  ).run(f.episode.episodeId, spelledB, f.id, f.taskId, Date.now(), Date.now());
  const asked: string[] = [];
  // In one tick A has merged, C lands, and the two reads of B disagree: closed, and open.
  await tick(f, new PrUrlPollState(), 10_000_000, {
    [B]: { state: "closed" }, [spelledB]: { state: "open" }, [C]: { state: "merged", mergedAt: 10_000_000 - 1 },
  }, asked);
  assert.ok(asked.includes(B) && asked.includes(spelledB), "both spellings were read this tick");
  assert.ok(stacked(f)?.some(([url, state, holds]) => pullRequestKey(String(url)) === pullRequestKey(B) && state === "open" && holds),
    "B, read open under one spelling, is not settled closed by the other");
  assert.equal(f.task().status, "running", "C's merge does not complete a task B still holds");
  assert.deepEqual(f.killed, [], "the session that owns B stays open");
  assert.equal(f.dependentSatisfied(), false, "the dependent stays blocked");
});

test("a quoted origin URL in the checkout's Git config still makes its creations a stack before adoption", async () => {
  restoreGitHub = bMergedIntoA();
  const f = fleet("quoted-origin", true);
  // Git writes and reads this value quoted; it names the same remote as the unquoted form.
  const config = join(f.cwd, ".git", "config");
  const plain = readFileSync(config, "utf8");
  writeFileSync(config, plain.replace(/url = (\S+)/, 'url = "$1" # the stack\'s origin'));
  assert.notEqual(readFileSync(config, "utf8"), plain, "the origin URL is quoted");
  f.created(A);
  f.checkout("feat/b");
  f.created(B);
  assert.equal(f.registry.workEpisodeForTask(f.taskId)?.prUrl ?? null, null, "no primary is bound before the tick");
  assert.equal(f.registry.isStackedTaskPr(B, f.taskId), true, "B is in the repository the checkout pushes to");
  await pollAndReconcilePrs(
    f.registry,
    async () => ({ url: B, number: 102, state: "merged", checks: "passing", createdAt: f.episode.startedAt + 10,
      mergedAt: f.episode.startedAt + 1_000, headSha: "head-b", worktreeHeadSha: "head-b" }),
    async (url) => (url === A ? { state: "open", mergedAt: null } : null),
    new PrUrlPollState(),
    10_000_000,
    async () => null,
    () => [],
    new StackMergeWatch(),
  );
  await settleTicks();
  assert.equal(f.registry.workEpisodeForTask(f.taskId)?.mergedAt ?? null, null,
    "B's merge into A's branch is not recorded as the task's work landing on its first adoption");
  assert.notEqual(f.task().status, "done");
  assert.equal(f.dependentSatisfied(), false);
  assert.deepEqual(f.killed, []);
});

test("an episode rebound to a successor session keeps its open siblings, which still hold the task", async () => {
  const f = fleet("rebound-siblings");
  openStack(f);
  f.poll({ state: "merged" });
  await settleTicks();
  assert.equal(f.task().status, "running", "A merged while B and C are open");
  // The managed runtime moves to a successor session, as verified adoption rebinds it.
  const successor = `${f.id}-successor`;
  const changes = inTransaction(() =>
    rebindWorkEpisodeSession(f.episode.episodeId, f.id, successor, `${f.id}-agent`, f.taskId));
  for (const change of changes) f.registry.upsertTask(change.updated);
  f.registry.upsertTask({ ...f.task(), sessionId: successor, updatedAt: Date.now() });
  const owners = openDb().prepare(
    "SELECT DISTINCT session_id FROM work_episode_sibling_prs WHERE episode_id=?",
  ).all(f.episode.episodeId).map((row) => row.session_id);
  assert.deepEqual(owners, [successor], "the durable sibling records name the successor session");
  assert.deepEqual(stacked(f), [[B, "open", true], [C, "open", true]]);
  assert.equal(f.task().status, "running", "the siblings still hold the task");
  assert.equal(f.dependentSatisfied(), false);
  // The siblings land: the hold they kept under the successor releases.
  f.byUrl([[B, Date.now()], [C, Date.now()]]);
  await settleTicks();
  assert.deepEqual(stacked(f), [[B, "merged", false], [C, "merged", false]]);
  assert.equal(f.task().status, "done");
  assert.equal(f.dependentSatisfied(), true);
});

test("a work episode row with no task never makes a sibling another task's", () => {
  const f = fleet("taskless-episode-row");
  openStack(f);
  // A secondary-repository row some other episode keeps with no task bound to it.
  openDb().prepare(
    `INSERT INTO work_episode_prs (episode_id, repo_root, session_id, task_id, pr_url, pr_state, updated_at)
     VALUES ('unbound-episode', '/elsewhere', 'unbound-session', NULL, ?, 'open', ?)`,
  ).run(B, Date.now());
  assert.deepEqual(stacked(f), [[B, "open", true], [C, "open", true]], "B is still this task's sibling");
  assert.equal(taskReadSnapshot(f.task()).stackOwnershipConflicts, undefined, "and no task with an empty id owns it");
});

test("a closed sibling read open in the tick the primary first merges holds the task", async () => {
  githubLandsOnMain();
  const f = fleet("reopen-before-primary", true);
  openStack(f);
  const urlState = new PrUrlPollState();
  const at = 10_000_000;
  const pollWith = (aState: "open" | "merged", byUrl: Record<string, "open" | "closed" | "merged">, now: number) =>
    pollAndReconcilePrs(
      f.registry,
      async () => ({ url: A, number: 101, state: aState, checks: "passing", createdAt: f.episode.startedAt + 10,
        mergedAt: aState === "merged" ? f.episode.startedAt + 1_000 : null, headSha: "head-a", worktreeHeadSha: "head-a" }),
      async (url) => (byUrl[url] ? { state: byUrl[url]!, mergedAt: byUrl[url] === "merged" ? now - 1 : null } : null),
      urlState, now, async () => null, () => [], new StackMergeWatch(),
    );
  // B closes and C lands while A is still open.
  await pollWith("open", { [B]: "closed", [C]: "merged" }, at);
  await settleTicks();
  assert.deepEqual(stacked(f), [[B, "closed", false], [C, "merged", false]]);
  // A merges in the same tick B is read open again: B's hold is back before A's merge settles.
  await pollWith("merged", { [B]: "open", [C]: "merged" }, at + 60_000);
  await settleTicks();
  assert.deepEqual(stacked(f), [[B, "open", true], [C, "merged", false]]);
  assert.equal(f.task().status, "running", "A's merge does not complete a task B holds again");
  assert.deepEqual(f.killed, []);
  assert.equal(f.dependentSatisfied(), false);
});

test("a pull request created right after a branch switch is flagged before discovery sees the switch", () => {
  const f = fleet("switch-then-create");
  f.created(A);
  f.poll();
  // The agent checks out a branch cut from main and opens B before discovery refreshes the session.
  writeFileSync(join(f.cwd, ".git", "HEAD"), "ref: refs/heads/fix/unrelated\n");
  f.created(B);
  const row = openDb().prepare(
    "SELECT branch, needs_decision FROM work_episode_sibling_prs WHERE episode_id = ? AND pr_url = ?",
  ).get(f.episode.episodeId, B) as { branch: string; needs_decision: number };
  assert.deepEqual({ ...row }, { branch: "fix/unrelated", needs_decision: 1 },
    "B records the branch it was opened from, and the operator's decision it owes");
  assert.equal(f.registry.getSession(f.id)?.gitBranch, "feat/a", "the session's branch stays discovery's to move");
});

test("a scout's merge-driven completion is not written while a sibling reopened during archive verification", async () => {
  let entered!: () => void;
  let release!: () => void;
  const verifying = new Promise<void>((resolve) => { entered = resolve; });
  const paused = new Promise<void>((resolve) => { release = resolve; });
  const gate: TaskArchiveGate = {
    ensureReady: async () => {
      entered();
      await paused;
      return { ok: true };
    },
    settleBeforeCleanup: async () => ({ ok: true }),
  };
  const f = fleet("scout-reopen", true, gate);
  openStack(f);
  f.byUrl([[C, Date.now()]], [B]);
  // A merges with B closed and C landed: the stack no longer holds, and completion awaits the archive.
  f.poll({ state: "merged" });
  await verifying;
  // B reopens while the archive is being verified.
  f.registry.reconcileReopenedSiblingPrs(new Set([B]));
  release();
  await settleTicks();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.notEqual(f.task().status, "done", "the reopened B still holds the scout");
  assert.deepEqual(f.killed, [], "its session is not closed past the hold");
  assert.deepEqual(stacked(f), [[B, "open", true], [C, "merged", false]]);
});

test("selecting a session as a dependency while its stack holds does not satisfy the edge", async () => {
  const f = fleet("session-selected-held");
  openStack(f);
  f.poll({ state: "merged" });
  await settleTicks();
  assert.equal(f.registry.getSession(f.id)?.prState, "merged", "the session's primary has merged");
  const late = f.tasks.create({
    repoRoot: "/repo", intent: "do the later work", title: "Selected by session", kind: "ship", agent: "claude",
    backlog: true, dependencies: [{ type: "session", sessionId: f.id }],
  });
  const edge = () => f.registry.getTask(late.id)?.dependencies.find((d) => d.type === "task" && d.taskId === f.taskId);
  assert.ok(edge(), "the session resolves to its task");
  assert.equal(edge()?.satisfiedAt ?? null, null, "B and C still hold the task");
  f.byUrl([[B, Date.now()], [C, Date.now()]]);
  await settleTicks();
  assert.notEqual(edge()?.satisfiedAt ?? null, null, "the last sibling landing releases it");
});
