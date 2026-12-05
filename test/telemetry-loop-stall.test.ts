import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import perfHooks from "node:perf_hooks";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

// `mission.daemon.loop_stall`: what the watchdog's stall record becomes once collection is on,
// and that it leaves nothing behind while collection is off.

const home = tempDir("mission-telemetry-loop-stall-");
// Set before importing anything that resolves the state dir.
process.env.HARNESS_HOME = join(home, "state");

const { closeDb, openDb } = await import("../src/server/db.ts");
const { setTelemetryConfig } = await import("../src/server/telemetry/config.ts");
const { registerBuiltinTelemetry } = await import("../src/server/telemetry/service.ts");
const { observeLoopStall } = await import("../src/server/telemetry/diagnostics.ts");
const { DAEMON_LOOP_STALL_EVENT, TELEMETRY_EVENTS } = await import("../src/shared/telemetry-catalog.ts");
const { startLoopWatchdog } = await import("../src/server/loop-watchdog.ts");

registerBuiltinTelemetry();

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  const d = openDb();
  d.exec("DELETE FROM telemetry_journal");
  d.exec("DELETE FROM telemetry_source_identities");
  d.exec("DELETE FROM app_config");
});

const stall = { startedAt: 1_796_000_000_000, blockedMs: 152_003.4, p99DelayMs: 35, maxDelayMs: 152_010, capture: "captured" as const };

function journal() {
  return openDb().prepare("SELECT name, source_kind, facts_json, occurred_at FROM telemetry_journal").all() as unknown as Array<{
    name: string; source_kind: string; facts_json: string; occurred_at: number;
  }>;
}

test("the stall event is registered and its facts admit no stack, path or function name", () => {
  assert.equal(TELEMETRY_EVENTS["mission.daemon.loop_stall"], DAEMON_LOOP_STALL_EVENT);
  const facts = { duration_ms: 6_000, p99_delay_ms: 5_990, max_delay_ms: 6_010, capture: "rate_limited" };
  assert.equal(DAEMON_LOOP_STALL_EVENT.facts.safeParse(facts).success, true);
  assert.equal(DAEMON_LOOP_STALL_EVENT.facts.safeParse({ ...facts, top_frame: "runQuery (index.mjs:1:2)" }).success, false);
  assert.equal(DAEMON_LOOP_STALL_EVENT.facts.safeParse({ ...facts, capture: "whatever" }).success, false);
});

test("with collection off, a stall records nothing and mints no identity", () => {
  assert.deepEqual(observeLoopStall(stall), { kind: "disabled" });
  assert.deepEqual(journal(), []);
  assert.equal((openDb().prepare("SELECT COUNT(*) AS n FROM app_config").get() as { n: number }).n, 0);
});

test("with collection on, a stall is one journal fact, and reporting the same stall again is a duplicate", () => {
  assert.equal(setTelemetryConfig({ enabled: true }).ok, true);
  assert.equal(observeLoopStall(stall).kind, "accepted");
  assert.equal(observeLoopStall(stall).kind, "duplicate");
  const rows = journal();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.name, "mission.daemon.loop_stall");
  assert.equal(rows[0]!.source_kind, "mission.daemon");
  assert.deepEqual(JSON.parse(rows[0]!.facts_json), { duration_ms: 152_003, p99_delay_ms: 35, max_delay_ms: 152_010, capture: "captured" });
  // The fact is dated when the stall ended, not when its record arrived.
  assert.equal(rows[0]!.occurred_at, Math.round(stall.startedAt + stall.blockedMs));
  // A different stall in the same boot is its own fact.
  assert.equal(observeLoopStall({ ...stall, startedAt: stall.startedAt + 60_000, capture: "rate_limited" }).kind, "accepted");
  assert.equal(journal().length, 2);
});

/** Spins the main thread, so the watchdog sees a real stall. */
function blockTheMainThreadSynchronously(ms: number): number {
  const until = Date.now() + ms;
  let spins = 0;
  while (Date.now() < until) spins += 1;
  return spins;
}

test("a real stall, through the watchdog wired to telemetry as the daemon wires it, is one mission.daemon.loop_stall fact", async (t) => {
  assert.equal(setTelemetryConfig({ enabled: true }).ok, true);
  const results: Array<{ kind: string }> = [];
  const lines: string[] = [];
  // A pass-through spy gives us the watchdog's own live histogram for the warm-up.
  const monitor = t.mock.method(perfHooks, "monitorEventLoopDelay");
  syncBuiltinESMExports();
  t.after(() => {
    monitor.mock.restore();
    syncBuiltinESMExports();
  });
  const watchdog = startLoopWatchdog({
    thresholdMs: 1_000, reportDir: join(home, "diagnostics", "loop-stalls"), workerLogsToStdout: false, log: (l) => lines.push(l),
    // The same hand-off as `startDaemonLoopWatchdog` in src/server/index.ts.
    onStall: (record) => { results.push(observeLoopStall(record)); },
  });
  try {
    assert.equal(await watchdog.ready, true);
    const histogram = monitor.mock.calls[0]!.result!;
    // Leave room for the stall above p99, even if sampling runs slowly on CI.
    const warmupDeadline = Date.now() + 20_000;
    const windowReady = () => histogram.count >= 200 && histogram.percentile(99.5) < 999_000_000;
    while (!windowReady() && Date.now() < warmupDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(windowReady(), `warm-up samples=${histogram.count} p99.5_ns=${histogram.percentile(99.5)}`);
    // Long enough for the capture to land inside the stall even on a loaded CI runner.
    blockTheMainThreadSynchronously(3_500);
    const until = Date.now() + 10_000;
    while (results.length === 0 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(results.map((r) => r.kind), ["accepted"]);
    const rows = journal();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.name, "mission.daemon.loop_stall");
    const facts = JSON.parse(rows[0]!.facts_json) as Record<string, unknown>;
    t.diagnostic(rows[0]!.facts_json);
    assert.deepEqual(Object.keys(facts).sort(), ["capture", "duration_ms", "max_delay_ms", "p99_delay_ms"]);
    assert.equal(facts.capture, "captured");
    assert.ok(Number(facts.duration_ms) >= 1_000 && Number(facts.duration_ms) <= 4_500, `duration_ms ${facts.duration_ms}`);
    assert.ok(Number(facts.max_delay_ms) >= 1_000, `max_delay_ms ${facts.max_delay_ms}`);
    assert.ok(Number(facts.p99_delay_ms) > 0 && Number(facts.p99_delay_ms) < 1_000, `p99_delay_ms ${facts.p99_delay_ms}`);
    // The fact matches the daemon.log line for the same stall.
    const line = lines.find((l) => l.startsWith("[watchdog] event_loop_blocked")) ?? "";
    assert.match(line, new RegExp(` ms=${facts.duration_ms} .* p99_ms=${facts.p99_delay_ms} max_ms=${facts.max_delay_ms} capture=captured `));
  } finally {
    await watchdog.stop();
  }
});

test("each finished storage reconcile captures bounded facts only when collection is enabled", async () => {
  const {observeStorageReconcile} = await import("../src/server/telemetry/diagnostics.ts");
  const {unfinishedReconcile} = await import("../src/server/storage-ledger-store.ts");
  const row = unfinishedReconcile({startedAt: Date.now(), trigger: "manual", nextIntervalMs: 12 * 3600_000, nextIntervalHours: 12});
  Object.assign(row, {finishedAt: row.startedAt + 30, durationMs: 30, outcome: "complete", walkedBytes: 500, absDriftBytes: 5});
  assert.equal(observeStorageReconcile(1, row).kind, "disabled");
  assert.deepEqual(journal(), []);
  setTelemetryConfig({enabled: true});
  assert.equal(observeStorageReconcile(1, row).kind, "accepted");
  assert.equal(observeStorageReconcile(1, row).kind, "duplicate");
  assert.equal(journal().length, 1);
  assert.deepEqual(JSON.parse(journal()[0]!.facts_json), {duration_ms: 30, drift_bp: 100, units: 0,
    units_kept: 0, unit_walks: 0, unit_walk_ms: 0, watcher: "off", trigger: "manual", outcome: "complete", interval_h: 12});

  // A large shrink can leave more absolute drift than the walked total.
  const shrink = {...row, finishedAt: row.startedAt + 60, absDriftBytes: 750, driftBytes: -750};
  assert.equal(observeStorageReconcile(2, shrink).kind, "accepted");
  const capped = journal().find(event => event.occurred_at === shrink.finishedAt);
  assert.ok(capped);
  assert.equal(JSON.parse(capped.facts_json).drift_bp, 10_000);
});

test("telemetry and reconcile history carry the selected back-off step with a scaled base interval", async t => {
  const {storageWatchListing} = await import("./helpers/storage-watch-listing.ts");
  const {StorageUsageMonitor} = await import("../src/server/storage-usage.ts");
  const {StorageLedgerStore} = await import("../src/server/storage-ledger-store.ts");
  const {observeStorageReconcile} = await import("../src/server/telemetry/diagnostics.ts");
  const db = openDb();
  const store = new StorageLedgerStore(db, {current: "scaled-interval", previous: null});
  setTelemetryConfig({enabled: true});
  let now = Date.now();
  const monitor = new StorageUsageMonitor({root: tempDir("storage-step-"), store, ledgerEnabled: true,
    reconciled: observeStorageReconcile, onChange() {},
    listDirectories: async () => storageWatchListing({directories: new Map([["", 1024], ["update-downloads", 1024]]), partial: null}),
    now: () => now, monotonicNow: () => now, directoryBytes: () => null,
    createWatch: transition => ({state: "live", start: () => transition("live"), stop() {}, removed() {}, walked() {}}),
  });
  const minute = 60_000;
  t.after(monitor.start({firstMeasureMs: minute, measureEveryMs: minute, volumeEveryMs: minute}));
  await monitor.checkVolume();
  for (const [minutes, hours] of [[1, 6], [2, 12], [4, 24]] as const) {
    now += minute;
    await monitor.measure();
    const row = store.latestReconcile()!;
    assert.equal(row.detail.nextIntervalHours, hours);
    assert.equal(row.detail.nextIntervalMs, minutes * minute);
    assert.equal(monitor.usage().nextDueAt, row.startedAt + minutes * minute);
    assert.ok(journal().some(event => JSON.parse(event.facts_json).interval_h === hours));
  }
  assert.equal(journal().length, 3);

  // Before the step was recorded, history rows contained only the scheduled delay.
  db.exec("UPDATE storage_reconciles SET detail_json = json_remove(detail_json, '$.nextIntervalHours')");
  assert.equal(store.latestReconcile()!.detail.nextIntervalMs, 4 * minute);
  assert.equal(store.latestReconcile()!.detail.nextIntervalHours, undefined);
});
