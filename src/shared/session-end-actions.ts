import { canMessage } from "./pane.ts";
import { COMPLETE_NO_TASK_REASON } from "./session-end-copy.ts";
import type { RetroReason, Session } from "./types.ts";

/**
 * Which of the two ways to end a session the dashboard offers, said once. The action bar, the
 * shortcuts, the confirmation dialogs and `mctl complete` / `mctl kill` share this decision, so a
 * command never offers what the dashboard would not.
 */
export function sessionEndActions(session: Session, preview: boolean) {
  const episode = session.managedEpisode;
  const enrolled = !!episode && !episode.refusal;
  const task = episode
    ? session.task?.id === episode.taskId ? session.task : null
    : preview && !session.task?.boundToSession ? null : session.task;
  return {
    enrolled, task,
    showComplete: enrolled || !!task || (!preview && !episode),
    showKill: !enrolled,
  };
}

export function episodeDeliveryLabel(episode: NonNullable<Session["managedEpisode"]>): string {
  if (episode.deliveryOutcome) return episode.deliveryOutcome;
  if (!episode.observedPrState) return "No observed pull request";
  return `Pull request ${episode.observedPrState}`;
}

/** Whether the session is a resident's run. */
export function isResidentSession(session: Pick<Session, "task">): boolean {
  return session.task?.kind === "resident";
}

/** What the caller knows about the profile behind a resident session, when it knows. */
export interface ResidentRetroContext {
  /** A built-in profile ships with the app; nothing a retro proposes could be written to it. */
  builtin?: boolean;
}

/**
 * The reasons the Complete dialog offers "Run a retro first" for, or null when it offers none.
 * A resident's retro is offered whether or not it was steered (its list may be empty) unless the
 * profile is built in or the session cannot take a turn. Any other session needs a reason.
 */
export function retroBackstopReasons(session: Session, resident: ResidentRetroContext = {}): RetroReason[] | null {
  const reasons = session.retro?.reasons ?? [];
  if (isResidentSession(session)) {
    if (resident.builtin) return null;
    if (session.state === "exited" || !canMessage(session)) return null;
    return reasons;
  }
  return reasons.length === 0 ? null : reasons;
}

/** What a session's end commands may do, and why one may not, as the dashboard decides it. */
export interface SessionEndEligibility {
  canComplete: boolean;
  canKill: boolean;
  /** Ends the sentence "<name> ..." when Complete is not offered. */
  completeRefusal?: string;
  /** Ends the sentence "<name> ..." when Kill is not offered. */
  killRefusal?: string;
}

export const ENDED_REASON = "has already ended";

export function sessionEndEligibility(session: Session, preview: boolean): SessionEndEligibility {
  const ended = session.state === "exited" || session.managedEpisode?.state === "ended" || session.managedEpisode?.state === "recoverable";
  if (ended) return { canComplete: false, canKill: false, completeRefusal: ENDED_REASON, killRefusal: ENDED_REASON };
  const { enrolled, task, showKill } = sessionEndActions(session, preview);
  // The dialog opens for a session with no task, but its confirm button is disabled: nothing to mark done.
  const canComplete = enrolled || task !== null;
  return {
    canComplete,
    canKill: showKill,
    ...(canComplete ? {} : { completeRefusal: `${COMPLETE_NO_TASK_REASON}. Use \`mctl kill\` to close it` }),
    ...(showKill ? {} : { killRefusal: "is a managed session, which Kill does not end. Use `mctl complete` to end it" }),
  };
}
