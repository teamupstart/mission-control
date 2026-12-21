import { GOAL_AMENDMENT_DECISION, isGoalAmendmentReview, resolvedSessionIntent, sessionIntentMatches } from "@shared/goal.ts";
import { RELAYED_GOAL_FLAG } from "@shared/feature-flag-registry.ts";
import { sameIntentWording } from "@shared/intent.ts";
import { isImplementationTaskKind } from "@shared/task.ts";
import { WorkflowStore } from "../workflows/store.ts";
import { INTENT_MAX, type ResolveReview } from "@shared/protocol.ts";
import type { ReviewActor, ReviewItem, Session } from "@shared/types.ts";
import type { Registry } from "../registry.ts";
import type { RemoteAnswer, ReviewManager } from "../reviews.ts";
import { loadAmendmentProposal, type GoalAmendmentProposal } from "./amendment-proposal.ts";
import { openDb } from "../db.ts";
import { featureEnabled } from "../feature-flags/index.ts";

interface AmendmentDelivery {
  proposal: GoalAmendmentProposal;
  token: string;
}

function currentImplementationTask(registry: Registry, target: Session | undefined) {
  if (!target) return null;
  const task = registry.taskForSession(target.id, target.cwd);
  return task?.sessionId === target.id && task.status === "running" && isImplementationTaskKind(task.kind) ? task : null;
}

export function proposeGoalAmendment(registry: Registry, target: Session, senderId: string, instruction: string,
  edit: { replaces: string; replacement: string }): AmendmentDelivery | string {
  if (!featureEnabled(RELAYED_GOAL_FLAG)) return "Relayed Goal amendments are disabled.";
  const task = currentImplementationTask(registry, target);
  const identity = registry.operatorReplyIdentity(target.id);
  const goal = registry.getGoal(target.id);
  const intent = resolvedSessionIntent(goal);
  if (!identity || !task)
    return "The target must own a running implementation task.";
  if (!goal || !intent) return "The target needs a resolved Goal before proposing an amendment.";
  const workflows = new WorkflowStore();
  if (workflows.goalAmendmentBlockedByWorkflow(goal.noteKey)) return "The bound workflow has already started.";
  const workflowBindingIds = workflows.activeBindingsForNote(goal.noteKey).map(binding => binding.id);
  if (intent.objective.indexOf(edit.replaces) < 0 || intent.objective.indexOf(edit.replaces) !== intent.objective.lastIndexOf(edit.replaces))
    return "The passage to amend must match exactly once in the current Goal.";
  const objective = intent.objective.replace(edit.replaces, () => edit.replacement);
  if (!objective.trim() || sameIntentWording(objective, intent.objective) || objective.length > INTENT_MAX) return "The revised Goal is empty, unchanged or too long.";
  const row = openDb().prepare(`
    UPDATE session_goals SET amendment_delivery_token = COALESCE(amendment_delivery_token, lower(hex(randomblob(16))))
    WHERE note_key = ? RETURNING amendment_delivery_token
  `).get(goal.noteKey);
  if (typeof row?.amendment_delivery_token !== "string") return "The target Goal is no longer available.";
  return {
    token: row.amendment_delivery_token,
    proposal: { sessionId: target.id, taskId: task.id, noteKey: goal.noteKey, workflowBindingIds, identity, intent, objective, senderId,
      senderName: registry.getSession(senderId)?.name ?? senderId, instruction },
  };
}

export function amendmentDeliveryCurrent(registry: Registry, { proposal, token }: AmendmentDelivery): boolean {
  return !!openDb().prepare("SELECT 1 FROM session_goals WHERE note_key = ? AND amendment_delivery_token = ?").get(proposal.noteKey, token)
    && amendmentCurrent(registry, proposal);
}

function amendmentCurrent(registry: Registry, p: GoalAmendmentProposal, episode: "live" | "recorded" = "live"): boolean {
  // Earlier preview records did not capture binding identity. They need a fresh proposal.
  if (!featureEnabled(RELAYED_GOAL_FLAG) || p.frozenByBindingId || !Array.isArray(p.workflowBindingIds)) return false;
  const task = currentImplementationTask(registry, registry.getSession(p.sessionId));
  const goal = registry.getGoal(p.sessionId);
  const workflows = new WorkflowStore();
  return task?.id === p.taskId && goal?.noteKey === p.noteKey
    && registry.operatorReplyIdentity(p.sessionId, episode) === p.identity && sessionIntentMatches(goal, p.intent)
    && !workflows.goalAmendmentBlockedByWorkflow(p.noteKey, p.workflowBindingIds);
}

export function fileAmendment(reviews: ReviewManager, p: GoalAmendmentProposal, deliveryId: string) {
  const body = [
    `From ${p.senderName} (${p.senderId}) to session ${p.sessionId}, task ${p.taskId}.`,
    `Delivered instruction\n${p.instruction}`,
    `Current Goal (revision ${p.intent.promptRevision})\n${p.intent.objective}`,
    `Proposed Goal\n${p.objective}`,
    `Delivery ${deliveryId}`,
  ].join("\n\n");
  let insertedReviewId: string | undefined;
  try {
    return reviews.create(p.sessionId, "input", "Amend this session's Goal?", body, [{
      id: GOAL_AMENDMENT_DECISION, question: "Use the proposed Goal for completion and workflow review?",
      options: [{ id: "confirm", label: "Confirm amendment" }, { id: "decline", label: "Keep current Goal" }],
    }], { persistWith(review) {
      const { noteKey, ...fields } = p;
      openDb().prepare("INSERT INTO goal_amendment_proposals (review_id, note_key, proposal) VALUES (?, ?, ?)")
        .run(review.id, noteKey, JSON.stringify({ ...fields, deliveryId }));
      insertedReviewId = review.id;
    } }).id;
  } catch (error) {
    // create rolls back before propagating a write failure. Only a committed row earns a receipt.
    if (!insertedReviewId || !loadAmendmentProposal(openDb(), insertedReviewId)) throw error;
    console.warn(`[goal] publication failed for filed amendment ${insertedReviewId}`, error);
    return insertedReviewId;
  }
}

/**
 * Project the hold from the recorded work episode. Reading a review must never start or rotate an
 * episode. An amendment whose wording is the Goal's already (filed before `proposeGoalAmendment`
 * refused one) holds nothing, so it drops out of the inbox and the counts like a stale one.
 */
export function isInactiveGoalAmendment(registry: Registry, review: ReviewItem): boolean {
  if (!isGoalAmendmentReview(review)) return false;
  const proposal = loadAmendmentProposal(openDb(), review.id);
  return proposal !== null && (review.sessionId !== proposal.sessionId || !amendmentCurrent(registry, proposal, "recorded")
    || sameIntentWording(proposal.objective, proposal.intent.objective));
}

/** A private click authorizes just the daemon-filed review it names. */
export function resolveGoalAmendment(registry: Registry, reviews: ReviewManager, id: string,
  resolution: ResolveReview, by: ReviewActor, desktopConfirmed: boolean, remote?: RemoteAnswer) {
  const review = registry.getReview(id);
  if (!review || !isGoalAmendmentReview(review)) return null;
  const proposal = loadAmendmentProposal(openDb(), id);
  if (!proposal) return null;
  const refused = (status: 400 | 403 | 409, error: string) => ({ kind: "refused" as const, status, error });
  if (by !== "human") return refused(403, "Only the operator can decide a Goal amendment.");
  if (resolution.action === "dismiss") return null;
  const answers = resolution.selections;
  const answer = answers?.[0];
  if (resolution.action !== "answer" || answers?.length !== 1 || answer?.decisionId !== GOAL_AMENDMENT_DECISION
    || answer.selected.length !== 1 || answer.chat || answer.other || answer.note)
    return refused(400, "Choose whether to confirm the amendment or keep the current Goal.");
  if (answer.selected[0] === "decline") return null;
  if (answer.selected[0] !== "confirm" || !desktopConfirmed) return refused(403, "Confirm the amendment in the desktop app.");
  if (review.sessionId !== proposal.sessionId || (review.status !== "pending" && review.status !== "snoozed")
    || !amendmentCurrent(registry, proposal))
    return refused(409, "The session, task, workflow, Goal revision or pending confirmation changed.");
  const change = registry.prepareConfirmedAmendment(proposal.sessionId, proposal.instruction, proposal.objective, proposal.senderId, id);
  const updated = reviews.resolve(id, "answer", "Confirmed Goal amendment", by, answers, change.persist, false, change.publish, remote)!;
  return { kind: "committed" as const, review: updated };
}
