import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { delimiter, join } from "node:path";
import { afterEach, test, type TestContext } from "node:test";
import { LEASE_OWNED_SLOT_STATE_FLAG_ID, POOLED_SWEEP_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { WorktreeClaimSchema, type WorktreeClaim } from "../src/shared/protocol.ts";
import { openDb } from "../src/server/db.ts";
import { reloadFeatureFlags } from "../src/server/feature-flags/index.ts";
import { buildClaimEnvironment } from "../src/server/worktrees/claim.ts";
import { NativeWorktreeGit } from "../src/server/worktrees/git.ts";
import {
  OBSERVATION_REBUILD_AFTER_MS,
  WorktreeManager,
  type WorktreeAcquireResult,
  type WorktreeManagerDeps,
} from "../src/server/worktrees/manager.ts";
import type { WorktreeOccupancy } from "../src/server/worktrees/occupancy.ts";
import type { WorktreePolicy } from "../src/server/worktrees/config.ts";
import { overrideFeatureFlag } from "./helpers/feature-flag-override.ts";
import { gitIn, mkOriginAndClone } from "./helpers/git-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// Lease-owned slot state, end to end through the real manager, real Git and real claim steps:
// a slot keeps only its prepared layer between leases, and everything else ignored leaves with
// the lease that made it.

const db = openDb();

afterEach(() => {
  db.exec("DELETE FROM worktree_slots; DELETE FROM worktree_pools; DELETE FROM app_config WHERE key = 'worktrees';");
});

function emptyOccupancy(paths: readonly string[]): Promise<Map<string, WorktreeOccupancy>> {
  return Promise.resolve(new Map(paths.map((path) => [path, { status: "known", occupants: [] }])));
}

/** A repository whose claim installs into the ignored `deps/` and `.claim-cache/`. */
function repository(prefix: string) {
  const { origin, clone } = mkOriginAndClone(prefix);
  writeFileSync(join(origin, ".gitignore"), ["deps/", ".claim-cache/", ".tools/", "dist/", ".yarn/", "node_modules/", ""].join("\n"));
  writeFileSync(join(origin, "lock.txt"), "v1\n");
  gitIn(origin, "add", "-A");
  gitIn(origin, "commit", "-qm", "lockfile");
  gitIn(clone, "fetch", "-q", "origin");
  gitIn(clone, "reset", "-q", "--hard", "origin/main");
  return { origin, clone, sha: gitIn(clone, "rev-parse", "HEAD") };
}

function advance(fixture: { origin: string; clone: string }, files: Record<string, string>): string {
  for (const [file, content] of Object.entries(files)) writeFileSync(join(fixture.origin, file), content);
  gitIn(fixture.origin, "add", "-A");
  gitIn(fixture.origin, "commit", "-qm", "advance");
  gitIn(fixture.clone, "fetch", "-q", "origin");
  return gitIn(fixture.clone, "rev-parse", "origin/main");
}

const node = (code: string) => [process.execPath, "-e", code];

/** Installs `deps/` and `.claim-cache/`, counts its runs in `deps/runs.log`, and fails while `fail.txt` exists. */
const INSTALL = node(
  `const fs=require("fs");if(fs.existsSync("fail.txt"))process.exit(3);` +
    `fs.mkdirSync("deps/pkg",{recursive:true});fs.writeFileSync("deps/pkg/index.js","installed");` +
    `fs.mkdirSync(".claim-cache",{recursive:true});fs.writeFileSync(".claim-cache/blob","cached");` +
    `fs.appendFileSync("deps/runs.log","run\\n");`,
);

function claimOf(input: unknown): WorktreeClaim {
  return WorktreeClaimSchema.parse(input);
}

function manager(policy: Partial<WorktreePolicy> = {}, deps: Partial<WorktreeManagerDeps> = {}): WorktreeManager {
  return new WorktreeManager(db, {
    occupancy: emptyOccupancy,
    resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv: null, claim: null, ...policy }),
    claimEnvironment: async (names) => buildClaimEnvironment({ names, daemonEnv: process.env, daemonToken: "token", loginShell: {} }),
    ...deps,
  });
}

function leased(result: WorktreeAcquireResult): Extract<WorktreeAcquireResult, { outcome: "acquired" }> {
  assert.equal(result.outcome, "acquired", JSON.stringify(result));
  return result as Extract<WorktreeAcquireResult, { outcome: "acquired" }>;
}

function acquire(m: WorktreeManager, clone: string, sha: string, kind: "task" | "check" | "manual", key: string) {
  return m.acquire({ repositoryPath: clone, baseSha: sha, owner: { kind, key }, runClaim: true });
}

function onlySlot(m: WorktreeManager) {
  const slots = m.store.slots();
  assert.equal(slots.length, 1);
  return slots[0]!;
}

function runs(path: string): number {
  const file = join(path, "deps/runs.log");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").length : 0;
}

function on(t: TestContext): void {
  overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, true);
}

test("a check that recreates a large node_modules and .yarn cache returns its slot available every time", async (t) => {
  on(t);
  const fixture = repository("lease-owned-check-");
  let scans = 0;
  const m = manager({}, { inspectCheckInputs: async () => { scans++; return { ok: true }; } });
  for (const attempt of [1, 2]) {
    const lease = leased(await acquire(m, fixture.clone, fixture.sha, "check", `check-${attempt}`)).lease;
    // What `yarn install --immutable` leaves: thousands of files, and a cache the sweep never knew.
    for (let directory = 0; directory < 40; directory++) {
      const parent = join(lease.path, "node_modules", `pkg-${directory}`);
      mkdirSync(parent, { recursive: true });
      for (let file = 0; file < 250; file++) writeFileSync(join(parent, `f${file}.js`), "");
    }
    mkdirSync(join(lease.path, ".yarn/cache"), { recursive: true });
    writeFileSync(join(lease.path, ".yarn/cache/pkg.zip"), "zip");
    assert.equal((await m.release(lease)).outcome, "released", `attempt ${attempt}`);
    const slot = onlySlot(m);
    assert.equal(slot.state, "available", `attempt ${attempt}`);
    assert.equal(slot.quarantineReason, null);
    assert.equal(existsSync(join(lease.path, "node_modules")), false);
    assert.equal(existsSync(join(lease.path, ".yarn")), false);
  }
  assert.equal(scans, 0, "the legacy Go scan never runs while the flag is on");
});

/**
 * The sweep's real budget is 250,000 visits or 30 seconds per pass; a 141,000-file install plus a
 * `.yarn` cache it walks file by file, twice, exhausts it. The same shape is reproduced here at a
 * test's scale by giving the sweep a 2,000-visit budget, so its failure is not a matter of speed.
 */
function tightBudget() {
  let visited = 0;
  return (visits = 1) => {
    visited += visits;
    if (visited > 2_000) throw new Error("Ignored entry inventory exceeded its observation budget");
  };
}

/** What a check command running `yarn install --immutable` leaves in its slot. */
function reinstall(path: string): void {
  for (let directory = 0; directory < 20; directory++) {
    const parent = join(path, "node_modules", `pkg-${directory}`);
    mkdirSync(parent, { recursive: true });
    for (let file = 0; file < 100; file++) writeFileSync(join(parent, `f${file}.js`), "");
  }
  mkdirSync(join(path, ".yarn/cache"), { recursive: true });
  for (let file = 0; file < 3_000; file++) writeFileSync(join(path, ".yarn/cache", `pkg-${file}.zip`), "zip");
}

test("a saved explicit off keeps the ignored-file sweep on check return", async (t) => {
  overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, false);
  reloadFeatureFlags();
  const fixture = repository("lease-owned-repro-off-");
  const m = manager({}, { sweepObservation: { createBudget: tightBudget } });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "check", "check-off")).lease;
  reinstall(lease.path);
  const result = await m.release(lease);
  assert.equal(result.outcome, "outcomeUnknown");
  assert.match("reason" in result ? result.reason : "", /exceeded its observation budget/);
  const slot = onlySlot(m);
  assert.equal(slot.state, "quarantined");
  assert.equal(slot.quarantineCategory, "observation");
  // The next attempt has no slot: capacity 1 is held by the quarantine.
  assert.notEqual((await acquire(m, fixture.clone, fixture.sha, "check", "check-off-retry")).outcome, "acquired");
});

test("with untouched flags, the same check and budget return the slot available on every retry", async () => {
  const fixture = repository("lease-owned-repro-on-");
  const m = manager({}, { sweepObservation: { createBudget: tightBudget } });
  for (const attempt of [1, 2, 3]) {
    const lease = leased(await acquire(m, fixture.clone, fixture.sha, "check", `check-on-${attempt}`)).lease;
    reinstall(lease.path);
    assert.equal((await m.release(lease)).outcome, "released", `attempt ${attempt}`);
    const slot = onlySlot(m);
    assert.equal(slot.state, "available");
    assert.equal(slot.quarantineReason, null);
    assert.equal(existsSync(join(lease.path, "node_modules")), false);
    assert.equal(existsSync(join(lease.path, ".yarn")), false);
  }
});

for (const sweep of [true, false]) test(`opting out during reset keeps lease output with the sweep ${sweep ? "on" : "off"}`, async (t) => {
  overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, sweep);
  const setLeaseOwned = overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, true);
  const fixture = repository("lease-owned-opt-out-");
  const git = new NativeWorktreeGit();
  const m = manager({}, { git });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "task-1")).lease;
  mkdirSync(join(lease.path, "dist"));
  const output = join(lease.path, "dist/out.js");
  writeFileSync(output, "built");
  const reset = git.reset.bind(git);
  t.mock.method(git, "reset", async (...args: Parameters<typeof reset>) => {
    const result = await reset(...args);
    setLeaseOwned(false);
    return result;
  });
  const released = await m.release(lease);
  assert.equal(released.outcome, "refused", JSON.stringify(released));
  assert.equal(readFileSync(output, "utf8"), "built");
  assert.equal(onlySlot(m).state, "returning");
});

test("a task policy guard is rechecked before the reset, never against the reset checkout", async () => {
  // Automatic retention passes a guard that compares the checkout's Git activity with what it
  // archived. The reset moves HEAD by design, so asking it again afterwards refused every
  // reclaim of a slot whose task had committed: "Git activity changed during cleanup".
  const fixture = repository("lease-owned-guard-");
  const m = manager({ claim: claimOf({ steps: [{ argv: INSTALL }], fingerprintPaths: ["lock.txt"] }) });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "task-1")).lease;
  writeFileSync(join(lease.path, "work.txt"), "committed by the task\n");
  gitIn(lease.path, "add", "work.txt");
  gitIn(lease.path, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "task work");
  const archived = gitIn(lease.path, "rev-parse", "HEAD");
  const heads: string[] = [];
  const guard = async () => {
    const head = gitIn(lease.path, "rev-parse", "HEAD");
    heads.push(head);
    return head === archived ? null : "Git activity changed during cleanup";
  };
  const released = await m.release(lease, { ownerAuthorized: true, beforeReset: guard });
  assert.equal(released.outcome, "released", JSON.stringify(released));
  assert.ok(heads.length > 0, "the guard ran");
  assert.ok(heads.every((head) => head === archived), "every check saw the tree the guard archived");
  assert.equal(gitIn(lease.path, "rev-parse", "HEAD"), fixture.sha, "the slot was reset to its target");
});

test("by default a matching fingerprint skips the claim, keeps the layer and deletes the rest at return", async () => {
  const fixture = repository("lease-owned-skip-");
  const m = manager({ claim: claimOf({ steps: [{ argv: INSTALL }], fingerprintPaths: ["lock.txt"] }) });
  const first = leased(await acquire(m, fixture.clone, fixture.sha, "task", "task-1")).lease;
  assert.equal(runs(first.path), 1);
  assert.deepEqual(onlySlot(m).preparedLayer, [".claim-cache", "deps"]);
  mkdirSync(join(first.path, "dist"));
  writeFileSync(join(first.path, "dist/out.js"), "built");
  assert.equal((await m.release(first)).outcome, "released");
  assert.equal(existsSync(join(first.path, "dist")), false);
  assert.equal(readFileSync(join(first.path, "deps/pkg/index.js"), "utf8"), "installed");

  const second = leased(await acquire(m, fixture.clone, fixture.sha, "task", "task-2")).lease;
  assert.equal(runs(second.path), 1, "same fingerprint and a recorded layer skip the claim");
  assert.deepEqual(onlySlot(m).preparedLayer, [".claim-cache", "deps"]);
  assert.equal((await m.release(second)).outcome, "released");
});

test("a deleted layer path forces a reinstall around configured preservation paths", async (t) => {
  on(t);
  const fixture = repository("lease-owned-heal-");
  const m = manager({ preservePaths: ["deps/saved"], claim: claimOf({ steps: [{ argv: INSTALL }], fingerprintPaths: ["lock.txt"] }) });
  const first = leased(await acquire(m, fixture.clone, fixture.sha, "task", "task-1")).lease;
  mkdirSync(join(first.path, "deps/saved"));
  writeFileSync(join(first.path, "deps/saved/cache"), "keep through repair");
  assert.equal((await m.release(first)).outcome, "released");
  rmSync(join(first.path, ".claim-cache"), { recursive: true, force: true });

  const second = leased(await acquire(m, fixture.clone, fixture.sha, "task", "task-2")).lease;
  assert.equal(runs(second.path), 1, "the claim replaced its old install");
  assert.deepEqual(onlySlot(m).preparedLayer, [".claim-cache", "deps/pkg", "deps/runs.log", "deps/saved"]);
  assert.equal(readFileSync(join(second.path, ".claim-cache/blob"), "utf8"), "cached");
  assert.equal(readFileSync(join(second.path, "deps/saved/cache"), "utf8"), "keep through repair");
  assert.equal((await m.release(second)).outcome, "released");
  const third = leased(await acquire(m, fixture.clone, fixture.sha, "task", "task-3")).lease;
  assert.equal(runs(third.path), 1, "the repaired install remains warm");
  assert.equal(readFileSync(join(third.path, "deps/pkg/index.js"), "utf8"), "installed");
  assert.equal((await m.release(third)).outcome, "released");
});

test("an unknown layer deletes every ignored entry, runs the claim and records a fresh layer", async (t) => {
  on(t);
  const fixture = repository("lease-owned-unknown-");
  const m = manager({ claim: claimOf({ steps: [{ argv: INSTALL }], fingerprintPaths: ["lock.txt"] }) });
  const first = leased(await acquire(m, fixture.clone, fixture.sha, "task", "task-1")).lease;
  assert.equal((await m.release(first)).outcome, "released");
  // As every slot reads on the first lease after the flag is turned on.
  db.prepare("UPDATE worktree_slots SET prepared_layer = NULL").run();
  mkdirSync(join(first.path, ".tools"));
  writeFileSync(join(first.path, ".tools/stale"), "from before the flag");

  const second = leased(await acquire(m, fixture.clone, fixture.sha, "task", "task-2")).lease;
  assert.equal(existsSync(join(second.path, ".tools")), false);
  assert.equal(runs(second.path), 1, "the old install was deleted with the rest, so the claim ran from nothing");
  assert.deepEqual(onlySlot(m).preparedLayer, [".claim-cache", "deps"]);
  assert.equal((await m.release(second)).outcome, "released");
});

test("an upgraded idle slot keeps a configured path before its first prepared layer is recorded", async (t) => {
  const setLeaseOwned = overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, false);
  const fixture = repository("lease-owned-upgraded-idle-");
  const m = manager({ preservePaths: [".tools/cache"], claim: claimOf({ steps: [{ argv: INSTALL }], fingerprintPaths: ["lock.txt"] }) });
  const old = leased(await acquire(m, fixture.clone, fixture.sha, "task", "old-task")).lease;
  const saved = join(old.path, ".tools/cache/saved.txt");
  mkdirSync(join(old.path, ".tools/cache"), { recursive: true });
  writeFileSync(saved, "existing cache\n");
  assert.equal((await m.release(old)).outcome, "released");
  assert.equal(readFileSync(saved, "utf8"), "existing cache\n");
  assert.equal(onlySlot(m).preparedLayer, null);
  const leftover = join(old.path, ".tools/leftover.txt");
  writeFileSync(leftover, "unrelated output\n");

  setLeaseOwned(true);
  const upgraded = leased(await acquire(m, fixture.clone, fixture.sha, "task", "upgraded-task")).lease;
  assert.equal(upgraded.slotId, old.slotId);
  assert.equal(readFileSync(saved, "utf8"), "existing cache\n");
  assert.equal(existsSync(leftover), false);
  assert.equal(runs(upgraded.path), 1, "the unknown layer still forces installation");
  assert.deepEqual(onlySlot(m).preparedLayer, [".claim-cache", ".tools/cache", "deps"]);
  assert.equal((await m.release(upgraded)).outcome, "released");
});

test("an upgraded idle slot keeps its preserved env file through acquisition, return and reuse", async (t) => {
  const setLeaseOwned = overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, false);
  const fixture = repositoryWithEnv("lease-owned-upgraded-env-");
  const m = manager({ preservePaths: [".env.*"] });
  const old = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "old-manual")).lease;
  const env = join(old.path, ".env.local");
  writeFileSync(env, "FROM=old-slot\n");
  assert.equal((await m.release(old)).outcome, "released");
  assert.equal(readFileSync(env, "utf8"), "FROM=old-slot\n");
  assert.equal(onlySlot(m).preparedLayer, null);
  writeFileSync(join(fixture.clone, ".env.local"), "FROM=main\n");
  writeFileSync(join(fixture.clone, ".env.shared"), "SHARED=main\n");

  setLeaseOwned(true);
  for (const key of ["upgraded-manual", "reused-manual"]) {
    const lease = leased(await acquire(m, fixture.clone, fixture.sha, "manual", key)).lease;
    const shared = join(lease.path, ".env.shared");
    assert.equal(lease.slotId, old.slotId);
    assert.equal(readFileSync(env, "utf8"), "FROM=old-slot\n");
    assert.equal(readFileSync(shared, "utf8"), "SHARED=main\n");
    assert.deepEqual(onlySlot(m).preparedLayer, [".env.local"]);
    assert.deepEqual(onlySlot(m).leaseEnvCopies, [".env.shared"]);
    assert.equal((await m.release(lease)).outcome, "released");
    assert.equal(readFileSync(env, "utf8"), "FROM=old-slot\n");
    assert.equal(existsSync(shared), false);
  }
});

test("an upgraded active slot keeps a configured path when it returns with an unknown layer", async (t) => {
  const setLeaseOwned = overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, false);
  const fixture = repository("lease-owned-upgraded-active-");
  const m = manager({ preservePaths: [".tools/cache"] });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "old-manual")).lease;
  assert.equal(onlySlot(m).preparedLayer, null);
  const saved = join(lease.path, ".tools/cache/saved.txt");
  const leftover = join(lease.path, ".tools/leftover.txt");
  mkdirSync(join(lease.path, ".tools/cache"), { recursive: true });
  writeFileSync(saved, "existing cache\n");
  writeFileSync(leftover, "unrelated output\n");

  setLeaseOwned(true);
  assert.equal((await m.release(lease)).outcome, "released");
  assert.equal(readFileSync(saved, "utf8"), "existing cache\n");
  assert.equal(existsSync(leftover), false);
  assert.equal(onlySlot(m).preparedLayer, null, "a later acquisition still needs to establish the layer");
});

test("an upgraded slot preserves ignored descendants of a configured tracked directory", async (t) => {
  const setLeaseOwned = overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, false);
  const fixture = repository("lease-owned-upgraded-parent-");
  for (const directory of ["apps/web", "apps/web-other"]) {
    mkdirSync(join(fixture.origin, directory), { recursive: true });
  }
  const sha = advance(fixture, {
    ".gitignore": "/apps/web/cache/\n/apps/web-other/cache/\n",
    "apps/web/index.js": "// app\n",
    "apps/web-other/index.js": "// other app\n",
  });
  const m = manager({ preservePaths: ["apps/web"] });
  const old = leased(await acquire(m, fixture.clone, sha, "manual", "old-manual")).lease;
  for (const directory of ["apps/web/cache", "apps/web-other/cache"]) {
    mkdirSync(join(old.path, directory));
    writeFileSync(join(old.path, directory, "data"), "cache\n");
  }
  assert.equal(onlySlot(m).preparedLayer, null);

  setLeaseOwned(true);
  assert.equal((await m.release(old)).outcome, "released");
  const kept = join(old.path, "apps/web/cache/data");
  assert.equal(readFileSync(kept, "utf8"), "cache\n");
  assert.equal(existsSync(join(old.path, "apps/web-other/cache")), false);

  const upgraded = leased(await acquire(m, fixture.clone, sha, "manual", "upgraded-manual")).lease;
  assert.equal(upgraded.slotId, old.slotId);
  assert.equal(readFileSync(kept, "utf8"), "cache\n");
  assert.deepEqual(onlySlot(m).preparedLayer, ["apps/web/cache"]);
  assert.equal((await m.release(upgraded)).outcome, "released");
});

test("return keeps a newly created ignored path covered by a preservation rule saved during the lease", async () => {
  const fixture = repository("lease-owned-preserve-during-lease-");
  let preservePaths: readonly string[] = [];
  const m = manager({}, { resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv: null, preservePaths }) });
  const first = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual-1")).lease;
  assert.deepEqual(onlySlot(m).preparedLayer, []);
  const cache = join(first.path, ".tools/compiler/cache");
  const saved = join(cache, "saved.txt");
  const leftover = join(first.path, ".tools/compiler/leftover.txt");
  mkdirSync(cache, { recursive: true });
  writeFileSync(saved, "new cache\n");
  writeFileSync(leftover, "unrelated output\n");
  preservePaths = [".tools/*/cache"];

  assert.equal((await m.release(first)).outcome, "released");
  assert.equal(readFileSync(saved, "utf8"), "new cache\n");
  assert.equal(existsSync(leftover), false);
  const reused = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual-2")).lease;
  assert.equal(reused.slotId, first.slotId);
  assert.equal(readFileSync(saved, "utf8"), "new cache\n");
  assert.deepEqual(onlySlot(m).preparedLayer, [".tools/compiler/cache"]);
  assert.equal((await m.release(reused)).outcome, "released");
});

test("a preservation rule removed during a claim does not promote an old cache to the prepared layer", async () => {
  const fixture = repository("lease-owned-policy-during-claim-");
  const initial = manager();
  const first = leased(await acquire(initial, fixture.clone, fixture.sha, "manual", "seed")).lease;
  assert.equal((await initial.release(first)).outcome, "released");
  const cache = join(first.path, ".tools/cache");
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, "data"), "old cache");
  let preservePaths: readonly string[] = [".tools/cache"];
  const m = manager({}, {
    resolvePolicy: () => ({
      enabled: true, maxSlots: 1, setupArgv: null, preservePaths,
      claim: claimOf({ steps: [{ argv: INSTALL }], fingerprintPaths: ["lock.txt"] }),
    }),
  });
  const result = await m.acquire({
    repositoryPath: fixture.clone, baseSha: fixture.sha, owner: { kind: "task", key: "claim" }, runClaim: true,
    onClaimStart: () => { preservePaths = []; },
  });
  const next = leased(result).lease;
  assert.equal(next.slotId, first.slotId);
  assert.equal(existsSync(cache), true, "the former rule kept this directory before the claim");
  assert.deepEqual(onlySlot(m).preparedLayer, [".claim-cache", "deps"]);
  assert.equal((await m.release(next)).outcome, "released");
  assert.equal(existsSync(cache), false);
});

test("saved paths survive ignore-rule changes at return and reuse", async () => {
  const fixture = repositoryWithEnv("lease-owned-preserve-ignore-change-");
  writeFileSync(join(fixture.clone, ".env.local"), "FROM=main\n");
  const m = manager({ preservePaths: [".tools/cache", "deps/saved", ".env.local"] });
  const first = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual-1")).lease;
  const env = join(first.path, ".env.local");
  const cache = join(first.path, ".tools/cache/data");
  const dependency = join(first.path, "deps/saved/data");
  const output = join(first.path, ".tools/output");
  mkdirSync(join(first.path, ".tools/cache"), { recursive: true });
  mkdirSync(join(first.path, "deps/saved"), { recursive: true });
  writeFileSync(cache, "keep cache\n");
  writeFileSync(dependency, "keep dependency\n");
  writeFileSync(output, "ordinary output after reset\n");
  assert.equal(readFileSync(env, "utf8"), "FROM=main\n");

  const initialIgnores = readFileSync(join(fixture.origin, ".gitignore"), "utf8");
  const returnIgnores = initialIgnores.replace(".tools/\n", "").replace(".env.*\n", "");
  advance(fixture, { ".gitignore": returnIgnores });
  assert.equal((await m.release(first)).outcome, "released");
  assert.equal(readFileSync(cache, "utf8"), "keep cache\n");
  assert.equal(existsSync(output), false);
  assert.equal(existsSync(env), false, "a known copy leaves even when its path becomes unignored");

  const target = advance(fixture, { ".gitignore": returnIgnores.replace("deps/\n", "") });
  const reused = leased(await acquire(m, fixture.clone, target, "manual", "manual-2")).lease;
  assert.equal(reused.slotId, first.slotId);
  assert.equal(readFileSync(cache, "utf8"), "keep cache\n");
  assert.equal(readFileSync(dependency, "utf8"), "keep dependency\n");
  assert.equal((await m.release(reused)).outcome, "released");
  assert.equal(readFileSync(dependency, "utf8"), "keep dependency\n");
});

test("return refuses a target that would overwrite a saved path during checkout", async () => {
  const fixture = repository("lease-owned-preserve-checkout-conflict-");
  const m = manager({ preservePaths: [".tools/cache"] });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual-1")).lease;
  const saved = join(lease.path, ".tools/cache/data");
  mkdirSync(join(lease.path, ".tools/cache"), { recursive: true });
  writeFileSync(saved, "keep cache\n");

  const ignores = readFileSync(join(fixture.origin, ".gitignore"), "utf8").replace(".tools/\n", "");
  mkdirSync(join(fixture.origin, ".tools/cache"), { recursive: true });
  advance(fixture, { ".gitignore": ignores, ".tools/cache/data": "tracked replacement\n" });

  const returned = await m.release(lease);
  assert.equal(returned.outcome, "refused", JSON.stringify(returned));
  assert.match(returned.reason, /Reset would replace a saved preservation path/);
  assert.equal(gitIn(lease.path, "rev-parse", "HEAD"), fixture.sha);
  assert.equal(onlySlot(m).state, "leased");
  assert.equal(onlySlot(m).activeLeaseId, lease.leaseId);
  assert.equal(readFileSync(saved, "utf8"), "keep cache\n");
});

test("return stops before checkout when the first preservation rule is saved during reset", async () => {
  const fixture = repository("lease-owned-first-preservation-rule-");
  const native = new NativeWorktreeGit();
  const reset = native.reset.bind(native);
  let preservePaths: readonly string[] = [];
  native.reset = (...args) => {
    preservePaths = [".tools/cache"];
    return reset(...args);
  };
  const m = manager({}, {
    git: native,
    resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv: null, preservePaths }),
  });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual")).lease;
  const cache = join(lease.path, ".tools/cache/data");
  mkdirSync(join(lease.path, ".tools/cache"), { recursive: true });
  writeFileSync(cache, "operator cache\n");
  const ignores = readFileSync(join(fixture.origin, ".gitignore"), "utf8").replace(".tools/\n", "");
  mkdirSync(join(fixture.origin, ".tools/cache"), { recursive: true });
  advance(fixture, { ".gitignore": ignores, ".tools/cache/data": "tracked replacement\n" });

  const returned = await m.release(lease);
  assert.equal(returned.outcome, "refused", JSON.stringify(returned));
  assert.match(returned.reason, /preservation policy changed/);
  assert.equal(onlySlot(m).state, "leased");
  assert.equal(gitIn(lease.path, "rev-parse", "HEAD"), fixture.sha);
  assert.equal(readFileSync(cache, "utf8"), "operator cache\n");
});

test("return lets checkout track a recorded env copy without overwriting a preserved neighbor", async () => {
  const fixture = repositoryWithEnv("lease-owned-env-checkout-conflict-");
  const gitignore = join(fixture.clone, ".gitignore");
  const ignores = readFileSync(gitignore, "utf8");
  writeFileSync(gitignore, ignores.replace("deps/\n", ""));
  mkdirSync(join(fixture.clone, "deps"));
  writeFileSync(join(fixture.clone, "deps/.env.local"), "FROM=main\n");
  writeFileSync(join(fixture.clone, ".env.local"), "FROM=main\n");
  const m = manager({ preservePaths: [".env.local", "deps"] });
  const seed = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "seed")).lease;
  assert.equal((await m.release(seed)).outcome, "released");
  mkdirSync(join(seed.path, "deps"));
  const neighbor = join(seed.path, "deps/cache");
  writeFileSync(neighbor, "preserved");

  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "with-copies")).lease;
  assert.deepEqual(onlySlot(m).leaseEnvCopies, [".env.local", "deps/.env.local"]);
  mkdirSync(join(fixture.origin, "deps"));
  const target = advance(fixture, {
    ".gitignore": ignores.replace(".env.*\n", "").replace("deps/\n", "").concat("deps/cache\n"),
    ".env.local": "FROM=tracked-root\n",
    "deps/.env.local": "FROM=tracked-dep\n",
  });

  const returned = await m.release(lease);
  assert.equal(returned.outcome, "released", JSON.stringify(returned));
  assert.equal(onlySlot(m).currentHeadSha, target);
  assert.equal(readFileSync(join(lease.path, ".env.local"), "utf8"), "FROM=tracked-root\n");
  assert.equal(readFileSync(join(lease.path, "deps/.env.local"), "utf8"), "FROM=tracked-dep\n");
  assert.equal(readFileSync(neighbor, "utf8"), "preserved");
});

test("a failing claim clears the layer around configured paths and grants the lease with its warning", async (t) => {
  on(t);
  const fixture = repository("lease-owned-fail-");
  const m = manager({ preservePaths: ["deps/saved"], claim: claimOf({ steps: [{ argv: INSTALL }], fingerprintPaths: ["lock.txt"] }) });
  const first = leased(await acquire(m, fixture.clone, fixture.sha, "task", "task-1")).lease;
  mkdirSync(join(first.path, "deps/saved"));
  writeFileSync(join(first.path, "deps/saved/cache"), "keep after failure");
  assert.equal((await m.release(first)).outcome, "released");

  const broken = advance(fixture, { "lock.txt": "v2\n", "fail.txt": "registry is down\n" });
  const second = leased(await acquire(m, fixture.clone, broken, "task", "task-2"));
  assert.ok(second.claimWarning, "the lease is granted with the claim warning");
  let slot = onlySlot(m);
  assert.equal(slot.state, "leased");
  assert.equal(slot.preparedLayer, null);
  assert.equal(slot.depsFingerprint, null);
  assert.equal(existsSync(join(second.lease.path, "deps/pkg")), false, "the stale install was removed");
  assert.equal(readFileSync(join(second.lease.path, "deps/saved/cache"), "utf8"), "keep after failure");
  assert.equal((await m.release(second.lease)).outcome, "released");
  slot = onlySlot(m);
  assert.equal(slot.state, "available");
  assert.equal(slot.quarantineReason, null);
  assert.equal(readFileSync(join(second.lease.path, "deps/saved/cache"), "utf8"), "keep after failure");
});

test("a failed claim leaves the current env copy in the granted lease until return", async () => {
  const fixture = repositoryWithEnv("lease-owned-failed-claim-env-");
  const setupArgv = node(`const fs=require("fs");fs.mkdirSync("deps",{recursive:true});fs.writeFileSync("deps/.env","FROM=setup\\n");`);
  const m = manager({ setupArgv, claim: claimOf({ steps: [{ argv: INSTALL }], fingerprintPaths: ["lock.txt"] }) });
  const first = leased(await acquire(m, fixture.clone, fixture.sha, "task", "task-1")).lease;
  const env = join(first.path, "deps/.env");
  assert.equal((await m.release(first)).outcome, "released");
  assert.equal(readFileSync(env, "utf8"), "FROM=setup\n");

  const ignores = join(fixture.clone, ".gitignore");
  writeFileSync(ignores, readFileSync(ignores, "utf8").replace("deps/\n", ""));
  mkdirSync(join(fixture.clone, "deps"));
  writeFileSync(join(fixture.clone, "deps/.env"), "FROM=main\n");
  const broken = advance(fixture, { "lock.txt": "v2\n", "fail.txt": "registry is down\n" });
  const result = leased(await acquire(m, fixture.clone, broken, "task", "task-2"));
  assert.equal(result.lease.slotId, first.slotId);
  assert.ok(result.claimWarning);
  assert.equal(onlySlot(m).preparedLayer, null);
  assert.equal(existsSync(join(first.path, "deps/pkg")), false);
  assert.equal(readFileSync(env, "utf8"), "FROM=main\n");
  assert.deepEqual(onlySlot(m).leaseEnvCopies, ["deps/.env"]);
  assert.equal((await m.release(result.lease)).outcome, "released");
  assert.equal(existsSync(env), false);
});

test("setup output is layer, and an unknown layer runs setup again", async (t) => {
  on(t);
  const fixture = repository("lease-owned-setup-");
  const setupArgv = node(`const fs=require("fs");fs.mkdirSync(".tools",{recursive:true});fs.appendFileSync(".tools/runs","setup\\n");`);
  const m = manager({ setupArgv, preservePaths: ["deps"] });
  const setupRuns = (path: string) => readFileSync(join(path, ".tools/runs"), "utf8").trim().split("\n").length;
  const first = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual-1")).lease;
  assert.deepEqual(onlySlot(m).preparedLayer, [".tools"]);
  assert.equal((await m.release(first)).outcome, "released");
  const second = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual-2")).lease;
  assert.equal(setupRuns(second.path), 1, "setup runs once per slot while its layer is known");
  assert.equal((await m.release(second)).outcome, "released");

  db.prepare("UPDATE worktree_slots SET prepared_layer = NULL").run();
  const third = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual-3")).lease;
  assert.equal(setupRuns(third.path), 1, "the unknown layer was deleted and setup ran again from nothing");
  assert.deepEqual(onlySlot(m).preparedLayer, [".tools"]);
  assert.equal((await m.release(third)).outcome, "released");
});

test("Rebuild layer removes an idle slot's layer, and its next lease reinstalls it", async (t) => {
  on(t);
  const fixture = repository("lease-owned-rebuild-");
  const m = manager({ claim: claimOf({ steps: [{ argv: INSTALL }], fingerprintPaths: ["lock.txt"] }) });
  const first = leased(await acquire(m, fixture.clone, fixture.sha, "task", "task-1")).lease;
  await assert.rejects(m.rebuildLayer(first.slotId, onlySlot(m).version), /only an available slot/);
  assert.equal((await m.release(first)).outcome, "released");
  const idle = onlySlot(m);
  await m.rebuildLayer(idle.id, idle.version);
  assert.equal(onlySlot(m).preparedLayer, null);
  assert.equal(existsSync(join(first.path, "deps")), false);
  assert.equal(existsSync(join(first.path, ".claim-cache")), false);

  const second = leased(await acquire(m, fixture.clone, fixture.sha, "task", "task-2")).lease;
  assert.equal(runs(second.path), 1);
  assert.deepEqual(onlySlot(m).preparedLayer, [".claim-cache", "deps"]);
  assert.equal((await m.release(second)).outcome, "released");
});

test("with the flag off, nothing records a layer and the sweep keeps its own rules", async (t) => {
  overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, false);
  const fixture = repository("lease-owned-off-");
  const m = manager({ claim: claimOf({ steps: [{ argv: INSTALL }], fingerprintPaths: ["lock.txt"] }), preservePaths: ["deps", ".claim-cache"] });
  const first = leased(await acquire(m, fixture.clone, fixture.sha, "task", "task-1")).lease;
  assert.equal(onlySlot(m).preparedLayer, null);
  assert.equal((await m.release(first)).outcome, "released");
  assert.equal(onlySlot(m).preparedLayer, null);
  await assert.rejects(m.rebuildLayer(onlySlot(m).id, onlySlot(m).version), /Lease-owned slot state is off/);
});

/**
 * Occupancy that, once armed, turns occupied as soon as the slot's reset has run: the reset can
 * take a while, and a process that enters meanwhile must stop the deletion that follows it.
 */
function occupiedAfterReset() {
  let armed = false;
  let entered = false;
  class EnteredDuringReset extends NativeWorktreeGit {
    override async reset(...args: Parameters<NativeWorktreeGit["reset"]>) {
      const reset = await super.reset(...args);
      if (armed) entered = true;
      return reset;
    }
  }
  return {
    git: new EnteredDuringReset(),
    arm: () => { armed = true; },
    occupancy: (paths: readonly string[]): Promise<Map<string, WorktreeOccupancy>> => Promise.resolve(new Map(paths.map((path) => [path, {
      status: "known" as const,
      occupants: entered ? [{ pid: 91, ppid: 1, startRaw: "now", startMs: 1, command: "node", cwd: path, knownOwner: null }] : [],
    }]))),
  };
}

test("a process that enters a returning slot during its reset stops the deletion: nothing is deleted", async (t) => {
  on(t);
  const fixture = repository("lease-owned-return-occupied-");
  const occupied = occupiedAfterReset();
  const m = manager({}, { git: occupied.git, occupancy: occupied.occupancy });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual-1")).lease;
  mkdirSync(join(lease.path, "dist"), { recursive: true });
  writeFileSync(join(lease.path, "dist/out.js"), "built");

  occupied.arm();
  const released = await m.release(lease);
  assert.equal(released.outcome, "refused", JSON.stringify(released));
  if (released.outcome === "refused") assert.match(released.reason, /occupy the worktree/);
  assert.equal(readFileSync(join(lease.path, "dist/out.js"), "utf8"), "built", "nothing is deleted beside a live process");
  assert.equal(onlySlot(m).state, "returning", "the slot is never made available while its output remains");
});

test("a retention claim invalidated after reset leaves lease output in the returning slot", async () => {
  const fixture = repository("lease-owned-return-claim-");
  const m = manager();
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "task-1:0")).lease;
  mkdirSync(join(lease.path, "dist"));
  const output = join(lease.path, "dist/out.js");
  writeFileSync(output, "built");
  const target = advance(fixture, { "next.txt": "new default" });

  const released = await m.release(lease, {
    ownerAuthorized: true,
    beforeReset: async () => {
      assert.equal(gitIn(lease.path, "rev-parse", "HEAD"), fixture.sha);
      return null;
    },
    beforeLeaseCleanup: async () => {
      assert.equal(gitIn(lease.path, "rev-parse", "HEAD"), target);
      return "checkout retention claim was invalidated";
    },
  });
  assert.deepEqual(released, { outcome: "refused", reason: "checkout retention claim was invalidated" });
  assert.equal(readFileSync(output, "utf8"), "built");
  assert.equal(onlySlot(m).state, "returning");
});

test("a process that enters a reused slot during its reset cancels the reservation: nothing is deleted", async (t) => {
  on(t);
  const fixture = repository("lease-owned-acquire-occupied-");
  const occupied = occupiedAfterReset();
  const m = manager({}, { git: occupied.git, occupancy: occupied.occupancy });
  const first = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual-1")).lease;
  assert.equal((await m.release(first)).outcome, "released");
  // Ignored output in an idle slot, from whoever was in it last: the next lease deletes it.
  mkdirSync(join(first.path, "dist"), { recursive: true });
  writeFileSync(join(first.path, "dist/out.js"), "left behind");

  occupied.arm();
  const second = await acquire(m, fixture.clone, fixture.sha, "manual", "manual-2");
  assert.notEqual(second.outcome, "acquired", JSON.stringify(second));
  assert.match(JSON.stringify(second), /occupy the worktree/);
  assert.equal(readFileSync(join(first.path, "dist/out.js"), "utf8"), "left behind", "nothing is deleted beside a live process");
  const slot = onlySlot(m);
  assert.equal(slot.state, "available", "the cancelled reservation leaves the slot available");
  assert.equal(slot.activeLeaseId, null);
});

test("a resume whose exclusive access lapsed only observes: lease output that appeared since is kept", async (t) => {
  on(t);
  const fixture = repository("lease-owned-resume-observe-");
  const m = manager();
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual-1")).lease;
  mkdirSync(join(lease.path, "dist"), { recursive: true });
  writeFileSync(join(lease.path, "dist/first.js"), "deleted at return");
  // The return resets and deletes its output, then stops short of publishing availability.
  const held = await m.release(lease, { beforePublish: async () => "publication held" });
  assert.notEqual(held.outcome, "released", JSON.stringify(held));
  assert.equal(onlySlot(m).state, "returning");
  assert.equal(existsSync(join(lease.path, "dist")), false, "the first attempt deleted the lease output");
  // The resuming caller holds the same lease at the returning row's version.
  const resumed = { ...lease, slotVersion: onlySlot(m).version };

  // Exclusive access lapsed: something wrote into the slot before the return is resumed.
  mkdirSync(join(lease.path, "dist"), { recursive: true });
  writeFileSync(join(lease.path, "dist/late.js"), "written after the reset");
  const observed = await m.release(resumed, { accountingOnly: true });
  assert.equal(observed.outcome, "refused", JSON.stringify(observed));
  if (observed.outcome === "refused") assert.match(observed.reason, /Ignored files appeared in the slot after its interrupted reset/);
  assert.equal(readFileSync(join(lease.path, "dist/late.js"), "utf8"), "written after the reset", "an observing resume deletes nothing");
  assert.equal(onlySlot(m).state, "returning", "the slot stays unavailable");

  // A resume that holds exclusive access again deletes it and publishes the slot.
  assert.equal((await m.release({ ...lease, slotVersion: onlySlot(m).version })).outcome, "released");
  assert.equal(existsSync(join(lease.path, "dist")), false);
  assert.equal(onlySlot(m).state, "available");
});

/** A return that reset and deleted its output but stopped before publishing, with fresh output since. */
async function heldReturn(t: TestContext, prefix: string) {
  const set = overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, true);
  const fixture = repository(prefix);
  const m = manager();
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual-1")).lease;
  const held = await m.release(lease, { beforePublish: async () => "publication held" });
  assert.notEqual(held.outcome, "released", JSON.stringify(held));
  assert.equal(onlySlot(m).state, "returning");
  mkdirSync(join(lease.path, "dist"), { recursive: true });
  writeFileSync(join(lease.path, "dist/late.js"), "written after the reset");
  return { m, lease, set, resumed: { ...lease, slotVersion: onlySlot(m).version } };
}

test("a resumed return asks the caller's after-reset guard before deleting lease output", async (t) => {
  const { m, lease, resumed } = await heldReturn(t, "lease-owned-resume-after-reset-");
  const refused = await m.release(resumed, { beforeLeaseCleanup: async () => "write exclusion lapsed" });
  assert.equal(refused.outcome, "refused", JSON.stringify(refused));
  if (refused.outcome === "refused") assert.match(refused.reason, /write exclusion lapsed/);
  assert.equal(readFileSync(join(lease.path, "dist/late.js"), "utf8"), "written after the reset", "nothing is deleted");
  assert.equal(onlySlot(m).state, "returning", "the slot stays unavailable");
});

test("a resumed return keeps lease output when Lease-owned slot state is turned off before the deletion", async (t) => {
  const { m, lease, set, resumed } = await heldReturn(t, "lease-owned-resume-flag-off-");
  // The flag goes off after the resume began under lease-owned state, just before the deletion.
  const refused = await m.release(resumed, { beforeLeaseCleanup: async () => { set(false); return null; } });
  assert.equal(refused.outcome, "refused", JSON.stringify(refused));
  if (refused.outcome === "refused") assert.match(refused.reason, /Lease-owned slot state was turned off/);
  assert.equal(readFileSync(join(lease.path, "dist/late.js"), "utf8"), "written after the reset", "nothing is deleted");
  assert.equal(onlySlot(m).state, "returning", "the slot stays unavailable");
});

test("Rebuild layer refuses a slot path replaced by a link to another directory, and removes nothing there", async (t) => {
  on(t);
  const fixture = repository("lease-owned-rebuild-link-");
  const m = manager({ claim: claimOf({ steps: [{ argv: INSTALL }], fingerprintPaths: ["lock.txt"] }) });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "task-1")).lease;
  assert.equal((await m.release(lease)).outcome, "released");
  const idle = onlySlot(m);
  assert.deepEqual(idle.preparedLayer, [".claim-cache", "deps"]);
  // Another idle directory on the same device, holding the same layer names.
  const decoy = tempDir("lease-owned-rebuild-decoy-");
  mkdirSync(join(decoy, "deps"), { recursive: true });
  writeFileSync(join(decoy, "deps/keep.js"), "not the slot's");
  const moved = `${lease.path}.moved`;
  renameSync(lease.path, moved);
  symlinkSync(decoy, lease.path);
  t.after(() => { unlinkSync(lease.path); renameSync(moved, lease.path); });

  await assert.rejects(m.rebuildLayer(idle.id, idle.version), /not an exact physical directory/);
  assert.equal(readFileSync(join(decoy, "deps/keep.js"), "utf8"), "not the slot's");
  assert.deepEqual(onlySlot(m).preparedLayer, [".claim-cache", "deps"], "the record is kept");
});

/** `repository`, with the main checkout ignoring env files as most repositories do. */
function repositoryWithEnv(prefix: string) {
  const fixture = repository(prefix);
  const gitignore = readFileSync(join(fixture.origin, ".gitignore"), "utf8");
  const sha = advance(fixture, { ".gitignore": `${gitignore}.env\n.env.*\n` });
  gitIn(fixture.clone, "reset", "-q", "--hard", sha);
  return { ...fixture, sha };
}

test("by default every lease starts with the main checkout's current env files, and none outlives its lease", async () => {
  const fixture = repositoryWithEnv("lease-owned-env-");
  const m = manager({ claim: claimOf({ steps: [{ argv: INSTALL }], fingerprintPaths: ["lock.txt"] }) });
  writeFileSync(join(fixture.clone, ".env.local"), "VALUE=first\n", { mode: 0o600 });
  mkdirSync(join(fixture.clone, "web"));
  writeFileSync(join(fixture.clone, "web/.env"), "WEB=1\n");

  const first = leased(await acquire(m, fixture.clone, fixture.sha, "task", "task-1")).lease;
  assert.equal(readFileSync(join(first.path, ".env.local"), "utf8"), "VALUE=first\n");
  assert.equal(statSync(join(first.path, ".env.local")).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(first.path, "web/.env"), "utf8"), "WEB=1\n");
  assert.deepEqual(onlySlot(m).preparedLayer, [".claim-cache", "deps"], "copied env files are never layer");

  assert.equal((await m.release(first)).outcome, "released");
  const idle = onlySlot(m);
  assert.equal(idle.state, "available");
  assert.deepEqual(idle.preparedLayer, [".claim-cache", "deps"]);
  assert.equal(existsSync(join(first.path, ".env.local")), false, "the copy leaves with its lease");
  assert.equal(existsSync(join(first.path, "web")), false);

  // The main checkout's file changed and one was removed: the next lease sees exactly that.
  writeFileSync(join(fixture.clone, ".env.local"), "VALUE=second\n");
  rmSync(join(fixture.clone, "web"), { recursive: true });
  const second = leased(await acquire(m, fixture.clone, fixture.sha, "check", "check-1")).lease;
  assert.equal(second.path, first.path, "the same slot is reused");
  assert.equal(runs(second.path), 1, "the claim was skipped, so the layer was reused");
  assert.equal(readFileSync(join(second.path, ".env.local"), "utf8"), "VALUE=second\n");
  assert.equal(existsSync(join(second.path, "web/.env")), false, "no lease inherits another lease's env file");
  assert.equal((await m.release(second)).outcome, "released");
  assert.equal(existsSync(join(second.path, ".env.local")), false);
});

test("a claim records install output beside an env copy in a collapsed ignored directory", async () => {
  const fixture = repositoryWithEnv("lease-owned-collapsed-env-output-");
  const ignores = readFileSync(join(fixture.origin, ".gitignore"), "utf8");
  const sha = advance(fixture, { ".gitignore": `${ignores}config/artifact\n` });
  gitIn(fixture.clone, "reset", "-q", "--hard", sha);
  mkdirSync(join(fixture.clone, "config"));
  writeFileSync(join(fixture.clone, "config/.env.local"), "FROM=main\n");
  // Main lists this env file individually. In the slot it is config's only entry before the claim.
  writeFileSync(join(fixture.clone, "config/only-in-main"), "");
  const m = manager({
    claim: claimOf({
      steps: [{ argv: node(`require("fs").appendFileSync("config/artifact","installed\\n")`) }],
      fingerprintPaths: ["lock.txt"],
    }),
  });

  const lease = leased(await acquire(m, fixture.clone, sha, "task", "install")).lease;
  assert.deepEqual(onlySlot(m).leaseEnvCopies, ["config/.env.local"]);
  assert.deepEqual(onlySlot(m).preparedLayer, ["config/artifact"]);
  assert.equal((await m.release(lease)).outcome, "released");
  assert.equal(existsSync(join(lease.path, "config/.env.local")), false);

  const next = leased(await acquire(m, fixture.clone, sha, "task", "reuse")).lease;
  assert.equal(next.slotId, lease.slotId);
  assert.equal(readFileSync(join(next.path, "config/artifact"), "utf8"), "installed\n", "the claim reused its install");
  assert.equal(existsSync(join(next.path, "config/.env.local")), true);
  assert.equal((await m.release(next)).outcome, "released");
});

test("return removes env copies matched by preservation rules while keeping their neighboring files", async () => {
  const fixture = repositoryWithEnv("lease-owned-env-preserved-");
  // The main checkout lists deps/.env separately. The slot ignores deps as a directory.
  const gitignore = join(fixture.clone, ".gitignore");
  writeFileSync(gitignore, readFileSync(gitignore, "utf8").replace("deps/\n", ""));
  mkdirSync(join(fixture.clone, "deps"));
  writeFileSync(join(fixture.clone, "deps/.env"), "NESTED=fixture\n");
  writeFileSync(join(fixture.clone, ".env.local"), "ROOT=fixture\n");
  const m = manager({ preservePaths: [".env.local", "deps"] });
  const first = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual-1")).lease;
  assert.equal((await m.release(first)).outcome, "released");
  mkdirSync(join(first.path, "deps"));
  writeFileSync(join(first.path, "deps/saved.txt"), "retained dependency");

  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual-2")).lease;
  assert.equal(lease.path, first.path);
  assert.equal(readFileSync(join(lease.path, ".env.local"), "utf8"), "ROOT=fixture\n");
  assert.equal(readFileSync(join(lease.path, "deps/.env"), "utf8"), "NESTED=fixture\n");
  assert.deepEqual(onlySlot(m).preparedLayer, ["deps"]);

  const interrupted = await m.release(lease, { beforeLeaseCleanup: async () => "cleanup was interrupted" });
  assert.deepEqual(interrupted, { outcome: "refused", reason: "cleanup was interrupted" });
  const returning = { ...lease, slotVersion: onlySlot(m).version };
  const observed = await m.release(returning, { accountingOnly: true });
  assert.equal(observed.outcome, "refused", JSON.stringify(observed));
  assert.equal(onlySlot(m).state, "returning");
  assert.equal(existsSync(join(lease.path, ".env.local")), true);
  assert.equal(existsSync(join(lease.path, "deps/.env")), true);

  assert.equal((await m.release(returning)).outcome, "released");
  assert.equal(existsSync(join(lease.path, ".env.local")), false);
  assert.equal(existsSync(join(lease.path, "deps/.env")), false);
  assert.equal(readFileSync(join(lease.path, "deps/saved.txt"), "utf8"), "retained dependency");
  assert.equal(onlySlot(m).state, "available");
});

test("an authorized retry can remove an unignored env copy from an interrupted return", async () => {
  const fixture = repositoryWithEnv("lease-owned-interrupted-unignored-env-");
  writeFileSync(join(fixture.clone, ".env.local"), "FROM=main\n");
  const m = manager();
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual")).lease;
  const ignores = readFileSync(join(fixture.origin, ".gitignore"), "utf8").replace(".env.*\n", "");
  const target = advance(fixture, { ".gitignore": ignores });
  const interrupted = m.store.markReturning(lease.slotId, lease.slotVersion, target, Date.now());
  assert.ok(interrupted);
  gitIn(lease.path, "checkout", "--detach", target);
  const copy = join(lease.path, ".env.local");
  assert.equal(gitIn(lease.path, "status", "--porcelain"), "?? .env.local");

  await m.reconcile();
  assert.equal(onlySlot(m).state, "returning");
  const returning = { ...lease, slotVersion: interrupted.version };
  const observed = await m.release(returning, { accountingOnly: true });
  assert.equal(observed.outcome, "refused", JSON.stringify(observed));
  assert.equal(readFileSync(copy, "utf8"), "FROM=main\n");

  const local = join(lease.path, ".env.unrelated");
  writeFileSync(local, "unrelated local file");
  const dirty = await m.release(returning, { ownerAuthorized: true });
  assert.equal(dirty.outcome, "refused", JSON.stringify(dirty));
  assert.equal(readFileSync(local, "utf8"), "unrelated local file");
  assert.equal(existsSync(copy), true);
  unlinkSync(local);

  const resumed = await m.release(returning, { ownerAuthorized: true });
  assert.equal(resumed.outcome, "released", JSON.stringify(resumed));
  assert.equal(onlySlot(m).state, "available");
  assert.equal(existsSync(copy), false);
  assert.equal(gitIn(lease.path, "status", "--porcelain"), "");
});

test("exclusive return logs an env-copy unlink failure and withholds the slot", async (t) => {
  const fixture = repositoryWithEnv("lease-owned-env-return-failure-");
  writeFileSync(join(fixture.clone, ".env.local"), "ROOT=fixture\n");
  const m = manager({ preservePaths: [".env.local"] });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual-1")).lease;
  const copy = join(lease.path, ".env.local");
  assert.equal(readFileSync(copy, "utf8"), "ROOT=fixture\n");

  const events: Array<Record<string, unknown>> = [];
  t.mock.method(console, "info", (line: string) => {
    if (line.startsWith("[worktrees] ")) events.push(JSON.parse(line.slice("[worktrees] ".length)));
  });
  // Inject an unlink error only at the known copy, independent of the test user's permissions.
  const unlink = fsPromises.unlink;
  const fault = t.mock.method(fsPromises, "unlink", async (path: Parameters<typeof unlink>[0]) => {
    if (path === copy) throw Object.assign(new Error("fixture denied unlink"), { code: "EACCES" });
    await unlink(path);
  });
  syncBuiltinESMExports();
  try {
    const result = await m.release(lease, { ownerAuthorized: true });
    assert.equal(result.outcome, "outcomeUnknown", JSON.stringify(result));
    assert.equal(fault.mock.calls.filter(call => call.arguments[0] === copy).length, 1,
      "return attempted to unlink the known copy");
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }

  const slot = onlySlot(m);
  assert.deepEqual(events.filter(event => event.event === "env_provision_failed"), [{
    event: "env_provision_failed",
    poolId: lease.poolId,
    slotOrdinal: slot.ordinal,
    reason: ".env.local could not be checked or removed at return",
    detail: "fixture denied unlink",
  }]);
  assert.equal(readFileSync(copy, "utf8"), "ROOT=fixture\n");
  assert.equal(slot.state, "quarantined");
  assert.equal(slot.activeLeaseId, lease.leaseId);

  const next = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual-2")).lease;
  assert.notEqual(next.slotId, lease.slotId);
  assert.notEqual(next.path, lease.path);
  assert.equal(m.store.slot(lease.slotId)?.state, "quarantined");
  assert.equal(readFileSync(copy, "utf8"), "ROOT=fixture\n");
});

test("with the flag off, no env file is copied into a lease", async (t) => {
  overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, false);
  const fixture = repositoryWithEnv("lease-owned-env-off-");
  const m = manager();
  writeFileSync(join(fixture.clone, ".env.local"), "VALUE=1\n");
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual-1")).lease;
  assert.equal(existsSync(join(lease.path, ".env.local")), false);
});

test("an env file setup writes is lease output: the next lease gets the main checkout's file at that path", async (t) => {
  on(t);
  const fixture = repositoryWithEnv("lease-owned-env-setup-");
  // Setup writes `.env` after the lease's `before` listing, beside its real layer `.tools`.
  const setupArgv = node(`const fs=require("fs");fs.mkdirSync(".tools",{recursive:true});fs.writeFileSync(".tools/bin","x");` +
    `fs.writeFileSync(".env","FROM=setup\\n");`);
  const m = manager({ setupArgv });
  writeFileSync(join(fixture.clone, ".env"), "FROM=main-1\n");

  const first = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual-1")).lease;
  assert.equal(readFileSync(join(first.path, ".env"), "utf8"), "FROM=setup\n", "setup ran after the copy and overwrote it");
  assert.deepEqual(onlySlot(m).preparedLayer, [".tools"], "the env file setup wrote is not layer");
  assert.equal((await m.release(first)).outcome, "released");
  assert.equal(existsSync(join(first.path, ".env")), false, "it leaves with its lease");

  writeFileSync(join(fixture.clone, ".env"), "FROM=main-2\n");
  const second = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual-2")).lease;
  assert.equal(readFileSync(join(second.path, ".tools/bin"), "utf8"), "x", "setup did not rerun; the layer was reused");
  assert.equal(readFileSync(join(second.path, ".env"), "utf8"), "FROM=main-2\n");
  assert.equal((await m.release(second)).outcome, "released");
});

test("an env file an older layer record names is deleted as lease output and replaced by the main checkout's", async (t) => {
  on(t);
  const fixture = repositoryWithEnv("lease-owned-env-record-");
  const m = manager();
  writeFileSync(join(fixture.clone, ".env"), "FROM=main\n");
  const first = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual-1")).lease;
  assert.equal((await m.release(first)).outcome, "released");
  // A record that names an env file, with a stale value left in the slot under it.
  writeFileSync(join(first.path, ".env"), "FROM=stale-lease\n");
  mkdirSync(join(first.path, "deps"));
  db.prepare("UPDATE worktree_slots SET prepared_layer = ?").run(JSON.stringify([".env", "deps"]));

  const second = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual-2")).lease;
  assert.equal(readFileSync(join(second.path, ".env"), "utf8"), "FROM=main\n");
  assert.deepEqual(onlySlot(m).preparedLayer, ["deps"]);
  assert.equal((await m.release(second)).outcome, "released");
  assert.equal(existsSync(join(second.path, ".env")), false);
});

test("inside a layer directory, the main checkout's env file wins every lease, and its copy leaves at return", async (t) => {
  on(t);
  const fixture = repository("lease-owned-env-in-layer-");
  // `.tools` itself is not ignored, so the main checkout's `.tools/.env` is listed on its own.
  const gitignore = readFileSync(join(fixture.origin, ".gitignore"), "utf8").replace(".tools/\n", "");
  const sha = advance(fixture, { ".gitignore": `${gitignore}/.tools/bin\n.env\n.env.*\n` });
  gitIn(fixture.clone, "reset", "-q", "--hard", sha);
  const setupArgv = node(`const fs=require("fs");fs.mkdirSync(".tools",{recursive:true});fs.writeFileSync(".tools/bin","x");` +
    `fs.writeFileSync(".tools/.env","FROM=setup\\n");`);
  const m = manager({ setupArgv });

  // The main checkout has no `.tools/.env`: what setup wrote is setup output, kept with the layer.
  const first = leased(await acquire(m, fixture.clone, sha, "manual", "manual-1")).lease;
  assert.deepEqual(onlySlot(m).preparedLayer, [".tools"], "the layer is recorded whole");
  assert.equal((await m.release(first)).outcome, "released");
  assert.equal(readFileSync(join(first.path, ".tools/.env"), "utf8"), "FROM=setup\n");

  // Now it has one: the lease gets the main checkout's file, and the lease's edit never survives.
  mkdirSync(join(fixture.clone, ".tools"));
  writeFileSync(join(fixture.clone, ".tools/.env"), "FROM=main\n");
  const second = leased(await acquire(m, fixture.clone, sha, "manual", "manual-2")).lease;
  assert.equal(readFileSync(join(second.path, ".tools/.env"), "utf8"), "FROM=main\n");
  assert.deepEqual(onlySlot(m).preparedLayer, [".tools"]);
  writeFileSync(join(second.path, ".tools/.env"), "FROM=lease-2\n");
  assert.equal((await m.release(second)).outcome, "released");
  assert.equal(existsSync(join(second.path, ".tools/.env")), false, "the copy leaves with its lease");
  assert.equal(readFileSync(join(second.path, ".tools/bin"), "utf8"), "x", "the rest of the layer stays");

  writeFileSync(join(fixture.clone, ".tools/.env"), "FROM=main-2\n");
  const third = leased(await acquire(m, fixture.clone, sha, "manual", "manual-3")).lease;
  assert.equal(readFileSync(join(third.path, ".tools/.env"), "utf8"), "FROM=main-2\n", "never the earlier lease's edit");
  assert.equal(readFileSync(join(third.path, ".tools/bin"), "utf8"), "x", "setup did not rerun: the layer was reused");
  assert.equal((await m.release(third)).outcome, "released");
});

test("a copy inside a layer directory leaves at return even when the main checkout dropped its file meanwhile", async (t) => {
  on(t);
  const fixture = repositoryWithEnv("lease-owned-env-dropped-");
  const m = manager({ claim: claimOf({ steps: [{ argv: INSTALL }], fingerprintPaths: ["lock.txt"] }) });
  // The main checkout's `deps` is not ignored there, so it lists `deps/config/.env` on its own.
  writeFileSync(join(fixture.clone, ".gitignore"), readFileSync(join(fixture.clone, ".gitignore"), "utf8").replace("deps/\n", ""));
  const first = leased(await acquire(m, fixture.clone, fixture.sha, "task", "task-1")).lease;
  assert.equal((await m.release(first)).outcome, "released");
  mkdirSync(join(fixture.clone, "deps/config"), { recursive: true });
  writeFileSync(join(fixture.clone, "deps/config/.env"), "FROM=main\n");

  const second = leased(await acquire(m, fixture.clone, fixture.sha, "task", "task-2")).lease;
  assert.equal(readFileSync(join(second.path, "deps/config/.env"), "utf8"), "FROM=main\n");
  assert.deepEqual(onlySlot(m).preparedLayer, [".claim-cache", "deps"]);
  rmSync(join(fixture.clone, "deps"), { recursive: true });
  assert.equal((await m.release(second)).outcome, "released");
  assert.equal(existsSync(join(second.path, "deps/config/.env")), false, "the copy left with its lease");

  const third = leased(await acquire(m, fixture.clone, fixture.sha, "task", "task-3")).lease;
  assert.equal(existsSync(join(third.path, "deps/config/.env")), false, "the next lease inherits no env file");
  assert.equal(runs(third.path), 1, "the claim was skipped: the layer was reused");
  assert.equal((await m.release(third)).outcome, "released");
});

test("restart removes an interrupted lease's env copy after the source is gone and keeps its preserved neighbor", async () => {
  const fixture = repositoryWithEnv("lease-owned-env-restart-");
  const policy = { preservePaths: ["deps"], claim: claimOf({ steps: [{ argv: INSTALL }], fingerprintPaths: ["lock.txt"] }) };
  const m = manager(policy);
  const gitignore = join(fixture.clone, ".gitignore");
  writeFileSync(gitignore, readFileSync(gitignore, "utf8").replace("deps/\n", ""));
  const first = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual-1")).lease;
  assert.equal((await m.release(first)).outcome, "released");
  mkdirSync(join(fixture.clone, "deps"));
  const source = join(fixture.clone, "deps/.env.local");
  writeFileSync(source, "FROM=fixture\n");
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual-2")).lease;
  const copy = join(lease.path, "deps/.env.local");
  const neighbor = join(lease.path, "deps/pkg/index.js");
  assert.equal(readFileSync(copy, "utf8"), "FROM=fixture\n");

  const interrupted = await m.release(lease, { beforeLeaseCleanup: async () => "cleanup was interrupted" });
  assert.deepEqual(interrupted, { outcome: "refused", reason: "cleanup was interrupted" });
  unlinkSync(source);

  const restarted = manager(policy);
  const returning = onlySlot(restarted);
  assert.deepEqual(returning.leaseEnvCopies, ["deps/.env.local"]);
  const observed = await restarted.release({ ...lease, slotVersion: returning.version }, { accountingOnly: true });
  assert.equal(observed.outcome, "refused");
  assert.equal(onlySlot(restarted).state, "returning");
  assert.equal(readFileSync(copy, "utf8"), "FROM=fixture\n");

  await restarted.reconcile();
  assert.equal(onlySlot(restarted).state, "available");
  assert.equal(onlySlot(restarted).leaseEnvCopies, null);
  assert.equal(existsSync(copy), false);
  assert.equal(readFileSync(neighbor, "utf8"), "installed");
  const next = leased(await acquire(restarted, fixture.clone, fixture.sha, "manual", "manual-3")).lease;
  assert.equal(next.slotId, lease.slotId);
  assert.equal(existsSync(copy), false);
  assert.equal(readFileSync(neighbor, "utf8"), "installed");
});

test("opting out before return still removes copies made by the active lease", async (t) => {
  const fixture = repositoryWithEnv("lease-owned-env-opt-out-return-");
  const m = manager({ preservePaths: [".env.local"] });
  const source = join(fixture.clone, ".env.local");
  writeFileSync(source, "FROM=fixture\n");
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "manual-1")).lease;
  const copy = join(lease.path, ".env.local");
  assert.equal(readFileSync(copy, "utf8"), "FROM=fixture\n");

  overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, false);
  unlinkSync(source);
  assert.equal((await m.release(lease)).outcome, "released");
  assert.equal(existsSync(copy), false);
});

test("first return of a pre-upgrade preview-off lease holds an unrecorded env file for recovery", async (t) => {
  const setLeaseOwned = overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, false);
  const fixture = repositoryWithEnv("lease-owned-env-legacy-return-");
  const gitignore = join(fixture.clone, ".gitignore");
  writeFileSync(gitignore, readFileSync(gitignore, "utf8").replace("deps/\n", ""));
  mkdirSync(join(fixture.clone, "deps"));
  const source = join(fixture.clone, "deps/.env.local");
  writeFileSync(source, "FROM=main-fixture\n");
  const m = manager({ preservePaths: ["deps"] });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "legacy-task:0")).lease;
  const env = join(lease.path, "deps/.env.local");
  assert.equal(existsSync(env), false, "the off lease did not receive a copy");
  assert.deepEqual(onlySlot(m).leaseEnvCopies, [], "current opt-outs record that no files were copied");
  db.prepare("UPDATE worktree_slots SET lease_env_copies = NULL WHERE id = ?").run(lease.slotId);
  mkdirSync(join(lease.path, "deps"));
  writeFileSync(env, "FROM=legacy-lease\n");
  const neighbor = join(lease.path, "deps/cache.txt");
  writeFileSync(neighbor, "preserved dependency");

  setLeaseOwned(true);
  const returned = await m.release(lease, { ownerAuthorized: true });
  assert.equal(returned.outcome, "refused", JSON.stringify(returned));
  assert.match(returned.reason, /env files with unknown ownership/);
  const held = onlySlot(m);
  assert.equal(held.state, "quarantined");
  assert.equal(held.activeLeaseId, lease.leaseId);
  assert.equal(readFileSync(env, "utf8"), "FROM=legacy-lease\n");
  assert.equal(readFileSync(neighbor, "utf8"), "preserved dependency");

  const rebuild = await m.rebuildSlot(held.id, "stale task fixture", held.version, { taskOwnerGone: true });
  assert.equal(rebuild.outcome, "refused");
  const terminal = await m.removeTerminalTaskSlot({
    slotId: held.id, expectedVersion: held.version, leaseId: lease.leaseId, ownerKey: lease.owner.key,
    handoff: { current: () => true, releaseInTransaction: () => assert.fail("env hold must block terminal removal") },
  });
  assert.equal(terminal.outcome, "refused");
  const next = leased(await acquire(m, fixture.clone, fixture.sha, "task", "next-task:0")).lease;
  assert.notEqual(next.slotId, lease.slotId);

  unlinkSync(source);
  assert.equal((await m.release({ ...lease, slotVersion: held.version }, { ownerAuthorized: true })).outcome, "refused");
  const saved = join(tempDir("legacy-env-recovery-"), ".env.local");
  renameSync(env, saved);
  assert.equal((await m.release({ ...lease, slotVersion: held.version }, { ownerAuthorized: true })).outcome, "released");
  assert.equal(readFileSync(saved, "utf8"), "FROM=legacy-lease\n");
  assert.equal(readFileSync(neighbor, "utf8"), "preserved dependency");
});

test("a failed env ownership scan holds a pre-upgrade lease and leaves its env file intact", async (t) => {
  const setLeaseOwned = overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, false);
  const fixture = repositoryWithEnv("lease-owned-env-scan-failure-");
  let now = Date.now();
  const m = manager({}, { now: () => now, mountPoints: async () => [] });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "check", "legacy-check")).lease;
  db.prepare("UPDATE worktree_slots SET lease_env_copies = NULL WHERE id = ?").run(lease.slotId);
  const env = join(lease.path, ".env.local");
  writeFileSync(env, "FROM=legacy-lease\n");

  // Only the env ownership scan fails. Git returns no filenames and a nonzero status.
  const bin = tempDir("lease-owned-env-scan-git-");
  writeFileSync(join(bin, "git"), [
    "#!/bin/sh",
    "for arg do",
    `  if [ "$arg" = ':(glob)**/.env' ]; then`,
    '    : > "${0%/*}/scan-attempted"',
    "    exit 128",
    "  fi",
    "done",
    'PATH="${PATH#*:}" exec git "$@"',
    "",
  ].join("\n"), { mode: 0o755 });
  setLeaseOwned(true);
  const originalPath = process.env.PATH;
  let returned;
  try {
    process.env.PATH = bin + delimiter + (originalPath ?? "");
    returned = await m.release(lease, { ownerAuthorized: true });
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
  assert.equal(existsSync(join(bin, "scan-attempted")), true);
  assert.equal(returned.outcome, "refused", JSON.stringify(returned));
  assert.match(returned.reason, /untracked env files could not be verified/);

  // A stale check lease is otherwise eligible for an unattended rebuild after the grace period.
  now += OBSERVATION_REBUILD_AFTER_MS + 1;
  await m.rebuildQuarantined();
  await m.settleReplacements();
  const held = onlySlot(m);
  assert.equal(held.state, "quarantined");
  assert.equal(held.quarantineCategory, "env-ownership");
  assert.equal(held.activeLeaseId, lease.leaseId);
  assert.equal(held.leaseEnvCopies, null);

  const next = leased(await acquire(m, fixture.clone, fixture.sha, "check", "next-check")).lease;
  assert.notEqual(next.slotId, lease.slotId);
  assert.equal(readFileSync(env, "utf8"), "FROM=legacy-lease\n");
});

test("an upgraded lease returns with its env example in an ignored dependency tree", async (t) => {
  const setLeaseOwned = overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, false);
  const fixture = repository("lease-owned-env-example-upgrade-");
  const m = manager({ preservePaths: ["node_modules"] });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "check", "legacy-check")).lease;
  db.prepare("UPDATE worktree_slots SET lease_env_copies = NULL WHERE id = ?").run(lease.slotId);
  const example = join(lease.path, "node_modules/pkg/.env.example");
  mkdirSync(join(lease.path, "node_modules/pkg"), { recursive: true });
  writeFileSync(example, "PLACEHOLDER=example\n");

  setLeaseOwned(true);
  assert.equal((await m.release(lease, { ownerAuthorized: true })).outcome, "released");
  assert.equal(onlySlot(m).state, "available");
  const next = leased(await acquire(m, fixture.clone, fixture.sha, "check", "next-check")).lease;
  assert.equal(next.slotId, lease.slotId);
  assert.equal(readFileSync(example, "utf8"), "PLACEHOLDER=example\n");
});

test("an older lease holds an ignored env example that the main checkout could have supplied", async (t) => {
  const setLeaseOwned = overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, false);
  const fixture = repositoryWithEnv("lease-owned-example-source-");
  const gitignore = join(fixture.clone, ".gitignore");
  writeFileSync(gitignore, readFileSync(gitignore, "utf8").replace("deps/\n", ""));
  mkdirSync(join(fixture.clone, "deps"));
  writeFileSync(join(fixture.clone, "deps/.env.example"), "FROM=main\n");
  const m = manager({ preservePaths: ["deps"] });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "check", "legacy")).lease;
  db.prepare("UPDATE worktree_slots SET lease_env_copies = NULL WHERE id = ?").run(lease.slotId);
  mkdirSync(join(lease.path, "deps"));
  const example = join(lease.path, "deps/.env.example");
  writeFileSync(example, "FROM=slot\n");

  setLeaseOwned(true);
  const returned = await m.release(lease, { ownerAuthorized: true });
  assert.equal(returned.outcome, "refused", JSON.stringify(returned));
  assert.equal(onlySlot(m).quarantineCategory, "env-ownership");
  assert.equal(onlySlot(m).activeLeaseId, lease.leaseId);
  assert.equal(readFileSync(example, "utf8"), "FROM=slot\n");
});

test("unattended rebuild keeps unverified env files after startup clears an interrupted reservation", async (t) => {
  const setLeaseOwned = overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, false);
  const fixture = repositoryWithEnv("lease-owned-interrupted-env-");
  const m = manager();
  const seed = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "seed")).lease;
  assert.equal((await m.release(seed)).outcome, "released");
  const idle = onlySlot(m);
  const reservation = m.store.reserveAvailable({
    slotId: idle.id, version: idle.version, requestedHeadSha: fixture.sha, leaseId: "interrupted",
    ownerKind: "manual", ownerKey: "interrupted", now: Date.now(),
  });
  assert.ok(reservation);
  assert.equal(reservation.leaseEnvCopies, null);
  const env = join(seed.path, ".env.local");
  writeFileSync(env, "FROM=interrupted\n");
  await m.reconcile();
  const interrupted = onlySlot(m);
  assert.equal(interrupted.quarantineCategory, "transition");
  assert.equal(interrupted.activeLeaseId, null);

  setLeaseOwned(true);
  await m.rebuildQuarantined();
  const held = onlySlot(m);
  assert.equal(held.id, idle.id);
  assert.equal(held.quarantineCategory, "env-ownership");
  assert.equal(held.quarantinedAt, interrupted.quarantinedAt);
  assert.equal(readFileSync(env, "utf8"), "FROM=interrupted\n");
});

test("unattended rebuild holds unknown env files after other failed reservations", async (t) => {
  for (const [name, registered, copies] of [
    ["registered checkout without a copy record", true, null],
    ["unregistered checkout without a copy record", false, null],
    ["unregistered checkout whose copy record cannot prove identity", false, []],
  ] as const) {
    await t.test(name, async () => {
      const fixture = repositoryWithEnv("lease-owned-failed-reservation-env-");
      const m = manager();
      const lease = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "seed")).lease;
      assert.equal((await m.release(lease)).outcome, "released");
      const idle = m.store.slot(lease.slotId)!;
      const reservation = m.store.reserveAvailable({
        slotId: idle.id, version: idle.version, requestedHeadSha: fixture.sha, leaseId: "failed",
        ownerKind: "manual", ownerKey: "failed", now: Date.now(),
      });
      assert.ok(reservation);
      if (copies) assert.equal(m.store.recordLeaseEnvCopies(reservation.id, reservation.version, "failed", copies), true);
      const failed = m.store.quarantine(reservation.id, "transition", "operator-authored setup command failed",
        null, Date.now(), reservation.version, "failed");
      assert.ok(failed);
      assert.deepEqual(failed.leaseEnvCopies, copies);
      assert.equal(failed.activeLeaseId, null);
      if (!registered) {
        gitIn(fixture.clone, "worktree", "remove", "--force", lease.path);
        mkdirSync(lease.path, { recursive: true });
      }
      const env = join(lease.path, ".env.local");
      writeFileSync(env, "FROM=failed\n");

      const rebuilt = await m.rebuildSlot(failed.id, "failed reservation", failed.version);
      assert.equal(rebuilt.outcome, "refused", JSON.stringify(rebuilt));
      assert.equal(m.store.slot(failed.id)?.quarantineCategory, "env-ownership");
      assert.equal(readFileSync(env, "utf8"), "FROM=failed\n");
    });
  }
});
/** Installs `deps/a` with a shipped `deps/a/.env.example`, and `deps/newpkg` too while `lock.txt` says v2. */
const INSTALL_SHIPPED_ENV = node(
  `const fs=require("fs");fs.mkdirSync("deps/a",{recursive:true});fs.writeFileSync("deps/a/index.js","a");` +
    `fs.writeFileSync("deps/a/.env.example","SHIPPED=1\\n");fs.appendFileSync("deps/runs.log","run\\n");` +
    `if(fs.readFileSync("lock.txt","utf8").includes("v2")){fs.mkdirSync("deps/newpkg",{recursive:true});fs.writeFileSync("deps/newpkg/index.js","new");}`,
);

test("a reinstall that adds a package beside a shipped .env file keeps it, so the next lease's skipped claim is complete", async (t) => {
  on(t);
  const fixture = repositoryWithEnv("lease-owned-env-shipped-");
  const m = manager({ claim: claimOf({ steps: [{ argv: INSTALL_SHIPPED_ENV }], fingerprintPaths: ["lock.txt"] }) });
  const first = leased(await acquire(m, fixture.clone, fixture.sha, "task", "task-1")).lease;
  assert.deepEqual(onlySlot(m).preparedLayer, ["deps"], "a shipped env file does not fragment the layer");
  assert.equal((await m.release(first)).outcome, "released");

  const v2 = advance(fixture, { "lock.txt": "v2\n" });
  const second = leased(await acquire(m, fixture.clone, v2, "task", "task-2")).lease;
  assert.equal(runs(second.path), 2, "the new lockfile reran the claim");
  assert.equal((await m.release(second)).outcome, "released");

  const third = leased(await acquire(m, fixture.clone, v2, "task", "task-3")).lease;
  assert.equal(runs(third.path), 2, "the claim was skipped");
  assert.equal(readFileSync(join(third.path, "deps/newpkg/index.js"), "utf8"), "new", "the reinstalled package is still there");
  assert.equal(readFileSync(join(third.path, "deps/a/.env.example"), "utf8"), "SHIPPED=1\n", "a dependency's own file is kept");
  assert.deepEqual(onlySlot(m).preparedLayer, ["deps"]);
  assert.equal((await m.release(third)).outcome, "released");
});

test("a main checkout env file the lease skipped never removes setup's file at that path", async (t) => {
  on(t);
  const fixture = repository("lease-owned-env-skipped-");
  const gitignore = readFileSync(join(fixture.origin, ".gitignore"), "utf8").replace(".tools/\n", "");
  const sha = advance(fixture, { ".gitignore": `${gitignore}/.tools/bin\n.env\n.env.*\n` });
  gitIn(fixture.clone, "reset", "-q", "--hard", sha);
  const setupArgv = node(`const fs=require("fs");fs.mkdirSync(".tools",{recursive:true});fs.writeFileSync(".tools/bin","x");` +
    `fs.writeFileSync(".tools/.env","FROM=setup\\n");`);
  const m = manager({ setupArgv });
  // Over 1 MiB, so the lease skips it: setup's file at that path is not replaced.
  mkdirSync(join(fixture.clone, ".tools"));
  writeFileSync(join(fixture.clone, ".tools/.env"), "x".repeat(2 * 1024 * 1024));

  const first = leased(await acquire(m, fixture.clone, sha, "manual", "manual-1")).lease;
  assert.equal(readFileSync(join(first.path, ".tools/.env"), "utf8"), "FROM=setup\n");
  assert.equal((await m.release(first)).outcome, "released");
  assert.equal(readFileSync(join(first.path, ".tools/.env"), "utf8"), "FROM=setup\n", "setup output stays with the layer");

  const second = leased(await acquire(m, fixture.clone, sha, "manual", "manual-2")).lease;
  assert.equal(readFileSync(join(second.path, ".tools/.env"), "utf8"), "FROM=setup\n");
  assert.deepEqual(onlySlot(m).preparedLayer, [".tools"]);
  assert.equal((await m.release(second)).outcome, "released");
});
