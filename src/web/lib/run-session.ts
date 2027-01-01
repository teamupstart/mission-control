import type { ReviewItem, Session, Task } from "@shared/types.ts";
import type { WorkflowRunSummary } from "@shared/workflow.ts";

/** What a workflow card's session button can do: open the session, resume it, or say it has ended. */
export type RunSession =
  | { state: "live"; sessionId: string }
  | { state: "hibernated"; taskId: string }
  | { state: "ended" };

/**
 * The session the first of these keys finds, live or hibernated. A key is a session id or a note
 * key (the conversation id), and they are read in order.
 */
export function findRunSession(
  keys: readonly (string | null | undefined)[],
  sessions: readonly Session[],
  tasks: readonly Task[],
): RunSession {
  for (const key of keys) {
    if (!key) continue;
    const live = sessions.find((session) =>
      session.state !== "exited" && (session.id === key || session.agentSessionId === key));
    if (live) return { state: "live", sessionId: live.id };
    const asleep = tasks.find((task) => task.status === "hibernated"
      && (task.hibernation?.sessionId === key || task.hibernation?.noteKey === key));
    if (asleep) return { state: "hibernated", taskId: asleep.id };
  }
  return { state: "ended" };
}

/**
 * The session a Workflows V2 card's run is in now. The card names the session it was filed on,
 * and the run may have gone on in another one since, so that name counts only when no run
 * matches. A matched run whose session has ended reads as ended, never as the older session.
 */
export function cardRunSession(
  review: Pick<ReviewItem, "id" | "sessionId">,
  runs: readonly WorkflowRunSummary[],
  sessions: readonly Session[],
  tasks: readonly Task[],
): RunSession {
  const run = runs.find((candidate) => candidate.attention?.stopKey === review.id);
  return findRunSession(run ? [run.sessionId, run.noteKey] : [review.sessionId], sessions, tasks);
}
