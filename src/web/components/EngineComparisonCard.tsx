import { useEffect, useState } from "react";
import type { EngineComparison, EngineHistory } from "@shared/workflow-v2/history.ts";
import { workflowRequest } from "../workflows/workflowApi.ts";
import { ConsoleCard, ConsoleState } from "./settings-console.tsx";
import { Tooltip } from "./Tooltip.tsx";

/** A time as a person would say it. Pull requests take minutes or hours, never seconds. */
export function shortTime(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "under 1 min";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
}

const share = (part: number, whole: number): string => whole === 0 ? "-" : `${part} of ${whole} (${Math.round((part / whole) * 100)}%)`;

const READINGS: ReadonlyArray<{ label: string; hint: string; read: (history: EngineHistory) => string }> = [
  { label: "Runs finished", hint: "Runs that reached the end of their workflow, of all runs that are kept", read: (it) => share(it.finished, it.runs) },
  { label: "Needed you", hint: "V1: the run was blocked at least once. V2: it opened a card in your inbox", read: (it) => share(it.neededYou, it.runs) },
  { label: "Time to the pull request", hint: "From the first submission to the pull request. Half of the runs were faster", read: (it) => it.msToPullRequest === null ? "-" : shortTime(it.msToPullRequest) },
  { label: "Rounds per run", hint: "The average over finished runs", read: (it) => it.roundsPerRun === null ? "-" : it.roundsPerRun.toFixed(1) },
  { label: "Judges skipped or off", hint: "Judges left out of a run at least once: by a limit, because they couldn't run, or by you", read: (it) => share(it.judgesLeftOut, it.judges) },
];

export function EngineComparisonTable({ comparison }: { comparison: EngineComparison }): React.JSX.Element {
  return (
    <table className="wf-engine-table">
      <thead><tr><th scope="col">Kept runs</th><th scope="col">V1</th><th scope="col">V2</th></tr></thead>
      <tbody>
        {READINGS.map(({ label, hint, read }) => (
          <tr key={label}>
            <th scope="row"><Tooltip label={hint} focusable><span>{label}</span></Tooltip></th>
            <td>{read(comparison.v1)}</td>
            <td>{read(comparison.v2)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Read once each time the panel opens. Its numbers move by a run at a time, so they aren't polled. */
export function EngineComparisonCard(): React.JSX.Element {
  const [comparison, setComparison] = useState<EngineComparison | null | "failed">(null);
  useEffect(() => {
    let alive = true;
    workflowRequest<EngineComparison>("/api/workflows/engines")
      .then((read) => { if (alive) setComparison(read); }, () => { if (alive) setComparison("failed"); });
    return () => { alive = false; };
  }, []);
  return (
    <ConsoleCard title="V2 next to V1" anchor="workflows/engines">
      {comparison === "failed" ? <ConsoleState tone="unknown">The history couldn't be read. Open this page again to retry.</ConsoleState>
        : comparison === null ? <p className="settings-hint">Reading the history…</p>
        : (
          <>
            <EngineComparisonTable comparison={comparison} />
            <p className="settings-hint">
              {comparison.v2.runs === 0 ? "No V2 workflow has run yet. " : ""}Only runs that retention still keeps are counted.
            </p>
          </>
        )}
    </ConsoleCard>
  );
}
