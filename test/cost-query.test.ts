/**
 * What is at stake: these are the figures a person decides with. The fixture is small enough to
 * work every expected number out by hand, and the comments beside it do.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tempDir } from "./temp-root.mjs";
import { COST_FILTERS, CostBreakdownQuerySchema, CostPrsQuerySchema, CostQuerySchema, costQueryInput, costQueryParams, costRange, INSPECTOR_JUDGE, UNKNOWN_JUDGE, type CostBreakdownRow, type CostFilter } from "../src/shared/cost-query.ts";

const home = tempDir("mission-cost-query-");
process.env.MISSION_HOME = home;
process.env.TZ = "America/New_York";

const live = await import("../src/server/db.ts");
const { recordPrAnswer } = await import("../src/server/cost-summary/copies.ts");
const { costBreakdown, costOverview, costPrs, costSpending, costStatus, outlierLimits } = await import("../src/server/cost-summary/query.ts");
const { addTask, bind, charge, followPr, insertRow, mergePr, prKey, prUrl, settle } = await import("./helpers/cost-fixture.ts");

const TODAY = "2026-06-10";
const SIZES = { low: 300, medium: 1200 };
const at = (day: string) => Date.parse(`${day}T12:00:00-04:00`);
let db: DatabaseSync;

function run(role: string, id: string, usd: number, day: string, context: Record<string, string | number> | null, rest: Record<string, unknown> = {}): void {
  charge(db, { role, run: id, usd, ts: at(day), ...rest });
  if (context) insertRow(db, "spend_context", { role, run_id: id, link: "exact", ...context });
}

function size(number: number, code: number, docs = 0): void {
  recordPrAnswer(db, prKey(number), { state: "merged", settledAt: null, title: "", files: [
    { path: "src/a.ts", added: code, removed: 0 }, { path: "README.md", added: docs, removed: 0 }] }, 1);
}

before(async () => {
  db = live.openDb();
  insertRow(db, "work_streams", { id: "checkout", name: "Checkout", name_key: "checkout", color: "#e0714a", status: "open", created_at: 1, updated_at: 1 });
  addTask(db, "plan", { kind: "plan", title: "Plan it" });
  addTask(db, "t1", { dependencies: JSON.stringify([{ taskId: "plan", type: "task" }]), work_stream_id: "checkout" });
  for (const id of ["t2", "t3", "t4", "t5", "t6"]) addTask(db, id, id === "t3" ? { kind: "scout" } : {});
  bind(db, "plan", "p");
  ["a", "b", "c", "d", "e", "f"].forEach((conversation, index) => {
    bind(db, `t${index + 1}`, conversation, index + 1);
    followPr(db, index + 1);
  });

  // PR 1 costs 8: coding 4 long before the period and 2 in it, reviews 1.50, Foreman 0.50.
  charge(db, { conversation: "a", usd: 4, ts: at("2026-04-20"), effort: "high", effort_source: "recorded" });
  charge(db, { conversation: "a", usd: 2, ts: at("2026-06-07"), effort: "high", effort_source: "estimated" });
  const review = { conversation_key: "a", workflow_id: "ship", workflow_name: "Ship it", workflow_run_id: "wr", judge_key: "skeptic", judge_name: "Skeptic" };
  run("workflow:persona", "j1", 1, "2026-06-07", { ...review, round: 1, verdict: "fail", link: "matched" }, { model_id: "claude-haiku-5-5" });
  run("workflow:persona", "j2", 0.5, "2026-06-07", { ...review, round: 2, verdict: "pass" });
  run("foreman:verify", "v1", 0.5, "2026-06-07", { conversation_key: "a" });
  // PR 2 costs 12: coding 10 on another provider, one charge with no price, and the Inspector 2.
  charge(db, { conversation: "b", usd: 10, ts: at("2026-06-01"), agent: "codex", model_id: "gpt-5.6-sol" });
  charge(db, { conversation: "b", usd: null, ts: at("2026-06-01"), agent: "codex", model_id: "mystery" });
  run("inspector:review", "i1", 2, "2026-06-02", { pr_url: prUrl(2) });
  // PR 3 costs 1 and only changed documentation, with nothing recorded for writing it.
  run("foreman:verify", "v3", 1, "2026-06-03", { conversation_key: "c" });
  // PR 4 was closed, PR 5 is open, and PR 6 merged before the period.
  charge(db, { conversation: "d", usd: 3, ts: at("2026-06-05") });
  charge(db, { conversation: "e", usd: 5, ts: at("2026-06-05") });
  charge(db, { conversation: "f", usd: 7, ts: at("2026-04-01") });
  // The plan behind PR 1, and spending that belongs to no pull request.
  charge(db, { conversation: "p", usd: 6, ts: at("2026-06-01") });
  charge(db, { conversation: "nobody", usd: 1.5, ts: at("2026-06-04") });
  run("inspector:review", "i2", 0.25, "2026-06-04", null);
  run("job:goal", "g1", 0.75, "2026-06-04", null);
  run("pipeline:ai-conductor", "pipe", 0.2, "2026-06-04", null);

  for (const [number, day] of [[1, "2026-06-08"], [2, "2026-06-02"], [3, "2026-06-03"], [6, "2026-04-02"]] as const) mergePr(db, number, at(day));
  db.prepare("UPDATE inspector_prs SET state = 'closed', observed_state = 'CLOSED', observed_at = ? WHERE number = 4").run(at("2026-06-05"));
  await settle(db);
  for (const [number, day, code, docs] of [[1, "2026-06-08", 100, 40], [2, "2026-06-02", 2000, 0], [3, "2026-06-03", 0, 50]] as const) {
    size(number, code, docs);
    db.prepare("UPDATE cost_prs SET settled_at = ?, settled_day = ? WHERE number = ?").run(at(day), day, number);
  }
  await settle(db);
});
after(() => {
  live.closeDb();
  rmSync(home, { recursive: true, force: true });
});

const scope = (query: Parameters<typeof costRange>[0]) => ({ range: costRange(query, TODAY), sizes: SIZES });
const overview = (input: object = {}) => { const query = CostQuerySchema.parse(input); return costOverview(db, query, scope(query)); };
const spending = (input: object = {}) => { const query = CostQuerySchema.parse(input); return costSpending(db, query, scope(query)); };
const breakdown = (input: object) => { const query = CostBreakdownQuerySchema.parse(input); return costBreakdown(db, query, scope(query)); };
const prs = (input: object = {}) => { const query = CostPrsQuerySchema.parse(input); return costPrs(db, query, scope(query)); };
const near = (actual: number | null | undefined, expected: number) => assert.ok(actual != null && Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);
/** Cost by value, rounded to the cent. */
const costs = (rows: CostBreakdownRow[]) => Object.fromEntries(rows.map((row) => [row.values.join(" / "), row.cost.usd === null ? null : Math.round(row.cost.usd * 100) / 100]));

test("the headline is everything ever spent on the period's merged pull requests, for each one", () => {
  const { cost, perPr, medianPerPr, merged, withoutCoding, unknownSize, perLine, parts, trend } = overview();
  near(cost.usd, 21); // 8 + 12 + 1
  near(perPr, 7);
  near(medianPerPr, 8);
  assert.deepEqual({ merged, withoutCoding, unknownSize, unpriced: cost.unpriced }, { merged: 3, withoutCoding: 1, unknownSize: 0, unpriced: 1 });
  near(cost.estimated, 1 / 21); // The one review that was matched to its workflow afterwards.
  near(perLine, 20 / 2100); // Documentation leaves both the cost and the lines.
  assert.deepEqual(parts.map(({ part, cost: { usd } }) => [part, usd]), [["coding", 16], ["reviews", 3.5], ["foreman", 1.5]]);
  assert.equal(trend.unit, "week");
  assert.deepEqual(trend.points.map((point) => [point.start, point.merged]),
    [["2026-05-11", 0], ["2026-05-18", 0], ["2026-05-25", 0], ["2026-06-01", 2], ["2026-06-08", 1]]);
  near(trend.points[3]!.parts.coding, 5); // PR 2's 10, over two pull requests.
});

test("cost per line is unknown when nothing on the counted lines has a price", () => {
  // PR 2's coding has no known price, and PR 3's dollar bought only documentation.
  const query = { parts: ["coding", "foreman"], filters: { model: ["mystery", "claude-opus-5-6"], size: ["high", "documentation"] } };
  const { cost, perLine } = overview(query);
  assert.deepEqual([cost.usd, cost.unpriced, perLine], [1, 1, null]);
  assert.equal(breakdown({ ...query, by: ["repository"] }).total.perLine, null);
});

test("switching a part changes what a pull request costs", () => {
  near(overview({ parts: ["coding", "reviews", "foreman", "planning"] }).perPr, 9); // The plan's 6 belongs to PR 1.
  near(overview({ parts: ["coding"] }).cost.usd, 16);
});

test("filters keep the pull requests or the charges they name", () => {
  const { merged, perPr } = overview({ filters: { size: ["low"] } });
  assert.equal(merged, 1);
  near(perPr, 8);
  near(overview({ filters: { workStream: ["checkout"] } }).perPr, 8);
  near(overview({ filters: { workStream: [""] } }).cost.usd, 13);
  near(overview({ filters: { taskType: ["scout"] } }).perPr, 1);
  assert.equal(overview({ filters: { repository: ["acme/other"] } }).perPr, null);
  // A model did not merge anything, so its cost is still over every pull request.
  const codex = overview({ filters: { provider: ["codex"] } });
  assert.deepEqual([codex.merged, codex.cost.usd], [3, 10]);
  const mystery = overview({ filters: { model: ["mystery"] } });
  assert.deepEqual([mystery.cost.usd, mystery.perPr], [null, null], "an unknown price is not zero");
  assert.equal(overview({ period: "custom", from: "2026-01-01", to: "2026-01-31" }).perPr, null);
  assert.equal(overview({ period: "all" }).merged, 4);
});

test("leaving out estimates drops guessed owners, and guessed effort only where effort matters", () => {
  near(overview({ exact: true }).cost.usd, 20);
  assert.equal(overview({ exact: true }).cost.estimated, 0);
  assert.deepEqual(costs(breakdown({ by: ["effort"], parts: ["coding"] }).rows), { "": 10, high: 6 });
  near(breakdown({ by: ["effort"], parts: ["coding"] }).rows[1]!.cost.estimated, 1 / 3);
  assert.deepEqual(costs(breakdown({ by: ["effort"], parts: ["coding"], exact: true }).rows), { "": 10, high: 4 });
});

/** What the headline's 21 is made of, by each dimension. */
const BY_FILTER: Record<CostFilter, Record<string, number | null>> = {
  provider: { codex: 10, claude: 11 },
  model: { "gpt-5.6-sol": 10, "claude-opus-5-6": 10, "claude-haiku-5-5": 1, mystery: null },
  effort: { "": 15, high: 6 },
  judge: { "": 17.5, [INSPECTOR_JUDGE]: 2, skeptic: 1.5 },
  workflow: { "": 19.5, ship: 1.5 },
  workStream: { "": 13, checkout: 8 },
  repository: { "acme/widgets": 21 },
  taskType: { ship: 20, scout: 1 },
  size: { high: 12, low: 8, documentation: 1 },
};

test("each of the nine filters leaves exactly the cost its breakdown row shows", () => {
  assert.deepEqual(Object.keys(BY_FILTER).sort(), [...COST_FILTERS].sort());
  for (const [filter, values] of Object.entries(BY_FILTER)) {
    for (const [value, usd] of Object.entries(values)) {
      const { cost } = overview({ filters: { [filter]: [value] } });
      if (usd === null) assert.equal(cost.usd, null, `${filter} ${value}`);
      else near(cost.usd, usd);
    }
  }
});

test("every dimension adds up to the headline", () => {
  const expected = { ...BY_FILTER, part: { coding: 16, reviews: 3.5, foreman: 1.5 } };
  for (const [dimension, values] of Object.entries(expected)) {
    const { rows, total, other } = breakdown({ by: [dimension] });
    assert.deepEqual(costs(rows), values, dimension);
    near(total.cost.usd, 21);
    assert.equal(other, null);
    near(rows.reduce((sum, row) => sum + row.share, 0), 1);
  }
  const named = breakdown({ by: ["workflow", "judge"] });
  assert.deepEqual(named.names, { workflow: { ship: "Ship it" }, judge: { skeptic: "Skeptic" } });
});

test("a breakdown row says what it is an average of", () => {
  const model = breakdown({ by: ["model"] }).rows.find((row) => row.values[0] === "claude-opus-5-6")!;
  // 6 + 0.5 + 0.5 on PR 1, 2 on PR 2, 1 on PR 3.
  assert.deepEqual([model.prs, model.usedBy, model.medianPerPr], [3, 3, 2]);
  near(model.perPr, 10 / 3);
  const haiku = breakdown({ by: ["model"] }).rows.find((row) => row.values[0] === "claude-haiku-5-5")!;
  assert.deepEqual([haiku.prs, haiku.usedBy, haiku.perPrUsed, haiku.runs, haiku.tokens], [3, 1, 1, 1, 18]);
  const [high] = breakdown({ by: ["size", "model"] }).rows;
  assert.deepEqual([high!.values, high!.prs, high!.perPr], [["high", "gpt-5.6-sol"], 1, 10]);
  // One that spent nothing on what is counted is still a pull request of its size.
  const documentation = breakdown({ by: ["size"], parts: ["coding"] }).rows.find((row) => row.values[0] === "documentation")!;
  assert.deepEqual([documentation.prs, documentation.usedBy, documentation.cost.usd, documentation.perLine], [1, 0, 0, null]);
});

test("spending in the period follows the day of the charge", () => {
  const { rows, total } = breakdown({ by: ["model"], basis: "spent" });
  near(total.cost.usd, 33.7);
  assert.equal(total.perPr, null);
  assert.equal(costs(rows)["gpt-5.6-sol"], 10);
  assert.deepEqual(costs(breakdown({ by: ["size"], basis: "spent" }).rows), { "": 2.7, high: 12, low: 10, unknown: 8, documentation: 1 });
  assert.deepEqual(costs(breakdown({ by: ["workStream", "part"], basis: "spent", filters: { workStream: ["checkout"] } }).rows),
    { "checkout / coding": 2, "checkout / reviews": 1.5, "checkout / foreman": 0.5 });
});

test("the spending lines always add up to the total", () => {
  const { total, lines } = spending();
  near(total.usd, 33.7);
  assert.deepEqual(Object.fromEntries(lines.map(({ line, cost }) => [line, Math.round(cost.usd! * 100) / 100])), {
    merged: 17, closed: 3, open: 5, planning: 6, unassigned: 1.5, unlinkedReviews: 0.25, overhead: 0.75, pipelines: 0.2 });
  near(lines.reduce((sum, { cost }) => sum + cost.usd!, 0), total.usd!);
  const filtered = spending({ filters: { provider: ["codex"] } });
  near(filtered.total.usd, 10);
  near(filtered.lines.reduce((sum, { cost }) => sum + cost.usd!, 0), 10);
});

test("reviews count each judge's calls and verdicts", () => {
  const { reviews: { workflows, judges }, names } = spending();
  assert.deepEqual(judges.map((row) => [row.value, row.reviews, row.passed, row.failed]),
    [[INSPECTOR_JUDGE, 1, 0, 0], ["skeptic", 2, 1, 1], [UNKNOWN_JUDGE, 1, 0, 0]]);
  const skeptic = judges[1]!;
  assert.deepEqual([skeptic.cost.usd, skeptic.perReview, skeptic.failedShare, skeptic.perFailedReview], [1.5, 0.75, 0.5, 1.5]);
  assert.deepEqual(skeptic.models.map((row) => [row.value, row.cost.usd]), [["claude-haiku-5-5", 1], ["claude-opus-5-6", 0.5]]);
  assert.equal(judges[0]!.failedShare, null, "a review without a verdict did not pass or fail");
  assert.deepEqual(workflows.map((row) => [row.value, row.cost.usd]), [["ship", 1.5]]);
  assert.equal(names.judge?.skeptic, "Skeptic");
  assert.deepEqual(spending({ filters: { judge: ["skeptic"] } }).reviews.judges.map((row) => row.value), ["skeptic"]);
});

test("data quality describes the period, whatever is filtered", () => {
  const { quality } = spending({ filters: { judge: ["skeptic"] } });
  assert.deepEqual([quality.charges, quality.unpriced, quality.unpricedModels], [15, 1, [{ model: "mystery", charges: 1 }]]);
  near(quality.unlinkedShare, 1.75 / 33.7);
  near(quality.estimatedShare, 1 / 33.7);
});

test("pull requests list what each one cost and why", () => {
  const { total, rows } = prs();
  assert.equal(total, 3);
  assert.deepEqual(rows.map((row) => [row.number, row.cost.usd, row.size, row.rounds]), [[2, 12, "high", 0], [1, 8, "low", 2], [3, 1, "documentation", 0]]);
  assert.deepEqual(rows[1]!.parts, [{ part: "coding", usd: 6 }, { part: "reviews", usd: 1.5 }, { part: "foreman", usd: 0.5 }]);
  assert.deepEqual(rows[1]!.models, [{ model: "claude-opus-5-6", usd: 7 }, { model: "claude-haiku-5-5", usd: 1 }]);
  assert.equal(rows[0]!.url, "https://github.com/acme/widgets/pull/2");
  assert.deepEqual(prs({ order: "newest" }).rows.map((row) => row.number), [1, 3, 2]);
  assert.deepEqual(prs({ order: "size", limit: 1, offset: 1 }).rows.map((row) => row.number), [1]);
  // An old link can ask for a page the list no longer has. It gets the last one, not an empty table.
  assert.deepEqual([prs({ limit: 2, offset: 50 }).offset, prs({ limit: 2, offset: 50 }).rows.map((row) => row.number)], [2, [3]]);
  assert.deepEqual([prs({ limit: 3, offset: 3 }).offset, prs({ limit: 3, offset: 3 }).rows.length], [0, 3]);
  assert.equal(prs({ offset: 25, filters: { repository: ["acme/none"] } }).offset, 0);
  assert.deepEqual(prs({ state: "closed" }).rows.map((row) => [row.number, row.cost.usd, row.size]), [[4, 3, "unknown"]]);
});

test("an outlier needs enough pull requests of its size, and more than three times their median", () => {
  const group = (count: number, sizeBand: "low" | "unknown") => Array.from({ length: count }, () => ({ size: sizeBand }));
  assert.deepEqual(outlierLimits(group(19, "low"), Array(19).fill(2e9)), {});
  assert.deepEqual(outlierLimits(group(20, "low"), Array(20).fill(2e9)), { low: 6e9 });
  assert.deepEqual(outlierLimits(group(20, "unknown"), Array(20).fill(2e9)), {});
  // Those that spent nothing on what is counted are neither enough nor part of the median.
  assert.deepEqual(outlierLimits(group(50, "low"), [...Array(20).fill(2e9), ...Array(30).fill(0)]), { low: 6e9 });
  assert.deepEqual(outlierLimits(group(50, "low"), [...Array(19).fill(2e9), ...Array(31).fill(0)]), {});
});

test("two tasks on one pull request, and one task on two, count each dollar once", async () => {
  addTask(db, "t7");
  bind(db, "t7", "g", 1);
  charge(db, { conversation: "g", usd: 1, ts: at("2026-06-09") });
  // A second pull request for the same task takes half of what the task cost.
  followPr(db, 8);
  insertRow(db, "work_episode_sibling_prs", { episode_id: "e-b", session_id: "s-b", task_id: "t2", pr_url: prUrl(8), recorded_at: 2, updated_at: 2, merged_at: at("2026-06-09") });
  mergePr(db, 8, at("2026-06-09"));
  await settle(db);
  const { cost, merged, unknownSize } = overview();
  near(cost.usd, 22);
  assert.deepEqual([merged, unknownSize], [4, 1]);
  assert.deepEqual(Object.fromEntries(prs().rows.map((row) => [row.number, row.cost.usd])), { 1: 9, 2: 7, 3: 1, 8: 5 });
  near(spending().total.usd, 34.7);
  near(spending().lines.reduce((sum, line) => sum + line.cost.usd!, 0), 34.7);
});

test("status lists every value there is to filter by", () => {
  const { range, options, names, history } = costStatus(db, { range: { from: "", to: TODAY }, sizes: SIZES });
  assert.equal(range.to, TODAY);
  assert.equal(history.done, true);
  assert.deepEqual(options.provider, ["claude", "codex"]);
  assert.deepEqual(options.judge, [INSPECTOR_JUDGE, "skeptic", UNKNOWN_JUDGE, ""]);
  assert.deepEqual(options.workStream, ["checkout", ""]);
  assert.equal(names.workStream?.checkout, "Checkout");
});

test("a repository is one choice however GitHub spells it, and holds both its tasks and its pull requests", () => {
  // The links say Acme/Widgets, and the plan has no pull request of its own.
  assert.equal(prUrl(1), "https://github.com/Acme/Widgets/pull/1");
  assert.deepEqual(costStatus(db, { range: { from: "", to: TODAY }, sizes: SIZES }).options.repository, ["acme/widgets"]);
  const filters = { repository: ["acme/widgets"] };
  // Everything but the $2.70 that belongs to no task or pull request, with the plan's $6 in it.
  near(spending({ filters }).total.usd, 32);
  assert.equal(spending({ filters }).lines.find(({ line }) => line === "planning")!.cost.usd, 6);
  near(overview({ filters }).cost.usd, overview().cost.usd!);
  assert.equal(overview({ filters }).merged, overview().merged);
});

test("a breakdown stops at 200 rows, and the rest become one that keeps the total right", async () => {
  // PR 5 merges with 205 models of a cent each behind it, on top of the 5 it already cost.
  for (let index = 0; index < 205; index++) charge(db, { conversation: "e", usd: 0.01, ts: at("2026-06-06"), model_id: `tiny-${index}` });
  mergePr(db, 5, at("2026-06-09"));
  await settle(db);
  const { rows, other, total } = breakdown({ by: ["model"], filters: { taskType: ["ship"] } });
  assert.equal(rows.length, 200);
  assert.ok(other && other.count > 5);
  near(rows.reduce((sum, row) => sum + (row.cost.usd ?? 0), 0) + other.cost.usd!, total.cost.usd!);
  near(rows.reduce((sum, row) => sum + row.share, 0) + other.share, 1);
});

test("a filter most pull requests do not match marks only the ones that stand out among the rest", async () => {
  // 21 of 60 pull requests used the rare model: 20 for $1 each, and one for $10.
  for (let index = 0; index < 60; index++) {
    const number = 100 + index;
    addTask(db, `o${number}`);
    bind(db, `o${number}`, `o${number}`, number);
    followPr(db, number);
    charge(db, { conversation: `o${number}`, usd: 1, ts: at("2026-06-05") });
    if (index < 21) charge(db, { conversation: `o${number}`, usd: index === 0 ? 10 : 1, ts: at("2026-06-05"), model_id: "rare" });
    mergePr(db, number, at("2026-06-06"));
  }
  await settle(db);
  for (let number = 100; number < 160; number++) size(number, 700);
  db.prepare("UPDATE cost_prs SET settled_at = ?, settled_day = '2026-06-06' WHERE number >= 100").run(at("2026-06-06"));
  await settle(db);
  const { total, rows } = prs({ filters: { model: ["rare"], size: ["medium"] }, limit: 100 });
  assert.equal(total, 60);
  assert.deepEqual(rows.filter((row) => row.outlier).map((row) => [row.number, row.cost.usd]), [[100, 10]]);
});

test("a query survives its address, and a bad one is refused", () => {
  const query = CostBreakdownQuerySchema.parse({ period: "custom", from: "2026-01-01", to: "2026-02-01", filters: { model: ["a,b", ""], size: ["low"] },
    parts: ["coding", "planning"], exact: true, by: ["size", "model"], basis: "spent" });
  assert.deepEqual(CostBreakdownQuerySchema.parse(costQueryInput(costQueryParams(query))), query);
  assert.equal(costQueryParams(CostBreakdownQuerySchema.parse({})).toString(), "");
  for (const bad of ["period=1y", "period=custom", "period=custom&from=2026-02-30&to=2026-03-01", "period=custom&from=2026-03-02&to=2026-03-01",
    "by=password", "by=model,size,effort", "parts=overhead", "parts=", "basis=x"]) {
    assert.equal(CostBreakdownQuerySchema.safeParse(costQueryInput(new URLSearchParams(bad))).success, false, bad);
  }
});
