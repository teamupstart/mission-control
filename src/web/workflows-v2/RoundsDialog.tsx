import { useState } from "react";
import { X } from "lucide-react";
import type { WorkflowV2RunDetails } from "@shared/workflow-v2/details.ts";
import { V2_SUBMIT_LIMITS } from "@shared/workflow-v2/requests.ts";
import { WORKFLOW_LIMITS } from "@shared/workflow.ts";
import { Icon } from "../components/Icon.tsx";
import { Overlay, OVERLAY_IDS } from "../components/Overlay.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import type { V2SectionProps } from "./section.ts";

/** How many more times the judges may send the work back, and why. */
export function RoundsDialog({ limits, busy, refused, act, onClose }: Pick<V2SectionProps, "busy" | "refused" | "act"> & {
  limits: WorkflowV2RunDetails["limits"];
  onClose: () => void;
}): React.JSX.Element {
  const [rounds, setRounds] = useState("2");
  const [note, setNote] = useState("");
  const count = Number(rounds);
  const valid = Number.isInteger(count) && count >= 1 && count <= WORKFLOW_LIMITS.repairRoundsMax;
  const now = limits.maxRepairRounds + limits.extraRounds;
  return (
    <Overlay
      id={OVERLAY_IDS.workflowV2Rounds}
      onClose={onClose}
      className="modal wf-v2-rounds-dialog"
      role="dialog"
      ariaLabel="Give more rounds"
      ariaModal
      closable={busy === null}
    >
      <header className="modal-head">
        <h2>Give more rounds</h2>
        <Tooltip label="Close without giving rounds (Escape)">
          <button type="button" className="icon-btn" aria-label="Close" disabled={busy !== null} onClick={onClose}>
            <Icon icon={X} size="sm" />
          </button>
        </Tooltip>
      </header>
      <p>The judges may send this run's work back {now} {now === 1 ? "time" : "times"} in all. This adds to that, for this run only.</p>
      <label className="wf-v2-field">
        More rounds
        <input
          className="field-input" type="number" min={1} max={WORKFLOW_LIMITS.repairRoundsMax}
          value={rounds} disabled={busy !== null} autoFocus onChange={(event) => setRounds(event.target.value)}
        />
      </label>
      <label className="wf-v2-field">
        Note (optional)
        <textarea
          className="field-input" rows={3} maxLength={V2_SUBMIT_LIMITS.noteChars}
          value={note} disabled={busy !== null} onChange={(event) => setNote(event.target.value)}
          placeholder="The session gets it above this round's findings, unless they went out already."
        />
      </label>
      {!valid && <p className="wf-run-error" role="alert">Give 1 to {WORKFLOW_LIMITS.repairRoundsMax} rounds.</p>}
      {refused && <p className="wf-run-error" role="alert">{refused}</p>}
      <footer className="modal-foot">
        <Tooltip label="Close without giving rounds">
          <button type="button" className="btn btn-ghost" disabled={busy !== null} onClick={onClose}>Cancel</button>
        </Tooltip>
        <Tooltip label="Add these rounds to the run now">
          <button
            type="button" className="btn btn-primary" data-dialog-default disabled={busy !== null || !valid}
            onClick={() => void act("rounds", { rounds: count, ...(note.trim() ? { note: note.trim() } : {}) }).then((done) => { if (done) onClose(); })}
          >
            {busy === "rounds" ? "Giving…" : "Give rounds"}
          </button>
        </Tooltip>
      </footer>
    </Overlay>
  );
}
