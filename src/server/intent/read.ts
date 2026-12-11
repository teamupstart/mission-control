import type { SessionIntentRead } from "@shared/intent.ts";
import { loadSessionIntentChanges } from "../db.ts";
import { noteKeyFor, type Registry } from "../registry.ts";

/**
 * A session's intent as the Intent tab and `mctl` read it (contract C6): the Goal, its newest
 * History rows, the opening request and the instructions recorded as steering. Null without a
 * session or a Goal. A plain read: it writes nothing.
 */
export function readSessionIntent(registry: Registry, sessionId: string): SessionIntentRead | null {
  const session = registry.getSession(sessionId);
  const goal = session ? registry.getGoal(sessionId) : null;
  if (!session || !goal) return null;
  return {
    goal,
    history: loadSessionIntentChanges(noteKeyFor(session)),
    opening: goal.openingPrompt,
    steering: registry.getGoalSteering(sessionId, goal.resolvedPromptRevision),
  };
}
