import { residentLoops } from "@shared/residents.ts";
import { Tooltip } from "../components/Tooltip.tsx";

/** The two modes a resident profile offers, in the operator's words. */
export const RESIDENT_MODES = {
  loop: {
    chip: "loop",
    title: "Keeps working on a loop",
    detail: "Wakes on its cadence with the loop prompt and paces itself.",
  },
  onCall: {
    chip: "on call",
    title: "Wakes only when I talk to it",
    detail: "Runs its opening turn, then waits. Acts on your messages, answers and reviews, and costs nothing while it stands by.",
  },
} as const;

/** Which mode a loop section is in. */
export function residentMode(loop: { enabled?: boolean } | null | undefined): (typeof RESIDENT_MODES)[keyof typeof RESIDENT_MODES] {
  return residentLoops(loop) ? RESIDENT_MODES.loop : RESIDENT_MODES.onCall;
}

/**
 * The mode chip every resident surface wears beside the name: the profile rail, Dispatch, the
 * drawer and dock cards and the Console band. The Profiles list omits it so Launch stays on the row. A run's chip reads its
 * pinned revision, so it says what the run does, whatever the profile says now.
 */
export function ResidentModeChip({ loop }: { loop: { enabled?: boolean } | null | undefined }): React.JSX.Element {
  const loops = residentLoops(loop);
  const mode = residentMode(loop);
  return <Tooltip label={mode.title}>
    <span className={`resident-mode-chip ${loops ? "is-loop" : "is-on-call"}`} aria-label={`Mode: ${mode.title}`}>
      {mode.chip}
    </span>
  </Tooltip>;
}
