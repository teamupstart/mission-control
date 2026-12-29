import {
  COST_FILTERS, CostBreakdownQuerySchema, CostPrsQuerySchema, costQueryInput, costQueryParams, insightRange,
  type CostBreakdownQuery, type CostFilter, type CostInsightFocus, type CostPrsQuery,
} from "@shared/cost-query.ts";

/** What Settings > Cost shows. All of it is in the address, so any view can be linked. */
export interface CostView extends CostBreakdownQuery, CostPrsQuery {
  tab: "dashboard" | "settings";
}

const VIEW_DEFAULTS: CostView = { tab: "dashboard", ...CostBreakdownQuerySchema.parse({}), ...CostPrsQuerySchema.parse({}) };

export function costView(change: Partial<CostView> = {}): CostView {
  return { ...VIEW_DEFAULTS, ...change };
}

/** Read a view from an address. A part nobody could ask for is dropped, and the rest of the link still works. */
export function parseCostView(params: URLSearchParams): CostView {
  const { filters = {}, period, from, to, ...rest } = costQueryInput(params) as Record<string, unknown> & { filters?: object };
  // A custom period is only valid with its days, so they are tried together.
  const attempts: Record<string, unknown>[] = [{ period, from, to }, ...Object.entries(rest).map(([key, value]) => ({ [key]: value })),
    ...Object.entries(filters).map(([filter, values]) => ({ filters: { [filter]: values } }))];
  let view = costView({ tab: params.get("tab") === "settings" ? "settings" : "dashboard" });
  for (const attempt of attempts) {
    const breakdown = CostBreakdownQuerySchema.safeParse(attempt), prs = CostPrsQuerySchema.safeParse(attempt);
    if (!breakdown.success || !prs.success) continue;
    const parsed: CostView = { ...view, ...breakdown.data, ...prs.data };
    for (const key of Object.keys(attempt) as (keyof CostView)[]) {
      if (attempt[key] === undefined) continue;
      view = { ...view, [key]: key === "filters" ? { ...view.filters, ...parsed.filters } : parsed[key] };
    }
  }
  return view;
}

/** The view as an address, without whatever is a default. */
export function costViewParams({ tab, ...query }: CostView): string {
  const params = costQueryParams(query);
  if (tab !== "dashboard") params.set("tab", tab);
  return params.toString();
}

/** The part of the view every figure depends on, as each request's parameters. */
export function costRequests(view: CostView): Record<"overview" | "spending" | "breakdown" | "prs" | "insights", string> {
  const { period, from, to, filters, parts, exact, by, basis, state, order, offset, limit } = view;
  const shared = { period, from, to, filters, parts, exact };
  // What was spent does not depend on which parts a pull request is charged for.
  const spent = { period, from, to, filters, exact };
  const address = (route: string, query: Parameters<typeof costQueryParams>[0]) => {
    const params = costQueryParams(query).toString();
    return `/api/cost/${route}${params ? `?${params}` : ""}`;
  };
  return {
    overview: address("overview", shared),
    spending: address("spending", spent),
    breakdown: address("breakdown", basis === "spent" ? { ...spent, by, basis } : { ...shared, by, basis }),
    prs: address("prs", { ...shared, state, order, offset, limit }),
    insights: address("insights", shared),
  };
}

/** The local day, which every period but a custom one ends on. */
export function today(): string {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

/** Change what the figures cover. The list of pull requests starts again at its first page. */
export function narrow(view: CostView, change: Partial<CostView>): CostView {
  return { ...view, ...change, offset: 0 };
}

export function withFilter(view: CostView, filter: CostFilter, values: string[]): CostView {
  const { [filter]: _, ...others } = view.filters;
  return narrow(view, { filters: values.length > 0 ? { ...others, [filter]: values } : others });
}

export function hasFilters(view: CostView): boolean {
  return view.exact || COST_FILTERS.some((filter) => view.filters[filter] !== undefined);
}

/**
 * The page a finding is about: its filters on top of the page's own, the breakdown that shows the
 * comparison, and the same days. An insight looks at 90 or more, so a shorter period grows to them,
 * or the page would not show what the card counted.
 */
export function focusOn(view: CostView, { filters, by, basis = "merged" }: CostInsightFocus): CostView {
  const period: Partial<CostView> = view.period === "7d" || view.period === "30d" ? { period: "90d" }
    : view.period === "custom" ? insightRange({ from: view.from!, to: view.to! }) : {};
  // Most insights are about merged pull requests, and the outliers are the most expensive ones.
  return narrow(view, { ...period, filters: { ...view.filters, ...filters }, ...(by ? { by, basis } : {}), state: "merged", order: "cost" });
}

/** How a figure is written. A cost per line is a fraction of a cent, which must not become "<$0.01". */
export function fmtSmallUsd(usd: number | null): string {
  if (usd === null) return "-";
  if (usd > 0 && usd < 0.0001) return "<$0.0001";
  return usd > 0 && usd < 1 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

export function fmtShare(share: number): string {
  const percent = share * 100;
  if (percent > 0 && percent < 0.1) return "<0.1%";
  return `${percent.toFixed(percent < 10 && percent > 0 ? 1 : 0)}%`;
}

const DAY = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const MONTH = new Intl.DateTimeFormat("en-US", { month: "short", year: "numeric", timeZone: "UTC" });

export function fmtDay(day: string): string {
  return DAY.format(new Date(day));
}

/** Days as a person reads them. All time starts before every day. */
export function fmtRange({ from, to }: { from: string; to: string }): string {
  if (from === "") return "all time";
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
  return `${fmtDay(from)} to ${fmtDay(to)}, ${days.toLocaleString("en-US")} days`;
}

export function fmtBucket(day: string, unit: "week" | "month"): string {
  return unit === "month" ? MONTH.format(new Date(day)) : fmtDay(day);
}
