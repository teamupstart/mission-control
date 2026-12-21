import { X } from "lucide-react";
import { Icon } from "../components/Icon.tsx";
import { Overlay, OVERLAY_IDS } from "../components/Overlay.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { RESIDENT_MODES } from "./ResidentModeChip.tsx";

/**
 * Confirm a save that switches a profile between a loop and on call.
 *
 * A running resident keeps the revision it launched with, so a save alone changes only the next
 * launch. With live runs, the dialog says so and offers to restart them on the new revision now:
 * that is how a looping resident stops waking, or an on-call one starts.
 */
export function ResidentModeConfirm({ name, loops, cadence, liveRuns, onSave, onSaveAndRestart, onClose }: {
  name: string;
  /** The mode being saved: true when the save turns the loop on. */
  loops: boolean;
  /** The cadence a loop would wake on, in words. */
  cadence: string;
  liveRuns: number;
  onSave: () => void;
  onSaveAndRestart: () => void;
  onClose: () => void;
}): React.JSX.Element {
  const title = loops ? `Switch ${name} to a loop?` : `Save ${name} as on call?`;
  const runs = liveRuns === 1 ? "1 run" : `${liveRuns} runs`;
  return (
    <Overlay id={OVERLAY_IDS.residentModeChange} onClose={onClose} className="modal resident-mode-confirm" role="dialog" ariaLabel={title} ariaModal>
      <header className="modal-head">
        <h2 tabIndex={-1} autoFocus>{title}</h2>
        <Tooltip label="Keep editing; nothing is saved (Escape)">
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}><Icon icon={X} size="md" /></button>
        </Tooltip>
      </header>
      <div className="modal-body">
        <p>
          {loops
            ? `${RESIDENT_MODES.loop.title}: it will wake every ${cadence} with the loop prompt and spend on its own, within its caps.`
            : `${RESIDENT_MODES.onCall.title}: after its opening turn it waits, and acts only when you message it, answer it or resolve a review.`}
        </p>
        {liveRuns > 0
          ? <p className="resident-mode-confirm-runs" role="note">
              {runs} of this profile {liveRuns === 1 ? "is" : "are"} live and keep{liveRuns === 1 ? "s" : ""} {loops ? "standing by" : "looping"} on
              the revision {liveRuns === 1 ? "it" : "they"} launched with. Restart {liveRuns === 1 ? "it" : "them"} to {loops ? "start the loop" : "stop the wakes"} now;
              each restart opens a new conversation and offers to complete the old one.
            </p>
          : <p>It applies at the next launch.</p>}
      </div>
      <footer className="modal-foot">
        <span className="actions-spacer" />
        <Tooltip label="Keep editing; nothing is saved">
          <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
        </Tooltip>
        <Tooltip label={liveRuns > 0 ? "Save the new revision; live runs keep the revision they launched with" : "Save the new revision"}>
          <button type="button" className={liveRuns > 0 ? "btn" : "btn btn-primary"} onClick={onSave}>{liveRuns > 0 ? "Save only" : "Save"}</button>
        </Tooltip>
        {liveRuns > 0 && <Tooltip label={`Save, then restart ${runs} on the new revision`}>
          <button type="button" className="btn btn-primary" onClick={onSaveAndRestart}>Save and restart {runs}</button>
        </Tooltip>}
      </footer>
    </Overlay>
  );
}
