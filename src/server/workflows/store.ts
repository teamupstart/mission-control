import { v1TwinOf, v2TwinOf } from "@shared/builtin-workflow.ts";
import { WORKFLOW_CHECK_CONTROLS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { ACTIVE_TASK_STATUSES } from "@shared/task-status.ts";
import { WORKFLOW_ENGINES, WORKFLOW_EXECUTION_FAILURE_KINDS, workflowEngineOf, type WorkflowEngine } from "@shared/workflow.ts";
import { stageExceptionSchema, verifiedMemberVerdict, workflowCoverage, type WorkflowStageException } from "@shared/workflow-stage-exceptions.ts";
import { PullRequestPublicationScopeSchema } from "@shared/pull-request-writing.ts";
import type { PublishHandoff } from "./publish-handoff.ts";
import { scrubRunnerError } from "./context-call-failure.ts";
import { CAPTURE_RESUMABLE_PHASES, externalOwnsReview } from "./external-binding.ts";
import { repositoryProbeEvidence, readRepositoryProbeEvidence } from "./repository-probe-evidence.ts";
import { actionPullRequestKey, activeBindingRunOrder, lastRejectionSql, openRunStatuses, openRunStatusPredicate, retainedImageSql } from "./lookup-queries.ts";
import { PREPARATION_GATE_SQL, RESUMPTION_INDEX } from "./resumption-query.ts";
import { DEFAULT_LOCAL_INSPECTOR_SEVERITY, INSPECTOR_SEVERITIES } from "@shared/inspector-review.ts";
import type { ReviewComparison } from "./review-comparison.ts";
import { inspectorProgress } from "./local-inspector-recovery.ts";
import { assertInspectorDispatch } from "./local-inspector-ledger.ts";
import type { EvidenceRef, PersonaVerdict, WorkflowJudgeRepairPolicy, WorkflowRunEndedReason } from "@shared/workflow.ts";
import { WORKFLOW_RUN_ENDED_REASONS, type WorkflowPublishedBy } from "@shared/workflow.ts";
import { WorkflowPublishedBySchema } from "@shared/protocol.ts";
import type { PersonaWorkloadRequest, PersonaWorkloadEvent } from "@shared/repository-access.ts";
import { PersonaVerdictSchema, SpendReportSchema } from "@shared/protocol.ts";
import { canOfferEvidenceRecovery, recoveryFromFrozenEvidence } from "./evidence-recovery.ts";
import {
  DEFAULT_WORKFLOW_JUDGE_REPAIR_POLICY, WORKFLOW_RETENTION_MODES, WORKFLOW_RUN_STATUSES,
  workflowRunIsOpen, WORKFLOW_RUN_TERMINAL_STATUSES, workflowCapturedLocalInspector,
  workflowNodeReadsRepository, workflowRequiresRepositoryCapture,
} from "@shared/workflow.ts";
import { RepositoryEvidenceHandleSchema, RepositoryQueryAuditMetadataSchema, type RepositoryQueryAuditMetadata } from "@shared/repository-access.ts";
import { packetDigest } from "./continuation-evidence.ts";
import { workflowGraphFingerprint } from "./graph-fingerprint.ts";
import type { InspectorBranchActivity } from "../inspector/github.ts";
import { CodeRabbitCommandSchema, CodeRabbitTuningSchema, CodeRabbitComparisonSchema } from "@shared/protocol.ts";
import { PERSONA_TURN_LIMIT, defaultWorkflowCommandMaxRuns, type CodeRabbitComparison } from "@shared/workflow.ts";
import { runtimeTransferConnects, runtimeTransferPredecessors, transferBinding, transferForNote, type TransferBinding } from "../session-transfers/store.ts";
import { publishWorkflowMutation, type WorkflowMutation } from "./mutations.ts";
import { type RecoverStaleInspectorGrant, WorkflowPersonaReviewInputSchema } from "@shared/protocol.ts";
import type { WorkflowPersonaReviewInput } from "@shared/workflow.ts";
import type { PlanPublicationContext } from "@shared/plan-publication.ts";
import { INTENT_SURFACES, isIntentActor, type IntentActor, type IntentSurface } from "@shared/intent.ts";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { freshReviewCause, repositoryCaptureRetryAvailable, projectWorkflowRecovery } from "./recovery.ts";
import { isPersonaProviderRetry, PERSONA_INFRASTRUCTURE_COOL_OFFS_MS, PERSONA_PROVIDER_RETRY_CODES } from "./persona-transport.ts";
import { noteDiscardedWorkflowReceipt, WORKFLOW_TRANSCRIPT_ANCHOR_LIMIT } from "../delivery-ledgers.ts";
import type { DeliveredWorkflowTranscriptAnchor } from "./context.ts";
import { PUBLICATION_REVISION_BUDGET_MS } from "./publication-revision.ts";
import { clipUtf8Bytes } from "../util/utf8.ts";
import { canonicalWorktreePath } from "../worktrees/path.ts";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { RASTER_IMAGE_MIME_TYPES } from "@shared/images.ts";
import { canonicalSettingsBackupJson } from "@shared/settings-backups.ts";
import type {
  CreatePersona,
  CreateSessionAction,
  CreateWorkflow,
  UpdatePersona,
  UpdateSessionAction,
  UpdateWorkflow,
} from "@shared/protocol.ts";
import {
  PersonaProvenanceSchema,
  PersonaSnapshotSchema,
  SessionActionAttemptStateSchema,
  SessionActionSkillIdSchema,
  SessionActionSnapshotSchema,
  PublishedWorkflowGraphSchema,
  WorkflowBindingDefaultsSchema,
  WorkflowJudgeRepairPolicySchema,
  WorkflowCommandArgvSchema,
  WorkflowCompletionPolicySchema,
  WorkflowDraftGraphSchema,
  WorkflowExternalSourceKindSchema,
  WorkflowJsonSchema,
  WorkflowNodeAttemptStateSchema,
  WorkflowPersonaDirectiveSchema,
  WorkflowPersonaDirectiveSnapshotSchema,
  WorkflowRunCriteriaSchema,
  WorkflowRunIntentProvenanceSchema,
  WorkflowRunIntentSnapshotSchema,
  WorkflowRunStatusSchema,
  WorkflowContextSnapshotSchema,
  WorkflowInspectorGateStateSchema,
  WorkflowCheckOutcomeSchema,
  WorkflowCheckEvidenceSchema,
  WorkflowEvidenceImageSchema,
  WorkflowEvidenceTextArtifactSchema,
  WorkflowEvidenceRepositoryScopeSchema,
  WorkflowEvidenceCoverageClaimSchema,
  WorkflowEvidenceCoverageLinkSchema,
  WorkflowEvidenceCoverageClaimsSchema,
  WorkflowEvidenceReadinessResultSchema,
  WorkflowCommandExitCodeSchema,
  WorkflowInspectorOnlyContextSchema,
  WorkflowSubmissionModeSchema,
  WorkflowSubmissionStatusSchema,
  WorkflowTriggerSourceSchema,
} from "@shared/protocol.ts";
import {
  JSON_UTF8_MAX_BYTES_PER_CHAR,
  WORKFLOW_BINDING_STATES,
  WORKFLOW_EXTERNAL_SOURCE_KINDS,
  WORKFLOW_CHECK_SLOTS,
  WORKFLOW_DELIVERY_KINDS,
  WORKFLOW_DELIVERY_MODES,
  WORKFLOW_DELIVERY_STATES,
  WORKFLOW_EXECUTION_LIMITS,
  WORKFLOW_IMAGE_LIMITS,
  WORKFLOW_TEXT_EVIDENCE_LIMITS,
  WORKFLOW_EVIDENCE_COVERAGE_LIMITS,
  WORKFLOW_EVIDENCE_PROOF_CLASSES,
  WORKFLOW_EVIDENCE_READINESS_POLICIES,
  WORKFLOW_LIMITS,
  WORKFLOW_LLM_CALL_STATES,
  WORKFLOW_LLM_PURPOSES,
  WORKFLOW_RESUMPTION_POLICIES,
  WORKFLOW_RUN_SPENT_PHASES,
  WORKFLOW_SUBMISSION_REFINEMENT_REASONS,
  WORKFLOW_TRIGGER_MODES,
  LEGACY_WORKFLOW_RESUMPTION_POLICY,
  DEFAULT_WORKFLOW_EVIDENCE_READINESS_POLICY,
  DEFAULT_WORKFLOW_RESUMPTION_POLICY,
  SESSION_ACTION_COMPLETION_KINDS,
  emptyWorkflowCommandView,
  checkRunBudgetSpent,
  WORKFLOW_COMMAND_DEFAULT_MAX_RUNS,
  WORKFLOW_COMMAND_FAILURE_POLICIES,
  WORKFLOW_COMMAND_TIMEOUT_MAX_MS,
  WORKFLOW_COMMAND_TIMEOUT_MIN_MS,
  workflowRunResumesItself,
  manualWorkflowTriggerKey,
  personaOriginRank,
  personaSnapshotOf,
  withExecutionOverride,
  withRecheckAfterRepair,
  personasForDisplay,
  sessionActionSnapshotOf,
  sessionActionsForDisplay,
  workflowEvidenceReadinessPolicyEnforces,
  workflowsForDisplay,
  type WorkflowTriggerSource,
  type WorkflowCompletionKind,
  type WorkflowDeliveryKind,
  type WorkflowGateSummary,
  type WorkflowInspectorGateState,
  type WorkflowResumptionPolicy,
  type WorkflowEvidenceImage,
  type WorkflowEvidenceInheritance,
  type WorkflowEvidenceTextArtifact,
  type WorkflowEvidenceRepositoryScope,
  type WorkflowCheckEvidence,
  type WorkflowStagedEvidenceImage,
  type WorkflowStagedEvidenceTextArtifact,
  type WorkflowStagedEvidenceList,
  type WorkflowStagedEvidenceCoverageClaim,
  type WorkflowEvidenceCoverageClaim,
  type WorkflowEvidenceReadinessPolicy,
  type WorkflowEvidenceReadinessResult,
  type WorkflowSubmissionReadinessOverride,
} from "@shared/workflow.ts";
import { SESSION_ACTION_COMPLETION_CAPABILITIES } from "@shared/workflow.ts";
import {
  WORKFLOW_PREFLIGHT_REFINEMENT_EXHAUSTED_PHASE,
  WORKFLOW_OPERATOR_DECISION_REFRESH_PHASE,
  workflowPreparationRecovery,
  preparationRecoveryDue,
  WORKFLOW_CAPTURE_REPAIR_LIMIT,
  WORKFLOW_MAPPING_RECOVERY_DELAYS,
  WORKFLOW_CAPTURE_REPAIR_IDLE_LIMIT_MS,
  INSPECTOR_GATE_CANDIDATE_SQL,
  withInspectorGate,
  workflowInspectorGate,
  workflowInspectorGateNeedsFreshReview,
  workflowInspectorOnlyRepair,
  workflowRoundLimitParkedPhase,
  workflowJudgeRepairBlock,
  workflowCaptureFailure,
  workflowInfrastructureFailure,
  isRetryableRepositoryCaptureCode,
  decodeWorkflowRunLifecycle,
  workflowRunLifecycleViolation,
  WORKFLOW_RUN_PHASES,
  type WorkflowRunPhase,
} from "@shared/workflow-lifecycle.ts";
import type {
  Persona,
  PersonaProvenance,
  SessionAction,
  WorkflowBinding,
  WorkflowBindingSummary,
  WorkflowBindingClaim,
  WorkflowDeliveryMode,
  WorkflowCaptureExpectation,
  WorkflowDefinition,
  WorkflowDelivery,
  WorkflowEdgeReceipt,
  WorkflowEvent,
  WorkflowExternalSource,
  WorkflowExternalSourceKind,
  WorkflowJson,
  WorkflowLlmCall,
  WorkflowNodeAttempt,
  WorkflowPersonaRejection,
  WorkflowPersonaDirective,
  WorkflowPersonaDirectiveSnapshot,
  WorkflowRun,
  WorkflowRunCriteria,
  WorkflowRunDetail,
  WorkflowRunIntentAdoption,
  WorkflowRunIntentSnapshot,
  WorkflowRunPage,
  WorkflowRunSummary,
  WorkflowSubmissionEvidenceImages,
  WorkflowSubmissionEvidenceCoverage,
  WorkflowEventPage,
  WorkflowLlmCallPage,
  WorkflowContextSnapshot,
  WorkflowSubmission,
  WorkflowLocalReviewMatch,
  WorkflowVersion,
  WorkflowVersionMetadata,
  WorkflowSummary,
  WorkflowDiagnostic,
  WorkflowValidationResult,
  SessionActionAttemptState,
  SessionActionDeliveryAnchor,
  SessionActionCompletionCapability,
  SessionActionCompletionKind,
  SessionActionSnapshot,
  SessionActionWarning,
  WorkflowCheckSlot,
  WorkflowCommandOverride,
  WorkflowCommandView,
  WorkflowCommandArtifactDescriptor,
  WorkflowAssetReferenceSet,
  WorkflowRunIntentProvenance,
  PublishedWorkflowGraph,
} from "@shared/workflow.ts";
import {
  freezeWorkflowRunIntent,
  publicationIntentFingerprint,
  workflowRunIntentFingerprint,
  type WorkflowRunIntentInput,
} from "./intent-fingerprint.ts";
import { classifyWorkflowGoalProvenance } from "./goal-provenance.ts";
import type { LlmRunnerId } from "@shared/llm.ts";
import type { LlmSpendContext } from "@shared/llm-spend.ts";
import { THINKING_LEVELS } from "@shared/types.ts";
import type { SessionIntentGuard, ThinkingLevel } from "@shared/types.ts";
import { LLM_RUNNER_IDS } from "@shared/llm.ts";
import {
  consumePromptedGeneration, getInspectorPr, openDb, primaryRepoPrForTask, readCodeRabbit,
  retainWorkflowOperatorAnswers, sessionWorkEpisodeFor, setSpendVerdict, taskIdForSession, workEpisodeRepoPrsForTask,
  workflowDecisionRecordingOrder,
} from "../db.ts";
import { BUILTIN_PERSONAS } from "./builtin-personas.ts";
import { BUILTIN_SESSION_ACTIONS } from "./builtin-session-actions.ts";
import { BUILTIN_WORKFLOWS, type BuiltinWorkflow } from "./builtin-workflows.ts";
import { activityField } from "@shared/workflow-activity.ts";
import { validateWorkflowGraph } from "@shared/workflow-graph.ts";
import { v2DraftDiagnostics } from "@shared/workflow-v2/doors.ts";
import { TERMINAL_ITEM_STATES } from "@shared/queue.ts";
import { WorkflowImageEvidenceError, textAggregateError } from "./evidence-error.ts";
import { priorFindingFingerprintAudit } from "./finding-audit.ts";
import { workflowLog } from "./log.ts";
import { repeatOffenders } from "./repeat-offender.ts";
import type {
  SettingsBackupPersona,
  SettingsBackupSessionAction,
  SettingsBackupWorkflowCommand,
  SettingsBackupWorkflowDefinition,
  SettingsBackupWorkflowVersion,
} from "../settings-backups/catalogs.ts";

// SQL and row mapping for the whole Phase 1 workflow table family. Managers own policy and
// ids; this module owns the fact that every durable TEXT enum/JSON value is validated before
// it can become a typed record.

const text = z.string();
const nonempty = text.min(1);
const integer = z.number().int();
const positive = integer.positive();
const nullableText = text.nullable();
const nullableInteger = integer.nullable();
const boundedCode = text.max(200);
const utf8 = new TextEncoder();
const DEFAULT_DETAIL_PAGE_SIZE = 200;
const PERSONA_DIRECTIVES_JSON_BYTES =
  WORKFLOW_LIMITS.personaDirectiveBytes * WORKFLOW_LIMITS.graphNodes + 100_000;
// Cleanup can outlive a cancelled run. Its durable process and lease ownership
// must survive until the executor or local supervisor confirms termination.
const repositoryCleanupForRun = `SELECT 1 FROM workflow_llm_calls l
  JOIN workflow_repository_workloads w ON w.id=l.id
  LEFT JOIN workflow_repository_local_owners o ON o.workload_id=w.id
  WHERE l.run_id=r.id AND (o.workload_id IS NOT NULL OR w.state IN ('running','cancellation_pending','interrupted'))`;

const staleBlockEligibility = `r.status = 'blocked' AND r.current_phase IN (${WORKFLOW_RUN_PHASES.map(() => "?").join(", ")})
  AND r.updated_at <= $before
  AND NOT EXISTS (SELECT 1 FROM workflow_events e WHERE e.run_id = r.id AND e.ts > $before)
  AND NOT EXISTS (SELECT 1 FROM workflow_deliveries d
    WHERE d.run_id = r.id AND d.state IN ('sending', 'uncertain'))
  AND NOT EXISTS (${repositoryCleanupForRun})`;

// Reaching End records a generation even when the workflow had no publication.
const completedPublicationAction = `action.submission_id = child.parent_submission_id AND action.state = 'completed'
  AND CASE WHEN json_valid(action.session_action_snapshot_json) AND json_valid(action.output_json) THEN
    json_extract(action.session_action_snapshot_json, '$.completion.kind') = 'pull_request'
    AND json_extract(action.output_json, '$.expectation.kind') = 'pull_request'
    AND json_extract(action.output_json, '$.continuationSubmissionId') = child.id END`;
const newestPublicationFirst = "ORDER BY child.round DESC, child.segment DESC LIMIT 1";

/** Durable pull request key (`owner/repo#number`) created or pinned by a workflow run. */
const runPublishedPrKeySql = (alias: string) => `COALESCE(
  CASE WHEN json_valid(${alias}.gate_state_json)
    THEN NULLIF(json_extract(${alias}.gate_state_json, '$.prKey'), '') END,
  NULLIF(${alias}.inspector_pr_key, ''),
  (SELECT NULLIF(json_extract(action.output_json, '$.expectation.pullRequestKey'), '')
     FROM workflow_submissions child
     JOIN workflow_node_attempts action ON action.id = child.continuation_node_attempt_id
    WHERE child.run_id = ${alias}.id AND ${completedPublicationAction}
    ${newestPublicationFirst})
)`;

/** Durable pull request URL created or pinned by a workflow run. */
const runPublishedPrUrlSql = (alias: string) => `COALESCE(
  CASE WHEN json_valid(${alias}.gate_state_json)
    THEN NULLIF(json_extract(${alias}.gate_state_json, '$.prUrl'), '') END,
  (SELECT NULLIF(json_extract(action.output_json, '$.expectation.pullRequestUrl'), '')
     FROM workflow_submissions child
     JOIN workflow_node_attempts action ON action.id = child.continuation_node_attempt_id
    WHERE child.run_id = ${alias}.id AND ${completedPublicationAction}
    ${newestPublicationFirst})
)`;

// The initial handoff spans End and the following generation. A CI follow-up is
// valid for its single armed generation. This window controls CI attribution and
// retention, never whether a retained publication can prove unchanged work.
function publicationHandoffDueSql(generation: "$generation" | "cycle.generation", horizon: "current" | "current-or-future") {
  const inWindow = (start: string, end = start) => horizon === "current"
    ? `${generation} BETWEEN ${start} AND ${end}`
    : `${generation} <= ${end}`;
  return `(${inWindow("r.publication_handoff_generation", "r.publication_handoff_generation + 1")}
    OR ${inWindow("r.publication_ci_generation")})`;
}

// The duplicate's first prompted claim immediately follows the consumed handoff.
// Recovery also checks the session, checkout and merged CI before using this proof.
const spentPromptedHandoff = `json_extract(wait.payload_json, '$.state') = 'already_claimed'
    AND json_extract(wait.payload_json, '$.submissionId') IS NULL
    AND json_extract(wait.payload_json, '$.completionKind') = 'prompted'`;
const consecutivePublicationClaims = `wait.ts < root.ts
  AND CASE WHEN json_valid(root.payload_json) AND json_valid(wait.payload_json) THEN
    json_extract(root.payload_json, '$.completionKind') = 'prompted'
    AND json_extract(root.payload_json, '$.state') = 'started'
    AND ${spentPromptedHandoff}
    AND json_extract(root.payload_json, '$.expectedWorkCycle.logicalKey') =
        json_extract(wait.payload_json, '$.expectedWorkCycle.logicalKey')
    AND json_extract(root.payload_json, '$.expectedWorkCycle.generation') =
        json_extract(wait.payload_json, '$.expectedWorkCycle.generation') + 1 END`;

function duplicateClaimMatchesRun(prior: "r" | "prior", conversationKey: "b.note_key" | "?") {
  return `successor.workflow_version_id = ${prior}.workflow_version_id
    AND root.ts = successor.started_at
    AND json_extract(root.payload_json, '$.triggerKey') = successor.trigger_key
    AND json_extract(root.payload_json, '$.expectedWorkCycle.logicalKey') = ${conversationKey}`;
}

const runsByStart = `SELECT id FROM workflow_runs WHERE binding_id = r.binding_id
  ORDER BY started_at DESC, id DESC LIMIT 1`;
const pendingForemanPublication = `r.status = 'completed' AND EXISTS (
  SELECT 1 FROM workflow_bindings b WHERE b.id = r.binding_id
    AND b.state <> 'archived' AND b.trigger_mode = 'foreman_complete'
    AND b.workflow_version_id = r.workflow_version_id
    AND (SELECT json_type(action.output_json, '$.expectation.acceptedContentTreeOid') FROM workflow_submissions child
      JOIN workflow_node_attempts action ON action.id = child.continuation_node_attempt_id
      WHERE child.run_id = r.id AND ${completedPublicationAction} ${newestPublicationFirst}) = 'text'
    AND (
      (r.id = (${runsByStart}) AND EXISTS (SELECT 1 FROM session_work_cycles cycle
        WHERE cycle.logical_key = b.note_key AND (${publicationHandoffDueSql("cycle.generation", "current-or-future")}
          OR EXISTS (SELECT 1 FROM workflow_events wait
            WHERE wait.run_id = r.id AND wait.event_kind = 'workflow_completion_claimed' AND wait.ts >= r.completed_at
              AND CASE WHEN json_valid(wait.payload_json) THEN ${spentPromptedHandoff}
                AND json_extract(wait.payload_json, '$.expectedWorkCycle.logicalKey') = cycle.logical_key
                AND cycle.generation - json_extract(wait.payload_json, '$.expectedWorkCycle.generation') IN (0, 1) END))))
      OR (r.id = (${runsByStart} OFFSET 1) AND EXISTS (
        SELECT 1 FROM workflow_runs successor
        JOIN workflow_events root ON root.run_id = successor.id AND root.event_kind = 'workflow_completion_claimed'
        JOIN workflow_events wait ON wait.run_id = r.id AND wait.event_kind = 'workflow_completion_claimed'
        WHERE successor.id = (${runsByStart})
          AND successor.trigger_source = 'foreman' AND successor.status NOT IN ('completed', 'cancelled', 'failed')
          AND r.completed_at <= wait.ts AND ${consecutivePublicationClaims}
          AND ${duplicateClaimMatchesRun("r", "b.note_key")}))
    ))`;

const retentionEligibility = `r.status IN ('completed', 'cancelled') AND r.completed_at IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM workflow_deliveries d WHERE d.run_id = r.id AND d.state = 'uncertain')
    AND NOT EXISTS (SELECT 1 FROM workflow_publish_handoffs h WHERE h.run_id = r.id AND h.outcome = 'pending')
    AND NOT (${pendingForemanPublication})
    AND NOT EXISTS (${repositoryCleanupForRun})`;
const retentionEligibleRuns = `FROM workflow_runs r WHERE ${retentionEligibility}`;

// Only terminal runs reach retention. Older archives left session actions
// waiting even though the fleet observer excludes terminal runs. A waiting
// repository reader has no action snapshot and must still hold its claim.
const unsettledRetentionAttempt = `a.state IN ('queued','running','retry_wait','waiting')
  AND (a.state != 'waiting' OR a.session_action_snapshot_json IS NULL)`;

// A Local Inspector attempt whose provider returned a response. The repository workload's
// `persona_returned` event is recorded before the reply is judged, so a malformed verdict, a
// verdict without a verified repository query, an audit failure or an interruption after the
// return all still read as an execution. A succeeded model call is the older witness of the
// same fact. A launch that failed or was interrupted before the provider returned has neither.
const inspectorReviewReturned = `EXISTS (
  SELECT 1 FROM workflow_llm_calls l WHERE l.submission_id = a.submission_id
    AND l.node_attempt_id = a.id AND l.purpose = 'inspector_review'
    AND (l.state = 'succeeded' OR EXISTS (
      SELECT 1 FROM workflow_repository_events e WHERE e.workload_id = l.id AND e.kind = 'persona_returned'
    ))
)`;

// An Inspector review that returned spends its claim even if processing that result fails.
const countedCheckRun = `(
  a.state NOT IN ('error', 'cancelled') OR a.check_run_slot = 'coderabbit'
  OR (a.check_run_slot = 'inspector' AND ${inspectorReviewReturned})
)`;

type LocalReviewOwner = Pick<WorkflowRun, "id" | "startedAt">;

function newestReviewOwnerFirst(a: LocalReviewOwner, b: LocalReviewOwner): number {
  return b.startedAt - a.startedAt || b.id.localeCompare(a.id);
}

function pinnedReviewPr(run: WorkflowRun): string | null {
  return workflowInspectorGate({ status: run.status, phase: run.currentPhase, gateState: run.gateState })?.prKey
    ?? (run.status === "cancelled" ? run.inspectorPrKey : null);
}

export const WORKFLOW_RETENTION_BATCH_SIZE = 100;
// Submission contexts are capped at intake, but a run can have many of them.
const RETENTION_SUBMISSIONS_PER_STEP = 4;
// Bound both decoding and mutation independently of current intake limits.
const RETENTION_EVIDENCE_PAGE = 64;
const RETENTION_ROWS_PER_STEP = 512;

export type ShippingGate = Pick<WorkflowInspectorGateState, "prKey" | "enteredAt" | "waitReason">;

/**
 * Later rounds allow two consecutive refinements after their initial evidence packet.
 * Round 1 doubles the total attempts, including that initial packet: six attempts means
 * five refinements. It has more gaps to close before later rounds can inherit the evidence.
 * The final allowed refinement is captured normally, then unresolved gaps go to review.
 */
const EVIDENCE_PREFLIGHT_REFINEMENT_LIMIT = 2;

function evidencePreflightRefinementLimit(round: number): number {
  return round === 1
    ? (EVIDENCE_PREFLIGHT_REFINEMENT_LIMIT + 1) * 2 - 1
    : EVIDENCE_PREFLIGHT_REFINEMENT_LIMIT;
}

export type RunCursor = { updatedAt: number; id: string };

/**
 * The one projection from graph nodes to Library asset identities.
 *
 * Both summary halves call this same helper so draft and published cannot quietly disagree
 * about how a node names its source. Sets remove repeated use of one asset while preserving
 * graph order; the output stays bounded by the graph's node ceiling.
 */
function workflowAssetReferenceSet(
  graph: WorkflowDefinition["draft"] | WorkflowVersion["graph"],
): WorkflowAssetReferenceSet {
  const personaIds = new Set<string>();
  const sessionActionIds = new Set<string>();
  for (const node of graph.nodes) {
    if (node.kind === "persona") {
      personaIds.add("persona" in node ? node.persona.sourcePersonaId : node.personaId);
    } else if (node.kind === "session_action") {
      sessionActionIds.add("action" in node
        ? node.action.sourceSessionActionId
        : node.sessionActionId);
    }
  }
  return { personaIds: [...personaIds], sessionActionIds: [...sessionActionIds] };
}

// Recovery, publication and mutation observers only need these lifecycle fields.
const WorkflowRunMetadataRowSchema = z.object({
  id: nonempty,
  binding_id: nonempty,
  workflow_version_id: nonempty,
  status: WorkflowRunStatusSchema,
  current_phase: text,
  max_repair_rounds: integer.min(WORKFLOW_LIMITS.repairRoundsMin).max(WORKFLOW_LIMITS.repairRoundsMax),
  trigger_source: WorkflowTriggerSourceSchema,
  gate_state_json: nullableText,
  started_at: integer,
  updated_at: integer,
});
const GateOwnerRowSchema = WorkflowRunMetadataRowSchema.omit({ gate_state_json: true });
const gateOwnerColumns = Object.keys(GateOwnerRowSchema.shape).map(column => `r.${column}`).join(", ");
const latestSubmissionClause = "FROM workflow_submissions WHERE run_id = ? ORDER BY round DESC, segment DESC LIMIT 1";
const runMetadataColumns = Object.keys(WorkflowRunMetadataRowSchema.shape).map(column => `r.${column}`).join(", ");

/**
 * A run's current round: the highest round among its submissions, 0 with none. The one rule
 * behind a run summary's `round` and `WorkflowStore.currentRound`, so the two cannot disagree.
 */
function currentRoundSql(runId: string): string {
  return `COALESCE((SELECT MAX(s.round) FROM workflow_submissions s WHERE s.run_id = ${runId}), 0)`;
}

// A summary intentionally selects no submission evidence or context. The newest submission
// contributes only its identity and segment; attempts for the bounded result set are loaded
// in one follow-up query instead of three reads per run.
const WORKFLOW_RUN_SUMMARY_SELECT = `
  SELECT ${runMetadataColumns}, b.note_key, b.session_id, b.session_name,
         b.state AS binding_state,
         v.completion_policy_json AS recovery_completion_policy,
         ls.mode AS latest_submission_mode, ls.status AS latest_submission_status,
         ls.trigger_source AS latest_trigger_source, ls.trigger_key AS latest_trigger_key,
         ls.continuation_node_attempt_id AS latest_continuation_node_attempt_id,
         EXISTS (SELECT 1 FROM workflow_runs other WHERE other.binding_id = r.binding_id
           AND other.id != r.id AND other.status NOT IN ('completed', 'cancelled', 'failed'))
           AS binding_has_other_run,
         -- The run's repository, RESOLVED: a secondary repository's own root, or the
         -- session's root for the binding that follows its cwd. Resolved in SQL so no
         -- reader has to know that '' means "ask the session", and so a run whose session
         -- has gone still names the repository it reviewed.
         COALESCE(NULLIF(b.repo_root, ''), b.session_repo_root) AS run_repo_root,
         (SELECT MAX(a.sequence) FROM workflow_run_intent_adoptions a WHERE a.run_id = r.id)
           AS intent_adoption_sequence,
         CASE WHEN r.status = 'completed' THEN ${runPublishedPrKeySql("r")} ELSE NULL END
           AS published_pr_key,
         d.id AS workflow_id, d.name AS workflow_name, v.version AS workflow_version,
         ${currentRoundSql("r.id")} AS current_round,
         ls.id AS latest_submission_id,
         COALESCE(ls.segment, 0) AS latest_segment,
         CASE WHEN EXISTS (
           SELECT 1 FROM workflow_submissions s
            WHERE s.run_id = r.id AND s.mode = 'inspector_only'
         ) THEN 1 ELSE 0 END AS bypassed_persona_review,
         (SELECT COUNT(*) FROM workflow_deliveries wd
           WHERE wd.run_id = r.id AND wd.state = 'uncertain') AS uncertain_delivery_count,
         (SELECT COUNT(*) FROM workflow_deliveries wd
           WHERE wd.run_id = r.id AND wd.state = 'refused') AS refused_delivery_count,
         c.source_kind AS claim_kind, c.source_id AS claim_source_id,
         c.created_at AS claim_created_at,
         -- Whether a round parked in waiting_for_session picks itself back up. Aliased
         -- to distinguish the version policy from the binding delivery mode.
         --
         -- Read off the pinned VERSION and the binding, which is exactly the pair
         -- resumableRun consults before it resumes anything - so a surface reading these
         -- cannot promise an automatic resumption the observer will not perform. Both are
         -- already in scope on the existing joins; neither costs a new one.
         v.resumption_policy AS version_resumption_policy,
         b.delivery_mode AS binding_delivery_mode
    FROM workflow_runs r
    JOIN workflow_bindings b ON b.id = r.binding_id
    LEFT JOIN workflow_versions v ON v.id = r.workflow_version_id
    LEFT JOIN workflow_definitions d ON d.id = v.workflow_id
    LEFT JOIN workflow_submissions ls ON ls.id = (
      SELECT newest.id FROM workflow_submissions newest
       WHERE newest.run_id = r.id
       ORDER BY newest.round DESC, newest.segment DESC
       LIMIT 1
    )
    -- Display provenance for a run an external orchestrator started, matched on the RUN's own
    -- trigger source and never on the binding merely having a claim: a claimed binding stays
    -- usable by the manual and Foreman paths, so a later run on it is genuinely not the
    -- external one, and reading provenance off the binding alone would put somebody else's
    -- name on an operator's own run. A join rather than a lookup per run because these
    -- summaries are folded for the whole fleet on every change; claims are unique per binding,
    -- so at most one row joins. The opaque idempotency key is deliberately not selected - it
    -- never leaves the store.
    LEFT JOIN workflow_binding_claims c
           ON c.binding_id = r.binding_id AND c.source_kind = r.trigger_source`;

export function encodeWorkflowRunCursor(cursor: RunCursor): string {
  return Buffer.from(JSON.stringify([cursor.updatedAt, cursor.id]), "utf8").toString("base64url");
}

export function decodeWorkflowRunCursor(raw: string): RunCursor | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (
      !Array.isArray(value)
      || value.length !== 2
      || !Number.isSafeInteger(value[0])
      || Number(value[0]) < 0
      || typeof value[1] !== "string"
      || value[1].length === 0
      || value[1].length > 500
    ) return null;
    return { updatedAt: value[0] as number, id: value[1] };
  } catch {
    return null;
  }
}

/**
 * The gate a run holds, read through the one lifecycle decoder rather than by re-parsing the
 * column here. The manager asked the same question with its own copy of this function, and
 * the copies could not both learn that a round-limit block now carries the gate along with
 * the budget.
 */
function inspectorGateState(run: WorkflowRunMetadata): WorkflowInspectorGateState | null {
  return workflowInspectorGate(runLifecycleRecord(run));
}

function runLifecycleRecord(run: WorkflowRunMetadata): {
  status: WorkflowRun["status"];
  phase: string;
  gateState: WorkflowJson | null;
} {
  return { status: run.status, phase: run.currentPhase, gateState: run.gateState };
}

/**
 * Refuse a lifecycle triple no reader could recover from, before SQLite is touched.
 *
 * Throws rather than normalises, and throws rather than returning a refusal the caller can
 * ignore: every writer is in this repository, the suite exercises each of them, and a
 * combination that reaches here is a bug at the call site rather than a state some operator
 * produced. Silently rewriting it would persist a run its author did not mean, in a phase
 * nobody would think to look for.
 */
/**
 * The lifecycle table refused a state a writer tried to persist. Typed so a caller can turn
 * exactly this rejection into a refusal and let every other store failure (disk, constraint,
 * corruption) reach the server error handler as the server fault it is.
 */
export class WorkflowRunLifecycleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowRunLifecycleError";
  }
}

function assertRunLifecycle(
  id: string,
  status: WorkflowRun["status"],
  phase: string,
  gateState: WorkflowJson | null,
): void {
  const violation = workflowRunLifecycleViolation({ status, phase, gateState });
  if (violation) {
    throw new WorkflowRunLifecycleError(`Workflow run ${id} cannot be persisted as ${status}/${phase}: ${violation}`);
  }
}

function compactGate(run: WorkflowRunMetadata, gate: WorkflowInspectorGateState | null): WorkflowGateSummary {
  if (!gate) return "none";
  if (run.status === "completed") return gate.waivedHeadSha ? "waived" : "clean";
  if (run.status === "blocked") return "blocked";
  if (
    run.status === "waiting_for_pr"
    || gate.waitReason === "missing_pr"
    || gate.waitReason === "unadopted_pr"
  ) return "waiting_pr";
  if (run.status === "waiting_for_new_head" || gate.waitReason === "findings") return "findings";
  return "waiting_inspector";
}

/**
 * Display provenance off the claim columns `WORKFLOW_RUN_SUMMARY_SELECT` joins in, or null.
 *
 * Validated rather than cast, and NULL-tolerant on every column, because the join is a LEFT
 * one: the ordinary case is three nulls, and a `source_kind` this build has never heard of is
 * a newer daemon's row read by an older browser. Both land on "no provenance", which is the
 * same thing a run nobody claimed shows, rather than on a chip naming a kind nothing can
 * render.
 */
function externalSourceFromRow(row: Record<string, unknown>): WorkflowExternalSource | null {
  const kind = WorkflowExternalSourceKindSchema.safeParse(row.claim_kind);
  const sourceId = row.claim_source_id;
  const createdAt = Number(row.claim_created_at);
  if (!kind.success || typeof sourceId !== "string") return null;
  if (!Number.isSafeInteger(createdAt)) return null;
  return { kind: kind.data, sourceId, createdAt };
}

export const WORKFLOW_TABLES = [
  "persona_builtin_overrides",
  "personas",
  "session_actions",
  "builtin_session_action_overrides",
  "workflow_commands",
  "workflow_command_overrides",
  "workflow_builtin_round_limits",
  "workflow_definitions",
  "workflow_versions",
  "workflow_publish_requests",
  "workflow_bindings",
  "workflow_expired_submission_receipts",
  "workflow_expired_review_owners",
  "workflow_runs",
  "workflow_recovery_notes",
  "workflow_submissions",
  "workflow_repository_artifacts",
  "workflow_repository_manifest_objects",
  "workflow_repository_digest_removals",
  "workflow_repository_removal_files",
  "workflow_repository_snapshot_claims",
  "workflow_node_attempts",
  "workflow_command_artifact_reservations",
  "workflow_command_artifacts",
  "workflow_edge_receipts",
  "workflow_deliveries",
  "workflow_llm_calls",
  "workflow_repository_workloads",
  "workflow_repository_local_owners",
  "workflow_repository_events",
  "workflow_repository_queries",
  "workflow_repository_handles",
  "workflow_events",
  "workflow_submission_readiness_overrides",
  "workflow_binding_claims",
  "workflow_evidence_owners",
  "workflow_evidence_scope_generations",
  "workflow_evidence_staging",
  "workflow_evidence_coverage_staging",
  "workflow_evidence_reservations",
  "workflow_submission_images",
  "workflow_submission_evidence_coverage",
  "workflow_submission_text_artifacts",
  "workflow_image_cleanup",
  "workflow_inspector_operations",
  "workflow_inspector_units",
] as const;

export class WorkflowRowError extends Error {
  constructor(
    readonly table: (typeof WORKFLOW_TABLES)[number],
    readonly rowId: string,
    detail: string,
  ) {
    super(`${table} row ${rowId}: ${detail}`);
    this.name = "WorkflowRowError";
  }
}

function rowId(value: unknown): string {
  if (value && typeof value === "object") {
    if ("id" in value) return String(value.id);
    // The claim table is keyed by its opaque source key rather than a surrogate id.
    if ("source_key" in value) return String(value.source_key);
  }
  return "(unknown)";
}

// The schema's INPUT is stated as `unknown` because that is what a row read out of SQLite
// is. Leaving it to inference makes `T` bind to a schema's input shape wherever one differs
// from its output - which is every schema carrying `.optional().default(...)` for a column
// added by a migration - and the parsed row then reads as though those columns might be
// absent after they have already been defaulted.
function parseShape<T>(
  table: (typeof WORKFLOW_TABLES)[number],
  schema: z.ZodType<T, unknown>,
  value: unknown,
): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new WorkflowRowError(table, rowId(value), parsed.error.message);
}

function parseJson<T>(
  table: (typeof WORKFLOW_TABLES)[number],
  id: string | number,
  column: string,
  raw: string,
  schema: z.ZodType<T>,
  maxBytes: number = WORKFLOW_LIMITS.graphJsonBytes,
): T {
  if (utf8.encode(raw).byteLength > maxBytes) {
    throw new WorkflowRowError(table, String(id), `${column} exceeds ${maxBytes} UTF-8 bytes`);
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new WorkflowRowError(table, String(id), `${column} is not valid JSON`);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new WorkflowRowError(table, String(id), `${column}: ${parsed.error.message}`);
  }
  return parsed.data;
}

function parseNullableJson<T>(
  table: (typeof WORKFLOW_TABLES)[number],
  id: string,
  column: string,
  raw: string | null,
  schema: z.ZodType<T>,
  maxBytes?: number,
): T | null {
  return raw === null ? null : parseJson(table, id, column, raw, schema, maxBytes);
}

/**
 * Read a run's frozen review basis, saying WHICH of the three states it is in.
 *
 * Tolerant on purpose, and only here. Every other JSON column on this row throws through
 * `parseNullableJson`, which `getRun` catches by returning null - so a single damaged byte in
 * a snapshot would make the whole RUN disappear from every listing, leaving an operator with
 * a workflow that stopped and nothing at all to look at. That is a worse answer than the
 * problem it guards.
 *
 * It is emphatically NOT lenience about the intent itself. An unreadable payload is reported
 * as `unreadable`, which capture refuses; what survives is the run's identity, status and
 * phase, so the failure is diagnosable instead of invisible. Only a genuinely absent column
 * reads as `never_frozen`, and only that one takes the live-read path.
 *
 * Criteria are read here too because they are the other half of the same basis: criteria that
 * cannot be parsed cannot be reused, and treating them as merely absent would recompact the
 * run on every submission for ever - the write-once column can never be overwritten to settle
 * it.
 */
function readRunIntent(
  id: string,
  intentJson: string | null,
  criteriaJson: string | null,
): Pick<WorkflowRun, "intent" | "intentState" | "criteria"> {
  const read = <T>(column: string, raw: string, schema: z.ZodType<T>): T | undefined => {
    try {
      return parseJson(
        "workflow_runs",
        id,
        column,
        raw,
        schema,
        WORKFLOW_EXECUTION_LIMITS.contextJsonBytes,
      );
    } catch (error) {
      diagnose(error);
      return undefined;
    }
  };
  if (intentJson === null) {
    /*
     * No ask AND no criteria is the pre-migration row. No ask WITH criteria is not.
     *
     * A genuine legacy run has neither column: nothing ever wrote criteria for it, because the
     * legacy path compacts per submission and only a frozen run has a criteria set at all. So a
     * row carrying criteria beside a null intent did not come from an upgrade - it came from a
     * partial restore, or from two rows mixed together - and reading it as legacy would hand a
     * corrupted run to the mutable live Goal, which is the failure this mechanism exists to
     * remove. Dropping the stray payload and proceeding is not better: it is the same live-read
     * outcome, reached quietly.
     */
    if (criteriaJson !== null) {
      diagnose(new WorkflowRowError(
        "workflow_runs",
        id,
        "run_criteria_json is present with no intent_json, which no upgrade produces",
      ));
      return { intent: null, intentState: "unreadable", criteria: null };
    }
    return { intent: null, intentState: "never_frozen", criteria: null };
  }
  const intent = read("intent_json", intentJson, WorkflowRunIntentSnapshotSchema);
  if (!intent) return { intent: null, intentState: "unreadable", criteria: null };
  /*
   * Recomputed on the way out as well as derived on the way in.
   *
   * Deriving on write covers rows this build wrote. It says nothing about a row an older build
   * wrote from a caller-supplied fingerprint, or one a partial write left half-updated, and
   * those are exactly the rows whose stored identity would be a lie. Recomputing costs one
   * hash of already-loaded fields and makes the fingerprint a CHECKED fact rather than a
   * remembered one - which is what the criteria comparison below needs it to be.
   */
  if (workflowRunIntentFingerprint(intent) !== intent.fingerprint) {
    diagnose(new WorkflowRowError(
      "workflow_runs",
      id,
      "intent_json: the stored fingerprint does not identify the intent fields beside it",
    ));
    return { intent: null, intentState: "unreadable", criteria: null };
  }
  const criteria = criteriaJson === null
    ? null
    : read("run_criteria_json", criteriaJson, WorkflowRunCriteriaSchema);
  if (criteria === undefined) {
    return { intent, intentState: "unreadable", criteria: null };
  }
  /*
   * The two columns are read separately, so their RELATIONSHIP has to be checked here.
   *
   * A criteria payload that parses perfectly can still have been distilled from different
   * intent - a partial write, a restore that mixed rows, a hand edit. Reuse deliberately makes
   * no fingerprint comparison of its own, because frozen intent cannot move and comparing the
   * CAPTURED context against it would only add a way for an injected read to fall back to
   * recompaction. That reasoning holds exactly as far as the two stored halves agreeing, which
   * is this check and nowhere else.
   *
   * Mismatch is `unreadable` rather than a recompaction: criteria that do not belong to this
   * run's ask are not a missing value to be recomputed, they are evidence the row is wrong, and
   * a run whose frozen basis is wrong has no honest basis to review against.
   */
  if (criteria && criteria.intentFingerprint !== intent.fingerprint) {
    diagnose(new WorkflowRowError(
      "workflow_runs",
      id,
      "run_criteria_json: criteria were distilled from different intent than intent_json holds",
    ));
    return { intent, intentState: "unreadable", criteria: null };
  }
  return { intent, intentState: "frozen", criteria };
}

/**
 * Read the freeze-time verdict, or null for a run nobody classified.
 *
 * Tolerant like `readRunIntent` above and for its reason, not as a general relaxation of this
 * row's strictness: every other column here throws through `parseNullableJson`, which `getRun`
 * turns into a null run, so one damaged byte would take the whole run out of every listing.
 * Paying that for a diagnostic badge would be absurd - the operator would lose the run in
 * order to be told something about it - so an unreadable verdict is reported to the log and
 * read as "not classified", which is what a null column already means.
 */
function readRunIntentProvenance(
  id: string,
  raw: string | null,
): WorkflowRunIntentProvenance | null {
  if (raw === null) return null;
  try {
    return parseJson(
      "workflow_runs",
      id,
      "intent_provenance_json",
      raw,
      WorkflowRunIntentProvenanceSchema,
    );
  } catch (error) {
    diagnose(error);
    return null;
  }
}

/**
 * Validate the frozen intent on the way IN, not only on the way out.
 *
 * A snapshot that parses on read and not on write would be a run whose review intent silently
 * reverts to the live Goal the first time it is captured - the failure this whole column
 * exists to remove, arrived at through a bounding mistake rather than a hook. Failing the
 * insert instead makes an over-long goal or decision list a loud, immediate error at the one
 * moment a human is watching a run start.
 */
/**
 * Serialize for a WRITE-ONCE column, refusing anything the read path could not load back.
 *
 * `parseJson` rejects a payload over `contextJsonBytes`, and both of these columns are set
 * once and never rewritten - so a row that is valid by schema and too large by bytes is
 * written successfully, read back as `unreadable`, and blocks its run for good with no path
 * that can repair it. The schemas genuinely permit it: 200 decisions at 16,000 characters each
 * for text and rationale is 6.4M against a 2M ceiling.
 *
 * Bounding at capture is not enough, for the reason every other invariant here moved to this
 * boundary: it leaves the rule with the caller, and the column is what has to live with the
 * consequence. Throwing costs a caller a loud failure at the one moment a human is watching a
 * run start, instead of a silent one that surfaces rounds later as a run nobody can unstick.
 */
function durableRunJson(id: string, column: string, value: unknown): string {
  const payload = JSON.stringify(value);
  const bytes = utf8.encode(payload).byteLength;
  if (bytes > WORKFLOW_EXECUTION_LIMITS.contextJsonBytes) {
    throw new WorkflowRowError(
      "workflow_runs",
      id,
      `${column} would be ${bytes} UTF-8 bytes, over the `
        + `${WORKFLOW_EXECUTION_LIMITS.contextJsonBytes} the read path can load back`,
    );
  }
  return payload;
}

/**
 * Serialize the freeze-time verdict, refusing a payload this build could not read back.
 *
 * Classified HERE rather than by the caller, from the same snapshot the row is about to hold,
 * so a verdict and the ask it describes cannot come from two different reads of the Goal. The
 * two run-creating paths call this beside `frozenIntentJson` inside one transaction: a run
 * that existed without a verdict would falsify the only thing this instrument claims.
 */
function intentProvenanceJson(
  id: string,
  intent: WorkflowRunIntentInput,
  now: number,
): { json: string; provenance: WorkflowRunIntentProvenance } {
  const provenance = classifyWorkflowGoalProvenance({
    rawGoal: intent.rawGoal,
    intentSource: intent.intentSource,
    now,
  });
  return {
    json: durableRunJson(
      id,
      "intent_provenance_json",
      WorkflowRunIntentProvenanceSchema.parse(provenance),
    ),
    provenance,
  };
}

/**
 * Whether a snapshot could be stored and read back as a run's intent: the check an intent
 * adoption makes before the intent change's transaction opens, so a snapshot over the read path's
 * budget leaves that run behind instead of refusing the operator's change.
 */
export function storableRunIntent(id: string, intent: WorkflowRunIntentInput): boolean {
  try {
    frozenIntentJson(id, intent);
    return true;
  } catch (error) {
    diagnose(error);
    return false;
  }
}

function frozenIntentJson(id: string, intent: WorkflowRunIntentInput): string {
  // DERIVED here, never accepted from the caller. The fingerprint identifies the intent
  // fields beside it, so a supplied one is a second copy of a fact the snapshot already
  // holds - and a second copy can disagree. It has to be able to disagree for the disagreement
  // to matter: the criteria-provenance check compares a run's stored criteria against this
  // value, so an unverified fingerprint quietly weakens the check meant to catch criteria
  // distilled from another ask.
  return durableRunJson(
    id,
    "intent_json",
    WorkflowRunIntentSnapshotSchema.parse(freezeWorkflowRunIntent(intent)),
  );
}

/**
 * A stored resumption policy, or the honest answer for a row that has none.
 *
 * NULL means "written before this column existed" and reads as `manual`, which preserves a
 * published version exactly (see `LEGACY_WORKFLOW_RESUMPTION_POLICY`). A NON-null value this
 * build cannot read is treated the same way, and deliberately not as a nearest match: the
 * only thing `auto` does is start work unattended, so the safe reading of "a newer build
 * wrote something here" is the one that does nothing until a human looks.
 */
function readResumptionPolicy(raw: string | null): WorkflowResumptionPolicy {
  return (WORKFLOW_RESUMPTION_POLICIES as readonly string[]).includes(raw ?? "")
    ? (raw as WorkflowResumptionPolicy)
    : LEGACY_WORKFLOW_RESUMPTION_POLICY;
}

/** Historical rows have no policy and resolve to the only non-enforcing posture. */
function readEvidenceReadinessPolicy(raw: string | null): WorkflowEvidenceReadinessPolicy {
  if (raw === null) return DEFAULT_WORKFLOW_EVIDENCE_READINESS_POLICY;
  if ((WORKFLOW_EVIDENCE_READINESS_POLICIES as readonly string[]).includes(raw)) {
    return raw as WorkflowEvidenceReadinessPolicy;
  }
  throw new TypeError(`Unknown workflow evidence readiness policy: ${raw}`);
}

/**
 * A binding's delivery mode, read off a summary join rather than a parsed binding row.
 *
 * `preview` is the unreadable-value answer for the reason `manual` is above: Preview is the
 * posture that never types, so a value this build cannot read degrades to the one that
 * cannot act on a pane it does not understand. The column is `NOT NULL` and
 * `parseWorkflowBindingRow` reads it strictly, so this only ever fires on a value written by
 * a newer build.
 */
function readDeliveryMode(raw: unknown): WorkflowDeliveryMode {
  return typeof raw === "string" && (WORKFLOW_DELIVERY_MODES as readonly string[]).includes(raw)
    ? (raw as WorkflowDeliveryMode)
    : "preview";
}

import { PERSONA_REPOSITORY_ACCESS_MODES } from "@shared/workflow.ts";

const PersonaRowSchema = z.object({
  repository_access: z.enum(PERSONA_REPOSITORY_ACCESS_MODES).default("none"),
  id: nonempty,
  name: nonempty.max(WORKFLOW_LIMITS.personaName),
  normalized_name: nonempty,
  description: text.max(WORKFLOW_LIMITS.personaDescription),
  guidance_md: text,
  // Deliberately free text on READ. A newer build may have written a runner id this build
  // does not implement; Persona execution degrades through resolveLlmRunner and reports it.
  runner_id: nullableText,
  model_id: nullableText,
  revision: positive,
  archived_at: nullableInteger,
  created_at: integer,
  updated_at: integer,
  /**
   * Optional on the SHAPE, unlike every other column, because a database written by a build
   * that predates the column has no key here at all - `SELECT *` simply does not return one.
   * The blob's own contents are validated separately, and tolerantly.
   */
  import_provenance_json: nullableText.optional(),
  /** Optional on the shape for the same reason: a pre-effort database returns no key. */
  effort: nullableText.optional(),
});

/** A stored effort, or null for absent and for a level this build does not know. */
function readPersonaEffort(value: string | null | undefined): ThinkingLevel | null {
  return (THINKING_LEVELS as readonly string[]).includes(value ?? "") ? value as ThinkingLevel : null;
}

/** An attempt's or call's effort as a spread: absent stays absent, like every pre-effort row. */
function withEffort(value: string | null | undefined): { effort?: ThinkingLevel } {
  const effort = readPersonaEffort(value);
  return effort ? { effort } : {};
}

/**
 * The provenance blob, or null - and null for a blob this build cannot read.
 *
 * The `runner_id` discipline rather than the `completion_kind` one, and for the same reason
 * spelled the other way round: an unreadable provenance record costs an operator a badge,
 * while failing the row over it would remove a working reviewer from the catalog, from every
 * draft that names it, and from Publish. Reported so a malformed write is not silent, and the
 * Persona is served either way.
 */
function readPersonaProvenance(id: string, raw: string | null | undefined): PersonaProvenance | null {
  if (raw === null || raw === undefined) return null;
  if (utf8.encode(raw).byteLength > WORKFLOW_LIMITS.personaProvenanceJsonBytes) {
    diagnose(new WorkflowRowError("personas", id, "import_provenance_json exceeds its byte limit"));
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    diagnose(new WorkflowRowError("personas", id, "import_provenance_json is not valid JSON"));
    return null;
  }
  const parsed = PersonaProvenanceSchema.safeParse(value);
  if (!parsed.success) {
    diagnose(new WorkflowRowError("personas", id, "import_provenance_json is not a provenance record"));
    return null;
  }
  return parsed.data;
}

/**
 * The blob as it is written, validated on the way OUT as well as on the way in.
 *
 * A write that cannot be read back is the one failure mode this column has: the row would keep
 * a working Persona and silently lose its badge, and the reader above - which degrades rather
 * than throws - would never say why. So the writer refuses instead, and the caller's request
 * fails while the stored row is still whatever it was.
 */
function serializePersonaProvenance(provenance: PersonaProvenance | null): string | null {
  if (provenance === null) return null;
  const raw = JSON.stringify(PersonaProvenanceSchema.parse(provenance));
  if (utf8.encode(raw).byteLength > WORKFLOW_LIMITS.personaProvenanceJsonBytes) {
    throw new Error("Persona provenance exceeds its stored byte limit");
  }
  return raw;
}

export function parsePersonaRow(value: unknown): Persona {
  const row = parseShape("personas", PersonaRowSchema, value);
  if (utf8.encode(row.guidance_md).byteLength > WORKFLOW_LIMITS.personaGuidanceBytes) {
    throw new WorkflowRowError("personas", row.id, "guidance_md exceeds the Persona byte limit");
  }
  if (row.guidance_md.trim().length === 0) {
    throw new WorkflowRowError("personas", row.id, "guidance_md is empty");
  }
  return {
    id: row.id,
    name: row.name,
    normalizedName: row.normalized_name,
    description: row.description,
    guidanceMarkdown: row.guidance_md,
    // Runtime may hold an unknown id from a newer build. The wire type stays the declared
    // runner union; Persona resolution is the tolerant boundary that reports the fallback.
    runner: row.runner_id as LlmRunnerId | null,
    model: row.model_id,
    effort: readPersonaEffort(row.effort),
    repositoryAccess: row.repository_access,
    repositoryAccessRevision: row.revision,
    revision: row.revision,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    provenance: readPersonaProvenance(row.id, row.import_provenance_json),
    // A row is operator data by construction: built-ins are never written to this table.
    builtin: false,
  };
}

const SessionActionRowSchema = z.object({
  id: nonempty,
  name: nonempty.max(WORKFLOW_LIMITS.sessionActionName),
  normalized_name: nonempty,
  description: text.max(WORKFLOW_LIMITS.sessionActionDescription),
  prompt_md: text,
  required_skill_id: nullableText,
  /**
   * STRICT on read, unlike `personas.runner_id` beside it, and the asymmetry is the point.
   * An unreadable runner degrades to the app-wide default and reports the fallback - the
   * review still happens, just on another model. An unreadable completion kind has no safe
   * fallback: reading a newer build's stricter adapter as `session_turn` would let an action
   * complete on a settled idle turn when the version it belongs to demanded durable proof.
   */
  completion_kind: z.enum(SESSION_ACTION_COMPLETION_KINDS),
  revision: positive,
  archived_at: nullableInteger,
  created_at: integer,
  updated_at: integer,
});

export function parseSessionActionRow(value: unknown): SessionAction {
  const row = parseShape("session_actions", SessionActionRowSchema, value);
  // The READ bound, which is looser than the authoring one on purpose: a row written before
  // the prompt ceiling was tied to the deliverable packet budget stays visible and editable
  // rather than becoming a row nobody can read in order to shorten. It still cannot be
  // published - the snapshot schema holds it to `sessionActionPromptBytes`.
  if (utf8.encode(row.prompt_md).byteLength > WORKFLOW_LIMITS.sessionActionPromptReadBytes) {
    throw new WorkflowRowError("session_actions", row.id, "prompt_md exceeds the prompt byte limit");
  }
  if (row.prompt_md.trim().length === 0) {
    throw new WorkflowRowError("session_actions", row.id, "prompt_md is empty");
  }
  const skill = row.required_skill_id;
  if (skill !== null && !SessionActionSkillIdSchema.safeParse(skill).success) {
    throw new WorkflowRowError("session_actions", row.id, "required_skill_id is not a catalog id");
  }
  return {
    id: row.id,
    name: row.name,
    normalizedName: row.normalized_name,
    description: row.description,
    promptMarkdown: row.prompt_md,
    requiredSkillId: skill,
    completion: { kind: row.completion_kind },
    revision: row.revision,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    // A row is operator data by construction: built-ins are never written to this table.
    builtin: false,
  };
}

/**
 * The stored argv, held to the SAME bounds the write path enforces.
 *
 * Re-validated on read rather than trusted, because these bytes are executed: an argv that
 * reached the column by any route other than the update schema - a downgrade, a hand-edited
 * row - must fail its row rather than reach a spawn.
 */
const CommandArgvJsonSchema = WorkflowCommandArgvSchema;

/**
 * A ceiling on the stored JSON blob, derived from the argv bounds rather than chosen.
 *
 * `checkCommandLength` rather than `checkCommandArgs * checkCommandArg`, because the joined
 * bound is the binding one: whatever the per-argument ceiling allows, the schema refuses an argv
 * whose arguments and separators exceed 4,000 characters together.
 *
 * Multiplied by `JSON_UTF8_MAX_BYTES_PER_CHAR` for the reason the route's body limit is: that
 * ceiling counts CHARACTERS and this one counts BYTES, and a bound that conflated them would
 * fail a row holding an argv the write path had just accepted - the read would report the
 * operator's own configured command as unreadable, and the gate would silently skip.
 *
 * Its job is to stop one malformed row from making every later read expensive, not to be the
 * real bound - the schema above is.
 */
const COMMAND_ARGV_JSON_BYTES =
  WORKFLOW_LIMITS.checkCommandLength * JSON_UTF8_MAX_BYTES_PER_CHAR
  + WORKFLOW_LIMITS.checkCommandArgs * 8;

const WorkflowCommandRowSchema = z.object({
  slot: z.enum(WORKFLOW_CHECK_SLOTS),
  default_command_json: nullableText,
  inspector_severity: z.enum(INSPECTOR_SEVERITIES).nullish().catch(null),
  /*
   * Deliberately UNTYPED in the row schema, and read by `readCommandMaxRuns` instead.
   *
   * The same field-level tolerance `default_command_json` gets from `readCommandArgv`, for
   * the same reason: a slot whose budget is unreadable must still project the command an
   * operator configured, so they can see it and repair it. Bounding the column here would
   * make a database mid-upgrade (no column at all) or one hand-edited to `0` degrade the
   * WHOLE slot to "Not configured", hiding a command that is perfectly good.
   */
  max_runs: z.unknown().optional(),
  timeout_ms: z.unknown().optional(),
  on_unavailable: z.unknown().optional(),
  on_budget_exhausted: z.unknown().optional(),
  revision: positive,
  created_at: integer,
  updated_at: integer,
});

const WorkflowCommandOverrideRowSchema = z.object({
  slot: z.enum(WORKFLOW_CHECK_SLOTS),
  repo_root: nonempty.max(WORKFLOW_LIMITS.checkRepoRoot),
  command_json: nonempty,
  created_at: integer,
  updated_at: integer,
});
type WorkflowCommandOverrideRow = z.infer<typeof WorkflowCommandOverrideRowSchema>;

/**
 * An argv column, or null when this build cannot read what is in it.
 *
 * Degrades the FIELD rather than the row, and that asymmetry is load-bearing. The slot row
 * also carries the `revision` every write compares against, so failing it whole would report
 * revision 1 for a row sitting at revision 5 - and the slot would become permanently
 * unwritable, every compare-and-swap refused as stale against a number no caller could ever
 * learn. An unreadable command instead reads as "not configured", which SKIPS, and the next
 * save repairs it. That is the recovery the per-slot degrade exists to enable.
 */
function readCommandArgv(
  table: (typeof WORKFLOW_TABLES)[number],
  id: string,
  column: string,
  raw: string | null,
  schema = CommandArgvJsonSchema,
): string[] | null {
  if (raw === null) return null;
  try {
    return parseJson(table, id, column, raw, schema, COMMAND_ARGV_JSON_BYTES);
  } catch (error) {
    diagnose(error);
    return null;
  }
}

/**
 * A Command's per-run execution budget, or the default when the column cannot supply one.
 *
 * Answers all four absences with one rule - the column missing on a database mid-upgrade, a
 * NULL, a non-number, and a number outside the range the write path enforces. The last is a
 * clamp rather than a rejection because both directions have a safe reading: `0` or a
 * negative means "never run", which this catalog expresses by leaving the slot unconfigured
 * and must not silently become a permanently dead gate, and a number above the ceiling means
 * "always run", which the ceiling already is.
 */
function readCommandMaxRuns(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return WORKFLOW_COMMAND_DEFAULT_MAX_RUNS;
  return Math.min(
    Math.max(Math.round(raw), WORKFLOW_LIMITS.commandMaxRunsMin),
    WORKFLOW_LIMITS.commandMaxRunsMax,
  );
}

function readCommandTimeoutMs(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "number" || !Number.isInteger(raw)) return null;
  return Math.min(
    Math.max(raw, WORKFLOW_COMMAND_TIMEOUT_MIN_MS),
    WORKFLOW_COMMAND_TIMEOUT_MAX_MS,
  );
}

function readCommandFailurePolicy(raw: unknown): "skip" | "block" {
  return (WORKFLOW_COMMAND_FAILURE_POLICIES as readonly unknown[]).includes(raw)
    ? raw as "skip" | "block"
    : "skip";
}

/** An override, or null when its argv is unreadable - in which case it is not projected. */
function parseWorkflowCommandOverrideRow(
  row: WorkflowCommandOverrideRow,
): WorkflowCommandOverride | null {
  if (row.slot === "coderabbit") {
    try {
      const review = CodeRabbitTuningSchema.parse(JSON.parse(row.command_json));
      return { repoRoot: row.repo_root, command: [], review };
    } catch (error) { diagnose(error); return null; }
  }
  const command = readCommandArgv(
    "workflow_command_overrides",
    `${row.slot}:${row.repo_root}`,
    "command_json",
    row.command_json,
  );
  return command ? { repoRoot: row.repo_root, command } : null;
}

/**
 * Whether two override sets are the same configuration.
 *
 * Compared as a SET keyed by path rather than pairwise down two arrays, deliberately. The
 * stored side comes back in SQLite's own `ORDER BY repo_root` collation and the requested side
 * arrives in whatever order a caller sent; an index-wise comparison would report two identical
 * configurations as different wherever those two orders disagree, and the only consequence
 * visible to an operator would be a revision bump and a redraw nothing asked for.
 */
function sameOverrides(
  a: readonly WorkflowCommandOverride[],
  b: readonly WorkflowCommandOverride[],
): boolean {
  const byPath = new Map(a.map((entry) => [entry.repoRoot, JSON.stringify(entry.review ?? entry.command)]));
  // A list carrying the same path twice describes no set at all, so it can never be "the
  // configuration already stored" - the stored side is unique by its composite primary key.
  // Answering "unchanged" for one would silently keep a row it does not contain.
  if (byPath.size !== a.length) return false;
  if (new Set(b.map((entry) => entry.repoRoot)).size !== b.length) return false;
  if (a.length !== b.length) return false;
  return b.every((entry) => {
    const command = byPath.get(entry.repoRoot);
    return command !== undefined
      && command === JSON.stringify(entry.review ?? entry.command);
  });
}

function parseWorkflowCommandRow(
  value: unknown,
  overrides: WorkflowCommandOverride[],
): WorkflowCommandView {
  const row = parseShape("workflow_commands", WorkflowCommandRowSchema, value);
  return {
    slot: row.slot,
    ...(row.slot === "inspector" ? { inspectorSeverity: row.inspector_severity ?? DEFAULT_LOCAL_INSPECTOR_SEVERITY } : {}),
    defaultCommand: readCommandArgv(
      "workflow_commands", row.slot, "default_command_json", row.default_command_json,
      row.slot === "coderabbit" ? CodeRabbitCommandSchema : CommandArgvJsonSchema,
    ),
    maxRuns: row.max_runs === undefined ? defaultWorkflowCommandMaxRuns(row.slot) : readCommandMaxRuns(row.max_runs),
    timeoutMs: readCommandTimeoutMs(row.timeout_ms),
    onUnavailable: readCommandFailurePolicy(row.on_unavailable),
    onBudgetExhausted: readCommandFailurePolicy(row.on_budget_exhausted),
    overrides,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const WorkflowDefinitionRowSchema = z.object({
  id: nonempty,
  name: nonempty,
  normalized_name: nonempty,
  description: text,
  engine: z.enum(WORKFLOW_ENGINES).optional().default("v1"),
  copied_from: nullableText.optional().default(null),
  draft_graph_json: nonempty,
  completion_policy_json: nonempty,
  // Tolerant on READ for the reason `readResumptionPolicy` documents: an absent column on an
  // upgrading database and an unknown value from a newer build are both answered there.
  resumption_policy: nullableText.optional().default(null),
  evidence_readiness_policy: z.enum(WORKFLOW_EVIDENCE_READINESS_POLICIES)
    .nullable().optional().default(null),
  binding_defaults_json: nonempty,
  draft_revision: positive,
  current_version_id: nullableText,
  archived_at: nullableInteger,
  created_at: integer,
  updated_at: integer,
});

export function parseWorkflowDefinitionRow(value: unknown): WorkflowDefinition {
  const row = parseShape("workflow_definitions", WorkflowDefinitionRowSchema, value);
  return {
    id: row.id,
    name: row.name,
    normalizedName: row.normalized_name,
    description: row.description,
    engine: row.engine,
    copiedFrom: row.copied_from,
    draft: parseJson("workflow_definitions", row.id, "draft_graph_json", row.draft_graph_json, WorkflowDraftGraphSchema),
    completionPolicy: parseJson(
      "workflow_definitions",
      row.id,
      "completion_policy_json",
      row.completion_policy_json,
      WorkflowCompletionPolicySchema,
    ),
    resumptionPolicy: readResumptionPolicy(row.resumption_policy ?? null),
    evidenceReadinessPolicy: readEvidenceReadinessPolicy(row.evidence_readiness_policy ?? null),
    bindingDefaults: parseJson(
      "workflow_definitions",
      row.id,
      "binding_defaults_json",
      row.binding_defaults_json,
      WorkflowBindingDefaultsSchema,
    ),
    draftRevision: row.draft_revision,
    currentVersionId: row.current_version_id,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    // A row is by definition operator data. Built-ins never round-trip through SQLite.
    builtin: false,
  };
}

const WorkflowVersionRowSchema = z.object({
  id: nonempty,
  workflow_id: nonempty,
  version: positive,
  source_draft_revision: positive,
  graph_json: nonempty,
  completion_policy_json: nonempty,
  resumption_policy: nullableText.optional().default(null),
  evidence_readiness_policy: z.enum(WORKFLOW_EVIDENCE_READINESS_POLICIES)
    .nullable().optional().default(null),
  binding_defaults_json: nonempty,
  published_at: integer,
  published_by_json: nullableText.optional().default(null),
});

/**
 * A stored attribution, or none. An unreadable value reads as none rather than failing the row:
 * attribution is history shown beside a version, never something a run depends on.
 */
function readPublishedBy(value: string | null): { publishedBy?: WorkflowPublishedBy } {
  if (value === null) return {};
  try {
    const parsed = WorkflowPublishedBySchema.safeParse(JSON.parse(value));
    return parsed.success ? { publishedBy: parsed.data } : {};
  } catch {
    return {};
  }
}

export function parseWorkflowVersionRow(value: unknown): WorkflowVersion {
  const row = parseShape("workflow_versions", WorkflowVersionRowSchema, value);
  return {
    id: row.id,
    workflowId: row.workflow_id,
    version: row.version,
    sourceDraftRevision: row.source_draft_revision,
    graph: parseJson("workflow_versions", row.id, "graph_json", row.graph_json, PublishedWorkflowGraphSchema),
    completionPolicy: parseJson(
      "workflow_versions",
      row.id,
      "completion_policy_json",
      row.completion_policy_json,
      WorkflowCompletionPolicySchema,
    ),
    resumptionPolicy: readResumptionPolicy(row.resumption_policy ?? null),
    evidenceReadinessPolicy: readEvidenceReadinessPolicy(row.evidence_readiness_policy ?? null),
    bindingDefaults: parseJson(
      "workflow_versions",
      row.id,
      "binding_defaults_json",
      row.binding_defaults_json,
      WorkflowBindingDefaultsSchema,
    ),
    publishedAt: row.published_at,
    ...readPublishedBy(row.published_by_json),
  };
}

const WorkflowVersionMetadataRowSchema = WorkflowVersionRowSchema.omit({ graph_json: true }).extend({
  read_personas: z.string().optional(),
});

export function parseWorkflowVersionMetadataRow(value: unknown): WorkflowVersionMetadata {
  const row = parseShape("workflow_versions", WorkflowVersionMetadataRowSchema, value);
  return {
    id: row.id,
    workflowId: row.workflow_id,
    version: row.version,
    sourceDraftRevision: row.source_draft_revision,
    completionPolicy: parseJson(
      "workflow_versions",
      row.id,
      "completion_policy_json",
      row.completion_policy_json,
      WorkflowCompletionPolicySchema,
    ),
    resumptionPolicy: readResumptionPolicy(row.resumption_policy ?? null),
    evidenceReadinessPolicy: readEvidenceReadinessPolicy(row.evidence_readiness_policy ?? null),
    bindingDefaults: parseJson(
      "workflow_versions",
      row.id,
      "binding_defaults_json",
      row.binding_defaults_json,
      WorkflowBindingDefaultsSchema,
    ),
    ...(row.read_personas ? { readPersonaIds: JSON.parse(row.read_personas) as string[] } : {}),
    publishedAt: row.published_at,
    ...readPublishedBy(row.published_by_json),
  };
}

const WorkflowBindingRowSchema = z.object({
  owner_task_id: nullableText.optional(),
  owner_work_unit_id: nullableText.optional(),
  last_session_id: nullableText.optional(),
  id: nonempty,
  workflow_version_id: nonempty,
  note_key: nonempty,
  session_id: nullableText,
  session_agent: text.optional().default(""),
  session_name: text.optional().default(""),
  session_cwd: nullableText.optional().default(null),
  session_repo_root: nullableText.optional().default(null),
  // Optional-with-a-default like every other post-hoc column: a row read by a build whose
  // migrate() has not run yet still parses, and "" is what such a row genuinely is.
  repo_root: text.optional().default(""),
  trigger_mode: z.enum(WORKFLOW_TRIGGER_MODES),
  delivery_mode: z.enum(WORKFLOW_DELIVERY_MODES),
  state: z.enum(WORKFLOW_BINDING_STATES),
  max_repair_rounds: integer.min(WORKFLOW_LIMITS.repairRoundsMin).max(WORKFLOW_LIMITS.repairRoundsMax),
  judge_repair_policy_json: nullableText.optional(),
  default_disabled_nodes_json: nullableText.optional(),
  created_at: integer,
  updated_at: integer,
});

export function parseWorkflowBindingRow(value: unknown): WorkflowBinding {
  const row = parseShape("workflow_bindings", WorkflowBindingRowSchema, value);
  const judgeRepairPolicy = parseNullableJson("workflow_bindings", row.id, "judge_repair_policy_json",
    row.judge_repair_policy_json ?? null, WorkflowJudgeRepairPolicySchema, 1024);
  return {
    id: row.id,
    workflowVersionId: row.workflow_version_id,
    noteKey: row.note_key,
    sessionId: row.session_id,
    ...(row.owner_task_id && { ownerTaskId: row.owner_task_id }),
    ...(row.owner_work_unit_id && { ownerWorkUnitId: row.owner_work_unit_id }),
    ...(row.last_session_id && { lastSessionId: row.last_session_id }),
    sessionAgent: row.session_agent ?? "",
    sessionName: row.session_name ?? "",
    sessionCwd: row.session_cwd ?? null,
    sessionRepoRoot: row.session_repo_root ?? null,
    repoRoot: row.repo_root ?? "",
    triggerMode: row.trigger_mode,
    deliveryMode: row.delivery_mode,
    state: row.state,
    maxRepairRounds: row.max_repair_rounds,
    ...(judgeRepairPolicy ? { judgeRepairPolicy } : {}),
    ...(row.default_disabled_nodes_json && { defaultDisabledNodeIds: parseNullableJson(
      "workflow_bindings", row.id, "default_disabled_nodes_json", row.default_disabled_nodes_json, DisabledNodesSchema,
    ) ?? [] }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const WorkflowRunRowSchema = WorkflowRunMetadataRowSchema.extend({
  trigger_key: nonempty,
  inspector_pr_key: nullableText,
  inspector_head_sha: nullableText,
  completed_at: nullableInteger,
  evidence_pruned_at: nullableInteger.optional().default(null),
  disabled_nodes_json: nullableText.optional().default(null),
  persona_directives_json: nullableText.optional().default(null),
  check_budget_epoch_round: nullableInteger.optional().default(null),
  intent_json: nullableText.optional().default(null),
  run_criteria_json: nullableText.optional().default(null),
  intent_provenance_json: nullableText.optional().default(null),
  // The newest row of `workflow_run_intent_adoptions`, joined by `WorkflowStore.withIntentAdoption`.
  adopted_intent_json: nullableText.optional().default(null),
  adopted_criteria_json: nullableText.optional().default(null),
  adoption_sequence: nullableInteger.optional().default(null),
  adoption_objective_version: nullableInteger.optional().default(null),
  adoption_after_round: nullableInteger.optional().default(null),
  adoption_created_at: nullableInteger.optional().default(null),
});

/** Node ids an operator disabled for one run. Bounded by the graph's own node ceiling. */
const DisabledNodesSchema = z.array(nonempty.max(200)).max(WORKFLOW_LIMITS.graphNodes);
const PersonaDirectivesSchema = z.array(WorkflowPersonaDirectiveSchema)
  .max(WORKFLOW_LIMITS.graphNodes)
  .refine((items) => new Set(items.map((item) => item.nodeId)).size === items.length, {
    message: "Persona directive node ids must not repeat",
  });

function runMetadata(row: z.infer<typeof WorkflowRunMetadataRowSchema>) {
  return {
    id: row.id,
    bindingId: row.binding_id,
    workflowVersionId: row.workflow_version_id,
    status: row.status,
    currentPhase: row.current_phase,
    maxRepairRounds: row.max_repair_rounds,
    triggerSource: row.trigger_source,
    gateState: parseNullableJson(
      "workflow_runs",
      row.id,
      "gate_state_json",
      row.gate_state_json,
      WorkflowJsonSchema,
      WORKFLOW_EXECUTION_LIMITS.contextJsonBytes,
    ),
    startedAt: row.started_at,
    updatedAt: row.updated_at,
  };
}
export type WorkflowRunMetadata = ReturnType<typeof runMetadata>;

function parseRunMetadata(value: unknown): WorkflowRunMetadata {
  return runMetadata(parseShape("workflow_runs", WorkflowRunMetadataRowSchema, value));
}

export function parseWorkflowRunRow(value: unknown): WorkflowRun {
  const row = parseShape("workflow_runs", WorkflowRunRowSchema, value);
  return {
    ...runMetadata(row),
    triggerKey: row.trigger_key,
    inspectorPrKey: row.inspector_pr_key,
    inspectorHeadSha: row.inspector_head_sha,
    disabledNodeIds: parseNullableJson(
      "workflow_runs",
      row.id,
      "disabled_nodes_json",
      row.disabled_nodes_json ?? null,
      DisabledNodesSchema,
    ) ?? [],
    personaDirectives: parseNullableJson(
      "workflow_runs",
      row.id,
      "persona_directives_json",
      row.persona_directives_json ?? null,
      PersonaDirectivesSchema,
      PERSONA_DIRECTIVES_JSON_BYTES,
    ) ?? [],
    checkBudgetEpochRound: row.check_budget_epoch_round ?? null,
    /*
     * The newest intent the operator applied to the run, when there is one (editable intent,
     * phase 3); the intent it was created with otherwise. The creation columns stay write-once, so
     * an adoption is read in their place rather than written over them, through the same tolerant
     * reader: an adopted pair that does not agree is `unreadable`, exactly as a created one is.
     */
    ...(row.adoption_sequence !== null
      ? {
          ...readRunIntent(row.id, row.adopted_intent_json ?? null, row.adopted_criteria_json ?? null),
          intentAdoption: {
            sequence: row.adoption_sequence,
            objectiveVersion: row.adoption_objective_version ?? 0,
            afterRound: row.adoption_after_round ?? 0,
            createdAt: row.adoption_created_at ?? 0,
          },
        }
      : readRunIntent(row.id, row.intent_json ?? null, row.run_criteria_json ?? null)),
    intentProvenance: readRunIntentProvenance(row.id, row.intent_provenance_json ?? null),
    completedAt: row.completed_at,
    evidencePrunedAt: row.evidence_pruned_at ?? null,
  };
}

type WorkflowSubmissionOrigin =
  | { kind: "root" }
  | {
      kind: "session_action";
      segment: number;
      parentSubmissionId: string;
      nodeId: string;
      nodeAttemptId: string;
    }
  | {
      kind: "evidence_preflight" | "evidence_recovery" | "evidence_capture_repair" | "pull_request_draft_preflight" | "pull_request_draft_capture";
      segment: number;
      parentSubmissionId: string;
    };

interface WorkflowSubmissionOriginColumns {
  segment: number;
  parentSubmissionId: string | null;
  continuationNodeId: string | null;
  continuationNodeAttemptId: string | null;
  refinementReason: "session_action" | "evidence_preflight" | "evidence_recovery" | "evidence_capture_repair" | "pull_request_draft_preflight" | "pull_request_draft_capture" | null;
}

function workflowSubmissionOriginColumns(
  origin: WorkflowSubmissionOrigin,
): WorkflowSubmissionOriginColumns {
  switch (origin.kind) {
    case "root":
      return {
        segment: 0,
        parentSubmissionId: null,
        continuationNodeId: null,
        continuationNodeAttemptId: null,
        refinementReason: null,
      };
    case "session_action":
      if (
        origin.segment <= 0
        || !origin.parentSubmissionId
        || !origin.nodeId
        || !origin.nodeAttemptId
      ) throw new Error("A session-action origin requires complete positive-segment provenance");
      return {
        segment: origin.segment,
        parentSubmissionId: origin.parentSubmissionId,
        continuationNodeId: origin.nodeId,
        continuationNodeAttemptId: origin.nodeAttemptId,
        refinementReason: origin.kind,
      };
    case "evidence_capture_repair":
    case "evidence_recovery":
    case "evidence_preflight":
    case "pull_request_draft_preflight":
    case "pull_request_draft_capture":
      if (origin.segment <= 0 || !origin.parentSubmissionId) {
        throw new Error("An evidence-preflight origin requires parent provenance and a positive segment");
      }
      return {
        segment: origin.segment,
        parentSubmissionId: origin.parentSubmissionId,
        continuationNodeId: null,
        continuationNodeAttemptId: null,
        refinementReason: origin.kind,
      };
  }
}

const WorkflowSubmissionRowSchema = z.object({
  id: nonempty,
  run_id: nonempty,
  round: positive,
  // Optional with a zero default only so a row written by a build without the column still
  // parses in-process during an upgrade; `migrate()` supplies the real NOT NULL DEFAULT 0.
  segment: integer.nonnegative().optional().default(0),
  parent_submission_id: nullableText.optional().default(null),
  continuation_node_id: nullableText.optional().default(null),
  continuation_node_attempt_id: nullableText.optional().default(null),
  refinement_reason: z.enum(WORKFLOW_SUBMISSION_REFINEMENT_REASONS).nullable().optional().default(null),
  mode: WorkflowSubmissionModeSchema,
  trigger_source: WorkflowTriggerSourceSchema,
  trigger_key: nonempty,
  evidence_group_key: text.optional().default(""),
  staged_image_generation: integer.nonnegative().optional().default(0),
  evidence_fingerprint: nonempty,
  repository_fingerprint: nullableText.optional().default(null),
  context_json: nonempty,
  evidence_json: nonempty,
  readiness_json: nullableText.optional().default(null),
  pr_head_sha: nullableText,
  status: WorkflowSubmissionStatusSchema,
  created_at: integer,
  updated_at: integer,
  completed_at: nullableInteger,
});

const SubmissionMetadataSchema = WorkflowSubmissionRowSchema.pick({
  id: true, run_id: true, round: true, segment: true, parent_submission_id: true,
  continuation_node_id: true, continuation_node_attempt_id: true, refinement_reason: true,
  mode: true, status: true, trigger_source: true, trigger_key: true, staged_image_generation: true,
});
const submissionMetadataColumns = Object.keys(SubmissionMetadataSchema.shape).join(", ");

function submissionMetadata(row: z.infer<typeof SubmissionMetadataSchema>) {
  // Continuation provenance is ALL-OR-NOTHING with a nonzero segment, and the check lives
  // here because a half-written continuation is exactly the row a reader would misinterpret:
  // a child segment with no parent looks like an ordinary repair round, and a segment-zero
  // row carrying a parent claims a continuation that never happened.
  const segment = row.segment ?? 0;
  // Rows written before refinement_reason existed are Phase 1 action continuations. Infer
  // that one historical shape so an upgrade does not make durable child segments unreadable.
  // Evidence-preflight rows are new and always persist their explicit reason.
  const parentSubmissionId = row.parent_submission_id ?? null;
  const continuationNodeId = row.continuation_node_id ?? null;
  const continuationNodeAttemptId = row.continuation_node_attempt_id ?? null;
  const reason = row.refinement_reason ?? (
    segment > 0
      && parentSubmissionId !== null
      && continuationNodeId !== null
      && continuationNodeAttemptId !== null
      ? "session_action"
      : null
  );
  let origin: WorkflowSubmissionOrigin | null = null;
  switch (reason) {
    case null:
      if (
        segment === 0
        && parentSubmissionId === null
        && continuationNodeId === null
        && continuationNodeAttemptId === null
      ) origin = { kind: "root" };
      break;
    case "session_action":
      if (
        segment > 0
        && parentSubmissionId !== null
        && continuationNodeId !== null
        && continuationNodeAttemptId !== null
      ) {
        origin = {
          kind: reason,
          segment,
          parentSubmissionId,
          nodeId: continuationNodeId,
          nodeAttemptId: continuationNodeAttemptId,
        };
      }
      break;
    case "evidence_capture_repair":
    case "evidence_recovery":
    case "evidence_preflight":
    case "pull_request_draft_preflight":
    case "pull_request_draft_capture":
      if (
        segment > 0
        && parentSubmissionId !== null
        && continuationNodeId === null
        && continuationNodeAttemptId === null
      ) {
        origin = {
          kind: reason,
          segment,
          parentSubmissionId,
        };
      }
      break;
    default: {
      const unhandledReason: never = reason;
      return unhandledReason;
    }
  }
  if (!origin) {
    throw new WorkflowRowError(
      "workflow_submissions",
      row.id,
      "refinement provenance does not match the segment reason",
    );
  }
  const provenance = workflowSubmissionOriginColumns(origin);
  return {
    id: row.id,
    runId: row.run_id,
    round: row.round,
    segment: provenance.segment,
    parentSubmissionId: provenance.parentSubmissionId,
    continuationNodeId: provenance.continuationNodeId,
    continuationNodeAttemptId: provenance.continuationNodeAttemptId,
    refinementReason: provenance.refinementReason,
    mode: row.mode,
    triggerSource: row.trigger_source,
    triggerKey: row.trigger_key,
    status: row.status,
    stagedImageGeneration: row.staged_image_generation ?? 0,
  };
}

export type WorkflowSubmissionMetadata = ReturnType<typeof submissionMetadata>;

function readSubmissionMetadata(row: unknown) {
  return submissionMetadata(parseShape("workflow_submissions", SubmissionMetadataSchema, row));
}

export function parseWorkflowSubmissionRow(value: unknown): WorkflowSubmission {
  const row = parseShape("workflow_submissions", WorkflowSubmissionRowSchema, value);
  return {
    ...submissionMetadata(row),
    evidenceGroupKey: row.evidence_group_key || undefined,
    evidenceFingerprint: row.evidence_fingerprint,
    repositoryFingerprint: row.repository_fingerprint,
    context: parseJson(
      "workflow_submissions",
      row.id,
      "context_json",
      row.context_json,
      WorkflowJsonSchema,
      WORKFLOW_EXECUTION_LIMITS.contextJsonBytes,
    ),
    evidence: parseJson(
      "workflow_submissions",
      row.id,
      "evidence_json",
      row.evidence_json,
      WorkflowJsonSchema,
      WORKFLOW_EXECUTION_LIMITS.contextJsonBytes,
    ),
    readiness: parseNullableJson(
      "workflow_submissions",
      row.id,
      "readiness_json",
      row.readiness_json ?? null,
      WorkflowEvidenceReadinessResultSchema,
      WORKFLOW_EVIDENCE_COVERAGE_LIMITS.readinessJsonBytes,
    ),
    prHeadSha: row.pr_head_sha,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

const WorkflowEvidenceStagingRowSchema = z.object({
  id: nonempty.max(200),
  note_key: nonempty,
  client_item_id: nonempty.max(WORKFLOW_IMAGE_LIMITS.clientItemIdChars),
  replaces_staging_id: nonempty.max(200).nullable().optional().default(null),
  source_kind: z.enum(["agent", "upload", "retained", "command"]),
  evidence_kind: z.enum(["image", "text"]).optional().default("image"),
  source_root: nonempty,
  source_locator: nonempty.max(WORKFLOW_IMAGE_LIMITS.relativePathChars),
  retained_submission_id: nullableText.optional().default(null),
  inline_content: nullableText.optional().default(null),
  command_exit_code: WorkflowCommandExitCodeSchema.nullable().optional().default(null),
  episode_key: nullableText.optional().default(null),
  display_name: nonempty.max(WORKFLOW_IMAGE_LIMITS.displayNameChars),
  caption: nonempty.max(WORKFLOW_IMAGE_LIMITS.captionChars),
  repository_scope: WorkflowEvidenceRepositoryScopeSchema,
  mime_type: nonempty,
  bytes: positive.max(Math.max(
    WORKFLOW_IMAGE_LIMITS.maxBytesPerImage,
    WORKFLOW_TEXT_EVIDENCE_LIMITS.maxBytesPerArtifact,
  )),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  generation: positive,
  state: z.enum(["staged", "reserved"]),
  reserved_group_key: nullableText,
  created_at: integer,
  updated_at: integer,
}).superRefine((row, ctx) => {
  if ((row.state === "staged") !== (row.reserved_group_key === null)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["reserved_group_key"],
      message: "Reserved state and evidence group must be present together",
    });
  }
  if (row.evidence_kind === "image" && !RASTER_IMAGE_MIME_TYPES.includes(
    row.mime_type as (typeof RASTER_IMAGE_MIME_TYPES)[number],
  )) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["mime_type"], message: "Invalid image MIME type" });
  }
  if (row.evidence_kind === "text" && row.mime_type !== "text/plain") {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["mime_type"], message: "Invalid text artifact MIME type" });
  }
  if (row.evidence_kind === "text" && !["agent", "command"].includes(row.source_kind)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["source_kind"], message: "Text evidence must come from an agent path or command output" });
  }
  if (row.source_kind === "command" && row.evidence_kind !== "text") {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["evidence_kind"], message: "Command evidence must be text" });
  }
  if ((row.source_kind === "command") !== (row.inline_content !== null)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["inline_content"],
      message: "Only command evidence carries inline content, and command evidence must carry it",
    });
  }
  // Command evidence existed before exit status gained a dedicated column. Those rows still
  // carry the status in their integrity-checked inline artifact, but NULL is the only honest
  // structured value for a field their writer never recorded. New writes remain strict in
  // stageWorkflowEvidence, while non-command rows may never claim command status.
  if (row.source_kind !== "command" && row.command_exit_code !== null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["command_exit_code"],
      message: "Only command evidence carries an exit code",
    });
  }
  if (row.source_kind === "command" && row.inline_content !== null) {
    const bytes = Buffer.byteLength(row.inline_content, "utf8");
    const sha256 = createHash("sha256").update(Buffer.from(row.inline_content, "utf8")).digest("hex");
    if (bytes !== row.bytes || sha256 !== row.sha256) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["inline_content"],
        message: "Command evidence content does not match its byte count and digest",
      });
    }
  }
  const byteLimit = row.evidence_kind === "image"
    ? WORKFLOW_IMAGE_LIMITS.maxBytesPerImage
    : WORKFLOW_TEXT_EVIDENCE_LIMITS.maxBytesPerArtifact;
  if (row.bytes > byteLimit) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["bytes"], message: "Evidence item exceeds its byte limit" });
  }
});

export type WorkflowEvidenceStagingRow = z.infer<typeof WorkflowEvidenceStagingRowSchema>;

export function parseWorkflowEvidenceStagingRow(value: unknown): WorkflowEvidenceStagingRow {
  const row = parseShape("workflow_evidence_staging", WorkflowEvidenceStagingRowSchema, value);
  return {
    ...row,
    evidence_kind: row.evidence_kind ?? "image",
    inline_content: row.inline_content ?? null,
    command_exit_code: row.command_exit_code ?? null,
    episode_key: row.episode_key ?? null,
  };
}

const WorkflowEvidenceCoverageStagingRowSchema = z.object({
  id: nonempty.max(200),
  is_current: z.union([z.literal(0), z.literal(1)]).optional().default(1),
  note_key: nonempty,
  client_criterion_id: nonempty.max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.clientCriterionIdChars),
  criterion: nonempty.max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.criterionBytes),
  criterion_id: nullableText.optional().default(null),
  proof_class: z.enum(WORKFLOW_EVIDENCE_PROOF_CLASSES),
  repository_scope: WorkflowEvidenceRepositoryScopeSchema,
  source_root: nonempty,
  links_json: nonempty,
  episode_key: nullableText.optional().default(null),
  generation: positive,
  state: z.enum(["staged", "reserved"]),
  reserved_group_key: nullableText,
  created_at: integer,
  updated_at: integer,
}).superRefine((row, ctx) => {
  if ((row.state === "staged") !== (row.reserved_group_key === null)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["reserved_group_key"],
      message: "Reserved state and evidence group must be present together",
    });
  }
});

export type WorkflowEvidenceCoverageStagingRow = z.infer<
  typeof WorkflowEvidenceCoverageStagingRowSchema
>;

export function parseWorkflowEvidenceCoverageStagingRow(
  value: unknown,
): WorkflowEvidenceCoverageStagingRow {
  const row = parseShape(
    "workflow_evidence_coverage_staging",
    WorkflowEvidenceCoverageStagingRowSchema,
    value,
  );
  return { ...row, episode_key: row.episode_key ?? null, criterion_id: row.criterion_id ?? null };
}

function coverageClaimFromRow(row: WorkflowEvidenceCoverageStagingRow): WorkflowEvidenceCoverageClaim {
  return WorkflowEvidenceCoverageClaimSchema.parse({
    clientCriterionId: row.client_criterion_id,
    criterion: row.criterion,
    // Spread rather than a null, for the same reason carry provenance is: a claim that cited
    // no criterion is shaped exactly as it was before this field existed.
    ...(row.criterion_id ? { criterionId: row.criterion_id } : {}),
    proofClass: row.proof_class,
    repositoryScope: row.repository_scope,
    links: parseJson(
      "workflow_evidence_coverage_staging",
      row.id,
      "links_json",
      row.links_json,
      z.array(WorkflowEvidenceCoverageLinkSchema)
        .max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.linksPerClaim),
      WORKFLOW_EVIDENCE_COVERAGE_LIMITS.aggregateJsonBytes,
    ),
  });
}

const WorkflowSubmissionCoverageRowSchema = z.object({
  submission_id: nonempty,
  staging_id: nonempty,
  client_criterion_id: nonempty.max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.clientCriterionIdChars),
  criterion: nonempty.max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.criterionBytes),
  criterion_id: nullableText.optional().default(null),
  proof_class: z.enum(WORKFLOW_EVIDENCE_PROOF_CLASSES),
  repository_scope: WorkflowEvidenceRepositoryScopeSchema,
  links_json: nonempty,
  inherited_from_submission_id: nullableText.optional().default(null),
  generation: positive,
  created_at: integer,
  updated_at: integer,
});

function submissionCoverageClaimFromRow(value: unknown): WorkflowEvidenceCoverageClaim {
  const row = parseShape(
    "workflow_submission_evidence_coverage",
    WorkflowSubmissionCoverageRowSchema,
    value,
  );
  return WorkflowEvidenceCoverageClaimSchema.parse({
    clientCriterionId: row.client_criterion_id,
    criterion: row.criterion,
    ...(row.criterion_id ? { criterionId: row.criterion_id } : {}),
    proofClass: row.proof_class,
    repositoryScope: row.repository_scope,
    links: parseJson(
      "workflow_submission_evidence_coverage",
      `${row.submission_id}:${row.client_criterion_id}`,
      "links_json",
      row.links_json,
      z.array(WorkflowEvidenceCoverageLinkSchema)
        .max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.linksPerClaim),
      WORKFLOW_EVIDENCE_COVERAGE_LIMITS.aggregateJsonBytes,
    ),
    // Spread, not a null: a claim its own author declared is shaped exactly as it was before
    // carry-forward existed, in the immutable context and on the wire alike.
    ...(row.inherited_from_submission_id
      ? { inheritedFromSubmissionId: row.inherited_from_submission_id }
      : {}),
  });
}

const WorkflowSubmissionImageRowSchema = z.object({
  id: nonempty.max(200),
  submission_id: nonempty,
  staging_id: nonempty,
  ordinal: integer.nonnegative(),
  display_name: nonempty.max(WORKFLOW_IMAGE_LIMITS.displayNameChars),
  caption: nonempty.max(WORKFLOW_IMAGE_LIMITS.captionChars),
  repository_scope: WorkflowEvidenceRepositoryScopeSchema,
  mime_type: z.enum(RASTER_IMAGE_MIME_TYPES),
  bytes: positive.max(WORKFLOW_IMAGE_LIMITS.maxBytesPerImage),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  storage_relative_path: nonempty.max(WORKFLOW_IMAGE_LIMITS.relativePathChars),
  availability: z.enum(["retained", "pruned"]),
  pruned_at: nullableInteger,
  // Optional with a default, not merely nullable: a frozen row written before these columns
  // existed reads as self-captured rather than as malformed.
  inherited_from_submission_id: nullableText.optional().default(null),
  origin_round: nullableInteger.optional().default(null),
  origin_repository_fingerprint: nullableText.optional().default(null),
  created_at: integer,
}).superRefine((row, ctx) => {
  if ((row.availability === "retained") !== (row.pruned_at === null)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["pruned_at"],
      message: "Pruned availability and pruning timestamp must be present together",
    });
  }
  /*
   * Carry-forward provenance is one fact in three columns, not three facts.
   *
   * A row that names an origin submission without saying which round it captured in cannot be
   * judged for staleness, and one that names a round with no origin submission is describing a
   * carry that did not happen. Reading either as fresh evidence - which is what a tolerant
   * reader does - would quietly present carried bytes to a Persona as though this submission
   * had just taken them, which is the exact misrepresentation the mark exists to prevent. A
   * malformed row is refused here like every other malformed row in this file.
   *
   * `origin_repository_fingerprint` is allowed to stand alone as null: a source submission
   * whose capture failed genuinely has no fingerprint to carry, and inventing one would invent
   * a comparison.
   */
  if ((row.inherited_from_submission_id === null) !== (row.origin_round === null)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["origin_round"],
      message: "Carried evidence must name both its origin submission and its origin round",
    });
  }
  if (row.inherited_from_submission_id === null && row.origin_repository_fingerprint !== null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["origin_repository_fingerprint"],
      message: "Evidence captured here cannot carry an origin repository fingerprint",
    });
  }
});

export type WorkflowSubmissionImageRow = z.infer<typeof WorkflowSubmissionImageRowSchema>;

export function parseWorkflowSubmissionImageRow(value: unknown): WorkflowSubmissionImageRow {
  return parseShape("workflow_submission_images", WorkflowSubmissionImageRowSchema, value);
}

/**
 * The carry-forward mark, or null for a row this submission captured itself.
 *
 * All three columns move together: a row that names an origin submission without saying
 * which round it captured in cannot be judged for staleness, and reporting it as inherited
 * anyway would be worse than reporting nothing. `origin_repository_fingerprint` is allowed
 * to stay null on its own because a source submission whose capture failed genuinely has no
 * fingerprint to carry, and inventing one would invent a comparison.
 */
function inheritanceFromRow(row: {
  inherited_from_submission_id?: string | null;
  origin_round?: number | null;
  origin_repository_fingerprint?: string | null;
}): WorkflowEvidenceInheritance | null {
  // The row schema has already refused any partial combination, so the origin submission alone
  // decides this and the round beside it is guaranteed. Reading the two independently here is
  // what would let a half-written row pass as fresh evidence.
  if (!row.inherited_from_submission_id) return null;
  return {
    submissionId: row.inherited_from_submission_id,
    round: row.origin_round!,
    repositoryFingerprint: row.origin_repository_fingerprint ?? null,
  };
}

function workflowEvidenceImageFromRow(row: WorkflowSubmissionImageRow): WorkflowEvidenceImage {
  return WorkflowEvidenceImageSchema.parse({
    id: row.id,
    ordinal: row.ordinal,
    displayName: row.display_name,
    caption: row.caption,
    repositoryScope: row.repository_scope,
    mimeType: row.mime_type,
    bytes: row.bytes,
    sha256: row.sha256,
    inheritedFrom: inheritanceFromRow(row),
    availability: row.availability,
    prunedAt: row.pruned_at,
    createdAt: row.created_at,
  });
}

const WorkflowSubmissionTextArtifactRowSchema = z.object({
  id: nonempty.max(200),
  citation_id: nonempty.max(200),
  submission_id: nonempty,
  staging_id: nonempty,
  ordinal: integer.nonnegative(),
  display_name: nonempty.max(WORKFLOW_TEXT_EVIDENCE_LIMITS.displayNameChars),
  caption: nonempty.max(WORKFLOW_TEXT_EVIDENCE_LIMITS.captionChars),
  repository_scope: WorkflowEvidenceRepositoryScopeSchema,
  mime_type: z.literal("text/plain"),
  bytes: positive.max(WORKFLOW_TEXT_EVIDENCE_LIMITS.maxBytesPerArtifact),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  content: z.string(),
  availability: z.enum(["retained", "pruned"]),
  pruned_at: nullableInteger,
  // Optional with a default, not merely nullable: a frozen row written before these columns
  // existed reads as self-captured rather than as malformed.
  inherited_from_submission_id: nullableText.optional().default(null),
  origin_round: nullableInteger.optional().default(null),
  origin_repository_fingerprint: nullableText.optional().default(null),
  created_at: integer,
}).superRefine((row, ctx) => {
  if ((row.availability === "retained") !== (row.pruned_at === null)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["pruned_at"],
      message: "Pruned availability and pruning timestamp must be present together",
    });
  }
  /*
   * Carry-forward provenance is one fact in three columns, not three facts.
   *
   * A row that names an origin submission without saying which round it captured in cannot be
   * judged for staleness, and one that names a round with no origin submission is describing a
   * carry that did not happen. Reading either as fresh evidence - which is what a tolerant
   * reader does - would quietly present carried bytes to a Persona as though this submission
   * had just taken them, which is the exact misrepresentation the mark exists to prevent. A
   * malformed row is refused here like every other malformed row in this file.
   *
   * `origin_repository_fingerprint` is allowed to stand alone as null: a source submission
   * whose capture failed genuinely has no fingerprint to carry, and inventing one would invent
   * a comparison.
   */
  if ((row.inherited_from_submission_id === null) !== (row.origin_round === null)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["origin_round"],
      message: "Carried evidence must name both its origin submission and its origin round",
    });
  }
  if (row.inherited_from_submission_id === null && row.origin_repository_fingerprint !== null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["origin_repository_fingerprint"],
      message: "Evidence captured here cannot carry an origin repository fingerprint",
    });
  }
});

export type WorkflowSubmissionTextArtifactRow = z.infer<typeof WorkflowSubmissionTextArtifactRowSchema>;

export function parseWorkflowSubmissionTextArtifactRow(value: unknown): WorkflowSubmissionTextArtifactRow {
  return parseShape(
    "workflow_submission_text_artifacts",
    WorkflowSubmissionTextArtifactRowSchema,
    value,
  );
}

function workflowEvidenceTextArtifactFromRow(
  row: WorkflowSubmissionTextArtifactRow,
): WorkflowEvidenceTextArtifact {
  return WorkflowEvidenceTextArtifactSchema.parse({
    id: row.citation_id,
    ordinal: row.ordinal,
    displayName: row.display_name,
    caption: row.caption,
    repositoryScope: row.repository_scope,
    mimeType: row.mime_type,
    bytes: row.bytes,
    sha256: row.sha256,
    content: row.content,
    inheritedFrom: inheritanceFromRow(row),
    availability: row.availability,
    prunedAt: row.pruned_at,
    createdAt: row.created_at,
  });
}

const WorkflowNodeAttemptRowSchema = z.object({
  failure_kind: z.enum(WORKFLOW_EXECUTION_FAILURE_KINDS).nullable().optional().default(null),
  id: nonempty,
  submission_id: nonempty,
  node_id: nonempty,
  attempt: positive,
  state: WorkflowNodeAttemptStateSchema,
  persona_snapshot_json: nullableText,
  session_action_snapshot_json: nullableText.optional().default(null),
  operator_directive_json: nullableText.optional().default(null),
  check_evidence_json: nullableText.optional().default(null),
  review_input_json: nullableText.optional().default(null),
  review_rejections_json: nullableText.optional().default(null),
  runner_id: z.enum(LLM_RUNNER_IDS).nullable().optional().default(null),
  model_id: nullableText.optional().default(null),
  effort: nullableText.optional(),
  effort_unsupported: nullableText.optional(),
  verdict_json: nullableText,
  output_json: nullableText,
  retry_at: nullableInteger,
  input_fingerprint: nonempty,
  error: nullableText,
  created_at: integer,
  updated_at: integer,
  started_at: nullableInteger,
  finished_at: nullableInteger,
});

const FrozenChecksSchema = z.array(WorkflowCheckEvidenceSchema).max(WORKFLOW_LIMITS.graphNodes);

// The historical array belongs exclusively to Personas. Inspector records identify the
// recipient verified at insert, so batched reads need no graph or submission context lookups.
function frozenChecks(row: z.infer<typeof WorkflowNodeAttemptRowSchema>): WorkflowCheckEvidence[] | undefined {
  if (row.check_evidence_json === null) return undefined;
  if (row.session_action_snapshot_json !== null) {
    throw new WorkflowRowError("workflow_node_attempts", row.id, "a session action cannot carry frozen Check evidence");
  }
  const schema = row.persona_snapshot_json !== null ? FrozenChecksSchema : z.object({
    inspectorNodeId: z.literal(row.node_id),
    submissionId: z.literal(row.submission_id),
    checks: FrozenChecksSchema,
  }).transform(record => record.checks);
  return parseJson("workflow_node_attempts", row.id, "check_evidence_json",
    row.check_evidence_json, schema, WORKFLOW_EXECUTION_LIMITS.contextJsonBytes);
}

export function parseWorkflowNodeAttemptRow(value: unknown): WorkflowNodeAttempt {
  const row = parseShape("workflow_node_attempts", WorkflowNodeAttemptRowSchema, value);
  // An attempt executes ONE kind of thing. Carrying both snapshots would make every reader
  // that branches on "is this a reviewer or an action?" answer both ways, and the row is the
  // last place that can still be told apart cheaply.
  if (row.persona_snapshot_json !== null && (row.session_action_snapshot_json ?? null) !== null) {
    throw new WorkflowRowError(
      "workflow_node_attempts",
      row.id,
      "an attempt cannot carry both a Persona and a session action snapshot",
    );
  }
  // `waiting` exists only for a session action, so a waiting attempt with no action snapshot
  // is a row nothing can deliver, recover, or explain. Refuse it rather than park a run on it.
  if (row.state === "waiting" && (row.session_action_snapshot_json ?? null) === null) {
    throw new WorkflowRowError(
      "workflow_node_attempts",
      row.id,
      "a waiting attempt must carry its session action snapshot",
    );
  }
  if ((row.operator_directive_json ?? null) !== null && row.persona_snapshot_json === null) {
    throw new WorkflowRowError(
      "workflow_node_attempts",
      row.id,
      "only a Persona attempt may carry an operator directive",
    );
  }
  return {
    id: row.id,
    submissionId: row.submission_id,
    nodeId: row.node_id,
    attempt: row.attempt,
    state: row.state,
    failureKind: row.failure_kind,
    persona: parseNullableJson(
      "workflow_node_attempts",
      row.id,
      "persona_snapshot_json",
      row.persona_snapshot_json,
      PersonaSnapshotSchema,
    ),
    sessionAction: parseNullableJson(
      "workflow_node_attempts",
      row.id,
      "session_action_snapshot_json",
      row.session_action_snapshot_json ?? null,
      SessionActionSnapshotSchema,
      WORKFLOW_LIMITS.sessionActionPromptReadBytes + WORKFLOW_LIMITS.eventPayloadBytes,
    ),
    operatorDirective: parseNullableJson(
      "workflow_node_attempts",
      row.id,
      "operator_directive_json",
      row.operator_directive_json ?? null,
      WorkflowPersonaDirectiveSnapshotSchema.nullable(),
      WORKFLOW_LIMITS.personaDirectiveBytes + 1_000,
    ),
    reviewRejections: parseNullableJson("workflow_node_attempts", row.id, "review_rejections_json", row.review_rejections_json,
      z.array(z.object({
        execution: z.number().int().min(1).max(2), basis: z.string().max(200),
        raw: z.string().max(WORKFLOW_EXECUTION_LIMITS.personaRejectionBytes), rawTruncated: z.boolean().optional(),
        correction: z.object({
          format: z.enum(["exact_paths_v1", "path_fingerprints_v1", "direct_manifest_v1", "direct_conversation_v1"]).optional(),
          manifestDigest: z.string().regex(/^[0-9a-f]{64}$/),
          hasCitationIssues: z.literal(true).optional(),
          conversation: z.object({
            id: z.string().uuid(), runner: z.enum(LLM_RUNNER_IDS), operationId: z.string().min(1),
            openingUsage: SpendReportSchema.shape.models.optional(),
          }).optional(),
          suffix: z.string().min(1).refine(value => Buffer.byteLength(value) <= WORKFLOW_EXECUTION_LIMITS.verdictJsonBytes),
        }).optional(),
      })).max(2),
      WORKFLOW_EXECUTION_LIMITS.contextJsonBytes) ?? undefined,
    reviewInput: parseNullableJson("workflow_node_attempts", row.id, "review_input_json", row.review_input_json, WorkflowPersonaReviewInputSchema, WORKFLOW_EXECUTION_LIMITS.contextJsonBytes) ?? undefined,
    checkEvidence: frozenChecks(row),
    runner: row.runner_id ?? null,
    model: row.model_id ?? null,
    ...withEffort(row.effort),
    ...(readPersonaEffort(row.effort_unsupported)
      ? { effortUnsupported: readPersonaEffort(row.effort_unsupported)! }
      : {}),
    verdict: parseNullableJson(
      "workflow_node_attempts",
      row.id,
      "verdict_json",
      row.verdict_json,
      WorkflowJsonSchema,
      WORKFLOW_LIMITS.eventPayloadBytes,
    ),
    output: parseNullableJson(
      "workflow_node_attempts",
      row.id,
      "output_json",
      row.output_json,
      WorkflowJsonSchema,
      WORKFLOW_EXECUTION_LIMITS.contextJsonBytes,
    ),
    retryAt: row.retry_at,
    inputFingerprint: row.input_fingerprint,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function directiveSnapshot(
  directive: WorkflowPersonaDirective,
): WorkflowPersonaDirectiveSnapshot {
  return {
    feedback: directive.feedback,
    revision: directive.revision,
    createdAt: directive.createdAt,
    updatedAt: directive.updatedAt,
  };
}

const WorkflowEdgeReceiptRowSchema = z.object({
  id: positive,
  submission_id: nonempty,
  edge_id: nonempty,
  source_attempt_id: nonempty,
  payload_json: nonempty,
  created_at: integer,
});

export function parseWorkflowEdgeReceiptRow(value: unknown): WorkflowEdgeReceipt {
  const row = parseShape("workflow_edge_receipts", WorkflowEdgeReceiptRowSchema, value);
  return {
    id: row.id,
    submissionId: row.submission_id,
    edgeId: row.edge_id,
    sourceAttemptId: row.source_attempt_id,
    payload: parseJson(
      "workflow_edge_receipts",
      row.id,
      "payload_json",
      row.payload_json,
      WorkflowJsonSchema,
      WORKFLOW_EXECUTION_LIMITS.contextJsonBytes,
    ),
    createdAt: row.created_at,
  };
}

const WorkflowDeliveryRowSchema = z.object({
  id: nonempty,
  run_id: nonempty,
  submission_id: nonempty,
  kind: z.enum(WORKFLOW_DELIVERY_KINDS),
  node_attempt_id: nullableText.optional().default(null),
  session_id: nonempty,
  note_key: nonempty,
  payload: text,
  payload_sha256: nonempty,
  state: z.enum(WORKFLOW_DELIVERY_STATES),
  error: nullableText,
  created_at: integer,
  updated_at: integer,
  delivered_at: nullableInteger,
  payload_pruned_at: nullableInteger.optional().default(null),
});

/**
 * The run phase a CONFIRMED delivery of each kind leaves behind.
 *
 * A `Record` rather than the ternary chain this replaced, so a fifth delivery kind fails
 * typecheck here until somebody decides what state a run is in once that packet has landed -
 * the same reason the display vocabulary lives in one exhaustive map in `run-model.ts`.
 *
 * `unchanged_evidence_nudge` deliberately KEEPS `unchanged_evidence`. The nudge does not undo
 * the refusal, it asks the session to answer it; relabelling the phase `persona_feedback` would
 * tell the run detail page a review had been delivered when what was delivered was a refusal,
 * and would lose the one phase a human scanning stalled runs needs to see.
 */
const DELIVERY_RUN_PHASE: Record<WorkflowDeliveryKind, WorkflowRunPhase | null> = {
  persona_feedback: "persona_feedback",
  inspector_feedback: "inspector_findings",
  pr_handoff: "pr_handoff",
  unchanged_evidence_nudge: "unchanged_evidence",
  session_action: "session_action",
  // `null` means LEAVE THE PHASE ALONE, and this is the only kind that asks for it. Every
  // other packet moves the run into the state it created; a reminder creates no state. The
  // run is parked for the same reason it was parked a minute ago - a persona's findings, or
  // a pull-request handoff - and overwriting either with a phase of its own would report a
  // review that was never re-delivered, on a run whose whole problem is that nothing moved.
  parked_repair_reminder: null,
  evidence_readiness: "evidence_readiness",
  evidence_capture_repair: "image_evidence_capture",
  pull_request_draft_preflight: "pull_request_draft_preflight",
  pull_request_draft_capture_repair: "pull_request_draft_capture",
};

/**
 * The run STATUS a confirmed delivery of each kind leaves behind, when it is not the default
 * `waiting_for_session`.
 *
 * An action wait is its own status because the two are watched by different observers with
 * different budgets: `waiting_for_session` is a parked repair round the resumption sweep may
 * resubmit, while a delivered action must be resumed only by proving pickup and a settled
 * turn. Sharing the status would hand every action turn to the resumption observer.
 */
const DELIVERY_RUN_STATUS: Partial<Record<WorkflowDeliveryKind, WorkflowRun["status"]>> = {
  session_action: "waiting_for_action",
  evidence_readiness: "waiting_for_evidence_readiness",
  evidence_capture_repair: "blocked",
  pull_request_draft_capture_repair: "blocked",
};

export function parseWorkflowDeliveryRow(value: unknown): WorkflowDelivery {
  const row = parseShape("workflow_deliveries", WorkflowDeliveryRowSchema, value);
  const payloadLimit = row.kind === "session_action"
    ? WORKFLOW_LIMITS.sessionActionPacketBytes
    : WORKFLOW_LIMITS.eventPayloadBytes;
  if (utf8.encode(row.payload).byteLength > payloadLimit) {
    throw new WorkflowRowError("workflow_deliveries", row.id, "payload exceeds the delivery limit");
  }
  // The link is required for an action and refused for everything else. Stated as one
  // biconditional at the row boundary so an action packet can never be orphaned from the
  // attempt that owns it, and so no legacy kind can quietly acquire an attempt it does not
  // have - which would make recovery believe a pr_handoff was a graph node's action.
  if ((row.kind === "session_action") !== ((row.node_attempt_id ?? null) !== null)) {
    throw new WorkflowRowError(
      "workflow_deliveries",
      row.id,
      "only a session_action delivery names a node attempt, and it must name one",
    );
  }
  return {
    id: row.id,
    runId: row.run_id,
    submissionId: row.submission_id,
    kind: row.kind,
    nodeAttemptId: row.node_attempt_id ?? null,
    sessionId: row.session_id,
    noteKey: row.note_key,
    payload: row.payload,
    payloadSha256: row.payload_sha256,
    state: row.state,
    error: row.error,
    ...(row.kind === "session_action" && row.state === "refused" && { freshReviewCause: freshReviewCause(row.error) }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deliveredAt: row.delivered_at,
    payloadPrunedAt: row.payload_pruned_at ?? null,
  };
}

const WorkflowLlmCallRowSchema = z.object({
  id: nonempty,
  run_id: nonempty,
  submission_id: nonempty,
  node_attempt_id: nullableText,
  purpose: z.enum(WORKFLOW_LLM_PURPOSES),
  runner_id: z.enum(LLM_RUNNER_IDS),
  model_id: nonempty,
  effort: nullableText.optional(),
  attempt: positive,
  state: z.enum(WORKFLOW_LLM_CALL_STATES),
  started_at: integer,
  finished_at: nullableInteger,
  duration_ms: nullableInteger,
  input_bytes: integer.nonnegative(),
  output_bytes: integer.nonnegative(),
  cost_usd: z.number().finite().nonnegative().nullable(),
  error_code: boundedCode.nullable(),
});

export function parseWorkflowLlmCallRow(value: unknown): WorkflowLlmCall {
  const row = parseShape("workflow_llm_calls", WorkflowLlmCallRowSchema, value);
  return {
    id: row.id,
    runId: row.run_id,
    submissionId: row.submission_id,
    nodeAttemptId: row.node_attempt_id,
    purpose: row.purpose,
    runner: row.runner_id,
    model: row.model_id,
    ...withEffort(row.effort),
    attempt: row.attempt,
    state: row.state,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: row.duration_ms,
    inputBytes: row.input_bytes,
    outputBytes: row.output_bytes,
    costUsd: row.cost_usd,
    errorCode: row.error_code,
  };
}

const WorkflowEventRowSchema = z.object({
  owner_session_id: nullableText.optional(),
  owner_session_name: nullableText.optional(),
  id: positive,
  event_id: nullableText.optional().default(null),
  run_id: nonempty,
  ts: integer,
  event_kind: nonempty.max(200),
  payload_json: nonempty,
});

export function parseWorkflowEventRow(value: unknown): WorkflowEvent {
  const row = parseShape("workflow_events", WorkflowEventRowSchema, value);
  return {
    id: row.id,
    eventId: row.event_id ?? null,
    ...(row.owner_session_id && { owner: { sessionId: row.owner_session_id, name: row.owner_session_name ?? "" } }),
    runId: row.run_id,
    timestamp: row.ts,
    kind: row.event_kind,
    payload: parseJson(
      "workflow_events",
      row.id,
      "payload_json",
      row.payload_json,
      WorkflowJsonSchema,
      WORKFLOW_LIMITS.eventPayloadBytes,
    ),
  };
}

const WorkflowReadinessOverrideRowSchema = z.object({
  id: nonempty,
  submission_id: nonempty,
  request_id: nonempty.max(200),
  actor: z.literal("operator"),
  reason: nonempty.max(WORKFLOW_LIMITS.readinessOverrideReason),
  acknowledged_risk: z.union([z.literal(0), z.literal(1)]),
  created_at: integer,
});

function parseWorkflowReadinessOverrideRow(value: unknown): WorkflowSubmissionReadinessOverride {
  const row = parseShape(
    "workflow_submission_readiness_overrides",
    WorkflowReadinessOverrideRowSchema,
    value,
  );
  return {
    id: row.id,
    submissionId: row.submission_id,
    requestId: row.request_id,
    actor: row.actor,
    reason: row.reason,
    acknowledgedRisk: row.acknowledged_risk === 1,
    createdAt: row.created_at,
  };
}

const WorkflowBindingClaimRowSchema = z.object({
  source_key: nonempty.max(WORKFLOW_LIMITS.externalSourceKey),
  source_kind: WorkflowExternalSourceKindSchema,
  source_id: nonempty.max(WORKFLOW_LIMITS.externalSourceId),
  binding_id: nonempty,
  created_at: integer,
});

export function parseWorkflowBindingClaimRow(value: unknown): WorkflowBindingClaim {
  const row = parseShape("workflow_binding_claims", WorkflowBindingClaimRowSchema, value);
  return {
    kind: row.source_kind,
    sourceKey: row.source_key,
    sourceId: row.source_id,
    bindingId: row.binding_id,
    createdAt: row.created_at,
  };
}

function diagnose(error: unknown): void {
  workflowLog("error", {
    event: "malformed_durable_row",
    error: error instanceof WorkflowRowError ? error.table : "unknown",
  });
}

function readFullWorkflowContext(
  context: WorkflowJson,
  status: WorkflowSubmission["status"] | string,
):
  | { kind: "captured"; context: WorkflowContextSnapshot }
  | { kind: "not_captured" | "corrupt" } {
  const parsed = WorkflowContextSnapshotSchema.safeParse(context);
  if (parsed.success) return { kind: "captured", context: parsed.data };
  if (
    context !== null
    && typeof context === "object"
    && !Array.isArray(context)
    && Object.keys(context).length === 0
    && ["capturing", "cancelled", "failed"].includes(status)
  ) {
    return { kind: "not_captured" };
  }
  return { kind: "corrupt" };
}

function runContextState(
  submissions: WorkflowSubmission[],
): WorkflowRunDetail["contextState"] {
  let latestFull: WorkflowRunDetail["contextState"] | null = null;
  for (const submission of submissions) {
    if (submission.mode === "inspector_only") {
      if (!WorkflowInspectorOnlyContextSchema.safeParse(submission.context).success) {
        diagnose(new WorkflowRowError(
          "workflow_submissions",
          submission.id,
          "context_json is not a valid GitHub Inspector-only context",
        ));
        return "corrupt";
      }
      continue;
    }
    const context = readFullWorkflowContext(submission.context, submission.status);
    if (context.kind === "corrupt") {
      diagnose(new WorkflowRowError(
        "workflow_submissions",
        submission.id,
        "context_json is not a captured workflow context",
      ));
      return "corrupt";
    }
    latestFull = context.kind;
  }
  if (latestFull) return latestFull;
  diagnose(new WorkflowRowError(
    "workflow_submissions",
    "(missing)",
    "run has no full-workflow submission",
  ));
  return "corrupt";
}

// Both End and Inspector can finish a run. Pin the conversation's generation in the
// terminal UPDATE itself, before another turn or a daemon restart can change the answer.
// A run completed before this column existed has no witnessed boundary.
const completionGenerationSql = `(SELECT c.generation FROM session_work_cycles c
  JOIN workflow_bindings b ON b.note_key = c.logical_key WHERE b.id = workflow_runs.binding_id)`;

function transaction<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw error;
  }
}

export interface PersonaInsert extends Omit<CreatePersona, "effort"> {
  /** Optional for the reason `provenance` is: most inserts take the provider default. */
  effort?: CreatePersona["effort"];
  id: string;
  normalizedName: string;
  createdAt: number;
  updatedAt: number;
  /**
   * Absent for the ordinary authored Persona, which is why this is optional rather than
   * `| null` at every call site: "created in the editor" is the common case and stating it
   * would be noise on every caller but one.
   */
  provenance?: PersonaProvenance | null;
}

/**
 * `provenance` is here and NOT on `UpdatePersona`, which is the point.
 *
 * A patch reaches this type from two directions: the browser's PATCH body, parsed by
 * `UpdatePersonaSchema`, and the manager's own re-import. Only the second may write
 * provenance - a browser that could put a path and a hash in a Persona edit could claim any
 * file as any Persona's upstream, and every later drift check would agree with it.
 */
export type PersonaPatch = Omit<UpdatePersona, "expectedRevision" | "name"> & {
  name?: string;
  normalizedName?: string;
  provenance?: PersonaProvenance | null;
};

type WorkflowDeliveryInsert = Pick<
  WorkflowDelivery,
  "id" | "runId" | "submissionId" | "kind" | "sessionId" | "noteKey" | "payload" | "payloadSha256"
> & {
  /** Required for `session_action` and refused for every other kind. */
  nodeAttemptId?: string | null;
};

export type PersonaStoreWrite =
  | { ok: true; persona: Persona }
  | {
      ok: false;
      /** `builtin` is "this Persona ships with the app", the one refusal a retry cannot clear. */
      reason: "not_found" | "revision_conflict" | "name_conflict" | "archived" | "builtin";
      current: Persona | null;
    };

export interface SessionActionInsert extends CreateSessionAction {
  id: string;
  normalizedName: string;
  createdAt: number;
  updatedAt: number;
}

export type SessionActionPatch =
  Omit<UpdateSessionAction, "expectedRevision" | "name"> & {
    name?: string;
    normalizedName?: string;
  };

/**
 * The Command catalog's refusals.
 *
 * A shorter vocabulary than the two catalogs beside it, and every omission is a rule this
 * catalog does not have: slots are built in, so there is no `builtin` refusal to make (every
 * row is), no `archived`, and no `name_conflict` - a slot's identity is its append-only id.
 * `not_found` therefore means only "that is not one of the four", which is a caller mistake
 * rather than a race.
 */
export type WorkflowCommandStoreWrite =
  | { ok: true; view: WorkflowCommandView }
  | {
      ok: false;
      reason: "not_found" | "revision_conflict" | "duplicate_override" | "invalid_recipe";
      current: WorkflowCommandView | null;
    };

/**
 * Deliberately the same refusal vocabulary as `PersonaStoreWrite`, not a wider one. The two
 * catalogs answer to the same CAS, name-reservation and built-in rules, and a route that had
 * to translate two error sets would be the place they quietly diverged.
 */
export type SessionActionStoreWrite =
  | { ok: true; action: SessionAction }
  | {
      ok: false;
      /** `builtin` is "this action ships with the app", the one refusal a retry cannot clear. */
      reason: "not_found" | "revision_conflict" | "name_conflict" | "archived" | "builtin";
      current: SessionAction | null;
    };

type WorkflowDefaultedPolicyField = "resumptionPolicy" | "evidenceReadinessPolicy";

export interface WorkflowInsert extends Omit<CreateWorkflow, WorkflowDefaultedPolicyField> {
  resumptionPolicy?: CreateWorkflow["resumptionPolicy"];
  evidenceReadinessPolicy?: CreateWorkflow["evidenceReadinessPolicy"];
  engine?: WorkflowEngine;
  copiedFrom?: string | null;
  id: string;
  normalizedName: string;
  createdAt: number;
  updatedAt: number;
}

export type WorkflowPatch = Omit<UpdateWorkflow, "expectedDraftRevision" | "name"> & {
  name?: string;
  normalizedName?: string;
};

export type WorkflowStoreWrite =
  | { ok: true; workflow: WorkflowDefinition }
  | {
      ok: false;
      /** `builtin` is "this workflow ships with the app", the one refusal a retry cannot clear. */
      reason:
        | "not_found"
        | "revision_conflict"
        | "name_conflict"
        | "archived"
        | "not_archived"
        | "active_binding"
        | "builtin"
        /** A round limit can be set in place only on a built-in; a copy edits its own draft. */
        | "not_builtin";
      current: WorkflowDefinition | null;
    };

/**
 * A hard delete cannot report the row it removed as live state, so it says so in its own
 * shape rather than borrowing `WorkflowStoreWrite`'s `workflow` - which every other caller
 * reads as "the definition as it now stands" and hands to `summary()` for an SSE upsert.
 * The removed row rides along only so the manager can name it in the `workflow_remove` event.
 */
export type WorkflowDeleteWrite =
  | { ok: true; workflow: WorkflowDefinition }
  | {
      ok: false;
      /** `published` and `builtin` are the two refusals a retry can never clear. */
      reason: "not_found" | "revision_conflict" | "published" | "builtin";
      current: WorkflowDefinition | null;
    };

export type WorkflowPublishWrite =
  | { ok: true; workflow: WorkflowDefinition; version: WorkflowVersion; idempotent: boolean }
  | {
      ok: false;
      reason: "not_found" | "revision_conflict" | "publish_request_id_required" | "archived" | "validation" | "builtin";
      current: WorkflowDefinition | null;
      diagnostics?: WorkflowDiagnostic[];
    };

/** What `publishPreview` says a publish of this draft would produce. It writes nothing. */
export type WorkflowPublishPreview =
  | {
      ok: true;
      workflow: WorkflowDefinition;
      /** The version an apply would insert, or the existing one when `alreadyPublished`. */
      version: number;
      fingerprint: string;
      graph: PublishedWorkflowGraph;
      alreadyPublished: boolean;
    }
  | {
      ok: false;
      reason: "not_found" | "revision_conflict" | "archived" | "validation" | "builtin";
      current: WorkflowDefinition | null;
      diagnostics?: WorkflowDiagnostic[];
    };

export interface WorkflowBindingInsert {
  id: string;
  workflowVersionId: string;
  noteKey: string;
  sessionId: string;
  sessionAgent: string;
  sessionName: string;
  sessionCwd: string | null;
  sessionRepoRoot: string | null;
  /**
   * Which checkout this binding reviews; omitted means the session's own, which is what every
   * caller but the per-repo sibling path wants. Optional rather than required so the six
   * existing insert sites read exactly as they did.
   */
  repoRoot?: string;
  triggerMode: WorkflowBinding["triggerMode"];
  deliveryMode: WorkflowBinding["deliveryMode"];
  maxRepairRounds: number;
  judgeRepairPolicy?: WorkflowJudgeRepairPolicy | null;
  now: number;
}

/**
 * `triggerSource` is required on both inserts, not defaulted.
 *
 * It used to be a `manual` literal written inside the SQL, which meant a second caller was
 * one forgotten argument away from filing its runs as an operator's own. Making it a
 * required input costs each existing manual call site one explicit word and makes a missing
 * source a typecheck failure rather than a durable misattribution.
 */
export interface WorkflowRunInsert {
  id: string;
  binding: WorkflowBinding;
  triggerSource: WorkflowTriggerSource;
  triggerKey: string;
  now: number;
  /**
   * The artifact an externally sourced run is entitled to review, pinned INSIDE the creating
   * transaction.
   *
   * It is a field on the insert rather than a follow-up call because those are two halves of
   * one fact. Pinned afterwards, a crash in between leaves a run holding a submission but no
   * expected commit - and the retry, finding nothing pinned, would accept whatever commit it
   * was handed and review an artifact nobody originally selected. Committing them together
   * removes that state rather than coping with it.
   */
  externalExpectation?: WorkflowCaptureExpectation;
  /**
   * What the human asked for, read before this transaction and frozen inside it.
   *
   * On the insert rather than a follow-up write for the same reason `externalExpectation` is:
   * a run that exists without one would, on the retry, be filled in from whatever the Goal
   * says by then - and "by then" is exactly the window a repair packet lands in.
   *
   * REQUIRED, and a real snapshot: there is no spelling of "create this run without an ask".
   *
   * Creation is the one moment the ask can honestly be captured, so a run that cannot supply
   * one must not be created - the manager refuses instead. An optional field, or a marker
   * meaning "no ask", would both end at the same SQL NULL as a genuine pre-migration row, and
   * nothing afterwards could tell a brand-new run permanently reading the mutable live Goal
   * from historical data that is entitled to. The legacy shape is reachable only by DEMOTING a
   * row - nulling the column, which is precisely what an upgrade leaves behind - and never by
   * creating one.
   *
   * The identity is NOT part of this input. `frozenIntentJson` derives it from the fields, so
   * a caller cannot mint a snapshot whose fingerprint disagrees with the ask it names.
   */
  intent: WorkflowRunIntentInput;
}

interface WorkflowSubmissionInsertBase {
  id: string;
  runId: string;
  round: number;
  triggerSource: WorkflowTriggerSource;
  triggerKey: string;
  /** Shared by sibling repository submissions created for one completion boundary. */
  evidenceGroupKey?: string;
  context: WorkflowJson;
  evidence: WorkflowJson;
  mode?: WorkflowSubmission["mode"];
  evidenceFingerprint?: string;
  prHeadSha?: string | null;
  status?: WorkflowSubmission["status"];
  now: number;
}

type WorkflowSubmissionInsert = WorkflowSubmissionInsertBase & {
  /** Server-owned origin. The variant derives the complete persisted provenance tuple. */
  origin: WorkflowSubmissionOrigin;
  reserveEvidence?: boolean;
};

type WorkflowRootSubmissionInsert = WorkflowSubmissionInsertBase;

export interface WorkflowStagedEvidenceWrite {
  id: string;
  clientItemId: string;
  replacesClientItemId?: string;
  sourceKind: "agent" | "upload" | "retained" | "command";
  retainedSubmissionId?: string;
  /** Omitted by historical/image-only callers and therefore defaults to `image`. */
  evidenceKind?: "image" | "text";
  sourceRoot: string;
  sourceLocator: string;
  /** Present only for bounded command output supplied directly through the evidence tool. */
  inlineContent?: string | null;
  /** Present only for command evidence; never recovered from the retained display text. */
  commandExitCode?: number | null;
  displayName: string;
  caption: string;
  repositoryScope: string;
  mimeType: WorkflowEvidenceImage["mimeType"] | "text/plain";
  bytes: number;
  sha256: string;
}

export interface WorkflowStagedEvidenceCoverageWrite extends WorkflowEvidenceCoverageClaim {
  id: string;
  sourceRoot: string;
}

export interface WorkflowReservedEvidence extends WorkflowStagedEvidenceWrite {
  generation: number;
  ordinal: number;
}

/**
 * One frozen item a later submission may carry, with what it takes to re-check it.
 *
 * `sourceKind`, `sourceRoot` and `sourceLocator` are null when the staging row that
 * registered the bytes is gone. The bytes are still carryable; they simply cannot be
 * re-verified against a source that no longer exists to be read.
 */
export interface WorkflowInheritableEvidence {
  kind: "image" | "text";
  stagingId: string;
  sha256: string;
  sourceKind: string | null;
  sourceRoot: string | null;
  sourceLocator: string | null;
}

/**
 * Submission-local primary key for a captured or carried row. Text artifacts expose a
 * separate citation ID so references can survive a repair that retains the same proof.
 */
export function frozenEvidenceId(
  prefix: "img" | "txt",
  submissionId: string,
  stagingId: string,
): string {
  return `${prefix}_${createHash("sha256")
    .update(`${submissionId}\0${stagingId}`).digest("hex").slice(0, 32)}`;
}

export interface WorkflowSubmissionImageWrite {
  id: string;
  stagingId: string;
  inheritedFrom?: WorkflowEvidenceInheritance | null;
  ordinal: number;
  displayName: string;
  caption: string;
  repositoryScope: string;
  mimeType: WorkflowEvidenceImage["mimeType"];
  bytes: number;
  sha256: string;
  storageRelativePath: string;
  createdAt: number;
}

/** Cite the registered item and its exact bytes across captures, including explicit restaging. */
function textCitationId(stagingId: string, sha256: string): string {
  return "txt_" + createHash("sha256").update(JSON.stringify([stagingId, sha256])).digest("hex").slice(0, 32);
}

export const LOCAL_REPORT_STAGING_PREFIX = "local-report-";

/** Only an automatic report can have a path-only predecessor in a legacy manifest. */
export function legacyLocalReportStagingId(stagingId: string, path: string): string | null {
  return stagingId.startsWith(LOCAL_REPORT_STAGING_PREFIX)
    ? LOCAL_REPORT_STAGING_PREFIX + createHash("sha256").update(path).digest("hex") : null;
}

export interface WorkflowSubmissionTextArtifactWrite {
  stagingId: string;
  ordinal: number;
  displayName: string;
  caption: string;
  repositoryScope: string;
  mimeType: "text/plain";
  bytes: number;
  sha256: string;
  content: string;
  createdAt: number;
}

export interface WorkflowExternalClaimInput {
  sourceKind: WorkflowExternalSourceKind;
  sourceKey: string;
  sourceId: string;
  /** Used only when the claim is new. An existing claim keeps the binding it already owns. */
  binding: WorkflowBindingInsert;
  now: number;
}


export interface WorkflowRetentionResult {
  compactedRunIds: string[];
  deletedRunIds: string[];
  failedRunCount: number;
  finishedBatchFull: boolean;
}

export interface WorkflowSettingsCatalogRestore {
  personas: readonly SettingsBackupPersona[];
  sessionActions: readonly SettingsBackupSessionAction[];
  workflowCommands: readonly SettingsBackupWorkflowCommand[];
  workflows: readonly SettingsBackupWorkflowDefinition[];
  workflowVersions: readonly SettingsBackupWorkflowVersion[];
}

export type WorkflowExternalClaimResult =
  | { ok: true; claim: WorkflowBindingClaim; binding: WorkflowBinding; created: boolean }
  | {
      ok: false;
      reason: "note_conflict" | "binding_missing";
      /** The active binding that already owns the note key, when that is the reason. */
      conflict: WorkflowBinding | null;
    };

export interface WorkflowAttemptInsert {
  id: string;
  submissionId: string;
  nodeId: string;
  attempt: number;
  state: WorkflowNodeAttempt["state"];
  persona: WorkflowNodeAttempt["persona"];
  /** Required whenever `state` is `waiting`; refused beside a Persona snapshot. */
  sessionAction?: SessionActionSnapshot | null;
  /** The waiting attempt's initial observation state, written with the row. */
  sessionActionState?: SessionActionAttemptState | null;
  /** Frozen for Personas and Local Inspector under the reviewer policy. */
  checkEvidence?: readonly WorkflowCheckEvidence[];
  reviewInput?: WorkflowPersonaReviewInput;
  inputFingerprint: string;
  retryAt?: number | null;
  error?: string | null;
  now: number;
}

/** Everything the continuation transaction needs to reserve and seed one child segment. */
export interface WorkflowContinuationInput {
  /** The waiting action attempt whose completion authorizes this segment. */
  attemptId: string;
  /** The child submission's id, minted by the caller so recovery can find it again. */
  submissionId: string;
  triggerKey: string;
  now: number;
}

export type WorkflowContinuationReservation =
  | { ok: true; submission: WorkflowSubmission; parent: WorkflowSubmission; idempotent: boolean }
  | {
      ok: false;
      reason: "attempt_not_waiting" | "parent_superseded" | "run_terminal" | "already_continued";
    };

export interface ForemanCompletionStoreInput {
  /** Exact non-human transcript records excluded during the current freeze, by native id. */
  excludedDecisions?: ReadonlyMap<string, string>;
  continuationStillMatches?: (deadline: number) => boolean;
  /** Includes targets without a publication of their own when a sibling's probe yielded. */
  expectedLatestRunId?: string | null;
  /** The completed run whose checkout was probed, including a changed or unreadable checkout. */
  publicationComparison?: {
    runId: string;
    stillMatches: (deadline: number) => boolean;
    handoffDue: boolean;
    pendingCi?: () => { prKey: string; headSha: string; observedAt: number; episodeId: string } | null;
    /** The ledger readback that supplied the published head when the action retained none. */
    readback?: { prKey: string; headSha: string; observedAt: number };
  };
  /**
   * A completed run on this binding that already created or pinned an associated pull request.
   * Subsequent automatic Foreman claims for post-PR commits or repairs attach to that run as
   * `already_claimed` instead of starting another workflow run.
   */
  completedPullRequestLatch?: {
    runId: string;
    prKey: string;
    prUrl: string | null;
    /** True for chat tasks, which may later start a fresh review for a new human objective. */
    requireSameIntent: boolean;
  };
  /** Resolved by the manager before the claim is offered. A claim never creates a binding. */
  binding: WorkflowBinding;
  completionKind: "drain" | "prompted";
  marker: string;
  expectedWorkCycle: { logicalKey: string; generation: number } | null;
  summary: string;
  evidenceFingerprint: string;
  /** Same completion boundary across every repository sibling. */
  evidenceGroupKey?: string;
  expectedIntent: SessionIntentGuard | null;
  /** Verified conversation ownership, including when this run targets a secondary repo. */
  expectedPlanPublication?: PlanPublicationContext;
  runId: string;
  submissionId: string;
  /**
   * Whether this claim spends the completion boundary. Defaults to true, which is what every
   * single-repo claim is and what every caller before per-repo runs meant.
   *
   * A multi-repo task's turn offers ONE proof to one binding per repository it changed, and
   * the boundary is one boundary however many repositories it touched. The first claim consumes
   * the once-only guard; the rest pass `false` and ride the same proof, because consuming a
   * guard that is no longer armed throws - correctly, since a second spend of one boundary is
   * exactly what that guard exists to refuse.
   */
  retireGuard?: boolean;
  /**
   * The CONVERSATION's working directory, for the Foreman queue row a prompted claim creates
   * when none exists yet.
   *
   * Defaults to the binding's own checkout, which for every binding but a secondary
   * repository's IS the conversation's. For that one it must not be: a Foreman queue belongs
   * to the session and its `cwd` is where Foreman runs, so seeding it with an attached
   * repository's worktree would point the queue at a checkout the agent is not standing in.
   */
  guardCwd?: string | null;
  /**
   * The frozen intent for the run this claim may create, read before the transaction.
   *
   * Also compared with the latest completed publication before reusing it. A repair round
   * of an active run reviews against the intent that run already froze. Real intent fields for the reason
   * `WorkflowRunInsert.intent` requires them, with the identity derived rather than supplied,
   * and the manager refuses the claim before offering it when the conversation cannot be read.
   */
  intent: WorkflowRunIntentInput;
  now: number;
}

export type ForemanCompletionStoreResult =
  | {
      result: Extract<
        import("@shared/workflow.ts").WorkflowCompletionClaimResult,
        { claimed: false }
      >;
      binding: WorkflowBinding;
      run: null;
      submission: null;
      created: false;
      previousFingerprint: undefined;
    }
  | {
      result: Exclude<
        import("@shared/workflow.ts").WorkflowCompletionClaimResult,
        { claimed: false }
      >;
      binding: WorkflowBinding;
      run: WorkflowRun;
      submission: WorkflowSubmission | null;
      created: boolean;
      previousFingerprint: string | undefined;
    };

/**
 * May a coverage claim cite this evidence item as proof?
 *
 * `all`-scoped evidence documents every issued checkout, so it satisfies any claim. Anything
 * else has to agree with the claim on both halves of the scope: the issued slot, and the root
 * that slot resolved to. Naming the rule once is deliberate - staging and reservation both ask
 * it, and a submission frozen under a looser reading than the one that admitted the claim is
 * exactly the drift this guards against.
 */
function coverageLinkSatisfiesScope(
  item: { repositoryScope: string; sourceRoot: string },
  claimScope: string,
  claimSourceRoot: string | undefined,
): boolean {
  if (item.repositoryScope === "all") return true;
  return claimScope !== "all"
    && item.repositoryScope === claimScope
    && item.sourceRoot === claimSourceRoot;
}

/**
 * Why a coverage set failed its schema, in the caller's terms.
 *
 * The limits are the reachable failure and worth naming precisely, but they are not the only
 * one: a bad proof class, an unexpected link role or a malformed scope all land here too, and
 * telling that caller to shorten a list it never over-filled sends it to repair the wrong
 * thing. The first issue Zod reports is the one to hand back.
 */
function coverageSchemaReason(error: unknown): string {
  const issue = error instanceof z.ZodError ? error.issues[0] : undefined;
  if (!issue) {
    return `it must stay within ${WORKFLOW_EVIDENCE_COVERAGE_LIMITS.maxClaims} claims and`
      + ` ${WORKFLOW_EVIDENCE_COVERAGE_LIMITS.aggregateJsonBytes} UTF-8 bytes, with one entry`
      + " per criterion id";
  }
  const where = issue.path.length > 0 ? ` (at ${issue.path.join(".")})` : "";
  return `${issue.message}${where}`;
}

/**
 * Does an unchanged row need its intent-episode stamp moved to the episode registering it now?
 *
 * A null `episodeKey` is "this session's intent does not resolve at this instant" - the state
 * between a prompt arriving and the refiner reconciling it - and not "this evidence belongs to
 * no episode". Treating it as the latter would let a re-registration during that window erase a
 * real stamp, and `promptedRegisteredEvidence` would then drop the evidence from the very
 * verification it was captured for. So an unknown episode leaves provenance alone; only a known
 * one moves it.
 */
/** Null fields follow the defaults in the installed build. */
interface BuiltinRoundLimit {
  maxRepairRounds: number | null;
  judgeRepairPolicy: WorkflowJudgeRepairPolicy | null;
  updatedAt: number;
}

/** Apply installation defaults to binding reads without editing the immutable catalog. */
export const BUILTIN_WORKFLOWS_FOR_BINDING: readonly BuiltinWorkflow[] = BUILTIN_WORKFLOWS.map(({ definition, versions }) => {
  const { maxRepairRounds, judgeRepairPolicy } = definition.bindingDefaults;
  return {
    definition,
    versions: versions.map((version) => ({
      ...version,
      bindingDefaults: { ...version.bindingDefaults, maxRepairRounds, judgeRepairPolicy },
    })),
  };
});

/** New bindings can pin any version of a built-in, so all versions offer the same limits. */
function withBuiltinRoundLimit(
  builtin: BuiltinWorkflow,
  limit: BuiltinRoundLimit | undefined,
): BuiltinWorkflow {
  if (!limit) return builtin;
  const defaults = builtin.definition.bindingDefaults;
  const shippedJudge = defaults.judgeRepairPolicy ?? DEFAULT_WORKFLOW_JUDGE_REPAIR_POLICY;
  const roundsChanged = limit.maxRepairRounds !== null && limit.maxRepairRounds !== defaults.maxRepairRounds;
  const judgeChanged = limit.judgeRepairPolicy !== null && !isDeepStrictEqual(limit.judgeRepairPolicy, shippedJudge);
  const applyLimits = <T extends { bindingDefaults: WorkflowDefinition["bindingDefaults"] }>(item: T): T => ({
    ...item,
    bindingDefaults: {
      ...item.bindingDefaults,
      ...(roundsChanged ? { maxRepairRounds: limit.maxRepairRounds! } : {}),
      ...(judgeChanged ? { judgeRepairPolicy: limit.judgeRepairPolicy! } : {}),
    },
  });
  return {
    definition: {
      ...applyLimits(builtin.definition),
      updatedAt: Math.max(builtin.definition.updatedAt, limit.updatedAt),
      ...(roundsChanged ? { shippedMaxRepairRounds: defaults.maxRepairRounds } : {}),
      ...(judgeChanged ? { shippedJudgeRepairPolicy: shippedJudge } : {}),
    },
    versions: roundsChanged || judgeChanged ? builtin.versions.map(applyLimits) : builtin.versions,
  };
}

/**
 * A V2 built-in starts from the limits its V1 twin has here, so a limit you set on one counts for
 * the other until you set one there. What it starts from is its shipped value, not a change.
 */
function withTwinRoundLimit(builtin: BuiltinWorkflow, limits: ReadonlyMap<string, BuiltinRoundLimit>): BuiltinWorkflow {
  const twin = v1TwinOf(builtin.definition.id);
  const limit = twin === null ? undefined : limits.get(twin);
  if (!limit) return builtin;
  const { shippedMaxRepairRounds: _rounds, shippedJudgeRepairPolicy: _judges, ...limited } = withBuiltinRoundLimit(builtin, limit).definition;
  return { definition: limited, versions: withBuiltinRoundLimit(builtin, limit).versions };
}

// Retain only the identities and sizes needed to check whether a retry fits.
const refusalItemId = nonempty.max(WORKFLOW_TEXT_EVIDENCE_LIMITS.clientItemIdChars);
const TextRetrySchema = z.object({
  items: z.array(z.object({
    clientItemId: refusalItemId,
    sourceKind: z.enum(["agent", "command"]),
    repositoryScope: WorkflowEvidenceRepositoryScopeSchema,
    bytes: positive.max(WORKFLOW_TEXT_EVIDENCE_LIMITS.maxBytesPerArtifact),
  })).min(1).max(WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount),
  // A swap may withdraw text or replace it with an image under the same ID.
  removedIds: z.array(refusalItemId).max(WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount + WORKFLOW_IMAGE_LIMITS.maxCount),
});
const TextRefusalSchema = z.object({
  binding: nonempty,
  version: nonempty,
  episode: nonempty,
  requests: z.array(TextRetrySchema).min(1).max(WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount),
});
type TextRefusal = z.infer<typeof TextRefusalSchema>;

function sameRefusalContract(refusal: TextRefusal, binding: WorkflowBinding, episode: string): boolean {
  return refusal.binding === binding.id && refusal.version === binding.workflowVersionId && refusal.episode === episode;
}

function restampsEpisode(stamped: string | null, episodeKey: string | null): boolean {
  return episodeKey !== null && stamped !== episodeKey;
}

/**
 * Marks a run-budget reservation a session's Command configuration forgave. Not a slot name,
 * so the budget's `check_run_slot = <slot>` counts skip it; see `forgiveCheckRuns`.
 */
const FORGIVEN_CHECK_RUN_PREFIX = "forgiven:";

type SubmissionCapture = {
  context: WorkflowJson;
  evidence: WorkflowJson;
  fingerprint?: string;
  repositoryFingerprint?: string;
  readiness?: WorkflowEvidenceReadinessResult | null;
};

/**
 * The resumption failures the sweep has seen in a row for one run, as two counts - `count`, the
 * run of the current reason, and `consecutive`, every failure whatever the reason - on either
 * of its two branches: `resumption_failed` for a parked `waiting_for_session` run, and
 * `evidence_readiness_resumption_failed` for an evidence-readiness handoff. `kind` keeps the
 * two apart, so one branch never continues the other's count, and only the parked-run count
 * can block a run. See "Workflow resumption failure streak" in docs/database-and-migrations.md.
 *
 * `fingerprint` is the failure's identity over its full message, so the count is of one
 * reason repeating, not of failures in general.
 */
export const WorkflowResumptionFailureStreakSchema = z.object({
  kind: z.enum(["resumption_failed", "evidence_readiness_resumption_failed"]),
  submissionId: z.string().nullable(),
  fingerprint: z.string().min(1),
  /** The run of the CURRENT reason (`fingerprint`): what the identical-failure block counts. */
  count: z.number().int().positive(),
  /**
   * Every failure since this branch last succeeded on this round, whatever the reason. Paces
   * the log, caps Timeline entries, and on the parked-run branch blocks at 32.
   */
  consecutive: z.number().int().positive(),
  /**
   * Set before each resumption attempt and replaced only by that attempt's failure, so a
   * pending streak is one whose latest attempt has no known outcome. Readers do not continue
   * it. See `WorkflowManager.armResumptionAttempt`.
   */
  pending: z.boolean(),
}).strict();
export type WorkflowResumptionFailureStreak = z.infer<typeof WorkflowResumptionFailureStreakSchema>;

type RetentionSweep = ReturnType<typeof import("./retention.ts").resolveWorkflowRetention>;
export type LegacyRetentionCheck = { kind: "legacyRetention"; runId: string; keep: number };
function newCompactionProgress() {
  return {
    round: -1, segment: -1,
    packet: undefined as Generator<void> | undefined,
    readers: undefined as string | null | undefined,
    counts: {
      submissions: 0, diffBytes: 0, workingTreeStatusEntries: 0, transcriptMessages: 0,
      standardsDocuments: 0, imageCount: 0, imageBytes: 0, textArtifactCount: 0, textArtifactBytes: 0,
    },
  };
}

type FinishedRunCursor = { completedAt: number; id: string };

function inspectorAudit(row: Record<string, unknown>) {
  const audit = RepositoryQueryAuditMetadataSchema.parse(JSON.parse(String(row.audit_json)));
  if (audit.handles.length !== row.handles) throw new Error("Missing Inspector evidence handle");
  return audit;
}

export class WorkflowStore {
  readSource() {
    return { path: this.db.location(), workflows: this.builtinWorkflows === BUILTIN_WORKFLOWS_FOR_BINDING
      ? undefined : this.builtinWorkflows };
  }

  private compactionCursor?: FinishedRunCursor;
  private deletionCursor?: FinishedRunCursor;

  /** Publish domain writes before commit, including nested writes in an outer transaction. */
  private mutate<T>(
    change: () => T,
    notice: (result: T) => WorkflowMutation | readonly WorkflowMutation[] | null,
  ): T {
    return transaction(this.db, () => {
      const result = change();
      publishWorkflowMutation(this.db, this, () => notice(result));
      return result;
    });
  }

  /**
   * `builtins` is injectable for the contract tests, and defaults to what this build ships.
   *
   * It is a constructor parameter rather than a module-level read inside each method so a
   * test can prove the merge rules on a catalog it authored, without the four real documents
   * deciding what "a name an operator already took" means.
   */
  constructor(
    private readonly db: DatabaseSync = openDb(),
    private readonly builtins: readonly Persona[] = BUILTIN_PERSONAS,
    /** Injectable for the same reason `builtins` is: the merge rules are provable on a
     * fabricated catalog, so they do not depend on what the shipped graph happens to say. */
    private readonly builtinWorkflows: readonly BuiltinWorkflow[] = BUILTIN_WORKFLOWS_FOR_BINDING,
    private readonly builtinActions: readonly SessionAction[] = BUILTIN_SESSION_ACTIONS,
    /**
     * Which completion adapters this build can EXECUTE. Injectable for the reason the two
     * catalogs above are: the publish transaction's snapshot and atomicity rules have to be
     * provable without depending on which adapters happen to be shipping.
     *
     * A per-adapter map rather than the single boolean this replaced. Publishing is now a
     * question about the proof an action selected, not about the runtime as a whole: a
     * `session_turn` graph runs today while a `pull_request` graph is still refused, and one
     * flag cannot express both.
     */
    private readonly sessionActionCompletions: Record<
      SessionActionCompletionKind,
      Pick<SessionActionCompletionCapability, "available" | "unavailableReason">
    > = SESSION_ACTION_COMPLETION_CAPABILITIES,
  ) {}

  /**
   * The one draft validation, so the library card, the diagnostics route and Publish cannot
   * answer differently about the same draft.
   *
   * `catalogs` is optional only so Publish can pass the lists it already read INSIDE its own
   * transaction; every other caller reads them here.
   */
  validateDraft(
    workflow: Pick<WorkflowDefinition, "draft" | "completionPolicy" | "engine">,
    catalogs?: { personas: readonly Persona[]; sessionActions: readonly SessionAction[] },
  ): WorkflowValidationResult {
    const result = validateWorkflowGraph({
      graph: workflow.draft,
      personas: catalogs?.personas ?? this.personaCatalog(),
      sessionActions: catalogs?.sessionActions ?? this.sessionActionCatalog(),
      completionPolicy: workflow.completionPolicy,
      engine: workflowEngineOf(workflow),
      sessionActionCompletionCapabilities: this.sessionActionCompletions,
    });
    if (workflowEngineOf(workflow) !== "v2") return result;
    const unsupported = v2DraftDiagnostics(workflow.draft);
    return unsupported.length === 0
      ? result
      : { valid: false, diagnostics: [...result.diagnostics, ...unsupported] };
  }

  /**
   * Merge the shipped Personas into a set of rows.
   *
   * A stored Persona whose normalized name matches a built-in SHADOWS it, and that is a
   * migration accommodation with a narrow cause: an operator who imported one of these
   * documents by hand before it shipped built-in reserved that name durably, and their copy
   * - which they may have edited, and which their published versions name - has to keep it.
   * `create` and rename refuse a built-in's name, so no new shadow can appear. The shadowed
   * built-in stays addressable by id, because a draft or version may already point at it.
   *
   * Only a LIVE row shadows. Two reasons, and the second is a bug this shape rules out: an
   * archived Persona is retired, so it should not keep a shipped role out of new stages; and
   * counting archived rows would make `listPersonas(true)` drop a built-in that
   * `listPersonas(false)` still lists, so the archived listing - which is what the SSE
   * snapshot is built from - would stop being a superset of the active one.
   */
  /**
   * Library order: by ORIGIN first, then by name.
   *
   * The origin tier is what stops eleven role documents an operator did not write from being
   * interleaved alphabetically through the reviewers they did. It is applied here, in the one
   * place both `listPersonas` and `personaCatalog` pass through, so the sidebar, the pickers and
   * a workflow's reviewer choices cannot disagree about order.
   *
   * Name and id still decide within a tier, so the ordering stays total and stable: two
   * Personas of the same origin sort exactly as they always did.
   */
  private sortPersonas(personas: Persona[]): Persona[] {
    return personas.sort((a, b) =>
      personaOriginRank(a) - personaOriginRank(b)
      || a.normalizedName.localeCompare(b.normalizedName, "en-US")
      || a.id.localeCompare(b.id));
  }

  private resolvedBuiltins(): Persona[] {
    const overrides = this.db.prepare("SELECT * FROM persona_builtin_overrides").all();
    const byId = new Map(overrides.map(row => [row.persona_id, row]));
    return this.builtins.map(persona => {
      const override = byId.get(persona.id);
      return { ...persona, repositoryAccess: override?.repository_access === "read" ? "read" : "none",
        repositoryAccessRevision: Number(override?.revision ?? 0) };
    });
  }

  private withBuiltins(rows: Persona[]): Persona[] {
    return this.sortPersonas(
      personasForDisplay(rows.concat(this.resolvedBuiltins())),
    );
  }

  private withAddressableBuiltins(rows: Persona[]): Persona[] {
    return this.sortPersonas(rows.concat(this.resolvedBuiltins()));
  }

  private builtinPersona(id: string): Persona | null {
    return this.resolvedBuiltins().find((persona) => persona.id === id) ?? null;
  }

  private builtinPersonaNamed(normalizedName: string): Persona | null {
    return this.builtins.find((persona) => persona.normalizedName === normalizedName) ?? null;
  }

  listPersonas(includeArchived = false): Persona[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM personas
          ${includeArchived ? "" : "WHERE archived_at IS NULL"}
         ORDER BY normalized_name ASC, id ASC`,
      )
      .all() as unknown[];
    const out: Persona[] = [];
    for (const row of rows) {
      try {
        out.push(parsePersonaRow(row));
      } catch (error) {
        diagnose(error);
      }
    }
    // Built-ins are never archived, so they belong in both listings.
    return this.withBuiltins(out);
  }

  /**
   * Return every Persona that a durable draft may address.
   *
   * Unlike `listPersonas`, this catalog never applies live-row name shadowing. Shadowing is
   * only a display rule, while validation and Publish must continue resolving every built-in
   * id that may already be stored in a draft.
   */
  personaCatalog(): Persona[] {
    const rows = this.db
      .prepare(`SELECT * FROM personas ORDER BY normalized_name ASC, id ASC`)
      .all() as unknown[];
    const out: Persona[] = [];
    for (const row of rows) {
      try {
        out.push(parsePersonaRow(row));
      } catch (error) {
        diagnose(error);
      }
    }
    return this.withAddressableBuiltins(out);
  }

  /**
   * Every catalog document identity this database already knows about.
   *
   * Deliberately includes ARCHIVED rows, and that is the whole contract. An operator who
   * archives a supplied Persona has said they do not want it, and a boot-time sync that only
   * looked at live rows would hand it back on the next restart - which is the single worst
   * behaviour this feature could have. Presence of the key means "decided", never "present".
   *
   * Read through `parsePersonaRow` rather than by selecting the JSON column directly, so a blob
   * this build cannot understand degrades to no key by the same tolerant rule that governs every
   * other read of it. The cost of that degradation is one duplicate import an operator can
   * archive, which is strictly better than a malformed blob making a row invisible to the sync
   * forever.
   */
  personaSourceKeys(): Set<string> {
    const rows = this.db.prepare(`SELECT * FROM personas`).all() as unknown[];
    const keys = new Set<string>();
    for (const row of rows) {
      try {
        const key = parsePersonaRow(row).provenance?.sourceKey;
        if (key != null) keys.add(key);
      } catch (error) {
        diagnose(error);
      }
    }
    return keys;
  }

  /**
   * The live consumers that read a Persona's guidance at launch (`PersonaManager.uses`): the
   * resident profiles that are not archived and whose current revision names it, and the tasks
   * that name it and are not finished (`endedStatuses`). A failed task counts, because a retry
   * launches it again with the live Persona. Published versions and ensembles hold frozen
   * copies and are not uses.
   */
  personaUses(personaId: string, endedStatuses: readonly string[]): {
    residents: Array<{ profileId: string; name: string }>;
    tasks: Array<{ taskId: string; title: string; status: string }>;
  } {
    const residents = this.db.prepare(
      `SELECT p.id AS profileId, p.name AS name
         FROM resident_profiles p
         JOIN resident_profile_revisions r ON r.profile_id = p.id AND r.revision = p.revision
        WHERE p.archived_at IS NULL
          AND CASE WHEN json_valid(r.settings_json)
                THEN json_extract(r.settings_json, '$.persona.personaId') = ? END
        ORDER BY p.normalized_name, p.id`,
    ).all(personaId) as Array<{ profileId: string; name: string }>;
    const ended = endedStatuses.map(() => "?").join(", ");
    const tasks = this.db.prepare(
      `SELECT id AS taskId, title, status FROM tasks
        WHERE persona_id = ? ${ended ? `AND status NOT IN (${ended})` : ""}
        ORDER BY created_at, id`,
    ).all(personaId, ...endedStatuses) as Array<{ taskId: string; title: string; status: string }>;
    return {
      residents: residents.map(({ profileId, name }) => ({ profileId, name })),
      tasks: tasks.map(({ taskId, title, status }) => ({ taskId, title, status })),
    };
  }

  getPersona(id: string): Persona | null {
    const row = this.db.prepare(`SELECT * FROM personas WHERE id = ?`).get(id);
    if (!row) return this.builtinPersona(id);
    try {
      return parsePersonaRow(row);
    } catch (error) {
      diagnose(error);
      return null;
    }
  }

  insertPersona(input: PersonaInsert): PersonaStoreWrite {
    return transaction(this.db, () => {
      const shipped = this.builtinPersona(input.id);
      if (shipped) return { ok: false, reason: "builtin", current: shipped };
      const named = this.builtinPersonaNamed(input.normalizedName);
      if (named) return { ok: false, reason: "name_conflict", current: named };
      const conflict = this.db
        .prepare(`SELECT * FROM personas WHERE normalized_name = ?`)
        .get(input.normalizedName);
      if (conflict) {
        let current: Persona | null = null;
        try {
          current = parsePersonaRow(conflict);
        } catch (error) {
          diagnose(error);
        }
        return { ok: false, reason: "name_conflict", current };
      }
      this.db
        .prepare(
          `INSERT INTO personas (
             id, name, normalized_name, description, guidance_md, runner_id, model_id, effort, repository_access,
             revision, archived_at, created_at, updated_at, import_provenance_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.name,
          input.normalizedName,
          input.description,
          input.guidanceMarkdown,
          input.runner,
          input.model,
          input.effort ?? null,
          input.repositoryAccess ?? "none",
          input.createdAt,
          input.updatedAt,
          serializePersonaProvenance(input.provenance ?? null),
        );
      return { ok: true, persona: this.mustPersona(input.id) };
    });
  }

  setPersonaRepositoryAccess(id: string, revision: number, access: NonNullable<Persona["repositoryAccess"]>, now: number): PersonaStoreWrite {
    return transaction(this.db, () => {
      const current = this.getPersona(id);
      if (!current) return { ok: false, reason: "not_found", current: null };
      if (current.archivedAt !== null) return { ok: false, reason: "archived", current };
      if (current.repositoryAccessRevision !== revision) return { ok: false, reason: "revision_conflict", current };
      if (current.builtin) {
        this.db.prepare(`INSERT INTO persona_builtin_overrides(persona_id, repository_access, revision)
          VALUES (?, ?, ?) ON CONFLICT(persona_id) DO UPDATE SET
          repository_access=excluded.repository_access, revision=excluded.revision`).run(id, access, revision + 1);
      } else {
        this.db.prepare(`UPDATE personas SET repository_access=?, revision=revision+1, updated_at=? WHERE id=?`)
          .run(access, now, id);
      }
      return { ok: true, persona: this.getPersona(id)! };
    });
  }

  updatePersonaCas(
    id: string,
    expectedRevision: number,
    patch: PersonaPatch,
    updatedAt = Date.now(),
  ): PersonaStoreWrite {
    return transaction(this.db, () => {
      const shipped = this.builtinPersona(id);
      if (shipped) return { ok: false, reason: "builtin", current: shipped };
      const current = this.getPersonaInTransaction(id);
      if (!current) return { ok: false, reason: "not_found", current: null };
      if (current.archivedAt !== null) return { ok: false, reason: "archived", current };
      if (current.revision !== expectedRevision) {
        return { ok: false, reason: "revision_conflict", current };
      }
      if (patch.normalizedName !== undefined) {
        const named = this.builtinPersonaNamed(patch.normalizedName);
        if (named && named.normalizedName !== current.normalizedName) {
          return { ok: false, reason: "name_conflict", current: named };
        }
        const conflict = this.db
          .prepare(`SELECT id FROM personas WHERE normalized_name = ? AND id <> ?`)
          .get(patch.normalizedName, id);
        if (conflict) return { ok: false, reason: "name_conflict", current };
      }

      const assignments: string[] = [];
      const values: Array<string | number | null> = [];
      const add = (column: string, value: string | number | null): void => {
        assignments.push(`${column} = ?`);
        values.push(value);
      };
      if (patch.name !== undefined) add("name", patch.name);
      if (patch.normalizedName !== undefined) add("normalized_name", patch.normalizedName);
      if (patch.description !== undefined) add("description", patch.description);
      if (patch.guidanceMarkdown !== undefined) add("guidance_md", patch.guidanceMarkdown);
      if ("runner" in patch) add("runner_id", patch.runner ?? null);
      if ("model" in patch) add("model_id", patch.model ?? null);
      if ("effort" in patch) add("effort", patch.effort ?? null);
      // Presence, not truthiness, exactly like the two above: a re-import always names its new
      // provenance, and "no key" is how every other write says it is not touching this column.
      if ("provenance" in patch) {
        add("import_provenance_json", serializePersonaProvenance(patch.provenance ?? null));
      }
      assignments.push("revision = revision + 1", "updated_at = ?");
      values.push(updatedAt, id, expectedRevision);
      const result = this.db
        .prepare(
          `UPDATE personas SET ${assignments.join(", ")}
            WHERE id = ? AND revision = ? AND archived_at IS NULL`,
        )
        .run(...values);
      if (Number(result.changes) !== 1) {
        const latest = this.getPersonaInTransaction(id);
        return { ok: false, reason: "revision_conflict", current: latest };
      }
      return { ok: true, persona: this.mustPersona(id) };
    });
  }

  archivePersonaCas(id: string, expectedRevision: number, archivedAt = Date.now()): PersonaStoreWrite {
    return transaction(this.db, () => {
      const shipped = this.builtinPersona(id);
      if (shipped) return { ok: false, reason: "builtin", current: shipped };
      const current = this.getPersonaInTransaction(id);
      if (!current) return { ok: false, reason: "not_found", current: null };
      if (current.archivedAt !== null) return { ok: false, reason: "archived", current };
      if (current.revision !== expectedRevision) {
        return { ok: false, reason: "revision_conflict", current };
      }
      const result = this.db
        .prepare(
          `UPDATE personas
              SET archived_at = ?, updated_at = ?, revision = revision + 1
            WHERE id = ? AND revision = ? AND archived_at IS NULL`,
        )
        .run(archivedAt, archivedAt, id, expectedRevision);
      if (Number(result.changes) !== 1) {
        const latest = this.getPersonaInTransaction(id);
        return { ok: false, reason: "revision_conflict", current: latest };
      }
      return { ok: true, persona: this.mustPersona(id) };
    });
  }

  private getPersonaInTransaction(id: string): Persona | null {
    const row = this.db.prepare(`SELECT * FROM personas WHERE id = ?`).get(id);
    return row ? parsePersonaRow(row) : null;
  }

  private mustPersona(id: string): Persona {
    const persona = this.getPersonaInTransaction(id);
    if (!persona) throw new Error(`Persona ${id} disappeared during a workflow transaction`);
    return persona;
  }

  // ---- SessionActions ----
  //
  // The same five rules as Personas above, stated again rather than shared through a generic
  // helper. The two tables have different columns, different limits and a different strictness
  // on read (`completion_kind` fails the row where `runner_id` degrades), so a shared
  // implementation would be a parameter list longer than either method and would put the one
  // asymmetry that matters behind a flag.

  private sortSessionActions(actions: SessionAction[]): SessionAction[] {
    return actions.sort((a, b) =>
      a.normalizedName.localeCompare(b.normalizedName, "en-US") || a.id.localeCompare(b.id));
  }

  private withBuiltinActions(rows: SessionAction[]): SessionAction[] {
    return this.sortSessionActions(sessionActionsForDisplay(rows.concat(this.currentBuiltinActions())));
  }

  private withAddressableBuiltinActions(rows: SessionAction[]): SessionAction[] {
    return this.sortSessionActions(rows.concat(this.currentBuiltinActions()));
  }

  /**
   * The shipped actions as this machine runs them: an editable built-in carries the operator's
   * instruction when one is saved, with that row's revision, so every read - the library, a
   * draft's validation, Publish's snapshot, Grill me first's delivery - sees one text.
   */
  private currentBuiltinActions(): SessionAction[] {
    const rows = this.db
      .prepare(`SELECT action_id, prompt_md, revision, updated_at FROM builtin_session_action_overrides`)
      .all() as Array<{ action_id: string; prompt_md: string | null; revision: number; updated_at: number }>;
    if (rows.length === 0) return [...this.builtinActions];
    const overrides = new Map(rows.map((row) => [row.action_id, row]));
    return this.builtinActions.map((action) => {
      const row = action.editable ? overrides.get(action.id) : undefined;
      if (!row) return action;
      return {
        ...action,
        revision: Number(row.revision),
        updatedAt: Number(row.updated_at),
        ...(row.prompt_md === null ? {} : { promptMarkdown: row.prompt_md, customized: true }),
      };
    });
  }

  private builtinSessionAction(id: string): SessionAction | null {
    return this.currentBuiltinActions().find((action) => action.id === id) ?? null;
  }

  private builtinSessionActionNamed(normalizedName: string): SessionAction | null {
    return this.builtinActions.find((action) => action.normalizedName === normalizedName) ?? null;
  }

  /**
   * Save an editable built-in's instruction. Only the instruction moves: a patch that would
   * change the name, description, required skill or completion is refused as `builtin`,
   * because those are the shipped contract. The shipped text itself is stored as a reset.
   */
  private updateEditableBuiltinCas(
    current: SessionAction,
    expectedRevision: number,
    patch: SessionActionPatch,
    updatedAt: number,
  ): SessionActionStoreWrite {
    const contractMoves = (patch.name !== undefined && patch.name !== current.name)
      || (patch.description !== undefined && patch.description !== current.description)
      || ("requiredSkillId" in patch && (patch.requiredSkillId ?? null) !== current.requiredSkillId)
      || (patch.completion !== undefined && patch.completion.kind !== current.completion.kind);
    if (contractMoves) return { ok: false, reason: "builtin", current };
    if (current.revision !== expectedRevision) return { ok: false, reason: "revision_conflict", current };
    if (patch.promptMarkdown === undefined) return { ok: true, action: current };
    const shipped = this.builtinActions.find((action) => action.id === current.id);
    return this.writeBuiltinOverride(
      current,
      patch.promptMarkdown === shipped?.promptMarkdown ? null : patch.promptMarkdown,
      updatedAt,
    );
  }

  /** Put an editable built-in back on its shipped instruction. */
  resetBuiltinSessionActionCas(
    id: string,
    expectedRevision: number,
    updatedAt = Date.now(),
  ): SessionActionStoreWrite {
    return transaction(this.db, () => {
      const current = this.builtinSessionAction(id);
      if (!current) {
        const row = this.getSessionActionInTransaction(id);
        return { ok: false, reason: row ? "builtin" : "not_found", current: row };
      }
      if (!current.editable) return { ok: false, reason: "builtin", current };
      if (current.revision !== expectedRevision) return { ok: false, reason: "revision_conflict", current };
      return this.writeBuiltinOverride(current, null, updatedAt);
    });
  }

  private writeBuiltinOverride(
    current: SessionAction,
    promptMarkdown: string | null,
    updatedAt: number,
  ): SessionActionStoreWrite {
    this.db
      .prepare(
        `INSERT INTO builtin_session_action_overrides (action_id, prompt_md, revision, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(action_id) DO UPDATE SET
           prompt_md = excluded.prompt_md, revision = excluded.revision, updated_at = excluded.updated_at`,
      )
      .run(current.id, promptMarkdown, current.revision + 1, updatedAt);
    return { ok: true, action: this.builtinSessionAction(current.id)! };
  }

  listSessionActions(includeArchived = false): SessionAction[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM session_actions
          ${includeArchived ? "" : "WHERE archived_at IS NULL"}
         ORDER BY normalized_name ASC, id ASC`,
      )
      .all() as unknown[];
    const out: SessionAction[] = [];
    for (const row of rows) {
      try {
        out.push(parseSessionActionRow(row));
      } catch (error) {
        diagnose(error);
      }
    }
    // Built-ins are never archived, so they belong in both listings.
    return this.withBuiltinActions(out);
  }

  /**
   * Every SessionAction a durable draft may address.
   *
   * Unlike `listSessionActions`, this catalog never applies live-row name shadowing.
   * Shadowing is only a display rule, while validation and Publish must continue resolving
   * every built-in id that may already be stored in a draft.
   */
  sessionActionCatalog(): SessionAction[] {
    const rows = this.db
      .prepare(`SELECT * FROM session_actions ORDER BY normalized_name ASC, id ASC`)
      .all() as unknown[];
    const out: SessionAction[] = [];
    for (const row of rows) {
      try {
        out.push(parseSessionActionRow(row));
      } catch (error) {
        diagnose(error);
      }
    }
    return this.withAddressableBuiltinActions(out);
  }

  getSessionAction(id: string): SessionAction | null {
    const row = this.db.prepare(`SELECT * FROM session_actions WHERE id = ?`).get(id);
    if (!row) return this.builtinSessionAction(id);
    try {
      return parseSessionActionRow(row);
    } catch (error) {
      diagnose(error);
      return null;
    }
  }

  insertSessionAction(input: SessionActionInsert): SessionActionStoreWrite {
    return transaction(this.db, () => {
      const shipped = this.builtinSessionAction(input.id);
      if (shipped) return { ok: false, reason: "builtin", current: shipped };
      const named = this.builtinSessionActionNamed(input.normalizedName);
      if (named) return { ok: false, reason: "name_conflict", current: named };
      const conflict = this.db
        .prepare(`SELECT * FROM session_actions WHERE normalized_name = ?`)
        .get(input.normalizedName);
      if (conflict) {
        let current: SessionAction | null = null;
        try {
          current = parseSessionActionRow(conflict);
        } catch (error) {
          diagnose(error);
        }
        return { ok: false, reason: "name_conflict", current };
      }
      this.db
        .prepare(
          `INSERT INTO session_actions (
             id, name, normalized_name, description, prompt_md, required_skill_id,
             completion_kind, revision, archived_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)`,
        )
        .run(
          input.id,
          input.name,
          input.normalizedName,
          input.description,
          input.promptMarkdown,
          input.requiredSkillId,
          input.completion.kind,
          input.createdAt,
          input.updatedAt,
        );
      return { ok: true, action: this.mustSessionAction(input.id) };
    });
  }

  updateSessionActionCas(
    id: string,
    expectedRevision: number,
    patch: SessionActionPatch,
    updatedAt = Date.now(),
  ): SessionActionStoreWrite {
    return transaction(this.db, () => {
      const shipped = this.builtinSessionAction(id);
      if (shipped) {
        return shipped.editable
          ? this.updateEditableBuiltinCas(shipped, expectedRevision, patch, updatedAt)
          : { ok: false, reason: "builtin", current: shipped };
      }
      const current = this.getSessionActionInTransaction(id);
      if (!current) return { ok: false, reason: "not_found", current: null };
      if (current.archivedAt !== null) return { ok: false, reason: "archived", current };
      if (current.revision !== expectedRevision) {
        return { ok: false, reason: "revision_conflict", current };
      }
      if (patch.normalizedName !== undefined) {
        const named = this.builtinSessionActionNamed(patch.normalizedName);
        if (named && named.normalizedName !== current.normalizedName) {
          return { ok: false, reason: "name_conflict", current: named };
        }
        const conflict = this.db
          .prepare(`SELECT id FROM session_actions WHERE normalized_name = ? AND id <> ?`)
          .get(patch.normalizedName, id);
        if (conflict) return { ok: false, reason: "name_conflict", current };
      }

      const assignments: string[] = [];
      const values: Array<string | number | null> = [];
      const add = (column: string, value: string | number | null): void => {
        assignments.push(`${column} = ?`);
        values.push(value);
      };
      if (patch.name !== undefined) add("name", patch.name);
      if (patch.normalizedName !== undefined) add("normalized_name", patch.normalizedName);
      if (patch.description !== undefined) add("description", patch.description);
      if (patch.promptMarkdown !== undefined) add("prompt_md", patch.promptMarkdown);
      if ("requiredSkillId" in patch) add("required_skill_id", patch.requiredSkillId ?? null);
      if (patch.completion !== undefined) add("completion_kind", patch.completion.kind);
      assignments.push("revision = revision + 1", "updated_at = ?");
      values.push(updatedAt, id, expectedRevision);
      const result = this.db
        .prepare(
          `UPDATE session_actions SET ${assignments.join(", ")}
            WHERE id = ? AND revision = ? AND archived_at IS NULL`,
        )
        .run(...values);
      if (Number(result.changes) !== 1) {
        const latest = this.getSessionActionInTransaction(id);
        return { ok: false, reason: "revision_conflict", current: latest };
      }
      return { ok: true, action: this.mustSessionAction(id) };
    });
  }

  /**
   * Soft archive. The row STAYS, and keeps its name reserved.
   *
   * Both halves are load-bearing here in a way they are not for a reviewer: a draft or a
   * published version may name this action, and history has to keep resolving the id it
   * snapshotted. Releasing the name would let a second action claim the identity an
   * operator's version reports as its source.
   */
  archiveSessionActionCas(
    id: string,
    expectedRevision: number,
    archivedAt = Date.now(),
  ): SessionActionStoreWrite {
    return transaction(this.db, () => {
      const shipped = this.builtinSessionAction(id);
      if (shipped) return { ok: false, reason: "builtin", current: shipped };
      const current = this.getSessionActionInTransaction(id);
      if (!current) return { ok: false, reason: "not_found", current: null };
      if (current.archivedAt !== null) return { ok: false, reason: "archived", current };
      if (current.revision !== expectedRevision) {
        return { ok: false, reason: "revision_conflict", current };
      }
      const result = this.db
        .prepare(
          `UPDATE session_actions
              SET archived_at = ?, updated_at = ?, revision = revision + 1
            WHERE id = ? AND revision = ? AND archived_at IS NULL`,
        )
        .run(archivedAt, archivedAt, id, expectedRevision);
      if (Number(result.changes) !== 1) {
        const latest = this.getSessionActionInTransaction(id);
        return { ok: false, reason: "revision_conflict", current: latest };
      }
      return { ok: true, action: this.mustSessionAction(id) };
    });
  }

  private getSessionActionInTransaction(id: string): SessionAction | null {
    const row = this.db.prepare(`SELECT * FROM session_actions WHERE id = ?`).get(id);
    return row ? parseSessionActionRow(row) : null;
  }

  private mustSessionAction(id: string): SessionAction {
    const action = this.getSessionActionInTransaction(id);
    if (!action) {
      throw new Error(`Session action ${id} disappeared during a workflow transaction`);
    }
    return action;
  }

  // ---- Global Command catalog ----
  //
  // The portable slots are BUILT IN, so this catalog behaves unlike the two beside it:
  // nothing creates or archives a row, every slot is always projected whether or not it has
  // been stored, and the unit of both identity and update is the slot rather than a surrogate
  // id. What it keeps from Personas and SessionActions is the part that matters - one
  // compare-and-swap write inside one transaction, and a store that refuses rather than
  // repairs.

  getLocalInspectorComparison(submissionId: string): ReviewComparison | null {
    const row = this.db.prepare("SELECT local_inspector_comparison_json AS comparison FROM workflow_submissions WHERE id = ?")
      .get(submissionId) as { comparison: string | null } | undefined;
    return row?.comparison ? JSON.parse(row.comparison) : null;
  }

  freezeLocalInspectorComparison(submissionId: string, comparison: ReviewComparison): ReviewComparison {
    if (comparison.error) return comparison;
    this.db.prepare("UPDATE workflow_submissions SET local_inspector_comparison_json = ? WHERE id = ? AND local_inspector_comparison_json IS NULL")
      .run(JSON.stringify(comparison), submissionId);
    return this.getLocalInspectorComparison(submissionId) ?? comparison;
  }

  getCodeRabbitComparison(submissionId: string): CodeRabbitComparison | null {
    const row = this.db.prepare("SELECT coderabbit_json FROM workflow_submissions WHERE id = ?").get(submissionId) as { coderabbit_json: string | null } | undefined;
    const comparison = row?.coderabbit_json ? CodeRabbitComparisonSchema.parse(JSON.parse(row.coderabbit_json)) : null;
    // Earlier builds stored failed resolutions. Retry must resolve those again, while
    // corrupt metadata still throws above rather than silently changing reviewed identity.
    return comparison?.error === null ? comparison : null;
  }

  freezeCodeRabbitComparison(submissionId: string, comparison: CodeRabbitComparison): CodeRabbitComparison {
    const frozen = this.getCodeRabbitComparison(submissionId);
    if (frozen) return frozen;
    if (comparison.error !== null) return comparison;
    this.db.prepare(`UPDATE workflow_submissions SET coderabbit_json = ? WHERE id = ?
      AND (coderabbit_json IS NULL OR json_extract(coderabbit_json, '$.error') IS NOT NULL)`)
      .run(JSON.stringify(comparison), submissionId);
    return this.getCodeRabbitComparison(submissionId) ?? comparison;
  }

  /**
   * Every built-in slot, in registry order, whether or not it has ever been written.
   *
   * A slot that vanished until somebody configured it would make "no command here" and "the
   * catalog has not loaded" the same observation for every reader, and the Library card whose
   * whole job is to say "Not configured" could not be drawn from it.
   *
   * A malformed row degrades to that slot's empty projection rather than throwing, matching
   * `listSessionActions`: one hand-edited row must not take the catalog down.
   */
  workflowCommandCatalog(): WorkflowCommandView[] {
    const rows = new Map<string, unknown>();
    for (const row of this.db.prepare(`SELECT * FROM workflow_commands`).all() as unknown[]) {
      const slot = (row as { slot?: unknown }).slot;
      if (typeof slot === "string") rows.set(slot, row);
    }
    const overrides = this.workflowCommandOverridesBySlot();
    return WORKFLOW_CHECK_SLOTS.map((slot) => {
      const row = rows.get(slot);
      if (!row) return emptyWorkflowCommandView(slot);
      try {
        return parseWorkflowCommandRow(row, overrides.get(slot) ?? []);
      } catch (error) {
        diagnose(error);
        return emptyWorkflowCommandView(slot);
      }
    });
  }

  /** One slot's complete state, or null when the id is not a built-in slot. */
  getWorkflowCommand(slot: string): WorkflowCommandView | null {
    if (!(WORKFLOW_CHECK_SLOTS as readonly string[]).includes(slot)) return null;
    return this.workflowCommandCatalog().find((view) => view.slot === slot) ?? null;
  }

  /**
   * Create the four slot rows this build ships, leaving any that already exist untouched.
   *
   * `INSERT OR IGNORE`, so a restart neither resets a configured slot nor bumps its revision.
   * Returns whether the catalog was EMPTY beforehand, which is the one-shot gate the legacy
   * import hangs off: a new table is the only honest evidence that nothing has been written
   * here yet, and there is no `addColumn` return value to gate on the way `home_name` does.
   */
  seedWorkflowCommands(now = Date.now()): boolean {
    return transaction(this.db, () => this.seedWorkflowCommandsInTransaction(now));
  }

  private seedWorkflowCommandsInTransaction(now: number): boolean {
    const existing = this.db
      .prepare(`SELECT COUNT(*) AS n FROM workflow_commands`)
      .get() as { n: number };
    const wasEmpty = Number(existing.n) === 0;
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO workflow_commands (slot, default_command_json, max_runs, on_unavailable, on_budget_exhausted, revision, created_at, updated_at)
       VALUES (?, NULL, ?, ?, ?, 1, ?, ?)`,
    );
    for (const slot of WORKFLOW_CHECK_SLOTS) {
      const defaults = emptyWorkflowCommandView(slot);
      insert.run(slot, defaults.maxRuns, defaults.onUnavailable, defaults.onBudgetExhausted, now, now);
    }
    return wasEmpty;
  }

  /**
   * Replace ONE slot's complete state - nullable default plus every override - under an
   * expected revision, in one transaction.
   *
   * Whole-slot replacement rather than a patch, because the two halves are one decision: a
   * surface that could commit a new default without the override list it was editing beside
   * it would let an operator save half of what they see. The delete-then-insert is what makes
   * a removal expressible at all; there is no separate "remove override" write to forget.
   */
  replaceWorkflowCommandCas(
    slot: string,
    expectedRevision: number,
    next: {
      defaultCommand: string[] | null;
      overrides: readonly WorkflowCommandOverride[];
      maxRuns: number;
      timeoutMs?: number | null;
      onUnavailable?: "skip" | "block";
      inspectorSeverity?: WorkflowCommandView["inspectorSeverity"];
      onBudgetExhausted?: "skip" | "block";
    },
    now = Date.now(),
  ): WorkflowCommandStoreWrite {
    if (!(WORKFLOW_CHECK_SLOTS as readonly string[]).includes(slot)) {
      return { ok: false, reason: "not_found", current: null };
    }
    const key = slot as WorkflowCheckSlot;
    const validRecipe = key === "inspector"
      ? next.defaultCommand === null && next.overrides.length === 0
        && (next.inspectorSeverity === undefined || INSPECTOR_SEVERITIES.includes(next.inspectorSeverity))
      : next.inspectorSeverity !== undefined ? false
      : key === "coderabbit"
      ? (next.defaultCommand === null || CodeRabbitCommandSchema.safeParse(next.defaultCommand).success)
        && next.overrides.every((rule) => rule.command.length === 0 && CodeRabbitTuningSchema.safeParse(rule.review).success)
      : next.overrides.every((rule) => !rule.review && rule.command.length > 0);
    if (!validRecipe) {
      return { ok: false, reason: "invalid_recipe", current: this.getWorkflowCommand(key) };
    }
    // Refused here as well as at the route, because the store is the boundary a future
    // caller reaches without passing the schema. The composite PRIMARY KEY would refuse the
    // second row anyway, but as a constraint violation rather than a readable answer.
    if (new Set(next.overrides.map((entry) => entry.repoRoot)).size !== next.overrides.length) {
      return { ok: false, reason: "duplicate_override", current: this.getWorkflowCommand(key) };
    }
    return transaction(this.db, () => {
      // Seeding inside the write covers the one start where a slot row does not exist yet:
      // an update arriving before `seedWorkflowCommands` has run must not read as "no such
      // slot", which is a refusal an operator can do nothing about.
      this.seedWorkflowCommandsInTransaction(now);
      const current = this.workflowCommandInTransaction(key);
      if (current.revision !== expectedRevision) {
        return { ok: false, reason: "revision_conflict", current };
      }
      const updated = this.db
        .prepare(
          `UPDATE workflow_commands
              SET default_command_json = ?, max_runs = ?, timeout_ms = ?, on_unavailable = ?,
                  on_budget_exhausted = ?, inspector_severity = ?, revision = revision + 1, updated_at = ?
            WHERE slot = ? AND revision = ?`,
        )
        .run(
          next.defaultCommand && next.defaultCommand.length > 0
            ? JSON.stringify(next.defaultCommand)
            : null,
          // Clamped rather than refused, because the route's schema has already refused
          // anything outside the range and this is the second boundary a future caller
          // reaches without passing it. A stored zero would be a gate that never runs again.
          Math.min(
            Math.max(next.maxRuns, WORKFLOW_LIMITS.commandMaxRunsMin),
            WORKFLOW_LIMITS.commandMaxRunsMax,
          ),
          next.timeoutMs === undefined ? current.timeoutMs : next.timeoutMs,
          key === "coderabbit" || key === "inspector" ? "block" : next.onUnavailable ?? current.onUnavailable,
          key === "coderabbit" ? "skip" : next.onBudgetExhausted ?? current.onBudgetExhausted,
          next.inspectorSeverity ?? current.inspectorSeverity ?? null,
          now,
          key,
          expectedRevision,
        );
      if (Number(updated.changes) !== 1) {
        return { ok: false, reason: "revision_conflict", current: this.workflowCommandInTransaction(key) };
      }
      // Timestamps of surviving overrides are preserved across the replace, so an untouched
      // exception does not report itself as newly written every time a neighbour changes.
      const previous = new Map(
        (this.workflowCommandOverrideRows(key)).map((row) => [row.repo_root, row.created_at]),
      );
      this.db.prepare(`DELETE FROM workflow_command_overrides WHERE slot = ?`).run(key);
      const insert = this.db.prepare(
        `INSERT INTO workflow_command_overrides (slot, repo_root, command_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const entry of next.overrides) {
        insert.run(
          key,
          entry.repoRoot,
          JSON.stringify(entry.review ?? entry.command),
          previous.get(entry.repoRoot) ?? now,
          now,
        );
      }
      return { ok: true, view: this.workflowCommandInTransaction(key) };
    });
  }

  /**
   * Import legacy `checkCommands` rows as overrides, once, and only into an empty catalog.
   *
   * Returns false without writing when the catalog already holds slot rows. That is the whole
   * idempotence story: the table's own emptiness is the marker, so a second start imports
   * nothing and an operator who has since deleted every override never has them resurrected
   * from a stale blob - the resurrection hazard `migrateTaskHomeName` records in `db.ts`.
   *
   * No default is inferred. Every legacy row named a repository, and that a repository runs
   * `npm test` is not evidence the same argv is correct anywhere else.
   */
  importLegacyCommandOverrides(
    legacy: readonly { slot: WorkflowCheckSlot; repoRoot: string; command: string[] }[],
    now = Date.now(),
  ): boolean {
    return transaction(this.db, () => {
      if (!this.seedWorkflowCommandsInTransaction(now)) return false;
      const insert = this.db.prepare(
        `INSERT OR IGNORE INTO workflow_command_overrides
           (slot, repo_root, command_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      // OR IGNORE keeps the FIRST of a duplicated `(slot, repoRoot)` pair, matching what
      // resolution did with the flat list it is replacing. The write schema always refused
      // such a pair, so only a hand-edited blob can produce one.
      for (const entry of legacy) {
        insert.run(entry.slot, entry.repoRoot, JSON.stringify(entry.command), now, now);
      }
      return true;
    });
  }

  /**
   * Apply a COMPLETE legacy `checkCommands` list across all slots, in one transaction.
   *
   * The adapter behind `PUT /api/workflows/config`. Whole-list replacement, because that is
   * exactly what the old field was: the form sends the entire array and a row it omits is a
   * row it removed. Every slot is therefore considered, including the ones with no rows in
   * the request - that is how the last override of a slot gets deleted.
   *
   * Carries NO expected revision, and that is the honest translation rather than an omission.
   * The legacy config PUT never had one; it has always been last-write-wins over the whole
   * blob, and inventing a conflict the old form cannot resolve would turn a working save into
   * a refusal an operator cannot act on. Catalog-native writes keep their CAS.
   *
   * Each slot's `defaultCommand` is PRESERVED. A legacy caller knows nothing about global
   * defaults, so a save from the old form must not be able to clear one.
   *
   * Returns only the slots that actually changed, so a Settings save that merely toggled a
   * switch does not bump four revisions and emit four events.
   */
  replaceLegacyCommandOverrides(
    legacy: readonly { slot: WorkflowCheckSlot; repoRoot: string; command: string[] }[],
    now = Date.now(),
  ): WorkflowCommandView[] {
    return transaction(this.db, () => this.replaceLegacyCommandOverridesInTransaction(legacy, now));
  }

  /**
   * Run `fn` inside one transaction, for a caller that has to commit MORE than this store owns.
   *
   * The legacy workflow-config save is the reason it exists: it moves the command catalog and
   * the policy blob together, they are two owners over one database file, and committing the
   * first while the second fails would report a refusal over a change that had already
   * happened. Store mutations join an existing transaction; they do not commit it or
   * create another business transaction. Observer savepoints remain inside that boundary.
   *
   * Everything `fn` writes must go through THIS handle. Two connections to one file are two
   * transactions, and the second one's write would sit outside the rollback this promises.
   */
  transact<T>(fn: (db: DatabaseSync) => T): T {
    return transaction(this.db, () => fn(this.db));
  }

  /**
   * Forward-restore every operator-owned workflow catalog through this store's connection.
   * The caller owns the outer transaction; this method never opens a nested one.
   */
  restoreSettingsCatalogsInTransaction(
    staged: WorkflowSettingsCatalogRestore,
    now = Date.now(),
  ): void {
    const canonical = (value: unknown): string => canonicalSettingsBackupJson(value);
    const builtinPersonaIds = new Set(this.builtins.map((row) => row.id));
    const builtinActionIds = new Set(this.builtinActions.map((row) => row.id));
    const builtinWorkflowIds = new Set(
      this.builtinWorkflows.map((row) => row.definition.id),
    );
    const personaContent = (value: Persona | SettingsBackupPersona): unknown => {
      const {
        id: _id, revision: _revision, createdAt: _createdAt, updatedAt: _updatedAt,
        builtin: _builtin, repositoryAccessRevision: _accessRevision, ...content
      } = value;
      return { ...content, repositoryAccess: value.repositoryAccess ?? "none" };
    };
    const actionContent = (value: SessionAction | SettingsBackupSessionAction): unknown => {
      const {
        id: _id, revision: _revision, createdAt: _createdAt, updatedAt: _updatedAt,
        builtin: _builtin, ...content
      } = value;
      return content;
    };
    const commandContent = (value: WorkflowCommandView | SettingsBackupWorkflowCommand): unknown => {
      const { revision: _revision, createdAt: _createdAt, updatedAt: _updatedAt, ...content } = value;
      return content;
    };
    const workflowContent = (
      value: WorkflowDefinition | SettingsBackupWorkflowDefinition,
    ): unknown => {
      const {
        id: _id, draftRevision: _draftRevision, createdAt: _createdAt,
        updatedAt: _updatedAt, builtin: _builtin, ...content
      } = value;
      return content;
    };

    const currentPersonas = (this.db.prepare(`SELECT * FROM personas`).all() as unknown[])
      .map((row) => parsePersonaRow(row));
    const currentPersonaById = new Map(currentPersonas.map((row) => [row.id, row]));
    const stagedPersonaIds = new Set(staged.personas.map((row) => row.id));
    const writePersona = this.db.prepare(
      `INSERT INTO personas (
         id, name, normalized_name, description, guidance_md, runner_id, model_id, effort, repository_access,
         revision, archived_at, created_at, updated_at, import_provenance_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name=excluded.name, normalized_name=excluded.normalized_name,
         description=excluded.description, guidance_md=excluded.guidance_md,
         runner_id=excluded.runner_id, model_id=excluded.model_id, effort=excluded.effort, repository_access=excluded.repository_access,
         revision=excluded.revision, archived_at=excluded.archived_at,
         updated_at=excluded.updated_at, import_provenance_json=excluded.import_provenance_json`,
    );
    for (const row of staged.personas) {
      const current = currentPersonaById.get(row.id);
      const revision = current ? Math.max(current.revision, row.revision) + 1 : Math.max(1, row.revision);
      writePersona.run(
        row.id,
        row.name,
        row.normalizedName,
        row.description,
        row.guidanceMarkdown,
        row.runner,
        row.model,
        row.effort ?? null,
        row.repositoryAccess ?? "none",
        revision,
        row.archivedAt,
        current?.createdAt ?? row.createdAt,
        current ? now : row.updatedAt,
        row.provenance === null ? null : JSON.stringify(row.provenance),
      );
    }
    const archivePersona = this.db.prepare(
      `UPDATE personas SET archived_at = ?, updated_at = ?, revision = revision + 1
        WHERE id = ? AND archived_at IS NULL`,
    );
    for (const row of currentPersonas) {
      if (
        !builtinPersonaIds.has(row.id)
        && !stagedPersonaIds.has(row.id)
        && row.archivedAt === null
      ) {
        archivePersona.run(now, now, row.id);
      }
    }

    const currentActions = (this.db.prepare(`SELECT * FROM session_actions`).all() as unknown[])
      .map((row) => parseSessionActionRow(row));
    const currentActionById = new Map(currentActions.map((row) => [row.id, row]));
    const stagedActionIds = new Set(staged.sessionActions.map((row) => row.id));
    const writeAction = this.db.prepare(
      `INSERT INTO session_actions (
         id, name, normalized_name, description, prompt_md, required_skill_id,
         completion_kind, revision, archived_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name=excluded.name, normalized_name=excluded.normalized_name,
         description=excluded.description, prompt_md=excluded.prompt_md,
         required_skill_id=excluded.required_skill_id, completion_kind=excluded.completion_kind,
         revision=excluded.revision, archived_at=excluded.archived_at,
         updated_at=excluded.updated_at`,
    );
    for (const row of staged.sessionActions) {
      const current = currentActionById.get(row.id);
      const revision = current ? Math.max(current.revision, row.revision) + 1 : Math.max(1, row.revision);
      writeAction.run(
        row.id,
        row.name,
        row.normalizedName,
        row.description,
        row.promptMarkdown,
        row.requiredSkillId,
        row.completion.kind,
        revision,
        row.archivedAt,
        current?.createdAt ?? row.createdAt,
        current ? now : row.updatedAt,
      );
    }
    const archiveAction = this.db.prepare(
      `UPDATE session_actions SET archived_at = ?, updated_at = ?, revision = revision + 1
        WHERE id = ? AND archived_at IS NULL`,
    );
    for (const row of currentActions) {
      if (
        !builtinActionIds.has(row.id)
        && !stagedActionIds.has(row.id)
        && row.archivedAt === null
      ) {
        archiveAction.run(now, now, row.id);
      }
    }

    this.seedWorkflowCommandsInTransaction(now);
    for (const row of staged.workflowCommands) {
      const current = this.workflowCommandInTransaction(row.slot);
      if (canonical(commandContent(current)) === canonical(commandContent(row))) continue;
      const revision = Math.max(current.revision, row.revision) + 1;
      const previousOverrides = new Map(
        this.workflowCommandOverrideRows(row.slot).map((item) => [item.repo_root, item.created_at]),
      );
      this.db.prepare(
        `UPDATE workflow_commands
            SET default_command_json = ?, max_runs = ?, timeout_ms = ?, on_unavailable = ?,
                on_budget_exhausted = ?, inspector_severity = ?, revision = ?, updated_at = ?
          WHERE slot = ?`,
      ).run(
        row.defaultCommand === null ? null : JSON.stringify(row.defaultCommand),
        row.maxRuns,
        row.timeoutMs,
        row.onUnavailable,
        row.onBudgetExhausted,
        row.inspectorSeverity ?? null,
        revision,
        now,
        row.slot,
      );
      this.db.prepare(`DELETE FROM workflow_command_overrides WHERE slot = ?`).run(row.slot);
      const insertOverride = this.db.prepare(
        `INSERT INTO workflow_command_overrides
           (slot, repo_root, command_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const override of row.overrides) {
        insertOverride.run(
          row.slot,
          override.repoRoot,
          JSON.stringify(override.review ?? override.command),
          previousOverrides.get(override.repoRoot) ?? now,
          now,
        );
      }
    }

    const currentWorkflows = (this.db.prepare(`SELECT * FROM workflow_definitions`).all() as unknown[])
      .map((row) => parseWorkflowDefinitionRow(row));
    const currentWorkflowById = new Map(currentWorkflows.map((row) => [row.id, row]));
    const stagedWorkflowIds = new Set(staged.workflows.map((row) => row.id));
    const maxSourceRevision = this.db.prepare(
      `SELECT COALESCE(MAX(source_draft_revision), 0) AS value
         FROM workflow_versions WHERE workflow_id = ?`,
    );
    const stagedSourceHighWater = new Map<string, number>();
    for (const version of staged.workflowVersions) {
      stagedSourceHighWater.set(
        version.workflowId,
        Math.max(stagedSourceHighWater.get(version.workflowId) ?? 0, version.sourceDraftRevision),
      );
    }
    const writeWorkflow = this.db.prepare(
      `INSERT INTO workflow_definitions (
         id, name, normalized_name, description, engine, copied_from, draft_graph_json,
         completion_policy_json, resumption_policy, evidence_readiness_policy,
         binding_defaults_json, draft_revision, current_version_id, archived_at,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name=excluded.name, normalized_name=excluded.normalized_name,
         description=excluded.description,
         copied_from=excluded.copied_from, draft_graph_json=excluded.draft_graph_json,
         completion_policy_json=excluded.completion_policy_json,
         resumption_policy=excluded.resumption_policy,
         evidence_readiness_policy=excluded.evidence_readiness_policy,
         binding_defaults_json=excluded.binding_defaults_json,
         draft_revision=excluded.draft_revision, current_version_id=NULL,
         archived_at=excluded.archived_at, updated_at=excluded.updated_at`,
    );
    for (const row of staged.workflows) {
      const current = currentWorkflowById.get(row.id);
      if (current && workflowEngineOf(current) !== workflowEngineOf(row)) {
        throw new Error(
          `Workflow ${row.id} belongs to engine ${workflowEngineOf(current)}, not ${workflowEngineOf(row)}`,
        );
      }
      const highWater = Number((maxSourceRevision.get(row.id) as { value: number }).value);
      const draftRevision = Math.max(
        current?.draftRevision ?? 0,
        row.draftRevision,
        highWater,
        stagedSourceHighWater.get(row.id) ?? 0,
      ) + 1;
      writeWorkflow.run(
        row.id,
        row.name,
        row.normalizedName,
        row.description,
        workflowEngineOf(row),
        row.copiedFrom ?? null,
        JSON.stringify(row.draft),
        JSON.stringify(row.completionPolicy),
        row.resumptionPolicy,
        row.evidenceReadinessPolicy,
        JSON.stringify(row.bindingDefaults),
        draftRevision,
        row.archivedAt,
        current?.createdAt ?? row.createdAt,
        current ? now : row.updatedAt,
      );
    }
    for (const row of currentWorkflows) {
      if (
        builtinWorkflowIds.has(row.id)
        || stagedWorkflowIds.has(row.id)
        || row.archivedAt !== null
      ) continue;
      const highWater = Number((maxSourceRevision.get(row.id) as { value: number }).value);
      this.db.prepare(
        `UPDATE workflow_definitions
            SET archived_at = ?, updated_at = ?, draft_revision = ?
          WHERE id = ?`,
      ).run(now, now, Math.max(row.draftRevision, highWater) + 1, row.id);
    }

    const versionByNumber = this.db.prepare(
      `SELECT * FROM workflow_versions WHERE workflow_id = ? AND version = ?`,
    );
    const versionByDraft = this.db.prepare(
      `SELECT * FROM workflow_versions WHERE workflow_id = ? AND source_draft_revision = ? AND source_snapshot_fingerprint = ?`,
    );
    const insertVersion = this.db.prepare(
      `INSERT INTO workflow_versions (
         id, workflow_id, version, source_draft_revision, source_snapshot_fingerprint, graph_json,
         completion_policy_json, resumption_policy, evidence_readiness_policy,
         binding_defaults_json, published_at, published_by_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    // Attribution is history beside the version, not part of what it froze: an export taken
    // before attribution existed still matches the same version stored with it.
    const frozen = ({ publishedBy: _publishedBy, ...version }: WorkflowVersion) => canonical(version);
    for (const row of staged.workflowVersions) {
      const byId = this.db.prepare(`SELECT * FROM workflow_versions WHERE id = ?`).get(row.id);
      if (byId) {
        if (frozen(parseWorkflowVersionRow(byId)) !== frozen(row)) {
          throw new Error(`Immutable workflow version ${row.id} changed during restore`);
        }
        continue;
      }
      const sameNumber = versionByNumber.get(row.workflowId, row.version);
      const sameDraft = versionByDraft.get(row.workflowId, row.sourceDraftRevision, workflowGraphFingerprint(row.graph));
      if (sameNumber || sameDraft) {
        throw new Error(`Immutable workflow version uniqueness changed during restore`);
      }
      insertVersion.run(
        row.id,
        row.workflowId,
        row.version,
        row.sourceDraftRevision,
        workflowGraphFingerprint(row.graph),
        JSON.stringify(row.graph),
        JSON.stringify(row.completionPolicy),
        row.resumptionPolicy,
        row.evidenceReadinessPolicy,
        JSON.stringify(row.bindingDefaults),
        row.publishedAt,
        row.publishedBy ? JSON.stringify(row.publishedBy) : null,
      );
    }

    const pointWorkflow = this.db.prepare(
      `UPDATE workflow_definitions SET current_version_id = ? WHERE id = ?`,
    );
    for (const row of staged.workflows) {
      if (row.currentVersionId !== null) {
        const version = this.db.prepare(`SELECT workflow_id FROM workflow_versions WHERE id = ?`)
          .get(row.currentVersionId) as { workflow_id: string } | undefined;
        if (!version || version.workflow_id !== row.id) {
          throw new Error(`Workflow ${row.id} current version no longer resolves`);
        }
      }
      pointWorkflow.run(row.currentVersionId, row.id);
    }

    const personas = this.listPersonasInTransaction();
    const sessionActions = this.listSessionActionsInTransaction();
    for (const row of staged.workflows) {
      const restored = this.mustWorkflow(row.id);
      const validation = this.validateDraft(restored, { personas, sessionActions });
      if (!validation.valid) throw new Error(`Workflow ${row.id} failed final restore validation`);
    }
    for (const row of staged.personas) {
      const restored = this.mustPersona(row.id);
      if (canonical(personaContent(restored)) !== canonical(personaContent(row))) {
        throw new Error(`Persona ${row.id} failed final restore validation`);
      }
    }
    for (const row of staged.sessionActions) {
      const restored = this.mustSessionAction(row.id);
      if (canonical(actionContent(restored)) !== canonical(actionContent(row))) {
        throw new Error(`Session Action ${row.id} failed final restore validation`);
      }
    }
    for (const row of staged.workflowCommands) {
      if (canonical(commandContent(this.workflowCommandInTransaction(row.slot)))
        !== canonical(commandContent(row))) {
        throw new Error(`Command ${row.slot} failed final restore validation`);
      }
    }
    for (const row of staged.workflows) {
      const restored = this.mustWorkflow(row.id);
      if (canonical(workflowContent(restored)) !== canonical(workflowContent(row))) {
        throw new Error(`Workflow ${row.id} failed final restore validation`);
      }
    }
    for (const row of staged.workflowVersions) {
      const restored = this.getWorkflowVersionById(row.id);
      // An export without attribution matches a version stored with it; one that names it must
      // find it unchanged.
      if (!restored || frozen(restored) !== frozen(row)
        || (row.publishedBy !== undefined && canonical(restored.publishedBy ?? null) !== canonical(row.publishedBy))) {
        throw new Error(`Workflow version ${row.id} failed final restore validation`);
      }
    }
  }

  /** `replaceLegacyCommandOverrides`, for a caller that already opened the transaction. */
  replaceLegacyCommandOverridesInTransaction(
    legacy: readonly { slot: WorkflowCheckSlot; repoRoot: string; command: string[] }[],
    now = Date.now(),
  ): WorkflowCommandView[] {
    this.seedWorkflowCommandsInTransaction(now);
    const changed: WorkflowCommandView[] = [];
    for (const slot of WORKFLOW_CHECK_SLOTS) {
      if (slot === "coderabbit" || slot === "inspector") continue;
      const desired = legacy
        .filter((entry) => entry.slot === slot)
        .map((entry) => ({ repoRoot: entry.repoRoot, command: entry.command }));
      const rows = this.workflowCommandOverrideRows(slot);
      if (sameOverrides(this.workflowCommandOverridesFor(slot), desired)) continue;
      const created = new Map(rows.map((row) => [row.repo_root, row.created_at]));
      this.db.prepare(`DELETE FROM workflow_command_overrides WHERE slot = ?`).run(slot);
      const insert = this.db.prepare(
        `INSERT OR IGNORE INTO workflow_command_overrides
           (slot, repo_root, command_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const entry of desired) {
        insert.run(
          slot,
          entry.repoRoot,
          JSON.stringify(entry.command),
          created.get(entry.repoRoot) ?? now,
          now,
        );
      }
      this.db
        .prepare(
          `UPDATE workflow_commands SET revision = revision + 1, updated_at = ? WHERE slot = ?`,
        )
        .run(now, slot);
      changed.push(this.workflowCommandInTransaction(slot));
    }
    return changed;
}

  private workflowCommandInTransaction(slot: WorkflowCheckSlot): WorkflowCommandView {
    const row = this.db.prepare(`SELECT * FROM workflow_commands WHERE slot = ?`).get(slot);
    if (!row) return emptyWorkflowCommandView(slot);
    return parseWorkflowCommandRow(row, this.workflowCommandOverridesFor(slot));
  }

  private workflowCommandOverrideRows(slot: WorkflowCheckSlot): WorkflowCommandOverrideRow[] {
    const out: WorkflowCommandOverrideRow[] = [];
    for (const raw of this.db
      .prepare(`SELECT * FROM workflow_command_overrides WHERE slot = ? ORDER BY repo_root ASC`)
      .all(slot) as unknown[]) {
      try {
        out.push(parseShape("workflow_command_overrides", WorkflowCommandOverrideRowSchema, raw));
      } catch (error) {
        diagnose(error);
      }
    }
    return out;
  }

  private workflowCommandOverridesFor(slot: WorkflowCheckSlot): WorkflowCommandOverride[] {
    return this.workflowCommandOverrideRows(slot)
      .map(parseWorkflowCommandOverrideRow)
      .filter((entry): entry is WorkflowCommandOverride => entry !== null);
  }

  /** One pass over the override table, so projecting the slots does not require a query per slot. */
  private workflowCommandOverridesBySlot(): Map<string, WorkflowCommandOverride[]> {
    const out = new Map<string, WorkflowCommandOverride[]>();
    const rows = this.db
      .prepare(`SELECT * FROM workflow_command_overrides ORDER BY slot ASC, repo_root ASC`)
      .all() as unknown[];
    for (const raw of rows) {
      try {
        const row = parseShape(
          "workflow_command_overrides",
          WorkflowCommandOverrideRowSchema,
          raw,
        );
        const override = parseWorkflowCommandOverrideRow(row);
        if (!override) continue;
        const bucket = out.get(row.slot) ?? [];
        bucket.push(override);
        out.set(row.slot, bucket);
      } catch (error) {
        diagnose(error);
      }
    }
    return out;
  }

  /**
   * The shipped workflows, in the same shape a row parses into.
   *
   * Read through a method rather than a field so a caller cannot accidentally hold the
   * definition of a version list it did not also consult.
   */
  private builtinWorkflowDefinitions(): WorkflowDefinition[] {
    const limits = this.builtinRoundLimits();
    return this.builtinWorkflows.map((builtin) =>
      withBuiltinRoundLimit(withTwinRoundLimit(builtin, limits), limits.get(builtin.definition.id)).definition);
  }

  /** Every operator round limit, by built-in id. Rows naming no shipped built-in are ignored. */
  private builtinRoundLimits(workflowId?: string): Map<string, BuiltinRoundLimit> {
    const rows = (workflowId === undefined
      ? this.db.prepare(`SELECT * FROM workflow_builtin_round_limits`).all()
      : this.db.prepare(`SELECT * FROM workflow_builtin_round_limits WHERE workflow_id IN (?, ?)`)
        .all(workflowId, v1TwinOf(workflowId) ?? workflowId)) as Array<Record<string, unknown>>;
    const out = new Map<string, BuiltinRoundLimit>();
    for (const row of rows) {
      const rounds = row.max_repair_rounds === null ? null : Number(row.max_repair_rounds);
      const updatedAt = Number(row.updated_at);
      // An unreadable row is the shipped value, never a budget outside the binding schema.
      if (typeof row.workflow_id !== "string"
        || !Number.isSafeInteger(updatedAt)
        || (rounds !== null && (!Number.isInteger(rounds)
          || rounds < WORKFLOW_LIMITS.repairRoundsMin
          || rounds > WORKFLOW_LIMITS.repairRoundsMax))) continue;
      let judgeRepairPolicy: WorkflowJudgeRepairPolicy | null = null;
      try {
        judgeRepairPolicy = parseNullableJson("workflow_builtin_round_limits", row.workflow_id,
          "judge_repair_policy_json", typeof row.judge_repair_policy_json === "string" ? row.judge_repair_policy_json : null,
          WorkflowJudgeRepairPolicySchema, 1024);
      } catch (error) {
        diagnose(error);
      }
      out.set(row.workflow_id, { maxRepairRounds: rounds, judgeRepairPolicy, updatedAt });
    }
    return out;
  }

  /** An omitted judge policy preserves the stored override for clients that only set total rounds. */
  setBuiltinRoundLimit(
    id: string,
    maxRepairRounds: number | null,
    updatedAt = Date.now(),
    judgeRepairPolicy?: WorkflowJudgeRepairPolicy | null,
  ): WorkflowStoreWrite {
    return this.mutate((): WorkflowStoreWrite => {
      const shipped = this.builtinWorkflows.find((builtin) => builtin.definition.id === id);
      if (!shipped) {
        const current = this.getWorkflowInTransaction(id);
        return current
          ? { ok: false, reason: "not_builtin", current }
          : { ok: false, reason: "not_found", current: null };
      }
      const limits = this.builtinRoundLimits(id);
      const base = withTwinRoundLimit(shipped, limits).definition.bindingDefaults;
      // What a V2 built-in starts from can move with its V1 twin, so a value once set there stays
      // set, also when the two happen to be the same.
      const own = v1TwinOf(id) === null ? undefined : limits.get(id);
      const stored = maxRepairRounds === base.maxRepairRounds && (own?.maxRepairRounds ?? null) === null
        ? null
        : maxRepairRounds;
      const storedJudgePolicy = judgeRepairPolicy && !(isDeepStrictEqual(
        judgeRepairPolicy,
        base.judgeRepairPolicy ?? DEFAULT_WORKFLOW_JUDGE_REPAIR_POLICY,
      ) && (own?.judgeRepairPolicy ?? null) === null) ? JSON.stringify(judgeRepairPolicy) : null;
      this.db.prepare(
        `INSERT INTO workflow_builtin_round_limits (workflow_id, max_repair_rounds, judge_repair_policy_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(workflow_id) DO UPDATE SET
           max_repair_rounds = excluded.max_repair_rounds,
           judge_repair_policy_json = CASE WHEN ? THEN excluded.judge_repair_policy_json ELSE judge_repair_policy_json END,
           updated_at = excluded.updated_at`,
      ).run(id, stored, storedJudgePolicy, updatedAt, Number(judgeRepairPolicy !== undefined));
      return { ok: true, workflow: this.builtinWorkflowById(id)!.definition };
    }, (result) => {
      if (!result.ok) return null;
      const twin = v2TwinOf(id);
      return [id, ...(twin && this.builtinWorkflowById(twin) ? [twin] : [])].map((changed) => ({ kind: "definition" as const, id: changed, now: updatedAt }));
    });
  }

  private sortWorkflows(workflows: WorkflowDefinition[]): WorkflowDefinition[] {
    // V1 first: it is the default, and its built-ins have the same names as V2's.
    return workflows.sort((a, b) =>
      a.normalizedName.localeCompare(b.normalizedName, "en-US")
      || workflowEngineOf(a).localeCompare(workflowEngineOf(b)) || a.id.localeCompare(b.id));
  }

  /**
   * A shipped workflow as this installation runs it: the catalog entry with the operator's
   * round limit, if any, applied. Every built-in read goes through here or
   * `builtinWorkflowDefinitions`, so no reader can see the shipped budget while another sees
   * the operator's.
   */
  private builtinWorkflowById(id: string): BuiltinWorkflow | null {
    const builtin = this.builtinWorkflows.find((candidate) => candidate.definition.id === id);
    if (!builtin) return null;
    const limits = this.builtinRoundLimits(id);
    return withBuiltinRoundLimit(withTwinRoundLimit(builtin, limits), limits.get(id));
  }

  private builtinWorkflowNamed(normalizedName: string, engine: WorkflowEngine = "v1"): WorkflowDefinition | null {
    const id = this.builtinWorkflows
      .find((builtin) =>
        builtin.definition.normalizedName === normalizedName
        && workflowEngineOf(builtin.definition) === engine,
      )?.definition.id;
    return id === undefined ? null : this.builtinWorkflowById(id)?.definition ?? null;
  }

  private builtinWorkflowVersion(id: string): WorkflowVersion | null {
    const builtin = this.builtinWorkflows.find((candidate) =>
      candidate.versions.some((version) => version.id === id));
    if (!builtin) return null;
    return this.builtinWorkflowById(builtin.definition.id)!.versions
      .find((candidate) => candidate.id === id) ?? null;
  }

  listWorkflows(includeArchived = false): WorkflowDefinition[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM workflow_definitions
          ${includeArchived ? "" : "WHERE archived_at IS NULL"}
         ORDER BY normalized_name ASC, id ASC`,
      )
      .all() as unknown[];
    const out: WorkflowDefinition[] = [];
    for (const row of rows) {
      try {
        out.push(parseWorkflowDefinitionRow(row));
      } catch (error) {
        diagnose(error);
      }
    }
    // Built-ins are never archived, so they belong in both listings - which is what keeps the
    // archived listing, the one the SSE snapshot is built from, a superset of the active one.
    return this.sortWorkflows(
      workflowsForDisplay(out.concat(this.builtinWorkflowDefinitions())),
    );
  }

  /**
   * Every workflow a durable binding or run may address.
   *
   * Unlike `listWorkflows`, this catalog never applies live-row name shadowing. Shadowing is
   * a display rule only: a binding pinned to a built-in version has to keep resolving even
   * while an operator's same-named workflow is what the library shows under that name.
   */
  workflowCatalog(): WorkflowDefinition[] {
    const rows = this.db
      .prepare(`SELECT * FROM workflow_definitions ORDER BY normalized_name ASC, id ASC`)
      .all() as unknown[];
    const out: WorkflowDefinition[] = [];
    for (const row of rows) {
      try {
        out.push(parseWorkflowDefinitionRow(row));
      } catch (error) {
        diagnose(error);
      }
    }
    return this.sortWorkflows(out.concat(this.builtinWorkflowDefinitions()));
  }

  getWorkflow(id: string): WorkflowDefinition | null {
    const row = this.db.prepare(`SELECT * FROM workflow_definitions WHERE id = ?`).get(id);
    if (!row) return this.builtinWorkflowById(id)?.definition ?? null;
    try {
      return parseWorkflowDefinitionRow(row);
    } catch (error) {
      diagnose(error);
      return null;
    }
  }

  insertWorkflow(input: WorkflowInsert): WorkflowStoreWrite {
    return this.mutate(() => {
      const engine = workflowEngineOf(input);
      const shipped = this.builtinWorkflowById(input.id);
      if (shipped) return { ok: false, reason: "builtin", current: shipped.definition };
      const named = this.builtinWorkflowNamed(input.normalizedName, engine);
      if (named) return { ok: false, reason: "name_conflict", current: named };
      const conflict = this.db
        .prepare(`SELECT * FROM workflow_definitions WHERE engine = ? AND normalized_name = ?`)
        .get(engine, input.normalizedName);
      if (conflict) {
        let current: WorkflowDefinition | null = null;
        try { current = parseWorkflowDefinitionRow(conflict); } catch (error) { diagnose(error); }
        return { ok: false, reason: "name_conflict", current };
      }
      this.db.prepare(
        `INSERT INTO workflow_definitions (
           id, name, normalized_name, description, engine, copied_from, draft_graph_json,
           completion_policy_json, resumption_policy, evidence_readiness_policy,
           binding_defaults_json, draft_revision,
           current_version_id, archived_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, NULL, ?, ?)`,
      ).run(
        input.id,
        input.name,
        input.normalizedName,
        input.description,
        engine,
        input.copiedFrom ?? null,
        JSON.stringify(input.draft),
        JSON.stringify(input.completionPolicy),
        input.resumptionPolicy ?? DEFAULT_WORKFLOW_RESUMPTION_POLICY,
        input.evidenceReadinessPolicy ?? DEFAULT_WORKFLOW_EVIDENCE_READINESS_POLICY,
        JSON.stringify(input.bindingDefaults),
        input.createdAt,
        input.updatedAt,
      );
      return { ok: true, workflow: this.mustWorkflow(input.id) };
    }, (result) => result.ok ? { kind: "definition", id: input.id, now: input.createdAt } : null);
  }

  updateWorkflowCas(
    id: string,
    expectedDraftRevision: number,
    patch: WorkflowPatch,
    updatedAt = Date.now(),
  ): WorkflowStoreWrite {
    return this.mutate(() => {
      const shipped = this.builtinWorkflowById(id);
      if (shipped) return { ok: false, reason: "builtin", current: shipped.definition };
      const current = this.getWorkflowInTransaction(id);
      if (!current) return { ok: false, reason: "not_found", current: null };
      if (current.archivedAt !== null) return { ok: false, reason: "archived", current };
      if (current.draftRevision !== expectedDraftRevision) {
        return { ok: false, reason: "revision_conflict", current };
      }
      if (patch.normalizedName !== undefined) {
        const engine = workflowEngineOf(current);
        const named = this.builtinWorkflowNamed(patch.normalizedName, engine);
        if (named && named.normalizedName !== current.normalizedName) {
          return { ok: false, reason: "name_conflict", current: named };
        }
        const conflict = this.db
          .prepare(`SELECT id FROM workflow_definitions WHERE engine = ? AND normalized_name = ? AND id <> ?`)
          .get(engine, patch.normalizedName, id);
        if (conflict) return { ok: false, reason: "name_conflict", current };
      }
      const assignments: string[] = [];
      const values: Array<string | number | null> = [];
      const add = (column: string, value: string | number | null): void => {
        assignments.push(`${column} = ?`);
        values.push(value);
      };
      if (patch.name !== undefined) add("name", patch.name);
      if (patch.normalizedName !== undefined) add("normalized_name", patch.normalizedName);
      if (patch.description !== undefined) add("description", patch.description);
      if (patch.draft !== undefined) add("draft_graph_json", JSON.stringify(patch.draft));
      if (patch.completionPolicy !== undefined) add("completion_policy_json", JSON.stringify(patch.completionPolicy));
      if (patch.resumptionPolicy !== undefined) add("resumption_policy", patch.resumptionPolicy);
      if (patch.evidenceReadinessPolicy !== undefined) {
        add("evidence_readiness_policy", patch.evidenceReadinessPolicy);
      }
      if (patch.bindingDefaults !== undefined) add("binding_defaults_json", JSON.stringify(patch.bindingDefaults));
      assignments.push("draft_revision = draft_revision + 1", "updated_at = ?");
      values.push(updatedAt, id, expectedDraftRevision);
      const result = this.db.prepare(
        `UPDATE workflow_definitions SET ${assignments.join(", ")}
          WHERE id = ? AND draft_revision = ? AND archived_at IS NULL`,
      ).run(...values);
      if (Number(result.changes) !== 1) {
        return { ok: false, reason: "revision_conflict", current: this.getWorkflowInTransaction(id) };
      }
      return { ok: true, workflow: this.mustWorkflow(id) };
    }, (result) => result.ok ? { kind: "definition", id, now: updatedAt } : null);
  }

  archiveWorkflowCas(id: string, expectedDraftRevision: number, archivedAt = Date.now()): WorkflowStoreWrite {
    return transaction(this.db, () => {
      // Before the active-binding join below, and that ordering is load-bearing: a built-in
      // has no version ROWS, so that join cannot see the bindings it holds and would report
      // "no active binding" about a workflow an operator is running right now.
      const shipped = this.builtinWorkflowById(id);
      if (shipped) return { ok: false, reason: "builtin", current: shipped.definition };
      const current = this.getWorkflowInTransaction(id);
      if (!current) return { ok: false, reason: "not_found", current: null };
      if (current.archivedAt !== null) return { ok: false, reason: "archived", current };
      if (current.draftRevision !== expectedDraftRevision) {
        return { ok: false, reason: "revision_conflict", current };
      }
      const active = this.db.prepare(
        `SELECT 1 FROM workflow_owners o
           JOIN workflow_versions v ON v.id = o.workflow_version_id
          WHERE v.workflow_id = ? AND o.state = 'active' LIMIT 1`,
      ).get(id);
      if (active) return { ok: false, reason: "active_binding", current };
      this.db.prepare(
        `UPDATE workflow_definitions
            SET archived_at = ?, updated_at = ?, draft_revision = draft_revision + 1
          WHERE id = ? AND draft_revision = ? AND archived_at IS NULL`,
      ).run(archivedAt, archivedAt, id, expectedDraftRevision);
      return { ok: true, workflow: this.mustWorkflow(id) };
    });
  }

  /**
   * Lift an archive.
   *
   * There is no name conflict to resolve and no check for one, because
   * `idx_workflow_definitions_normalized_name` covers archived rows too: archiving never
   * released the name, so nothing can have taken it meanwhile. That is the same reservation
   * Phase 1 chose deliberately for Personas, read from the other direction - it is what makes
   * restoring safe rather than a second identity claiming a live one's name.
   *
   * `not_archived` is a distinct refusal rather than a silent success so a double-click from
   * two tabs reports what actually happened instead of bumping the revision twice.
   */
  unarchiveWorkflowCas(id: string, expectedDraftRevision: number, updatedAt = Date.now()): WorkflowStoreWrite {
    return transaction(this.db, () => {
      // Before the row read, or a built-in - which owns no row - would be refused as
      // `not_found`, which is a sentence about a workflow the operator is looking at.
      const shipped = this.builtinWorkflowById(id);
      if (shipped) return { ok: false, reason: "builtin", current: shipped.definition };
      const current = this.getWorkflowInTransaction(id);
      if (!current) return { ok: false, reason: "not_found", current: null };
      if (current.archivedAt === null) return { ok: false, reason: "not_archived", current };
      if (current.draftRevision !== expectedDraftRevision) {
        return { ok: false, reason: "revision_conflict", current };
      }
      const result = this.db.prepare(
        `UPDATE workflow_definitions
            SET archived_at = NULL, updated_at = ?, draft_revision = draft_revision + 1
          WHERE id = ? AND draft_revision = ? AND archived_at IS NOT NULL`,
      ).run(updatedAt, id, expectedDraftRevision);
      if (Number(result.changes) !== 1) {
        return { ok: false, reason: "revision_conflict", current: this.getWorkflowInTransaction(id) };
      }
      return { ok: true, workflow: this.mustWorkflow(id) };
    });
  }

  /**
   * Remove a never-published workflow, row and all.
   *
   * The `published` guard is the entire reason this is ONE `DELETE` and not the eleven-table
   * walk `runRetention` performs below. `workflow_bindings.workflow_version_id` and
   * `workflow_runs.workflow_version_id` are both `NOT NULL` and both name a `workflow_versions`
   * row, so a workflow with no versions can have no binding; no binding means no run, and no
   * run means no submission, attempt, edge receipt, delivery, LLM call or event. Nothing is
   * orphaned here because nothing can exist to orphan - which matters because this family
   * declares no foreign keys, so SQLite would not have stopped us. Ensembles reach a workflow
   * only through a PUBLISHED version (`EnsembleManager.resolveWorkflowVersion` refuses
   * anything else), so `ensemble_runs.workflow_handoff_json` cannot name one of these either.
   *
   * Publish once and this refuses for good. An immutable version is audit history that
   * bindings, runs and ensemble handoffs quote by id, and archive stays the way to retire it.
   * The asymmetry is the feature: it is what keeps "delete" from ever meaning "rewrite the
   * record of what already ran".
   */
  deleteWorkflowCas(id: string, expectedDraftRevision: number): WorkflowDeleteWrite {
    return transaction(this.db, () => {
      // Before the `published` guard below. That guard would refuse a built-in anyway, since
      // one always names a current version - but it would say "publish once and this refuses
      // for good" about a workflow the operator never published, which sends them looking for
      // an archive they cannot take either.
      const shipped = this.builtinWorkflowById(id);
      if (shipped) return { ok: false, reason: "builtin", current: shipped.definition };
      const current = this.getWorkflowInTransaction(id);
      if (!current) return { ok: false, reason: "not_found", current: null };
      if (current.draftRevision !== expectedDraftRevision) {
        return { ok: false, reason: "revision_conflict", current };
      }
      // Both halves deliberately. `current_version_id` is the cheap pointer, the table is the
      // truth, and a row whose pointer was somehow cleared must still not lose its history.
      const published = current.currentVersionId !== null
        || this.db.prepare(`SELECT 1 FROM workflow_versions WHERE workflow_id = ? LIMIT 1`).get(id);
      if (published) return { ok: false, reason: "published", current };
      const result = this.db.prepare(
        `DELETE FROM workflow_definitions WHERE id = ? AND draft_revision = ?`,
      ).run(id, expectedDraftRevision);
      if (Number(result.changes) !== 1) {
        return { ok: false, reason: "revision_conflict", current: this.getWorkflowInTransaction(id) };
      }
      return { ok: true, workflow: current };
    });
  }

  /** Newest first, matching the row query, so a caller cannot tell a built-in from a row. */
  private builtinVersionsNewestFirst(workflowId: string): WorkflowVersion[] | null {
    const builtin = this.builtinWorkflowById(workflowId);
    return builtin ? [...builtin.versions].reverse() : null;
  }

  listWorkflowVersions(workflowId: string): WorkflowVersion[] {
    const shipped = this.builtinVersionsNewestFirst(workflowId);
    if (shipped) return shipped;
    const rows = this.db.prepare(
      `SELECT * FROM workflow_versions WHERE workflow_id = ? ORDER BY version DESC`,
    ).all(workflowId) as unknown[];
    const out: WorkflowVersion[] = [];
    for (const row of rows) {
      try { out.push(parseWorkflowVersionRow(row)); } catch (error) { diagnose(error); }
    }
    return out;
  }

  listWorkflowVersionMetadata(workflowId: string): WorkflowVersionMetadata[] {
    const shipped = this.builtinVersionsNewestFirst(workflowId);
    if (shipped) return shipped.map(({ graph: _graph, ...metadata }) => metadata);
    const rows = this.db.prepare(
      `SELECT id, workflow_id, version, source_draft_revision,
              completion_policy_json, resumption_policy, evidence_readiness_policy,
              binding_defaults_json, published_at, published_by_json,
              (SELECT json_group_array(json_extract(n.value,'$.persona.sourcePersonaId'))
               FROM json_each(CASE WHEN json_valid(graph_json) THEN graph_json END,'$.nodes') n
               WHERE CASE WHEN n.type='object' THEN json_extract(n.value,'$.kind')='persona'
                 AND json_extract(n.value,'$.persona.repositoryAccess')='read' END) AS read_personas
         FROM workflow_versions WHERE workflow_id = ? ORDER BY version DESC`,
    ).all(workflowId) as unknown[];
    const out: WorkflowVersionMetadata[] = [];
    for (const row of rows) {
      try { out.push(parseWorkflowVersionMetadataRow(row)); } catch (error) { diagnose(error); }
    }
    return out;
  }

  getWorkflowVersion(workflowId: string, version: number): WorkflowVersion | null {
    const builtin = this.builtinWorkflowById(workflowId);
    if (builtin) {
      return builtin.versions.find((candidate) => candidate.version === version) ?? null;
    }
    const row = this.db.prepare(
      `SELECT * FROM workflow_versions WHERE workflow_id = ? AND version = ?`,
    ).get(workflowId, version);
    if (!row) return null;
    try { return parseWorkflowVersionRow(row); } catch (error) { diagnose(error); return null; }
  }

  /**
   * The graph a publish of this draft would freeze, read from these exact catalogs, with its
   * fingerprint. One builder for `publishWorkflow` and `publishPreview`, so the fingerprint a card
   * shows is the one its apply compares.
   */
  private publishSnapshot(
    workflow: WorkflowDefinition,
    personas: readonly Persona[],
    sessionActions: readonly SessionAction[],
  ): { ok: true; graph: PublishedWorkflowGraph; fingerprint: string } | { ok: false; diagnostics: WorkflowDiagnostic[] } {
    const validation = this.validateDraft(workflow, { personas: [...personas], sessionActions: [...sessionActions] });
    if (!validation.valid) return { ok: false, diagnostics: validation.diagnostics };
    const personaMap = new Map(personas.map((persona) => [persona.id, persona]));
    const actionMap = new Map(sessionActions.map((action) => [action.id, action]));
    const graph = {
      nodes: workflow.draft.nodes.map((node) => {
        if (node.kind === "session_action") {
          const action = actionMap.get(node.sessionActionId);
          if (!action || action.archivedAt !== null) {
            throw new Error(
              `validated session action ${node.sessionActionId} disappeared during Publish`,
            );
          }
          return {
            id: node.id,
            kind: "session_action" as const,
            position: node.position,
            action: sessionActionSnapshotOf(action),
          };
        }
        if (node.kind !== "persona") return node;
        const persona = personaMap.get(node.personaId);
        if (!persona || persona.archivedAt !== null) {
          throw new Error(`validated Persona ${node.personaId} disappeared during Publish`);
        }
        return {
          id: node.id,
          kind: "persona" as const,
          position: node.position,
          persona: personaSnapshotOf(persona),
          // Copied BESIDE the snapshot, from the draft node rather than from the Persona
          // row, and only when the draft had one. That separation is what a published
          // version needs to keep answering: the snapshot says what the Persona
          // recommended when this version was cut, this says what the workflow chose, and
          // a version that merged them could never tell an operator which of the two they
          // are looking at.
          ...withExecutionOverride(node.executionOverride),
          ...withRecheckAfterRepair(node.recheckAfterRepair),
          ...(node.optionalForRecovery === undefined ? {} : { optionalForRecovery: node.optionalForRecovery }),
        };
      }),
      edges: workflow.draft.edges,
    } as PublishedWorkflowGraph;
    return { ok: true, graph, fingerprint: workflowGraphFingerprint(graph) };
  }

  /** The version number the next publish of a row workflow would insert. */
  private nextVersionNumber(id: string): number {
    return Number((this.db.prepare(
      `SELECT COALESCE(MAX(version), 0) AS value FROM workflow_versions WHERE workflow_id = ?`,
    ).get(id) as { value: number }).value) + 1;
  }

  /**
   * What publishing this draft now would produce, writing nothing: the same validation and
   * snapshot build as `publishWorkflow`. `alreadyPublished` follows the rule a publish with a
   * `requestId` applies, never the legacy one: true only when a version of this workflow already
   * has this source draft revision AND this exact snapshot fingerprint. So an unchanged draft
   * whose frozen Persona or Action changed since its last version is not already published, and
   * would become a new version. `version` is that existing version's number, or the next one.
   */
  publishPreview(id: string, expectedDraftRevision: number): WorkflowPublishPreview {
    const shipped = this.builtinWorkflowById(id);
    if (shipped) return { ok: false, reason: "builtin", current: shipped.definition };
    const workflow = this.getWorkflow(id);
    if (!workflow) return { ok: false, reason: "not_found", current: null };
    if (workflow.archivedAt !== null) return { ok: false, reason: "archived", current: workflow };
    if (workflow.draftRevision !== expectedDraftRevision) return { ok: false, reason: "revision_conflict", current: workflow };
    const snapshot = this.publishSnapshot(workflow, this.listPersonasInTransaction(), this.listSessionActionsInTransaction());
    if (!snapshot.ok) return { ok: false, reason: "validation", current: workflow, diagnostics: snapshot.diagnostics };
    const existing = this.db.prepare(
      `SELECT version FROM workflow_versions WHERE workflow_id = ? AND source_draft_revision = ? AND source_snapshot_fingerprint = ?`,
    ).get(id, expectedDraftRevision, snapshot.fingerprint) as { version: number } | undefined;
    return {
      ok: true,
      workflow,
      version: existing ? Number(existing.version) : this.nextVersionNumber(id),
      fingerprint: snapshot.fingerprint,
      graph: snapshot.graph,
      alreadyPublished: existing !== undefined,
    };
  }

  publishWorkflow(
    id: string,
    expectedDraftRevision: number,
    versionId: string,
    publishedAt = Date.now(),
    requestId?: string,
    /** Who is publishing, stored on a version this call inserts. A version reused is unchanged. */
    publishedBy?: WorkflowPublishedBy,
  ): WorkflowPublishWrite {
    return this.mutate(() => {
      // A built-in arrives published. Refusing here rather than at the route is what stops a
      // second caller from minting a row version against an id that owns no rows.
      const shipped = this.builtinWorkflowById(id);
      if (shipped) return { ok: false, reason: "builtin", current: shipped.definition };
      const workflow = this.getWorkflowInTransaction(id);
      if (!workflow) return { ok: false, reason: "not_found", current: null };
      if (requestId) {
        const receipt = this.db.prepare(`SELECT v.* FROM workflow_publish_requests r
          JOIN workflow_versions v ON v.id=r.version_id AND v.workflow_id=r.workflow_id
          WHERE r.workflow_id=? AND r.request_id=?`).get(id, requestId);
        if (receipt) {
          const version = parseWorkflowVersionRow(receipt);
          if (version.sourceDraftRevision !== expectedDraftRevision) return { ok: false, reason: "revision_conflict", current: workflow };
          return { ok: true, workflow, version, idempotent: true };
        }
      } else {
        // A legacy retry identifies only the draft revision. Resolve it before reading live grants.
        const versions = this.db.prepare(`SELECT * FROM workflow_versions
          WHERE workflow_id=? AND source_draft_revision=? LIMIT 2`).all(id, expectedDraftRevision);
        if (versions.length === 1) return { ok: true, workflow, version: parseWorkflowVersionRow(versions[0]), idempotent: true };
        if (versions.length > 1) return { ok: false, reason: "publish_request_id_required", current: workflow };
      }
      if (workflow.archivedAt !== null) return { ok: false, reason: "archived", current: workflow };
      if (workflow.draftRevision !== expectedDraftRevision) {
        return { ok: false, reason: "revision_conflict", current: workflow };
      }
      // BOTH catalogs read inside this transaction, and the snapshots below are taken from
      // these exact lists. Re-reading either after validation would open the window this
      // whole method exists to close: an action archived between the two reads would pass
      // validation and then be frozen into an immutable version as a live source.
      const snapshot = this.publishSnapshot(workflow, this.listPersonasInTransaction(), this.listSessionActionsInTransaction());
      if (!snapshot.ok) {
        return { ok: false, reason: "validation", current: workflow, diagnostics: snapshot.diagnostics };
      }
      const { graph, fingerprint } = snapshot;
      const publishResult = (version: WorkflowVersion, idempotent: boolean) => {
        if (requestId) this.db.prepare(`INSERT INTO workflow_publish_requests(workflow_id,request_id,version_id)
          VALUES(?,?,?)`).run(id, requestId, version.id);
        return { ok: true as const, workflow: this.mustWorkflow(id), version, idempotent };
      };
      const existing = this.db.prepare(
        `SELECT * FROM workflow_versions WHERE workflow_id = ? AND source_draft_revision = ? AND source_snapshot_fingerprint = ?`,
      ).get(id, expectedDraftRevision, fingerprint);
      if (existing) {
        const version = parseWorkflowVersionRow(existing);
        if (workflow.currentVersionId !== version.id) {
          this.db.prepare("UPDATE workflow_definitions SET current_version_id=?, updated_at=? WHERE id=?").run(version.id, publishedAt, id);
        }
        return publishResult(version, true);
      }
      const next = this.nextVersionNumber(id);
      this.db.prepare(
        `INSERT INTO workflow_versions (
           id, workflow_id, version, source_draft_revision, source_snapshot_fingerprint, graph_json,
           completion_policy_json, resumption_policy, evidence_readiness_policy,
           binding_defaults_json, published_at, published_by_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        versionId,
        id,
        next,
        expectedDraftRevision,
        fingerprint,
        JSON.stringify(graph),
        JSON.stringify(workflow.completionPolicy),
        // Frozen from the draft at publish time, exactly like the completion policy: a later
        // edit to the draft must not change how a version already bound behaves.
        workflow.resumptionPolicy,
        workflow.evidenceReadinessPolicy,
        JSON.stringify(workflow.bindingDefaults),
        publishedAt,
        publishedBy ? JSON.stringify(publishedBy) : null,
      );
      this.db.prepare(
        `UPDATE workflow_definitions SET current_version_id = ?, updated_at = ? WHERE id = ?`,
      ).run(versionId, publishedAt, id);
      return publishResult(this.mustWorkflowVersion(id, next), false);
    }, (result) => result.ok ? { kind: "version", id: result.version.id, now: publishedAt } : null);
  }

  summary(workflow: WorkflowDefinition): WorkflowSummary {
    const validation = this.validateDraft(workflow);
    // Resolve the WHOLE current version because the summary now projects its bounded asset ids
    // as well as its version number. `getWorkflowVersionById` is already the one resolver for
    // row-backed and built-in versions, so this does not create a second opinion about either.
    const current = workflow.currentVersionId === null
      ? null
      : this.getWorkflowVersionById(workflow.currentVersionId);
    return {
      id: workflow.id,
      name: workflow.name,
      description: workflow.description,
      engine: workflowEngineOf(workflow),
      draftRevision: workflow.draftRevision,
      currentVersionId: workflow.currentVersionId,
      publishedVersion: current?.version ?? null,
      archivedAt: workflow.archivedAt,
      updatedAt: workflow.updatedAt,
      errorCount: validation.diagnostics.filter((item) => item.severity === "error").length,
      warningCount: validation.diagnostics.filter((item) => item.severity === "warning").length,
      nodeCount: workflow.draft.nodes.length,
      personaCount: workflow.draft.nodes.filter((node) => node.kind === "persona").length,
      builtin: workflow.builtin,
      assetReferences: {
        draft: workflowAssetReferenceSet(workflow.draft),
        published: current ? workflowAssetReferenceSet(current.graph) : null,
      },
    };
  }

  private resolvePinnedVersion<T>(id: string, columns: "*" | "resumption_policy" | "completion_policy_json" | "workflow_id",
    stored: (row: Record<string, unknown>) => T, builtin: (version: WorkflowVersion) => T): T | null {
    const row = this.db.prepare(`SELECT ${columns} FROM workflow_versions WHERE id = ?`).get(id);
    if (row) {
      try { return stored(row); } catch (error) { diagnose(error); return null; }
    }
    const version = this.builtinWorkflowVersion(id);
    return version ? builtin(version) : null;
  }

  resumptionPolicy(versionId: string): WorkflowResumptionPolicy | null {
    return this.resolvePinnedVersion(versionId, "resumption_policy",
      row => readResumptionPolicy(row.resumption_policy as string | null), version => version.resumptionPolicy);
  }

  /**
   * The one resolver every binding and every run goes through.
   *
   * It consults the catalog with no shadowing applied, because a binding holding a built-in
   * version id must resolve even when an operator's same-named workflow is hiding the
   * built-in from the library listing.
   */
  getWorkflowVersionById(id: string): WorkflowVersion | null {
    return this.resolvePinnedVersion(id, "*", parseWorkflowVersionRow, version => version);
  }

  listBindings(includeArchived = false, sessionId?: string): WorkflowBinding[] {
    const rows = this.db.prepare(
      `SELECT * FROM workflow_bindings
        WHERE ${includeArchived ? "1" : "state <> 'archived'"}
          ${sessionId === undefined ? "" : "AND session_id = ?"}
        ORDER BY updated_at DESC, id ASC`,
    ).all(...(sessionId === undefined ? [] : [sessionId])) as unknown[];
    return rows.flatMap((row) => {
      try { return [parseWorkflowBindingRow(row)]; } catch (error) { diagnose(error); return []; }
    });
  }

  /**
   * What a model call made for this run is recorded against: the workflow, its round, and the
   * conversation, task and pull request under review. Read when the call is made, because the
   * session can lose its task, or gain its pull request, later.
   */
  spendLinks(run: WorkflowRun, round: number): LlmSpendContext {
    const binding = this.getBinding(run.bindingId);
    const taskId = binding?.sessionId ? taskIdForSession(binding.sessionId) : null;
    const pinned = run.inspectorPrKey ? getInspectorPr(run.inspectorPrKey)?.url : undefined;
    // Only a task records pull requests for a second checkout. The session's own is on its episode.
    const observed = binding?.repoRoot
      ? taskId && workEpisodeRepoPrsForTask(taskId).find((pr) => pr.repoRoot === binding.repoRoot)?.prUrl
      : taskId ? primaryRepoPrForTask(taskId).prUrl
        : binding?.sessionId && sessionWorkEpisodeFor(binding.sessionId)?.prUrl;
    const prUrl = pinned ?? observed;
    const workflowId = this.resolvePinnedVersion(run.workflowVersionId, "workflow_id",
      (row) => String(row.workflow_id), (version) => version.workflowId);
    const workflowName = workflowId ? this.getWorkflow(workflowId)?.name : undefined;
    return {
      workflowRunId: run.id,
      round,
      ...(workflowId ? { workflowId } : {}),
      ...(workflowName ? { workflowName } : {}),
      ...(binding ? { conversationKey: binding.noteKey } : {}),
      ...(taskId ? { taskId } : {}),
      ...(prUrl ? { prUrl } : {}),
    };
  }

  getBinding(id: string): WorkflowBinding | null {
    const row = this.db.prepare(`SELECT * FROM workflow_bindings WHERE id = ?`).get(id);
    if (!row) return null;
    try { return parseWorkflowBindingRow(row); } catch (error) { diagnose(error); return null; }
  }

  /**
   * The armed-workflow projection for one binding, or null when there is no such row.
   *
   * Archived bindings resolve too. The caller decides what an archived one means - the
   * registry drops it from the fleet stream, while a route asking about a specific id wants
   * the answer rather than silence.
   */
  bindingSummary(id: string): WorkflowBindingSummary | null {
    const binding = this.getBinding(id);
    return binding ? this.toBindingSummary(binding) : null;
  }

  /** Every non-archived binding as a summary, for the boot-time stream seed. */
  listBindingSummaries(): WorkflowBindingSummary[] {
    return this.listBindings().map((binding) => this.toBindingSummary(binding));
  }

  /**
   * Resolve a binding's workflow identity for display.
   *
   * Two lookups rather than a SQL join, and deliberately so: `getWorkflowVersionById` already
   * falls back to the built-in catalog, which is the case a join CANNOT reach - a shipped
   * workflow has no `workflow_versions` row, so joining alone reports the No-Mistakes Review
   * every dispatch arms as a deleted version. `getWorkflow` resolves built-ins by id for the
   * same reason. Bindings are counted in the dozens and this runs on binding change, not per
   * frame, so the clarity is worth more than folding it into `WORKFLOW_RUN_SUMMARY_SELECT`'s
   * shape. A version that truly no longer resolves keeps the id visible rather than inventing
   * a name: an operator can paste it into a bug report.
   */
  private toBindingSummary(binding: WorkflowBinding): WorkflowBindingSummary {
    const version = this.getWorkflowVersionById(binding.workflowVersionId);
    const workflow = version ? this.getWorkflow(version.workflowId) : null;
    return {
      id: binding.id,
      workflowVersionId: binding.workflowVersionId,
      workflowId: version?.workflowId ?? `missing:${binding.workflowVersionId}`,
      workflowName: workflow?.name ?? "Missing workflow version",
      workflowVersion: version?.version ?? 0,
      noteKey: binding.noteKey,
      sessionId: binding.sessionId,
      // The same COALESCE `WORKFLOW_RUN_SUMMARY_SELECT` does, in TypeScript because this
      // projection starts from a parsed row rather than a join: '' means "the session's own
      // checkout", whose root is the one the binding captured.
      ...(binding.repoRoot || binding.sessionRepoRoot
        ? { repoRoot: binding.repoRoot || binding.sessionRepoRoot }
        : {}),
      triggerMode: binding.triggerMode,
      deliveryMode: binding.deliveryMode,
      state: binding.state,
      updatedAt: binding.updatedAt,
    };
  }

  /**
   * The active binding that follows this conversation's OWN checkout.
   *
   * Unchanged in meaning by the repository dimension, and that is deliberate: every existing
   * caller - the create conflict check, the dispatch arming, the Foreman claim, reattach -
   * asks about the conversation's own binding, and a multi-repo task's secondary bindings are
   * daemon-created siblings none of them may accidentally pick up. `activeBindingsForNote`
   * below is the one that sees all of them.
   */
  activeBindingForNote(noteKey: string): WorkflowBinding | null {
    const row = this.db.prepare(
      `SELECT * FROM workflow_bindings
        WHERE note_key = ? AND repo_root = '' AND state = 'active'`,
    ).get(noteKey);
    return row ? parseWorkflowBindingRow(row) : null;
  }

  /** Includes paused/archived ownership so a missing dispatch binding is not an opt-out. */
  latestBindingForNote(noteKey: string): WorkflowBinding | null {
    const row = this.db.prepare(
      `SELECT * FROM workflow_bindings WHERE note_key = ? AND repo_root = ''
       ORDER BY created_at DESC, updated_at DESC, id ASC LIMIT 1`,
    ).get(noteKey);
    return row ? parseWorkflowBindingRow(row) : null;
  }

  /**
   * Every active binding on this conversation - the session's own first, then one per
   * secondary repository in path order.
   *
   * Its length is also the cheap "is this conversation running more than one review" test the
   * delivery queue gates itself on, answered from the active-binding index alone.
   */
  activeBindingsForNote(noteKey: string): WorkflowBinding[] {
    const rows = this.db.prepare(
      `SELECT * FROM workflow_bindings
        WHERE note_key = ? AND state = 'active'
        ORDER BY repo_root ASC`,
    ).all(noteKey) as unknown[];
    return rows.flatMap((row) => {
      try { return [parseWorkflowBindingRow(row)]; } catch (error) { diagnose(error); return []; }
    });
  }

  /** The active binding reviewing one named repository of this conversation. */
  activeBindingForNoteRepo(noteKey: string, repoRoot: string): WorkflowBinding | null {
    const row = this.db.prepare(
      `SELECT * FROM workflow_bindings
        WHERE note_key = ? AND repo_root = ? AND state = 'active'`,
    ).get(noteKey, repoRoot);
    return row ? parseWorkflowBindingRow(row) : null;
  }

  /** Compare every active repository slot, including its pinned version and write scope. */
  runtimeTransferBindingsMatch(noteKey: string, expected: readonly TransferBinding[]): boolean {
    return JSON.stringify(this.activeBindingsForNote(noteKey).map(transferBinding)) === JSON.stringify(expected);
  }

  /** Registry/task/review owners must share the coordinator's single commit boundary. */
  assertRuntimeTransferConnection(db: DatabaseSync): void {
    if (this.db !== db) throw new Error("Runtime transfer owners must share the daemon database connection");
  }

  /** Synchronous owner write, composed into the coordinator's adoption transaction. */
  transferRuntimeBindings(noteKey: string, sourceId: string, successorId: string,
    expected: readonly TransferBinding[], now = Date.now()): void {
    if (!this.db.isTransaction) throw new Error("Workflow transfer requires an ownership transaction");
    if (!this.runtimeTransferBindingsMatch(noteKey, expected)) throw new Error("Pinned workflow ownership changed");
    for (const binding of expected) {
      if (binding.sessionId !== sourceId) throw new Error("Conflicting workflow owner");
      this.mutate(() => {
        this.moveReviewAnswerAttachment(binding.id, sourceId, now);
        this.db.prepare("UPDATE workflow_bindings SET session_id = ?, updated_at = ? WHERE id = ?")
          .run(successorId, now, binding.id);
        const run = this.activeRunForBinding(binding.id);
        if (run) this.appendEvent(run.id, "binding_transferred", { priorSessionId: sourceId, sessionId: successorId }, now);
        // Payload and historical attribution stay immutable. Only an unsent destination moves.
        this.db.prepare(`UPDATE workflow_deliveries SET session_id = ?, updated_at = ?
          WHERE session_id = ? AND note_key = ? AND state = 'prepared'
            AND run_id IN (SELECT id FROM workflow_runs WHERE binding_id = ?)`)
          .run(successorId, now, sourceId, noteKey, binding.id);
      }, () => ({ kind: "binding", id: binding.id, now }));
    }
  }

  insertBinding(input: WorkflowBindingInsert): WorkflowBinding {
    return this.mutate(() => {
      const judgeRepairPolicy = input.judgeRepairPolicy !== undefined
        ? input.judgeRepairPolicy
        : this.getWorkflowVersionById(input.workflowVersionId)?.bindingDefaults.judgeRepairPolicy
          ?? DEFAULT_WORKFLOW_JUDGE_REPAIR_POLICY;
      const owner = this.workflowOwner(input.sessionId, input.noteKey);
      this.db.prepare(
        `INSERT INTO workflow_bindings (
           id, workflow_version_id, note_key, session_id, session_agent, session_name,
           session_cwd, session_repo_root, repo_root, trigger_mode, delivery_mode, state,
           max_repair_rounds, judge_repair_policy_json, created_at, updated_at, owner_task_id, owner_work_unit_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
      ).run(
        input.id,
        input.workflowVersionId,
        input.noteKey,
        input.sessionId,
        input.sessionAgent,
        input.sessionName,
        input.sessionCwd,
        input.sessionRepoRoot,
        input.repoRoot ?? "",
        input.triggerMode,
        input.deliveryMode,
        input.maxRepairRounds,
        judgeRepairPolicy && JSON.stringify(judgeRepairPolicy),
        input.now,
        input.now,
        owner.taskId,
        owner.unitId,
      );
      const binding = this.getBinding(input.id);
      if (!binding) throw new Error(`Workflow binding ${input.id} disappeared after insert`);
      return binding;
    }, (result) => ({ kind: "binding", id: result.id, now: input.now }));
  }

  /** Replace the conversation's anchor and any repository siblings as one durable change. */
  replaceBindingAndCancel(expectedId: string, input: WorkflowBindingInsert): {
    created: WorkflowBinding;
    archived: Array<{ binding: WorkflowBinding; cancelledRunId: string | null }>;
  } | null {
    return transaction(this.db, () => {
      const current = this.activeBindingForNote(input.noteKey);
      if (current?.id !== expectedId || current.sessionId !== input.sessionId) return null;
      const archived = this.activeBindingsForNote(input.noteKey).map((binding) => {
        const result = this.archiveBindingAndCancel(binding.id, input.now, "replaced");
        if (!result) throw new Error(`Workflow binding ${binding.id} disappeared during replacement`);
        return result;
      });
      return { archived, created: this.insertBinding(input) };
    });
  }

  updateBinding(
    id: string,
    patch: Partial<Pick<WorkflowBinding, "defaultDisabledNodeIds" | "triggerMode" | "deliveryMode" | "state" | "maxRepairRounds">>,
    now = Date.now(),
  ): WorkflowBinding | null {
    return this.mutate(() => {
      const assignments: string[] = [];
      const values: Array<string | number> = [];
      if (patch.defaultDisabledNodeIds !== undefined) {
        assignments.push("default_disabled_nodes_json = ?");
        values.push(JSON.stringify(patch.defaultDisabledNodeIds));
      }
      if (patch.triggerMode !== undefined) { assignments.push("trigger_mode = ?"); values.push(patch.triggerMode); }
      if (patch.deliveryMode !== undefined) { assignments.push("delivery_mode = ?"); values.push(patch.deliveryMode); }
      if (patch.state !== undefined) { assignments.push("state = ?"); values.push(patch.state); }
      if (patch.maxRepairRounds !== undefined) {
        assignments.push("max_repair_rounds = ?");
        values.push(patch.maxRepairRounds);
      }
      if (assignments.length === 0) return this.getBinding(id);
      assignments.push("updated_at = ?");
      values.push(now, id);
      this.db.prepare(`UPDATE workflow_bindings SET ${assignments.join(", ")} WHERE id = ?`).run(...values);
      return this.getBinding(id);
    }, (result) => result ? { kind: "binding", id, now } : null);
  }

  /** Only exact session assignments and launch records count. Registry.taskForSession
   * can also match a path, which a pool slot gives to many unrelated tasks. */
  private workflowOwner(sessionId: string, noteKey: string) {
    const task = this.db.prepare("SELECT id, status, work_unit_id FROM tasks WHERE session_id=?").get(sessionId);
    const launch = this.db.prepare("SELECT work_unit_id FROM session_launch_work_units WHERE note_key=?").get(noteKey);
    return {
      taskId: task?.id as string | undefined ?? null,
      unitId: (task?.work_unit_id ?? launch?.work_unit_id ?? null) as string | null,
      inactive: !!task && !ACTIVE_TASK_STATUSES.some(status => status === task.status),
    };
  }

  /** A hand-started conversation can already have a review when its first task
   * is linked. Pin that assignment once, including sibling repository bindings. */
  recordBindingTask(sessionId: string, noteKey: string): void {
    const owner = this.workflowOwner(sessionId, noteKey);
    if (!owner.taskId || owner.inactive) return;
    this.db.prepare(`UPDATE workflow_bindings SET owner_task_id=?, owner_work_unit_id=?
      WHERE state<>'archived' AND note_key=? AND COALESCE(session_id,last_session_id)=?
        AND owner_task_id IS NULL AND (owner_work_unit_id IS NULL OR owner_work_unit_id=?)`)
      .run(owner.taskId, owner.unitId, noteKey, sessionId, owner.unitId);
  }

  completedTaskBindings(taskId?: string): string[] {
    return this.db.prepare(`SELECT b.id FROM workflow_bindings b JOIN tasks t ON t.id=b.owner_task_id
      WHERE b.state <> 'archived' AND t.status='done' ${taskId ? "AND t.id=?" : ""}`)
      .all(...(taskId ? [taskId] : [])).map(row => String(row.id));
  }

  /** Shared by the picker, the write transaction and the live review guards. */
  bindingOwnerRefusal(binding: WorkflowBinding, sessionId: string, noteKey: string, moving = false): string | null {
    if (binding.state === "archived") return "This binding is closed. Start a new review for the current task.";
    const task = binding.ownerTaskId && this.db.prepare("SELECT status FROM tasks WHERE id=?").get(binding.ownerTaskId);
    if (task && task.status === "done") return "The original task is complete. Start a new review.";
    const target = this.workflowOwner(sessionId, noteKey);
    const sameTask = !!binding.ownerTaskId && target.taskId === binding.ownerTaskId;
    const sameUnit = !!binding.ownerWorkUnitId && target.unitId === binding.ownerWorkUnitId;
    const sameConversation = binding.noteKey === noteKey && (binding.sessionId ?? binding.lastSessionId) === sessionId;
    if (!target.inactive && (!binding.ownerTaskId || task) && (
      sameTask || (sameUnit && (moving || !binding.ownerTaskId || !target.taskId))
      || (sameConversation && !binding.ownerTaskId && !binding.ownerWorkUnitId)
    )) return null;
    return "Reattach requires the same unfinished task or work unit. Start a new review if ownership cannot be verified.";
  }

  reattachBinding(
    id: string,
    input: Pick<WorkflowBindingInsert, "noteKey" | "sessionId" | "sessionAgent" | "sessionName" | "sessionCwd" | "sessionRepoRoot">,
    now = Date.now(),
    intent: "reattach" | "resume_handoff" | "hibernate" = "reattach",
    origin: { surface: string; actor?: string } = { surface: "API" },
  ): WorkflowBinding | null {
    return this.mutate(() => {
      const prior = this.getBinding(id);
      if (!prior || prior.state === "archived" || (prior.sessionAgent && prior.sessionAgent !== input.sessionAgent)
        || prior.sessionCwd !== input.sessionCwd || prior.sessionRepoRoot !== input.sessionRepoRoot) return null;
      const active = this.activeRunForBinding(id);
      // Hibernation is a transactional move of an armed conversation before its task
      // row switches sessions. A failed ensemble handoff may only retry its original note.
      if (intent === "hibernate") {
        if (active || prior.noteKey !== input.noteKey || prior.state !== "active") return null;
      } else if (intent === "resume_handoff") {
        const claim = this.claimForBinding(id);
        const latest = active && this.latestSubmissionMetadata(active.id);
        if (!claim || prior.noteKey !== input.noteKey || (active && (
          !CAPTURE_RESUMABLE_PHASES.some(phase => phase === active.currentPhase)
          || latest?.status !== "failed" || latest.round !== 1 || latest.triggerKey !== claim.sourceKey
        ))) return null;
        if (this.bindingOwnerRefusal(prior, input.sessionId, input.noteKey)) return null;
      } else if (active?.status === "capturing" || active?.status === "running"
        || this.bindingOwnerRefusal(prior, input.sessionId, input.noteKey, true)) return null;
      if (prior.state !== "active" || prior.sessionId !== input.sessionId || prior.noteKey !== input.noteKey) {
        this.moveReviewAnswerAttachment(id, prior.state === "active" ? prior.sessionId : null, now);
      }
      const owner = this.workflowOwner(input.sessionId, input.noteKey);
      this.db.prepare(
        `UPDATE workflow_bindings
            SET note_key = ?, session_id = ?, session_agent = ?, session_name = ?,
                session_cwd = ?, session_repo_root = ?, state = 'active', updated_at = ?,
                owner_task_id = COALESCE(?, owner_task_id), owner_work_unit_id = COALESCE(?, owner_work_unit_id),
                last_session_id = NULL
          WHERE id = ? AND state <> 'archived'`,
      ).run(input.noteKey, input.sessionId, input.sessionAgent, input.sessionName, input.sessionCwd,
        input.sessionRepoRoot, now, intent === "hibernate" ? null : owner.taskId, owner.unitId, id);
      if (active && intent === "reattach") {
        for (const delivery of this.listDeliveries(active.id)) {
          if (delivery.state !== "prepared" && delivery.state !== "refused") continue;
          if (this.requireDeliveryRetryConfirmation(delivery.id, now)) {
            this.appendEvent(active.id, "delivery_retry_confirmation_required", {
              deliveryId: delivery.id, priorSessionId: delivery.sessionId, priorNoteKey: delivery.noteKey,
              sessionId: input.sessionId, noteKey: input.noteKey,
            }, now);
          }
        }
        const nextRound = (this.latestSubmissionIdentity(active.id)?.round ?? 0) + 1;
        this.beginFreshReview(active.id, nextRound, "reattach");
        this.db.prepare(`UPDATE workflow_node_attempts SET state='cancelled', finished_at=?, updated_at=?
          WHERE submission_id IN (SELECT id FROM workflow_submissions WHERE run_id=?)
          AND state='waiting' AND session_action_snapshot_json IS NOT NULL`).run(now, now, active.id);
        this.setRunState(active.id, "waiting_for_session", "reattached_resubmit_required", {
          priorNoteKey: prior.noteKey, noteKey: input.noteKey,
        }, now);
      }
      if (active) this.appendEvent(active.id, intent === "reattach" ? "binding_reattached" : "handoff_resumed", {
        priorSessionId: prior.sessionId ?? prior.lastSessionId ?? null, priorSessionName: prior.sessionName,
        priorNoteKey: prior.noteKey, noteKey: input.noteKey, sessionId: input.sessionId, ...origin,
      }, now);
      return this.getBinding(id);
    }, (result) => result ? { kind: "binding", id, now } : null);
  }

  /** A changed checkout invalidates proof but is still a repair by the same session.
   * Only reattachment starts a new history for judge failures and exhaustion skips. */
  beginFreshReview(runId: string, round: number, reason: "checkout" | "reattach" = "checkout"): void {
    this.db.prepare(`UPDATE workflow_runs SET review_start_round=?, check_budget_epoch_round=?,
      attachment_start_round=CASE WHEN ? THEN ? ELSE attachment_start_round END
      WHERE id=? AND review_start_round<?`).run(round, round, Number(reason === "reattach"), round, runId, round);
  }

  reviewStartRound(runId: string): number {
    return Number(this.db.prepare("SELECT review_start_round FROM workflow_runs WHERE id=?").get(runId)?.review_start_round ?? 1);
  }

  private moveReviewAnswerAttachment(bindingId: string, departingSessionId: string | null, now: number): void {
    const run = this.activeRunForBinding(bindingId);
    if (!run?.intent) return;
    this.retainAttachedReviewAnswers(run, departingSessionId);
    this.db.prepare(`
      INSERT INTO workflow_run_review_attachment_boundaries (run_id, attached_at, recording_order)
      VALUES (?, ?, ?)
      ON CONFLICT (run_id) DO UPDATE SET attached_at = excluded.attached_at, recording_order = excluded.recording_order
    `).run(run.id, now, workflowDecisionRecordingOrder(this.db));
  }

  private retainAttachedReviewAnswers(run: WorkflowRun | null, sessionId: string | null): void {
    if (!run?.intent || !sessionId) return;
    retainWorkflowOperatorAnswers(this.db, run.id, sessionId, run.intent.frozenAt, run.intent.decisionOrderAtFreeze);
  }

  claimBySourceKey(sourceKey: string): WorkflowBindingClaim | null {
    const row = this.db.prepare(
      `SELECT * FROM workflow_binding_claims WHERE source_key = ?`,
    ).get(sourceKey);
    if (!row) return null;
    try { return parseWorkflowBindingClaimRow(row); } catch (error) { diagnose(error); return null; }
  }

  claimForBinding(bindingId: string): WorkflowBindingClaim | null {
    const row = this.db.prepare(
      `SELECT * FROM workflow_binding_claims WHERE binding_id = ?`,
    ).get(bindingId);
    if (!row) return null;
    try { return parseWorkflowBindingClaimRow(row); } catch (error) { diagnose(error); return null; }
  }

  /** Before round one, the claim holds a policy message or a session or transfer refusal. */
  recordExternalClaimRefusal(bindingId: string, refusal: string): void {
    this.db.prepare("UPDATE workflow_binding_claims SET pre_reservation_refusal = ? WHERE binding_id = ?")
      .run(refusal, bindingId);
  }

  externalClaimRefusal(bindingId: string): string | null {
    const row = this.db.prepare("SELECT pre_reservation_refusal FROM workflow_binding_claims WHERE binding_id = ?")
      .get(bindingId);
    return row?.pre_reservation_refusal ? String(row.pre_reservation_refusal) : null;
  }

  /**
   * Resolve one external orchestrator's claim, creating the claim and its binding together
   * or returning exactly what an earlier call created.
   *
   * One transaction because the two halves are one fact: a claim pointing at a binding that
   * was never inserted, or a binding no claim can find again, would each make the retry
   * create a second review of the same result. `BEGIN IMMEDIATE` takes the write lock before
   * the conflict check, so the check and the insert cannot interleave with a concurrent
   * caller inside this single-writer daemon.
   *
   * An active binding already owning that conversation is a TYPED CONFLICT, never an
   * adoption: silently taking it over would point somebody else's run at this result, and
   * silently replacing it would discard a review an operator started.
   */
  ensureExternalBindingClaim(input: WorkflowExternalClaimInput): WorkflowExternalClaimResult {
    return transaction(this.db, () => {
      const existing = this.claimBySourceKey(input.sourceKey);
      if (existing) {
        const binding = this.getBinding(existing.bindingId);
        return binding
          ? { ok: true as const, claim: existing, binding, created: false }
          : { ok: false as const, reason: "binding_missing" as const, conflict: null };
      }
      const conflict = this.activeBindingForNote(input.binding.noteKey);
      if (conflict) return { ok: false as const, reason: "note_conflict" as const, conflict };
      const binding = this.insertBinding(input.binding);
      this.db.prepare(
        `INSERT INTO workflow_binding_claims (
           source_key, source_kind, source_id, binding_id, created_at
         ) VALUES (?, ?, ?, ?, ?)`,
      ).run(input.sourceKey, input.sourceKind, input.sourceId, binding.id, input.now);
      const claim = this.claimBySourceKey(input.sourceKey);
      if (!claim) throw new Error(`Workflow binding claim ${input.sourceKey} disappeared after insert`);
      return { ok: true as const, claim, binding, created: true };
    });
  }

  getRunMetadata(id: string): WorkflowRunMetadata | null {
    const row = this.db.prepare(`SELECT ${runMetadataColumns} FROM workflow_runs r WHERE r.id = ?`).get(id);
    if (!row) return null;
    try { return parseRunMetadata(row); } catch (error) { diagnose(error); return null; }
  }

  /**
   * Join a run row with its newest intent adoption, so `parseWorkflowRunRow` reads the adopted
   * intent and criteria in place of the creation columns (editable intent, phase 3). A row with no
   * adoption comes back untouched, so such a run parses exactly as it did before adoptions existed.
   */
  private withIntentAdoption(row: unknown, round?: number): unknown {
    const id = row && typeof row === "object" ? (row as { id?: unknown }).id : undefined;
    if (typeof id !== "string") return row;
    const adoption = this.db.prepare(
      `SELECT intent_json AS adopted_intent_json, criteria_json AS adopted_criteria_json,
              sequence AS adoption_sequence, objective_version AS adoption_objective_version,
              after_round AS adoption_after_round, created_at AS adoption_created_at
         FROM workflow_run_intent_adoptions WHERE run_id = ? AND after_round < ?
        ORDER BY sequence DESC LIMIT 1`,
    ).get(id, round ?? Number.MAX_SAFE_INTEGER);
    return adoption ? { ...(row as object), ...adoption } : row;
  }

  /**
   * A run as one round reviews it (editable intent, phase 3): its intent is the newest adoption
   * written before that round was reserved, or the one it was created with. Every capture of a
   * round reads this, so a continuation segment captured after an adoption still judges the intent
   * its round began with, and the adoption applies from the next round on.
   */
  /**
   * A run as one intent basis reads it: `sequence` 0 is the intent it was created with, a later
   * sequence that adoption. What a round's criteria are frozen onto and checked against.
   */
  private getRunAtBasis(id: string, sequence: number): WorkflowRun | null {
    const row = this.db.prepare(`SELECT * FROM workflow_runs WHERE id = ?`).get(id);
    if (!row) return null;
    const adoption = sequence > 0 ? this.db.prepare(
      `SELECT intent_json AS adopted_intent_json, criteria_json AS adopted_criteria_json,
              sequence AS adoption_sequence, objective_version AS adoption_objective_version,
              after_round AS adoption_after_round, created_at AS adoption_created_at
         FROM workflow_run_intent_adoptions WHERE run_id = ? AND sequence = ?`,
    ).get(id, sequence) : undefined;
    if (sequence > 0 && !adoption) return null;
    return parseWorkflowRunRow(adoption ? { ...(row as object), ...adoption } : row);
  }

  getRunForRound(id: string, round: number): WorkflowRun | null {
    const row = this.db.prepare(`SELECT * FROM workflow_runs WHERE id = ?`).get(id);
    if (!row) return null;
    try { return parseWorkflowRunRow(this.withIntentAdoption(row, round)); } catch (error) { diagnose(error); return null; }
  }

  /** Every later intent the operator applied to a run, oldest first. */
  listRunIntentAdoptions(runId: string): WorkflowRunIntentAdoption[] {
    const rows = this.db.prepare(
      `SELECT sequence, objective_version, change_id, actor, surface, after_round, created_at
         FROM workflow_run_intent_adoptions WHERE run_id = ? ORDER BY sequence ASC`,
    ).all(runId) as Array<{
      sequence: number; objective_version: number; change_id: number | null; actor: string;
      surface: string | null; after_round: number; created_at: number;
    }>;
    return rows.map((row) => ({
      sequence: Number(row.sequence),
      objectiveVersion: Number(row.objective_version),
      changeId: row.change_id === null ? null : Number(row.change_id),
      actor: isIntentActor(row.actor) ? row.actor : "daemon",
      surface: (INTENT_SURFACES as readonly string[]).includes(row.surface ?? "") ? row.surface as IntentSurface : null,
      afterRound: Number(row.after_round),
      createdAt: Number(row.created_at),
    }));
  }

  /**
   * Append one intent adoption to a run in progress (editable intent, phase 3).
   *
   * Refuses a run that has finished and one whose intent state is not `frozen`: a run created
   * before freezing keeps reading the live intent, and one whose basis cannot be read has nothing an
   * adoption could replace honestly. The sequence is the next in the run, `after_round` is the run's
   * newest round, and the snapshot is validated through the same serializer the creation column
   * uses, so an adoption that could not be read back is refused here rather than blocking the run
   * later. Joins a transaction that is already open, so the intent change that caused it commits or
   * rolls back with it.
   */
  adoptRunIntent(runId: string, input: {
    intent: WorkflowRunIntentSnapshot;
    changeId: number | null;
    actor: IntentActor;
    surface: IntentSurface | null;
  }, now = Date.now()):
    | { ok: true; adoption: WorkflowRunIntentAdoption }
    | { ok: false; reason: "missing" | "finished" | "not_frozen" } {
    const intentJson = frozenIntentJson(runId, input.intent);
    return transaction(this.db, () => {
      const run = this.getRun(runId);
      if (!run) return { ok: false as const, reason: "missing" as const };
      if (!workflowRunIsOpen(run.status)) return { ok: false as const, reason: "finished" as const };
      if (run.intentState !== "frozen" || !run.intent) return { ok: false as const, reason: "not_frozen" as const };
      const last = this.db.prepare(
        `SELECT COALESCE(MAX(sequence), 0) AS sequence FROM workflow_run_intent_adoptions WHERE run_id = ?`,
      ).get(runId) as { sequence: number };
      const round = this.db.prepare(
        `SELECT COALESCE(MAX(round), 0) AS round FROM workflow_submissions WHERE run_id = ?`,
      ).get(runId) as { round: number };
      const adoption: WorkflowRunIntentAdoption = {
        sequence: Number(last.sequence) + 1,
        objectiveVersion: input.intent.intentSource?.objectiveVersion ?? 0,
        changeId: input.changeId,
        actor: input.actor,
        surface: input.surface,
        afterRound: Number(round.round),
        createdAt: now,
      };
      this.db.prepare(
        `INSERT INTO workflow_run_intent_adoptions
           (run_id, sequence, intent_json, criteria_json, objective_version, change_id, actor, surface, after_round, created_at)
         VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
      ).run(runId, adoption.sequence, intentJson, adoption.objectiveVersion, adoption.changeId,
        adoption.actor, adoption.surface, adoption.afterRound, now);
      this.appendEvent(runId, "intent_adopted", {
        sequence: adoption.sequence,
        objectiveVersion: adoption.objectiveVersion,
        changeId: adoption.changeId,
        actor: adoption.actor,
        surface: adoption.surface,
        afterRound: adoption.afterRound,
      }, now);
      return { ok: true as const, adoption };
    });
  }

  getRun(id: string): WorkflowRun | null {
    return this.parseCurrentRun(this.db.prepare(`SELECT * FROM workflow_runs WHERE id = ?`).get(id));
  }

  private parseCurrentRun(row: Record<string, unknown> | undefined): WorkflowRun | null {
    if (!row) return null;
    try { return parseWorkflowRunRow(this.withIntentAdoption(row)); } catch (error) { diagnose(error); return null; }
  }

  /**
   * Why a run was ended by something other than its own result, or null: a run that ended before
   * the reason was recorded, or one nothing replaced. A read of one column, kept off the run model
   * so no fleet-wide summary or dashboard payload carries it.
   */
  runEndedReason(runId: string): WorkflowRunEndedReason | null {
    const row = this.db.prepare("SELECT ended_reason FROM workflow_runs WHERE id = ?").get(runId) as { ended_reason: string | null } | undefined;
    const reason = row?.ended_reason ?? null;
    return (WORKFLOW_RUN_ENDED_REASONS as readonly string[]).includes(reason ?? "") ? reason as WorkflowRunEndedReason : null;
  }

  // The sole writer also owns this connection-local cache. SQLite can spill
  // TEMP pages to disk, so a scan larger than the page cache never evicts
  // validation results. Triggers invalidate in the writer's transaction,
  // including same-timestamp edits, replacements and rollbacks.
  private ensureShippingCache() {
    this.db.exec(`CREATE TEMP TABLE IF NOT EXISTS shipping_gates (
        run_id TEXT PRIMARY KEY, request TEXT, pr_key TEXT, entered_at INTEGER, wait_reason TEXT
      ) WITHOUT ROWID;
      CREATE TEMP TRIGGER IF NOT EXISTS shipping_gate_changed
        AFTER UPDATE OF id, status, current_phase, gate_state_json ON main.workflow_runs
        BEGIN DELETE FROM shipping_gates WHERE run_id IN (OLD.id, NEW.id); END;
      CREATE TEMP TRIGGER IF NOT EXISTS shipping_gate_inserted AFTER INSERT ON main.workflow_runs
        BEGIN DELETE FROM shipping_gates WHERE run_id = NEW.id; END;
      CREATE TEMP TRIGGER IF NOT EXISTS shipping_gate_deleted AFTER DELETE ON main.workflow_runs
        BEGIN DELETE FROM shipping_gates WHERE run_id = OLD.id; END;`);
  }

  // A pending row is a reservation for this exact lifecycle triple. An edit
  // deletes the reservation, so an old worker reply cannot populate a new one.
  reserveShippingGates(ids: string[]) {
    if (!ids.length) return [];
    const reserve = this.db.prepare("INSERT OR IGNORE INTO temp.shipping_gates (run_id, request) VALUES (?, ?)");
    const pending = this.db.prepare("SELECT request FROM temp.shipping_gates WHERE run_id = ?");
    const request = randomUUID();
    return ids.map(id => {
      reserve.run(id, request);
      return { id, request: String(pending.get(id)!.request) };
    });
  }

  // Worker-side validation returns only the fields used by Shipping.
  readShippingGates(batch: ReturnType<WorkflowStore["reserveShippingGates"]>) {
    const load = this.db.prepare(`SELECT ${runMetadataColumns} FROM workflow_runs r WHERE r.id = ?`);
    return batch.map(item => {
      const row = load.get(item.id);
      const gate = row && inspectorGateState(parseRunMetadata(row));
      return { ...item, gate: gate ? { prKey: gate.prKey, enteredAt: gate.enteredAt, waitReason: gate.waitReason } : null };
    });
  }

  cacheShippingGates(results: ReturnType<WorkflowStore["readShippingGates"]>) {
    const remember = this.db.prepare(`UPDATE temp.shipping_gates
      SET request=NULL, pr_key=?, entered_at=?, wait_reason=? WHERE run_id=? AND request=?`);
    for (const { id, request, gate } of results) {
      remember.run(gate?.prKey ?? null, gate?.enteredAt ?? null, gate?.waitReason ?? null, id, request);
    }
  }

  shippingScan() {
    this.ensureShippingCache();
    // The sole writer's change count covers durable ownership, episode,
    // adoption and submission edits, even those that reuse a timestamp.
    return this.db.prepare(`SELECT total_changes() AS revision,
      coalesce(max(rowid), 0) AS through FROM workflow_bindings`).get() as { revision: number; through: number };
  }

  /** Only the newest open run per active binding can hold Shipping. Page
   * bindings, including those with no owner, so even a sparse or changing
   * set has a finite scan. No SQLite cursor is held across the next yield. */
  shippingOwnerPage(scope: { after: number | null; through: number } | { bindingId: string }) {
    const scoped = "bindingId" in scope;
    const limit = 128;
    const rows = this.db.prepare(`SELECT b.rowid AS position, ${gateOwnerColumns}
      FROM workflow_bindings b ${scoped ? "" : "INDEXED BY idx_workflow_active_binding_page"}
      LEFT JOIN workflow_runs r ON r.rowid = (
        SELECT rowid FROM workflow_runs WHERE binding_id = b.id
          AND ${openRunStatusPredicate}
        ORDER BY ${activeBindingRunOrder} LIMIT 1
      ) WHERE b.state = 'active' AND ${scoped ? "b.id = ?" : `b.rowid <= ? ${scope.after === null ? "" : "AND b.rowid > ?"}`}
      ORDER BY b.rowid LIMIT ?`).all(...(scoped ? [scope.bindingId]
        : [scope.through, ...(scope.after === null ? [] : [scope.after])]), limit);
    const cached = this.db.prepare(`SELECT pr_key AS prKey, entered_at AS enteredAt, wait_reason AS waitReason
      FROM temp.shipping_gates WHERE run_id = ? AND request IS NULL`);
    const policies = new Map<string, boolean>();
    const owners = [];
    const missing: string[] = [];
    for (const value of rows) {
      if (value.id === null) continue;
      const row = parseShape("workflow_runs", GateOwnerRowSchema, value);
      const id = row.workflow_version_id;
      if (!policies.has(id)) {
        policies.set(id, this.resolvePinnedVersion(id, "completion_policy_json",
          version => parseJson("workflow_versions", id, "completion_policy_json",
            String(version.completion_policy_json), WorkflowCompletionPolicySchema).kind === "inspector",
          version => version.completionPolicy.kind === "inspector") ?? false);
      }
      if (!policies.get(id)) continue;
      let gate = cached.get(row.id) as ShippingGate | { enteredAt: null } | undefined;
      if (!gate) {
        if (!scoped) {
          missing.push(row.id);
          continue;
        }
        // Retention checks one binding immediately before cancellation.
        const results = this.readShippingGates(this.reserveShippingGates([row.id]));
        this.cacheShippingGates(results);
        gate = results[0]!.gate ?? { enteredAt: null };
      }
      const run = { id: row.id, status: row.status, currentPhase: row.current_phase, maxRepairRounds: row.max_repair_rounds };
      owners.push({ bindingId: row.binding_id, run, gate: gate.enteredAt === null ? null : gate });
    }
    return { owners, missing, next: rows.length === limit ? Number(rows.at(-1)!.position) : null };
  }

  mergeGateOwners(bindingId: string) {
    this.ensureShippingCache();
    return this.shippingOwnerPage({ bindingId }).owners;
  }

  activeRunForBinding(bindingId: string): WorkflowRun | null {
    const row = this.db.prepare(
      `SELECT * FROM workflow_runs
        WHERE binding_id = ? AND ${openRunStatusPredicate}
        ORDER BY ${activeBindingRunOrder} LIMIT 1`,
    ).get(bindingId);
    return row ? parseWorkflowRunRow(this.withIntentAdoption(row)) : null;
  }

  /** Only the initial handoff or an armed CI turn can extend the CI window. */
  publicationHandoffTree(runId: string, generation: number): string | null {
    const publication = this.acceptedPublication(runId, generation);
    return publication?.handoffDue ? publication.treeOid : null;
  }

  /**
   * The accepted tree together with the continuation submission that captured it. A run that
   * then finished through Inspector-only repair rounds proves its terminal content from this
   * submission forward, so the caller needs the row, not only its tree.
   */
  acceptedPublication(runId: string, generation: number) {
    const row = this.db.prepare(
      `SELECT json_extract(action.output_json, '$.expectation.acceptedContentTreeOid') AS tree,
              child.id AS submission_id, action.id AS action_id, r.publication_ci_generation AS ci_generation,
              ${publicationHandoffDueSql("$generation", "current")} AS handoff_due,
              json_extract(action.output_json, '$.expectation.expectedHeadOid') AS published_head,
              json_extract(action.output_json, '$.expectation.repositoryRoot') AS repo_id,
              json_extract(action.output_json, '$.expectation.pullRequestKey') AS pr_key,
              json_extract(action.output_json, '$.expectation.branch') AS branch,
              json_extract(action.output_json, '$.expectation.observedAt') AS observed_at
         FROM workflow_submissions child
        JOIN workflow_node_attempts action ON action.id = child.continuation_node_attempt_id
        JOIN workflow_runs r ON r.id = child.run_id
        WHERE r.id = ? AND r.status = 'completed' AND r.evidence_pruned_at IS NULL AND ${completedPublicationAction}
        ${newestPublicationFirst}`,
    ).get({ $generation: generation }, runId);
    if (typeof row?.tree !== "string" || typeof row.submission_id !== "string" || typeof row.action_id !== "string") return null;
    const ciOnly = row.ci_generation === generation;
    const lastCi = ciOnly && this.db.prepare(`SELECT json_extract(payload_json, '$.pendingCi.observedAt') AS observed_at
      FROM workflow_events WHERE run_id = ? AND event_kind = 'workflow_completion_claimed'
        AND json_extract(payload_json, '$.expectedWorkCycle.generation') = ?
      ORDER BY id DESC LIMIT 1`).get(runId, generation - 1);
    return { treeOid: row.tree, submissionId: row.submission_id, actionId: row.action_id, ciOnly, handoffDue: row.handoff_due === 1,
      publishedHead: typeof row.published_head === "string" ? row.published_head : null,
      lastCiObservation: lastCi && typeof lastCi.observed_at === "number" ? lastCi.observed_at : null,
      repoId: typeof row.repo_id === "string" ? row.repo_id : null, prKey: typeof row.pr_key === "string" ? row.pr_key : null,
      // What the action's readback saw, so a later readback can be required to be newer.
      branch: typeof row.branch === "string" ? row.branch : null,
      observedAt: typeof row.observed_at === "number" ? row.observed_at : null };
  }

  /**
   * The newest completed run on this binding that created or pinned a pull request.
   *
   * Reads durable PR identity from the Inspector gate or a completed Pull Request session
   * action, independent of evidence retention pruning so historical runs keep their PR proof.
   */
  completedPullRequestRun(
    bindingId: string,
    options?: { excludeRunId?: string; prKey?: string },
  ): { run: WorkflowRun; prKey: string; prUrl: string | null } | null {
    const excludeRunId = options?.excludeRunId ?? null;
    const expectedKey = options?.prKey?.toLowerCase() ?? null;
    const rows = this.db.prepare(
      `SELECT r.*,
              ${runPublishedPrKeySql("r")} AS resolved_pr_key,
              ${runPublishedPrUrlSql("r")} AS resolved_pr_url
         FROM workflow_runs r
        WHERE r.binding_id = ?
          AND r.status = 'completed'
          AND (? IS NULL OR r.id <> ?)
          AND (
            (json_valid(r.gate_state_json) AND NULLIF(json_extract(r.gate_state_json, '$.prKey'), '') IS NOT NULL)
            OR NULLIF(r.inspector_pr_key, '') IS NOT NULL
            OR EXISTS (
              SELECT 1
                FROM workflow_submissions child
                JOIN workflow_node_attempts action ON action.id = child.continuation_node_attempt_id
               WHERE child.run_id = r.id
                 AND ${completedPublicationAction}
                 AND NULLIF(json_extract(action.output_json, '$.expectation.pullRequestKey'), '') IS NOT NULL
            )
          )
          AND (? IS NULL OR lower(${runPublishedPrKeySql("r")}) = ?)
        ORDER BY COALESCE(r.completed_at, r.started_at) DESC, r.started_at DESC, r.id DESC
        LIMIT 16`,
    ).all(bindingId, excludeRunId, excludeRunId, expectedKey, expectedKey) as Array<
      Record<string, unknown> & { resolved_pr_key?: unknown; resolved_pr_url?: unknown }
    >;
    for (const row of rows) {
      const prKey = typeof row.resolved_pr_key === "string" && row.resolved_pr_key ? row.resolved_pr_key : null;
      if (!prKey) continue;
      if (expectedKey && prKey.toLowerCase() !== expectedKey) continue;
      let run: WorkflowRun;
      try {
        run = parseWorkflowRunRow(this.withIntentAdoption(row));
      } catch (error) {
        diagnose(error);
        continue;
      }
      const prUrl = typeof row.resolved_pr_url === "string" && row.resolved_pr_url ? row.resolved_pr_url : null;
      return { run, prKey, prUrl };
    }
    return null;
  }

  /**
   * Whether an automatic Foreman run pinned to a pull request is superseded by a completed
   * run on the same binding for that pull request. Manual runs (`Run again`) are never
   * auto-superseded.
   */
  completedPullRequestSupersededBy(
    run: Pick<WorkflowRun, "id" | "bindingId" | "triggerSource" | "gateState"> & { inspectorPrKey?: string | null },
  ): { run: WorkflowRun; prKey: string; prUrl: string | null } | null {
    if (run.triggerSource !== "foreman") return null;
    const gate = WorkflowInspectorGateStateSchema.safeParse(run.gateState);
    const prKey = (gate.success ? gate.data.prKey : null) ?? run.inspectorPrKey ?? null;
    if (!prKey) return null;
    return this.completedPullRequestRun(run.bindingId, { excludeRunId: run.id, prKey });
  }

  /** The immediately preceding automatic cycle spent a publication handoff after End.
   * Its action was still the most recent observed prompt when the duplicate started. */
  precedingPublicationClaim(run: WorkflowRun, sessionId: string, noteKey: string) {
    const row = this.db.prepare(`SELECT prior.id, wait.ts AS claimed_at,
        prompt.episode_id, prompt.prompted_at
      FROM workflow_runs prior
      JOIN workflow_events wait ON wait.run_id = prior.id AND wait.event_kind = 'workflow_completion_claimed'
      JOIN workflow_runs successor ON successor.id = ?
      JOIN workflow_events root ON root.run_id = successor.id AND root.event_kind = 'workflow_completion_claimed'
      JOIN session_work_episode_prompts prompt ON prompt.session_id = ?
      WHERE prior.id = (SELECT id FROM workflow_runs WHERE binding_id = ? AND id <> ?
        ORDER BY started_at DESC, id DESC LIMIT 1)
        AND prior.status = 'completed' AND prior.completed_at <= wait.ts AND ${consecutivePublicationClaims}
        AND ${duplicateClaimMatchesRun("prior", "?")}
        AND prompt.prompted_at = (SELECT max(p.prompted_at) FROM session_work_episode_prompts p
          WHERE p.session_id = prompt.session_id AND p.prompted_at <= root.ts)
        AND prompt.prompted_at <= prior.completed_at
      LIMIT 2`).all(run.id, sessionId, run.bindingId, run.id, noteKey);
    if (row.length !== 1) return null;
    const r = row[0]!;
    return { run: this.mustRun(String(r.id)), claimedAt: Number(r.claimed_at),
      episodeId: String(r.episode_id), promptedAt: Number(r.prompted_at) };
  }

  recoverDuplicatePublication(run: WorkflowRun, gate: WorkflowInspectorGateState, accepted: WorkflowInspectorGateState,
    proof: WorkflowJson, stillCurrent: () => boolean) {
    return transaction(this.db, () => {
      const current = this.getRun(run.id);
      if (current?.status !== "blocked" || current.currentPhase !== "inspector_pr_closed" || current.updatedAt !== run.updatedAt ||
          current.evidencePrunedAt || current.disabledNodeIds?.length || current.personaDirectives?.length ||
          this.latestRunForBinding(run.bindingId)?.id !== run.id || !stillCurrent()) return false;
      const now = Date.now();
      if (!this.updateInspectorGate({ runId: run.id, expectedState: gate, state: accepted, status: "completed",
        phase: "complete", now })) return false;
      this.db.prepare("UPDATE workflow_runs SET publication_handoff_generation = NULL WHERE id = ?").run(run.id);
      this.appendEvent(run.id, "duplicate_publication_recovered", proof, now);
      return true;
    });
  }

  bindingHasRun(bindingId: string): boolean {
    return this.db.prepare("SELECT has_run FROM workflow_bindings WHERE id = ?").get(bindingId)?.has_run === 1;
  }

  goalAmendmentBlockedByWorkflow(noteKey: string, capturedBindingIds: readonly string[] = []): boolean {
    return !!this.db.prepare(`
      SELECT 1 FROM workflow_bindings WHERE note_key = ? AND has_run = 1
        AND (state = 'active' OR id IN (SELECT value FROM json_each(?))) LIMIT 1
    `).get(noteKey, JSON.stringify(capturedBindingIds));
  }

  latestRunForBinding(bindingId: string): WorkflowRun | null {
    const row = this.db.prepare(
      `SELECT * FROM workflow_runs WHERE binding_id = ? ORDER BY started_at DESC, id DESC LIMIT 1`,
    ).get(bindingId);
    return row ? parseWorkflowRunRow(this.withIntentAdoption(row)) : null;
  }

  /**
   * Runs whose stored gate names this pull request key, newest first.
   *
   * A text prefilter only: the caller decodes each gate through the lifecycle decoder and keeps
   * the runs whose gate actually pinned the key. Terminal runs are included on purpose - a
   * completed run still says which pull request it reviewed.
   */
  listRunsNamingGatePr(prKey: string): WorkflowRun[] {
    const rows = this.db.prepare(
      `SELECT * FROM workflow_runs
        WHERE (status = 'cancelled' AND inspector_pr_key = ?) OR instr(gate_state_json, ?) > 0
        ORDER BY started_at DESC, id DESC`,
    ).all(prKey, JSON.stringify(prKey)) as unknown[];
    return rows.flatMap((row) => {
      try { return [parseWorkflowRunRow(this.withIntentAdoption(row))]; } catch (error) { diagnose(error); return []; }
    });
  }

  /**
   * Runs whose own Pull Request action recorded this pull request as the one it opened, newest
   * first. The expectation is written to the action attempt's output while it waits to capture
   * its continuation and kept after it completes, so it names the pull request before any gate
   * can pin it.
   */
  listRunsWithPullRequestAction(prKey: string): WorkflowRun[] {
    const rows = this.db.prepare(
      `SELECT DISTINCT r.* FROM workflow_runs r
         JOIN workflow_submissions s ON s.run_id = r.id
         JOIN workflow_node_attempts a ON a.submission_id = s.id
        WHERE ${actionPullRequestKey} = ?
        ORDER BY r.started_at DESC, r.id DESC`,
    ).all(prKey) as unknown[];
    return rows.flatMap((row) => {
      try { return [parseWorkflowRunRow(this.withIntentAdoption(row))]; } catch (error) { diagnose(error); return []; }
    });
  }

  /** Read only the lifecycle fields the timer needs, including stale streaks awaiting cleanup. */
  *resumptionCandidatePages() {
    const pageSize = 4;
    const maxBytes = WORKFLOW_EXECUTION_LIMITS.contextJsonBytes;
    const select = `SELECT id, binding_id AS bindingId, status, current_phase AS currentPhase, updated_at AS updatedAt,
           CASE WHEN ${PREPARATION_GATE_SQL}
                THEN CASE WHEN octet_length(gate_state_json) > ${maxBytes} THEN -1 ELSE gate_state_json END
           END AS gate
      FROM workflow_runs INDEXED BY ${RESUMPTION_INDEX.name} WHERE (${RESUMPTION_INDEX.predicate})`;
    const order = `ORDER BY updated_at DESC, id DESC LIMIT ${pageSize}`;
    const first = this.db.prepare(`${select} ${order}`);
    const next = this.db.prepare(`${select} AND (updated_at, id) < (?, ?) ${order}`);
    let cursor: RunCursor | undefined;
    for (;;) {
      const rows = (cursor ? next.all(cursor.updatedAt, cursor.id) : first.all()) as unknown as Array<
        Pick<WorkflowRun, "id" | "bindingId" | "status" | "currentPhase" | "updatedAt"> & { gate: string | null | -1 }
      >;
      if (!rows.length) return;
      const candidates = rows.flatMap(({ gate, ...run }) => {
        try {
          if (gate === -1) throw new WorkflowRowError("workflow_runs", run.id, `gate_state_json exceeds ${maxBytes} UTF-8 bytes`);
          const gateState = parseNullableJson("workflow_runs", run.id, "gate_state_json", gate, WorkflowJsonSchema, maxBytes);
          return [{ ...run, gateState }];
        } catch (error) { diagnose(error); return []; }
      });
      const full = rows.length === pageSize;
      yield { candidates, full };
      if (!full) return;
      // Advance on the last database row even when the entire page was rejected.
      const { updatedAt, id } = rows[rows.length - 1]!;
      cursor = { updatedAt, id };
    }
  }

  listOpenRunMetadata(statuses: readonly WorkflowRun["status"][] = openRunStatuses, phase?: WorkflowRunPhase): WorkflowRunMetadata[] {
    const where = `status IN (${statuses.map(() => "?").join(", ")})` + (phase ? " AND current_phase = ?" : "");
    const rows = this.db.prepare(`SELECT ${runMetadataColumns} FROM workflow_runs r
      WHERE ${where} ORDER BY updated_at DESC`).all(...statuses, ...(phase ? [phase] : []));
    return rows.flatMap(row => {
      try { return [parseRunMetadata(row)]; } catch (error) { diagnose(error); return []; }
    });
  }

  openRunActivity() {
    return this.db.prepare(`SELECT id, updated_at AS updatedAt, max_repair_rounds AS maxRepairRounds
      FROM workflow_runs WHERE status IN (${openRunStatuses.map(() => "?").join(", ")}) ORDER BY updated_at DESC`)
      .all(...openRunStatuses) as Array<Pick<WorkflowRun, "id" | "updatedAt" | "maxRepairRounds">>;
  }

  /** Read gate metadata only. An unpinned gate still needs its binding to match a PR. */
  inspectorGateCandidates(prKey?: string): Array<{ id: string; bindingId: string; state: WorkflowInspectorGateState }> {
    const statuses = WORKFLOW_RUN_STATUSES.filter(workflowRunIsOpen);
    const rows = this.db.prepare(`
      SELECT id, binding_id, status, current_phase, gate_state_json FROM workflow_runs
      WHERE status IN (${statuses.map(() => "?").join(", ")})
        AND ${INSPECTOR_GATE_CANDIDATE_SQL}
      ORDER BY updated_at DESC`).all({ $prKey: prKey ?? null }, ...statuses);
    return rows.flatMap(row => {
      try {
        const id = String(row.id);
        const gateState = parseJson("workflow_runs", id, "gate_state_json", String(row.gate_state_json),
          WorkflowJsonSchema, WORKFLOW_EXECUTION_LIMITS.contextJsonBytes);
        const state = workflowInspectorGate({ status: WorkflowRunStatusSchema.parse(row.status),
          phase: String(row.current_phase), gateState });
        return state && (prKey === undefined || !state.prKey || state.prKey === prKey)
          ? [{ id, bindingId: String(row.binding_id), state }] : [];
      } catch (error) { diagnose(error); return []; }
    });
  }


  private latestExpiredReviewOwner(prKey: string): LocalReviewOwner | undefined {
    return this.db.prepare(`SELECT run_id AS id, started_at AS startedAt
      FROM workflow_expired_review_owners WHERE pr_key = ?`).get(prKey) as LocalReviewOwner | undefined;
  }

  /** Only direct owners newer than the last expired review may vouch for a PR. */
  localReviewOwners(prKey: string): WorkflowRun[] {
    const owners = new Map<string, WorkflowRun>();
    for (const run of this.listRunsNamingGatePr(prKey)) {
      if (pinnedReviewPr(run) === prKey) owners.set(run.id, run);
    }
    for (const run of this.listRunsWithPullRequestAction(prKey)) owners.set(run.id, run);
    const expired = this.latestExpiredReviewOwner(prKey);
    return [...owners.values()].filter(run => !expired || newestReviewOwnerFirst(run, expired) < 0)
      .sort(newestReviewOwnerFirst);
  }

  /** Advance the PR's review boundary in the same transaction that removes its owner. */
  private recordExpiredReviewOwner(run: WorkflowRun, keys: ReadonlySet<string>): void {
    for (const key of keys) {
      const expired = this.latestExpiredReviewOwner(key);
      if (!expired || newestReviewOwnerFirst(run, expired) < 0) {
        this.db.prepare(`INSERT INTO workflow_expired_review_owners (pr_key, run_id, started_at) VALUES (?, ?, ?)
          ON CONFLICT(pr_key) DO UPDATE SET run_id=excluded.run_id, started_at=excluded.started_at`)
          .run(key, run.id, run.startedAt);
      }
    }
  }

  listRuns(): WorkflowRun[] {
    const rows = this.db.prepare("SELECT * FROM workflow_runs ORDER BY updated_at DESC").all();
    return rows.flatMap(row => {
      try { return [parseWorkflowRunRow(this.withIntentAdoption(row))]; } catch (error) { diagnose(error); return []; }
    });
  }

  listRunSummaries(): WorkflowRunSummary[] {
    const rows = this.db.prepare(
      `${WORKFLOW_RUN_SUMMARY_SELECT}
       ORDER BY r.updated_at DESC, r.id DESC`,
    ).all() as unknown as Array<Record<string, unknown>>;
    return this.runSummariesFromRows(rows);
  }

  listRunSummaryPage(input: {
    limit: number;
    cursor: RunCursor | null;
    status?: WorkflowRun["status"];
    workflowId?: string;
    session?: string;
    owner?: { sessionId: string; noteKey: string };
  }): WorkflowRunPage {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (input.owner) {
      where.push(`b.session_id = ? AND b.note_key = ?`);
      params.push(input.owner.sessionId, input.owner.noteKey);
    }
    if (input.cursor) {
      where.push(`(r.updated_at < ? OR (r.updated_at = ? AND r.id < ?))`);
      params.push(input.cursor.updatedAt, input.cursor.updatedAt, input.cursor.id);
    }
    if (input.status) {
      where.push(`r.status = ?`);
      params.push(input.status);
    }
    if (input.workflowId) {
      // A built-in owns no version rows, so `d.id` is NULL on every run it ever produced and
      // filtering the join column would report the shipped workflow as having no history.
      // Its runs are named by the synthetic version ids they pinned instead.
      const shipped = this.builtinWorkflowById(input.workflowId);
      if (shipped) {
        const ids = shipped.versions.map((version) => version.id);
        where.push(ids.length > 0
          ? `r.workflow_version_id IN (${ids.map(() => "?").join(", ")})`
          : "0");
        params.push(...ids);
      } else {
        where.push(
          `r.workflow_version_id IN (
             SELECT id FROM workflow_versions WHERE workflow_id = ?
           )`,
        );
        params.push(input.workflowId);
      }
    }
    if (input.session) {
      where.push(`(b.session_id = ? OR b.note_key = ?)`);
      params.push(input.session, input.session);
    }
    params.push(input.limit + 1);
    const rows = this.db.prepare(
      `${WORKFLOW_RUN_SUMMARY_SELECT}
       ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY r.updated_at DESC, r.id DESC
       LIMIT ?`,
    ).all(...params) as unknown as Array<Record<string, unknown>>;
    const pageRows = rows.slice(0, input.limit);
    const items = this.runSummariesFromRows(pageRows);
    const hasMore = rows.length > input.limit;
    const last = pageRows.at(-1);
    const lastUpdatedAt = Number(last?.updated_at);
    const lastId = typeof last?.id === "string" ? last.id : null;
    return {
      items,
      // Advance by the durable row, even if its nested JSON was malformed and the
      // summary mapper skipped it. One bad row may shorten this page, but it cannot
      // pin the cursor or hide every valid row after it.
      nextCursor: hasMore && Number.isSafeInteger(lastUpdatedAt) && lastId
        ? encodeWorkflowRunCursor({ updatedAt: lastUpdatedAt, id: lastId })
        : null,
    };
  }

  runSummary(id: string, externalDecisionRefresh = false): WorkflowRunSummary | null {
    const row = this.db.prepare(
      `${WORKFLOW_RUN_SUMMARY_SELECT}
       WHERE r.id = ?`,
    ).get(id) as Record<string, unknown> | undefined;
    return row ? this.runSummariesFromRows([row], externalDecisionRefresh)[0] ?? null : null;
  }

  private runSummariesFromRows(rows: Array<Record<string, unknown>>, externalDecisionRefresh = false): WorkflowRunSummary[] {
    const submissionIds = rows.flatMap((row) =>
      typeof row.latest_submission_id === "string" ? [row.latest_submission_id] : []);
    const { attemptsBySubmission, corruptSubmissionIds } =
      this.summaryAttemptsForSubmissions(submissionIds);
    const backoffs = new Map<string, WorkflowRunSummary[]>();
    const summaries = rows.flatMap((row) => {
      const submissionId = typeof row.latest_submission_id === "string"
        ? row.latest_submission_id
        : null;
      if (submissionId && corruptSubmissionIds.has(submissionId)) return [];
      const result = this.runSummaryFromRow(
        row,
        submissionId ? attemptsBySubmission.get(submissionId) ?? [] : [],
        externalDecisionRefresh,
      );
      if (!result) return [];
      const { summary, backoffKey } = result;
      if (backoffKey) {
        const waiting = backoffs.get(backoffKey) ?? [];
        waiting.push(summary);
        backoffs.set(backoffKey, waiting);
      }
      return [summary];
    });
    // Use the decoded gates so nested gate records and bare gates share one lookup.
    if (backoffs.size) {
      const deadlines = this.db.prepare(`SELECT key, next_attempt_at FROM inspector_prs
        WHERE key IN (SELECT value FROM json_each(?)) AND next_attempt_at IS NOT NULL`)
        .all(JSON.stringify([...backoffs.keys()]));
      for (const { key, next_attempt_at: deadline } of deadlines) {
        if (typeof deadline !== "number") continue;
        for (const run of backoffs.get(String(key)) ?? []) {
          if (deadline > (run.wakeAt ?? 0)) run.wakeAt = deadline;
        }
      }
    }
    return summaries;
  }

  private summaryAttemptsForSubmissions(submissionIds: string[]): {
    attemptsBySubmission: Map<string, WorkflowNodeAttempt[]>;
    corruptSubmissionIds: Set<string>;
  } {
    const attemptsBySubmission = new Map<string, WorkflowNodeAttempt[]>();
    const corruptSubmissionIds = new Set<string>();
    // Stay below SQLite builds with a conservative host-parameter limit while keeping a
    // normal 50-row page to one statement.
    for (let offset = 0; offset < submissionIds.length; offset += 400) {
      const chunk = submissionIds.slice(offset, offset + 400);
      const rows = this.db.prepare(
        `SELECT * FROM workflow_node_attempts
          WHERE submission_id IN (${chunk.map(() => "?").join(", ")})
          ORDER BY submission_id ASC, created_at ASC, node_id ASC, attempt ASC`,
      ).all(...chunk) as unknown as Array<Record<string, unknown>>;
      for (const row of rows) {
        try {
          const attempt = parseWorkflowNodeAttemptRow(row);
          const attempts = attemptsBySubmission.get(attempt.submissionId) ?? [];
          attempts.push(attempt);
          attemptsBySubmission.set(attempt.submissionId, attempts);
        } catch (error) {
          diagnose(error);
          if (typeof row.submission_id === "string") corruptSubmissionIds.add(row.submission_id);
        }
      }
    }
    return { attemptsBySubmission, corruptSubmissionIds };
  }

  private blockedOnProviderAuthentication(run: WorkflowRunMetadata, latestAttempts: Map<string, WorkflowNodeAttempt>): boolean {
    if (run.status !== "blocked" || (run.currentPhase !== "command_action_required" && run.currentPhase !== "infrastructure_error"))
      return false;
    const detail = run.gateState;
    if (!detail || typeof detail !== "object" || Array.isArray(detail) || typeof detail.nodeId !== "string") return false;
    const attempt = latestAttempts.get(detail.nodeId);
    if (attempt?.state !== "error") return false;
    const call = this.db.prepare(`SELECT error_code FROM workflow_llm_calls
      WHERE submission_id=? AND node_attempt_id=? ORDER BY started_at DESC, attempt DESC, rowid DESC LIMIT 1`)
      .get(attempt.submissionId, attempt.id);
    return call?.error_code === "provider_authentication_required";
  }

  /**
   * What the run has at work, from its latest attempt on every node. An attempt is `running` only
   * once it holds its slot, so a queued one, or one between retries, waits. A session action is the
   * session's own turn and never counts. Nothing is due any more once a run has stopped advancing,
   * and nothing runs once it has ended.
   */
  private runActivity(run: WorkflowRunMetadata, attempts: readonly WorkflowNodeAttempt[]): Pick<WorkflowRunSummary, "activity"> {
    if (!workflowRunIsOpen(run.status)) return {};
    const work = attempts.filter((attempt) => !attempt.sessionAction);
    const running = work.filter((attempt) => attempt.state === "running");
    const checks = running.filter((attempt) => !attempt.persona);
    // Only the graph says which Command is Local Inspector, and it is read only while one runs.
    const nodes = checks.length > 0 ? this.getWorkflowVersionById(run.workflowVersionId)?.graph.nodes ?? [] : [];
    const inspectors = checks.filter((attempt) =>
      nodes.some((node) => node.id === attempt.nodeId && node.kind === "check" && node.slot === "inspector")).length;
    return activityField({
      reviewers: running.length - checks.length + inspectors,
      commands: checks.length - inspectors,
      waiting: run.status === "running"
        ? work.filter((attempt) => attempt.state === "queued" || attempt.state === "retry_wait").length : 0,
      preparing: run.status === "capturing",
    });
  }

  private runSummaryFromRow(
    row: Record<string, unknown>,
    submissionAttempts: WorkflowNodeAttempt[],
    externalDecisionRefresh: boolean,
  ): { summary: WorkflowRunSummary; backoffKey: string | null } | null {
    try {
      const run = parseRunMetadata(row);
      const claim = externalSourceFromRow(row);
      const latestAttempts = new Map<string, WorkflowNodeAttempt>();
      for (const attempt of submissionAttempts) {
        latestAttempts.set(attempt.nodeId, attempt);
      }
      const attempts = [...latestAttempts.values()];
      const recoveryBinding = {
        state: z.enum(WORKFLOW_BINDING_STATES).parse(row.binding_state),
        sessionId: typeof row.session_id === "string" ? row.session_id : null,
      };
      const activePersonaAttempts = attempts.filter((attempt) =>
        attempt.persona && ["queued", "running", "retry_wait"].includes(attempt.state));
      const activeSessionActionAttempts = attempts.filter((attempt) =>
        attempt.sessionAction && attempt.state === "waiting");
      const gateState = inspectorGateState(run);
      const infrastructure = workflowInfrastructureFailure(runLifecycleRecord(run));
      const interruption = run.currentPhase === "capture_interrupted" && workflowCaptureFailure(runLifecycleRecord(run));
      const infrastructureCause = infrastructure?.transport === "timeout" ? "timed out"
        : infrastructure?.transport === "connection" ? "lost its connection"
        : infrastructure ? `could not finish. ${scrubRunnerError(infrastructure.error).replace(/\s+/g, " ").trim().slice(0, 240)}` : null;
      const mapping = workflowPreparationRecovery(runLifecycleRecord(run));
      const backoffKey = run.currentPhase === "inspector_review_backoff" ? gateState?.prKey ?? null : null;
      const wakeAt = Math.max(
        mapping?.kind === "mapping" && mapping.state === "pending" ? mapping.retryAt ?? 0 : 0,
        ...attempts.map(attempt => attempt.state === "retry_wait" ? attempt.retryAt ?? 0 : 0),
      );
      const gatePrNumber = gateState?.prKey
        ? Number(gateState.prKey.match(/#(\d+)$/)?.[1] ?? NaN)
        : NaN;
      // The joins above reach rows, and a built-in has none - so a run of the shipped
      // workflow arrives here looking exactly like one whose version was deleted. Resolve it
      // from the catalog before reading that absence as "Missing workflow version".
      const shipped = typeof row.workflow_id === "string"
        ? null
        : this.builtinWorkflowVersion(run.workflowVersionId);
      const shippedName = shipped
        ? this.builtinWorkflowById(shipped.workflowId)?.definition.name ?? null
        : null;
      let recoveryPolicy: WorkflowVersion["completionPolicy"] | null = shipped?.completionPolicy ?? null;
      if (typeof row.recovery_completion_policy === "string") {
        try {
          recoveryPolicy = parseJson("workflow_versions", run.workflowVersionId,
            "completion_policy_json", row.recovery_completion_policy, WorkflowCompletionPolicySchema);
        } catch (error) {
          // Keep the run inspectable even when its pinned policy cannot authorize recovery.
          recoveryPolicy = null;
          diagnose(error);
        }
      }
      const summary: WorkflowRunSummary = {
        id: run.id,
        bindingId: run.bindingId,
        workflowId: typeof row.workflow_id === "string"
          ? row.workflow_id
          : shipped?.workflowId ?? `missing:${run.workflowVersionId}`,
        workflowName: typeof row.workflow_name === "string"
          ? row.workflow_name
          : shippedName ?? "Missing workflow version",
        workflowVersion: Number(row.workflow_version ?? shipped?.version ?? 0),
        sessionId: typeof row.session_id === "string" ? row.session_id : null,
        noteKey: String(row.note_key),
        // Spread rather than set, for the same reason `externalSource` below is: the binding
        // coalesces an unnamed session to `''` on write, and an empty string on every
        // summary of every run on every change is bytes bought for nothing. The value is the
        // binding's own captured title, which OUTLIVES the session - a run whose session was
        // removed has no other human name left.
        ...(typeof row.session_name === "string" && row.session_name
          ? { sessionName: row.session_name }
          : {}),
        // Spread for the same reason, and absent means the same thing here as it does on the
        // wire type: the session's own repository, which is what every run of a single-repo
        // session reviews.
        ...(typeof row.run_repo_root === "string" && row.run_repo_root
          ? { repoRoot: row.run_repo_root }
          : {}),
        // Spread too: absent is a run no intent was applied to, which is nearly every run.
        ...(row.intent_adoption_sequence != null
          ? { intentAdoptionSequence: Number(row.intent_adoption_sequence) }
          : {}),
        ...(typeof row.published_pr_key === "string" && row.published_pr_key
          ? { publishedPrKey: row.published_pr_key }
          : {}),
        status: run.status,
        phase: run.currentPhase,
        bindingState: recoveryBinding.state,
        ...(interruption && interruption.code === "capture_restart_refused" && { captureRestartRefusal: interruption.error }),
        wakeAt: wakeAt || null,
        ...(infrastructure && { infrastructureFailure: {
          cause: `${latestAttempts.get(infrastructure.nodeId)?.persona?.name ?? infrastructure.nodeId} ${infrastructureCause}`,
          retryAt: infrastructure.retryAt ?? null,
        } }),
        recovery: projectWorkflowRecovery({
          captureRetryAvailable: repositoryCaptureRetryAvailable(run),
          status: run.status,
          phase: run.currentPhase,
          bindingId: run.bindingId,
          bindingState: recoveryBinding.state,
          sessionId: recoveryBinding.sessionId,
          external: (WORKFLOW_EXTERNAL_SOURCE_KINDS as readonly string[]).includes(run.triggerSource)
            && externalOwnsReview(readDeliveryMode(row.binding_delivery_mode), run.currentPhase, row.latest_trigger_source === run.triggerSource),
          externalDecisionRefresh,
          round: Number(row.current_round),
          maxRepairRounds: run.maxRepairRounds,
          latest: typeof row.latest_submission_id === "string" ? {
            id: row.latest_submission_id,
            mode: WorkflowSubmissionModeSchema.parse(row.latest_submission_mode),
            status: WorkflowSubmissionStatusSchema.parse(row.latest_submission_status),
            triggerSource: WorkflowTriggerSourceSchema.parse(row.latest_trigger_source),
            triggerKey: String(row.latest_trigger_key),
            continuationNodeAttemptId: typeof row.latest_continuation_node_attempt_id === "string" ? row.latest_continuation_node_attempt_id : null,
          } : null,
          inspectorNeedsSnapshot: attempts.some(a => a.state === "error" && a.output !== null &&
            typeof a.output === "object" && !Array.isArray(a.output) && a.output.inspectorCondition === "snapshot"),
          credentialRepairRequired: this.blockedOnProviderAuthentication(run, latestAttempts),
          attempts,
          gate: gateState,
          completionPolicy: recoveryPolicy,
          bindingHasOtherRun: Boolean(row.binding_has_other_run),
          recoverableInspectorFeedback: this.recoverableInspectorFeedback(run) !== null,
          recoverableSessionAction: this.recoverableLostSessionAction(run) !== null,
          refusedSessionAction: this.refusedSessionAction(run)?.delivery,
          recheckablePullRequest: this.sessionActionPullRequestRecheck(run, {
            submissionId: typeof row.latest_submission_id === "string" ? row.latest_submission_id : null,
            attempts, binding: recoveryBinding,
          })?.kind === "available",
        }),
        // `MAX(s.round)` and never a count of submissions: a repair round may now hold
        // several evidence segments, so counting rows would inflate the number the repair
        // budget is compared against.
        round: Number(row.current_round),
        segment: Number(row.latest_segment ?? 0),
        // Derived once, HERE, from the attempt the runtime is actually watching. A surface
        // that re-derived it from session activity would be guessing at the one distinction
        // this phase exists to make - a stale idle is not a finished turn.
        actionWait: attempts
          .flatMap((attempt) =>
            attempt.state === "waiting" ? [this.sessionActionState(attempt)?.wait] : [])
          .find((wait) => wait !== undefined) ?? null,
        maxRepairRounds: run.maxRepairRounds,
        ...this.runActivity(run, attempts),
        activePersonaNames: activePersonaAttempts.map((attempt) => attempt.persona!.name),
        // Exact source ids beside the legacy names. Names stay for the existing human-facing
        // summaries; ids are what make a same-named built-in and operator Persona unambiguous.
        activePersonaIds: [...new Set(activePersonaAttempts.map((attempt) =>
          attempt.persona!.sourcePersonaId))],
        // `actionWait` says WHY an action is holding the run. The immutable attempt snapshot
        // says WHICH one, so the Library can name the exact asset rather than every action the
        // workflow happens to contain.
        activeSessionActionIds: [...new Set(activeSessionActionAttempts.map((attempt) =>
          attempt.sessionAction!.sourceSessionActionId))],
        failedPersonaCount: attempts.filter((attempt) => {
          const verdict = attempt.verdict;
          return Boolean(
            verdict
            && !Array.isArray(verdict)
            && typeof verdict === "object"
            && verdict.verdict === "fail",
          );
        }).length,
        bypassedPersonaReview: Number(row.bypassed_persona_review ?? 0) === 1,
        // Spread rather than set, so a summary for a run nobody claimed carries no key at
        // all. Summaries travel over SSE for EVERY run in the fleet on every change, and the
        // overwhelming majority of them are operator- or Foreman-started - a `null` on each
        // of those is bytes per run per event bought for nothing.
        ...(claim ? { externalSource: claim } : {}),
        // SET rather than spread, unlike every optional field above, and the difference is
        // the point. Those are absent when they have nothing to say; these two are absent
        // only when the DAEMON cannot say - which readers treat as "behave as you did before
        // this field existed". Emitting them always is what stops a run this build knows to
        // be manual from being read as one it is about to resume.
        //
        // A built-in ships no `workflow_versions` row, so `v` joins to NULL for every run of
        // the No-Mistakes Review. Falling through to the column reading here would report
        // shipped versions 1-6 - all of them manual - as the absent case, which is the exact
        // silence this change exists to end. The catalog is the version record for those.
        resumptionPolicy: shipped
          ? shipped.resumptionPolicy
          : readResumptionPolicy(
            typeof row.version_resumption_policy === "string"
              ? row.version_resumption_policy
              : null,
          ),
        // The binding join is an inner JOIN and the column is NOT NULL, so this is only ever
        // absent on a row that failed to parse - which returns null from this method anyway.
        deliveryMode: readDeliveryMode(row.binding_delivery_mode),
        gate: compactGate(run, gateState),
        gatePrNumber: Number.isInteger(gatePrNumber) ? gatePrNumber : null,
        gateHeadShort: (gateState?.targetHeadSha ?? gateState?.observedHeadSha)?.slice(0, 8) ?? null,
        reviewPosture: gateState?.reviewPosture ?? null,
        uncertainDeliveryCount: Number(row.uncertain_delivery_count ?? 0),
        refusedDeliveryCount: Number(row.refused_delivery_count ?? 0),
        startedAt: run.startedAt,
        updatedAt: run.updatedAt,
      };
      return { summary, backoffKey };
    } catch (error) {
      diagnose(error);
      return null;
    }
  }

  private textRefusal(noteKey: string): TextRefusal | null {
    const row = this.db.prepare(`SELECT artifact_aggregate_refusal FROM workflow_evidence_owners
      WHERE note_key = ?`).get(noteKey) as { artifact_aggregate_refusal: string | null } | undefined;
    return parseNullableJson("workflow_evidence_owners", noteKey, "artifact_aggregate_refusal",
      row?.artifact_aggregate_refusal ?? null, TextRefusalSchema, WORKFLOW_TEXT_EVIDENCE_LIMITS.maxAggregateBytes);
  }

  /** A refusal survives a daemon restart, but never authorizes a different contract. */
  recordTextRefusal(
    binding: WorkflowBinding,
    episode: string,
    writes: readonly WorkflowStagedEvidenceWrite[],
    withdrawals: readonly string[] = [],
  ): void {
    const items = writes.filter(item => item.evidenceKind === "text")
      .map(({ clientItemId, sourceKind, repositoryScope, bytes }) => ({ clientItemId, sourceKind, repositoryScope, bytes }));
    const images = writes.filter(item => item.evidenceKind !== "text").map(item => item.clientItemId);
    const request = TextRetrySchema.parse({ items, removedIds: [...withdrawals, ...images] });
    transaction(this.db, () => {
      const previous = this.textRefusal(binding.noteKey);
      const requests = previous && sameRefusalContract(previous, binding, episode) ? previous.requests : [];
      // Repeated failed probes must neither displace earlier refusals nor grow the owner without bound.
      if (requests.length >= WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount ||
          requests.some(prior => isDeepStrictEqual(prior, request))) return;
      const encoded = JSON.stringify({ binding: binding.id, version: binding.workflowVersionId, episode,
        requests: [...requests, request] });
      if (utf8.encode(encoded).byteLength > WORKFLOW_TEXT_EVIDENCE_LIMITS.maxAggregateBytes) return;
      this.db.prepare("UPDATE workflow_evidence_owners SET artifact_aggregate_refusal = ? WHERE note_key = ?")
        .run(encoded, binding.noteKey);
    });
  }

  textRegistrationBlocked(binding: WorkflowBinding, episode: string): boolean {
    const refusal = this.textRefusal(binding.noteKey);
    return refusal !== null && sameRefusalContract(refusal, binding, episode);
  }

  /** Re-evaluate each refused batch against the final staged bytes inside the mutation transaction. */
  private reconcileTextRefusal(
    noteKey: string,
    resolved: readonly WorkflowStagedEvidenceWrite[] = [],
    episodeKey: string | null = null,
    liveOriginBinding?: () => WorkflowBinding | null,
  ): void {
    const refusal = this.textRefusal(noteKey);
    if (!refusal) return;
    // A stale write still changes available space, but cannot satisfy another
    // binding's request just because it reused the same item ID.
    const binding = resolved.length && episodeKey ? liveOriginBinding?.() : null;
    const retries = binding && episodeKey && sameRefusalContract(refusal, binding, episodeKey) ? resolved : [];
    const rows = this.db.prepare(`SELECT client_item_id, bytes FROM workflow_evidence_staging
      WHERE note_key = ? AND state = 'staged' AND evidence_kind = 'text'`).all(noteKey);
    const staged = new Map(rows.map(row => [String(row.client_item_id), Number(row.bytes)]));
    const requests = refusal.requests.flatMap(({ items, removedIds }) => {
      // A smaller retry can satisfy one item of a batch. Other items still need room.
      const pending = items.filter(item => !retries.some(write =>
        write.clientItemId === item.clientItemId &&
        write.sourceKind === item.sourceKind && write.repositoryScope === item.repositoryScope));
      if (!pending.length) return [];
      // Retrying replaces same-id rows and applies the original withdrawals atomically.
      const bytes = new Map(staged);
      for (const id of removedIds) bytes.delete(id);
      for (const item of pending) bytes.set(item.clientItemId, item.bytes);
      const projected = [...bytes.values()].reduce((sum, size) => sum + size, 0);
      return projected > WORKFLOW_TEXT_EVIDENCE_LIMITS.maxAggregateBytes ? [{ items: pending, removedIds }] : [];
    });
    if (isDeepStrictEqual(requests, refusal.requests)) return;
    this.db.prepare("UPDATE workflow_evidence_owners SET artifact_aggregate_refusal = ? WHERE note_key = ?")
      .run(requests.length ? JSON.stringify({ ...refusal, requests }) : null, noteKey);
  }

  /** Register one material staged-set change under the durable conversation identity. */
  stageWorkflowEvidence(
    noteKey: string,
    items: readonly WorkflowStagedEvidenceWrite[],
    now = Date.now(),
    episodeKey: string | null = null,
    coverage: readonly WorkflowStagedEvidenceCoverageWrite[] = [],
    withdrawClientCriterionIds: readonly string[] = [],
    witness?: { contract: string; root: string; checkout: string },
    withdrawClientItemIds: readonly string[] = [],
    liveOriginBinding?: () => WorkflowBinding | null,
  ): WorkflowStagedEvidenceList {
    const validatedItems = items.map((item) => ({
      ...item,
      commandExitCode: item.sourceKind === "command"
        ? WorkflowCommandExitCodeSchema.parse(item.commandExitCode)
        : null,
    }));
    const finishRegistration = (): WorkflowStagedEvidenceList => {
      const tray = this.listWorkflowEvidence(noteKey);
      if (witness) {
        const supplied = new Set(items.map(item => item.clientItemId));
        const claims = new Set(coverage.map(claim => claim.clientCriterionId));
        if ([...tray.images, ...tray.artifacts].every(item => supplied.has(item.clientItemId)) &&
            tray.coverage?.every(claim => claims.has(claim.clientCriterionId))) {
          this.db.prepare(`UPDATE workflow_evidence_owners SET continuation_packet = ?, continuation_checkout = ?
            WHERE note_key = ?`).run(packetDigest(witness.contract, witness.root, tray), witness.checkout, noteKey);
        }
      }
      return tray;
    };
    return transaction(this.db, () => {
      // A client ID can be reused by newer work during file inspection.
      // Reject the whole swap before resolving any IDs against the current tray.
      if ((withdrawClientItemIds.length || withdrawClientCriterionIds.length) && liveOriginBinding && !liveOriginBinding()) {
        throw new WorkflowImageEvidenceError("stale_evidence_withdrawal",
          "The workflow binding or intent episode changed. Check the current evidence before retrying the withdrawal.");
      }
      this.db.prepare(
        `INSERT OR IGNORE INTO workflow_evidence_owners (
           note_key, generation, all_generation, updated_at
         ) VALUES (?, 0, 0, ?)`,
      ).run(noteKey, now);
      const existingRows = (this.db.prepare(
        `SELECT * FROM workflow_evidence_staging WHERE note_key = ?`,
      ).all(noteKey) as unknown[]).map(parseWorkflowEvidenceStagingRow);
      const existing = new Map(existingRows.map((row) => [row.client_item_id, row]));
      const originalText = existingRows.filter(row => row.state === "staged" && row.evidence_kind === "text");
      const existingCoverageRows = (this.db.prepare(
        `SELECT * FROM workflow_evidence_coverage_staging WHERE note_key = ?`,
      ).all(noteKey) as unknown[]).map(parseWorkflowEvidenceCoverageStagingRow);
      const existingCoverage = new Map(
        existingCoverageRows.filter(row => row.is_current === 1).map((row) => [row.client_criterion_id, row]),
      );
      const retireIds = new Set(withdrawClientCriterionIds);
      const scopedRetirements = new Map<string, Set<string>>();
      const retireReplacedClaim = (id: string, claim: WorkflowStagedEvidenceCoverageWrite) => {
        const versions = existingCoverageRows.filter(row => row.client_criterion_id === id);
        if (claim.repositoryScope === "all" || (versions.length > 0
            && versions.every(row => row.repository_scope !== "all" && row.source_root === claim.sourceRoot))) {
          retireIds.add(id);
        } else if (versions.length === 0 || versions.some(row => row.repository_scope === "all" || row.source_root === claim.sourceRoot)) {
          const roots = scopedRetirements.get(id) ?? new Set<string>();
          roots.add(claim.sourceRoot);
          scopedRetirements.set(id, roots);
        }
      };
      const priorMappings = !coverage.some((claim) => claim.criterionId) ? [] : this.activeBindingsForNote(noteKey).flatMap((binding) => {
        const run = this.activeRunForBinding(binding.id);
        let source = run ? this.latestSubmission(run.id) : null;
        const visited = new Set<string>();
        // Failed capture packets have no mappings yet. Follow the same ancestry as evidence
        // inheritance so a replacement can retire semantic claims from the completed capture.
        while (source && !visited.has(source.id)) {
          visited.add(source.id);
          const context = WorkflowContextSnapshotSchema.safeParse(source.context);
          if (context.success && context.data.criterionMappings.length > 0) return context.data.criterionMappings;
          if (source.status !== "failed" || source.repositoryFingerprint) break;
          source = this.evidenceInheritanceSource(source)?.source ?? null;
        }
        return [];
      });
      for (const claim of coverage) {
        for (const id of claim.supersedes ?? []) retireIds.add(id);
        if (!claim.criterionId) continue;
        for (const row of existingCoverageRows) {
          if (row.client_criterion_id !== claim.clientCriterionId && row.criterion_id === claim.criterionId) {
            retireReplacedClaim(row.client_criterion_id, claim);
          }
        }
        for (const mapping of priorMappings) {
          if (mapping.criterionId !== claim.criterionId) continue;
          for (const id of mapping.matchedClientCriterionIds) {
            const prior = existingCoverage.get(id);
            // An uncited claim can still prove another criterion. The new binding wins here
            // without retiring that shared proof; explicit supersedes retires the whole id.
            const coversAnotherCriterion = !prior?.criterion_id && priorMappings.some((other) =>
              other.criterionId !== claim.criterionId && other.matchedClientCriterionIds.includes(id));
            if (id !== claim.clientCriterionId
                && (!prior?.criterion_id || prior.criterion_id === claim.criterionId)
                && !coversAnotherCriterion) retireReplacedClaim(id, claim);
          }
        }
      }
      if (coverage.some((claim) => retireIds.has(claim.clientCriterionId) || scopedRetirements.has(claim.clientCriterionId))) {
        throw new WorkflowImageEvidenceError("coverage_invalid", "A claim cannot be registered and withdrawn or superseded in the same call");
      }
      const retired = this.db.prepare(
        "SELECT client_criterion_id, staging_ids_json, source_roots_json FROM workflow_evidence_coverage_retirements WHERE note_key = ?",
      ).all(noteKey) as Array<{ client_criterion_id: string; staging_ids_json: string; source_roots_json: string | null }>;
      const changedRetirements = new Map<string, Set<string> | null>();
      for (const id of new Set([...retireIds, ...scopedRetirements.keys()])) {
        const registration = existingCoverage.get(id);
        // A typo is not a material evidence change. Frozen-only claims still count even
        // when their mutable registration has already left the tray.
        if (!existingCoverageRows.some(row => row.client_criterion_id === id)
            && !this.db.prepare(`SELECT 1 FROM workflow_submission_evidence_coverage c
              JOIN workflow_submissions s ON s.id = c.submission_id
              JOIN workflow_runs r ON r.id = s.run_id JOIN workflow_bindings b ON b.id = r.binding_id
              WHERE b.note_key = ? AND c.client_criterion_id = ? LIMIT 1`).get(noteKey, id)) continue;
        // A replacement shares a generation with its predecessor's retirement. Only the
        // retired version ids tell us whether the current registration was already retired.
        const previous = retired.filter(row => row.client_criterion_id === id
          && (!registration || (JSON.parse(row.staging_ids_json) as string[]).includes(registration.id)));
        if (previous.some(row => row.source_roots_json === null)) continue;
        if (retireIds.has(id)) changedRetirements.set(id, null);
        else {
          const retiredRoots = new Set(previous.flatMap(row => JSON.parse(row.source_roots_json!) as string[]));
          const roots = new Set([...scopedRetirements.get(id)!].filter(root => !retiredRoots.has(root)));
          if (roots.size > 0) changedRetirements.set(id, roots);
        }
      }
      const changedItems: WorkflowStagedEvidenceWrite[] = [];
      const changedCoverage: WorkflowStagedEvidenceCoverageWrite[] = [];
      const affectedRoots = new Set<string>();
      let allAffected = false;
      const withdrawals: WorkflowEvidenceStagingRow[] = [];
      for (const id of new Set(withdrawClientItemIds)) {
        const row = existing.get(id);
        if (!row || row.state !== "staged") continue;
        if (row.evidence_kind !== "text" || items.some(item => item.clientItemId === id)) {
          throw new WorkflowImageEvidenceError("invalid_text_withdrawal", "Withdraw only staged text ids absent from the incoming items.");
        }
        withdrawals.push(row);
        if (row.repository_scope === "all") allAffected = true;
        else affectedRoots.add(row.source_root);
      }
      const globallyRetiredVersions = new Set(retired.filter(row => row.source_roots_json === null)
        .flatMap(row => JSON.parse(row.staging_ids_json) as string[]));
      for (const [id, roots] of changedRetirements) {
        if (roots) {
          for (const root of roots) affectedRoots.add(root);
          continue;
        }
        // Global withdrawal retires every live version, including earlier shared proof
        // retained for siblings and legacy versions that survive only in frozen packets.
        const frozen = this.db.prepare(`SELECT c.staging_id AS id, c.repository_scope,
            b.session_cwd AS source_root
          FROM workflow_submission_evidence_coverage c JOIN workflow_submissions s ON s.id = c.submission_id
          JOIN workflow_runs r ON r.id = s.run_id JOIN workflow_bindings b ON b.id = r.binding_id
          WHERE b.note_key = ? AND c.client_criterion_id = ?`).all(noteKey, id) as Array<{
            id: string; repository_scope: string; source_root: string | null;
          }>;
        for (const version of [...existingCoverageRows.filter(row => row.client_criterion_id === id), ...frozen]) {
          if (globallyRetiredVersions.has(version.id)) continue;
          if (version.repository_scope === "all") allAffected = true;
          else if (version.source_root) affectedRoots.add(version.source_root);
        }
      }
      /*
       * Return byte-identical evidence to the mutable tray instead of doing nothing.
       *
       * Reservation is one way: a submission flips its applicable rows to `reserved` and
       * nothing ever flips them back, so every later submission started from an empty tray.
       * Registering the same item again then hit the `same` short-circuit below and silently
       * did nothing, which is why agents learned to mint a fresh client id every round - the
       * only way to get evidence they had already proven in front of the next Persona. That
       * produced 41.6% duplicate registrations and one screenshot frozen nine times.
       *
       * Re-staging does NOT detach the item from the submission that already reserved it:
       * that submission's reservation and frozen rows are immutable and stay exactly as they
       * are. It only makes the row applicable again, to the NEXT submission.
       *
       * Deliberately not counted as a change. Generations drive the resumption observer and
       * `stagedImageGeneration` feeds the repository fingerprint, and re-registering bytes
       * that already exist is not new evidence about the work. Bumping here would wake a
       * resumption for nothing and, worse, would make an untouched tree read as changed and
       * defeat the unchanged-evidence refusal.
       */
      const restagedItemIds = new Set<string>();
      const restagedCoverageIds = new Set<string>();
      const reserved = this.db.prepare("SELECT 1 FROM workflow_evidence_reservations WHERE staging_id = ? LIMIT 1");
      for (const item of validatedItems) {
        const row = existing.get(item.clientItemId);
        // Bind to the issued row, so even a later reuse of a deleted client id
        // cannot redirect a pending replacement to a different registration.
        const target = item.replacesClientItemId === undefined ? undefined : existing.get(item.replacesClientItemId);
        if (item.replacesClientItemId !== undefined && (!target || target === row
          || target.source_kind !== "agent" || item.sourceKind !== "agent"
          || target.evidence_kind !== (item.evidenceKind ?? "image")
          || target.source_root !== item.sourceRoot || target.repository_scope !== item.repositoryScope
          || !reserved.get(target.id))) {
          throw new WorkflowImageEvidenceError("invalid_evidence_replacement",
            "Use a new item id and set replacesClientItemId to the failed reserved file's id in the same repository scope and proof kind.");
        }
        const same = row
          && (!target || row.replaces_staging_id === target.id)
          && row.source_kind === item.sourceKind
          && row.evidence_kind === (item.evidenceKind ?? "image")
          && row.source_root === item.sourceRoot
          && row.source_locator === item.sourceLocator
          && row.retained_submission_id === (item.retainedSubmissionId ?? null)
          && row.inline_content === (item.inlineContent ?? null)
          && row.command_exit_code === (item.commandExitCode ?? null)
          && row.display_name === item.displayName
          && row.caption === item.caption
          && row.repository_scope === item.repositoryScope
          && row.mime_type === item.mimeType
          && row.bytes === item.bytes
          && row.sha256 === item.sha256;
        if (same) {
          if (row.state === "reserved" || restampsEpisode(row.episode_key, episodeKey)) {
            restagedItemIds.add(row.id);
          }
          continue;
        }
        if (row?.reserved_group_key) {
          throw new WorkflowImageEvidenceError(
            "evidence_reserved",
            `Workflow evidence item ${item.clientItemId} is already reserved`
              + " and its content changed. Register the new content under a new id."
              + " Update the claim's links using the same clientCriterionId, or register a new"
              + " claim with supersedes naming the old clientCriterionId.",
          );
        }
        changedItems.push(item);
        if (row?.repository_scope === "all" || item.repositoryScope === "all") allAffected = true;
        if (row && row.repository_scope !== "all") affectedRoots.add(row.source_root);
        if (item.repositoryScope !== "all") affectedRoots.add(item.sourceRoot);
      }
      for (const claim of coverage) {
        const row = existingCoverage.get(claim.clientCriterionId);
        const same = row
          && row.criterion === claim.criterion
          && row.criterion_id === (claim.criterionId ?? null)
          && row.proof_class === claim.proofClass
          && row.repository_scope === claim.repositoryScope
          && row.source_root === claim.sourceRoot
          && row.links_json === JSON.stringify(claim.links);
        if (same) {
          if (row.state === "reserved" || restampsEpisode(row.episode_key, episodeKey)) {
            restagedCoverageIds.add(row.id);
          }
          continue;
        }
        // Frozen submissions own copies. Updating the mutable registration cannot rewrite them.
        changedCoverage.push(claim);
        // An update may never freeze if its evidence later drifts. Retire its predecessor
        // now so inheritance cannot resurrect that older proof in the receiving repository.
        if (existingCoverageRows.some(prior => prior.client_criterion_id === claim.clientCriterionId)) changedRetirements.set(claim.clientCriterionId,
          claim.repositoryScope === "all" ? null : new Set([claim.sourceRoot]));
        if (claim.repositoryScope === "all") allAffected = true;
        if (claim.repositoryScope !== "all") affectedRoots.add(claim.sourceRoot);
      }
      /*
       * Applied BEFORE the no-change early return below, so a call that only re-stages still
       * takes effect. The in-memory rows are updated with it because the limit arithmetic and
       * the coverage scope checks below read those, not the table.
       *
       * The episode stamp moves with it, and that is the half that makes re-staging mean
       * anything across a review round. `promptedRegisteredEvidence` admits only evidence
       * stamped with the intent episode being verified, so a row returned to the tray under
       * its ORIGINAL stamp is present and invisible - the Foreman filters it straight back
       * out. Re-registering unchanged bytes is the agent saying this proof still stands for
       * the ask being verified now, which is exactly what the stamp records. The identity
       * comparison above therefore asks only whether the evidence is the same evidence; which
       * episode it was first captured in is provenance, and provenance is what gets updated
       * here rather than what decides.
       *
       * Re-staged text competes with newly registered text for the same space. Check the
       * resulting tray even when no generation changes.
       */
      const restage = this.db.prepare(
        `UPDATE workflow_evidence_staging
            SET state = 'staged',
                reserved_group_key = NULL,
                episode_key = COALESCE(?, episode_key),
                updated_at = ?
          WHERE id = ?`,
      );
      for (const row of existingRows) {
        if (!restagedItemIds.has(row.id)) continue;
        restage.run(episodeKey, now, row.id);
        row.state = "staged";
        row.reserved_group_key = null;
        row.episode_key = episodeKey ?? row.episode_key;
      }
      const restageCoverage = this.db.prepare(
        `UPDATE workflow_evidence_coverage_staging
            SET state = 'staged',
                reserved_group_key = NULL,
                episode_key = COALESCE(?, episode_key),
                updated_at = ?
          WHERE id = ?`,
      );
      for (const row of existingCoverageRows) {
        if (!restagedCoverageIds.has(row.id)) continue;
        restageCoverage.run(episodeKey, now, row.id);
        row.state = "staged";
        row.reserved_group_key = null;
        row.episode_key = episodeKey ?? row.episode_key;
      }
      const unchanged = changedItems.length === 0 && changedCoverage.length === 0
        && changedRetirements.size === 0 && withdrawals.length === 0;
      const currentStaged = existingRows.filter(row => row.state === "staged" && !withdrawals.includes(row));
      const nextIds = new Set(changedItems.map((item) => item.clientItemId));
      const nextItems = [
        ...currentStaged.filter((row) => !nextIds.has(row.client_item_id)).map((row) => ({
          kind: row.evidence_kind,
          bytes: row.bytes,
        })),
        ...changedItems.map((item) => ({ kind: item.evidenceKind ?? "image", bytes: item.bytes })),
      ];
      const imageItems = nextItems.filter((item) => item.kind === "image");
      const textItems = nextItems.filter((item) => item.kind === "text");
      if (!unchanged && imageItems.length > WORKFLOW_IMAGE_LIMITS.maxCount) {
        throw new WorkflowImageEvidenceError(
          "image_count",
          `At most ${WORKFLOW_IMAGE_LIMITS.maxCount} workflow evidence images may be staged`,
        );
      }
      if (!unchanged && imageItems.reduce((sum, item) => sum + item.bytes, 0) > WORKFLOW_IMAGE_LIMITS.maxAggregateBytes) {
        throw new WorkflowImageEvidenceError(
          "image_aggregate",
          "Workflow evidence images exceed the aggregate byte limit",
        );
      }
      if (textItems.length > WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount) {
        throw new WorkflowImageEvidenceError(
          "artifact_count",
          `At most ${WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount} workflow text artifacts may be staged`,
        );
      }
      const textBytes = textItems.reduce((sum, item) => sum + item.bytes, 0);
      if (textBytes > WORKFLOW_TEXT_EVIDENCE_LIMITS.maxAggregateBytes) {
        throw textAggregateError(originalText.map(row => ({ clientItemId: row.client_item_id, bytes: row.bytes })), textBytes);
      }
      if (unchanged) return finishRegistration();
      /*
       * Resolved against every item this conversation owns, INCLUDING reserved ones, and not
       * just the ones still in the tray.
       *
       * A reservation means a submission has already consumed the item, not that the item
       * stopped existing or stopped being provable. Resolving links against the tray alone
       * made a claim about evidence an earlier round proved unregisterable - the one round in
       * which the criterion is most likely to be worth claiming - and the only way out was to
       * re-register every linked item in the same call. The scope check below is what
       * constrains a link, and it reads the row either way.
       */
      const nextItemScopes = new Map([
        ...existingRows.filter((row) => !nextIds.has(row.client_item_id)).map((row) => [
          row.client_item_id,
          { repositoryScope: row.repository_scope, sourceRoot: row.source_root },
        ] as const),
        ...changedItems.map((item) => [
          item.clientItemId,
          { repositoryScope: item.repositoryScope, sourceRoot: item.sourceRoot },
        ] as const),
      ]);
      const changedCriterionIds = new Set(
        changedCoverage.map((claim) => claim.clientCriterionId),
      );
      const nextCoverage = [
        ...existingCoverageRows
          .filter((row) => row.is_current === 1 && row.state === "staged" && !changedCriterionIds.has(row.client_criterion_id) && !retireIds.has(row.client_criterion_id))
          .map(coverageClaimFromRow),
        ...changedCoverage.map(({ id: _id, sourceRoot: _sourceRoot, ...claim }) => claim),
      ];
      // The whole next set, not just the incoming half: `maxClaims` and the aggregate JSON
      // bound are properties of what this conversation would hold, and an agent can reach
      // either one. Coded, and carrying the reason Zod actually gave, for the same purpose the
      // refusals below serve - a caller told to shorten a list it never over-filled repairs
      // the wrong thing.
      try {
        WorkflowEvidenceCoverageClaimsSchema.parse(nextCoverage);
      } catch (error) {
        throw new WorkflowImageEvidenceError(
          "coverage_invalid",
          `Workflow coverage was refused: ${coverageSchemaReason(error)}`,
        );
      }
      for (const claim of nextCoverage) {
        /*
         * Only a claim this call is registering has to answer for its links. A claim registered
         * earlier is walked here because the whole set is validated together, but its links can
         * stop satisfying these rules through nobody's doing and nobody's power to repair:
         *
         * - the evidence is gone, because `runRetention` deletes a reserved row once the
         *   submission holding it is pruned;
         * - the evidence is still there under a different repository scope or root, because a
         *   later call re-registered that `clientItemId`.
         *
         * Both are the same shape: refusing on the older claim's behalf would wedge every later
         * registration on this conversation behind a repair the caller cannot make, which is the
         * failure this whole path exists to stop. Readiness already reports a claim whose proof
         * it cannot find, so the gap is stated rather than hidden. A claim being registered NOW
         * still answers for every link it carries, which is the one moment its author can act.
         */
        const registeredNow = changedCriterionIds.has(claim.clientCriterionId);
        for (const link of claim.links) {
          const item = nextItemScopes.get(link.clientItemId);
          if (!item) {
            if (!registeredNow) continue;
            throw new WorkflowImageEvidenceError(
              "coverage_link_unknown",
              `Workflow coverage claim ${claim.clientCriterionId} links unknown evidence`
                + ` ${link.clientItemId}. Register that item, in this call or an earlier one,`
                + " before claiming it as proof.",
            );
          }
          const sourceRoot = changedCoverage.find(
            (candidate) => candidate.clientCriterionId === claim.clientCriterionId,
          )?.sourceRoot ?? existingCoverage.get(claim.clientCriterionId)?.source_root;
          if (!coverageLinkSatisfiesScope(item, claim.repositoryScope, sourceRoot)) {
            if (!registeredNow) continue;
            throw new WorkflowImageEvidenceError(
              "coverage_link_scope",
              `Workflow coverage claim ${claim.clientCriterionId} links evidence`
                + ` ${link.clientItemId} outside its repository scope`,
            );
          }
        }
      }
      this.db.prepare(
        `UPDATE workflow_evidence_owners
            SET generation = generation + 1, updated_at = ?
          WHERE note_key = ?`,
      ).run(now, noteKey);
      const owner = this.db.prepare(
        `SELECT generation FROM workflow_evidence_owners WHERE note_key = ?`,
      ).get(noteKey) as { generation: number };
      if (allAffected) {
        this.db.prepare(
          `UPDATE workflow_evidence_owners SET all_generation = ? WHERE note_key = ?`,
        ).run(owner.generation, noteKey);
      }
      const updateScopeGeneration = this.db.prepare(
        `INSERT INTO workflow_evidence_scope_generations (
           note_key, source_root, generation, updated_at
         ) VALUES (?, ?, ?, ?)
         ON CONFLICT(note_key, source_root) DO UPDATE SET
           generation = excluded.generation,
           updated_at = excluded.updated_at`,
      );
      for (const root of affectedRoots) {
        updateScopeGeneration.run(noteKey, root, owner.generation, now);
      }
      const write = this.db.prepare(
        `INSERT INTO workflow_evidence_staging (
           id, note_key, client_item_id, replaces_staging_id, source_kind, evidence_kind, source_root, source_locator,
           inline_content, command_exit_code, episode_key, display_name, caption, repository_scope,
           mime_type, bytes, sha256, generation, state, reserved_group_key, created_at, updated_at, retained_submission_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'staged', NULL, ?, ?, ?)
         ON CONFLICT(note_key, client_item_id) DO UPDATE SET
           id = excluded.id,
           replaces_staging_id = excluded.replaces_staging_id,
           source_kind = excluded.source_kind,
           evidence_kind = excluded.evidence_kind,
           source_root = excluded.source_root,
           source_locator = excluded.source_locator,
           retained_submission_id = excluded.retained_submission_id,
           inline_content = excluded.inline_content,
           command_exit_code = excluded.command_exit_code,
           episode_key = excluded.episode_key,
           display_name = excluded.display_name,
           caption = excluded.caption,
           repository_scope = excluded.repository_scope,
           mime_type = excluded.mime_type,
           bytes = excluded.bytes,
           sha256 = excluded.sha256,
           generation = excluded.generation,
           state = 'staged',
           reserved_group_key = NULL,
           updated_at = excluded.updated_at`,
      );
      for (const item of changedItems) {
        const prior = existing.get(item.clientItemId);
        // A rewritten registration is a different item from any reserved version.
        // Reusing its staging id would make the fresh capture shadow frozen bytes
        // during inheritance and redirect replacement links to the new content.
        write.run(
          prior && reserved.get(prior.id) ? randomUUID() : prior?.id ?? item.id,
          noteKey,
          item.clientItemId,
          item.replacesClientItemId === undefined ? null : existing.get(item.replacesClientItemId)!.id,
          item.sourceKind,
          item.evidenceKind ?? "image",
          item.sourceRoot,
          item.sourceLocator,
          item.inlineContent ?? null,
          item.commandExitCode ?? null,
          episodeKey,
          item.displayName,
          item.caption,
          item.repositoryScope,
          item.mimeType,
          item.bytes,
          item.sha256,
          owner.generation,
          prior?.created_at ?? now,
          now,
          item.retainedSubmissionId ?? null,
        );
      }
      const retirementSequence = changedRetirements.size > 0 ? this.coverageRetirementSequence() + 1 : 0;
      for (const [id, roots] of changedRetirements) {
        const versions = this.db.prepare(`SELECT DISTINCT c.staging_id FROM workflow_submission_evidence_coverage c
          JOIN workflow_submissions s ON s.id = c.submission_id
          JOIN workflow_runs r ON r.id = s.run_id JOIN workflow_bindings b ON b.id = r.binding_id
          WHERE b.note_key = ? AND c.client_criterion_id = ?`).all(noteKey, id) as Array<{ staging_id: string }>;
        const stagingIds = new Set(versions.map(row => row.staging_id));
        for (const registration of existingCoverageRows) {
          if (registration.client_criterion_id === id) stagingIds.add(registration.id);
        }
        this.db.prepare(`INSERT OR IGNORE INTO workflow_evidence_coverage_retirements
          (note_key, client_criterion_id, generation, sequence, staging_ids_json, source_roots_json) VALUES (?, ?, ?, ?, ?, ?)`)
          .run(noteKey, id, owner.generation, retirementSequence, JSON.stringify([...stagingIds]), roots ? JSON.stringify([...roots]) : null);
        if (!roots) this.db.prepare("DELETE FROM workflow_evidence_coverage_staging WHERE note_key = ? AND client_criterion_id = ?")
          .run(noteKey, id);
        else {
          // A shared claim displaced only here remains proof for siblings, including their
          // first capture under a different reservation group and a different replacement id.
          this.db.prepare(`UPDATE workflow_evidence_coverage_staging
            SET is_current = 0, state = 'staged', reserved_group_key = NULL
            WHERE note_key = ? AND client_criterion_id = ? AND repository_scope = 'all'`).run(noteKey, id);
          this.db.prepare(`DELETE FROM workflow_evidence_coverage_staging
            WHERE note_key = ? AND client_criterion_id = ? AND is_current = 0
              AND repository_scope <> 'all' AND source_root IN (SELECT value FROM json_each(?))`)
            .run(noteKey, id, JSON.stringify([...roots]));
        }
      }
      const writeCoverage = this.db.prepare(
        `INSERT INTO workflow_evidence_coverage_staging (
           id, note_key, client_criterion_id, criterion, criterion_id, proof_class,
           repository_scope, source_root, links_json, episode_key, generation, state,
           reserved_group_key, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'staged', NULL, ?, ?)
         ON CONFLICT(note_key, client_criterion_id) WHERE is_current = 1 DO UPDATE SET
           id = excluded.id,
           criterion = excluded.criterion,
           criterion_id = excluded.criterion_id,
           proof_class = excluded.proof_class,
           repository_scope = excluded.repository_scope,
           source_root = excluded.source_root,
           links_json = excluded.links_json,
           episode_key = excluded.episode_key,
           generation = excluded.generation,
           state = 'staged',
           reserved_group_key = NULL,
           updated_at = excluded.updated_at`,
      );
      for (const claim of changedCoverage) {
        const prior = existingCoverage.get(claim.clientCriterionId);
        if (prior && claim.repositoryScope !== "all"
            && (prior.repository_scope === "all" || prior.source_root !== claim.sourceRoot)) {
          // Keep the exact earlier version under the same caller id. A sibling with no
          // submission yet has no frozen ancestor from which to recover this shared proof.
          this.db.prepare(`UPDATE workflow_evidence_coverage_staging
            SET is_current = 0, state = 'staged', reserved_group_key = NULL WHERE id = ?`).run(prior.id);
        }
        writeCoverage.run(
          // Every material edit is a new version. Retirement applies to the old proof,
          // including shared proof retained for siblings, never to this replacement.
          existingCoverageRows.some(row => row.client_criterion_id === claim.clientCriterionId) ? randomUUID() : claim.id,
          noteKey,
          claim.clientCriterionId,
          claim.criterion,
          claim.criterionId ?? null,
          claim.proofClass,
          claim.repositoryScope,
          claim.sourceRoot,
          JSON.stringify(claim.links),
          episodeKey,
          owner.generation,
          prior?.created_at ?? now,
          now,
        );
      }
      // Validate against the final claim set, including siblings retained by a scope
      // change. Throwing here rolls back the entire swap, including retirement records.
      if (withdrawals.length) {
        const links = this.stagedEvidenceLinks(noteKey);
        for (const row of withdrawals) {
          const claim = links.get(row.client_item_id);
          if (claim) throw new WorkflowImageEvidenceError("evidence_linked",
            `Update or withdraw claim ${claim} before removing evidence ${row.client_item_id}.`);
          // A re-staged row can still back an earlier capture. Return it to its
          // reservation instead of deleting the source out from under that submission.
          const prior = this.db.prepare(`SELECT s.evidence_group_key FROM workflow_evidence_reservations r
            JOIN workflow_submissions s ON s.id = r.submission_id WHERE r.staging_id = ?
            ORDER BY r.created_at DESC, r.submission_id LIMIT 1`).get(row.id) as { evidence_group_key: string } | undefined;
          if (prior) {
            this.db.prepare(`UPDATE workflow_evidence_staging SET state = 'reserved', reserved_group_key = ?,
              updated_at = ? WHERE id = ?`).run(prior.evidence_group_key, now, row.id);
          } else {
            this.db.prepare("DELETE FROM workflow_evidence_staging WHERE id = ?").run(row.id);
          }
        }
      }
      if (withdrawals.length || changedItems.length) {
        const resolved = changedItems.filter(item => {
          if (item.evidenceKind !== "text") return false;
          const prior = existing.get(item.clientItemId);
          return !prior || prior.sha256 !== item.sha256 || prior.source_kind !== item.sourceKind
            || prior.repository_scope !== item.repositoryScope;
        });
        this.reconcileTextRefusal(noteKey, resolved, episodeKey, liveOriginBinding);
      }
      return finishRegistration();
    });
  }

  /** Registration survives capture; the default tray remains staged-only for editing.
   * Reserved items require a surviving reservation in this conversation's own workflow.
   * Episode admission remains the completion reader's responsibility.
   */
  listWorkflowEvidence(
    noteKey: string,
    view: "staged" | "registered" = "staged",
  ): WorkflowStagedEvidenceList {
    const owner = this.db.prepare(
      `SELECT generation FROM workflow_evidence_owners WHERE note_key = ?`,
    ).get(noteKey) as { generation: number } | undefined;
    const rows = (this.db.prepare(
      `SELECT * FROM workflow_evidence_staging
        WHERE note_key = ? AND (
          state = 'staged' OR (? = 'registered' AND state = 'reserved' AND EXISTS (
            SELECT 1 FROM workflow_evidence_reservations reservation
            JOIN workflow_submissions submission ON submission.id = reservation.submission_id
            JOIN workflow_runs run ON run.id = submission.run_id
            JOIN workflow_bindings binding ON binding.id = run.binding_id
            WHERE reservation.staging_id = workflow_evidence_staging.id
              AND binding.note_key = workflow_evidence_staging.note_key
          ))
        )
        ORDER BY created_at ASC, id ASC`,
    ).all(noteKey, view) as unknown[]).map(parseWorkflowEvidenceStagingRow);
    const coverageRows = (this.db.prepare(
      `SELECT * FROM workflow_evidence_coverage_staging
        WHERE note_key = ? AND state = 'staged' AND is_current = 1
        ORDER BY created_at ASC, id ASC`,
    ).all(noteKey) as unknown[]).map(parseWorkflowEvidenceCoverageStagingRow);
    return {
      generation: Number(owner?.generation ?? 0),
      images: rows.filter((row) => row.evidence_kind === "image").map((row): WorkflowStagedEvidenceImage => ({
        id: row.id,
        clientItemId: row.client_item_id,
        sourceKind: row.source_kind as WorkflowStagedEvidenceImage["sourceKind"],
        sourceLocator: row.source_locator,
        episodeKey: row.episode_key,
        displayName: row.display_name,
        caption: row.caption,
        repositoryScope: row.repository_scope,
        mimeType: row.mime_type as WorkflowEvidenceImage["mimeType"],
        bytes: row.bytes,
        sha256: row.sha256,
        generation: row.generation,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
      artifacts: rows.filter((row) => row.evidence_kind === "text").map(
        (row): WorkflowStagedEvidenceTextArtifact => ({
          id: row.id,
          clientItemId: row.client_item_id,
          sourceKind: row.source_kind as WorkflowStagedEvidenceTextArtifact["sourceKind"],
          sourceLocator: row.source_locator,
          episodeKey: row.episode_key,
          displayName: row.display_name,
          caption: row.caption,
          repositoryScope: row.repository_scope,
          mimeType: "text/plain",
          bytes: row.bytes,
          sha256: row.sha256,
          generation: row.generation,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }),
      ),
      coverage: coverageRows.map((row): WorkflowStagedEvidenceCoverageClaim => ({
        ...coverageClaimFromRow(row),
        generation: row.generation,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
    };
  }

  /** Inspect the original staging ownership, including claims. Reservation alone does not
   * advance the generation and public tray metadata does not expose the issue-time roots.
   */
  continuationReceipt(noteKey: string, source: string, root: string): { packet: string; checkout: string } | null {
    const receipt = this.db.prepare(`SELECT continuation_packet AS packet, continuation_checkout AS checkout
      FROM workflow_evidence_owners WHERE note_key = ? AND continuation_packet IS NOT NULL
      AND continuation_checkout IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM workflow_evidence_staging WHERE note_key = ?
        AND (state != 'staged' OR episode_key IS NOT ? OR source_root != ? OR repository_scope != 'repo-01'))
      AND NOT EXISTS (SELECT 1 FROM workflow_evidence_coverage_staging WHERE note_key = ?
        AND (state != 'staged' OR is_current != 1 OR episode_key IS NOT ? OR source_root != ? OR repository_scope != 'repo-01'))`
    ).get(noteKey, noteKey, source, root, noteKey, source, root);
    return receipt as { packet: string; checkout: string } | undefined ?? null;
  }

  /** Latest material staged-set change that applies to this one repository checkout. */
  workflowEvidenceGeneration(noteKey: string, sourceRoot: string): number {
    // Keep legacy literal roots comparable while new registrations use the physical path.
    const row = this.db.prepare(
      `SELECT MAX(o.all_generation, COALESCE((
           SELECT MAX(g.generation) FROM workflow_evidence_scope_generations g
           WHERE g.note_key = o.note_key AND g.source_root IN (?, ?)
         ), 0)) AS generation
         FROM workflow_evidence_owners o
        WHERE o.note_key = ?`,
    ).get(sourceRoot, sourceRoot ? canonicalWorktreePath(sourceRoot) : "", noteKey) as { generation: number } | undefined;
    return Number(row?.generation ?? 0);
  }

  /**
   * Whether the mutable staging tray holds any unreserved evidence item or coverage claim
   * applicable to one of the supplied repository checkout roots (or `all`).
   */
  hasStagedWorkflowEvidence(noteKey: string, sourceRoots: readonly string[]): boolean {
    const roots = new Set<string>();
    for (const root of sourceRoots) {
      if (!root) continue;
      roots.add(root);
      roots.add(canonicalWorktreePath(root));
    }
    const rootsJson = JSON.stringify([...roots]);
    const item = this.db.prepare(
      `SELECT 1 FROM workflow_evidence_staging
        WHERE note_key = ? AND state = 'staged'
          AND (repository_scope = 'all' OR source_root IN (SELECT value FROM json_each(?)))
        LIMIT 1`,
    ).get(noteKey, rootsJson);
    if (item) return true;
    const claim = this.db.prepare(
      `SELECT 1 FROM workflow_evidence_coverage_staging
        WHERE note_key = ? AND state = 'staged' AND is_current = 1
          AND (repository_scope = 'all' OR source_root IN (SELECT value FROM json_each(?)))
        LIMIT 1`,
    ).get(noteKey, rootsJson);
    return Boolean(claim);
  }

  private stagedEvidenceLinks(noteKey: string): Map<string, string> {
    const rows = this.db.prepare(`SELECT * FROM workflow_evidence_coverage_staging
      WHERE note_key = ? AND state = 'staged'`).all(noteKey).map(parseWorkflowEvidenceCoverageStagingRow);
    return new Map(rows.flatMap(row => coverageClaimFromRow(row).links.map(
      link => [link.clientItemId, row.client_criterion_id] as const,
    )));
  }

  removeWorkflowEvidence(noteKey: string, clientItemId: string, now = Date.now()): WorkflowStagedEvidenceList {
    return transaction(this.db, () => {
      if (this.stagedEvidenceLinks(noteKey).has(clientItemId)) {
        throw new Error("Remove the evidence link from its coverage claim first");
      }
      const item = this.db.prepare(
        `SELECT * FROM workflow_evidence_staging
          WHERE note_key = ? AND client_item_id = ? AND state = 'staged'
            AND reserved_group_key IS NULL`,
      ).get(noteKey, clientItemId);
      const parsed = item ? parseWorkflowEvidenceStagingRow(item) : null;
      const removed = this.db.prepare(
        `DELETE FROM workflow_evidence_staging
          WHERE note_key = ? AND client_item_id = ? AND state = 'staged'
            AND reserved_group_key IS NULL`,
      ).run(noteKey, clientItemId);
      if (Number(removed.changes) > 0) {
        if (parsed?.evidence_kind === "text") this.reconcileTextRefusal(noteKey);
        this.db.prepare(
          `UPDATE workflow_evidence_owners
              SET generation = generation + 1, updated_at = ?
            WHERE note_key = ?`,
        ).run(now, noteKey);
        const owner = this.db.prepare(
          `SELECT generation FROM workflow_evidence_owners WHERE note_key = ?`,
        ).get(noteKey) as { generation: number };
        if (parsed?.repository_scope === "all") {
          this.db.prepare(
            `UPDATE workflow_evidence_owners SET all_generation = ? WHERE note_key = ?`,
          ).run(owner.generation, noteKey);
        } else if (parsed) {
          this.db.prepare(
            `INSERT INTO workflow_evidence_scope_generations (
               note_key, source_root, generation, updated_at
             ) VALUES (?, ?, ?, ?)
             ON CONFLICT(note_key, source_root) DO UPDATE SET
               generation = excluded.generation,
               updated_at = excluded.updated_at`,
          ).run(noteKey, parsed.source_root, owner.generation, now);
        }
      }
      return this.listWorkflowEvidence(noteKey);
    });
  }

  removeWorkflowEvidenceCoverage(
    noteKey: string,
    clientCriterionId: string,
    now = Date.now(),
  ): WorkflowStagedEvidenceList {
    return this.stageWorkflowEvidence(noteKey, [], now, null, [], [clientCriterionId]);
  }

  private coverageRetirementSequence(): number {
    // Reserved snapshots keep the clock monotonic even after old retirement rows are pruned.
    return (this.db.prepare(`SELECT MAX(
      COALESCE((SELECT MAX(sequence) FROM workflow_evidence_coverage_retirements), 0),
      COALESCE((SELECT MAX(coverage_retirement_sequence) FROM workflow_submissions), 0)
    ) AS sequence`).get() as { sequence: number }).sequence;
  }

  /** Retirement is bounded by both the target reservation and its receiving repository. */
  private retiredCoverageVersions(stagingIds: string[], targetId: string): Set<string> {
    if (stagingIds.length === 0) return new Set();
    const target = this.db.prepare(`SELECT b.session_cwd AS source_root
      FROM workflow_submissions s JOIN workflow_runs r ON r.id = s.run_id
      JOIN workflow_bindings b ON b.id = r.binding_id WHERE s.id = ?`).get(targetId) as { source_root: string | null } | undefined;
    if (!target) return new Set();
    const sourceRoot = target.source_root ? canonicalWorktreePath(target.source_root) : "";
    const rows = this.db.prepare(`SELECT DISTINCT version.value AS staging_id
      FROM workflow_evidence_coverage_retirements r
      JOIN json_each(r.staging_ids_json) version
      JOIN json_each(?) candidate ON candidate.value = version.value
      JOIN workflow_submissions target ON target.id = ? AND r.sequence <= target.coverage_retirement_sequence
      WHERE r.source_roots_json IS NULL OR EXISTS (
        SELECT 1 FROM json_each(r.source_roots_json) root
        WHERE root.value IN (?, ?)
      )`).all(JSON.stringify(stagingIds), targetId, target.source_root ?? "", sourceRoot) as Array<{ staging_id: string }>;
    return new Set(rows.map(row => row.staging_id));
  }

  /** Claim versions retired before the target reservation, independent of conversation reattachment. */
  retiredSubmissionCoverageIds(submissionId: string, targetId: string): Set<string> {
    const rows = this.db.prepare(`SELECT client_criterion_id, staging_id
      FROM workflow_submission_evidence_coverage WHERE submission_id = ?`)
      .all(submissionId) as Array<{ client_criterion_id: string; staging_id: string }>;
    const retired = this.retiredCoverageVersions(rows.map(row => row.staging_id), targetId);
    return new Set(rows.filter(row => retired.has(row.staging_id)).map(row => row.client_criterion_id));
  }

  /** One live version per caller id for this receiver, including retained staged siblings. */
  private applicableCoverageRows(noteKey: string, groupKey: string, sourceRoot: string, submissionId: string): WorkflowEvidenceCoverageStagingRow[] {
    const rows = (this.db.prepare(`SELECT * FROM workflow_evidence_coverage_staging
      WHERE note_key = ? AND (is_current = 0 OR state = 'staged' OR reserved_group_key = ?)
        AND (repository_scope = 'all' OR source_root IN (?, ?))
      ORDER BY generation DESC, id ASC`).all(noteKey, groupKey, sourceRoot, sourceRoot ? canonicalWorktreePath(sourceRoot) : "") as unknown[])
      .map(parseWorkflowEvidenceCoverageStagingRow);
    const retired = this.retiredCoverageVersions(rows.map(row => row.id), submissionId);
    const seen = new Set<string>();
    return rows.filter(row => {
      if (retired.has(row.id) || seen.has(row.client_criterion_id)) return false;
      seen.add(row.client_criterion_id);
      return true;
    }).sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
  }

  listReservedWorkflowEvidence(submissionId: string): WorkflowReservedEvidence[] {
    return (this.db.prepare(
      `SELECT s.*, r.ordinal
         FROM workflow_evidence_reservations r
         JOIN workflow_evidence_staging s ON s.id = r.staging_id
        WHERE r.submission_id = ?
        ORDER BY r.ordinal ASC`,
    ).all(submissionId) as Array<Record<string, unknown>>).map((value) => {
      const row = parseWorkflowEvidenceStagingRow(value);
      const ordinal = integer.nonnegative().parse(value.ordinal);
      return {
        id: row.id,
        clientItemId: row.client_item_id,
        sourceKind: row.source_kind,
        evidenceKind: row.evidence_kind,
        sourceRoot: row.source_root,
        sourceLocator: row.source_locator,
        inlineContent: row.inline_content,
        commandExitCode: row.command_exit_code,
        displayName: row.display_name,
        caption: row.caption,
        repositoryScope: row.repository_scope,
        mimeType: row.mime_type as WorkflowReservedEvidence["mimeType"],
        bytes: row.bytes,
        sha256: row.sha256,
        generation: row.generation,
        ordinal,
      };
    });
  }

  /** Only an automatic repair can reuse its immediate parent's exact frozen registration. */
  retainedRepairImage(submissionId: string, item: WorkflowReservedEvidence) {
    const row = this.db.prepare(`SELECT i.*, p.round AS parent_round, p.repository_fingerprint AS parent_fingerprint
      FROM workflow_submissions c
      JOIN workflow_submissions p ON p.id = c.parent_submission_id AND p.run_id = c.run_id AND p.round = c.round
      JOIN workflow_submission_images i ON i.submission_id = p.id
      WHERE c.id = ? AND c.refinement_reason = 'evidence_capture_repair'
        AND i.staging_id = ? AND i.availability = 'retained' AND i.repository_scope = ?
        AND i.sha256 = ? AND i.bytes = ? AND i.mime_type = ?`)
      .get(submissionId, item.id, item.repositoryScope, item.sha256, item.bytes, item.mimeType);
    if (!row) return null;
    const image = parseWorkflowSubmissionImageRow(row);
    return {
      path: image.storage_relative_path,
      inheritedFrom: inheritanceFromRow(image) ?? {
        submissionId: image.submission_id, round: Number(row.parent_round),
        repositoryFingerprint: typeof row.parent_fingerprint === "string" ? row.parent_fingerprint : null,
      },
    };
  }

  finalizeSubmissionImages(
    submissionId: string,
    images: readonly WorkflowSubmissionImageWrite[],
  ): WorkflowEvidenceImage[] {
    return transaction(this.db, () => {
      const existing = this.listSubmissionImages(submissionId);
      if (existing.length > 0) return existing;
      const insert = this.db.prepare(
        `INSERT INTO workflow_submission_images (
           id, submission_id, staging_id, ordinal, display_name, caption,
           repository_scope, mime_type, bytes, sha256, storage_relative_path,
           availability, pruned_at, inherited_from_submission_id, origin_round, origin_repository_fingerprint, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'retained', NULL, ?, ?, ?, ?)`,
      );
      /*
       * A body this submission is about to reference must not stay queued for deletion.
       *
       * Bodies are shared by digest now, so a path enqueued when one run was pruned can be
       * the exact path a capture in another run just decided to reuse. The enqueue side
       * already refuses to queue a path another retained row holds, but a capture that
       * happens AFTER the enqueue cannot be seen from there. Cancelling the pending entry
       * inside the same transaction that writes the referencing row closes that window: the
       * row and the cancellation commit together, so no ordering leaves a live row pointing
       * at a body the ledger still intends to delete.
       */
      const cancelCleanup = this.db.prepare(
        `DELETE FROM workflow_image_cleanup WHERE storage_relative_path = ?`,
      );
      for (const image of images) {
        cancelCleanup.run(image.storageRelativePath);
        insert.run(
          image.id,
          submissionId,
          image.stagingId,
          image.ordinal,
          image.displayName,
          image.caption,
          image.repositoryScope,
          image.mimeType,
          image.bytes,
          image.sha256,
          image.storageRelativePath,
          image.inheritedFrom?.submissionId ?? null,
          image.inheritedFrom?.round ?? null,
          image.inheritedFrom?.repositoryFingerprint ?? null,
          image.createdAt,
        );
      }
      return this.listSubmissionImages(submissionId);
    });
  }

  listSubmissionImages(submissionId: string): WorkflowEvidenceImage[] {
    return (this.db.prepare(
      `SELECT * FROM workflow_submission_images
        WHERE submission_id = ? ORDER BY ordinal ASC`,
    ).all(submissionId) as unknown[])
      .map(parseWorkflowSubmissionImageRow)
      .map(workflowEvidenceImageFromRow);
  }

  finalizeSubmissionTextArtifacts(
    submissionId: string,
    artifacts: readonly WorkflowSubmissionTextArtifactWrite[],
  ): WorkflowEvidenceTextArtifact[] {
    return transaction(this.db, () => {
      const existing = this.listSubmissionTextArtifacts(submissionId);
      if (existing.length > 0) return existing;
      // A repair may recapture a legacy item whose manifest predates digest-based citations.
      // Reuse its citation only for the same item and bytes in the designated source packet.
      const submission = this.getSubmission(submissionId);
      const sourceId = submission && this.evidenceInheritanceSource(submission)?.source.id;
      const priorCitation = this.db.prepare(
        `SELECT citation_id AS citation FROM workflow_submission_text_artifacts
          WHERE submission_id = ? AND staging_id IN (?, ?) AND sha256 = ? AND availability = 'retained'
          ORDER BY staging_id = ? DESC LIMIT 1`,
      );
      const insert = this.db.prepare(
        `INSERT INTO workflow_submission_text_artifacts (
           id, citation_id, submission_id, staging_id, ordinal, display_name, caption,
           repository_scope, mime_type, bytes, sha256, content,
           availability, pruned_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'retained', NULL, ?)`,
      );
      for (const artifact of artifacts) {
        const previous = sourceId
          ? priorCitation.get(sourceId, artifact.stagingId, legacyLocalReportStagingId(artifact.stagingId, artifact.displayName),
            artifact.sha256, artifact.stagingId) as { citation: string } | undefined
          : undefined;
        insert.run(
          frozenEvidenceId("txt", submissionId, artifact.stagingId),
          previous?.citation ?? textCitationId(artifact.stagingId, artifact.sha256),
          submissionId,
          artifact.stagingId,
          artifact.ordinal,
          artifact.displayName,
          artifact.caption,
          artifact.repositoryScope,
          artifact.mimeType,
          artifact.bytes,
          artifact.sha256,
          artifact.content,
          artifact.createdAt,
        );
      }
      return this.listSubmissionTextArtifacts(submissionId);
    });
  }

  listSubmissionTextArtifacts(submissionId: string): WorkflowEvidenceTextArtifact[] {
    return (this.db.prepare(
      `SELECT * FROM workflow_submission_text_artifacts
        WHERE submission_id = ? ORDER BY ordinal ASC`,
    ).all(submissionId) as unknown[])
      .map(parseWorkflowSubmissionTextArtifactRow)
      .map(workflowEvidenceTextArtifactFromRow);
  }

  listSubmissionCoverage(submissionId: string): WorkflowEvidenceCoverageClaim[] {
    const claims = (this.db.prepare(
      `SELECT * FROM workflow_submission_evidence_coverage
        WHERE submission_id = ? ORDER BY client_criterion_id ASC`,
    ).all(submissionId) as unknown[]).map(submissionCoverageClaimFromRow);
    return WorkflowEvidenceCoverageClaimsSchema.parse(claims);
  }

  /**
   * The submission a capture may carry evidence forward from, and why.
   *
   * Two shapes, and the difference decides how much verification the carry deserves:
   *
   * - `refinement`: an `evidence_preflight` child repairs its parent's coverage MAPPING. The
   *   tree is the same tree by definition of the segment, so the parent's evidence is carried
   *   wholesale and unverified. This is the case the observed run lost a screenshot to: the
   *   round-1 image was reserved by submission 2.0, refinement 2.1 started from an empty tray,
   *   and a Persona failed the submission for evidence that had been proven one segment ago.
   * - `round`: the first submission of a later repair round. The tree HAS moved, so the carry
   *   is verified against its source and marked with where it came from.
   *
   * Everything else - the first submission of a run, a session-action continuation, which
   * captures around a shipping step rather than around a review - carries nothing. A run's
   * first submission has nothing to carry from, and a continuation is not a review round.
   */
  evidenceInheritanceSource(
    submission: WorkflowSubmission,
  ): { source: WorkflowSubmission; mode: "refinement" | "round" } | null {
    const firstRound = this.reviewStartRound(submission.runId);
    if (submission.round < firstRound) return null;
    if ((submission.refinementReason === "evidence_preflight" || submission.refinementReason === "evidence_recovery" || submission.refinementReason === "evidence_capture_repair" || submission.refinementReason === "pull_request_draft_preflight" || submission.refinementReason === "pull_request_draft_capture") && submission.parentSubmissionId) {
      const parent = this.getSubmission(submission.parentSubmissionId);
      return parent ? { source: parent, mode: "refinement" } : null;
    }
    if (submission.refinementReason !== null || submission.segment !== 0 || submission.round === firstRound) return null;
    const row = this.db.prepare(
      `SELECT * FROM workflow_submissions WHERE run_id = ? AND round < ?
        ORDER BY round DESC, segment DESC LIMIT 1`,
    ).get(submission.runId, submission.round);
    let previous = row ? parseWorkflowSubmissionRow(row) : null;
    // Publication captures the PR handoff. Its parent holds the evidence the review saw.
    // Follow that recorded edge, keeping cross-round verification even across several actions.
    while (previous?.refinementReason === "session_action" && previous.status === "completed"
      && previous.continuationNodeAttemptId) {
      const attempt = this.getAttempt(previous.continuationNodeAttemptId);
      if (attempt?.sessionAction?.completion.kind !== "pull_request") break;
      const parent = previous.parentSubmissionId ? this.getSubmission(previous.parentSubmissionId) : null;
      if (!parent || parent.runId !== submission.runId || parent.round !== previous.round
        || parent.segment >= previous.segment) return null;
      previous = parent;
    }
    return previous && previous.round >= firstRound ? { source: previous, mode: "round" } : null;
  }

  /**
   * One source submission's frozen evidence, with the registration facts a carry needs.
   *
   * Joined back to the staging row because deciding whether two-round-old bytes still prove
   * anything means re-reading the source they were captured from, and only the staging row
   * remembers where that was. A frozen row whose staging row is gone is still carryable - the
   * bytes are immutable and the mark says when they were taken - it simply cannot be
   * re-verified, which is what a null `sourceLocator` states.
   */
  listInheritableSubmissionEvidence(sourceSubmissionId: string): WorkflowInheritableEvidence[] {
    const rows = this.db.prepare(
      `SELECT f.kind, f.staging_id, f.sha256, f.inherited_from_submission_id,
              f.origin_round, f.origin_repository_fingerprint,
              g.source_kind, g.source_root, g.source_locator
         FROM (
           SELECT 'image' AS kind, staging_id, sha256, ordinal,
                  inherited_from_submission_id, origin_round, origin_repository_fingerprint
             FROM workflow_submission_images
            WHERE submission_id = ? AND availability = 'retained'
           UNION ALL
           SELECT 'text' AS kind, staging_id, sha256, ordinal,
                  inherited_from_submission_id, origin_round, origin_repository_fingerprint
             FROM workflow_submission_text_artifacts
            WHERE submission_id = ? AND availability = 'retained'
         ) f
         LEFT JOIN workflow_evidence_staging g ON g.id = f.staging_id
        ORDER BY f.ordinal ASC`,
    ).all(sourceSubmissionId, sourceSubmissionId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      kind: row.kind === "text" ? "text" as const : "image" as const,
      stagingId: String(row.staging_id),
      sha256: String(row.sha256),
      sourceKind: typeof row.source_kind === "string" ? row.source_kind : null,
      sourceRoot: typeof row.source_root === "string" ? row.source_root : null,
      sourceLocator: typeof row.source_locator === "string" ? row.source_locator : null,
    }));
  }

  /**
   * Copy a source submission's frozen evidence and coverage onto this submission.
   *
   * Runs AFTER the submission has frozen whatever it staged itself, and adds only what is
   * missing, so a carry can never displace a fresh capture:
   *
   * - An item already frozen here under the same STAGING id is skipped, because that is the
   *   same item rather than merely the same bytes. Identical bytes are deduplicated as one
   *   body on disk, never as one row: see the note at the carry loops for why collapsing rows
   *   would orphan a coverage link.
   * - Every frozen parent coverage claim is retained whole, with its own id, proof class and
   *   links, marked with where it came from. See the long note at that loop.
   * - Carried items get reservation rows, because a Persona manifest, the readiness preflight
   *   and the evidence metadata all resolve public client ids through reservations. Without
   *   them a carried screenshot would be frozen and invisible, which is the failure this
   *   phase exists to end rather than to relocate.
   *
   * The mark follows the ORIGINAL capture, in all three of its columns together. Carrying an
   * already-carried row keeps that row's origin rather than restamping it with the hand-off, so
   * a screenshot that has ridden three rounds still names the submission that captured it and
   * the round and tree it was taken against. Restamping any one of the three would produce a
   * record that contradicts itself: an origin submission from one round beside a round number
   * and fingerprint from another.
   */
  inheritSubmissionEvidence(input: {
    submissionId: string;
    sourceSubmissionId: string;
    stagingIds: readonly string[];
    now: number;
  }): number {
    return transaction(this.db, () => this.inheritSubmissionEvidenceInTransaction(input));
  }

  private inheritSubmissionEvidenceInTransaction(input: {
    submissionId: string;
    sourceSubmissionId: string;
    stagingIds: readonly string[];
    now: number;
  }): number {
    const source = this.getSubmission(input.sourceSubmissionId);
    const target = this.getSubmission(input.submissionId);
    if (!source || !target || source.runId !== target.runId || source.round < this.reviewStartRound(target.runId)) return 0;
    const carry = new Set(input.stagingIds);
    const ownImages = this.listSubmissionImages(input.submissionId);
    const ownArtifacts = this.listSubmissionTextArtifacts(input.submissionId);
    /*
     * Deliberately NO digest test on the carried set.
     *
     * Deduplication in this phase is about BODIES, not rows: one file per digest, which
     * `captureSubmissionImages` achieves by pointing a new row at a retained body and which
     * a carried row inherits by copying `storage_relative_path`. A source submission is
     * explicitly allowed to hold two frozen rows with byte-identical content under two
     * client ids, and `captureSubmissionImages` freezes exactly that.
     *
     * Skipping the second of those on digest would leave its client id with no reservation
     * here, so `submissionFrozenEvidenceIdentities` would not resolve it, and every parent
     * claim link citing that id would be filtered out a few lines below - an invented gap,
     * for evidence whose bytes are demonstrably present under the sibling id. The only
     * "already have it" test that is safe is the staging id in `held`, which is the same
     * ITEM rather than merely the same bytes.
     */
    /*
     * What is left of this submission's evidence budget after its own captures.
     *
     * Carrying is subject to the same aggregate limits as capturing, and it competes for
     * them LAST: a submission's own freshly staged proof is never displaced by something
     * carried in behind it. Within the carry, source ordinal order puts the source's OWN
     * captures ahead of what it had itself carried, so what the limit refuses is drawn from
     * the oldest ancestry first - the half most likely to be stale. Ordering inside each of
     * those two groups is staging order, not recency, and nothing here depends on it.
     *
     * The first refusal of a kind ends the carry for that kind, whether the count or the
     * byte cap produced it. Refusing only the item that did not fit would let a smaller,
     * OLDER one through behind it, and the source's own captures come first in this order,
     * so the item refused for its size is the more recent of the two. That is the ordering
     * inverted, in exchange for a few more bytes carried.
     *
     * `WorkflowContextSnapshotSchema` caps the frozen arrays at these same counts, so this
     * is not a policy choice that could simply be relaxed: a carry that ignored the limit
     * would fail the whole capture as `stale_capture` and lose every item rather than the
     * few at the margin. What the limit refuses is recorded as `evidence_carry_truncated`.
     *
     * Without a bound here a run that mints a fresh client id every round accumulates one
     * more artifact per round until the immutable context snapshot refuses to validate, and
     * a repair round then fails as a stale capture with a schema error - which is a worse
     * outcome than the empty tray this phase replaced.
     */
    const budget = {
      images: WORKFLOW_IMAGE_LIMITS.maxCount - ownImages.length,
      imageBytes: WORKFLOW_IMAGE_LIMITS.maxAggregateBytes
        - ownImages.reduce((sum, image) => sum + image.bytes, 0),
      artifacts: WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount - ownArtifacts.length,
      artifactBytes: WORKFLOW_TEXT_EVIDENCE_LIMITS.maxAggregateBytes
        - ownArtifacts.reduce((sum, artifact) => sum + artifact.bytes, 0),
    };
    const held = new Set((this.db.prepare(
      `SELECT staging_id FROM workflow_submission_images WHERE submission_id = ?
       UNION
       SELECT staging_id FROM workflow_submission_text_artifacts WHERE submission_id = ?`,
    ).all(input.submissionId, input.submissionId) as Array<{ staging_id: string }>)
      .map((row) => row.staging_id));
    const nextOrdinal = Number((this.db.prepare(
      `SELECT COALESCE(MAX(ordinal), -1) + 1 AS next FROM (
         SELECT ordinal FROM workflow_submission_images WHERE submission_id = ?
         UNION ALL
         SELECT ordinal FROM workflow_submission_text_artifacts WHERE submission_id = ?
         UNION ALL
         SELECT ordinal FROM workflow_evidence_reservations WHERE submission_id = ?
       )`,
    ).get(input.submissionId, input.submissionId, input.submissionId) as { next: number }).next);
    /*
     * What the source CAPTURED before what the source had itself carried.
     *
     * Stated in the ORDER BY rather than left to insertion order, because this is what
     * decides which items survive when the cap refuses part of a carry, and inheritance
     * happens to append carried rows after captured ones today. A run that carries across
     * many segments accumulates ancestry that has been re-carried repeatedly and describes
     * ever older trees; the source's own captures describe the tree the source was reviewed
     * against. When something has to go, it is the oldest ancestry, never a capture the
     * previous submission made itself.
     */
    const imageRows = (this.db.prepare(
      `SELECT * FROM workflow_submission_images
        WHERE submission_id = ? AND availability = 'retained'
        ORDER BY (inherited_from_submission_id IS NULL) DESC, ordinal ASC`,
    ).all(input.sourceSubmissionId) as unknown[]).map(parseWorkflowSubmissionImageRow);
    const artifactRows = (this.db.prepare(
      `SELECT * FROM workflow_submission_text_artifacts
        WHERE submission_id = ? AND availability = 'retained'
        ORDER BY (inherited_from_submission_id IS NULL) DESC, ordinal ASC`,
    ).all(input.sourceSubmissionId) as unknown[]).map(parseWorkflowSubmissionTextArtifactRow);
    const insertImage = this.db.prepare(
      `INSERT INTO workflow_submission_images (
         id, submission_id, staging_id, ordinal, display_name, caption,
         repository_scope, mime_type, bytes, sha256, storage_relative_path,
         availability, pruned_at, inherited_from_submission_id, origin_round,
         origin_repository_fingerprint, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'retained', NULL, ?, ?, ?, ?)`,
    );
    const insertArtifact = this.db.prepare(
      `INSERT INTO workflow_submission_text_artifacts (
         id, citation_id, submission_id, staging_id, ordinal, display_name, caption,
         repository_scope, mime_type, bytes, sha256, content,
         availability, pruned_at, inherited_from_submission_id, origin_round,
         origin_repository_fingerprint, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'retained', NULL, ?, ?, ?, ?)`,
    );
    const reserve = this.db.prepare(
      `INSERT OR IGNORE INTO workflow_evidence_reservations
         (staging_id, submission_id, ordinal, created_at, client_item_id, repository_scope, source_root)
       SELECT staging_id, ?, ?, ?, client_item_id, repository_scope, source_root
         FROM workflow_evidence_reservations WHERE submission_id = ? AND staging_id = ?`,
    );
    const cancelCleanup = this.db.prepare(
      `DELETE FROM workflow_image_cleanup WHERE storage_relative_path = ?`,
    );
    // What the cap refused, so a carry that could not be complete says so out loud instead of
    // letting evidence go quiet - which is the failure mode this whole phase exists to end.
    const truncated = { images: 0, artifacts: 0, claims: 0 };
    let ordinal = nextOrdinal;
    let carried = 0;
    const carriedStagingIds = new Set<string>();
    for (const row of imageRows) {
      if (!carry.has(row.staging_id) || held.has(row.staging_id)) continue;
      if (budget.images <= 0 || row.bytes > budget.imageBytes) {
        // A byte miss closes the door exactly as an exhausted count does. Skipping only the
        // item that did not fit would let a SMALLER, older one through behind it, and since
        // the source's own captures are ordered first, the one refused for its size is the
        // more recent of the two. Greedy packing would carry marginally more bytes at the
        // cost of the ordering the whole rule exists to state.
        budget.images = 0;
        truncated.images += 1;
        continue;
      }
      budget.images -= 1;
      budget.imageBytes -= row.bytes;
      cancelCleanup.run(row.storage_relative_path);
      insertImage.run(
        frozenEvidenceId("img", input.submissionId, row.staging_id),
        input.submissionId,
        row.staging_id,
        ordinal,
        row.display_name,
        row.caption,
        row.repository_scope,
        row.mime_type,
        row.bytes,
        row.sha256,
        row.storage_relative_path,
        row.inherited_from_submission_id ?? input.sourceSubmissionId,
        row.origin_round ?? source.round,
        row.origin_repository_fingerprint ?? source.repositoryFingerprint ?? null,
        input.now,
      );
      reserve.run(input.submissionId, ordinal, input.now, input.sourceSubmissionId, row.staging_id);
      carriedStagingIds.add(row.staging_id);
      ordinal += 1;
      carried += 1;
    }
    for (const row of artifactRows) {
      if (!carry.has(row.staging_id) || held.has(row.staging_id)) continue;
      if (budget.artifacts <= 0 || row.bytes > budget.artifactBytes) {
        // Same rule as the images above: the first refusal ends the carry for this kind.
        budget.artifacts = 0;
        truncated.artifacts += 1;
        continue;
      }
      budget.artifacts -= 1;
      budget.artifactBytes -= row.bytes;
      insertArtifact.run(
        frozenEvidenceId("txt", input.submissionId, row.staging_id),
        row.citation_id,
        input.submissionId,
        row.staging_id,
        ordinal,
        row.display_name,
        row.caption,
        row.repository_scope,
        row.mime_type,
        row.bytes,
        row.sha256,
        row.content,
        row.inherited_from_submission_id ?? input.sourceSubmissionId,
        row.origin_round ?? source.round,
        row.origin_repository_fingerprint ?? source.repositoryFingerprint ?? null,
        input.now,
      );
      reserve.run(input.submissionId, ordinal, input.now, input.sourceSubmissionId, row.staging_id);
      carriedStagingIds.add(row.staging_id);
      ordinal += 1;
      carried += 1;
    }
    // Coverage is carried whether or not any evidence needed to be, because a claim citing
    // items this submission staged under the same ids is still a claim it did not repeat.
    const applicable = new Set(
      this.submissionFrozenEvidenceIdentities(input.submissionId).map((item) => item.clientItemId),
    );
    const freezeCoverage = this.db.prepare(
      `INSERT OR IGNORE INTO workflow_submission_evidence_coverage (
         submission_id, staging_id, client_criterion_id, criterion, criterion_id, proof_class,
         repository_scope, links_json, inherited_from_submission_id, generation,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const coverageRows = this.db.prepare(
      `SELECT * FROM workflow_submission_evidence_coverage WHERE submission_id = ?`,
    ).all(input.sourceSubmissionId) as unknown[];
    const ownCoverage = this.listSubmissionCoverage(input.submissionId);
    let claimBudget = WORKFLOW_EVIDENCE_COVERAGE_LIMITS.maxClaims - ownCoverage.length;
    // Keep active ancestry within the frozen-coverage limit, newest declarations first.
    // Retirement markers and new explicit bindings below remove superseded claims before
    // spending the budget. Frozen historical packets themselves remain unchanged.
    const orderedCoverage = coverageRows
      .map((value) => ({
        claim: submissionCoverageClaimFromRow(value),
        row: parseShape(
          "workflow_submission_evidence_coverage",
          WorkflowSubmissionCoverageRowSchema,
          value,
        ),
      }))
      /*
       * What the source DECLARED before what the source had itself carried, exactly as the
       * evidence carry above orders its rows, and for the same reason: when the budget
       * refuses part of a carry it must refuse the oldest ancestry, never a claim the
       * immediately preceding submission made itself.
       *
       * Recency alone gets this backwards, and silently. A submission's own claims are frozen
       * at reservation and keep their STAGING row's timestamps, while claims it carries are
       * written later, when inheritance runs during its capture - so a source's carried-in
       * ancestry always has a NEWER `created_at` than the claims that source declared. Sorting
       * by recency first would therefore evict the source's own declarations and keep its
       * grandparent's, which is the reverse of the stated rule. Only a three-level chain
       * reaches it, which is why `a three-level chain refuses the oldest ancestry, not the
       * parent's own claims` exists.
       */
      .sort((a, b) =>
        Number(a.row.inherited_from_submission_id !== null)
          - Number(b.row.inherited_from_submission_id !== null)
        || b.row.created_at - a.row.created_at
        || a.claim.clientCriterionId.localeCompare(b.claim.clientCriterionId));
    /*
     * A criterion this submission re-declared under the SAME id is not a carry at all.
     *
     * `freezeCoverage` is `INSERT OR IGNORE` on `(submission_id, client_criterion_id)`, so a
     * carried row whose id this submission already froze is silently ignored: the author's
     * current wording wins, which is the documented behaviour. Charging the budget for it
     * anyway spends capacity on a row that was never written, and enough same-id
     * re-declarations then truncate DISTINCT ancestry that would have fit - the opposite of
     * the rule this budget exists to express.
     *
     * Filtered before the budget rather than detected after the insert, so `truncated.claims`
     * counts only claims genuinely refused for want of room. A row that was never a candidate
     * is not a claim the limit turned away.
     */
    const declaredHere = new Set(ownCoverage.map((claim) => claim.clientCriterionId));
    const retirements = this.retiredSubmissionCoverageIds(input.sourceSubmissionId, input.submissionId);
    for (const { claim, row } of orderedCoverage) {
      if (declaredHere.has(claim.clientCriterionId)) continue;
      if (retirements.has(claim.clientCriterionId)) continue;
      if (claim.criterionId && ownCoverage.some((own) => own.criterionId === claim.criterionId)) continue;
      if (claimBudget <= 0) {
        truncated.claims += 1;
        continue;
      }
      /*
       * The claim is always retained. Only a link whose evidence did not come with it is
       * dropped, and only because a link pointing at nothing is not proof: it would hand the
       * preflight an `evidence_not_frozen` gap invented by the carry rather than found in the
       * work. Dropping the whole claim over one unresolvable link, as this did before, threw
       * away the criterion's authorship and proof class along with it and could regress a
       * criterion the parent had answered for all the way back to `missing_coverage`.
       */
      const links = claim.links.filter((link) => applicable.has(link.clientItemId));
      claimBudget -= 1;
      // `OR IGNORE` on (submission_id, client_criterion_id): where this submission declared a
      // claim under the same id, that is the same claim re-declared and the author's current
      // wording wins. Explicit replacements and withdrawals were filtered above.
      freezeCoverage.run(
        input.submissionId,
        row.staging_id,
        claim.clientCriterionId,
        claim.criterion,
        claim.criterionId ?? null,
        claim.proofClass,
        claim.repositoryScope,
        JSON.stringify(links),
        row.inherited_from_submission_id ?? input.sourceSubmissionId,
        row.generation,
        input.now,
        input.now,
      );
    }
    if (truncated.images > 0 || truncated.artifacts > 0 || truncated.claims > 0) {
      const submission = this.getSubmission(input.submissionId);
      if (submission) {
        this.appendEvent(submission.runId, "evidence_carry_truncated", {
          submissionId: input.submissionId,
          sourceSubmissionId: input.sourceSubmissionId,
          ...truncated,
        }, input.now);
      }
    }
    return carried;
  }

  /** Resolve public client ids only to immutable evidence frozen for this submission. */
  submissionFrozenEvidenceIdentities(submissionId: string): Array<{
    clientItemId: string;
    evidenceId: string;
    repositoryScope: WorkflowEvidenceRepositoryScope;
  }> {
    const rows = this.db.prepare(
      `SELECT r.client_item_id, COALESCE(i.repository_scope, t.repository_scope) AS repository_scope,
              i.id AS image_id, t.citation_id AS artifact_id
         FROM workflow_evidence_reservations r
         LEFT JOIN workflow_submission_images i
           ON i.submission_id = r.submission_id AND i.staging_id = r.staging_id
         LEFT JOIN workflow_submission_text_artifacts t
           ON t.submission_id = r.submission_id AND t.staging_id = r.staging_id
        WHERE r.submission_id = ? AND r.client_item_id IS NOT NULL
        ORDER BY r.ordinal ASC`,
    ).all(submissionId) as Array<{
      client_item_id: string;
      repository_scope: WorkflowEvidenceRepositoryScope;
      image_id: string | null;
      artifact_id: string | null;
    }>;
    // Own captures precede inherited rows. A reused public id names the fresh
    // capture here while the original submission still resolves its own bytes.
    const seen = new Set<string>();
    return rows.flatMap((row) => {
      const evidenceId = row.image_id ?? row.artifact_id;
      if (!evidenceId || seen.has(row.client_item_id)) return [];
      seen.add(row.client_item_id);
      return [{
        clientItemId: row.client_item_id,
        evidenceId,
        repositoryScope: WorkflowEvidenceRepositoryScopeSchema.parse(row.repository_scope),
      }];
    });
  }

  private runSubmissionImageGroups(
    runId: string,
    submissions: readonly WorkflowSubmission[],
  ): WorkflowSubmissionEvidenceImages[] {
    const groups = new Map<string, WorkflowEvidenceImage[]>();
    const rows = this.db.prepare(
      `SELECT i.* FROM workflow_submission_images i
        JOIN workflow_submissions s ON s.id = i.submission_id
       WHERE s.run_id = ?
       ORDER BY i.submission_id ASC, i.ordinal ASC`,
    ).all(runId) as unknown[];
    for (const value of rows) {
      const row = parseWorkflowSubmissionImageRow(value);
      const images = groups.get(row.submission_id) ?? [];
      images.push(workflowEvidenceImageFromRow(row));
      groups.set(row.submission_id, images);
    }
    return submissions.map((submission) => ({
      submissionId: submission.id,
      images: groups.get(submission.id) ?? [],
    }));
  }

  private runSubmissionCoverageGroups(
    runId: string,
    submissions: readonly WorkflowSubmission[],
  ): WorkflowSubmissionEvidenceCoverage[] {
    const groups = new Map<string, WorkflowEvidenceCoverageClaim[]>();
    const rows = this.db.prepare(
      `SELECT c.* FROM workflow_submission_evidence_coverage c
        JOIN workflow_submissions s ON s.id = c.submission_id
       WHERE s.run_id = ?
       ORDER BY c.submission_id ASC, c.client_criterion_id ASC`,
    ).all(runId) as unknown[];
    for (const value of rows) {
      const row = parseShape(
        "workflow_submission_evidence_coverage",
        WorkflowSubmissionCoverageRowSchema,
        value,
      );
      const coverage = groups.get(row.submission_id) ?? [];
      coverage.push(submissionCoverageClaimFromRow(value));
      groups.set(row.submission_id, coverage);
    }
    return submissions.map((submission) => ({
      submissionId: submission.id,
      coverage: WorkflowEvidenceCoverageClaimsSchema.parse(groups.get(submission.id) ?? []),
    }));
  }

  submissionImageRecord(imageId: string): (WorkflowEvidenceImage & {
    submissionId: string;
    storageRelativePath: string;
  }) | null {
    const value = this.db.prepare(
      `SELECT * FROM workflow_submission_images WHERE id = ?`,
    ).get(imageId);
    if (!value) return null;
    const row = parseWorkflowSubmissionImageRow(value);
    return {
      ...workflowEvidenceImageFromRow(row),
      submissionId: row.submission_id,
      storageRelativePath: row.storage_relative_path,
    };
  }

  /**
   * The body already on disk for these exact bytes, or null to write a fresh one.
   *
   * Immutable storage is keyed by `(submissionId, stagingId)`, so the same screenshot proven
   * again in the next round used to be copied to a second path under a second name. One
   * 38,600-byte image was stored nine times that way. The bytes are content-addressed by
   * `sha256` whether or not the path says so, so an existing retained row's path IS the
   * canonical location for that digest and a second copy has nothing to add.
   *
   * Only `retained` rows answer: a pruned row's path names a body that has been deleted, and
   * reusing it would freeze a reference to nothing. The caller re-inspects the returned path
   * before trusting it, because a row is a claim about the filesystem and not the filesystem.
   */
  retainedImageStoragePathForDigest(sha256: string): string | null {
    const row = this.db.prepare(
      `SELECT storage_relative_path FROM workflow_submission_images
        WHERE sha256 = ? AND availability = 'retained'
        ORDER BY created_at ASC, id ASC LIMIT 1`,
    ).get(sha256) as { storage_relative_path: string } | undefined;
    return row?.storage_relative_path ?? null;
  }

  /**
   * True while any LIVE frozen row still names this body.
   *
   * `retained` and nothing else, matching the deletion guards. A pruned row names a body that
   * has already been given up, so counting it as a reference would keep a file no reader can
   * legitimately open - and on the capture rollback path, where this decides whether a body
   * just written can be removed, it would leave that file behind as an orphan. Bodies are
   * shared by digest now, so a pruned row from another submission genuinely can name a path a
   * live capture is working on.
   */
  imageStoragePathIsReferenced(storageRelativePath: string): boolean {
    return Boolean(this.db.prepare(
      `SELECT 1 FROM workflow_submission_images
        WHERE storage_relative_path = ? AND availability = 'retained' LIMIT 1`,
    ).get(storageRelativePath));
  }

  submissionImageStorageRecords(submissionId: string): Array<WorkflowEvidenceImage & {
    storageRelativePath: string;
  }> {
    return (this.db.prepare(
      `SELECT * FROM workflow_submission_images
        WHERE submission_id = ? ORDER BY ordinal ASC`,
    ).all(submissionId) as unknown[]).map((value) => {
      const row = parseWorkflowSubmissionImageRow(value);
      return { ...workflowEvidenceImageFromRow(row), storageRelativePath: row.storage_relative_path };
    });
  }

  getSubmission(id: string): WorkflowSubmission | null {
    const row = this.db.prepare(`SELECT * FROM workflow_submissions WHERE id = ?`).get(id);
    return row ? parseWorkflowSubmissionRow(row) : null;
  }

  expiredSubmissionReceipt(triggerKey: string): { expectedHeadSha: string | null } | undefined {
    return this.db.prepare(`SELECT expected_head_sha AS expectedHeadSha
      FROM workflow_expired_submission_receipts WHERE trigger_key = ?`).get(triggerKey) as
      { expectedHeadSha: string | null } | undefined;
  }

  submissionByTrigger(triggerKey: string): WorkflowSubmission | null {
    const row = this.db.prepare(
      `SELECT * FROM workflow_submissions WHERE trigger_key = ?`,
    ).get(triggerKey);
    return row ? parseWorkflowSubmissionRow(row) : null;
  }

  /** Recover only the identity portion of historical writing pins. */
  legacyPublicationScope(bindingId: string, runId: string) {
    const row = this.db.prepare(`SELECT draft_json FROM workflow_pull_request_drafts
      WHERE owner_key = ? AND binding_id = ? AND run_id = ?`).get(JSON.stringify([runId]), bindingId, runId);
    return row ? PullRequestPublicationScopeSchema.strip().parse(JSON.parse(String(row.draft_json))) : null;
  }

  /** Capture precedes acceptance. Require durable graph entry or a Workflow-owned
   * preflight gate for this exact submission. Attempts cover runs predating the
   * activation event. Cancellation cannot change any of these receipts. */
  acceptedExternalSubmission(bindingId: string, sourceKey: string): { runId: string; submissionId: string } | null {
    const row = this.db.prepare(`SELECT s.run_id AS runId, s.id AS submissionId
      FROM workflow_submissions s JOIN workflow_runs r ON r.id = s.run_id
      JOIN workflow_binding_claims c ON c.binding_id = r.binding_id AND c.source_key = s.trigger_key
      WHERE r.binding_id = ? AND s.trigger_key = ? AND s.round = 1 AND s.segment = 0
        AND s.status <> 'capturing' AND EXISTS (
          SELECT 1 FROM workflow_events e WHERE e.run_id = s.run_id AND e.event_kind = 'submission_captured'
            AND json_extract(e.payload_json, '$.submissionId') = s.id
            AND json_extract(e.payload_json, '$.evidenceFingerprint') = s.evidence_fingerprint
        ) AND (
          EXISTS (SELECT 1 FROM workflow_node_attempts a WHERE a.submission_id = s.id)
          OR EXISTS (SELECT 1 FROM workflow_events gate WHERE gate.run_id = s.run_id
            AND gate.event_kind IN ('external_submission_activated', 'evidence_readiness_waiting',
              'evidence_reconciliation_error', 'submission_operator_decisions_stale',
              'pull_request_draft_preflight_waiting', 'pull_request_draft_preflight_exhausted')
            AND json_extract(gate.payload_json, '$.submissionId') = s.id)
        )
      UNION ALL
      SELECT accepted_run_id, accepted_submission_id FROM workflow_expired_submission_receipts
      WHERE binding_id = ? AND trigger_key = ?
        AND accepted_run_id IS NOT NULL AND accepted_submission_id IS NOT NULL`)
      .get(bindingId, sourceKey, bindingId, sourceKey);
    return row ? { runId: String(row.runId), submissionId: String(row.submissionId) } : null;
  }

  /** Cancellation leaves an already failed submission failed. Require the
   * cancelled reservation to be the only work on this binding. */
  isSoleCancelledReservation(bindingId: string, sourceKey: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM workflow_runs r
      JOIN workflow_submissions s ON s.run_id = r.id AND s.trigger_key = r.trigger_key
      WHERE r.binding_id = ? AND r.trigger_key = ? AND r.status = 'cancelled'
        AND s.round = 1 AND s.segment = 0 AND s.status IN ('failed', 'cancelled')
        AND NOT EXISTS (SELECT 1 FROM workflow_submissions WHERE run_id = r.id AND id <> s.id)
        AND NOT EXISTS (SELECT 1 FROM workflow_runs WHERE binding_id = r.binding_id AND id <> r.id)`)
      .get(bindingId, sourceKey);
  }

  /** Every submission of one run in evidence order: repair rounds, and segments within them. */
  listSubmissions(runId: string): WorkflowSubmission[] {
    return (this.db.prepare(
      `SELECT * FROM workflow_submissions WHERE run_id = ? ORDER BY round ASC, segment ASC`,
    ).all(runId) as unknown[]).map(parseWorkflowSubmissionRow);
  }

  submissionRounds(runId: string) {
    return this.db.prepare(`SELECT id, round, segment, created_at AS createdAt
      FROM workflow_submissions WHERE run_id=? ORDER BY round, segment`)
      .all(runId) as Array<Pick<WorkflowSubmission, "id" | "round" | "segment" | "createdAt">>;
  }

  /** Every repository sibling that froze evidence from one completion boundary. */
  listSubmissionsByEvidenceGroup(evidenceGroupKey: string): WorkflowSubmission[] {
    if (!evidenceGroupKey) return [];
    return (this.db.prepare(
      `SELECT * FROM workflow_submissions
        WHERE evidence_group_key = ?
        ORDER BY created_at ASC, id ASC`,
    ).all(evidenceGroupKey) as unknown[]).map(parseWorkflowSubmissionRow);
  }

  /**
   * A running submission records activation even if its parent run has since finished.
   * Walk from bound sessions through the run and submission indexes so detached history is
   * skipped before visiting submission rows. Recovery only needs the activation's launch bound.
   */
  afterWorkOwedSessions(): Array<{ sessionId: string; submittedAt: number }> {
    return (this.db.prepare(
      `SELECT b.session_id AS sessionId, MAX(0, MAX(s.created_at)) AS submittedAt
         FROM workflow_bindings b
         CROSS JOIN workflow_runs r ON r.binding_id = b.id
         CROSS JOIN workflow_submissions s ON s.run_id = r.id
        WHERE b.session_id <> '' AND s.status = 'running'
        GROUP BY b.session_id`,
    ).all() as Array<{ sessionId: string; submittedAt: number }>).map((row) => ({ ...row }));
  }

  /**
   * The waiting submissions daemon-restart recovery can still act on, as ids: the newest
   * evidence snapshot of a run that is not terminal, when that snapshot is in `status`.
   *
   * A repair round leaves the round before it in its waiting state, and the round scrubber
   * reads that status as the round's history, so superseded and terminal-run rows stay
   * waiting forever. Delivery refuses every one of them, and loading them is what froze
   * startup: thousands of rows with megabytes of JSON each, parsed on the main thread. This
   * selects ids through the runs and the `(run_id, round, segment)` index, so neither the
   * JSON columns nor the `status` column behind them is read for a row recovery skips.
   */
  recoverableWaitingSubmissions(
    status: Extract<WorkflowSubmission["status"], "waiting_for_session" | "waiting_for_evidence_readiness">,
  ): Array<{ id: string; runId: string }> {
    return (this.db.prepare(
      `SELECT s.id AS id, s.run_id AS run_id
         FROM workflow_runs r
         JOIN workflow_submissions s ON s.id = (
           SELECT x.id FROM workflow_submissions x
            WHERE x.run_id = r.id
            ORDER BY x.round DESC, x.segment DESC LIMIT 1)
        WHERE r.status NOT IN (${WORKFLOW_RUN_TERMINAL_STATUSES.map(() => "?").join(", ")})
          AND s.status = ?
        ORDER BY s.created_at ASC, s.id ASC`,
    ).all(...WORKFLOW_RUN_TERMINAL_STATUSES, status) as Array<{ id: string; run_id: string }>).map((row) => ({ id: row.id, runId: row.run_id }));
  }

  /**
   * The submissions of one run that daemon-restart recovery must revisit, as ids in evidence
   * order: those holding an attempt still marked `running`, and, when the run is `running`
   * or holds such an attempt, those whose own status is `running`. Recovery does nothing for
   * any other submission, so it reads none of their rows.
   */
  restartRecoverySubmissionIds(runId: string, runStatus: WorkflowRun["status"]): string[] {
    const interrupted = this.db.prepare(
      `SELECT DISTINCT a.submission_id AS id
         FROM workflow_node_attempts a
         JOIN workflow_submissions s ON s.id = a.submission_id
        WHERE a.state = 'running' AND s.run_id = ?`,
    ).all(runId) as Array<{ id: string }>;
    if (runStatus !== "running" && interrupted.length === 0) return [];
    const ids = new Set(interrupted.map((row) => row.id));
    return (this.db.prepare(
      `SELECT id FROM workflow_submissions WHERE run_id = ?
        AND (status = 'running' OR id IN (${interrupted.map(() => "?").join(", ") || "NULL"}))
        ORDER BY round ASC, segment ASC`,
    ).all(runId, ...ids) as Array<{ id: string }>).map((row) => row.id);
  }

  hasUndeliveredPacket(runId: string, submissionId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM workflow_deliveries WHERE run_id=? AND submission_id=?
      AND state IN ('prepared','sending','uncertain') LIMIT 1`).get(runId, submissionId);
  }

  submissionForRepositoryProbe(id: string) {
    const row = this.db.prepare(`SELECT id, round, evidence_fingerprint, repository_probe_json
      FROM workflow_submissions INDEXED BY idx_workflow_submission_probe WHERE id=?`).get(id);
    return row ? { id: String(row.id), round: Number(row.round), evidenceFingerprint: String(row.evidence_fingerprint),
      probeEvidence: readRepositoryProbeEvidence(row.repository_probe_json) } : null;
  }

  latestSubmissionIdentity(runId: string): Pick<WorkflowSubmission, "id" | "round"> | null {
    const row = this.db.prepare(`SELECT id, round ${latestSubmissionClause}`).get(runId);
    return row ? { id: String(row.id), round: Number(row.round) } : null;
  }

  latestSubmissionMetadata(runId: string): WorkflowSubmissionMetadata | null {
    const row = this.db.prepare(`SELECT ${submissionMetadataColumns} ${latestSubmissionClause}`).get(runId);
    return row ? readSubmissionMetadata(row) : null;
  }

  getSubmissionMetadata(id: string): WorkflowSubmissionMetadata | null {
    const row = this.db.prepare(`SELECT ${submissionMetadataColumns} FROM workflow_submissions WHERE id=?`).get(id);
    return row ? readSubmissionMetadata(row) : null;
  }

  /**
   * The newest evidence snapshot of a run, ordered by `(round, segment)` and never by
   * insertion time.
   *
   * Insertion order and evidence order agree today and must not be relied on to: a
   * continuation is reserved before its evidence is captured, so a row's `created_at` says
   * when the daemon started work, not which evidence is current.
   */
  latestSubmissionForRun(runId: string): WorkflowSubmission | null {
    const row = this.db.prepare(
      `SELECT * ${latestSubmissionClause}`,
    ).get(runId);
    return row ? parseWorkflowSubmissionRow(row) : null;
  }

  /**
   * The submission a REPAIR round started with, which is always its segment zero.
   *
   * Named separately from `latestSubmissionForRun` because the two answer different
   * questions and the difference only became visible once a round could hold more than one
   * snapshot: the repair budget, the round scrubber and a resubmission all mean "the round",
   * while delivery and activation mean "the current evidence".
   */
  submissionForRepairRound(runId: string, round: number): WorkflowSubmission | null {
    return this.submissionForSegment(runId, round, 0);
  }

  /** One exact evidence snapshot, by its full `(round, segment)` identity. */
  submissionForSegment(runId: string, round: number, segment: number): WorkflowSubmission | null {
    const row = this.db.prepare(
      `SELECT * FROM workflow_submissions WHERE run_id = ? AND round = ? AND segment = ?`,
    ).get(runId, round, segment);
    return row ? parseWorkflowSubmissionRow(row) : null;
  }

  /**
   * The newest evidence snapshot. Retained as the merged spelling every existing call site
   * uses; `latestSubmissionForRun` is the same query under the name the continuation work
   * introduced, so both readings of "latest" resolve to one statement.
   */
  latestSubmission(runId: string): WorkflowSubmission | null {
    return this.latestSubmissionForRun(runId);
  }

  /** Callers that require a live submission also reject a previously expired identity. */
  createInitialSubmission(
    run: WorkflowRunInsert,
    submission: Omit<WorkflowRootSubmissionInsert, "runId" | "round">,
    stageEvidence?: () => void,
  ): { run: WorkflowRun; submission: WorkflowSubmission; idempotent: boolean } {
    const result = this.reserveInitialSubmission(run, submission, stageEvidence);
    if ("expired" in result) throw new Error("The submission's workflow history has expired");
    return result;
  }

  /** Snapshot the current binding inside both run-creation transactions, never on replay or repair. */
  private applyCheckDefaults(runId: string, bindingId: string, now: number): void {
    if (!featureEnabled(WORKFLOW_CHECK_CONTROLS_FLAG_ID)) return;
    const defaults = this.getBinding(bindingId)?.defaultDisabledNodeIds;
    if (!defaults?.length) return;
    this.setRunDisabledNodes(runId, defaults, defaults.map(nodeId => ({
      kind: "node_disabled", payload: { nodeId, source: "binding_default", bindingId },
    })), now);
  }

  /** Freeze the entire manual fan-out before publishing any of its runs. */
  reserveManualSubmissionGroup(
    requests: { run: WorkflowRunInsert; submission: Omit<WorkflowRootSubmissionInsert, "runId" | "round"> }[],
    stageEvidence?: () => void,
  ) {
    return transaction(this.db, () => requests.map(({ run, submission }) => {
      const binding = run.binding;
      const active = this.activeRunForBinding(binding.id);
      if (active) return { binding, active };
      const reservation = this.reserveInitialSubmission(run, submission, stageEvidence);
      if (!("expired" in reservation) && !reservation.idempotent) stageEvidence = undefined;
      return { binding, reservation };
    }));
  }

  reserveInitialSubmission(
    run: WorkflowRunInsert,
    submission: Omit<WorkflowRootSubmissionInsert, "runId" | "round">,
    stageEvidence?: () => void,
  ): { run: WorkflowRun; submission: WorkflowSubmission; idempotent: boolean }
    | { expired: true; expectedHeadSha: string | null } {
    return transaction(this.db, () => {
      const existing = this.submissionByTrigger(submission.triggerKey);
      if (existing) {
        const existingRun = this.getRun(existing.runId);
        if (!existingRun) throw new Error(`Workflow run ${existing.runId} is missing`);
        return { run: existingRun, submission: existing, idempotent: true };
      }
      const receipt = this.expiredSubmissionReceipt(submission.triggerKey);
      if (receipt) return { expired: true, expectedHeadSha: receipt.expectedHeadSha };
      // Only a new submission reserves fresh evidence. Stage it inside the same
      // transaction so an unsuccessful reservation cannot change the tray.
      stageEvidence?.();
      const provenance = intentProvenanceJson(run.id, run.intent, run.now);
      this.db.prepare(
        `INSERT INTO workflow_runs (
           id, binding_id, workflow_version_id, status, current_phase, max_repair_rounds,
           trigger_source, trigger_key, inspector_pr_key, inspector_head_sha,
           gate_state_json, started_at, updated_at, completed_at, intent_json,
           intent_provenance_json
         ) VALUES (?, ?, ?, 'capturing', 'capturing', ?, ?, ?, NULL, NULL, NULL, ?, ?, NULL, ?, ?)`,
      ).run(
        run.id,
        run.binding.id,
        run.binding.workflowVersionId,
        run.binding.maxRepairRounds,
        run.triggerSource,
        run.triggerKey,
        run.now,
        run.now,
        frozenIntentJson(run.id, run.intent),
        provenance.json,
      );
      this.announceIntentProvenance(run.id, provenance.provenance);
      this.applyCheckDefaults(run.id, run.binding.id, run.now);
      this.insertSubmissionInTransaction({
        ...submission,
        runId: run.id,
        round: 1,
        origin: { kind: "root" },
      });
      if (run.externalExpectation) {
        // Transfer recovery to the reservation in the same transaction as its creation.
        this.db.prepare("UPDATE workflow_binding_claims SET pre_reservation_refusal = '' WHERE binding_id = ?")
          .run(run.binding.id);
        this.appendEvent(run.id, "external_expectation_pinned", {
          expectedHeadSha: run.externalExpectation.expectedHeadSha,
          requireCleanWorktree: run.externalExpectation.requireCleanWorktree,
        }, run.now);
      }
      this.appendEvent(run.id, "run_created", {
        submissionId: submission.id,
        triggerKey: submission.triggerKey,
        round: 1,
      }, run.now);
      return {
        run: this.mustRun(run.id),
        submission: this.mustSubmission(submission.id),
        idempotent: false,
      };
    });
  }

  createRepairSubmission(
    input: WorkflowRootSubmissionInsert & { allowUnchanged?: boolean },
  ): { run: WorkflowRun; submission: WorkflowSubmission; idempotent: boolean } {
    return transaction(this.db, () => {
      const existing = this.submissionByTrigger(input.triggerKey);
      if (existing) {
        return { run: this.mustRun(existing.runId), submission: existing, idempotent: true };
      }
      const run = this.mustRun(input.runId);
      if (this.currentRoundReattachment(run.id) || run.currentPhase === "reattached_resubmit_required") {
        if (input.triggerSource !== "manual") throw new Error("Reattached workflows require an explicit fresh review");
        this.beginFreshReview(run.id, input.round, "reattach");
      }
      const freshPublishedReview = workflowInspectorGateNeedsFreshReview(inspectorGateState(run));
      this.insertSubmissionInTransaction({ ...input, origin: { kind: "root" } });
      assertRunLifecycle(input.runId, "capturing", "capturing", null);
      const updated = this.db.prepare(
        `UPDATE workflow_runs
            SET status = 'capturing', current_phase = 'capturing', gate_state_json = NULL,
                updated_at = ?, completed_at = NULL
          WHERE id = ? AND status NOT IN ('completed', 'cancelled', 'failed')`,
      ).run(input.now, input.runId);
      if (Number(updated.changes) !== 1) {
        throw new Error(`Workflow run ${input.runId} is terminal`);
      }
      this.appendEvent(input.runId, "submission_created", {
        submissionId: input.id,
        triggerKey: input.triggerKey,
        round: input.round,
        ...(freshPublishedReview ? { freshPublishedReview: true } : {}),
        ...(input.allowUnchanged ? { allowUnchanged: true } : {}),
      }, input.now);
      return {
        run: this.mustRun(input.runId),
        submission: this.mustSubmission(input.id),
        idempotent: false,
      };
    });
  }

  /** Validate publication and operator answers under the same write lock that spends the shared cycle. */
  claimForemanCompletions(
    inputs: ForemanCompletionStoreInput[],
    remainingMs = PUBLICATION_REVISION_BUDGET_MS,
    verifyOperatorAnswers?: () => void,
  ): ForemanCompletionStoreResult[] {
    return transaction(this.db, () => {
      let verifyNewClaim = verifyOperatorAnswers;
      const reservations: ForemanCompletionStoreResult[] = [];
      const deadline = performance.now() + remainingMs;
      const matches = (input: ForemanCompletionStoreInput) => performance.now() < deadline
        && input.publicationComparison?.stillMatches(deadline) === true && performance.now() < deadline;
      for (const input of inputs) {
        if (input.expectedLatestRunId !== undefined
          && (this.latestRunForBinding(input.binding.id)?.id ?? null) !== input.expectedLatestRunId) {
          throw new Error("Workflow publication changed during completion comparison");
        }
      }
      // Collect a common snapshot before spending any pin. Both passes share what remains
      // of the original budget. A slow checkout cannot start another full-budget Git read.
      const eligible = inputs.length > 1 ? new Set(inputs.filter(matches)) : null;
      const stillEligible = (input: ForemanCompletionStoreInput) => {
        if (matches(input)) return true;
        if (performance.now() < deadline) throw new Error("Workflow checkout changed during shared completion claim");
        return false;
      };
      if (eligible) {
        for (const input of [...eligible].reverse()) {
          // The primary's final comparison runs at the write, after the continuation
          // and intent guards. It is the only checkout that can own a CI handoff.
          if (input !== inputs[0] && !stillEligible(input)) eligible.delete(input);
        }
      }
      for (const input of inputs) {
        const reuse = eligible ? () => eligible.has(input) && (input !== inputs[0] || stillEligible(input)) : undefined;
        const stored = this.claimForemanCompletion(input, reuse, deadline, () => {
          verifyNewClaim?.();
          verifyNewClaim = undefined;
        });
        if (!stored.result.claimed) {
          if (reservations.length) throw new Error("A sibling repository refused the shared Foreman completion");
          return [stored];
        }
        reservations.push(stored);
      }
      return reservations;
    });
  }

  /**
   * Claim one Foreman proof and retire its matching once-only guard atomically.
   * The manager selects the already-bound workflow; this transaction never creates a binding.
   * A worker's expected plan ownership can only reject that selection, never replace it.
   */
  claimForemanCompletion(
    input: ForemanCompletionStoreInput,
    reusePublication?: () => boolean,
    deadline = performance.now() + PUBLICATION_REVISION_BUDGET_MS,
    verifyOperatorAnswers?: () => void,
  ): ForemanCompletionStoreResult {
    return transaction(this.db, () => {
      const binding = input.binding;
      const noteKey = binding.noteKey;
      // The manager's read cannot authorize a later write. Check the active conversation
      // binding under the same write lock as run creation and completion consumption.
      // Secondary repo bindings derive from this anchor and share its verified ownership.
      const expected = input.expectedPlanPublication;
      if (expected) {
        const anchor = this.activeBindingForNote(noteKey);
        if (expected.owner !== "workflow" || !anchor ||
          anchor.id !== expected.bindingId ||
          anchor.workflowVersionId !== expected.workflowVersionId ||
          anchor.triggerMode !== expected.triggerMode) {
          throw new Error("Foreman plan publication ownership is no longer current");
        }
      }
      const triggerKey = `foreman:${binding.id}:${input.completionKind}:${input.marker}`;
      const expectedIntent = input.expectedIntent;
      const currentIntent = expectedIntent || input.completionKind === "prompted"
        ? this.db.prepare(
            `SELECT objective, objective_version, prompt_revision,
                    resolved_prompt_revision, relationship
               FROM session_goals WHERE note_key = ?`,
          ).get(noteKey) as {
            objective: string | null;
            objective_version: number;
            prompt_revision: number;
            resolved_prompt_revision: number;
            relationship: string | null;
          } | undefined
        : undefined;

      const duplicateEvent = this.db.prepare(
        `SELECT run_id, payload_json FROM workflow_events
          WHERE event_kind = 'workflow_completion_claimed'
            AND json_extract(payload_json, '$.triggerKey') = ?
          ORDER BY id ASC LIMIT 1`,
      ).get(triggerKey) as { run_id: string; payload_json: string } | undefined;
      if (duplicateEvent) {
        const run = this.mustRun(duplicateEvent.run_id);
        const submission = this.submissionByTrigger(triggerKey);
        return {
          result: {
            claimed: true,
            runId: run.id,
            submissionId: submission?.id ?? null,
            state: "already_claimed",
          },
          binding,
          run,
          submission,
          created: false,
          previousFingerprint: undefined,
        };
      }

      verifyOperatorAnswers?.();
      if (input.continuationStillMatches && !input.continuationStillMatches(deadline)) {
        throw new Error("Continuation evidence changed before handoff");
      }
      if (input.completionKind === "prompted" && !expectedIntent) {
        throw new Error("Foreman prompted completion has no intent guard");
      }
      if (input.completionKind === "prompted" && !input.expectedWorkCycle) {
        throw new Error("Foreman prompted completion has no work-cycle guard");
      }
      if (
        expectedIntent &&
        (
          !currentIntent ||
          currentIntent.objective?.trim() !== expectedIntent.objective ||
          currentIntent.objective_version !== expectedIntent.objectiveVersion ||
          currentIntent.prompt_revision !== expectedIntent.promptRevision ||
          currentIntent.resolved_prompt_revision !== expectedIntent.promptRevision ||
          !currentIntent.relationship ||
          currentIntent.relationship === "unclear" ||
          expectedIntent.episodeKey !==
            `intent:${currentIntent.objective_version}:${currentIntent.prompt_revision}`
        )
      ) {
        throw new Error("Foreman completion intent is no longer current");
      }
      let run = this.activeRunForBinding(binding.id);
      if (run?.status === "waiting_for_session" && run.currentPhase === "pull_request_draft_preflight") {
        throw new Error("Resume the retired PR draft wait by resubmitting the same round from Runs.");
      }
      let submission: WorkflowSubmission | null = null;
      let state: Exclude<
        import("@shared/workflow.ts").WorkflowCompletionClaimResult,
        { claimed: false }
      >["state"] = "blocked";
      let created = false;
      let previousFingerprint: string | undefined;

      let completedPrLatch = input.completedPullRequestLatch;
      if (completedPrLatch) {
        if (run || this.completedPullRequestRun(binding.id)?.run.id !== completedPrLatch.runId) {
          throw new Error("Workflow publication changed during completion comparison");
        }
        if (completedPrLatch.requireSameIntent) {
          const latched = this.mustRun(completedPrLatch.runId);
          if (latched.intent?.sourceNoteKey !== noteKey
            || latched.intent.fingerprint !== workflowRunIntentFingerprint(input.intent)) {
            completedPrLatch = undefined;
          }
        }
      }

      let comparison = completedPrLatch ? undefined : input.publicationComparison;
      let pendingCi = null;
      let publicationReadback = null;
      if (comparison) {
        const latest = this.latestRunForBinding(binding.id);
        if (run || latest?.id !== comparison.runId || latest.status !== "completed") {
          throw new Error("Workflow publication changed during completion comparison");
        }
        // The manager froze the current ask after the async checkout probe. This also
        // catches new human decisions that did not advance the Goal's prompt revision.
        if (latest.evidencePrunedAt !== null || latest.intent?.sourceNoteKey !== noteKey
          || publicationIntentFingerprint(latest.intent, input.excludedDecisions) !== workflowRunIntentFingerprint(input.intent)) {
          comparison = undefined;
        }
      }
      if (completedPrLatch) {
        this.db.prepare(
          `UPDATE workflow_runs SET publication_handoff_generation = NULL
            WHERE id = ? AND publication_handoff_generation IS NOT NULL`,
        ).run(completedPrLatch.runId);
        run = this.mustRun(completedPrLatch.runId);
        state = "already_claimed";
      } else if (comparison && (reusePublication?.() ?? (performance.now() < deadline
        && comparison.stillMatches(deadline) && performance.now() < deadline))) {
        // Spend the optional CI handoff once. Each prompted claim still consumes its
        // own generation below, including after the CI window has closed.
        if (comparison.handoffDue) {
          const generation = input.expectedWorkCycle!.generation;
          pendingCi = comparison.pendingCi?.() ?? null;
          const spent = this.db.prepare(
            `UPDATE workflow_runs AS r SET publication_handoff_generation = NULL, publication_ci_generation = ?
              WHERE id = ? AND ${publicationHandoffDueSql("$generation", "current")}`,
          ).run({ $generation: generation }, pendingCi ? generation + 1 : null, comparison.runId);
          if (!spent.changes) throw new Error("Workflow publication handoff is no longer current");
        }
        publicationReadback = comparison.readback ?? null;
        run = this.mustRun(comparison.runId);
        state = "already_claimed";
      } else if (!run) {
        const provenance = intentProvenanceJson(input.runId, input.intent, input.now);
        this.db.prepare(
          `INSERT INTO workflow_runs (
             id, binding_id, workflow_version_id, status, current_phase, max_repair_rounds,
             trigger_source, trigger_key, inspector_pr_key, inspector_head_sha,
             gate_state_json, started_at, updated_at, completed_at, intent_json,
             intent_provenance_json
           ) VALUES (?, ?, ?, 'capturing', 'capturing', ?, ?, ?, NULL, NULL, NULL, ?, ?, NULL, ?, ?)`,
        ).run(
          input.runId,
          binding.id,
          binding.workflowVersionId,
          binding.maxRepairRounds,
          "foreman" satisfies WorkflowTriggerSource,
          triggerKey,
          input.now,
          input.now,
          frozenIntentJson(input.runId, input.intent),
          provenance.json,
        );
        this.announceIntentProvenance(input.runId, provenance.provenance);
        this.applyCheckDefaults(input.runId, binding.id, input.now);
        this.insertSubmissionInTransaction({
          id: input.submissionId,
          runId: input.runId,
          round: 1,
          origin: { kind: "root" },
          triggerSource: "foreman",
          triggerKey,
          evidenceGroupKey: input.evidenceGroupKey,
          context: {},
          evidence: {},
          now: input.now,
        });
        run = this.mustRun(input.runId);
        submission = this.mustSubmission(input.submissionId);
        state = "started";
        created = true;
      } else if (run.status === "waiting_for_session" && run.currentPhase !== "reattached_resubmit_required"
          && !this.currentRoundReattachment(run.id)) {
        const latest = this.latestSubmission(run.id);
        if (latest && latest.round <= run.maxRepairRounds) {
          previousFingerprint = latest.evidenceFingerprint;
          const repair = this.createRepairSubmission({
            id: input.submissionId,
            runId: run.id,
            round: latest.round + 1,
            triggerSource: "foreman",
            triggerKey,
            evidenceGroupKey: input.evidenceGroupKey,
            context: {},
            evidence: {},
            now: input.now,
          });
          run = repair.run;
          submission = repair.submission;
          state = "resubmitted";
          created = true;
        } else {
          this.blockForRoundLimit(run, input.now);
          run = this.mustRun(run.id);
        }
      } else if (run.status === "capturing" || run.status === "running") {
        submission = this.latestSubmission(run.id);
        state = "already_claimed";
      } else {
        this.appendEvent(run.id, "workflow_completion_blocked", {
          triggerKey,
          completionKind: input.completionKind,
          marker: input.marker,
          runStatus: run.status,
          phase: run.currentPhase,
        }, input.now);
      }

      // Consuming the guard stays inside this transaction: a later failure rolls it back, so
      // a rejected or stale claim never spends the boundary. A sibling repository's claim on
      // the same turn passes `retireGuard: false` - the boundary was already spent by the
      // first, and this claim is that same proof offered to another repository's review.
      if (input.retireGuard !== false) {
        const retired = input.completionKind === "drain"
          ? this.retireDrainGuard(binding.noteKey, `workflow:${run.id}`, input.now)
          : this.consumePromptedGuard(
              binding.noteKey,
              input.guardCwd === undefined ? binding.sessionCwd : input.guardCwd,
              input.expectedWorkCycle!,
              input.expectedIntent!.episodeKey,
              input.summary,
              input.now,
            );
        if (!retired) {
          throw new Error(`Foreman ${input.completionKind} completion guard is no longer armed`);
        }
      }
      this.appendEvent(run.id, "workflow_completion_claimed", {
        triggerKey,
        completionKind: input.completionKind,
        marker: input.marker,
        ...(pendingCi ? { pendingCi } : {}),
        ...(publicationReadback ? { publicationReadback } : {}),
        ...(completedPrLatch ? { completedPullRequestLatch: { prKey: completedPrLatch.prKey, prUrl: completedPrLatch.prUrl } } : {}),
        summary: input.summary,
        evidenceFingerprint: input.evidenceFingerprint,
        expectedWorkCycle: input.expectedWorkCycle,
        state,
        submissionId: submission?.id ?? null,
      }, input.now);
      return {
        result: {
          claimed: true,
          runId: run.id,
          submissionId: submission?.id ?? null,
          state,
        },
        binding,
        run,
        submission,
        created,
        previousFingerprint,
      };
    });
  }

  updateSubmissionCapture(
    id: string,
    input: SubmissionCapture & { status?: WorkflowSubmission["status"] },
    now = Date.now(),
  ): WorkflowSubmission {
    const current = this.mustSubmission(id);
    this.db.prepare(
      `UPDATE workflow_submissions
          SET context_json = ?, repository_probe_json = ?, evidence_json = ?, evidence_fingerprint = ?,
              repository_fingerprint = ?, readiness_json = ?, status = ?, updated_at = ?
        WHERE id = ?`,
    ).run(
      JSON.stringify(input.context),
      JSON.stringify(repositoryProbeEvidence(input.context)),
      JSON.stringify(input.evidence),
      input.fingerprint ?? current.evidenceFingerprint,
      input.repositoryFingerprint ?? current.repositoryFingerprint ?? null,
      (input.readiness === undefined ? current.readiness : input.readiness) === null
        ? null
        : JSON.stringify(input.readiness === undefined ? current.readiness : input.readiness),
      input.status ?? current.status,
      now,
      id,
    );
    return this.mustSubmission(id);
  }

  /**
   * What a delivery leaves in `gate_state_json` when it lands on a run.
   *
   * A delivery does not author a lifecycle state; it confirms a packet and leaves the run in
   * whatever state that packet created. Two kinds record themselves. The rest used to write
   * the row's existing payload back verbatim, and that was the hole: when the delivery also
   * MOVES the phase, the old phase's note travels into a phase with no business holding it -
   * an `evidence_readiness` run left carrying a delivery blob, a `session_action` run left
   * carrying a block's `code` and `detail`.
   *
   * So the note is carried only while the phase stands still. When the phase moves, the only
   * thing that rides across is the GitHub Inspector gate, which is sticky by nature: it
   * belongs to the run rather than to any one phase, and dropping it is the destructive bug
   * this model was built to fix.
   */
  private deliveryCarriedDetail(
    run: WorkflowRun,
    nextPhase: string,
    own: { [key: string]: WorkflowJson } | null,
  ): WorkflowJson | null {
    // THE GATE RIDES ON EVERY BRANCH. Two delivery kinds record a detail of their own, and
    // returning it bare would drop the gate for exactly the reason the round-limit block used
    // to - a payload that had something of its own to say overwrote the one thing that was
    // never the phase's to hold. Uniform here because the invariant is uniform, and free:
    // `withInspectorGate` returns the detail untouched when there is no gate, which is every
    // ordinary delivery.
    const gate = workflowInspectorGate(runLifecycleRecord(run));
    if (own !== null) return withInspectorGate(own, gate);
    // Standing still, the run's existing payload is still this phase's own.
    if (nextPhase === run.currentPhase) return run.gateState;
    if (nextPhase === "image_evidence_capture" || nextPhase === "pull_request_draft_capture") {
      const latest = this.latestSubmission(run.id);
      const failure = latest ? this.evidencePreparationFailure(latest.id) : null;
      if (failure) return withInspectorGate(failure, gate);
    }
    if (nextPhase === "pull_request_draft_preflight") {
      const latest = this.latestSubmission(run.id);
      const waiting = latest ? this.pullRequestDraftPreflightWaitingDetail(run.id, latest.id) : null;
      if (waiting) return withInspectorGate(waiting, gate);
    }
    // Moving, the note belongs to the phase being left; only the gate crosses.
    return (gate as unknown as WorkflowJson | null);
  }

  /** A driver can finish after reattachment, even to the very same session.
   * Keep its receipt without changing the new review or rearming Foreman. */
  deliveryInCurrentReview(delivery: WorkflowDelivery): boolean {
    return !!this.db.prepare(`SELECT 1 FROM workflow_submissions s JOIN workflow_runs r ON r.id=s.run_id
      WHERE s.id=? AND r.id=? AND s.round>=r.review_start_round
        AND r.current_phase<>'reattached_resubmit_required'`).get(delivery.submissionId, delivery.runId);
  }

  /** Only a delivery applied to the current review may rearm completion. */
  private applyDeliveredRunState(run: WorkflowRun, delivery: WorkflowDelivery,
    detail: { [key: string]: WorkflowJson } | null, now: number): boolean {
    if (delivery.kind === "session_action"
        && (!delivery.nodeAttemptId || this.getAttempt(delivery.nodeAttemptId)?.state !== "waiting")) return false;
    if (delivery.kind === "persona_feedback") {
      // A delayed packet still gets its delivery receipt. Only the current submission
      // can park the run, and reattachment requires a new round on the current checkout.
      if (delivery.submissionId !== this.latestSubmissionIdentity(run.id)?.id
          || run.currentPhase === "reattached_resubmit_required") return false;
      // Older daemons could overwrite the phase with persona_feedback. Restore
      // the durable reattachment requirement before discarding the old receipt.
      const reattachment = this.currentRoundReattachment(run.id);
      if (reattachment) {
        this.setRunState(run.id, "waiting_for_session", "reattached_resubmit_required",
          withInspectorGate(reattachment, inspectorGateState(run)), now);
        return false;
      }
    }
    if (!this.deliveryInCurrentReview(delivery)) return false;
    const version = delivery.kind === "inspector_feedback" ? this.getWorkflowVersionById(run.workflowVersionId) : null;
    const inspectorOnly = workflowInspectorOnlyRepair(version?.completionPolicy, inspectorGateState(run));
    const status = DELIVERY_RUN_STATUS[delivery.kind]
      ?? (delivery.kind === "inspector_feedback" && inspectorOnly ? "waiting_for_new_head" : "waiting_for_session");
    const phase = DELIVERY_RUN_PHASE[delivery.kind] ?? run.currentPhase;
    this.setRunStateCarryingPhase(run.id, status, phase, this.deliveryCarriedDetail(run, phase, detail), now);
    return true;
  }

  /**
   * Freeze one run's canonical acceptance criteria, the first writer winning.
   *
   * Compare-and-set on `IS NULL` rather than a plain UPDATE, and the returned value is what
   * the row HOLDS rather than what was offered. Two submissions of one run can be in capture
   * at once - a sibling repository's, a resumed one, a session-action continuation - and a
   * last-writer-wins update would let the second overwrite criteria the first has already
   * reviewed against, which is drift with extra steps. The loser adopts the winner's set and
   * reviews against the same target, which is the entire point of compacting once.
   *
   * Validated on write for the reason `frozenIntentJson` is: criteria that store fine and
   * fail to parse would silently return every later submission to per-submission compaction.
   */
  freezeRunCriteria(
    id: string,
    criteria: WorkflowRunCriteria,
    /** The intent basis the criteria were compacted from (`getRunForRound`); its newest when absent. */
    adoptionSequence?: number,
  ): WorkflowRunCriteria | null {
    const payload = durableRunJson(
      id,
      "run_criteria_json",
      WorkflowRunCriteriaSchema.parse(criteria),
    );
    return transaction(this.db, () => {
      /*
       * Refuse a foreign write, rather than leaving the read to discover it.
       *
       * The read-side comparison catches criteria distilled from another ask, but catching it
       * there is a poor second best: the column is write-once, so a bad write cannot be
       * repaired through this path afterwards, and the run stays unreadable for good. The
       * cheapest moment to say no is before the UPDATE.
       *
       * Only a run with READABLE frozen intent may receive criteria at all. A legacy run has
       * no ask to distil them from and would become the mixed row `readRunIntent` refuses; a
       * run whose ask cannot be read has no basis to check them against.
       */
      const run = adoptionSequence === undefined ? this.getRun(id) : this.getRunAtBasis(id, adoptionSequence);
      if (!run || run.intentState !== "frozen" || !run.intent) {
        throw new WorkflowRowError(
          "workflow_runs",
          id,
          "run criteria may only be frozen onto a run whose intent is readable and frozen",
        );
      }
      if (run.intent.fingerprint !== criteria.intentFingerprint) {
        throw new WorkflowRowError(
          "workflow_runs",
          id,
          "run_criteria_json: criteria were distilled from different intent than this run froze",
        );
      }
      // Criteria belong to the intent basis they were compacted from, under the same
      // compare-and-set: an adoption's own row, or the creation column for a round that began
      // before any adoption. A round keeps them even when a newer intent was applied meanwhile.
      if (run.intentAdoption) {
        this.db.prepare(
          `UPDATE workflow_run_intent_adoptions SET criteria_json = ?
            WHERE run_id = ? AND sequence = ? AND criteria_json IS NULL`,
        ).run(payload, id, run.intentAdoption.sequence);
      } else {
        this.db.prepare(
          `UPDATE workflow_runs SET run_criteria_json = ?
            WHERE id = ? AND run_criteria_json IS NULL`,
        ).run(payload, id);
      }
      return (adoptionSequence === undefined ? this.getRun(id) : this.getRunAtBasis(id, adoptionSequence))?.criteria ?? null;
    });
  }

  /** Add timing metadata once; frozen wording, ids, intent and past submissions never change. */
  freezeRunCriterionFulfillment(input: {
    runId: string;
    source: WorkflowRunCriteria;
    classifications: Array<{ criterionId: string; fulfilledByAction: "pull_request" | null }>;
    submissionId: string;
    now: number;
    /** The intent basis the criteria belong to; the run's newest when absent. */
    adoptionSequence?: number;
  }): WorkflowRunCriteria | null {
    return transaction(this.db, () => {
      const run = input.adoptionSequence === undefined
        ? this.getRun(input.runId) : this.getRunAtBasis(input.runId, input.adoptionSequence);
      if (!run?.criteria || run.intentState !== "frozen") return null;
      const stable = (criteria: WorkflowRunCriteria) => ({ ...criteria,
        canonicalCriteria: criteria.canonicalCriteria.map(({ fulfilledByAction: _timing, ...criterion }) => criterion),
      });
      if (!isDeepStrictEqual(stable(run.criteria), stable(input.source))) {
        throw new Error("Criterion fulfillment source does not match this run's frozen criteria");
      }
      const missing = input.source.canonicalCriteria.filter((criterion) => criterion.fulfilledByAction === undefined);
      const assignments = new Map(input.classifications.map((item) => [item.criterionId, item.fulfilledByAction]));
      if (assignments.size !== missing.length || input.classifications.length !== missing.length
          || missing.some((criterion) => !assignments.has(criterion.id))
          || run.criteria.canonicalCriteria.some((criterion) => criterion.fulfilledByAction === undefined && !assignments.has(criterion.id))) {
        throw new Error("Criterion fulfillment must classify exactly the unclassified frozen criteria");
      }
      if (run.criteria.canonicalCriteria.every((criterion) => criterion.fulfilledByAction !== undefined)) return run.criteria;
      const criteria = WorkflowRunCriteriaSchema.parse({ ...run.criteria,
        canonicalCriteria: run.criteria.canonicalCriteria.map((criterion) => criterion.fulfilledByAction !== undefined
          ? criterion : { ...criterion, fulfilledByAction: assignments.get(criterion.id) }),
      });
      const payload = durableRunJson(run.id, "run_criteria_json", criteria);
      if (run.intentAdoption) {
        this.db.prepare("UPDATE workflow_run_intent_adoptions SET criteria_json = ? WHERE run_id = ? AND sequence = ?")
          .run(payload, run.id, run.intentAdoption.sequence);
      } else {
        this.db.prepare("UPDATE workflow_runs SET run_criteria_json = ? WHERE id = ?").run(payload, run.id);
      }
      this.appendEvent(run.id, "criterion_fulfillment_classified", {
        submissionId: input.submissionId,
        classifications: input.classifications,
      }, input.now);
      return criteria;
    });
  }

  /** A rejected reservation can settle after another action has already moved the run. */
  recordPreparationResumptionFailure(id: string, expectedPhase: string, message: string, now: number): boolean {
    return transaction(this.db, () => {
      const recorded = this.mutate(() => {
        const gate = { error: `Evidence preparation recovery could not reserve its next attempt: ${message}` };
        return this.writeRunState(id, "blocked", "capture_error", gate, now, expectedPhase);
      }, changed => changed ? { kind: "run", id, now } : null);
      if (recorded) this.appendEvent(id, "evidence_preparation_resumption_failed", { error: message }, now);
      return recorded;
    });
  }

  /**
   * Move a run to a phase THIS BUILD DECLARES.
   *
   * `currentPhase` is the registry's literal union rather than `string`, and that is the type
   * half of the fix: the registry decides which phases are executable, so a writer that
   * invents one would produce a run nothing can act on. Taking the union means that mistake
   * is a compile error at the call site instead of a state discovered in production. The
   * persisted COLUMN stays free text - see `setRunStateCarryingPhase` for the two kinds of
   * writer that legitimately need it.
   */
  setRunState(
    id: string,
    status: WorkflowRun["status"],
    currentPhase: WorkflowRunPhase,
    gateState: WorkflowJson | null = null,
    now = Date.now(),
  ): WorkflowRun {
    return this.setRunStateCarryingPhase(id, status, currentPhase, gateState, now);
  }

  /**
   * The compatibility write: a phase this build may not declare.
   *
   * Exactly two kinds of caller, and both are about a phase this build did not choose. A
   * FREE-FORM reason code, where `cancelRun` writes whatever an operator or a caller named -
   * `cancelled:<requestId>` is the live example. And a CARRY-FORWARD, where a delivery lands
   * on a run whose phase is not this delivery's business to change, so whatever the row
   * already said is written back unchanged, including a phase from a newer daemon.
   *
   * Named rather than reached by widening `setRunState`, so the ordinary writer keeps its
   * typed door and these two say out loud that they are not naming a lifecycle state. The
   * lifecycle validation below applies identically either way: the compatibility path relaxes
   * what may be SPELLED, never what may be persisted as a coherent state.
   */
  setRunStateCarryingPhase(
    id: string,
    status: WorkflowRun["status"],
    currentPhase: string,
    gateState: WorkflowJson | null = null,
    now = Date.now(),
  ): WorkflowRun {
    return this.mutate(() => {
      this.writeRunState(id, status, currentPhase, gateState, now);
      return this.mustRun(id);

    }, () => ({ kind: "run", id, now }));
  }

  private writeRunState(
    id: string, status: WorkflowRun["status"], phase: string, gate: WorkflowJson | null, now: number,
    expectedBlockedPhase?: string,
  ): boolean {
    assertRunLifecycle(id, status, phase, gate);
    const terminal = ["completed", "cancelled", "failed"].includes(status);
    const guard = expectedBlockedPhase === undefined ? "" : " AND status='blocked' AND current_phase=?";
    const result = this.db.prepare(
      `UPDATE workflow_runs
          SET status = ?, current_phase = ?, gate_state_json = ?, updated_at = ?,
              publication_handoff_generation = CASE WHEN ? THEN ${completionGenerationSql} END,
              completed_at = CASE WHEN ? THEN COALESCE(completed_at, ?) ELSE NULL END
        WHERE id = ? AND status NOT IN ('completed', 'cancelled', 'failed')${guard}`,
    ).run(status, phase, gate === null ? null : JSON.stringify(gate), now, status === "completed" ? 1 : 0,
      terminal ? 1 : 0, now, id, ...(expectedBlockedPhase === undefined ? [] : [expectedBlockedPhase]));
    return Number(result.changes) === 1;
  }

  blockForJudgeRepairLimit(run: WorkflowRun, nodeId: string, persona: string, maxRounds: number, now: number): void {
    this.setRunState(run.id, "blocked", "judge_repair_limit",
      withInspectorGate({ nodeId, persona, maxRounds }, inspectorGateState(run)), now);
  }

  /**
   * Stop a run that has no repair round left to spend, remembering what it was doing.
   *
   * The one writer of the `round_limit` block, and it exists because there were five of
   * them. Each spelled the same two-field payload by hand, which was harmless while the
   * payload was only the budget and stopped being harmless the moment a grant needed to
   * know the phase the run had been parked in - a fact four of the five call sites had in
   * hand and none of them wrote down. Routing them through here is what makes
   * `workflowRoundLimitParkedPhase` answerable at all.
   *
   * THE GATE RIDES THROUGH THE BLOCK, and that is the second fact this helper owns. The
   * budget and the GitHub Inspector gate are independent things sharing one column, and this
   * writer used to overwrite the column with the budget alone - so a run parked in
   * `pr_handoff` that spent its last round lost the pull request it was gated on, the moment
   * it stopped. Nothing could give it back: the gate context is not derivable from anything
   * else the run stores, `evaluateInspectorGate` skipped the run for want of a gate, and the
   * grant that raises the budget had nothing to restore it to. Carrying it under the reserved
   * key means a spent run still knows which review it is waiting on, and it is why the
   * GitHub Inspector gate's own round-limit block can now come through here too rather than
   * writing the gate by hand and losing the budget the other way round.
   *
   * Re-blocking preserves the FIRST recorded phase. A run that blocked, was granted rounds,
   * resumed and blocked again would otherwise record `round_limit` as the phase it was
   * parked in, and a second grant would restore it into the very phase it is trying to
   * leave.
   */
  blockForRoundLimit(run: WorkflowRunMetadata, now = Date.now()): WorkflowRun {
    const lifecycle = runLifecycleRecord(run);
    const parkedPhase = workflowRoundLimitParkedPhase(lifecycle)
      ?? ((WORKFLOW_RUN_SPENT_PHASES as readonly string[]).includes(run.currentPhase)
        ? null
        : run.currentPhase);
    const failure = parkedPhase === "capture_error" ? workflowCaptureFailure(lifecycle) : null;
    return this.setRunState(run.id, "blocked", "round_limit", withInspectorGate({
      maxRepairRounds: run.maxRepairRounds,
      ...(parkedPhase ? { parkedPhase } : {}),
      ...(failure && isRetryableRepositoryCaptureCode(failure.code) ? { captureFailure: { code: failure.code, error: failure.error } } : {}),
    }, inspectorGateState(run)), now);
  }

  /**
   * Block a parked run whose automatic resumption kept failing - eight times in a row for the
   * same reason (`rule: "identical"`) or 32 times in a row for any reasons (`rule:
   * "consecutive"`) - and record the block, naming the rule, in ONE transaction: a run is
   * never blocked without the `resumption_blocked` entry that explains it, and an entry is
   * never written for a block that did not happen.
   *
   * Compare-and-set on `waiting_for_session`. A human resubmission or a Foreman claim can move
   * the run while the sweep runs, and that newer state wins: `null` means nothing was written.
   * Any GitHub Inspector gate the parked run held is carried across, as `blockForRoundLimit`
   * carries it, so a resubmitted round still knows its pull request.
   */
  blockForResumptionFailure(
    runId: string,
    reason: {
      submissionId: string | null;
      round: number | null;
      attempts: number;
      code: string;
      error: string;
    },
    /** Which threshold fired, recorded on the `resumption_blocked` entry. */
    rule: "identical" | "consecutive",
    /**
     * The parked phase the failing attempt observed. A run that has since moved to another
     * phase, even one still under `waiting_for_session` (a reattachment's
     * `reattached_resubmit_required`), keeps that newer state.
     */
    expectedPhase: string | null,
    now = Date.now(),
  ): WorkflowRun | null {
    return this.mutate(() => {
      const run = this.getRun(runId);
      if (!run || run.status !== "waiting_for_session") return null;
      if (expectedPhase !== null && run.currentPhase !== expectedPhase) return null;
      const blocked = this.setRunState(
        run.id,
        "blocked",
        "resumption_failed",
        withInspectorGate({ ...reason }, inspectorGateState(run)),
        now,
      );
      this.appendEvent(run.id, "resumption_blocked", { ...reason, rule, parkedPhase: run.currentPhase }, now);
      // The streak that earned the block ends with it, in the same transaction.
      this.setResumptionFailureStreak(run.id, null);
      return blocked;
    }, () => null);
  }

  /**
   * The resumption failure streak recorded for a run, or null when there is none.
   *
   * Holds either branch's streak (see `WorkflowResumptionFailureStreakSchema`). Durable so the
   * parked-run block thresholds count across daemon restarts: an in-memory count started over
   * at every restart, and a daemon that restarted more often than a threshold would never
   * block a parked run that kept failing forever. A value this build cannot read is no
   * streak, so it can only delay a block, never cause one.
   */
  resumptionFailureStreak(runId: string): WorkflowResumptionFailureStreak | null {
    const row = this.db.prepare(
      `SELECT resumption_failure_json FROM workflow_runs WHERE id = ?`,
    ).get(runId) as { resumption_failure_json: string | null } | undefined;
    if (!row?.resumption_failure_json) return null;
    try {
      const parsed = WorkflowResumptionFailureStreakSchema.safeParse(JSON.parse(row.resumption_failure_json));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  /**
   * Replace a run's resumption failure streak, or clear it with null.
   *
   * A bookkeeping column, deliberately outside `setRunState`: it moves neither the run's
   * state nor `updated_at`, and no reader of the run summary sees it, so it publishes no
   * mutation of its own.
   */
  setResumptionFailureStreak(runId: string, streak: WorkflowResumptionFailureStreak | null): void {
    const value = streak === null ? null : JSON.stringify(WorkflowResumptionFailureStreakSchema.parse(streak));
    this.db.prepare(
      `UPDATE workflow_runs SET resumption_failure_json = ? WHERE id = ?`,
    ).run(value, runId);
  }

  /**
   * Replace one run's operator-disabled verdict node set and append its audit events, in
   * one transaction - or report `null` when the run had already finished.
   *
   * A dedicated UPDATE rather than a parameter on `setRunState`, because `setRunState`
   * overwrites `gate_state_json` unconditionally on every call and a disabled set stored
   * there would be erased by the next ordinary state transition.
   *
   * The guarded UPDATE is the authority on the terminal race, not a status read before
   * it: a run can finish between a caller's check and this write, and a toggle reported
   * as applied when the row refused it would tell the operator a gate was disabled while
   * the finished run's history says nothing of the kind. Zero changed rows means nothing
   * is written - the events ride the same transaction precisely so a refused toggle
   * cannot leave a `node_disabled` line on a run it never changed. The caller resolves
   * "no such run" separately; here an absent row and a finished one earn the same `null`.
   */
  setRunDisabledNodes(
    id: string,
    nodeIds: readonly string[],
    events: ReadonlyArray<{ kind: string; payload: WorkflowJson }> = [],
    now = Date.now(),
  ): WorkflowRun | null {
    return transaction(this.db, () => {
      const result = this.db.prepare(
        `UPDATE workflow_runs
            SET disabled_nodes_json = ?, updated_at = ?
          WHERE id = ? AND status NOT IN ('completed', 'cancelled', 'failed')`,
      ).run(nodeIds.length === 0 ? null : JSON.stringify(nodeIds), now, id);
      if (Number(result.changes) !== 1) return null;
      for (const exception of this.stageExceptions(id)) {
        if (exception.liftedAt === undefined && !nodeIds.includes(exception.nodeId)) {
          this.db.prepare(`UPDATE workflow_stage_exceptions SET receipt_json = ?
            WHERE run_id = ? AND request_id = ?`)
            .run(JSON.stringify({ ...exception, liftedAt: now }), id, exception.requestId);
        }
      }
      for (const event of events) this.appendEvent(id, event.kind, event.payload, now);
      const run = this.mustRun(id);
      const paused = workflowJudgeRepairBlock(run);
      if (paused && nodeIds.includes(paused.nodeId)) {
        const gate = inspectorGateState(run);
        return this.setRunState(id, "running", "persona_review", gate ? withInspectorGate({}, gate) : null, now);
      }
      return run;
    });
  }

  stageExceptionForRequest(runId: string, requestId: string): WorkflowStageException | null {
    const row = this.db.prepare("SELECT receipt_json FROM workflow_stage_exceptions WHERE run_id = ? AND request_id = ?")
      .get(runId, requestId);
    return row ? stageExceptionSchema.parse(JSON.parse(String(row.receipt_json))) : null;
  }

  stageExceptionForSubmission(submissionId: string): WorkflowStageException | null {
    const row = this.db.prepare("SELECT receipt_json FROM workflow_stage_exceptions WHERE submission_id = ?").get(submissionId);
    return row ? stageExceptionSchema.parse(JSON.parse(String(row.receipt_json))) : null;
  }

  stageExceptions(runId: string): WorkflowStageException[] {
    return this.db.prepare("SELECT receipt_json FROM workflow_stage_exceptions WHERE run_id = ? ORDER BY rowid")
      .all(runId).map(row => stageExceptionSchema.parse(JSON.parse(String(row.receipt_json))));
  }

  pendingStageExceptions(): string[] {
    return this.db.prepare(`SELECT x.submission_id FROM workflow_stage_exceptions x
      JOIN workflow_runs r ON r.id = x.run_id
      JOIN workflow_submissions s ON s.id = x.submission_id
      WHERE (r.status = 'capturing' AND s.status = 'capturing')
         OR (r.status = 'blocked' AND r.current_phase = 'capture_interrupted' AND s.status = 'failed')`)
      .all().map(row => String(row.submission_id));
  }

  /** Accept the disclosed exclusion, grant and actual capture reservation under one write lock. */
  reserveStageException(operation: WorkflowStageException, run: WorkflowRun, triggerKey: string): void {
    const { runId, requestId, nodeId, submissionId, acceptedAt: now, grant, round } = operation;
    this.transact(db => {
      db.prepare(`INSERT INTO workflow_stage_exceptions (run_id, request_id, submission_id, receipt_json)
        VALUES (?, ?, ?, ?)`).run(runId, requestId, submissionId, JSON.stringify(operation));
      if (!this.setRunDisabledNodes(runId, [...(run.disabledNodeIds ?? []), nodeId], [
        { kind: "node_disabled", payload: { nodeId, persona: operation.name, requestId } },
      ], now)) throw new Error("The workflow run ended before accepting the exception");
      if (grant && !this.grantRunRepairRounds(runId, run.maxRepairRounds + grant, null, round, {
        kind: "repair_rounds_granted", payload: { round: operation.failedRound, from: run.maxRepairRounds, to: run.maxRepairRounds + grant, rounds: grant, requestId },
      }, now)) throw new Error("The workflow run ended before granting the round");
      const reservation = this.createRepairSubmission({
        id: submissionId, runId, round, triggerSource: "manual", triggerKey,
        allowUnchanged: true, context: {}, evidence: {}, now,
      });
      if (reservation.submission.id !== submissionId) throw new Error("This request already reserved a different submission");
      this.appendEvent(runId, "stage_exception_accepted", {
        nodeId, requestId, submissionId, failedAttemptId: operation.failedAttemptId, grant, round,
      }, now);
    });
  }

  /**
   * Raise one run's repair budget and append its audit event, in one transaction.
   *
   * The run carries its OWN `max_repair_rounds`, snapshotted from the binding when the row
   * was inserted, and every round-limit guard in the manager reads that snapshot. Until
   * this method existed nothing ever updated the column, so the remedy the dashboard
   * advertised - "a larger repair budget is a change to the binding" - could not work on
   * the run it was advertised on: `updateBinding` writes `workflow_bindings` only, and the
   * blocked run went on comparing against the number it was born with. This is the one
   * writer that moves it.
   *
   * Deliberately NOT a parameter on `setRunState`: the budget outlives any single
   * transition, and a run whose status a concurrent sweep is rewriting must still take the
   * grant. The guarded UPDATE is the authority on the terminal race for the same reason
   * `setRunDisabledNodes` gives - a grant reported as applied to a finished run would put
   * a line in its history about a budget it never spent.
   */
  /**
   * Move where this run's Command run budgets start counting, without touching anything else.
   *
   * The full restart's half of the same escape hatch `grantRunRepairRounds` carries inline.
   * It is a separate write because a restart is not a grant: it buys no extra rounds, it
   * abandons an Inspector-only repair for a real one, and a real repair round that skipped
   * every gate it was created to re-run would be the restart failing at the one thing it was
   * asked to do.
   *
   * Silently a no-op on a finished run, matching every other run mutation here: a run that
   * completed between the decision and the write has nothing left to budget.
   */
  setRunCheckBudgetEpoch(id: string, round: number, now = Date.now()): void {
    this.db.prepare(
      `UPDATE workflow_runs
          SET check_budget_epoch_round = ?, updated_at = ?
        WHERE id = ? AND status NOT IN ('completed', 'cancelled', 'failed')`,
    ).run(round, now, id);
  }

  /** The Inspector observer blocks with its bare gate. A parked round can carry the
   * same gate beside its own budget and belongs to the session resumption path. */
  inspectorGateForRoundGrant(run: WorkflowRun, latest: WorkflowSubmission, now: number): WorkflowInspectorGateState | null {
    const lifecycle = decodeWorkflowRunLifecycle(runLifecycleRecord(run));
    const gate = lifecycle.gate;
    if (!lifecycle.executable || !gate?.prKey || !gate.failedHeadSha || latest.status !== "completed") return null;
    if (latest.mode === "full_workflow" && lifecycle.detail.kind !== "none") return null;
    const policy = this.getWorkflowVersionById(run.workflowVersionId)?.completionPolicy;
    if (!workflowInspectorOnlyRepair(policy, gate)) return null;
    if (latest.mode === "full_workflow" && (gate.waitReason !== "findings"
        || gate.targetHeadSha !== gate.failedHeadSha || !gate.findingFingerprints.length)) return null;
    // Gate compare-and-set uses the serialized schema order.
    return WorkflowInspectorGateStateSchema.parse({
      ...gate, lastObservedAt: null,
      grantObservation: { minimumObservedAt: gate.lastObservedAt === null ? now : gate.lastObservedAt + 1, requestedAt: now },
    });
  }

  /** Return the original grant on retry. Only finish an old missing handoff when its
   * entry, exhaustion and unresumed grant still describe this completed submission. */
  replayRepairRoundGrant(runId: string, requestId: string, now: number):
    { run: WorkflowRun; resumedPrKey?: string } | null {
    return transaction(this.db, () => {
      const events = this.listEvents(runId);
      const grant = events.find(e => e.kind === "repair_rounds_granted" && this.eventPayload(e).requestId === requestId);
      if (!grant) return null;
      const run = this.mustRun(runId);
      const latest = this.latestSubmission(runId);
      const unchanged = { run };
      const receipt = this.eventPayload(grant);
      if (run.status !== "blocked" || run.currentPhase !== "round_limit"
          || latest?.mode !== "full_workflow" || receipt.resumed !== null
          || receipt.round !== latest.round || receipt.from !== latest.round - 1
          || receipt.to !== run.maxRepairRounds || latest.round > run.maxRepairRounds
          || run.checkBudgetEpochRound !== latest.round + 1) return unchanged;
      const entry = events.findLast(e => e.kind === "inspector_gate_entered");
      const limit = events.findLast(e => e.kind === "inspector_round_limit");
      const lastGrant = events.findLast(e => e.kind === "repair_rounds_granted" || e.kind === "inspector_grant_resumed");
      if (lastGrant !== grant || !entry || !limit || entry.id >= limit.id || limit.id >= grant.id
          || this.eventPayload(entry).submissionId !== latest.id
          || this.eventPayload(limit).maxRepairRounds !== receipt.from) return unchanged;

      const gate = inspectorGateState(run);
      const state = this.inspectorGateForRoundGrant(run, latest, now);
      if (!gate || !state?.prKey || gate.enteredAt !== entry.timestamp) return unchanged;
      const restored = this.updateInspectorGate({
        runId: run.id, expectedState: gate, state,
        status: "waiting_for_new_head", phase: "inspector_findings", now,
      });
      if (!restored) return unchanged;
      this.appendEvent(run.id, "inspector_grant_resumed", { requestId, submissionId: latest.id, round: latest.round }, now);
      return { run: restored, resumedPrKey: state.prKey };
    });
  }

  grantRunRepairRounds(
    id: string,
    maxRepairRounds: number,
    /**
     * The status to put the run back into, for the runs a budget alone does not revive.
     *
     * `null` leaves the run blocked, which is right for a parked repair round: the resume
     * move accepts a blocked run and the resumption observer is not involved. An
     * Inspector-only gate run is the opposite case - its gate is what drives it, and
     * `evaluateInspectorGate` returns early on a blocked run, so a grant that moved only
     * the number would leave it stopped forever while telling Shipping it was working
     * again. Carried in the same transaction as the budget because a run restored without
     * its new budget re-blocks on the very next head.
     */
    restore: {
      status: WorkflowRun["status"];
      phase: WorkflowRunPhase;
      gateState: WorkflowJson | null;
    } | null,
    /**
     * The round the granted rounds start at, which is also where Command run budgets start
     * counting again.
     *
     * In THIS transaction rather than a call beside it, for the reason `restore` is: a run
     * that took its new rounds but not its new budget epoch would spend every one of them
     * skipping the gates whose budget was already exhausted - the operator would watch the
     * rounds they asked for go by without a single test suite running, and nothing would say
     * why. The two writes describe one decision, so they commit together or not at all.
     */
    checkBudgetEpochRound: number,
    event: { kind: string; payload: WorkflowJson },
    now = Date.now(),
  ): WorkflowRun | null {
    return transaction(this.db, () => {
      const result = this.db.prepare(
        `UPDATE workflow_runs
            SET max_repair_rounds = ?, check_budget_epoch_round = ?, updated_at = ?
          WHERE id = ? AND status NOT IN ('completed', 'cancelled', 'failed')`,
      ).run(maxRepairRounds, checkBudgetEpochRound, now, id);
      if (Number(result.changes) !== 1) return null;
      if (restore) {
        assertRunLifecycle(id, restore.status, restore.phase, restore.gateState);
        this.db.prepare(
          `UPDATE workflow_runs
              SET status = ?, current_phase = ?, gate_state_json = ?, updated_at = ?
            WHERE id = ? AND status NOT IN ('completed', 'cancelled', 'failed')`,
        ).run(
          restore.status,
          restore.phase,
          restore.gateState === null ? null : JSON.stringify(restore.gateState),
          now,
          id,
        );
      }
      this.appendEvent(id, event.kind, event.payload, now);
      return this.mustRun(id);
    });
  }

  /** Set or replace one active, run-scoped Persona directive with its audit event. */
  setRunPersonaDirective(
    id: string,
    nodeId: string,
    feedback: string,
    event: { kind: string; payload: WorkflowJson },
    now = Date.now(),
  ): { run: WorkflowRun; directive: WorkflowPersonaDirective } | null {
    return transaction(this.db, () => {
      const run = this.getRun(id);
      if (!run || ["completed", "cancelled", "failed"].includes(run.status)) return null;
      const existing = (run.personaDirectives ?? []).find((item) => item.nodeId === nodeId);
      const directive: WorkflowPersonaDirective = {
        nodeId,
        feedback,
        revision: (existing?.revision ?? 0) + 1,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      const next = [
        ...(run.personaDirectives ?? []).filter((item) => item.nodeId !== nodeId),
        directive,
      ].sort((left, right) => left.nodeId.localeCompare(right.nodeId));
      const result = this.db.prepare(
        `UPDATE workflow_runs
            SET persona_directives_json = ?, updated_at = ?
          WHERE id = ? AND status NOT IN ('completed', 'cancelled', 'failed')`,
      ).run(JSON.stringify(next), now, id);
      if (Number(result.changes) !== 1) return null;
      this.appendEvent(id, event.kind, event.payload, now);
      return { run: this.mustRun(id), directive };
    });
  }

  /** Remove active feedback while leaving every attempt snapshot and verdict untouched. */
  removeRunPersonaDirective(
    id: string,
    nodeId: string,
    event: { kind: string; payload: WorkflowJson },
    now = Date.now(),
  ): { run: WorkflowRun; removed: boolean } | null {
    return transaction(this.db, () => {
      const run = this.getRun(id);
      if (!run || ["completed", "cancelled", "failed"].includes(run.status)) return null;
      const existing = (run.personaDirectives ?? []).find((item) => item.nodeId === nodeId);
      if (!existing) return { run, removed: false };
      const next = (run.personaDirectives ?? []).filter((item) => item.nodeId !== nodeId);
      const result = this.db.prepare(
        `UPDATE workflow_runs
            SET persona_directives_json = ?, updated_at = ?
          WHERE id = ? AND status NOT IN ('completed', 'cancelled', 'failed')`,
      ).run(next.length === 0 ? null : JSON.stringify(next), now, id);
      if (Number(result.changes) !== 1) return null;
      this.appendEvent(id, event.kind, event.payload, now);
      return { run: this.mustRun(id), removed: true };
    });
  }

  enterInspectorGate(input: {
    runId: string;
    submissionId: string;
    headSha: string | null;
    status: WorkflowRun["status"];
    phase: WorkflowRunPhase;
    state: WorkflowInspectorGateState;
    now: number;
  }): { run: WorkflowRun; submission: WorkflowSubmission } | null {
    return transaction(this.db, () => {
      const submissionChanged = this.db.prepare(
        `UPDATE workflow_submissions
            SET status = 'completed', pr_head_sha = ?, updated_at = ?,
                completed_at = COALESCE(completed_at, ?)
          WHERE id = ? AND run_id = ? AND status = 'running'`,
      ).run(input.headSha, input.now, input.now, input.submissionId, input.runId);
      if (Number(submissionChanged.changes) !== 1) return null;
      assertRunLifecycle(
        input.runId,
        input.status,
        input.phase,
        input.state as unknown as WorkflowJson,
      );
      const runChanged = this.db.prepare(
        `UPDATE workflow_runs
            SET status = ?, current_phase = ?, inspector_pr_key = ?,
                inspector_head_sha = NULL, gate_state_json = ?, updated_at = ?,
                completed_at = NULL
          WHERE id = ? AND status = 'running'`,
      ).run(
        input.status,
        input.phase,
        input.state.prKey,
        JSON.stringify(input.state),
        input.now,
        input.runId,
      );
      if (Number(runChanged.changes) !== 1) {
        throw new Error(`Workflow run ${input.runId} cannot enter its GitHub Inspector gate`);
      }
      this.appendEvent(input.runId, "inspector_gate_entered", {
        submissionId: input.submissionId,
        prKey: input.state.prKey,
        prUrl: input.state.prUrl,
        submittedHeadSha: input.headSha,
        enteredAt: input.state.enteredAt,
        waitReason: input.state.waitReason,
      }, input.now);
      return {
        run: this.mustRun(input.runId),
        submission: this.mustSubmission(input.submissionId),
      };
    });
  }

  updateInspectorGate(input: {
    runId: string;
    expectedState: WorkflowInspectorGateState;
    state: WorkflowInspectorGateState;
    status: WorkflowRun["status"];
    phase: WorkflowRunPhase;
    now: number;
  }): WorkflowRun | null {
    assertRunLifecycle(
      input.runId,
      input.status,
      input.phase,
      input.state as unknown as WorkflowJson,
    );
    const expectedJson = JSON.stringify(input.expectedState);
    const stateJson = JSON.stringify(input.state);
    const completed = input.status === "completed";
    const changed = this.db.prepare(
      `UPDATE workflow_runs
          SET status = ?, current_phase = ?, inspector_pr_key = ?,
              inspector_head_sha = ?, gate_state_json = ?, updated_at = ?,
              publication_handoff_generation = CASE WHEN ? THEN ${completionGenerationSql} END,
              completed_at = CASE WHEN ? THEN COALESCE(completed_at, ?) ELSE NULL END
        WHERE id = ? AND gate_state_json = ?
          AND status NOT IN ('completed', 'cancelled', 'failed')`,
    ).run(
      input.status,
      input.phase,
      input.state.prKey,
      input.state.targetHeadSha,
      stateJson,
      input.now,
      completed ? 1 : 0,
      completed ? 1 : 0,
      input.now,
      input.runId,
      expectedJson,
    );
    return Number(changed.changes) === 1 ? this.mustRun(input.runId) : null;
  }

  transitionInspectorFindingsWithDelivery(input: {
    runId: string;
    expectedState: WorkflowInspectorGateState;
    state: WorkflowInspectorGateState;
    status: Extract<WorkflowRun["status"], "waiting_for_new_head" | "waiting_for_session">;
    findingEvent: WorkflowJson;
    delivery: WorkflowDeliveryInsert;
    deliveryEvent: WorkflowJson;
    now: number;
  }): { run: WorkflowRun; delivery: WorkflowDelivery; idempotent: boolean } | null {
    return transaction(this.db, () => {
      const run = this.updateInspectorGate({
        runId: input.runId,
        expectedState: input.expectedState,
        state: input.state,
        status: input.status,
        phase: "inspector_findings",
        now: input.now,
      });
      if (!run) return null;
      this.appendEvent(input.runId, "inspector_findings", input.findingEvent, input.now);
      const existing = this.deliveryForPacket(
        input.delivery.submissionId,
        input.delivery.kind,
        input.delivery.payloadSha256,
      );
      const delivery = existing ?? this.insertDeliveryInTransaction(input.delivery, input.now);
      if (!existing) {
        this.appendEvent(input.runId, "inspector_feedback_prepared", input.deliveryEvent, input.now);
      }
      return {
        run: this.mustRun(input.runId),
        delivery,
        idempotent: existing !== null,
      };
    });
  }

  /** Explicit recovery for the first bypass bought by a legacy cached-head grant. */
  recoverStaleInspectorGrant(
    runId: string, requestId: string, input: RecoverStaleInspectorGrant, now: number,
    activity?: InspectorBranchActivity,
  ): { run: WorkflowRun; idempotent: boolean } | { verifyPrUrl: string } | null {
    return transaction(this.db, () => {
      const run = this.getRun(runId);
      if (!run) return null;
      const events = this.listEvents(runId);
      const recovered = events.find((event) => event.kind === "inspector_stale_grant_recovered"
        && this.eventPayload(event).requestId === requestId);
      if (recovered) {
        const payload = this.eventPayload(recovered);
        return Object.entries(input).every(([key, value]) => payload[key] === value)
          ? { run, idempotent: true } : null;
      }
      const gate = inspectorGateState(run);
      if (run.status !== "blocked" || run.currentPhase !== "inspector_head_mismatch"
          || gate?.waitReason !== "head_mismatch" || !gate.prKey || !gate.failedHeadSha
          || gate.targetHeadSha !== input.staleHeadSha || gate.failedHeadSha === input.staleHeadSha
          || gate.findingFingerprints.length === 0) return null;

      const policy = this.getWorkflowVersionById(run.workflowVersionId)?.completionPolicy;
      const submissions = this.listSubmissions(runId);
      const latest = submissions.at(-1);
      const prior = submissions.at(-2);
      if (!workflowInspectorOnlyRepair(policy, gate)
          || latest?.id !== input.submissionId || latest.mode !== "inspector_only"
          || latest.status !== "completed" || latest.prHeadSha !== input.staleHeadSha
          || latest.round + 1 > run.maxRepairRounds || prior?.mode !== "inspector_only"
          || prior.round !== latest.round - 1 || prior.prHeadSha !== gate.failedHeadSha
          || submissions.some((sub) => sub.prHeadSha === input.currentHeadSha)) return null;
      const context = latest.context;
      if (!context || typeof context !== "object" || Array.isArray(context)
          || context.failedHeadSha !== gate.failedHeadSha || context.newHeadSha !== latest.prHeadSha
          || JSON.stringify(context.priorFindingFingerprints) !== JSON.stringify(gate.findingFingerprints)) return null;

      const grant = events.findLast((event) => event.kind === "repair_rounds_granted");
      const bypass = events.findLast((event) => event.kind === "inspector_persona_bypass_used");
      if (!grant || !bypass || bypass.id <= grant.id) return null;
      const receipt = this.eventPayload(grant);
      const selection = this.eventPayload(bypass);
      if (receipt.requestId !== input.grantRequestId || receipt.currentObservationRequired !== undefined
          || receipt.resumed !== "waiting_for_new_head" || receipt.round !== prior.round
          || receipt.from !== prior.round - 1 || receipt.to !== run.maxRepairRounds
          || selection.submissionId !== latest.id || selection.failedHeadSha !== gate.failedHeadSha
          || selection.newHeadSha !== latest.prHeadSha) return null;
      const ledger = getInspectorPr(gate.prKey, this.db);
      if (ledger?.state !== "open" || ledger.observedState !== "OPEN"
          || ledger.observedHeadSha !== input.currentHeadSha || ledger.observedAt === null
          || ledger.observedAt <= latest.createdAt || ledger.observedAt < (gate.lastObservedAt ?? 0)
          || (ledger.observedAt === gate.lastObservedAt && ledger.observedHeadSha !== gate.observedHeadSha)) return null;

      // A push after a correctly pinned legacy grant produces the very same mismatch.
      // Require a retained observation of the replacement while the budget was blocked.
      // Inspector's reviewed head/time pair survives later polls until the next review.
      const limit = events.findLast((event) => event.kind === "inspector_round_limit" && event.id < grant.id);
      if (!limit || this.eventPayload(limit).maxRepairRounds !== receipt.from
          || limit.timestamp < prior.createdAt || grant.timestamp > latest.createdAt) return null;
      const inSpentWindow = (at: number | null): at is number =>
        at !== null && at > limit.timestamp && at < grant.timestamp;
      let witness: { source: "gate_observation" | "inspector_review"; observedAt: number };
      if (gate.observedHeadSha === input.currentHeadSha && inSpentWindow(gate.lastObservedAt)) {
        witness = { source: "gate_observation", observedAt: gate.lastObservedAt };
      } else if (ledger.headSha === input.currentHeadSha && inSpentWindow(ledger.lastReviewedAt)) {
        witness = { source: "inspector_review", observedAt: ledger.lastReviewedAt };
      } else return null;

      // Inspector dates its poll at start. A read started before the grant can
      // return afterwards. The adoption row's CodeRabbit scan is dated after
      // fetchPr finishes; a retained delivery claim also postdates that scan.
      const scan = readCodeRabbit(gate.prKey, this.db);
      if (!scan) return null;
      const claim = scan.receipts.find(row => row.headSha === input.currentHeadSha && inSpentWindow(row.at));
      const completedObservation = scan.state === "OPEN" && !scan.error && scan.headSha === input.currentHeadSha && inSpentWindow(scan.observedAt)
        ? { source: "pr_scan", observationId: scan.observationId, at: scan.observedAt }
        : claim ? { source: "delivery_claim", observationId: claim.observationId, at: claim.at } : null;
      if (!completedObservation) return null;

      // Local polls overwrite one another. Even both witnesses for B are compatible
      // with a return to A at grant time and a later push back to B. Ask outside the
      // transaction, then repeat all eligibility checks with the provider's ref history.
      if (!activity) return { verifyPrUrl: ledger.url };
      // The verified ref history ties this unique arrival at the head to our
      // pre-grant witness. The legacy timestamp margin is only an additional veto.
      if (activity.prKey !== gate.prKey || activity.headSha !== input.currentHeadSha
          || (ledger.headRefName && activity.ref !== `refs/heads/${ledger.headRefName}`)
          || !Number.isFinite(activity.changedAt)
          || activity.changedAt + 1_000 > grant.timestamp) return null;

      const updated = this.updateInspectorGate({
        runId, expectedState: gate, status: "waiting_for_new_head", phase: "inspector_findings",
        state: {
          ...gate, targetHeadSha: gate.failedHeadSha, waitReason: "findings",
          lastObservedAt: ledger.observedAt, observedHeadSha: input.currentHeadSha,
          grantObservation: { minimumObservedAt: ledger.observedAt, requestedAt: now, verifiedHeadSha: input.currentHeadSha },
        },
        now,
      });
      if (!updated) return null;
      this.appendEvent(runId, "inspector_stale_grant_recovered", {
        ...input, requestId, prKey: gate.prKey, observedAt: ledger.observedAt,
        branchActivity: { ...activity }, completedObservation, limitEventId: limit.id, grantEventId: grant.id, bypassEventId: bypass.id,
        failedHeadSha: gate.failedHeadSha, preGrantWitness: { ...witness, headSha: input.currentHeadSha },
      }, now);
      return { run: updated, idempotent: false };
    });
  }

  inspectorRecoveryReceipt(runId: string, submissionId: string, head: string): {
    requestId: string; branchActivity: WorkflowJson;
  } | null {
    const event = this.listEvents(runId).findLast(row => row.kind === "inspector_stale_grant_recovered");
    if (!event) return null;
    const receipt = this.eventPayload(event);
    if (receipt.submissionId !== submissionId || receipt.currentHeadSha !== head || !receipt.completedObservation
        || typeof receipt.requestId !== "string" || !receipt.branchActivity) return null;
    return { requestId: receipt.requestId, branchActivity: receipt.branchActivity };
  }

  private eventPayload(event: WorkflowEvent): Record<string, WorkflowJson> {
    const payload = event.payload;
    return payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
  }

  createInspectorOnlySubmission(input: {
    id: string;
    runId: string;
    triggerKey: string;
    newHeadSha: string;
    failedHeadSha: string;
    priorFindingFingerprints: string[];
    bypassReason: string;
    expectedState: WorkflowInspectorGateState;
    state: WorkflowInspectorGateState;
    allowedStatuses?: readonly WorkflowRun["status"][];
    expectedAdoptionSequence?: number | null;
    now: number;
  }): { run: WorkflowRun; submission: WorkflowSubmission; idempotent: boolean } | null {
    return transaction(this.db, () => {
      const duplicate = this.submissionByTrigger(input.triggerKey);
      if (duplicate) {
        return { run: this.mustRun(duplicate.runId), submission: duplicate, idempotent: true };
      }
      const allowedStatuses = input.allowedStatuses ?? ["waiting_for_new_head"];
      const run = this.getRun(input.runId);
      const latest = run ? this.latestSubmission(run.id) : null;
      if (
        !run
        || !latest
        || !allowedStatuses.includes(run.status)
        || latest.round > run.maxRepairRounds
        || input.newHeadSha === input.failedHeadSha
        || (input.expectedAdoptionSequence !== undefined
          && (run.intentAdoption?.sequence ?? null) !== input.expectedAdoptionSequence)
        || this.listSubmissions(run.id).some((item) => item.prHeadSha === input.newHeadSha)
      ) return null;
      const currentGate = inspectorGateState(run);
      if (!currentGate || JSON.stringify(currentGate) !== JSON.stringify(input.expectedState)) return null;
      const binding = this.getBinding(run.bindingId);
      if (!binding || transferForNote(binding.noteKey, this.db)) return null;
      this.insertSubmissionInTransaction({
        id: input.id,
        runId: run.id,
        round: latest.round + 1,
        origin: { kind: "root" },
        triggerSource: "manual",
        triggerKey: input.triggerKey,
        context: {
          bypassReason: input.bypassReason,
          failedHeadSha: input.failedHeadSha,
          newHeadSha: input.newHeadSha,
          priorFindingFingerprints: input.priorFindingFingerprints,
        },
        evidence: {
          prHeadSha: input.newHeadSha,
          priorFindingFingerprints: input.priorFindingFingerprints,
        },
        mode: "inspector_only",
        evidenceFingerprint: `inspector:${input.newHeadSha}`,
        prHeadSha: input.newHeadSha,
        status: "completed",
        now: input.now,
      });
      assertRunLifecycle(
        run.id,
        "waiting_for_inspector",
        "inspector_review",
        input.state as unknown as WorkflowJson,
      );
      const changed = this.db.prepare(
        `UPDATE workflow_runs
            SET status = 'waiting_for_inspector', current_phase = 'inspector_review',
                inspector_head_sha = ?, gate_state_json = ?, updated_at = ?, completed_at = NULL
          WHERE id = ? AND gate_state_json = ? AND status = ?`,
      ).run(
        input.newHeadSha,
        JSON.stringify(input.state),
        input.now,
        run.id,
        JSON.stringify(input.expectedState),
        run.status,
      );
      if (Number(changed.changes) !== 1) {
        throw new Error(`Workflow run ${run.id} changed while creating a GitHub Inspector-only submission`);
      }
      this.appendEvent(run.id, "inspector_persona_bypass_used", {
        submissionId: input.id,
        failedHeadSha: input.failedHeadSha,
        newHeadSha: input.newHeadSha,
        ...priorFindingFingerprintAudit(input.priorFindingFingerprints),
        bypassReason: input.bypassReason,
      }, input.now);
      return {
        run: this.mustRun(run.id),
        submission: this.mustSubmission(input.id),
        idempotent: false,
      };
    });
  }

  /** A recovery child reviews the parent's frozen checkout even if the workspace has moved. */
  inheritRepositoryClaim(submissionId: string): string {
    return transaction(this.db, () => {
      const child = this.mustSubmission(submissionId);
      if (child.status !== "capturing" || child.refinementReason !== "evidence_recovery")
        throw new Error("Repository claim inheritance requires a capturing recovery child");
      const row = this.db.prepare(`INSERT INTO workflow_repository_snapshot_claims(submission_id,digest,state,created_at)
        SELECT ?, c.digest, 'provisional', ? FROM workflow_repository_snapshot_claims c
        JOIN workflow_repository_artifacts a ON c.digest=a.digest AND a.state='ready'
        WHERE c.submission_id=? AND c.state IN ('active','provisional')
        ON CONFLICT(submission_id) DO UPDATE SET state='provisional', released_at=NULL, activated_at=NULL
        WHERE workflow_repository_snapshot_claims.digest=excluded.digest
          AND workflow_repository_snapshot_claims.state IN ('provisional','released')
        RETURNING digest`).get(submissionId, Date.now(), child.parentSubmissionId);
      if (!row) throw new Error("The original submission's repository artifact is unavailable");
      return String(row.digest);
    });
  }

  pendingRepositoryCancellations(runId: string, nodeId: string) {
    return this.transact(db => db.prepare(`SELECT w.id, w.cancellation_generation AS generation
      FROM workflow_repository_workloads w JOIN workflow_node_attempts n ON n.id=w.attempt_id
      JOIN workflow_llm_calls l ON l.id=w.id WHERE w.state IN ('cancellation_pending','interrupted') AND l.run_id=? AND n.node_id=?`)
      .all(runId, nodeId)) as { id: string; generation: number }[];
  }

  terminalRunRepositoryCancellations() {
    return this.db.prepare(`SELECT w.id, w.cancellation_generation AS generation
      FROM workflow_repository_workloads w JOIN workflow_llm_calls l ON l.id=w.id
      JOIN workflow_runs r ON r.id=l.run_id
      WHERE r.status IN ('completed','cancelled','failed') AND w.state IN ('cancellation_pending','interrupted')`)
      .all() as { id: string; generation: number }[];
  }

  repositoryLocalOwner(id: string) {
    return this.db.prepare("SELECT * FROM workflow_repository_local_owners WHERE workload_id=?").get(id);
  }

  confirmRepositoryCancellation(id: string, generation: number) {
    this.transact(db => db.prepare(`UPDATE workflow_repository_workloads SET state='failed', error_code='workload_interrupted'
      WHERE id=? AND state IN ('cancellation_pending','interrupted') AND cancellation_generation=?`).run(id, generation));
  }

  confirmLocalRepositoryCleanup(id: string) {
    this.transact(db => {
      if (db.prepare(`UPDATE workflow_repository_workloads SET state='failed', error_code='workload_interrupted'
        WHERE id=? AND state IN ('cancellation_pending','interrupted')`).run(id).changes)
        db.prepare("DELETE FROM workflow_repository_local_owners WHERE workload_id=?").run(id);
    });
  }

  currentRepositoryWorkload(id: string) {
    return this.transact(db => db.prepare(`SELECT w.id AS workloadId, w.attempt_id AS attemptId,
      s.id AS submissionId, s.run_id AS runId, w.digest, a.locator, l.purpose FROM workflow_repository_workloads w
      JOIN workflow_llm_calls l ON l.id=w.id
      JOIN workflow_node_attempts n ON n.id=w.attempt_id AND n.state='running'
      JOIN workflow_submissions s ON s.id=n.submission_id AND s.status='running'
      JOIN workflow_runs r ON r.id=s.run_id AND r.status='running'
      JOIN workflow_repository_snapshot_claims c ON c.submission_id=s.id AND c.digest=w.digest AND c.state='active'
      JOIN workflow_repository_artifacts a ON a.digest=c.digest AND a.state='ready'
      WHERE w.id=? AND w.state='running'`).get(id)) as
      { workloadId: string; attemptId: string; submissionId: string; runId: string; digest: string; locator: string; purpose: string } | undefined;
  }

  interruptRepositoryWorkloads() {
    return this.transact(db => {
      db.prepare(`UPDATE workflow_repository_workloads SET state='cancellation_pending',
        cancellation_generation=cancellation_generation+1 WHERE state='running'`).run();
      return db.prepare(`SELECT id FROM workflow_repository_workloads JOIN workflow_repository_local_owners
        ON workload_id=id WHERE state='cancellation_pending'`).all();
    });
  }

  startRepositoryWorkload(request: PersonaWorkloadRequest, local: boolean, priorReads: readonly RepositoryQueryAuditMetadata[] = []) {
    this.transact(db => {
      assertInspectorDispatch(db, request);
      db.prepare(`INSERT INTO workflow_repository_workloads (id,attempt_id,digest,state,deadline)
        VALUES(?,?,?,'running',?)`).run(request.workloadId, request.attemptId, request.artifact.digest, request.deadline);
      if (local) db.prepare("INSERT INTO workflow_repository_local_owners(workload_id) VALUES(?)").run(request.workloadId);
      // The daemon owns this prefix. Commit it before the provider sees any
      // handles. The provider's sequenced, sealed MCP journal follows it.
      for (const read of priorReads) {
        if (!request.inspectorUnit || read.operation !== "read" || read.readLayer !== "worktree")
          throw new Error("Invalid Inspector prior read");
        this.recordRepositoryQuery(request, RepositoryQueryAuditMetadataSchema.parse(read));
      }
    });
  }

  private recordRepositoryQuery(request: PersonaWorkloadRequest, audit: RepositoryQueryAuditMetadata) {
    if (audit.workloadId !== request.workloadId || audit.attemptId !== request.attemptId || audit.snapshotDigest !== request.artifact.digest)
      throw new Error("Repository query ownership mismatch");
    this.db.prepare("INSERT INTO workflow_repository_queries(workload_id,operation_id,audit_json) VALUES(?,?,?)")
      .run(request.workloadId, audit.operationId, JSON.stringify(audit));
    const insert = this.db.prepare("INSERT INTO workflow_repository_handles(id,operation_id,audit_index) VALUES(?,?,?)");
    for (const [index, handle] of audit.handles.entries()) insert.run(handle.evidenceHandleId, audit.operationId, index);
  }

  markRepositoryCancellationPending(id: string, generation: number) {
    this.transact(db => db.prepare(`UPDATE workflow_repository_workloads SET state='cancellation_pending',
      cancellation_generation=?, error_code='cancellation_unconfirmed' WHERE id=? AND state='running'`).run(generation, id));
  }

  repositoryEventHash(id: string, sequence: number) {
    return this.db.prepare("SELECT hash FROM workflow_repository_events WHERE workload_id=? AND sequence=?").get(id, sequence)?.hash;
  }

  recordRepositoryEvent(request: PersonaWorkloadRequest, event: PersonaWorkloadEvent, hash: string, authorized: () => boolean) {
    const id = request.workloadId;
    this.transact(db => {
      if (!authorized()) throw new Error("Repository workload ownership expired");
      // A provider-return witness may already hold this sequence. The same event is recorded.
      const prior = db.prepare("SELECT hash FROM workflow_repository_events WHERE workload_id=? AND sequence=?")
        .get(id, event.sequence)?.hash;
      if (prior === hash) return;
      if (prior !== undefined) throw new Error("Conflicting repository event");
      db.prepare(`INSERT INTO workflow_repository_events(workload_id,sequence,event_id,hash,kind,received_at)
        VALUES(?,?,?,?,?,?)`).run(id, event.sequence, event.eventId, hash, event.type, Date.now());
      if (event.type === "terminal" && event.result.usage) this.recordRepositoryUsage(id, event.result.usage);
      if (event.type === "persona_returned" && event.usage) this.recordRepositoryUsage(id, event.usage);
      if (event.type === "repository_query") this.recordRepositoryQuery(request, event.audit);
    });
  }

  /**
   * Keep the provider-return witness of a workload: written by an in-process executor's sink in
   * the tick its provider returns, or recovered from replay when the supervisor stopped reading
   * before recording that return in order (a shutdown, a rejected event or an expired grant).
   *
   * Unlike `recordRepositoryEvent` it skips the live-ownership check, because the witness only
   * spends the attempt's execution and grants nothing. The event's workload and attempt must be
   * the request's, it binds to the workload row the supervisor started for that attempt, and an
   * already recorded sequence is left as it is.
   */
  recordRepositoryReturn(request: PersonaWorkloadRequest, event: Extract<PersonaWorkloadEvent, { type: "persona_returned" }>, hash: string) {
    // The event must name this request's workload and attempt, exactly as a streamed event must:
    // a witness can never charge a different attempt than the one that dispatched it.
    if (event.type !== "persona_returned" || event.workloadId !== request.workloadId || event.attemptId !== request.attemptId)
      throw new Error("Repository return identity mismatch");
    this.transact(db => {
      const inserted = db.prepare(`INSERT OR IGNORE INTO workflow_repository_events(workload_id,sequence,event_id,hash,kind,received_at)
        SELECT ?,?,?,?,'persona_returned',? WHERE EXISTS (
          SELECT 1 FROM workflow_repository_workloads WHERE id=? AND attempt_id=?
        )`).run(request.workloadId, event.sequence, event.eventId, hash, Date.now(), request.workloadId, request.attemptId);
      if (inserted.changes && event.usage) this.recordRepositoryUsage(request.workloadId, event.usage);
    });
  }

  private recordRepositoryUsage(id: string, usage: Record<string, number>) {
    this.db.prepare("UPDATE workflow_repository_workloads SET usage_json=? WHERE id=?").run(JSON.stringify(usage), id);
    const cost = usage.total_cost_usd;
    if (cost !== undefined && cost >= 0) this.db.prepare("UPDATE workflow_llm_calls SET cost_usd=? WHERE id=?").run(cost, id);
  }

  inspectorAudits(id: string) {
    const rows = this.db.prepare(`SELECT q.audit_json, (SELECT count(*) FROM workflow_repository_handles h
      WHERE h.operation_id=q.operation_id) AS handles FROM workflow_repository_queries q WHERE workload_id=? ORDER BY id`).all(id);
    return rows.map(inspectorAudit);
  }

  /** Recheck the journal in receipt order, holding only one bounded unit at a time. */
  *inspectorAuditsByUnit(attempt: string) {
    const rows = this.db.prepare(`SELECT u.ordinal, q.audit_json,
        (SELECT count(*) FROM workflow_repository_handles h WHERE h.operation_id=q.operation_id) AS handles
      FROM workflow_inspector_units u JOIN workflow_repository_queries q ON q.workload_id=u.call_id
      WHERE u.attempt_id=? ORDER BY u.ordinal, q.id`).iterate(attempt);
    let ordinal = 0;
    let audits: ReturnType<typeof inspectorAudit>[] = [];
    for (const row of rows) {
      if (row.ordinal !== ordinal) {
        if (audits.length) yield { ordinal, audits };
        ordinal = Number(row.ordinal);
        audits = [];
      }
      audits.push(inspectorAudit(row));
    }
    if (audits.length) yield { ordinal, audits };
  }

  verifyRepositoryCitations(id: string, refs: EvidenceRef[]) {
    this.transact(db => {
      const find = db.prepare(`SELECT 1 FROM workflow_repository_queries q
        JOIN workflow_repository_handles h ON h.operation_id=q.operation_id
        WHERE q.workload_id=? AND q.operation_id=? AND h.id=?`);
      for (const ref of refs) if (ref.kind === "repository" && !find.get(id, ref.operationId, ref.evidenceHandleId))
        throw new Error("Repository citation does not belong to this review");
    });
  }

  finishRepositoryWorkload(id: string, generation: number, errorCode: string, local: boolean, authorizeVerdict: () => boolean) {
    return this.transact(db => {
      // Cleanup can yield. Check ownership and commit the verdict in one transaction.
      const completed = authorizeVerdict();
      const changed = db.prepare(`UPDATE workflow_repository_workloads SET state=?, error_code=?, cancellation_generation=?
        WHERE id=? AND state IN ('running','cancellation_pending')`).run(completed ? "completed" : "failed", completed ? null : errorCode, completed ? 0 : generation, id);
      if (local) db.prepare("DELETE FROM workflow_repository_local_owners WHERE workload_id=?").run(id);
      return completed && changed.changes === 1;
    });
  }

  repositoryQueries(runId: string, after: number, limit: number) {
    if (!this.getRun(runId)) return null;
    const rows = this.db.prepare(`SELECT q.id, q.audit_json FROM workflow_repository_queries q
      JOIN workflow_llm_calls l ON l.id=q.workload_id WHERE l.run_id=? AND q.id>?
      ORDER BY q.id LIMIT ?`).all(runId, after, Math.min(limit, 20) + 1);
    const items = rows.slice(0, limit).map(row => ({ id: Number(row.id), audit: RepositoryQueryAuditMetadataSchema.parse(JSON.parse(String(row.audit_json))) }));
    return { items, nextAfter: rows.length > limit ? items.at(-1)?.id : null };
  }

  /**
   * Where the run's latest submission stands on its Local Inspector review.
   *
   * `passed` when every Local Inspector node in the version has a latest attempt that completed
   * with a passed review, all on one tree and base. `pending` while that review has not been
   * decided yet: a node still queued, running or waiting, or a round that has not reached the
   * stage. `none` for everything else - no stage in the version, a skipped, failed or blocked
   * attempt, or an Inspector-only round. A continuation segment (the Pull Request action's) runs
   * nothing before its action, so the review it carries is the one its parent segment recorded.
   */
  localReviewState(runId: string, version: WorkflowVersion) {
    return this.recordedLocalReview(this.latestSubmissionMetadata(runId), version, "publication");
  }

  // Only cache the validated result of an exact output, never the current
  // submission, owner, state or latest attempt. All can change across git I/O.
  private readonly localPasses = new Map<string, {
    digest: string;
    pass: { publicationTree: string; baseRef: string } | null;
  }>();

  private localPass(id: string, raw: string | null) {
    if (!raw) return null;
    const digest = createHash("sha256").update(raw).digest("hex");
    const cached = this.localPasses.get(id);
    if (cached?.digest === digest) return cached.pass;
    const output = parseJson("workflow_node_attempts", id, "output_json", raw, WorkflowJsonSchema,
      WORKFLOW_EXECUTION_LIMITS.contextJsonBytes);
    const outcome = WorkflowCheckOutcomeSchema.safeParse(output);
    const review = outcome.data?.localInspector;
    const pass = outcome.data?.status === "passed" && review?.status === "passed"
      && review.publicationTree && review.baseRef
      ? { publicationTree: review.publicationTree, baseRef: review.baseRef } : null;
    if (cached) this.localPasses.delete(id);
    if (this.localPasses.size >= 16) this.localPasses.delete(this.localPasses.keys().next().value!);
    this.localPasses.set(id, { digest, pass });
    return pass;
  }

  private recordedLocalReview(
    submission: Pick<WorkflowSubmission, "id" | "mode" | "segment" | "parentSubmissionId"> | null,
    version: WorkflowVersion, purpose: "publication" | "cleanup",
  ):
    | { kind: "passed"; match: Omit<WorkflowLocalReviewMatch, "headSha"> }
    | { kind: "pending" }
    | { kind: "none" } {
    const nodes = new Set(version.graph.nodes
      .filter((node) => node.kind === "check" && node.slot === "inspector")
      .map((node) => node.id));
    if (nodes.size === 0) return { kind: "none" };
    // Same last attempt as listAttempts, without loading Persona inputs.
    const latest = this.db.prepare(`SELECT id, state, output_json FROM workflow_node_attempts
      WHERE submission_id = ? AND node_id = ?
      ORDER BY created_at DESC, attempt DESC LIMIT 1`);
    while (submission?.mode === "full_workflow") {
      const attempts = new Map<string, { id: string; state: string; output_json: string | null }>();
      for (const nodeId of nodes) {
        const row = latest.get(submission.id, nodeId);
        if (row) attempts.set(nodeId, { id: nonempty.parse(row.id), state: WorkflowNodeAttemptStateSchema.parse(row.state),
          output_json: nullableText.parse(row.output_json) });
      }
      if (attempts.size === 0) {
        if (submission.segment === 0 || !submission.parentSubmissionId) return { kind: "pending" };
        submission = this.getSubmissionMetadata(submission.parentSubmissionId);
        continue;
      }
      let match: Omit<WorkflowLocalReviewMatch, "headSha"> | null = null;
      let pending = false;
      // Publication needs a verdict from every configured Inspector. Cleanup checks the
      // Inspectors that ran; claim release separately checks reachable and active readers.
      const required = purpose === "publication" ? nodes : attempts.keys();
      for (const nodeId of required) {
        const attempt = attempts.get(nodeId);
        if (!attempt || ["queued", "running", "retry_wait", "waiting"].includes(attempt.state)) {
          pending = true;
          continue;
        }
        if (attempt.state !== "completed") return { kind: "none" };
        const review = this.localPass(attempt.id, attempt.output_json);
        if (!review) return { kind: "none" };
        if (purpose === "publication" && match
          && (match.treeOid !== review.publicationTree || match.baseRef !== review.baseRef)) return { kind: "none" };
        match ??= { submissionId: submission.id, attemptId: attempt.id,
          treeOid: review.publicationTree, baseRef: review.baseRef };
      }
      if (pending) return { kind: "pending" };
      return match ? { kind: "passed", match } : { kind: "none" };
    }
    return { kind: "none" };
  }

  private repositoryReaderNodes(version: WorkflowVersion) {
    return new Set(version.graph.nodes.filter(n => workflowNodeReadsRepository(n, true)).map(n => n.id));
  }

  private submissionsWithActiveReaders(runId: string, readers: ReadonlySet<string> | null) {
    // Older rounds can still own a reader after End. Read only its durable node
    // and state, including when its historical attempt payload cannot be decoded.
    const pending = this.db.prepare(`SELECT a.submission_id, a.node_id FROM workflow_submissions s
      JOIN workflow_node_attempts a ON a.submission_id=s.id
      WHERE s.run_id=? AND a.state IN ('queued','running','retry_wait','waiting')`).all(runId);
    return new Set(pending.filter(row => !readers || readers.has(String(row.node_id))).map(row => String(row.submission_id)));
  }

  private releaseFinishedRoundClaims(run: WorkflowRunMetadata, now: number, throughRound: number | null) {
    const runId = run.id;
    const version = this.getWorkflowVersionById(run.workflowVersionId);
    const readers = version ? this.repositoryReaderNodes(version) : null;
    if (readers?.size) {
      // The cutoff accounts for recovery and reattachment, even when a finished
      // round's submission still says failed. Running and waiting readers settle themselves.
      const closed = !workflowRunIsOpen(run.status);
      this.db.prepare(`UPDATE workflow_node_attempts AS a SET state='cancelled', error=COALESCE(?, 'submission_' || s.status),
        retry_at=NULL, finished_at=COALESCE(a.finished_at,?), updated_at=?
        FROM workflow_submissions s WHERE s.id=a.submission_id AND s.run_id=?
          AND (? IS NULL OR s.round<=?)
          AND a.state IN ('queued','retry_wait') AND a.node_id IN (SELECT value FROM json_each(?))`).run(
        closed ? `run_${run.status}` : null, now, now, runId, throughRound, throughRound, JSON.stringify([...readers]));
    }
    const retained = this.submissionsWithActiveReaders(runId, readers);
    this.db.prepare(`UPDATE workflow_repository_snapshot_claims SET state='released', released_at=?
      WHERE submission_id IN (SELECT id FROM workflow_submissions WHERE run_id=? AND (? IS NULL OR round<=?)) AND state!='released'
        AND submission_id NOT IN (SELECT value FROM json_each(?))`).run(now, runId, throughRound, throughRound, JSON.stringify([...retained]));
  }

  /** A new full or Inspector-only round ends the previous reattachment requirement.
   * Event order also handles older runs whose feedback already overwrote their phase. */
  currentRoundReattachment(runId: string): { priorNoteKey: string; noteKey: string } | null {
    const row = this.db.prepare(`SELECT json_extract(payload_json,'$.priorNoteKey') AS priorNoteKey,
        json_extract(payload_json,'$.noteKey') AS noteKey FROM (
          SELECT event_kind, payload_json FROM workflow_events WHERE run_id=?
            AND event_kind IN ('binding_reattached','submission_created','inspector_persona_bypass_used')
          ORDER BY id DESC LIMIT 1
        ) WHERE event_kind='binding_reattached'`).get(runId);
    return row ? { priorNoteKey: String(row.priorNoteKey), noteKey: String(row.noteKey) } : null;
  }

  /**
   * Claim the one recovery note for a stop of a run. `true` exactly once per (run, phase, round),
   * across restarts: the primary key is the dedupe, so a re-evaluated run answers `false`.
   */
  claimRecoveryNote(runId: string, phase: string, round: number, now = Date.now()): boolean {
    return this.transact(db => db.prepare(
      "INSERT OR IGNORE INTO workflow_recovery_notes (run_id, phase, round, sent_at) VALUES (?, ?, ?, ?)",
    ).run(runId, phase, round, now).changes === 1);
  }

  /** Full history, including requests outside the detail's 200-event window.
   * A submission trigger alone is a receipt with no events. */
  requestHistory(runId: string, requestId: string): WorkflowEvent[] | null {
    return this.transact(db => {
      const rows = db.prepare(`SELECT * FROM workflow_events WHERE run_id = ?
        AND json_valid(payload_json) AND json_extract(payload_json, '$.requestId') = ? ORDER BY id`).all(runId, requestId);
      if (rows.length) return rows.map(parseWorkflowEventRow);
      // A trigger key is the request id itself or ends in :<request id>, never a mere substring.
      const submission = db.prepare(`SELECT 1 FROM workflow_submissions WHERE run_id = ?
        AND (trigger_key = ? OR substr(trigger_key, -(length(?) + 1)) = ':' || ?) LIMIT 1`).get(runId, requestId, requestId, requestId);
      return submission ? [] : null;
    });
  }

  /**
   * The run's current round as its summary reports it (`currentRoundSql`, the same expression),
   * read without opening a submission's payload.
   */
  currentRound(runId: string): number {
    return this.transact(db => Number((db.prepare(
      `SELECT ${currentRoundSql("?")} AS round`,
    ).get(runId) as { round: number }).round));
  }

  /** A notification can fail only after the stop commits. Annotate that exact
   * stop without changing its verdict, finish time or a newer run state. */
  explainInspectorNoteFailure(runId: string, attemptId: string, reason: string): void {
    this.transact(db => {
      const run = this.getRunMetadata(runId);
      if (!run) return;
      const { detail, gate } = decodeWorkflowRunLifecycle(runLifecycleRecord(run));
      if (detail.kind !== "command_action_required" || detail.block.failedAttemptId !== attemptId) return;
      const error = detail.block.error + " Recovery note could not be queued at this stop because " + reason + ".";
      const now = Date.now();
      this.mutate(() => {
        db.prepare("UPDATE workflow_node_attempts SET error=?, updated_at=? WHERE id=? AND state='error'")
          .run(error, now, attemptId);
      }, () => ({ kind: "attempt", id: attemptId, now }));
      this.setRunState(runId, "blocked", "command_action_required", withInspectorGate({
        nodeId: detail.block.nodeId, attempts: detail.block.attempts, failedAttemptId: attemptId, error,
      }, gate), now);
    });
  }

  /** Whether this stop's note has already been queued. */
  recoveryNoteRecorded(runId: string, phase: string, round: number): boolean {
    return this.transact(db => db.prepare(
      "SELECT 1 FROM workflow_recovery_notes WHERE run_id=? AND phase=? AND round=?",
    ).get(runId, phase, round) !== undefined);
  }

  releaseUnusedRepositoryClaims(runId: string): void {
    this.transact(db => {
      let claims = db.prepare(`SELECT s.id, s.round, s.segment FROM workflow_submissions s
        JOIN workflow_repository_snapshot_claims c ON c.submission_id=s.id
        WHERE s.run_id=? AND c.state!='released' ORDER BY s.round, s.segment`).all(runId);
      if (!claims.length) return;
      const run = this.getRunMetadata(runId);
      if (!run) return;
      if (!workflowRunIsOpen(run.status)) {
        this.releaseFinishedRoundClaims(run, Date.now(), null);
        return;
      }
      const current = this.latestSubmissionMetadata(runId)!;
      // A new round always captures the checkout. Segments within the current
      // round, including a pending recovery child, can still inherit its input.
      const requiresFresh = run.currentPhase === "reattached_resubmit_required" || !!this.currentRoundReattachment(runId);
      const returned = current.status === "waiting_for_session" || requiresFresh;
      const recoverable = returned && !requiresFresh
        // Apply the phase gate once the run parks. Its return may still be committing,
        // or an interrupted delivery may resume Persona feedback on the same input.
        && (run.status !== "waiting_for_session" || canOfferEvidenceRecovery(run, current))
        && recoveryFromFrozenEvidence(this, this.mustRun(runId), this.mustSubmission(current.id));
      const finished = current.status === "completed" || (returned && !recoverable);
      const throughRound = finished ? current.round : current.round - 1;
      if (Number(claims[0]!.round) <= throughRound) {
        this.releaseFinishedRoundClaims(run, Date.now(), throughRound);
        claims = claims.filter(claim => Number(claim.round) > throughRound);
      }
      if (recoverable || (current.refinementReason === "evidence_recovery"
        && (current.status === "capturing" || current.status === "failed"))) return;
      const first = claims[0];
      if (!first) return;
      // A durable Inspector pass may also release the current round before End.
      const candidates = db.prepare(`SELECT s.id FROM workflow_submissions s WHERE run_id=?
        AND mode='full_workflow' AND (round,segment)>=(?,?)
        AND (refinement_reason='session_action' OR EXISTS (SELECT 1 FROM workflow_node_attempts a
          WHERE a.submission_id=s.id AND a.state='completed' AND json_extract(a.output_json,'$.localInspector.status')='passed'))
        ORDER BY round DESC, segment DESC`).all(runId, first.round!, first.segment!);
      if (!candidates.length) return;
      const version = this.getWorkflowVersionById(run.workflowVersionId);
      if (!version) return;
      let reviewed: WorkflowSubmission | null = null;
      for (const candidate of candidates) {
        const submission = this.mustSubmission(String(candidate.id));
        const review = this.recordedLocalReview(submission, version, "cleanup");
        if (review.kind === "passed" && (review.match.submissionId === submission.id
          || submission.refinementReason === "session_action")) {
          reviewed = submission;
          break;
        }
      }
      if (!reviewed) return;
      const latest = this.latestSubmission(runId)!;
      const readers = this.repositoryReaderNodes(version);
      const retained = this.submissionsWithActiveReaders(runId, readers);
      for (const claim of claims) {
        if (Number(claim.round) > reviewed.round
          || (Number(claim.round) === reviewed.round && Number(claim.segment) > reviewed.segment)) break;
        const id = String(claim.id);
        // The captured child can see its parent's review before its own activation commits.
        if (id === latest.id && latest.refinementReason === "session_action"
          && !["running", "completed", "waiting_for_session", "cancelled"].includes(latest.status)) continue;
        if (retained.has(id)) continue;
        if (id === latest.id && latest.status !== "completed" && latest.status !== "cancelled") {
          if (this.hasRemainingRepositoryConsumer(latest, version, this.listAttempts(id), readers)) continue;
          // The Persona verdict may already be durable while its return to Session is pending.
          if (recoveryFromFrozenEvidence(this, this.mustRun(runId), latest)) continue;
        }
        db.prepare("UPDATE workflow_repository_snapshot_claims SET state='released', released_at=? WHERE submission_id=?")
          .run(Date.now(), id);
      }
    });
  }

  pendingRepositoryCleanup(runId?: string): string[] {
    const query = "SELECT digest FROM workflow_repository_artifacts WHERE state='cleanup_pending' AND cleanup_error IS NULL";
    const rows = runId === undefined ? this.db.prepare(query).all()
      : this.db.prepare(query + ` AND digest IN (SELECT c.digest FROM workflow_repository_snapshot_claims c
        JOIN workflow_submissions s ON s.id=c.submission_id WHERE s.run_id=?)`).all(runId);
    return rows.map(row => String(row.digest));
  }

  private hasRemainingRepositoryConsumer(
    submission: WorkflowSubmission,
    version: WorkflowVersion,
    attempts: WorkflowNodeAttempt[],
    readers: ReadonlySet<string>,
  ): boolean {
    const { nodes, edges } = version.graph;
    const start = submission.refinementReason === "session_action" ? submission.continuationNodeId
      : nodes.find(n => n.kind === "session")?.id;
    if (!start) return true;
    const latest = new Map(attempts.map(a => [a.nodeId, a]));
    const received = new Set(this.listReceipts(submission.id).map(r => r.edgeId));
    const selected = new Map(edges.filter(e => received.has(e.id)).map(e => [e.source, e.sourcePort]));
    // A segment starts at Session or at the action that captured its continuation. Each
    // subsequent Session or Session Action leaves this snapshot. Until a decision has a
    // receipt, keep every possible outgoing route, including across interrupted joins.
    const pending = edges.filter(e => e.source === start).map(e => e.target);
    const visited = new Set<string>();
    while (pending.length) {
      const target = pending.pop()!;
      if (visited.has(target)) continue;
      visited.add(target);
      const completed = latest.get(target)?.state === "completed";
      const node = nodes.find(n => n.id === target);
      // A pending verdict on ready evidence may qualify for same-round re-review,
      // which inherits this input even when the node itself has no repository access.
      const canRequestRecovery = submission.readiness?.status === "ready" && node?.kind === "persona";
      if (!completed && (readers.has(target) || canRequestRecovery)) return true;
      if (node?.kind === "session" || node?.kind === "session_action") continue;
      const port = completed ? selected.get(target) : undefined;
      for (const edge of edges) {
        if (edge.source === target && (!port || port === edge.sourcePort)) pending.push(edge.target);
      }
    }
    return false;
  }

  hasActiveRepositoryClaim(submissionId: string) {
    return Boolean(this.db.prepare(`SELECT 1 FROM workflow_repository_snapshot_claims c
      JOIN workflow_repository_artifacts a ON a.digest=c.digest AND a.state='ready'
      WHERE c.submission_id=? AND c.state='active'`).get(submissionId));
  }

  private activateReadySubmissionClaim(submission: WorkflowSubmission, now: number): void {
    if (submission.status === "running") {
      if (!this.hasActiveRepositoryClaim(submission.id)) throw new Error("The submitted repository claim is unavailable");
      return;
    }
    const claim = this.db.prepare("SELECT digest FROM workflow_repository_snapshot_claims WHERE submission_id=? AND state='provisional'").get(submission.id);
    if (!claim || !submission.repositoryFingerprint) throw new Error("The submitted repository claim is unavailable");
    // Both callers hold the readiness decision transaction. Re-enter the capture
    // transition with its already frozen inputs before activating the waiting claim.
    if (submission.status === "waiting_for_evidence_readiness") this.setSubmissionState(submission.id, "capturing", now);
    this.commitRepositoryCaptureActivation({
      submissionId: submission.id, digest: String(claim.digest),
      capture: {
        context: submission.context, evidence: submission.evidence, fingerprint: submission.evidenceFingerprint,
        repositoryFingerprint: submission.repositoryFingerprint, readiness: submission.readiness ?? null,
      },
    }, now);
  }

  commitRepositoryCaptureActivation(
    input: { submissionId: string; digest: string; capture: Required<SubmissionCapture> },
    now = Date.now(),
  ): WorkflowSubmission {
    return transaction(this.db, () => {
      if (this.mustSubmission(input.submissionId).status !== "capturing")
        throw new Error("Repository submission activation conflict");
      const activated = this.db.prepare(`
        UPDATE workflow_repository_snapshot_claims SET state='active', activated_at=?
        WHERE submission_id=? AND digest=? AND state='provisional'
          AND EXISTS (SELECT 1 FROM workflow_repository_artifacts WHERE digest=? AND state='ready')
      `).run(now, input.submissionId, input.digest, input.digest);
      if (activated.changes !== 1) throw new Error("Repository claim activation conflict");
      return this.updateSubmissionCapture(input.submissionId, { ...input.capture, status: "running" }, now);
    });
  }

  setSubmissionState(
    id: string,
    status: WorkflowSubmission["status"],
    now = Date.now(),
  ): WorkflowSubmission {
    const terminal = ["completed", "cancelled", "failed"].includes(status);
    this.db.prepare(
      `UPDATE workflow_submissions SET status = ?, updated_at = ?,
              completed_at = CASE WHEN ? THEN COALESCE(completed_at, ?) ELSE NULL END
        WHERE id = ? AND status NOT IN ('completed', 'cancelled', 'failed')`,
    ).run(status, now, terminal ? 1 : 0, now, id);
    return this.mustSubmission(id);
  }

  /** Retire queued work on stale decisions, and park only after running work has settled. */
  holdSubmissionForOperatorDecisions(runId: string, submissionId: string, error: string, now: number,
    unsentAction?: { attemptId: string; refusedDeliveryId?: string }):
    "draining" | "parked" | null {
    return this.transact((db) => {
      const run = this.getRunMetadata(runId);
      const latest = this.latestSubmissionMetadata(runId);
      if (!run || latest?.id !== submissionId || latest.status !== "running") return null;
      const waitingToDeliver = run.status === "waiting_for_action" || (run.status === "blocked"
        && (run.currentPhase === "delivery_blocked" || run.currentPhase === "delivery_refused"));
      if (run.status !== "running" && !(unsentAction && waitingToDeliver)) return null;
      const hold = this.operatorDecisionRefreshReason(runId, submissionId);
      const detail = { submissionId, error: hold ?? error };
      if (unsentAction) {
        const action = this.getAttempt(unsentAction.attemptId);
        if (action?.state !== "waiting" || action.submissionId !== submissionId || !action.sessionAction) return null;
        const deliveries = this.listDeliveriesForAttempt(action.id);
        // Once a write might have reached the session, keep the existing confirmation and
        // recovery path. Only the writer can prove that its sending packet was never pasted.
        if (deliveries.some(delivery => delivery.deliveredAt !== null || delivery.state === "delivered"
            || delivery.state === "uncertain"
            || (delivery.state === "sending" && delivery.id !== unsentAction.refusedDeliveryId))) return null;
        for (const delivery of deliveries) {
          if (delivery.state !== "cancelled") this.setDeliveryState(delivery.id, "cancelled", detail.error, now);
        }
        this.finishAttempt(action.id, { state: "cancelled", error: detail.error, output: action.output }, now);
      }
      if (hold === null) this.appendEvent(runId, "submission_operator_decisions_stale", detail, now);
      const cancelled = db.prepare(`UPDATE workflow_node_attempts
        SET state = 'cancelled', error = ?, retry_at = NULL, updated_at = ?, finished_at = ?
        WHERE submission_id = ? AND state IN ('queued', 'retry_wait')`).run(detail.error, now, now, submissionId);
      // A check may still own a pooled worktree. Its normal completion and cleanup paths
      // must settle before the run can offer another submission.
      if (db.prepare("SELECT 1 FROM workflow_node_attempts WHERE submission_id = ? AND state = 'running' LIMIT 1")
        .get(submissionId)) {
        if (unsentAction && waitingToDeliver && !db.prepare(
          "SELECT 1 FROM workflow_node_attempts WHERE submission_id = ? AND state = 'waiting' LIMIT 1",
        ).get(submissionId)) {
          // The action no longer owns the wait. The Check must settle through the running path.
          this.setRunState(runId, "running", "persona_review", inspectorGateState(run) as unknown as WorkflowJson, now);
        }
        return unsentAction || hold === null || Number(cancelled.changes) > 0 ? "draining" : null;
      }
      this.setSubmissionState(submissionId, "waiting_for_session", now);
      this.setRunState(runId, "waiting_for_session", WORKFLOW_OPERATOR_DECISION_REFRESH_PHASE,
        withInspectorGate(detail, inspectorGateState(run)), now);
      return "parked";
    });
  }

  submissionRequiresOperatorDecisionRefresh(runId: string, submissionId: string): boolean {
    return this.operatorDecisionRefreshReason(runId, submissionId) !== null;
  }

  /** Retire a stale feedback packet only while the writer can prove it was never sent. */
  retireUnsentDecisionFeedback(deliveryId: string, error: string, neverPasted: boolean, now = Date.now()): boolean {
    return this.transact(() => {
      const delivery = this.getDelivery(deliveryId);
      if (delivery?.kind !== "persona_feedback" || delivery.deliveredAt !== null
          || !(delivery.state === "prepared" || delivery.state === "refused"
            || (neverPasted && delivery.state === "sending"))) return false;
      this.setDeliveryState(deliveryId, "cancelled", error, now);
      const run = this.getRunMetadata(delivery.runId);
      const latest = this.latestSubmissionMetadata(delivery.runId);
      if (!run || latest?.id !== delivery.submissionId || latest.status !== "waiting_for_session"
          || (run.status !== "waiting_for_session" && !(run.status === "blocked"
            && (run.currentPhase === "delivery_blocked" || run.currentPhase === "delivery_refused")))) return true;
      const detail = { submissionId: latest.id, error };
      if (!this.submissionRequiresOperatorDecisionRefresh(run.id, latest.id)) {
        this.appendEvent(run.id, "submission_operator_decisions_stale", detail, now);
      }
      this.setRunState(run.id, "waiting_for_session", WORKFLOW_OPERATOR_DECISION_REFRESH_PHASE,
        withInspectorGate(detail, inspectorGateState(run)), now);
      return true;
    });
  }

  operatorDecisionRefreshReason(runId: string, submissionId: string): string | null {
    const row = this.db.prepare(`SELECT json_extract(payload_json, '$.error') AS error FROM workflow_events
      WHERE run_id = ? AND event_kind = 'submission_operator_decisions_stale'
        AND json_extract(payload_json, '$.submissionId') = ? LIMIT 1`).get(runId, submissionId) as { error: string } | undefined;
    return row?.error ?? null;
  }

  /** Compact decision identity for resumption without reopening the frozen context. */
  submissionOperatorAnswerSummary(runId: string, submissionId: string): { count: number; digest: string | null } {
    const row = this.db.prepare(`SELECT
        COALESCE(json_extract(payload_json, '$.operatorAnswerCount'), 0) AS count,
        json_extract(payload_json, '$.operatorAnswersDigest') AS digest
      FROM workflow_events WHERE run_id = ? AND event_kind = 'submission_captured'
        AND json_extract(payload_json, '$.submissionId') = ? ORDER BY id DESC LIMIT 1`)
      .get(runId, submissionId) as { count: number; digest: string | null } | undefined;
    return row ?? { count: 0, digest: null };
  }

  /**
   * The exact artifact an externally sourced run is entitled to review, or null.
   *
   * The expectation has to be DURABLE, not merely re-validated per call: the idempotency key
   * names a result, and a retry that supplied a different commit under that same key would
   * resume the same submission against evidence nobody selected - and after completion would
   * be answered as idempotent success for a commit this run never saw. Pinned once, the run
   * carries its own answer to "which artifact was this?" across restarts.
   *
   * It is written by `createInitialSubmission`, inside that transaction, and is deliberately
   * not writable afterwards: a second entry point would be the two-step window again. It
   * lives in the event ledger rather than a column because it is written exactly once and
   * only ever read back for comparison - the same shape as the other once-only facts here.
   */
  externalExpectationFor(runId: string): WorkflowCaptureExpectation | null {
    const row = this.db.prepare(
      `SELECT json_extract(payload_json, '$.expectedHeadSha') AS expected_head_sha
         FROM workflow_events
        WHERE run_id = ? AND event_kind = 'external_expectation_pinned'
        ORDER BY id ASC LIMIT 1`,
    ).get(runId) as { expected_head_sha: string | null } | undefined;
    if (!row?.expected_head_sha) return null;
    // requireCleanWorktree is the literal true in the wire type, so the pin restates the
    // requirement rather than storing a choice; there is no stored value that could relax it.
    return { expectedHeadSha: row.expected_head_sha, requireCleanWorktree: true };
  }

  /**
   * Return one blocked submission to evidence capture without starting a second family.
   *
   * The externally sourced path needs this and `reviveFailedSubmission` cannot serve it:
   * that one resumes a submission whose evidence is already captured and whose graph work
   * failed, so it lands in `running`. Here the capture itself is what did not happen - the
   * caller's artifact was not the one on disk, or a restart interrupted the read - and the
   * retry has to redo exactly that. Guarded on the exact blocking phases the capture path
   * produces, so nothing else can re-enter capture, and it reuses the same run, round,
   * submission and model-call ledger rather than minting new ones.
   */
  resumeCapture(
    runId: string,
    submissionId: string,
    expectedPhases: readonly string[],
    now = Date.now(),
  ): { run: WorkflowRun; submission: WorkflowSubmission } | null {
    if (expectedPhases.length === 0) return null;
    const placeholders = expectedPhases.map(() => "?").join(", ");
    return transaction(this.db, () => {
      const submissionChanged = this.db.prepare(
        `UPDATE workflow_submissions
            SET status = 'capturing', updated_at = ?, completed_at = NULL
          WHERE id = ? AND run_id = ? AND status = 'failed'
            AND EXISTS (
              SELECT 1 FROM workflow_runs
               WHERE id = ? AND status = 'blocked' AND current_phase IN (${placeholders})
            )`,
      ).run(now, submissionId, runId, runId, ...expectedPhases);
      if (Number(submissionChanged.changes) !== 1) return null;
      assertRunLifecycle(runId, "capturing", "capturing", null);
      const runChanged = this.db.prepare(
        `UPDATE workflow_runs
            SET status = 'capturing', current_phase = 'capturing', gate_state_json = NULL,
                updated_at = ?, completed_at = NULL
          WHERE id = ? AND status = 'blocked' AND current_phase IN (${placeholders})`,
      ).run(now, runId, ...expectedPhases);
      if (Number(runChanged.changes) !== 1) {
        throw new Error(`Workflow run ${runId} left its blocked capture phase mid-transaction`);
      }
      this.appendEvent(runId, "capture_resumed", { submissionId }, now);
      return { run: this.mustRun(runId), submission: this.mustSubmission(submissionId) };
    });
  }

  reviveFailedSubmission(
    id: string,
    runId: string,
    expectedPhase: string,
    now = Date.now(),
  ): WorkflowSubmission | null {
    const changed = this.db.prepare(
      `UPDATE workflow_submissions
          SET status = 'running', updated_at = ?, completed_at = NULL
        WHERE id = ? AND run_id = ? AND status = 'failed'
          AND EXISTS (
            SELECT 1 FROM workflow_runs
             WHERE id = ? AND current_phase = ?
               AND status IN ('waiting_for_session', 'blocked')
          )`,
    ).run(now, id, runId, runId, expectedPhase);
    return Number(changed.changes) === 1 ? this.mustSubmission(id) : null;
  }

  /**
   * Reserve the child evidence segment one completed session action authorizes.
   *
   * The reservation and the capture are deliberately SEPARATE transactions. Capture shells
   * out to git and may call a model, which cannot happen inside a SQLite write; reserving
   * first is what makes "exactly one child segment" a database fact rather than a promise
   * about how fast the daemon is. `(run_id, round, segment)` is UNIQUE, so a second reserver
   * loses the insert rather than opening a rival branch of the run.
   *
   * Idempotent in both directions: a reservation recorded on the attempt is returned as-is,
   * and a `trigger_key` that already exists resolves to the same row. Retrying after a crash
   * therefore resumes the reserved continuation instead of creating a second one.
   */
  reserveSessionActionContinuation(
    input: WorkflowContinuationInput,
  ): WorkflowContinuationReservation {
    return transaction(this.db, () => {
      const attempt = this.getAttempt(input.attemptId);
      if (!attempt || attempt.state !== "waiting" || !attempt.sessionAction) {
        return { ok: false, reason: "attempt_not_waiting" } as const;
      }
      const parent = this.getSubmission(attempt.submissionId);
      if (!parent) return { ok: false, reason: "attempt_not_waiting" } as const;
      const run = this.getRun(parent.runId);
      if (!run || ["completed", "cancelled", "failed"].includes(run.status)) {
        return { ok: false, reason: "run_terminal" } as const;
      }
      // Idempotency is resolved BEFORE the supersede check, and the order is load-bearing.
      // A successful reservation makes the CHILD the run's latest submission, so asking
      // "is the parent still latest?" first would make every resume after a crash - the one
      // path this reservation exists to survive - look like a stale completion and refuse.
      const state = this.sessionActionState(attempt);
      const existing = (state?.continuationSubmissionId
        ? this.getSubmission(state.continuationSubmissionId)
        : null) ?? this.submissionByTrigger(input.triggerKey);
      if (existing) {
        // When an earlier hold returned the run to `waiting_for_action` while the reserved
        // child submission remained `capturing` (for example after a digest-backed pre-seal hold),
        // resuming the reservation must restore `capturing` so `captureAndActivate` can re-enter.
        if (existing.status === "capturing" && run.status !== "capturing") {
          this.db.prepare(
            `UPDATE workflow_node_attempts SET output_json = ?, updated_at = ?
              WHERE id = ? AND state = 'waiting'`,
          ).run(
            JSON.stringify({
              ...(state ?? {
                wait: "capturing" as const,
                deliveryId: null,
                anchor: null,
                pickedUpAt: null,
                settledAt: null,
                expectation: null,
                continuationSubmissionId: null,
                blocked: null,
              }),
              wait: "capturing",
              continuationSubmissionId: existing.id,
            } satisfies SessionActionAttemptState),
            input.now,
            attempt.id,
          );
          this.setRunState(
            parent.runId,
            "capturing",
            "session_action_capture",
            { nodeId: attempt.nodeId, attemptId: attempt.id, submissionId: existing.id },
            input.now,
          );
        }
        return { ok: true, submission: existing, parent, idempotent: true } as const;
      }
      // Only now, for a genuinely NEW reservation: the action ran against the parent's
      // evidence, so a newer segment means something else already moved this run on and this
      // completion is stale.
      const latest = this.latestSubmissionForRun(parent.runId);
      if (!latest || latest.id !== parent.id) {
        return { ok: false, reason: "parent_superseded" } as const;
      }
      // Same round, next segment. `round` is untouched on purpose: an action never spends
      // repair budget, however many of them one round executes.
      this.insertSubmissionInTransaction({
        id: input.submissionId,
        runId: parent.runId,
        round: parent.round,
        origin: {
          kind: "session_action",
          segment: parent.segment + 1,
          parentSubmissionId: parent.id,
          nodeId: attempt.nodeId,
          nodeAttemptId: attempt.id,
        },
        mode: parent.mode,
        triggerSource: parent.triggerSource,
        triggerKey: input.triggerKey,
        context: {},
        evidence: {},
        now: input.now,
      });
      const updated = this.db.prepare(
        `UPDATE workflow_node_attempts SET output_json = ?, updated_at = ?
          WHERE id = ? AND state = 'waiting'`,
      ).run(
        JSON.stringify({
          ...(state ?? {
            wait: "capturing" as const,
            deliveryId: null,
            anchor: null,
            pickedUpAt: null,
            settledAt: null,
            expectation: null,
            continuationSubmissionId: null,
            blocked: null,
          }),
          wait: "capturing",
          continuationSubmissionId: input.submissionId,
        } satisfies SessionActionAttemptState),
        input.now,
        attempt.id,
      );
      if (Number(updated.changes) !== 1) {
        throw new Error(`Session action attempt ${attempt.id} stopped waiting mid-reservation`);
      }
      this.setRunState(
        parent.runId,
        "capturing",
        "session_action_capture",
        { nodeId: attempt.nodeId, attemptId: attempt.id, submissionId: input.submissionId },
        input.now,
      );
      this.appendEvent(parent.runId, "session_action_continuation_reserved", {
        parentSubmissionId: parent.id,
        submissionId: input.submissionId,
        nodeId: attempt.nodeId,
        attemptId: attempt.id,
        round: parent.round,
        segment: parent.segment + 1,
      }, input.now);
      return {
        ok: true,
        submission: this.mustSubmission(input.submissionId),
        parent,
        idempotent: false,
      } as const;
    });
  }

  /**
   * Close the action attempt and seed its `complete` route into the captured child segment,
   * in one transaction.
   *
   * The two writes belong together: an attempt marked complete without its receipt strands
   * the run with no node left to activate, and a receipt without a completed attempt would
   * let recovery prepare a second delivery for work that already happened.
   */
  completeSessionActionContinuation(input: {
    attemptId: string;
    submissionId: string;
    receipts: Array<{ edgeId: string; payload: WorkflowJson }>;
    warnings?: SessionActionWarning[];
    now: number;
  }): { attempt: WorkflowNodeAttempt; submission: WorkflowSubmission } | null {
    return transaction(this.db, () => {
      const attempt = this.getAttempt(input.attemptId);
      if (!attempt || attempt.state !== "waiting") return null;
      const child = this.getSubmission(input.submissionId);
      if (!child || child.continuationNodeAttemptId !== attempt.id || !["capturing", "running"].includes(child.status)) return null;
      const state = this.sessionActionState(attempt);
      const warnings = [...(state?.warnings ?? []), ...(input.warnings ?? [])]
        .filter((warning, index, all) =>
          all.findIndex((candidate) =>
            candidate.code === warning.code && candidate.detail === warning.detail) === index);
      const completed = this.finishAttempt(attempt.id, {
        state: "completed",
        output: workflowJson({
          outcome: "complete",
          action: attempt.sessionAction?.name ?? null,
          completion: attempt.sessionAction?.completion.kind ?? null,
          continuationSubmissionId: child.id,
          anchor: state?.anchor ?? null,
          pickedUpAt: state?.pickedUpAt ?? null,
          settledAt: state?.settledAt ?? null,
          // Carried past completion rather than dropped with the waiting state, because it is
          // the only durable record of WHAT WAS OBSERVED. A finished `pull_request` action whose
          // expectation went with its wait state can say it completed and nothing else - not
          // which pull request, not at which commit - which is exactly the audit question run
          // detail and a diagnostic are asked afterwards.
          expectation: state?.expectation ?? null,
          warnings,
        }),
        error: null,
      }, input.now);
      for (const receipt of input.receipts) {
        this.addReceipt(child.id, receipt.edgeId, attempt.id, receipt.payload, input.now);
      }
      this.appendEvent(child.runId, "session_action_completed", {
        nodeId: attempt.nodeId,
        attemptId: attempt.id,
        submissionId: child.id,
        parentSubmissionId: child.parentSubmissionId,
        receipts: input.receipts.map((receipt) => receipt.edgeId),
        warningCount: warnings.length,
      }, input.now);
      for (const warning of warnings) {
        this.appendEvent(child.runId, "session_action_warning", {
          nodeId: attempt.nodeId,
          attemptId: attempt.id,
          submissionId: child.id,
          code: warning.code,
          detail: warning.detail,
        }, input.now);
      }
      return { attempt: completed, submission: this.mustSubmission(child.id) };
    });
  }

  /**
   * Stop a waiting action attempt for a reason that is not the graph's business.
   *
   * A block, never a verdict: it carries an action-specific code, leaves the run's repair
   * budget untouched, and writes no receipt, so nothing downstream reads it as work the
   * session was asked to redo.
   */
  blockSessionActionAttempt(input: {
    attemptId: string;
    code: string;
    detail: string;
    now: number;
  }): WorkflowNodeAttempt | null {
    return transaction(this.db, () => {
      const attempt = this.getAttempt(input.attemptId);
      if (!attempt || attempt.state !== "waiting") return null;
      const state = this.sessionActionState(attempt);
      const finished = this.finishAttempt(attempt.id, {
        state: "error",
        // The observation state is KEPT beside the block, so run detail can still say how
        // far the action got - sent, picked up, settled - rather than only that it stopped.
        output: workflowJson({
          ...state,
          blocked: { code: input.code, detail: input.detail },
        }),
        error: `${input.code}: ${input.detail}`,
      }, input.now);
      const submission = this.getSubmission(attempt.submissionId);
      if (submission) {
        this.setRunState(submission.runId, "blocked", "session_action_blocked", {
          nodeId: attempt.nodeId,
          attemptId: attempt.id,
          code: input.code,
          detail: input.detail,
        }, input.now);
        this.appendEvent(submission.runId, "session_action_blocked", {
          nodeId: attempt.nodeId,
          attemptId: attempt.id,
          code: input.code,
          detail: input.detail,
        }, input.now);
      }
      return finished;
    });
  }

  private frozenChecksJson(input: WorkflowAttemptInsert): string | null {
    if (!input.checkEvidence) return null;
    if (input.persona) return JSON.stringify(input.checkEvidence);
    // Check the pinned graph, including custom workflows, and the policy at capture.
    // A queued Check has no execution reservation yet. Live flags cannot identify its role.
    const submission = this.mustSubmission(input.submissionId);
    const run = this.getRunMetadata(submission.runId);
    const node = run && this.getWorkflowVersionById(run.workflowVersionId)?.graph.nodes.find(n => n.id === input.nodeId);
    if (input.sessionAction || node?.kind !== "check" || node.slot !== "inspector"
      || WorkflowContextSnapshotSchema.safeParse(submission.context).data?.evidence.localInspectorPolicy !== "reviewer-v1") {
      throw new WorkflowRowError("workflow_node_attempts", input.id,
        "only a Persona or reviewer-v1 Local Inspector attempt may carry frozen Check evidence");
    }
    return JSON.stringify({ inspectorNodeId: node.id, submissionId: submission.id, checks: input.checkEvidence });
  }

  insertAttempt(input: WorkflowAttemptInsert): WorkflowNodeAttempt {
    return this.mutate(() => {
      if (input.reviewInput && (!input.persona || input.reviewInput.submissionId !== input.submissionId)) {
        throw new Error("Persona review input must identify its owning attempt submission");
      }
      this.db.prepare(
        `INSERT OR IGNORE INTO workflow_node_attempts (
           id, submission_id, node_id, attempt, state, persona_snapshot_json,
           session_action_snapshot_json, operator_directive_json, check_evidence_json, review_input_json, runner_id,
           model_id, verdict_json, output_json, retry_at, input_fingerprint, error,
           created_at, updated_at, started_at, finished_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
      ).run(
        input.id,
        input.submissionId,
        input.nodeId,
        input.attempt,
        input.state,
        input.persona === null ? null : JSON.stringify(input.persona),
        input.sessionAction ? JSON.stringify(input.sessionAction) : null,
        this.frozenChecksJson(input),
        input.reviewInput ? JSON.stringify(WorkflowPersonaReviewInputSchema.parse(input.reviewInput)) : null,
        // The waiting attempt's observation state is written WITH the row, not after it: a
        // daemon that stopped between the two would leave an attempt nothing can tell apart
        // from one whose packet was already prepared.
        input.sessionActionState ? JSON.stringify(input.sessionActionState) : null,
        input.retryAt ?? null,
        input.inputFingerprint,
        input.error ?? null,
        input.now,
        input.now,
      );
      const attempt = this.attemptForNode(input.submissionId, input.nodeId, input.attempt);
      if (!attempt) throw new Error(`Workflow attempt ${input.id} disappeared after insert`);
      return attempt;

    }, (result) => ({ kind: "attempt", id: result.id, now: input.now }));
  }

  /**
   * The action attempts of one run that are still waiting, oldest first.
   *
   * Joined through submissions and runs rather than read per submission, because recovery's
   * question is fleet-wide: "which action attempts does this daemon owe work to?" Terminal
   * runs are excluded so a cancelled run's waiting rows never wake an observer.
   */
  listWaitingActionAttempts(runId?: string): WorkflowNodeAttempt[] {
    const rows = runId
      ? this.db.prepare(
          `SELECT a.* FROM workflow_node_attempts a
             JOIN workflow_submissions s ON s.id = a.submission_id
            WHERE a.state = 'waiting' AND s.run_id = ?
            ORDER BY a.created_at ASC, a.id ASC`,
        ).all(runId)
      : this.db.prepare(
          `SELECT a.* FROM workflow_node_attempts a
             JOIN workflow_submissions s ON s.id = a.submission_id
             JOIN workflow_runs r ON r.id = s.run_id
            WHERE a.state = 'waiting'
              AND r.status NOT IN ('completed', 'cancelled', 'failed')
            ORDER BY a.created_at ASC, a.id ASC`,
        ).all();
    return (rows as unknown[]).map(parseWorkflowNodeAttemptRow);
  }

  sessionActionPullRequestRecheck(
    run: WorkflowRunMetadata,
    options: { submissionId: string | null; attempts?: readonly WorkflowNodeAttempt[]; attemptId?: string;
      binding?: Pick<WorkflowBinding, "state" | "sessionId"> },
  ): { kind: "available"; attemptId: string } | { kind: "session_unavailable" } | null {
    if (run.status !== "waiting_for_action" || run.currentPhase !== "session_action" || !options.submissionId) return null;
    const attempt = (options.attempts ?? this.listAttempts(options.submissionId)).find(attempt =>
      attempt.submissionId === options.submissionId
      && (!options.attemptId || attempt.id === options.attemptId) && attempt.state === "waiting"
      && attempt.sessionAction?.completion.kind === "pull_request"
      && this.sessionActionState(attempt)?.wait === "awaiting_pull_request");
    if (!attempt) return null;
    const binding = options.binding ?? this.getBinding(run.bindingId);
    return binding?.sessionId && binding.state === "active"
      ? { kind: "available", attemptId: attempt.id }
      : { kind: "session_unavailable" };
  }

  /**
   * Waiting action attempts whose packet was CONFIRMED SENT into one session.
   *
   * Joined through the delivery rather than through the binding, because the question this
   * answers is "which packets is this pane still owed a turn for?" - and the delivery is the
   * only row that records which session actually received one. A prepared-but-unsent packet
   * is deliberately excluded: nothing was typed, so no activity in that pane can be pickup.
   */
  waitingActionAttemptsForSession(sessionId: string): WorkflowNodeAttempt[] {
    return (this.db.prepare(
      `SELECT a.* FROM workflow_node_attempts a
         JOIN workflow_deliveries d ON d.node_attempt_id = a.id
         JOIN workflow_submissions s ON s.id = a.submission_id
         JOIN workflow_runs r ON r.id = s.run_id
        WHERE a.state = 'waiting'
          AND d.note_key IN (SELECT note_key FROM workflow_bindings WHERE session_id = ? AND state = 'active')
          AND d.state = 'delivered'
          AND r.status NOT IN ('completed', 'cancelled', 'failed')
        ORDER BY a.created_at ASC, a.id ASC`,
    ).all(sessionId) as unknown[]).map(parseWorkflowNodeAttemptRow).filter((attempt) => {
      const delivery = this.listDeliveriesForAttempt(attempt.id).find((d) => d.state === "delivered");
      return Boolean(delivery && runtimeTransferConnects(delivery.sessionId, sessionId, delivery.noteKey, this.db));
    });
  }

  /**
   * Return a blocked action attempt to `waiting`, on explicit operator authority.
   *
   * The one backwards transition this runtime allows, and it exists for exactly one caller:
   * an operator resolving an uncertain delivery as `mark_delivered`. The observer blocks an
   * uncertain action rather than guessing whether its instruction landed - so without a way
   * back, saying "it landed" would be an answer the run could no longer act on.
   *
   * Guarded on the attempt being blocked by a DELIVERY, never on any other block code: a lost
   * session or an unavailable adapter is not something marking a packet delivered can fix.
   */
  reopenSessionActionAttempt(
    attemptId: string,
    anchor: SessionActionDeliveryAnchor,
    now = Date.now(),
  ): WorkflowNodeAttempt | null {
    return transaction(this.db, () => {
      const attempt = this.getAttempt(attemptId);
      if (!attempt || attempt.state !== "error" || !attempt.sessionAction) return null;
      const parsed = SessionActionAttemptStateSchema.safeParse(attempt.output);
      const state = parsed.success ? parsed.data : null;
      if (!state?.blocked || !["delivery_refused", "delivery_uncertain"].includes(state.blocked.code)) {
        return null;
      }
      const changed = this.db.prepare(
        `UPDATE workflow_node_attempts
            SET state = 'waiting', error = NULL, finished_at = NULL, output_json = ?,
                updated_at = ?
          WHERE id = ? AND state = 'error'`,
      ).run(
        JSON.stringify({
          ...state,
          wait: "awaiting_pickup",
          deliveryId: anchor.deliveryId,
          anchor,
          blocked: null,
        } satisfies SessionActionAttemptState),
        now,
        attemptId,
      );
      return Number(changed.changes) === 1 ? this.mustAttempt(attemptId) : null;
    });
  }

  /**
   * The action attempt a `session_lost` block can be re-checked from, or null.
   *
   * Only the attempt the run is CURRENTLY blocked on, only when it is the newest attempt of its
   * node, and only while the binding is still active and names a session. A lost session is a
   * fact about the pane, not about the work: once the same conversation is back, observing the
   * action again is the honest next step, and it spends no repair round. Shared by the run's
   * recovery projection and by the runtime that performs the re-check, so the button and the
   * route cannot disagree.
   */
  recoverableLostSessionAction(run: WorkflowRunMetadata): WorkflowNodeAttempt | null {
    if (run.status !== "blocked" || run.currentPhase !== "session_action_blocked") return null;
    const detail = run.gateState;
    if (!detail || Array.isArray(detail) || typeof detail !== "object") return null;
    if (detail.code !== "session_lost" || typeof detail.attemptId !== "string") return null;
    const attempt = this.getAttempt(detail.attemptId);
    if (!attempt || attempt.state !== "error" || !attempt.sessionAction) return null;
    const submission = this.getSubmission(attempt.submissionId);
    if (!submission || submission.runId !== run.id || submission.round < this.reviewStartRound(run.id)) return null;
    if (this.latestAttemptForNode(submission.id, attempt.nodeId)?.id !== attempt.id) return null;
    const parsed = SessionActionAttemptStateSchema.safeParse(attempt.output);
    if (!parsed.success || parsed.data.blocked?.code !== "session_lost") return null;
    const binding = this.getBinding(run.bindingId);
    if (binding?.state !== "active" || !binding.sessionId) return null;
    if (this.bindingOwnerRefusal(binding, binding.sessionId, binding.noteKey)) return null;
    // A delivered packet was typed into one session. Re-checking it is only honest while the
    // binding still reaches that session - itself, or a successor through a committed runtime
    // transfer, which is how a binding legitimately moves with its action. A binding moved to
    // another session any other way would reopen an attempt the observer must block again.
    const anchor = parsed.data.anchor;
    if (anchor && !runtimeTransferConnects(anchor.sessionId, binding.sessionId, anchor.noteKey, this.db)) {
      return null;
    }
    return attempt;
  }

  /**
   * Return a `session_lost` action attempt to `waiting`, and its run to the action wait.
   *
   * The second backwards transition this runtime allows, beside `reopenSessionActionAttempt`.
   * It keeps every observation the attempt had already made - its delivery, anchor and pickup -
   * because none of them was wrong: the session was only unavailable when the observer looked.
   * Nothing is typed here and no round is spent; the action observer picks the attempt up
   * again from its durable anchor on its next pass.
   */
  reopenLostSessionActionAttempt(input: {
    runId: string;
    attemptId: string;
    source: "session_returned" | "operator";
    requestId: string | null;
    now: number;
  }): WorkflowNodeAttempt | null {
    return transaction(this.db, () => {
      const run = this.getRun(input.runId);
      if (!run || this.recoverableLostSessionAction(run)?.id !== input.attemptId) return null;
      const attempt = this.mustAttempt(input.attemptId);
      const state = SessionActionAttemptStateSchema.parse(attempt.output);
      const changed = this.db.prepare(
        `UPDATE workflow_node_attempts
            SET state = 'waiting', error = NULL, finished_at = NULL, output_json = ?,
                updated_at = ?
          WHERE id = ? AND state = 'error'`,
      ).run(
        JSON.stringify({
          ...state,
          blocked: null,
          sessionMissingSince: null,
        } satisfies SessionActionAttemptState),
        input.now,
        input.attemptId,
      );
      if (Number(changed.changes) !== 1) return null;
      this.setRunState(run.id, "waiting_for_action", "session_action", {
        nodeId: attempt.nodeId,
        attemptId: attempt.id,
        ...(state.deliveryId ? { deliveryId: state.deliveryId } : {}),
      }, input.now);
      this.appendEvent(run.id, "session_action_rechecked", {
        attemptId: attempt.id,
        nodeId: attempt.nodeId,
        source: input.source,
        ...(input.requestId ? { requestId: input.requestId } : {}),
      }, input.now);
      return this.mustAttempt(input.attemptId);
    });
  }

  /** Find the current positively unsent packet. Its refusal determines whether it can be sent again. */
  refusedSessionAction(
    run: WorkflowRunMetadata,
  ): { attempt: WorkflowNodeAttempt; delivery: WorkflowDelivery } | null {
    if (run.status !== "blocked") return null;
    if (!["session_action_blocked", "delivery_refused", "delivery_blocked"].includes(run.currentPhase)) return null;
    const detail = run.gateState && !Array.isArray(run.gateState) && typeof run.gateState === "object"
      ? run.gateState : null;
    const submission = this.latestSubmissionIdentity(run.id);
    const binding = this.getBinding(run.bindingId);
    // Only Live sends a re-armed packet; Preview offers no send to answer with.
    if (!submission || binding?.state !== "active" || !binding.sessionId || binding.deliveryMode !== "live") return null;
    for (const attempt of this.listAttempts(submission.id)) {
      if (!attempt.sessionAction || this.latestAttemptForNode(submission.id, attempt.nodeId)?.id !== attempt.id) continue;
      const parsed = SessionActionAttemptStateSchema.safeParse(attempt.output);
      if (!parsed.success || !parsed.data.deliveryId) continue;
      const blockedByRefusal = attempt.state === "error" && parsed.data.blocked?.code === "delivery_refused";
      if (attempt.state !== "waiting" && !blockedByRefusal) continue;
      if (run.currentPhase === "session_action_blocked"
        ? detail?.attemptId !== attempt.id || detail.code !== "delivery_refused"
        : typeof detail?.deliveryId === "string" && detail.deliveryId !== parsed.data.deliveryId) continue;
      const delivery = this.getDelivery(parsed.data.deliveryId);
      if (delivery?.state !== "refused" || delivery.nodeAttemptId !== attempt.id) continue;
      if (delivery.sessionId !== binding.sessionId || delivery.noteKey !== binding.noteKey) continue;
      if (this.listDeliveriesForAttempt(attempt.id).some((other) => other.id !== delivery.id
        && ["prepared", "sending", "delivered", "uncertain"].includes(other.state))) continue;
      return { attempt, delivery };
    }
    return null;
  }

  recoverableRefusedSessionAction(run: WorkflowRunMetadata) {
    const found = this.refusedSessionAction(run);
    return found?.delivery.freshReviewCause ? null : found;
  }

  /** Return a refused action to `awaiting_send` and its same packet row to `prepared`, in one
   * transaction, so a stop right after it leaves a packet startup recovery offers exactly once. */
  rearmRefusedSessionAction(input: {
    runId: string;
    deliveryId: string;
    requestId: string | null;
    now: number;
  }): { attempt: WorkflowNodeAttempt; delivery: WorkflowDelivery } | null {
    return this.mutate(() => {
      const run = this.getRun(input.runId);
      const found = run ? this.recoverableRefusedSessionAction(run) : null;
      if (!run || !found || found.delivery.id !== input.deliveryId) return null;
      const state = SessionActionAttemptStateSchema.parse(found.attempt.output);
      const reopened = this.db.prepare(
        `UPDATE workflow_node_attempts
            SET state = 'waiting', error = NULL, finished_at = NULL, output_json = ?, updated_at = ?
          WHERE id = ? AND state IN ('waiting', 'error')`,
      ).run(JSON.stringify({
        ...state, wait: "awaiting_send", anchor: null, blocked: null, sessionMissingSince: null,
      } satisfies SessionActionAttemptState), input.now, found.attempt.id);
      const prepared = this.db.prepare(
        `UPDATE workflow_deliveries SET state = 'prepared', error = NULL, updated_at = ?
          WHERE id = ? AND state = 'refused'`,
      ).run(input.now, found.delivery.id);
      if (Number(reopened.changes) !== 1 || Number(prepared.changes) !== 1) {
        throw new Error("A refused session action changed while it was being re-armed");
      }
      this.setRunState(run.id, "waiting_for_action", "session_action", {
        nodeId: found.attempt.nodeId,
        attemptId: found.attempt.id,
        deliveryId: found.delivery.id,
        ...(found.attempt.sessionAction ? { action: found.attempt.sessionAction.name } : {}),
      }, input.now);
      this.appendEvent(run.id, "session_action_redelivery_armed", {
        attemptId: found.attempt.id,
        nodeId: found.attempt.nodeId,
        deliveryId: found.delivery.id,
        priorError: found.delivery.error,
        ...(input.requestId ? { requestId: input.requestId } : {}),
      }, input.now);
      return { attempt: this.mustAttempt(found.attempt.id), delivery: this.mustDelivery(found.delivery.id) };
    }, (result) => result ? [
      { kind: "attempt", id: result.attempt.id, now: input.now },
      { kind: "delivery", id: result.delivery.id, now: input.now },
    ] : null);
  }

  private mustAttempt(id: string): WorkflowNodeAttempt {
    const attempt = this.getAttempt(id);
    if (!attempt) throw new Error(`Workflow attempt ${id} is missing`);
    return attempt;
  }

  /** One waiting action attempt's durable observation state, or null when it has none. */
  sessionActionState(attempt: WorkflowNodeAttempt): SessionActionAttemptState | null {
    if (attempt.sessionAction === null) return null;
    const parsed = SessionActionAttemptStateSchema.safeParse(attempt.output);
    return parsed.success ? parsed.data : null;
  }

  /**
   * Advance a waiting action attempt's observation state without finishing it.
   *
   * Guarded on `state = 'waiting'` so a completed, cancelled or blocked attempt can never be
   * moved backwards by an observer that was already in flight when the attempt resolved.
   */
  updateSessionActionState(
    attemptId: string,
    state: SessionActionAttemptState,
    now = Date.now(),
  ): WorkflowNodeAttempt | null {
    return this.mutate(() => {
      const changed = this.db.prepare(
        `UPDATE workflow_node_attempts
            SET output_json = ?, updated_at = ?
          WHERE id = ? AND state = 'waiting'`,
      ).run(JSON.stringify(state), now, attemptId);
      return Number(changed.changes) === 1 ? this.getAttempt(attemptId) : null;

    }, (result) => result ? { kind: "attempt", id: attemptId, now } : null);
  }

  getAttempt(id: string): WorkflowNodeAttempt | null {
    const row = this.db.prepare(`SELECT * FROM workflow_node_attempts WHERE id = ?`).get(id);
    return row ? parseWorkflowNodeAttemptRow(row) : null;
  }

  attemptForNode(submissionId: string, nodeId: string, attempt: number): WorkflowNodeAttempt | null {
    const row = this.db.prepare(
      `SELECT * FROM workflow_node_attempts
        WHERE submission_id = ? AND node_id = ? AND attempt = ?`,
    ).get(submissionId, nodeId, attempt);
    return row ? parseWorkflowNodeAttemptRow(row) : null;
  }

  latestAttemptForNode(submissionId: string, nodeId: string): WorkflowNodeAttempt | null {
    const row = this.db.prepare(
      `SELECT * FROM workflow_node_attempts
        WHERE submission_id = ? AND node_id = ? ORDER BY attempt DESC LIMIT 1`,
    ).get(submissionId, nodeId);
    return row ? parseWorkflowNodeAttemptRow(row) : null;
  }

  /**
   * Claim one execution of a Command against its per-run budget, or refuse.
   *
   * Scoped to the COMMAND SLOT, not to the node that named it. The budget is stored with the
   * command and an operator reads it as "the test suite runs once per run", so two check nodes
   * both resolving to `test` spend ONE shared allowance - the second is skipped even inside
   * the same round. Scoping it per node would let a graph that gates on `test` twice execute
   * it twice under a limit of one, which is the setting not being enforced at the level it is
   * configured at.
   *
   * A RESERVATION rather than a count taken beforehand, and that is what makes a shared budget
   * hold. Two checks in one stage run concurrently, so a caller that counted, awaited its
   * command and only then recorded the execution would let both read the same zero and both
   * run. Here the count and the claim are one synchronous transaction: `check_run_slot` is
   * written before this returns, so the sibling asking a moment later sees it. Nothing can
   * interleave between them - the daemon holds one `DatabaseSync` connection and every
   * statement in this block is synchronous, so there is no await for another attempt to run
   * inside.
   *
   * Counts reservations, never attempts or outcomes. An attempt that never reached a command -
   * an unconfigured slot, an unauthorized repository, a budget already spent - never reserves,
   * so a round in which nothing ran costs nothing. An attempt whose state is `error` is
   * excluded because an infrastructure failure is the same execution asked again rather than a
   * second one, and its retry must not be refused a budget the first try never really spent;
   * `cancelled` is excluded because a submission that stopped discards the answer it bought.
   * CodeRabbit keeps charged claims even on error or cancellation. Its runner explicitly
   * releases claims for infrastructure failures, while vendor failures can still spend a slot.
   * Local Inspector keeps claims once its provider returned, even if the returned verdict,
   * its repository evidence, its audit or post-review processing is rejected.
   *
   * `round >= epoch` implements the two operator escape hatches. A null epoch counts the whole
   * run, which is both the pre-column behaviour and the behaviour of a run nobody intervened in.
   */
  reserveCheckRun(
    runId: string,
    attemptId: string,
    slot: string,
    maxRuns: number,
    epochRound: number | null,
  ): { granted: boolean; spent: number } {
    return transaction(this.db, () => {
      const row = this.db.prepare(
        `SELECT COUNT(*) AS n
           FROM workflow_node_attempts a
           JOIN workflow_submissions s ON s.id = a.submission_id
          WHERE s.run_id = ?
            AND a.check_run_slot = ?
            AND s.round >= ?
            AND ${countedCheckRun}
            AND a.id <> ?`,
      ).get(runId, slot, Math.max(epochRound ?? 0, this.reviewStartRound(runId)), attemptId) as { n: number };
      const spent = Number(row.n);
      // The shared rule, applied here rather than restated: it clamps a `maxRuns` of zero or
      // below toward running, so a hand-edited catalog row cannot switch a gate off forever.
      if (checkRunBudgetSpent(spent, maxRuns)) return { granted: false, spent };
      this.db
        .prepare(`UPDATE workflow_node_attempts SET check_run_slot = ? WHERE id = ?`)
        .run(slot, attemptId);
      return { granted: true, spent };
    });
  }

  /**
   * Return a claim the check runner determined did not consume an execution slot.
   *
   * Refused for a Local Inspector attempt whose provider returned: the runner sees only that
   * its review threw, and the durable return record is what says an execution was bought.
   */
  releaseCheckRun(attemptId: string, slot: string): boolean {
    return this.db.prepare(
      `UPDATE workflow_node_attempts AS a
          SET check_run_slot = NULL
        WHERE a.id = ? AND a.state = 'running' AND a.check_run_slot = ?
          AND NOT (a.check_run_slot = 'inspector' AND (${inspectorReviewReturned} OR EXISTS (
            SELECT 1 FROM workflow_inspector_recovery p JOIN workflow_inspector_operations o USING(attempt_id)
              WHERE p.attempt_id=a.id AND o.state='running')))`,
    ).run(attemptId, slot).changes === 1;
  }

  /**
   * Re-scope one run's spent executions of one Command after a session configured `command`.
   *
   * The run budget bounds re-proving a command, and an execution of an argv the repository
   * never provided proved nothing about the change. Without this, a session that configures
   * the right command for its repository resubmits into a gate already skipped as
   * `budget_spent`, and the command it was asked to fix never runs in this run at all.
   *
   * Two rules keep that from becoming a way around `maxRuns`:
   *
   * - Only a MISFIT execution is forgiven: one whose outcome recorded `misfitSignal`, the
   *   launcher refusing a target, script or recipe the repository does not have. A command
   *   that actually ran is never returned, whatever is configured afterwards.
   * - Spending stays with the argv that spent it. A forgiven reservation is marked rather than
   *   erased, and configuring an argv RESTORES its own forgiven reservations. So switching
   *   A -> B -> A gives A back exactly what it had spent, and re-confirming the command that
   *   already ran forgives nothing. Each argv gets at most `maxRuns` executions in a run.
   *
   * The mark is a `check_run_slot` value no slot can have, so `reserveCheckRun` and
   * `checkRunsSpent` stop counting it without knowing it exists. Finished attempts only: a
   * reservation still `running` is an execution in flight.
   */
  forgiveCheckRuns(
    runId: string,
    slot: string,
    command: readonly string[],
  ): { forgiven: number; restored: number } {
    const forgivenSlot = `${FORGIVEN_CHECK_RUN_PREFIX}${slot}`;
    const argv = JSON.stringify(command);
    return transaction(this.db, () => {
      const inRun = `submission_id IN (SELECT id FROM workflow_submissions WHERE run_id = ?)`;
      const restored = Number(this.db.prepare(
        `UPDATE workflow_node_attempts
            SET check_run_slot = ?
          WHERE check_run_slot = ?
            AND ${inRun}
            AND json_extract(output_json, '$.command') = json(?)`,
      ).run(slot, forgivenSlot, runId, argv).changes);
      const forgiven = Number(this.db.prepare(
        `UPDATE workflow_node_attempts
            SET check_run_slot = ?
          WHERE check_run_slot = ?
            AND state <> 'running'
            AND ${inRun}
            AND json_extract(output_json, '$.misfitSignal') IS NOT NULL
            AND json_extract(output_json, '$.command') IS NOT NULL
            AND json_extract(output_json, '$.command') <> json(?)`,
      ).run(forgivenSlot, slot, runId, argv).changes);
      return { forgiven, restored };
    });
  }

  /**
   * Reservations a run has already spent on one Command, for a reader that is not claiming one.
   *
   * Used for reporting and tests. Execution decisions must use `reserveCheckRun` so
   * concurrent callers cannot spend the same allowance.
   */
  checkRunsSpent(runId: string, slot: string, epochRound: number | null): number {
    const row = this.db.prepare(
      `SELECT COUNT(*) AS n
         FROM workflow_node_attempts a
         JOIN workflow_submissions s ON s.id = a.submission_id
        WHERE s.run_id = ?
          AND a.check_run_slot = ?
          AND s.round >= ?
          AND ${countedCheckRun}`,
    ).get(runId, slot, Math.max(epochRound ?? 0, this.reviewStartRound(runId))) as { n: number };
    return Number(row.n);
  }

  /** A capture replay uses the review decision recorded when this submission was reserved. */
  submissionAllowsUnchangedReview(submissionId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM workflow_events
      WHERE run_id = (SELECT run_id FROM workflow_submissions WHERE id = ?)
        AND event_kind = 'submission_created'
        AND json_extract(payload_json, '$.submissionId') = ?
        AND (json_extract(payload_json, '$.freshPublishedReview') = 1
          OR json_extract(payload_json, '$.allowUnchanged') = 1) LIMIT 1`)
      .get(submissionId, submissionId);
  }

  failedJudgeRoundsBefore(runId: string, nodeId: string, beforeRound: number): number {
    const row = this.db.prepare(`SELECT COUNT(DISTINCT s.round) AS count
      FROM workflow_submissions s JOIN workflow_node_attempts a ON a.submission_id = s.id
      WHERE s.run_id = ? AND s.round < ? AND a.node_id = ?
        AND s.round >= (SELECT attachment_start_round FROM workflow_runs WHERE id=s.run_id)
        AND a.state = 'completed' AND a.runner_id IS NOT NULL
        AND json_extract(a.verdict_json, '$.verdict') = 'fail'`).get(runId, beforeRound, nodeId) as { count: number };
    return row.count;
  }

  skippedJudgeRepairLimit(runId: string, nodeId: string): number | null {
    const row = this.db.prepare(`SELECT json_extract(a.output_json, '$.judgeRepairSkip') AS budget
      FROM workflow_submissions s JOIN workflow_node_attempts a ON a.submission_id = s.id
      WHERE s.run_id = ? AND a.node_id = ? AND a.state = 'completed'
        AND s.round >= (SELECT attachment_start_round FROM workflow_runs WHERE id=s.run_id)
        AND json_type(a.output_json, '$.judgeRepairSkip') = 'integer'
      LIMIT 1`).get(runId, nodeId) as { budget: number } | undefined;
    return row?.budget ?? null;
  }

  /** The newest executed verdict must pass, and pre-publication-review passes cannot cross
   * the durable fresh-review boundary recorded atomically with its root submission. */
  priorPassedJudge(runId: string, nodeId: string, beforeRound: number): WorkflowNodeAttempt | null {
    const row = this.db.prepare(
      `SELECT a.* FROM workflow_node_attempts a
       JOIN workflow_submissions s ON s.id = a.submission_id
       WHERE s.run_id = ? AND s.round < ? AND a.node_id = ?
         AND s.round >= (SELECT review_start_round FROM workflow_runs WHERE id=s.run_id)
         AND s.round >= COALESCE((
           SELECT MAX(json_extract(payload_json, '$.round')) FROM workflow_events
           WHERE run_id = s.run_id AND event_kind = 'submission_created'
             AND json_extract(payload_json, '$.freshPublishedReview') = 1
         ), 0)
         -- An intent the operator applied to the run (editable intent, phase 3) earns every
         -- judge a fresh run: no pass from the round in progress then, or earlier, stands.
         AND s.round > COALESCE((
           SELECT MAX(after_round) FROM workflow_run_intent_adoptions WHERE run_id = s.run_id
         ), 0)
         AND a.state = 'completed' AND a.persona_snapshot_json IS NOT NULL
         AND a.runner_id IS NOT NULL
       ORDER BY s.round DESC, s.segment DESC, a.attempt DESC LIMIT 1`,
    ).get(runId, beforeRound, nodeId);
    if (!row) return null;
    const attempt = parseWorkflowNodeAttemptRow(row);
    return verifiedMemberVerdict("persona", attempt) === "pass" ? attempt : null;
  }

  /** Latest attempt per node without loading verdicts, prompts, logs or evidence. */
  pendingAttemptSummaries(submissionId: string) {
    return this.db.prepare(`SELECT a.id, a.node_id AS nodeId, a.attempt, a.state,
        a.created_at AS createdAt, a.updated_at AS updatedAt, a.retry_at AS retryAt, a.started_at AS startedAt
      FROM workflow_node_attempts a
      WHERE a.submission_id = ? AND a.state <> 'completed'
        AND NOT EXISTS (SELECT 1 FROM workflow_node_attempts newer
          WHERE newer.submission_id = a.submission_id AND newer.node_id = a.node_id AND newer.attempt > a.attempt)
      ORDER BY a.created_at, a.id LIMIT ?`).all(submissionId, WORKFLOW_LIMITS.graphNodes) as unknown as
      Pick<WorkflowNodeAttempt, "id" | "nodeId" | "attempt" | "state" | "createdAt" | "updatedAt" | "retryAt" | "startedAt">[];
  }

  listAttempts(submissionId: string): WorkflowNodeAttempt[] {
    return (this.db.prepare(
      `SELECT * FROM workflow_node_attempts
        WHERE submission_id = ? ORDER BY created_at ASC, node_id ASC, attempt ASC`,
    ).all(submissionId) as unknown[]).map(parseWorkflowNodeAttemptRow);
  }

  /** Local Inspector needs outstanding findings to verify a repair, even outside
   * the new diff. Only that history follows the attachment. Execution allowances
   * and reusable results still start at the current checkout's review round. */
  listCheckAttemptsWithExecutionClaim(runId: string, nodeId: string, slot: WorkflowCheckSlot, minimumRound = 0): WorkflowNodeAttempt[] {
    return (this.db.prepare(
      `SELECT a.* FROM workflow_node_attempts a
         JOIN workflow_submissions s ON s.id = a.submission_id
         JOIN workflow_runs r ON r.id = s.run_id
        WHERE s.run_id = ? AND a.node_id = ? AND a.check_run_slot = ?
          AND s.round >= ?
          AND s.round >= CASE WHEN a.check_run_slot='inspector' THEN r.attachment_start_round ELSE r.review_start_round END
          AND (a.check_run_slot <> 'inspector' OR ${countedCheckRun})
        ORDER BY s.round DESC, s.segment DESC, a.created_at DESC, a.attempt DESC`,
    ).all(runId, nodeId, slot, minimumRound) as unknown[]).map(parseWorkflowNodeAttemptRow);
  }

  /** Every attempt for a run in the same evidence and attempt order as per-submission reads. */
  listAttemptsForRun(runId: string): WorkflowNodeAttempt[] {
    const attempts = (this.db.prepare(
      `SELECT a.* FROM workflow_node_attempts a
         JOIN workflow_submissions s ON s.id = a.submission_id
        WHERE s.run_id = ?
        ORDER BY s.round ASC, s.segment ASC,
                 a.created_at ASC, a.node_id ASC, a.attempt ASC`,
    ).all(runId) as unknown[]).map(parseWorkflowNodeAttemptRow);
    const rows = this.db.prepare(
      `SELECT * FROM workflow_command_artifacts WHERE run_id = ? ORDER BY attempt_id, kind`,
    ).all(runId) as Array<{
      id: string; attempt_id: string; kind: "stdout" | "stderr" | "findings";
      retained_bytes: number; observed_bytes: number; dropped_bytes: number;
      sha256: string | null; capture_state: "complete" | "partial";
      availability: "retained" | "pruned" | "unavailable";
      unavailable_reason: string | null;
    }>;
    const byAttempt = new Map<string, WorkflowCommandArtifactDescriptor[]>();
    for (const row of rows) {
      const items = byAttempt.get(row.attempt_id) ?? [];
      items.push({
        id: row.id, kind: row.kind, retainedBytes: row.retained_bytes,
        observedBytes: row.observed_bytes, droppedBytes: row.dropped_bytes,
        sha256: row.sha256, captureState: row.capture_state,
        availability: row.availability, unavailableReason: row.unavailable_reason,
      });
      byAttempt.set(row.attempt_id, items);
    }
    return attempts.map((attempt) => {
      const commandArtifacts = byAttempt.get(attempt.id);
      return commandArtifacts ? { ...attempt, commandArtifacts } : attempt;
    });
  }

  hasInspectorReservation(id: string) {
    return !!this.db.prepare("SELECT 1 FROM workflow_node_attempts WHERE id=? AND check_run_slot='inspector'").get(id);
  }

  inspectorLoginWaits() {
    return this.db.prepare(`SELECT a.id, r.id AS runId, a.retry_at AS retryAt FROM workflow_runs r
      JOIN workflow_submissions s ON s.run_id=r.id AND s.status='failed'
      JOIN workflow_node_attempts a ON a.submission_id=s.id AND a.check_run_slot='inspector'
      WHERE r.status='blocked' AND r.current_phase='command_action_required'
        AND a.state='error' AND a.retry_at IS NOT NULL`).all() as Array<{ id: string; runId: string; retryAt: number }>;
  }

  /** Move the login check without rewriting the time the preflight failed. */
  rescheduleInspectorLogin(id: string, output: WorkflowJson, retryAt: number, now: number) {
    this.mutate(() => {
      this.db.prepare(`UPDATE workflow_node_attempts SET retry_at=?, output_json=?, updated_at=?
        WHERE id=? AND state='error' AND check_run_slot='inspector'`).run(retryAt, JSON.stringify(output), now, id);
    }, () => ({ kind: "attempt", id, now }));
  }

  dueInspectorAttempts(now: number) {
    return this.db.prepare(`SELECT a.id FROM workflow_inspector_recovery p
      JOIN workflow_node_attempts a ON a.id=p.attempt_id
      JOIN workflow_submissions s ON s.id=a.submission_id AND s.status='running'
      JOIN workflow_runs r ON r.id=s.run_id AND r.status='running'
      WHERE a.state='running' OR (a.state='retry_wait' AND a.retry_at<=?)`)
      .all(now).map(row => String(row.id));
  }

  // Keep the LEFT JOIN. Planning can be interrupted before a recovery row
  // exists. Only an interruption can resume immediately without a recorded
  // delay. A crash after the ledger commit must still honor its wake.
  waitForInspector(id: string, now: number, source: "persisted" | "interruption") {
    return this.transact(db => {
      const row = db.prepare(`SELECT p.wake FROM workflow_node_attempts a
        JOIN workflow_submissions s ON s.id=a.submission_id JOIN workflow_runs r ON r.id=s.run_id
        LEFT JOIN workflow_inspector_recovery p ON p.attempt_id=a.id
        WHERE a.id=? AND a.state='running' AND s.status='running' AND r.status='running'`).get(id);
      if (!row) return "inactive";
      const retryAt = row.wake === null && source === "interruption" ? now : row.wake;
      if (typeof retryAt !== "number" || !Number.isSafeInteger(retryAt)) return "missing_wake";
      this.finishAttempt(id, { state: "retry_wait", retryAt }, now);
      return "waiting";
    });
  }

  listRunnableAttempts(now = Date.now(), options?: { includeDisabledBackoff: boolean }): WorkflowNodeAttempt[] {
    return (this.db.prepare(
      `SELECT a.* FROM workflow_node_attempts a
         JOIN workflow_submissions s ON s.id = a.submission_id
         JOIN workflow_runs r ON r.id = s.run_id
        WHERE a.state IN ('queued', 'retry_wait')
          AND (a.retry_at IS NULL OR a.retry_at <= ?
            OR (CASE WHEN ? AND json_valid(r.disabled_nodes_json)
                THEN a.node_id IN (SELECT value FROM json_each(r.disabled_nodes_json)) ELSE 0 END))
          AND s.status = 'running' AND r.status = 'running'
        ORDER BY a.created_at ASC, a.id ASC`,
    ).all(now, Number(!!options?.includeDisabledBackoff)) as unknown[]).map(parseWorkflowNodeAttemptRow);
  }

  listAttemptsDueAfter(now = Date.now()): number | null {
    const row = this.db.prepare(
      `SELECT MIN(a.retry_at) AS retry_at FROM workflow_node_attempts a
         JOIN workflow_submissions s ON s.id = a.submission_id
         JOIN workflow_runs r ON r.id = s.run_id
        WHERE a.state = 'retry_wait' AND a.retry_at > ?
          AND s.status = 'running' AND r.status = 'running'`,
    ).get(now) as { retry_at: number | null } | undefined;
    return row?.retry_at ?? null;
  }

  /**
   * Take an attempt from queued to running, atomically, so two pumps cannot both run it.
   *
   * `runner` and `model` are NULLABLE because not every node kind is a model call: a Check
   * runs a command the operator configured, and stamping it with a provider it never used
   * would put a fiction in front of whoever reads the run. The columns were already
   * nullable; only this signature insisted otherwise.
   */
  claimAttempt(
    id: string,
    runner: LlmRunnerId | null,
    model: string | null,
    now = Date.now(),
    /** Recorded with the model it was resolved for; null is the provider default. */
    effort: ThinkingLevel | null = null,
    /** A configured level the model could not run, recorded so the drop stays visible. */
    effortUnsupported: ThinkingLevel | null = null,
  ): WorkflowNodeAttempt | null {
    return this.mutate(() => {
      const row = this.db.prepare("SELECT * FROM workflow_node_attempts WHERE id = ?").get(id);
      if (!row) return null;
      const initial = parseWorkflowNodeAttemptRow(row);
      if (!["queued", "retry_wait"].includes(initial.state)) return null;
      let snapshot: WorkflowPersonaDirectiveSnapshot | null = null;
      if (initial.persona && row.operator_directive_json == null) {
        const submission = this.getSubmission(initial.submissionId);
        const run = submission ? this.getRun(submission.runId) : null;
        const active = run?.personaDirectives?.find((item) => item.nodeId === initial.nodeId);
        snapshot = active ? directiveSnapshot(active) : null;
      }
      const result = this.db.prepare(
        `UPDATE workflow_node_attempts
            SET state = 'running', runner_id = ?, model_id = ?, effort = ?, effort_unsupported = ?,
                started_at = ?,
                updated_at = ?, retry_at = NULL,
                operator_directive_json = COALESCE(operator_directive_json, ?)
          WHERE id = ? AND state IN ('queued', 'retry_wait')`,
      ).run(
        runner,
        model,
        effort,
        effortUnsupported,
        now,
        now,
        snapshot ? JSON.stringify(snapshot) : null,
        id,
      );
      return Number(result.changes) === 1 ? this.getAttempt(id) : null;
    }, (result) => result ? { kind: "attempt", id: result.id, now } : null);
  }

  /**
   * Release an unstarted execution at the instance deadline without consuming its retry state.
   * If an earlier execution used no directive, store JSON null for that frozen absence.
   * SQL NULL lets the first execution capture the operator's current directive.
   */
  deferAttempt(id: string, previous: WorkflowNodeAttempt, options: { keepClaimedDirective?: boolean } = {}): void {
    this.mutate(() => {
      this.db.prepare(`UPDATE workflow_node_attempts
        SET state = ?, retry_at = ?, started_at = ?, finished_at = ?, error = ?,
            runner_id = ?, model_id = ?, effort = ?, effort_unsupported = ?,
            operator_directive_json = CASE
              WHEN ? OR operator_directive_json = 'null' THEN COALESCE(operator_directive_json, 'null')
              ELSE ?
            END
        WHERE id = ? AND state = 'running'`).run(
        previous.state, previous.retryAt, previous.startedAt, previous.finishedAt, previous.error,
        previous.runner, previous.model, previous.effort ?? null, previous.effortUnsupported ?? null,
        options.keepClaimedDirective && previous.persona ? 1 : 0,
        previous.operatorDirective ? JSON.stringify(previous.operatorDirective) : null, id,
      );
    }, () => ({ kind: "attempt", id, now: Date.now() }));
  }

  finishAttempt(
    id: string,
    input: {
      state: WorkflowNodeAttempt["state"];
      verdict?: WorkflowJson | null;
      output?: WorkflowJson | null;
      error?: string | null;
      retryAt?: number | null;
      failureKind?: WorkflowNodeAttempt["failureKind"];
    },
    now = Date.now(),
  ): WorkflowNodeAttempt {
    return this.mutate(() => {
      this.db.prepare(
        `UPDATE workflow_node_attempts
            SET state = ?, verdict_json = ?, output_json = ?, error = ?, retry_at = ?, failure_kind = ?,
                updated_at = ?, finished_at = ?
          WHERE id = ?`,
      ).run(
        input.state,
        input.verdict === undefined || input.verdict === null ? null : JSON.stringify(input.verdict),
        input.output === undefined || input.output === null ? null : JSON.stringify(input.output),
        input.error ?? null,
        input.retryAt ?? null,
        input.failureKind ?? null,
        now,
        input.state === "retry_wait" ? null : now,
        id,
      );
      const attempt = this.getAttempt(id);
      if (!attempt) throw new Error(`Workflow attempt ${id} disappeared after update`);
      return attempt;

    }, (result) => ({ kind: "attempt", id: result.id, now }));
  }

  /** Release a completed judge without changing when its review finished. */
  releasePausedJudgeAttempt(id: string, verdict: PersonaVerdict, output: WorkflowJson, now: number): void {
    this.mutate(() => {
      this.db.prepare(`UPDATE workflow_node_attempts SET verdict_json = ?, output_json = ?, updated_at = ?
        WHERE id = ? AND state = 'completed'`).run(JSON.stringify(verdict), JSON.stringify(output), now, id);
    }, () => ({ kind: "attempt", id, now }));
  }

  finishAttemptWithReceipts(
    id: string,
    input: {
      verdict: WorkflowJson;
      output: WorkflowJson;
      error?: string;
      receipts: Array<{ edgeId: string; payload: WorkflowJson }>;
      /** The judge's own verdict and the call that gave it, for that call's spend. */
      judged?: { callId: string; verdict: PersonaVerdict["verdict"] };
    },
    now = Date.now(),
  ): WorkflowNodeAttempt {
    return transaction(this.db, () => {
      if (input.judged) setSpendVerdict(input.judged.callId, input.judged.verdict);
      const attempt = this.finishAttempt(id, {
        state: "completed",
        verdict: input.verdict,
        output: input.output,
        error: input.error ?? null,
      }, now);
      for (const receipt of input.receipts) {
        this.addReceipt(
          attempt.submissionId,
          receipt.edgeId,
          attempt.id,
          receipt.payload,
          now,
        );
      }
      return attempt;
    });
  }

  /** Preserve the failed call and queue a fresh provider conversation with the frozen evidence. */
  queuePersonaFallback(runId: string, attempts: WorkflowNodeAttempt[], phase: WorkflowRunPhase | null, now: number): void {
    transaction(this.db, () => {
      const submissionId = attempts[0]!.submissionId;
      if (phase) {
        if (!this.reviveFailedSubmission(submissionId, runId, phase, now)) return;
        this.setRunState(runId, "running", "persona_review", null, now);
      }
      for (const failed of attempts) {
        if (!failed.reviewInput) throw new Error("Missing frozen Persona review input");
        this.insertAttempt({
          id: randomUUID(), submissionId, nodeId: failed.nodeId, attempt: failed.attempt + 1,
          state: "queued", persona: failed.persona, checkEvidence: failed.checkEvidence,
          reviewInput: { ...failed.reviewInput, operationId: randomUUID(), fallbackRunner: "codex", autoInfrastructureRetry: undefined },
          inputFingerprint: failed.inputFingerprint, now,
        });
        this.appendEvent(runId, "persona_model_fallback", {
          nodeId: failed.nodeId, attemptId: failed.id, from: failed.runner, to: "codex",
        }, now);
      }
    });
  }

  manualInfrastructureRetry(
    runId: string,
    submissionId: string,
    failed: WorkflowNodeAttempt,
    requestId: string,
    attemptId: string,
    now = Date.now(),
  ): { run: WorkflowRun; submission: WorkflowSubmission; idempotent: boolean } {
    return transaction(this.db, () => {
      const existing = this.listEvents(runId).find((event) =>
        (event.kind === "manual_infrastructure_retry" || event.kind === "manual_command_retry")
        && event.payload
        && !Array.isArray(event.payload)
        && typeof event.payload === "object"
        && event.payload.requestId === requestId);
      if (existing) {
        return {
          run: this.mustRun(runId),
          submission: this.mustSubmission(submissionId),
          idempotent: true,
        };
      }
      const recoveryPhase = this.mustRun(runId).currentPhase;
      if (recoveryPhase !== "infrastructure_error" && recoveryPhase !== "command_action_required") {
        throw new Error(`Workflow run ${runId} is not in a retryable Command phase`);
      }
      const latest = this.latestAttemptForNode(submissionId, failed.nodeId);
      if (!latest || latest.state !== "error") {
        throw new Error(`Workflow node ${failed.nodeId} has no latest infrastructure failure`);
      }
      const latestByNode = new Map<string, WorkflowNodeAttempt>();
      for (const attempt of this.listAttempts(submissionId)) {
        const current = latestByNode.get(attempt.nodeId);
        if (!current || attempt.attempt > current.attempt) {
          latestByNode.set(attempt.nodeId, attempt);
        }
      }
      const errored = [...latestByNode.values()].filter((attempt) => attempt.state === "error");
      for (const attempt of errored) {
        const inspector = this.db.prepare(`SELECT o.state FROM workflow_inspector_recovery r
          JOIN workflow_inspector_operations o USING(attempt_id) WHERE r.attempt_id=?`).get(attempt.id);
        if (inspector) {
          if (inspector.state === "incomplete") throw new Error("Local Inspector requires a fresh submission");
          this.finishAttempt(attempt.id, { state: "queued" }, now);
          continue;
        }
        this.insertAttempt({
          id: attempt.nodeId === latest.nodeId ? attemptId : randomUUID(),
          submissionId,
          nodeId: attempt.nodeId,
          attempt: attempt.attempt + 1,
          state: "queued",
          persona: attempt.persona,
          checkEvidence: attempt.checkEvidence,
          reviewInput: attempt.reviewInput ? { ...attempt.reviewInput, operationId: randomUUID(), autoInfrastructureRetry: undefined } : undefined,
          inputFingerprint: attempt.inputFingerprint,
          now,
        });
      }
      if (!this.reviveFailedSubmission(
        submissionId,
        runId,
        recoveryPhase,
        now,
      )) {
        throw new Error(`Workflow submission ${submissionId} cannot be revived`);
      }
      this.setRunState(runId, "running", "persona_review", null, now);
      this.appendEvent(runId, recoveryPhase === "command_action_required"
        ? "manual_command_retry"
        : "manual_infrastructure_retry", {
        requestId,
        nodeAttemptId: latest.id,
        reactivatedNodeAttemptIds: errored.map((attempt) => attempt.id),
      }, now);
      return {
        run: this.mustRun(runId),
        submission: this.mustSubmission(submissionId),
        idempotent: false,
      };
    });
  }

  infrastructureAutoRetries(runId: string, submissionId: string): number {
    return (this.db.prepare(`SELECT count(*) AS count FROM workflow_events
      WHERE run_id = ? AND event_kind = 'infrastructure_auto_retry'
      AND json_extract(payload_json, '$.submissionId') = ?`).get(runId, submissionId) as { count: number }).count;
  }

  /** Claim the scheduled failure and resume its frozen submission in the same transaction. */
  resumeInfrastructureRetry(runId: string, failed: WorkflowNodeAttempt, now: number): WorkflowRun | null {
    return this.transact(() => {
      const run = this.getRunMetadata(runId);
      const block = run && workflowInfrastructureFailure(runLifecycleRecord(run));
      const submission = this.latestSubmission(runId);
      const latest = this.latestAttemptForNode(failed.submissionId, failed.nodeId);
      if (!run || !block?.transport || block.retryAt === undefined || block.retryAt > now || block.failedAttemptId !== failed.id || block.nodeId !== failed.nodeId
          || submission?.id !== failed.submissionId || latest?.id !== failed.id || latest.state !== "error"
          || !latest.reviewInput || this.getBinding(run.bindingId)?.state !== "active") return null;
      const used = this.infrastructureAutoRetries(runId, submission.id);
      if (used >= PERSONA_INFRASTRUCTURE_COOL_OFFS_MS.length) return null;
      if (!this.reviveFailedSubmission(submission.id, runId, "infrastructure_error", now)) return null;
      const gate = inspectorGateState(run);
      const next = this.setRunState(runId, "running", "persona_review", gate ? withInspectorGate({}, gate) : null, now);
      const attempt = this.insertAttempt({
        id: randomUUID(), submissionId: submission.id, nodeId: latest.nodeId, attempt: latest.attempt + 1,
        state: "queued", persona: latest.persona, checkEvidence: latest.checkEvidence,
        reviewInput: { ...latest.reviewInput, operationId: randomUUID(), autoInfrastructureRetry: true },
        inputFingerprint: latest.inputFingerprint, now,
      });
      this.appendEvent(runId, "infrastructure_auto_retry", {
        nodeId: latest.nodeId, submissionId: submission.id, failedAttemptId: latest.id,
        attemptId: attempt.id, retry: used + 1,
        reason: block.transport,
      }, now, `infrastructure-auto-retry:${latest.id}`);
      return next;
    });
  }

  /**
   * Record one edge receipt, refusing a source attempt that does not belong to this
   * submission's own evidence.
   *
   * There is exactly ONE legal cross-submission source, and it is named on the submission
   * itself: the action attempt a continuation segment declares as
   * `continuation_node_attempt_id`. That attempt ran against the PARENT evidence and its
   * completion is what authorized downstream work against this segment - deliberate
   * provenance, not a leak. Any other attempt from another submission would let a node
   * activated on one evidence snapshot advance a graph running on a different one, so it is
   * refused here rather than inferred from whether the ids happen to line up.
   */
  addReceipt(
    submissionId: string,
    edgeId: string,
    sourceAttemptId: string,
    payload: WorkflowJson,
    now = Date.now(),
  ): boolean {
    const legal = this.db.prepare(
      `SELECT 1 FROM workflow_node_attempts a
        WHERE a.id = ?
          AND (
            a.submission_id = ?
            OR EXISTS (
              SELECT 1 FROM workflow_submissions s
               WHERE s.id = ? AND s.continuation_node_attempt_id = a.id
            )
          )`,
    ).get(sourceAttemptId, submissionId, submissionId);
    if (!legal) {
      throw new Error(
        `Workflow receipt on edge ${edgeId} names an attempt outside submission ${submissionId}`,
      );
    }
    const result = this.db.prepare(
      `INSERT OR IGNORE INTO workflow_edge_receipts (
         submission_id, edge_id, source_attempt_id, payload_json, created_at
       ) VALUES (?, ?, ?, ?, ?)`,
    ).run(submissionId, edgeId, sourceAttemptId, JSON.stringify(payload), now);
    return Number(result.changes) === 1;
  }

  listReceipts(submissionId: string): WorkflowEdgeReceipt[] {
    return (this.db.prepare(
      `SELECT * FROM workflow_edge_receipts WHERE submission_id = ? ORDER BY id ASC`,
    ).all(submissionId) as unknown[]).map(parseWorkflowEdgeReceiptRow);
  }

  /** Every receipt for a run, preserving the old submission-then-receipt detail order. */
  listReceiptsForRun(runId: string): WorkflowEdgeReceipt[] {
    return (this.db.prepare(
      `SELECT receipt.* FROM workflow_edge_receipts receipt
         JOIN workflow_submissions s ON s.id = receipt.submission_id
        WHERE s.run_id = ?
        ORDER BY s.round ASC, s.segment ASC, receipt.id ASC`,
    ).all(runId) as unknown[]).map(parseWorkflowEdgeReceiptRow);
  }

  getDelivery(id: string): WorkflowDelivery | null {
    const row = this.db.prepare(`SELECT * FROM workflow_deliveries WHERE id = ?`).get(id);
    return row ? parseWorkflowDeliveryRow(row) : null;
  }

  /** A confirmed action, not an operator follow-up, owns this episode's latest prompt. */
  deliveredActionOwnsPrompt(runId: string, sessionId: string, episodeId: string, promptedAt: number, promptRevision: number | null, actionId: string | null = null): boolean {
    return !!this.db.prepare(`SELECT 1 FROM workflow_events e
      JOIN workflow_deliveries d ON d.id = json_extract(e.payload_json, '$.deliveryId')
        AND d.run_id = e.run_id
      WHERE e.run_id = ? AND e.event_kind = 'session_action_prompt_observed'
        AND json_extract(e.payload_json, '$.episodeId') = ?
        AND json_extract(e.payload_json, '$.promptedAt') = ?
        AND json_extract(e.payload_json, '$.promptRevision') IS ?
        AND d.session_id = ? AND d.kind = 'session_action' AND d.state = 'delivered'
        AND d.delivered_at IS NOT NULL AND (? IS NULL OR d.node_attempt_id = ?) LIMIT 1`).get(
        runId, episodeId, promptedAt, promptRevision, sessionId, actionId, actionId);
  }

  deliveryForPacket(
    submissionId: string,
    kind: WorkflowDelivery["kind"],
    payloadSha256: string,
  ): WorkflowDelivery | null {
    const row = this.db.prepare(
      `SELECT * FROM workflow_deliveries
        WHERE submission_id = ? AND kind = ? AND payload_sha256 = ?`,
    ).get(submissionId, kind, payloadSha256);
    return row ? parseWorkflowDeliveryRow(row) : null;
  }

  listDeliveries(runId: string): WorkflowDelivery[] {
    return (this.db.prepare(
      `SELECT * FROM workflow_deliveries WHERE run_id = ? ORDER BY created_at ASC, id ASC`,
    ).all(runId) as unknown[]).map(parseWorkflowDeliveryRow);
  }

  /**
   * Confirmed packets that can still appear in one session's bounded transcript window.
   *
   * The delivery ledger and its transcript anchors are the durable authorship source
   * for workflow context capture. Only confirmed sends with an anchor qualify: prepared,
   * refused, uncertain, and unanchored packets cannot identify a transcript turn. Newest first
   * and capped beyond the transcript window so a long-lived session cannot make context capture
   * scan or retain an unbounded payload history.
   */
  listDeliveredTranscriptAnchors(
    sessionId: string,
    noteKey: string,
    limit = WORKFLOW_TRANSCRIPT_ANCHOR_LIMIT,
  ): DeliveredWorkflowTranscriptAnchor[] {
    const sessions = runtimeTransferPredecessors(sessionId, noteKey, this.db);
    return (this.db.prepare(
      `SELECT d.payload, d.delivered_at, json_extract(e.payload_json, '$.receiptId') AS receipt_id,
              json_extract(e.payload_json, '$.clientMessageId') AS client_message_id,
              COALESCE(json_extract(e.payload_json, '$.transcriptPath'),
                       json_extract(tc.payload_json, '$.transcriptPath'),
                       json_extract(tp.payload_json, '$.transcriptPath')) AS transcript_path,
              CASE WHEN json_extract(e.payload_json, '$.submitVerified') = 1
                    AND json_type(e.payload_json, '$.receiptId') IS NULL
                    AND json_type(e.payload_json, '$.clientMessageId') IS NULL
                    AND json_type(e.payload_json, '$.transcriptPath') IS NULL
                    AND json_type(tc.payload_json, '$.transcriptTurn.id') IS NULL
                    AND json_type(e.payload_json, '$.pendingTurn.offset') IS NULL
                    AND json_type(tp.payload_json, '$.pendingTurn.offset') IS NULL
                   THEN COALESCE((
                     SELECT sending.ts FROM workflow_events sending
                      WHERE sending.run_id = e.run_id AND sending.id < e.id
                        AND sending.event_kind = 'delivery_sending'
                        AND json_extract(sending.payload_json, '$.deliveryId') = d.id
                      ORDER BY sending.id DESC LIMIT 1
                   ), d.delivered_at) END AS legacy_start,
              COALESCE(json_extract(e.payload_json, '$.transcriptTurn.id'),
                       json_extract(tc.payload_json, '$.transcriptTurn.id')) AS turn_id,
              COALESCE(json_extract(e.payload_json, '$.transcriptTurn.fileId'),
                       json_extract(tc.payload_json, '$.transcriptTurn.fileId')) AS turn_file_id,
              COALESCE(json_extract(e.payload_json, '$.transcriptTurn.ts'),
                       json_extract(tc.payload_json, '$.transcriptTurn.ts')) AS turn_ts,
              COALESCE(json_extract(tp.payload_json, '$.pendingTurn.fileId'),
                       json_extract(e.payload_json, '$.pendingTurn.fileId')) AS pending_turn_file_id,
              COALESCE(json_extract(tp.payload_json, '$.pendingTurn.offset'),
                       json_extract(e.payload_json, '$.pendingTurn.offset')) AS pending_turn_offset,
              COALESCE(json_extract(tp.payload_json, '$.pendingTurn.matchIndex'),
                       json_extract(e.payload_json, '$.pendingTurn.matchIndex')) AS pending_turn_match_index,
              COALESCE(json_extract(tp.payload_json, '$.pendingTurn.minTs'),
                       json_extract(e.payload_json, '$.pendingTurn.minTs')) AS pending_turn_min_ts,
              COALESCE(json_extract(e.payload_json, '$.transcriptStart'),
                       json_extract(e.payload_json, '$.transcriptAnchor')) AS transcript_anchor,
              json_type(e.payload_json, '$.transcriptStart') = 'integer' AS before_send
         FROM workflow_deliveries d
         JOIN workflow_events e
           ON e.run_id = d.run_id
          AND e.event_kind = 'delivery_delivered'
          AND json_extract(e.payload_json, '$.deliveryId') = d.id
         LEFT JOIN workflow_events tc
           ON tc.run_id = d.run_id
          AND tc.event_kind = 'delivery_transcript_turn_confirmed'
          AND json_extract(tc.payload_json, '$.deliveryId') = d.id
         LEFT JOIN workflow_events tp
           ON tp.run_id = d.run_id
          AND tp.event_kind = 'delivery_transcript_turn_pending'
          AND json_extract(tp.payload_json, '$.deliveryId') = d.id
        WHERE d.note_key = ? AND d.session_id IN (${sessions.map(() => "?").join(",")})
          AND d.delivered_at IS NOT NULL AND d.payload_pruned_at IS NULL
          AND d.payload <> ''
          AND (json_type(e.payload_json, '$.transcriptStart') = 'integer'
            OR json_type(e.payload_json, '$.transcriptAnchor') = 'integer'
            OR json_type(e.payload_json, '$.clientMessageId') = 'text'
            OR json_type(e.payload_json, '$.transcriptTurn.id') = 'text'
            OR json_type(tc.payload_json, '$.transcriptTurn.id') = 'text'
            OR json_type(e.payload_json, '$.pendingTurn.offset') = 'integer'
            OR json_type(tp.payload_json, '$.pendingTurn.offset') = 'integer')
        ORDER BY d.delivered_at DESC, d.id DESC
        LIMIT ?`,
    ).all(noteKey, ...sessions, limit) as Array<{
      receipt_id: string | null;
      client_message_id: string | null;
      delivered_at: number;
      legacy_start: number | null;
      transcript_path: string | null;
      turn_id: string | null;
      turn_file_id: string | null;
      turn_ts: number | null;
      pending_turn_file_id: string | null;
      pending_turn_offset: number | null;
      pending_turn_match_index: number | null;
      pending_turn_min_ts: number | null;
      payload: string;
      transcript_anchor: number | null;
      before_send: number | null;
    }>).map((row) => ({
      payload: row.payload,
      transcriptAnchor: row.transcript_anchor,
      ...(row.legacy_start !== null ? { legacySend: { start: row.legacy_start, end: row.delivered_at } } : {}),
      ...(row.transcript_path !== null ? { transcriptPath: row.transcript_path } : {}),
      ...(row.turn_id && row.turn_ts !== null ? { turn: { id: row.turn_id, ts: row.turn_ts,
        ...(row.turn_file_id ? { fileId: row.turn_file_id } : {}) } } : {}),
      ...(row.pending_turn_offset !== null
        && row.pending_turn_match_index !== null
        && row.pending_turn_min_ts !== null ? {
          pendingDispatchedTurn: {
            fileId: row.pending_turn_file_id,
            offset: row.pending_turn_offset,
            matchIndex: row.pending_turn_match_index,
            minTs: row.pending_turn_min_ts,
          },
        } : {}),
      ...(row.receipt_id ? { receiptId: row.receipt_id } : {}),
      ...(row.client_message_id ? { clientMessageId: row.client_message_id } : {}),
      ...(row.before_send ? { beforeSend: true as const } : {}),
    }));
  }

  listDeliveriesByState(state: WorkflowDelivery["state"]): WorkflowDelivery[] {
    return (this.db.prepare(
      `SELECT * FROM workflow_deliveries WHERE state = ? ORDER BY created_at ASC, id ASC`,
    ).all(state) as unknown[]).map(parseWorkflowDeliveryRow);
  }

  prepareDelivery(
    input: WorkflowDeliveryInsert,
    now = Date.now(),
  ): { delivery: WorkflowDelivery; idempotent: boolean } {
    return transaction(this.db, () => {
      // An action's packet identity is its ATTEMPT, not `(submission, kind, payload sha)`.
      // Two action nodes in one submission can legitimately render the same bytes, so the
      // generic packet lookup would hand the second one the first one's delivery and
      // complete two graph nodes on a single write.
      if (input.kind === "session_action") {
        const live = this.liveDeliveryForAttempt(input.nodeAttemptId ?? "");
        if (live) return { delivery: live, idempotent: true };
      } else {
        const existing = this.deliveryForPacket(input.submissionId, input.kind, input.payloadSha256);
        if (existing) return { delivery: existing, idempotent: true };
      }
      return {
        delivery: this.insertDeliveryInTransaction(input, now),
        idempotent: false,
      };
    });
  }

  /**
   * The packet an action attempt already owns, in any state that means "do not prepare
   * another one". Refused and cancelled rows are excluded so an explicit retry can prepare.
   */
  liveDeliveryForAttempt(nodeAttemptId: string): WorkflowDelivery | null {
    const row = this.db.prepare(
      `SELECT * FROM workflow_deliveries
        WHERE node_attempt_id = ?
          AND state IN ('prepared', 'sending', 'delivered', 'uncertain')
        LIMIT 1`,
    ).get(nodeAttemptId);
    return row ? parseWorkflowDeliveryRow(row) : null;
  }

  /** Every packet ever prepared for one action attempt, oldest first. */
  listDeliveriesForAttempt(nodeAttemptId: string): WorkflowDelivery[] {
    return (this.db.prepare(
      `SELECT * FROM workflow_deliveries WHERE node_attempt_id = ?
        ORDER BY created_at ASC, id ASC`,
    ).all(nodeAttemptId) as unknown[]).map(parseWorkflowDeliveryRow);
  }

  private insertDeliveryInTransaction(input: WorkflowDeliveryInsert, now: number): WorkflowDelivery {
    return this.mutate(() => {
      const nodeAttemptId = input.kind === "session_action" ? input.nodeAttemptId ?? null : null;
      if (input.kind === "session_action") {
        // The link is validated by JOIN rather than trusted, because the row parser cannot:
        // a delivery naming an attempt in another submission - or another run - would let a
        // completed action advance a graph it never ran in.
        const attempt = nodeAttemptId ? this.getAttempt(nodeAttemptId) : null;
        if (!attempt || attempt.submissionId !== input.submissionId) {
          throw new Error("A session action delivery must name an attempt of its own submission");
        }
        const submission = this.getSubmission(input.submissionId);
        if (!submission || submission.runId !== input.runId) {
          throw new Error("A session action delivery must name a submission of its own run");
        }
      }
      const run = this.getRun(input.runId);
      const binding = run ? this.getBinding(run.bindingId) : null;
      const sessionId = binding?.state === "active" && binding.sessionId && binding.noteKey === input.noteKey
        && runtimeTransferConnects(input.sessionId, binding.sessionId, input.noteKey, this.db) ? binding.sessionId : input.sessionId;
      this.db.prepare(
        `INSERT INTO workflow_deliveries (
           id, run_id, submission_id, kind, node_attempt_id, session_id, note_key, payload,
           payload_sha256, state, error, created_at, updated_at, delivered_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', NULL, ?, ?, NULL)`,
      ).run(
        input.id,
        input.runId,
        input.submissionId,
        input.kind,
        nodeAttemptId,
        sessionId,
        input.noteKey,
        input.payload,
        input.payloadSha256,
        now,
        now,
      );
      return this.mustDelivery(input.id);

    }, () => ({ kind: "delivery", id: input.id, now }));
  }

  /**
   * Own the only automatic transition across the terminal-write boundary.
   * Refused packets may be explicitly reclaimed; uncertain/delivered packets never can.
   */
  claimDeliverySend(id: string, allowRefused = false, now = Date.now()): WorkflowDelivery | null {
    return this.mutate(() => {
      const delivery = this.getDelivery(id);
      if (!delivery || transferForNote(delivery.noteKey, this.db)) return null;
      const run = this.getRun(delivery.runId);
      if (!run || ["completed", "cancelled", "failed"].includes(run.status)) return null;
      const eligible = delivery.state === "prepared" || (allowRefused && delivery.state === "refused");
      if (!eligible) return null;
      const sibling = this.db.prepare(
        `SELECT id FROM workflow_deliveries
          WHERE submission_id = ? AND kind = ? AND id <> ?
            AND state IN ('sending', 'delivered')
          LIMIT 1`,
      ).get(delivery.submissionId, delivery.kind, delivery.id);
      if (sibling) return null;
      const result = this.db.prepare(
        `UPDATE workflow_deliveries
            SET state = 'sending', error = NULL, updated_at = ?
          WHERE id = ? AND state = ?`,
      ).run(now, id, delivery.state);
      return Number(result.changes) === 1 ? this.mustDelivery(id) : null;
    }, (result) => result ? { kind: "delivery", id, now } : null);
  }

  setDeliveryState(
    id: string,
    state: WorkflowDelivery["state"],
    error: string | null,
    now = Date.now(),
  ): WorkflowDelivery | null {
    return this.mutate(() => {
      const result = this.db.prepare(
        `UPDATE workflow_deliveries
            SET state = ?, error = ?, updated_at = ?,
                delivered_at = CASE WHEN ? = 'delivered'
                                    THEN COALESCE(delivered_at, ?) ELSE delivered_at END
          WHERE id = ?`,
      ).run(state, error, now, state, now, id);
      return Number(result.changes) === 1 ? this.getDelivery(id) : null;

    }, (result) => result ? { kind: "delivery", id, now } : null);
  }

  /** The packet the current delivery block can actually reconcile, shared by UI and runtime. */
  recoverableInspectorFeedback(run: WorkflowRunMetadata): WorkflowDelivery | null {
    if (run.status !== "blocked" || run.currentPhase !== "delivery_blocked") return null;
    const gate = inspectorGateState(run);
    if (gate?.waitReason !== "findings" || !gate.prKey || !gate.targetHeadSha
        || gate.targetHeadSha !== gate.failedHeadSha) return null;
    const version = this.getWorkflowVersionById(run.workflowVersionId);
    const binding = this.getBinding(run.bindingId);
    if (version?.completionPolicy.kind !== "inspector" || binding?.state !== "active"
        || binding.deliveryMode !== "live" || !binding.sessionId) return null;
    const latest = this.latestSubmission(run.id);
    const delivery = this.listDeliveries(run.id)
      .filter((item) => item.submissionId === latest?.id).at(-1);
    if (delivery?.kind !== "inspector_feedback" || delivery.state !== "prepared"
        || delivery.deliveredAt !== null || delivery.sessionId !== binding.sessionId
        || delivery.noteKey !== binding.noteKey) return null;
    return delivery;
  }

  /** Restore an unsent Inspector packet's wait and retire obsolete bytes atomically. */
  recoverInspectorFeedback(
    deliveryId: string,
    expectedState: WorkflowInspectorGateState,
    state: WorkflowInspectorGateState,
    superseded: boolean,
    now = Date.now(),
  ): WorkflowRun | null {
    return transaction(this.db, () => {
      const delivery = this.getDelivery(deliveryId);
      const run = delivery ? this.getRun(delivery.runId) : null;
      const version = run ? this.getWorkflowVersionById(run.workflowVersionId) : null;
      if (!delivery || delivery.kind !== "inspector_feedback" || delivery.state !== "prepared"
          || delivery.deliveredAt !== null || !run || run.status !== "blocked"
          || run.currentPhase !== "delivery_blocked"
          || this.latestSubmission(run.id)?.id !== delivery.submissionId
          || version?.completionPolicy.kind !== "inspector") return null;
      const updated = this.updateInspectorGate({
        runId: run.id, expectedState, state,
        status: workflowInspectorOnlyRepair(version.completionPolicy, state)
          ? "waiting_for_new_head" : "waiting_for_session",
        phase: "inspector_findings", now,
      });
      if (!updated) return null;
      if (superseded) this.setDeliveryState(deliveryId, "cancelled", "inspector_head_superseded", now);
      this.appendEvent(run.id, "inspector_feedback_recovered", {
        deliveryId, superseded, failedHeadSha: state.failedHeadSha,
        observedHeadSha: state.observedHeadSha, policy: version.completionPolicy.onFindings,
      }, now);
      return updated;
    });
  }

  refuseDeliveryBeforeSend(
    id: string,
    error: string,
    allowRefused: boolean,
    now = Date.now(),
  ): WorkflowDelivery | null {
    return this.mutate(() => {
      const result = this.db.prepare(
        `UPDATE workflow_deliveries
            SET state = 'refused', error = ?, updated_at = ?
          WHERE id = ? AND (state = 'prepared' OR (? = 1 AND state = 'refused'))`,
      ).run(error, now, id, allowRefused ? 1 : 0);
      return Number(result.changes) === 1 ? this.mustDelivery(id) : null;

    }, (result) => result ? { kind: "delivery", id, now } : null);
  }

  private discardDeliveryReceipt(deliveryId: string, receiptId: string, now: number): void {
    this.db.prepare("UPDATE workflow_delivery_turns SET discarded_at = ? WHERE id = ? AND delivery_id = ?")
      .run(now, receiptId, deliveryId);
  }

  finishDeliverySend(
    id: string,
    state: Extract<WorkflowDelivery["state"], "prepared" | "refused" | "uncertain">,
    error: string | null,
    now = Date.now(),
    unsentReceiptId?: string,
  ): WorkflowDelivery | null {
    return this.mutate(() => {
      if (unsentReceiptId) this.discardDeliveryReceipt(id, unsentReceiptId, now);
      const result = this.db.prepare(
        `UPDATE workflow_deliveries
            SET state = ?, error = ?, updated_at = ?
          WHERE id = ? AND state = 'sending'`,
      ).run(state, error, now, id);
      return Number(result.changes) === 1 ? this.getDelivery(id) : null;

    }, (result) => result ? { kind: "delivery", id, now } : null);
  }

  confirmDeliverySend(
    id: string,
    transcriptAnchor: number | null,
    submitVerified: boolean,
    now = Date.now(),
    transcriptStart: number | null = null,
    attribution?: {
      clientMessageId?: string;
      transcriptPath?: string;
      unusableReceiptId?: string;
      terminalTurn?: { path: string; fileId: string; id: string; ts: number } | null;
      pendingTurn?: { path: string | null; fileId: string | null; offset: number; matchIndex: number; minTs: number } | null;
    },
  ): { delivery: WorkflowDelivery; rearmed: WorkflowCompletionKind | null } | null {
    return this.mutate(() => {
      if (attribution?.unusableReceiptId) this.discardDeliveryReceipt(id, attribution.unusableReceiptId, now);
      const delivery = this.getDelivery(id);
      if (!delivery || delivery.state !== "sending") return null;
      const run = this.getRun(delivery.runId);
      if (!run || ["completed", "cancelled", "failed"].includes(run.status)) return null;
      const changed = this.db.prepare(
        `UPDATE workflow_deliveries
            SET state = 'delivered', error = NULL, updated_at = ?, delivered_at = ?
          WHERE id = ? AND state = 'sending'`,
      ).run(now, now, id);
      if (Number(changed.changes) !== 1) return null;
      // The pickup anchor lands in the SAME transaction that marks the packet delivered.
      // Split across two writes, a daemon that stopped between them would leave an attempt
      // that knows a packet was sent and nothing about when - and "before the send" is the
      // one fact that separates a finished action turn from the session's ordinary idleness.
      if (delivery.kind === "session_action" && delivery.nodeAttemptId && this.deliveryInCurrentReview(delivery)) {
        const attempt = this.getAttempt(delivery.nodeAttemptId);
        const state = attempt ? this.sessionActionState(attempt) : null;
        if (state) {
          this.db.prepare(
            `UPDATE workflow_node_attempts SET output_json = ?, updated_at = ?
              WHERE id = ? AND state = 'waiting'`,
          ).run(
            JSON.stringify({
              ...state,
              wait: "awaiting_pickup",
              deliveryId: delivery.id,
              anchor: {
                deliveryId: delivery.id,
                sessionId: delivery.sessionId,
                noteKey: delivery.noteKey,
                deliveredAt: now,
                transcriptBytes: transcriptAnchor,
              },
            } satisfies SessionActionAttemptState),
            now,
            delivery.nodeAttemptId,
          );
        }
      }
      const applied = this.applyDeliveredRunState(run, delivery, delivery.kind === "persona_feedback" || delivery.kind === "session_action"
        ? { deliveryId: delivery.id, transcriptAnchor } : null, now);
      this.appendEvent(delivery.runId, "delivery_delivered", {
        deliveryId: delivery.id,
        transcriptAnchor: attribution && !attribution.clientMessageId && !attribution.terminalTurn ? null : transcriptAnchor,
        transcriptStart,
        ...(attribution?.clientMessageId ? { clientMessageId: attribution.clientMessageId, transcriptPath: attribution.transcriptPath } : {}),
        ...(attribution?.terminalTurn ? { transcriptPath: attribution.terminalTurn.path,
          transcriptTurn: { id: attribution.terminalTurn.id, ts: attribution.terminalTurn.ts, fileId: attribution.terminalTurn.fileId } } : {}),
        ...(!attribution?.clientMessageId && !attribution?.terminalTurn && attribution?.pendingTurn ? {
          ...(attribution.pendingTurn.path ? { transcriptPath: attribution.pendingTurn.path } : {}),
          pendingTurn: {
            fileId: attribution.pendingTurn.fileId,
            offset: attribution.pendingTurn.offset,
            matchIndex: attribution.pendingTurn.matchIndex,
            minTs: attribution.pendingTurn.minTs,
          },
        } : {}),
        submitVerified,
      }, now);
      const rearmed = applied ? this.rearmCompletionForDelivery(delivery, now) : null;
      if (rearmed) {
        this.appendEvent(delivery.runId, "foreman_completion_rearmed", {
          deliveryId: delivery.id,
          completionKind: rearmed,
        }, now);
      }
      return { delivery: this.mustDelivery(id), rearmed };
    }, (result) => result ? { kind: "delivery", id, now } : null);
  }

  /**
   * Durably record the native transcript turn written by a queued or delayed-flush SDK delivery,
   * observed directly at the driver's single-turn execution boundary before any later queued turn
   * can start. Write-once per delivery; also binds any open ledger row so live transcript
   * attribution and cross-ledger claim tracking agree on the exact turn identity.
   */
  recordDeliveryTranscriptTurn(
    deliveryId: string,
    turn: { path: string; fileId: string; id: string; ts: number },
    now = Date.now(),
  ): boolean {
    return this.mutate(() => {
      const delivery = this.getDelivery(deliveryId);
      if (!delivery || delivery.state !== "delivered" || delivery.deliveredAt === null) return false;
      const existing = this.db.prepare(
        `SELECT 1 FROM workflow_events
          WHERE run_id = ?
            AND json_extract(payload_json, '$.deliveryId') = ?
            AND (event_kind = 'delivery_transcript_turn_confirmed'
              OR (event_kind = 'delivery_delivered' AND json_type(payload_json, '$.transcriptTurn.id') = 'text'))
          LIMIT 1`,
      ).get(delivery.runId, delivery.id);
      if (existing) return false;
      this.appendEvent(delivery.runId, "delivery_transcript_turn_confirmed", {
        deliveryId: delivery.id,
        transcriptPath: turn.path,
        transcriptTurn: { id: turn.id, ts: turn.ts, fileId: turn.fileId },
      }, now);
      this.db.prepare(
        `UPDATE workflow_delivery_turns
            SET message_id = ?, message_ts = ?, contested = 0, transcript_path = COALESCE(transcript_path, ?)
          WHERE delivery_id = ? AND discarded_at IS NULL AND message_id IS NULL`,
      ).run(turn.id, turn.ts, turn.path, delivery.id);
      return true;
    }, (recorded) => recorded ? { kind: "delivery", id: deliveryId, now } : null);
  }

  /**
   * Durably record the exact dispatch boundary of a single-prompt SDK workflow turn whose
   * USER_INPUT record has not yet flushed (or whose transcript file has not yet appeared).
   * Write-once for file-bound descriptors (upgrading a file-less descriptor if needed) and
   * ignored once the native turn id is confirmed.
   */
  recordDeliveryPendingTurn(
    deliveryId: string,
    pending: { path: string | null; fileId: string | null; offset: number; matchIndex: number; minTs: number },
    now = Date.now(),
  ): boolean {
    return this.mutate(() => {
      const delivery = this.getDelivery(deliveryId);
      if (!delivery || delivery.state !== "delivered" || delivery.deliveredAt === null) return false;
      const existing = this.db.prepare(
        `SELECT 1 FROM workflow_events
          WHERE run_id = ?
            AND json_extract(payload_json, '$.deliveryId') = ?
            AND (event_kind = 'delivery_transcript_turn_confirmed'
              OR event_kind = 'delivery_transcript_turn_pending'
              OR (event_kind = 'delivery_delivered' AND json_type(payload_json, '$.transcriptTurn.id') = 'text')
              OR (event_kind = 'delivery_delivered' AND json_type(payload_json, '$.pendingTurn.fileId') = 'text')
              OR (event_kind = 'delivery_delivered' AND json_type(payload_json, '$.pendingTurn.offset') = 'integer' AND ? IS NULL))
          LIMIT 1`,
      ).get(delivery.runId, delivery.id, pending.fileId);
      if (existing) return false;
      this.appendEvent(delivery.runId, "delivery_transcript_turn_pending", {
        deliveryId: delivery.id,
        ...(pending.path ? { transcriptPath: pending.path } : {}),
        pendingTurn: {
          fileId: pending.fileId,
          offset: pending.offset,
          matchIndex: pending.matchIndex,
          minTs: pending.minTs,
        },
      }, now);
      return true;
    }, (recorded) => recorded ? { kind: "delivery", id: deliveryId, now } : null);
  }

  /**
   * A daemon that stopped with a row in `sending` cannot know whether the paste landed.
   * Convert all of them before any ready graph work is recovered.
   */
  recoverSendingDeliveries(now = Date.now()): WorkflowDelivery[] {
    return this.mutate(() => {
      const sending = this.listDeliveriesByState("sending");
      for (const delivery of sending) {
        this.db.prepare(
          `UPDATE workflow_deliveries
              SET state = 'uncertain', error = 'daemon_restart_after_send_claim', updated_at = ?
            WHERE id = ? AND state = 'sending'`,
        ).run(now, delivery.id);
        const blocked = this.getRun(delivery.runId);
        const detail = withInspectorGate(
          { deliveryId: delivery.id },
          blocked ? inspectorGateState(blocked) : null,
        );
        // A raw UPDATE still answers to the contract. This statement writes the same two
        // columns `setRunState` does and cannot route through it - the guarded WHERE is the
        // point - so the check is called explicitly rather than skipped. Without it there is a
        // third door, and "both doors enforce both contracts" stops being true the first time
        // somebody adds a field here.
        assertRunLifecycle(delivery.runId, "blocked", "delivery_uncertain", detail);
        if (this.deliveryInCurrentReview(delivery)) this.db.prepare(
          `UPDATE workflow_runs
              SET status = 'blocked', current_phase = 'delivery_uncertain',
                  gate_state_json = ?, updated_at = ?
            WHERE id = ? AND status NOT IN ('completed', 'cancelled', 'failed')`,
        ).run(JSON.stringify(detail), now, delivery.runId);
        this.appendEvent(delivery.runId, "delivery_uncertain", {
          deliveryId: delivery.id,
          reason: "daemon_restart_after_send_claim",
        }, now);
      }
      return sending.map((delivery) => this.mustDelivery(delivery.id));
    }, (result) => result.map((delivery) => ({ kind: "delivery", id: delivery.id, now })));
  }

  markSendingUncertainForSession(
    sessionId: string,
    reason: string,
    now = Date.now(),
  ): WorkflowDelivery[] {
    return this.mutate(() => {
      const rows = this.db.prepare(
        `SELECT * FROM workflow_deliveries WHERE session_id = ? AND state = 'sending'`,
      ).all(sessionId) as unknown[];
      const sending = rows.map(parseWorkflowDeliveryRow);
      for (const delivery of sending) {
        this.db.prepare(
          `UPDATE workflow_deliveries
              SET state = 'uncertain', error = ?, updated_at = ?
            WHERE id = ? AND state = 'sending'`,
        ).run(reason, now, delivery.id);
        const blocked = this.getRun(delivery.runId);
        const detail = withInspectorGate(
          { deliveryId: delivery.id, reason },
          blocked ? inspectorGateState(blocked) : null,
        );
        assertRunLifecycle(delivery.runId, "blocked", "delivery_uncertain", detail);
        if (this.deliveryInCurrentReview(delivery)) this.db.prepare(
          `UPDATE workflow_runs
              SET status = 'blocked', current_phase = 'delivery_uncertain',
                  gate_state_json = ?, updated_at = ?
            WHERE id = ? AND status NOT IN ('completed', 'cancelled', 'failed')`,
        ).run(JSON.stringify(detail), now, delivery.runId);
        this.appendEvent(delivery.runId, "delivery_uncertain", {
          deliveryId: delivery.id,
          reason,
        }, now);
      }
      return sending.map((delivery) => this.mustDelivery(delivery.id));
    }, (result) => result.map((delivery) => ({ kind: "delivery", id: delivery.id, now })));
  }

  requireDeliveryRetryConfirmation(
    id: string,
    now = Date.now(),
  ): WorkflowDelivery | null {
    const result = this.db.prepare(
      `UPDATE workflow_deliveries
          SET state = 'refused', error = 'reattach_confirmation_required', updated_at = ?
        WHERE id = ? AND state IN ('prepared', 'refused')`,
    ).run(now, id);
    return Number(result.changes) === 1 ? this.getDelivery(id) : null;
  }

  confirmDeliveryRetryTarget(
    id: string,
    expectedSessionId: string,
    expectedNoteKey: string,
    now = Date.now(),
  ): WorkflowDelivery | null {
    return transaction(this.db, () => {
      const delivery = this.getDelivery(id);
      const run = delivery ? this.getRun(delivery.runId) : null;
      const binding = run ? this.getBinding(run.bindingId) : null;
      if (
        !delivery
        || delivery.state !== "refused"
        || !run
        || ["completed", "cancelled", "failed"].includes(run.status)
        || !binding
        || binding.state !== "active"
        || binding.sessionId !== expectedSessionId
        || binding.noteKey !== expectedNoteKey
      ) {
        return null;
      }
      const changed = this.db.prepare(
        `UPDATE workflow_deliveries
            SET session_id = ?, note_key = ?, updated_at = ?
          WHERE id = ? AND state = 'refused'`,
      ).run(expectedSessionId, expectedNoteKey, now, id);
      return Number(changed.changes) === 1 ? this.mustDelivery(id) : null;
    });
  }

  resolveUncertainDelivery(
    id: string,
    resolution: "mark_delivered" | "discard_and_new_round",
    requestId: string,
    now = Date.now(),
  ): {
    delivery: WorkflowDelivery;
    idempotent: boolean;
    rearmed: WorkflowCompletionKind | null;
  } | null {
    return this.mutate(() => {
      const delivery = this.getDelivery(id);
      if (!delivery) return null;
      const run = this.getRun(delivery.runId);
      if (!run) return null;
      const runTerminal = ["completed", "cancelled", "failed"].includes(run.status);
      const prior = this.db.prepare(
        `SELECT json_extract(payload_json, '$.resolution') AS resolution
           FROM workflow_events
          WHERE run_id = ? AND event_kind = 'delivery_uncertain_resolved'
            AND json_extract(payload_json, '$.deliveryId') = ?
            AND json_extract(payload_json, '$.requestId') = ?
          LIMIT 1`,
      ).get(delivery.runId, id, requestId) as { resolution: string } | undefined;
      if (prior) {
        return prior.resolution === resolution
          ? { delivery, idempotent: true, rearmed: null }
          : null;
      }
      if (delivery.state !== "uncertain") return null;
      const state = resolution === "mark_delivered" ? "delivered" : "cancelled";
      const error = resolution === "mark_delivered" ? null : "discarded_by_operator";
      const changed = this.db.prepare(
        `UPDATE workflow_deliveries
            SET state = ?, error = ?, updated_at = ?,
                delivered_at = CASE WHEN ? = 'delivered' THEN ? ELSE delivered_at END
          WHERE id = ? AND state = 'uncertain'`,
      ).run(state, error, now, state, now, id);
      if (Number(changed.changes) !== 1) return null;
      this.appendEvent(delivery.runId, "delivery_uncertain_resolved", {
        deliveryId: id,
        requestId,
        resolution,
      }, now);
      let rearmed: WorkflowCompletionKind | null = null;
      if (resolution === "mark_delivered" && !runTerminal) {
        const binding = this.getBinding(run.bindingId);
        if (
          binding?.state === "active"
          && binding.sessionId === delivery.sessionId
          && binding.noteKey === delivery.noteKey
        ) {
          const applied = this.applyDeliveredRunState(run, delivery, delivery.kind === "persona_feedback"
            ? { deliveryId: delivery.id, resolvedByOperator: true } : null, now);
          if (applied) rearmed = this.rearmCompletionForDelivery(delivery, now);
          if (rearmed) {
            this.appendEvent(delivery.runId, "foreman_completion_rearmed", {
              deliveryId: delivery.id,
              completionKind: rearmed,
            }, now);
          }
        }
      }
      return { delivery: this.mustDelivery(id), idempotent: false, rearmed };
    }, (result) => result ? { kind: "delivery", id, now } : null);
  }

  replaceUncertainDeliveryWithRepair(
    deliveryId: string,
    requestId: string,
    input: WorkflowRootSubmissionInsert,
  ): {
    delivery: WorkflowDelivery;
    run: WorkflowRun;
    submission: WorkflowSubmission;
    idempotent: boolean;
  } | null {
    return this.mutate(() => {
      const delivery = this.getDelivery(deliveryId);
      if (!delivery) return null;
      const run = this.getRun(delivery.runId);
      if (!run || ["completed", "cancelled", "failed"].includes(run.status)) return null;
      const prior = this.db.prepare(
        `SELECT json_extract(payload_json, '$.submissionId') AS submission_id
           FROM workflow_events
          WHERE run_id = ? AND event_kind = 'delivery_uncertain_resolved'
            AND json_extract(payload_json, '$.deliveryId') = ?
            AND json_extract(payload_json, '$.requestId') = ?
            AND json_extract(payload_json, '$.resolution') = 'discard_and_new_round'
          LIMIT 1`,
      ).get(delivery.runId, deliveryId, requestId) as { submission_id: string | null } | undefined;
      if (prior?.submission_id) {
        const submission = this.getSubmission(prior.submission_id);
        return submission
          ? { delivery, run, submission, idempotent: true }
          : null;
      }
      if (
        delivery.state !== "uncertain"
        || input.runId !== run.id
        || !["waiting_for_session", "blocked"].includes(run.status)
      ) {
        return null;
      }
      const latest = this.latestSubmission(run.id);
      if (!latest || input.round !== latest.round + 1) return null;
      this.insertSubmissionInTransaction({ ...input, origin: { kind: "root" } });
      assertRunLifecycle(run.id, "capturing", "capturing", null);
      const runChanged = this.db.prepare(
        `UPDATE workflow_runs
            SET status = 'capturing', current_phase = 'capturing', gate_state_json = NULL,
                updated_at = ?, completed_at = NULL
          WHERE id = ? AND status IN ('waiting_for_session', 'blocked')`,
      ).run(input.now, run.id);
      if (Number(runChanged.changes) !== 1) {
        throw new Error(`Workflow run ${run.id} cannot start a replacement round`);
      }
      const deliveryChanged = this.db.prepare(
        `UPDATE workflow_deliveries
            SET state = 'cancelled', error = 'discarded_by_operator', updated_at = ?
          WHERE id = ? AND state = 'uncertain'`,
      ).run(input.now, delivery.id);
      if (Number(deliveryChanged.changes) !== 1) {
        throw new Error(`Workflow delivery ${delivery.id} cannot be discarded`);
      }
      this.appendEvent(run.id, "submission_created", {
        submissionId: input.id,
        triggerKey: input.triggerKey,
        round: input.round,
      }, input.now);
      this.appendEvent(run.id, "delivery_uncertain_resolved", {
        deliveryId: delivery.id,
        requestId,
        resolution: "discard_and_new_round",
        submissionId: input.id,
      }, input.now);
      return {
        delivery: this.mustDelivery(delivery.id),
        run: this.mustRun(run.id),
        submission: this.mustSubmission(input.id),
        idempotent: false,
      };
    }, (result) => result ? { kind: "delivery", id: deliveryId, now: input.now } : null);
  }

  submissionReadinessOverride(submissionId: string): WorkflowSubmissionReadinessOverride | null {
    const row = this.db.prepare(`SELECT * FROM workflow_submission_readiness_overrides
      WHERE submission_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`).get(submissionId);
    return row ? parseWorkflowReadinessOverrideRow(row) : null;
  }

  listReadinessOverrides(runId: string): WorkflowSubmissionReadinessOverride[] {
    return (this.db.prepare(
      `SELECT o.*
         FROM workflow_submission_readiness_overrides o
         JOIN workflow_submissions s ON s.id = o.submission_id
        WHERE s.run_id = ?
        ORDER BY o.created_at ASC, o.id ASC`,
    ).all(runId) as unknown[]).map(parseWorkflowReadinessOverrideRow);
  }

  /**
   * How many evidence-preflight refinements this submission's segment chain has spent in a row.
   *
   * Walked through `parentSubmissionId` rather than counted per round, because "consecutive" is
   * the property the cap is about: a round may legitimately reach evidence readiness again after
   * a session action segment interrupted it, and that later gap is a new disagreement rather
   * than a continuation of the one this bound is closing. The walk stops at the first link that
   * is not a preflight refinement, which is the submission the chain grew out of.
   */
  consecutiveEvidencePreflightRefinements(submissionId: string): number {
    const parent = this.db.prepare(`SELECT parent_submission_id, refinement_reason FROM workflow_submissions
      WHERE id=? AND parent_submission_id IS NOT NULL
        AND refinement_reason IN ('evidence_preflight','evidence_recovery','evidence_capture_repair','pull_request_draft_preflight','pull_request_draft_capture')`);
    let refinements = 0;
    const seen = new Set<string>();
    for (let id = submissionId; !seen.has(id);) {
      seen.add(id);
      const row = parent.get(id);
      if (!row) return refinements;
      if (row.refinement_reason === "evidence_preflight") refinements++;
      id = String(row.parent_submission_id);
    }
    throw new WorkflowRowError("workflow_submissions", submissionId, "cyclic evidence refinement ancestry");
  }

  pullRequestDraftPreflightWaitingDetail(runId: string, submissionId: string): { [key: string]: WorkflowJson } | null {
    const row = this.db.prepare(
      `SELECT payload_json FROM workflow_events
        WHERE run_id = ? AND event_kind = 'pull_request_draft_preflight_waiting'
          AND event_id = ?`,
    ).get(runId, `pr-draft-preflight-wait:${submissionId}`) as { payload_json: string } | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.payload_json) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as { [key: string]: WorkflowJson }
        : null;
    } catch {
      return null;
    }
  }

  /** A single manual transition out of a historical wait, preserving the repair budget. */
  resumeLegacyDraftWait(input: {
    id: string;
    runId: string;
    parentSubmissionId: string;
    triggerKey: string;
    triggerSource: "manual";
    now: number;
  }):
    | { ok: true; run: WorkflowRun; submission: WorkflowSubmission; idempotent: boolean }
    | { ok: false; reason: "not_waiting" | "delivery_in_flight" | "request_conflict" } {
    return transaction(this.db, () => {
      const existing = this.submissionByTrigger(input.triggerKey);
      if (existing) {
        if (
          existing.runId === input.runId
          && existing.parentSubmissionId === input.parentSubmissionId
          && existing.refinementReason === "pull_request_draft_preflight"
          && existing.triggerSource === input.triggerSource
        ) {
          return { ok: true, run: this.mustRun(input.runId), submission: existing, idempotent: true };
        }
        return { ok: false, reason: "request_conflict" };
      }
      const run = this.getRunMetadata(input.runId);
      const parent = run && this.latestSubmissionMetadata(run.id);
      if (
        !run
        || !parent
        || parent.id !== input.parentSubmissionId
        || run.status !== "waiting_for_session"
        || run.currentPhase !== "pull_request_draft_preflight"
        || parent.status !== "waiting_for_session"
      ) return { ok: false, reason: "not_waiting" };
      const inFlight = this.db.prepare(
        `SELECT 1 FROM workflow_deliveries
          WHERE run_id = ? AND submission_id = ? AND kind = 'pull_request_draft_preflight'
            AND state IN ('sending', 'uncertain') LIMIT 1`,
      ).get(run.id, parent.id);
      if (inFlight) return { ok: false, reason: "delivery_in_flight" };
      const validatedParent = this.mustSubmission(parent.id);
      this.db.prepare(
        `UPDATE workflow_deliveries
            SET state = 'cancelled', error = 'superseded_by_repair', updated_at = ?
          WHERE run_id = ? AND submission_id = ? AND kind = 'pull_request_draft_preflight'
            AND state = 'prepared'`,
      ).run(input.now, run.id, parent.id);
      this.insertSubmissionInTransaction({
        id: input.id,
        runId: run.id,
        round: parent.round,
        origin: {
          kind: "pull_request_draft_preflight",
          segment: parent.segment + 1,
          parentSubmissionId: parent.id,
        },
        triggerSource: input.triggerSource,
        triggerKey: input.triggerKey,
        context: {},
        evidence: {},
        mode: validatedParent.mode,
        now: input.now,
      });
      const updatedRun = this.setRunState(run.id, "capturing", "capturing", null, input.now);
      this.appendEvent(run.id, "pull_request_draft_preflight_refinement_reserved", {
        parentSubmissionId: parent.id,
        submissionId: input.id,
        round: parent.round,
        segment: parent.segment + 1,
        triggerSource: input.triggerSource,
      }, input.now, `pr-draft-preflight-refinement:${input.id}`);
      return { ok: true, run: updatedRun, submission: this.mustSubmission(input.id), idempotent: false };
    });
  }

  personaOperationCalls(operationId: string): number {
    return (this.db.prepare(`SELECT count(*) AS n FROM workflow_llm_calls c
      JOIN workflow_node_attempts a ON a.id = c.node_attempt_id
      WHERE c.purpose = 'persona_review' AND json_extract(a.review_input_json, '$.operationId') = ?`)
      .get(operationId) as { n: number }).n;
  }

  /** A provider refusal can freeze prompt inputs even when it did not spend a correction. */
  personaOperationHasExecution(operationId: string): boolean {
    return this.db.prepare(`SELECT 1 FROM workflow_llm_calls c
      JOIN workflow_node_attempts a ON a.id = c.node_attempt_id
      WHERE c.purpose = 'persona_review' AND json_extract(a.review_input_json, '$.operationId') = ?
        AND c.error_code IS NOT 'live_run_draining' LIMIT 1`).get(operationId) !== undefined;
  }

  /**
   * Provider refusals have their own elapsed retry window, not a correction execution, and a
   * call the host slept through or refused at live drain does not spend an execution.
   */
  personaOperationCorrectionCalls(operationId: string): number {
    return (this.db.prepare(`SELECT count(*) AS n FROM workflow_llm_calls c
      JOIN workflow_node_attempts a ON a.id = c.node_attempt_id
      WHERE c.purpose = 'persona_review' AND json_extract(a.review_input_json, '$.operationId') = ?
        AND (${PERSONA_PROVIDER_RETRY_CODES.map(() => "c.error_code IS NOT ?").join(" AND ")})
        AND c.error_code IS NOT 'persona_host_suspended'
        AND c.error_code IS NOT 'live_run_draining'`)
      .get(operationId, ...PERSONA_PROVIDER_RETRY_CODES) as { n: number }).n;
  }

  /**
   * Attempts of one node in one submission that a host suspension excused, Persona calls and
   * checks alike. Each is a `host_suspended_attempt` event recorded with the attempt's failure,
   * so it survives a restart, and a block that held its retry back, with the attempt it explains.
   */
  hostSuspendedAttempts(submissionId: string, nodeId: string): number {
    return (this.db.prepare(`SELECT count(*) AS n FROM workflow_events e
      JOIN workflow_submissions s ON s.run_id = e.run_id AND s.id = ?
      WHERE e.event_kind = 'host_suspended_attempt'
        AND json_extract(e.payload_json, '$.submissionId') = ?
        AND json_extract(e.payload_json, '$.nodeId') = ?`)
      .get(submissionId, submissionId, nodeId) as { n: number }).n;
  }

  /** The first completed provider refusal is the durable origin of the retry deadline. */
  personaProviderRetryState(operationId: string): { firstFailureAt: number; failures: number; lastCode: string } | null {
    const rows = this.db.prepare(`SELECT c.finished_at, c.error_code
      FROM workflow_llm_calls c JOIN workflow_node_attempts a ON a.id = c.node_attempt_id
      WHERE c.purpose = 'persona_review' AND json_extract(a.review_input_json, '$.operationId') = ?
        AND c.error_code IN (${PERSONA_PROVIDER_RETRY_CODES.map(() => "?").join(", ")}) AND c.finished_at IS NOT NULL
      ORDER BY c.finished_at, c.rowid`)
      .all(operationId, ...PERSONA_PROVIDER_RETRY_CODES) as Array<{ finished_at: number; error_code: string }>;
    return rows.length ? { firstFailureAt: rows[0]!.finished_at, failures: rows.length, lastCode: rows.at(-1)!.error_code } : null;
  }

  /** Older turn-limit calls recorded only their code. */
  lastPersonaTurnLimit(operationId: string): { diagnostic: string | null } | null {
    const row = this.db.prepare(`SELECT a.error AS diagnostic FROM workflow_llm_calls c
      JOIN workflow_node_attempts a ON a.id = c.node_attempt_id
      WHERE c.purpose = 'persona_review' AND json_extract(a.review_input_json, '$.operationId') = ?
        AND c.error_code = ? ORDER BY c.started_at DESC, c.rowid DESC LIMIT 1`)
      .get(operationId, PERSONA_TURN_LIMIT) as { diagnostic: string | null } | undefined;
    return row ?? null;
  }

  lastPersonaCallErrorCode(attemptId: string): string | null {
    const row = this.db.prepare(`SELECT error_code FROM workflow_llm_calls
      WHERE node_attempt_id = ? AND purpose = 'persona_review'
      ORDER BY started_at DESC, rowid DESC LIMIT 1`)
      .get(attemptId) as { error_code: string | null } | undefined;
    return row?.error_code ?? null;
  }

  lastPersonaOperationRejection(operationId: string) {
    const row = this.db.prepare(lastRejectionSql).get(operationId) as { id: string } | undefined;
    if (!row) return null;
    const rejection = this.getAttempt(row.id)?.reviewRejections?.at(-1);
    if (!rejection) return null;
    if (rejection.rawTruncated !== undefined) return { ...rejection, legacyClipped: false };
    // Historical rejections have no truncation flag. Compare the retained bytes with
    // the output of the same Persona execution, including when recovery changed attempts.
    const call = this.db.prepare(`SELECT output_bytes FROM workflow_llm_calls
      WHERE node_attempt_id = ? AND purpose = 'persona_review' AND attempt = ?
      ORDER BY started_at DESC, rowid DESC LIMIT 1`).get(row.id, rejection.execution) as { output_bytes: number } | undefined;
    return { ...rejection, legacyClipped: (call?.output_bytes ?? 0) > Buffer.byteLength(rejection.raw) };
  }

  retainRejectedPersonaVerdict(
    attemptId: string, execution: number, basis: string, raw: string, correction?: WorkflowPersonaRejection["correction"],
  ): void {
    const previous = this.getAttempt(attemptId)?.reviewRejections ?? [];
    const retained = clipUtf8Bytes(raw, WORKFLOW_EXECUTION_LIMITS.personaRejectionBytes);
    const entry: WorkflowPersonaRejection = { execution, basis, raw: retained, rawTruncated: raw !== retained };
    if (correction && (entry.rawTruncated || correction.format === "direct_conversation_v1")) entry.correction = correction;
    const entries = [...previous.filter(item => item.execution !== execution), entry].slice(-2);
    this.db.prepare("UPDATE workflow_node_attempts SET review_rejections_json = ? WHERE id = ? AND state = 'running'")
      .run(JSON.stringify(entries), attemptId);
  }

  failedCriterionReconciliation(submissionId: string): boolean {
    const row = this.db.prepare(`SELECT state FROM workflow_llm_calls
      WHERE submission_id = ? AND purpose = 'context_reconciliation'
      ORDER BY started_at DESC, attempt DESC LIMIT 1`).get(submissionId) as { state: string } | undefined;
    return row?.state === "failed";
  }

  evidencePreparationFailure(submissionId: string): { [key: string]: WorkflowJson } | null {
    const row = this.db.prepare(`SELECT payload_json FROM workflow_events
      WHERE event_kind = 'evidence_preparation_failed'
        AND event_id = ?`).get(`evidence-preparation-failed:${submissionId}`) as { payload_json: string } | undefined;
    return row ? JSON.parse(row.payload_json) as { [key: string]: WorkflowJson } : null;
  }

  /** Failure, retry disposition and its restart receipt commit together. */
  failEvidencePreparation(input: {
    submissionId: string; kind: "capture" | "mapping"; automatic: boolean;
    detail: { [key: string]: WorkflowJson }; now: number;
  }): WorkflowRun {
    return transaction(this.db, () => {
      const submission = this.mustSubmission(input.submissionId);
      const reason = input.kind === "capture"
        ? "evidence_capture_repair"
          : "evidence_recovery";
      const attempts = this.listSubmissions(submission.runId).filter((candidate) =>
        candidate.round === submission.round && candidate.triggerSource === "session"
        && candidate.refinementReason === reason).length;
      const limit = input.kind === "mapping" ? WORKFLOW_MAPPING_RECOVERY_DELAYS.length : WORKFLOW_CAPTURE_REPAIR_LIMIT;
      const phase: WorkflowRunPhase = input.kind === "capture"
        ? "image_evidence_capture"
          : "evidence_reconciliation_error";
      const detail = this.evidencePreparationFailure(submission.id) ?? {
        ...input.detail,
        ...(input.automatic ? { preparationRecovery: {
          kind: input.kind, submissionId: submission.id, attempts, limit,
          state: attempts < limit ? "pending" : "exhausted",
          retryAt: input.kind === "mapping" && attempts < limit
            ? input.now + WORKFLOW_MAPPING_RECOVERY_DELAYS[attempts]! : null,
        } } : {}),
      };
      const run = this.setRunState(submission.runId, "blocked", phase, detail, input.now);
      this.setSubmissionState(submission.id, "failed", input.now);
      this.appendEvent(run.id, "evidence_preparation_failed", detail, input.now,
        `evidence-preparation-failed:${submission.id}`);
      return run;
    });
  }

  private captureRepairInputsChanged(parent: Pick<WorkflowSubmission, "id" | "stagedImageGeneration">, binding: WorkflowBinding): boolean {
    const failure = this.evidencePreparationFailure(parent.id);
    if (typeof failure?.itemClientId !== "string") return false;
    // A restaged id covers only itself. Set aside the failed item's candidate,
    // then count the remaining fresh ids per source. These groups are disjoint
    // even when several unfrozen registrations share one file.
    // A tray row can disappear after restaging. Retained bytes are identified
    // by the reservation alone. Only unfrozen items need their original
    // registration to be verifiable. Never load proof bytes on the idle sweep.
    const generation = parent.stagedImageGeneration ?? 0;
    return Boolean(this.db.prepare(`WITH staged AS (
        SELECT id, generation, source_kind, source_root, source_locator, evidence_kind, repository_scope, replaces_staging_id
        FROM workflow_evidence_staging
        WHERE note_key = ? AND state = 'staged' AND (repository_scope = 'all' OR source_root = ?)
      ), parent AS (
        SELECT r.staging_id AS id, p.id AS registration_id, p.client_item_id, p.source_kind,
               p.source_root, p.source_locator, p.evidence_kind, p.repository_scope
        FROM workflow_evidence_reservations r
        LEFT JOIN workflow_evidence_staging p ON p.id = r.staging_id AND p.generation <= ?
        WHERE r.submission_id = ?
      ), fresh AS (
        SELECT * FROM staged WHERE source_kind = 'agent' AND generation > ?
          AND id NOT IN (SELECT id FROM parent)
      ), frozen AS (
        SELECT staging_id FROM workflow_submission_images WHERE submission_id = ? AND availability = 'retained'
        UNION ALL
        SELECT staging_id FROM workflow_submission_text_artifacts WHERE submission_id = ? AND availability = 'retained'
      ), unfrozen AS (
        SELECT * FROM parent WHERE NOT EXISTS (SELECT 1 FROM frozen WHERE staging_id = parent.id)
      ), missing AS (
        SELECT * FROM unfrozen WHERE id NOT IN (SELECT id FROM staged)
      )
      SELECT 1 FROM staged s JOIN unfrozen p ON p.client_item_id = ?
        AND s.source_kind = 'agent' AND p.source_kind = 'agent'
        AND s.evidence_kind = p.evidence_kind AND s.source_root = p.source_root AND s.repository_scope = p.repository_scope
      WHERE NOT EXISTS (SELECT 1 FROM unfrozen WHERE registration_id IS NULL)
        AND NOT EXISTS (SELECT 1 FROM fresh linked WHERE linked.replaces_staging_id = p.id AND linked.id <> s.id)
        AND (s.id = p.id OR (s.id IN (SELECT id FROM fresh) AND (
          s.replaces_staging_id = p.id OR (s.replaces_staging_id IS NULL AND s.source_locator = p.source_locator)
        )))
        AND NOT EXISTS (
          SELECT 1 FROM missing other WHERE other.id <> p.id
          GROUP BY other.source_kind, other.source_root, other.source_locator, other.evidence_kind, other.repository_scope
          HAVING count(*) > (
            SELECT count(*) FROM fresh replacement WHERE replacement.id <> s.id
              AND replacement.replaces_staging_id IS NULL
              AND replacement.source_kind = other.source_kind AND replacement.evidence_kind = other.evidence_kind
              AND replacement.source_root = other.source_root AND replacement.source_locator = other.source_locator
              AND replacement.repository_scope = other.repository_scope
          )
        )
      LIMIT 1`)
      .get(binding.noteKey, canonicalWorktreePath(binding.sessionCwd || ""), generation, parent.id, generation,
        parent.id, parent.id, failure.itemClientId));
  }

  private captureRepairDelivered(runId: string, submissionId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM workflow_deliveries WHERE run_id=? AND submission_id=?
      AND kind='evidence_capture_repair' AND state='delivered' LIMIT 1`).get(runId, submissionId);
  }

  /** Persist eligible idle time; delivery age and time spent working are not idle time. */
  observeEvidenceCaptureRepairIdle(input: { runId: string; now: number; settledSince: number | null }): boolean {
    return transaction(this.db, () => {
      const { now, settledSince } = input;
      const run = this.getRunMetadata(input.runId);
      const recovery = run ? workflowPreparationRecovery(runLifecycleRecord(run)) : null;
      if (!run || recovery?.kind !== "capture" || recovery.state !== "pending") return false;
      if (settledSince === null && recovery.idleSince === null) return false;
      const latest = this.latestSubmissionMetadata(run.id);
      const binding = this.getBinding(run.bindingId);
      if (!latest || !binding || recovery.submissionId !== latest.id) return false;
      const delivered = this.captureRepairDelivered(run.id, latest.id);
      const idleSince = settledSince === null || !delivered || this.captureRepairInputsChanged(latest, binding)
        ? null : recovery.idleSince === null || settledSince > recovery.idleSince ? now : recovery.idleSince;
      const stalled = idleSince !== null && idleSince + WORKFLOW_CAPTURE_REPAIR_IDLE_LIMIT_MS <= now;
      if (!stalled && idleSince === recovery.idleSince) return false;
      const detail = this.evidencePreparationFailure(latest.id);
      if (!detail) return false;
      this.setRunState(run.id, "blocked", "image_evidence_capture", {
        ...detail, preparationRecovery: { ...recovery, idleSince, state: stalled ? "stalled" : "pending" },
      }, now);
      if (stalled) this.appendEvent(run.id, "evidence_capture_repair_stalled", { submissionId: latest.id }, now,
        `evidence-capture-stalled:${latest.id}`);
      return true;
    });
  }

  reserveEvidenceCaptureRepair(input: {
    id: string; runId: string; parentId: string; now: number;
  }): WorkflowSubmission | null {
    return transaction(this.db, () => {
      const run = this.getRunMetadata(input.runId);
      if (!run) return null;
      const recovery = workflowPreparationRecovery(runLifecycleRecord(run));
      if (recovery?.kind !== "capture" || recovery.state !== "pending" || recovery.submissionId !== input.parentId) return null;
      const parent = this.latestSubmissionMetadata(run.id);
      const binding = this.getBinding(run.bindingId);
      if (parent?.id !== input.parentId || !binding?.sessionId || binding.state !== "active"
          || binding.deliveryMode !== "live" || this.resumptionPolicy(run.workflowVersionId) !== "auto") return null;
      if (!this.captureRepairDelivered(run.id, parent.id) || this.db.prepare(`SELECT 1 FROM workflow_deliveries
        WHERE run_id=? AND state IN ('sending','uncertain','prepared') LIMIT 1`).get(run.id)) return null;
      if (!this.captureRepairInputsChanged(parent, binding)) return null;
      const attempts = this.db.prepare(`SELECT COUNT(*) AS n FROM workflow_submissions WHERE run_id=? AND round=?
        AND refinement_reason='evidence_capture_repair'`).get(run.id, parent.round)!;
      if (Number(attempts.n) >= WORKFLOW_CAPTURE_REPAIR_LIMIT) return null;
      const generation = this.workflowEvidenceGeneration(binding.noteKey, binding.sessionCwd || "");
      this.insertSubmissionInTransaction({
        id: input.id, runId: run.id, round: parent.round,
        origin: { kind: "evidence_capture_repair", segment: parent.segment + 1, parentSubmissionId: parent.id },
        triggerSource: "session", triggerKey: `evidence-capture-repair:${parent.id}:${generation}`,
        context: {}, evidence: {}, mode: parent.mode, now: input.now,
      });
      this.setRunState(run.id, "capturing", "evidence_readiness_capture", null, input.now);
      this.appendEvent(run.id, "evidence_capture_repair_reserved", {
        submissionId: input.id, parentSubmissionId: parent.id, round: parent.round,
        segment: parent.segment + 1, generation,
      }, input.now);
      return this.mustSubmission(input.id);
    });
  }

  reserveEvidenceRecovery(input: {
    id: string; runId: string; parentId: string; requestId: string; reason: string; now: number;
    automatic?: boolean;
  }): { submission: WorkflowSubmission; idempotent: boolean } | null {
    return transaction(this.db, () => {
      const key = `evidence-recovery:${input.runId}:${input.requestId}`;
      const existing = this.db.prepare("SELECT id, parent_submission_id FROM workflow_submissions WHERE trigger_key=?").get(key);
      if (existing) return existing.parent_submission_id === input.parentId
        ? { submission: this.mustSubmission(String(existing.id)), idempotent: true } : null;
      const run = this.getRunMetadata(input.runId);
      if (!run || !["blocked", "waiting_for_evidence_readiness", "waiting_for_session"].includes(run.status)
          || run.currentPhase === "reattached_resubmit_required" || this.currentRoundReattachment(run.id)) return null;
      const binding = this.getBinding(run.bindingId);
      if (!binding?.sessionId || binding.state !== "active") return null;
      if (input.automatic) {
        const recovery = workflowPreparationRecovery(runLifecycleRecord(run));
        if (recovery?.kind !== "mapping" || !preparationRecoveryDue(recovery, input.now)
            || recovery.submissionId !== input.parentId || binding.deliveryMode !== "live"
            || this.resumptionPolicy(run.workflowVersionId) !== "auto") return null;
      }
      const latest = this.latestSubmissionMetadata(run.id);
      if (latest?.id !== input.parentId || latest.mode !== "full_workflow") return null;
      if (input.automatic && this.db.prepare(`SELECT 1 FROM workflow_submissions WHERE run_id=? AND round=?
        AND refinement_reason='evidence_recovery' AND trigger_source='session' LIMIT 1 OFFSET ?`)
        .get(run.id, latest.round, WORKFLOW_MAPPING_RECOVERY_DELAYS.length - 1)) return null;
      const inFlight = this.db.prepare(`SELECT 1 FROM workflow_deliveries
        WHERE run_id = ? AND state IN ('sending', 'uncertain') LIMIT 1`).get(run.id);
      if (inFlight) return null;
      const parent = this.mustSubmission(input.parentId);
      const parsedContext = WorkflowContextSnapshotSchema.safeParse(parent.context);
      if (!parsedContext.success) return null;
      const context = parsedContext.data;
      if (context.evidence.retention?.state === "pruned"
          || this.listSubmissionImages(parent.id).some((item) => item.availability !== "retained")
          || this.listSubmissionTextArtifacts(parent.id).some((item) => item.availability !== "retained")) return null;
      const { reconciliation: _prior, ...recovered } = context;
      this.insertSubmissionInTransaction({
        id: input.id, runId: run.id, round: parent.round,
        origin: { kind: "evidence_recovery", segment: parent.segment + 1, parentSubmissionId: parent.id },
        triggerSource: input.automatic ? "session" : "manual", triggerKey: key, mode: parent.mode,
        context: workflowJson(recovered), evidence: workflowJson(context.evidence), reserveEvidence: false, now: input.now,
      });
      // Keep the parent's frozen proof, but honor withdrawals committed before this recovery.
      const generation = Math.max(parent.stagedImageGeneration ?? 0,
        this.workflowEvidenceGeneration(binding.noteKey, binding.sessionCwd || ""));
      this.db.prepare("UPDATE workflow_submissions SET staged_image_generation = ? WHERE id = ?")
        .run(generation, input.id);
      this.inheritSubmissionEvidenceInTransaction({
        submissionId: input.id, sourceSubmissionId: parent.id,
        stagingIds: this.listInheritableSubmissionEvidence(parent.id).map((item) => item.stagingId), now: input.now,
      });
      this.db.prepare(`UPDATE workflow_deliveries SET state = 'cancelled', error = 'superseded_by_evidence_recovery', updated_at = ?
        WHERE run_id = ? AND state = 'prepared'`).run(input.now, run.id);
      this.setRunState(run.id, "capturing", "evidence_readiness_capture", null, input.now);
      this.appendEvent(run.id, "evidence_recovery_reserved", {
        submissionId: input.id, parentSubmissionId: parent.id, reason: input.reason,
        round: parent.round, segment: parent.segment + 1,
      }, input.now);
      return { submission: this.mustSubmission(input.id), idempotent: false };
    });
  }

  reserveEvidenceReadinessRefinement(input: {
    id: string;
    runId: string;
    waitingSubmissionId: string;
    triggerKey: string | null;
    manualRetry: boolean;
    now: number;
  }):
    | { ok: true; submission: WorkflowSubmission; idempotent: boolean }
    | {
        ok: false;
        reason:
          | "not_waiting"
          | "no_change"
          | "delivery_in_flight"
          | "request_conflict";
      }
    | { ok: false; reason: "refinement_exhausted"; limit: number } {
    return transaction(this.db, () => {
      const existing = input.triggerKey && this.submissionByTrigger(input.triggerKey);
      if (existing) {
        return existing.runId === input.runId
            && existing.parentSubmissionId === input.waitingSubmissionId
            && existing.refinementReason === "evidence_preflight"
            && existing.triggerSource === (input.manualRetry ? "manual" : "session")
          ? { ok: true, submission: existing, idempotent: true }
          : { ok: false, reason: "request_conflict" };
      }
      const run = this.getRunMetadata(input.runId);
      const parent = run && this.latestSubmissionMetadata(run.id);
      if (
        !run
        || !parent
        || parent.id !== input.waitingSubmissionId
        || run.status !== "waiting_for_evidence_readiness"
        || parent.status !== "waiting_for_evidence_readiness"
      ) return { ok: false, reason: "not_waiting" };
      const binding = this.getBinding(run.bindingId);
      if (!binding) return { ok: false, reason: "not_waiting" };
      const generation = this.workflowEvidenceGeneration(
        binding.noteKey,
        binding.sessionCwd || "",
      );
      if (generation <= (parent.stagedImageGeneration ?? 0)) {
        return { ok: false, reason: "no_change" };
      }
      // Replays recover existing reservations, but exhaustion never buys another segment.
      const refinements = this.consecutiveEvidencePreflightRefinements(parent.id);
      const limit = evidencePreflightRefinementLimit(parent.round);
      if (refinements + 1 > limit) {
        return { ok: false, reason: "refinement_exhausted", limit };
      }
      const inFlight = this.db.prepare(
        `SELECT 1 FROM workflow_deliveries
          WHERE run_id = ? AND submission_id = ? AND kind = 'evidence_readiness'
            AND state IN ('sending', 'uncertain') LIMIT 1`,
      ).get(run.id, parent.id);
      if (inFlight) return { ok: false, reason: "delivery_in_flight" };
      const validatedParent = this.mustSubmission(parent.id);
      this.db.prepare(
        `UPDATE workflow_deliveries
            SET state = 'cancelled', error = 'superseded_by_evidence', updated_at = ?
          WHERE run_id = ? AND submission_id = ? AND kind = 'evidence_readiness'
            AND state = 'prepared'`,
      ).run(input.now, run.id, parent.id);
      this.insertSubmissionInTransaction({
        id: input.id,
        runId: run.id,
        round: parent.round,
        origin: {
          kind: "evidence_preflight",
          segment: parent.segment + 1,
          parentSubmissionId: parent.id,
        },
        triggerSource: input.manualRetry ? "manual" : "session",
        triggerKey: input.triggerKey ?? `evidence-preflight:${run.id}:${parent.id}:${generation}`,
        context: {},
        evidence: {},
        mode: validatedParent.mode,
        now: input.now,
      });
      assertRunLifecycle(run.id, "capturing", "evidence_readiness_capture", null);
      this.db.prepare(
        `UPDATE workflow_runs
            SET status = 'capturing', current_phase = 'evidence_readiness_capture',
                gate_state_json = NULL, updated_at = ?, completed_at = NULL
          WHERE id = ? AND status = 'waiting_for_evidence_readiness'`,
      ).run(input.now, run.id);
      this.appendEvent(run.id, "evidence_preflight_refinement_reserved", {
        parentSubmissionId: parent.id,
        submissionId: input.id,
        round: parent.round,
        segment: parent.segment + 1,
        generation,
        manualRetry: input.manualRetry,
      }, input.now, `readiness-refinement:${input.id}`);
      return { ok: true, submission: this.mustSubmission(input.id), idempotent: false };
    });
  }

  /** Commit the bounded preflight's handoff before activating any evaluator. */
  continueExhaustedEvidenceReadiness(runId: string, submissionId: string, now: number): boolean {
    return transaction(this.db, () => {
      const latest = this.latestSubmissionMetadata(runId);
      if (!latest || latest.id !== submissionId) return false;
      const run = this.getRunMetadata(runId);
      if (!run) return false;
      const eventId = `evidence-preflight-exhausted-continued:${latest.id}`;
      // The handoff event commits with activation. Only that exact handoff can resume it.
      if (run.status === "running" && run.currentPhase === "activating" && latest.status === "running") {
        return Boolean(this.db.prepare("SELECT 1 FROM workflow_events WHERE event_id = ?").get(eventId))
          && this.getSubmission(latest.id)?.readiness?.status === "gaps";
      }
      const capturing = run.status === "capturing" && (latest.status === "running" || latest.status === "capturing");
      const waiting = latest.status === "waiting_for_evidence_readiness"
        && (run.status === "waiting_for_evidence_readiness"
          || (run.status === "blocked" && run.currentPhase === WORKFLOW_PREFLIGHT_REFINEMENT_EXHAUSTED_PHASE));
      if (!capturing && !waiting) return false;
      const limit = evidencePreflightRefinementLimit(latest.round);
      if (latest.segment < limit) return false;
      const refinements = this.consecutiveEvidencePreflightRefinements(latest.id);
      if (refinements < limit) return false;
      if (this.db.prepare(`SELECT 1 FROM workflow_deliveries
        WHERE run_id = ? AND submission_id = ? AND kind = 'evidence_readiness'
          AND state IN ('sending', 'uncertain') LIMIT 1`).get(run.id, latest.id)) return false;
      const version = this.getWorkflowVersionById(run.workflowVersionId);
      if (!workflowEvidenceReadinessPolicyEnforces(version?.evidenceReadinessPolicy)) return false;
      const submission = this.getSubmission(latest.id);
      if (submission?.readiness?.status !== "gaps") return false;
      this.db.prepare(`UPDATE workflow_deliveries
        SET state = 'cancelled', error = 'preflight_exhausted', updated_at = ?
        WHERE run_id = ? AND submission_id = ? AND kind = 'evidence_readiness'
          AND state = 'prepared'`).run(now, run.id, submission.id);
      if (version && workflowRequiresRepositoryCapture(version.graph, workflowCapturedLocalInspector(submission.evidence), submission)) this.activateReadySubmissionClaim(submission, now);
      // Preserve the frozen gaps. This is an engine decision, never an operator override.
      this.setSubmissionState(submission.id, "running", now);
      this.setRunState(run.id, "running", "activating", null, now);
      this.appendEvent(run.id, "evidence_preflight_exhausted_continued", {
        submissionId: submission.id, round: submission.round, segment: submission.segment,
        refinements, limit, gapCodes: submission.readiness.gapCodes,
      }, now, eventId);
      return true;
    });
  }

  overrideEvidenceReadiness(input: {
    id: string;
    runId: string;
    submissionId: string;
    requestId: string;
    reason: string;
    acknowledgedRisk: true;
    now: number;
  }):
    | { ok: true; override: WorkflowSubmissionReadinessOverride; idempotent: boolean }
    | { ok: false; reason: "not_found" | "conflict" | "policy_off" | "request_conflict" } {
    const normalizedReason = input.reason.trim();
    if (!normalizedReason || normalizedReason.length > WORKFLOW_LIMITS.readinessOverrideReason) {
      return { ok: false, reason: "conflict" };
    }
    return transaction(this.db, () => {
      const priorRow = this.db.prepare(
        `SELECT o.*, s.run_id
           FROM workflow_submission_readiness_overrides o
           JOIN workflow_submissions s ON s.id = o.submission_id
          WHERE o.request_id = ?`,
      ).get(input.requestId) as (Record<string, unknown> & { run_id?: string }) | undefined;
      if (priorRow) {
        const prior = parseWorkflowReadinessOverrideRow(priorRow);
        return prior.submissionId === input.submissionId
            && priorRow.run_id === input.runId
            && prior.reason === normalizedReason
            && prior.acknowledgedRisk === input.acknowledgedRisk
          ? { ok: true, override: prior, idempotent: true }
          : { ok: false, reason: "request_conflict" };
      }
      const run = this.getRun(input.runId);
      const submission = this.getSubmission(input.submissionId);
      if (!run || !submission || submission.runId !== run.id) return { ok: false, reason: "not_found" };
      const version = this.getWorkflowVersionById(run.workflowVersionId);
      if (!workflowEvidenceReadinessPolicyEnforces(version?.evidenceReadinessPolicy)) {
        return { ok: false, reason: "policy_off" };
      }
      const latest = this.latestSubmission(run.id);
      // Retain manual continuation for historical exhaustion blocks until the sweep resumes
      // them. Other blocked phases are unrelated to the evidence-readiness decision.
      const preflightExhausted = run.status === "blocked"
        && run.currentPhase === WORKFLOW_PREFLIGHT_REFINEMENT_EXHAUSTED_PHASE;
      if (
        (run.status !== "waiting_for_evidence_readiness" && !preflightExhausted)
        || submission.status !== "waiting_for_evidence_readiness"
        || latest?.id !== submission.id
      ) return { ok: false, reason: "conflict" };
      this.db.prepare(
        `INSERT INTO workflow_submission_readiness_overrides (
           id, submission_id, request_id, actor, reason, acknowledged_risk, created_at
         ) VALUES (?, ?, ?, 'operator', ?, 1, ?)`,
      ).run(input.id, input.submissionId, input.requestId, normalizedReason, input.now);
      const readiness = submission.readiness
        ? { ...submission.readiness, status: "overridden" as const }
        : null;
      if (version && workflowRequiresRepositoryCapture(version.graph, workflowCapturedLocalInspector(submission.evidence), submission)) this.activateReadySubmissionClaim(submission, input.now);
      this.db.prepare(
        `UPDATE workflow_submissions
            SET status = 'running', readiness_json = ?, updated_at = ?
          WHERE id = ? AND status IN ('waiting_for_evidence_readiness','running')`,
      ).run(readiness ? JSON.stringify(readiness) : null, input.now, submission.id);
      assertRunLifecycle(run.id, "running", "activating", null);
      this.db.prepare(
        `UPDATE workflow_runs
            SET status = 'running', current_phase = 'activating', gate_state_json = NULL,
                updated_at = ?, completed_at = NULL
          WHERE id = ?
            AND (status = 'waiting_for_evidence_readiness'
                 OR (status = 'blocked' AND current_phase = ?))`,
      ).run(input.now, run.id, WORKFLOW_PREFLIGHT_REFINEMENT_EXHAUSTED_PHASE);
      const row = this.db.prepare(
        `SELECT * FROM workflow_submission_readiness_overrides WHERE id = ?`,
      ).get(input.id);
      return { ok: true, override: parseWorkflowReadinessOverrideRow(row), idempotent: false };
    });
  }

  appendEvent(
    runId: string,
    kind: string,
    payload: WorkflowJson,
    now = Date.now(),
    eventId?: string,
  ): WorkflowEvent {
    return this.mutate(() => {
      const payloadJson = JSON.stringify(payload);
      if (eventId) {
        if (eventId.length > 200) throw new Error("Workflow event id exceeds 200 characters");
        const existing = this.db.prepare(
          `SELECT * FROM workflow_events WHERE event_id = ?`,
        ).get(eventId);
        if (existing) {
          const parsed = parseWorkflowEventRow(existing);
          if (parsed.runId !== runId || parsed.kind !== kind || JSON.stringify(parsed.payload) !== payloadJson) {
            throw new Error(`Workflow event replay conflict for ${eventId}`);
          }
          return parsed;
        }
      }
      // Audit events can outlive the run or binding. Preserve the event with an
      // unknown owner when there is no session to attribute it to.
      const result = this.db.prepare(
        `INSERT INTO workflow_events (event_id, run_id, ts, event_kind, payload_json, owner_session_id, owner_session_name)
         SELECT ?, event.run_id, ?, ?, ?, COALESCE(b.session_id,b.last_session_id), b.session_name
         FROM (SELECT ? AS run_id) event LEFT JOIN workflow_runs r ON r.id=event.run_id
         LEFT JOIN workflow_bindings b ON b.id=r.binding_id`,
      ).run(eventId ?? null, now, kind, payloadJson, runId);
      const row = this.db.prepare(`SELECT * FROM workflow_events WHERE id = ?`).get(Number(result.lastInsertRowid));
      workflowLog("info", { run: runId, event: kind });
      return parseWorkflowEventRow(row);

    }, (event) => ({ kind: "event", event, now }));
  }

  /**
   * Say out loud that a run froze an ask that looks wrong. Once, at the freeze, and never again.
   *
   * `objective` appends nothing. An event on the healthy case would be one row per run for
   * ever, saying only that the ordinary thing happened, and the events an operator scrolls
   * for would be buried under it - the same noise the badge avoids by drawing nothing.
   *
   * The event id is derived from the run alone rather than from the verdict beside it. A
   * retried creation replays the same classification, so `appendEvent`'s deduplication answers
   * it with the row already there; a retry that somehow produced a DIFFERENT verdict for one
   * run is a contradiction rather than a second event, and the replay conflict it raises is
   * the honest response to it.
   *
   * Called from inside the creating transaction, so a run and its announcement commit
   * together or not at all.
   */
  private announceIntentProvenance(
    runId: string,
    provenance: WorkflowRunIntentProvenance,
  ): void {
    if (provenance.verdict === "objective") return;
    this.appendEvent(runId, "run_intent_classified", {
      verdict: provenance.verdict,
      signals: provenance.signals,
      reason: provenance.reason,
    }, provenance.classifiedAt, `run-intent-classified:${runId}`);
  }

  /** The newest event of one kind on a run, read with a bounded query rather than the Timeline. */
  latestEvent(runId: string, kind: string): WorkflowEvent | null {
    const row = this.db.prepare(
      `SELECT * FROM workflow_events WHERE run_id = ? AND event_kind = ? ORDER BY id DESC LIMIT 1`,
    ).get(runId, kind);
    return row ? parseWorkflowEventRow(row) : null;
  }

  listEvents(runId: string): WorkflowEvent[] {
    return (this.db.prepare(
      `SELECT * FROM workflow_events WHERE run_id = ? ORDER BY id ASC`,
    ).all(runId) as unknown[]).map(parseWorkflowEventRow);
  }

  *runEventsOfKind(runId: string, kind: string): Iterable<WorkflowEvent> {
    const rows = this.db.prepare(
      "SELECT * FROM workflow_events WHERE run_id = ? AND event_kind = ? ORDER BY id ASC",
    ).iterate(runId, kind);
    for (const row of rows) yield parseWorkflowEventRow(row);
  }

  *recordedOperatorDecisionEvents(runId: string): Iterable<{ event: WorkflowEvent; recordingOrder: number | null }> {
    const rows = this.db.prepare(`SELECT e.*, recorded.ordinal AS recordingOrder
      FROM workflow_events AS e LEFT JOIN workflow_decision_recording_order AS recorded ON recorded.workflow_event_id = e.id
      WHERE e.run_id = ? AND e.event_kind = 'operator_decision_recorded' ORDER BY e.id ASC`).iterate(runId) as
      Iterable<{ recordingOrder: number | null }>;
    for (const row of rows) yield { event: parseWorkflowEventRow(row), recordingOrder: row.recordingOrder };
  }

  /**
   * The newest events of one kind across EVERY run, for a fleet-wide aggregate.
   *
   * Newest-first in SQL and reversed here, so the cap keeps the most recent window rather
   * than the oldest one, and the caller still reads in append order. `truncated` is returned
   * rather than inferred by the caller comparing lengths: an aggregate that silently drops
   * older attempts reads as a complete history of the fleet, which is the one thing this
   * telemetry must not do.
   *
   * A malformed payload becomes `null` rather than throwing. One unreadable row must not
   * cost an operator the other 1,999, and the aggregate counts what it could not read.
   */
  listEventsOfKind(kind: string, limit: number): {
    rows: { runId: string; timestamp: number; payload: unknown }[];
    truncated: boolean;
  } {
    const rows = this.db.prepare(
      `SELECT run_id, ts, payload_json FROM workflow_events
        WHERE event_kind = ?
        ORDER BY id DESC
        LIMIT ?`,
    ).all(kind, limit + 1) as { run_id: string; ts: number; payload_json: string }[];
    const truncated = rows.length > limit;
    return {
      rows: rows.slice(0, limit).reverse().map((row) => ({
        runId: String(row.run_id),
        timestamp: Number(row.ts),
        payload: ((): unknown => {
          try {
            return JSON.parse(row.payload_json);
          } catch {
            return null;
          }
        })(),
      })),
      truncated,
    };
  }

  /** One capped append-order window across a bounded set of related event kinds. */
  listEventsOfKinds(kinds: readonly string[], limit: number): {
    rows: Array<{
      eventId: string | null;
      runId: string;
      timestamp: number;
      kind: string;
      payload: unknown;
    }>;
    truncated: boolean;
  } {
    if (kinds.length === 0) return { rows: [], truncated: false };
    const placeholders = kinds.map(() => "?").join(", ");
    const rows = this.db.prepare(
      `SELECT event_id, run_id, ts, event_kind, payload_json FROM workflow_events
        WHERE event_kind IN (${placeholders})
        ORDER BY id DESC
        LIMIT ?`,
    ).all(...kinds, limit + 1) as Array<{
      event_id: string | null;
      run_id: string;
      ts: number;
      event_kind: string;
      payload_json: string;
    }>;
    const truncated = rows.length > limit;
    return {
      rows: rows.slice(0, limit).reverse().map((row) => ({
        eventId: row.event_id,
        runId: String(row.run_id),
        timestamp: Number(row.ts),
        kind: row.event_kind,
        payload: ((): unknown => {
          try {
            return JSON.parse(row.payload_json);
          } catch {
            return null;
          }
        })(),
      })),
      truncated,
    };
  }

  listEventPage(runId: string, after = 0, limit = DEFAULT_DETAIL_PAGE_SIZE): WorkflowEventPage {
    const rows = (this.db.prepare(
      `SELECT * FROM workflow_events
        WHERE run_id = ? AND id > ?
        ORDER BY id ASC
        LIMIT ?`,
    ).all(runId, after, limit + 1) as unknown[]).map(parseWorkflowEventRow);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit);
    return {
      items,
      nextAfter: hasMore ? items.at(-1)?.id ?? null : null,
    };
  }

  getLlmCall(id: string): WorkflowLlmCall | null {
    const row = this.db.prepare("SELECT * FROM workflow_llm_calls WHERE id = ?").get(id);
    return row ? parseWorkflowLlmCallRow(row) : null;
  }

  listLlmCallsFinishedAt(runId: string, now: number): WorkflowLlmCall[] {
    return this.db.prepare("SELECT * FROM workflow_llm_calls WHERE run_id = ? AND finished_at = ?")
      .all(runId, now).map(parseWorkflowLlmCallRow);
  }

  listLlmCallPage(
    runId: string,
    after: string | null = null,
    limit = DEFAULT_DETAIL_PAGE_SIZE,
  ): WorkflowLlmCallPage {
    const rows = (after
      ? this.db.prepare(
          `SELECT c.* FROM workflow_llm_calls c
            WHERE c.run_id = ?
              AND (
                c.started_at > COALESCE((
                  SELECT started_at FROM workflow_llm_calls
                   WHERE id = ? AND run_id = ?
                ), -1)
                OR (
                  c.started_at = COALESCE((
                    SELECT started_at FROM workflow_llm_calls
                     WHERE id = ? AND run_id = ?
                  ), -1)
                  AND c.id > ?
                )
              )
            ORDER BY c.started_at ASC, c.id ASC
            LIMIT ?`,
        ).all(runId, after, runId, after, runId, after, limit + 1)
      : this.db.prepare(
          `SELECT * FROM workflow_llm_calls
            WHERE run_id = ?
            ORDER BY started_at ASC, id ASC
            LIMIT ?`,
        ).all(runId, limit + 1)) as unknown[];
    const parsed = rows.map(parseWorkflowLlmCallRow);
    const hasMore = parsed.length > limit;
    const items = parsed.slice(0, limit);
    return {
      items,
      nextAfter: hasMore ? items.at(-1)?.id ?? null : null,
    };
  }

  insertLlmCall(call: WorkflowLlmCall): void {
    return this.mutate(() => {
      this.db.prepare(
        `INSERT INTO workflow_llm_calls (
           id, run_id, submission_id, node_attempt_id, purpose, runner_id, model_id, effort,
           attempt, state, started_at, finished_at, duration_ms, input_bytes, output_bytes,
           cost_usd, error_code
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        call.id, call.runId, call.submissionId, call.nodeAttemptId, call.purpose,
        call.runner, call.model, call.effort ?? null, call.attempt, call.state, call.startedAt, call.finishedAt,
        call.durationMs, call.inputBytes, call.outputBytes, call.costUsd, call.errorCode,
      );
      workflowLog("info", {
        run: call.runId,
        submission: call.submissionId,
        event: "model_call_started",
        call: call.id,
        purpose: call.purpose,
        runner: call.runner,
        model: call.model,
        attempt: call.attempt,
        input_bytes: call.inputBytes,
      });

    }, () => ({ kind: "call", id: call.id, now: call.startedAt }));
  }

  finishLlmCall(
    id: string,
    state: WorkflowLlmCall["state"],
    outputBytes: number,
    errorCode: string | null,
    now = Date.now(),
    providerDiagnostic?: string,
  ): void {
    return this.mutate(() => {
      const updated = this.db.prepare(
        `UPDATE workflow_llm_calls
            SET state = ?, finished_at = ?, duration_ms = ? - started_at,
                output_bytes = ?, error_code = ?
          WHERE id = ? AND state = 'running'
          RETURNING run_id, submission_id, node_attempt_id, runner_id, model_id, duration_ms`,
      ).get(state, now, now, outputBytes, errorCode, id) as {
        run_id: string;
        submission_id: string;
        node_attempt_id: string | null;
        runner_id: string;
        model_id: string;
        duration_ms: number;
      } | undefined;
      // A cancellation or restart can settle the row while the provider callback is
      // still unwinding. Do not log the later callback as if it replaced that durable
      // outcome.
      if (!updated) return;
      const automaticProviderStop = isPersonaProviderRetry(errorCode) || errorCode === "provider_authentication_required";
      if (providerDiagnostic && (errorCode === PERSONA_TURN_LIMIT || errorCode === "persona_token_exhausted" || automaticProviderStop)) {
        // Settle the call and save its cause together, before a restart can split them.
        this.db.prepare(`UPDATE workflow_node_attempts SET error = ? WHERE id = ? AND state = 'running'
          AND (? = 0 OR json_extract(review_input_json, '$.autoInfrastructureRetry') = 1)`)
          .run(scrubRunnerError(providerDiagnostic).slice(0, 500), updated.node_attempt_id, automaticProviderStop ? 1 : 0);
      }
      workflowLog(state === "succeeded" ? "info" : "warn", {
        run: updated.run_id,
        submission: updated.submission_id,
        event: "model_call_finished",
        call: id,
        runner: updated.runner_id,
        model: updated.model_id,
        state,
        duration_ms: updated.duration_ms,
        output_bytes: outputBytes,
        error: errorCode,
        // The provider's own bounded error, for a call that failed before it answered: a
        // ledger code alone cannot say whether agy timed out, was rate limited or replied empty.
        ...(state !== "succeeded" && providerDiagnostic ? { message: scrubRunnerError(providerDiagnostic) } : {}),
      });

    }, () => ({ kind: "call", id, now }));
  }

  interruptRunningLlmCalls(runId: string, now = Date.now()): void {
    return this.mutate(() => {
      this.db.prepare(
        `UPDATE workflow_llm_calls
            SET state = 'interrupted', finished_at = ?, duration_ms = ? - started_at,
                error_code = 'daemon_restart'
          WHERE run_id = ? AND state = 'running'`,
      ).run(now, now, runId);

    }, () => ({ kind: "calls_settled", runId, now }));
  }

  staleBlockedRuns(before: number, after?: RunCursor): RunCursor[] {
    // Wrap after the last attempted row so persistent failures cannot monopolize a batch.
    return this.db.prepare(
      `SELECT r.id, r.updated_at AS updatedAt FROM workflow_runs r
        WHERE ${staleBlockEligibility}
        ORDER BY (r.updated_at, r.id) <= (?, ?), r.updated_at, r.id LIMIT ?`,
    ).all({ $before: before }, ...WORKFLOW_RUN_PHASES, after?.updatedAt ?? null, after?.id ?? null, WORKFLOW_RETENTION_BATCH_SIZE) as RunCursor[];
  }

  isStaleBlockedRun(id: string, before: number): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM workflow_runs r WHERE r.id = ? AND ${staleBlockEligibility}`)
      .get({ $before: before }, id, ...WORKFLOW_RUN_PHASES));
  }

  // Two covering index seeks can rule out work without opening any run's
  // history. Even a single possible match needs worker-side discovery.
  mayHaveRetentionCandidates(sweep: RetentionSweep): boolean {
    return !!this.db.prepare(`SELECT 1 FROM workflow_runs INDEXED BY idx_workflow_runs_status_updated
      WHERE status IN ('completed', 'cancelled') LIMIT 1`).get()
      || (sweep.mode === "age-only" && !!this.db.prepare(`SELECT 1 FROM workflow_runs INDEXED BY idx_workflow_runs_status_updated
        WHERE status = 'blocked' AND updated_at <= ? LIMIT 1`).get(sweep.completedRunsBefore));
  }

  retentionRequest(input: RetentionSweep, after?: RunCursor) {
    return { input, after, compactionCursor: this.compactionCursor, deletionCursor: this.deletionCursor };
  }

  // Rotate past failures in each full batch independently, then wrap.
  retentionCandidates(request: ReturnType<WorkflowStore["retentionRequest"]>) {
    const { input } = request;
    if (!WORKFLOW_RETENTION_MODES.includes(input.mode)) throw new TypeError("A valid workflow retention mode is required");
    const nextBatch = (eligible: string, cutoff: number, after?: FinishedRunCursor, eligibilityArgs: number[] = []) =>
      this.db.prepare(`SELECT r.id, r.completed_at AS completedAt ${eligible} AND r.completed_at <= ?
        ORDER BY ${after ? "(r.completed_at, r.id) <= (?, ?)," : ""} r.completed_at, r.id LIMIT ?`)
        .all(...eligibilityArgs, cutoff, ...(after ? [after.completedAt, after.id] : []), WORKFLOW_RETENTION_BATCH_SIZE) as FinishedRunCursor[];
    const compactionCandidates = nextBatch(`${retentionEligibleRuns} AND r.evidence_pruned_at IS NULL AND r.retention_delete_keep IS NULL`,
      input.rawEvidenceBefore, request.compactionCursor);

    // Only intact runs count toward the keep floor. A partially deleted run
    // can resume under its original floor even if a newer binding was reset.
    const deletionCandidates = input.mode === "age-only"
      ? nextBatch(retentionEligibleRuns, input.completedRunsBefore, request.deletionCursor)
      : nextBatch(`FROM (
          SELECT r.id, r.completed_at, r.retention_delete_keep,
            COUNT(*) FILTER (WHERE r.retention_delete_keep IS NULL) OVER (
              ORDER BY r.completed_at DESC, r.id DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
            ) AS newer
          ${retentionEligibleRuns}
        ) r WHERE (r.newer >= ? OR r.retention_delete_keep >= ?)`,
        input.completedRunsBefore, request.deletionCursor, [input.maxCompletedRuns, input.maxCompletedRuns]);

    const blocked = input.mode === "age-only"
      ? this.staleBlockedRuns(input.completedRunsBefore, request.after) : [];
    return { compactionCandidates, deletionCandidates, blocked };
  }

  // A binding reset can promote a candidate without touching its own row.
  // Count only newer eligible runs, stopping at the configured floor.
  legacyDeletionAllowed({ runId, keep }: LegacyRetentionCheck): boolean {
    return !!this.db.prepare(`SELECT 1 FROM workflow_runs r INDEXED BY idx_workflow_retention_newest
      WHERE ${retentionEligibility} AND r.retention_delete_keep IS NULL
        AND (r.completed_at, r.id) > (SELECT completed_at, id FROM workflow_runs WHERE id = ?)
      ORDER BY r.completed_at DESC, r.id DESC LIMIT 1 OFFSET ?`).get(runId, keep - 1);
  }

  runRetention(input: RetentionSweep): WorkflowRetentionResult {
    const steps = this.applyRetention(input, this.retentionCandidates(this.retentionRequest(input)));
    let step = steps.next();
    while (!step.done) step = steps.next(step.value ? { allowed: this.legacyDeletionAllowed(step.value) } : undefined);
    return step.value;
  }

  /** The worker nominates runs. The writer checks eligibility at each commit
   * boundary. No SQLite statement or transaction spans a yield. */
  *applyRetention(input: RetentionSweep, { compactionCandidates, deletionCandidates }:
    ReturnType<WorkflowStore["retentionCandidates"]>):
    Generator<void | LegacyRetentionCheck, WorkflowRetentionResult, false | { allowed: boolean } | undefined> {
    const compactedRunIds: string[] = [];
    const deletedRunIds: string[] = [];
    const failed = new Set<string>();
    const result = (finishedBatchFull: boolean): WorkflowRetentionResult => ({
      compactedRunIds, deletedRunIds, failedRunCount: failed.size, finishedBatchFull,
    });
    for (const stage of ["compact", "delete"] as const) {
      const compact = stage === "compact";
      const candidates = compact ? compactionCandidates : deletionCandidates;
      const finished = compact ? compactedRunIds : deletedRunIds;
      for (const { id } of candidates) {
        if (failed.has(id)) continue;
        let startedHere = false;
        const progress = newCompactionProgress();
        let snapshot: WorkflowRun | null = null;
        let more: boolean;
        do {
          more = false;
          let floorMet: boolean | undefined = true;
          if (!compact && input.mode === "legacy" && input.maxCompletedRuns > 0) {
            // The daemon is the sole writer. If it wrote while the reader
            // ranked the live population, that snapshot cannot authorize a
            // delete. Retry briefly, then defer this run to a later sweep.
            const changes = this.db.prepare("SELECT total_changes() AS revision");
            floorMet = undefined;
            for (let retry = 0; retry < 3; retry++) {
              const revision = changes.get()!.revision;
              const check = yield { kind: "legacyRetention", runId: id, keep: input.maxCompletedRuns };
              if (check === false) return result(false);
              if (revision !== changes.get()!.revision) continue;
              floorMet = check?.allowed;
              break;
            }
            if (floorMet === undefined) break;
          }
          try {
            const outcome = transaction(this.db, () => {
              // Validate the frozen intent once. Recheck the version of the
              // terminal row and all live protections on every page.
              const run = snapshot ??= this.getRun(id);
              if (!run) {
                if (this.db.prepare("SELECT 1 FROM workflow_runs WHERE id = ?").get(id)) {
                  throw new WorkflowRowError("workflow_runs", id, "row is malformed");
                }
                return "skip";
              }
              const eligible = this.db.prepare(`SELECT r.retention_delete_keep, r.evidence_pruned_at,
                  r.completed_at <= ? AS compaction_due ${retentionEligibleRuns}
                AND r.id = ? AND r.status = ? AND r.updated_at = ?
                AND r.completed_at <= ? ${compact ? "AND r.evidence_pruned_at IS NULL AND r.retention_delete_keep IS NULL" : ""}`)
                .get(input.rawEvidenceBefore, id, run.status, run.updatedAt, compact ? input.rawEvidenceBefore : input.completedRunsBefore);
              if (!eligible) return "skip";
              if (compact) return this.compactHistoryPage(run, input.now, progress);
              // A reset during this pass still stops the next page. Only a
              // subsequent sweep can resume a previously committed deletion.
              const keep = eligible.retention_delete_keep;
              if (!floorMet && (startedHere || typeof keep !== "number" || keep < input.maxCompletedRuns)) return "skip";
              // The two candidate cursors can rotate independently. Never
              // bypass a due compaction just because it fell off this page.
              if (keep === null && eligible.compaction_due && eligible.evidence_pruned_at === null) return "skip";
              const page = this.deleteHistoryPage(run, input.now);
              if (page === "more" && keep === null) {
                this.db.prepare("UPDATE workflow_runs SET retention_delete_keep=? WHERE id=?")
                  .run(input.mode === "legacy" ? input.maxCompletedRuns : 0, id);
                startedHere = true;
              }
              return page;
            });
            if (outcome === "done") finished.push(id);
            more = outcome === "more";
          } catch (error) {
            diagnose(error);
            failed.add(id);
          }
          // A changed policy stops before the next transaction. Completed
          // pages already reclaimed their unreferenced staging rows.
          if ((yield) === false) return result(false);
        } while (more);
      }
      const cursor = candidates.length === WORKFLOW_RETENTION_BATCH_SIZE && finished.length < candidates.length
        ? candidates.at(-1) : undefined;
      if (compact) this.compactionCursor = cursor;
      else this.deletionCursor = cursor;
    }
    return result(compactionCandidates.length === WORKFLOW_RETENTION_BATCH_SIZE
      || deletionCandidates.length === WORKFLOW_RETENTION_BATCH_SIZE);
  }

  private compactHistoryPage(run: WorkflowRun, now: number, progress: ReturnType<typeof newCompactionProgress>) {
    // A packet can span several commits. Resume it before advancing to
    // the next submission. Only plain data survives a yield.
    if (progress.packet) {
      if (progress.packet.next().done) progress.packet = undefined;
      return "more";
    }
    const rows = this.db.prepare(`SELECT id, round, segment, mode, status, context_json FROM workflow_submissions
      WHERE run_id = ? AND (round, segment) > (?, ?) ORDER BY round, segment LIMIT ?`)
      .all(run.id, progress.round, progress.segment, RETENTION_SUBMISSIONS_PER_STEP) as Array<{
        id: string; round: number; segment: number; mode: string; status: string; context_json: string;
      }>;
    if (rows.length) {
      if (progress.readers === undefined) {
        const version = this.getWorkflowVersionById(run.workflowVersionId);
        progress.readers = version ? JSON.stringify([...this.repositoryReaderNodes(version)]) : null;
      }
      for (const row of rows) {
        progress.round = row.round;
        progress.segment = row.segment;
        const packet = this.compactSubmission(row, progress.counts, now, run, progress.readers);
        if (!packet.next().done) {
          progress.packet = packet;
          return "more";
        }
      }
      if (rows.length === RETENTION_SUBMISSIONS_PER_STEP) return "more";
    }
    if (!this.compactRunArtifacts(run.id, now)) return "more";
    this.appendEvent(run.id, "evidence_pruned", progress.counts, now);
    this.db.prepare("UPDATE workflow_runs SET evidence_pruned_at = ?, updated_at = ? WHERE id = ?")
      .run(now, now, run.id);
    return "done";
  }

  /** Both ledgers have a unique (submission_id, ordinal) index. Finish
   * each query before yielding, including when the ordinals have gaps. */
  private *evidencePages(id: string, columns: "*" | "ordinal") {
    for (const table of ["workflow_submission_images", "workflow_submission_text_artifacts"] as const) {
      let after: number | undefined;
      for (;;) {
        const page = this.db.prepare(`SELECT ${columns} FROM ${table}
          WHERE submission_id=? ${after === undefined ? "" : "AND ordinal>?"} ORDER BY ordinal LIMIT ?`)
          .all(id, ...(after === undefined ? [] : [after]), RETENTION_EVIDENCE_PAGE);
        if (!page.length) break;
        after = Number(page.at(-1)!.ordinal);
        yield { table, page };
        if (page.length < RETENTION_EVIDENCE_PAGE) break;
      }
    }
  }

  private *compactSubmission(
    row: { id: string; mode: string; status: string; context_json: string },
    counts: ReturnType<typeof newCompactionProgress>["counts"],
    now: number,
    run: WorkflowRun,
    readers: string | null,
  ): Generator<void> {
    yield* this.compactContext(row, counts, now);
    // Validation can yield before finding a malformed row. Release only
    // this validated packet's claim, never the rest of the submission page.
    while (!this.releaseRetentionClaim(run, row.id, now, readers)) yield;
    for (const { table, page } of this.evidencePages(row.id, "ordinal")) {
      const first = Number(page[0]!.ordinal);
      const last = Number(page.at(-1)!.ordinal);
      const where = "WHERE submission_id=? AND ordinal BETWEEN ? AND ? AND availability='retained'";
      if (table === "workflow_submission_images") {
        const paths = this.db.prepare(`UPDATE workflow_submission_images SET availability='pruned', pruned_at=?
          ${where} RETURNING storage_relative_path`).all(now, row.id, first, last);
        this.queueUnreferencedBodies(paths, now);
      } else {
        this.db.prepare(`UPDATE workflow_submission_text_artifacts SET content='', availability='pruned', pruned_at=?
          ${where}`).run(now, row.id, first, last);
      }
      if (page.length === RETENTION_EVIDENCE_PAGE) yield;
    }
  }

  private *compactContext(
    row: { id: string; mode: string; status: string; context_json: string },
    counts: ReturnType<typeof newCompactionProgress>["counts"],
    now: number,
  ): Generator<void> {
    if (row.mode !== "full_workflow") return;
    const context = parseJson("workflow_submissions", row.id, "context_json",
      row.context_json, WorkflowJsonSchema, WORKFLOW_EXECUTION_LIMITS.contextJsonBytes);
    const full = readFullWorkflowContext(context, row.status);
    if (full.kind === "not_captured") return;
    if (full.kind !== "captured") {
      throw new WorkflowRowError("workflow_submissions", row.id, "context_json is not a captured workflow context");
    }
    const parsed = full.context;
    const evidence = parsed.evidence;
    let summary = evidence.retention;
    // The packet's existing pruning summary is the durable checkpoint. A
    // new daemon can rebuild the event totals without rewriting old packets.
    if (summary?.state !== "pruned") {
      // Validate the whole ledger before pruning any body. Seek by the
      // unique (submission_id, ordinal) index, dropping raw text immediately.
      const images: WorkflowEvidenceImage[] = [];
      const artifacts: WorkflowEvidenceTextArtifact[] = [];
      let imageCount = 0, imageBytes = 0, textArtifactCount = 0, textArtifactBytes = 0;
      let remaining: number = WORKFLOW_EXECUTION_LIMITS.contextJsonBytes;
      for (const { table, page } of this.evidencePages(row.id, "*")) {
        for (const value of page) {
          const item = table === "workflow_submission_images"
            ? workflowEvidenceImageFromRow(parseWorkflowSubmissionImageRow(value))
            : workflowEvidenceTextArtifactFromRow(parseWorkflowSubmissionTextArtifactRow(value));
          item.availability = "pruned";
          item.prunedAt = now;
          if ("content" in item) item.content = "";
          if (remaining >= 0) remaining -= Buffer.byteLength(JSON.stringify(item));
          if ("content" in item) {
            textArtifactCount++;
            textArtifactBytes += item.bytes;
            if (remaining >= 0) artifacts.push(item);
          } else {
            imageCount++;
            imageBytes += item.bytes;
            if (remaining >= 0) images.push(item);
          }
        }
        if (page.length === RETENTION_EVIDENCE_PAGE) yield;
      }
      summary = {
        state: "pruned", prunedAt: now,
        diffBytes: utf8.encode(evidence.diff).byteLength,
        workingTreeStatusEntries: evidence.workingTreeStatus.length,
        transcriptMessages: evidence.transcript.length,
        standardsDocuments: evidence.standards.length,
        imageCount, imageBytes, textArtifactCount, textArtifactBytes,
      };
      parsed.evidence = {
        ...evidence, diff: "", workingTreeStatus: [], transcript: [], retention: summary,
        standards: evidence.standards.map(document => ({ ...document, text: "" })),
        images: [], artifacts: [],
      };
      // The probe uses no manifest fields. Avoid validating the same
      // historical rows a second time, all at once.
      const probe = repositoryProbeEvidence(parsed);
      // Older ledgers can exceed the entire context budget. Preserve their
      // metadata in the ledger and totals in the snapshot, never a partial list.
      if (remaining >= 0) {
        parsed.evidence.images = images;
        parsed.evidence.artifacts = artifacts;
      }
      let json = JSON.stringify(parsed);
      if (Buffer.byteLength(json) > WORKFLOW_EXECUTION_LIMITS.contextJsonBytes) {
        parsed.evidence.images = [];
        parsed.evidence.artifacts = [];
        json = JSON.stringify(parsed);
      }
      this.db.prepare(`UPDATE workflow_submissions SET context_json = ?, repository_probe_json = ?,
        evidence_json = ?, updated_at = ? WHERE id = ?`).run(json,
        JSON.stringify(probe), JSON.stringify(parsed.evidence), now, row.id);
    }
    counts.submissions++;
    counts.diffBytes += summary.diffBytes;
    counts.workingTreeStatusEntries += summary.workingTreeStatusEntries;
    counts.transcriptMessages += summary.transcriptMessages;
    counts.standardsDocuments += summary.standardsDocuments;
    counts.imageCount += summary.imageCount ?? 0;
    counts.imageBytes += summary.imageBytes ?? 0;
    counts.textArtifactCount += summary.textArtifactCount ?? 0;
    counts.textArtifactBytes += summary.textArtifactBytes ?? 0;
  }

  private compactRunArtifacts(runId: string, now: number): boolean {
    const commands = this.db.prepare(`UPDATE workflow_command_artifacts SET availability='pruned', pruned_at=?
      WHERE rowid IN (SELECT rowid FROM workflow_command_artifacts
        WHERE run_id=? AND availability='retained' LIMIT ?)`).run(now, runId, RETENTION_ROWS_PER_STEP);
    if (commands.changes === RETENTION_ROWS_PER_STEP) return false;
    const deliveries = this.db.prepare(`UPDATE workflow_deliveries SET payload='', payload_pruned_at=?,
      error=CASE WHEN error IS NULL THEN NULL
        WHEN length(error)<=100 AND error NOT GLOB '*[^a-zA-Z0-9_:-]*' THEN error ELSE 'delivery_error' END
      WHERE rowid IN (SELECT rowid FROM workflow_deliveries
        WHERE run_id=? AND state IN ('delivered','refused') AND payload_pruned_at IS NULL LIMIT ?)
      RETURNING note_key`).all(now, runId, RETENTION_ROWS_PER_STEP);
    // The payload marker is durable. Revisit every pruned delivery, including
    // ones from an interrupted sweep, until the last live receipt is gone.
    const discarded = this.db.prepare(`UPDATE workflow_delivery_turns SET discarded_at=?
      WHERE rowid IN (
        SELECT t.rowid FROM workflow_deliveries d INDEXED BY idx_workflow_pruned_receipts
        CROSS JOIN workflow_delivery_turns t INDEXED BY idx_workflow_pending_turns ON t.delivery_id=d.id
        WHERE d.run_id=? AND d.has_transcript_receipt=1 AND d.payload_pruned_at IS NOT NULL
          AND t.discarded_at IS NULL LIMIT ?
      ) RETURNING note_key`).all(now, runId, RETENTION_ROWS_PER_STEP);
    // Pruned payloads must disappear from the cache even when the corresponding
    // turn is on a later page.
    for (const key of new Set([...deliveries, ...discarded].map(row => String(row.note_key)))) {
      noteDiscardedWorkflowReceipt(key);
    }
    return deliveries.length < RETENTION_ROWS_PER_STEP && discarded.length < RETENTION_ROWS_PER_STEP;
  }

  private releaseRetentionClaim(run: WorkflowRun, submissionId: string, now: number, readers: string | null): boolean {
    if (readers) {
      // Up to four packets can finish in one transaction. Share the same
      // per-turn attempt budget even when each has queued readers.
      const limit = Math.floor(RETENTION_ROWS_PER_STEP / RETENTION_SUBMISSIONS_PER_STEP);
      const cancelled = this.db.prepare(`UPDATE workflow_node_attempts SET state='cancelled', error=?,
        retry_at=NULL, finished_at=COALESCE(finished_at,?), updated_at=?
        WHERE rowid IN (SELECT rowid FROM workflow_node_attempts
          WHERE submission_id=? AND state IN ('queued','retry_wait')
            AND node_id IN (SELECT value FROM json_each(?)) LIMIT ?)`)
        .run(`run_${run.status}`, now, now, submissionId, readers, limit);
      if (cancelled.changes === limit) return false;
    }
    // submission_id is the claim primary key. Running and waiting readers
    // keep the snapshot until they settle.
    this.db.prepare(`UPDATE workflow_repository_snapshot_claims AS c SET state='released', released_at=?
      WHERE c.submission_id=? AND c.state!='released'
        AND NOT EXISTS (SELECT 1 FROM workflow_node_attempts a WHERE a.submission_id=c.submission_id
          AND ${unsettledRetentionAttempt}
          AND (? IS NULL OR a.node_id IN (SELECT value FROM json_each(?))))`)
      .run(now, submissionId, readers, readers);
    return true;
  }

  /** Delete from the leaves up. An unfinished run remains selectable on
   * restart. Retries start at the oldest remaining packet, never an offset
   * into a shrinking table. Only the last commit removes the run itself. */
  private deleteHistoryPage(run: WorkflowRun, now: number) {
    const submissions = this.db.prepare(`SELECT id FROM workflow_submissions WHERE run_id=?
      ORDER BY round, segment LIMIT ?`).all(run.id, RETENTION_SUBMISSIONS_PER_STEP);
    if (submissions.length) {
      const ids = JSON.stringify(submissions.map(row => row.id));
      // A reader can outlive its workload. Check every packet in the page
      // before removing attempts, receipts or a cascading snapshot claim.
      const held = this.db.prepare(`SELECT 1 FROM json_each(?) packet
        WHERE EXISTS (SELECT 1 FROM workflow_repository_snapshot_claims c
          WHERE c.submission_id=packet.value AND c.state!='released')
        OR EXISTS (SELECT 1 FROM workflow_node_attempts a
          WHERE a.submission_id=packet.value AND ${unsettledRetentionAttempt})
        LIMIT 1`).get(ids);
      if (held) return "skip";
      // Older external submissions rely on attempts as activation proof.
      // Preserve it before deleting even the first page of those attempts.
      const accepted = run.triggerSource === "ensemble"
        ? this.acceptedExternalSubmission(run.bindingId, run.triggerKey) : null;
      this.db.prepare(`INSERT INTO workflow_expired_submission_receipts
        (trigger_key, binding_id, expected_head_sha, accepted_run_id, accepted_submission_id)
        SELECT s.trigger_key, b.id, CASE WHEN s.trigger_key = claim.source_key THEN ? END,
          CASE WHEN s.id = ? THEN s.run_id END, CASE WHEN s.id = ? THEN s.id END
        FROM workflow_submissions s JOIN workflow_bindings b ON b.id = ?
        LEFT JOIN workflow_binding_claims claim ON claim.binding_id = b.id
        WHERE s.id IN (SELECT value FROM json_each(?))
          AND ((s.trigger_source = 'manual' AND instr(s.trigger_key, ?) = 1) OR s.trigger_key = claim.source_key)
        ON CONFLICT(trigger_key) DO NOTHING`)
        .run(run.triggerSource === "ensemble" ? this.externalExpectationFor(run.id)?.expectedHeadSha ?? null : null,
          accepted?.submissionId ?? null, accepted?.submissionId ?? null,
          run.bindingId, ids, manualWorkflowTriggerKey(run.bindingId, ""));
      // Record the pinned gate's PR review boundary in the first destructive
      // transaction before deleting attempts so a partial deletion never
      // lets an older Local Inspector pass satisfy a newer owner's PR.
      const gateKey = pinnedReviewPr(run);
      if (gateKey) this.recordExpiredReviewOwner(run, new Set([gateKey]));
      if (this.deleteAttemptPage(run, ids) === "more") return "more";
      for (const table of ["workflow_submission_readiness_overrides", "workflow_edge_receipts",
        "workflow_submission_text_artifacts"]) {
        const removed = this.db.prepare(`DELETE FROM ${table} WHERE rowid IN (
          SELECT rowid FROM ${table} WHERE submission_id IN (SELECT value FROM json_each(?)) LIMIT ?)`)
          .run(ids, RETENTION_ROWS_PER_STEP);
        if (removed.changes === RETENTION_ROWS_PER_STEP) return "more";
      }
      const paths = this.db.prepare(`DELETE FROM workflow_submission_images WHERE rowid IN (
        SELECT rowid FROM workflow_submission_images WHERE submission_id IN (SELECT value FROM json_each(?)) LIMIT ?
      ) RETURNING storage_relative_path`).all(ids, RETENTION_ROWS_PER_STEP);
      this.queueUnreferencedBodies(paths, now);
      if (paths.length === RETENTION_ROWS_PER_STEP) return "more";
      if (!this.deleteReservations(ids)) return "more";
      this.db.prepare("DELETE FROM workflow_submissions WHERE id IN (SELECT value FROM json_each(?))").run(ids);
      if (submissions.length === RETENTION_SUBMISSIONS_PER_STEP) return "more";
    }

    // Drain the children first. A parent DELETE would cascade to every
    // receipt for the delivery, including already discarded turns.
    const deliveries = this.db.prepare("SELECT id FROM workflow_deliveries WHERE run_id=? LIMIT ?")
      .all(run.id, RETENTION_ROWS_PER_STEP);
    if (deliveries.length) {
      const ids = JSON.stringify(deliveries.map(row => row.id));
      const turns = this.db.prepare(`DELETE FROM workflow_delivery_turns WHERE rowid IN (
        SELECT rowid FROM workflow_delivery_turns WHERE delivery_id IN (SELECT value FROM json_each(?)) LIMIT ?
      ) RETURNING note_key`).all(ids, RETENTION_ROWS_PER_STEP);
      for (const key of new Set(turns.map(row => String(row.note_key)))) noteDiscardedWorkflowReceipt(key);
      if (turns.length === RETENTION_ROWS_PER_STEP) return "more";
      this.db.prepare("DELETE FROM workflow_deliveries WHERE id IN (SELECT value FROM json_each(?))").run(ids);
      if (deliveries.length === RETENTION_ROWS_PER_STEP) return "more";
    }

    for (const table of ["workflow_llm_calls", "workflow_command_artifacts",
      "workflow_command_artifact_reservations", "workflow_events", "workflow_recovery_notes",
      "workflow_run_retained_review_answers", "workflow_run_intent_adoptions"]) {
      const removed = this.db.prepare(`DELETE FROM ${table} WHERE rowid IN (
        SELECT rowid FROM ${table} WHERE run_id=? LIMIT ?)`).run(run.id, RETENTION_ROWS_PER_STEP);
      if (removed.changes === RETENTION_ROWS_PER_STEP) return "more";
    }
    const gateKey = pinnedReviewPr(run);
    if (gateKey) this.recordExpiredReviewOwner(run, new Set([gateKey]));
    this.db.prepare("DELETE FROM workflow_runs WHERE id = ?").run(run.id);
    return "done";
  }

  /** Drain cascading descendants of settled attempts leaf-first in indexed
   * pages of at most 512 rows per table before deleting the attempts. */
  private deleteAttemptPage(run: WorkflowRun, submissionIds: string): "more" | "done" {
    const rows = this.db.prepare(
      `SELECT id FROM workflow_node_attempts WHERE submission_id IN (SELECT value FROM json_each(?)) LIMIT ?`,
    ).all(submissionIds, RETENTION_ROWS_PER_STEP);
    if (!rows.length) return "done";
    const attemptIds = JSON.stringify(rows.map(row => row.id));
    for (const table of ["workflow_inspector_retries", "workflow_inspector_units"] as const) {
      const removed = this.db.prepare(`DELETE FROM ${table} WHERE rowid IN (
        SELECT rowid FROM ${table} WHERE attempt_id IN (SELECT value FROM json_each(?)) LIMIT ?
      )`).run(attemptIds, RETENTION_ROWS_PER_STEP);
      if (removed.changes === RETENTION_ROWS_PER_STEP) return "more";
    }
    this.db.prepare(
      `DELETE FROM workflow_inspector_recovery WHERE attempt_id IN (SELECT value FROM json_each(?))`,
    ).run(attemptIds);
    this.db.prepare(
      `DELETE FROM workflow_inspector_operations WHERE attempt_id IN (SELECT value FROM json_each(?))`,
    ).run(attemptIds);
    const workloads = this.db.prepare(
      `SELECT id FROM workflow_repository_workloads WHERE attempt_id IN (SELECT value FROM json_each(?)) LIMIT ?`,
    ).all(attemptIds, RETENTION_ROWS_PER_STEP);
    if (workloads.length) {
      const workloadIds = JSON.stringify(workloads.map(row => row.id));
      const queries = this.db.prepare(
        `SELECT operation_id FROM workflow_repository_queries WHERE workload_id IN (SELECT value FROM json_each(?)) LIMIT ?`,
      ).all(workloadIds, RETENTION_ROWS_PER_STEP);
      if (queries.length) {
        const operationIds = JSON.stringify(queries.map(row => row.operation_id));
        const handles = this.db.prepare(`DELETE FROM workflow_repository_handles WHERE rowid IN (
          SELECT rowid FROM workflow_repository_handles WHERE operation_id IN (SELECT value FROM json_each(?)) LIMIT ?
        )`).run(operationIds, RETENTION_ROWS_PER_STEP);
        if (handles.changes === RETENTION_ROWS_PER_STEP) return "more";
        this.db.prepare(
          `DELETE FROM workflow_repository_queries WHERE operation_id IN (SELECT value FROM json_each(?))`,
        ).run(operationIds);
        if (queries.length === RETENTION_ROWS_PER_STEP) return "more";
      }
      const events = this.db.prepare(`DELETE FROM workflow_repository_events WHERE rowid IN (
        SELECT rowid FROM workflow_repository_events WHERE workload_id IN (SELECT value FROM json_each(?)) LIMIT ?
      )`).run(workloadIds, RETENTION_ROWS_PER_STEP);
      if (events.changes === RETENTION_ROWS_PER_STEP) return "more";
      this.db.prepare(
        `DELETE FROM workflow_repository_local_owners WHERE workload_id IN (SELECT value FROM json_each(?))`,
      ).run(workloadIds);
      this.db.prepare(
        `DELETE FROM workflow_repository_workloads WHERE id IN (SELECT value FROM json_each(?))`,
      ).run(workloadIds);
      if (workloads.length === RETENTION_ROWS_PER_STEP) return "more";
    }
    const attempts = this.db.prepare(
      `DELETE FROM workflow_node_attempts WHERE id IN (SELECT value FROM json_each(?))
       RETURNING ${actionPullRequestKey} AS prKey`,
    ).all(attemptIds);
    this.recordExpiredReviewOwner(run, new Set(attempts.flatMap(row => typeof row.prKey === "string" ? [row.prKey] : [])));
    return rows.length === RETENTION_ROWS_PER_STEP ? "more" : "done";
  }

  /** Only the last retained reference queues a shared body. The cleanup
   * ledger and the page dropping that reference commit together. */
  private queueUnreferencedBodies(rows: Array<{ storage_relative_path?: unknown }>, now: number) {
    if (!rows.length) return;
    const insert = this.db.prepare(`INSERT OR IGNORE INTO workflow_image_cleanup
      (id, storage_relative_path, trash_relative_path, state, created_at, updated_at)
      SELECT ?, ?, ?, 'pending', ?, ? WHERE NOT EXISTS (${retainedImageSql})`);
    for (const path of new Set(rows.map(row => String(row.storage_relative_path)))) {
      const id = randomUUID();
      insert.run(id, path, `.trash/${id}`, now, now, path);
    }
  }

  /** Check only reservations dropped by this transaction. Shared staging
   * survives until the last referencing submission is removed. */
  private deleteReservations(ids: string): boolean {
    for (const [links, staging] of [
      ["workflow_evidence_reservations", "workflow_evidence_staging"],
      ["workflow_submission_evidence_coverage", "workflow_evidence_coverage_staging"],
    ] as const) {
      const released = this.db.prepare(`DELETE FROM ${links} WHERE rowid IN (
        SELECT rowid FROM ${links} WHERE submission_id IN (SELECT value FROM json_each(?)) LIMIT ?
      ) RETURNING staging_id`).all(ids, RETENTION_ROWS_PER_STEP);
      this.releaseUnusedStaging(links, staging, released);
      if (released.length === RETENTION_ROWS_PER_STEP) return false;
    }
    return true;
  }

  private releaseUnusedStaging(links: string, staging: string, released: Array<Record<string, unknown>>): void {
    if (!released.length) return;
    this.db.prepare(`DELETE FROM ${staging} WHERE state='reserved' AND id IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM ${links} WHERE staging_id=${staging}.id)`)
      .run(JSON.stringify(released.map(row => row.staging_id)));
  }

  /**
   * Queue this run's bodies for deletion, minus the ones another run still reads.
   *
   * Digest reuse means one file can back frozen rows in several submissions and several
   * runs. Binding reset removes every row for the run together. Paged
   * retention instead checks surviving references after each mutation.
   *
   * The alternative, a stored reference count, would be a second source of truth about
   * something the rows already state exactly. Counting them at the one moment a deletion is
   * decided cannot drift from them.
   */
  private enqueueRunImageCleanupInTransaction(runId: string, now: number): void {
    const rows = this.db.prepare(
      `SELECT DISTINCT i.storage_relative_path
         FROM workflow_submission_images i
         JOIN workflow_submissions s ON s.id = i.submission_id
        WHERE s.run_id = ?
          AND NOT EXISTS (
            SELECT 1
              FROM workflow_submission_images o
              JOIN workflow_submissions os ON os.id = o.submission_id
             WHERE o.storage_relative_path = i.storage_relative_path
               AND os.run_id <> s.run_id
               AND o.availability = 'retained'
          )`,
    ).all(runId) as Array<{ storage_relative_path: string }>;
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO workflow_image_cleanup (
         id, storage_relative_path, trash_relative_path, state, created_at, updated_at
       ) VALUES (?, ?, ?, 'pending', ?, ?)`,
    );
    for (const row of rows) {
      const id = randomUUID();
      insert.run(id, row.storage_relative_path, `.trash/${id}`, now, now);
    }
  }

  private deleteRunImageRowsInTransaction(runId: string): void {
    this.db.prepare(
      `DELETE FROM workflow_submission_evidence_coverage
        WHERE submission_id IN (SELECT id FROM workflow_submissions WHERE run_id = ?)`,
    ).run(runId);
    this.db.prepare(
      `DELETE FROM workflow_submission_images
        WHERE submission_id IN (SELECT id FROM workflow_submissions WHERE run_id = ?)`,
    ).run(runId);
    this.db.prepare(
      `DELETE FROM workflow_evidence_reservations
        WHERE submission_id IN (SELECT id FROM workflow_submissions WHERE run_id = ?)`,
    ).run(runId);
  }

  /**
   * Drop reserved staging rows that no surviving submission references any more.
   *
   * Table-wide rather than per run, so callers that delete many runs run it once after the
   * last one instead of once per run. Run per run, a retention pass of 100 runs repeated two
   * full sweeps of both staging tables 100 times inside synchronous transactions on the
   * daemon's event loop.
   */
  private deleteOrphanedReservedStagingInTransaction(): void {
    this.db.prepare(
      `DELETE FROM workflow_evidence_staging
        WHERE state = 'reserved'
          AND NOT EXISTS (
            SELECT 1 FROM workflow_evidence_reservations r
             WHERE r.staging_id = workflow_evidence_staging.id
          )`,
    ).run();
    this.db.prepare(
      `DELETE FROM workflow_evidence_coverage_staging
        WHERE state = 'reserved'
          AND NOT EXISTS (
            SELECT 1 FROM workflow_submission_evidence_coverage c
             WHERE c.staging_id = workflow_evidence_coverage_staging.id
          )`,
    ).run();
  }

  async processWorkflowImageCleanup(
    remove: (storageRelativePath: string, trashRelativePath: string) => void | Promise<void>,
  ): Promise<void> {
    const rows = this.db.prepare(
      `SELECT id, storage_relative_path, trash_relative_path
         FROM workflow_image_cleanup
        ORDER BY created_at ASC, id ASC LIMIT ?`,
    ).all(WORKFLOW_RETENTION_BATCH_SIZE) as Array<{
      id: string;
      storage_relative_path: string;
      trash_relative_path: string | null;
    }>;
    const referenced = this.db.prepare(retainedImageSql);
    const queued = this.db.prepare("SELECT 1 FROM workflow_image_cleanup WHERE id = ? AND storage_relative_path = ?");
    for (const row of rows) {
      try {
        // Another capture or reset can retire a queued path while trash removal awaits I/O.
        if (!queued.get(row.id, row.storage_relative_path)) continue;
        // Defence in depth behind the two transactional guards. Reaching a queued path that a
        // live row has since claimed means the ledger is stale, not that the body is
        // disposable: drop the entry and leave the bytes where the row says they are.
        if (referenced.get(row.storage_relative_path)) {
          this.db.prepare(`DELETE FROM workflow_image_cleanup WHERE id = ?`).run(row.id);
          continue;
        }
        await remove(row.storage_relative_path, row.trash_relative_path ?? `.trash/${row.id}`);
        this.db.prepare(`DELETE FROM workflow_image_cleanup WHERE id = ?`).run(row.id);
      } catch (error) {
        diagnose(error);
      }
    }
  }

  untrackedImageCount(paths: string[]): number {
    return Number(this.db.prepare(`SELECT count(*) AS n FROM json_each(?) AS path
      WHERE NOT EXISTS (SELECT 1 FROM workflow_submission_images WHERE storage_relative_path = path.value)
        AND NOT EXISTS (SELECT 1 FROM workflow_image_cleanup WHERE storage_relative_path = path.value)`)
      .get(JSON.stringify(paths))!.n);
  }

  workflowStatusCounts(): {
    activeRuns: number;
    queuedPersonaCalls: number;
    runningPersonaCalls: number;
    waitingDeliveries: number;
    uncertainDeliveries: number;
    inspectorGates: number;
    retainedRunCount: number;
    completedRunCount: number;
    deliveredDeliveries: number;
    retainedEvidenceImages: number;
    retainedEvidenceImageBytes: number;
    prunedEvidenceImages: number;
    pendingEvidenceImageCleanup: number;
    orphanedEvidenceImages: number;
  } {
    const scalar = (sql: string): number => Number(
      (this.db.prepare(sql).get() as { count: number }).count,
    );
    const inspectorGates = (this.db.prepare(
      `SELECT * FROM workflow_runs
        WHERE gate_state_json IS NOT NULL
          AND status IN (
            'waiting_for_pr', 'waiting_for_inspector',
            'waiting_for_new_head', 'blocked'
          )`,
    ).all() as unknown[]).reduce<number>((count, row) => {
      try {
        return inspectorGateState(parseWorkflowRunRow(this.withIntentAdoption(row))) ? count + 1 : count;
      } catch (error) {
        diagnose(error);
        return count;
      }
    }, 0);
    return {
      activeRuns: scalar(
        `SELECT COUNT(*) AS count FROM workflow_runs
          WHERE status NOT IN ('completed', 'cancelled', 'failed')`,
      ),
      queuedPersonaCalls: scalar(
        `SELECT COUNT(*) AS count FROM workflow_node_attempts
          WHERE state = 'queued' AND persona_snapshot_json IS NOT NULL`,
      ),
      runningPersonaCalls: scalar(
        `SELECT COUNT(*) AS count FROM workflow_llm_calls
          WHERE state = 'running' AND purpose = 'persona_review'`,
      ),
      waitingDeliveries: scalar(
        `SELECT COUNT(*) AS count FROM workflow_deliveries
          WHERE state IN ('prepared', 'sending')`,
      ),
      uncertainDeliveries: scalar(
        `SELECT COUNT(*) AS count FROM workflow_deliveries WHERE state = 'uncertain'`,
      ),
      inspectorGates,
      retainedRunCount: scalar(`SELECT COUNT(*) AS count FROM workflow_runs`),
      // Both panels count deletion candidates before applying the age or rank cutoff.
      completedRunCount: scalar(`SELECT COUNT(*) AS count ${retentionEligibleRuns}`),
      // Among retained run families, compaction does not reduce this count: it blanks a
      // delivered row's payload and coarsens its error but never its state. Full run-family
      // deletion does reduce it because that stage removes the delivery rows too. The count
      // therefore reports retained confirmation without reading one byte of what was typed.
      deliveredDeliveries: scalar(
        `SELECT COUNT(*) AS count FROM workflow_deliveries WHERE state = 'delivered'`,
      ),
      retainedEvidenceImages: scalar(
        `SELECT COUNT(*) AS count FROM workflow_submission_images WHERE availability = 'retained'`,
      ),
      retainedEvidenceImageBytes: scalar(
        `SELECT COALESCE(SUM(bytes), 0) AS count
           FROM workflow_submission_images WHERE availability = 'retained'`,
      ),
      prunedEvidenceImages: scalar(
        `SELECT COUNT(*) AS count FROM workflow_submission_images WHERE availability = 'pruned'`,
      ),
      pendingEvidenceImageCleanup: scalar(
        `SELECT COUNT(*) AS count FROM workflow_image_cleanup`,
      ),
      // Filesystem reconciliation reports bounded orphans without deleting them. The store
      // owns no filesystem handle, so zero here is replaced by the manager's cached count.
      orphanedEvidenceImages: 0,
    };
  }

  runExportDetail(id: string): WorkflowRunDetail | null {
    const detail = this.runDetail(id);
    if (!detail) return null;
    const llmCalls = (this.db.prepare(
      `SELECT * FROM workflow_llm_calls
        WHERE run_id = ? ORDER BY started_at ASC, id ASC`,
    ).all(id) as unknown[]).map(parseWorkflowLlmCallRow);
    const events = this.listEvents(id);
    return {
      ...detail,
      ...(detail.repositoryReview ? { repositoryQueries: this.db.prepare(`SELECT q.audit_json FROM workflow_repository_queries q
        JOIN workflow_llm_calls l ON l.id=q.workload_id WHERE l.run_id=? ORDER BY q.id`).all(id)
        .map(row => RepositoryQueryAuditMetadataSchema.parse(JSON.parse(String(row.audit_json)))) } : {}),
      events,
      eventCount: events.length,
      nextEventAfter: null,
      llmCalls,
      llmCallCount: llmCalls.length,
      nextLlmCallAfter: null,
    };
  }

  /**
   * The last grant this run was given, read from the WHOLE ledger rather than a page of it.
   *
   * `runDetail` ships the oldest two hundred events and a cursor, and a grant is a late event
   * by construction - it cannot happen until a run has exhausted its repair budget. So a run
   * that spent five rounds keeps its grant well outside the page the browser is handed, and a
   * notice derived there would be absent on exactly the runs that were granted anything. This
   * reads the ledger directly, on the server, where there is no page.
   *
   * The staleness rule stays in the browser: this says what was granted and when, and
   * `runGrantNotice` decides whether that is still the last thing that happened. Deciding it
   * here would put a presentation rule in the store and make the field lie to any other
   * reader.
   */
  runRepairGrant(runId: string): WorkflowRunDetail["repairGrant"] {
    const granted = this.listEvents(runId)
      .filter((event) => event.kind === "repair_rounds_granted")
      .at(-1);
    const payload = granted?.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    const { round, from, to } = payload;
    if (typeof round !== "number" || typeof from !== "number" || typeof to !== "number") {
      return null;
    }
    return { round, from, to };
  }

  /** See `WorkflowRunDetail.refusedCompletion` for why this is a field and not a browser scan. */
  private runRefusedCompletion(runId: string): WorkflowRunDetail["refusedCompletion"] {
    // One indexed row off `idx_workflow_events_run`, not a `listEvents` scan: `runDetail`'s
    // statement count must stay flat as a run's ledger grows.
    const row = this.db.prepare(
      `SELECT ts, payload_json FROM workflow_events
        WHERE run_id = ? AND event_kind = 'workflow_completion_claimed'
        ORDER BY id DESC LIMIT 1`,
    ).get(runId) as { ts: number; payload_json: string } | undefined;
    if (!row) return null;
    let payload: unknown;
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      return null;
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    const claim = payload as { [key: string]: unknown };
    if (claim.state !== "blocked") return null;
    /*
     * Scoped to the block this claim bounced off, not merely to the run being blocked now.
     *
     * A refused claim records no submission of its own - the branch that logs
     * `workflow_completion_blocked` creates none - so the run's own history is what dates it.
     * A submission opened at or after the claim means the run was resumed and has since
     * blocked again, possibly for an unrelated reason, and the older refusal is answered
     * history. Without this a capture failure in round three would be captioned with a
     * completion claim from round one.
     */
    const latest = this.latestSubmission(runId);
    if (latest && latest.createdAt >= Number(row.ts)) return null;
    return {
      at: Number(row.ts),
      completionKind: typeof claim.completionKind === "string" ? claim.completionKind : null,
      summary: typeof claim.summary === "string" ? claim.summary : null,
    };
  }

  /**
   * The observer's last word on this run, for the page that has to explain a parked round.
   *
   * Scoped to a run that is actually parked. A withheld reason on a run that has since
   * resumed, finished or been cancelled is history, and the ledger already holds it; repeating
   * it in the header would explain a state the run left.
   *
   * `resumesItself` rides along because the two facts are only useful together. "Waiting on
   * the session" means something quite different on a run whose loop closes by itself than on
   * one under `manual` resumption or `preview` delivery, where nothing is coming and the next
   * round is the operator's to start - and neither of those settings is visible anywhere else
   * on the page.
   */
  private runResumptionState(
    run: WorkflowRun,
    binding: WorkflowBinding,
    version: WorkflowVersion | null,
  ): WorkflowRunDetail["resumption"] {
    if (run.status !== "waiting_for_session" || run.currentPhase === "reattached_resubmit_required") return null;
    const withheld = this.listEvents(run.id)
      .filter((event) => event.kind === "resumption_withheld")
      .at(-1);
    const payload = withheld?.payload;
    if (!withheld || !payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    const reason = payload.reason;
    if (typeof reason !== "string") return null;
    // Scoped to the round it was recorded against, not merely to the run being parked. A run
    // that was withheld at round 1, resumed, and parked again at round 2 is waiting on
    // something new; carrying the old sentence forward would explain the current silence with
    // a reason that has already been answered - and the more rounds a run survives, the more
    // confidently it would be wrong.
    if ((payload.submissionId ?? null) !== (this.latestSubmission(run.id)?.id ?? null)) return null;
    const round = payload.round;
    return {
      reason,
      round: typeof round === "number" ? round : null,
      resumesItself: workflowRunResumesItself({
        resumptionPolicy: version?.resumptionPolicy,
        deliveryMode: binding.deliveryMode,
      }),
    };
  }

  /**
   * The delivery another of this conversation's reviews is still owed a turn for, or null
   * when the pane is free.
   *
   * A multi-repo task's session runs one review per repository it changed, and they share one
   * pane, one transcript and one turn. At most one may have a packet outstanding: two
   * instructions typed into one conversation interleave into a turn neither expects, and the
   * transcript anchor that proves a packet was picked up cannot say which of them the session
   * answered. Within a run, two ready actions are still REFUSED rather than serialized - that
   * contract is per run and is unchanged; this one is between runs, where serializing is the
   * only available answer because the runs are genuinely independent reviews.
   *
   * A conversation with one active binding - every single-repo session - returns null from
   * the first line and pays one indexed read, so nothing about its delivery path moves.
   *
   * What counts as outstanding is "the session still owes this packet a turn":
   *
   *  - `sending`: being typed right now, and the only truly concurrent case.
   *  - a delivered SESSION ACTION whose attempt is still waiting: the instruction has been
   *    read and the action has not completed.
   *  - a delivered REPAIR PACKET on a run still parked on the submission it was sent for:
   *    the agent is repairing that repository, and handing it a second repository's findings
   *    mid-repair is the interleaving this exists to prevent.
   *
   * Deliberately NOT outstanding: `refused`, `uncertain` and `cancelled`. Each of those
   * belongs to a run that is blocked waiting on a person, and a queue that held every sibling
   * behind a blocked run would turn one operator's unanswered question into a stalled fleet.
   */
  conversationDeliveryHold(delivery: WorkflowDelivery): WorkflowDelivery | null {
    const bindings = this.activeBindingsForNote(delivery.noteKey);
    if (bindings.length < 2) return null;
    for (const binding of bindings) {
      const run = this.activeRunForBinding(binding.id);
      if (!run || run.id === delivery.runId || ["completed", "cancelled", "failed"].includes(run.status)) continue;
      const latest = this.latestSubmission(run.id);
      for (const other of this.listDeliveries(run.id)) {
        if (other.state === "sending") return other;
        if (other.state !== "delivered" || other.kind === "pull_request_draft_capture_repair"
          || other.kind === "pull_request_draft_preflight") continue;
        if (other.kind === "session_action") {
          const attempt = other.nodeAttemptId ? this.getAttempt(other.nodeAttemptId) : null;
          if (attempt?.state === "waiting") return other;
          continue;
        }
        const preparation = workflowPreparationRecovery({ status: run.status, phase: run.currentPhase, gateState: run.gateState });
        if ((run.status === "waiting_for_session" || run.status === "waiting_for_evidence_readiness"
            || ((other.kind === "evidence_capture_repair")
              && preparation?.state === "pending"))
            && other.submissionId === latest?.id) return other;
      }
    }
    return null;
  }

  /** Current queue ownership, derived from the same predicate that guards delivery. */
  private runDeliveryHold(run: WorkflowRun, binding: WorkflowBinding): WorkflowRunDetail["deliveryHold"] {
    if (binding.state !== "active" || binding.deliveryMode !== "live"
        || ["completed", "cancelled", "failed"].includes(run.status)) return null;
    const latest = this.latestSubmission(run.id);
    for (const delivery of this.listDeliveries(run.id)) {
      if (delivery.state !== "prepared" || delivery.submissionId !== latest?.id) continue;
      const hold = this.conversationDeliveryHold(delivery);
      const holdingRun = hold ? this.getRun(hold.runId) : null;
      const holdingBinding = holdingRun ? this.getBinding(holdingRun.bindingId) : null;
      if (hold && holdingRun && holdingBinding) return {
        runId: holdingRun.id,
        deliveryId: hold.id,
        repoRoot: holdingBinding.repoRoot || holdingBinding.sessionRepoRoot || holdingBinding.sessionCwd,
        kind: hold.kind,
        state: hold.state,
      };
    }
    return null;
  }

  repositoryCitations(attempts: WorkflowNodeAttempt[]) {
    const requested = new Set<string>();
    for (const attempt of attempts) {
      const parsed = PersonaVerdictSchema.safeParse(attempt.verdict);
      if (!parsed.success) continue;
      const verdict = parsed.data;
      const refs = verdict.verdict === "pass" ? verdict.approvalDetails.evidence : verdict.requestedChanges.flatMap(change => change.evidence);
      for (const ref of refs) if (ref.kind === "repository")
        requested.add(JSON.stringify([attempt.id, ref.operationId, ref.evidenceHandleId]));
    }
    const citations: NonNullable<WorkflowRunDetail["repositoryReview"]>["citations"] = {};
    if (!requested.size) return citations;
    const rows = this.db.prepare(`SELECT q.id, json_extract(q.audit_json,'$.handles[' || h.audit_index || ']') AS value
      FROM json_each(?) refs
      JOIN workflow_repository_handles h ON h.id=json_extract(refs.value,'$[2]') AND h.operation_id=json_extract(refs.value,'$[1]')
      JOIN workflow_repository_queries q ON q.operation_id=h.operation_id
      JOIN workflow_repository_workloads w ON w.id=q.workload_id AND w.attempt_id=json_extract(refs.value,'$[0]')`)
      .all("[" + [...requested].join(",") + "]");
    for (const row of rows) {
      const handle = RepositoryEvidenceHandleSchema.parse(JSON.parse(String(row.value)));
      citations[handle.evidenceHandleId] = { ...handle, queryId: Number(row.id) };
    }
    return citations;
  }

  runDetail(id: string): WorkflowRunDetail | null {
    const summary = this.runSummary(id);
    if (!summary) return null;
    const row = this.db.prepare(`SELECT r.*,
      (SELECT json_group_array(json(x.receipt_json) ORDER BY x.rowid)
        FROM workflow_stage_exceptions x WHERE x.run_id = r.id) AS stage_exception_receipts,
      (SELECT s.repository_probe_json FROM workflow_submissions s WHERE s.run_id = r.id
        ORDER BY s.round DESC, s.segment DESC LIMIT 1) AS latest_repository_probe
      FROM workflow_runs r WHERE r.id = ?`).get(id);
    const run = this.parseCurrentRun(row);
    if (!row || !run) return null;
    const binding = this.getBinding(run.bindingId);
    const version = this.getWorkflowVersionById(run.workflowVersionId);
    if (!binding) return null;
    const submissions = this.listSubmissions(id);
    const attempts = this.listAttemptsForRun(id);
    const offenders = repeatOffenders(submissions, attempts);
    const stageExceptions = stageExceptionSchema.array().parse(JSON.parse(String(row.stage_exception_receipts)));
    const coverage = workflowCoverage({ version, submissions, attempts, stageExceptions });
    const events = this.listEventPage(id);
    const llmCalls = this.listLlmCallPage(id);
    const eventCountRow = this.db.prepare(
      `SELECT COUNT(*) AS count FROM workflow_events WHERE run_id = ?`,
    ).get(id) as { count: number };
    const llmCallCountRow = this.db.prepare(
      `SELECT COUNT(*) AS count FROM workflow_llm_calls WHERE run_id = ?`,
    ).get(id) as { count: number };
    const eventCount = Number(eventCountRow.count);
    const llmCallCount = Number(llmCallCountRow.count);
    let repositoryReview: WorkflowRunDetail["repositoryReview"];
    if (version && workflowRequiresRepositoryCapture(version.graph, submissions.some(s => workflowCapturedLocalInspector(s.evidence)))) {
      const readSnapshot = this.db.prepare(`SELECT c.digest, a.state,
        json_extract(a.metadata_json,'$.retainedCommitCount') AS retained,
        json_array_length(a.metadata_json,'$.frontier') AS frontier
        FROM workflow_repository_snapshot_claims c JOIN workflow_repository_artifacts a ON a.digest=c.digest
        WHERE c.submission_id=:submission
        UNION ALL SELECT json_extract(repository_snapshot_summary_json,'$.digest'), 'released',
          json_extract(repository_snapshot_summary_json,'$.retained'), json_extract(repository_snapshot_summary_json,'$.frontier')
          FROM workflow_submissions WHERE id=:submission AND repository_snapshot_summary_json IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM workflow_repository_snapshot_claims WHERE submission_id=:submission)
        `);
      let owner = submissions.at(-1);
      let snapshot = owner && readSnapshot.get({ submission: owner.id });
      // A continuation that performs no repository reads inherits the review history
      // of its parent. A new round or a child needing its own capture starts fresh.
      const byId = new Map(submissions.map(submission => [submission.id, submission]));
      while (!snapshot && owner?.refinementReason === "session_action" && owner.parentSubmissionId
        && !workflowRequiresRepositoryCapture(version.graph, workflowCapturedLocalInspector(owner.evidence), owner)) {
        const parent = byId.get(owner.parentSubmissionId);
        if (!parent || parent.round !== owner.round || parent.segment >= owner.segment) break;
        owner = parent;
        snapshot = readSnapshot.get({ submission: owner.id });
      }
      const count = this.db.prepare(`SELECT COUNT(*) AS n, sum(json_extract(q.audit_json,'$.bytes')) AS bytes,
        sum(json_extract(q.audit_json,'$.truncated')) AS truncated,
        sum(json_extract(q.audit_json,'$.status')='denied') AS denied,
        sum(json_extract(q.audit_json,'$.status')='failed') AS failed,
        sum(json_extract(q.audit_json,'$.status')='cancelled') AS cancelled FROM workflow_repository_queries q
        JOIN workflow_llm_calls l ON l.id=q.workload_id WHERE l.run_id=?`).get(id);
      const citations = this.repositoryCitations(attempts);
      repositoryReview = {
        queries: Number(count?.n ?? 0), bytes: Number(count?.bytes ?? 0), denied: Number(count?.denied ?? 0),
        truncated: Number(count?.truncated ?? 0), failed: Number(count?.failed ?? 0), cancelled: Number(count?.cancelled ?? 0),
        snapshot: snapshot ? { digest: String(snapshot.digest), state: String(snapshot.state),
          retainedCommits: Number(snapshot.retained), bounded: Number(snapshot.frontier) > 0 } : null,
        citations,
      };
    }
    return {
      inspectorProgress: submissions.some(({ evidence }) => evidence && typeof evidence === "object"
        && !Array.isArray(evidence) && (evidence.localInspectorPolicy === "automatic-v1" || evidence.localInspectorPolicy === "reviewer-v1"))
        ? inspectorProgress(this.db, id) : undefined,
      ...(repositoryReview ? { repositoryReview } : {}),
      summary,
      binding,
      version,
      run: { ...run, recovery: summary.recovery },
      contextState: runContextState(submissions),
      submissions,
      evidenceImages: this.runSubmissionImageGroups(id, submissions),
      evidenceCoverage: this.runSubmissionCoverageGroups(id, submissions),
      readinessOverrides: this.listReadinessOverrides(id),
      attempts,
      stageExceptions,
      ...(stageExceptions.length || coverage?.omitted.length ? { coverage } : {}),
      stageExceptionFreshnessKnown: !!readRepositoryProbeEvidence(row.latest_repository_probe),
      receipts: this.listReceiptsForRun(id),
      deliveries: this.listDeliveries(id),
      events: events.items,
      eventCount,
      nextEventAfter: events.nextAfter,
      llmCalls: llmCalls.items,
      llmCallCount,
      nextLlmCallAfter: llmCalls.nextAfter,
      ...(offenders.length === 0 ? {} : { repeatOffenders: offenders }),
      repairGrant: this.runRepairGrant(id),
      refusedCompletion: this.runRefusedCompletion(id),
      resumption: this.runResumptionState(run, binding, version),
      deliveryHold: this.runDeliveryHold(run, binding),
      // Taken off the summary the join already resolved, not looked up a second way. The
      // detail's field predates the summary's and stays because the reader reads it here;
      // what must not exist twice is the RULE deciding whether a claim is this run's.
      externalSource: summary.externalSource ?? null,
      inspectorGate: null,
    };
  }

  runDetailResult(id: string):
    | { kind: "found"; detail: WorkflowRunDetail }
    | { kind: "missing" | "corrupt" } {
    try {
      const detail = this.runDetail(id);
      if (detail) return { kind: "found", detail };
      const exists = this.db.prepare(`SELECT 1 FROM workflow_runs WHERE id = ?`).get(id);
      return exists ? { kind: "corrupt" } : { kind: "missing" };
    } catch (error) {
      diagnose(error);
      return { kind: "corrupt" };
    }
  }

  cancelRun(
    id: string,
    reason: string,
    now = Date.now(),
    guard?: (run: WorkflowRun) => boolean,
  ): WorkflowRun | null {
    return this.mutate(() => {
      const run = this.getRun(id);
      if (!run) return null;
      if (["completed", "cancelled", "failed"].includes(run.status)) {
        return guard ? null : run;
      }
      if (guard && !guard(run)) return null;
      this.db.prepare(
        // `waiting` is in the set for the reason the other three are: a cancelled run must
        // leave nothing an observer would still pick up. An action attempt left waiting
        // would keep its delivery live and its pickup watch armed on a run nobody is
        // reviewing any more.
        `UPDATE workflow_node_attempts SET state = 'cancelled', error = ?,
                updated_at = ?, finished_at = COALESCE(finished_at, ?)
          WHERE submission_id IN (SELECT id FROM workflow_submissions WHERE run_id = ?)
            AND state IN ('queued', 'retry_wait', 'running', 'waiting')`,
      ).run(reason, now, now, id);
      this.db.prepare(
        `UPDATE workflow_submissions SET status = 'cancelled', updated_at = ?,
                completed_at = COALESCE(completed_at, ?)
          WHERE run_id = ? AND status NOT IN ('completed', 'cancelled', 'failed')`,
      ).run(now, now, id);
      this.cancelRunDeliveries(id, reason, "run_cancelled_during_send", now);
      this.db.prepare(
        `UPDATE workflow_llm_calls
            SET state = 'cancelled', finished_at = ?, duration_ms = ? - started_at,
                error_code = ?
          WHERE run_id = ? AND state = 'running'`,
      ).run(now, now, reason, id);
      // The reason IS the phase here, and it is whatever the caller named - `cancelled:<id>`
      // from the dashboard's cancel action. Free-form by contract, so it takes the
      // compatibility door rather than widening the typed one.
      this.setRunStateCarryingPhase(id, "cancelled", reason, { reason }, now);
      this.appendEvent(id, "run_cancelled", { reason }, now);
      return this.mustRun(id);
    }, (result) => result ? { kind: "run_cancelled", runId: id, now } : null);
  }

  /** An unaccepted Live reservation must remain resumable by the same source after reconnect. */
  private interruptDetachedCapture(binding: WorkflowBinding, run: WorkflowRun, now: number): boolean {
    if (binding.deliveryMode !== "live") return false;
    const claim = this.claimForBinding(binding.id);
    if (!claim || this.acceptedExternalSubmission(binding.id, claim.sourceKey)) return false;
    const initial = this.latestSubmissionMetadata(run.id);
    if (initial?.triggerKey !== claim.sourceKey) return false;
    this.setSubmissionState(initial.id, "failed", now);
    this.setRunState(run.id, "blocked", "capture_interrupted", {
      error: "Reconnect the winning session and retry the workflow handoff.",
    }, now);
    return true;
  }

  orphanBinding(
    id: string,
    reason: WorkflowRunPhase,
    now = Date.now(),
  ): WorkflowBinding | null {
    return transaction(this.db, () => {
      const binding = this.getBinding(id);
      if (!binding || binding.state === "archived") return binding;
      const active = this.activeRunForBinding(id);
      if (binding.state === "active") this.retainAttachedReviewAnswers(active, binding.sessionId);
      this.db.prepare(
        `UPDATE workflow_bindings SET state = 'orphaned', last_session_id = COALESCE(session_id,last_session_id), session_id = NULL, updated_at = ? WHERE id = ?`,
      ).run(now, id);
      if (active && !this.interruptDetachedCapture(binding, active, now)) {
        this.db.prepare(
          `UPDATE workflow_node_attempts SET state = 'cancelled', error = ?, updated_at = ?,
                  finished_at = COALESCE(finished_at, ?)
            WHERE submission_id IN (SELECT id FROM workflow_submissions WHERE run_id = ?)
              AND state IN ('queued', 'retry_wait')`,
        ).run(reason, now, now, active.id);
        this.db.prepare(
          `UPDATE workflow_submissions SET status = 'cancelled', updated_at = ?,
                  completed_at = COALESCE(completed_at, ?)
            WHERE run_id = ? AND status IN (
              'capturing', 'running', 'waiting_for_evidence_readiness'
            )`,
        ).run(now, now, active.id);
        this.db.prepare(
          `UPDATE workflow_llm_calls
              SET state = 'cancelled', finished_at = ?, duration_ms = ? - started_at,
                  error_code = ?
            WHERE run_id = ? AND state = 'running'`,
        ).run(now, now, reason, active.id);
        this.setRunState(active.id, "blocked", reason, { reason }, now);
      }
      if (active) this.appendEvent(active.id, "binding_orphaned", { reason }, now);
      return this.getBinding(id);
    });
  }

  pauseBinding(
    id: string,
    reason: WorkflowRunPhase,
    now = Date.now(),
  ): WorkflowBinding | null {
    return transaction(this.db, () => {
      const binding = this.getBinding(id);
      if (!binding || binding.state === "archived") return binding;
      const active = this.activeRunForBinding(id);
      if (binding.state === "active") this.retainAttachedReviewAnswers(active, binding.sessionId);
      this.db.prepare(
        `UPDATE workflow_bindings SET state = 'paused', updated_at = ? WHERE id = ?`,
      ).run(now, id);
      if (active && !this.interruptDetachedCapture(binding, active, now)) {
        this.db.prepare(
          `UPDATE workflow_node_attempts SET state = 'cancelled', error = ?, updated_at = ?,
                  finished_at = COALESCE(finished_at, ?)
            WHERE submission_id IN (SELECT id FROM workflow_submissions WHERE run_id = ?)
              AND state IN ('queued', 'retry_wait')`,
        ).run(reason, now, now, active.id);
        this.db.prepare(
          `UPDATE workflow_submissions SET status = 'cancelled', updated_at = ?,
                  completed_at = COALESCE(completed_at, ?)
            WHERE run_id = ? AND status IN (
              'capturing', 'running', 'waiting_for_evidence_readiness'
            )`,
        ).run(now, now, active.id);
        this.db.prepare(
          `UPDATE workflow_llm_calls
              SET state = 'cancelled', finished_at = ?, duration_ms = ? - started_at,
                  error_code = ?
            WHERE run_id = ? AND state = 'running'`,
        ).run(now, now, reason, active.id);
        this.setRunState(active.id, "blocked", reason, { reason }, now);
      }
      if (active) this.appendEvent(active.id, "binding_paused", { reason }, now);
      return this.getBinding(id);
    });
  }

  publishHandoff(requestId: string): PublishHandoff | null {
    const row = this.db.prepare(`SELECT request_id AS requestId, run_id AS runId, session_id AS sessionId,
      note_key AS noteKey, packet, outcome, reason, attempts FROM workflow_publish_handoffs
      WHERE request_id = ?`).get(requestId);
    return row ? row as unknown as PublishHandoff : null;
  }

  pendingPublishHandoffs(): PublishHandoff[] {
    return this.db.prepare(`SELECT request_id AS requestId, run_id AS runId, session_id AS sessionId,
      note_key AS noteKey, packet, outcome, reason, attempts FROM workflow_publish_handoffs
      WHERE outcome = 'pending'`).all() as unknown as PublishHandoff[];
  }

  archiveForPublication(bindingId: string, row: PublishHandoff, now: number): boolean {
    return transaction(this.db, () => {
      const binding = this.getBinding(bindingId);
      const active = this.activeRunForBinding(bindingId);
      if (binding?.state !== "active" || binding.sessionId !== row.sessionId || binding.noteKey !== row.noteKey
          || (active ?? this.latestRunForBinding(bindingId))?.id !== row.runId) return false;
      this.db.prepare(`INSERT INTO workflow_publish_handoffs
        (request_id, run_id, session_id, note_key, packet, outcome, reason) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(row.requestId, row.runId, row.sessionId, row.noteKey, row.packet, row.outcome, row.reason);
      this.archiveBindingAndCancel(bindingId, now, row.packet ? "operator_cancel_and_publish" : "operator_cancel");
      return true;
    });
  }

  finishPublishAttempt(row: PublishHandoff, outcome: Exclude<PublishHandoff["outcome"], "none">,
    reason: PublishHandoff["reason"], now = Date.now(), failure?: string): boolean {
    return transaction(this.db, () => {
      const changed = this.db.prepare(`UPDATE workflow_publish_handoffs
        SET outcome = ?, reason = ?, attempts = attempts + 1
        WHERE request_id = ? AND outcome = 'pending' AND attempts = ?`).run(outcome, reason, row.requestId, row.attempts);
      if (!changed.changes) return false;
      this.appendEvent(row.runId, outcome === "abandoned" ? "publish_handoff_abandoned" : "publish_handoff_attempt",
        { attempt: row.attempts + 1, outcome, reason,
          ...(failure ? { message: scrubRunnerError(failure).slice(0, 500) } : {}) }, now);
      return true;
    });
  }

  archiveBindingAndCancel(
    id: string,
    now = Date.now(),
    /** Why the binding's run is cancelled, when something other than a plain unbind did it. */
    endedReason?: WorkflowRunEndedReason,
  ): { binding: WorkflowBinding; cancelledRunId: string | null } | null {
    return transaction(this.db, () => {
      const binding = this.getBinding(id);
      if (!binding) return null;
      const active = this.activeRunForBinding(id);
      if (active) {
        this.db.prepare(
          `UPDATE workflow_node_attempts SET state = 'cancelled', error = 'binding_archived',
                  updated_at = ?, finished_at = COALESCE(finished_at, ?)
            WHERE submission_id IN (SELECT id FROM workflow_submissions WHERE run_id = ?)
              AND (state IN ('queued', 'retry_wait', 'running')
                OR (state = 'waiting' AND session_action_snapshot_json IS NOT NULL))`,
        ).run(now, now, active.id);
        this.db.prepare(
          `UPDATE workflow_submissions SET status = 'cancelled', updated_at = ?,
                  completed_at = COALESCE(completed_at, ?)
            WHERE run_id = ? AND status NOT IN ('completed', 'cancelled', 'failed')`,
        ).run(now, now, active.id);
        this.cancelRunDeliveries(
          active.id,
          "binding_archived",
          "binding_archived_during_send",
          now,
        );
        this.db.prepare(
          `UPDATE workflow_llm_calls
              SET state = 'cancelled', finished_at = ?, duration_ms = ? - started_at,
                  error_code = 'binding_archived'
            WHERE run_id = ? AND state = 'running'`,
        ).run(now, now, active.id);
        this.setRunState(active.id, "cancelled", "binding_archived", { reason: "binding_archived" }, now);
        this.appendEvent(active.id, "run_cancelled", { reason: "binding_archived" }, now);
        // Written with the cancellation, in the same transaction, so a replaced run is never seen
        // cancelled without its reason. An earlier run is never given one afterwards.
        if (endedReason) {
          this.db.prepare("UPDATE workflow_runs SET ended_reason = ? WHERE id = ?").run(endedReason, active.id);
        }
      }
      this.db.prepare(
        `UPDATE workflow_bindings SET state = 'archived', updated_at = ? WHERE id = ?`,
      ).run(now, id);
      const archived = this.getBinding(id);
      if (!archived) throw new Error(`Workflow binding ${id} disappeared during archive`);
      return { binding: archived, cancelledRunId: active?.id ?? null };
    });
  }

  private cancelRunDeliveries(
    runId: string,
    reason: string,
    uncertainReason: string,
    now: number,
  ): void {
    const sending = this.db.prepare(
      `SELECT id FROM workflow_deliveries WHERE run_id = ? AND state = 'sending'`,
    ).all(runId) as { id: string }[];
    this.db.prepare(
      `UPDATE workflow_deliveries
          SET state = 'cancelled', error = ?, updated_at = ?
        WHERE run_id = ? AND state IN ('prepared', 'refused')`,
    ).run(reason, now, runId);
    this.db.prepare(
      `UPDATE workflow_deliveries
          SET state = 'uncertain', error = ?, updated_at = ?
        WHERE run_id = ? AND state = 'sending'`,
    ).run(uncertainReason, now, runId);
    for (const delivery of sending) {
      this.appendEvent(runId, "delivery_uncertain", {
        deliveryId: delivery.id,
        reason: uncertainReason,
      }, now);
    }
  }

  workflowResetBlocker(noteKey: string): string | null {
    const pending = this.db.prepare(`SELECT 1 FROM workflow_runs r JOIN workflow_bindings b ON b.id=r.binding_id
      WHERE b.note_key=? AND EXISTS (${repositoryCleanupForRun}) LIMIT 1`).get(noteKey);
    return pending ? "Repository reviewer cleanup must finish before this session can be reset" : null;
  }

  /**
   * Everything a reset removed, so the caller can retire it from the fleet stream too.
   *
   * Both lists, not just the runs. This used to return run ids alone while deleting the
   * bindings in the same transaction, so the registry kept publishing a binding whose row was
   * gone and a reset session's chip went on naming a workflow that could never run. Returning
   * what was deleted is what makes the SQL and the stream describe the same world; a caller
   * that forgets one of them now has to do so on purpose.
   */
  resetForNoteKey(noteKey: string): { runIds: string[]; bindingIds: string[] } {
    return transaction(this.db, () => {
      const blocker = this.workflowResetBlocker(noteKey);
      if (blocker) throw new Error(blocker);
      const runRows = this.db.prepare(
        `SELECT r.id FROM workflow_runs r
          JOIN workflow_bindings b ON b.id = r.binding_id
         WHERE b.note_key = ?`,
      ).all(noteKey) as unknown as Array<{ id: string }>;
      const runIds = runRows.map((row) => row.id);
      // Collected BEFORE the delete below, for the obvious reason: afterwards there is nothing
      // left to select, and the stream would never learn which entries to drop.
      const bindingIds = (this.db.prepare(
        `SELECT id FROM workflow_bindings WHERE note_key = ?`,
      ).all(noteKey) as unknown as Array<{ id: string }>).map((row) => row.id);
      for (const runId of runIds) {
        this.db.prepare(`DELETE FROM workflow_command_artifacts WHERE run_id = ?`).run(runId);
        this.db.prepare(`DELETE FROM workflow_command_artifact_reservations WHERE run_id = ?`).run(runId);
        this.db.prepare(
          `DELETE FROM workflow_llm_calls WHERE run_id = ?`,
        ).run(runId);
        this.db.prepare(
          `DELETE FROM workflow_edge_receipts
            WHERE submission_id IN (SELECT id FROM workflow_submissions WHERE run_id = ?)`,
        ).run(runId);
        this.db.prepare(
          `DELETE FROM workflow_node_attempts
            WHERE submission_id IN (SELECT id FROM workflow_submissions WHERE run_id = ?)`,
        ).run(runId);
        this.db.prepare(`DELETE FROM workflow_deliveries WHERE run_id = ?`).run(runId);
        this.db.prepare(
          `DELETE FROM workflow_submission_readiness_overrides
            WHERE submission_id IN (SELECT id FROM workflow_submissions WHERE run_id = ?)`,
        ).run(runId);
        this.db.prepare(`DELETE FROM workflow_events WHERE run_id = ?`).run(runId);
        this.enqueueRunImageCleanupInTransaction(runId, Date.now());
        this.deleteRunImageRowsInTransaction(runId);
        this.db.prepare(
          `DELETE FROM workflow_submission_text_artifacts
            WHERE submission_id IN (SELECT id FROM workflow_submissions WHERE run_id = ?)`,
        ).run(runId);
        this.db.prepare(`DELETE FROM workflow_submissions WHERE run_id = ?`).run(runId);
        this.db.prepare(`DELETE FROM workflow_runs WHERE id = ?`).run(runId);
      }
      if (runIds.length > 0) this.deleteOrphanedReservedStagingInTransaction();
      // Claims go before their bindings, in the same dependency order as everything above.
      // Left behind, a claim would point at a binding that no longer exists and the next
      // retry of the same external result would resolve to nothing it could open.
      //
      // Deleting the CLAIM is not deleting the orchestrator's own history: that lives in its
      // own tables, keeps its artifacts, and renders this run as removed.
      this.db.prepare(
        `DELETE FROM workflow_binding_claims
          WHERE binding_id IN (SELECT id FROM workflow_bindings WHERE note_key = ?)`,
      ).run(noteKey);
      this.db.prepare(`DELETE FROM workflow_bindings WHERE note_key = ?`).run(noteKey);
      this.db.prepare(`DELETE FROM workflow_evidence_staging WHERE note_key = ?`).run(noteKey);
      this.db.prepare(`DELETE FROM workflow_evidence_coverage_retirements WHERE
        (note_key = ? OR NOT EXISTS (SELECT 1 FROM workflow_evidence_owners owner
          WHERE owner.note_key = workflow_evidence_coverage_retirements.note_key)) AND NOT EXISTS (
        SELECT 1 FROM json_each(staging_ids_json) version
        JOIN workflow_submission_evidence_coverage c ON c.staging_id = version.value
      )`).run(noteKey);
      this.db.prepare(
        `DELETE FROM workflow_evidence_coverage_staging WHERE note_key = ?`,
      ).run(noteKey);
      this.db.prepare(`DELETE FROM workflow_evidence_scope_generations WHERE note_key = ?`).run(noteKey);
      this.db.prepare(`DELETE FROM workflow_evidence_owners WHERE note_key = ?`).run(noteKey);
      return { runIds, bindingIds };
    });
  }

  /**
   * How many unchanged-evidence refusals this run has taken in a row.
   *
   * Derived from the event log rather than held in `gate_state_json`, because every path that
   * opens a round - `createRepairSubmission`, `claimForemanCompletion`, the full restart -
   * writes `gate_state_json = NULL`, so a counter kept there would reset on exactly the event
   * it is supposed to be counting. The events are already durable, already indexed by
   * `(run_id, id)`, and are only ever deleted with the whole run family.
   *
   * "In a row" is the id of the newest reset. `submission_captured` is the honest reset - it is
   * appended only when a capture produced a fingerprint that DIFFERS, which is precisely "the
   * session changed something". `resubmit_unchanged_confirmed` resets too: a human looked at
   * the same bytes and said proceed anyway, and holding their override against the next
   * automatic round would block a run the human just unblocked.
   */
  consecutiveUnchangedRefusals(runId: string): number {
    const row = this.db.prepare(
      `SELECT COUNT(*) AS n
         FROM workflow_events
        WHERE run_id = ?
          AND event_kind = 'resubmit_refused_unchanged'
          AND id > COALESCE((
            SELECT MAX(id) FROM workflow_events
             WHERE run_id = ?
               AND event_kind IN ('submission_captured', 'resubmit_unchanged_confirmed')
          ), 0)`,
    ).get(runId, runId) as { n: number | bigint } | undefined;
    return Number(row?.n ?? 0);
  }

  private retireDrainGuard(noteKey: string, answer: string, now: number): boolean {
    const terminal = TERMINAL_ITEM_STATES.map((state) => `'${state}'`).join(",");
    const result = this.db.prepare(
      `UPDATE foreman_queues
          SET wrapup_asked_at = ?, wrapup_answer = ?, updated_at = ?
        WHERE note_key = ?
          AND wrapup_asked_at IS NULL
          AND EXISTS (
            SELECT 1 FROM foreman_queue_items WHERE note_key = foreman_queues.note_key
          )
          AND NOT EXISTS (
            SELECT 1 FROM foreman_queue_items
             WHERE note_key = foreman_queues.note_key AND state NOT IN (${terminal})
          )`,
    ).run(now, answer, now, noteKey);
    return Number(result.changes) === 1;
  }

  private rearmDrainCompletionForDelivery(
    delivery: WorkflowDelivery,
    now: number,
  ): boolean {
    const result = this.db.prepare(
      `UPDATE foreman_queues
          SET wrapup_asked_at = NULL, wrapup_answer = NULL, updated_at = ?
        WHERE note_key = ?
          AND EXISTS (
            SELECT 1 FROM foreman_queue_items WHERE note_key = foreman_queues.note_key
          )`,
    ).run(now, delivery.noteKey);
    return Number(result.changes) === 1;
  }

  /**
   * Re-arm queue drain for a confirmed delivery, and say whether it was applicable.
   *
   * Queue drain retains its explicit state-machine re-arm. Queue-less prompted work needs no
   * delivery reset: the delivered repair turn's later normalized completion advances the
   * durable work-cycle generation naturally.
   */
  private rearmCompletionForDelivery(
    delivery: WorkflowDelivery,
    now: number,
  ): WorkflowCompletionKind | null {
    // A session action re-arms NOTHING. Every other packet asks the session to change the
    // work under review, so a Foreman completion afterwards is a legitimate new repair
    // round. An action asks it to perform one instruction, and the daemon's own observer
    // owns what happens next - re-arming here would let the session's completion signal
    // open a repair round that competes with the continuation segment for the same turn.
    if (delivery.kind === "session_action" || delivery.kind === "evidence_readiness"
        || delivery.kind === "evidence_capture_repair"
        || delivery.kind === "pull_request_draft_capture_repair") return null;
    if (this.rearmDrainCompletionForDelivery(delivery, now)) return "drain";
    return null;
  }

  private consumePromptedGuard(
    noteKey: string,
    sessionCwd: string | null,
    expectedWorkCycle: { logicalKey: string; generation: number },
    episodeKey: string,
    summary: string,
    now: number,
  ): boolean {
    if (expectedWorkCycle.logicalKey !== noteKey) return false;
    return consumePromptedGeneration({
      noteKey,
      sessionCwd,
      generation: expectedWorkCycle.generation,
      episodeKey,
      ask: false,
      // The claim's own reason, written by the SAME statement that spends the generation
      // and inside this transaction - so a claim that later throws rolls the reason back
      // with the consumption it described. Routing this through the ordinary consume route
      // instead would split one atomic claim into two writes a crash could land between,
      // which is why `workflow_claimed` is the one outcome that route refuses.
      decision: {
        outcome: "workflow_claimed",
        summary,
        gaps: [],
      },
      // A Workflow claim is not a direct-shipping handoff. Foreman submits the bound
      // Workflow and never types the direct PR instruction here, so latching one would
      // permanently disarm prompted completion for this intent episode against an action
      // that was never taken.
      directHandoff: null,
      now,
    }, this.db);
  }

  /** A retained image's digest can be shared across runs. Its original submission,
   * not its body path, identifies the review authorized to reuse it. */
  ownsRetainedEvidence(binding: WorkflowBinding, submissionId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM workflow_submissions s JOIN workflow_runs r ON r.id=s.run_id
      WHERE s.id=? AND s.owner_note_key=? AND r.binding_id=? AND s.round>=r.review_start_round`)
      .get(submissionId, binding.noteKey, binding.id);
  }

  /** Recheck "Use in next review" before copying any bytes. Only this capture's
   * reservation and claims citing the skipped image are invalidated. */
  excludeStaleRetainedEvidence(binding: WorkflowBinding, submissionId: string, captured: WorkflowContextSnapshot["evidence"]): void {
    const rows = this.db.prepare(`SELECT v.staging_id, g.retained_submission_id, g.client_item_id, g.display_name
      FROM workflow_evidence_reservations v
      JOIN workflow_evidence_staging g ON g.id=v.staging_id
      WHERE v.submission_id=? AND g.source_kind='retained'`).all(submissionId) as Array<{
        staging_id: string; retained_submission_id: string | null; client_item_id: string; display_name: string;
      }>;
    const stale = rows.filter(row => {
      const id = row.retained_submission_id;
      const source = typeof id === "string" && this.ownsRetainedEvidence(binding, id)
        ? this.submissionForRepositoryProbe(id)?.probeEvidence : null;
      return !source?.contentTreeOid || source.headOid === undefined || source.headOid !== captured.headOid
        || source.contentTreeOid !== captured.contentTreeOid;
    });
    if (!stale.length) return;
    transaction(this.db, () => {
      const submission = this.getSubmissionMetadata(submissionId);
      if (submission?.status !== "capturing" || this.listSubmissionImages(submissionId).length) {
        throw new WorkflowImageEvidenceError("image_ownership", "The frozen checkout changed. Start a fresh review.", 409);
      }
      const claims = this.db.prepare(`DELETE FROM workflow_submission_evidence_coverage
        WHERE submission_id=? AND EXISTS (SELECT 1 FROM json_each(links_json)
          WHERE json_extract(value, '$.clientItemId') IN (SELECT value FROM json_each(?)))
        RETURNING staging_id`).all(submissionId, JSON.stringify(stale.map(row => row.client_item_id)));
      this.releaseUnusedStaging("workflow_submission_evidence_coverage", "workflow_evidence_coverage_staging", claims);
      const remove = this.db.prepare("DELETE FROM workflow_evidence_reservations WHERE submission_id=? AND staging_id=?");
      for (const row of stale) {
        remove.run(submissionId, row.staging_id);
        this.appendEvent(submission.runId, "retained_image_skipped", {
          submissionId, image: row.display_name,
          reason: "The review or checkout changed after staging. Register a fresh image for this checkout.",
        });
      }
      this.releaseUnusedStaging("workflow_evidence_reservations", "workflow_evidence_staging", stale);
    });
  }

  private insertSubmissionInTransaction(input: WorkflowSubmissionInsert): void {
    return this.mutate(() => {
      const provenance = workflowSubmissionOriginColumns(input.origin);
      this.db.prepare(
        `INSERT INTO workflow_submissions (
           id, run_id, round, segment, parent_submission_id, continuation_node_id,
           continuation_node_attempt_id, refinement_reason, mode, trigger_source, trigger_key, evidence_group_key,
           staged_image_generation, evidence_fingerprint, context_json, repository_probe_json, evidence_json,
           readiness_json, pr_head_sha,
           status, created_at, updated_at, completed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, NULL, ?, ?, ?, ?,
                   CASE WHEN ? IN ('completed', 'cancelled', 'failed') THEN ? ELSE NULL END)`,
      ).run(
        input.id,
        input.runId,
        input.round,
        provenance.segment,
        provenance.parentSubmissionId,
        provenance.continuationNodeId,
        provenance.continuationNodeAttemptId,
        provenance.refinementReason,
        input.mode ?? "full_workflow",
        input.triggerSource,
        input.triggerKey,
        input.evidenceGroupKey ?? input.triggerKey,
        input.evidenceFingerprint ?? `capturing:${input.id}`,
        JSON.stringify(input.context),
        JSON.stringify(repositoryProbeEvidence(input.context)),
        JSON.stringify(input.evidence),
        input.prHeadSha ?? null,
        input.status ?? "capturing",
        input.now,
        input.now,
        input.status ?? "capturing",
        input.now,
      );
      this.db.prepare(`UPDATE workflow_submissions SET coverage_retirement_sequence = ?,
        owner_note_key = (SELECT b.note_key FROM workflow_runs r JOIN workflow_bindings b ON b.id=r.binding_id
          WHERE r.id=workflow_submissions.run_id) WHERE id = ?`)
        .run(this.coverageRetirementSequence(), input.id);
      if (input.reserveEvidence !== false) this.reserveWorkflowEvidenceInTransaction(
        input.id,
        input.evidenceGroupKey ?? input.triggerKey,
        input.now,
      );

    }, () => ({ kind: "submission", id: input.id, now: input.now }));
  }

  private reserveWorkflowEvidenceInTransaction(
    submissionId: string,
    groupKey: string,
    now: number,
  ): void {
    const owner = this.db.prepare(
      `SELECT b.note_key,
              b.session_cwd AS checkout_root
         FROM workflow_submissions s
         JOIN workflow_runs r ON r.id = s.run_id
         JOIN workflow_bindings b ON b.id = r.binding_id
        WHERE s.id = ?`,
    ).get(submissionId) as {
      note_key: string;
      checkout_root: string | null;
    } | undefined;
    if (!owner) throw new Error(`Workflow submission ${submissionId} has no evidence owner`);
    const checkoutRoot = owner.checkout_root ? canonicalWorktreePath(owner.checkout_root) : "";
    this.db.prepare(
      `UPDATE workflow_submissions SET staged_image_generation = ? WHERE id = ?`,
    ).run(this.workflowEvidenceGeneration(owner.note_key, owner.checkout_root ?? ""), submissionId);
    const coverageRows = this.applicableCoverageRows(owner.note_key, groupKey, owner.checkout_root ?? "", submissionId);
    // A current replacement can share the retained sibling version's proof. Reuse only
    // that shared proof here; ordinary ancestor evidence still goes through inheritance.
    const retainedItemIds = new Set((this.db.prepare(`SELECT * FROM workflow_evidence_coverage_staging
      WHERE note_key = ? AND is_current = 0`).all(owner.note_key) as unknown[])
      .map(parseWorkflowEvidenceCoverageStagingRow)
      .flatMap(row => coverageClaimFromRow(row).links.map(link => link.clientItemId)));
    const linkedItemIds = new Set(coverageRows
      .flatMap(row => coverageClaimFromRow(row).links.map(link => link.clientItemId))
      .filter(id => retainedItemIds.has(id)));
    const rows = (this.db.prepare(
      `SELECT * FROM workflow_evidence_staging
        WHERE note_key = ?
          AND (state = 'staged' OR reserved_group_key = ? OR client_item_id IN (SELECT value FROM json_each(?)))
          AND (repository_scope = 'all' OR source_root IN (?, ?))
        ORDER BY created_at ASC, id ASC`,
    ).all(owner.note_key, groupKey, JSON.stringify([...linkedItemIds]), owner.checkout_root ?? "", checkoutRoot) as unknown[])
      .map(parseWorkflowEvidenceStagingRow);
    const imageRows = rows.filter((row) => row.evidence_kind === "image");
    const textRows = rows.filter((row) => row.evidence_kind === "text");
    if (imageRows.length > WORKFLOW_IMAGE_LIMITS.maxCount) {
      throw new Error(`At most ${WORKFLOW_IMAGE_LIMITS.maxCount} workflow evidence images apply to a submission`);
    }
    if (imageRows.reduce((sum, row) => sum + row.bytes, 0) > WORKFLOW_IMAGE_LIMITS.maxAggregateBytes) {
      throw new Error("Applicable workflow evidence exceeds the aggregate byte limit");
    }
    if (textRows.length > WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount) {
      throw new Error(`At most ${WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount} workflow text artifacts apply to a submission`);
    }
    if (
      textRows.reduce((sum, row) => sum + row.bytes, 0)
      > WORKFLOW_TEXT_EVIDENCE_LIMITS.maxAggregateBytes
    ) {
      throw new Error("Applicable workflow text evidence exceeds the aggregate byte limit");
    }
    const reserve = this.db.prepare(
      `INSERT OR IGNORE INTO workflow_evidence_reservations
         (staging_id, submission_id, ordinal, created_at, client_item_id, repository_scope, source_root)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const mark = this.db.prepare(
      `UPDATE workflow_evidence_staging
          SET state = 'reserved', reserved_group_key = ?, updated_at = ?
        WHERE id = ? AND (reserved_group_key IS NULL OR reserved_group_key = ?)`,
    );
    rows.forEach((row, ordinal) => {
      // The per-submission reservation grants access without stealing the staging row's
      // original reservation from another repository or rewriting its frozen snapshot.
      const reused = row.state === "reserved" && linkedItemIds.has(row.client_item_id);
      const marked = reused ? null : mark.run(groupKey, now, row.id, groupKey);
      if (marked && Number(marked.changes) !== 1) {
        throw new Error(`Workflow evidence item ${row.client_item_id} was reserved concurrently`);
      }
      reserve.run(row.id, submissionId, ordinal, now, row.client_item_id, row.repository_scope, row.source_root);
    });
    if (textRows.some(row => row.state === "staged")) this.reconcileTextRefusal(owner.note_key);
    const applicableItems = new Map(rows.map((row) => [row.client_item_id, {
      repositoryScope: row.repository_scope,
      sourceRoot: row.source_root,
    }] as const));
    if (coverageRows.length > WORKFLOW_EVIDENCE_COVERAGE_LIMITS.maxClaims) {
      throw new Error(
        `At most ${WORKFLOW_EVIDENCE_COVERAGE_LIMITS.maxClaims} workflow coverage claims apply to a submission`,
      );
    }
    const markCoverage = this.db.prepare(
      `UPDATE workflow_evidence_coverage_staging
          SET state = 'reserved', reserved_group_key = ?, updated_at = ?
        WHERE id = ? AND (reserved_group_key IS NULL OR reserved_group_key = ?)`,
    );
    const freezeCoverage = this.db.prepare(
      `INSERT OR IGNORE INTO workflow_submission_evidence_coverage (
         submission_id, staging_id, client_criterion_id, criterion, criterion_id, proof_class,
         repository_scope, links_json, generation, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const row of coverageRows) {
      const claim = coverageClaimFromRow(row);
      /*
       * A claim whose links no longer resolve inside this submission is LEFT STAGED, neither
       * frozen nor allowed to fail the submission.
       *
       * Staging carries a claim past a link that stopped resolving, because its author cannot
       * repair what retention deleted or what a later call re-scoped. That carry has to stop
       * short of the frozen record: a submission that froze a `repo-01` claim beside `repo-02`
       * evidence would be a permanent, auditable assertion that nobody made. Refusing the
       * whole submission is no better - the stale claim is not this submission's doing, and
       * blocking on it moves the wedge rather than removing it.
       *
       * So the claim stays in the tray where it is visible and repairable, and the submission
       * proceeds carrying only the claims whose proof it actually holds. `evaluateWorkflowEvidenceReadiness`
       * reads the frozen set, so an unfrozen claim reads as the uncovered criterion it is.
       *
       * This pass is NOT the last word on it. A claim can also reach here citing evidence an
       * ancestor submission reserved, which is inapplicable now and applicable a moment later,
       * because `inheritSubmissionEvidence` has not run yet - a refinement child reserves under
       * its own group key, so nothing its parent holds is applicable until the carry lands.
       * `freezeDeferredSubmissionCoverage` re-asks this question once it has, and is what stops
       * a repair the author was explicitly instructed to make from vanishing without a trace.
       */
      const coherent = claim.links.every((link) => {
        const item = applicableItems.get(link.clientItemId);
        return item !== undefined
          && coverageLinkSatisfiesScope(item, claim.repositoryScope, row.source_root);
      });
      if (!coherent) continue;
      const marked = row.is_current === 1 ? markCoverage.run(groupKey, now, row.id, groupKey) : null;
      if (marked && Number(marked.changes) !== 1) {
        throw new Error(
          `Workflow coverage claim ${row.client_criterion_id} was reserved concurrently`,
        );
      }
      freezeCoverage.run(
        submissionId,
        row.id,
        claim.clientCriterionId,
        claim.criterion,
        claim.criterionId ?? null,
        claim.proofClass,
        claim.repositoryScope,
        JSON.stringify(claim.links),
        row.generation,
        row.created_at,
        row.updated_at,
      );
    }
  }

  /**
   * Re-ask the coverage coherence question once the carry has landed, then say what is left.
   *
   * `reserveWorkflowEvidenceInTransaction` decides whether a claim's links resolve before
   * `inheritSubmissionEvidence` has run, so it is answering about an incomplete submission. A
   * refinement child reserves under its own group key, which makes everything its parent holds
   * inapplicable, so a replacement claim citing round-1 proof was judged incoherent and left
   * staged, refusing a replacement registration for a
   * reason that had already stopped being true by the time anybody could read the result.
   *
   * Deliberately a second pass rather than a reordering. A submission's own capture must keep
   * winning over a carry, and `captureSubmissionImages` returns early once any frozen row of its
   * kind exists, so carrying first would make freshly staged evidence unreachable. Asking twice
   * costs one query and leaves that ordering exactly as it was.
   *
   * Whatever is still unresolved afterwards is recorded as `evidence_coverage_left_staged`
   * rather than passed over, because the alternative is the failure this whole method exists to
   * end: a claim the author registered, was told had registered, and could not find.
   */
  freezeDeferredSubmissionCoverage(input: {
    submissionId: string;
    now?: number;
  }): {
    frozen: string[];
    unresolved: Array<{ clientCriterionId: string; unresolvedLinks: string[] }>;
  } {
    const now = input.now ?? Date.now();
    return transaction(this.db, () => {
      const submission = this.getSubmission(input.submissionId);
      if (!submission) return { frozen: [], unresolved: [] };
      const owner = this.db.prepare(
        `SELECT b.note_key,
                b.session_cwd AS checkout_root
           FROM workflow_runs r
           JOIN workflow_bindings b ON b.id = r.binding_id
          WHERE r.id = ?`,
      ).get(submission.runId) as { note_key: string; checkout_root: string | null } | undefined;
      if (!owner) return { frozen: [], unresolved: [] };
      /*
       * No group key, no deferred freeze. Reserving a row means stamping it with the group that
       * consumed it, and a submission that cannot name its group would have to stamp the empty
       * string - which every later submission's `reserved_group_key = ?` would then match. A
       * pre-group submission keeps exactly the behaviour it had rather than being guessed at.
       */
      const groupKey = submission.evidenceGroupKey ?? "";
      if (!groupKey) return { frozen: [], unresolved: [] };
      /*
       * Read through the reservations rather than the staging states, because that is what
       * every other resolver of a public client id reads, and it is the only view that already
       * includes what the carry just added.
       */
      const applicableItems = new Map(
        (this.db.prepare(
          `SELECT client_item_id, repository_scope, source_root
             FROM workflow_evidence_reservations
            WHERE submission_id = ? AND client_item_id IS NOT NULL
            ORDER BY ordinal DESC`,
        ).all(input.submissionId) as Array<{
          client_item_id: string;
          repository_scope: string;
          source_root: string;
        }>).map((row) => [row.client_item_id, {
          repositoryScope: row.repository_scope,
          sourceRoot: row.source_root,
        }] as const),
      );
      const candidates = this.applicableCoverageRows(owner.note_key, groupKey, owner.checkout_root ?? "", input.submissionId);
      if (candidates.length === 0) return { frozen: [], unresolved: [] };
      const held = new Set(
        this.listSubmissionCoverage(input.submissionId).map((claim) => claim.clientCriterionId),
      );
      /*
       * The frozen-coverage limit is the one bound, for the reason the carry states: a
       * submission whose coverage no longer parses loses ALL of it, so exceeding the cap would
       * destroy proof rather than add it. A claim refused for room is reported as unresolved
       * with no link named, which is true - nothing about its links was the problem.
       */
      let budget = WORKFLOW_EVIDENCE_COVERAGE_LIMITS.maxClaims - held.size;
      const markCoverage = this.db.prepare(
        `UPDATE workflow_evidence_coverage_staging
            SET state = 'reserved', reserved_group_key = ?, updated_at = ?
          WHERE id = ? AND (reserved_group_key IS NULL OR reserved_group_key = ?)`,
      );
      const freezeCoverage = this.db.prepare(
        `INSERT OR IGNORE INTO workflow_submission_evidence_coverage (
           submission_id, staging_id, client_criterion_id, criterion, criterion_id, proof_class,
           repository_scope, links_json, generation, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const frozen: string[] = [];
      const unresolved: Array<{ clientCriterionId: string; unresolvedLinks: string[] }> = [];
      for (const row of candidates) {
        if (held.has(row.client_criterion_id)) continue;
        const claim = coverageClaimFromRow(row);
        const unresolvedLinks = claim.links
          .filter((link) => {
            const item = applicableItems.get(link.clientItemId);
            return item === undefined
              || !coverageLinkSatisfiesScope(item, claim.repositoryScope, row.source_root);
          })
          .map((link) => link.clientItemId);
        if (unresolvedLinks.length > 0 || budget <= 0) {
          unresolved.push({ clientCriterionId: claim.clientCriterionId, unresolvedLinks });
          continue;
        }
        const marked = row.is_current === 1 ? markCoverage.run(groupKey, now, row.id, groupKey) : null;
        if (marked && Number(marked.changes) !== 1) {
          throw new Error(
            `Workflow coverage claim ${row.client_criterion_id} was reserved concurrently`,
          );
        }
        freezeCoverage.run(
          input.submissionId,
          row.id,
          claim.clientCriterionId,
          claim.criterion,
          claim.criterionId ?? null,
          claim.proofClass,
          claim.repositoryScope,
          JSON.stringify(claim.links),
          row.generation,
          row.created_at,
          row.updated_at,
        );
        budget -= 1;
        frozen.push(claim.clientCriterionId);
      }
      if (unresolved.length > 0) {
        /*
         * Keyed by what it says, not just by the submission.
         *
         * `appendEvent` refuses a replayed id whose payload changed, so a submission-only key
         * would turn a resumed capture that staged one more claim in between into a thrown
         * capture - trading a duplicated log line for a failed submission. Digesting the claims
         * dedupes an identical retry and appends a second line when the answer genuinely moved.
         *
         * The digest and the payload read the SAME normalized value, which is the point of
         * normalizing rather than a tidiness preference. Digesting a sorted set while writing the
         * unsorted one restores the very failure this guards against: the same links in a
         * different order dedupe to one event id carrying a different payload, which is exactly
         * what the replay-conflict guard refuses.
         */
        const claims = unresolved.map((claim) => ({
          clientCriterionId: claim.clientCriterionId,
          unresolvedLinks: [...claim.unresolvedLinks].sort(),
        }));
        const digest = createHash("sha256").update(JSON.stringify(claims)).digest("hex").slice(0, 16);
        this.appendEvent(submission.runId, "evidence_coverage_left_staged", {
          submissionId: input.submissionId,
          round: submission.round,
          segment: submission.segment,
          claims,
        }, now, `coverage-left-staged:${input.submissionId}:${digest}`);
      }
      return { frozen, unresolved };
    });
  }

  private mustRun(id: string): WorkflowRun {
    const run = this.getRun(id);
    if (!run) throw new Error(`Workflow run ${id} disappeared during a transaction`);
    return run;
  }

  private mustSubmission(id: string): WorkflowSubmission {
    const submission = this.getSubmission(id);
    if (!submission) throw new Error(`Workflow submission ${id} disappeared during a transaction`);
    return submission;
  }

  private mustDelivery(id: string): WorkflowDelivery {
    const delivery = this.getDelivery(id);
    if (!delivery) throw new Error(`Workflow delivery ${id} disappeared during a transaction`);
    return delivery;
  }

  /**
   * The addressable catalog Publish validates and snapshots against, built-ins included.
   *
   * The merge belongs here rather than at the call site because this list decides two things
   * at once - whether a draft's Persona nodes are valid, and which guidance bytes get frozen
   * into the version. Name shadowing cannot remove an id from either decision.
   */
  private listPersonasInTransaction(): Persona[] {
    const rows = this.db.prepare(
      `SELECT * FROM personas ORDER BY normalized_name ASC, id ASC`,
    ).all() as unknown[];
    return this.withAddressableBuiltins(rows.map((row) => parsePersonaRow(row)));
  }

  /** The SessionAction half of the same catalog, for the same reason. */
  private listSessionActionsInTransaction(): SessionAction[] {
    const rows = this.db.prepare(
      `SELECT * FROM session_actions ORDER BY normalized_name ASC, id ASC`,
    ).all() as unknown[];
    return this.withAddressableBuiltinActions(rows.map((row) => parseSessionActionRow(row)));
  }

  private getWorkflowInTransaction(id: string): WorkflowDefinition | null {
    const row = this.db.prepare(`SELECT * FROM workflow_definitions WHERE id = ?`).get(id);
    return row ? parseWorkflowDefinitionRow(row) : null;
  }

  private mustWorkflow(id: string): WorkflowDefinition {
    const workflow = this.getWorkflowInTransaction(id);
    if (!workflow) throw new Error(`Workflow ${id} disappeared during a workflow transaction`);
    return workflow;
  }

  private mustWorkflowVersion(workflowId: string, version: number): WorkflowVersion {
    const row = this.db.prepare(
      `SELECT * FROM workflow_versions WHERE workflow_id = ? AND version = ?`,
    ).get(workflowId, version);
    if (!row) throw new Error(`Workflow ${workflowId} version ${version} disappeared during Publish`);
    return parseWorkflowVersionRow(row);
  }
}

/** Test-only cleanup. Requiring an explicit handle prevents this from ever reaching live state. */
export function clearWorkflowTables(testDb: DatabaseSync): void {
  for (const table of [...WORKFLOW_TABLES].reverse()) testDb.exec(`DELETE FROM ${table}`);
}

/** Validate an arbitrary later-phase JSON payload with the same durable contract as row parsers. */
export function workflowJson(value: unknown): WorkflowJson {
  return WorkflowJsonSchema.parse(value);
}
