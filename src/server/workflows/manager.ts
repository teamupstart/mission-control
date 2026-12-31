import { unreviewedPushNote, type OpeningChanges } from "@shared/pull-request-writing.ts";
import { stageExceptionOffer, stageExceptionReceipt, stageExceptionReplay, workflowCoverageNotice, type WorkflowStageException } from "@shared/workflow-stage-exceptions.ts";
import type { SkipWorkflowStage } from "@shared/protocol.ts";
import { workflowStageLedgerEnabled } from "./stage-ledger.ts";
import { canMessage } from "@shared/pane.ts";
import { checkoutPublishable } from "../git/working-tree.ts";
import { PULL_REQUEST_SESSION_ACTION_ID } from "./builtin-session-actions.ts";
import { handoffResult, PublishHandoffRetrier, type PublishHandoff, type PublishOutbox } from "./publish-handoff.ts";
import { WorkflowAttentionProjector } from "./attention-projector.ts";
import { onUiConfigChanged } from "../ui-config.ts";
import { WorkflowReader } from "./reader.ts";
import { publicationEndsWorkflow, ReviewedPullRequestBaseChanged, usesPullRequestPolicy, workflowPreparesPullRequest, WorkflowPullRequestWriting, type ReviewedPullRequest } from "./pull-request-writing.ts";
import {
  postReviewRepairRefusal,
  publishesPostReviewRepairs,
  readFreshInspectorThreadResolutions,
  readPostReviewRepairEvidence,
  remoteThreadStateKey,
  verifyPostReviewRepairProof,
  verifyInspectorHead,
  type PostReviewRepairInspectorTrigger,
  type PostReviewRepairProofInput,
  type PostReviewRepairRemoteThread,
  type PostReviewRepairVerdict,
} from "./post-review-repair.ts";
import { checkoutGitHubOrigin } from "../github/repository.ts";
import { publicationRepositoryMatches, type PullRequestReadbackResult } from "./pull-request-readback.ts";
import type { LocalReviewMatcher } from "../inspector/worker.ts";
import { repositoryProbeEvidence, workingTreeStatusDigest, type RepositoryProbeEvidence } from "./repository-probe-evidence.ts";
import { gitInfo } from "../util/git.ts";
import { setImmediate as yieldToEventLoop, setTimeout as delay } from "node:timers/promises";
import { openCheckoutWatch } from "./checkout-watch.ts";
import { captureCheckoutRevision, confirmCaptureHandoff, publicationCheckoutRevision, PUBLICATION_REVISION_BUDGET_MS,
  restoreCheckpoint, restoreCheckoutUnchanged } from "./publication-revision.ts";
import { canonicalWorktreePath } from "../worktrees/path.ts";
import type { readUnchangedRepository } from "./unchanged-repository.ts";
import {
  REPO_SETUP_DRAFT_READ_WINDOW_MS,
  REPO_SETUP_PACKET_HEADING,
  REPO_SETUP_STAGE_BRANCH_MOVED,
  REPO_SETUP_STAGE_PUSH_UNRECORDED,
  REPO_SETUP_STAGE_DEFAULT_BRANCH,
  REPO_SETUP_STAGE_DEFAULT_UNCONFIRMED,
  REPO_SETUP_STAGE_NOT_DRAFT,
  repoSetupPacketInstruction,
  repoSetupPrIsDraft,
  repoSetupPrePushProblem,
  repoSetupReachedDefault,
} from "../repo-setup/guards.ts";
import { isRepoSetupTask } from "../repo-setup/state.ts";
import { publicationBaseMatches } from "./pull-request-readback.ts";
import { hibernationHoldsConversation } from "@shared/hibernation.ts";
import { PAUSED_SESSION_REASON } from "@shared/pause.ts";
import { workflowHasUnpublishedChanges, workflowPublicationTree } from "@shared/workflow-publication.ts";
import { findingPublication } from "@shared/inspector-findings.ts";
import type { TaskManager } from "../tasks.ts";
import { LocalPlanPublication, freezeLocalPlanSubmission, verifyLocalPlanEvidence, localPlanRecoveryPending, type PlanPublicationWorkflows } from "../plans/publication.ts";
import { getSessionTransfer, runtimeTransferConnects, transferForNote, transferProtectsBinding, transferForTask, taskWorkflowTransferred, TRANSFER_HOLD_REASON } from "../session-transfers/store.ts";
import { isActiveTask } from "@shared/task-status.ts";
import { isImplementationTaskKind } from "@shared/task.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { WorkflowRecoveryNotifier, type RecoveryNoteOutbox } from "./recovery-notifier.ts";
import type { ReviewManager } from "../reviews.ts";
import { INSPECTOR_RECOVERY_FLAG_ID, ENSEMBLE_LIVE_REVIEW_FLAG_ID, PERSONA_REPOSITORY_ACCESS_FLAG_ID, WORKFLOWS_V2_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { checkBlockedReason, checkRunBudgetSpent, defaultWorkflowCommandMaxRuns, WORKFLOW_OPERATOR_ANSWERS_BYTES, WORKFLOW_OPERATOR_ANSWERS_TOO_LARGE, WORKFLOW_RUN_TERMINAL_STATUSES, workflowCapturedLocalInspector, workflowEngineOf, workflowRequiresRepositoryCapture } from "@shared/workflow.ts";
import {
  INTENT_PROPOSAL_OPEN_MESSAGE,
  IntentProposalOpenError,
  type WorkflowRuntimeMutation,
} from "../workflow-engines/port.ts";
export {
  INTENT_PROPOSAL_OPEN_MESSAGE,
  IntentProposalOpenError,
};
export type { WorkflowRuntimeMutation };
import type { WorkflowRepositoryArtifactCandidate } from "./repository-artifact/service.ts";
import type { WorkflowRawCaptureRead, RawWorkflowContext } from "./context.ts";
import { canOfferEvidenceRecovery, recoveryFromFrozenEvidence } from "./evidence-recovery.ts";
import { previousCapturedEvidenceSubmission, previousEvidenceSubmission, submissionCoverageSelection } from "./coverage-selection.ts";
import { checkoutDigest, continuationDigest, evidenceContract, packetDigest } from "./continuation-evidence.ts";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { operatorAnswersDigest } from "./operator-answers.ts";
import { repoAllowlisted } from "@shared/allowlist.ts";
import { paneToken } from "@shared/pane.ts";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import { PULL_REQUEST_SKILL } from "@shared/skills.ts";
import type { WorkflowGateStanding } from "@shared/shipping.ts";
import { samePlanPublicationContext, type PlanPublicationContext } from "@shared/plan-publication.ts";
import { NO_MISTAKES_REVIEW_WORKFLOW_ID, v2TwinOf } from "@shared/builtin-workflow.ts";
import { continuationSource, resolvedSessionIntent, sessionIntentMatches } from "@shared/goal.ts";
import { resolveSessionRuntime } from "@shared/harness-capabilities.ts";
import type { AgentType, Session, SessionRuntime, Task } from "@shared/types.ts";
import { heldBySnoozedPlan } from "@shared/async-input.ts";
import { agentActive, awaitsOperator, hasBlocker, isAwaiting, reportBucket, settledIdle } from "@shared/session.ts";
import { taskRepoStatuses, type TaskRepoRef } from "@shared/task-repos.ts";
import type {
  CreateWorkflow,
  CreateWorkflowBinding,
  GrantWorkflowRepairRounds,
  RecordWorkflowDecision,
  RecoverStaleInspectorGrant,
  ResolveWorkflowDelivery,
  ResubmitWorkflow,
  RetryWorkflowDelivery,
  RetryWorkflowRun,
  RestartFullWorkflow,
  RemoveWorkflowPersonaDirective,
  SetWorkflowNodesDisabled,
  SetWorkflowPersonaDirective,
  SubmitWorkflow,
  UpdateWorkflow,
  UpdateWorkflowBinding,
} from "@shared/protocol.ts";
import type {
  PersonaFeedbackSummary,
  PersonaVerdict,
  SessionActionAttemptState,
  SessionActionBlockCode,
  SessionActionContinuationExpectation,
  SessionActionSnapshot,
  SessionActionWaitReason,
  WorkflowBinding,
  WorkflowJudgeRepairPolicy,
  WorkflowPublishedBy,
  WorkflowNodeAttempt,
  WorkflowOperatorAnswer,
  WorkflowPersonaDirective,
  WorkflowSessionActionNode,
  WorkflowCaptureExpectation,
  WorkflowContextSnapshot,
  WorkflowDefinition,
  WorkflowDetail,
  WorkflowDiagnostic,
  WorkflowJson,
  WorkflowRun,
  WorkflowRunCriteria,
  WorkflowRunIntentAdoption,
  WorkflowRunIntentCurrency,
  WorkflowRunIntentSnapshot,
  WorkflowRunDetail,
  WorkflowBindingSummary,
  WorkflowRunSummary,
  WorkflowRunPage,
  WorkflowEventPage,
  WorkflowLlmCallPage,
  WorkflowLlmPurpose,
  WorkflowExportEnvelope,
  WorkflowStatus,
  TestEvidenceAuditAggregate,
  WorkflowSubmission,
  WorkflowSubmissionReadinessOverride,
  WorkflowSummary,
  WorkflowValidationResult,
  WorkflowVersion,
  WorkflowVersionMetadata,
  WorkflowDelivery,
  WorkflowCompletionClaim,
  WorkflowCompletionClaimResult,
  WorkflowTriggerSource,
  WorkflowInspectorGateState,
  WorkflowRunRepeatOffender,
  WorkflowAgentEvidenceLocator,
  WorkflowAgentCommandEvidenceLocator,
  WorkflowAgentTextEvidenceLocator,
  WorkflowCriterionMapping,
  WorkflowEvidenceCoverageClaim,
  WorkflowUploadEvidenceLocator,
  WorkflowRetainedEvidenceLocator,
  WorkflowStagedEvidenceList,
  WorkflowSessionEvidenceList,
  WorkflowLocalReviewMatch,
  WorkflowRunEndedReason,
} from "@shared/workflow.ts";
import {
  externalWorkflowModeIssue,
  WORKFLOW_EXTERNAL_SOURCE_KINDS,
  WORKFLOW_LIMITS,
  WORKFLOW_UNCHANGED_REPOSITORY_PHASE,
  isSessionActionNode,
  isVerdictNode,
  liveDeliveryLaunchBlock,
  manualWorkflowTriggerKey,
  normalizeWorkflowName,
  verdictAuthor,
  workflowRunGaveUp,
  workflowRunResumesItself,
  evaluateWorkflowEvidenceReadiness,
  workflowHasPendingPullRequestAction,
  selectWorkflowCoverageClaims,
  workflowEvidenceReadinessPolicyEnforces,
  sessionActionContinuationReachesOnlyEnd,
  localReviewBaseBranch,
  type WorkflowLaunchBlock,
  type WorkflowResumptionWithheldReason,
} from "@shared/workflow.ts";
import {
  isPullRequestDraftCaptureCode,
  REVIEWED_BASE_CHANGED_CODE,
  WORKFLOW_INSPECTOR_ENTRY_PHASE,
  WORKFLOW_OPERATOR_DECISION_REFRESH_PHASE,
  WORKFLOW_RUN_PHASE_STATUSES,
  workflowResumption,
  workflowPreparationRecovery,
  preparationRecoveryDue,
  withInspectorGate,
  workflowInspectorGate,
  workflowInspectorGateNeedsFreshReview,
  workflowInspectorOnlyRepair,
  workflowCaptureFailure,
  workflowCheckCleanupBlock,
  workflowResubmitRerunsWithheldChecks,
  workflowRoundLimitParkedPhase,
  workflowRunPhaseRecognized,
  type WorkflowRunPhase,
} from "@shared/workflow-lifecycle.ts";
import {
  PersonaVerdictSchema,
  WorkflowCaptureExpectationSchema,
  WorkflowContextSnapshotSchema,
  WorkflowInspectorOnlyContextSchema,
  WorkflowOperatorAnswersSchema,
  WorkflowRunDecisionSchema,
} from "@shared/protocol.ts";
import type { InspectionUpdated, InspectorComment, InspectorPr } from "@shared/types.ts";
import type { IntentAdoptionRequest, PreparedIntentAdoptions, Registry } from "../registry.ts";
import { noteKeyFor } from "../registry.ts";
import { EDITABLE_INTENT_FLAG_ID, WORKFLOW_INBOX_CARDS_FLAG_ID, WORKFLOW_CHECK_CONTROLS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import {
  changesIntentText,
  INTENT_ADOPT_ERRORS,
  runIntentCurrency,
  type IntentActor,
  type IntentSurface,
} from "@shared/intent.ts";
import { injectPrompt, type InjectResult, type PromptWriteGuard } from "../actions.ts";
import {
  confirmReservedInjection,
  recordInjection,
  releaseInjection,
  reserveInjection,
} from "../injections.ts";
import { noteDiscardedWorkflowReceipt, workflowDeliveryLedger } from "../delivery-ledgers.ts";
import { onSend } from "../delivery-binding.ts";
import { QueueManager } from "../queue.ts";
import { automaticWrapupBlock } from "../foreman/wrapup-eligibility.ts";
import { isPaused } from "@shared/pause.ts";
import { getForemanConfig } from "../foreman/config.ts";
import { getHarnessesConfig } from "../harnesses.ts";
import { foremanCompleteSupported, sdkFor, sessionMessages } from "../harness/index.ts";
import type { JobExecution } from "../llm/jobs.ts";
import type { StructuredAttemptObserver } from "../llm/structured.ts";
import { contextCallFailureCode } from "./context-call-failure.ts";
import {
  DEFAULT_REVIEW_CONCURRENCY,
  createReviewScheduler,
  type ReviewScheduler,
} from "../llm/review-scheduler.ts";
import {
  TEST_EVIDENCE_AUDIT_SCAN_LIMIT,
  evidenceReadinessEvaluatedEvent,
} from "./test-evidence-audit.ts";
import type { CheckRunDeps, CheckScheduler } from "./checks.ts";
import type { CheckAttemptRef } from "./check-runtime.ts";
import {
  captureBoundaryChanged,
  CaptureInputChanged,
  type CaptureCheckoutGuard,
  type WorkflowTranscriptPrefix,
  captureSessionBoundaryChanged,
  captureRepositoryBoundaryChanged,
  changedRepositoryInput,
  type RepositoryInputs,
  verifyCaptureTranscript,
  captureTranscriptFileChanged,
  terminalCaptureObservation,
  captureStableWorkflowContext,
  discardWorkflowCandidate,
  compactWorkflowContext,
  classifyWorkflowCriterionFulfillment,
  reconcileWorkflowCoverage,
  type WorkflowCompactionDeps,
  probeMatchesEvidence,
  probeMatchesRepositoryContent,
  confirmedTerminalWorkflowTurn,
  countMatchingUserTurnsBetween,
  countMatchingUserTurnsStepAsync,
  inspectSdkWorkflowTurn,
  inspectSdkWorkflowTurnAsync,
  type InspectSdkWorkflowTurnOptions,
  terminalSubmissionBoundary,
  boundedFeedback,
  readWorkflowContextRaw,
  readWorkflowIntentSnapshot,
  readWorkflowEvidenceProbe,
  type WorkflowEvidenceProbe,
  readWorkflowRepositoryHead,
  readWorkflowRepositoryId,
  workflowCheckoutPath,
  workflowContextFingerprint,
  workflowIntentFingerprint,
  workflowRepositoryFingerprint,
  reuseWorkflowContextCriteria,
  fallbackWorkflowContext,
  workflowRunCriteriaFrom,
  type WorkflowCriteriaSource,
} from "./context.ts";
import {
  WorkflowEngine,
  latestNodeAttempts,
  sessionActionCompleteEdges,
  type WorkflowEngineOptions,
} from "./engine.ts";
import {
  acknowledgesUnchangedCheckout,
  completionWatchesPullRequests,
  sessionActionAdapter,
  type SessionActionAdoptedPullRequest,
  type SessionActionRepositoryFacts,
  type SessionActionCaptureFacts,
} from "./session-action-adapters.ts";
import { FULL_SHA, InvalidCapturedCommit, capturedHead, matchesCapturedHead, resolveCapturedCommit, resolveCommitTree } from "./commit-id.ts";
import { captureWorktreeTree } from "../git/worktree-tree.ts";
import { deliveredCiAction, duplicatePublicationProof } from "./duplicate-publication.ts";
import { acceptedInspectorRepair, inspectorRepairTriggerKey, type AcceptedInspectorRepair } from "./inspector-repair-proof.ts";
import {
  CAPTURE_RESUMABLE_PHASES,
  externalOwnsReview,
  externalSourceKey,
  type EnsureExternalBindingInput,
  type ExternalBindingEligibility,
  type ExternalBindingResult,
  type SubmitExternalInput,
} from "./external-binding.ts";
import {
  WorkflowStore,
  WorkflowRunLifecycleError,
  WORKFLOW_RETENTION_BATCH_SIZE,
  type RunCursor,
  type ForemanCompletionStoreInput,
  type WorkflowDeleteWrite,
  type WorkflowPublishWrite,
  type WorkflowRetentionResult,
  type ShippingGate,
  type WorkflowResumptionFailureStreak,
  type WorkflowRunMetadata,
  type WorkflowStoreWrite,
} from "./store.ts";
import { storableRunIntent, workflowJson } from "./store.ts";
import {
  REVIEW_REQUIRED,
  canGrantRepairBudget,
  infrastructureRecoveryAvailable,
  inspectorRecoveryCanRecheck,
  supportsRepositoryCaptureRetry,
  repositoryCaptureRetryAvailable,
} from "./recovery.ts";
import { TOUR_DEMO_RUN_ID, seedWorkflowsTourDemoRun } from "./tour-demo-run.ts";
import { getWorkflowPolicy, getWorkflowRetentionForSweep } from "./config.ts";
import {
  hasObsoletePublicationInstructions,
  renderInspectorFeedback,
  renderPrHandoff,
  renderSessionAction,
  renderParkedRepairReminder,
  renderUnchangedEvidenceNudge,
  renderWorkflowFeedback,
  renderEvidenceReadinessPacket,
  renderEvidenceCaptureRepairPacket,
} from "./feedback.ts";
import { findingFingerprintAudit } from "./finding-audit.ts";
import { repeatOffenders } from "./repeat-offender.ts";
import {
  getInspectorPr,
  updateInspectorPr,
  getInspectorPrForTarget,
  getQueueRow,
  loadInspectorComments,
  upsertInspectorComment,
  loadAdoptedInspectorPrsSince,
  loadInspectorInspection,
  loadWorkflowOperatorAnswers,
  loadSessionIntentChanges,
  workflowDecisionRecordingOrder,
  newestOpenInspectorPr,
  primaryRepoPrForTask,
  sessionGoalSteeringCovers,
  workEpisodeRepoPr,
  taskReposFor,
  workCycleFor,
} from "../db.ts";
import { liveInspectorGrants, localInspectorDenial } from "./local-inspector.ts";
import { getInspectorConfig } from "../inspector/config.ts";
import { type MergedCiWitness, parsePrUrl, readInspectorBranchActivity, recheckInspectorRecoveryTip } from "../inspector/github.ts";
import { inspectorPosture, inspectorRetryTarget } from "@shared/inspector.ts";
import { resolveWorkflowRetention, WORKFLOW_RETENTION_INTERVAL_MS } from "./retention.ts";
import { matchPastJudgeSpend } from "./past-judge-spend.ts";
import { RepositoryCaptureSpaceError, WorkflowRepositoryArtifactService } from "./repository-artifact/service.ts";
import { RepositoryCaptureChanged } from "./repository-artifact/format.ts";
import { workflowErrorCode, workflowLog } from "./log.ts";
import { configuredKindDefaults, kindDefaultRule, type KindDefaultRefusal, type KindDefaultsOf } from "./authoring-rules.ts";
import { afterCommit } from "./post-commit.ts";
import { WorkflowCommandArtifactService } from "./command-artifacts.ts";
import { asGitHubComponent, transientRetryAt } from "../github/quota.ts";
import { resolveStackDiffBase, StackDiffBaseError } from "../stacking/diff-base.ts";
import {
  captureSubmissionImages,
  captureSubmissionTextArtifacts,
  inheritSubmissionEvidence,
  reconcileWorkflowEvidenceFiles,
  stageAgentWorkflowEvidence,
  continuationFileBytesMatch,
  continuationFileStatus,
  stageUploadedWorkflowEvidenceSync,
  stageRetainedWorkflowEvidence,
  WorkflowImageEvidenceError,
  workflowEvidenceOrphanCount,
} from "./images.ts";
import {
  requiredSkillCommand,
  type RequiredSkillCommand,
} from "../skills/invoke.ts";

/** Bound the caller's idempotency key while scoping it to the run that owns the decision. */
function evidenceReadinessOverrideRequestKey(runId: string, requestId: string): string {
  return `readiness-override:${createHash("sha256")
    .update(runId)
    .update("\0")
    .update(requestId)
    .digest("hex")}`;
}

export type WorkflowMutation =
  | { ok: true; workflow: WorkflowDefinition; summary: WorkflowSummary }
  | Exclude<WorkflowStoreWrite, { ok: true }>
  | WorkflowKindDefaultRefusal
  | { ok: false; reason: "engine_off"; current: null };

/**
 * Archive or delete refused because the workflow is a task kind's dispatch default
 * (`kindDefaultRule`). The route turns it back into the sentence it has always returned.
 */
export type WorkflowKindDefaultRefusal = KindDefaultRefusal & { ok: false; current: WorkflowDefinition };

/** Evidence eligibility is a fact of the immutable version already in hand. */
export function versionSupportsWorkflowEvidence(version: WorkflowVersion): boolean {
  return version.graph.nodes.some((node) => node.kind === "persona");
}

/** Success carries only the id: there is no row left to summarize. */
export type WorkflowDeleteMutation =
  | { ok: true; id: string }
  | Exclude<WorkflowDeleteWrite, { ok: true }>
  | WorkflowKindDefaultRefusal;

export type WorkflowPublishMutation =
  | {
      ok: true;
      workflow: WorkflowDefinition;
      summary: WorkflowSummary;
      version: WorkflowVersion;
      idempotent: boolean;
    }
  | Exclude<WorkflowPublishWrite, { ok: true }>;

export type WorkflowValidationMutation =
  | ({ ok: true; workflow: WorkflowDefinition } & WorkflowValidationResult)
  | {
      ok: false;
      reason: "not_found" | "revision_conflict";
      current: WorkflowDefinition | null;
    };

type WorkflowRuntimeRefusal = Extract<WorkflowRuntimeMutation<never>, { ok: false }>;

export interface WorkflowSubmitResult {
  run: WorkflowRun;
  submission: WorkflowSubmission;
}

/**
 * One durable run waiting to capture, and the binding whose repository it reviews.
 *
 * A trigger produces a LIST of these - one per repository the turn changed - and every one is
 * an ordinary single-repository run. The binding rides along because capture needs it and
 * because it is the only thing that says which checkout this run is about.
 */
interface PreparedWorkflowRun extends WorkflowSubmitResult {
  binding: WorkflowBinding;
  /**
   * The evidence fingerprint the previous round captured, when this run is a repair rather
   * than a first submission.
   *
   * Carried rather than dropped because it is what makes an unchanged snapshot refusable: a
   * sibling repository resubmitted at the completion boundary has a previous round, and a
   * capture that forgot it would accept the same evidence again and spend a repair round
   * proving nothing. Absent for every initial submission, which is what the manual fan-out
   * produces.
   */
  previousFingerprint?: string;
}

/**
 * Task shaping's after-work prompt (`src/server/shaping/after-work.ts`), told when the after-work
 * step starts and when a completion claim finds no binding. Each call is once per launch on its
 * side, and never throws.
 */
export interface WorkflowAfterWorkSkills {
  prompt(sessionId: string, options?: { hold?: boolean }): unknown;
}

export interface WorkflowManagerOptions {
  publishOutbox?: PublishOutbox;
  /** Where the hidden recovery note is queued, bound lazily because the outbox is built first. */
  recoveryNoteOutbox?: () => RecoveryNoteOutbox | null;
  /** The review manager, for withdrawing a recovery question once the run has moved on. */
  recoveryReviews?: () => ReviewManager | null;
  /** Foreman's CI preference, read only when preparing a new PR action packet. */
  trackCiFailures?: () => boolean;
  /** Routed after-work skills, prompted when a submission is activated or a claim finds no binding. */
  afterWorkSkills?: WorkflowAfterWorkSkills;
  engine?: WorkflowEngineOptions;
  /** Override async SDK settlement scan bounds (used by focused ceiling regressions). */
  sdkAsyncSettlementOptions?: InspectSdkWorkflowTurnOptions;
  readContextRaw?: typeof readWorkflowContextRaw;
  /**
   * The intent freeze, injectable for the same reason `readContextRaw` is: it reads the
   * session Goal and the on-disk transcript, and a test that wants to state what a run was
   * asked for should not have to arrange both.
   */
  readIntentSnapshot?: typeof readWorkflowIntentSnapshot;
  boundaryChanged?: typeof captureBoundaryChanged;
  /**
   * The resumption observer's cheap "has anything moved?" read. The same seam as
   * `readContextRaw`, and for the same reason: it shells out to git in the session's
   * checkout, and a workflow test must be able to drive the observer without one.
   */
  readEvidenceProbe?: typeof readWorkflowEvidenceProbe;
  publicationCheckoutRevision?: typeof publicationCheckoutRevision;
  captureCheckoutRevision?: typeof captureCheckoutRevision;
  /**
   * The three reads a completion adapter's proof is built from, injectable for the reason
   * every seam above is: two of them shell out to git in the session's checkout and the third
   * reads the Inspector's ledger, and a workflow test must be able to state a repository, a
   * pull request and a resolved commit rather than arrange one on disk and on GitHub.
   *
   * `resolveCommit` is the same seam `CheckRuntimeDeps` already carries, for the same reason:
   * turning a captured abbreviation into a full object id is a question about a real object
   * database, and the proof it feeds has to be provable without one.
   */
  readRepositoryHead?: typeof readWorkflowRepositoryHead;
  readUnchangedRepository?: typeof readUnchangedRepository;
  /**
   * An agent setup task's Pull Request stage checks (`docs/repo-setup.md`): the pre-push check
   * and the draft read. Seams because both shell out to git and `gh`.
   */
  repoSetupPrePush?: typeof repoSetupPrePushProblem;
  repoSetupPrIsDraft?: typeof repoSetupPrIsDraft;
  repoSetupReachedDefault?: typeof repoSetupReachedDefault;
  readRepositoryId?: typeof readWorkflowRepositoryId;
  adoptedPullRequests?: () => readonly SessionActionAdoptedPullRequest[];
  resolveCommit?: (repoRoot: string, headSha: string) => Promise<string>;
  resolveCommitTree?: (repoRoot: string, commitOid: string) => Promise<string>;
  /**
   * The checkout's HEAD and published tree with retained local artifacts set aside, for a
   * completed run whose terminal content is an Inspector-only repair with no snapshot of its
   * own. A seam for the same reason as `resolveCommitTree`: it shells out to git.
   */
  readPublishedCheckout?: typeof captureWorktreeTree;
  /**
   * Read one adopted pull request from GitHub now and signal what it said, the way a sweep
   * observation is signalled. The daemon wires `reobserveInspectorPr`; a seam rather than an
   * import because it shells out to `gh` and lives with the Inspector worker.
   *
   * Recovery rechecks and session return for prepared Inspector feedback call it so recovery
   * can use current remote facts instead of relying on a cached ledger observation.
   */
  reobservePullRequest?: (
    prKey: string,
  ) => Promise<{ ok: true; state: "OPEN" | "CLOSED" | "MERGED"; mergedCiWitness?: MergedCiWitness; reviewHold?: boolean } | { ok: false; error: string }>;
  /**
   * Read fresh GitHub PR, branch push activity, and per-commit check evidence for Option 2
   * post-review repair attribution. Injectable so workflow tests can drive the gate without
   * spawning `gh`.
   */
  readPostReviewRepairEvidence?: typeof readPostReviewRepairEvidence;
  /** Resolve a checkout's GitHub origin repository (`owner/repo`). Injectable for workflow tests. */
  resolveGitHubOrigin?: typeof checkoutGitHubOrigin;
  /** Bound on the completion claim's publication readback. See `PUBLICATION_READBACK_TIMEOUT_MS`. */
  publicationReadbackTimeoutMs?: number;
  reconcileContext?: WorkflowCompactionDeps["reconcile"];
  compactContext?: typeof compactWorkflowContext;
  classifyCriterionFulfillment?: NonNullable<Parameters<typeof classifyWorkflowCriterionFulfillment>[1]>["execute"];
  queueManager?: QueueManager;
  inject?: typeof injectPrompt;
  /** The authorship sink's older name, still honoured. See `confirmInjection`. */
  recordInjection?: typeof recordInjection;
  confirmReservedInjection?: typeof confirmReservedInjection;
  /**
   * The daemon's shared review budget, spent by Persona attempts and context compaction
   * alike. Constructed here only so a test or a second embedder still gets a real ceiling.
   */
  reviewScheduler?: ReviewScheduler;
  /**
   * The daemon's ceiling on check commands, which is a DIFFERENT budget from the review one
   * and must stay that way: a three-minute test suite spending a review slot would starve
   * the Persona reviews that budget exists to pace. Unlike `reviewScheduler` this one has a
   * single spender, so it is passed straight through rather than held here.
   */
  checkScheduler?: CheckScheduler;
  commandArtifacts?: WorkflowCommandArtifactService;
  /**
   * The execution runtime a Check node reaches, bound per attempt.
   *
   * Beside `checkScheduler` because they are the two halves of the same wiring and the daemon
   * hands over both at once: one paces check commands, the other is what makes there be a
   * command to pace. Absent, every configured check reports `unavailable` and passes with a
   * note - the shipped behaviour of a build with no runtime.
   */
  checkDeps?: (attempt: CheckAttemptRef) => CheckRunDeps;
  /**
   * Contract R, forwarded beside the runtime that creates the leases it asks about.
   *
   * Separate from `checkDeps` because it is consulted on a path the executor never reaches -
   * the moment the engine decides whether to create a retry - and injecting one without the
   * other would be a runtime that leases trees nothing gates a second lease against.
   */
  unresolvedCheckLease?: (submissionId: string, nodeId: string) => boolean;
  /** Forwarded with it: what a person must do before that lease can settle, if anything. */
  checkCleanupAttention?: (submissionId: string, nodeId: string) => string | null;
  /**
   * Whether an external orchestrator may claim this session right now.
   *
   * Injected rather than imported: the owner of that answer is the orchestrator holding the
   * session, and a Workflow module that reached into its store to ask would be exactly the
   * dependency this boundary exists to prevent. Returns one sentence for a human, or null.
   */
  externalBindingEligibility?: ExternalBindingEligibility;
  /**
   * Whether a session may acquire a NORMAL (manual) Workflow binding right now.
   *
   * The same narrow guard as `externalBindingEligibility`, applied to the manual bind path: an
   * active ensemble member session is refused here so an operator cannot bind it out from under the
   * finalization that will read it. Backed by the ensemble manager and injected as a bare
   * `(sessionId) => reason | null`, so this module never imports the ensemble store. Absent means
   * "no orchestrator to consult" and every session is eligible, which is the pre-Phase-6 behaviour.
   */
  canBindSessionToWorkflow?: (sessionId: string) => string | null;
  /**
   * Whether another workflow engine already owns this conversation (`noteKey`).
   * Refuses V1 manual bindings, ensemble bindings, and reattachments on that conversation.
   */
  otherEngineOwnsConversation?: (noteKey: string) => boolean;
  /**
   * Which task kinds' dispatch default names a workflow, for the rule that refuses archiving or
   * deleting one (`kindDefaultRule`). Defaults to the daemon's configured dispatch defaults.
   */
  kindDefaults?: KindDefaultsOf;
  retentionIntervalMs?: number;
  runRetention?: (sweep: ReturnType<typeof resolveWorkflowRetention>) => WorkflowRetentionResult;
  /** Required-skill resolver; injectable so workflow tests never touch global skill dirs. */
  requireSkill?: (session: Session, id: string) => RequiredSkillCommand;
  /** How often the resumption observer looks. Injectable so a test can drive `sweepResumptions` itself. */
  resumptionIntervalMs?: number;
  /**
   * How long the bound session must have been idle before a parked round resumes.
   *
   * The daemon passes its OWN window rather than reading Foreman's config: this observer runs
   * in the daemon, the Foreman runs in its own process, and one subsystem reaching into the
   * other's environment variable to answer a question it owns is how they end up disagreeing.
   * `settledIdle` itself is the one shared predicate (`@shared/session.ts`).
   */
  resumptionSettleMs?: number;
  /**
   * How long a delivered session action tolerates its bound session being missing or `exited`
   * before it blocks as `session_lost`. Injectable so a test need not wait out the real window.
   */
  sessionActionSessionGraceMs?: number;
  /**
   * How long a parked round with a delivered packet and an untouched repository may sit
   * before the session is reminded once. Injectable so a test need not wait it out.
   */
  parkedReminderMs?: number;
}

/**
 * How often the resumption observer looks, and how settled a session must be before it acts.
 *
 * Both are plain constants rather than environment variables on purpose: the sweep is two git
 * commands per parked run and the settle window is a property of how a TUI reports idleness,
 * not something an operator tunes per machine. The interval is short relative to the settle
 * window, so the first tick after a session settles is the one that acts.
 */
const RESUMPTION_PUBLICATIONS_PER_TURN = 4;
const RESUMPTION_FAILURE_KEYS_PER_TURN = 256;
const WORKFLOW_RESUMPTION_INTERVAL_MS = 15_000;
const WORKFLOW_RESUMPTION_SETTLE_MS = 10_000;

/**
 * How long a Foreman claim waits for one on-demand GitHub read of a completed publication.
 *
 * The Pull Request action completes on adoption and keeps the head the ledger held then. The
 * poller reads GitHub every ninety seconds, so an idle claimed seconds after End routinely
 * finds that head missing or still the previous push. One bounded read replaces it; an
 * unanswered read leaves the head unproven and the claim earns a fresh review.
 */
const PUBLICATION_READBACK_TIMEOUT_MS = 10_000;
const FULL_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A published head proved by the adoption ledger rather than by the action's own record. */
interface PublicationReadback {
  prKey: string;
  headSha: string;
  /** The proving observation's time, never earlier than the Pull Request action's own reading. */
  observedAt: number;
  branch: string;
  sessionId: string;
  repoRoot: string;
}

/**
 * How long a delivered session action waits for its bound session to come back before it
 * blocks as `session_lost`.
 *
 * A daemon restart or an update leaves the session `exited` or not yet restored for a while:
 * SDK sessions are restored one after another, and an operator resumes a stopped one by hand.
 * The report that set this saw the session back about two minutes after the restart, by which
 * point the action had already blocked on its first sample. Ten minutes covers a restart and a
 * prompt resume, and is short enough that a session that really is gone still says so while
 * someone is watching.
 */
const WORKFLOW_SESSION_ACTION_SESSION_GRACE_MS = 10 * 60_000;
const SESSION_ACTION_DECISIONS_STALE = "session_action_operator_decisions_stale";
/** The write guard's answer once the runtime is stopping: an interruption, never a refusal. */
const WORKFLOW_RUNTIME_STOPPING = "workflow_runtime_stopping";

/**
 * The recovery half of a recoverable `session_lost` block's stored detail.
 *
 * Stored, so it outlives the state it was written in: the attempt, its error and the
 * `session_action_blocked` event keep it after the binding is orphaned, when neither the
 * automatic re-check nor Retry applies any more. So the promise is conditioned on the binding
 * and names the detached path, which keeps the sentence true in both states rather than
 * rewriting history when the binding goes.
 */
const SESSION_LOST_RECOVERY = "No repair round was spent. While the workflow is still bound to "
  + "this session, the action is checked again automatically when the session is running, and "
  + "Retry checks it again by hand. If the workflow has been detached from the session, reattach "
  + "it for the same unfinished task or work unit and submit a fresh review, or cancel the run.";

/**
 * How long a repair round may sit parked, packet delivered and repository untouched, before
 * the session is reminded about it once.
 *
 * Well above any plausible repair, and deliberately so. The observer withholding a round is
 * the NORMAL state for as long as an agent is thinking, reading, or running a test suite,
 * and a reminder that arrives during ordinary work is an interruption that makes the agent
 * worse at the thing it was already doing. Forty-five minutes is longer than every
 * successful repair in the ledger this was measured against and far shorter than the
 * multi-hour silences that produced no repair at all.
 */
const WORKFLOW_PARKED_REMINDER_MS = 45 * 60_000;

/**
 * How many consecutive unchanged-evidence refusals get a nudge before the run blocks.
 *
 * Read as a comparison: the run blocks when the count EXCEEDS this, so refusals 1 and 2 each
 * produce a packet and the third blocks. Two is not arbitrary - the first nudge covers a
 * session that genuinely lost the packet to a compaction, and the second covers a session that
 * read it and misjudged what "changed" means. A session that has ignored two explicit,
 * escalating packets is not going to be fixed by a third, and each one costs a real terminal
 * write into somebody's pane. Reaching the bound is a visible `blocked` state a human resolves,
 * which is the safety property, not a limitation to route around.
 */
const UNCHANGED_EVIDENCE_NUDGE_LIMIT = 2;

/** One terminal set, shared with the store's recovery query (`recoverableWaitingSubmissions`). */
function runIsTerminal(run: Pick<WorkflowRun, "status">): boolean {
  return (WORKFLOW_RUN_TERMINAL_STATUSES as readonly string[]).includes(run.status);
}

/**
 * Whether a GitHub Inspector signal's PR state is positive evidence the pull request closed.
 *
 * Null is NOT that evidence. It is what every signal that observed nothing carries: a GitHub
 * read that failed or was rate limited, an Inspector settings save, and an adoption, which
 * all wake the gate without having read GitHub.
 */
function inspectorStateSaysClosed(observedState: InspectionUpdated["observedState"]): boolean {
  return observedState === "CLOSED" || observedState === "MERGED";
}

type VerifiedPublication = Extract<PullRequestReadbackResult, { kind: "verified" }>;

/** A branch change needs both the live PR and the durable Inspector observation.
 * A poll racing either read must leave the old proof intact for the next sweep. */
function checkInspectorBaseChange(state: WorkflowInspectorGateState, ledger: InspectorPr,
  mismatch: string | undefined, publication?: VerifiedPublication | null): void {
  const pinned = state.postReviewRepair?.verifiedBaseRef;
  if (!mismatch || pinned === mismatch || ledger.baseRefName !== mismatch
    || (publication?.baseRefName && publication.baseRefName !== mismatch)) return;
  // GitHub can move an unpinned child before the parent's own ledger row catches
  // up. Retry the intended-base read. This does not approve the new diff.
  const seen = ledger.stack?.observation;
  if (!pinned && seen?.parentState === "MERGED" && seen.parentUrl === ledger.stack?.parentPrUrl
    && !seen.parentMergedInto && seen.defaultBranch === mismatch && seen.childHeadSha === state.observedHeadSha) return;
  const current = getInspectorPr(ledger.key);
  if (current?.state === "open" && current.baseRefName === mismatch
    && current.observedHeadSha === state.observedHeadSha) throw new ReviewedPullRequestBaseChanged();
}

/** A same-head clean review can predate a stack retarget. Require the reviewed
 * diff on both the initial observation and the final ledger read. */
function stackReviewPending(ledger: InspectorPr, base: { baseRefName?: string | null; baseSha?: string | null } | null): boolean {
  if (!ledger.stack) return false;
  const branch = base?.baseRefName ?? ledger.baseRefName;
  return !branch || ledger.reviewedBaseRef !== branch || !ledger.reviewedBaseSha
    || Boolean(base?.baseSha && base.baseSha !== ledger.reviewedBaseSha);
}

/** Only the recorded move from this child's current merged parent to the default is authorized. */
function mergedStackBase(ledger: InspectorPr, from: string, head: string): string | null {
  const stack = ledger.stack;
  const seen = stack?.observation;
  if (!stack || !seen || !seen.defaultBranch || from === seen.defaultBranch
    || seen.parentUrl !== stack.parentPrUrl || seen.parentState !== "MERGED" || seen.parentHeadRefName !== from
    || seen.parentMergedInto || seen.parentUnreadSince != null || seen.retargetError !== null
    || seen.childState !== "OPEN" || seen.childHeadSha !== head || ledger.observedHeadSha !== head
    || seen.baseRefName !== seen.defaultBranch || ledger.baseRefName !== seen.defaultBranch
    || (ledger.observedDefaultBranch && ledger.observedDefaultBranch !== seen.defaultBranch)
    || stack.note !== `base moved from ${from} to ${seen.defaultBranch}`) return null;
  return seen.defaultBranch;
}

type ObservedGateCandidate = { url: string; key: string; observedAt: number | null; resolved: boolean };

/** Only PR observations date a close or reopen. Equal or unorderable conflicting reads keep the hold. */
function observedPrIsResolved(state: string | null, at: number | null, ledger: InspectorPr | null): boolean {
  if (state === "merged" || ledger?.observedState === "MERGED" || ledger?.mergedAt != null) return true;
  const closed = state === "closed";
  if (!ledger || (!ledger.observedState && ledger.state === "closed")) return closed;
  const inspectorClosed = ledger.observedState === "CLOSED";
  if (state !== "open" && !closed) return inspectorClosed;
  if (closed === inspectorClosed) return closed;
  // An adoption witnesses an open PR. Generic ledger updates (including review bookkeeping)
  // cannot date a close. Compare a poll's state only with the timestamp of that poll.
  const inspectorAt = ledger.observedState ? ledger.observedAt : ledger.adoptedAt;
  if (at === null || inspectorAt === null || at === inspectorAt) return false;
  return at > inspectorAt ? closed : inspectorClosed;
}

/** A grant authorizes another round. Only a positive read can supply its head. */
function grantedHeadObservation(
  state: WorkflowInspectorGateState,
  signal: InspectionUpdated | null,
): InspectionUpdated | null {
  const boundary = state.grantObservation;
  if (!boundary || !state.prKey) return null;
  const ledger = loadInspectorInspection(state.prKey);
  if (!ledger) return null;
  const incoming = signal?.prKey === state.prKey && signal.ledger.key === state.prKey
    && signal.observedState !== null && signal.observedAt >= boundary.requestedAt ? signal : null;
  // Use the latest durable review and publication facts even for a queued notification.
  const { observedAt, observedState, observedHeadSha } = ledger;
  // Compare timestamps first. A failed durable read supersedes older or tied notifications.
  const useDurable = observedAt !== null && (!incoming || observedAt >= incoming.observedAt);
  const current = useDurable
    ? { prKey: ledger.key, observedAt, observedState, observedHeadSha, ledger }
    : incoming && { ...incoming, ledger };
  if (!current || current.observedState == null
      // Only legacy recovery separately verifies the receipt's head on GitHub.
      // A poll started in the grant's millisecond may have preceded the grant.
      || (!boundary.verifiedHeadSha && current.observedAt <= boundary.requestedAt)
      || current.observedAt < boundary.minimumObservedAt || current.observedAt < state.enteredAt
      || current.observedAt < (state.lastObservedAt ?? 0)
      || (current.observedState === "OPEN" && !current.observedHeadSha)) return null;
  if (!useDurable && current.observedAt === state.lastObservedAt
      && (current.observedHeadSha !== state.observedHeadSha
        || inspectorStateSaysClosed(current.observedState) !== (state.waitReason === "pr_closed"))) return null;
  return current;
}

/**
 * Whether the pull request is positively seen open: a signal that read GitHub decides, and a
 * signal that read nothing falls back to the ledger's last recorded read.
 *
 * The ledger must also still be open. The Inspector retires a row the moment it reads the
 * pull request closed or merged, and stops polling it, so an open row means the last read
 * GitHub actually answered did not say closed.
 */
function inspectorPrSeenOpen(
  ledger: Pick<InspectorPr, "state" | "observedState">,
  signalState: InspectionUpdated["observedState"],
): boolean {
  return ledger.state === "open" && (signalState ?? ledger.observedState) === "OPEN";
}

/**
 * Whether the gate's own pinned pull request is retired on positive evidence that it finished.
 *
 * Retirement is the end of polling: the sweep reads only open rows, so a row it retired on a
 * GitHub read that said closed or merged - or that Shipping retired after merging it itself - is
 * never read again and no ordinary observation of it will ever arrive. A gate that entered after
 * that retirement, or lost the signal of it to a restart, would otherwise wait for a fresh
 * observation with no source for one.
 *
 * Only that exact row counts: same key and URL as the gate pinned, retired, and retired because
 * GitHub or a Mission Control merge said it finished. A retired row whose last recorded read did
 * not say so proves nothing and leaves the gate where it was.
 */
function inspectorPrRetiredClosed(
  ledger: Pick<InspectorPr, "key" | "url" | "state" | "observedState" | "mergedAt"> | null,
  state: Pick<WorkflowInspectorGateState, "prKey" | "prUrl">,
): boolean {
  return ledger !== null && state.prKey !== null && ledger.key === state.prKey
    && (state.prUrl === null || ledger.url === state.prUrl)
    && ledger.state === "closed"
    && (inspectorStateSaysClosed(ledger.observedState) || ledger.mergedAt !== null);
}

function captureInterruption(run: WorkflowRunMetadata) {
  return run.currentPhase === "capture_interrupted"
    ? workflowCaptureFailure({ status: run.status, phase: run.currentPhase, gateState: run.gateState })
    : null;
}

/** Which reservations have their own readiness observer, independent of startup recovery? */
function readinessCaptureKind(submission: Pick<WorkflowSubmission, "segment" | "triggerSource" | "refinementReason">) {
  if (submission.triggerSource !== "session" && submission.triggerSource !== "manual") return null;
  if (submission.segment === 0 && submission.refinementReason === null) return "mapping";
  const reason = submission.refinementReason;
  if (submission.triggerSource === "session" && (reason === "evidence_capture_repair" || reason === "evidence_recovery"
    || reason === "pull_request_draft_preflight" || reason === "pull_request_draft_capture")) return "repair";
  return null;
}

const MANUAL_CAPTURE_RESUMABLE_PHASES = ["image_evidence_capture", "capture_interrupted"] as const;

/** Preview remains pinned across decision refreshes. Live hands repairs to the ordinary workflow. */
function externallySourced(run: WorkflowRun): boolean {
  return (WORKFLOW_EXTERNAL_SOURCE_KINDS as readonly string[]).includes(run.triggerSource);
}

/**
 * Consecutive identical failures after which the sweep stops retrying a parked round and
 * blocks the run. Eight sweeps at the default 15-second interval is about two minutes: long
 * enough for a transient failure (a busy database, a slow git read) to clear by itself, short
 * enough that a persistent one is in front of an operator instead of retrying for days.
 */
const RESUMPTION_FAILURE_BLOCK_AFTER = 8;

/**
 * Consecutive failures of ANY reason after which the sweep blocks a parked round, however much
 * their messages differ. The identical-failure rule above cannot see a failure whose message
 * carries a timestamp, a PID, a temp path or a SHA: every attempt reads as a new reason, so its
 * count never climbs. Thirty-two sweeps is about eight minutes of
 * nothing but failures - four times the identical threshold, so a run that only flaps between
 * distinct errors for a while is not blocked by a coincidence of reasons.
 */
const RESUMPTION_FAILURE_BLOCK_AFTER_ANY = 32;

/**
 * Consecutive failures through which every change of reason is written to the Timeline. Past
 * it, a reason that has not repeated is recorded only at powers of two, so a failure whose
 * message changes on every attempt adds a bounded number of entries rather than one per sweep.
 */
const RESUMPTION_FAILURE_EVENTS_UNCAPPED = 8;

/**
 * Consecutive failures through which a changed reason is still written once it repeats. Past it,
 * changed reasons are sampled only at powers of two. Without this, reasons that change in pairs
 * would each repeat once and add an entry every two failures - forever on the evidence-readiness
 * branch, which never blocks. A parked run is blocked by the 32nd failure anyway.
 */
const RESUMPTION_FAILURE_EVENTS_ON_REPEAT_UNTIL = 32;

/** What one resumption attempt carries into `recordResumptionFailure`. */
interface ResumptionAttempt {
  /** The streak this attempt continues, or null when there is none. */
  prior: WorkflowResumptionFailureStreak | null;
  /** The submission the attempt read before its first await: the one a failure is charged to. */
  attempted: Pick<WorkflowSubmission, "id" | "round"> | null;
  /**
   * The parked phase the attempt observed. A block is written only while the run is still in
   * it, so a transition that lands mid-attempt (a reattachment, say) is never overwritten.
   */
  observedPhase: string | null;
}

/** 1, 2, 4, 8, ...: the points at which a repeating failure is logged or sampled. */
function isPowerOfTwo(n: number): boolean {
  return n > 0 && (n & (n - 1)) === 0;
}

const RESUMPTION_FAILURE_MESSAGE_LIMIT = 1_000;

/**
 * The failure's own text, exactly as thrown: the one place it is read.
 *
 * Both the displayed reason (`resumptionFailureLine`) and the identity
 * (`resumptionFailureFingerprint`) start here, so a change to what counts as the message -
 * consulting `cause`, say - reaches both or neither.
 */
function resumptionFailureRaw(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  try {
    return String(error);
  } catch {
    // A null-prototype object, or one whose toString throws: no text to read, and converting
    // it must not abort the sweep that caught it.
    return "unknown";
  }
}

function resumptionFailureMessage(error: unknown): string {
  const line = resumptionFailureLine(error);
  return line.length > RESUMPTION_FAILURE_MESSAGE_LIMIT
    ? `${line.slice(0, RESUMPTION_FAILURE_MESSAGE_LIMIT - 1)}…`
    : line;
}

/**
 * The whole failure as one line, not yet bounded: the input to the displayed reason
 * (`resumptionFailureMessage`). Not the fingerprint's input, which hashes the raw text so two
 * messages that only fold alike here still count as different failures.
 */
function resumptionFailureLine(error: unknown): string {
  // oxlint-disable-next-line eslint/no-control-regex -- A run event is one line; control bytes break it.
  return resumptionFailureRaw(error).replace(/[\u0000-\u001f\u007f]+/g, " ").trim() || "unknown";
}

/**
 * What makes two resumption failures "the same": the code and the ORIGINAL message, byte for
 * byte.
 *
 * Not the text a run event stores, which is bounded and has its control bytes folded to
 * spaces for display. Two messages that differ only past the bound, or only in a line break
 * where the other has a space, read alike there; counting toward the block on that text would
 * treat distinct failures as one repeated failure and block a run the operator only wanted
 * blocked for a repeat.
 */
function resumptionFailureFingerprint(code: string, error: unknown): string {
  return createHash("sha256")
    .update(`${code}\u0000${resumptionFailureRaw(error)}`)
    .digest("hex")
    .slice(0, 32);
}

const EXPIRED_MANUAL_SUBMISSION = {
  ok: false, reason: "conflict", message: "This request was already accepted and its workflow history has expired.",
} as const;

const EXTERNAL_PIN_CONFLICT = "This external result already pinned a different commit; a new artifact needs its own result id";

const EXTERNAL_SESSION_UNAVAILABLE = {
  ok: false,
  reason: "session_unavailable",
  message: "Reconnect the winning session and retry the workflow handoff.",
} as const;

const EXTERNAL_TRANSFER_HOLD = {
  ok: false, reason: "conflict", message: TRANSFER_HOLD_REASON,
} as const;

const STALE_STAGE_EXCEPTION = { ok: false, reason: "conflict",
  message: "The workflow moved since this exception was offered. Refresh the run to see its current recovery moves." } as const;

const EXTERNAL_ARTIFACT_MISMATCH = {
  ok: false,
  reason: "artifact_mismatch",
  message: "The session is not at the expected commit with a clean working tree. Restore the exact artifact and submit the same result again.",
} as const;

const EXTERNAL_MANUAL_ROUND_REFUSAL =
  "This run reviews one exact external result, so its evidence cannot be re-captured from "
  + "the session's current state. The source that started it must submit again.";

/** The exact facts that refused an externally sourced capture, or null when it may proceed. */
type CaptureExpectationMismatch = {
  expectedHeadSha: string;
  headSha: string | null;
  headMatches: boolean;
  workingTreeDirty: boolean;
  requireCleanWorktree: true;
};

function expectationMismatch(
  expectation: WorkflowCaptureExpectation,
  context: WorkflowContextSnapshot,
): CaptureExpectationMismatch | null {
  const headSha = capturedHead(context.evidence);
  const workingTreeDirty = context.evidence.workingTreeDirty;
  const headMatches = headSha === expectation.expectedHeadSha;
  if (headMatches && !(expectation.requireCleanWorktree && workingTreeDirty)) return null;
  return {
    expectedHeadSha: expectation.expectedHeadSha,
    headSha,
    headMatches,
    workingTreeDirty,
    requireCleanWorktree: expectation.requireCleanWorktree,
  };
}

interface PendingInspectorRecoveryCheck {
  requestId: string;
  observation: InspectionUpdated | null;
}

/** Definition/runtime policy plus compact catalog and run-summary SSE publication. */
export class WorkflowManager {
  readonly engine: WorkflowEngine;
  private unsubscribe: (() => void) | null = null;
  private discoveryUnsubscribe: (() => void) | null = null;
  private inspectorConfigUnsubscribe: (() => void) | null = null;
  private inspectionUnsubscribe: (() => void) | null = null;
  private readonly transferWaiters = new Set<() => void>();
  private readonly captureLocks = new Map<string, Promise<void>>();
  // A sleeping capture owns its submission but releases the conversation lock.
  private readonly captureRetryWaits = new Set<string>();
  private readonly gateLocks = new Map<string, Promise<void>>();
  private readonly inspectorRecoveryReads = new Map<string, ReturnType<typeof readInspectorBranchActivity>>();
  private readonly pendingInspectorRecoveryChecks = new Map<string, PendingInspectorRecoveryCheck>();
  private readonly inspectorFeedbackRefreshes = new Map<string, {
    pending: boolean;
    observationAfter: number;
  }>();
  /**
   * The run whose ONE canonical compaction is in flight, and what it will produce.
   *
   * Once-per-run is a claim about model calls, so it has to be enforced BEFORE the call, not
   * reconciled after it. `freezeRunCriteria` is a compare-and-set on a finished result: it
   * guarantees one stored criteria set, and cannot stop two captures that both read a null
   * column from each paying for a compaction first. This claim closes that window - the first
   * capture registers before it spends anything, and a concurrent one awaits the answer
   * instead of buying a second opinion.
   *
   * In memory rather than durable, and that is the right scope: one daemon owns the state, so
   * every capture of a run runs in this process. A crash loses the claim and the next
   * submission compacts - which is exactly the retry a failed compaction is owed.
   *
   * Keyed by run because the contract is per run. Sibling repository runs of one conversation
   * review different work against different intent and must never wait on each other. And by
   * intent adoption within the run (editable intent, phase 3): each intent the operator applies
   * is compacted once, and a capture of the earlier intent never answers for the later one.
   */
  private readonly runCriteriaClaims = new Map<string, Promise<WorkflowRunCriteria | null>>();
  /**
   * Deliveries already reported as queued behind a sibling repository's review.
   *
   * In memory and deliberately not durable: it exists only to keep the re-offer sweep from
   * appending the same `delivery_queued` event every few seconds. The QUEUE itself is
   * re-derived from persisted delivery and attempt state on every offer, so a restart loses
   * nothing but the right to stay quiet about a hold it has already reported once.
   */
  private readonly queuedDeliveries = new Set<string>();
  /** Prepared packets held because their session is paused, re-offered when it resumes. */
  private readonly pausedDeliveries = new Set<string>();
  /**
   * File-bound verified scan cursors for single-prompt SDK deliveries without native client ids
   * (Gemini ACP), keyed by `${noteKey}\0${fingerprint}`.
   *
   * Each entry records the exact count of matching user turns verified in `[baseOffset, cursorOffset)`.
   * Advancing it incrementally on dispatch and confirmation bounds recurring-packet scans and keeps
   * older oversized/skipped records from blocking or delaying later deliveries of the same packet.
   */
  private readonly sdkDispatchCursors = new Map<string, {
    fileId: string;
    baseOffset: number;
    cursorOffset: number;
    flushedCount: number;
  }>();
  /** Set when `stop()` begins: no packet starts a write after that, and none is refused by it. */
  private stopping = false;
  private captureShutdown = new AbortController();
  private readonly backgroundTasks = new Set<Promise<void>>();
  private readonly queues: QueueManager;
  private readonly inject: typeof injectPrompt;
  /**
   * This manager's one authorship sink, called once per delivery that landed.
   *
   * Settles the reservation the attempt already made rather than opening a second one, which
   * is why it is `confirmReservedInjection` and not `recordInjection`: a delivery owes exactly
   * one echo however many times authorship is written down for it.
   */
  private readonly confirmInjection: typeof confirmReservedInjection;
  private readonly requireSkill: NonNullable<WorkflowManagerOptions["requireSkill"]>;
  private readonly publishHandoffs: PublishHandoffRetrier;
  private readonly attention: WorkflowAttentionProjector;
  private attentionUnsubscribe: (() => void) | null = null;
  private readonly recoveryNotifier: WorkflowRecoveryNotifier;
  private readonly schedule: ReviewScheduler;
  private retentionTimer: ReturnType<typeof setInterval> | null = null;
  private readonly reader: WorkflowReader;
  private shippingBatch?: Promise<void>;
  private retentionRunning = false;
  private nextHistorySweepAt = 0;
  private readonly pendingRetentionUpdates = new Map<string, "upsert" | "remove">();
  private blockedSweepCursor?: RunCursor;
  private retentionMaintenanceFailed = false;
  private resumptionTimer: ReturnType<typeof setInterval> | null = null;
  private resumptionRunning = false;
  /**
   * A cache of each run's durable resumption failure streak, parked-run or evidence-readiness,
   * for `recordResumptionFailure`. `streak: null` means the run is known to have none. The
   * streak itself lives on the run row (`WorkflowStore.resumptionFailureStreak`), so the
   * parked-run block thresholds count across daemon restarts; this map only spares the sweep a
   * read and a write per run per tick.
   *
   * Each entry is valid only for the run row it was taken against (`updatedAt`). A run that
   * changed state since - left `waiting_for_session` and came back between two sweeps, say -
   * is read from its row again, where the `workflow_run_resumption_streak_leaves_parked`
   * trigger has already ended the old streak.
   */
  private readonly resumptionFailures = new Map<
    string,
    { streak: WorkflowResumptionFailureStreak | null; updatedAt: number | null }
  >();
  /**
   * Runs whose resumption bookkeeping committed but whose publication threw. The next sweep
   * publishes them again; nothing about the committed write is repeated.
   */
  private resumptionUnpublished = new Set<string>();
  private sessionActionSweepRunning = false;
  private readonly sessionActionObservations = new Map<string, { pendingRecheckAt: number | null }>();
  private readonly nextPullRequestLookupAt = new Map<string, number>();
  private readonly pendingActionContinuations = new Map<string, Promise<void>>();
  /** Immutable trees are reusable; unknown objects retry after a short cooldown. */
  private readonly publicationTrees = new Map<string, string>();
  private readonly publicationTreeRetryAt = new Map<string, number>();
  private readonly pendingPublicationTrees = new Map<string, Promise<string | null>>();
  /** One GitHub read per pull request at a time, shared by concurrent completion claims. */
  private readonly publicationReadbacks = new Map<string, Promise<boolean>>();
  /**
   * Repeat offenders, memoized on the run row's `updatedAt`.
   *
   * The away watcher asks every few seconds and the derivation walks every submission and
   * attempt of a run; the cache turns that into one walk per real transition. Keyed by run id
   * and pruned by the same sweep, so a deleted run cannot pin its entry.
   */
  private readonly repeatOffenderCache = new Map<
    string,
    { updatedAt: number; offenders: WorkflowRunRepeatOffender[] }
  >();
  private lastRecoveryAt: number | null = null;
  private lastRetentionAt: number | null = null;
  private lastRetentionError: string | null = null;
  private lastRetentionCompacted = 0;
  private lastRetentionDeleted = 0;
  private orphanedEvidenceImages = 0;
  private otherEngineOwnsConversation?: (noteKey: string) => boolean;
  readonly pullRequestWriting: WorkflowPullRequestWriting;

  setOtherEngineOwnershipCheck(check: (noteKey: string) => boolean): void {
    this.otherEngineOwnsConversation = check;
  }

  get repositoryArtifacts(): WorkflowRepositoryArtifactService {
    return WorkflowRepositoryArtifactService.forRoot(this.store);
  }

  constructor(
    private readonly registry: Registry,
    readonly store = new WorkflowStore(),
    private readonly options: WorkflowManagerOptions = {},
  ) {
    this.otherEngineOwnsConversation = options.otherEngineOwnsConversation;
    this.reader = new WorkflowReader(store);
    this.pullRequestWriting = new WorkflowPullRequestWriting(this.store, registry,
      options.readRepositoryHead, options.readUnchangedRepository, async (input) => {
        const policy = this.store.getWorkflowVersionById(input.run.workflowVersionId)?.completionPolicy;
        if (!policy || !publishesPostReviewRepairs(policy)) return null;
        const delivery = this.store.getDelivery(input.deliveryId);
        const actionDeliveredAt = delivery?.deliveredAt ?? input.submission.createdAt;
        const verdict = await this.verifyPostReviewRepairProofForRun({
          runId: input.run.id,
          cwd: input.binding.sessionCwd ?? input.binding.sessionRepoRoot ?? null,
          prKey: input.prKey,
          prUrl: input.prUrl,
          expectedRepository: input.repository,
          expectedHeadSha: input.headSha,
          expectedBase: input.base,
          expectedBaseRefName: input.baseRefName,
          expectedBaseSha: input.baseSha,
          expectedPublishedTreeOid: null,
          reviewedTreeOid: input.reviewedTreeOid,
          actionDeliveredAt,
          minimumObservedAt: actionDeliveredAt,
        });
        if (verdict?.kind !== "accepted" || postReviewRepairRefusal(policy, verdict)) return null;
        if (verdict.baseSha) {
          this.store.appendEvent(input.run.id, "pull_request_repair_verified", {
            deliveryId: input.deliveryId,
            prKey: input.prKey,
            headSha: verdict.headSha,
            baseRefName: verdict.baseRefName,
            baseSha: verdict.baseSha,
          });
        }
        return { baseSha: verdict.baseSha };
      }, options.readPostReviewRepairEvidence);
    this.publishHandoffs = new PublishHandoffRetrier(this.store, registry, options.publishOutbox ?? (() => null));
    this.attention = new WorkflowAttentionProjector(registry, this.store, id => {
      const result = this.run(id);
      return result.kind === "found" ? result.detail : null;
    }, undefined, undefined, undefined, id => {
      // An unreadable attempt row leaves this run's stall standing and lets the sweep go on.
      try { return this.engine.runWork(id); } catch { return null; }
    });
    this.recoveryNotifier = new WorkflowRecoveryNotifier({
      registry,
      store: this.store,
      run: (id) => this.run(id),
      outbox: options.recoveryNoteOutbox ?? (() => null),
      reviews: options.recoveryReviews ?? (() => null),
    });
    this.queues = options.queueManager ?? new QueueManager(registry);
    this.inject = options.inject ?? injectPrompt;
    // `recordInjection` is still accepted as the sink's older name. A caller that wired it -
    // every existing test does - is asking to observe this manager's attribution, and that is
    // what it gets; only the moment moved, from after the write to the settling of a claim
    // made before it.
    this.confirmInjection = options.confirmReservedInjection
      ?? options.recordInjection
      ?? confirmReservedInjection;
    this.requireSkill = options.requireSkill ?? requiredSkillCommand;
    // ONE scheduler, resolved once from whichever option named it, then handed to both
    // halves. Compaction used to run outside the engine's limiter entirely, so two
    // submissions capturing at once could exceed the ceiling the engine was enforcing.
    //
    // It is resolved here rather than half here and half in the engine because those are the
    // same budget: letting `engine.schedule` win for Persona attempts while compaction kept
    // this one would hand back exactly the split this is meant to close, and would silently
    // ignore `engine.concurrency` too. The assignment below therefore comes AFTER the spread
    // of `options.engine`, so no caller can reintroduce a second scheduler.
    this.schedule = options.reviewScheduler
      ?? options.engine?.schedule
      ?? createReviewScheduler(options.engine?.concurrency ?? DEFAULT_REVIEW_CONCURRENCY);
    this.registry.initializeWorkflows(this.list(true));
    const configuredWaiting = options.engine?.onSubmissionWaiting;
    const configuredSucceeded = options.engine?.onSubmissionSucceeded;
    this.engine = new WorkflowEngine(
      this.store,
      (runId, snapshotStop) => this.publishRun(runId, snapshotStop),
      {
        ...options.engine,
        commandArtifacts: options.commandArtifacts ?? options.engine?.commandArtifacts,
        schedule: this.schedule,
        // After the spread, for `schedule`'s reason: a caller must not be able to hand the
        // engine a second check budget alongside the daemon's - nor a second execution
        // runtime, whose pooled leases and durable process rows are daemon-wide resources.
        ...(options.checkScheduler ? { checkSchedule: options.checkScheduler } : {}),
        ...(options.checkDeps ? { checkDeps: options.checkDeps } : {}),
        ...(options.unresolvedCheckLease
          ? { unresolvedCheckLease: options.unresolvedCheckLease }
          : {}),
        ...(options.checkCleanupAttention
          ? { checkCleanupAttention: options.checkCleanupAttention }
          : {}),
        onInspectorSnapshotGap: (runId, attempt, snapshot) => this.recoverInspectorSnapshot(runId, attempt, snapshot),
        operatorDecisionHold: (run, submission) => {
          if (!run.intent) return null;
          const binding = this.store.getBinding(run.bindingId);
          return binding ? this.operatorAnswersFreshness(run, binding, submission)?.message ?? null : null;
        },
        onSubmissionWaiting: (submissionId) => {
          this.scheduleWaitingDelivery(submissionId);
          configuredWaiting?.(submissionId);
        },
        onSessionActionWaiting: (attemptId) => {
          this.scheduleSessionActionDelivery(attemptId);
          options.engine?.onSessionActionWaiting?.(attemptId);
        },
        onSubmissionActivated: (submissionId) => {
          const sessionId = this.sessionForSubmission(submissionId);
          if (sessionId) options.afterWorkSkills?.prompt(sessionId);
          options.engine?.onSubmissionActivated?.(submissionId);
        },
        onSubmissionSucceeded: (submissionId, isCurrent) => {
          const claimed = this.enterInspectorGate(submissionId, Date.now(), isCurrent);
          const nextGate = (handled: boolean) => handled || (isCurrent() && (configuredSucceeded?.(submissionId, isCurrent) ?? false));
          return typeof claimed === "boolean" ? nextGate(claimed) : claimed.then(nextGate);
        },
        // The CodeRabbit merge base follows the same stacked base as the Persona diff.
        stackDiffBase: options.engine?.stackDiffBase ?? (async (binding) => {
          const session = binding.sessionId ? this.registry.getSession(binding.sessionId) : undefined;
          return session ? resolveStackDiffBase(this.registry, session, binding.repoRoot || null) : null;
        }),
      },
    );
    this.registry.initializeWorkflowRuns("v1", this.store.listRunSummaries().map(run => this.attention.stamp(run)));
    this.registry.initializeWorkflowBindings("v1", this.bindingSummaries());
    this.registry.registerWorkflowReset(
      "v1",
      (noteKey) => this.applyWorkflowReset(noteKey),
      (noteKey) => this.workflowResetBlocker(noteKey),
    );
  }

  workflowResetBlocker(noteKey: string): string | null {
    return this.store.workflowResetBlocker(noteKey);
  }

  applyWorkflowReset(noteKey: string): void {
    const removed = this.store.resetForNoteKey(noteKey);
    for (const digest of this.store.pendingRepositoryCleanup()) this.repositoryArtifacts.scheduleDigestCleanup(digest);
    this.trackBackgroundTask(this.reconcileFiles().catch(error => {
      workflowLog("error", { event: "retention_failed", error: workflowErrorCode(error) });
    }));
    for (const id of removed.runIds) {
      this.inspectorFeedbackRefreshes.delete(id);
      this.registry.removeWorkflowRun(id);
    }
    // The bindings too. A reset deletes them in the same transaction as the runs, and
    // retiring only the runs left the stream publishing a binding whose row was gone - so a
    // reset session's chip kept naming a workflow that no longer existed and could never
    // run. Every other path that ends a binding retires it here as well.
    for (const id of removed.bindingIds) this.registry.removeWorkflowBinding(id);
  }

  start(): void {
    this.stopping = false;
    if (this.captureShutdown.signal.aborted) this.captureShutdown = new AbortController();
    this.registry.setIntentAdoptionWriter?.(this.intentAdoptionWriter);
    if (!this.inspectionUnsubscribe) {
      this.inspectorConfigUnsubscribe = this.registry.onInspectorConfigChanged(rows => {
        this.scheduleInspectorConfigChange(rows);
        this.scheduleSessionActionProofCheck();
      });
      this.inspectionUnsubscribe = this.registry.onInspectionUpdated((event) => {
        this.scheduleInspectionUpdate(event);
        // The gate is not the only thing that waits on a pull request any more. A
        // `pull_request` action settles its turn long before its proof exists, and the proof
        // is exactly what this event carries word of - so without this the action would sit
        // until the next fifteen-second sweep happened to look, on every push, for every
        // action. The sweep still runs; this only stops it being the sole way forward.
        this.scheduleSessionActionProofCheck();
      });
    }
    this.settleCompletedTaskBindings();
    this.resetRecoveredGateObservations();
    for (const delivery of this.store.recoverSendingDeliveries()) {
      this.publishRun(delivery.runId);
    }
    if (!this.unsubscribe) {
      this.recoveryNotifier.withdrawReplaced();
      this.attentionUnsubscribe = onUiConfigChanged(() => this.attention.tick());
      this.unsubscribe = this.registry.subscribe((event) => {
        if (event.type === "feature_flags") {
          this.recoveryNotifier.withdrawReplaced();
          this.attention.flagsChanged();
        }
        if (event.type === "workflow_run_remove") this.attention.forget(event.id);
        if (event.type === "session_remove") this.attention.sessionChanged(event.id);
        if (event.type === "task_upsert") {
          const session = event.task.sessionId && this.registry.getSession(event.task.sessionId);
          if (session && isActiveTask(event.task.status)) this.store.recordBindingTask(session.id, noteKeyFor(session));
          if (event.task.status === "done") this.settleCompletedTaskBindings(event.task.id);
          this.bindDispatchedTaskWorkflow(event.task);
          return;
        }
        if (event.type === "session_remove") {
          for (const delivery of this.store.markSendingUncertainForSession(event.id, "session_disappeared")) {
            this.publishRun(delivery.runId);
          }
          for (const binding of this.store.listBindings()) {
            if (binding.sessionId !== event.id || binding.state === "archived" || transferProtectsBinding(binding) || this.localPlanOwnsBinding(binding)
              || this.hibernationHoldsBinding(binding)) continue;
            const active = this.store.orphanBinding(binding.id, "session_disappeared");
            if (active) {
              this.publishBinding(active.id);
              const run = this.store.activeRunForBinding(active.id);
              if (run) this.publishRun(run.id);
            }
          }
          return;
        }
        if (event.type === "session_transfers" && event.changed
          && (event.changed.state === "adopted" || event.changed.state === "aborted")) {
          const transfer = getSessionTransfer(event.changed.id);
          if (transfer) {
            this.recoverWaitingDeliveries(transfer.noteKey);
            this.recoverSessionActions(transfer.noteKey);
          }
          return;
        }
        if (event.type !== "session_upsert") return;
        this.attention.sessionChanged(event.session.id);
        if (!event.session.pause && this.pausedDeliveries.size > 0) this.offerResumedDeliveries(event.session.id);
        // Pickup is recorded HERE rather than on the sweep: a turn can start and finish
        // between two fifteen-second samples, and the proof would be gone by the time the
        // observer looked. See `noteSessionActionActivity`.
        // Re-check FIRST. An action blocked because its session was away is back to `waiting`
        // only after this, and the update that brings the session back may be the only proof
        // that the turn was picked up - recorded below, which reads waiting attempts alone.
        this.recheckLostSessionActions(event.session.id);
        this.noteSessionActionActivity(event.session);
        for (const binding of this.store.listBindings(false, event.session.id)) {
          if (binding.state !== "active") continue;
          if (binding.noteKey === noteKeyFor(event.session)) {
            if (!binding.ownerTaskId) this.store.recordBindingTask(event.session.id, binding.noteKey);
            continue;
          }
          // A hibernated task's binding waits for its own conversation: a woken driver that
          // reported another one is refused and put back to sleep (`HibernationManager`), and
          // delivery refuses a mismatched conversation anyway, so it is not paused for that.
          if (this.hibernationHoldsBinding(binding)) continue;
          for (const delivery of this.store.markSendingUncertainForSession(
            event.session.id,
            "conversation_changed",
          )) {
            this.publishRun(delivery.runId);
          }
          const paused = this.store.pauseBinding(binding.id, "conversation_changed");
          if (paused) {
            this.publishBinding(paused.id);
            const run = this.store.activeRunForBinding(paused.id);
            if (run) this.publishRun(run.id);
          }
        }
        this.scheduleGatesForSession(event.session.id);
        // A conversation running several repositories' reviews serializes their deliveries,
        // and this is the signal that the turn one of them was using has moved on. It leaves
        // on its first line for every conversation with a single binding, which is every
        // single-repo session in the fleet.
        this.scheduleQueuedDeliveries(noteKeyFor(event.session));
        const task = this.registry
          .listTasks()
          .find((candidate) =>
            candidate.sessionId === event.session.id
            && isActiveTask(candidate.status));
        if (task) this.bindDispatchedTaskWorkflow(task);
      });
    }
    if (this.registry.sessionsObserved()) {
      this.recoverWaitingDeliveries();
      this.reconcileBindingsAfterDiscovery();
      this.startEngineAndMaintenance();
    } else if (!this.discoveryUnsubscribe) {
      this.discoveryUnsubscribe = this.registry.onSessionsObserved(() => {
        this.discoveryUnsubscribe = null;
        this.recoverWaitingDeliveries();
        this.reconcileBindingsAfterDiscovery();
        this.startEngineAndMaintenance();
      });
    }
  }

  private localPlans: LocalPlanPublication | null = null;
  private planPublicationWorkflows(): NonNullable<PlanPublicationWorkflows> {
    return {
      planOwner: (of) =>
        "sessionId" in of
          ? this.planPublicationContext(of.sessionId)
          : this.taskPlanPublicationContext(of.taskId),
      localPlanStore: () => this.store,
    };
  }
  localPlanPublication(tasks: TaskManager): LocalPlanPublication {
    return this.localPlans ??= new LocalPlanPublication(this.registry, this.planPublicationWorkflows(), tasks);
  }

  async stop(): Promise<void> {
    // Synchronously, before any await: daemon shutdown tears session drivers down while this
    // promise is still pending, and a write begun then would be refused for good.
    this.stopping = true;
    this.captureShutdown.abort();
    this.registry.setIntentAdoptionWriter?.(this.intentAdoptionWriter, true);
    await this.localPlans?.stop();
    for (const cancel of this.transferWaiters) cancel();
    this.attentionUnsubscribe?.();
    this.attentionUnsubscribe = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.discoveryUnsubscribe?.();
    this.discoveryUnsubscribe = null;
    this.inspectorConfigUnsubscribe?.();
    this.inspectorConfigUnsubscribe = null;
    this.inspectionUnsubscribe?.();
    this.inspectionUnsubscribe = null;
    if (this.retentionTimer) clearInterval(this.retentionTimer);
    this.retentionTimer = null;
    if (this.resumptionTimer) clearInterval(this.resumptionTimer);
    this.resumptionTimer = null;
    await this.engine.stop();
    await Promise.allSettled(this.backgroundTasks);
    this.reader.close();
  }

  /** Settle scheduled manager work, including work it queues; future timer ticks are excluded. */
  async settleBackgroundWork(): Promise<void> {
    while (this.backgroundTasks.size > 0) await Promise.allSettled(this.backgroundTasks);
  }

  list(includeArchived = false): WorkflowSummary[] {
    return this.store.listWorkflows(includeArchived).map((workflow) => this.store.summary(workflow));
  }

  get(id: string): WorkflowDetail | null {
    const workflow = this.store.getWorkflow(id);
    return workflow ? { workflow, versions: this.store.listWorkflowVersionMetadata(id) } : null;
  }

  /**
   * Whether the workflow's current published version reaches a Pull Request action from its
   * session, the stage an agent setup task needs to open its draft pull request.
   */
  currentVersionHasPullRequestAction(workflowId: string): boolean {
    const workflow = this.store.getWorkflow(workflowId);
    const current = workflow?.currentVersionId ? this.store.getWorkflowVersionById(workflow.currentVersionId) : null;
    return current ? workflowHasPendingPullRequestAction(current.graph) : false;
  }

  /**
   * Whether a workflow remains a valid durable selection for a task.
   *
   * Backlog tasks intentionally keep this intent before there is a session to bind, so
   * Foreman and harness capability are launch concerns rather than save concerns.
   */
  workflowSelectionBlock(workflowId: string): WorkflowLaunchBlock | null {
    const detail = this.get(workflowId);
    if (!detail || !detail.workflow.currentVersionId) {
      return { message: "Choose a workflow with a published version" };
    }
    if (detail.workflow.archivedAt !== null) {
      return { message: "The selected workflow is archived" };
    }
    return null;
  }

  /**
   * Whether the workflow's current version delivers Live, so arming it needs Live delivery on and
   * the repository trusted. The one reading of "current version": dispatch's block and the step
   * launcher's choices both ask it, so they cannot disagree.
   */
  requiresLiveDelivery(workflowId: string): boolean {
    const detail = this.get(workflowId);
    const current = detail?.versions.find((version) => version.id === detail.workflow.currentVersionId);
    return current?.bindingDefaults.deliveryMode === "live";
  }

  /**
   * Whether a workflow can be armed on a newly dispatched session of this harness.
   *
   * Asked at every launch boundary so a selected/default workflow never degrades into a
   * running task with no completion review. Saving a backlog task uses the narrower
   * `workflowSelectionBlock` instead.
   */
  dispatchWorkflowBlock(
    workflowId: string,
    agent: AgentType,
    repoRoot?: string,
  ): WorkflowLaunchBlock | null {
    const selectionBlocked = this.workflowSelectionBlock(workflowId);
    if (selectionBlocked) return selectionBlocked;
    const detail = this.get(workflowId);
    // `workflowSelectionBlock` proved both facts; retain the guard so this method stays
    // total if persistence changes between the two reads.
    if (!detail || !detail.workflow.currentVersionId) {
      return { message: "Choose a published workflow" };
    }
    if (!getForemanConfig().enabled) {
      return { message: "Turn on Foreman before dispatching a task with an after-work workflow" };
    }
    const runtime = resolveSessionRuntime(agent, getHarnessesConfig().sessionRuntime[agent]).runtime;
    if (!foremanCompleteSupported(agent, runtime)) {
      return {
        message: `${AGENT_IDENTITY[agent].label} cannot detect the Foreman Complete boundary required by after-work workflows`,
      };
    }
    // Refused WITH the door: the two halves of Live delivery's authorization are granted on
    // two different settings screens, and an operator who has just been told the launch needs
    // a grant should not then have to go and find where grants are made.
    if (this.requiresLiveDelivery(workflowId) && repoRoot) {
      const block = liveDeliveryLaunchBlock(getWorkflowPolicy(), repoRoot, repoRoot);
      if (block) return block;
    }
    return null;
  }

  /**
   * Whether an existing conversation binding matches the after-work binding this task
   * would arm. Assignment reuses a conversation, unlike a fresh dispatch, so it must
   * reconcile this ownership before TaskManager makes the task/session relationship real.
   */
  assignmentWorkflowBlock(workflowId: string | null, session: Session): string | null {
    const current = this.store.activeBindingForNote(noteKeyFor(session));
    if (!current) return null;
    // The binding owns the immutable version. Resolve only its workflow identity here so a
    // newer current version does not make the same task-owned binding look foreign.
    const currentVersion = this.store.getWorkflowVersionById(current.workflowVersionId);
    if (
      currentVersion?.workflowId === workflowId
      && current.triggerMode === "foreman_complete"
    ) return null;
    return "This conversation already has a different active Workflow binding";
  }

  /** Retry pending task-owned bindings after a prerequisite such as Foreman is enabled. */
  reconcileDispatchedTaskWorkflows(): void {
    for (const task of this.registry.listTasks()) this.bindDispatchedTaskWorkflow(task);
  }

  /**
   * Turn durable task intent into the ordinary immutable Workflow binding once the task's
   * session has a stable conversation identity.
   *
   * Idempotence comes from the active note-key binding: repeated task/session SSE-worthy
   * updates find the exact after-work binding already there. Assignment rejects a conflicting
   * binding before it moves the task onto the session. The task stores a Workflow identity,
   * while this moment pins its current immutable version.
   */
  private bindDispatchedTaskWorkflow(task: Task): void {
    if (
      !task.workflowId
      || !task.sessionId
      || !isActiveTask(task.status)
    ) return;
    if (transferForTask(task.id) || taskWorkflowTransferred(task)) return;
    const session = this.registry.getSession(task.sessionId);
    if (!session || session.state === "exited" || !session.agentSessionId) return;
    const detail = this.get(task.workflowId);
    const versionId = detail?.workflow.currentVersionId ?? null;
    if (!detail || workflowEngineOf(detail.workflow) !== "v1" || detail.workflow.archivedAt !== null || !versionId) return;
    const current = this.store.activeBindingForNote(noteKeyFor(session));
    if (current) {
      const conflict = this.assignmentWorkflowBlock(task.workflowId, session);
      if (conflict) {
        console.error(`[workflow] could not arm ${detail.workflow.name} for task ${task.id}: ${conflict}`);
      }
      return;
    }
    const result = this.createBinding({
      workflowVersionId: versionId,
      sessionId: session.id,
      // The dispatch surface promises "after work", not the published version's optional
      // manual trigger default. Delivery mode and repair rounds still come from that version.
      triggerMode: "foreman_complete",
    });
    if (!result.ok) {
      console.error(
        `[workflow] could not arm ${detail.workflow.name} for task ${task.id}: ${result.message}`,
      );
    }
  }

  create(
    input: Omit<CreateWorkflow, "resumptionPolicy" | "evidenceReadinessPolicy"> &
      Partial<Pick<CreateWorkflow, "resumptionPolicy" | "evidenceReadinessPolicy">> & { copiedFrom?: string },
    now = Date.now(),
  ): WorkflowMutation {
    if (input.engine === "v2" && !featureEnabled(WORKFLOWS_V2_FLAG_ID)) {
      return { ok: false, reason: "engine_off", current: null };
    }
    const result = this.store.insertWorkflow({
      ...input,
      id: randomUUID(),
      normalizedName: normalizeWorkflowName(input.name),
      createdAt: now,
      updatedAt: now,
    });
    return this.finish(result);
  }

  update(id: string, input: UpdateWorkflow, now = Date.now()): WorkflowMutation {
    const { expectedDraftRevision, ...editable } = input;
    const result = this.store.updateWorkflowCas(id, expectedDraftRevision, {
      ...editable,
      ...(editable.name === undefined ? {} : { normalizedName: normalizeWorkflowName(editable.name) }),
    }, now);
    return this.finish(result);
  }

  setBuiltinRoundLimit(
    id: string,
    maxRepairRounds: number | null,
    now = Date.now(),
    judgeRepairPolicy?: WorkflowJudgeRepairPolicy | null,
  ): WorkflowMutation {
    const result = this.finish(this.store.setBuiltinRoundLimit(id, maxRepairRounds, now, judgeRepairPolicy));
    // Its V2 version starts from the same limit, so what the Library shows of that changed too.
    const twin = result.ok ? v2TwinOf(id) : null;
    const follower = twin ? this.store.getWorkflow(twin) : null;
    if (follower) {
      const summary = this.store.summary(follower);
      afterCommit(() => this.registry.upsertWorkflow(summary));
    }
    return result;
  }

  archive(id: string, expectedDraftRevision: number, now = Date.now()): WorkflowMutation {
    const refused = this.kindDefaultRefusal(id);
    if (refused) return refused;
    return this.finish(this.store.archiveWorkflowCas(id, expectedDraftRevision, now));
  }

  /**
   * `kindDefaultRule`, checked before the store write and before its revision check, which is
   * the order the route always checked it in. A built-in is left to the store: it refuses every
   * archive and delete as `builtin`, whatever names it as a default.
   */
  private kindDefaultRefusal(id: string): WorkflowKindDefaultRefusal | null {
    const current = this.store.getWorkflow(id);
    if (!current || current.builtin) return null;
    const refused = kindDefaultRule(id, this.options.kindDefaults ?? configuredKindDefaults);
    return refused ? { ok: false, ...refused, current } : null;
  }

  unarchive(id: string, expectedDraftRevision: number, now = Date.now()): WorkflowMutation {
    return this.finish(this.store.unarchiveWorkflowCas(id, expectedDraftRevision, now));
  }

  /**
   * Hard-delete a never-published workflow. The store owns that refusal; see
   * `deleteWorkflowCas` for why no cascade is needed.
   *
   * This is the only caller of the removal half of the Registry's workflow pair. Archive goes
   * through `finish`, which UPSERTS, because an archived row is still live addressable state;
   * a deleted one has to leave the browser's map, and `workflow_remove` is the event
   * `useEventStream` already handles for exactly that.
   */
  remove(id: string, expectedDraftRevision: number): WorkflowDeleteMutation {
    const refused = this.kindDefaultRefusal(id);
    if (refused) return refused;
    const result = this.store.deleteWorkflowCas(id, expectedDraftRevision);
    if (!result.ok) return result;
    const removed = result.workflow.id;
    afterCommit(() => this.registry.removeWorkflow(removed));
    return { ok: true, id: removed };
  }

  validate(id: string, expectedDraftRevision: number): WorkflowValidationMutation {
    const workflow = this.store.getWorkflow(id);
    if (!workflow) return { ok: false, reason: "not_found", current: null };
    if (workflow.draftRevision !== expectedDraftRevision) {
      return { ok: false, reason: "revision_conflict", current: workflow };
    }
    // The store's own validation, so the library card, this route and Publish cannot
    // disagree about the same draft - including about whether this build can run its nodes.
    const result = this.store.validateDraft(workflow);
    return { ok: true, workflow, ...result };
  }

  publish(
    id: string,
    expectedDraftRevision: number,
    now = Date.now(),
    requestId?: string,
    publishedBy?: WorkflowPublishedBy,
  ): WorkflowPublishMutation {
    const result = this.store.publishWorkflow(id, expectedDraftRevision, randomUUID(), now, requestId, publishedBy);
    if (!result.ok) return result;
    const summary = this.store.summary(result.workflow);
    afterCommit(() => this.registry.upsertWorkflow(summary));
    return { ...result, summary };
  }

  versions(id: string): WorkflowVersionMetadata[] | null {
    return this.store.getWorkflow(id) ? this.store.listWorkflowVersionMetadata(id) : null;
  }

  version(id: string, version: number): WorkflowVersion | null {
    return this.store.getWorkflowVersion(id, version);
  }

  /** Persona edits can change draft diagnostics and version-history staleness. */
  refreshSummaries(): void {
    for (const summary of this.list(true)) this.registry.upsertWorkflow(summary);
  }

  diagnostics(id: string): WorkflowDiagnostic[] | null {
    const workflow = this.store.getWorkflow(id);
    if (!workflow) return null;
    return this.store.validateDraft(workflow).diagnostics;
  }

  private settleCompletedTaskBindings(taskId?: string): void {
    for (const id of this.store.completedTaskBindings(taskId)) {
      const run = this.store.activeRunForBinding(id);
      if (run) this.store.appendEvent(run.id, "task_completed", { reason: "The owning task finished" });
      this.archiveBinding(id);
    }
  }

  bindings(): WorkflowBinding[] {
    const sessions = this.registry.sessionList();
    return this.store.listBindings().map(binding => {
      if (binding.state === "active") return binding;
      const reattachSessionIds = sessions.filter(session =>
        session.state !== "exited" && session.state !== "stopping"
        && (!binding.sessionAgent || binding.sessionAgent === session.agent)
        && binding.sessionCwd === session.cwd && binding.sessionRepoRoot === session.repoRoot
        && !this.store.bindingOwnerRefusal(binding, session.id, noteKeyFor(session), true)
        && !this.pendingLiveHandoff(binding)).map(session => session.id);
      const run = reattachSessionIds.length ? this.store.activeRunForBinding(binding.id) : null;
      return { ...binding, reattachSessionIds, ...(run && { reattachRunId: run.id }) };
    });
  }

  /** The armed-workflow projections the fleet stream is seeded from at boot. */
  bindingSummaries(): WorkflowBindingSummary[] {
    return this.store.listBindingSummaries();
  }

  runs(): WorkflowRunSummary[] {
    return this.store.listRunSummaries().map(run => this.attention.present(run));
  }

  /** Why one run was ended by something other than its own result (a rebind), or null. */
  runEndedReason(runId: string): WorkflowRunEndedReason | null {
    return this.store.runEndedReason(runId);
  }

  /**
   * The Follow the review tour's one daemon ask: THE demonstration run, deterministically.
   *
   * Always the seeded record, never the operator's own history - the tour's whole point is
   * that every machine walks the identical run, so a fleet full of real reviews changes
   * nothing about what the tour shows. The record is durable and keyed by a fixed id, so the
   * first ask fabricates it (see `tour-demo-run.ts`) and every later ask answers with the
   * same run; a fresh fabrication is published onto the fleet stream exactly as a real run
   * and its orphaned binding would be.
   */
  seedTourDemoRun(): { runId: string; seeded: boolean } {
    if (this.store.getRun(TOUR_DEMO_RUN_ID)) {
      return { runId: TOUR_DEMO_RUN_ID, seeded: false };
    }
    const run = seedWorkflowsTourDemoRun(this.store);
    this.publishRun(run.id);
    this.publishBinding(run.bindingId);
    return { runId: run.id, seeded: true };
  }

  runPage(input: {
    limit: number;
    cursor: { updatedAt: number; id: string } | null;
    status?: WorkflowRun["status"];
    workflowId?: string;
    session?: string;
    owner?: { sessionId: string; noteKey: string };
  }): Promise<WorkflowRunPage> {
    return this.reader.read({ kind: "page", input }).then(page => ({
      ...page, items: page.items.map(run => this.attention.present(run)),
    }));
  }

  events(runId: string, after: number, limit: number): WorkflowEventPage | null {
    return this.store.getRun(runId) ? this.store.listEventPage(runId, after, limit) : null;
  }

  llmCalls(runId: string, after: string | null, limit: number): WorkflowLlmCallPage | null {
    return this.store.getRun(runId) ? this.store.listLlmCallPage(runId, after, limit) : null;
  }

  /**
   * What the built-in Test Evidence Auditor's own telemetry adds up to, fleet-wide.
   *
   * Advisory and read-only. It reads events the engine already appended; it never re-runs a
   * Persona, never rewrites a verdict, and holds no state of its own, so a caller polling it
   * cannot perturb a run.
   */
  testEvidenceAudit(limit = TEST_EVIDENCE_AUDIT_SCAN_LIMIT): Promise<TestEvidenceAuditAggregate> {
    return this.reader.read({ kind: "audit", limit });
  }

  status(): WorkflowStatus {
    return {
      ...this.store.workflowStatusCounts(),
      orphanedEvidenceImages: this.orphanedEvidenceImages,
      lastRecoveryAt: this.lastRecoveryAt,
      lastRetentionAt: this.lastRetentionAt,
      lastRetentionError: this.retentionMaintenanceFailed ? "retention_failed" : this.lastRetentionError,
      lastRetentionCompacted: this.lastRetentionCompacted,
      lastRetentionDeleted: this.lastRetentionDeleted,
    };
  }

  exportRun(id: string, now = Date.now()): WorkflowExportEnvelope<WorkflowRunDetail> | null {
    const detail = this.store.runExportDetail(id);
    return detail
      ? { schemaVersion: 1, exportedAt: now, kind: "workflow_run", data: this.decorateRun(detail) }
      : null;
  }

  exportVersion(
    id: string,
    version: number,
    now = Date.now(),
  ): WorkflowExportEnvelope<WorkflowVersion> | null {
    const data = this.store.getWorkflowVersion(id, version);
    return data
      ? { schemaVersion: 1, exportedAt: now, kind: "workflow_version", data }
      : null;
  }

  run(id: string):
    | { kind: "found"; detail: WorkflowRunDetail }
    | { kind: "missing" | "corrupt" } {
    const result = this.store.runDetailResult(id);
    return result.kind === "found"
      ? { kind: "found", detail: this.decorateRun(result.detail) }
      : result;
  }

  readCommandOutput(input: {
    runId: string; attemptId: string; artifactId: string;
    cursor?: string | null; limit?: number;
  }, audience: "operator" | "session" = "operator") {
    return this.options.commandArtifacts?.read(input, audience) ?? null;
  }

  /** Add current recovery facts at the response boundary, never to persisted run rows. */
  presentRun(run: WorkflowRun): WorkflowRun;
  presentRun(run: WorkflowRun | null): WorkflowRun | null;
  presentRun(run: WorkflowRun | null): WorkflowRun | null {
    if (!run) return null;
    const current = this.store.getRun(run.id) ?? run;
    return { ...current, recovery: this.store.runSummary(run.id)?.recovery ?? {
      operations: [], primary: null, triage: null, phaseKnown: false, resubmit: null, grantRounds: 0,
    } };
  }

  presentRunResult<T extends { run: WorkflowRun }>(value: T): T {
    return { ...value, run: this.presentRun(value.run) };
  }

  private decorateRun(detail: WorkflowRunDetail): WorkflowRunDetail {
    const latest = detail.submissions.at(-1) ?? null;
    if (detail.binding.deliveryMode !== "live" && externallySourced(detail.run) && this.externalFeedbackDecisionsChanged(detail.run, detail.binding, latest)
        && this.store.externalExpectationFor(detail.run.id)) {
      const summary = this.store.runSummary(detail.run.id, true);
      if (summary) detail = { ...detail, summary, run: { ...detail.run, recovery: summary.recovery } };
    }
    detail = {
      ...detail,
      summary: this.attention.present(detail.summary),
      evidenceRecovery: latest ? this.evidenceRecoveryFor(detail.run, latest) : null,
      intentAdoptions: this.store.listRunIntentAdoptions(detail.run.id),
      // Currency is the preview's: with it off, a run reads as it did before adoptions existed.
      // Adoptions already written stay listed, because they stay in force.
      intentCurrency: featureEnabled(EDITABLE_INTENT_FLAG_ID) ? this.runIntentCurrencyFor(detail.run, detail.binding) : null,
    };
    const state = this.gateState(detail.run);
    if (!state) return detail;
    const inspection = state.prKey
      ? loadInspectorInspection(state.prKey)
      : null;
    const cfg = getInspectorConfig();
    return {
      ...detail,
      inspectorGate: {
        state,
        inspection,
        findings: state.prKey ? loadInspectorComments(state.prKey) : [],
        inspector: {
          enabled: cfg.enabled,
          mode: cfg.mode,
          posture: state.prKey
            ? inspectorPosture(cfg, detail.binding.sessionCwd, detail.binding.sessionRepoRoot)
            : null,
        },
      },
    };
  }

  createBinding(input: CreateWorkflowBinding, now = Date.now()): WorkflowRuntimeMutation<WorkflowBinding> {
    const version = this.store.getWorkflowVersionById(input.workflowVersionId);
    if (!version) {
      return { ok: false, reason: "not_found", message: "No such immutable workflow version" };
    }
    const workflowBlock = this.bindingWorkflowBlock(version);
    if (workflowBlock) return workflowBlock;
    const triggerMode = input.triggerMode ?? version.bindingDefaults.triggerMode;
    const deliveryMode = input.deliveryMode ?? version.bindingDefaults.deliveryMode;
    const maxRepairRounds = input.maxRepairRounds ?? version.bindingDefaults.maxRepairRounds;
    const session = this.registry.getSession(input.sessionId);
    if (!session || session.state === "exited") {
      return { ok: false, reason: "session_unavailable", message: "The selected session is not live" };
    }
    // An active ensemble member owns its session until the ensemble finalizes; binding it manually
    // would race that. The guard answers only with a reason or null and never names the ensemble
    // store - the same one-way boundary the external path uses.
    const ineligible = this.options.canBindSessionToWorkflow?.(session.id);
    if (ineligible) return { ok: false, reason: "ineligible_session", message: ineligible };
    const prerequisite = this.bindingModeBlock(session, triggerMode, deliveryMode);
    if (prerequisite) return prerequisite;
    const noteKey = noteKeyFor(session);
    if (this.otherEngineOwnsConversation?.(noteKey)) {
      return {
        ok: false,
        reason: "conflict",
        message: "This conversation already has an active workflow binding",
      };
    }
    const current = this.store.activeBindingForNote(noteKey);
    if ((current && !input.replaceBindingId)
      || (input.replaceBindingId && (current?.id !== input.replaceBindingId
        || current.workflowVersionId === input.workflowVersionId))) {
      return {
        ok: false,
        reason: "conflict",
        message: "This conversation already has an active workflow binding",
        current,
      };
    }
    const insert = {
      id: randomUUID(),
      workflowVersionId: input.workflowVersionId,
      noteKey,
      sessionId: session.id,
      sessionAgent: session.agent,
      sessionName: session.name,
      sessionCwd: session.cwd,
      sessionRepoRoot: session.repoRoot,
      triggerMode,
      deliveryMode,
      maxRepairRounds,
      now,
    };
    let created: WorkflowBinding;
    let archived: Array<{ binding: WorkflowBinding; cancelledRunId: string | null }> = [];
    /*
     * This try covers only database writes: either the insert or the archive-and-insert
     * transaction. It translates the UNIQUE constraint on an active note key, lost to a
     * concurrent caller, into a typed conflict.
     *
     * Publishing sits outside for exactly that reason. It runs after the row is durably
     * committed, so a throw from it is not a failed bind: caught here it would either be
     * mislabelled "this conversation already has an active workflow binding" (if the message
     * happened to contain UNIQUE) or rethrown raw, and either way the caller would be told the
     * bind failed while the binding exists - with a retry then hitting the very conflict the
     * response invented.
     */
    try {
      if (input.replaceBindingId) {
        // The replacement archives every active binding for this note, not only the one named.
        const running = this.store.activeBindingsForNote(noteKey)
          .flatMap((binding) => this.runningAttemptIdsForBinding(binding.id));
        const replaced = this.store.replaceBindingAndCancel(input.replaceBindingId, insert);
        // Held until the commit when the replacement joined a caller's transaction, as an
        // approved publish card's rebind does (`post-commit.ts`); at once otherwise.
        if (replaced) afterCommit(() => this.engine.stopCheckAttempts(running));
        if (!replaced) return {
          ok: false,
          reason: "conflict",
          message: "This conversation's workflow binding changed; reload and try again",
          current: this.store.activeBindingForNote(noteKey),
        };
        archived = replaced.archived;
        created = replaced.created;
      } else {
        created = this.store.insertBinding(insert);
      }
    } catch (error) {
      if (String(error).includes("UNIQUE")) {
        return {
          ok: false,
          reason: "conflict",
          message: "This conversation already has an active workflow binding",
          current: this.store.activeBindingForNote(noteKey),
        };
      }
      throw error;
    }
    afterCommit(() => {
      for (const old of archived) {
        if (old.cancelledRunId) this.publishRun(old.cancelledRunId);
        this.publishBinding(old.binding.id);
      }
    });
    // Every arm lands here - the dispatch one included, since `bindDispatchedTaskWorkflow`
    // creates its binding through this method. Publishing HERE rather than at each caller is
    // what makes a dispatched session show its workflow from the moment it is armed, which for
    // the `foreman_complete` trigger is the entire working life of the session before any run
    // exists to speak for it. Unguarded, like every other publish site in this file: a stream
    // failure is worth surfacing, and it must not be dressed up as a constraint violation.
    const createdId = created.id;
    afterCommit(() => this.publishBinding(createdId));
    return { ok: true, value: created };
  }

  /**
   * Freeze what the human asked for, for a run this turn is about to create.
   *
   * Called once per creating turn even where the turn creates several runs. Intent is
   * SESSION-scoped, which is the same rule capture already states: sibling runs review
   * different repositories of one conversation, and the conversation is one. Every sibling
   * binding shares the note key by construction, so one read is one answer rather than an
   * approximation of several.
   */
  private freezeRunIntent(
    binding: WorkflowBinding,
    now: number,
    excludedDecisions?: Map<string, string>,
  ): WorkflowRunIntentSnapshot | null {
    // The daemon is the only writer, and the snapshot reads synchronously in this turn.
    const decisionOrderAtFreeze = workflowDecisionRecordingOrder();
    const snapshot = (this.options.readIntentSnapshot ?? readWorkflowIntentSnapshot)(
      this.registry,
      binding,
      this.store.listDeliveredTranscriptAnchors(binding.sessionId ?? "", binding.noteKey),
      now,
      undefined,
      excludedDecisions,
    );
    return snapshot && { ...snapshot, decisionOrderAtFreeze };
  }

  /**
   * The builder of run adoptions the registry calls for a clicked intent change (editable intent,
   * contract C3). Bound once, so `stop()` can clear exactly the writer `start()` registered.
   */
  private readonly intentAdoptionWriter = (request: IntentAdoptionRequest): PreparedIntentAdoptions | null =>
    this.prepareIntentAdoptions(request);

  /**
   * Build one adoption for every run in progress of the conversation, from the Goal about to be
   * written (plan section 6). Built here, before the intent change's transaction opens, the way run
   * creation reads its snapshot before inserting. A run created before intents were frozen, one
   * whose basis cannot be read, one whose conversation cannot be read right now, and one whose
   * snapshot could not be stored are skipped: they stay behind, and the operator can apply the
   * intent later. With the `editable-intent` preview off nothing is built.
   */
  private prepareIntentAdoptions(request: IntentAdoptionRequest): PreparedIntentAdoptions | null {
    if (!featureEnabled(EDITABLE_INTENT_FLAG_ID)) return null;
    const decisionOrderAtFreeze = workflowDecisionRecordingOrder();
    const planned: Array<{ runId: string; intent: WorkflowRunIntentSnapshot }> = [];
    for (const binding of this.store.activeBindingsForNote(request.noteKey)) {
      const run = this.store.activeRunForBinding(binding.id);
      if (!run || run.intentState !== "frozen" || !run.intent) continue;
      let snapshot: WorkflowRunIntentSnapshot | null = null;
      try {
        snapshot = (this.options.readIntentSnapshot ?? readWorkflowIntentSnapshot)(
          this.registry,
          binding,
          this.store.listDeliveredTranscriptAnchors(binding.sessionId ?? "", binding.noteKey),
          request.now,
          { goal: request.goal, steering: request.steering },
        );
      } catch (error) {
        workflowLog("warn", { run: run.id, event: "intent_adoption_unread", error: workflowErrorCode(error) });
      }
      if (!snapshot) continue;
      const intent = { ...snapshot, decisionOrderAtFreeze };
      if (!storableRunIntent(run.id, intent)) continue;
      planned.push({ runId: run.id, intent });
    }
    if (!planned.length) return null;
    const adopted: string[] = [];
    return {
      persist: (changeId) => {
        for (const { runId, intent } of planned) {
          const result = this.store.adoptRunIntent(runId, {
            intent, changeId, actor: request.actor, surface: request.surface,
          }, request.now);
          if (result.ok) adopted.push(runId);
        }
      },
      publish: () => {
        for (const runId of adopted) this.publishRun(runId);
      },
    };
  }

  /** How a run's intent compares with its conversation's now, or null without a readable Goal. */
  private runIntentCurrencyFor(run: WorkflowRun, binding: WorkflowBinding): WorkflowRunIntentCurrency | null {
    const session = binding.sessionId ? this.registry.getSession(binding.sessionId) : undefined;
    const goal = session ? this.registry.getGoal(session.id) : null;
    if (!goal) return null;
    return runIntentCurrency(run, goal);
  }

  /**
   * **Apply to this run** (plan section 6): adopt the conversation's current intent into a run in
   * progress that is behind, because the change was applied without the operator's click or the
   * conversation could not be read when it was. The adoption names the conversation's newest
   * text-changing log row and leaves that row as it was. The caller checks the preview flag.
   */
  adoptIntent(
    runId: string,
    expectedObjectiveVersion: number,
    by: { actor: IntentActor; surface: IntentSurface | null },
    now = Date.now(),
  ):
    | { ok: true; adoption: WorkflowRunIntentAdoption; run: WorkflowRun }
    | { ok: false; status: 404 | 409; error: string } {
    const run = this.store.getRun(runId);
    if (!run) return { ok: false, status: 404, error: INTENT_ADOPT_ERRORS.noRun };
    if (runIsTerminal(run)) return { ok: false, status: 409, error: INTENT_ADOPT_ERRORS.finished };
    if (run.intentState === "unreadable") return { ok: false, status: 409, error: INTENT_ADOPT_ERRORS.unreadable };
    if (run.intentState !== "frozen" || !run.intent) return { ok: false, status: 409, error: INTENT_ADOPT_ERRORS.notFrozen };
    const binding = this.store.getBinding(run.bindingId);
    const session = binding?.sessionId ? this.registry.getSession(binding.sessionId) : undefined;
    const goal = session ? this.registry.getGoal(session.id) : null;
    if (!binding || !session || !goal?.objective?.trim()) {
      return { ok: false, status: 409, error: INTENT_ADOPT_ERRORS.noConversation };
    }
    if (goal.objectiveVersion !== expectedObjectiveVersion) return { ok: false, status: 409, error: INTENT_ADOPT_ERRORS.stale };
    if (!runIntentCurrency(run, goal).behind) return { ok: false, status: 409, error: INTENT_ADOPT_ERRORS.current };
    const snapshot = this.freezeRunIntent(binding, now);
    if (!snapshot || !storableRunIntent(run.id, snapshot)) {
      return { ok: false, status: 409, error: INTENT_ADOPT_ERRORS.noConversation };
    }
    const changeId = loadSessionIntentChanges(binding.noteKey).find(changesIntentText)?.id ?? null;
    const result = this.store.adoptRunIntent(run.id, { intent: snapshot, changeId, ...by }, now);
    if (!result.ok) {
      return result.reason === "missing"
        ? { ok: false, status: 404, error: INTENT_ADOPT_ERRORS.noRun }
        : { ok: false, status: 409, error: result.reason === "finished" ? INTENT_ADOPT_ERRORS.finished : INTENT_ADOPT_ERRORS.notFrozen };
    }
    this.publishRun(run.id);
    return { ok: true, adoption: result.adoption, run: this.presentRun(this.store.getRun(run.id)!) };
  }

  /**
   * `mctl`'s **Apply to this run** (plan section 9): adopt the current intent into every run in
   * progress of the session's conversation that is behind. Refused when the version moved, and
   * when no run is behind.
   */
  adoptIntentForSession(
    sessionId: string,
    expectedObjectiveVersion: number,
    by: { actor: IntentActor; surface: IntentSurface | null },
    now = Date.now(),
  ):
    | { ok: true; adoptions: Array<{ runId: string; adoption: WorkflowRunIntentAdoption }> }
    | { ok: false; status: 404 | 409; error: string } {
    const session = this.registry.getSession(sessionId);
    const goal = session ? this.registry.getGoal(sessionId) : null;
    if (!session || !goal?.objective?.trim()) return { ok: false, status: 409, error: INTENT_ADOPT_ERRORS.noConversation };
    if (goal.objectiveVersion !== expectedObjectiveVersion) return { ok: false, status: 409, error: INTENT_ADOPT_ERRORS.stale };
    const behind = this.store.activeBindingsForNote(noteKeyFor(session))
      .map((binding) => this.store.activeRunForBinding(binding.id))
      .filter((run): run is WorkflowRun => !!run && runIntentCurrency(run, goal).canApply);
    if (!behind.length) return { ok: false, status: 409, error: INTENT_ADOPT_ERRORS.current };
    const adoptions: Array<{ runId: string; adoption: WorkflowRunIntentAdoption }> = [];
    let refusal: { status: 404 | 409; error: string } | null = null;
    for (const run of behind) {
      const result = this.adoptIntent(run.id, expectedObjectiveVersion, by, now);
      if (result.ok) adoptions.push({ runId: run.id, adoption: result.adoption });
      else refusal ??= result;
    }
    return adoptions.length ? { ok: true, adoptions } : { ok: false, ...refusal! };
  }

  /**
   * Every repository this conversation's turn should review, in attach order, as the binding
   * that reviews each one. One workflow run per entry.
   *
   * The shape of the answer is the whole design: concurrency lives HERE, at the binding
   * layer, and never inside a run. Each returned binding gets an ordinary single-repository
   * run whose adapter proofs, evidence identity and gate vocabulary are exactly today's.
   *
   * A SINGLE-REPO conversation - which is nearly all of them, and every conversation with no
   * task at all - returns `[anchor]` and nothing below this line runs. That is not an
   * optimisation; it is the guarantee that single-repo behaviour is byte-identical.
   *
   * What counts as changed comes from `@shared/task-repos.ts`, the one definition the
   * completion quorum also reads, so run creation and completion cannot disagree about which
   * repositories this task owes work for. The one judgement made here rather than there is
   * what to do with its third verdict: `unknown` means nothing has read that worktree's head
   * yet, and it is REVIEWED rather than skipped. The two consumers face opposite
   * irreversibility - completion holds on unknown because completing early ships work
   * unmerged, and run creation reviews on unknown because skipping ships work unreviewed - so
   * each takes the conservative arm of the same predicate.
   *
   * Nothing REVIEWABLE falls back to `[anchor]` rather than to no run at all, and there are
   * two ways to get there rather than one. The ordinary one is that nothing looks changed.
   * The other is that every changed repository turned out to be unreviewable - a repository
   * whose pull request is open but whose worktree has been reclaimed reads as changed and has
   * no checkout left to read evidence from. Each unreviewable repository is reported on its
   * own before that point, because "changed and cannot be reviewed" is a different fact from
   * "not changed" and absorbing it into this fallback is how the primary's untouched checkout
   * came to be reviewed in place of a repository that really had work.
   *
   * The fallback itself is deliberate either way: a turn that settled with nothing reviewable
   * is exactly when the review should still run - the completion boundary keeps an owner, the
   * `pull_request` action can still ask for the pull request the agent has not opened, and a
   * session that completes with no review anywhere is the failure this phase exists to
   * prevent.
   */
  private repoRunTargets(session: Session, anchor: WorkflowBinding, verifySiblingWorktrees = false): WorkflowBinding[] {
    // A sibling binding submitted directly reviews its own repository and nothing else. Only
    // the conversation's own binding fans out, so a manual resubmission of repo B's run can
    // never quietly start repo A's. Falsy reads as the session's own, the same rule
    // `workflowCheckoutPath` states: absent means the conversation's checkout.
    if (anchor.repoRoot) return [anchor];
    const task = this.registry.taskForSession(session.id, session.cwd);
    if (!task || task.extraRepos.length === 0) return [anchor];
    // Durable reads rather than the in-memory projection, and the same two the completion
    // quorum uses: the primary's pull request lives on the work-episode binding and each
    // secondary's on its own `work_episode_prs` row.
    const extraRepos = taskReposFor(task.id);
    const primaryPr = primaryRepoPrForTask(task.id);
    const reviewable = taskRepoStatuses({ ...task, extraRepos }, (ref) => ({
      prUrl: ref.role === "primary"
        ? primaryPr.prUrl
        : extraRepos[ref.position - 1]?.prUrl ?? null,
      headSha: this.registry.worktreeHead(ref.worktreePath),
    })).filter((status) => status.verdict !== "unchanged");
    const targets: WorkflowBinding[] = [];
    for (const { ref } of reviewable) {
      const binding = ref.role === "primary" ? anchor : this.ensureRepoBinding(anchor, ref);
      if (binding) {
        // A sibling binding owns one checkout. Moving the task's worktree cannot transfer
        // an active repair or a completed publication to that new checkout.
        if (verifySiblingWorktrees && ref.role === "secondary" && (!ref.worktreePath || !binding.sessionCwd
          || canonicalWorktreePath(binding.sessionCwd) !== canonicalWorktreePath(ref.worktreePath))) {
          throw new Error(`Foreman completion repository ownership changed for ${ref.repoRoot}: rebind the workflow to the current worktree`);
        }
        targets.push(binding);
        continue;
      }
      // A repository this task CHANGED that cannot be reviewed, which is not the same thing
      // as a repository that was not changed and must not be folded into it silently.
      //
      // It is reachable: `repoChangeVerdict` reads an open pull request as changed before it
      // looks at the worktree at all, and a worktree can be reclaimed while its pull request
      // is still open - `releasedTaskResources` nulls `worktree_path` and leaves the
      // `work_episode_prs` row alone. There is then genuinely nothing to review: evidence
      // capture reads a checkout, and this repository no longer has one.
      //
      // So it is REPORTED rather than absorbed. The alternative this replaced was worse than
      // useless - it fell through to reviewing the primary's untouched checkout, which is
      // both a review of a repository that did not change and no review of the one that did.
      console.error(
        `[workflow] cannot review ${ref.repoRoot} for task ${task.id}: `
        + "it has work on this task but no worktree is recorded for it",
      );
    }
    // The fallback, and now the ONLY reason for it: nothing on this task can be reviewed.
    // Either nothing looks changed, or the only changed repositories are ones whose checkouts
    // are gone. A turn that settled having apparently touched nothing is exactly when the
    // review should still run - the completion boundary keeps an owner, the `pull_request`
    // action can still ask for a pull request the agent has not opened, and a session that
    // completes with no review anywhere is the failure this phase exists to prevent.
    return targets.length > 0 ? targets : [anchor];
  }

  /**
   * The active binding that reviews one secondary repository of this conversation, created if
   * this is the first turn that changed it.
   *
   * Everything but the repository is cloned from the conversation's own binding, and each
   * clone matters. The immutable workflow VERSION, so sibling runs review against the same
   * published graph an operator or the dispatch chose. The trigger mode, so the Foreman
   * completion boundary claims all of them or none. The delivery mode, because delivery
   * consent is a property of the PANE - one session, one allowlisted cwd - and not of the
   * repository being read. And `maxRepairRounds`, which the run copies at creation, so each
   * repository then spends its own budget: a finding in repo A restarts A's graph alone.
   *
   * `sessionCwd`/`sessionRepoRoot` are the secondary's worktree and root rather than the
   * session's. That is what scopes evidence capture, check execution, the capture root and
   * the Inspector gate's adoption match to this repository without any of them knowing why.
   */
  private ensureRepoBinding(anchor: WorkflowBinding, ref: TaskRepoRef): WorkflowBinding | null {
    const existing = this.store.activeBindingForNoteRepo(anchor.noteKey, ref.repoRoot);
    if (existing) return existing;
    // No worktree means nothing to read evidence from. Skipped rather than bound to the
    // session's cwd, which would review the primary's changes twice under another repo's name.
    if (!ref.worktreePath || !anchor.sessionId) return null;
    try {
      const created = this.store.insertBinding({
        id: randomUUID(),
        workflowVersionId: anchor.workflowVersionId,
        noteKey: anchor.noteKey,
        sessionId: anchor.sessionId,
        sessionAgent: anchor.sessionAgent,
        sessionName: anchor.sessionName,
        sessionCwd: ref.worktreePath,
        sessionRepoRoot: ref.repoRoot,
        repoRoot: ref.repoRoot,
        triggerMode: anchor.triggerMode,
        deliveryMode: anchor.deliveryMode,
        maxRepairRounds: anchor.maxRepairRounds,
        judgeRepairPolicy: anchor.judgeRepairPolicy ?? null,
        now: Date.now(),
      });
      this.publishBinding(created.id);
      return created;
    } catch (error) {
      // Lost the insert to a concurrent trigger on the same conversation - the widened
      // active-binding index refusing exactly what it exists to refuse. Re-read rather than
      // fail: the sibling that won created the binding this call wanted.
      if (String(error).includes("UNIQUE")) {
        return this.store.activeBindingForNoteRepo(anchor.noteKey, ref.repoRoot);
      }
      throw error;
    }
  }

  updateBinding(
    id: string,
    input: UpdateWorkflowBinding,
    now = Date.now(),
  ): WorkflowRuntimeMutation<WorkflowBinding> {
    const binding = this.store.getBinding(id);
    if (!binding) return { ok: false, reason: "not_found", message: "No such workflow binding" };
    if (input.checkDefault) {
      if (!featureEnabled(WORKFLOW_CHECK_CONTROLS_FLAG_ID) || binding.state === "archived" || Object.keys(input).length !== 1) {
        return { ok: false, reason: "conflict", message: "Change only a check default on an available binding with Workflow check controls enabled." };
      }
      const { nodeId, disabled } = input.checkDefault;
      const checks = this.store.getWorkflowVersionById(binding.workflowVersionId)?.graph.nodes.filter(node => node.kind === "check");
      if (!checks?.some(node => node.id === nodeId)) {
        return { ok: false, reason: "not_found", message: "Select a Command on this binding's pinned workflow." };
      }
      const defaultDisabledNodeIds = checks.map(node => node.id)
        .filter(id => id === nodeId ? disabled : binding.defaultDisabledNodeIds?.includes(id));
      const updated = this.store.updateBinding(id, { defaultDisabledNodeIds }, now);
      if (!updated) return { ok: false, reason: "not_found", message: "No such workflow binding" };
      this.publishBinding(id);
      return { ok: true, value: updated };
    }
    if (this.pendingLiveHandoff(binding)) {
      return { ok: false, reason: "conflict", message: "Retry or skip the pending workflow handoff before changing this binding." };
    }
    if (this.store.activeRunForBinding(id)) {
      return {
        ok: false,
        reason: "run_active",
        message: "Binding modes and round limits cannot change while a run is active",
        current: binding,
      };
    }
    const triggerMode = input.triggerMode ?? binding.triggerMode;
    const deliveryMode = input.deliveryMode ?? binding.deliveryMode;
    const state = input.state ?? binding.state;
    if (state === "active" && binding.state !== "active") {
      return {
        ok: false,
        reason: "conflict",
        message: "A paused or orphaned workflow binding must be explicitly reattached",
        current: binding,
      };
    }
    if (state === "active") {
      const session = binding.sessionId ? this.registry.getSession(binding.sessionId) : undefined;
      if (!session || session.state === "exited") {
        return { ok: false, reason: "session_unavailable", message: "The selected session is not live" };
      }
      const prerequisite = this.bindingModeBlock(session, triggerMode, deliveryMode);
      if (prerequisite) return prerequisite;
    }
    const updated = this.store.updateBinding(id, input, now);
    if (updated) this.publishBinding(updated.id);
    return updated
      ? { ok: true, value: updated }
      : { ok: false, reason: "not_found", message: "No such workflow binding" };
  }

  archiveBinding(id: string, now = Date.now()): WorkflowRuntimeMutation<WorkflowBinding> {
    const running = this.runningAttemptIdsForBinding(id);
    const archived = this.store.archiveBindingAndCancel(id, now);
    if (archived) this.engine.stopCheckAttempts(running);
    if (archived?.cancelledRunId) this.publishRun(archived.cancelledRunId);
    if (archived) this.publishBinding(archived.binding.id);
    return archived
      ? { ok: true, value: archived.binding }
      : { ok: false, reason: "not_found", message: "No such workflow binding" };
  }

  /** A workflow's name, for a shaper's view of the task's after-work step. Null when unknown. */
  workflowName(workflowId: string): string | null {
    return this.store.getWorkflow(workflowId)?.name ?? null;
  }

  /** Whether the selected current immutable version can consume visual evidence. */
  supportsImageEvidence(workflowId: string): boolean {
    const workflow = this.store.getWorkflow(workflowId);
    const version = workflow?.currentVersionId
      ? this.store.getWorkflowVersionById(workflow.currentVersionId)
      : null;
    return Boolean(version && versionSupportsWorkflowEvidence(version));
  }

  /** Current PR ownership for planning, independent of whether the graph has a Persona. */
  planPublicationContext(sessionId: string): PlanPublicationContext {
    const session = this.registry.getSession(sessionId);
    if (!session || session.state === "exited") {
      return { owner: "unavailable", reason: "The planning session is not live" };
    }
    const key = noteKeyFor(session);
    const task = this.registry.taskForSession(session.id, session.cwd);
    return this.planPublicationContextForNote(key, Boolean(task?.workflowId));
  }

  /** Recovery resolves the same binding authority from the durable task episode. */
  taskPlanPublicationContext(taskId: string): PlanPublicationContext {
    const task = this.registry.getTask(taskId);
    const episode = this.registry.workEpisodeForTask(taskId);
    if (!task || !episode || task.sessionId !== episode.sessionId) return { owner: "unavailable", reason: "The planning task's work episode is unavailable" };
    return this.planPublicationContextForNote(episode.agentSessionId || episode.sessionId, Boolean(task.workflowId));
  }

  private planPublicationContextForNote(key: string, workflowSelected: boolean): PlanPublicationContext {
    const binding = this.store.activeBindingForNote(key);
    if (binding) {
      if (!this.store.getWorkflowVersionById(binding.workflowVersionId)) {
        return { owner: "unavailable", reason: "The bound workflow version is unavailable" };
      }
      return {
        owner: "workflow", bindingId: binding.id, workflowVersionId: binding.workflowVersionId,
        triggerMode: binding.triggerMode,
      };
    }
    const previous = this.store.latestBindingForNote(key);
    if (previous && previous.state !== "archived") {
      return { owner: "unavailable", reason: "The workflow binding is paused or orphaned; resolve its ownership before publication" };
    }
    if (!previous && workflowSelected) {
      return { owner: "unavailable", reason: "The task selected a workflow but its binding has not been established" };
    }
    return { owner: "skill" };
  }

  /** The same live authority for agent registration and Foreman's evidence obligation. */
  agentEvidenceBinding(sessionId: string): WorkflowBinding | null {
    const session = this.registry.getSession(sessionId);
    if (!session || session.state === "exited") return null;
    const binding = this.store.activeBindingForNote(noteKeyFor(session));
    const version = binding ? this.store.getWorkflowVersionById(binding.workflowVersionId) : null;
    return binding && version && versionSupportsWorkflowEvidence(version) ? binding : null;
  }

  /** Foreman's diff is the session checkout. Sibling repositories have their own submissions. */
  completionOperatorAnswers(sessionId: string): WorkflowRuntimeMutation<WorkflowOperatorAnswer[]> {
    const session = this.registry.getSession(sessionId);
    if (!session || session.state === "exited") {
      return { ok: false, reason: "session_unavailable", message: "No such live workflow session" };
    }
    const binding = this.store.activeBindingForNote(noteKeyFor(session));
    const run = binding?.sessionId === sessionId ? this.store.activeRunForBinding(binding.id) : null;
    const answers = binding && run?.intent
      ? this.operatorAnswers(sessionId, run.intent, run.id, binding)
      : [];
    return answers
      ? { ok: true, value: answers }
      : { ok: false, reason: "conflict", message: WORKFLOW_OPERATOR_ANSWERS_TOO_LARGE };
  }

  private *recordedRunDecisions(runId: string, binding: WorkflowBinding) {
    for (const { event, recordingOrder } of this.store.recordedOperatorDecisionEvents(runId)) {
      const decision = WorkflowRunDecisionSchema.parse(event.payload);
      const record = { ...decision, scope: decision.scope ?? {
        runId, repositoryRoot: binding.repoRoot || binding.sessionRepoRoot || null,
      } };
      yield { record, recordingOrder };
    }
  }

  private operatorAnswers(sessionId: string, intent: WorkflowRunIntentSnapshot,
    runId: string, binding: WorkflowBinding, extra: WorkflowOperatorAnswer[] = []) {
    const answers: { record: WorkflowOperatorAnswer; recordingOrder: number | null }[] = [];
    let bytes = 2;
    const session = this.registry.getSession(sessionId);
    const taskId = this.registry.taskForSession(sessionId, session?.cwd ?? binding.sessionCwd ?? null)?.id ?? null;
    const sources = [
      loadWorkflowOperatorAnswers(runId, sessionId, intent.frozenAt, intent.decisionOrderAtFreeze, taskId),
      this.recordedRunDecisions(runId, binding),
      extra.map(record => ({ record, recordingOrder: Number.MAX_SAFE_INTEGER })),
    ];
    for (const source of sources) {
      for (const answer of source) {
        bytes += Buffer.byteLength(JSON.stringify(answer.record)) + (answers.length ? 1 : 0);
        if (bytes > WORKFLOW_OPERATOR_ANSWERS_BYTES) return null;
        answers.push(answer);
      }
    }
    // Legacy answers predate the shared sequence. Keep them first in timestamp order.
    return answers.sort((a, b) => (a.recordingOrder ?? 0) - (b.recordingOrder ?? 0)
      || a.record.answeredAt - b.record.answeredAt).map(answer => answer.record);
  }

  private operatorAnswersFreshness(run: WorkflowRun, binding: WorkflowBinding, captured: WorkflowSubmission | string):
    { kind: "changed" | "unavailable"; message: string } | null {
    if (!run.intent || !binding.sessionId) return null;
    let capturedDigest: string;
    if (typeof captured === "string") {
      capturedDigest = captured;
    } else {
      const context = captured.context;
      const records = context && typeof context === "object" && !Array.isArray(context) ? context.operatorAnswers : undefined;
      const parsed = WorkflowOperatorAnswersSchema.safeParse(records === undefined ? [] : records);
      if (!parsed.success) {
        return { kind: "unavailable", message: "The captured decision history could not be read. Resubmit to capture it again." };
      }
      capturedDigest = operatorAnswersDigest(parsed.data);
    }
    try {
      const current = this.operatorAnswers(binding.sessionId, run.intent, run.id, binding);
      if (current === null) return { kind: "unavailable", message: WORKFLOW_OPERATOR_ANSWERS_TOO_LARGE };
      if (operatorAnswersDigest(current) === capturedDigest) return null;
      return { kind: "changed", message: "Operator decisions changed after capture. Resubmit to review the current decisions." };
    } catch {
      return { kind: "unavailable", message: "The current decision history could not be read. Resubmit to capture it again." };
    }
  }

  private externalFeedbackDecisionsChanged(run: WorkflowRun, binding: WorkflowBinding, latest: WorkflowSubmission | null): boolean {
    return run.status === "waiting_for_session" && run.currentPhase === "persona_feedback"
      && latest?.status === "waiting_for_session"
      && this.operatorAnswersFreshness(run, binding, latest)?.kind === "changed";
  }

  /** Record a requirement decision on this run with no need for an open review. */
  recordOperatorDecision(runId: string, input: RecordWorkflowDecision, now = Date.now()): WorkflowRuntimeMutation<WorkflowOperatorAnswer> {
    const run = this.store.getRun(runId);
    if (!run) return { ok: false, reason: "not_found", message: "No such workflow run" };
    const binding = this.store.getBinding(run.bindingId);
    if (!binding) return { ok: false, reason: "not_found", message: "The run binding is missing" };
    for (const { record: decision } of this.recordedRunDecisions(runId, binding)) {
      if (decision.decisionId !== input.requestId) continue;
      return decision.answer === input.decision
        ? { ok: true, value: decision, idempotent: true }
        : { ok: false, reason: "conflict", message: "This request ID already recorded a different decision" };
    }
    const session = binding.sessionId ? this.registry.getSession(binding.sessionId) : null;
    if (runIsTerminal(run) || !run.intent || binding.state !== "active"
        || !session || session.state === "exited" || binding.noteKey !== noteKeyFor(session)) {
      return { ok: false, reason: "conflict", message: "Decisions can be recorded on an active run with frozen intent and an attached session" };
    }
    const decision = { decisionId: input.requestId, answeredAt: now, answer: input.decision,
      scope: { runId, repositoryRoot: binding.repoRoot || binding.sessionRepoRoot || null } };
    if (!WorkflowRunDecisionSchema.safeParse(decision).success) {
      return { ok: false, reason: "conflict", message: "The complete decision exceeds the run event size limit" };
    }
    if (!this.operatorAnswers(session.id, run.intent, runId, binding, [decision])) {
      return { ok: false, reason: "conflict", message: WORKFLOW_OPERATOR_ANSWERS_TOO_LARGE };
    }
    this.store.appendEvent(run.id, "operator_decision_recorded", decision, now);
    this.publishRun(run.id);
    return { ok: true, value: decision };
  }

  /** Resume obligations include secondary repository bindings and exited projections. */
  resumeNeedsEvidence(session: Pick<Session, "id" | "agentSessionId">): boolean {
    const noteKey = noteKeyFor(session);
    return this.store.listBindings().some((binding) => {
      if (binding.noteKey !== noteKey || binding.state !== "active") return false;
      const version = this.store.getWorkflowVersionById(binding.workflowVersionId);
      return Boolean(version && versionSupportsWorkflowEvidence(version));
    });
  }

  /**
   * Session-attributed intake used by the bundled Mission MCP tool.
   *
   * The ACTIVE BINDING is the authority, exactly as it is for the browser's own staging and
   * for reattached history - and not `tasks.workflow_id`. A workflow reaches a conversation
   * two ways: selected before dispatch, which writes that column and arms the binding through
   * `bindDispatchedTaskWorkflow`, or attached by an operator to a session that is already
   * running, which writes only the binding because dispatch-time intent is not a record of
   * what a live conversation is doing. Reading the column therefore refused every manually
   * attached conversation with `workflow_unbound` while its Persona repair round was asking
   * that same agent for evidence by name (see `testEvidenceRepairRecipe`) - a demand the
   * daemon then would not accept, and the reported defect.
   *
   * Dropping the column also drops the task-versus-binding workflow equality check with it,
   * which could only ever refuse a conversation whose real binding is the one about to
   * consume the evidence. Staging is keyed on `binding.noteKey`, so the binding is what the
   * evidence belongs to; agreeing with a task's earlier intent adds nothing to that.
   *
   * The task is still consulted, for the one thing it is authoritative about: which
   * checkouts this work was issued. `scoutRepoSlots` resolves the slot vocabulary from it, so
   * a multi-repo task keeps issuing `repo-02` and beyond. With no live task - a bound
   * conversation that is not a task's, or one whose task has already settled while its repair
   * rounds continue - the session's own checkout is the single slot, the same fallback the
   * other two staging paths use.
   */
  async stageAgentEvidence(
    sessionId: string,
    evidence: {
      images: readonly WorkflowAgentEvidenceLocator[];
      artifacts?: readonly WorkflowAgentTextEvidenceLocator[];
      commandOutputs?: readonly WorkflowAgentCommandEvidenceLocator[];
      coverage?: readonly WorkflowEvidenceCoverageClaim[];
      withdrawClientCriterionIds?: readonly string[];
      withdrawClientItemIds?: readonly string[];
    },
    now = Date.now(),
  ): Promise<WorkflowStagedEvidenceList> {
    const session = this.registry.getSession(sessionId);
    if (!session || session.state === "exited") {
      throw new WorkflowImageEvidenceError("session_unavailable", "The evidence session is not live", 404);
    }
    const binding = this.agentEvidenceBinding(sessionId);
    if (!binding) {
      throw new WorkflowImageEvidenceError(
        "workflow_unbound",
        "This session does not have an active Persona workflow binding",
        403,
      );
    }
    const activeTask = this.registry.taskForSession(session.id, session.cwd);
    const task = activeTask ?? {
      repoRoot: session.repoRoot ?? session.cwd ?? "",
      worktreePath: session.cwd,
      baseSha: null,
      extraRepos: [],
    };
    const goal = this.registry.getGoal(session.id);
    const episodeKey = resolvedSessionIntent(goal)?.episodeKey;
    const root = activeTask?.worktreePath ?? session.cwd;
    return stageAgentWorkflowEvidence({
      episodeKey,
      // File inspection can outlast the binding or episode. Check both before
      // applying withdrawals, recording a refusal or crediting a retry.
      liveOriginBinding: () => {
        const current = this.agentEvidenceBinding(sessionId);
        if (!current || current.noteKey !== binding.noteKey || current.id !== binding.id ||
            current.workflowVersionId !== binding.workflowVersionId) return null;
        return resolvedSessionIntent(this.registry.getGoal(sessionId))?.episodeKey === episodeKey ? current : null;
      },
      continuationContract: this.store.bindingHasRun(binding.id) ? null
        : evidenceContract(activeTask, binding, goal, root && canonicalWorktreePath(root)),
      store: this.store,
      noteKey: binding.noteKey,
      task,
      fallbackRoot: session.cwd,
      images: evidence.images,
      artifacts: evidence.artifacts,
      commandOutputs: evidence.commandOutputs,
      coverage: evidence.coverage,
      withdrawClientCriterionIds: evidence.withdrawClientCriterionIds,
      withdrawClientItemIds: evidence.withdrawClientItemIds,
      now,
    });
  }

  stagedEvidence(bindingId: string): WorkflowStagedEvidenceList | null {
    const binding = this.store.getBinding(bindingId);
    return binding ? this.store.listWorkflowEvidence(binding.noteKey) : null;
  }

  private async stageCoverageForLiveSession(
    session: Session,
    noteKey: string,
    coverage: readonly WorkflowEvidenceCoverageClaim[],
    now: number,
  ): Promise<WorkflowStagedEvidenceList> {
    const activeTask = this.registry.taskForSession(session.id, session.cwd);
    const task = activeTask ?? {
      repoRoot: session.repoRoot ?? session.cwd ?? "",
      worktreePath: session.cwd,
      baseSha: null,
      extraRepos: [],
    };
    return stageAgentWorkflowEvidence({
      store: this.store,
      noteKey,
      task,
      fallbackRoot: session.cwd,
      images: [],
      coverage,
      now,
      episodeKey: resolvedSessionIntent(this.registry.getGoal(session.id))?.episodeKey ?? null,
    });
  }

  async stageCoverage(
    bindingId: string,
    coverage: readonly WorkflowEvidenceCoverageClaim[],
    now = Date.now(),
  ): Promise<WorkflowStagedEvidenceList | null> {
    const binding = this.store.getBinding(bindingId);
    const session = binding?.sessionId ? this.registry.getSession(binding.sessionId) : undefined;
    if (!binding || binding.state !== "active" || !session || session.state === "exited") return null;
    return this.stageCoverageForLiveSession(session, binding.noteKey, coverage, now);
  }

  async stageCoverageForSession(
    sessionId: string,
    coverage: readonly WorkflowEvidenceCoverageClaim[],
    now = Date.now(),
  ): Promise<WorkflowStagedEvidenceList | null> {
    const session = this.registry.getSession(sessionId);
    if (!session || session.state === "exited") return null;
    return this.stageCoverageForLiveSession(session, noteKeyFor(session), coverage, now);
  }

  /**
   * Conversation-owned staging before a binding exists.
   *
   * The initial dashboard composer must inspect the same packet `createBinding` will attach
   * to this conversation. Resolving the note key from the live session here keeps that
   * ownership decision in the daemon and avoids making the browser invent a provisional
   * binding solely to list or remove evidence. Foreman's registered view also includes
   * this conversation's reserved items without returning them to the editable tray.
   */
  stagedEvidenceForSession(
    sessionId: string,
    view: "staged" | "registered" = "staged",
  ): WorkflowSessionEvidenceList | null {
    const session = this.registry.getSession(sessionId);
    if (!session || session.state === "exited") return null;
    const binding = this.agentEvidenceBinding(sessionId);
    const episode = view === "registered" && binding && resolvedSessionIntent(this.registry.getGoal(sessionId))?.episodeKey;
    return {
      ...this.store.listWorkflowEvidence(noteKeyFor(session), view),
      registrationEligible: binding !== null,
      ...(episode && this.store.textRegistrationBlocked(binding, episode) ? { artifactAggregateBlocked: true } : {}),
    };
  }

  /** Synchronous identity checks also run at the claim's transaction boundary. */
  private continuationCandidate(sessionId: string, registered: WorkflowSessionEvidenceList | null) {
    if (!registered?.registrationEligible) return null;
    const goal = this.registry.getGoal(sessionId);
    const source = continuationSource(goal);
    if (!source || !goal) return null;
    const items = [...registered.images, ...registered.artifacts];
    if (!items.length || items.some(item => item.episodeKey !== source)) return null;
    const binding = this.agentEvidenceBinding(sessionId);
    const session = this.registry.getSession(sessionId);
    if (!session || !binding || this.store.bindingHasRun(binding.id)) return null;
    const task = this.registry.taskForSession(sessionId, session.cwd);
    const checkout = task?.worktreePath ?? session.cwd;
    if (!checkout) return null;
    const root = canonicalWorktreePath(checkout);
    const contract = evidenceContract(task, binding, goal, root);
    const receipt = this.store.continuationReceipt(binding.noteKey, source, root);
    if (!contract || !receipt || packetDigest(contract, root, registered) !== receipt.packet) return null;
    const note = this.registry.getGoalSteering(sessionId, goal.promptRevision).at(-1);
    if (note?.revision !== goal.promptRevision || note.instruction !== "continue" || note.rationale !== goal.rationale) return null;
    const episodeKey = resolvedSessionIntent(goal)!.episodeKey;
    return { sourceEpisode: source, episodeKey, root, checkout: receipt.checkout,
      packet: continuationDigest([receipt.packet, receipt.checkout, episodeKey]) };
  }

  async completionEvidence(sessionId: string): Promise<WorkflowSessionEvidenceList | null> {
    const registered = this.stagedEvidenceForSession(sessionId, "registered");
    const candidate = this.continuationCandidate(sessionId, registered);
    if (!candidate || !registered) return registered;
    const { root, sourceEpisode, episodeKey, packet } = candidate;
    const checkout = await checkoutDigest(root);
    const status = checkout === null ? "unavailable" : checkout !== candidate.checkout ? "stale"
      : await continuationFileStatus(root, registered);
    const fresh = this.stagedEvidenceForSession(sessionId, "registered");
    if (fresh && this.continuationCandidate(sessionId, fresh)?.packet === packet) {
      fresh.continuation = { sourceEpisode, episodeKey, packet, status };
    }
    return fresh;
  }

  removeStagedEvidence(
    bindingId: string,
    clientItemId: string,
    now = Date.now(),
  ): WorkflowStagedEvidenceList | null {
    const binding = this.store.getBinding(bindingId);
    return binding
      ? this.store.removeWorkflowEvidence(binding.noteKey, clientItemId, now)
      : null;
  }

  removeStagedEvidenceForSession(
    sessionId: string,
    clientItemId: string,
    now = Date.now(),
  ): WorkflowStagedEvidenceList | null {
    const session = this.registry.getSession(sessionId);
    return session && session.state !== "exited"
      ? this.store.removeWorkflowEvidence(noteKeyFor(session), clientItemId, now)
      : null;
  }

  removeStagedCoverage(
    bindingId: string,
    clientCriterionId: string,
    now = Date.now(),
  ): WorkflowStagedEvidenceList | null {
    const binding = this.store.getBinding(bindingId);
    return binding
      ? this.store.removeWorkflowEvidenceCoverage(binding.noteKey, clientCriterionId, now)
      : null;
  }

  removeStagedCoverageForSession(
    sessionId: string,
    clientCriterionId: string,
    now = Date.now(),
  ): WorkflowStagedEvidenceList | null {
    const session = this.registry.getSession(sessionId);
    return session && session.state !== "exited"
      ? this.store.removeWorkflowEvidenceCoverage(noteKeyFor(session), clientCriterionId, now)
      : null;
  }

  reattachRetainedEvidence(
    bindingId: string,
    locator: WorkflowRetainedEvidenceLocator,
    now = Date.now(),
  ): WorkflowStagedEvidenceList {
    const binding = this.store.getBinding(bindingId);
    const session = binding?.sessionId ? this.registry.getSession(binding.sessionId) : undefined;
    const activeTask = session ? this.registry.taskForSession(session.id, session.cwd) : undefined;
    const image = this.store.submissionImageRecord(locator.imageId);
    const version = binding ? this.store.getWorkflowVersionById(binding.workflowVersionId) : null;
    if (
      !binding
      || binding.state !== "active"
      || !session
      || session.state === "exited"
      || !image
      || binding.noteKey !== noteKeyFor(session)
      || !this.store.ownsRetainedEvidence(binding, image.submissionId)
      || this.store.bindingOwnerRefusal(binding, session.id, binding.noteKey)
      || !version?.graph.nodes.some((node) => node.kind === "persona")
    ) {
      throw new WorkflowImageEvidenceError(
        "image_ownership",
        "This image belongs to a different conversation or an earlier review. Register fresh evidence.",
        403,
      );
    }
    const task = activeTask ?? {
      repoRoot: session.repoRoot ?? session.cwd ?? "",
      worktreePath: session.cwd,
      baseSha: null,
      extraRepos: [],
    };
    return stageRetainedWorkflowEvidence({
      store: this.store,
      noteKey: binding.noteKey,
      task,
      fallbackRoot: session.cwd,
      locator,
      now,
      episodeKey: resolvedSessionIntent(this.registry.getGoal(session.id))?.episodeKey ?? null,
    });
  }

  private stageSubmitEvidence(
    bindingId: string,
    images: readonly WorkflowUploadEvidenceLocator[],
    now: number,
  ): void {
    if (images.length === 0) return;
    const binding = this.store.getBinding(bindingId);
    const session = binding?.sessionId ? this.registry.getSession(binding.sessionId) : undefined;
    const activeTask = session ? this.registry.taskForSession(session.id, session.cwd) : undefined;
    const version = binding ? this.store.getWorkflowVersionById(binding.workflowVersionId) : null;
    if (
      !binding
      || binding.state !== "active"
      || !session
      || session.state === "exited"
      || !version?.graph.nodes.some((node) => node.kind === "persona")
    ) {
      throw new WorkflowImageEvidenceError(
        "workflow_unbound",
        "Browser evidence requires a live Persona workflow binding",
        403,
      );
    }
    const task = activeTask ?? {
      repoRoot: session.repoRoot ?? session.cwd ?? "",
      worktreePath: session.cwd,
      baseSha: null,
      extraRepos: [],
    };
    stageUploadedWorkflowEvidenceSync({
      store: this.store,
      noteKey: binding.noteKey,
      task,
      fallbackRoot: session.cwd,
      images,
      now,
      episodeKey: resolvedSessionIntent(this.registry.getGoal(session.id))?.episodeKey ?? null,
    });
  }

  async submit(
    bindingId: string,
    input: SubmitWorkflow,
    now = Date.now(),
  ): Promise<WorkflowRuntimeMutation<WorkflowSubmitResult>> {
    const prepared = this.prepareSubmit(bindingId, input, now);
    if (!prepared.ok) return prepared;
    const { lead, siblings } = prepared.value;
    const value = { run: lead.run, submission: lead.submission };
    // The lead's capture promise is created BEFORE the fan-out, exactly as the Foreman
    // completion path creates its own, so the lead takes the conversation's capture lock
    // first and the siblings queue behind it. That lock is FIFO, and this call is awaited: a
    // lead that joined the queue last would put one sequential evidence capture - a git read,
    // and possibly a compaction - per ATTACHED REPOSITORY on the request path.
    const leadCapture = prepared.idempotent
      ? null
      : this.captureAndActivate(lead.binding, lead.run, lead.submission, lead.previousFingerprint);
    // The fan-out happens BEFORE the lead's idempotency is answered, and is never gated on
    // it. `idempotent` here is the LEAD's own answer and says nothing about the siblings,
    // which are only ever runs this call freshly created - `prepareSubmit` skips an
    // idempotent non-lead entirely. Returning early on the lead therefore stranded a
    // genuinely new sibling run in `capturing` for ever: durable, published, gating its
    // repository's pull request, and never captured.
    this.activateSiblingRuns(siblings);
    if (!leadCapture) return { ok: true, value, idempotent: true };
    // The lead is awaited, exactly as the one run always was, so a caller still gets an
    // activated run back. Siblings capture in the background: they are serialized behind the
    // lead by the conversation's capture lock, and holding an operator's request open for one
    // git read per attached repository buys nothing.
    return leadCapture;
  }

  /**
   * Make a manual submission durable, then let capture continue outside the request.
   *
   * The returned run is deliberately still `capturing`. The dashboard can open that run
   * immediately, and every later transition continues through the ordinary run event path.
   */
  enqueueSubmit(
    bindingId: string,
    input: SubmitWorkflow,
    now = Date.now(),
  ): WorkflowRuntimeMutation<WorkflowSubmitResult> {
    const prepared = this.prepareSubmit(bindingId, input, now);
    if (!prepared.ok) return prepared;
    const { lead, siblings } = prepared.value;
    const value = { run: lead.run, submission: lead.submission };
    // Created before the fan-out for the ordering reason `submit` gives: the capture lock is
    // FIFO, and the lead is the run this call hands back for the operator to watch.
    const leadCapture = prepared.idempotent
      ? null
      : this.captureAndActivate(lead.binding, lead.run, lead.submission, lead.previousFingerprint);
    // And the fan-out still runs before the lead's idempotency is answered, for the reason
    // `submit` gives above: these are freshly created runs whatever the lead's own answer was.
    this.activateSiblingRuns(siblings);
    if (!leadCapture) return { ok: true, value, idempotent: true };
    this.trackBackgroundTask(leadCapture.then(() => undefined));
    return { ok: true, value };
  }

  /**
   * Capture and activate the runs of a turn's other repositories, off the request.
   *
   * Each one is tracked and each one's failure is contained: a capture that throws in repo B
   * must not take down repo A's review or the request that started both. The failure is loud
   * in the log and visible as a run that never left `capturing`, which is what a capture
   * failure has always looked like.
   */
  private activateSiblingRuns(siblings: readonly PreparedWorkflowRun[]): void {
    for (const sibling of siblings) {
      this.trackBackgroundTask(
        this.captureAndActivate(
          sibling.binding,
          sibling.run,
          sibling.submission,
          sibling.previousFingerprint,
        )
          .then(() => undefined)
          .catch((error) => {
            console.error(
              `[workflow] could not start the review of ${sibling.binding.repoRoot}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }),
      );
    }
  }

  /**
   * Make one run durable per repository this turn should review.
   *
   * The LEAD is the run this submission answers with, and it is the first repository in
   * attach order rather than always the primary: a multi-repo task whose primary is untouched
   * gets no primary run at all, so the caller is handed the run that does exist.
   *
   * A target whose binding already has an active run is SKIPPED rather than refused - that
   * repository is already under review, which is the answer this submission wanted. Only when
   * every target is already running is the whole submission refused, which for a single-repo
   * conversation is exactly today's `run_active`, from the same lookup, with the same run
   * attached.
   */
  private prepareSubmit(
    bindingId: string,
    input: SubmitWorkflow,
    now: number,
  ): WorkflowRuntimeMutation<{ lead: PreparedWorkflowRun; siblings: PreparedWorkflowRun[] }> {
    const binding = this.store.getBinding(bindingId);
    if (!binding) return { ok: false, reason: "not_found", message: "No such workflow binding" };
    if (binding.state !== "active") {
      return { ok: false, reason: "inactive_binding", message: "The workflow binding is not active" };
    }
    if (this.pendingLiveHandoff(binding)) {
      return { ok: false, reason: "conflict", message: "Retry or skip the pending workflow handoff before changing this binding." };
    }
    const key = manualWorkflowTriggerKey(binding.id, input.requestId);
    const evidenceGroupKey = `manual:${binding.noteKey}:${input.requestId}`;
    const existing = this.store.submissionByTrigger(key);
    const replayAnchor = existing || this.store.expiredSubmissionReceipt(key);
    const session = binding.sessionId ? this.registry.getSession(binding.sessionId) : undefined;
    const candidates = replayAnchor ? [] : session && session.state !== "exited"
      ? this.repoRunTargets(session, binding) : [binding];
    const targets = candidates.filter(target => target.id === bindingId
      || !this.store.expiredSubmissionReceipt(manualWorkflowTriggerKey(target.id, input.requestId)));
    if (!targets.length) {
      const run = existing && this.store.getRun(existing.runId);
      if (existing && !run) return { ok: false, reason: "not_found", message: "The idempotent run is missing" };
      const group = this.resumeManualCaptureGroup(evidenceGroupKey, now);
      if (!existing || !run) {
        const [lead, ...siblings] = group;
        return lead ? { ok: true, value: { lead, siblings } } : EXPIRED_MANUAL_SUBMISSION;
      }
      const resumedLead = group.find((item) => item.submission.id === existing.id);
      const siblings = group.filter((item) => item.submission.id !== existing.id);
      return resumedLead
        ? { ok: true, value: { lead: resumedLead, siblings } }
        : {
            ok: true,
            value: { lead: { binding, run, submission: existing }, siblings },
            idempotent: true,
          };
    }
    // An intent card waiting for the operator holds the start of a new run, as any open question
    // holds a round (docs/plans/editable-intent, finding F4). The refusal names the card.
    const card = this.registry.openIntentProposal(binding.noteKey);
    if (card) {
      return { ok: false, reason: "intent_proposal_open", message: INTENT_PROPOSAL_OPEN_MESSAGE, current: { reviewId: card.reviewId } };
    }
    let alreadyRunning: WorkflowRun | null = null;
    let replayedLead: PreparedWorkflowRun | undefined;
    let expiredReservation = false;
    // Read BEFORE the loop and before any insert. Every target of this fan-out reviews the
    // same ask, and freezing it once is what makes that literally true rather than three
    // reads that happened to agree.
    const intent = this.freezeRunIntent(binding, now);
    // No conversation to read, so no ask to freeze - and a run created here without one would
    // not be a legacy run, it would be a NEW run silently entitled to the live-read path.
    // Refusing is also the honest answer rather than a stricter one: capture reads the same
    // session through the same compatibility check and would throw on it moments later.
    if (!intent) {
      return {
        ok: false,
        reason: "incompatible_session",
        message: "The workflow binding is not attached to its durable conversation",
      };
    }
    const prepared: PreparedWorkflowRun[] = [];
    const uploads = input.evidence ?? [];
    const reservations = this.store.reserveManualSubmissionGroup(targets.map(target => {
      const triggerKey = manualWorkflowTriggerKey(target.id, input.requestId);
      return {
        run: { id: randomUUID(), binding: target, triggerSource: "manual", triggerKey, now, intent },
        submission: { id: randomUUID(), triggerSource: "manual", triggerKey, evidenceGroupKey, context: {}, evidence: {}, now },
      };
    }), uploads.length ? () => this.stageSubmitEvidence(bindingId, uploads, now) : undefined);
    for (const { binding: target, active, reservation: created } of reservations) {
      if (active) {
        alreadyRunning ??= active;
        continue;
      }
      if ("expired" in created) {
        expiredReservation = true;
        continue;
      }
      const item = { binding: target, run: created.run, submission: created.submission };
      if (created.idempotent) {
        // Lost the insert to a concurrent caller holding the same request id. Only the lead's
        // race is reportable - it is the run this answers with - and a sibling that lost is
        // already being captured by whoever won.
        if (!prepared.length) replayedLead ??= item;
      } else {
        try {
          this.publishRun(created.run.id);
        } catch (error) {
          workflowLog("error", { event: "submission_update_failed", run: created.run.id, error: workflowErrorCode(error) });
        }
        prepared.push(item);
      }
    }
    // An original sibling can be detached before replay. Its group's immutable
    // reservations are independent of which checkouts qualify for a fresh capture.
    const resumed = this.resumeManualCaptureGroup(evidenceGroupKey, now);
    if (resumed.length) prepared.unshift(...resumed);
    else if (replayedLead) prepared.unshift(replayedLead);
    const [lead, ...siblings] = prepared;
    if (!lead) {
      if (expiredReservation && !alreadyRunning) return EXPIRED_MANUAL_SUBMISSION;
      return {
        ok: false,
        reason: "run_active",
        message: "This binding already has an active run",
        current: this.presentRun(alreadyRunning),
      };
    }
    return lead === replayedLead
      ? { ok: true, value: { lead, siblings }, idempotent: true }
      : { ok: true, value: { lead, siblings } };
  }

  private resumeManualCaptureGroup(evidenceGroupKey: string, now: number): PreparedWorkflowRun[] {
    return this.store.listSubmissionsByEvidenceGroup(evidenceGroupKey)
      .flatMap((submission) => {
        if (submission.status !== "failed") return [];
        const memberRun = this.store.getRun(submission.runId);
        const memberBinding = memberRun ? this.store.getBinding(memberRun.bindingId) : null;
        if (!memberRun || !memberBinding) return [];
        const resumed = this.resumeReservedCapture(memberBinding, memberRun, submission, now);
        return resumed ? [resumed] : [];
      });
  }

  /** Resume only the same failed immutable reservation, never a fresh staged set. */
  private resumeReservedCapture(
    binding: WorkflowBinding,
    run: WorkflowRun,
    submission: WorkflowSubmission,
    now: number,
    explicitRetry = false,
  ): PreparedWorkflowRun | null {
    if (submission.round < this.store.reviewStartRound(run.id)) return null;
    const retryReserved = repositoryCaptureRetryAvailable(run, explicitRetry) && binding.state === "active"
      && supportsRepositoryCaptureRetry(binding.id, submission)
      && this.store.latestSubmission(run.id)?.id === submission.id;
    const retryDraftPreflight = run.currentPhase === "capture_error" && binding.state === "active"
      && submission.evidenceFingerprint.startsWith("capturing:")
      && this.store.latestSubmissionIdentity(run.id)?.id === submission.id
      && run.gateState && typeof run.gateState === "object" && !Array.isArray(run.gateState)
      && run.gateState.code === "pull_request_draft_preflight_unavailable";
    const resumed = this.store.resumeCapture(
      run.id,
      submission.id,
      retryReserved || retryDraftPreflight ? [run.currentPhase] : MANUAL_CAPTURE_RESUMABLE_PHASES,
      now,
    );
    if (!resumed) return null;
    const previousFingerprint = this.store.listSubmissions(run.id)
      .filter((candidate) =>
        candidate.round < submission.round
        || (candidate.round === submission.round && candidate.segment < submission.segment))
      .at(-1)?.evidenceFingerprint;
    return {
      binding,
      run: resumed.run,
      submission: resumed.submission,
      previousFingerprint,
    };
  }

  /**
   * Run the built-in review from an operator's explicit Ship it action.
   *
   * This is deliberately separate from `claimCompletion`: that path is Foreman's
   * verified completion boundary. A click is a manual submission. It reuses an existing
   * built-in binding, creates a Manual binding when the conversation has none, and refuses
   * to replace a different workflow the operator already selected.
   */
  async startBuiltinReview(
    sessionId: string,
    input: SubmitWorkflow,
    now = Date.now(),
  ): Promise<WorkflowRuntimeMutation<WorkflowSubmitResult>> {
    const session = this.registry.getSession(sessionId);
    if (!session || session.state === "exited") {
      return { ok: false, reason: "session_unavailable", message: "The selected session is not live" };
    }
    let binding = this.store.activeBindingForNote(noteKeyFor(session));
    if (binding) {
      const version = this.store.getWorkflowVersionById(binding.workflowVersionId);
      if (version?.workflowId !== NO_MISTAKES_REVIEW_WORKFLOW_ID) {
        return {
          ok: false,
          reason: "conflict",
          message: "This conversation already has a different workflow binding. Run it from Workflows.",
          current: binding,
        };
      }
      const active = this.store.activeRunForBinding(binding.id);
      const submission = active ? this.store.latestSubmission(active.id) : null;
      if (active && submission) {
        const resumed = this.resumeReservedCapture(binding, active, submission, now);
        if (resumed) {
          return this.captureAndActivate(
            resumed.binding,
            resumed.run,
            resumed.submission,
            resumed.previousFingerprint,
          );
        }
        return { ok: true, value: { run: active, submission }, idempotent: true };
      }
      return this.submit(binding.id, input, now);
    }

    const workflow = this.get(NO_MISTAKES_REVIEW_WORKFLOW_ID);
    const versionId = workflow?.workflow.currentVersionId ?? null;
    if (!workflow || workflow.workflow.archivedAt !== null || !versionId) {
      return { ok: false, reason: "not_found", message: "The built-in No-Mistakes Review workflow is unavailable" };
    }
    const version = this.store.getWorkflowVersionById(versionId);
    if (!version) {
      return { ok: false, reason: "not_found", message: "The built-in No-Mistakes Review workflow is unavailable" };
    }
    const workflowPolicy = getWorkflowPolicy();
    const deliveryMode = workflowPolicy.liveEnabled
      && repoAllowlisted(session.cwd, session.repoRoot, workflowPolicy.repoAllowlist)
      ? "live"
      : "preview";
    const created = this.createBinding({
      workflowVersionId: version.id,
      sessionId: session.id,
      triggerMode: "manual",
      deliveryMode,
      maxRepairRounds: version.bindingDefaults.maxRepairRounds,
    }, now);
    if (!created.ok) return created;
    binding = created.value;
    return this.submit(binding.id, input, now);
  }

  async skipStage(
    runId: string, input: SkipWorkflowStage, surface: WorkflowStageException["surface"],
    authorized: () => boolean,
  ): Promise<WorkflowRuntimeMutation<{ runId: string; receipt: string }>> {
    const stale = STALE_STAGE_EXCEPTION;
    const replay = (operation: WorkflowStageException) => this.replayStageException(operation,
      isDeepStrictEqual(stageExceptionReplay(operation), input));
    if (!authorized()) return stale;
    const recorded = this.store.stageExceptionForRequest(runId, input.requestId);
    if (recorded) return replay(recorded);
    if (!workflowStageLedgerEnabled()) return stale;
    const offered = () => {
      const result = this.run(runId);
      if (result.kind !== "found") return null;
      const detail = result.detail;
      const offer = stageExceptionOffer(detail);
      if (!offer || !isDeepStrictEqual(offer.parameters, input) || this.pendingLiveHandoff(detail.binding)) return null;
      const session = detail.binding.sessionId && this.registry.getSession(detail.binding.sessionId);
      if (!session || !this.ownsWorkflowCheckout(detail.binding, session)) return null;
      const checkout = workflowCheckoutPath(detail.binding, session);
      if (!checkout || checkout !== detail.binding.sessionCwd) return null;
      if (detail.attempts.some(attempt => attempt.submissionId === offer.attempt.submissionId
        && (attempt.state === "running" || this.options.unresolvedCheckLease?.(attempt.submissionId, attempt.nodeId)))) return null;
      return { detail, offer, checkout };
    };
    const before = offered();
    if (!before) return stale;
    const evidence = this.store.submissionForRepositoryProbe(before.offer.attempt.submissionId)?.probeEvidence;
    const probe = evidence && await this.probeRepository(before.detail.binding, evidence).catch(() => null);
    if (!authorized()) return stale;
    const concurrent = this.store.stageExceptionForRequest(runId, input.requestId);
    if (concurrent) return replay(concurrent);
    if (!workflowStageLedgerEnabled()) return stale;
    if (!probe || this.repositoryUnchangedSince(probe, before.detail.binding, evidence) !== true) {
      return { ok: false, reason: "conflict", message: "The checkout or staged evidence changed. Start a fresh review with the currently enabled stages." };
    }
    const operation = this.store.transact(() => {
      const after = offered();
      if (!after || after.checkout !== before.checkout
        || after.detail.binding.updatedAt !== before.detail.binding.updatedAt
        || after.detail.version?.id !== before.detail.version?.id
        || !isDeepStrictEqual(after.detail.run.disabledNodeIds, before.detail.run.disabledNodeIds)
        || !isDeepStrictEqual(after.offer.attempt, before.offer.attempt)) return null;
      const { detail, offer, checkout } = after;
      const latest = detail.submissions.find(submission => submission.id === offer.attempt.submissionId);
      if (!latest || this.operatorAnswersFreshness(detail.run, detail.binding, latest)) return null;
      const operation: WorkflowStageException = {
        runId, requestId: input.requestId, submissionId: randomUUID(), failedSubmissionId: offer.attempt.submissionId,
        versionId: detail.run.workflowVersionId, stopKey: detail.summary.attention!.stopKey, revision: input.expectedRevision,
        nodeId: offer.node.id, name: verdictAuthor(offer.node), failedAttemptId: offer.attempt.id,
        reason: offer.attempt.failureKind!, repoRoot: detail.binding.repoRoot || detail.binding.sessionRepoRoot!,
        checkout, round: offer.round, failedRound: offer.round - 1, grant: input.grant, acceptedAt: Date.now(),
        actor: "operator", surface, exclusions: offer.exclusions, excludedNodeIds: input.expectedDisabledNodeIds,
      };
      this.store.reserveStageException(operation, detail.run, manualWorkflowTriggerKey(detail.binding.id, input.requestId));
      return operation;
    });
    if (!operation) return stale;
    this.publishRunContained(runId);
    const receipt = this.describeStageException(operation);
    this.queueStageException(operation);
    return { ok: true, value: { runId, receipt } };
  }

  /** Headless retries carry the offer id and target. The reservation holds the original parameters. */
  replayHeadlessStageException(runId: string, requestId: string, nodeId: string, authorized: () => boolean) {
    const operation = this.store.stageExceptionForRequest(runId, requestId);
    if (!operation) return null;
    return this.replayStageException(operation, authorized() && operation.nodeId === nodeId);
  }

  private replayStageException(operation: WorkflowStageException, matches: boolean) {
    if (!matches) return STALE_STAGE_EXCEPTION;
    this.queueStageException(operation);
    return { ok: true, value: { runId: operation.runId, receipt: this.describeStageException(operation) }, idempotent: true } as const;
  }

  private describeStageException(operation: WorkflowStageException): string {
    return stageExceptionReceipt(operation, this.store.getSubmission(operation.submissionId)?.status);
  }

  private queueStageException(operation: WorkflowStageException): void {
    if (this.captureRetryWaits.has(operation.submissionId)) return;
    const run = this.store.getRun(operation.runId);
    const binding = run && this.store.getBinding(run.bindingId);
    const submission = this.store.getSubmission(operation.submissionId);
    if (!run || !binding || !submission || this.captureLocks.has(binding.noteKey) || transferForNote(binding.noteKey)
      || this.store.latestSubmissionIdentity(run.id)?.id !== submission.id) return;
    const reserved = run.status === "capturing" && submission.status === "capturing"
      ? { run, binding, submission }
      : run.currentPhase === "capture_interrupted" ? this.resumeReservedCapture(binding, run, submission, Date.now()) : null;
    if (!reserved) return;
    this.trackBackgroundTask(this.captureAndActivate(reserved.binding, reserved.run, reserved.submission, undefined, true)
      .then(() => undefined).catch(() => {
        workflowLog("error", { event: "stage_exception_capture_failed", run: run.id });
      }));
  }

  private async recoverInspectorSnapshot(
    runId: string, attempt: WorkflowNodeAttempt, snapshot: import("./local-inspector-serial.ts").SnapshotRefusal,
  ): Promise<void> {
    const run = this.store.getRun(runId);
    const latest = this.store.latestSubmission(runId);
    if (!run || run.status !== "blocked" || run.currentPhase !== "command_action_required"
        || latest?.id !== attempt.submissionId) return;
    // The request key deduplicates concurrent deliveries. The resulting root
    // marks the whole retry round, including continuations and daemon restarts.
    const prefix = "inspector-snapshot:";
    const root = latest.segment ? this.store.submissionForRepairRound(runId, latest.round) : latest;
    const binding = this.store.getBinding(run.bindingId);
    const owner = binding?.sessionId && this.registry.getSession(binding.sessionId);
    if (root && !root.triggerKey.startsWith(manualWorkflowTriggerKey(run.bindingId, prefix))
        && latest.round <= run.maxRepairRounds && latest.mode === "full_workflow"
        && owner && owner.state !== "exited" && noteKeyFor(owner) === binding.noteKey
        && !this.store.currentRoundReattachment(runId)) {
      const fields = { run: runId, submission: latest.id, attempt: attempt.id, ...snapshot };
      try {
        const result = await this.resubmit(runId, {
          requestId: prefix + latest.id, expectedSubmissionId: latest.id, resubmitUnchanged: true,
        });
        if (result.ok) {
          workflowLog("info", { event: "inspector_snapshot_retry", ...fields, retried: 1 });
          return;
        }
        workflowLog("warn", { event: "inspector_snapshot_retry", ...fields, error: result.reason });
      } catch (error) {
        workflowLog("warn", { event: "inspector_snapshot_retry", ...fields, error: workflowErrorCode(error) });
      }
    }
    this.publishRun(runId, attempt.id);
  }

  async resubmit(
    runId: string,
    input: ResubmitWorkflow,
    now = Date.now(),
  ): Promise<WorkflowRuntimeMutation<WorkflowSubmitResult>> {
    const run = this.store.getRun(runId);
    if (!run) return { ok: false, reason: "not_found", message: "No such workflow run" };
    if (run.currentPhase === "judge_repair_limit") {
      return { ok: false, reason: "run_not_waiting", message: "Skip the judge that reached its repair limit or cancel this run." };
    }
    const binding = this.store.getBinding(run.bindingId);
    if (!binding) return { ok: false, reason: "not_found", message: "The run binding is missing" };
    if (this.pendingLiveHandoff(binding)) {
      return { ok: false, reason: "unsupported_mode", message: EXTERNAL_MANUAL_ROUND_REFUSAL };
    }
    // Continue in terminal temporarily clears the task's session. Its reservation
    // can wait for the verified transfer, but capture must check the settled owner.
    if (binding.state === "active" && binding.sessionId && !transferProtectsBinding(binding)) {
      const refusal = this.store.bindingOwnerRefusal(binding, binding.sessionId, binding.noteKey);
      if (refusal) return { ok: false, reason: "incompatible_session", message: refusal };
    }
    const external = externallySourced(run) && externalOwnsReview(
      binding.deliveryMode, run.currentPhase, this.store.latestSubmissionMetadata(run.id)?.triggerSource === run.triggerSource,
    );
    const decisionRefresh = run.currentPhase === WORKFLOW_OPERATOR_DECISION_REFRESH_PHASE
      || (external && this.externalFeedbackDecisionsChanged(run, binding, this.store.latestSubmission(run.id)));
    const activeGate = this.gateState(run);
    const activeGateSubmission = activeGate ? this.store.latestSubmission(run.id) : null;
    if (
      activeGate && !decisionRefresh
      && (
        run.status === "waiting_for_new_head"
        || activeGateSubmission?.mode === "inspector_only"
      )
    ) {
      return {
        ok: false,
        reason: "run_not_waiting",
        message: "GitHub Inspector-only repair resumes on a new head or through the confirmed full restart action",
      };
    }
    const key = manualWorkflowTriggerKey(binding.id, input.requestId);
    let existing: WorkflowSubmission | null;
    if (input.captureSubmissionId !== undefined) {
      // This operation addresses a reservation. Even a stale click must never
      // fall through to staging uploads or allocating a fresh repair round.
      existing = this.store.latestSubmission(run.id);
      if (input.evidence?.length || input.resubmitUnchanged || input.expectedSubmissionId
        || !existing || existing.id !== input.captureSubmissionId || binding.state !== "active"
        || !supportsRepositoryCaptureRetry(binding.id, existing) || existing.status === "cancelled"
        || (existing.status === "failed" && !repositoryCaptureRetryAvailable(run))) {
        return { ok: false, reason: "conflict", message: "This submission is no longer eligible for repository capture retry" };
      }
    } else {
      if (this.store.expiredSubmissionReceipt(key)) return EXPIRED_MANUAL_SUBMISSION;
      existing = this.store.submissionByTrigger(key);
    }
    if (external && (!this.store.externalExpectationFor(run.id) || (!decisionRefresh
      && (existing?.runId !== run.id || existing.triggerSource !== "manual")))) {
      return { ok: false, reason: "unsupported_mode", message: EXTERNAL_MANUAL_ROUND_REFUSAL };
    }
    if (existing) {
      if (existing.runId !== run.id) {
        return { ok: false, reason: "conflict", message: "This request belongs to another workflow run" };
      }
      if (existing.round < this.store.reviewStartRound(run.id)) {
        return { ok: false, reason: "conflict", message: "This request predates the current review. Submit a fresh review." };
      }
      const resumed = this.resumeReservedCapture(binding, run, existing, now, input.captureSubmissionId !== undefined);
      if (resumed) {
        return this.captureAndActivate(
          resumed.binding,
          resumed.run,
          resumed.submission,
          resumed.previousFingerprint,
          input.resubmitUnchanged,
        );
      }
      if (
        existing.status === "failed"
        && run.currentPhase === "unchanged_evidence"
      ) {
        if (
          input.resubmitUnchanged && !input.expectedSubmissionId
          && binding.state === "active"
          && run.status === "waiting_for_session"
        ) {
          const version = this.store.getWorkflowVersionById(run.workflowVersionId);
          if (!version || (workflowRequiresRepositoryCapture(version.graph, workflowCapturedLocalInspector(existing.evidence), existing) && !this.store.hasActiveRepositoryClaim(existing.id))) {
            return { ok: false, reason: "conflict", message: "The original submitted checkout is unavailable. Submit a new capture." };
          }
          const revived = this.store.reviveFailedSubmission(
            existing.id,
            run.id,
            "unchanged_evidence",
            now,
          );
          if (!revived) {
            return {
              ok: false,
              reason: "conflict",
              message: "The failed submission changed before it could be revived",
              current: this.store.getSubmission(existing.id),
            };
          }
          this.store.appendEvent(run.id, "resubmit_unchanged_confirmed", {
            submissionId: existing.id,
            triggerKey: existing.triggerKey,
          }, now);
          this.engine.activateSubmission(existing.id);
          const activatedRun = this.store.getRun(run.id) ?? run;
          this.publishRun(activatedRun.id);
          return {
            ok: true,
            value: {
              run: activatedRun,
              submission: this.store.getSubmission(existing.id) ?? existing,
            },
            idempotent: true,
          };
        }
        return {
          ok: false,
          reason: "unchanged_evidence",
          message: "The evidence snapshot is unchanged; confirm this same resubmission to continue",
          current: this.presentRunResult({ run, submission: existing }),
        };
      }
      return {
        ok: true,
        value: { run, submission: existing },
        idempotent: true,
      };
    }
    if (!workflowRunPhaseRecognized(run.currentPhase)
      || !["waiting_for_session", "blocked"].includes(run.status) || binding.state !== "active") {
      return {
        ok: false,
        reason: "run_not_waiting",
        message: "A fresh resubmission is available only for an attached waiting or blocked run",
      };
    }
    const latest = this.store.latestSubmission(run.id);
    if (!latest) return { ok: false, reason: "not_found", message: "The run has no submission" };
    const staleReview = { ok: false, reason: "conflict", message: "The workflow moved since this review was offered. Refresh the run before starting another review." } as const;
    if (input.expectedSubmissionId && input.expectedSubmissionId !== latest.id) return staleReview;
    const inboxExpectationMatches = () => {
      if (input.expectedInboxStopKey === undefined && input.expectedInboxRevision === undefined) return true;
      const current = this.store.runSummary(runId);
      const summary = current && this.attention.present(current);
      return workflowStageLedgerEnabled() && !!summary?.attention && summary.attention.stopKey === input.expectedInboxStopKey
        && summary.updatedAt === input.expectedInboxRevision;
    };
    if (!inboxExpectationMatches()) return staleReview;
    if (
      !(run.status === "waiting_for_session" && run.currentPhase === "pull_request_draft_preflight")
      && latest.round > run.maxRepairRounds
    ) {
      this.store.blockForRoundLimit(run, now);
      this.publishRun(run.id);
      return {
        ok: false,
        reason: "round_limit",
        message: "The workflow has exhausted its configured repair rounds",
      };
    }
    // A run blocked on check cleanup still owns that check's tree until its lease settles. A
    // fresh round now would lease a second tree beside it, which is the very gate the engine
    // keeps before its own retry, so the button waits for the same answer.
    const cleanup = workflowCheckCleanupBlock({
      status: run.status,
      phase: run.currentPhase,
      gateState: run.gateState,
    });
    if (cleanup && this.options.unresolvedCheckLease?.(latest.id, cleanup.nodeId)) {
      const attention = this.options.checkCleanupAttention?.(latest.id, cleanup.nodeId) ?? null;
      return {
        ok: false,
        reason: "conflict",
        message: attention === null
          ? "The check's worktree is still being cleaned up; the run retries it on its own once"
            + " the cleanup settles"
          : `The check's worktree cleanup needs you first. ${attention}`,
      };
    }
    // An explicit fresh review carries resubmitUnchanged on the first request. Preserve the
    // repository probe for callers that still require fresh work before spending a round.
    this.stageSubmitEvidence(binding.id, input.evidence ?? [], now);
    const needsFreshReview = workflowInspectorGateNeedsFreshReview(activeGate);
    const reviewUnchanged = run.currentPhase === "reattached_resubmit_required" || !!this.store.currentRoundReattachment(run.id)
      || run.currentPhase === "pull_request_draft_preflight" || needsFreshReview || workflowResubmitRerunsWithheldChecks(run)
      || this.pullRequestWriting.needsFreshBaseReview(binding, latest);
    if (!input.resubmitUnchanged && !reviewUnchanged && !decisionRefresh) {
      const evidence = repositoryProbeEvidence(latest.context);
      const probe = await this.probeRepository(binding, evidence).catch(() => null);
      // A click or observer can reserve the next submission while Git is being read.
      const replay = this.store.submissionByTrigger(key);
      const current = this.store.getRun(run.id);
      const liveBinding = this.store.getBinding(binding.id);
      if (liveBinding?.sessionId !== binding.sessionId || liveBinding.noteKey !== binding.noteKey
        || !binding.sessionId || this.store.bindingOwnerRefusal(binding, binding.sessionId, binding.noteKey)) return staleReview;
      if (replay?.runId === run.id && current) {
        return { ok: true, value: { run: current, submission: replay }, idempotent: true };
      }
      if (current?.status !== run.status || current.currentPhase !== run.currentPhase
        || this.store.latestSubmissionIdentity(run.id)?.id !== latest.id
        || this.store.getBinding(binding.id)?.state !== "active" || !inboxExpectationMatches()) return staleReview;
      const unchanged = probe && this.repositoryUnchangedSince(probe, binding, evidence);
      // The checkout probe cannot see a recorded decision. The capture's work fingerprint
      // includes it, so defer to capture when the applicable history has changed.
      if (unchanged && !this.operatorAnswersFreshness(run, binding, latest)) {
        this.store.setRunState(
          run.id,
          run.status,
          WORKFLOW_UNCHANGED_REPOSITORY_PHASE,
          // The refusal is a note on the run, not a new state for it, so it must not take the
          // gate with it: a `pr_handoff` run refused here would otherwise lose the pull
          // request it is gated on for the sake of recording why one click did nothing.
          withInspectorGate(
            { round: latest.round, evidenceFingerprint: latest.evidenceFingerprint },
            this.gateState(run),
          ),
          now,
        );
        this.store.appendEvent(run.id, "resubmit_refused_unchanged_repository", {
          round: latest.round,
          evidenceFingerprint: latest.evidenceFingerprint,
        }, now);
        this.publishRun(run.id);
        return {
          ok: false,
          reason: "unchanged_repository",
          message: `The repository has not changed since round ${latest.round};`
            + " confirm an unchanged resubmission to review it anyway",
        };
      }
    }
    if (run.status === "waiting_for_session" && run.currentPhase === "pull_request_draft_preflight") {
      const reserved = this.store.resumeLegacyDraftWait({
        id: randomUUID(),
        runId: run.id,
        parentSubmissionId: latest.id,
        triggerKey: key,
        triggerSource: "manual",
        now,
      });
      if (reserved.ok) {
        if (reserved.idempotent) {
          return { ok: true, value: { run: reserved.run, submission: reserved.submission }, idempotent: true };
        }
        this.publishRun(run.id);
        return this.captureAndActivate(
          binding,
          reserved.run,
          reserved.submission,
          undefined,
          true,
        );
      }
      if (reserved.reason === "request_conflict") {
        return { ok: false, reason: "conflict", message: "This resubmission request ID was already used for another submission" };
      }
      if (reserved.reason === "delivery_in_flight") {
        return { ok: false, reason: "conflict", message: "Pull request draft preflight feedback is still being delivered" };
      }
    }
    const captureFailure = workflowCaptureFailure({
      status: run.status,
      phase: run.currentPhase,
      gateState: run.gateState ?? null,
    });
    const draftCaptureCode = captureFailure?.code ?? this.store.evidencePreparationFailure(latest.id)?.code;
    const preserveDraftCaptureEvidence = run.status === "blocked"
      && (
        run.currentPhase === "capture_error"
        || run.currentPhase === "pull_request_draft_capture"
        || run.currentPhase === "delivery_refused"
        || run.currentPhase === "delivery_blocked"
      )
      && latest.status === "failed"
      && latest.evidenceFingerprint.startsWith("capturing:")
      && isPullRequestDraftCaptureCode(draftCaptureCode);
    const created = this.store.createRepairSubmission({
      id: randomUUID(),
      runId: run.id,
      round: latest.round + 1,
      triggerSource: "manual",
      triggerKey: key,
      evidenceGroupKey: preserveDraftCaptureEvidence
        ? (latest.evidenceGroupKey || latest.triggerKey)
        : `manual:${binding.noteKey}:${input.requestId}`,
      allowUnchanged: input.resubmitUnchanged || reviewUnchanged,
      context: {},
      evidence: {},
      now,
    });
    if (created.idempotent) {
      return { ok: true, value: { run: created.run, submission: created.submission }, idempotent: true };
    }
    this.publishRun(run.id);
    return this.captureAndActivate(
      binding,
      created.run,
      created.submission,
      latest.evidenceFingerprint,
    );
  }

  private evidenceRecoveryFor(run: WorkflowRun, submission: WorkflowSubmission): WorkflowRunDetail["evidenceRecovery"] {
    if (!canOfferEvidenceRecovery(run, submission) || this.store.currentRoundReattachment(run.id)) return null;
    const binding = this.store.getBinding(run.bindingId);
    if (!binding?.sessionId || binding.state !== "active") return null;
    const session = this.registry.getSession(binding.sessionId);
    if (!session || session.state === "exited") return null;
    return recoveryFromFrozenEvidence(this.store, run, submission);
  }

  async recoverEvidence(runId: string, submissionId: string, requestId: string): Promise<WorkflowRuntimeMutation<WorkflowSubmitResult>> {
    const run = this.store.getRun(runId);
    const binding = run ? this.store.getBinding(run.bindingId) : null;
    if (!run || !binding) return { ok: false, reason: "not_found", message: "No such workflow run" };
    const key = `evidence-recovery:${runId}:${requestId}`;
    const existing = this.store.submissionByTrigger(key);
    if (existing?.parentSubmissionId === submissionId) return { ok: true, value: { run, submission: existing }, idempotent: true };
    const latest = this.store.latestSubmission(runId);
    const recovery = latest?.id === submissionId ? this.evidenceRecoveryFor(run, latest) : null;
    if (!recovery || !latest) return { ok: false, reason: "conflict", message: "This snapshot has no eligible evidence recovery" };
    const reserved = this.store.reserveEvidenceRecovery({
      id: randomUUID(), runId, parentId: latest.id, requestId, reason: recovery.kind, now: Date.now(),
    });
    if (!reserved) return { ok: false, reason: "conflict", message: "The evidence or delivery state changed before recovery" };
    this.publishRun(runId);
    return this.captureAndActivate(binding, this.store.getRun(runId)!, reserved.submission, undefined, true);
  }

  async retryEvidenceReadiness(
    runId: string,
    submissionId: string,
    requestId: string,
    now = Date.now(),
  ): Promise<WorkflowRuntimeMutation<WorkflowSubmitResult>> {
    const run = this.store.getRun(runId);
    const binding = run ? this.store.getBinding(run.bindingId) : null;
    if (!run || !binding) return { ok: false, reason: "not_found", message: "No such workflow run" };
    if (this.continueExhaustedEvidenceReadiness(runId, submissionId, binding, now)) {
      return { ok: true, value: {
        run: this.store.getRun(runId)!, submission: this.store.getSubmission(submissionId)!,
      } };
    }
    const reserved = this.store.reserveEvidenceReadinessRefinement({
      id: randomUUID(),
      runId,
      waitingSubmissionId: submissionId,
      triggerKey: `manual:${binding.id}:evidence-preflight:${requestId}`,
      manualRetry: true,
      now,
    });
    if (!reserved.ok) {
      return {
        ok: false,
        reason: reserved.reason === "no_change" ? "unchanged_evidence" : "conflict",
        message: reserved.reason === "delivery_in_flight"
          ? "The evidence-readiness packet is still being delivered"
          : reserved.reason === "request_conflict"
            ? "That request id already names a different evidence refinement"
            : reserved.reason === "no_change"
              ? "Stage new evidence before retrying evidence preflight"
              : reserved.reason === "refinement_exhausted"
                ? `This round has spent its ${reserved.limit} evidence`
                  + " preflight refinements; review will continue once evidence delivery settles"
                : "The submission is no longer waiting for evidence readiness",
      };
    }
    const currentRun = this.store.getRun(runId) ?? run;
    // Request retries observe the durable reservation but never become a second capture owner.
    // If the first owner disappears, the resumption sweep re-drives the capturing child after
    // restart while its process-local capture lock is absent.
    if (reserved.idempotent) {
      return { ok: true, value: { run: currentRun, submission: reserved.submission }, idempotent: true };
    }
    this.publishRun(runId);
    const captured = await this.captureAndActivate(
      binding,
      currentRun,
      reserved.submission,
      undefined,
      true,
    );
    return captured.ok && reserved.idempotent ? { ...captured, idempotent: true } : captured;
  }

  overrideEvidenceReadiness(
    runId: string,
    submissionId: string,
    requestId: string,
    reason: string,
    acknowledgedRisk: true,
    now = Date.now(),
  ) {
    const run = this.store.getRun(runId);
    const binding = run ? this.store.getBinding(run.bindingId) : null;
    const recorded = this.store.overrideEvidenceReadiness({
      id: randomUUID(),
      runId,
      submissionId,
      requestId: evidenceReadinessOverrideRequestKey(runId, requestId),
      reason,
      acknowledgedRisk,
      now,
    });
    if (!recorded.ok) return recorded;
    const durableRun = this.store.getRun(runId);
    const shouldActivate = !recorded.idempotent
      || (durableRun?.status === "running" && durableRun.currentPhase === "activating");
    if (!shouldActivate) return recorded;
    // The override row commits before graph activation. A retry while the durable handoff is
    // still in `activating` repairs an interruption, but a later replay must preserve whatever
    // state Persona or Session action processing has reached.
    this.activateEvidenceReadinessOverride(
      runId,
      submissionId,
      binding,
      recorded.override,
      now,
    );
    return recorded;
  }

  private activateEvidenceReadinessOverride(
    runId: string,
    submissionId: string,
    binding: WorkflowBinding | null,
    override: WorkflowSubmissionReadinessOverride,
    now: number,
  ): void {
    this.store.appendEvent(runId, "evidence_readiness_overridden", {
      submissionId,
      requestId: override.requestId,
      reason: override.reason,
      acknowledgedRisk: override.acknowledgedRisk,
    }, now, `evidence-readiness-override:${override.id}`);
    this.engine.activateSubmission(submissionId);
    this.publishRun(runId);
    if (binding) this.scheduleQueuedDeliveries(binding.noteKey);
  }

  reattach(
    bindingId: string,
    sessionId: string,
    now = Date.now(),
    origin: { surface: string; actor?: string } = { surface: "API" },
  ): WorkflowRuntimeMutation<WorkflowBinding> {
    const binding = this.store.getBinding(bindingId);
    if (!binding) return { ok: false, reason: "not_found", message: "No such workflow binding" };
    if (this.pendingLiveHandoff(binding)) {
      return { ok: false, reason: "conflict", message: "Retry or skip the pending workflow handoff before reattaching." };
    }
    return this.attachBinding(binding, sessionId, now, "reattach", origin);
  }

  private attachBinding(
    binding: WorkflowBinding,
    sessionId: string,
    now: number,
    intent: "reattach" | "resume_handoff",
    origin: { surface: string; actor?: string } = { surface: "ensemble" },
  ): WorkflowRuntimeMutation<WorkflowBinding> {
    const version = this.store.getWorkflowVersionById(binding.workflowVersionId);
    if (!version) {
      return { ok: false, reason: "not_found", message: "No such immutable workflow version" };
    }
    const workflowBlock = this.bindingWorkflowBlock(version, "reattached");
    if (workflowBlock) return workflowBlock;
    const session = this.registry.getSession(sessionId);
    if (!session || session.state === "exited" || session.state === "stopping") {
      return { ok: false, reason: "session_unavailable", message: "The selected session is not live" };
    }
    const compatible =
      (!binding.sessionAgent || binding.sessionAgent === session.agent) &&
      (binding.sessionCwd === session.cwd) &&
      (binding.sessionRepoRoot === session.repoRoot);
    if (!compatible) {
      return {
        ok: false,
        reason: "incompatible_session",
        message: "Reattach requires the same agent, checkout path, and repository",
      };
    }
    const noteKey = noteKeyFor(session);
    if (intent === "reattach") {
      const refusal = this.store.bindingOwnerRefusal(binding, session.id, noteKey, true);
      if (refusal) return { ok: false, reason: "incompatible_session", message: refusal };
      const active = this.store.activeRunForBinding(binding.id);
      if (active?.status === "running" || active?.status === "capturing") {
        return { ok: false, reason: "conflict", message: "Wait for the current review to stop before reattaching." };
      }
    }
    const conflict = this.store.activeBindingForNote(noteKey);
    if ((conflict && conflict.id !== binding.id) || this.otherEngineOwnsConversation?.(noteKey)) {
      return {
        ok: false,
        reason: "conflict",
        message: "The target conversation already has an active workflow binding",
        current: conflict,
      };
    }
    const updated = this.store.reattachBinding(binding.id, {
      noteKey, sessionId: session.id, sessionAgent: session.agent, sessionName: session.name,
      sessionCwd: session.cwd, sessionRepoRoot: session.repoRoot,
    }, now, intent, origin);
    if (!updated) return { ok: false, reason: "incompatible_session",
      message: "The binding or its task changed. Refresh the workflow before retrying." };
    this.publishBinding(updated.id);
    const active = this.store.activeRunForBinding(updated.id);
    if (active) this.publishRun(active.id);
    return { ok: true, value: updated };
  }

  /** A refusal is an audit event, never a receipt authorizing a stale recovery request. */
  refuseStaleDeliveryRetry(runId: string, rejectedRequestId: string, message: string, now = Date.now()): WorkflowRuntimeRefusal {
    this.store.appendEvent(runId, "delivery_retry_refused", { rejectedRequestId, reason: message, writeAttempted: false }, now);
    this.publishRun(runId);
    return { ok: false, reason: "invalid_delivery_state", message };
  }

  retry(
    runId: string,
    input: RetryWorkflowRun,
    now = Date.now(),
  ): WorkflowRuntimeMutation<WorkflowSubmitResult> {
    const run = this.store.getRun(runId);
    if (!run) return { ok: false, reason: "not_found", message: "No such workflow run" };
    const existingEvent = this.store.listEvents(run.id).find((event) =>
      (event.kind === "manual_infrastructure_retry" || event.kind === "manual_command_retry"
        || event.kind === "session_action_rechecked" || event.kind === "session_action_redelivery_armed"
        || event.kind === "pull_request_recheck_requested") &&
      event.payload &&
      !Array.isArray(event.payload) &&
      typeof event.payload === "object" &&
      event.payload.requestId === input.requestId);
    const submission = this.store.latestSubmission(run.id);
    if (!submission) return { ok: false, reason: "not_found", message: "The run has no submission" };
    if (existingEvent) {
      return { ok: true, value: { run, submission }, idempotent: true };
    }
    const pullRequest = this.store.sessionActionPullRequestRecheck(run, {
      submissionId: submission.id, attemptId: input.nodeAttemptId,
    });
    if (pullRequest?.kind === "session_unavailable") {
      return { ok: false, reason: "session_unavailable", message: "The pull request action has no active session binding" };
    }
    if (pullRequest?.kind === "available") {
      this.store.appendEvent(run.id, "pull_request_recheck_requested", {
        requestId: input.requestId, attemptId: pullRequest.attemptId,
      }, now);
      void this.scheduleSessionActionObservation(pullRequest.attemptId, now, true);
      return { ok: true, value: { run, submission } };
    }
    // A session action blocked only because its session was away is re-checked in place, not
    // retried as a new attempt: nothing failed, so there is nothing to run again and no round
    // to spend. See `recheckLostSessionActions` for the automatic half.
    const lost = this.store.recoverableLostSessionAction(run);
    if (lost && (!input.nodeAttemptId || input.nodeAttemptId === lost.id)) {
      const binding = this.store.getBinding(run.bindingId);
      if (!binding || !this.lostSessionReturned(binding)) {
        return {
          ok: false,
          reason: "session_unavailable",
          message: "The bound session is not running yet. Resume it, then retry; the action is "
            + "also checked again automatically when the session returns.",
        };
      }
      if (!this.reopenLostSessionAction(run.id, lost.id, "operator", input.requestId, now)) {
        return {
          ok: false,
          reason: "not_infrastructure_failure",
          message: "This action is no longer blocked on its session",
        };
      }
      return { ok: true, value: { run: this.store.getRun(run.id) ?? run, submission } };
    }
    const refused = this.store.refusedSessionAction(run);
    if (refused && (!input.nodeAttemptId || input.nodeAttemptId === refused.attempt.id)) {
      if (refused.delivery.freshReviewCause) {
        return this.refusePacketRetry(refused.delivery, input.requestId, now);
      }
      if (!this.redeliverRefusedSessionAction(run.id, refused.delivery.id, input.requestId, now)) {
        return {
          ok: false,
          reason: "not_infrastructure_failure",
          message: "This action's packet is no longer waiting to be sent again",
        };
      }
      return { ok: true, value: { run: this.store.getRun(run.id) ?? run, submission } };
    }
    const attempts = this.store.listAttempts(submission.id);
    const currentIds = new Set(latestNodeAttempts(attempts).map(attempt => attempt.id));
    // Keep attempt chronology when selecting the most recent failure across nodes.
    const currentAttempts = attempts.filter(attempt => currentIds.has(attempt.id));
    const failed = input.nodeAttemptId
      ? currentAttempts.find((attempt) => attempt.id === input.nodeAttemptId)
      : currentAttempts.reverse().find((attempt) => attempt.state === "error");
    if (
      !failed || !infrastructureRecoveryAvailable(
        { status: run.status, phase: run.currentPhase }, submission, failed.state === "error",
      )
    ) {
      return {
        ok: false,
        reason: "not_infrastructure_failure",
        message: "Manual retry is available only for an exhausted infrastructure attempt",
      };
    }
    const latestFailed = failed
      ? this.store.latestAttemptForNode(submission.id, failed.nodeId)
      : null;
    if (!latestFailed || latestFailed.state !== "error") {
      return {
        ok: false,
        reason: "not_infrastructure_failure",
        message: "The selected Persona no longer has an infrastructure failure to retry",
      };
    }
    if (WorkflowContextSnapshotSchema.safeParse(submission.context).data?.evidence.localInspectorPolicy !== undefined) {
      const binding = this.store.getBinding(run.bindingId);
      const permitted = binding && !localInspectorDenial(
        liveInspectorGrants(true, getInspectorConfig()), getWorkflowPolicy(), binding.sessionCwd, binding.sessionRepoRoot);
      for (const attempt of currentAttempts) {
        if (attempt.state !== "error") continue;
        const output = attempt.output;
        const condition = output && typeof output === "object" && !Array.isArray(output) && output.inspectorCondition;
        if (!condition) continue;
        const restored = condition === "permission" || (condition === "allowance" && !checkRunBudgetSpent(
          this.store.checkRunsSpent(run.id, "inspector", run.checkBudgetEpochRound ?? null),
          this.store.getWorkflowCommand("inspector")?.maxRuns ?? defaultWorkflowCommandMaxRuns("inspector")));
        if (!restored || !permitted) return { ok: false, reason: "not_infrastructure_failure",
          message: condition === "snapshot" ? "Local Inspector requires a fresh submission to verify the missing evidence."
            : "Restore Local Inspector permissions and the Command allowance before retrying." };
      }
    }
    const retried = this.store.manualInfrastructureRetry(
      run.id,
      submission.id,
      latestFailed,
      input.requestId,
      randomUUID(),
      now,
    );
    this.publishRun(run.id);
    this.engine.activateSubmission(submission.id);
    return {
      ok: true,
      value: { run: retried.run, submission: retried.submission },
      idempotent: retried.idempotent,
    };
  }

  /**
   * Read before a cancel, which moves every running attempt to `cancelled`. A running check
   * attempt may be running a dependency claim, or be on its way to one; the engine aborts it,
   * the claim stops or never starts, and the attempt's result is recorded as audit-only.
   */
  private runningAttemptIds(runId: string): string[] {
    return this.store.listAttemptsForRun(runId)
      .filter((attempt) => attempt.state === "running")
      .map((attempt) => attempt.id);
  }

  private runningAttemptIdsForBinding(bindingId: string): string[] {
    const active = this.store.activeRunForBinding(bindingId);
    return active ? this.runningAttemptIds(active.id) : [];
  }

  cancel(runId: string, requestId: string, now = Date.now()): WorkflowRuntimeMutation<WorkflowRun> {
    const run = this.store.getRun(runId);
    if (!run) return { ok: false, reason: "not_found", message: "No such workflow run" };
    const running = this.runningAttemptIds(run.id);
    const cancelled = this.store.cancelRun(run.id, `cancelled:${requestId}`, now) ?? run;
    if (running.length > 0) this.engine.stopCheckAttempts(running);
    this.publishRun(run.id);
    return { ok: true, value: cancelled, idempotent: run.status === "cancelled" };
  }

  /**
   * Toggle the operator-disabled (auto-pass) flag on verdict nodes of one run.
   *
   * Scoped strictly to this run: the set lives on the run row, and the pinned immutable
   * version is only READ, to refuse ids that are not Persona or Check nodes there. The
   * engine consumes the set at attempt claim time, so the toggle changes rounds that have
   * not reached the node yet - the current one included - and never rewrites an outcome
   * that already happened. One audit event is appended per node so the timeline names
   * each gate the operator switched, not a count.
   */
  setNodesDisabled(
    runId: string,
    input: SetWorkflowNodesDisabled,
    now = Date.now(),
  ): WorkflowRuntimeMutation<WorkflowRun> {
    const run = this.store.getRun(runId);
    if (!run) return { ok: false, reason: "not_found", message: "No such workflow run" };
    const replay = this.store.requestHistory(run.id, input.requestId)?.some(event =>
      event.kind === "node_disabled" || event.kind === "node_enabled");
    if (replay) return { ok: true, value: run, idempotent: true };
    if (["completed", "cancelled", "failed"].includes(run.status)) {
      return {
        ok: false,
        reason: "conflict",
        message: "This run has finished, so disabling a reviewer or check can no longer change it",
      };
    }
    const version = this.store.getWorkflowVersionById(run.workflowVersionId);
    if (!version) {
      return {
        ok: false,
        reason: "not_found",
        message: "The immutable workflow version is missing or corrupt",
      };
    }
    const verdictNodes = new Map(
      version.graph.nodes.filter(isVerdictNode).map((node) => [node.id, node]),
    );
    const unknown = input.nodeIds.find((nodeId) => !verdictNodes.has(nodeId));
    if (unknown !== undefined) {
      return {
        ok: false,
        reason: "not_found",
        message: "Only a Persona or Check node of this run's pinned workflow version can be disabled",
      };
    }
    // The schema refuses duplicates, and this dedupes again anyway: the list below drives
    // one audit event per named gate, so a repeated id surviving any future schema change
    // would put the same toggle on the timeline twice.
    const requested = [...new Set(input.nodeIds)];
    const next = new Set(run.disabledNodeIds ?? []);
    for (const nodeId of requested) {
      if (input.disabled) next.add(nodeId);
      else next.delete(nodeId);
    }
    // Persisted in the graph's own node order so the stored set is deterministic and two
    // toggles that produce the same membership produce the same bytes. The audit events
    // ride the store's transaction, so a toggle and its timeline lines commit together.
    const updated = this.store.setRunDisabledNodes(
      run.id,
      version.graph.nodes.filter(isVerdictNode).map((node) => node.id)
        .filter((nodeId) => next.has(nodeId)),
      requested.map((nodeId) => ({
        kind: input.disabled ? "node_disabled" : "node_enabled",
        payload: {
          nodeId,
          persona: verdictAuthor(verdictNodes.get(nodeId)!),
          requestId: input.requestId,
        },
      })),
      now,
    );
    // The guarded UPDATE, not the status read above, decides the terminal race: a run
    // that finished between the two refuses the write, and reporting success anyway
    // would hand the operator a toggle that never happened.
    if (!updated) {
      return {
        ok: false,
        reason: "conflict",
        message: "This run finished before the toggle applied, so disabling a reviewer or check can no longer change it",
      };
    }
    this.publishRun(run.id);
    // A disabled node whose attempt is already queued auto-passes at claim time; wake the
    // engine so that claim happens now rather than on the next scheduled pump.
    if (run.currentPhase === "judge_repair_limit" && updated.status === "running") {
      this.engine.continueSubmission(updated, version);
    } else {
      this.engine.wake();
    }
    return { ok: true, value: updated };
  }

  /** Persist highest-priority operator feedback for one Persona through later run rounds. */
  setPersonaDirective(
    runId: string,
    input: SetWorkflowPersonaDirective,
    now = Date.now(),
  ): WorkflowRuntimeMutation<{ run: WorkflowRun; directive: WorkflowPersonaDirective | null }> {
    const run = this.store.getRun(runId);
    if (!run) return { ok: false, reason: "not_found", message: "No such workflow run" };
    const replay = this.store.listEvents(run.id).some((event) =>
      event.kind === "persona_directive_set"
      && event.payload
      && !Array.isArray(event.payload)
      && typeof event.payload === "object"
      && event.payload.requestId === input.requestId);
    if (replay) {
      return {
        ok: true,
        value: {
          run,
          directive: (run.personaDirectives ?? []).find((item) => item.nodeId === input.nodeId) ?? null,
        },
        idempotent: true,
      };
    }
    if (["completed", "cancelled", "failed"].includes(run.status)) {
      return {
        ok: false,
        reason: "conflict",
        message: "This run has finished, so its Persona feedback can no longer change",
      };
    }
    const version = this.store.getWorkflowVersionById(run.workflowVersionId);
    const node = version?.graph.nodes.find((candidate) => candidate.id === input.nodeId);
    if (!version || !node || node.kind !== "persona") {
      return {
        ok: false,
        reason: "not_found",
        message: "Feedback can target only a Persona node in this run's pinned workflow version",
      };
    }
    const updated = this.store.setRunPersonaDirective(
      run.id,
      node.id,
      input.feedback,
      {
        kind: "persona_directive_set",
        payload: { nodeId: node.id, persona: node.persona.name, requestId: input.requestId },
      },
      now,
    );
    if (!updated) {
      return {
        ok: false,
        reason: "conflict",
        message: "This run finished before the Persona feedback was saved",
      };
    }
    this.publishRun(run.id);
    return { ok: true, value: updated };
  }

  /** Stop applying active feedback without changing attempts that already claimed it. */
  removePersonaDirective(
    runId: string,
    input: RemoveWorkflowPersonaDirective,
    now = Date.now(),
  ): WorkflowRuntimeMutation<{ run: WorkflowRun; directive: null }> {
    const run = this.store.getRun(runId);
    if (!run) return { ok: false, reason: "not_found", message: "No such workflow run" };
    const replay = this.store.listEvents(run.id).some((event) =>
      event.kind === "persona_directive_removed"
      && event.payload
      && !Array.isArray(event.payload)
      && typeof event.payload === "object"
      && event.payload.requestId === input.requestId);
    if (replay) return { ok: true, value: { run, directive: null }, idempotent: true };
    if (["completed", "cancelled", "failed"].includes(run.status)) {
      return {
        ok: false,
        reason: "conflict",
        message: "This run has finished, so its Persona feedback can no longer change",
      };
    }
    const version = this.store.getWorkflowVersionById(run.workflowVersionId);
    const node = version?.graph.nodes.find((candidate) => candidate.id === input.nodeId);
    if (!version || !node || node.kind !== "persona") {
      return {
        ok: false,
        reason: "not_found",
        message: "Feedback can target only a Persona node in this run's pinned workflow version",
      };
    }
    const updated = this.store.removeRunPersonaDirective(
      run.id,
      node.id,
      {
        kind: "persona_directive_removed",
        payload: { nodeId: node.id, persona: node.persona.name, requestId: input.requestId },
      },
      now,
    );
    if (!updated) {
      return {
        ok: false,
        reason: "conflict",
        message: "This run finished before the Persona feedback was removed",
      };
    }
    this.publishRun(run.id);
    return { ok: true, value: { run: updated.run, directive: null }, idempotent: !updated.removed };
  }

  /** Newest open adoption for this session's review of this particular secondary repository. */
  private latestRepositoryGateAdoption(
    binding: WorkflowBinding, gate?: ShippingGate,
  ): InspectorPr | null {
    if (!binding.repoRoot || !binding.sessionId || !binding.sessionRepoRoot) return null;
    const newest = newestOpenInspectorPr(binding.sessionId, binding.sessionRepoRoot);
    if (newest && gate && !gate.prKey && !this.matchesUnpinnedGate(binding, gate, newest)) return null;
    return newest;
  }

  /** The primary PR is observed on the session, each secondary PR on its own work episode row. */
  private observedGateCandidate(
    binding: WorkflowBinding,
    session = binding.sessionId ? this.registry.getSession(binding.sessionId) : undefined,
  ): ObservedGateCandidate | null {
    if (!binding.sessionId || session?.state === "exited") return null;
    let url = session?.prUrl ?? null;
    let state: string | null = session?.prState ?? null;
    let at: number | null = null;
    if (binding.repoRoot) {
      if (!binding.sessionRepoRoot) return null;
      const episode = this.registry.recordedWorkEpisodeForSession(binding.sessionId);
      if (!episode || episode.awaitingAgentRebind) return null;
      const pr = workEpisodeRepoPr(episode.episodeId, binding.sessionRepoRoot);
      if (!pr || pr.sessionId !== binding.sessionId) return null;
      url = pr.prUrl;
      state = pr.mergedAt !== null ? "merged" : pr.prState;
      at = pr.updatedAt;
    } else if (url) {
      const poll = this.registry.prObservationFor(binding.sessionId);
      if (poll && poll.url === url && poll.state === state) at = poll.observedAt;
    } else if (!this.registry.hasPolledSessionPr(binding.sessionId)) {
      const episode = this.registry.recordedWorkEpisodeForSession(binding.sessionId);
      if (!episode || episode.agentSessionId !== binding.noteKey || episode.awaitingAgentRebind) return null;
      url = episode.prUrl;
      state = episode.mergedAt === null ? episode.prObservation?.state ?? null : "merged";
      at = episode.prObservation?.observedAt ?? null;
    }
    if (!url) return null;
    const identity = parsePrUrl(url);
    if (!identity) return null;
    // GitHub URLs can spell the same repository differently from the Inspector ledger.
    // Keep the stored identity together for receipt comparison, pinning, and retirement.
    const adopted = getInspectorPr(identity.key) ?? getInspectorPrForTarget(`${identity.owner}/${identity.repo}`, identity.number);
    return { url: adopted?.url ?? url, key: adopted?.key ?? identity.key, observedAt: at, resolved: observedPrIsResolved(state, at, adopted) };
  }

  /** Choose the PR to check. Only a matching Inspector adoption can establish a pin. */
  private gateCandidate(
    binding: WorkflowBinding,
    observed: ObservedGateCandidate | null,
    options: {
      signalledAdoption?: InspectorPr;
      gate?: ShippingGate;
      enteringGate?: boolean;
    } = {},
  ): { key: string; url: string } | null {
    const { gate, signalledAdoption } = options;
    // A repository event wakes the gate. The current adoption ledger determines which PR it reviews.
    const adopted = !binding.repoRoot && gate && signalledAdoption && this.matchesUnpinnedGate(binding, gate, signalledAdoption)
      && !observedPrIsResolved(null, null, signalledAdoption)
      ? signalledAdoption : this.latestRepositoryGateAdoption(binding, gate);
    if (adopted && adopted.key !== observed?.key) {
      // A newer episode still identifies the current PR after it closes.
      const episodeTakesPrecedence = observed && observed.observedAt !== null && (
        (observed.key === gate?.prKey && observed.observedAt >= adopted.adoptedAt)
        || (!gate?.prKey && binding.repoRoot && observed.observedAt > adopted.adoptedAt)
      );
      if (!episodeTakesPrecedence) return adopted;
    }
    if (!observed || !observed.resolved) return observed;
    // Entry records a PR known to have already finished so the run can explain its closed
    // block. Later unpinned rechecks only select candidates that are still unresolved.
    if (options.enteringGate && inspectorPrRetiredClosed(getInspectorPr(observed.key), {
      prKey: observed.key, prUrl: observed.url,
    })) return observed;
    return null;
  }

  private pendingPublicationKey(runId: string): string | null {
    const submission = this.store.latestSubmission(runId);
    const publication = submission ? this.pullRequestWriting.completedPullRequestAction(submission) : null;
    return publication?.kind === "pull_request" ? publication.pullRequestKey : null;
  }

  private verifiedOpening(submission: WorkflowSubmission, prKey: string) {
    return this.pullRequestWriting.verifiedPublication(submission, prKey)?.publication ?? null;
  }

  /** Recover a head to locate the completed action's own PR before gate verification. */
  private async completedPublicationHead(
    binding: WorkflowBinding,
    submission: WorkflowSubmission,
    expectation: Extract<SessionActionContinuationExpectation, { kind: "pull_request" }>,
    adoptedRepoRoot: string,
    observedHead: string | null,
  ): Promise<string | null> {
    const root = binding.sessionRepoRoot;
    if (!root || !submission.prHeadSha) return null;
    const identify = this.options.readRepositoryId ?? readWorkflowRepositoryId;
    const resolve = this.options.resolveCommit ?? resolveCapturedCommit;
    const context = WorkflowContextSnapshotSchema.safeParse(submission.context).data;
    // A reviewed tree can point to a remote-only commit. This selects its existing
    // adoption as a candidate; the gate still verifies the current publication and tree.
    const opening = this.verifiedOpening(submission, expectation.pullRequestKey);
    const matchesCapturedTree = observedHead !== submission.prHeadSha && observedHead === expectation.expectedHeadOid
      && context && expectation.acceptedContentTreeOid
      && workflowPublicationTree(context.evidence) === expectation.acceptedContentTreeOid;
    const expectedRemoteHead = opening || matchesCapturedTree ? observedHead : null;
    const [repository, adoptedRepository, head] = await Promise.all([
      identify(root).catch(() => null),
      identify(adoptedRepoRoot).catch(() => null),
      expectedRemoteHead ?? resolve(root, submission.prHeadSha).catch(() => null),
    ]);
    return repository && repository === adoptedRepository
      && (expectation.repositoryRoot === null || expectation.repositoryRoot === repository)
      && head && FULL_OBJECT_ID.test(head) ? head : null;
  }

  /**
   * Claim a successful Persona End for the immutable Inspector completion policy.
   * Session PR state is a lookup hint only; adoption is proved exclusively by inspector_prs.
   */
  private enterInspectorGate(submissionId: string, now: number, isCurrent: () => boolean): boolean | Promise<boolean> {
    const submission = this.store.getSubmission(submissionId);
    const run = submission ? this.store.getRun(submission.runId) : null;
    const binding = run ? this.store.getBinding(run.bindingId) : null;
    const version = run ? this.store.getWorkflowVersionById(run.workflowVersionId) : null;
    if (!submission || !run || !binding || version?.completionPolicy.kind !== "inspector") return false;
    const context = WorkflowContextSnapshotSchema.safeParse(submission.context);
    if (!context.success) {
      this.store.setRunState(run.id, "blocked", "inspector_gate_context_invalid", {
        error: "The successful submission has no valid immutable context snapshot",
      }, now);
      this.publishRun(run.id);
      return true;
    }
    const publication = this.pullRequestWriting.completedPullRequestAction(submission);
    try {
      this.pullRequestWriting.reviewedPublicationCheckout(binding, submission);
      if (this.pullRequestWriting.reviewed(run, binding, submission).kind === "unchanged") {
        // A sealed Pull Request action has already checked its continuation. A legacy
        // Inspector workflow still needs to establish that its intended base contains the work.
        return publication?.kind === "no_change" ? false
          : this.verifyInspectorNoChange(run, binding, submission, context.data.evidence, isCurrent);
      }
    } catch (error) {
      if (error instanceof ReviewedPullRequestBaseChanged) {
        this.blockInspectorForBaseReview(run.id, submission.id, error, now);
        return true;
      }
      this.store.setRunState(run.id, "blocked", "inspector_gate_context_invalid", { error: String(error) }, now);
      this.publishRun(run.id);
      return true;
    }
    const candidate = this.gateCandidate(binding, this.observedGateCandidate(binding), { enteringGate: true });
    // A sealed no-change continuation has no publication for Inspector to review. Its
    // completed action already verified this exact child's clean HEAD and content tree.
    if (!candidate && publication?.kind === "no_change") return false;
    const adopted = candidate && (publication?.kind !== "pull_request" || candidate.key === publication.pullRequestKey)
      ? getInspectorPr(candidate.key) : null;
    const cfg = getInspectorConfig();
    const waitReason: WorkflowInspectorGateState["waitReason"] = !candidate
      ? "missing_pr"
      : !adopted
        ? "unadopted_pr"
        : !cfg.enabled
          ? "inspector_disabled"
          : "awaiting_fresh_observation";
    const state: WorkflowInspectorGateState = {
      prKey: adopted?.key ?? null,
      prUrl: adopted?.url ?? candidate?.url ?? null,
      targetHeadSha: null,
      failedHeadSha: null,
      enteredAt: now,
      lastObservedAt: null,
      observedHeadSha: null,
      reviewPosture: null,
      waitReason,
      findingFingerprints: [],
    };
    const entered = this.store.enterInspectorGate({
      runId: run.id,
      submissionId,
      headSha: capturedHead(context.data.evidence),
      status: waitReason === "inspector_disabled"
        ? "blocked"
        : waitReason === "missing_pr" || waitReason === "unadopted_pr"
          ? "waiting_for_pr"
          : "waiting_for_inspector",
      // A closed lookup rather than `inspector_${waitReason}`. The interpolation read fine
      // until the reason was itself `inspector_disabled`, which minted the phase
      // `inspector_inspector_disabled` - a string no reader knows. Both routes back into a
      // blocked gate test for `inspector_disabled` exactly, so a run that entered the gate
      // while GitHub Inspector was switched off was stranded for good: turning it back on
      // never re-evaluated the run, and Recheck refused it.
      phase: WORKFLOW_INSPECTOR_ENTRY_PHASE[waitReason],
      state,
      now,
    });
    if (entered) {
      this.publishRun(run.id);
      // A pull request that finished before the gate opened is a retired row the sweep never
      // reads again, so no Inspector signal will ever wake this wait. Evaluate it now; the
      // gate decides from the row what an observation would have told it.
      if (waitReason === "awaiting_fresh_observation" && adopted?.state === "closed") {
        this.scheduleGateEvaluation(run.id, null);
      }
      if (waitReason === "missing_pr") {
        this.recoverMissingPr(run.id, submission.id, publication?.kind === "pull_request",
          version.completionPolicy.missingPrAction === "prepare_pr", now);
      }
    }
    return true;
  }

  private blockInspectorForBaseReview(runId: string, submissionId: string, error: ReviewedPullRequestBaseChanged, now: number): void {
    this.store.transact(() => {
      this.store.setSubmissionState(submissionId, "failed", now);
      this.store.setRunState(runId, "blocked", "stale_capture", { error: error.message, code: REVIEWED_BASE_CHANGED_CODE }, now);
      this.store.appendEvent(runId, "capture_stale", { submissionId, error: error.message }, now);
    });
    this.publishRun(runId);
  }

  private async verifyInspectorNoChange(
    run: WorkflowRun, binding: WorkflowBinding, submission: WorkflowSubmission,
    evidence: WorkflowContextSnapshot["evidence"], isCurrent: () => boolean,
  ): Promise<boolean> {
    const probe = await this.pullRequestWriting.reviewedUnchangedRepository(binding, submission).catch(() => null);
    if (!isCurrent()) return true;
    const currentBinding = this.store.getBinding(binding.id);
    if (currentBinding?.state === "active" && this.pullRequestWriting.unchangedProofMatches(currentBinding, probe, evidence)) return false;
    const now = Date.now();
    const error = "The reviewed checkout can no longer be verified as unchanged against the intended base. Submit a fresh review.";
    this.store.transact(() => {
      this.store.setSubmissionState(submission.id, "failed", now);
      this.store.setRunState(run.id, "blocked", "stale_capture", { error }, now);
      this.store.appendEvent(run.id, "capture_stale", { submissionId: submission.id, error }, now);
    });
    return true;
  }

  private recoverMissingPr(runId: string, submissionId: string, hasPublication: boolean, prepare: boolean, now = Date.now()): void {
    const evaluation = hasPublication ? this.scheduleGateEvaluation(runId, null) : undefined;
    if (!prepare) return;
    const offer = () => this.offerAutomaticPrHandoff(runId, submissionId, now);
    if (evaluation) this.trackBackgroundTask(evaluation.then(offer));
    else offer();
  }

  private offerAutomaticPrHandoff(runId: string, submissionId: string, now = Date.now()): void {
    const run = this.store.getRun(runId);
    if (run?.status !== "waiting_for_pr" || this.gateState(run)?.waitReason !== "missing_pr"
      || this.store.latestSubmissionIdentity(runId)?.id !== submissionId) return;
    const binding = this.store.getBinding(run.bindingId);
    if (binding?.state !== "active" || !binding.sessionId) return;
    if (binding.deliveryMode === "live") {
      this.scheduleAutomaticPr(runId, submissionId, now);
      return;
    }
    this.store.appendEvent(runId, "pr_handoff_automatic_deferred", {
      submissionId,
      reason: "preview_delivery",
      message: "This binding delivers in Preview, which never types into the session, "
        + "so the pull-request handoff was not sent. Switch it to Live or prepare the pull request yourself.",
    }, now);
    this.publishRun(runId);
  }

  /**
   * Shipping may only be vetoed by active Inspector-gated workflow ownership.
   *
   * Returns WHICH veto rather than whether there is one, because a gate that ran out of
   * repair rounds never clears itself and telling the operator to wait for it was the
   * whole defect - see `WorkflowGateStanding`. The veto itself is unchanged: every run
   * that vetoed before still vetoes, `blocked` included and deliberately (see
   * `WORKFLOW_RUN_TERMINAL_STATUSES`). Only the reported reason got more specific.
   *
   * A run that gave up outranks nothing: when two bindings own the same key and one is
   * still reviewing, `pending` wins, because something really is still working on it and
   * "wait" remains the honest instruction.
   */
  async mergeGate(prKey: string): Promise<WorkflowGateStanding> {
    // A cold pass warms bounded pages. A clean pass decides the veto.
    // Never wait indefinitely for an owner whose gate keeps changing.
    const retries = 3;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const { revision, through } = this.store.shippingScan();
      const observations = this.registry.shippingObservationRevision;
      let standing: WorkflowGateStanding = "none";
      let after: number | null = null;
      let warming = false;
      do {
        const page = this.store.shippingOwnerPage({ after, through });
        after = page.next;
        if (page.missing.length) {
          if (attempt === retries) return "pending";
          warming = true;
          if (!this.shippingBatch) {
            const batch = this.store.reserveShippingGates(page.missing);
            this.shippingBatch = this.reader.read({ kind: "shipping", batch })
              .then(results => this.store.cacheShippingGates(results))
              .finally(() => { this.shippingBatch = undefined; });
          }
          await this.shippingBatch;
          continue;
        }
        if (!warming) {
          for (const run of this.runsHoldingMergeGates(page.owners, prKey)) {
            const round = this.store.latestSubmissionIdentity(run.id)?.round ?? 0;
            if (!workflowRunGaveUp({
              status: run.status, phase: run.currentPhase, round, maxRepairRounds: run.maxRepairRounds,
            })) return "pending";
            standing = "spent";
          }
        }
        if (after !== null) await yieldToEventLoop();
      } while (after !== null);
      // No awaits between checking the durable and in-memory inputs and
      // releasing Shipping. A changed observation requires a new live pass.
      if (warming || revision !== this.store.shippingScan().revision) continue;
      if (observations === this.registry.shippingObservationRevision) return standing;
    }
    return "pending";
  }

  /** Shipping and automatic cancellation must agree on which run owns a pull request. */
  private *runsHoldingMergeGates(
    owners: ReturnType<WorkflowStore["mergeGateOwners"]>, prKey?: string,
  ) {
    for (const { bindingId: ownerId, run, gate } of owners) {
      if (gate?.prKey && prKey !== undefined && prKey !== gate.prKey) continue;
      const binding = this.store.getBinding(ownerId);
      if (!binding) continue;
      const observed = this.observedGateCandidate(binding);
      if (gate?.prKey) {
        if (observed?.key === gate.prKey) {
          if (!observed.resolved) yield run;
        } else {
          const pin = getInspectorPr(gate.prKey);
          if (pin?.state === "open" && !observedPrIsResolved(null, null, pin)) yield run;
        }
        continue;
      }
      if (binding.repoRoot) {
        const candidate = this.gateCandidate(binding, observed, { gate: gate ?? undefined });
        if (candidate && (prKey === undefined || candidate.key === prKey)) yield run;
        continue;
      }
      if (observed && !observed.resolved && (prKey === undefined || prKey === observed.key)) {
        yield run;
        continue;
      }
      if (!gate || !binding.sessionId || !binding.sessionRepoRoot || (prKey && prKey === observed?.key)) continue;
      // The newest remaining adoption suffices to test the gate-entry cutoff.
      const adoption = prKey ? getInspectorPr(prKey) : newestOpenInspectorPr(binding.sessionId, binding.sessionRepoRoot, observed?.key);
      if (adoption && !observedPrIsResolved(null, null, adoption) && this.matchesUnpinnedGate(binding, gate, adoption)) yield run;
    }
  }

  /**
   * The creation hook can adopt the PR before its publisher settles. Keep observing
   * that PR, but defer the review round until the action records its ownership.
   */
  async inspectorLocalReview(prKey: string, head: Parameters<LocalReviewMatcher>[1]): ReturnType<LocalReviewMatcher> {
    const adopted = getInspectorPr(prKey);
    if (!adopted || !getInspectorConfig().localReview) return null;
    const session = adopted.sessionId ? this.registry.getSession(adopted.sessionId) : null;
    const repository = `${adopted.owner}/${adopted.repo}`;
    if (session?.cwd && adopted.noteKey === noteKeyFor(session) && adopted.headRefName
      && adopted.observedHeadSha === head.headSha
      && publicationRepositoryMatches(repository, { headRepository: adopted.observedHeadRepository })) {
      for (const attempt of this.store.waitingActionAttemptsForSession(session.id)) {
        if (attempt.sessionAction?.completion.kind !== "pull_request") continue;
        const state = this.store.sessionActionState(attempt);
        if (!state?.anchor || state.expectation !== null || state.anchor.noteKey !== adopted.noteKey
          || adopted.adoptedAt < state.anchor.deliveredAt) continue;
        const submission = this.store.getSubmissionMetadata(attempt.submissionId);
        const run = submission && this.store.getRunMetadata(submission.runId);
        const binding = run && this.store.getBinding(run.bindingId);
        const version = run && this.store.getWorkflowVersionById(run.workflowVersionId);
        if (run?.status !== "waiting_for_action" || binding?.sessionId !== session.id || binding.state !== "active"
          || !binding.sessionRepoRoot || version?.completionPolicy.kind !== "inspector") continue;
        const checkout = workflowCheckoutPath(binding, session);
        if (!checkout) continue;
        const adoptionMatches = binding.sessionRepoRoot === adopted.repoRoot && checkout === adopted.cwd;
        if (binding.repoRoot) {
          const scoped = gitInfo(checkout);
          if (scoped.repoRoot !== canonicalWorktreePath(binding.sessionRepoRoot) || scoped.branch !== adopted.headRefName) continue;
          // The creation hook initially records the session's primary checkout. Until the
          // branch poller retargets it, the attached checkout must prove the PR's origin.
          if (!adoptionMatches && (adopted.source !== "hook" || adopted.cwd !== session.cwd || adopted.repoRoot !== session.repoRoot
            || await (this.options.resolveGitHubOrigin ?? checkoutGitHubOrigin)(checkout).catch(() => null) !== repository.toLowerCase())) continue;
        } else if (!adoptionMatches || adopted.cwd !== session.cwd || adopted.headRefName !== session.gitBranch) continue;
        if (await this.matchLocalReview(run, version, head, binding.sessionRepoRoot)) {
          // The tree lookup yielded. If the action established ownership in the
          // meantime, the ordinary match below can use it on this sweep.
          const current = this.store.getAttempt(attempt.id);
          if (current?.state === "waiting" && this.store.sessionActionState(current)?.expectation === null) {
            return "publication_pending";
          }
        }
      }
    }
    return this.localReviewMatch(prKey, head);
  }

  /**
   * The one answer to "does this pull request head match a passed local review".
   *
   * The completion gate and the Inspector worker both ask here, and nothing else decides it.
   * A head matches when the workflow run that owns the pull request has a passed - not skipped -
   * Local Inspector attempt on its latest submission, and the head's Git tree and the pull
   * request's base branch equal the tree and base that review read. The match is by tree, not
   * by commit, so a re-created commit with the same tree still matches. The gate asks only about
   * its own run.
   *
   * The worker asks about the owning runs newest first, and the newest decides: a newer run
   * whose version has no Local Inspector stage, or whose stage skipped, failed or blocked, is no
   * match even if an older run passed the same tree, because that newer run's gate is waiting
   * for the GitHub review. A newer owner that was cancelled or failed is no match too. Only
   * while the newer run's Local Inspector review is still pending, in a run still going, does an
   * older run's pass keep vouching for a head it already reviewed.
   *
   * Every other case answers null, which keeps today's GitHub review: Local review off, a
   * different tree or base, a head git cannot resolve. A repository holding the Shipping merge
   * grant takes the local path like any other: Shipping accepts a matching local review as
   * merge provenance, and asks this same question on every sweep before it relies on one.
   */
  async localReviewMatch(
    prKey: string,
    head: { headSha: string; baseRefName: string | null },
  ): Promise<WorkflowLocalReviewMatch | null> {
    const adopted = getInspectorPr(prKey);
    if (!adopted || !getInspectorConfig().localReview) return null;
    // Newer owners whose review was still pending when an older pass was consulted. The tree
    // lookup below awaits git, so each is read again afterwards: one that has since decided -
    // failed, skipped, finished, cancelled - takes the decision back from the older pass.
    const pending: Array<{ run: WorkflowRun; version: WorkflowVersion }> = [];
    const stillPending = (owner: { run: WorkflowRun; version: WorkflowVersion }): boolean => {
      const run = this.store.getRun(owner.run.id);
      return Boolean(run) && !["cancelled", "failed", "waiting_for_new_head"].includes(run!.status)
        && this.store.localReviewState(owner.run.id, owner.version).kind === "pending";
    };
    for (const run of this.store.localReviewOwners(adopted.key)) {
      // A cancelled or failed owner still decides, and it decides no: it never finishes a local
      // review, so it can neither vouch for a head nor let an older run's pass stand in for one.
      if (run.status === "cancelled" || run.status === "failed") return null;
      // A run repairing GitHub findings stays on the GitHub path, exactly as its gate does, so
      // the worker keeps answering those threads even if the head would now match.
      if (run.status === "waiting_for_new_head") return null;
      const version = this.store.getWorkflowVersionById(run.workflowVersionId);
      if (version?.completionPolicy.kind !== "inspector") return null;
      const review = this.store.localReviewState(run.id, version);
      if (review.kind === "pending") {
        pending.push({ run, version });
        continue;
      }
      if (review.kind === "none") return null;
      const match = await this.matchLocalReview(run, version, head,
        this.store.getBinding(run.bindingId)?.sessionRepoRoot || adopted.repoRoot);
      if (!match || !pending.every(stillPending)) return null;
      // An owner that appeared during the lookup was never asked. Read the owner set again: every
      // run newer than the matched one must be one already seen pending, still pending above.
      const owners = this.store.localReviewOwners(adopted.key);
      const matched = owners.findIndex((owner) => owner.id === run.id);
      if (matched < 0) return null;
      const seen = new Set(pending.map((owner) => owner.run.id));
      return owners.slice(0, matched).every((owner) => seen.has(owner.id)) ? match : null;
    }
    return null;
  }

  private async matchLocalReview(
    run: Pick<WorkflowRun, "id">,
    version: WorkflowVersion,
    head: { headSha: string; baseRefName: string | null },
    repositoryRoot: string | null,
  ): Promise<WorkflowLocalReviewMatch | null> {
    if (!getInspectorConfig().localReview || !repositoryRoot || !head.baseRefName) return null;
    const review = this.store.localReviewState(run.id, version);
    if (review.kind !== "passed" || localReviewBaseBranch(review.match.baseRef) !== head.baseRefName) return null;
    const tree = await (this.options.resolveCommitTree ?? resolveCommitTree)(repositoryRoot, head.headSha)
      .catch(() => null);
    if (!tree || tree !== review.match.treeOid) return null;
    // The lookup awaited git, so eligibility is checked again here, at the one boundary both the
    // gate and the worker pass through: Local review switched off or the run's review superseded
    // meanwhile both mean no match, and the GitHub review stays.
    if (!getInspectorConfig().localReview) return null;
    // A run cancelled, failed or sent to repair GitHub findings during the lookup keeps its
    // completed attempts, so its own status is read again too: such a run vouches for nothing.
    const status = this.store.getRun(run.id)?.status;
    if (!status || ["cancelled", "failed", "waiting_for_new_head"].includes(status)) return null;
    const after = this.store.localReviewState(run.id, version);
    if (after.kind !== "passed" || after.match.attemptId !== review.match.attemptId
      || after.match.treeOid !== review.match.treeOid) return null;
    return { ...review.match, headSha: head.headSha };
  }

  /**
   * Give a run that spent its repair budget more rounds, so it stops being a dead end.
   *
   * Restore a spent Inspector findings gate to its PR observer. A self-resuming
   * parked round goes back to its session observer. A manual parked round only
   * needs the budget for Resubmit. None of these transitions spends a round.
   */
  grantRepairRounds(
    runId: string,
    input: GrantWorkflowRepairRounds,
    now = Date.now(),
  ): WorkflowRuntimeMutation<WorkflowRun> {
    const run = this.store.getRun(runId);
    if (!run) return { ok: false, reason: "not_found", message: "No such workflow run" };
    /*
     * A replay of a grant that already landed is that grant, not a second one.
     *
     * The action store deliberately RETAINS its request id across a failed response, so a
     * network error on a grant that actually committed comes back with the same id. Without
     * this the replay would hit the `run_not_waiting` refusal below - the run is no longer
     * spent, precisely because the first attempt worked - and tell the operator their run
     * could not be granted rounds it already has. Every sibling action keys idempotency the
     * same way; this one has an event rather than a trigger key to key off.
     */
    const replay = this.store.replayRepairRoundGrant(run.id, input.requestId, now);
    if (replay) {
      if (replay.resumedPrKey) this.observeGrantedInspectorGate(run.id, replay.resumedPrKey, now);
      return { ok: true, value: replay.run, idempotent: true };
    }
    const latest = this.store.latestSubmission(run.id);
    if (!latest) return { ok: false, reason: "not_found", message: "The run has no submission" };
    if (!workflowRunPhaseRecognized(run.currentPhase) || !canGrantRepairBudget({
      status: run.status,
      phase: run.currentPhase,
      round: latest.round,
      maxRepairRounds: run.maxRepairRounds,
    }, repositoryCaptureRetryAvailable(run))) {
      return {
        ok: false,
        reason: "run_not_waiting",
        message: "Only a run that has spent its repair budget can be granted more rounds",
      };
    }
    const granted = Math.min(run.maxRepairRounds + input.rounds, WORKFLOW_LIMITS.repairRoundsMax);
    if (granted <= run.maxRepairRounds) {
      return {
        ok: false,
        reason: "conflict",
        message: `A run may not exceed ${WORKFLOW_LIMITS.repairRoundsMax} repair rounds`,
      };
    }
    const inspectorGate = this.store.inspectorGateForRoundGrant(run, latest, now);
    // Shipping uses workflowRunGaveUp's round > maxRepairRounds check. Raising the limit
    // alone can turn workflow-gate-spent into workflow-gate-pending while Inspector still
    // skips the blocked run. Restore waiting_for_new_head in the same write so the
    // pending veto points to a gate its observer can actually advance.
    const restore = inspectorGate
      ? { status: "waiting_for_new_head" as const, phase: "inspector_findings" as const,
          gateState: inspectorGate as unknown as WorkflowJson }
      : this.parkedRestoreForGrant(run);
    let updated: WorkflowRun | null;
    try {
      updated = this.store.grantRunRepairRounds(run.id, granted, restore, latest.round + 1, {
        kind: "repair_rounds_granted",
        payload: {
          requestId: input.requestId,
          from: run.maxRepairRounds,
          to: granted,
          round: latest.round,
          resumed: restore?.status ?? null,
          ...(restore?.status === "waiting_for_new_head" ? { currentObservationRequired: true } : {}),
        },
      }, now);
    } catch (error) {
      // Only the lifecycle table's refusal is a refusal. The transaction rolled back, so the
      // run is untouched. Any other store failure is a server fault and keeps its 500.
      if (!(error instanceof WorkflowRunLifecycleError)) throw error;
      console.warn(`[workflow] run=${run.id} grant refused by lifecycle: ${error.message}`);
      return {
        ok: false,
        reason: "conflict",
        message: "The run cannot be moved back into its parked phase after this grant. Resubmit it instead.",
      };
    }
    if (!updated) {
      return { ok: false, reason: "conflict", message: "The run finished before the grant landed" };
    }
    if (inspectorGate?.prKey) this.observeGrantedInspectorGate(run.id, inspectorGate.prKey, now);
    else this.publishRun(run.id);
    return { ok: true, value: updated };
  }

  private observeGrantedInspectorGate(runId: string, prKey: string, now: number): void {
    try {
      this.publishRun(runId);
    } finally {
      void this.reobserveGatePullRequest(runId, prKey, now);
      this.scheduleGateEvaluation(runId, null);
    }
  }

  /** Return a parked session wait to its observer. Other grants leave Resubmit to the operator. */
  private parkedRestoreForGrant(run: WorkflowRun): {
    status: WorkflowRun["status"];
    phase: WorkflowRunPhase;
    gateState: WorkflowJson | null;
  } | null {
    const parkedPhase = workflowRoundLimitParkedPhase({
      status: run.status,
      phase: run.currentPhase,
      gateState: run.gateState,
    });
    // Resubmit can exhaust the budget from a blocked capture as well as from a session wait.
    // Only phases owned by the session observer can be restored to waiting_for_session.
    if (!parkedPhase || !workflowRunPhaseRecognized(parkedPhase)
      || !WORKFLOW_RUN_PHASE_STATUSES[parkedPhase].includes("waiting_for_session")) return null;
    const binding = this.store.getBinding(run.bindingId);
    const version = this.store.getWorkflowVersionById(run.workflowVersionId);
    if (!binding || !version) return null;
    if (!workflowRunResumesItself({
      phase: parkedPhase,
      resumptionPolicy: version.resumptionPolicy,
      deliveryMode: binding.deliveryMode,
    })) {
      return null;
    }
    // The gate, not `null`. The parked phase this restores into may be `pr_handoff`, whose
    // whole branch is driven by the gate context - restoring the phase without it would put
    // the run back in a state the GitHub Inspector poller then skips.
    return {
      status: "waiting_for_session",
      phase: parkedPhase,
      gateState: (this.gateState(run) as unknown as WorkflowJson | null),
    };
  }

  async cancelAndPublish(
    runId: string,
    { requestId, publish = true }: { requestId: string; publish?: boolean },
    authorized = () => true,
  ): Promise<WorkflowRuntimeMutation<ReturnType<typeof handoffResult>>> {
    const replay = (row: PublishHandoff): WorkflowRuntimeMutation<ReturnType<typeof handoffResult>> =>
      row.runId === runId ? { ok: true, value: handoffResult(row), idempotent: true }
        : { ok: false, reason: "conflict", message: "That request belongs to another run." };
    const prior = this.store.publishHandoff(requestId);
    if (prior) return replay(prior);
    const run = this.store.getRun(runId);
    const binding = run && this.store.getBinding(run.bindingId);
    if (!run || !binding) return { ok: false, reason: "not_found", message: "No such workflow run" };
    if (binding.state !== "active") return { ok: false, reason: "inactive_binding", message: "The workflow binding is no longer active." };
    const owner = binding.sessionId && this.registry.getSession(binding.sessionId);
    if (!owner || owner.state === "exited" || noteKeyFor(owner) !== binding.noteKey) {
      return { ok: false, reason: "session_unavailable", message: "The bound conversation is no longer live." };
    }
    const checkout = workflowCheckoutPath(binding, owner);
    const work = publish && canMessage(owner) ? await checkoutPublishable(checkout).catch(() => null) : false;
    // Git yields to other requests, session changes and live flag updates.
    if (!authorized() || !featureEnabled(WORKFLOW_INBOX_CARDS_FLAG_ID)) {
      return { ok: false, reason: "conflict", message: "Workflow control is no longer available." };
    }
    const recorded = this.store.publishHandoff(requestId);
    if (recorded) return replay(recorded);
    const session = this.registry.getSession(owner.id);
    const current = this.store.getRun(runId);
    const live = this.store.getBinding(binding.id);
    if (!session || session.state === "exited" || noteKeyFor(session) !== binding.noteKey
        || !live || live.updatedAt !== binding.updatedAt || workflowCheckoutPath(live, session) !== checkout
        || !current || current.updatedAt !== run.updatedAt || current.status !== run.status || current.currentPhase !== run.currentPhase) {
      return { ok: false, reason: "conflict", message: "The workflow changed while checking for work. Read the run again." };
    }
    let packet: string | null = null;
    const reason = !publish ? "opted_out" : !canMessage(session) ? "cannot_message"
      : work === null ? "checkout_unavailable" : work ? "pending" : "nothing_to_publish";
    if (reason === "pending") {
      const skill = this.requireSkill(session, PULL_REQUEST_SKILL);
      if (!skill.ok) return { ok: false, reason: "unsupported_mode", message: skill.message };
      const action = this.store.getSessionAction(PULL_REQUEST_SESSION_ACTION_ID);
      const slot = this.pullRequestWriting.repositorySlotForBinding(session, binding);
      if (!slot || !action) return { ok: false, reason: "conflict", message: "The PR action or repository assignment is unavailable." };
      const summary = this.store.runSummary(runId);
      try {
        packet = renderPrHandoff({
          ...this.pullRequestWriting.detachedPublication(binding),
          detachedWorkflow: { action: action.promptMarkdown, ended: runIsTerminal(run) },
          bindingPullRequestRepoSlot: slot,
          workflowName: summary?.workflowName ?? "Workflow", workflowVersion: summary?.workflowVersion ?? 0,
          runId, originalGoal: this.originalGoal(runId), skillCommand: skill.command,
          repoRoot: checkout, workflowEvidence: false,
        }).payload;
      } catch (error) {
        return { ok: false, reason: "conflict", message: String(error) };
      }
    }
    const row: PublishHandoff = { runId, requestId, sessionId: session.id, noteKey: binding.noteKey,
      packet, attempts: 0, outcome: packet ? "pending" : "none", reason };
    const running = this.runningAttemptIdsForBinding(binding.id);
    if (!this.store.archiveForPublication(binding.id, row, Date.now())) {
      return { ok: false, reason: "conflict", message: "This run no longer owns the active binding." };
    }
    this.engine.stopCheckAttempts(running);
    this.publishHandoffs.attempt(row);
    this.publishRun(runId);
    this.publishBinding(binding.id);
    return { ok: true, value: handoffResult(this.store.publishHandoff(requestId)!) };
  }

  async preparePr(
    runId: string,
    requestId: string,
    now = Date.now(),
  ): Promise<WorkflowRuntimeMutation<WorkflowDelivery>> {
    const run = this.store.getRun(runId);
    const gate = run ? this.gateState(run) : null;
    const binding = run ? this.store.getBinding(run.bindingId) : null;
    const version = run ? this.store.getWorkflowVersionById(run.workflowVersionId) : null;
    const submission = run ? this.store.latestSubmission(run.id) : null;
    if (!run || !gate || !binding || !submission || version?.completionPolicy.kind !== "inspector") {
      return { ok: false, reason: "not_found", message: "No active GitHub Inspector gate exists" };
    }
    const prior = this.store.listEvents(run.id).find((event) =>
      event.kind === "pr_handoff_prepared"
      && event.payload
      && !Array.isArray(event.payload)
      && typeof event.payload === "object"
      && event.payload.requestId === requestId
      && typeof event.payload.deliveryId === "string");
    if (
      prior?.payload
      && !Array.isArray(prior.payload)
      && typeof prior.payload === "object"
      && typeof prior.payload.deliveryId === "string"
    ) {
      const existing = this.store.getDelivery(prior.payload.deliveryId);
      if (existing) return { ok: true, value: existing, idempotent: true };
    }
    if (
      run.status !== "waiting_for_pr"
      || !["offer_prepare_pr", "prepare_pr"].includes(version.completionPolicy.missingPrAction)
      || !["missing_pr", "unadopted_pr"].includes(gate.waitReason ?? "")
      || !binding.sessionId
    ) {
      return {
        ok: false,
        reason: "run_not_waiting",
        message: "This published workflow does not currently offer PR preparation",
      };
    }
    const session = this.registry.getSession(binding.sessionId);
    if (!session || session.state === "exited") {
      return {
        ok: false,
        reason: "session_unavailable",
        message: "The bound session is not available to prepare this pull request",
      };
    }
    const skill = this.requireSkill(session, PULL_REQUEST_SKILL);
    if (!skill.ok) {
      return {
        ok: false,
        reason: "unsupported_mode",
        message: skill.message,
      };
    }
    let reviewedPullRequest: ReviewedPullRequest;
    let stackInstruction: string | null;
    try {
      reviewedPullRequest = this.pullRequestWriting.reviewed(run, binding, submission);
      stackInstruction = this.pullRequestWriting.publicationInstruction(binding, submission);
    } catch (error) {
      if (error instanceof ReviewedPullRequestBaseChanged) this.blockInspectorForBaseReview(run.id, submission.id, error, now);
      return { ok: false, reason: "conflict", message: String(error) };
    }
    if (reviewedPullRequest.kind === "unchanged") {
      return { ok: false, reason: "conflict", message: "The reviewed checkout had no changes to publish." };
    }
    const rendered = renderPrHandoff({
      reviewedPullRequest,
      bindingPullRequestRepoSlot: reviewedPullRequest.kind === "legacy"
        ? this.pullRequestWriting.repositorySlotForBinding(session, binding) : null,
      workflowName: this.store.runSummary(run.id)?.workflowName ?? "Workflow",
      workflowVersion: version.version,
      runId: run.id,
      originalGoal: this.originalGoal(run.id),
      skillCommand: skill.command,
      repoRoot: binding.repoRoot || null,
      workflowEvidence: versionSupportsWorkflowEvidence(version),
      stackInstruction,
      coverageNotice: workflowCoverageNotice(this.store.runDetail(run.id)?.coverage ?? null),
    });
    const prepared = this.store.prepareDelivery({
      id: randomUUID(),
      runId: run.id,
      submissionId: submission.id,
      kind: "pr_handoff",
      sessionId: binding.sessionId,
      noteKey: binding.noteKey,
      payload: rendered.payload,
      payloadSha256: rendered.payloadSha256,
    }, now);
    if (!prepared.idempotent) {
      this.store.appendEvent(run.id, "pr_handoff_prepared", {
        requestId,
        deliveryId: prepared.delivery.id,
        payloadSha256: prepared.delivery.payloadSha256,
      }, now);
    }
    this.store.setRunState(run.id, "waiting_for_session", "pr_handoff", gate as unknown as WorkflowJson, now);
    this.publishRun(run.id);
    if (binding.deliveryMode === "live") await this.deliverPrepared(prepared.delivery.id, false);
    return { ok: true, value: this.store.getDelivery(prepared.delivery.id) ?? prepared.delivery, idempotent: prepared.idempotent };
  }

  async recoverStaleInspectorGrant(
    runId: string,
    requestId: string,
    input: RecoverStaleInspectorGrant,
    now = Date.now(),
  ): Promise<WorkflowRuntimeMutation<WorkflowRun>> {
    let recovered = this.store.recoverStaleInspectorGrant(runId, requestId, input, now);
    if (recovered && "verifyPrUrl" in recovered) {
      const key = JSON.stringify([runId, requestId, input.grantRequestId, input.submissionId,
        input.staleHeadSha, input.currentHeadSha, recovered.verifyPrUrl]);
      let read = this.inspectorRecoveryReads.get(key);
      if (!read) {
        read = readInspectorBranchActivity(recovered.verifyPrUrl, input.currentHeadSha)
          .finally(() => this.inspectorRecoveryReads.delete(key));
        this.inspectorRecoveryReads.set(key, read);
      }
      // Only the provider read is shared. Every caller checks the current run and receipt.
      const activity = await read;
      recovered = this.store.recoverStaleInspectorGrant(runId, requestId, input, now, activity ?? undefined);
    }
    if (!recovered || "verifyPrUrl" in recovered) return { ok: false, reason: "conflict",
      message: "Recovery requires matching legacy grant evidence and a current branch tip continuously held since before the grant" };
    if (!recovered.idempotent) this.publishRun(runId);
    if (this.gateState(recovered.run)?.grantObservation?.verifiedHeadSha === input.currentHeadSha) {
      this.scheduleGateEvaluation(runId, null, { recoveryRequestId: requestId });
    }
    return { ok: true, value: recovered.run, idempotent: recovered.idempotent };
  }

  // Only a dashboard confirmation can supply this one-evaluation exception.
  // No change to the PR ledger, Shipping provenance or any other run.
  async waiveInspector(runId: string, requestId: string, prKey: string, head: string): Promise<WorkflowRuntimeMutation<WorkflowRun>> {
    return this.withGateLock<WorkflowRuntimeMutation<WorkflowRun>>(runId, async () => {
      const run = this.store.getRun(runId);
      const gate = run && this.gateState(run);
      const refusal: WorkflowRuntimeRefusal = { ok: false, reason: "conflict",
        message: "Cannot waive this review. Verify the open head, outstanding findings and other workflow requirements." };
      if (!run || !gate) return refusal;
      if (run.status === "completed" && gate.waivedHeadSha === head && gate.prKey === prKey) {
        return { ok: true, value: run, idempotent: true };
      }
      const matches = (pr: InspectorPr | null) => pr?.lastFailKind === "too-large" && pr.lastAttemptSha === head
        && pr.observedHeadSha === head && pr.observedState === "OPEN" && pr.state === "open";
      const before = getInspectorPr(prKey);
      if (run.status !== "blocked" || run.currentPhase !== "inspector_review_too_large"
          || gate.waitReason !== "review_too_large" || gate.prKey !== prKey || gate.targetHeadSha !== head
          || gate.observedHeadSha !== head || !matches(before) || !this.options.reobservePullRequest) return refusal;
      const fresh = await this.options.reobservePullRequest(prKey).catch(() => null);
      const ledger = loadInspectorInspection(prKey);
      if (!fresh?.ok || fresh.state !== "OPEN" || fresh.reviewHold || !ledger || !matches(ledger)
          || ledger.observedAt === null || ledger.baseRefName !== before?.baseRefName
          || loadInspectorComments(prKey).some(row => row.status !== "resolved")) return refusal;
      await this.evaluateInspectorGate(runId, { prKey, observedHeadSha: head, observedAt: ledger.observedAt,
        observedState: "OPEN", ledger }, undefined, { prKey, head, requestId });
      const updated = this.store.getRun(runId);
      return updated?.status === "completed" && this.gateState(updated)?.waivedHeadSha === head
        ? { ok: true, value: updated } : refusal;
    });
  }

  recheckInspector(
    runId: string,
    requestId: string,
    now = Date.now(),
    retry?: { retryHead: string; retryAt: number },
  ): WorkflowRuntimeMutation<WorkflowRun> {
    const run = this.store.getRun(runId);
    if (!run || !this.gateState(run)) {
      return { ok: false, reason: "not_found", message: "No active GitHub Inspector gate exists" };
    }
    const repeated = this.store.listEvents(run.id).some((event) =>
      event.kind === "inspector_recheck_requested"
      && event.payload
      && !Array.isArray(event.payload)
      && typeof event.payload === "object"
      && event.payload.requestId === requestId);
    if (repeated) return { ok: true, value: run, idempotent: true };
    if (runIsTerminal(run)) {
      return {
        ok: false,
        reason: "run_not_waiting",
        message: "This GitHub Inspector gate is already terminal",
      };
    }
    const refreshPreparedFeedback = this.store.recoverableInspectorFeedback(run) !== null;
    const canEvaluate = inspectorRecoveryCanRecheck({
      status: run.status, phase: run.currentPhase,
      recoverableInspectorFeedback: refreshPreparedFeedback,
    });
    if (!canEvaluate) {
      return {
        ok: false,
        reason: "run_not_waiting",
        message: "This GitHub Inspector gate is not waiting in a state a recheck can advance",
      };
    }
    const gate = this.gateState(run);
    if (retry) {
      // Only the failed attempt the operator saw. A normal recheck remains read-only.
      const pr = gate?.prKey ? getInspectorPr(gate.prKey) : null;
      const target = inspectorRetryTarget(pr, gate?.targetHeadSha ?? null);
      if (!pr || run.currentPhase !== "inspector_review_backoff" || run.status !== "waiting_for_inspector"
          || target?.retryHead !== retry.retryHead || target.retryAt !== retry.retryAt) {
        return { ok: false, reason: "run_not_waiting", message: "This Inspector attempt changed. Refresh the run." };
      }
      updateInspectorPr(pr.key, { nextAttemptAt: null }, now);
    }
    this.store.appendEvent(run.id, "inspector_recheck_requested", { requestId, ...retry }, now);
    const isClosedBlock = run.status === "blocked" && run.currentPhase === "inspector_pr_closed";
    if (isClosedBlock && gate && !this.options.reobservePullRequest) {
      // Without a GitHub re-observer (focused local tests), still enforce all local and checkout holds.
      this.trackBackgroundTask(
        this.supersedeClosedPrRunIfCompleted(run, gate, now).then(() => {}),
      );
      return { ok: true, value: this.store.getRun(run.id) ?? run };
    }
    this.scheduleGateEvaluation(run.id, null, { refreshPreparedFeedback });
    const grant = gate?.grantObservation;
    // A wait on a retired row is the same dead end as the closed block: only a read of GitHub
    // can say whether the pull request is open again. The evaluation scheduled above holds it
    // as closed first, so the read's answer reaches the block like any other.
    const retiredWait = (run.status === "waiting_for_inspector" || run.status === "waiting_for_new_head") && !grant
      && gate?.prKey != null && getInspectorPr(gate.prKey)?.state === "closed";
    if (gate?.prKey && (isClosedBlock
        || retiredWait
        || (run.status === "waiting_for_new_head" && grant && !grant.verifiedHeadSha))) {
      void this.reobserveGatePullRequest(run.id, gate.prKey, grant?.requestedAt,
        isClosedBlock ? requestId : undefined);
    }
    return { ok: true, value: run };
  }

  /**
   * Ask GitHub again about the pull request a recovery block is pinned to.
   *
   * The ledger alone cannot lift such a block once its row is retired: the sweep stops reading
   * a row the moment it reads it closed, so a pull request open on GitHub - never closed, or
   * reopened since - would stay blocked for good. The read signals what GitHub said, and the
   * gate evaluation that signal starts lifts the block if it said open. A read that failed is
   * recorded on the run, so a block that stayed put says why.
   */
  private reobserveGatePullRequest(runId: string, prKey: string, afterGrant?: number, recoveryRequestId?: string): Promise<boolean> {
    const reobserve = this.options.reobservePullRequest;
    if (!reobserve) return Promise.resolve(false);
    // A read started in the same millisecond as a grant cannot prove ordering after restart.
    const start = afterGrant === Date.now() ? new Promise<void>(resolve => setTimeout(resolve, 1)) : Promise.resolve();
    const task = start.then(() => reobserve(prKey))
      .catch((error: unknown) => ({
        ok: false as const,
        error: error instanceof Error ? error.message : String(error),
      }))
      .then(async (result) => {
        if (result.ok) {
          if (recoveryRequestId && (result.state === "MERGED" || result.state === "CLOSED")) {
            try {
              const currentRun = this.store.getRun(runId);
              const currentGate = currentRun ? this.gateState(currentRun) : null;
              const superseded = currentRun && currentGate
                && currentRun.status === "blocked" && currentRun.currentPhase === "inspector_pr_closed"
                ? await this.supersedeClosedPrRunIfCompleted(currentRun, currentGate, Date.now(), {
                    reviewHold: result.reviewHold === true,
                  })
                : false;
              if (!superseded && result.state === "MERGED" && result.mergedCiWitness) {
                await this.recoverMergedDuplicate(runId, prKey, result.mergedCiWitness);
              }
              if (this.store.getRun(runId)?.currentPhase === "inspector_pr_closed") {
                this.store.appendEvent(runId, "duplicate_publication_recovery_held", { prKey, requestId: recoveryRequestId });
                this.publishRun(runId);
              }
            } catch (error) {
              this.store.appendEvent(runId, "inspector_pr_reobserve_failed", { prKey, requestId: recoveryRequestId, error: String(error) });
              this.publishRun(runId);
            }
          }
          return true;
        }
        const run = this.store.getRun(runId);
        if (!run || runIsTerminal(run)) return false;
        this.store.appendEvent(runId, "inspector_pr_reobserve_failed", { prKey, error: result.error });
        this.publishRun(runId);
        return false;
      });
    this.trackBackgroundTask(task.then(() => {}));
    return task;
  }

  private async recoverMergedDuplicate(runId: string, prKey: string, ci: MergedCiWitness) {
    const run = this.store.getRun(runId);
    const binding = run && this.store.getBinding(run.bindingId);
    const gate = run && this.gateState(run);
    if (!run || !binding?.sessionId || !binding.sessionCwd || binding.repoRoot || !gate?.prUrl
      || run.status !== "blocked" || run.currentPhase !== "inspector_pr_closed" || gate.waitReason !== "pr_closed"
      || gate.prKey !== prKey || gate.failedHeadSha || gate.grantObservation || gate.findingFingerprints.length
      || (gate.targetHeadSha && gate.targetHeadSha !== ci.headSha)
      || (gate.observedHeadSha && gate.observedHeadSha !== ci.headSha)) return;
    const sessionId = binding.sessionId;
    const proof = duplicatePublicationProof(this.store, run, binding, sessionId, prKey, ci);
    if (!proof) return;
    const session = this.registry.getSession(sessionId);
    const source = run.intent?.intentSource;
    if (!session?.task || !source || source.resolvedPromptRevision !== source.promptRevision) return;
    const taskId = session.task.id;
    const workflowId = this.store.getWorkflowVersionById(run.workflowVersionId)?.workflowId;
    const current = () => {
      const s = this.registry.getSession(sessionId);
      const task = this.registry.getTask(taskId);
      const goal = this.registry.getGoal(sessionId);
      const episode = this.registry.recordedWorkEpisodeForSession(sessionId);
      const ledger = getInspectorPr(prKey);
      const owner = this.store.activeBindingForNote(binding.noteKey);
      return !!s && noteKeyFor(s) === binding.noteKey && s.task?.id === taskId && task?.status === "running" && task.sessionId === sessionId
        && isImplementationTaskKind(task.kind) && !task.extraRepos.length
        && task.workflowId === workflowId && task.dispatchedAt !== null && task.dispatchedAt <= proof.prior.run.startedAt
        && task.branch === ci.branch && task.repoRoot === binding.sessionRepoRoot && task.worktreePath === binding.sessionCwd
        && s.state === "idle" && !isPaused(s) && s.lastActivity === session.lastActivity && !s.queue?.openCount && !hasBlocker(s) && !isAwaiting(s)
        && !awaitsOperator(s)
        && !this.registry.completionHeldByQuestion(s)
        && s.workCycle?.generation === session.workCycle?.generation && s.gitBranch === ci.branch && s.cwd === binding.sessionCwd
        && owner?.id === binding.id && owner.deliveryMode === "live" && owner.triggerMode === "foreman_complete"
        && owner.sessionId === sessionId && owner.workflowVersionId === run.workflowVersionId
        && !this.bindingModeBlock(s, owner.triggerMode, owner.deliveryMode)
        && inspectorPosture(getInspectorConfig(), s.cwd, s.repoRoot) === "live"
        && this.registry.getQueue(sessionId)?.promptedDecision?.outcome === "workflow_claimed"
        && !!goal?.relationship && goal.relationship !== "unclear" && !goal.pendingPrompts.length
        && !automaticWrapupBlock({ taskKind: task.kind, workflowId: task.workflowId,
          automaticBinding: owner?.triggerMode === "foreman_complete", objective: goal.objective,
          skipScoutWrapup: false, skipReviewArtifactWrapup: false })
        && goal.objectiveVersion === source.objectiveVersion && goal.promptRevision === source.promptRevision
        && goal.resolvedPromptRevision === source.promptRevision && !!episode?.promptedAt
        && this.store.deliveredActionOwnsPrompt(run.id, sessionId, episode.episodeId, episode.promptedAt,
          goal.promptRevision, proof.duplicate.actionId)
        && ledger?.state === "closed" && ledger.observedState === "MERGED" && ledger.headRefName === ci.branch
        && ledger.sessionId === sessionId && ledger.repoRoot === binding.sessionRepoRoot && ledger.url === gate.prUrl
        && ledger.observedHeadSha === ci.headSha && ledger.cleanReviewHeadSha === ci.headSha && ledger.headSha === ci.headSha
        && ledger.reviewPosture === "live" && ledger.reviewComplete === true && !ledger.lastError && !loadInspectorComments(prKey).some(f => f.status !== "resolved");
    };
    if (!current()) return;
    const evidence = proof.duplicate.evidence;
    const artifacts = evidence.publication?.localArtifacts ?? [];
    const revision = this.options.publicationCheckoutRevision ?? publicationCheckoutRevision;
    const deadline = performance.now() + PUBLICATION_REVISION_BUDGET_MS;
    const before = revision(binding.sessionCwd, artifacts, deadline);
    if (!before) return;
    const remaining = deadline - performance.now();
    const [probe, head] = await Promise.all([this.probeRepository(binding, repositoryProbeEvidence(proof.duplicate.terminal.context)),
      (this.options.readRepositoryHead ?? readWorkflowRepositoryHead)(binding.sessionCwd)]);
    if (!head || head.repositoryId !== proof.accepted.expected.repositoryRoot || head.headOid !== ci.headSha || head.branch !== ci.branch
      || !probe.contentTreeOid || !probeMatchesRepositoryContent(probe, evidence) || !probeMatchesRepositoryContent(probe, proof.accepted.evidence)) return;
    const until = performance.now() + remaining;
    if (this.store.recoverDuplicatePublication(run, gate, { ...gate, waitReason: null, targetHeadSha: ci.headSha,
      observedHeadSha: ci.headSha, reviewPosture: "live" }, {
      acceptedRunId: proof.prior.run.id, acceptedSubmissionId: proof.accepted.terminal.id,
      duplicateSubmissionId: proof.duplicate.terminal.id, handoffAt: proof.prior.claimedAt, prKey, ...ci,
    }, () => {
      const accepted = this.store.getRun(proof.prior.run.id);
      if (accepted?.status !== "completed" || accepted.evidencePrunedAt
        || accepted.updatedAt !== proof.prior.run.updatedAt || !current()
        || revision(binding.sessionCwd!, artifacts, until, ci.headSha) !== before) return false;
      // Current capture can exclude the historical daemon packet that the duplicate
      // counted. Both frozen versions were proved above. Preserve human message IDs
      // as well as the fingerprint, which deduplicates decisions with identical text.
      const live = this.freezeRunIntent(binding, Date.now());
      return !!live && [accepted.intent, run.intent].some(reviewed =>
        reviewed?.fingerprint === live.fingerprint && reviewed.sourceNoteKey === live.sourceNoteKey
        && isDeepStrictEqual(reviewed.decisions, live.decisions)) && performance.now() < until;
    })) {
      this.publishRun(runId);
    }
  }

  async restartFull(
    runId: string,
    input: RestartFullWorkflow,
    now = Date.now(),
  ): Promise<WorkflowRuntimeMutation<WorkflowSubmitResult>> {
    const run = this.store.getRun(runId);
    const binding = run ? this.store.getBinding(run.bindingId) : null;
    const triggerKey = binding
      ? `manual:${binding.id}:restart-full:${input.requestId}`
      : null;
    const existing = triggerKey ? this.store.submissionByTrigger(triggerKey) : null;
    if (run && existing?.runId === run.id) {
      const binding = this.store.getBinding(run.bindingId);
      const resumed = binding
        ? this.resumeReservedCapture(binding, run, existing, now)
        : null;
      if (resumed) {
        return this.captureAndActivate(
          resumed.binding,
          resumed.run,
          resumed.submission,
          resumed.previousFingerprint,
        );
      }
      return {
        ok: true,
        value: { run, submission: existing },
        idempotent: true,
      };
    }
    const gate = run ? this.gateState(run) : null;
    const latest = run ? this.store.latestSubmission(run.id) : null;
    if (!run || !gate || !binding || !latest) {
      return { ok: false, reason: "not_found", message: "No active GitHub Inspector gate exists" };
    }
    const abandoningBypass =
      run.status === "waiting_for_new_head"
      || latest.mode === "inspector_only";
    if (runIsTerminal(run) || !workflowRunPhaseRecognized(run.currentPhase) || !abandoningBypass) {
      return {
        ok: false,
        reason: "run_not_waiting",
        message: "Full restart is the explicit escape from an active GitHub Inspector-only repair",
      };
    }
    if (input.confirmation !== "RESTART FULL WORKFLOW") {
      return {
        ok: false,
        reason: "confirmation_required",
        message: "Type RESTART FULL WORKFLOW to abandon the active GitHub Inspector-only repair",
      };
    }
    if (latest.round > run.maxRepairRounds) {
      // Through the one round-limit writer, which now records the budget AND carries the gate.
      // Writing the gate straight into the phase detail was the other half of the collision:
      // it kept the review and lost the budget, exactly as `blockForRoundLimit` kept the
      // budget and lost the review.
      this.store.blockForRoundLimit(run, now);
      this.publishRun(run.id);
      return { ok: false, reason: "round_limit", message: "The workflow has exhausted its repair rounds" };
    }
    const created = this.store.createRepairSubmission({
      id: randomUUID(),
      runId: run.id,
      round: latest.round + 1,
      triggerSource: "manual",
      triggerKey: triggerKey!,
      context: {},
      evidence: {},
      now,
    });
    // The restart's whole purpose is another real attempt at the graph, so the Commands it
    // re-reaches must be allowed to run again rather than reporting a budget the abandoned
    // Inspector-only repair spent. Written against the round the new submission just took.
    this.store.setRunCheckBudgetEpoch(run.id, created.submission.round, now);
    this.store.appendEvent(run.id, "inspector_only_abandoned_for_full_restart", {
      requestId: input.requestId,
      priorPrKey: gate.prKey,
      priorHeadSha: gate.targetHeadSha,
      submissionId: created.submission.id,
    }, now);
    this.publishRun(run.id);
    if (created.idempotent && created.submission.status !== "capturing") {
      return { ok: true, value: { run: created.run, submission: created.submission }, idempotent: true };
    }
    return this.captureAndActivate(
      binding,
      created.run,
      created.submission,
      latest.evidenceFingerprint,
      false,
    );
  }

  private refusePacketRetry(delivery: WorkflowDelivery, requestId: string, now: number): WorkflowRuntimeRefusal {
    const message = this.store.runSummary(delivery.runId)?.recovery?.retryRefusal
      ?? "This packet cannot be sent again from here. Resubmit for a fresh review.";
    return this.refuseStaleDeliveryRetry(delivery.runId, requestId, message, now);
  }

  async retryDelivery(
    deliveryId: string,
    input: RetryWorkflowDelivery,
    now = Date.now(),
  ): Promise<WorkflowRuntimeMutation<WorkflowDelivery>> {
    const delivery = this.store.getDelivery(deliveryId);
    if (!delivery) return { ok: false, reason: "not_found", message: "No such workflow delivery" };
    const run = this.store.getRun(delivery.runId);
    if (!run || runIsTerminal(run)) {
      return {
        ok: false,
        reason: "invalid_delivery_state",
        message: "A terminal workflow run cannot deliver another repair packet",
        current: run ? this.presentRun(run) : null,
      };
    }
    const prior = this.deliveryActionEvent(delivery.runId, "delivery_retry_completed", input.requestId);
    if (prior) {
      return {
        ok: true,
        value: this.store.getDelivery(delivery.id) ?? delivery,
        idempotent: true,
      };
    }
    if (delivery.state !== "refused") {
      return {
        ok: false,
        reason: "invalid_delivery_state",
        message: "Only a positively refused delivery can be retried",
        current: delivery,
      };
    }
    if (delivery.freshReviewCause) return this.refusePacketRetry(delivery, input.requestId, now);
    // Refused before anything is recorded, so the same request can be retried after the restart.
    if (this.stopping) {
      return {
        ok: false,
        reason: "session_unavailable",
        message: "Mission Control is restarting; retry this delivery once it is back",
      };
    }
    const targeted = this.store.confirmDeliveryRetryTarget(
      delivery.id,
      input.expectedSessionId,
      input.expectedNoteKey,
      now,
    );
    if (!targeted) {
      return {
        ok: false,
        reason: "conflict",
        message: "The workflow attachment changed; refresh before confirming this retry target",
        current: this.store.getBinding(run.bindingId),
      };
    }
    // A blocked action is re-armed with its packet first. Retrying the packet alone is refused
    // as `session_action_not_waiting`, which used to park the run where nothing could clear it.
    const actionAttempt = delivery.kind === "session_action" && delivery.nodeAttemptId
      ? this.store.getAttempt(delivery.nodeAttemptId) : null;
    if (delivery.kind === "session_action" && actionAttempt?.state !== "waiting"
      && !this.store.rearmRefusedSessionAction({ runId: run.id, deliveryId: delivery.id, requestId: input.requestId, now })) {
      return {
        ok: false,
        reason: "invalid_delivery_state",
        message: "This action's packet cannot be sent again from here; use the run's recovery actions instead",
        current: this.store.getDelivery(delivery.id) ?? targeted,
      };
    }
    await this.deliverPrepared(delivery.id, true);
    const updated = this.store.getDelivery(delivery.id) ?? targeted;
    this.store.appendEvent(delivery.runId, "delivery_retry_completed", {
      deliveryId,
      requestId: input.requestId,
      sessionId: input.expectedSessionId,
      noteKey: input.expectedNoteKey,
      state: updated.state,
    }, Date.now());
    return { ok: true, value: updated };
  }

  async resolveDelivery(
    deliveryId: string,
    input: ResolveWorkflowDelivery,
    now = Date.now(),
  ): Promise<WorkflowRuntimeMutation<WorkflowDelivery | WorkflowSubmitResult>> {
    const delivery = this.store.getDelivery(deliveryId);
    if (!delivery) return { ok: false, reason: "not_found", message: "No such workflow delivery" };
    const run = this.store.getRun(delivery.runId);
    if (!run) return { ok: false, reason: "not_found", message: "The delivery has no workflow run" };
    const acknowledgementOnly = runIsTerminal(run);
    const version = this.store.getWorkflowVersionById(run.workflowVersionId);
    const inspectorOnlyDelivery =
      delivery.kind === "inspector_feedback"
      && workflowInspectorOnlyRepair(version?.completionPolicy, this.gateState(run));
    if (
      input.resolution === "discard_and_new_round"
      && inspectorOnlyDelivery
      && !acknowledgementOnly
    ) {
      return {
        ok: false,
        reason: "invalid_delivery_state",
        message: "GitHub Inspector-only repair can be abandoned only through the confirmed full restart action",
        current: delivery,
      };
    }
    if (
      input.resolution === "discard_and_new_round"
      && input.confirmation !== "DISCARD AND SEND A NEW REPAIR ROUND"
    ) {
      return {
        ok: false,
        reason: "confirmation_required",
        message: "Type the exact discard confirmation before creating a new repair round",
      };
    }
    if (input.resolution === "mark_delivered" || acknowledgementOnly) {
      const resolved = this.store.resolveUncertainDelivery(
        delivery.id,
        input.resolution,
        input.requestId,
        now,
      );
      if (!resolved) {
        return {
          ok: false,
          reason: "invalid_delivery_state",
          message: "Only an uncertain delivery needs explicit resolution",
          current: this.store.getDelivery(delivery.id) ?? delivery,
        };
      }
      if (!resolved.idempotent) {
        if (input.resolution === "mark_delivered") {
          const session = this.registry.getSession(delivery.sessionId);
          // The delivery really happened, so this settles the reservation its attempt made
          // rather than opening a second one. An uncertain send keeps its claim precisely so
          // this moment has one to settle.
          if (session) this.confirmInjection(session.id, delivery.payload, "workflow");
          // The operator has said this instruction landed, so the action it belongs to can
          // be observed again. Without this the observer's refusal to guess about an
          // uncertain write would make "it landed" an answer nothing could act on.
          this.reopenSessionAction(resolved.delivery, now);
        }
        if (resolved.rearmed) this.queues.refresh(delivery.noteKey);
        this.publishRun(delivery.runId);
      }
      return {
        ok: true,
        value: resolved.delivery,
        idempotent: resolved.idempotent,
      };
    }

    const binding = this.store.getBinding(run.bindingId);
    if (externallySourced(run) && binding?.deliveryMode !== "live") {
      // Same hole as resubmit: this branch also creates a manual round with no expectation.
      // Marking the ambiguous packet delivered above stays available; only re-capturing does not.
      return { ok: false, reason: "unsupported_mode", message: EXTERNAL_MANUAL_ROUND_REFUSAL };
    }
    if (
      !binding
      || binding.state !== "active"
      || binding.sessionId !== input.expectedSessionId
      || binding.noteKey !== input.expectedNoteKey
    ) {
      return {
        ok: false,
        reason: "conflict",
        message: "The workflow attachment changed; refresh before creating a replacement round",
        current: binding,
      };
    }
    const latest = this.store.latestSubmission(run.id);
    if (!latest) return { ok: false, reason: "not_found", message: "The run has no submission" };
    if (latest.round > run.maxRepairRounds) {
      this.store.blockForRoundLimit(run, now);
      this.publishRun(run.id);
      return {
        ok: false,
        reason: "round_limit",
        message: "The workflow has exhausted its configured repair rounds",
      };
    }
    const replaced = this.store.replaceUncertainDeliveryWithRepair(
      delivery.id,
      input.requestId,
      {
        id: randomUUID(),
        runId: run.id,
        round: latest.round + 1,
        triggerSource: "manual",
        triggerKey: `manual:${binding.id}:delivery-resolution:${input.requestId}`,
        context: {},
        evidence: {},
        now,
      },
    );
    if (!replaced) {
      return {
        ok: false,
        reason: "invalid_delivery_state",
        message: "Only an uncertain delivery on a waiting run can create a replacement round",
        current: this.store.getDelivery(delivery.id) ?? delivery,
      };
    }
    this.publishRun(run.id);
    const resumedReplacement = replaced.idempotent
      ? this.resumeReservedCapture(binding, replaced.run, replaced.submission, now)
      : null;
    const captureTarget = resumedReplacement ?? {
      binding,
      run: replaced.run,
      submission: replaced.submission,
      previousFingerprint: latest.evidenceFingerprint,
    };
    if (replaced.idempotent && !resumedReplacement && replaced.submission.status !== "capturing") {
      return {
        ok: true,
        value: { run: replaced.run, submission: replaced.submission },
        idempotent: true,
      };
    }
    const captured = await this.captureAndActivate(
      captureTarget.binding,
      captureTarget.run,
      captureTarget.submission,
      captureTarget.previousFingerprint,
      true,
    );
    return captured.ok && replaced.idempotent
      ? { ...captured, idempotent: true }
      : captured;
  }

  /**
   * The sessions whose work a workflow submission has durably accepted, each with its newest
   * running submission's creation time: every submission the engine activated is `running`
   * before it announces the activation, so this survives a restart that lost the
   * announcement's after-work prompt. The prompter's once-per-launch guard makes prompting any
   * of them again harmless.
   */
  afterWorkOwedSessions(): Array<{ sessionId: string; submittedAt: number }> {
    return this.store.afterWorkOwedSessions();
  }

  /** Completion recovery for the other caller: Foreman's wrap-up on an unbound conversation. */
  afterWorkUnboundWrapup(session: Session): { hold: boolean; notAfter: number } | null {
    const key = noteKeyFor(session);
    const queue = getQueueRow(key);
    if (!queue || this.store.activeBindingForNote(key)) return null;
    const generation = queue.promptedConsumedGeneration;
    const cycle = generation === null ? null : workCycleFor(key);
    const hold = queue.wrapupAnswer === null;
    const decision = queue.promptedDecision;
    const askedAt = queue.wrapupAskedAt;

    if (askedAt !== null && (!decision || askedAt >= decision.decidedAt)) {
      // A drain ask can follow a prompted handoff without consuming another generation.
      // A fresh ask must follow the latest completion if the prompted generation changed.
      if (generation !== null && cycle?.generation !== generation &&
        (!cycle || cycle.generation < generation || cycle.completedAt === null || askedAt < cycle.completedAt)) {
        return null;
      }
      return { hold, notAfter: askedAt };
    }

    // A direct handoff does not stamp an ask. Only its own delivery receipt releases
    // the prompt; ordinary answer writes do not establish that receipt.
    if (decision?.outcome !== "direct_handoff" || cycle?.generation !== generation) return null;
    const deliveredAt = queue.directHandoffDeliveredAt;
    return !hold && deliveredAt !== null && deliveredAt >= decision.decidedAt
      ? { hold: false, notAfter: decision.decidedAt } : null;
  }

  /** The live session a submission's run is bound to, or null. */
  private sessionForSubmission(submissionId: string): string | null {
    const submission = this.store.getSubmission(submissionId);
    const run = submission ? this.store.getRun(submission.runId) : null;
    return (run ? this.store.getBinding(run.bindingId)?.sessionId : null) ?? null;
  }

  /**
   * The catalog skill ids the session's armed workflow runs itself as session-action stages, so
   * a routed after-work skill it already runs is not prompted a second time.
   */
  sessionActionSkills(sessionId: string): Set<string> {
    const session = this.registry.getSession(sessionId);
    const binding = session ? this.store.activeBindingForNote(noteKeyFor(session)) : null;
    const version = binding ? this.store.getWorkflowVersionById(binding.workflowVersionId) : null;
    return new Set(version?.graph.nodes.flatMap((node) =>
      node.kind === "session_action" && node.action.requiredSkillId ? [node.action.requiredSkillId] : []) ?? []);
  }

  private currentCompletionSession(sessionId: string, claim: WorkflowCompletionClaim): Session {
    const session = this.registry.getSession(sessionId);
    if (!session || session.state === "exited") {
      throw new Error("The completion target session is not live");
    }
    // Foreman's claim waits on an open intent card too (finding F4): the operator decides the intent first.
    const card = this.registry.openIntentProposal(noteKeyFor(session));
    if (card) throw new IntentProposalOpenError(card.reviewId);
    if (
      (claim.completionKind === "prompted" && !claim.expectedIntent) ||
      (claim.completionKind === "prompted" && !claim.expectedWorkCycle) ||
      (claim.expectedIntent &&
        !sessionIntentMatches(this.registry.getGoal(session.id), claim.expectedIntent))
    ) {
      throw new Error("Foreman completion intent is no longer current");
    }
    if (claim.expectedWorkCycle) {
      const cycle = session.workCycle;
      if (
        claim.expectedWorkCycle.logicalKey !== noteKeyFor(session) ||
        !cycle ||
        cycle.logicalKey !== claim.expectedWorkCycle.logicalKey ||
        cycle.generation !== claim.expectedWorkCycle.generation ||
        cycle.generation < 1 ||
        cycle.active ||
        cycle.completedAt === null
      ) {
        throw new Error("Foreman completion work cycle is no longer current");
      }
    }
    // Reject changed ownership even when the new owner is Manual or the skill, before
    // returning an unclaimed answer that could authorize the worker's fallback.
    if (claim.expectedPlanPublication && !samePlanPublicationContext(
      claim.expectedPlanPublication, this.planPublicationContext(sessionId),
    )) throw new Error("Foreman plan publication ownership is no longer current");
    return session;
  }

  private async validatedContinuation(sessionId: string, claim: WorkflowCompletionClaim, deadline: number) {
    const registered = this.stagedEvidenceForSession(sessionId, "registered");
    const candidate = this.continuationCandidate(sessionId, registered);
    if (!candidate || candidate.packet !== claim.expectedContinuationPacket) return null;
    // Bracket the exact asynchronous checkout digest with the bounded revision reader.
    // Starting the revision read after the digest would let an edit between them through.
    const checkoutRevision = publicationCheckoutRevision(candidate.root, [], deadline);
    if (checkoutRevision === null) return null;
    const remainingMs = Math.max(0, deadline - performance.now());
    const assessment = (await this.completionEvidence(sessionId))?.continuation;
    return assessment?.status === "revalidated" && assessment.packet === candidate.packet &&
      assessment.episodeKey === claim.expectedIntent?.episodeKey
      ? { packet: assessment.packet, checkoutRevision, remainingMs } : null;
  }

  private continuationStillMatches(sessionId: string, packet: string, checkoutRevision: string, deadline: number): boolean {
    if (performance.now() >= deadline) return false;
    const registered = this.stagedEvidenceForSession(sessionId, "registered");
    const current = this.continuationCandidate(sessionId, registered);
    return registered !== null && current?.packet === packet &&
      continuationFileBytesMatch(current.root, registered, deadline) &&
      publicationCheckoutRevision(current.root, [], deadline) === checkoutRevision;
  }

  async claimCompletion(
    sessionId: string,
    claim: WorkflowCompletionClaim,
    now = Date.now(),
  ): Promise<WorkflowCompletionClaimResult> {
    let session = this.currentCompletionSession(sessionId, claim);
    const verifyOperatorAnswers = () => {
      if (claim.completionKind !== "prompted") return;
      // A prompted caller without a digest can only have verified an empty history.
      const expected = claim.expectedOperatorAnswersDigest ?? operatorAnswersDigest();
      const current = this.completionOperatorAnswers(sessionId);
      if (!current.ok || operatorAnswersDigest(current.value) !== expected) {
        throw new Error("Foreman workflow input decisions changed before completion claim");
      }
    };
    // Resolve a matching historical prompted guard before entering the claim
    // transaction. A rejected legacy replay must persist its compatibility consume;
    // doing this inside the transaction would roll that migration back with the claim.
    if (claim.completionKind === "prompted") this.registry.getQueue(session.id);
    // A claim offers a proof to an existing binding; it never creates one. An unbound
    // conversation answers `no_binding` so that completion has exactly one owner and two
    // PR-producing paths can never race on the same branch.
    const anchor = this.store.activeBindingForNote(noteKeyFor(session));
    if (claim.expectedContinuationPacket && !anchor) throw new Error("Continuation evidence binding changed");
    if (!anchor) {
      verifyOperatorAnswers();
      // Foreman judged the work complete on a task with no workflow (D16). The after-work prompt
      // is held until Foreman's wrap-up is answered, so the wrap-up reaches the session first.
      this.options.afterWorkSkills?.prompt(session.id, { hold: true });
      return { claimed: false, reason: "no_binding" };
    }
    if (this.pendingLiveHandoff(anchor)) {
      throw new Error("The pending workflow handoff must submit its selected commit first");
    }
    if (anchor.triggerMode !== "foreman_complete") {
      if (claim.expectedContinuationPacket) {
        const validated = await this.validatedContinuation(sessionId, claim, performance.now() + PUBLICATION_REVISION_BUDGET_MS);
        this.currentCompletionSession(sessionId, claim);
        if (!validated || !this.continuationStillMatches(sessionId, validated.packet, validated.checkoutRevision,
          performance.now() + validated.remainingMs)) {
          throw new Error("Continuation evidence changed before handoff");
        }
      }
      verifyOperatorAnswers();
      return { claimed: false, reason: "manual_trigger" };
    }
    // One settled turn, one run per repository it changed. `repoRunTargets` returns
    // `[anchor]` for every single-repo conversation, so everything below is one claim against
    // one binding exactly as it always was.
    const targets = this.repoRunTargets(session, anchor, true);
    // Only a completed publication needs a git read before the claim. Probe each checkout
    // independently, then revalidate ownership before spending the shared generation.
    const primaryCheckout = workflowCheckoutPath(anchor, session);
    const latestRuns = claim.completionKind === "prompted" ? targets.map(target => this.store.latestRunForBinding(target.id)) : [];
    const completedPrLatches = claim.completionKind === "prompted"
      ? targets.map(target => this.completedPullRequestLatch(target, session, claim))
      : [];
    // Every repository target, including a secondary worktree, must still belong to this
    // conversation's binding after any await, or the store would act on a stale checkout.
    const assertTargetsCurrent = (current: Session) => {
      const binding = this.store.activeBindingForNote(noteKeyFor(current));
      const currentTargets = binding && binding.id === anchor.id && binding.triggerMode === "foreman_complete"
        ? this.repoRunTargets(current, binding, true) : [];
      if (primaryCheckout !== workflowCheckoutPath(anchor, current) || targets.length !== currentTargets.length || targets.some((target, i) =>
        target.id !== currentTargets[i]?.id || target.workflowVersionId !== currentTargets[i]?.workflowVersionId
        || target.sessionId !== currentTargets[i]?.sessionId || target.sessionCwd !== currentTargets[i]?.sessionCwd)) {
        throw new Error("Foreman completion repository ownership changed during publication comparison");
      }
    };
    // A completed publication whose action kept no usable published head gets one bounded
    // readback first. It awaits Git and GitHub, so it runs before the synchronous budget starts,
    // and the session and every target's ownership are re-read afterwards on every path.
    const needsReadback = latestRuns.length > 0 && targets.some((_, i) => !completedPrLatches[i]);
    const readbacks = needsReadback
      ? await Promise.all(targets.map((target, i) =>
          completedPrLatches[i] ? Promise.resolve(null) : this.publicationReadback(target, latestRuns[i] ?? null, session, claim)))
      : [];
    if (needsReadback) {
      session = this.currentCompletionSession(sessionId, claim);
      // The store does not see a blocker or a declared wait; one raised during the readback
      // must keep the generation armed, exactly as the probe path below already requires.
      if (hasBlocker(session) || isAwaiting(session)) {
        throw new Error("Foreman completion session is no longer idle for handoff");
      }
      assertTargetsCurrent(session);
    }
    const deadline = performance.now() + PUBLICATION_REVISION_BUDGET_MS;
    const probes = targets.flatMap((target, i) =>
      completedPrLatches[i]
        ? []
        : this.publicationComparison(target, latestRuns[i] ?? null, session, claim, deadline, readbacks[i] ?? null) ?? []);
    // Only synchronous work consumes the daemon's blocking budget. The asynchronous
    // evidence capture can legitimately take seconds on an unchanged repository.
    const remainingVerificationMs = Math.max(0, deadline - performance.now());
    const comparisons = probes.length ? await Promise.all(probes) : [];
    const validated = claim.expectedContinuationPacket
      ? await this.validatedContinuation(sessionId, claim, performance.now() + remainingVerificationMs) : null;
    if (probes.length || claim.expectedContinuationPacket) {
      session = this.currentCompletionSession(sessionId, claim);
      if (session.state !== "idle" || hasBlocker(session) || isAwaiting(session)) {
        throw new Error("Foreman completion session is no longer idle for handoff");
      }
      assertTargetsCurrent(session);
    }
    // One conversation supplies the frozen ask and one generation to all its repositories.
    const excludedDecisions = comparisons.length ? new Map<string, string>() : undefined;
    const intent = this.freezeRunIntent(anchor, now, excludedDecisions);
    if (!intent) return { claimed: false, reason: "no_binding" };
    const inputs: ForemanCompletionStoreInput[] = targets.map((binding, index) => ({
      binding,
      ...(probes.length || completedPrLatches.some(Boolean) ? { expectedLatestRunId: latestRuns[index]?.id ?? null } : {}),
      ...(claim.expectedContinuationPacket ? { continuationStillMatches: (deadline: number) =>
        validated !== null && this.continuationStillMatches(sessionId, validated.packet, validated.checkoutRevision, deadline),
      } : {}),
      completedPullRequestLatch: completedPrLatches[index] ?? undefined,
      publicationComparison: comparisons.find(comparison => comparison.bindingId === binding.id),
      excludedDecisions,
      completionKind: claim.completionKind,
      marker: claim.marker,
      expectedWorkCycle: claim.expectedWorkCycle,
      summary: claim.summary,
      evidenceFingerprint: claim.evidenceFingerprint,
      evidenceGroupKey: `foreman:${binding.noteKey}:${claim.completionKind}:${claim.marker}`,
      expectedIntent: claim.expectedIntent,
      expectedPlanPublication: claim.expectedPlanPublication,
      runId: randomUUID(),
      submissionId: randomUUID(),
      retireGuard: index === 0,
      guardCwd: session.cwd,
      intent,
      now,
    }));
    const reservations = this.store.claimForemanCompletions(
      inputs, validated?.remainingMs ?? remainingVerificationMs, verifyOperatorAnswers,
    );
    const answer = reservations[0]?.result;
    if (!answer) throw new Error("Claimed Foreman completion produced no run");
    if (!answer.claimed) return answer;
    this.queues.refresh(anchor.noteKey);
    let lead: PreparedWorkflowRun | null = null;
    const siblings: PreparedWorkflowRun[] = [];
    for (const [index, stored] of reservations.entries()) {
      if (!stored.run) continue;
      this.publishRun(stored.run.id);
      if (!stored.submission) continue;
      // A replay of the spent claim is a receipt, not permission to bypass a restart check.
      const interruption = captureInterruption(stored.run);
      if (interruption?.restartSubmissionId || interruption?.code === "capture_restart_refused") continue;
      const prepared = this.resumeReservedCapture(stored.binding, stored.run, stored.submission, now)
        ?? (stored.created ? {
          binding: stored.binding, run: stored.run, submission: stored.submission,
          previousFingerprint: stored.previousFingerprint,
        } : null);
      if (!prepared) continue;
      if (index === 0) lead = prepared;
      else siblings.push(prepared);
    }
    if (!lead) {
      // Nothing for the lead to capture - an already-claimed replay, or a run that was
      // blocked rather than resubmitted. The siblings still get theirs.
      this.activateSiblingRuns(siblings);
      return answer;
    }
    // Only the LEAD is awaited, and its promise is created BEFORE the siblings are fired so it
    // takes the conversation's capture lock first and they queue behind it.
    //
    // Awaiting every target would put N sequential evidence captures on the request path, and
    // this path is not a dashboard click: `POST /api/sessions/:id/workflow-completion` is the
    // Foreman worker's, it fails CLOSED on a lost response, and a capture reads git and can
    // include a 150-second compaction attempt. A three-repo task would have staked the
    // completion boundary - and the shipping that follows it - on three of those finishing
    // inside one HTTP timeout. The lead alone is awaited because the reply still has to be
    // able to answer `blocked` when ITS capture fails, which is the single-repo contract and
    // is unchanged.
    //
    // The same reasoning `activateSiblingRuns` already carries for the manual paths, applied
    // here rather than restated: the caller learns nothing from a sibling's git read.
    const leadCapture = this.captureAndActivate(
      lead.binding,
      lead.run,
      lead.submission,
      lead.previousFingerprint,
      lead.submission.refinementReason === "pull_request_draft_preflight",
    ).catch((error) => {
      console.error(
        `[workflow] could not capture the review of ${
          lead?.binding.repoRoot || session.repoRoot
        }: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { ok: false as const, reason: "capture_failed" as const, message: "" };
    });
    this.activateSiblingRuns(siblings);
    const activated = await leadCapture;
    if (!activated.ok) {
      return {
        claimed: true,
        runId: answer.runId,
        submissionId: answer.submissionId,
        state: "blocked",
      };
    }
    return answer;
  }

  /** Read the poller's observation only for the episode owned by this exact PR packet. */
  private publicationCiChecks(binding: WorkflowBinding, run: WorkflowRun, actionId: string) {
    if (!binding.sessionId || binding.repoRoot || binding.deliveryMode !== "live" || run.triggerSource !== "foreman") return null;
    const session = this.registry.getSession(binding.sessionId);
    const observed = this.registry.prObservationFor(binding.sessionId);
    const gate = this.gateState(run);
    if (!session || isPaused(session) || this.bindingModeBlock(session, binding.triggerMode, binding.deliveryMode)
      || inspectorPosture(getInspectorConfig(), session.cwd, session.repoRoot) !== "live" || session.prState !== "open" || !gate?.prKey || !gate.targetHeadSha || gate.waitReason
      || gate.reviewPosture !== "live" || gate.observedHeadSha !== gate.targetHeadSha
      || !observed || observed.url !== gate.prUrl || observed.headSha !== gate.targetHeadSha
      || observed.agentSessionId !== session.agentSessionId || observed.branch !== session.gitBranch) return null;
    const episode = this.registry.recordedWorkEpisodeForSession(session.id);
    const ledger = getInspectorPr(gate.prKey);
    if (!episode?.promptedAt || episode.episodeId !== observed.episodeId || observed.observedAt < episode.promptedAt
      || !ledger || ledger.state !== "open" || ledger.observedState !== "OPEN" || ledger.reviewPosture !== "live" || ledger.reviewComplete !== true
      || ledger.cleanReviewHeadSha !== observed.headSha || ledger.observedHeadSha !== observed.headSha
      || ledger.sessionId !== session.id || ledger.repoRoot !== binding.sessionRepoRoot
      || ledger.headRefName !== observed.branch || ledger.lastError
      || loadInspectorComments(gate.prKey).some(row => row.status !== "resolved")
      || !this.store.deliveredActionOwnsPrompt(run.id, session.id, episode.episodeId, episode.promptedAt,
        this.registry.getGoal(session.id)?.promptRevision ?? null, actionId)) return null;
    return observed.checks === session.prChecks ? observed : null;
  }

  /**
   * Whether a completed run's pull request is still associated with this binding's task/session
   * (open or merged, not closed without merging with no active replacement).
   */
  private associatedPullRequestForBinding(
    binding: WorkflowBinding,
    session: Session,
    task: Task,
    prKey: string,
  ): boolean {
    const closedUnmerged = (urlOrKey: string | null | undefined): boolean => {
      if (!urlOrKey) return false;
      const key = urlOrKey.includes("://") ? parsePrUrl(urlOrKey)?.key : urlOrKey;
      const row = key ? getInspectorPr(key) : null;
      return row !== null && row.state === "closed" && row.observedState === "CLOSED" && row.mergedAt === null;
    };
    if (!binding.repoRoot) {
      const primary = primaryRepoPrForTask(task.id);
      if (primary.prUrl && !closedUnmerged(primary.prUrl) && (primary.mergedAt !== null || primary.prState !== "closed")) {
        return true;
      }
      if (session.prUrl && !closedUnmerged(session.prUrl) && (session.prState === "open" || session.prState === "merged")) {
        return true;
      }
    } else {
      const extra = task.extraRepos.find(
        (repo) => repo.repoRoot === binding.repoRoot || repo.worktreePath === binding.repoRoot,
      );
      if (extra?.prUrl && !closedUnmerged(extra.prUrl) && (extra.mergedAt !== null || extra.prState !== "closed")) {
        return true;
      }
      const episode = this.registry.recordedWorkEpisodeForSession(session.id);
      const episodePr = episode ? workEpisodeRepoPr(episode.episodeId, binding.repoRoot) : null;
      if (episodePr?.prUrl && !closedUnmerged(episodePr.prUrl) && (episodePr.mergedAt !== null || episodePr.prState !== "closed")) {
        return true;
      }
    }
    const ledger = getInspectorPr(prKey);
    return ledger !== null
      && !closedUnmerged(prKey)
      && (ledger.observedState === "OPEN" || ledger.observedState === "MERGED" || ledger.mergedAt !== null);
  }

  /**
   * Latch automatic Foreman re-triggering once a completed workflow on this binding has an
   * associated pull request.
   *
   * For non-chat tasks, a single task owns one PR per repository: post-PR commits and repairs
   * (CI fixes, review feedback, stacked restacks, or follow-up edits) never start another
   * automatic workflow run; the operator can still click Run again manually. Chat tasks keep
   * an episode-scoped latch so repairs on an open PR do not re-trigger while a new human
   * objective still earns its own workflow run.
   */
  private completedPullRequestLatch(
    binding: WorkflowBinding,
    session: Session,
    claim: WorkflowCompletionClaim,
  ): NonNullable<ForemanCompletionStoreInput["completedPullRequestLatch"]> | null {
    if (claim.completionKind !== "prompted" || this.store.activeRunForBinding(binding.id)) return null;
    const task = session.task ? this.registry.getTask(session.task.id) : null;
    if (!task) return null;
    const completed = this.store.completedPullRequestRun(binding.id);
    if (!completed || !this.associatedPullRequestForBinding(binding, session, task, completed.prKey)) return null;
    if (task.kind === "chat") {
      const source = completed.run.intent?.intentSource;
      if (!claim.expectedIntent || !source
        || source.objectiveVersion !== claim.expectedIntent.objectiveVersion
        || source.resolvedPromptRevision !== source.promptRevision
        || !sessionGoalSteeringCovers(binding.noteKey, source.promptRevision, claim.expectedIntent.promptRevision)) {
        return null;
      }
      return {
        runId: completed.run.id,
        prKey: completed.prKey,
        prUrl: completed.prUrl,
        requireSameIntent: true,
      };
    }
    return {
      runId: completed.run.id,
      prKey: completed.prKey,
      prUrl: completed.prUrl,
      requireSameIntent: false,
    };
  }

  /**
   * Synchronous local safety holds that must keep a superseded closed-PR run blocked (and any
   * merged task running) until resolved: operator persona directives, open Inspector findings or
   * ledger errors, session blockers, pending or Inbox-dismissed questions, snoozed plan forms,
   * paused/awaiting/queued/active sessions, and known-dirty worktrees.
   */
  private supersededClosedPrLocalHold(
    run: WorkflowRun,
    state: WorkflowInspectorGateState,
    now: number,
  ): string | null {
    if ((run.personaDirectives?.length ?? 0) > 0) return "persona_directive";
    if (this.store.listAttemptsForRun(run.id).some((attempt) => Boolean(attempt.operatorDirective))) {
      return "persona_directive";
    }
    if (state.findingFingerprints.length > 0) return "open_inspector_finding";
    const prKey = state.prKey ?? run.inspectorPrKey;
    const ledger = prKey ? getInspectorPr(prKey) : null;
    if (ledger?.lastError) return "inspector_ledger_error";
    if (prKey && loadInspectorComments(prKey).some((finding) => finding.status !== "resolved")) {
      return "open_inspector_finding";
    }
    const binding = this.store.getBinding(run.bindingId);
    if (!binding || binding.state !== "active") return "binding_inactive";
    if (this.registry.hasBlockerForKey(binding.noteKey)) return "session_blocker";
    const session = binding.sessionId ? this.registry.getSession(binding.sessionId) : null;
    if (session) {
      if (noteKeyFor(session) !== binding.noteKey) return "session_mismatched";
      const task = session.task?.id ? this.registry.getTask(session.task.id) : null;
      if (task && task.sessionId !== session.id) return "task_reassigned";
      if (hasBlocker(session)) return "session_blocker";
      if (isAwaiting(session, now)) return "session_awaiting";
      if (isPaused(session)) return "session_paused";
      if ((session.queue?.openCount ?? 0) > 0) return "session_queued_input";
      if (heldBySnoozedPlan(session)) return "snoozed_plan";
      if (awaitsOperator(session, this.registry.sessionList()) || this.registry.completionHeldByQuestion(session)) {
        return "pending_question";
      }
      if (agentActive(session)) return "session_active";
    }
    return null;
  }

  /**
   * Cancel a follow-on automatic run pinned to a closed/merged pull request when an earlier run
   * on the same binding already completed for that pull request, provided no safety hold applies
   * (GitHub review hold, open Inspector finding, operator directive, blocker, pending/dismissed
   * question, snoozed plan form, or changed checkout). Prevents superseded PR-closed inbox cards
   * and unblocks merged-task settlement without bypassing operator holds.
   */
  private async supersedeClosedPrRunIfCompleted(
    run: WorkflowRun,
    state: WorkflowInspectorGateState,
    now: number,
    options?: { reviewHold?: boolean },
  ): Promise<boolean> {
    const prior = this.store.completedPullRequestSupersededBy({
      id: run.id,
      bindingId: run.bindingId,
      triggerSource: run.triggerSource,
      gateState: state as unknown as WorkflowJson,
      inspectorPrKey: state.prKey ?? run.inspectorPrKey,
    });
    if (!prior) return false;
    if (options?.reviewHold === true) return false;
    if (options?.reviewHold === undefined && this.options.reobservePullRequest) return false;
    if (this.supersededClosedPrLocalHold(run, state, now) !== null) return false;

    const binding = this.store.getBinding(run.bindingId);
    if (!binding) return false;
    const session = binding.sessionId ? this.registry.getSession(binding.sessionId) : null;
    const checkout = (session ? workflowCheckoutPath(binding, session) : null) ?? binding.sessionCwd;
    const prKey = state.prKey ?? run.inspectorPrKey ?? prior.prKey;
    const ledger = prKey ? getInspectorPr(prKey) : null;
    const expectedHeadSha = ledger?.observedHeadSha ?? state.observedHeadSha ?? state.targetHeadSha ?? run.inspectorHeadSha;

    const priorSubmission = this.store.latestSubmission(prior.run.id);
    const priorEvidence = priorSubmission ? repositoryProbeEvidence(priorSubmission.context) : null;
    const latestSubmission = this.store.latestSubmission(run.id);
    const latestEvidence = latestSubmission ? repositoryProbeEvidence(latestSubmission.context) : null;
    const artifacts = priorEvidence?.publication?.localArtifacts ?? [];
    const revision = this.options.publicationCheckoutRevision ?? publicationCheckoutRevision;

    let before: string | null = null;
    let until = 0;
    if (checkout) {
      if (!expectedHeadSha) return false;
      const deadline = performance.now() + PUBLICATION_REVISION_BUDGET_MS;
      before = revision(checkout, artifacts, deadline, expectedHeadSha);
      if (!before) return false;
      const remaining = deadline - performance.now();
      const [probe, head, currentTree, expectedTree] = await Promise.all([
        this.probeRepository(binding, priorEvidence).catch(() => null),
        (this.options.readRepositoryHead ?? readWorkflowRepositoryHead)(checkout).catch(() => null),
        (this.options.readPublishedCheckout ?? captureWorktreeTree)(checkout, { localArtifacts: artifacts }).catch(() => null),
        (this.options.resolveCommitTree ?? resolveCommitTree)(checkout, expectedHeadSha).catch(() => null),
      ]);
      if (!head || head.headOid !== expectedHeadSha) return false;
      if (ledger?.headRefName && head.branch && head.branch !== ledger.headRefName) return false;
      if (
        !currentTree
        || currentTree.headOid !== expectedHeadSha
        || !expectedTree
        || currentTree.publicationTreeOid !== expectedTree
        || currentTree.unpublishedPaths.length > 0
      ) {
        return false;
      }
      if (!probe || probe.workingTreeStatus.length > 0) return false;
      if (priorEvidence && !prior.run.evidencePrunedAt && priorEvidence.contentTreeOid) {
        const priorCaptured = capturedHead(priorEvidence);
        const priorHeadOid = priorCaptured
          ? await (this.options.resolveCommit ?? resolveCapturedCommit)(checkout, priorCaptured).catch(() => null)
          : null;
        if (priorHeadOid === expectedHeadSha && (!probe.contentTreeOid || !probeMatchesRepositoryContent(probe, priorEvidence))) {
          return false;
        }
      }
      if (latestEvidence?.contentTreeOid) {
        const latestCaptured = capturedHead(latestEvidence);
        const latestHeadOid = latestCaptured
          ? await (this.options.resolveCommit ?? resolveCapturedCommit)(checkout, latestCaptured).catch(() => null)
          : null;
        if (latestHeadOid === expectedHeadSha && (!probe.contentTreeOid || !probeMatchesRepositoryContent(probe, latestEvidence))) {
          return false;
        }
      }
      until = performance.now() + remaining;
    }

    const cancelledAt = Date.now();
    const running = this.runningAttemptIds(run.id);
    const cancelled = this.store.cancelRun(run.id, "superseded_by_completed_pr", cancelledAt, (freshRun) => {
      const freshState = this.gateState(freshRun);
      if (!freshState) return false;
      if (this.supersededClosedPrLocalHold(freshRun, freshState, cancelledAt) !== null) return false;
      if (checkout && expectedHeadSha && before) {
        if (revision(checkout, artifacts, until, expectedHeadSha) !== before) return false;
        if (performance.now() >= until) return false;
      }
      return true;
    });
    if (!cancelled) return false;
    if (running.length > 0) this.engine.stopCheckAttempts(running);
    this.store.appendEvent(run.id, "workflow_run_superseded_by_completed_pr", {
      priorRunId: prior.run.id,
      prKey: prior.prKey,
      prUrl: state.prUrl ?? prior.prUrl,
    }, cancelledAt);
    this.publishRun(run.id);
    return true;
  }

  private reconcileSupersededClosedPrRuns(now = Date.now()): void {
    for (const meta of this.store.listOpenRunMetadata(["blocked"], "inspector_pr_closed")) {
      const run = this.store.getRun(meta.id);
      const state = run ? this.gateState(run) : null;
      if (!run || !state) continue;
      if (!this.store.completedPullRequestSupersededBy(meta)) continue;
      if (this.supersededClosedPrLocalHold(run, state, now) !== null) continue;
      const task = (async () => {
        if (this.options.reobservePullRequest) {
          if (!state.prKey) return;
          const reobserved = await this.options.reobservePullRequest(state.prKey).catch(() => ({
            ok: false as const,
            error: "reobserve_failed",
          }));
          if (!reobserved.ok || reobserved.state === "OPEN" || reobserved.reviewHold) return;
          const freshRun = this.store.getRun(run.id);
          const freshState = freshRun ? this.gateState(freshRun) : null;
          if (!freshRun || !freshState || freshRun.status !== "blocked" || freshRun.currentPhase !== "inspector_pr_closed") return;
          await this.supersedeClosedPrRunIfCompleted(freshRun, freshState, Date.now(), { reviewHold: false });
          return;
        }
        await this.supersedeClosedPrRunIfCompleted(run, state, now);
      })();
      this.trackBackgroundTask(task);
    }
  }

  private async trySupersedeOnGateClose(
    run: WorkflowRun,
    state: WorkflowInspectorGateState,
    observation: InspectionUpdated | null,
    now: number,
  ): Promise<boolean> {
    // When a closed-PR block is already held and GitHub re-observation is wired,
    // `reobserveGatePullRequest` owns the post-read supersede/recovery check.
    if (run.status === "blocked" && run.currentPhase === "inspector_pr_closed" && this.options.reobservePullRequest) {
      return false;
    }
    if (!this.options.reobservePullRequest || observation?.reviewHold !== undefined) {
      return this.supersedeClosedPrRunIfCompleted(run, state, now, {
        reviewHold: observation?.reviewHold,
      });
    }
    if (!state.prKey) return false;
    const prior = this.store.completedPullRequestSupersededBy({
      id: run.id,
      bindingId: run.bindingId,
      triggerSource: run.triggerSource,
      gateState: state as unknown as WorkflowJson,
      inspectorPrKey: state.prKey,
    });
    if (!prior || this.supersededClosedPrLocalHold(run, state, now) !== null) return false;
    const reobserved = await this.options.reobservePullRequest(state.prKey).catch(() => ({
      ok: false as const,
      error: "reobserve_failed",
    }));
    if (!reobserved.ok) return false;
    if (reobserved.state === "OPEN") return true;
    const freshRun = this.store.getRun(run.id);
    const freshState = freshRun ? this.gateState(freshRun) : null;
    if (!freshRun || !freshState || runIsTerminal(freshRun)) return true;
    return this.supersedeClosedPrRunIfCompleted(freshRun, freshState, Date.now(), {
      reviewHold: reobserved.reviewHold === true,
    });
  }

  /**
   * A retained publication can cover any later prompted claim on this binding.
   * Its CI window may have closed or the author may have skipped a generation.
   *
   * The claim's intent must be the run's frozen intent, or that intent advanced only by recorded
   * steering. Steering never changes acceptance criteria, so it cannot make unchanged accepted
   * content need another review; any amendment, replacement or unclear revision still does.
   */
  private completedPublication(binding: WorkflowBinding, run: WorkflowRun | null, claim: WorkflowCompletionClaim) {
    if (claim.completionKind !== "prompted" || !claim.expectedIntent || !claim.expectedWorkCycle) return null;
    const source = run?.intent?.intentSource;
    if (!run || run.status !== "completed" || run.workflowVersionId !== binding.workflowVersionId
      || source?.objectiveVersion !== claim.expectedIntent.objectiveVersion
      || source.resolvedPromptRevision !== source.promptRevision
      || !sessionGoalSteeringCovers(binding.noteKey, source.promptRevision, claim.expectedIntent.promptRevision)) return null;
    const handoff = this.store.acceptedPublication(run.id, claim.expectedWorkCycle.generation);
    if (!handoff) return null;
    const terminal = this.store.latestSubmission(run.id);
    return terminal?.status === "completed" ? { run, handoff, terminal } : null;
  }

  /**
   * Prove the published head of a completed publication whose Pull Request action kept none.
   *
   * The action records the adoption ledger's head as it stood when the action completed, which
   * is routinely missing (adopted before GitHub was first polled) or the previous push. Without
   * an Inspector head, that record is the only published identity a later idle can be compared
   * against, so the gap alone used to restart the whole workflow on unchanged accepted work.
   *
   * This never substitutes the checkout for the published head. The checkout must still be at
   * the exact commit the publication's continuation captured, so a later commit with the same
   * tree is not mistaken for it. It then reads the same ledger row the action adopted, owned by
   * this session, for this repository and branch, open, and observed no earlier than the
   * action's own reading - and when that row does not yet name that commit it asks GitHub once,
   * bounded. The comparison then still requires the checkout to sit at
   * that head with the accepted content, and the write re-reads the row. Anything unproven
   * returns null and the claim earns a fresh review, exactly as before.
   */
  private async publicationReadback(
    binding: WorkflowBinding,
    run: WorkflowRun | null,
    session: Session,
    claim: WorkflowCompletionClaim,
  ): Promise<PublicationReadback | null> {
    const completed = this.completedPublication(binding, run, claim);
    // A repair or an Inspector gate supplies its own reviewed head.
    if (!completed || completed.terminal.mode !== "full_workflow" || this.gateState(completed.run)?.targetHeadSha) return null;
    const { handoff } = completed;
    // A readback cannot transfer ownership: only this session's own adopted row qualifies.
    const owned = handoff.prKey ? getInspectorPr(handoff.prKey) : null;
    const checkout = workflowCheckoutPath(binding, session);
    if (!handoff.prKey || !handoff.repoId || !owned || owned.sessionId !== session.id || !checkout) return null;
    const head = await (this.options.readRepositoryHead ?? readWorkflowRepositoryHead)(checkout).catch(() => null);
    if (!head?.headOid || !head.branch || head.repositoryId !== handoff.repoId || head.headOid === handoff.publishedHead) return null;
    // Only the commit the publication's own continuation captured can be proved this way. A
    // commit made after the action, even one with the accepted tree, is new work and keeps its
    // review, so the readback never supplies a head the workflow did not see published.
    if (await this.capturedContinuationHead(completed.terminal, head.root) !== head.headOid) return null;
    const ledger = await this.ledgerPublicationReadback(handoff, session.id, head.branch);
    if (ledger?.headSha === head.headOid) return ledger;
    if (!await this.reobservePublication(handoff.prKey)) return null;
    // Only the captured commit is ever offered; a different reobserved head proves nothing here.
    const reobserved = await this.ledgerPublicationReadback(handoff, session.id, head.branch);
    return reobserved?.headSha === head.headOid ? reobserved : null;
  }

  /** The ledger's current published head for the action's own pull request, when it qualifies. */
  private async ledgerPublicationReadback(
    handoff: NonNullable<ReturnType<WorkflowStore["acceptedPublication"]>>,
    sessionId: string,
    branch: string,
  ): Promise<PublicationReadback | null> {
    const pr = handoff.prKey ? getInspectorPr(handoff.prKey) : null;
    if (!pr?.repoRoot || pr.sessionId !== sessionId || pr.state !== "open" || pr.observedState !== "OPEN"
      || !pr.observedHeadSha || !FULL_OBJECT_ID.test(pr.observedHeadSha) || pr.observedAt === null
      || pr.headRefName !== branch || (handoff.branch !== null && handoff.branch !== branch)
      || (handoff.observedAt !== null && pr.observedAt < handoff.observedAt)) return null;
    const repositoryId = await (this.options.readRepositoryId ?? readWorkflowRepositoryId)(pr.repoRoot).catch(() => null);
    return repositoryId && repositoryId === handoff.repoId
      ? { prKey: pr.key, headSha: pr.observedHeadSha, observedAt: pr.observedAt, branch, sessionId, repoRoot: pr.repoRoot }
      : null;
  }

  /**
   * The row still says what the readback proved, read again under the claim's write.
   *
   * Including its freshness. A sweep replaces the row's whole observation and stamps it with its
   * tick's START, so a slow tick (or a wall-clock step back) can land after the readback with an
   * earlier time - even one still after the action's reading. The row would then no longer hold the
   * observation that justified reuse, only an earlier one whose fetch time is unknown, and the
   * receipt would cite an observation the ledger has lost. So the write requires the row's
   * observation to be no earlier than the one the readback proved. A newer observation of the same
   * head only strengthens the proof; anything else earns a fresh review.
   */
  private publicationReadbackCurrent(readback: PublicationReadback): boolean {
    const pr = getInspectorPr(readback.prKey);
    return !!pr && pr.state === "open" && pr.observedState === "OPEN" && pr.observedHeadSha === readback.headSha
      && pr.headRefName === readback.branch && pr.sessionId === readback.sessionId && pr.repoRoot === readback.repoRoot
      && pr.observedAt !== null && pr.observedAt >= readback.observedAt;
  }

  /** One bounded GitHub read of an adopted pull request, shared by concurrent claims. */
  private reobservePublication(prKey: string): Promise<boolean> {
    const reobserve = this.options.reobservePullRequest;
    if (!reobserve) return Promise.resolve(false);
    const pending = this.publicationReadbacks.get(prKey);
    if (pending) return pending;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = Promise.race([
      Promise.resolve().then(() => reobserve(prKey)).then(result => result.ok, () => false),
      new Promise<boolean>(resolve => {
        timer = setTimeout(resolve, this.options.publicationReadbackTimeoutMs ?? PUBLICATION_READBACK_TIMEOUT_MS, false);
      }),
    ]).then(ok => {
      if (!ok) workflowLog("warn", { event: "publication_readback_unavailable", call: prKey });
      return ok;
    }).finally(() => {
      clearTimeout(timer);
      this.publicationReadbacks.delete(prKey);
    });
    this.publicationReadbacks.set(prKey, read);
    this.trackBackgroundTask(read.then(() => {}));
    return read;
  }

  /** A completed publication owns a later idle handoff only while its accepted work still matches. */
  private publicationComparison(
    binding: WorkflowBinding,
    latestRun: WorkflowRun | null,
    session: Session,
    claim: WorkflowCompletionClaim,
    deadline: number,
    readback: PublicationReadback | null = null,
  ): Promise<{ bindingId: string } & NonNullable<ForemanCompletionStoreInput["publicationComparison"]>> | null {
    const completed = this.completedPublication(binding, latestRun, claim);
    if (!completed) return null;
    const { run, handoff, terminal } = completed;
    const acceptedTree = handoff.treeOid;
    // A run that finished through Inspector-only repair rounds has no full snapshot of its
    // final content. Prove the accepted repair from durable rows, then compare the checkout to
    // that exact commit below. The reviewed publication still supplies the checkout identity
    // and the retained artifacts the repair rounds did not re-capture.
    const repair = terminal.mode === "inspector_only"
      ? acceptedInspectorRepair({
          run,
          gate: this.gateState(run),
          policy: this.store.getWorkflowVersionById(run.workflowVersionId)?.completionPolicy,
          submissions: this.store.listSubmissions(run.id),
          publishedSubmissionId: handoff.submissionId,
        })
      : null;
    if (terminal.mode !== "full_workflow" && !repair) return null;
    const submission = repair?.published ?? terminal;
    const context = WorkflowContextSnapshotSchema.safeParse(submission.context);
    if (!context.success || context.data.session.cwd !== workflowCheckoutPath(binding, session)) return null;
    const evidence = context.data.evidence;
    const evidenceHead = capturedHead(evidence);
    const gate = this.gateState(run);
    const policy = this.store.getWorkflowVersionById(run.workflowVersionId)?.completionPolicy;
    const postReview = gate?.postReviewRepair;
    const validPostReview = Boolean(
      postReview
      && run.status === "completed"
      && run.currentPhase === "complete"
      && workflowInspectorOnlyRepair(policy, gate)
      && gate.waitReason === null
      && gate.findingFingerprints.length === 0
      && !gate.grantObservation
      && postReview.reviewedTreeOid === acceptedTree
      && postReview.ciChecks === "passing"
      && (terminal.mode === "inspector_only"
        || (postReview.verifiedHeadSha === gate.targetHeadSha && gate.targetHeadSha === run.inspectorHeadSha)),
    );
    const expectedPublishedTree = validPostReview ? postReview!.publishedTreeOid : acceptedTree;
    if (!evidenceHead || !evidence.contentTreeOid || workflowPublicationTree(evidence) !== expectedPublishedTree) return null;
    const publication = evidence.publication;
    const unpublished = publication
      ? publication.unpublishedPaths.length > 0 || publication.pathsTruncated || Boolean(publication.artifactProblems?.length)
      : evidence.workingTreeDirty;
    if (unpublished) return null;
    // Missing repository proof cannot retire a new review opportunity.
    const checkout = context.data.session.cwd;
    if (!checkout) return null;
    const retained = publication?.localArtifacts ?? [];
    const revision = this.options.publicationCheckoutRevision ?? publicationCheckoutRevision;
    const owner = { bindingId: binding.id, runId: run.id, handoffDue: handoff.handoffDue };
    const noMatch = () => ({ ...owner, stillMatches: () => false });
    // An Inspector repair can supersede the original publication. Without an Inspector
    // head, use the full commit recorded by the completed PR action, or the ledger's readback
    // of that same pull request when the action's record was missing or stale.
    const proved = !repair && !gate?.targetHeadSha && readback?.branch === context.data.session.branch ? readback : null;
    const reviewedHead = repair?.headSha ?? gate?.targetHeadSha ?? proved?.headSha ?? handoff.publishedHead;
    if (!reviewedHead) return Promise.resolve(noMatch());
    const before = performance.now() < deadline ? revision(checkout, retained, deadline, reviewedHead) : null;
    const ciAuthorized = !!gate?.targetHeadSha && !!deliveredCiAction(this.store, handoff.actionId);
    if (!before) return Promise.resolve(noMatch());
    const checks = () => {
      if (!gate?.prKey || gate.prKey !== handoff.prKey) return null;
      const observation = this.publicationCiChecks(binding, run, handoff.actionId);
      if (handoff.ciOnly && (!observation || handoff.lastCiObservation === null
        || observation.observedAt <= handoff.lastCiObservation)) return null;
      return observation;
    };
    // A pending check can arrive while the checkout probe is in flight. Identify the head
    // independently so the store can use its current observation when consuming the claim.
    const ciHead = ciAuthorized && handoff.repoId
      ? (this.options.readRepositoryHead ?? readWorkflowRepositoryHead)(checkout).then(head =>
          !!head && head.repositoryId === handoff.repoId && head.branch === context.data.session.branch
          && head.headOid === reviewedHead, () => false)
      : Promise.resolve(false);
    const comparison = (matches: boolean, identified: boolean) => ({
      ...owner,
      ...(proved ? { readback: { prKey: proved.prKey, headSha: proved.headSha, observedAt: proved.observedAt } } : {}),
      stillMatches: (until: number) => matches && (!ciAuthorized || identified)
        && (!proved || this.publicationReadbackCurrent(proved))
        && revision(checkout, retained, until, reviewedHead) === before,
      pendingCi: () => {
        const observed = identified ? checks() : null;
        return observed?.checks === "pending" && handoff.prKey && observed.headSha
          ? { prKey: handoff.prKey, headSha: observed.headSha, observedAt: observed.observedAt, episodeId: observed.episodeId } : null;
      },
    });
    if (repair) {
      return Promise.all([this.inspectorRepairMatches(checkout, evidenceHead, repair, retained), ciHead]).then(
        ([matches, identified]) => comparison(matches, identified),
        noMatch,
      );
    }
    return Promise.all([this.probeRepository(binding, evidence), ciHead]).then(
      ([probe, identified]) => {
        const matches = Boolean(probe.contentTreeOid) && probeMatchesRepositoryContent(probe, evidence);
        return comparison(matches, identified);
      },
      noMatch,
    );
  }

  /**
   * Whether the checkout is exactly the commit Inspector accepted as the terminal repair.
   *
   * The repair rounds captured no snapshot, so equality is to Git's own object: HEAD is the
   * reviewed commit, and the worktree publishes nothing beyond that commit's tree once the
   * reviewed publication's retained local artifacts, at their recorded bytes, are set aside.
   * The first round must also have replaced the reviewed publication's own head. Any read that
   * cannot answer is a fresh review.
   */
  private async inspectorRepairMatches(
    checkout: string,
    publishedHead: string,
    repair: AcceptedInspectorRepair,
    retained: readonly { path: string; sha256: string }[],
  ): Promise<boolean> {
    const resolve = this.options.resolveCommit ?? resolveCapturedCommit;
    const [base, tree, current] = await Promise.all([
      resolve(checkout, publishedHead),
      (this.options.resolveCommitTree ?? resolveCommitTree)(checkout, repair.headSha),
      (this.options.readPublishedCheckout ?? captureWorktreeTree)(checkout, { localArtifacts: retained }),
    ]);
    return base === repair.failedBaseHeadSha
      && current.headOid === repair.headSha
      && current.publicationTreeOid === tree
      && current.unpublishedPaths.length === 0;
  }

  /** Reconcile a lost response without resuming capture or advancing a review.
   * The capture event can precede activation. An interrupted first round still needs a retry. */
  acceptedExternalReceipt(bindingId: string, sourceKey: string, expectedHeadSha: string) {
    const receipt = this.store.acceptedExternalSubmission(bindingId, sourceKey);
    if (!receipt) return null;
    const pin = this.store.externalExpectationFor(receipt.runId) ?? this.store.expiredSubmissionReceipt(sourceKey);
    return pin?.expectedHeadSha === expectedHeadSha ? receipt : null;
  }

  /** Only the source's own failed reservation is eligible for handoff recovery. */
  private failedExternalCapture(bindingId: string, sourceKey: string): WorkflowRun | null {
    const run = this.store.activeRunForBinding(bindingId);
    if (!run || !CAPTURE_RESUMABLE_PHASES.some(phase => phase === run.currentPhase)) return null;
    const latest = this.store.latestSubmissionMetadata(run.id);
    return latest?.triggerKey === sourceKey && latest.status === "failed" ? run : null;
  }

  /** Verify the claimed conversation and checkout after the caller validates the locked pane. */
  externalRestoreIssue(bindingId: string, session: Session, snapshotSha: string): string | null {
    const binding = this.store.getBinding(bindingId);
    if (!binding || binding.state !== "active" || binding.sessionId !== session.id
        || binding.noteKey !== noteKeyFor(session) || binding.sessionCwd !== session.cwd) {
      return "Reconnect the winning conversation in its original checkout before retrying, or skip the workflow handoff.";
    }
    if (session.state !== "idle") return "Wait for the bound winning session to be idle.";
    const claim = this.store.claimForBinding(bindingId);
    const run = claim && this.failedExternalCapture(bindingId, claim.sourceKey);
    if (run?.currentPhase !== "external_artifact_mismatch"
        || this.store.externalExpectationFor(run.id)?.expectedHeadSha !== snapshotSha) {
      return "The pending capture does not match this snapshot.";
    }
    const denied = this.externalCaptureBlock(binding);
    if (denied) return denied.message;
    const gate = run.gateState;
    if (!session.cwd || !gate || typeof gate !== "object" || Array.isArray(gate)
        || !restoreCheckoutUnchanged(session.cwd, gate.restoreCheckpoint)) {
      return "The checkout changed or could not be verified since capture. Save any new work before retrying, or skip the workflow handoff.";
    }
    return null;
  }

  /** A skip must never leave an unstarted Live binding armed for Foreman, or cancel
   * an unrelated binding or an already accepted review after a lost response. */
  skipExternalHandoff(bindingId: string | null, sourceKey: string): WorkflowRuntimeMutation<null> {
    // A crash may have committed the claim before the caller recorded its binding id.
    bindingId ??= this.store.claimBySourceKey(sourceKey)?.bindingId ?? null;
    if (!bindingId) return { ok: true, value: null };
    const binding = this.store.getBinding(bindingId);
    if (!binding) return { ok: true, value: null };
    const claim = this.store.claimForBinding(bindingId);
    const skippable = claim?.sourceKey === sourceKey && !this.store.acceptedExternalSubmission(bindingId, sourceKey) && (
      !this.store.bindingHasRun(bindingId)
      || this.failedExternalCapture(bindingId, sourceKey) !== null
      || (binding.deliveryMode === "live" && this.store.isSoleCancelledReservation(bindingId, sourceKey))
    );
    if (!skippable) {
      return { ok: false, reason: "conflict", message: "This handoff is no longer pending. Retry finalization to reconcile its workflow." };
    }
    // Archiving can also cancel an accepted review. Only a matching, unaccepted
    // handoff can treat the archive as a previous successful skip.
    if (binding.state === "archived") return { ok: true, value: null };
    const archived = this.archiveBinding(bindingId);
    return archived.ok ? { ok: true, value: null } : archived;
  }

  /** A cancelled reservation still belongs to Ensemble until the operator skips.
   * Only acceptance releases the binding for ordinary Start and Foreman work. */
  private pendingLiveHandoff(binding: WorkflowBinding): boolean {
    if (binding.deliveryMode !== "live") return false;
    const claim = this.store.claimForBinding(binding.id);
    return claim !== null && !this.store.acceptedExternalSubmission(binding.id, claim.sourceKey);
  }

  /**
   * Resolve one external orchestrator's binding, creating it or returning the same one.
   *
   * There is deliberately NO route for this. An HTTP endpoint that started arbitrary
   * Workflow runs on a caller's say-so would let a client target somebody else's session;
   * every identity here is resolved server-side instead - the immutable version from the
   * store, the live session and its noteKey from the registry, and the idempotency key from
   * the supplied reference. Later Ensemble code calls this method in-process.
   */
  ensureExternalBinding(
    input: EnsureExternalBindingInput,
    now = Date.now(),
  ): WorkflowRuntimeMutation<ExternalBindingResult> {
    const version = this.store.getWorkflowVersionById(input.workflowVersionId);
    if (!version) {
      return { ok: false, reason: "not_found", message: "No such immutable workflow version" };
    }
    const triggerMode = input.triggerMode ?? version.bindingDefaults.triggerMode;
    const deliveryMode = input.deliveryMode ?? version.bindingDefaults.deliveryMode;
    const maxRepairRounds = input.maxRepairRounds ?? version.bindingDefaults.maxRepairRounds;
    let sourceKey: string;
    try {
      sourceKey = externalSourceKey(input.source, version.id);
    } catch (error) {
      return {
        ok: false,
        reason: "conflict",
        message: error instanceof Error ? error.message : String(error),
      };
    }
    // A claim outlives the session it was made for, so answer the idempotent case before
    // asking anything about live state: a retry after a restart must return the same
    // binding even while its session is being rediscovered.
    const claimed = this.store.claimBySourceKey(sourceKey);
    if (claimed) {
      const binding = this.store.getBinding(claimed.bindingId);
      if (binding) return { ok: true, value: { binding, claim: claimed, created: false }, idempotent: true };
      return {
        ok: false,
        reason: "not_found",
        message: "The claimed workflow binding is missing",
        current: claimed,
      };
    }
    const modeIssue = externalWorkflowModeIssue({ triggerMode, deliveryMode }, featureEnabled(ENSEMBLE_LIVE_REVIEW_FLAG_ID));
    if (modeIssue) return { ok: false, reason: "unsupported_mode", message: modeIssue };
    const workflowBlock = this.bindingWorkflowBlock(version);
    if (workflowBlock) return workflowBlock;
    const session = this.registry.getSession(input.sessionId);
    if (!session || session.state === "exited") {
      return { ok: false, reason: "session_unavailable", message: "The selected session is not live" };
    }
    const prerequisite = this.bindingModeBlock(session, triggerMode, deliveryMode);
    if (prerequisite) return prerequisite;
    const ineligible = this.options.externalBindingEligibility?.({
      sessionId: session.id,
      source: input.source,
    });
    if (ineligible) {
      return { ok: false, reason: "ineligible_session", message: ineligible };
    }
    if (this.otherEngineOwnsConversation?.(noteKeyFor(session))) {
      return {
        ok: false,
        reason: "conflict",
        message: "This conversation already has an active workflow binding",
      };
    }
    const resolved = this.store.ensureExternalBindingClaim({
      sourceKind: input.source.kind,
      sourceKey,
      sourceId: input.source.sourceId,
      binding: {
        id: randomUUID(),
        workflowVersionId: version.id,
        noteKey: noteKeyFor(session),
        sessionId: session.id,
        sessionAgent: session.agent,
        sessionName: session.name,
        sessionCwd: session.cwd,
        sessionRepoRoot: session.repoRoot,
        triggerMode,
        deliveryMode,
        maxRepairRounds,
        now,
      },
      now,
    });
    if (!resolved.ok) {
      return resolved.reason === "note_conflict"
        ? {
            ok: false,
            reason: "conflict",
            message: "This conversation already has an active workflow binding",
            current: resolved.conflict,
          }
        : { ok: false, reason: "not_found", message: "The claimed workflow binding is missing" };
    }
    // An Ensemble hand-off arms a session exactly as the dispatch and manual paths do, so it
    // owes the fleet stream the same event. Missing it left the winner's session genuinely
    // bound - an `active` row, a claim, a runnable workflow - while every card and console
    // header went on offering to attach one, until some unrelated mutation happened to touch
    // the binding and publish it late. That is the same wrong reading this whole change exists
    // to end, reached by a different door.
    //
    // Published whether or not the claim was `created`: a concurrent caller may have won the
    // insert, and an upsert of the state that is already true costs one idempotent frame.
    this.publishBinding(resolved.binding.id);
    return {
      ok: true,
      value: { binding: resolved.binding, claim: resolved.claim, created: resolved.created },
      idempotent: !resolved.created,
    };
  }

  /**
   * Start, or resume, the ONE initial submission an external result is entitled to.
   *
   * The claim's own key is the trigger key, so a lost response, a repeat call and a restart
   * all resolve to the same run, round and model-call family. Failed captures can
   * resume in place. A Live reservation still capturing has no acceptance receipt.
   */
  async submitExternal(
    bindingId: string,
    input: SubmitExternalInput,
    now = Date.now(),
  ): Promise<WorkflowRuntimeMutation<WorkflowSubmitResult>> {
    const original = this.store.getBinding(bindingId);
    if (!original) return { ok: false, reason: "not_found", message: "No such workflow binding" };
    let binding = original;
    // The commit id is the one free-form value here. An abbreviated or upper-case sha would
    // simply never equal what capture read, so the run would block forever with a message
    // that blamed the session rather than the request.
    const expectation = WorkflowCaptureExpectationSchema.safeParse(input.expectation);
    if (!expectation.success) {
      return {
        ok: false,
        reason: "conflict",
        message: "An external capture expectation needs one complete lowercase commit id",
      };
    }
    const claim = this.store.claimForBinding(binding.id);
    if (!claim || claim.kind !== input.source.kind) {
      return {
        ok: false,
        reason: "conflict",
        message: "This workflow binding is not owned by that external source",
        current: claim,
      };
    }
    let key: string;
    try {
      key = externalSourceKey(input.source, binding.workflowVersionId);
    } catch (error) {
      return {
        ok: false,
        reason: "conflict",
        message: error instanceof Error ? error.message : String(error),
      };
    }
    if (key !== claim.sourceKey) {
      return {
        ok: false,
        reason: "conflict",
        message: "The supplied external result does not match this binding's claim",
        current: claim,
      };
    }
    const expiredConflict = (expectedHeadSha: string | null) => ({
      ok: false, reason: "conflict",
      message: expectedHeadSha !== null && expectedHeadSha !== expectation.data.expectedHeadSha
        ? EXTERNAL_PIN_CONFLICT : "This external result was already accepted and its workflow history has expired.",
    } as const);
    const expired = this.store.expiredSubmissionReceipt(key);
    if (expired) return expiredConflict(expired.expectedHeadSha);
    if (binding.state !== "active") {
      if (binding.state === "archived" || !this.pendingLiveHandoff(binding)) {
        return { ok: false, reason: "inactive_binding", message: "The workflow binding is not active" };
      }
      // Only the source's explicit retry may follow its original conversation.
      // Ordinary reattachment would replace the failed capture phase with a manual resubmit.
      const session = this.registry.sessionForNoteKey(binding.noteKey);
      if (!input.retryFailedCapture || !session || session.id !== input.winnerSessionId) return EXTERNAL_SESSION_UNAVAILABLE;
      const reservation = this.failedExternalCapture(bindingId, key);
      if (this.store.bindingHasRun(bindingId) && !reservation) {
        return { ok: false, reason: "conflict", message: "The first capture cannot resume. Choose Skip workflow handoff." };
      }
      if (reservation && this.store.externalExpectationFor(reservation.id)?.expectedHeadSha !== expectation.data.expectedHeadSha) {
        return { ok: false, reason: "conflict", message: EXTERNAL_PIN_CONFLICT };
      }
      if (this.captureLocks.has(binding.noteKey)) {
        return { ok: false, reason: "conflict", message: "Wait for the previous capture to finish, then retry finalization." };
      }
      const blocked = this.externalCaptureBlock({ ...binding, sessionId: session.id });
      if (blocked) return blocked;
      const ineligible = this.options.externalBindingEligibility?.({ sessionId: session.id, source: input.source });
      if (ineligible) return { ok: false, reason: "ineligible_session", message: ineligible };
      const attached = this.attachBinding(binding, session.id, now, "resume_handoff");
      if (!attached.ok) return attached;
      binding = attached.value;
    }
    const replay = (run: WorkflowRun, submission: WorkflowSubmission): WorkflowRuntimeMutation<WorkflowSubmitResult> => {
      if (binding.deliveryMode === "live") {
        const accepted = this.acceptedExternalReceipt(bindingId, key, expectation.data.expectedHeadSha);
        if (accepted?.submissionId !== submission.id || accepted.runId !== run.id) {
          if (run.status === "cancelled") {
            return { ok: false, reason: "conflict", message: "The first capture was cancelled. Choose Skip workflow handoff to continue without review." };
          }
          return { ok: false, reason: "conflict", message: run.status === "capturing"
            ? "The first workflow capture is still in progress. Wait for it to finish before retrying finalization."
            : "Workflow has not accepted the first capture. Retry finalization or skip the workflow handoff." };
        }
      }
      return { ok: true, value: { run, submission }, idempotent: true };
    };
    const existing = this.store.submissionByTrigger(key);
    if (existing) {
      const existingRun = this.store.getRun(existing.runId);
      if (!existingRun) {
        return { ok: false, reason: "not_found", message: "The idempotent run is missing" };
      }
      // The idempotency key names a RESULT, so the artifact behind it cannot change. Without
      // this, a retry could hand a different commit to the same key and either resume the
      // round against evidence nobody selected, or - once the run had finished - be answered
      // as idempotent success for a commit this run never reviewed.
      const pinned = this.store.externalExpectationFor(existingRun.id);
      if (!pinned) {
        // Unreachable by construction: the pin is written inside the same transaction as the
        // run and its submission, so an external run cannot exist without one. It is a
        // REFUSAL rather than an assumption because the alternative on being wrong is to
        // accept whatever commit the retry names - exactly the artifact swap this guards.
        // Nothing durable can be said about which artifact this run was for, so nothing is.
        return {
          ok: false,
          reason: "conflict",
          message:
            "This external run has no pinned artifact, so the result it was started for "
            + "cannot be established; start a new result rather than reviewing another commit",
          current: this.presentRun(existingRun),
        };
      }
      if (pinned.expectedHeadSha !== expectation.data.expectedHeadSha) {
        return {
          ok: false,
          reason: "conflict",
          message: EXTERNAL_PIN_CONFLICT,
          current: pinned,
        };
      }
      // Replaying a Live handoff returns round one's receipt, even after Workflow has
      // advanced the run. Only Preview refreshes decisions via the external caller.
      const latest = binding.deliveryMode === "preview" ? this.store.latestSubmission(existingRun.id) : null;
      if (latest && (existingRun.currentPhase === WORKFLOW_OPERATOR_DECISION_REFRESH_PHASE
          || this.externalFeedbackDecisionsChanged(existingRun, binding, latest))) {
        return this.resubmit(existingRun.id, { requestId: `external-decisions:${latest?.id ?? existing.id}` }, now);
      }
      const receipt = latest?.triggerSource === "manual" ? latest : existing;
      if (receipt.status !== "failed" || (binding.deliveryMode === "live" && !this.failedExternalCapture(bindingId, key))) {
        return replay(existingRun, receipt);
      }
      // Direct Preview + Manual callers retry by repeating the original request.
      // Ensemble explicitly sends false to replay a saved refusal without recapture.
      const retryFailedCapture = input.retryFailedCapture
        ?? (binding.deliveryMode === "preview" && binding.triggerMode === "manual");
      const replayInitial = receipt.id === existing.id && !retryFailedCapture;
      // Only a saved mismatch can be replayed against its original checkout checkpoint.
      // Resuming any other failed Live capture could make newer work a fresh reset target.
      const failedLiveCapture = binding.deliveryMode === "live"
        && existingRun.currentPhase !== "external_artifact_mismatch";
      if (replayInitial && (existingRun.currentPhase === "stale_capture" || failedLiveCapture)) {
        const failure = workflowCaptureFailure({
          status: existingRun.status, phase: existingRun.currentPhase, gateState: existingRun.gateState,
        });
        return { ok: false, reason: "stale_capture", message: failure?.error ?? "The initial workflow capture could not be verified." };
      }
      const blocked = this.externalCaptureBlock(binding);
      if (blocked) {
        // The caller may lose this response too. Retire the saved restore checkpoint
        // before returning so a later wake cannot reset the checkout when trust returns.
        if (existingRun.currentPhase === "external_artifact_mismatch") {
          this.recordExternalCaptureDenial(receipt, blocked.message);
        }
        return blocked;
      }
      if (replayInitial && existingRun.currentPhase === "external_artifact_mismatch") {
        return { ...EXTERNAL_ARTIFACT_MISMATCH, current: existingRun.gateState };
      }
      const resumed = this.store.resumeCapture(
        existingRun.id,
        receipt.id,
        CAPTURE_RESUMABLE_PHASES,
        now,
      );
      if (!resumed) return replay(existingRun, receipt);
      this.publishRun(resumed.run.id);
      return this.captureAndActivate(
        binding,
        resumed.run,
        resumed.submission,
        undefined,
        false,
        // The PINNED expectation, not the supplied one: they are equal by the check above,
        // and reading the durable copy is what makes that true by construction.
        { expectation: pinned },
      );
    }
    // A lost refusal must not become permission to recapture on a later wake.
    // Only the explicit retry may proceed to the live policy check and reservation.
    if (binding.deliveryMode === "live" && !input.retryFailedCapture) {
      const refusal = this.store.externalClaimRefusal(binding.id);
      if (refusal === EXTERNAL_SESSION_UNAVAILABLE.reason) return EXTERNAL_SESSION_UNAVAILABLE;
      if (refusal === "transfer_hold") return EXTERNAL_TRANSFER_HOLD;
      if (refusal) return { ok: false, reason: "unsupported_mode", message: refusal };
    }
    const blocked = this.externalCaptureBlock(binding);
    if (blocked) {
      if (blocked.reason === "session_unavailable") {
        this.store.recordExternalClaimRefusal(binding.id, blocked.reason);
      } else if (blocked.reason === "conflict") {
        this.store.recordExternalClaimRefusal(binding.id, "transfer_hold");
      } else if (blocked.reason === "unsupported_mode") {
        this.store.recordExternalClaimRefusal(binding.id, blocked.message);
      }
      return blocked;
    }
    const active = this.store.activeRunForBinding(binding.id);
    if (active) {
      return {
        ok: false,
        reason: "run_active",
        message: "This binding already has an active run",
        current: this.presentRun(active),
      };
    }
    // The external source kind IS the trigger source. Assigning rather than restating it
    // means a future external kind that nobody appended to WORKFLOW_TRIGGER_SOURCES fails
    // to compile here instead of filing its runs under somebody else's name.
    const triggerSource: WorkflowTriggerSource = input.source.kind;
    // Frozen before the insert, for the reason the manual path states: a new run without an
    // ask is not a legacy run, and capture would refuse this binding moments later anyway.
    const intent = this.freezeRunIntent(binding, now);
    if (!intent) {
      return {
        ok: false,
        reason: "incompatible_session",
        message: "The workflow binding is not attached to its durable conversation",
      };
    }
    // The pinned artifact rides WITH the run and submission, in one transaction. Pinning it
    // afterwards left a window where a crash produced an external run holding no expected
    // commit, and the retry - finding nothing pinned - would have accepted whatever commit it
    // was handed and reviewed an artifact nobody selected.
    const created = this.store.reserveInitialSubmission(
      {
        id: randomUUID(),
        binding,
        triggerSource,
        triggerKey: key,
        now,
        externalExpectation: expectation.data,
        intent,
      },
      { id: randomUUID(), triggerSource, triggerKey: key, context: {}, evidence: {}, now },
    );
    if ("expired" in created) return expiredConflict(created.expectedHeadSha);
    if (created.idempotent) return replay(created.run, created.submission);
    this.publishRun(created.run.id);
    return this.captureAndActivate(
      binding,
      created.run,
      created.submission,
      undefined,
      false,
      { expectation: expectation.data },
    );
  }

  /**
   * The GitHub Inspector gate this run holds, read through the one lifecycle decoder.
   *
   * This used to re-parse `gate_state_json` here, which is how the manager and the store came
   * to answer the same question from two copies of the same three lines. The decoder is also
   * what lets a run that spent its repair budget keep its gate: the block nests it beside the
   * budget, and a bare `safeParse` of the whole column would report no gate at all.
   */
  private gateState(run: WorkflowRunMetadata): WorkflowInspectorGateState | null {
    return workflowInspectorGate({
      status: run.status,
      phase: run.currentPhase,
      gateState: run.gateState,
    });
  }

  private resetRecoveredGateObservations(): void {
    const cfg = getInspectorConfig();
    for (const run of this.store.listOpenRunMetadata()) {
      const state = this.gateState(run);
      if (!state) continue;
      // A run whose phase this build does not declare is a legacy record, and the decoder
      // already reports it as non-executable. Recovery must honour that rather than launder
      // it: carrying the phase forward through a recognised fallback would REWRITE the very
      // record the compatibility boundary promises to leave inspectable for diagnosis.
      if (!workflowRunPhaseRecognized(run.currentPhase)) continue;
      const waitingForNewHead = run.status === "waiting_for_new_head";
      const waitingForPr = run.status === "waiting_for_pr";
      const waitingForSession = run.status === "waiting_for_session";
      const blocked = run.status === "blocked";
      const waitReason = waitingForNewHead
        ? "findings"
        : waitingForPr || waitingForSession || blocked
          ? state.waitReason
          : cfg.enabled
            ? "awaiting_fresh_observation"
            : "inspector_disabled";
      const status: WorkflowRun["status"] = waitingForNewHead
        ? "waiting_for_new_head"
        : waitingForPr
          ? "waiting_for_pr"
          : waitingForSession
            ? "waiting_for_session"
            : blocked || !cfg.enabled
              ? "blocked"
              : "waiting_for_inspector";
      // Carried forward unchanged. The guard above already established that this build
      // declares it, so there is nothing to narrow and no fallback to reach for.
      const phase: WorkflowRunPhase = waitingForNewHead
        ? "inspector_findings"
        : waitingForPr || waitingForSession || blocked
          ? run.currentPhase
          : cfg.enabled
            ? "inspector_awaiting_fresh_observation"
            : "inspector_disabled";
      const next: WorkflowInspectorGateState = {
        ...state,
        lastObservedAt: null,
        observedHeadSha: state.grantObservation ? state.observedHeadSha : null,
        waitReason,
        ...(state.grantObservation && state.lastObservedAt !== null ? {
          grantObservation: { ...state.grantObservation,
            minimumObservedAt: Math.max(state.grantObservation.minimumObservedAt, state.lastObservedAt + 1) },
        } : {}),
      };
      const updated = this.store.updateInspectorGate({
        runId: run.id,
        expectedState: state,
        state: next,
        status,
        phase,
        // Clearing observation freshness leaves an existing block's activity time intact.
        // Recovery that first moves a waiting run into a block starts its clock here.
        now: blocked ? run.updatedAt : Date.now(),
      });
      if (updated) this.publishRun(run.id);
    }
  }

  /**
   * Re-evaluate, once at startup, every gate waiting on a pull request whose row is retired.
   *
   * Those waits have no wakeup of their own: the sweep reads only open rows, and the signal that
   * retired the row - if the gate was open to hear it at all - did not survive the restart that
   * reset the gate's observation. This covers runs an earlier build left waiting that way, too.
   * Each evaluation decides from the row exactly as `evaluateInspectorGate` would on any other
   * wakeup, so it is safe to repeat. A granted round is left out: it must see a read made after
   * its grant, and its own Recheck already asks GitHub for one.
   */
  private evaluateRetiredGateWaits(): void {
    for (const run of this.store.listOpenRunMetadata(["waiting_for_inspector", "waiting_for_new_head"])) {
      if (!workflowRunPhaseRecognized(run.currentPhase)) continue;
      const state = this.gateState(run);
      if (!state?.prKey || state.grantObservation) continue;
      if (getInspectorPr(state.prKey)?.state !== "closed") continue;
      this.scheduleGateEvaluation(run.id, null);
    }
  }

  private scheduleInspectorConfigChange(rows: ReadonlyMap<string, InspectionUpdated["ledger"]>): void {
    const now = Date.now();
    const openBySession = new Map<string, InspectionUpdated["ledger"][]>();
    for (const row of rows.values()) {
      if (row.state !== "open" || !row.sessionId) continue;
      const group = openBySession.get(row.sessionId);
      if (group) group.push(row);
      else openBySession.set(row.sessionId, [row]);
    }
    for (const { id, bindingId, state } of this.store.inspectorGateCandidates()) {
      let ledger = state.prKey ? rows.get(state.prKey) : undefined;
      if (!state.prKey) {
        const binding = this.store.getBinding(bindingId);
        if (!binding?.sessionId) continue;
        ledger = openBySession.get(binding.sessionId)?.find(row => this.matchesUnpinnedGate(binding, state, row));
        if (!ledger) {
          const candidate = this.gateCandidate(binding, this.observedGateCandidate(binding), { gate: state });
          if (candidate) ledger = rows.get(candidate.key);
        }
      }
      if (ledger) this.scheduleGateEvaluation(id, { ledger, prKey: ledger.key,
        observedHeadSha: null, observedState: null, observedAt: now });
    }
  }

  private scheduleInspectionUpdate(event: InspectionUpdated): void {
    for (const run of this.store.inspectorGateCandidates(event.prKey)) {
      const state = run.state;
      if (state.prKey === event.prKey) {
        this.scheduleGateEvaluation(run.id, event);
        continue;
      }
      if (state.prKey) continue;
      const binding = this.store.getBinding(run.bindingId);
      if (binding && this.matchesUnpinnedGate(binding, state, event.ledger)) {
        this.scheduleGateEvaluation(run.id, event);
        continue;
      }
      if (!binding) continue;
      const candidate = this.gateCandidate(binding, this.observedGateCandidate(binding), { gate: state });
      if (candidate?.key === event.prKey || (!candidate && state.waitReason === "missing_pr"
        && this.pendingPublicationKey(run.id) === event.prKey)) this.scheduleGateEvaluation(run.id, event);
    }
  }

  private scheduleGatesForSession(sessionId: string): void {
    for (const binding of this.store.listBindings(false, sessionId)) {
      const run = this.store.activeRunForBinding(binding.id);
      if (run && this.gateState(run)) {
        const delivery = this.store.recoverableInspectorFeedback(run);
        const canResume = delivery !== null && !this.deliveryBlock(delivery)
          && !this.registry.getSession(delivery.sessionId)?.pause;
        this.scheduleGateEvaluation(run.id, null, { refreshPreparedFeedback: canResume });
      }
    }
  }

  private scheduleGateEvaluation(
    runId: string,
    event: InspectionUpdated | null,
    { refreshPreparedFeedback = false, recoveryRequestId }: {
      refreshPreparedFeedback?: boolean; recoveryRequestId?: string;
    } = {},
  ): Promise<void> | undefined {
    const run = this.store.getRunMetadata(runId);
    const state = run && this.gateState(run);
    const head = state?.grantObservation?.verifiedHeadSha;
    const stranded = head && this.store.latestSubmissionIdentity(runId);
    const receipt = head && stranded ? this.store.inspectorRecoveryReceipt(runId, stranded.id, head) : null;
    if (recoveryRequestId !== undefined && receipt?.requestId !== recoveryRequestId) return;
    let recoveryCheck: PendingInspectorRecoveryCheck | undefined;
    if (receipt && !refreshPreparedFeedback) {
      const signal = event && event.prKey === state?.prKey && event.ledger.key === event.prKey
        && event.observedState !== null ? event : null;
      const pending = this.pendingInspectorRecoveryChecks.get(runId);
      if (pending?.requestId === receipt.requestId) {
        if (signal && (!pending.observation || signal.observedAt >= pending.observation.observedAt)) {
          pending.observation = signal;
        }
        return;
      }
      recoveryCheck = { requestId: receipt.requestId, observation: signal };
      this.pendingInspectorRecoveryChecks.set(runId, recoveryCheck);
    }
    if (refreshPreparedFeedback) {
      if (this.inspectorFeedbackRefreshes.get(runId)?.pending) return;
      const prKey = state?.prKey;
      this.inspectorFeedbackRefreshes.set(runId, {
        pending: true,
        observationAfter: Math.max(Date.now(), prKey ? getInspectorPr(prKey)?.observedAt ?? 0 : 0),
      });
    }
    const task = this.withGateLock(runId, async () => {
      let keepRefreshHold = true;
      try {
        if (refreshPreparedFeedback) {
          const run = this.store.getRun(runId);
          const delivery = run ? this.store.recoverableInspectorFeedback(run) : null;
          const prKey = run ? this.gateState(run)?.prKey : null;
          if (delivery && prKey) {
            // Inspector's read publishes an observation whose evaluation queues behind
            // this lock. Revalidate delivery eligibility there after the read completes.
            keepRefreshHold = !await this.reobserveGatePullRequest(runId, prKey);
          } else keepRefreshHold = false;
          return;
        }
        await this.evaluateInspectorGate(runId, event, recoveryCheck);
      } finally {
        if (recoveryCheck && this.pendingInspectorRecoveryChecks.get(runId) === recoveryCheck) {
          this.pendingInspectorRecoveryChecks.delete(runId);
        }
        if (refreshPreparedFeedback) {
          const refresh = this.inspectorFeedbackRefreshes.get(runId);
          // Failure releases the read slot, not the packet. A later successful read or
          // positively newer poll may lift the hold; queued cached signals cannot.
          // Success clears it before its queued observation runs, even in the same millisecond.
          if (!keepRefreshHold) this.inspectorFeedbackRefreshes.delete(runId);
          else if (refresh) refresh.pending = false;
        }
      }
    })
      .catch((error) => {
        const run = this.store.getRun(runId);
        if (!run || runIsTerminal(run)) return;
        const state = this.gateState(run);
        if (!state) return;
        this.store.updateInspectorGate({
          runId,
          expectedState: state,
          state: { ...state, waitReason: "review_error" },
          status: "waiting_for_inspector",
          phase: "inspector_adapter_error",
          now: Date.now(),
        });
        this.store.appendEvent(runId, "inspector_adapter_error", {
          error: error instanceof Error ? error.message : String(error),
        });
        this.publishRun(runId);
      });
    this.trackBackgroundTask(task);
    return task;
  }

  private transitionInspectorGate(
    run: Pick<WorkflowRun, "id">,
    expectedState: WorkflowInspectorGateState,
    state: WorkflowInspectorGateState,
    status: WorkflowRun["status"],
    phase: WorkflowRunPhase,
    eventKind: string | null,
    eventPayload: WorkflowJson,
    now: number,
  ): WorkflowRun | null {
    if (status === "completed") {
      const current = this.store.getRun(run.id);
      const binding = current ? this.store.getBinding(current.bindingId) : null;
      // Publication can become blocked during readback or the local tree lookup.
      // Clearing the blocker emits a session update that schedules a fresh gate evaluation.
      if (binding && this.registry.hasBlockerForKey(binding.noteKey)) return null;
      const latest = this.store.latestSubmission(run.id);
      const reviewed = latest?.mode === "inspector_only"
        ? this.store.listSubmissions(run.id).findLast(submission => submission.mode !== "inspector_only")
        : latest;
      if (current && binding && latest && reviewed && !runIsTerminal(current)
          && JSON.stringify(this.gateState(current)) === JSON.stringify(expectedState)) {
        if (current.currentPhase === WORKFLOW_OPERATOR_DECISION_REFRESH_PHASE) return null;
        if (this.pullRequestWriting.needsFreshBaseReview(binding, reviewed)) {
          this.blockInspectorForBaseReview(run.id, latest.id, new ReviewedPullRequestBaseChanged(), now);
          return null;
        }
        const stale = this.operatorAnswersFreshness(current, binding, reviewed);
        if (stale) {
          const detail = { submissionId: latest.id, error: stale.message };
          this.store.transact(() => {
            this.store.appendEvent(run.id, "submission_operator_decisions_stale", { ...detail, submissionId: reviewed.id }, now);
            this.store.setRunState(run.id, "waiting_for_session", WORKFLOW_OPERATOR_DECISION_REFRESH_PHASE,
              withInspectorGate(detail, expectedState), now);
          });
          this.publishRun(run.id);
          return null;
        }
      }
    }
    const updated = this.store.updateInspectorGate({
      runId: run.id,
      expectedState,
      state,
      status,
      phase,
      now,
    });
    if (!updated) return null;
    if (eventKind) this.store.appendEvent(run.id, eventKind, eventPayload, now);
    this.publishRun(run.id);
    return updated;
  }

  /**
   * Lift an `inspector_pr_closed` block once the pinned pull request is positively seen open.
   *
   * The block used to be a dead end: nothing re-evaluated it and Recheck refused it. That was
   * survivable only while the block was always true, and it was not - a signal that observed
   * nothing read as closed, which blocked open pull requests in the middle of a repair, with
   * cancel and a full restart as the only ways out. Runs already blocked that way recover here
   * on the next Inspector poll, or at once on a recheck, without spending a review round. A
   * recheck also reads GitHub again (`reobserveGatePullRequest`), which is the only way a row
   * the sweep retired as closed can be seen open.
   *
   * The block overwrote the wait it interrupted, so the wait is rebuilt from the gate. A run
   * waiting on the session's repair push is the one the gate cannot re-derive by evaluating
   * again, and it is exactly the one whose findings left `failedHeadSha` equal to the target
   * head: the Inspector-only round that would follow moves the target. Every other wait
   * resumes from a fresh observation, and the evaluation that follows re-derives its phase.
   */
  private reopenClosedInspectorGate(
    run: WorkflowRun,
    state: WorkflowInspectorGateState,
    observation: InspectionUpdated | null,
    now: number,
  ): { run: WorkflowRun; state: WorkflowInspectorGateState } | null {
    if (!state.prKey) return null;
    const signalled = observation?.prKey === state.prKey;
    const ledger = signalled ? observation.ledger : getInspectorPr(state.prKey);
    if (!ledger || !inspectorPrSeenOpen(ledger, signalled ? observation.observedState : null)) {
      return null;
    }
    const awaitingRepairPush = state.failedHeadSha !== null
      && state.failedHeadSha === state.targetHeadSha;
    const reopened: WorkflowInspectorGateState = {
      ...state,
      waitReason: awaitingRepairPush ? "findings" : "awaiting_fresh_observation",
    };
    const status = awaitingRepairPush ? "waiting_for_new_head" : "waiting_for_inspector";
    const updated = this.transitionInspectorGate(
      run,
      state,
      reopened,
      status,
      awaitingRepairPush ? "inspector_findings" : "inspector_awaiting_fresh_observation",
      "inspector_pr_seen_open",
      { prKey: state.prKey, status },
      now,
    );
    return updated ? { run: updated, state: reopened } : null;
  }

  /** Reconcile only positively unsent packets, under the existing per-run gate lock. */
  private async recoverBlockedInspectorFeedback(
    run: WorkflowRun,
    state: WorkflowInspectorGateState,
    observation: InspectionUpdated | null,
  ): Promise<boolean> {
    // A recovery request must finish its fresh read before even an already-queued signal can send.
    const refresh = this.inspectorFeedbackRefreshes.get(run.id);
    if (refresh?.pending) return false;
    if (run.status !== "blocked" || run.currentPhase !== "delivery_blocked"
        || state.waitReason !== "findings" || !state.targetHeadSha
        || state.targetHeadSha !== state.failedHeadSha || !state.prKey) return false;
    const binding = this.store.getBinding(run.bindingId);
    const delivery = this.store.recoverableInspectorFeedback(run);
    if (binding?.deliveryMode !== "live" || !delivery || this.deliveryBlock(delivery)
        || this.registry.getSession(delivery.sessionId)?.pause) return false;
    const session = this.registry.getSession(delivery.sessionId)!;
    const sessionCandidate = this.observedGateCandidate(binding, session);
    if (sessionCandidate && sessionCandidate.key !== state.prKey) return false;
    const candidate = this.gateCandidate(binding, sessionCandidate, { gate: state });
    if (candidate && candidate.key !== state.prKey) return false;
    const ledger = getInspectorPr(state.prKey);
    const observed = observation?.prKey === state.prKey && observation.observedState !== null
      ? observation : ledger;
    // Review head alone is not evidence of the current remote head. Unknown or stale
    // observations leave the packet held until Inspector supplies positive remote facts.
    if (!ledger || ledger.state !== "open" || observed?.observedState !== "OPEN"
        || !observed.observedHeadSha || observed.observedAt === null
        || observed.observedAt < state.enteredAt) return false;
    if (refresh && observed.observedAt <= refresh.observationAfter) return false;
    const superseded = observed.observedHeadSha !== state.failedHeadSha;
    const restored = this.store.recoverInspectorFeedback(delivery.id, state, {
      ...state, lastObservedAt: observed.observedAt, observedHeadSha: observed.observedHeadSha,
    }, superseded);
    if (!restored) return false;
    this.inspectorFeedbackRefreshes.delete(run.id);
    this.publishRun(run.id);
    if (!superseded) {
      await this.deliverPrepared(delivery.id, false);
      return true;
    }
    if (restored.status === "waiting_for_session") {
      // A clean Inspector review never substitutes for the published full workflow policy.
      // The existing capture path retains evidence readiness, round limits and graph review.
      await this.resubmit(run.id, { requestId: `inspector-feedback-recovery:${delivery.id}` });
      return true;
    }
    return false;
  }

  /**
   * Whether the operator applied an intent to this run after its last full review (editable
   * intent, phase 3). Such an adoption is new work for every judge, so an Inspector-only repair
   * cannot settle it: the head that repair waits for starts a full round instead.
   */
  private adoptionAwaitsFullReview(run: WorkflowRun): boolean {
    const adoption = run.intentAdoption;
    if (!adoption) return false;
    const lastFull = this.store.listSubmissions(run.id).findLast((submission) => submission.mode !== "inspector_only");
    return !!lastFull && adoption.afterRound >= lastFull.round;
  }

  /**
   * The full round an Inspector-only wait takes instead when an intent was applied since the last
   * full review: the operator's **Restart full workflow** without its confirmation, keyed by the
   * adoption so one adoption opens one round.
   */
  private async restartFullForAdoptedIntent(
    run: WorkflowRun,
    binding: WorkflowBinding,
    latest: WorkflowSubmission,
    headSha: string | null,
    now: number,
  ): Promise<void> {
    if (latest.round > run.maxRepairRounds) {
      this.store.blockForRoundLimit(run, now);
      this.publishRun(run.id);
      return;
    }
    const adoption = run.intentAdoption!;
    const created = this.store.createRepairSubmission({
      id: randomUUID(),
      runId: run.id,
      round: latest.round + 1,
      triggerSource: "session" satisfies WorkflowTriggerSource,
      triggerKey: `adoption:${run.id}:${adoption.sequence}:restart-full`,
      context: {},
      evidence: {},
      now,
    });
    if (created.idempotent && created.submission.status !== "capturing") return;
    if (!created.idempotent) {
      this.store.setRunCheckBudgetEpoch(run.id, created.submission.round, now);
      this.store.appendEvent(run.id, "inspector_only_abandoned_for_adopted_intent", {
        adoptionSequence: adoption.sequence,
        objectiveVersion: adoption.objectiveVersion,
        headSha,
        submissionId: created.submission.id,
      }, now);
    }
    this.publishRun(run.id);
    await this.captureAndActivate(binding, created.run, created.submission, latest.evidenceFingerprint, false);
  }

  private async priorInspectorHeads(runId: string, root: string | null | undefined): Promise<Set<string>> {
    const resolve = this.options.resolveCommit ?? resolveCapturedCommit;
    return new Set(await Promise.all(this.store.listSubmissions(runId)
      .flatMap((item) => item.prHeadSha ? [item.prHeadSha] : [])
      .map((head) => root ? resolve(root, head).catch(() => head) : head)));
  }

  private blockRecoveredInspectorGrant(
    run: WorkflowRun, state: WorkflowInspectorGateState, stranded: WorkflowSubmission,
  ): void {
    // The stranded submission still owns the gate until the replacement is created.
    const blocked = { ...state, targetHeadSha: stranded.prHeadSha, waitReason: "head_mismatch" as const };
    delete blocked.grantObservation;
    this.transitionInspectorGate(run, state, blocked, "blocked", "inspector_head_mismatch", null, null, Date.now());
  }

  private postReviewInspectorTriggers(
    runId: string,
    prKey: string,
    remoteTriggers?: readonly PostReviewRepairInspectorTrigger[],
    remoteThreads?: readonly PostReviewRepairRemoteThread[] | null,
  ): { triggers: PostReviewRepairInspectorTrigger[]; cleanEventTimesByHead: Map<string, number[]> } {
    const pr = getInspectorPr(prKey);
    const postedComments = loadInspectorComments(prKey).filter((row) => findingPublication(row).state === "posted");
    const commentsByFingerprint = new Map<string, InspectorComment>();
    const commentsByUrl = new Map<string, InspectorComment>();
    for (const row of postedComments) {
      commentsByFingerprint.set(row.fingerprint, row);
      if (row.githubUrl) commentsByUrl.set(row.githubUrl, row);
    }

    const remoteThreadById = new Map<string, PostReviewRepairRemoteThread>();
    const remoteThreadByCommentId = new Map<string, PostReviewRepairRemoteThread>();
    const remoteThreadByCommentUrl = new Map<string, PostReviewRepairRemoteThread>();
    const remoteThreadsByKey = new Map<string, PostReviewRepairRemoteThread[]>();
    if (remoteThreads) {
      for (const thread of remoteThreads) {
        remoteThreadById.set(thread.threadId, thread);
        if (thread.rootCommentId) remoteThreadByCommentId.set(thread.rootCommentId, thread);
        if (thread.rootCommentUrl) remoteThreadByCommentUrl.set(thread.rootCommentUrl, thread);
        const key = remoteThreadStateKey(thread.headSha, thread.fingerprint);
        const list = remoteThreadsByKey.get(key) ?? [];
        list.push(thread);
        remoteThreadsByKey.set(key, list);
      }
    }

    const triggers: PostReviewRepairInspectorTrigger[] = [];
    const pushTrigger = (
      headSha: string,
      row: InspectorComment,
      postedAt: number,
      remoteMeta?: { threadId?: string | null; commentId?: string | null; commentUrl?: string | null },
    ): void => {
      const keyThreads = remoteThreadsByKey.get(remoteThreadStateKey(headSha, row.fingerprint));
      const remoteThread = remoteMeta?.threadId
        ? remoteThreadById.get(remoteMeta.threadId) ?? null
        : remoteMeta?.commentId
          ? remoteThreadByCommentId.get(remoteMeta.commentId) ?? null
          : remoteMeta?.commentUrl
            ? remoteThreadByCommentUrl.get(remoteMeta.commentUrl) ?? null
            : row.githubUrl && remoteThreadByCommentUrl.has(row.githubUrl)
              ? remoteThreadByCommentUrl.get(row.githubUrl) ?? null
              : (keyThreads?.length === 1 ? keyThreads[0]! : null);
      const threadId = remoteMeta?.threadId ?? remoteThread?.threadId ?? null;
      const commentId = remoteMeta?.commentId ?? remoteThread?.rootCommentId ?? null;
      const postingUrl = remoteMeta?.commentUrl ?? remoteThread?.rootCommentUrl ?? null;
      const rowWitnessUrl = row.witnessCommentUrl ?? row.githubUrl ?? null;
      // Apply stored local witnesses only when they belong to this exact GitHub comment posting.
      const localWitnessMatchesPosting = !postingUrl || !rowWitnessUrl || postingUrl === rowWitnessUrl;
      // Monotonic earliest observed or confirmed GitHub resolution timestamp (never inferred
      // from local-only row.updatedAt bookkeeping).
      const resolvedAt = localWitnessMatchesPosting
        ? (row.firstResolvedAt ?? null)
        : null;
      // Positive open-interval witness from the monotonic Inspector ledger (never inferred from
      // row.updatedAt, clean reviews, or a bare readback `isResolved === false` snapshot).
      let openUntil: number | null = localWitnessMatchesPosting ? (row.openVerifiedUntil ?? null) : null;
      // If fresh remote thread state was unreadable/truncated, or if GitHub already resolved the
      // thread while the local ledger never observed that resolution, fail closed.
      if (remoteThreads === null
        || (remoteThread?.isResolved === true && (!localWitnessMatchesPosting || (row.status !== "resolved" && row.firstResolvedAt == null)))) {
        openUntil = null;
      }
      const awaitingOpenObservation = localWitnessMatchesPosting
        && row.status === "open"
        && resolvedAt === null;
      triggers.push({
        headSha,
        fingerprint: row.fingerprint,
        threadId,
        commentId,
        commentUrl: postingUrl ?? row.githubUrl ?? null,
        postedAt,
        openUntil,
        resolvedAt,
        ...(awaitingOpenObservation ? { awaitingOpenObservation: true } : {}),
      });
    };

    for (const trigger of remoteTriggers ?? []) {
      const row = (trigger.commentUrl ? commentsByUrl.get(trigger.commentUrl) : undefined)
        ?? commentsByFingerprint.get(trigger.fingerprint);
      if (!row) continue;
      pushTrigger(trigger.headSha, row, trigger.postedAt, {
        threadId: trigger.threadId,
        commentId: trigger.commentId,
        commentUrl: trigger.commentUrl,
      });
    }

    const pushTriggersForFingerprints = (headSha: string, fingerprints: readonly string[]): void => {
      for (const fingerprint of fingerprints) {
        const row = commentsByFingerprint.get(fingerprint);
        if (!row) continue;
        pushTrigger(headSha, row, row.postedAt ?? row.createdAt);
      }
    };

    if (pr?.headSha && FULL_SHA.test(pr.headSha)) {
      const headSha = pr.headSha;
      for (const row of postedComments) {
        if (row.round !== pr.round) continue;
        pushTrigger(headSha, row, row.postedAt ?? row.createdAt);
      }
    }

    const cleanEventTimesByHead = new Map<string, number[]>();
    for (const event of this.store.listEvents(runId)) {
      const payload = event.payload;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) continue;
      if (event.kind === "inspector_findings"
        && typeof payload.targetHeadSha === "string"
        && FULL_SHA.test(payload.targetHeadSha)) {
        const fingerprints = Array.isArray(payload.findingFingerprints)
          ? payload.findingFingerprints.filter((fp): fp is string => typeof fp === "string")
          : [];
        pushTriggersForFingerprints(payload.targetHeadSha, fingerprints);
      } else if (event.kind === "inspector_gate_clean"
        && typeof payload.targetHeadSha === "string"
        && FULL_SHA.test(payload.targetHeadSha)) {
        const times = cleanEventTimesByHead.get(payload.targetHeadSha) ?? [];
        times.push(event.timestamp);
        cleanEventTimesByHead.set(payload.targetHeadSha, times);
      }
    }
    for (const item of this.store.listSubmissions(runId)) {
      if (item.mode !== "inspector_only") continue;
      const parsed = WorkflowInspectorOnlyContextSchema.safeParse(item.context);
      if (parsed.success && FULL_SHA.test(parsed.data.failedHeadSha)) {
        pushTriggersForFingerprints(parsed.data.failedHeadSha, parsed.data.priorFindingFingerprints);
      }
    }
    // Return workflow `inspector_gate_clean` timestamps separately so they act strictly as a
    // disqualifying bound when recorded before a push, and never manufacture a positive
    // `resolvedAt` attribution witness when recorded after a push.
    return { triggers, cleanEventTimesByHead };
  }

  /**
   * A verified opening lets Inspector check only the current head. Other consumers
   * still need proof of the pushes that changed the reviewed content.
   */
  private async verifyPostReviewRepairProofForRun(input: {
    runId: string;
    cwd: string | null;
    prKey: string;
    prUrl: string;
    expectedRepository: string | null;
    expectedHeadSha: string;
    expectedBase: PostReviewRepairProofInput["expectedBase"];
    expectedBaseRefName: string | null;
    expectedBaseSha?: string | null;
    expectedPublishedTreeOid: string | null;
    reviewedTreeOid: string;
    actionDeliveredAt: number;
    minimumObservedAt: number;
    openingHeadSha?: string | null;
    openingChanges?: OpeningChanges;
  }): Promise<PostReviewRepairVerdict | null> {
    const reader = this.options.readPostReviewRepairEvidence ?? readPostReviewRepairEvidence;
    const remote = await reader({
      cwd: input.cwd,
      prUrl: input.prUrl,
      expectedHeadSha: input.expectedHeadSha,
      actionDeliveredAt: input.actionDeliveredAt,
      ...(input.openingHeadSha ? { currentOnly: true } : {}),
    }).catch(() => null);
    if (!remote) return null;
    if (input.openingHeadSha) {
      return verifyInspectorHead({ ...remote, ...input, expectedPrKey: input.prKey }, input.openingHeadSha, input.openingChanges);
    }
    const { triggers, cleanEventTimesByHead } = this.postReviewInspectorTriggers(
      input.runId,
      input.prKey,
      remote.remoteInspectorTriggers,
      remote.remoteThreads,
    );
    let mergedCleanReviewTimes = remote.remoteCleanReviewTimes;
    if (cleanEventTimesByHead.size > 0) {
      const merged = new Map<string, number[]>();
      if (remote.remoteCleanReviewTimes) {
        for (const [head, times] of remote.remoteCleanReviewTimes) {
          merged.set(head, [...times]);
        }
      }
      for (const [head, times] of cleanEventTimesByHead) {
        const list = merged.get(head) ?? [];
        list.push(...times);
        merged.set(head, list);
      }
      mergedCleanReviewTimes = merged;
    }
    return verifyPostReviewRepairProof({
      ...remote,
      remoteCleanReviewTimes: mergedCleanReviewTimes,
      expectedPrKey: input.prKey,
      expectedRepository: input.expectedRepository,
      expectedHeadSha: input.expectedHeadSha,
      expectedBase: input.expectedBase,
      expectedBaseRefName: input.expectedBaseRefName,
      expectedBaseSha: input.expectedBaseSha ?? null,
      expectedPublishedTreeOid: input.expectedPublishedTreeOid,
      reviewedTreeOid: input.reviewedTreeOid,
      actionDeliveredAt: input.actionDeliveredAt,
      minimumObservedAt: input.minimumObservedAt,
      inspectorTriggers: triggers,
    });
  }

  private postReviewOrigin(run: WorkflowRun, version: WorkflowVersion, submission: WorkflowSubmission): {
    reviewedSubmission: WorkflowSubmission;
    publishedSubmission: WorkflowSubmission;
    reviewedHeadSha: string | null;
    reviewedTreeOid: string;
    actionDeliveredAt: number;
  } | null {
    const published = submission.mode === "inspector_only"
      ? this.store.listSubmissions(run.id).findLast((item) => item.mode === "full_workflow") ?? null
      : submission;
    if (!published) return null;
    const shippingOnly = published.refinementReason === "session_action"
      && published.continuationNodeId !== null
      && sessionActionContinuationReachesOnlyEnd(version.graph, published.continuationNodeId);
    const reviewedSubmission = shippingOnly && published.parentSubmissionId
      ? this.store.getSubmission(published.parentSubmissionId)
      : published;
    if (!reviewedSubmission) return null;
    const parsed = WorkflowContextSnapshotSchema.safeParse(reviewedSubmission.context);
    if (!parsed.success) return null;
    const reviewedTreeOid = workflowPublicationTree(parsed.data.evidence);
    if (!reviewedTreeOid) return null;
    const actionDelivery = shippingOnly && published.continuationNodeAttemptId
      ? this.store.listDeliveriesForAttempt(published.continuationNodeAttemptId)
          .find((delivery) => delivery.state === "delivered" && delivery.deliveredAt !== null) ?? null
      : null;
    const actionDeliveredAt = actionDelivery?.deliveredAt ?? published.createdAt;
    return {
      reviewedSubmission,
      publishedSubmission: published,
      reviewedHeadSha: capturedHead(parsed.data.evidence),
      reviewedTreeOid,
      actionDeliveredAt,
    };
  }

  /**
   * Single update path mapping an accepted post-review repair verdict into durable gate
   * provenance across moved-head adoption, changed publication trees, and repair refreshes.
   */
  private verifiedPostReviewRepairProvenance(
    prior: WorkflowInspectorGateState["postReviewRepair"],
    origin: { reviewedSubmissionId: string; reviewedHeadSha: string | null; reviewedTreeOid: string },
    verdict: Extract<PostReviewRepairVerdict, { kind: "accepted" }>,
    publishedTreeOid?: string,
  ): NonNullable<WorkflowInspectorGateState["postReviewRepair"]> {
    return {
      reviewedSubmissionId: prior?.reviewedSubmissionId ?? origin.reviewedSubmissionId,
      reviewedHeadSha: prior?.reviewedHeadSha ?? origin.reviewedHeadSha,
      reviewedTreeOid: prior?.reviewedTreeOid ?? origin.reviewedTreeOid,
      initialPushHeadSha: verdict.initialPushHeadSha,
      openingChanges: prior?.openingChanges ?? verdict.openingChanges,
      publishedTreeOid: publishedTreeOid ?? prior?.publishedTreeOid ?? verdict.headTreeOid,
      verifiedHeadSha: verdict.headSha,
      verifiedBaseRef: verdict.baseRefName,
      verifiedBaseSha: verdict.baseSha ?? prior?.verifiedBaseSha ?? null,
      verifiedAt: verdict.observedAt,
      ciChecks: verdict.ciChecks,
    };
  }

  private publicationVerifiedBaseSha(
    runId: string,
    publishedSubmission: WorkflowSubmission,
    prKey: string,
  ): string | null {
    const expectation = this.pullRequestWriting.completedPullRequestAction(publishedSubmission);
    if (expectation?.kind !== "pull_request") return null;
    if (expectation.verifiedBaseSha && FULL_SHA.test(expectation.verifiedBaseSha)) {
      return expectation.verifiedBaseSha;
    }
    if (!publishedSubmission.continuationNodeAttemptId) return null;
    const deliveryIds = new Set(
      this.store.listDeliveriesForAttempt(publishedSubmission.continuationNodeAttemptId).map((delivery) => delivery.id),
    );
    if (deliveryIds.size === 0) return null;
    const expectedHead = expectation.expectedHeadOid;
    const events = this.store.listEvents(runId);
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]!;
      if (event.kind !== "pull_request_repair_verified") continue;
      const payload = event.payload;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) continue;
      if (typeof payload.deliveryId === "string" && deliveryIds.has(payload.deliveryId)
        && typeof payload.headSha === "string" && payload.headSha === expectedHead
        && typeof payload.prKey === "string" && payload.prKey.toLowerCase() === prKey.toLowerCase()
        && typeof payload.baseSha === "string" && FULL_SHA.test(payload.baseSha)) {
        return payload.baseSha;
      }
    }
    return null;
  }

  /**
   * Reconcile posted local findings whose exact GitHub thread is confirmed resolved by fresh
   * GitHub proof so human-resolved threads do not block the final gate.
   */
  private reconcileHumanResolvedFromThreads(
    prKey: string,
    remoteThreads: readonly { rootCommentUrl?: string | null; fingerprint: string; isResolved: boolean }[] | null | undefined,
    openThreadCount: number | null,
    threadsVerified: boolean,
    now: number,
  ): void {
    if (!threadsVerified) return;
    const threadsByUrl = new Map<string, { rootCommentUrl?: string | null; fingerprint: string; isResolved: boolean }>();
    const threadsByFp = new Map<string, { rootCommentUrl?: string | null; fingerprint: string; isResolved: boolean }[]>();
    if (remoteThreads) {
      for (const thread of remoteThreads) {
        if (thread.rootCommentUrl) threadsByUrl.set(thread.rootCommentUrl, thread);
        const list = threadsByFp.get(thread.fingerprint) ?? [];
        list.push(thread);
        threadsByFp.set(thread.fingerprint, list);
      }
    }
    for (const row of loadInspectorComments(prKey)) {
      if (row.status === "resolved") continue;
      if (findingPublication(row).state !== "posted") continue;
      let resolvedOnGitHub = false;
      if (remoteThreads) {
        const byUrl = row.githubUrl ? threadsByUrl.get(row.githubUrl) : undefined;
        const fpThreads = threadsByFp.get(row.fingerprint);
        const matched = byUrl ?? (!row.githubUrl && fpThreads?.length === 1 ? fpThreads[0] : undefined);
        resolvedOnGitHub = matched?.isResolved === true;
      } else if (
        openThreadCount === 0
        && row.firstResolvedAt != null
        && (!row.witnessCommentUrl || !row.githubUrl || row.witnessCommentUrl === row.githubUrl)
      ) {
        resolvedOnGitHub = true;
      }
      if (!resolvedOnGitHub) continue;
      upsertInspectorComment({
        ...row,
        status: "resolved",
        resolutionPending: false,
        firstResolvedAt: row.firstResolvedAt ?? now,
        witnessCommentUrl: row.witnessCommentUrl ?? row.githubUrl ?? null,
        updatedAt: now,
      });
    }
  }

  /**
   * Reconcile any individual posted finding whose GitHub thread was resolved externally
   * (for both post-review repair heads and unchanged publication heads), leaving still-open
   * threads actionable and preserving the submission guard across async GitHub reads.
   */
  private async reconcileHumanResolvedFindingsForHead(input: {
    run: WorkflowRun;
    binding: WorkflowBinding;
    version: WorkflowVersion;
    submission: WorkflowSubmission;
    state: WorkflowInspectorGateState;
    ledger: InspectorPr;
    headSha: string;
    verified?: Extract<PostReviewRepairVerdict, { kind: "accepted" }> | null;
    now: number;
  }): Promise<boolean> {
    const { run, binding, version, submission, state, ledger, headSha, verified, now } = input;
    if (!state.prKey || !state.prUrl) return true;
    const open = loadInspectorComments(state.prKey).filter((row) => row.status !== "resolved");
    if (open.length === 0) return true;
    if (verified) {
      this.reconcileHumanResolvedFromThreads(
        state.prKey,
        verified.remoteThreads,
        verified.inspectorStatus.openThreadCount,
        verified.inspectorStatus.threadsVerified,
        now,
      );
      return true;
    }
    const hasCandidate = open.some((row) =>
      findingPublication(row).state === "posted" && row.firstResolvedAt != null);
    if (!hasCandidate) return true;
    if (state.postReviewRepair) {
      const check = await this.verifyGatePostReviewRepair({
        run, binding, version, submission, state, ledger,
        expectedHeadSha: headSha,
        expectedPublishedTreeOid: null,
      }).catch(() => null);
      if (this.store.latestSubmissionIdentity(run.id)?.id !== submission.id) return false;
      if (check?.verdict?.kind === "accepted") {
        this.reconcileHumanResolvedFromThreads(
          state.prKey,
          check.verdict.remoteThreads,
          check.verdict.inspectorStatus.openThreadCount,
          check.verdict.inspectorStatus.threadsVerified,
          now,
        );
      }
      return true;
    }
    const cwd = binding.sessionCwd ?? binding.sessionRepoRoot ?? ledger.cwd ?? ledger.repoRoot ?? null;
    if (this.options.readPostReviewRepairEvidence) {
      const remote = await this.options.readPostReviewRepairEvidence({
        cwd,
        prUrl: state.prUrl,
        expectedHeadSha: headSha,
        actionDeliveredAt: state.enteredAt,
      }).catch(() => null);
      if (this.store.latestSubmissionIdentity(run.id)?.id !== submission.id) return false;
      if (remote
        && remote.pr.key.toLowerCase() === state.prKey.toLowerCase()
        && remote.pr.state === "OPEN"
        && remote.pr.headSha === headSha
        && remote.remoteInspectorStatus?.threadsVerified) {
        this.reconcileHumanResolvedFromThreads(
          state.prKey,
          remote.remoteThreads,
          remote.remoteInspectorStatus.openThreadCount,
          true,
          now,
        );
      }
      return true;
    }
    const fresh = await readFreshInspectorThreadResolutions({
      cwd,
      prUrl: state.prUrl,
      expectedPrKey: state.prKey,
      expectedHeadSha: headSha,
    }).catch(() => null);
    if (this.store.latestSubmissionIdentity(run.id)?.id !== submission.id) return false;
    if (fresh) {
      this.reconcileHumanResolvedFromThreads(state.prKey, fresh.threads, fresh.openThreadCount, true, now);
    }
    return true;
  }

  private async holdInspectorGateForReviewedTreeChange(input: {
    run: WorkflowRun;
    binding: WorkflowBinding;
    version: WorkflowVersion;
    submission: WorkflowSubmission;
    state: WorkflowInspectorGateState;
    nextState: WorkflowInspectorGateState;
    ledger: InspectorPr;
    findingsHeadSha: string | null;
    now: number;
  }): Promise<void> {
    const { run, binding, version, submission, state, nextState, ledger, findingsHeadSha, now } = input;
    const heldState: WorkflowInspectorGateState = { ...nextState, waitReason: "reviewed_tree_changed" };
    delete heldState.postReviewRepair;
    let activeRun = run;
    if (run.status !== "waiting_for_session" || run.currentPhase !== "inspector_reviewed_tree_changed"
      || JSON.stringify(heldState) !== JSON.stringify(state)) {
      const changedRun = this.transitionInspectorGate(
        run, state, heldState, "waiting_for_session", "inspector_reviewed_tree_changed", null, null, now,
      );
      if (!changedRun) return;
      activeRun = changedRun;
    }
    if (state.prKey && findingsHeadSha && ledger.headSha === findingsHeadSha) {
      const stillCurrent = await this.reconcileHumanResolvedFindingsForHead({
        run: activeRun, binding, version, submission, state: heldState, ledger, headSha: findingsHeadSha, now,
      });
      if (!stillCurrent) return;
      const posted = loadInspectorComments(state.prKey).filter((row) =>
        row.status !== "resolved" && findingPublication(row).state === "posted");
      if (posted.length > 0) {
        await this.handleInspectorFindings(
          activeRun, submission, binding, version, heldState, ledger.round, posted, now,
        );
      }
    }
  }

  private async verifyGatePostReviewRepair(input: {
    run: WorkflowRun;
    binding: WorkflowBinding;
    version: WorkflowVersion;
    submission: WorkflowSubmission;
    state: WorkflowInspectorGateState;
    ledger: InspectorPr;
    verifiedPublication?: VerifiedPublication | null;
    expectedHeadSha: string;
    expectedPublishedTreeOid: string | null;
  }): Promise<{
    origin: NonNullable<ReturnType<WorkflowManager["postReviewOrigin"]>>;
    verdict: PostReviewRepairVerdict | null;
  } | null> {
    const { run, binding, version, submission, state, ledger, expectedHeadSha, expectedPublishedTreeOid } = input;
    if (version.completionPolicy.kind !== "inspector" || version.completionPolicy.onFindings !== "inspector_only") {
      return null;
    }
    if (!state.prKey || !state.prUrl) return null;
    const origin = this.postReviewOrigin(run, version, submission);
    if (!origin) return null;
    const checkout = this.pullRequestWriting.reviewedPublicationCheckout(binding, origin.reviewedSubmission);
    const expectedBase = checkout?.target.base ?? null;
    if (expectedBase?.kind === "unknown") return { origin, verdict: null };
    const checkoutPath = binding.sessionCwd ?? binding.sessionRepoRoot ?? ledger.cwd ?? ledger.repoRoot ?? null;
    const resolveOrigin = this.options.resolveGitHubOrigin ?? checkoutGitHubOrigin;
    const originRepo = checkoutPath ? await resolveOrigin(checkoutPath).catch(() => null) : null;
    const opening = this.verifiedOpening(origin.publishedSubmission, state.prKey);
    if (opening && (opening.acceptedContentTreeOid !== origin.reviewedTreeOid || opening.pullRequestUrl !== state.prUrl)) {
      return { origin, verdict: null };
    }
    const prior = state.postReviewRepair;
    const movedTo = prior?.verifiedBaseRef && prior.verifiedHeadSha === expectedHeadSha
      && prior.reviewedTreeOid === origin.reviewedTreeOid && prior.reviewedSubmissionId === origin.reviewedSubmission.id
      && (!expectedBase || expectedBase.kind === "default")
      ? mergedStackBase(ledger, prior.verifiedBaseRef, expectedHeadSha) : null;
    // The old review may still name the parent while Inspector is retrying on the default.
    const reviewedBase = ledger.headSha === expectedHeadSha
      && (!ledger.reviewedBaseRef || ledger.reviewedBaseRef === ledger.baseRefName) ? ledger.reviewedBaseSha ?? null : null;
    const verdict = await this.verifyPostReviewRepairProofForRun({
      runId: run.id,
      cwd: checkoutPath,
      prKey: state.prKey,
      prUrl: state.prUrl,
      expectedRepository: originRepo,
      expectedHeadSha,
      expectedBase: movedTo ? { kind: "default" } : expectedBase,
      expectedBaseRefName: movedTo ?? prior?.verifiedBaseRef ?? ledger.baseRefName ?? null,
      openingHeadSha: opening?.expectedHeadOid,
      openingChanges: opening?.openingChanges,
      expectedBaseSha: movedTo || opening ? reviewedBase : prior?.verifiedBaseSha
        ?? this.publicationVerifiedBaseSha(run.id, origin.publishedSubmission, state.prKey) ?? reviewedBase,
      expectedPublishedTreeOid,
      reviewedTreeOid: origin.reviewedTreeOid,
      actionDeliveredAt: origin.actionDeliveredAt,
      minimumObservedAt: state.enteredAt,
    });
    const publication = input.verifiedPublication;
    if (verdict?.kind === "rejected") {
      checkInspectorBaseChange(state, ledger, verdict.baseBranchMismatch, publication);
    } else if (verdict && movedTo && prior?.verifiedBaseRef) {
      const current = getInspectorPr(ledger.key);
      if (!current || current.state !== "open" || mergedStackBase(current, prior.verifiedBaseRef, expectedHeadSha) !== movedTo
        || !verdict.baseSha || (publication?.baseRefName && publication.baseRefName !== movedTo)
        || (publication?.baseSha && publication.baseSha !== verdict.baseSha)
        || (publication?.headTreeOid && publication.headTreeOid !== verdict.headTreeOid)) {
        return { origin, verdict: null };
      }
    }
    return { origin, verdict };
  }

  private async evaluateInspectorGate(
    runId: string,
    observation: InspectionUpdated | null,
    recoveryCheck?: PendingInspectorRecoveryCheck,
    waiver?: { prKey: string; head: string; requestId: string },
  ): Promise<void> {
    let run = this.store.getRun(runId);
    if (run?.currentPhase === WORKFLOW_OPERATOR_DECISION_REFRESH_PHASE) return;
    let state = run ? this.gateState(run) : null;
    if (recoveryCheck && !state?.grantObservation?.verifiedHeadSha) return;
    const tiedObservation = observation && state?.lastObservedAt != null
      && observation.prKey === state.prKey && observation.observedAt === state.lastObservedAt;
    if (!state?.grantObservation && state?.prKey && ((run?.status === "blocked" && run.currentPhase === "delivery_blocked")
        || tiedObservation)) {
      const prKey = state.prKey;
      const ledger = loadInspectorInspection(prKey);
      // A queued signal carries a historical ledger snapshot. Prefer the newer durable
      // remote observation (including ties), even after packet recovery has lifted the
      // block, so a queued signal cannot put the failed head or closed state back afterward.
      if (ledger?.observedState != null && ledger.observedAt !== null
          && ledger.observedAt >= state.enteredAt
          && (observation?.prKey !== state.prKey || observation.observedState === null
            || ledger.observedAt >= observation.observedAt)) {
        observation = {
          prKey: ledger.key, observedHeadSha: ledger.observedHeadSha,
          observedState: ledger.observedState, observedAt: ledger.observedAt, ledger,
        };
      } else if (observation && tiedObservation) {
        // Without current durable facts a conflicting tie cannot supersede the gate.
        // Same-head review/publication updates still proceed at the accepted timestamp.
        const signalledClosed = inspectorStateSaysClosed(observation.observedState)
          || observation.ledger.state === "closed";
        if ((observation.observedState !== null && observation.observedHeadSha !== state.observedHeadSha)
            || signalledClosed !== (state.waitReason === "pr_closed")) return;
      }
    }
    // Once a gate has observed a newer remote state, a queued older snapshot must not
    // change its head, reopen/close the PR, or supply review facts for an obsolete head.
    if (observation && !state?.grantObservation && state?.lastObservedAt != null
        && observation.prKey === state.prKey
        && observation.observedAt < state.lastObservedAt) return;
    if (run && state) {
      if (await this.recoverBlockedInspectorFeedback(run, state, observation)) return;
      run = this.store.getRun(runId);
      state = run ? this.gateState(run) : null;
    }
    // Recheck can ask about this block, but only the unsent-packet recovery above may lift it.
    if (run?.status === "blocked" && run.currentPhase === "delivery_blocked") return;
    const waitingForPrHandoff = run?.status === "waiting_for_session"
      && run.currentPhase === "pr_handoff";
    const waitingForMatchingHead = run?.status === "waiting_for_session"
      && ["inspector_head_mismatch", "inspector_working_tree_not_pushed",
        "inspector_reviewed_tree_changed"].includes(run.currentPhase);
    if (
      !run
      || !state
      || runIsTerminal(run)
      || (run.status === "waiting_for_session" && !waitingForPrHandoff && !waitingForMatchingHead)
    ) return;
    // The gate re-evaluates exactly the blocks a recheck is offered for, from one predicate, so
    // the dashboard cannot offer Recheck on a block this method would refuse to look at.
    if (
      run.status === "blocked"
      && !inspectorRecoveryCanRecheck({ status: run.status, phase: run.currentPhase })
    ) return;
    // A legacy record decodes as non-executable, and the gate is an execution path, so it
    // stops here rather than at each transition inside. Guarding once at the entry is the
    // point: this method advances the run through a dozen branches, and a per-branch fallback
    // is what let an unrecognised phase be laundered into a recognised one and REWRITTEN -
    // destroying the only evidence of what the older daemon left behind. The run stays
    // exactly as persisted, which is what makes it diagnosable.
    if (!workflowRunPhaseRecognized(run.currentPhase)) return;
    const binding = this.store.getBinding(run.bindingId);
    const version = this.store.getWorkflowVersionById(run.workflowVersionId);
    if (!binding || transferForNote(binding.noteKey) || version?.completionPolicy.kind !== "inspector") return;
    // Resolve prior submission identities before reading the current grant candidate. A
    // newer observation may commit while git is running, even under the per-run gate lock.
    const grantPriorHeads = state.grantObservation && state.prKey
      ? await this.priorInspectorHeads(run.id, binding.sessionRepoRoot || getInspectorPr(state.prKey)?.repoRoot)
      : null;
    let recoveryTipMatches: boolean | null = null;
    const recoveryHead = state.grantObservation?.verifiedHeadSha;
    if (recoveryHead && state.prKey) {
      const adopted = getInspectorPr(state.prKey);
      const stranded = this.store.latestSubmission(run.id);
      if (!adopted || !stranded) return;
      const receipt = this.store.inspectorRecoveryReceipt(run.id, stranded.id, recoveryHead);
      if (recoveryCheck && receipt?.requestId !== recoveryCheck.requestId) return;
      if (receipt && !recoveryCheck) {
        // This wakeup was queued before the receipt existed. Join the receipt's check.
        this.scheduleGateEvaluation(runId, observation);
        return;
      }
      recoveryTipMatches = await recheckInspectorRecoveryTip(adopted.url, recoveryHead, receipt?.branchActivity ?? null);
      if (transferForNote(binding.noteKey)) return;
      if (receipt && this.store.inspectorRecoveryReceipt(run.id, stranded.id, recoveryHead)?.requestId !== receipt.requestId) return;
      if (recoveryTipMatches === false) {
        this.blockRecoveredInspectorGrant(run, state, stranded);
        return;
      }
    }
    if (state.grantObservation) {
      // A local observation can also arrive during the final live read. Read the
      // ledger last and synchronously compare the gate when inserting the round.
      observation = grantedHeadObservation(state, recoveryCheck?.observation ?? observation);
      if (!observation) return;
    }
    let now = Date.now();
    // A closed-PR block moves on one thing only: the pull request seen open again. Until then
    // nothing else may rewrite it, so this runs before every other branch below.
    if (run.status === "blocked" && run.currentPhase === "inspector_pr_closed") {
      const reopened = this.reopenClosedInspectorGate(run, state, observation, now);
      if (!reopened) return;
      ({ run, state } = reopened);
    }
    let candidate = this.gateCandidate(binding, this.observedGateCandidate(binding), {
      gate: state, signalledAdoption: observation?.ledger,
    });
    let recoveredAdoption: InspectorPr | null = null;
    // A poll may already name the PR retained by the completed action. Its receipt can
    // recover that same adoption, even if the original session is gone.
    if (!state.prKey && (state.waitReason === "missing_pr" || state.waitReason === "unadopted_pr") && binding.state === "active") {
      const submission = this.store.latestSubmission(run.id);
      const publication = submission ? this.pullRequestWriting.completedPullRequestAction(submission) : null;
      const original = publication?.kind === "pull_request" ? getInspectorPr(publication.pullRequestKey) : null;
      if (submission && publication?.kind === "pull_request" && original?.repoRoot
        && (!candidate || candidate.key === original.key) && inspectorPrSeenOpen(original, null)) {
        const head = await this.completedPublicationHead(binding, submission, publication, original.repoRoot, original.observedHeadSha);
        const currentRun = this.store.getRunMetadata(runId);
        const currentBinding = this.store.getBinding(run.bindingId);
        if (currentRun?.status !== run.status || currentRun.currentPhase !== run.currentPhase
          || currentBinding?.updatedAt !== binding.updatedAt || transferForNote(binding.noteKey)
          || this.store.latestSubmissionIdentity(runId)?.id !== submission.id) return;
        now = Date.now();
        // The ledger may have advanced while Git was resolving the repository and head.
        const current = head ? getInspectorPr(publication.pullRequestKey) : null;
        if (current && current.repoRoot === original.repoRoot && current.url === publication.pullRequestUrl
          && inspectorPrSeenOpen(current, null) && current.observedAt !== null
          && current.mergedAt === null && current.observedHeadSha === head
          && (publication.branch === null || current.headRefName === publication.branch)) recoveredAdoption = current;
        candidate = this.gateCandidate(binding, this.observedGateCandidate(binding), {
          gate: state, signalledAdoption: observation?.ledger,
        }) ?? recoveredAdoption;
      }
    }

    if (state.prKey && candidate && candidate.key !== state.prKey) {
      this.transitionInspectorGate(
        run,
        state,
        { ...state, waitReason: "head_mismatch" },
        "blocked",
        "inspector_pr_switch_refused",
        "inspector_pr_switch_refused",
        { pinnedPrKey: state.prKey, candidatePrKey: candidate.key },
        now,
      );
      return;
    }
    if (!state.prKey) {
      if (!candidate) {
        this.transitionInspectorGate(
          run,
          state,
          { ...state, prUrl: null, waitReason: "missing_pr" },
          "waiting_for_pr",
          "inspector_missing_pr",
          null,
          null,
          now,
        );
        return;
      }
      // An unrelated session hint cannot pin a different PR, even if it also has a ledger row.
      const publicationKey = this.pendingPublicationKey(run.id);
      const adopted = !publicationKey || candidate.key === publicationKey ? getInspectorPr(candidate.key) : null;
      if (!adopted || (adopted.key !== recoveredAdoption?.key && !this.matchesUnpinnedGate(binding, state, adopted))) {
        this.transitionInspectorGate(
          run,
          state,
          { ...state, prUrl: candidate.url, waitReason: "unadopted_pr" },
          "waiting_for_pr",
          "inspector_unadopted_pr",
          null,
          null,
          now,
        );
        return;
      }
      const pinned = {
        ...state,
        prKey: adopted.key,
        prUrl: adopted.url,
        waitReason: "awaiting_fresh_observation" as const,
      };
      const updated = this.transitionInspectorGate(
        run,
        state,
        pinned,
        waitingForPrHandoff ? "waiting_for_session" : "waiting_for_inspector",
        waitingForPrHandoff ? "pr_handoff" : "inspector_awaiting_fresh_observation",
        "inspector_pr_pinned",
        { prKey: adopted.key, source: adopted.source },
        now,
      );
      if (!updated) return;
      run = updated;
      state = pinned;
      // A queued event may predate the durable read used for this recovery pin.
      if (recoveredAdoption?.key === state.prKey && observation?.prKey === state.prKey
        && (observation.observedAt !== recoveredAdoption.observedAt
          || observation.observedHeadSha !== recoveredAdoption.observedHeadSha
          || observation.observedState !== recoveredAdoption.observedState)) observation = null;
    }

    // Adoption proves the handoff opened a PR, but the agent may still be finishing that
    // turn. Keep the gate pinned and keep Shipping vetoed until the resumption observer sees
    // the session settled. It then compares repository evidence: changed work gets another
    // full workflow round, while an unchanged clean handoff advances without spending one.
    if (waitingForPrHandoff) return;

    const cfg = getInspectorConfig();
    if (!cfg.enabled) {
      this.transitionInspectorGate(
        run,
        state,
        { ...state, waitReason: "inspector_disabled" },
        "blocked",
        "inspector_disabled",
        null,
        null,
        now,
      );
      return;
    }

    if (state.grantObservation && run.status === "blocked" && run.currentPhase === "inspector_disabled") {
      const resumed = { ...state, waitReason: "findings" as const };
      const updated = this.transitionInspectorGate(run, state, resumed, "waiting_for_new_head",
        "inspector_findings", null, null, now);
      if (!updated) return;
      run = updated;
      state = resumed;
    }

    let ledger = observation?.prKey === state.prKey
      ? observation.ledger
      : getInspectorPr(state.prKey!);
    if (!ledger) {
      this.transitionInspectorGate(
        run,
        state,
        { ...state, prKey: null, targetHeadSha: null, waitReason: "unadopted_pr" },
        "waiting_for_pr",
        "inspector_unadopted_pr",
        "inspector_adoption_missing",
        { priorPrKey: state.prKey },
        now,
      );
      return;
    }
    if (
      observation
      && observation.prKey === state.prKey
      && observation.observedAt >= state.enteredAt
      && observation.observedState !== null
    ) {
      const observed = {
        ...state,
        lastObservedAt: observation.observedAt,
        observedHeadSha: observation.observedHeadSha,
        reviewPosture: observation.ledger.reviewPosture,
      };
      // Carried forward unchanged: a fresh observation records what the gate saw and leaves
      // the run where it is. Re-asked here rather than relying on the entry guard because
      // `run` is reassigned by earlier transitions - and asked as a REFUSAL, never a
      // fallback, so an unrecognised phase is left exactly as persisted.
      const carried = run.currentPhase;
      if (!workflowRunPhaseRecognized(carried)) return;
      const updated = this.transitionInspectorGate(
        run,
        state,
        observed,
        run.status,
        carried,
        null,
        null,
        now,
      );
      if (!updated) return;
      run = updated;
      state = observed;
    }
    if (state.lastObservedAt === null || state.lastObservedAt < state.enteredAt || !state.observedHeadSha) {
      // No fresh observation can come from a row the sweep retired as finished, so waiting for
      // one would wait forever. Hold the run in the same conservative closed-PR block a fresh
      // closed or merged read produces: it never passes the gate, waives a review or clears a
      // finding, and it lifts only when the pull request is seen open again - which a Recheck
      // asks GitHub about directly. The current row is read here rather than a queued signal's
      // snapshot, so a row a re-read has since un-retired is never treated as closed.
      const retired = getInspectorPr(state.prKey!);
      if (retired && inspectorPrRetiredClosed(retired, state)) {
        if (await this.trySupersedeOnGateClose(run, state, observation, now)) return;
        // When the finish was recorded: GitHub's closed or merged read, else Shipping's merge.
        const closedAt = inspectorStateSaysClosed(retired.observedState) ? retired.observedAt : retired.mergedAt;
        this.transitionInspectorGate(
          run,
          state,
          { ...state, waitReason: "pr_closed" },
          "blocked",
          "inspector_pr_closed",
          "inspector_pr_closed",
          {
            prKey: state.prKey,
            source: "retired_ledger",
            observedState: retired.observedState,
            observedHeadSha: retired.observedHeadSha,
            closedAt,
            closedBeforeGateEntry: closedAt !== null && closedAt < state.enteredAt,
          },
          now,
        );
        return;
      }
      // A run waiting on the session's repair push keeps waiting for it in its own status.
      // Restart recovery deliberately leaves it in `waiting_for_new_head` with no observation;
      // demoting it here on a signal that observed nothing would route the repair push it is
      // waiting for through the full-workflow head check, which refuses it as a mismatch.
      if (run.status === "waiting_for_new_head") return;
      this.transitionInspectorGate(
        run,
        state,
        { ...state, waitReason: "awaiting_fresh_observation" },
        "waiting_for_inspector",
        "inspector_awaiting_fresh_observation",
        null,
        null,
        now,
      );
      return;
    }
    // Closed means GitHub SAID closed or merged: the ledger retired the row on such a read, or
    // this signal carries one. A null state is a signal that observed nothing - a failed or
    // rate-limited read, a settings save, an adoption - and it used to land here as closed,
    // because `null !== "OPEN"`. That blocked open pull requests with no way back.
    if (
      ledger.state === "closed"
      || (observation?.prKey === state.prKey && inspectorStateSaysClosed(observation.observedState))
    ) {
      if (await this.trySupersedeOnGateClose(run, state, observation, now)) return;
      this.transitionInspectorGate(
        run,
        state,
        { ...state, waitReason: "pr_closed" },
        "blocked",
        "inspector_pr_closed",
        "inspector_pr_closed",
        { prKey: state.prKey },
        now,
      );
      return;
    }

    let submission = this.store.latestSubmission(run.id);
    if (!submission) return;
    let verifiedPublication: VerifiedPublication | null = null;
    const baseAtReadback = ledger.baseRefName ?? null;
    const showReviewFailure = (gateRun: WorkflowRun, gate: WorkflowInspectorGateState, inspection: InspectorPr) => {
      if (!gate.targetHeadSha || inspection.lastAttemptSha !== gate.targetHeadSha || !inspection.lastError) return false;
      if (inspection.lastFailKind === "too-large") {
        this.transitionInspectorGate(gateRun, gate, { ...gate, waitReason: "review_too_large" },
          "blocked", "inspector_review_too_large", null, null, now);
        return true;
      }
      const backedOff = inspection.nextAttemptAt !== null && inspection.nextAttemptAt > now;
      this.transitionInspectorGate(gateRun, gate,
        { ...gate, reviewPosture: inspection.reviewPosture, waitReason: backedOff ? "review_backoff" : "review_error" },
        "waiting_for_inspector", backedOff ? "inspector_review_backoff" : "inspector_review_error", null, null, now);
      return true;
    };
    const waitForReadback = (gateRun: WorkflowRun, gateState: WorkflowInspectorGateState, problem: string) => {
      const waitingForRepair = gateRun.status === "waiting_for_new_head";
      if (!waitingForRepair && ledger && showReviewFailure(gateRun, gateState, ledger)) return;
      const waiting = !waitingForRepair && (gateState.waitReason === "review_backoff" || gateState.waitReason === "review_error")
        ? { ...gateState, waitReason: "awaiting_fresh_observation" as const } : gateState;
      this.transitionInspectorGate(gateRun, gateState, waiting,
        waitingForRepair ? "waiting_for_new_head" : "waiting_for_inspector",
        waitingForRepair ? "inspector_findings" : "inspector_awaiting_fresh_observation",
        "pull_request_readback_unverified", { error: problem }, Date.now());
    };
    if (state.observedHeadSha && state.prUrl) {
      let problem: string | null;
      try {
        const reviewed = submission.mode === "inspector_only"
          ? this.store.listSubmissions(run.id).findLast(item => item.mode === "full_workflow")
          : submission;
        const publication = reviewed ? this.pullRequestWriting.reviewed(run, binding, reviewed) : null;
        const checkout = reviewed ? this.pullRequestWriting.reviewedPublicationCheckout(binding, reviewed) : null;
        const base = checkout?.target.base;
        if (base?.kind === "unknown") {
          problem = "Confirm the intended pull request base before publishing.";
        } else if (reviewed && publication?.kind === "reviewed") {
          const readback = await this.pullRequestWriting.readback(binding, reviewed, publication.scope, state.prUrl, state.observedHeadSha);
          if (readback.kind === "verified") {
            verifiedPublication = readback;
            problem = null;
          } else {
            if (readback.kind === "failed") checkInspectorBaseChange(state, ledger, readback.baseBranchMismatch);
            problem = readback.detail;
          }
        } else {
          problem = base && (base.kind === "branch" || checkout?.selection.kind === "stacked")
            && !publicationBaseMatches(base, ledger.baseRefName, ledger.observedDefaultBranch)
            ? "GitHub could not confirm the reviewed pull request base." : null;
        }
      } catch (error) {
        if (error instanceof ReviewedPullRequestBaseChanged) {
          if (this.store.latestSubmissionIdentity(run.id)?.id === submission.id
            && JSON.stringify(this.gateState(this.store.getRun(run.id) ?? run)) === JSON.stringify(state)) {
            this.blockInspectorForBaseReview(run.id, submission.id, error, Date.now());
          }
          return;
        }
        problem = String(error);
      }
      if (this.store.latestSubmissionIdentity(run.id)?.id !== submission.id) return;
      if (problem) {
        waitForReadback(run, state, problem);
        return;
      }
    }
    // A recovered binding may predate repository capture. The pinned adopted PR is
    // durable repository provenance; never fall back to an unrelated session's cwd.
    const repositoryRoot = binding.sessionRepoRoot || ledger.repoRoot;
    // The local path: the pushed head is the content a passed Local Inspector review read, so
    // there is nothing for the GitHub Inspector to add. A run already repairing GitHub
    // findings stays on the GitHub path it is on. No match - a different tree or base, a
    // skipped stage, a version without one - falls through to today's checks unchanged, so a
    // different head keeps its `head_mismatch` wait and every other head its GitHub review.
    if (run.status !== "waiting_for_new_head" && state.observedHeadSha && !state.postReviewRepair) {
      const local = await this.matchLocalReview(run, version,
        { headSha: state.observedHeadSha, baseRefName: ledger.baseRefName ?? null }, repositoryRoot);
      if (local) {
        // The tree lookup awaited git. A newer observation committed meanwhile does not change
        // the gate state the completion compares, so read the durable observation again, as the
        // GitHub path does before its own verdict: a moved head or a closed pull request is
        // evaluated afresh rather than completed under the head the lookup started with.
        const current = loadInspectorInspection(state.prKey!);
        if (!current || current.state === "closed") return;
        // The match was made against this base. A pull request retargeted during the lookup is
        // a different diff even with the same head, so it is evaluated again on its new base.
        if ((current.baseRefName ?? null) !== (ledger.baseRefName ?? null)) {
          this.scheduleGateEvaluation(run.id, null);
          return;
        }
        if (current.observedAt !== null && current.observedAt >= (state.lastObservedAt ?? state.enteredAt)) {
          if (current.observedState === null) return;
          if (current.observedHeadSha !== state.observedHeadSha || inspectorStateSaysClosed(current.observedState)) {
            this.scheduleGateEvaluation(run.id, {
              prKey: current.key, observedHeadSha: current.observedHeadSha,
              observedAt: current.observedAt, observedState: current.observedState, ledger: current,
            });
            return;
          }
        }
        this.transitionInspectorGate(
          run,
          state,
          { ...state, targetHeadSha: local.headSha, waitReason: null, findingFingerprints: [], localReview: local },
          "completed",
          "complete",
          "inspector_gate_clean",
          { prKey: state.prKey, targetHeadSha: local.headSha, reviewPosture: state.reviewPosture,
            path: "local", submissionId: local.submissionId, treeOid: local.treeOid },
          now,
        );
        return;
      }
    }
    let verifiedPostReviewRepair: Extract<PostReviewRepairVerdict, { kind: "accepted" }> | null = null;
    if (run.status === "waiting_for_new_head") {
      const newHead = state.observedHeadSha;
      if (recoveryHead && recoveryHead !== newHead) {
        this.blockRecoveredInspectorGrant(run, state, submission);
        return;
      }
      if (recoveryHead && recoveryTipMatches === null) return;
      const priorHeads = grantPriorHeads ?? await this.priorInspectorHeads(run.id, repositoryRoot);
      if (!state.failedHeadSha) {
        this.transitionInspectorGate(
          run,
          state,
          { ...state, waitReason: "head_mismatch" },
          "blocked",
          "inspector_gate_context_invalid",
          null,
          { failedHeadSha: state.failedHeadSha, observedHeadSha: newHead },
          now,
        );
        return;
      }
      if (newHead === state.failedHeadSha) {
        if (ledger.headSha !== newHead) return;
        const stillCurrent = await this.reconcileHumanResolvedFindingsForHead({
          run, binding, version, submission, state, ledger, headSha: newHead, now,
        });
        if (!stillCurrent) return;
        // Inspector or a human can resolve a finding without another push. Its current
        // review and publication prove that conclusion; do not require an empty commit.
        if (loadInspectorComments(state.prKey!).some((row) => row.status !== "resolved")
          || (ledger.reviewPosture === "live" && ledger.cleanReviewHeadSha !== newHead)) return;
        // Re-read: the Git reads above yield, so an intent applied meanwhile is not in `run`.
        const current = this.store.getRun(run.id) ?? run;
        if (this.adoptionAwaitsFullReview(current)) {
          await this.restartFullForAdoptedIntent(current, binding, submission, newHead, now);
          return;
        }
      } else {
        if (priorHeads.has(newHead)) return;
        // Re-read: the Git reads above yield, so an intent applied meanwhile is not in `run`.
        let current = this.store.getRun(run.id) ?? run;
        if (this.adoptionAwaitsFullReview(current)) {
          await this.restartFullForAdoptedIntent(current, binding, submission, newHead, now);
          return;
        }
        let nextRepairProvenance = state.postReviewRepair;
        if (
          (state.postReviewRepair || (state.prKey && this.verifiedOpening(submission, state.prKey)))
          && version.completionPolicy.onFindings === "inspector_only"
          && !workflowInspectorGateNeedsFreshReview(state)
          && state.prKey && state.prUrl && newHead
        ) {
          let check: Awaited<ReturnType<WorkflowManager["verifyGatePostReviewRepair"]>>;
          try {
            check = await this.verifyGatePostReviewRepair({
              run, binding, version, submission, state, ledger, verifiedPublication,
              expectedHeadSha: newHead,
              expectedPublishedTreeOid: null,
            });
          } catch (error) {
            if (error instanceof ReviewedPullRequestBaseChanged) {
              if (this.store.latestSubmissionIdentity(run.id)?.id === submission.id
                && JSON.stringify(this.gateState(this.store.getRun(run.id) ?? run)) === JSON.stringify(state)) {
                this.blockInspectorForBaseReview(run.id, submission.id, error, Date.now());
              }
              return;
            }
            check = null;
          }
          if (this.store.latestSubmissionIdentity(run.id)?.id !== submission.id) return;
          current = this.store.getRun(run.id) ?? run;
          if (this.adoptionAwaitsFullReview(current)) {
            await this.restartFullForAdoptedIntent(current, binding, submission, newHead, now);
            return;
          }
          if (!check?.verdict) {
            waitForReadback(run, state, "Fresh proof of the repaired pull request head could not be verified.");
            return;
          }
          if (check.verdict.kind === "rejected") {
            if (check.verdict.reason === "unexplained_edit" || check.verdict.reason === "unproven_initial_match") {
              const observedTree = (repositoryRoot
                ? await (this.options.resolveCommitTree ?? resolveCommitTree)(repositoryRoot, newHead).catch(() => null)
                : null) ?? state.postReviewRepair?.publishedTreeOid ?? check.origin.reviewedTreeOid;
              await this.holdInspectorGateForReviewedTreeChange({
                run, binding, version, submission, state, ledger,
                findingsHeadSha: newHead,
                now,
                nextState: {
                  ...state,
                  targetHeadSha: newHead,
                  reviewedContent: {
                    submissionId: check.origin.reviewedSubmission.id,
                    headSha: check.origin.reviewedHeadSha,
                    treeOid: check.origin.reviewedTreeOid,
                    publishedTreeOid: observedTree,
                  },
                },
              });
              return;
            }
            waitForReadback(run, state, check.verdict.detail);
            return;
          }
          verifiedPostReviewRepair = check.verdict;
          nextRepairProvenance = this.verifiedPostReviewRepairProvenance(
            state.postReviewRepair,
            {
              reviewedSubmissionId: check.origin.reviewedSubmission.id,
              reviewedHeadSha: check.origin.reviewedHeadSha,
              reviewedTreeOid: check.origin.reviewedTreeOid,
            },
            check.verdict,
          );
        }
        if (submission.round > run.maxRepairRounds) {
          this.transitionInspectorGate(
            run,
            state,
            { ...state, waitReason: "findings" },
            "blocked",
            "round_limit",
            "inspector_round_limit",
            { maxRepairRounds: run.maxRepairRounds },
            now,
          );
          return;
        }
        const nextState: WorkflowInspectorGateState = {
          ...state,
          targetHeadSha: newHead,
          reviewPosture: ledger.reviewPosture,
          waitReason: "review_pending",
          ...(nextRepairProvenance ? { postReviewRepair: nextRepairProvenance } : {}),
        };
        delete nextState.grantObservation;
        const created = this.store.createInspectorOnlySubmission({
          id: randomUUID(),
          runId: run.id,
          triggerKey: inspectorRepairTriggerKey(run.id, newHead),
          newHeadSha: newHead,
          failedHeadSha: state.failedHeadSha,
          priorFindingFingerprints: state.findingFingerprints,
          bypassReason: "Published GitHub Inspector-only findings policy",
          expectedState: state,
          state: nextState,
          expectedAdoptionSequence: current.intentAdoption?.sequence ?? null,
          now,
        });
        if (!created) return;
        run = created.run;
        submission = created.submission;
        state = nextState;
        this.publishRun(run.id);
      }
    }

    let fullContext = submission.mode === "full_workflow"
      ? WorkflowContextSnapshotSchema.safeParse(submission.context)
      : null;
    if (fullContext && !fullContext.success) {
      this.transitionInspectorGate(
        run,
        state,
        { ...state, waitReason: "head_mismatch" },
        "blocked",
        "inspector_gate_context_invalid",
        null,
        null,
        now,
      );
      return;
    }
    if (fullContext?.success && workflowHasUnpublishedChanges(fullContext.data.evidence)) {
      this.transitionInspectorGate(
        run,
        state,
        { ...state, waitReason: "working_tree_not_pushed" },
        "waiting_for_session",
        "inspector_working_tree_not_pushed",
        null,
        null,
        now,
      );
      return;
    }
    const submissionHead = submission.prHeadSha
      ?? (fullContext?.success ? capturedHead(fullContext.data.evidence) : null);
    const shippingOnlyContinuation = submission.refinementReason === "session_action"
      && submission.continuationNodeId !== null
      && sessionActionContinuationReachesOnlyEnd(version.graph, submission.continuationNodeId);
    const publication = shippingOnlyContinuation ? this.pullRequestWriting.completedPullRequestAction(submission) : null;
    // The verified commit can be absent from this checkout. Its exact GitHub tree still
    // has to match both the continuation and the parent review before the gate pins it.
    const remotePublication = verifiedPublication && verifiedPublication.headOid !== submissionHead
      && FULL_OBJECT_ID.test(verifiedPublication.headOid)
      && verifiedPublication.headOid === state.observedHeadSha && publication?.kind === "pull_request"
      && publication.pullRequestKey === state.prKey && publication.expectedHeadOid === verifiedPublication.headOid
      && verifiedPublication.headTreeOid && verifiedPublication.headTreeOid === publication.acceptedContentTreeOid
      ? verifiedPublication : null;
    let submittedHead = remotePublication?.headOid ?? (submissionHead && repositoryRoot
      ? await (this.options.resolveCommit ?? resolveCapturedCommit)(repositoryRoot, submissionHead).catch(() => null)
      : null);
    if (submission.mode === "inspector_only" && state.prKey) {
      // A new round is already immutable here. If the PR moved during rev-parse,
      // its normal mismatch/closed guard must see that observation before any clean verdict.
      const current = loadInspectorInspection(state.prKey);
      if (!current) return;
      if (current.observedAt !== null && current.observedAt >= (state.lastObservedAt ?? state.enteredAt)) {
        if (current.observedState === null) return;
        if (current.observedHeadSha !== state.observedHeadSha || inspectorStateSaysClosed(current.observedState)) {
          this.scheduleGateEvaluation(run.id, {
            prKey: current.key, observedHeadSha: current.observedHeadSha,
            observedAt: current.observedAt, observedState: current.observedState, ledger: current,
          });
          return;
        }
      }
      ledger = current;
      if (ledger.state === "closed") return;
    }
    if (!submittedHead) {
      this.transitionInspectorGate(
        run,
        state,
        { ...state, waitReason: "head_mismatch" },
        "blocked",
        "inspector_gate_context_invalid",
        null,
        null,
        now,
      );
      return;
    }
    const observedHead = state.observedHeadSha;
    if (
      observedHead
      && observedHead !== submittedHead
      && version.completionPolicy.onFindings === "inspector_only"
      && !workflowInspectorGateNeedsFreshReview(state)
      && state.prKey && state.prUrl
    ) {
      const priorHeads = grantPriorHeads ?? await this.priorInspectorHeads(run.id, repositoryRoot);
      const currentRun = this.store.getRun(run.id) ?? run;
      if (!priorHeads.has(observedHead) && !this.adoptionAwaitsFullReview(currentRun)) {
        let check: Awaited<ReturnType<WorkflowManager["verifyGatePostReviewRepair"]>>;
        try {
          check = await this.verifyGatePostReviewRepair({
            run, binding, version, submission, state, ledger, verifiedPublication,
            expectedHeadSha: observedHead,
            expectedPublishedTreeOid: null,
          });
        } catch (error) {
          if (error instanceof ReviewedPullRequestBaseChanged) {
            if (this.store.latestSubmissionIdentity(run.id)?.id === submission.id
              && JSON.stringify(this.gateState(this.store.getRun(run.id) ?? run)) === JSON.stringify(state)) {
              this.blockInspectorForBaseReview(run.id, submission.id, error, Date.now());
            }
            return;
          }
          check = null;
        }
        if (this.store.latestSubmissionIdentity(run.id)?.id !== submission.id) return;
        const latestRun = this.store.getRun(run.id) ?? run;
        if (this.adoptionAwaitsFullReview(latestRun)) {
          await this.restartFullForAdoptedIntent(latestRun, binding, submission, observedHead, now);
          return;
        }
        if (check?.verdict?.kind === "accepted") {
          if (submission.round > run.maxRepairRounds) {
            this.transitionInspectorGate(
              run,
              state,
              { ...state, waitReason: "findings" },
              "blocked",
              "round_limit",
              "inspector_round_limit",
              { maxRepairRounds: run.maxRepairRounds },
              now,
            );
            return;
          }
          const publishedTreeOid = state.postReviewRepair?.publishedTreeOid ?? check.origin.reviewedTreeOid;
          const nextState: WorkflowInspectorGateState = {
            ...state,
            targetHeadSha: observedHead,
            failedHeadSha: submittedHead,
            reviewPosture: ledger.reviewPosture,
            waitReason: "review_pending",
            postReviewRepair: this.verifiedPostReviewRepairProvenance(
              state.postReviewRepair,
              {
                reviewedSubmissionId: check.origin.reviewedSubmission.id,
                reviewedHeadSha: check.origin.reviewedHeadSha,
                reviewedTreeOid: check.origin.reviewedTreeOid,
              },
              check.verdict,
              publishedTreeOid,
            ),
          };
          delete nextState.grantObservation;
          delete nextState.reviewedContent;
          const created = this.store.createInspectorOnlySubmission({
            id: randomUUID(),
            runId: run.id,
            triggerKey: inspectorRepairTriggerKey(run.id, observedHead),
            newHeadSha: observedHead,
            failedHeadSha: submittedHead,
            priorFindingFingerprints: state.findingFingerprints,
            bypassReason: check.verdict.repairChain.length
              ? "Attributable post-review CI or GitHub Inspector repair"
              : "GitHub Inspector review of changes after verified publication",
            expectedState: state,
            state: nextState,
            // Accepted proof clears the old head's size block only. The store
            // also matches expectedState before pinning the new review.
            allowedStatuses: latestRun.status === "blocked" && latestRun.currentPhase === "inspector_review_too_large"
              && state.waitReason === "review_too_large"
              ? ["blocked"]
              : ["waiting_for_inspector", "waiting_for_session", "waiting_for_new_head"],
            expectedAdoptionSequence: latestRun.intentAdoption?.sequence ?? null,
            now,
          });
          if (!created) return;
          run = created.run;
          submission = created.submission;
          fullContext = null;
          state = nextState;
          submittedHead = observedHead;
          verifiedPostReviewRepair = check.verdict;
          this.publishRun(run.id);
        } else if (check?.verdict?.reason === "stale_or_missing_proof"
          || (check && this.verifiedOpening(check.origin.publishedSubmission, state.prKey))) {
          waitForReadback(run, state, check?.verdict?.detail ?? "Fresh proof of the current pull request head is unavailable.");
          return;
        } else if (check?.verdict?.kind === "rejected"
          && (check.verdict.reason === "unexplained_edit" || check.verdict.reason === "unproven_initial_match")) {
          const observedTree = (repositoryRoot
            ? await (this.options.resolveCommitTree ?? resolveCommitTree)(repositoryRoot, observedHead).catch(() => null)
            : null) ?? state.postReviewRepair?.publishedTreeOid ?? check.origin.reviewedTreeOid;
          await this.holdInspectorGateForReviewedTreeChange({
            run, binding, version, submission, state, ledger,
            findingsHeadSha: observedHead,
            now,
            nextState: {
              ...state,
              targetHeadSha: observedHead,
              reviewedContent: {
                submissionId: check.origin.reviewedSubmission.id,
                headSha: check.origin.reviewedHeadSha,
                treeOid: check.origin.reviewedTreeOid,
                publishedTreeOid: observedTree,
              },
            },
          });
          return;
        }
      }
    }
    if (state.observedHeadSha !== submittedHead) {
      if (workflowInspectorGateNeedsFreshReview(state)) {
        await this.holdInspectorGateForReviewedTreeChange({
          run, binding, version, submission, state,
          nextState: observedHead ? { ...state, targetHeadSha: observedHead } : state,
          ledger,
          findingsHeadSha: observedHead,
          now,
        });
        return;
      }
      this.transitionInspectorGate(
        run,
        state,
        { ...state, waitReason: "head_mismatch" },
        submission.mode === "full_workflow" ? "waiting_for_session" : "blocked",
        "inspector_head_mismatch",
        null,
        null,
        now,
      );
      return;
    }
    // Compare the complete published commit tree. A checkout can resolve it locally,
    // or GitHub read-back can supply the exact tree of a verified remote commit.
    if (fullContext?.success && (repositoryRoot || remotePublication)
      && (fullContext.data.evidence.publication || shippingOnlyContinuation)) {
      const publishedTree = remotePublication?.headTreeOid ?? (repositoryRoot ? await (this.options.resolveCommitTree ?? resolveCommitTree)(
        repositoryRoot, submittedHead,
      ).catch(() => null) : null);
      // A shipping-only continuation has captured the author's packaging result, not a
      // new semantic review. Keep the parent's accepted content as a second obligation,
      // including children captured before publication proofs existed.
      const parent = shippingOnlyContinuation && submission.parentSubmissionId
        ? this.store.getSubmission(submission.parentSubmissionId) : null;
      const accepted = parent ? WorkflowContextSnapshotSchema.safeParse(parent.context) : null;
      const acceptedTree = accepted?.success
        ? workflowPublicationTree(accepted.data.evidence) : null;
      // A later push may restore the reviewed tree. Keep the original disclosure
      // and verify the current head through the same Inspector path in that case.
      if (publishedTree && publishedTree === workflowPublicationTree(fullContext.data.evidence)
        && shippingOnlyContinuation && parent && accepted?.success && acceptedTree
        && (publishedTree !== acceptedTree || (publication?.kind === "pull_request" && publication.openingChanges))) {
        let acceptedRepair: Extract<PostReviewRepairVerdict, { kind: "accepted" }> | null = null;
        let rejectedRepair: Extract<PostReviewRepairVerdict, { kind: "rejected" }> | null = null;
        if (version.completionPolicy.onFindings === "inspector_only" && state.prKey && state.prUrl) {
          let check: Awaited<ReturnType<WorkflowManager["verifyGatePostReviewRepair"]>>;
          try {
            check = await this.verifyGatePostReviewRepair({
              run, binding, version, submission, state, ledger, verifiedPublication,
              expectedHeadSha: submittedHead,
              expectedPublishedTreeOid: publishedTree,
            });
          } catch (error) {
            if (error instanceof ReviewedPullRequestBaseChanged) {
              if (this.store.latestSubmissionIdentity(run.id)?.id === submission.id
                && JSON.stringify(this.gateState(this.store.getRun(run.id) ?? run)) === JSON.stringify(state)) {
                this.blockInspectorForBaseReview(run.id, submission.id, error, Date.now());
              }
              return;
            }
            check = null;
          }
          if (this.store.latestSubmissionIdentity(run.id)?.id !== submission.id) return;
          if (check?.verdict?.kind === "accepted") acceptedRepair = check.verdict;
          else if (check?.verdict?.kind === "rejected") rejectedRepair = check.verdict;
        }
        if (acceptedRepair) {
          const repairedState: WorkflowInspectorGateState = {
            ...state,
            targetHeadSha: submittedHead,
            waitReason: state.waitReason === "reviewed_tree_changed" || !state.targetHeadSha
              ? "review_pending" : state.waitReason,
            postReviewRepair: this.verifiedPostReviewRepairProvenance(
              state.postReviewRepair,
              {
                reviewedSubmissionId: parent.id,
                reviewedHeadSha: capturedHead(accepted.data.evidence),
                reviewedTreeOid: acceptedTree,
              },
              acceptedRepair,
              publishedTree,
            ),
          };
          delete repairedState.reviewedContent;
          const needsPinEvent = !state.targetHeadSha;
          if (JSON.stringify(repairedState) !== JSON.stringify(state) || run.status !== "waiting_for_inspector") {
            const updated = this.transitionInspectorGate(
              run,
              state,
              repairedState,
              "waiting_for_inspector",
              "inspector_review",
              needsPinEvent ? "inspector_head_pinned" : null,
              needsPinEvent ? { prKey: state.prKey, targetHeadSha: submittedHead } : null,
              now,
            );
            if (!updated) return;
            run = updated;
            state = repairedState;
          }
          verifiedPostReviewRepair = acceptedRepair;
        } else if (
          ((state.postReviewRepair || (version.completionPolicy.onFindings === "inspector_only" && state.prKey && this.verifiedOpening(submission, state.prKey)))
            && (!rejectedRepair || rejectedRepair.reason === "stale_or_missing_proof"))
          || (rejectedRepair && (rejectedRepair.reason === "base_changed"
            || rejectedRepair.reason === "head_changed"
            || rejectedRepair.reason === "pr_not_open"
            || rejectedRepair.reason === "wrong_pr"))
        ) {
          waitForReadback(
            run,
            state,
            rejectedRepair?.detail ?? "Fresh proof of the repaired pull request head could not be verified.",
          );
          return;
        } else {
          // Publication and completed Inspector review identify the same current head.
          // Deliver its posted findings even though the earlier Persona review cannot approve it.
          // Retain the review obligation through delivery, recovery and the next submission.
          await this.holdInspectorGateForReviewedTreeChange({
            run, binding, version, submission, state, ledger,
            findingsHeadSha: submittedHead,
            now,
            nextState: {
              ...state,
              targetHeadSha: submittedHead,
              reviewedContent: {
                submissionId: parent.id,
                headSha: capturedHead(accepted.data.evidence),
                treeOid: acceptedTree,
                publishedTreeOid: publishedTree,
              },
            },
          });
          return;
        }
      }
      if (!publishedTree || publishedTree !== workflowPublicationTree(fullContext.data.evidence)
        || (shippingOnlyContinuation && publishedTree !== acceptedTree && !verifiedPostReviewRepair)) {
        this.transitionInspectorGate(run, state, { ...state, waitReason: "working_tree_not_pushed" },
          "waiting_for_session", "inspector_working_tree_not_pushed", null, null, now);
        return;
      }
    }
    if (state.targetHeadSha && state.targetHeadSha !== state.observedHeadSha) {
      this.transitionInspectorGate(
        run,
        state,
        { ...state, waitReason: "head_mismatch" },
        submission.mode === "full_workflow" ? "waiting_for_session" : "blocked",
        "inspector_head_mismatch",
        null,
        null,
        now,
      );
      return;
    }
    if (!state.targetHeadSha) {
      const pinned = { ...state, targetHeadSha: submittedHead, waitReason: "review_pending" as const };
      const updated = this.transitionInspectorGate(
        run,
        state,
        pinned,
        "waiting_for_inspector",
        "inspector_review",
        "inspector_head_pinned",
        { prKey: state.prKey, targetHeadSha: submittedHead },
        now,
      );
      if (!updated) return;
      run = updated;
      state = pinned;
    }

    if (submission.mode === "inspector_only" && workflowInspectorGateNeedsFreshReview(state)) {
      await this.holdInspectorGateForReviewedTreeChange({
        run, binding, version, submission, state, nextState: state, ledger,
        findingsHeadSha: state.targetHeadSha,
        now,
      });
      return;
    }

    if (state.postReviewRepair && !verifiedPostReviewRepair && state.prKey && state.prUrl && state.targetHeadSha
      && (waiver || !(submission.mode === "inspector_only" && ledger.headSha !== state.targetHeadSha))) {
      let check: Awaited<ReturnType<WorkflowManager["verifyGatePostReviewRepair"]>>;
      try {
        check = await this.verifyGatePostReviewRepair({
          run, binding, version, submission, state, ledger, verifiedPublication,
          expectedHeadSha: state.targetHeadSha,
          expectedPublishedTreeOid: null,
        });
      } catch (error) {
        if (error instanceof ReviewedPullRequestBaseChanged) {
          if (this.store.latestSubmissionIdentity(run.id)?.id === submission.id
            && JSON.stringify(this.gateState(this.store.getRun(run.id) ?? run)) === JSON.stringify(state)) {
            this.blockInspectorForBaseReview(run.id, submission.id, error, Date.now());
          }
          return;
        }
        check = null;
      }
      if (this.store.latestSubmissionIdentity(run.id)?.id !== submission.id) return;
      if (!check?.verdict) {
        waitForReadback(run, state, "Fresh proof of the repaired pull request head could not be verified.");
        return;
      }
      if (check.verdict.kind === "rejected") {
        if (check.verdict.reason === "unexplained_edit" || check.verdict.reason === "unproven_initial_match") {
          const prior = state.postReviewRepair;
          const currentTree = (repositoryRoot
            ? await (this.options.resolveCommitTree ?? resolveCommitTree)(repositoryRoot, state.targetHeadSha).catch(() => null)
            : null) ?? prior.publishedTreeOid;
          await this.holdInspectorGateForReviewedTreeChange({
            run, binding, version, submission, state, ledger,
            findingsHeadSha: state.targetHeadSha,
            now,
            nextState: {
              ...state,
              reviewedContent: {
                submissionId: prior.reviewedSubmissionId,
                headSha: prior.reviewedHeadSha,
                treeOid: prior.reviewedTreeOid,
                publishedTreeOid: currentTree,
              },
            },
          });
          return;
        }
        waitForReadback(run, state, check.verdict.detail);
        return;
      }
      verifiedPostReviewRepair = check.verdict;
      const refreshedState: WorkflowInspectorGateState = {
        ...state,
        postReviewRepair: this.verifiedPostReviewRepairProvenance(
          state.postReviewRepair,
          {
            reviewedSubmissionId: check.origin.reviewedSubmission.id,
            reviewedHeadSha: check.origin.reviewedHeadSha,
            reviewedTreeOid: check.origin.reviewedTreeOid,
          },
          check.verdict,
        ),
      };
      if (JSON.stringify(refreshedState) !== JSON.stringify(state)) {
        const carried = run.currentPhase;
        if (!workflowRunPhaseRecognized(carried)) return;
        const updated = this.transitionInspectorGate(
          run, state, refreshedState, run.status, carried, null, null, now,
        );
        if (!updated) return;
        run = updated;
        state = refreshedState;
      }
    }

    const waived = waiver && waiver.prKey === state.prKey && waiver.head === state.targetHeadSha
      && ledger.lastAttemptSha === waiver.head && ledger.lastFailKind === "too-large";
    if (!waived && showReviewFailure(run, state, ledger)) return;
    if ((!waived && ledger.headSha !== state.targetHeadSha)
      || stackReviewPending(ledger, verifiedPostReviewRepair ?? verifiedPublication)
      || (verifiedPostReviewRepair && ledger.reviewedBaseRef && ledger.reviewedBaseRef !== verifiedPostReviewRepair.baseRefName)) {
      this.transitionInspectorGate(
        run,
        state,
        { ...state, reviewPosture: ledger.reviewPosture, waitReason: "review_pending" },
        "waiting_for_inspector",
        "inspector_review",
        null,
        null,
        now,
      );
      return;
    }
    const stillCurrent = await this.reconcileHumanResolvedFindingsForHead({
      run, binding, version, submission, state, ledger, headSha: state.targetHeadSha!, verified: verifiedPostReviewRepair, now,
    });
    if (!stillCurrent) return;
    const findings = loadInspectorComments(state.prKey!).filter((row) => row.status !== "resolved");
    if (findings.length > 0) {
      await this.handleInspectorFindings(run, submission, binding, version, state, ledger.round, findings, now);
      return;
    }
    if (!waived && ledger.reviewPosture === "live" && ledger.cleanReviewHeadSha !== state.targetHeadSha) {
      this.transitionInspectorGate(run, state,
        { ...state, reviewPosture: ledger.reviewPosture, waitReason: "clean_review_pending" },
        "waiting_for_inspector", "inspector_clean_review", null, null, now);
      return;
    }
    if (state.postReviewRepair) {
      if (!verifiedPostReviewRepair || verifiedPostReviewRepair.headSha !== state.targetHeadSha) {
        waitForReadback(run, state, "Fresh proof of the repaired pull request head could not be verified.");
        return;
      }
      if (!verifiedPostReviewRepair.inspectorStatus.threadsVerified
        || verifiedPostReviewRepair.inspectorStatus.openThreadCount !== 0) {
        const threadProblem = !verifiedPostReviewRepair.inspectorStatus.threadsVerified
          ? "Fresh GitHub Inspector thread state could not be verified on the repaired pull request head."
          : "GitHub still reports an open Inspector thread on the repaired pull request.";
        waitForReadback(run, state, threadProblem);
        return;
      }
      if (!waived && ledger.reviewPosture === "live" && !verifiedPostReviewRepair.inspectorStatus.cleanReviewOnHead) {
        waitForReadback(run, state, "Fresh GitHub proof did not confirm an Inspector clean review on the repaired pull request head.");
        return;
      }
      if (verifiedPostReviewRepair.ciChecks !== "passing") {
        const ciProblem = verifiedPostReviewRepair.ciChecks === "failing"
          ? "GitHub CI checks are failing on the repaired pull request head."
          : verifiedPostReviewRepair.ciChecks === "pending"
            ? "GitHub CI checks are still pending on the repaired pull request head."
            : "GitHub reported no passing CI checks on the repaired pull request head.";
        this.transitionInspectorGate(
          run,
          state,
          { ...state, reviewPosture: ledger.reviewPosture, waitReason: "awaiting_fresh_observation" },
          "waiting_for_inspector",
          "inspector_awaiting_fresh_observation",
          "pull_request_readback_unverified",
          { error: ciProblem, ciChecks: verifiedPostReviewRepair.ciChecks, targetHeadSha: state.targetHeadSha },
          now,
        );
        return;
      }
    }
    // Git reads and repair verification can yield before completion. Re-check submission,
    // intent adoption sequence, and durable PR observation right before transitioning.
    const latestRunBeforeComplete = this.store.getRun(run.id);
    if (!latestRunBeforeComplete || this.store.latestSubmissionIdentity(run.id)?.id !== submission.id) return;
    if (
      (latestRunBeforeComplete.intentAdoption?.sequence ?? null) !== (run.intentAdoption?.sequence ?? null)
      || this.adoptionAwaitsFullReview(latestRunBeforeComplete)
    ) {
      if (state.targetHeadSha && this.adoptionAwaitsFullReview(latestRunBeforeComplete)) {
        await this.restartFullForAdoptedIntent(latestRunBeforeComplete, binding, submission, state.targetHeadSha, now);
      }
      return;
    }
    const latestInspection = loadInspectorInspection(state.prKey!);
    if (!latestInspection || latestInspection.state === "closed") return;
    if ((latestInspection.baseRefName ?? null) !== baseAtReadback
      || stackReviewPending(latestInspection, verifiedPostReviewRepair ?? verifiedPublication)
      || (verifiedPostReviewRepair && latestInspection.baseRefName !== null
        && latestInspection.baseRefName !== verifiedPostReviewRepair.baseRefName)
      || (verifiedPostReviewRepair && latestInspection.reviewedBaseRef
        && latestInspection.reviewedBaseRef !== verifiedPostReviewRepair.baseRefName)
      || (verifiedPostReviewRepair && latestInspection.reviewedBaseSha
        && verifiedPostReviewRepair.baseSha !== latestInspection.reviewedBaseSha)) {
      waitForReadback(run, state, "The pull request base changed during readback verification. Verify the publication again.");
      return;
    }
    if (latestInspection.observedAt !== null && latestInspection.observedAt >= (state.lastObservedAt ?? state.enteredAt)
      && latestInspection.observedHeadSha !== state.targetHeadSha) {
      waitForReadback(run, state, "The pull request head changed during readback verification. Verify the publication again.");
      return;
    }
    if (workflowInspectorGateNeedsFreshReview(state)) return;
    if (waived && (latestInspection.lastFailKind !== "too-large" || latestInspection.lastAttemptSha !== waiver.head
        || latestInspection.observedHeadSha !== waiver.head || latestInspection.observedState !== "OPEN"
        || loadInspectorComments(waiver.prKey).some(row => row.status !== "resolved"))) return;
    const cleanState: WorkflowInspectorGateState = {
      ...state,
      reviewPosture: ledger.reviewPosture,
      waitReason: null,
      findingFingerprints: [],
      ...(waived ? { waivedHeadSha: waiver.head } : {}),
    };
    this.transitionInspectorGate(
      run,
      state,
      cleanState,
      "completed",
      "complete",
      waived ? "inspector_gate_waived" : "inspector_gate_clean",
      {
        prKey: state.prKey,
        targetHeadSha: state.targetHeadSha,
        reviewPosture: ledger.reviewPosture,
        path: waived ? "operator" : "github",
        ...(waived ? { requestId: waiver.requestId } : {}),
        ...(state.postReviewRepair ? { postReviewRepair: state.postReviewRepair } : {}),
      },
      now,
    );
  }

  /**
   * Match an unpinned Inspector gate to durable PR provenance.
   *
   * Session.prUrl is intentionally not provenance and is not durable. An Inspector row is:
   * it exists only after a trusted creation hook proved the PR was opened here.
   * Session identity plus repository plus adoption-after-entry makes that row the PR this
   * gate was waiting for without claiming an older PR from the same long-lived session.
   */
  private matchesUnpinnedGate(
    binding: WorkflowBinding,
    state: ShippingGate,
    inspection: Pick<
      InspectionUpdated["ledger"],
      "state" | "sessionId" | "adoptedAt" | "cwd" | "repoRoot"
    >,
  ): boolean {
    if (state.prKey || !binding.sessionId || inspection.state !== "open") return false;
    if (state.waitReason !== "missing_pr" && state.waitReason !== "unadopted_pr") return false;
    if (inspection.sessionId !== binding.sessionId || inspection.adoptedAt < state.enteredAt) {
      return false;
    }
    if (
      !binding.sessionRepoRoot
      || !inspection.repoRoot
      || inspection.repoRoot !== binding.sessionRepoRoot
    ) return false;
    return true;
  }

  private async handleInspectorFindings(
    run: WorkflowRun,
    submission: WorkflowSubmission,
    binding: WorkflowBinding,
    version: WorkflowVersion,
    state: WorkflowInspectorGateState,
    inspectorRound: number,
    findings: InspectorComment[],
    now: number,
  ): Promise<void> {
    if (version.completionPolicy.kind !== "inspector") return;
    const fingerprints = [...new Set(findings.map((row) => row.fingerprint))].sort();
    const nextState: WorkflowInspectorGateState = {
      ...state,
      failedHeadSha: state.targetHeadSha,
      reviewPosture: getInspectorPr(state.prKey!)?.reviewPosture ?? state.reviewPosture,
      waitReason: "findings",
      findingFingerprints: fingerprints,
    };
    const inspectorOnly = workflowInspectorOnlyRepair(version.completionPolicy, state);
    const policy = inspectorOnly ? "inspector_only" : "restart_workflow";
    const findingEvent = {
      prKey: state.prKey,
      targetHeadSha: state.targetHeadSha,
      ...findingFingerprintAudit(fingerprints),
      policy,
    };
    if (!binding.sessionId) {
      this.transitionInspectorGate(
        run,
        state,
        nextState,
        inspectorOnly ? "waiting_for_new_head" : "blocked",
        "inspector_findings",
        "inspector_findings",
        findingEvent,
        now,
      );
      return;
    }
    if (!state.prUrl || !state.targetHeadSha) return;
    const summary = this.store.runSummary(run.id);
    if (!summary) return;
    const receipt = state.prKey ? this.verifiedOpening(submission, state.prKey) : null;
    const opening = state.postReviewRepair?.initialPushHeadSha ?? receipt?.expectedHeadOid;
    const rendered = renderInspectorFeedback({
      workflowName: summary.workflowName,
      workflowVersion: version.version,
      runId: run.id,
      submissionRound: submission.round,
      originalGoal: this.originalGoal(run.id),
      prUrl: state.prUrl,
      targetHeadSha: state.targetHeadSha,
      inspectorRound,
      reviewPosture: nextState.reviewPosture,
      policy,
      findings,
      freshPublishedReview: workflowInspectorGateNeedsFreshReview(state),
      reviewNote: opening ? unreviewedPushNote(opening, state.targetHeadSha,
        state.postReviewRepair?.openingChanges ?? receipt?.openingChanges) : undefined,
      workflowEvidence: versionSupportsWorkflowEvidence(version),
    });
    const deliveryId = randomUUID();
    let prepared: ReturnType<WorkflowStore["transitionInspectorFindingsWithDelivery"]>;
    try {
      prepared = this.store.transitionInspectorFindingsWithDelivery({
        runId: run.id,
        expectedState: state,
        state: nextState,
        status: inspectorOnly ? "waiting_for_new_head" : "waiting_for_session",
        findingEvent,
        delivery: {
          id: deliveryId,
          runId: run.id,
          submissionId: submission.id,
          kind: "inspector_feedback",
          sessionId: binding.sessionId,
          noteKey: binding.noteKey,
          payload: rendered.payload,
          payloadSha256: rendered.payloadSha256,
        },
        deliveryEvent: {
          deliveryId,
          payloadSha256: rendered.payloadSha256,
          ...findingFingerprintAudit(fingerprints),
          policy,
        },
        now,
      });
    } catch (error) {
      // The store rolled the finding state, both audits, and packet back together. Keep
      // that prior gate intact instead of letting the generic Inspector adapter handler
      // rewrite it after an atomic packet-preparation failure.
      console.error(`[workflow] Inspector feedback preparation failed for run ${run.id}: ${String(error)}`);
      return;
    }
    if (!prepared) return;
    this.publishRun(run.id);
    if (binding.deliveryMode === "live") await this.deliverPrepared(prepared.delivery.id, false);
  }

  private originalGoal(runId: string): string {
    for (const submission of this.store.listSubmissions(runId)) {
      if (submission.mode !== "full_workflow") continue;
      const parsed = WorkflowContextSnapshotSchema.safeParse(submission.context);
      if (parsed.success) return parsed.data.primaryGoal.rawPrompt;
    }
    return "(Original goal unavailable)";
  }

  private async withGateLock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const before = this.gateLocks.get(runId) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const tail = before.then(() => held, () => held);
    this.gateLocks.set(runId, tail);
    await before.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.gateLocks.get(runId) === tail) this.gateLocks.delete(runId);
    }
  }

  private bindingModeBlock(
    session: Session,
    triggerMode: WorkflowBinding["triggerMode"],
    deliveryMode: WorkflowBinding["deliveryMode"],
  ): WorkflowRuntimeRefusal | null {
    if (transferForNote(noteKeyFor(session))) return EXTERNAL_TRANSFER_HOLD;
    const message = this.bindingPolicyIssue(
      { triggerMode, deliveryMode },
      session.cwd,
      session.repoRoot,
      [{ agent: session.agent, runtime: session.runtime }],
    );
    return message ? { ok: false, reason: "unsupported_mode", message } : null;
  }

  /** Preview/create know the canonical checkout and candidate harnesses before a session exists. */
  externalBindingIssue(
    modes: WorkflowVersion["bindingDefaults"],
    repoRoot: string,
    agents: AgentType[],
  ): string | null {
    const configuredRuntimes = getHarnessesConfig().sessionRuntime;
    const targets = agents.map((agent) => ({
      agent,
      runtime: resolveSessionRuntime(agent, configuredRuntimes[agent]).runtime,
    }));
    return externalWorkflowModeIssue(modes, featureEnabled(ENSEMBLE_LIVE_REVIEW_FLAG_ID))
      ?? this.bindingPolicyIssue(modes, repoRoot, repoRoot, targets);
  }

  private bindingPolicyIssue(
    { triggerMode, deliveryMode }: Pick<WorkflowBinding, "triggerMode" | "deliveryMode">,
    cwd: string | null,
    repoRoot: string | null,
    targets: readonly { agent: AgentType; runtime: SessionRuntime }[],
  ): string | null {
    if (deliveryMode === "live") {
      const block = liveDeliveryLaunchBlock(getWorkflowPolicy(), cwd, repoRoot);
      if (block) return block.fix === "workflow-live-delivery"
        ? "Enable Live delivery in Settings → Workflows, then retry."
        : "Grant Workflows act for this repository in Settings → Trust, then retry.";
    }
    if (triggerMode === "foreman_complete") {
      if (!getForemanConfig().enabled) return "Enable Foreman for Foreman Complete, then retry.";
      for (const target of targets) {
        if (!foremanCompleteSupported(target.agent, target.runtime)) {
          return `Foreman Complete requires a work queue and completion boundary detection (hooks or an embedded driver). Choose a compatible agent instead of ${target.agent}, or a Manual workflow.`;
        }
      }
    }
    return null;
  }

  /** A claim may predate a restart or a revocation. Reauthorize only work still to be captured. */
  private externalCaptureBlock(binding: WorkflowBinding): WorkflowRuntimeRefusal | null {
    if (binding.deliveryMode !== "live") return null;
    const message = externalWorkflowModeIssue(binding, featureEnabled(ENSEMBLE_LIVE_REVIEW_FLAG_ID));
    if (message) return { ok: false, reason: "unsupported_mode", message };
    const session = binding.sessionId ? this.registry.getSession(binding.sessionId) : null;
    if (!session || session.state === "exited" || noteKeyFor(session) !== binding.noteKey) {
      return EXTERNAL_SESSION_UNAVAILABLE;
    }
    return this.bindingModeBlock(session, binding.triggerMode, binding.deliveryMode);
  }

  /** Park the original reservation for explicit retry or skip, including on mismatch replay. */
  private recordExternalCaptureDenial(submission: WorkflowSubmission, message: string): void {
    const now = Date.now();
    const { runId, id: submissionId } = submission;
    this.store.transact(() => {
      if (submission.status !== "failed") this.store.setSubmissionState(submissionId, "failed", now);
      this.store.setRunState(runId, "blocked", "capture_error", { error: message }, now);
      this.store.appendEvent(runId, "capture_error", { submissionId, error: message }, now);
    });
    this.publishRun(runId);
  }

  private bindingWorkflowBlock(
    version: WorkflowVersion,
    action = "bound",
  ): WorkflowRuntimeMutation<never> | null {
    const workflow = this.store.getWorkflow(version.workflowId);
    if (!workflow) {
      return {
        ok: false,
        reason: "not_found",
        message: "The workflow for this immutable version is unavailable",
      };
    }
    if (workflowEngineOf(workflow) !== "v1") {
      return {
        ok: false,
        reason: "unsupported_mode",
        message: "This workflow belongs to another engine and cannot be bound by V1",
      };
    }
    if (workflow.archivedAt !== null) {
      return {
        ok: false,
        reason: "conflict",
        message: `This workflow is archived and must be restored before it can be ${action}`,
      };
    }
    return null;
  }

  private async prepareAndMaybeDeliver(submissionId: string): Promise<void> {
    const submission = this.store.getSubmission(submissionId);
    const run = submission ? this.store.getRun(submission.runId) : null;
    const binding = run ? this.store.getBinding(run.bindingId) : null;
    const version = run ? this.store.getWorkflowVersionById(run.workflowVersionId) : null;
    const summary = run ? this.store.runSummary(run.id) : null;
    if (
      !submission
      || submission.status !== "waiting_for_session"
      || !run
      || runIsTerminal(run)
      || !binding
      || !version
      || !summary
      || !binding.sessionId
    ) return;
    const staleDecisions = this.store.submissionRequiresOperatorDecisionRefresh(run.id, submission.id);
    const attempts = this.store.listAttempts(submission.id)
      .filter(attempt => !staleDecisions || version.graph.nodes.some(node => node.id === attempt.nodeId && node.kind === "check"));
    if (staleDecisions && attempts.length === 0) return;
    const rendered = renderWorkflowFeedback({
      workflowName: summary.workflowName,
      version,
      run,
      submission,
      attempts,
      citations: this.store.repositoryCitations(attempts),
    });
    if (rendered.failedPersonaCount === 0) return;
    const prepared = this.store.prepareDelivery({
      id: randomUUID(),
      runId: run.id,
      submissionId: submission.id,
      kind: "persona_feedback",
      sessionId: binding.sessionId,
      noteKey: binding.noteKey,
      payload: rendered.payload,
      payloadSha256: rendered.payloadSha256,
    });
    if (!prepared.idempotent) {
      this.store.appendEvent(run.id, "delivery_prepared", {
        deliveryId: prepared.delivery.id,
        payloadSha256: rendered.payloadSha256,
        truncated: rendered.truncated,
      });
    }
    this.publishRun(run.id);
    if (binding.deliveryMode === "live") await this.deliverPrepared(prepared.delivery.id, false);
  }

  private scheduleEvidenceReadinessDelivery(submissionId: string): void {
    this.trackBackgroundTask(this.prepareEvidenceReadinessDelivery(submissionId).catch((error) => {
      const submission = this.store.getSubmission(submissionId);
      if (!submission) return;
      const message = error instanceof Error ? error.message : String(error);
      this.store.setRunState(submission.runId, "blocked", "delivery_prepare_error", {
        submissionId,
        error: message,
      });
      this.store.appendEvent(submission.runId, "delivery_prepare_error", {
        submissionId,
        error: message,
      });
      this.publishRun(submission.runId);
    }));
  }

  private ownsWorkflowCheckout(binding: WorkflowBinding, session: Session): boolean {
    if (session.state === "exited" || binding.sessionId !== session.id || noteKeyFor(session) !== binding.noteKey
      || (binding.sessionAgent !== null && binding.sessionAgent !== session.agent)) return false;
    const conversation = binding.repoRoot ? this.store.activeBindingForNote(binding.noteKey) : binding;
    if (!conversation || conversation.sessionId !== session.id
      || conversation.sessionCwd !== session.cwd || conversation.sessionRepoRoot !== session.repoRoot
      || (conversation.sessionAgent !== null && conversation.sessionAgent !== session.agent)) return false;
    if (!binding.repoRoot) return true;
    const task = this.registry.taskForSession(session.id, session.cwd);
    return !!task && task.sessionId === session.id && binding.sessionRepoRoot === binding.repoRoot
      && taskReposFor(task.id).some(repo => repo.repoRoot === binding.repoRoot
        && repo.worktreePath !== null && repo.worktreePath === binding.sessionCwd);
  }

  private automaticEvidencePreparation(binding: WorkflowBinding, submission: Pick<WorkflowSubmission,
    "id" | "runId" | "round" | "segment" | "mode" | "triggerSource" | "refinementReason" | "parentSubmissionId">): boolean {
    const run = this.store.getRunMetadata(submission.runId);
    const policy = run && this.store.resumptionPolicy(run.workflowVersionId);
    const session = binding.sessionId ? this.registry.getSession(binding.sessionId) : null;
    if (policy !== "auto" || binding.deliveryMode !== "live"
        || binding.state !== "active" || submission.mode !== "full_workflow"
        || !session || session.state === "exited" || noteKeyFor(session) !== binding.noteKey
        || (binding.sessionAgent !== null && binding.sessionAgent !== session.agent)) return false;
    if (!this.ownsWorkflowCheckout(binding, session)) return false;
    // Action continuations and external artifacts own a different activation route. Never
    // turn a shipping capture into a new review from Session, or discard an expected HEAD.
    let current = submission;
    for (;;) {
      if ((WORKFLOW_EXTERNAL_SOURCE_KINDS as readonly string[]).includes(current.triggerSource)
          || current.refinementReason === "session_action") return false;
      if (!current.parentSubmissionId) break;
      const parent = this.store.getSubmissionMetadata(current.parentSubmissionId);
      if (!parent || parent.runId !== current.runId || parent.round > current.round
          || (parent.round === current.round && parent.segment >= current.segment)) return false;
      current = parent;
    }
    return true;
  }

  private scheduleEvidenceCaptureRepair(submissionId: string): void {
    this.trackBackgroundTask(this.prepareEvidenceCaptureRepair(submissionId).catch((error) => {
      const submission = this.store.getSubmissionMetadata(submissionId);
      if (!submission) return;
      this.store.setRunState(submission.runId, "blocked", "delivery_prepare_error", {
        submissionId, error: error instanceof Error ? error.message : String(error),
      });
      this.publishRun(submission.runId);
    }));
  }

  private async prepareEvidenceCaptureRepair(submissionId: string): Promise<void> {
    const submission = this.store.getSubmissionMetadata(submissionId);
    const run = submission ? this.store.getRunMetadata(submission.runId) : null;
    const binding = run ? this.store.getBinding(run.bindingId) : null;
    const recovery = run ? workflowPreparationRecovery({ status: run.status, phase: run.currentPhase, gateState: run.gateState }) : null;
    if (!submission || !run || !binding?.sessionId || this.store.latestSubmissionIdentity(run.id)?.id !== submission.id
        || recovery?.kind !== "capture" || recovery.state !== "pending"
        || !this.automaticEvidencePreparation(binding, submission)) return;
    const prior = this.store.listDeliveries(run.id).find((delivery) =>
      delivery.submissionId === submission.id && delivery.kind === "evidence_capture_repair");
    if (prior) {
      if (prior.state === "prepared") await this.deliverPrepared(prior.id, false);
      return;
    }
    const failure = this.store.evidencePreparationFailure(submission.id);
    if (!failure) return;
    const rendered = renderEvidenceCaptureRepairPacket({
      runId: run.id, round: submission.round, attempt: recovery.attempts + 1, limit: recovery.limit,
      error: String(failure.error), failedItem: String(failure.itemClientId), sources: this.store.listReservedWorkflowEvidence(submission.id),
    });
    const prepared = this.store.prepareDelivery({
      id: randomUUID(), runId: run.id, submissionId: submission.id, kind: "evidence_capture_repair",
      sessionId: binding.sessionId, noteKey: binding.noteKey,
      payload: rendered.payload, payloadSha256: rendered.payloadSha256,
    });
    this.publishRun(run.id);
    await this.deliverPrepared(prepared.delivery.id, false);
  }

  private async resumeEvidencePreparation(runId: string, now: number): Promise<void> {
    const run = this.store.getRunMetadata(runId);
    const recovery = run ? workflowPreparationRecovery({ status: run.status, phase: run.currentPhase, gateState: run.gateState }) : null;
    if (!run || !recovery || !preparationRecoveryDue(recovery, now)) return;
    const latest = this.store.latestSubmissionMetadata(run.id);
    const binding = this.store.getBinding(run.bindingId);
    if (!binding || latest?.id !== recovery.submissionId) return;
    const isEligible = (target: Session | null | undefined): target is Session => !this.captureLocks.has(binding.noteKey)
      && Boolean(target)
      && settledIdle(target!, now, this.options.resumptionSettleMs ?? WORKFLOW_RESUMPTION_SETTLE_MS)
      && reportBucket(target!, this.registry.sessionList()) !== "needs-you"
      // An outstanding request_input question, snoozed or not, holds evidence preparation too.
      && !this.registry.completionHeldByQuestion(target!)
      && !hasBlocker(target!)
      && !isAwaiting(target!, now)
      && this.automaticEvidencePreparation(binding, latest);
    const session = binding.sessionId ? this.registry.getSession(binding.sessionId) : null;
    if (!isEligible(session)) {
      if (recovery.kind === "capture" && this.store.observeEvidenceCaptureRepairIdle({ runId, now, settledSince: null })) {
        this.publishRun(runId);
      }
      return;
    }
    const child = recovery.kind === "capture"
      ? this.store.reserveEvidenceCaptureRepair({ id: randomUUID(), runId, parentId: latest.id, now })
      : this.store.reserveEvidenceRecovery({
        id: randomUUID(), runId, parentId: latest.id, requestId: `automatic:${latest.id}`,
        reason: "automatic_mapping_recovery", automatic: true, now,
      })?.submission;
    if (!child) {
      if (recovery.kind === "capture" && this.store.observeEvidenceCaptureRepairIdle({
        runId, now, settledSince: session.lastActivity ?? session.firstSeen,
      })) this.publishRun(runId);
      return;
    }
    this.publishRun(runId);
    await this.captureForResumption(binding, this.store.getRun(runId)!, child);
  }

  private async prepareEvidenceReadinessDelivery(submissionId: string): Promise<void> {
    const submission = this.store.getSubmission(submissionId);
    const run = submission ? this.store.getRun(submission.runId) : null;
    const binding = run ? this.store.getBinding(run.bindingId) : null;
    const version = run ? this.store.getWorkflowVersionById(run.workflowVersionId) : null;
    const summary = run ? this.store.runSummary(run.id) : null;
    if (
      !submission
      || submission.status !== "waiting_for_evidence_readiness"
      || submission.readiness?.status !== "gaps"
      || !run
      || run.status !== "waiting_for_evidence_readiness"
      || !binding?.sessionId
      || !version
      || !summary
    ) return;
    const repository = (summary.repoRoot ?? binding.sessionCwd ?? "repository")
      .split(/[\\/]/u).filter(Boolean).at(-1) ?? "repository";
    const rendered = renderEvidenceReadinessPacket({
      workflowName: summary.workflowName,
      workflowVersion: version.version,
      runId: run.id,
      repository,
      round: submission.round,
      segment: submission.segment,
      readiness: submission.readiness,
      workflowEvidence: versionSupportsWorkflowEvidence(version),
    });
    const prepared = this.store.prepareDelivery({
      id: randomUUID(),
      runId: run.id,
      submissionId: submission.id,
      kind: "evidence_readiness",
      sessionId: binding.sessionId,
      noteKey: binding.noteKey,
      payload: rendered.payload,
      payloadSha256: rendered.payloadSha256,
    });
    if (!prepared.idempotent) {
      this.store.appendEvent(run.id, "delivery_prepared", {
        deliveryId: prepared.delivery.id,
        payloadSha256: rendered.payloadSha256,
        truncated: rendered.truncated,
        kind: "evidence_readiness",
      });
    }
    this.publishRun(run.id);
    if (binding.deliveryMode === "live") await this.deliverPrepared(prepared.delivery.id, false);
  }

  /** Re-offer every packet a pause held for this session, now that it has resumed. */
  private offerResumedDeliveries(sessionId: string): void {
    for (const id of Array.from(this.pausedDeliveries)) {
      const delivery = this.store.getDelivery(id);
      if (delivery && delivery.sessionId !== sessionId) continue;
      this.pausedDeliveries.delete(id);
      if (delivery?.state === "prepared") this.schedulePreparedDelivery(id);
    }
  }

  private recoverWaitingDeliveries(noteKey?: string): void {
    const inScope = (run: WorkflowRunMetadata | null): boolean => Boolean(run &&
      (noteKey === undefined || this.store.getBinding(run.bindingId)?.noteKey === noteKey));
    for (const run of this.store.listOpenRunMetadata()) {
      const recovery = inScope(run)
        ? workflowPreparationRecovery({ status: run.status, phase: run.currentPhase, gateState: run.gateState })
        : null;
      if (recovery?.kind === "capture") {
        const latest = this.store.latestSubmissionIdentity(run.id);
        if (latest) this.scheduleEvidenceCaptureRepair(latest.id);
      }
      if (run.status !== "waiting_for_pr" || !inScope(run)) continue;
      const version = this.store.getWorkflowVersionById(run.workflowVersionId);
      const binding = this.store.getBinding(run.bindingId);
      const submission = this.store.latestSubmission(run.id);
      const gate = this.gateState(run);
      if (
        version?.completionPolicy.kind !== "inspector"
        || version.completionPolicy.missingPrAction !== "prepare_pr"
        || binding?.state !== "active"
        || binding.deliveryMode !== "live"
        || !binding.sessionId
        || !submission
        || gate?.waitReason !== "missing_pr"
      ) continue;
      this.recoverMissingPr(run.id, submission.id, this.pullRequestWriting.completedPullRequestAction(submission)?.kind === "pull_request", true);
    }
    // Only the newest snapshot of a live run. A superseded round or a finished run's round
    // keeps its waiting status as history, and delivering its packet now would be stale.
    const waitingSubmissions = this.store.recoverableWaitingSubmissions("waiting_for_session")
      .filter((submission) => inScope(this.store.getRunMetadata(submission.runId)));
    const submissionRecovery = new Set(waitingSubmissions.map((submission) => submission.id));
    for (const submission of waitingSubmissions) {
      const runMeta = this.store.getRunMetadata(submission.runId);
      if (runMeta?.currentPhase !== "pull_request_draft_preflight") this.scheduleWaitingDelivery(submission.id);
    }
    for (const submission of this.store.recoverableWaitingSubmissions("waiting_for_evidence_readiness")) {
      if (!inScope(this.store.getRunMetadata(submission.runId))) continue;
      this.scheduleEvidenceReadinessDelivery(submission.id);
    }
    for (const delivery of this.store.listDeliveriesByState("prepared")) {
      if (noteKey !== undefined && delivery.noteKey !== noteKey) continue;
      if (submissionRecovery.has(delivery.submissionId)) continue;
      const run = this.store.getRun(delivery.runId);
      const binding = run ? this.store.getBinding(run.bindingId) : null;
      const latestSubmission = run ? this.store.latestSubmission(run.id) : null;
      if (
        !run
        || runIsTerminal(run)
        || binding?.deliveryMode !== "live"
        || latestSubmission?.id !== delivery.submissionId
      ) continue;
      if (delivery.kind === "inspector_feedback" && run.currentPhase === "delivery_blocked") {
        this.scheduleGateEvaluation(run.id, null, { refreshPreparedFeedback: this.store.recoverableInspectorFeedback(run) !== null });
        continue;
      }
      if (delivery.kind === "evidence_capture_repair") {
        // A temporary delivery block may replace the capture phase. Its durable failure
        // receipt still owns this packet; confirmed delivery restores that phase and detail.
        if (this.store.evidencePreparationFailure(delivery.submissionId)
            && ["image_evidence_capture", "delivery_blocked"].includes(run.currentPhase)) {
          this.schedulePreparedDelivery(delivery.id);
        }
        continue;
      }
      // An unchanged-evidence nudge is prepared and sent in one turn, so finding one still
      // `prepared` means the daemon stopped inside that window or the pane was briefly
      // unreachable. Its submission is `failed` rather than `waiting_for_session`, so the loop
      // above cannot see it, and without this the run stays parked on a refusal the session was
      // never told about - which is the exact dead end the nudge exists to prevent.
      if (delivery.kind === "unchanged_evidence_nudge") {
        if (run.status === "waiting_for_session" && run.currentPhase === "unchanged_evidence") {
          this.schedulePreparedDelivery(delivery.id);
        }
        continue;
      }
      const version = this.store.getWorkflowVersionById(run.workflowVersionId);
      const inspectorOnly =
        workflowInspectorOnlyRepair(version?.completionPolicy, this.gateState(run));
      if (
        delivery.kind !== "inspector_feedback"
        || run.status !== (inspectorOnly ? "waiting_for_new_head" : "waiting_for_session")
        || run.currentPhase !== "inspector_findings"
        || !this.inspectorFeedbackIsCurrent(delivery, run)
      ) continue;
      this.schedulePreparedDelivery(delivery.id);
    }
  }

  /**
   * Answer an unchanged-evidence refusal with a packet instead of silence.
   *
   * Without this the loop dies on the first such refusal and never recovers. The completion
   * guard is retired inside `claimForemanCompletion`'s transaction, which commits BEFORE
   * capture runs, so by the time capture refuses the guard is already spent: the run parks in
   * `waiting_for_session` and no later completion signal from that session can ever claim it.
   *
   * Sending a packet is what restarts the clock, and it restarts it through the existing
   * machinery rather than a special case. The nudge is an ordinary delivery: queue drain may
   * re-arm explicitly, while an item-less prompted session waits for that delivered turn's
   * natural completed work-cycle generation. The next Foreman claim is therefore legitimate
   * and gated on a fresh idle plus settle, rather than firing on the next four-second tick.
   */
  private scheduleUnchangedEvidenceNudge(
    runId: string,
    submissionId: string,
    nudge: number,
  ): void {
    this.trackBackgroundTask(
      this.prepareUnchangedEvidenceNudge(runId, submissionId, nudge).catch((error) => {
        const run = this.store.getRun(runId);
        if (!run || runIsTerminal(run)) return;
        const message = error instanceof Error ? error.message : String(error);
        this.store.setRunState(runId, "blocked", "delivery_prepare_error", {
          submissionId,
          error: message,
        });
        this.store.appendEvent(runId, "delivery_prepare_error", { submissionId, error: message });
        this.publishRun(runId);
      }),
    );
  }

  private async prepareUnchangedEvidenceNudge(
    runId: string,
    submissionId: string,
    nudge: number,
  ): Promise<void> {
    const run = this.store.getRun(runId);
    const submission = this.store.getSubmission(submissionId);
    const binding = run ? this.store.getBinding(run.bindingId) : null;
    const version = run ? this.store.getWorkflowVersionById(run.workflowVersionId) : null;
    const summary = run ? this.store.runSummary(runId) : null;
    if (
      !run
      || runIsTerminal(run)
      // Re-read rather than trust the caller: a human Resubmit or the resumption observer may
      // have moved this run out of the refusal between the refusal and this task running, and
      // nudging a run that is already re-reviewing would type a stale complaint into the pane.
      || run.status !== "waiting_for_session"
      || run.currentPhase !== "unchanged_evidence"
      || !submission
      || !binding
      || binding.state !== "active"
      || !binding.sessionId
      || !version
      || !summary
    ) return;
    // The packet the session already had, so the nudge can name what was asked rather than
    // just complaining that nothing happened. Newest first; a pruned payload reads as absent
    // and the renderer says so instead of shipping an empty quote.
    const prior = [...this.store.listDeliveries(runId)].reverse().find((delivery) =>
      delivery.kind === "persona_feedback"
      && delivery.state === "delivered"
      && delivery.payload.length > 0);
    const rendered = renderUnchangedEvidenceNudge({
      workflowName: summary.workflowName,
      workflowVersion: version.version,
      runId,
      round: submission.round,
      originalGoal: this.originalGoal(runId),
      evidenceFingerprint: submission.evidenceFingerprint,
      priorPacket: prior?.payload ?? null,
      nudge,
      nudgeLimit: UNCHANGED_EVIDENCE_NUDGE_LIMIT,
      workflowEvidence: versionSupportsWorkflowEvidence(version),
    });
    const prepared = this.store.prepareDelivery({
      id: randomUUID(),
      runId,
      submissionId: submission.id,
      kind: "unchanged_evidence_nudge",
      sessionId: binding.sessionId,
      noteKey: binding.noteKey,
      payload: rendered.payload,
      payloadSha256: rendered.payloadSha256,
    });
    if (!prepared.idempotent) {
      this.store.appendEvent(runId, "delivery_prepared", {
        deliveryId: prepared.delivery.id,
        payloadSha256: rendered.payloadSha256,
        truncated: rendered.truncated,
        kind: "unchanged_evidence_nudge",
        nudge,
      });
    }
    this.publishRun(runId);
    if (binding.deliveryMode === "live") await this.deliverPrepared(prepared.delivery.id, false);
  }

  private scheduleWaitingDelivery(submissionId: string): void {
    this.trackBackgroundTask(this.prepareAndMaybeDeliver(submissionId).catch((error) => {
      const submission = this.store.getSubmission(submissionId);
      const run = submission ? this.store.getRun(submission.runId) : null;
      if (!submission || !run || runIsTerminal(run)) return;
      const message = error instanceof Error ? error.message : String(error);
      this.store.setRunState(submission.runId, "blocked", "delivery_prepare_error", {
        submissionId,
        error: message,
      });
      this.store.appendEvent(submission.runId, "delivery_prepare_error", {
        submissionId,
        error: message,
      });
      this.publishRun(submission.runId);
    }));
  }

  private scheduleAutomaticPr(runId: string, submissionId: string, now = Date.now()): void {
    this.trackBackgroundTask(
      this.preparePr(runId, `automatic:${submissionId}`, now)
        .then((result) => {
          if (result.ok) return;
          const run = this.store.getRun(runId);
          if (!run || run.status !== "waiting_for_pr") return;
          this.store.appendEvent(runId, "pr_handoff_automatic_deferred", {
            submissionId,
            reason: result.reason,
            message: result.message,
          });
          this.publishRun(runId);
        })
        .catch((error) => {
          const run = this.store.getRun(runId);
          if (!run || runIsTerminal(run)) return;
          const message = error instanceof Error ? error.message : String(error);
          this.store.setRunState(
            runId,
            "blocked",
            "pr_handoff_prepare_error",
            (this.gateState(run) as unknown as WorkflowJson | null) ?? { submissionId, error: message },
          );
          this.store.appendEvent(runId, "pr_handoff_prepare_error", {
            submissionId,
            error: message,
          });
          this.publishRun(runId);
        }),
    );
  }

  private schedulePreparedDelivery(deliveryId: string): void {
    this.trackBackgroundTask(this.deliverPrepared(deliveryId, false).catch((error) => {
      const delivery = this.store.getDelivery(deliveryId);
      const run = delivery ? this.store.getRun(delivery.runId) : null;
      if (!delivery || !run || runIsTerminal(run)) return;
      const message = error instanceof Error ? error.message : String(error);
      this.store.setRunState(
        delivery.runId,
        "blocked",
        "delivery_recovery_error",
        (this.deliveryGateState(delivery) as unknown as WorkflowJson | null) ?? {
          deliveryId,
          error: message,
        },
      );
      this.store.appendEvent(delivery.runId, "delivery_recovery_error", {
        deliveryId,
        error: message,
      });
      this.publishRun(delivery.runId);
    }));
  }

  // ---- session actions ------------------------------------------------------------------
  //
  // One authored graph node, executed as one durable side effect. The engine made the wait
  // durable; everything from here to the child evidence segment lives in this block:
  // prepare the packet from the frozen snapshot, send it under the existing consent gates,
  // prove the session picked it up, wait for that turn to settle, ask the completion adapter,
  // capture fresh evidence, and activate only the routes that completion authorizes.

  private scheduleSessionActionDelivery(attemptId: string): void {
    this.trackBackgroundTask(this.prepareSessionAction(attemptId).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      this.blockSessionAction(attemptId, "capture_failed", message);
    }));
  }

  /**
   * Everything a waiting action attempt needs, resolved together, or null when the attempt is
   * no longer the run's business.
   *
   * One resolver for the delivery path and the observer path so the two cannot disagree about
   * which conversation this action belongs to.
   */
  private resolveSessionAction(attemptId: string): {
    attempt: WorkflowNodeAttempt;
    snapshot: SessionActionSnapshot;
    state: SessionActionAttemptState;
    submission: WorkflowSubmission;
    run: WorkflowRun;
    binding: WorkflowBinding;
    version: WorkflowVersion;
    node: WorkflowSessionActionNode;
  } | null {
    const attempt = this.store.getAttempt(attemptId);
    if (!attempt || attempt.state !== "waiting" || !attempt.sessionAction) return null;
    const state = this.store.sessionActionState(attempt);
    // A waiting action whose own durable state will not parse is STUCK, and silently returning
    // null here is what made that invisible: the sweep looked, found nothing to resolve, and
    // left the attempt waiting forever with no reason on the run. The shape is deliberately
    // strict - a state read tolerantly could re-send a packet somebody already received - so
    // the honest answer to an unreadable one is to block for a human rather than to wait for a
    // change that cannot come. Reachable only across a daemon downgrade, and cheap to state.
    if (!state) {
      this.blockSessionAction(attempt.id, "capture_failed",
        "This action's durable progress record cannot be read by this build, so its turn "
        + "cannot be observed. Reset the run to start it again.");
      return null;
    }
    const submission = this.store.getSubmission(attempt.submissionId);
    const run = submission ? this.store.getRun(submission.runId) : null;
    if (!submission || !run || runIsTerminal(run) || submission.round < this.store.reviewStartRound(run.id)) return null;
    const binding = this.store.getBinding(run.bindingId);
    const version = this.store.getWorkflowVersionById(run.workflowVersionId);
    const node = version?.graph.nodes.find(
      (candidate) => candidate.id === attempt.nodeId && isSessionActionNode(candidate),
    );
    if (!binding || !version || !node || !isSessionActionNode(node) || transferForNote(binding.noteKey)) return null;
    return { attempt, snapshot: attempt.sessionAction, state, submission, run, binding, version, node };
  }

  private sessionActionDecisionError(resolved: NonNullable<ReturnType<WorkflowManager["resolveSessionAction"]>>): string | null {
    const { run, submission, binding, version, node } = resolved;
    if (!run.intent) return null;
    // Follow the receipts that activated this action through joins and Checks. A Session
    // or a completed action starts a new capture, so earlier segments stop at that boundary.
    const receipts = new Set(this.store.listReceipts(submission.id).map(receipt => receipt.edgeId));
    const pending = [node.id];
    const visited = new Set<string>();
    while (pending.length) {
      const target = pending.pop()!;
      if (visited.has(target)) continue;
      visited.add(target);
      for (const edge of version.graph.edges) {
        if (edge.target !== target || !receipts.has(edge.id)) continue;
        const source = version.graph.nodes.find(candidate => candidate.id === edge.source);
        if (source?.kind === "persona") return this.operatorAnswersFreshness(run, binding, submission)?.message ?? null;
        if (source?.kind === "all_pass" || source?.kind === "check") pending.push(source.id);
      }
    }
    return null;
  }

  private holdSessionActionForOperatorDecisions(runId: string, submissionId: string, error: string,
    action: { attemptId: string; refusedDeliveryId?: string }, now = Date.now()): boolean {
    const hold = this.store.holdSubmissionForOperatorDecisions(runId, submissionId, error, now, action);
    if (hold === "parked") this.scheduleWaitingDelivery(submissionId);
    if (!hold) return false;
    this.publishRun(runId);
    const run = this.store.getRun(runId);
    const binding = run ? this.store.getBinding(run.bindingId) : null;
    if (binding) this.scheduleQueuedDeliveries(binding.noteKey);
    return true;
  }

  /**
   * Render and persist the one packet this action attempt owns.
   *
   * Preview prepares and stops. That is the whole of the Preview promise: the operator sees
   * the exact bytes, nothing is typed, no pickup watch is armed, and no later activity in
   * that session can be mistaken for the action having run.
   */
  private async prepareSessionAction(attemptId: string, now = Date.now()): Promise<void> {
    const resolved = this.resolveSessionAction(attemptId);
    if (!resolved) return;
    const { attempt, snapshot, submission, run, binding, version } = resolved;
    if (this.store.liveDeliveryForAttempt(attempt.id)) return;
    const staleDecisions = this.sessionActionDecisionError(resolved);
    if (staleDecisions !== null) {
      this.holdSessionActionForOperatorDecisions(run.id, submission.id, staleDecisions, { attemptId }, now);
      return;
    }

    // The adapter is asked BEFORE anything is typed. A published version naming an adapter
    // this build cannot run must refuse without writing into somebody's pane, and publish
    // validation alone is not enough: a version published by a build that had the adapter can
    // be executed by one that does not.
    const adapter = sessionActionAdapter(snapshot.completion.kind);
    if (!adapter.available) {
      this.blockSessionAction(attempt.id, "adapter_unavailable", adapter.unavailableReason
        ?? "This build cannot run this session action.", now);
      return;
    }
    const snapshotProblem = adapter.validateSnapshot(snapshot);
    if (snapshotProblem) {
      this.blockSessionAction(attempt.id, "adapter_unavailable", snapshotProblem, now);
      return;
    }
    if (binding.state !== "active" || !binding.sessionId) {
      this.blockSessionAction(attempt.id, "session_lost",
        "The workflow binding is no longer active, so this action cannot be delivered.", now);
      return;
    }
    const session = this.registry.getSession(binding.sessionId);
    if (!session || session.state === "exited") {
      this.blockSessionAction(attempt.id, "session_lost",
        `The bound session is not available to run this action. ${SESSION_LOST_RECOVERY}`, now);
      return;
    }
    const pullRequestPolicy = usesPullRequestPolicy(snapshot);
    let reviewedPullRequest: ReviewedPullRequest | undefined;
    let stackInstruction: string | null = null;
    if (pullRequestPolicy) {
      try {
        reviewedPullRequest = this.pullRequestWriting.reviewed(run, binding, submission);
        if (snapshot.completion.kind === "pull_request") {
          if (reviewedPullRequest.kind === "unchanged") this.pullRequestWriting.reviewedPublicationCheckout(binding, submission);
          else stackInstruction = this.pullRequestWriting.publicationInstruction(binding, submission);
        }
      } catch (error) {
        this.blockSessionAction(attempt.id, "capture_failed", String(error), now);
        return;
      }
    }

    // An agent setup task's Pull Request action: before anything asks for a push, `origin` must
    // still be on GitHub and the branch the action names must not be a default branch; then the
    // packet asks for a draft and names only that branch, whatever the workflow and
    // `alwaysDraftPr`. Every other task's packet is unchanged.
    let repoSetupCheckedNow = false;
    let setupPush: { branch: string | null } | null = null;
    if (snapshot.completion.kind === "pull_request" && reviewedPullRequest?.kind !== "unchanged") {
      const setupTask = this.registry.taskForSession(session.id, session.cwd);
      if (setupTask && isRepoSetupTask(setupTask.id)) {
        const checkout = workflowCheckoutPath(binding, session) ?? session.cwd;
        const head = checkout ? await (this.options.readRepositoryHead ?? readWorkflowRepositoryHead)(checkout).catch(() => null) : null;
        const branch = head?.branch ?? null;
        const problem = checkout
          ? await (this.options.repoSetupPrePush ?? repoSetupPrePushProblem)({ checkout, branch }).catch(() => REPO_SETUP_STAGE_DEFAULT_UNCONFIRMED)
          : REPO_SETUP_STAGE_DEFAULT_UNCONFIRMED;
        // The checks awaited git: only a still-current, still-undelivered attempt goes on.
        if (!this.resolveSessionAction(attemptId) || this.store.liveDeliveryForAttempt(attempt.id)) return;
        if (problem) {
          this.blockSessionAction(attempt.id, "expectation_unmet", problem, now);
          return;
        }
        stackInstruction = [stackInstruction, repoSetupPacketInstruction(branch)].filter(Boolean).join("\n\n");
        repoSetupCheckedNow = true;
        setupPush = { branch };
      }
    }

    // `deliveryBlock` re-resolves invoked skills immediately before sending. Pull Request
    // completion can acknowledge an unchanged checkout without invoking a skill.
    const acknowledgeUnchangedCheckout = acknowledgesUnchangedCheckout(snapshot.completion.kind, reviewedPullRequest);
    let skillCommand: string | null = null;
    if (snapshot.requiredSkillId && !acknowledgeUnchangedCheckout) {
      const required = this.requireSkill(session, snapshot.requiredSkillId);
      if (!required.ok) {
        this.blockSessionAction(attempt.id, "required_skill_unavailable", required.message, now);
        return;
      }
      skillCommand = required.command;
    }

    const rendered = renderSessionAction({
      origin: {
        kind: "run",
        workflowName: this.store.runSummary(run.id)?.workflowName ?? "Workflow",
        workflowVersion: version.version,
        runId: run.id,
        // Empty means the session's own checkout - see `workflow_bindings.repo_root` - and
        // the packet then names no repository at all, exactly as it did before runs could
        // be per-repository.
        repoRoot: binding.repoRoot || null,
      },
      actionName: snapshot.name,
      promptMarkdown: snapshot.promptMarkdown,
      skillCommand,
      workflowEvidence: versionSupportsWorkflowEvidence(version),
      pullRequestCi: snapshot.completion.kind === "pull_request"
        && this.options.trackCiFailures?.() === true,
      completionKind: snapshot.completion.kind,
      reviewedPullRequest,
      bindingPullRequestRepoSlot: pullRequestPolicy
        ? this.pullRequestWriting.repositorySlotForBinding(session, binding) : null,
      stackInstruction,
      coverageNotice: workflowCoverageNotice(this.store.runDetail(run.id)?.coverage ?? null),
    });
    // An instruction that cannot be sent WHOLE is not sent at all. `sessionActionPromptBytes`
    // is derived from the packet budget, so an action authored through this build cannot
    // reach here; a version minted by another one blocks with a reason rather than typing a
    // prefix of somebody's instruction.
    if (!rendered.ok) {
      this.blockSessionAction(attempt.id, "prompt_too_large",
        `This action's instruction is ${rendered.bytes} bytes once addressed to the session, `
        + `over the ${rendered.limit} a single packet can carry. Shorten the action and `
        + "publish it again.",
        now);
      return;
    }
    const prepared = this.store.prepareDelivery({
      id: randomUUID(),
      runId: run.id,
      submissionId: submission.id,
      kind: "session_action",
      nodeAttemptId: attempt.id,
      sessionId: binding.sessionId,
      noteKey: binding.noteKey,
      payload: rendered.payload,
      payloadSha256: rendered.payloadSha256,
    }, now);
    if (!prepared.idempotent) {
      this.store.appendEvent(run.id, "delivery_prepared", {
        deliveryId: prepared.delivery.id,
        payloadSha256: rendered.payloadSha256,
        kind: "session_action",
        nodeId: attempt.nodeId,
        attemptId: attempt.id,
      }, now);
    }
    this.setSessionActionWait(attempt.id, "awaiting_send", {
      deliveryId: prepared.delivery.id,
      // The push this packet asks for, as data the send-time check reads (`setupPush`).
      ...(setupPush ? { setupPush } : {}),
    }, now);
    this.store.setRunState(run.id, "waiting_for_action", "session_action", {
      nodeId: attempt.nodeId,
      attemptId: attempt.id,
      deliveryId: prepared.delivery.id,
      action: snapshot.name,
    }, now);
    // The setup pre-push check just passed for this packet; the send that follows at once need
    // not ask again, while a later send (after a pause, a restart or a retry) does.
    if (repoSetupCheckedNow && binding.deliveryMode === "live") this.repoSetupPrePushChecked.add(prepared.delivery.id);
    this.publishRun(run.id);
    if (binding.deliveryMode === "live") await this.deliverPrepared(prepared.delivery.id, false);
  }

  /**
   * Put a blocked action attempt back in play after its uncertain packet was resolved as
   * delivered, anchored at the moment the operator said so.
   *
   * No transcript offset is claimed, because none was ever measured: `confirmDeliverySend`
   * never ran for a packet whose send was never confirmed. Pickup therefore rests on the
   * session going active after this moment, which is the same rule every other action uses.
   */
  private reopenSessionAction(delivery: WorkflowDelivery, now: number): void {
    if (delivery.kind !== "session_action" || !delivery.nodeAttemptId) return;
    // Resolving a packet from an earlier review settles only its delivery receipt.
    if (!this.store.deliveryInCurrentReview(delivery)) return;
    const reopened = this.store.reopenSessionActionAttempt(delivery.nodeAttemptId, {
      deliveryId: delivery.id,
      sessionId: delivery.sessionId,
      noteKey: delivery.noteKey,
      deliveredAt: delivery.deliveredAt ?? now,
      transcriptBytes: null,
    }, now);
    if (!reopened) return;
    this.store.setRunState(delivery.runId, "waiting_for_action", "session_action", {
      nodeId: reopened.nodeId,
      attemptId: reopened.id,
      deliveryId: delivery.id,
    }, now);
    this.store.appendEvent(delivery.runId, "session_action_reopened", {
      attemptId: reopened.id,
      nodeId: reopened.nodeId,
      deliveryId: delivery.id,
    }, now);
  }

  /** Move a waiting attempt's observation state forward, leaving it waiting. */
  private setSessionActionWait(
    attemptId: string,
    wait: SessionActionWaitReason,
    patch: Partial<SessionActionAttemptState> = {},
    now = Date.now(),
  ): void {
    const attempt = this.store.getAttempt(attemptId);
    const state = attempt ? this.store.sessionActionState(attempt) : null;
    if (!attempt || !state || state.wait === wait && Object.keys(patch).length === 0) return;
    this.store.updateSessionActionState(attemptId, { ...state, ...patch, wait }, now);
    // PUSHED, not merely stored. A wait reason is the answer to "why is nothing happening",
    // and until this was here it reached the database and stopped: nothing else publishes
    // while an action waits, so a run detail page that had rendered "Awaiting PR" kept saying
    // so after the daemon knew the pull request had gone to another branch. Every other state
    // this observer can reach already publishes - completion and every block do - and the
    // waits were the ones an operator sits and watches.
    //
    // Guarded by the early return above, so a sweep that changes nothing is still silent
    // rather than re-publishing the same run every fifteen seconds.
    if (state.wait !== wait) {
      const submission = this.store.getSubmission(attempt.submissionId);
      if (submission) this.publishRun(submission.runId);
    }
  }

  /** Stop a waiting action and block its run, without ever producing repair feedback. */
  private blockSessionAction(
    attemptId: string,
    code: SessionActionBlockCode,
    detail: string,
    now = Date.now(),
  ): void {
    const blocked = this.store.blockSessionActionAttempt({ attemptId, code, detail, now });
    if (!blocked) return;
    const submission = this.store.getSubmission(blocked.submissionId);
    if (submission) {
      this.publishRun(submission.runId);
      const run = this.store.getRun(submission.runId);
      const binding = run ? this.store.getBinding(run.bindingId) : null;
      if (binding) this.scheduleQueuedDeliveries(binding.noteKey);
    }
    workflowLog("error", { event: "session_action_blocked", call: attemptId, error: code });
  }

  /**
   * One pass of the action observer, over every waiting attempt this daemon owes work to.
   *
   * Driven by the same timer as the resumption sweep rather than a poller of its own: both
   * ask "has the bound session stopped?", and two loops asking that would be two answers.
   */
  async sweepSessionActions(now = Date.now()): Promise<void> {
    if (this.sessionActionSweepRunning) return;
    this.sessionActionSweepRunning = true;
    try {
      for (const [attemptId, nextLookupAt] of this.nextPullRequestLookupAt) {
        if (nextLookupAt <= now) this.nextPullRequestLookupAt.delete(attemptId);
      }
      for (const attempt of this.store.listWaitingActionAttempts()) {
        await this.scheduleSessionActionObservation(attempt.id, now);
      }
    } finally {
      this.sessionActionSweepRunning = false;
    }
  }

  /**
   * Advance one waiting action, in the only order that can be trusted.
   *
   * The target session is normally IDLE at the instant the packet is typed, so idleness is
   * not evidence of anything on its own. The sequence is therefore: a confirmed send, then a
   * signal strictly newer than the send anchor, and only then a settled idle. A stale idle
   * event, a daemon restart, or an observer that resubscribed all fail the middle step, which
   * is exactly what they should do.
   */
  private async observeSessionAction(
    attemptId: string,
    sessions: Session[],
    now: number,
    recheckPullRequest = false,
  ): Promise<void> {
    const resolved = this.resolveSessionAction(attemptId);
    if (!resolved) return;
    const { attempt, snapshot, binding, run, submission } = resolved;
    let state = resolved.state;

    const delivery = state.deliveryId ? this.store.getDelivery(state.deliveryId) : null;
    if (!delivery) return;
    // A REFUSED or CANCELLED packet is positive proof that nothing was typed, and nothing
    // about waiting longer will change that. Blocking here is what stops the attempt sitting
    // in `waiting_for_action` forever behind a generic delivery diagnostic, and what stops
    // startup recovery quietly preparing a replacement packet on every restart - an
    // automatic retry of a write the operator never re-authorized.
    if (delivery.state === "refused" || delivery.state === "cancelled") {
      this.blockSessionAction(attempt.id, "delivery_refused",
        delivery.error
          ? `This action's instruction was refused before it reached the session: ${delivery.error}`
          : "This action's instruction was refused before it reached the session.",
        now);
      return;
    }
    // An UNCERTAIN write may or may not have landed, and an action's whole contract is that
    // its exact instruction ran once - so the runtime refuses to guess in either direction.
    // It never resends, and it never counts the packet as read. `resolveDelivery`'s
    // `mark_delivered` is the operator's answer, and it reopens this attempt.
    if (delivery.state === "uncertain") {
      this.blockSessionAction(attempt.id, "delivery_uncertain",
        "It is not known whether this action's instruction reached the session. Resolve the "
        + "delivery to say whether it landed.",
        now);
      return;
    }
    // Prepared or sending: nothing has been confirmed yet. Preview parks here by design.
    if (delivery.state !== "delivered") return;
    // A packet an operator marked delivered by hand never ran `confirmDeliverySend`, so it
    // carries no anchor. Synthesize one from the resolution rather than refusing to observe:
    // the operator has asserted the instruction landed, and without an anchor the action
    // could never complete. No transcript offset is claimed, because none was measured -
    // pickup then rests on the session going active after this moment.
    const anchor = state.anchor ?? {
      deliveryId: delivery.id,
      sessionId: delivery.sessionId,
      noteKey: delivery.noteKey,
      deliveredAt: delivery.deliveredAt ?? delivery.updatedAt,
      transcriptBytes: null,
    };
    if (!state.anchor) {
      this.setSessionActionWait(attempt.id, "awaiting_pickup", { anchor }, now);
      state = { ...state, wait: "awaiting_pickup", anchor };
    }

    if (binding.state !== "active" || !runtimeTransferConnects(anchor.sessionId, binding.sessionId, anchor.noteKey)) {
      this.blockSessionAction(attempt.id, "session_lost",
        `The workflow binding no longer names the session this action was sent to. ${SESSION_LOST_RECOVERY}`, now);
      return;
    }
    const session = binding.sessionId ? this.registry.getSession(binding.sessionId) : undefined;
    if (!session || session.state === "exited") {
      // Deliberately NOT read as durable removal: `state === "exited"` is a linger window,
      // and `session_remove` is what the registry uses for gone. Nothing can prove a turn
      // finished in a pane nobody can read, so the action never advances here - but a restart
      // or an update makes the session unavailable for a while and then brings it back, and
      // blocking on the first sample turned that into a dead run. The action waits out a grace
      // window first, and blocks only if the session is still away at the end of it.
      const since = state.sessionMissingSince ?? now;
      if (state.sessionMissingSince == null) {
        this.store.updateSessionActionState(attempt.id, { ...state, sessionMissingSince: since }, now);
      }
      const grace = this.options.sessionActionSessionGraceMs ?? WORKFLOW_SESSION_ACTION_SESSION_GRACE_MS;
      if (now - since < grace) return;
      this.blockSessionAction(attempt.id, "session_lost",
        "The bound session stayed unavailable after this action was sent, so its turn could not "
        + `be observed. ${SESSION_LOST_RECOVERY}`, now);
      return;
    }
    if (state.sessionMissingSince != null) {
      state = { ...state, sessionMissingSince: null };
      this.store.updateSessionActionState(attempt.id, state, now);
    }
    if (noteKeyFor(session) !== anchor.noteKey) {
      this.blockSessionAction(attempt.id, "conversation_changed",
        "The session started a different conversation after this action was sent.", now);
      return;
    }

    const pickedUpAt = state.pickedUpAt ?? this.sessionActionPickup(session, state);
    if (pickedUpAt === null) {
      this.setSessionActionWait(attempt.id, "awaiting_pickup", {}, now);
      return;
    }
    if (state.pickedUpAt === null) {
      this.setSessionActionWait(attempt.id, "working", { pickedUpAt }, now);
      state = { ...state, wait: "working", pickedUpAt };
    }
    // A session parked on a question reads as idle and is the last thing that should be
    // treated as a finished turn - it has not started, it is stuck on a human. Also check
    // `completionHeldByQuestion` so dismissing a question in the Inbox never advances a workflow.
    if (awaitsOperator(session, sessions) || this.registry.completionHeldByQuestion(session)) {
      this.setSessionActionWait(attempt.id, "needs_operator", { pickedUpAt }, now);
      return;
    }
    // A verified final publication survives a session parking on follow-up work. A
    // poll hint or an unverified adoption cannot release a blocked publication.
    const finalPublication = snapshot.completion.kind === "pull_request" && publicationEndsWorkflow(resolved.version, attempt.nodeId);
    const policy = resolved.version.completionPolicy;
    const inspector = policy.kind === "inspector" ? policy.onFindings : null;
    const publicationReceipts = () => finalPublication
      ? [...this.pullRequestWriting.verifiedAdoptions(run.id, delivery.id, !!inspector)]
      : [];
    const adoptedForReceipt = (rows: readonly SessionActionAdoptedPullRequest[], key: string) =>
      rows.find(pr => pr.key.toLowerCase() === key.toLowerCase());
    // Before reading the ledger a receipt only warrants a lookup. Once loaded,
    // the matching PR must be present to release a blocker or pending wait.
    const publicationHeld = (live: Session, rows?: readonly SessionActionAdoptedPullRequest[]) =>
      snapshot.completion.kind === "pull_request" && (hasBlocker(live) || isAwaiting(live, now))
      && !publicationReceipts().some(({ prKey }) => !rows || adoptedForReceipt(rows, prKey));
    if (publicationHeld(session) || !settledIdle(session, now, this.options.resumptionSettleMs ?? WORKFLOW_RESUMPTION_SETTLE_MS)) {
      this.setSessionActionWait(attempt.id, "working", { pickedUpAt }, now);
      return;
    }

    // Read the checkout only once the turn has settled. Every earlier return above is a
    // cheaper answer, and an observer that shelled out to git for each waiting action on each
    // sweep would pay for three `rev-parse` calls per action per fifteen seconds to answer a
    // question that only matters at this line.
    //
    // The RUN'S checkout, which for a secondary-repository run is its own worktree. The
    // `pull_request` adapter compares its repository identity and branch against the adoption
    // ledger, so reading the session's cwd here would hold repo B's action to repo A's pull
    // request - waiting forever on a proof that belongs to another review.
    const repository = await (this.options.readRepositoryHead ?? readWorkflowRepositoryHead)(
      workflowCheckoutPath(binding, session),
    ).catch(() => null);
    // The head a reserved child has already captured, if one has. See `capturedHeadOid`.
    const capturedChild = state.continuationSubmissionId
      ? this.store.getSubmission(state.continuationSubmissionId)
      : null;
    const capturedHeadOid = capturedChild
      ? await this.capturedContinuationHead(capturedChild, repository?.root ?? null)
      : null;
    const parentContext = WorkflowContextSnapshotSchema.safeParse(submission.context);
    const acceptedContentTreeOid = parentContext.success
      ? workflowPublicationTree(parentContext.data.evidence)
      : null;
    let publicationProbe: Awaited<ReturnType<WorkflowPullRequestWriting["reviewedUnchangedRepository"]>> | null = null;
    let unchangedRepositoryProblem: string | null = null;
    if (snapshot.completion.kind === "pull_request" && repository?.headOid) {
      try {
        publicationProbe = await this.pullRequestWriting.reviewedUnchangedRepository(binding, submission, repository);
        unchangedRepositoryProblem = publicationProbe.problem;
      } catch (error) {
        unchangedRepositoryProblem = error instanceof Error ? error.message : "Repository publication proof could not be read.";
      }
    }
    let adoptedPullRequests = await this.adoptedPullRequestsForAction(
      anchor.deliveredAt, repository, acceptedContentTreeOid !== null, now,
    );
    // Git reads may outlive an entire active turn or another proof observation. Only the
    // still-current observation may advance the action, especially to a terminal block.
    const currentObservation = () => {
      const current = this.resolveSessionAction(attempt.id);
      const live = this.registry.getSession(session.id);
      return current && current.binding.state === "active" && current.binding.sessionId === session.id
        && JSON.stringify(current.state) === JSON.stringify(state)
        && live && live.lastActivity === session.lastActivity
        && !publicationHeld(live, adoptedPullRequests) && live.state === session.state && noteKeyFor(live) === anchor.noteKey
        ? { binding: current.binding, session: live } : null;
    };
    const current = currentObservation();
    if (!current) return;
    const questionPending = (live: Session) => awaitsOperator(live, this.registry.sessionList())
      || this.registry.completionHeldByQuestion(live);
    // Discovery dialogs and pending reviews can change without lifecycle activity.
    if (questionPending(current.session)) {
      this.setSessionActionWait(attempt.id, "needs_operator", { pickedUpAt }, now);
      return;
    }
    if (snapshot.completion.kind === "pull_request") {
      try {
        const checkout = this.pullRequestWriting.reviewedPublicationCheckout(current.binding, submission);
        if (checkout?.target.base.kind === "unknown") {
          this.blockSessionAction(attempt.id, "capture_failed", "Confirm the intended pull request base before publishing.", now);
          return;
        }
      }
      catch (error) {
        this.blockSessionAction(attempt.id, "capture_failed", String(error), now);
        return;
      }
    }
    if (publicationProbe?.proof && !this.pullRequestWriting.publicationProofStillCurrent(current.binding, publicationProbe)) {
      publicationProbe = null;
      unchangedRepositoryProblem = "The intended pull request base changed while checking for unpublished changes.";
    }
    // Only Pull Request owns a bounded no-change proof retry. Other adapters retain the
    // current settled observation; the existing durable wait preserves this window on restart.
    const proofRetryStartedAt = snapshot.completion.kind === "pull_request"
      ? state.wait === "awaiting_proof" ? state.settledAt ?? now : now
      : undefined;
    // A PR closed without merging can be superseded by a separately verified
    // replacement. Its own publication still counts when there is no replacement.
    const publicationCandidates = () => {
      const receipts = publicationReceipts();
      if (!receipts.length) return adoptedPullRequests;
      let closed: SessionActionAdoptedPullRequest | undefined;
      for (const { prKey } of receipts) {
        const pr = adoptedForReceipt(adoptedPullRequests, prKey);
        if (!pr) continue;
        if (pr.observedState !== "CLOSED") return [pr];
        closed ??= pr;
      }
      return closed ? [closed] : [];
    };
    const decide = () => sessionActionAdapter(snapshot.completion.kind).decide({
      snapshot,
      session,
      anchorTranscriptBytes: anchor.transcriptBytes,
      deliveredAt: anchor.deliveredAt,
      pickedUpAt,
      settledAt: now,
      proofRetryStartedAt,
      now,
      repository,
      adoptedPullRequests: publicationCandidates(),
      capturedHeadOid,
      acceptedContentTreeOid,
      unchangedRepository: publicationProbe?.proof ?? null,
      unchangedRepositoryProblem,
    });
    let decision = decide();
    if (snapshot.completion.kind === "pull_request" && decision.kind === "waiting" && repository?.branch) {
      // A poll hint can wake the first lookup. A settled wait can retry against the
      // publication repository each interval, even when the poller has no candidate.
      const observed = this.observedGateCandidate(current.binding, current.session);
      const settledWait = state.wait === "awaiting_pull_request" || state.wait === "awaiting_proof";
      const automaticLookupDue = (settledWait || (observed && !observed.resolved))
        && now >= (this.nextPullRequestLookupAt.get(attempt.id) ?? 0);
      const stillWaiting = () => {
        const live = currentObservation();
        return live !== null && !questionPending(live.session);
      };
      let adoptedPullRequestKey: string | null = null;
      let adoptedVerifiedBaseSha: string | null = null;
      if ((recheckPullRequest || automaticLookupDue) && stillWaiting()) {
        this.nextPullRequestLookupAt.set(attempt.id, now + WORKFLOW_RESUMPTION_INTERVAL_MS);
        const adopted = await this.pullRequestWriting.adoptBranchPullRequest(current.session, current.binding, delivery.id, stillWaiting);
        if (adopted) {
          adoptedPullRequestKey = adopted.pullRequestKey;
          adoptedVerifiedBaseSha = adopted.verifiedBaseSha;
          adoptedPullRequests = await this.adoptedPullRequestsForAction(
            anchor.deliveredAt, repository, acceptedContentTreeOid !== null, now,
          );
          decision = decide();
          this.registry.refreshInspections();
        }
      }
      if (!stillWaiting()) return;
      if (
        adoptedVerifiedBaseSha
        && adoptedPullRequestKey
        && decision.kind === "complete"
        && decision.continuationExpectation.kind === "pull_request"
        && decision.continuationExpectation.pullRequestKey.toLowerCase() === adoptedPullRequestKey.toLowerCase()
      ) {
        decision = {
          ...decision,
          continuationExpectation: {
            ...decision.continuationExpectation,
            verifiedBaseSha: adoptedVerifiedBaseSha,
          },
        };
      }
    }
    if (decision.kind === "blocked") {
      this.blockSessionAction(attempt.id, decision.code, decision.detail, now);
      return;
    }
    if (decision.kind === "waiting") {
      this.setSessionActionWait(attempt.id, decision.reason, {
        pickedUpAt, settledAt: decision.reason === "awaiting_proof" ? proofRetryStartedAt ?? now : now,
      }, now);
      return;
    }
    // An agent setup task's Pull Request stage: when it publishes, it completes only on a draft
    // pull request (an unchanged checkout completes with none); and, either way, it fails when
    // setup files changed on the default branch without a pull request's merge commit bringing
    // them there (`repoSetupReachedDefault`): setup work that reached it some other way. That is
    // read by content, never by whether the head moved: a head fast-forwarded or rebased onto
    // newer upstream commits with nothing written is not setup work.
    if (snapshot.completion.kind === "pull_request") {
      const setupTask = this.registry.taskForSession(current.session.id, current.session.cwd);
      const settled = decision.continuationExpectation;
      if (setupTask && isRepoSetupTask(setupTask.id) && (settled.kind === "no_change" || settled.kind === "pull_request")) {
        const checkout = repository?.root ?? workflowCheckoutPath(current.binding, current.session) ?? current.session.cwd ?? "";
        let draft: boolean | null = true;
        if (settled.kind === "pull_request") {
          draft = await (this.options.repoSetupPrIsDraft ?? repoSetupPrIsDraft)(settled.pullRequestUrl, checkout).catch(() => null);
          if (!currentObservation()) return;
          if (draft === false) {
            this.repoSetupUnansweredSince.delete(attempt.id);
            this.blockSessionAction(attempt.id, "expectation_unmet", `${REPO_SETUP_STAGE_NOT_DRAFT}: ${settled.pullRequestUrl}`, now);
            return;
          }
        }
        // Neither a draft beside it nor a head back at its base excuses setup work already on the
        // default branch.
        const reached = checkout
          ? await (this.options.repoSetupReachedDefault ?? repoSetupReachedDefault)({ task: setupTask, checkout }).catch(() => "unknown" as const)
          : "unknown";
        if (!currentObservation()) return;
        if (reached === "reached") {
          this.repoSetupUnansweredSince.delete(attempt.id);
          this.blockSessionAction(attempt.id, "expectation_unmet", settled.kind === "pull_request"
            ? `${REPO_SETUP_STAGE_DEFAULT_BRANCH}: setup files changed on the default branch outside ${settled.pullRequestUrl}`
            : `${REPO_SETUP_STAGE_DEFAULT_BRANCH}: setup files changed on the default branch outside this task's pull requests`, now);
          return;
        }
        if (draft === null || reached === "unknown") {
          // GitHub or git did not say: asked again on later passes, and failed once neither has
          // answered for REPO_SETUP_DRAFT_READ_WINDOW_MS. The window opens at the first
          // unanswered setup read itself, never at the ordinary wait for the pull request, which
          // may already be old; a restart opens it again, which only extends it.
          const waiting = settled.kind === "pull_request" ? "awaiting_pull_request" as const : "awaiting_proof" as const;
          const since = this.repoSetupUnansweredSince.get(attempt.id) ?? now;
          this.repoSetupUnansweredSince.set(attempt.id, since);
          if (now - since >= REPO_SETUP_DRAFT_READ_WINDOW_MS) {
            this.repoSetupUnansweredSince.delete(attempt.id);
            this.blockSessionAction(attempt.id, "expectation_unmet",
              draft === null && settled.kind === "pull_request"
                ? `${REPO_SETUP_STAGE_NOT_DRAFT}, and GitHub did not say whether ${settled.pullRequestUrl} is one`
                : `${REPO_SETUP_STAGE_DEFAULT_UNCONFIRMED}: whether setup files changed on the default branch could not be read`, now);
            return;
          }
          this.setSessionActionWait(attempt.id, waiting, { pickedUpAt, settledAt: now }, now);
          return;
        }
        this.repoSetupUnansweredSince.delete(attempt.id);
      }
    }
    const publication = decision.continuationExpectation;
    let expectation = publication;
    let warnings = decision.warnings ?? [];
    if (publication.kind === "pull_request") {
      let readback: PullRequestReadbackResult | null;
      // Branch discovery above can itself have verified this delivery since the sweep began.
      const adoption = this.pullRequestWriting.verifiedAdoption(run.id, delivery.id, publication.pullRequestKey, !!inspector && finalPublication);
      const earliestAdoptionBaseSha = adoption?.baseSha;
      if (!finalPublication && earliestAdoptionBaseSha && publication.verifiedBaseSha && publication.verifiedBaseSha !== earliestAdoptionBaseSha) {
        this.blockSessionAction(attempt.id, "capture_failed", "The pull request base commit changed during publication verification.", now);
        return;
      }
      let readbackVerifiedBaseSha: string | null = earliestAdoptionBaseSha ?? publication.verifiedBaseSha ?? null;
      try {
        const reviewed = this.pullRequestWriting.reviewed(run, binding, submission);
        if (reviewed.kind === "unchanged") {
          this.blockSessionAction(attempt.id, "capture_failed", "The reviewed checkout had no changes to publish. Capture a fresh review.", now);
          return;
        }
        if (finalPublication && adoption) {
          // No later push can change what this delivery published. Never credit the
          // live head for a historical receipt which only recorded the base.
          expectation = { ...publication, expectedHeadOid: adoption.headSha, observedAt: adoption.observedAt,
            verifiedBaseSha: adoption.baseSha, ...(adoption.openingChanges && { openingChanges: adoption.openingChanges }) };
          if (adoption.openingChanges || publication.expectedHeadOid !== adoption.headSha) warnings = [];
          if (adoption.headSha && publication.expectedHeadOid && publication.expectedHeadOid !== adoption.headSha
            && FULL_SHA.test(publication.expectedHeadOid)) {
            expectation.unreviewedHeadOid = publication.expectedHeadOid;
          }
          readback = null;
        } else {
          readback = reviewed.kind === "reviewed"
            ? await this.pullRequestWriting.readback(binding, submission, reviewed.scope,
              publication.pullRequestUrl, publication.expectedHeadOid, publication.acceptedContentTreeOid,
              finalPublication ? { deliveredAt: anchor.deliveredAt, inspector } : undefined) : null;
        }
        if (
          !finalPublication && readback?.kind === "failed"
          && reviewed.kind === "reviewed"
          && repository?.headOid
          && readback.observation?.headOid === repository.headOid
          && publication.acceptedContentTreeOid
          && publishesPostReviewRepairs(resolved.version.completionPolicy)
        ) {
          const firstObservedBaseSha = readback.observation?.baseSha && FULL_SHA.test(readback.observation.baseSha)
            ? readback.observation.baseSha
            : null;
          if (readbackVerifiedBaseSha && firstObservedBaseSha && firstObservedBaseSha !== readbackVerifiedBaseSha) {
            readback = { kind: "failed", detail: "The pull request base commit changed during publication verification." };
          } else {
            const retried = await this.pullRequestWriting.readback(
              binding, submission, reviewed.scope, publication.pullRequestUrl,
              repository.headOid,
            );
            if (retried.kind === "verified") {
              const retriedBaseSha = retried.baseSha && FULL_SHA.test(retried.baseSha) ? retried.baseSha : null;
              const pinnedBaseSha = readbackVerifiedBaseSha ?? firstObservedBaseSha;
              if (pinnedBaseSha && retriedBaseSha && retriedBaseSha !== pinnedBaseSha) {
                readback = { kind: "failed", detail: "The pull request base commit changed during publication verification." };
              } else if (pinnedBaseSha && !retriedBaseSha) {
                readback = { kind: "failed", detail: "The pull request base commit could not be confirmed during publication verification." };
              } else {
                const expectedRepairBaseSha = pinnedBaseSha ?? retriedBaseSha;
                const checkout = this.pullRequestWriting.reviewedPublicationCheckout(binding, submission);
                const resolveOrigin = this.options.resolveGitHubOrigin ?? checkoutGitHubOrigin;
                const originRepo = await resolveOrigin(reviewed.scope.checkout).catch(() => null);
                const verdict = await this.verifyPostReviewRepairProofForRun({
                  runId: run.id,
                  cwd: reviewed.scope.checkout,
                  prKey: publication.pullRequestKey,
                  prUrl: publication.pullRequestUrl,
                  expectedRepository: originRepo,
                  expectedHeadSha: repository.headOid,
                  expectedBase: checkout?.target.base ?? null,
                  expectedBaseRefName: null,
                  expectedBaseSha: expectedRepairBaseSha,
                  expectedPublishedTreeOid: retried.headTreeOid ?? null,
                  reviewedTreeOid: publication.acceptedContentTreeOid,
                  actionDeliveredAt: anchor.deliveredAt,
                  minimumObservedAt: anchor.deliveredAt,
                });
                const refusal = verdict && postReviewRepairRefusal(resolved.version.completionPolicy, verdict);
                if (verdict?.kind === "accepted" && !refusal
                  && (!expectedRepairBaseSha || (verdict.baseSha && verdict.baseSha === expectedRepairBaseSha))) {
                  readback = retried;
                  const confirmedBaseSha = expectedRepairBaseSha ?? verdict.baseSha;
                  if (confirmedBaseSha) {
                    readbackVerifiedBaseSha = confirmedBaseSha;
                    this.store.appendEvent(run.id, "pull_request_repair_verified", {
                      deliveryId: delivery.id,
                      prKey: publication.pullRequestKey,
                      headSha: verdict.headSha,
                      baseRefName: verdict.baseRefName,
                      baseSha: confirmedBaseSha,
                    });
                  }
                } else if (verdict === null || (verdict.kind === "rejected" && verdict.reason === "stale_or_missing_proof")) {
                  readback = {
                    kind: "unavailable",
                    detail: verdict?.detail ?? "Post-review repair proof is temporarily unavailable.",
                  };
                } else if (refusal) {
                  // Say why the later push was not accepted, not only that the content differs.
                  readback = { ...readback, detail: `${readback.detail} ${refusal}` };
                }
              }
            } else if (retried.kind === "unavailable") {
              readback = retried;
            }
          }
        }
      } catch (error) { readback = { kind: "failed", detail: String(error) }; }
      const fresh = currentObservation();
      if (!fresh) return;
      if (questionPending(fresh.session)) {
        this.setSessionActionWait(attempt.id, "needs_operator", { pickedUpAt }, now);
        return;
      }
      if (readback?.kind === "unavailable") {
        this.setSessionActionWait(attempt.id, "awaiting_pull_request", {}, now);
        return;
      }
      if (readback?.kind === "failed") {
        this.blockSessionAction(attempt.id, "capture_failed", readback.detail, now);
        return;
      }
      if (readback?.kind === "verified" && readback.baseSha && FULL_SHA.test(readback.baseSha)) {
        if (!finalPublication && readbackVerifiedBaseSha && readback.baseSha !== readbackVerifiedBaseSha) {
          this.blockSessionAction(attempt.id, "capture_failed", "The pull request base commit changed during publication verification.", now);
          return;
        }
        readbackVerifiedBaseSha = readback.baseSha;
      } else if (!readbackVerifiedBaseSha) {
        const prBaseSha = getInspectorPr(publication.pullRequestKey)?.reviewedBaseSha ?? null;
        if (prBaseSha && FULL_SHA.test(prBaseSha)) readbackVerifiedBaseSha = prBaseSha;
      }
      // A creation hook supplies a ledger row, but only a verified tree establishes
      // publication. Preserve that proof across a restart during continuation capture.
      if (finalPublication && readback?.kind === "verified" && readback.headTreeOid
        && readback.headTreeOid === (readback.openingChanges?.openingTreeOid ?? publication.acceptedContentTreeOid)
        && !publication.mergedContentTreeOid) {
        this.pullRequestWriting.recordAdoption(run.id, delivery.id, publication.pullRequestKey,
          readbackVerifiedBaseSha, readback.headOid, readback.openingChanges);
        if (readback.openingChanges || readback.unreviewedHeadOid
          || (publication.expectedHeadOid && repository?.headOid === readback.headOid)) warnings = [];
      }
      if (readback?.kind === "verified"
        && (readback.headOid !== publication.expectedHeadOid || readback.unreviewedHeadOid || readback.openingChanges)) {
        expectation = {
          ...publication,
          expectedHeadOid: readback.headOid,
          ...(readback.openingChanges && { openingChanges: readback.openingChanges }),
          ...(readback.unreviewedHeadOid ? { unreviewedHeadOid: readback.unreviewedHeadOid } : {}),
          ...(readbackVerifiedBaseSha ? { verifiedBaseSha: readbackVerifiedBaseSha } : {}),
          observedAt: readback.observedAt,
        };
      } else if (readback && readbackVerifiedBaseSha && publication.verifiedBaseSha !== readbackVerifiedBaseSha) {
        expectation = { ...publication, verifiedBaseSha: readbackVerifiedBaseSha };
      }
    }
    this.setSessionActionWait(attempt.id, "capturing", {
      pickedUpAt,
      settledAt: now,
      expectation,
      warnings,
    }, now);
    this.publishRun(run.id);
    await this.captureSessionActionContinuation(attempt.id, now);
  }

  /**
   * Re-observe every action whose completion depends on the adoption ledger.
   *
   * Narrowed by completion kind rather than sweeping everything: a `session_turn` action's
   * decision cannot change because a pull request somewhere moved, and re-deciding it would
   * be work with no possible outcome. Failures are swallowed per attempt for the sweep's
   * reason - one unreadable checkout must not stop the others being looked at.
   */
  private scheduleSessionActionProofCheck(): void {
    const now = Date.now();
    for (const attempt of this.store.listWaitingActionAttempts()) {
      if (!attempt.sessionAction) continue;
      if (!completionWatchesPullRequests(attempt.sessionAction.completion.kind)) continue;
      void this.scheduleSessionActionObservation(attempt.id, now);
    }
  }

  private scheduleSessionActionObservation(attemptId: string, now: number, recheckPullRequest = false): Promise<void> {
    const active = this.sessionActionObservations.get(attemptId);
    if (active) {
      // A sweep can skip work already in progress. An explicit recheck still owes a branch
      // lookup if the attempt is waiting when the active observation finishes.
      if (recheckPullRequest) active.pendingRecheckAt = now;
      return Promise.resolve();
    }

    const observation: { pendingRecheckAt: number | null } = { pendingRecheckAt: null };
    this.sessionActionObservations.set(attemptId, observation);
    const task = (async () => {
      try {
        let observedAt: number | null = now;
        let recheck = recheckPullRequest;
        while (observedAt !== null && !this.stopping) {
          try {
            await this.observeSessionAction(attemptId, this.registry.sessionList(), observedAt, recheck);
          } catch (error) {
            workflowLog("error", {
              event: "session_action_observe_failed",
              call: attemptId,
              error: error instanceof Error ? error.name : "unknown",
            });
          }
          observedAt = observation.pendingRecheckAt;
          observation.pendingRecheckAt = null;
          recheck = true;
        }
      } finally {
        this.sessionActionObservations.delete(attemptId);
      }
    })();
    this.trackBackgroundTask(task);
    return task;
  }

  /**
   * The adoption ledger, narrowed to what a completion proof may consider.
   *
   * Read fresh on every decision rather than cached: the poller writes to it from its own
   * timer, and a cached copy is exactly how an action would keep waiting for a head that had
   * already arrived.
   *
   * Recent retirements preserve closures observed during this action. Earlier merges on the
   * checkout's branch remain candidates too: publication may predate a later completion turn.
   * Resolve identity once per root and merged trees only for this repository and branch.
   */
  private async adoptedPullRequestsForAction(
    observedSince: number,
    repository: SessionActionRepositoryFacts | null,
    resolvePublishedTrees: boolean,
    now: number,
  ): Promise<readonly SessionActionAdoptedPullRequest[]> {
    if (this.options.adoptedPullRequests) return this.options.adoptedPullRequests();
    // Missing-object cooldowns expire independently of the bounded successful-tree cache.
    // Otherwise a history larger than that cache retries every missing object on every scan.
    for (const [key, retryAt] of this.publicationTreeRetryAt) {
      if (retryAt <= now) this.publicationTreeRetryAt.delete(key);
    }
    // One git call per DISTINCT root, not per pull request: several open pull requests on one
    // repository are the ordinary case, and this runs on the settle path of every waiting
    // action.
    const identities = new Map<string, string | null>();
    const identify = async (root: string | null): Promise<string | null> => {
      if (!root) return null;
      if (!identities.has(root)) {
        identities.set(root, await (this.options.readRepositoryId ?? readWorkflowRepositoryId)(root));
      }
      return identities.get(root) ?? null;
    };
    // Page retained merges without discarding older proof. Resolve sequentially so a reused
    // branch cannot launch one Git process per historical PR in a single settle check.
    const adopted: SessionActionAdoptedPullRequest[] = [];
    let after: { adoptedAt: number; key: string } | null = null;
    for (;;) {
      const rows = loadAdoptedInspectorPrsSince(observedSince, repository?.branch ?? null, after);
      if (!rows.length) return adopted;
      for (const pr of rows) {
        const repositoryRoot = await identify(pr.repoRoot);
        let mergedContentTreeOid: string | null = null;
        if (resolvePublishedTrees && pr.observedState === "MERGED" && pr.observedHeadSha && repository
          && repositoryRoot === repository.repositoryId && pr.headRefName === repository.branch) {
          const key = JSON.stringify([repository.repositoryId, pr.observedHeadSha]);
          let treeOid = this.publicationTrees.get(key) ?? null;
          if (!treeOid && !this.publicationTreeRetryAt.has(key)) {
            let pending = this.pendingPublicationTrees.get(key);
            if (!pending) {
              pending = (this.options.resolveCommitTree ?? resolveCommitTree)(repository.root, pr.observedHeadSha).catch(error => {
                workflowLog("warn", { event: "session_action_publication_tree_unavailable", call: pr.key,
                  state: pr.observedHeadSha,
                  error: error instanceof Error ? ("code" in error && typeof error.code === "string" ? error.code : error.name) : "unknown" });
                return null;
              });
              this.pendingPublicationTrees.set(key, pending);
            }
            try {
              treeOid = await pending;
              if (!treeOid) this.publicationTreeRetryAt.set(key, now + 60_000);
            } finally {
              if (this.pendingPublicationTrees.get(key) === pending) this.pendingPublicationTrees.delete(key);
            }
          }
          mergedContentTreeOid = treeOid;
          if (treeOid) {
            this.publicationTreeRetryAt.delete(key);
            this.publicationTrees.delete(key);
            this.publicationTrees.set(key, treeOid);
            if (this.publicationTrees.size > 256) this.publicationTrees.delete(this.publicationTrees.keys().next().value!);
          }
        }
        adopted.push({
          mergedContentTreeOid,
          key: pr.key,
          url: pr.url,
          number: pr.number,
          repositoryRoot,
          branch: pr.headRefName,
          observedHeadOid: pr.observedHeadSha,
          observedState: pr.observedState,
          observedAt: pr.observedAt,
          sessionId: pr.sessionId,
          adoptedAt: pr.adoptedAt,
          checkout: pr.cwd,
        });
      }
      after = rows[rows.length - 1]!;
    }
  }

  /**
   * The commit a captured child segment holds, as a full object id.
   *
   * Null whenever that cannot be established - the context will not parse, the repository is
   * unreadable, or the stored abbreviation names no single commit. Every caller treats null as
   * "not proven", which keeps the action waiting rather than sealing a continuation whose
   * commit nobody could name.
   */
  private async capturedContinuationHead(
    child: WorkflowSubmission,
    repositoryRoot: string | null,
  ): Promise<string | null> {
    const context = WorkflowContextSnapshotSchema.safeParse(child.context);
    const headSha = context.success ? capturedHead(context.data.evidence) : null;
    if (!headSha || !repositoryRoot) return null;
    const resolve = this.options.resolveCommit ?? resolveCapturedCommit;
    return resolve(repositoryRoot, headSha).catch(() => null);
  }

  /**
   * When the session picked this packet up, or null when nothing proves it did.
   *
   * The transcript is the strong signal and the only one the SWEEP can use: bytes written
   * past the offset recorded at send are durable, survive a restart, and cannot be produced
   * by anything except the session writing. It is compared against the anchor rather than
   * against "now", which is what makes a pre-send idle unable to satisfy it.
   *
   * An activity TIMESTAMP after the send is deliberately NOT accepted here, and that is the
   * subtle one. A turn that was already in flight when the packet was typed ends with its own
   * activity update and its own idle transition - strictly after the anchor, and about work
   * the action had nothing to do with. Sampling that on a sweep would satisfy pickup and
   * settle in the same instant, completing an action nobody had read. Reaching an ACTIVE
   * state after the anchor is the honest fallback, and it is recorded by
   * `noteSessionActionActivity` off the session lifecycle stream, which sees every transition
   * rather than whatever a fifteen-second sweep happens to land on.
   */
  private sessionActionPickup(session: Session, state: SessionActionAttemptState): number | null {
    const anchor = state.anchor;
    if (!anchor || anchor.transcriptBytes === null) return null;
    const transcript = sessionMessages(session);
    const size = transcript ? transcript.read.size(transcript.path) : null;
    return size !== null && size > anchor.transcriptBytes ? anchor.deliveredAt : null;
  }

  /**
   * Record pickup and restart a proof retry when the bound session goes ACTIVE.
   *
   * Driven by the registry's own session stream - the existing lifecycle source, not a second
   * poller - because a turn can start and finish between two sweeps. A sampled observer would
   * miss that entirely on a harness with no readable transcript, and the action would wait
   * forever for proof that had already come and gone.
   *
   * `agentActive` and a `lastActivity` past the anchor are both required. Active alone could
   * be a turn already running when the packet landed; a timestamp alone is what that same
   * turn's completion produces.
   */
  private noteSessionActionActivity(session: Session): void {
    if (!agentActive(session)) return;
    for (const attempt of this.store.waitingActionAttemptsForSession(session.id)) {
      const state = this.store.sessionActionState(attempt);
      if (!state?.anchor) continue;
      if (noteKeyFor(session) !== state.anchor.noteKey) continue;
      const activity = session.lastActivity ?? null;
      if (activity === null || activity <= state.anchor.deliveredAt) continue;
      if (state.pickedUpAt !== null) {
        // A short turn can begin and end between sweeps. Preserve the original pickup
        // and delivery anchor, but let its next settled sweep start a fresh retry window.
        if (state.wait === "awaiting_proof" && activity > (state.settledAt ?? state.pickedUpAt)) {
          this.store.updateSessionActionState(attempt.id, { ...state, wait: "working", settledAt: null });
        }
        continue;
      }
      this.store.updateSessionActionState(attempt.id, {
        ...state,
        wait: "working",
        pickedUpAt: activity,
      });
      this.store.appendEvent(
        this.store.getSubmission(attempt.submissionId)?.runId ?? "",
        "session_action_picked_up",
        { attemptId: attempt.id, nodeId: attempt.nodeId, at: activity },
      );
    }
  }

  // The capture lock serializes all captures for a conversation. Observers of the same
  // action must share its capture, since queuing a second one behind it sees an inactive child.
  private async captureSessionActionContinuation(attemptId: string, now: number): Promise<void> {
    const pending = this.pendingActionContinuations.get(attemptId);
    if (pending) return pending;
    const capture = this.captureReservedActionContinuation(attemptId, now);
    this.pendingActionContinuations.set(attemptId, capture);
    try {
      await capture;
    } finally {
      this.pendingActionContinuations.delete(attemptId);
    }
  }

  /**
   * Reserve, capture, and activate the child evidence segment one completed action earns.
   *
   * Reservation is its own transaction and commits FIRST, so `(run, round, segment + 1)` is a
   * database fact before git or a model is asked anything. Capture then fills that reserved
   * row, and the attempt-plus-receipt commit happens in one more transaction. A crash at any
   * of the three boundaries resumes the same reservation rather than opening a second one.
   */
  private async captureReservedActionContinuation(attemptId: string, now: number): Promise<void> {
    const resolved = this.resolveSessionAction(attemptId);
    if (!resolved) return;
    const { attempt, submission, binding } = resolved;
    const reservation = this.store.reserveSessionActionContinuation({
      attemptId: attempt.id,
      submissionId: randomUUID(),
      // Idempotent on the PARENT's identity, which exists before the child does. Two
      // overlapping sweeps, or a restart mid-capture, resolve to the same reserved row.
      triggerKey: `session_action:${attempt.id}:${submission.evidenceFingerprint}`,
      now,
    });
    if (!reservation.ok) {
      if (reservation.reason === "parent_superseded" || reservation.reason === "already_continued") {
        this.setSessionActionWait(attempt.id, "awaiting_proof", {}, now);
      }
      return;
    }
    const child = reservation.submission;
    this.publishRun(child.runId);
    const run = this.store.getRun(child.runId);
    if (!run) return;
    // A child that is already captured cannot be captured again - the capture guard requires
    // the run and the submission to both be `capturing`, and a completed capture left neither.
    // It gets here when a previous pass captured the evidence and the adapter did not seal it,
    // which can happen when the daemon stopped between capture and completion. The observer
    // has since re-decided against the head this child actually holds, so the only thing left
    // to do is re-check that fresh expectation against the evidence that exists.
    // Without this the run would sit in `awaiting_proof` forever, re-reserving a row it could
    // never refill.
    if (child.status !== "capturing") {
      if (await this.sealCapturedContinuation(attempt.id, child)) return;
      workflowLog("error", {
        event: "session_action_continuation_unsealed",
        call: attempt.id,
        error: child.status,
      });
      return;
    }
    const captured = await this.captureAndActivate(
      binding,
      run,
      child,
      // No previous fingerprint and `allowUnchanged`: an action may legitimately change only
      // remote or conversation state, so an unchanged checkout is a real outcome rather than
      // the refusal an unchanged REPAIR round is. The repair loop's nudge machinery must not
      // fire for it.
      undefined,
      true,
    );
    if (!captured.ok) {
      workflowLog("error", {
        event: "session_action_continuation_failed",
        call: attempt.id,
        error: captured.reason,
      });
    }
    this.publishRun(child.runId);
  }

  /**
   * Validate the captured evidence and, if it satisfies the adapter, close the attempt and
   * seed its `complete` route. Returns false when the graph must NOT advance.
   *
   * Extracted because it has two callers, and the second is the one that matters: a daemon
   * that stopped between "the child's evidence is durable" and "the receipt is written" leaves
   * a captured child with a still-waiting attempt. Re-capturing that is not an option - the
   * capture guard requires the run and submission to be `capturing`, and neither is any more -
   * so recovery has to be able to seal an already-captured child directly.
   */
  private async prepareSessionActionContinuation(
    child: WorkflowSubmission,
    resolved: ReturnType<WorkflowManager["resolveSessionAction"]>,
  ): Promise<false | (() => boolean)> {
    if (!resolved || resolved.submission.id !== child.parentSubmissionId
      || (resolved.state.continuationSubmissionId && resolved.state.continuationSubmissionId !== child.id)) return false;
    const { attempt, snapshot, version, node, binding, state } = resolved;
    const expectation = state.expectation ?? { kind: "none" as const };
    const adapter = sessionActionAdapter(snapshot.completion.kind);
    const repositoryRoot = binding.sessionRepoRoot ?? null;
    const context = WorkflowContextSnapshotSchema.safeParse(child.context);
    if (!context.success) {
      this.blockSessionAction(attempt.id, "capture_failed",
        "The continuation evidence could not be read back after capture.", Date.now());
      return false;
    }
    const capturedHeadOid = await this.capturedContinuationHead(child, repositoryRoot);
    const capturedCommitTreeOid = capturedHeadOid && repositoryRoot
      ? await (this.options.resolveCommitTree ?? resolveCommitTree)(
          repositoryRoot,
          capturedHeadOid,
        ).catch(() => null)
      : null;
    const capture: SessionActionCaptureFacts = {
      context: context.data,
      capturedHeadOid,
      capturedCommitTreeOid,
    };
    const validation = adapter.validateCapture(expectation, capture);
    if (validation?.kind === "blocked") {
      this.blockSessionAction(attempt.id, validation.code, validation.detail, Date.now());
      return false;
    }
    if (validation?.kind === "waiting") {
      // Deliberately a WAIT rather than a block when the expectation has simply not been met
      // yet: the child row stays reserved, nothing downstream activates, and the next sweep
      // re-checks. A block here would end a run for a race.
      this.setSessionActionWait(attempt.id, "awaiting_proof", {}, Date.now());
      this.store.appendEvent(child.runId, "session_action_expectation_unmet", {
        attemptId: attempt.id,
        submissionId: child.id,
        detail: validation.detail,
      }, Date.now());
      return false;
    }
    const completedPublication = expectation.kind === "pull_request" && state.deliveryId
      && publicationEndsWorkflow(version, node.id)
      && this.pullRequestWriting.verifiedAdoption(child.runId, state.deliveryId, expectation.pullRequestKey, version.completionPolicy.kind === "inspector");
    const holdCompletion = (): boolean => {
      // Validation awaited Git. Reattachment can cancel this attempt before
      // either this check or the final continuation commit.
      if (this.store.getAttempt(attempt.id)?.state !== "waiting") return true;
      const live = binding.sessionId ? this.registry.getSession(binding.sessionId) : undefined;
      if (!live) return false;
      const needsOperator = reportBucket(live, this.registry.sessionList()) === "needs-you"
        || this.registry.completionHeldByQuestion(live);
      if (!needsOperator && !(snapshot.completion.kind === "pull_request" && !completedPublication && (hasBlocker(live) || isAwaiting(live)))) return false;
      const heldAt = Date.now();
      this.setSessionActionWait(attempt.id, needsOperator ? "needs_operator" : "working", {}, heldAt);
      this.store.setRunState(child.runId, "waiting_for_action", "session_action", {
        nodeId: attempt.nodeId,
        attemptId: attempt.id,
        deliveryId: state.deliveryId,
      }, heldAt);
      return true;
    };
    if (holdCompletion()) return false;
    // The publisher can keep editing after opening the PR. Comparing a later checkout
    // with a verified publication must not ask the session to run the review again.
    const laterCheckout = completedPublication && expectation.kind === "pull_request" && capturedHeadOid && capturedCommitTreeOid
      && capturedHeadOid !== completedPublication.headSha && capturedCommitTreeOid !== expectation.acceptedContentTreeOid;
    const warnings = validation?.kind === "warning" && !laterCheckout ? [validation.warning] : [];
    const receipts = sessionActionCompleteEdges(version.graph, node.id).map((edge) => ({
      edgeId: edge.id,
      payload: workflowJson({
        outcome: "complete",
        action: snapshot.name,
        nodeId: node.id,
        completion: snapshot.completion.kind,
      }),
    }));
    return () => {
      if (holdCompletion()) return false;
      return Boolean(this.store.completeSessionActionContinuation({
        attemptId: attempt.id,
        submissionId: child.id,
        receipts,
        warnings,
        now: Date.now(),
      }));
    };
  }

  private trackBackgroundTask(task: Promise<void>): void {
    this.backgroundTasks.add(task);
    void task.then(
      () => this.backgroundTasks.delete(task),
      () => this.backgroundTasks.delete(task),
    );
  }

  /**
   * Which skill this packet's first line has to still resolve to, or null when it names none.
   *
   * The two kinds answer from different places on purpose. A `pr_handoff` was produced by the
   * completion policy, which knows only one skill, so the id is the constant. A `session_action`
   * carries whatever its published snapshot named - including nothing, which is the ordinary
   * case for an operator's own action.
   */
  private deliverySkillId(delivery: WorkflowDelivery): string | null {
    if (delivery.kind === "pr_handoff") return PULL_REQUEST_SKILL;
    if (delivery.kind !== "session_action" || !delivery.nodeAttemptId) return null;
    return this.store.getAttempt(delivery.nodeAttemptId)?.sessionAction?.requiredSkillId ?? null;
  }

  private deliveryBlock(delivery: WorkflowDelivery, expectedPane?: string | null): string | null {
    if (transferForNote(delivery.noteKey)) return TRANSFER_HOLD_REASON;
    const run = this.store.getRun(delivery.runId);
    if (!run || runIsTerminal(run)) return "run_terminal";
    const binding = run ? this.store.getBinding(run.bindingId) : null;
    if (!binding || binding.state !== "active") return "binding_not_active";
    if (binding.noteKey !== delivery.noteKey) return "conversation_changed";
    if (binding.sessionId !== delivery.sessionId
      || this.store.bindingOwnerRefusal(binding, delivery.sessionId, delivery.noteKey)) return "session_retargeted";
    const session = this.registry.getSession(delivery.sessionId);
    if (!session || session.state === "exited") return "session_unavailable";
    if (noteKeyFor(session) !== delivery.noteKey) return "conversation_changed";
    // The SECOND required-skill gate, and the reason there are two: the packet was rendered
    // when it was prepared, and a skill can be switched off, uninstalled or re-linked between
    // then and the write. Re-resolving here and comparing the prefix is what stops a prepared
    // packet invoking a command that no longer means what it did.
    //
    // ONE check over both delivery kinds, because the rule is one rule. Where the required
    // skill comes FROM differs and that is the whole difference: a legacy PR handoff is
    // hard-wired to the pull-request skill by the completion policy that produced it, while an
    // action reads its ATTEMPT's frozen snapshot - never the live library, so an edit to the
    // action cannot change what an in-flight run demands.
    const attempt = delivery.kind === "session_action" && delivery.nodeAttemptId
      ? this.store.getAttempt(delivery.nodeAttemptId) : null;
    if (delivery.kind === "pull_request_draft_capture_repair" || delivery.kind === "pull_request_draft_preflight"
      || hasObsoletePublicationInstructions(delivery.payload, attempt?.sessionAction?.promptMarkdown)) {
      return REVIEW_REQUIRED.obsolete;
    }
    if (delivery.kind === "evidence_capture_repair") {
      const latest = this.store.latestSubmission(run.id);
      if (latest?.id !== delivery.submissionId || !this.automaticEvidencePreparation(binding, latest)) {
        return "evidence_repair_superseded";
      }
    }
    if (delivery.kind === "session_action") {
      if (!attempt || attempt.state !== "waiting" || !attempt.sessionAction) {
        return "session_action_not_waiting";
      }
    }
    let invokesSkill = true;
    if (this.pullRequestWriting.isPublicationDelivery(delivery)) {
      const submission = this.store.getSubmission(delivery.submissionId);
      if (!submission || submission.round < this.store.reviewStartRound(run.id)) return "pull_request_review_missing";
      try {
        const review = this.pullRequestWriting.reviewed(run, binding, submission);
        const completionKind = attempt?.sessionAction?.completion.kind;
        this.pullRequestWriting.reviewedPublicationCheckout(binding, submission);
        invokesSkill = !acknowledgesUnchangedCheckout(completionKind, review);
      }
      catch (error) { return String(error); }
    }
    const requiredSkillId = invokesSkill ? this.deliverySkillId(delivery) : null;
    if (requiredSkillId) {
      const required = this.requireSkill(session, requiredSkillId);
      if (!required.ok) return "required_skill_unavailable";
      if (!delivery.payload.startsWith(`${required.command}\n`)) {
        return "required_skill_invocation_stale";
      }
    }
    if (expectedPane !== undefined && paneToken(session) !== expectedPane) return "pane_recreated";
    if (this.registry.sessionResetInProgress(session.id)) return "reset_in_progress";
    const config = getWorkflowPolicy();
    if (!config.liveEnabled || !repoAllowlisted(session.cwd, session.repoRoot, config.repoAllowlist)) {
      return "live_not_authorized";
    }
    return this.registry.promptResourceBlockerForSession(session.id);
  }

  /**
   * Hold a packet behind the sibling review currently using the conversation's turn.
   *
   * The packet stays `prepared`, which is exactly what it is: rendered, authorized, and not
   * typed. Nothing is refused and nothing is discarded, so when the hold clears the same
   * bytes are sent - `prepareDelivery` is content-addressed, and re-offering a prepared
   * packet is the path daemon restart already uses.
   *
   * A session action additionally records `queued_for_conversation` on its waiting attempt,
   * which is what puts the wait on the run's chip and in its detail rather than leaving an
   * operator looking at a review that appears to be doing nothing.
   */
  private queueDeliveryBehind(delivery: WorkflowDelivery, hold: WorkflowDelivery): void {
    const now = Date.now();
    if (delivery.kind === "session_action" && delivery.nodeAttemptId) {
      const attempt = this.store.getAttempt(delivery.nodeAttemptId);
      const state = attempt ? this.store.sessionActionState(attempt) : null;
      if (attempt?.state === "waiting" && state?.wait !== "queued_for_conversation") {
        this.setSessionActionWait(attempt.id, "queued_for_conversation", {}, now);
      }
    }
    // Once per hold episode. The re-offer sweep runs on ordinary session activity, so an
    // unguarded append would write an event every couple of seconds for as long as a
    // repository waits its turn.
    if (this.queuedDeliveries.has(delivery.id)) return;
    this.queuedDeliveries.add(delivery.id);
    this.store.appendEvent(delivery.runId, "delivery_queued", {
      deliveryId: delivery.id,
      kind: delivery.kind,
      heldByRunId: hold.runId,
      heldByDeliveryId: hold.id,
    }, now);
    this.publishRun(delivery.runId);
  }

  /**
   * Drop queued ids the queue has no further claim on, BY DELIVERY rather than by binding.
   *
   * Keyed the way the set itself is keyed, which is the whole point. The re-offer sweep below
   * reaches deliveries through active bindings and their non-terminal runs, so a run that went
   * terminal while one of its packets waited - its binding archived, its run cancelled, while
   * a sibling repository still owned the pane - is never walked again, and its id would sit in
   * the set for the life of the process. Asking each id about its own delivery has no such
   * blind spot: a delivery that was cancelled with its run, or vanished with a reset, drops
   * here.
   *
   * Cheap when there is nothing queued, which is nearly always: an empty set iterates zero
   * times, and a non-empty one holds one entry per packet currently waiting its turn across
   * the whole fleet. It runs before the sweep's own early return so a conversation that has
   * dropped back to a single binding still gets its ids cleaned up.
   */
  private pruneQueuedDeliveries(): void {
    for (const id of this.queuedDeliveries) {
      const delivery = this.store.getDelivery(id);
      if (!delivery || delivery.state !== "prepared") this.queuedDeliveries.delete(id);
    }
  }

  /**
   * Re-offer the packets this conversation's other reviews are holding.
   *
   * Called wherever a hold can end - a turn moving on, a repair being resubmitted - and cheap
   * enough to call on ordinary session activity because it leaves immediately for any
   * conversation with one active binding.
   *
   * Strictly the packets THIS process queued, never every prepared one. `prepared` is also
   * the resting state of a Preview packet and of packets whose own conditions have not been
   * met, and `recoverWaitingDeliveries` decides which of those may be sent with a much
   * narrower rule than this sweep could restate. Re-offering an arbitrary prepared packet
   * here would send one that rule deliberately holds.
   *
   * That is also why nothing needs to survive a restart. Recovery re-offers what it allows,
   * each offer passes back through `conversationDeliveryHold`, and a packet still behind a
   * sibling re-enters the queue there - the queue re-derived from persisted state rather
   * than remembered.
   *
   * It re-offers rather than decides: `deliverPrepared` re-runs the consent gate and asks
   * `conversationDeliveryHold` again, so a packet re-offered while the pane is still busy
   * simply queues again.
   */
  private scheduleQueuedDeliveries(noteKey: string): void {
    this.pruneQueuedDeliveries();
    const bindings = this.store.activeBindingsForNote(noteKey);
    if (bindings.length < 2) return;
    for (const binding of bindings) {
      if (binding.deliveryMode !== "live") continue;
      const run = this.store.activeRunForBinding(binding.id);
      if (!run || runIsTerminal(run)) continue;
      for (const delivery of this.store.listDeliveries(run.id)) {
        if (!this.queuedDeliveries.has(delivery.id)) continue;
        this.schedulePreparedDelivery(delivery.id);
      }
    }
  }

  private inspectorFeedbackIsCurrent(delivery: WorkflowDelivery, run = this.store.getRun(delivery.runId)): boolean {
    const gate = run ? this.gateState(run) : null;
    return Boolean(run && this.store.latestSubmission(run.id)?.id === delivery.submissionId
      && gate?.waitReason === "findings" && gate.targetHeadSha
      && gate.targetHeadSha === gate.failedHeadSha
      && (gate.observedHeadSha === null || gate.observedHeadSha === gate.failedHeadSha));
  }

  /** When each setup Pull Request stage's draft or default-branch read first went unanswered. */
  private readonly repoSetupUnansweredSince = new Map<string, number>();

  /** Setup Pull Request packets whose pre-push check passed when they were just prepared. */
  private readonly repoSetupPrePushChecked = new Set<string>();

  /**
   * Why an agent setup task's Pull Request packet must not be sent now, or null: the same
   * pre-push check its preparation ran, for the push recorded with it (`setupPush`), against the
   * checkout as it stands at send time. Only a packet that recorded a push reaches here.
   */
  private async repoSetupSendProblem(sessionId: string, attemptId: string, setupPush: { branch: string | null }): Promise<string | null> {
    const resolved = this.resolveSessionAction(attemptId);
    if (!resolved || resolved.snapshot.completion.kind !== "pull_request") return null;
    const session = this.registry.getSession(sessionId);
    const setupTask = session ? this.registry.taskForSession(session.id, session.cwd) : undefined;
    if (!session || !setupTask || !isRepoSetupTask(setupTask.id)) return null;
    const checkout = workflowCheckoutPath(resolved.binding, session) ?? session.cwd;
    if (!checkout) return REPO_SETUP_STAGE_DEFAULT_UNCONFIRMED;
    // The branch recorded with the prepared packet is what the agent will be told to push, so that
    // is the branch checked. A checkout that has since moved to another branch makes it stale.
    const named = setupPush.branch;
    const head = await (this.options.readRepositoryHead ?? readWorkflowRepositoryHead)(checkout).catch(() => null);
    if (named !== null && head?.branch !== named) return REPO_SETUP_STAGE_BRANCH_MOVED;
    return (this.options.repoSetupPrePush ?? repoSetupPrePushProblem)({ checkout, branch: named ?? head?.branch ?? null })
      .catch(() => REPO_SETUP_STAGE_DEFAULT_UNCONFIRMED);
  }

  private async deliverPrepared(deliveryId: string, explicitRetry: boolean): Promise<void> {
    // Consumed first, before any early return: the mark vouches only for the send that follows
    // preparation at once. A send deferred by a pause, a block or a stop leaves no mark behind,
    // so the later send checks the setup push again.
    const setupPrePushJustChecked = this.repoSetupPrePushChecked.delete(deliveryId);
    const delivery = this.store.getDelivery(deliveryId);
    if (!delivery || transferForNote(delivery.noteKey)) return;
    if (delivery.state !== "prepared" && !(explicitRetry && delivery.state === "refused")) return;
    // Left `prepared` for the next daemon, whose recovery offers it once. See `stop()`.
    if (this.stopping) return;
    // As on restart, retain obsolete Inspector packets unsent. A sibling hold or pause can
    // outlive the failed head; releasing it must not inject old feedback or block the new review.
    if (delivery.kind === "inspector_feedback" && !this.inspectorFeedbackIsCurrent(delivery)) {
      this.queuedDeliveries.delete(delivery.id);
      this.pausedDeliveries.delete(delivery.id);
      return;
    }
    // The operator paused this session. Not a refusal: the packet stays `prepared`, the run is
    // left as it is, and the same bytes are offered again the moment the pause lifts (the
    // `session_upsert` arm of the subscription). A restart re-offers prepared packets anyway,
    // and lands back here while the pause still stands.
    if (this.registry.getSession(delivery.sessionId)?.pause) {
      this.pausedDeliveries.add(delivery.id);
      return;
    }
    this.pausedDeliveries.delete(delivery.id);
    let initialBlock = this.deliveryBlock(delivery);
    if (!initialBlock && this.pullRequestWriting.isPublicationDelivery(delivery)) {
      // A prepared packet can survive a restart or wait behind another review. Verify
      // the actual checkout again before authorizing a prompt that can publish it.
      const snapshot = this.store.submissionForRepositoryProbe(delivery.submissionId)?.probeEvidence;
      const run = this.store.getRun(delivery.runId);
      const binding = run && this.store.getBinding(run.bindingId);
      const session = this.registry.getSession(delivery.sessionId);
      const checkout = session && binding && workflowCheckoutPath(binding, session);
      if (!snapshot || !checkout) {
        initialBlock = REVIEW_REQUIRED.unverified;
      } else {
        let lookupFailed = false;
        const failedLookup = (error: unknown) => {
          lookupFailed = !(error instanceof InvalidCapturedCommit);
          return null;
        };
        const head = snapshot.headOid === undefined && snapshot.headSha
          ? await (this.options.resolveCommit ?? resolveCapturedCommit)(checkout, snapshot.headSha).catch(failedLookup)
          : snapshot.headOid;
        // A legacy clean review may have recorded only a commit. Resolve its tree
        // from Git, never from whatever files are in the checkout now.
        const tree = snapshot.contentTreeOid ?? (head && snapshot.headOid === undefined
          && snapshot.workingTreeStatusDigest === workingTreeStatusDigest([])
          ? await (this.options.resolveCommitTree ?? resolveCommitTree)(checkout, head).catch(failedLookup) : null);
        const current = await (this.options.readPublishedCheckout ?? captureWorktreeTree)(checkout).catch(() => null);
        const still = this.store.getDelivery(delivery.id);
        if (!still || still.state !== delivery.state || this.stopping || this.store.currentRoundReattachment(delivery.runId)) return;
        initialBlock = this.deliveryBlock(still);
        if (!initialBlock && (!current || !head || current.headOid !== head || current.treeOid !== tree)) {
          // A confirmed mismatch still wins if the other legacy lookup failed.
          if (current && ((head && current.headOid !== head) || (tree && current.treeOid !== tree))) {
            initialBlock = REVIEW_REQUIRED.checkoutChanged;
          } else if (lookupFailed || (!current && head && tree)) {
            initialBlock = "The checkout could not be read. Retry when it is available.";
          } else {
            initialBlock = REVIEW_REQUIRED.unverified;
          }
        }
      }
    }
    if (initialBlock) {
      const retainPrepared = [
        "binding_not_active",
        "conversation_changed",
        "session_retargeted",
        "session_unavailable",
      ].includes(initialBlock);
      if (!retainPrepared) {
        const refused = this.store.refuseDeliveryBeforeSend(
          delivery.id,
          initialBlock,
          explicitRetry,
        );
        if (!refused) return;
      }
      this.store.setRunState(
        delivery.runId,
        "blocked",
        "delivery_blocked",
        (this.deliveryGateState(delivery) as unknown as WorkflowJson | null) ?? {
          deliveryId: delivery.id,
          reason: initialBlock,
        },
      );
      this.store.appendEvent(delivery.runId, "delivery_refused", {
        deliveryId: delivery.id,
        reason: initialBlock,
        writeAttempted: false,
      });
      this.publishRun(delivery.runId);
      return;
    }
    const actionAttemptId = delivery.kind === "session_action" ? delivery.nodeAttemptId : null;
    // An agent setup task's Pull Request packet asks for a push. Unless its pre-push check passed
    // for this very send, `origin` and the branch it names are checked again before it is typed:
    // a packet held by a pause or a restart must not ask for a push the stage would now refuse.
    // Every other packet is untouched and never waits here.
    const setupPush = actionAttemptId ? this.resolveSessionAction(actionAttemptId)?.state.setupPush ?? null : null;
    // A setup packet prepared by an earlier build carries the setup instruction but no recorded
    // push, so its push cannot be established here. It fails closed rather than being sent
    // unchecked: refused, for a fresh action that records its push.
    const unrecordedSetupPush = actionAttemptId !== null && setupPush === null && delivery.payload.includes(REPO_SETUP_PACKET_HEADING);
    if (actionAttemptId && (setupPush || unrecordedSetupPush) && !setupPrePushJustChecked) {
      const problem = setupPush
        ? await this.repoSetupSendProblem(delivery.sessionId, actionAttemptId, setupPush)
        : REPO_SETUP_STAGE_PUSH_UNRECORDED;
      const still = this.store.getDelivery(delivery.id);
      if (!still || (still.state !== "prepared" && !(explicitRetry && still.state === "refused"))) return;
      if (problem) {
        if (this.store.refuseDeliveryBeforeSend(delivery.id, problem, explicitRetry)) {
          this.blockSessionAction(actionAttemptId, "expectation_unmet", problem);
        }
        return;
      }
    }
    const readDeliveryDecisionError = () => {
      const action = actionAttemptId ? this.resolveSessionAction(actionAttemptId) : null;
      if (action) return this.sessionActionDecisionError(action);
      if (delivery.kind !== "persona_feedback"
          || this.store.submissionRequiresOperatorDecisionRefresh(delivery.runId, delivery.submissionId)) return null;
      const run = this.store.getRun(delivery.runId);
      const binding = run ? this.store.getBinding(run.bindingId) : null;
      const submission = this.store.latestSubmission(delivery.runId);
      if (!run || !binding || submission?.id !== delivery.submissionId) return null;
      const version = this.store.getWorkflowVersionById(run.workflowVersionId);
      if (!version?.graph.nodes.some(node => node.kind === "persona"
        && PersonaVerdictSchema.safeParse(this.store.latestAttemptForNode(submission.id, node.id)?.verdict)
          .data?.verdict === "fail")) return null;
      return this.operatorAnswersFreshness(run, binding, submission)?.message ?? null;
    };
    const retireStaleDelivery = (error: string, neverPasted: boolean) => {
      if (actionAttemptId) return this.holdSessionActionForOperatorDecisions(delivery.runId, delivery.submissionId,
        error, { attemptId: actionAttemptId, ...(neverPasted ? { refusedDeliveryId: delivery.id } : {}) });
      if (!this.store.retireUnsentDecisionFeedback(delivery.id, error, neverPasted)) return false;
      this.queuedDeliveries.delete(delivery.id);
      this.scheduleWaitingDelivery(delivery.submissionId);
      this.scheduleQueuedDeliveries(delivery.noteKey);
      this.publishRun(delivery.runId);
      return true;
    };
    let staleDecisions = readDeliveryDecisionError();
    if (staleDecisions !== null) {
      retireStaleDelivery(staleDecisions, false);
      return;
    }
    // AFTER the consent gate and before the first byte. A packet that is going to be refused
    // should be refused now rather than after waiting its turn, and a packet that is going to
    // be typed must not be typed while a sibling repository's review still owns the turn.
    const hold = this.store.conversationDeliveryHold(delivery);
    if (hold) {
      this.queueDeliveryBehind(delivery, hold);
      return;
    }
    this.queuedDeliveries.delete(delivery.id);
    const sending = this.store.claimDeliverySend(delivery.id, explicitRetry);
    if (!sending) return;
    const session = this.registry.getSession(sending.sessionId);
    if (!session) {
      this.store.finishDeliverySend(sending.id, "refused", "session_unavailable");
      return;
    }
    const expectedPane = paneToken(session);
    const conversation = { key: sending.noteKey, transcript: null as ReturnType<typeof sessionMessages> };
    this.store.appendEvent(sending.runId, "delivery_sending", { deliveryId: sending.id });
    let attributionRefused: string | null = null;
    let receipt: ReturnType<typeof workflowDeliveryLedger.reserve> | undefined;
    let clientMessageId: string | undefined;
    const SDK_DISPATCH_SYNC_MAX_PAGES = 2;
    const SDK_DISPATCH_SYNC_MAX_BYTES = 1024 * 1024;
    type PendingTurnAnchor = { path: string | null; fileId: string | null; offset: number; matchIndex: number; minTs: number };
    type UnresolvedSdkCatchup = {
      transcript: NonNullable<ReturnType<typeof sessionMessages>>;
      fileId: string;
      baseOffset: number;
      cursorOffset: number;
      targetOffset: number;
      flushedCount: number;
      priorSameFingerprint: number;
      minTs: number;
      started: boolean;
    };
    const submitState: {
      boundary: ReturnType<typeof terminalSubmissionBoundary>;
      pendingAnchor: PendingTurnAnchor | null;
      pendingTurn: PendingTurnAnchor | null;
      pendingRecorded: boolean;
      pendingRecordedFileBound: boolean;
      finished: boolean;
      rejected: boolean;
      confirmedTurn: { path: string; fileId: string; id: string; ts: number } | null;
      delivered: boolean;
      closed: boolean;
      lifecycleArmed: boolean;
      lifecycleStarted: boolean;
      fingerprint: string | null;
      dispatchMeta: { baseOffset: number; priorSameFingerprint: number; alreadyFlushed: number } | null;
      deferredMissingFileStart: { at: number; priorSameFingerprint: number } | null;
      unresolvedCatchup: UnresolvedSdkCatchup | null;
      settlementRunning: boolean;
      settlementRerun: boolean;
    } = {
      boundary: null,
      pendingAnchor: null,
      pendingTurn: null,
      pendingRecorded: false,
      pendingRecordedFileBound: false,
      finished: false,
      rejected: false,
      confirmedTurn: null,
      delivered: false,
      closed: false,
      lifecycleArmed: false,
      lifecycleStarted: false,
      fingerprint: null,
      dispatchMeta: null,
      deferredMissingFileStart: null,
      unresolvedCatchup: null,
      settlementRunning: false,
      settlementRerun: false,
    };
    const materializeMissingFileBoundary = (active: Session): ReturnType<typeof terminalSubmissionBoundary> => {
      if (submitState.boundary) return submitState.boundary;
      if (!submitState.deferredMissingFileStart || !submitState.fingerprint) return null;
      const located = sessionMessages(active);
      const snap = located?.read.snapshot?.(located.path);
      if (!located || !snap?.fileId) return null;
      const { at, priorSameFingerprint } = submitState.deferredMissingFileStart;
      const minTs = Math.floor(at / 1000) * 1000;
      submitState.boundary = {
        transcript: located,
        fileId: snap.fileId,
        offset: 0,
        at,
        hookAt: null,
      };
      submitState.dispatchMeta = {
        baseOffset: 0,
        priorSameFingerprint,
        alreadyFlushed: 0,
      };
      submitState.pendingAnchor = {
        path: located.path,
        fileId: snap.fileId,
        offset: 0,
        matchIndex: priorSameFingerprint,
        minTs,
      };
      submitState.deferredMissingFileStart = null;
      return submitState.boundary;
    };
    const advanceSdkDispatchCursor = (fileId: string, endOffset: number): void => {
      if (!submitState.fingerprint || !submitState.dispatchMeta) return;
      const { baseOffset, priorSameFingerprint, alreadyFlushed } = submitState.dispatchMeta;
      const cursorKey = `${sending.noteKey}\0${submitState.fingerprint}`;
      const prev = this.sdkDispatchCursors.get(cursorKey);
      if (
        prev
        && prev.fileId === fileId
        && prev.baseOffset === baseOffset
        && prev.cursorOffset > endOffset
      ) {
        return;
      }
      const nextFlushed = Math.max(priorSameFingerprint, alreadyFlushed) + 1;
      this.setSdkDispatchCursor(cursorKey, {
        fileId,
        baseOffset,
        cursorOffset: endOffset,
        flushedCount: prev && prev.fileId === fileId && prev.baseOffset === baseOffset
          ? Math.max(prev.flushedCount, nextFlushed)
          : nextFlushed,
      });
    };
    const startSdkCatchup = (): void => {
      const catchup = submitState.unresolvedCatchup;
      if (!catchup || catchup.started || !submitState.fingerprint || submitState.closed) return;
      catchup.started = true;
      const fingerprint = submitState.fingerprint;
      const cursorKey = `${sending.noteKey}\0${fingerprint}`;
      this.trackBackgroundTask((async () => {
        for (;;) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (this.stopping || submitState.closed || submitState.unresolvedCatchup !== catchup) return;
          const remaining = Math.max(0, catchup.priorSameFingerprint - catchup.flushedCount);
          const counted = await countMatchingUserTurnsStepAsync(
            catchup.transcript,
            catchup.cursorOffset,
            catchup.targetOffset,
            fingerprint,
            catchup.fileId,
            remaining,
            () => this.stopping || submitState.closed || submitState.unresolvedCatchup !== catchup,
          );
          if (this.stopping || submitState.closed || submitState.unresolvedCatchup !== catchup) return;
          if (counted === null) {
            submitState.unresolvedCatchup = null;
            submitState.boundary = null;
            submitState.pendingAnchor = null;
            submitState.closed = true;
            return;
          }
          catchup.flushedCount += counted.count;
          catchup.cursorOffset = counted.endOffset;
          this.setSdkDispatchCursor(cursorKey, {
            fileId: catchup.fileId,
            baseOffset: catchup.baseOffset,
            cursorOffset: catchup.cursorOffset,
            flushedCount: catchup.flushedCount,
          });
          if (counted.status === "complete") {
            const matchIndex = Math.max(0, catchup.priorSameFingerprint - catchup.flushedCount);
            submitState.dispatchMeta = {
              baseOffset: catchup.baseOffset,
              priorSameFingerprint: catchup.priorSameFingerprint,
              alreadyFlushed: catchup.flushedCount,
            };
            submitState.pendingAnchor = {
              path: catchup.transcript.path,
              fileId: catchup.fileId,
              offset: catchup.targetOffset,
              matchIndex,
              minTs: catchup.minTs,
            };
            submitState.unresolvedCatchup = null;
            settleSdkDeliveryTurn(submitState.finished ? "finished" : "accepted", true);
            return;
          }
        }
      })());
    };
    const persistPendingAnchor = (anchor: PendingTurnAnchor | null = submitState.pendingAnchor): void => {
      if (!anchor) return;
      submitState.pendingTurn = anchor;
      const shouldWrite = !submitState.pendingRecorded
        || (!submitState.pendingRecordedFileBound && anchor.fileId !== null);
      if (submitState.delivered && shouldWrite) {
        this.store.recordDeliveryPendingTurn(sending.id, anchor);
        submitState.pendingRecorded = true;
        if (anchor.fileId !== null) submitState.pendingRecordedFileBound = true;
      }
    };
    const startSdkAsyncSettlement = (): void => {
      if (submitState.closed || !submitState.fingerprint || !submitState.boundary) return;
      if (submitState.settlementRunning) {
        submitState.settlementRerun = true;
        return;
      }
      submitState.settlementRunning = true;
      const fingerprint = submitState.fingerprint;
      this.trackBackgroundTask((async () => {
        try {
          for (;;) {
            submitState.settlementRerun = false;
            await new Promise<void>((resolve) => setImmediate(resolve));
            if (this.stopping || submitState.closed || !submitState.boundary) return;
            const active = this.registry.getSession(sending.sessionId);
            if (!active || noteKeyFor(active) !== sending.noteKey) return;
            const matchIndex = submitState.pendingAnchor?.matchIndex ?? 0;
            const checked = await inspectSdkWorkflowTurnAsync(
              submitState.boundary,
              fingerprint,
              matchIndex,
              () => this.stopping || submitState.closed,
              this.options.sdkAsyncSettlementOptions,
            );
            if (this.stopping || submitState.closed) return;
            if (checked.kind === "confirmed") {
              submitState.confirmedTurn = checked.turn;
              advanceSdkDispatchCursor(checked.turn.fileId, checked.endOffset);
              if (submitState.delivered) {
                if (this.store.recordDeliveryTranscriptTurn(sending.id, checked.turn)) {
                  workflowDeliveryLedger.forgetConversation(sending.noteKey);
                }
                submitState.closed = true;
                submitState.boundary = null;
                submitState.pendingAnchor = null;
              }
              return;
            }
            if (submitState.settlementRerun) continue;
            if (submitState.finished) {
              submitState.closed = true;
              submitState.boundary = null;
              submitState.pendingAnchor = null;
            }
            return;
          }
        } finally {
          submitState.settlementRunning = false;
        }
      })());
    };
    const settleSdkDeliveryTurn = (phase?: "accepted" | "finished", delivered?: boolean): void => {
      if (submitState.closed) return;
      if (phase === "finished") submitState.finished = true;
      if (phase === "finished" && delivered === false) {
        submitState.rejected = true;
        submitState.closed = true;
        submitState.boundary = null;
        submitState.pendingAnchor = null;
        submitState.pendingTurn = null;
        submitState.deferredMissingFileStart = null;
        submitState.unresolvedCatchup = null;
        return;
      }
      if (!submitState.fingerprint) return;
      const active = this.registry.getSession(sending.sessionId);
      if (!active || noteKeyFor(active) !== sending.noteKey) return;
      const boundary = materializeMissingFileBoundary(active);
      if (!boundary) {
        if (submitState.deferredMissingFileStart && delivered !== false && (phase === "accepted" || phase === "finished")) {
          const { at, priorSameFingerprint } = submitState.deferredMissingFileStart;
          persistPendingAnchor({
            path: null,
            fileId: null,
            offset: 0,
            matchIndex: priorSameFingerprint,
            minTs: Math.floor(at / 1000) * 1000,
          });
        }
        if (phase === "finished" && !submitState.settlementRunning) {
          submitState.closed = true;
          submitState.deferredMissingFileStart = null;
        }
        return;
      }
      if (submitState.unresolvedCatchup) {
        if (delivered !== false && (phase === "accepted" || phase === "finished")) {
          persistPendingAnchor();
          startSdkCatchup();
        }
        return;
      }
      const matchIndex = submitState.pendingAnchor?.matchIndex ?? 0;
      const checked = inspectSdkWorkflowTurn(boundary, submitState.fingerprint, matchIndex, {
        maxPages: SDK_DISPATCH_SYNC_MAX_PAGES,
        maxBytes: SDK_DISPATCH_SYNC_MAX_BYTES,
      });
      if (checked.kind === "confirmed") {
        submitState.confirmedTurn = checked.turn;
        advanceSdkDispatchCursor(checked.turn.fileId, checked.endOffset);
        if (submitState.delivered) {
          if (this.store.recordDeliveryTranscriptTurn(sending.id, checked.turn)) {
            workflowDeliveryLedger.forgetConversation(sending.noteKey);
          }
          submitState.closed = true;
          submitState.boundary = null;
          submitState.pendingAnchor = null;
        }
        return;
      }
      if (checked.kind === "budget_exceeded") {
        // Persist the accepted dispatch anchor immediately and yield/finish the remaining
        // inspection cooperatively off the synchronous settlement callback so long suffixes
        // or multi-megabyte records never block the daemon or delay queued prompts.
        if (delivered !== false && (phase === "accepted" || phase === "finished")) {
          persistPendingAnchor();
        }
        startSdkAsyncSettlement();
        return;
      }
      if (checked.kind === "pending" && delivered !== false && (phase === "accepted" || phase === "finished")) {
        // Persist the file-bound FIFO dispatch anchor as soon as agy positively accepts the turn
        // (and again at completion as a backstop) so a daemon restart between acceptance and
        // completion still retains durable attribution once USER_INPUT flushes. Leave submitState
        // open on "accepted" so "finished" can still upgrade it to a confirmed native turn id.
        persistPendingAnchor();
        if (phase === "finished" && !submitState.settlementRunning) {
          submitState.closed = true;
          submitState.boundary = null;
          submitState.pendingAnchor = null;
        }
        return;
      }
      if (phase === "finished" && !submitState.settlementRunning) {
        submitState.closed = true;
        submitState.boundary = null;
        submitState.pendingAnchor = null;
      }
    };
    let competingSend = false;
    let guardRefused = false;
    let stopObservingSends: (() => void) | undefined;
    const reserveAtWrite: PromptWriteGuard = (phase, receiptTarget) => {
      const block = this.deliveryBlock(sending, expectedPane)
        ?? (sending.kind === "inspector_feedback" && !this.inspectorFeedbackIsCurrent(sending)
          ? "inspector_feedback_superseded" : null);
      if (block) guardRefused = true;
      // A stop that began after the claim still stops the first write; a pasted packet keeps its Enter.
      if (!block && this.stopping && phase !== "submit" && !receipt) return WORKFLOW_RUNTIME_STOPPING;
      if (block || phase === "preflight") return block;
      if (phase === "submit") {
        const current = this.registry.getSession(session.id);
        submitState.boundary = receipt && current ? terminalSubmissionBoundary(sessionMessages(current)) : null;
        if (receipt && receiptTarget) {
          submitState.lifecycleArmed = true;
          receiptTarget.turnLifecycle = {
            beforeStart: (dispatch) => {
              if (submitState.closed) return;
              submitState.lifecycleStarted = true;
              const active = this.registry.getSession(sending.sessionId);
              const boundary = active && noteKeyFor(active) === sending.noteKey
                ? terminalSubmissionBoundary(sessionMessages(active))
                : null;
              submitState.boundary = boundary;
              if (!boundary || !submitState.fingerprint) {
                submitState.pendingAnchor = null;
                submitState.dispatchMeta = null;
                submitState.unresolvedCatchup = null;
                submitState.deferredMissingFileStart = !boundary
                  && submitState.fingerprint
                  && dispatch?.priorStartOffset === 0
                  && (dispatch.priorStartFileId ?? null) === null
                  ? { at: Date.now(), priorSameFingerprint: Math.max(0, dispatch.priorSameFingerprint ?? 0) }
                  : null;
                return;
              }
              submitState.deferredMissingFileStart = null;
              const minTs = Math.floor(boundary.at / 1000) * 1000;
              const priorSameFingerprint = dispatch?.priorSameFingerprint ?? 0;
              const cursorKey = `${sending.noteKey}\0${submitState.fingerprint}`;
              if (priorSameFingerprint <= 0) {
                const baseOffset = typeof dispatch?.priorStartOffset === "number"
                  && Number.isInteger(dispatch.priorStartOffset)
                  && dispatch.priorStartOffset >= 0
                  && dispatch.priorStartOffset <= boundary.offset
                  ? dispatch.priorStartOffset
                  : boundary.offset;
                submitState.dispatchMeta = { baseOffset, priorSameFingerprint: 0, alreadyFlushed: 0 };
                submitState.unresolvedCatchup = null;
                this.setSdkDispatchCursor(cursorKey, {
                  fileId: boundary.fileId,
                  baseOffset,
                  cursorOffset: boundary.offset,
                  flushedCount: 0,
                });
                submitState.pendingAnchor = {
                  path: boundary.transcript.path,
                  fileId: boundary.fileId,
                  offset: boundary.offset,
                  matchIndex: 0,
                  minTs,
                };
                return;
              }
              const priorStartOffset = dispatch?.priorStartOffset;
              const priorStartFileId = dispatch?.priorStartFileId ?? null;
              if (
                typeof priorStartOffset !== "number"
                || !Number.isInteger(priorStartOffset)
                || priorStartOffset < 0
                || priorStartOffset > boundary.offset
                || (priorStartFileId !== null && priorStartFileId !== boundary.fileId)
              ) {
                submitState.boundary = null;
                submitState.pendingAnchor = null;
                submitState.dispatchMeta = null;
                submitState.unresolvedCatchup = null;
                return;
              }
              const cached = this.sdkDispatchCursors.get(cursorKey);
              const cursorMatches = Boolean(
                cached
                && cached.fileId === boundary.fileId
                && cached.baseOffset === priorStartOffset
                && cached.cursorOffset >= priorStartOffset
                && cached.cursorOffset <= boundary.offset,
              );
              let alreadyFlushed: number;
              if (cursorMatches && cached!.flushedCount >= priorSameFingerprint) {
                alreadyFlushed = cached!.flushedCount;
                submitState.unresolvedCatchup = null;
              } else {
                const startOffset = cursorMatches ? cached!.cursorOffset : priorStartOffset;
                const startFlushed = cursorMatches ? cached!.flushedCount : 0;
                const counted = countMatchingUserTurnsBetween(
                  boundary.transcript,
                  startOffset,
                  boundary.offset,
                  submitState.fingerprint,
                  boundary.fileId,
                  {
                    targetCount: priorSameFingerprint - startFlushed,
                    maxPages: SDK_DISPATCH_SYNC_MAX_PAGES,
                    maxBytes: SDK_DISPATCH_SYNC_MAX_BYTES,
                  },
                );
                if (counted === null) {
                  submitState.boundary = null;
                  submitState.pendingAnchor = null;
                  submitState.dispatchMeta = null;
                  submitState.unresolvedCatchup = null;
                  return;
                }
                alreadyFlushed = startFlushed + counted.count;
                this.setSdkDispatchCursor(cursorKey, {
                  fileId: boundary.fileId,
                  baseOffset: priorStartOffset,
                  cursorOffset: counted.endOffset,
                  flushedCount: alreadyFlushed,
                });
                if (counted.status === "budget_exceeded") {
                  const remainingMatchIndex = Math.max(0, priorSameFingerprint - alreadyFlushed);
                  submitState.dispatchMeta = { baseOffset: priorStartOffset, priorSameFingerprint, alreadyFlushed };
                  submitState.pendingAnchor = {
                    path: boundary.transcript.path,
                    fileId: boundary.fileId,
                    offset: counted.endOffset,
                    matchIndex: remainingMatchIndex,
                    minTs,
                  };
                  submitState.unresolvedCatchup = {
                    transcript: boundary.transcript,
                    fileId: boundary.fileId,
                    baseOffset: priorStartOffset,
                    cursorOffset: counted.endOffset,
                    targetOffset: boundary.offset,
                    flushedCount: alreadyFlushed,
                    priorSameFingerprint,
                    minTs,
                    started: false,
                  };
                  return;
                }
                submitState.unresolvedCatchup = null;
              }
              const matchIndex = Math.max(0, priorSameFingerprint - alreadyFlushed);
              submitState.dispatchMeta = { baseOffset: priorStartOffset, priorSameFingerprint, alreadyFlushed };
              submitState.pendingAnchor = {
                path: boundary.transcript.path,
                fileId: boundary.fileId,
                offset: boundary.offset,
                matchIndex,
                minTs,
              };
            },
            onSettled: settleSdkDeliveryTurn,
          };
        }
        return null;
      }
      if (receipt) return null;
      staleDecisions = readDeliveryDecisionError();
      if (staleDecisions !== null) return SESSION_ACTION_DECISIONS_STALE;
      // Sample after the pane mode check or SDK send queue, immediately before writing.
      // A human copy already in the transcript must stay on the earlier side of the offset.
      try {
        conversation.transcript = sessionMessages(this.registry.getSession(session.id)!);
        receipt = workflowDeliveryLedger.reserve(conversation, sending.payload, row => ({
          ...row, deliveryId: sending.id, transcriptPath: conversation.transcript?.path ?? null,
          messageId: receiptTarget ? row.id : null,
        }));
        submitState.fingerprint = receipt.fingerprint;
        if (receiptTarget) {
          clientMessageId = receipt.id;
          receiptTarget.clientMessageId = clientMessageId;
        } else {
          const fingerprint = receipt.fingerprint;
          stopObservingSends = onSend((other, words) => {
            if (other.key === sending.noteKey && words === fingerprint) competingSend = true;
          });
        }
        reserveInjection(session.id, sending.payload, "workflow", hook => {
          if (hook?.transcriptPath && hook.transcriptPath === submitState.boundary?.transcript.path) {
            submitState.boundary.hookAt = hook.ts ?? null;
          }
          // The Registry consumes this receipt after recording the prompt's work episode.
          // A later human retype has no receipt, even when its text equals this packet.
          if (sending.kind !== "session_action") return;
          const episode = this.registry.recordedWorkEpisodeForSession(session.id);
          if (!episode || episode.agentSessionId !== sending.noteKey || episode.promptedAt === null) return;
          try {
            this.store.appendEvent(sending.runId, "session_action_prompt_observed", {
              deliveryId: sending.id, episodeId: episode.episodeId, promptedAt: episode.promptedAt,
              promptRevision: this.registry.getGoal(session.id)?.promptRevision ?? null,
            });
          } catch (error) {
            workflowLog("error", { event: "session_action_prompt_record_failed", call: sending.id,
              error: error instanceof Error ? error.name : "unknown" });
          }
        });
        return null;
      } catch (error) {
        attributionRefused = error instanceof Error ? error.message : "Could not reserve workflow packet attribution";
        return attributionRefused;
      }
    };
    let result: InjectResult;
    try {
      result = await this.inject(session, sending.payload, undefined, reserveAtWrite);
    } catch (error) {
      submitState.closed = true;
      submitState.boundary = null;
      this.markDeliveryUncertain(sending, error instanceof Error ? error.message : String(error));
      return;
    } finally {
      stopObservingSends?.();
    }
    if (!result.ok) {
      submitState.closed = true;
      submitState.boundary = null;
      if (result.pasted === false) {
        if (result.error === SESSION_ACTION_DECISIONS_STALE && staleDecisions !== null) {
          const held = retireStaleDelivery(staleDecisions, true);
          if (!held) this.store.finishDeliverySend(sending.id, "refused", SESSION_ACTION_DECISIONS_STALE);
          return;
        }
        // `pasted === false` is this codebase's one definition of positive evidence that
        // nothing reached the pane, so no echo is coming and the claim goes back. Every other
        // outcome here is ambiguous and keeps it: an echo that may still arrive must find
        // authorship on file, and the cost of being wrong that way is one suppressed retype.
        // Only a reservation this send made: a refused one recorded nothing, and releasing would
        // give back an earlier reservation of the same text.
        // Shutdown tearing the driver down is an interruption; a pane or guard refusal stays one.
        const interrupted = this.stopping && !result.paneBlocked && !guardRefused && attributionRefused === null;
        const requeue = interrupted || result.error === "inspector_feedback_superseded"
          || result.error === PAUSED_SESSION_REASON;
        const reason = result.paneBlocked ? "pane_blocked" : (result.error ?? "delivery_refused");
        const refused = this.store.finishDeliverySend(sending.id, requeue ? "prepared" : "refused",
          requeue ? null : reason, Date.now(), receipt?.id);
        if (receipt) noteDiscardedWorkflowReceipt(sending.noteKey);
        if (result.pasted === false && receipt && attributionRefused === null) releaseInjection(session.id, sending.payload);
        if (requeue) {
          if (refused && interrupted) {
            this.store.appendEvent(sending.runId, "delivery_interrupted", { deliveryId: sending.id, reason });
          }
          if (refused && result.error === PAUSED_SESSION_REASON) {
            this.pausedDeliveries.add(sending.id);
            if (!this.registry.getSession(sending.sessionId)?.pause) this.offerResumedDeliveries(sending.sessionId);
          }
          this.publishRun(sending.runId);
          return;
        }
        if (!refused) return;
        if (this.store.deliveryInCurrentReview(sending)) this.store.setRunState(
          sending.runId,
          "blocked",
          "delivery_refused",
          (this.deliveryGateState(sending) as unknown as WorkflowJson | null) ?? {
            deliveryId: sending.id,
            reason,
          },
        );
        this.store.appendEvent(sending.runId, "delivery_refused", {
          deliveryId: sending.id,
          reason,
          paneBlocked: Boolean(result.paneBlocked),
          writeAttempted: attributionRefused === null,
        });
        this.publishRun(sending.runId);
        return;
      }
      this.markDeliveryUncertain(sending, result.error ?? "delivery_outcome_unknown");
      return;
    }
    const live = this.registry.getSession(sending.sessionId);
    const transcript = live && noteKeyFor(live) === sending.noteKey ? sessionMessages(live) : null;
    const transcriptAnchor = transcript ? transcript.read.size(transcript.path) : null;
    // The SDK's client id can identify a delayed echo. For single-prompt SDK drivers without
    // native client ids (Gemini ACP), confirm the turn at the driver's exclusive start/settle
    // boundary so even a queued packet racing an identical operator send binds durably to its
    // own native turn id before any subsequent queued turn starts. A pane send requires its
    // prompt hook as corroboration.
    const usableReceipt = clientMessageId && result.submitVerified ? receipt : undefined;
    let terminalTurn: { path: string; fileId: string; id: string; ts: number } | null = null;
    const submitBoundary = submitState.boundary;
    const uncontested = Boolean(receipt && !receipt.contested && !competingSend);
    if (!usableReceipt && result.submitVerified && receipt) {
      if (session.runtime === "sdk") {
        if (live && noteKeyFor(live) === sending.noteKey && sdkFor(live.agent)?.confirmStartedTranscriptTurn) {
          const effectiveSubmitBoundary = materializeMissingFileBoundary(live);
          if (submitState.rejected) {
            submitState.closed = true;
          } else if (submitState.confirmedTurn && (submitState.lifecycleStarted || uncontested)) {
            terminalTurn = submitState.confirmedTurn;
            submitState.closed = true;
          } else if (result.delivery === "started" && effectiveSubmitBoundary) {
            if (submitState.lifecycleStarted || uncontested) {
              if (submitState.unresolvedCatchup) {
                if (submitState.pendingAnchor && !submitState.pendingTurn) {
                  submitState.pendingTurn = submitState.pendingAnchor;
                }
                startSdkCatchup();
              } else {
                const matchIndex = submitState.pendingAnchor?.matchIndex ?? 0;
                const checked = inspectSdkWorkflowTurn(effectiveSubmitBoundary, receipt.fingerprint, matchIndex, {
                  maxPages: SDK_DISPATCH_SYNC_MAX_PAGES,
                  maxBytes: SDK_DISPATCH_SYNC_MAX_BYTES,
                });
                if (checked.kind === "confirmed") {
                  terminalTurn = checked.turn;
                  advanceSdkDispatchCursor(checked.turn.fileId, checked.endOffset);
                  submitState.closed = true;
                } else if (checked.kind === "pending" || checked.kind === "budget_exceeded") {
                  // `delivery === "started"` is positive proof that agy accepted the turn; persist
                  // the file-bound pending anchor and keep lifecycle open so completion (or async
                  // settlement when the sync budget was exceeded) can upgrade it to a native turn id.
                  if (!submitState.pendingTurn) {
                    submitState.pendingTurn = submitState.pendingAnchor ?? {
                      path: effectiveSubmitBoundary.transcript.path,
                      fileId: effectiveSubmitBoundary.fileId,
                      offset: effectiveSubmitBoundary.offset,
                      matchIndex,
                      minTs: Math.floor(effectiveSubmitBoundary.at / 1000) * 1000,
                    };
                  }
                  if (checked.kind === "budget_exceeded") {
                    startSdkAsyncSettlement();
                  } else if (!submitState.lifecycleArmed) {
                    submitState.closed = true;
                  }
                } else {
                  submitState.closed = true;
                }
              }
            } else {
              submitState.closed = true;
            }
          } else if (result.delivery === "started" && submitState.deferredMissingFileStart && submitState.lifecycleArmed) {
            // Transcript did not exist yet when agy started this turn: persist a file-less pending
            // descriptor atomically with delivery confirmation, and keep lifecycle open so
            // settlement can upgrade it to a concrete fileId once the transcript file appears.
            const { at, priorSameFingerprint } = submitState.deferredMissingFileStart;
            if (!submitState.pendingTurn) {
              submitState.pendingTurn = {
                path: null,
                fileId: null,
                offset: 0,
                matchIndex: priorSameFingerprint,
                minTs: Math.floor(at / 1000) * 1000,
              };
            }
          } else if (result.delivery === "queued" || result.delivery === "steered") {
            // A queued or steered packet has not been written to the transcript yet: persist NO
            // durable attribution until turnLifecycle observes acceptance/completion, so a pre-dispatch
            // restart or pre-consume abort never misclassifies a later identical operator turn.
            if (!submitState.lifecycleArmed) submitState.closed = true;
          } else {
            submitState.closed = true;
          }
        } else {
          submitState.closed = true;
        }
      } else {
        if (uncontested) {
          terminalTurn = confirmedTerminalWorkflowTurn(submitBoundary, session, sending.payload);
        }
        submitState.closed = true;
      }
    } else {
      submitState.closed = true;
    }
    if (submitState.closed) {
      submitState.boundary = null;
      submitState.deferredMissingFileStart = null;
      submitState.unresolvedCatchup = null;
    }
    const keepReceipt = Boolean(usableReceipt);
    const initialPendingTurn = !usableReceipt && !terminalTurn && !submitState.rejected
      ? submitState.pendingTurn
      : null;
    const confirmed = this.store.confirmDeliverySend(
      sending.id,
      transcriptAnchor,
      result.submitVerified,
      Date.now(),
      usableReceipt?.transcriptOffset ?? null,
      usableReceipt
        ? { clientMessageId: usableReceipt.id, transcriptPath: usableReceipt.transcriptPath ?? transcript?.path }
        : { unusableReceiptId: receipt?.id, terminalTurn, pendingTurn: initialPendingTurn },
    );
    if (!keepReceipt && receipt) noteDiscardedWorkflowReceipt(sending.noteKey);
    if (!confirmed) {
      submitState.closed = true;
      submitState.boundary = null;
      submitState.unresolvedCatchup = null;
      return;
    }
    submitState.delivered = true;
    if (initialPendingTurn) {
      submitState.pendingRecorded = true;
      submitState.pendingRecordedFileBound = initialPendingTurn.fileId !== null;
    }
    if (keepReceipt) workflowDeliveryLedger.forgetConversation(sending.noteKey);
    if (!submitState.closed && submitState.pendingTurn && (!submitState.pendingRecorded || (!submitState.pendingRecordedFileBound && submitState.pendingTurn.fileId !== null))) {
      this.store.recordDeliveryPendingTurn(sending.id, submitState.pendingTurn);
      submitState.pendingRecorded = true;
      if (submitState.pendingTurn.fileId !== null) submitState.pendingRecordedFileBound = true;
      if (submitState.finished && !submitState.unresolvedCatchup && !submitState.settlementRunning) {
        submitState.closed = true;
        submitState.boundary = null;
        submitState.pendingAnchor = null;
      }
    }
    if (!submitState.closed && submitState.lifecycleStarted && !submitState.unresolvedCatchup && !submitState.settlementRunning) {
      settleSdkDeliveryTurn();
    }
    // Settles the reservation above rather than adding to it: recording afresh would owe a
    // second echo for one delivery, and the surplus would be spent silencing a later human turn.
    this.confirmInjection(session.id, sending.payload, "workflow");
    if (confirmed.rearmed) this.queues.refresh(sending.noteKey);
    this.publishRun(sending.runId);
  }

  private setSdkDispatchCursor(
    key: string,
    cursor: { fileId: string; baseOffset: number; cursorOffset: number; flushedCount: number },
  ): void {
    this.sdkDispatchCursors.delete(key);
    this.sdkDispatchCursors.set(key, cursor);
    if (this.sdkDispatchCursors.size > 256) {
      const oldest = this.sdkDispatchCursors.keys().next().value;
      if (oldest !== undefined) this.sdkDispatchCursors.delete(oldest);
    }
  }

  private markDeliveryUncertain(delivery: WorkflowDelivery, reason: string): void {
    const uncertain = this.store.finishDeliverySend(delivery.id, "uncertain", reason);
    if (!uncertain) return;
    if (this.store.deliveryInCurrentReview(delivery)) this.store.setRunState(
      delivery.runId,
      "blocked",
      "delivery_uncertain",
      (this.deliveryGateState(delivery) as unknown as WorkflowJson | null) ?? {
        deliveryId: delivery.id,
        reason,
      },
    );
    this.store.appendEvent(delivery.runId, "delivery_uncertain", {
      deliveryId: delivery.id,
      reason,
    });
    this.publishRun(delivery.runId);
  }

  private deliveryGateState(delivery: WorkflowDelivery): WorkflowInspectorGateState | null {
    if (delivery.kind === "persona_feedback") return null;
    const run = this.store.getRun(delivery.runId);
    return run ? this.gateState(run) : null;
  }

  private deliveryActionEvent(runId: string, kind: string, requestId: string): boolean {
    return this.store.listEvents(runId).some((event) =>
      event.kind === kind
      && event.payload
      && !Array.isArray(event.payload)
      && typeof event.payload === "object"
      && event.payload.requestId === requestId);
  }

  /**
   * Register this capture as the one paying for a run's canonical compaction.
   *
   * Synchronous, and that is load bearing: it must be impossible for a concurrent capture of
   * the same run to look between the decision to compact and the claim being visible. The
   * promise is handed back so the caller can release exactly the claim it registered rather
   * than whatever the map holds by the time it finishes.
   */
  private openRunCriteriaClaim(claimKey: string): {
    promise: Promise<WorkflowRunCriteria | null>;
    settle: (criteria: WorkflowRunCriteria | null) => void;
  } {
    let settle!: (criteria: WorkflowRunCriteria | null) => void;
    const promise = new Promise<WorkflowRunCriteria | null>((resolve) => { settle = resolve; });
    this.runCriteriaClaims.set(claimKey, promise);
    return { promise, settle };
  }

  /**
   * The coverage claims and mappings a reuse should read this submission's claims against.
   *
   * Stable criteria fix the TARGET, not the vocabulary an author uses to aim at it. A round
   * that rephrases "the modal clears its border" as "modal content is not printed on the
   * border" is making the same claim, and the deterministic reconciler can only see that
   * through the previous submission's claim text and the mappings that text was understood
   * by. Without the bridge every rephrasing reads as an unmatched new claim, and a coverage
   * gap opens on a submission that changed nothing but its wording.
   *
   * The PARENT for a refinement segment, which is the submission it is repairing the mapping
   * of; otherwise the run's immediately preceding snapshot in evidence order. Insertion order
   * is deliberately not consulted - a continuation is reserved before its evidence is
   * captured - and neither is any submission after this one, so a resumed capture bridges
   * from the same place a first-time one does.
   */
  private criterionBridge(
    runId: string,
    submission: WorkflowSubmission,
  ): { coverage: WorkflowEvidenceCoverageClaim[]; mappings: WorkflowCriterionMapping[] } {
    let previous = previousEvidenceSubmission(this.store, submission);
    const visited = new Set<string>();
    while (previous && !visited.has(previous.id)) {
      visited.add(previous.id);
      const parsed = WorkflowContextSnapshotSchema.safeParse(previous.context);
      if (parsed.success && parsed.data.criterionMappings.length > 0) {
        return { coverage: this.store.listSubmissionCoverage(previous.id), mappings: parsed.data.criterionMappings };
      }
      if (previous.status !== "failed" || previous.repositoryFingerprint) break;
      previous = previousEvidenceSubmission(this.store, previous);
    }
    return { coverage: [], mappings: [] };
  }

  /** Snapshot the current capture tail before new captures begin waiting on the hold. */
  runtimeTransferCaptureBoundary(noteKey: string): Promise<void> | undefined {
    return this.captureLocks.get(noteKey);
  }

  private async waitForRuntimeTransfer(noteKey: string): Promise<boolean> {
    if (!transferForNote(noteKey)) return true;
    return await new Promise<boolean>((resolve) => {
      const finish = (ready: boolean) => {
        clearTimeout(timer);
        unsubscribe(); this.transferWaiters.delete(cancel); resolve(ready);
      };
      const cancel = () => finish(false);
      const unsubscribe = this.registry.subscribe((event) => {
        if (event.type !== "session_transfers" || transferForNote(noteKey)) return;
        finish(true);
      });
      // An uncertain launch may stay unresolved indefinitely. Bound the request, retain
      // the immutable reservation, and let the existing explicit capture retry resume it.
      const timer = setTimeout(cancel, 30_000);
      timer.unref?.();
      this.transferWaiters.add(cancel);
      if (!transferForNote(noteKey)) finish(true);
    });
  }

  // Keep ordinary sweep ordering and error handling. Only a retry wait hands
  // the original capture (including its pins and attempt count) to the manager.
  private async captureForResumption(
    binding: WorkflowBinding, run: WorkflowRun, submission: WorkflowSubmission,
    previousFingerprint?: string, allowUnchanged = true,
  ): Promise<void> {
    let onRetryWait!: () => void;
    const waiting = new Promise<void>(resolve => { onRetryWait = resolve; });
    const capture = this.captureAndActivate(binding, run, submission, previousFingerprint, allowUnchanged, { onRetryWait });
    if (await Promise.race([capture, waiting]) === undefined) {
      this.trackBackgroundTask(capture.then(() => undefined, error => {
        workflowLog("error", { event: "resumption_capture_failed", run: run.id,
          submission: submission.id, error: workflowErrorCode(error) });
      }));
    }
  }

  private async captureAndActivate(
    binding: WorkflowBinding,
    run: WorkflowRun,
    submission: WorkflowSubmission,
    previousFingerprint?: string,
    allowUnchanged = false,
    { expectation, restartResume, onRetryWait }: {
      expectation?: WorkflowCaptureExpectation; restartResume?: boolean; onRetryWait?: () => void;
    } = {},
  ): Promise<WorkflowRuntimeMutation<WorkflowSubmitResult>> {
    // Preflight can replace the evidence before the first review without opening a repair round.
    const firstPreflight = submission.round === 1 && submission.refinementReason === "evidence_preflight";
    if (externallySourced(run) && (binding.deliveryMode !== "live" || submission.triggerSource === run.triggerSource || firstPreflight)) {
      expectation ??= this.store.externalExpectationFor(run.id) ?? undefined;
      if (!expectation) return { ok: false, reason: "conflict", message: "The external run has no pinned artifact." };
    }
    // The reserved child carries its parent action on every capture entry point, including explicit retries.
    const actionAttempt = submission.continuationNodeAttemptId;
    allowUnchanged ||= Boolean(actionAttempt) || this.store.submissionAllowsUnchangedReview(submission.id);
    let candidate: WorkflowRepositoryArtifactCandidate | undefined;
    let releaseClaim = false;
    let digest: string | undefined;
    let sealing = false;
    let retryableChange = false;
    let frozenRepository: RepositoryInputs | undefined;
    let frozenTranscript: WorkflowTranscriptPrefix | undefined;
    let captureCheckout: string | null | undefined;
    let failures = 0;
    // Each retry reacquires the capture lock and repeats the live base check. Carry
    // the original input pins across the wait just as for a rejected candidate.
    for (;;) try {
      // A run leaving `waiting_for_session` releases the turn its repair packet was holding.
      // Scheduled before the capture lock rather than after the capture, because a sibling
      // that has been waiting should be offered the pane at the moment this run stops owing
      // it one - not once this run has finished reading git.
      this.scheduleQueuedDeliveries(binding.noteKey);
      // With no hold, acquire the capture lock synchronously. An unconditional await
      // here lets a reservation snapshot the tail just before this capture joins it.
      if (transferForNote(binding.noteKey) && !await this.waitForRuntimeTransfer(binding.noteKey)) {
        const message = "Evidence capture is waiting for terminal ownership. Check the transfer in Sitrep, then retry this submission.";
        if (this.captureIsActive(run.id, submission.id)) {
          const now = Date.now();
          this.store.setSubmissionState(submission.id, "failed", now);
          this.store.setRunState(run.id, "blocked", "capture_interrupted", { error: message }, now);
          this.store.appendEvent(run.id, "capture_interrupted", { submissionId: submission.id, error: message }, now);
          this.publishRun(run.id);
        }
        return { ok: false, reason: "conflict", message, current: this.presentRun(this.store.getRun(run.id)) };
      }
      binding = this.store.getBinding(binding.id) ?? binding;
      const action = actionAttempt ? this.resolveSessionAction(actionAttempt) : null;
      return await this.withCaptureLock(binding.noteKey, async () => {
      binding = this.store.getBinding(binding.id) ?? binding;
      if (!this.captureIsActive(run.id, submission.id)) {
        return {
          ok: false,
          reason: "conflict",
          message: "The workflow submission stopped before evidence capture began",
          current: this.presentRun(this.store.getRun(run.id)),
        };
      }
      const checkCaptureOwner = () => {
        if (!binding.sessionId) return;
        const current = this.store.getBinding(binding.id) ?? binding;
        if (!current.ownerTaskId && !current.ownerWorkUnitId) return;
        const refusal = this.store.bindingOwnerRefusal(current, binding.sessionId, binding.noteKey);
        if (refusal) throw new Error(refusal);
      };
      checkCaptureOwner();
      // The row, not the caller's copy. A repair round is captured from a run object the
      // caller resolved some time ago, and the frozen intent is read here rather than passed
      // in so a resumed capture and a first one review against the same ask.
      freezeLocalPlanSubmission(this.registry, this.planPublicationWorkflows(), binding, submission);
      // As the round reviews it: an intent applied after this round was reserved waits for the next.
      const runRow = this.store.getRunForRound(run.id, submission.round) ?? run;
      /*
       * A run whose frozen basis cannot be read is refused, not quietly reverted.
       *
       * `never_frozen` is the pre-migration run, and it takes the live path exactly as it
       * always did. `unreadable` is a damaged or newer-daemon payload, and treating it as
       * absent would hand the review back to the mutable Goal - the one substitution this
       * whole mechanism exists to prevent, reached through a corrupted row instead of a hook.
       * Blocking is visible and diagnosable; the run keeps its identity and an operator can
       * see why it stopped.
       */
      if (runRow.intentState === "unreadable") {
        const failedAt = Date.now();
        this.store.transact(() => {
          this.store.setSubmissionState(submission.id, "failed", failedAt);
          this.liftUnverifiedStageException(submission.id, failedAt);
          this.store.setRunState(run.id, "blocked", "capture_error", {
            error: "This run's frozen review intent or canonical criteria could not be read, "
              + "so there is no trustworthy basis to review against",
            code: "run_intent_unreadable",
          }, failedAt);
        });
        this.store.appendEvent(run.id, "run_intent_unreadable", {
          submissionId: submission.id,
        }, failedAt);
        this.publishRun(run.id);
        return {
          ok: false,
          reason: "conflict",
          message: "The run's frozen review intent could not be read; start a new run",
          current: this.presentRun(this.store.getRun(run.id)),
        };
      }
      const frozenIntent = runRow.intent ?? null;
      const version = this.store.getWorkflowVersionById(runRow.workflowVersionId);
      const recovered = submission.refinementReason === "evidence_recovery"
        ? WorkflowContextSnapshotSchema.parse(submission.context) : null;
      const priorCapture = WorkflowContextSnapshotSchema.safeParse(submission.context);
      const hasLocalInspector = version?.graph.nodes.some(n => n.kind === "check" && n.slot === "inspector");
      const localInspectorEnabled = hasLocalInspector ? priorCapture.data?.evidence.localInspectorEnabled
        ?? this.captureLocalInspector() : undefined;
      // Only a new capture may opt in. Recapture and evidence recovery keep the original policy, including absence.
      const inspectorPolicy = priorCapture.data?.evidence.localInspectorEnabled !== undefined
        ? priorCapture.data.evidence.localInspectorPolicy
        : localInspectorEnabled && featureEnabled(INSPECTOR_RECOVERY_FLAG_ID) ? "reviewer-v1" : undefined;
      // Preserve the submitted setting on a permission denial so the stage can block.
      const canCaptureForInspector = localInspectorEnabled
        && !checkBlockedReason(getWorkflowPolicy(), binding.sessionCwd, binding.sessionRepoRoot);
      const needsRepository = version && workflowRequiresRepositoryCapture(version.graph, canCaptureForInspector, submission);
      if (version && workflowRequiresRepositoryCapture(version.graph, false, submission) && !featureEnabled(PERSONA_REPOSITORY_ACCESS_FLAG_ID)) {
        sealing = true;
        throw new Error("Persona repository access is turned off in Settings > Feature flags");
      }
      const sourceSession = binding.sessionId && this.registry.getSession(binding.sessionId);
      const checkout = sourceSession ? workflowCheckoutPath(binding, sourceSession) : null;
      const verifyUnchanged = submission.mode === "full_workflow" && !!version && workflowPreparesPullRequest(version);
      const { base: pullRequestBase, probe, scope: pullRequestScope } =
        await this.pullRequestWriting.capturePublication(binding, version, submission, verifyUnchanged);
      if (captureCheckout !== undefined && captureCheckout !== checkout) throw new CaptureInputChanged("checkout path");
      captureCheckout = checkout;
      const pinRepository = (inputs: RepositoryInputs) => {
        const changed = frozenRepository && changedRepositoryInput(frozenRepository, inputs);
        if (changed) throw new CaptureInputChanged(changed);
        frozenRepository ??= inputs;
      };
      frozenTranscript ??= priorCapture.data?.evidence;
      const read = async () => {
        // A retry belongs to the original checkout even if the session or binding moved.
        const currentBinding = this.store.getBinding(binding.id);
        const currentSession = binding.sessionId && this.registry.getSession(binding.sessionId);
        if (currentBinding && currentSession && workflowCheckoutPath(currentBinding, currentSession) !== checkout) {
          throw new CaptureInputChanged("checkout path");
        }
        const captured = await (this.options.readContextRaw ?? readWorkflowContextRaw)(
          this.registry,
          binding,
          this.priorFeedback(run.id),
          this.store.listDeliveredTranscriptAnchors(
            binding.sessionId ?? "",
            binding.noteKey,
          ),
          frozenIntent,
          version?.graph,
          this.store.listReservedWorkflowEvidence(submission.id).filter((item) => item.evidenceKind === "text"),
          frozenTranscript,
          cut => { frozenTranscript = cut; },
          needsRepository ? undefined : pinRepository,
        );
        // A legacy checkpoint can attest to the turns it actually retained. Compare those
        // before adding a byte proof to its existing offset.
        const historical = priorCapture.data?.evidence;
        if (historical && historical.transcriptSeal === undefined
          && JSON.stringify(historical.transcript) !== JSON.stringify(captured.context.evidence.transcript)) {
          throw new CaptureInputChanged("checkpoint transcript contents");
        }
        pinRepository(captured.boundary);
        const { transcriptAnchor, transcriptSeal } = captured.context.evidence;
        frozenTranscript = { ...frozenTranscript, transcriptAnchor, transcriptSeal };
        return captured;
      };
      let verifiedTranscriptVersion: string | null = null;
      const transcriptChanged = async ({ boundary }: WorkflowRawCaptureRead) => {
        const proof = await verifyCaptureTranscript(this.registry, boundary);
        if ("changed" in proof) return proof.changed;
        verifiedTranscriptVersion = proof.version;
        return false as const;
      };
      const checkBoundary = this.options.boundaryChanged ?? captureRepositoryBoundaryChanged;
      const changed = async (candidate: WorkflowRawCaptureRead) => {
        const currentBinding = this.store.getBinding(binding.id);
        if (!currentBinding) return "session binding";
        if (!needsRepository && candidate.boundary.transcriptSeal !== undefined) {
          const change = await transcriptChanged(candidate);
          if (change) return change;
        }
        return checkBoundary(this.registry, currentBinding, candidate.boundary);
      };
      const changes: string[] = [];
      let repositoryChanges = 0;
      const rejected = (input: string, repositoryChange = false) => {
        if (repositoryChange) repositoryChanges++;
        changes.push(input);
        workflowLog("warn", { event: "capture_candidate_rejected", run: run.id, submission: submission.id,
          attempt: changes.length, message: input });
      };
      const signal = AbortSignal.timeout(600_000);
      const finalChange = ({ boundary }: WorkflowRawCaptureRead) => {
        const session = this.registry.getSession(boundary.sessionId);
        return captureSessionBoundaryChanged(this.store.getBinding(binding.id), session, boundary)
          || (session && boundary.transcriptSeal !== undefined ? captureTranscriptFileChanged(session, boundary, verifiedTranscriptVersion) : false);
      };
      const readRevision = this.options.captureCheckoutRevision ?? captureCheckoutRevision;
      let checkoutRevision: string | null = null;
      const checks = {
        rejected, finalChange,
        guardCheckout: async ({ boundary, raw }: WorkflowRawCaptureRead): Promise<CaptureCheckoutGuard | undefined> => {
          checkoutRevision = null;
          if (!boundary.checkout) return undefined;
          let watch = openCheckoutWatch();
          try {
            let first = await readRevision(boundary.checkout, raw.evidence, signal, null, undefined, undefined, watch?.id);
            if (watch && first.partialWatch && !first.revision) {
              watch.close();
              watch = undefined;
              first = await readRevision(boundary.checkout, raw.evidence, signal, null);
            }
            if (!first.revision) throw new CaptureInputChanged(first.changed ?? "unverifiable checkout revision");
            checkoutRevision = first.revision;
            const changed = () => watch?.changed() ?? false;
            const needsComparison = () => watch?.needsComparison() ?? false;
            const compare = async () => {
              watch?.beginComparison();
              const last = await readRevision(boundary.checkout, raw.evidence, signal, null);
              if (!last.revision) return last.changed ?? "unverifiable checkout revision";
              if (first.head !== last.head) return "repository HEAD";
              if (first.inventory !== last.inventory) return "checkout file inventory";
              return last.revision !== first.revision || changed() ? "checkout revision during transcript verification" : false;
            };
            return { revision: first.revision, changed, needsComparison, close: () => watch?.close(),
              check: () => !watch || first.partialWatch || needsComparison() ? compare() : false };
          } catch (error) { watch?.close(); throw error; }
        },
        transcriptChanged,
        confirmCut: async (captured: WorkflowRawCaptureRead, guard?: CaptureCheckoutGuard) => {
          const { boundary, raw } = captured;
          const observe = (previous?: { version: string; observedSize: number }) => terminalCaptureObservation(
            this.store.getBinding(binding.id), this.registry.getSession(boundary.sessionId), boundary, previous,
          );
          return confirmCaptureHandoff(boundary, raw.evidence, signal, guard, observe, readRevision);
        },
      };
      const staleReason = () => changes.map((input, i) => `Attempt ${i + 1} changed input: ${input}.`).join(" ");
      const capture = async () => {
        if (!needsRepository) return captureStableWorkflowContext(read, changed, undefined, checks);
        sealing = true;
        const service = this.repositoryArtifacts;
        if (!checkout) throw new Error("The submission has no local repository checkout");
        let originalCheckout: string | undefined;
        const prepared = await captureStableWorkflowContext(read, changed, {
          sampleBoundary: async () => {
            const current = await service.sampleBoundary(checkout, signal);
            originalCheckout ??= current;
            if (current !== originalCheckout) throw new RepositoryCaptureChanged("sealed checkout boundary");
            return current;
          },
          prepare: (value) => {
            if (value.repositoryCapture?.checkout !== checkout) throw new CaptureInputChanged("checkout path");
            return service.prepare(value.repositoryCapture, signal);
          },
          stillCurrent: (item) => service.stillCurrent(item, signal, true),
          discard: (item) => service.discard(item),
        }, checks);
        if (!prepared) {
          // Only two positively identified repository changes on a new local
          // capture qualify. Mixed failures, checkpoints and old generic
          // errors cannot establish that the same reservation is safe to retry.
          retryableChange = repositoryChanges === 2 && !priorCapture.success && !actionAttempt
            && !externallySourced(run) && supportsRepositoryCaptureRetry(binding.id, submission);
          throw new Error(staleReason() + (retryableChange
            ? " Wait for checkout writes to finish, then retry repository capture with the reserved evidence." : ""));
        }
        candidate = prepared.candidate;
        sealing = false;
        return prepared.captured;
      };
      const captured = recovered ? { raw: { ...recovered, coverage: [] } as RawWorkflowContext, context: recovered } : await asGitHubComponent("capture", capture);
      if (!this.captureIsActive(run.id, submission.id)) {
        return {
          ok: false,
          reason: "conflict",
          message: "The workflow submission stopped during evidence capture",
          current: this.presentRun(this.store.getRun(run.id)),
        };
      }
      const checkpoint = priorCapture.data?.evidence;
      const current = captured?.context.evidence;
      // The startup probe precedes the capture lock. Recheck its HEAD and tree even
      // for checkpoints that predate publication proofs.
      const publicationChanged = !recovered && checkpoint && (restartResume || checkpoint.publication) && current && (
        !matchesCapturedHead(checkpoint, current) || checkpoint.contentTreeOid !== current.contentTreeOid
        || (checkpoint.publication && checkpoint.publication.treeOid !== current.publication?.treeOid)
      );
      if (!captured || publicationChanged) {
        const message = publicationChanged
          ? "The publication changed after evidence was frozen. Start a fresh submission to review the updated checkout."
          : staleReason();
        const now = Date.now();
        this.store.transact(() => {
          this.store.setSubmissionState(submission.id, "failed", now);
          this.liftUnverifiedStageException(submission.id, now);
          this.store.setRunState(run.id, "blocked", "stale_capture", { error: message }, now);
          this.store.appendEvent(run.id, "capture_stale", { submissionId: submission.id }, now);
        });
        this.publishRun(run.id);
        return {
          ok: false,
          reason: "stale_capture",
          message,
        };
      }
      // Git and compaction both yield. A denial must survive a lost response before
      // either a restore checkpoint or an accepted capture can become durable.
      const recheckLiveCapture = () => {
        checkCaptureOwner();
        if (!expectation || binding.deliveryMode !== "live") return null;
        const denied = this.externalCaptureBlock(binding);
        if (!denied) return null;
        this.recordExternalCaptureDenial(submission, denied.message);
        return denied;
      };
      const afterGit = recheckLiveCapture();
      if (afterGit) return afterGit;
      // An externally sourced submission proves it captured the artifact it was told to,
      // and it proves it HERE: before the raw evidence is persisted and before a single
      // provider token is spent. A matching HEAD is not enough - uncommitted changes would
      // put work into the review that the caller never selected - so the tree must be clean
      // too. Blocking is visible, typed and resumable rather than fatal, because the fix is
      // for the caller to restore its artifact and ask again on this same submission.
      const mismatch = expectation ? expectationMismatch(expectation, captured.context) : null;
      if (mismatch) {
        this.store.setSubmissionState(submission.id, "failed", Date.now());
        this.store.setRunState(run.id, "blocked", "external_artifact_mismatch", {
          ...mismatch,
          restoreCheckpoint: checkoutRevision ? restoreCheckpoint(checkoutRevision, captured.context.evidence) : null,
        }, Date.now());
        this.store.appendEvent(run.id, "external_artifact_mismatch", {
          submissionId: submission.id,
          ...mismatch,
        }, Date.now());
        this.publishRun(run.id);
        return { ...EXTERNAL_ARTIFACT_MISMATCH, current: mismatch };
      }
      const capturedEvidence = captured.context.evidence;
      // A changed checkout starts a new review even when the same session resumed it.
      // Do this before inheriting evidence, selecting coverage or scheduling a node.
      if (submission.segment === 0 && submission.round > this.store.reviewStartRound(run.id)) {
        const source = previousCapturedEvidenceSubmission(this.store, submission);
        const prior = source && repositoryProbeEvidence(source.context);
        if (!prior || !matchesCapturedHead(prior, capturedEvidence)
          || prior.contentTreeOid !== capturedEvidence.contentTreeOid
          || (!prior.contentTreeOid && prior.diffFingerprint !== capturedEvidence.diffFingerprint)) {
          this.store.beginFreshReview(run.id, submission.round);
          // The context reader ran before the new checkout was known. Rebuild
          // both inputs so neither compaction nor its fallback sees old findings.
          captured.raw.priorPersonaFeedback = boundedFeedback(this.priorFeedback(run.id));
          captured.context.priorPersonaFeedback = captured.raw.priorPersonaFeedback;
        }
      }
      this.store.excludeStaleRetainedEvidence(binding, submission.id, capturedEvidence);
      const reservedSubmission = this.store.getSubmission(submission.id) ?? submission;
      const exception = this.store.stageExceptionForSubmission(submission.id);
      if (exception) {
        const previous = this.store.submissionForRepositoryProbe(exception.failedSubmissionId)?.probeEvidence;
        const session = binding.sessionId && this.registry.getSession(binding.sessionId);
        const generation = reservedSubmission.stagedImageGeneration ?? 0;
        if (!previous || !session || !this.ownsWorkflowCheckout(binding, session) || binding.state !== "active"
          || !version || version.id !== exception.versionId
          || workflowCheckoutPath(binding, session) !== exception.checkout
          || (binding.repoRoot || binding.sessionRepoRoot) !== exception.repoRoot
          || !matchesCapturedHead(previous, capturedEvidence) || previous.contentTreeOid !== capturedEvidence.contentTreeOid
          || previous.diffFingerprint !== capturedEvidence.diffFingerprint
          || (previous.stagedImageGeneration ?? 0) !== generation
          || this.store.workflowEvidenceGeneration(binding.noteKey, exception.checkout) !== generation) {
          const now = Date.now();
          const message = "The checkout or evidence changed before the exception could run. Start a fresh review.";
          this.store.transact(() => {
            this.store.setSubmissionState(submission.id, "failed", now);
            this.liftUnverifiedStageException(submission.id, now);
            this.store.setRunState(run.id, "blocked", "capture_error", { error: message }, now);
          });
          this.publishRun(run.id);
          return { ok: false, reason: "conflict", message };
        }
      }
      if (probe?.proof && !this.pullRequestWriting.unchangedProofMatches(binding, probe, capturedEvidence)) {
        throw new Error("The checkout changed after the no-change proof. Submit a fresh review.");
      }
      // The reservation was frozen with the submission. Re-open those sources and copy their
      // bytes into daemon-owned immutable storage after the external artifact guard, but
      // before raw context is persisted or the compaction model can spend a token.
      await captureSubmissionImages(this.store, submission.id);
      await captureSubmissionTextArtifacts(this.store, submission.id, Date.now(),
        recovered ? undefined : captured.context.evidence.artifacts ?? []);
      /*
       * Then carry forward what the previous submission proved and this one did not re-stage.
       *
       * Strictly AFTER the two captures above, because both return early once the submission
       * holds any frozen row of their kind: carrying first would make a submission's own
       * freshly staged evidence unreachable. Ordering it this way also gives the deduplication
       * rule its meaning - what this submission captured itself is what it has, and the carry
       * only fills the gaps around it.
       *
       * Reservation is one way, so before this a repair round began with an empty tray and a
       * Persona could fail a submission for a screenshot that had been in front of the
       * previous one. Nothing here re-derives criteria or intent: it moves evidence and the
       * coverage claims that cite it, and those claims land on the run's frozen canonical
       * criteria exactly as freshly declared ones do.
       */
      const parentForCarry = submission.refinementReason === "pull_request_draft_preflight" && submission.parentSubmissionId
        ? this.store.getSubmission(submission.parentSubmissionId)
        : null;
      const parentTreeOid = parentForCarry
        ? WorkflowContextSnapshotSchema.safeParse(parentForCarry.context).data?.evidence.contentTreeOid ?? null
        : null;
      const verifyDraftPreflightSources = Boolean(
        parentForCarry
        && parentTreeOid !== null
        && capturedEvidence.contentTreeOid !== null
        && parentTreeOid !== capturedEvidence.contentTreeOid,
      );
      await inheritSubmissionEvidence(this.store, submission, Date.now(), {
        verifySources: verifyDraftPreflightSources,
      });
      verifyLocalPlanEvidence(this.store, submission.id);
      /*
       * Then freeze any claim whose links only became resolvable once that carry landed, and
       * record whatever is still unresolved.
       *
       * Strictly AFTER the carry, and it has to be: the reservation that froze this submission's
       * own claims ran before any of the three steps above, so it judged a replacement claim
       * citing an ancestor's proof against a submission that did not hold it yet. Unconditional
       * rather than gated on whether anything was carried, because the second half of this call
       * is the report - a run's first submission carries nothing and can still be holding a
       * claim whose evidence retention deleted, and that is worth one event rather than silence.
       */
      this.store.freezeDeferredSubmissionCoverage({ submissionId: submission.id });
      const frozenCoverage = this.store.listSubmissionCoverage(submission.id);
      const submissionImages = this.store.listSubmissionImages(submission.id);
      const submissionArtifacts = this.store.listSubmissionTextArtifacts(submission.id);
      captured.raw.evidence = {
        ...captured.raw.evidence,
        images: submissionImages,
        artifacts: submissionArtifacts,
        stagedImageGeneration: reservedSubmission.stagedImageGeneration ?? 0,
      };
      captured.raw.coverage = frozenCoverage;
      captured.context.evidence = {
        ...captured.context.evidence,
        images: submissionImages,
        artifacts: submissionArtifacts,
        stagedImageGeneration: reservedSubmission.stagedImageGeneration ?? 0,
      };
      if (localInspectorEnabled !== undefined) {
        captured.context.evidence.localInspectorEnabled = localInspectorEnabled;
        captured.raw.evidence.localInspectorEnabled = localInspectorEnabled;
        if (inspectorPolicy) {
          captured.context.evidence.localInspectorPolicy = inspectorPolicy;
          captured.raw.evidence.localInspectorPolicy = inspectorPolicy;
        }
      }
      if (needsRepository) {
        sealing = true;
        if (candidate) {
          digest = (await this.repositoryArtifacts.promote(candidate, submission.id)).digest;
          candidate = undefined;
        } else {
          digest = this.store.inheritRepositoryClaim(submission.id);
        }
        releaseClaim = true;
        sealing = false;
      }
      const pullRequestSnapshot = {
        ...(pullRequestScope !== undefined ? { pullRequestScope } : {}),
        ...(pullRequestBase !== undefined ? { pullRequestBase } : {}),
      };
      Object.assign(captured.context, pullRequestSnapshot);
      // Persist bounded raw intent and evidence before the advisory model call.
      this.store.updateSubmissionCapture(submission.id, {
        context: workflowJson(captured.context),
        evidence: workflowJson(captured.context.evidence),
      }, Date.now());
      const contextExecutions = new Map<WorkflowLlmPurpose, JobExecution>();
      const contextCallIds = new Map<string, string>();
      const spendContext = this.store.spendLinks(run, submission.round);
      let attemptDenied: WorkflowRuntimeRefusal | null = null;
      const observerFor = (purpose: WorkflowLlmPurpose): StructuredAttemptObserver => ({
        start: (attempt, prompt) => {
          if (!this.captureIsActive(run.id, submission.id)) return false;
          // A queued attempt can outlive the grant checked after Git capture.
          attemptDenied = recheckLiveCapture();
          if (attemptDenied) return false;
          // `onExecution` fires ahead of the first attempt, so this is populated by now. If
          // it somehow is not, skip the row rather than labelling it with a guess - `finish`
          // finds no id and does nothing, and a missing ledger row is far easier to read
          // than one that confidently names the wrong provider.
          const execution = contextExecutions.get(purpose);
          if (!execution) return;
          const id = randomUUID();
          contextCallIds.set(`${purpose}:${attempt}`, id);
          this.store.insertLlmCall({
            id,
            runId: run.id,
            submissionId: submission.id,
            nodeAttemptId: null,
            purpose,
            runner: execution.runner,
            model: execution.model,
            attempt,
            state: "running",
            startedAt: Date.now(),
            finishedAt: null,
            durationMs: null,
            inputBytes: Buffer.byteLength(prompt),
            outputBytes: 0,
            costUsd: null,
            errorCode: null,
          });
        },
        finish: (attempt, result) => {
          const id = contextCallIds.get(`${purpose}:${attempt}`);
          if (!id) return;
          this.store.finishLlmCall(
            id,
            result.parsed ? "succeeded" : "failed",
            result.raw ? Buffer.byteLength(result.raw) : 0,
            result.error
              ? contextCallFailureCode(purpose, result.providerFailure)
              : result.parsed ? null : `${purpose}_parse`,
            Date.now(),
            // The runner's own bounded error, so the daemon log says why a 0-byte call failed.
            result.error ?? undefined,
          );
        },
      });
      let context: WorkflowContextSnapshot;
      let criteriaReused = false;
      /*
       * The identity of the intent this submission is JUDGED AGAINST, which on a
       * snapshot-bearing run is the frozen one and nothing else.
       *
       * Deliberately not re-derived from `captured.raw` there. Capture already copies the
       * frozen fields into the raw context, so on the real path the two agree - but "agree by
       * construction" and "read from the thing that cannot move" are different guarantees,
       * and only the second one survives an embedder or a test supplying its own context
       * read. Stamping the frozen value is what makes "every submission of a run carries one
       * intent identity" a fact about the run rather than about the reader.
       */
      const intentFingerprint = frozenIntent?.fingerprint
        ?? workflowIntentFingerprint(captured.raw);
      // The bridge from the submission this run last understood coverage through. Author
      // claim ids are per-submission, so stable criteria alone do not tell a rephrased claim
      // from a new one; the previous submission's claims and their mappings do.
      const bridge = this.criterionBridge(run.id, submission);
      /*
       * Compacted once per run, from intent that cannot move.
       *
       * There is deliberately NO fingerprint comparison on this branch. Intent is frozen for
       * the run's whole life, so a comparison could only ever be true - and where a seam or a
       * legacy row made it false, being false would silently restore per-submission
       * compaction, which is the drift this replaced. The comparison lives on the write
       * instead: `intentFingerprint` is recorded WITH the criteria, so what they were
       * distilled from stays inspectable without being re-litigated every round.
       *
       * The pre-snapshot branch below keeps the comparison it always had, because a run with
       * no frozen intent genuinely is reading a Goal that moves.
       */
      // Read FRESH, not from `runRow`. That row was resolved before the capture above, which
      // shells out to git and can take seconds; a concurrent capture of this same run can
      // have compacted and frozen the criteria in between, and reusing the stale null would
      // start a second compaction the claim below is meant to prevent.
      /*
       * The intent this capture is judged against is the one its round began with (`getRunForRound`
       * above). An operator may apply a newer one while git runs, or while an earlier segment of
       * this round ran (editable intent, phase 3); this round then finishes against its own intent,
       * reads none of the new adoption's criteria and freezes none onto it. The next round
       * compacts the new intent.
       */
      const adoptionSequence = runRow.intentAdoption?.sequence ?? 0;
      const criteriaClaimKey = `${run.id}:${adoptionSequence}`;
      const runCriteria = frozenIntent
        ? this.store.getRunForRound(run.id, submission.round)?.criteria ?? null
        : null;
      const reuseParent = !frozenIntent
        && submission.refinementReason === "evidence_preflight"
        && submission.parentSubmissionId
        ? this.store.getSubmission(submission.parentSubmissionId)
        : null;
      const reuseSource = reuseParent
        ? WorkflowContextSnapshotSchema.safeParse(reuseParent.context)
        : null;
      const reuseRunCriteria = (source: WorkflowCriteriaSource, sourceSubmissionId: string) =>
        WorkflowContextSnapshotSchema.parse({
          ...reuseWorkflowContextCriteria(
            captured.raw,
            source,
            sourceSubmissionId,
            bridge.coverage,
            bridge.mappings,
          ),
          intentFingerprint,
        });
      /*
       * The run's one compaction, if another capture of it is already paying for one.
       *
       * Read before the branch and awaited inside it, so the decision is made from a single
       * synchronous observation. Waiting is strictly better than racing: the waiter reviews
       * against the same criteria the winner produced, which is what "one canonical set per
       * run" means, and it spends nothing to get there.
       */
      const inFlight = frozenIntent && !runCriteria ? this.runCriteriaClaims.get(criteriaClaimKey) : undefined;
      if (recovered) {
        context = { ...recovered, evidence: captured.raw.evidence };
        criteriaReused = true;
      } else if (runCriteria) {
        context = reuseRunCriteria(runCriteria, runCriteria.compactedFromSubmissionId);
        criteriaReused = true;
      } else if (inFlight) {
        const shared = await inFlight;
        if (shared) {
          context = reuseRunCriteria(shared, shared.compactedFromSubmissionId);
          criteriaReused = true;
        } else {
          // The winner's compaction failed, so this run has no criteria this turn and this
          // capture must not start a second attempt at one: the retry belongs to the next
          // submission, exactly as it does for the capture that actually failed. Degrading
          // the same way the winner did keeps the two consistent rather than reporting a
          // provider outage as a per-submission difference.
          context = WorkflowContextSnapshotSchema.parse({
            ...fallbackWorkflowContext(
              captured.raw,
              "Workflow context compaction was unavailable for this run's capture",
            ),
            intentFingerprint,
          });
        }
      } else if (
        reuseParent
        && reuseSource?.success
        && reuseSource.data.compaction.status === "model"
        && reuseSource.data.intentFingerprint === intentFingerprint
      ) {
        context = reuseWorkflowContextCriteria(
          captured.raw,
          reuseSource.data,
          reuseParent.id,
          this.store.listSubmissionCoverage(reuseParent.id),
        );
        criteriaReused = true;
      } else {
        /*
         * Claim this run's one compaction BEFORE spending anything on it.
         *
         * Registered synchronously, so between here and the first `await` below there is no
         * point at which another capture of this run can look and see nothing in flight. That
         * ordering is the whole guarantee: the compare-and-set on `run_criteria_json` decides
         * which RESULT is stored, and only this claim decides how many results get produced.
         *
         * A run with no frozen intent claims nothing - it compacts per submission by design,
         * and that is the pre-migration contract this must not change.
         */
        const claim = frozenIntent ? this.openRunCriteriaClaim(criteriaClaimKey) : null;
        try {
          const compact = this.options.compactContext;
          if (compact) {
            context = await this.schedule(() => compact(captured.raw), "capture");
          } else {
            // What each workflow-context call REPORTS it resolved, filled in before its first
            // attempt runs. Stable extraction and source reconciliation have separate ledger
            // purposes because they have separate prompts, schemas, and failure boundaries.
            // No `runner`/`model` override: the compaction stamps the snapshot from the pair the
            // call itself reports, which is the same one this ledger row is written from.
            context = await this.schedule(() => compactWorkflowContext(captured.raw, {
              deferReconciliation: true,
              spendContext,
              observer: observerFor("context_compaction"),
              reconciliationObserver: observerFor("context_reconciliation"),
              onExecution: (execution) => {
                contextExecutions.set("context_compaction", execution);
              },
              onReconciliationExecution: (execution) => {
                contextExecutions.set("context_reconciliation", execution);
              },
            }), "capture");
          }
          // Injected compactors remain a supported test/embedding seam. Stamp the daemon-owned
          // intent identity and clear reuse provenance regardless of how the compactor was supplied.
          context = WorkflowContextSnapshotSchema.parse({
            ...context,
            intentFingerprint,
            compaction: { ...context.compaction, reusedFromSubmissionId: null },
          });
          /*
           * This run's one compaction, paid for and frozen here.
           *
           * `workflowRunCriteriaFrom` returns null for a FALLBACK context, so a failed
           * compaction stores nothing and the next submission tries again - the retry behaviour
           * a failed compaction has always had. Freezing a fallback would be worse than
           * recompacting: every later submission would reuse an empty criteria set and report
           * it as the run's canonical criteria.
           *
           * The row wins over the value just computed. `freezeRunCriteria` sets only where the
           * column is still null and answers with what the run HOLDS, so a capture that raced
           * or resumed adopts the criteria already in play rather than reviewing this
           * submission against a second set nobody else can see.
           */
          const frozen = frozenIntent
            ? workflowRunCriteriaFrom(context, submission.id, Date.now())
            : null;
          const effective = frozen
            ? this.store.freezeRunCriteria(run.id, frozen, adoptionSequence)
            : null;
          if (effective && effective.compactedFromSubmissionId !== submission.id) {
            context = reuseRunCriteria(effective, effective.compactedFromSubmissionId);
            criteriaReused = true;
          }
          claim?.settle(effective);
        } finally {
          /*
           * Answer every waiter, then stand down.
           *
           * `settle` is idempotent through the promise itself - a second resolve is a no-op -
           * so the success path above and this backstop cannot disagree. The backstop matters
           * because a compaction can THROW, and a waiter blocked on a promise nobody resolves
           * would hang this run's capture for ever; null is the honest answer there, and it
           * degrades the waiter exactly as a fallback does.
           *
           * Removal is conditional on identity so a capture that failed cannot delete the
           * claim a later, healthy capture has already registered.
           */
          claim?.settle(null);
          if (claim && this.runCriteriaClaims.get(criteriaClaimKey) === claim.promise) {
            this.runCriteriaClaims.delete(criteriaClaimKey);
          }
        }
      }
      context = { ...context, ...pullRequestSnapshot };
      // Old runs already have their criterion identities. Classify only missing timing metadata,
      // against that frozen intent, rather than recompacting or reusing a broad override.
      const fulfillmentSource = frozenIntent ? this.store.getRunForRound(run.id, submission.round)?.criteria : undefined;
      if (context.compaction.status === "model" && fulfillmentSource && version
          && workflowHasPendingPullRequestAction(version.graph, submission.continuationNodeId)) {
        let classified = fulfillmentSource;
        if (fulfillmentSource.canonicalCriteria.some((criterion) => criterion.fulfilledByAction === undefined)) {
          const classificationContext = { ...context, canonicalCriteria: fulfillmentSource.canonicalCriteria };
          const classifications = await this.schedule(() => classifyWorkflowCriterionFulfillment(classificationContext, {
            execute: this.options.classifyCriterionFulfillment
              ?? (this.options.compactContext ? async () => ({ kind: "failed" as const,
                cause: "transport" as const, reason: "No injected criterion fulfillment classifier" }) : undefined),
            spendContext,
            observer: observerFor("criterion_fulfillment"),
            onExecution: (execution) => contextExecutions.set("criterion_fulfillment", execution),
          }), "capture");
          if (classifications && this.captureIsActive(run.id, submission.id)) {
            classified = this.store.freezeRunCriterionFulfillment({ runId: run.id, source: fulfillmentSource,
              classifications, submissionId: submission.id, now: Date.now(), adoptionSequence }) ?? fulfillmentSource;
          }
        }
        // A recovery child's context may predate the successful classification. Copy only
        // timing from the durable result; every other field and all historical contexts stay put.
        const timing = new Map(classified.canonicalCriteria.map((criterion) => [criterion.id, criterion.fulfilledByAction]));
        context = { ...context, canonicalCriteria: context.canonicalCriteria?.map((criterion) =>
          timing.get(criterion.id) === undefined ? criterion : { ...criterion, fulfilledByAction: timing.get(criterion.id) }) };
      }
      if (context.compaction.status === "model") {
        const parent = previousEvidenceSubmission(this.store, submission);
        const source = parent ? WorkflowContextSnapshotSchema.safeParse(parent.context) : null;
        const grant = parent ? this.store.runRepairGrant(run.id) : null;
        const startsMappingOperation = submission.triggerSource === "manual"
          || submission.refinementReason === "evidence_recovery"
          || Boolean(parent && grant && parent.round <= grant.round && grant.round < submission.round);
        // An explicit retry or the first round after a grant gets a fresh failure budget.
        // Completed mappings stay cached. A checkpoint on THIS submission always wins,
        // so restarting its capture cannot turn the operator's one request into a loop.
        const inherited = source?.success
          && (!startsMappingOperation || source.data.reconciliation?.status === "complete")
          ? source.data : undefined;
        context = await this.schedule(() => reconcileWorkflowCoverage(context, frozenCoverage, {
          previous: !publicationChanged && priorCapture.success && priorCapture.data.reconciliation
            ? priorCapture.data : context.reconciliation ? context : inherited,
          sourceCoverage: bridge.coverage, sourceMappings: bridge.mappings,
          reconcile: this.options.reconcileContext,
          // Injected compactors never fall through to a real provider in tests or embedders.
          ...(this.options.compactContext && !this.options.reconcileContext ? { execute: async () => ({
            kind: "failed" as const, cause: "transport" as const, reason: "No injected reconciler",
          }) } : {}),
          spendContext,
          reconciliationObserver: observerFor("context_reconciliation"),
          onReconciliationExecution: (execution) => contextExecutions.set("context_reconciliation", execution),
          active: () => this.captureIsActive(run.id, submission.id),
          onProgress: (progress) => {
            if (this.captureIsActive(run.id, submission.id)) this.store.updateSubmissionCapture(submission.id, {
              context: workflowJson(WorkflowContextSnapshotSchema.parse(progress)), evidence: workflowJson(progress.evidence),
            }, Date.now());
          },
        }), "capture");
      }
      if (attemptDenied) return attemptDenied;
      const currentRun = this.store.getRun(run.id);
      const currentSubmission = this.store.getSubmission(submission.id);
      if (
        !currentRun
        || !currentSubmission
        || currentRun.status !== "capturing"
        || currentSubmission.status !== "capturing"
      ) {
        return {
          ok: false,
          reason: "conflict",
          message: "The workflow submission stopped while evidence was being compacted",
          current: this.presentRun(currentRun),
        };
      }
      const beforeActivation = recheckLiveCapture();
      if (beforeActivation) return beforeActivation;
      const selectionSource = previousCapturedEvidenceSubmission(this.store, submission);
      const operatorAnswers = frozenIntent && binding.sessionId
        ? this.operatorAnswers(binding.sessionId, frozenIntent, run.id, binding)
        : [];
      if (!operatorAnswers) throw new Error(WORKFLOW_OPERATOR_ANSWERS_TOO_LARGE);
      context = WorkflowContextSnapshotSchema.parse({
        ...context,
        ...(operatorAnswers.length ? { operatorAnswers } : {}),
        coverageSelection: selectWorkflowCoverageClaims({
          canonicalCriteria: context.canonicalCriteria ?? [],
          criterionMappings: context.criterionMappings ?? [],
          coverage: frozenCoverage,
          previous: selectionSource ? submissionCoverageSelection(this.store, selectionSource, currentSubmission) : undefined,
          sourceSubmissionId: selectionSource?.id ?? null,
        }),
      });
      const withDigest = (value: string) => digest
        ? createHash("sha256").update(JSON.stringify([value, digest])).digest("hex") : value;
      const fingerprint = withDigest(workflowContextFingerprint(context));
      const repositoryFingerprint = withDigest(workflowRepositoryFingerprint(context));
      const shippingOnlyContinuation = submission.refinementReason === "session_action"
        && submission.continuationNodeId !== null
        && version !== null
        && version !== undefined
        && sessionActionContinuationReachesOnlyEnd(
          version.graph,
          submission.continuationNodeId,
        );
      const enforcingReadiness = !shippingOnlyContinuation
        && workflowEvidenceReadinessPolicyEnforces(version?.evidenceReadinessPolicy);
      const readiness = shippingOnlyContinuation
        ? null
        : frozenCoverage.length === 0 && !enforcingReadiness
          ? null
          : evaluateWorkflowEvidenceReadiness({
            canonicalCriteria: context.canonicalCriteria ?? [],
            criterionMappings: context.criterionMappings ?? [],
            coverage: frozenCoverage,
            selection: context.coverageSelection,
            evidence: this.store.submissionFrozenEvidenceIdentities(submission.id),
            unavailableReason: context.compaction.status === "fallback"
              ? context.compaction.error ?? "Workflow context compaction was unavailable"
              : null,
            enforceCoverage: enforcingReadiness,
            pendingPullRequestAction: version != null
              && workflowHasPendingPullRequestAction(version.graph, submission.continuationNodeId),
            });
      const finalCapture = {
        context: workflowJson(context),
        evidence: workflowJson(context.evidence),
        fingerprint,
        repositoryFingerprint,
        readiness,
      };
      // Guards can inspect the candidate before the repository claim and final
      // context become durable together. A readiness hold freezes it separately.
      const runnable = digest ? {
        ...currentSubmission, context: finalCapture.context, evidence: finalCapture.evidence,
        evidenceFingerprint: fingerprint, repositoryFingerprint, readiness,
      } : this.store.updateSubmissionCapture(submission.id, { ...finalCapture, status: "running" });
      /*
       * The WORK, not the submission's identity.
       *
       * Comparing identity here is what made this refusal unreachable in practice. Identity
       * includes the transcript anchor; the repair packet is typed into that transcript
       * before anyone can resubmit, so the two fingerprints had already diverged whether or
       * not a byte of the work had. Two refusals fired in the system's whole history while
       * whole runs spent their budgets re-reviewing byte-identical trees.
       *
       * The previous row is resolved through its identity because that is what the callers
       * hand down, and it stays that way: identity is what trigger keys and idempotency are
       * built on, and this is a read, not a second source of truth. Where the previous row
       * predates the column it has no work-hash at all, so the comparison falls back to the
       * identity it always used - historical rows keep historical behaviour rather than
       * being retroactively judged by a hash they were never given.
       */
      const previous = previousFingerprint
        ? this.store.listSubmissions(run.id)
          .filter((row) => row.id !== submission.id
            && row.evidenceFingerprint === previousFingerprint)
          .at(-1) ?? null
        : null;
      const unchanged = previous?.repositoryFingerprint
        ? previous.repositoryFingerprint === repositoryFingerprint
        : Boolean(previousFingerprint) && fingerprint === previousFingerprint;
      if (unchanged && !allowUnchanged) {
        const refusedAt = Date.now();
        this.store.transact(() => {
          if (digest) this.store.commitRepositoryCaptureActivation({ submissionId: submission.id, digest, capture: finalCapture }, refusedAt);
          this.store.setSubmissionState(submission.id, "failed", refusedAt);
        });
        // Append BEFORE counting, so the count includes this refusal and the two reads can
        // never disagree about whether the current one is in it.
        this.store.appendEvent(run.id, "resubmit_refused_unchanged", {
          triggerKey: submission.triggerKey,
          evidenceFingerprint: fingerprint,
        }, refusedAt);
        const refusals = this.store.consecutiveUnchangedRefusals(run.id);
        // Stated as a comparison, not an ordinal. Refusals 1 and 2 each get a nudge; the run
        // blocks when the count EXCEEDS the limit, i.e. on the third. Reading it as "stop after
        // the second" blocks a round early and silently shortens the repair loop.
        const exhausted = refusals > UNCHANGED_EVIDENCE_NUDGE_LIMIT;
        this.store.setRunState(
          run.id,
          exhausted ? "blocked" : "waiting_for_session",
          exhausted ? "unchanged_evidence_exhausted" : "unchanged_evidence",
          { evidenceFingerprint: fingerprint, unchangedRefusals: refusals },
          refusedAt,
        );
        if (exhausted) {
          this.store.appendEvent(run.id, "unchanged_evidence_exhausted", {
            submissionId: submission.id,
            evidenceFingerprint: fingerprint,
            refusals,
          }, refusedAt);
        }
        this.publishRun(run.id);
        // Outside the capture lock's critical decision but inside the same turn: the nudge is a
        // delivery. Queue drain may re-arm on confirmation; prompted completion waits for the
        // delivered work's next natural completed generation. That is what supplies the NEXT
        // legitimate claim; resetting the prompted guard here would spin capture against a
        // session that is not changing.
        if (!exhausted) {
          releaseClaim = false;
          this.scheduleUnchangedEvidenceNudge(run.id, submission.id, refusals);
        }
        return {
          ok: false,
          reason: "unchanged_evidence",
          message: "Evidence has not changed; explicitly confirm an unchanged resubmission to continue",
        };
      }
      const operatorAnswerIds = {
        operatorAnswerReviewIds: operatorAnswers.flatMap(answer => "reviewId" in answer ? [answer.reviewId] : []),
        operatorDecisionIds: operatorAnswers.flatMap(answer => "decisionId" in answer ? [answer.decisionId] : []),
      };
      this.store.appendEvent(run.id, "submission_captured", {
        submissionId: submission.id,
        ...(context.operatorAnswers?.length ? {
          operatorAnswerCount: context.operatorAnswers.length,
          operatorAnswersDigest: operatorAnswersDigest(context.operatorAnswers),
          ...(Buffer.byteLength(JSON.stringify(operatorAnswerIds)) < WORKFLOW_LIMITS.eventPayloadBytes / 2 ? operatorAnswerIds : {}),
        } : {}),
        evidenceFingerprint: fingerprint,
        previousFingerprint: previousFingerprint ?? null,
        compaction: context.compaction.status,
        criteriaReused,
        criteriaSourceSubmissionId:
          context.compaction.reusedFromSubmissionId ?? submission.id,
        readiness: readiness?.status ?? "not_evaluated",
      }, Date.now());
      const sealAction = actionAttempt ? await this.prepareSessionActionContinuation(runnable, action) : undefined;
      const guardConflict = (): WorkflowRuntimeMutation<WorkflowSubmitResult> => {
        this.publishRun(run.id);
        return {
          ok: false,
          reason: "conflict",
          message: "The captured evidence did not satisfy this submission's activation guard",
          current: this.presentRun(this.store.getRun(run.id)),
        };
      };
      if (sealAction === false) return guardConflict();

      // Validate the action asynchronously, then commit its receipts and the exact
      // checkout disposition together. Only publish or activate after SQLite commits.
      const disposition = this.store.transact(() => {
        if (sealAction && !sealAction()) return "conflict";
        if (version && !shippingOnlyContinuation) {
          const evaluated = evidenceReadinessEvaluatedEvent({
            submission: runnable,
            readiness,
            coverage: frozenCoverage,
            version,
          });
          this.store.appendEvent(
            run.id,
            "evidence_readiness_evaluated",
            evaluated.payload,
            Date.now(),
            evaluated.eventId,
          );
        }
        if (enforcingReadiness && context.reconciliation?.status !== "complete"
            && context.reconciliation && readiness?.gapCodes.includes("missing_coverage")) {
          if (digest) this.store.updateSubmissionCapture(submission.id, finalCapture);
          this.store.failEvidencePreparation({
            submissionId: submission.id, kind: "mapping",
            automatic: this.automaticEvidencePreparation(binding, submission),
            detail: { submissionId: submission.id, error: context.reconciliation.error ?? "Criterion mapping did not complete" },
            now: Date.now(),
          });
          this.store.appendEvent(run.id, "evidence_reconciliation_error", {
            submissionId: submission.id, attempts: context.reconciliation.attempts, cause: context.reconciliation.cause,
          }, Date.now());
          return "mapping";
        }
        if (enforcingReadiness && readiness?.status === "gaps") {
          if (digest) this.store.updateSubmissionCapture(submission.id, finalCapture);
          if (binding.state === "active" && this.store.continueExhaustedEvidenceReadiness(submission.runId, submission.id, Date.now())) return "exhausted";
          const waitedAt = Date.now();
          this.store.setSubmissionState(
            submission.id,
            "waiting_for_evidence_readiness",
            waitedAt,
          );
          this.store.setRunState(
            run.id,
            "waiting_for_evidence_readiness",
            "evidence_readiness",
            {
              submissionId: submission.id,
              gapCodes: readiness.gapCodes,
            },
            waitedAt,
          );
          this.store.appendEvent(run.id, "evidence_readiness_waiting", {
            submissionId: submission.id,
            round: submission.round,
            segment: submission.segment,
            gapCodes: readiness.gapCodes,
          }, waitedAt, `evidence-readiness-wait:${submission.id}`);
          return "waiting";
        }
        if (digest) this.store.commitRepositoryCaptureActivation({ submissionId: submission.id, digest, capture: finalCapture });
        if (sealAction) this.store.setRunState(run.id, "running", "activating", null, Date.now());
        return "activate";
      });
      if (disposition === "conflict") return guardConflict();
      releaseClaim = false;
      if (disposition === "activate" || disposition === "exhausted") this.engine.activateSubmission(submission.id);
      this.publishRun(run.id);
      if (disposition === "waiting") this.scheduleEvidenceReadinessDelivery(submission.id);
      if (sealAction || disposition === "exhausted") this.scheduleQueuedDeliveries(binding.noteKey);
      return { ok: true, value: { run: this.store.getRun(run.id)!, submission: disposition === "activate" && !digest ? runnable : this.store.getSubmission(submission.id)! } };
      });
    } catch (error) {
      let message = error instanceof Error ? error.message : String(error);
      if (error instanceof StackDiffBaseError && error.transient && this.captureIsActive(run.id, submission.id)) {
        const failure = error.transient;
        if (failure.kind === "network" || !failure.skipped) failures++;
        if (failures < 3) {
          // captureStableWorkflowContext has already discarded any unaccepted seal.
          // No lock, checkout watch or ten-minute repository deadline spans the wait.
          const retryAt = transientRetryAt(failure, Date.now(), failures);
          const signal = this.captureShutdown.signal;
          this.captureRetryWaits.add(submission.id);
          try {
            onRetryWait?.();
            await delay(Math.max(1, retryAt - Date.now()), undefined, { signal });
          } catch (error) {
            if (!signal.aborted) throw error;
          } finally {
            this.captureRetryWaits.delete(submission.id);
          }
          if (signal.aborted) return { ok: false, reason: "conflict", message: "Capture interrupted by shutdown" };
          continue;
        }
        message = `GitHub capture failed after ${failures} attempts. ${message}`;
      }
      if (this.captureIsActive(run.id, submission.id)) {
        const imageFailure = error instanceof WorkflowImageEvidenceError;
        const phase = imageFailure ? "image_evidence_capture" : "capture_error";
        // Omitted rather than null when there is no item: the decoder reads absent and null
        // alike, so `capture_error` keeps declaring only `error` and `code`.
        const failingItem = imageFailure ? error.item : null;
        const captureCode = sealing && error instanceof RepositoryCaptureSpaceError
          ? error.code : retryableChange ? "repository_capture_changed" : "repository_capture_unavailable";
        const detail = {
          error: message,
          ...(imageFailure ? { code: error.code }
            : sealing ? { code: captureCode } : {}),
          ...(failingItem
            ? { itemName: failingItem.displayName, itemClientId: failingItem.clientItemId }
            : {}),
        };
        if (imageFailure) {
          const reserved = this.store.listReservedWorkflowEvidence(submission.id);
          const agentSource = failingItem && reserved.some(item =>
            item.clientItemId === failingItem.clientItemId && item.sourceKind === "agent");
          // Only the dashboard can supply operator images lost before the
          // batch froze. Never ask the session to replace them or omit them.
          const frozen = new Set(this.store.listInheritableSubmissionEvidence(submission.id).map(item => item.stagingId));
          const needsOperator = reserved.some(item =>
            (item.sourceKind === "upload" || item.sourceKind === "retained") && !frozen.has(item.id));
          this.store.failEvidencePreparation({
            submissionId: submission.id, kind: "capture", detail, now: Date.now(),
            automatic: Boolean(agentSource) && !needsOperator && this.automaticEvidencePreparation(binding, submission),
          });
          this.scheduleEvidenceCaptureRepair(submission.id);
        } else {
          const now = Date.now();
          this.store.transact(() => {
            this.store.setSubmissionState(submission.id, "failed", now);
            this.liftUnverifiedStageException(submission.id, now);
            this.store.setRunState(run.id, "blocked", phase, detail, now);
          });
        }
        this.store.appendEvent(run.id, phase, {
          submissionId: submission.id,
          ...detail,
        }, Date.now());
        this.publishRun(run.id);
      } else {
        return {
          ok: false,
          reason: "conflict",
          message: "The workflow submission stopped during evidence capture",
          current: this.presentRun(this.store.getRun(run.id)),
        };
      }
      return {
        ok: false,
        reason: "stale_capture",
        message: `Workflow evidence capture failed: ${message}`,
      };
    } finally {
      if (candidate) await discardWorkflowCandidate(this.repositoryArtifacts, candidate);
      if (releaseClaim) await this.repositoryArtifacts.release(submission.id);
    }
  }

  private priorFeedback(runId: string): PersonaFeedbackSummary[] {
    const run = this.store.getRun(runId);
    const version = run ? this.store.getWorkflowVersionById(run.workflowVersionId) : null;
    const nodes = new Map(
      (version?.graph.nodes ?? []).filter(isVerdictNode).map((node) => [node.id, node]),
    );
    const firstRound = this.store.reviewStartRound(runId);
    const submissions = this.store.listSubmissions(runId).filter(submission => submission.round >= firstRound);
    return submissions.flatMap((submission) => {
      const staleDecisions = this.store.submissionRequiresOperatorDecisionRefresh(runId, submission.id);
      return this.store.listAttempts(submission.id).flatMap((attempt) => {
        const parsed = PersonaVerdictSchema.safeParse(attempt.verdict);
        const node = nodes.get(attempt.nodeId);
        if (!parsed.success || parsed.data.verdict !== "fail" || !node) return [];
        if (staleDecisions && node.kind === "persona") return [];
        const verdict: PersonaVerdict = parsed.data;
        return [{
          personaName: verdictAuthor(node),
          origin: { submissionId: submission.id, round: submission.round, segment: submission.segment, attemptId: attempt.id, createdAt: attempt.createdAt },
          summary: verdict.summary,
          requestedChanges: verdict.requestedChanges.map((item) => item.title),
        }];
      });
    });
  }

  private liftUnverifiedStageException(submissionId: string, now: number): void {
    const exception = this.store.stageExceptionForSubmission(submissionId);
    if (!exception || exception.liftedAt !== undefined) return;
    const run = this.store.getRun(exception.runId);
    if (!run) return;
    this.store.setRunDisabledNodes(run.id, (run.disabledNodeIds ?? []).filter(id => id !== exception.nodeId), [{
      kind: "node_enabled", payload: { nodeId: exception.nodeId, requestId: exception.requestId, reason: "scope_changed" },
    }], now);
  }

  private captureIsActive(runId: string, submissionId: string): boolean {
    return this.store.getRun(runId)?.status === "capturing"
      && this.store.getSubmission(submissionId)?.status === "capturing";
  }

  publishRuntimeTransfer(bindingIds: readonly string[]): void {
    for (const id of bindingIds) {
      this.publishBinding(id);
      const run = this.store.activeRunForBinding(id);
      if (run) this.publishRun(run.id);
    }
  }

  settleRuntimeTransfer(bindingIds: readonly string[]): void {
    for (const id of bindingIds) this.store.orphanBinding(id, "session_disappeared");
    this.publishRuntimeTransfer(bindingIds);
  }

  private reconcileBindingsAfterDiscovery(): void {
    for (const binding of this.store.listBindings()) {
      if (binding.state !== "active" || transferProtectsBinding(binding) || this.localPlanOwnsBinding(binding)
        || this.hibernationHoldsBinding(binding)) continue;
      const session = binding.sessionId ? this.registry.getSession(binding.sessionId) : undefined;
      const updated = !session || session.state === "exited"
        ? this.store.orphanBinding(binding.id, "session_disappeared")
        : binding.noteKey !== noteKeyFor(session)
          ? this.store.pauseBinding(binding.id, "conversation_changed")
          : null;
      if (!updated) {
        if (session && !binding.ownerTaskId) this.store.recordBindingTask(session.id, binding.noteKey);
        continue;
      }
      this.publishBinding(updated.id);
      const run = this.store.activeRunForBinding(updated.id);
      if (run) this.publishRun(run.id);
    }
  }

  /**
   * A hibernated terminal task resumed as a new process on its conversation: the bindings armed
   * on the stopped session for THAT conversation (`noteKey`, the hibernation's) follow the new
   * one. A binding the stopped session held for any other conversation stays where it is: it
   * belongs to a conversation this Resume did not reopen. Only an armed binding moves -
   * hibernation is refused while a run is open, so none has a delivery in flight - and only to
   * the same agent.
   *
   * The conversation's own binding (no `repoRoot`) moves only into the same checkout, the
   * compatibility `reattach` asks for. Each secondary repository's binding (`ensureRepoBinding`)
   * reviews its own worktree rather than the session's, so it moves with the session and keeps
   * that worktree: its `sessionCwd` never equals the session's, and requiring it to would leave
   * it on the stopped session where no review could find a live one.
   *
   * A conversation armed in another checkout than the one it reopened in (the session changed
   * directory after its workflow was armed) carries none of them into a checkout they were not
   * armed for. Nor are they left active on the stopped session: they are orphaned, as any
   * binding whose session leaves is, so the workflow reads as detached and the operator can
   * reattach it.
   *
   * Writes only, and answers the bindings it moved or orphaned: Resume makes these moves in the same
   * transaction as the task's own row, and publishes them with `announceBindings` once it has
   * committed.
   */
  followResumedConversation(priorSessionId: string, noteKey: string, session: Session, now = Date.now()): string[] {
    const held = this.store.listBindings().filter((binding) =>
      binding.sessionId === priorSessionId && binding.state === "active" && binding.noteKey === noteKey
      && !(binding.sessionAgent && binding.sessionAgent !== session.agent));
    const own = held.filter((binding) => !binding.repoRoot);
    if (own.some((binding) => binding.sessionCwd !== session.cwd)) {
      return held.flatMap((binding) => {
        const orphaned = this.store.orphanBinding(binding.id, "session_disappeared", now);
        return orphaned ? [orphaned.id] : [];
      });
    }
    const moved: string[] = [];
    for (const binding of held) {
      const secondary = Boolean(binding.repoRoot);
      const updated = this.store.reattachBinding(binding.id, {
        noteKey: noteKeyFor(session),
        sessionId: session.id,
        sessionAgent: session.agent,
        sessionName: session.name,
        sessionCwd: secondary ? binding.sessionCwd : session.cwd,
        sessionRepoRoot: secondary ? binding.sessionRepoRoot : session.repoRoot,
      }, now, "hibernate");
      if (updated) moved.push(updated.id);
    }
    return moved;
  }

  /**
   * Publish bindings a caller moved inside its own transaction (`followResumedConversation`),
   * once that has committed, so no dashboard is shown a move that was then rolled back.
   */
  announceBindings(ids: readonly string[]): void {
    for (const id of ids) this.publishBinding(id);
  }

  /**
   * A hibernated task's binding is not orphaned by its session leaving: Resume reopens the same
   * conversation (`@shared/hibernation.ts`) - under the same session id for an Agent SDK session,
   * and through `followResumedConversation` for a terminal one - so the armed workflow is still
   * the one that will judge its work. Only the binding for THAT conversation is held: one the
   * session held for another conversation is orphaned as usual, since no Resume carries it.
   */
  private hibernationHoldsBinding(binding: WorkflowBinding): boolean {
    return hibernationHoldsConversation(this.registry.listTasks(), binding.sessionId, binding.noteKey);
  }

  private localPlanOwnsBinding(binding: WorkflowBinding): boolean {
    return this.registry.listTasks().some((task) => localPlanRecoveryPending(this.registry, task, this.store, binding.id));
  }

  /**
   * Put every interrupted session action back on a path forward, exactly once each.
   *
   * Runs AFTER `engine.start()` on purpose. The engine's own recovery is what converts a run
   * stopped mid-capture into the blocked `capture_interrupted` state, and a reserved child
   * segment is resumed from precisely that state through the existing capture-resume
   * boundary - so this has to see the engine's answer, not race it.
   *
   * Every transition below is idempotent and none of them types anything an operator did not
   * already authorize. In particular an UNCERTAIN write is never resent: the packet may have
   * landed, so the only safe move is to leave the run blocked for a human to resolve, which
   * `recoverSendingDeliveries` has already done by the time this runs.
   */
  private recoverSessionActions(noteKey?: string): void {
    for (const attempt of this.store.listWaitingActionAttempts()) {
      const resolved = this.resolveSessionAction(attempt.id);
      if (!resolved) continue;
      const { state, binding } = resolved;
      if (noteKey !== undefined && binding.noteKey !== noteKey) continue;
      const delivery = state.deliveryId ? this.store.getDelivery(state.deliveryId) : null;
      // A waiting attempt that owns NO packet at all: prepare the one it needs.
      // `prepareDelivery` is keyed on the attempt, so a packet prepared before the restart is
      // returned rather than duplicated.
      //
      // A refused or cancelled packet is deliberately NOT re-prepared here. It is positive
      // proof that nothing was typed, and re-preparing would retry, on every daemon start, a
      // write the operator never re-authorized. The observer blocks it instead.
      if (!delivery) {
        this.scheduleSessionActionDelivery(attempt.id);
        continue;
      }
      // Prepared but never typed. Live re-attempts through the ordinary send path, which
      // re-asks every consent gate; Preview stays exactly where it is.
      if (delivery.state === "prepared") {
        if (binding.deliveryMode === "live") this.schedulePreparedDelivery(delivery.id);
        continue;
      }
      // Delivered. Pickup and settle are observations, not stored progress, so the sweep
      // simply picks them up again from the durable anchor - a restart cannot fabricate the
      // pickup proof it did not have.
      if (delivery.state !== "delivered") continue;
      // The adapter had already completed and a child segment was reserved. Resume that
      // reservation rather than reserving another: `reserveSessionActionContinuation` returns
      // the same row, and the capture below refills it.
      if (state.wait === "capturing" && state.continuationSubmissionId) {
        const child = this.store.getSubmission(state.continuationSubmissionId);
        if (!child) continue;
        // Tracked rather than awaited, for the reason recovery is not an async function: it
        // runs on the daemon's start path, and blocking it on git for every waiting action
        // would delay every other run's recovery behind one repository. The sequence inside
        // is what has to be ordered, and it is.
        this.trackBackgroundTask(this.recoverSessionActionCapture(attempt.id, child).catch((error) => {
          this.blockSessionAction(
            attempt.id,
            "capture_failed",
            error instanceof Error ? error.message : String(error),
          );
        }));
      }
    }
  }

  /**
   * Observe again every action blocked only because its bound session was away, once that
   * session is running - and end the absence clock of any action still waiting on it.
   *
   * Driven by the registry's session stream, so the re-check happens when the session returns
   * rather than on the next sweep, and once on startup for blocks a previous daemon left.
   * `session_lost` says nothing about the work: the delivery, anchor and pickup the attempt
   * had already recorded all still hold, so the attempt resumes from them and spends no repair
   * round. Every completion proof is still required afterwards; this only lets the observer
   * look again. An attempt that never got its packet out is re-prepared through the ordinary
   * recovery path, which re-asks every consent gate before typing anything.
   */
  private recheckLostSessionActions(sessionId?: string, now = Date.now()): void {
    for (const binding of this.store.listBindings()) {
      if (binding.state !== "active" || !binding.sessionId) continue;
      if (sessionId !== undefined && binding.sessionId !== sessionId) continue;
      const run = this.store.activeRunForBinding(binding.id);
      if (!run || !this.lostSessionReturned(binding)) continue;
      const attempt = this.store.recoverableLostSessionAction(run);
      if (attempt) {
        this.reopenLostSessionAction(run.id, attempt.id, "session_returned", null, now);
        continue;
      }
      if (run.status === "waiting_for_action") this.clearSessionActionAbsence(run.id, now);
    }
  }

  /**
   * End the absence clock of every action still waiting on this run, because its session is
   * live again.
   *
   * The observer clears the clock too, but only when one of its samples happens to land while
   * the session is up. A session that is missed, found and missed again between two samples
   * would otherwise carry the FIRST miss's start time into the second, so brief misses would
   * add up to the grace window and block an action whose session kept coming back. The return
   * is the boundary, so the return is what resets it.
   */
  private clearSessionActionAbsence(runId: string, now: number): void {
    for (const attempt of this.store.listWaitingActionAttempts(runId)) {
      const state = this.store.sessionActionState(attempt);
      if (state?.sessionMissingSince == null) continue;
      this.store.updateSessionActionState(attempt.id, { ...state, sessionMissingSince: null }, now);
    }
  }

  /** The binding's session is running again, in the conversation the binding was armed for. */
  private lostSessionReturned(binding: WorkflowBinding): boolean {
    const session = binding.sessionId ? this.registry.getSession(binding.sessionId) : undefined;
    return Boolean(session && session.state !== "exited" && noteKeyFor(session) === binding.noteKey);
  }

  /** Re-arm a refused action packet and offer it once through the ordinary send path. */
  private redeliverRefusedSessionAction(runId: string, deliveryId: string, requestId: string | null, now: number): boolean {
    const rearmed = this.store.rearmRefusedSessionAction({ runId, deliveryId, requestId, now });
    if (!rearmed) return false;
    this.publishRun(runId);
    const binding = this.store.getBinding(this.store.getRun(runId)?.bindingId ?? "");
    if (binding?.deliveryMode === "live") this.schedulePreparedDelivery(deliveryId);
    return true;
  }

  private reopenLostSessionAction(
    runId: string,
    attemptId: string,
    source: "session_returned" | "operator",
    requestId: string | null,
    now: number,
  ): WorkflowNodeAttempt | null {
    const reopened = this.store.reopenLostSessionActionAttempt({ runId, attemptId, source, requestId, now });
    if (!reopened) return null;
    workflowLog("info", { event: "session_action_rechecked", call: attemptId });
    this.publishRun(runId);
    const binding = this.store.getBinding(this.store.getRun(runId)?.bindingId ?? "");
    if (binding) this.recoverSessionActions(binding.noteKey);
    this.scheduleSessionActionProofCheck();
    return reopened;
  }

  /**
   * Pick one interrupted continuation back up, in the order its three durable states require.
   *
   * Seal first: a child whose evidence is durable and whose receipt is not needs its receipt,
   * not a second capture - the capture guard requires the run and the submission to both be
   * `capturing`, and a completed capture left neither. Only when that is refused does the row
   * get resumed and refilled, and `resumeCapture` is what puts the pair back into the state
   * the capture path requires.
   */
  private async recoverSessionActionCapture(
    attemptId: string,
    child: WorkflowSubmission,
  ): Promise<void> {
    if (child.status !== "capturing" && await this.sealCapturedContinuation(attemptId, child)) {
      return;
    }
    const run = this.store.getRun(child.runId);
    if (child.status === "failed" && run?.status === "blocked") {
      this.store.resumeCapture(run.id, child.id, CAPTURE_RESUMABLE_PHASES);
    }
    await this.captureSessionActionContinuation(attemptId, Date.now());
  }

  private captureLocalInspector(): boolean {
    const inspector = getInspectorConfig();
    return inspector.enabled && inspector.localReview;
  }

  /**
   * Finish a continuation whose evidence survived but whose receipt did not.
   *
   * Returns false when this child was not in fact captured, so the caller falls through to the
   * ordinary capture-resume path. `activateSubmission` is what moves the run out of the
   * `capture_interrupted` state the engine's own recovery left it in.
   */
  private async sealCapturedContinuation(
    attemptId: string,
    child: WorkflowSubmission,
  ): Promise<boolean> {
    const resolved = this.resolveSessionAction(attemptId);
    if (!resolved) return false;
    const { binding, version } = resolved;
    if (!WorkflowContextSnapshotSchema.safeParse(child.context).success) return false;
    if (workflowRequiresRepositoryCapture(version.graph, workflowCapturedLocalInspector(child.evidence), child) && !this.store.hasActiveRepositoryClaim(child.id)) return false;
    const seal = await this.prepareSessionActionContinuation(child, resolved);
    if (!seal || !seal()) return false;
    this.scheduleQueuedDeliveries(binding.noteKey);
    this.store.appendEvent(child.runId, "session_action_continuation_resealed", {
      attemptId,
      submissionId: child.id,
    });
    this.engine.activateSubmission(child.id);
    this.publishRun(child.runId);
    return true;
  }

  /** Only the engine's interrupted reservation can authorize a restart check. A transfer
   * hold, an old block, and a refused check all share the phase but carry no such marker. */
  private recoverInterruptedCaptures(): void {
    for (const run of this.store.listOpenRunMetadata(["blocked"], "capture_interrupted")) {
      const id = captureInterruption(run)?.restartSubmissionId;
      if (!id) continue;
      this.trackBackgroundTask(this.recoverInterruptedCapture(run.id, id).catch(error => {
        workflowLog("error", { event: "capture_restart_failed", run: run.id, submission: id,
          message: resumptionFailureMessage(error) });
      }));
    }
  }

  private async recoverInterruptedCapture(runId: string, id: string): Promise<void> {
    const run = this.store.getRun(runId);
    const submission = this.store.latestSubmission(runId);
    if (!run || externallySourced(run) || submission?.id !== id || submission.status !== "failed"
      || submission.mode !== "full_workflow" || submission.continuationNodeAttemptId
      || this.store.stageExceptionForSubmission(id)) return;
    const snapshot = WorkflowContextSnapshotSchema.safeParse(submission.context).data;
    const receipt = `capture-auto-resumed:${id}`;
    const repeated = this.store.latestEvent(runId, "capture_auto_resumed")?.eventId === receipt;
    const readiness = readinessCaptureKind(submission);
    if (!repeated && (readiness === "repair" || (readiness === "mapping" && snapshot?.reconciliation))) return;

    const checkoutFor = (binding: WorkflowBinding | null) => {
      const session = binding?.sessionId && this.registry.getSession(binding.sessionId);
      if (!binding || binding.state !== "active" || !session || transferForNote(binding.noteKey)
        || !this.ownsWorkflowCheckout(binding, session)
        || this.store.bindingOwnerRefusal(binding, session.id, binding.noteKey)) return null;
      return workflowCheckoutPath(binding, session);
    };
    const binding = this.store.getBinding(run.bindingId);
    const checkout = checkoutFor(binding);
    const head = snapshot && capturedHead(snapshot.evidence);
    const tree = snapshot?.evidence.contentTreeOid;
    let refusal: string | null = null;
    if (repeated) {
      refusal = "Automatic resume was interrupted";
    } else if (!head || !FULL_SHA.test(head) || !tree || !FULL_SHA.test(tree)) {
      refusal = "Missing saved HEAD or working tree";
    } else if (!checkout || checkout !== snapshot?.session.cwd) {
      refusal = "Cannot verify the original checkout";
    } else {
      const current = await (this.options.readPublishedCheckout ?? captureWorktreeTree)(checkout).catch(() => null);
      if (!current?.headOid || !current.treeOid) refusal = "Cannot verify HEAD or working tree";
      else if (current.headOid !== head) refusal = "HEAD changed";
      else if (current.treeOid !== tree) refusal = "Working tree changed";
    }

    // Git yielded. Recheck ownership and the exact stop, then commit the receipt with
    // Resubmit's compare-and-set. A second daemon death cannot spend the retry twice.
    const resumed = this.store.transact(() => {
      const current = this.store.getRun(runId);
      if (this.stopping || current?.status !== "blocked" || current.currentPhase !== "capture_interrupted"
        || captureInterruption(current)?.restartSubmissionId !== id) return;
      const latest = this.store.latestSubmissionMetadata(runId);
      if (latest?.id !== id || latest.status !== "failed") return;
      const owner = this.store.getBinding(current.bindingId);
      const now = Date.now();
      if (!refusal && owner && owner.sessionId === binding?.sessionId && checkoutFor(owner) === checkout) {
        const prepared = this.resumeReservedCapture(owner, current, submission, now);
        if (prepared) {
          this.store.appendEvent(runId, "capture_auto_resumed", { submissionId: id }, now, receipt);
          return prepared;
        }
      }
      this.store.setRunState(runId, "blocked", "capture_interrupted", {
        code: "capture_restart_refused", error: refusal ?? "Cannot verify the original reservation",
      }, now);
      return null;
    });
    if (resumed === undefined) return;
    this.publishRunContained(runId);
    if (resumed) await this.captureAndActivate(
      resumed.binding, resumed.run, resumed.submission, resumed.previousFingerprint, false, { restartResume: true },
    );
  }

  private resumeStageExceptions(): void {
    for (const submissionId of this.store.pendingStageExceptions()) {
      const operation = this.store.stageExceptionForSubmission(submissionId);
      if (operation) this.queueStageException(operation);
    }
  }

  private startEngineAndMaintenance(): void {
    this.publishHandoffs.tick();
    this.attention.tick();
    this.engine.start();
    this.resumeStageExceptions();
    this.recoverSessionActions();
    this.recoverInterruptedCaptures();
    // A run blocked as `session_lost` before this daemon started - by the restart that brought
    // it here, or by a build that blocked on the first sample - is re-checked now that
    // discovery knows which sessions are back.
    this.recheckLostSessionActions();
    this.reconcileSupersededClosedPrRuns();
    this.evaluateRetiredGateWaits();
    this.lastRecoveryAt = Date.now();
    workflowLog("info", { event: "recovery_complete", at: this.lastRecoveryAt });
    this.trackBackgroundTask(this.sweepRetention());
    if (!this.resumptionTimer) {
      // Started here, beside retention, for the same reason retention is: both need the first
      // completed discovery sweep before they mean anything. A resumption observer running
      // before sessions are known would see every binding as orphaned.
      this.resumptionTimer = setInterval(
        () => {
          void this.sweepResumptions();
          // The SAME timer as the resumption sweep, deliberately. Both ask "has the bound
          // session stopped?", and a second poller asking that would be a second answer -
          // with its own window, its own settle threshold, and its own idea of idle.
          void this.sweepSessionActions();
          // Also here rather than on a timer of its own: this asks whether provider-owned
          // cleanup for a blocked run has settled. One observer, one interval, one answer.
          this.engine.resumeClearedCheckCleanup();
          this.engine.retryPausedInfrastructure();
          this.attention.tick();
          this.publishHandoffs.tick();
          this.resumeStageExceptions();
        },
        this.options.resumptionIntervalMs ?? WORKFLOW_RESUMPTION_INTERVAL_MS,
      );
      this.resumptionTimer.unref?.();
    }
    if (this.retentionTimer) return;
    this.retentionTimer = setInterval(
      () => this.trackBackgroundTask(this.sweepRetention()),
      this.options.retentionIntervalMs ?? WORKFLOW_RETENTION_INTERVAL_MS,
    );
    this.retentionTimer.unref?.();
  }

  private async reconcileFiles(): Promise<void> {
    await this.options.commandArtifacts?.reconcile();
    await reconcileWorkflowEvidenceFiles(this.store);
    this.orphanedEvidenceImages = await workflowEvidenceOrphanCount(this.store);
  }

  private async sweepRunHistory(): Promise<void> {
    const policy = getWorkflowRetentionForSweep();
    const ageBased = policy?.mode === "age-only";
    const now = Date.now();
    if (ageBased && now < this.nextHistorySweepAt) return;
    if (!policy) {
      this.nextHistorySweepAt = 0;
      this.lastRetentionAt = now;
      this.lastRetentionError = "retention_config_invalid";
      this.lastRetentionCompacted = 0;
      this.lastRetentionDeleted = 0;
      workflowLog("error", { event: this.lastRetentionError });
      return;
    }
    const dayMs = 24 * 60 * 60 * 1_000;
    const sweep = resolveWorkflowRetention(policy, now);
    const candidates = this.store.mayHaveRetentionCandidates(sweep)
      ? await this.reader.read({
          kind: "retention",
          input: this.store.retentionRequest(sweep, this.blockedSweepCursor),
        })
      : { compactionCandidates: [], deletionCandidates: [], blocked: [] };
    const policyIsCurrent = () => isDeepStrictEqual(policy, getWorkflowRetentionForSweep());
    if (!policyIsCurrent()) return;
    let superseded = false;
    const { blocked } = candidates;
    let sweepFailures = 0;
    const unpublishedCancellations = new Set<string>();
    // Advance past every candidate, including Shipping holds, so a full page
    // of protected runs cannot starve the next page on the hourly retry.
    this.blockedSweepCursor = blocked.length === WORKFLOW_RETENTION_BATCH_SIZE ? blocked.at(-1) : undefined;
    const perTurn = 4;
    let processed = 0;
    for (const { id } of blocked) {
      if (processed++ === perTurn) {
        await yieldToEventLoop();
        if (!policyIsCurrent()) {
          superseded = true;
          break;
        }
        processed = 1;
      }
      try {
        if (!this.store.isStaleBlockedRun(id, sweep.completedRunsBefore)) continue;
        const run = this.store.getRunMetadata(id);
        if (!run) continue;
        // A binding has at most one owner. Check its live Shipping veto only
        // here, after worker discovery and immediately before cancellation.
        const owners = Array.from(this.runsHoldingMergeGates(this.store.mergeGateOwners(run.bindingId)));
        if (owners.some(owner => owner.id === id)) continue;
        if (!this.cancel(id, "history_retention", now).ok) sweepFailures++;
      } catch (error) {
        if (this.store.getRun(id)?.status === "cancelled") {
          this.pendingRetentionUpdates.set(id, "upsert");
          unpublishedCancellations.add(id);
        }
        workflowLog("error", { event: "retention_cancellation_failed", run: id, error: workflowErrorCode(error) });
        sweepFailures++;
      }
    }
    let result: WorkflowRetentionResult;
    if (superseded) {
      result = { compactedRunIds: [], deletedRunIds: [], failedRunCount: 0, finishedBatchFull: false };
    } else if (this.options.runRetention) {
      result = this.options.runRetention(sweep);
    } else {
      const steps = this.store.applyRetention(sweep, candidates);
      let step = steps.next();
      while (!step.done) {
        let check: { allowed: boolean } | undefined;
        if (step.value) {
          try {
            check = { allowed: await this.reader.read(step.value) };
          } catch (error) {
            // Defer this run to a later sweep. Earlier commits still publish.
            workflowLog("error", { event: "retention_count_failed", run: step.value.runId, error: workflowErrorCode(error) });
            sweepFailures++;
            step = steps.next();
            continue;
          }
        } else await yieldToEventLoop();
        superseded = !policyIsCurrent();
        step = steps.next(superseded ? false : check);
      }
      result = step.value;
    }
    let failed = sweepFailures + result.failedRunCount;
    this.lastRetentionAt = Date.now();
    this.lastRetentionCompacted = result.compactedRunIds.length;
    this.lastRetentionDeleted = result.deletedRunIds.length;
    const batchFull = result.finishedBatchFull || blocked.length === WORKFLOW_RETENTION_BATCH_SIZE;
    for (const id of result.compactedRunIds) this.pendingRetentionUpdates.set(id, "upsert");
    for (const id of result.deletedRunIds) this.pendingRetentionUpdates.set(id, "remove");
    for (const [id, update] of this.pendingRetentionUpdates) {
      if (processed++ === perTurn) {
        await yieldToEventLoop();
        processed = 1;
      }
      if (update === "upsert" && unpublishedCancellations.has(id)) continue;
      try {
        if (update === "remove") this.registry.removeWorkflowRun(id);
        else this.publishRun(id);
        this.pendingRetentionUpdates.delete(id);
      } catch (error) {
        failed++;
        workflowLog("error", { event: "retention_update_failed", run: id, error: workflowErrorCode(error) });
      }
    }
    this.lastRetentionError = failed ? "retention_partial_failure" : null;
    this.nextHistorySweepAt = ageBased && !superseded && !failed && !batchFull
      ? now + dayMs : 0;
    workflowLog(failed > 0 ? "error" : "info", {
      event: failed > 0
        ? "retention_partial_failure"
        : "retention_complete",
      compacted: result.compactedRunIds.length,
      deleted: result.deletedRunIds.length,
      failed,
    });
  }

  private async sweepRetention(): Promise<void> {
    if (this.retentionRunning) return;
    this.retentionRunning = true;
    let failed = false;
    // Before any history goes, since it is all that says which judge a past charge paid for.
    // A finished pass finds nothing to do. A failed one costs labels, so cleanup still runs.
    try {
      const { matched, unmatched } = await matchPastJudgeSpend(this.store);
      if (matched + unmatched > 0) {
        console.log(`[spend] linked ${matched} past judge runs to their reviews; ${unmatched} had no clear match`);
      }
    } catch (error) {
      workflowLog("error", { event: "past_judge_spend_failed", error: workflowErrorCode(error) });
    }
    try {
      const cleanup = this.engine.reconcileTerminalRepositoryWorkloads();
      if (cleanup) await cleanup;
      await this.sweepRunHistory();
    } catch (error) {
      failed = true;
      this.lastRetentionAt = Date.now();
      this.lastRetentionCompacted = 0;
      this.lastRetentionDeleted = 0;
      workflowLog("error", {
        event: "retention_failed",
        error: workflowErrorCode(error),
      });
    }
    try {
      await this.reconcileFiles();
    } catch (error) {
      failed = true;
      workflowLog("error", {
        event: "retention_failed",
        error: workflowErrorCode(error),
      });
    }
    this.retentionMaintenanceFailed = failed;
    try {
      await this.repositoryArtifacts.reconcile();
    } catch (error) {
      workflowLog("error", {
        event: "repository_reconcile_failed",
        error: workflowErrorCode(error),
      });
    } finally {
      this.retentionRunning = false;
    }
  }

  /**
   * One pass of the resumption observer: pick up every parked repair round whose agent has
   * finished the work, under a version that asked for it.
   *
   * This exists because the packet the daemon types into the pane is a DEAD END otherwise.
   * A run parks in `waiting_for_session` (a Persona failed, a PR handoff was delivered, or
   * Inspector found something under `restart_workflow`), the repair packet reaches the agent,
   * the agent repairs - and nothing resubmits, because `claimCompletion` refuses every claim
   * on a binding that is not `foreman_complete`. The Foreman could never be the general answer
   * either: it needs a `foreman_queues` row with items to retire, Foreman enabled, and measured
   * `hooks` + `workQueue` capability, none of which a plain session bound by hand has. So the
   * engine watches instead of listening.
   *
   * Public so a test can drive one pass against an injected clock rather than a timer.
   *
   * The order of the gates below is deliberate: every free in-memory question is asked before
   * the one that spawns git. Generic repair still admits `waiting_for_session` and nothing
   * else through `resumableRun`. Evidence readiness additionally re-drives its own exact
   * capturing child because its reservation commits before capture begins. Root mapping
   * checkpoints also resume, including after startup marks capture interrupted. An override or an
   * exhausted preflight left in the durable `activating` handoff also resumes graph activation.
   * Historical exhaustion blocks advance through the same bounded handoff.
   */
  async sweepResumptions(now = Date.now()): Promise<void> {
    if (this.resumptionRunning) return;
    this.resumptionRunning = true;
    try {
      this.engine.reconcileInspectorWaits(now);
      // Detach the retry queue in constant time. Failures during this pass
      // go into the new queue and wait for the next sweep.
      const unpublished = this.resumptionUnpublished;
      this.resumptionUnpublished = new Set();
      let publicationsThisTurn = 0;
      for (const runId of unpublished) {
        this.publishRunContained(runId);
        if (++publicationsThisTurn === RESUMPTION_PUBLICATIONS_PER_TURN) {
          publicationsThisTurn = 0;
          await yieldToEventLoop();
        }
      }
      const sessions = this.registry.sessionList();
      const listed = new Set<string>();
      for (const page of this.store.resumptionCandidatePages()) {
        for (const run of page.candidates) {
          // A clock adjustment or a concurrent edit can move a processed row behind the cursor.
          if (listed.has(run.id)) continue;
          listed.add(run.id);
          const binding = this.store.getBinding(run.bindingId);
          if (binding && transferForNote(binding.noteKey)) continue;
          const resumption = workflowResumption({ status: run.status, phase: run.currentPhase, gateState: run.gateState });
          if (resumption?.action === "preparation") {
            try {
              await this.resumeEvidencePreparation(run.id, now);
            } catch (error) {
              const message = resumptionFailureMessage(error);
              workflowLog("error", { event: "evidence_preparation_resumption_failed", run: run.id,
                error: workflowErrorCode(error), message });
              // Recording the failure, like the other two branches, must never end the sweep:
              // every run after this one would be skipped on every tick it kept failing.
              let recorded = false;
              try {
                recorded = this.store.recordPreparationResumptionFailure(run.id, run.currentPhase, message, now);
              } catch (recordError) {
                workflowLog("error", {
                  event: "resumption_failure_unrecorded",
                  run: run.id,
                  error: workflowErrorCode(recordError),
                  message: resumptionFailureMessage(recordError),
                });
              }
              if (recorded) this.publishRunContained(run.id);
            }
            continue;
          }
          if (resumption?.action === "readiness") {
            const readinessAttempt = this.armResumptionAttempt(run.id);
            if (readinessAttempt === false) continue;
            try {
              await this.resumeEvidenceReadiness(run.id, now);
            } catch (error) {
              this.recordResumptionFailure(run.id, "evidence_readiness_resumption_failed", error, readinessAttempt, now);
              continue;
            }
            this.clearResumptionFailureStreak(run.id, true, null);
            continue;
          }
          // Cheapest possible first cut, off the rows already in hand. Everything past this
          // point re-reads the run under `resumableRun`, which is where the real gates live.
          if (resumption?.action !== "session") {
            this.clearResumptionFailureStreak(run.id, false, run.updatedAt);
            continue;
          }
          const attempt = this.armResumptionAttempt(run.id);
          if (attempt === false) continue;
          try {
            await this.resumeParkedRun(run.id, sessions, now);
          } catch (error) {
            this.recordResumptionFailure(run.id, "resumption_failed", error, attempt, now);
            continue;
          }
          this.clearResumptionFailureStreak(run.id, true, null);
        }
        if (page.full) await yieldToEventLoop();
      }
      let checkedThisTurn = 0;
      for (const runId of this.resumptionFailures.keys()) {
        if (checkedThisTurn === RESUMPTION_FAILURE_KEYS_PER_TURN) {
          await yieldToEventLoop();
          checkedThisTurn = 0;
        }
        if (!listed.has(runId)) this.resumptionFailures.delete(runId);
        checkedThisTurn++;
      }
    } finally {
      this.resumptionRunning = false;
    }
  }

  /**
   * Publish a run whose resumption state has already been written, without letting a failed
   * publication abort the sweep or undo what was committed. A failure is logged and retried on
   * the next sweep.
   */
  private publishRunContained(runId: string): void {
    try {
      this.publishRun(runId);
    } catch (publishError) {
      this.resumptionUnpublished.add(runId);
      workflowLog("error", {
        event: "resumption_publish_failed",
        run: runId,
        error: workflowErrorCode(publishError),
        message: resumptionFailureMessage(publishError),
      });
    }
  }

  /**
   * The run's streak as this process knows it, read through the cache. See `resumptionFailures`.
   *
   * A stored streak marked `pending` is read as NO streak. `armResumptionAttempt` marks it
   * before each attempt and only a failure replaces the mark, so a pending streak is one whose
   * last attempt has no known outcome: it may have succeeded with the clear failing, or the
   * daemon may have stopped mid-attempt. Continuing it could count a failure that is not
   * consecutive, and so block early; dropping it can only delay a block.
   */
  private resumptionFailureStreak(runId: string, updatedAt: number | null): WorkflowResumptionFailureStreak | null {
    const cached = this.resumptionFailures.get(runId);
    if (cached !== undefined && updatedAt !== null && cached.updatedAt === updatedAt) return cached.streak;
    const stored = this.store.resumptionFailureStreak(runId);
    const known = stored && !stored.pending ? stored : null;
    this.resumptionFailures.set(runId, { streak: known, updatedAt });
    return known;
  }

  /**
   * Before an attempt on a run with a streak, mark the stored streak `pending`, and return
   * the streak this attempt continues: `null` when there is none, `false` when the attempt
   * must be skipped this tick.
   *
   * The mark is what makes the count safe to keep on disk. Without it, a success whose clear
   * then failed would leave the old count standing, and the next failure - the first of a NEW
   * sequence - would continue it and could block the run early, in this process or after a
   * restart. With it, the stored streak only ever says "N consecutive failures" after a
   * failure has written it, and says "outcome unknown" otherwise.
   *
   * A run without a streak, the healthy case, is not written. A mark that cannot be written
   * skips the attempt rather than running it unmarked: the database is refusing writes, the
   * resumption would need them too, and the next sweep tries again.
   */
  private armResumptionAttempt(runId: string): ResumptionAttempt | false {
    try {
      // Read before the attempt's first await, exactly as the attempt itself reads it, so a
      // failure is charged to the submission it was attempting - not to one a resubmission
      // created while it ran.
      const attempted = this.store.latestSubmissionIdentity(runId);
      const observed = this.store.getRunMetadata(runId);
      const observedPhase = observed?.currentPhase ?? null;
      const prior = this.resumptionFailureStreak(runId, observed?.updatedAt ?? null);
      if (prior !== null) this.store.setResumptionFailureStreak(runId, { ...prior, pending: true });
      return { prior, attempted, observedPhase };
    } catch (armError) {
      workflowLog("error", {
        event: "resumption_attempt_unarmed",
        run: runId,
        error: workflowErrorCode(armError),
        message: resumptionFailureMessage(armError),
      });
      return false;
    }
  }

  /**
   * End a run's streak: its attempt on either branch did not throw, or the run is in neither
   * branch's state any more.
   *
   * This process forgets the streak first, so nothing it counts next continues it. Only a
   * run with a stored streak is written, so a healthy sweep costs no writes.
   *
   * After an attempt (`armed`), the attempt already marked the stored streak `pending`, so a
   * clear that fails leaves a streak no reader continues. A run that left both tracked states
   * was never armed, so its streak is marked `pending` here first, for the same guarantee if
   * the clear then fails and the run later returns to `waiting_for_session` after a restart.
   * If even that mark cannot be written, the cache forgets the run, so the next sweep re-reads
   * the stored streak and tries again before anything can continue it in this process.
   */
  private clearResumptionFailureStreak(
    runId: string,
    armed: boolean,
    /** The run row's `updatedAt` as the sweep read it; see `resumptionFailures`. */
    updatedAt: number | null,
  ): void {
    const cached = this.resumptionFailures.get(runId);
    // After an attempt, the entry the arm step validated moments ago is current. Otherwise it
    // is trusted only for the row it was taken against.
    const known = cached !== undefined && (armed || (updatedAt !== null && cached.updatedAt === updatedAt))
      ? cached.streak
      : undefined;
    this.resumptionFailures.set(runId, { streak: null, updatedAt });
    let marked = armed;
    try {
      if (known === null) return;
      // Unknown to the cache: the stored row may still hold a streak (pending or not).
      const stored = known === undefined ? this.store.resumptionFailureStreak(runId) : known;
      if (stored === null) return;
      if (!marked) {
        this.store.setResumptionFailureStreak(runId, { ...stored, pending: true });
        marked = true;
      }
      this.store.setResumptionFailureStreak(runId, null);
    } catch (clearError) {
      if (!marked) this.resumptionFailures.delete(runId);
      workflowLog("error", {
        event: "resumption_streak_clear_failed",
        run: runId,
        error: workflowErrorCode(clearError),
        message: resumptionFailureMessage(clearError),
      });
    }
  }


  /**
   * Say why a parked run did not move, each time the reason changes (within the cap below), and
   * keep saying THAT it has not moved without saying it on every tick.
   *
   * The sweep retries a failed resumption on its next pass, because a failure can be
   * transient. On a parked round it stops and blocks the run (`blockFailedResumption`) after
   * `RESUMPTION_FAILURE_BLOCK_AFTER` consecutive identical failures, or after
   * `RESUMPTION_FAILURE_BLOCK_AFTER_ANY` consecutive failures of any reason - the second rule
   * is for a failure whose message carries a timestamp, a PID or a path and so never repeats
   * exactly - so a persistent failure reaches an operator instead of retrying for days.
   * `consecutive` also paces the log and caps the Timeline.
   * Either way the reason is no longer lost. The error message goes into a run event, which
   * is where the evidence-preparation branch already keeps its own, so it reaches run detail
   * and the history JSON. The daemon log line carries the classified code, the message
   * (through `workflowLog`'s bounded, quoted `message` field) and how many consecutive
   * failures there have been.
   *
   * "Identical" means the same code and the same FULL message, compared by
   * `resumptionFailureFingerprint` rather than by the bounded text, so two long messages that
   * differ only past the bound are two reasons, not one repeated eight times.
   *
   * An identical failure against the same submission appends nothing: the IMMEDIATELY
   * PRECEDING event of this kind is compared, as `recordResumptionWithheld` does, so a reason
   * that changes and then changes back is recorded each time it becomes the current one -
   * through the first `RESUMPTION_FAILURE_EVENTS_UNCAPPED` failures in a row. After that a
   * changed reason is recorded once it repeats, through `RESUMPTION_FAILURE_EVENTS_ON_REPEAT_UNTIL`
   * failures in a row, and otherwise only at powers of two, so neither a message that changes on
   * every attempt nor reasons that change in pairs can grow the Timeline by one entry per sweep.
   * The log line is written on the first failure and then at each power of two of consecutive
   * failures (2, 4, 8, ...), whatever the reason, so three hundred failures read as nine lines.
   */
  private recordResumptionFailure(
    runId: string,
    kind: "resumption_failed" | "evidence_readiness_resumption_failed",
    error: unknown,
    /** The streak this attempt continues, and the submission it attempted. */
    attempt: ResumptionAttempt,
    now: number,
  ): void {
    const code = workflowErrorCode(error);
    const message = resumptionFailureMessage(error);
    const fingerprint = resumptionFailureFingerprint(code, error);
    const { prior, attempted: submission } = attempt;
    let run: WorkflowRunMetadata | null;
    let current: ResumptionAttempt["attempted"];
    try {
      run = this.store.getRunMetadata(runId);
      current = run ? this.store.latestSubmissionIdentity(run.id) : null;
    } catch (readError) {
      // Without the run's metadata the failure cannot be attributed or counted, but its
      // reason is still said, and the sweep goes on to the next run.
      workflowLog("error", {
        event: "resumption_failure_unattributed",
        run: runId,
        error: workflowErrorCode(readError),
        message: resumptionFailureMessage(readError),
      });
      workflowLog("error", { event: kind, run: runId, error: code, message });
      return;
    }
    // A resubmission (or a Foreman claim) opened a newer round while this attempt ran. The
    // failure belongs to a round that is no longer the parked one, so it neither counts toward
    // the newer round's block nor speaks for it on the Timeline. The attempt's `pending` mark
    // stands, so nothing continues the old count.
    if ((current?.id ?? null) !== (submission?.id ?? null)) {
      workflowLog("warn", {
        event: "resumption_failure_stale",
        run: runId,
        ...(submission ? { submission: submission.id } : {}),
        error: code,
        message,
      });
      return;
    }
    // Two counts over one streak. `consecutive` is every failure since the branch last
    // succeeded on this round, whatever the reason; `count` is the run of the current reason.
    const continues = !!prior
      && prior.kind === kind
      && prior.submissionId === (submission?.id ?? null);
    const consecutive = continues && prior ? prior.consecutive + 1 : 1;
    const count = continues && prior && prior.fingerprint === fingerprint ? prior.count + 1 : 1;
    const streak: WorkflowResumptionFailureStreak = {
      kind,
      submissionId: submission?.id ?? null,
      fingerprint,
      count,
      consecutive,
      pending: false,
    };
    // Cached first, so a failed write below still counts this failure for this process. On
    // disk the attempt's `pending` mark then stands, which a restart reads as no streak.
    this.resumptionFailures.set(runId, { streak, updatedAt: run?.updatedAt ?? null });
    if (run) {
      try {
        this.store.setResumptionFailureStreak(run.id, streak);
      } catch (streakError) {
        workflowLog("error", {
          event: "resumption_streak_unrecorded",
          run: runId,
          error: workflowErrorCode(streakError),
          message: resumptionFailureMessage(streakError),
        });
      }
      try {
        // A changed reason is recorded freely at first, then only once it has repeated (it is
        // the reason now) while the run is still short, and always at a power of two (a reason
        // that never repeats is still sampled). Bounded however the reasons change. Asked
        // before the Timeline is read, so a tick that would record nothing reads nothing.
        const worthRecording = consecutive <= RESUMPTION_FAILURE_EVENTS_UNCAPPED
          || (count === 2 && consecutive <= RESUMPTION_FAILURE_EVENTS_ON_REPEAT_UNTIL)
          || isPowerOfTwo(consecutive);
        const previous = worthRecording ? this.store.latestEvent(run.id, kind)?.payload : undefined;
        const repeated = !!previous && typeof previous === "object" && !Array.isArray(previous)
          && (previous.submissionId ?? null) === (submission?.id ?? null)
          && previous.fingerprint === fingerprint;
        if (!repeated && worthRecording) {
          this.store.appendEvent(run.id, kind, {
            submissionId: submission?.id ?? null,
            round: submission?.round ?? null,
            code,
            error: message,
            fingerprint,
          }, now);
          this.publishRunContained(run.id);
        }
      } catch (recordError) {
        // Recording the reason must never turn one failed run into a failed sweep.
        workflowLog("error", {
          event: "resumption_failure_unrecorded",
          run: runId,
          error: workflowErrorCode(recordError),
          message: resumptionFailureMessage(recordError),
        });
      }
    }
    // Paced by every failure, not by the current reason's run, so a message that changes on
    // each attempt is summarized like one that never changes.
    if (isPowerOfTwo(consecutive)) {
      workflowLog("error", {
        event: kind,
        run: runId,
        ...(submission ? { submission: submission.id } : {}),
        error: code,
        message,
        attempt: consecutive,
      });
    }
    if (kind !== "resumption_failed") return;
    if (count >= RESUMPTION_FAILURE_BLOCK_AFTER) {
      this.blockFailedResumption(runId, submission, attempt.observedPhase, code, message, count, "identical", now);
    } else if (consecutive >= RESUMPTION_FAILURE_BLOCK_AFTER_ANY) {
      this.blockFailedResumption(
        runId, submission, attempt.observedPhase, code, message, consecutive, "consecutive", now,
      );
    }
  }

  /**
   * Stop retrying a parked round whose resumption has failed too many times in a row - the
   * same way, or at all - and say so where the operator looks.
   *
   * The block is `resumption_failed`, carrying the reason, so the triage column, the alert a
   * block raises and run detail all name it. Its recovery is `resume`: the operator's
   * resubmission is what moves the run on, exactly as it would have from the parked state.
   * The state and its `resumption_blocked` entry commit together in
   * `WorkflowStore.blockForResumptionFailure`, which also keeps any Inspector gate and
   * refuses a run that has already left `waiting_for_session`.
   *
   * A block that cannot be written leaves the run parked and both counts standing, so the next
   * failure still past a threshold tries the block again rather than the run retrying unbounded.
   */
  private blockFailedResumption(
    runId: string,
    /** The submission the failures were charged to, as `recordResumptionFailure` read it. */
    submission: ResumptionAttempt["attempted"],
    /** The parked phase the failing attempt observed; see `ResumptionAttempt.observedPhase`. */
    observedPhase: string | null,
    code: string,
    message: string,
    attempts: number,
    /** Which threshold fired: `identical` failures, or `consecutive` failures of any reason. */
    rule: "identical" | "consecutive",
    now: number,
  ): void {
    let blocked: WorkflowRun | null;
    try {
      blocked = this.store.blockForResumptionFailure(runId, {
        submissionId: submission?.id ?? null,
        round: submission?.round ?? null,
        attempts,
        code,
        error: message,
      }, rule, observedPhase, now);
    } catch (blockError) {
      workflowLog("error", {
        event: "resumption_block_failed",
        run: runId,
        error: workflowErrorCode(blockError),
        message: resumptionFailureMessage(blockError),
      });
      return;
    }
    if (!blocked) return;
    // `blockForResumptionFailure` cleared the stored streak in the block's own transaction.
    this.resumptionFailures.set(runId, { streak: null, updatedAt: blocked.updatedAt });
    workflowLog("error", {
      event: "resumption_blocked",
      run: runId,
      ...(submission ? { submission: submission.id } : {}),
      error: code,
      message,
      attempt: attempts,
      state: rule,
    });
    // After the log, and contained: the block is committed, so a publication that fails is
    // retried on the next sweep rather than aborting this one or writing the block again.
    this.publishRunContained(runId);
  }

  private async resumeEvidenceReadiness(runId: string, now: number): Promise<void> {
    const run = this.store.getRunMetadata(runId);
    const binding = run ? this.store.getBinding(run.bindingId) : null;
    if (!run || !binding || binding.state !== "active") return;
    const activating = run.status === "running" && run.currentPhase === "activating";
    const captureOwned = this.captureLocks.has(binding.noteKey);
    if (captureOwned && !activating) return;
    const latest = this.store.latestSubmissionMetadata(runId);
    if (!latest || this.captureRetryWaits.has(latest.id)) return;
    if (activating && latest.status === "running") {
      const override = this.store.submissionReadinessOverride(latest.id);
      if (override && this.store.getSubmission(latest.id)?.readiness?.status === "overridden") {
        this.activateEvidenceReadinessOverride(runId, latest.id, binding, override, now);
        return;
      }
    }
    if (captureOwned || this.continueExhaustedEvidenceReadiness(runId, latest.id, binding, now)) return;

    if (run.status === "waiting_for_evidence_readiness" && latest.status === "waiting_for_evidence_readiness") {
      return this.captureReadinessRefinement(runId, binding, latest.id, null, false, now);
    }

    const capturing = run.status === "capturing" && latest.status === "capturing";
    const interrupted = run.status === "blocked" && run.currentPhase === "capture_interrupted" && latest.status === "failed";
    if (!capturing && !interrupted) return;
    if (!["manual", "session"].includes(latest.triggerSource)) return;
    if (capturing && latest.refinementReason === "evidence_preflight" && latest.parentSubmissionId) {
      if (!this.store.getSubmission(latest.parentSubmissionId)) return;
      return this.captureReadinessRefinement(runId, binding, latest.parentSubmissionId, latest.triggerKey,
        latest.triggerSource === "manual", now);
    }

    const kind = readinessCaptureKind(latest);
    if (!kind || captureInterruption(run)?.code === "capture_restart_refused") return;
    const submission = this.store.getSubmission(latest.id);
    if (!submission || (kind === "repair" && !this.automaticEvidencePreparation(binding, submission))) return;
    if (kind === "mapping") {
      // Only a root with an interrupted mapping checkpoint can resume in place.
      const checkpoint = WorkflowContextSnapshotSchema.safeParse(submission.context);
      if (!checkpoint.success || !checkpoint.data.reconciliation) return;
    }
    const resumed = capturing
      ? { run: this.store.getRun(runId), submission }
      : this.store.resumeCapture(runId, submission.id, ["capture_interrupted"], now);
    if (!resumed?.run) return;
    if (kind === "mapping") this.publishRun(runId);
    await this.captureForResumption(binding, resumed.run, resumed.submission);
  }

  private async captureReadinessRefinement(
    runId: string, binding: WorkflowBinding, waitingSubmissionId: string, triggerKey: string | null, manualRetry: boolean, now: number,
  ): Promise<void> {
    const reserved = this.store.reserveEvidenceReadinessRefinement({
      id: randomUUID(),
      runId,
      waitingSubmissionId,
      triggerKey,
      manualRetry,
      now,
    });
    if (!reserved.ok) {
      return;
    }
    if (reserved.idempotent && reserved.submission.status !== "capturing") return;
    this.publishRun(runId);
    const current = this.store.getRun(runId);
    if (!current) return;
    await this.captureForResumption(binding, current, reserved.submission);
  }

  private continueExhaustedEvidenceReadiness(
    runId: string, submissionId: string, binding: WorkflowBinding, now: number,
  ): boolean {
    if (binding.state !== "active"
        || !this.store.continueExhaustedEvidenceReadiness(runId, submissionId, now)) return false;
    this.engine.activateSubmission(submissionId);
    this.publishRun(runId);
    this.scheduleQueuedDeliveries(binding.noteKey);
    return true;
  }

  /**
   * Everything that has to be true before a parked round may resume, answered without I/O.
   *
   * `waiting_for_new_head` is absent on purpose and must stay absent. That is where
   * `inspector_only` findings park, and the repair there is resolved by pushing a head the
   * Inspector poller observes - a resubmission would rerun a review that already passed
   * against a pull request the Inspector has not looked at again. `waiting_for_pr` is absent
   * for the mirror-image reason: the run is waiting for a pull request to exist, and no amount
   * of session activity produces one.
   */
  private resumableRun(runId: string, sessions: Session[], now: number): {
    run: WorkflowRunMetadata;
    binding: WorkflowBinding;
    session: Session;
    latest: NonNullable<ReturnType<WorkflowStore["submissionForRepositoryProbe"]>>;
    withheld?: undefined;
  } | {
    run: WorkflowRunMetadata | null;
    latest: ResumptionAttempt["attempted"];
    withheld: WorkflowResumptionWithheldReason | null;
  } {
    const run = this.store.getRunMetadata(runId);
    // Not a withholding at all: the sweep pre-filters on this status, so reaching it here
    // means the run moved out from under the tick. There is nothing to explain to anyone.
    if (!run || run.status !== "waiting_for_session" || run.currentPhase === "reattached_resubmit_required"
      || this.store.currentRoundReattachment(run.id)) return { run, latest: null, withheld: null };
    const latest = this.store.latestSubmissionIdentity(run.id);
    const held = (reason: WorkflowResumptionWithheldReason) => ({ run, latest, withheld: reason });
    if (this.store.resumptionPolicy(run.workflowVersionId) !== "auto") return held("policy_manual");
    const binding = this.store.getBinding(run.bindingId);
    if (!binding || binding.state !== "active" || !binding.sessionId
      || this.store.bindingOwnerRefusal(binding, binding.sessionId, binding.noteKey)) return held("binding_inactive");
    const session = this.registry.getSession(binding.sessionId);
    // The same compatibility the capture path insists on: a session that vanished, exited, or
    // whose conversation was replaced is not the one this packet was typed into.
    if (!session || session.state === "exited" || binding.noteKey !== noteKeyFor(session)) {
      return held("session_unavailable");
    }
    if (!settledIdle(session, now, this.options.resumptionSettleMs ?? WORKFLOW_RESUMPTION_SETTLE_MS)) {
      return held("session_busy");
    }
    // Settled-idle answers "has it stopped"; this answers "has it stopped BECAUSE it is stuck
    // on you". A session parked on a permission prompt reads as idle and is the last thing
    // that should be handed another round of work.
    if (reportBucket(session, sessions) === "needs-you") return held("session_needs_you");
    // The completion hold: an outstanding request_input question, snoozed or not,
    // is still the operator's to answer, so the run does not resume around it. Reported as the
    // same reason, because to the operator it is the same fact: the session is waiting on them.
    if (this.registry.completionHeldByQuestion(session)) return held("session_needs_you");
    if (hasBlocker(session)) return held("session_blocked");
    // Idle on purpose while its own CI or build finishes: resuming now would hand it a round
    // before the result it is waiting for exists. Past its deadline it resumes as usual.
    if (isAwaiting(session, now)) return held("session_awaiting");
    if (!latest) return { run, latest: null, withheld: null };
    // An undelivered or uncertain packet means the agent has not been told what to repair.
    // Resuming there would submit the same evidence back into the same review, which is a
    // round spent proving nothing - and under Preview delivery, which never types, it would
    // spend every round in the budget without a single packet ever reaching a human's screen.
    if (this.store.hasUndeliveredPacket(run.id, latest.id)) return held("packet_undelivered");
    const submission = this.store.submissionForRepositoryProbe(latest.id);
    return submission ? { run, binding, session, latest: submission } : { run, latest: null, withheld: null };
  }

  /**
   * Write down that the observer looked at this parked round and chose not to act.
   *
   * **This is a TRANSITION ledger, not a tick log and not a set.** An entry is written when
   * the reason differs from the one immediately before it on the same submission, so the
   * last entry is always the reason that holds right now - which is the whole point, because
   * `runResumptionState` reads exactly that entry and the header prints it.
   *
   * It is not rate-limited on time. The sweep runs every 15 seconds and a run can sit parked
   * for a working day, so a timer would still bury the ledger while a reason that has not
   * changed is not news. What bounds the entry count is real session activity rather than
   * the tick rate: reaching a different reason means the session actually left settled-idle,
   * arrived at a permission prompt, or lost its binding.
   *
   * De-duplicating on (submission, reason) GLOBALLY was considered and rejected, and the
   * reason is worth stating because the promise reads tidier than it behaves. A session that
   * goes busy and settles again - a chat turn, a hook, a test run - would leave `session_busy`
   * as the newest entry for the rest of the round, so the header would go on saying "the
   * session is still working" about a session that had been idle for an hour. A stale
   * sentence stated confidently is the exact failure this feature exists to end, and it would
   * buy an entry count that is already bounded by the same session activity.
   *
   * The event is the only transport. Run detail derives its sentence from the ledger it
   * already streams, so there is no second field on the summary to keep in step, and a
   * daemon restart loses nothing.
   */
  private recordResumptionWithheld(
    run: Pick<WorkflowRun, "id">,
    submission: Pick<WorkflowSubmission, "id" | "round"> | null,
    reason: WorkflowResumptionWithheldReason,
    now: number,
  ): void {
    // An audit entry that cannot be written is logged and contained. Letting it throw would
    // make the resumption attempt look failed, so a session that is merely busy would count
    // toward the resumption-failure block, and the probe that would find it idle never runs.
    try {
      // The IMMEDIATELY PRECEDING withheld entry, not any matching one. See above: a match
      // further back is a reason this round has already left, and skipping the write because
      // of it would leave that older reason standing as the newest thing the header can read.
      const payload = this.store.latestEvent(run.id, "resumption_withheld")?.payload;
      if (payload && typeof payload === "object" && !Array.isArray(payload)) {
        const sameSubmission = (payload.submissionId ?? null) === (submission?.id ?? null);
        if (sameSubmission && payload.reason === reason) return;
      }
      this.store.appendEvent(run.id, "resumption_withheld", {
        submissionId: submission?.id ?? null,
        round: submission?.round ?? null,
        reason,
      }, now);
    } catch (auditError) {
      workflowLog("error", {
        event: "resumption_withheld_unrecorded",
        run: run.id,
        error: workflowErrorCode(auditError),
        message: resumptionFailureMessage(auditError),
      });
      return;
    }
    this.publishRunContained(run.id);
  }

  /**
   * Read the repository, and nothing else.
   *
   * Half of "has the work under review moved since this submission was captured?", which is
   * the repository pre-filter and the whole reason there is no "capture then discard" mode: an
   * idle repair session with unchanged work must leave the run exactly where it is.
   * Re-reading the diff, the transcript window and the standards on every tick to discover
   * unchanged repair work is not free. `readWorkflowEvidenceProbe` reads the bounded diff,
   * hashes the complete worktree through a temporary index, and reads prior retained report
   * bytes. Its cost grows with nonignored checkout content; see the measurements beside that
   * reader. Every field it reads is a fingerprint input,
   * so a differing probe cannot lead to `unchanged_evidence`. Its content-sensitive diff fingerprint also
   * detects edits inside a path that was already dirty in the failed round. The converse is
   * deliberately not true: a transcript-only change leaves the probe matching while the full
   * fingerprint has moved, and a repair that changed no code is not a repair.
   *
   * Split from the comparison below, and NOT folded into one `async` helper, because the tick
   * count is load-bearing. `resumeParkedRun` re-checks the run's eligibility once this
   * resolves, exactly because a concurrent write may move the run while git is running - and
   * every extra microtask between the read and that re-check widens the window for one to
   * land. Wrapping the read in an `async` function cost enough turns to change an outcome: a
   * gate evaluation scheduled by the same session update landed first and pulled a settled
   * `pr_handoff` run into `waiting_for_pr`, so the round its new head had earned was never
   * opened. Returning the read's own promise keeps the caller to the single turn the git call
   * itself needs, which is what it has always cost.
   */
  private probeRepository(binding: WorkflowBinding, evidence: Pick<RepositoryProbeEvidence, "publication"> | null): Promise<WorkflowEvidenceProbe> {
    const retained = evidence?.publication?.localArtifacts;
    return (this.options.readEvidenceProbe ?? readWorkflowEvidenceProbe)(this.registry, binding, retained);
  }

  /**
   * Does that probe describe the same work the submission was captured from?
   *
   * Synchronous, so it adds no turns, and shared so the observer and the manual resubmission
   * cannot drift apart on what "changed" means - the two disagreeing is precisely the bug
   * that let the button spend rounds the observer would have declined. `null` means the
   * question could not be asked, which both callers read as "proceed": refusing a round over
   * an unparsable snapshot would strand the run over bookkeeping.
   */
  private repositoryUnchangedSince(
    probe: WorkflowEvidenceProbe,
    binding: WorkflowBinding,
    evidence: RepositoryProbeEvidence | null,
  ): boolean | null {
    if (!evidence) return null;
    const session = binding.sessionId ? this.registry.getSession(binding.sessionId) : undefined;
    const checkout = (session ? workflowCheckoutPath(binding, session) : null) ?? binding.sessionCwd ?? "";
    const bindingGen = this.store.workflowEvidenceGeneration(binding.noteKey, binding.sessionCwd || "");
    const liveGen = checkout && checkout !== binding.sessionCwd
      ? this.store.workflowEvidenceGeneration(binding.noteKey, checkout)
      : bindingGen;
    probe.stagedImageGeneration = Math.max(bindingGen, liveGen);
    return probeMatchesEvidence(probe, evidence);
  }

  /**
   * Remind the session once about a round it has left standing, or do nothing.
   *
   * Reached only from the observer's `repository_unchanged` arm, which means every gate
   * before it already passed: the version resumes itself, the binding is active and live, the
   * session is present, settled and not waiting on a human, and its packet was confirmed
   * delivered. What remains is a session that was told what to fix, is not busy, and has not
   * touched the tree - and the only thing standing between that and the multi-hour silences
   * this exists to end is time.
   *
   * The clock runs from the DELIVERY, not from the run's `updatedAt`. A parked run's row is
   * rewritten by anything that publishes it, this sweep's own withheld events included, so
   * timing off the run would restart the countdown on every tick and the reminder would never
   * fire. The delivery's `deliveredAt` is the moment the session was actually told.
   *
   * Preview delivery cannot reach here - `workflowRunResumesItself` is not consulted, but the
   * confirmed-delivery gate stands in for it, because Preview never confirms one.
   */
  private maybeRemindParkedRound(
    run: Pick<WorkflowRun, "id">,
    binding: WorkflowBinding,
    submission: Pick<WorkflowSubmission, "id">,
    now: number,
  ): void {
    if (binding.deliveryMode !== "live") return;
    const deliveries = this.store.listDeliveries(run.id);
    // Once per parked round, whatever its outcome. A reminder that was refused at the pane or
    // landed ambiguously has still been attempted, and attempting it again is how a stuck
    // session ends up with three copies of the same paragraph.
    if (deliveries.some((delivery) =>
      delivery.kind === "parked_repair_reminder"
      && delivery.submissionId === submission.id)) return;
    const delivered = deliveries.find((delivery) =>
      delivery.submissionId === submission.id
      && delivery.state === "delivered"
      && delivery.deliveredAt !== null);
    if (!delivered?.deliveredAt) return;
    const parkedMs = now - delivered.deliveredAt;
    if (parkedMs < (this.options.parkedReminderMs ?? WORKFLOW_PARKED_REMINDER_MS)) return;
    this.scheduleParkedRepairReminder(run.id, submission.id, Math.round(parkedMs / 60_000), now);
  }

  private scheduleParkedRepairReminder(
    runId: string,
    submissionId: string,
    parkedMinutes: number,
    now: number,
  ): void {
    this.trackBackgroundTask(
      this.prepareParkedRepairReminder(runId, submissionId, parkedMinutes, now).catch((error) => {
        const run = this.store.getRunMetadata(runId);
        if (!run || runIsTerminal(run)) return;
        // Recorded, never escalated. Every other prepare failure blocks its run because the
        // run cannot proceed without that packet; this one is an extra courtesy on a run that
        // is already parked, and blocking it would turn a failed reminder into a worse
        // outcome than never having tried to send one.
        this.store.appendEvent(runId, "parked_reminder_failed", {
          submissionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }),
    );
  }

  /**
   * Re-ask every question the sweep asked, from scratch, and only then write the packet.
   *
   * The reminder is the one delivery in this file that nothing is waiting for. A repair packet
   * has to reach the session or the round cannot proceed; a reminder that arrives one second
   * after the agent finally started typing is pure interruption, and one that arrives after the
   * repair landed says "no change to the repository" about a repository that has changed. So
   * this is written to be droppable: every gate below is a plain `return`, no reminder row is
   * written, and the next sweep reconsiders from nothing.
   *
   * The rechecks are `resumableRun` itself rather than a hand-picked subset, because a subset
   * is a second opinion about what "still parked" means and this file has already paid for
   * having two. It runs against a FRESH registry snapshot rather than the sweep's, which is
   * the half that matters: a session that started working, or that stopped on a permission
   * prompt, is visible only in a snapshot taken after it did - and, crucially, after the one
   * await this method makes, which is the only window there is.
   *
   * The sweep's `now` is carried down rather than re-read, keeping this method on the same
   * injected clock as everything else in the file. Nothing is lost by it. `settledIdle`
   * measures the session's own `lastActivity` against that clock, so an older `now` can only
   * under-report settledness - it can skip a reminder, never send one it should not have.
   *
   * The repository is asked again for the same reason, and the once-per-round guard is asked
   * again because this method now awaits: a sweep landing in that window would find no
   * reminder row yet and schedule a second one.
   */
  private async prepareParkedRepairReminder(
    runId: string,
    submissionId: string,
    parkedMinutes: number,
    now: number,
  ): Promise<void> {
    const scheduled = this.store.getRunMetadata(runId);
    const scheduledBinding = scheduled ? this.store.getBinding(scheduled.bindingId) : null;
    const scheduledSubmission = this.store.submissionForRepositoryProbe(submissionId);
    if (!scheduled || !scheduledBinding || !scheduledSubmission) return;

    /*
     * The repository read comes FIRST, and every other gate is asked after it.
     *
     * This is the method's only await, so it is also the only point at which the world can
     * move underneath it - and asking the gates before it would recheck a world that had not
     * had the chance to change yet, which is the same as not rechecking at all. The repository reads
     * take long enough for a session to pick up its turn.
     */
    const probe = await this.probeRepository(scheduledBinding, scheduledSubmission.probeEvidence).catch(() => null);
    if (!probe) return;

    const eligible = this.resumableRun(runId, this.registry.sessionList(), now);
    if (eligible.withheld !== undefined) return;
    const { run, binding, latest: submission } = eligible;
    const version = this.store.getWorkflowVersionById(run.workflowVersionId);
    const summary = this.store.runSummary(runId);
    if (
      runIsTerminal(run)
      || submission.id !== submissionId
      || binding.deliveryMode !== "live"
      || !binding.sessionId
      || !version
      || !summary
    ) return;
    // The premise of the sentence about to be typed. A repair that landed between the sweep's
    // decision and this line makes the reminder false, not merely unnecessary.
    if (this.repositoryUnchangedSince(probe, binding, submission.probeEvidence) !== true) return;
    // Asked again after the await, because a sweep landing in that window would find no
    // reminder row yet and schedule a second one.
    if (this.store.listDeliveries(runId).some((delivery) =>
      delivery.kind === "parked_repair_reminder"
      && delivery.submissionId === submission.id)) return;
    const prior = [...this.store.listDeliveries(runId)].reverse().find((delivery) =>
      delivery.kind === "persona_feedback"
      && delivery.state === "delivered"
      && delivery.payload.length > 0);
    const rendered = renderParkedRepairReminder({
      workflowName: summary.workflowName,
      workflowVersion: version.version,
      runId,
      round: submission.round,
      originalGoal: this.originalGoal(runId),
      parkedMinutes,
      priorPacket: prior?.payload ?? null,
      workflowEvidence: versionSupportsWorkflowEvidence(version),
    });
    const prepared = this.store.prepareDelivery({
      id: randomUUID(),
      runId,
      submissionId: submission.id,
      kind: "parked_repair_reminder",
      sessionId: binding.sessionId,
      noteKey: binding.noteKey,
      payload: rendered.payload,
      payloadSha256: rendered.payloadSha256,
    });
    if (!prepared.idempotent) {
      this.store.appendEvent(runId, "delivery_prepared", {
        deliveryId: prepared.delivery.id,
        payloadSha256: rendered.payloadSha256,
        truncated: rendered.truncated,
        kind: "parked_repair_reminder",
        parkedMinutes,
      });
    }
    this.publishRun(runId);
    await this.deliverPrepared(prepared.delivery.id, false);
  }

  private async resumeParkedRun(runId: string, sessions: Session[], now: number): Promise<void> {
    const eligible = this.resumableRun(runId, sessions, now);
    if (eligible.withheld !== undefined) {
      if (eligible.run && eligible.withheld) {
        this.recordResumptionWithheld(eligible.run, eligible.latest, eligible.withheld, now);
      }
      return;
    }
    const { run, binding, latest } = eligible;
    if (run.currentPhase === "pull_request_draft_preflight") return; // Explicit recovery only.
    if (latest.round > run.maxRepairRounds) {
      // The EXISTING refusal, not a new one. `claimCompletion` and `resolveDelivery` both end
      // an over-budget run this way, and a third spelling would be a second thing an operator
      // has to learn to recognise in run detail.
      this.store.blockForRoundLimit(run, now);
      this.publishRun(run.id);
      return;
    }
    // A settled PR handoff is the explicit exception below because unchanged repository
    // evidence proves it needs a fresh Inspector observation, not another submission.
    const probe = await this.probeRepository(binding, latest.probeEvidence);
    // The session may have reported a blocker while git ran. Both branches below can move the
    // run (the unchanged one can hand a PR to the Inspector), so ask again before either does.
    const current = this.registry.getSession(eligible.session.id);
    if (current && hasBlocker(current)) {
      this.recordResumptionWithheld(run, latest, "session_blocked", now);
      return;
    }
    // The hold `resumableRun` asked about before the probe, asked again: a question filed, or a
    // plan form the operator snoozed, while git ran must not let the run advance around it.
    if (current && (awaitsOperator(current, this.registry.sessionList()) || this.registry.completionHeldByQuestion(current))) {
      this.recordResumptionWithheld(run, latest, "session_needs_you", now);
      return;
    }
    if (current && isAwaiting(current, now)) {
      this.recordResumptionWithheld(run, latest, "session_awaiting", now);
      return;
    }
    // A manual request may win while the observer is reading Git. Both the unchanged-head
    // gate transition and the new-round reservation must belong to the same parked submission.
    const stillEligible = this.resumableRun(runId, sessions, now);
    if (stillEligible.withheld !== undefined || stillEligible.latest.id !== latest.id) return;
    const unchanged = this.repositoryUnchangedSince(probe, binding, latest.probeEvidence);
    if (unchanged === null) return;
    // An evidence-only reply to delivered findings can leave Git unchanged while the
    // published tree still owes review. Require activity after delivery so pre-send idle
    // cannot spend a repair round. A plain reviewed-tree hold remains operator-owned.
    const gate = this.gateState(run);
    const reviewAfterDeliveredFindings = gate?.waitReason === "findings"
      && workflowInspectorGateNeedsFreshReview(gate)
      && this.store.listDeliveries(run.id).some((delivery) =>
        delivery.submissionId === latest.id
        && delivery.kind === "inspector_feedback"
        && delivery.state === "delivered"
        && delivery.deliveredAt !== null
        && (current?.lastActivity ?? 0) > delivery.deliveredAt);
    let reviewUpdatedDecisions = false;
    if (unchanged && !reviewAfterDeliveredFindings) {
      const currentRun = this.store.getRun(runId);
      if (currentRun?.intent) {
        const { count, digest } = this.store.submissionOperatorAnswerSummary(runId, latest.id);
        const captured = digest ?? (count ? this.store.getSubmission(latest.id) : operatorAnswersDigest());
        reviewUpdatedDecisions = !!captured && this.operatorAnswersFreshness(currentRun, binding, captured)?.kind === "changed";
      }
    }
    // An intent the operator applied after the newest round started is new work to judge, as
    // updated decisions are: it lifts the unchanged-checkout hold and nothing else.
    const adoption = unchanged && !reviewAfterDeliveredFindings && !reviewUpdatedDecisions
      ? this.store.getRun(runId)?.intentAdoption : undefined;
    const reviewAdoptedIntent = !!adoption && adoption.afterRound >= latest.round;
    if (unchanged && !reviewAfterDeliveredFindings && !reviewUpdatedDecisions && !reviewAdoptedIntent) {
      this.recordResumptionWithheld(run, latest, "repository_unchanged", now);
      this.maybeRemindParkedRound(run, binding, latest, now);
      if (run.currentPhase === "pr_handoff") {
        const gate = this.gateState(run);
        if (gate?.prKey) {
          this.transitionInspectorGate(
            run,
            gate,
            {
              ...gate,
              lastObservedAt: null,
              observedHeadSha: null,
              reviewPosture: null,
              waitReason: "awaiting_fresh_observation",
            },
            "waiting_for_inspector",
            "inspector_awaiting_fresh_observation",
            "pr_handoff_settled",
            { prKey: gate.prKey, submissionId: latest.id },
            now,
          );
        }
      }
      return;
    }
    // Idempotent on the FAILED submission's fingerprint, which is the only one that exists
    // before capture. One auto-resumption per parked round, so two overlapping ticks - or a
    // daemon restart mid-capture - cannot open two.
    const triggerKey = `resume:${run.id}:${latest.evidenceFingerprint}`;
    const created = this.store.createRepairSubmission({
      id: randomUUID(),
      runId: run.id,
      round: latest.round + 1,
      triggerSource: "session" satisfies WorkflowTriggerSource,
      triggerKey,
      context: {},
      evidence: {},
      now,
    });
    if (created.idempotent) return;
    this.store.appendEvent(run.id, "resumption_started", {
      submissionId: created.submission.id,
      triggerKey,
      round: created.submission.round,
      previousFingerprint: latest.evidenceFingerprint,
    }, now);
    this.publishRun(run.id);
    workflowLog("info", {
      event: "resumption_started",
      run: run.id,
      submission: created.submission.id,
    });
    await this.captureForResumption(
      binding,
      created.run,
      created.submission,
      latest.evidenceFingerprint,
      false,
    );
  }

  /**
   * The checkout a run's work lives in, or null when there is nothing to read.
   *
   * The BINDING's checkout rather than the session's, which is the whole reason this is a
   * lookup and not a field on the run summary. A multi-repo task's session holds one run per
   * repository, and only `WorkflowBinding.sessionCwd` says which worktree each one reviews -
   * `session.cwd` would answer with the session's own checkout for every one of them, so a
   * count of unpushed commits would be measured in the wrong repository and reported against
   * the right-looking run.
   *
   * Read by the away watcher's unpushed observer, on the same terms as `repeatOffenderSignals`
   * below: the watcher must not import this store, so what it needs arrives as a function.
   */
  bindingCheckout(bindingId: string): string | null {
    return this.store.getBinding(bindingId)?.sessionCwd ?? null;
  }

  /**
   * Members failing the most recent rounds consecutively, across every live run.
   *
   * Read by the away watcher, which folds it into the shared alert engine. It exists because
   * auto-resumption can now spend a run's whole repair budget with nobody watching: five
   * rounds of the same Persona rejecting the same work is a loop, not progress, and it used to
   * be visible only to someone who opened run detail.
   */
  repeatOffenderSignals(): WorkflowRunRepeatOffender[] {
    const live = new Set<string>();
    const out: WorkflowRunRepeatOffender[] = [];
    for (const run of this.store.openRunActivity()) {
      live.add(run.id);
      const cached = this.repeatOffenderCache.get(run.id);
      if (cached && cached.updatedAt === run.updatedAt) {
        out.push(...cached.offenders);
        continue;
      }
      const summary = this.store.runSummary(run.id);
      const submissions = this.store.submissionRounds(run.id);
      const attempts = submissions.flatMap((submission) => this.store.listAttempts(submission.id));
      const offenders = repeatOffenders(submissions, attempts).map((offender) => ({
        ...offender,
        runId: run.id,
        workflowName: summary?.workflowName ?? "Workflow",
        sessionId: summary?.sessionId ?? null,
        // The highest ROUND, never the submission count: one repair round may now hold
        // several evidence segments, and counting rows would report a run as further
        // through its repair budget than it is.
        round: summary?.round
          ?? submissions.reduce((highest, item) => Math.max(highest, item.round), 0),
        maxRepairRounds: run.maxRepairRounds,
      }));
      this.repeatOffenderCache.set(run.id, { updatedAt: run.updatedAt, offenders });
      out.push(...offenders);
    }
    for (const id of this.repeatOffenderCache.keys()) {
      if (!live.has(id)) this.repeatOffenderCache.delete(id);
    }
    return out;
  }

  /**
   * Serialize a conversation's captures, exactly as `withGateLock` serializes a run's gates.
   *
   * The published entry is the CHAIN TAIL, not this caller's own hold, and it is published
   * synchronously - before the first await. That ordering is the whole guarantee. Publishing
   * after awaiting the predecessor leaves the map holding the predecessor while every waiter
   * reads it, so they all queue behind the same one promise and resume together; two callers
   * hide that, three do not. Queueing behind the tail instead makes each caller wait for the
   * whole chain, and makes the map's answer to "is a capture live for this note key?" - which
   * is what the readiness sweep asks - true from the moment a caller queues.
   *
   * Keyed by note key because the evidence staging tables are: `workflow_evidence_staging`
   * and `workflow_evidence_coverage_staging` are shared by every repository run of one
   * conversation, and `ensureRepoBinding` copies the anchor's note key onto each sibling.
   */
  private async withCaptureLock<T>(noteKey: string, fn: () => Promise<T>): Promise<T> {
    const before = this.captureLocks.get(noteKey) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const tail = before.then(() => held, () => held);
    this.captureLocks.set(noteKey, tail);
    await before.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.captureLocks.get(noteKey) === tail) this.captureLocks.delete(noteKey);
    }
  }

  private publishRun(runId: string, snapshotStop?: string): void {
    try {
      this.store.releaseUnusedRepositoryClaims(runId);
      for (const digest of this.store.pendingRepositoryCleanup(runId)) {
        this.repositoryArtifacts.scheduleDigestCleanup(digest);
      }
    } catch (error) {
      // Reconciliation retries cleanup independently of capture and run publication.
      workflowLog("warn", { event: "repository_claim_cleanup_failed", run: runId, error: workflowErrorCode(error) });
    }
    const summary = this.store.runSummary(runId);
    if (!summary || runIsTerminal(summary)) this.inspectorFeedbackRefreshes.delete(runId);
    if (summary) this.registry.upsertWorkflowRun(this.attention.stamp(summary));
    // After the upsert, so the dashboard has the new state before a session is told about it.
    const unsent = this.recoveryNotifier.consider(runId);
    if (unsent && snapshotStop) {
      this.store.explainInspectorNoteFailure(runId, snapshotStop, unsent);
      const updated = this.store.runSummary(runId);
      if (updated) this.registry.upsertWorkflowRun(this.attention.stamp(updated));
    }
  }

  /**
   * Push a binding's current state onto the fleet stream, or retire it from the stream.
   *
   * Archived is a REMOVAL rather than an upsert carrying `state: "archived"`, because every
   * consumer asks the same question - what is this conversation armed with - and an archived
   * binding is not an answer to it. Keeping it would make each surface re-filter, and one that
   * forgot would name a workflow that will never run. Orphaned and paused DO stay: they are
   * still the conversation's binding, and a surface that hid them would go back to claiming
   * an armed session is unarmed, which is the bug this stream exists to end.
   */
  private publishBinding(bindingId: string): void {
    this.attention.bindingChanged(bindingId);
    const summary = this.store.bindingSummary(bindingId);
    if (!summary || summary.state === "archived") {
      this.registry.removeWorkflowBinding(bindingId);
      return;
    }
    this.registry.upsertWorkflowBinding(summary);
  }

  private finish(result: WorkflowStoreWrite): WorkflowMutation {
    if (!result.ok) return result;
    const summary = this.store.summary(result.workflow);
    // After the commit when the write joined a caller's transaction (`post-commit.ts`).
    afterCommit(() => this.registry.upsertWorkflow(summary));
    return { ok: true, workflow: result.workflow, summary };
  }
}
