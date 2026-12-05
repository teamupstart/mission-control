// How a working agent's open questions are told from a stopped one's.
//
// The pure half of `src/web/lib/async-questions.ts`, moved here so the inbox fold and its figures
// can read one answer in the dashboard and the daemon alike. Browser-safe and React-free: the React
// context and hooks stay in the web module, which re-exports these names.

import { agentKeepsWorking, confirmedWorking } from "../async-input.ts";
import type { ResidentRunSummary } from "../residents.ts";
import type { ReviewItem, Session } from "../types.ts";

/**
 * What these functions read about the agent behind a question: the session's own reading, plus
 * whether it is a resident the operator paused. The session alone cannot say the second. A
 * resident's Pause lives on its resident run (`loopState: "paused"`), which the dashboard joins in
 * (`pausedResidentSessionIds`), so a caller that knows marks the session with `residentPaused`.
 */
export type QuestionAgent = Pick<Session, "state" | "stateConfirmed" | "task"> & { residentPaused?: boolean };

/**
 * Whether the agent behind a message-mode question is still working past it or has stopped on it.
 *
 * For any session that is not a resident this is exactly the bucket's idle clause
 * (`waitingOnOpenQuestion`): a session that is not confirmed working has stopped, unconfirmed
 * included, as the bucket paints it amber. A resident reads as working because it wakes on its own
 * cadence, except when its operator paused it: a paused resident does not wake, so unless it is
 * still finishing a turn, nothing will act on its question and it reads as stopped.
 *
 * The paused case is decided here and not in the shared clause on purpose. The daemon refuses a
 * resident's Resume while its bucket is `needs-you` (`ResidentLoop.resume`), so teaching the
 * bucket that a paused resident's open question needs you would refuse the very Resume that lets
 * it act on the question, and break the rule that filed questions never hold a resident.
 *
 * Stated for any session rather than only one whose `openQuestions` is already raised, so a card
 * drawn in the one frame between a `review_upsert` and the `session_upsert` that counts it still
 * reads correctly.
 */
export type QuestionAgentStatus = "working" | "stopped";

export function questionAgentStatus(agent: QuestionAgent): QuestionAgentStatus {
  if (confirmedWorking(agent)) return "working";
  return agent.task?.kind === "resident" && agent.residentPaused !== true ? "working" : "stopped";
}

/** No paused residents: the shared empty answer, so "none" is one stable reference. */
export const NO_PAUSED_RESIDENTS: ReadonlySet<string> = new Set();

/**
 * The sessions of residents whose loop the operator paused, joined from the resident runs by task.
 * Every surface that reads `questionAgentStatus` is handed this one set: components through
 * `PausedResidentsContext`, the attention fold and the review chord as an argument.
 */
export function pausedResidentSessionIds(
  runs: readonly Pick<ResidentRunSummary, "taskId" | "loopState">[] | undefined,
  sessions: readonly Pick<Session, "id" | "task">[],
): ReadonlySet<string> {
  const pausedTasks = new Set((runs ?? []).filter((run) => run.loopState === "paused").map((run) => run.taskId));
  if (pausedTasks.size === 0) return NO_PAUSED_RESIDENTS;
  return new Set(sessions.filter((s) => s.task && pausedTasks.has(s.task.id)).map((s) => s.id));
}

/** The session, marked as a paused resident when it is one. */
export function asQuestionAgent<T extends Pick<Session, "id">>(
  session: T,
  paused: ReadonlySet<string>,
): T & { residentPaused?: boolean } {
  return paused.has(session.id) ? { ...session, residentPaused: true } : session;
}

/**
 * Whether the agent behind a row of the inbox's "Questions from agents" has stopped on it: any
 * review it waits on inside a call (a gate, or a question from a child that cannot take a
 * receipt) or a filed plan form always has, and a row of message-mode questions has when its
 * agent is no longer working. The inbox lists these rows first.
 */
export function stoppedOnQuestions(
  session: QuestionAgent,
  reviews: readonly Pick<ReviewItem, "kind" | "waitMode">[],
): boolean {
  return reviews.some((review) => !agentKeepsWorking(review)) || questionAgentStatus(session) === "stopped";
}

/**
 * The words on a question's actions, chosen from how its agent waits right now, so no action
 * contradicts the card's status line. `call`: the agent waits inside its tool call (today's
 * words). `working` and `stopped`: a message-mode question, read through `questionAgentStatus`.
 * A stopped agent hears nothing from a snooze unless it is given a provisional option or told to
 * hold, both of which reach it as a message.
 */
export type QuestionWait = "call" | QuestionAgentStatus;

export function questionWait(
  review: Pick<ReviewItem, "kind" | "waitMode">,
  session: QuestionAgent | null | undefined,
): QuestionWait {
  // A filed plan form reads as `call`: its agent keeps waiting on it, as that copy says.
  if (!agentKeepsWorking(review)) return "call";
  // Every caller passes the asking session; without one, the words fall back to what the agent
  // was told when it filed the question: keep working.
  return session ? questionAgentStatus(session) : "working";
}
