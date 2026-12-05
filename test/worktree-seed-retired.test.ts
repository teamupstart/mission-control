import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { WorktreeClaimSchema, WorktreesConfigPatchSchema, type WorktreeClaim } from "../src/shared/protocol.ts";
import { openDb } from "../src/server/db.ts";
import { WorktreeManager, type WorktreeAcquireResult } from "../src/server/worktrees/manager.ts";
import { buildClaimEnvironment } from "../src/server/worktrees/claim.ts";
import { WORKTREE_POOL_MARKER } from "../src/server/worktrees/marker.ts";
import type { WorktreeOccupancy } from "../src/server/worktrees/occupancy.ts";
import { gitIn, mkOriginAndClone } from "./helpers/git-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// Dependency seeding was removed. What an older build may have left behind still has to read,
// reconcile and clean up: a claim that names `seed`, a slot whose write-ahead is `seeding`, a
// seed source still leased to its `warm` owner, and the pool's `.seed-staging` directory.

const db = openDb();

afterEach(() => {
  db.exec(
    "DELETE FROM worktree_slots; DELETE FROM worktree_pools; " +
      "DELETE FROM app_config WHERE key = 'worktrees';",
  );
});

function emptyOccupancy(paths: readonly string[]): Promise<Map<string, WorktreeOccupancy>> {
  return Promise.resolve(new Map(paths.map((path) => [path, { status: "known" as const, occupants: [] }])));
}

/** One step that appends a line to `deps/runs`, so every run of the claim is counted. */
const COUNTING_STEP = {
  argv: [process.execPath, "-e", `require("fs").mkdirSync("deps",{recursive:true});require("fs").appendFileSync("deps/runs","run\\n")`],
};
const CLAIM: WorktreeClaim = WorktreeClaimSchema.parse({ steps: [COUNTING_STEP], fingerprintPaths: ["lock.txt"] });

function runs(path: string): number {
  const file = join(path, "deps", "runs");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").length : 0;
}

function repository(prefix: string): { clone: string; sha: string } {
  const { origin, clone } = mkOriginAndClone(prefix);
  writeFileSync(join(origin, ".gitignore"), "deps/\n");
  writeFileSync(join(origin, "lock.txt"), "v1\n");
  gitIn(origin, "add", "-A");
  gitIn(origin, "commit", "-qm", "lockfile");
  gitIn(clone, "fetch", "-q", "origin");
  gitIn(clone, "reset", "-q", "--hard", "origin/main");
  return { clone, sha: gitIn(clone, "rev-parse", "HEAD") };
}

function manager(claim: WorktreeClaim = CLAIM): WorktreeManager {
  return new WorktreeManager(db, {
    occupancy: emptyOccupancy,
    resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv: null, claim, preservePaths: ["deps"] }),
    claimEnvironment: async (names) =>
      buildClaimEnvironment({ names, daemonEnv: process.env, daemonToken: "retired-seed-token", loginShell: {} }),
  });
}

function leased(result: WorktreeAcquireResult): Extract<WorktreeAcquireResult, { outcome: "acquired" }> {
  assert.equal(result.outcome, "acquired", JSON.stringify(result));
  return result as Extract<WorktreeAcquireResult, { outcome: "acquired" }>;
}

/** One slot, claimed for real at `sha` and returned to the pool with a current fingerprint. */
async function claimedSlot(m: WorktreeManager, fixture: { clone: string; sha: string }, key: string) {
  const lease = leased(await m.acquire({
    repositoryPath: fixture.clone,
    baseSha: fixture.sha,
    owner: { kind: "task", key },
    runClaim: true,
  }));
  assert.equal((await m.release(lease.lease)).outcome, "released");
  const slot = m.store.slots()[0]!;
  assert.equal(slot.depsState, "current");
  return slot;
}

test("a stored or patched claim that still names seed is read without it", () => {
  for (const seed of [
    { paths: ["node_modules"], exclude: ["**/.cache"] },
    // Whatever an older build stored, valid then or not, is dropped rather than refused.
    { paths: ["**/node_modules"] },
    "not an object",
  ]) {
    const parsed = WorktreeClaimSchema.parse({ steps: [{ argv: ["yarn", "install"] }], seed });
    assert.deepEqual(parsed, { steps: [{ argv: ["yarn", "install"], env: [] }], timeoutMinutes: 10, fingerprintPaths: [] });
    assert.equal("seed" in parsed, false);
  }
  const patch = WorktreesConfigPatchSchema.parse({
    repositories: { "/repo/.git": { claim: { steps: [{ argv: ["x"] }], seed: { paths: ["node_modules"] } } } },
  });
  assert.deepEqual(patch.repositories?.["/repo/.git"]?.claim, {
    steps: [{ argv: ["x"], env: [] }],
    timeoutMinutes: 10,
    fingerprintPaths: [],
  });
  // Every other unknown key is still refused.
  assert.throws(() => WorktreeClaimSchema.parse({ steps: [{ argv: ["x"] }], seeds: { paths: ["a"] } }));
});

test("a slot an older build left in the seeding write-ahead is marked interrupted, and its next claim runs every step", async () => {
  const fixture = repository("mission-retired-seeding-");
  const m = manager();
  const slot = await claimedSlot(m, fixture, "seeding:first");
  const reserved = m.store.reserveAvailable({
    slotId: slot.id,
    version: slot.version,
    leaseId: "seeding-lease",
    ownerKind: "task",
    ownerKey: "seeding:crashed",
    requestedHeadSha: fixture.sha,
    now: Date.now(),
  });
  assert.ok(reserved);
  db.prepare("UPDATE worktree_slots SET deps_state = 'seeding', deps_fingerprint = NULL WHERE id = ?").run(slot.id);

  const restarted = manager();
  await restarted.reconcile();
  const recovered = restarted.store.slot(slot.id)!;
  assert.equal(recovered.state, "quarantined");
  assert.equal(recovered.depsState, "interrupted");
  assert.equal(recovered.depsFingerprint, null);

  gitIn(recovered.path, "checkout", "-q", "--detach", fixture.sha);
  db.prepare(
    `UPDATE worktree_slots SET state = 'available', current_head_sha = ?, active_lease_id = NULL,
       active_owner_kind = NULL, active_owner_key = NULL, leased_at = NULL,
       quarantine_reason = NULL, quarantine_category = NULL, last_error = NULL WHERE id = ?`,
  ).run(fixture.sha, recovered.id);
  const before = runs(recovered.path);
  const again = leased(await restarted.acquire({
    repositoryPath: fixture.clone,
    baseSha: fixture.sha,
    owner: { kind: "task", key: "seeding:after" },
    runClaim: true,
  }));
  assert.equal(again.claimWarning, undefined);
  assert.equal(runs(again.lease.path), before + 1);
  assert.equal(restarted.store.slot(slot.id)!.depsState, "current");
  await restarted.release(again.lease);
});

test("a seed source an older build left leased to its warm owner is returned with its fingerprint", async () => {
  const fixture = repository("mission-retired-warm-");
  const m = manager();
  const slot = await claimedSlot(m, fixture, "warm:first");
  const fingerprint = slot.depsFingerprint;
  assert.ok(fingerprint);
  const reserved = m.store.reserveAvailable({
    slotId: slot.id,
    version: slot.version,
    leaseId: "warm-lease",
    ownerKind: "warm",
    ownerKey: "retired-seed",
    requestedHeadSha: fixture.sha,
    now: Date.now(),
  });
  assert.ok(reserved);
  assert.ok(m.store.finalizeLease(slot.id, reserved.version, fixture.sha, Date.now()));
  assert.equal(m.store.slot(slot.id)!.activeOwnerKind, "warm");

  const restarted = manager();
  await restarted.reconcile();
  const returned = restarted.store.slot(slot.id)!;
  assert.equal(returned.state, "available", returned.quarantineReason ?? "");
  assert.equal(returned.activeOwnerKind, null);
  assert.equal(returned.lastReleasedOwnerKind, "warm");
  assert.equal(returned.depsState, "current");
  assert.equal(returned.depsFingerprint, fingerprint, "a source was only read, so its fingerprint stands");
});

test("leftover seed staging is removed first, even from a pool whose marker cannot be proven", async () => {
  const fixture = repository("mission-retired-staging-");
  const m = manager();
  await claimedSlot(m, fixture, "staging:first");
  const poolPath = m.store.pools()[0]!.poolPath;
  mkdirSync(join(poolPath, ".seed-staging", "dead", "0", "node_modules"), { recursive: true });
  writeFileSync(join(poolPath, ".seed-staging", "dead", "0", "node_modules", "blob"), "x");
  rmSync(join(poolPath, WORKTREE_POOL_MARKER));

  const restarted = manager();
  await restarted.reconcile();
  assert.equal(existsSync(join(poolPath, ".seed-staging")), false);
  assert.match(restarted.store.pools()[0]!.reconciliationError ?? "", /pool marker/);
});

test("leftover seed staging in a pool outside this daemon's pools directory is never removed", async () => {
  const fixture = repository("mission-retired-staging-outside-");
  const m = manager();
  await claimedSlot(m, fixture, "staging-outside:first");
  const poolPath = m.store.pools()[0]!.poolPath;
  mkdirSync(join(poolPath, ".seed-staging", "kept"), { recursive: true });
  writeFileSync(join(poolPath, ".seed-staging", "kept", "blob"), "x");

  // The same pool row, reconciled by a daemon whose pools directory does not contain it.
  const elsewhere = new WorktreeManager(db, {
    occupancy: emptyOccupancy,
    resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv: null, claim: CLAIM }),
    poolsDirectory: join(tempDir("mission-retired-other-pools-"), "pools"),
  });
  await elsewhere.reconcile();
  assert.equal(readFileSync(join(poolPath, ".seed-staging", "kept", "blob"), "utf8"), "x");
});

test(
  "a seed staging probe that fails for any reason but absence is reported, not taken as absence",
  { skip: process.getuid?.() === 0 ? "root bypasses directory permissions" : false },
  async (t) => {
    const fixture = repository("mission-retired-staging-unreadable-");
    const m = manager();
    await claimedSlot(m, fixture, "staging-unreadable:first");
    const poolPath = m.store.pools()[0]!.poolPath;
    mkdirSync(join(poolPath, ".seed-staging", "dead"), { recursive: true });
    const warn = t.mock.method(console, "warn", () => {});

    chmodSync(poolPath, 0o000);
    try {
      await manager().reconcile();
    } finally {
      chmodSync(poolPath, 0o755);
    }
    const messages = warn.mock.calls.map((call) => String(call.arguments[0]));
    assert.ok(
      messages.some((message) => message.includes(`leftover seed staging in ${poolPath} could not be removed`) && /EACCES/.test(message)),
      JSON.stringify(messages),
    );
    assert.equal(existsSync(join(poolPath, ".seed-staging", "dead")), true);
  },
);

test("the cold check fallback runs every step even when an idle slot matches its commit", async () => {
  const fixture = repository("mission-retired-fallback-");
  // A claim an older build would have seeded the fallback from, before `seed` was dropped.
  const legacy = WorktreeClaimSchema.parse({ steps: [COUNTING_STEP], fingerprintPaths: ["lock.txt"], seed: { paths: ["deps"] } });
  const m = manager(legacy);
  const slot = await claimedSlot(m, fixture, "fallback:first");
  assert.ok(slot.depsFingerprint, "the idle slot holds the commit's fingerprint");
  const tree = join(tempDir("mission-retired-fallback-tree-"), "tree");
  gitIn(fixture.clone, "worktree", "add", "-q", "--detach", tree, fixture.sha);

  const result = await m.claimDisposableTree({
    repositoryPath: fixture.clone,
    path: tree,
    baseSha: fixture.sha,
    owner: { kind: "check", key: "retired-fallback" },
  });
  assert.deepEqual(result, { kind: "succeeded" });
  assert.equal(runs(tree), 1, "the fallback ran its step rather than inheriting a sibling's tree");
  assert.equal(existsSync(join(tree, "deps", "runs")), true);
  const sibling = m.store.slot(slot.id)!;
  assert.equal(sibling.version, slot.version, "the idle sibling was never reserved as a seed source");
  assert.equal(sibling.state, "available");
  assert.equal(sibling.lastReleasedOwnerKind, slot.lastReleasedOwnerKind);
  gitIn(fixture.clone, "worktree", "remove", "--force", tree);
});
