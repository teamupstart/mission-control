// A session's tone: the reading the fleet's columns and the inbox's backstop sort by. Which other
// surfaces are planned to read figures built on it is stated in `figures.ts`.
//
// Browser-safe and React-free, so the daemon can tone a session exactly as the dashboard does.
// `src/web/lib/format.ts` and `src/web/lib/tone.ts` re-export these names.

import { activePaneDialog } from "../session.ts";
import { WAITING_ON_ANSWER_REASON, waitingOnOpenQuestion } from "../async-input.ts";
import type { Session, SessionState } from "../types.ts";

export type Tone = "working" | "idle" | "attention" | "exited" | "neutral";

export interface StateDisplay {
  label: string;
  tone: Tone;
}

/**
 * Map a session to a badge label + tone. Sessions without a fresh lifecycle reading
 * render as a neutral "running" rather than pretending to know whether the agent is
 * busy or idle. A reading may come from hooks or from an explicit lifecycle marker in
 * the harness transcript (Codex rollout files provide the latter).
 *
 * The label and the tone are one precedence chain, so they are derived together here rather
 * than split between a shared tone and a web label that would have to repeat every branch.
 *
 * Mirrors reportBucket's precedence (see src/shared/session.ts).
 */
export function stateDisplay(session: Session, interrupting = false): StateDisplay {
  const base = unpausedStateDisplay(session, interrupting);
  // A pause is the operator's, and the word says so; the TONE stays the reading underneath, so
  // a paused card keeps its column and its place in the counts. The paused look itself (the
  // hatched spine, the flag) is the card's, keyed on `session.pause`.
  if (!session.pause || session.state === "exited" || session.state === "stopping") return base;
  return { ...base, label: session.pause.phase === "pending" ? "pausing" : "paused" };
}

function unpausedStateDisplay(session: Session, interrupting: boolean): StateDisplay {
  if (session.state === "exited") return { label: "exited", tone: "exited" };
  if (session.state === "stopping") return { label: "stopping", tone: "working" };
  // A pending review always needs you, regardless of the agent's own state.
  if (session.pendingReviews > 0) {
    return { label: session.pendingReviews > 1 ? `${session.pendingReviews} to review` : "to review", tone: "attention" };
  }
  // Above the state-confidence split on purpose. A menu on the screen is something we can
  // SEE, not something a hook has to tell us, and it means the session has stopped dead -
  // so an uninstrumented session parked on a permission prompt belongs in "needs you"
  // rather than in "unconfirmed", where it read as merely unknown while being the most
  // definitively blocked session on the board. Mirrors `reportBucket`.
  if (activePaneDialog(session)) {
    return { label: "needs an answer", tone: "attention" };
  }
  // `reportBucket`'s idle clause, mirrored: a stopped agent with a message-mode question still
  // pending is waiting on your answer, however its state reads. A confirmed `awaiting_*` reading
  // keeps its own, more specific label below; both are the same `needs-you` bucket.
  if (waitingOnOpenQuestion(session) && !(session.stateConfirmed && (session.state === "awaiting_input" || session.state === "awaiting_review"))) {
    return { label: WAITING_ON_ANSWER_REASON, tone: "attention" };
  }
  // The one label here that is not a reading: the operator's own stop, in flight. Held
  // client-side (`lib/interrupting.ts`) and retired by the next real reading or by its own
  // timeout, which is why it can sit here without a `SessionState` member behind it.
  //
  // Below everything above it on purpose - those all outrank it, and each for its own
  // reason. A session already exiting is past being interrupted; a review or a menu on the
  // screen is a thing needing a HUMAN, which is more urgent than the progress of a request
  // that human just made. Above the state map, because that is what it is a transient
  // stand-in for. And it keeps the `working` tone: the agent has not stopped yet, and
  // colouring it otherwise would claim a result that has not arrived.
  if (interrupting) return { label: "interrupting", tone: "working" };
  if (!session.stateConfirmed) {
    return { label: "running", tone: "neutral" };
  }
  const map: Record<SessionState, StateDisplay> = {
    starting: { label: "starting", tone: "working" },
    working: { label: "working", tone: "working" },
    idle: { label: "idle", tone: "idle" },
    awaiting_input: { label: "needs input", tone: "attention" },
    awaiting_review: { label: "needs review", tone: "attention" },
    stopping: { label: "stopping", tone: "working" },
    exited: { label: "exited", tone: "exited" },
  };
  return map[session.state];
}

/**
 * Sort priority: things needing you first, then busy, then calm, then unconfirmed
 * (no fresh lifecycle reading), then gone.
 *
 * The grid spends this on a sort you can't see - the cards just come out in an
 * order. The console and the board spend it on structure you can: rail sections
 * and columns. Same ranking either way, so a session can never sit in a different
 * place depending on which layout you happen to be in.
 */
export const TONE_ORDER: Record<Tone, number> = {
  attention: 0,
  working: 1,
  idle: 2,
  neutral: 3,
  exited: 4,
};

/** Display order + heading for the layouts that group by tone. */
export const TONE_GROUPS: { tone: Tone; label: string }[] = [
  { tone: "attention", label: "needs you" },
  { tone: "working", label: "working" },
  { tone: "idle", label: "idle" },
  { tone: "neutral", label: "unconfirmed" },
  { tone: "exited", label: "gone" },
];

export interface ToneGroup {
  tone: Tone;
  label: string;
  sessions: Session[];
}

/**
 * The sessions split into their tone groups, in TONE_GROUPS order, preserving the
 * order they arrive in within each group.
 *
 * Every group is returned even when empty. That is NOT the same as every group being
 * drawn - the board hides every empty column (see `boardColumnModes`) - but the
 * decision of what to do with an empty group belongs to the view, and one consumer
 * needs them all regardless: App derives the board's arrow-key columns from this, and
 * `moveSelection` relies on the indices lining up with the tone order whether or not
 * a column happens to be on screen.
 *
 */
export function groupByTone(
  sessions: readonly Session[],
  toneFor: (session: Session) => Tone = (session) => stateDisplay(session).tone,
): ToneGroup[] {
  const groups: ToneGroup[] = TONE_GROUPS.map((g) => ({ ...g, sessions: [] }));
  const byTone = new Map(groups.map((g) => [g.tone, g]));
  for (const s of sessions) {
    byTone.get(toneFor(s))?.sessions.push(s);
  }
  return groups;
}
