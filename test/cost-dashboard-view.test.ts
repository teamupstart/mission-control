/**
 * What is at stake: a link has to reopen the view it was copied from, a bad one must not break the
 * page, and a figure must never look more certain than it is.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CostDashboardConfigSchema } from "../src/shared/cost-dashboard.ts";
import { COST_FILTERS, type CostAmount, type CostBreakdown, type CostOverview, type CostPrs, type CostSpending, type CostStatus } from "../src/shared/cost-query.ts";
import { CostDashboardPage } from "../src/web/components/cost/CostDashboard.tsx";
import { SizeForm } from "../src/web/components/cost/CostSizeSettings.tsx";
import { axisTop } from "../src/web/components/cost/CostTrend.tsx";
import { api, fetchCostRead } from "../src/web/lib/api.ts";
import { costRequests, costView, costViewParams, fmtSmallUsd, parseCostView, withFilter, type CostView } from "../src/web/lib/cost-view.ts";
import { missionRouteHash, parseMissionRoute } from "../src/web/workflows/useWorkflowRoute.ts";
import type { CostDashboardReads, CostRead } from "../src/web/useCostDashboard.ts";

const html = (element: ReactElement) => renderToStaticMarkup(element);
const text = (markup: string) => markup.replaceAll(/<span class="tt-desc"[^>]*>.*?<\/span>|<span id="[^"]*" class="tt-desc">.*?<\/span>/g, "").replaceAll(/<[^>]+>/g, " ").replaceAll(/\s+/g, " ");

test("a view survives its own address", () => {
  const view = costView({
    period: "custom", from: "2026-05-01", to: "2026-05-31", filters: { model: ["a,b&c", ""], size: ["low"] }, parts: ["coding", "planning"],
    exact: true, by: ["judge", "model"], basis: "spent", state: "closed", order: "newest", offset: 25, tab: "settings",
  });
  assert.deepEqual(parseCostView(new URLSearchParams(costViewParams(view))), view);
  const route = { page: "settings", category: "cost", cost: view } as const;
  assert.deepEqual(parseMissionRoute(missionRouteHash(route)), route);
});

test("the default view adds nothing to the address, and other categories never carry one", () => {
  assert.equal(costViewParams(costView()), "");
  assert.deepEqual(parseMissionRoute("#/settings/cost"), { page: "settings", category: "cost" });
  assert.deepEqual(parseMissionRoute("#/settings/display?period=90d"), { page: "settings", category: "display" });
  assert.equal(missionRouteHash({ page: "settings", category: "cost", anchor: "cost/track", cost: costView({ exact: true }) }),
    "#/settings/cost?anchor=cost%2Ftrack");
});

test("a part of a link nobody could ask for is dropped, and the rest works", () => {
  const read = (query: string) => parseCostView(new URLSearchParams(query));
  assert.deepEqual(read("period=century&by=horoscope&state=lost&repository=acme/widgets"), costView({ filters: { repository: ["acme/widgets"] } }));
  assert.equal(read("period=custom&from=2026-05-02&to=2026-05-01").period, "30d");
  assert.equal(read("tab=nonsense").tab, "dashboard");
});

test("changing a filter starts the list again, and only asks what depends on it", () => {
  const view = costView({ offset: 50 });
  const filtered = withFilter(view, "size", ["low"]);
  assert.equal(filtered.offset, 0);
  assert.deepEqual(withFilter(filtered, "size", []).filters, {});
  const before = costRequests(view), after = costRequests({ ...view, by: ["part"] });
  assert.deepEqual(Object.keys(before).filter((key) => before[key as "prs"] !== after[key as "prs"]), ["breakdown"]);
  const planned = costRequests({ ...view, parts: ["coding"] });
  assert.equal(planned.spending, before.spending, "what was spent does not depend on what a pull request pays for");
});

test("small amounts and axes stay readable", () => {
  assert.deepEqual([null, 0, 0.00001, 0.0123, 4].map(fmtSmallUsd), ["-", "$0.00", "<$0.0001", "$0.0123", "$4.00"]);
  for (const value of [0, 0.004, 0.9, 7, 14, 299, 12_345]) assert.ok(axisTop(value) >= value && axisTop(value) <= Math.max(3, value * 3), `${value}`);
});

const amount = (usd: number | null, rest: Partial<CostAmount> = {}): CostAmount => ({ usd, estimated: 0, unpriced: 0, ...rest });
const answered = <T,>(data: T | null, rest: Partial<CostRead<T>> = {}): CostRead<T> => ({ data, covers: "/this-view", error: null, loading: false, retry: () => {}, ...rest });
const status: CostStatus = {
  range: { from: "2026-01-01", to: "2026-01-30" }, generation: 1, waiting: 0, sealedBefore: "", sizes: { known: 1, waiting: 1 }, firstDay: "2026-01-05", history: { done: true, progress: 1 }, names: {},
  options: Object.fromEntries(COST_FILTERS.map((filter) => [filter, ["one", "two"]])) as CostStatus["options"],
};
const overview: CostOverview = {
  range: { from: "2026-01-01", to: "2026-01-30" },
  cost: amount(20, { estimated: 0.1, unpriced: 2 }), perPr: 10, medianPerPr: 4, merged: 2, withoutCoding: 0, unknownSize: 1, perLine: 0.02,
  parts: [{ part: "coding", cost: amount(20), perPr: 10 }],
  trend: { unit: "week", points: [{ start: "2026-01-05", merged: 2, parts: { coding: 10, reviews: 0, foreman: 0, planning: 0 } }] },
};
function page(reads: Partial<CostDashboardReads> = {}, view: CostView = costView(), streams = false): string {
  return html(createElement(CostDashboardPage, {
    view, onView: () => {}, streams,
    reads: { status: answered(status), overview: answered<CostOverview>(null), spending: answered(null), breakdown: answered(null), prs: answered(null), ...reads } as CostDashboardReads,
    settings: { config: CostDashboardConfigSchema.parse({}), revision: "", loadError: null, retry: () => {}, save: async () => null },
  }));
}

test("the headline says in words what its marks mean", () => {
  const markup = page({ overview: answered(overview) });
  assert.match(text(markup), /≈ Estimated \$10\.00 \+ or more: 2 charges have no known price/);
  assert.match(text(markup), /on average, over 2 merged pull requests/);
  assert.match(markup, /≈ marks one/);
});

test("the total spent is shown only beside figures for the same view", () => {
  const spending: CostSpending = { total: amount(30), lines: [], reviews: { judges: [], workflows: [] }, names: {},
    quality: { charges: 1, unpriced: 0, unpricedModels: [], unlinkedShare: 0, estimatedShare: 0 } };
  const shown = (headline: string, total: string, loading = false) =>
    text(page({ overview: answered(overview, { covers: headline, loading }), spending: answered(spending, { covers: total, loading }) }));
  assert.match(shown("/b", "/b"), /Spent in the period \$30\.00/);
  assert.doesNotMatch(shown("/b", "/a"), /Spent in the period/);
  assert.match(shown("/a", "/a", true), /Spent in the period \$30\.00/, "both are the last view's, and marked as old");
  assert.doesNotMatch(shown("/b", "/a", true), /Spent in the period/, "two old answers can be to two different views");
});

test("every state has its own words", () => {
  assert.match(page({ status: answered({ ...status, firstDay: null }) }), /No charges yet/);
  const filling = page({ status: answered({ ...status, firstDay: null, history: { done: false, progress: 0.42 } }) });
  assert.match(filling, /Reading past charges: 42%/);
  assert.doesNotMatch(filling, /No charges yet/);
  assert.match(page({ overview: answered<CostOverview>(null, { loading: true }) }), /Loading cost per merged pull request/);
  const none = { ...overview, cost: amount(0), perPr: null, medianPerPr: null, merged: 0 };
  assert.match(page({ overview: answered(none) }), /Show all time/);
  assert.match(page({ overview: answered(none) }, costView({ filters: { size: ["low"] } })), /that matches the filters/);
  const failed = page({ overview: answered(overview, { error: "disk is full" }) });
  assert.match(failed, /disk is full/);
  assert.match(failed, /is-stale/, "the last figures stay, marked as old");
});

test("the size form comes after the figures above it, so a link to it stays in place", () => {
  const all = { overview: answered(overview), spending: answered<CostSpending>(null, { error: "x" }), breakdown: answered<CostBreakdown>(null, { error: "x" }), prs: answered<CostPrs>(null, { error: "x" }) };
  assert.match(page(all), /data-anchor="cost\/size-bands"/, "a figure that failed holds nothing up");
  assert.doesNotMatch(page({ ...all, prs: answered<CostPrs>(null, { loading: true }) }), /cost\/size-bands/);
  assert.match(page({ status: answered({ ...status, firstDay: null }) }), /cost\/size-bands/);
  assert.doesNotMatch(page({ status: answered({ ...status, firstDay: null, history: { done: false, progress: 0.1 } }) }), /cost\/size-bands/,
    "the first charge read brings the figures in above it");
});

test("work streams are offered only while they are on, or while one is still chosen", () => {
  assert.doesNotMatch(page(), /Work stream/);
  assert.match(text(page({}, costView({ filters: { workStream: ["one"] } }))), /Work stream: one/);
  assert.match(page({}, costView(), true), /Work stream/);
});

test("the size form names what is wrong before anything is saved", () => {
  const form = (sizeBands: { low: number; medium: number }) => html(createElement(SizeForm, {
    config: { ...CostDashboardConfigSchema.parse({}), sizeBands }, save: async () => null }));
  assert.doesNotMatch(form({ low: 300, medium: 1200 }), /role="alert"/);
  assert.match(form({ low: 1200, medium: 300 }), /role="alert"/);
  assert.match(form({ low: 0, medium: 300 }), /whole number of lines/);
});

test("a save or a read that is never answered ends, and says why", async (t) => {
  t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort(new DOMException("signal timed out", "TimeoutError")));
  t.mock.method(globalThis, "fetch", async (_path: string, init: RequestInit) => { init.signal!.throwIfAborted(); return new Response("{}"); });
  assert.deepEqual(await api.setCostDashboardConfig({ ignoredPaths: [] }), { ok: false, error: "The daemon did not answer in time." });
  assert.deepEqual(await fetchCostRead("/api/cost/overview", new AbortController().signal), { ok: false, error: "The daemon did not answer in time." });
});
