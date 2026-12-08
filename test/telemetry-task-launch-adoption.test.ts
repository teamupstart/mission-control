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
const { exportedInstruments } = await import("../src/shared/telemetry-export-shapes.ts");
const { DATADOG_FILTER, TASK_LAUNCH_SOURCES, dashboardSpecs, datadogTaskLaunchWidgets, launchedInRange, launchedPerDay, makeDashboard, metricName } =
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

test("every Datadog launch widget reads only what the datadog-lean shape sends", () => {
  const lean = new Map(exportedInstruments("datadog-lean").map((i) => [i.name, i.labels]));
  const resource = new Set(["service", "env", "version", "host", "service.instance.id"]);
  type Widget = { requests?: Array<{ queries: Array<{ query: string }> }> };
  const queries = datadogTaskLaunchWidgets().flatMap((w) => ((w.definition as Widget).requests ?? []).flatMap((r) => r.queries));
  assert.equal(queries.length, 8);
  for (const { query } of queries) {
    const match = /^sum:([\w.]+)\{([^}]*)\} by \{([^}]*)\}\.as_count\(\)/.exec(query);
    assert.ok(match, query);
    const [, metric, filters, groups] = match;
    const labels = lean.get(metric!);
    assert.ok(labels, `${metric} is exported by datadog-lean`);
    assert.ok(filters!.startsWith(DATADOG_FILTER), "filters to the service and the env selector");
    for (const tag of [...filters!.split(",").map((f) => f.replace(/^!/, "").split(":")[0]!), ...groups!.split(",")]) {
      if (!tag.startsWith("$")) assert.ok(resource.has(tag) || labels.includes(tag), `${metric} carries ${tag}`);
    }
    assert.ok(!query.includes("mission.analytics.v1."));
  }
});
