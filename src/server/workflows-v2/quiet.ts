import { hasBlocker, isAwaiting, agentActive } from "@shared/session.ts";
import { subagentCounts } from "@shared/subagents.ts";
import type { Session } from "@shared/types.ts";
import type { V2Wait } from "@shared/workflow-v2/lists.ts";
import type { SdkTurnFailure } from "../harness/types.ts";
import { V2_TIMES } from "./times.ts";

// Whether a session has stopped working on its own (plan section 3.2). Only then does Mission
// Control remind it, or submit its work for it. Pure: `tend.ts` collects the facts.

export type FailureKind = SdkTurnFailure["kind"];

export interface QuietFacts {
  now: number;
  /** Null when the session is gone. */
  session: Session | null;
  /** When a run stops waiting for a session that is gone. */
  goneUntil: number | null;
  /** Something is open between you and the session, snoozed or not. V2's own cards aren't. */
  question: boolean;
  /** Whether Mission Control can see how this session's turns end. */
  seen: boolean;
  /** Whether it has read the end of the newest turn. A transcript can be a moment behind. */
  ended: boolean;
  failure: { kind: FailureKind; nextAt: number | null } | null;
  /** When you last wrote to the session, or pressed Stop. */
  operatorAt: number | null;
  /** When V2 last typed something into it. */
  ownAt: number | null;
  /** A message of V2's that waits or may not have arrived. */
  own: { nextAt: number | null } | null;
  /** Whether there is something to review. Null while that isn't known yet. */
  work: boolean | null;
}

export type Quiet =
  | { quiet: true }
  | {
    quiet: false;
    for: V2Wait;
    /** When that ends by itself, or null when only an event ends it. */
    until: number | null;
    /** One sentence for the run page and the session card. */
    text: string;
    /** Everything else is settled. Find out whether there is something to review. */
    look?: true;
  };

const not = (wait: V2Wait, until: number | null, text: string): Exclude<Quiet, { quiet: true }> => ({ quiet: false, for: wait, until, text });

/** When the session last did something. Its own messages don't make it look busy again. */
const idleSinceOf = (facts: QuietFacts): number =>
  Math.max(facts.session?.lastActivity ?? facts.session?.firstSeen ?? 0, facts.ownAt ?? 0);

/** What the session is still at, or waits for. Null once its turn is over and nothing is open. */
export function holding(facts: QuietFacts): Exclude<Quiet, { quiet: true }> | null {
  const { now, session } = facts;
  if (!session) return not("no_session", facts.goneUntil, "The session is gone.");
  if (session.pause) return not("session_paused", null, "You paused the session.");
  if (!facts.seen || (!session.instrumented && !session.stateConfirmed)) return UNSEEN;
  if (facts.question) return not("session_question", null, "The session waits for your answer.");
  if (session.state !== "idle") {
    return agentActive(session) ? not("session_work", null, "The session is working.")
      : not("session_question", null, "The session waits for you.");
  }
  if (hasBlocker(session)) return not("session_blocker", null, "The session is blocked. It goes on when the blocker is cleared.");
  if (isAwaiting(session, now)) {
    return not("session_wait", session.awaiting!.expectedBy, `The session waits for something it started: ${session.awaiting!.what}.`);
  }

  const idleSince = idleSinceOf(facts);
  const stale = idleSince + V2_TIMES.stale();
  if (now < stale) {
    if (session.pendingTurns.length > 0 || (session.queue?.openCount ?? 0) > 0) {
      return not("session_work", stale, "Messages are queued for the session.");
    }
    if (subagentCounts(session.subagents).running > 0) return not("session_work", stale, "The session's sub-agents are still working.");
  }
  if (facts.failure) {
    return facts.failure.kind === "context_overflow"
      ? not("conversation_too_long", null, "The conversation is too long to go on. Compact it, or give the task a new session.")
      : not("failed_turn", facts.failure.nextAt, FAILED[facts.failure.kind]);
  }
  if (facts.own) return not("message", facts.own.nextAt, "A message from Mission Control is on its way to the session.");

  if (!facts.ended) {
    const settled = idleSince + V2_TIMES.quiet();
    return now < settled ? not("session_work", settled, "The session has just stopped.") : NO_END;
  }
  return null;
}

export function quiet(facts: QuietFacts): Quiet {
  const held = holding(facts);
  if (held) return held;
  const { now } = facts;
  const idleSince = idleSinceOf(facts);
  const yours = facts.operatorAt !== null && facts.operatorAt >= (facts.ownAt ?? 0);
  const from = Math.max(idleSince, facts.operatorAt ?? 0);
  const until = from + (yours ? V2_TIMES.quietAfterYou() : V2_TIMES.quiet());
  if (now < until) {
    return not("session_work", until, yours ? "The session has stopped. You were the last to write to it, so it is left alone a little longer." : "The session has just stopped.");
  }
  if (facts.work === null) return { quiet: false, for: "session_work", until: null, text: "Mission Control is checking whether there is anything to review.", look: true };
  if (!facts.work) return not("session_work", null, "There is nothing to review yet: no changed files, no evidence and no saved plan.");
  return { quiet: true };
}

const UNSEEN = not("session_unseen", null,
  "Mission Control can't see how this session's turns end, so it never submits for it. The session submits, or you do.");

/** Its turns can be seen. The end of this one just isn't in its transcript, or isn't yet. */
const NO_END = not("session_unseen", null,
  "Mission Control didn't find the end of this session's last turn, so it doesn't submit for it. The session submits, or you do.");

const FAILED: Record<Exclude<FailureKind, "context_overflow">, string> = {
  exhausted: "The session hit its usage limit.",
  failed: "The session's last turn failed.",
  capacity: "The session's model was overloaded, and its retries are used up.",
};
