import { useState } from "react";
import type { V2RunAction } from "@shared/workflow-v2/details.ts";
import { workflowDisplayName } from "@shared/workflow-v2/label.ts";
import { workflowRunLabel, workflowRunTone } from "../components/session-bits.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { WorkflowConfirmModal } from "../workflows/WorkflowConfirmModal.tsx";
import { RoundsDialog } from "./RoundsDialog.tsx";
import type { V2SectionProps } from "./section.ts";
import { waitingSentence } from "./waiting.ts";

const BUTTONS: ReadonlyArray<{ action: V2RunAction; label: string; hint: string; className: string }> = [
  { action: "submit", label: "Submit now", hint: "Have the judges review the work as it is now, without waiting for the session", className: "btn" },
  { action: "skip-step", label: "Skip this step", hint: "Go on without this step, and note that it was skipped", className: "btn" },
  { action: "review-again", label: "Review again", hint: "Start a new review of the work as it is now", className: "btn" },
  { action: "rounds", label: "Give more rounds", hint: "Let the judges send the work back more often in this run", className: "btn" },
  { action: "download", label: "Download run", hint: "Save everything on this page as a JSON file", className: "btn btn-ghost" },
  { action: "stop", label: "Stop", hint: "End this run. The work and the results are kept", className: "btn btn-danger" },
];

/** Where the run stands, in one sentence, and the buttons that do something right now. */
export function StateSection({ details, session, busy, refused, clearRefused, act, onOpenSession }: V2SectionProps): React.JSX.Element {
  const [stopping, setStopping] = useState(false);
  const [giving, setGiving] = useState(false);
  const press = (action: V2RunAction): void => {
    if (action === "stop") setStopping(true);
    else if (action === "rounds") {
      clearRefused();
      setGiving(true);
    } else void act(action);
  };
  const { summary, waiting } = details;
  return (
    <>
      <header className="wf-run-head">
        <div className="wf-run-identity">
          <h3>{workflowDisplayName({ name: summary.workflowName, engine: "v2" })}</h3>
          <div className="wf-run-facts">
            <span className={`workflow-chip workflow-${workflowRunTone(summary)}`}>{workflowRunLabel(summary)}</span>
            <small>Version {summary.workflowVersion}, round {summary.round}</small>
            {session ? (
              <Tooltip label={`Open ${session.name ?? details.binding.sessionName}`}>
                <button type="button" className="wf-run-session" onClick={() => onOpenSession(session.id)}>
                  {session.name ?? details.binding.sessionName}
                </button>
              </Tooltip>
            ) : <small>{details.binding.sessionName}</small>}
          </div>
          <p className="wf-run-why" role="status">
            {waitingSentence(details.sentence, waiting)}
          </p>
        </div>
        <div className="wf-run-actions">
          {BUTTONS.filter(({ action }) => details.actions.includes(action)).map(({ action, label, hint, className }) => (
            <Tooltip key={action} label={hint}>
              <button
                type="button"
                className={className}
                disabled={busy !== null}
                onClick={() => press(action)}
              >
                {label}
              </button>
            </Tooltip>
          ))}
        </div>
      </header>
      {giving && details.actions.includes("rounds") && (
        <RoundsDialog limits={details.limits} busy={busy} refused={refused} act={act} onClose={() => setGiving(false)} />
      )}
      {stopping && (
        <WorkflowConfirmModal
          request={{
            title: "Stop this run?",
            body: "No judge reviews this work any more, and the run doesn't pass. The work and the results so far are kept, and you can review it again later.",
            confirmLabel: "Stop the run",
            confirmHint: "End this run now",
            closeHint: "Let the run carry on (Escape)",
            cancelHint: "Let the run carry on",
            danger: true,
            onConfirm: () => void act("stop"),
          }}
          onClose={() => setStopping(false)}
        />
      )}
    </>
  );
}
