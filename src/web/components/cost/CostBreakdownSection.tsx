import {
  COST_DIMENSIONS, COST_DIMENSION_LABELS, PR_COST_PARTS, costValueLabel, isPrDimension,
  type CostBreakdown, type CostBreakdownRow, type CostDimension, type PrCostPart,
} from "@shared/cost-query.ts";
import type { CostRead } from "../../useCostDashboard.ts";
import { fmtSmallUsd, narrow, type CostView } from "../../lib/cost-view.ts";
import { compactTokens } from "../../lib/format.ts";
import { Tooltip } from "../Tooltip.tsx";
import { Choice, CostSection, CostTable, Money, ShareBar } from "./bits.tsx";

const BASES = [
  { value: "merged", label: "Merged pull requests", tip: "Everything ever spent on the pull requests merged in the period" },
  { value: "spent", label: "All spending", tip: "Everything spent in the period, whether or not it led to a merged pull request" },
] as const;

/**
 * The view that shows only this row, or null when there is none. The parts are what a pull request
 * pays for: they do not narrow all spending, and overhead and pipelines are not among them.
 */
function filterFor({ by, basis }: CostBreakdown, values: readonly string[], view: CostView): CostView | null {
  const filters = { ...view.filters };
  let parts = view.parts;
  for (const [index, dimension] of by.entries()) {
    const value = values[index]!;
    if (dimension !== "part") filters[dimension] = [value];
    else if (basis === "merged" && (PR_COST_PARTS as readonly string[]).includes(value)) parts = [value as PrCostPart];
    else return null;
  }
  return narrow(view, { filters, parts });
}

/** Cost by any one or two dimensions. */
export function CostBreakdownSection({ read, view, onView, streams }: {
  read: CostRead<CostBreakdown>;
  view: CostView;
  onView: (view: CostView) => void;
  streams: boolean;
}): React.JSX.Element {
  const [first, second] = view.by;
  const choices = COST_DIMENSIONS.filter((dimension) => dimension !== "workStream" || streams || view.by.includes(dimension));
  const set = (by: (CostDimension | undefined)[]): void => onView({ ...view, by: by.filter((each) => each !== undefined) });
  return (
    <CostSection id="breakdown" title="Breakdown" read={read} controls={(
      <div className="cost-controls">
        <label className="cost-field"><span>By</span>
          <Tooltip label="What each row stands for">
            <select className="settings-select" value={first} onChange={(event) => set([event.target.value as CostDimension, second === event.target.value ? undefined : second])}>
              {choices.map((dimension) => <option key={dimension} value={dimension}>{COST_DIMENSION_LABELS[dimension]}</option>)}
            </select>
          </Tooltip>
        </label>
        <label className="cost-field"><span>and</span>
          <Tooltip label="Split each row by a second property">
            <select className="settings-select" value={second ?? ""} onChange={(event) => set([first, (event.target.value || undefined) as CostDimension | undefined])}>
              <option value="">Nothing else</option>
              {choices.filter((dimension) => dimension !== first).map((dimension) => <option key={dimension} value={dimension}>{COST_DIMENSION_LABELS[dimension]}</option>)}
            </select>
          </Tooltip>
        </label>
        <Choice legend="Cost of" name="cost-basis" value={view.basis} options={BASES} onChange={(basis) => onView({ ...view, basis })} />
      </div>
    )}>
      {(data) => <BreakdownTable data={data} view={view} onView={onView} />}
    </CostSection>
  );
}

export function BreakdownTable({ data, view, onView }: { data: CostBreakdown; view: CostView; onView: (view: CostView) => void }): React.JSX.Element {
  const { by, basis, rows, other, total, names } = data;
  const merged = basis === "merged";
  // A property of a charge, such as its model, did not merge anything by itself.
  const ofCharges = by.some((dimension) => !isPrDimension(dimension));
  if (rows.length === 0) return <p className="cost-empty">{merged ? "No merged pull request matches." : "Nothing was spent that matches."}</p>;
  const cells = (row: Omit<CostBreakdownRow, "values">) => (
    <>
      <td className="is-num"><Money cost={row.cost} /></td>
      <td className="is-num"><ShareBar share={row.share} /></td>
      {merged && <>
        <td className="is-num"><Money cost={row.cost} usd={row.perPr} /></td>
        {ofCharges && <td className="is-num"><Money cost={row.cost} usd={row.perPrUsed} />{row.usedBy !== null && <small> on {row.usedBy.toLocaleString("en-US")}</small>}</td>}
        <td className="is-num"><Money cost={row.cost} usd={row.medianPerPr} /></td>
        <td className="is-num"><Money cost={row.cost} usd={row.perLine} format={fmtSmallUsd} /></td>
      </>}
      <td className="is-num">{compactTokens(row.tokens)}</td>
      <td className="is-num">{row.runs.toLocaleString("en-US")}</td>
    </>
  );
  return (
    <CostTable label="Cost breakdown" head={[
      by.map((dimension) => COST_DIMENSION_LABELS[dimension]).join(" and "), "Cost", "Share",
      ...(merged ? [
        { text: "Per merged PR", tip: ofCharges ? "The cost over every merged pull request in view, so the rows add up to the headline" : "The cost over the merged pull requests in the row" },
        ...(ofCharges ? [{ text: "Where used", tip: "The average over only the pull requests that spent anything in the row, and how many did" }] : []),
        { text: "Median", tip: ofCharges ? "The middle pull request of those that spent anything in the row" : "The middle pull request in the row" },
        { text: "Per line", tip: "Per changed line that counts. Documentation-only pull requests are left out" },
      ] : []),
      "Tokens", { text: "Runs", tip: "Headless runs. Interactive sessions are not counted" },
    ]}>
      {rows.map((row) => {
        const label = row.values.map((value, index) => costValueLabel(by[index]!, value, names)).join(" · ");
        const next = filterFor(data, row.values, view);
        return (
          <tr key={JSON.stringify(row.values)}>
            <th scope="row">
              {next ? (
                <Tooltip label={`Show only ${label}`}>
                  <button type="button" className="cost-row-button" onClick={() => onView(next)}>{label}</button>
                </Tooltip>
              ) : label}
            </th>
            {cells(row)}
          </tr>
        );
      })}
      {other && <tr><th scope="row">{other.count.toLocaleString("en-US")} more</th>{cells(other)}</tr>}
      <tr className="cost-total"><th scope="row">Total</th>{cells(total)}</tr>
    </CostTable>
  );
}
