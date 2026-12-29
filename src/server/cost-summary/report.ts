import type { PrSizeLimits } from "@shared/cost-parts.ts";
import {
  COST_ESTIMATE_NOTE, CostBreakdownQuerySchema, CostPrsQuerySchema, CostQuerySchema, costValueLabel,
  type CostReport, type CostReportQuery,
} from "@shared/cost-query.ts";
import type { CostReader } from "./reader.ts";

/** Small enough for an agent to read. The rows that do not fit are left out, and the answer says so. */
export const COST_REPORT_MAX_BYTES = 32 * 1024;

/**
 * A cost question from an agent, answered by the questions the dashboard asks, so the two agree.
 * Titles and the ids of tasks and sessions are left out.
 */
export async function costReport(
  reader: Pick<CostReader, "ask">, query: CostReportQuery, sizes: PrSizeLimits, maxBytes = COST_REPORT_MAX_BYTES,
): Promise<CostReport> {
  const shared = CostQuerySchema.parse(query);
  const [body, { quality }, { history }] = await Promise.all([
    query.view === "prs" ? pullRequests(reader, query, sizes) : breakdown(reader, query, sizes),
    reader.ask("spending", shared, sizes),
    reader.ask("status", shared, sizes),
  ]);
  const report: CostReport = {
    note: COST_ESTIMATE_NOTE, ...body,
    quality: {
      unpricedShare: quality.charges > 0 ? quality.unpriced / quality.charges : 0,
      estimatedShare: quality.estimatedShare, unlinkedShare: quality.unlinkedShare,
    },
    historyComplete: history.done,
  };
  return fit(report, maxBytes);
}

type Body = Omit<CostReport, "note" | "quality" | "historyComplete">;

async function breakdown(reader: Pick<CostReader, "ask">, query: CostReportQuery, sizes: PrSizeLimits): Promise<Body> {
  const { rows, other, total, names } = await reader.ask("breakdown", CostBreakdownQuerySchema.parse(query), sizes);
  return {
    view: "breakdown", total, matching: rows.length + (other?.count ?? 0), cut: null, nextOffset: null,
    rows: rows.slice(0, query.limit).map(({ values, ...figures }) => ({
      ...Object.fromEntries(query.by.map((name, index) => [name, { value: values[index]!, label: costValueLabel(name, values[index]!, names) }])),
      ...figures,
    })),
  };
}

async function pullRequests(reader: Pick<CostReader, "ask">, query: CostReportQuery, sizes: PrSizeLimits): Promise<Body> {
  const [page, overview] = await Promise.all([
    reader.ask("prs", CostPrsQuerySchema.parse(query), sizes),
    // The headline is about merged pull requests only.
    query.state === "merged" ? reader.ask("overview", CostQuerySchema.parse(query), sizes) : null,
  ]);
  return {
    view: "prs",
    total: overview && { cost: overview.cost, prs: overview.merged, perPr: overview.perPr, medianPerPr: overview.medianPerPr, perLine: overview.perLine },
    matching: page.total, cut: null, nextOffset: page.offset + page.rows.length,
    rows: page.rows.map(({ url, repository, number, day, size, lines, rounds, cost, parts, models, outlier }) =>
      ({ url, repository, number, day, size, lines, rounds, cost, parts, models, outlier })),
  };
}

/** Drop rows from the end until the answer fits, then say how many are missing and how to get them. */
function fit(report: CostReport, maxBytes: number): CostReport {
  const start = (report.nextOffset ?? report.rows.length) - report.rows.length;
  for (let shown = report.rows.length; ; shown--) {
    const next = start + shown, more = next < report.matching, paged = report.view === "prs";
    const answer: CostReport = {
      ...report, rows: report.rows.slice(0, shown), nextOffset: paged && more ? next : null,
      cut: !more ? null : `Shows ${shown} of ${report.matching} rows. The total covers all of them. ${
        paged ? "Ask again with nextOffset as the offset for more." : "Filter to see the rest."}`,
    };
    if (shown === 0 || Buffer.byteLength(JSON.stringify(answer)) <= maxBytes) return answer;
  }
}
