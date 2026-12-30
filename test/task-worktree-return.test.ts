import { reserveWorktreeCleanup } from "../src/server/worktrees/use-reservation.ts";
import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, type PathLike } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { mkTask } from "./helpers/session-fixture.ts";
import { gitIn, mkLinkedWorktree, mkOriginAndClone } from "./helpers/git-fixture.ts";
import type { Task } from "../src/shared/types.ts";
import type { TaskManagerStartupDeps } from "../src/server/tasks.ts";
import type { WorktreeOccupancy } from "../src/server/worktrees/occupancy.ts";
import { tempDir } from "./temp-root.mjs";
import { AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, WORKTREE_EVIDENCE_CLEANUP_FLAG_ID } from "../src/shared/feature-flag-registry.ts";

const home = tempDir("mission-task-return-");
process.env.MISSION_HOME = home;
const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { IGNORED_EVIDENCE_MANIFEST, IgnoredEvidenceManifestSchema, preserveDisposableIgnored } = await import("../src/server/worktrees/disposable-ignored.ts");
const { disposableWorktreeCensus } = await import("../src/server/worktrees/disposable-census.ts");
const { Registry } = await import("../src/server/registry.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { worktreeSlotPath, teardownWorktree } = await import("../src/server/dispatcher.ts");
const { run } = await import("../src/server/util/exec.ts");
const { worktreeReturnBlocker } = await import("../src/server/git/worktree-return-safety.ts");
const { reserveWorktreeUse } = await import("../src/server/worktrees/use-reservation.ts");
const { reserveSessionTransfer, updateSessionTransfer } = await import("../src/server/session-transfers/store.ts");
const { getWorktreesConfig, setWorktreesConfig } = await import("../src/server/worktrees/config.ts");
const { CheckLeaseStore } = await import("../src/server/workflows/check-lease.ts");
const { setSdkSessionStatus, upsertSdkSession } = await import("../src/server/sdk/store.ts");
const {
  getTaskSessionClosure, getTaskWorktreeRetention, openDb, closeDb,
  taskOwesWorktreeReturn, recordTaskWorktreeObservation,
} = await import("../src/server/db.ts");
const {
  TaskWorktreeRetentionObserver, defaultRetentionObserverDeps, defaultRetentionCleanupDeps,
  createDaemonRetentionObserver, taskResourceGeneration, RETENTION_WINDOW_MS: WEEK, backgroundWorktreeRetentionStatus,
  REPORT_ONLY_ELIGIBLE,
} = await import("../src/server/task-worktree-retention.ts");
const { classifyOwnedCheckouts, SweepTallies } = await import("../src/server/worktrees/automatic-cleanup.ts");
const { WorktreeHolding } = await import("../src/server/worktrees/holding.ts");
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const DAY = WEEK / 7;
let sequence = 0;

function checkout(t: TestContext, id: string, position = 0) {
  const { root, clone, origin } = mkOriginAndClone("mission-background-return-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = worktreeSlotPath(id, position);
  mkdirSync(dirname(path), { recursive: true });
  const branch = `harness/${id}`;
  return { origin, repoRoot: clone, worktreePath: mkLinkedWorktree(clone, branch, path),
    branch, provider: "git" as const, worktreeLeaseId: null, baseSha: null,
    prUrl: null, prState: null, mergedAt: null };
}

function world(t: TestContext, opts: {
  status?: Task["status"];
  multiRepo?: boolean;
  deps?: TaskManagerStartupDeps;
  archiveError?: () => boolean;
} = {}) {
  const id = `return-task-${++sequence}`;
  const primary = checkout(t, id);
  const secondary = opts.multiRepo ? checkout(t, id, 1) : null;
  const state = {
    now: 1_900_000_000_000,
    occupancy: { status: "known", occupants: [] } as WorktreeOccupancy,
    stops: 0,
    stopRequests: 0,
    /** What the supervisor answers for the task's embedded agent: null is "cannot tell". */
    liveness: null as boolean | null,
  };
  const setup = (observe = true) => {
    const registry = new Registry();
    const supervisor = {
      requestStop: () => { state.stopRequests++; return true; },
      stop: async () => { state.stops++; },
      handleFor: (id: string) => {
        const session = registry.getSession(id);
        return session && session.state !== "exited" ? {} : null;
      },
      taskLiveness: () => state.liveness,
    };
    const manager = new TaskManager(registry, undefined, supervisor as never, undefined, {
      ensureReady: async () => ({ ok: true }),
      settleBeforeCleanup: async () => opts.archiveError?.() ? { ok: false, error: "archive unavailable" } : { ok: true },
    }, {
      occupancy: async (paths) => new Map(paths.map((path) => [path, state.occupancy])),
      ...opts.deps,
    });
    const observer = new TaskWorktreeRetentionObserver({
      ...defaultRetentionObserverDeps,
      listTasks: () => registry.listTasks().filter((row) => row.id === id),
      now: () => state.now,
      retentionMs: () => WEEK,
      departure: {
        useBlocker: (task) => manager.backgroundWorktreeUseBlocker(task),
        occupancyBlocker: (task) => manager.backgroundWorktreeOccupancyBlocker(task),
      },
      cleanup: {
        ...defaultRetentionCleanupDeps,
        reclaim: (request) => manager.enqueueRetentionCleanup(request),
        refreshSummary: (taskId) => registry.refreshTaskAutomaticCleanup(taskId),
      },
    });
    const addSession = (id: string, cwd = primary.worktreePath) =>
      registry.registerSdkSession({ id: `sdk:${id}`, agent: "claude", name: id, cwd, initialState: "idle" });
    const exit = (id: string) => {
      registry.applyDriverEvent(id, { kind: "exited", reason: "test stop", resumable: false });
    };
    if (observe) registry.applyDiscovery([]);
    return { registry, manager, observer, addSession, exit, supervisor };
  };

  const first = setup();
  const task = mkTask({ ...primary, id, status: opts.status ?? "done",
    sessionId: null, homeName: null, extraRepos: secondary ? [secondary] : [] });
  first.registry.upsertTask(task);
  return {
    ...first, state, task, primary, secondary, setup,
    row: () => getTaskWorktreeRetention(id),
    path: primary.worktreePath,
  };
}

test("completion closes the agent but waits for linger, the other attached user and seven days", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const w = world(t, { status: "running", multiRepo: true });
  const owner = w.addSession("completion-owner");
  const other = w.addSession("attached-idle", join(w.secondary!.worktreePath, "packages", "test"));
  w.registry.upsertTask({ ...w.task, sessionId: owner.id });
  await w.manager.complete(w.task.id, "shipped");
  assert.equal(w.registry.getTask(w.task.id)?.status, "done");
  assert.ok(getTaskSessionClosure(w.task.id));
  assert.ok(taskOwesWorktreeReturn(w.registry.getTask(w.task.id)!));
  await w.manager.sweepMissionSessionClosures();
  assert.equal(w.state.stops, 1);
  w.exit(owner.id);
  assert.equal(w.registry.getSession(owner.id)?.state, "exited");
  await w.observer.runPass();
  assert.equal(w.row()?.unownedSince, null);
  t.mock.timers.tick(8_000);
  await w.manager.sweepMissionSessionClosures();
  await w.observer.runPass();
  assert.equal(w.row()?.unownedSince, null, "idle subdirectory user on an attachment protects the task");
  w.exit(other.id);
  t.mock.timers.tick(8_000);
  await w.manager.settleWorktreeReturns();
  await w.observer.runPass();
  assert.equal(getTaskSessionClosure(w.task.id), null);
  assert.equal(taskOwesWorktreeReturn(w.registry.getTask(w.task.id)!), false, "retention adopted the return intent");
  assert.equal(w.row()?.cleanupDueAt, w.state.now + WEEK);
  w.state.now += WEEK - 1;
  await w.observer.runPass();
  assert.ok(existsSync(w.path));
  assert.ok(existsSync(w.secondary!.worktreePath));
  w.state.now++;
  await w.observer.runPass();
  assert.equal(existsSync(w.path), false);
  assert.equal(existsSync(w.secondary!.worktreePath), false);
  assert.equal(w.registry.getTask(w.task.id)?.outcome, "shipped");
  assert.equal(w.row(), null);
});

test("Kill retains the checkout across eviction and daemon restart", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const w = world(t, { status: "running" });
  const session = w.addSession("killed-session");
  w.registry.upsertTask({ ...w.task, sessionId: session.id });
  const app = buildApp({
    registry: w.registry, tasks: w.manager, sdkSessions: w.supervisor as never, queues: {} as never, reviews: {} as never,
  });
  const killed = await app.request(`/api/sessions/${session.id}/kill`, {
    method: "POST", headers: { host: "127.0.0.1:7317" },
  });
  assert.equal(killed.status, 200);
  // Accepted stop leaves the active task untouched until the runtime exits.
  assert.equal(w.registry.getSession(session.id)?.state, "idle");
  await w.observer.runPass();
  assert.equal(w.row(), null);
  w.exit(session.id);
  t.mock.timers.tick(8_000);
  await w.manager.settleWorktreeReturns();
  assert.equal(w.registry.getTask(w.task.id)?.status, "failed");
  assert.ok(existsSync(w.path));
  await w.observer.runPass();
  const deadline = w.state.now + WEEK;
  assert.equal(w.row()?.cleanupDueAt, deadline);
  await w.manager.stop();
  closeDb();
  w.state.now += 6 * DAY;

  const restarted = w.setup(false);
  assert.equal(restarted.manager.backgroundWorktreeUseBlocker(w.task), "session discovery has not completed");
  restarted.registry.applyDiscovery([]);
  await restarted.manager.settleWorktreeReturns();
  await restarted.observer.runPass();
  assert.equal(w.row()?.cleanupDueAt, deadline);
  assert.ok(existsSync(w.path));
  w.state.now = deadline;
  await restarted.observer.runPass();
  assert.equal(existsSync(w.path), false);
});

test("unrequested session loss grants the checkout a full seven days after eviction", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const w = world(t, { status: "running" });
  const session = w.addSession("lost-session");
  w.registry.upsertTask({ ...w.task, sessionId: session.id });
  await w.observer.runPass();
  assert.equal(w.row(), null);

  w.registry.applyDriverEvent(session.id, { kind: "exited", reason: "driver connection lost", resumable: false });
  assert.equal(w.registry.getSession(session.id)?.state, "exited");
  t.mock.timers.tick(8_000);
  await w.manager.settleWorktreeReturns();
  assert.equal(w.registry.getSession(session.id), undefined);
  assert.equal(w.registry.getTask(w.task.id)?.status, "failed");

  await w.observer.runPass();
  const deadline = w.state.now + WEEK;
  assert.equal(w.row()?.cleanupDueAt, deadline);
  w.state.now = deadline - 1;
  assert.deepEqual((await w.observer.runPass()).cleanups, {});
  assert.equal(w.row()?.lastAttemptAt, null);
  assert.ok(existsSync(w.path));

  w.state.now = deadline;
  assert.deepEqual((await w.observer.runPass()).cleanups, { reclaimed: 1 });
  assert.equal(existsSync(w.path), false);
  assert.equal(w.state.stopRequests, 0);
  assert.equal(w.state.stops, 0);
});

test("legacy clocks cannot backdate departure and reattachment between sweeps revokes the deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const w = world(t);
  recordTaskWorktreeObservation({
    taskId: w.task.id, generation: taskResourceGeneration(w.task), fingerprint: "old",
    now: w.state.now - 40 * DAY, retentionMs: 30 * DAY,
  });
  assert.equal(w.row()?.unownedSince, null);
  await w.observer.runPass();
  assert.equal(w.row()?.cleanupDueAt, w.state.now + WEEK);
  w.state.now += 6 * DAY;
  const session = w.addSession("reattached");
  assert.equal(w.row()?.unownedSince, null, "upsert immediately invalidates the old deadline");
  w.exit(session.id);
  t.mock.timers.tick(8_000);
  await w.observer.runPass();
  assert.equal(w.row()?.cleanupDueAt, w.state.now + WEEK);
  w.state.now += DAY;
  await w.observer.runPass();
  assert.ok(existsSync(w.path));
});

test("hidden discoveries, launch reservations, dormant SDK owners and check leases protect paths", async (t) => {
  const w = world(t);
  w.registry.applyDiscovery([], [], new Set([join(w.path, "hidden")]));
  await w.observer.runPass();
  assert.match(w.row()?.lastError ?? "", /tracked session/);
  w.registry.applyDiscovery([]);
  using launch = reserveWorktreeUse([join(w.path, "launch")]);
  assert.ok(launch);
  await w.observer.runPass();
  assert.match(w.row()?.lastError ?? "", /reserved/);
  launch[Symbol.dispose]();

  upsertSdkSession({ id: "hibernated-reservation", agent: "claude", cwd: w.path, taskId: w.task.id,
    agentSessionId: null, model: null, effort: null, permissionMode: null, status: "hibernated", turnInProgress: false });
  await w.observer.runPass();
  assert.match(w.row()?.lastError ?? "", /embedded session/);
  openDb().prepare("DELETE FROM sdk_sessions WHERE id = ?").run("hibernated-reservation");
  const checks = new CheckLeaseStore();
  checks.insertHeld({ attemptId: "check-reservation", submissionId: "test", nodeId: "test",
    repoRoot: w.primary.repoRoot, leasePath: w.path, holderToken: "check", provider: "git", now: w.state.now });
  await w.observer.runPass();
  assert.match(w.row()?.lastError ?? "", /workflow check/);
  checks.delete("check-reservation");
  const transfer = reserveSessionTransfer({
    sourceSessionId: "sdk:transferring", taskId: null, noteKey: "retention-transfer",
    facts: {
      agent: "claude", nativeId: "test", sourceName: "Resume", sourceRuntime: "sdk",
      sourceEpisodeId: null, cwd: join(w.path, "resume"), repoRoot: w.primary.repoRoot,
      taskIdentity: null, taskEpisodeId: null, pinnedBindings: [], leaseRoot: home, leaseId: "transfer",
      backend: null, home: null, sourceStopped: false, stopStarted: false,
      sourceProcess: null, launchAt: null, launchOutcome: "not_started", canEnd: false,
    },
  });
  await w.observer.runPass();
  assert.match(w.row()?.lastError ?? "", /session transfer/);
  updateSessionTransfer(transfer, { state: "aborted" });
  await w.observer.runPass();
  assert.equal(w.row()?.cleanupDueAt, w.state.now + WEEK);
});

// The stuck-retention root cause (2026-12): an agent Mission Control does not own, running at
// `/` or the home directory, was a hidden discovery that "contained" every checkout, so every
// terminal task was held and every verified deadline was reset whenever one appeared.
for (const ancestor of ["the filesystem root", "the state home", "the checkout's parent"] as const) {
  test(`a hidden discovery at ${ancestor} does not use the checkouts beneath it`, async (t) => {
    const w = world(t);
    const cwd = ancestor === "the filesystem root" ? "/" : ancestor === "the state home" ? home : dirname(w.path);
    w.registry.applyDiscovery([], [], new Set([cwd]));
    await w.observer.runPass();
    assert.equal(w.row()?.lastError ?? null, null);
    assert.equal(w.row()?.cleanupDueAt, w.state.now + WEEK, "the departure is verified and the window starts");
  });
}

test("a newly hidden ancestor discovery leaves a verified deadline in place", async (t) => {
  const w = world(t);
  await w.observer.runPass();
  const due = w.row()?.cleanupDueAt;
  assert.equal(due, w.state.now + WEEK);
  w.registry.applyDiscovery([], [], new Set([home]));
  assert.equal(w.row()?.cleanupDueAt, due, "an ancestor cwd is not a use of the checkout");
  assert.equal(w.row()?.unownedSince, w.state.now);
  w.registry.applyDiscovery([], [], new Set([home, join(w.path, "inside")]));
  assert.equal(w.row()?.cleanupDueAt, 0, "a discovery inside the checkout still holds it");
});

test("a tracked session at an ancestor of a checkout does not hold it", async (t) => {
  const w = world(t);
  w.addSession("ancestor", home);
  await w.observer.runPass();
  assert.equal(w.row()?.lastError ?? null, null);
  assert.equal(w.row()?.cleanupDueAt, w.state.now + WEEK);
  w.addSession("inside", join(w.path, "src"));
  await w.observer.runPass();
  assert.match(w.row()?.lastError ?? "", /tracked session/);
});

test("an unbound SDK grant protects a checkout through restart and exited card linger", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const w = world(t);
  await w.observer.runPass();
  const id = "sdk:unbound-additional-checkout";
  upsertSdkSession({
    id, agent: "claude", cwd: w.primary.repoRoot, extraDirs: [join(w.path, "packages", "app")],
    taskId: null, agentSessionId: null, model: null, effort: null, permissionMode: null,
    status: "starting", turnInProgress: false,
  });
  w.addSession("unbound-additional-checkout", w.primary.repoRoot);
  assert.equal(w.row()?.unownedSince, null, "registration revokes an existing clock");
  await w.manager.stop();
  closeDb();
  w.state.now += WEEK;

  const restarted = w.setup();
  await restarted.observer.runPass();
  assert.match(w.row()?.lastError ?? "", /embedded session/);
  restarted.addSession("unbound-additional-checkout", w.primary.repoRoot);
  setSdkSessionStatus(id, "exited");
  restarted.exit(id);
  await restarted.observer.runPass();
  assert.equal(w.row()?.unownedSince, null, "the exited card still holds its additional checkout");
  t.mock.timers.tick(8_000);
  await restarted.observer.runPass();
  assert.equal(w.row()?.cleanupDueAt, w.state.now + WEEK);
  assert.ok(existsSync(w.path));
});

test("retention preserves a due checkout when an SDK grant is unreadable", async (t) => {
  const w = world(t);
  await w.observer.runPass();
  const id = "sdk:unreadable-retention-grant";
  upsertSdkSession({
    id, agent: "claude", cwd: w.primary.repoRoot, taskId: null, agentSessionId: "unknown-grant",
    model: null, effort: null, permissionMode: null, status: "suspended", turnInProgress: false,
  });
  t.after(() => { openDb().prepare("DELETE FROM sdk_sessions WHERE id = ?").run(id); });
  openDb().prepare("UPDATE sdk_sessions SET extra_dirs_json = ? WHERE id = ?").run("{", id);
  w.state.now += WEEK;
  const pass = await w.observer.runPass();
  assert.deepEqual(pass.cleanups, {});
  assert.equal(w.row()?.unownedSince, null);
  assert.match(w.row()?.lastError ?? "", /embedded session/);
  assert.ok(existsSync(w.path));
});

test("task dispatch refuses a checkout reserved by cleanup", async (t) => {
  const w = world(t, { status: "failed" });
  const before = w.registry.getTask(w.task.id);
  using cleanup = reserveWorktreeCleanup([w.path]);
  assert.ok(cleanup);
  const result = await w.manager.dispatch(w.task.id);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /automatic cleanup currently owns a task checkout/);
  assert.deepEqual(w.registry.getTask(w.task.id), before);
});

for (const flag of ["assume-unchanged", "skip-worktree"] as const) {
  test(`automatic return retains a published checkout with a hidden index change (${flag})`, async (t) => {
    const w = world(t);
    gitIn(w.path, "push", "origin", w.primary.branch);
    assert.equal(gitIn(w.path, "rev-parse", "HEAD"), gitIn(w.path, "rev-parse", `origin/${w.primary.branch}`));
    gitIn(w.path, "update-index", `--${flag}`, "keep.txt");
    writeFileSync(join(w.path, "keep.txt"), "local work hidden from status");
    assert.equal(gitIn(w.path, "status", "--porcelain"), "");
    await w.observer.runPass();
    w.state.now += WEEK;
    await w.observer.runPass();
    assert.ok(existsSync(w.path));
    assert.equal(w.registry.getTask(w.task.id)?.worktreePath, w.path);
    assert.match(w.row()?.lastError ?? "", /index has hidden changes/);
  });
}

function publishedCheckoutWithIgnoredFiles(t: TestContext) {
  const w = world(t, { deps: { teardown: teardownWorktree } });
  writeFileSync(join(w.path, ".gitignore"), "node_modules/\nprivate-notes/\n");
  gitIn(w.path, "add", ".gitignore");
  gitIn(w.path, "commit", "-m", "ignore local files");
  gitIn(w.path, "push", "origin", w.primary.branch);
  for (const dir of ["node_modules", "private-notes"]) mkdirSync(join(w.path, dir));
  writeFileSync(join(w.path, "node_modules", "local-patch"), "locally patched dependency");
  writeFileSync(join(w.path, "private-notes", "draft"), "private local work");
  return w;
}

test("due disposable retention preserves ignored files before removing the published checkout", async (t) => {
  const log = t.mock.method(console, "info", () => {});
  const w = publishedCheckoutWithIgnoredFiles(t);
  await w.observer.runPass();
  assert.ok(existsSync(w.path), "the checkout gets its full retention window");
  w.state.now += WEEK;
  assert.deepEqual((await w.observer.runPass()).cleanups, { reclaimed: 1 });
  assert.deepEqual(log.mock.calls.map(({ arguments: args }) => args), [[
    `[worktrees] ${JSON.stringify({ event: "retention", taskId: w.task.id, outcome: "removed", blocker: null })}`,
  ]]);
  assert.equal(existsSync(w.path), false);
  assert.equal(gitIn(w.primary.repoRoot, "rev-parse", w.primary.branch), gitIn(w.primary.origin, "rev-parse", w.primary.branch));
  const evidence = join(home, "worktree-ignored-evidence", w.task.id);
  const [batch] = readdirSync(evidence);
  assert.ok(batch);
  assert.equal(readFileSync(join(evidence, batch, "node_modules", "local-patch"), "utf8"), "locally patched dependency");
  assert.equal(readFileSync(join(evidence, batch, "private-notes", "draft"), "utf8"), "private local work");
  assert.equal(existsSync(join(evidence, batch, IGNORED_EVIDENCE_MANIFEST)), false, "flag off preserves legacy layout");
});

test("with worktree-evidence-cleanup on, due disposable retention deletes regenerable entries in place and manifests only unrecognised files", async (t) => {
  overrideFeatureFlag(t, WORKTREE_EVIDENCE_CLEANUP_FLAG_ID, true);
  const w = world(t, { deps: { teardown: teardownWorktree } });
  mkdirSync(join(w.path, "native", "voice-listener"), { recursive: true });
  writeFileSync(join(w.path, "native", "voice-listener", "Package.swift"), "// swift\n");
  writeFileSync(join(w.path, ".gitignore"), "node_modules/\nnative/voice-listener/.build/\nprivate-notes/\n");
  gitIn(w.path, "add", ".gitignore", "native/voice-listener/Package.swift");
  gitIn(w.path, "commit", "-m", "ignore dependencies, build output, and notes");
  gitIn(w.path, "push", "origin", w.primary.branch);
  mkdirSync(join(w.path, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(w.path, "node_modules", "pkg", "index.js"), "rebuildable\n");
  mkdirSync(join(w.path, "native", "voice-listener", ".build", "debug"), { recursive: true });
  writeFileSync(join(w.path, "native", "voice-listener", ".build", "debug", "app"), "binary\n");
  mkdirSync(join(w.path, "private-notes"), { recursive: true });
  writeFileSync(join(w.path, "private-notes", "draft"), "keep this draft\n");

  await w.observer.runPass();
  w.state.now += WEEK;
  assert.deepEqual((await w.observer.runPass()).cleanups, { reclaimed: 1 });
  assert.equal(existsSync(w.path), false);
  const evidence = join(home, "worktree-ignored-evidence", w.task.id);
  const [batch] = readdirSync(evidence);
  assert.ok(batch);
  assert.equal(existsSync(join(evidence, batch, "node_modules")), false);
  assert.equal(existsSync(join(evidence, batch, "native")), false);
  assert.equal(readFileSync(join(evidence, batch, "private-notes", "draft"), "utf8"), "keep this draft\n");
  const manifest = IgnoredEvidenceManifestSchema.parse(
    JSON.parse(readFileSync(join(evidence, batch, IGNORED_EVIDENCE_MANIFEST), "utf8")),
  );
  assert.equal(manifest.version, 1);
  assert.equal(manifest.state, "held");
  assert.equal(manifest.checkoutName, w.task.id);
});

test("with worktree-evidence-cleanup on, due disposable retention creates no evidence folder when all ignored entries are regenerable", async (t) => {
  overrideFeatureFlag(t, WORKTREE_EVIDENCE_CLEANUP_FLAG_ID, true);
  const w = world(t, { deps: { teardown: teardownWorktree } });
  writeFileSync(join(w.path, ".gitignore"), "node_modules/\ndist/\n");
  gitIn(w.path, "add", ".gitignore");
  gitIn(w.path, "commit", "-m", "ignore regenerable dirs");
  gitIn(w.path, "push", "origin", w.primary.branch);
  mkdirSync(join(w.path, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(w.path, "node_modules", "pkg", "index.js"), "rebuildable\n");
  mkdirSync(join(w.path, "dist"), { recursive: true });
  writeFileSync(join(w.path, "dist", "app.js"), "compiled\n");

  await w.observer.runPass();
  w.state.now += WEEK;
  assert.deepEqual((await w.observer.runPass()).cleanups, { reclaimed: 1 });
  assert.equal(existsSync(w.path), false);
  assert.equal(existsSync(join(home, "worktree-ignored-evidence", w.task.id)), false);
});

test("due disposable retention in report-only mode keeps the registered checkout and its ignored files", async (t) => {
  setCleanupPreviewEnv(t, "report-only");
  const w = publishedCheckoutWithIgnoredFiles(t);
  await w.observer.runPass();
  w.state.now += WEEK;
  assert.equal(w.row()?.cleanupDueAt, w.state.now);

  // The observer reaches guarded cleanup, even though this installation is in report-only mode.
  assert.deepEqual((await w.observer.runPass()).cleanups, { "validation-unknown": 1 });
  const registrations = gitIn(w.primary.repoRoot, "worktree", "list", "--porcelain", "-z").split("\0");
  assert.ok(registrations.includes(`worktree ${w.path}`));
  assert.equal(readFileSync(join(w.path, "private-notes", "draft"), "utf8"), "private local work");
  assert.equal(readFileSync(join(w.path, "node_modules", "local-patch"), "utf8"), "locally patched dependency");
  assert.equal(existsSync(join(home, "worktree-ignored-evidence", w.task.id)), false);
});

test("due disposable retention keeps moved evidence and the registered checkout after a partial move fails with EXDEV", async (t) => {
  setCleanupPreviewEnv(t, "enforce");
  const w = publishedCheckoutWithIgnoredFiles(t);
  await w.observer.runPass();
  w.state.now += WEEK;
  assert.equal(w.row()?.cleanupDueAt, w.state.now);

  const entries = [
    { directory: "node_modules", file: "local-patch", contents: "locally patched dependency" },
    { directory: "private-notes", file: "draft", contents: "private local work" },
  ];
  let moved: (typeof entries)[number] | undefined;
  const rename = fsPromises.rename;
  const failIgnoredRename = t.mock.method(fsPromises, "rename", async (source: PathLike, destination: PathLike) => {
    const entry = entries.find(({ directory }) => source === join(w.path, directory));
    if (entry && moved) throw Object.assign(new Error("Cross-device rename"), { code: "EXDEV" });
    await rename(source, destination);
    if (entry) moved = entry;
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual((await w.observer.runPass()).cleanups, { failed: 1 });
  } finally {
    failIgnoredRename.mock.restore();
    syncBuiltinESMExports();
  }

  const registrations = gitIn(w.primary.repoRoot, "worktree", "list", "--porcelain", "-z").split("\0");
  assert.ok(registrations.includes(`worktree ${w.path}`));
  assert.equal(w.registry.getTask(w.task.id)?.worktreePath, w.path);

  assert.ok(moved, "the first ignored entry was renamed before the failure");
  const unmoved = entries.find((entry) => entry !== moved);
  assert.ok(unmoved);
  const evidence = join(home, "worktree-ignored-evidence", w.task.id);
  const [batch] = readdirSync(evidence);
  assert.ok(batch);
  assert.equal(existsSync(join(w.path, moved.directory)), false);
  assert.equal(readFileSync(join(evidence, batch, moved.directory, moved.file), "utf8"), moved.contents);
  assert.equal(readFileSync(join(w.path, unmoved.directory, unmoved.file), "utf8"), unmoved.contents);
  assert.equal(w.row()?.lastError, "ignored checkout files could not be preserved (EXDEV)");
});

/** A published checkout with rebuildable output, a linked install and private notes, all ignored. */
function publishedCheckoutWithRebuildableFiles(t: TestContext, deps: TaskManagerStartupDeps = {}) {
  overrideFeatureFlag(t, WORKTREE_EVIDENCE_CLEANUP_FLAG_ID, true);
  const w = world(t, { deps: { teardown: teardownWorktree, ...deps } });
  writeFileSync(join(w.path, ".gitignore"), "node_modules\ndist/\n.build/\nprivate-notes/\n");
  gitIn(w.path, "add", ".gitignore");
  gitIn(w.path, "commit", "-m", "ignore local files");
  gitIn(w.path, "push", "origin", w.primary.branch);
  const install = tempDir("mission-main-install-");
  writeFileSync(join(install, "package"), "the main checkout's install");
  symlinkSync(install, join(w.path, "node_modules"));
  for (const file of ["dist/app.js", "native/listener/.build/out.o", "private-notes/draft"]) {
    mkdirSync(dirname(join(w.path, file)), { recursive: true });
    writeFileSync(join(w.path, file), `contents of ${file}`);
  }
  const evidence = join(home, "worktree-ignored-evidence", w.task.id);
  const present = () => ["node_modules", "dist/app.js", "native/listener/.build/out.o", "private-notes/draft"]
    .filter((file) => existsSync(join(w.path, file)));
  const due = async () => {
    await w.observer.runPass();
    w.state.now += WEEK;
    return (await w.observer.runPass()).cleanups;
  };
  return { ...w, install, evidence, present, due };
}

test("with evidence cleanup on, due retention deletes rebuildable files, keeps the rest and logs both", async (t) => {
  const log = t.mock.method(console, "info", () => {});
  const w = publishedCheckoutWithRebuildableFiles(t);
  assert.deepEqual(await w.due(), { reclaimed: 1 }, w.row()?.lastError ?? "");
  assert.equal(existsSync(w.path), false);
  assert.equal(readFileSync(join(w.install, "package"), "utf8"), "the main checkout's install");
  const [batch] = readdirSync(w.evidence);
  assert.ok(batch);
  assert.deepEqual(readdirSync(join(w.evidence, batch)).sort(), [".manifest.json", "private-notes"]);
  assert.equal(readFileSync(join(w.evidence, batch, "private-notes", "draft"), "utf8"), "contents of private-notes/draft");
  const [line] = log.mock.calls.map(({ arguments: [text] }) => JSON.parse(String(text).replace("[worktrees] ", "")));
  assert.equal(line.event, "ignored_files");
  assert.equal(line.checkout, w.task.id);
  assert.equal(line.deleted.entries, 3);
  assert.equal(line.kept.entries, 1);
  assert.ok(line.deleted.bytes > 0 && line.kept.bytes > 0);
});

test("with evidence cleanup on, report-only mode deletes nothing", async (t) => {
  setCleanupPreviewEnv(t, "report-only");
  const w = publishedCheckoutWithRebuildableFiles(t);
  assert.deepEqual(await w.due(), { "validation-unknown": 1 });
  assert.equal(w.present().length, 4);
  assert.equal(existsSync(w.evidence), false);
});

for (const change of ["process", "file", "ignored file", "file in a kept folder", "commit"] as const) {
  test(`with evidence cleanup on, ${change === "ignored file" ? "an" : "a"} ${change} that arrives between deletions stops the rest`, async (t) => {
    let path = "";
    let arrived = false;
    const w = publishedCheckoutWithRebuildableFiles(t, {
      occupancy: async (paths) => {
        // Roots are cleared in Git's order, so the build output going is the first deletion.
        if (path && !arrived && !existsSync(join(path, "dist"))) {
          arrived = true;
          if (change === "file") writeFileSync(join(path, "late.txt"), "late work");
          if (change === "ignored file") {
            mkdirSync(join(path, "late", "private-notes"), { recursive: true });
            writeFileSync(join(path, "late", "private-notes", "draft"), "late ignored work");
          }
          if (change === "file in a kept folder") writeFileSync(join(path, "private-notes", "late"), "late ignored work");
          if (change === "commit") gitIn(path, "commit", "--allow-empty", "-m", "late commit");
        }
        return new Map(paths.map((entry) => [entry, {
          status: "known", occupants: change === "process" && arrived ? [{} as never] : [],
        }]));
      },
    });
    path = w.path;
    assert.deepEqual(await w.due(), { failed: 1 });
    assert.equal(arrived, true);
    assert.match(w.row()?.lastError ?? "", change === "process" ? /process still uses/
      : change === "ignored file" || change === "file in a kept folder" ? /ignored work changed during cleanup/ : /Git activity changed|unpublished/);
    assert.deepEqual(w.present(), ["node_modules", "native/listener/.build/out.o", "private-notes/draft"]);
    if (change === "ignored file") assert.ok(existsSync(join(w.path, "late", "private-notes", "draft")));
    if (change === "file in a kept folder") assert.ok(existsSync(join(w.path, "private-notes", "late")));
    assert.equal(w.registry.getTask(w.task.id)?.worktreePath, w.path);
    assert.equal(existsSync(w.evidence), false);
  });
}

test("with evidence cleanup on, an interrupted deletion keeps the checkout and a retry finishes it", async (t) => {
  const w = publishedCheckoutWithRebuildableFiles(t);
  writeFileSync(join(w.path, "dist", "second.js"), "more output");
  // `rm` removes what it can and fails on the folder it may not write to.
  const locked = join(w.path, "dist", "locked");
  mkdirSync(locked);
  writeFileSync(join(locked, "held"), "output");
  chmodSync(locked, 0o500);
  t.after(() => { if (existsSync(locked)) chmodSync(locked, 0o700); });
  assert.deepEqual(await w.due(), { failed: 1 });
  assert.equal(w.row()?.lastError, "ignored checkout files could not be deleted");
  assert.equal(existsSync(join(w.path, "dist", "app.js")), false, "part of the folder went");
  assert.ok(existsSync(join(locked, "held")));
  assert.equal(readFileSync(join(w.path, "private-notes", "draft"), "utf8"), "contents of private-notes/draft");
  assert.equal(w.registry.getTask(w.task.id)?.worktreePath, w.path);
  assert.equal(existsSync(w.evidence), false);

  chmodSync(locked, 0o700);
  w.state.now += WEEK;
  assert.deepEqual((await w.observer.runPass()).cleanups, { reclaimed: 1 }, w.row()?.lastError ?? "");
  assert.equal(existsSync(w.path), false);
  const [batch] = readdirSync(w.evidence);
  assert.equal(readFileSync(join(w.evidence, batch!, "private-notes", "draft"), "utf8"), "contents of private-notes/draft");
  assert.ok(existsSync(join(w.install, "package")));
});

test("with evidence cleanup on, a held checkout restores without its rebuildable files", async (t) => {
  const w = publishedCheckoutWithRebuildableFiles(t);
  const area = new WorktreeHolding({
    root: join(home, `holding-evidence-${w.task.id}`), now: () => w.state.now, measure: async () => 1,
    remove: async (path) => rmSync(path, { recursive: true }),
    git: async (cwd, args) => {
      const result = await run("git", ["-C", cwd, ...args], { timeoutMs: 60_000 });
      return { ok: result.code === 0, detail: result.stderr };
    },
  });
  w.manager.useCheckoutHolding({
    enabled: () => true,
    hold: async (path, repoRoot, beforeMove) => { await area.hold({ source: path, originalPath: path, kind: "checkout", class: "task-checkout", repoRoot, holdMs: 3 * DAY, beforeMove }); },
    holdFolder: async (source, originalPath) => { await area.hold({ source, originalPath, kind: "folder", class: "task-checkout", holdMs: 3 * DAY }); },
  });
  assert.deepEqual(await w.due(), { reclaimed: 1 }, w.row()?.lastError ?? "");
  const [held] = await area.list();
  await area.restore(held!.id);
  assert.equal(gitIn(w.path, "status", "--porcelain", "--ignored"), "", "a clean checkout with nothing ignored in it");
  assert.equal(gitIn(w.path, "branch", "--show-current"), w.primary.branch);
  assert.deepEqual(w.present(), []);
});

for (const blocker of ["unpublished", "occupied"] as const) {
  test(`due disposable retention leaves ignored files in place when ${blocker}`, async (t) => {
    const log = t.mock.method(console, "info", () => {});
    const w = world(t, { deps: { teardown: teardownWorktree } });
    writeFileSync(join(w.path, ".gitignore"), "private-notes\n");
    gitIn(w.path, "add", ".gitignore");
    gitIn(w.path, "commit", "-m", "ignore local notes");
    if (blocker !== "unpublished") gitIn(w.path, "push", "origin", w.primary.branch);
    writeFileSync(join(w.path, "private-notes"), "local work");
    await w.observer.runPass();
    if (blocker === "occupied") w.state.occupancy = { status: "known", occupants: [{} as never] };
    w.state.now += WEEK;
    assert.deepEqual((await w.observer.runPass()).cleanups, { "validation-unknown": 1 });
    assert.equal(readFileSync(join(w.path, "private-notes"), "utf8"), "local work");
    assert.equal(existsSync(join(home, "worktree-ignored-evidence", w.task.id)), false);
    const expected = blocker === "unpublished" ? "checkout has unpublished commits"
      : blocker === "occupied" ? "a process still uses a checkout" : "checkout has uncommitted, untracked or ignored work";
    assert.deepEqual(log.mock.calls.map(({ arguments: args }) => args), [[
      `[worktrees] ${JSON.stringify({ event: "retention", taskId: w.task.id, outcome: "held", blocker: expected })}`,
    ]]);
  });
}

test("disposable retention holds the checkout when the evidence directory is indirect", async (t) => {
  const w = world(t, { deps: { teardown: teardownWorktree } });
  writeFileSync(join(w.path, ".gitignore"), "notes\n");
  gitIn(w.path, "add", ".gitignore");
  gitIn(w.path, "commit", "-m", "ignore notes");
  gitIn(w.path, "push", "origin", w.primary.branch);
  writeFileSync(join(w.path, "notes"), "keep these notes");
  const redirect = tempDir("mission-indirect-evidence-");
  const evidence = join(home, "worktree-ignored-evidence", w.task.id);
  mkdirSync(dirname(evidence), { recursive: true });
  symlinkSync(redirect, evidence);
  await w.observer.runPass();
  w.state.now += WEEK;
  assert.deepEqual((await w.observer.runPass()).cleanups, { failed: 1 });
  assert.equal(w.row()?.lastError, "ignored checkout files could not be preserved");
  assert.equal(readFileSync(join(w.path, "notes"), "utf8"), "keep these notes");
  assert.deepEqual(readdirSync(redirect), []);
});

test("ignored preservation keeps evidence and can retry after a partial move", async (t) => {
  const w = world(t);
  writeFileSync(join(w.path, "first-notes"), "first local edit");
  writeFileSync(join(w.path, "last-notes"), "last local edit");
  assert.equal(await preserveDisposableIgnored(w.path, ["first-notes", "missing-notes", "last-notes"], () => null),
    "ignored checkout files could not be preserved (ENOENT)");
  const evidence = join(home, "worktree-ignored-evidence", w.task.id);
  const [firstBatch] = readdirSync(evidence);
  assert.ok(firstBatch);
  assert.equal(existsSync(join(w.path, "first-notes")), false);
  assert.equal(readFileSync(join(evidence, firstBatch, "first-notes"), "utf8"), "first local edit");
  assert.equal(readFileSync(join(w.path, "last-notes"), "utf8"), "last local edit");

  assert.equal(await preserveDisposableIgnored(w.path, ["last-notes"], () => null), null);
  const [retryBatch] = readdirSync(evidence).filter((batch) => batch !== firstBatch);
  assert.ok(retryBatch);
  assert.equal(existsSync(join(w.path, "last-notes")), false);
  assert.equal(readFileSync(join(evidence, retryBatch, "last-notes"), "utf8"), "last local edit");
  assert.equal(readFileSync(join(evidence, firstBatch, "first-notes"), "utf8"), "first local edit");
});

for (const nested of [false, true]) test(`disposable retention holds new children under an ignored ${nested ? "nested repository" : "directory"}`, async (t) => {
  let inProvider = false;
  const w = world(t, { deps: {
    occupancy: async (paths) => {
      if (inProvider) writeFileSync(join(w.path, "cache", "new"), "late local work");
      return new Map(paths.map((path) => [path, { status: "known", occupants: [] }]));
    },
    teardown: async (...args) => {
      inProvider = true;
      await teardownWorktree(...args);
    },
  } });
  writeFileSync(join(w.path, ".gitignore"), "cache/\n");
  gitIn(w.path, "add", ".gitignore");
  gitIn(w.path, "commit", "-m", "ignore cache");
  gitIn(w.path, "push", "origin", w.primary.branch);
  mkdirSync(join(w.path, "cache"));
  if (nested) gitIn(join(w.path, "cache"), "init", "-q");
  writeFileSync(join(w.path, "cache", "old"), "existing local work");
  await w.observer.runPass();
  w.state.now += WEEK;
  assert.deepEqual((await w.observer.runPass()).cleanups, { failed: 1 });
  assert.equal(w.row()?.lastError, "checkout ignored work changed during cleanup");
  assert.equal(readFileSync(join(w.path, "cache", "new"), "utf8"), "late local work");
  assert.equal(readFileSync(join(w.path, "cache", "old"), "utf8"), "existing local work");
  assert.equal(existsSync(join(home, "worktree-ignored-evidence", w.task.id)), false);
});

test("disposable retention rechecks for ignored files after preservation", async (t) => {
  let providerReads = 0;
  let inProvider = false;
  const w = world(t, { deps: {
    occupancy: async (paths) => {
      if (inProvider && ++providerReads === 2) writeFileSync(join(w.path, "late-notes"), "work arrived after the sweep");
      return new Map(paths.map((path) => [path, { status: "known", occupants: [] }]));
    },
    teardown: async (...args) => {
      inProvider = true;
      await teardownWorktree(...args);
    },
  } });
  writeFileSync(join(w.path, ".gitignore"), "*-notes\n");
  gitIn(w.path, "add", ".gitignore");
  gitIn(w.path, "commit", "-m", "ignore notes");
  gitIn(w.path, "push", "origin", w.primary.branch);
  writeFileSync(join(w.path, "initial-notes"), "work from before the sweep");
  await w.observer.runPass();
  w.state.now += WEEK;
  assert.deepEqual((await w.observer.runPass()).cleanups, { failed: 1 });
  assert.match(w.row()?.lastError ?? "", /ignored work/);
  assert.equal(readFileSync(join(w.path, "late-notes"), "utf8"), "work arrived after the sweep");
  const evidence = join(home, "worktree-ignored-evidence", w.task.id);
  const [batch] = readdirSync(evidence);
  assert.ok(batch);
  assert.equal(readFileSync(join(evidence, batch, "initial-notes"), "utf8"), "work from before the sweep");
});

test("a provider reset refuses ignored data created during the final occupancy scan", async (t) => {
  let inProvider = false;
  let reset = false;
  const w = world(t, { deps: {
    occupancy: async (paths) => {
      if (inProvider) writeFileSync(join(w.path, "private-cache"), "keep this file");
      return new Map(paths.map((path) => [path, { status: "known", occupants: [] }]));
    },
    teardown: async (_task, _legacy, _priority, _manager, guard) => {
      inProvider = true;
      const blocked = await guard!(w.path);
      if (blocked) throw new Error(blocked);
      reset = true;
    },
  } });
  writeFileSync(join(w.path, ".gitignore"), "private-cache\n");
  gitIn(w.path, "add", ".gitignore");
  gitIn(w.path, "commit", "-m", "ignore private cache");
  gitIn(w.path, "push", "origin", w.primary.branch);
  await w.observer.runPass();
  w.state.now += WEEK;
  await w.observer.runPass();
  assert.equal(inProvider, true);
  assert.equal(reset, false);
  assert.ok(existsSync(join(w.path, "private-cache")));
  assert.match(w.row()?.lastError ?? "", /ignored work/);
});

test("a provider reset refuses an unpublished HEAD created during the final occupancy scan", async (t) => {
  let inProvider = false;
  let reset = false;
  let unpublishedHead: string | undefined;
  const w = world(t, { deps: {
    occupancy: async (paths) => {
      if (inProvider) {
        writeFileSync(join(w.path, "keep.txt"), "unpublished work");
        gitIn(w.path, "commit", "-am", "unpublished work during occupancy");
        unpublishedHead = gitIn(w.path, "rev-parse", "HEAD");
        assert.equal(gitIn(w.path, "status", "--porcelain"), "");
      }
      return new Map(paths.map((path) => [path, { status: "known", occupants: [] }]));
    },
    teardown: async (_task, _legacy, _priority, _manager, guard) => {
      inProvider = true;
      const blocked = await guard!(w.path);
      if (blocked) throw new Error(blocked);
      reset = true;
    },
  } });
  await w.observer.runPass();
  w.state.now += WEEK;
  await w.observer.runPass();
  assert.ok(unpublishedHead);
  assert.equal(reset, false);
  assert.equal(gitIn(w.path, "rev-parse", "HEAD"), unpublishedHead);
  assert.match(w.row()?.lastError ?? "", /unpublished/);
});

test("a different published HEAD during final occupancy receives a fresh retention window", async (t) => {
  let inProvider = false;
  let publishedHead: string;
  let changed = false;
  const w = world(t, { deps: {
    occupancy: async (paths) => {
      if (inProvider && !changed) {
        gitIn(w.path, "reset", "--hard", publishedHead);
        assert.equal(gitIn(w.path, "status", "--porcelain"), "");
        changed = true;
      }
      return new Map(paths.map((path) => [path, { status: "known", occupants: [] }]));
    },
    teardown: async (...args) => {
      inProvider = true;
      await teardownWorktree(...args);
    },
  } });
  const initialHead = gitIn(w.path, "rev-parse", "HEAD");
  gitIn(w.path, "commit", "--allow-empty", "-m", "another published commit");
  publishedHead = gitIn(w.path, "rev-parse", "HEAD");
  gitIn(w.path, "push", "origin", "HEAD:refs/heads/published-retention-fixture");
  gitIn(w.path, "reset", "--hard", initialHead);

  await w.observer.runPass();
  w.state.now += WEEK;
  await w.observer.runPass();
  assert.ok(changed);
  assert.ok(existsSync(w.path));
  assert.equal(gitIn(w.path, "rev-parse", "HEAD"), publishedHead);
  assert.match(w.row()?.lastError ?? "", /Git activity changed/);

  await w.observer.runPass();
  assert.equal(w.row()?.cleanupDueAt, w.state.now + WEEK);
  assert.equal(w.row()?.claimToken, null);
  assert.ok(existsSync(w.path));
});

test("automatic return retains edits hidden during final publication verification", async (t) => {
  let inserted = false;
  let activityRechecked = false;
  const w = world(t, { deps: {
    returnBlocker: (path, options) => worktreeReturnBlocker(path, {
      ...options,
      readActivity: options?.readActivity && (async () => {
        assert.ok(inserted, "activity must be sampled after publication finishes");
        activityRechecked = true;
        return options.readActivity!();
      }),
      execute: async (command, args, runOptions) => {
        const result = await run(command, args, runOptions);
        if (!inserted && args.includes("rev-list") && options?.fetch === false) {
          gitIn(path, "update-index", "--assume-unchanged", "keep.txt");
          writeFileSync(join(path, "keep.txt"), "keep this late hidden work");
          assert.equal(gitIn(path, "status", "--porcelain"), "");
          inserted = true;
        }
        return result;
      },
    }),
  } });
  await w.observer.runPass();
  w.state.now += WEEK;
  await w.observer.runPass();
  assert.ok(inserted);
  assert.ok(activityRechecked);
  assert.equal(readFileSync(join(w.path, "keep.txt"), "utf8"), "keep this late hidden work");
  assert.equal(w.registry.getTask(w.task.id)?.worktreePath, w.path);
  assert.match(w.row()?.lastError ?? "", /index has hidden changes/);
});

test("automatic Git return refuses a different branch recreated at the recorded path", async (t) => {
  let inProvider = false;
  let replacementHead: string | undefined;
  const replacementBranch = "unrelated-worktree";
  const w = world(t, { deps: {
    occupancy: async (paths) => {
      if (inProvider && !replacementHead) {
        const recordedHead = gitIn(w.path, "rev-parse", "HEAD");
        gitIn(w.primary.repoRoot, "worktree", "remove", w.path);
        gitIn(w.primary.repoRoot, "worktree", "add", "-b", replacementBranch, w.path, recordedHead);
        replacementHead = gitIn(w.path, "rev-parse", "HEAD");
        assert.equal(replacementHead, recordedHead);
        assert.equal(gitIn(w.path, "status", "--porcelain"), "");
      }
      return new Map(paths.map((path) => [path, { status: "known", occupants: [] }]));
    },
    teardown: async (...args) => {
      inProvider = true;
      await teardownWorktree(...args);
    },
  } });
  await w.observer.runPass();
  w.state.now += WEEK;
  await w.observer.runPass();

  assert.ok(replacementHead, "the replacement was created during the final occupancy scan");
  assert.ok(existsSync(w.path), "the unrelated checkout must survive");
  assert.equal(gitIn(w.path, "branch", "--show-current"), replacementBranch);
  assert.equal(w.registry.getTask(w.task.id)?.worktreePath, w.path);
  assert.match(w.row()?.lastError ?? "", /branch does not match/);
});

for (const observation of ["unknown", "occupied"] as const) {
  test(`retention refuses ${observation} process occupancy at departure and at teardown`, async (t) => {
    const w = world(t);
    const active: WorktreeOccupancy = observation === "unknown"
      ? { status: "unknown", reason: "no process probe" }
      : { status: "known", occupants: [{} as never] };
    w.state.occupancy = active;
    await w.observer.runPass();
    assert.equal(w.row()?.unownedSince, null);
    w.state.occupancy = { status: "known", occupants: [] };
    await w.observer.runPass();
    w.state.now += WEEK;
    w.state.occupancy = active;
    await w.observer.runPass();
    assert.match(w.row()?.lastError ?? "", /process/);
    assert.ok(existsSync(w.path));
  });
}

test("the disposable census reports an unowned linked checkout without task provenance", async (t) => {
  const w = world(t);
  const unownedId = "unowned-census-checkout";
  const unowned = checkout(t, unownedId);
  const census = await disposableWorktreeCensus(w.registry.listTasks());
  assert.deepEqual(census.entries.find((entry) => entry.root === "task" && entry.name === unownedId), {
    root: "task", name: unownedId, taskId: null, checkState: null, gitMetadata: "readable", orphanEvidence: null,
  });
  assert.ok(!JSON.stringify(census).includes(worktreeSlotPath(unownedId, 0)), "the census carries no checkout path");
  assert.ok(existsSync(unowned.worktreePath));
});

test("an unregistered directory stays on disk and appears with its blocker", async (t) => {
  const w = world(t);
  await w.observer.runPass();
  const admin = gitIn(w.path, "rev-parse", "--absolute-git-dir");
  rmSync(admin, { recursive: true });
  w.state.now += WEEK;
  await w.observer.runPass();
  assert.ok(existsSync(w.path));
  assert.ok((await backgroundWorktreeRetentionStatus(w.registry.listTasks(), worktreeSlotPath)).entries.find((row) =>
    row.taskId === w.task.id && row.blocker));
  const census = await disposableWorktreeCensus(w.registry.listTasks());
  assert.equal(census.entries.find((entry) => entry.taskId === w.task.id)?.gitMetadata, "unverified");
});

function setCleanupPreviewEnv(t: TestContext, setting?: string): void {
  for (const prefix of ["MISSION", "FLEET", "HARNESS"]) {
    const key = `${prefix}_WORKTREE_CLEANUP_PREVIEW`;
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    delete process.env[key];
  }
  if (setting !== undefined) process.env.MISSION_WORKTREE_CLEANUP_PREVIEW = setting;
}

for (const change of ["ignored work", "deleted origin branch", "reattachment", "replacement"] as const) {
  test(`retention preserves the checkout when ${change} appears at the provider boundary`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let mutate: () => void;
    let checks = 0;
    const w = world(t, { deps: {
      returnBlocker: async (path, options) => {
        const blocked = await worktreeReturnBlocker(path, options);
        if (++checks === 1) {
          assert.equal(blocked, null, "the checkout initially passes the safety gate");
          assert.equal(reserveWorktreeUse([path]), null, "launch cannot enter the removal reservation");
          mutate();
        }
        return blocked;
      },
      teardown: teardownWorktree,
    } });
    if (change === "ignored work") {
      writeFileSync(join(w.path, ".gitignore"), "keep-private\n");
      gitIn(w.path, "add", ".gitignore");
      gitIn(w.path, "commit", "-m", "ignore private work");
    }
    if (change === "deleted origin branch") {
      writeFileSync(join(w.path, "keep.txt"), "published work\n");
      gitIn(w.path, "commit", "-am", "publish task work");
    }
    gitIn(w.path, "push", "origin", w.primary.branch);
    const observer = w.observer;
    mutate = () => {
      if (change === "ignored work") writeFileSync(join(w.path, "keep-private"), "private data\n");
      if (change === "deleted origin branch") gitIn(w.primary.origin, "update-ref", "-d", `refs/heads/${w.primary.branch}`);
      if (change === "reattachment") {
        const returning = w.addSession("returns-during-cleanup");
        w.exit(returning.id);
        t.mock.timers.tick(8_000);
      }
      if (change === "replacement") {
        w.registry.upsertTask({ ...w.registry.getTask(w.task.id)!, dispatchedAt: w.state.now });
      }
    };
    await observer.runPass();
    w.state.now += WEEK;
    await observer.runPass();
    assert.ok(checks > 0, "the cleanup reached the provider guard");
    assert.ok(existsSync(w.path));
    assert.equal(w.registry.getTask(w.task.id)?.worktreePath, w.path);
    if (change === "reattachment") assert.equal(w.row()?.unownedSince, null);
  });
}

test("a partial return clears only the released repo and retains the unsafe sibling", async (t) => {
  const w = world(t, { multiRepo: true, deps: {
    teardown: async (task, legacy, priority, worktrees, guard) => {
      await teardownWorktree(task, legacy, priority, worktrees, async (path) => {
        const blocked = await guard!(path);
        if (!blocked && path === w.path) writeFileSync(join(w.secondary!.worktreePath, "late"), "late work");
        return blocked;
      });
    },
  } });
  await w.observer.runPass();
  w.state.now += WEEK;
  await w.observer.runPass();
  assert.equal(existsSync(w.path), false);
  assert.equal(w.registry.getTask(w.task.id)?.worktreePath, null);
  assert.ok(existsSync(join(w.secondary!.worktreePath, "late")));
  assert.equal(w.registry.getTask(w.task.id)?.extraRepos[0]?.worktreePath, w.secondary!.worktreePath);
  await w.observer.runPass();
  assert.equal(w.row()?.cleanupDueAt, w.state.now + WEEK);
});

test("retention leaves a hibernated task intact past its former deadline", async (t) => {
  const w = world(t);
  await w.observer.runPass();
  const deadline = w.row()?.cleanupDueAt;
  assert.equal(deadline, w.state.now + WEEK);
  const { dev, ino } = statSync(w.path, { bigint: true });
  w.registry.upsertTask({
    ...w.registry.getTask(w.task.id)!,
    status: "hibernated",
    hibernation: {
      sessionId: "sdk:hibernated-task", runtime: "sdk", agentSessionId: "sleeping-thread",
      noteKey: "sleeping-thread", permissionMode: null, hibernatedAt: w.state.now,
      checkout: { path: w.path, dev: String(dev), ino: String(ino) }, blocker: null, failure: null,
    },
  });

  w.state.now = deadline! + DAY;
  const pass = await w.observer.runPass();
  assert.equal(pass.observed, 0);
  assert.deepEqual(pass.cleanups, {});
  assert.equal(w.row(), null, "the old clock is pruned and no claim is taken");
  assert.equal(w.registry.getTask(w.task.id)?.status, "hibernated");
  assert.equal(w.registry.getTask(w.task.id)?.worktreePath, w.path);
  assert.ok(existsSync(w.path));
});

for (const [setting, mode, localWork] of [
  ["report-only", "report-only"], [undefined, "enforce"], ["enforce", "enforce"],
  ["unexpected-preview-value", "report-only"],
  ["report-only", "report-only", true],
] as const) {
  test(`daemon preview setting selects ${mode} retention over the stored window when ${setting ?? "unset"}${localWork ? " with local work" : ""}`, async (t) => {
    setCleanupPreviewEnv(t, setting);
    const previousDays = getWorktreesConfig().taskRetentionDays;
    t.after(() => { setWorktreesConfig({ taskRetentionDays: previousDays }); });
    setWorktreesConfig({ taskRetentionDays: 11 });

    const w = world(t);
    const notes = join(w.path, "local-notes.txt");
    if (localWork) writeFileSync(notes, "keep this local work");
    const registry = {
      listTasks: () => [w.registry.getTask(w.task.id)!],
      refreshTaskAutomaticCleanup: (id: string) => w.registry.refreshTaskAutomaticCleanup(id),
    };
    const observer = createDaemonRetentionObserver(registry, w.manager, () => w.state.now);
    await observer.runPass();
    const deadline = w.state.now + 11 * DAY;
    assert.equal(w.row()?.cleanupDueAt, deadline, "the window is the stored retention");
    assert.equal((await backgroundWorktreeRetentionStatus(registry.listTasks(), worktreeSlotPath)).mode, mode);
    w.state.now = deadline;
    const pass = await observer.runPass();
    if (mode === "report-only") {
      assert.deepEqual(pass.cleanups, {});
      assert.equal(w.row()?.claimToken, null);
      assert.equal(w.row()?.lastAttemptAt, null);
      const diagnostic = (await backgroundWorktreeRetentionStatus(registry.listTasks(), worktreeSlotPath))
        .entries.find((entry) => entry.taskId === w.task.id);
      assert.equal(diagnostic?.cleanupDueAt, deadline);
      assert.match(diagnostic?.blocker ?? "", localWork ? /uncommitted, untracked or ignored work/ : /report only/);
      if (localWork) assert.equal(readFileSync(notes, "utf8"), "keep this local work");
      assert.ok(existsSync(w.path));
    } else {
      assert.deepEqual(pass.cleanups, { reclaimed: 1 });
      assert.equal(existsSync(w.path), false);
    }
  });
}

// Automatic worktree cleanup's reversible stage, through retention's real proofs: a due checkout
// is moved into the holding area with Git instead of removed, whatever the sweep's mode (retention
// keeps its own policy), the sweep hears which task it was, and Restore brings back a working tree.
for (const mode of ["on", "dry-run"] as const) {
  test(`with the preview on, retention holds a due checkout instead of removing it (sweep ${mode})`, async (t) => {
    overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, true);
    const before = getWorktreesConfig().automaticCleanup;
    t.after(() => { setWorktreesConfig({ automaticCleanup: before }); });
    setWorktreesConfig({ automaticCleanup: { mode } });
    const w = world(t);
    const area = new WorktreeHolding({
      root: join(home, `holding-${w.task.id}`), now: () => w.state.now, measure: async () => 1,
      remove: async (path) => rmSync(path, { recursive: true }),
      git: async (cwd, args) => {
        const result = await run("git", ["-C", cwd, ...args], { timeoutMs: 60_000 });
        return { ok: result.code === 0, detail: result.stderr };
      },
    });
    w.manager.useCheckoutHolding({
      enabled: () => true,
      hold: async (path, repoRoot, beforeMove) => { await area.hold({ source: path, originalPath: path, kind: "checkout", class: "task-checkout", repoRoot, holdMs: 3 * DAY, beforeMove }); },
      holdFolder: async (source, originalPath) => { await area.hold({ source, originalPath, kind: "folder", class: "task-checkout", holdMs: 3 * DAY }); },
    });
    const registry = {
      listTasks: () => [w.registry.getTask(w.task.id)!],
      refreshTaskAutomaticCleanup: (id: string) => w.registry.refreshTaskAutomaticCleanup(id),
    };
    const swept: Array<{ trigger: string; reclaimed: unknown }> = [];
    const observer = createDaemonRetentionObserver(registry, w.manager, () => w.state.now,
      async (result, trigger) => { swept.push({ trigger, reclaimed: result.reclaimed }); });
    await observer.runPass();
    w.state.now += WEEK;
    const pass = await observer.runPass();
    assert.deepEqual(pass.cleanups, { reclaimed: 1 }, w.row()?.lastError ?? "");
    assert.equal(existsSync(w.path), false);
    assert.equal(w.registry.getTask(w.task.id)?.worktreePath, null);
    assert.deepEqual(swept.at(-1), { trigger: "schedule", reclaimed: [{ taskId: w.task.id, poolOnly: false }] });
    const [held] = await area.list();
    assert.equal(held?.kind, "checkout");
    assert.equal(held?.originalPath, w.path);

    await area.restore(held!.id);
    assert.equal(gitIn(w.path, "status", "--porcelain"), "", "the restored checkout is a clean, working worktree");
    assert.equal(gitIn(w.path, "branch", "--show-current"), w.primary.branch);
  });
}

// Retention's guard runs again at the move itself, after the holding area's own preparation: a
// process that arrives, or work written, while the holding area measures and records the
// checkout refuses the move, and the checkout stays where it is with its record.
for (const arrival of ["a file written", "a process entering"] as const) {
  test(`retention's hold of a due checkout is refused when ${arrival} during the holding area's preparation`, async (t) => {
    overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, true);
    const w = world(t);
    const area = new WorktreeHolding({
      root: join(home, `holding-late-${w.task.id}`), now: () => w.state.now,
      measure: async (path) => {
        if (arrival === "a file written") writeFileSync(join(path, "late.txt"), "written while the holding area prepared\n");
        else w.state.occupancy = { status: "known", occupants: [{ pid: 4242, command: "node", kind: "cwd" } as never] };
        return 1;
      },
      remove: async (path) => rmSync(path, { recursive: true }),
      git: async (cwd, args) => {
        const result = await run("git", ["-C", cwd, ...args], { timeoutMs: 60_000 });
        return { ok: result.code === 0, detail: result.stderr };
      },
    });
    let checkedAtMove = 0;
    w.manager.useCheckoutHolding({
      enabled: () => true,
      hold: async (path, repoRoot, beforeMove) => {
        await area.hold({ source: path, originalPath: path, kind: "checkout", class: "task-checkout", repoRoot, holdMs: 3 * DAY,
          beforeMove: async () => { checkedAtMove += 1; return beforeMove(); } });
      },
      holdFolder: async (source, originalPath) => { await area.hold({ source, originalPath, kind: "folder", class: "task-checkout", holdMs: 3 * DAY }); },
    });
    await w.observer.runPass();
    w.state.now += WEEK;
    const pass = await w.observer.runPass();
    assert.equal(checkedAtMove, 1, "the guard ran at the move");
    assert.equal(pass.cleanups.reclaimed, undefined, JSON.stringify(pass.cleanups));
    assert.ok(existsSync(join(w.path, ".git")), "the checkout is where it was");
    assert.equal(w.registry.getTask(w.task.id)?.worktreePath, w.path, "and keeps its record");
    assert.deepEqual(await area.list(), []);
    assert.deepEqual(readdirSync(area.root), [], "no holding entry is left behind");
    assert.match(gitIn(w.primary.repoRoot, "worktree", "list", "--porcelain"), new RegExp(w.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });
}

test("a paused retention switch holds a due checkout even when the sweep is On", async (t) => {
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, true);
  const before = getWorktreesConfig().automaticCleanup;
  t.after(() => { setWorktreesConfig({ automaticCleanup: before }); });
  setWorktreesConfig({ automaticCleanup: { mode: "on", pauseRetention: true } });
  const w = world(t);
  const registry = {
    listTasks: () => [w.registry.getTask(w.task.id)!],
    refreshTaskAutomaticCleanup: (id: string) => w.registry.refreshTaskAutomaticCleanup(id),
  };
  const observer = createDaemonRetentionObserver(registry, w.manager, () => w.state.now);
  await observer.runPass();
  w.state.now += WEEK;
  assert.deepEqual((await observer.runPass()).cleanups, {});
  assert.ok(existsSync(w.path));
  assert.equal(w.row()?.lastError, REPORT_ONLY_ELIGIBLE, "it is reported as eligible to return");
  assert.equal(w.row()?.claimToken, null);
  setWorktreesConfig({ automaticCleanup: { pauseRetention: false } });
  assert.equal((await observer.runPass()).cleanups.reclaimed, 1, "the existing deadline applies after resuming");
  assert.equal(existsSync(w.path), false);
});

// A running task whose agent is provably gone settles through the same departure path session
// removal uses; one whose session is still tracked is never settled.
test("a running task is settled only when its session is provably gone", async (t) => {
  const w = world(t, { status: "running" });
  w.registry.upsertTask({ ...w.task, sessionId: "sdk:vanished" });
  w.state.liveness = false;
  assert.equal(w.manager.departedSessionBlocker(w.task.id), null);
  const tracked = world(t, { status: "running" });
  tracked.state.liveness = false;
  tracked.addSession("still-here");
  tracked.registry.upsertTask({ ...tracked.task, sessionId: "sdk:still-here" });
  assert.equal(tracked.manager.settleDepartedTask(tracked.task.id), "the task's session is still tracked");
  assert.equal(tracked.registry.getTask(tracked.task.id)?.status, "running");

  assert.equal(w.manager.settleDepartedTask(w.task.id), null);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const settled = w.registry.getTask(w.task.id);
  assert.notEqual(settled?.status, "running", "the departed task settled");
  assert.equal(settled?.worktreePath, w.path, "its checkout is kept for retention's proofs");
  assert.equal(w.manager.departedSessionBlocker(w.task.id), "the task is not running");
});

test("a running task's departure must be proved: unknown liveness, no recorded session, no supervisor or a resumable embedded session blocks it", async (t) => {
  // No recorded session: nothing names the agent, so nothing can show it is gone.
  const unnamed = world(t, { status: "running" });
  unnamed.state.liveness = false;
  unnamed.registry.upsertTask({ ...unnamed.task, sessionId: null });
  assert.equal(unnamed.manager.settleDepartedTask(unnamed.task.id),
    "the task records no session, so its agent's departure cannot be proved");
  assert.equal(unnamed.registry.getTask(unnamed.task.id)?.status, "running", "an unproved departure settles nothing");

  // No supervisor: the embedded runtime cannot be asked, so its answer is unknown, not "gone".
  const registry = new Registry();
  registry.applyDiscovery([]);
  const unsupervised = new TaskManager(registry);
  registry.upsertTask(mkTask({ id: "departure-unsupervised", status: "running", sessionId: "sdk:somewhere", dispatchedAt: 1 }));
  assert.equal(unsupervised.settleDepartedTask("departure-unsupervised"),
    "the embedded session supervisor is unavailable, so the agent's departure cannot be proved");
  assert.equal(registry.getTask("departure-unsupervised")?.status, "running");

  // A supervisor that cannot tell whether the agent is live (no answer for the task) proves
  // nothing: an unknown is never read as gone.
  const unknown = world(t, { status: "running" });
  unknown.registry.upsertTask({ ...unknown.task, sessionId: "sdk:not-tracked" });
  assert.equal(unknown.state.liveness, null);
  assert.equal(unknown.manager.settleDepartedTask(unknown.task.id),
    "the supervisor cannot tell whether the task's agent is live, so its departure is not proved");
  assert.equal(unknown.registry.getTask(unknown.task.id)?.status, "running");
  unknown.state.liveness = true;
  assert.equal(unknown.manager.settleDepartedTask(unknown.task.id), "the task's agent is still live");

  // An embedded session of the task that may still resume is not a departure, whatever the
  // recorded session says.
  const resumable = world(t, { status: "running" });
  resumable.state.liveness = false;
  resumable.registry.upsertTask({ ...resumable.task, sessionId: "sdk:vanished-resumable" });
  for (const status of ["hibernated", "suspended", "exited"] as const) {
    upsertSdkSession({ id: `resume-${resumable.task.id}`, agent: "claude", cwd: resumable.path, taskId: resumable.task.id,
      agentSessionId: null, model: null, effort: null, permissionMode: null, status, turnInProgress: false });
    const blocker = resumable.manager.settleDepartedTask(resumable.task.id);
    if (status === "exited") {
      assert.equal(blocker, null, "an embedded session that ended no longer holds it, and the task settles");
    } else {
      // Even with the supervisor's "not live", a row that may resume holds the task.
      assert.equal(blocker, "an embedded session of the task may still resume", status);
      assert.equal(resumable.registry.getTask(resumable.task.id)?.status, "running");
    }
  }
  openDb().prepare("DELETE FROM sdk_sessions WHERE id = ?").run(`resume-${resumable.task.id}`);
});

test("a finished checkout with an unpushed commit stays past its window and is reported as needing the operator", async (t) => {
  const w = world(t);
  await w.observer.runPass();
  writeFileSync(join(w.path, "local.txt"), "committed but never pushed\n");
  gitIn(w.path, "add", "local.txt");
  gitIn(w.path, "commit", "-q", "-m", "local only");
  await w.observer.runPass();
  w.state.now += WEEK + DAY;
  await w.observer.runPass();
  assert.ok(existsSync(join(w.path, "local.txt")), "the commit's checkout is never removed");
  const tallies = new SweepTallies();
  classifyOwnedCheckouts({ now: w.state.now, tasks: [w.registry.getTask(w.task.id)!], retention: [w.row()!], slots: [], liveSessions: [],
    reclaimed: [], reportOnlyEligible: REPORT_ONLY_ELIGIBLE, sizes: new Map() }, tallies, "on");
  const [skip] = tallies.skipped();
  assert.equal(skip?.class, "task-checkout");
  assert.equal(skip?.needsOperator, true, skip?.reason);
});

test("explicit task cleanup can release its own dirty checkout before retention is due", async (t) => {
  const w = world(t);
  writeFileSync(join(w.path, "operator-cleanup"), "deliberately discarded fixture\n");
  await w.observer.runPass();
  assert.equal(w.row()?.cleanupDueAt, w.state.now + WEEK);
  assert.deepEqual(await w.manager.reclaim(w.task.id), { ok: true });
  assert.equal(existsSync(w.path), false);
});

test("archive refusal retains the worktree and retries through the retention ledger", async (t) => {
  let archiveError = true;
  const w = world(t, { archiveError: () => archiveError });
  await w.observer.runPass();
  w.state.now += WEEK;
  await w.observer.runPass();
  assert.ok(existsSync(w.path));
  assert.match(w.row()?.lastError ?? "", /archive/);
  archiveError = false;
  w.state.now = w.row()?.retryAt ?? 0;
  await w.observer.runPass();
  assert.equal(existsSync(w.path), false);
});

for (const table of ["task_worktree_returns", "task_session_closures"]) {
  test(`a failed ${table} write rolls back completion and both obligations`, async (t) => {
    const w = world(t, { status: "running" });
    const session = w.addSession("closure-transaction");
    w.registry.upsertTask({ ...w.task, sessionId: session.id });
    openDb().exec(`CREATE TRIGGER refuse_completion BEFORE INSERT ON ${table}
      BEGIN SELECT RAISE(ABORT, 'obligation unavailable'); END`);
    try {
      await assert.rejects(w.manager.complete(w.task.id, "finished"), /obligation unavailable/);
      assert.equal(w.registry.getTask(w.task.id)?.status, "running");
      assert.equal(getTaskSessionClosure(w.task.id), null);
      assert.equal(taskOwesWorktreeReturn(w.registry.getTask(w.task.id)!), false);
    } finally {
      openDb().exec("DROP TRIGGER refuse_completion");
    }
  });
}
