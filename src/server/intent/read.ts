import type { SessionIntentRead } from "@shared/intent.ts";
import { loadIntentStopAsking, loadSessionIntentChanges } from "../db.ts";
import { noteKeyFor, type Registry } from "../registry.ts";
import {
  workflowLiveIntentRuns,
  type WorkflowEngineRouter,
} from "../workflow-engines/index.ts";
import { closeStaleIntentProposal } from "./proposals.ts";

export type IntentRunsWorkflowReader = Pick<WorkflowEngineRouter, "liveIntentRuns">;

/**
 * A session's intent as the Intent tab and `mctl` read it (contract C6): the Goal, its newest
 * History rows, the opening request, the instructions recorded as steering, the open intent card,
 * the task's stop-asking grant and each live workflow run with the intent version it reviews. Null
 * without a session or a Goal. Reading closes a card gone stale (phase 2), which is the one write
 * it makes.
 */
export function readSessionIntent(
  registry: Registry,
  sessionId: string,
  workflows?: IntentRunsWorkflowReader | null,
): SessionIntentRead | null {
  const session = registry.getSession(sessionId);
  const goal = session ? registry.getGoal(sessionId) : null;
  if (!session || !goal) return null;
  const noteKey = noteKeyFor(session);
  closeStaleIntentProposal(registry, noteKey);
  const open = registry.openIntentProposal(noteKey);
  return {
    goal,
    history: loadSessionIntentChanges(noteKey),
    opening: goal.openingPrompt,
    steering: registry.getGoalSteering(sessionId, goal.resolvedPromptRevision),
    proposal: open
      ? { reviewId: open.reviewId, source: open.source, objectiveVersion: open.objectiveVersion, proposed: open.proposed, createdAt: open.createdAt }
      : null,
    stopAsking: loadIntentStopAsking(registry.taskForSession(session.id, session.cwd)?.id ?? null),
    runs: workflows ? workflows.liveIntentRuns(sessionId, noteKey, goal) : workflowLiveIntentRuns(noteKey, goal),
  };
}
