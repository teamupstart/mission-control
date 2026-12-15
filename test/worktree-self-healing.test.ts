import assert from "node:assert/strict";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test, type TestContext } from "node:test";
import { LEASE_OWNED_SLOT_STATE_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { openDb } from "../src/server/db.ts";
import { run as runCommand, stubRun } from "../src/server/util/exec.ts";
import { NativeWorktreeGit } from "../src/server/worktrees/git.ts";
import {
  OBSERVATION_REBUILD_AFTER_MS,
  WorktreeManager,
  maintenanceCandidates,
  rebuildFinding,
  type NativeWorktreeLease,
  type WorktreeManagerDeps,
} from "../src/server/worktrees/manager.ts";
import { poolRebuildNotice } from "../src/server/worktrees/operations.ts";
import type { WorktreeOccupancy } from "../src/server/worktrees/occupancy.ts";
import { REBUILD_HISTORY_MS, neverProvisioned, rebuildOutlook, type WorktreeSlotRow } from "../src/server/worktrees/store.ts";
import { overrideFeatureFlag } from "./helpers/feature-flag-override.ts";
import { gitIn, mkOriginAndClone } from "./helpers/git-fixture.ts";

// Lease-owned slot state, phase 2: a lease-free slot whose state cannot be proved is removed and
// replaced in the background, through the real manager, real Git and real worktree removal.

const db = openDb();

afterEach(() => {
  db.exec("DELETE FROM worktree_slots; DELETE FROM worktree_pools; DELETE FROM app_config WHERE key = 'worktrees';");
});

function on(t: TestContext, enabled = true): void {
  overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, enabled);
}

function repository(prefix: string) {
  const { origin, clone } = mkOriginAndClone(prefix);
  return { origin, clone, sha: gitIn(clone, "rev-parse", "HEAD") };
}

/** A manager over a clock the test moves, and an occupancy observer it can make occupied. */
function harness(maxSlots: number, extra: Partial<WorktreeManagerDeps> = {}) {
  const clock = { now: 1_000_000 };
  const occupied = new Set<string>();
  const manager = new WorktreeManager(db, {
    ownerReferenced: async () => false,
    pause: async () => {},
    now: () => clock.now,
    resolvePolicy: () => ({ enabled: true, maxSlots, setupArgv: null }),
    occupancy: async (paths) => new Map(paths.map((path): [string, WorktreeOccupancy] => [path,
      occupied.has(path)
        ? { status: "known", occupants: [{ pid: 4242, ppid: 1, startRaw: "", startMs: 0, command: "fixture-editor", cwd: path, knownOwner: null }] }
        : { status: "known", occupants: [] }])),
    ...extra,
  });
  return { manager, clock, occupied };
}

function acquired(result: Awaited<ReturnType<WorktreeManager["acquire"]>>): NativeWorktreeLease {
  assert.equal(result.outcome, "acquired", JSON.stringify(result));
  return (result as { outcome: "acquired"; lease: NativeWorktreeLease }).lease;
}

/** One slot, leased by a check and returned, then quarantined with `category` (null: legacy). */
async function quarantinedSlot(manager: WorktreeManager, repo: ReturnType<typeof repository>,
  category: "observation" | "state" | "transition" | null, at: number): Promise<WorktreeSlotRow> {
  const lease = acquired(await manager.acquire({ repositoryPath: repo.clone, baseSha: repo.sha,
    owner: { kind: "check", key: `check-${category}` } }));
  assert.equal((await manager.release(lease, { ownerAuthorized: true })).outcome, "released");
  const released = manager.store.slot(lease.slotId)!;
  assert.ok(manager.store.quarantine(released.id, category ?? "state", `fixture ${category} finding`, null, at, released.version));
  if (category === null) {
    db.prepare("UPDATE worktree_slots SET quarantine_category = NULL, quarantined_at = NULL WHERE id = ?").run(released.id);
  }
  return manager.store.slot(released.id)!;
}

function slotRow(over: Partial<WorktreeSlotRow>): WorktreeSlotRow {
  return {
    state: "quarantined", quarantineCategory: "state", quarantineReason: "found", quarantinedAt: 0,
    activeLeaseId: null, activeOwnerKind: null, activeOwnerKey: null,
    lastReleasedLeaseId: "lease", lastReleasedOwnerKind: "check", lastReleasedOwnerKey: "attempt",
    ...over,
  } as WorktreeSlotRow;
}

test("the rebuildable-slot rule: any quarantine category, never a task's, a manual lease's, or a young observation", () => {
  const now = 10 * OBSERVATION_REBUILD_AFTER_MS;
  for (const category of ["state", "transition", null]) {
    assert.match(rebuildFinding(slotRow({ quarantineCategory: category }), now) ?? "", /quarantine: found$/);
  }
  assert.match(rebuildFinding(slotRow({ quarantineCategory: null }), now) ?? "", /^an uncategorized legacy quarantine/);
  assert.equal(rebuildFinding(slotRow({ state: "available" }), now), null);
  assert.equal(rebuildFinding(slotRow({ lastReleasedOwnerKind: "task" }), now), null, "a task's archive owns it");
  assert.equal(rebuildFinding(slotRow({ activeLeaseId: "x", activeOwnerKind: "task", activeOwnerKey: "t:0" }), now), null);
  assert.ok(rebuildFinding(slotRow({ lastReleasedOwnerKind: "task" }), now, true), "a deleted task has no archive to wait for");
  assert.equal(rebuildFinding(slotRow({ activeLeaseId: "x", activeOwnerKind: "manual", activeOwnerKey: "m" }), now), null);
  assert.ok(rebuildFinding(slotRow({ activeLeaseId: "x", activeOwnerKind: "check", activeOwnerKey: "c" }), now),
    "a check lease may be stale; the removal proves it");
  const observation = { quarantineCategory: "observation", quarantinedAt: now - OBSERVATION_REBUILD_AFTER_MS + 1 };
  assert.equal(rebuildFinding(slotRow(observation), now), null, "recovery gets its 30 minutes first");
  assert.ok(rebuildFinding(slotRow({ ...observation, quarantinedAt: now - OBSERVATION_REBUILD_AFTER_MS }), now));
  assert.ok(rebuildFinding(slotRow({ quarantineCategory: "observation", quarantinedAt: null }), now));
});

test("the card's outlook names what ends each quarantine: a rebuild, its task, or its manual lease's operator", () => {
  assert.equal(rebuildOutlook(slotRow({})), "rebuild");
  assert.equal(rebuildOutlook(slotRow({ lastReleasedOwnerKind: "task" })), "task");
  assert.equal(rebuildOutlook(slotRow({ lastReleasedOwnerKind: "task" }), true), "rebuild");
  assert.equal(rebuildOutlook(slotRow({ activeLeaseId: "x", activeOwnerKind: "manual", activeOwnerKey: "m" })), "operator");
  assert.equal(rebuildOutlook(slotRow({ activeLeaseId: "x", activeOwnerKind: "check", activeOwnerKey: "c" })), "rebuild");
  assert.equal(neverProvisioned(slotRow({ lastReleasedLeaseId: null })), true);
  assert.equal(neverProvisioned(slotRow({})), false);
  assert.equal(neverProvisioned(slotRow({ lastReleasedLeaseId: null, activeLeaseId: "x", activeOwnerKind: "check" })), false);
});

test("a replacement whose setup fails stays one request owed: its slot is removed each pass, never rebuilt again", async (t) => {
  on(t);
  const repo = repository("self-heal-setup-fails-");
  const failSetup = { value: false };
  const setupRuns = { count: 0 };
  const { manager, clock } = harness(2, {
    resolvePolicy: () => ({ enabled: true, maxSlots: 2, setupArgv: ["fixture-setup"] }),
    runSetup: async () => {
      setupRuns.count += 1;
      return failSetup.value
        ? { ok: false, reason: "fixture setup exited 1", outcomeUnknown: false }
        : { ok: true, reason: null, outcomeUnknown: false };
    },
  });
  const slot = await quarantinedSlot(manager, repo, "state", clock.now);
  failSetup.value = true;

  await manager.rebuildQuarantined();
  await manager.settleReplacements();
  assert.equal(manager.store.slot(slot.id), null, "the slot is rebuilt");
  const failed = () => manager.store.slots(slot.poolId).filter((row) => row.state === "quarantined");
  assert.equal(failed().length, 1, "its replacement's setup failed");
  assert.equal(neverProvisioned(failed()[0]!), true);
  assert.equal(manager.store.pool(slot.poolId)?.replacementsOwed, 1);

  // Maintenance passes while the setup keeps failing: one try per pass, and the debt never grows.
  for (let pass = 0; pass < 3; pass += 1) {
    const runs = setupRuns.count;
    await manager.rebuildQuarantined();
    await manager.settleReplacements();
    assert.deepEqual(failed(), [], "the failed replacement's slot is removed");
    assert.equal(setupRuns.count, runs, "and removing it starts no new replacement");
    manager.retryOwedReplacements();
    await manager.settleReplacements();
    assert.equal(setupRuns.count, runs + 1, "the retry is the pass's one setup run");
    assert.equal(manager.store.pool(slot.poolId)?.replacementsOwed, 1, "still the one request");
    assert.deepEqual(manager.store.pool(slot.poolId)?.recentRebuilds.map(({ ordinal }) => ordinal), [slot.ordinal],
      "and only the real rebuild is recorded, so no pool notice is raised for it");
  }

  failSetup.value = false;
  await manager.rebuildQuarantined();
  manager.retryOwedReplacements();
  await manager.settleReplacements();
  assert.deepEqual(manager.store.slots(slot.poolId).map(({ state }) => state), ["available"]);
  assert.equal(manager.store.pool(slot.poolId)?.replacementsOwed, 0);
});

test("a slot with another volume mounted in it is never rebuilt, nor any slot while the mount table is unreadable", async (t) => {
  on(t);
  const repo = repository("self-heal-mounted-");
  const mounts = { value: [] as string[], unreadable: false };
  const { manager, clock } = harness(1, { mountPoints: async () => {
    if (mounts.unreadable) throw new Error("mount exited 1");
    return mounts.value;
  } });
  const slot = await quarantinedSlot(manager, repo, "state", clock.now);
  mounts.value = ["/", join(slot.path, "cache", "volume")];

  await manager.rebuildQuarantined();
  assert.equal(manager.store.slot(slot.id)?.state, "quarantined", "the slot stays");
  assert.ok(existsSync(slot.path));
  assert.equal(manager.store.pool(slot.poolId)?.replacementsOwed, 0, "nothing is owed for a removal that never started");
  const refused = await manager.rebuildSlot(slot.id, "fixture");
  assert.equal(refused.outcome, "refused");
  assert.match(refused.outcome === "refused" ? refused.reason : "", /another volume is mounted at cache\/volume in the slot/);

  mounts.value = [slot.path];
  const atRoot = await manager.rebuildSlot(slot.id, "fixture");
  assert.match(atRoot.outcome === "refused" ? atRoot.reason : "", /mounted at \. in the slot/);

  mounts.unreadable = true;
  const unreadable = await manager.rebuildSlot(slot.id, "fixture");
  assert.match(unreadable.outcome === "refused" ? unreadable.reason : "", /mount table could not be read.*mount exited 1/);

  mounts.unreadable = false;
  mounts.value = ["/", `${slot.path}-sibling`];
  // A removed slot takes its env-copy record with it, whether or not a return ever ran.
  db.prepare("UPDATE worktree_slots SET lease_env_copies = ? WHERE id = ?").run('[".env.local"]', slot.id);
  assert.deepEqual(manager.store.slot(slot.id)?.leaseEnvCopies, [".env.local"]);
  assert.equal((await manager.rebuildSlot(slot.id, "fixture")).outcome, "removed", "a sibling path is not inside the slot");
  assert.equal(manager.store.slot(slot.id), null);
  await manager.settleReplacements();
});

test("a mount made while a rebuild waits for its slot lock still refuses the removal", async (t) => {
  on(t);
  const repo = repository("self-heal-mounted-late-");
  const mounts = { value: ["/"], appearAt: null as string | null };
  // The mount appears during the removal's Git preflight, after the rebuild was chosen.
  const git = new NativeWorktreeGit(async (bin, args, options) => {
    if (mounts.appearAt && args.includes("worktree") && args.includes("list")) mounts.value = ["/", mounts.appearAt];
    return runCommand(bin, args, options);
  });
  const { manager, clock } = harness(1, { git, mountPoints: async () => mounts.value });
  const lateSlot = await quarantinedSlot(manager, repo, "state", clock.now);
  mounts.appearAt = join(lateSlot.path, "volume");
  const refused = await manager.rebuildSlot(lateSlot.id, "fixture");
  assert.equal(refused.outcome, "refused", JSON.stringify(refused));
  assert.match(refused.outcome === "refused" ? refused.reason : "", /mounted at volume in the slot/);
  assert.ok(existsSync(lateSlot.path));
  assert.equal(manager.store.pool(lateSlot.poolId)?.replacementsOwed, 0);
});

for (const category of ["state", "transition", null] as const) {
  test(`a ${category ?? "legacy uncategorized"} quarantine is rebuilt with the flag on and replaced at the next ordinal`, async (t) => {
    on(t);
    const repo = repository(`self-heal-${category}-`);
    const { manager, clock } = harness(1);
    const slot = await quarantinedSlot(manager, repo, category, clock.now);
    writeFileSync(join(slot.path, "README.md"), "dirty tracked work the rebuild discards\n");

    await manager.rebuildQuarantined();

    assert.equal(manager.store.slot(slot.id), null, "the slot row is gone");
    assert.equal(existsSync(slot.path), false, "and so are its files");
    assert.equal(gitIn(repo.clone, "worktree", "list", "--porcelain").includes(slot.path), false, "and its registration");
    const pool = manager.store.pool(slot.poolId)!;
    assert.deepEqual(pool.recentRebuilds.map(({ ordinal }) => ordinal), [slot.ordinal]);
    assert.match(pool.recentRebuilds[0]!.finding, /fixture|quarantine/);

    await manager.settleReplacements();
    const [replacement, ...others] = manager.store.slots(slot.poolId);
    assert.deepEqual(others, []);
    assert.equal(replacement?.state, "available");
    assert.equal(replacement?.ordinal, slot.ordinal + 1, "ordinals are never reused");
    assert.equal(replacement?.activeLeaseId, null);
    assert.equal(replacement?.lastReleasedOwnerKind, "warm");
    assert.ok(existsSync(replacement!.path));
  });
}

test("several rebuilds in one pool each get a replacement, even while one is being provisioned", async (t) => {
  on(t);
  const repo = repository("self-heal-several-");
  const { manager, clock } = harness(4);
  const first = await quarantinedSlot(manager, repo, "state", clock.now);
  const second = await quarantinedSlot(manager, repo, "transition", clock.now);
  assert.notEqual(first.id, second.id);

  await manager.rebuildQuarantined();
  await manager.settleReplacements();
  const rebuilt = manager.store.slots(first.poolId);
  assert.deepEqual(rebuilt.map(({ state }) => state), ["available", "available"]);
  assert.deepEqual(rebuilt.map(({ ordinal }) => ordinal), [3, 4]);
  assert.equal(manager.store.pool(first.poolId)?.replacementsOwed, 0, "both paid");

  // Two owed while a run starts and another start is asked for: one run makes both.
  db.prepare("UPDATE worktree_pools SET replacements_owed = 2 WHERE id = ?").run(first.poolId);
  manager.retryOwedReplacements();
  manager.retryOwedReplacements();
  await manager.settleReplacements();
  assert.deepEqual(manager.store.slots(first.poolId).map(({ ordinal }) => ordinal), [3, 4, 5, 6]);
  // Never past the pool's maximum: a request owed to a full pool makes nothing, and is paid.
  db.prepare("UPDATE worktree_pools SET replacements_owed = 1 WHERE id = ?").run(first.poolId);
  manager.retryOwedReplacements();
  await manager.settleReplacements();
  assert.equal(manager.store.slots(first.poolId).length, 4);
  assert.equal(manager.store.pool(first.poolId)?.replacementsOwed, 0);
});

test("a replacement that fails stays owed and is made on the next try", async (t) => {
  on(t);
  const repo = repository("self-heal-retry-");
  // A transient failure creating the replacement's worktree, such as a full disk.
  const failAdd = { value: false };
  const { manager, clock } = harness(2, { git: new NativeWorktreeGit(async (bin, args, options) =>
    failAdd.value && args.includes("worktree") && args.includes("add")
      ? { ...stubRun({ code: 1, stdout: "", stderr: "fatal: could not create work tree dir: No space left on device" }), outcomeUnknown: false, timedOut: false }
      : runCommand(bin, args, options)) });
  const slot = await quarantinedSlot(manager, repo, "state", clock.now);
  failAdd.value = true;

  await manager.rebuildQuarantined();
  await manager.settleReplacements();
  assert.equal(manager.store.slot(slot.id), null, "the slot is rebuilt");
  // A failed creation leaves only a quarantined row, which uses none of the pool's capacity.
  const usable = () => manager.store.slots(slot.poolId).filter((row) => row.state !== "quarantined");
  assert.deepEqual(usable(), [], "its replacement failed");

  manager.retryOwedReplacements();
  await manager.settleReplacements();
  assert.deepEqual(usable(), [], "still owed while the failure lasts");
  assert.equal(manager.store.pool(slot.poolId)?.replacementsOwed, 1);

  // A restart: the debt is on the pool row, so a new manager over the same database pays it.
  await manager.stop();
  failAdd.value = false;
  const restarted = harness(2).manager;
  restarted.retryOwedReplacements();
  await restarted.settleReplacements();
  const [replacement, ...others] = usable();
  assert.deepEqual(others, []);
  assert.equal(replacement?.state, "available", "made once the failure clears, after the restart");
  assert.equal(restarted.store.pool(slot.poolId)?.replacementsOwed, 0);
  // Paid: another try makes nothing more.
  restarted.retryOwedReplacements();
  await restarted.settleReplacements();
  assert.equal(usable().length, 1);
  await restarted.stop();
});

test("a replacement whose repository cannot be identified stays owed", async (t) => {
  on(t);
  const repo = repository("self-heal-identity-");
  const { manager, clock } = harness(2);
  const slot = await quarantinedSlot(manager, repo, "state", clock.now);
  const moved = `${repo.clone}-moved`;
  await manager.rebuildQuarantined();
  // The replacement may already be running; let it finish, then take the checkout away.
  await manager.settleReplacements();
  for (const row of manager.store.slots(slot.poolId)) {
    const removed = await manager.removeSlot({ slotId: row.id, expectedVersion: row.version, allowDirty: false, allowUnmerged: false });
    assert.equal(removed.outcome, "removed", JSON.stringify(removed));
  }
  db.prepare("UPDATE worktree_pools SET replacements_owed = 1 WHERE id = ?").run(slot.poolId);
  renameSync(repo.clone, moved);
  t.after(() => { if (existsSync(moved)) renameSync(moved, repo.clone); });

  manager.retryOwedReplacements();
  await manager.settleReplacements();
  assert.equal(manager.store.pool(slot.poolId)?.replacementsOwed, 1, "not paid without a replacement");
  assert.deepEqual(manager.store.slots(slot.poolId), []);

  renameSync(moved, repo.clone);
  manager.retryOwedReplacements();
  await manager.settleReplacements();
  assert.equal(manager.store.pool(slot.poolId)?.replacementsOwed, 0);
  assert.equal(manager.store.slots(slot.poolId)[0]?.state, "available");
});

test("a rebuild owes its replacement before it removes the slot, and a refusal pays it back", async (t) => {
  on(t);
  const repo = repository("self-heal-owe-first-");
  // Occupancy is read during the removal, after the debt and before the record: the point a
  // crash would interrupt. Whatever is owed then is what a restarted daemon would find.
  const owedDuringRemoval: number[] = [];
  let occupied = false;
  const { manager, clock } = harness(2, {
    occupancy: async (paths) => {
      const pool = manager.store.pools()[0];
      owedDuringRemoval.push(pool?.replacementsOwed ?? -1);
      return new Map(paths.map((path): [string, WorktreeOccupancy] => [path, occupied
        ? { status: "known", occupants: [{ pid: 4242, ppid: 1, startRaw: "", startMs: 0, command: "fixture-editor", cwd: path, knownOwner: null }] }
        : { status: "known", occupants: [] }]));
    },
  });
  const slot = await quarantinedSlot(manager, repo, "state", clock.now);
  owedDuringRemoval.length = 0;
  occupied = true;

  const refused = await manager.rebuildSlot(slot.id, "fixture", slot.version);
  assert.equal(refused.outcome, "refused", JSON.stringify(refused));
  assert.ok(owedDuringRemoval.includes(1), "owed while the removal ran");
  assert.equal(manager.store.pool(slot.poolId)?.replacementsOwed, 0, "a refused removal pays it back");

  occupied = false;
  owedDuringRemoval.length = 0;
  const current = manager.store.slot(slot.id)!;
  assert.equal((await manager.rebuildSlot(slot.id, "fixture", current.version)).outcome, "removed");
  assert.ok(owedDuringRemoval.includes(1), "owed before the slot was removed");
  await manager.settleReplacements();
  assert.equal(manager.store.pool(slot.poolId)?.replacementsOwed, 0, "paid once its replacement is made");
  assert.equal(manager.store.slots(slot.poolId).filter((row) => row.state === "available").length, 1);
});

test("a replacement run that finds nothing owed ends, and a later debt is still paid", async (t) => {
  on(t);
  const repo = repository("self-heal-nothing-owed-");
  const { manager, clock } = harness(2);
  const slot = await quarantinedSlot(manager, repo, "state", clock.now);
  assert.equal(manager.store.pool(slot.poolId)?.replacementsOwed, 0);
  // As when another run already paid this rebuild's debt: the first read finds nothing owed.
  (manager as unknown as { provisionReplacement(poolId: string): void }).provisionReplacement(slot.poolId);
  const settled = await Promise.race([
    manager.settleReplacements().then(() => "settled"),
    new Promise((resolve) => { setTimeout(() => resolve("hung"), 5_000).unref(); }),
  ]);
  assert.equal(settled, "settled", "no finished run is left registered");

  db.prepare("UPDATE worktree_pools SET replacements_owed = 1 WHERE id = ?").run(slot.poolId);
  manager.retryOwedReplacements();
  await manager.settleReplacements();
  assert.equal(manager.store.pool(slot.poolId)?.replacementsOwed, 0, "the later debt is paid");
  assert.equal(manager.store.slots(slot.poolId).filter((row) => row.state === "available").length, 1);
});

test("with the flag off, maintenance leaves every quarantine alone", async (t) => {
  on(t, false);
  const repo = repository("self-heal-off-");
  const { manager, clock } = harness(1);
  const slot = await quarantinedSlot(manager, repo, "state", clock.now);
  await manager.rebuildQuarantined();
  await manager.reconcile();
  assert.equal(manager.store.slot(slot.id)?.state, "quarantined");
  assert.ok(existsSync(slot.path));
  assert.deepEqual(manager.store.pool(slot.poolId)?.recentRebuilds, []);
  assert.match(manager.store.pool(slot.poolId)?.reconciliationError ?? "", /needs operator action/);
});

test("reconcile no longer asks a person about a quarantine the rebuild owns", async (t) => {
  on(t);
  const repo = repository("self-heal-reconcile-");
  const { manager, clock } = harness(1);
  const slot = await quarantinedSlot(manager, repo, "state", clock.now);
  await manager.reconcile();
  assert.equal(manager.store.pool(slot.poolId)?.reconciliationError, null);
});

test("an occupied slot waits for its process to leave, then is rebuilt", async (t) => {
  on(t);
  const repo = repository("self-heal-occupied-");
  const { manager, clock, occupied } = harness(1);
  const slot = await quarantinedSlot(manager, repo, "state", clock.now);
  occupied.add(slot.path);
  await manager.rebuildQuarantined();
  assert.equal(manager.store.slot(slot.id)?.state, "quarantined", "never removed beside a process");
  assert.ok(existsSync(slot.path));
  assert.deepEqual(manager.store.pool(slot.poolId)?.recentRebuilds, []);

  occupied.delete(slot.path);
  await manager.rebuildQuarantined();
  assert.equal(manager.store.slot(slot.id), null);
  await manager.settleReplacements();
});

test("an observation quarantine recovers on its own first, and is rebuilt only after 30 minutes", async (t) => {
  on(t);
  const repo = repository("self-heal-observation-");
  const { manager, clock } = harness(2);

  // Recoverable: reconcile re-proves it and returns it to the pool. Nothing is rebuilt.
  const transient = await quarantinedSlot(manager, repo, "observation", clock.now);
  await manager.reconcile();
  await manager.rebuildQuarantined();
  assert.equal(manager.store.slot(transient.id)?.state, "available");

  // Not recoverable: a dirty tracked file fails the recovery proof on every pass.
  const lease = acquired(await manager.acquire({ repositoryPath: repo.clone, baseSha: repo.sha,
    owner: { kind: "check", key: "dirty" } }));
  writeFileSync(join(lease.path, "README.md"), "dirty\n");
  const leased = manager.store.slot(lease.slotId)!;
  assert.ok(manager.store.quarantine(leased.id, "observation", "slot Git state is unknown", null, clock.now, leased.version));
  db.prepare(`UPDATE worktree_slots SET active_lease_id = NULL, active_owner_kind = NULL, active_owner_key = NULL,
    last_released_lease_id = ?, last_released_owner_kind = 'check', last_released_owner_key = 'dirty' WHERE id = ?`)
    .run(lease.leaseId, leased.id);
  clock.now += OBSERVATION_REBUILD_AFTER_MS - 1;
  await manager.reconcile();
  await manager.rebuildQuarantined();
  assert.equal(manager.store.slot(leased.id)?.state, "quarantined", "still inside its recovery window");

  clock.now += 1;
  await manager.reconcile();
  await manager.rebuildQuarantined();
  assert.equal(manager.store.slot(leased.id), null, "rebuilt once the window passed");
  await manager.settleReplacements();
});

test("capacity excludes quarantined slots with the flag on, and counts them with it off", async (t) => {
  const setFlag = overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, false);
  const repo = repository("self-heal-capacity-");
  const { manager, clock } = harness(1);
  const slot = await quarantinedSlot(manager, repo, "state", clock.now);
  const request = { repositoryPath: repo.clone, baseSha: repo.sha };

  assert.deepEqual(await manager.acquire({ ...request, owner: { kind: "manual", key: "off" } }),
    { outcome: "notAcquired", reason: "native pool capacity 1 is exhausted" });
  const status = await manager.status();
  assert.equal(maintenanceCandidates(status, false).some((candidate) => candidate.rightSize), false);

  setFlag(true);
  const lease = acquired(await manager.acquire({ ...request, owner: { kind: "manual", key: "on" } }));
  assert.notEqual(lease.slotId, slot.id);
  assert.equal(manager.store.slot(slot.id)?.state, "quarantined");
  // One counted slot in a pool of one: nothing is over capacity.
  const counted = await manager.status();
  assert.equal(maintenanceCandidates(counted, true).some((candidate) => candidate.rightSize), false);
  assert.equal(maintenanceCandidates(counted, false).some((candidate) => candidate.rightSize), true);
});

test("by default a new lease proceeds beside a quarantine and uses the replacement's capacity", async () => {
  const repo = repository("self-heal-full-");
  const { manager, clock } = harness(1);
  const slot = await quarantinedSlot(manager, repo, "state", clock.now);
  const kept = acquired(await manager.acquire({ repositoryPath: repo.clone, baseSha: repo.sha,
    owner: { kind: "manual", key: "keeps-the-capacity" } }));
  await manager.rebuildQuarantined();
  await manager.settleReplacements();
  assert.equal(manager.store.slot(slot.id), null);
  assert.deepEqual(manager.store.slots(slot.poolId).map(({ id }) => id), [kept.slotId]);
});

test("a stale check lease on a quarantined slot is cleared by the rebuild; a referenced one is not", async (t) => {
  on(t);
  const repo = repository("self-heal-stale-");
  const referenced = new Set<string>();
  const { manager } = harness(1, { ownerReferenced: async (reference) => referenced.has(reference.leaseId) });
  const lease = acquired(await manager.acquire({ repositoryPath: repo.clone, baseSha: repo.sha,
    owner: { kind: "check", key: "attempt" } }));
  manager.settleDomainLease(lease.leaseId);
  assert.ok(manager.store.quarantine(lease.slotId, "transition", "return reset failed", null, 0, lease.slotVersion));
  referenced.add(lease.leaseId);
  await manager.rebuildQuarantined();
  assert.equal(manager.store.slot(lease.slotId)?.state, "quarantined", "its check still holds the lease");

  referenced.delete(lease.leaseId);
  await manager.rebuildQuarantined();
  assert.equal(manager.store.slot(lease.slotId), null);
  await manager.settleReplacements();
});

test("three rebuilds in a day raise the pool notice; older ones age out", async (t) => {
  on(t);
  const repo = repository("self-heal-notice-");
  const { manager, clock } = harness(1);
  const start = clock.now;
  let poolId = "";
  for (let round = 0; round < 3; round++) {
    const slot = await quarantinedSlot(manager, repo, "state", clock.now);
    poolId = slot.poolId;
    assert.equal(poolRebuildNotice(manager.store.pool(poolId)!, clock.now), null, `no notice before rebuild ${round + 1}`);
    await manager.rebuildQuarantined();
    await manager.settleReplacements();
    // The replacement is the pool's only slot; the next round quarantines a fresh lease of it.
    clock.now += 60_000;
  }
  assert.deepEqual(poolRebuildNotice(manager.store.pool(poolId)!, clock.now), { count: 3, since: start });
  assert.equal(poolRebuildNotice(manager.store.pool(poolId)!, start + REBUILD_HISTORY_MS + 1), null);
});

test("the pool remembers rebuilds only for the notice window", () => {
  db.prepare(`INSERT INTO worktree_pools (id, git_common_dir, main_checkout_root, pool_path, created_at, updated_at)
    VALUES ('notice-pool', '/x/.git', '/x', '/pools/x', 0, 0)`).run();
  const { manager } = harness(1);
  manager.store.recordRebuild("notice-pool", { at: 1_000, ordinal: 1, finding: "old" });
  manager.store.recordRebuild("notice-pool", { at: 1_000 + REBUILD_HISTORY_MS, ordinal: 2, finding: "new" });
  assert.deepEqual(manager.store.pool("notice-pool")?.recentRebuilds.map(({ finding }) => finding), ["new"]);
  db.prepare("UPDATE worktree_pools SET recent_rebuilds = 'not json' WHERE id = 'notice-pool'").run();
  assert.deepEqual(manager.store.pool("notice-pool")?.recentRebuilds, []);
});

test("an archive hold is recorded only on a quarantined slot and cleared by recovery", async () => {
  const repo = repository("self-heal-held-");
  const { manager, clock } = harness(1);
  const slot = await quarantinedSlot(manager, repo, "observation", clock.now);
  assert.equal(manager.store.markArchiveHeld(slot.id, slot.version - 1, "stale"), false);
  assert.equal(manager.store.markArchiveHeld(slot.id, slot.version, "the archive store is offline"), true);
  assert.equal(manager.store.slot(slot.id)?.heldReason, "the archive store is offline");
  manager.store.clearArchiveHeld(slot.id);
  assert.equal(manager.store.slot(slot.id)?.heldReason, null);
  assert.equal(manager.store.markArchiveHeld(slot.id, slot.version, "again"), true);
  assert.ok(manager.store.recoverQuarantined(slot.id, slot.version, slot.currentHeadSha!, clock.now));
  assert.equal(manager.store.slot(slot.id)?.heldReason, null);
});
