import { EDITABLE_INTENT_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { runIntentCurrency, type SessionIntentRead, type SessionIntentRun } from "@shared/intent.ts";
import type { SessionGoal } from "@shared/types.ts";
import { loadIntentStopAsking, loadSessionIntentChanges } from "../db.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { noteKeyFor, type Registry } from "../registry.ts";
import { WorkflowStore } from "../workflows/store.ts";
import { closeStaleIntentProposal } from "./proposals.ts";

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
  workflows: Pick<WorkflowStore, "activeBindingsForNote" | "activeRunForBinding" | "runSummary" | "listRunIntentAdoptions">
    = new WorkflowStore(),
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
    runs: liveIntentRuns(noteKey, goal, workflows),
  };
}

/**
 * Each live workflow run of a conversation, with the intent version it reviews (phase 3). A run is
 * behind when the conversation's intent moved on without it; **Apply to this run** is offered then,
 * while the run is live, froze its intent and the preview is on.
 */
function liveIntentRuns(
  noteKey: string,
  goal: SessionGoal,
  workflows: Pick<WorkflowStore, "activeBindingsForNote" | "activeRunForBinding" | "runSummary" | "listRunIntentAdoptions">,
): SessionIntentRun[] {
  const flagOn = featureEnabled(EDITABLE_INTENT_FLAG_ID);
  return workflows.activeBindingsForNote(noteKey).flatMap((binding) => {
    const run = workflows.activeRunForBinding(binding.id);
    if (!run) return [];
    const summary = workflows.runSummary(run.id);
    const currency = runIntentCurrency(run, goal);
    return [{
      runId: run.id,
      workflowName: summary?.workflowName ?? "Workflow",
      status: run.status,
      repoRoot: summary?.repoRoot ?? null,
      frozen: run.intentState === "frozen" && !!run.intent,
      intentState: run.intentState ?? "never_frozen",
      ...currency,
      canApply: currency.canApply && flagOn,
      adoptions: workflows.listRunIntentAdoptions(run.id).length,
      decisions: run.intent?.decisions ?? [],
    }];
  });
}
