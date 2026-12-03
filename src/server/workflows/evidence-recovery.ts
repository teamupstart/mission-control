import { PersonaVerdictSchema, WorkflowContextSnapshotSchema } from "@shared/protocol.ts";
import {
  evaluateWorkflowEvidenceReadiness, workflowHasPendingPullRequestAction,
  type WorkflowRun, type WorkflowRunDetail, type WorkflowSubmission,
} from "@shared/workflow.ts";
import { previousEvidenceSubmission, submissionCoverageSelection, type CoverageHistory } from "./coverage-selection.ts";
import type { WorkflowStore } from "./store.ts";

type RecoveryEvidence = CoverageHistory & Pick<WorkflowStore, "getWorkflowVersionById" | "failedCriterionReconciliation"
  | "submissionFrozenEvidenceIdentities" | "listAttempts">;

/** Durable eligibility is independent of whether the bound session is currently online. */
export function canOfferEvidenceRecovery(
  run: Pick<WorkflowRun, "status" | "currentPhase">, submission: Pick<WorkflowSubmission, "mode">,
): boolean {
  return submission.mode === "full_workflow"
    && ["blocked", "waiting_for_evidence_readiness", "waiting_for_session"].includes(run.status)
    && ["evidence_reconciliation_error", "evidence_readiness", "preflight_refinement_exhausted",
      "persona_feedback", "round_limit", "infrastructure_error"].includes(run.currentPhase);
}

/** Classify the frozen input, including a verdict recorded before the run parks. */
export function recoveryFromFrozenEvidence(
  store: RecoveryEvidence, run: WorkflowRun, submission: WorkflowSubmission,
): WorkflowRunDetail["evidenceRecovery"] {
  const parsed = WorkflowContextSnapshotSchema.safeParse(submission.context);
  if (!parsed.success) return null;
  const version = store.getWorkflowVersionById(run.workflowVersionId);
  if (run.criteria?.canonicalCriteria.some((criterion) => criterion.fulfilledByAction === undefined)
      && version && workflowHasPendingPullRequestAction(version.graph, submission.continuationNodeId)) {
    return { submissionId: submission.id, kind: "publication", label: "Classify publication criteria" };
  }
  if (run.currentPhase === "evidence_reconciliation_error" || submission.readiness?.gapCodes.includes("missing_coverage")) {
    let cursor: WorkflowSubmission | null = submission;
    for (let depth = 0; cursor && depth < 128; depth++) {
      const context = WorkflowContextSnapshotSchema.safeParse(cursor.context);
      if (context.success && context.data.reconciliation?.status === "complete") break;
      if (context.success && context.data.reconciliation?.status === "failed"
          || store.failedCriterionReconciliation(cursor.id)) {
        return { submissionId: submission.id, kind: "mapping", label: "Retry criterion mapping" };
      }
      cursor = previousEvidenceSubmission(store, cursor);
    }
  }
  const selection = submission.readiness?.gapCodes.includes("ambiguous_mapping")
    ? submissionCoverageSelection(store, submission) : undefined;
  if (selection) {
    const readiness = evaluateWorkflowEvidenceReadiness({
      canonicalCriteria: parsed.data.canonicalCriteria, criterionMappings: parsed.data.criterionMappings,
      coverage: store.listSubmissionCoverage(submission.id), selection,
      evidence: store.submissionFrozenEvidenceIdentities(submission.id),
    });
    if (readiness.criteria.some((row) => row.matchedClientCriterionId && !row.gaps.includes("ambiguous_mapping")
        && submission.readiness?.criteria.find((old) => old.criterionId === row.criterionId)?.gaps.includes("ambiguous_mapping"))) {
      return { submissionId: submission.id, kind: "selection", label: "Recover inherited coverage" };
    }
  }
  if (submission.readiness?.status === "ready" && store.listAttempts(submission.id).some((attempt) => {
    // Checks also emit Persona-shaped failures, and cancelled Personas can retain an audit verdict.
    if (!attempt.persona || attempt.state !== "completed") return false;
    const verdict = PersonaVerdictSchema.safeParse(attempt.verdict);
    return verdict.success && verdict.data.verdict === "fail"
      && verdict.data.requestedChanges.some((change) => change.basis === undefined || change.basis === "coverage_registration");
  })) return { submissionId: submission.id, kind: "review", label: "Re-review evidence decision" };
  return null;
}
