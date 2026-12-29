import type { DatabaseSync, StatementSync } from "node:sqlite";
import { PR_SIZE_BANDS, prSizeBand, type CostPart, type PrLineCounts, type PrSizeBand, type PrSizeLimits } from "@shared/cost-parts.ts";
import {
  COST_FILTERS, COST_SPENT_LINES, INSPECTOR_JUDGE, PR_COST_PARTS, UNKNOWN_JUDGE, addDays, costValueLabel, isPrDimension,
  type CostAmount, type CostBreakdown, type CostBreakdownQuery, type CostBreakdownRow, type CostDimension,
  type CostFilter, type CostNames, type CostOverview, type CostPrRow, type CostPrs, type CostPrsQuery, type CostQuery,
  type CostReviewRow, type CostSpending, type CostSpentLine, type CostStatus, type CostTrendPoint, type PrCostPart,
} from "@shared/cost-query.ts";
import { prepared } from "./statements.ts";
import { costState } from "./state.ts";
import { costSummaryStatus } from "./status.ts";

// Answers the cost dashboard's questions from the `cost_*` tables alone. The raw ledger and the
// workflow history are pruned, and these are not.
//
// SQL only finds rows, through the indexes that hold them whole. Grouping is done here: SQLite
// sorts to group by anything but the index's own order, and that took longer than the reading.

/** What a query needs besides itself. The daemon decides both, so an answer never depends on the reader's clock. */
export interface CostScope {
  range: { from: string; to: string };
  sizes: PrSizeLimits;
}

const NANOS = 1e9;

function held<Key, Value>(map: Map<Key, Value>, key: Key, create: () => Value): Value {
  let value = map.get(key);
  if (value === undefined) map.set(key, value = create());
  return value;
}

// ---- Descriptions of charges -------------------------------------------------------------

interface Dim extends Record<Exclude<CostDimension, "workStream" | "repository" | "taskType" | "size">, string> {
  part: CostPart;
  round: number;
  /** Which pull request or task pays was worked out afterwards. */
  guessedOwner: boolean;
  /** So was which judge ran. A run shared across pull requests still had a known judge. */
  guessedJudge: boolean;
  guessedEffort: boolean;
  linked: boolean;
  /** One run's cost, split evenly over whatever it could have been for. */
  shared: boolean;
}

function judgeOf(row: { part: string; judge_key: string; workflow_id: string; link: string }): string {
  if (row.judge_key || row.part !== "reviews") return row.judge_key;
  // Only a workflow judge's review can lack a link here: the ones nothing could be matched to.
  return row.workflow_id === "" && row.link !== "" ? INSPECTOR_JUDGE : UNKNOWN_JUDGE;
}

/** Every description, by its id. */
function dimensions(db: DatabaseSync): Dim[] {
  const dims: Dim[] = [];
  const rows = prepared(db, `SELECT id, part, provider, model, effort, effort_source, workflow_id, judge_key, round, link
    FROM cost_dims`).all() as unknown as {
      id: number; part: CostPart; provider: string; model: string; effort: string; effort_source: string;
      workflow_id: string; judge_key: string; round: number; link: string;
    }[];
  for (const row of rows) {
    const guessedOwner = row.link === "matched" || row.link === "shared";
    dims[row.id] = {
      part: row.part, provider: row.provider, model: row.model, effort: row.effort, workflow: row.workflow_id,
      judge: judgeOf(row), round: row.round, guessedOwner, linked: row.link !== "", shared: row.link === "shared",
      guessedJudge: row.link === "matched" && row.judge_key !== "", guessedEffort: row.effort_source === "estimated",
    };
  }
  return dims;
}

type ChargeFilter = Exclude<CostFilter, "workStream" | "repository" | "taskType" | "size">;
const CHARGE_FILTERS = COST_FILTERS.filter((filter): filter is ChargeFilter => !isPrDimension(filter));

function wanted(query: CostQuery, filter: CostFilter): (value: string) => boolean {
  const values = query.filters[filter];
  if (!values) return () => true;
  const set = new Set(values);
  return (value) => set.has(value);
}

/** What a description means to one query. */
interface Reading {
  keep: boolean[];
  /** Whether this answer would change if the guess behind the charge were wrong. */
  estimated: boolean[];
}

function readDims(dims: Dim[], query: CostQuery, by: readonly CostDimension[], ownerMatters: boolean, shared = true): Reading {
  const uses = (...names: CostDimension[]) => names.some((name) => by.includes(name)
    || (name !== "part" && query.filters[name] !== undefined));
  const owner = ownerMatters || uses("workStream", "repository", "taskType", "size");
  const judge = uses("judge", "workflow"), effort = uses("effort");
  const tests = CHARGE_FILTERS.filter((filter) => query.filters[filter]).map((filter) => [filter, wanted(query, filter)] as const);
  const reading: Reading = { keep: [], estimated: [] };
  dims.forEach((dim, id) => {
    reading.keep[id] = (shared || !dim.shared) && !(query.exact && (dim.guessedOwner || (effort && dim.guessedEffort)))
      && tests.every(([filter, test]) => test(dim[filter]));
    reading.estimated[id] = (owner && dim.guessedOwner) || (judge && dim.guessedJudge) || (effort && dim.guessedEffort);
  });
  return reading;
}

// ---- Owners ------------------------------------------------------------------------------

type PrState = "open" | "merged" | "closed";

/** The properties cost inherits from whoever pays for it. */
type Owner = Record<"workStream" | "repository" | "taskType", string>;

interface Pr extends Owner {
  key: string;
  state: PrState;
  day: string;
  lines: PrLineCounts | null;
  size: PrSizeBand;
}

/** Rows as arrays, which is most of the time a long period takes. */
function rows<Row extends unknown[]>(db: DatabaseSync, sql: string, ...params: (string | number)[]): Row[] {
  return prepareArrays(db, sql).all(...params) as unknown as Row[];
}

function prepareArrays(db: DatabaseSync, sql: string): StatementSync {
  const statement = prepared(db, sql);
  statement.setReturnArrays(true);
  return statement;
}

const PR_COLUMNS = "p.pr_key, p.state, p.settled_day, p.repository, p.code_lines, p.documentation_lines, p.ignored_lines, t.kind, t.work_stream_id";
// A pull request belongs to the first task that was linked to it.
const PR_TASK = `LEFT JOIN cost_tasks t ON t.task_id = (SELECT l.task_id FROM cost_links l
  WHERE l.pr_key = p.pr_key AND l.pr_key <> '' AND l.task_id <> '' ORDER BY l.linked_at, l.task_id LIMIT 1)`;

type PrColumns = [string, PrState, string | null, string, number | null, number | null, number | null, string | null, string | null];

/** Null until GitHub has said what the pull request changed. */
function toLines(code: number | null, documentation: number | null, ignored: number | null): PrLineCounts | null {
  return code === null ? null : { code, documentation: documentation ?? 0, ignored: ignored ?? 0 };
}

function toPr([key, state, day, repository, code, documentation, ignored, kind, stream]: PrColumns, sizes: PrSizeLimits): Pr {
  const lines = toLines(code, documentation, ignored);
  return { key, state, day: day ?? "", repository, lines, size: prSizeBand(lines, sizes), taskType: kind ?? "", workStream: stream ?? "" };
}

const OWNER_FILTERS = ["workStream", "repository", "taskType", "size"] as const;

function ownerTests(query: CostQuery) {
  return OWNER_FILTERS.filter((filter) => query.filters[filter]).map((filter) => [filter, wanted(query, filter)] as const);
}

/** The pull requests that merged, or closed, in the period and pass the query's filters. */
function settledPrs(db: DatabaseSync, state: "merged" | "closed", query: CostQuery, scope: CostScope): Pr[] {
  const tests = ownerTests(query);
  return rows<PrColumns>(db, `SELECT ${PR_COLUMNS} FROM cost_prs p ${PR_TASK}
      WHERE p.state = ? AND p.settled_day >= ? AND p.settled_day <= ?`, state, scope.range.from, scope.range.to)
    .map((row) => toPr(row, scope.sizes)).filter((pr) => tests.every(([filter, test]) => test(pr[filter])));
}

/** Which of these pull requests pay for each task, by their place in the list, and how much of it each pays. */
function allocations(db: DatabaseSync, prs: readonly Pr[]): Map<string, { pr: number; share: number }[]> {
  const byTask = new Map<string, { pr: number; share: number }[]>();
  for (const [pr, taskId, share] of rows<[number, string, number]>(db, `SELECT o.key, a.task_id, a.share
    FROM json_each(?) o CROSS JOIN cost_allocations a ON a.pr_key = o.value`, JSON.stringify(prs.map((each) => each.key)))) {
    held(byTask, taskId, () => []).push({ pr, share });
  }
  return byTask;
}

// ---- Charges -----------------------------------------------------------------------------

const TOKENS = "d.input + d.output + d.cache_read + d.cache_write";
const DAY_COLUMNS = ["CASE WHEN d.pr_key <> '' THEN d.pr_key ELSE d.task_id END", "d.dim_id", "d.cost_nanos", "d.unpriced", TOKENS, "d.runs", "d.charges", "d.passes", "d.fails"]
  .map((column) => `json_group_array(${column})`).join(", ");

/** One day's rows as columns. A payer is a pull request's key, else a task's id, else nobody. */
type Day = [payers: string[], dims: number[], nanos: number[], unpriced: number[], tokens: number[], runs: number[], charges: number[], passes: number[], fails: number[]];

/** The last days each connection read. */
const scanned = new WeakMap<DatabaseSync, { key: string; days: Day[] }>();

/**
 * Every row on the given days, in the order they are stored. Packed columns are much faster to
 * read than an array for each row.
 *
 * Reading a long period is most of the work of a question about it, and one page asks several, as
 * does every new filter. So the last days read are kept until the summary changes.
 */
function scan(db: DatabaseSync, range: { from: string; to: string }): Day[] {
  const last = rows<[string | null]>(db, "SELECT MAX(day) FROM cost_daily")[0]![0] ?? "";
  const to = range.to < last ? range.to : last, key = [costState(db).generation, range.from, to].join(" ");
  const kept = scanned.get(db);
  if (kept?.key === key) return kept.days;
  scanned.delete(db);
  const days = rows<string[]>(db, `SELECT ${DAY_COLUMNS} FROM cost_daily d WHERE d.day >= ? AND d.day <= ? GROUP BY d.day`, range.from, to)
    .map((day) => day.map((column) => JSON.parse(column)) as Day);
  scanned.set(db, { key, days });
  return days;
}

/** Every row the given tasks or pull requests pay for, on any day, through the index that holds their cost. */
function chargesOf(db: DatabaseSync, kind: "task" | "pr", ids: readonly string[], usage: boolean): [number, number, number, number, number?, number?][] {
  const [column, index, only] = kind === "task"
    ? ["task_id", "idx_cost_daily_task", "d.pr_key = ''"] : ["pr_key", "idx_cost_daily_pr", "d.pr_key <> ''"];
  return rows(db, `SELECT o.key, d.dim_id, d.cost_nanos, d.unpriced${usage ? `, ${TOKENS}, d.runs` : ""}
    FROM json_each(?) o CROSS JOIN cost_daily d INDEXED BY ${index} ON d.${column} = o.value AND ${only}`, JSON.stringify(ids));
}

// Tokens and runs are not in the owner indexes, so each of their rows is a lookup. Past this share
// of all pull requests, reading every row in the order it is stored is faster.
const SCAN_SHARE = 0.25;

/**
 * Everything ever spent on these pull requests: their own charges, and their share of each task's.
 * `everyDay` reads every row and picks theirs out, for a caller that reads them all anyway.
 */
function eachPrCharge(db: DatabaseSync, prs: readonly Pr[], usage: boolean,
  visit: (pr: number, dim: number, nanos: number, unpriced: number, tokens: number, runs: number) => void,
  everyDay = usage && prs.length > rows<[number]>(db, "SELECT COUNT(*) FROM cost_prs")[0]![0] * SCAN_SHARE): void {
  if (prs.length === 0) return;
  const shares = allocations(db, prs);
  if (everyDay) {
    const own = new Map(prs.map((pr, index) => [pr.key, index]));
    for (const [payers, dims, nanos, unpriced, tokens, runs] of scan(db, { from: "", to: "9999-12-31" })) {
      payers.forEach((payer, row) => {
        const pr = own.get(payer);
        if (pr !== undefined) return visit(pr, dims[row]!, nanos[row]!, unpriced[row]!, tokens[row]!, runs[row]!);
        for (const { pr: each, share } of shares.get(payer) ?? []) {
          visit(each, dims[row]!, nanos[row]! * share, unpriced[row]! * share, tokens[row]! * share, runs[row]! * share);
        }
      });
    }
    return;
  }
  for (const [pr, dim, nanos, unpriced, tokens = 0, runs = 0] of chargesOf(db, "pr", prs.map((pr) => pr.key), usage)) {
    visit(pr, dim, nanos, unpriced, tokens, runs);
  }
  const payers = [...shares.values()];
  for (const [task, dim, nanos, unpriced, tokens = 0, runs = 0] of chargesOf(db, "task", [...shares.keys()], usage)) {
    for (const { pr, share } of payers[task]!) visit(pr, dim, nanos * share, unpriced * share, tokens * share, runs * share);
  }
}

/** One payer of a charge: a pull request, a task without one, or one of the pull requests that share a task. */
interface Payer extends Owner {
  /** Null when no pull request pays. */
  state: PrState | null;
  size: PrSizeBand | "";
  share: number;
}

type SharedTask = [id: string, taskType: string, repository: string, workStream: string, share: number | null, state: PrState | null,
  code: number | null, documentation: number | null, ignored: number | null];

/** Everyone who pays for the scanned charges, by the key `scan` gives, without those the query filters out. */
function payersOf(db: DatabaseSync, days: readonly Day[], query: CostQuery, sizes: PrSizeLimits): (key: string) => readonly Payer[] {
  const tests = ownerTests(query);
  const keep = (payer: Payer) => tests.every(([filter, test]) => test(payer[filter]));
  const seen = new Set<string>(), payers = new Map<string, Payer[]>();
  for (const [keys] of days) for (const key of keys) seen.add(key);
  const list = JSON.stringify([...seen]);
  for (const row of rows<PrColumns>(db, `SELECT ${PR_COLUMNS} FROM json_each(?) o CROSS JOIN cost_prs p ON p.pr_key = o.value ${PR_TASK}`, list)) {
    const pr = toPr(row, sizes);
    payers.set(pr.key, [{ ...pr, share: 1 }].filter(keep));
  }
  for (const [id, taskType, repository, workStream, share, state, code, documentation, ignored] of rows<SharedTask>(db,
    `SELECT t.task_id, t.kind, t.repository, t.work_stream_id, a.share, p.state, p.code_lines, p.documentation_lines, p.ignored_lines
      FROM json_each(?) o CROSS JOIN cost_tasks t ON t.task_id = o.value
      LEFT JOIN cost_allocations a ON a.task_id = t.task_id LEFT JOIN cost_prs p ON p.pr_key = a.pr_key`, list)) {
    const payer: Payer = { taskType, repository, workStream, share: share ?? 1, state, size: state && prSizeBand(toLines(code, documentation, ignored), sizes) || "" };
    const held = payers.get(id) ?? [];
    if (keep(payer)) held.push(payer);
    payers.set(id, held);
  }
  const nobody = [{ workStream: "", repository: "", taskType: "", size: "" as const, state: null, share: 1 }].filter(keep);
  return (key) => payers.get(key) ?? nobody;
}

/** Everything spent in the period, by description only, which one index answers whole. */
function spentByDim(db: DatabaseSync, scope: CostScope): [number, number, number, number, number][] {
  return rows(db, `SELECT dim_id, SUM(cost_nanos), SUM(unpriced), SUM(input + output + cache_read + cache_write), SUM(runs)
      FROM cost_daily INDEXED BY idx_cost_daily_dim WHERE day >= ? AND day <= ? GROUP BY dim_id`, scope.range.from, scope.range.to);
}

function filtersOwner(query: CostQuery): boolean {
  return COST_FILTERS.some((filter) => isPrDimension(filter) && query.filters[filter] !== undefined);
}

// ---- Figures -----------------------------------------------------------------------------

export class Tally {
  nanos = 0;
  unpriced = 0;
  estimated = 0;

  add(nanos: number, unpriced: number, estimated: boolean): void {
    this.nanos += nanos;
    this.unpriced += unpriced;
    if (estimated) this.estimated += nanos;
  }

  merge(other: Tally): void {
    this.nanos += other.nanos;
    this.unpriced += other.unpriced;
    this.estimated += other.estimated;
  }

  amount(): CostAmount {
    return {
      usd: this.nanos === 0 && this.unpriced > 0 ? null : this.nanos / NANOS,
      // Part of a shared charge is still a charge with no price.
      unpriced: Math.max(0, Math.ceil(this.unpriced - 1e-6)),
      estimated: this.nanos > 0 ? Math.min(1, this.estimated / this.nanos) : 0,
    };
  }
}

function per(amount: CostAmount, count: number): number | null {
  return amount.usd === null || count === 0 ? null : amount.usd / count;
}

/** Zero when there is nothing to take one of. */
export function medianNanos(values: Iterable<number>): number {
  const sorted = Float64Array.from(values).sort(), middle = sorted.length >> 1;
  if (sorted.length === 0) return 0;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function median(values: ArrayLike<number> & Iterable<number>): number | null {
  return values.length === 0 ? null : medianNanos(values) / NANOS;
}

/** Pull requests that count toward cost per line: ones with a known size that changed more than documentation. */
function hasCountedLines(pr: Pr): boolean {
  return pr.size !== "unknown" && pr.size !== "documentation";
}

function countedLines(prs: readonly Pr[]): number {
  return prs.reduce((sum, pr) => sum + (hasCountedLines(pr) ? pr.lines!.code : 0), 0);
}

function namesOf(db: DatabaseSync, used: Partial<Record<CostDimension, Iterable<string>>>): CostNames {
  const kinds: Record<string, CostDimension> = { workflow: "workflow", judge: "judge", work_stream: "workStream" };
  const sets = new Map(Object.entries(used).map(([dimension, values]) => [dimension, new Set(values)]));
  const names: CostNames = {};
  for (const [kind, key, name] of rows<[string, string, string]>(db, "SELECT kind, key, name FROM cost_names")) {
    const dimension = kinds[kind];
    if (dimension && sets.get(dimension)?.has(key)) (names[dimension] ??= {})[key] = name;
  }
  return names;
}

// ---- Overview ----------------------------------------------------------------------------

const TREND_WEEKS = 53;

/** The Monday of a day's week, or the first of its month. */
function bucketOf(day: string, unit: "week" | "month"): string {
  if (unit === "month") return `${day.slice(0, 7)}-01`;
  return addDays(day, -((new Date(day).getUTCDay() + 6) % 7));
}

function nextBucket(start: string, unit: "week" | "month"): string {
  return unit === "week" ? addDays(start, 7) : bucketOf(addDays(start, 31), "month");
}

function trendOf(prs: readonly Pr[], parts: Record<PrCostPart, Float64Array>, scope: CostScope): CostOverview["trend"] {
  const days = prs.map((pr) => pr.day).sort();
  if (days.length === 0) return { unit: "week", points: [] };
  // An open-ended period starts at the first merge, not at the beginning of time.
  const first = scope.range.from || days[0]!, last = scope.range.to < days.at(-1)! ? days.at(-1)! : scope.range.to;
  const unit = addDays(first, 7 * TREND_WEEKS) < last ? "month" : "week";
  const points = new Map<string, CostTrendPoint>();
  for (let start = bucketOf(first, unit); start <= last; start = nextBucket(start, unit)) {
    points.set(start, { start, merged: 0, parts: { coding: 0, reviews: 0, foreman: 0, planning: 0 } });
  }
  prs.forEach((pr, index) => {
    const point = points.get(bucketOf(pr.day, unit))!;
    point.merged += 1;
    for (const part of PR_COST_PARTS) point.parts[part] += parts[part][index]! / NANOS;
  });
  for (const point of points.values()) {
    for (const part of PR_COST_PARTS) if (point.merged) point.parts[part] /= point.merged;
  }
  return { unit, points: [...points.values()] };
}

/** What a merged pull request costs, how that moves, and what it is made of. */
export function costOverview(db: DatabaseSync, query: CostQuery, scope: CostScope): CostOverview {
  const dims = dimensions(db), { keep, estimated } = readDims(dims, query, [], true);
  const prs = settledPrs(db, "merged", query, scope);
  const chosen = new Set<CostPart>(query.parts);
  const parts = Object.fromEntries(PR_COST_PARTS.map((part) => [part, new Float64Array(prs.length)])) as Record<PrCostPart, Float64Array>;
  const byPart = Object.fromEntries(PR_COST_PARTS.map((part) => [part, new Tally()])) as Record<PrCostPart, Tally>;
  const coded = new Uint8Array(prs.length), counts = prs.map(hasCountedLines), counted = new Tally();
  eachPrCharge(db, prs, false, (pr, dim, nanos, unpriced) => {
    const { part } = dims[dim]!;
    if (part === "coding" && (nanos > 0 || unpriced > 0)) coded[pr] = 1;
    if (!keep[dim] || !chosen.has(part)) return;
    parts[part as PrCostPart][pr]! += nanos;
    byPart[part as PrCostPart].add(nanos, unpriced, estimated[dim]!);
    if (counts[pr]) counted.add(nanos, unpriced, estimated[dim]!);
  });

  const total = new Tally(), perPr = new Float64Array(prs.length);
  for (const part of PR_COST_PARTS) {
    total.merge(byPart[part]);
    parts[part].forEach((nanos, index) => { perPr[index]! += nanos; });
  }
  const cost = total.amount();
  return {
    range: scope.range, cost, perPr: per(cost, prs.length), medianPerPr: median(perPr), merged: prs.length,
    withoutCoding: coded.reduce((sum, value) => sum + (value ? 0 : 1), 0),
    unknownSize: prs.filter((pr) => pr.size === "unknown").length,
    perLine: per(counted.amount(), countedLines(prs)),
    parts: PR_COST_PARTS.filter((part) => chosen.has(part)).map((part) => {
      const amount = byPart[part].amount();
      return { part, cost: amount, perPr: per(amount, prs.length) };
    }),
    trend: trendOf(prs, parts, scope),
  };
}

// ---- Spending ----------------------------------------------------------------------------

function spentLine(part: CostPart, state: PrState | null): CostSpentLine {
  if (part === "planning" || part === "overhead" || part === "pipelines") return part;
  return state ?? (part === "reviews" ? "unlinkedReviews" : "unassigned");
}

class ReviewTally extends Tally {
  reviews = 0;
  passed = 0;
  failed = 0;

  get used(): boolean {
    return this.nanos > 0 || this.unpriced > 0 || this.reviews > 0;
  }

  row(value: string): CostReviewRow {
    const cost = this.amount(), reviews = Math.round(this.reviews);
    const passed = Math.round(this.passed), failed = Math.round(this.failed), finished = passed + failed;
    return {
      value, reviews, cost, passed, failed, perReview: per(cost, reviews),
      failedShare: finished > 0 ? failed / finished : null, perFailedReview: per(cost, failed),
    };
  }
}

function byCost(a: { cost: CostAmount }, b: { cost: CostAmount }): number {
  return (b.cost.usd ?? 0) - (a.cost.usd ?? 0);
}

/**
 * What was spent in the period: where it went, what each judge cost, and how good the figures are.
 * `shared` false leaves out runs whose cost was split over what they could have been for.
 */
export function costSpending(db: DatabaseSync, query: CostQuery, scope: CostScope, shared = true): CostSpending {
  const dims = dimensions(db), days = scan(db, scope.range);
  const payers = payersOf(db, days, query, scope.sizes);
  // The total does not depend on who pays, so a guessed owner makes only the lines an estimate.
  const total = readDims(dims, query, [], false, shared), owned = readDims(dims, query, [], true), judged = readDims(dims, query, ["judge"], false);
  const spent = new Tally(), lines = new Map(COST_SPENT_LINES.map((line) => [line, new Tally()]));
  const workflows = new Map<string, ReviewTally>(), judges = new Map<string, { all: ReviewTally; models: Map<string, ReviewTally> }>();
  /** The tallies each description's reviews count in, or null for a charge that is not a review. */
  const reviews = dims.map((dim) => {
    if (dim.part !== "reviews" && dim.judge === "") return null;
    const judge = held(judges, dim.judge, () => ({ all: new ReviewTally(), models: new Map<string, ReviewTally>() }));
    const tallies = [judge.all, held(judge.models, dim.model, () => new ReviewTally())];
    if (dim.workflow) tallies.push(held(workflows, dim.workflow, () => new ReviewTally()));
    return tallies;
  });
  const quality = new Quality(dims);

  for (const [keys, ids, nanos, unpriced, , runs, charges, passes, fails] of days) {
    keys.forEach((key, row) => {
      const id = ids[row]!;
      quality.add(id, nanos[row]!, unpriced[row]!, charges[row]!);
      if (!total.keep[id]) return;
      for (const { state, share } of payers(key)) {
        const cost = nanos[row]! * share, missing = unpriced[row]! * share;
        spent.add(cost, missing, total.estimated[id]!);
        lines.get(spentLine(dims[id]!.part, state))!.add(cost, missing, owned.estimated[id]!);
        for (const tally of (judged.keep[id] && reviews[id]) || []) {
          tally.add(cost, missing, judged.estimated[id]!);
          tally.reviews += runs[row]! * share;
          tally.passed += passes[row]! * share;
          tally.failed += fails[row]! * share;
        }
      }
    });
  }

  const reviewRows = (map: Map<string, ReviewTally>) => [...map].filter(([, tally]) => tally.used)
    .map(([value, tally]) => tally.row(value)).sort(byCost);
  const judgeRows = [...judges].filter(([, { all }]) => all.used)
    .map(([value, { all, models }]) => ({ ...all.row(value), models: reviewRows(models) })).sort(byCost);
  const workflowRows = reviewRows(workflows);
  return {
    total: spent.amount(), lines: [...lines].map(([line, tally]) => ({ line, cost: tally.amount() })),
    reviews: { workflows: workflowRows, judges: judgeRows }, quality: quality.figures(),
    names: namesOf(db, { workflow: workflowRows.map((row) => row.value), judge: judgeRows.map((row) => row.value) }),
  };
}

/** How good the period's figures are. It counts every charge, so a filter cannot hide a gap. */
class Quality {
  private charges = 0;
  private unpriced = 0;
  private nanos = 0;
  private estimated = 0;
  private unlinked = 0;
  private readonly models = new Map<string, number>();

  constructor(private readonly dims: readonly Dim[]) {}

  add(id: number, nanos: number, unpriced: number, charges: number): void {
    const dim = this.dims[id]!;
    this.charges += charges;
    this.nanos += nanos;
    if (dim.guessedOwner) this.estimated += nanos;
    if (!dim.linked && (dim.part === "coding" || dim.part === "reviews" || dim.part === "foreman")) this.unlinked += nanos;
    if (unpriced === 0) return;
    this.unpriced += unpriced;
    this.models.set(dim.model, (this.models.get(dim.model) ?? 0) + unpriced);
  }

  figures(): CostSpending["quality"] {
    const share = (nanos: number) => this.nanos > 0 ? nanos / this.nanos : 0;
    return {
      charges: Math.round(this.charges), unpriced: Math.round(this.unpriced),
      unpricedModels: [...this.models].map(([model, charges]) => ({ model, charges: Math.ceil(charges - 1e-6) })).sort((a, b) => b.charges - a.charges),
      estimatedShare: share(this.estimated), unlinkedShare: share(this.unlinked),
    };
  }
}

// ---- Breakdown ---------------------------------------------------------------------------

const BREAKDOWN_ROWS = 200;

/** Small numbers for lists of values, so that grouping a charge compares no text. */
class Codes {
  private readonly ids = new Map<string, number>();
  readonly values: string[][] = [];

  of(values: string[]): number {
    return held(this.ids, JSON.stringify(values), () => this.values.push(values) - 1);
  }
}
const CODES = 2 ** 26;

class Group extends Tally {
  tokens = 0;
  runs = 0;
  /** Cost on pull requests that count toward cost per line. */
  readonly counted = new Tally();
  /** Every charge a pull request paid here: its place, and the cost. */
  readonly payers: number[] = [];
  readonly paid: number[] = [];

  constructor(readonly charge: number, readonly owner: number) { super(); }

  include(other: Group): void {
    this.merge(other);
    this.tokens += other.tokens;
    this.runs += other.runs;
    this.counted.merge(other.counted);
  }
}

/** What each pull request that paid for any of these groups paid in all. */
function costPerPr(groups: Iterable<Group>, prs: number): number[] {
  const sums = new Float64Array(prs), used = new Uint8Array(prs), found: number[] = [];
  for (const { payers, paid } of groups) {
    for (let index = 0; index < payers.length; index++) {
      const pr = payers[index]!;
      if (!used[pr]) found.push(pr);
      used[pr] = 1;
      sums[pr]! += paid[index]!;
    }
  }
  return found.map((pr) => sums[pr]!);
}

const EMPTY_PR_FIGURES = { prs: null, perPr: null, usedBy: null, perPrUsed: null, medianPerPr: null, perLine: null };

/** Cost by one or two dimensions. */
export function costBreakdown(db: DatabaseSync, query: CostBreakdownQuery, scope: CostScope): CostBreakdown {
  const { by, basis } = query, merged = basis === "merged";
  const chargeBy = by.filter((name): name is ChargeFilter | "part" => !isPrDimension(name));
  const ownerBy = by.filter((name): name is keyof Owner | "size" => isPrDimension(name));
  const dims = dimensions(db), { keep, estimated } = readDims(dims, query, by, merged);
  const charges = new Codes(), owners = new Codes();
  const chargeCodes = dims.map((dim) => charges.of(chargeBy.map((name) => dim[name])));
  const chosen = new Set<CostPart>(query.parts);
  const groups = new Map<number, Group>();

  const add = (owner: number, dim: number, nanos: number, unpriced: number, tokens: number, runs: number): Group => {
    const charge = chargeCodes[dim]!;
    const group = held(groups, charge * CODES + owner, () => new Group(charge, owner));
    group.add(nanos, unpriced, estimated[dim]!);
    group.tokens += tokens;
    group.runs += runs;
    return group;
  };

  let prs: Pr[] = [];
  let ownerCodes: number[] = [];
  if (merged) {
    prs = settledPrs(db, "merged", query, scope);
    ownerCodes = prs.map((pr) => owners.of(ownerBy.map((name) => pr[name])));
    // A pull request that cost nothing still counts in its group.
    if (chargeBy.length === 0) for (const owner of ownerCodes) held(groups, owner, () => new Group(0, owner));
    const counts = prs.map(hasCountedLines);
    eachPrCharge(db, prs, true, (pr, dim, nanos, unpriced, tokens, runs) => {
      if (!keep[dim] || !chosen.has(dims[dim]!.part)) return;
      const group = add(ownerCodes[pr]!, dim, nanos, unpriced, tokens, runs);
      group.payers.push(pr);
      group.paid.push(nanos);
      if (counts[pr]) group.counted.add(nanos, unpriced, estimated[dim]!);
    });
  } else if (ownerBy.length === 0 && !filtersOwner(query)) {
    const none = owners.of([]);
    for (const [dim, nanos, unpriced, tokens, runs] of spentByDim(db, scope)) {
      if (keep[dim]) add(none, dim, nanos, unpriced, tokens, runs);
    }
  } else {
    const days = scan(db, scope.range), payers = payersOf(db, days, query, scope.sizes);
    const codes = new Map<Payer, number>();
    for (const [keys, ids, nanos, unpriced, tokens, runs] of days) {
      keys.forEach((key, row) => {
        if (!keep[ids[row]!]) return;
        for (const payer of payers(key)) {
          const owner = held(codes, payer, () => owners.of(ownerBy.map((name) => payer[name]))), { share } = payer;
          add(owner, ids[row]!, nanos[row]! * share, unpriced[row]! * share, tokens[row]! * share, runs[row]! * share);
        }
      });
    }
  }

  const total = new Group(0, 0);
  for (const group of groups.values()) total.include(group);

  // The pull requests each owner value stands for, which its cost is divided by.
  const prsOf = new Map<number, Pr[]>();
  prs.forEach((pr, index) => held(prsOf, ownerCodes[index]!, () => []).push(pr));

  const figures = (group: Group, over: Pr[]): Omit<CostBreakdownRow, "values"> => {
    const cost = group.amount();
    const shared = { cost, share: total.nanos > 0 ? group.nanos / total.nanos : 0, tokens: Math.round(group.tokens), runs: Math.round(group.runs) };
    if (!merged) return { ...shared, ...EMPTY_PR_FIGURES };
    const used = group === total ? costPerPr(groups.values(), prs.length) : costPerPr([group], prs.length);
    // Over the group's own pull requests, one that cost nothing counts. Over a model's, only its users do.
    const across = chargeBy.length === 0 || group === total ? [...used, ...Array<number>(over.length - used.length).fill(0)] : used;
    return {
      ...shared, prs: over.length, perPr: per(cost, over.length), usedBy: used.length, perPrUsed: per(cost, used.length),
      medianPerPr: median(across), perLine: per(group.counted.amount(), countedLines(over)),
    };
  };

  const sorted = [...groups.values()].sort((a, b) => b.nanos - a.nanos || b.unpriced - a.unpriced);
  const shown = sorted.slice(0, BREAKDOWN_ROWS).map((group): CostBreakdownRow => {
    const charge = charges.values[group.charge] ?? [], owner = owners.values[group.owner] ?? [];
    const values = by.map((name) => isPrDimension(name)
      ? owner[ownerBy.indexOf(name as keyof Owner)]! : charge[chargeBy.indexOf(name as ChargeFilter)]!);
    return { values, ...figures(group, prsOf.get(group.owner) ?? []) };
  });
  return {
    basis, by, rows: shown, other: otherRow(sorted.slice(BREAKDOWN_ROWS), total, merged && ownerBy.length === 0 ? prs.length : null),
    total: figures(total, prs),
    names: namesOf(db, Object.fromEntries(by.map((name, index) => [name, shown.map((row) => row.values[index]!)]))),
  };
}

function otherRow(rest: Group[], total: Group, prs: number | null): CostBreakdown["other"] {
  if (rest.length === 0) return null;
  const sum = new Group(0, 0);
  for (const group of rest) sum.include(group);
  const cost = sum.amount();
  return {
    ...EMPTY_PR_FIGURES, count: rest.length, cost, share: total.nanos > 0 ? sum.nanos / total.nanos : 0,
    tokens: Math.round(sum.tokens), runs: Math.round(sum.runs), prs, perPr: prs === null ? null : per(cost, prs),
  };
}

// ---- Pull requests -----------------------------------------------------------------------

/** A pull request is an outlier above this many times the median for its size, once there are enough to have one. */
export const OUTLIER_TIMES = 3;
export const OUTLIER_MIN_PRS = 20;

/**
 * The cost above which a pull request of each size is an outlier. A size with too few has none.
 * One that spent nothing on what is counted has no cost to compare with, and would pull the median down.
 */
export function outlierLimits(prs: readonly { size: PrSizeBand }[], nanos: ArrayLike<number>): Partial<Record<PrSizeBand, number>> {
  const limits: Partial<Record<PrSizeBand, number>> = {};
  for (const size of PR_SIZE_BANDS) {
    // An unknown size is not one size.
    if (size === "unknown") continue;
    const costs = prs.flatMap((pr, index) => pr.size === size && nanos[index]! > 0 ? [nanos[index]!] : []);
    if (costs.length >= OUTLIER_MIN_PRS) limits[size] = medianNanos(costs) * OUTLIER_TIMES;
  }
  return limits;
}

/** Each pull request's address, number and title, which only the ones shown need. */
export function prTitles(db: DatabaseSync, keys: readonly string[]): Map<string, [url: string, number: number, title: string]> {
  return new Map(rows<[string, string, number, string]>(db,
    "SELECT pr_key, url, number, title FROM cost_prs WHERE pr_key IN (SELECT value FROM json_each(?))", JSON.stringify(keys))
    .map(([key, ...rest]) => [key, rest]));
}

/** One page of the period's merged or closed pull requests. */
export function costPrs(db: DatabaseSync, query: CostPrsQuery, scope: CostScope): CostPrs {
  const dims = dimensions(db), { keep, estimated } = readDims(dims, query, [], true);
  const prs = settledPrs(db, query.state, query, scope), chosen = new Set<CostPart>(query.parts);
  const nanosOf = new Float64Array(prs.length);
  eachPrCharge(db, prs, false, (pr, dim, nanos) => {
    if (keep[dim] && chosen.has(dims[dim]!.part)) nanosOf[pr]! += nanos;
  });
  const limits = query.state === "merged" ? outlierLimits(prs, nanosOf) : {};
  const newest = (a: number, b: number) => prs[b]!.day.localeCompare(prs[a]!.day) || prs[b]!.key.localeCompare(prs[a]!.key);
  const orders: Record<CostPrsQuery["order"], (a: number, b: number) => number> = {
    cost: (a, b) => nanosOf[b]! - nanosOf[a]! || newest(a, b),
    size: (a, b) => (prs[b]!.lines?.code ?? -1) - (prs[a]!.lines?.code ?? -1) || newest(a, b),
    newest,
  };
  // A page past the end, from an old link or a list that has shrunk, is the last one.
  const lastPage = Math.floor(Math.max(0, prs.length - 1) / query.limit) * query.limit;
  const offset = query.offset < prs.length ? query.offset : lastPage;
  const page = prs.map((_, index) => index).sort(orders[query.order]).slice(offset, offset + query.limit);

  // Only the page needs its detail.
  const shown = page.map((index) => prs[index]!);
  const detail = shown.map(() => ({ all: new Tally(), rounds: 0, parts: new Map<PrCostPart, number>(), models: new Map<string, number>() }));
  eachPrCharge(db, shown, false, (pr, id, nanos, unpriced) => {
    const dim = dims[id]!, row = detail[pr]!;
    row.rounds = Math.max(row.rounds, dim.round);
    if (!keep[id] || !chosen.has(dim.part)) return;
    row.all.add(nanos, unpriced, estimated[id]!);
    row.parts.set(dim.part as PrCostPart, (row.parts.get(dim.part as PrCostPart) ?? 0) + nanos);
    row.models.set(dim.model, (row.models.get(dim.model) ?? 0) + nanos);
  });
  const said = prTitles(db, shown.map((pr) => pr.key));
  return {
    total: prs.length, offset,
    rows: shown.map((pr, index): CostPrRow => {
      const { all, rounds, parts, models } = detail[index]!, [url, number, title] = said.get(pr.key)!;
      return {
        key: pr.key, url, repository: pr.repository, number, title, day: pr.day, size: pr.size, lines: pr.lines, rounds,
        cost: all.amount(), outlier: nanosOf[page[index]!]! > (limits[pr.size] ?? Infinity),
        parts: PR_COST_PARTS.flatMap((part) => parts.has(part) ? [{ part, usd: parts.get(part)! / NANOS }] : []),
        models: [...models].sort((a, b) => b[1] - a[1]).map(([model, nanos]) => ({ model, usd: nanos / NANOS })),
      };
    }),
  };
}

// ---- Insights ----------------------------------------------------------------------------

/** What one merged pull request spent on coding with one model at one effort. */
export interface InsightCoding {
  model: string;
  effort: string;
  nanos: number;
  /** Whether that effort was worked out afterwards. */
  guessed: boolean;
  /** Whether the query's filters keep it. */
  kept: boolean;
}

/** What the insight rules know about one merged pull request. Its costs are what the query counts. */
export interface InsightPr {
  key: string;
  size: PrSizeBand;
  parts: Map<CostPart, Tally>;
  /** The parts with a run whose cost was shared across several pull requests. */
  shared: Set<CostPart>;
  /** All of its coding, whatever is filtered: a filter does not change what wrote a pull request. */
  coding: InsightCoding[];
  /** Coding charges with no known price, so what did most of the coding is not known either. */
  codingUnpriced: number;
  firstRound: Tally;
  laterRounds: Tally;
  /** What the later rounds cost, by workflow. Empty when it never needed one. */
  laterWorkflows: Map<string, number>;
}

/** Every merged pull request in the period, as the insight rules see it. */
export function insightPrs(db: DatabaseSync, query: CostQuery, scope: CostScope): InsightPr[] {
  const dims = dimensions(db), { keep, estimated } = readDims(dims, query, [], true);
  // Leaving out estimates does not make up for what a shared run would have added.
  const matches = readDims(dims, { ...query, exact: false }, [], true).keep;
  const prs = settledPrs(db, "merged", query, scope), chosen = new Set<CostPart>(query.parts);
  const facts = prs.map(({ key, size }): InsightPr => ({
    key, size, parts: new Map(), shared: new Set(), coding: [], codingUnpriced: 0,
    firstRound: new Tally(), laterRounds: new Tally(), laterWorkflows: new Map(),
  }));
  eachPrCharge(db, prs, false, (index, id, nanos, unpriced) => {
    const dim = dims[id]!, pr = facts[index]!;
    if (dim.part === "coding") {
      pr.codingUnpriced += unpriced;
      const same = pr.coding.find((each) => each.model === dim.model && each.effort === dim.effort
        && each.guessed === dim.guessedEffort && each.kept === keep[id]);
      if (same) same.nanos += nanos;
      else pr.coding.push({ model: dim.model, effort: dim.effort, nanos, guessed: dim.guessedEffort, kept: keep[id]! });
    }
    if (dim.shared && matches[id] && chosen.has(dim.part)) pr.shared.add(dim.part);
    if (!keep[id] || !chosen.has(dim.part)) return;
    held(pr.parts, dim.part, () => new Tally()).add(nanos, unpriced, estimated[id]!);
    if (dim.part !== "reviews" || dim.round === 0) return;
    (dim.round > 1 ? pr.laterRounds : pr.firstRound).add(nanos, unpriced, estimated[id]!);
    if (dim.round > 1) pr.laterWorkflows.set(dim.workflow, (pr.laterWorkflows.get(dim.workflow) ?? 0) + nanos);
    // The judge rule reads the period's days as well. For all time, those are every day there is.
  }, scope.range.from === "");
  return facts;
}

// ---- Exported telemetry ------------------------------------------------------------------

export interface SettledPrCost {
  key: string;
  state: "merged" | "closed";
  size: PrSizeBand;
  parts: Record<PrCostPart, CostAmount>;
}

/** What the longest settled of the pull requests not yet exported cost, by every part. */
export function settledPrCosts(
  db: DatabaseSync, due: { settledBefore: number; unsizedBefore: number; limit: number }, sizes: PrSizeLimits,
): SettledPrCost[] {
  const prs = rows<PrColumns>(db, `SELECT ${PR_COLUMNS} FROM cost_prs p ${PR_TASK}
      WHERE p.exported_at IS NULL AND p.state <> 'open' AND p.settled_at <= ? AND (p.sized_at IS NOT NULL OR p.settled_at <= ?)
      ORDER BY p.settled_at LIMIT ?`, due.settledBefore, due.unsizedBefore, due.limit).map((row) => toPr(row, sizes));
  if (prs.length === 0) return [];
  const dims = dimensions(db);
  const tallies = prs.map(() => Object.fromEntries(PR_COST_PARTS.map((part) => [part, new Tally()])) as Record<PrCostPart, Tally>);
  eachPrCharge(db, prs, false, (pr, id, nanos, unpriced) => {
    const { part, guessedOwner } = dims[id]!;
    // A pull request never pays for overhead or pipelines.
    tallies[pr]![part as PrCostPart]?.add(nanos, unpriced, guessedOwner);
  });
  return prs.map((pr, index) => ({
    key: pr.key, state: pr.state as "merged" | "closed", size: pr.size,
    parts: Object.fromEntries(PR_COST_PARTS.map((part) => [part, tallies[index]![part].amount()])) as Record<PrCostPart, CostAmount>,
  }));
}

// ---- Status ------------------------------------------------------------------------------

/** How complete the summary is, and every value there is to filter it by. */
export function costStatus(db: DatabaseSync, scope: CostScope): CostStatus {
  const dims = dimensions(db);
  const column = (sql: string) => rows<[string]>(db, sql).map(([value]) => value);
  const found: Record<CostFilter, Iterable<string>> = {
    provider: dims.map((dim) => dim.provider), model: dims.map((dim) => dim.model), effort: dims.map((dim) => dim.effort),
    judge: dims.map((dim) => dim.judge), workflow: dims.map((dim) => dim.workflow),
    workStream: column("SELECT DISTINCT work_stream_id FROM cost_tasks"),
    repository: column("SELECT repository FROM cost_tasks UNION SELECT repository FROM cost_prs"),
    taskType: column("SELECT DISTINCT kind FROM cost_tasks"),
    size: [],
  };
  // `dims` has a hole for every id that is not in use.
  const values = Object.fromEntries(COST_FILTERS.map((filter) => [filter,
    [...new Set(found[filter])].filter((value) => value !== undefined)])) as Record<CostFilter, string[]>;
  const names = namesOf(db, values);
  for (const filter of COST_FILTERS) {
    const label = (value: string) => value === "" ? "￿" : costValueLabel(filter, value, names);
    values[filter].sort((a, b) => label(a).localeCompare(label(b)));
  }
  values.size = [...PR_SIZE_BANDS];
  return { ...costSummaryStatus(db), range: scope.range, options: values, names };
}
