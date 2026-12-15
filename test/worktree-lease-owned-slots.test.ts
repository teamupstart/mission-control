import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { delimiter, join } from "node:path";
import { afterEach, test, type TestContext } from "node:test";
import { LEASE_OWNED_SLOT_STATE_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { WorktreeClaimSchema, type WorktreeClaim } from "../src/shared/protocol.ts";
import { openDb } from "../src/server/db.ts";
import { reloadFeatureFlags } from "../src/server/feature-flags/index.ts";
import { prepareRun, run } from "../src/server/util/exec.ts";
import { buildClaimEnvironment } from "../src/server/worktrees/claim.ts";
import { NativeWorktreeGit } from "../src/server/worktrees/git.ts";
import { collectNativeLocalWork } from "../src/server/worktrees/native-lease-return.ts";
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
// a slot keeps its prepared layer and saved paths. Recorded env copies leave with the lease.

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

test("task retention omits newly unignored saved files and links and verifies the plan at return", async () => {
  const fixture = repository("lease-owned-retention-saved-archive-");
  const policy: Partial<WorktreePolicy> = { preservePaths: [".tools/cache"] };
  const m = manager(policy);
  const prior = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "seed")).lease;
  const cache = join(prior.path, ".tools/cache");
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, "tool"), "warm install\n");
  symlinkSync("tool", join(cache, "link"));
  const ignores = readFileSync(join(fixture.origin, ".gitignore"), "utf8").replace(".tools/\n", "");
  const target = advance(fixture, { ".gitignore": ignores });
  assert.equal((await m.release(prior)).outcome, "released");

  const lease = leased(await acquire(m, fixture.clone, target, "task", "finished-task:0")).lease;
  assert.equal(lease.slotId, prior.slotId);
  writeFileSync(join(lease.path, "lock.txt"), "tracked edit\n");
  // This staged edit goes into the archive and must not block the saved omissions.
  gitIn(lease.path, "add", "--", "lock.txt");
  writeFileSync(join(lease.path, "notes.txt"), "local task notes\n");
  const archive = await collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, lease));
  assert.equal(archive.kind, "files", JSON.stringify(archive));
  assert.deepEqual(archive.files.map(file => file.path), ["lock.txt", "notes.txt"]);
  const retainedUnder = archive.retainedUnder;
  assert.ok(retainedUnder);
  assert.equal(retainedUnder.sha, target);
  assert.deepEqual(retainedUnder.omittedPaths, [".tools/cache/link", ".tools/cache/tool"]);

  const inconsistent = await m.release(lease, {
    retainedUnder: { ...retainedUnder, omittedPaths: [...retainedUnder.omittedPaths, "notes.txt"] },
  });
  assert.equal(inconsistent.outcome, "refused", JSON.stringify(inconsistent));
  assert.match(inconsistent.reason, /remove a path omitted from the archive/);

  const afterRefusal = { ...lease, slotVersion: onlySlot(m).version };
  const changed = await m.release(afterRefusal, {
    retainedUnder,
    beforeReset: async () => {
      // Change policy during the final access check, after the reset has inspected the saved paths.
      if (onlySlot(m).state === "returning") policy.preservePaths = [];
      return null;
    },
  });
  assert.equal(changed.outcome, "refused", JSON.stringify(changed));
  assert.match(changed.reason, /preservation policy changed before reset/i);
  assert.equal(onlySlot(m).activeLeaseId, lease.leaseId);
  assert.equal(readFileSync(join(lease.path, "notes.txt"), "utf8"), "local task notes\n");
  assert.equal(readlinkSync(join(cache, "link")), "tool");

  policy.preservePaths = [".tools/cache"];
  const afterPolicyChange = { ...lease, slotVersion: onlySlot(m).version };
  const interrupted = await m.release(afterPolicyChange, {
    retainedUnder,
    beforeLeaseCleanup: async () => "fixture pauses return after reset",
  });
  assert.deepEqual(interrupted, { outcome: "refused", reason: "fixture pauses return after reset" });
  const returning = onlySlot(m);
  assert.equal(returning.state, "returning");
  advance(fixture, { "lock.txt": "new default\n" });
  const pending = { ...lease, slotVersion: returning.version };
  const resumedPlan = await collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, pending));
  assert.deepEqual(resumedPlan, { kind: "files", files: [], retainedUnder });
  const unsafeResume = await m.release(pending, {
    retainedUnder: { ...retainedUnder, omittedPaths: ["outside-the-saved-path"] },
  });
  assert.equal(unsafeResume.outcome, "refused");
  assert.match(unsafeResume.reason, /could not verify a path omitted from the archive/);
  assert.equal((await m.release(pending, { retainedUnder })).outcome, "released");
  assert.equal(onlySlot(m).currentHeadSha, target);
  assert.equal(readFileSync(join(cache, "tool"), "utf8"), "warm install\n");
  assert.equal(readlinkSync(join(cache, "link")), "tool");
});

test("task retention stops before checkout when the last access check clears env ownership", async () => {
  const fixture = repositoryWithEnv("lease-owned-retention-env-before-checkout-");
  writeFileSync(join(fixture.clone, ".env.local"), "FROM=fixture\n");
  const m = manager();
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "finished-task:0")).lease;
  // Neither checkout ignores the copy at reset time. Git clean would remove it.
  const ignore = join(lease.path, ".gitignore");
  const ignores = readFileSync(ignore, "utf8").replace(".env.*\n", "");
  writeFileSync(ignore, ignores);
  const target = advance(fixture, { ".gitignore": ignores });
  assert.notEqual(target, fixture.sha);
  const archive = await collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, lease));
  assert.equal(archive.kind, "files");
  assert.deepEqual(archive.files.map(file => file.path), [".gitignore"]);
  assert.deepEqual(archive.retainedUnder, { sha: target, leaseOwned: true, envCopies: [".env.local"], omittedPaths: [], omittedEnvCopies: [".env.local"] });

  const result = await m.release(lease, {
    retainedUnder: archive.retainedUnder,
    beforeReset: async () => {
      if (onlySlot(m).state === "returning") {
        db.prepare("UPDATE worktree_slots SET lease_env_copies = '[]' WHERE id = ?").run(lease.slotId);
      }
      return null;
    },
  });
  assert.equal(result.outcome, "refused", JSON.stringify(result));
  assert.match(result.reason, /env copy record changed after local work was archived/);
  const copy = join(lease.path, ".env.local");
  assert.deepEqual({
    head: gitIn(lease.path, "rev-parse", "HEAD"),
    copy: existsSync(copy) ? readFileSync(copy, "utf8") : null,
  }, { head: fixture.sha, copy: "FROM=fixture\n" });
  const slot = onlySlot(m);
  assert.deepEqual(slot.leaseEnvCopies, []);
  assert.equal(slot.state, "leased");
  assert.equal(slot.activeLeaseId, lease.leaseId);
});

for (const timing of ["after checkout", "as Git clean starts"]) {
  test(`task retention protects an unignored copy when env ownership changes ${timing}`, async () => {
    const fixture = repositoryWithEnv("lease-owned-retention-env-before-clean-");
    writeFileSync(join(fixture.clone, ".env.local"), "FROM=fixture\n");
    let afterCheckout: (() => void) | undefined;
    let cleanStarted = false;
    const git = new NativeWorktreeGit(async (command, args, options) => {
      if (afterCheckout && args[2] === "clean") {
        cleanStarted = true;
        if (timing === "as Git clean starts") afterCheckout();
      }
      const result = await run(command, args, options);
      if (args[2] === "checkout" && result.code === 0 && timing === "after checkout") afterCheckout?.();
      return result;
    });
    const m = manager({}, { git });
    const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "finished-task:0")).lease;
    const copy = join(lease.path, ".env.local");
    const ignore = join(lease.path, ".gitignore");
    const ignores = readFileSync(ignore, "utf8").replace(".env.*\n", "");
    writeFileSync(ignore, ignores);
    const target = advance(fixture, { ".gitignore": ignores });
    assert.notEqual(target, fixture.sha);
    const archive = await collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, lease));
    assert.equal(archive.kind, "files");
    assert.deepEqual(archive.files.map(file => file.path), [".gitignore"]);
    assert.deepEqual(archive.retainedUnder, { sha: target, leaseOwned: true, envCopies: [".env.local"], omittedPaths: [], omittedEnvCopies: [".env.local"] });

    afterCheckout = () => {
      assert.equal(gitIn(lease.path, "rev-parse", "HEAD"), target);
      // The checkout process has finished, but its locked index may still be pending publication.
      assert.equal(gitIn(lease.path, "status", "--porcelain", "--", ".env.local"), "?? .env.local");
      db.prepare("UPDATE worktree_slots SET lease_env_copies = '[]' WHERE id = ?").run(lease.slotId);
    };
    const result = await m.release(lease, { retainedUnder: archive.retainedUnder });
    assert.equal(result.outcome, "refused", JSON.stringify(result));
    assert.match(result.reason, /env copy record changed after local work was archived/);
    assert.equal(gitIn(lease.path, "status", "--porcelain"), "?? .env.local");
    assert.equal(existsSync(copy) && readFileSync(copy, "utf8"), "FROM=fixture\n");
    assert.equal(cleanStarted, timing === "as Git clean starts");
    const slot = onlySlot(m);
    assert.ok(slot.returnCleanupIgnored);
    assert.deepEqual(JSON.parse(slot.returnCleanupIgnored), {
      phase: cleanStarted ? "output" : "clean", envCopies: [".env.local"], omittedPaths: [],
    });
    assert.deepEqual(slot.leaseEnvCopies, []);
    assert.equal(slot.state, "returning");
    assert.equal(slot.activeLeaseId, lease.leaseId);
  });
}

test("task retention resumes an interrupted lease clean only under a fresh archive guard", async () => {
  const fixture = repositoryWithEnv("lease-owned-retention-resume-clean-");
  writeFileSync(join(fixture.clone, ".env.local"), "FROM=fixture\n");
  let checkouts = 0;
  let interrupt: (() => void) | undefined;
  const git = new NativeWorktreeGit(async (command, args, options) => {
    const result = await run(command, args, options);
    if (args[2] === "checkout" && result.code === 0) {
      checkouts++;
      interrupt?.();
    }
    return result;
  });
  const policy = { preservePaths: ["saved"] };
  const m = manager(policy, { git });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "finished-task:0")).lease;
  const notes = join(lease.path, "notes.txt");
  const saved = join(lease.path, "saved/tool");
  const copy = join(lease.path, ".env.local");
  mkdirSync(join(lease.path, "saved"));
  writeFileSync(saved, "keep\n");
  writeFileSync(notes, "archived\n");
  const ignore = join(lease.path, ".gitignore");
  const ignores = readFileSync(ignore, "utf8").replace(".env.*\n", "");
  writeFileSync(ignore, ignores);
  const target = advance(fixture, { ".gitignore": ignores });
  const archive = await collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, lease));
  assert.equal(archive.kind, "files");
  assert.deepEqual(archive.files.map(file => file.path), [".gitignore", "notes.txt"]);
  const writeCopies = db.prepare("UPDATE worktree_slots SET lease_env_copies = ? WHERE id = ?");
  interrupt = () => writeCopies.run("[]", lease.slotId);
  checkouts = 0;
  const first = await m.release(lease, { retainedUnder: archive.retainedUnder });
  assert.equal(first.outcome, "refused");
  assert.match(first.reason, /env copy record changed/);
  assert.equal(gitIn(lease.path, "rev-parse", "HEAD"), target);
  interrupt = undefined;
  const restarted = manager(policy, { git });
  const slot = onlySlot(restarted);
  assert.equal(slot.state, "returning");
  const retry = { ...lease, slotVersion: slot.version };
  const changed = await restarted.release(retry, { ownerAuthorized: true, beforeReset: async () => null });
  assert.equal(changed.outcome, "refused");
  assert.match(changed.reason, /env copy record/);
  writeCopies.run(JSON.stringify([".env.local"]), lease.slotId);
  advance(fixture, { "other.txt": "later default\n" });
  const current = await collectNativeLocalWork(retry.path, () => restarted.retentionReturnTarget(fixture.clone, retry));
  assert.equal(current.kind, "files");
  assert.deepEqual(current.files.map(file => file.path), ["notes.txt"]);
  assert.deepEqual(current.retainedUnder?.omittedPaths, ["saved/tool"]);
  assert.deepEqual(current.retainedUnder?.omittedEnvCopies, [".env.local"]);
  const options = { ownerAuthorized: true, retainedUnder: current.retainedUnder, beforeReset: async () => null };
  // Ownership matches again. Change only the persisted phase, leaving valid JSON.
  const progress = onlySlot(restarted).returnCleanupIgnored;
  assert.ok(progress);
  const writeProgress = db.prepare("UPDATE worktree_slots SET return_cleanup_ignored = ? WHERE id = ?");
  writeProgress.run(JSON.stringify({ ...JSON.parse(progress), phase: "unsupported" }), lease.slotId);
  const malformed = await restarted.release(retry, options);
  assert.equal(malformed.outcome, "refused");
  assert.match(malformed.reason, /invalid cleanup inventory/);
  const held = onlySlot(restarted);
  assert.deepEqual(held.leaseEnvCopies, [".env.local"]);
  assert.equal(held.state, "returning");
  assert.equal(held.activeLeaseId, lease.leaseId);
  assert.equal(readFileSync(notes, "utf8"), "archived\n");
  assert.equal(readFileSync(copy, "utf8"), "FROM=fixture\n");
  writeProgress.run(progress, lease.slotId);

  assert.equal((await restarted.release(retry, { ...options, accountingOnly: true })).outcome, "refused");
  assert.equal((await restarted.release(retry, { ...options, beforeReset: undefined })).outcome, "refused");
  const expired = await restarted.release(retry, { ...options, beforeReset: async () => "archive guard expired" });
  assert.deepEqual(expired, { outcome: "refused", reason: "archive guard expired" });
  const denied = await restarted.release(retry, { ...options, beforeLeaseCleanup: async () => "ownership expired" });
  assert.deepEqual(denied, { outcome: "refused", reason: "ownership expired" });
  assert.equal(readFileSync(notes, "utf8"), "archived\n");
  assert.equal(readFileSync(copy, "utf8"), "FROM=fixture\n");
  let checks = 0;
  const drift = await restarted.release(retry, {
    ...options, beforeReset: async () => {
      if (++checks === 2) writeCopies.run("[]", lease.slotId);
      return null;
    },
  });
  assert.equal(drift.outcome, "refused");
  assert.match(drift.reason, /env copy record changed/);
  writeCopies.run(JSON.stringify([".env.local"]), lease.slotId);
  gitIn(lease.path, "add", "notes.txt");
  assert.equal((await restarted.release(retry, options)).outcome, "refused");
  assert.equal(gitIn(lease.path, "show", ":notes.txt"), "archived");
  gitIn(lease.path, "restore", "--staged", "notes.txt");
  assert.equal(readFileSync(notes, "utf8"), "archived\n");
  assert.equal(readFileSync(copy, "utf8"), "FROM=fixture\n");
  assert.equal(onlySlot(restarted).activeLeaseId, lease.leaseId);
  assert.deepEqual(await restarted.release(retry, {
    ...options, beforeReset: async () => existsSync(notes) ? null : "pre-clean fingerprint no longer matches",
  }), { outcome: "released" });
  assert.equal(checkouts, 1);
  assert.equal(gitIn(lease.path, "rev-parse", "HEAD"), target);
  assert.equal(existsSync(notes), false);
  assert.equal(existsSync(copy), false);
  assert.equal(readFileSync(saved, "utf8"), "keep\n");
  assert.equal(onlySlot(restarted).state, "available");
  assert.equal(onlySlot(restarted).returnCleanupIgnored, null);
});

test("task retention keeps earlier saved omissions when a retry no longer lists them", async () => {
  const fixture = repository("lease-owned-retention-resume-saved-");
  const policy = { preservePaths: ["saved"] };
  let interrupt = false;
  const git = new NativeWorktreeGit(async (command, args, options) => {
    const result = await run(command, args, options);
    if (interrupt && args[2] === "checkout" && result.code === 0) policy.preservePaths = [];
    return result;
  });
  const m = manager(policy, { git });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "finished-task:0")).lease;
  const saved = join(lease.path, "saved/tool");
  const notes = join(lease.path, "notes.txt");
  mkdirSync(join(lease.path, "saved"));
  writeFileSync(saved, "only copy\n");
  writeFileSync(notes, "ordinary work\n");
  const ignores = readFileSync(join(fixture.clone, ".gitignore"), "utf8");
  advance(fixture, { ".gitignore": ignores + "saved/\n" });
  const collect = () => collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, lease));
  const archive = await collect();
  assert.equal(archive.kind, "files");
  assert.deepEqual(archive.retainedUnder?.omittedPaths, ["saved/tool"]);
  interrupt = true;
  assert.equal((await m.release(lease, { retainedUnder: archive.retainedUnder })).outcome, "refused");
  interrupt = false;
  const retry = { ...lease, slotVersion: onlySlot(m).version };
  const current = await collect();
  assert.equal(current.kind, "files");
  assert.equal(current.retainedUnder, undefined);
  const options = { ownerAuthorized: true, beforeReset: async () => null };
  const blocked = await m.release(retry, options);
  assert.equal(blocked.outcome, "refused", JSON.stringify(blocked));
  assert.match(blocked.reason, /omitted from the archive/);
  assert.equal(readFileSync(saved, "utf8"), "only copy\n");
  assert.equal(readFileSync(notes, "utf8"), "ordinary work\n");
  assert.equal(onlySlot(m).activeLeaseId, lease.leaseId);
  policy.preservePaths = ["saved"];
  const paused = await m.release(retry, {
    ...options, beforeLeaseCleanup: async () => existsSync(notes) ? null : "pause after Git clean",
  });
  assert.deepEqual(paused, { outcome: "refused", reason: "pause after Git clean" });
  assert.equal(existsSync(notes), false);
  policy.preservePaths = [];
  const outputRetry = await m.release(retry, options);
  assert.equal(outputRetry.outcome, "refused");
  assert.match(outputRetry.reason, /omitted from the archive/);
  assert.equal(readFileSync(saved, "utf8"), "only copy\n");
  policy.preservePaths = ["saved"];
  assert.deepEqual(await m.release(retry, options), { outcome: "released" });
  assert.equal(readFileSync(saved, "utf8"), "only copy\n");
});

test("task retention rechecks ownership on retry when checkout now ignores the only omission", async () => {
  const fixture = repositoryWithEnv("lease-owned-retention-ignored-retry-");
  writeFileSync(join(fixture.clone, ".env.local"), "FROM=fixture\n");
  const writeCopies = db.prepare("UPDATE worktree_slots SET lease_env_copies = ? WHERE id = ?");
  let afterCheckout: (() => void) | undefined;
  const git = new NativeWorktreeGit(async (command, args, options) => {
    const result = await run(command, args, options);
    if (args[2] === "checkout" && result.code === 0) afterCheckout?.();
    return result;
  });
  const m = manager({}, { git });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "finished-task:0")).lease;
  const ignore = join(lease.path, ".gitignore");
  writeFileSync(ignore, readFileSync(ignore, "utf8").replace(".env.*\n", ""));
  const collect = () => collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, lease));
  const archive = await collect();
  assert.equal(archive.kind, "files");
  assert.deepEqual(archive.retainedUnder?.omittedEnvCopies, [".env.local"]);
  afterCheckout = () => writeCopies.run("[]", lease.slotId);
  assert.equal((await m.release(lease, { retainedUnder: archive.retainedUnder })).outcome, "refused");
  const retry = { ...lease, slotVersion: onlySlot(m).version };
  writeCopies.run(JSON.stringify([".env.local"]), lease.slotId);
  assert.deepEqual(await collect(), { kind: "files", files: [] });
  let checks = 0;
  const drift = await m.release(retry, {
    beforeReset: async () => null,
    beforeLeaseCleanup: async () => {
      if (++checks === 2) writeCopies.run("[]", lease.slotId);
      return null;
    },
  });
  assert.equal(drift.outcome, "refused");
  assert.match(drift.reason, /env copy record changed/);
  assert.equal(readFileSync(join(lease.path, ".env.local"), "utf8"), "FROM=fixture\n");
  assert.equal(onlySlot(m).state, "returning");
});

test("task retention refuses cleanup when saved paths change after checkout", async () => {
  const fixture = repositoryWithEnv("lease-owned-retention-cleanup-drift-");
  writeFileSync(join(fixture.clone, ".env.local"), "FROM=fixture\n");
  const policy: Partial<WorktreePolicy> = { preservePaths: ["dist/cache"] };
  const git = new NativeWorktreeGit();
  const m = manager(policy, { git });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "finished-task:0")).lease;
  const copy = join(lease.path, ".env.local");
  const ignore = join(lease.path, ".gitignore");
  writeFileSync(ignore, readFileSync(ignore, "utf8").replace(".env.*\n", ""));
  mkdirSync(join(lease.path, "dist"));
  const saved = join(lease.path, "dist/cache");
  writeFileSync(saved, "saved install\n");
  const target = advance(fixture, { "next.txt": "new default\n" });

  // The copy binds the plan without any ordinary omissions that could independently block cleanup.
  const archive = await collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, lease));
  assert.equal(archive.kind, "files");
  assert.deepEqual(archive.retainedUnder, {
    sha: target, leaseOwned: true, preservePaths: ["dist/cache"], envCopies: [".env.local"], omittedPaths: [], omittedEnvCopies: [".env.local"],
  });
  const reset = git.reset.bind(git);
  git.reset = async (...args) => {
    const result = await reset(...args);
    if (result.ok) policy.preservePaths = [];
    return result;
  };

  const result = await m.release(lease, { retainedUnder: archive.retainedUnder, beforeLeaseCleanup: async () => null });
  assert.equal(gitIn(lease.path, "rev-parse", "HEAD"), target);
  assert.deepEqual(result, { outcome: "refused", reason: "pool return target, dependency policy, or env copy record changed after local work was archived" });
  assert.equal(readFileSync(saved, "utf8"), "saved install\n");
  assert.equal(readFileSync(copy, "utf8"), "FROM=fixture\n");
  assert.equal(onlySlot(m).state, "returning");
  assert.equal(onlySlot(m).activeLeaseId, lease.leaseId);
});

for (const timing of ["after checkout", "before env copy removal"]) {
  test(`task retention refuses cleanup when the persisted env copy record changes ${timing}`, async () => {
    const fixture = repositoryWithEnv("lease-owned-retention-env-drift-");
    writeFileSync(join(fixture.clone, ".env.local"), "FROM=fixture\n");
    const git = new NativeWorktreeGit();
    const m = manager({}, { git });
    const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "finished-task:0")).lease;
    const copy = join(lease.path, ".env.local");
    const ignore = join(lease.path, ".gitignore");
    writeFileSync(ignore, readFileSync(ignore, "utf8").replace(".env.*\n", ""));
    const target = advance(fixture, { "next.txt": "new default\n" });
    const archive = await collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, lease));
    assert.equal(archive.kind, "files");
    assert.deepEqual(archive.retainedUnder, { sha: target, leaseOwned: true, envCopies: [".env.local"], omittedPaths: [], omittedEnvCopies: [".env.local"] });

    let changed = false;
    const clearCopies = () => {
      assert.equal(gitIn(lease.path, "rev-parse", "HEAD"), target);
      assert.equal(readFileSync(copy, "utf8"), "FROM=fixture\n");
      db.prepare("UPDATE worktree_slots SET lease_env_copies = '[]' WHERE id = ?").run(lease.slotId);
      changed = true;
    };
    if (timing === "after checkout") {
      const reset = git.reset.bind(git);
      git.reset = async (...args) => {
        const result = await reset(...args);
        if (result.ok) clearCopies();
        return result;
      };
    }
    const result = await m.release(lease, {
      retainedUnder: archive.retainedUnder,
      beforeLeaseCleanup: async () => {
        if (timing === "before env copy removal" && !changed) clearCopies();
        return null;
      },
    });
    assert.ok(changed);
    assert.deepEqual(result, { outcome: "refused", reason: "pool return target, dependency policy, or env copy record changed after local work was archived" });
    assert.equal(readFileSync(copy, "utf8"), "FROM=fixture\n");
    const slot = onlySlot(m);
    assert.deepEqual(slot.leaseEnvCopies, []);
    assert.equal(slot.state, "returning");
    assert.equal(slot.activeLeaseId, lease.leaseId);
  });
}

test("task retention refuses lease-output deletion when saved paths change after env copy removal", async () => {
  const fixture = repositoryWithEnv("lease-owned-retention-output-drift-");
  writeFileSync(join(fixture.clone, ".env.local"), "FROM=fixture\n");
  const policy: Partial<WorktreePolicy> = {};
  const m = manager(policy);
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "finished-task:0")).lease;
  const copy = join(lease.path, ".env.local");
  const ignore = join(lease.path, ".gitignore");
  writeFileSync(ignore, readFileSync(ignore, "utf8").replace(".env.*\n", ""));
  mkdirSync(join(lease.path, "dist"));
  const output = join(lease.path, "dist/output");
  writeFileSync(output, "keep this build\n");
  const archive = await collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, lease));
  assert.equal(archive.kind, "files");
  assert.deepEqual(archive.retainedUnder, { sha: fixture.sha, leaseOwned: true, envCopies: [".env.local"], omittedPaths: [], omittedEnvCopies: [".env.local"] });

  const copyPresent: boolean[] = [];
  const result = await m.release(lease, {
    retainedUnder: archive.retainedUnder,
    beforeLeaseCleanup: async () => {
      const present = existsSync(copy);
      copyPresent.push(present);
      if (!present) policy.preservePaths = ["dist/output"];
      return null;
    },
  });
  assert.deepEqual(copyPresent, [true, false], "only the second check runs after the env copy leaves");
  assert.deepEqual(result, { outcome: "refused", reason: "pool return target, dependency policy, or env copy record changed after local work was archived" });
  assert.equal(readFileSync(output, "utf8"), "keep this build\n");
  const slot = onlySlot(m);
  assert.equal(slot.state, "returning");
  assert.equal(slot.activeLeaseId, lease.leaseId);
});

test("task retention refuses checkout when a saved dependency is staged during the last access check", async () => {
  const fixture = repository("lease-owned-retention-staged-dependency-");
  const m = manager({ preservePaths: ["saved"] });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "finished-task:0")).lease;
  const relative = "saved/tool";
  const file = join(lease.path, relative);
  mkdirSync(join(lease.path, "saved"));
  writeFileSync(file, "local install\n");
  const target = advance(fixture, { "next.txt": "new default\n" });
  const archive = await collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, lease));
  assert.equal(archive.kind, "files");
  assert.deepEqual(archive.files, []);
  assert.equal(archive.retainedUnder?.sha, target);
  assert.deepEqual(archive.retainedUnder?.omittedPaths, [relative]);
  assert.deepEqual(archive.retainedUnder?.omittedEnvCopies, []);

  const indexEntry = () => gitIn(lease.path, "ls-files", "--stage", "--", relative);
  let staged = "";
  const result = await m.release(lease, {
    retainedUnder: archive.retainedUnder,
    beforeReset: async () => {
      // The returning row exists only at the final check, after preservation inventory.
      if (!staged && onlySlot(m).state === "returning") {
        gitIn(lease.path, "add", "--", relative);
        staged = indexEntry();
      }
      return null;
    },
  });
  assert.match(staged, /^100644 [0-9a-f]+ 0\tsaved\/tool$/);
  const slot = onlySlot(m);
  assert.deepEqual({
    outcome: result.outcome, head: gitIn(lease.path, "rev-parse", "HEAD"), index: indexEntry(),
    bytes: existsSync(file) ? readFileSync(file, "utf8") : null, state: slot.state, lease: slot.activeLeaseId,
  }, {
    outcome: "refused", head: fixture.sha, index: staged, bytes: "local install\n", state: "leased", lease: lease.leaseId,
  });
  assert.equal(result.outcome, "refused");
  assert.match(result.reason, /omitted from the archive is now tracked or staged/);
});

async function savedCheckout(git: NativeWorktreeGit, start: "base" | "target" = "base") {
  const fixture = repository("lease-owned-retention-dispatch-");
  const m = manager({ preservePaths: ["saved"] }, { git });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "finished-task:0")).lease;
  const relative = "saved/tool";
  const file = join(lease.path, relative);
  mkdirSync(join(lease.path, "saved"));
  writeFileSync(file, "only copy\n");
  const target = advance(fixture, { "next.txt": "new default\n" });
  if (start === "target") {
    // A forced checkout can replace the index even when HEAD need not move.
    gitIn(lease.path, "checkout", "--detach", target);
    writeFileSync(join(lease.path, "next.txt"), "archived edit\n");
    gitIn(lease.path, "add", "next.txt");
    assert.equal(gitIn(lease.path, "show", ":next.txt"), "archived edit");
  }
  const archive = await collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, lease));
  assert.equal(archive.kind, "files");
  assert.equal(archive.retainedUnder?.sha, target);
  assert.deepEqual(archive.retainedUnder?.omittedPaths, [relative]);
  const lock = gitIn(lease.path, "rev-parse", "--path-format=absolute", "--git-path", "index.lock");
  return { m, lease, relative, file, lock, target, base: fixture.sha, retainedUnder: archive.retainedUnder };
}

test("task retention refuses a saved omission staged at checkout dispatch", async () => {
  let atDispatch: (() => void) | undefined;
  const prepare: typeof prepareRun = async (command, args, options) => {
    const start = await prepareRun(command, args, options);
    if (args[2] === "checkout") atDispatch?.();
    return start;
  };
  const git = new NativeWorktreeGit({
    prepare,
    run: async (command, args, options) => {
      const start = await prepare(command, args, options);
      assert.ok(start);
      return start();
    },
  });
  const { m, lease, relative, file, lock, base, retainedUnder } = await savedCheckout(git);
  const indexEntry = () => gitIn(lease.path, "ls-files", "--stage", "--", relative);
  let staged = "";
  atDispatch = () => {
    gitIn(lease.path, "add", "--", relative);
    staged = indexEntry();
  };
  const result = await m.release(lease, { retainedUnder });
  assert.match(staged, /^100644 [0-9a-f]+ 0\tsaved\/tool$/);
  const slot = onlySlot(m);
  assert.deepEqual({
    outcome: result.outcome, head: gitIn(lease.path, "rev-parse", "HEAD"), index: indexEntry(),
    bytes: existsSync(file) ? readFileSync(file, "utf8") : null, state: slot.state, lease: slot.activeLeaseId,
  }, {
    outcome: "refused", head: base, index: staged, bytes: "only copy\n", state: "leased", lease: lease.leaseId,
  });
  assert.equal(result.outcome, "refused");
  assert.match(result.reason, /index changed/i);
  assert.equal(existsSync(lock), false);
});

test("task retention leaves another writer's existing index lock intact", async () => {
  const { m, lease, file, lock, base, retainedUnder } = await savedCheckout(new NativeWorktreeGit());
  writeFileSync(lock, "another writer", { flag: "wx" });
  const result = await m.release(lease, { retainedUnder });
  assert.equal(result.outcome, "refused", JSON.stringify(result));
  assert.match(result.reason, /could not reserve the Git index/i);
  assert.equal(readFileSync(lock, "utf8"), "another writer");
  assert.equal(gitIn(lease.path, "rev-parse", "HEAD"), base);
  assert.equal(readFileSync(file, "utf8"), "only copy\n");
  assert.equal(onlySlot(m).state, "leased");
  assert.equal(onlySlot(m).activeLeaseId, lease.leaseId);
});

for (const start of ["base", "target"] as const) {
  test(`task retention drops its own index lock without publishing a failed checkout from ${start}`, async () => {
    let original: Buffer | undefined;
    const git = new NativeWorktreeGit(async (command, args, options) => {
      if (args[2] === "checkout" && options?.env?.GIT_INDEX_FILE) {
        assert.equal(options.env.GIT_INDEX_FILE, lock);
        original = readFileSync(index);
        if (start === "base") {
          // Git wrote a new index, but failed before moving HEAD.
          const read = await run("git", ["-C", lease.path, "read-tree", target], options);
          assert.equal(read.code, 0, read.stderr);
        } else {
          // HEAD alone cannot prove the checkout replaced this copy.
          writeFileSync(lock, "incomplete checkout index");
        }
        return { code: 1, stdout: "", stderr: "fixture checkout failure", outcomeUnknown: false, overflowed: false };
      }
      return run(command, args, options);
    });
    const { m, lease, file, lock, base, target, retainedUnder } = await savedCheckout(git, start);
    const index = gitIn(lease.path, "rev-parse", "--path-format=absolute", "--git-path", "index");
    const result = await m.release(lease, { retainedUnder });
    assert.match(JSON.stringify(result), /fixture checkout failure/);
    assert.equal(existsSync(lock), false);
    assert.deepEqual(readFileSync(index), original);
    assert.equal(gitIn(lease.path, "rev-parse", "HEAD"), start === "base" ? base : target);
    assert.equal(readFileSync(file, "utf8"), "only copy\n");
    assert.equal(onlySlot(m).activeLeaseId, lease.leaseId);
  });

  test(`task retention publishes the checkout index but holds the lease when post-checkout fails from ${start}`, async () => {
    const { m, lease, file, lock, target, retainedUnder } = await savedCheckout(new NativeWorktreeGit(), start);
    const hooks = tempDir("lease-owned-failing-post-checkout-");
    writeFileSync(join(hooks, "post-checkout"), "#!/bin/sh\necho 'fixture post-checkout failure' >&2\nexit 1\n", { mode: 0o755 });
    gitIn(lease.path, "config", "--local", "core.hooksPath", hooks);

    const result = await m.release(lease, { retainedUnder });
    assert.equal(result.outcome, "outcomeUnknown", JSON.stringify(result));
    assert.match(result.reason, /fixture post-checkout failure/);
    assert.equal(gitIn(lease.path, "rev-parse", "HEAD"), target);
    assert.equal(readFileSync(join(lease.path, "next.txt"), "utf8"), "new default\n");
    assert.equal(existsSync(lock), false);
    assert.equal(readFileSync(file, "utf8"), "only copy\n");
    const slot = onlySlot(m);
    assert.equal(slot.state, "quarantined");
    assert.equal(slot.activeLeaseId, lease.leaseId);
    assert.equal(gitIn(lease.path, "diff", "--cached", "--name-only", "HEAD"), "");
    assert.equal(gitIn(lease.path, "show", ":next.txt"), "new default");
  });
}

test("task retention excludes other index writers until the checkout index is published", async () => {
  let checkLock: (() => void) | undefined;
  const git = new NativeWorktreeGit(async (command, args, options) => {
    if (args[2] === "checkout") checkLock?.();
    const result = await run(command, args, options);
    if (args[2] === "checkout") checkLock?.();
    return result;
  });
  const { m, lease, relative, file, lock, target, retainedUnder } = await savedCheckout(git);
  let blocked = 0;
  checkLock = () => {
    assert.throws(() => gitIn(lease.path, "add", "--", relative), /index\.lock/);
    blocked++;
  };
  assert.deepEqual(await m.release(lease, { retainedUnder }), { outcome: "released" });
  assert.equal(blocked, 2);
  assert.equal(existsSync(lock), false);
  assert.equal(gitIn(lease.path, "rev-parse", "HEAD"), target);
  assert.equal(gitIn(lease.path, "diff", "--cached", "--name-only", target), "");
  assert.equal(readFileSync(file, "utf8"), "only copy\n");
  assert.equal(onlySlot(m).state, "available");
});

test("task retention holds archive planning when the target would overwrite a saved untracked file", async () => {
  const fixture = repository("lease-owned-retention-target-conflict-");
  const m = manager({ preservePaths: ["saved-tool"] });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "finished-task:0")).lease;
  const saved = join(lease.path, "saved-tool");
  writeFileSync(saved, "local install\n");

  const compatible = await collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, lease));
  assert.equal(compatible.kind, "files");
  assert.deepEqual(compatible.retainedUnder?.omittedPaths, ["saved-tool"]);

  const incoming = advance(fixture, { "saved-tool": "tracked replacement\n" });
  const target = await m.retentionReturnTarget(fixture.clone, lease);
  assert.equal(target?.sha, incoming);
  const conflict = await collectNativeLocalWork(lease.path, async () => target);
  assert.deepEqual(conflict, { kind: "held", reason: "the pool could not verify the slot's retention plan" });
  assert.equal(readFileSync(saved, "utf8"), "local install\n");
  assert.equal(gitIn(lease.path, "rev-parse", "HEAD"), fixture.sha);
  assert.equal(onlySlot(m).activeLeaseId, lease.leaseId);
});

for (const boundary of ["archive planning", "checkout"]) {
  test(`task retention refuses ${boundary} when the target would overwrite an omitted env copy`, async () => {
    const fixture = repositoryWithEnv("lease-owned-retention-env-target-conflict-");
    const ignores = readFileSync(join(fixture.origin, ".gitignore"), "utf8").replace("deps/\n", "");
    const base = advance(fixture, { ".gitignore": ignores });
    gitIn(fixture.clone, "checkout", "--detach", base);
    const relative = "deps/.env.example";
    mkdirSync(join(fixture.clone, "deps"));
    writeFileSync(join(fixture.clone, relative), "FROM=fixture\n");
    const m = manager();
    const lease = leased(await acquire(m, fixture.clone, base, "task", "finished-task:0")).lease;
    const copy = join(lease.path, relative);
    const unignored = ignores.replace(".env.*\n", "");
    writeFileSync(join(lease.path, ".gitignore"), unignored);
    assert.match(gitIn(lease.path, "status", "--porcelain", "--untracked-files=all"), /\?\? deps\/\.env\.example/);
    const compatible = await collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, lease));
    assert.equal(compatible.kind, "files");
    assert.deepEqual(compatible.files.map(file => file.path), [".gitignore"]);
    assert.ok(compatible.retainedUnder);
    assert.deepEqual(compatible.retainedUnder.envCopies, [relative]);
    assert.deepEqual(compatible.retainedUnder.omittedEnvCopies, [relative]);

    mkdirSync(join(fixture.origin, "deps"));
    const incoming = advance(fixture, { ".gitignore": unignored, [relative]: "FROM=tracked\n" });
    const target = await m.retentionReturnTarget(fixture.clone, lease);
    assert.ok(target);
    assert.equal(target.sha, incoming);
    if (boundary === "archive planning") {
      const conflict = await collectNativeLocalWork(lease.path, async () => target);
      assert.deepEqual(conflict, { kind: "held", reason: "the pool could not verify the slot's retention plan" });
    } else {
      // Supply the conflicting plan directly so checkout must enforce the guard independently.
      const result = await m.release(lease, { retainedUnder: { ...compatible.retainedUnder, sha: target.sha } });
      assert.equal(result.outcome, "refused", JSON.stringify(result));
      assert.match(result.reason, /Reset would replace a recorded env copy/);
    }
    assert.equal(gitIn(lease.path, "rev-parse", "HEAD"), base);
    assert.equal(readFileSync(copy, "utf8"), "FROM=fixture\n");
    const slot = onlySlot(m);
    assert.equal(slot.state, "leased");
    assert.equal(slot.activeLeaseId, lease.leaseId);
  });
}

async function mixedEnvRetention(incomingExample: "tracked" | "unignored") {
  const fixture = repositoryWithEnv("lease-owned-retention-mixed-env-");
  const ignores = readFileSync(join(fixture.origin, ".gitignore"), "utf8").replace("deps/\n", "");
  const base = advance(fixture, { ".gitignore": ignores });
  gitIn(fixture.clone, "checkout", "--detach", base);
  mkdirSync(join(fixture.clone, "deps"));
  writeFileSync(join(fixture.clone, ".env.local"), "LOCAL=fixture\n");
  writeFileSync(join(fixture.clone, "deps/.env.example"), "EXAMPLE=fixture\n");
  const m = manager();
  const lease = leased(await acquire(m, fixture.clone, base, "task", "finished-task:0")).lease;
  const local = join(lease.path, ".env.local");
  const example = join(lease.path, "deps/.env.example");
  assert.equal(readFileSync(local, "utf8"), "LOCAL=fixture\n");
  assert.equal(readFileSync(example, "utf8"), "EXAMPLE=fixture\n");
  const mixed = ignores.replace(".env.*\n", "deps/.env.*\n");
  writeFileSync(join(lease.path, ".gitignore"), mixed);
  assert.equal(gitIn(lease.path, "status", "--porcelain", "--untracked-files=all"), "M .gitignore\n?? .env.local");

  mkdirSync(join(fixture.origin, "deps"));
  const target = advance(fixture, {
    ".gitignore": ignores.replace(".env.*\n", ""),
    ...(incomingExample === "tracked" && { "deps/.env.example": "EXAMPLE=tracked\n" }),
  });
  const archive = await collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, lease));
  assert.equal(archive.kind, "files");
  assert.deepEqual(archive.files.map(file => file.path), [".gitignore"]);
  assert.ok(archive.retainedUnder);
  assert.deepEqual(archive.retainedUnder.envCopies, [".env.local", "deps/.env.example"]);
  assert.deepEqual(archive.retainedUnder.omittedEnvCopies, [".env.local"]);
  return { m, lease, target, local, example, retainedUnder: archive.retainedUnder };
}

test("task retention permits a tracked replacement for the ignored copy in a mixed env record", async () => {
  const { m, lease, target, local, example, retainedUnder } = await mixedEnvRetention("tracked");
  const result = await m.release(lease, { retainedUnder });
  assert.deepEqual(result, { outcome: "released" });
  assert.equal(gitIn(lease.path, "rev-parse", "HEAD"), target);
  assert.equal(existsSync(local), false);
  assert.equal(readFileSync(example, "utf8"), "EXAMPLE=tracked\n");
  assert.equal(onlySlot(m).state, "available");
});

test("task retention protects both copies through Git clean and checks the full mixed env record", async () => {
  const { m, lease, target, local, example, retainedUnder } = await mixedEnvRetention("unignored");
  const result = await m.release(lease, {
    retainedUnder,
    beforeLeaseCleanup: async () => {
      // Only the previously ignored copy loses its ownership record.
      db.prepare("UPDATE worktree_slots SET lease_env_copies = ? WHERE id = ?").run(JSON.stringify([".env.local"]), lease.slotId);
      return null;
    },
  });
  assert.equal(result.outcome, "refused", JSON.stringify(result));
  assert.match(result.reason, /env copy record changed after local work was archived/);
  assert.equal(gitIn(lease.path, "rev-parse", "HEAD"), target);
  assert.equal(readFileSync(local, "utf8"), "LOCAL=fixture\n");
  assert.equal(readFileSync(example, "utf8"), "EXAMPLE=fixture\n");
  const slot = onlySlot(m);
  assert.deepEqual(slot.leaseEnvCopies, [".env.local"]);
  assert.equal(slot.state, "returning");
  assert.equal(slot.activeLeaseId, lease.leaseId);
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

test("task retention keeps the plan when an untracked recorded env copy is the only change", async () => {
  const fixture = repositoryWithEnv("lease-owned-retention-only-env-");
  writeFileSync(join(fixture.clone, ".env.local"), "FROM=fixture\n");
  // No preservation rule protects this copy from Git clean.
  const m = manager();
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "finished-task:0")).lease;
  assert.deepEqual(onlySlot(m).leaseEnvCopies, [".env.local"]);
  const ignores = readFileSync(join(fixture.origin, ".gitignore"), "utf8").replace(".env.*\n", "");
  const target = advance(fixture, { ".gitignore": ignores });
  gitIn(lease.path, "checkout", "--detach", target);
  assert.equal(gitIn(lease.path, "status", "--porcelain=v1", "--untracked-files=all"), "?? .env.local");

  const archive = await collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, lease));
  assert.equal(archive.kind, "files");
  assert.deepEqual(archive.files, []);
  assert.deepEqual(archive.retainedUnder, {
    sha: target, leaseOwned: true, envCopies: [".env.local"], omittedPaths: [], omittedEnvCopies: [".env.local"],
  });
  const copy = join(lease.path, ".env.local");
  assert.equal(readFileSync(copy, "utf8"), "FROM=fixture\n");
  let reachedCleanup = false;
  const result = await m.release(lease, {
    retainedUnder: archive.retainedUnder,
    beforeLeaseCleanup: async () => {
      if (!reachedCleanup) assert.equal(readFileSync(copy, "utf8"), "FROM=fixture\n");
      reachedCleanup = true;
      return null;
    },
  });
  assert.ok(reachedCleanup);
  assert.equal(result.outcome, "released", JSON.stringify(result));
  assert.equal(existsSync(copy), false);
  assert.equal(onlySlot(m).state, "available");
});

for (const timing of ["after collection", "during the last access check", "after collection with opt-out"]) {
  test(`task retention refuses checkout when an omitted env copy is staged ${timing}`, async (t) => {
    const setLeaseOwned = overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, true);
    const fixture = repositoryWithEnv("lease-owned-retention-stage-after-archive-");
    writeFileSync(join(fixture.clone, ".env.local"), "FROM=fixture\n");
    const m = manager();
    const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "finished-task:0")).lease;
    const copy = join(lease.path, ".env.local");
    const ignore = join(lease.path, ".gitignore");
    writeFileSync(ignore, readFileSync(ignore, "utf8").replace(".env.*\n", ""));
    const target = advance(fixture, { "next.txt": "new default\n" });
    if (timing === "after collection with opt-out") setLeaseOwned(false);
    const archive = await collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, lease));
    assert.equal(archive.kind, "files");
    assert.deepEqual(archive.files.map(file => file.path), [".gitignore"]);
    assert.equal(archive.retainedUnder?.sha, target);
    assert.deepEqual(archive.retainedUnder?.omittedEnvCopies, [".env.local"]);

    const indexEntry = () => gitIn(lease.path, "ls-files", "--stage", "--", ".env.local");
    let staged = "";
    const stage = () => {
      gitIn(lease.path, "add", "--force", "--", ".env.local");
      staged = indexEntry();
    };
    const late = timing === "during the last access check";
    if (!late) stage();
    const result = await m.release(lease, {
      retainedUnder: archive.retainedUnder,
      beforeReset: late ? async () => {
        if (!staged && onlySlot(m).state === "returning") stage();
        return null;
      } : undefined,
    });
    assert.match(staged, /^100644 [0-9a-f]+ 0\t\.env\.local$/);
    const slot = onlySlot(m);
    assert.deepEqual({
      outcome: result.outcome, head: gitIn(lease.path, "rev-parse", "HEAD"), index: indexEntry(),
      copy: existsSync(copy) ? readFileSync(copy, "utf8") : null, state: slot.state, lease: slot.activeLeaseId,
    }, {
      outcome: "refused", head: fixture.sha, index: staged, copy: "FROM=fixture\n", state: "leased", lease: lease.leaseId,
    });
    assert.equal(result.outcome, "refused");
    assert.match(result.reason, /omitted from the archive is now tracked or staged/);
  });
}

async function batchedOmissions(onSecondProbe?: (path: string, firstBatch: string[]) => void) {
  const fixture = repository("lease-owned-retention-index-size-");
  mkdirSync(join(fixture.origin, "saved"));
  const base = advance(fixture, { "saved/tool0": "tracked\n" });
  const probes: string[][] = [];
  const git = new NativeWorktreeGit(async (command, args, options) => {
    if (args[2] === "ls-files" && args.includes("--cached")) {
      probes.push(args.slice(args.indexOf("--") + 1));
      if (probes.length === 2) onSecondProbe?.(args[1]!, probes[0]!);
      // One staged omission fits, but listing the whole index would overflow.
      return run(command, args, { ...options, maxBuffer: 20 });
    }
    return run(command, args, options);
  });
  const m = manager({ preservePaths: ["saved"] }, { git });
  const lease = leased(await acquire(m, fixture.clone, base, "task", "finished-task:0")).lease;
  for (let i = 0; i < 65; i++) writeFileSync(join(lease.path, "saved", `tool[${i}]`), "keep\n");
  const target = advance(fixture, { "next.txt": "new default\n" });
  const archive = await collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, lease));
  assert.equal(archive.kind, "files");
  const { retainedUnder } = archive;
  assert.ok(retainedUnder);
  assert.equal(retainedUnder.sha, target);
  assert.equal(retainedUnder.omittedPaths.length, 65);
  return { m, lease, retainedUnder, probes, base };
}

test("task retention checks literal omissions in batches even when the full index exceeds the buffer", async () => {
  const { m, lease, retainedUnder, probes } = await batchedOmissions();
  assert.ok(retainedUnder.omittedPaths.includes("saved/tool[0]"));
  assert.equal(gitIn(lease.path, "ls-files", "--", "saved/tool[0]"), "saved/tool0");
  assert.deepEqual(await m.release(lease, { retainedUnder }), { outcome: "released" });
  assert.ok(probes.length > 1);
  assert.equal(readFileSync(join(lease.path, "saved/tool[0]"), "utf8"), "keep\n");
  assert.equal(readFileSync(join(lease.path, "saved/tool[64]"), "utf8"), "keep\n");
});

test("task retention refuses checkout when a first-batch omission is staged during a later probe", async () => {
  let relative = "";
  let staged = "";
  const indexEntry = (path: string) => gitIn(path, "--literal-pathspecs", "ls-files", "--stage", "--", relative);
  const { m, lease, retainedUnder, probes, base } = await batchedOmissions((path, firstBatch) => {
    relative = firstBatch[0]!;
    gitIn(path, "--literal-pathspecs", "add", "--", relative);
    staged = indexEntry(path);
  });
  const result = await m.release(lease, { retainedUnder });
  assert.ok(retainedUnder.omittedPaths.includes(relative));
  assert.ok(staged.endsWith(` 0\t${relative}`));
  assert.ok(probes.slice(1).every(batch => !batch.includes(relative)));
  const slot = onlySlot(m);
  const file = join(lease.path, relative);
  assert.deepEqual({
    outcome: result.outcome, head: gitIn(lease.path, "rev-parse", "HEAD"), index: indexEntry(lease.path),
    bytes: existsSync(file) ? readFileSync(file, "utf8") : null, state: slot.state, lease: slot.activeLeaseId,
  }, {
    outcome: "refused", head: base, index: staged, bytes: "keep\n", state: "leased", lease: lease.leaseId,
  });
  assert.equal(result.outcome, "refused");
  assert.match(result.reason, /index changed/i);
});

test("task retention refuses checkout when a literal omission is staged in a later index batch", async () => {
  const { m, lease, retainedUnder, probes, base } = await batchedOmissions();
  const relative = retainedUnder.omittedPaths.at(-1)!;
  const indexEntry = () => gitIn(lease.path, "--literal-pathspecs", "ls-files", "--stage", "--", relative);
  let staged = "";
  const result = await m.release(lease, {
    retainedUnder,
    beforeReset: async () => {
      if (!staged && onlySlot(m).state === "returning") {
        gitIn(lease.path, "--literal-pathspecs", "add", "--", relative);
        staged = indexEntry();
      }
      return null;
    },
  });
  assert.ok(probes.findIndex(batch => batch.includes(relative)) > 0);
  assert.ok(staged.endsWith(` 0\t${relative}`));
  assert.equal(result.outcome, "refused");
  assert.match(result.reason, /omitted from the archive is now tracked or staged/);
  assert.equal(gitIn(lease.path, "rev-parse", "HEAD"), base);
  assert.equal(indexEntry(), staged);
  assert.equal(readFileSync(join(lease.path, relative), "utf8"), "keep\n");
  const slot = onlySlot(m);
  assert.equal(slot.state, "leased");
  assert.equal(slot.activeLeaseId, lease.leaseId);
});

for (const failure of ["error", "overflow"]) test(`task retention refuses checkout on omitted env index ${failure}`, async () => {
  const fixture = repositoryWithEnv("lease-owned-retention-index-failure-");
  writeFileSync(join(fixture.clone, ".env.local"), "FROM=fixture\n");
  const git = new NativeWorktreeGit(async (command, args, options) => {
    const result = await run(command, args, options);
    if (args[2] === "ls-files" && args.includes("--cached")) {
      return failure === "overflow"
        ? { ...result, overflowed: true, stdout: ".env.local\0" }
        : { ...result, code: 1, stdout: "", stderr: "fixture index failure" };
    }
    return result;
  });
  const m = manager({}, { git });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "finished-task:0")).lease;
  const ignore = join(lease.path, ".gitignore");
  writeFileSync(ignore, readFileSync(ignore, "utf8").replace(".env.*\n", ""));
  advance(fixture, { "next.txt": "new default\n" });
  const archive = await collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, lease));
  assert.equal(archive.kind, "files");
  assert.deepEqual(archive.retainedUnder?.omittedEnvCopies, [".env.local"]);
  const result = await m.release(lease, { retainedUnder: archive.retainedUnder });
  assert.equal(result.outcome, "refused", JSON.stringify(result));
  assert.match(result.reason, /could not verify the index/);
  assert.equal(gitIn(lease.path, "rev-parse", "HEAD"), fixture.sha);
  assert.equal(readFileSync(join(lease.path, ".env.local"), "utf8"), "FROM=fixture\n");
  assert.equal(onlySlot(m).state, "leased");
  assert.equal(onlySlot(m).activeLeaseId, lease.leaseId);
});

test("task retention holds the archive when a staged recorded env copy is the only change", async () => {
  const fixture = repositoryWithEnv("lease-owned-retention-staged-env-");
  writeFileSync(join(fixture.clone, ".env.local"), "FROM=fixture\n");
  const m = manager();
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "finished-task:0")).lease;
  assert.deepEqual(onlySlot(m).leaseEnvCopies, [".env.local"]);
  gitIn(lease.path, "add", "--force", "--", ".env.local");
  assert.equal(gitIn(lease.path, "status", "--porcelain=v1", "--untracked-files=all"), "A  .env.local");

  const archive = await collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, lease));
  assert.deepEqual(archive, { kind: "held", reason: "a recorded env copy has tracked or staged changes that need review" });
});

test("task retention excludes an unignored env copy only with the active lease's record", async (t) => {
  on(t);
  const fixture = repositoryWithEnv("lease-owned-retention-env-copy-");
  writeFileSync(join(fixture.clone, ".env.local"), "FROM=fixture\n");
  const m = manager();
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "finished-task:0")).lease;
  const copy = join(lease.path, ".env.local");
  assert.deepEqual(onlySlot(m).leaseEnvCopies, [".env.local"]);
  const ignore = join(lease.path, ".gitignore");
  writeFileSync(ignore, readFileSync(ignore, "utf8").replace(".env.*\n", ""));
  writeFileSync(join(lease.path, ".env.task-notes"), "ordinary work at a different path\n");
  assert.match(gitIn(lease.path, "status", "--porcelain"), /\?\? \.env\.local/);

  const collect = () => collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, lease));
  const archive = await collect();
  assert.equal(archive.kind, "files", JSON.stringify(archive));
  assert.deepEqual(archive.files.map(file => file.path), [".env.task-notes", ".gitignore"]);
  assert.deepEqual(archive.retainedUnder, { sha: fixture.sha, leaseOwned: true, envCopies: [".env.local"], omittedPaths: [], omittedEnvCopies: [".env.local"] });
  assert.equal(readFileSync(copy, "utf8"), "FROM=fixture\n", "the archive plan only observes the copy");

  const mismatched = await collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, { ...lease, leaseId: "stale" }));
  assert.equal(mismatched.kind, "held");

  gitIn(lease.path, "add", ".env.local");
  assert.deepEqual(await collect(), { kind: "held", reason: "a recorded env copy has tracked or staged changes that need review" });
  gitIn(lease.path, "restore", "--staged", ".env.local");

  const lstat = fsPromises.lstat;
  const fault = t.mock.method(fsPromises, "lstat", async (...args: Parameters<typeof lstat>) => {
    if (args[0] === copy) throw new Error("fixture denied access to the copy");
    return lstat(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await collect(), { kind: "held", reason: "the pool could not verify the lease's untracked env copies" });
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }

  const writeCopies = db.prepare("UPDATE worktree_slots SET lease_env_copies = ? WHERE id = ?");
  writeCopies.run(null, lease.slotId);
  assert.deepEqual(await collect(), { kind: "held", reason: "the older lease holds untracked env files with unknown ownership" });
  writeCopies.run("[]", lease.slotId);
  const changed = await m.release(lease, { retainedUnder: archive.retainedUnder });
  assert.equal(changed.outcome, "refused", JSON.stringify(changed));
  assert.match(changed.reason, /env copy record changed after local work was archived/);
  assert.equal(readFileSync(copy, "utf8"), "FROM=fixture\n");

  writeCopies.run(JSON.stringify([".env.local"]), lease.slotId);
  assert.equal((await m.release(lease, { retainedUnder: archive.retainedUnder, beforeLeaseCleanup: async () => null })).outcome, "released");
  assert.equal(existsSync(copy), false);
  assert.equal(onlySlot(m).state, "available");
});

test("task retention removes a recorded env copy and releases the slot after opt-out", async (t) => {
  const setLeaseOwned = overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, true);
  const fixture = repositoryWithEnv("lease-owned-retention-env-opt-out-");
  writeFileSync(join(fixture.clone, ".env.local"), "FROM=fixture\n");
  const m = manager({ preservePaths: [".env.local"] });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "finished-task:0")).lease;
  const copy = join(lease.path, ".env.local");
  const ignore = join(lease.path, ".gitignore");
  writeFileSync(ignore, readFileSync(ignore, "utf8").replace(".env.*\n", ""));
  writeFileSync(join(lease.path, ".env.task-notes"), "ordinary task work\n");
  assert.match(gitIn(lease.path, "status", "--porcelain"), /\?\? \.env\.local/);

  setLeaseOwned(false);
  const archive = await collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, lease));
  assert.equal(archive.kind, "files", JSON.stringify(archive));
  assert.deepEqual(archive.files.map(file => file.path), [".env.task-notes", ".gitignore"]);
  assert.ok(archive.retainedUnder);
  assert.deepEqual(archive.retainedUnder.envCopies, [".env.local"]);
  assert.equal(archive.retainedUnder.leaseOwned, undefined);
  assert.equal(readFileSync(copy, "utf8"), "FROM=fixture\n");

  const result = await m.release(lease, { retainedUnder: archive.retainedUnder });
  assert.equal(result.outcome, "released", JSON.stringify(result));
  assert.equal(existsSync(copy), false);
  assert.equal(onlySlot(m).state, "available");
});

for (const phase of ["fresh", "resumed"]) {
  test(`task retention refuses ${phase} opt-out cleanup when the last access check clears env ownership`, async (t) => {
    const setLeaseOwned = overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, true);
    const fixture = repositoryWithEnv("lease-owned-retention-opt-out-drift-");
    writeFileSync(join(fixture.clone, ".env.local"), "FROM=fixture\n");
    const m = manager();
    const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "finished-task:0")).lease;
    const copy = join(lease.path, ".env.local");
    const ignore = join(lease.path, ".gitignore");
    const ignores = readFileSync(ignore, "utf8").replace(".env.*\n", "");
    if (phase === "resumed") {
      const target = advance(fixture, { ".gitignore": ignores });
      assert.ok(m.store.markReturning(lease.slotId, lease.slotVersion, target, Date.now()));
      gitIn(lease.path, "checkout", "--detach", target);
    } else {
      writeFileSync(ignore, ignores);
    }
    setLeaseOwned(false);
    const active = { ...lease, slotVersion: onlySlot(m).version };
    assert.match(gitIn(lease.path, "status", "--porcelain"), /\?\? \.env\.local/);
    const archive = await collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, active));
    assert.equal(archive.kind, "files");
    assert.deepEqual(archive.files.map(file => file.path), phase === "resumed" ? [] : [".gitignore"]);
    assert.deepEqual(archive.retainedUnder?.envCopies, [".env.local"]);
    assert.equal(archive.retainedUnder?.leaseOwned, undefined);

    let checks = 0;
    const result = await m.release(active, {
      retainedUnder: archive.retainedUnder,
      beforeReset: async () => {
        // The initial check succeeds. The next one runs under the cleanup lock before removal.
        if (++checks === 2) {
          assert.equal(readFileSync(copy, "utf8"), "FROM=fixture\n");
          db.prepare("UPDATE worktree_slots SET lease_env_copies = '[]' WHERE id = ?").run(lease.slotId);
        }
        return null;
      },
    });
    const slot = onlySlot(m);
    assert.deepEqual({
      result, copy: existsSync(copy) ? readFileSync(copy, "utf8") : null, state: slot.state, lease: slot.activeLeaseId,
    }, {
      result: { outcome: "refused", reason: "pool return target, dependency policy, or env copy record changed after local work was archived" },
      copy: "FROM=fixture\n", state: phase === "resumed" ? "returning" : "leased", lease: lease.leaseId,
    });
    assert.equal(checks, 2);
    assert.deepEqual(slot.leaseEnvCopies, []);
  });
}

test("task retention stops opt-out cleanup when ownership changes between env copies", async (t) => {
  const setLeaseOwned = overrideFeatureFlag(t, LEASE_OWNED_SLOT_STATE_FLAG_ID, true);
  const fixture = repositoryWithEnv("lease-owned-retention-opt-out-between-copies-");
  writeFileSync(join(fixture.clone, ".env.first"), "FIRST=fixture\n");
  writeFileSync(join(fixture.clone, ".env.second"), "SECOND=fixture\n");
  const m = manager();
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "finished-task:0")).lease;
  const ignore = join(lease.path, ".gitignore");
  writeFileSync(ignore, readFileSync(ignore, "utf8").replace(".env.*\n", ""));
  setLeaseOwned(false);
  const archive = await collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, lease));
  assert.equal(archive.kind, "files");
  assert.deepEqual(archive.files.map(file => file.path), [".gitignore"]);
  assert.deepEqual(archive.retainedUnder?.envCopies, [".env.first", ".env.second"]);

  const first = join(lease.path, ".env.first");
  const unlink = fsPromises.unlink;
  const change = t.mock.method(fsPromises, "unlink", async (path: Parameters<typeof unlink>[0]) => {
    await unlink(path);
    if (path === first) db.prepare("UPDATE worktree_slots SET lease_env_copies = '[]' WHERE id = ?").run(lease.slotId);
  });
  syncBuiltinESMExports();
  try {
    const result = await m.release(lease, { retainedUnder: archive.retainedUnder });
    assert.equal(result.outcome, "refused", JSON.stringify(result));
    assert.match(result.reason, /env copy record changed after local work was archived/);
  } finally {
    change.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(existsSync(first), false);
  assert.equal(readFileSync(join(lease.path, ".env.second"), "utf8"), "SECOND=fixture\n");
  assert.equal(onlySlot(m).state, "leased");
  assert.equal(onlySlot(m).activeLeaseId, lease.leaseId);
});

test("task retention removes a recorded copy when the return target stops ignoring its saved path", async () => {
  const fixture = repositoryWithEnv("lease-owned-retention-env-saved-");
  writeFileSync(join(fixture.clone, ".env.local"), "FROM=fixture\n");
  const m = manager({ preservePaths: [".env.local", "tools"] });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "finished-task:0")).lease;
  const ignores = readFileSync(join(fixture.origin, ".gitignore"), "utf8").replace(".env.*\n", "");
  advance(fixture, { ".gitignore": ignores });
  mkdirSync(join(lease.path, "tools"));
  writeFileSync(join(lease.path, "tools/cache"), "saved");
  const work = await collectNativeLocalWork(lease.path, () => m.retentionReturnTarget(fixture.clone, lease));
  assert.equal(work.kind, "files");
  assert.deepEqual(work.files, []);
  assert.deepEqual(work.retainedUnder?.omittedPaths, ["tools/cache"]);
  assert.deepEqual(work.retainedUnder?.omittedEnvCopies, []);
  const result = await m.release(lease, { retainedUnder: work.retainedUnder, beforeLeaseCleanup: async () => null });
  assert.equal(result.outcome, "released", JSON.stringify(result));
  assert.equal(existsSync(join(lease.path, ".env.local")), false);
  assert.equal(readFileSync(join(lease.path, "tools/cache"), "utf8"), "saved");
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

test("a lease with a copy record keeps its dependency env example", async () => {
  const fixture = repository("lease-owned-env-example-upgrade-");
  const m = manager({ preservePaths: ["node_modules"] });
  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "check", "first-check")).lease;
  assert.deepEqual(onlySlot(m).leaseEnvCopies, []);
  const example = join(lease.path, "node_modules/pkg/.env.example");
  mkdirSync(join(lease.path, "node_modules/pkg"), { recursive: true });
  writeFileSync(example, "PLACEHOLDER=example\n");

  assert.equal((await m.release(lease, { ownerAuthorized: true })).outcome, "released");
  assert.equal(onlySlot(m).state, "available");
  const next = leased(await acquire(m, fixture.clone, fixture.sha, "check", "next-check")).lease;
  assert.equal(next.slotId, lease.slotId);
  assert.equal(readFileSync(example, "utf8"), "PLACEHOLDER=example\n");
});

test("an older preview lease holds a copied env example after its source disappears", async () => {
  const fixture = repositoryWithEnv("lease-owned-example-source-removed-");
  const m = manager({ preservePaths: ["deps"] });
  const seed = leased(await acquire(m, fixture.clone, fixture.sha, "manual", "seed-slot")).lease;
  assert.equal((await m.release(seed)).outcome, "released");
  mkdirSync(join(seed.path, "deps"), { recursive: true });
  const neighbor = join(seed.path, "deps/cache.txt");
  writeFileSync(neighbor, "preserved dependency\n");
  const ignore = join(fixture.clone, ".gitignore");
  writeFileSync(ignore, readFileSync(ignore, "utf8").replace("deps/\n", ""));
  mkdirSync(join(fixture.clone, "deps"));
  const source = join(fixture.clone, "deps/.env.example");
  writeFileSync(source, "FROM=fixture\n");

  const lease = leased(await acquire(m, fixture.clone, fixture.sha, "task", "legacy-task:0")).lease;
  assert.equal(lease.slotId, seed.slotId);
  assert.deepEqual(onlySlot(m).leaseEnvCopies, ["deps/.env.example"]);
  db.prepare("UPDATE worktree_slots SET lease_env_copies = NULL WHERE id = ?").run(lease.slotId);
  unlinkSync(source);

  const result = await m.release(lease, { ownerAuthorized: true });
  assert.deepEqual(result, { outcome: "refused",
    reason: "This older lease has untracked env files with unknown ownership. Inspect and preserve them outside the slot before retrying return." });
  assert.equal(onlySlot(m).quarantineCategory, "env-ownership");
  assert.equal(onlySlot(m).activeLeaseId, lease.leaseId);
  assert.equal(readFileSync(join(lease.path, "deps/.env.example"), "utf8"), "FROM=fixture\n");
  assert.equal(readFileSync(neighbor, "utf8"), "preserved dependency\n");
  const next = leased(await acquire(m, fixture.clone, fixture.sha, "check", "next-check")).lease;
  assert.notEqual(next.slotId, lease.slotId);
  assert.equal(existsSync(join(next.path, "deps/.env.example")), false);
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
