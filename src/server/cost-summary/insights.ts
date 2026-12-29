import type { DatabaseSync } from "node:sqlite";
import type { CostPart, PrSizeBand } from "@shared/cost-parts.ts";
import {
  PR_COST_PARTS, UNKNOWN_JUDGE, insightRange,
  type CostFinding, type CostInsightGroup, type CostInsightParts, type CostInsights, type CostQuery, type CostReviewRow,
} from "@shared/cost-query.ts";
import { THINKING_LEVELS, type ThinkingLevel } from "@shared/types.ts";
import {
  Tally, costSpending, insightPrs, medianNanos, outlierLimits, prTitles, OUTLIER_TIMES, type CostScope, type InsightPr,
} from "./query.ts";

// What is worth looking at in the cost dashboard's figures. One pure function for each rule: it
// takes what the queries found and returns its largest finding, or nothing below its minimum.

const NANOS = 1e9;
/** Enough merged pull requests on each side of a comparison. */
export const MIN_COMPARED_PRS = 10;
export const MIN_FINISHED_REVIEWS = 50;
export const MIN_REPAIRED_PRS = 10;
/** How many times the lower cost the higher one has to be. */
export const NOTABLE_TIMES = 1.25;
export const RARELY_FAILS = 0.05;
const SHOWN_OUTLIERS = 3;
/** The most values one filter takes. */
const MAX_FILTER_VALUES = 50;

type Finding<Rule extends CostFinding["rule"]> = Extract<CostFinding, { rule: Rule }>;

// ---- Comparing pull requests -------------------------------------------------------------

/** A pull request with one main coding model, and a cost that can be compared with another's. */
export interface CodedPr {
  size: PrSizeBand;
  model: string;
  /** The effort that model mostly ran at. */
  effort: string;
  effortGuessed: boolean;
  cost: Tally;
}

/** The largest of the values that `key` groups. Ties go to the first name, so that an answer never changes by itself. */
function largest<Item extends { nanos: number }>(items: readonly Item[], key: (item: Item) => string): string {
  const sums = new Map<string, number>();
  for (const item of items) sums.set(key(item), (sums.get(key(item)) ?? 0) + item.nanos);
  return [...sums].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]![0];
}

/**
 * The pull requests the effort and model rules can compare, and the parts their cost is made of.
 *
 * Spending shared evenly across several pull requests says nothing about any one of them. Older
 * ones have it and newer ones do not, so leaving out only the shared charges would make every
 * older model look cheaper. A part with any of it is left out for all of them instead.
 *
 * One with no coding cost has no main model. One with a missing price has no cost to compare.
 */
export function comparablePrs(prs: readonly InsightPr[], chosen: readonly CostPart[], exact = false): { prs: CodedPr[]; parts: CostInsightParts } {
  const coded = prs.filter((pr) => pr.codingUnpriced === 0 && pr.size !== "unknown" && pr.coding.some(({ nanos }) => nanos > 0));
  const shared = new Set(coded.flatMap((pr) => [...pr.shared]));
  const picked = PR_COST_PARTS.filter((part) => chosen.includes(part));
  const parts = { counted: picked.filter((part) => !shared.has(part)), leftOut: picked.filter((part) => shared.has(part)) };
  const compared = coded.flatMap((pr): CodedPr[] => {
    const model = largest(pr.coding, (each) => each.model), byModel = pr.coding.filter((each) => each.model === model);
    const effort = largest(byModel, (each) => each.effort), main = byModel.filter((each) => each.effort === effort);
    const cost = new Tally();
    for (const part of parts.counted) cost.merge(pr.parts.get(part) ?? new Tally());
    // A filter that leaves out what wrote it leaves nothing to say about that model here.
    if (cost.unpriced > 0 || cost.nanos === 0 || !main.some(({ kept }) => kept)) return [];
    const effortGuessed = main.some(({ guessed, nanos }) => guessed && nanos > 0);
    return [{ size: pr.size, model, effort: exact && effortGuessed ? "" : effort, effortGuessed, cost }];
  });
  return { prs: compared, parts };
}

function groupBy<Item, Key>(items: readonly Item[], key: (item: Item) => Key): Map<Key, Item[]> {
  const groups = new Map<Key, Item[]>();
  for (const item of items) {
    const group = groups.get(key(item));
    if (group) group.push(item);
    else groups.set(key(item), [item]);
  }
  return groups;
}

interface Group extends CostInsightGroup {
  size: PrSizeBand;
  model: string;
  effort: string;
  effortGuessed: boolean;
  medianNanos: number;
}

/** The groups with enough pull requests to have a median worth comparing. */
function groupsOf(prs: readonly CodedPr[], key: (pr: CodedPr) => string): Group[] {
  return [...groupBy(prs, key).values()].filter((group) => group.length >= MIN_COMPARED_PRS).map((group) => {
    const all = new Tally();
    for (const { cost } of group) all.merge(cost);
    const { size, model, effort } = group[0]!, middle = medianNanos(group.map(({ cost }) => cost.nanos));
    return {
      size, model, effort, effortGuessed: group.some((pr) => pr.effortGuessed), prs: group.length, medianNanos: middle,
      median: { ...all.amount(), usd: middle / NANOS },
    };
  });
}

function biggest<Rule extends CostFinding["rule"]>(findings: Finding<Rule>[]): Finding<Rule> | null {
  return findings.sort((a, b) => b.effectUsd - a.effectUsd)[0] ?? null;
}

/** One model at two efforts, on pull requests of one size, when the higher one costs notably more. */
export function effortInsight(prs: readonly CodedPr[], parts: CostInsightParts): Finding<"effort"> | null {
  const rank = (group: Group) => THINKING_LEVELS.indexOf(group.effort as ThinkingLevel);
  const groups = groupsOf(prs, (pr) => JSON.stringify([pr.model, pr.size, pr.effort])).filter((group) => rank(group) >= 0);
  return biggest<"effort">(groups.flatMap((lower) => groups
    .filter((higher) => higher.model === lower.model && higher.size === lower.size && rank(higher) > rank(lower)
      && higher.medianNanos >= lower.medianNanos * NOTABLE_TIMES)
    .map((higher) => ({
      rule: "effort" as const, model: lower.model, size: lower.size, parts,
      lower: { effort: lower.effort, prs: lower.prs, median: lower.median },
      higher: { effort: higher.effort, prs: higher.prs, median: higher.median },
      effortEstimated: lower.effortGuessed || higher.effortGuessed,
      effectUsd: (higher.medianNanos - lower.medianNanos) / NANOS * higher.prs,
      focus: { filters: { model: [lower.model], size: [lower.size] }, by: ["effort" as const] },
    }))));
}

/** The main coding models of one size, when one of them costs less than another. */
export function modelInsight(prs: readonly CodedPr[], parts: CostInsightParts): Finding<"models"> | null {
  const bySize = groupBy(groupsOf(prs, (pr) => JSON.stringify([pr.model, pr.size])), (group) => group.size);
  return biggest<"models">([...bySize].flatMap(([size, groups]) => {
    const [cheapest, ...others] = groups.sort((a, b) => a.medianNanos - b.medianNanos || (a.model < b.model ? -1 : 1));
    const effectUsd = others.reduce((sum, group) => sum + (group.medianNanos - cheapest!.medianNanos) / NANOS * group.prs, 0);
    if (effectUsd <= 0) return [];
    return [{
      rule: "models" as const, size, parts, effectUsd, models: groups.map(({ model, prs: count, median }) => ({ model, prs: count, median })),
      focus: { filters: { size: [size] }, by: ["model" as const] },
    }];
  }));
}

// ---- Reviews -----------------------------------------------------------------------------

/**
 * A judge that fails under 5% of its reviews, the most expensive one first. Without one, the judge
 * whose failed reviews cost notably more than another's.
 */
export function judgeInsight(judges: readonly CostReviewRow[]): Finding<"judges"> | null {
  // A review that matched no judge is not one judge's.
  const enough = judges.filter((judge) => judge.value !== UNKNOWN_JUDGE && judge.passed + judge.failed >= MIN_FINISHED_REVIEWS && (judge.cost.usd ?? 0) > 0);
  // Its reviews count whether or not their work merged, so the breakdown must too.
  const focus = (judge: CostReviewRow) => ({ filters: { judge: [judge.value] }, by: ["model" as const], basis: "spent" as const });
  const rarely = biggest<"judges">(enough.filter((judge) => judge.failedShare! < RARELY_FAILS)
    .map((judge) => ({ rule: "judges", kind: "rarelyFails", judge, cheapest: null, effectUsd: judge.cost.usd!, focus: focus(judge) })));
  if (rarely) return rarely;
  // A missing price would make a judge look cheap.
  const priced = enough.filter((judge) => judge.cost.unpriced === 0).sort((a, b) => a.perFailedReview! - b.perFailedReview!);
  const cheapest = priced[0], judge = priced.at(-1);
  if (!cheapest || !judge || judge.perFailedReview! < cheapest.perFailedReview! * NOTABLE_TIMES) return null;
  return {
    rule: "judges", kind: "costly", judge, cheapest,
    effectUsd: (judge.perFailedReview! - cheapest.perFailedReview!) * judge.failed, focus: focus(judge),
  };
}

/** What the second and later review rounds add to a pull request that needs them. */
export function roundsInsight(prs: readonly InsightPr[]): Finding<"rounds"> | null {
  const repaired = prs.filter((pr) => pr.laterWorkflows.size > 0);
  if (repaired.length < MIN_REPAIRED_PRS) return null;
  const first = new Tally(), later = new Tally(), workflows = new Map<string, number>();
  for (const pr of repaired) {
    first.merge(pr.firstRound);
    later.merge(pr.laterRounds);
    for (const [workflow, nanos] of pr.laterWorkflows) if (workflow) workflows.set(workflow, (workflows.get(workflow) ?? 0) + nanos);
  }
  if (later.nanos === 0) return null;
  const average = (tally: Tally) => {
    const amount = tally.amount();
    return { ...amount, usd: amount.usd === null ? null : amount.usd / repaired.length };
  };
  const costliest = [...workflows].sort((a, b) => b[1] - a[1]).slice(0, MAX_FILTER_VALUES).map(([workflow]) => workflow);
  return {
    rule: "rounds", prs: repaired.length, merged: prs.length, first: average(first), later: average(later), effectUsd: later.nanos / NANOS,
    focus: { filters: costliest.length > 0 ? { workflow: costliest } : {}, by: ["workflow", "judge"] },
  };
}

// ---- Outliers ----------------------------------------------------------------------------

/** The pull requests that the list marks as outliers. `titles` names the few that are shown. */
export function outlierInsight(prs: readonly InsightPr[], titles: (keys: string[]) => ReturnType<typeof prTitles>): Finding<"outliers"> | null {
  const costs = prs.map((pr) => {
    const cost = new Tally();
    for (const part of pr.parts.values()) cost.merge(part);
    return cost;
  });
  const limits = outlierLimits(prs, costs.map((cost) => cost.nanos));
  const found = prs.flatMap((pr, index) => {
    const cost = costs[index]!, limit = limits[pr.size];
    return limit !== undefined && cost.nanos > limit ? [{ pr, cost, median: limit / OUTLIER_TIMES }] : [];
  }).sort((a, b) => b.cost.nanos - a.cost.nanos || (a.pr.key < b.pr.key ? -1 : 1));
  if (found.length === 0) return null;
  const sizes = [...new Set(found.map(({ pr }) => pr.size))], top = found.slice(0, SHOWN_OUTLIERS);
  const said = titles(top.map(({ pr }) => pr.key));
  return {
    rule: "outliers", prs: found.length, merged: prs.filter((pr) => sizes.includes(pr.size)).length,
    top: top.map(({ pr, cost, median }) => {
      const [, number, title] = said.get(pr.key)!;
      return { key: pr.key, number, title, size: pr.size, cost: cost.amount(), medianUsd: median / NANOS };
    }),
    effectUsd: found.reduce((sum, { cost, median }) => sum + cost.nanos - median, 0) / NANOS,
    focus: { filters: { size: sizes } },
  };
}

// ---- All of them -------------------------------------------------------------------------

/** What is worth looking at, largest dollar effect first. */
export function costInsights(db: DatabaseSync, query: CostQuery, scope: CostScope): CostInsights {
  const range = insightRange(scope.range), wide = { ...scope, range };
  const prs = insightPrs(db, query, wide), coded = comparablePrs(prs, query.parts, query.exact);
  // Who pays for a shared run is a guess, so a judge's cost counts only its own.
  const { reviews, names } = costSpending(db, query, wide, false);
  const findings = [
    effortInsight(coded.prs, coded.parts), modelInsight(coded.prs, coded.parts), judgeInsight(reviews.judges.map(({ models: _, ...judge }) => judge)),
    roundsInsight(prs), outlierInsight(prs, (keys) => prTitles(db, keys)),
  ].filter((finding) => finding !== null);
  return { range, findings: findings.sort((a, b) => b.effectUsd - a.effectUsd), names };
}
