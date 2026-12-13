import type { SessionBlocker } from "@shared/types.ts";
import type { WorkflowRunSummary, WorkflowWaitActivity } from "@shared/workflow.ts";
import { workflowRunIsOpen, workflowRunResumesItself, sessionActionWaitsOnOperator, workflowResumptionWithheldActivity, workflowResumptionWithheldSentence } from "@shared/workflow.ts";
import { blockedPhaseClause } from "@shared/workflow-lifecycle.ts";
import { actionWaitSentence, gateWaitActivity, gateWaitSentence } from "../workflows/run-model.ts";

export interface WorkflowHold {
  actor: WorkflowWaitActivity["actor"] | "Owning workflow";
  actorLabel?: string;
  reason: string;
  inProgress: boolean;
  runId: string;
}

/** Display projection only. Never writes a blocker or participates in resumption. */
export function workflowHold(run: WorkflowRunSummary, blocker?: Pick<SessionBlocker, "waitingOn"> | null): WorkflowHold | null {
  const ownWait = workflowRunHold(run, blocker);
  // A sibling's delivery ownership cannot answer this run's operator question or clear
  // an independent blocker. Keep that actionable reason and its own run link visible.
  if (!ownWait || !run.deliveryHold || ownWait.actor === "Operator" || ownWait.actor === "Blocker owner") return ownWait;
  const owner = run.deliveryHold.repoRoot?.split(/[\\/]/).filter(Boolean).at(-1);
  return {
    actor: "Owning workflow", inProgress: true, runId: run.deliveryHold.runId,
    reason: `Queued behind ${owner ?? "another workflow"}; waiting for it to release the conversation.`,
  };
}

function workflowRunHold(run: WorkflowRunSummary, blocker?: Pick<SessionBlocker, "waitingOn"> | null): WorkflowHold | null {
  if (!workflowRunIsOpen(run.status)) return null;
  const describe = (actor: WorkflowHold["actor"], reason: string, inProgress = false,
    runId = run.id): WorkflowHold => ({ actor, reason, inProgress, runId });
  if (run.status === "blocked") return describe("Operator", blockedPhaseClause(run.phase));
  if (run.status === "waiting_for_session") {
    if (run.phase === "reattached_resubmit_required") {
      return describe("Operator", "The run has been reattached. Start a fresh round from the run.");
    }
    const activity = run.resumption ? workflowResumptionWithheldActivity(run.resumption.reason) : null;
    const reason = run.resumption
      ? workflowResumptionWithheldSentence(run.resumption.reason, run.resumption.round ?? run.round) : null;
    if (activity?.actor === "Blocker owner" && reason) {
      return { ...describe(activity.actor, reason, activity.inProgress), ...(blocker?.waitingOn ? { actorLabel: blocker.waitingOn } : {}) };
    }
    // Session updates can reach Fleet before the observer records session_blocked.
    if (blocker && (!run.resumption || (activity && activity.actor !== "Operator"))) {
      return { ...describe("Blocker owner", workflowResumptionWithheldSentence("session_blocked", run.round)!),
        ...(blocker.waitingOn ? { actorLabel: blocker.waitingOn } : {}) };
    }
    if (run.phase === "inspector_reviewed_tree_changed" && run.gateWaitReason === "reviewed_tree_changed") {
      return describe("Operator", gateWaitSentence(run.gateWaitReason));
    }
    if (!workflowRunResumesItself(run)) {
      return describe("Operator", run.deliveryMode === "preview"
        ? "Review feedback is ready in preview; start the next round."
        : "Review is waiting for you to start the next round.");
    }
    if (run.resumption) {
      return activity && reason ? describe(activity.actor, reason, activity.inProgress)
        : describe("Operator", "The workflow is waiting for an unrecognized resumption condition. Open the run for details.");
    }
    if (["unchanged_repository", "unchanged_evidence"].includes(run.phase)) {
      return describe("Operator", `${blockedPhaseClause(run.phase)}; review the run before continuing.`);
    }
    return describe("Session", "Repairing review feedback; the workflow resumes after the session settles.", true);
  }
  if (run.status === "waiting_for_action") {
    if (run.deliveryMode === "preview" && run.actionWait === "awaiting_send") {
      return describe("Operator", "The instruction is ready in preview; send it to the session from the run.");
    }
    return describe(run.actionWait === "awaiting_send" ? "Workflow"
      : run.actionWait && sessionActionWaitsOnOperator(run.actionWait) ? "Operator" : "Session",
      run.actionWait ? actionWaitSentence(run.actionWait) : "Session action in progress.",
      !run.actionWait || !sessionActionWaitsOnOperator(run.actionWait));
  }
  if (run.status === "waiting_for_new_head" && run.deliveryMode === "preview" && run.previewFeedbackPrepared) {
    return describe("Operator", "Inspector feedback is ready in preview. Send it to the session from the run.");
  }
  if (run.gateWaitReason && (run.status === "waiting_for_pr"
    || run.status === "waiting_for_inspector" || run.status === "waiting_for_new_head")) {
    const activity = gateWaitActivity(run.gateWaitReason);
    return activity ? describe(activity.actor, gateWaitSentence(run.gateWaitReason), activity.inProgress)
      : describe("Operator", "The workflow is waiting for an unrecognized gate condition. Open the run for details.");
  }
  switch (run.status) {
    case "capturing": return describe("Workflow", "Capturing review evidence.", true);
    case "running": return describe("Workflow", run.activePersonaNames.length
      ? `Review in progress: ${run.activePersonaNames.join(", ")}.` : "Reviewers and checks in progress.", true);
    case "waiting_for_pr": return describe("Operator", "A pull request is needed to continue review.");
    case "waiting_for_inspector": return describe("GitHub Inspector", "Review of the pushed head is in progress.", true);
    case "waiting_for_new_head": return describe("Session", "Waiting for a repaired head to be pushed.", true);
    case "waiting_for_evidence_readiness":
      if (run.deliveryMode === "preview" && run.previewFeedbackPrepared) {
        return describe("Operator", "Evidence readiness feedback is ready in preview. Send it to the session from the run.");
      }
      return describe("Workflow", "Evidence preflight in progress with the session.", true);
  }
  return null;
}
