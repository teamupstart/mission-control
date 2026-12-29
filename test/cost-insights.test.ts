/**
 * What is at stake: a card tells a person where to look. It must not speak on too little, compare
 * costs that are not alike, or call something cheap because its price is missing.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tempDir } from "./temp-root.mjs";
import type { PrSizeBand } from "../src/shared/cost-parts.ts";
import { CostBreakdownQuerySchema, CostQuerySchema, INSPECTOR_JUDGE, UNKNOWN_JUDGE, costRange, insightRange, type CostFinding, type CostReviewRow } from "../src/shared/cost-query.ts";

const home = tempDir("mission-cost-insights-");
process.env.MISSION_HOME = home;
process.env.TZ = "America/New_York";

const live = await import("../src/server/db.ts");
const { recordPrAnswer } = await import("../src/server/cost-summary/copies.ts");
const { Tally, costBreakdown } = await import("../src/server/cost-summary/query.ts");
const { comparablePrs, costInsights, effortInsight, judgeInsight, modelInsight, outlierInsight, roundsInsight } = await import("../src/server/cost-summary/insights.ts");
const { addTask, bind, charge, followPr, insertRow, mergePr, prKey, prUrl, settle } = await import("./helpers/cost-fixture.ts");
type InsightPr = import("../src/server/cost-summary/query.ts").InsightPr;
type CodedPr = import("../src/server/cost-summary/insights.ts").CodedPr;

const USD = 1e9;
const ALL = { counted: ["coding" as const], leftOut: [] };
const tally = (usd: number, unpriced = 0, estimated = false) => { const sum = new Tally(); sum.add(usd * USD, unpriced, estimated); return sum; };
const many = <T,>(count: number, make: (index: number) => T): T[] => Array.from({ length: count }, (_, index) => make(index));

// ---- Effort and models -------------------------------------------------------------------

const coded = (usd: number, rest: Partial<CodedPr> = {}): CodedPr =>
  ({ size: "low", model: "opus", effort: "medium", effortGuessed: false, cost: tally(usd), ...rest });
const efforts = (low: number, high: number, usd: number, rest: Partial<CodedPr> = {}) =>
  effortInsight([...many(low, () => coded(4)), ...many(high, () => coded(usd, { effort: "high", ...rest }))], ALL);

test("effort needs ten pull requests at each effort, and a median a quarter higher", () => {
  assert.equal(efforts(9, 11, 8), null);
  assert.equal(efforts(11, 9, 8), null);
  assert.equal(efforts(10, 10, 4.99), null);
  const at = efforts(10, 10, 5)!;
  assert.deepEqual([at.lower.effort, at.lower.prs, at.lower.median.usd, at.higher.effort, at.higher.prs, at.higher.median.usd], ["medium", 10, 4, "high", 10, 5]);
  assert.equal(at.effectUsd, 10);
  assert.deepEqual(at.focus, { filters: { model: ["opus"], size: ["low"] }, by: ["effort"] });
  assert.equal(efforts(11, 11, 6)!.effectUsd, 22);
  assert.equal(efforts(10, 10, 2), null, "a higher effort that costs less is not this finding");
});

test("effort compares one model on one size, and only efforts that have an order", () => {
  assert.equal(efforts(10, 10, 8, { model: "haiku" }), null);
  assert.equal(efforts(10, 10, 8, { size: "high" }), null);
  assert.equal(efforts(10, 10, 8, { effort: "" }), null, "no effort recorded is not a low one");
  assert.equal(efforts(10, 10, 8)!.effortEstimated, false);
  assert.equal(efforts(10, 10, 8, { effortGuessed: true })!.effortEstimated, true);
  // Of several, the one about the most money.
  const three = effortInsight([...many(10, () => coded(4)), ...many(10, () => coded(6, { effort: "high" })), ...many(10, () => coded(9, { effort: "max" }))], ALL)!;
  assert.deepEqual([three.lower.effort, three.higher.effort, three.effectUsd], ["medium", "max", 50]);
});

test("models needs ten pull requests for each of two, and one that costs less", () => {
  const models = (first: number, second: number, usd: number, size: PrSizeBand = "low") =>
    modelInsight([...many(first, () => coded(4)), ...many(second, () => coded(usd, { model: "haiku", size }))], ALL);
  assert.equal(models(9, 10, 2), null);
  assert.equal(models(10, 9, 2), null);
  assert.equal(models(10, 10, 4), null, "a tie has no cheapest");
  assert.equal(models(10, 10, 2, "high"), null, "another size is another comparison");
  const found = models(10, 12, 2)!;
  assert.deepEqual(found.models.map(({ model, prs, median }) => [model, prs, median.usd]), [["haiku", 12, 2], ["opus", 10, 4]]);
  assert.equal(found.effectUsd, 20);
  assert.deepEqual(found.focus, { filters: { size: ["low"] }, by: ["model"] });
});

const pr = (rest: Partial<InsightPr> = {}, usd = 4): InsightPr => ({
  key: "acme/widgets#1", size: "low", parts: new Map([["coding", tally(usd)]]), shared: new Set(),
  coding: [{ model: "opus", effort: "high", nanos: usd * USD, guessed: false, kept: true }], codingUnpriced: 0,
  firstRound: new Tally(), laterRounds: new Tally(), laterWorkflows: new Map(), ...rest,
});

test("a pull request is compared by the model and effort that did most of its coding", () => {
  const coding = (model: string, effort: string, usd: number, rest = {}) => ({ model, effort, nanos: usd * USD, guessed: false, kept: true, ...rest });
  const main = (...all: ReturnType<typeof coding>[]) => comparablePrs([pr({ coding: all })], ["coding"]).prs.map(({ model, effort }) => `${model} ${effort}`);
  // Haiku's two efforts together did more than Opus.
  assert.deepEqual(main(coding("opus", "high", 3), coding("haiku", "low", 2), coding("haiku", "medium", 2.5)), ["haiku medium"]);
  assert.deepEqual(main(coding("opus", "high", 2), coding("haiku", "low", 2)), ["haiku low"], "a tie always goes the same way");
  assert.deepEqual(main(coding("opus", "high", 3, { kept: false }), coding("haiku", "low", 2)), [], "a filter does not change who wrote it");
  const guessed = [pr({ coding: [coding("opus", "high", 3, { guessed: true })] })];
  assert.equal(comparablePrs(guessed, ["coding"]).prs[0]!.effortGuessed, true);
  assert.equal(comparablePrs(guessed, ["coding"], true).prs[0]!.effort, "", "without estimates its effort is not known");
});

test("no coding cost, no size or a missing price leaves a pull request out of the comparison", () => {
  const kept = (rest: Partial<InsightPr>) => comparablePrs([pr(rest)], ["coding", "reviews"]).prs.length;
  assert.equal(kept({}), 1);
  assert.equal(kept({ coding: [] }), 0);
  assert.equal(kept({ codingUnpriced: 1 }), 0);
  assert.equal(kept({ size: "unknown" }), 0);
  assert.equal(kept({ parts: new Map([["coding", tally(4)], ["reviews", tally(1, 1)]]) }), 0);
});

test("a part with shared spending is left out for every pull request, so that all are alike", () => {
  const parts = () => new Map([["coding", tally(4)], ["reviews", tally(2)], ["foreman", tally(1)]] as const);
  const compare = (shared: InsightPr["shared"]) => comparablePrs([pr({ parts: parts() }), pr({ parts: parts(), shared })], ["coding", "reviews", "foreman"]);
  assert.deepEqual(compare(new Set()).prs.map(({ cost }) => cost.nanos / USD), [7, 7]);
  const left = compare(new Set(["reviews"]));
  assert.deepEqual(left.prs.map(({ cost }) => cost.nanos / USD), [5, 5]);
  assert.deepEqual(left.parts, { counted: ["coding", "foreman"], leftOut: ["reviews"] });
});

// ---- Judges ------------------------------------------------------------------------------

const judge = (value: string, passed: number, failed: number, usd: number | null, unpriced = 0): CostReviewRow => ({
  value, reviews: passed + failed, cost: { usd, unpriced, estimated: 0 }, passed, failed, perReview: null,
  failedShare: passed + failed > 0 ? failed / (passed + failed) : null, perFailedReview: usd === null || failed === 0 ? null : usd / failed,
});

test("a judge that rarely fails needs fifty finished reviews, and under one failure in twenty", () => {
  assert.equal(judgeInsight([judge("a", 49, 0, 10)]), null);
  const found = judgeInsight([judge("a", 50, 0, 10)])!;
  assert.deepEqual([found.kind, found.judge.value, found.effectUsd], ["rarelyFails", "a", 10]);
  assert.deepEqual(found.focus, { filters: { judge: ["a"] }, by: ["model"], basis: "spent" });
  assert.equal(judgeInsight([judge("a", 95, 5, 10)]), null, "exactly one in twenty is not under it");
  assert.equal(judgeInsight([judge("a", 96, 4, 10)])!.judge.failed, 4);
  assert.equal(judgeInsight([judge("a", 60, 0, 10), judge("b", 60, 0, 20)])!.judge.value, "b", "the one that cost more");
  assert.equal(judgeInsight([judge(UNKNOWN_JUDGE, 500, 0, 90)]), null, "reviews that matched no judge are not one judge's");
  assert.equal(judgeInsight([judge("a", 60, 0, null, 60)]), null);
});

test("a judge whose failed reviews cost most is compared with the cheapest", () => {
  // 40 / 20 is $2 for each, against $1.
  const found = judgeInsight([judge("a", 40, 20, 40), judge("b", 40, 20, 20), judge("few", 5, 5, 500)])!;
  assert.deepEqual([found.kind, found.judge.value, found.cheapest?.value, found.effectUsd], ["costly", "a", "b", 20]);
  assert.equal(judgeInsight([judge("a", 40, 20, 24.9), judge("b", 40, 20, 20)]), null, "less than a quarter more");
  assert.ok(judgeInsight([judge("a", 40, 20, 25), judge("b", 40, 20, 20)]));
  assert.equal(judgeInsight([judge("a", 40, 20, 40)]), null);
  assert.equal(judgeInsight([judge("a", 40, 20, 40), judge("b", 40, 20, 1, 19)]), null, "a missing price is not a low one");
});

// ---- Rounds and outliers -----------------------------------------------------------------

const repaired = (later = tally(2), workflow = "ship") => pr({ firstRound: tally(1), laterRounds: later, laterWorkflows: new Map([[workflow, later.nanos]]) });

test("later rounds need ten pull requests that had them", () => {
  assert.equal(roundsInsight([...many(9, () => repaired()), ...many(50, () => pr())]), null);
  const found = roundsInsight([...many(10, () => repaired()), ...many(5, () => pr())])!;
  assert.deepEqual([found.prs, found.merged, found.first.usd, found.later.usd, found.effectUsd, found.later.estimated], [10, 15, 1, 2, 20, 0]);
  assert.deepEqual(found.focus.filters, { workflow: ["ship"] });
  assert.equal(roundsInsight(many(11, () => repaired(tally(2, 0, true))))!.later.estimated, 1, "shared spending marks it");
  const missing = roundsInsight([...many(9, () => repaired()), repaired(tally(0, 1))])!;
  assert.deepEqual([missing.later.usd, missing.later.unpriced], [1.8, 1], "a missing price is said, and not taken for zero");
  assert.equal(roundsInsight(many(10, () => repaired(tally(0, 1)))), null);
  assert.deepEqual(roundsInsight(many(10, () => repaired(tally(2), "")))!.focus.filters, {});
});

test("outliers need twenty of a size, and more than three times their median", () => {
  const named = (keys: string[]) => new Map(keys.map((key): [string, [string, number, string]] => [key, ["", 1, `Title of ${key}`]]));
  const outliers = (count: number, usd: number, rest: Partial<InsightPr> = {}) =>
    outlierInsight([...many(count, (index) => pr({ key: `p${index}` }, 2)), pr({ key: "big", ...rest }, usd)], named);
  assert.equal(outliers(18, 60), null);
  assert.equal(outliers(19, 6), null, "three times is not more than three times");
  const found = outliers(19, 7)!;
  assert.deepEqual([found.prs, found.merged, found.effectUsd], [1, 20, 5]);
  assert.deepEqual(found.top.map(({ title, medianUsd, cost }) => [title, medianUsd, cost.usd]), [["Title of big", 2, 7]]);
  assert.deepEqual(found.focus, { filters: { size: ["low"] } });
  assert.equal(outliers(30, 60, { size: "unknown" }), null, "an unknown size is not one size");
  assert.equal(outliers(19, 0, { parts: new Map([["reviews", tally(60, 0, true)]]) })!.top[0]!.cost.estimated, 1);
  // The card names a few, and counts them all.
  const several = outlierInsight([...many(30, (index) => pr({ key: `p${index}` }, 2)), ...many(5, (index) => pr({ key: `big${index}` }, 10 + index))], named)!;
  assert.deepEqual([several.prs, several.top.map(({ key }) => key)], [5, ["big4", "big3", "big2"]]);
});

// ---- Over a real summary -----------------------------------------------------------------

const TODAY = "2026-06-10";
const at = (day: string) => Date.parse(`${day}T12:00:00-04:00`);
let db: DatabaseSync;

/** Merged pull requests numbered from `first`: $4 of coding at medium effort, or $8 at high. */
async function seed(): Promise<void> {
  for (let index = 0; index < 20; index++) {
    const number = 1 + index, name = `c${number}`, high = index >= 10;
    addTask(db, `t${number}`);
    bind(db, `t${number}`, name, number);
    followPr(db, number);
    charge(db, { conversation: name, usd: high ? 8 : 4, ts: at("2026-04-20"), effort: high ? "high" : "medium", effort_source: high ? "recorded" : "estimated" });
    // A verdict on each round. Only the first five pull requests had their Foreman run shared.
    for (const round of high ? [1, 2] : [1]) {
      charge(db, { role: "workflow:persona", run: `${name}-${round}`, usd: 1, ts: at("2026-04-20"), model_id: "claude-haiku-5-5" });
      insertRow(db, "spend_context", { role: "workflow:persona", run_id: `${name}-${round}`, link: "exact", conversation_key: name, workflow_id: "ship",
        workflow_name: "Ship it", judge_key: "skeptic", judge_name: "Skeptic", round, verdict: high && round === 1 ? "fail" : "pass" });
    }
    if (index < 5) {
      charge(db, { role: "foreman:verify", run: `f${number}`, usd: 100, ts: at("2026-04-20") });
      insertRow(db, "spend_shares", { role: "foreman:verify", run_id: `f${number}`, kind: "conversation", key: name, share: 1 });
    }
    mergePr(db, number, at("2026-04-21"));
  }
  await settle(db);
  for (let number = 1; number <= 20; number++) {
    recordPrAnswer(db, prKey(number), { state: "merged", settledAt: at("2026-04-21"), title: `Change ${number}`, files: [{ path: "src/a.ts", added: 100, removed: 0 }] }, 1);
  }
  await settle(db);
}

before(async () => {
  db = live.openDb();
  await seed();
});
after(() => {
  live.closeDb();
  rmSync(home, { recursive: true, force: true });
});

const insights = (input: object = {}) => {
  const query = CostQuerySchema.parse(input);
  return costInsights(db, query, { range: costRange(query, TODAY), sizes: { low: 300, medium: 1200 } });
};
const found = <Rule extends CostFinding["rule"]>(rule: Rule, input: object = {}) =>
  insights(input).findings.find((finding) => finding.rule === rule) as Extract<CostFinding, { rule: Rule }> | undefined;

test("insights look at ninety days or more, whatever the page shows", () => {
  // They merged 50 days ago, which a week does not reach.
  assert.deepEqual(insights({ period: "7d" }).range, { from: "2026-03-13", to: TODAY });
  assert.ok(found("effort", { period: "7d" }));
  assert.deepEqual(insightRange({ from: "", to: TODAY }), { from: "", to: TODAY });
  assert.deepEqual(insightRange({ from: "2025-01-01", to: TODAY }).from, "2025-01-01");
  assert.deepEqual(insights({ period: "custom", from: "2025-01-01", to: "2025-01-31" }).findings, []);
});

test("the figures come from the summary, with shared spending only where it is marked", () => {
  const effort = found("effort")!;
  // $4 + $1 of review, against $8 + $2. The $100 shared runs are on neither side.
  assert.deepEqual([effort.lower.median.usd, effort.higher.median.usd, effort.parts.leftOut], [5, 10, ["foreman"]]);
  assert.equal(effort.effortEstimated, true);
  const rounds = found("rounds")!;
  assert.deepEqual([rounds.prs, rounds.merged, rounds.first.usd, rounds.later.usd], [10, 20, 1, 1]);
  const outliers = found("outliers")!;
  assert.deepEqual([outliers.prs, outliers.top[0]!.title, outliers.top[0]!.cost.usd], [5, "Change 1", 105]);
  assert.ok(outliers.top[0]!.cost.estimated > 0.9);
  assert.equal(found("judges"), undefined, "thirty reviews are too few");
  const { findings, names } = insights();
  assert.deepEqual(findings.map(({ rule }) => rule), ["outliers", "effort", "rounds"], "the largest effect comes first");
  assert.equal(names.judge?.skeptic, "Skeptic");
});

test("the page's filters and parts decide what an insight counts", () => {
  assert.equal(found("effort", { filters: { size: ["high"] } }), undefined);
  assert.equal(found("effort", { filters: { effort: ["high"] } }), undefined, "one effort has nothing to compare with");
  assert.deepEqual(found("effort", { parts: ["coding"] })!.parts, { counted: ["coding"], leftOut: [] });
  assert.equal(found("rounds", { parts: ["coding"] }), undefined);
  assert.equal(found("effort", { exact: true }), undefined, "the medium effort was worked out afterwards");
  // Leaving out estimates drops the shared runs, and with them what stood out.
  assert.equal(found("outliers", { exact: true }), undefined);
});

test("a judge's shared reviews are not its own", async () => {
  for (let index = 0; index < 60; index++) {
    const run = `shared-${index}`;
    charge(db, { role: "inspector:review", run, usd: 50, ts: at("2026-04-20") });
    insertRow(db, "spend_shares", { role: "inspector:review", run_id: run, kind: "pr", key: prKey(1), share: 1 });
    // The same judge's own reviews, enough of them for a card.
    charge(db, { role: "inspector:review", run: `own-${index}`, usd: 1, ts: at("2026-04-20") });
    insertRow(db, "spend_context", { role: "inspector:review", run_id: `own-${index}`, link: "matched", pr_url: prUrl(2), verdict: "pass" });
  }
  await settle(db);
  const { judge: inspector, kind, effectUsd } = found("judges")!;
  assert.deepEqual([inspector.value, kind, inspector.reviews, inspector.cost.usd, effectUsd], [INSPECTOR_JUDGE, "rarelyFails", 60, 60, 60]);
});

test("a judge's card opens the reviews it counted, whether or not their work merged", async () => {
  followPr(db, 99);
  for (let index = 0; index < 60; index++) {
    const run = `open-${index}`;
    charge(db, { role: "workflow:persona", run, usd: 2, ts: at("2026-04-20") });
    insertRow(db, "spend_context", { role: "workflow:persona", run_id: run, link: "matched", pr_url: prUrl(99), workflow_id: "ship",
      judge_key: "gentle", judge_name: "Gentle", round: 1, verdict: "pass" });
  }
  await settle(db);
  const { judge: gentle, focus } = found("judges")!;
  assert.deepEqual([gentle.value, gentle.cost.usd], ["gentle", 120]);
  const shown = (change: object = {}) => {
    const query = CostBreakdownQuerySchema.parse({ period: "90d", ...focus, ...change });
    return costBreakdown(db, query, { range: costRange(query, TODAY), sizes: { low: 300, medium: 1200 } }).total;
  };
  assert.deepEqual([shown().cost.usd, shown().runs], [120, 60]);
  assert.equal(shown({ basis: "merged" }).cost.usd, 0, "none of it is on a merged pull request");
});
