// What the cost dashboard can be asked, and what it answers.
//
// One contract for the daemon's routes, the page's address and the `cost_report` agent tool.
// Dimensions come from a fixed list, so no request text ever reaches a query.

import { z } from "zod";
import { AGENT_IDENTITY } from "./agent.ts";
import { DEFAULT_PR_COST_PARTS, type CostPart, type PrLineCounts, type PrSizeBand } from "./cost-parts.ts";
import { modelLabel } from "./model.ts";
import { TASK_KIND_INFO } from "./task.ts";

/** What cost can be filtered by. `part` is not here: its switches decide what a pull request costs. */
export const COST_FILTERS = [
  "provider", "model", "effort", "judge", "workflow", "workStream", "repository", "taskType", "size",
] as const;
export type CostFilter = (typeof COST_FILTERS)[number];

/** What cost can be broken down by. */
export const COST_DIMENSIONS = [...COST_FILTERS, "part"] as const;
export type CostDimension = (typeof COST_DIMENSIONS)[number];

/** Properties of a pull request. The others are properties of a single charge. */
const PR_DIMENSIONS: ReadonlySet<CostDimension> = new Set(["workStream", "repository", "taskType", "size"]);

export function isPrDimension(dimension: CostDimension): boolean {
  return PR_DIMENSIONS.has(dimension);
}

/** The parts that can count toward a pull request. Overhead and pipelines are only ever totals. */
export const PR_COST_PARTS = ["coding", "reviews", "foreman", "planning"] as const satisfies readonly CostPart[];
export type PrCostPart = (typeof PR_COST_PARTS)[number];

export const COST_PERIODS = ["7d", "30d", "90d", "all", "custom"] as const;
export type CostPeriod = (typeof COST_PERIODS)[number];
const PERIOD_DAYS: Partial<Record<CostPeriod, number>> = { "7d": 7, "30d": 30, "90d": 90 };

/**
 * The judge of a review that is not a workflow judge's. The GitHub Inspector is one judge, and a
 * past review that matched no workflow run has one nobody recorded.
 */
export const INSPECTOR_JUDGE = "@github-inspector";
export const UNKNOWN_JUDGE = "@unknown";

const DaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD")
  .refine((day) => !Number.isNaN(Date.parse(day)) && new Date(day).toISOString().startsWith(day), "no such day");
const ValuesSchema = z.array(z.string().max(300)).min(1).max(50);

const QueryShape = {
  period: z.enum(COST_PERIODS).default("30d"),
  /** The first and last day of a custom period, both included. */
  from: DaySchema.optional(),
  to: DaySchema.optional(),
  /** An empty string means "not recorded", or "none". */
  filters: z.strictObject(Object.fromEntries(COST_FILTERS.map((filter) => [filter, ValuesSchema.optional()])) as Record<CostFilter, z.ZodOptional<typeof ValuesSchema>>)
    .default({}),
  /** What counts toward the cost of a pull request. */
  parts: z.array(z.enum(PR_COST_PARTS)).min(1).max(PR_COST_PARTS.length)
    .default(() => [...DEFAULT_PR_COST_PARTS] as PrCostPart[]),
  /** Leave out charges whose owner, or whose effort when it matters, was worked out afterwards. */
  exact: z.boolean().default(false),
};

function validPeriod(query: { period: CostPeriod; from?: string; to?: string }): boolean {
  return query.period !== "custom" || (!!query.from && !!query.to && query.from <= query.to);
}
const PERIOD_ERROR = "a custom period needs a first day and a last day, in order";

export const CostQuerySchema = z.object(QueryShape).refine(validPeriod, PERIOD_ERROR);
export type CostQuery = z.output<typeof CostQuerySchema>;

/** `merged` is everything ever spent on the period's merged pull requests, `spent` is the period's spending. */
export const COST_BASES = ["merged", "spent"] as const;
export type CostBasis = (typeof COST_BASES)[number];

const BreakdownShape = {
  by: z.array(z.enum(COST_DIMENSIONS)).min(1).max(2)
    .refine((by) => new Set(by).size === by.length, "the two dimensions must differ")
    .default(["model"]),
  basis: z.enum(COST_BASES).default("merged"),
};

export const CostBreakdownQuerySchema = z.object({ ...QueryShape, ...BreakdownShape }).refine(validPeriod, PERIOD_ERROR);
export type CostBreakdownQuery = z.output<typeof CostBreakdownQuerySchema>;

export const COST_PR_STATES = ["merged", "closed"] as const;
export const COST_PR_ORDERS = ["cost", "newest", "size"] as const;
export const COST_PR_PAGE = 25;

const PrsShape = {
  state: z.enum(COST_PR_STATES).default("merged"),
  order: z.enum(COST_PR_ORDERS).default("cost"),
  offset: z.number().int().min(0).max(1_000_000).default(0),
  limit: z.number().int().min(1).max(100).default(COST_PR_PAGE),
};

export const CostPrsQuerySchema = z.object({ ...QueryShape, ...PrsShape }).refine(validPeriod, PERIOD_ERROR);
export type CostPrsQuery = z.output<typeof CostPrsQuerySchema>;

export const COST_REPORT_VIEWS = ["breakdown", "prs"] as const;

/** What the `cost_report` agent tool can ask. Strict, so a misspelled filter is an error and not a wrong answer. */
export const CostReportQuerySchema = z.strictObject({
  view: z.enum(COST_REPORT_VIEWS).default("breakdown")
    .describe("breakdown groups cost by the dimensions in `by`; prs lists single pull requests with their links"),
  ...QueryShape, ...BreakdownShape, ...PrsShape,
}).refine(validPeriod, PERIOD_ERROR);
export type CostReportQuery = z.output<typeof CostReportQuerySchema>;

// ---- Addresses ---------------------------------------------------------------------------

/** The query as URL parameters, without anything that is a default. Filters repeat their name. */
export function costQueryParams(query: Partial<CostBreakdownQuery & CostPrsQuery>): URLSearchParams {
  const params = new URLSearchParams();
  if (query.period && query.period !== "30d") params.set("period", query.period);
  if (query.period === "custom") {
    if (query.from) params.set("from", query.from);
    if (query.to) params.set("to", query.to);
  }
  for (const filter of COST_FILTERS) for (const value of query.filters?.[filter] ?? []) params.append(filter, value);
  if (query.parts && !sameParts(query.parts, DEFAULT_PR_COST_PARTS)) {
    params.set("parts", PR_COST_PARTS.filter((part) => query.parts!.includes(part)).join(","));
  }
  if (query.exact) params.set("exact", "1");
  if (query.by && query.by.join() !== "model") params.set("by", query.by.join(","));
  if (query.basis && query.basis !== "merged") params.set("basis", query.basis);
  if (query.state && query.state !== "merged") params.set("state", query.state);
  if (query.order && query.order !== "cost") params.set("order", query.order);
  if (query.offset) params.set("offset", String(query.offset));
  if (query.limit && query.limit !== COST_PR_PAGE) params.set("limit", String(query.limit));
  return params;
}

function sameParts(a: readonly CostPart[], b: readonly CostPart[]): boolean {
  return a.length === b.length && a.every((part) => b.includes(part));
}

const SINGLE_PARAMS = ["period", "from", "to", "basis", "state", "order"] as const;

/** The parameters as a query's input. Parse the result with the schema that is wanted. */
export function costQueryInput(params: URLSearchParams): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  for (const name of SINGLE_PARAMS) if (params.has(name)) input[name] = params.get(name);
  const filters: Partial<Record<CostFilter, string[]>> = {};
  for (const filter of COST_FILTERS) if (params.has(filter)) filters[filter] = [...new Set(params.getAll(filter))];
  if (Object.keys(filters).length > 0) input.filters = filters;
  for (const name of ["parts", "by"]) if (params.has(name)) input[name] = [...new Set(params.get(name)!.split(","))];
  for (const name of ["offset", "limit"]) if (params.has(name)) input[name] = Number(params.get(name));
  if (params.has("exact")) input.exact = params.get("exact") === "1";
  return input;
}

/** The first and last day a query covers. All time starts at the empty string, before every day. */
export function costRange(query: Pick<CostQuery, "period" | "from" | "to">, today: string): { from: string; to: string } {
  if (query.period === "custom") return { from: query.from!, to: query.to! };
  const days = PERIOD_DAYS[query.period];
  return { from: days === undefined ? "" : addDays(today, 1 - days), to: today };
}

/** The fewest days an insight looks at. A week holds too few pull requests to compare. */
export const INSIGHT_DAYS = 90;

/** The days insights look at, for a page that shows `range`: the same ones, or the 90 that end with them. */
export function insightRange(range: { from: string; to: string }): { from: string; to: string } {
  const from = addDays(range.to, 1 - INSIGHT_DAYS);
  return { from: range.from < from ? range.from : from, to: range.to };
}

export function addDays(day: string, days: number): string {
  return new Date(Date.parse(day) + days * 86_400_000).toISOString().slice(0, 10);
}

// ---- Answers -----------------------------------------------------------------------------

/** One figure. All of them are API-equivalent estimates in dollars, and never a bill. */
export interface CostAmount {
  /** Null when no charge behind it has a known price. A missing price is not a zero. */
  usd: number | null;
  /** Charges with no known price, which `usd` therefore leaves out. */
  unpriced: number;
  /** How much of `usd`, from 0 to 1, rests on an owner or effort that was worked out afterwards. */
  estimated: number;
}

/** Names of the workflows, judges and work streams an answer mentions. Read with `costValueLabel`. */
export type CostNames = Partial<Record<CostDimension, Record<string, string>>>;

export interface CostTrendPoint {
  /** The first day of the week or month. */
  start: string;
  merged: number;
  /** Cost per pull request merged in it, by part. */
  parts: Record<PrCostPart, number>;
}

export interface CostOverview {
  range: { from: string; to: string };
  /** Everything ever spent on the pull requests merged in the period, whenever it was spent. */
  cost: CostAmount;
  /** The headline: `cost` for each merged pull request. Null when none merged or no price is known. */
  perPr: number | null;
  medianPerPr: number | null;
  merged: number;
  /** Merged pull requests with no coding cost, which lower the average. */
  withoutCoding: number;
  /** Merged pull requests whose size GitHub has not given yet. */
  unknownSize: number;
  /** Leaves out documentation-only pull requests and unknown sizes, from the cost and the lines. */
  perLine: number | null;
  parts: { part: PrCostPart; cost: CostAmount; perPr: number | null }[];
  trend: { unit: "week" | "month"; points: CostTrendPoint[] };
}

/** Where every dollar of the period went. The lines always add up to the total. */
export const COST_SPENT_LINES = [
  "merged", "closed", "open", "planning", "unassigned", "unlinkedReviews", "overhead", "pipelines",
] as const;
export type CostSpentLine = (typeof COST_SPENT_LINES)[number];

export interface CostReviewRow {
  /** A workflow, judge or model id. */
  value: string;
  reviews: number;
  cost: CostAmount;
  perReview: number | null;
  passed: number;
  failed: number;
  /** Of the reviews that finished with a verdict, from 0 to 1. Null when none did. */
  failedShare: number | null;
  perFailedReview: number | null;
}

export interface CostSpending {
  total: CostAmount;
  lines: { line: CostSpentLine; cost: CostAmount }[];
  reviews: { workflows: CostReviewRow[]; judges: (CostReviewRow & { models: CostReviewRow[] })[] };
  /** About every charge in the period, whatever the filters, so a filter cannot hide a gap. */
  quality: {
    charges: number;
    unpriced: number;
    unpricedModels: { model: string; charges: number }[];
    /** Shares of the known cost, from 0 to 1. */
    estimatedShare: number;
    unlinkedShare: number;
  };
  names: CostNames;
}

export interface CostBreakdownRow {
  /** One value for each dimension asked for. */
  values: string[];
  cost: CostAmount;
  /** Of the total, from 0 to 1. */
  share: number;
  tokens: number;
  /** Headless runs. Interactive sessions are not counted. */
  runs: number;
  /** The rest is null when the basis is `spent`, which does not follow pull requests. */
  prs: number | null;
  perPr: number | null;
  /** The pull requests this row spent anything on, and its average and median across only those. */
  usedBy: number | null;
  perPrUsed: number | null;
  medianPerPr: number | null;
  perLine: number | null;
}

export interface CostBreakdown {
  basis: CostBasis;
  by: CostDimension[];
  rows: CostBreakdownRow[];
  /** Everything past the last row, so the rows and this always add up to the total. */
  other: (Omit<CostBreakdownRow, "values"> & { count: number }) | null;
  total: Omit<CostBreakdownRow, "values">;
  names: CostNames;
}

export interface CostPrRow {
  key: string;
  url: string;
  repository: string;
  number: number;
  title: string;
  day: string;
  size: PrSizeBand;
  lines: PrLineCounts | null;
  /** The last workflow round it reached. */
  rounds: number;
  cost: CostAmount;
  parts: { part: PrCostPart; usd: number }[];
  /** Most expensive first. */
  models: { model: string; usd: number }[];
  /** Costs more than three times the median for its size. */
  outlier: boolean;
}

export interface CostPrs {
  total: number;
  offset: number;
  rows: CostPrRow[];
}

/** What clicking a finding shows: filters to add to the page's own, and how to break the cost down. */
export interface CostInsightFocus {
  filters: Partial<Record<CostFilter, string[]>>;
  by?: CostDimension[];
  /** What that breakdown counts, when it is not what merged pull requests cost. */
  basis?: CostBasis;
}

interface CostFindingBase {
  /** The dollars it is about, which decides its place. The largest comes first. */
  effectUsd: number;
  focus: CostInsightFocus;
}

/** The merged pull requests one side of a comparison is made of, and their median cost. */
export interface CostInsightGroup {
  prs: number;
  median: CostAmount;
}

/** Which parts a comparison counts, and which it had to leave out because some of it was shared. */
export interface CostInsightParts {
  counted: PrCostPart[];
  leftOut: PrCostPart[];
}

export type CostFinding = CostFindingBase & (
  /** One model costs notably more at a higher effort, on pull requests of one size. */
  | { rule: "effort"; model: string; size: PrSizeBand; parts: CostInsightParts;
      lower: CostInsightGroup & { effort: string }; higher: CostInsightGroup & { effort: string };
      /** Whether the effort of any of them was worked out afterwards. */
      effortEstimated: boolean }
  /** The main coding models of one size, cheapest first. */
  | { rule: "models"; size: PrSizeBand; parts: CostInsightParts; models: (CostInsightGroup & { model: string })[] }
  /** A judge that hardly ever fails anything, or the one whose failed reviews cost most, against the cheapest. */
  | { rule: "judges"; kind: "rarelyFails" | "costly"; judge: CostReviewRow; cheapest: CostReviewRow | null }
  /** What the second and later review rounds cost, on average, on the pull requests that had them. */
  | { rule: "rounds"; prs: number; merged: number; first: CostAmount; later: CostAmount }
  /** Pull requests far above the median for their size. */
  | { rule: "outliers"; prs: number; merged: number; top: CostInsightOutlier[] }
);

export interface CostInsightOutlier {
  key: string;
  number: number;
  title: string;
  size: PrSizeBand;
  cost: CostAmount;
  medianUsd: number;
}

export interface CostInsights {
  /** At least 90 days, even when the page shows fewer. */
  range: { from: string; to: string };
  /** At most one for each rule, largest effect first. */
  findings: CostFinding[];
  names: CostNames;
}

export const COST_ESTIMATE_NOTE = "All dollar figures are API-equivalent estimates, not a bill.";

/**
 * The `cost_report` tool's answer. Its figures are the dashboard's own. It never holds a title, or
 * the id of a task or session.
 */
export interface CostReport {
  note: string;
  view: (typeof COST_REPORT_VIEWS)[number];
  /** Everything that matched, not only the rows shown. Null for closed pull requests, which have no headline. */
  total: Omit<CostBreakdownRow, "values">
    | (Pick<CostOverview, "cost" | "perPr" | "medianPerPr" | "perLine"> & { prs: number }) | null;
  /** How many rows matched. */
  matching: number;
  /** What was left out, in words, or null when nothing was. */
  cut: string | null;
  /** The next page's `offset`, for pull requests only. */
  nextOffset: number | null;
  /** A breakdown row holds a `value` to filter by and a `label` to show for each dimension. */
  rows: ((Partial<Record<CostDimension, { value: string; label: string }>> & Omit<CostBreakdownRow, "values">)
    | Omit<CostPrRow, "key" | "title">)[];
  /** About every charge in the period, whatever the filters. Shares are from 0 to 1. */
  quality: { unpricedShare: number; estimatedShare: number; unlinkedShare: number };
  /** False while past charges are still being read in, so the figures can still rise. */
  historyComplete: boolean;
}

/** How complete the stored summary is. */
export interface CostSummaryStatus {
  /** Goes up with every change, so an answer computed at one generation can be kept until the next. */
  generation: number;
  /** Tasks, pull requests and days still to recalculate. */
  waiting: number;
  /** The first day with any cost, or null for none. */
  firstDay: string | null;
  /** Days before this are final and their raw charges may be gone. Null when none are. */
  sealedBefore: string | null;
  history: { done: boolean; /** Past charges read so far, from 0 to 1. */ progress: number };
  /** Merged and closed pull requests whose size GitHub has, and has not yet, given. */
  sizes: { known: number; waiting: number };
}

export interface CostStatus extends CostSummaryStatus {
  /** The days the period covers. Unless the period is custom, the last is the daemon's today. */
  range: { from: string; to: string };
  /** Every value there is to filter by, most familiar name first. */
  options: Record<CostFilter, string[]>;
  names: CostNames;
}

// ---- Words -------------------------------------------------------------------------------

export const COST_DIMENSION_LABELS: Record<CostDimension, string> = {
  provider: "Provider", model: "Model", effort: "Effort", judge: "Judge", workflow: "Workflow",
  workStream: "Work stream", repository: "Repository", taskType: "Task type", size: "PR size", part: "Part",
};

export const COST_PART_LABELS: Record<CostPart, string> = {
  coding: "Coding", reviews: "Reviews", foreman: "Foreman", planning: "Planning", overhead: "Overhead", pipelines: "Pipelines",
};

const SIZE_LABELS: Record<PrSizeBand, string> = {
  low: "Low", medium: "Medium", high: "High", documentation: "Documentation only", unknown: "Unknown size",
};

const NOT_RECORDED: Record<CostDimension, string> = {
  provider: "Unknown provider", model: "Unknown model", effort: "No effort recorded", judge: "No judge", workflow: "No workflow",
  workStream: "No stream", repository: "No repository", taskType: "No task", size: "No pull request", part: "Unknown part",
};

function member<Key extends string>(record: Record<Key, unknown>, value: string): value is Key {
  return Object.hasOwn(record, value);
}

/** What a person reads for one value of a dimension. An id with no known name shows as itself. */
export function costValueLabel(dimension: CostDimension, value: string, names: CostNames = {}): string {
  if (value === "") return NOT_RECORDED[dimension];
  if (dimension === "part") return member(COST_PART_LABELS, value) ? COST_PART_LABELS[value] : value;
  if (dimension === "size") return member(SIZE_LABELS, value) ? SIZE_LABELS[value] : value;
  if (dimension === "provider") return member(AGENT_IDENTITY, value) ? AGENT_IDENTITY[value].label : value;
  if (dimension === "taskType") return member(TASK_KIND_INFO, value) ? sentence(TASK_KIND_INFO[value].label) : value;
  if (dimension === "model") return modelLabel(value) ?? value;
  if (dimension === "judge" && value === INSPECTOR_JUDGE) return "GitHub Inspector";
  if (dimension === "judge" && value === UNKNOWN_JUDGE) return "Unknown judge";
  return names[dimension]?.[value] ?? value;
}

function sentence(label: string): string {
  return label.charAt(0).toUpperCase() + label.slice(1);
}
