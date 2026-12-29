import type { PrSizeBand } from "@shared/cost-parts.ts";
import {
  COST_PART_LABELS, INSIGHT_DAYS, costValueLabel,
  type CostAmount, type CostFinding, type CostInsightParts, type CostInsights, type CostNames,
} from "@shared/cost-query.ts";
import type { CostRead } from "../../useCostDashboard.ts";
import { costRequests, fmtRange, fmtShare, focusOn, type CostView } from "../../lib/cost-view.ts";
import { fmtUsd } from "../../lib/format.ts";
import { Tooltip } from "../Tooltip.tsx";
import { CostSection, Money } from "./bits.tsx";

/** What stands out, with the numbers behind it. Selecting a card shows the figures it is about. */
export function CostInsightsSection({ read, view, onView }: { read: CostRead<CostInsights>; view: CostView; onView: (view: CostView) => void }): React.JSX.Element {
  // While newer cards load, the last ones stay in sight, but what they found is not about this view.
  const stale = read.covers !== costRequests(view).insights;
  return (
    <CostSection id="insights" title="Insights" read={read}
      hint={`Patterns in what was spent, and not proof of a cause. They look at ${INSIGHT_DAYS} days or more, even when the page shows fewer.`}>
      {(data) => <InsightCards data={data} stale={stale} onPick={(finding) => onView(focusOn(view, finding.focus))} />}
    </CostSection>
  );
}

export function InsightCards({ data: { findings, range, names }, stale = false, onPick }: { data: CostInsights; stale?: boolean; onPick: (finding: CostFinding) => void }): React.JSX.Element {
  if (findings.length === 0) return <p className="cost-empty">Nothing stands out: there is not enough data yet, or no difference is large enough to point out.</p>;
  return (
    <ul className="cost-insights">
      {findings.map((finding) => {
        const { title, figures, notes, tip } = words(finding, names);
        return (
          <li key={finding.rule} className="cost-insight">
            <h4>
              <Tooltip label={stale ? "Found for the filters before" : tip}>
                <button type="button" aria-disabled={stale || undefined} onClick={stale ? undefined : () => onPick(finding)}>{title}</button>
              </Tooltip>
            </h4>
            <dl>
              {figures.map(({ key, label, detail, value }) => (
                <div key={key ?? label}><dt>{label}{detail && <small>{detail}</small>}</dt><dd>{value}</dd></div>
              ))}
            </dl>
            <p>{[...notes, `${finding.rule === "judges" ? "Reviewed" : "Merged"} ${fmtRange(range)}.`].join(" ")}</p>
          </li>
        );
      })}
    </ul>
  );
}

interface Words {
  title: string;
  figures: { key?: string; label: string; detail?: string; value: React.ReactNode }[];
  notes: string[];
  tip: string;
}

const count = (value: number, one: string) => `${value.toLocaleString("en-US")} ${one}${value === 1 ? "" : "s"}`;

function ofSize(size: PrSizeBand): string {
  return size === "documentation" ? "documentation-only pull requests" : `${costValueLabel("size", size).toLowerCase()}-size pull requests`;
}

function partNotes({ counted, leftOut }: CostInsightParts): string[] {
  const list = (parts: CostInsightParts["counted"]) => parts.map((part) => COST_PART_LABELS[part]).join(" and ");
  if (leftOut.length === 0) return [];
  return [`${list(counted)} only: some of the ${list(leftOut)} cost is shared evenly across pull requests.`];
}

const estimated = (cost: CostAmount) => cost.estimated > 0;

function words(finding: CostFinding, names: CostNames): Words {
  switch (finding.rule) {
    case "effort": {
      const { model, size, parts, lower, higher, effortEstimated } = finding;
      const more = higher.median.usd! / lower.median.usd! - 1;
      return {
        title: `${costValueLabel("model", model)} costs ${fmtShare(more)} more at ${higher.effort} effort than at ${lower.effort}, on ${ofSize(size)}`,
        figures: [lower, higher].map(({ effort, prs, median }) => ({
          label: `${effort.charAt(0).toUpperCase()}${effort.slice(1)} effort`, detail: `median of ${count(prs, "PR")}`, value: <Money cost={median} />,
        })),
        notes: [...partNotes(parts), ...(effortEstimated ? ["Some effort levels were worked out afterwards."] : [])],
        tip: "Show this model and size, by effort",
      };
    }
    case "models": {
      const { size, parts, models } = finding;
      return {
        title: `${costValueLabel("model", models[0]!.model)} costs least on ${ofSize(size)}`,
        figures: models.map(({ model, prs, median }) => ({
          key: model, label: costValueLabel("model", model), detail: `median of ${count(prs, "PR")}`, value: <Money cost={median} />,
        })),
        notes: ["By the model that did most of the coding.", ...partNotes(parts)],
        tip: "Show this size, by model",
      };
    }
    case "judges": {
      const { kind, judge, cheapest } = finding, name = costValueLabel("judge", judge.value, names);
      const finished = judge.passed + judge.failed;
      const each = (row: typeof judge) => ({
        key: row.value, label: `${costValueLabel("judge", row.value, names)}, per failed review`,
        detail: `${row.failed.toLocaleString("en-US")} of ${count(row.passed + row.failed, "review")} failed`, value: <Money cost={row.cost} usd={row.perFailedReview} />,
      });
      if (kind === "costly") {
        return {
          title: `${name} costs most for each review it fails`, figures: [each(judge), each(cheapest!)],
          notes: ["Its whole cost over the reviews it failed."], tip: "Show this judge, by model",
        };
      }
      return {
        title: judge.failed === 0 ? `${name} failed none of its ${count(finished, "review")}` : `${name} failed ${fmtShare(judge.failedShare!)} of its reviews`,
        figures: [
          { label: "Cost", detail: count(judge.reviews, "review"), value: <Money cost={judge.cost} /> },
          { label: "Per failed review", detail: `${judge.failed.toLocaleString("en-US")} of ${finished.toLocaleString("en-US")} failed`, value: judge.failed === 0 ? "-" : <Money cost={judge.cost} usd={judge.perFailedReview} /> },
        ],
        notes: ["A low failure rate can also mean the work was good."], tip: "Show this judge, by model",
      };
    }
    case "rounds": {
      const { prs, merged, first, later } = finding;
      return {
        title: `Later review rounds add ${estimated(later) ? "about " : ""}${fmtUsd(later.usd)} to a pull request that needs them`,
        figures: [
          { label: "First round", detail: "average", value: <Money cost={first} /> },
          { label: "Second and later", detail: "average", value: <Money cost={later} /> },
          { label: "Needed more than one", detail: `of ${count(merged, "merged PR")}`, value: prs.toLocaleString("en-US") },
        ],
        notes: ["Reviews only: the coding between rounds is not recorded by round."],
        tip: "Show the workflows that ran again, by judge",
      };
    }
    case "outliers": {
      const { prs, merged, top } = finding;
      return {
        title: `${count(prs, "pull request")} cost more than three times the median for ${prs === 1 ? "its" : "their"} size`,
        figures: top.map(({ key, number, title, size, cost, medianUsd }) => ({
          key, label: title || `#${number}`, detail: `${costValueLabel("size", size)}, median ${fmtUsd(medianUsd)}`, value: <Money cost={cost} />,
        })),
        notes: [`${prs > top.length ? `The ${top.length} largest, out` : "Out"} of ${count(merged, "pull request")} of ${new Set(top.map(({ size }) => size)).size === 1 && prs <= top.length ? "that size" : "those sizes"}.`],
        tip: "Show these sizes, most expensive first",
      };
    }
  }
}
