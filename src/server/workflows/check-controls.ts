import { WORKFLOW_CHECK_CONTROLS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { workflowRunPhaseRecognized } from "@shared/workflow-lifecycle.ts";
import type { WorkflowRunRecovery, WorkflowRunSummary, WorkflowVersion } from "@shared/workflow.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import type { WorkflowManager } from "./manager.ts";
import type { RecoveryOrigin } from "./recovery-move.ts";
import type { WorkflowRunMetadata } from "./store.ts";

export const checkControlsEnabled = () => featureEnabled(WORKFLOW_CHECK_CONTROLS_FLAG_ID);

function commands(version: WorkflowVersion | null) {
  return version?.graph.nodes.filter(node => node.kind === "check") ?? [];
}

/** Inbox exceptions for failed stages stay separate from forward-only run controls. */
export function controllableChecks(manager: WorkflowManager, run: WorkflowRunMetadata | null) {
  if (!run || !workflowRunPhaseRecognized(run.currentPhase)
    || (run.status !== "running" && run.status !== "capturing")) return [];
  return commands(manager.store.getWorkflowVersionById(run.workflowVersionId));
}

export function offerCheckToggle(manager: WorkflowManager, summary: WorkflowRunSummary): WorkflowRunRecovery | undefined {
  const recovery = summary.recovery;
  if (!recovery || !recovery.phaseKnown || !controllableChecks(manager, manager.store.getRunMetadata(summary.id)).length) {
    return recovery;
  }
  return { ...recovery, operations: [...recovery.operations, "set-nodes-disabled"] };
}

// Queue time starts at eligibility. A vendor cool-off or scheduled backoff is not a queue delay.
const OVERDUE_MS = 5 * 60_000;

export function compactWorkflowRun(manager: WorkflowManager, runId: string, control: boolean, now = Date.now()) {
  const { store } = manager;
  const run = store.getRun(runId);
  const summary = store.runSummary(runId);
  if (!run || !summary) return null;
  const latest = store.latestSubmissionMetadata(runId);
  const queue = manager.engine.checkQueue();
  const disabledNodeIds = run.disabledNodeIds ?? [];
  const commandNodeIds = commands(store.getWorkflowVersionById(run.workflowVersionId)).map(node => node.id);
  const recovery = control ? offerCheckToggle(manager, summary) : summary.recovery;
  const attempts = (latest ? store.pendingAttemptSummaries(latest.id) : []).map(({ updatedAt, ...attempt }) => {
    const position = queue?.positions.get(attempt.id) ?? null;
    // Requeueing an Inspector attempt updates its state timestamp but preserves its original age.
    const eligibleAt = Math.max(updatedAt, attempt.retryAt ?? 0);
    const canPrioritize = control && position !== null && position > 1
      && run.status === "running" && latest?.status === "running"
      && recovery?.phaseKnown === true && commandNodeIds.includes(attempt.nodeId)
      && !disabledNodeIds.includes(attempt.nodeId) && (attempt.state === "queued" || attempt.state === "retry_wait")
      && now - eligibleAt >= OVERDUE_MS;
    return { ...attempt, ageMs: Math.max(0, now - attempt.createdAt), position, canPrioritize };
  });
  const operations = recovery?.operations ?? [];
  return {
    runId, bindingId: run.bindingId, status: run.status, phase: run.currentPhase,
    submissionId: latest?.id ?? null, round: latest?.round ?? null, disabledNodeIds, commandNodeIds,
    attempts, queue: queue ? { depth: queue.depth, active: queue.active, limit: queue.limit } : null,
    recovery: { operations: attempts.some(a => a.canPrioritize) && !operations.includes("retry")
      ? [...operations, "retry"] : operations },
  };
}

/** Reorder one live ticket. This never creates an attempt, changes retry_at or spends a round. */
export function prioritizeCheck(manager: WorkflowManager, runId: string, attemptId: string, requestId: string, origin: RecoveryOrigin) {
  const receipt = manager.store.requestHistory(runId, requestId)?.find(event => event.kind === "check_prioritized");
  if (receipt) {
    const payload = receipt.payload;
    return payload && typeof payload === "object" && !Array.isArray(payload) && payload.attemptId === attemptId
      ? { runId, attemptId, idempotent: true } : null;
  }
  const state = compactWorkflowRun(manager, runId, true);
  const attempt = state?.attempts.find(a => a.id === attemptId && a.canPrioritize);
  if (!attempt) return null;
  // Synchronous on the daemon thread. No admission can intervene between the snapshot,
  // audit write and move. A failed write must leave the queue untouched.
  manager.store.appendEvent(runId, "check_prioritized", { ...origin, requestId, attemptId, previousPosition: attempt.position });
  manager.engine.prioritizeCheck(attemptId);
  return { runId, attemptId, idempotent: false };
}
