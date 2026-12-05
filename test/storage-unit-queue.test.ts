import { storagePacing } from "../src/server/storage-pacing.ts";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { StorageUnitQueue, unitMeasurer, type UnitMeasurer, type UnitResult } from "../src/server/storage-unit-queue.ts";
import { StorageUsageMonitor } from "../src/server/storage-usage.ts";
import { storageUnitTouched } from "../src/server/storage-unit-sink.ts";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";
// These rotation cases exercise the supported watcher-off configuration on every host.
process.env.MISSION_STORAGE_WATCH = "off";

import { deferred } from "./helpers/deferred.ts";

test("storage pacing scales ledger intervals and both cooldowns from a single positive integer", () => {
  for (const value of [undefined, "", "-1", "0", "1.5", "invalid"]) {
    const pacing = storagePacing(value);
    assert.equal(pacing.rotationMs, 60_000);
    assert.deepEqual(pacing.cooldown(2000), {changeMs: 18_000, lifecycleMs: 10_000});
  }
  const pacing = storagePacing("10");
  assert.deepEqual([pacing.rotationMs, pacing.minimumIntervalMs, pacing.nearLimitIntervalMs,
    pacing.maxIntervalMs, pacing.warningClearMs], [6000, 12_000, 24_000, 90_000, 30_000]);
  assert.deepEqual(pacing.cooldown(2000), {changeMs: 1800, lifecycleMs: 1000});
});

test("lifecycle jumps the queue without shortening a slow change walk's cooldown", async t => {
  t.mock.timers.enable({apis: ["setTimeout", "Date"], now: 1000});
  const starts: string[] = [];
  let finish!: (r: UnitResult) => void;
  const queue = new StorageUnitQueue({resolveRoot: () => "/", now: Date.now, changed() {}, result() {},
    measure: async (_, key) => {
      starts.push(key);
      return new Promise(resolve => { finish = resolve; });
    }});
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  queue.request("first", "change");
  await tick(1);
  queue.request("second", "change");
  queue.request("third", "change");
  queue.request("third", "lifecycle");
  await tick(5000);
  finish({kind: "ok", bytes: 42, durationMs: 5000});
  await tick(0);
  await tick(10_000);
  assert.deepEqual(starts, ["first", "third"]);
  finish({kind: "ok", bytes: 43, durationMs: 0});
  await tick(0);
  await tick(34_999);
  assert.equal(starts.length, 2);
  await tick(1);
  assert.deepEqual(starts, ["first", "third", "second"]);
  queue.clear();
});

test("only a complete measurement, a larger partial, or a confirmed removal changes the slot size", async t => {
  t.mock.timers.enable({apis: ["setTimeout", "Date"], now: 10_000});
  const root = tempDir("slot-measure-");
  const path = join(root, "worktree-pools", "one", "2");
  let result: UnitResult = {kind: "ok", bytes: 100, durationMs: 0};
  const walked: string[] = [];
  const monitor = new StorageUsageMonitor({root, ledgerEnabled: true, onChange() {},
    measureUnit: async (_, key) => { walked.push(key); return result; },
    listDirectories: async () => assert.fail("unexpected full walk"),
  });
  for (const [outcome, expected] of [
    [result, 100], [{kind: "partial", bytes: 80, durationMs: 0}, 100],
    [{kind: "partial", bytes: 150, durationMs: 0}, 150], [{kind: "failed", durationMs: 0}, 150],
    [{kind: "gone", durationMs: 0}, 150], // The larger partial was never independently confirmed.
    [{kind: "ok", bytes: 150, durationMs: 0}, 150], [{kind: "gone", durationMs: 0}, null],
  ] as const) {
    result = outcome;
    monitor.touched(path, "released");
    t.mock.timers.tick(10_000);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(monitor.slotBytes(path), expected);
  }
  assert.deepEqual([...new Set(walked)], ["worktree-pools/one/2"]);
  monitor.setLedgerEnabled(false);
  monitor.touched(path, "created");
  t.mock.timers.tick(10_000);
  assert.equal(walked.length, 7);
});

test("removal cancels an in-flight measurement and discards a late result", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  let finish!: (r: UnitResult) => void;
  let signal!: AbortSignal;
  const queue = new StorageUnitQueue({resolveRoot: () => "/", now: Date.now, changed() {},
    result() { assert.fail("removed unit was restored"); },
    measure: (_, __, s) => { signal = s; return new Promise(resolve => { finish = resolve; }); }});
  queue.request("worktrees/one", "change");
  t.mock.timers.tick(1);
  queue.forget("worktrees/one");
  assert.equal(signal.aborted, true);
  finish({kind: "ok", bytes: 42, durationMs: 1});
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(queue.count, 0);
});

test("reactivation can queue the same unit before its cancelled walk settles", async t => {
  t.mock.timers.enable({apis: ["setTimeout", "Date"], now: 1000});
  const first = deferred();
  const results: number[] = [];
  let count = 0;
  const queue = new StorageUnitQueue({resolveRoot: () => "/", now: Date.now, changed() {},
    result(_key, result) { if (result.kind === "ok") results.push(result.bytes); },
    measure: async () => {
      const bytes = ++count;
      if (bytes === 1) await first.promise;
      return {kind: "ok", bytes, durationMs: 0};
    }});
  queue.request("worktrees/one", "change");
  t.mock.timers.tick(1);
  queue.clear();
  queue.request("worktrees/one", "change");
  first.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(1000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(results, [2]);
});

test("a throwing storage sink cannot fail a worktree transition", () => {
  storageUnitTouched("/worktrees/one", "created", {touched() { throw new Error("injected"); }});
});

test("a new measurement root replays an in-flight walk and keeps queued lifecycle work ahead of growth", async t => {
  t.mock.timers.enable({apis: ["setTimeout", "Date"], now: 1000});
  const calls: string[] = [];
  const published: number[] = [];
  const first = deferred();
  let target = "/old";
  const queue = new StorageUnitQueue({resolveRoot: () => target, now: Date.now, changed() {},
    result(_, result) { if ("bytes" in result) published.push(result.bytes); },
    async measure(root, key) {
      calls.push(join(root, key));
      if (root === "/old") {
        await first.promise;
        return {kind: "ok", bytes: 99, durationMs: 0};
      }
      return {kind: "ok", bytes: 42, durationMs: 0};
    },
  });
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  queue.request("leased", "change");
  await tick(1);
  queue.request("released", "lifecycle");
  target = "/new";
  first.resolve();
  await tick(0);
  await tick(1000);
  await tick(1000);
  assert.deepEqual(calls, ["/old/leased", "/new/released", "/new/leased"]);
  assert.deepEqual(published, [42, 42]);
  assert.equal(queue.count, 0);
});

test("a lifecycle event cancels an active old-target walk before it finishes and remeasures the checkout", async t => {
  t.mock.timers.enable({apis: ["setTimeout", "Date"], now: 1000});
  const parent = realpathSync(tempDir("lifecycle-retarget-"));
  const home = join(parent, "home");
  const oldRoot = join(parent, "old");
  const newRoot = join(parent, "new");
  const slot = "worktree-pools/p/1";
  const sibling = "worktree-pools/p/2";
  for (const [root, key, bytes] of [[oldRoot, slot, 128], [newRoot, slot, 512], [newRoot, sibling, 64]] as const) {
    mkdirSync(join(root, key), {recursive: true});
    writeFileSync(join(root, key, "output"), Buffer.alloc(bytes));
  }
  symlinkSync(oldRoot, home);
  const releaseOldWalk = deferred();
  let holdOldWalk = false;
  let oldSignal: AbortSignal | undefined;
  const monitor = new StorageUsageMonitor({root: home, ledgerEnabled: true, onChange() {},
    listDirectories: async () => assert.fail("unexpected full walk"),
    async measureUnit(root, key, signal) {
      const bytes = readFileSync(join(root, key, "output")).length;
      if (root === oldRoot && holdOldWalk) {
        oldSignal = signal;
        await releaseOldWalk.promise;
      }
      return {kind: "ok", bytes, durationMs: 0};
    },
  });
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  monitor.touched(join(oldRoot, slot), "created");
  await tick(1);
  assert.equal(monitor.usage().totalBytes, 128);
  writeFileSync(join(oldRoot, slot, "output"), Buffer.alloc(4096));
  holdOldWalk = true;
  monitor.touched(join(oldRoot, slot), "reset");
  await tick(1000);
  assert.equal(oldSignal?.aborted, false);

  symlinkSync(newRoot, join(parent, "next"));
  renameSync(join(parent, "next"), home);
  // Only the sibling gets a new event. The cancelled slot needs its own replay.
  monitor.touched(join(newRoot, sibling), "released");
  assert.equal(oldSignal.aborted, true);
  releaseOldWalk.resolve();
  await tick(0);
  assert.equal(monitor.usage().totalBytes, 128, "the late 4096-byte result must be discarded");
  await tick(1000);
  await tick(1000);
  assert.equal(monitor.slotBytes(join(newRoot, slot)), 512);
  assert.equal(monitor.slotBytes(join(newRoot, sibling)), 64);
  assert.equal(monitor.usage().totalBytes, 576);
  assert.equal(monitor.usage().tracking?.pendingUnits, 0);
});

test("unit subprocess with a valid total is partial on nonzero exit and failed on SIGKILL", async t => {
  const root = tempDir("unit-exit-");
  const key = "worktrees/task";
  mkdirSync(join(root, key), {recursive: true});
  const {executableLocator} = await import("../src/server/executables/locator.ts");
  const resolve = executableLocator.resolveCommand.bind(executableLocator);
  t.mock.method(executableLocator, "resolveCommand", () => resolve(join(root, "du")));
  const measure = unitMeasurer();
  for (const [termination, kind] of [["exit 1", "partial"], ["kill -KILL $$", "failed"]] as const) {
    writeFileSync(join(root, "du"), `#!/bin/sh\nprintf '24\\t%s\\n' "$3"\n${termination}\n`, {mode: 0o755});
    const result = await measure(root, key, new AbortController().signal, "normal");
    assert.equal(result?.kind, kind);
    assert.equal("bytes" in result ? result.bytes : undefined, kind === "partial" ? 24 * 1024 : undefined);
  }
});

test("unit measurement bounds the command to one directory and preserves errors and cancellation", async () => {
  const {mkdirSync, writeFileSync} = await import("node:fs");
  const root = tempDir("single-unit-");
  const unit = "backups/other";
  const path = join(root, unit);
  mkdirSync(path, {recursive: true});
  writeFileSync(join(root, "backups/loose"), "");
  let calls = 0;
  const signal = new AbortController();
  const measure = unitMeasurer(async (bin, args, passed, timeout) => {
    calls++;
    assert.equal(bin, "du");
    assert.deepEqual(args, ["-sk", "-x", path]);
    assert.equal(signal.signal, passed);
    assert.equal(timeout, 300_000);
    return {stdout: `24\t${path}\n`, partial: true, failed: false};
  });
  const measured = await measure(root, unit, signal.signal, "normal");
  assert.ok(measured?.kind === "partial");
  assert.equal(measured.bytes, 24576);
  assert.equal(await measure(root, "backups/loose", signal.signal), null);
  assert.equal((await measure(root, "backups/gone", signal.signal))?.kind, "gone");
  signal.abort();
  assert.equal(await measure(root, unit, signal.signal), null);
  assert.equal(calls, 1);
});

for (const platform of ["darwin", "linux"] as const) {
  for (const available of [true, false]) {
    test(`default unit walk on ${platform} with its background launcher ${available ? "available" : "absent"}`, async () => {
      const root = tempDir("unit-priority-");
      const key = "worktrees/task";
      const path = join(root, key);
      mkdirSync(path, {recursive: true});
      const launcher = platform === "darwin" ? "/usr/sbin/taskpolicy" : "/usr/bin/ionice";
      const probes: string[] = [];
      const commands: string[][] = [];
      const measure = unitMeasurer(async (bin, args) => {
        commands.push([bin, ...args]);
        return {stdout: `8\t${path}\n`, partial: false, failed: false};
      }, platform, candidate => { probes.push(candidate); return available; });
      const result = await measure(root, key, new AbortController().signal);
      assert.equal(result?.kind, "ok");
      assert.deepEqual(probes, [launcher]);
      const du = ["du", "-sk", "-x", path];
      assert.deepEqual(commands, [available ? [launcher, "-c", platform === "darwin" ? "background" : "3", ...du] : du]);
    });
  }
}

test("the cheap inventory updates root files, backup directories and loose container allocation", async () => {
  const {mkdirSync, writeFileSync, unlinkSync, lstatSync} = await import("node:fs");
  const {refreshUnitInventory} = await import("../src/server/storage-unit-inventory.ts");
  const {StorageLedger} = await import("../src/server/storage-ledger.ts");
  const root = tempDir("cheap-storage-");
  mkdirSync(join(root, "backups", "another"), {recursive: true});
  writeFileSync(join(root, "harness.db-wal"), Buffer.alloc(65536, 1));
  writeFileSync(join(root, "backups", "loose"), Buffer.alloc(8192, 1));
  const ledger = new StorageLedger();
  const requests: string[] = [];
  const inspect = () => refreshUnitInventory(root, ledger, false, {
    current: () => true, changed: key => requests.push(key),
    remove: key => ledger.remove(key, Date.now()),
    book: (key, bytes) => ledger.set({key, bytes, measuredAt: Date.now(), source: "bookkeeping", intervalMs: null, walkMs: null}),
  });
  await inspect();
  assert.deepEqual(requests, ["backups/another"]);
  assert.equal(ledger.get("harness.db-wal")?.bytes, lstatSync(join(root, "harness.db-wal")).blocks * 512);
  assert.equal(ledger.get("backups/loose"), undefined);
  assert.equal(ledger.get("backups")?.bytes, ["backups", "backups/loose"].reduce((n, p) => n + lstatSync(join(root, p)).blocks * 512, 0));
  unlinkSync(join(root, "harness.db-wal"));
  await inspect();
  assert.equal(ledger.get("harness.db-wal"), undefined);
});

test("leased rotation backs off to fifteen minutes, tightens near a limit, and resets after growth", async t => {
  t.mock.timers.enable({apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000});
  const root = tempDir("leased-rotation-");
  const checkout = join(root, "worktree-pools", "fixture", "1", "repo");
  const {mkdirSync} = await import("node:fs");
  mkdirSync(checkout, {recursive: true});
  let bytes = 1024;
  let near = false;
  const times: number[] = [];
  const listDirectories = t.mock.fn(async () => assert.fail("unexpected full walk"));
  t.after(() => assert.equal(listDirectories.mock.callCount(), 0));
  const monitor = new StorageUsageMonitor({
    root, ledgerEnabled: true, leasedUnitPaths: () => [checkout], onChange() {},
    storageThresholds: () => near ? {warning: 2 ** 30, limit: 2 ** 30} : null,
    measureUnit: async () => { times.push(Date.now()); return {kind: "ok", bytes, durationMs: 0}; },
    listDirectories,
  });
  const stop = monitor.start({firstMeasureMs: 6 * 3600_000, measureEveryMs: 6 * 3600_000, volumeEveryMs: 6 * 3600_000});
  t.after(stop);
  const minutes = async (count: number) => {
    for (let i = 0; i < count; i++) {
      t.mock.timers.tick(60_000);
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  };
  await minutes(32);
  assert.deepEqual(times.map(t => (t - 1_000_000) / 60_000), [1, 3, 7, 15, 30]);
  near = true;
  await minutes(2);
  assert.equal(times.length, 6);
  bytes += 32 * 2 ** 20;
  await minutes(4);
  assert.equal(monitor.slotBytes(checkout), bytes);
  await minutes(2);
  assert.equal(times.length, 8);
});

function rotationFixture(t: TestContext, measure: UnitMeasurer, path = "worktree-pools/fixture/1/repo") {
  const start = 1_000_000;
  t.mock.timers.enable({apis: ["setTimeout", "setInterval", "Date"], now: start});
  const root = tempDir("rotation-boundary-");
  const checkout = join(root, path);
  mkdirSync(checkout, {recursive: true});
  const minutes: number[] = [];
  let thresholds: {warning: number; limit: number} | null = null;
  let leased = true;
  const listDirectories = t.mock.fn(async () => assert.fail("unexpected full walk"));
  t.after(() => assert.equal(listDirectories.mock.callCount(), 0));
  const monitor = new StorageUsageMonitor({root, ledgerEnabled: true, leasedUnitPaths: () => leased ? [checkout] : [],
    storageThresholds: () => thresholds, onChange() {}, listDirectories,
    measureUnit: async (...args) => { minutes.push((Date.now() - start) / 60_000); return measure(...args); },
  });
  t.after(monitor.start({firstMeasureMs: 3600_000, measureEveryMs: 3600_000, volumeEveryMs: 3600_000}));
  const advanceTo = async (minute: number) => {
    while (Date.now() < start + minute * 60_000) {
      t.mock.timers.tick(60_000);
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  };
  const release = () => { leased = false; monitor.touched(checkout, "released"); };
  return {monitor, checkout, minutes, advanceTo, release, setThresholds(warning: number, limit: number) { thresholds = {warning, limit}; }};
}

for (const [label, baseline, cutoff] of [
  ["16 MiB", 4 * 2 ** 30, 16 * 2 ** 20],
  ["one percent", 100 * 2 ** 20, 2 ** 20],
] as const) {
  for (const offset of [-1, 0, 1]) {
    test(`leased rotation at the ${label} growth boundary, offset ${offset} bytes`, async t => {
      let bytes: number = baseline;
      const fixture = rotationFixture(t, async () => ({kind: "ok", bytes, durationMs: 0}));
      await fixture.advanceTo(1);
      bytes += cutoff + offset;
      const next = offset < 0 ? 7 : 5;
      await fixture.advanceTo(next);
      assert.deepEqual(fixture.minutes, [1, 3, next]);
    });
  }
}

for (const limit of [8 * 2 ** 30, 100 * 2 ** 30]) {
  for (const offset of [-1, 0, 1]) {
    test(`leased rotation at the proximity cutoff for a ${limit / 2 ** 30} GiB limit, offset ${offset} bytes`, async t => {
      const fixture = rotationFixture(t, async () => ({kind: "ok", bytes: 1024, durationMs: 0}));
      // Include the filesystem-specific container blocks before fixing the one-byte boundary.
      await fixture.monitor.checkVolume();
      await fixture.advanceTo(7);
      const distance = Math.max(2 ** 30, limit * 0.02) + offset;
      fixture.setThresholds(fixture.monitor.usage().totalBytes! + distance, limit);
      const next = offset <= 0 ? 11 : 15;
      await fixture.advanceTo(next);
      assert.deepEqual(fixture.minutes, [1, 3, 7, next]);
    });
  }
}

test("a failed first du stays unmeasured and publishes the successful backed-off retry", async t => {
  let calls = 0;
  const measure = unitMeasurer(async () => ++calls === 1
    ? {stdout: "", partial: true, failed: true}
    : {stdout: "24\tcheckout\n", partial: false, failed: false});
  const fixture = rotationFixture(t, measure);
  await fixture.advanceTo(1);
  await t.waitFor(() => assert.equal(fixture.monitor.usage().tracking?.pendingUnits, 0));
  assert.equal(fixture.monitor.slotBytes(fixture.checkout), null);
  await fixture.advanceTo(4);
  assert.deepEqual(fixture.minutes, [1]);
  await fixture.advanceTo(5);
  await t.waitFor(() => assert.equal(fixture.monitor.slotBytes(fixture.checkout), 24 * 1024));
  assert.deepEqual(fixture.minutes, [1, 5]);
  assert.ok(fixture.monitor.usage().categories.find(category => category.id === "pools")!.bytes >= 24 * 1024);
});

test("a checkout removed during a partial unit walk loses its previous allocation", async t => {
  let calls = 0;
  const measure = unitMeasurer(async (_, args) => {
    const path = args.at(-1)!;
    const partial = ++calls === 2;
    if (partial) rmSync(path, {recursive: true});
    return {stdout: `${partial ? 32 : 24}\t${path}\n`, partial, failed: false};
  });
  const fixture = rotationFixture(t, measure);
  await fixture.monitor.checkVolume();
  await fixture.advanceTo(1);
  await t.waitFor(() => assert.equal(fixture.monitor.slotBytes(fixture.checkout), 24 * 1024));
  const measured = fixture.monitor.usage();
  const poolBytes = measured.categories.find(category => category.id === "pools")!.bytes;
  await fixture.advanceTo(3);
  await t.waitFor(() => assert.equal(fixture.monitor.slotBytes(fixture.checkout), null));
  const after = fixture.monitor.usage();
  assert.equal(calls, 2);
  assert.equal(after.categories.find(category => category.id === "pools")!.bytes, poolBytes - 24 * 1024);
  assert.equal(after.totalBytes, measured.totalBytes! - 24 * 1024);
});

test("leased rotation follows a retargeted state home without a lifecycle event or full walk", async t => {
  t.mock.timers.enable({apis: ["Date", "setTimeout", "setInterval"], now: 1_000_000});
  const parent = realpathSync(tempDir("rotating-home-"));
  const home = join(parent, "home");
  const key = "worktree-pools/pool/1";
  const oldRoot = join(parent, "old");
  const newRoot = join(parent, "new");
  for (const [root, bytes] of [[oldRoot, 128], [newRoot, 4096]] as const) {
    mkdirSync(join(root, key, "repo"), {recursive: true});
    writeFileSync(join(root, key, "repo/output"), Buffer.alloc(bytes));
  }
  symlinkSync(oldRoot, home);
  const roots: string[] = [];
  const listDirectories = t.mock.fn(async () => assert.fail("unexpected full walk"));
  t.after(() => assert.equal(listDirectories.mock.callCount(), 0));
  const monitor = new StorageUsageMonitor({root: home, ledgerEnabled: true, onChange() {},
    leasedUnitPaths: () => [join(realpathSync(home), key, "repo")],
    listDirectories,
    measureUnit: async (root, unit) => {
      roots.push(root);
      return {kind: "ok", bytes: readFileSync(join(root, unit, "repo/output")).length, durationMs: 0};
    },
  });
  t.after(monitor.start({firstMeasureMs: 3600_000, measureEveryMs: 3600_000, volumeEveryMs: 3600_000}));
  await monitor.checkVolume();
  const tick = async () => {
    t.mock.timers.tick(60_000);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  await tick();
  assert.equal(monitor.slotBytes(join(oldRoot, key)), 128);
  const before = monitor.usage().totalBytes!;
  symlinkSync(newRoot, join(parent, "next"));
  renameSync(join(parent, "next"), home);
  await tick();
  await tick();
  assert.deepEqual(roots, [oldRoot, newRoot]);
  assert.equal(monitor.slotBytes(join(newRoot, key)), 4096);
  assert.equal(monitor.usage().totalBytes, before - 128 + 4096);
});

test("a measured slot retries failed and partial release walks while idle, then leaves the rotation", async t => {
  let result: UnitResult = {kind: "ok", bytes: 100, durationMs: 0};
  const fixture = rotationFixture(t, async () => result);
  await fixture.advanceTo(1);
  assert.equal(fixture.monitor.slotBytes(fixture.checkout), 100);
  result = {kind: "failed", durationMs: 0};
  fixture.release();
  await fixture.advanceTo(5);
  assert.deepEqual(fixture.minutes, [1, 2]);
  assert.equal(fixture.monitor.slotBytes(fixture.checkout), 100);
  result = {kind: "partial", bytes: 125, durationMs: 0};
  await fixture.advanceTo(13);
  assert.deepEqual(fixture.minutes, [1, 2, 6]);
  assert.equal(fixture.monitor.slotBytes(fixture.checkout), 125);
  result = {kind: "ok", bytes: 200, durationMs: 0};
  await fixture.advanceTo(32);
  assert.deepEqual(fixture.minutes, [1, 2, 6, 14]);
  assert.equal(fixture.monitor.slotBytes(fixture.checkout), 200);
});

for (const key of ["worktrees/task", "check-worktrees/live-check"]) {
  test(`leased Git checkout ${key} publishes growth on its next due rotation`, async t => {
    let bytes = 4096;
    const keys: string[] = [];
    const fixture = rotationFixture(t, async (_, key) => {
      keys.push(key);
      return {kind: "ok", bytes, durationMs: 0};
    }, key);
    await fixture.monitor.checkVolume();
    await fixture.advanceTo(1);
    const category = () => fixture.monitor.usage().categories.find(row => row.id === "worktrees")!.bytes;
    const before = category();
    const total = fixture.monitor.usage().totalBytes!;
    assert.ok(before >= bytes);
    const growth = 32 * 2 ** 20;
    bytes += growth;
    await fixture.advanceTo(2);
    assert.equal(category(), before);
    await fixture.advanceTo(3);
    assert.deepEqual(keys, [key, key]);
    assert.deepEqual(fixture.minutes, [1, 3]);
    assert.equal(category(), before + growth);
    assert.equal(fixture.monitor.usage().totalBytes, total + growth);
  });
}

for (const [label, failed, stdout] of [
  ["failed command with a valid total", true, "24\tcheckout\n"],
  ["successful command with malformed stdout", false, "checkout: unknown\n"],
] as const) {
  test(`unit measurer rejects a ${label}`, async t => {
    t.mock.timers.enable({apis: ["Date"], now: 1000});
    const root = tempDir("invalid-du-");
    mkdirSync(join(root, "worktrees/task"), {recursive: true});
    const measure = unitMeasurer(async () => ({stdout, failed, partial: failed}));
    assert.deepEqual(await measure(root, "worktrees/task", new AbortController().signal), {kind: "failed", durationMs: 0});
  });
}

test("ten deadlines stop a change walk once and run largest first without a rest", async t => {
  t.mock.timers.enable({apis: ["Date", "setTimeout"], now: 1000});
  const started: string[] = [];
  const completed: string[] = [];
  let end!: () => void;
  let current!: AbortSignal;
  const queue = new StorageUnitQueue({resolveRoot: () => "/", now: Date.now, changed() {},
    rank: key => Number(key) || 0, result: key => { completed.push(key); },
    async measure(_, key, signal) {
      started.push(key);
      current = signal;
      await new Promise<void>(resolve => { end = resolve; signal.addEventListener("abort", resolve.bind(null, undefined), {once: true}); });
      return {kind: "ok", bytes: 1, durationMs: 1};
    },
  });
  const tick = async (ms: number) => {
    await new Promise<void>(done => setImmediate(done));
    t.mock.timers.tick(ms);
    await new Promise<void>(done => setImmediate(done));
  };
  queue.request("slow", "change");
  await tick(1);
  queue.request("leased", "lifecycle");
  for (let i = 1; i <= 10; i++) queue.request(String(i), "deadline");
  assert.equal(current.aborted, true);
  for (let i = 10; i > 0; i--) {
    await tick(1);
    assert.equal(started.at(-1), String(i));
    end();
  }
  await tick(1001);
  assert.equal(started.at(-1), "leased");
  end();
  await tick(1001);
  assert.equal(started.at(-1), "slow");
  queue.request("11", "deadline");
  assert.equal(current.aborted, false);
  end();
  await tick(1);
  end();
  await tick(1);
  assert.deepEqual(completed, ["10", "9", "8", "7", "6", "5", "4", "3", "2", "1", "leased", "slow", "11"]);
});

test("a timed-out deadline retries once at normal priority", async t => {
  const priorities: Array<string | undefined> = [];
  const queue = new StorageUnitQueue({resolveRoot: () => "/", now: Date.now, changed() {}, result() {},
    async measure(_, __, ___, priority) {
      priorities.push(priority);
      return {kind: "failed", durationMs: 300_000};
    },
  });
  queue.request("folder", "deadline");
  await t.waitFor(() => assert.equal(queue.count, 0));
  assert.deepEqual(priorities, [undefined, "normal"]);
});
