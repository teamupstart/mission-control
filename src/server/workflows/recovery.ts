import {
  WORKFLOW_LIMITS,
  freshReviewNextStep,
  manualWorkflowTriggerRequestId,
  workflowRunGaveUp,
  workflowRunHasNoRepairsLeft,
  workflowRunIsOpen,
  type WorkflowBindingState,
  type WorkflowDelivery,
  type WorkflowRun,
  type WorkflowCompletionPolicy,
  type WorkflowInspectorGateState,
  type WorkflowNodeAttempt,
  type WorkflowRunRecovery,
  type WorkflowRunStatus,
  type WorkflowSubmission,
} from "@shared/workflow.ts";
import { isRetryableRepositoryCaptureCode, isRepositoryCaptureSpaceCode, WORKFLOW_OPERATOR_DECISION_REFRESH_PHASE, workflowCaptureFailure,
  workflowRunPhaseRecognized, type WorkflowRunPhase } from "@shared/workflow-lifecycle.ts";

type PhaseRecovery = "resume" | "decision" | "snapshot" | "repository" | "retry" | "dismiss";

/** A new daemon phase must deliberately choose its recovery policy to compile. */
export const WORKFLOW_PHASE_RECOVERY = {
  activating: "resume",
  binding_archived: "resume",
  capture_error: "resume",
  capture_interrupted: "resume",
  capturing: "resume",
  check_cleanup_unresolved: "resume",
  command_action_required: "retry",
  complete: "resume",
  conversation_changed: "resume",
  delivery_blocked: "decision",
  delivery_prepare_error: "resume",
  delivery_recovery_error: "resume",
  delivery_refused: "decision",
  delivery_uncertain: "decision",
  evidence_readiness: "resume",
  evidence_readiness_capture: "resume",
  external_artifact_mismatch: "resume",
  failed_outcome: "resume",
  image_evidence_capture: "resume",
  infrastructure_error: "retry",
  provider_token_exhausted: "decision",
  invalid_version: "resume",
  missing_workflow_version: "resume",
  persona_feedback: "resume",
  operator_decision_refresh_required: "resume",
  persona_review: "resume",
  pr_handoff: "resume",
  pr_handoff_prepare_error: "resume",
  preflight_refinement_exhausted: "resume",
  pull_request_draft_preflight: "resume",
  pull_request_draft_preflight_exhausted: "resume",
  pull_request_draft_capture: "resume",
  reattached_resubmit_required: "resume",
  resumption_failed: "resume",
  round_limit: "dismiss",
  judge_repair_limit: "decision",
  session_action: "resume",
  session_action_blocked: "resume",
  session_action_capture: "resume",
  session_action_parallel_unsupported: "resume",
  session_disappeared: "dismiss",
  stale_capture: "resume",
  unchanged_evidence: "snapshot",
  unchanged_evidence_exhausted: "snapshot",
  unchanged_repository: "repository",
  inspector_adapter_error: "resume",
  inspector_awaiting_fresh_observation: "resume",
  inspector_clean_review: "resume",
  inspector_disabled: "decision",
  inspector_findings: "decision",
  inspector_gate_context_invalid: "resume",
  inspector_head_mismatch: "resume",
  inspector_missing_pr: "resume",
  inspector_pr_closed: "decision",
  inspector_pr_switch_refused: "resume",
  inspector_review: "resume",
  inspector_review_backoff: "resume",
  inspector_review_error: "resume",
  inspector_review_too_large: "decision",
  inspector_round_limit: "dismiss",
  inspector_unadopted_pr: "resume",
  inspector_working_tree_not_pushed: "resume",
  inspector_reviewed_tree_changed: "resume",
  evidence_reconciliation_error: "resume",
} satisfies Record<WorkflowRunPhase, PhaseRecovery>;

// The delivery row persists the guard's exact error, including String(error) for
// publication exceptions. Unknown failures (including pane errors) remain retryable.
export const REVIEW_REQUIRED = {
  checkoutChanged: "The checkout changed after review. Submit a fresh review before publishing.",
  unverified: "The reviewed checkout could not be verified. Submit a fresh review before publishing.",
  obsolete: "Obsolete PR writing instructions. Start a fresh review.",
  baseChanged: "The intended pull request base changed since review. Submit a fresh review before publishing.",
  scopeChanged: "The reviewed work belongs to a different work episode or checkout. Start a fresh review.",
  missingBase: "The reviewed pull request base could not be recovered. Submit a fresh review.",
  missingCheckout: "The reviewed pull request checkout could not be recovered. Submit a fresh review.",
  missingScope: "The reviewed publication scope could not be recovered. Submit a fresh review.",
  missingLegacyCheckout: "The reviewed checkout could not be recovered. Submit a fresh review.",
} as const;

export function freshReviewCause(error: string | null): string | undefined {
  switch (error?.replace(/^Error: /, "")) {
    case REVIEW_REQUIRED.checkoutChanged: return "The checkout changed after review.";
    case REVIEW_REQUIRED.unverified: return "The reviewed checkout could not be verified.";
    case REVIEW_REQUIRED.obsolete: return "The pull request instructions are obsolete.";
    case "required_skill_invocation_stale": return "The required skill command changed.";
    case "pull_request_review_missing": return "This packet has no current pull request review.";
    case REVIEW_REQUIRED.baseChanged:
      return "The pull request base changed after review.";
    case REVIEW_REQUIRED.scopeChanged:
    case REVIEW_REQUIRED.missingBase:
    case REVIEW_REQUIRED.missingCheckout:
    case REVIEW_REQUIRED.missingScope:
    case REVIEW_REQUIRED.missingLegacyCheckout:
      return "The saved review no longer identifies this publication.";
    default: return undefined;
  }
}

export interface WorkflowRecoveryContext {
  status: WorkflowRunStatus;
  phase: string;
  bindingId: string;
  bindingState: WorkflowBindingState;
  sessionId: string | null;
  external: boolean;
  externalDecisionRefresh?: boolean;
  round: number;
  maxRepairRounds: number;
  latest: Pick<WorkflowSubmission, "id" | "mode" | "status" | "triggerSource" | "triggerKey" | "continuationNodeAttemptId"> | null;
  /** Latest attempt per node, from the latest submission only. */
  attempts: Pick<WorkflowNodeAttempt, "state">[];
  gate: WorkflowInspectorGateState | null;
  completionPolicy: WorkflowCompletionPolicy | null;
  bindingHasOtherRun: boolean;
  captureRetryAvailable?: boolean;
  /** The current block owns a prepared, unsent Inspector feedback packet. */
  recoverableInspectorFeedback?: boolean;
  credentialRepairRequired?: boolean;
  inspectorNeedsSnapshot?: boolean;
  /**
   * The current block is a `session_lost` session action the run can observe again.
   *
   * See `WorkflowStore.recoverableLostSessionAction`. Offered as `retry`, which re-checks the
   * action in place and spends no repair round - the only move such a run had once its
   * rounds were used up was `cancel`.
   */
  recoverableSessionAction?: boolean;
  /** Only the packet linked to the current blocked action can determine recovery. */
  refusedSessionAction?: Pick<WorkflowDelivery, "freshReviewCause">;
  recheckablePullRequest?: boolean;
}

export function repositoryCaptureRetryAvailable(run: Pick<WorkflowRun, "status" | "currentPhase" | "gateState">,
  explicit = true): boolean {
  if (run.status !== "blocked" || (run.currentPhase !== "capture_error" && run.currentPhase !== "round_limit")) return false;
  const code = workflowCaptureFailure({ status: run.status, phase: run.currentPhase, gateState: run.gateState ?? null })?.code;
  // A replay of the original trigger must not restart an unstable checkout.
  return explicit ? isRetryableRepositoryCaptureCode(code) : isRepositoryCaptureSpaceCode(code);
}

export function supportsRepositoryCaptureRetry(bindingId: string, submission: NonNullable<WorkflowRecoveryContext["latest"]>) {
  return submission.mode === "full_workflow" && (submission.triggerSource === "session"
    || (submission.triggerSource === "manual" && (submission.continuationNodeAttemptId !== null
      || manualWorkflowTriggerRequestId(bindingId, submission.triggerKey) !== null)));
}

export function canGrantRepairBudget(run: Parameters<typeof workflowRunGaveUp>[0], captureRetryAvailable: boolean) {
  return workflowRunGaveUp(run) || (captureRetryAvailable && workflowRunHasNoRepairsLeft(run));
}

/** Whether `retry` re-checks a session action blocked only because its session was away. */
export function sessionActionRecheckAvailable(
  run: Pick<WorkflowRecoveryContext, "status" | "phase" | "recoverableSessionAction">,
): boolean {
  return run.status === "blocked" && run.phase === "session_action_blocked"
    && run.recoverableSessionAction === true;
}

export function inspectorRecoveryCanRecheck(
  run: Pick<WorkflowRecoveryContext, "status" | "phase" | "recoverableInspectorFeedback">,
): boolean {
  if (!workflowRunPhaseRecognized(run.phase)) return false;
  return run.status === "waiting_for_pr"
    || run.status === "waiting_for_inspector"
    || run.status === "waiting_for_new_head"
    || (run.status === "waiting_for_session"
      && (run.phase === "pr_handoff" || run.phase === "inspector_head_mismatch"))
    || (run.status === "blocked" && (run.phase === "inspector_disabled" || run.phase === "inspector_review_too_large"))
    // Reopens only on a GitHub read that saw the pull request open, so a recheck of one that
    // really closed changes nothing. See `reopenClosedInspectorGate`.
    || (run.status === "blocked" && run.phase === "inspector_pr_closed")
    // The manager reconciles only positively unsent feedback; other packets stay held.
    || (run.status === "blocked" && run.phase === "delivery_blocked"
      && run.recoverableInspectorFeedback === true);
}

export function infrastructureRecoveryAvailable(
  run: Pick<WorkflowRecoveryContext, "status" | "phase">,
  submission: WorkflowRecoveryContext["latest"],
  hasFailedAttempt: boolean,
): boolean {
  return run.status === "blocked"
    && (run.phase === "infrastructure_error" || run.phase === "command_action_required")
    && submission?.status === "failed" && hasFailedAttempt;
}

export function projectWorkflowRecovery(c: WorkflowRecoveryContext): WorkflowRunRecovery {
  const phaseKnown = workflowRunPhaseRecognized(c.phase);
  const recovery: WorkflowRunRecovery = {
    operations: [], primary: null, triage: null, phaseKnown, resubmit: null, grantRounds: 0,
  };
  const active = c.bindingState === "active" && c.sessionId !== null;
  if (!workflowRunIsOpen(c.status)) {
    // Terminal phases include free-form cancellation reasons. Starting a separate run does
    // not resume that phase, but must not collide with a newer run on the binding.
    if (active && !c.external && !c.bindingHasOtherRun && c.completionPolicy) {
      recovery.operations.push("run-again");
      recovery.primary = "run-again";
    }
    return recovery;
  }
  recovery.operations.push("cancel");
  if (!phaseKnown || !c.completionPolicy || c.phase === "judge_repair_limit") return recovery;
  const policy = WORKFLOW_PHASE_RECOVERY[c.phase as WorkflowRunPhase];
  if (c.recheckablePullRequest) {
    recovery.operations.push("retry");
    recovery.primary = "retry";
    return recovery;
  }
  const decisionRefresh = c.phase === WORKFLOW_OPERATOR_DECISION_REFRESH_PHASE || c.externalDecisionRefresh;
  const inspectorOnly = !decisionRefresh && Boolean(c.gate && c.latest?.mode === "inspector_only");
  const withinBudget = c.round <= c.maxRepairRounds;
  if (c.gate && c.latest && withinBudget
    && (c.status === "waiting_for_new_head" || inspectorOnly)) {
    recovery.operations.push("restart-full");
    if (c.status === "waiting_for_new_head") recovery.triage = "restart-full";
  }
  if (c.gate && inspectorRecoveryCanRecheck(c)) {
    if (c.status === "waiting_for_pr" && active && c.latest
      && c.completionPolicy?.kind === "inspector"
      && ["offer_prepare_pr", "prepare_pr"].includes(c.completionPolicy.missingPrAction)
      && ["missing_pr", "unadopted_pr"].includes(c.gate.waitReason ?? "")) {
      recovery.operations.push("prepare-pr");
    }
    if (c.gate.waitReason !== null) recovery.operations.push("recheck-inspector");
    if (["waiting_for_pr", "waiting_for_inspector", "waiting_for_new_head"].includes(c.status)) {
      recovery.primary = recovery.operations.includes("prepare-pr") ? "prepare-pr"
        : recovery.operations.includes("recheck-inspector") ? "recheck-inspector" : null;
      return recovery;
    }
    // The one non-destructive move a closed-PR block has. Without it the run page offered
    // only cancel and a full restart, which re-spends every review on an unchanged head - and
    // the block was not always true. It stays a decision: no resubmission is offered.
    if (["inspector_pr_closed", "delivery_blocked"].includes(c.phase)
        && recovery.operations.includes("recheck-inspector")) {
      recovery.primary = "recheck-inspector";
    }
  }
  if (c.status !== "blocked" && c.status !== "waiting_for_session") return recovery;
  // Ahead of the round budget on purpose: re-observing an action whose session was briefly
  // away is not a repair round, so a run that has spent every round must still be offered it.
  // Resubmission stays listed beside it for the operator who wants fresh evidence instead.
  const refused = c.status === "blocked" && active ? c.refusedSessionAction : undefined;
  const redelivery = !!refused && !refused.freshReviewCause;
  if (active && (sessionActionRecheckAvailable(c) || redelivery)) {
    recovery.operations.push("retry");
    recovery.primary = "retry";
    recovery.triage = "retry";
    if (redelivery) recovery.redeliversSessionAction = true;
  }
  if (policy === "retry" && !c.inspectorNeedsSnapshot && infrastructureRecoveryAvailable(c, c.latest, c.attempts.some((a) => a.state === "error"))) {
    recovery.operations.push("retry");
    if (c.credentialRepairRequired) return recovery;
    recovery.primary = "retry";
    recovery.triage = "retry";
    return recovery;
  }
  if (canGrantRepairBudget(c, Boolean(c.captureRetryAvailable)) && c.latest && active && (inspectorOnly || !c.external)
    && c.maxRepairRounds < WORKFLOW_LIMITS.repairRoundsMax) {
    recovery.operations.push("grant-rounds");
    recovery.primary = "grant-rounds";
    recovery.grantRounds = Math.min(2, WORKFLOW_LIMITS.repairRoundsMax - c.maxRepairRounds);
  }
  if (active && !c.external && c.captureRetryAvailable && c.latest?.status === "failed" && supportsRepositoryCaptureRetry(c.bindingId, c.latest)) {
    recovery.resubmit = {
      resuming: true, refusal: null, unchanged: null, captureSubmissionId: c.latest.id,
      expectedSubmissionId: c.latest.id,
      requestId: manualWorkflowTriggerRequestId(c.bindingId, c.latest.triggerKey),
      freshRoundAvailable: withinBudget,
    };
    recovery.operations.push("resubmit");
    recovery.primary = "resubmit";
    return recovery;
  }
  if (c.status === "blocked" && policy === "dismiss") recovery.triage = "cancel";
  if (inspectorOnly) return recovery;
  const unchangedRequestId = c.status === "waiting_for_session" && c.phase === "unchanged_evidence"
    && c.latest?.status === "failed" && c.latest.triggerSource === "manual"
    ? manualWorkflowTriggerRequestId(c.bindingId, c.latest.triggerKey) : null;
  const refusal = !active ? "The bound session is gone. Reattach the workflow to a live session in the same"
      + " checkout for the same unfinished task or work unit, then submit evidence for a fresh review. Otherwise cancel the run."
    : c.external && !decisionRefresh ? "An externally sourced run cannot take a manual round"
    : !withinBudget && !unchangedRequestId ? "This run has used every repair round its binding allows"
    : !c.latest || !c.completionPolicy ? "The run's submission or immutable workflow version is unavailable"
    : null;
  recovery.resubmit = {
    resuming: c.status === "blocked", refusal,
    unchanged: policy === "repository" ? "repository" : policy === "snapshot" ? "snapshot" : null,
    requestId: unchangedRequestId,
    expectedSubmissionId: c.latest?.id,
  };
  if (refused?.freshReviewCause) {
    recovery.retryRefusal = `${refused.freshReviewCause} ${freshReviewNextStep(refusal)}`;
    if (!refusal) {
      recovery.operations.push("resubmit");
      recovery.primary = recovery.triage = "resubmit";
    }
    return recovery;
  }
  if (recovery.primary || refusal || (c.status === "blocked" && policy === "decision")) return recovery;
  recovery.primary = recovery.resubmit.unchanged ? "resubmit-unchanged" : "resubmit";
  recovery.operations.push(recovery.primary);
  if (c.phase === "reattached_resubmit_required") recovery.triage = "resubmit";
  return recovery;
}
