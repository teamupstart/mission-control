import { Fragment, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { COST_PART_LABELS, COST_PR_ORDERS, costValueLabel, type CostPrRow, type CostPrs } from "@shared/cost-query.ts";
import type { CostRead } from "../../useCostDashboard.ts";
import { fmtDay, type CostView } from "../../lib/cost-view.ts";
import { fmtUsd } from "../../lib/format.ts";
import { Icon } from "../Icon.tsx";
import { Tooltip } from "../Tooltip.tsx";
import { Choice, CostSection, CostTable, Money } from "./bits.tsx";

const STATES = [
  { value: "merged", label: "Merged", tip: "Pull requests merged in the period" },
  { value: "closed", label: "Closed", tip: "Pull requests closed in the period without merging" },
] as const;
const ORDER_LABELS: Record<(typeof COST_PR_ORDERS)[number], string> = { cost: "Most expensive", newest: "Newest", size: "Largest" };

export function CostPrsSection({ read, view, onView }: { read: CostRead<CostPrs>; view: CostView; onView: (view: CostView) => void }): React.JSX.Element {
  return (
    <CostSection id="prs" title="Pull requests" read={read} controls={(
      <div className="cost-controls">
        <label className="cost-field"><span>Order</span>
          <Tooltip label="Which pull requests come first">
            <select className="settings-select" value={view.order} onChange={(event) => onView({ ...view, order: event.target.value as CostView["order"], offset: 0 })}>
              {COST_PR_ORDERS.map((order) => <option key={order} value={order}>{ORDER_LABELS[order]}</option>)}
            </select>
          </Tooltip>
        </label>
        <Choice legend="Pull requests that" name="cost-pr-state" value={view.state} options={STATES} onChange={(state) => onView({ ...view, state, offset: 0 })} />
      </div>
    )}>
      {(data) => <PrTable data={data} state={view.state} limit={view.limit} onPage={(offset) => onView({ ...view, offset })} />}
    </CostSection>
  );
}

export function PrTable({ data: { total, offset, rows }, state, limit, onPage }: { data: CostPrs; state: CostView["state"]; limit: number; onPage: (offset: number) => void }): React.JSX.Element {
  const [open, setOpen] = useState<string | null>(null);
  if (total === 0) return <p className="cost-empty">No {state} pull request matches.</p>;
  const count = (value: number) => value.toLocaleString("en-US");
  return (
    <>
      <CostTable label="Pull requests" head={["Pull request", "Cost", "Size", { text: "Lines", tip: "Changed lines that count: code and tests" },
        { text: "Rounds", tip: "The last workflow review round it reached" }, state === "merged" ? "Merged" : "Closed"]}>
        {rows.map((row) => (
          <Fragment key={row.key}>
            <tr>
              <th scope="row">
                <Tooltip label={open === row.key ? "Hide what it was spent on" : "See what it was spent on"}>
                  <button type="button" className="cost-row-button" aria-expanded={open === row.key} onClick={() => setOpen(open === row.key ? null : row.key)}>
                    <Icon icon={open === row.key ? ChevronDown : ChevronRight} size="xs" />
                    <span className="cost-pr-title">{row.title || `${row.repository}#${row.number}`}</span>
                  </button>
                </Tooltip>
              </th>
              <td className="is-num">
                {row.outlier && <Tooltip label="Costs more than three times the median for its size" focusable><span className="cost-badge">Outlier</span></Tooltip>}
                <Money cost={row.cost} />
              </td>
              <td className="is-num">{costValueLabel("size", row.size)}</td>
              <td className="is-num">{row.lines ? count(row.lines.code) : "-"}</td>
              <td className="is-num">{row.rounds || "-"}</td>
              <td className="is-num">{fmtDay(row.day)}</td>
            </tr>
            {open === row.key && <tr className="cost-detail"><td colSpan={6}><PrDetail row={row} /></td></tr>}
          </Fragment>
        ))}
      </CostTable>
      {total > limit && (
        <nav className="cost-pages" aria-label="Pages of pull requests">
          <span>{count(offset + 1)} to {count(offset + rows.length)} of {count(total)}</span>
          <Tooltip label="Show the previous page">
            <button type="button" className="btn btn-sm" disabled={offset === 0} onClick={() => onPage(Math.max(0, offset - limit))}>Previous</button>
          </Tooltip>
          <Tooltip label="Show the next page">
            <button type="button" className="btn btn-sm" disabled={offset + rows.length >= total} onClick={() => onPage(offset + limit)}>Next</button>
          </Tooltip>
        </nav>
      )}
    </>
  );
}

function PrDetail({ row }: { row: CostPrRow }): React.JSX.Element {
  const { lines } = row;
  return (
    <div className="cost-detail-grid">
      <dl><dt>By part</dt>{row.parts.map(({ part, usd }) => <dd key={part}>{COST_PART_LABELS[part]} <b>{fmtUsd(usd)}</b></dd>)}</dl>
      <dl><dt>By model</dt>{row.models.map(({ model, usd }) => <dd key={model}>{costValueLabel("model", model)} <b>{fmtUsd(usd)}</b></dd>)}</dl>
      <dl>
        <dt>Changed lines</dt>
        {lines ? <>
          <dd>Code and tests <b>{lines.code.toLocaleString("en-US")}</b></dd>
          <dd>Documentation <b>{lines.documentation.toLocaleString("en-US")}</b></dd>
          <dd>Not counted <b>{lines.ignored.toLocaleString("en-US")}</b></dd>
        </> : <dd>GitHub has not said yet.</dd>}
      </dl>
      <Tooltip label="Open the pull request on GitHub">
        <a href={row.url} target="_blank" rel="noreferrer">{row.repository}#{row.number}</a>
      </Tooltip>
    </div>
  );
}
