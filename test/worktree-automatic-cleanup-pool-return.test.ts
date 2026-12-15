import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { mkTask } from "./helpers/session-fixture.ts";
import { gitIn, mkOriginAndClone } from "./helpers/git-fixture.ts";
import { tempDir } from "./temp-root.mjs";
import type { WorktreeOccupancy } from "../src/server/worktrees/occupancy.ts";
import type { SweepSummary } from "../src/shared/worktree-automatic-cleanup.ts";

// The daemon's own wiring, end to end, against a real repository, a real native pool and a
// fixture data directory: a task ends, the retention nudger schedules a targeted pass, the
// pass returns its clean, published pool slot to the pool, and the automatic sweep that runs
// after it accounts the return. Nobody presses Run now. A task still running with a live
// session in its slot keeps its lease through all of it.

const home = realpathSync(tempDir("mission-pool-return-wiring-"));
process.env.MISSION_HOME = home;
const { openDb, closeDb, getTaskWorktreeRetention } = await import("../src/server/db.ts");
const { WorktreeManager } = await import("../src/server/worktrees/manager.ts");
const { Registry } = await import("../src/server/registry.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { createDaemonRetentionObserver, retentionNudgesEnabled, subscribeNativeLeaseReturns } = await import("../src/server/task-worktree-retention.ts");
const { createDaemonWorktreeSweep } = await import("../src/server/worktrees/automatic-cleanup-daemon.ts");
const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
const { AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const idle = async (paths: readonly string[]) =>
  new Map(paths.map((path): [string, WorktreeOccupancy] => [path, { status: "known", occupants: [] }]));

async function until(what: string, check: () => boolean, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test("a task that ends gets its clean pool slot back in the pool with no Run now, and a live session's lease is untouched", { timeout: 120_000 }, async (t) => {
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, true);
  const { clone } = mkOriginAndClone("mission-pool-return-wiring-repo-");
  const sha = gitIn(clone, "rev-parse", "HEAD");
  const db = openDb();
  const manager = new WorktreeManager(db, {
    ownerReferenced: async () => false,
    pause: async () => {},
    resolvePolicy: () => ({ enabled: true, maxSlots: 2, setupArgv: null }),
    occupancy: idle,
  });
  const lease = async (taskId: string) => {
    const result = await manager.acquire({ repositoryPath: clone, baseSha: sha, owner: { kind: "task", key: `${taskId}:0` } });
    assert.equal(result.outcome, "acquired", JSON.stringify(result));
    return (result as Extract<typeof result, { outcome: "acquired" }>).lease;
  };
  const finished = await lease("pool-return-finished");
  const live = await lease("pool-return-live");

  const registry = new Registry();
  registry.applyDiscovery([]);
  const tasks = new TaskManager(registry, undefined, undefined, undefined, undefined, { occupancy: idle }, manager);
  const asTask = (id: string, path: string, leaseId: string, sessionId: string | null) => mkTask({
    id, status: "running", repoRoot: clone, worktreePath: path, provider: "mission", worktreeLeaseId: leaseId,
    branch: null, baseSha: sha, dispatchedAt: 1, completedAt: null, sessionId, homeName: null,
  });
  registry.upsertTask(asTask("pool-return-finished", finished.path, finished.leaseId, null));
  // The other task's agent is live and works in its slot.
  registry.registerSdkSession({ id: "sdk:pool-return-live", agent: "claude", name: "live", cwd: live.path, initialState: "idle" });
  registry.upsertTask(asTask("pool-return-live", live.path, live.leaseId, "sdk:pool-return-live"));

  // Exactly as src/server/index.ts builds them.
  const sweep = createDaemonWorktreeSweep({
    registry, worktrees: manager, tasks,
    operations: { leftoverInventoryForSweep: async () => null, automaticLeftover: async () => ({ kind: "skipped", reasons: ["none"], targets: [] }), exclusive: (work) => work() },
    notice: () => {}, holdingRoot: join(home, "worktree-holding"),
  });
  tasks.useCheckoutHolding(sweep.checkoutHolding());
  const swept: Array<{ trigger: string; summary: SweepSummary | null }> = [];
  const observer = createDaemonRetentionObserver(registry, tasks, Date.now,
    async (result, trigger) => { swept.push({ trigger, summary: await sweep.run(trigger, result.reclaimed) }); });
  t.after(() => observer.stop());
  observer.start();
  // The daemon's own predicate, exactly as src/server/index.ts subscribes with it.
  t.after(subscribeNativeLeaseReturns(registry, observer, retentionNudgesEnabled));
  await until("the startup pass and its sweep", () => swept.length > 0);

  const slotOf = (path: string) => manager.store.slots().find((slot) => slot.path === path);
  const describe = (label: string, path: string) => {
    const slot = slotOf(path);
    return `${label}: state=${slot?.state} activeLease=${slot?.activeLeaseId ? "held" : "none"} owner=${slot?.activeOwnerKey ?? "none"}`;
  };
  console.log(`BEFORE ${describe("finished task's slot", finished.path)}`);
  console.log(`BEFORE ${describe("live task's slot", live.path)}`);
  assert.equal(slotOf(finished.path)?.activeLeaseId, finished.leaseId, "while its task runs, the slot stays leased");
  const sweepsBefore = swept.length;

  // The task ends. Nothing else is called: the nudger, the targeted pass and the sweep do the rest.
  const endedAt = Date.now();
  registry.upsertTask({ ...registry.getTask("pool-return-finished")!, status: "done", completedAt: endedAt });
  await until("the finished task's slot to go back to the pool", () => slotOf(finished.path)?.activeLeaseId == null);
  await until("the task-end sweep that accounts it", () =>
    swept.slice(sweepsBefore).some((entry) => entry.trigger === "task-end" && (entry.summary?.reclaimed["pool-lease"].count ?? 0) > 0));
  const returnedAfterMs = Date.now() - endedAt;

  console.log(`AFTER  ${describe("finished task's slot", finished.path)} (returned ${returnedAfterMs} ms after the task ended)`);
  console.log(`AFTER  ${describe("live task's slot", live.path)}`);
  const accounted = swept.slice(sweepsBefore).find((entry) => entry.trigger === "task-end" && (entry.summary?.reclaimed["pool-lease"].count ?? 0) > 0)!;
  console.log(`SWEEP  trigger=${accounted.trigger} mode=${accounted.summary?.mode} pool-lease reclaimed=${accounted.summary?.reclaimed["pool-lease"].count}`);

  assert.equal(slotOf(finished.path)?.state, "available", "the slot is back in the pool, warm and leasable");
  assert.ok(existsSync(join(finished.path, ".git")), "a returned slot stays in its pool, not deleted");
  assert.equal(registry.getTask("pool-return-finished")?.worktreePath, null, "the task no longer holds it");
  assert.equal(getTaskWorktreeRetention("pool-return-finished"), null, "its retention row is finished");
  assert.equal(slotOf(live.path)?.activeLeaseId, live.leaseId, "the live session's lease is untouched");
  assert.equal(registry.getTask("pool-return-live")?.worktreePath, live.path);
  assert.ok(existsSync(join(live.path, ".git")));
  assert.equal(registry.getTask("pool-return-live")?.status, "running");

  // The returned slot is leasable again.
  const next = await lease("pool-return-next");
  assert.equal(next.path, finished.path, "the next dispatch gets the returned slot");
});

test("the daemon's nudge predicate listens for the cleanup flag alone, even while pool returns are report-only", (t) => {
  const previous = process.env.MISSION_WORKTREE_CLEANUP_PREVIEW;
  t.after(() => {
    if (previous === undefined) delete process.env.MISSION_WORKTREE_CLEANUP_PREVIEW;
    else process.env.MISSION_WORKTREE_CLEANUP_PREVIEW = previous;
  });
  process.env.MISSION_WORKTREE_CLEANUP_PREVIEW = "report-only";
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, false);
  assert.equal(retentionNudgesEnabled(), false, "returns report-only and the flag off: nothing to nudge for");
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, true);
  assert.equal(retentionNudgesEnabled(), true, "the flag alone keeps the task-end sweep's nudge");
  delete process.env.MISSION_WORKTREE_CLEANUP_PREVIEW;
  overrideFeatureFlag(t, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, false);
  assert.equal(retentionNudgesEnabled(), true, "enforced returns nudge without the flag");
});
