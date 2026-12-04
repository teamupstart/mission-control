import assert from "node:assert/strict";
import test from "node:test";
import {storageWatchListing} from "./helpers/storage-watch-listing.ts";
import { watcherModeFor, type ChangeReport, type WatchState } from "../src/server/storage-watch.ts";

test("recursive watching defaults to macOS and accepts explicit on and off on each platform", () => {
  for (const platform of ["darwin", "linux", "win32"] as const) {
    assert.equal(watcherModeFor(platform, {}), platform === "darwin" ? "start" : "unsupported");
    assert.equal(watcherModeFor(platform, {MISSION_STORAGE_WATCH: "on"}), "start");
    assert.equal(watcherModeFor(platform, {MISSION_STORAGE_WATCH: "off"}), "disabled");
  }
});

test("a live stream backs off small-drift checks, drops to six hours on loss and sizes only dirty checkouts", async t => {
  const {StorageUsageMonitor} = await import("../src/server/storage-usage.ts");
  const {tempDir} = await import("./temp-root.mjs");
  const {mkdirSync} = await import("node:fs");
  const {join} = await import("node:path");
  const root = tempDir("storage-schedule-");
  const key = "worktrees/task";
  mkdirSync(join(root, key), {recursive: true});
  const hour = 3600_000;
  t.mock.timers.enable({apis: ["Date", "setInterval", "setTimeout"], now: 1000});
  const walked: string[] = [];
  let publish!: (msg: ChangeReport) => void;
  let unavailable!: () => void;
  let failure = false;
  const monitor = new StorageUsageMonitor({root, ledgerEnabled: true, leasedUnitPaths: () => [join(root, key)],
    measureUnit: async (_, unit) => { walked.push(unit); return {kind: "ok", bytes: 1024, durationMs: 0}; },
    listDirectories: async () => storageWatchListing({directories: new Map([["", 1024], ["worktrees", 1024], [key, 1024]]), partial: failure ? "partial" : null}),
    monotonicNow: Date.now, directoryBytes: () => null, onChange() {},
    createWatch(transition, report) {
      publish = report;
      const watcher = {state: "live" as WatchState,
        start() { transition("live"); }, stop() {}, removed() {}, walked() {}};
      unavailable = () => { watcher.state = "unavailable"; transition("unavailable"); };
      return watcher;
    },
  });
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(done => setImmediate(done));
    t.mock.timers.tick(1);
    await new Promise<void>(done => setImmediate(done));
  };
  t.after(monitor.start({firstMeasureMs: hour, measureEveryMs: 6 * hour, volumeEveryMs: hour}));
  await monitor.checkVolume();
  await tick(30_000);
  const initial = walked.length;
  assert.ok(initial > 0);
  await tick(600_000);
  assert.equal(walked.length, initial);
  publish({type: "events", postedAt: Date.now(), containers: [], units: [[key, {events: 1, growthBytes: 20 * 2 ** 20,
    unbased: false, unbasedBytes: 0, burst: false, unsized: false}]]});
  await tick(29_000);
  assert.equal(walked.length, initial);
  await tick(1100);
  assert.equal(walked.length, initial + 1);
  const interval = async () => {
    await monitor.measure();
    return monitor.usage().nextDueAt! - monitor.usage().startedAt!;
  };
  assert.equal(await interval(), 6 * hour);
  assert.equal(await interval(), 12 * hour);
  assert.equal(await interval(), 24 * hour);
  failure = true;
  assert.equal(await interval(), 6 * hour);
  unavailable();
  failure = false;
  assert.equal(await interval(), 6 * hour);
});

// Each final walk makes only one cutoff decisive: 1% of 100 MiB is 1 MiB,
// whereas 1% of 200 GiB is 2 GiB. du reports in KiB.
for (const {boundary, walkedTotal, cutoff} of [
  {boundary: "1%", walkedTotal: 100 * 2 ** 20, cutoff: 2 ** 20},
  {boundary: "1 GiB", walkedTotal: 200 * 2 ** 30, cutoff: 2 ** 30},
]) {
  for (const {position, drift, nextHours} of [
    {position: "one KiB below", drift: cutoff - 1024, nextHours: 24},
    {position: "at", drift: cutoff, nextHours: 6},
    {position: "one KiB above", drift: cutoff + 1024, nextHours: 6},
  ]) {
    test(`complete live reconcile with absolute drift ${position} ${boundary} schedules the next check in ${nextHours} hours`, async t => {
      const {StorageUsageMonitor} = await import("../src/server/storage-usage.ts");
      const {tempDir} = await import("./temp-root.mjs");
      const hour = 3600_000;
      let bytes = walkedTotal + drift;
      t.mock.timers.enable({apis: ["Date", "setTimeout", "setInterval"], now: 1000});
      const monitor = new StorageUsageMonitor({
        root: tempDir("storage-drift-"), ledgerEnabled: true, onChange() {},
        listDirectories: async () => storageWatchListing({directories: new Map([["", bytes], ["update-downloads", bytes]]), partial: null}),
        monotonicNow: Date.now, directoryBytes: () => null,
        createWatch: transition => ({state: "live", start: () => transition("live"), stop() {}, removed() {}, walked() {}}),
      });
      t.after(monitor.start({firstMeasureMs: hour, measureEveryMs: 6 * hour, volumeEveryMs: hour}));
      await monitor.checkVolume();
      await monitor.measure();
      await monitor.measure();
      const before = monitor.usage();
      assert.equal(before.nextDueAt! - before.startedAt!, 12 * hour);

      bytes = walkedTotal;
      await monitor.measure();
      const after = monitor.usage();
      assert.equal(after.tracking?.watcher, "live");
      assert.equal(after.reconcile?.outcome, "complete");
      assert.equal(after.reconcile.driftBytes, -drift);
      assert.equal(after.reconcile.absDriftBytes, drift);
      assert.equal(after.nextDueAt! - after.startedAt!, nextHours * hour);
    });
  }
}

test("losing a live watcher immediately rotates leased checkouts, resumes timed rotation and discards stale changes", async t => {
  const {StorageUsageMonitor} = await import("../src/server/storage-usage.ts");
  const {tempDir} = await import("./temp-root.mjs");
  const {mkdirSync} = await import("node:fs");
  const {join} = await import("node:path");
  const root = tempDir("storage-watch-loss-");
  const leased = "worktree-pools/example/1";
  const idle = "worktree-pools/example/2";
  for (const key of [leased, idle]) mkdirSync(join(root, key), {recursive: true});

  t.mock.timers.enable({apis: ["Date", "setInterval", "setTimeout"], now: 1000});
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(done => setImmediate(done));
  };
  const walked: string[] = [];
  let changeState!: (state: WatchState) => void;
  let publish!: (msg: ChangeReport) => void;
  const monitor = new StorageUsageMonitor({root, ledgerEnabled: true, onChange() {},
    leasedUnitPaths: () => [join(root, leased)],
    measureUnit: async (_, key) => { walked.push(key); return {kind: "ok", bytes: 1024, durationMs: 0}; },
    createWatch(transition, report) {
      let state: WatchState = "off";
      changeState = next => { state = next; transition(next); };
      publish = report;
      return {get state() { return state; }, start: () => changeState("live"), stop() {}, removed() {}, walked() {}};
    },
  });
  const hour = 3600_000;
  t.after(monitor.start({firstMeasureMs: hour, measureEveryMs: 6 * hour, volumeEveryMs: hour}));
  await monitor.checkVolume();
  await tick(30_000);
  await tick(1);
  assert.deepEqual(walked, [leased], "live catch-up sizes the lease");

  publish({type: "events", postedAt: Date.now(), containers: [], units: [[idle, {
    events: 1, growthBytes: 0, unbasedBytes: 0, unbased: true, burst: false, unsized: true,
  }]]});
  const pending = () => monitor.usage().tracking!.pendingUnits;
  assert.equal(pending(), 0, "the changed idle checkout is still in its quiet period");
  changeState("unavailable");
  assert.equal(pending(), 1, "watcher loss immediately queues the recently measured lease");
  await tick(1001);
  assert.deepEqual(walked, [leased, leased]);
  assert.equal(pending(), 0);

  // Past even the longest fallback interval, with no more file events.
  await tick(16 * 60_000);
  await tick(1);
  assert.deepEqual(walked, [leased, leased, leased], "the rotation timer sizes the lease again");
  assert.equal(pending(), 0);

  changeState("live");
  await tick(30_000);
  await tick(1001);
  assert.deepEqual(walked, [leased, leased, leased, leased], "only the lease needs catch-up after recovery");
  assert.equal(pending(), 0, "the recovered watcher has no work from the old stream");
});

for (const mode of ["known", "partial", "unbased", "burst", "unsized", "net-zero", "no-limit"] as const) {
  test(`three-minute deadline with a held or incomplete walk: ${mode}`, async t => {
    const {StorageUsageMonitor} = await import("../src/server/storage-usage.ts");
    const {tempDir} = await import("./temp-root.mjs");
    const {join} = await import("node:path");
    const {mkdirSync} = await import("node:fs");
    const root = tempDir("storage-deadline-");
    const key = "worktrees/task";
    const path = join(root, key);
    mkdirSync(path, {recursive: true});
    t.mock.timers.enable({apis: ["Date", "setTimeout", "setInterval"], now: 1_000_000});
    let publish!: (msg: ChangeReport) => void;
    const acknowledgments: Array<[string, number, string]> = [];
    let initial = true;
    let release!: () => void;
    const monitor = new StorageUsageMonitor({root, ledgerEnabled: true, onChange() {},
      leasedUnitPaths: () => [path], storageThresholds: () => mode === "no-limit" ? null : {warning: 1100, limit: 1200},
      createWatch(transition, report) {
        publish = report;
        return {state: "live", start: () => transition("live"), stop() {}, removed() {},
          walked(key, at, reason) { acknowledgments.push([key, at, reason]); }};
      },
      async measureUnit() {
        if (initial) return {kind: "ok", bytes: 1000, durationMs: 0};
        if (mode === "partial") return {kind: "partial", bytes: 1040, durationMs: 1};
        await new Promise<void>(done => { release = done; });
        return {kind: "ok", bytes: 1120, durationMs: 0};
      },
    });
    const tick = async (ms: number) => {
      t.mock.timers.tick(ms);
      await new Promise<void>(done => setImmediate(done));
    };
    t.after(monitor.start({firstMeasureMs: 3600_000, measureEveryMs: 6 * 3600_000, volumeEveryMs: 3600_000}));
    await monitor.checkVolume();
    await tick(31_000);
    await tick(1);
    initial = false;
    const before = monitor.usage().totalBytes!;
    const at = Date.now();
    const update = (growthBytes: number) => publish({type: "events", postedAt: Date.now(), containers: [], units: [[key, {
      events: 1, growthBytes, unbasedBytes: mode === "unbased" ? 120 : 0, unbased: mode === "unbased",
      unsized: mode === "unsized", burst: mode === "burst",
    }]]});
    update(mode === "unbased" ? 0 : 120);
    await tick(31_000);
    await tick(1);
    if (mode === "net-zero") update(0);
    await tick(148_000);
    assert.equal(monitor.usage().tracking!.unconfirmedUnits, 0);
    assert.equal(monitor.usage().totalBytes, before + (mode === "partial" ? 40 : 0));
    await tick(2000);
    const uncertain = mode === "unbased" || mode === "burst" || mode === "unsized";
    assert.equal(monitor.usage().tracking!.unconfirmedUnits, uncertain ? 1 : 0);
    const raised = mode === "known" || mode === "partial";
    assert.equal(monitor.usage().totalBytes, before + (raised ? 120 : 0));
    if (raised) assert.deepEqual(acknowledgments.at(-1), [key, at, "raised"]);
    release?.();
    await tick(1);
    assert.equal(monitor.usage().tracking!.unconfirmedUnits, 0);
  });
}

for (const signal of ["burst", "unsized"] as const) {
  test(`a held ${signal} walk warns only after three minutes near the storage threshold`, async t => {
    const {StorageUsageMonitor} = await import("../src/server/storage-usage.ts");
    const {tempDir} = await import("./temp-root.mjs");
    const root = tempDir("storage-warning-band-");
    t.mock.timers.enable({apis: ["Date", "setTimeout", "setInterval"], now: 1000});
    const gib = 2 ** 30;
    let limit = 100 * gib;
    let publish!: (msg: ChangeReport) => void;
    let finish!: () => void;
    const monitor = new StorageUsageMonitor({root, ledgerEnabled: true, onChange() {},
      storageThresholds: () => ({warning: limit * 0.9, limit}),
      createWatch(transition, report) {
        publish = report;
        return {state: "live", start: () => transition("live"), stop() {}, removed() {}, walked() {}};
      },
      async measureUnit() {
        await new Promise<void>(done => { finish = done; });
        return {kind: "ok", bytes: 1024, durationMs: 0};
      },
    });
    const hour = 3600_000;
    t.after(monitor.start({firstMeasureMs: hour, measureEveryMs: 6 * hour, volumeEveryMs: hour}));
    await monitor.checkVolume();
    const tick = async (ms: number) => {
      t.mock.timers.tick(ms);
      await new Promise<void>(done => setImmediate(done));
    };
    publish({type: "events", postedAt: Date.now(), containers: [], units: [["worktrees/build", {
      events: signal === "burst" ? 1000 : 1, growthBytes: 0, unbasedBytes: 0, unbased: true,
      burst: signal === "burst", unsized: signal === "unsized",
    }]]});
    const uncertain = () => monitor.usage().tracking!.unconfirmedUnits;
    await tick(31_000);
    await tick(1);
    assert.equal(typeof finish, "function", "the folder is still scheduled for measurement far below the limit");
    await tick(181_000);
    assert.equal(uncertain(), 0);
    limit = gib;
    await tick(1000);
    await tick(120_000);
    limit = 100 * gib;
    await tick(61_000);
    assert.equal(uncertain(), 0, "leaving the warning band cancels a running warning clock");
    limit = gib;
    await tick(1000);
    assert.equal(uncertain(), 0);
    await tick(181_000);
    assert.equal(uncertain(), 1, "a fresh deadline near the threshold raises the uncertainty warning");
    finish();
    await tick(1);
    assert.equal(uncertain(), 0);
  });
}

test("fallback rotation measures an unconfirmed updater folder until its warning settles", async t => {
  const {StorageUsageMonitor} = await import("../src/server/storage-usage.ts");
  const {tempDir} = await import("./temp-root.mjs");
  const {mkdirSync} = await import("node:fs");
  const {join} = await import("node:path");
  const root = tempDir("storage-uncertain-updater-");
  const key = "update-downloads";
  mkdirSync(join(root, key));
  t.mock.timers.enable({apis: ["Date", "setTimeout", "setInterval"], now: 1000});
  let state: WatchState = "live";
  let transition!: (next: WatchState) => void;
  let publish!: (msg: ChangeReport) => void;
  let complete = false;
  const walks: string[] = [];
  const monitor = new StorageUsageMonitor({root, ledgerEnabled: true, onChange() {},
    storageThresholds: () => ({warning: 1100, limit: 1200}),
    createWatch(onState, onReport) {
      transition = onState;
      publish = onReport;
      return {get state() { return state; }, start: () => transition(state), stop() {}, removed() {}, walked() {}};
    },
    async measureUnit(_, unit) {
      walks.push(unit);
      return complete ? {kind: "ok", bytes: 1024, durationMs: 0} : {kind: "failed", durationMs: 1};
    },
  });
  const hour = 3600_000;
  t.after(monitor.start({firstMeasureMs: hour, measureEveryMs: 6 * hour, volumeEveryMs: hour}));
  await monitor.checkVolume();
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(done => setImmediate(done));
  };
  publish({type: "events", postedAt: Date.now(), containers: [], units: [[key, {
    events: 1, growthBytes: 0, unbasedBytes: 0, unbased: true, burst: false, unsized: true,
  }]]});
  await tick(180_001);
  await tick(1);
  assert.equal(monitor.usage().tracking!.unconfirmedUnits, 1);
  const liveWalks = walks.length;
  state = "unavailable";
  transition(state);
  await tick(1);
  assert.deepEqual(walks.slice(liveWalks), [key]);
  assert.equal(monitor.usage().tracking!.unconfirmedUnits, 1, "a failed fallback walk keeps the warning");
  complete = true;
  await tick(16 * 60_000);
  await tick(1);
  assert.deepEqual(walks.slice(liveWalks), [key, key]);
  assert.equal(monitor.usage().tracking!.unconfirmedUnits, 0);
  await tick(16 * 60_000);
  await tick(1);
  assert.equal(walks.length, liveWalks + 2, "a confirmed, unleased folder leaves rotation");
});

test("the supervisor backs off short-lived ready workers, resets after a stable minute and logs each failure once", async t => {
  const {StorageWatch} = await import("../src/server/storage-watch.ts");
  const {EventEmitter} = await import("node:events");
  class Thread extends EventEmitter {
    unref() {}
    async terminate() { return 0; }
    postMessage() {}
  }
  const before = process.env.MISSION_STORAGE_WATCH;
  t.after(() => {
    if (before === undefined) delete process.env.MISSION_STORAGE_WATCH;
    else process.env.MISSION_STORAGE_WATCH = before;
  });
  t.mock.timers.enable({apis: ["Date", "setTimeout"]});
  t.mock.method(performance, "now", () => Date.now());
  const warned = t.mock.method(console, "warn", () => {});
  const threads: Thread[] = [];
  const states: string[] = [];
  const startError = new Error("missing watcher module");
  let failStart = false;
  const watch = new StorageWatch(state => states.push(state), () => {}, () => {
    if (failStart) throw startError;
    const thread = new Thread();
    threads.push(thread);
    return thread;
  });
  process.env.MISSION_STORAGE_WATCH = "off";
  watch.start("/");
  assert.equal(threads.length, 0);
  process.env.MISSION_STORAGE_WATCH = "on";
  watch.start("/");
  assert.equal(watch.state, "unavailable");
  for (const [index, delay] of [5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000].entries()) {
    if (index < 3) {
      threads[index]!.emit("message", {type: "ready"});
      assert.equal(watch.state, "live");
      t.mock.timers.tick(59_999);
    }
    threads[index]!.emit("exit", 1);
    assert.equal(watch.state, "unavailable");
    t.mock.timers.tick(delay - 1);
    assert.equal(threads.length, index + 1);
    t.mock.timers.tick(1);
    assert.equal(threads.length, index + 2);
  }
  assert.equal(warned.mock.callCount(), 8);
  assert.deepEqual(warned.mock.calls[0]!.arguments, ["[mission-control] storage watcher failed:", "worker exited with code 1"]);
  threads.at(-1)!.emit("message", {type: "ready"});
  t.mock.timers.tick(60_000);
  const watchError = new Error("file event stream failed");
  threads.at(-1)!.emit("error", watchError);
  threads.at(-1)!.emit("exit", 1);
  assert.equal(warned.mock.callCount(), 9);
  assert.deepEqual(warned.mock.calls.at(-1)!.arguments, ["[mission-control] storage watcher failed:", watchError]);
  failStart = true;
  t.mock.timers.tick(4999);
  assert.equal(warned.mock.callCount(), 9);
  t.mock.timers.tick(1);
  assert.equal(warned.mock.callCount(), 10);
  assert.deepEqual(warned.mock.calls.at(-1)!.arguments, ["[mission-control] storage watcher failed:", startError]);
  failStart = false;
  t.mock.timers.tick(10000);
  assert.equal(threads.length, 10);
  watch.stop();
  threads.at(-1)!.emit("exit", 1);
  t.mock.timers.tick(600000);
  assert.equal(warned.mock.callCount(), 10);
  assert.equal(threads.length, 10);
  assert.deepEqual(states, ["unavailable", "live", "unavailable", "live", "unavailable", "live", "unavailable", "live", "unavailable", "off"]);
});

test("an adopting reconcile settles an overdue estimate and a later report remains dirty", async t => {
  const {StorageUsageMonitor} = await import("../src/server/storage-usage.ts");
  const {tempDir} = await import("./temp-root.mjs");
  const key = "worktrees/check";
  const removals: string[] = [];
  const root = tempDir("watch-adoption-");
  const hour = 3600_000;
  let publish!: (report: ChangeReport) => void;
  let allowListing!: () => void;
  const acknowledgments: Array<[string, number, string]> = [];
  t.mock.timers.enable({apis: ["Date", "setTimeout", "setInterval"], now: 10_000});
  const monitor = new StorageUsageMonitor({root, ledgerEnabled: true, onChange() {},
    storageThresholds: () => ({warning: 1000, limit: 2000}),
    measureUnit: async () => ({kind: "failed", durationMs: 1}),
    monotonicNow: Date.now, directoryBytes: () => null,
    async listDirectories() {
      await new Promise<void>(done => { allowListing = done; });
      return storageWatchListing({directories: new Map([["", 1024], ["worktrees", 1024], [key, 1024]]), partial: null});
    },
    createWatch(transition, report) {
      publish = report;
      return {state: "live", start: () => transition("live"), stop() {}, removed(key) { removals.push(key); },
        walked(key, at, reason) { acknowledgments.push([key, at, reason]); }};
    },
  });
  t.after(monitor.start({firstMeasureMs: hour, measureEveryMs: 6 * hour, volumeEveryMs: hour}));
  await monitor.checkVolume();
  const report = () => publish({type: "events", postedAt: Date.now(), containers: [], units: [[key, {
    events: 1, growthBytes: 0, unbasedBytes: 1024, unbased: true, burst: false, unsized: true,
  }]]});
  report();
  t.mock.timers.tick(180001);
  await new Promise<void>(done => setImmediate(done));
  assert.equal(monitor.usage().tracking!.unconfirmedUnits, 1);
  const started = Date.now();
  const reconcile = monitor.measure();
  t.mock.timers.tick(1);
  report();
  allowListing();
  await reconcile;
  assert.equal(monitor.usage().tracking!.unconfirmedUnits, 0);
  assert.ok(acknowledgments.some(([k, at, reason]) => k === key && at === started && reason === "measured"));
  t.mock.timers.tick(182000);
  assert.equal(monitor.usage().tracking!.unconfirmedUnits, 1);
  assert.equal(monitor.usage().totalBytes, 1024);
  monitor.touched(root + "/" + key, "removed");
  assert.ok(removals.includes(key));
  assert.equal(monitor.usage().tracking!.unconfirmedUnits, 0);
});
