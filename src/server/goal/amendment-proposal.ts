import type { DatabaseSync } from "node:sqlite";
import type { GoalAmendmentDetails, SessionIntentGuard } from "@shared/types.ts";

export interface GoalAmendmentProposal {
  sessionId: string;
  taskId: string;
  identity: string;
  intent: SessionIntentGuard;
  noteKey: string;
  workflowBindingIds: string[];
  frozenByBindingId?: string;
  deliveryId?: string;
  senderId: string;
  senderName: string;
  instruction: string;
  objective: string;
}

export function loadAmendmentProposal(db: DatabaseSync, reviewId: string): GoalAmendmentProposal | null {
  const row = db.prepare("SELECT proposal, note_key, frozen_by_binding_id FROM goal_amendment_proposals WHERE review_id = ?").get(reviewId);
  if (!row) return null;
  return { ...JSON.parse(String(row.proposal)), noteKey: row.note_key, frozenByBindingId: row.frozen_by_binding_id ?? undefined };
}

export function amendmentDetails(p: GoalAmendmentProposal): GoalAmendmentDetails {
  return {
    senderId: p.senderId, senderName: p.senderName, targetSessionId: p.sessionId, taskId: p.taskId, instruction: p.instruction,
    currentGoal: p.intent.objective, promptRevision: p.intent.promptRevision, proposedGoal: p.objective,
    ...(p.deliveryId ? { deliveryId: p.deliveryId } : {}),
  };
}
