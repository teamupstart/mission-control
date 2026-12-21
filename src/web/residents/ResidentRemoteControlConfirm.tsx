import { X } from "lucide-react";
import type { PermissionMode } from "@shared/types.ts";
import { Icon } from "../components/Icon.tsx";
import { Overlay, OVERLAY_IDS } from "../components/Overlay.tsx";
import { remoteControlModeAllows } from "../components/RemoteControl.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { permissionModeDisplay } from "../lib/format.ts";

/**
 * Confirm a save that turns "Remote Control on while running" on (`remote-control` preview; D18,
 * picked mock-up view 4), in the style of `ResidentModeConfirm`.
 *
 * Every run of the saved revision turns Remote Control on as it starts, with no further question,
 * so this is the one confirmation those runs get. A running resident keeps the revision it
 * launched with: with live runs, the dialog says so and offers to restart them on the new revision.
 * When the same save also switches the profile's mode, `next` is `"mode"` and the save itself is
 * left to the mode dialog that follows.
 */
export function ResidentRemoteControlConfirm({ name, mode, liveRuns, next, onSave, onSaveAndRestart, onClose }: {
  name: string;
  /** The permission mode the profile's runs start in, or null when the harness's own default applies. */
  mode: PermissionMode | null;
  liveRuns: number;
  /** `"mode"`: the same save switches between a loop and on call, which asks next. */
  next: "save" | "mode";
  onSave: () => void;
  onSaveAndRestart: () => void;
  onClose: () => void;
}): React.JSX.Element {
  const title = `Save ${name} with Remote Control on?`;
  const runs = liveRuns === 1 ? "1 run" : `${liveRuns} runs`;
  const display = permissionModeDisplay(mode);
  const allows = remoteControlModeAllows(mode);
  return (
    <Overlay
      id={OVERLAY_IDS.residentRemoteControlSave}
      onClose={onClose}
      className="modal resident-mode-confirm resident-remote-control-confirm"
      role="dialog"
      ariaLabel={title}
      ariaModal
    >
      <header className="modal-head">
        <h2 tabIndex={-1} autoFocus>{title}</h2>
        <Tooltip label="Keep editing; nothing is saved (Escape)">
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}><Icon icon={X} size="md" /></button>
        </Tooltip>
      </header>
      <div className="modal-body">
        <p>
          Every run of this profile will turn on Remote Control when it starts. Anyone signed in to
          your claude.ai account can open and steer each run of this resident.
        </p>
        <p>
          {display
            ? <>Its runs use <span className={`mode mode-${display.tone}`}>{display.label}</span>. {allows ? `A phone user can do this in it: ${allows}` : "What a phone user can do depends on that mode."}</>
            : "Its runs start in the harness's own default permission mode, and what a phone user can do depends on it."}
        </p>
        {liveRuns > 0
          ? <p className="resident-mode-confirm-runs" role="note">
              {runs} of this profile {liveRuns === 1 ? "is" : "are"} live and keep{liveRuns === 1 ? "s" : ""} the revision {liveRuns === 1 ? "it" : "they"} launched
              with. Turn Remote Control on for {liveRuns === 1 ? "it" : "them"} from {liveRuns === 1 ? "its session" : "each session"}, or restart {liveRuns === 1 ? "it" : "them"} on the new revision now.
            </p>
          : <p>It applies at the next launch.</p>}
      </div>
      <footer className="modal-foot">
        <span className="actions-spacer" />
        <Tooltip label="Keep editing; nothing is saved">
          <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
        </Tooltip>
        {next === "mode"
          ? <Tooltip label="This save also changes the mode: confirm that next">
              <button type="button" className="btn btn-primary" onClick={onSave}>Continue</button>
            </Tooltip>
          : <>
              <Tooltip label={liveRuns > 0 ? "Save the new revision; live runs keep the revision they launched with" : "Save the new revision"}>
                <button type="button" className={liveRuns > 0 ? "btn" : "btn btn-primary"} onClick={onSave}>{liveRuns > 0 ? "Save only" : "Save"}</button>
              </Tooltip>
              {liveRuns > 0 && <Tooltip label={`Save, then restart ${runs} on the new revision`}>
                <button type="button" className="btn btn-primary" onClick={onSaveAndRestart}>Save and restart {runs}</button>
              </Tooltip>}
            </>}
      </footer>
    </Overlay>
  );
}
