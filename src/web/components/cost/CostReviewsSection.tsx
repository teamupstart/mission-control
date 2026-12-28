import { Fragment, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { costValueLabel, type CostNames, type CostReviewRow, type CostSpending } from "@shared/cost-query.ts";
import type { CostRead } from "../../useCostDashboard.ts";
import { fmtShare } from "../../lib/cost-view.ts";
import { Icon } from "../Icon.tsx";
import { Tooltip } from "../Tooltip.tsx";
import { CostSection, CostTable, Money } from "./bits.tsx";

const HEAD = ["Reviews", "Cost", "Per review",
  { text: "Failed", tip: "Of the reviews that finished with a pass or a fail" },
  { text: "Per failed review", tip: "What it cost to find one problem: the whole cost over the failed reviews" }];

/** What reviewing cost in the period, by workflow and then by judge. */
export function CostReviewsSection({ read }: { read: CostRead<CostSpending> }): React.JSX.Element {
  return (
    <CostSection id="reviews" title="Reviews" read={read} hint="Everything spent on reviews in the period, whether or not the pull request merged.">
      {({ reviews, names }) => <ReviewTables reviews={reviews} names={names} />}
    </CostSection>
  );
}

export function ReviewTables({ reviews: { workflows, judges }, names }: { reviews: CostSpending["reviews"]; names: CostNames }): React.JSX.Element {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  if (judges.length === 0) return <p className="cost-empty">No review ran that matches.</p>;
  const toggle = (judge: string): void => setOpen((before) => {
    const next = new Set(before);
    if (!next.delete(judge)) next.add(judge);
    return next;
  });
  return (
    <>
      {workflows.length > 0 && (
        <CostTable label="Reviews by workflow" head={["Workflow", ...HEAD]}>
          {workflows.map((row) => <tr key={row.value}><th scope="row">{costValueLabel("workflow", row.value, names)}</th><ReviewCells row={row} /></tr>)}
        </CostTable>
      )}
      <CostTable label="Reviews by judge" head={["Judge", ...HEAD]}>
        {judges.map((judge) => {
          const name = costValueLabel("judge", judge.value, names), shown = open.has(judge.value);
          const [only] = judge.models;
          return (
            <Fragment key={judge.value}>
              <tr>
                <th scope="row">
                  {judge.models.length > 1 ? (
                    <Tooltip label={shown ? "Hide its models" : `Compare the ${judge.models.length} models it ran on`}>
                      <button type="button" className="cost-row-button" aria-expanded={shown} onClick={() => toggle(judge.value)}>
                        <Icon icon={shown ? ChevronDown : ChevronRight} size="xs" />{name}
                      </button>
                    </Tooltip>
                  ) : <>{name}{only && <small> {costValueLabel("model", only.value)}</small>}</>}
                </th>
                <ReviewCells row={judge} />
              </tr>
              {shown && judge.models.map((model) => (
                <tr key={model.value} className="cost-subrow"><th scope="row">{costValueLabel("model", model.value)}</th><ReviewCells row={model} /></tr>
              ))}
            </Fragment>
          );
        })}
      </CostTable>
    </>
  );
}

function ReviewCells({ row }: { row: CostReviewRow }): React.JSX.Element {
  return (
    <>
      <td className="is-num">{row.reviews.toLocaleString("en-US")}</td>
      <td className="is-num"><Money cost={row.cost} /></td>
      <td className="is-num"><Money cost={row.cost} usd={row.perReview} /></td>
      <td className="is-num">{row.failedShare === null ? "-" : fmtShare(row.failedShare)}</td>
      <td className="is-num"><Money cost={row.cost} usd={row.perFailedReview} /></td>
    </>
  );
}
