/**
 * Judge, effort and pull request cost in exported telemetry.
 *
 * What is at stake: these leave the machine. The labels must come from fixed lists, series that
 * already exist must not move, and a pull request must be sent once, whole, and only with consent.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tempDir } from "./temp-root.mjs";
import { MODEL_CATALOG } from "../src/shared/model.ts";
import {
  FORBIDDEN_METRIC_DIMENSIONS, PR_COST_METRIC, PR_COST_RECORDED_EVENT, REVIEW_COST_METRIC, USAGE_COST_METRIC, USAGE_EFFORT_COST_METRIC,
  USAGE_RECORDED_EVENT, USAGE_TOKENS_METRIC,
} from "../src/shared/telemetry-catalog.ts";
import { USAGE_JUDGES, usageJudge } from "../src/shared/usage-judge.ts";
import type { LlmSpendReport } from "../src/shared/llm-spend.ts";

const home = tempDir("mission-telemetry-cost-");
process.env.MISSION_HOME = home;

const { closeDb, openDb } = await import("../src/server/db.ts");
const { setTelemetryConfig } = await import("../src/server/telemetry/config.ts");
const { runProjectionPass } = await import("../src/server/telemetry/projection.ts");
const { registerBuiltinTelemetry } = await import("../src/server/telemetry/service.ts");
const { recordSpendReport } = await import("../src/server/spend-ledger.ts");
const { exportPrCosts } = await import("../src/server/cost-summary/pr-export.ts");
const { recordPrAnswer } = await import("../src/server/cost-summary/copies.ts");
const { hasCostWork } = await import("../src/server/cost-summary/refresher.ts");
const { addTask, bind, charge, followPr, mergePr, prKey, settle } = await import("./helpers/cost-fixture.ts");

registerBuiltinTelemetry();
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const HOUR = 60 * 60_000;
const START = Date.now();
let db: DatabaseSync;
let sequence = 0;

beforeEach(() => {
  db = openDb();
  for (const table of ["telemetry_journal", "telemetry_source_identities", "telemetry_projection_state", "telemetry_series",
    "telemetry_batches", "telemetry_source_state", "app_config", "usage_ledger", "spend_context", "inspector_prs", "cost_prs",
    "historical_task_work_episode_bindings", "tasks"]) db.exec(`DELETE FROM ${table}`);
});

const collect = (enabled: boolean) => assert.equal(setTelemetryConfig({ enabled }).ok, true);
const facts = (name: string) => db.prepare("SELECT facts_json AS facts FROM telemetry_journal WHERE name = ? ORDER BY seq").all(name)
  .map((row) => JSON.parse(String(row.facts)) as Record<string, unknown>);
const series = (instrument: string) => db.prepare(`SELECT dimensions_json AS labels, value, hist_count AS count FROM telemetry_series
  WHERE profile = 'local' AND instrument = ? ORDER BY dimensions_key`).all(instrument)
  .map((row): Record<string, unknown> => ({ ...JSON.parse(String(row.labels)) as Record<string, string>, value: row.value, count: row.count }));

const USAGE = {
  usage_origin: "automation", cost_basis: "reported", model_id: "claude-opus-5-6",
  input: 10, output: 5, reasoning_output: 0, cache_read: 2, cache_write: 1, cost_usd: 1.5,
};
const contribution = (metric: typeof USAGE_COST_METRIC, values: Record<string, unknown>) => metric.contribution(values, {} as never);

/** One review run, as a worker reports it. */
function review(role: LlmSpendReport["role"], context: LlmSpendReport["context"], costUsd: number | null = 1.5): void {
  recordSpendReport({
    role, runner: "claude", runId: `run-${++sequence}`, ts: START, context,
    models: [{ modelId: "claude-opus-5-6", input: 10, output: 5, reasoningOutput: 0, cacheRead: 2, cacheWrite: 1, reportedCostUsd: costUsd }],
  });
}

// ---- Usage -------------------------------------------------------------------------------

test("a version 1 usage fact still parses, and neither version changes a series that already exists", () => {
  assert.equal(USAGE_RECORDED_EVENT.version, 2);
  const second = { ...USAGE, judge: "custom", effort: "high" };
  for (const fact of [USAGE, second]) {
    assert.deepEqual(USAGE_RECORDED_EVENT.facts.parse(fact), fact);
    assert.deepEqual(contribution(USAGE_TOKENS_METRIC, fact), { dimensions: { usage_origin: "automation", model_id: "claude-opus-5-6" }, value: 18 });
    assert.deepEqual(contribution(USAGE_COST_METRIC, fact),
      { dimensions: { usage_origin: "automation", model_id: "claude-opus-5-6", cost_basis: "reported" }, value: 1.5 });
  }
  assert.equal(USAGE_RECORDED_EVENT.facts.safeParse({ ...USAGE, judge: "Skeptic" }).success, false, "a judge's own name is not a value");
});

test("a stored version 1 fact projects to the same usage series, with its effort unknown and no judge", () => {
  collect(true);
  review("workflow:persona", { judgeKey: "builtin:test-coverage-judge", effort: "high", effortModel: "claude-opus-5-6" });
  const before = [USAGE_TOKENS_METRIC.name, USAGE_COST_METRIC.name];
  runProjectionPass(START);
  const now = before.map(series);
  assert.equal(now[1]!.length, 1);
  assert.deepEqual(series(REVIEW_COST_METRIC.name).map((row) => [row.judge, row.value]), [["builtin:test-coverage-judge", 1.5]]);

  // The same charge as an earlier build left it.
  db.exec(`UPDATE telemetry_journal SET event_version = 1, facts_json = json_remove(facts_json, '$.judge', '$.effort');
    UPDATE telemetry_projection_state SET consumed_seq = 0; DELETE FROM telemetry_series;`);
  runProjectionPass(START);
  assert.deepEqual(before.map(series), now);
  assert.deepEqual(series(USAGE_EFFORT_COST_METRIC.name).map((row) => [row.effort, row.value]), [["unknown", 1.5]]);
  assert.deepEqual(series(REVIEW_COST_METRIC.name), []);
});

test("an operator's own judge is exported as custom, and its name and id stay here", () => {
  collect(true);
  review("workflow:persona", { judgeKey: "0b1c-private-id", judgeName: "PRIVATE judge", effort: "high", effortModel: "claude-opus-5-6" });
  review("inspector:review", undefined);
  review("workflow:persona", undefined);
  review("job:goal", undefined);
  assert.deepEqual(facts(USAGE_RECORDED_EVENT.name).map((fact) => [fact.judge, fact.effort]),
    [["custom", "high"], ["github-inspector", "unknown"], ["unknown", "unknown"], ["none", "unknown"]]);
  runProjectionPass(START);
  assert.deepEqual(series(REVIEW_COST_METRIC.name).map((row) => row.judge).sort(), ["custom", "github-inspector", "unknown"]);
  const stored = JSON.stringify([db.prepare("SELECT * FROM telemetry_journal").all(), db.prepare("SELECT * FROM telemetry_contexts").all(),
    db.prepare("SELECT dimensions_json FROM telemetry_series").all()]);
  assert.doesNotMatch(stored, /PRIVATE|0b1c-private-id/);
  assert.equal(usageJudge("workflow:persona", "builtin:not-shipped"), "custom", "an id outside the list is not exported");
});

test("a charge with no known price adds nothing to the new metrics, and is still counted by the old one", () => {
  const unpriced = { ...USAGE, cost_basis: "unpriced", cost_usd: 0, judge: "custom", effort: "high" };
  assert.equal(contribution(USAGE_EFFORT_COST_METRIC, unpriced), null);
  assert.equal(contribution(REVIEW_COST_METRIC, unpriced), null);
  assert.equal(contribution(USAGE_COST_METRIC, unpriced)!.dimensions.cost_basis, "unpriced");
});

test("every new label comes from a fixed list", () => {
  const strange = { ...USAGE, model_id: "/Users/someone/private-model", judge: "custom", effort: "high" };
  assert.equal(contribution(REVIEW_COST_METRIC, strange)!.dimensions.model_id, "other");
  assert.equal(contribution(USAGE_EFFORT_COST_METRIC, strange)!.dimensions.model_id, "other");
  assert.deepEqual([USAGE_EFFORT_COST_METRIC, REVIEW_COST_METRIC, PR_COST_METRIC].map((metric) => metric.dimensions),
    [["model_id", "effort"], ["judge", "model_id"], ["size_band", "outcome"]]);
  for (const metric of [USAGE_EFFORT_COST_METRIC, REVIEW_COST_METRIC, PR_COST_METRIC]) {
    for (const label of metric.dimensions) assert.ok(!FORBIDDEN_METRIC_DIMENSIONS.includes(label));
  }
  // The largest of the three stays far under the 2,000 series one instrument may hold.
  const models = new Set(Object.values(MODEL_CATALOG).flat().map((model) => model.id)).size + 2;
  assert.ok((USAGE_JUDGES.length - 1) * models < 1_000);
  for (const extra of ["pr_url", "repository", "title"]) {
    assert.ok(!(extra in PR_COST_RECORDED_EVENT.facts.shape), `${extra} is not a fact`);
  }
  assert.deepEqual(PR_COST_RECORDED_EVENT.refKeys, []);
});

// ---- Pull requests -----------------------------------------------------------------------

const PR = PR_COST_RECORDED_EVENT.name;
const exportedAt = (number: number) => db.prepare("SELECT exported_at AS at FROM cost_prs WHERE number = ?").get(number)!.at;

/** A pull request that cost `usd` to write and settled at `at`. Its size is known unless `code` is null. */
async function pullRequest(number: number, at: number, { usd = 5 as number | null, code = 100 as number | null, state = "merged" as "merged" | "closed" } = {}) {
  addTask(db, `t${number}`);
  bind(db, `t${number}`, `c${number}`, number);
  followPr(db, number);
  charge(db, { conversation: `c${number}`, usd, ts: at });
  if (state === "merged") mergePr(db, number, at);
  else db.prepare("UPDATE inspector_prs SET state = 'closed', observed_state = 'CLOSED', observed_at = ? WHERE number = ?").run(at, number);
  await settle(db);
  if (code !== null) recordPrAnswer(db, prKey(number), { state, settledAt: at, title: "PRIVATE", files: [{ path: "src/a.ts", added: code, removed: 0 }] }, at);
  await settle(db);
  db.prepare("UPDATE cost_prs SET settled_at = ? WHERE number = ?").run(at, number);
}

test("a pull request is sent once, an hour after it settles, even across a restart", async () => {
  collect(true);
  exportPrCosts(db, START);
  await pullRequest(1, START + 1000);
  charge(db, { role: "foreman:verify", run: "f1", usd: 2, ts: START + 1000 });
  db.prepare("INSERT INTO spend_context (role, run_id, link, conversation_key) VALUES ('foreman:verify', 'f1', 'exact', 'c1')").run();
  await settle(db);

  exportPrCosts(db, START + HOUR);
  assert.deepEqual(facts(PR), [], "reviews and Foreman can still charge it");
  assert.equal(exportedAt(1), null);
  exportPrCosts(db, START + 1000 + HOUR);
  const expected = { size_band: "low", outcome: "merged", coding_usd: 5, reviews_usd: 0, foreman_usd: 2, planning_usd: 0, estimated: false, unpriced: false };
  assert.deepEqual(facts(PR), [expected]);

  closeDb();
  db = openDb();
  exportPrCosts(db, START + 2 * HOUR);
  // As a crash between the send and its mark would leave it, were they not one transaction.
  db.exec("UPDATE cost_prs SET exported_at = NULL");
  exportPrCosts(db, START + 3 * HOUR);
  assert.deepEqual(facts(PR), [expected]);
  assert.equal(exportedAt(1), START + 3 * HOUR);

  runProjectionPass(START + 3 * HOUR);
  assert.deepEqual(series(PR_COST_METRIC.name).map(({ size_band, outcome, count }) => [size_band, outcome, count]), [["low", "merged", 1]]);
  const row = JSON.stringify(db.prepare("SELECT * FROM telemetry_journal WHERE name = ?").all(PR));
  assert.doesNotMatch(row, /widgets|github\.com|PRIVATE|"t1"/i, "nothing says which pull request it was");
});

test("nothing is sent while its costs are still being worked out", async () => {
  collect(true);
  exportPrCosts(db, START);
  await pullRequest(2, START + 1000);
  charge(db, { conversation: "c2", usd: 3, ts: START + 2000 });
  assert.ok(hasCostWork(db));
  exportPrCosts(db, START + 2 * HOUR);
  assert.deepEqual([facts(PR), exportedAt(2)], [[], null]);
  await settle(db);
  exportPrCosts(db, START + 2 * HOUR);
  assert.equal(facts(PR)[0]!.coding_usd, 8);
});

test("the window opens before the first recalculation ends, so what settles during it is not a past one", async () => {
  collect(true);
  charge(db, { conversation: "nobody", usd: 1, ts: START });
  assert.ok(hasCostWork(db));
  exportPrCosts(db, START);
  await pullRequest(3, START + 1000);
  exportPrCosts(db, START + 2 * HOUR);
  assert.equal(facts(PR).length, 1);
});

test("one that settled before this shipped is passed over, and never sent", async () => {
  collect(true);
  await pullRequest(4, START - 30 * HOUR);
  exportPrCosts(db, START);
  exportPrCosts(db, START + 40 * HOUR);
  assert.deepEqual(facts(PR), []);
  assert.equal(exportedAt(4), START);
});

test("with collection off nothing is sent or marked, and turning it on does not reach back", async () => {
  await pullRequest(5, START - 2 * HOUR);
  exportPrCosts(db, START);
  assert.deepEqual([facts(PR), exportedAt(5)], [[], null]);

  collect(true);
  exportPrCosts(db, START);
  collect(false);
  await pullRequest(6, START + HOUR);
  exportPrCosts(db, START + 3 * HOUR);
  assert.equal(exportedAt(6), null);
  collect(true);
  exportPrCosts(db, START + 4 * HOUR);
  exportPrCosts(db, START + 9 * HOUR);
  assert.deepEqual(facts(PR), []);
  assert.equal(exportedAt(6), START + 4 * HOUR);
  await pullRequest(7, START + 10 * HOUR);
  exportPrCosts(db, START + 12 * HOUR);
  assert.equal(facts(PR).length, 1, "one that settles after consent is sent");
});

test("the window outlives the stored state it is kept in", async () => {
  collect(true);
  const days = 24 * HOUR;
  for (let day = 0; day <= 60; day++) exportPrCosts(db, START + day * days);
  await pullRequest(8, START + 59 * days);
  exportPrCosts(db, START + 60 * days);
  assert.equal(facts(PR).length, 1);
});

test("one whose size GitHub never gives is sent as unknown after a day", async () => {
  collect(true);
  exportPrCosts(db, START);
  await pullRequest(9, START + 1000, { code: null, state: "closed" });
  exportPrCosts(db, START + 23 * HOUR);
  assert.deepEqual(facts(PR), []);
  exportPrCosts(db, START + 25 * HOUR);
  assert.deepEqual(facts(PR).map((fact) => [fact.size_band, fact.outcome]), [["unknown", "closed"]]);
});

test("a pull request with no known price is recorded, and does not read as free", async () => {
  collect(true);
  exportPrCosts(db, START);
  await pullRequest(10, START + 1000, { usd: null });
  exportPrCosts(db, START + 2 * HOUR);
  const [fact] = facts(PR);
  assert.deepEqual([fact!.coding_usd, fact!.unpriced], [null, true]);
  runProjectionPass(START + 2 * HOUR);
  assert.deepEqual(series(PR_COST_METRIC.name), []);
  assert.equal(PR_COST_METRIC.contribution({ ...fact, coding_usd: 3, planning_usd: 9 }, {} as never)!.value, 3, "planning is left out, as on the dashboard");
});

test("a refused send leaves the pull request due, and a crash cannot send without marking", async () => {
  collect(true);
  exportPrCosts(db, START);
  await pullRequest(11, START + 1000);
  db.exec("CREATE TRIGGER refuse_mark BEFORE UPDATE OF exported_at ON cost_prs WHEN NEW.exported_at IS NOT NULL BEGIN SELECT RAISE(FAIL, 'stopped here'); END");
  try {
    assert.throws(() => exportPrCosts(db, START + 2 * HOUR), /stopped here/);
  } finally {
    db.exec("DROP TRIGGER refuse_mark");
  }
  assert.deepEqual([facts(PR), exportedAt(11)], [[], null]);
  exportPrCosts(db, START + 2 * HOUR);
  assert.equal(facts(PR).length, 1);
});

test("the running daemon sends what is due, and a failure to send does not stop the summary", async (t) => {
  const { startCostSummaries } = await import("../src/server/cost-summary/service.ts");
  collect(true);
  const now = Date.now();
  exportPrCosts(db, now - 3 * HOUR);
  await pullRequest(12, now - 2 * HOUR);
  const warned = t.mock.method(console, "warn", () => {});
  db.exec("CREATE TRIGGER refuse_mark BEFORE UPDATE OF exported_at ON cost_prs WHEN NEW.exported_at IS NOT NULL BEGIN SELECT RAISE(FAIL, 'stopped here'); END");
  const until = async (done: () => boolean) => {
    for (const end = Date.now() + 15_000; !done(); await new Promise((resolve) => setTimeout(resolve, 50))) assert.ok(Date.now() < end, "timed out");
  };
  let stop = startCostSummaries(() => {});
  try {
    await until(() => warned.mock.callCount() > 0);
    charge(db, { conversation: "c12", usd: 1, ts: now });
    await until(() => !hasCostWork(db));
  } finally {
    stop();
    db.exec("DROP TRIGGER refuse_mark");
  }
  stop = startCostSummaries(() => {});
  try {
    await until(() => facts(PR).length > 0);
    assert.equal(facts(PR)[0]!.coding_usd, 6);
  } finally {
    stop();
  }
});

test("a session's own spend names its effort, and only for the model that ran at it", async () => {
  const { Registry } = await import("../src/server/registry.ts");
  collect(true);
  const registry = new Registry();
  const id = "sdk:55555555-5555-4555-8555-555555555555";
  registry.registerSdkSession({ id, agent: "claude", name: "Driven", cwd: home });
  registry.applyDriverEvent(id, {
    kind: "bound", agentSessionId: "driven", transcriptPath: null, modelId: "claude-opus-5-6", pid: null, effort: "high",
  });
  const billed = (modelId: string) => ({ modelId, input: 10, output: 5, reasoningOutput: 0, cacheRead: 0, cacheWrite: 0, reportedCostUsd: 1 });
  registry.applyDriverEvent(id, { kind: "turn_done", usage: {
    input: 20, output: 10, cacheRead: 0, cacheWrite: 0, modelId: "claude-opus-5-6", costUsd: 2, turnId: "turn-1",
    models: [billed("claude-opus-5-6"), billed("claude-haiku-5-5")],
  } });
  assert.deepEqual(facts(USAGE_RECORDED_EVENT.name).map((fact) => [fact.model_id, fact.effort, fact.judge]),
    [["claude-opus-5-6", "high", "none"], ["claude-haiku-5-5", "unknown", "none"]]);
});
