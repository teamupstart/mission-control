import { useRef } from "react";
import { WORK_STREAMS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { COST_PART_LABELS, type CostOverview, type CostSpending, type CostStatus } from "@shared/cost-query.ts";
import { useCostDashboard, useCostDashboardSettings, type CostDashboardReads, type CostDashboardSettings, type CostRead } from "../../useCostDashboard.ts";
import { useFeatureFlag } from "../../useFeatureFlag.ts";
import { fmtSmallUsd, hasFilters, narrow, type CostView } from "../../lib/cost-view.ts";
import { Tooltip } from "../Tooltip.tsx";
import { CostSection, Money, ReadError } from "./bits.tsx";
import { CostBreakdownSection } from "./CostBreakdownSection.tsx";
import { CostFilters } from "./CostFilters.tsx";
import { CostInsightsSection } from "./CostInsightsSection.tsx";
import { CostPrsSection } from "./CostPrsSection.tsx";
import { CostReviewsSection } from "./CostReviewsSection.tsx";
import { CostSizeSettings } from "./CostSizeSettings.tsx";
import { CostQualitySection, CostSpendingSection } from "./CostSpendingSection.tsx";
import { CostTrend } from "./CostTrend.tsx";

/** Settings > Cost > Dashboard: what a merged pull request costs, and why. */
export function CostDashboard({ view, onView }: { view: CostView; onView: (view: CostView) => void }): React.JSX.Element {
  const settings = useCostDashboardSettings();
  return <CostDashboardPage view={view} onView={onView} reads={useCostDashboard(view, settings.revision)} settings={settings}
    streams={useFeatureFlag(WORK_STREAMS_FLAG_ID)} />;
}

export function CostDashboardPage({ view, onView, reads, settings, streams }: {
  view: CostView;
  onView: (view: CostView) => void;
  reads: CostDashboardReads;
  settings: CostDashboardSettings;
  streams: boolean;
}): React.JSX.Element {
  const { status, overview, spending, breakdown, prs, insights } = reads;
  const nothingYet = status.data !== null && status.data.firstDay === null;
  // The size form waits for the first figures above it, which would push it away from a link to it.
  // Before the first charge there are none, unless past charges are still being read.
  const drawn = useRef(false);
  drawn.current ||= nothingYet ? status.data!.history.done : [overview, spending, breakdown, prs, insights].every(({ data, error }) => data !== null || error !== null);
  return (
    <div className="cost-dashboard">
      {status.error && <ReadError what="the cost summary" error={status.error} retry={status.retry} />}
      {status.data && <Progress status={status.data} />}
      {nothingYet ? (
        status.data!.history.done && (
          <div className="cost-nothing">
            <h3>No charges yet</h3>
            <p>Costs appear here once a session or a review has spent something. Codex, and the sessions Mission Control runs, need no setup.</p>
            <Tooltip label="Open the Settings tab, where Claude's own cost reports are switched on">
              <button type="button" className="btn" onClick={() => onView({ ...view, tab: "settings" })}>Check cost tracking</button>
            </Tooltip>
          </div>
        )
      ) : (
        <>
          <CostFilters view={view} onView={onView} status={status.data} streams={streams} />
          <Headline read={overview} spending={spending} view={view} onView={onView} />
          <CostInsightsSection read={insights} view={view} onView={onView} />
          <CostBreakdownSection read={breakdown} view={view} onView={onView} streams={streams} />
          <CostReviewsSection read={spending} />
          <CostPrsSection read={prs} view={view} onView={onView} />
          <CostSpendingSection read={spending} />
          <CostQualitySection read={spending} overview={overview.data} status={status.data} />
        </>
      )}
      {drawn.current && <CostSizeSettings settings={settings} />}
      <p className="settings-hint cost-disclaimer">
        Every figure is an API-equivalent estimate, not an invoice. ≈ marks one that includes charges matched to their owner afterwards, and + one that leaves out charges with no known price.
      </p>
    </div>
  );
}

/** What the daemon still has to work in. Figures only grow until it is done. */
function Progress({ status: { history, waiting } }: { status: CostStatus }): React.JSX.Element | null {
  if (!history.done) {
    const percent = Math.floor(history.progress * 100);
    return (
      <div className="cost-progress" role="status">
        <span>Reading past charges: {percent}%. Figures are incomplete until this is done.</span>
        <progress max={100} value={percent} aria-label="Past charges read" />
      </div>
    );
  }
  if (waiting < 50) return null;
  return <p className="cost-progress" role="status">Working in {waiting.toLocaleString("en-US")} changes. Figures may still move.</p>;
}

function Headline({ read, spending, view, onView }: {
  read: CostRead<CostOverview>;
  spending: CostRead<CostSpending>;
  view: CostView;
  onView: (view: CostView) => void;
}): React.JSX.Element {
  // The two answers arrive apart. The total waits until it covers what the figures beside it cover.
  const spent = read.covers === spending.covers ? spending.data : null;
  return (
    <CostSection id="headline" title="Cost per merged pull request" read={read}>
      {(data) => <HeadlineFigures data={data} spent={spent} view={view} onView={onView} />}
    </CostSection>
  );
}

export function HeadlineFigures({ data, spent, view, onView }: {
  data: CostOverview; spent: CostSpending | null; view: CostView; onView: (view: CostView) => void;
}): React.JSX.Element {
  const { cost, perPr, medianPerPr, merged, perLine, parts, trend } = data;
  const total = spent && <div><dt>Spent in the period</dt><dd><Money cost={spent.total} /></dd></div>;
  if (merged === 0) {
    return (
      <>
        <div className="cost-empty">
          <p>No pull request merged in this period{hasFilters(view) ? " that matches the filters" : ""}.</p>
          {hasFilters(view)
            ? <Tooltip label="Show every pull request in the period"><button type="button" className="btn btn-sm" onClick={() => onView(narrow(view, { filters: {}, exact: false }))}>Clear filters</button></Tooltip>
            : view.period !== "all" && <Tooltip label="Look at every pull request ever merged"><button type="button" className="btn btn-sm" onClick={() => onView(narrow(view, { period: "all", from: undefined, to: undefined }))}>Show all time</button></Tooltip>}
        </div>
        {total && <dl className="cost-facts">{total}</dl>}
      </>
    );
  }
  return (
    <div className="cost-headline">
      <div className="cost-hero">
        <p className="cost-hero-figure"><Money cost={cost} usd={perPr} /></p>
        <p className="cost-hero-label">on average, over {merged.toLocaleString("en-US")} merged {merged === 1 ? "pull request" : "pull requests"}</p>
        <dl className="cost-facts">
          <div><dt>Median</dt><dd><Money cost={cost} usd={medianPerPr} /></dd></div>
          <div><dt>Per changed line</dt><dd><Money cost={cost} usd={perLine} format={fmtSmallUsd} /></dd></div>
          {total}
        </dl>
        <dl className="cost-part-list">
          {parts.map(({ part, cost: amount, perPr: each }) => (
            <div key={part}><dt><i className={`cost-swatch is-${part}`} aria-hidden />{COST_PART_LABELS[part]}</dt><dd><Money cost={amount} usd={each} /></dd></div>
          ))}
        </dl>
      </div>
      <CostTrend trend={trend} parts={parts.map(({ part }) => part)} />
    </div>
  );
}
