// How the dashboard tells a working agent's open questions from a stopped one's.
//
// Rendering only: every value here is read from `ReviewItem` and `Session` through the predicates
// `@shared/async-input.ts` already owns, so no surface grows a second opinion on who is waiting.
// The card's status line, the inbox's order, the state badge, the review chord and the Residents
// drawer all ask these functions, which is how one question reads the same everywhere it appears.

import { createContext, useContext } from "react";
import { agentKeepsWorking, isFiledGate, openQuestionCount } from "@shared/async-input.ts";
import { isReviewDismissed } from "@shared/inbox/index.ts";
import type { ReviewItem, Session } from "@shared/types.ts";
import {
  asQuestionAgent,
  NO_PAUSED_RESIDENTS,
  questionAgentStatus,
  type QuestionAgent,
  type QuestionAgentStatus,
  type QuestionWait,
} from "@shared/inbox/questions.ts";
import { relativeTime, type StateDisplay } from "./format.ts";
import { pluginAnsweredLine } from "./reviews.ts";

// The pure half - who is working past a question and who has stopped on it - lives in
// `@shared/inbox/questions.ts`, so the inbox fold can read it in the daemon too. Re-exported here so
// web imports do not churn.
export {
  asQuestionAgent,
  pausedResidentSessionIds,
  questionAgentStatus,
  questionWait,
  stoppedOnQuestions,
  type QuestionAgent,
  type QuestionAgentStatus,
  type QuestionWait,
} from "@shared/inbox/questions.ts";

/** The paused residents' session ids, provided once by App for every component below it. */
export const PausedResidentsContext = createContext<ReadonlySet<string>>(NO_PAUSED_RESIDENTS);

/**
 * The effective attention dismissals (`useAttentionDismissals().dismissed`), provided once by App
 * so session-page conversation cards and review surfaces stay in step with Inbox dismissals.
 *
 * `undefined` means no provider is mounted (static rendering tests default to known-empty).
 * `null` means the provider is live inside App and `GET /api/attention/dismissals` has not
 * succeeded yet, so pending questions hold their actionable controls rather than flashing Answer
 * on a refreshed client before stored dismissals arrive.
 */
export const AttentionDismissalsContext = createContext<ReadonlyMap<string, string> | null | undefined>(undefined);

/** `asQuestionAgent` for a component, from `PausedResidentsContext`. */
export function useQuestionAgent<T extends Pick<Session, "id">>(session: T): T & { residentPaused?: boolean };
export function useQuestionAgent<T extends Pick<Session, "id">>(session: T | null): (T & { residentPaused?: boolean }) | null;
export function useQuestionAgent<T extends Pick<Session, "id">>(session: T | null): (T & { residentPaused?: boolean }) | null {
  const paused = useContext(PausedResidentsContext);
  return session ? asQuestionAgent(session, paused) : null;
}

/** The card's status line for a message-mode review, as the operator reads it. */
export interface QuestionStatusLine {
  status: QuestionAgentStatus;
  /** "Still working", "Stopped, waiting on this answer", or for a filed plan form "Waiting on your decisions". */
  label: string;
  /** The agent's own meanwhile line, shown only while it is still working past the question. */
  meanwhile: string | null;
  /** "asked 4m ago", or "filed 4m ago" for a plan form. */
  asked: string;
}

/** The label a filed plan form's status line carries: its agent has stopped on it, whatever its state. */
export const FILED_GATE_LABEL = "Waiting on your decisions";

/**
 * The status line a question card carries, or null for a review the agent waits on inside its
 * call: those render exactly as they always have.
 *
 * A filed plan form (`isFiledGate`) is a gate whose call returned: its agent has stopped on it,
 * so it always reads as stopped and never carries a meanwhile line, even in the moments before
 * the agent's turn ends.
 */
export function questionStatusLine(
  review: Pick<ReviewItem, "kind" | "waitMode" | "meanwhile" | "createdAt">,
  session: QuestionAgent | null | undefined,
  now = Date.now(),
): QuestionStatusLine | null {
  if (review.waitMode !== "message" || !session) return null;
  if (isFiledGate(review)) {
    return { status: "stopped", label: FILED_GATE_LABEL, meanwhile: null, asked: `filed ${relativeTime(review.createdAt, now)}` };
  }
  const status = questionAgentStatus(session);
  const meanwhile = review.meanwhile?.trim() || null;
  return {
    status,
    label: status === "working" ? "Still working" : "Stopped, waiting on this answer",
    meanwhile: status === "working" ? meanwhile : null,
    asked: `asked ${relativeTime(review.createdAt, now)}`,
  };
}

/**
 * Every review in the row is a question its agent works past (`agentKeepsWorking`), so its agent
 * is not waiting on any of them. A filed plan form is a gate, so a row holding one is not.
 */
export function allMessageMode(reviews: readonly Pick<ReviewItem, "kind" | "waitMode">[]): boolean {
  return reviews.length > 0 && reviews.every(agentKeepsWorking);
}

/** "1 question open", "3 questions open". */
export function openQuestionsLabel(count: number): string {
  return `${count} question${count === 1 ? "" : "s"} open`;
}

/**
 * What the state badge draws once a session has something for the operator to answer, or null
 * when it has nothing and the badge is the plain state.
 *
 * - A review its agent waits on inside a call: today's button, in today's tone and words.
 * - Pending message-mode questions: a button that opens them. Whether its words say the agent
 *   keeps working or has stopped comes from `questionAgentStatus`, the same reading the card, the
 *   Asked entry and every action use, so the badge can never contradict the card beside it.
 *   `display` decides the colour only, together with the label when it is amber: `stateDisplay`'s
 *   amber reason ("waiting on your answer", "needs an answer") says more than a count. Any other
 *   tone - working, idle, or a transient reading such as an interrupt in flight - shows the count,
 *   "N questions open", in that tone, never amber.
 */
export function questionBadge(
  session: Pick<Session, "pendingReviews" | "openQuestions"> & QuestionAgent,
  display: StateDisplay,
): { label: string; tone: StateDisplay["tone"]; tooltip: string } | null {
  if (session.pendingReviews > 0) {
    const n = session.pendingReviews;
    return { label: display.label, tone: display.tone, tooltip: `${n} review${n === 1 ? "" : "s"} waiting on you - open the queue` };
  }
  const open = openQuestionCount(session);
  if (open === 0) return null;
  const them = open === 1 ? "it" : "them";
  const tooltip = questionAgentStatus(session) === "working"
    ? `The agent keeps working while ${open === 1 ? "this question is" : "these questions are"} open - open ${them} to answer`
    : `The agent has stopped on ${open === 1 ? "this question" : "these questions"}, waiting on your answer - open ${them}`;
  return {
    label: display.tone === "attention" ? display.label : openQuestionsLabel(open),
    tone: display.tone,
    tooltip,
  };
}

/**
 * Pending reviews to display inside `ReviewModal` for one session.
 *
 * - When `questionId` is specified, returns that targeted pending review regardless of dismissal
 *   state (an explicit deep link to one review).
 * - Otherwise (session-level queue from `StateBadge`, `AskTileFlag`, or the review chord), holds
 *   back all entries while `dismissed` is `null` (loading) and excludes Inbox-dismissed questions
 *   once `dismissed` has loaded.
 */
export function selectSessionModalReviews<T extends Pick<ReviewItem, "id" | "sessionId" | "snooze" | "kind" | "decisions">>(
  pendingReviews: readonly T[],
  sessionId: string,
  dismissed: ReadonlyMap<string, string> | null,
  questionId?: string,
): T[] {
  return pendingReviews.filter((r) =>
    r.sessionId === sessionId
    && (questionId
      ? r.id === questionId
      : dismissed !== null && !isReviewDismissed(r, dismissed)));
}

/**
 * Whether a session has something the review chord and the review modal can open: a review its
 * agent waits on, or a pending message-mode question.
 */
export function hasOpenAsks(session: Pick<Session, "pendingReviews" | "openQuestions">): boolean {
  return session.pendingReviews > 0 || openQuestionCount(session) > 0;
}

/** A session that has stopped on something only the operator can answer through a review. */
export function stoppedAsking(
  session: Pick<Session, "pendingReviews" | "openQuestions"> & QuestionAgent,
): boolean {
  return session.pendingReviews > 0 || (openQuestionCount(session) > 0 && questionAgentStatus(session) === "stopped");
}

/**
 * How a question the conversation records for itself ended, as its Asked entry or its closure
 * entry says it (`isConversationQuestionRecord`). `open` is the one state with an Answer button;
 * every other state is a record and nothing on it can be acted on.
 *
 * Renders `withdrawn` without depending on it being written yet: the agent's reason is whatever
 * it wrote into `response` when it took the question back.
 */
export type QuestionOutcome =
  | { state: "open"; text: string }
  | { state: "snoozed" | "answered" | "dismissed" | "closed" | "withdrawn"; text: string; detail: string | null };

export function questionOutcome(
  review: Pick<ReviewItem, "status" | "closedReason" | "resolvedBy" | "response" | "viaPlugin">,
  options: { dismissedFromInbox?: boolean; dismissalsUnknown?: boolean } = {},
): QuestionOutcome {
  switch (review.status) {
    case "pending":
      if (options.dismissedFromInbox) {
        return { state: "dismissed", text: "Dismissed from inbox, not answered", detail: null };
      }
      if (options.dismissalsUnknown) {
        return { state: "dismissed", text: "Checking inbox status…", detail: null };
      }
      return { state: "open", text: "Open, not answered yet" };
    case "snoozed":
      return { state: "snoozed", text: "Snoozed: it comes back to you later", detail: null };
    case "dismissed":
      return { state: "dismissed", text: `${pluginAnsweredLine(review) ?? "Dismissed"} without an answer`, detail: null };
    case "approved":
    case "rejected":
    case "answered":
      return { state: "answered", text: pluginAnsweredLine(review) ?? (review.resolvedBy === "foreman" ? "Answered by Foreman" : "Answered"), detail: null };
    case "orphaned":
      return {
        state: "closed",
        text: review.closedReason === "merged" ? "Closed unanswered: pull request merged" : "Closed unanswered",
        detail: null,
      };
    case "withdrawn":
      return { state: "withdrawn", text: "Withdrawn by the agent", detail: review.response?.trim() || null };
    case "superseded":
      return { state: "closed", text: "Closed unanswered: the agent asked a newer question", detail: null };
  }
}

/**
 * The Remind me later button's and sheet's hints on a filed plan form. Its agent has stopped on the
 * form, and a snooze approves nothing and tells it to keep holding, whatever the session is doing:
 * one set of words, not one per `QuestionWait`.
 */
export const PLAN_FORM_SNOOZE_COPY: Pick<(typeof QUESTION_ACTION_COPY)[QuestionWait], "remindLater" | "snooze"> = {
  remindLater: "Not ready to decide? This plan comes back to you later. It stays unapproved, and its agent keeps holding the work it gates",
  snooze: "Park this plan. Nothing is approved; the agent is told so and keeps holding",
};

/** The same hints on a V2 run's card, which no agent asked and which holds up only its run. */
export const RUN_CARD_SNOOZE_COPY: typeof PLAN_FORM_SNOOZE_COPY = {
  remindLater: "Not ready to decide? The run waits, and this card comes back to you later",
  snooze: "Park this card. The run waits for your answer",
};

export const QUESTION_ACTION_COPY: Record<QuestionWait, { dismissRow: string; remindLater: string; snooze: string }> = {
  call: {
    dismissRow: "Remove these questions from the inbox without answering them. The agent keeps waiting; a new question from it still shows here",
    remindLater: "Not ready to decide? The agent stops waiting and carries on, and this question comes back to you later",
    snooze: "Park this question; the agent stops waiting now",
  },
  working: {
    dismissRow: "Remove these questions from the inbox without answering them. The agent keeps working and the questions stay open; a new question from it still shows here",
    remindLater: "Not ready to decide? The agent keeps working, and this question comes back to you later",
    snooze: "Park this question; the agent keeps working",
  },
  stopped: {
    dismissRow: "Remove these questions from the inbox without answering them. The agent has stopped on them and the questions stay open; a new question from it still shows here",
    remindLater: "Not ready to decide? This question comes back to you later. The agent has stopped on it and hears nothing unless you choose a provisional option or Hold",
    snooze: "Park this question; the agent stays stopped unless you choose a provisional option or Hold",
  },
};
