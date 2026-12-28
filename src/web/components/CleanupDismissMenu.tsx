import { ChevronDown } from "lucide-react";
import { CLEANUP_SNOOZE_DELAYS, type CleanupSnoozeDelayId } from "@shared/worktree-automatic-cleanup.ts";
import { returnTime } from "../lib/review-snooze.ts";
import { Icon } from "./Icon.tsx";
import { SessionToolbarMenu } from "./SessionToolbarMenu.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * Dismiss for worktree cleanup, asked with how long: a period, during which nothing brings it back,
 * or until something changes. The card, a selection and a single case all use it.
 */
export function CleanupDismissMenu({ label, text, title, change, className, disabled, onTimed, onUntilChange }: {
  /** The trigger's accessible name and tooltip. */
  label: string;
  text: string;
  /** The menu's own heading, which names what is hidden. */
  title: string;
  /** What ends the open-ended choice. */
  change: string;
  className: string;
  disabled?: boolean;
  onTimed: (delay: CleanupSnoozeDelayId) => void;
  onUntilChange: () => void;
}): React.JSX.Element {
  return (
    <SessionToolbarMenu bare label={label} title={title} disabled={disabled} menuClassName="wt-dismiss-menu"
      className={`${className} wt-dismiss-btn`} icon={<>{text}<Icon icon={ChevronDown} size="sm" /></>}>
      {(close) => {
        const now = Date.now();
        const row = (name: string, note: string, tooltip: string, run: () => void) => (
          <Tooltip key={name} label={tooltip}>
            <button type="button" role="menuitem" aria-label={name} className="session-toolbar-option wtv-menu-item"
              onClick={() => { close(); run(); }}>
              <span>{name}<small>{note}</small></span>
            </button>
          </Tooltip>
        );
        return <>
          {CLEANUP_SNOOZE_DELAYS.map((delay) => row(delay.label, `Until ${returnTime(now + delay.ms, now)}`,
            `Stay hidden for ${delay.label}, whatever changes. No files are touched`, () => onTimed(delay.id)))}
          {row("Until something changes", change, "Come back on the next change. No files are touched", onUntilChange)}
          <p className="session-toolbar-note session-toolbar-foot">Bring it back early in Settings &gt; Worktrees.</p>
        </>;
      }}
    </SessionToolbarMenu>
  );
}
