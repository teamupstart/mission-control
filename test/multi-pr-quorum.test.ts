import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mkTask as baseTask } from "./helpers/session-fixture.ts";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type { Task, TaskRepoEntry } from "../src/shared/types.ts";
import {
  changedTaskRepos,
  repoChangeVerdict,
  taskMergeQuorum,
  taskRepoRefs,
} from "../src/shared/task-repos.ts";
import { tempDir } from "./temp-root.mjs";

// The all-merged completion quorum, and the changed-set rule underneath it.
//
// What is at stake: a task that shipped half its work. A multi-repo dispatch is one agent
// asked for one pull request per repository it changed, and the adopted decision is that the
// task is not over until every one of them has landed. Getting that wrong in the permissive
// direction marks a task done - satisfying its dependents, releasing its slot, and letting an
// operator stop looking - while a repository's changes sit unmerged.
//
// The subtle half is the PRIMARY. Its baseline lives on `tasks.base_sha` and its pull request
// lives on the work-episode binding, while every secondary's live in `task_repos` and
// `work_episode_prs`. A rule that iterates the child tables alone is silently a rule about
// secondaries only - it looks right, it passes an all-merged test, and it completes a task
// whose primary was changed and never shipped. `holds when the primary changed but opened no
// pull request` below is that case, and it is the reason the predicate is shared with the
// phase that creates review runs rather than written twice.

const home = tempDir("mission-multi-pr-quorum-");
process.env.HARNESS_HOME = home;
const { Registry } = await import("../src/server/registry.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { setShippingConfig } = await import("../src/server/shipping/config.ts");
const { pollAndReconcilePrs } = await import("../src/server/pr.ts");
const { closeDb, openDb, managedTasksAwaitingPrMerge, bindTaskWorkEpisode, replaceSessionWorkEpisode, recordWorkEpisodeRepoPr, markWorkEpisodeMerged, historicalTaskWorkEpisodeBindingsForTask } = await import("../src/server/db.ts");

const managers: InstanceType<typeof TaskManager>[] = [];
after(() => {
  for (const manager of managers.splice(0)) manager.stopMissionSessionClosures();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const PRIMARY_BASE = "a".repeat(40);
const EXTRA_BASE = "b".repeat(40);
const MOVED = "c".repeat(40);
const NOW = 5_000_000;

function entry(over: Partial<TaskRepoEntry> = {}): TaskRepoEntry {
  return {
    repoRoot: "/other",
    worktreePath: "/wt/task-1",
    branch: "feat/work",
    provider: "git",
    worktreeLeaseId: null,
    baseSha: EXTRA_BASE,
    prUrl: null,
    prState: null,
    mergedAt: null,
    ...over,
  };
}

function multiRepoTask(over: Partial<Task> = {}): Task {
  return baseTask({
    id: "task-1",
    repoRoot: "/repo",
    worktreePath: "/wt/task-0",
    branch: "feat/work",
    provider: "git",
    baseSha: PRIMARY_BASE,
    extraRepos: [entry()],
    ...over,
  });
}

// ---- the shared predicate ------------------------------------------------------------------

test("the repo set a task owns pull requests for always begins with the primary", () => {
  const refs = taskRepoRefs(multiRepoTask({ extraRepos: [entry(), entry({ repoRoot: "/third" })] }));
  assert.deepEqual(
    refs.map((r) => [r.repoRoot, r.role, r.position]),
    [
      ["/repo", "primary", 0],
      ["/other", "secondary", 1],
      ["/third", "secondary", 2],
    ],
    "the primary is a repository like any other, and it is first",
  );
  // The invariant that keeps every rule built on this identical for the tasks that are
  // nearly all of them.
  assert.deepEqual(
    taskRepoRefs(baseTask({ repoRoot: "/repo" })).map((r) => r.repoRoot),
    ["/repo"],
  );
});

test("a repo is changed by a pull request or by a head that moved, and by nothing else", () => {
  const [primary] = taskRepoRefs(multiRepoTask());
  assert.ok(primary);
  const at = (facts: Parameters<typeof repoChangeVerdict>[1]) => repoChangeVerdict(primary, facts);

  // A pull request is proof, and it outlives the worktree - which is the whole reason it is
  // the first clause rather than a consequence of the second.
  assert.equal(at({ prUrl: "https://github.com/o/r/pull/1", headSha: PRIMARY_BASE }), "changed");
  assert.equal(at({ prUrl: null, headSha: MOVED }), "changed");
  assert.equal(at({ prUrl: null, headSha: PRIMARY_BASE }), "unchanged");
  // Looked and could not answer - a tree that was torn down. Unchanged, because the
  // alternative is a task that can never complete once its checkouts are reclaimed.
  assert.equal(at({ prUrl: null, headSha: null }), "unchanged");
  // Nobody has looked yet. NOT the same answer, and the difference is what stops a restart
  // completing a task on one merged sibling before anything has read the others.
  assert.equal(at({ prUrl: null }), "unknown");

  // No baseline recorded (every task dispatched before the column existed) and no worktree
  // provisioned both read as unchanged: neither can be compared, and neither may hold a
  // task hostage.
  const noBaseline = taskRepoRefs(multiRepoTask({ baseSha: null }))[0]!;
  assert.equal(repoChangeVerdict(noBaseline, { prUrl: null, headSha: MOVED }), "unchanged");
  const noTree = taskRepoRefs(multiRepoTask({ worktreePath: null }))[0]!;
  assert.equal(repoChangeVerdict(noTree, { prUrl: null, headSha: MOVED }), "unchanged");
});

test("the changed set covers the primary, not only the attached repos", () => {
  const task = multiRepoTask();
  // The primary moved off its baseline; the secondary did not.
  const changed = changedTaskRepos(task, (ref) =>
    ref.role === "primary"
      ? { prUrl: null, headSha: MOVED }
      : { prUrl: null, headSha: EXTRA_BASE },
  );
  assert.deepEqual(changed.map((c) => c.ref.repoRoot), ["/repo"]);
});

test("the quorum names what it is waiting for, and is never satisfied by nothing", () => {
  const task = multiRepoTask();
  const waiting = taskMergeQuorum(task, (ref) =>
    ref.role === "primary"
      ? { prUrl: "https://github.com/o/r/pull/1", mergedAt: NOW, headSha: MOVED }
      : { prUrl: "https://github.com/o/r/pull/2", mergedAt: null, headSha: MOVED },
  );
  assert.equal(waiting.satisfied, false);
  assert.deepEqual(waiting.holds.map((h) => [h.reason, h.ref.repoRoot]), [["unmerged", "/other"]]);

  // A task nothing can be shown to have changed is not a completed task.
  const empty = taskMergeQuorum(task, (ref) => ({ prUrl: null, headSha: ref.baseSha }));
  assert.equal(empty.satisfied, false);
  assert.deepEqual(empty.holds, []);
  assert.deepEqual(empty.merged, []);
});

// ---- the reconciler ------------------------------------------------------------------------

function discovered(id: string, cwd: string): DiscoveredSession {
  return {
    syntheticId: id,
    agent: "claude",
    name: `agent-${id}`,
    nameSource: "process",
    cwd,
    gitBranch: "feat/work",
    gitRoot: "/repo",
    repoRoot: "/repo",
    pid: 100,
    tty: null,
    terminals: [],
    startedAt: 0,
  };
}

/**
 * A dispatched multi-repo task whose agent has since gone away - the state in which the
 * reconciler, rather than either session-shaped path, is what decides.
 */
function fixture(id: string, over: Partial<Task> = {}, cwd = `/wt/${id}-0`) {
  const registry = new Registry();
  const tasks = new TaskManager(registry, {kill: async () => ({ok: true})});
  managers.push(tasks);
  const taskId = `task-${id}`;
  const extraCwd = `/wt/${id}-1`;
  registry.applyDiscovery([discovered(id, cwd)]);
  registry.applyHook({
    agent: "claude",
    event: "Stop",
    sessionId: `${id}-episode`,
    cwd,
    transcriptPath: null,
    env: {},
  });
  registry.upsertTask(
    multiRepoTask({
      id: taskId,
      title: "Rename the shared field",
      status: "running",
      sessionId: id,
      worktreePath: cwd,
      homeName: "Rename the shared field",
      extraRepos: [entry({ worktreePath: extraCwd })],
      ...over,
    }),
  );
  registry.bindTaskToWorkEpisode(taskId, id);
  const episode = registry.workEpisodeForSession(id)!;
  return { registry, tasks, id, taskId, cwd, extraCwd, episode };
}

type Fixture = ReturnType<typeof fixture>;

/** `gh` reporting a pull request on the PRIMARY worktree's branch, as the poller would. */
function primaryPr(f: Fixture, url: string, mergedAt: number | null = null): void {
  f.registry.reconcilePrs(
    new Map([[f.id, {
      url,
      number: 1,
      state: mergedAt === null ? ("open" as const) : ("merged" as const),
      checks: null,
      branch: "feat/work",
      agentSessionId: `${f.id}-episode`,
      episodeId: f.episode.episodeId,
      createdAt: f.episode.startedAt,
      mergedAt,
      headSha: "head",
      worktreeHeadSha: "head",
    }]]),
    new Set(),
  );
}

/** `gh` reporting a pull request inside an ATTACHED repo's worktree. */
function extraPr(f: Fixture, url: string, mergedAt: number | null = null): void {
  // By task, because these fixtures share one database: a fresh Registry rehydrates every
  // in-flight task, so the first target in the list belongs to whichever test ran first.
  const target = f.registry.extraRepoPrPollTargets().find((t) => t.taskId === f.taskId);
  assert.ok(target, "the attached repo is polled at all");
  f.registry.reconcileRepoPrs(
    new Map([[target.key, {
      url,
      number: 2,
      state: mergedAt === null ? ("open" as const) : ("merged" as const),
      checks: null,
      branch: target.branch,
      agentSessionId: target.agentSessionId,
      episodeId: target.episodeId,
      createdAt: f.episode.startedAt,
      mergedAt,
      headSha: "extra-head",
      worktreeHeadSha: "extra-head",
    }]]),
    new Set(),
  );
}

/** The agent leaves, which is what hands the decision to the reconciler. */
function departs(f: Fixture): void {
  f.registry.applyDiscovery([]);
  f.registry.emit("event", { type: "session_remove", id: f.id });
}

/**
 * One by-URL poll pass in which `merged` report merged and no branch is asked about.
 *
 * The only channel left once the agent is gone: the branch poller answers for LIVE sessions,
 * so a pull request that lands afterwards is seen exactly if its url is still harvested.
 */
async function pollMerged(
  f: Fixture,
  merged: Record<string, number>,
): Promise<string[]> {
  const asked: string[] = [];
  await pollAndReconcilePrs(
    f.registry,
    async () => null,
    async (url) => {
      asked.push(url);
      return url in merged ? { state: "merged" as const, mergedAt: merged[url]! } : null;
    },
    undefined,
    Date.now(),
    async () => null,
  );
  return asked;
}

const PR_A = "https://github.com/example/repo/pull/10";
const PR_B = "https://github.com/example/other/pull/20";

test("a two-repo task completes on the second merge, not the first", async () => {
  setShippingConfig({ closeSessionAfterMerge: false });
  const f = fixture("both");
  primaryPr(f, PR_A);
  extraPr(f, PR_B);
  // Both repos moved off their baselines, which is what an agent that opened two pull
  // requests has necessarily done.
  f.registry.recordWorktreeHeads(new Map([[f.cwd, MOVED], [f.extraCwd, MOVED]]));

  extraPr(f, PR_B, NOW);
  departs(f);
  assert.equal(
    f.registry.getTask(f.taskId)?.status,
    "failed",
    "one merged sibling is not the task's outcome",
  );

  primaryPr(f, PR_A, NOW + 1);
  const t = f.registry.getTask(f.taskId)!;
  assert.equal(t.status, "done");
  // Every landed pull request is named, in repo order, and the scalar link stays the
  // primary's - which is what every existing consumer of `outcomeUrl` means by it.
  assert.equal(t.outcome, `merged ${PR_A}, ${PR_B}`);
  assert.equal(t.outcomeUrl, PR_A);
});

test("holds when the primary changed but opened no pull request, while a sibling merged", async () => {
  // The case a secondaries-only changed set completes wrongly. The agent committed to the
  // primary and shipped only the attached repo; the primary's work is real and unmerged.
  setShippingConfig({ closeSessionAfterMerge: false });
  const f = fixture("primary-unshipped");
  extraPr(f, PR_B);
  f.registry.recordWorktreeHeads(new Map([[f.cwd, MOVED], [f.extraCwd, MOVED]]));
  extraPr(f, PR_B, NOW);

  departs(f);

  const t = f.registry.getTask(f.taskId)!;
  assert.notEqual(t.status, "done");
  assert.equal(t.outcomeUrl, null, "nothing claims this task shipped");
});

test("a repository the agent never touched is exempt from the quorum", async () => {
  // The other direction, and the reason the rule is a changed SET rather than "every attached
  // repo". An agent that finds the second repo needed no change must still be able to finish.
  setShippingConfig({ closeSessionAfterMerge: false });
  const f = fixture("untouched-extra");
  primaryPr(f, PR_A);
  f.registry.recordWorktreeHeads(new Map([[f.cwd, MOVED], [f.extraCwd, EXTRA_BASE]]));
  primaryPr(f, PR_A, NOW);

  departs(f);

  const t = f.registry.getTask(f.taskId)!;
  assert.equal(t.status, "done");
  assert.equal(t.outcome, `merged ${PR_A}`);
});

test("an untouched PRIMARY is exempt on exactly the same rule", async () => {
  // Proof that the primary is evaluated rather than merely required: the same baseline
  // comparison that exempted the secondary above exempts it, and the task completes on the
  // attached repo's pull request alone.
  setShippingConfig({ closeSessionAfterMerge: false });
  const f = fixture("untouched-primary");
  extraPr(f, PR_B);
  f.registry.recordWorktreeHeads(new Map([[f.cwd, PRIMARY_BASE], [f.extraCwd, MOVED]]));
  extraPr(f, PR_B, NOW);

  departs(f);

  const t = f.registry.getTask(f.taskId)!;
  assert.equal(t.status, "done");
  assert.equal(t.outcome, `merged ${PR_B}`);
  assert.equal(t.outcomeUrl, PR_B, "with no primary pull request, the outcome link is what landed");
});

test("a head nothing has read yet holds the task until something reads it", async () => {
  // The restart case. No sweep has run, so the primary's membership of the changed set is
  // undecided - and an undecided repository must not be silently treated as unchanged.
  setShippingConfig({ closeSessionAfterMerge: false });
  const f = fixture("unobserved");
  extraPr(f, PR_B);
  extraPr(f, PR_B, NOW);

  departs(f);
  assert.notEqual(f.registry.getTask(f.taskId)?.status, "done", "nothing has looked at the primary");

  // The sweep lands and says the primary never moved; now it can finish.
  f.registry.recordWorktreeHeads(new Map([[f.cwd, PRIMARY_BASE], [f.extraCwd, MOVED]]));
  f.registry.emit("pr_merges_recorded");

  assert.equal(f.registry.getTask(f.taskId)?.status, "done");
});

test("a closed-unmerged sibling never satisfies the quorum", async () => {
  setShippingConfig({ closeSessionAfterMerge: false });
  const f = fixture("closed-sibling");
  primaryPr(f, PR_A);
  extraPr(f, PR_B);
  f.registry.recordWorktreeHeads(new Map([[f.cwd, MOVED], [f.extraCwd, MOVED]]));
  primaryPr(f, PR_A, NOW);

  departs(f);

  // The attached repo's pull request was closed rather than merged, so the poller stops
  // reporting it and its episode row is never stamped. The task stays visible.
  const t = f.registry.getTask(f.taskId)!;
  assert.notEqual(t.status, "done");
});

test("a cancelled multi-repo task is upgraded only by the FULL quorum", async () => {
  // Two things at once, and both are load-bearing once the agent is gone. An attached repo's
  // pull request has to keep being polled BY URL, or a merge that lands after the session
  // ends is never observed and the task waits for ever - and even a terminal row, which a
  // single merge would upgrade today, must wait for all of them.
  setShippingConfig({ closeSessionAfterMerge: false });
  const f = fixture("cancelled");
  primaryPr(f, PR_A);
  extraPr(f, PR_B);
  f.registry.recordWorktreeHeads(new Map([[f.cwd, MOVED], [f.extraCwd, MOVED]]));
  departs(f);

  const cancelled = f.registry.getTask(f.taskId)!;
  f.registry.upsertTask({ ...cancelled, status: "cancelled", error: "operator cancelled" });
  const watched = f.registry.taskPrPollTargets();
  assert.ok(watched.includes(PR_A), "the primary's pull request is still watched");
  assert.ok(watched.includes(PR_B), "and so is the attached repo's");

  await pollMerged(f, { [PR_A]: NOW });
  assert.notEqual(
    f.registry.getTask(f.taskId)?.status,
    "done",
    "one merge does not upgrade a cancelled multi-repo task either",
  );

  await pollMerged(f, { [PR_A]: NOW, [PR_B]: NOW + 1 });
  const t = f.registry.getTask(f.taskId)!;
  assert.equal(t.status, "done");
  assert.equal(t.outcome, `merged ${PR_A}, ${PR_B}`);
  assert.equal(t.error, null);
});

test("a pull request the task rolled off does not hold the quorum for ever", async () => {
  // The agent opened a pull request in the primary, restarted onto a new branch, and left the
  // old one unmerged - so the task's CURRENT episode holds no pull request at all. The old url
  // can never move again: re-association is branch-based and that branch is gone.
  //
  // Read as the primary's current pull request, it would make the quorum wait on it for ever
  // while the secondary's work sat merged, and the card would name a pull request nobody is
  // working on. The primary's membership is decided by its head against its baseline instead,
  // which is the clause that exists for exactly this - changes with no live pull request.
  setShippingConfig({ closeSessionAfterMerge: false });
  const f = fixture("rolled-off");
  extraPr(f, PR_B);
  openDb()
    .prepare(
      `INSERT INTO historical_task_work_episode_bindings
         (task_id, episode_id, session_id, agent_session_id, branch, pr_url, pr_head_sha,
          merged_at, bound_at, updated_at)
       VALUES (?, 'abandoned-episode', ?, ?, 'feat/abandoned', ?, 'sha', NULL, 1, 1)`,
    )
    .run(f.taskId, f.id, `${f.id}-episode`, PR_A);
  // The primary's tree is back where its branch was cut: nothing of this task is in it.
  f.registry.recordWorktreeHeads(new Map([[f.cwd, PRIMARY_BASE], [f.extraCwd, MOVED]]));
  extraPr(f, PR_B, NOW);

  departs(f);

  const t = f.registry.getTask(f.taskId)!;
  assert.equal(t.status, "done");
  assert.equal(t.outcome, `merged ${PR_B}`, "the abandoned pull request is not part of the outcome");
  assert.equal(t.outcomeUrl, PR_B);
});

test("an attached repo's abandoned pull request does not strand the task for ever", async () => {
  // The secondary twin of the case above, and the sharper one: nothing prunes an old episode's
  // `work_episode_prs` row, so an unmerged pull request the agent opened before restarting
  // would be read as this repo's current one for ever. `repoChangeVerdict` reads any url as
  // "changed" and that url can never merge, so the quorum would hold permanently - a task that
  // can NEVER complete, however much of its work landed.
  setShippingConfig({ closeSessionAfterMerge: false });
  const f = fixture("repo-abandoned");
  primaryPr(f, PR_A);
  openDb()
    .prepare(
      `INSERT INTO work_episode_prs
         (episode_id, repo_root, session_id, task_id, pr_url, pr_state, pr_head_sha,
          merged_at, updated_at)
       VALUES ('abandoned-repo-episode', '/other', ?, ?, ?, 'open', 'sha', NULL, 9)`,
    )
    .run(f.id, f.taskId, PR_B);
  // The attached repo's tree is back where its branch was cut: nothing of this task is in it.
  f.registry.recordWorktreeHeads(new Map([[f.cwd, MOVED], [f.extraCwd, EXTRA_BASE]]));
  primaryPr(f, PR_A, NOW);

  departs(f);

  const t = f.registry.getTask(f.taskId)!;
  assert.equal(t.status, "done");
  assert.equal(t.outcome, `merged ${PR_A}`, "the abandoned pull request is not part of the outcome");
});

// ---- the live, idle agent ------------------------------------------------------------------
//
// The other completion path, and the one none of the cases above touch: every one of them
// hands the decision over by letting the agent depart. While an agent is still connected and
// idle, `settleIfEpisodeFinished` decides - and it is the path an operator actually watches,
// because it is what frees the agent for its next task.

test("a live idle agent finishes a task whose PRIMARY it never touched", async () => {
  // The case gating on the primary's own binding could never reach: there IS no primary pull
  // request to merge, because the primary was not changed. Every repo the task did change has
  // landed, so it is over - and until this, it sat `running` holding the agent's slot until
  // the session went away, contradicting the exemption every other path grants.
  setShippingConfig({ closeSessionAfterMerge: false });
  const f = fixture("live-primary-untouched");
  extraPr(f, PR_B);
  f.registry.recordWorktreeHeads(new Map([[f.cwd, PRIMARY_BASE], [f.extraCwd, MOVED]]));

  extraPr(f, PR_B, NOW);

  // No `departs(f)`: the agent is still here, still idle.
  assert.ok(f.registry.getSession(f.id), "the agent is still connected");
  const t = f.registry.getTask(f.taskId)!;
  assert.equal(t.status, "done");
  assert.equal(t.outcome, `merged ${PR_B}`);
  assert.equal(t.outcomeUrl, PR_B);
});

test("a live idle agent does NOT finish while a sibling is still open", async () => {
  setShippingConfig({ closeSessionAfterMerge: false });
  const f = fixture("live-one-open");
  primaryPr(f, PR_A);
  extraPr(f, PR_B);
  f.registry.recordWorktreeHeads(new Map([[f.cwd, MOVED], [f.extraCwd, MOVED]]));

  primaryPr(f, PR_A, NOW);

  assert.notEqual(
    f.registry.getTask(f.taskId)?.status,
    "done",
    "the primary landing is one repository's news, not the task's",
  );
});

test("a live agent that rolled onto new work is not concluded by the previous episode", async () => {
  // The narrowness this path keeps and `mergedPrFor` deliberately does not: a present agent
  // that got a follow-up prompt may still be mid-turn, so evidence from an episode the task
  // has already rolled past is not yet its outcome while the agent is HERE.
  setShippingConfig({ closeSessionAfterMerge: false });
  const f = fixture("live-rolled-over");
  extraPr(f, PR_B);
  f.registry.recordWorktreeHeads(new Map([[f.cwd, PRIMARY_BASE], [f.extraCwd, MOVED]]));
  // Move the merged row onto an episode this task has rolled off, leaving the CURRENT one
  // with nothing landed.
  extraPr(f, PR_B, NOW);
  openDb()
    .prepare(`UPDATE work_episode_prs SET episode_id = 'rolled-past' WHERE task_id = ?`)
    .run(f.taskId);
  const reopened = f.registry.getTask(f.taskId)!;
  f.registry.upsertTask({ ...reopened, status: "running", outcome: null, outcomeUrl: null, completedAt: null });

  // Nudge the live path again; this episode has shipped nothing, so it must not conclude.
  f.registry.emit("event", { type: "session_upsert", session: f.registry.getSession(f.id)! });

  assert.notEqual(f.registry.getTask(f.taskId)?.status, "done");
  // The DEPARTED paths still land it, which is the asymmetry stated rather than an accident.
  departs(f);
  assert.equal(f.registry.getTask(f.taskId)?.status, "done");
});

test("a single-repo task still completes on its own merge, unchanged", async () => {
  // The regression that matters most: everything above is reached only through
  // `extraRepos.length > 0`, and a single-repo task must take the branch it always took.
  setShippingConfig({ closeSessionAfterMerge: false });
  const f = fixture("single", { extraRepos: [] });
  primaryPr(f, PR_A);
  primaryPr(f, PR_A, NOW);
  departs(f);

  const t = f.registry.getTask(f.taskId)!;
  assert.equal(t.status, "done");
  assert.equal(t.outcome, `merged ${PR_A}`);
  assert.equal(t.outcomeUrl, PR_A);
  // And it costs no head sweep at all: nothing single-repo is ever asked about.
  assert.equal(f.registry.worktreeHeadTargets().includes(f.cwd), false);
  assert.deepEqual(f.registry.extraRepoPrPollTargets().filter((t) => t.taskId === f.taskId), []);
});

test("a manually completed task keeps dependents blocked until every repository merges", async () => {
  const f = fixture("manual-done-quorum");
  const primary = "https://github.com/example/primary/pull/1303";
  const secondary = "https://github.com/example/secondary/pull/1303";
  primaryPr(f, primary);
  extraPr(f, secondary);
  f.registry.upsertTask(baseTask({ id: "manual-quorum-dependent", dependencies: [{
    type: "task", taskId: f.taskId, title: "Prerequisite", sessionId: f.id,
    episodeId: f.episode.episodeId, agentSessionId: f.episode.agentSessionId, branch: "feat/work",
    prUrl: primary, selectedAt: 1, satisfiedAt: null,
  }] }));
  await f.tasks.complete(f.taskId, "completed");
  departs(f);
  await pollMerged(f, { [primary]: NOW });
  assert.equal(f.registry.getTask("manual-quorum-dependent")!.dependencies[0]!.satisfiedAt, null);
  assert.ok(f.registry.taskPrPollTargets().includes(secondary));
  await pollMerged(f, { [primary]: NOW, [secondary]: NOW + 1 });
  assert.notEqual(f.registry.getTask("manual-quorum-dependent")!.dependencies[0]!.satisfiedAt, null);
  assert.equal(f.registry.getTask(f.taskId)!.outcome, "completed");
});

for (const path of ["completion", "recovery", "save"] as const) {
  test(`secondary-only delivery satisfies an episode-pinned edge during ${path}`, async () => {
    setShippingConfig({ closeSessionAfterMerge: false });
    const f = fixture(`secondary-only-${path}`);
    const url = `https://github.com/example/secondary/pull/1400-${path}`;
    extraPr(f, url);
    f.registry.recordWorktreeHeads(new Map([[f.cwd, PRIMARY_BASE], [f.extraCwd, MOVED]]));
    const id = `${f.taskId}-dependent`;
    const edge = { type: "task" as const, taskId: f.taskId, title: "Prerequisite", sessionId: f.id,
      episodeId: f.episode.episodeId, agentSessionId: f.episode.agentSessionId, branch: f.episode.branch,
      prUrl: null, selectedAt: 1, satisfiedAt: null };
    f.registry.upsertTask(baseTask({ id, dependencies: [edge] }));
    if (path !== "completion") await f.tasks.complete(f.taskId, "completed");
    // Record verified delivery without a Registry event, to isolate each writeback path.
    openDb().prepare("UPDATE work_episode_prs SET pr_state = 'merged', merged_at = ? WHERE task_id = ?")
      .run(NOW, f.taskId);
    if (path === "completion") await f.tasks.complete(f.taskId, "completed");
    else if (path === "recovery") f.tasks.reconcileMergedTasks();
    else await f.tasks.update(id, { dependencies: [{ type: "task", taskId: f.taskId }] });
    const dependent = f.registry.getTask(id)!;
    const stored = dependent.dependencies[0]!; assert.equal(stored.type, "task");
    assert.equal(stored.prUrl, url);
    assert.equal(typeof dependent.dependencies[0]!.satisfiedAt, "number");
    assert.deepEqual(f.tasks.dependencyBlockers(dependent), []);
    assert.equal(f.registry.workEpisodeForTask(f.taskId)!.prUrl, null, "the unchanged primary has no PR");
  });
}

test("a merged secondary from another episode cannot release a pinned edge", async () => {
  setShippingConfig({ closeSessionAfterMerge: false });
  const f = fixture("secondary-wrong-episode");
  extraPr(f, PR_B);
  f.registry.recordWorktreeHeads(new Map([[f.cwd, PRIMARY_BASE], [f.extraCwd, MOVED]]));
  const id = `${f.taskId}-dependent`;
  f.registry.upsertTask(baseTask({ id, dependencies: [{
    type: "task", taskId: f.taskId, title: "Earlier episode", sessionId: f.id,
    episodeId: f.episode.episodeId, agentSessionId: f.episode.agentSessionId, branch: f.episode.branch,
    prUrl: null, selectedAt: 1, satisfiedAt: null,
  }] }));
  await f.tasks.complete(f.taskId, "completed");
  openDb().prepare("UPDATE work_episode_prs SET episode_id = ?, pr_state = 'merged', merged_at = ? WHERE task_id = ?")
    .run("another-episode", NOW, f.taskId);
  f.tasks.reconcileMergedTasks();
  assert.equal(f.registry.getTask(id)!.dependencies[0]!.satisfiedAt, null);
  await f.tasks.update(id, { dependencies: [{ type: "task", taskId: f.taskId }] });
  assert.equal(f.registry.getTask(id)!.dependencies[0]!.satisfiedAt, null);
});


test("later-episode secondary delivery cannot complete an earlier episode's partial quorum", async () => {
  const f = fixture("historical-partial-quorum");
  primaryPr(f, PR_A); extraPr(f, PR_B);
  f.registry.recordWorktreeHeads(new Map([[f.cwd, MOVED], [f.extraCwd, MOVED]]));
  f.registry.upsertTask(baseTask({ id: "historical-quorum-dependent", dependencies: [{
    type: "task", taskId: f.taskId, title: "Earlier work", sessionId: f.id,
    episodeId: f.episode.episodeId, agentSessionId: f.episode.agentSessionId, branch: f.episode.branch,
    prUrl: PR_A, selectedAt: 1, satisfiedAt: null,
  }] }));
  const next = { ...f.episode, episodeId: "historical-quorum-next", prUrl: null, prHeadSha: null, mergedAt: null, startedAt: Date.now() };
  replaceSessionWorkEpisode(next);
  f.registry.bindTaskToWorkEpisode(f.taskId, f.id, next);
  assert.equal(historicalTaskWorkEpisodeBindingsForTask(f.taskId)[0]!.repoChanges?.length, 2);
  await f.tasks.complete(f.taskId, "completed");
  markWorkEpisodeMerged(f.id, f.episode.episodeId, PR_A, NOW);
  const laterUrl = "https://github.com/example/other/pull/1404";
  recordWorkEpisodeRepoPr({ taskId: f.taskId, sessionId: f.id, episodeId: next.episodeId, repoRoot: "/other",
    prUrl: laterUrl, prState: "merged", prHeadSha: "later-head" }, NOW + 1);
  markWorkEpisodeMerged(f.id, next.episodeId, laterUrl, NOW + 1);
  f.tasks.reconcileMergedTasks();
  assert.equal(f.registry.getTask("historical-quorum-dependent")!.dependencies[0]!.satisfiedAt, null);
  markWorkEpisodeMerged(f.id, f.episode.episodeId, PR_B, NOW + 2);
  f.tasks.reconcileMergedTasks();
  assert.equal(typeof f.registry.getTask("historical-quorum-dependent")!.dependencies[0]!.satisfiedAt, "number");
});

test("a chat retains both checkouts and PR summaries after every repository merges", () => {
  const f = fixture("chat-all-merged", { kind: "chat" });
  primaryPr(f, PR_A);
  extraPr(f, PR_B);
  primaryPr(f, PR_A, NOW);
  extraPr(f, PR_B, NOW + 1);
  f.registry.recordWorktreeHeads(new Map([[f.cwd, MOVED], [f.extraCwd, MOVED]]));
  f.tasks.reconcileMergedTasks();
  const current = f.registry.getTask(f.taskId)!;
  assert.equal(current.status, "running");
  assert.equal(current.sessionId, f.id);
  assert.equal(current.worktreePath, f.cwd);
  assert.equal(current.extraRepos[0]!.worktreePath, f.extraCwd);
  assert.equal(current.outcome, null);
  assert.deepEqual(f.registry.getSession(f.id)!.task!.repoPrs.map(pr => [pr.prUrl, pr.prState]), [
    [PR_A, "merged"], [PR_B, "merged"],
  ]);
});

test("restart excludes settled managed history while polling the ended episode until its original quorum settles", async () => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { confirmManagedShutdown, endManagedEpisode, observeManagedEpisode, managedEpisode } = await import("../src/server/managed-episodes.ts");
  const f = fixture("managed-reassignment");
  applyFeatureFlagIntent({ kind:"flag", id:"managed-session-completion", enabled:true });
  const original = f.registry.getTask(f.taskId)!;
  const episode = observeManagedEpisode(f.registry.getSession(f.id)!,original,{capability: () => true})!;
  assert.equal(episode.refusal,null);
  const a = "https://github.com/example/repo/pull/143";
  const b = "https://github.com/example/other/pull/144";
  const historical = "https://github.com/example/repo/pull/142";
  primaryPr(f,a);
  extraPr(f,b);
  openDb().prepare(`INSERT INTO historical_task_work_episode_bindings(task_id,episode_id,session_id,agent_session_id,
    branch,pr_url,bound_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`)
    .run(f.taskId,"earlier-managed",f.id,f.episode.agentSessionId,"earlier",historical,1,1);
  // Closed multi-repo history with a primary merge and no waiting edge should
  // contribute neither a task lookup nor checkout head observations after restart.
  const settledIds = new Set<string>();
  for (let i = 0; i < 12; i++) {
    const id = "settled-history-" + i;
    settledIds.add(id);
    f.registry.upsertTask(multiRepoTask({id, sessionId: id, status: "done", outcome: "merged " + a, completedAt: 1}));
    bindTaskWorkEpisode({...f.episode, taskId: id, episodeId: id, sessionId: id, prUrl: a, mergedAt: 1, boundAt: 1,
      repoChanges: [{repoRoot: "/other", verdict: "unchanged"}]});
    openDb().prepare(`INSERT INTO managed_episodes(id,task_id,session_id,source,name,grants,attachments,provenance,
      state,disposition,delivery_outcome,shutdown_at) VALUES(?,?,?,'{}',?,'[]','[]','task','ended','Completed',?,1)`)
      .run(id, id, id, id, "merged " + a);
  }
  assert.ok(managedTasksAwaitingPrMerge().includes(f.taskId), "observed URLs remain eligible even without a dependent");
  const dependent = "dependent-on-managed";
  f.registry.upsertTask(baseTask({id:dependent,dependencies:[{type:"task",taskId:f.taskId,title:original.title,
    episodeId:episode.id,sessionId:f.id,agentSessionId:f.episode.agentSessionId,branch:original.branch,prUrl:a,selectedAt:1,satisfiedAt:null}]}));
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  managers.push(tasks);
  registry.applyDiscovery([]);
  assert.equal(managedEpisode(episode.id)?.state,"recoverable");
  assert.equal(registry.getTask(f.taskId)?.status,"running");
  const change = endManagedEpisode(episode.id)!;
  registry.publishPersistedTask(change.updated,change.displaced);
  confirmManagedShutdown(episode.id, f.id);
  assert.equal(managedEpisode(episode.id)?.state, "ended");
  const replacement = multiRepoTask({id:"replacement-tenant",status:"running",sessionId:"replacement-session",worktreePath:f.cwd});
  registry.upsertTask(replacement);
  f.tasks.stopMissionSessionClosures();
  tasks.stopMissionSessionClosures();
  const abandoned = "https://github.com/example/repo/pull/141";
  const insertAbandoned = openDb().prepare(`INSERT INTO historical_task_work_episode_bindings(task_id,episode_id,session_id,agent_session_id,
    branch,pr_url,bound_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`);
  // Neither a verified episode nor an unshipped episode owes another conversation's PR.
  openDb().prepare("UPDATE managed_episodes SET disposition='Ended without shipping',delivery_outcome=NULL WHERE id=?").run("settled-history-1");
  openDb().prepare(`INSERT INTO managed_episodes(id,task_id,session_id,source,name,grants,attachments,provenance,state,
    disposition,observed_pr_url,observed_pr_state) VALUES(?,?,?,'{}',?,'[]','[]','task','ended','Ended without shipping',?,'closed')`)
    .run("abandoned-settled-history-0", "settled-history-0", "old-session", "abandoned", abandoned);
  for (const id of ["settled-history-0", "settled-history-1"]) {
    insertAbandoned.run(id, "abandoned-" + id, "old-session", "old-conversation", "abandoned", abandoned, 1, 1);
    assert.ok(historicalTaskWorkEpisodeBindingsForTask(id).some(row => row.prUrl === abandoned && row.mergedAt === null));
    assert.ok(!managedTasksAwaitingPrMerge().includes(id));
  }
  closeDb();
  const restarted = new Registry();
  const manager = new TaskManager(restarted);
  managers.push(manager);
  restarted.applyDiscovery([]);
  const fixtureAfterRestart = {...f,registry:restarted,tasks:manager};
  const poll = (url:string) => pollMerged(fixtureAfterRestart,{[url]:Date.now()});
  const observedIds = () => restarted.repoChangeEvidenceTargets().map(target => target.task.id);
  assert.deepEqual(historicalTaskWorkEpisodeBindingsForTask("settled-history-0"), [], "discard provenance once no edge or managed episode needs it");
  assert.ok(!restarted.taskPrPollTargets().includes(abandoned));
  assert.ok(observedIds().includes(f.taskId));
  assert.ok(observedIds().every(id => !settledIds.has(id)));
  const before = restarted.getTask(replacement.id);
  assert.ok([a,b,historical].every(url => restarted.taskPrPollTargets().includes(url)));
  assert.equal(managedEpisode(episode.id)?.observedPrState, "open");
  await poll(historical);
  assert.equal(managedEpisode(episode.id)?.observedPrState, "open", "another episode's merge does not change this observation");
  assert.equal(restarted.getTask(dependent)!.dependencies[0]!.satisfiedAt,null);
  await poll(a);
  assert.equal(managedEpisode(episode.id)?.observedPrState, "merged");
  assert.equal(managedEpisode(episode.id)?.deliveryOutcome, null);
  assert.equal(restarted.getTask(dependent)!.dependencies[0]!.satisfiedAt,null);
  assert.ok(managedTasksAwaitingPrMerge().includes(f.taskId), "the remaining secondary PR is still outstanding");
  await poll(b);
  const stamp = restarted.getTask(dependent)!.dependencies[0]!.satisfiedAt;
  assert.equal(typeof stamp,"number");
  assert.ok(!managedTasksAwaitingPrMerge().includes(f.taskId));
  assert.ok(!observedIds().includes(f.taskId), "settling the last edge retires this source too");
  await poll(b);
  assert.equal(restarted.getTask(dependent)!.dependencies[0]!.satisfiedAt,stamp);
  assert.equal(restarted.getTask(f.taskId)?.outcome,"Ended without shipping");
  assert.deepEqual(restarted.getTask(replacement.id),before);
});

test("history follows closed and reopened PR observations by URL after the live session leaves", async t => {
  const {applyFeatureFlagIntent} = await import("../src/server/feature-flags/index.ts");
  const {episodeHistory, managedDeparture} = await import("../src/server/managed-episodes.ts");
  applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
  t.after(() => { applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: false}); });
  const f = fixture("history-pr-status", {provider: null, worktreePath: null, extraRepos: []});
  const url = "https://github.com/example/repo/pull/2201";
  primaryPr(f, url);
  const id = f.registry.getSession(f.id)!.managedEpisode!.id;
  managedDeparture(f.id);
  const restarted = new Registry();
  assert.equal(restarted.getSession(f.id), undefined);
  for (const state of ["closed", "open"] as const) {
    await pollAndReconcilePrs(restarted, async () => null, async target =>
      target === url ? {state, mergedAt: null} : null, undefined, Date.now(), async () => null);
    const history = episodeHistory().find(episode => episode.id === id)!;
    assert.equal(history.observedPrState, state);
    assert.equal(history.deliveryOutcome, null);
    assert.equal(history.state, "recoverable");
  }
});

test("a working history successor reopens its provisional task after daemon restart", async t => {
  const {applyFeatureFlagIntent} = await import("../src/server/feature-flags/index.ts");
  const {adoptManagedReceipt, managedDeparture, managedEpisode, claimEpisodeLaunch, authorizeEpisodeSubmission} =
    await import("../src/server/managed-episodes.ts");
  const {createResumeLease, beginResumeLaunch, claimResumeLease} = await import("../src/server/terminal/resume-lease.ts");
  const {managedResumeRoot} = await import("../src/server/harness/resume.ts");
  applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
  t.after(() => { applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: false}); });
  const f = fixture("resume-provisional", {provider: null, worktreePath: null, extraRepos: []}, tempDir("provisional-"));
  primaryPr(f, PR_A);
  primaryPr(f, PR_A, Date.now());
  const source = f.registry.getSession(f.id)!;
  const id = source.managedEpisode!.id;
  const done = f.registry.getTask(f.taskId)!;
  assert.equal(done.status, "done");
  assert.ok(done.completedAt);
  assert.equal(managedEpisode(id)?.provisionalCompletedAt, done.completedAt);
  managedDeparture(f.id);
  await f.tasks.stop();
  closeDb();
  const registry = new Registry();
  const manager = new TaskManager(registry);
  t.after(() => manager.stop());
  const lease = createResumeLease(managedResumeRoot(), "claude:" + source.agentSessionId, new Set(), source.id);
  assert.ok(claimEpisodeLaunch(id, lease.id));
  assert.ok(authorizeEpisodeSubmission(id, lease.id));
  beginResumeLaunch(lease);
  assert.ok(claimResumeLease(lease, 123, 1000));
  const successor = {...source, id: "resumed-provisional"};
  const adopted = adoptManagedReceipt(successor, lease.home, {pid: 123, startMs: 1000});
  assert.ok(adopted);
  for (const change of adopted.changes) registry.publishPersistedTask(change.updated, change.displaced);
  assert.equal(registry.getTask(f.taskId)?.status, "done");
  registry.applyDiscovery([{...discovered(successor.id, f.cwd), agentSessionId: source.agentSessionId}]);
  registry.applyHook({agent: source.agent, event: "UserPromptSubmit", sessionId: source.agentSessionId!,
    cwd: f.cwd, transcriptPath: null, env: {}});
  assert.equal(registry.getTask(f.taskId)?.sessionId, successor.id);
  assert.equal(registry.getTask(f.taskId)?.status, "running");
  assert.equal(registry.getTask(f.taskId)?.completedAt, null);
  assert.equal(openDb().prepare("SELECT provisional_completed_at FROM managed_episodes WHERE id=?").get(id)?.provisional_completed_at, null);
});

test("first Complete after an observed PR merge presents and preserves the delivered outcome", async t => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { managedEpisode } = await import("../src/server/managed-episodes.ts");
  const { buildApp } = await import("../src/server/routes.ts");
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { CompleteModal } = await import("../src/web/components/CompleteModal.tsx");
  const { withOverlayHost } = await import("./helpers/overlay-host.ts");
  applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: true});
  t.after(() => { applyFeatureFlagIntent({kind: "flag", id: "managed-session-completion", enabled: false}); });
  const f = fixture("merged-before-end", {provider: null, worktreePath: null, extraRepos: []});
  primaryPr(f, PR_A);
  assert.equal(f.registry.getSession(f.id)?.managedEpisode?.refusal, null);
  primaryPr(f, PR_A, Date.now());
  assert.equal(f.registry.getSession(f.id)?.managedEpisode?.deliveryOutcome, null, "idle completion is provisional");
  assert.equal(f.registry.getTask(f.taskId)?.status, "done");
  f.registry.applyHook({agent: "claude", event: "UserPromptSubmit", sessionId: f.id + "-episode",
    cwd: f.cwd, transcriptPath: null, env: {}});
  assert.equal(f.registry.getTask(f.taskId)?.status, "running", "new work retracts the inferred completion");
  assert.equal(f.registry.getTask(f.taskId)?.completedAt, null);
  await f.tasks.complete(f.taskId, `merged ${PR_A}`, PR_A);
  const done = f.registry.getTask(f.taskId)!;
  assert.equal(done.status, "done");
  assert.equal(done.outcome, `merged ${PR_A}`);
  assert.ok(done.completedAt);
  const session = f.registry.getSession(f.id)!;
  const episode = session.managedEpisode!;
  assert.equal(episode.deliveryOutcome, done.outcome);
  assert.equal(episode.disposition, null);
  const html = renderToStaticMarkup(withOverlayHost(createElement(CompleteModal, {
    session, tasks: [done], onClose() {},
  })));
  if (process.env.MC_EVIDENCE_DIR) {
    mkdirSync(process.env.MC_EVIDENCE_DIR, {recursive: true});
    writeFileSync(join(process.env.MC_EVIDENCE_DIR, "merged-confirmation.html"), html);
  }
  assert.ok(html.includes(done.outcome));
  assert.match(html, />Complete<\/button>/);
  assert.doesNotMatch(html, /End without shipping/);
  const app = buildApp({registry: f.registry, tasks: f.tasks, queues: {} as never, reviews: {} as never});
  const response = await app.request(`/api/managed-episodes/${episode.id}/end`, {
    method: "POST", headers: {host: "127.0.0.1:7317", "content-type": "application/json"}, body: JSON.stringify({expectedSessionId: session.id, expectedTaskId: done.id, expectedDisposition: "Completed"})
  });
  assert.equal(response.status, 200, await response.text());
  assert.equal(managedEpisode(episode.id)?.disposition, "Completed");
  const {getTask} = await import("../src/server/db.ts");
  const closed = getTask(f.taskId)!;
  assert.equal(closed.outcome, done.outcome);
  assert.equal(closed.completedAt, done.completedAt);
  assert.equal(closed.outcomeUrl, PR_A);
});
