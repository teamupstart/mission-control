import { lazy, Suspense, useState } from "react";
import type { V2CopyView, V2ResultView, V2RoundView } from "@shared/workflow-v2/details.ts";
import type { V2RoundStarter } from "@shared/workflow-v2/lists.ts";
import { v2RunIsOpen } from "@shared/workflow-v2/lists.ts";
import { Tooltip } from "../components/Tooltip.tsx";
import { relativeTime } from "../lib/format.ts";
import { PipelineStatusChip } from "../workflows/pipeline-bits.tsx";
import { FindingCard } from "./FindingsSection.tsx";
import { memberStatus } from "./ladder.ts";
import { fileUrl, type V2SectionProps } from "./section.ts";
import { StoredFile } from "./StoredFile.tsx";

const DiffView = lazy(() => import("../components/DiffView.tsx").then((module) => ({ default: module.DiffView })));

const STARTED: Record<V2RoundStarter, string> = {
  session: "The session submitted it",
  operator: "You submitted it",
  mission_control: "Mission Control submitted it",
};

/** Any round of the run: what was submitted, what the judges got, and everything they said. */
export function RoundsSection({ details }: V2SectionProps): React.JSX.Element | null {
  // Null follows the newest round, so a page left open moves on with the run.
  const [picked, setPicked] = useState<number | null>(null);
  const round = details.rounds.find((item) => item.round === picked) ?? details.rounds[0];
  if (!round) return null;
  const newest = details.rounds[0]!.round;
  return (
    <section className="wf-run-section" aria-label="Rounds">
      <div className="wf-run-section-head">
        <h4>Rounds</h4>
        <div className="wf-view-toggle wf-v2-rounds" role="group" aria-label="Round">
          {details.rounds.toReversed().map((item) => (
            <Tooltip key={item.round} label={item.round === newest ? "Show the newest round" : `Show round ${item.round}`}>
              <button
                type="button"
                className={item.round === round.round ? "active" : ""}
                aria-pressed={item.round === round.round}
                aria-label={`Round ${item.round}`}
                onClick={() => setPicked(item.round === newest ? null : item.round)}
              >
                {item.round}
              </button>
            </Tooltip>
          ))}
        </div>
      </div>
      <Round key={round.round} runId={details.summary.id} round={round} open={v2RunIsOpen(details.state) && round.round === newest} />
    </section>
  );
}

function Round({ runId, round, open }: { runId: string; round: V2RoundView; open: boolean }): React.JSX.Element {
  return (
    <>
      <p className="wf-run-why">
        Round {round.round}. {STARTED[round.startedBy]} {relativeTime(round.startedAt)}
        {round.finishedAt === null ? "." : `, and it was over ${relativeTime(round.finishedAt)}.`}
      </p>
      {round.summary && <p className="wf-v2-text">{round.summary}</p>}
      {round.request && (
        <details>
          <Tooltip label="Show or hide the request the judges compared the work with">
            <summary>What the judges were told you asked for</summary>
          </Tooltip>
          <p className="wf-v2-text">{round.request}</p>
        </details>
      )}
      <h5>The work</h5>
      {round.copies.length === 0 && <p>The work hasn't been copied yet.</p>}
      <ul className="wf-run-cards wf-v2-list">
        {round.copies.map((copy) => <Copy key={`${copy.repoSlot}:${copy.takenAt}`} runId={runId} copy={copy} />)}
      </ul>
      <h5>What was said</h5>
      {round.results.length === 0 && <p>Nobody has reviewed this round yet.</p>}
      <ul className="wf-run-cards wf-v2-list">
        {round.results.map((result) => <Result key={result.nodeId} result={result} open={open} />)}
      </ul>
    </>
  );
}

const files = (count: number): string => `${count} ${count === 1 ? "file" : "files"}`;

function Copy({ runId, copy }: { runId: string; copy: V2CopyView }): React.JSX.Element {
  const [shown, setShown] = useState(false);
  return (
    <li className="wf-run-card">
      <div className="wf-run-card-head">
        <strong>{copy.repoName}</strong>
        <span>{files(copy.filesChanged)}, +{copy.insertions} -{copy.deletions}</span>
        {copy.commit && <code>{copy.commit.slice(0, 9)}</code>}
        {copy.base && <span>against <code>{copy.base.slice(0, 9)}</code></span>}
        {copy.diffKey && (
          <Tooltip label={shown ? "Hide the changes the judges got" : "Show the changes the judges got"}>
            <button type="button" className="btn wf-v2-end" aria-expanded={shown} onClick={() => setShown(!shown)}>
              {shown ? "Hide diff" : "Show diff"}
            </button>
          </Tooltip>
        )}
      </div>
      {copy.note && <p>{copy.note}</p>}
      {copy.filesChanged > 0 && !copy.diffKey && <p>This round's diff isn't kept any more.</p>}
      {!shown && copy.files.length > 0 && (
        <details>
          <Tooltip label="Show or hide the names of the changed files">
            <summary>{files(copy.files.length)} changed</summary>
          </Tooltip>
          <ul className="wf-v2-notes">{copy.files.map((path) => <li key={path}><code>{path}</code></li>)}</ul>
        </details>
      )}
      {shown && copy.diffKey && (
        <div className="wf-v2-diff" role="region" aria-label={`Diff of ${copy.repoName}`}>
          <StoredFile url={fileUrl(runId, copy.diffKey)}>
            {(text) => <Suspense fallback={<p>Loading…</p>}><DiffView diff={text} /></Suspense>}
          </StoredFile>
        </div>
      )}
    </li>
  );
}

function Result({ result, open }: { result: V2ResultView; open: boolean }): React.JSX.Element {
  const tone = result.outcome === "failed" ? " wf-run-verdict is-fail" : result.outcome === "passed" ? " wf-run-verdict is-pass" : "";
  const said = [result.error, result.note, result.summary].filter((text): text is string => Boolean(text));
  return (
    <li className={`wf-run-card${tone}`}>
      <div className="wf-run-card-head">
        <strong>{result.name}</strong>
        <PipelineStatusChip status={memberStatus({ kind: result.kind, off: false, result }, open)} />
        <span>{[result.runner, result.model].filter(Boolean).join(" · ")}</span>
        {result.tries > 1 && <span>{result.tries} tries</span>}
      </div>
      {said.map((text) => <p key={text} className="wf-v2-text">{text}</p>)}
      {result.findings.length > 0 && (
        <ul className="wf-run-cards wf-v2-list" aria-label={`Findings of ${result.name}`}>
          {result.findings.map((finding, index) => <FindingCard key={index} finding={finding} by={result.name} />)}
        </ul>
      )}
    </li>
  );
}
