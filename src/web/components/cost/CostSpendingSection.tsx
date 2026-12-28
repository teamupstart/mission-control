import { costValueLabel, type CostOverview, type CostSpending, type CostSpentLine, type CostStatus } from "@shared/cost-query.ts";
import type { CostRead } from "../../useCostDashboard.ts";
import { fmtShare } from "../../lib/cost-view.ts";
import { CostSection, CostTable, Money, ShareBar } from "./bits.tsx";

const LINES: Record<CostSpentLine, { label: string; detail: string }> = {
  merged: { label: "Merged pull requests", detail: "Including ones that merged later" },
  closed: { label: "Closed pull requests", detail: "Closed without merging" },
  open: { label: "Open pull requests", detail: "Still in progress" },
  planning: { label: "Planning", detail: "Planning tasks, with their own reviews" },
  unassigned: { label: "Work without a pull request", detail: "Sessions and Foreman checks that led to none" },
  unlinkedReviews: { label: "Reviews not linked to a pull request", detail: "Mostly from before reviews recorded one" },
  overhead: { label: "Overhead", detail: "Background calls that belong to no work" },
  pipelines: { label: "Pipelines", detail: "Conductor runs" },
};

/** Every dollar of the period, once. */
export function CostSpendingSection({ read }: { read: CostRead<CostSpending> }): React.JSX.Element {
  return (
    <CostSection id="spending" title="Where the money went" read={read}
      hint="Everything spent in the period, by the day of the charge. The headline counts pull requests by the day they merged, so the two do not match.">
      {(data) => <SpendingTable data={data} />}
    </CostSection>
  );
}

export function SpendingTable({ data: { total, lines } }: { data: CostSpending }): React.JSX.Element {
  const sum = total.usd ?? 0;
  return (
    <CostTable label="Where the money went" head={["Spent on", "Cost", "Share"]}>
      {lines.map(({ line, cost }) => (
        <tr key={line}>
          <th scope="row">{LINES[line].label}<small> {LINES[line].detail}</small></th>
          <td className="is-num"><Money cost={cost} /></td>
          <td className="is-num"><ShareBar share={sum > 0 ? (cost.usd ?? 0) / sum : 0} /></td>
        </tr>
      ))}
      <tr className="cost-total"><th scope="row">Total</th><td className="is-num"><Money cost={total} /></td><td className="is-num"><ShareBar share={sum > 0 ? 1 : 0} /></td></tr>
    </CostTable>
  );
}

/** What is missing from the figures above, so nobody has to guess how far to trust them. */
export function CostQualitySection({ read, overview, status }: {
  read: CostRead<CostSpending>;
  overview: CostOverview | null;
  status: CostStatus | null;
}): React.JSX.Element {
  return (
    <CostSection id="quality" title="Data quality" read={read} hint="Shares cover everything spent in the period, whatever is filtered.">
      {({ quality }) => <QualityList quality={quality} overview={overview} status={status} />}
    </CostSection>
  );
}

export function QualityList({ quality, overview, status }: {
  quality: CostSpending["quality"]; overview: CostOverview | null; status: CostStatus | null;
}): React.JSX.Element {
  const count = (value: number, one: string, many = `${one}s`) => `${value.toLocaleString("en-US")} ${value === 1 ? one : many}`;
  return (
    <dl className="cost-quality">
      <div>
        <dt>No known price</dt>
        <dd>{quality.unpriced === 0 ? "Every charge has a price."
          : `${count(quality.unpriced, "charge")}, ${fmtShare(quality.unpriced / Math.max(1, quality.charges))} of them, add nothing to any figure: ${
            quality.unpricedModels.map(({ model, charges }) => `${costValueLabel("model", model)} (${charges.toLocaleString("en-US")})`).join(", ")}.`}</dd>
      </div>
      <div>
        <dt>Matched afterwards</dt>
        <dd>{fmtShare(quality.estimatedShare)} of the cost was matched to its pull request afterwards, not recorded with it.</dd>
      </div>
      <div>
        <dt>Not linked</dt>
        <dd>{fmtShare(quality.unlinkedShare)} of the cost is work or reviews with no task or pull request.</dd>
      </div>
      {overview && <div>
        <dt>No coding cost</dt>
        <dd>{overview.withoutCoding === 0 ? "Every merged pull request in view has a coding cost."
          : `${count(overview.withoutCoding, "merged pull request")} in view ${overview.withoutCoding === 1 ? "has" : "have"} no coding cost, which lowers the average.`}</dd>
      </div>}
      {overview && overview.unknownSize > 0 && <div>
        <dt>Unknown size</dt>
        <dd>{count(overview.unknownSize, "merged pull request")} in view {overview.unknownSize === 1 ? "is" : "are"} waiting for GitHub to say what changed, and left out of cost per line.</dd>
      </div>}
      {status?.firstDay && <div>
        <dt>History</dt>
        <dd>Goes back to {new Date(status.firstDay).toLocaleDateString("en-US", { dateStyle: "long", timeZone: "UTC" })}.</dd>
      </div>}
    </dl>
  );
}
