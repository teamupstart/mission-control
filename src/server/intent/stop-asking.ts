import type { IntentStopAsking, IntentSurface, SessionIntentChange } from "@shared/intent.ts";
import {
  deleteIntentStopAsking,
  inSessionGoalTransaction,
  insertIntentStopAsking,
  insertSessionIntentChange,
  loadIntentStopAsking,
} from "../db.ts";
import { noteKeyFor, type Registry } from "../registry.ts";

/**
 * A task's stop-asking grant (docs/plans/editable-intent, plan section 5): while it stands, a
 * `replace` or a session's own proposal in a judged session applies without a card, and an
 * `unclear` instruction is kept as steering. Foreman's mismatch card still asks (plan D7).
 *
 * The one switch: the Intent tab's `PUT /api/tasks/:id/intent-stop-asking` and `mctl`'s
 * `POST /dispatch/tasks/:taskId/intent-stop-asking` both call `setIntentStopAsking`. A card's
 * checkbox grants it with the card's answer (`resolveIntentProposal`). Each grant or revoke that
 * changes something writes one change-log row in the conversation it was made from.
 */

export interface StopAskingSetter {
  actor: "human" | "mctl";
  surface: IntentSurface;
}

export type StopAskingResult =
  | { ok: true; stopAsking: IntentStopAsking; change: SessionIntentChange | null }
  | { ok: false; status: 404 | 409; error: string };

export const STOP_ASKING_ERRORS = {
  noTask: "no such task",
  noSession: "no such session",
  notTheTask: "That session does not belong to this task.",
  noConversation: "This task has no live conversation to record the change in.",
} as const;

/**
 * Turn a task's grant on or off, recorded in `sessionId`'s conversation. A switch already in the
 * asked position writes nothing and answers the current state.
 */
export function setIntentStopAsking(
  registry: Registry,
  taskId: string,
  sessionId: string | null,
  enabled: boolean,
  by: StopAskingSetter,
  now = Date.now(),
): StopAskingResult {
  const task = registry.getTask(taskId);
  if (!task) return { ok: false, status: 404, error: STOP_ASKING_ERRORS.noTask };
  // `mctl` names no session: the task's current conversation records the change.
  const id = sessionId ?? task.sessionId ?? null;
  const session = id ? registry.getSession(id) : undefined;
  if (!session) {
    return sessionId
      ? { ok: false, status: 404, error: STOP_ASKING_ERRORS.noSession }
      : { ok: false, status: 409, error: STOP_ASKING_ERRORS.noConversation };
  }
  if (registry.taskForSession(session.id, session.cwd)?.id !== taskId) {
    return { ok: false, status: 409, error: STOP_ASKING_ERRORS.notTheTask };
  }
  const goal = registry.getGoal(session.id);
  let change: SessionIntentChange | null = null;
  inSessionGoalTransaction(() => {
    const changed = enabled
      ? insertIntentStopAsking(taskId, by.actor, by.surface, null, now)
      : deleteIntentStopAsking(taskId);
    if (!changed) return;
    // Versions equal: the grant changes who is asked, never the text.
    change = insertSessionIntentChange({
      noteKey: noteKeyFor(session), sessionId: session.id, taskId,
      objectiveVersion: goal?.objectiveVersion ?? 0, previousVersion: goal?.objectiveVersion ?? 0,
      objective: goal?.objective ?? "", previousObjective: goal?.objective ?? null,
      origin: enabled ? "stop_asking_granted" : "stop_asking_revoked", source: null,
      actor: by.actor, surface: by.surface, clicked: true,
      instruction: null, reviewId: null, revertedChangeId: null, createdAt: now,
    });
  });
  // After the commit: the task's sessions republish, so an Intent tab open elsewhere rereads.
  if (change) registry.refreshIntentStopAsking(taskId);
  return { ok: true, stopAsking: loadIntentStopAsking(taskId), change };
}
