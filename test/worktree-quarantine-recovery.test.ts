import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import { claimTaskWorktreeCleanup, getTaskWorktreeRetention, openDb, recordTaskWorktreeObservation, taskOwesWorktreeReturn } from "../src/server/db.ts";
import {
  WorktreeManager,
  type NativeWorktreeLease,
  type WorktreeManagerDeps,
} from "../src/server/worktrees/manager.ts";
import { NativeWorktreeGit } from "../src/server/worktrees/git.ts";
import {
  WORKTREE_POOL_MARKER,
  ensureWorktreePoolMarker,
  observeWorktreePoolMarker,
} from "../src/server/worktrees/marker.ts";
import { quarantineAutoRecoverable, quarantineRecoverable } from "../src/server/worktrees/store.ts";
import { WorktreeOperationsService } from "../src/server/worktrees/operations.ts";
import { LegacyTreehouseService } from "../src/server/worktrees/legacy-treehouse.ts";
import { CheckLeaseManager } from "../src/server/workflows/check-lease.ts";
import type { WorktreeOccupancy } from "../src/server/worktrees/occupancy.ts";
import { taskResourceGeneration } from "../src/server/task-resource-generation.ts";
import { prepareRun, run } from "../src/server/util/exec.ts";
import { LEASE_OWNED_SLOT_STATE_FLAG_ID, POOLED_SWEEP_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { deferred } from "./helpers/deferred.ts";
import { overrideFeatureFlag } from "./helpers/feature-flag-override.ts";
import { applyFeatureFlagIntent } from "../src/server/feature-flags/index.ts";
import { gitIn, mkOriginAndClone } from "./helpers/git-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// The field failure from 2026-11-12: under load the machine-wide process listing is killed
// before it answers, so one occupancy read in a run of healthy ones comes back unknown. Each
// such read used to strand a native slot in quarantine for good, until the pool was full of
// quarantined slots and every dispatch fell back to a disposable Git worktree.

const db = openDb();

// Most of this file is the quarantine contract operators get with `lease-owned-slot-state` off:
// a quarantine waits for Recover or Destroy. The flag is default-on, so that is an explicit off
// here; the tests of lease-owned self-healing switch it on themselves.
beforeEach(() => {
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id: LEASE_OWNED_SLOT_STATE_FLAG_ID, enabled: false }).ok, true);
});

afterEach(() => {
  db.exec("DELETE FROM worktree_slots; DELETE FROM worktree_pools; DELETE FROM app_config WHERE key = 'worktrees';");
});

const KILLED = "cwd/process listing was killed before it answered";

function acquired(result: Awaited<ReturnType<WorktreeManager["acquire"]>>): NativeWorktreeLease {
  assert.equal(result.outcome, "acquired", JSON.stringify(result));
  return (result as { outcome: "acquired"; lease: NativeWorktreeLease }).lease;
}

/**
 * A manager whose occupancy observer answers each call from `script` in order, then reads
 * every path as known and empty. `"timeout"` is the killed listing: unknown for every path.
 */
function harness(maxSlots: number, extra: Partial<WorktreeManagerDeps> = {}) {
  const script: Array<"ok" | "timeout"> = [];
  let calls = 0;
  const deps: Partial<WorktreeManagerDeps> = {
    ownerReferenced: async () => false,
    pause: async () => {},
    resolvePolicy: () => ({ enabled: true, maxSlots, setupArgv: null }),
    occupancy: async (paths) => {
      calls++;
      const step = script.shift() ?? "ok";
      return new Map(paths.map((path): [string, WorktreeOccupancy] => [
        path,
        step === "timeout" ? { status: "unknown", reason: KILLED } : { status: "known", occupants: [] },
      ]));
    },
    ...extra,
  };
  return { manager: new WorktreeManager(db, deps), script, calls: () => calls };
}

function repo(prefix: string): { origin: string; clone: string; sha: string } {
  const { origin, clone } = mkOriginAndClone(prefix);
  return { origin, clone, sha: gitIn(clone, "rev-parse", "HEAD") };
}

test("an occupancy read killed after screening never strands the slot it reserved", async () => {
  const repository = repo("mission-quarantine-repro-");
  const { manager, script } = harness(2);
  // Two slots, both returned: the pool is full, and both are idle.
  const first = acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "task", key: "first" } }));
  const second = acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "task", key: "second" } }));
  for (const lease of [first, second]) assert.equal((await manager.release(lease)).outcome, "released");

  // Two dispatches, each meeting the timeout on the recheck it takes after reserving a slot.
  for (const key of ["unlucky-1", "unlucky-2"]) {
    script.push("ok", "timeout");
    const deferred = await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
      owner: { kind: "task", key } });
    assert.equal(deferred.outcome, "outcomeUnknown", "an unanswered recheck grants nothing");
  }
  for (const lease of [first, second]) {
    const slot = manager.store.slot(lease.slotId)!;
    assert.equal(slot.state, "available", "an unknown recheck is not evidence against the slot");
    assert.equal(slot.activeLeaseId, null, "the ungranted reservation does not linger");
    assert.equal(slot.quarantineReason, null);
    assert.equal(slot.quarantinedAt, null);
  }

  // Several reconciles change nothing, and the next dispatch gets a native slot, not a fallback.
  for (let pass = 0; pass < 3; pass++) await manager.reconcile();
  const next = acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "task", key: "next" } }));
  assert.ok([first.slotId, second.slotId].includes(next.slotId));
});

test("a transient quarantine is re-proven by reconcile and the pool regains its capacity", async () => {
  const repository = repo("mission-quarantine-recover-");
  const { manager } = harness(1);
  const lease = acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "task", key: "only" } }));
  assert.equal((await manager.release(lease)).outcome, "released");
  const released = manager.store.slot(lease.slotId)!;
  const quarantined = manager.store.quarantine(lease.slotId, "observation", "slot process occupancy is unknown", KILLED,
    1_000, released.version)!;
  assert.equal(quarantined.quarantineCategory, "observation");
  assert.equal(quarantined.quarantinedAt, 1_000);

  const exhausted = await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "task", key: "blocked" } });
  assert.deepEqual(exhausted, { outcome: "notAcquired", reason: "native pool capacity 1 is exhausted" });

  await manager.reconcile();
  const recovered = manager.store.slot(lease.slotId)!;
  assert.equal(recovered.state, "available");
  assert.equal(recovered.version, quarantined.version + 1, "recovery is one compare-and-swap");
  assert.equal(recovered.quarantineReason, null);
  assert.equal(recovered.quarantineCategory, null);
  assert.equal(recovered.quarantinedAt, null);
  assert.equal(recovered.lastReleasedLeaseId, lease.leaseId, "release history survives recovery");
  assert.equal(manager.store.pool(lease.poolId)?.reconciliationError, null);
  acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "task", key: "after" } }));
});

// ---- store ---------------------------------------------------------------------------------

test("reconcile reopens idle legacy Go quarantines only after current safety checks pass", async () => {
  const repository = repo("mission-legacy-go-recovery-");
  writeFileSync(join(repository.clone, ".git", "info", "exclude"), "scratch.go\n");
  let occupied = false;
  const { manager } = harness(1, {
    occupancy: async (paths) => new Map(paths.map((path) => [path, occupied
      ? { status: "known", occupants: [{ pid: 42, ppid: 1, cwd: path, command: "shell", startMs: 1, startRaw: "1", knownOwner: null }] }
      : { status: "known", occupants: [] }])),
  });
  const input = { repositoryPath: repository.clone, baseSha: repository.sha, owner: { kind: "manual" as const, key: "first" } };
  const lease = acquired(await manager.acquire(input));
  assert.equal((await manager.release(lease)).outcome, "released");
  const slot = manager.store.slot(lease.slotId)!;
  const reason = `Pool contamination in ${slot.path}: 1 ignored Go source file(s): "scratch.go". Check command did not run. Inspection left files preserved in place. Slot quarantined. Inspect and preserve the artifacts before recovering or destroying the slot.`;
  const quarantined = manager.store.quarantine(slot.id, "state", reason, null, 1, slot.version)!;
  assert.equal(manager.store.recoverQuarantined(slot.id, quarantined.version, repository.sha, 2), null);
  assert.equal(manager.store.recoverQuarantined(slot.id, quarantined.version - 1, repository.sha, 2, true), null);
  const goFile = join(slot.path, "scratch.go");
  writeFileSync(goFile, "local ignored Go source");
  const local = join(slot.path, "local-work");
  writeFileSync(local, "do not discard");
  await manager.reconcile();
  assert.equal(manager.store.slot(slot.id)?.state, "quarantined");
  assert.equal(readFileSync(local, "utf8"), "do not discard");
  rmSync(local);
  occupied = true;
  await manager.reconcile();
  assert.equal(manager.store.slot(slot.id)?.state, "quarantined");
  occupied = false;
  await manager.reconcile();
  assert.equal(manager.store.slot(slot.id)?.state, "available");
  assert.equal(readFileSync(goFile, "utf8"), "local ignored Go source");
  assert.equal(acquired(await manager.acquire(input)).slotId, slot.id);
  assert.equal(manager.store.slots(lease.poolId).length, 1, "recovery restores capacity within the limit");
});

/** A released slot in a real pool, so the store's compare-and-swaps meet real rows. */
async function releasedSlot(prefix: string) {
  const repository = repo(prefix);
  const { manager } = harness(4);
  const lease = acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "task", key: prefix } }));
  assert.equal((await manager.release(lease)).outcome, "released");
  return { manager, lease, repository, slot: manager.store.slot(lease.slotId)! };
}

for (const recovery of ["store", "reconcile"] as const) {
  test(`legacy Go recovery accepts a matching null-category quarantine through ${recovery}`, async () => {
    const { manager, slot, repository } = await releasedSlot("mission-quarantine-null-go-");
    const reason = `Pool contamination in ${slot.path}: 1 ignored Go source file(s): "scratch.go"`;
    const quarantined = manager.store.quarantine(slot.id, "state", reason, null, 1, slot.version)!;
    db.prepare("UPDATE worktree_slots SET quarantine_category = NULL WHERE id = ?").run(slot.id);
    assert.equal(manager.store.slot(slot.id)?.quarantineCategory, null);

    if (recovery === "store") {
      assert.equal(manager.store.recoverQuarantined(slot.id, quarantined.version, repository.sha, 2), null);
      assert.ok(manager.store.recoverQuarantined(slot.id, quarantined.version, repository.sha, 2, true));
    } else {
      await manager.reconcile();
    }
    assert.equal(manager.store.slot(slot.id)?.state, "available");
  });
}

test("legacy Go recovery holds a null-category quarantine with an unrelated reason", async () => {
  const { manager, slot, repository } = await releasedSlot("mission-quarantine-null-unrelated-");
  const quarantined = manager.store.quarantine(slot.id, "state", "available slot had dirty work", null, 1, slot.version)!;
  db.prepare("UPDATE worktree_slots SET quarantine_category = NULL WHERE id = ?").run(slot.id);
  assert.equal(manager.store.recoverQuarantined(slot.id, quarantined.version, repository.sha, 2, true), null);
  await manager.reconcile();
  assert.deepEqual(manager.store.slot(slot.id), { ...quarantined, quarantineCategory: null });
});

for (const [name, reasonFor] of [
  ["an unrelated state reason", () => "available slot has dirty or untracked work"],
  ["a Go finding from a different path", (path: string) => `Pool contamination in ${path}-other: 1 ignored Go source file(s): "scratch.go"`],
  ["a Go diagnostic with no findings", (path: string) => `Pool contamination in ${path}: 0 ignored Go source file(s): "scratch.go"`],
] as const) {
  test(`legacy Go recovery refuses ${name} in the store and during reconciliation`, async () => {
    const { manager, slot, repository } = await releasedSlot("mission-quarantine-unrelated-state-");
    const quarantined = manager.store.quarantine(slot.id, "state", reasonFor(slot.path), null, 1, slot.version)!;
    assert.equal(manager.store.recoverQuarantined(slot.id, quarantined.version, repository.sha, 2, true), null);
    await manager.reconcile();
    assert.deepEqual(manager.store.slot(slot.id), quarantined);
  });
}

test("legacy Go recovery holds a matching quarantine while the ignored sweep flag is off", async (t) => {
  const setSweep = overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, false);
  const { manager, slot } = await releasedSlot("mission-quarantine-go-sweep-off-");
  const reason = `Pool contamination in ${slot.path}: 1 ignored Go source file(s): "scratch.go"`;
  const quarantined = manager.store.quarantine(slot.id, "state", reason, null, 1, slot.version)!;
  await manager.reconcile();
  assert.deepEqual(manager.store.slot(slot.id), quarantined);

  setSweep(true);
  await manager.reconcile();
  assert.equal(manager.store.slot(slot.id)?.state, "available", "the same slot passes with the sweep enabled");
});

test("store: only the transition into quarantine records its reason, category and time", async () => {
  const { manager, slot } = await releasedSlot("mission-quarantine-store-enter-");
  const store = manager.store;
  const entered = store.quarantine(slot.id, "state", "available slot has dirty or untracked work", null, 5_000, slot.version)!;
  assert.deepEqual([entered.state, entered.quarantineCategory, entered.quarantinedAt], ["quarantined", "state", 5_000]);

  // A second quarantine is refused, so a later observation cannot relabel it recoverable.
  assert.equal(store.quarantine(slot.id, "observation", "slot Git state is unknown", "timeout", 9_000), null);
  assert.equal(store.quarantine(slot.id, "observation", "slot Git state is unknown", "timeout", 9_000, entered.version), null);
  // Observation refreshes write HEAD and the diagnostic, never the quarantine record.
  store.updateObserved(slot.id, "f".repeat(40), "observed later", 12_000);
  const after = store.slot(slot.id)!;
  assert.equal(after.version, entered.version);
  assert.equal(after.quarantineReason, "available slot has dirty or untracked work");
  assert.equal(after.quarantineCategory, "state");
  assert.equal(after.quarantinedAt, 5_000);
  assert.equal(after.updatedAt, 12_000);
});

test("store: recovery is a compare-and-swap that only a recoverable, unleased, unmoved slot passes", async () => {
  const { manager, slot } = await releasedSlot("mission-quarantine-store-recover-");
  const store = manager.store;
  const head = slot.currentHeadSha!;
  const set = (column: string, value: string | number | null) =>
    db.prepare(`UPDATE worktree_slots SET ${column} = ? WHERE id = ?`).run(value, slot.id);
  const quarantined = store.quarantine(slot.id, "observation", "slot process occupancy is unknown", KILLED, 1, slot.version)!;

  for (const category of ["state", "transition", null, "a-category-from-a-newer-build"]) {
    set("quarantine_category", category);
    assert.equal(store.recoverQuarantined(slot.id, quarantined.version, head, 2), null, `category ${category} is not recoverable`);
  }
  set("quarantine_category", "observation");
  assert.equal(store.recoverQuarantined(slot.id, quarantined.version, "e".repeat(40), 2), null, "HEAD moved");
  assert.equal(store.recoverQuarantined(slot.id, quarantined.version - 1, head, 2), null, "stale version");
  set("active_lease_id", "lease-still-held");
  assert.equal(store.recoverQuarantined(slot.id, quarantined.version, head, 2), null, "active lease");
  set("active_lease_id", null);

  const recovered = store.recoverQuarantined(slot.id, quarantined.version, head, 3)!;
  assert.equal(recovered.state, "available");
  assert.equal(recovered.version, quarantined.version + 1);
  assert.deepEqual([recovered.quarantineReason, recovered.quarantineCategory, recovered.quarantinedAt, recovered.lastError],
    [null, null, null, null]);
  assert.equal(recovered.currentHeadSha, head);
  assert.equal(recovered.lastReleasedLeaseId, slot.lastReleasedLeaseId);
});

test("store: a return out of quarantine clears the quarantine record only when it completes", async () => {
  const repository = repo("mission-quarantine-store-return-");
  const { manager } = harness(2);
  const lease = acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "task", key: "held" } }));
  const store = manager.store;
  const quarantined = store.quarantine(lease.slotId, "observation", "slot Git state is unknown", "timeout", 7, lease.slotVersion)!;
  const returning = store.markReturning(lease.slotId, quarantined.version, repository.sha, 8)!;
  assert.deepEqual([returning.quarantineCategory, returning.quarantinedAt], ["observation", 7]);
  const released = store.completeRelease(lease.slotId, returning.version, repository.sha, 9)!;
  assert.deepEqual([released.state, released.quarantineReason, released.quarantineCategory, released.quarantinedAt],
    ["available", null, null, null]);
});

test("store: an ungranted reservation is undone only under its own lease, version and no claim", async () => {
  const { manager, slot } = await releasedSlot("mission-quarantine-store-cancel-");
  const store = manager.store;
  const reserved = store.reserveAvailable({ slotId: slot.id, version: slot.version, leaseId: "lease-r", ownerKind: "task",
    ownerKey: "r", requestedHeadSha: slot.currentHeadSha!, now: 10 })!;
  assert.equal(store.cancelReservation(slot.id, reserved.version, "another-lease", 11), null);
  assert.equal(store.cancelReservation(slot.id, reserved.version - 1, "lease-r", 11), null);
  assert.ok(store.beginClaim(slot.id, reserved.version, 11));
  assert.equal(store.cancelReservation(slot.id, reserved.version, "lease-r", 11), null, "a claim began");
  db.prepare("UPDATE worktree_slots SET deps_state = 'failed' WHERE id = ?").run(slot.id);

  const cancelled = store.cancelReservation(slot.id, reserved.version, "lease-r", 12)!;
  assert.equal(cancelled.state, "available");
  assert.equal(cancelled.version, reserved.version + 1);
  assert.deepEqual([cancelled.activeLeaseId, cancelled.activeOwnerKind, cancelled.activeOwnerKey, cancelled.leasedAt],
    [null, null, null, null]);
  assert.equal(cancelled.lastReleasedLeaseId, slot.lastReleasedLeaseId, "release history is kept");
  assert.equal(cancelled.currentHeadSha, slot.currentHeadSha);
  assert.equal(cancelled.quarantinedAt, null);
});

// ---- reconcile -----------------------------------------------------------------------------

for (const category of ["state", "transition", null] as const) {
  test(`reconcile keeps a ${category ?? "legacy uncategorized"} quarantine even when the slot looks idle`, async () => {
    const { manager, slot } = await releasedSlot(`mission-quarantine-keep-${category ?? "legacy"}-`);
    const quarantined = manager.store.quarantine(slot.id, "state", "available slot HEAD moved outside an allocator transition",
      null, 4_000, slot.version)!;
    db.prepare("UPDATE worktree_slots SET quarantine_category = ? WHERE id = ?").run(category, slot.id);
    for (let pass = 0; pass < 2; pass++) await manager.reconcile();
    const after = manager.store.slot(slot.id)!;
    assert.equal(after.state, "quarantined");
    assert.equal(after.version, quarantined.version);
    assert.equal(after.quarantineCategory, category);
    assert.equal(after.quarantinedAt, 4_000);
    assert.equal(after.quarantineReason, quarantined.quarantineReason);
    // A Reconcile that changed nothing says why, naming the category.
    assert.equal(manager.store.pool(slot.poolId)?.reconciliationError,
      `slot ${slot.ordinal}: ${category === null ? "an uncategorized legacy quarantine" : `a ${category} quarantine`} ` +
      "needs operator action; Reconcile does not recover it");
  });
}

for (const change of ["moved HEAD", "attached branch"] as const) {
  test(`reconcile keeps a transient quarantine whose slot now has a ${change}`, async () => {
    const { manager, slot, lease, repository } = await releasedSlot(`mission-quarantine-${change.replace(" ", "-")}-`);
    const quarantined = manager.store.quarantine(slot.id, "observation", "slot process occupancy is unknown", KILLED,
      4_000, slot.version)!;
    if (change === "moved HEAD") {
      // A commit that IS merged into the default, so only the moved-HEAD proof can refuse it.
      gitIn(repository.origin, "commit", "--allow-empty", "-qm", "landed");
      gitIn(repository.clone, "fetch", "-q", "origin");
      gitIn(lease.path, "checkout", "-q", "--detach", gitIn(repository.clone, "rev-parse", "origin/main"));
    } else {
      gitIn(lease.path, "checkout", "-q", "-b", "someone-elses-branch");
    }
    await manager.reconcile();
    const after = manager.store.slot(slot.id)!;
    assert.equal(after.state, "quarantined");
    assert.equal(after.version, quarantined.version);
    assert.equal(after.quarantinedAt, 4_000, "a failed recovery proof leaves the quarantine time alone");
    assert.match(manager.store.pool(slot.poolId)?.reconciliationError ?? "",
      change === "moved HEAD" ? /HEAD moved/ : /attached to a branch/);
  });
}

test("reconcile defers on unreadable Git registrations instead of quarantining the pool", async () => {
  const repository = repo("mission-quarantine-reconcile-list-");
  const git = new NativeWorktreeGit();
  const { manager } = harness(4, { git });
  const lease = acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "task", key: "listed" } }));
  assert.equal((await manager.release(lease)).outcome, "released");
  const before = manager.store.slot(lease.slotId)!;
  const list = git.list.bind(git);
  git.list = async () => ({ ok: false, reason: "git worktree list timed out after 15 s, and after 30 s on retry", outcomeUnknown: true });
  await manager.reconcile();
  const after = manager.store.slot(lease.slotId)!;
  assert.equal(after.state, "available");
  assert.equal(after.version, before.version);
  assert.match(manager.store.pool(lease.poolId)?.reconciliationError ?? "", /registrations are unknown/);
  git.list = list;
  await manager.reconcile();
  assert.equal(manager.store.pool(lease.poolId)?.reconciliationError, null);
});

// ---- acquire screening ---------------------------------------------------------------------

/** Two released idle slots in one pool, with a Git whose reads a test can intercept. */
async function twoIdleSlots(prefix: string, extra: Partial<WorktreeManagerDeps> = {}) {
  const repository = repo(prefix);
  const git = new NativeWorktreeGit();
  const { manager } = harness(2, { git, ...extra });
  const leases: NativeWorktreeLease[] = [];
  for (const key of ["a", "b"]) {
    leases.push(acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
      owner: { kind: "task", key } })));
  }
  for (const lease of leases) assert.equal((await manager.release(lease)).outcome, "released");
  return { manager, git, repository, first: leases[0]!, second: leases[1]! };
}

test("acquire: an unreadable registration list quarantines nothing and defers", async () => {
  const { manager, git, repository } = await twoIdleSlots("mission-quarantine-acquire-list-");
  const versions = manager.store.slots().map((slot) => [slot.state, slot.version]);
  git.list = async () => { throw new Error("git worktree list was killed"); };
  const result = await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "task", key: "deferred" } });
  assert.equal(result.outcome, "outcomeUnknown");
  assert.match((result as { reason: string }).reason, /Git registrations could not be read/);
  assert.deepEqual(manager.store.slots().map((slot) => [slot.state, slot.version]), versions);
});

test("acquire: one slot's failed Git read makes only that slot ineligible", async () => {
  const { manager, git, repository, first, second } = await twoIdleSlots("mission-quarantine-acquire-inspect-");
  const inspect = git.inspect.bind(git);
  git.inspect = async (path) => path === first.path
    ? { ok: false, reason: "git status timed out after 15 s, and after 30 s on retry", outcomeUnknown: true }
    : inspect(path);
  const before = manager.store.slot(first.slotId)!;
  const next = acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "task", key: "next" } }));
  assert.equal(next.slotId, second.slotId, "the observed idle sibling is granted");
  const skipped = manager.store.slot(first.slotId)!;
  assert.equal(skipped.state, "available", "an unanswered read is not evidence against the slot");
  assert.equal(skipped.version, before.version);
  assert.equal(skipped.quarantinedAt, null);
});

test("acquire: an unreadable last owner makes only that slot ineligible", async () => {
  let unreadable = "";
  const { manager, repository, first, second } = await twoIdleSlots("mission-quarantine-acquire-owner-", {
    ownerReferenced: async (reference) => {
      if (reference.leaseId === unreadable) throw new Error("database is locked");
      return false;
    },
  });
  unreadable = first.leaseId;
  const next = acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "task", key: "next" } }));
  assert.equal(next.slotId, second.slotId);
  assert.equal(manager.store.slot(first.slotId)?.state, "available");
});

test("acquire: when every idle slot is unobserved it defers rather than growing the pool", async () => {
  const repository = repo("mission-quarantine-acquire-all-unknown-");
  const git = new NativeWorktreeGit();
  const { manager } = harness(4, { git });
  const lease = acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "task", key: "only" } }));
  assert.equal((await manager.release(lease)).outcome, "released");
  git.inspect = async () => { throw new Error("git status was killed"); };
  const result = await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "task", key: "deferred" } });
  assert.equal(result.outcome, "outcomeUnknown");
  assert.equal(manager.store.slots().length, 1, "no slot was added beside the unobserved one");
  assert.equal(manager.store.slot(lease.slotId)?.state, "available");
});

test("acquire: a positively dirty slot is still quarantined, as a state fact with its time", async () => {
  const now = 1_700_000_000_000;
  const { manager, repository, first, second } = await twoIdleSlots("mission-quarantine-acquire-dirty-", { now: () => now });
  writeFileSync(`${first.path}/unfinished.txt`, "someone's work\n");
  const next = acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "task", key: "next" } }));
  assert.equal(next.slotId, second.slotId);
  const dirty = manager.store.slot(first.slotId)!;
  assert.equal(dirty.state, "quarantined");
  assert.equal(dirty.quarantineReason, "available slot has dirty or untracked work");
  assert.equal(dirty.quarantineCategory, "state");
  assert.equal(dirty.quarantinedAt, now);
  // Cleaning it later does not recover it: a dirty slot was someone's work, not a missed read.
  rmSync(`${first.path}/unfinished.txt`);
  await manager.reconcile();
  assert.equal(manager.store.slot(first.slotId)?.state, "quarantined");
});

test("acquire: a process that entered the reserved slot still quarantines it", async () => {
  const repository = repo("mission-quarantine-acquire-entered-");
  const script: WorktreeOccupancy[] = [];
  const { manager } = harness(2, {
    occupancy: async (paths) => {
      const next = script.shift() ?? { status: "known" as const, occupants: [] };
      return new Map(paths.map((path) => [path, next]));
    },
  });
  const lease = acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "task", key: "first" } }));
  assert.equal((await manager.release(lease)).outcome, "released");
  script.push({ status: "known", occupants: [] }, { status: "known", occupants: [{
    pid: 4242, ppid: 1, startRaw: "now", startMs: 1, command: "codex", cwd: lease.path, knownOwner: null,
  }] });
  const result = await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "task", key: "raced" } });
  assert.equal(result.outcome, "outcomeUnknown");
  const slot = manager.store.slot(lease.slotId)!;
  assert.equal(slot.state, "quarantined");
  assert.equal(slot.quarantineCategory, "state");
  assert.equal(slot.quarantineReason, "a process entered the available slot before reset");
});

// ---- review round 1 ------------------------------------------------------------------------

test("marker: a read that does not answer is told apart from an absent or malformed marker", async () => {
  const root = realpathSync(tempDir("mission-marker-reading-"));
  try {
    assert.deepEqual(await observeWorktreePoolMarker(root), { kind: "absent" });
    await ensureWorktreePoolMarker(root, "pool-a");
    assert.deepEqual(await observeWorktreePoolMarker(root),
      { kind: "present", marker: { schemaVersion: 1, poolId: "pool-a" } });
    const marker = join(root, WORKTREE_POOL_MARKER);
    chmodSync(marker, 0o000);
    const denied = await observeWorktreePoolMarker(root);
    chmodSync(marker, 0o644);
    assert.equal(denied.kind, "unreadable", "a denied open says nothing about the marker's content");
    assert.match((denied as { reason: string }).reason, /EACCES/);
    writeFileSync(marker, "{}");
    assert.deepEqual(await observeWorktreePoolMarker(root), { kind: "invalid" });
    rmSync(marker);
    mkdirSync(marker);
    assert.deepEqual(await observeWorktreePoolMarker(root), { kind: "invalid" }, "a directory is not a marker");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reconcile defers on an unreadable pool marker, and a later readable pass proceeds", async () => {
  const repository = repo("mission-quarantine-marker-unreadable-");
  let unreadable = true;
  let heldLease = "";
  const { manager } = harness(4, {
    ownerReferenced: async (reference) => reference.leaseId === heldLease,
    observeMarker: async (poolPath) => unreadable
      ? { kind: "unreadable", reason: "Error: EIO: i/o error, open marker" }
      : observeWorktreePoolMarker(poolPath),
  });
  const idle = acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "task", key: "idle" } }));
  const held = acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "manual", key: "held" } }));
  heldLease = held.leaseId;
  assert.equal((await manager.release(idle)).outcome, "released");
  const before = manager.store.slots().map((slot) => [slot.id, slot.state, slot.version]);

  for (let pass = 0; pass < 2; pass++) await manager.reconcile();
  assert.deepEqual(manager.store.slots().map((slot) => [slot.id, slot.state, slot.version]), before,
    "no slot, leased or idle, is quarantined for a marker read that did not answer");
  assert.ok(manager.store.slots().every((slot) => slot.quarantinedAt === null));
  assert.match(manager.store.pool(idle.poolId)?.reconciliationError ?? "", /pool marker could not be read: .*EIO/);

  unreadable = false;
  await manager.reconcile();
  assert.equal(manager.store.pool(idle.poolId)?.reconciliationError, null);
  assert.equal(manager.store.slot(idle.slotId)?.state, "available");
  assert.equal(manager.store.slot(held.slotId)?.state, "leased", "the referenced lease was never disturbed");
});

for (const marker of ["absent", "invalid"] as const) {
  test(`reconcile still quarantines the pool, unrecoverably, for an ${marker} marker`, async () => {
    const { manager, slot } = await releasedSlot(`mission-quarantine-marker-${marker}-`);
    const markerPath = join(manager.store.pool(slot.poolId)!.poolPath, WORKTREE_POOL_MARKER);
    if (marker === "absent") rmSync(markerPath);
    else writeFileSync(markerPath, JSON.stringify({ schemaVersion: 1, poolId: "another-pool" }));
    await manager.reconcile();
    const after = manager.store.slot(slot.id)!;
    assert.equal(after.state, "quarantined");
    assert.equal(after.quarantineCategory, "state");
    assert.equal(after.quarantineReason, "pool marker is missing, malformed, or belongs to another pool");
    assert.equal(quarantineRecoverable(after.quarantineCategory), false);
  });
}

test("acquire: a reservation whose cancellation loses its lease guard is quarantined as a transition", async () => {
  const repository = repo("mission-quarantine-cancel-lost-");
  let recheck: (() => void) | null = null;
  const { manager, script } = harness(1, {
    occupancy: async (paths) => {
      const step = script.shift() ?? "ok";
      // The recheck after the reservation: something else rewrites the row's lease, without
      // a version change, before the unanswered read comes back.
      if (step === "timeout") recheck?.();
      return new Map(paths.map((path): [string, WorktreeOccupancy] => [path,
        step === "timeout" ? { status: "unknown", reason: KILLED } : { status: "known", occupants: [] }]));
    },
  });
  const first = acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "task", key: "first" } }));
  assert.equal((await manager.release(first)).outcome, "released");
  recheck = () => {
    db.prepare("UPDATE worktree_slots SET active_lease_id = 'someone-elses-lease' WHERE id = ?").run(first.slotId);
  };
  script.push("ok", "timeout");
  const now = Date.now();
  const result = await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "task", key: "raced" } });
  assert.deepEqual(result, { outcome: "outcomeUnknown", reason: KILLED }, "nothing is granted");
  const slot = manager.store.slot(first.slotId)!;
  assert.equal(slot.state, "quarantined");
  assert.equal(slot.quarantineCategory, "transition", "an undo that could not be proven is not a missed read");
  assert.equal(slot.quarantineReason, "slot occupancy became unknown before reset");
  assert.equal(slot.activeLeaseId, "someone-elses-lease", "quarantine must not clear a different reservation identity");
  assert.equal(slot.lastError, KILLED);
  assert.ok(slot.quarantinedAt !== null && slot.quarantinedAt >= now);
  assert.equal(quarantineRecoverable(slot.quarantineCategory), false);
  await manager.reconcile();
  assert.equal(manager.store.slot(first.slotId)?.state, "quarantined", "reconcile does not recover a transition");
});

// ---- GitHub Inspector ec77ab05a806 ---------------------------------------------------------

test("inventory promises recovery only to an observation quarantine that holds no lease", async () => {
  const repository = repo("mission-quarantine-leased-observation-");
  let unreadableOwner = "";
  const { manager } = harness(4, {
    ownerReferenced: async (reference) => {
      if (reference.leaseId === unreadableOwner) throw new Error("database is locked");
      return false;
    },
  });
  const held = acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "task", key: "held" } }));
  const idle = acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "task", key: "idle" } }));
  assert.equal((await manager.release(idle)).outcome, "released");
  manager.store.quarantine(idle.slotId, "observation", "slot process occupancy is unknown", KILLED, 1_000,
    manager.store.slot(idle.slotId)!.version);

  // The real path to a leased observation quarantine: the owner lookup throws on both attempts.
  unreadableOwner = held.leaseId;
  await manager.reconcile();
  const leasedSlot = manager.store.slot(held.slotId)!;
  assert.equal(leasedSlot.state, "quarantined");
  assert.equal(leasedSlot.quarantineCategory, "observation");
  assert.equal(leasedSlot.quarantineReason, "leased domain ownership is unknown");
  assert.equal(leasedSlot.activeLeaseId, held.leaseId, "quarantine keeps the lease it found");
  assert.equal(quarantineAutoRecoverable(leasedSlot), false);
  assert.equal(manager.store.slot(idle.slotId)?.state, "available", "the unleased one was re-proven");

  // Once the lookup answers, reconcile still cannot recover the leased one: the promise must match.
  unreadableOwner = "";
  await manager.reconcile();
  assert.equal(manager.store.slot(held.slotId)?.state, "quarantined");

  // And the inventory, which drives the Settings copy, says so.
  manager.store.quarantine(idle.slotId, "observation", "slot process occupancy is unknown", KILLED, 2_000,
    manager.store.slot(idle.slotId)!.version);
  const operations = new WorktreeOperationsService(manager, {
    legacy: new LegacyTreehouseService(db),
    tasks: { get: () => null, reclaim: async () => ({ ok: false, error: "unexpected task" }) },
    checks: new CheckLeaseManager(db, { manager, legacy: new LegacyTreehouseService(db) }),
    checkRecovery: async () => "unknown",
    notifyChanged: () => {},
    diskBytes: async () => null,
    claimVariablePresence: async () => [],
  });
  const slots = (await operations.inventory()).repositories.flatMap((pool) => pool.slots);
  assert.equal(slots.find((slot) => slot.id === held.slotId)?.quarantineRecoverable, false);
  assert.equal(slots.find((slot) => slot.id === idle.slotId)?.quarantineRecoverable, true);
});

test("inventory reports legacy Go recovery only while the sweep is enforcing", async (t) => {
  const setSweep = overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, true);
  const { manager, slot } = await releasedSlot("mission-quarantine-inventory-go-");
  const reason = `Pool contamination in ${slot.path}: 1 ignored Go source file(s): "scratch.go"`;
  const quarantined = manager.store.quarantine(slot.id, "state", reason, null, 1, slot.version)!;
  const operations = recoveryOperations(manager);
  const recoverable = async () => (await operations.inventory()).repositories.flatMap((pool) => pool.slots)
    .find((entry) => entry.id === slot.id)?.quarantineRecoverable;
  assert.equal(await recoverable(), true);
  assert.equal(quarantineAutoRecoverable({ ...quarantined, activeOwnerKey: "held" }, true), false);
  setSweep(false);
  assert.equal(await recoverable(), false);
});

test("a partial lease identity is enough to withhold the recovery promise", () => {
  const base = { path: "/checkout", quarantineReason: null, quarantineCategory: "observation", activeLeaseId: null, activeOwnerKind: null, activeOwnerKey: null };
  assert.equal(quarantineAutoRecoverable(base), true);
  for (const field of ["activeLeaseId", "activeOwnerKind", "activeOwnerKey"] as const) {
    assert.equal(quarantineAutoRecoverable({ ...base, [field]: "dangling" }), false, field);
  }
  for (const category of ["state", "transition", null, "from-a-newer-build"]) {
    assert.equal(quarantineAutoRecoverable({ ...base, quarantineCategory: category }), false, String(category));
  }
});

function recoveryOperations(manager: WorktreeManager) {
  return new WorktreeOperationsService(manager, {
    legacy: new LegacyTreehouseService(db),
    tasks: { get: () => null, reclaim: async () => ({ ok: false, error: "unexpected task" }) },
    checks: new CheckLeaseManager(db, { manager, legacy: new LegacyTreehouseService(db) }),
    checkRecovery: async () => "unknown",
    notifyChanged: () => {}, diskBytes: async () => null, claimVariablePresence: async () => [],
  });
}

for (const category of ["state", "transition", null] as const) {
  test(`operator recovers ${category ?? "legacy"} quarantine through the queue and reuses warm capacity`, async () => {
    const { manager, slot, lease, repository } = await releasedSlot("mission-operator-recover-");
    writeFileSync(join(repository.clone, ".git/info/exclude"), "node_modules/\n");
    mkdirSync(join(slot.path, "node_modules"), { recursive: true });
    writeFileSync(join(slot.path, "node_modules/warm"), "keep me");
    const quarantined = manager.store.quarantine(slot.id, "state", "original reason", "original error", 4_000, slot.version)!;
    db.prepare("UPDATE worktree_slots SET quarantine_category = ? WHERE id = ?").run(category, slot.id);
    await manager.reconcile();
    assert.equal(manager.store.slot(slot.id)?.state, "quarantined");
    const operations = recoveryOperations(manager);
    const preview = await operations.preview({ action: "recover", slotId: slot.id });
    assert.equal(preview.allowed, true, JSON.stringify(preview.blockers));
    assert.deepEqual(preview.requiredAcknowledgements, []);
    assert.equal(preview.recovery?.reason, "original reason");
    assert.equal(preview.recovery?.category, category);
    assert.equal(preview.recovery?.quarantinedAt, 4_000);
    assert.deepEqual(preview.recovery?.checks.map(({ label, status }) => ({ label, status })), [
      "Quarantine state",
      "Pool identity",
      "Pool marker",
      "Exact path",
      "Git registration",
      "Git common directory",
      "Clean tree",
      "Detached HEAD",
      "Recorded HEAD",
      "Merged into remote default",
      "No active lease",
      "Complete release history",
      "Released owner",
      "Process occupancy",
      "Final Git recheck",
    ].map((label) => ({ label, status: "passed" })));
    operations.submit(preview.token, []);
    await operations.idle();
    const recovered = manager.store.slot(slot.id)!;
    assert.equal(recovered.state, "available");
    assert.equal(recovered.version, quarantined.version + 1);
    assert.equal(recovered.quarantineReason, null);
    assert.equal(recovered.quarantinedAt, null);
    assert.equal(recovered.lastError, null);
    assert.equal(recovered.lastReleasedLeaseId, lease.leaseId);
    const next = acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
      owner: { kind: "task", key: "reuse" } }));
    assert.equal(next.slotId, slot.id);
    // No marker makes it a dependency root, so the lease sweeps it to evidence rather than deleting it.
    const evidence = join(dirname(dirname(slot.path)), ".ignored-evidence");
    const [batch] = readdirSync(evidence);
    assert.equal(readFileSync(join(evidence, batch!, "node_modules/warm"), "utf8"), "keep me");
  });
}

for (const [change, firstCheck] of [
  ["moved HEAD", "Recorded HEAD"],
  ["dirty", "Clean tree"],
  ["occupied", "Process occupancy"],
  ["unknown occupancy", "Process occupancy"],
  ["leased", "No active lease"],
  ["partial lease", "No active lease"],
  ["referenced owner", "Released owner"],
  ["incomplete release", "Complete release history"],
] as const) {
  test(`operator recovery refuses ${change} without an override`, async () => {
    const { manager, slot, repository } = await releasedSlot("mission-operator-refuse-");
    manager.store.quarantine(slot.id, "state", "original reason", null, 4_000, slot.version);
    if (change === "moved HEAD") {
      gitIn(repository.origin, "commit", "--allow-empty", "-qm", "landed");
      gitIn(repository.clone, "fetch", "-q", "origin");
      gitIn(slot.path, "checkout", "-q", "--detach", gitIn(repository.clone, "rev-parse", "origin/main"));
    }
    if (change === "dirty") writeFileSync(join(slot.path, "unfinished.txt"), "keep");
    if (change === "leased" || change === "partial lease") db.prepare(`UPDATE worktree_slots
      SET active_lease_id = 'held', active_owner_kind = ?, active_owner_key = ? WHERE id = ?`)
      .run(change === "leased" ? "task" : null, change === "leased" ? "held" : null, slot.id);
    if (change === "incomplete release") db.prepare("UPDATE worktree_slots SET last_released_owner_key = NULL WHERE id = ?").run(slot.id);
    const checking = new WorktreeManager(db, {
      ownerReferenced: async () => change === "referenced owner",
      occupancy: async (paths) => new Map(paths.map((path) => [path,
        change === "unknown occupancy" ? { status: "unknown" as const, reason: "observer unavailable" } :
          { status: "known" as const, occupants: change === "occupied" ? [{ pid: 123, ppid: 1, startRaw: "now", startMs: 1, knownOwner: null, command: "busy", cwd: path }] : [] }])),
    });
    const operations = recoveryOperations(checking);
    const before = manager.store.slot(slot.id);
    const preview = await operations.preview({ action: "recover", slotId: slot.id });
    assert.equal(preview.allowed, false);
    assert.equal(preview.blockers[0]?.split(": ")[0], firstCheck, "first blocker names the failed safety check");
    assert.deepEqual(preview.requiredAcknowledgements, []);
    assert.throws(() => operations.submit(preview.token, []), /./);
    assert.deepEqual(manager.store.slot(slot.id), before);
    if (change === "leased" || change === "partial lease") {
      const view = (await operations.inventory()).repositories.flatMap((pool) => pool.slots).find((item) => item.id === slot.id)!;
      assert.ok(!view.actions.includes("recover"));
    }
  });
}

test("operator recovery rejects stale previews and a version race during the final proof", async () => {
  const { manager, slot } = await releasedSlot("mission-operator-race-");
  manager.store.quarantine(slot.id, "state", "original reason", null, 4_000, slot.version);
  const operations = recoveryOperations(manager);
  const preview = await operations.preview({ action: "recover", slotId: slot.id });
  writeFileSync(join(slot.path, "unfinished.txt"), "keep");
  await assert.rejects(operations.execute(preview.token, []), /state changed after preview/);
  rmSync(join(slot.path, "unfinished.txt"));
  const version = manager.store.slot(slot.id)!.version;
  const git = new NativeWorktreeGit();
  const inspect = git.inspect.bind(git);
  let reads = 0;
  git.inspect = async (path) => {
    const result = await inspect(path);
    if (++reads === 2) db.prepare("UPDATE worktree_slots SET version = version + 1 WHERE id = ?").run(slot.id);
    return result;
  };
  const racing = new WorktreeManager(db, { git, ownerReferenced: async () => false,
    occupancy: async (paths) => new Map(paths.map((path) => [path, { status: "known" as const, occupants: [] }])) });
  await assert.rejects(racing.recoverQuarantineForOperator(slot.id, version), /recovery raced/);
  assert.equal(manager.store.slot(slot.id)?.state, "quarantined");
});


test("operator execution refuses occupancy arriving after token revalidation at the final recovery proof", async (t) => {
  const { manager, slot } = await releasedSlot("mission-operator-late-occupancy-");
  const quarantined = manager.store.quarantine(slot.id, "state", "original reason", null, 4_000, slot.version)!;
  let occupied = false;
  const checking = new WorktreeManager(db, {
    ownerReferenced: async () => false,
    occupancy: async (paths) => new Map(paths.map((path) => [path, {
      status: "known" as const,
      occupants: occupied ? [{
        pid: 4242, ppid: 1, startRaw: "now", startMs: 1, knownOwner: null, command: "busy", cwd: path,
      }] : [],
    }])),
  });
  const operations = recoveryOperations(checking);
  const preview = await operations.preview({ action: "recover", slotId: slot.id });
  assert.equal(preview.allowed, true, JSON.stringify(preview.blockers));
  const recover = checking.recoverQuarantineForOperator.bind(checking);
  // This boundary is reached only after the token is claimed and the rebuilt preview
  // matches. Change the external safety fact here, leaving the durable version untouched,
  // then run the real manager proof and compare-and-swap path.
  const finalExecution = t.mock.method(checking, "recoverQuarantineForOperator", async (slotId: string, version: number) => {
    assert.equal(version, quarantined.version);
    assert.deepEqual(checking.store.slot(slotId), quarantined);
    occupied = true;
    return recover(slotId, version);
  });
  const accepted = operations.submit(preview.token, []);
  assert.equal(accepted.ok, true);
  await operations.idle();
  assert.equal(finalExecution.mock.callCount(), 1, "execution reached the manager after preview revalidation");
  const failure = (await operations.inventory()).operations.find((operation) => operation.id === accepted.operation.id);
  assert.equal(failure?.state, "failed");
  assert.match(failure?.error ?? "", /^Process occupancy: one or more processes still occupy the worktree/);
  assert.deepEqual(checking.store.slot(slot.id), quarantined, "failed execution preserves quarantine, version and release history");
});

for (const recovery of ["operator", "automatic"] as const) {
  for (const lateOccupancy of ["occupied", "unknown"] as const) {
    test(`${recovery} recovery refuses ${lateOccupancy} occupancy arising during final Git inspection`, async () => {
      const { manager, slot } = await releasedSlot("mission-recovery-inspection-occupancy-");
      const quarantined = manager.store.quarantine(slot.id, recovery === "operator" ? "state" : "observation",
        "original reason", null, 4_000, slot.version)!;
      const git = new NativeWorktreeGit();
      const inspect = git.inspect.bind(git);
      let inspections = 0;
      let changed = false;
      let lateObservations = 0;
      git.inspect = async (path) => {
        const result = await inspect(path);
        if (path === slot.path && ++inspections === 2) changed = true;
        return result;
      };
      const checking = new WorktreeManager(db, {
        git,
        ownerReferenced: async () => false,
        occupancy: async (paths) => new Map(paths.map((path): [string, WorktreeOccupancy] => {
          if (changed) lateObservations++;
          return [path, changed && lateOccupancy === "unknown"
            ? { status: "unknown", reason: "late occupancy unavailable" }
            : { status: "known", occupants: changed ? [{
              pid: 4242, ppid: 1, startRaw: "now", startMs: 1, knownOwner: null, command: "busy", cwd: path,
            }] : [] }];
        })),
      });
      if (recovery === "operator") {
        await assert.rejects(checking.recoverQuarantineForOperator(slot.id, quarantined.version),
          lateOccupancy === "occupied"
            ? /^Error: Process occupancy: one or more processes still occupy the worktree/
            : /^Error: Process occupancy: late occupancy unavailable/);
      } else {
        await checking.reconcile();
        assert.match(checking.store.pool(slot.poolId)?.reconciliationError ?? "",
          lateOccupancy === "occupied" ? /one or more processes still occupy/ : /late occupancy unavailable/);
      }
      assert.equal(inspections, 2, "the process state changed during the final Git inspection");
      assert.ok(lateObservations > 0, "occupancy was observed again after the final inspection");
      assert.deepEqual(checking.store.slot(slot.id), quarantined, "recovery preserves the quarantined row and version");
    });
  }
}

function seedCheckoutWorkflow(id: string, path: string, status: "blocked" | "completed"): void {
  db.prepare(`INSERT INTO workflow_bindings (id, workflow_version_id, note_key, session_cwd, trigger_mode,
        delivery_mode, state, max_repair_rounds, created_at, updated_at)
        VALUES (?, 'version', ?, ?, 'manual', 'preview', 'active', 1, 1, 1)`).run(id, id, path);
  db.prepare(`INSERT INTO workflow_runs (id, binding_id, workflow_version_id, status, current_phase,
        max_repair_rounds, trigger_source, trigger_key, started_at, updated_at)
        VALUES (?, ?, 'version', ?, 'review', 1, 'manual', ?, 1, 1)`).run(id, id, status, id);
}

for (const scenario of [
  "complete", "complete after release", "verified kill after delayed eviction", "verified kill after exact lease release",
  "verified kill after release with cleared reference",
  "verified kill after release with cleared reference and another native lease",
  "restored session after accepted kill", "rejected kill followed by independent exit",
  "new dispatch after accepted kill before eviction", "restart after accepted kill", "restart after exact release during accepted kill", "restored after restart following kill",
  "failed SDK restore after accepted kill",
  "resume during final occupancy",
] as const) {
  test(`terminal task quarantine: ${scenario}`, async (t) => {
    const { Registry } = await import("../src/server/registry.ts");
    const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
    const { mkTask } = await import("./helpers/session-fixture.ts");
    const registry = new Registry();
    const repository = repo("terminal-quarantine-");
    const id = `terminal-${scenario}`;
    let resumeAt = 0;
    let unknown = false;
    let archiveReady = true;
    const empty = (paths: readonly string[]) => new Map(paths.map((path) => [path, { status: "known" as const, occupants: [] }]));
    const { manager } = harness(1, { occupancy: async (paths) => {
      if (--resumeAt === 0) registry.upsertTask({ ...registry.getTask(id)!, status: "running" });
      if (unknown) return new Map(paths.map((path) => [path, { status: "unknown" as const, reason: "process read failed" }]));
      return empty(paths);
    } });
    const tasks = new TaskManager(registry, undefined, undefined, undefined, {
      ensureReady: async () => ({ ok: true }),
      settleBeforeCleanup: async () => archiveReady ? { ok: true } : { ok: false, error: "archive pending" },
    },
      { occupancy: async (paths) => empty(paths) }, manager);
    registry.applyDiscovery([]);
    const lease = acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
      owner: { kind: "task", key: `${id}:0` } }));
    const cleared = scenario === "complete after release" || scenario.startsWith("verified kill after release with cleared");
    const released = cleared || scenario === "verified kill after exact lease release";
    if (released) {
      registry.upsertTask(mkTask({ id, status: "running", dispatchedAt: 1, repoRoot: repository.clone,
        worktreePath: lease.path, provider: "mission", worktreeLeaseId: lease.leaseId }));
      assert.equal((await manager.release(lease)).outcome, "released");
    }
    const slot = manager.store.slot(lease.slotId)!;
    writeFileSync(join(slot.path, "local.txt"), "uncommitted");
    manager.store.quarantine(slot.id, "state", "dirty", null, Date.now(), slot.version);
    const extraRepos = [];
    if (scenario === "verified kill after release with cleared reference and another native lease") {
      const secondary = repo("quarantine-kill-secondary-");
      const other = acquired(await manager.acquire({ repositoryPath: secondary.clone, baseSha: secondary.sha,
        owner: { kind: "task", key: `${id}:1` } }));
      extraRepos.push({ repoRoot: secondary.clone, worktreePath: other.path, worktreeLeaseId: other.leaseId,
        provider: "mission" as const, baseSha: secondary.sha, branch: null, prUrl: null, prState: null, mergedAt: null });
    }
    const task = mkTask({ id, repoRoot: repository.clone, dispatchedAt: 1, completedAt: Date.now(), extraRepos,
      status: "done", ...(!cleared && { worktreePath: slot.path, worktreeLeaseId: lease.leaseId,
        provider: "mission" as const }) });
    await tasks.destroyTerminalQuarantines();
    assert.ok(manager.store.slot(slot.id), "missing history holds the slot");
    registry.upsertTask({ ...task, status: "running" });
    await tasks.destroyTerminalQuarantines();
    assert.ok(manager.store.slot(slot.id), "running owner keeps the slot");
    registry.upsertTask({ ...task, status: "cancelled" });
    await tasks.destroyTerminalQuarantines();
    assert.equal(manager.store.slot(slot.id)?.state, "quarantined", "cancellation alone cannot authorize deletion");
    assert.equal(readFileSync(join(slot.path, "local.txt"), "utf8"), "uncommitted");
    registry.upsertTask({ ...task, status: "failed" });
    await tasks.destroyTerminalQuarantines();
    assert.ok(manager.store.slot(slot.id), "an unexplained departure holds the slot");
    if (scenario === "complete after release") {
      registry.upsertTask({ ...task, dispatchedAt: 2 });
      await tasks.destroyTerminalQuarantines();
      assert.ok(manager.store.slot(slot.id), "a different terminal dispatch cannot authorize the old release");
      registry.upsertTask({ ...task, dispatchedAt: 2, worktreePath: lease.path, worktreeLeaseId: lease.leaseId, provider: "mission" });
      await tasks.destroyTerminalQuarantines();
      assert.equal(manager.store.slot(slot.id)?.state, "quarantined", "the newer dispatch still names the older released lease");
      assert.equal(tasks.getDurable(id)?.worktreeLeaseId, lease.leaseId);
      assert.equal(readFileSync(join(slot.path, "local.txt"), "utf8"), "uncommitted");
    }
    registry.upsertTask(task);
    if (!released) {
      for (const kind of ["manual", "check"]) {
        db.prepare("UPDATE worktree_slots SET active_owner_kind = ? WHERE id = ?").run(kind, slot.id);
        await tasks.destroyTerminalQuarantines();
        assert.equal(manager.store.slot(slot.id)?.state, "quarantined", kind);
      }
      db.prepare("UPDATE worktree_slots SET active_owner_kind = 'task' WHERE id = ?").run(slot.id);
    }
    if (scenario.includes("kill")) {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
      const session = registry.registerSdkSession({ id: "sdk:quarantine-kill", agent: "claude", name: "kill",
        cwd: slot.path, initialState: "idle" });
      const running = { ...task, status: "running" as const, sessionId: session.id, completedAt: null };
      registry.upsertTask(running);
      const { buildApp } = await import("../src/server/routes.ts");
      const rejected = scenario === "rejected kill followed by independent exit";
      const acceptedKills = t.mock.method(tasks.taskKills, "accept");
      const app = buildApp({ registry, tasks, sdkSessions: { requestStop: () => {
        if (rejected) return false;
        registry.markSessionStopping(session.id);
        return true;
      } } as never, queues: {} as never, reviews: {} as never });
      const result = await app.request(`/api/sessions/${session.id}/kill`, {
        method: "POST", headers: { host: "127.0.0.1:7317" },
      });
      assert.equal(result.status, rejected ? 500 : 200);
      assert.equal(acceptedKills.mock.callCount(), rejected ? 0 : 1);
      if (rejected) assert.equal(registry.getSession(session.id)?.state, "idle");
      await tasks.destroyTerminalQuarantines();
      const beforeEviction = manager.store.slot(slot.id)!;
      assert.equal(beforeEviction.state, "quarantined", "the stop request alone does not authorize removal");
      assert.equal(beforeEviction.killedTaskAttempt, null);
      assert.equal(readFileSync(join(slot.path, "local.txt"), "utf8"), "uncommitted");
      if (released) {
        assert.equal(beforeEviction.activeLeaseId, null);
        assert.equal(beforeEviction.lastReleasedLeaseId, lease.leaseId);
        assert.equal(beforeEviction.lastReleasedOwnerKey, `${id}:0`);
        assert.equal(beforeEviction.releasedTaskDispatch, running.dispatchedAt);
        assert.equal(tasks.getDurable(id)?.worktreeLeaseId, cleared ? null : lease.leaseId);
        assert.equal(tasks.getDurable(id)?.worktreePath, cleared ? null : lease.path);
        assert.deepEqual(tasks.getDurable(id)?.extraRepos, extraRepos);
      }
      if (scenario === "restart after exact release during accepted kill") {
        const { releasedTaskResources } = await import("../src/server/dispatcher.ts");
        assert.equal((await manager.release({ ...lease, slotVersion: beforeEviction.version }, { ownerAuthorized: true })).outcome, "released");
        registry.upsertTask({ ...running, ...releasedTaskResources(running, [lease.path]) });
        const released = manager.store.slot(slot.id)!;
        assert.equal(released.lastReleasedLeaseId, lease.leaseId);
        assert.equal(released.releasedTaskDispatch, running.dispatchedAt);
        writeFileSync(join(lease.path, "local.txt"), "work after release");
        assert.ok(manager.store.quarantine(slot.id, "state", "dirty", null, Date.now(), released.version));
      }
      if (scenario === "restart after accepted kill" || scenario === "restart after exact release during accepted kill" ||
          scenario === "restored after restart following kill" ||
          scenario === "failed SDK restore after accepted kill") {
        await tasks.stop();
        const fresh = new Registry();
        const restarted = new TaskManager(fresh, undefined, undefined, undefined, undefined, { occupancy: async paths => empty(paths) }, manager);
        await restarted.destroyTerminalQuarantines();
        assert.equal(manager.store.slot(slot.id)?.killedTaskAttempt, null, "restart alone cannot verify departure");
        if (scenario === "restored after restart following kill") {
          fresh.registerSdkSession({ id: session.id, agent: "claude", name: "restored", cwd: slot.path, initialState: "idle" });
          fresh.applyDiscovery([]);
          fresh.applyDriverEvent(session.id, { kind: "exited", reason: "unexpected exit", resumable: false });
          t.mock.timers.tick(8_000);
          await restarted.destroyTerminalQuarantines();
          assert.equal(fresh.getTask(id)?.status, "failed");
          assert.equal(manager.store.slot(slot.id)?.killedTaskAttempt, null);
          assert.equal(readFileSync(join(slot.path, "local.txt"), "utf8"), "uncommitted");
        } else {
          if (scenario === "failed SDK restore after accepted kill") {
            const { SdkSupervisor } = await import("../src/server/sdk/supervisor.ts");
            const { upsertSdkSession } = await import("../src/server/sdk/store.ts");
            upsertSdkSession({ id: session.id, agent: session.agent, agentSessionId: null, cwd: slot.path,
              taskId: id, model: null, effort: null, permissionMode: null, status: "running", turnInProgress: false });
            await new SdkSupervisor(fresh).restore();
            assert.equal(fresh.getSession(session.id)?.state, "exited");
            assert.equal(manager.store.slot(slot.id)?.killedTaskAttempt, null);
          }
          fresh.applyDiscovery([]);
          t.mock.timers.tick(8_000);
          assert.equal(fresh.getTask(id)?.status, "failed");
          assert.equal(manager.store.slot(slot.id)?.killedTaskAttempt, JSON.stringify([id, task.dispatchedAt, lease.leaseId]));
          if (scenario === "restart after exact release during accepted kill") {
            // Restart has proved the Kill. Retention still owns the old checkout generation
            // until its startup pass settles the ledger for this now resource-free task.
            const { createDaemonRetentionObserver } = await import("../src/server/task-worktree-retention.ts");
            await createDaemonRetentionObserver(fresh, restarted).runPass();
            assert.equal(getTaskWorktreeRetention(id), null);
          } else {
            await restarted.destroyTerminalQuarantines();
          }
          assert.equal(manager.store.slot(slot.id), null);
          assert.equal(existsSync(slot.path), false);
        }
        return;
      }
      const restored = scenario === "restored session after accepted kill";
      const redispatched = scenario === "new dispatch after accepted kill before eviction";
      if (restored) {
        registry.restoreSessionAfterStopFailure(session.id, session);
        assert.equal(registry.getSession(session.id)?.state, "idle");
      } else if (redispatched) {
        registry.upsertTask({ ...registry.getTask(id)!, dispatchedAt: 2 });
        const current = tasks.getDurable(id);
        assert.equal(current?.sessionId, session.id);
        assert.equal(current.worktreeLeaseId, lease.leaseId);
        assert.equal(registry.getSession(session.id)?.state, "stopping");
      } else {
        t.mock.timers.tick(120_000);
      }
      registry.applyDriverEvent(session.id, { kind: "exited", reason: restored || rejected ? "unexpected exit" : "stop", resumable: false });
      t.mock.timers.tick(8_000);
      assert.equal(registry.getTask(id)?.status, "failed");
      if (restored || rejected || redispatched) {
        assert.equal(registry.getSession(session.id), undefined);
        assert.equal(manager.store.slot(slot.id)?.killedTaskAttempt, null);
        await tasks.destroyTerminalQuarantines();
        const held = manager.store.slot(slot.id);
        assert.equal(held?.state, "quarantined");
        assert.equal(held.activeLeaseId, lease.leaseId);
        assert.equal(readFileSync(join(slot.path, "local.txt"), "utf8"), "uncommitted");
        const durable = tasks.getDurable(id);
        assert.equal(durable?.sessionId, null);
        assert.equal(durable.dispatchedAt, redispatched ? 2 : task.dispatchedAt);
        assert.equal(durable.worktreePath, slot.path);
        assert.equal(durable.worktreeLeaseId, lease.leaseId);
        return;
      }
      assert.equal(manager.store.slot(slot.id)?.killedTaskAttempt,
        JSON.stringify([id, task.dispatchedAt, lease.leaseId]));
    }
    const preview = process.env.MISSION_WORKTREE_CLEANUP_PREVIEW;
    try {
      process.env.MISSION_WORKTREE_CLEANUP_PREVIEW = "report-only";
      await tasks.destroyTerminalQuarantines();
      assert.ok(manager.store.slot(slot.id), "report-only holds the slot");
    } finally {
      if (preview === undefined) delete process.env.MISSION_WORKTREE_CLEANUP_PREVIEW;
      else process.env.MISSION_WORKTREE_CLEANUP_PREVIEW = preview;
    }
    unknown = true;
    await tasks.destroyTerminalQuarantines();
    assert.ok(manager.store.slot(slot.id), "unknown occupancy holds the slot");
    unknown = false;
    archiveReady = false;
    await tasks.destroyTerminalQuarantines();
    assert.ok(manager.store.slot(slot.id), "unsettled archive holds the slot");
    archiveReady = true;
    if (scenario === "complete") {
      seedCheckoutWorkflow(id, slot.path, "blocked");
      await tasks.destroyTerminalQuarantines();
      assert.ok(manager.store.slot(slot.id), "an unresolved workflow holds its checkout");
      db.prepare("UPDATE workflow_runs SET status = 'completed' WHERE id = ?").run(id);

      db.prepare("INSERT INTO task_worktree_returns (task_id, dispatched_at, completed_at) VALUES (?, ?, ?)")
        .run(id, task.dispatchedAt, task.completedAt);
      await tasks.destroyTerminalQuarantines();
      assert.ok(manager.store.slot(slot.id), "the completion still owes retention its handoff");
      const { createDaemonRetentionObserver } = await import("../src/server/task-worktree-retention.ts");
      await createDaemonRetentionObserver(registry, tasks).runPass();
    } else {
      if (scenario === "complete after release") {
        const durable = tasks.getDurable(id)!;
        assert.equal(durable.worktreePath, null);
        assert.equal(durable.worktreeLeaseId, null);
        assert.equal(slot.releasedTaskDispatch, durable.dispatchedAt);
        // Releases predating dispatch capture have the exact lease history but a NULL dispatch.
        const setDispatch = db.prepare("UPDATE worktree_slots SET released_task_dispatch = ? WHERE id = ?");
        setDispatch.run(null, slot.id);
        await tasks.destroyTerminalQuarantines();
        const held = manager.store.slot(slot.id);
        assert.equal(held?.state, "quarantined");
        assert.equal(held.activeLeaseId, null);
        assert.equal(held.lastReleasedLeaseId, lease.leaseId);
        assert.equal(held.lastReleasedOwnerKey, lease.owner.key);
        assert.equal(held.releasedTaskDispatch, null);
        assert.equal(readFileSync(join(slot.path, "local.txt"), "utf8"), "uncommitted");
        setDispatch.run(durable.dispatchedAt, slot.id);
      }
      if (scenario.startsWith("resume")) resumeAt = 2;
      await tasks.destroyTerminalQuarantines();
    }
    if (scenario.startsWith("resume")) {
      assert.equal(registry.getTask(id)?.status, "running");
      assert.equal(manager.store.slot(slot.id)?.state, "quarantined");
      assert.equal(readFileSync(join(slot.path, "local.txt"), "utf8"), "uncommitted");
    } else {
      assert.equal(manager.store.slot(slot.id), null);
      assert.equal(existsSync(slot.path), false);
      const next = acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
        owner: { kind: "manual", key: "fresh" } }));
      assert.notEqual(next.path, slot.path);
    }
  });
}

for (const blocker of [
  "different lease id", "new lease generation at prune", "conflicting durable owner", "different pool root", "missing registration", "replacement registration at prune",
  "tracked session at prune", "claimed retention at prune", "workflow resumed at prune",
  "known occupant", "unknown occupancy at the final check", "report-only during final occupancy", "failed task handoff",
] as const) {
  test(`terminal task quarantine holds on ${blocker}`, async (t) => {
    const { Registry } = await import("../src/server/registry.ts");
    const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
    const { mkTask } = await import("./helpers/session-fixture.ts");
    const { getTask, upsertTask } = await import("../src/server/db.ts");
    const registry = new Registry();
    const repository = repo("terminal-quarantine-blocker-");
    const git = new NativeWorktreeGit();
    let checking = false;
    let reads = 0;
    const empty = (paths: readonly string[]) => new Map(paths.map((path) => [path, { status: "known" as const, occupants: [] }]));
    const { manager } = harness(1, { git, occupancy: async (paths) => {
      if (checking && ++reads === 2) {
        if (blocker === "new lease generation at prune") {
          const changed = db.prepare(`UPDATE worktree_slots SET active_lease_id = ?, version = version + 1
            WHERE path = ? AND state = 'quarantined' AND active_lease_id = ?`)
            .run("replacement-lease", paths[0]!, task.worktreeLeaseId);
          assert.equal(changed.changes, 1);
        }
        if (blocker === "replacement registration at prune") {
          const path = paths[0]!;
          gitIn(repository.clone, "worktree", "remove", "--force", path);
          gitIn(repository.clone, "worktree", "add", "--detach", path, repository.sha);
          writeFileSync(join(path, "local.txt"), "replacement checkout");
        }
        if (blocker === "workflow resumed at prune") {
          db.prepare("UPDATE workflow_runs SET status = 'running' WHERE id = ? AND status = 'completed'").run(id);
        }
        if (blocker === "tracked session at prune") {
          registry.registerSdkSession({ id: "sdk:tracked-at-prune", agent: "claude", name: "Tracked session",
            cwd: paths[0]!, initialState: "idle" });
        }
        if (blocker === "claimed retention at prune") {
          claimTaskWorktreeCleanup({ taskId: id, generation: taskResourceGeneration(task), fingerprint: "quiet",
            token: "concurrent-cleanup", now: Date.now(), early: true });
        }
        if (blocker === "report-only during final occupancy") {
          const previous = process.env.MISSION_WORKTREE_CLEANUP_PREVIEW;
          process.env.MISSION_WORKTREE_CLEANUP_PREVIEW = "report-only";
          t.after(() => {
            if (previous === undefined) delete process.env.MISSION_WORKTREE_CLEANUP_PREVIEW;
            else process.env.MISSION_WORKTREE_CLEANUP_PREVIEW = previous;
          });
        }
        if (blocker === "unknown occupancy at the final check") {
          return new Map(paths.map((path) => [path, { status: "unknown" as const, reason: "final process read failed" }]));
        }
        if (blocker === "known occupant") return new Map(paths.map((cwd) => [cwd, { status: "known" as const,
          occupants: [{ pid: 42, ppid: 1, startRaw: "fixture", startMs: 1, command: "editor", cwd, knownOwner: null }] }]));
      }
      return empty(paths);
    } });
    const tasks = new TaskManager(registry, undefined, undefined, undefined, undefined,
      { occupancy: async (paths) => empty(paths) }, manager);
    registry.applyDiscovery([]);
    const id = `quarantine-${blocker}`;
    const lease = acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
      owner: { kind: "task", key: `${id}:0` } }));
    const task = mkTask({ id, status: "done", repoRoot: repository.clone, provider: "mission",
      worktreePath: lease.path, worktreeLeaseId: lease.leaseId, dispatchedAt: 1, completedAt: Date.now() });
    registry.upsertTask(task);
    const quarantined = manager.store.quarantine(lease.slotId, "state", "dirty", null, Date.now(), lease.slotVersion);
    assert.ok(quarantined);
    writeFileSync(join(lease.path, "local.txt"), "uncommitted");
    if (blocker === "different lease id") registry.upsertTask({ ...task, worktreeLeaseId: "another-lease" });
    if (blocker === "different pool root") registry.upsertTask({ ...task, repoRoot: repository.origin });
    if (blocker === "conflicting durable owner") {
      // Only SQLite sees this second owner. The session inventory cannot mask a missing durable check.
      upsertTask({ ...task, id: `${id}-other`, worktreeLeaseId: "other-lease" });
    }
    if (blocker === "missing registration") t.mock.method(git, "list", async () => ({ ok: true, value: [] }));
    if (blocker === "failed task handoff") {
      db.exec(`CREATE TEMP TRIGGER fail_quarantined_task_handoff BEFORE UPDATE OF worktree_path ON tasks
        WHEN NEW.worktree_path IS NULL AND EXISTS (
          SELECT 1 FROM worktree_slots WHERE path = OLD.worktree_path AND state = 'pruning'
        ) BEGIN SELECT RAISE(ABORT, 'fixture refused handoff after prune intent'); END`);
      t.after(() => { db.exec("DROP TRIGGER fail_quarantined_task_handoff"); });
    }
    if (blocker === "claimed retention at prune") {
      assert.equal(taskOwesWorktreeReturn(task), false);
      const observation = recordTaskWorktreeObservation({ taskId: id, generation: taskResourceGeneration(task),
        fingerprint: "quiet", now: Date.now(), retentionMs: 7 * 86_400_000, verifyDeparture: true });
      assert.equal(observation.row?.cleanupState, "observing");
    }
    if (blocker === "workflow resumed at prune") seedCheckoutWorkflow(id, lease.path, "completed");
    const removal = t.mock.method(manager, "removeTerminalTaskSlot");
    checking = true;
    await tasks.destroyTerminalQuarantines();
    const slot = manager.store.slot(lease.slotId);
    if (blocker === "new lease generation at prune") {
      assert.equal(reads, 2);
      assert.equal((await removal.mock.calls[0]?.result)?.outcome, "conflict");
      assert.deepEqual(slot, { ...quarantined, activeLeaseId: "replacement-lease", version: quarantined.version + 1 });
      assert.equal(getTask(id)?.worktreeLeaseId, lease.leaseId);
    } else {
      assert.deepEqual(slot, quarantined);
    }
    if (blocker === "replacement registration at prune") {
      assert.equal(reads, 2);
      assert.equal((await removal.mock.calls[0]?.result)?.outcome, "conflict");
      await tasks.destroyTerminalQuarantines();
      assert.equal(manager.store.slot(lease.slotId)?.state, "quarantined");
      assert.equal(getTask(id)?.worktreeLeaseId, lease.leaseId);
      assert.equal(readFileSync(join(lease.path, "local.txt"), "utf8"), "replacement checkout");
      return;
    }
    assert.equal(readFileSync(join(lease.path, "local.txt"), "utf8"), "uncommitted");
    if (blocker === "report-only during final occupancy" || blocker === "known occupant") assert.equal(reads, 2);
    if (blocker === "unknown occupancy at the final check") {
      assert.equal(reads, 2);
      assert.deepEqual(await removal.mock.calls[0]?.result, { outcome: "refused", reason: "final process read failed" });
      const durable = getTask(id)!;
      assert.equal(durable.worktreePath, lease.path);
      assert.equal(durable.worktreeLeaseId, lease.leaseId);
    }
    if (blocker === "tracked session at prune" || blocker === "claimed retention at prune" || blocker === "workflow resumed at prune") {
      assert.equal(reads, 2);
      assert.equal((await removal.mock.calls[0]?.result)?.outcome, "conflict");
      const durable = getTask(id)!;
      assert.equal(durable.status, "done");
      assert.equal(taskResourceGeneration(durable), taskResourceGeneration(task));
      assert.equal(durable.worktreePath, lease.path);
      assert.equal(durable.worktreeLeaseId, lease.leaseId);
      if (blocker === "tracked session at prune") {
        assert.equal(registry.getSession("sdk:tracked-at-prune")?.cwd, lease.path);
        assert.equal(tasks.backgroundWorktreeUseBlocker(durable), "a tracked session still uses a checkout");
      } else if (blocker === "workflow resumed at prune") {
        assert.equal(db.prepare("SELECT status FROM workflow_runs WHERE id = ?").get(id)?.status, "running");
      } else {
        assert.equal(getTaskWorktreeRetention(id)?.claimToken, "concurrent-cleanup");
      }
    }
    if (blocker === "missing registration" || blocker === "failed task handoff") {
      assert.equal(removal.mock.callCount(), 1);
      const outcome = await removal.mock.calls[0]!.result;
      if (blocker === "missing registration") {
        assert.deepEqual(outcome, { outcome: "refused", reason: "terminal cleanup requires a registered checkout" });
      } else {
        assert.ok(outcome?.outcome === "outcomeUnknown");
        assert.match(outcome.reason, /fixture refused handoff after prune intent/);
        assert.equal(getTask(id)?.worktreePath, lease.path);
        assert.equal(getTask(id)?.worktreeLeaseId, lease.leaseId);
      }
    }
  });
}

async function quarantinedTaskLease(id: string, status: "failed" | "done" | "running",
  completedAt: number | null, deps: Partial<WorktreeManagerDeps> = {}, dispatchedAt: number | null = 2,
  archives?: import("../src/server/tasks.ts").TaskArchiveGate) {
  const { Registry } = await import("../src/server/registry.ts");
  const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
  const { mkTask } = await import("./helpers/session-fixture.ts");
  const registry = new Registry();
  const { manager } = harness(1, deps);
  const tasks = new TaskManager(registry, undefined, undefined, undefined, archives, {
    occupancy: async (paths) => new Map(paths.map((path) => [path, { status: "known" as const, occupants: [] }])),
  }, manager);
  registry.applyDiscovery([]);
  const repository = repo(`quarantine-${id}-`);
  const request = { repositoryPath: repository.clone, baseSha: repository.sha };
  const lease = acquired(await manager.acquire({ ...request, owner: { kind: "task", key: `${id}:0` } }));
  const task = mkTask({ id, status, sessionId: null, dispatchedAt, completedAt,
    repoRoot: repository.clone, provider: "mission", worktreePath: lease.path, worktreeLeaseId: lease.leaseId });
  registry.upsertTask(task);
  writeFileSync(join(lease.path, "local.txt"), "uncommitted");
  assert.ok(manager.store.quarantine(lease.slotId, "state", "dirty", null, Date.now(), lease.slotVersion));
  return { registry, manager, tasks, lease, task, request };
}

async function pendingTerminalKill(t: TestContext, fixture: Awaited<ReturnType<typeof quarantinedTaskLease>>, releaseBeforeRequest = false) {
  const id = fixture.task.id;
  const { registry, manager, tasks, lease, task } = fixture;
  const { buildApp } = await import("../src/server/routes.ts");
  const { defaultTerminalDeps } = await import("../src/server/terminal/registry.ts");
  const { mkMuxHandle } = await import("./helpers/session-fixture.ts");
  const { releasedTaskResources } = await import("../src/server/dispatcher.ts");
  const sessionId = "terminal-pending-kill";
  // No signalable PID: this stop can succeed only when the pane close acknowledges it.
  const observe = (name: string, startedAt = 1) => registry.applyDiscovery([{ syntheticId: sessionId, agent: "claude", name, nameSource: "tmux",
    cwd: lease.path, gitRoot: lease.path, repoRoot: task.repoRoot, gitBranch: null,
    pid: 0, tty: null, terminals: [mkMuxHandle()], startedAt }]);
  observe("pending kill");
  registry.upsertTask({ ...task, sessionId });

  const release = async (currentLease = lease) => {
    const version = manager.store.slot(currentLease.slotId)!.version;
    assert.equal((await manager.release({ ...currentLease, slotVersion: version }, { ownerAuthorized: true })).outcome, "released");
    const current = registry.getTask(id)!;
    registry.upsertTask({ ...current, ...releasedTaskResources(current, [currentLease.path]) });
    const released = manager.store.slot(currentLease.slotId)!;
    assert.equal(released.lastReleasedLeaseId, currentLease.leaseId);
    assert.equal(released.releasedTaskDispatch, current.dispatchedAt);
    return released;
  };
  if (releaseBeforeRequest) await release();
  const original = registry.getTask(id)!;
  const stopStarted = deferred();
  const acknowledge = deferred();
  const panes = defaultTerminalDeps.multiplexers.tmux.sessions;
  assert.ok(panes?.closeIfOnlyPane);
  const closeIfOnlyPane = panes.closeIfOnlyPane;
  t.after(() => { panes.closeIfOnlyPane = closeIfOnlyPane; });
  panes.closeIfOnlyPane = async () => {
    stopStarted.resolve();
    await acknowledge.promise;
    return { ok: true, outcomeUnknown: false };
  };
  const accepted = t.mock.method(tasks.taskKills, "accept");
  const app = buildApp({ registry, tasks, queues: {} as never, reviews: {} as never });
  const response = app.request(`/api/sessions/${sessionId}/kill`, {
    method: "POST", headers: { host: "127.0.0.1:7317" },
  });
  await stopStarted.promise;
  assert.equal(accepted.mock.callCount(), 0);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const accept = async (expectReceipt = true) => {
    acknowledge.resolve();
    assert.equal((await response).status, 200);
    assert.equal(accepted.mock.callCount(), expectReceipt ? 1 : 0);
    if (expectReceipt) assert.equal(accepted.mock.calls[0]!.arguments[0].taskId, original.id);
  };
  const evict = () => {
    registry.applyDiscovery([]);
    t.mock.timers.tick(8_000);
    assert.equal(registry.getSession(sessionId), undefined);
    assert.equal(tasks.getDurable(id)?.status, "failed");
  };
  return { ...fixture, original, release, accept, evict, observe, sessionId };
}

for (const replacement of [false, true]) {
  test(`terminal task quarantine: ${replacement ? "a replacement invalidates" : "routine terminal discovery preserves"} a pending Kill`, async t => {
    const f = await pendingTerminalKill(t, await quarantinedTaskLease("observed-" + replacement, "running", null));
    f.observe("updated pane title", replacement ? 2 : 1);
    await f.accept();
    f.evict();
    await f.tasks.destroyTerminalQuarantines();
    assert.equal(existsSync(f.lease.path), replacement);
    assert.equal(f.manager.store.slot(f.lease.slotId)?.state ?? null, replacement ? "quarantined" : null);
  });
}

for (const rediscovered of [false, true]) {
  test(`terminal task quarantine: forced retirement waits for ${rediscovered ? "a rediscovered runtime to invalidate Kill" : "confirmed runtime departure"}`, async t => {
    const { openTaskSessionClosure } = await import("../src/server/db.ts");
    const f = await pendingTerminalKill(t, await quarantinedTaskLease("retired-" + rediscovered, "running", null));
    await f.accept();
    openTaskSessionClosure(f.task.id, f.sessionId, Date.now(), Date.now() + 240_000);
    assert.ok(f.registry.retireConcludedMissionSession(f.task.id, f.sessionId));
    t.mock.timers.tick(8_000);
    assert.equal(f.registry.getSession(f.sessionId), undefined);
    assert.equal(f.manager.store.slot(f.lease.slotId)?.killedTaskAttempt, null);
    await f.tasks.destroyTerminalQuarantines();
    assert.equal(readFileSync(join(f.lease.path, "local.txt"), "utf8"), "uncommitted");
    if (rediscovered) f.observe("surviving process");
    f.registry.applyDiscovery([]);
    await f.tasks.destroyTerminalQuarantines();
    assert.equal(existsSync(f.lease.path), rediscovered);
    assert.equal(f.manager.store.slot(f.lease.slotId)?.state ?? null, rediscovered ? "quarantined" : null);
  });
}

test("lease-owned slot state: a terminal task's slot is held while its archive cannot be captured, then rebuilt", async (t) => {
  overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, true);
  let archive: { ok: true } | { ok: false; error: string } = { ok: false, error: "the archive store is offline" };
  const f = await quarantinedTaskLease("archive-held", "done", Date.now(), {}, 2, {
    ensureReady: async () => ({ ok: true }),
    settleBeforeCleanup: async () => archive,
  });
  await f.tasks.destroyTerminalQuarantines();
  const held = f.manager.store.slot(f.lease.slotId);
  assert.equal(held?.state, "quarantined", "the only hold: work not saved anywhere else");
  assert.equal(held.heldReason, "the archive store is offline");
  assert.equal(readFileSync(join(f.lease.path, "local.txt"), "utf8"), "uncommitted");
  // Maintenance never rebuilds a task's slot on its own: only the archive proof may.
  await f.manager.rebuildQuarantined();
  assert.equal(f.manager.store.slot(f.lease.slotId)?.state, "quarantined");
  // A held slot uses none of the pool's capacity, so the next launch is not delayed by it.
  const next = acquired(await f.manager.acquire({ ...f.request, owner: { kind: "manual", key: "beside-held" } }));
  assert.notEqual(next.slotId, f.lease.slotId);
  assert.equal((await f.manager.release(next, { ownerAuthorized: true })).outcome, "released");

  archive = { ok: true };
  await f.tasks.destroyTerminalQuarantines();
  assert.equal(f.manager.store.slot(f.lease.slotId), null, "rebuilt once the archive is captured");
  assert.equal(existsSync(f.lease.path), false);
  assert.match(f.manager.store.pool(f.lease.poolId)?.recentRebuilds[0]?.finding ?? "", /after its task's archive was captured/);
  await f.manager.settleReplacements();
});

for (const leaseOwned of [true, false]) {
  test(`lease-owned slot state ${leaseOwned ? "on" : "off"}: a deleted task's quarantine ${leaseOwned ? "is rebuilt, with no archive left to wait for" : "is left alone"}`, async (t) => {
    overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, leaseOwned);
    const f = await quarantinedTaskLease(`deleted-task-${leaseOwned}`, "done", Date.now());
    f.registry.removeTask(f.task.id);
    await f.tasks.destroyTerminalQuarantines();
    assert.equal(f.manager.store.slot(f.lease.slotId)?.state ?? null, leaseOwned ? null : "quarantined");
    assert.equal(existsSync(f.lease.path), !leaseOwned);
    if (leaseOwned) {
      assert.match(f.manager.store.pool(f.lease.poolId)?.recentRebuilds[0]?.finding ?? "", /after its task was deleted/);
    }
    await f.manager.settleReplacements();
  });
}

for (const leaseOwned of [true, false]) {
  test(`lease-owned slot state ${leaseOwned ? "on" : "off"}: a failed task's quarantine ${leaseOwned ? "is rebuilt whatever ended it" : "still needs its kill receipt"}`, async (t) => {
    overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, leaseOwned);
    const f = await quarantinedTaskLease(`failed-without-kill-${leaseOwned}`, "failed", null);
    assert.equal(f.manager.store.slot(f.lease.slotId)?.killedTaskAttempt, null);
    await f.tasks.destroyTerminalQuarantines();
    assert.equal(f.manager.store.slot(f.lease.slotId)?.state ?? null, leaseOwned ? null : "quarantined");
    assert.equal(existsSync(f.lease.path), !leaseOwned);
    await f.manager.settleReplacements();
  });
}

test("terminal task quarantine removes a clean checkout with an initialized submodule", async () => {
  const f = await quarantinedTaskLease("initialized-submodule", "done", Date.now());
  const sub = repo("submodule-source-");
  rmSync(join(f.lease.path, "local.txt"));
  gitIn(f.lease.path, "-c", "protocol.file.allow=always", "submodule", "add", sub.clone, "dep");
  gitIn(f.lease.path, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "Add submodule");
  assert.equal(gitIn(f.lease.path, "status", "--porcelain"), "");
  assert.ok(existsSync(join(f.lease.path, "dep", ".git")));
  await f.tasks.destroyTerminalQuarantines();
  assert.equal(f.manager.store.slot(f.lease.slotId), null);
  assert.equal(existsSync(f.lease.path), false);
});

test("terminal task quarantine frees an eligible slot after its remote is removed", async () => {
  const f = await quarantinedTaskLease("missing-remote", "done", Date.now());
  gitIn(f.task.repoRoot, "remote", "remove", "origin");
  await f.tasks.destroyTerminalQuarantines();
  assert.equal(f.manager.store.slot(f.lease.slotId), null);
  assert.equal(existsSync(f.lease.path), false);
});

for (const race of ["redispatch", "eviction"] as const) {
  test(`terminal task quarantine: ${race} while Kill is awaiting acknowledgement`, async (t) => {
    const { registry, manager, tasks, lease, task, request, original, accept, evict } =
      await pendingTerminalKill(t, await quarantinedTaskLease(`pending-kill-${race}`, "running", null));
    const newer = { ...original, dispatchedAt: 3 };
    if (race === "redispatch") registry.upsertTask(newer);
    else {
      evict();
      assert.equal(manager.store.slot(lease.slotId)?.killedTaskAttempt, null);
      await tasks.destroyTerminalQuarantines();
      assert.equal(readFileSync(join(lease.path, "local.txt"), "utf8"), "uncommitted");
    }
    await accept();
    if (race === "eviction") {
      assert.equal(manager.store.slot(lease.slotId)?.killedTaskAttempt, JSON.stringify([task.id, task.dispatchedAt, lease.leaseId]));
      await tasks.destroyTerminalQuarantines();
      assert.equal(manager.store.slot(lease.slotId), null);
      assert.equal(existsSync(lease.path), false);
      const next = acquired(await manager.acquire({ ...request, owner: { kind: "manual", key: "after-eviction" } }));
      assert.notEqual(next.slotId, lease.slotId);
      return;
    }
    evict();
    assert.equal(manager.store.slot(lease.slotId)?.killedTaskAttempt, null);
    await tasks.destroyTerminalQuarantines();
    const held = manager.store.slot(lease.slotId);
    assert.equal(held?.state, "quarantined");
    assert.equal(held.activeLeaseId, lease.leaseId);
    assert.equal(readFileSync(join(lease.path, "local.txt"), "utf8"), "uncommitted");
    const durable = tasks.getDurable(task.id);
    assert.equal(durable?.sessionId, null);
    assert.equal(durable.dispatchedAt, newer.dispatchedAt);
    assert.equal(durable.worktreePath, lease.path);
    assert.equal(durable.worktreeLeaseId, lease.leaseId);
  });
}

for (const timing of ["before acknowledgement", "after acknowledgement"] as const) {
  test(`terminal task quarantine: verified Kill follows an exact release ${timing}`, async (t) => {
    const fixture = await quarantinedTaskLease(`release-${timing}`, "running", null);
    const { manager, tasks, lease, task, request, release, accept, evict } = await pendingTerminalKill(t, fixture);
    if (timing === "after acknowledgement") await accept();
    const released = await release();
    writeFileSync(join(lease.path, "local.txt"), "work after release");
    assert.ok(manager.store.quarantine(released.id, "state", "dirty", null, Date.now(), released.version));
    if (timing === "before acknowledgement") await accept();
    assert.equal(manager.store.slot(lease.slotId)?.killedTaskAttempt, null);
    assert.equal(tasks.getDurable(task.id)?.worktreeLeaseId, null);
    evict();
    assert.equal(manager.store.slot(lease.slotId)?.killedTaskAttempt, JSON.stringify([task.id, task.dispatchedAt, lease.leaseId]));
    await tasks.destroyTerminalQuarantines();
    assert.equal(manager.store.slot(lease.slotId), null);
    assert.equal(existsSync(lease.path), false);
    const next = acquired(await manager.acquire({ ...request, owner: { kind: "manual", key: "after-release" } }));
    assert.notEqual(next.slotId, lease.slotId);
  });
}

test("terminal task quarantine: acknowledged Kill cannot transfer to a later release with an identical task generation", async t => {
  const { registry, manager, tasks, lease, task, original, request, release, accept, evict } =
    await pendingTerminalKill(t, await quarantinedTaskLease("replacement-during-stop", "running", null), true);
  await accept();
  const replacement = acquired(await manager.acquire({ ...request, owner: lease.owner }));
  assert.equal(replacement.slotId, lease.slotId);
  assert.notEqual(replacement.leaseId, lease.leaseId);
  registry.upsertTask({ ...original, provider: "mission", worktreePath: replacement.path, worktreeLeaseId: replacement.leaseId });
  const released = await release(replacement);
  assert.equal(taskResourceGeneration(registry.getTask(task.id)!), taskResourceGeneration(original));
  writeFileSync(join(replacement.path, "local.txt"), "replacement checkout");
  assert.ok(manager.store.quarantine(released.id, "state", "dirty", null, Date.now(), released.version));
  evict();
  assert.equal(manager.store.slot(released.id)?.killedTaskAttempt, null);
  await tasks.destroyTerminalQuarantines();
  assert.equal(manager.store.slot(released.id)?.lastReleasedLeaseId, replacement.leaseId);
  assert.equal(readFileSync(join(replacement.path, "local.txt"), "utf8"), "replacement checkout");
});

test("terminal task quarantine: verified Kill frees the unchanged sibling and preserves the re-granted checkout", async t => {
  const fixture = await quarantinedTaskLease("sibling-at-kill", "running", null);
  const { manager, tasks, task, lease } = fixture;
  const secondary = repo("sibling-secondary-");
  const request = { repositoryPath: secondary.clone, baseSha: secondary.sha };
  const second = acquired(await manager.acquire({ ...request, owner: { kind: "task", key: `${task.id}:1` } }));
  const multi = { ...task, extraRepos: [{ repoRoot: secondary.clone, worktreePath: second.path,
    worktreeLeaseId: second.leaseId, provider: "mission" as const, branch: null, baseSha: secondary.sha,
    prUrl: null, prState: null, mergedAt: null }] };
  const { release, accept, evict } = await pendingTerminalKill(t, { ...fixture, task: multi });
  await accept();
  await release(second);
  const next = acquired(await manager.acquire({ ...request, owner: { kind: "manual", key: "replacement" } }));
  assert.equal(next.slotId, second.slotId);
  assert.notEqual(next.leaseId, second.leaseId);
  writeFileSync(join(next.path, "keep.txt"), "new owner's work");
  const held = manager.store.quarantine(next.slotId, "state", "dirty", null, Date.now(), next.slotVersion);
  assert.ok(held);
  evict();
  assert.equal(manager.store.slot(lease.slotId)?.killedTaskAttempt, JSON.stringify([task.id, task.dispatchedAt, lease.leaseId]));
  assert.equal(manager.store.slot(next.slotId)?.killedTaskAttempt, null);
  await tasks.destroyTerminalQuarantines();
  assert.equal(manager.store.slot(lease.slotId), null);
  assert.equal(existsSync(lease.path), false);
  assert.deepEqual(manager.store.slot(next.slotId), held);
  assert.equal(readFileSync(join(next.path, "keep.txt"), "utf8"), "new owner's work");
});

test("terminal task quarantine: receipt recovery cannot infer uncaptured leases from a task resource hash", async () => {
  const { TaskKillReceipts } = await import("../src/server/task-kill-receipts.ts");
  const { registry, manager, lease, task } = await quarantinedTaskLease("uncaptured-lease", "running", null);
  const sessionId = "uncaptured-session";
  const running = { ...task, sessionId };
  registry.upsertTask(running);
  // The live checkout still matches the hash, but this receipt names no lease.
  db.prepare("INSERT INTO task_kill_receipts (id, task_id, session_id, generation) VALUES (?, ?, ?, ?)")
    .run("uncaptured", task.id, sessionId, taskResourceGeneration(running));
  const recovered = new TaskKillReceipts(() => assert.fail("recovery published unverified proof"));
  recovered.recoverAfterDiscovery(id => id === sessionId);
  assert.equal(db.prepare("SELECT id FROM task_kill_receipts WHERE id = 'uncaptured'").get(), undefined);
  assert.equal(manager.store.slot(lease.slotId)?.killedTaskAttempt, null);
  assert.equal(readFileSync(join(lease.path, "local.txt"), "utf8"), "uncommitted");
});

test("terminal task quarantine: receipt deletion failure still invalidates restored ownership", async t => {
  const f = await pendingTerminalKill(t, await quarantinedTaskLease("cannot-delete-receipt", "running", null));
  await f.accept();
  db.exec(`CREATE TEMP TRIGGER refuse_receipt_delete BEFORE DELETE ON task_kill_receipts
    BEGIN SELECT RAISE(ABORT, 'receipt delete failed'); END`);
  t.after(() => { db.exec("DROP TRIGGER refuse_receipt_delete"); });
  const warnings = t.mock.method(console, "warn", () => {});
  f.observe("replacement runtime", 2);
  assert.ok(warnings.mock.calls.some(call => call.arguments.map(String).join(" ").includes("receipt delete failed")));
  assert.equal(db.prepare(`SELECT count(*) AS n FROM task_kill_receipt_leases l JOIN task_kill_receipts r
    ON r.id = l.receipt_id WHERE r.task_id = ?`).get(f.task.id)?.n, 0);
  f.evict();
  await f.tasks.destroyTerminalQuarantines();
  assert.equal(f.manager.store.slot(f.lease.slotId)?.killedTaskAttempt, null);
  assert.equal(readFileSync(join(f.lease.path, "local.txt"), "utf8"), "uncommitted");
});

for (const stage of ["lease lookup", "receipt write", "proof promotion"] as const) {
  test(`terminal task quarantine: failed ${stage} preserves the accepted Kill, task settlement and checkout`, async t => {
    const { setTelemetryConfig } = await import("../src/server/telemetry/config.ts");
    assert.ok(setTelemetryConfig({ enabled: true }).ok);
    t.after(() => { setTelemetryConfig({ enabled: false }); });
    const fixture = await quarantinedTaskLease(`kill-error-${stage}`, "running", null);
    const diagnostic = t.mock.method(console, "warn", () => {});
    if (stage === "lease lookup") {
      // SQLite refuses the receipt's pool lookup until the runtime has received Kill.
      db.exec("CREATE TEMP VIEW worktree_pools AS SELECT * FROM missing_kill_lookup_source");
    }
    let pending;
    try {
      pending = await pendingTerminalKill(t, fixture);
    } finally {
      if (stage === "lease lookup") db.exec("DROP VIEW temp.worktree_pools");
    }
    const { manager, tasks, lease, task, accept, evict } = pending;
    if (stage !== "lease lookup") {
      const operation = stage === "receipt write" ? "INSERT ON task_kill_receipt_leases" : "UPDATE OF killed_task_attempt ON worktree_slots";
      db.exec(`CREATE TEMP TRIGGER refuse_kill_proof BEFORE ${operation}
        BEGIN SELECT RAISE(ABORT, 'fixture refused Kill proof'); END`);
      t.after(() => { db.exec("DROP TRIGGER refuse_kill_proof"); });
    }
    const receipt = () => db.prepare("SELECT id FROM task_kill_receipts WHERE task_id = ?").get(task.id);
    await accept(stage !== "lease lookup");
    assert.equal(Boolean(receipt()), stage === "proof promotion");
    const intent = db.prepare(`SELECT json_extract(facts_json, '$.outcome') AS outcome FROM telemetry_journal
      WHERE name = 'mission.session.kill.requested' AND json_extract(refs_json, '$.task_id') = ?`).get(task.id);
    assert.equal(intent?.outcome, "accepted");
    evict();
    assert.ok(diagnostic.mock.calls.some(call => call.arguments.map(String).join(" ").includes(
      stage === "lease lookup" ? "missing_kill_lookup_source" : "fixture refused Kill proof")));
    await tasks.destroyTerminalQuarantines();
    const settled = tasks.getDurable(task.id);
    assert.equal(settled?.status, "failed");
    assert.equal(settled.sessionId, null);
    assert.equal(settled.worktreeLeaseId, lease.leaseId);
    assert.equal(manager.store.slot(lease.slotId)?.killedTaskAttempt, null);
    assert.equal(manager.store.slot(lease.slotId)?.state, "quarantined");
    assert.equal(readFileSync(join(lease.path, "local.txt"), "utf8"), "uncommitted");
  });
}

for (const arrival of ["tracked session", "process"] as const) {
  test(`terminal task quarantine preserves the checkout when a ${arrival} arrives during clean removal preflight`, async () => {
    const statusStarted = deferred();
    const resumeStatus = deferred();
    let occupied = false;
    let removeCommands = 0;
    const git = new NativeWorktreeGit({
      run: async (bin, args, options) => {
        const result = await run(bin, args, options);
        if (args.includes("status") && args.includes("--porcelain=v1")) {
          statusStarted.resolve();
          await resumeStatus.promise;
        }
        return result;
      },
      prepare: async (...args) => {
        const start = await prepareRun(...args);
        return start && (onSpawn => { removeCommands++; return start(onSpawn); });
      },
    });
    const { registry, manager, tasks, lease, task } = await quarantinedTaskLease(`clean-${arrival}`, "done", Date.now(), {
      git, occupancy: async paths => new Map(paths.map(cwd => [cwd, { status: "known", occupants: occupied ?
        [{ pid: 42, ppid: 1, startRaw: "fixture", startMs: 1, command: "editor", cwd, knownOwner: null }] : [] }])),
    });
    gitIn(lease.path, "add", "local.txt");
    gitIn(lease.path, "commit", "-qm", "work only in this checkout");
    const before = manager.store.slot(lease.slotId);
    const pending = tasks.destroyTerminalQuarantines();
    try {
      await Promise.race([statusStarted.promise, pending.then(() => assert.fail("expected clean removal preflight"))]);
      assert.equal(tasks.getDurable(task.id)?.worktreeLeaseId, lease.leaseId);
      if (arrival === "process") occupied = true;
      else registry.registerSdkSession({ id: "sdk:resumed-in-clean-slot", agent: "claude", name: "resumed",
        cwd: lease.path, initialState: "idle" });
    } finally {
      resumeStatus.resolve();
      await pending;
    }
    assert.equal(removeCommands, 0);
    assert.deepEqual(manager.store.slot(lease.slotId), before);
    assert.equal(tasks.getDurable(task.id)?.worktreeLeaseId, lease.leaseId);
    assert.equal(readFileSync(join(lease.path, "local.txt"), "utf8"), "uncommitted");
  });
}

test("terminal task quarantine rechecks ownership after the injected executor prepares Git removal", async () => {
  const preparing = deferred();
  const resume = deferred();
  let started = false;
  const git = new NativeWorktreeGit({
    run,
    prepare: async (bin, args, options) => {
      assert.equal(bin, "git");
      assert.ok(args.includes("remove"));
      const start = await prepareRun(bin, args, options);
      assert.ok(start);
      preparing.resolve();
      await resume.promise;
      return onSpawn => { started = true; return start(onSpawn); };
    },
  });
  const { tasks, manager, registry, lease, task } = await quarantinedTaskLease("executor-prepare", "done", Date.now(), { git });
  const pending = tasks.destroyTerminalQuarantines();
  try {
    await Promise.race([preparing.promise, pending.then(() => assert.fail("removal skipped preparation"))]);
    registry.registerSdkSession({ id: "sdk:arrived-during-prepare", agent: "claude", name: "resumed",
      cwd: lease.path, initialState: "idle" });
  } finally {
    resume.resolve();
    await pending;
  }
  assert.equal(started, false);
  assert.equal(manager.store.slot(lease.slotId)?.state, "quarantined");
  assert.equal(tasks.getDurable(task.id)?.worktreeLeaseId, lease.leaseId);
  assert.equal(readFileSync(join(lease.path, "local.txt"), "utf8"), "uncommitted");
});

for (const scratch of [false, true]) {
  test(`terminal task quarantine removes a ${scratch ? "scratch-only" : "clean"} checkout in one Git command after preflight`, async () => {
    const mutations: string[][] = [];
    const git = new NativeWorktreeGit({
      run: (bin, args, options) => {
        if (args.includes("clean") || args.includes("remove")) mutations.push(args);
        return run(bin, args, options);
      },
      prepare: async (bin, args, options) => {
        const start = await prepareRun(bin, args, options);
        return start && (onSpawn => { mutations.push(args); return start(onSpawn); });
      },
    });
    const { manager, tasks, lease } = await quarantinedTaskLease(`prepared-${scratch}`, "done", Date.now(), { git });
    rmSync(join(lease.path, "local.txt"));
    if (scratch) {
      mkdirSync(join(lease.path, ".pipeline"));
      writeFileSync(join(lease.path, ".pipeline", "DONE"), "done");
    }
    mutations.length = 0;
    await tasks.destroyTerminalQuarantines();
    assert.equal(mutations.length, 1);
    assert.ok(mutations[0]!.includes("remove"));
    assert.equal(mutations[0]!.includes("--force"), scratch);
    assert.equal(manager.store.slot(lease.slotId), null);
    assert.equal(existsSync(lease.path), false);
  });
}

test("terminal task quarantine holds a replacement registered before the first scan of a legacy lease", async () => {
  const { manager, tasks, lease, task, request } = await quarantinedTaskLease("legacy-registration", "done", Date.now());
  db.prepare("UPDATE worktree_slots SET terminal_registration = NULL WHERE id = ?").run(lease.slotId);
  gitIn(task.repoRoot, "worktree", "remove", "--force", lease.path);
  gitIn(task.repoRoot, "worktree", "add", "--detach", lease.path, request.baseSha);
  writeFileSync(join(lease.path, "replacement.txt"), "replacement local work");

  await tasks.destroyTerminalQuarantines();
  await tasks.destroyTerminalQuarantines();
  const held = manager.store.slot(lease.slotId);
  assert.equal(held?.state, "quarantined");
  assert.equal(held.activeLeaseId, lease.leaseId);
  assert.equal(db.prepare("SELECT terminal_registration FROM worktree_slots WHERE id = ?")
    .get(lease.slotId)?.terminal_registration, null);
  assert.equal(tasks.getDurable(task.id)?.worktreeLeaseId, lease.leaseId);
  assert.equal(readFileSync(join(lease.path, "replacement.txt"), "utf8"), "replacement local work");
});

test("terminal task quarantine waits for a done task's completion timestamp", async () => {
  const { registry, manager, tasks, lease, task } = await quarantinedTaskLease("missing-timestamp", "done", null);
  await tasks.destroyTerminalQuarantines();
  const held = manager.store.slot(lease.slotId);
  assert.equal(held?.state, "quarantined");
  assert.equal(held.activeLeaseId, lease.leaseId);
  assert.equal(readFileSync(join(lease.path, "local.txt"), "utf8"), "uncommitted");
  const durable = tasks.getDurable(task.id);
  assert.equal(durable?.status, "done");
  assert.equal(durable.completedAt, null);
  assert.equal(durable.worktreePath, lease.path);
  assert.equal(durable.worktreeLeaseId, lease.leaseId);

  registry.upsertTask({ ...durable, completedAt: Date.now() });
  await tasks.destroyTerminalQuarantines();
  assert.equal(manager.store.slot(lease.slotId), null);
  assert.equal(existsSync(lease.path), false);
});

test("terminal task quarantine records the operator recovery when Git unregisters a surviving checkout", async () => {
  const git = new NativeWorktreeGit({ run, prepare: async (...args) => {
    const start = await prepareRun(...args);
    return start && (() => {
      const checkout = args[1].at(-1)!;
      const admin = gitIn(checkout, "rev-parse", "--absolute-git-dir");
      renameSync(admin, join(tempDir("lost-registration-"), "admin"));
      return Promise.resolve({ code: 1, stderr: "directory remained", stdout: "", outcomeUnknown: false, overflowed: false });
    });
  } });
  const f = await quarantinedTaskLease("partial-git-removal", "done", Date.now(), { git });
  await f.tasks.destroyTerminalQuarantines();
  assert.equal(f.tasks.getDurable(f.task.id)?.worktreeLeaseId, null);
  assert.equal(f.manager.store.slot(f.lease.slotId)?.state, "pruning");
  await f.manager.reconcile();
  const held = f.manager.store.slot(f.lease.slotId);
  assert.equal(held?.state, "quarantined");
  assert.match(held.quarantineReason ?? "", /explicit Destroy/);
  await f.tasks.destroyTerminalQuarantines();
  assert.equal(readFileSync(join(f.lease.path, "local.txt"), "utf8"), "uncommitted");
});

test("terminal task quarantine preserves a sibling deadline until its own files change", async () => {
  const f = await quarantinedTaskLease("sibling-deadline", "done", Date.now());
  const other = repo("retained-sibling-");
  const lease = acquired(await f.manager.acquire({ repositoryPath: other.clone, baseSha: other.sha,
    owner: { kind: "task", key: f.task.id + ":1" } }));
  const multi = { ...f.task, extraRepos: [{ repoRoot: other.clone, provider: "mission" as const, worktreePath: lease.path,
    worktreeLeaseId: lease.leaseId, branch: null, baseSha: other.sha, prUrl: null, prState: null, mergedAt: null }] };
  f.registry.upsertTask(multi);
  const observe = async (now: number) => {
    const current = f.tasks.getDurable(f.task.id)!;
    const activity = await f.tasks.backgroundWorktreeActivity(current);
    assert.equal(activity.kind, "known");
    return recordTaskWorktreeObservation({taskId: current.id, generation: taskResourceGeneration(current),
      fingerprint: activity.digest, verifyDeparture: true, now, retentionMs: 7 * 86400_000});
  };
  const start = Date.now();
  const seeded = await observe(start);
  await f.tasks.destroyTerminalQuarantines();
  assert.equal(f.manager.store.slot(f.lease.slotId), null);
  assert.equal(existsSync(lease.path), true);
  const unchanged = await observe(start + 1000);
  assert.equal(unchanged.outcome, "unchanged");
  assert.equal(unchanged.row?.cleanupDueAt, seeded.row?.cleanupDueAt);
  writeFileSync(join(lease.path, "edit.txt"), "new work");
  const edited = await observe(start + 2000);
  assert.equal(edited.outcome, "changed");
  assert.equal(edited.row?.lastChangedAt, start + 2000);
  assert.ok(edited.row!.cleanupDueAt > unchanged.row!.cleanupDueAt);
});

test("terminal task quarantine recovers capacity after Git removal fails following the committed handoff", async () => {
  let failRemove = true;
  let failures = 0;
  const git = new NativeWorktreeGit({ run, prepare: async (...args) => {
    const start = await prepareRun(...args);
    return start && (onSpawn => {
      if (!failRemove) return start(onSpawn);
      failures++;
      return Promise.resolve({ code: 1, stderr: "fixture Git removal failure", stdout: "", outcomeUnknown: false, overflowed: false });
    });
  } });
  const { registry, manager, tasks, lease, task, request } = await quarantinedTaskLease("prune-retry", "done", Date.now(), { git });
  await tasks.destroyTerminalQuarantines();
  assert.equal(failures, 1);
  const pending = manager.store.slot(lease.slotId);
  assert.equal(pending?.state, "pruning");
  assert.equal(pending.activeLeaseId, null);
  assert.equal(pending.lastReleasedLeaseId, lease.leaseId);
  assert.equal(pending.releasedTaskDispatch, task.dispatchedAt);
  assert.equal(readFileSync(join(lease.path, "local.txt"), "utf8"), "uncommitted");
  for (const settled of [tasks.getDurable(task.id), registry.getTask(task.id)]) {
    assert.equal(settled?.status, "done");
    assert.equal(settled.worktreePath, null);
    assert.equal(settled.worktreeLeaseId, null);
  }

  failRemove = false;
  await manager.reconcile();
  assert.equal(manager.store.slot(lease.slotId)?.state, "quarantined");
  await tasks.destroyTerminalQuarantines();
  assert.equal(manager.store.slot(lease.slotId), null);
  assert.equal(existsSync(lease.path), false);
  const next = acquired(await manager.acquire({ ...request, owner: { kind: "manual", key: "after-retry" } }));
  assert.equal(next.poolId, lease.poolId);
  assert.notEqual(next.slotId, lease.slotId);
});

for (const claim of ["redispatch before release", "missing dispatch at claim"] as const) {
  test(`terminal task quarantine: ${claim} cannot authorize the released lease`, async () => {
    const { releasedTaskResources } = await import("../src/server/dispatcher.ts");
    const { manager, registry, tasks, lease, task } = await quarantinedTaskLease(claim, "running", null,
      {}, claim === "missing dispatch at claim" ? null : 2);
    const newer = { ...task, dispatchedAt: 3 };
    registry.upsertTask(newer);
    const current = manager.store.slot(lease.slotId)!;
    assert.equal((await manager.release({ ...lease, slotVersion: current.version }, { ownerAuthorized: true })).outcome, "released");
    const released = manager.store.slot(lease.slotId)!;
    assert.equal(released.lastReleasedLeaseId, lease.leaseId);
    assert.equal(released.releasedTaskDispatch, null);
    writeFileSync(join(lease.path, "local.txt"), "local work after release");
    assert.ok(manager.store.quarantine(released.id, "state", "dirty", null, Date.now(), released.version));
    registry.upsertTask({ ...newer, ...releasedTaskResources(newer, [lease.path]), status: "done", completedAt: Date.now() });
    assert.equal(tasks.getDurable(task.id)?.worktreeLeaseId, null);
    await tasks.destroyTerminalQuarantines();
    assert.equal(manager.store.slot(lease.slotId)?.state, "quarantined");
    assert.equal(manager.store.slot(lease.slotId)?.lastReleasedLeaseId, lease.leaseId);
    assert.equal(readFileSync(join(lease.path, "local.txt"), "utf8"), "local work after release");
  });
}

test("terminal task quarantine holds a failed task's exact lease when Kill proof belongs to an earlier dispatch", async () => {
  const id = "stale-kill";
  const { manager, tasks, lease, task } = await quarantinedTaskLease(id, "failed", Date.now());
  const setProof = db.prepare("UPDATE worktree_slots SET killed_task_attempt = ? WHERE id = ?");
  const staleProof = JSON.stringify([id, 1, lease.leaseId]);
  setProof.run(staleProof, lease.slotId);

  await tasks.destroyTerminalQuarantines();
  const held = manager.store.slot(lease.slotId);
  assert.equal(held?.state, "quarantined");
  assert.equal(held.activeLeaseId, lease.leaseId);
  assert.equal(held.killedTaskAttempt, staleProof);
  assert.equal(readFileSync(join(lease.path, "local.txt"), "utf8"), "uncommitted");
  const durable = tasks.getDurable(id);
  assert.equal(durable?.worktreePath, lease.path);
  assert.equal(durable.worktreeLeaseId, lease.leaseId);

  // Change only the dispatch in the proof to confirm every other prerequisite was satisfied.
  setProof.run(JSON.stringify([id, task.dispatchedAt, lease.leaseId]), lease.slotId);
  await tasks.destroyTerminalQuarantines();
  assert.equal(manager.store.slot(lease.slotId), null);
  assert.equal(existsSync(lease.path), false);
});

test("terminal task quarantine: released checkout is removed by the worktrees_changed nudge before periodic observation", { timeout: 60_000 }, async (t) => {
  const { Registry } = await import("../src/server/registry.ts");
  const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
  const { mkTask } = await import("./helpers/session-fixture.ts");
  const { TaskWorktreeRetentionObserver, subscribeNativeLeaseReturns, defaultRetentionObserverDeps,
    RETENTION_NUDGE_DELAY_MS } = await import("../src/server/task-worktree-retention.ts");
  const registry = new Registry();
  const { manager } = harness(1, { publishChanged: () => registry.emitWorktreesChanged() });
  const tasks = new TaskManager(registry, undefined, undefined, undefined, undefined, {
    occupancy: async (paths) => new Map(paths.map((path) => [path, { status: "known" as const, occupants: [] }])),
  }, manager);
  registry.applyDiscovery([]);
  const repository = repo("quarantine-released-nudge-");
  const task = mkTask({ id: "released-nudge", status: "done", repoRoot: repository.clone,
    dispatchedAt: 1, completedAt: Date.now() });
  const request = { repositoryPath: repository.clone, baseSha: repository.sha };
  const lease = acquired(await manager.acquire({ ...request, owner: { kind: "task", key: `${task.id}:0` } }));
  registry.upsertTask({ ...task, worktreePath: lease.path, provider: "mission", worktreeLeaseId: lease.leaseId });
  assert.equal((await manager.release(lease)).outcome, "released");
  registry.upsertTask(task);

  // Drive only the short timer. The initial pass must finish before quarantine so it
  // cannot account for the removal, and the periodic callback stays pending throughout.
  const scheduled = new Map<number, () => void>();
  const periodicScheduled = deferred();
  const targetedScan = deferred();
  const observer = new TaskWorktreeRetentionObserver({
    ...defaultRetentionObserverDeps,
    listTasks: () => registry.listTasks(),
    destroyTerminalQuarantines: async () => {
      await tasks.destroyTerminalQuarantines();
      if (scheduled.has(defaultRetentionObserverDeps.intervalMs)) targetedScan.resolve();
    },
    schedule: (fn, delay) => {
      scheduled.set(delay, fn);
      if (delay === defaultRetentionObserverDeps.intervalMs) periodicScheduled.resolve();
      return () => { scheduled.delete(delay); };
    },
  });
  t.after(() => observer.stop());
  observer.start();
  await periodicScheduled.promise;
  t.after(subscribeNativeLeaseReturns(registry, observer));
  assert.equal(scheduled.has(RETENTION_NUDGE_DELAY_MS), false);
  writeFileSync(join(lease.path, "local.txt"), "work left after release");
  const blocked = await manager.acquire({ ...request, owner: { kind: "manual", key: "next" } });
  assert.equal(blocked.outcome, "notAcquired");
  assert.equal(manager.store.slot(lease.slotId)?.state, "quarantined");
  const nudge = scheduled.get(RETENTION_NUDGE_DELAY_MS);
  assert.ok(nudge, "the allocator's quarantine publication scheduled a targeted pass");
  nudge();
  await targetedScan.promise;
  assert.equal(manager.store.slot(lease.slotId), null);
  assert.equal(existsSync(lease.path), false);
});

test("terminal task quarantine removes an exact released secondary slot and preserves the primary checkout", async () => {
  const { Registry } = await import("../src/server/registry.ts");
  const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
  const { mkTask } = await import("./helpers/session-fixture.ts");
  const { releasedTaskResources } = await import("../src/server/dispatcher.ts");
  const { getTask } = await import("../src/server/db.ts");
  const registry = new Registry();
  const { manager } = harness(1);
  const tasks = new TaskManager(registry, undefined, undefined, undefined, undefined, {
    occupancy: async (paths) => new Map(paths.map((path) => [path, { status: "known" as const, occupants: [] }])),
  }, manager);
  registry.applyDiscovery([]);
  const id = "secondary-release";
  const primary = repo("quarantine-primary-");
  const secondary = repo("quarantine-secondary-");
  const first = acquired(await manager.acquire({ repositoryPath: primary.clone, baseSha: primary.sha,
    owner: { kind: "task", key: `${id}:0` } }));
  const second = acquired(await manager.acquire({ repositoryPath: secondary.clone, baseSha: secondary.sha,
    owner: { kind: "task", key: `${id}:1` } }));
  const task = mkTask({ id, status: "done", dispatchedAt: 1, completedAt: Date.now(),
    repoRoot: primary.clone, worktreePath: first.path, provider: "mission", worktreeLeaseId: first.leaseId,
    extraRepos: [{ repoRoot: secondary.clone, worktreePath: second.path, provider: "mission",
      worktreeLeaseId: second.leaseId, branch: null, baseSha: secondary.sha, prUrl: null, prState: null, mergedAt: null }] });
  registry.upsertTask(task);
  writeFileSync(join(first.path, "keep.txt"), "primary local work");
  const primarySlot = manager.store.slot(first.slotId);
  assert.equal((await manager.release(second)).outcome, "released");
  registry.upsertTask({ ...task, ...releasedTaskResources(task, [second.path]) });
  const released = manager.store.slot(second.slotId)!;
  assert.equal(released.lastReleasedLeaseId, second.leaseId);
  assert.equal(released.releasedTaskDispatch, task.dispatchedAt);
  writeFileSync(join(second.path, "local.txt"), "work left after release");
  assert.ok(manager.store.quarantine(second.slotId, "state", "dirty", null, Date.now(), released.version));
  await tasks.destroyTerminalQuarantines();
  assert.equal(manager.store.slot(second.slotId), null);
  assert.equal(existsSync(second.path), false);
  assert.deepEqual(manager.store.slot(first.slotId), primarySlot);
  assert.equal(readFileSync(join(first.path, "keep.txt"), "utf8"), "primary local work");
  const durable = getTask(id)!;
  assert.equal(durable.worktreePath, first.path);
  assert.equal(durable.worktreeLeaseId, first.leaseId);
  assert.equal(durable.extraRepos[0]?.worktreePath, null);
  assert.equal(durable.extraRepos[0]?.worktreeLeaseId, null);
});

test("terminal task quarantine removes the exact released dispatch after an orphaned checkout regains registration", async () => {
  const { Registry } = await import("../src/server/registry.ts");
  const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
  const { mkTask } = await import("./helpers/session-fixture.ts");
  const { releasedTaskResources } = await import("../src/server/dispatcher.ts");
  const registry = new Registry();
  const { manager } = harness(1);
  const tasks = new TaskManager(registry, undefined, undefined, undefined, undefined, {
    occupancy: async (paths) => new Map(paths.map((path) => [path, { status: "known" as const, occupants: [] }])),
  }, manager);
  registry.applyDiscovery([]);
  const repository = repo("quarantine-orphan-release-");
  const id = "orphan-release";
  const lease = acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "task", key: `${id}:0` } }));
  const task = mkTask({ id, status: "done", dispatchedAt: 1, completedAt: Date.now(), repoRoot: repository.clone,
    provider: "mission", worktreePath: lease.path, worktreeLeaseId: lease.leaseId });
  registry.upsertTask(task);
  const localFile = join(lease.path, "local.txt");
  writeFileSync(localFile, "uncommitted");
  // Move only this fixture's administrative directory. The checkout remains in place
  // throughout release, and restoring the directory restores the very same registration.
  const gitDir = gitIn(lease.path, "rev-parse", "--absolute-git-dir");
  const saved = join(tempDir("held-registration-"), "registration");
  renameSync(gitDir, saved);
  try {
    assert.equal(manager.store.slot(lease.slotId)?.state, "leased");
    assert.equal((await manager.release(lease, { ownerAuthorized: true })).outcome, "released");
    const slot = manager.store.slot(lease.slotId)!;
    assert.equal(slot.state, "quarantined");
    assert.equal(slot.activeLeaseId, null);
    assert.equal(slot.lastReleasedLeaseId, lease.leaseId);
    assert.equal(slot.lastReleasedOwnerKey, lease.owner.key);
    assert.equal(slot.releasedTaskDispatch, task.dispatchedAt);
    registry.upsertTask({ ...task, ...releasedTaskResources(task, [lease.path]) });
    assert.equal(tasks.getDurable(id)?.worktreeLeaseId, null);
    assert.equal(tasks.getDurable(id)?.worktreePath, null);
    await tasks.destroyTerminalQuarantines();
    assert.equal(manager.store.slot(lease.slotId)?.state, "quarantined");
    assert.equal(readFileSync(localFile, "utf8"), "uncommitted");
  } finally {
    renameSync(saved, gitDir);
  }
  await tasks.destroyTerminalQuarantines();
  assert.equal(manager.store.slot(lease.slotId), null);
  assert.equal(existsSync(lease.path), false);
});

test("lease-owned slot state: the inventory promises a rebuild only to a slot the rebuild would take", async (t) => {
  overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, true);
  const repository = repo("mission-outlook-mounted-");
  const mounts = { value: [] as string[], unreadable: false };
  const { manager } = harness(4, { mountPoints: async () => {
    if (mounts.unreadable) throw new Error("mount exited 1");
    return mounts.value;
  } });
  const lease = acquired(await manager.acquire({ repositoryPath: repository.clone, baseSha: repository.sha,
    owner: { kind: "check", key: "outlook" } }));
  assert.equal((await manager.release(lease, { ownerAuthorized: true })).outcome, "released");
  const slot = manager.store.slot(lease.slotId)!;
  assert.ok(manager.store.quarantine(slot.id, "state", "its HEAD could not be proved", null, 1, slot.version));
  const outlook = async () => (await recoveryOperations(manager).inventory()).repositories
    .flatMap((pool) => pool.slots).find((entry) => entry.id === slot.id)?.rebuildOutlook;

  assert.equal(await outlook(), "rebuild");
  mounts.value = ["/", join(slot.path, "cache")];
  assert.equal(await outlook(), "operator", "a volume mounted inside it blocks the rebuild");
  mounts.value = ["/"];
  mounts.unreadable = true;
  assert.equal(await outlook(), "operator", "so does a mount table that cannot be read");
  mounts.unreadable = false;
  assert.equal(await outlook(), "rebuild");
  assert.deepEqual(await manager.rebuildsBlockedByMounts([]), new Set(), "no slot to ask about reads no table");

  // A task's slot waits for its task, unless the task is gone: then it is rebuilt, never held.
  db.prepare(`UPDATE worktree_slots SET last_released_owner_kind = 'task', last_released_owner_key = 'deleted-task:0',
    held_reason = 'the archive store is offline' WHERE id = ?`).run(slot.id);
  const view = async () => (await recoveryOperations(manager).inventory()).repositories
    .flatMap((pool) => pool.slots).find((entry) => entry.id === slot.id);
  assert.equal((await view())?.rebuildOutlook, "rebuild", "a deleted task has no archive to wait for");
  assert.equal((await view())?.heldReason, undefined, "so no hold is shown for it");
});

test("lease-owned slot state: a task slot's card waits for its task, unless a mount would refuse its rebuild", async (t) => {
  overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, true);
  const mounts = { value: ["/"] };
  const f = await quarantinedTaskLease("outlook-task-mounted", "running", null, { mountPoints: async () => mounts.value });
  // The durable row the inventory's deleted-task check reads.
  const { upsertTask } = await import("../src/server/db.ts");
  upsertTask(f.task);
  const outlook = async () => (await recoveryOperations(f.manager).inventory()).repositories
    .flatMap((pool) => pool.slots).find((entry) => entry.id === f.lease.slotId)?.rebuildOutlook;
  assert.equal(await outlook(), "task", "its task still exists, so the slot waits for it");
  mounts.value = ["/", join(f.lease.path, "cache")];
  assert.equal(await outlook(), "operator", "a mount would refuse the rebuild after its archive");
  mounts.value = ["/"];
  assert.equal(await outlook(), "task");
});

test("lease-owned slot state: a terminal task's slot is not rebuilt while a volume is mounted inside it", async (t) => {
  overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, true);
  const mounts = { value: ["/"] };
  const f = await quarantinedTaskLease("archive-mounted", "done", Date.now(), { mountPoints: async () => mounts.value }, 2, {
    ensureReady: async () => ({ ok: true }),
    settleBeforeCleanup: async () => ({ ok: true }),
  });
  mounts.value = ["/", join(f.lease.path, "cache")];
  await f.tasks.destroyTerminalQuarantines();
  assert.equal(f.manager.store.slot(f.lease.slotId)?.state, "quarantined", "the mount refuses the unattended rebuild");
  assert.equal(readFileSync(join(f.lease.path, "local.txt"), "utf8"), "uncommitted");
  mounts.value = ["/"];
  await f.tasks.destroyTerminalQuarantines();
  assert.equal(f.manager.store.slot(f.lease.slotId), null, "rebuilt once the volume is gone");
  await f.manager.settleReplacements();
});
