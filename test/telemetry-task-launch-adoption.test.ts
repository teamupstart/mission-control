import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { MetricPointDto, MetricsBatchPayload } from "../src/server/telemetry/projection.ts";
import { tempDir } from "./temp-root.mjs";

// The adoption panels count installations by two existing source facts. These tests pin the
// owner path and consent rules that feed them, and the contracts both dashboards query.
const home = tempDir("mission-telemetry-task-launch-");
process.env.MISSION_HOME = join(home, "state");

const { closeDb, openDb } = await import("../src/server/db.ts");
const { setTelemetryConfig } = await import("../src/server/telemetry/config.ts");
const { runProjectionPass } = await import("../src/server/telemetry/projection.ts");
const { captureTelemetryHealth } = await import("../src/server/telemetry/health.ts");
const { registerBuiltinTelemetry } = await import("../src/server/telemetry/service.ts");
const { observeDispatchFinished, resetSessionTelemetryForTesting } = await import("../src/server/telemetry/sessions.ts");
const { resetUsedBytesCache } = await import("../src/server/telemetry/store.ts");
const { DISPATCH_FINISHED_EVENT, SESSION_STARTED_EVENT, TELEMETRY_METRICS } = await import("../src/shared/telemetry-catalog.ts");
const { TELEMETRY_EXPORT_SHAPE_IDS, exportedInstruments } = await import("../src/shared/telemetry-export-shapes.ts");
const { TASK_LAUNCH_SOURCES, dashboardSpecs, launchedInRange, launchedPerDay, makeDashboard, metricName } =
  await import("../scripts/observability/dashboards.ts");

registerBuiltinTelemetry();
const DAY = 86_400_000;
const T0 = Math.floor(1_800_000_000_000 / DAY) * DAY;

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => {
  const d = openDb();
  const tables = d.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'telemetry_%'
    AND name NOT IN ('telemetry_byte_total','telemetry_delivery_totals')`).all() as Array<{ name: string }>;
  for (const { name } of tables) d.exec(`DELETE FROM ${name}`);
  d.exec("DELETE FROM app_config");
  resetUsedBytesCache();
  resetSessionTelemetryForTesting();
});

function launch(taskId: string, now: number, outcome: "launched" | "failed" = "launched") {
  return observeDispatchFinished({ taskId, agent: "claude", runtime: "sdk", taskKind: "ship", resolvedModel: null,
    resolvedEffort: null, resolutionSource: "task", repoCount: 1, outcome, now });
}
function exportedDispatchPoints(): MetricPointDto[] {
  return (openDb().prepare("SELECT payload_json FROM telemetry_batches WHERE signal='metrics'").all() as Array<{ payload_json: string }>)
    .flatMap((row) => (JSON.parse(row.payload_json) as MetricsBatchPayload).metrics)
    .filter((point) => point.name === "mission.dispatches");
}

test("with collection off a launch is not captured, and without a destination nothing is exported", () => {
  assert.equal(setTelemetryConfig({ enabled: false }, T0).ok, true);
  assert.equal(launch("task-off", T0 + 1000).kind, "disabled");
  assert.equal((openDb().prepare("SELECT COUNT(*) AS n FROM telemetry_journal").get() as { n: number }).n, 0);

  assert.equal(setTelemetryConfig({ enabled: true }, T0).ok, true);
  launch("task-local", T0 + 2000);
  runProjectionPass(T0 + 3000);
  assert.deepEqual(exportedDispatchPoints(), [], "collection alone opts no destination in");
});

test("many launches in a day export one launched stream, dated by its latest launch", () => {
  assert.equal(setTelemetryConfig({ enabled: true, user: { enabled: true, endpoint: "http://127.0.0.1:9/" } }, T0).ok, true);
  for (const [i, at] of [T0 + 3_600_000, T0 + 7_200_000, T0 + 10_800_000].entries()) {
    launch(`task-${i}`, at);
    runProjectionPass(at + 1000);
  }
  launch("task-failed", T0 + 14_400_000, "failed");
  runProjectionPass(T0 + 14_401_000);
  const launched = exportedDispatchPoints().filter((p) => p.attributes.outcome === "launched");
  assert.deepEqual(launched.map((p) => [p.value, p.endTimeMs]), [[1, T0 + 3_600_000], [2, T0 + 7_200_000], [3, T0 + 10_800_000]]);
  assert.equal(new Set(launched.map((p) => JSON.stringify(p.attributes))).size, 1);
  assert.ok(exportedDispatchPoints().some((p) => p.attributes.outcome === "failed"), "a failed dispatch is a separate stream");
});

// The panels' "first appeared" rule is only exact if a launch stream gets a point solely when a launch contributes.
for (const temporality of ["cumulative", "delta"] as const) {
  test(`an idle ${temporality} installation never re-sends its launch stream`, () => {
    assert.equal(setTelemetryConfig({ enabled: true, user: { enabled: true, endpoint: "http://127.0.0.1:9/", temporality } }, T0).ok, true);
    launch("task-once", T0 + 3_600_000);
    runProjectionPass(T0 + 3_601_000);
    for (const at of [T0 + 2 * 3_600_000, T0 + DAY, T0 + 5 * DAY]) {
      captureTelemetryHealth(at);
      runProjectionPass(at + 1000);
    }
    const launched = exportedDispatchPoints().filter((p) => p.attributes.outcome === "launched");
    assert.deepEqual(launched.map((p) => p.value), [1], "one point, from the launch itself");
  });
}

// A restart resets the stream, so the panels count any point in a window instead of growth.
test("a shape cycle or a re-enable restarts the launch stream without a point until the next launch", () => {
  const endpoint = "http://127.0.0.1:9/";
  assert.equal(setTelemetryConfig({ enabled: true, user: { enabled: true, endpoint } }, T0).ok, true);
  for (const [i, at] of [T0 + 3_600_000, T0 + 7_200_000].entries()) { launch(`task-before-${i}`, at); runProjectionPass(at + 1000); }
  const restarts: Array<[string, () => void]> = [
    ["shape cycle", () => {
      assert.equal(setTelemetryConfig({ user: { enabled: true, endpoint, exportShape: "datadog-lean" } }, T0 + DAY).ok, true);
      assert.equal(setTelemetryConfig({ user: { enabled: true, endpoint, exportShape: "full" } }, T0 + DAY + 1000).ok, true);
    }],
    ["re-enable", () => {
      assert.equal(setTelemetryConfig({ enabled: false }, T0 + DAY).ok, true);
      assert.equal(setTelemetryConfig({ enabled: true }, T0 + DAY + 1000).ok, true);
    }],
  ];
  const launched = () => exportedDispatchPoints().filter((p) => p.attributes.outcome === "launched");
  for (const [name, restart] of restarts) {
    const priorTotal = launched().at(-1)!.value;
    restart();
    // Withdrawal purges queued batches, so count from what remains after the restart.
    const baseline = launched().length;
    captureTelemetryHealth(T0 + DAY + 60_000);
    runProjectionPass(T0 + DAY + 61_000);
    assert.equal(launched().length, baseline, `${name}: no point without a launch`);
    launch(`task-after-${name}`, T0 + DAY + 3_600_000);
    runProjectionPass(T0 + DAY + 3_601_000);
    assert.equal(launched().length, baseline + 1, `${name}: the next launch exports one point`);
    assert.ok(launched().at(-1)!.value <= priorTotal, `${name}: restarted at or below the earlier total ${priorTotal}`);
  }
});

test("the launch sources are catalog instruments whose filter label and value the source event can carry", () => {
  const events = { "mission.dispatches": DISPATCH_FINISHED_EVENT, "mission.sessions.started": SESSION_STARTED_EVENT };
  for (const { instrument, label, value } of TASK_LAUNCH_SOURCES) {
    assert.ok(TELEMETRY_METRICS[instrument]!.dimensions.includes(label), `${instrument} keeps ${label}`);
    const shape = events[instrument].facts.shape as Record<string, { safeParse(v: unknown): { success: boolean } }>;
    assert.equal(shape[label]?.safeParse(value).success, true, `${label}=${value}`);
  }
});

test("the adoption dashboard places both launch panels beside active installations, in UTC", () => {
  const spec = dashboardSpecs.find((d) => d.uid === "mission-adoption")!;
  assert.deepEqual(spec.panels.slice(0, 4).map((p) => p.title), [
    "Active observed installations: first period", "Active observed installations: second period",
    launchedInRange.title, launchedPerDay.title,
  ]);
  const dashboard = makeDashboard(spec);
  assert.equal(dashboard.timezone, "utc");
  const daily = dashboard.panels.find((p) => p.title === launchedPerDay.title)!;
  assert.equal(daily.type, "timeseries");
  const target = daily.targets?.[0] as { instant?: boolean; range?: boolean; interval?: string };
  assert.deepEqual([target.instant, target.range, target.interval], [false, true, "1d"]);
  for (const panel of [launchedInRange, launchedPerDay]) {
    for (const { instrument, label, value } of TASK_LAUNCH_SOURCES) assert.ok(panel.expr.includes(`${metricName(instrument)}{`) && panel.expr.includes(`${label}="${value}"`));
    assert.ok(!/\b(rate|increase|irate)\(/.test(panel.expr), "no extrapolating counter function");
    assert.ok(panel.description.includes("not people") && panel.description.includes("lower bound"));
  }
  assert.equal(makeDashboard(dashboardSpecs[1]!).timezone, "browser");
});

// Any backend counting launches needs both counters and their filter labels, whatever shape it receives.
test("every export shape keeps both launch counters and their filter labels", () => {
  for (const shape of TELEMETRY_EXPORT_SHAPE_IDS) {
    const exported = new Map(exportedInstruments(shape).map((i) => [i.name, i.labels]));
    for (const { instrument, label } of TASK_LAUNCH_SOURCES) {
      assert.ok(exported.get(instrument)?.includes(label), `${shape} exports ${instrument} with ${label}`);
    }
  }
});
