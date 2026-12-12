import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

// Two installations launch tasks over several UTC days through the real owner, projection and
// delivery path; the adoption panels then read them back from the test stack.
const { MODE, ENDPOINTS, waitUntilReady } = await import("../scripts/observability.mjs");
const { launchedInRange, launchedPerDay } = await import("../scripts/observability/dashboards.ts");
const { DAY, launchFromTwoInstallations } = await import("./helpers/task-launch-installations.ts");

type Point = [number, string];
async function prometheus(path: string, params: Record<string, string>) {
  const response = await fetch(`${ENDPOINTS.prometheus}/api/v1/${path}?${new URLSearchParams(params)}`);
  const body = await response.json() as { status: string; error?: string; data: { result: Array<{ value?: Point; values?: Point[] }> } };
  assert.equal(body.status, "success", body.error);
  return body.data.result;
}
/** The panel's own Grafana query, as a browser with this UTC offset would send it. */
async function grafana(expr: string, from: number, to: number, utcOffsetSec: number) {
  const response = await fetch(`${ENDPOINTS.grafana}/api/ds/query`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ from: String(from), to: String(to), queries: [{ refId: "A", datasource: { type: "prometheus", uid: "mission-prometheus" },
      expr, interval: "1d", range: true, instant: false, maxDataPoints: 1000, utcOffsetSec }] }) });
  assert.ok(response.ok, await response.clone().text());
  const frames = ((await response.json()) as { results: { A: { frames?: Array<{ data: { values: [number[], number[]] } }> } } }).results.A.frames ?? [];
  const [times = [], values = []] = frames[0]?.data.values ?? [];
  return times.map((t, i) => [t, values[i]] as const);
}
const vars = (expr: string, installation: string, range = "7d") =>
  expr.replaceAll("$environment", "test").replaceAll("$installation", installation).replaceAll("$__range", range);

test("two installations launching over five UTC days give one distinct count per day", { timeout: 300_000 }, async () => {
  assert.equal(MODE, "test", "requires MC_OBSERVABILITY_MODE=test; never write to an operator stack");
  assert.ok((await waitUntilReady(60_000)).ok, "start the test stack: MC_OBSERVABILITY_MODE=test npm run observability:up");
  const { installations, today, expected } = launchFromTwoInstallations(ENDPOINTS.otlp);
  const at = (days: number) => today - days * DAY;
  const both = `${installations.a}|${installations.b}`;
  const daily = vars(launchedPerDay.expr, both);
  const read = async () => (await prometheus("query_range", { query: daily, start: String(at(6) / 1000), end: String(at(1) / 1000), step: "86400" }))[0]?.values
    ?.map(([t, v]) => [t * 1000, Number(v)] as const) ?? [];
  let observed = await read();
  for (let i = 0; i < 60 && JSON.stringify(observed) !== JSON.stringify([...expected]); i++) {
    await new Promise((r) => setTimeout(r, 1000));
    observed = await read();
  }
  assert.deepEqual(observed, [...expected], "per UTC day: 2, 0, 2, 0, 2; nothing before the installations existed");

  // Grafana's own query path. A UTC+1 viewer's steps fall at 23:00 UTC, which belongs to the day before.
  assert.deepEqual(await grafana(daily, at(6), at(1), 0), [...expected]);
  assert.deepEqual(await grafana(daily, at(6), at(1), 3600), [...expected].slice(0, -1).map(([t, v]) => [t + DAY - 3_600_000, v]),
    "each value is still one whole UTC day");

  const total = async (installation: string, range: string) => (await prometheus("query", { query: vars(launchedInRange.expr, installation, range) }))[0]?.value?.[1];
  assert.equal(await total(both, "7d"), "2", "distinct over the week, not a sum of days");
  assert.equal(await total(installations.a, "7d"), "1", "many launches by one installation count once");
  assert.equal(await total(both, "1h"), undefined, "no report in the last hour is absent, not zero");

  const receipt = { installations, expected: Object.fromEntries([...expected].map(([t, v]) => [new Date(t).toISOString().slice(0, 10), v])),
    dashboard: `${ENDPOINTS.dashboard}?from=${at(7)}&to=now&var-environment=test&var-installation=${encodeURIComponent(both)}` };
  const path = resolve(".evidence/observability/task-launch-fixture.json");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`);
});
