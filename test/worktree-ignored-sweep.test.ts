import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import test, { afterEach, beforeEach, type TestContext } from "node:test";
import { APP_CONFIG_ENTRIES } from "../src/shared/app-config-entries.ts";
import { deleteAppConfig, openDb } from "../src/server/db.ts";
import { applyFeatureFlagIntent, reloadFeatureFlags } from "../src/server/feature-flags/index.ts";
import { POOLED_SWEEP_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { WorktreePreservePathsSchema } from "../src/shared/protocol.ts";
import { run } from "../src/server/util/exec.ts";
import { CheckLeaseManager } from "../src/server/workflows/check-lease.ts";
import { getWorktreesConfig, resolveWorktreePolicy, setWorktreesConfig } from "../src/server/worktrees/config.ts";
import { createSweepBudget } from "../src/server/worktrees/ignored-sweep.ts";
import { collectNativeLocalWork } from "../src/server/worktrees/native-lease-return.ts";
import { NativeWorktreeGit } from "../src/server/worktrees/git.ts";
import { isolatedGit } from "../src/server/worktrees/orphaned-task-checkout.ts";
import { WorktreeManager, type WorktreeManagerDeps } from "../src/server/worktrees/manager.ts";
import { WorktreeOperationsService } from "../src/server/worktrees/operations.ts";
import type { WorktreeOccupant } from "../src/server/worktrees/occupancy.ts";
import { deferred } from "./helpers/deferred.ts";
import { overrideFeatureFlag } from "./helpers/feature-flag-override.ts";
import { gitIn, mkOriginAndClone } from "./helpers/git-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// The sweep and legacy paths these tests cover run on native slots only while
// `lease-owned-slot-state` is off. The flag is default-on, so that is an explicit off here;
// lease-owned slots are covered by worktree-lease-owned-slots.test.ts.
beforeEach(() => {
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id: "lease-owned-slot-state", enabled: false }).ok, true);
});

afterEach(() => {
  openDb().exec("DELETE FROM worktree_slots; DELETE FROM worktree_pools;");
});

function put(root: string, name: string, contents = name) {
  mkdirSync(dirname(join(root, name)), { recursive: true });
  writeFileSync(join(root, name), contents);
}

async function fixture(occupants: (path: string) => WorktreeOccupant[] = () => [],
  options: {
    maxSlots?: number;
    inventoryGit?: typeof isolatedGit;
    createBudget?: typeof createSweepBudget;
    inspectCheckInputs?: WorktreeManagerDeps["inspectCheckInputs"];
    resolvePolicy?: WorktreeManagerDeps["resolvePolicy"];
    ownerReferenced?: WorktreeManagerDeps["ownerReferenced"];
    git?: WorktreeManagerDeps["git"];
  } = {}) {
  const { origin, clone } = mkOriginAndClone("sweep-repo-");
  for (const marker of ["package.json", "Package.swift", "apps/ui/package.json"]) put(origin, marker);
  put(origin, ".gitignore", "node_modules/\n.build/\n.pipeline/\n.local/\ndist/\ntest-results/\ncache/\n");
  gitIn(origin, "add", ".");
  gitIn(origin, "commit", "-qm", "markers");
  gitIn(clone, "fetch", "origin");
  const sha = gitIn(clone, "rev-parse", "origin/main");
  const manager = new WorktreeManager(openDb(), {
    poolsDirectory: tempDir("sweep-pools-"),
    occupancy: async (paths) => new Map(paths.map((path) => [path, { status: "known", occupants: occupants(path) }])),
    sweepObservation: { git: options.inventoryGit, createBudget: options.createBudget },
    inspectCheckInputs: options.inspectCheckInputs,
    ...(options.git && { git: options.git }),
    ...(options.ownerReferenced && { ownerReferenced: options.ownerReferenced }),
    resolvePolicy: options.resolvePolicy ?? (() => ({ enabled: true, maxSlots: options.maxSlots ?? 1, setupArgv: null, preservePaths: ["cache/*/deps"] })),
  });
  const acquire = (kind: "check" | "task", baseSha = sha) => manager.acquire({ repositoryPath: clone, baseSha, owner: { kind, key: kind } });
  const first = await acquire("task");
  assert.equal(first.outcome, "acquired", JSON.stringify(first));
  return { origin, manager, acquire, lease: first.lease, path: first.lease.path };
}

function sweepEvents(t: TestContext) {
  const events: { reason: string; detail: string }[] = [];
  t.mock.method(console, "info", (line: string) => {
    if (!line.startsWith("[worktrees] ")) return;
    const event = JSON.parse(line.slice("[worktrees] ".length));
    if (event.event === "ignored_sweep") events.push(event);
  });
  return events;
}

test("links between sweep candidates still resolve after both reach the same evidence batch", async (t) => {
  const events = sweepEvents(t);
  const { path, lease, manager, acquire } = await fixture();
  put(path, ".local/output", "diagnostic bytes");
  put(path, "dist/log", "build output");
  symlinkSync("../.local/output", join(path, "dist/link"));
  symlinkSync(join(path, ".local/output"), join(path, "dist/absolute"));
  const inode = statSync(join(path, ".local/output")).ino;
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  assert.equal(manager.store.slot(lease.slotId)?.state, "available");
  const evidence = join(dirname(dirname(path)), ".ignored-evidence");
  const batches = readdirSync(evidence);
  assert.equal(batches.length, 1);
  const batch = join(evidence, batches[0]!);
  assert.equal(existsSync(join(path, "dist")), false);
  assert.equal(existsSync(join(path, ".local")), false);
  const manifest = JSON.parse(events[0]!.detail);
  assert.equal(manifest.absoluteLinkSource, path);
  const savedTarget = readlinkSync(join(batch, "dist/absolute"));
  assert.equal(savedTarget, join(path, ".local/output"));
  assert.equal(statSync(join(manifest.evidence, savedTarget.slice(manifest.absoluteLinkSource.length))).ino, inode);
  assert.equal(readlinkSync(join(batch, "dist/link")), "../.local/output");
  assert.equal(readFileSync(join(batch, "dist/link"), "utf8"), "diagnostic bytes");
  assert.equal(statSync(join(batch, "dist/link")).ino, inode);
  assert.equal(readFileSync(join(batch, "dist/log"), "utf8"), "build output");
  const check = await acquire("check");
  assert.equal(check.outcome, "acquired");
  assert.equal(check.lease.slotId, lease.slotId);
  assert.deepEqual(await manager.release(check.lease), { outcome: "released" });
});

test("by default, return and check acquire preserve dependencies and sweep ignored output by rename", async (t) => {
  // No choice stored for the sweep itself: its default-on stage decides. (The file's beforeEach
  // stores an explicit off for lease-owned slot state, which would otherwise take its place.)
  assert.equal(Object.hasOwn(reloadFeatureFlags().overrides, POOLED_SWEEP_FLAG_ID), false);
  const legacy = t.mock.fn(async () => ({ ok: true } as const));
  const { path, manager, lease, acquire } = await fixture(undefined, { inspectCheckInputs: legacy });
  const kept = ["node_modules/unpinned/src/main.go", ".build/checkouts/swift/source.go", "apps/ui/node_modules/dep/index.js", "cache/custom/deps/file"];
  const swept = [".pipeline/diag.go", ".local/other.go", "dist/bundle", "test-results/result", "cache/custom/report"];
  for (const name of [...kept, ...swept]) put(path, name);
  put(path, "node_modules/unpinned/package.json", '{"version":"999.0.0"}');
  gitIn(join(path, ".build/checkouts/swift"), "init", "-q");
  put(path, "untracked/package.json");
  put(path, "untracked/node_modules/dep/file");
  const inode = statSync(join(path, swept[0]!)).ino;
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  const evidence = join(dirname(dirname(path)), ".ignored-evidence");
  const batch = join(evidence, readdirSync(evidence)[0]!);
  assert.equal(statSync(join(batch, swept[0]!)).ino, inode);
  assert.equal(readFileSync(join(batch, "untracked/node_modules/dep/file"), "utf8"), "untracked/node_modules/dep/file");
  for (const name of swept) {
    assert.equal(existsSync(join(path, name)), false);
    assert.equal(readFileSync(join(batch, name), "utf8"), name);
  }
  put(path, ".local/late.go");
  const check = await acquire("check");
  assert.equal(check.outcome, "acquired", JSON.stringify(check));
  assert.equal(check.lease.path, path);
  assert.equal(legacy.mock.callCount(), 0, "sweep acquisition must bypass the legacy Go inspector");
  for (const name of kept) assert.equal(readFileSync(join(path, name), "utf8"), name);
  assert.equal(existsSync(join(path, ".local/late.go")), false);
  assert.equal(existsSync(join(path, "untracked/node_modules")), false);
  assert.deepEqual(await manager.release(check.lease), { outcome: "released" });
});

for (const failure of ["escaping symlink", "failed rename"] as const) {
  test(failure + " quarantines before reset", async (t) => {
    const events = sweepEvents(t);
    const { path, manager, lease } = await fixture();
    put(path, ".local/data");
    if (failure === "escaping symlink") symlinkSync(tempDir("outside-"), join(path, ".local/link"));
    else chmodSync(path, 0o555);
    try {
      const result = await manager.release(lease);
      assert.equal(result.outcome, "outcomeUnknown");
      assert.match(result.reason, failure === "escaping symlink" ? /escapes/ : /Could not preserve/);
      assert.equal(manager.store.slot(lease.slotId)?.state, "quarantined");
      assert.equal(existsSync(join(path, ".local/data")), true);
      if (failure === "failed rename") {
        assert.equal(events.length, 1);
        const root = join(dirname(dirname(path)), ".ignored-evidence");
        const [batch] = readdirSync(root);
        assert.deepEqual(JSON.parse(events[0]!.detail), { reportOnly: false, evidence: join(root, batch!),
          status: "incomplete", candidateCount: 1, count: 0, entries: [] });
      }
    } finally { chmodSync(path, 0o755); }
  });
}

test("report-only preserves newly ignored debris after return reset and defers the check until clean", async (t) => {
  t.after(() => { delete process.env.MISSION_WORKTREE_CLEANUP_PREVIEW; });
  const events = sweepEvents(t);
  process.env.MISSION_WORKTREE_CLEANUP_PREVIEW = "report-only";
  const { origin, path, manager, lease, acquire } = await fixture();
  put(path, "generated/diagnostic.go");
  put(origin, ".gitignore", readFileSync(join(origin, ".gitignore"), "utf8") + "generated/\n");
  gitIn(origin, "commit", "-qam", "ignore generated diagnostics");
  const target = gitIn(origin, "rev-parse", "HEAD");
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  assert.equal(gitIn(path, "rev-parse", "HEAD"), target);
  assert.equal(events.length, 1);
  const deferred = await acquire("check", target);
  assert.equal(deferred.outcome, "outcomeUnknown");
  assert.match(deferred.reason, /Report-only sweep found ignored residue. Slot not used/);
  assert.equal(events.length, 2);
  for (const event of events) {
    assert.deepEqual(JSON.parse(event.detail), { reportOnly: true, evidence: null, count: 1,
      entries: [{ path: "generated", bytes: Buffer.byteLength("generated/diagnostic.go") }] });
  }
  assert.equal(manager.store.slot(lease.slotId)?.state, "available");
  assert.equal(existsSync(join(path, "generated/diagnostic.go")), true);
  assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
  rmSync(join(path, "generated"), { recursive: true });
  const clean = await acquire("check", target);
  assert.equal(clean.outcome, "acquired");
  assert.equal(clean.lease.slotId, lease.slotId);
  assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
  assert.deepEqual(await manager.release(clean.lease), { outcome: "released" });
});

test("report-only holds a return before reset and logs the proposed sweep", async (t) => {
  t.after(() => { delete process.env.MISSION_WORKTREE_CLEANUP_PREVIEW; });
  process.env.MISSION_WORKTREE_CLEANUP_PREVIEW = "report-only";
  const events = sweepEvents(t);
  const { path, manager, lease } = await fixture(undefined, {
    resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv: null }),
  });
  put(path, ".local/diagnostic.txt");
  const result = await manager.release(lease);
  assert.equal(result.outcome, "refused");
  assert.match(result.reason, /Report-only sweep found ignored residue/);
  assert.equal(manager.store.slot(lease.slotId)?.state, "leased");
  assert.equal(readFileSync(join(path, ".local/diagnostic.txt"), "utf8"), ".local/diagnostic.txt");
  assert.equal(events.length, 1);
  assert.deepEqual(JSON.parse(events[0]!.detail), {
    reportOnly: true, evidence: null, count: 1, entries: [{ path: ".local", bytes: 21 }],
  });
});

test("a preservation path saved during inventory prevents a stale sweep move", async (t) => {
  t.after(() => { deleteAppConfig(APP_CONFIG_ENTRIES.worktrees); });
  let commonDirectory: string | undefined;
  const { path, manager, lease } = await fixture(undefined, {
    resolvePolicy: resolveWorktreePolicy,
    inventoryGit: async (args, cwd) => {
      const result = await isolatedGit(args, cwd);
      if (commonDirectory && args.includes("--ignored")) {
        setWorktreesConfig({ repositories: { [commonDirectory]: { preservePaths: [".local"] } } });
        commonDirectory = undefined;
      }
      return result;
    },
  });
  commonDirectory = manager.store.pool(lease.poolId)?.gitCommonDirectory;
  assert.ok(commonDirectory);
  put(path, ".local/compiler", "keep this tool");
  const refused = await manager.release(lease);
  assert.equal(refused.outcome, "refused");
  assert.match(refused.reason, /sweep policy changed/);
  assert.equal(manager.store.slot(lease.slotId)?.state, "leased");
  assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  assert.equal(readFileSync(join(path, ".local/compiler"), "utf8"), "keep this tool");
});

test("a preservation path saved after checkout prevents stale selective clean", async (t) => {
  t.after(() => { deleteAppConfig(APP_CONFIG_ENTRIES.worktrees); });
  let commonDirectory: string | undefined;
  const { origin, path, manager, lease } = await fixture(undefined, {
    resolvePolicy: resolveWorktreePolicy,
    ownerReferenced: async () => true,
    git: new NativeWorktreeGit(async (command, args, options) => {
      const result = await run(command, args, options);
      if (commonDirectory && args.includes("checkout") && args.includes("--detach")) {
        setWorktreesConfig({ repositories: { [commonDirectory]: { preservePaths: [".tools"] } } });
        commonDirectory = undefined;
      }
      return result;
    }),
  });
  commonDirectory = manager.store.pool(lease.poolId)?.gitCommonDirectory;
  assert.ok(commonDirectory);
  put(path, ".tools/compiler", "newly preserved");
  put(path, "ordinary-output.txt", "still needs cleanup");
  const refused = await manager.release(lease, { ownerAuthorized: true });
  assert.equal(refused.outcome, "refused");
  assert.match(refused.reason, /sweep policy changed/);
  const pending = manager.store.slot(lease.slotId);
  assert.equal(pending?.state, "returning");
  assert.equal(pending?.returnCleanupIgnored, "[]");
  assert.equal(readFileSync(join(path, ".tools/compiler"), "utf8"), "newly preserved");
  assert.equal(readFileSync(join(path, "ordinary-output.txt"), "utf8"), "still needs cleanup");
  await manager.reconcile();
  assert.equal(manager.store.slot(lease.slotId)?.state, "returning");
  const target = gitIn(path, "rev-parse", "HEAD");
  gitIn(origin, "commit", "--allow-empty", "-qm", "advance origin while cleanup is pending");
  const interrupted = manager.lookupLease({ leaseId: lease.leaseId, path, owner: lease.owner });
  assert.equal(interrupted.state, "active");
  const refusedRetry = await manager.release(interrupted.lease, {
    ownerAuthorized: true, beforeReset: async () => "retention authorization expired",
  });
  assert.deepEqual(refusedRetry, { outcome: "refused", reason: "retention authorization expired" });
  assert.equal(existsSync(join(path, "ordinary-output.txt")), true);
  put(path, "package.json", "new tracked change");
  assert.equal((await manager.release(interrupted.lease, { ownerAuthorized: true })).outcome, "refused");
  assert.equal(readFileSync(join(path, "package.json"), "utf8"), "new tracked change");
  gitIn(path, "restore", "package.json");
  assert.deepEqual(await manager.release(interrupted.lease, {
    ownerAuthorized: true,
    beforeReset: async () => existsSync(join(path, "ordinary-output.txt")) ? null : "archive fingerprint changed",
  }), { outcome: "released" });
  assert.equal(manager.store.slot(lease.slotId)?.returnCleanupIgnored, null);
  assert.equal(gitIn(path, "rev-parse", "HEAD"), target);
  assert.equal(readFileSync(join(path, ".tools/compiler"), "utf8"), "newly preserved");
  assert.equal(existsSync(join(path, "ordinary-output.txt")), false);
});

test("saving preservation paths waits for the active selective clean batch before invalidating the next batch", async (t) => {
  t.after(() => { deleteAppConfig(APP_CONFIG_ENTRIES.worktrees); });
  const firstBatch = deferred();
  const finishBatch = deferred();
  let batches = 0;
  const { path, manager, lease } = await fixture(undefined, {
    resolvePolicy: resolveWorktreePolicy,
    git: new NativeWorktreeGit(async (command, args, options) => {
      if (args[2] === "clean" && ++batches === 1) {
        firstBatch.resolve();
        await finishBatch.promise;
      }
      return run(command, args, options);
    }),
  });
  const operations = new WorktreeOperationsService(manager, {
    tasks: { get: () => null, reclaim: async () => ({ ok: true }) },
    checks: new CheckLeaseManager(openDb(), { manager }),
    checkRecovery: async () => "unknown",
    notifyChanged: () => {},
  });
  const pool = manager.store.pool(lease.poolId);
  assert.ok(pool);
  const firstFiles = Array.from({ length: 32 }, (_, i) => `ordinary-${String(i).padStart(2, "0")}`);
  for (const file of firstFiles) put(path, file);
  put(path, "z-tools/compiler", "newly protected");
  const returning = manager.release(lease, { ownerAuthorized: true });
  await Promise.race([firstBatch.promise, returning.then(result => assert.fail(JSON.stringify(result)))]);
  const saving = operations.setConfig({ repositories: { [pool.gitCommonDirectory]: { preservePaths: ["z-tools"] } } });
  try {
    await Promise.resolve();
    assert.equal(getWorktreesConfig().repositories[pool.gitCommonDirectory]?.preservePaths, undefined);
  } finally {
    finishBatch.resolve();
  }
  assert.deepEqual((await saving).repositories[pool.gitCommonDirectory]?.preservePaths, ["z-tools"]);
  const refused = await returning;
  assert.equal(refused.outcome, "refused");
  assert.match(refused.reason, /sweep policy changed/);
  assert.equal(batches, 1);
  for (const file of firstFiles) assert.equal(existsSync(join(path, file)), false, file);
  assert.equal(readFileSync(join(path, "z-tools/compiler"), "utf8"), "newly protected");
  const interrupted = manager.lookupLease({ leaseId: lease.leaseId, path, owner: lease.owner });
  assert.equal(interrupted.state, "active");
  assert.deepEqual(await manager.release(interrupted.lease, { ownerAuthorized: true }), { outcome: "released" });
});

test("saving preservation paths waits for selective checkout to exit", async (t) => {
  t.after(() => { deleteAppConfig(APP_CONFIG_ENTRIES.worktrees); });
  const entered = deferred();
  const exit = deferred();
  const { origin, path, manager, lease } = await fixture(undefined, {
    resolvePolicy: resolveWorktreePolicy,
    git: new NativeWorktreeGit(async (command, args, options) => {
      if (args[2] === "checkout") {
        entered.resolve();
        await exit.promise;
      }
      return run(command, args, options);
    }),
  });
  const operations = new WorktreeOperationsService(manager, {
    tasks: { get: () => null, reclaim: async () => ({ ok: true }) },
    checks: new CheckLeaseManager(openDb(), { manager }),
    checkRecovery: async () => "unknown",
    notifyChanged: () => {},
  });
  const pool = manager.store.pool(lease.poolId)!;
  put(path, ".tools/compiler", "keep the tool");
  gitIn(origin, "commit", "--allow-empty", "-qm", "advance origin");
  const returning = manager.release(lease);
  await Promise.race([entered.promise, returning.then(result => assert.fail(JSON.stringify(result)))]);
  const saving = operations.setConfig({ repositories: { [pool.gitCommonDirectory]: { preservePaths: [".tools"] } } });
  try {
    await Promise.resolve();
    assert.equal(getWorktreesConfig().repositories[pool.gitCommonDirectory]?.preservePaths, undefined);
  } finally {
    exit.resolve();
  }
  await saving;
  assert.equal(gitIn(path, "rev-parse", "HEAD"), gitIn(origin, "rev-parse", "HEAD"));
  const result = await returning;
  assert.equal(result.outcome, "refused");
  const retry = manager.lookupLease({ leaseId: lease.leaseId, path, owner: lease.owner });
  assert.equal(retry.state, "active");
  assert.deepEqual(await manager.release(retry.lease), { outcome: "released" });
  assert.equal(readFileSync(join(path, ".tools/compiler"), "utf8"), "keep the tool");
});

test("a stale policy before checkout restores the original lease for retry", async (t) => {
  let preservePaths: string[] = [];
  const { origin, path, lease, manager } = await fixture(undefined, {
    resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv: null, preservePaths }),
  });
  const original = manager.store.markReturning.bind(manager.store);
  t.mock.method(manager.store, "markReturning", (...args: Parameters<typeof original>) => {
    const pending = original(...args);
    preservePaths = [".tools"];
    return pending;
  });
  gitIn(origin, "commit", "--allow-empty", "-qm", "different return target");
  const held = await manager.release(lease);
  assert.equal(held.outcome, "refused");
  assert.match(held.reason, /sweep policy changed/);
  assert.equal(manager.store.slot(lease.slotId)?.state, "leased");
  assert.equal(gitIn(path, "rev-parse", "HEAD"), lease.baseSha);
  const retry = manager.lookupLease({ leaseId: lease.leaseId, path, owner: lease.owner });
  assert.equal(retry.state, "active");
  assert.deepEqual(await manager.release(retry.lease), { outcome: "released" });
  assert.equal(gitIn(path, "rev-parse", "HEAD"), gitIn(origin, "rev-parse", "HEAD"));
});

test("an exact returning lease finishes selective cleanup after the sweep is turned off", async (t) => {
  let batches = 0;
  let detaches = 0;
  const { origin, path, lease, manager } = await fixture(undefined, {
    git: new NativeWorktreeGit(async (command, args, options) => {
      const result = await run(command, args, options);
      if (args[2] === "checkout" && args.includes("--detach")) detaches++;
      if (args[2] === "clean" && ++batches === 1) {
        put(path, "dist/late-output", "leave this ignored file alone");
        overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, false);
      }
      return result;
    }),
  });
  const files = Array.from({ length: 33 }, (_, i) => `ordinary-${String(i).padStart(2, "0")}`);
  for (const file of files) put(path, file);
  put(path, "node_modules/pkg/index.js", "keep this install");
  mkdirSync(join(path, "node_modules/.bin"));
  symlinkSync("../pkg/index.js", join(path, "node_modules/.bin/index"));
  put(origin, ".gitignore", readFileSync(join(origin, ".gitignore"), "utf8").replace("node_modules/\n", ""));
  gitIn(origin, "commit", "-qam", "stop ignoring the installed dependency");
  const target = gitIn(origin, "rev-parse", "HEAD");

  const failed = await manager.release(lease, { ownerAuthorized: true });
  assert.equal(failed.outcome, "refused");
  assert.match(failed.reason, /sweep policy changed/);
  assert.equal(batches, 1);
  assert.equal(existsSync(join(path, files[32]!)), true);
  gitIn(origin, "commit", "--allow-empty", "-qm", "advance origin");
  const retry = manager.lookupLease({ leaseId: lease.leaseId, path, owner: lease.owner });
  assert.equal(retry.state, "active");
  assert.equal(await manager.retentionReturnTarget(path), null, "opt-out planning requires the exact returning lease");
  const archive = await collectNativeLocalWork(path, () => manager.retentionReturnTarget(path, retry.lease));
  assert.equal(archive.kind, "files");
  assert.equal(archive.files.length, 1, "only the remaining ordinary output needs an archive");
  assert.equal(archive.retainedUnder?.sha, target);
  assert.ok(archive.retainedUnder?.omittedPaths.includes("node_modules/.bin/index"));
  assert.deepEqual(await manager.release(retry.lease, { ownerAuthorized: true, retainedUnder: archive.retainedUnder }), { outcome: "released" });
  assert.equal(detaches, 1);
  assert.equal(batches, 2);
  assert.equal(gitIn(path, "rev-parse", "HEAD"), target);
  for (const file of files) assert.equal(existsSync(join(path, file)), false, file);
  assert.equal(readFileSync(join(path, "dist/late-output"), "utf8"), "leave this ignored file alone");
  assert.equal(readFileSync(join(path, "node_modules/pkg/index.js"), "utf8"), "keep this install");
  assert.equal(readlinkSync(join(path, "node_modules/.bin/index")), "../pkg/index.js");
  assert.ok(manager.store.slot(lease.slotId)?.returnedInstallProof);
});

test("report-only return retains its lease and bytes when the target commit stops ignoring a candidate", async (t) => {
  t.after(() => { delete process.env.MISSION_WORKTREE_CLEANUP_PREVIEW; });
  process.env.MISSION_WORKTREE_CLEANUP_PREVIEW = "report-only";
  const events = sweepEvents(t);
  const { origin, manager, lease, path } = await fixture();
  put(path, "dist/bundle", "original bundle");
  const original = statSync(join(path, "dist/bundle"));
  const outgoing = gitIn(path, "rev-parse", "HEAD");
  put(origin, ".gitignore", readFileSync(join(origin, ".gitignore"), "utf8").replace("dist/\n", ""));
  gitIn(origin, "commit", "-qam", "stop ignoring generated bundles");
  const target = gitIn(origin, "rev-parse", "HEAD");

  const held = await manager.release(lease);
  assert.equal(held.outcome, "refused");
  assert.match(held.reason, /Report-only sweep found ignored residue. Return deferred before reset/);
  const slot = manager.store.slot(lease.slotId);
  assert.equal(slot?.state, "leased");
  assert.equal(slot.activeLeaseId, lease.leaseId);
  assert.equal(slot.version, lease.slotVersion);
  assert.equal(gitIn(path, "rev-parse", "HEAD"), outgoing);
  assert.equal(readFileSync(join(path, "dist/bundle"), "utf8"), "original bundle");
  assert.equal(statSync(join(path, "dist/bundle")).ino, original.ino);
  assert.equal(events.length, 1);
  assert.deepEqual(JSON.parse(events[0]!.reason), { lease: lease.leaseId, owner: lease.owner.key, kind: lease.owner.kind });
  assert.deepEqual(JSON.parse(events[0]!.detail), { reportOnly: true, evidence: null, count: 1,
    entries: [{ path: "dist", bytes: original.size }] });
  assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);

  renameSync(join(path, "dist"), join(tempDir("saved-bundle-"), "dist"));
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  assert.equal(gitIn(path, "rev-parse", "HEAD"), target);
});

test("an occupant arriving at the pre-move check cancels the reservation and preserves the slot for retry", async () => {
  let checkProbes = 0;
  let checking = false;
  const { path, manager, lease, acquire } = await fixture((cwd) => {
    // The idle screen and post-reservation probe both succeed. The next probe
    // runs after the ignored inventory and immediately before the first rename.
    if (!checking || ++checkProbes !== 3) return [];
    return [{ pid: 123, ppid: 1, startRaw: "", startMs: 0, command: "late occupant", cwd, knownOwner: null }];
  });
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  put(path, ".local/diagnostic.go");
  checking = true;
  const blocked = await acquire("check");
  assert.equal(blocked.outcome, "outcomeUnknown");
  assert.match(blocked.reason, /still occupy the worktree: PID 123 late occupant/);
  const slot = manager.store.slot(lease.slotId);
  assert.equal(slot?.state, "available");
  assert.equal(slot.activeLeaseId, null);
  assert.equal(slot.quarantineCategory, null);
  assert.equal(readFileSync(join(path, ".local/diagnostic.go"), "utf8"), ".local/diagnostic.go");
  assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);

  checking = false;
  const retry = await acquire("check");
  assert.equal(retry.outcome, "acquired");
  assert.equal(retry.lease.slotId, lease.slotId);
  assert.equal(existsSync(join(path, ".local/diagnostic.go")), false);
  assert.deepEqual(await manager.release(retry.lease), { outcome: "released" });
});

test("one-time setup output is archived on return and rebuilt at the next lease", async () => {
  const setupArgv = [process.execPath, "-e", 'const fs = require("node:fs"); fs.mkdirSync(".local/tools", { recursive: true }); fs.appendFileSync(".local/tools/compiler", "installed\\n");'];
  let preservePaths: readonly string[] | undefined;
  const { path, manager, lease, acquire } = await fixture(undefined, {
    resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv, preservePaths }),
  });
  put(path, ".local/diagnostic.txt");
  const tool = join(path, ".local/tools/compiler");
  assert.equal(readFileSync(tool, "utf8"), "installed\n");
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  assert.equal(existsSync(tool), false);
  assert.equal(manager.store.slot(lease.slotId)?.setupStale, true);
  const check = await acquire("check");
  assert.equal(check.outcome, "acquired");
  assert.equal(check.lease.slotId, lease.slotId);
  assert.equal(readFileSync(tool, "utf8"), "installed\n");
  assert.equal(manager.store.slot(lease.slotId)?.setupStale, false);

  // A saved preservation path keeps the tools warm, so setup does not run again.
  preservePaths = [".local/tools"];
  assert.deepEqual(await manager.release(check.lease), { outcome: "released" });
  const task = await acquire("task");
  assert.equal(task.outcome, "acquired");
  assert.equal(readFileSync(tool, "utf8"), "installed\n");
  assert.equal(existsSync(join(path, ".local/diagnostic.txt")), false);
});

test("saved preservation paths keep ordinary setup tools through return and check reuse", async () => {
  const { path, manager, lease, acquire } = await fixture(undefined, {
    resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv: null, preservePaths: [".tools"] }),
  });
  put(path, ".tools/compiler", "installed");
  put(path, "node_modules/unpinned/diag.go", "installed package Go");
  const work = await collectNativeLocalWork(path, () => manager.retentionReturnTarget(path));
  assert.equal(work.kind, "files");
  assert.deepEqual(work.files, []);
  assert.deepEqual(work.retainedUnder?.omittedPaths, [".tools/compiler"]);
  assert.deepEqual(await manager.release(lease, { retainedUnder: work.retainedUnder }), { outcome: "released" });
  const check = await acquire("check");
  assert.equal(check.outcome, "acquired");
  assert.equal(check.lease.slotId, lease.slotId);
  assert.equal(readFileSync(join(path, ".tools/compiler"), "utf8"), "installed");
  assert.equal(readFileSync(join(path, "node_modules/unpinned/diag.go"), "utf8"), "installed package Go");
});

for (const capacity of ["idle slot", "new slot"] as const) {
  test(`a report-only check skips residue and uses a clean ${capacity}`, async (t) => {
    t.after(() => { delete process.env.MISSION_WORKTREE_CLEANUP_PREVIEW; });
    const git = new NativeWorktreeGit();
    const list = t.mock.method(git, "list");
    const { path, manager, lease, acquire } = await fixture(undefined, {
      resolvePolicy: () => ({ enabled: true, maxSlots: 2, setupArgv: null }),
      git,
    });
    const clean = capacity === "idle slot" ? await acquire("task") : undefined;
    if (clean) assert.equal(clean.outcome, "acquired");
    assert.deepEqual(await manager.release(lease), { outcome: "released" });
    if (clean) assert.deepEqual(await manager.release(clean.lease), { outcome: "released" });
    process.env.MISSION_WORKTREE_CLEANUP_PREVIEW = "report-only";
    put(path, ".local/diagnostic.txt");
    const beforeAcquire = list.mock.callCount();
    const check = await acquire("check");
    assert.equal(list.mock.callCount() - beforeAcquire, 1, "screen idle registrations once");
    assert.equal(check.outcome, "acquired");
    assert.notEqual(check.lease.slotId, lease.slotId);
    if (clean) assert.equal(check.lease.slotId, clean.lease.slotId);
    assert.equal(manager.store.slot(lease.slotId)?.state, "available");
    assert.equal(readFileSync(join(path, ".local/diagnostic.txt"), "utf8"), ".local/diagnostic.txt");
    delete process.env.MISSION_WORKTREE_CLEANUP_PREVIEW;
    assert.deepEqual(await manager.release(check.lease), { outcome: "released" });
  });
}

test("a check that skips a slot revalidates the next screened slot under its reservation", async (t) => {
  t.after(() => { delete process.env.MISSION_WORKTREE_CLEANUP_PREVIEW; });
  const git = new NativeWorktreeGit();
  const { path, manager, lease, acquire } = await fixture(undefined, {
    resolvePolicy: () => ({ enabled: true, maxSlots: 2, setupArgv: null }),
    git,
  });
  const clean = await acquire("task");
  assert.equal(clean.outcome, "acquired");
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  assert.deepEqual(await manager.release(clean.lease), { outcome: "released" });
  process.env.MISSION_WORKTREE_CLEANUP_PREVIEW = "report-only";
  put(path, ".local/diagnostic.txt");
  const inspect = git.inspect.bind(git);
  const lateFile = join(clean.lease.path, "late-local-work.txt");
  t.mock.method(git, "inspect", (...args: Parameters<typeof git.inspect>) => {
    if (args[0] === clean.lease.path && manager.store.slot(clean.lease.slotId)?.state === "provisioning") {
      writeFileSync(lateFile, "keep this change");
    }
    return inspect(...args);
  });
  const check = await acquire("check");
  assert.equal(check.outcome, "outcomeUnknown");
  assert.match(check.reason, /idle checkout changed/);
  assert.equal(readFileSync(lateFile, "utf8"), "keep this change");
  assert.equal(manager.store.slot(clean.lease.slotId)?.activeLeaseId, null);
});

for (const kind of ["check", "task"] as const) {
  test(`a ${kind} lease archives ignored output its target stops ignoring, then uses the slot`, async () => {
    const { origin, path, manager, lease, acquire } = await fixture(undefined, {
      resolvePolicy: () => ({ enabled: true, maxSlots: 2, setupArgv: null }),
    });
    assert.deepEqual(await manager.release(lease), { outcome: "released" });
    const file = ".local/build.log";
    put(path, file, "old output");
    put(origin, ".gitignore", readFileSync(join(origin, ".gitignore"), "utf8").replace(".local/\n", ""));
    gitIn(origin, "commit", "-qam", "stop ignoring the build log");
    gitIn(path, "fetch", "-q", "origin");
    const target = gitIn(origin, "rev-parse", "HEAD");
    const next = await acquire(kind, target);
    assert.equal(next.outcome, "acquired", JSON.stringify(next));
    assert.equal(next.lease.slotId, lease.slotId);
    assert.equal(gitIn(path, "rev-parse", "HEAD"), target);
    assert.equal(existsSync(join(path, file)), false);
    const evidence = join(dirname(dirname(path)), ".ignored-evidence");
    const [batch] = readdirSync(evidence);
    assert.ok(batch);
    assert.equal(readFileSync(join(evidence, batch, file), "utf8"), "old output");
  });
}

test("an upgraded warm pool sweeps without waiting for preservation confirmation", async (t) => {
  t.after(() => { deleteAppConfig(APP_CONFIG_ENTRIES.worktrees); });
  const { path, manager, lease, acquire } = await fixture(undefined, {
    resolvePolicy: directory => ({ ...resolveWorktreePolicy(directory), maxSlots: 1 }),
  });
  // A pool loaded from before the upgrade has the migration's unset history bit, which is now ignored.
  openDb().prepare("UPDATE worktree_pools SET setup_history_known = 0 WHERE id = ?").run(lease.poolId);
  const file = join(path, ".local/compiler");
  put(path, ".local/compiler", "setup left by the old daemon");
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  assert.equal(existsSync(file), false);
  const check = await acquire("check");
  assert.equal(check.outcome, "acquired");
  assert.equal(check.lease.slotId, lease.slotId);
});

for (const risk of ["ignore rules", "tracked collision"] as const) {
  test(`a return archives ignored output before checkout when the target changes ${risk}`, async () => {
    const { origin, manager, lease, path } = await fixture(undefined, {
      resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv: null, preservePaths: [] }),
    });
    const file = ".local/compiler";
    put(path, file, "setup bytes");
    if (risk === "ignore rules") {
      put(origin, ".gitignore", readFileSync(join(origin, ".gitignore"), "utf8").replace(".local/\n", ""));
      gitIn(origin, "add", ".gitignore");
    } else {
      put(origin, file, "incoming bytes");
      gitIn(origin, "add", "-f", file);
    }
    gitIn(origin, "commit", "-qm", risk);
    assert.deepEqual(await manager.release(lease), { outcome: "released" });
    const evidence = join(dirname(dirname(path)), ".ignored-evidence");
    const [batch] = readdirSync(evidence);
    assert.ok(batch);
    assert.equal(readFileSync(join(evidence, batch, file), "utf8"), "setup bytes");
  });
}

test("a saved sweep opt-out survives settings reload and uses the legacy Go guard", async (t) => {
  overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, false);
  assert.equal(reloadFeatureFlags().overrides[POOLED_SWEEP_FLAG_ID], false);
  const { path, manager, lease, acquire } = await fixture();
  put(path, "node_modules/unpinned/diag.go");
  put(path, ".local/diagnostic.txt");
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  assert.equal(readFileSync(join(path, ".local/diagnostic.txt"), "utf8"), ".local/diagnostic.txt");
  assert.equal(readFileSync(join(path, "node_modules/unpinned/diag.go"), "utf8"), "node_modules/unpinned/diag.go");
  const result = await acquire("check");
  assert.equal(result.outcome, "outcomeUnknown");
  assert.match(result.reason, /ignored Go source.*node_modules\/unpinned\/diag\.go/);
  assert.equal(manager.store.slot(lease.slotId)?.state, "quarantined");
  assert.equal(existsSync(join(path, "node_modules/unpinned/diag.go")), true);
});

test("reconciliation expires old evidence batches and retains recent batches and unrelated directories", async (t) => {
  const { path, manager, lease } = await fixture();
  put(path, "dist/log");
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  const root = join(dirname(dirname(path)), ".ignored-evidence");
  const [recent] = readdirSync(root);
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const cutoff = now - 7 * 86_400_000;
  const batches = [-1, 0, 1].map(offset => (cutoff + offset) + "-00000000-0000-4000-8000-000000000000");
  for (const batch of batches) put(root, batch + "/dist/log");
  put(root, "other/file");
  await manager.reconcile();
  assert.deepEqual(readdirSync(root).sort(), [recent, ...batches.slice(1), "other"].sort());
});


test("a Git warning on a successful ignored listing quarantines as an observation before moving files", async () => {
  const { path, manager, lease } = await fixture();
  const ignores = join(tempDir("ignored-warning-"), "loop");
  symlinkSync(ignores, ignores);
  gitIn(path, "config", "core.excludesFile", ignores);
  put(path, "dist/output");
  const held = await manager.release(lease);
  assert.equal(held.outcome, "outcomeUnknown");
  assert.match(held.reason, /Incomplete git ls-files inventory/);
  assert.equal(manager.store.slot(lease.slotId)?.quarantineCategory, "observation");
  assert.equal(existsSync(join(path, "dist/output")), true);
});

for (const phase of ["return", "check acquire"] as const) {
  test("duplicate preview failures on " + phase + " quarantine only the first slot", async () => {
    const { manager, lease, acquire } = await fixture(undefined, { maxSlots: 2 });
    const second = await acquire("task");
    assert.equal(second.outcome, "acquired");
    const leases = [lease, second.lease];
    const outside = tempDir("sweep-escape-");
    for (const slot of leases) {
      if (phase === "check acquire") assert.equal((await manager.release(slot)).outcome, "released");
      put(slot.path, ".local/data");
      symlinkSync(outside, join(slot.path, ".local/link"));
    }
    for (const [index, slot] of leases.entries()) {
      const result = phase === "return" ? await manager.release(slot) : await acquire("check");
      assert.equal(result.outcome, "outcomeUnknown");
      assert.match(result.reason, index === 0 ? /Slot quarantined/ : /matches the finding that quarantined slot/);
      if (index === 1) assert.match(result.reason, phase === "return" ? /Lease return deferred/ : /Slot not used/);
      const row = manager.store.slot(slot.slotId);
      assert.equal(row?.state, index === 0 ? "quarantined" : phase === "return" ? "leased" : "available");
      assert.equal(row.activeLeaseId, phase === "return" ? slot.leaseId : null);
      assert.equal(readFileSync(join(slot.path, ".local/data"), "utf8"), ".local/data");
    }
  });
}

for (const failure of ["timeout", "overflow"] as const) {
  test("an ignored listing " + failure + " stops check acquisition before reset", async () => {
    let fail = false;
    const { manager, lease, acquire, path } = await fixture(undefined, {
      inventoryGit: async (args, cwd) => {
        if (!fail || !args.includes("--ignored")) return isolatedGit(args, cwd);
        const result = failure === "timeout"
          ? await run(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd, timeoutMs: 50 })
          : await run("git", args, { cwd, maxBuffer: 1 });
        assert.equal(failure === "timeout" ? result.timedOut : result.overflowed, true);
        return result;
      },
    });
    assert.equal((await manager.release(lease)).outcome, "released");
    put(path, "dist/ignored");
    const previous = gitIn(path, "rev-parse", "HEAD");
    fail = true;
    const check = await acquire("check", gitIn(path, "rev-parse", "HEAD^"));
    assert.equal(check.outcome, "outcomeUnknown");
    assert.match(check.reason, /Incomplete git ls-files inventory/);
    assert.equal(manager.store.slot(lease.slotId)?.quarantineCategory, "observation");
    assert.equal(readFileSync(join(path, "dist/ignored"), "utf8"), "dist/ignored");
    assert.equal(gitIn(path, "rev-parse", "HEAD"), previous);
    assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
  });
}

test("a partial sweep manifest records only the successful rename and leaves the failed entry in quarantine", async (t) => {
  const events = sweepEvents(t);
  const { path, manager, lease } = await fixture();
  put(path, ".local/first");
  put(path, "apps/ui/dist/second");
  put(path, "package.json", "pre-reset sentinel");
  const parent = join(path, "apps/ui");
  chmodSync(parent, 0o555);
  try {
    const result = await manager.release(lease);
    assert.equal(result.outcome, "outcomeUnknown");
    assert.match(result.reason, /Could not preserve apps\/ui\/dist/);
    assert.equal(manager.store.slot(lease.slotId)?.quarantineCategory, "state");
    const root = join(dirname(dirname(path)), ".ignored-evidence");
    const [batch] = readdirSync(root);
    assert.equal(events.length, 1);
    assert.deepEqual(JSON.parse(events[0]!.reason), { lease: lease.leaseId, owner: lease.owner.key, kind: lease.owner.kind });
    assert.deepEqual(JSON.parse(events[0]!.detail), { reportOnly: false, evidence: join(root, batch!),
      status: "incomplete", candidateCount: 2, count: 1, entries: [{ path: ".local", bytes: Buffer.byteLength(".local/first") }] });
    assert.equal(readFileSync(join(root, batch!, ".local/first"), "utf8"), ".local/first");
    assert.equal(existsSync(join(path, ".local")), false);
    assert.equal(readFileSync(join(path, "apps/ui/dist/second"), "utf8"), "apps/ui/dist/second");
    assert.equal(readFileSync(join(path, "package.json"), "utf8"), "pre-reset sentinel");
  } finally { chmodSync(parent, 0o755); }
});

test("the check-acquire manifest attributes the bounded sample to the previous lease", async (t) => {
  const events = sweepEvents(t);
  const { path, manager, lease, acquire } = await fixture();
  assert.equal((await manager.release(lease)).outcome, "released");
  const long = "a".repeat(75);
  const paths = [long, "b", "c", "d", "e", "f"].map(dir => dir + "/dist");
  for (const entry of paths) put(path, entry + "/file", entry);
  const check = await acquire("check");
  assert.equal(check.outcome, "acquired");
  assert.equal(events.length, 1);
  const event = events[0]!;
  assert.deepEqual(JSON.parse(event.reason), { lease: lease.leaseId, owner: "task", kind: "task" });
  const root = join(dirname(dirname(path)), ".ignored-evidence");
  const [batch] = readdirSync(root);
  assert.deepEqual(JSON.parse(event.detail), { reportOnly: false, evidence: join(root, batch!), status: "complete", candidateCount: 6, count: 6,
    entries: paths.slice(0, 5).map(name => ({ path: dirname(name).slice(0, 64), bytes: Buffer.byteLength(name) })) });
  assert.equal(readFileSync(join(root, batch!, paths[5]!, "file"), "utf8"), paths[5]);
  assert.equal((await manager.release(check.lease)).outcome, "released");
});

test("preserved path validation accepts 64 single-level globs and rejects unsafe forms", () => {
  const valid = Array.from({ length: 64 }, (_, i) => `cache${i}/*/deps`);
  assert.deepEqual(WorktreePreservePathsSchema.parse(valid), valid);
  assert.equal(WorktreePreservePathsSchema.safeParse([...valid, "extra"]).success, false);
  for (const path of ["", "/root", "a//b", "./a", "a/../b", "a/", "a\\b", "a/**/b", "a/\0b", "a/.GiT/b", "a".repeat(1025)]) {
    assert.equal(WorktreePreservePathsSchema.safeParse([path]).success, false, JSON.stringify(path));
  }
});

for (const interrupted of [false, true]) {
  test((interrupted ? "interrupted" : "ordinary") + " return sweeps newly ignored debris under the active lease", async (t) => {
    const events = sweepEvents(t);
    const { origin, path, lease, manager } = await fixture();
    put(path, "generated/stale", "return evidence");
    put(origin, ".gitignore", readFileSync(join(origin, ".gitignore"), "utf8") + "generated/\n");
    gitIn(origin, "commit", "-qam", "ignore generated directory");
    const target = gitIn(origin, "rev-parse", "HEAD");

    if (interrupted) {
      // Restart after the filesystem reached the reset target but before completeRelease.
      assert.ok(manager.store.markReturning(lease.slotId, lease.slotVersion, target, Date.now()));
      gitIn(path, "fetch", "-q", "origin");
      gitIn(path, "checkout", "-q", "--detach", target);
      await manager.reconcile();
    } else {
      assert.deepEqual(await manager.release(lease), { outcome: "released" });
    }
    const slot = manager.store.slot(lease.slotId);
    assert.equal(slot?.state, "available");
    assert.equal(slot.currentHeadSha, target);
    assert.equal(slot.lastReleasedLeaseId, lease.leaseId);
    assert.equal(existsSync(join(path, "generated")), false);
    assert.equal(events.length, 1);
    assert.deepEqual(JSON.parse(events[0]!.reason), { lease: lease.leaseId, owner: lease.owner.key, kind: lease.owner.kind });
    const manifest = JSON.parse(events[0]!.detail);
    assert.deepEqual(manifest.entries, [{ path: "generated", bytes: 15 }]);
    assert.equal(readFileSync(join(manifest.evidence, "generated/stale"), "utf8"), "return evidence");
  });
}

test("an incomplete post-reset return scan quarantines the slot with its returning lease intact", async () => {
  let target: string | undefined;
  const { origin, manager, lease, path } = await fixture(undefined, {
    inventoryGit: async (args, cwd) => {
      const listed = await isolatedGit(args, cwd);
      if (target && args.includes("--ignored") && gitIn(cwd, "rev-parse", "HEAD") === target) {
        return { ...listed, stderr: "target listing incomplete" };
      }
      return listed;
    },
  });
  put(path, "generated/stale", "return evidence");
  put(origin, ".gitignore", readFileSync(join(origin, ".gitignore"), "utf8") + "generated/\n");
  gitIn(origin, "commit", "-qam", "ignore generated directory");
  target = gitIn(origin, "rev-parse", "HEAD");
  const result = await manager.release(lease);
  assert.equal(result.outcome, "outcomeUnknown");
  assert.match(result.reason, /target listing incomplete/);
  const slot = manager.store.slot(lease.slotId);
  assert.equal(gitIn(path, "rev-parse", "HEAD"), target);
  assert.equal(slot?.state, "quarantined");
  assert.equal(slot.quarantineCategory, "observation");
  assert.equal(slot.activeLeaseId, lease.leaseId);
  assert.equal(slot.lastReleasedLeaseId, null);
  assert.equal(readFileSync(join(path, "generated/stale"), "utf8"), "return evidence");
});

for (const retry of ["owner", "reconcile"] as const) {
  test(`an interrupted authorized return resumes through ${retry} with the sweep on by default`, async () => {
    let target: string | undefined;
    let occupied = true;
    let referenced = true;
    const { origin, manager, lease, path } = await fixture(cwd => {
      if (!occupied || !target || gitIn(cwd, "rev-parse", "HEAD") !== target) return [];
      return [{ pid: 123, ppid: 1, startRaw: "", startMs: 0, command: "late occupant", cwd, knownOwner: null }];
    }, {
      ownerReferenced: async () => referenced,
      resolvePolicy: () => ({ enabled: true, maxSlots: 1, setupArgv: null, preservePaths: [".tools"] }),
    });
    put(path, "generated/stale", "return evidence");
    put(path, ".tools/compiler", "installed");
    put(origin, ".gitignore", readFileSync(join(origin, ".gitignore"), "utf8") + "generated/\n");
    gitIn(origin, "commit", "-qam", "ignore generated directory");
    target = gitIn(origin, "rev-parse", "HEAD");
    const result = await manager.release(lease, { ownerAuthorized: true });
    assert.equal(result.outcome, "refused");
    assert.match(result.reason, /still occupy the worktree: PID 123 late occupant/);
    assert.equal(gitIn(path, "rev-parse", "HEAD"), target);
    const slot = manager.store.slot(lease.slotId);
    assert.equal(slot?.state, "returning");
    assert.equal(slot.activeLeaseId, lease.leaseId);
    assert.equal(slot.activeOwnerKind, lease.owner.kind);
    assert.equal(slot.activeOwnerKey, lease.owner.key);
    assert.equal(slot.lastReleasedLeaseId, null);
    assert.equal(slot.quarantineCategory, null);
    assert.equal(readFileSync(join(path, "generated/stale"), "utf8"), "return evidence");
    assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
    const interrupted = manager.lookupLease({ leaseId: lease.leaseId, path, owner: lease.owner });
    assert.equal(interrupted.state, "active");
    const resume = () => retry === "owner"
      ? manager.release(interrupted.lease, { ownerAuthorized: true })
      : manager.reconcile();
    await resume();
    assert.equal(manager.store.slot(lease.slotId)?.state, "returning");
    assert.equal(readFileSync(join(path, "generated/stale"), "utf8"), "return evidence");

    // Finish the recorded target even after origin advances.
    gitIn(origin, "commit", "--allow-empty", "-qm", "advance beyond the recorded return target");
    occupied = false;
    if (retry === "owner") {
      const work = await collectNativeLocalWork(path, () => manager.retentionReturnTarget(path, { path, leaseId: lease.leaseId }));
      assert.equal(work.kind, "files");
      assert.deepEqual(work.retainedUnder, { sha: target, preservePaths: [".tools"], omittedPaths: [".tools/compiler"] });
      assert.deepEqual(await manager.release(interrupted.lease, { ownerAuthorized: true, retainedUnder: work.retainedUnder }),
        { outcome: "released" });
    }
    if (retry === "reconcile") {
      await resume();
      assert.equal(manager.store.slot(lease.slotId)?.state, "returning");
      assert.match(manager.store.pool(lease.poolId)?.reconciliationError ?? "", /owner-authorized retry/);
      assert.equal(readFileSync(join(path, "generated/stale"), "utf8"), "return evidence");
      referenced = false;
    }
    if (retry === "reconcile") await resume();
    const available = manager.store.slot(lease.slotId);
    assert.equal(available?.state, "available");
    assert.equal(available.lastReleasedLeaseId, lease.leaseId);
    assert.equal(gitIn(path, "rev-parse", "HEAD"), target);
    assert.equal(existsSync(join(path, "generated/stale")), false);
    const evidence = join(dirname(dirname(path)), ".ignored-evidence");
    const [batch] = readdirSync(evidence);
    assert.ok(batch);
    assert.equal(readFileSync(join(evidence, batch, "generated/stale"), "utf8"), "return evidence");
  });
}

test("changed bytes under an identical ignored listing quarantine before any rename", async () => {
  const listings: string[] = [];
  const { manager, lease, path } = await fixture(undefined, {
    inventoryGit: async (args, cwd) => {
      if (args.includes("--ignored") && listings.length === 1) {
        put(cwd, "dist/file", "changed bytes");
        // Avoid relying on timestamp granularity or modifying the directory entry.
        utimesSync(join(cwd, "dist/file"), 1, 1);
      }
      const result = await isolatedGit(args, cwd);
      if (args.includes("--ignored")) listings.push(result.stdout);
      return result;
    },
  });
  put(path, "dist/file", "original bytes");
  const result = await manager.release(lease);
  assert.equal(result.outcome, "outcomeUnknown");
  assert.match(result.reason, /Ignored entry changed during observation: dist\/file/);
  assert.equal(listings.length, 2);
  assert.ok(listings[0]!.split("\0").includes("dist/"));
  assert.equal(listings[1], listings[0]);
  const slot = manager.store.slot(lease.slotId);
  assert.equal(slot?.state, "quarantined");
  assert.equal(slot.quarantineCategory, "observation");
  assert.equal(slot.activeLeaseId, lease.leaseId);
  assert.equal(readFileSync(join(path, "dist/file"), "utf8"), "changed bytes");
  assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
});

test("a changed ordinary untracked inventory holds the returning lease before the first rename", async () => {
  const ignored: string[] = [];
  const ordinary: string[] = [];
  const { path, manager, lease } = await fixture(undefined, {
    inventoryGit: async (args, cwd) => {
      if (args[0] !== "ls-files") return isolatedGit(args, cwd);
      const listings = args.includes("--ignored") ? ignored : ordinary;
      if (listings === ordinary && ordinary.length === 1) put(cwd, "late.txt", "new ordinary input");
      const result = await isolatedGit(args, cwd);
      listings.push(result.stdout);
      return result;
    },
  });
  put(path, "dist/data", "original ignored input");
  const returned = await manager.release(lease);
  assert.deepEqual(ignored, ["dist/\0", "dist/\0"]);
  assert.deepEqual(ordinary, ["", "late.txt\0"]);
  assert.equal(returned.outcome, "outcomeUnknown");
  assert.match(returned.reason, /Untracked inventory changed during observation/);
  const slot = manager.store.slot(lease.slotId);
  assert.equal(slot?.state, "quarantined");
  assert.equal(slot.quarantineCategory, "observation");
  assert.equal(slot.activeLeaseId, lease.leaseId);
  assert.equal(readFileSync(join(path, "dist/data"), "utf8"), "original ignored input");
  assert.equal(readFileSync(join(path, "late.txt"), "utf8"), "new ordinary input");
  assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
});

for (const phase of ["before the first rename", "after the last rename"] as const) {
  test("a changed ignored inventory " + phase + " holds the returning lease in observation quarantine", async (t) => {
    const events = sweepEvents(t);
    let listings = 0;
    const { path, manager, lease } = await fixture(undefined, {
      inventoryGit: (args, cwd) => {
        if (args.includes("--ignored") && ++listings === (phase === "before the first rename" ? 2 : 3)) {
          put(cwd, ".local/late", "new input");
        }
        return isolatedGit(args, cwd);
      },
    });
    put(path, "dist/data", "original bytes");
    const returned = await manager.release(lease);
    assert.equal(returned.outcome, "outcomeUnknown");
    assert.match(returned.reason, phase === "before the first rename"
      ? /Ignored inventory changed during observation/ : /Ignored residue remained after sweep/);
    const slot = manager.store.slot(lease.slotId);
    assert.equal(slot?.state, "quarantined");
    assert.equal(slot.quarantineCategory, "observation");
    assert.equal(slot.activeLeaseId, lease.leaseId);
    assert.equal(readFileSync(join(path, ".local/late"), "utf8"), "new input");
    const root = join(dirname(dirname(path)), ".ignored-evidence");
    if (phase === "before the first rename") {
      assert.equal(events.length, 0);
      assert.equal(existsSync(root), false);
      assert.equal(readFileSync(join(path, "dist/data"), "utf8"), "original bytes");
    } else {
      const [batch] = readdirSync(root);
      assert.equal(events.length, 1);
      assert.deepEqual(JSON.parse(events[0]!.detail), { reportOnly: false, evidence: join(root, batch!),
        status: "incomplete", candidateCount: 1, count: 1, entries: [{ path: "dist", bytes: Buffer.byteLength("original bytes") }] });
      assert.equal(readFileSync(join(root, batch!, "dist/data"), "utf8"), "original bytes");
      assert.equal(existsSync(join(path, "dist")), false);
    }
  });
}

test("lease return keeps Cargo, pyproject, CocoaPods, Carthage, Composer and Mix roots only in marked workspaces", async () => {
  const { origin, path, manager, lease } = await fixture();
  const workspaces = [
    ["rust", "Cargo.toml", ["target"]],
    ["python", "pyproject.toml", [".venv", "venv"]],
    ["ios", "Podfile", ["Pods"]],
    ["mac", "Cartfile", ["Carthage"]],
    ["php", "composer.json", ["vendor"]],
    ["elixir", "mix.exs", ["deps", "_build"]],
  ] as const;
  for (const [workspace, marker] of workspaces) put(origin, join(workspace, marker));
  put(origin, "unmarked/README.md");
  const ignoreRules = workspaces.flatMap(([, , roots]) => roots.map(root => root + "/"));
  put(origin, ".gitignore", ignoreRules.join("\n") + "\n");
  gitIn(origin, "add", ".");
  gitIn(origin, "commit", "-qm", "track workspace markers and ignore dependency roots");
  gitIn(path, "fetch", "-q", "origin");
  gitIn(path, "checkout", "--detach", "origin/main");

  const samples = workspaces.flatMap(([workspace, , roots]) => roots.map(root => {
    const kept = join(workspace, root);
    const swept = join("unmarked", root);
    for (const dir of [kept, swept]) put(path, join(dir, "lib/installed"), dir);
    return { kept, swept, keptInode: statSync(join(path, kept)).ino, sweptInode: statSync(join(path, swept)).ino };
  }));
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  assert.equal(manager.store.slot(lease.slotId)?.state, "available");
  const evidence = join(dirname(dirname(path)), ".ignored-evidence");
  const batches = readdirSync(evidence);
  assert.equal(batches.length, 1);
  const batch = join(evidence, batches[0]!);
  for (const { kept, swept, keptInode, sweptInode } of samples) {
    assert.equal(statSync(join(path, kept)).ino, keptInode, kept);
    assert.equal(readFileSync(join(path, kept, "lib/installed"), "utf8"), kept);
    assert.equal(existsSync(join(path, swept)), false, swept);
    assert.equal(statSync(join(batch, swept)).ino, sweptInode, swept);
    assert.equal(readFileSync(join(batch, swept, "lib/installed"), "utf8"), swept);
  }
});

test("automatic return refuses selective cleanup of a dependency omitted from the archive", async () => {
  const { path, manager, lease } = await fixture();
  put(path, "installed/ui/tool", "local package");
  mkdirSync(join(path, "node_modules"));
  symlinkSync("../installed/ui", join(path, "node_modules/ui"));
  const work = await collectNativeLocalWork(path, () => manager.retentionReturnTarget(path));
  assert.equal(work.kind, "files");
  assert.deepEqual(work.files, []);
  assert.deepEqual(work.retainedUnder?.omittedPaths, ["installed/ui/tool"]);
  rmSync(join(path, "node_modules/ui"));
  put(path, "ordinary", "unrelated work");
  const result = await manager.release(lease, { retainedUnder: work.retainedUnder });
  assert.equal(result.outcome, "outcomeUnknown");
  assert.match(result.reason, /Selective clean overlaps a dependency omitted from the archive/);
  assert.equal(manager.store.slot(lease.slotId)?.activeLeaseId, lease.leaseId);
  assert.equal(readFileSync(join(path, "installed/ui/tool"), "utf8"), "local package");
  assert.equal(readFileSync(join(path, "ordinary"), "utf8"), "unrelated work");
});

test("automatic lease return holds installed dependencies if its archive used an earlier reset target", async () => {
  const { origin, path, lease, manager } = await fixture();
  const priorTarget = await manager.retentionReturnTarget(path);
  assert.ok(priorTarget);
  const retainedUnder = { ...priorTarget, omittedPaths: ["node_modules/installed"] };
  put(path, "node_modules/installed", "warm bytes");
  put(origin, "new-default-file");
  gitIn(origin, "add", ".");
  gitIn(origin, "commit", "-qm", "advance the return target");
  const result = await manager.release(lease, { retainedUnder });
  assert.equal(result.outcome, "refused");
  assert.match(result.reason, /changed after local work was archived/);
  assert.equal(gitIn(path, "rev-parse", "HEAD"), retainedUnder.sha);
  assert.equal(manager.store.slot(lease.slotId)?.activeLeaseId, lease.leaseId);
  assert.equal(readFileSync(join(path, "node_modules/installed"), "utf8"), "warm bytes");
  const currentTarget = await manager.retentionReturnTarget(path);
  assert.ok(currentTarget);
  assert.deepEqual(await manager.release(lease, { retainedUnder: { ...currentTarget, omittedPaths: retainedUnder.omittedPaths } }), { outcome: "released" });
});

test("a linked Python virtual environment remains usable after lease return and check reuse", async () => {
  const { origin, path, manager, lease, acquire } = await fixture();
  put(origin, "python/pyproject.toml", "");
  put(origin, ".gitignore", readFileSync(join(origin, ".gitignore"), "utf8") + ".venv/\n");
  gitIn(origin, "add", ".");
  gitIn(origin, "commit", "-qm", "track the Python workspace");
  const target = gitIn(origin, "rev-parse", "HEAD");
  assert.equal((await manager.release(lease)).outcome, "released");
  const env = join(path, "python/.venv");
  const setup = await run("python3", ["-m", "venv", "--without-pip", "--symlinks", env]);
  assert.equal(setup.code, 0, setup.stderr);
  const python = join(env, "bin/python");
  const inode = lstatSync(python).ino;
  const text = readlinkSync(python);
  put(path, "dist/old");
  const check = await acquire("check", target);
  assert.equal(check.outcome, "acquired", JSON.stringify(check));
  assert.equal(check.lease.slotId, lease.slotId);
  assert.equal(existsSync(join(path, "dist/old")), false);
  const probe = await run(python, ["-c", "import sys; print(sys.prefix)"]);
  assert.equal(probe.code, 0, probe.stderr);
  assert.equal(probe.stdout.trim(), env);
  assert.deepEqual(await manager.release(check.lease), { outcome: "released" });
  assert.equal(lstatSync(python).ino, inode);
  assert.equal(readlinkSync(python), text);
});

test("an incoming virtual environment interpreter link is preserved without inspecting its host", async () => {
  const { origin, path, manager, lease, acquire } = await fixture();
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  const host = tempDir("uninstalled-host-python-");
  const env = "cache/py/deps"; // An explicitly preserved environment.
  const interpreter = join(host, "python3");
  put(origin, join(env, "pyvenv.cfg"), `home = ${host}\n`);
  mkdirSync(join(origin, env, "bin"));
  symlinkSync(interpreter, join(origin, env, "bin/python3"));
  gitIn(origin, "add", "-f", env);
  gitIn(origin, "commit", "-qm", "supply a linked interpreter in the incoming checkout");
  gitIn(path, "fetch", "-q", "origin");
  const target = gitIn(origin, "rev-parse", "HEAD");
  put(path, "dist/output");
  const check = await acquire("check", target);
  assert.equal(check.outcome, "acquired", JSON.stringify(check));
  assert.equal(check.lease.slotId, lease.slotId);
  assert.equal(readlinkSync(join(path, env, "bin/python3")), interpreter);
  assert.equal(existsSync(interpreter), false);
  assert.equal(existsSync(join(path, "dist/output")), false);
  assert.deepEqual(await manager.release(check.lease), { outcome: "released" });
});

for (const entry of ["bin/unrelated", "lib/python3", "bin/python3"]) {
  test("a Python environment refuses an external link outside its interpreter policy at " + entry, async () => {
    const { origin, path, manager, lease } = await fixture();
    put(origin, "requirements.txt", "");
    put(origin, ".gitignore", readFileSync(join(origin, ".gitignore"), "utf8") + ".venv/\n");
    gitIn(origin, "add", ".");
    gitIn(origin, "commit", "-qm", "track the Python environment marker");
    const external = tempDir("external-python-");
    put(external, "bin/python3", "external file");
    const home = entry === "bin/python3" ? join(external, "different-bin") : join(external, "bin");
    put(path, ".venv/pyvenv.cfg", `home = ${home}\n`);
    const link = join(path, ".venv", entry);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(join(external, "bin/python3"), link);
    put(path, "dist/old");
    const result = await manager.release(lease);
    assert.equal(result.outcome, "outcomeUnknown", JSON.stringify(result));
    assert.ok(result.reason.includes("escapes checkout: .venv/" + entry), result.reason);
    assert.equal(manager.store.slot(lease.slotId)?.quarantineCategory, "state");
    assert.equal(readlinkSync(link), join(external, "bin/python3"));
    assert.equal(readFileSync(join(external, "bin/python3"), "utf8"), "external file");
    assert.equal(existsSync(join(path, "dist/old")), true);
    assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
  });
}

test("tracked wildcard markers preserve only the matching workspace's ignored root", async () => {
  const { origin, path, manager, lease, acquire } = await fixture();
  put(origin, ".gitignore", readFileSync(join(origin, ".gitignore"), "utf8") + ".venv/\nvenv/\n.gradle/\n");
  for (const [workspace, marker] of [["python", "requirements-dev.txt"], ["decoy", "requirements-dev.txt.bak"],
    ["android", "build.gradle.kts"], ["other", "prebuild.gradle.kts"]]) {
    put(origin, workspace + "/" + marker);
  }
  gitIn(origin, "add", ".");
  gitIn(origin, "commit", "-qm", "track workspace markers");
  const target = gitIn(origin, "rev-parse", "HEAD");
  assert.equal((await manager.release(lease)).outcome, "released");
  const kept = ["python/.venv/lib", "python/venv/lib", "android/.gradle/cache"];
  const swept = ["decoy/.venv/lib", "decoy/venv/lib", "other/.gradle/cache"];
  for (const name of [...kept, ...swept]) put(path, name);
  const decoyInode = statSync(join(path, "decoy/venv")).ino;
  const check = await acquire("check", target);
  assert.equal(check.outcome, "acquired");
  assert.equal(check.lease.slotId, lease.slotId);
  for (const name of kept) assert.equal(readFileSync(join(path, name), "utf8"), name);
  const root = join(dirname(dirname(path)), ".ignored-evidence");
  const [batch] = readdirSync(root);
  assert.equal(existsSync(join(path, "decoy/venv")), false);
  assert.equal(statSync(join(root, batch!, "decoy/venv")).ino, decoyInode);
  for (const name of swept) {
    assert.equal(existsSync(join(path, name)), false);
    assert.equal(readFileSync(join(root, batch!, name), "utf8"), name);
  }
  assert.equal((await manager.release(check.lease)).outcome, "released");
});

test("a tracked symlink marker keeps its workspace dependencies and still refuses an escaping dependency root", async () => {
  const { origin, path, manager, lease, acquire } = await fixture();
  put(origin, "apps/linked/.gitignore", "/node_modules\n");
  symlinkSync("../../package.json", join(origin, "apps/linked/package.json"));
  gitIn(origin, "add", "apps/linked");
  gitIn(origin, "commit", "-qm", "share the package marker");
  const target = gitIn(origin, "rev-parse", "HEAD");
  assert.match(gitIn(origin, "ls-tree", target, "apps/linked/package.json"), /^120000 blob /);
  assert.equal((await manager.release(lease)).outcome, "released");
  const root = join(path, "apps/linked/node_modules");
  put(root, "dep/index.js", "installed");
  const check = await acquire("check", target);
  assert.equal(check.outcome, "acquired");
  assert.equal(check.lease.slotId, lease.slotId);
  assert.equal(readFileSync(join(root, "dep/index.js"), "utf8"), "installed");

  const outside = tempDir("outside-dependency-");
  renameSync(root, join(outside, "installed"));
  symlinkSync(join(outside, "installed"), root);
  const held = await manager.release(check.lease);
  assert.equal(held.outcome, "outcomeUnknown");
  assert.match(held.reason, /Dependency root escapes checkout: apps\/linked\/node_modules/);
  assert.equal(manager.store.slot(lease.slotId)?.quarantineCategory, "state");
  assert.equal(readFileSync(join(outside, "installed/dep/index.js"), "utf8"), "installed");
});

test("the filesystem observation deadline stops traversal after a successful ignored listing", async (t) => {
  const listings: string[] = [];
  const { path, manager, lease } = await fixture(undefined, {
    inventoryGit: async (args, cwd) => {
      const result = await isolatedGit(args, cwd);
      if (args.includes("--ignored")) listings.push(result.stdout);
      if (args[0] === "ls-tree") {
        // Marker discovery precedes the deadline. Advance only the observed
        // clock so walking this small real directory exhausts the 30-second budget.
        const start = Date.now();
        let reads = 0;
        t.mock.method(Date, "now", () => start + 10_000 * reads++);
      }
      return result;
    },
  });
  const files = ["dist/one", "dist/two", "dist/three", "dist/four"];
  for (const file of files) put(path, file);
  const result = await manager.release(lease);
  assert.equal(result.outcome, "outcomeUnknown");
  assert.match(result.reason, /Ignored entry inventory exceeded its observation budget/);
  assert.equal(listings.length, 1);
  assert.ok(listings[0]!.split("\0").includes("dist/"));
  const slot = manager.store.slot(lease.slotId);
  assert.equal(slot?.state, "quarantined");
  assert.equal(slot.quarantineCategory, "observation");
  assert.equal(slot.activeLeaseId, lease.leaseId);
  for (const file of files) assert.equal(readFileSync(join(path, file), "utf8"), file);
  assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
});

for (const replace of ["root", "descendant"] as const) {
  test(`a ${replace} replaced at the pre-move occupancy check stays in the checkout`, async (t) => {
    const events = sweepEvents(t);
    const held = tempDir("sweep-original-");
    put(held, "external", "external bytes");
    let listings = 0;
    const { path, manager, lease } = await fixture(cwd => {
      if (listings === 2) {
        if (replace === "root") {
          renameSync(join(cwd, "dist"), join(held, "original"));
          put(cwd, "dist/data", "replacement bytes");
        } else {
          renameSync(join(cwd, "dist/sub/data"), join(held, "original"));
          symlinkSync(join(held, "external"), join(cwd, "dist/sub/data"));
        }
      }
      return [];
    }, {
      inventoryGit: async (args, cwd) => {
        const result = await isolatedGit(args, cwd);
        if (args.includes("--ignored")) listings++;
        return result;
      },
    });
    put(path, "dist/sub/data", "original bytes");
    const root = statSync(join(path, "dist"));
    const result = await manager.release(lease);
    assert.equal(result.outcome, "outcomeUnknown");
    const slot = manager.store.slot(lease.slotId);
    assert.equal(slot?.state, "quarantined");
    assert.equal(slot.activeLeaseId, lease.leaseId);
    if (replace === "root") {
      assert.match(result.reason, /Sweep source changed: dist/);
      assert.equal(slot.quarantineCategory, "observation");
      assert.equal(readFileSync(join(path, "dist/data"), "utf8"), "replacement bytes");
    } else {
      assert.match(result.reason, /Symlink escapes checkout: dist\/sub\/data/);
      assert.equal(slot.quarantineCategory, "state");
      assert.equal(statSync(join(path, "dist")).ino, root.ino);
      assert.equal(statSync(join(path, "dist")).mtimeMs, root.mtimeMs);
      assert.equal(readlinkSync(join(path, "dist/sub/data")), join(held, "external"));
      assert.equal(readFileSync(join(held, "original"), "utf8"), "original bytes");
      assert.equal(readFileSync(join(held, "external"), "utf8"), "external bytes");
    }
    assert.equal(events.length, 1);
    const evidence = join(dirname(dirname(path)), ".ignored-evidence");
    const batches = readdirSync(evidence);
    assert.equal(batches.length, 1);
    const batch = join(evidence, batches[0]!);
    assert.deepEqual(readdirSync(batch), []);
    assert.deepEqual(JSON.parse(events[0]!.detail), {
      reportOnly: false, evidence: batch, status: "incomplete", candidateCount: 1, count: 0, entries: [],
    });
  });
}

test("an indirect source parent before rename quarantines the returning lease and preserves zero entries", async (t) => {
  const events = sweepEvents(t);
  let ignoredListings = 0;
  const { path, manager, lease } = await fixture(cwd => {
    if (ignoredListings === 2) {
      // The pre-move occupancy callback runs after the inventory and inode rechecks.
      const parent = join(cwd, "apps/ui");
      renameSync(parent, join(cwd, "apps/original-ui"));
      symlinkSync("../node_modules/alternate-ui", parent, "dir");
    }
    return [];
  }, {
    inventoryGit: async (args, cwd) => {
      const result = await isolatedGit(args, cwd);
      if (args.includes("--ignored")) ignoredListings++;
      return result;
    },
  });
  put(path, "apps/ui/dist/data", "original bytes");
  put(path, "node_modules/alternate-ui/dist/data", "alternate bytes");
  const returned = await manager.release(lease);
  assert.equal(returned.outcome, "outcomeUnknown");
  assert.match(returned.reason, /Changed parent before moving apps\/ui\/dist/);
  const slot = manager.store.slot(lease.slotId);
  assert.equal(slot?.state, "quarantined");
  assert.equal(slot.quarantineCategory, "state");
  assert.equal(slot.activeLeaseId, lease.leaseId);
  assert.equal(readFileSync(join(path, "apps/original-ui/dist/data"), "utf8"), "original bytes");
  assert.equal(readlinkSync(join(path, "apps/ui")), "../node_modules/alternate-ui");
  assert.equal(readFileSync(join(path, "apps/ui/dist/data"), "utf8"), "alternate bytes");

  const evidence = join(dirname(dirname(path)), ".ignored-evidence");
  const batches = readdirSync(evidence);
  assert.equal(batches.length, 1);
  const batch = join(evidence, batches[0]!);
  assert.equal(existsSync(join(batch, "apps/ui/dist")), false);
  assert.equal(events.length, 1);
  assert.deepEqual(JSON.parse(events[0]!.detail), {
    reportOnly: false, evidence: batch, status: "incomplete", candidateCount: 1, count: 0, entries: [],
  });
});

for (const visits of [250_000, 250_001]) {
  test(`filesystem inventory at ${visits} visits with time held below the deadline`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    let completed = 0;
    const { path, manager, lease } = await fixture(undefined, {
      createBudget: () => {
        const visit = createSweepBudget();
        // One directory with one file costs five visits: classify, size both
        // entries, and revalidate both. Exercise the real counter up to that boundary.
        const countedVisit = () => { visit(); completed++; };
        for (let i = 0; i < visits - 5; i++) countedVisit();
        return countedVisit;
      },
    });
    put(path, "dist/file", "budget fixture");
    const result = await manager.release(lease);
    assert.equal(completed, 250_000);
    const root = join(dirname(dirname(path)), ".ignored-evidence");
    const slot = manager.store.slot(lease.slotId);
    if (visits === 250_000) {
      assert.equal(result.outcome, "released");
      assert.equal(slot?.state, "available");
      assert.equal(existsSync(join(path, "dist/file")), false);
      const [batch] = readdirSync(root);
      assert.equal(readFileSync(join(root, batch!, "dist/file"), "utf8"), "budget fixture");
    } else {
      assert.equal(result.outcome, "outcomeUnknown");
      assert.match(result.reason, /Ignored entry inventory exceeded its observation budget/);
      assert.equal(slot?.state, "quarantined");
      assert.equal(slot.quarantineCategory, "observation");
      assert.equal(slot.activeLeaseId, lease.leaseId);
      assert.equal(readFileSync(join(path, "dist/file"), "utf8"), "budget fixture");
      assert.equal(existsSync(root), false);
    }
  });
}

// A check that runs a package install leaves a tree of mostly regular files. Spend the
// real counter down to a small headroom: the sweep must fit by charging only the
// install's directories and links, so the file count cannot exhaust the budget.
function headroomBudget(headroom: number) {
  return () => {
    const visit = createSweepBudget();
    for (let i = 0; i < 250_000 - headroom; i++) visit();
    return visit;
  };
}

function installPackages(path: string, root: string, packages: number, filesPerPackage: number) {
  for (let p = 0; p < packages; p++) {
    const lib = join(path, root, `pkg-${p}`, "lib");
    mkdirSync(lib, { recursive: true });
    for (let f = 0; f < filesPerPackage; f++) writeFileSync(join(lib, `file-${f}.js`), `module.exports = ${f};`);
  }
  mkdirSync(join(path, root, ".bin"), { recursive: true });
  symlinkSync("../pkg-0/lib/file-0.js", join(path, root, ".bin/pkg-0"));
}

test("a large installed dependency tree is bounded by its directories and links, not its files", async () => {
  // 3,000 installed files under roughly 40 directories and links. Before the fix each file
  // cost a visit in every pass, so the release quarantined with the files in place.
  const { path, manager, lease, acquire } = await fixture(undefined, { createBudget: headroomBudget(400) });
  installPackages(path, "node_modules", 6, 250);
  installPackages(path, "apps/ui/node_modules", 6, 250);
  put(path, "dist/stale", "check output");
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  assert.equal(manager.store.slot(lease.slotId)?.state, "available");
  for (const root of ["node_modules", "apps/ui/node_modules"]) {
    assert.equal(readFileSync(join(path, root, "pkg-5/lib/file-249.js"), "utf8"), "module.exports = 249;");
    assert.equal(readFileSync(join(path, root, ".bin/pkg-0"), "utf8"), "module.exports = 0;");
  }
  assert.equal(existsSync(join(path, "dist/stale")), false);
  const evidence = join(dirname(dirname(path)), ".ignored-evidence");
  const [batch] = readdirSync(evidence);
  assert.equal(readFileSync(join(evidence, batch!, "dist/stale"), "utf8"), "check output");
  const check = await acquire("check");
  assert.equal(check.outcome, "acquired", JSON.stringify(check));
  assert.equal(check.lease.slotId, lease.slotId);
  assert.equal(readFileSync(join(path, "node_modules/pkg-3/lib/file-100.js"), "utf8"), "module.exports = 100;");
  assert.deepEqual(await manager.release(check.lease), { outcome: "released" });
});

test("an escaping link deep inside a large install still quarantines with every file in place", async () => {
  // Distinct from the shallow escaping-link test: this link sits below thousands of files that
  // must not exhaust the headroom first, so the safety check is still reached at depth.
  const { path, manager, lease } = await fixture(undefined, { createBudget: headroomBudget(400) });
  const outside = tempDir("outside-deep-package-");
  put(outside, "index.js", "external package bytes");
  installPackages(path, "node_modules", 6, 250);
  symlinkSync(outside, join(path, "node_modules/pkg-4/lib/escape"));
  put(path, "dist/stale", "check output");
  const result = await manager.release(lease);
  assert.equal(result.outcome, "outcomeUnknown");
  assert.match(result.reason, /escapes checkout: node_modules\/pkg-4\/lib\/escape/);
  const slot = manager.store.slot(lease.slotId);
  assert.equal(slot?.state, "quarantined");
  assert.equal(slot.quarantineCategory, "state");
  assert.equal(slot.activeLeaseId, lease.leaseId);
  assert.equal(readlinkSync(join(path, "node_modules/pkg-4/lib/escape")), outside);
  assert.equal(readFileSync(join(path, "node_modules/pkg-5/lib/file-249.js"), "utf8"), "module.exports = 249;");
  assert.equal(readFileSync(join(path, "dist/stale"), "utf8"), "check output");
  assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
});

test("a deadline crossed while the post-reset sweep reads the last kept directory quarantines with nothing to move", async (t) => {
  // Return sweeps before reset, then again after it. The post-reset pass has no
  // collision scan and nothing to move, and that read's regular files cost no visit,
  // so the deadline must still be checked once the enumeration itself returns.
  const { path, manager, lease } = await fixture();
  installPackages(path, "node_modules", 1, 50);
  rmSync(join(path, "node_modules/.bin"), { recursive: true });
  const realNow = Date.now;
  let reads = 0;
  let crossed = false;
  const readdir = fsPromises.readdir;
  t.mock.method(fsPromises, "readdir", async (...args: Parameters<typeof readdir>) => {
    const names = await readdir(...args);
    if (String(args[0]).endsWith("/node_modules/pkg-0/lib") && ++reads === 2) {
      crossed = true;
      // The clock passes the 30-second deadline once, during this read.
      const skew = 31_000;
      let clock = 0;
      t.mock.method(Date, "now", () => realNow() + (clock++ === 0 ? skew : 0));
    }
    return names;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const result = await manager.release(lease);
  assert.equal(crossed, true);
  assert.equal(reads, 2);
  assert.equal(result.outcome, "outcomeUnknown", JSON.stringify(result));
  assert.match(result.reason, /Ignored entry inventory exceeded its observation budget/);
  const slot = manager.store.slot(lease.slotId);
  assert.equal(slot?.state, "quarantined");
  assert.equal(slot.quarantineCategory, "observation");
  assert.equal(slot.activeLeaseId, lease.leaseId);
  assert.equal(readFileSync(join(path, "node_modules/pkg-0/lib/file-49.js"), "utf8"), "module.exports = 49;");
  assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
});

test("an install with more directories than the budget allows still quarantines as an observation", async () => {
  // Distinct from the 250,000-visit boundary test, which spends visits on moved debris: here
  // only a kept root's directories remain chargeable, so the bound still holds for installs.
  const { path, manager, lease } = await fixture(undefined, { createBudget: headroomBudget(40) });
  for (let d = 0; d < 60; d++) mkdirSync(join(path, "node_modules", `pkg-${d}`), { recursive: true });
  put(path, "dist/stale", "check output");
  const result = await manager.release(lease);
  assert.equal(result.outcome, "outcomeUnknown");
  assert.match(result.reason, /Ignored entry inventory exceeded its observation budget/);
  const slot = manager.store.slot(lease.slotId);
  assert.equal(slot?.state, "quarantined");
  assert.equal(slot.quarantineCategory, "observation");
  assert.equal(slot.activeLeaseId, lease.leaseId);
  assert.equal(existsSync(join(path, "node_modules/pkg-59")), true);
  assert.equal(readFileSync(join(path, "dist/stale"), "utf8"), "check output");
  assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
});

test("an incomplete tracked-marker query leaves both dependency and debris intact", async () => {
  let inventory = "";
  const { path, manager, lease } = await fixture(undefined, {
    inventoryGit: async (args, cwd) => {
      const result = await isolatedGit(args, cwd);
      if (args.includes("--ignored")) inventory = result.stdout;
      return args[0] === "ls-tree" ? { ...result, stdout: "", overflowed: true } : result;
    },
  });
  put(path, "node_modules/pkg/index.js", "installed package");
  put(path, "dist/output", "generated output");
  const result = await manager.release(lease);
  assert.equal(result.outcome, "outcomeUnknown");
  assert.match(result.reason, /Incomplete git ls-tree inventory/);
  assert.ok(inventory.split("\0").includes("node_modules/"));
  assert.ok(inventory.split("\0").includes("dist/"));
  const slot = manager.store.slot(lease.slotId);
  assert.equal(slot?.state, "quarantined");
  assert.equal(slot.quarantineCategory, "observation");
  assert.equal(slot.activeLeaseId, lease.leaseId);
  assert.equal(readFileSync(join(path, "node_modules/pkg/index.js"), "utf8"), "installed package");
  assert.equal(readFileSync(join(path, "dist/output"), "utf8"), "generated output");
  assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
});

test("a regular file named node_modules is swept beside a tracked package.json", async () => {
  const { origin, path, lease, manager, acquire } = await fixture();
  put(origin, ".gitignore", readFileSync(join(origin, ".gitignore"), "utf8").replace("node_modules/", "node_modules"));
  gitIn(origin, "commit", "-qam", "ignore both dependency files and directories");
  const target = gitIn(origin, "rev-parse", "HEAD");
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  put(path, "node_modules", "unexpected regular file");
  assert.equal(gitIn(path, "ls-files", "--error-unmatch", "package.json"), "package.json");
  const check = await acquire("check", target);
  assert.equal(check.outcome, "acquired");
  assert.equal(check.lease.slotId, lease.slotId);
  assert.equal(existsSync(join(path, "node_modules")), false);
  const root = join(dirname(dirname(path)), ".ignored-evidence");
  const [batch] = readdirSync(root);
  assert.equal(readFileSync(join(root, batch!, "node_modules"), "utf8"), "unexpected regular file");
  assert.deepEqual(await manager.release(check.lease), { outcome: "released" });
  assert.equal(manager.store.slot(lease.slotId)?.state, "available");
});

test("a declared dependency root inside an ignored nested repository keeps only the declared subtree", async () => {
  const { manager, lease, path, acquire } = await fixture();
  const nested = join(path, "cache/nested");
  put(nested, "deps/installed", "installed bytes");
  put(nested, "README", "nested history");
  put(nested, "diagnostic.log", "local output");
  gitIn(nested, "init", "-q");
  gitIn(nested, "add", "README");
  gitIn(nested, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "nested commit");
  const nestedHead = gitIn(nested, "rev-parse", "HEAD");
  const nestedGitInode = statSync(join(nested, ".git")).ino;
  const slotGit = readFileSync(join(path, ".git"));

  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  assert.deepEqual(readdirSync(nested), ["deps"]);
  assert.equal(readFileSync(join(nested, "deps/installed"), "utf8"), "installed bytes");
  const evidence = join(dirname(dirname(path)), ".ignored-evidence");
  const batches = readdirSync(evidence);
  assert.equal(batches.length, 1);
  const saved = join(evidence, batches[0]!, "cache/nested");
  assert.equal(statSync(join(saved, ".git")).ino, nestedGitInode);
  assert.equal(gitIn(saved, "rev-parse", "HEAD"), nestedHead);
  assert.equal(readFileSync(join(saved, "README"), "utf8"), "nested history");
  assert.equal(readFileSync(join(saved, "diagnostic.log"), "utf8"), "local output");
  assert.equal(existsSync(join(saved, "deps")), false);
  assert.deepEqual(readFileSync(join(path, ".git")), slotGit);
  const check = await acquire("check");
  assert.equal(check.outcome, "acquired");
  assert.equal(check.lease.slotId, lease.slotId);
  assert.deepEqual(await manager.release(check.lease), { outcome: "released" });
});

test("splitting an ignored directory refuses escaping nested Git metadata before any move", async () => {
  const { manager, lease, path } = await fixture();
  const nested = join(path, "cache/nested");
  put(nested, "deps/installed");
  put(nested, "diagnostic.log");
  const outside = tempDir("external-git-metadata-");
  put(outside, "HEAD", "external bytes");
  symlinkSync(outside, join(nested, ".git"));
  const held = await manager.release(lease);
  assert.equal(held.outcome, "outcomeUnknown");
  assert.match(held.reason, /Symlink escapes checkout: cache\/nested\/\.git/);
  assert.equal(manager.store.slot(lease.slotId)?.quarantineCategory, "state");
  assert.equal(readFileSync(join(nested, "deps/installed"), "utf8"), "deps/installed");
  assert.equal(readFileSync(join(nested, "diagnostic.log"), "utf8"), "diagnostic.log");
  assert.equal(readFileSync(join(outside, "HEAD"), "utf8"), "external bytes");
  assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
});

test("the slot's own Git metadata is refused if reported by the ignored listing", async () => {
  const { manager, lease, path } = await fixture(undefined, {
    inventoryGit: async (args, cwd) => {
      const listed = await isolatedGit(args, cwd);
      return args.includes("--ignored") ? { ...listed, stdout: ".git\0" } : listed;
    },
  });
  const registration = readFileSync(join(path, ".git"));
  const held = await manager.release(lease);
  assert.equal(held.outcome, "outcomeUnknown");
  assert.match(held.reason, /Unexpected path in ignored inventory/);
  assert.equal(manager.store.slot(lease.slotId)?.quarantineCategory, "observation");
  assert.deepEqual(readFileSync(join(path, ".git")), registration);
  assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
});

for (const mode of ["flag off", "report-only"] as const) {
  test("reconciliation retains expired evidence with " + mode, async (t) => {
    const previous = process.env.MISSION_WORKTREE_CLEANUP_PREVIEW;
    t.after(() => {
      if (previous === undefined) delete process.env.MISSION_WORKTREE_CLEANUP_PREVIEW;
      else process.env.MISSION_WORKTREE_CLEANUP_PREVIEW = previous;
    });
    process.env.MISSION_WORKTREE_CLEANUP_PREVIEW = mode === "flag off" ? "enforce" : "report-only";
    if (mode === "flag off") overrideFeatureFlag(t, POOLED_SWEEP_FLAG_ID, false);
    const { path, manager, lease } = await fixture();
    assert.deepEqual(await manager.release(lease), { outcome: "released" });
    const expired = join(dirname(dirname(path)), ".ignored-evidence", "1000000000000-00000000-0000-4000-8000-000000000000");
    put(expired, "dist/data", "retained bytes");
    await manager.reconcile();
    assert.equal(readFileSync(join(expired, "dist/data"), "utf8"), "retained bytes");
    assert.equal(manager.store.slot(lease.slotId)?.state, "available");
  });
}

test("a tracked Gemfile keeps vendor/bundle when Git collapses the ignored vendor directory", async () => {
  const { origin, path, manager, lease, acquire } = await fixture();
  put(origin, "Gemfile");
  put(origin, ".gitignore", readFileSync(join(origin, ".gitignore"), "utf8") + "vendor/\n");
  gitIn(origin, "add", "Gemfile", ".gitignore");
  gitIn(origin, "commit", "-qm", "track Ruby project and ignore vendor");
  const target = gitIn(origin, "rev-parse", "HEAD");
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  put(path, "vendor/bundle/gems/installed", "installed gem");
  put(path, "vendor/output/stale", "generated output");
  const listing = gitIn(path, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory");
  assert.ok(listing.split("\n").includes("vendor/"), listing);

  const check = await acquire("check", target);
  assert.equal(check.outcome, "acquired");
  assert.equal(check.lease.slotId, lease.slotId);
  assert.deepEqual(readdirSync(join(path, "vendor")), ["bundle"]);
  assert.equal(readFileSync(join(path, "vendor/bundle/gems/installed"), "utf8"), "installed gem");
  const evidence = join(dirname(dirname(path)), ".ignored-evidence");
  const [batch] = readdirSync(evidence);
  assert.equal(readFileSync(join(evidence, batch!, "vendor/output/stale"), "utf8"), "generated output");
  assert.deepEqual(await manager.release(check.lease), { outcome: "released" });
  assert.equal(manager.store.slot(lease.slotId)?.state, "available");
});

test("a kept dependency symlink retains its ignored target while siblings move to evidence", async () => {
  const { origin, path, manager, lease, acquire } = await fixture();
  put(origin, ".gitignore", readFileSync(join(origin, ".gitignore"), "utf8") + "/node_modules\n");
  gitIn(origin, "commit", "-qam", "ignore the dependency link");
  const target = gitIn(origin, "rev-parse", "HEAD");
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  put(path, ".local/packages/index.js", "installed dependency");
  put(path, ".local/stale", "generated output");
  symlinkSync(".local/packages", join(path, "node_modules"));
  const installed = statSync(join(path, "node_modules/index.js")).ino;
  const result = await acquire("check", target);
  assert.equal(result.outcome, "acquired", JSON.stringify(result));
  assert.equal(result.lease.slotId, lease.slotId);
  assert.equal(readFileSync(join(path, "node_modules/index.js"), "utf8"), "installed dependency");
  assert.equal(statSync(join(path, ".local/packages/index.js")).ino, installed);
  assert.equal(existsSync(join(path, ".local/stale")), false);
  const evidence = join(dirname(dirname(path)), ".ignored-evidence");
  const [batch] = readdirSync(evidence);
  assert.deepEqual(readdirSync(join(evidence, batch!, ".local")), ["stale"]);
  assert.equal(readFileSync(join(evidence, batch!, ".local/stale"), "utf8"), "generated output");
  assert.deepEqual(await manager.release(result.lease), { outcome: "released" });
});

test("the incoming commit adds and removes the workspace dependency marker across check acquisitions", async () => {
  const file = "apps/new/node_modules/dep/index.js";
  const inventories: { head: string; installed: boolean }[] = [];
  const { origin, path, manager, lease, acquire } = await fixture(undefined, {
    inventoryGit: async (args, cwd) => {
      if (args.includes("--ignored")) inventories.push({ head: gitIn(cwd, "rev-parse", "HEAD"), installed: existsSync(join(cwd, file)) });
      return isolatedGit(args, cwd);
    },
  });
  const withoutMarker = gitIn(path, "rev-parse", "HEAD");
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  put(origin, "apps/new/package.json", "{}");
  gitIn(origin, "add", "apps/new/package.json");
  gitIn(origin, "commit", "-qm", "add workspace marker");
  const withMarker = gitIn(origin, "rev-parse", "HEAD");
  gitIn(path, "fetch", "-q", "origin");
  put(path, file, "installed bytes");
  const inode = statSync(join(path, file)).ino;
  assert.equal(existsSync(join(path, "apps/new/package.json")), false);
  const added = await acquire("check", withMarker);
  assert.equal(added.outcome, "acquired", JSON.stringify(added));
  assert.equal(added.lease.slotId, lease.slotId);
  assert.equal(statSync(join(path, file)).ino, inode);
  assert.deepEqual(await manager.release(added.lease), { outcome: "released" });
  assert.equal(gitIn(path, "rev-parse", "HEAD"), withMarker);
  const evidence = join(dirname(dirname(path)), ".ignored-evidence");
  assert.equal(existsSync(evidence), false);
  inventories.length = 0;
  const removed = await acquire("check", withoutMarker);
  assert.equal(removed.outcome, "acquired", JSON.stringify(removed));
  assert.equal(removed.lease.slotId, lease.slotId);
  assert.deepEqual(inventories[0], { head: withMarker, installed: true });
  assert.ok(inventories.some(scan => scan.head === withMarker && !scan.installed), "the package moved while the outgoing marker was still checked out");
  assert.equal(existsSync(join(path, file)), false);
  const [batch] = readdirSync(evidence);
  assert.equal(statSync(join(evidence, batch!, file)).ino, inode);
  assert.equal(readFileSync(join(evidence, batch!, file), "utf8"), "installed bytes");
  assert.deepEqual(await manager.release(removed.lease), { outcome: "released" });
});

for (const elapsed of [30_000, 30_001]) {
  test(`filesystem observation at exactly ${elapsed} ms with a small inventory`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { path, manager, lease } = await fixture(undefined, {
      createBudget: () => {
        const visit = createSweepBudget();
        t.mock.timers.tick(elapsed);
        return visit;
      },
    });
    put(path, "dist/output", "boundary bytes");
    const result = await manager.release(lease);
    const evidence = join(dirname(dirname(path)), ".ignored-evidence");
    if (elapsed === 30_000) {
      assert.deepEqual(result, { outcome: "released" });
      const [batch] = readdirSync(evidence);
      assert.equal(readFileSync(join(evidence, batch!, "dist/output"), "utf8"), "boundary bytes");
    } else {
      assert.equal(result.outcome, "outcomeUnknown");
      assert.match(result.reason, /exceeded its observation budget/);
      assert.equal(manager.store.slot(lease.slotId)?.quarantineCategory, "observation");
      assert.equal(readFileSync(join(path, "dist/output"), "utf8"), "boundary bytes");
      assert.equal(existsSync(evidence), false);
    }
  });
}

test("an indirect evidence directory refuses return before creating a batch or moving debris", async () => {
  const { path, manager, lease } = await fixture();
  const outside = tempDir("indirect-evidence-");
  symlinkSync(outside, join(dirname(dirname(path)), ".ignored-evidence"));
  put(path, "dist/output", "local bytes");
  const result = await manager.release(lease);
  assert.equal(result.outcome, "outcomeUnknown");
  assert.match(result.reason, /Indirect evidence directory/);
  const slot = manager.store.slot(lease.slotId);
  assert.equal(slot?.state, "quarantined");
  assert.equal(slot.quarantineCategory, "observation");
  assert.equal(readFileSync(join(path, "dist/output"), "utf8"), "local bytes");
  assert.deepEqual(readdirSync(outside), []);
});

test("a declared dependency symlink keeps intermediate links and directories needed for traversal", async () => {
  const { path, manager, lease } = await fixture();
  put(path, "dist/installed/file", "installed bytes");
  put(path, ".local/hop/stale", "stale bytes");
  symlinkSync("../dist/installed", join(path, ".local/packages"));
  mkdirSync(join(path, "cache/workspace"), { recursive: true });
  symlinkSync("../../.local/hop/../packages", join(path, "cache/workspace/deps"));
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  assert.equal(readFileSync(join(path, "cache/workspace/deps/file"), "utf8"), "installed bytes");
  assert.deepEqual(readdirSync(join(path, ".local/hop")), []);
  const root = join(dirname(dirname(path)), ".ignored-evidence");
  const [batch] = readdirSync(root);
  assert.equal(readFileSync(join(root, batch!, ".local/hop/stale"), "utf8"), "stale bytes");
});

test("links inside installed packages keep their in-checkout targets and sweep unrelated siblings", async () => {
  const { path, manager, lease, acquire } = await fixture();
  const scope = join(path, "node_modules/@workspace");
  mkdirSync(scope, { recursive: true });
  put(path, ".local/store/pkg/index.js", "installed package");
  put(path, ".pipeline/peer/index.js", "installed peer");
  put(path, ".local/store/stale", "local output");
  put(path, ".pipeline/stale", "pipeline output");
  symlinkSync("../../.local/store/pkg", join(scope, "pkg"));
  symlinkSync("../../../.pipeline/peer", join(path, ".local/store/pkg/peer"));
  symlinkSync("../../.local/store/pkg", join(path, ".pipeline/peer/pkg"));
  const inode = statSync(join(scope, "pkg/index.js")).ino;
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  const check = await acquire("check");
  assert.equal(check.outcome, "acquired", JSON.stringify(check));
  assert.equal(check.lease.slotId, lease.slotId);
  assert.equal(statSync(join(scope, "pkg/peer/pkg/index.js")).ino, inode);
  assert.equal(readFileSync(join(scope, "pkg/peer/index.js"), "utf8"), "installed peer");
  const evidence = join(dirname(dirname(path)), ".ignored-evidence");
  const [batch] = readdirSync(evidence);
  for (const [entry, bytes] of [[".local/store/stale", "local output"], [".pipeline/stale", "pipeline output"]] as const) {
    assert.equal(existsSync(join(path, entry)), false);
    assert.equal(readFileSync(join(evidence, batch!, entry), "utf8"), bytes);
  }
  assert.deepEqual(await manager.release(check.lease), { outcome: "released" });
});

for (const entry of ["node_modules", "node_modules/workspace"]) {
  test("a broken dependency link at " + entry + " refuses return before any rename", async () => {
    const { path, manager, lease } = await fixture();
    const link = join(path, entry);
    if (entry === "node_modules") {
      // Directory-only ignore rules do not match a symlink.
      const config = tempDir("broken-link-ignore-");
      put(config, "excludes", "/node_modules\n");
      gitIn(path, "config", "core.excludesFile", join(config, "excludes"));
    }
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync("missing-install", link);
    put(path, "dist/output", "preserve this output");
    const listed = gitIn(path, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory");
    assert.ok(listed.split("\n").includes(entry === "node_modules" ? "node_modules" : "node_modules/"), listed);
    const result = await manager.release(lease);
    assert.equal(result.outcome, "outcomeUnknown");
    assert.match(result.reason, /ENOENT/);
    const slot = manager.store.slot(lease.slotId);
    assert.equal(slot?.state, "quarantined");
    assert.equal(slot.quarantineCategory, "observation");
    assert.equal(readlinkSync(link), "missing-install");
    assert.equal(readFileSync(join(path, "dist/output"), "utf8"), "preserve this output");
    assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
  });
}

test("reconciliation preserves expired evidence behind an indirect evidence directory", async () => {
  const { path, manager, lease } = await fixture();
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  const outside = tempDir("indirect-prune-");
  const entry = "1000000000000-00000000-0000-4000-8000-000000000000/dist/output";
  put(outside, entry, "retained bytes");
  symlinkSync(outside, join(dirname(dirname(path)), ".ignored-evidence"));
  await manager.reconcile();
  assert.equal(readFileSync(join(outside, entry), "utf8"), "retained bytes");
  assert.equal(manager.store.slot(lease.slotId)?.state, "available");
});

test("links inside a partially tracked dependency directory survive an uncollapsed ignored listing", async () => {
  const { path, origin, manager, lease, acquire } = await fixture();
  mkdirSync(join(origin, "node_modules"));
  symlinkSync("../.local/pkg", join(origin, "node_modules/workspace"));
  gitIn(origin, "add", "-f", "node_modules/workspace");
  gitIn(origin, "commit", "-qm", "track installed workspace link");
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  put(path, ".local/pkg/index.js", "workspace bytes");
  put(path, ".local/stale", "build output");
  put(path, "node_modules/installed.js");
  const listed = gitIn(path, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory").split("\n");
  assert.ok(listed.includes("node_modules/installed.js"), listed.join("\n"));
  assert.ok(!listed.includes("node_modules/"));
  const check = await acquire("check", gitIn(origin, "rev-parse", "HEAD"));
  assert.equal(check.outcome, "acquired", JSON.stringify(check));
  assert.equal(check.lease.slotId, lease.slotId);
  assert.equal(readFileSync(join(path, "node_modules/workspace/index.js"), "utf8"), "workspace bytes");
  assert.equal(existsSync(join(path, ".local/stale")), false);
  assert.deepEqual(await manager.release(check.lease), { outcome: "released" });
});

for (const root of ["node_modules", "cache/work/deps"]) {
  test("a tracked package link in " + root + " keeps its backing package when Git lists only debris", async () => {
    const { path, origin, manager, lease, acquire } = await fixture();
    mkdirSync(join(origin, root), { recursive: true });
    const link = root + "/workspace";
    symlinkSync("../".repeat(root.split("/").length) + ".local/pkg", join(origin, link));
    gitIn(origin, "add", "-f", link);
    gitIn(origin, "commit", "-qm", "track only the workspace link");
    const target = gitIn(origin, "rev-parse", "HEAD");
    assert.deepEqual(await manager.release(lease), { outcome: "released" });
    assert.match(gitIn(path, "ls-tree", "HEAD", link), /^120000 blob /);
    put(path, ".local/pkg/index.js", "installed workspace");
    put(path, ".local/stale", "build output");
    assert.equal(gitIn(path, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory"), ".local/");
    const inode = statSync(join(path, link, "index.js")).ino;
    const check = await acquire("check", target);
    assert.equal(check.outcome, "acquired", JSON.stringify(check));
    assert.equal(check.lease.slotId, lease.slotId);
    assert.equal(statSync(join(path, link, "index.js")).ino, inode);
    assert.equal(readFileSync(join(path, link, "index.js"), "utf8"), "installed workspace");
    assert.equal(existsSync(join(path, ".local/stale")), false);
    const evidence = join(dirname(dirname(path)), ".ignored-evidence");
    const [batch] = readdirSync(evidence);
    assert.deepEqual(readdirSync(join(evidence, batch!, ".local")), ["stale"]);
    assert.equal(readFileSync(join(evidence, batch!, ".local/stale"), "utf8"), "build output");
    assert.deepEqual(await manager.release(check.lease), { outcome: "released" });
  });
}

test("an escaping package link inside node_modules quarantines before moving debris", async () => {
  const { path, manager, lease } = await fixture();
  const outside = tempDir("outside-package-");
  put(outside, "index.js", "external package bytes");
  mkdirSync(join(path, "node_modules"));
  symlinkSync(outside, join(path, "node_modules/workspace"));
  put(path, "dist/stale", "build output");
  const result = await manager.release(lease);
  assert.equal(result.outcome, "outcomeUnknown");
  assert.match(result.reason, /escapes checkout: node_modules\/workspace/);
  const slot = manager.store.slot(lease.slotId);
  assert.equal(slot?.state, "quarantined");
  assert.equal(slot.quarantineCategory, "state");
  assert.equal(slot.activeLeaseId, lease.leaseId);
  assert.equal(readlinkSync(join(path, "node_modules/workspace")), outside);
  assert.equal(readFileSync(join(outside, "index.js"), "utf8"), "external package bytes");
  assert.equal(readFileSync(join(path, "dist/stale"), "utf8"), "build output");
  assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
});

for (const indirect of [false, true]) {
  test("an incoming tracked dependency link preserves its installed package before reset" + (indirect ? " through a new tracked hop" : ""), async () => {
    const { origin, path, lease, manager, acquire } = await fixture();
    assert.deepEqual(await manager.release(lease), { outcome: "released" });
    const outgoing = gitIn(path, "rev-parse", "HEAD");
    mkdirSync(join(origin, "node_modules"));
    if (indirect) {
      mkdirSync(join(origin, "aliases"));
      symlinkSync("../.local/pkg", join(origin, "aliases/workspace"));
      gitIn(origin, "add", "aliases/workspace");
      mkdirSync(join(origin, ".local/pkg"), { recursive: true });
      symlinkSync("../../.pipeline/peer", join(origin, ".local/pkg/peer"));
      gitIn(origin, "add", "-f", ".local/pkg/peer");
      put(path, ".pipeline/peer/index.js", "installed peer");
    }
    symlinkSync(indirect ? "../aliases/workspace" : "../.local/pkg", join(origin, "node_modules/workspace"));
    gitIn(origin, "add", "-f", "node_modules/workspace");
    gitIn(origin, "commit", "-qm", "add workspace dependency link");
    gitIn(path, "fetch", "-q", "origin");
    const incoming = gitIn(origin, "rev-parse", "HEAD");
    put(path, ".local/pkg/index.js", "installed workspace");
    put(path, ".local/stale", "local output");
    const inode = statSync(join(path, ".local/pkg/index.js")).ino;
    assert.equal(gitIn(path, "rev-parse", "HEAD"), outgoing);
    assert.equal(existsSync(join(path, "node_modules")), false);
    const check = await acquire("check", incoming);
    assert.equal(check.outcome, "acquired", JSON.stringify(check));
    assert.equal(check.lease.slotId, lease.slotId);
    assert.equal(gitIn(path, "rev-parse", "HEAD"), incoming);
    const file = join(path, "node_modules/workspace/index.js");
    assert.equal(statSync(file).ino, inode);
    assert.equal(readFileSync(file, "utf8"), "installed workspace");
    if (indirect) assert.equal(readFileSync(join(path, "node_modules/workspace/peer/index.js"), "utf8"), "installed peer");
    assert.equal(existsSync(join(path, ".local/stale")), false);
    const evidence = join(dirname(dirname(path)), ".ignored-evidence");
    const [batch] = readdirSync(evidence);
    assert.deepEqual(readdirSync(join(evidence, batch!, ".local")), ["stale"]);
    assert.equal(readFileSync(join(evidence, batch!, ".local/stale"), "utf8"), "local output");
    assert.deepEqual(await manager.release(check.lease), { outcome: "released" });
  });
}

test("an incoming link to a tracked file keeps its traversal directories and sweeps their debris", async () => {
  const { origin, path, lease, manager, acquire } = await fixture();
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  mkdirSync(join(origin, "node_modules"));
  symlinkSync("../.local/hop/../../package.json", join(origin, "node_modules/workspace"));
  gitIn(origin, "add", "-f", "node_modules/workspace");
  gitIn(origin, "commit", "-qm", "link to the tracked package manifest");
  gitIn(path, "fetch", "-q", "origin");
  const debris = [".local/stale", ".local/hop/diagnostic"];
  for (const file of debris) put(path, file);
  const hop = statSync(join(path, ".local/hop")).ino;

  const check = await acquire("check", gitIn(origin, "rev-parse", "HEAD"));
  assert.equal(check.outcome, "acquired", JSON.stringify(check));
  assert.equal(check.lease.slotId, lease.slotId);
  assert.equal(readFileSync(join(path, "node_modules/workspace"), "utf8"), "package.json");
  assert.equal(statSync(join(path, ".local/hop")).ino, hop);
  const evidence = join(dirname(dirname(path)), ".ignored-evidence");
  const [batch] = readdirSync(evidence);
  for (const file of debris) {
    assert.equal(existsSync(join(path, file)), false);
    assert.equal(readFileSync(join(evidence, batch!, file), "utf8"), file);
  }
  assert.deepEqual(await manager.release(check.lease), { outcome: "released" });
});

for (const hops of [40, 41]) {
  test(`incoming tracked-link hop limit during check acquisition: ${hops} links`, async () => {
    const { origin, path, lease, manager, acquire } = await fixture();
    assert.deepEqual(await manager.release(lease), { outcome: "released" });
    const outgoing = gitIn(path, "rev-parse", "HEAD");

    // The package link is hop one. All subsequent links exist only in the incoming tree.
    mkdirSync(join(origin, "node_modules"));
    mkdirSync(join(origin, "aliases"));
    symlinkSync("../aliases/hop-2", join(origin, "node_modules/workspace"));
    for (let hop = 2; hop <= hops; hop++) {
      symlinkSync(hop === hops ? "../.local/pkg" : `hop-${hop + 1}`, join(origin, `aliases/hop-${hop}`));
    }
    gitIn(origin, "add", "-f", "node_modules/workspace", "aliases");
    gitIn(origin, "commit", "-qm", "add incoming package link chain");
    gitIn(path, "fetch", "-q", "origin");
    const incoming = gitIn(origin, "rev-parse", "HEAD");
    put(path, ".local/pkg/index.js", "installed package");
    const inode = statSync(join(path, ".local/pkg/index.js")).ino;
    put(path, ".local/stale", "outgoing debris");
    // The incoming Git tree can be resolved one blob at a time even on hosts
    // where opening a 40-link chain in a single filesystem lookup hits ELOOP.
    let hostCanOpenChain = true;
    if (hops === 40) {
      put(origin, ".local/pkg/index.js", "origin probe");
      try {
        assert.equal(readFileSync(join(origin, "node_modules/workspace/index.js"), "utf8"), "origin probe");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ELOOP") throw error;
        hostCanOpenChain = false;
      }
    }
    const result = await acquire("check", incoming);
    if (hops === 40) {
      assert.equal(gitIn(path, "rev-parse", "HEAD"), incoming);
      const installed = join(path, "aliases/hop-40/index.js");
      assert.equal(readFileSync(installed, "utf8"), "installed package");
      assert.equal(statSync(installed).ino, inode);
      assert.equal(existsSync(join(path, ".local/stale")), false);
      if (hostCanOpenChain) {
        assert.equal(result.outcome, "acquired", JSON.stringify(result));
        assert.equal(result.lease.slotId, lease.slotId);
        assert.equal(readFileSync(join(path, "node_modules/workspace/index.js"), "utf8"), "installed package");
        assert.deepEqual(await manager.release(result.lease), { outcome: "released" });
      } else {
        assert.equal(result.outcome, "outcomeUnknown", JSON.stringify(result));
        assert.match(result.reason, /ELOOP.*node_modules\/workspace/);
        const slot = manager.store.slot(lease.slotId);
        assert.equal(slot?.state, "quarantined");
        assert.equal(slot.quarantineCategory, "observation");
        assert.equal(slot.activeLeaseId, null);
      }
    } else {
      assert.equal(result.outcome, "outcomeUnknown", JSON.stringify(result));
      assert.match(result.reason, /Cannot resolve dependency link: aliases\/hop-41/);
      const slot = manager.store.slot(lease.slotId);
      assert.equal(slot?.state, "quarantined");
      assert.equal(slot.quarantineCategory, "observation");
      assert.equal(gitIn(path, "rev-parse", "HEAD"), outgoing);
      assert.equal(readFileSync(join(path, ".local/pkg/index.js"), "utf8"), "installed package");
      assert.equal(readFileSync(join(path, ".local/stale"), "utf8"), "outgoing debris");
      assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
    }
  });
}

test("an escaping installed link quarantines when Git lists only its kept root", async () => {
  const { path, lease, manager } = await fixture();
  const outside = tempDir("only-kept-root-");
  put(outside, "index.js", "external bytes");
  mkdirSync(join(path, "node_modules"));
  symlinkSync(outside, join(path, "node_modules/workspace"));
  assert.equal(gitIn(path, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory"), "node_modules/");
  const result = await manager.release(lease);
  assert.equal(result.outcome, "outcomeUnknown");
  assert.match(result.reason, /escapes checkout/);
  assert.equal(manager.store.slot(lease.slotId)?.quarantineCategory, "state");
  assert.equal(readlinkSync(join(path, "node_modules/workspace")), outside);
  assert.equal(readFileSync(join(outside, "index.js"), "utf8"), "external bytes");
  assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
});

test("an unterminated real Git ignored listing refuses acquisition before reset", async () => {
  let truncate = false;
  let original = "";
  const { path, lease, manager, acquire } = await fixture(undefined, {
    inventoryGit: async (args, cwd) => {
      const result = await isolatedGit(args, cwd);
      if (!truncate || !args.includes("--ignored")) return result;
      original = result.stdout;
      assert.equal(result.code, 0);
      assert.equal(result.stderr, "");
      return { ...result, stdout: result.stdout.slice(0, -1) };
    },
  });
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  put(path, "dist/stale", "preserve these bytes");
  truncate = true;
  const outgoing = gitIn(path, "rev-parse", "HEAD");
  const result = await acquire("check", gitIn(path, "rev-parse", "HEAD^"));
  assert.equal(original, "dist/\0");
  assert.equal(result.outcome, "outcomeUnknown");
  assert.match(result.reason, /Incomplete git ls-files inventory/);
  assert.equal(manager.store.slot(lease.slotId)?.quarantineCategory, "observation");
  assert.equal(gitIn(path, "rev-parse", "HEAD"), outgoing);
  assert.equal(readFileSync(join(path, "dist/stale"), "utf8"), "preserve these bytes");
  assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
});

for (const requiresAlias of [false, true]) {
  test(`incoming replacement of a linked package ancestor with required alias: ${requiresAlias}`, async () => {
    const { origin, path, manager, lease, acquire } = await fixture();
    put(path, ".local/pkg/tool", "installed");
    mkdirSync(join(path, "node_modules"));
    symlinkSync("../.local/pkg", join(path, "node_modules/ui"));
    const outgoing = gitIn(path, "rev-parse", "HEAD");
    put(origin, ".local", "tracked replacement");
    gitIn(origin, "add", ".local");
    if (requiresAlias) {
      mkdirSync(join(origin, "node_modules"));
      symlinkSync("ui", join(origin, "node_modules/required"));
      gitIn(origin, "add", "-f", "node_modules/required");
    }
    gitIn(origin, "commit", "-qm", "replace the package ancestor");
    const result = await manager.release(lease);
    const evidence = join(dirname(dirname(path)), ".ignored-evidence");
    if (requiresAlias) {
      assert.equal(result.outcome, "outcomeUnknown");
      assert.match(result.reason, /Incoming dependency link/);
      assert.equal(gitIn(path, "rev-parse", "HEAD"), outgoing);
      assert.equal(readFileSync(join(path, "node_modules/ui/tool"), "utf8"), "installed");
      assert.equal(existsSync(evidence), false);
      return;
    }
    assert.deepEqual(result, { outcome: "released" });
    const batches = readdirSync(evidence);
    assert.equal(batches.length, 1);
    assert.equal(readlinkSync(join(evidence, batches[0]!, "node_modules/ui")), "../.local/pkg");
    assert.equal(readFileSync(join(evidence, batches[0]!, "node_modules/ui/tool"), "utf8"), "installed");
    const next = await acquire("check", gitIn(origin, "rev-parse", "HEAD"));
    assert.equal(next.outcome, "acquired", JSON.stringify(next));
    assert.equal(next.lease.slotId, lease.slotId);
    assert.equal(readFileSync(join(path, ".local"), "utf8"), "tracked replacement");
    assert.deepEqual(await manager.release(next.lease), { outcome: "released" });
  });
}

test("selective reset rejects an archived omission under a tracked replacement before checkout", async () => {
  const { origin, path, manager, lease } = await fixture();
  put(path, "ordinary/tool", "omitted local bytes");
  put(origin, "ordinary", "incoming");
  gitIn(origin, "add", "ordinary");
  gitIn(origin, "commit", "-qm", "replace ordinary directory");
  const outgoing = gitIn(path, "rev-parse", "HEAD");
  const target = await manager.retentionReturnTarget(path);
  assert.ok(target);
  const result = await manager.release(lease, { retainedUnder: { ...target, omittedPaths: ["ordinary/tool"] } });
  assert.equal(result.outcome, "outcomeUnknown");
  assert.match(result.reason, /Reset would replace a dependency omitted from the archive/);
  assert.equal(gitIn(path, "rev-parse", "HEAD"), outgoing);
  assert.equal(readFileSync(join(path, "ordinary/tool"), "utf8"), "omitted local bytes");
  assert.equal(manager.store.slot(lease.slotId)?.activeLeaseId, lease.leaseId);
});

test("a broad preserve glob collapses unmatched siblings and keeps the matching dependency", async () => {
  const { path, manager, lease } = await fixture();
  for (let i = 0; i < 160; i++) put(path, `cache/output-${i}/generated`, String(i));
  put(path, "cache/workspace/deps/installed");
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  const evidence = join(dirname(dirname(path)), ".ignored-evidence");
  const [batch] = readdirSync(evidence);
  for (let i = 0; i < 160; i++) assert.equal(readFileSync(join(evidence, batch!, `cache/output-${i}/generated`), "utf8"), String(i));
  assert.equal(readFileSync(join(path, "cache/workspace/deps/installed"), "utf8"), "cache/workspace/deps/installed");
});

test("reset and archive retention use the slot filesystem's case comparison for install collisions", async () => {
  const { origin, path, manager, lease, acquire } = await fixture();
  const ignored = "node_modules/pkg/tool.js";
  const ordinary = "apps/ui/node_modules/pkg/tool.js";
  // A negated directory rule makes the workspace install ordinary at the
  // outgoing HEAD. Its tracked workspace marker still qualifies it for retention.
  put(origin, ".gitignore", readFileSync(join(origin, ".gitignore"), "utf8") + "!apps/ui/node_modules/\n");
  gitIn(origin, "commit", "-qam", "make the workspace install ordinary");
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  const next = await acquire("task", gitIn(origin, "rev-parse", "HEAD"));
  assert.equal(next.outcome, "acquired", JSON.stringify(next));
  assert.equal(next.lease.path, path);
  const files = [ignored, ordinary];
  for (const file of files) {
    put(path, file, "installed " + file);
    put(origin, file.replace("tool.js", "Tool.js"), "tracked " + file);
  }
  const insensitive = existsSync(join(path, ignored.replace("tool.js", "Tool.js")));
  gitIn(origin, "add", "-f", ...files.map(file => file.replace("tool.js", "Tool.js")));
  gitIn(origin, "commit", "-qm", "track the differently cased executables");
  const work = await collectNativeLocalWork(path, () => manager.retentionReturnTarget(path));
  assert.equal(work.kind, "files");
  assert.deepEqual(work.files.map(file => file.path), insensitive ? [ordinary] : []);
  assert.deepEqual(work.retainedUnder?.omittedPaths ?? [], insensitive ? [] : [ordinary]);
  assert.deepEqual(await manager.release(next.lease, { retainedUnder: work.retainedUnder }), { outcome: "released" });
  const evidence = join(dirname(dirname(path)), ".ignored-evidence");
  const batches = existsSync(evidence) ? readdirSync(evidence) : [];
  assert.equal(batches.length, insensitive ? 1 : 0);
  for (const file of files) {
    const saved = insensitive ? join(evidence, batches[0]!, file) : join(path, file);
    assert.equal(readFileSync(saved, "utf8"), "installed " + file);
    assert.equal(readFileSync(join(path, file.replace("tool.js", "Tool.js")), "utf8"), "tracked " + file);
  }
});

test("return archives ignored dependency entries the incoming tree would overwrite", async () => {
  const { origin, path, manager, lease, acquire } = await fixture();
  const before = ["node_modules/pkg/tool", "node_modules/from-file", "node_modules/from-dir/content"];
  for (const file of before) put(path, file, "installed " + file);
  put(path, "node_modules/pkg/sibling", "keep installed sibling");
  const inode = lstatSync(join(path, "node_modules/pkg/sibling")).ino;
  const after = ["node_modules/pkg/tool", "node_modules/from-file/child", "node_modules/from-dir"];
  for (const file of after) put(origin, file, "tracked " + file);
  gitIn(origin, "add", "-f", "node_modules");
  gitIn(origin, "commit", "-qm", "track paths previously owned by the install");
  const outgoing = gitIn(path, "rev-parse", "HEAD");
  process.env.MISSION_WORKTREE_CLEANUP_PREVIEW = "report-only";
  try {
    const result = await manager.release(lease);
    assert.equal(result.outcome, "refused");
    assert.match(result.reason, /deferred before reset/i);
    assert.equal(gitIn(path, "rev-parse", "HEAD"), outgoing);
    for (const file of before) assert.equal(readFileSync(join(path, file), "utf8"), "installed " + file);
    assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
  } finally {
    delete process.env.MISSION_WORKTREE_CLEANUP_PREVIEW;
  }
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  const root = join(dirname(dirname(path)), ".ignored-evidence");
  const [batch] = readdirSync(root);
  for (const file of before) assert.equal(readFileSync(join(root, batch!, file), "utf8"), "installed " + file);
  const check = await acquire("check", gitIn(origin, "rev-parse", "HEAD"));
  assert.equal(check.outcome, "acquired", JSON.stringify(check));
  assert.equal(check.lease.slotId, lease.slotId);
  for (const file of after) assert.equal(readFileSync(join(path, file), "utf8"), "tracked " + file);
  assert.equal(lstatSync(join(path, "node_modules/pkg/sibling")).ino, inode);
  assert.deepEqual(await manager.release(check.lease), { outcome: "released" });
});

test("an installed alias follows the retargeted tracked hop on check reuse", async () => {
  const { origin, path, lease, manager, acquire } = await fixture();
  symlinkSync(".local/old", join(origin, "workspace-link"));
  gitIn(origin, "add", "workspace-link");
  gitIn(origin, "commit", "-qm", "link outgoing workspace");
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  put(path, ".local/old/package", "previous");
  put(path, ".local/new/package", "incoming");
  const inode = statSync(join(path, ".local/new/package")).ino;
  mkdirSync(join(path, "node_modules"));
  symlinkSync("../workspace-link", join(path, "node_modules/ui"));
  assert.equal(readFileSync(join(path, "node_modules/ui/package"), "utf8"), "previous");
  rmSync(join(origin, "workspace-link"));
  symlinkSync(".local/new", join(origin, "workspace-link"));
  gitIn(origin, "commit", "-qam", "retarget workspace hop");
  gitIn(path, "fetch", "-q", "origin");
  const check = await acquire("check", gitIn(origin, "rev-parse", "HEAD"));
  assert.equal(check.outcome, "acquired", JSON.stringify(check));
  assert.equal(check.lease.slotId, lease.slotId);
  assert.equal(readFileSync(join(path, "node_modules/ui/package"), "utf8"), "incoming");
  assert.equal(statSync(join(path, "node_modules/ui/package")).ino, inode);
  const evidence = join(dirname(dirname(path)), ".ignored-evidence");
  const [batch] = readdirSync(evidence);
  assert.equal(readFileSync(join(evidence, batch!, ".local/old/package"), "utf8"), "previous");
  assert.deepEqual(await manager.release(check.lease), { outcome: "released" });
});

test("an installed alias survives its target moving to evidence before tracked replacement", async () => {
  const { origin, path, lease, manager } = await fixture();
  put(path, "node_modules/pkg/tool", "installed");
  mkdirSync(join(path, "node_modules/.bin"), { recursive: true });
  symlinkSync("../pkg/tool", join(path, "node_modules/.bin/tool"));
  const inode = lstatSync(join(path, "node_modules/.bin/tool")).ino;
  put(origin, "node_modules/pkg/tool", "tracked");
  gitIn(origin, "add", "-f", "node_modules/pkg/tool");
  gitIn(origin, "commit", "-qm", "track the tool backing an installed alias");
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  const evidence = join(dirname(dirname(path)), ".ignored-evidence");
  const [batch] = readdirSync(evidence);
  assert.equal(readFileSync(join(evidence, batch!, "node_modules/pkg/tool"), "utf8"), "installed");
  assert.equal(lstatSync(join(path, "node_modules/.bin/tool")).ino, inode);
  assert.equal(readFileSync(join(path, "node_modules/.bin/tool"), "utf8"), "tracked");
  assert.equal(manager.store.slot(lease.slotId)?.state, "available");
});

test("the final sweep refuses an unrelated missing alias target beside a planned replacement", async () => {
  let armed = false;
  const { origin, path, lease, manager } = await fixture(undefined, {
    inventoryGit: async (args, cwd) => {
      // Remove a second target only after the batch has preserved its sole candidate.
      if (armed && args.includes("--ignored") && !existsSync(join(cwd, "node_modules/pkg/tool"))) {
        armed = false;
        rmSync(join(cwd, "unchanged-tool"));
      }
      return isolatedGit(args, cwd);
    },
  });
  put(origin, "unchanged-tool", "tracked");
  gitIn(origin, "add", "unchanged-tool");
  gitIn(origin, "commit", "-qm", "track the independent target");
  gitIn(path, "fetch", "origin");
  gitIn(path, "checkout", "-q", "--detach", "origin/main");
  put(path, "node_modules/pkg/tool", "installed");
  mkdirSync(join(path, "node_modules/.bin"));
  symlinkSync("../pkg/tool", join(path, "node_modules/.bin/tool"));
  symlinkSync("../../unchanged-tool", join(path, "node_modules/.bin/other"));
  put(origin, "node_modules/pkg/tool", "replacement");
  gitIn(origin, "add", "-f", "node_modules/pkg/tool");
  gitIn(origin, "commit", "-qm", "track only the planned replacement");
  const outgoing = gitIn(path, "rev-parse", "HEAD");
  armed = true;
  const result = await manager.release(lease);
  assert.equal(armed, false);
  assert.equal(result.outcome, "outcomeUnknown");
  assert.match(result.reason, /ENOENT.*unchanged-tool/);
  assert.equal(gitIn(path, "rev-parse", "HEAD"), outgoing);
  assert.equal(manager.store.slot(lease.slotId)?.quarantineCategory, "observation");
  const evidence = join(dirname(dirname(path)), ".ignored-evidence");
  const [batch] = readdirSync(evidence);
  assert.equal(readFileSync(join(evidence, batch!, "node_modules/pkg/tool"), "utf8"), "installed");
});

test("a retargeted workspace link keeps the incoming package and sweeps the retired one", async () => {
  const { origin, path, lease, manager, acquire } = await fixture();
  const link = "node_modules/workspace";
  mkdirSync(join(origin, "node_modules"));
  symlinkSync("../.local/old", join(origin, link));
  gitIn(origin, "add", "-f", link);
  gitIn(origin, "commit", "-qm", "link old package");
  assert.deepEqual(await manager.release(lease), { outcome: "released" });
  put(path, ".local/old/index.js", "old workspace");
  put(path, ".local/new/index.js", "new workspace");
  rmSync(join(origin, link));
  symlinkSync("../.local/new", join(origin, link));
  put(origin, ".gitignore", readFileSync(join(origin, ".gitignore"), "utf8").replace(".local/\n", ".local/new/\n"));
  gitIn(origin, "commit", "-qam", "retarget workspace and stop ignoring its retired install");
  gitIn(path, "fetch", "-q", "origin");
  assert.equal(readFileSync(join(path, link, "index.js"), "utf8"), "old workspace");
  const check = await acquire("check", gitIn(origin, "rev-parse", "HEAD"));
  assert.equal(check.outcome, "acquired", JSON.stringify(check));
  assert.equal(readFileSync(join(path, link, "index.js"), "utf8"), "new workspace");
  assert.equal(existsSync(join(path, ".local/old")), false);
  const evidence = join(dirname(dirname(path)), ".ignored-evidence");
  const [batch] = readdirSync(evidence);
  assert.equal(readFileSync(join(evidence, batch!, ".local/old/index.js"), "utf8"), "old workspace");
  assert.deepEqual(await manager.release(check.lease), { outcome: "released" });
});

for (const phase of ["lease return", "check acquisition", "report-only return"]) {
  test(`${phase} preserves linked workspace output when reset stops ignoring the workspace`, async t => {
    const { origin, path, lease, manager, acquire } = await fixture();
    const originalRules = readFileSync(join(origin, ".gitignore"), "utf8");
    put(origin, ".gitignore", originalRules + "apps/ui/\n");
    gitIn(origin, "commit", "-qam", "ignore generated workspace output");
    assert.deepEqual(await manager.release(lease), { outcome: "released" });
    const outgoing = gitIn(origin, "rev-parse", "HEAD");
    const task = phase === "check acquisition" ? null : await acquire("task", outgoing);
    if (task) assert.equal(task.outcome, "acquired", JSON.stringify(task));
    mkdirSync(join(path, "node_modules"));
    symlinkSync("../apps/ui", join(path, "node_modules/ui"));
    put(path, "apps/ui/build.log", "preserve this build log");
    put(path, "apps/ui/node_modules/installed", "preserve this installation");
    if (task) put(path, "scratch.txt", "ordinary output");
    const inode = statSync(join(path, "apps/ui/build.log")).ino;
    put(origin, ".gitignore", originalRules);
    gitIn(origin, "commit", "-qam", "stop ignoring the workspace");

    const target = gitIn(origin, "rev-parse", "HEAD");
    const evidence = join(dirname(dirname(path)), ".ignored-evidence");
    if (phase === "report-only return") {
      const previous = process.env.MISSION_WORKTREE_CLEANUP_PREVIEW;
      process.env.MISSION_WORKTREE_CLEANUP_PREVIEW = "report-only";
      t.after(() => {
        if (previous === undefined) delete process.env.MISSION_WORKTREE_CLEANUP_PREVIEW;
        else process.env.MISSION_WORKTREE_CLEANUP_PREVIEW = previous;
      });
    }
    if (task?.outcome === "acquired") {
      const result = await manager.release(task.lease);
      if (phase === "report-only return") {
        assert.equal(result.outcome, "refused", JSON.stringify(result));
        assert.match(result.reason, /deferred before cleanup/i);
        assert.equal(gitIn(path, "rev-parse", "HEAD"), target);
        assert.equal(readFileSync(join(path, "apps/ui/build.log"), "utf8"), "preserve this build log");
        assert.equal(statSync(join(path, "apps/ui/build.log")).ino, inode);
        assert.equal(readFileSync(join(path, "scratch.txt"), "utf8"), "ordinary output");
        assert.equal(manager.store.slot(lease.slotId)?.activeLeaseId, task.lease.leaseId);
        assert.equal(existsSync(evidence), false);
        return;
      }
      assert.deepEqual(result, { outcome: "released" });
    } else {
      gitIn(path, "fetch", "-q", "origin");
      const check = await acquire("check", target);
      assert.equal(check.outcome, "acquired", JSON.stringify(check));
      assert.equal(check.lease.slotId, lease.slotId);
      assert.equal(existsSync(join(path, "apps/ui/build.log")), false);
      assert.equal(statSync(join(evidence, readdirSync(evidence)[0]!, "apps/ui/build.log")).ino, inode);
      assert.deepEqual(await manager.release(check.lease), { outcome: "released" });
    }
    assert.equal(gitIn(path, "rev-parse", "HEAD"), target);
    assert.equal(readFileSync(join(path, "node_modules/ui/node_modules/installed"), "utf8"), "preserve this installation");
    assert.equal(existsSync(join(path, "apps/ui/build.log")), false);
    assert.equal(existsSync(join(path, "scratch.txt")), false);
    const [batch] = readdirSync(evidence);
    assert.equal(readFileSync(join(evidence, batch!, "apps/ui/build.log"), "utf8"), "preserve this build log");
    assert.equal(statSync(join(evidence, batch!, "apps/ui/build.log")).ino, inode);
    assert.equal(manager.store.slot(lease.slotId)?.state, "available");
  });
}

for (const kind of ["installed", "tracked"]) {
  test("a " + kind + " workspace link keeps tracked sources and sweeps unrelated workspace output", async () => {
    const { path, origin, lease, manager } = await fixture();
    const workspace = "apps/ui";
    const root = kind === "tracked" ? origin : path;
    mkdirSync(join(root, "node_modules"));
    symlinkSync("../apps/ui", join(root, "node_modules/ui"));
    if (kind === "tracked") {
      gitIn(origin, "add", "-f", "node_modules/ui");
      gitIn(origin, "commit", "-qm", "link tracked workspace");
    }
    put(path, workspace + "/node_modules/pkg/index.js", "installed dependency");
    put(path, workspace + "/dist/diagnostic", "ignored output");
    put(path, workspace + "/scratch", "ordinary output");

    assert.deepEqual(await manager.release(lease), { outcome: "released" });
    assert.equal(readFileSync(join(path, "node_modules/ui/package.json"), "utf8"), "apps/ui/package.json");
    assert.equal(readFileSync(join(path, "node_modules/ui/node_modules/pkg/index.js"), "utf8"), "installed dependency");
    assert.equal(existsSync(join(path, workspace, "scratch")), false);
    assert.equal(existsSync(join(path, workspace, "dist")), false);
    const evidence = join(dirname(dirname(path)), ".ignored-evidence");
    const [batch] = readdirSync(evidence);
    assert.equal(readFileSync(join(evidence, batch!, workspace, "dist/diagnostic"), "utf8"), "ignored output");
    assert.equal(manager.store.slot(lease.slotId)?.state, "available");
  });
}

for (const kind of ["installed", "tracked"]) {
  test(`${kind} dependency link to the checkout root keeps the package and sweeps unrelated output`, async () => {
    const { path, origin, manager, lease, acquire } = await fixture();
    const root = kind === "tracked" ? origin : path;
    const link = "apps/ui/node_modules/root-package";
    mkdirSync(dirname(join(root, link)), { recursive: true });
    symlinkSync("../../..", join(root, link));
    if (kind === "tracked") {
      gitIn(origin, "add", "-f", link);
      gitIn(origin, "commit", "-qm", "use root package from example");
    }
    put(path, "dist/diagnostic", "retained log");
    put(path, "untracked-output");
    assert.deepEqual(await manager.release(lease), { outcome: "released" });
    assert.equal(existsSync(join(path, "untracked-output")), false);
    assert.equal(existsSync(join(path, "dist")), false);
    const evidence = join(dirname(dirname(path)), ".ignored-evidence");
    const [batch] = readdirSync(evidence);
    assert.equal(readFileSync(join(evidence, batch!, "dist/diagnostic"), "utf8"), "retained log");
    const check = await acquire("check", gitIn(origin, "rev-parse", "HEAD"));
    assert.equal(check.outcome, "acquired", JSON.stringify(check));
    assert.equal(check.lease.slotId, lease.slotId);
    assert.equal(readFileSync(join(check.lease.path, link, "package.json"), "utf8"), "package.json");
    assert.deepEqual(await manager.release(check.lease), { outcome: "released" });
  });
}

test("an escaping tracked package link quarantines even with an empty ignored listing", async () => {
  const { origin, path, lease, manager } = await fixture();
  const outside = tempDir("tracked-external-package-");
  put(outside, "index.js", "external bytes");
  mkdirSync(join(origin, "node_modules"));
  symlinkSync(outside, join(origin, "node_modules/workspace"));
  gitIn(origin, "add", "-f", "node_modules/workspace");
  gitIn(origin, "commit", "-qm", "track external package link");
  const result = await manager.release(lease);
  assert.equal(result.outcome, "outcomeUnknown");
  assert.match(result.reason, /escapes checkout|leaves checkout/);
  assert.equal(manager.store.slot(lease.slotId)?.quarantineCategory, "state");
  assert.equal(gitIn(path, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory"), "");
  assert.equal(readFileSync(join(outside, "index.js"), "utf8"), "external bytes");
  assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
});

for (const failure of ["unreadable blob", "external target", "external target on a clean reused slot", "external hop after a missing component"] as const) {
  test("pre-reset incoming dependency link refuses " + failure + " before any rename", async () => {
    let oid = "";
    let failedReads = 0;
    const { origin, path, lease, manager, acquire } = await fixture(undefined, {
      inventoryGit: async (args, cwd) => {
        if (failure === "unreadable blob" && args[0] === "cat-file" && args[2] === oid) {
          failedReads++;
          return isolatedGit(["cat-file", "blob", "0".repeat(oid.length)], cwd);
        }
        return isolatedGit(args, cwd);
      },
    });
    assert.deepEqual(await manager.release(lease), { outcome: "released" });
    const outgoing = gitIn(path, "rev-parse", "HEAD");
    const outside = tempDir("incoming-link-outside-");
    put(outside, "index.js", "external bytes");
    const link = "node_modules/workspace";
    mkdirSync(join(origin, "node_modules"));
    let target = "../.local/package";
    if (failure.startsWith("external target")) target = outside;
    if (failure === "external hop after a missing component") {
      mkdirSync(join(path, ".local"));
      symlinkSync(outside, join(path, ".local/external"));
      target = "../.local/missing/../external/package";
    }
    symlinkSync(target, join(origin, link));
    gitIn(origin, "add", "-f", link);
    gitIn(origin, "commit", "-qm", "introduce a tracked dependency link");
    gitIn(path, "fetch", "-q", "origin");
    oid = gitIn(origin, "rev-parse", "HEAD:" + link);
    const cleanSlot = failure === "external target on a clean reused slot";
    if (cleanSlot) assert.equal(gitIn(path, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory"), "");
    else put(path, "dist/stale", "original output");
    const result = await acquire("check", gitIn(origin, "rev-parse", "HEAD"));
    assert.equal(result.outcome, "outcomeUnknown");
    const unreadable = failure === "unreadable blob";
    assert.match(result.reason, unreadable ? /Incomplete Git dependency link blob/ : /leaves checkout|escapes checkout/);
    assert.equal(failedReads, unreadable ? 1 : 0);
    const slot = manager.store.slot(lease.slotId);
    assert.equal(slot?.state, "quarantined");
    assert.equal(slot.quarantineCategory, unreadable ? "observation" : "state");
    assert.equal(gitIn(path, "rev-parse", "HEAD"), outgoing);
    assert.equal(existsSync(join(path, link)), false);
    if (!cleanSlot) assert.equal(readFileSync(join(path, "dist/stale"), "utf8"), "original output");
    assert.equal(readFileSync(join(outside, "index.js"), "utf8"), "external bytes");
    assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
  });
}

for (const phase of ["acquire", "return"] as const) {
  test(`inventory failure at final ${phase} verification records observation quarantine`, async (t) => {
    const { manager, lease, path, acquire } = await fixture();
    if (phase === "acquire") assert.deepEqual(await manager.release(lease), { outcome: "released" });
    const inspect = NativeWorktreeGit.prototype.inspect;
    t.mock.method(NativeWorktreeGit.prototype, "inspect", function (this: NativeWorktreeGit, cwd: string, paths?: readonly string[]) {
      const state = manager.store.slot(lease.slotId)?.state;
      if (paths && state === (phase === "acquire" ? "provisioning" : "returning")) {
        put(path, "ordinary.txt", "late output");
        mkdirSync(join(path, "node_modules"), { recursive: true });
        symlinkSync("missing", join(path, "node_modules/pkg"));
      }
      return inspect.call(this, cwd, paths);
    });
    const result = phase === "acquire" ? await acquire("check") : await manager.release(lease);
    assert.equal(result.outcome, "outcomeUnknown");
    assert.match(result.reason, /Could not verify untracked dependencies: .*ENOENT/);
    const slot = manager.store.slot(lease.slotId);
    assert.equal(slot?.state, "quarantined");
    assert.equal(slot.quarantineCategory, "observation");
    assert.equal(slot.quarantineReason, result.reason);
    assert.equal(slot.activeLeaseId, phase === "return" ? lease.leaseId : null);
    assert.equal(readFileSync(join(path, "ordinary.txt"), "utf8"), "late output");
  });
}

test("Git stderr during selective reset inventory records observation quarantine before cleanup", async () => {
  const { origin, path, manager, lease } = await fixture();
  put(path, "apps/ui/ordinary.txt", "outgoing work");
  put(path, "node_modules/pkg/index.js", "installed bytes");
  // Git warns on stderr when it encounters a tracked .gitignore symlink.
  // The return target introduces it after the pre-reset inventory has passed.
  symlinkSync("../../.gitignore", join(origin, "apps/ui/.gitignore"));
  gitIn(origin, "add", "-f", "apps/ui/.gitignore");
  gitIn(origin, "commit", "-qm", "link workspace ignore rules");
  const target = gitIn(origin, "rev-parse", "HEAD");
  assert.notEqual(gitIn(path, "rev-parse", "HEAD"), target);

  const result = await manager.release(lease);
  assert.equal(result.outcome, "outcomeUnknown");
  assert.match(result.reason, /Incomplete git ls-files inventory: warning: .*apps\/ui\/\.gitignore/);
  assert.equal(gitIn(path, "rev-parse", "HEAD"), target);
  const slot = manager.store.slot(lease.slotId);
  assert.equal(slot?.state, "quarantined");
  assert.equal(slot.quarantineCategory, "observation");
  assert.equal(slot.quarantineReason, result.reason);
  assert.equal(slot.activeLeaseId, lease.leaseId);
  assert.equal(slot.activeOwnerKey, lease.owner.key);
  assert.equal(readFileSync(join(path, "apps/ui/ordinary.txt"), "utf8"), "outgoing work");
  assert.equal(readFileSync(join(path, "node_modules/pkg/index.js"), "utf8"), "installed bytes");
});

test("selective reset holds the returning lease when dependency inventory fails before cleanup", async t => {
  const { origin, path, manager, lease } = await fixture();
  const installed = "node_modules/pkg/index.js";
  const link = "node_modules/pkg/manifest";
  put(path, installed, "installed bytes");
  put(path, "ordinary.txt", "ordinary bytes");
  put(path, "node_modules/pkg/backing", "manifest bytes");
  symlinkSync("backing", join(path, link));
  assert.equal(readFileSync(join(path, link), "utf8"), "manifest bytes");
  const inode = statSync(join(path, installed)).ino;

  // Simulate a filesystem change after the pre-reset scan. Git cannot restore
  // this ignored backing file, so selective cleanup must stop at inventory.
  const reset = NativeWorktreeGit.prototype.reset;
  t.mock.method(NativeWorktreeGit.prototype, "reset", function (this: NativeWorktreeGit, ...args: Parameters<typeof reset>) {
    assert.equal(args[0], path);
    rmSync(join(path, "node_modules/pkg/backing"));
    return reset.apply(this, args);
  });
  put(origin, "next-target");
  gitIn(origin, "add", "next-target");
  gitIn(origin, "commit", "-qm", "advance reset target");
  const target = gitIn(origin, "rev-parse", "HEAD");
  assert.notEqual(gitIn(path, "rev-parse", "HEAD"), target);
  const result = await manager.release(lease);
  assert.equal(result.outcome, "outcomeUnknown");
  assert.match(result.reason, /ENOENT.*node_modules\/pkg\/manifest/);
  assert.equal(gitIn(path, "rev-parse", "HEAD"), target);
  const slot = manager.store.slot(lease.slotId);
  assert.equal(slot?.state, "quarantined");
  assert.equal(slot.quarantineCategory, "observation");
  assert.equal(slot.quarantineReason, result.reason);
  assert.equal(slot.activeLeaseId, lease.leaseId);
  assert.equal(slot.activeOwnerKey, lease.owner.key);
  assert.equal(readFileSync(join(path, "ordinary.txt"), "utf8"), "ordinary bytes");
  assert.equal(readFileSync(join(path, installed), "utf8"), "installed bytes");
  assert.equal(statSync(join(path, installed)).ino, inode);
});

test("a failed second selective clean batch holds the returning lease after the first batch succeeds", async (t) => {
  const { origin, path, manager, lease } = await fixture();
  const first = Array.from({ length: 32 }, (_, i) => "ordinary-" + String(i).padStart(2, "0"));
  for (const name of first) put(path, name);
  put(path, "z-blocked/data", "last batch");
  const installed = join(path, "node_modules/pkg/index.js");
  put(path, "node_modules/pkg/index.js", "installed");
  const inode = statSync(installed).ino;
  put(origin, ".gitignore", "dist/\n");
  gitIn(origin, "commit", "-qam", "stop ignoring the installed package");
  const target = gitIn(origin, "rev-parse", "HEAD");

  // Git can list this last directory but cannot unlink its child. Trace its
  // clean invocations to distinguish the second batch from a partial first one.
  const blockedDir = join(path, "z-blocked");
  const trace = join(tempDir("sweep-clean-trace-"), "git.jsonl");
  const previousTrace = process.env.GIT_TRACE2_EVENT;
  t.after(() => {
    if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previousTrace;
    chmodSync(blockedDir, 0o755);
  });
  chmodSync(blockedDir, 0o555);
  process.env.GIT_TRACE2_EVENT = trace;
  const returned = await manager.release(lease);
  const batches = readFileSync(trace, "utf8").trimEnd().split("\n")
    .map(line => JSON.parse(line))
    .filter(event => event.event === "start" && event.argv.includes("clean"))
    .map(event => event.argv.slice(event.argv.indexOf("--") + 1));
  assert.deepEqual(batches, [first, ["z-blocked"]]);
  assert.equal(returned.outcome, "outcomeUnknown");
  assert.match(returned.reason, /git clean -fd failed/);
  const slot = manager.store.slot(lease.slotId);
  assert.equal(slot?.state, "quarantined");
  assert.equal(slot.quarantineCategory, "transition");
  assert.equal(slot.quarantineReason, "return reset failed");
  assert.equal(slot.activeLeaseId, lease.leaseId);
  assert.equal(slot.activeOwnerKey, lease.owner.key);
  assert.equal(gitIn(path, "rev-parse", "HEAD"), target);
  for (const name of first) assert.equal(existsSync(join(path, name)), false, name);
  assert.equal(readFileSync(join(blockedDir, "data"), "utf8"), "last batch");
  assert.equal(readFileSync(installed, "utf8"), "installed");
  assert.equal(statSync(installed).ino, inode);
});

test("operator recovery preserves newly unignored dependencies and refuses unrelated untracked files", async () => {
  const { origin, path, lease, manager } = await fixture();
  const dependency = "node_modules/installed/index.js";
  put(path, dependency, "installed bytes");
  const inode = statSync(join(path, dependency)).ino;
  put(origin, ".gitignore", "dist/\n");
  gitIn(origin, "commit", "-qam", "stop ignoring the installation");
  assert.deepEqual(await manager.release(lease), { outcome: "released" });

  const ordinary = "untracked-output.txt";
  put(path, ordinary, "local work");
  assert.deepEqual(gitIn(path, "ls-files", "--others", "--exclude-standard").split("\n"), [dependency, ordinary]);
  await manager.reconcile();
  const slot = manager.store.slot(lease.slotId);
  assert.equal(slot?.state, "quarantined");
  await assert.rejects(manager.recoverQuarantineForOperator(slot.id, slot.version), /Clean tree: quarantined slot is dirty/);
  assert.equal(manager.store.slot(slot.id)?.state, "quarantined");
  assert.equal(readFileSync(join(path, ordinary), "utf8"), "local work");

  rmSync(join(path, ordinary));
  await manager.recoverQuarantineForOperator(slot.id, slot.version);
  assert.equal(manager.store.slot(slot.id)?.state, "available");
  assert.equal(readFileSync(join(path, dependency), "utf8"), "installed bytes");
  assert.equal(statSync(join(path, dependency)).ino, inode);
});

for (const [transition, count] of [["check acquisition", 32], ["lease return", 33]] as const) {
  test(transition + " keeps newly unignored roots and subsequent check lease return cleans " + count + " paths literally", async () => {
    const { origin, path, lease, manager, acquire } = await fixture();
    if (transition === "check acquisition") assert.deepEqual(await manager.release(lease), { outcome: "released" });
    const globMatch = "cache/special1/ordinary-untracked.txt";
    const files = ["node_modules/installed/index.js", "cache/special[1]/deps/index.js", globMatch];
    for (const file of files) put(path, file);
    symlinkSync("../cache/special1", join(path, "node_modules/linked-install"));
    put(path, ".local/package/lib.js", "linked dependency");
    symlinkSync("../.local/package", join(path, "node_modules/workspace"));
    const inodes = files.map(file => statSync(join(path, file)).ino);
    put(origin, ".gitignore", "dist/\n.local/\n");
    gitIn(origin, "commit", "-qam", "stop ignoring installed dependencies");
    gitIn(path, "fetch", "-q", "origin");
    const target = gitIn(origin, "rev-parse", "HEAD");
    if (transition === "lease return") assert.deepEqual(await manager.release(lease), { outcome: "released" });
    const check = await acquire("check", target);
    assert.equal(check.outcome, "acquired", JSON.stringify(check));
    assert.equal(check.lease.slotId, lease.slotId);
    assert.equal(gitIn(path, "rev-parse", "HEAD"), target);
    for (const [i, file] of files.entries()) {
      assert.equal(readFileSync(join(path, file), "utf8"), file);
      assert.equal(statSync(join(path, file)).ino, inodes[i]);
    }
    assert.equal(readFileSync(join(path, "node_modules/workspace/lib.js"), "utf8"), "linked dependency");
    // Keep separate pathspecs for clean. Git could collapse files in an ordinary
    // untracked directory into a single entry and never exercise the second batch.
    const ordinary = Array.from({ length: count }, (_, i) => i === 0
      ? "cache/special[1]/ordinary-untracked.txt"
      : `ordinary-${i}.txt`);
    for (const name of ordinary) put(path, name);
    // Without literal pathspecs, this cleanup argument also selects the linked install.
    const dryRun = gitIn(path, "clean", "-nfd", "--", ordinary[0]!);
    assert.ok(dryRun.split("\n").some(line => line.endsWith(" " + globMatch)), dryRun);
    assert.deepEqual(await manager.release(check.lease), { outcome: "released" });
    for (const name of ordinary) assert.equal(existsSync(join(path, name)), false, name);
    await manager.reconcile();
    const candidate = (await manager.planMaintenance()).find(item => item.slotId === lease.slotId);
    assert.equal(candidate?.safe, false);
    assert.equal(candidate.reason, "slot cleanliness is not proven");
    assert.equal(readFileSync(join(path, "node_modules/workspace/lib.js"), "utf8"), "linked dependency");
    assert.equal(manager.store.slot(lease.slotId)?.state, "available");
    for (const [i, file] of files.entries()) {
      assert.equal(readFileSync(join(path, file), "utf8"), file);
      assert.equal(statSync(join(path, file)).ino, inodes[i]);
    }
  });
}


test("idle inspection includes ordinary work first observed by the dependency inventory", async () => {
  const { path } = await fixture();
  put(path, "cache/keep/deps/installed");
  put(path, ".gitignore", "node_modules/\n");
  gitIn(path, "add", ".gitignore");
  gitIn(path, "commit", "-qm", "expose installed files to status");
  const observer = new NativeWorktreeGit(async (command, args, options) => {
    const result = await run(command, args, options);
    if (args.includes("status")) {
      assert.ok(!result.stdout.includes("later-output"));
      put(path, "later-output");
    }
    return result;
  });
  const inspected = await observer.inspect(path, ["cache/*/deps"]);
  assert.ok(inspected.ok);
  assert.ok(inspected.value.dirty);
});

test("interrupted return rechecks HEAD after a sweep with no candidates", async () => {
  let switchHead = false;
  const { path, manager, lease } = await fixture(undefined, {
    inventoryGit: async (args, cwd) => {
      const result = await isolatedGit(args, cwd);
      if (switchHead && args.includes("--ignored")) {
        switchHead = false;
        gitIn(cwd, "checkout", "-q", "--detach", "HEAD^");
      }
      return result;
    },
  });
  const target = gitIn(path, "rev-parse", "HEAD");
  assert.ok(manager.store.markReturning(lease.slotId, lease.slotVersion, target, Date.now()));
  switchHead = true;
  await manager.reconcile();
  const slot = manager.store.slot(lease.slotId);
  assert.equal(slot?.state, "quarantined");
  assert.equal(slot.activeLeaseId, lease.leaseId);
  assert.match(slot.quarantineReason ?? "", /exact verification/);
});


for (const retarget of [false, true]) {
  test("an incoming package link through a retiring workspace " + (retarget ? "uses its replacement" : "holds the original checkout"), async () => {
    const { origin, path, lease, manager, acquire } = await fixture();
    put(origin, "packages/old/package.json", "old package");
    symlinkSync("packages/old", join(origin, "package-alias"));
    gitIn(origin, "add", ".");
    gitIn(origin, "commit", "-qm", "track outgoing workspace");
    const previous = gitIn(origin, "rev-parse", "HEAD");
    assert.deepEqual(await manager.release(lease), { outcome: "released" });
    mkdirSync(join(path, "node_modules"));
    symlinkSync("../package-alias", join(path, "node_modules/old"));

    gitIn(origin, "rm", "-r", "packages/old");
    if (retarget) {
      put(origin, "packages/new/package.json", "replacement package");
      rmSync(join(origin, "package-alias"));
      symlinkSync("packages/new", join(origin, "package-alias"));
    }
    mkdirSync(join(origin, "node_modules"));
    symlinkSync("old", join(origin, "node_modules/current"));
    gitIn(origin, "add", "-f", "node_modules/current");
    gitIn(origin, "add", "-A");
    gitIn(origin, "commit", "-qm", "require existing install hop");
    gitIn(path, "fetch", "-q", "origin");
    put(path, "dist/ordinary", "build output");
    const result = await acquire("check", gitIn(origin, "rev-parse", "HEAD"));
    assert.equal(readlinkSync(join(path, "node_modules/old")), "../package-alias");
    if (retarget) {
      assert.equal(result.outcome, "acquired", JSON.stringify(result));
      assert.equal(result.lease.slotId, lease.slotId);
      assert.equal(readFileSync(join(path, "node_modules/current/package.json"), "utf8"), "replacement package");
      assert.equal(existsSync(join(path, "dist")), false);
      assert.deepEqual(await manager.release(result.lease), { outcome: "released" });
    } else {
      assert.equal(result.outcome, "outcomeUnknown", JSON.stringify(result));
      assert.match(result.reason, /incoming dependency.*retiring workspace/i);
      assert.equal(manager.store.slot(lease.slotId)?.state, "quarantined");
      assert.equal(gitIn(path, "rev-parse", "HEAD"), previous);
      assert.equal(readFileSync(join(path, "node_modules/old/package.json"), "utf8"), "old package");
      assert.equal(readFileSync(join(path, "dist/ordinary"), "utf8"), "build output");
      assert.equal(existsSync(join(dirname(dirname(path)), ".ignored-evidence")), false);
    }
  });
}
