import { projectInboxStageLedger, workflowStageLedgerEnabled } from "./workflows/stage-ledger.ts";
import { liveRun, LiveRunDraining } from "./live-run.ts";
import { SkillsConfigPatchSchema } from "@shared/skills-config.ts";
import {
  PULL_REQUEST_WRITING_MAX_BYTES, PullRequestRepoSlotSchema,
  PullRequestWritingReadSchema,
} from "@shared/pull-request-writing.ts";
import { PullRequestWritingUpdateSchema } from "@shared/pull-request-writing-source.ts";
import { pullRequestRefreshProblem, pullRequestWritingEnabled, resolvePullRequestWriting } from "./skills/pull-request-policy.ts";
import { voiceStateStore } from "./voice/state.ts";
import { admitWorkStart, admitWorkUpdate } from "./voice/direct-answer-playback.ts";
import { deliveredAnswerLevel, operatorDeliveryPending, stageWrittenReply } from "./voice/direct-answer-records.ts";
import { VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
import { completeAndCloseHandler } from "./complete-and-close.ts";
import { episodeEnded, episodeForTask, episodeHistory } from "./managed-episodes.ts";
import { recoveryViews, recoveryViewsFor, type RecoveryDiffWorker } from "./recovery/worker.ts";
import type { ManagedReturnCoordinator } from "./recovery/return.ts";
import { resumeManagedEpisode } from "./managed-episode-resume.ts";
import { agentEnvironmentPresence, saveAgentEnvironment } from "./agent-environment.ts";
import { isDeepStrictEqual } from "node:util";
import { disposableWorktreeCensus } from "./worktrees/disposable-census.ts";
import type { WorktreeSweep } from "./worktrees/automatic-cleanup.ts";
import type { WorktreeCleanupQaService } from "./worktrees/inbox-cleanup-qa.ts";
import { HoldingRefusal } from "./worktrees/holding.ts";
import { createDaemonWorktreeInboxCleanup, type WorktreeInboxCleanup } from "./worktrees/inbox-cleanup.ts";
import { OrdinaryCleanup } from "./worktrees/ordinary-cleanup.ts";
import { activeRetries, cleanupHistory, cleanupReceipt } from "./worktrees/cleanup-receipts.ts";
import { AcknowledgeLegacyEvidenceRequestSchema, IGNORED_EVIDENCE_PAGE_SIZE, type IgnoredEvidencePage, CleanupRetryControl, CleanupExecutionRequest, CleanupPreviewRequest, CleanupRequestId, cleanupCaseItemId, cleanupCaseKey, HELD_PAGE_SIZE, InboxWorktreeCleanupRequestSchema, InboxWorktreeQuestionRequestSchema, SnoozeCleanupRequest, type HeldPage } from "@shared/worktree-automatic-cleanup.ts";
import { backgroundWorktreeRetentionStatus } from "./task-worktree-retention.ts";
import { specializedSettings, workflowDefaultSettings, pipelineRuntimeSetting } from "./session-settings-specialized.ts";
import { taskSourceSettings } from "./session-settings-task-sources.ts";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { decisionLead, formatResponse } from "@shared/review-item.ts";
import { BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID, INBOX_DIRECT_ANSWERS_FLAG_ID, LOCAL_INSPECTOR_FLAG_ID, RESIDENT_STANDING_INSTRUCTIONS_FLAG_ID, SESSIONLESS_FAILED_TASK_HISTORY_FLAG_ID, SYSTEM_NOTIFICATIONS_FLAG_ID, WORKFLOW_DECISION_RECORDING_FLAG, WORKFLOW_INBOX_CARDS_FLAG_ID, WORKFLOW_SESSION_RECOVERY_FLAG_ID, WORK_STREAMS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { restoreRequestInputText } from "@shared/request-input.ts";
import { isRecoveryRetryAnswer } from "./workflows/grant-authority.ts";
import { staleRecoveryMarker } from "./workflows/recovery-notifier.ts";
import { AgentEnvironmentSaveSchema, FeatureFlagIntentSchema } from "@shared/protocol.ts";
import { applyFeatureFlagIntent, disabledFeatureResponse, featureEnabled, getFeatureFlagsConfig, requireFeature } from "./feature-flags/index.ts";
import { editIntent } from "./intent/edit.ts";
import { readSessionIntent } from "./intent/read.ts";
import { INTENT_PROPOSAL_REFUSALS, proposeSessionIntent, sessionIntentView } from "./intent/proposals.ts";
import { setIntentStopAsking } from "./intent/stop-asking.ts";
import { fileIntentMismatch, readIntentMismatch } from "./intent/mismatch.ts";
import { isIntentProposalReview, type IntentSurface } from "@shared/intent.ts";
import { readIntentChangesLedger } from "./intent/ledger.ts";
import { isForemanCaller, isIntentOperator, reviewOperatorActor, reviewResolveRefusal } from "./operator-caller.ts";
import { filedReviewReceipt, OpenQuestionLimitError, RevisionRefusal } from "./reviews.ts";
import { decideWaitMode, heldBySnoozedPlan } from "@shared/async-input.ts";
import { registerHomeDispatchRoutes } from "./home-dispatch/routes.ts";
import { registerOutcomeLedgerRoutes } from "./outcome-ledger/routes.ts";
import { grantCloneTrust, registerTrustedFolderRoutes, type TrustedFolderRouteDeps } from "./trust/folder-routes.ts";
import { registerRepoCloneRoutes } from "./repo-clone/routes.ts";
import { BroadAllowlistEntryError, refuseNewBroadAllowlistEntry } from "./trust/folder-validation.ts";
import { registerCopilotDocsRoutes, registerCopilotMemoryRoutes, registerCopilotSettingsRoutes, registerCopilotShowRoutes } from "./copilot/routes.ts";
import { COPILOT_TOOL_NOT_ALLOWED, copilotToolGate } from "./copilot/tool-gate.ts";
import { COPILOT_WAKE_CANNOT_ACT } from "@shared/copilot-show.ts";
import { MISSION_MCP_TOOL_HEADER } from "@shared/mission-mcp-calls.ts";
import { copilotCaller, missionMcpCredential, systemResidentCredential } from "./copilot/caller.ts";
import { reportRetroOutcome } from "./outcome-ledger/report.ts";
import { OUTCOME_LEDGER_FLAG_ID, ReportRetroOutcomeSchema } from "@shared/outcome-ledger.ts";
import { registerShapingRoutes } from "./shaping/routes.ts";
import { registerGuidanceSetupRoutes } from "./shaping/guidance/routes.ts";
import type { SpokenChoice } from "./voice/conversation-questions.ts";
import { registerVoiceRoutes, registerVoiceUtteranceRoutes } from "./voice/routes.ts";
import { registerSpeakerRoutes } from "./voice/speaker-routes.ts";
import { registerCallHoldRoutes } from "./voice/held-routes.ts";
import type { VoiceDecider } from "./voice/decide.ts";
import { VOICE_FLAG, VOICE_SURFACE_PLACEMENT_FLAG } from "@shared/voice.ts";
import type { FeatureFlagId } from "@shared/feature-flags.ts";
import { inboxDigest, inboxPin } from "@shared/voice-form-inbox.ts";
import { dispatchForm, dispatchSubmissionDigest, preparedDispatchOperation, VOICE_FORM_CLAIM_HEADER, VOICE_FORM_OPERATION_HEADER } from "@shared/voice-form-targets.ts";
import { taskShapingForReads } from "./shaping/reads.ts";
import { ensureResidentState, readResidentStateFile } from "./residents/state.ts";
import { PAUSED_SESSION_REASON } from "@shared/pause.ts";
import type { PauseManager } from "./pause/manager.ts";
import { registerPauseRoutes } from "./pause/routes.ts";
import { HibernationManager } from "./hibernation/manager.ts";
import { registerHibernationRoutes } from "./hibernation/routes.ts";
import { getAvailableResidentProfile as stateProfile, liveSystemResidentRunId } from "./residents/store.ts";
import { isSystemResident } from "@shared/residents.ts";
import { InvalidTaskCursorError, readTaskPage, taskReadSnapshot } from "./mcp-task-reads.ts";
import { SessionlessFailedTaskCursorSchema } from "@shared/sessionless-failed-tasks.ts";
import {
  CreateResidentMcpServerSchema,
  DeleteResidentMcpServerSchema,
  RedeemResidentMcpTicketSchema,
  RefreshResidentMcpCatalogSchema,
  UpdateResidentMcpServerSchema,
} from "@shared/resident-mcp.ts";
import { ResidentMcpServerError } from "./residents/mcp-store.ts";
import { redeemResidentMcpTicket } from "./residents/mcp-launch.ts";
import { registerResidentInstructionRoutes, registerResidentLoopRoutes } from "./residents/routes.ts";
import { createReviewResolver } from "./resolve-review.ts";
import { ResidentInstructionChanges } from "./residents/instruction-changes.ts";
import { AuthoringProposals } from "./workflows/authoring-proposals.ts";
import type { ResidentLoop } from "./residents/loop.ts";
import { residentTurnOrigin } from "./residents/loop-store.ts";
import type { CopilotSupervisor } from "./copilot/supervisor.ts";
import type { CopilotMemory } from "./copilot/memory.ts";
import { copilotSettingsPatchOverrides, type ResidentProfileOverrides } from "@shared/resident-overrides.ts";
import { UpdateResidentSkillSourcesSchema, RescanResidentSkillsSchema } from "@shared/protocol.ts";
import { RetroRequestSchema } from "@shared/home-dispatch-retro.ts";
import { residentSkillIndex, rescanResidentSkillIndex, ResidentSkillScanCooldownError, ResidentSkillSourcesConflictError, saveResidentSkillSources } from "./residents/skill-index.ts";
import { canMessage, paneToken } from "@shared/pane.ts";
import { codeRabbitCandidate, codeRabbitStanding } from "./inspector/code-rabbit-delivery.ts";
import { appConfigRevision, claimCodeRabbit, finishCodeRabbit, claimStackPrompt, finishStackPrompt, getTask as getDurableTaskRow, inTransaction, isStoredIntentCard, sessionlessFailedTaskPage, setStackAwaitReplacement } from "./db.ts";
import { recheckStackParent, stackParentDiffers, stackPromptCandidate, readStackStanding } from "./stacking/delivery.ts";
import type { PrRefs } from "./inspector/github.ts";
import { activeStackGitHub } from "./stacking/github.ts";
import { isStackPromptKind } from "@shared/stacking.ts";
import { StackAwaitReplacementSchema, type ForemanConfig } from "@shared/protocol.ts";
import { isTerminalState as codeRabbitTerminalItem } from "@shared/queue.ts";
import {
  isOperatorDashboardRequest, registerSessionControlRoutes, sessionControlActor, sessionControlCaller, sessionControlCallerRefusal,
  withoutRemoteControlLink,
} from "./session-control.ts";
import { registerRemoteControlRoutes, residentRemoteControlSaveRefusal } from "./remote-control-routes.ts";
import { RemoteInbox } from "./remote-inbox.ts";
import { registerRemoteInboxRoutes } from "./remote-inbox-routes.ts";
import { remoteControlOn } from "@shared/remote-control.ts";
import { REMOTE_CONTROL_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { redactUnverifiedResponse } from "./workflows/session-redaction.ts";
import { operatorRefusal } from "./operator-policy.ts";
import { registerReportRoutes } from "./report-routes.ts";
import { registerVoiceReplyRoutes } from "./voice-replies-routes.ts";
import type { ReplyManager } from "./voice-replies.ts";
import { getVoiceConfig } from "./voice/config.ts";
import { markReportRead, reportToRead, resolveMarkReadTarget, sessionAuthorKey, followUpKind } from "@shared/reports.ts";
import type { FollowUpTaskPort } from "./follow-ups.ts";
import type { ReportManager } from "./reports.ts";
import { noteOtherSend, releaseDelegatedTurn, reserveDelegatedTurn, withdrawOtherSend } from "./delegated-turns.ts";
import { isRecoveryRequestOfRun, resubmitMoveName } from "@shared/workflow-recovery-moves.ts";
import { BriefedSpokenReplyInputSchema, SkipWorkflowStageSchema } from "@shared/protocol.ts";
import { postRecovery, reattachmentOrigin, workflowAuthorization } from "./workflows/recovery-move.ts";
import { registerWorkflowMcpRoutes } from "./workflows/mcp.ts";
import { registerWorkflowLibraryMcpRoute } from "./workflows/library-mcp.ts";
import { PullRequestPublicationError } from "./workflows/pull-request-writing.ts";
import { amendmentDeliveryCurrent, fileAmendment, proposeGoalAmendment } from "./goal/relayed-amendment.ts";
import { sessionControlAuthorization, workflowDecisionAuthorization, type AuthorizeSessionControl, type AuthorizeSessionSettings, type AuthorizeWorkflowDecision } from "./session-control-authorization.ts";
import { WORKFLOW_DECISION_CHANNEL_UNAVAILABLE, WORKFLOW_DECISION_DESKTOP_REQUIRED } from "@shared/session-control-authorization.ts";
import { hostIsLoopback, trustedLoopbackJsonRequest } from "./loopback.ts";
import { parseBody } from "./http-body.ts";
import { openAckPostHandler } from "./home-dispatch/open-acks.ts";
import { changeRepositoryTrust, WorkflowTrustChangeSchema } from "./home-dispatch/trust.ts";
import {
  localPlanAuthorityContext,
  validatePlanReview,
  bindPlanReview,
  finalBundleDecision,
  hasStandingBundleApproval,
  recordStandingFollowUp,
  reusableStandingApproval,
  standingBundleAnswer,
  unbindPlanReview,
  filedPlanIdentityNote,
} from "./plans/publication.ts";
import { validatePlanInputs, taskPlanDependencyRequirements } from "./plans/inputs.ts";
import { PlanReviewInputSchema, PLAN_APPROVAL_DECISION } from "@shared/managed-plans.ts";
import { SessionTransferCoordinator } from "./session-transfers/coordinator.ts";
import { getSessionTransfer, latestTransferForSource, runtimeTransferPredecessors, sessionTransferPage, transferSummary, transferForNote, transferForSource, transferRetiredSource } from "./session-transfers/store.ts";
import { InspectorPrsStateSchema, RecheckSessionTransferSchema, ResolveSessionTransferSchema, SessionTransferQuerySchema } from "@shared/protocol.ts";
import { taskHasWorktrees } from "@shared/task-repos.ts";
import { ResolveSourceSyncBatchSchema, ResolveSourceSyncSchema, type SourceSyncResolution } from "@shared/task-source-sync.ts";
import { sourceSyncReviews, resolveSourceSync } from "./task-sources/sync.ts";
import { isActiveTask, isTerminalTask } from "@shared/task-status.ts";
import { primaryActionTelemetry } from "./telemetry/primary-actions.ts";
import { retainTurnOperation } from "./telemetry/experience.ts";
import { workflowActionTelemetry } from "./telemetry/workflow-actions.ts";
import {
  HARNESS_LAUNCHED_TASK_KINDS,
  TASK_KIND_BEHAVIOR,
  TASK_KIND_INFO,
  taskHasRepository,
  taskAllowsBacklog,
  taskKindCreator,
  type HarnessLaunchedTaskKind,
} from "@shared/task.ts";
import { launchFailureGroupKey, launchFailureOutcome, launchWorkKey } from "@shared/launch-failure.ts";
import { heldGapRecoveryApplies, planStartsWorkflowOnCompletion } from "@shared/plan-publication.ts";
import {
  dismissLaunchFailures,
  launchFailureGroupFor,
  launchFailureReportBrief,
  launchFailureReportTitle,
  markLaunchFailureReport,
  recordLaunchFailureReport,
} from "./launch-failures.ts";
import { workflowInboxRows } from "@shared/inbox/fold.ts";
import { dismissAttentionItems, listAttentionDismissals } from "./attention-dismissals.ts";
import { registerRepoSetupRoutes, repoSetupFilerDeps } from "./repo-setup/routes.ts";
import type { RepoSetupStartContext } from "./repo-setup/choice.ts";
import { repoSetupPullRequestPolicy } from "./repo-setup/guards.ts";
import { attentionSnoozeLengthMs, listAttentionSnoozes, snoozeCleanup, releaseAttentionSnoozes, snoozeAttentionItem } from "./attention-snoozes.ts";
import { acknowledgeCard, acknowledgeCards } from "./whats-new.ts";
import { WhatsNewAckAllSchema } from "@shared/whats-new.ts";
import { ACHIEVEMENTS_FLAG_ID, EDITABLE_INTENT_FLAG_ID, FOCUSED_INBOX_FLAG_ID, INBOX_SCOUT_REPORTS_FLAG_ID, INBOX_TITLE_BAR_FLAG_ID, TRUSTED_FOLDERS_FLAG_ID, WORKFLOW_AUTO_SUBMIT_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { unstartedAdmitsChat, WorkflowUnstartedSubmitSchema } from "@shared/workflow-unstarted.ts";
import {
  acceptAndStartUnstartedWorkflow,
  armUnstartedAfterRecoveryClaim,
  holdUnstartedWorkflow,
  settleUnstartedArmDelivery,
  submitUnstartedWorkflow,
  type UnstartedDeps,
  unstartedView,
  unstartedViews,
} from "./workflow-unstarted.ts";
import { achievementsView, acknowledgeBatch, claimDigestBatches } from "./achievements/store.ts";
import { achievementsShownNow, readAchievementDigest } from "./achievements/digest.ts";
import { AchievementDigestReceiptSchema } from "@shared/achievement-celebrations.ts";
import { achievementOperatorRequest, foremanDeclaredRequest } from "./achievements/requests.ts";
import { noteAchievementSignal } from "./achievements/signals.ts";
import { isTourDemoTask } from "./achievements/exclusions.ts";
import { applyTourSignal } from "./achievements/tour-window.ts";
import { AchievementTourSignalSchema } from "@shared/achievement-tours.ts";
import { ForemanHealthDismissSchema, ForemanHealthReportSchema } from "@shared/foreman-health.ts";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { settingsRefreshDomain } from "@shared/session-settings-metadata.ts";
import { typedSettings, type SettingsOwners } from "./session-settings-owners.ts";
import { InvalidSettingValue } from "./settings-dispatcher.ts";
import { registerSessionSettingsRoutes } from "./session-settings.ts";
import { residentLoopSettings, residentRemoteControlSettings } from "./residents/settings.ts";
import type { Context, MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { TypeOf, ZodTypeAny } from "zod";
import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { FIXED_OS_EXECUTABLES } from "./executables/catalog.ts";
import {
  AddWorkItemSchema,
  ApproveWorkItemSchema,
  AssignTaskSchema,
  AwayConfigPatchSchema,
  BacklogPlanSchema,
  CompleteTaskSchema,
  CompleteRetroNoChangeSchema,
  ComposerActivitySchema,
  CreatePersonaSchema,
  ImportPersonaSchema,
  ReimportPersonaSchema,
  CreateSessionActionSchema,
  UpdateSessionActionSchema,
  ArchiveSessionActionSchema,
  CostConfigPatchSchema,
  CreateReviewSchema,
  DetachReviewWaitSchema,
  ListOpenQuestionsSchema,
  WithdrawQuestionSchema,
  DispatchBacklogTaskSchema,
  DispatchSchema,
  DismissLaunchFailuresSchema,
  DismissAttentionItemsSchema,
  ATTENTION_SNOOZE_RULES,
  ATTENTION_SNOOZE_RULE_SPECS,
  SnoozeAttentionItemSchema,
  type AttentionSnoozeRule,
  ATTENTION_DISMISSAL_LIMITS,
  ReportLaunchFailureSchema,
  RetryLaunchFailureSchema,
  PipelineAdoptSuccessorSchema,
  PipelineRetrySchema,
  PipelineSettlementSchema,
  RESOLVE_REPO_NOT_A_REPOSITORY,
  ResolveRepoSchema,
  TourDispatchSchema,
  EditWorkItemSchema,
  FOREMAN_INSTRUCTIONS_CONFLICT_CODE,
  FOREMAN_INSTRUCTIONS_CONFLICT_MESSAGE,
  FOREMAN_INSTRUCTIONS_MAX_LENGTH,
  MAX_TASK_EXTRA_REPOS,
  STANDING_INSTRUCTIONS_CONFLICT_CODE,
  STANDING_INSTRUCTIONS_CONFLICT_MESSAGE,
  StandingInstructionsUpdateSchema,
  type StandingInstructionsConflict,
  ForemanConfigPatchSchema,
  ForemanInstructionsSchema,
  ForemanHeartbeatSchema,
  ForemanPlannerHealthReportSchema,
  ForemanPlannerRetryClaimSchema,
  ForemanPlannerRetrySchema,
  HarnessesConfigPatchSchema,
  HarnessAdvisorEnvironmentsSchema,
  HarnessModelCatalogQuerySchema,
  HarnessModelCatalogsSchema,
  TerminalsConfigPatchSchema,
  NamePromptAnswerSchema,
  UiConfigPatchSchema,
  InspectorConfigPatchSchema,
  LlmConfigPatchSchema,
  McpCreateTaskSchema,
  McpPlanPublicationSchema,
  McpCreateTaskV2Schema,
  McpCreateTaskV3Schema,
  type McpCreateTaskV3,
  McpUpdateTaskSchema,
  McpDeleteTaskSchema,
  McpCancelTaskSchema,
  McpListTasksSchema,
  McpCreateWorkStreamSchema,
  McpListWorkStreamsSchema,
  McpMoveTasksToWorkStreamSchema,
  McpGetTaskSchema,
  type UpdateTask,
  McpAdoptPipelineRunSchema,
  McpReportPipelineWorkspaceSchema,
  McpProductIssuePreviewRequestSchema,
  McpProductIssueSubmitRequestSchema,
  INSPECTOR_PR_KEY_PATTERN,
  GrantInspectorReviewsSchema,
  ResolveFindingsSchema,
  SetupBannerDismissRequestSchema,
  ShippingConfigPatchSchema,
  HookIngestSchema,
  InjectPromptSchema,
  KeepAwakeRequestSchema,
  MarkItemSentSchema,
  ManualWorktreeAcquireSchema,
  ManualWorktreeReturnSchema,
  OpenWorktreeSchema,
  StopWorktreeClaimSchema,
  OtlpMetricsSchema,
  PendingTurnRevisionSchema,
  PendingTurnDeliverSchema,
  ReattachQueueSchema,
  ReorderTaskSchema,
  RequeueTaskSchema,
  RescheduleTaskSchema,
  RenameSchema,
  ReorderQueueSchema,
  ResetSchema,
  ResolveReviewSchema,
  IntentAdoptSchema,
  IntentEditSchema,
  IntentStopAskingSchema,
  FileIntentMismatchSchema,
  McpIntentProposeSchema,
  McpIntentReadSchema,
  SnoozeReviewSchema,
  ArchiveScheduleSchema,
  DeleteScheduleSchema,
  UnarchiveScheduleSchema,
  CreateScheduleSchema,
  CreateResidentProfileSchema,
  UpdateResidentProfileSchema,
  ArchiveResidentProfileSchema,
  ResetResidentStateSchema,
  PutResidentProfileOverridesSchema,
  ResetResidentProfileOverridesSchema,
  LaunchResidentRequestSchema,
  RunScheduleNowSchema,
  ScheduleHistoryQuerySchema,
  SchedulePreviewSchema,
  SetScheduleEnabledSchema,
  UpdateScheduleSchema,
  SelectOptionSchema,
  SendTextSchema,
  InboxMessageSchema,
  OpenSessionFileSchema,
  ArchiveSearchQuerySchema,
  RenameArchiveSchema,
  DeleteArchiveSchema,
  OpenArchiveArtifactSchema,
  EndManagedEpisodeSchema,
  RestoreRecoveryItemSchema,
  LaunchSessionTerminalSchema,
  SaveSessionFileSchema,
  AppendFileCommentMessageSchema,
  CreateFileCommentSchema,
  HtmlBlockAnchorSchema,
  HtmlBlockTargetSchema,
  EditFileCommentMessageSchema,
  ReorderFileCommentsSchema,
  SetFileCommentStatusSchema,
  FileCommentReviewControlSchema,
  RespondToFileCommentsSchema,
  SessionFilePathSchema,
  SubmitOptionsSchema,
  RecordEpisodeSchema,
  ResolveEpisodeSchema,
  SetNoteSchema,
  SetPermissionModeSchema,
  SetSessionEffortSchema,
  SetSessionModelSchema,
  SetWorkItemStateSchema,
  PromptedHandoffUndeliveredSchema,
  PromptedRecoveryClaimSchema,
  PromptedRecoveryDeliverySchema,
  PromptedWrapupSchema,
  WrapupAskedSchema,
  PushTaskSchema,
  DeleteTaskWithSourceCloseSchema,
  ProductIssueDashboardSubmitRequestSchema,
  ProductIssueConfirmRequestSchema,
  ProductIssuePreviewRequestSchema,
  PipelineActionSchema,
  PipelineConsoleSchema,
  PipelineForemanEpisodeSchema,
  PipelineInstallerLaunchSchema,
  SetupInstallerLaunchSchema,
  SetupServiceStartSchema,
  PipelineRepoRegistrationSchema,
  PipelineRuntimePatchSchema,
  PipelinesConfigPatchSchema,
  TaskSourcesUpdateSchema,
  type TaskSourcesConfigPatch,
  TaskSourceWritebackRetrySchema,
  SpendReportSchema,
  StandardsRequestSchema,
  StatusLineIngestSchema,
  StatusSchema,
  McpReportBlockerSchema,
  McpClearBlockerSchema,
  McpClearAwaitingSchema,
  McpReportAwaitingSchema,
  ClearAwaitingSchema,
  FlagBlockerReplySchema,
  ClearBlockerSchema,
  TRANSCRIPT_DEFAULT_TAIL_TURNS,
  TRANSCRIPT_HEAD_TURNS,
  UpdateTaskSchema,
  BulkUpdateTasksSchema,
  BulkDeleteTasksSchema,
  UpdatePersonaSchema,
  UpdatePersonaRepositoryAccessSchema,
  ArchivePersonaSchema,
  CreateWorkflowSchema,
  UpdateWorkflowSchema,
  UpdateBuiltinWorkflowRoundLimitSchema,
  ValidateWorkflowSchema,
  PublishWorkflowSchema,
  ArchiveWorkflowSchema,
  UnarchiveWorkflowSchema,
  DeleteWorkflowSchema,
  ArchiveWorkflowBindingSchema,
  CancelAndPublishSchema,
  CancelWorkflowRunSchema,
  GrantWorkflowRepairRoundsSchema,
  RecheckWorkflowInspectorSchema,
  WaiveWorkflowInspectorSchema,
  CreateWorkflowBindingSchema,
  ReattachWorkflowBindingSchema,
  RestartFullWorkflowSchema,
  ResubmitWorkflowSchema,
  RetryWorkflowRunSchema,
  RetryWorkflowEvidenceReadinessSchema,
  OverrideWorkflowEvidenceReadinessSchema,
  RetryWorkflowDeliverySchema,
  ResolveWorkflowDeliverySchema,
  RemoveWorkflowPersonaDirectiveSchema,
  RecordWorkflowDecisionSchema,
  SetWorkflowNodesDisabledSchema,
  SetWorkflowPersonaDirectiveSchema,
  WorkflowCompletionClaimSchema,
  UpdateWorkflowCommandSchema,
  ReadWorkflowCommandOutputSchema,
  WorkflowConfigWriteSchema,
  WorkflowSettingsPatchSchema,
  type WorkflowSettingsPatch,
  WorkflowRunActionSchema,
  WorktreeActionExecuteSchema,
  WorktreeActionRequestSchema,
  WorktreesConfigPatchSchema,
  SubmitWorkflowSchema,
  SubmitWorkflowEvidenceSchema,
  WorkflowEvidenceCoverageClaimSchema,
  WorkflowRetainedEvidenceLocatorSchema,
  UpdateWorkflowBindingSchema,
  WrapupSchema,
} from "@shared/protocol.ts";
import { advertisedDaemonCapabilities, LIVE_RUN_DRAINING_CODE } from "@shared/daemon-protocol.ts";
import {
  HEADLESS_MODE_FLAG_ID,
  LEFTOVER_CHECKOUTS_FLAG_ID,
  TASK_SOURCE_SYNC_REVIEW_FLAG_ID,
  AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, WORKTREE_EVIDENCE_CLEANUP_FLAG_ID,
} from "@shared/feature-flag-registry.ts";
import { orderInspectorFindings } from "@shared/inspector-findings.ts";
import type {
  ForemanInstructionsConflict,
  InspectorFindingsResponse,
  ResolveFindingsResult,
  TaskDependencyInput,
} from "@shared/protocol.ts";
import {
  PRODUCT_ISSUE_LIMITS,
  type ProductIssueSubmitResult,
} from "@shared/product-issues.ts";
import { capturePaneText } from "./discovery/pane-capture.ts";
import { deliveredReviewIds } from "./review-deliveries.ts";
import { noteKeyFor } from "./registry.ts";
import type { Registry } from "./registry.ts";
import { ComposerActivityTracker } from "./composer-activity.ts";
import type { QueueManager } from "./queue.ts";
import type {
  InspectorInspection,
  InspectorPr,
  InspectorStatus,
  KeepAwakeStatus,
  LlmStatus,
  ReviewActor,
  ReviewItem,
  Session,
  SessionBlocker,
  SkillsView,
  Task,
  WorkItem,
} from "@shared/types.ts";
import { ReviewResolutionError, SnoozeActorRefusal, type ReviewManager } from "./reviews.ts";
import { reviewSnoozeDelay } from "@shared/review-snooze.ts";
import {
  MANUAL_DISPATCH_TASK_CREATE,
  ScoutArchiveNotReadyError,
  TaskDependencyError,
  TaskCallSignReservedError,
  TaskEffortUnsupportedError,
  TaskHarnessUnavailableError,
  TaskPersonaError,
  TaskStatusConflictError,
  TaskWorkStreamError,
  type TaskManager,
  type TaskWorkStreamSource,
  type TaskWorkUnitSource,
} from "./tasks.ts";
import { mcpCreateWorkStreamSource, registerWorkStreamRoutes, validateExplicitWorkStreamSelection, type WorkStreamManager } from "./work-streams/index.ts";
import { registerSystemNotificationRoutes, type SystemNotificationService } from "./system-notifications/index.ts";
import { WORK_STREAM_DEFAULT_NAME } from "@shared/work-stream.ts";
import { mcpCreateWorkUnitSource } from "./work-unit.ts";
import { serverTour, tourRecipeFor, VOICE_PRACTICE_RECIPES, type TourOperation, type TourTaskRecipe } from "./tours.ts";
import {
  isVoicePracticeTask,
  VOICE_PRACTICE_CALL_SIGNS,
  answeringCallSign,
  VOICE_PRACTICE_ROLES,
  VOICE_PRACTICE_TOUR_ID,
  voicePracticeIntent,
  VoicePracticeStartSchema,
  VoicePracticeStopSchema,
  type VoicePracticeAgent,
  type VoicePracticeLeftover,
  type VoicePracticePreferences,
} from "@shared/voice-practice.ts";
import { sseHandler } from "./sse.ts";
import { openEndedRequests } from "./http-shutdown.ts";
import { KeepAwakeSaveError, type KeepAwakeManager } from "./keep-awake.ts";
import { archiveErrorStatus, type ArchiveManager } from "./archives/manager.ts";
import { planDispatchBlock } from "./plans/skills.ts";
import { grillFirstDispatchBlock } from "./grill-first.ts";
import { verifyScoutSubmissionCredential } from "./scouts/submission-auth.ts";
import { SCOUT_SUBMISSION_CREDENTIAL_HEADER } from "@shared/harness-runtime.mjs";
import { ARCHIVE_SEARCH_LIMITS } from "@shared/archives.ts";
import {
  confirmReservedInjection,
  notePersonDelivery,
  releaseInjection,
  reserveInjection,
  AutomatedAttributionError,
  PersonAttributionError,
  type PersonDelivery,
  withdrawPersonDelivery,
} from "./injections.ts";
import { runRetro } from "./retro.ts";
import { harnessFor, sessionMessages, transcriptFor } from "./harness/index.ts";
import { dispatchHarnessUnavailable } from "./harness/dispatch-availability.ts";
import { prepareTerminalResume, recheckManagedResumes, resumeConversation, type PreparedResume } from "./harness/resume.ts";
import { resumeContext } from "./resume-context.ts";
import { TerminalLaunchError } from "./terminal/launch-error.ts";
import { resumeLeaseDiagnostic } from "./terminal/resume-lease.ts";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import { activePaneDialog, hasBlocker, isAwaiting, sessionWorkspaceRoot } from "@shared/session.ts";
import { isHandoffReleaseOnlyGoal, resolvedSessionIntent, sessionIntentMatches } from "@shared/goal.ts";
import {
  capabilitiesFor,
  harnessOffersRuntime,
  interruptUnsupportedWhy,
  plainInteractiveDispatch,
  workQueueBlockedReason,
} from "@shared/harness-capabilities.ts";
import { AGENT_TYPES, SESSION_RUNTIMES, TASK_KINDS, type AgentType } from "@shared/types.ts";
import {
  STANDING_INSTRUCTIONS_MAX_KEY_LENGTH,
  STANDING_INSTRUCTIONS_MAX_LENGTH,
  STANDING_INSTRUCTIONS_MAX_REPOSITORIES,
  type StandingInstructionsResponse,
} from "@shared/standing-instructions.ts";
import {
  standingInstructionsConfig,
  standingInstructionsView,
  updateStandingInstructions,
} from "./instructions/config.ts";
import { composeStandingInstructions } from "./instructions/compose.ts";
import { pipelineHostStanding, resolveTaskPersona, withTaskPersona } from "./instructions/persona.ts";
import { canonicalRepoPath } from "./instructions/resolve.ts";
import { transcriptStreamHandler } from "./transcript-stream.ts";
import { attributeTranscriptPage } from "./transcript-attribution.ts";
import { taskTitlePresenter } from "./task-titles.ts";
import { bindLaunchTurnMessage, resolveLaunchMarker } from "./launch-presentation.ts";
import {
  claimForemanLease,
  claimForemanPlannerRetry,
  foremanPlannerControl,
  foremanStatus,
  getForemanConfig,
  holdsForemanLease,
  recordForemanPlannerHealth,
  recordForemanHealth,
  dismissForemanHealthIssues,
  releaseForemanLease,
  requestForemanPlannerRetry,
  setForemanConfig,
} from "./foreman/config.ts";
import { holdForemanLiveWork, releaseForemanLiveWork } from "./foreman/live-admission.ts";
import { getBacklogPlan, setBacklogPlan } from "./backlog.ts";
import { getAwayConfig, setAwayConfig } from "./away/config.ts";
import { buildDigest } from "./away/digest.ts";
import { emptyBuffer, summarizeBuffer, withoutAchievements } from "@shared/away-buffer.ts";
import type { AwayWatcher } from "./away/watcher.ts";
import {
  getHarnessesConfig,
  HarnessesConfigError,
  setHarnessesConfig,
} from "./harnesses.ts";
import type { TerminalDeps } from "./terminal/registry.ts";
import {
  configuredTerminalDeps,
  configuredTerminalTargetDeps,
  getTerminalsConfig,
  setTerminalsConfig,
} from "./terminals-config.ts";
import {
  getDatabaseBackupsConfig,
  setDatabaseBackupsConfig,
  StaleBackupPreviewError,
} from "./database-backups/config.ts";
import type { DatabaseBackupService } from "./database-backups/service.ts";
import type { StorageHealthService } from "./storage-health.ts";
import type { IdleCachePlanUnavailable, StorageView } from "@shared/storage-health.ts";
import { StorageLimitsConfigPatchSchema } from "@shared/storage-limits.ts";
import { getStorageLimitsConfig, setStorageLimitsConfig } from "./storage-limits.ts";
import { setCostDashboardConfig } from "./cost-dashboard.ts";
import { costReader } from "./cost-summary/service.ts";
import { registerCostDashboardRoutes } from "./cost-summary/routes.ts";
import { planIdleCache } from "./storage-pools.ts";
import type { StorageUsageMonitor } from "./storage-usage.ts";
import { DatabaseBackupsSaveRequestSchema } from "@shared/database-backups.ts";
import type { SdkSupervisor } from "./sdk/supervisor.ts";
import type { HarnessModelCatalogService } from "./harness/model-catalog-service.ts";
import { FileCommentError, type FileCommentManager } from "./file-comments.ts";
import {
  HTML_BLOCK_STALE_REASON,
  resolveHtmlBlockAnchor,
  resolveHtmlBlockPath,
} from "./html-block-anchor.ts";
import { progressOf, type FileCommentWalkthrough } from "./file-comment-walkthrough.ts";
import type { ProductIssueService } from "./product-issues.ts";
import type { SettingsBackupService } from "./settings-backups/service.ts";
import {
  SETTINGS_BACKUP_LIMITS,
  SETTINGS_BACKUP_RETENTION,
  SettingsBackupIdSchema,
  SettingsRestoreRequestSchema,
  type SettingsBackupPublicItem,
  type SettingsRestorePreview,
  type SettingsRestorePreviewResult,
  type SettingsRestoreResult,
} from "@shared/settings-backups.ts";
import type { WorktreeManager } from "./worktrees/manager.ts";
import {
  WorktreeOperationError,
  type WorktreeOperationsService,
} from "./worktrees/operations.ts";
import { run as runCommand } from "./util/exec.ts";
import type { PendingTurnManager } from "./pending-turns.ts";
import { driverFormAnswer, driverOptionAnswer, type DriverAnswer } from "./sdk/answer.ts";
import { dialogMarker } from "./foreman/pending.ts";
import { answeredQuestion } from "./sdk/answered-question.ts";
import { handOffToTerminal, type HandoffDeps } from "./sdk/handoff.ts";
import { clearSdkSessionTask } from "./sdk/store.ts";
import { deliverToDriver, injectPromptForRuntime } from "./sdk/deliver.ts";
import { renameDriverSession } from "./sdk/rename.ts";
import { interruptSession, requestSessionStop } from "./sdk/control.ts";
import { spawnManagedResume, worktreeSlotPath } from "./dispatcher.ts";
import { ensureGhDefaultRepository } from "./github/repository.ts";
import { getTaskSourcesConfig, setTaskSourcesConfig, taskSourceById, TaskSourceWorkStreamError } from "./task-sources/config.ts";
import { sourceRepositories, taskSourceKinds } from "./task-sources/index.ts";
import { pushTask } from "./task-sources/push.ts";
import {
  deleteTaskWithSourceClose,
  dismissTaskSourceCloseRecovery,
  hasAnyTaskSourceCloseRecord,
  hasPendingTaskSourceCloseRecovery,
  inspectTaskSourceClose,
} from "./task-sources/delete-close.ts";
import { noteTaskSourceConfigChange, preflightOnce, sweepOnce, taskSourceStatuses } from "./task-sources/sweeper.ts";
import type { TaskSourcesView } from "@shared/task-source.ts";
import { getPipelinesConfig, setPipelinesConfig } from "./pipelines/config.ts";
import {
  activePipelineRepoStatuses,
  pipelineInstallerCandidates,
  pipelineInstallerLaunch,
  pipelineConsoleLaunch,
  pipelineConsoleName,
  pipelineRepoStatuses,
  probeAllPipelineProviders,
  readPipelineRunDetail,
  reconcilePipelineConsent,
  registerPipelineRepo,
  runPipelineAction,
} from "./pipelines/index.ts";
import {
  isPipelineProviderId,
  PIPELINE_CALLER_CREDENTIAL_HEADER,
  pipelineRepoKey,
  type PipelineActionResult,
  type PipelineConsoleResult,
  type PipelineForemanView,
  type PipelineInstallerLaunchResult,
  type PipelineLaunchRuntime,
  type PipelinesView,
} from "@shared/pipeline.ts";
import { schedulePipelineRefresh } from "./pipelines/index.ts";
import { conductorIntegrationEnabled } from "./pipelines/availability.ts";
import { CONDUCTOR_UNAVAILABLE_DETAIL } from "@shared/conductor-integration.ts";
import {
  pipelineEpisodeKey,
  pipelineEpisodeWrite,
  pipelineHaltMarker,
} from "./foreman/pipeline-triage.ts";
import { ingestConductorEvents, MAX_INGEST_BYTES } from "./pipelines/ingest.ts";
import { shellCommand } from "./terminal/shell.ts";
import { answerNamePrompt, getUiConfig, setUiConfig, uiConfigView, voiceIndicatorVersion, voiceSurfacePlacementActive } from "./ui-config.ts";
import { environmentCheckViews } from "./environment/index.ts";
import type { EnvironmentChecksView } from "@shared/environment-checks.ts";
import {
  REPO_INDEX_IDENTITY_HEADER,
  REPO_INDEX_IDENTITY_UNKNOWN,
  REPOS_SCANNED_AT_HEADER,
  RepoIndexUpdateSchema,
} from "@shared/repo-index.ts";
import { defaultSetupDeps, setupChecksView } from "./setup/index.ts";
import { registerHeadlessSetupRoutes } from "./headless-setup.ts";
import { registerBackgroundServiceRoutes } from "./background-service-routes.ts";
import { currentOwnedRuntime } from "./owned-runtime.ts";
import type { SetupDeps } from "./setup/types.ts";
import {
  DEFAULT_SETUP_INSTALL_CATALOG,
  executeSetupInstall,
  type SetupInstallRouteDeps,
} from "./setup/install.ts";
import { startSetupService } from "./setup/service.ts";
import { locateExecutable } from "./executables/locator.ts";
import { acknowledgeSetupRows } from "@shared/setup-banner.ts";
import { setupReadingFlags, type SetupChecksView } from "@shared/setup-catalog.ts";
import { createSetupSnapshotTracker } from "./setup/snapshots.ts";
import { costTelemetryStatus, setCostConfig } from "./cost.ts";
import {
  TelemetryConfigPatchSchema,
  TelemetryOperationRequestSchema,
  TelemetryProbeRequestSchema,
} from "@shared/telemetry.ts";
import type { TelemetryActor } from "@shared/telemetry.ts";
import {
  TELEMETRY_INGRESS_LIMITS,
  TelemetryIngressRequestSchema,
  resolveOperationContext,
} from "@shared/telemetry-ingress.ts";
import {
  admitBrowserTelemetry,
  acknowledgeOrganizationNotice,
  telemetryCycle,
  observeEffortSelected,
  observeKillRequested,
  observeSessionOperation,
  recordTelemetryControl,
  organizationSettled,
  recheckOrganization,
  runTelemetryOperation,
  whileOrganizationSettled,
  runTelemetryProbe,
  setPilotEnrollment,
  setTelemetryConfig,
  telemetryHealthResponse,
  telemetryStatus,
  telemetryStatusResponse,
} from "./telemetry/index.ts";
import { currentOrganization } from "./environment/organization.ts";
import {
  TelemetryOrganizationNoticeRequestSchema,
  TelemetryOrganizationPilotRequestSchema,
  managedTelemetryRefusal,
} from "@shared/organizations.ts";
import {
  getInspectorConfig,
  liveInspectorExecution,
  resolveLocalInspectorCapability,
  setInspectorConfig,
} from "./inspector/config.ts";
import { grantInspectorReviews, inspectorReviewAllowance } from "./inspector/review-allowance.ts";
import { LLM_JOB_IDS, LLM_JOB_SPECS } from "@shared/llm-jobs.ts";
import { getLlmConfig, setLlmConfig } from "./llm/config.ts";
import { llmStatus } from "./llm/status.ts";
import { getShippingConfig, setShippingConfig } from "./shipping/config.ts";
import {
  RepoIndexConfigError,
  repoIndexView,
  setRepoIndexConfig,
} from "./repo-index.ts";
import { repositoryIndexEnvironmentOverride } from "./repo-index-config.ts";
import { publishSettingsStatus } from "./settings-status.ts";
import { operatorPathFromCodexSessionHome } from "./harness/codex/session-home.ts";
import { readCatalog } from "./skills/catalog.ts";
import { skillEnabled } from "@shared/skills.ts";
import { applySkillsConfig, getSkillsDeliveryConfig, installedSkillsDirs, pullRequestWritingSetting, readLivePullRequestPolicy, readSkillsDeliveryConfig, skillsConfigProblem, updatePullRequestWriting } from "./skills/config.ts";
import { skillDeliveryRows } from "./skills/delivery.ts";
import { PlanContextInputSchema, SavePlanInputSchema, ReadPlanInputSchema, PlanCatalogCursorSchema, PLAN_CONTENT_LIMITS } from "@shared/managed-plans.ts";
import { planAuthority, sessionPlanAuthorities } from "./plans/authority.ts";
import { planContext, savePlan, readPlanRevision, readPlanFile, listPlans, authorizePlan, PlanStoreError } from "./plans/store.ts";
import { installPiExtensionFromSetup } from "./setup/pi-extension.ts";
import { applyPiExtensionConfig, getPiExtensionConfig, PiExtensionConfigPatchSchema } from "./extensions/config.ts";
import { skillDrift } from "./skills/reconcile.ts";
import { pendingReloads } from "./skills/reload.ts";
import { readStandards, readStandardsFromGitTree } from "./standards.ts";
import {
  foremanInstructionsView,
  updateForemanInstructions,
} from "./foreman/instructions.ts";
import {
  computeCommitDiff,
  computePinnedRefDiff,
  computeSessionDiff,
  repoRootOf,
} from "./diff.ts";
import { readRuntimeEffortBaseline } from "./runtime-meta.ts";
import { checkToken } from "./auth.ts";
import {
  countWritebacks,
  discardWritebacks,
  forgetTaskSourceSeen,
  retryWritebacks,
  getSkillsAcks,
  loadConversationResolvedReviews,
  loadReviewsByIds,
  blockReviewVoiceConversion,
  loadReview,
  loadInspectionsAdoptedSince,
  loadInspectorInspections,
  loadOpenInspectorInspections,
  loadInspectorInspection,
  loadInspectorComments,
  getInspectorPr,
  resolveInspectorFindings,
  updateInspectorPr,
  episodeById,
  foremanEpisodeExists,
  prHoldRefusal,
  recentEpisodes,
  recordEpisode as recordForemanEpisode,
} from "./db.ts";
import { recordSpendReport } from "./spend-ledger.ts";
import { FOREMAN_EPISODE_LEDGER } from "@shared/foreman.ts";
import { foremanMayActLive } from "./foreman/verdict.ts";
import {
  activeWorkflowOwnsSession,
} from "./foreman/review-followup.ts";
import {
  decideImmediateHeldGapDelivery,
  recoveryPr,
  decideShipShepherd,
  shipRecoveryHumanOwnsSession,
} from "./foreman/ship-shepherd.ts";
import {
  cyclePermissionMode,
  focus,
  rename,
  resetPreview,
  selectPaneOption,
  sendText,
  setPermissionMode,
  setSessionEffort,
  driverEffortTargetResult,
  defaultPaneDeps,
  formDelivered,
  type PaneDeps,
  submitPaneForm,
  writeHold,
  validateSessionName,
  validateSessionNameAgainstTasks,
  type ActionResult,
} from "./actions.ts";
import { driverClearFor, resetSession } from "./reset.ts";
import { buildReport, renderReportMarkdown } from "./report.ts";
import {
  invalidateReposCache,
  listRepos,
  isScanUnavailable,
  listReposScan,
  repoIndexIdentity,
  probeRepoPath,
  resolveRepoRoot,
  resolveTaskExtraRepoRoots,
  resolveTaskRepoRoot,
} from "./repos.ts";
import { prepareTaskRepositories, resolveTaskRepositorySelector } from "./task-repository-preparation.ts";
import { MAX_UPLOAD_BYTES, saveImageUpload } from "./uploads.ts";
import {
  readSubmissionImageBody,
  WorkflowImageEvidenceError,
} from "./workflows/images.ts";
import {
  listGitTreeFiles,
  listSessionFiles,
  MAX_SESSION_EDITOR_BYTES,
  readGitTreeFile,
  readSessionFile,
  resolveSessionFilePath,
  saveSessionFile,
  SessionFileError,
} from "./session-files.ts";
import { openFile, openTargetViews } from "./open-targets/index.ts";
import { terminalTargetViews, launchManagedAgentTerminal, launchTerminal } from "./terminal/targets.ts";
import { systemDefaultEmulator } from "./terminal/system-default.ts";
import type { EmulatorId } from "@shared/terminal.ts";
import {
  agentLaunchAction,
  agentLaunchBlockedReason,
  shellLaunchBlockedReason,
} from "@shared/session-launch.ts";
import { SERVICE_VERSION } from "./version.ts";
import type { PersonaManager, PersonaMutation } from "./workflows/personas.ts";
import { PersonaImportError } from "./workflows/persona-import.ts";
import type { SessionActionManager, SessionActionMutation } from "./workflows/session-actions.ts";
import { sessionActionCapabilities } from "./workflows/session-action-adapters.ts";
import type {
  WorkflowManager,
  WorkflowDeleteMutation,
  WorkflowMutation,
  WorkflowPublishMutation,
  WorkflowRuntimeMutation,
  WorkflowValidationMutation,
} from "./workflows/manager.ts";
import { IntentProposalOpenError } from "./workflows/manager.ts";
import {
  JSON_UTF8_MAX_BYTES_PER_CHAR,
  WORKFLOW_BODY_MAX_BYTES,
  WORKFLOW_EVIDENCE_COVERAGE_LIMITS,
  WORKFLOW_IMAGE_LIMITS,
  WORKFLOW_LIMITS,
  WORKFLOW_RUN_STATUSES,
  WORKFLOW_TEXT_EVIDENCE_LIMITS,
  legacyCheckCommands,
  retentionShortens,
} from "@shared/workflow.ts";
import type {
  Persona,
  TestEvidenceAuditAggregate,
  WorkflowConfig,
  WorkflowLaunchBlock,
  WorkflowLaunchFix,
} from "@shared/workflow.ts";
import { TEST_EVIDENCE_AUDIT_SCAN_LIMIT } from "./workflows/test-evidence-audit.ts";
import { WorkflowCommandManager } from "./workflows/commands.ts";
import type { WorkflowCommandMutation } from "./workflows/commands.ts";
import { CommandArtifactReadError } from "./workflows/command-artifacts.ts";
import {
  getWorkflowPolicy,
  getWorkflowRetentionForSweep,
  legacyWorkflowRetention,
  workflowHistoryMode,
  patchWorkflowPolicy,
  setWorkflowPolicy,
} from "./workflows/config.ts";
import { decodeWorkflowRunCursor } from "./workflows/store.ts";
import type { ScheduleService } from "./schedules/manager.ts";
import type { ResidentManager } from "./residents/manager.ts";
import { SCHEDULE_HISTORY_DEFAULT_LIMIT } from "@shared/schedules.ts";
import type { ScheduleValidationError } from "@shared/schedules.ts";
import type { EnsembleManager, EnsembleSubmitResult } from "./ensembles/manager.ts";
import {
  EnsembleActionSchema,
  EnsembleCreateInputSchema,
  EnsembleDeleteSchema,
  EnsembleMemberSubmitSchema,
  EnsemblePreviewSchema,
  SubmitEnsembleResultSchema,
  SubmitScoutArtifactsSchema,
} from "@shared/protocol.ts";
import { ENSEMBLE_LIMITS } from "@shared/ensemble.ts";
import { artifactAdapterFor } from "./ensembles/artifacts/index.ts";
// The one statement of which patch paths are usable, imported rather than restated: a route
// that spelled the rule itself would drift from the invocation that has to survive it.
import { SnapshotPathRefused, snapshotPathRefusal } from "./git/ensemble-snapshot.ts";

/**
 * The wire shape of a refused launch.
 *
 * `fix` rides beside the sentence rather than being folded into it, so the form that shows
 * the refusal can offer the settings screen as a control. Omitted entirely when the refusal
 * is answered on the form itself - choosing another workflow - because an absent field is
 * what tells the browser there is no door to draw.
 */
function workflowLaunchRefusal(
  block: WorkflowLaunchBlock,
): { error: string; fix?: WorkflowLaunchFix } {
  return block.fix ? { error: block.message, fix: block.fix } : { error: block.message };
}

/** Long-poll window for the agent's review wait (it re-polls if still pending). */
const WAIT_TIMEOUT_MS = 30000;

/** The upload cap as the refusal states it - both size guards say the same number. */
const TOO_BIG_MB = Math.round(MAX_UPLOAD_BYTES / 1024 / 1024);
const PERSONA_BODY_MAX_BYTES = WORKFLOW_LIMITS.personaGuidanceBytes * 6 + 16 * 1024;
/** JSON escapes can expand each content byte to six bytes. Keep the decoded content
 * limit in the writer, with 1 MiB of transport headroom for filenames and attribution. */
const MANAGED_PLAN_BODY_MAX_BYTES = PLAN_CONTENT_LIMITS.totalBytes * JSON_UTF8_MAX_BYTES_PER_CHAR + 1024 * 1024;
/**
 * The semantic schema counts JavaScript code units, while this stream guard counts raw request
 * bytes. A caller may legally spell each code unit as a six-byte `\uXXXX` escape, so the guard
 * includes that worst case plus ample room for the fixed ETag and JSON envelope.
 */
const FOREMAN_INSTRUCTIONS_BODY_MAX_BYTES =
  FOREMAN_INSTRUCTIONS_MAX_LENGTH * 6 + 16 * 1024;
/**
 * The same ×6 escape headroom, sized for the patch the SCHEMA accepts rather than for the
 * one-box save a panel usually sends.
 *
 * `StandingInstructionsUpdateSchema` permits up to `STANDING_INSTRUCTIONS_MAX_REPOSITORIES`
 * keys in one request, each a key of up to `STANDING_INSTRUCTIONS_MAX_KEY_LENGTH` and a box
 * of up to `STANDING_INSTRUCTIONS_MAX_LENGTH`, plus the default and resident boxes. Budgeting for
 * a single box and a single key made a bulk write - eleven full repositories is enough - a
 * 413 BEFORE the schema it satisfies was ever consulted, which is the worst kind of refusal:
 * the API says yes and the transport says no, with no way for a caller to tell which limit it
 * hit. Derived from the same three constants for that reason, so raising a cap cannot leave
 * this behind.
 *
 * A ceiling, not an allocation: `bodyLimit` refuses past it while streaming, so an ordinary
 * one-repository save still costs a few hundred bytes.
 */
const STANDING_INSTRUCTIONS_BODY_MAX_BYTES =
  (STANDING_INSTRUCTIONS_MAX_LENGTH + STANDING_INSTRUCTIONS_MAX_KEY_LENGTH) *
    STANDING_INSTRUCTIONS_MAX_REPOSITORIES *
    6 +
  STANDING_INSTRUCTIONS_MAX_LENGTH * 2 * 6 +
  16 * 1024;
/**
 * The same ×6 headroom as a Persona's, and derived from the prompt ceiling rather than
 * copied from it: JSON string escaping can expand a UTF-8 byte several times over, so a
 * limit set to the ceiling itself would reject prompts the schema accepts.
 */
const SESSION_ACTION_BODY_MAX_BYTES = WORKFLOW_LIMITS.sessionActionPromptBytes * 6 + 16 * 1024;
/**
 * One slot's whole state: a default argv plus up to `commandOverrides` paths and argvs.
 *
 * Derived from those bounds rather than chosen, so raising a limit cannot silently leave this
 * behind and turn a legal write into a 413. The `+ 1` is the slot's own default command, which
 * is bounded exactly like an override's argv and is not one of them.
 *
 * The multiplication by `JSON_UTF8_MAX_BYTES_PER_CHAR` is the load-bearing part, and leaving it
 * out is a bug this constant already had: the schema counts CHARACTERS and `bodyLimit` counts
 * BYTES, so a catalog of non-ASCII paths satisfies every Zod ceiling and is still refused before
 * validation ever runs. A 413 is also the worst place to be wrong, because it carries no field
 * and no reason - the operator sees a save that failed and no way to learn which value did it.
 *
 * The per-entry constant covers JSON's own punctuation - the key names, quotes, commas and
 * brackets around each override and each argument - and is deliberately generous, because the
 * schema is the real bound here. This is a cheap pre-parse guard against an absurd body, not a
 * second opinion about what a valid catalog looks like.
 */
/**
 * One attention-inbox Dismiss at its largest: every key a request may carry, each at its longest.
 *
 * Derived from `ATTENTION_DISMISSAL_LIMITS` so a body the schema accepts is never refused here,
 * with `JSON_UTF8_MAX_BYTES_PER_CHAR` because the schema counts characters and `bodyLimit` counts
 * bytes. The 256 per key covers the field names, the integer basis and the punctuation. Its job
 * is the one the schema cannot do under Zod 3: stop an absurd body before every element of it is
 * parsed (GHSA-mrhx-c7xc-m3w5).
 */
const ATTENTION_DISMISSAL_BODY_MAX_BYTES =
  ATTENTION_DISMISSAL_LIMITS.keysPerRequest
    * ((ATTENTION_DISMISSAL_LIMITS.itemIdLength + ATTENTION_DISMISSAL_LIMITS.occurrenceLength)
        * JSON_UTF8_MAX_BYTES_PER_CHAR
      + 256)
  + 1024;
const WORKFLOW_COMMAND_BODY_MAX_BYTES =
  (WORKFLOW_LIMITS.commandOverrides + 1)
    * ((WORKFLOW_LIMITS.checkRepoRoot + WORKFLOW_LIMITS.checkCommandLength)
        * JSON_UTF8_MAX_BYTES_PER_CHAR
      + 512);
/**
 * The ceiling for a body that carries one integer, wherever it appears.
 *
 * Sizing it from a PROMPT or GUIDANCE ceiling like the writes above would let a caller stream
 * ~600 KB at a route whose entire schema is `{ expectedRevision }` - a body limit in name
 * only. A kilobyte is already orders of magnitude more than the largest legal request and
 * leaves room for whitespace, so the cap refuses abuse without ever refusing a real client.
 *
 * Shared across families rather than restated per block, because the number follows from the
 * SCHEMA and not from which catalog the route belongs to: Persona archive, Persona re-import
 * and session-action archive all accept exactly `{ expectedRevision }`. A per-family copy is
 * how one of them ends up with the wrong one.
 */
const REVISION_ONLY_BODY_MAX_BYTES = 1024;
/**
 * The readiness action schemas accept one 200-character request id, plus the override's
 * bounded reason. The multiplier admits JSON's six-byte unicode escape spelling and the
 * fixed allowance covers property names, punctuation, booleans, and whitespace.
 */
const TASK_SOURCE_DELETE_CLOSE_BODY_MAX_BYTES =
  (128 + 2000 + 120 + 120 + 256) * JSON_UTF8_MAX_BYTES_PER_CHAR + 1024;

const WORKFLOW_READINESS_RETRY_BODY_MAX_BYTES = 200 * JSON_UTF8_MAX_BYTES_PER_CHAR + 1024;
const WORKFLOW_READINESS_OVERRIDE_BODY_MAX_BYTES =
  (200 + WORKFLOW_LIMITS.readinessOverrideReason) * JSON_UTF8_MAX_BYTES_PER_CHAR + 1024;
/**
 * An import body is one absolute path, so it is bounded from the PATH ceiling.
 *
 * `PersonaSourcePathSchema` accepts 4096 code units. JSON escaping can spend six bytes on one
 * of them (`\uXXXX`), so the largest legal body is ~24 KB plus its envelope - and this must
 * exceed that or the guard would reject paths the schema accepts. It is still two orders of
 * magnitude tighter than the guidance-shaped ceiling this route used to borrow.
 */
const PERSONA_IMPORT_BODY_MAX_BYTES = 32 * 1024;
/**
 * Direct command evidence carries bounded content plus metadata for every item. Reserve the
 * complete metadata envelope separately for the full accepted command count instead of relying
 * on the aggregate content and locator terms. This deliberately gives the command string
 * overlapping headroom. The fixed 512-byte allowance per item covers the bounded non-string
 * fields, property names, and punctuation.
 */
const WORKFLOW_COMMAND_EVIDENCE_METADATA_MAX_BYTES =
  WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount
  * (
    (
      WORKFLOW_TEXT_EVIDENCE_LIMITS.clientItemIdChars
      + WORKFLOW_TEXT_EVIDENCE_LIMITS.captionChars
      + WORKFLOW_LIMITS.checkCommandLength
    ) * JSON_UTF8_MAX_BYTES_PER_CHAR
    + 512
  );
export const WORKFLOW_EVIDENCE_BODY_MAX_BYTES =
  WORKFLOW_TEXT_EVIDENCE_LIMITS.maxAggregateBytes * JSON_UTF8_MAX_BYTES_PER_CHAR
  + (WORKFLOW_IMAGE_LIMITS.locatorJsonBytes + WORKFLOW_TEXT_EVIDENCE_LIMITS.locatorJsonBytes)
    * JSON_UTF8_MAX_BYTES_PER_CHAR
  + WORKFLOW_EVIDENCE_COVERAGE_LIMITS.aggregateJsonBytes * JSON_UTF8_MAX_BYTES_PER_CHAR
  + WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount * (WORKFLOW_TEXT_EVIDENCE_LIMITS.clientItemIdChars * JSON_UTF8_MAX_BYTES_PER_CHAR + 3)
  + WORKFLOW_COMMAND_EVIDENCE_METADATA_MAX_BYTES
  + 32 * 1024;
export const WORKFLOW_EVIDENCE_COVERAGE_BODY_MAX_BYTES =
  WORKFLOW_EVIDENCE_COVERAGE_LIMITS.aggregateJsonBytes * JSON_UTF8_MAX_BYTES_PER_CHAR
  + 8 * 1024;

/**
 * The same, for a body whose SIZE is part of the contract.
 *
 * `parseBody` above buffers whatever arrives and hands it to Zod. That is right for every
 * authenticated route in this file, where an oversized body is a client defect. It is not right
 * for a route that publishes a byte ceiling to an untrusted caller, because the ceiling has to
 * be measured rather than declared: `Content-Length` is supplied by the caller, is absent
 * altogether on a chunked request, and may simply be a lie. A check against that header refuses
 * only the honest.
 *
 * So this reads the body stream itself and stops the moment the running total passes the limit,
 * without buffering the rest. Returning from inside the `for await` cancels the stream, so a
 * caller streaming gigabytes is disconnected after the first few kilobytes instead of being
 * counted after the fact.
 *
 * 413 for a body over the limit and 400 for one that is malformed or off-schema: they are
 * different failures, and the first is the one whose number a caller can act on.
 */
async function parseBoundedBody<S extends ZodTypeAny>(
  c: Context,
  schema: S,
  maxBytes: number,
): Promise<{ ok: true; data: TypeOf<S> } | { ok: false; res: Response }> {
  const body = c.req.raw.body;
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (body !== null) {
    try {
      for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
        total += chunk.byteLength;
        if (total > maxBytes) {
          return { ok: false, res: c.json({ error: "request body too large" }, 413) };
        }
        chunks.push(chunk);
      }
    } catch {
      // A body that died mid-flight is a malformed request, not a server fault.
      return { ok: false, res: c.json({ error: "could not read the request body" }, 400) };
    }
  }

  const joined = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    joined.set(chunk, at);
    at += chunk.byteLength;
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder().decode(joined));
  } catch {
    return { ok: false, res: c.json({ error: "request body is not JSON" }, 400) };
  }

  const parsed = schema.safeParse(decoded);
  if (!parsed.success) {
    return { ok: false, res: c.json({ error: parsed.error.message }, 400) };
  }
  return { ok: true, data: parsed.data };
}

/** What a refused Foreman write says, on every route that refuses one. */
const FOREMAN_UNINVITED = "Foreman is not invited into this session";
const FOREMAN_COMPOSER_BUSY = "Foreman is waiting while the user composes a reply";
const FOREMAN_SESSION_BLOCKED = "The session is blocked on someone else; Foreman holds until the blocker is cleared";
const FOREMAN_PLAN_SNOOZED = "The session is holding on a plan form the operator snoozed; Foreman holds until it is answered";

interface ForemanWriteRefusal {
  error: string;
  status: 403 | 409;
}

/**
 * The daemon's final Foreman write boundary: may this actor type into this session now?
 *
 * A BACKSTOP, deliberately redundant with the worker's own selection gates. The worker
 * decides what to act on from a `/api/sessions` snapshot, so a stale snapshot, an invite
 * withdrawn mid-pass, or simply a worker built before this rule existed can all produce a
 * request the worker itself would no longer make. Browser composer state is just as
 * time-sensitive, so the worker cannot safely cache that decision either. Those all end
 * at the same place - text
 * in somebody's pane - and that is the failure this whole plan exists to prevent, so the
 * daemon re-asks the question at the boundary it owns rather than trusting the caller to
 * have asked it. The worker never reads SQLite; the daemon always does.
 *
 * Only the actor-marked routes can be gated, and only `"foreman"` is gated on them.
 * `"human"` and `"workflow"` are other writers with their own authorization, and a human
 * typing into their own session is the case this must never touch. Routes carrying no
 * actor marker at all - the note write, the queue-state writes - stay ungated on purpose:
 * they are shared with the dashboard and are bookkeeping downstream of a typing act these
 * gates already refused, so widening their schemas would buy nothing.
 */
/**
 * One row's stack standing, or null when it cannot be computed. It reads the database, and one
 * bad row must not turn a whole merge-queue listing into a 500 - the same fallback the
 * Registry's own copy uses.
 */
function safeStackStanding(row: InspectorPr, sessions: Session[], foreman: ReturnType<typeof getForemanConfig>): ReturnType<typeof readStackStanding> {
  try {
    return readStackStanding(row, sessions, foreman);
  } catch (error) {
    console.error("[routes] could not compute a stack standing:", row.key, error);
    return null;
  }
}

function foremanWriteRefusal(
  registry: Registry,
  activity: ComposerActivityTracker,
  session: Session,
  by: ReviewActor | "workflow" | "session",
  /**
   * The write answers the question on screen (a review decision, a menu row, a form). These
   * are the triage responses a blocked session may still take: they can only answer what
   * the session is asking, so they cannot carry a stale wrap-up or recovery payload.
   */
  structuredAnswer = false,
): ForemanWriteRefusal | null {
  if (by !== "foreman") return null;
  if (session.foremanInvite === null) return { error: FOREMAN_UNINVITED, status: 403 };
  if (registry.voiceHold(session.id)) return { error: "voice-message-pending", status: 409 };
  if (activity.blocksForeman(session.id)) return { error: FOREMAN_COMPOSER_BUSY, status: 409 };
  // The daemon's half of the blocker hold, for a worker that predates it and outlives a
  // daemon restart. Free text from Foreman (wrap-up, recovery, follow-up, queue sends) never
  // reaches a session waiting on someone else, whatever bucket it is in: the route cannot tell
  // a prose triage answer from a stale automated payload, so a blocked session's prose
  // question is left to the operator.
  if (!structuredAnswer && hasBlocker(session)) {
    return { error: FOREMAN_SESSION_BLOCKED, status: 409 };
  }
  // The same daemon half for a plan form the operator snoozed: the session is not amber, so a
  // worker that read it as idle (or predates the hold) could otherwise type free text into an
  // agent stopped on an unapproved plan. A structured answer still only answers what is asked.
  if (!structuredAnswer && heldBySnoozedPlan(session)) {
    return { error: FOREMAN_PLAN_SNOOZED, status: 409 };
  }
  // No structured-answer exemption here: a paused session is the operator's to resume, and
  // Foreman answering its menu would start the very turn the pause is holding back.
  if (session.pause) return { error: PAUSED_SESSION_REASON, status: 409 };
  return null;
}

/**
 * Why a Flag reply or Clear aimed at one blocker must not act on the current one, or null.
 * A caller that names the blocker it saw (its `id`) is refused when a different blocker now
 * stands, so a button left open on blocker A cannot clear blocker B, even one reported in the
 * same millisecond. No current blocker is not a mismatch: the routes treat that as their own
 * no-op or 409.
 */
function staleBlockerRefusal(current: SessionBlocker | null, expectedId: string | undefined): string | null {
  if (expectedId === undefined || !current || current.id === expectedId) return null;
  return "The blocker changed since you last looked; reread it before acting.";
}

/**
 * The blocker and snoozed-plan halves of `foremanWriteRefusal`, asked of the LIVE session at the moment of
 * delivery. Every route reads its session before awaiting the request body, and delivery waits
 * on a write lock after that; a blocker reported meanwhile replaces the registry's session
 * object, so only a fresh read inside the delivery guard sees it.
 */
export function foremanBlockedNow(registry: Registry, sessionId: string, origin: string | undefined): string | null {
  if (origin !== "foreman") return null;
  if (registry.voiceHold(sessionId)) return "voice-message-pending";
  const live = registry.getSession(sessionId);
  if (live && hasBlocker(live)) return FOREMAN_SESSION_BLOCKED;
  // A plan form snoozed after the worker's own checks and the route's: only this live read,
  // inside the delivery, sees it.
  return live && heldBySnoozedPlan(live) ? FOREMAN_PLAN_SNOOZED : null;
}

/**
 * Resolve an item-scoped queue route: the `:id` session must exist, and `:itemId`
 * must belong to ITS queue.
 *
 * Without the ownership half, `:id` was decoration - the item was addressed
 * globally, so `POST /api/sessions/does-not-exist/queue/<real-item>/approve`
 * answered 200. That isn't hypothetical mischief: item ids SURVIVE a re-attach
 * (`reattachQueue` preserves `i.id` while re-keying), so a tab holding a
 * pre-re-attach list - SSE dropped, or backgrounded, so no refresh fired - would
 * click Remove on item X under session A and delete it out of session B's live
 * queue. Membership is the only thing that distinguishes those two, and it is
 * checked at the write because that is the boundary the damage crosses.
 *
 * The queue's own key is the unit of ownership, not `session.id`: the id churns
 * with pid/tty while the note key is the identity the queue is stored under.
 */
function ownedItem(
  registry: Registry,
  queues: QueueManager,
  c: Context,
): { ok: true; item: WorkItem } | { ok: false; res: Response } {
  const session = registry.getSession(c.req.param("id") ?? "");
  if (!session) return { ok: false, res: c.json({ error: "no such session" }, 404) };
  const item = queues.getItem(c.req.param("itemId") ?? "");
  if (!item) return { ok: false, res: c.json({ error: "no such item" }, 404) };
  if (item.noteKey !== noteKeyFor(session)) {
    return { ok: false, res: c.json({ error: "that item is not in this session's queue" }, 404) };
  }
  return { ok: true, item };
}

/**
 * Why this session's permission mode cannot be driven, or null when it can be.
 *
 * The refusal is a CAPABILITY answer, not an agent-id one: a harness may expose a verified
 * footer cycle or a verified native picker, while one declaring neither is refused before
 * any terminal input. Named from `AGENT_IDENTITY` so a fourth harness gets a true sentence
 * instead of inheriting "Claude".
 */
/**
 * Answer an embedded session's pending request: verify against what the caller was shown,
 * then resolve the callback the agent is blocked on.
 *
 * Two refusals with one shape, because a caller cannot act differently on them: the
 * projection said no (the ask moved, a label no longer matches, a form is half-filled), or
 * the driver said no (it no longer holds that request). Either way nothing was delivered
 * and the question is still on the card - which is exactly what a 409 means on the pane
 * path, so the two runtimes read identically to the dashboard, to Foreman and to the MCP
 * tool.
 */
async function answerDriverRequest(
  supervisor: SdkSupervisor | undefined,
  session: Session,
  project: (dialog: Session["paneDialog"]) => DriverAnswer,
  /**
   * Where an answered QUESTION is written down, so the conversation can replay it. Both
   * driver answer routes pass these; see `sdk/answered-question.ts` for why only questions
   * are recorded and why a review is the shape they are recorded as.
   */
  record: { reviews: ReviewManager; by: ReviewActor; requestId: string | undefined; operator: boolean },
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!supervisor) return { ok: false, error: "this build has no session supervisor" };
  // Held rather than re-read below: answering clears the dialog off the session, and the
  // record must describe the ask the caller was actually shown - the same snapshot the
  // projection verified against.
  const asked = session.paneDialog;
  if (asked?.operatorInboxOnly && (!record.operator || record.by !== "human" || !record.requestId))
    return { ok: false, error: "This request needs the operator's answer in the attention inbox" };
  if (asked?.kind === "trust" && record.by !== "human")
    return { ok: false, error: "Project trust requires the operator's decision" };
  const projected = project(asked);
  if (!projected.ok) return projected;
  // Read BEFORE the delivery, because it is when the operator spoke. Taken afterwards it
  // would be a reading of when the agent was already running again - and the conversation
  // places an answer by this stamp, so a few milliseconds the wrong side of the agent's
  // next turn files the decision below the reply it caused.
  const spokeAt = Date.now();
  try {
    await supervisor.answer(session.id, projected.requestId, projected.answer);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  // AFTER the delivery, and never instead of it. The record claims the agent received this
  // answer, so writing it before the driver had taken it would leave the log asserting a
  // decision that a throw above then prevented - the same ordering rule Foreman's approval
  // path follows (`web/lib/foreman.ts`). And a failure to write the record must not turn a
  // delivered answer into a 409: the operator would answer the question again, against a
  // request the agent is no longer blocked on.
  try {
    const answered = answeredQuestion(asked, projected.answer);
    if (answered) {
      record.reviews.record({
        sessionId: session.id,
        kind: "input",
        ...answered,
        resolvedBy: record.by,
        at: spokeAt,
      });
    }
  } catch (err) {
    console.warn(
      `[mission-control] answered ${session.id}'s question but could not record it for the ` +
        `conversation (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  return { ok: true };
}

/**
 * You just answered the ask on this session's screen, so retire Foreman's note about it.
 *
 * Called from the two option routes rather than from inside `answerDriverRequest`, because
 * the staleness has nothing to do with the runtime: a driver request resolved over a
 * callback and a pane menu answered with arrow keys are the same event to the note, and
 * only the routes see both branches. `retireNoteAnsweredByYou` checks the marker, so this
 * is a no-op for every session that has no note or whose note is about something else.
 *
 * The dialog is the snapshot the caller was SHOWN, passed in rather than re-read: answering
 * clears it off the session, and the marker has to be the one Foreman minted from the ask
 * that was on screen. Foreman's own sends are excluded - it writes its own note when its
 * verdict is applied, and crediting them to you would put your name on its decision.
 *
 * CALL THIS ONLY ONCE THE ANSWER HAS REACHED THE CHILD, which is not the same as `ok`. A
 * pane form reports `ok` for two states that delivered nothing: `next-question`, where the
 * ticks stand and the walk moved to the following question - and a form's answers reach the
 * agent only when its Submit tab is confirmed, so nothing has been sent yet - and
 * `unanswered`, where Claude's review tab reported a gap and the walk bounced back to the
 * same question. Both leave the agent blocked on the ask the note names, so retiring there
 * drops a decision that is still owed. That is the failure this function's marker check
 * exists to prevent, arriving through the outcome instead of through the marker.
 *
 * The driver branch needs no such gate: resolving the `canUseTool` callback answers the whole
 * request at once, so it has no partial state to report.
 */
function retireForemanNoteForDialog(
  registry: Registry,
  session: Session,
  dialog: Session["paneDialog"],
  by: ReviewActor,
): void {
  if (by !== "human" || !dialog) return;
  registry.retireNoteAnsweredByYou(session.id, dialogMarker(dialog));
}

function noPermissionModes(session: Session): string | null {
  if (harnessFor(session.agent).permissionModes) return null;
  return `${AGENT_IDENTITY[session.agent].label} has no permission modes`;
}

function noPermissionModeCycle(session: Session): string | null {
  const modes = harnessFor(session.agent).permissionModes;
  if (!modes) return `${AGENT_IDENTITY[session.agent].label} has no permission modes`;
  if (modes.liveControl?.kind === "cycle") return null;
  if (!modes.liveControl) {
    return `${AGENT_IDENTITY[session.agent].label} does not support live terminal permission mode changes`;
  }
  return `${AGENT_IDENTITY[session.agent].label} changes permission modes through its picker`;
}

/** Parse a query-string count into a bounded positive integer, or fall back. */
function boundedLimit(raw: string | undefined, fallback: number, max = fallback): number {
  const n = raw === undefined ? fallback : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), max);
}

/** The short commit an artifact points at, for a durable submission acknowledgement. */
function artifactShortSha(locator: unknown): string | null {
  if (locator && typeof locator === "object" && !Array.isArray(locator)) {
    const sha = (locator as { snapshotSha?: unknown }).snapshotSha;
    if (typeof sha === "string") return sha.slice(0, 12);
  }
  return null;
}

function productIssueSubmitResponse(result: ProductIssueSubmitResult): {
  status: 201 | 502 | 503 | 504;
  body: ProductIssueSubmitResult;
} {
  switch (result.outcome) {
    case "created":
      return { status: 201, body: result };
    case "refused":
      return { status: 502, body: result };
    case "configuration":
      return { status: 503, body: result };
    case "unknown":
      return { status: 504, body: result };
  }
}

/**
 * Map one submission result to an HTTP status and body, for both the MCP and the manual route.
 *
 * The refusals are distinct on purpose: a wrong cwd, a withdrawn member and a late replay are
 * different things for a caller (or an operator) to understand, and collapsing them to one code
 * would turn "you are in the wrong tree" into the same silence as "there is no such member".
 */
function ensembleSubmitResponse(result: EnsembleSubmitResult): { status: 200 | 400 | 404 | 409 | 500 | 503; body: unknown } {
  if (result.ok) {
    return {
      status: 200,
      body: {
        ok: true,
        replayed: result.replayed,
        artifact: {
          id: result.artifact.id,
          kind: result.artifact.kind,
          fingerprint: result.artifact.digest,
          shortSha: artifactShortSha(result.artifact.locator),
        },
      },
    };
  }
  const body = { error: result.detail, code: `ensemble_submit_${result.reason}` };
  switch (result.reason) {
    case "no_engine":
      return { status: 503, body };
    case "no_session":
    case "no_member":
      return { status: 404, body };
    case "capture_failed":
      return { status: 500, body };
    case "wrong_cwd":
    case "member_inactive":
    case "no_attempt":
    case "no_worktree":
    case "run_not_accepting":
    case "already_submitted":
      return { status: 409, body };
    default:
      return { status: 400, body };
  }
}

/**
 * Every service `buildApp` composes, keyed by name. See `resolveRouteDeps` for why names.
 *
 * An absent field is answerable rather than silent: the routes that need it reply 503 instead
 * of constructing a second owner inside a request handler, which would put two writers on one
 * catalog, one library, or one OS child.
 *
 * `registry`, `reviews`, `tasks`, and `queues` are required because no useful subset of the
 * route table exists without them. Everything else is optional so a focused test can supply
 * only the domain it exercises.
 */
export interface RouteDeps {
  registry: Registry;
  /** Seams for the setup task filer (`fileRepoSetupTask`): a fake `gh` and test hooks. */
  repoSetupFiler?: Partial<RepoSetupStartContext["deps"]>;
  reviews: ReviewManager;
  tasks: TaskManager;
  queues: QueueManager;
  /** Optional so tests can build an app without the away poller running. */
  away?: AwayWatcher;
  personas?: PersonaManager;
  workflows?: WorkflowManager;
  sessionTransfers?: SessionTransferCoordinator;
  /**
   * The Recurring Missions service. The schedule routes answer 503 when it is absent rather
   * than constructing a second manager here.
   */
  schedules?: ScheduleService;
  /**
   * Resident profiles and the one resident launch path. The resident routes answer 503 when
   * it is absent rather than constructing a second manager here.
   */
  residents?: ResidentManager;
  residentLoop?: ResidentLoop;
  /** Keeps the system resident (Copilot) running; absent in builds and tests without one. */
  copilot?: CopilotSupervisor;
  /** Copilot's learner record and tip engine (Phase 4); absent in builds and tests without one. */
  copilotMemory?: CopilotMemory;
  ensembles?: EnsembleManager;
  /**
   * The owner of embedded (SDK-runtime) sessions.
   *
   * Its absence is answerable rather than silent: the driver arms below refuse with "this
   * build has no session supervisor", which nothing can reach anyway, since without one no
   * embedded session can exist.
   */
  sdkSessions?: SdkSupervisor;
  /** Recovery diffs for ended managed episodes. Restore answers 503 when it is absent. */
  recovery?: RecoveryDiffWorker;
  /** Guarded checkout return for ended managed episodes. Retry answers 503 when it is absent. */
  managedReturns?: ManagedReturnCoordinator;
  /** Private desktop authorization; defaults to the owning utility-process channel. */
  authorizeSessionControl?: AuthorizeSessionControl;
  authorizeSessionSettings?: AuthorizeSessionSettings;
  authorizeWorkflowDecision?: AuthorizeWorkflowDecision;
  /**
   * How a handed-off session's terminal home is opened. Injected so the handoff route is
   * testable on a machine with no tmux - the `HomeDeps` seam, one level up.
   */
  handoffDeps?: HandoffDeps;
  /** The selected terminal launcher. Injected so route tests never open a real window. */
  launchSessionTerminal?: typeof launchTerminal;
  sessionActions?: SessionActionManager;
  /** Durable editable outbox. */
  pendingTurns?: PendingTurnManager;
  /**
   * How the pane-answering routes reach a terminal. The `HandoffDeps` seam above, for the
   * two routes that drive a menu with bare keystrokes.
   *
   * Injected for one reason the default cannot serve: a pane form reports `ok` on states that
   * delivered nothing (`formDelivered`), and whether those retire the operator's Foreman note
   * is a property of THIS wiring, not of the predicate. Reaching it needs a screen that
   * advances mid-walk, which no real tmux on a test machine will produce on demand - so
   * without a seam the only coverage possible is of the predicate in isolation, and a
   * regression in the gating here would ship undetected. Production passes nothing and gets
   * `defaultPaneDeps`.
   */
  paneDeps?: PaneDeps;
  /**
   * The Keep Awake owner. The keep-awake routes answer 503 when it is absent rather
   * than constructing a second owner here - the manager owns exactly one OS child, and a
   * route-built twin would be a second claimant on host power state.
   */
  keepAwake?: KeepAwakeManager;
  /**
   * The one owner of pausing (`src/server/pause/manager.ts`). Absent, the pause routes answer
   * 503 rather than building a second owner of the same frozen processes.
   */
  pauses?: PauseManager;
  /**
   * The archive library owner. Absent means the archive routes answer 503 rather than
   * constructing a manager here. A route-built twin would be a second owner of one filesystem
   * library and one reconciler - two background walks over the same directory, two writers of
   * the same derived rows.
   */
  archives?: ArchiveManager;
  /**
   * The Global Command catalog owner. Absent means the catalog routes answer 503 and the
   * legacy config route projects an empty command list. A route-built twin would be a second
   * writer of one catalog and a second emitter on one live stream.
   */
  workflowCommands?: WorkflowCommandManager;
  /** The daemon's singleton native allocator. Manual-session routes return 503 without it. */
  worktrees?: WorktreeManager;
  /** Singleton projection/action owner for Settings > Worktrees. */
  worktreeOperations?: WorktreeOperationsService;
  /** Automatic worktree cleanup. Its status and actions answer 503 without it. */
  worktreeSweep?: WorktreeSweep;
  ordinaryCleanup?: OrdinaryCleanup;
  /** Snapshot-bound direct cleanup for the Attention Inbox. */
  worktreeInboxCleanup?: WorktreeInboxCleanup;
  /** Read-only Q&A inspector for flagged worktrees in the Attention Inbox. */
  worktreeCleanupQa?: WorktreeCleanupQaService;
  /** Daemon-owned model discovery/cache service. */
  modelCatalogs?: HarnessModelCatalogService;
  /** Daemon-owned public issue writer. */
  productIssues?: ProductIssueService;
  /**
   * The line-comment owner. Absent means these routes answer 503 rather than constructing a
   * manager here. A route-built twin would be a second subscriber on `session_remove` and a
   * second emitter on one live stream - two teardown paths for state whose whole contract is
   * that it has exactly three.
   */
  fileComments?: FileCommentManager;
  /** The walkthrough. Absent for the same reason `fileComments` is; its routes answer 503. */
  fileCommentWalkthrough?: FileCommentWalkthrough;
  /**
   * The owner of the `reports` table. Absent means the report routes answer 503 rather than
   * constructing a second writer of the table and a second emitter of `report_upsert`.
   */
  reports?: ReportManager;
  /**
   * The owner of `voice_replies` and `reply_mutes` (`voice-inbox-replies`). Absent means the
   * Replies routes answer 503 and nothing is staged, rather than a second writer of either table.
   */
  replies?: ReplyManager;
  /** The daemon's singleton snapshot/restore owner. Its loopback routes return 503 without it. */
  settingsBackups?: SettingsBackupService;
  /** The daemon's full-database backup owner. Its routes return 503 without it. */
  databaseBackups?: DatabaseBackupService;
  /** The storage aggregate behind Settings > Storage. `GET /api/storage` returns 503 without it. */
  storageHealth?: StorageHealthService;
  /**
   * The state directory's measurer. Measure now and the pool-cache plan return 503 without it.
   */
  storageUsage?: StorageUsageMonitor;
  /** Read-only setup probe seams. */
  setupDeps?: SetupDeps;
  /** Visible-terminal setup execution seams. Browser input never enters these values. */
  setupInstallDeps?: SetupInstallRouteDeps;
  /**
   * The terminal registries Focus drives, for tests that need to watch what a raise DID
   * without spawning a real terminal on the machine running them.
   *
   * Default is `configuredTerminalDeps`, so the daemon is unaffected. A test that overrides
   * this should spread that default rather than build one from scratch, keeping the
   * production `focusEmulator` - the point of a test at this level is that the stored
   * preference is read through the real composition.
   */
  focusTerminals?: TerminalDeps;
  /**
   * The emulator macOS hands a shell to, which terminal pickers start on. Injected so a route
   * test does not read the machine's own LaunchServices preferences.
   */
  systemDefaultTerminal?: () => Promise<EmulatorId | null>;
  /**
   * The voice model step (contract E). Defaults to the daemon's: the saved and environment
   * decision-model keys, both providers and the `voice-routing` job. Injected so a route test
   * routes an ambiguous sentence without reaching a provider or spawning a model.
   */
  voiceDecider?: VoiceDecider;
  /** Work streams manager (Phase 1); mounts `/api/work-streams/*` behind `work-streams`. */
  workStreams?: WorkStreamManager;
  /** Generic daemon system alerts service; mounts `/api/system-notifications/*` behind `system-notifications`. */
  systemNotifications?: SystemNotificationService;
}

/**
 * Every dependency name, and the ONE runtime representation of them.
 *
 * An interface vanishes at runtime, so validating a supplied object against `RouteDeps`
 * needs a value. This is that value, and it is pinned to the interface in BOTH directions at
 * compile time: the `satisfies` clause rejects a name that is not a dependency, and
 * `RouteDepNamesAreComplete` below rejects a dependency that is not named here. Neither list
 * can drift from the interface without failing `npm run typecheck` at this line.
 */
export const ROUTE_DEP_NAMES = [
  "registry",
  "reviews",
  "tasks",
  "queues",
  "away",
  "personas",
  "workflows",
  "sessionTransfers",
  "schedules",
  "residents",
  "residentLoop",
  "copilot",
  "copilotMemory",
  "ensembles",
  "sdkSessions",
  "recovery",
  "managedReturns",
  "authorizeSessionControl",
  "authorizeSessionSettings",
  "authorizeWorkflowDecision",
  "handoffDeps",
  "launchSessionTerminal",
  "sessionActions",
  "pendingTurns",
  "paneDeps",
  "keepAwake",
  "pauses",
  "archives",
  "workflowCommands",
  "worktrees",
  "worktreeOperations",
  "worktreeSweep",
  "ordinaryCleanup",
  "worktreeInboxCleanup",
  "worktreeCleanupQa",
  "modelCatalogs",
  "productIssues",
  "fileComments",
  "fileCommentWalkthrough",
  "reports",
  "replies",
  "settingsBackups",
  "databaseBackups",
  "storageHealth",
  "storageUsage",
  "setupDeps",
  "setupInstallDeps",
  "focusTerminals",
  "systemDefaultTerminal",
  "voiceDecider",
  "repoSetupFiler",
  "workStreams",
  "systemNotifications",
] as const satisfies readonly (keyof RouteDeps)[];

export type RouteDepName = (typeof ROUTE_DEP_NAMES)[number];

/**
 * Compile-time proof that `ROUTE_DEP_NAMES` names every key of `RouteDeps`.
 *
 * The `satisfies` clause above already rejects a name that is not a dependency. This rejects
 * the other direction: a field added to the interface and never added to the list fails to
 * typecheck right here, with the missing name printed in the error, rather than being
 * silently accepted by the validator as an unknown key.
 */
export type RouteDepNamesAreComplete =
  Exclude<keyof RouteDeps, RouteDepName> extends never
    ? true
    : ["route dependency missing from ROUTE_DEP_NAMES", Exclude<keyof RouteDeps, RouteDepName>];

/** @see RouteDepNamesAreComplete */
export const ROUTE_DEP_NAMES_ARE_COMPLETE: RouteDepNamesAreComplete = true;

/** The keys a caller must supply, read off the interface rather than restated. */
type RequiredKeys<T> = {
  [K in keyof T]-?: Record<never, never> extends Pick<T, K> ? never : K;
}[keyof T];

/** Which dependencies `RouteDeps` declares non-optional. Derived, never asserted. */
export type RequiredRouteDep = RequiredKeys<RouteDeps>;

/**
 * The dependencies with no meaningful default: no useful subset of the routes exists without
 * them.
 *
 * Pinned to the interface in both directions, like the name list. The `satisfies` clause
 * rejects an entry that `RouteDeps` declares optional, and `RequiredRouteDepsAreComplete`
 * rejects a field made required in the interface and never added here. Without the second
 * check the validator would happily accept a construction missing a dependency that the type
 * says is mandatory, which is the drift a reviewer would otherwise have to catch by reading.
 */
export const REQUIRED_ROUTE_DEPS = [
  "registry",
  "reviews",
  "tasks",
  "queues",
] as const satisfies readonly RequiredRouteDep[];

/** @see REQUIRED_ROUTE_DEPS */
export type RequiredRouteDepsAreComplete =
  Exclude<RequiredRouteDep, (typeof REQUIRED_ROUTE_DEPS)[number]> extends never
    ? true
    : [
        "required route dependency missing from REQUIRED_ROUTE_DEPS",
        Exclude<RequiredRouteDep, (typeof REQUIRED_ROUTE_DEPS)[number]>,
      ];

/** @see REQUIRED_ROUTE_DEPS */
export const REQUIRED_ROUTE_DEPS_ARE_COMPLETE: RequiredRouteDepsAreComplete = true;

const ROUTE_DEP_NAME_SET = new Set<string>(ROUTE_DEP_NAMES);

/**
 * The own property names a pristine `Object.prototype` carries, fixed by the language spec.
 *
 * Hardcoded rather than snapshotted at module load. A snapshot would be taken from whatever
 * `Object.prototype` already looked like, so anything that polluted it before this module was
 * imported would be baked into the baseline and never reported - which is precisely the case
 * worth catching. These twelve are the whole of it, and they are all non-enumerable, so an
 * ordinary object literal contributes nothing outside this set.
 */
const PRISTINE_OBJECT_PROTOTYPE_KEYS: ReadonlySet<string> = new Set([
  "constructor",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "toString",
  "valueOf",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
  "__proto__",
]);

/** Levenshtein distance, bounded by the short names it runs over, for "did you mean". */
function nameDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row: number[] = [i];
    for (let j = 1; j <= b.length; j++) {
      const substitution = (prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      row.push(Math.min((prev[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, substitution));
    }
    prev = row;
  }
  return prev[b.length] ?? 0;
}

/**
 * Whether a name is close enough to a dependency to be worth refusing.
 *
 * An exact name, or one near enough that `suggestRouteDep` would name it. Everything else is
 * somebody else's property and none of this seam's business.
 */
function dependencyShaped(name: string): boolean {
  return ROUTE_DEP_NAME_SET.has(name) || suggestRouteDep(name) !== "";
}

function suggestRouteDep(name: string): string {
  let best: string | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  const lowered = name.toLowerCase();
  for (const known of ROUTE_DEP_NAMES) {
    const score = nameDistance(lowered, known.toLowerCase());
    if (score < bestScore) {
      bestScore = score;
      best = known;
    }
  }
  // A wholly unrelated word should not be dressed up as a typo. Half the name has to match.
  return best && bestScore <= Math.max(2, Math.floor(name.length / 2))
    ? ` (did you mean "${best}"?)`
    : "";
}

/**
 * Validate and normalize the one named object `buildApp` accepts.
 *
 * There is no positional form. There was one, taking 27 arguments, and it is gone rather
 * than deprecated: a positional list
 * assigns by index with no identity check, so an argument skipped or inserted in the middle
 * binds a perfectly valid service to a DIFFERENT route domain and constructs successfully. The
 * wrong domain then answers 503 much later, nowhere near the mistake. A name cannot do that,
 * and a misspelled name is refused here, by name.
 *
 * Exported so the composition contract test can assert the validation directly, rather than
 * inferring it from which routes happen to answer.
 */
export function resolveRouteDeps(deps: RouteDeps): RouteDeps {
  if (typeof deps !== "object" || deps === null) {
    throw new TypeError(
      `buildApp: expected a named RouteDeps object, received ${deps === null ? "null" : typeof deps}.`,
    );
  }
  // A PLAIN object, because the typo check can only report names it can see. A field carried
  // on a prototype is readable through `fields[key]` but appears in no own-key listing, so a
  // class instance with `keepAwke` on its prototype would pass validation silently and leave
  // `/api/keep-awake` answering 503 at request time - the deferred failure this seam exists
  // to abolish. Refusing the shape outright is cheaper and more honest than walking an
  // arbitrary prototype chain, and every real caller composes a literal anyway.
  const prototype: unknown = Object.getPrototypeOf(deps);
  if (prototype !== Object.prototype && prototype !== null) {
    const constructorName = (deps as { constructor?: { name?: unknown } }).constructor?.name;
    // `Object.create({ ... })` reports a constructor of `Object` while still carrying an
    // extra link in the chain, so the name alone would describe it misleadingly.
    const described =
      typeof constructorName === "string" && constructorName && constructorName !== "Object"
        ? `an instance of ${constructorName}`
        : "an object with a non-standard prototype chain";
    throw new TypeError(
      `buildApp: expected a plain RouteDeps object, received ${described}. ` +
        `Dependency names are checked against the object's own keys, so a field inherited ` +
        `from a prototype could be neither seen nor reported.`,
    );
  }
  const fields = deps as unknown as Record<string, unknown>;
  // Names reaching this object through its prototype rather than as own fields.
  //
  // Requiring a plain object bounds the chain to `Object.prototype` but does not empty it. A
  // name installed there is readable through `fields[key]` yet appears in no OWN-key listing,
  // and `Object.hasOwn` will not copy it, so it would be neither reported nor honoured. Every
  // name on the chain is compared against the pristine set instead, so enumerability is
  // irrelevant: an installed name is caught whether it was assigned or defined.
  //
  // A name that DOES match a dependency is refused for the same reason rather than adopted:
  // a polluted prototype is indistinguishable from a supplied field, and silently declining
  // to honour one would be its own quiet miswiring.
  //
  // Only DEPENDENCY-SHAPED names are refused, though. A library or polyfill that adds
  // `Object.prototype.foo` has not tried to supply a route dependency, and refusing every
  // construction over it would take the daemon down for a reason that has nothing to do with
  // `RouteDeps` - while reporting `foo` as a route dependency name, which it is not.
  const inheritedKeys: string[] = [];
  for (
    let proto: object | null = Object.getPrototypeOf(deps) as object | null;
    proto !== null;
    proto = Object.getPrototypeOf(proto) as object | null
  ) {
    // `Reflect.ownKeys`, not `for...in`: `for...in` yields only ENUMERABLE inherited names,
    // so a `keepAwke` installed with `Object.defineProperty(..., { enumerable: false })`
    // stayed invisible and reachable exactly like the enumerable case.
    for (const key of Reflect.ownKeys(proto)) {
      if (typeof key === "string" && PRISTINE_OBJECT_PROTOTYPE_KEYS.has(key)) continue;
      const name = typeof key === "string" ? key : String(key);
      if (!dependencyShaped(name)) continue;
      if (!inheritedKeys.includes(name)) inheritedKeys.push(name);
    }
  }
  if (inheritedKeys.length > 0) {
    const shown = inheritedKeys.slice(0, 5);
    const listed = shown.map((key) => `"${key}"${suggestRouteDep(key)}`).join(", ");
    const rest =
      inheritedKeys.length > shown.length ? ` and ${inheritedKeys.length - shown.length} more` : "";
    throw new TypeError(
      `buildApp: route dependency ${inheritedKeys.length === 1 ? "name" : "names"} ${listed}${rest} ` +
        `reached this object through its prototype rather than as own fields. A polluted ` +
        `prototype cannot be told apart from a supplied dependency, so it is refused here ` +
        `rather than ignored and left to surface as an unavailable route.`,
    );
  }
  // `Reflect.ownKeys` rather than `Object.keys`: a non-enumerable own property is still a
  // name the caller supplied, and a misspelling hidden on one has to be reported rather than
  // skipped. Symbols can never be a dependency name, so they are reported as unknown too.
  const unknownKeys = Reflect.ownKeys(fields)
    .filter((key) => typeof key !== "string" || !ROUTE_DEP_NAME_SET.has(key))
    .map((key) => (typeof key === "string" ? key : String(key)));
  if (unknownKeys.length > 0) {
    // Bounded: an unreadable error is barely better than a silent one.
    const shown = unknownKeys.slice(0, 5);
    const listed = shown.map((key) => `"${key}"${suggestRouteDep(key)}`).join(", ");
    const rest =
      unknownKeys.length > shown.length ? ` and ${unknownKeys.length - shown.length} more` : "";
    throw new TypeError(
      `buildApp: unknown route ${unknownKeys.length === 1 ? "dependency" : "dependencies"} ` +
        `${listed}${rest}. Known dependencies: ${ROUTE_DEP_NAMES.join(", ")}.`,
    );
  }
  const named: Record<string, unknown> = {};
  for (const key of ROUTE_DEP_NAMES) {
    // Own properties only, read exactly once: an accessor must not be able to answer one
    // thing to the presence check and another to the assignment.
    if (!Object.hasOwn(fields, key)) continue;
    const value = fields[key];
    if (value !== undefined) named[key] = value;
  }
  const missing = REQUIRED_ROUTE_DEPS.filter((key) => named[key] === undefined);
  if (missing.length > 0) {
    throw new TypeError(
      `buildApp: missing required route ${missing.length === 1 ? "dependency" : "dependencies"} ` +
        `${missing.map((key) => `"${key}"`).join(", ")}.`,
    );
  }
  return named as unknown as RouteDeps;
}

/**
 * Compose the HTTP surface from one named dependency object.
 *
 * Named only. See `resolveRouteDeps` for why the 27-argument positional form was removed
 * rather than kept for compatibility.
 */
/**
 * The answer for a route that needed a workspace scan and could not get one: the walk timed
 * out or is refused over one still stuck (a stalled mount), and no earlier scan of these
 * directories is held to answer from. 503 with the reason, rather than a bare 500 - the
 * operator's fix is to remove the stalled directory in Settings, which still opens. Any other
 * error is not this and is rethrown.
 */
/**
 * Tell every window the indexed directories changed, after a save that already succeeded.
 *
 * Never throws: the write is persisted, and a failure here must not be reported to the caller
 * as a failed save. If the new identity cannot be computed, windows are told it is unknown -
 * which still makes them drop their lists, the point of the event - and the cause is logged.
 */
function announceRepoIndexChanged(registry: Registry): void {
  let identity: string;
  try {
    identity = repoIndexIdentity();
  } catch (error) {
    console.warn(
      `[repos] saved the repository index but could not compute its identity; telling windows it is unknown: ${error instanceof Error ? error.message : String(error)}`,
    );
    identity = REPO_INDEX_IDENTITY_UNKNOWN;
  }
  try {
    registry.emitRepoIndexChanged(identity);
  } catch (error) {
    console.warn(
      `[repos] saved the repository index but could not announce it to open windows: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** A config route's answer to an owner that refused a new broad allowlist entry; rethrows anything else. */
function broadEntryAnswer(c: Context, error: unknown): Response {
  if (error instanceof BroadAllowlistEntryError) return c.json({ error: error.message }, 400);
  throw error;
}

function scanUnavailableAnswer(c: Context, error: unknown): Response {
  if (!isScanUnavailable(error)) throw error;
  return c.json({ error: `workspace scan unavailable: ${error.message}` }, 503);
}

export function buildApp(deps: RouteDeps, ...extra: never[]): Hono {
  // JavaScript would discard these in silence. The count is named because it is what locates
  // the mistake for the caller.
  if (extra.length > 0) {
    throw new TypeError(
      `buildApp: received ${extra.length + 1} arguments. Route dependencies are supplied as ` +
        `ONE named RouteDeps object; every argument after the first would be discarded, ` +
        `so a positional list is refused here rather than composing an app that silently ` +
        `dropped most of what it was given.`,
    );
  }
  const {
    registry,
    reviews,
    tasks,
    queues,
    recovery,
    managedReturns,
    away,
    personas,
    workflows,
    schedules,
    residents,
    residentLoop,
    ensembles,
    sdkSessions,
    authorizeSessionControl,
    authorizeSessionSettings,
    authorizeWorkflowDecision = workflowDecisionAuthorization(),
    handoffDeps,
    launchSessionTerminal,
    sessionActions,
    pendingTurns,
    paneDeps,
    keepAwake,
    pauses,
    archives,
    workflowCommands,
    worktrees,
    worktreeOperations,
    worktreeSweep,
    ordinaryCleanup,
    worktreeInboxCleanup,
    worktreeCleanupQa,
    modelCatalogs,
    productIssues,
    fileComments,
    fileCommentWalkthrough,
    reports,
    replies,
    settingsBackups,
    databaseBackups,
    storageHealth,
    storageUsage,
    setupDeps,
    setupInstallDeps,
    focusTerminals,
    systemDefaultTerminal,
    voiceDecider,
    workStreams,
    systemNotifications,
  } = resolveRouteDeps(deps);
  const app = new Hono();
  const composerActivity = new ComposerActivityTracker();
  const setupSnapshots = createSetupSnapshotTracker(randomUUID);
  /** The Setup probe round in flight, keyed by its resolved flag stamp so a read after a flag toggle never joins a stale round. */
  let setupRound: { flagsKey: string; promise: Promise<SetupChecksView> } | null = null;
  // Bound to THIS daemon's stored per-multiplexer terminal preference, which is what makes
  // the terminal a raised multiplexer session opens the one the operator picked. The
  // mechanism defaults are Automatic on their own - see `automaticFocusEmulator` - so every
  // production entry point that can raise a window composes them here, in the layer that is
  // allowed to read settings.
  const terminalLauncher: typeof launchTerminal = launchSessionTerminal
    ?? ((backend, spec) => launchTerminal(backend, spec, configuredTerminalTargetDeps));
  const panes = paneDeps ?? defaultPaneDeps;
  // A successful exited-session resume keeps its claim for the life of this lingering
  // session id. Otherwise a double-click before `session_remove` can start two agents on
  // the same conversation. A confirmed failure releases it for retry.
  const agentResumeClaims = new Set<string>();
  // A claim must live exactly as long as the lingering session id it guards. Released
  // earlier - on a timer, or when the launch returns - it stops covering the window it
  // exists for; never released, it is an unbounded leak on a daemon that resumes many
  // exited sessions.
  //
  // `session_remove` is that boundary, and it is SUBSCRIBED rather than inferred. Deriving
  // it by asking whether the registry still holds the id looks equivalent and is not: a
  // session id is derived from the tty, so a new agent on the same tty brings the same id
  // back, and a claim pruned only on absence would be inherited by that new session and
  // refuse its first resume forever. The event fires at the moment of removal, before any
  // reuse can happen.
  //
  // Guarded because `buildApp` is constructed with hand-built registry stubs across ~20
  // route tests, the same accommodation several parameters above already document. The
  // daemon always passes a real Registry.
  registry.subscribe?.((e) => {
    if (e.type === "session_remove") agentResumeClaims.delete(e.id);
  });
  // A resident's proposed changes to its own standing instructions. Built from the managers
  // already here: the review it opens is an ordinary review, and the human's answer to it is
  // applied by the resolve route below, inside the transaction that records the answer.
  // Guarded because route tests build the app with a null or stub `reviews`, as the
  // `registry.subscribe?.` call above documents for the registry.
  const residentInstructions = personas && reviews
    ? new ResidentInstructionChanges({
      registry,
      reviews,
      persona: (id) => personas.store.getPersona(id),
      writePersonaGuidance: (id, expectedRevision, guidance, at) =>
        personas.writeGuidance(id, expectedRevision, guidance, at),
      // `announce` runs the catalog's post-write effects, the workflow summary refresh included.
      publishPersona: (persona) => personas.announce(persona),
    })
    : null;
  // A resident whose proposal call timed out learns what the answer applied in the continuation.
  if (residentInstructions) {
    reviews?.addContinuationAddendum?.((review) => residentInstructions.continuationNote(review.id));
  }
  // A filed plan form's answer names the managed plan and revision it approved or did not.
  reviews?.addContinuationAddendum?.(filedPlanIdentityNote);
  // A session's carded workflow library writes (docs/plans/mcp-workflow-authoring/, Phase 4): the
  // card is an ordinary review the daemon words itself, and a person's answer to it is applied by
  // the resolve route below, inside the transaction that records the answer. Guarded like
  // `residentInstructions` above: route tests pass a null or stub `reviews`.
  const authoringProposals = reviews && typeof reviews.onAgentWithdrawal === "function"
    ? new AuthoringProposals({
      registry,
      reviews,
      workflows: () => workflows ?? null,
      personas: () => personas ?? null,
      sessionActions: () => sessionActions ?? null,
    })
    : null;
  // The requester learns what its approved, declined or stale request did in the answer message.
  if (authoringProposals) {
    reviews?.addContinuationAddendum?.((review) => authoringProposals.continuationNote(review.id));
  }

  // The daemon binds to loopback, but that alone doesn't stop a web page the user
  // visits from reaching here via DNS-rebinding (the browser sends the *attacker's*
  // Host but the rebound request still hits 127.0.0.1). Writes would be RCE; reads
  // leak task prompts, repo paths, and transcripts. Require a loopback Host on every
  // data endpoint - the same-origin UI and Vite's changeOrigin proxy both qualify,
  // but a rebound cross-site request can't forge it.
  const requireLoopback: MiddlewareHandler = async (c, next) => {
    if (!hostIsLoopback(c.req.header("host"))) return c.json({ error: "forbidden" }, 403);
    await next();
  };
  app.use("/api/*", requireLoopback);
  app.use("/events", requireLoopback);
  // Copilot may call only its own Mission MCP tools (C2), whatever route a tool reaches. Before
  // every route, so no handler runs for a refused call.
  app.use("*", copilotToolGate(registry));

  // Headless mode (FR-05): every `/dispatch/*` route, gated by the `headless-mode` flag.
  registerHomeDispatchRoutes(app, deps, requireLoopback, {
    check: (data) => checkDispatch(data),
    create: (data) => createTaskFromDispatch(data, undefined, undefined, true),
  });
  // Headless setup for the desktop app: one readiness read and the setup actions, gated by the same flag.
  registerHeadlessSetupRoutes(app);
  registerBackgroundServiceRoutes(app);

  app.use("/api/*", primaryActionTelemetry());
  app.use("/mcp/*", primaryActionTelemetry());

  // The ai-conductor integration is hidden (`shared/conductor-integration.ts`). While it is,
  // nothing here may reach the engine: no probe, registration, installer, control verb,
  // console, run-detail read, plugin push, or Engineer host callback. The two reads a live
  // surface polls answer "nothing is observed" instead of an error - the Dispatch form and the
  // Runs page ask for the observed repositories, and the Foreman worker asks for halts - so
  // neither logs a failure every cycle for a feature nobody can see.
  const conductorHidden: MiddlewareHandler = async (c, next) => {
    if (conductorIntegrationEnabled()) return next();
    if (c.req.method === "GET" && c.req.path === "/api/pipelines/repos") {
      return c.json({ repos: [], launchRuntime: getPipelinesConfig().launchRuntime });
    }
    if (c.req.method === "GET" && c.req.path === "/api/pipelines/foreman") {
      return c.json({ enabled: false, items: [] } satisfies PipelineForemanView);
    }
    return c.json({ error: CONDUCTOR_UNAVAILABLE_DETAIL }, 404);
  };
  app.use("/api/pipelines/*", conductorHidden);
  app.use("/ingest/conductor", conductorHidden);
  app.use("/mcp/pipelines/*", conductorHidden);

  // The desktop app's window says it followed a link from `mctl open` (`home-dispatch/open-acks.ts`).
  app.post("/api/open-ack", openAckPostHandler);

  // Whether this daemon can ask the desktop shell to confirm a workflow decision. Only a daemon the
  // app started has that private channel, so a background-service daemon cannot. One answer for the
  // refusal on the resolve route and for the dashboard, which reads it here to say so before the
  // operator submits instead of after the daemon refuses.
  const workflowDecisionChannel = !!deps.authorizeWorkflowDecision || !!process.parentPort;

  app.get("/api/health", (c) =>
    c.json({
      ok: true,
      service: "mission-control",
      liveRun: liveRun.state,
      version: SERVICE_VERSION,
      pid: process.pid,
      capabilities: advertisedDaemonCapabilities({ headlessMode: featureEnabled(HEADLESS_MODE_FLAG_ID) }),
      workflowDecisionChannel,
    }),
  );

  // --- public product issue preflight/preview for the future dashboard form ---
  app.get("/api/product-issues/preflight", async (c) => {
    if (!productIssues) {
      return c.json({
        ready: false,
        target: null,
        attachments: { enabled: false, reason: "Product issue service unavailable" },
        problems: [{ code: "invalid-target", message: "Product issue service unavailable" }],
      }, 503);
    }
    return c.json(await productIssues.preflight());
  });

  app.post(
    "/api/product-issues/preview",
    bodyLimit({
      maxSize: PRODUCT_ISSUE_LIMITS.requestJsonBytes,
      onError: (c) => c.json({ error: "Product issue request is too large" }, 413),
    }),
    async (c) => {
      if (!productIssues) {
        return c.json({
          outcome: "configuration",
          message: "Product issue service unavailable",
          retrySafe: true,
        } as const, 503);
      }
      const parsed = await parseBody(c, ProductIssuePreviewRequestSchema);
      if (!parsed.ok) return parsed.res;
      const result = productIssues.preview("dashboard", parsed.data);
      if (result.outcome === "preview") return c.json(result);
      return c.json(result, result.outcome === "configuration" ? 503 : 409);
    },
  );


  /**
   * Mint the short-lived grant that the dashboard's one Report action immediately spends.
   * Kept apart from preview so reading or editing never creates publishing authority.
   */
  app.post(
    "/api/product-issues/confirm",
    bodyLimit({
      maxSize: PRODUCT_ISSUE_LIMITS.requestJsonBytes,
      onError: (c) => c.json({ error: "Product issue request is too large" }, 413),
    }),
    async (c) => {
      if (!productIssues) {
        return c.json({
          outcome: "configuration",
          message: "Product issue service unavailable",
          retrySafe: true,
        } as const, 503);
      }
      const parsed = await parseBody(c, ProductIssueConfirmRequestSchema);
      if (!parsed.ok) return parsed.res;
      const result = await productIssues.confirm("dashboard", parsed.data);
      if (result.outcome === "confirmation") return c.json(result);
      return c.json(
        result,
        result.outcome === "configuration" ? 503 : result.outcome === "unknown" ? 504 : 409,
      );
    },
  );

  /**
   * The dashboard's public mutation, bound to the confirmation the browser rendered.
   *
   * Phase 1 held this route back on purpose: "preview then submit" alone would let anything
   * that can reach the daemon publish without first obtaining the exact rendered derivation.
   * `confirmationToken` is the single-use grant minted by `/api/product-issues/confirm` -
   * unguessable, so it cannot be computed from the draft; short-lived, so an old approval
   * cannot be held and spent later; and retired once a submission using it reaches a terminal
   * outcome, so a publish cannot be replayed. The service additionally refuses if its own
   * re-derivation has moved since the grant was minted, which is what stops a configuration
   * change between reading and pressing from publishing unseen content.
   *
   * Everything that can steer GitHub - target, labels, source, environment, body - is still
   * derived by the service and never accepted from here.
   */
  app.post(
    "/api/product-issues",
    bodyLimit({
      maxSize: PRODUCT_ISSUE_LIMITS.requestJsonBytes,
      onError: (c) => c.json({ error: "Product issue request is too large" }, 413),
    }),
    async (c) => {
      if (!productIssues) {
        return c.json({
          outcome: "configuration",
          message: "Product issue service unavailable",
          retrySafe: true,
        } as const, 503);
      }
      const parsed = await parseBody(c, ProductIssueDashboardSubmitRequestSchema);
      if (!parsed.ok) return parsed.res;
      const { confirmationToken, ...request } = parsed.data;
      const response = productIssueSubmitResponse(
        await productIssues.submit("dashboard", request, { token: confirmationToken }),
      );
      return c.json(response.body, response.status);
    },
  );

  app.post("/api/worktrees/manual/acquire", async (c) => {
    if (!worktrees) return c.json({ error: "native worktree manager unavailable" }, 503);
    const parsed = await parseBody(c, ManualWorktreeAcquireSchema);
    if (!parsed.ok) return parsed.res;
    const head = await runCommand(
      "git",
      ["-C", parsed.data.repositoryPath, "rev-parse", "--verify", "HEAD^{commit}"],
      { timeoutMs: 15_000 },
    );
    const baseSha = head.stdout.trim();
    if (head.code !== 0 || head.outcomeUnknown || !/^[0-9a-f]{40}$/.test(baseSha)) {
      return c.json({ error: "repository HEAD could not be resolved to an exact commit" }, 400);
    }
    const ownerKey = `${randomUUID()}${parsed.data.label ? `:${parsed.data.label}` : ""}`;
    const owner = { kind: "manual", key: ownerKey } as const;
    // A claim may run far longer than one HTTP request, and a caller that gave up would leave
    // the lease granted to nobody. So a pool with a claim is acquired in the background and
    // polled for. A pool without one answers synchronously, exactly as before, which keeps an
    // older `make session` working against this daemon.
    if (worktrees.poolClaim(parsed.data.repositoryPath)) {
      const requestId = worktrees.manualRequests.start({
        repositoryPath: parsed.data.repositoryPath,
        baseSha,
        owner,
      });
      return c.json({ requestId, baseSha }, 202);
    }
    const acquired = await worktrees.acquire({
      repositoryPath: parsed.data.repositoryPath,
      baseSha,
      owner,
    });
    if (acquired.outcome === "acquired") {
      return c.json({
        path: acquired.lease.path,
        leaseId: acquired.lease.leaseId,
        baseSha: acquired.lease.baseSha,
      }, 201);
    }
    return c.json(
      { error: acquired.reason, outcome: acquired.outcome },
      acquired.outcome === "outcomeUnknown" ? 503 : 409,
    );
  });

  app.get("/api/worktrees/manual/requests/:requestId", (c) => {
    if (!worktrees) return c.json({ error: "native worktree manager unavailable" }, 503);
    const view = worktrees.manualRequests.view(c.req.param("requestId"));
    // Requests live in daemon memory, so one this daemon does not know was accepted by a daemon
    // that has since restarted, or never existed.
    if (!view) return c.json({ error: "manual acquire request was not found" }, 404);
    return c.json(view);
  });

  app.post("/api/worktrees/manual/return", async (c) => {
    if (!worktrees) return c.json({ error: "native worktree manager unavailable" }, 503);
    const parsed = await parseBody(c, ManualWorktreeReturnSchema);
    if (!parsed.ok) return parsed.res;
    const found = worktrees.lookupLease({ leaseId: parsed.data.leaseId });
    if (found.state === "missing") return c.json({ error: "manual lease was not found" }, 404);
    if (found.state === "mismatch") return c.json({ error: found.reason }, 409);
    if (found.lease.owner.kind !== "manual") {
      return c.json({ error: "this lease belongs to a task or workflow check" }, 409);
    }
    if (found.state === "released") return c.json({ ok: true, alreadyReleased: true });

    const status = await worktrees.status();
    const slot = status.flatMap((pool) => pool.slots).find((entry) => entry.slot.id === found.lease.slotId);
    if (!slot || slot.dirty !== false) {
      return c.json({ error: "manual worktree is dirty or its cleanliness is unknown" }, 409);
    }
    const released = await worktrees.release(found.lease, {
      ownerAuthorized: true,
      requireClean: true,
    });
    if (released.outcome === "released" || released.outcome === "alreadyReleased") {
      return c.json({ ok: true, alreadyReleased: released.outcome === "alreadyReleased" });
    }
    return c.json(
      { error: released.reason, outcome: released.outcome },
      released.outcome === "outcomeUnknown" ? 503 : 409,
    );
  });

  function worktreeFailure(error: unknown) {
    if (error instanceof InvalidSettingValue) {
      return { status: 400 as const, body: { error: error.message, code: "invalid" } };
    }
    if (error instanceof WorktreeOperationError) {
      return { status: error.status, body: { error: error.message, code: error.code } } as const;
    }
    const message = (error instanceof Error ? error.message : String(error)).trim().replace(/\s+/g, " ");
    return {
      status: 503 as const,
      body: { error: message.slice(0, 2_048), code: "unavailable" },
    };
  }

  app.get("/api/worktrees", async (c) => {
    if (!worktreeOperations) return c.json({ error: "worktree operations unavailable" }, 503);
    try {
      const taskRows = registry.listTasks();
      const [inventory, disposable, leftovers, automaticCleanup] = await Promise.all([
        worktreeOperations.inventory(), disposableWorktreeCensus(taskRows), worktreeOperations.leftoverInventory(),
        worktreeSweep && featureEnabled(AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID) ? worktreeSweep.view() : null,
      ]);
      return c.json({
        ...inventory, retention: await backgroundWorktreeRetentionStatus(taskRows, worktreeSlotPath), disposable,
        ...(leftovers && { leftovers }),
        ...(automaticCleanup && { automaticCleanup }),
      });
    } catch (error) {
      const failure = worktreeFailure(error);
      return c.json(failure.body, failure.status);
    }
  });

  // Automatic worktree cleanup: run a sweep now, and put a held leftover back. Both 404 while
  // the preview is off. A sweep already running is joined, never doubled.
  // Both are browser writes: a cross-site simple request is refused before anything else.
  app.post("/api/worktrees/automatic-cleanup/run", async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ ok: false, error: "forbidden" }, 403);
    const disabled = disabledFeatureResponse(c, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID);
    if (disabled) return disabled;
    if (!worktreeSweep) return c.json({ error: "automatic worktree cleanup is unavailable" }, 503);
    const summary = await worktreeSweep.run("manual");
    return c.json({ summary, view: await worktreeSweep.view() });
  });

  // Every held entry, a page at a time: the view carries only the newest page, and an older
  // entry must stay reachable for Restore until its hold runs out.
  app.get("/api/worktrees/automatic-cleanup/held", async (c) => {
    const disabled = disabledFeatureResponse(c, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID);
    if (disabled) return disabled;
    if (!worktreeSweep) return c.json({ error: "automatic worktree cleanup is unavailable" }, 503);
    const offset = Number(c.req.query("offset") ?? "0");
    const limit = Number(c.req.query("limit") ?? String(HELD_PAGE_SIZE));
    if (!Number.isSafeInteger(offset) || offset < 0) return c.json({ error: "offset must be a whole number from 0" }, 400);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > HELD_PAGE_SIZE * 10) {
      return c.json({ error: `limit must be a whole number from 1 through ${HELD_PAGE_SIZE * 10}` }, 400);
    }
    return c.json(await worktreeSweep.heldPage(offset, limit) satisfies HeldPage);
  });

  app.post("/api/worktrees/automatic-cleanup/held/:id/restore", async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ ok: false, error: "forbidden" }, 403);
    const disabled = disabledFeatureResponse(c, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID);
    if (disabled) return disabled;
    if (!worktreeSweep) return c.json({ error: "automatic worktree cleanup is unavailable" }, 503);
    try {
      const restored = await worktreeSweep.restore(c.req.param("id"));
      return c.json({ restored, view: await worktreeSweep.view() });
    } catch (error) {
      if (error instanceof HoldingRefusal) return c.json({ error: error.message }, 409);
      throw error;
    }
  });

  // The due copies of removed worktrees' ignored files, a page at a time, and the operator's
  // approval of the ones kept from before copies had an end date. Both need both previews.
  const evidenceDisabled = (c: Context) => disabledFeatureResponse(c, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID)
    ?? disabledFeatureResponse(c, WORKTREE_EVIDENCE_CLEANUP_FLAG_ID);
  app.get("/api/worktrees/automatic-cleanup/ignored-evidence", async (c) => {
    const disabled = evidenceDisabled(c);
    if (disabled) return disabled;
    const offset = Number(c.req.query("offset") ?? "0");
    const limit = Number(c.req.query("limit") ?? String(IGNORED_EVIDENCE_PAGE_SIZE));
    if (!Number.isSafeInteger(offset) || offset < 0) return c.json({ error: "offset must be a whole number from 0" }, 400);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > IGNORED_EVIDENCE_PAGE_SIZE * 2) {
      return c.json({ error: `limit must be a whole number from 1 through ${IGNORED_EVIDENCE_PAGE_SIZE * 2}` }, 400);
    }
    const page = await worktreeSweep?.ignoredEvidencePage(offset, limit).catch(() => null);
    if (!page) return c.json({ error: "the ignored files kept from removed worktrees could not be listed" }, 503);
    return c.json(page satisfies IgnoredEvidencePage);
  });

  app.post("/api/worktrees/automatic-cleanup/acknowledge-legacy-evidence", async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ ok: false, error: "forbidden" }, 403);
    const disabled = evidenceDisabled(c);
    if (disabled) return disabled;
    if (!worktreeSweep) return c.json({ error: "automatic worktree cleanup is unavailable" }, 503);
    const parsed = await parseBody(c, AcknowledgeLegacyEvidenceRequestSchema);
    if (!parsed.ok) return parsed.res;
    const result = await worktreeSweep.acknowledgeLegacyEvidenceDrain(parsed.data.listingFingerprint);
    if (!result.ok) {
      return c.json({ error: result.status === 409 ? "the list changed since you read it; review it again before approving" : "worktree evidence cleanup is off" }, result.status);
    }
    return c.json({ view: await worktreeSweep.view() });
  });

  const cleanupEnabled = () => featureEnabled(AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID)
    && featureEnabled(WORKTREE_CLEANUP_RECOVERY_FLAG_ID);
  const ordinary = ordinaryCleanup ?? (worktreeOperations && worktreeSweep
    ? new OrdinaryCleanup(worktreeSweep, worktreeOperations, cleanupEnabled, Date.now, undefined, archives) : null);
  const operatorContext = (c: Context) => JSON.stringify([c.req.header("host"), c.req.header("origin")]);
  app.get("/api/worktrees/inbox-cleanup/force-choices", c => {
    if (!ordinary || !cleanupEnabled()) return c.json({ error: "Cleanup recovery disabled" }, 404);
    try {
      c.header("Cache-Control", "no-store");
      return c.json(ordinary.forceChoices());
    } catch (error) {
      const failure = worktreeFailure(error);
      return c.json(failure.body, failure.status);
    }
  });
  app.post("/api/worktrees/inbox-cleanup/cancel", async c => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    if (!ordinary || !cleanupEnabled()) return c.json({ error: "Cleanup recovery disabled" }, 404);
    const parsed = await parseBody(c, CleanupExecutionRequest);
    if (!parsed.ok) return parsed.res;
    try {
      ordinary.cancel(parsed.data, operatorContext(c));
      return c.json({ ok: true });
    } catch (error) {
      const failure = worktreeFailure(error);
      return c.json(failure.body, failure.status);
    }
  });
  app.post("/api/worktrees/inbox-cleanup/retry", async c => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    if (!ordinary || !cleanupEnabled()) return c.json({ error: "Cleanup recovery disabled" }, 404);
    const parsed = await parseBody(c, CleanupRetryControl);
    if (!parsed.ok) return parsed.res;
    const receipt = await ordinary.control(parsed.data);
    return receipt ? c.json(receipt) : c.json({ error: "Unknown receipt" }, 404);
  });
  app.post("/api/worktrees/inbox-cleanup/recheck", async c => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    if (!worktreeSweep || !cleanupEnabled()) return c.json({ error: "Cleanup recovery disabled" }, 404);
    await worktreeSweep.revalidateAttention();
    return c.json({ ok: true });
  });
  app.post("/api/worktrees/inbox-cleanup/preview", bodyLimit({ maxSize: 13 * 1024 * 1024 }), async c => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    if (!ordinary || !cleanupEnabled()) return c.json({ error: "Cleanup recovery disabled" }, 404);
    const parsed = await parseBody(c, CleanupPreviewRequest);
    if (!parsed.ok) return parsed.res;
    try {
      c.header("Cache-Control", "no-store");
      return c.json(await ordinary.prepare(parsed.data, operatorContext(c)));
    } catch (error) {
      const failure = worktreeFailure(error);
      return c.json(failure.body, failure.status);
    }
  });
  app.post("/api/worktrees/inbox-cleanup/execute", async c => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    if (!ordinary || !cleanupEnabled()) return c.json({ error: "Cleanup recovery disabled" }, 404);
    const parsed = await parseBody(c, CleanupExecutionRequest);
    if (!parsed.ok) return parsed.res;
    try {
      return c.json(await ordinary.execute(parsed.data, operatorContext(c)));
    } catch (error) {
      const failure = worktreeFailure(error);
      return c.json(failure.body, failure.status);
    }
  });
  // Dismiss the card or some cases for a period, or bring them back early. Checkouts are untouched.
  app.post("/api/worktrees/inbox-cleanup/snooze", async c => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    if (!worktreeSweep || !cleanupEnabled()) return c.json({ error: "Cleanup recovery disabled" }, 404);
    if (reviewOperatorActor(c) !== "human") return c.json({ error: "Only the operator can dismiss worktree cleanup" }, 403);
    const parsed = await parseBody(c, SnoozeCleanupRequest);
    if (!parsed.ok) return parsed.res;
    const { target, delay } = parsed.data;
    if (delay && target !== "card" && target.some(caseId => !worktreeSweep.caseOccurrence(cleanupCaseItemId(caseId)))) {
      return c.json({ error: "A selected worktree is no longer listed. Check the current list and try again." }, 409);
    }
    snoozeCleanup(target, delay, Date.now());
    registry.emitAttentionDismissalsChanged();
    return c.json({ ok: true });
  });
  app.get("/api/worktrees/inbox-cleanup/operations/:id", c => {
    if (!cleanupEnabled()) return c.json({ error: "Cleanup recovery disabled" }, 404);
    const id = CleanupRequestId.safeParse(c.req.param("id"));
    if (!id.success) return c.json({ error: "Invalid request ID" }, 400);
    const receipt = cleanupReceipt(id.data);
    return receipt ? c.json(receipt) : c.json({ error: "Outcome unknown" }, 404);
  });
  app.get("/api/worktrees/inbox-cleanup/history", c => {
    if (!cleanupEnabled()) return c.json({ error: "Cleanup recovery disabled" }, 404);
    const offset = Number(c.req.query("offset") ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) return c.json({ error: "Invalid offset" }, 400);
    const history = cleanupHistory(offset);
    const recoverable = worktreeSweep?.recoverableArchivePaths();
    for (const receipt of history.items) {
      for (const target of receipt.targets) {
        if (target.archiveIds && target.outcome !== "recovered") {
          target.recoverableArchiveIds = target.archiveIds.filter(id => recoverable?.get(id) === target.path);
        }
      }
    }
    const visible = new Set(worktreeSweep?.attentionState().issues.map(issue => issue.id));
    const active = offset === 0 ? activeRetries().filter(row => visible.has(row.target.id))
      .map(({ requestId, target }) => ({ requestId, target })) : undefined;
    return c.json({ ...history, active });
  });

  app.get("/api/worktrees/inbox-cleanup/cases", (c) => {
    if (!worktreeSweep?.recoveryEnabled()) return c.json({ error: "Cleanup inspection is disabled" }, 404);
    const offset = Number(c.req.query("offset") ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) return c.json({ error: "Invalid offset" }, 400);
    const page = worktreeSweep.casePage(offset);
    const rows = new Map(listAttentionDismissals().map(row => [row.itemId, row]));
    const dismissed: Record<string, number> = {};
    for (const issue of page.issues) {
      const info = issue.recovery;
      const row = rows.get(cleanupCaseKey(info).itemId);
      if (row?.occurrence === info.occurrence) dismissed[info.caseId] = row.revision;
    }
    return c.json({ ...page, dismissed });
  });

  // Snapshot-bound direct cleanup for the Attention Inbox: acts strictly on fixed itemIds[]
  // currently flagged by automatic worktree cleanup, never accepting a wildcard.
  app.post("/api/worktrees/inbox-cleanup", async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ ok: false, error: "forbidden" }, 403);
    const disabled = disabledFeatureResponse(c, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID);
    if (disabled) return disabled;
    const cleanup = worktreeInboxCleanup ?? (worktreeSweep && worktreeOperations
      ? createDaemonWorktreeInboxCleanup({ registry, tasks, operations: worktreeOperations, sweep: worktreeSweep })
      : null);
    if (!cleanup) return c.json({ error: "automatic worktree cleanup is unavailable" }, 503);
    const parsed = await parseBody(c, InboxWorktreeCleanupRequestSchema);
    if (!parsed.ok) return parsed.res;
    if (featureEnabled(WORKTREE_CLEANUP_RECOVERY_FLAG_ID)) {
      return c.json({ error: "Refresh required. Inspect cleanup cases in Worktrees.", code: "refresh-required" }, 409);
    }
    return c.json(await cleanup.run(parsed.data.itemIds));
  });

  // Strictly read-only worktree Q&A investigation from the Attention Inbox: saves checked rows,
  // advances the card out of To answer immediately, inspects flagged worktrees read-only, and
  // resurfaces the card with the answer or deterministic Git/FS fallback findings.
  app.post("/api/worktrees/inbox-cleanup/question", async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ ok: false, error: "forbidden" }, 403);
    const disabled = disabledFeatureResponse(c, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID);
    if (disabled) return disabled;
    if (!worktreeCleanupQa) return c.json({ error: "automatic worktree cleanup is unavailable" }, 503);
    const parsed = await parseBody(c, InboxWorktreeQuestionRequestSchema);
    if (!parsed.ok) return parsed.res;
    const outcome = worktreeCleanupQa.ask(parsed.data);
    if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
    return c.json(outcome.accepted, 202);
  });

  // Leftover checkouts alone, for Settings > Storage's overview: no native pool observation.
  app.get("/api/worktrees/leftovers", async (c) => {
    if (!worktreeOperations) return c.json({ error: "worktree operations unavailable" }, 503);
    const disabled = disabledFeatureResponse(c, LEFTOVER_CHECKOUTS_FLAG_ID);
    if (disabled) return disabled;
    try {
      const leftovers = await worktreeOperations.leftoverInventory();
      return leftovers ? c.json(leftovers) : c.json({ error: "leftover checkouts are unavailable" }, 503);
    } catch (error) {
      const failure = worktreeFailure(error);
      return c.json(failure.body, failure.status);
    }
  });

  app.get("/api/worktrees/config", async (c) => {
    if (!worktreeOperations) return c.json({ error: "worktree operations unavailable" }, 503);
    try {
      const inventory = await worktreeOperations.inventory();
      return c.json({
        config: inventory.config,
        effective: inventory.repositories.map((repo) => ({
          poolId: repo.id,
          commonDirectory: repo.commonDirectory,
          policy: repo.policy,
        })),
      });
    } catch (error) {
      const failure = worktreeFailure(error);
      return c.json(failure.body, failure.status);
    }
  });

  app.put("/api/worktrees/config", async (c) => {
    if (!worktreeOperations) return c.json({ error: "worktree operations unavailable" }, 503);
    const parsed = await parseBody(c, WorktreesConfigPatchSchema);
    if (!parsed.ok) return parsed.res;
    try {
      return c.json({ config: await worktreeOperations.setConfig(parsed.data) });
    } catch (error) {
      const failure = worktreeFailure(error);
      return c.json(failure.body, failure.status);
    }
  });

  app.post("/api/worktrees/actions/preview", async (c) => {
    if (!worktreeOperations) return c.json({ error: "worktree operations unavailable" }, 503);
    const parsed = await parseBody(c, WorktreeActionRequestSchema);
    if (!parsed.ok) return parsed.res;
    try {
      return c.json(await worktreeOperations.preview(parsed.data));
    } catch (error) {
      const failure = worktreeFailure(error);
      return c.json(failure.body, failure.status);
    }
  });

  app.post("/api/worktrees/actions/execute", async (c) => {
    if (!worktreeOperations) return c.json({ error: "worktree operations unavailable" }, 503);
    const parsed = await parseBody(c, WorktreeActionExecuteSchema);
    if (!parsed.ok) return parsed.res;
    try {
      // 202: the preview is claimed and queued. The recheck and the mutation finish in the
      // background and report through the inventory's `operations` and worktrees_changed.
      return c.json(worktreeOperations.submit(parsed.data.token, parsed.data.acknowledgements), 202);
    } catch (error) {
      const failure = worktreeFailure(error);
      return c.json(failure.body, failure.status);
    }
  });

  app.post("/api/worktrees/operations/:id/dismiss", (c) => {
    if (!worktreeOperations) return c.json({ error: "worktree operations unavailable" }, 503);
    return worktreeOperations.dismiss(c.req.param("id"))
      ? c.json({ ok: true })
      : c.json({ error: "no failed worktree operation has that id" }, 404);
  });

  // Stop a running dependency claim, from its slot card or from the task card of the dispatch
  // waiting on it. Found through the claim registry by slot and claim id; the step's process
  // group is killed and the claim fails, so its lease is granted with the warning and the
  // dispatch continues. 404 when that claim is no longer running.
  app.post("/api/worktrees/:slotId/claim/stop", async (c) => {
    if (!worktreeOperations) return c.json({ error: "worktree operations unavailable" }, 503);
    const parsed = await parseBody(c, StopWorktreeClaimSchema);
    if (!parsed.ok) return parsed.res;
    const stopped = worktreeOperations.manager.stopClaim(c.req.param("slotId"), parsed.data.claimId);
    return stopped
      ? c.json({ ok: true })
      : c.json({ error: "that dependency claim is no longer running" }, 404);
  });

  app.post("/api/worktrees/:slotId/open", async (c) => {
    if (!worktreeOperations) return c.json({ error: "worktree operations unavailable" }, 503);
    const parsed = await parseBody(c, OpenWorktreeSchema);
    if (!parsed.ok) return parsed.res;
    const slotId = c.req.param("slotId");
    const cwd = await worktreeOperations.slotPath(slotId);
    if (!cwd) return c.json({ error: "native worktree slot was not found" }, 404);
    const result = await terminalLauncher(parsed.data.backend, {
      name: `worktree-${slotId.slice(0, 8)}`,
      cwd,
      argv: [process.env.SHELL || FIXED_OS_EXECUTABLES.sh, "-l"],
    });
    const body = {
      ok: result.ok,
      backend: parsed.data.backend,
      label: result.label,
      ...(result.error ? { error: result.error } : {}),
    };
    return result.ok ? c.json(body) : c.json(body, result.status as 404 | 409 | 502 | 504);
  });
  // A resident run's durable grant follows the operator's toggle: turning control off forgets
  // it before the live grant goes, so a restart never gives back what the operator took away.
  registerSessionControlRoutes(app, registry, authorizeSessionControl, {
    onRevoke: (sessionId) => residents?.sessionControlRevoked(sessionId),
    menuScope: (sessionId) => residents ? residents.sessionControlMenuScope(sessionId) : "control",
  });
  // Start a follow-up task, for a report or a voice Reply whose agent is gone: one port over the
  // Dispatch form's task creation and dispatch, so neither owner writes the `tasks` table.
  const followUpTasks: FollowUpTaskPort = {
    create: async (request, record) => {
      // The agent and model the item's own task ran on, when that task is still known; the
      // kind too when it is one a follow-up can be filed as. Everything else is the Dispatch
      // form's default, so a follow-up is reviewed like any other dispatched work.
      const original = request.originalTaskId ? registry.getTask(request.originalTaskId) ?? getDurableTaskRow(request.originalTaskId) : undefined;
      const input = DispatchSchema.safeParse({
        repoRoot: request.repository,
        intent: request.intent,
        title: request.title,
        kind: followUpKind(original?.kind),
        ...(original ? { agent: original.agent } : {}),
        ...(original?.model ? { model: original.model } : {}),
        // Filed to the backlog and dispatched as a second, recorded step, so a dispatch that
        // fails leaves one task to retry rather than none or two.
        backlog: true,
      });
      if (!input.success) return { ok: false, status: 400, error: input.error.issues[0]?.message ?? "invalid follow-up" };
      const created = await createTaskFromDispatch(
        input.data,
        undefined,
        (task) => record(task.id),
        false,
        undefined,
        request.originalTaskId ? { inherit: [request.originalTaskId] } : undefined,
      );
      if (!created.ok) return { ok: false, status: created.status, error: String(created.body.error ?? "could not create the follow-up task") };
      return { ok: true, taskId: created.task.id };
    },
    exists: (taskId) => {
      const task = tasks.get(taskId);
      return task !== undefined && task.status !== "cancelled";
    },
    dispatch: async (taskId) => {
      // A retry after a launch that failed with no session, as the launch-failure Retry does: a
      // failure that kept its worktree is re-filed first, which reclaims that tree.
      const task = tasks.get(taskId);
      if (task && launchFailureOutcome(task) === "not-started" && task.worktreePath) {
        const filed = await tasks.reschedule(taskId);
        if (!filed.ok) return { ok: false, error: filed.error ?? "the follow-up task could not be filed again" };
      }
      const result = await tasks.dispatch(taskId, {});
      return result.ok ? { ok: true } : { ok: false, error: result.error ?? "the follow-up task could not be dispatched" };
    },
  };
  // Agent reports: the tool's post, the operator's opened and read, and a
  // session's history.
  registerReportRoutes(app, registry, reports, {
    // The composer's Send for a human, exactly: a reply is an ordinary operator turn.
    submit: pendingTurns
      ? (sessionId, text) => {
        const result = pendingTurns.submit(sessionId, text);
        if (result.ok && result.pendingTurn) retainTurnOperation(result.pendingTurn.id, { kind: "human", origin: "dashboard", basis: "declared" });
        return result;
      }
      : undefined,
    followUpTasks,
    // Publish as scout: the archive's one operator-initiated capture.
    publisher: archives
      ? { publish: (input) => archives.publishReportPage(input), exists: (key) => archives.archivePresent(key) }
      : undefined,
  });

  // An agent caller (a session's shell or MCP server) gets every session without its Remote Control
  // link, which is the operator's alone (`SessionRemoteControl.url`).
  // The Remote Control link reaches only the operator's dashboard; every other reader gets the state.
  app.get("/api/sessions", (c) => c.json(isOperatorDashboardRequest(c) ? registry.sessionList() : registry.sessionList().map(withoutRemoteControlLink)));

  // --- Pausing sessions: one session, Pause all, and the priority session ---
  registerPauseRoutes(app, pauses);

  // --- Hibernating a task's Agent SDK session, and resuming its conversation ---
  const hibernation = new HibernationManager(registry, sdkSessions ?? null, {
    workflows,
    pause: pauses,
    ensembleMember: (taskId) => Boolean(ensembles?.store.memberForTask(taskId)),
  });
  registerHibernationRoutes(app, hibernation);

  // --- Keep Awake: the idle-sleep inhibitor ---
  //
  // Reads and writes go to the injected manager; convergence goes over SSE. The route
  // answers the CALLER with the settled transition, and the Registry event answers every
  // OTHER window - both from the same observation, so they cannot disagree.
  app.get("/api/keep-awake", (c) => {
    if (!keepAwake) return c.json({ error: "keep-awake manager unavailable" }, 503);
    return c.json(keepAwake.status());
  });
  app.put("/api/keep-awake", async (c) => {
    if (!keepAwake) return c.json({ error: "keep-awake manager unavailable" }, 503);
    const parsed = await parseBody(c, KeepAwakeRequestSchema);
    if (!parsed.ok) return parsed.res;
    const before = keepAwake.status();
    if (parsed.data.enabled && !before.supported) {
      // A clear refusal, not a pretend transition: drawing `on` for a host with no
      // provider would be the exact lie the status type exists to prevent. ENABLE only:
      // disabling is always achievable - the manager's off is a no-op on a host with no
      // provider - so a caller ensuring the mode is off (a startup script, a defensive
      // re-request) falls through and gets the off it asked for rather than an error.
      return c.json(
        {
          error: before.unavailableReason ?? "Keep awake is unavailable on this system",
          code: "keep_awake_unavailable",
          status: before,
        },
        409,
      );
    }
    // Waits for the manager's CONFIRMED transition - the response describes observed
    // state, never the request. A failed OS transition reports 502 with the observed
    // error status so the caller can render it without waiting for SSE.
    let status: KeepAwakeStatus;
    try {
      status = await keepAwake.setEnabled(parsed.data.enabled);
    } catch (err) {
      if (!(err instanceof KeepAwakeSaveError)) throw err;
      // The daemon's own storage refused the choice, which makes this a 500 and not a 502: the
      // OS did nothing wrong. The manager has already undone the request, so `err.status` is
      // the state a restart will agree with - the caller draws it beside the error.
      return c.json({ error: err.message, code: "keep_awake_not_saved", status: err.status }, 500);
    }
    const settled = parsed.data.enabled ? status.state === "on" : status.state === "off";
    if (!settled) {
      return c.json(
        {
          error: status.error ?? "the keep-awake transition failed",
          code: "keep_awake_failed",
          status,
        },
        502,
      );
    }
    return c.json(status);
  });

  // --- Workflow Personas: exact Markdown plus revision/CAS writes ---
  const personaManager = (): PersonaManager | null => personas ?? null;
  const workflowManager = (): WorkflowManager | null => workflows ?? null;
  registerWorkflowMcpRoutes(app, registry, workflowManager, () => workflowCommands ?? null, () => reviews);
  registerWorkflowLibraryMcpRoute(app, {
    registry, workflows: workflowManager, personas: personaManager, sessionActions: () => sessionActions ?? null,
    proposals: () => authoringProposals,
  });
  const localPlans = workflows ? workflows.localPlanPublication(tasks) : null;
  app.use("/api/*", workflowActionTelemetry(() => workflowManager()?.store ?? null));
  const ensembleManager = (): EnsembleManager | null => ensembles ?? null;
  const prepareResume = (session: Session) => {
    const task = registry.listTasks().find((candidate) => candidate.sessionId === session.id) ?? null;
    return prepareTerminalResume(session, resumeContext(session, task,
      workflows?.resumeNeedsEvidence(session) ?? false,
      task ? Boolean(ensembles?.store.memberForTask(task.id)) : false));
  };
  let transfers = deps.sessionTransfers ?? handoffDeps?.transfers;
  const transferCoordinator = (): SessionTransferCoordinator => {
    if (!transfers) {
      // The daemon injects its already-started owner. Legacy compositions only need an
      // owner when they use a transfer; constructing unrelated routes must not recover
      // durable work or subscribe to services those routes do not consume.
      transfers = new SessionTransferCoordinator(registry, {
        workflows, reviews, settleTask: handoffDeps?.settleTask ?? ((id) => tasks.settleAfterFailedHandoff(id)),
        taskBlocked: (id) => tasks.taskCleanupIsReserved?.(id) ?? false,
      });
      transfers.start();
    }
    return transfers;
  };
  const defaultHandoffDeps: HandoffDeps = {
    spawn: spawnManagedResume,
    waitForSessionAtCwd: (cwd, timeoutMs) => registry.waitForSessionAtCwd(cwd, timeoutMs),
    settleTask: (taskId) => tasks.settleAfterFailedHandoff(taskId),
    prepare: prepareResume,
    ...handoffDeps,
  };
  const handoffSession = async (
    session: Session,
    backend?: Parameters<typeof launchTerminal>[0],
  ) => {
    if (!sdkSessions && session.runtime === "sdk" && session.state !== "exited") {
      return {
        ok: false as const,
        error: "this build has no session supervisor",
        label: backend ?? "default terminal",
      };
    }
    let label = "default terminal";
    const handoff = { ...defaultHandoffDeps, transfers: transferCoordinator() };
    const deps = backend
      ? {
          ...handoff,
          backend,
          spawn: async (input: Parameters<typeof spawnManagedResume>[0]) => {
            const launched = await launchManagedAgentTerminal(backend, input, terminalLauncher);
            label = launched.label;
            // A 504 means the terminal may have opened. The embedded driver is already
            // stopped, so preserve the transfer and let discovery settle what appeared.
            if (!launched.ok && launched.status !== 504) {
              throw new TerminalLaunchError(launched.error ?? `${launched.label} could not open a window`, false);
            }
            return {
              homeName: launched.homeName ?? input.name,
              homeBackend: backend,
              terminalResourceId: launched.terminalResourceId ?? null,
              launchProcess: launched.launchProcess,
              launchStateHome: launched.launchStateHome,
              launchOutcome: launched.ok ? "launched" as const : "unknown" as const,
              resumeLeaseId: input.prepared.lease.id,
            };
          },
        }
      : handoff;
    const result = session.state === "exited"
      ? await deps.transfers.resumeExited(session, sdkSessions, deps)
      : await handOffToTerminal(registry, sdkSessions!, session, deps);
    return { ...result, label };
  };
  app.get("/api/session-transfers", (c) => {
    const parsed = SessionTransferQuerySchema.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: parsed.error.message }, 400);
    if (parsed.data.sourceSessionId) {
      const transfer = latestTransferForSource(parsed.data.sourceSessionId);
      return c.json({ transfers: transfer ? [transferSummary(transfer)] : [], overflow: 0 });
    }
    return c.json(sessionTransferPage(parsed.data.offset, parsed.data.limit));
  });
  app.get("/api/session-transfers/:id", (c) => {
    const transfer = getSessionTransfer(c.req.param("id"));
    return transfer ? c.json(transferSummary(transfer)) : c.json({ error: "no such terminal transfer" }, 404);
  });
  app.post("/api/session-transfers/:id/recheck", async (c) => {
    const parsed = await parseBody(c, RecheckSessionTransferSchema);
    if (!parsed.ok) return parsed.res;
    if (!getSessionTransfer(c.req.param("id"))) return c.json({ error: "no such terminal transfer" }, 404);
    return c.json({ ok: true, transfer: transferSummary(await transferCoordinator().recheck(c.req.param("id"))) });
  });
  app.post("/api/session-transfers/:id/resolve", async (c) => {
    const parsed = await parseBody(c, ResolveSessionTransferSchema);
    if (!parsed.ok) return parsed.res;
    if (!getSessionTransfer(c.req.param("id"))) return c.json({ error: "no such terminal transfer" }, 404);
    try {
      return c.json({ ok: true, transfer: transferSummary(await transferCoordinator().resolve(c.req.param("id"), parsed.data.revision)) });
    } catch (error) { return c.json({ ok: false, error: error instanceof Error ? error.message : "Transfer cannot be ended safely" }, 409); }
  });

  const personaFailure = (c: Context, result: Exclude<PersonaMutation, { ok: true }>) => {
    // `repositoryAccessRule` (`authoring-rules.ts`): the 403 and sentence the create and
    // repository-access routes returned before the rule moved into the manager, with no code.
    if (result.reason === "flag_disabled") {
      return c.json({ error: "Persona repository access is turned off in Settings > Feature flags" }, 403);
    }
    const code = `persona_${result.reason}`;
    if (result.reason === "not_found") return c.json({ error: "no such Persona", code }, 404);
    // A built-in refusal is not a conflict a retry can clear, so it names the way forward
    // rather than the state: the operator wants a copy they own, and Duplicate makes one.
    if (result.reason === "builtin") {
      return c.json({
        error: "this Persona ships with Mission Control and cannot be edited or archived. "
          + "Duplicate it to make a copy you own.",
        code,
        current: result.current,
      }, 409);
    }
    // The same shape as `builtin` and for the same reason: no retry produces a source file for
    // a Persona that was typed into the editor, so the sentence names what would.
    if (result.reason === "not_imported") {
      return c.json({
        error: "this Persona was authored here rather than imported, so there is no source file "
          + "to re-read. Import from path creates a Persona that tracks one.",
        code,
        current: result.current,
      }, 409);
    }
    // A 400 on create and update alike: the request itself names a combination that cannot run.
    if (result.reason === "unsupported_effort") {
      return c.json({
        error: "reasoning effort is not supported by this provider and model",
        code,
        current: result.current,
      }, 400);
    }
    return c.json({ error: result.reason.replaceAll("_", " "), code, current: result.current }, 409);
  };
  /**
   * A path refusal, which is NOT a mutation refusal.
   *
   * 400 with the reader's own sentence, because every one of them is about the request the
   * operator just made - the path is relative, nothing is there, it is a directory, it is 4MB,
   * it is not UTF-8 - and the only useful reply names which. Anything else is an unexpected
   * fault and is re-thrown to the error middleware rather than reported as bad input.
   */
  const personaSourceFailure = (c: Context, cause: unknown) => {
    if (!(cause instanceof PersonaImportError)) throw cause;
    return c.json({ error: cause.message, code: "persona_source_unreadable" }, 400);
  };

  app.get("/api/personas", (c) => {
    const manager = personaManager();
    if (!manager) return c.json({ error: "Persona manager unavailable" }, 503);
    const raw = c.req.query("includeArchived");
    if (raw !== undefined && raw !== "true" && raw !== "false") {
      return c.json({ error: "includeArchived must be true or false" }, 400);
    }
    return c.json(manager.list(raw === "true"));
  });
  app.get("/api/personas/defaults", async (c) => {
    const manager = personaManager();
    if (!manager) return c.json({ error: "Persona manager unavailable" }, 503);
    await modelCatalogs?.ensureCodexCatalog();
    return c.json(manager.defaults());
  });
  /**
   * What every imported Persona's source file says now. Above `/:id` because Hono matches in
   * registration order and the parameter route would otherwise answer for a Persona named
   * "drift" - the same reason `defaults` sits here.
   *
   * Always 200, including when nothing is imported: this is a question about state, and a
   * badge-fetching browser has nothing useful to do with a failure. An unreadable source is
   * reported as that Persona's `missing`, not as a failed request.
   */
  app.get("/api/personas/drift", async (c) => {
    const manager = personaManager();
    if (!manager) return c.json({ error: "Persona manager unavailable" }, 503);
    return c.json({ personas: await manager.drift() });
  });
  app.get("/api/personas/:id", (c) => {
    const manager = personaManager();
    if (!manager) return c.json({ error: "Persona manager unavailable" }, 503);
    const persona = manager.get(c.req.param("id"));
    return persona ? c.json(persona) : c.json({ error: "no such Persona" }, 404);
  });
  app.post("/api/personas", bodyLimit({
    maxSize: PERSONA_BODY_MAX_BYTES,
    onError: (c) => c.json({ error: "Persona request is too large" }, 413),
  }), async (c) => {
    const manager = personaManager();
    if (!manager) return c.json({ error: "Persona manager unavailable" }, 503);
    const parsed = await parseBody(c, CreatePersonaSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.create(parsed.data);
    return result.ok ? c.json(result.persona, 201) : personaFailure(c, result);
  });
  /**
   * Import a Markdown role from a path on the DAEMON's machine.
   *
   * A path, not an upload - that is the whole difference from the browser's **Import .md**,
   * which stays exactly as it was. The daemon reading the file is what makes provenance
   * possible: a browser can hand over bytes but cannot say where they will be tomorrow, and a
   * hash with no path to re-read is a badge that can never fire.
   *
   * Bounded from the PATH ceiling rather than the guidance one the create route beside it uses:
   * this body cannot legally hold a document, so a document-shaped limit would be no limit.
   */
  app.post("/api/personas/import", bodyLimit({
    maxSize: PERSONA_IMPORT_BODY_MAX_BYTES,
    onError: (c) => c.json({ error: "Persona request is too large" }, 413),
  }), async (c) => {
    const manager = personaManager();
    if (!manager) return c.json({ error: "Persona manager unavailable" }, 503);
    const parsed = await parseBody(c, ImportPersonaSchema);
    if (!parsed.ok) return parsed.res;
    let result: PersonaMutation;
    try {
      result = await manager.importFromFile(parsed.data.path);
    } catch (cause) {
      return personaSourceFailure(c, cause);
    }
    return result.ok ? c.json(result.persona, 201) : personaFailure(c, result);
  });
  /**
   * Adopt an imported Persona's upstream as a new revision. Same CAS, same refusals.
   *
   * The path to re-read is provenance the daemon already holds, so the whole body is one
   * integer - bounded accordingly, and never allocated at guidance scale for it.
   */
  app.post("/api/personas/:id/reimport", bodyLimit({
    maxSize: REVISION_ONLY_BODY_MAX_BYTES,
    onError: (c) => c.json({ error: "Persona request is too large" }, 413),
  }), async (c) => {
    const manager = personaManager();
    if (!manager) return c.json({ error: "Persona manager unavailable" }, 503);
    const parsed = await parseBody(c, ReimportPersonaSchema);
    if (!parsed.ok) return parsed.res;
    let result: PersonaMutation;
    try {
      result = await manager.reimport(c.req.param("id"), parsed.data.expectedRevision);
    } catch (cause) {
      return personaSourceFailure(c, cause);
    }
    return result.ok ? c.json(result.persona) : personaFailure(c, result);
  });
  app.patch("/api/personas/:id/repository-access", bodyLimit({
    maxSize: PERSONA_BODY_MAX_BYTES,
    onError: (c) => c.json({ error: "Persona request is too large" }, 413),
  }), async (c) => {
    const manager = personaManager();
    if (!manager) return c.json({ error: "Persona manager unavailable" }, 503);
    const parsed = await parseBody(c, UpdatePersonaRepositoryAccessSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.setRepositoryAccess(c.req.param("id"), parsed.data);
    return result.ok ? c.json(result.persona) : personaFailure(c, result);
  });
  app.patch("/api/personas/:id", bodyLimit({
    maxSize: PERSONA_BODY_MAX_BYTES,
    onError: (c) => c.json({ error: "Persona request is too large" }, 413),
  }), async (c) => {
    const manager = personaManager();
    if (!manager) return c.json({ error: "Persona manager unavailable" }, 503);
    const parsed = await parseBody(c, UpdatePersonaSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.update(c.req.param("id"), parsed.data);
    return result.ok ? c.json(result.persona) : personaFailure(c, result);
  });
  // Bounded on the same schema-shaped ceiling as re-import above. This route was the one member
  // of the two catalogs' archive pair with no guard at all - its session-action twin has had one
  // since it was written - and the omission is only visible when the pair is read together.
  app.delete("/api/personas/:id", bodyLimit({
    maxSize: REVISION_ONLY_BODY_MAX_BYTES,
    onError: (c) => c.json({ error: "Persona request is too large" }, 413),
  }), async (c) => {
    const manager = personaManager();
    if (!manager) return c.json({ error: "Persona manager unavailable" }, 503);
    const parsed = await parseBody(c, ArchivePersonaSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.archive(c.req.param("id"), parsed.data.expectedRevision);
    return result.ok ? c.json(result.persona) : personaFailure(c, result);
  });

  // --- SessionActions: exact prompt Markdown plus revision/CAS writes ---
  //
  // Deliberately the Persona block's shape, refusal vocabulary and status codes. The two
  // catalogs obey the same CAS and built-in rules, and a second dialect of "409 conflict"
  // for the same cause is how a browser ends up handling one and not the other.
  const sessionActionManager = (): SessionActionManager | null => sessionActions ?? null;
  const sessionActionFailure = (
    c: Context,
    result: Exclude<SessionActionMutation, { ok: true }>,
  ) => {
    const code = `session_action_${result.reason}`;
    if (result.reason === "not_found") {
      return c.json({ error: "no such session action", code }, 404);
    }
    if (result.reason === "builtin") {
      return c.json({
        error: "this session action ships with Mission Control and cannot be edited or "
          + "archived. Duplicate it to make a copy you own.",
        code,
        current: result.current,
      }, 409);
    }
    return c.json({ error: result.reason.replaceAll("_", " "), code, current: result.current }, 409);
  };

  app.get("/api/session-actions", (c) => {
    const manager = sessionActionManager();
    if (!manager) return c.json({ error: "session action manager unavailable" }, 503);
    const raw = c.req.query("includeArchived");
    if (raw !== undefined && raw !== "true" && raw !== "false") {
      return c.json({ error: "includeArchived must be true or false" }, 400);
    }
    return c.json(manager.list(raw === "true"));
  });
  /**
   * What this build can actually PROVE, per completion adapter.
   *
   * Served from the daemon's own registry rather than derived in the browser, and registered
   * BEFORE `/:id` so the literal path is not swallowed as an action id. A surface that
   * offered a completion the daemon then refuses would be a workflow an operator can author
   * and never run, so there is exactly one answer and this is where it comes from.
   */
  app.get("/api/session-actions/capabilities", (c) =>
    c.json({ completions: sessionActionCapabilities() }));
  app.get("/api/session-actions/:id", (c) => {
    const manager = sessionActionManager();
    if (!manager) return c.json({ error: "session action manager unavailable" }, 503);
    const action = manager.get(c.req.param("id"));
    return action ? c.json(action) : c.json({ error: "no such session action" }, 404);
  });
  app.post("/api/session-actions", bodyLimit({
    maxSize: SESSION_ACTION_BODY_MAX_BYTES,
    onError: (c) => c.json({ error: "session action request is too large" }, 413),
  }), async (c) => {
    const manager = sessionActionManager();
    if (!manager) return c.json({ error: "session action manager unavailable" }, 503);
    const parsed = await parseBody(c, CreateSessionActionSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.create(parsed.data);
    return result.ok ? c.json(result.action, 201) : sessionActionFailure(c, result);
  });
  app.patch("/api/session-actions/:id", bodyLimit({
    maxSize: SESSION_ACTION_BODY_MAX_BYTES,
    onError: (c) => c.json({ error: "session action request is too large" }, 413),
  }), async (c) => {
    const manager = sessionActionManager();
    if (!manager) return c.json({ error: "session action manager unavailable" }, 503);
    const parsed = await parseBody(c, UpdateSessionActionSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.update(c.req.param("id"), parsed.data);
    return result.ok ? c.json(result.action) : sessionActionFailure(c, result);
  });
  // Reset an editable built-in (the Grill action) to its shipped instruction.
  app.post("/api/session-actions/:id/reset", bodyLimit({
    maxSize: REVISION_ONLY_BODY_MAX_BYTES,
    onError: (c) => c.json({ error: "session action request is too large" }, 413),
  }), async (c) => {
    const manager = sessionActionManager();
    if (!manager) return c.json({ error: "session action manager unavailable" }, 503);
    const parsed = await parseBody(c, ArchiveSessionActionSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.reset(c.req.param("id"), parsed.data.expectedRevision);
    return result.ok ? c.json(result.action) : sessionActionFailure(c, result);
  });
  app.delete("/api/session-actions/:id", bodyLimit({
    maxSize: REVISION_ONLY_BODY_MAX_BYTES,
    onError: (c) => c.json({ error: "session action request is too large" }, 413),
  }), async (c) => {
    const manager = sessionActionManager();
    if (!manager) return c.json({ error: "session action manager unavailable" }, 503);
    const parsed = await parseBody(c, ArchiveSessionActionSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.archive(c.req.param("id"), parsed.data.expectedRevision);
    return result.ok ? c.json(result.action) : sessionActionFailure(c, result);
  });

  // --- Workflow definitions: CAS drafts and immutable published versions ---
  const workflowFailure = (
    c: Context,
    result: Exclude<
      WorkflowMutation | WorkflowDeleteMutation | WorkflowPublishMutation | WorkflowValidationMutation,
      { ok: true }
    >,
    expectedRevision?: number,
  ) => {
    if (result.reason === "not_found") {
      return c.json({ error: "no such workflow", code: "workflow_not_found" }, 404);
    }
    const current = result.current;
    const currentSummary = current && workflows ? workflows.store.summary(current) : null;
    const body = {
      error: result.reason.replaceAll("_", " "),
      code: `workflow_${result.reason}`,
      expectedRevision: expectedRevision ?? null,
      currentRevision: current?.draftRevision ?? null,
      current: currentSummary,
    };
    // A built-in refusal is not a conflict a retry can clear, so it names the way forward
    // rather than the state: the operator wants a copy they own, and Duplicate makes one.
    if (result.reason === "builtin") {
      return c.json({
        ...body,
        error: "this workflow ships with Mission Control: only its maximum repair rounds can be "
          + "changed, and it cannot be edited, published, archived, restored, or deleted. "
          + "Duplicate it to make a copy you own.",
      }, 409);
    }
    if (result.reason === "not_builtin") {
      return c.json({
        ...body,
        error: "only a built-in workflow takes a round limit in place: edit this workflow's draft "
          + "and publish it instead.",
      }, 409);
    }
    return c.json(body, 409);
  };

  app.get("/api/workflows", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const raw = c.req.query("includeArchived");
    if (raw !== undefined && raw !== "true" && raw !== "false") {
      return c.json({ error: "includeArchived must be true or false" }, 400);
    }
    return c.json(manager.list(raw === "true"));
  });
  const workflowCommandManager = (): WorkflowCommandManager | null => workflowCommands ?? null;
  /**
   * `kindDefaultRule`'s refusal (`authoring-rules.ts`), as the 409 and sentence these routes
   * returned before the rule moved into the manager.
   */
  const kindDefaultFailure = (c: Context, kinds: readonly HarnessLaunchedTaskKind[], verb: "archiving" | "deleting") =>
    c.json({
      error: `Used as the dispatch default for ${kinds.map((kind) => TASK_KIND_INFO[kind].label).join(", ")}. `
        + `Choose another dispatch default before ${verb} this workflow`,
    }, 409);
  /**
   * The legacy config shape, COMPOSED rather than stored.
   *
   * `checkCommands` is a projection of the Command catalog's overrides, so an old caller sees
   * exactly what the daemon will run - and there is no second list that could disagree with
   * it. Global defaults are absent by construction: they have no repository, so no legacy row
   * could describe one honestly.
   */
  const legacyWorkflowConfig = (): WorkflowConfig => ({
    ...getWorkflowPolicy(),
    retentionMode: workflowHistoryMode(),
    ...(getWorkflowRetentionForSweep() === null && { retentionNeedsRepair: true }),
    checkCommands: legacyCheckCommands(workflowCommandManager()?.list() ?? []),
  });
  const workflowDefaultError = (defaults: WorkflowConfig["kindWorkflowDefaults"]): string | null => {
    for (const kind of HARNESS_LAUNCHED_TASK_KINDS) {
      const workflowId = defaults[kind];
      if (!workflowId) continue;
      const detail = workflowManager()?.get(workflowId) ?? null;
      if (!detail || detail.workflow.archivedAt !== null || detail.workflow.currentVersionId === null) {
        return `The ${TASK_KIND_INFO[kind].label} dispatch default must be an active published workflow`;
      }
    }
    return null;
  };
  const retentionNeedsConfirmation = (
    patch: WorkflowSettingsPatch["retention"],
    confirmation?: WorkflowSettingsPatch["retentionConfirmation"],
  ): boolean => {
    if (!patch) return false;
    const current = getWorkflowPolicy().retention;
    const mode = workflowHistoryMode();
    if (!retentionShortens(patch, current, mode)) return false;
    // Older clients have only seen the legacy warning about blocked runs.
    if (!confirmation || (confirmation.mode ?? "legacy") !== mode) return true;
    const proposed = { ...current, ...patch };
    return !isDeepStrictEqual(confirmation.current, current) || !isDeepStrictEqual(confirmation.proposed, proposed);
  };
  const retentionConfirmationError =
    "Workflow retention would shorten. Review the current limits and confirm this change in Workflow settings.";

  const applyWorkflowPreferences = (
    patch: Parameters<SettingsOwners["workflows"]>[0],
    confirmation?: WorkflowSettingsPatch["retentionConfirmation"],
  ) => {
    refuseNewBroadAllowlistEntry(getWorkflowPolicy().repoAllowlist, patch.repoAllowlist);
    if (retentionNeedsConfirmation(patch.retention, confirmation)) throw new InvalidSettingValue(retentionConfirmationError);
    const error = patch.kindWorkflowDefaults && workflowDefaultError(patch.kindWorkflowDefaults);
    if (error) throw new InvalidSettingValue(error);
    return patchWorkflowPolicy(patch);
  };
  app.get("/api/workflows/config", (c) => c.json(legacyWorkflowConfig()));
  app.patch("/api/workflows/config", async c => {
    const parsed = await parseBody(c, WorkflowSettingsPatchSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    const { retentionConfirmation, retentionRepairFrom, ...patch } = parsed.data;
    if (retentionRepairFrom && (getWorkflowRetentionForSweep() !== null || retentionRepairFrom.mode !== workflowHistoryMode()
      || !isDeepStrictEqual(retentionRepairFrom.limits, getWorkflowPolicy().retention))) {
      return c.json({ error: "Retention settings changed. Reload Workflow settings before repairing them." }, 409);
    }
    try { applyWorkflowPreferences(patch, retentionConfirmation); }
    catch (error) {
      if (error instanceof BroadAllowlistEntryError) return broadEntryAnswer(c, error);
      if (error instanceof InvalidSettingValue) return c.json({ error: error.message }, 409);
      throw error;
    }
    return c.json(legacyWorkflowConfig());
  });
  // One grant or revoke of repository trust, applied to the policy as it stands (the same update
  // boundary as auto-trust), so `mctl trust` never replaces the allowlist with an older copy.
  // Unlike the dashboard's same-origin settings writes, this is `mctl`'s route, so it requires the operator's
  // daemon token like the rest of the token-guarded surface.
  app.post("/api/workflows/trust", async (c) => {
    if (!checkToken(c.req.header("x-harness-token"))) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, WorkflowTrustChangeSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    try {
      const { policy, liveChanged, repoChanged, liveFirstSet } = changeRepositoryTrust(parsed.data);
      return c.json({ liveEnabled: policy.liveEnabled, repoAllowlist: policy.repoAllowlist, autoTrustRepos: policy.autoTrustRepos, liveChanged, repoChanged, liveFirstSet });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 409);
    }
  });
  app.get("/api/workflows/status", (c) => {
    const manager = workflowManager();
    return manager
      ? c.json(manager.status())
      : c.json({ error: "Workflow manager unavailable" }, 503);
  });
  // Read-only advisory telemetry over events the engine already appended, on a literal
  // path registered before `/api/workflows/:id` so the id route cannot swallow it.
  app.get("/api/workflows/test-evidence-audit", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const raw = c.req.query("limit");
    const limit = raw === undefined ? TEST_EVIDENCE_AUDIT_SCAN_LIMIT : Number(raw);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > TEST_EVIDENCE_AUDIT_SCAN_LIMIT) {
      return c.json({
        error: `limit must be an integer from 1 through ${TEST_EVIDENCE_AUDIT_SCAN_LIMIT}`,
      }, 400);
    }
    return c.json(await manager.testEvidenceAudit(limit) satisfies TestEvidenceAuditAggregate);
  });
  app.put("/api/workflows/config", async (c) => {
    const parsed = await parseBody(c, WorkflowConfigWriteSchema);
    if (!parsed.ok) return parsed.res;
    // This legacy route replaces the policy through `setWorkflowPolicy`, not the Workflows owner.
    try { refuseNewBroadAllowlistEntry(getWorkflowPolicy().repoAllowlist, parsed.data.repoAllowlist); }
    catch (error) { return broadEntryAnswer(c, error); }
    let retention;
    try { retention = legacyWorkflowRetention(parsed.data.retention); }
    catch (error) {
      if (error instanceof InvalidSettingValue) return c.json({ error: error.message }, 409);
      throw error;
    }
    if (retentionNeedsConfirmation(retention)) return c.json({ error: retentionConfirmationError }, 409);
    const error = workflowDefaultError(parsed.data.kindWorkflowDefaults);
    if (error) return c.json({ error }, 409);
    // ONE transaction over both halves, because the old route's contract is that its body is
    // one object. `checkCommands` belongs to the Command catalog now and everything else to
    // the config blob, and committing the catalog while the policy write failed would answer
    // with a refusal over a change that had already happened - the operator reloads and finds
    // half of it applied, the half that decides which commands run.
    const commands = workflowCommandManager();
    if (!commands) {
      // Only a build with no catalog reaches this, and it cannot honour the command half of
      // the request. Refusing outright beats persisting policy and silently dropping the rest.
      if (parsed.data.checkCommands.length > 0) {
        return c.json({ error: "Command catalog unavailable" }, 503);
      }
      setWorkflowPolicy({ ...parsed.data, retention });
      return c.json(legacyWorkflowConfig());
    }
    commands.saveLegacyConfig(parsed.data.checkCommands, () => setWorkflowPolicy({ ...parsed.data, retention }));
    return c.json(legacyWorkflowConfig());
  });

  // --- Global Command catalog: what each portable workflow slot runs on this machine ---
  //
  // Fixed slots, so this family has no create and no delete: only a list, a read, and
  // one compare-and-swap replacement of a slot's whole state. The legacy config route above
  // writes through the same manager, so there is exactly one durable authority and one live
  // event whichever surface an operator used.
  const workflowCommandFailure = (
    c: Context,
    result: Exclude<WorkflowCommandMutation, { ok: true }>,
  ) => {
    const code = `workflow_command_${result.reason}`;
    if (result.reason === "invalid_recipe") return c.json({ error: c.req.param("slot") === "coderabbit"
      ? "CodeRabbit requires repository-root tuning and a supported coderabbit review command"
      : c.req.param("slot") === "inspector" ? "Local Inspector accepts a severity, timeout and run allowance without an argv recipe"
      : `${c.req.param("slot")} requires nonempty argv overrides without review tuning`, code, current: result.current }, 400);
    if (result.reason === "not_found") {
      return c.json({ error: "no such command slot", code }, 404);
    }
    return c.json({ error: result.reason.replaceAll("_", " "), code, current: result.current }, 409);
  };
  app.get("/api/workflow-commands", (c) => {
    const manager = workflowCommandManager();
    if (!manager) return c.json({ error: "Command catalog unavailable" }, 503);
    return c.json(manager.list());
  });
  app.get("/api/workflow-commands/:slot", (c) => {
    if (c.req.param("slot") === "inspector" && !featureEnabled(LOCAL_INSPECTOR_FLAG_ID)) {
      return c.json({ error: "Local Inspector preview is off" }, 404);
    }
    const manager = workflowCommandManager();
    if (!manager) return c.json({ error: "Command catalog unavailable" }, 503);
    const view = manager.get(c.req.param("slot"));
    return view ? c.json(view) : c.json({ error: "no such command slot" }, 404);
  });
  app.put("/api/workflow-commands/:slot", bodyLimit({
    maxSize: WORKFLOW_COMMAND_BODY_MAX_BYTES,
    onError: (c) => c.json({ error: "Command request is too large" }, 413),
  }), async (c) => {
    if (c.req.param("slot") === "inspector" && !featureEnabled(LOCAL_INSPECTOR_FLAG_ID)) {
      return c.json({ error: "Local Inspector preview is off" }, 404);
    }
    const manager = workflowCommandManager();
    if (!manager) return c.json({ error: "Command catalog unavailable" }, 503);
    const parsed = await parseBody(c, UpdateWorkflowCommandSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.replace(c.req.param("slot"), parsed.data);
    return result.ok ? c.json(result.view) : workflowCommandFailure(c, result);
  });
  app.post("/api/workflows", bodyLimit({
    maxSize: WORKFLOW_BODY_MAX_BYTES,
    onError: (c) => c.json({ error: "Workflow request is too large" }, 413),
  }), async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, CreateWorkflowSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.create(parsed.data);
    return result.ok ? c.json({ workflow: result.workflow, summary: result.summary }, 201) : workflowFailure(c, result);
  });
  app.get("/api/workflows/:id/versions", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const versions = manager.versions(c.req.param("id"));
    return versions ? c.json(versions) : c.json({ error: "no such workflow" }, 404);
  });
  app.get("/api/workflows/:id/versions/:version", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const versionNumber = Number(c.req.param("version"));
    if (!Number.isSafeInteger(versionNumber) || versionNumber < 1) {
      return c.json({ error: "version must be a positive integer" }, 400);
    }
    const version = manager.version(c.req.param("id"), versionNumber);
    return version ? c.json(version) : c.json({ error: "no such workflow version" }, 404);
  });
  app.get("/api/workflows/:id/versions/:version/export", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const versionNumber = Number(c.req.param("version"));
    if (!Number.isSafeInteger(versionNumber) || versionNumber < 1) {
      return c.json({ error: "version must be a positive integer" }, 400);
    }
    const exported = manager.exportVersion(c.req.param("id"), versionNumber);
    if (!exported) return c.json({ error: "no such workflow version" }, 404);
    c.header("Content-Disposition", `attachment; filename="workflow-version-${versionNumber}.json"`);
    return c.json(exported);
  });
  app.get("/api/workflows/:id", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const detail = manager.get(c.req.param("id"));
    return detail ? c.json(detail) : c.json({ error: "no such workflow" }, 404);
  });
  app.patch("/api/workflows/:id", bodyLimit({
    maxSize: WORKFLOW_BODY_MAX_BYTES,
    onError: (c) => c.json({ error: "Workflow request is too large" }, 413),
  }), async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, UpdateWorkflowSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.update(c.req.param("id"), parsed.data);
    return result.ok ? c.json({ workflow: result.workflow, summary: result.summary }) : workflowFailure(c, result, parsed.data.expectedDraftRevision);
  });
  // A built-in's round budget, the one setting it lets an operator change without Duplicate.
  // Its own route rather than a PATCH exception, so the schema itself is the proof that
  // nothing else about a built-in can be written.
  app.put("/api/workflows/:id/round-limit", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, UpdateBuiltinWorkflowRoundLimitSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.setBuiltinRoundLimit(c.req.param("id"), parsed.data.maxRepairRounds,
      undefined, parsed.data.judgeRepairPolicy);
    return result.ok ? c.json({ workflow: result.workflow, summary: result.summary }) : workflowFailure(c, result);
  });
  app.delete("/api/workflows/:id", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, ArchiveWorkflowSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.archive(c.req.param("id"), parsed.data.expectedDraftRevision);
    if (!result.ok && result.reason === "kind_default") return kindDefaultFailure(c, result.kinds, "archiving");
    return result.ok ? c.json({ workflow: result.workflow, summary: result.summary }) : workflowFailure(c, result, parsed.data.expectedDraftRevision);
  });
  app.post("/api/workflows/:id/unarchive", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, UnarchiveWorkflowSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.unarchive(c.req.param("id"), parsed.data.expectedDraftRevision);
    return result.ok ? c.json({ workflow: result.workflow, summary: result.summary }) : workflowFailure(c, result, parsed.data.expectedDraftRevision);
  });
  // Deliberately NOT `DELETE /api/workflows/:id`: that verb is spoken for by the soft archive
  // above and has been since Phase 2, so reusing it would make the destructive path reachable
  // by any older client that still means "archive" when it sends it. The two take the same
  // body, which is exactly why they must not share a route.
  app.post("/api/workflows/:id/delete", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, DeleteWorkflowSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.remove(c.req.param("id"), parsed.data.expectedDraftRevision);
    if (!result.ok && result.reason === "kind_default") return kindDefaultFailure(c, result.kinds, "deleting");
    return result.ok ? c.json({ ok: true, id: result.id }) : workflowFailure(c, result, parsed.data.expectedDraftRevision);
  });
  app.post("/api/workflows/:id/validate", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, ValidateWorkflowSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.validate(c.req.param("id"), parsed.data.expectedDraftRevision);
    if (!result.ok) return workflowFailure(c, result, parsed.data.expectedDraftRevision);
    return result.valid
      ? c.json({ valid: true, diagnostics: result.diagnostics })
      : c.json({ valid: false, diagnostics: result.diagnostics }, 422);
  });
  app.post("/api/workflows/:id/publish", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, PublishWorkflowSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.publish(c.req.param("id"), parsed.data.expectedDraftRevision, undefined, parsed.data.requestId,
      { source: "library" });
    if (!result.ok && result.reason === "validation") {
      return c.json({ error: "workflow validation failed", code: "workflow_validation", diagnostics: result.diagnostics ?? [] }, 422);
    }
    return result.ok
      ? c.json({ workflow: result.workflow, summary: result.summary, version: result.version, idempotent: result.idempotent })
      : workflowFailure(c, result, parsed.data.expectedDraftRevision);
  });

  // --- Published-version bindings and durable manual Preview runs ---
  const workflowRuntimeFailure = (
    c: Context,
    result: Exclude<WorkflowRuntimeMutation<unknown>, { ok: true }>,
  ) => {
    const status =
      result.reason === "not_found" ? 404
      : result.reason === "session_unavailable" ? 404
      : result.reason === "unsupported_mode" ? 422
      : result.reason === "stale_capture" ? 409
      : 409;
    return c.json({
      error: result.message,
      code: `workflow_${result.reason}`,
      current: result.current ?? null,
    }, status);
  };
  const workflowImageFailure = (
    c: Context,
    error: unknown,
    fallback: string,
  ) => {
    const known = error instanceof WorkflowImageEvidenceError ? error : null;
    return c.json({
      error: known?.message ?? fallback,
      code: known?.code ?? "workflow_evidence_failed",
    }, (known?.status ?? 409) as 400 | 403 | 404 | 409 | 410);
  };

  app.get("/api/workflow-bindings", (c) => {
    const manager = workflowManager();
    return manager
      ? c.json(manager.bindings())
      : c.json({ error: "Workflow manager unavailable" }, 503);
  });
  app.get("/api/sessions/:id/plan-publication", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    return c.json(manager.planPublicationContext(c.req.param("id")));
  });
  app.post("/api/workflow-bindings", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, CreateWorkflowBindingSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.createBinding(parsed.data);
    return result.ok ? c.json(result.value, 201) : workflowRuntimeFailure(c, result);
  });
  app.patch("/api/workflow-bindings/:id", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, UpdateWorkflowBindingSchema);
    if (!parsed.ok) return parsed.res;
    if (parsed.data.checkDefault && !isIntentOperator(c)) return c.json({ error: "Only the operator can change check defaults." }, 403);
    const result = manager.updateBinding(c.req.param("id"), parsed.data);
    return result.ok ? c.json(result.value) : workflowRuntimeFailure(c, result);
  });
  app.delete("/api/workflow-bindings/:id", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, ArchiveWorkflowBindingSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.archiveBinding(c.req.param("id"));
    return result.ok ? c.json(result.value) : workflowRuntimeFailure(c, result);
  });
  app.get("/api/workflow-bindings/:id/evidence", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const staged = manager.stagedEvidence(c.req.param("id"));
    return staged ? c.json(staged) : c.json({ error: "no such workflow binding" }, 404);
  });
  app.post(
    "/api/workflow-bindings/:id/evidence/coverage",
    bodyLimit({
      maxSize: WORKFLOW_EVIDENCE_COVERAGE_BODY_MAX_BYTES,
      onError: (c) => c.json({ error: "Workflow coverage request is too large" }, 413),
    }),
    async (c) => {
      const manager = workflowManager();
      if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
      const parsed = await parseBody(c, WorkflowEvidenceCoverageClaimSchema);
      if (!parsed.ok) return parsed.res;
      try {
        const staged = await manager.stageCoverage(c.req.param("id"), [parsed.data]);
        return staged ? c.json(staged) : c.json({ error: "no such workflow binding" }, 404);
      } catch (error) {
        return workflowImageFailure(c, error, "Workflow coverage could not be staged");
      }
    },
  );
  app.delete("/api/workflow-bindings/:id/evidence/coverage/:clientCriterionId", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const staged = manager.removeStagedCoverage(
      c.req.param("id"),
      c.req.param("clientCriterionId"),
    );
    return staged ? c.json(staged) : c.json({ error: "no such workflow binding" }, 404);
  });
  app.delete("/api/workflow-bindings/:id/evidence/:clientItemId", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    try {
      const staged = manager.removeStagedEvidence(
        c.req.param("id"),
        c.req.param("clientItemId"),
      );
      return staged ? c.json(staged) : c.json({ error: "no such workflow binding" }, 404);
    } catch (error) {
      return workflowImageFailure(c, error, "Remove criterion links before removing evidence");
    }
  });
  app.get("/api/sessions/:id/workflow-input-decisions", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const result = manager.completionOperatorAnswers(c.req.param("id"));
    return result.ok ? c.json(result.value) : workflowRuntimeFailure(c, result);
  });
  app.get("/api/sessions/:id/workflow-evidence", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const view = c.req.query("view") === "registered" ? "registered" : "staged";
    const id = c.req.param("id");
    const staged = view === "registered" && c.req.query("continuation") === "check"
      ? await manager.completionEvidence(id)
      : manager.stagedEvidenceForSession(id, view);
    return staged ? c.json(staged) : c.json({ error: "no such live workflow session" }, 404);
  });
  app.post(
    "/api/sessions/:id/workflow-evidence/coverage",
    bodyLimit({
      maxSize: WORKFLOW_EVIDENCE_COVERAGE_BODY_MAX_BYTES,
      onError: (c) => c.json({ error: "Workflow coverage request is too large" }, 413),
    }),
    async (c) => {
      const manager = workflowManager();
      if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
      const parsed = await parseBody(c, WorkflowEvidenceCoverageClaimSchema);
      if (!parsed.ok) return parsed.res;
      try {
        const staged = await manager.stageCoverageForSession(c.req.param("id"), [parsed.data]);
        return staged ? c.json(staged) : c.json({ error: "no such live workflow session" }, 404);
      } catch (error) {
        return workflowImageFailure(c, error, "Workflow coverage could not be staged");
      }
    },
  );
  app.delete("/api/sessions/:id/workflow-evidence/coverage/:clientCriterionId", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const staged = manager.removeStagedCoverageForSession(
      c.req.param("id"),
      c.req.param("clientCriterionId"),
    );
    return staged ? c.json(staged) : c.json({ error: "no such live workflow session" }, 404);
  });
  app.delete("/api/sessions/:id/workflow-evidence/:clientItemId", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    try {
      const staged = manager.removeStagedEvidenceForSession(
        c.req.param("id"),
        c.req.param("clientItemId"),
      );
      return staged ? c.json(staged) : c.json({ error: "no such live workflow session" }, 404);
    } catch (error) {
      return workflowImageFailure(c, error, "Remove criterion links before removing evidence");
    }
  });
  app.post("/api/workflow-bindings/:id/evidence/reattach", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, WorkflowRetainedEvidenceLocatorSchema);
    if (!parsed.ok) return parsed.res;
    try {
      return c.json(manager.reattachRetainedEvidence(c.req.param("id"), parsed.data));
    } catch (error) {
      const known = error instanceof WorkflowImageEvidenceError ? error : null;
      return c.json({
        error: known?.message ?? "Historical workflow evidence could not be staged",
        code: known?.code ?? "workflow_evidence_failed",
      }, (known?.status ?? 409) as 400 | 403 | 404 | 409 | 410);
    }
  });
  postRecovery(app, "submit", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, SubmitWorkflowSchema);
    if (!parsed.ok) return parsed.res;
    try {
      const prior = featureEnabled(WORKFLOW_INBOX_CARDS_FLAG_ID) ? manager.store.latestRunForBinding(c.req.param("id")!) : null;
      // Once enqueueSubmit creates a successor the old run can no longer offer Run again.
      const runAgain = prior?.status === "failed" && manager.store.runSummary(prior.id)?.recovery?.primary === "run-again";
      const result = manager.enqueueSubmit(c.req.param("id")!, parsed.data);
      if (!result.ok) return workflowRuntimeFailure(c, result);
      const response = c.json(
        { ...manager.presentRunResult(result.value), idempotent: result.idempotent ?? false },
        result.idempotent ? 200 : 202,
      );
      return runAgain && prior.id !== result.value.run.id
        ? { store: manager.store, result, response, runId: prior.id, move: "run-again" }
        : response;
    } catch (error) {
      return workflowImageFailure(c, error, "Workflow evidence could not be staged");
    }
  });
  app.post("/api/sessions/:id/workflow-review", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, SubmitWorkflowSchema);
    if (!parsed.ok) return parsed.res;
    const sessionId = c.req.param("id");
    const result = await manager.startBuiltinReview(sessionId, parsed.data);
    if (!result.ok) return workflowRuntimeFailure(c, result);
    const queue = queues.get(sessionId);
    if (queue) queues.setWrapupAnswer(queue.noteKey, "workflow:no-mistakes-review");
    return c.json({ ...manager.presentRunResult(result.value), idempotent: result.idempotent ?? false });
  });
  app.post("/api/workflow-bindings/:id/reattach", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, ReattachWorkflowBindingSchema);
    if (!parsed.ok) return parsed.res;
    if (workflowAuthorization(c)?.() === false) return c.json({ error: "Workflow authority changed" }, 403);
    const origin = reattachmentOrigin(c, isOperatorDashboardRequest(c));
    const result = manager.reattach(c.req.param("id"), parsed.data.sessionId, Date.now(), origin);
    return result.ok ? c.json(result.value) : workflowRuntimeFailure(c, result);
  });
  // Findings CodeRabbit could not verify are the operator's alone. Only a request that is demonstrably the
  // dashboard (same-origin, no machine token or agent credential) sees the whole record of a run; anything
  // else - an agent with its token, or a bare local client that sends neither - gets the session's view
  // of every run route. The MCP workflow routes apply the same redaction to what they proxy.
  const agentRunView: MiddlewareHandler = async (c, next) => {
    await next();
    if (!isOperatorDashboardRequest(c)) c.res = await redactUnverifiedResponse(c.res);
  };
  app.use("/api/workflow-runs", agentRunView);
  app.use("/api/workflow-runs/*", agentRunView);
  app.get("/api/workflow-runs", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const rawLimit = c.req.query("limit");
    const limit = rawLimit === undefined ? 50 : Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      return c.json({ error: "limit must be an integer from 1 through 200" }, 400);
    }
    const rawCursor = c.req.query("cursor");
    if (rawCursor && rawCursor.length > 512) {
      return c.json({ error: "cursor is invalid" }, 400);
    }
    const cursor = rawCursor ? decodeWorkflowRunCursor(rawCursor) : null;
    if (rawCursor && !cursor) return c.json({ error: "cursor is invalid" }, 400);
    const rawStatus = c.req.query("status");
    if (rawStatus && !(WORKFLOW_RUN_STATUSES as readonly string[]).includes(rawStatus)) {
      return c.json({ error: "status is invalid" }, 400);
    }
    const workflowId = c.req.query("workflowId") || undefined;
    const session = c.req.query("session") || undefined;
    if ((workflowId?.length ?? 0) > 200 || (session?.length ?? 0) > 200) {
      return c.json({ error: "filter is too long" }, 400);
    }
    return c.json(await manager.runPage({
      limit,
      cursor,
      status: rawStatus as (typeof WORKFLOW_RUN_STATUSES)[number] | undefined,
      workflowId,
      session,
    }));
  });
  app.get("/api/workflow-runs/:id/repository-queries", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const rawAfter = c.req.query("after");
    const after = rawAfter === undefined ? 0 : Number(rawAfter);
    const rawLimit = c.req.query("limit");
    const limit = rawLimit === undefined ? 20 : Number(rawLimit);
    if (!Number.isSafeInteger(after) || after < 0) {
      return c.json({ error: "after must be a non-negative event id" }, 400);
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) {
      return c.json({ error: "limit must be an integer from 1 through 20" }, 400);
    }
    const page = manager.store.repositoryQueries(c.req.param("id"), after, limit);
    return page ? c.json(page) : c.json({ error: "no such workflow run" }, 404);
  });
  app.get("/api/workflow-runs/:id/events", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const rawAfter = c.req.query("after");
    const after = rawAfter === undefined ? 0 : Number(rawAfter);
    const rawLimit = c.req.query("limit");
    const limit = rawLimit === undefined ? 200 : Number(rawLimit);
    if (!Number.isSafeInteger(after) || after < 0) {
      return c.json({ error: "after must be a non-negative event id" }, 400);
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      return c.json({ error: "limit must be an integer from 1 through 200" }, 400);
    }
    const page = manager.events(c.req.param("id"), after, limit);
    return page ? c.json(page) : c.json({ error: "no such workflow run" }, 404);
  });
  app.get("/api/workflow-runs/:id/calls", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const rawLimit = c.req.query("limit");
    const limit = rawLimit === undefined ? 200 : Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      return c.json({ error: "limit must be an integer from 1 through 200" }, 400);
    }
    const after = c.req.query("after") || null;
    if ((after?.length ?? 0) > 200) {
      return c.json({ error: "after is invalid" }, 400);
    }
    const page = manager.llmCalls(c.req.param("id"), after, limit);
    return page ? c.json(page) : c.json({ error: "no such workflow run" }, 404);
  });
  app.get("/api/workflow-runs/:id/export", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const exported = manager.exportRun(c.req.param("id"));
    if (!exported) return c.json({ error: "no such workflow run" }, 404);
    c.header("Content-Disposition", `attachment; filename="workflow-run-${c.req.param("id")}.json"`);
    return c.json(exported);
  });
  app.get("/api/workflow-runs/:id", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const result = manager.run(c.req.param("id"));
    if (result.kind === "found") {
      const detail = result.detail;
      const stageLedger = c.req.query("inbox") === "stage-ledger" && workflowStageLedgerEnabled()
        && isOperatorDashboardRequest(c) ? projectInboxStageLedger(manager, detail, "operator") : null;
      return c.json(stageLedger ? { ...detail, stageLedger } : detail);
    }
    return result.kind === "corrupt"
      ? c.json({
          error: "workflow run data is malformed",
          code: "workflow_run_corrupt",
        }, 500)
      : c.json({
          error: "no such workflow run",
          code: "workflow_run_not_found",
        }, 404);
  });
  app.get(
    "/api/workflow-runs/:id/attempts/:attemptId/command-output/:artifactId",
    (c) => {
      const manager = workflowManager();
      if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
      const rawLimit = c.req.query("limit");
      const parsed = ReadWorkflowCommandOutputSchema.safeParse({
        runId: c.req.param("id"),
        attemptId: c.req.param("attemptId"),
        artifactId: c.req.param("artifactId"),
        cursor: c.req.query("cursor") ?? null,
        ...(rawLimit === undefined ? {} : { limit: Number(rawLimit) }),
      });
      if (!parsed.success) return c.json({ error: parsed.error.message }, 400);
      try {
        // The MCP tool reads through this route on a session's behalf and marks it; the dashboard does not.
        const page = manager.readCommandOutput(parsed.data, c.req.query("audience") === "session" || !isOperatorDashboardRequest(c) ? "session" : "operator");
        return page ? c.json(page) : c.json({ error: "Command output service unavailable" }, 503);
      } catch (error) {
        const known = error instanceof CommandArtifactReadError ? error : null;
        return c.json({
          error: known?.message ?? "Retained Command output could not be read",
          code: known?.code ?? "command_output_failed",
        }, (known?.status ?? 409) as 400 | 404 | 409 | 410);
      }
    },
  );
  app.get("/api/workflow-runs/:id/images/:imageId", (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    try {
      const body = readSubmissionImageBody(
        manager.store,
        c.req.param("id"),
        c.req.param("imageId"),
      );
      c.header("Content-Type", body.image.mimeType);
      c.header("Content-Length", String(body.image.bytes));
      c.header("X-Content-Type-Options", "nosniff");
      c.header("Content-Security-Policy", "default-src 'none'; sandbox");
      c.header("Cache-Control", "private, no-store");
      return c.body(Uint8Array.from(body.data).buffer);
    } catch (error) {
      const known = error instanceof WorkflowImageEvidenceError ? error : null;
      return c.json({
        error: known?.message ?? "Workflow evidence image could not be read",
        code: known?.code ?? "workflow_evidence_failed",
      }, (known?.status ?? 409) as 400 | 403 | 404 | 409 | 410);
    }
  });
  app.post("/api/workflow-runs/:id/record-decision", bodyLimit({
    maxSize: WORKFLOW_LIMITS.eventPayloadBytes * 6 + 1024,
  }), async (c) => {
    if (!trustedLoopbackJsonRequest(c) || sessionControlActor(c.req.raw) || sessionControlCallerRefusal(c)
        || c.req.header("x-mission-operation-actor") === "foreman") {
      return c.json({ error: "Only the operator can record a workflow decision" }, 403);
    }
    if (!featureEnabled(WORKFLOW_DECISION_RECORDING_FLAG)) {
      return c.json({ error: "Workflow decision recording is turned off in Settings > Feature flags" }, 403);
    }
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, RecordWorkflowDecisionSchema);
    if (!parsed.ok) return parsed.res;
    const runId = c.req.param("id");
    if (!await authorizeWorkflowDecision({ runId, ...parsed.data })) {
      return c.json({ error: WORKFLOW_DECISION_DESKTOP_REQUIRED }, 403);
    }
    const result = manager.recordOperatorDecision(runId, parsed.data);
    return result.ok ? c.json(result.value, result.idempotent ? 200 : 201) : workflowRuntimeFailure(c, result);
  });
  // **Apply to this run** (docs/plans/editable-intent, plan section 6): adopt the conversation's
  // current intent into a run in progress that is behind. The operator's alone (contract C9); `mctl`
  // has its own door under `/dispatch`. A desktop click armed for the run's session labels the
  // adoption `desktop`; without one it is recorded as `browser` (contract C7).
  app.post("/api/workflow-runs/:id/adopt-intent", requireFeature(EDITABLE_INTENT_FLAG_ID), async (c) => {
    if (!isIntentOperator(c)) return c.json({ error: "Only the operator can apply an intent to a workflow run." }, 403);
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, IntentAdoptSchema);
    if (!parsed.ok) return parsed.res;
    const runId = c.req.param("id");
    const run = manager.store.getRun(runId);
    const sessionId = run ? manager.store.getBinding(run.bindingId)?.sessionId ?? null : null;
    const click = parsed.data.intentClick;
    const desktop = !!click && !!sessionId && await (authorizeSessionControl ?? sessionControlAuthorization())({
      requestId: click, enabled: true, sessionId, intentClick: true,
    });
    const result = manager.adoptIntent(runId, parsed.data.expectedObjectiveVersion,
      { actor: "human", surface: desktop ? "desktop" : "browser" });
    return result.ok
      ? c.json({ adoption: result.adoption, run: result.run })
      : c.json({ error: result.error }, result.status);
  });
  // The common run actions differ only in their schema, manager call and public success payload.
  function runRecovery<S extends ZodTypeAny, T>(
    schema: S,
    execute: (manager: WorkflowManager, id: string, data: TypeOf<S>, c: Context) =>
      WorkflowRuntimeMutation<T> | Promise<WorkflowRuntimeMutation<T>>,
    present: (manager: WorkflowManager, value: T) => object,
  ) {
    return async (c: Context) => {
      const manager = workflowManager();
      if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
      const parsed = await parseBody(c, schema);
      if (!parsed.ok) return parsed.res;
      if (workflowAuthorization(c)?.() === false) return c.json({ error: "Workflow authority changed" }, 403);
      const result = await execute(manager, c.req.param("id")!, parsed.data, c);
      if (!result.ok) return workflowRuntimeFailure(c, result);
      const response = c.json({ ...present(manager, result.value), idempotent: result.idempotent ?? false });
      return { store: manager.store, result, response };
    };
  }

  postRecovery(app, "resubmit", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, ResubmitWorkflowSchema);
    if (!parsed.ok) return parsed.res;
    try {
      const result = await manager.resubmit(c.req.param("id")!, parsed.data);
      if (!result.ok) return workflowRuntimeFailure(c, result);
      const response = c.json({ ...manager.presentRunResult(result.value), idempotent: result.idempotent ?? false });
      return { store: manager.store, result, response, move: resubmitMoveName(parsed.data) };
    } catch (error) {
      return workflowImageFailure(c, error, "Workflow evidence could not be staged");
    }
  });

  function evidenceLimit(message: string, maxSize = WORKFLOW_READINESS_RETRY_BODY_MAX_BYTES) {
    return bodyLimit({ maxSize, onError: (c) => c.json({ error: message }, 413) });
  }
  postRecovery(app, "recover-evidence", runRecovery(RetryWorkflowEvidenceReadinessSchema,
    (manager, id, data, c) => manager.recoverEvidence(id, c.req.param("submissionId")!, data.requestId),
    (manager, value) => manager.presentRunResult(value)),
    evidenceLimit("Workflow evidence recovery request is too large"));
  postRecovery(app, "retry-evidence-readiness", runRecovery(RetryWorkflowEvidenceReadinessSchema,
    (manager, id, data, c) => manager.retryEvidenceReadiness(id, c.req.param("submissionId")!, data.requestId),
    (manager, value) => manager.presentRunResult(value)),
    evidenceLimit("Workflow evidence readiness retry is too large"));
  postRecovery(app, "override-evidence-readiness", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, OverrideWorkflowEvidenceReadinessSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.overrideEvidenceReadiness(
      c.req.param("id")!,
      c.req.param("submissionId")!,
      parsed.data.requestId,
      parsed.data.reason,
      parsed.data.acknowledgedRisk,
    );
    if (result.ok) {
      const response = c.json({ override: result.override, idempotent: result.idempotent });
      return { store: manager.store, result, response };
    }
    switch (result.reason) {
      case "not_found":
        return c.json({
          error: "The workflow run or submission was not found.",
          code: "workflow_evidence_readiness_override_not_found",
        }, 404);
      case "policy_off":
        return c.json({
          error: "This workflow version does not enforce evidence readiness.",
          code: "workflow_evidence_readiness_override_policy_off",
        }, 409);
      case "request_conflict":
        return c.json({
          error: "That request id already names a different evidence readiness override.",
          code: "workflow_evidence_readiness_override_request_conflict",
        }, 409);
      case "conflict":
        return c.json({
          error: "This submission is no longer waiting for an evidence readiness override.",
          code: "workflow_evidence_readiness_override_conflict",
        }, 409);
    }
  }, evidenceLimit("Workflow evidence readiness override is too large", WORKFLOW_READINESS_OVERRIDE_BODY_MAX_BYTES));

  postRecovery(app, "retry", runRecovery(RetryWorkflowRunSchema,
    (manager, id, data) => manager.retry(id, data),
    (manager, value) => manager.presentRunResult(value)));
  postRecovery(app, "cancel-and-publish", runRecovery(CancelAndPublishSchema,
    (manager, id, data, c) => manager.cancelAndPublish(id, data, workflowAuthorization(c)),
    (_manager, value) => value));
  postRecovery(app, "cancel", runRecovery(CancelWorkflowRunSchema,
    (manager, id, data) => manager.cancel(id, data.requestId),
    (manager, run) => ({ run: manager.presentRun(run) })));
  postRecovery(app, "grant-rounds", runRecovery(GrantWorkflowRepairRoundsSchema,
    (manager, id, data) => manager.grantRepairRounds(id, data),
    (manager, run) => ({ run: manager.presentRun(run) })));
  postRecovery(app, "prepare-pr", runRecovery(WorkflowRunActionSchema,
    (manager, id, data) => manager.preparePr(id, data.requestId),
    (_manager, delivery) => ({ delivery })));
  app.post("/api/workflow-runs/:id/waive-inspector", async (c) => {
    if (!isOperatorDashboardRequest(c) || !isIntentOperator(c)) {
      return c.json({ error: "Only the operator dashboard can waive an Inspector review." }, 403);
    }
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, WaiveWorkflowInspectorSchema);
    if (!parsed.ok) return parsed.res;
    const { requestId, prKey, head } = parsed.data;
    const result = await manager.waiveInspector(c.req.param("id"), requestId, prKey, head);
    return result.ok ? c.json({ run: manager.presentRun(result.value), idempotent: result.idempotent ?? false })
      : workflowRuntimeFailure(c, result);
  });
  postRecovery(app, "recheck-inspector", runRecovery(RecheckWorkflowInspectorSchema,
    (manager, id, data) => data.recoverStaleGrant
      ? manager.recoverStaleInspectorGrant(id, data.requestId, data.recoverStaleGrant)
      : manager.recheckInspector(id, data.requestId, Date.now(), data.retryHead && data.retryAt
        ? { retryHead: data.retryHead, retryAt: data.retryAt } : undefined),
    (manager, run) => ({ run: manager.presentRun(run) })));
  postRecovery(app, "skip-stage", runRecovery(SkipWorkflowStageSchema,
    (manager, id, data, c) => {
      const fromHeadless = c.env?.workflowOrigin?.surface === "headless";
      return manager.skipStage(id, data, fromHeadless ? "headless" : "inbox",
        () => fromHeadless ? workflowAuthorization(c)?.() === true : !c.env?.workflowOrigin && isIntentOperator(c));
    },
    (_manager, value) => value));
  postRecovery(app, "set-nodes-disabled", runRecovery(SetWorkflowNodesDisabledSchema,
    (manager, id, data) => data.disabled && workflowStageLedgerEnabled() && isRecoveryRequestOfRun(data.requestId, id)
      ? { ok: false, reason: "conflict", message: "Stage skips are unavailable in workflow Inbox recovery." }
      : manager.setNodesDisabled(id, data),
    (manager, run) => ({ run: manager.presentRun(run) })));
  app.post("/api/workflow-runs/:id/set-persona-directive", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, SetWorkflowPersonaDirectiveSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.setPersonaDirective(c.req.param("id"), parsed.data);
    return result.ok
      ? c.json({ ...manager.presentRunResult(result.value), idempotent: result.idempotent ?? false })
      : workflowRuntimeFailure(c, result);
  });
  app.post("/api/workflow-runs/:id/remove-persona-directive", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, RemoveWorkflowPersonaDirectiveSchema);
    if (!parsed.ok) return parsed.res;
    const result = manager.removePersonaDirective(c.req.param("id"), parsed.data);
    return result.ok
      ? c.json({ ...manager.presentRunResult(result.value), idempotent: result.idempotent ?? false })
      : workflowRuntimeFailure(c, result);
  });
  postRecovery(app, "restart-full", runRecovery(RestartFullWorkflowSchema,
    (manager, id, data) => manager.restartFull(id, data),
    (manager, value) => manager.presentRunResult(value)));
  postRecovery(app, "retry-delivery", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, RetryWorkflowDeliverySchema);
    if (!parsed.ok) return parsed.res;
    const result = await manager.retryDelivery(c.req.param("id")!, parsed.data);
    if (!result.ok) return workflowRuntimeFailure(c, result);
    const response = c.json({ delivery: result.value, idempotent: result.idempotent ?? false });
    return { store: manager.store, result, response, runId: result.value.runId };
  });
  postRecovery(app, "resolve-delivery", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, ResolveWorkflowDeliverySchema);
    if (!parsed.ok) return parsed.res;
    const result = await manager.resolveDelivery(c.req.param("id")!, parsed.data);
    if (!result.ok) return workflowRuntimeFailure(c, result);
    const runId = "run" in result.value ? result.value.run.id : result.value.runId;
    const value = "run" in result.value ? manager.presentRunResult(result.value) : result.value;
    const response = c.json({ value, idempotent: result.idempotent ?? false });
    return { store: manager.store, result, response, runId, move: parsed.data.resolution };
  });
  app.post("/api/sessions/:id/workflow-completion", async (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, WorkflowCompletionClaimSchema);
    if (!parsed.ok) return parsed.res;
    try {
      return c.json(await manager.claimCompletion(c.req.param("id"), parsed.data));
    } catch (error) {
      return c.json({
        error: error instanceof Error ? error.message : String(error),
        code: error instanceof IntentProposalOpenError ? error.code : "workflow_completion_not_claimed",
        ...(error instanceof IntentProposalOpenError ? { reviewId: error.reviewId } : {}),
      }, 409);
    }
  });
  const pipelineWorkspaceUnavailable = (
    view: Awaited<ReturnType<typeof registry.resolveSessionWorkspace>>["view"],
  ): string => {
    if (!view) return "session has no working directory";
    if (view.reason === "provider_pending") return "Pipeline workspace is still pending";
    if (view.reason === "identity_conflict" || view.reason === "invalid_worktree") {
      return "Pipeline workspace identity could not be revalidated";
    }
    return "Pinned Pipeline workspace evidence is unavailable";
  };
  const resolveRouteWorkspace = async (sessionId: string) => {
    const session = registry.getSession(sessionId);
    if (session && session.workspace?.authority !== "provider") {
      return {
        root: sessionWorkspaceRoot(session),
        view: session.workspace ?? null,
        repoRoot: session.repoRoot,
      };
    }
    return registry.resolveSessionWorkspace(sessionId);
  };
  const readWorkspaceDocument = async (sessionId: string, filePath: string) => {
    const resolved = await resolveRouteWorkspace(sessionId);
    if (resolved.view?.authority === "provider" && resolved.root === null) {
      if (resolved.view.capabilities.files && resolved.view.commit && resolved.repoRoot) {
        return readGitTreeFile(resolved.repoRoot, resolved.view.commit, filePath);
      }
      throw new SessionFileError(pipelineWorkspaceUnavailable(resolved.view), 409);
    }
    if (!resolved.root) throw new SessionFileError("session has no working directory", 400);
    return readSessionFile(resolved.root, filePath);
  };
  const requireLiveWorkspace = async (sessionId: string) => {
    const resolved = await resolveRouteWorkspace(sessionId);
    if (resolved.view?.authority === "provider" && !resolved.view.capabilities.write) {
      throw new SessionFileError("Pinned Pipeline evidence is read-only", 409);
    }
    if (!resolved.root) throw new SessionFileError("session has no working directory", 400);
    return resolved.root;
  };
  app.get("/api/sessions/:id/files", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    try {
      const resolved = await resolveRouteWorkspace(session.id);
      if (resolved.view?.authority === "provider" && resolved.root === null) {
        if (!resolved.view.capabilities.files || !resolved.view.commit || !resolved.repoRoot) {
          return c.json({ error: pipelineWorkspaceUnavailable(resolved.view) }, 409);
        }
        return c.json({ files: await listGitTreeFiles(resolved.repoRoot, resolved.view.commit) });
      }
      if (!resolved.root) return c.json({ error: "session has no working directory" }, 400);
      return c.json({ files: await listSessionFiles(resolved.root, session.task ?? undefined) });
    } catch (error) {
      const known = error instanceof SessionFileError ? error : null;
      return c.json({ error: known?.message ?? "could not list session files" }, (known?.status ?? 500) as ContentfulStatusCode);
    }
  });
  app.get("/api/sessions/:id/file", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = SessionFilePathSchema.safeParse({ path: c.req.query("path") });
    if (!parsed.success) return c.json({ error: parsed.error.message }, 400);
    try {
      const document = await readWorkspaceDocument(session.id, parsed.data.path);
      // `known` is the revision the reader already holds. The open document is re-checked
      // while it is on screen, so an agent's edit re-renders without a reload, and a check
      // that found nothing new should not ship up to 2 MiB back to say so.
      const known = c.req.query("known");
      if (known && document.revision && known === document.revision) {
        return c.json({ unchanged: true, revision: document.revision });
      }
      return c.json(document);
    } catch (error) {
      const known = error instanceof SessionFileError ? error : null;
      const status = known?.status === 403 ? 403
        : known?.status === 404 ? 404
        : known?.status === 409 ? 409
        : 400;
      return c.json({ error: known?.message ?? "could not read session file" }, status);
    }
  });
  app.put(
    "/api/sessions/:id/file",
    bodyLimit({
      // JSON escaping can expand a valid 2 MiB UTF-8 document substantially. The
      // decoded byte cap is rechecked by `saveSessionFile`; this only prevents an
      // unbounded body from being buffered before validation.
      maxSize: MAX_SESSION_EDITOR_BYTES * 6 + 16 * 1024,
      onError: (c) => c.json({ ok: false, error: "file save request is too large" }, 413),
    }),
    async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, SaveSessionFileSchema);
    if (!parsed.ok) return parsed.res;
    try {
      const result = await saveSessionFile(
        await requireLiveWorkspace(session.id),
        parsed.data.path,
        parsed.data.text,
        parsed.data.expectedRevision,
      );
      if (!result.ok && result.status === 409) return c.json(result, 409);
      return c.json(result);
    } catch (error) {
      const known = error instanceof SessionFileError ? error : null;
      const status = known?.status === 403 ? 403
        : known?.status === 409 ? 409
        : known?.status === 413 ? 413
        : 400;
      return c.json({ ok: false, error: known?.message ?? "could not save session file" }, status);
    }
    },
  );
  /**
   * Which SOURCE lines a block clicked in the HTML preview covers.
   *
   * A read, and deliberately not a mutation: it answers a question about a file and writes
   * nothing. The create route is still the only way a comment comes into being, so this
   * hands the browser an anchor and the browser opens the ordinary composer on it.
   *
   * The file is re-read here rather than posted up, for two reasons. A 2 MiB document per
   * click is not a thing to put on the wire, and reading the CURRENT source is exactly what
   * turns a stale render into an honest refusal instead of a wrong line.
   *
   * `parse5` stays on this side of the wire as well, which is the other half of why this is
   * a route: a tree-constructing HTML parser has no business in the dashboard bundle.
   */
  app.post("/api/sessions/:id/html-block-anchor", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, HtmlBlockAnchorSchema);
    if (!parsed.ok) return parsed.res;
    let document: Awaited<ReturnType<typeof readSessionFile>>;
    try {
      document = await readWorkspaceDocument(session.id, parsed.data.path);
    } catch (error) {
      const known = error instanceof SessionFileError ? error : null;
      const status = known?.status === 403 ? 403
        : known?.status === 404 ? 404
        : known?.status === 409 ? 409
        : 400;
      return c.json({ error: known?.message ?? "could not read session file" }, status);
    }
    if (document.text === null) {
      return c.json({ error: document.error ?? "this file has no source to anchor to" }, 400);
    }
    // A resolvable path is NOT proof the render is current, and this is the case that looks
    // like success: an edit that rewrites a paragraph in place leaves the tree the same
    // shape, so the stale path still walks to an element - a different one than the reader
    // clicked, quoting words they never saw. The revision the preview was built from settles
    // it, because only the daemon knows which one it just read. Same refusal as a path that
    // no longer walks: the remedy is the same reload.
    if (parsed.data.revision !== undefined && parsed.data.revision !== document.revision) {
      return c.json({ error: HTML_BLOCK_STALE_REASON }, 409);
    }
    const resolved = resolveHtmlBlockAnchor(document.text, parsed.data.blockPath);
    // 409, not 400: the request was well formed and the answer is that the file moved under
    // the render it was taken from. That is a conflict the reader resolves by reloading.
    if (!resolved.ok) return c.json({ error: resolved.reason }, 409);
    return c.json({
      startLine: resolved.startLine,
      endLine: resolved.endLine,
      quote: resolved.quote,
      blockPath: parsed.data.blockPath,
      blockQuote: resolved.blockQuote,
      revision: document.revision,
    });
  });

  /** The inverse read: locate a stored source range in the current rendered HTML tree. */
  app.post("/api/sessions/:id/html-block-target", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, HtmlBlockTargetSchema);
    if (!parsed.ok) return parsed.res;
    let document: Awaited<ReturnType<typeof readSessionFile>>;
    try {
      document = await readWorkspaceDocument(session.id, parsed.data.path);
    } catch (error) {
      const known = error instanceof SessionFileError ? error : null;
      const status = known?.status === 403 ? 403
        : known?.status === 404 ? 404
        : known?.status === 409 ? 409
        : 400;
      return c.json({ error: known?.message ?? "could not read session file" }, status);
    }
    if (document.text === null) {
      return c.json({ error: document.error ?? "this file has no source to locate" }, 400);
    }
    if (parsed.data.revision !== undefined && parsed.data.revision !== document.revision) {
      return c.json({ error: HTML_BLOCK_STALE_REASON }, 409);
    }
    const resolved = resolveHtmlBlockPath(
      document.text,
      parsed.data.startLine,
      parsed.data.endLine,
      parsed.data.quote,
      parsed.data.blockPath,
      parsed.data.blockQuote,
    );
    if (!resolved.ok) return c.json({ error: resolved.reason }, 409);
    return c.json({ blockPath: resolved.blockPath, revision: document.revision });
  });

  // ---- line comments in the Files workspace ----
  //
  // Two roots on purpose. Session-scoped operations - listing a file's threads, reordering
  // the review - key on the session, because that is what a review belongs to (decision 2).
  // Thread-scoped operations key on the thread id, which is a uuid and globally unique, and
  // the manager resolves the session from it rather than trusting a second copy in the URL.
  //
  // `short_id` is deliberately not a route key anywhere here: it is unique PER SESSION, so
  // resolving one without a session could reach another session's thread. Phase 4's reply
  // route resolves it inside a session it already established through `findSessionByEnv`.
  /** 503 rather than a route-built manager: see the parameter's declaration for why. */
  const fileCommentsUnavailable = (c: Context) =>
    fileComments ? null : c.json({ error: "file comments are not available" }, 503);
  /** Map the manager's refusals onto HTTP; anything else is a real 500 and stays one. */
  const fileCommentFailure = (c: Context, error: unknown) => {
    if (error instanceof FileCommentError) {
      return c.json({ error: error.message }, error.status as ContentfulStatusCode);
    }
    if (error instanceof SessionFileError) {
      return c.json({ error: error.message }, error.status as ContentfulStatusCode);
    }
    throw error;
  };
  const fileCommentWorkspaceUnavailable = async (c: Context, threadId: string) => {
    const thread = fileComments?.get(threadId);
    if (!thread || !registry.getSession(thread.sessionId)) return null;
    try {
      await requireLiveWorkspace(thread.sessionId);
      return null;
    } catch (error) {
      return fileCommentFailure(c, error);
    }
  };

  app.get("/api/sessions/:id/file-comments", (c) => {
    const unavailable = fileCommentsUnavailable(c);
    if (unavailable) return unavailable;
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const path = c.req.query("path");
    return c.json({ threads: fileComments!.list(session.id, path || undefined) });
  });

  app.post("/api/sessions/:id/file-comments", async (c) => {
    const unavailable = fileCommentsUnavailable(c);
    if (unavailable) return unavailable;
    const parsed = await parseBody(c, CreateFileCommentSchema);
    if (!parsed.ok) return parsed.res;
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    try {
      await requireLiveWorkspace(session.id);
      return c.json({
        thread: fileComments!.create({ sessionId: c.req.param("id"), ...parsed.data }),
      });
    } catch (error) {
      return fileCommentFailure(c, error);
    }
  });

  app.post("/api/sessions/:id/file-comments/reorder", async (c) => {
    const unavailable = fileCommentsUnavailable(c);
    if (unavailable) return unavailable;
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, ReorderFileCommentsSchema);
    if (!parsed.ok) return parsed.res;
    try {
      await requireLiveWorkspace(session.id);
      return c.json({ threads: fileComments!.reorder(session.id, parsed.data.order) });
    } catch (error) {
      return fileCommentFailure(c, error);
    }
  });

  app.get("/api/file-comments/:id", (c) => {
    const unavailable = fileCommentsUnavailable(c);
    if (unavailable) return unavailable;
    // The whole thread, messages UNCAPPED: this is the route a surface reaches for when
    // `messageCount` told it the frame it holds was a tail, so it reads through the
    // full-history loader rather than the capped one every frame uses.
    const thread = fileComments!.getFull(c.req.param("id"));
    if (!thread) return c.json({ error: "no such comment thread" }, 404);
    return c.json({ thread });
  });

  // One route, not the status route composed with the reorder route. Those are two HTTP
  // requests, and a second submit landing between them takes the same queue position.
  app.post("/api/file-comments/:id/queue", async (c) => {
    const unavailable = fileCommentsUnavailable(c);
    if (unavailable) return unavailable;
    const workspaceUnavailable = await fileCommentWorkspaceUnavailable(c, c.req.param("id"));
    if (workspaceUnavailable) return workspaceUnavailable;
    try {
      const thread = fileComments!.queue(c.req.param("id"));
      // Line by line: the composer's Send, a person submitting a line comment to the agent.
      if (achievementOperatorRequest(c)) noteAchievementSignal({ type: "achieved", key: "line-by-line" });
      return c.json({ thread });
    } catch (error) {
      return fileCommentFailure(c, error);
    }
  });

  app.post("/api/file-comments/:id/messages", async (c) => {
    const unavailable = fileCommentsUnavailable(c);
    if (unavailable) return unavailable;
    const workspaceUnavailable = await fileCommentWorkspaceUnavailable(c, c.req.param("id"));
    if (workspaceUnavailable) return workspaceUnavailable;
    const parsed = await parseBody(c, AppendFileCommentMessageSchema);
    if (!parsed.ok) return parsed.res;
    try {
      // "human", from the literal the schema pins - never a value carried in from the
      // request. An agent reply is phase 4's, through its own token-guarded `/mcp/*` route;
      // this door is a person typing in a thread.
      const message = fileComments!.appendMessage(
        c.req.param("id"),
        parsed.data.author,
        parsed.data.body,
      );
      return c.json({ message, thread: fileComments!.get(c.req.param("id")) });
    } catch (error) {
      return fileCommentFailure(c, error);
    }
  });

  app.post("/api/file-comment-messages/:id", async (c) => {
    const unavailable = fileCommentsUnavailable(c);
    if (unavailable) return unavailable;
    const messageSession = fileComments!.messageSession(c.req.param("id"));
    if (messageSession) {
      try {
        await requireLiveWorkspace(messageSession);
      } catch (error) {
        return fileCommentFailure(c, error);
      }
    }
    const parsed = await parseBody(c, EditFileCommentMessageSchema);
    if (!parsed.ok) return parsed.res;
    try {
      return c.json({ thread: fileComments!.editMessage(c.req.param("id"), parsed.data.body) });
    } catch (error) {
      return fileCommentFailure(c, error);
    }
  });

  app.post("/api/file-comments/:id/read", async (c) => {
    const unavailable = fileCommentsUnavailable(c);
    if (unavailable) return unavailable;
    const workspaceUnavailable = await fileCommentWorkspaceUnavailable(c, c.req.param("id"));
    if (workspaceUnavailable) return workspaceUnavailable;
    try {
      return c.json({ thread: fileComments!.markRead(c.req.param("id")) });
    } catch (error) {
      return fileCommentFailure(c, error);
    }
  });

  // Phase 2's resolve control posts here. `addressed` gets no route at all - see
  // `SetFileCommentStatusSchema` and `FileCommentManager.markAddressed`.
  app.post("/api/file-comments/:id/status", async (c) => {
    const unavailable = fileCommentsUnavailable(c);
    if (unavailable) return unavailable;
    const workspaceUnavailable = await fileCommentWorkspaceUnavailable(c, c.req.param("id"));
    if (workspaceUnavailable) return workspaceUnavailable;
    const parsed = await parseBody(c, SetFileCommentStatusSchema);
    if (!parsed.ok) return parsed.res;
    try {
      return c.json({ thread: fileComments!.setStatus(c.req.param("id"), parsed.data.status) });
    } catch (error) {
      return fileCommentFailure(c, error);
    }
  });

  app.delete("/api/file-comments/:id", async (c) => {
    const unavailable = fileCommentsUnavailable(c);
    if (unavailable) return unavailable;
    const workspaceUnavailable = await fileCommentWorkspaceUnavailable(c, c.req.param("id"));
    if (workspaceUnavailable) return workspaceUnavailable;
    // Wrapped now that `delete` carries the lifetime guard: a stale dashboard holding the id
    // of a thread whose session ended gets that guard's 409, not an opaque 500.
    try {
      if (!fileComments!.delete(c.req.param("id"))) {
        return c.json({ error: "no such comment thread" }, 404);
      }
    } catch (error) {
      return fileCommentFailure(c, error);
    }
    return c.json({ ok: true });
  });


  // ---- the walkthrough: one comment at a time, with exactly one turn outstanding ----
  //
  // Session-scoped, because a review belongs to a session (decision 2) and there is exactly one
  // per session - which is also why `file_comment_reviews` is keyed by `session_id` rather than
  // by an id of its own. Reorder is NOT redeclared here: phase 1's
  // `POST /api/sessions/:id/file-comments/reorder` is the queue's order, and a review that
  // owned a second reordering door would be a second source of truth about the same column.
  app.get("/api/sessions/:id/file-comment-review", (c) => {
    const unavailable = fileCommentsUnavailable(c);
    if (unavailable) return unavailable;
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    return c.json({
      review: registry.fileCommentReview(session.id),
      progress: progressOf(
        fileComments!.list(session.id),
        registry.fileCommentReview(session.id).startedAt,
      ),
    });
  });

  app.post("/api/sessions/:id/file-comment-review", async (c) => {
    const unavailable = fileCommentsUnavailable(c);
    if (unavailable) return unavailable;
    if (!fileCommentWalkthrough) {
      return c.json({ error: "the review walkthrough is not available" }, 503);
    }
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, FileCommentReviewControlSchema);
    if (!parsed.ok) return parsed.res;
    try {
      await requireLiveWorkspace(session.id);
    } catch (error) {
      return fileCommentFailure(c, error);
    }
    // `start` covers resume: see the schema for why those are one action and not two.
    const review = parsed.data.action === "start"
      ? fileCommentWalkthrough.start(session.id)
      : parsed.data.action === "pause"
      ? fileCommentWalkthrough.pause(session.id, parsed.data.reason ?? null)
      : fileCommentWalkthrough.dismissPauseReason(session.id);
    return c.json({ review });
  });

  // The "Open in" menu: every registered target, and whether THIS machine can use it.
  // Availability is answered here rather than in the browser because it is a question
  // about the daemon's host - which is not the machine the dashboard is necessarily
  // being viewed from.
  app.get("/api/open-targets", async (c) => c.json({ targets: await openTargetViews() }));
  // Hand one checkout file to an application outside Mission Control.
  //
  // A POST, not a GET, and it deliberately does NOT stream the file back: the daemon
  // launches a local application against a local path, so nothing about the checkout
  // crosses the HTTP boundary. Serving the bytes instead would put checkout-controlled
  // HTML on the daemon's own origin, where its scripts would reach every action route
  // on this port.
  app.post("/api/sessions/:id/file/open", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, OpenSessionFileSchema);
    if (!parsed.ok) return parsed.res;
    try {
      const file = await resolveSessionFilePath(
        await requireLiveWorkspace(session.id),
        parsed.data.path,
      );
      const result = await openFile(parsed.data.target, file);
      const body = {
        ok: result.ok,
        target: parsed.data.target,
        label: result.label,
        detail: result.detail,
        ...(result.error ? { error: result.error } : {}),
      };
      return result.ok ? c.json(body) : c.json(body, result.status as 409 | 502 | 504);
    } catch (error) {
      const known = error instanceof SessionFileError ? error : null;
      const status = known?.status === 403 ? 403
        : known?.status === 404 ? 404
        : known?.status === 409 ? 409
        : 400;
      return c.json({ ok: false, error: known?.message ?? "could not open session file" }, status);
    }
  });
  // --- The archive library ---
  //
  // Thin adapters over `ArchiveManager`. Nothing here touches the store, the
  // filesystem, or a path: a request names an opaque archive key and an opaque artifact id,
  // and the manager is the only thing that turns either into a file. That is what makes
  // "never accept a path from the browser" a property of the design rather than a rule each
  // of these routes has to remember.
  const archiveLibrary = (): ArchiveManager | null => archives ?? null;

  app.get("/api/archives", (c) => {
    const library = archiveLibrary();
    if (!library) return c.json({ error: "archive library unavailable" }, 503);
    const parsed = ArchiveSearchQuerySchema.safeParse({
      q: c.req.query("q"),
      producer: c.req.query("producer"),
      session: c.req.query("session"),
      repo: c.req.query("repo"),
      agent: c.req.query("agent"),
      kind: c.req.query("kind"),
      status: c.req.query("status"),
      from: c.req.query("from"),
      to: c.req.query("to"),
      cursor: c.req.query("cursor"),
      limit: c.req.query("limit"),
    });
    if (!parsed.success) return c.json({ error: parsed.error.message }, 400);
    const query = parsed.data;
    return c.json(
      library.list({
        q: query.q ?? null,
        producer: query.producer ?? null,
        session: query.session ?? null,
        repo: query.repo ?? null,
        agent: query.agent ?? null,
        kind: query.kind ?? null,
        status: query.status ?? null,
        from: query.from ?? null,
        to: query.to ?? null,
        cursor: query.cursor ?? null,
        limit: query.limit ?? ARCHIVE_SEARCH_LIMITS.defaultLimit,
      }),
    );
  });

  app.get("/api/archives/:archiveKey", (c) => {
    const library = archiveLibrary();
    if (!library) return c.json({ error: "archive library unavailable" }, 503);
    const detail = library.detail(c.req.param("archiveKey"));
    return detail ? c.json(detail) : c.json({ error: "no such archive" }, 404);
  });

  // Rename only this machine's catalog entry. The immutable manifest and every archived
  // byte stay untouched; `ArchiveManager` persists the display name beside the library so
  // rebuilding the disposable index does not lose it.
  app.patch("/api/archives/:archiveKey", async (c) => {
    const library = archiveLibrary();
    if (!library) return c.json({ error: "archive library unavailable" }, 503);
    const parsed = await parseBody(c, RenameArchiveSchema);
    if (!parsed.ok) return parsed.res;
    try {
      return c.json(await library.renameArchive(c.req.param("archiveKey"), parsed.data.title));
    } catch (error) {
      const failure = archiveErrorStatus(error);
      return c.json({ ok: false, error: failure.message }, failure.status);
    }
  });

  // One archived file's bytes.
  //
  // ALWAYS an attachment, including the HTML report, and that is the same decision the
  // session-file routes make one screen above: archived HTML is content somebody else wrote,
  // and serving it inline would put it on the daemon's own origin where its scripts would
  // reach every action route on this port. A reader that wants to display it fetches the
  // text and renders it in a sandboxed frame, which `Content-Disposition` does not affect.
  // The content type comes from the archive path's extension through a closed table, never
  // from the manifest's claim, and `nosniff` stops a browser from improving on it.
  app.get("/api/archives/:archiveKey/artifacts/:artifactId", async (c) => {
    const library = archiveLibrary();
    if (!library) return c.json({ error: "archive library unavailable" }, 503);
    try {
      // The manager returns an OPEN handle, not a path, and the length comes from `fstat` on
      // that same handle. Reopening by name here would reintroduce the window between "this
      // path is safe" and "these are the bytes": swap the verified file for a symlink in
      // between and the daemon would serve whatever it points at, under this archive's own
      // content type, with a Content-Length describing different bytes entirely.
      const file = await library.artifactBody(c.req.param("archiveKey"), c.req.param("artifactId"));
      const handle = file.handle;
      c.header("Content-Type", file.view.mediaType);
      c.header("Content-Length", String(file.bytes));
      c.header("Content-Disposition", `attachment; filename="${file.fileName}"`);
      c.header("X-Content-Type-Options", "nosniff");
      c.header("Content-Security-Policy", "default-src 'none'; sandbox");
      c.header("Cache-Control", "no-store");
      return c.body(
        Readable.toWeb(handle.createReadStream({ autoClose: true })) as unknown as ReadableStream,
      );
    } catch (error) {
      const failure = archiveErrorStatus(error);
      return c.json({ error: failure.message }, failure.status);
    }
  });

  // Hand one archived file to an application outside Mission Control. A POST for the reason
  // the session-file twin is: the daemon launches a local application against a local path,
  // and nothing about the file crosses this boundary.
  app.post("/api/archives/:archiveKey/artifacts/:artifactId/open", async (c) => {
    const library = archiveLibrary();
    if (!library) return c.json({ error: "archive library unavailable" }, 503);
    const parsed = await parseBody(c, OpenArchiveArtifactSchema);
    if (!parsed.ok) return parsed.res;
    try {
      const result = await library.openArtifact(
        c.req.param("archiveKey"),
        c.req.param("artifactId"),
        parsed.data.target,
      );
      const body = {
        ok: result.ok,
        target: parsed.data.target,
        label: result.label,
        detail: result.detail,
        ...(result.error ? { error: result.error } : {}),
      };
      return result.ok ? c.json(body) : c.json(body, result.status as 409 | 502 | 504);
    } catch (error) {
      const failure = archiveErrorStatus(error);
      return c.json({ ok: false, error: failure.message }, failure.status);
    }
  });

  // Delete one local bundle. The body echoes the key in the URL and a mismatch is refused
  // before any path is resolved - see `DeleteArchiveSchema` for why that is not
  // redundant. This removes a local file and its rows; it touches no task, no session, and
  // nothing outside this machine.
  app.delete("/api/archives/:archiveKey", async (c) => {
    const library = archiveLibrary();
    if (!library) return c.json({ error: "archive library unavailable" }, 503);
    const parsed = await parseBody(c, DeleteArchiveSchema);
    if (!parsed.ok) return parsed.res;
    // A report published under this archive no longer has one once its bundle is gone: its card
    // offers Publish as scout again rather than an Open archive that leads nowhere. Checked after
    // every attempt, including one that failed after the bundle was already moved to the trash
    // (a cleanup failure), and conditional and queued with that report's Publish: a bundle still
    // present, or one a publish recreated meanwhile, keeps its key. A failure of this check is
    // healed at the next startup and never replaces the delete's own answer.
    const reconcileReport = () => reports?.reconcilePublishedArchives((key) => library.archivePresent(key), [c.req.param("archiveKey")])
      .catch((error: unknown) => console.warn("[mission-control] could not update reports for a deleted archive:", error));
    try {
      const result = await library.delete(c.req.param("archiveKey"), parsed.data.confirmArchiveKey);
      await reconcileReport();
      return c.json(result);
    } catch (error) {
      await reconcileReport();
      const failure = archiveErrorStatus(error);
      return c.json({ ok: false, error: failure.message }, failure.status);
    }
  });

  // Which terminals this HOST can open a window in. Same reasoning as `/api/open-targets`:
  // it is a question about the daemon's machine, not about the one the dashboard is being
  // viewed from, and unavailable backends are RETURNED with their sentence rather than
  // filtered out - an empty menu cannot distinguish "none installed" from "did not look".
  const readSystemDefaultTerminal = systemDefaultTerminal ?? (() => systemDefaultEmulator({
    platform: process.platform,
    home: process.env.HOME || homedir(),
    run: (bin, args, opts) => runCommand(bin, args, opts),
    emulators: configuredTerminalTargetDeps.emulators,
  }));
  app.get("/api/terminal-targets", async (c) => {
    // try/await, not `.catch`: a reader that throws before returning a promise must still
    // leave the catalog answering, just without a default marked.
    let systemDefault: EmulatorId | null = null;
    try {
      systemDefault = await readSystemDefaultTerminal();
    } catch {
      systemDefault = null;
    }
    const targets = terminalTargetViews(configuredTerminalTargetDeps).map((view) =>
      view.id === systemDefault ? { ...view, systemDefault: true } : view);
    return c.json({ targets });
  });
  // Non-spawning recheck. Resource ownership is independent of task/workflow continuity.
  app.get("/api/sessions/:id/launch", (c) => {
    const session = registry.getSession(c.req.param("id"));
    try {
      const attempts = recheckManagedResumes().filter((status) =>
        status.lease.sourceSessionId === c.req.param("id") || (session && status.lease.conversation === resumeConversation(session)));
      if (!session && attempts.length === 0) return c.json({ error: "no such session or managed resume" }, 404);
      return c.json({ attempts: attempts.map((status) => ({ id: status.lease.id, state: status.state,
        deadline: status.deadline, owner: status.owner, detail: resumeLeaseDiagnostic(status) })) });
    } catch {
      return c.json({ error: "Managed resume records need inspection; uncertain environments are retained and no terminal was started" }, 409);
    }
  });
  // Open a terminal on a session's checkout: a shell, or the session's own agent CLI.
  // Both payloads use the backend the operator selected; only their daemon-owned argv differs.
  app.post("/api/sessions/:id/launch", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, LaunchSessionTerminalSchema);
    if (!parsed.ok) return parsed.res;
    const { backend, payload } = parsed.data;

    if (payload === "agent") {
      if (session.managedEpisode?.disposition) return c.json({ok:false,error:"The episode is ending"},409);
      const reserved = transferForNote(noteKeyFor(session));
      if (reserved) return c.json({ ok: false, error: "This conversation is already being handed over. Check its transfer in Sitrep", transfer: transferSummary(reserved) }, 409);
      if (transferRetiredSource(session.id)) return c.json({ ok: false, error: "This source has already continued in terminal. Focus its successor or check the transfer in Sitrep" }, 409);
      // The daemon owns this rule and the browser reads the SAME predicate to shape the
      // button. A session with a live pane is focusable, and resuming beside it would put
      // a second process on one conversation file - so this refuses and names the action
      // that does work, rather than doing something the operator did not ask for.
      const action = agentLaunchAction(session);
      if (action === "focus") {
        return c.json(
          { ok: false, error: "this session already has a terminal - focus it instead" },
          409,
        );
      }
      if (action === "handoff") {
        let workspaceRoot: string;
        try {
          workspaceRoot = await requireLiveWorkspace(session.id);
        } catch (error) {
          const known = error instanceof SessionFileError ? error : null;
          return c.json(
            { ok: false, error: known?.message ?? "Pipeline workspace is unavailable" },
            409,
          );
        }
        const handedOff = await handoffSession({ ...session, cwd: workspaceRoot }, backend);
        const body = handedOff.ok
          ? {
              ok: true,
              backend,
              label: handedOff.label,
              homeName: handedOff.homeName,
              sessionId: handedOff.sessionId,
              launchOutcome: handedOff.launchOutcome,
              resumeLeaseId: handedOff.resumeLeaseId,
              transfer: handedOff.transfer,
            }
          : { ok: false, backend, label: handedOff.label, error: handedOff.error, transfer: handedOff.transfer };
        return handedOff.ok ? c.json(body) : c.json(body, 409);
      }
      if (action !== "resume") {
        return c.json({ ok: false, error: agentLaunchBlockedReason(session) }, 409);
      }
      let workspaceRoot: string;
      try {
        workspaceRoot = await requireLiveWorkspace(session.id);
      } catch (error) {
        const known = error instanceof SessionFileError ? error : null;
        return c.json(
          { ok: false, error: known?.message ?? "Pipeline workspace is unavailable" },
          409,
        );
      }
      const continuity = registry.listTasks().some((task) => task.sessionId === session.id && isActiveTask(task.status))
        || Boolean(workflows?.store.activeBindingsForNote(noteKeyFor(session)).length);
      if (continuity) {
        const result = await handoffSession({ ...session, cwd: workspaceRoot }, backend);
        return c.json(result, result.ok ? 200 : 409);
      }
      if (agentResumeClaims.has(session.id)) {
        return c.json({ ok: false, error: "this conversation is already being resumed" }, 409);
      }

      // With the mode the session was last observed in, so the resumed CLI starts where
      // the operator left it - the same carry the embedded handoff makes, and null when
      // nobody measured one, which renders no flag rather than a guess.
      agentResumeClaims.add(session.id);
      let prepared: PreparedResume;
      try {
        prepared = await prepareResume({ ...session, cwd: workspaceRoot });
      } catch (error) {
        agentResumeClaims.delete(session.id);
        const message = error instanceof Error ? error.message : String(error);
        return c.json({ ok: false, backend, error: message }, 409);
      }
      const task =
        registry
          .listTasks()
          .find(
            (candidate) =>
              candidate.sessionId === session.id &&
              isActiveTask(candidate.status),
          ) ?? null;
      let result;
      try {
        if (task) {
          if (session.runtime === "sdk") clearSdkSessionTask(session.id);
          // Before launch: the old session's pending `session_remove` must not settle work
          // that is transferring to the replacement process.
          registry.upsertTask({ ...task, sessionId: null, updatedAt: Date.now() });
        }
      } catch {
        // Still preparation-owned: no managed launcher has taken the lease yet.
        agentResumeClaims.delete(session.id);
        if (prepared.dispose()) {
          if (task) tasks.settleAfterFailedHandoff(task.id);
          return c.json({ ok: false, backend, error: "Managed resume could not record its launch intent. No terminal was started; recheck launch status before trying again." }, 409);
        }
        return c.json({ ok: false, backend, error: `Managed resume ${prepared.lease.id} has an unknown launch outcome. Its environment is retained; recheck launch status before trying again.` }, 504);
      }
      try {
        result = await launchManagedAgentTerminal(backend, { name: session.name, prepared }, terminalLauncher);
      } catch (error) {
        agentResumeClaims.delete(session.id);
        if (error instanceof TerminalLaunchError && !error.outcomeUnknown) {
          if (task) tasks.settleAfterFailedHandoff(task.id);
          return c.json({ ok: false, backend, resumeLeaseId: prepared.lease.id, launchOutcome: "refused",
            error: `${error.message}. No terminal was started; recheck launch status before trying again.` }, 409);
        }
        return c.json({ ok: false, backend, error: `Managed resume ${prepared.lease.id} has an unknown launch outcome. Its environment is retained; recheck launch status before trying again.` }, 504);
      }
      if (task && (result.ok || result.status === 504)) {
        const current = registry.getTask(task.id);
        if (current) {
          registry.upsertTask({
            ...current,
            // `?? null`, never `?? current.homeName`. The launcher reports null when the
            // backend produced no durable home (an emulator tab), and keeping the OLD name
            // there would be the same bug by a different route: that home belonged to the
            // agent that exited, so a restart would read it as gone and reclaim a worktree
            // the resumed CLI is working in. Null means "could not tell", and only `false`
            // reclaims - see `TerminalLaunchOutcome.homeName` and `homeAlive`.
            homeName: result.homeName ?? null,
            homeBackend: backend,
            terminalResourceId: result.terminalResourceId ?? null,
            terminalLaunch: null,
            updatedAt: Date.now(),
          });
          if (result.ok && result.terminalResourceId?.startsWith("emulator:")) {
            const home = { homeName: result.homeName ?? session.name, homeBackend: backend,
              terminalResourceId: result.terminalResourceId, launchProcess: result.launchProcess,
              launchStateHome: result.launchStateHome };
            const observed = await defaultHandoffDeps.waitForSessionAtCwd(workspaceRoot, 30_000);
            if (observed) await registry.adoptTerminalLaunch(task.id, home, observed);
          }
        }
      } else if (!result.ok) {
        agentResumeClaims.delete(session.id);
        if (task) tasks.settleAfterFailedHandoff(task.id);
      }
      const body = {
        ok: result.ok,
        backend,
        label: result.label,
        resumeLeaseId: prepared.lease.id,
        launchOutcome: result.ok ? "launched" : result.status === 504 ? "unknown" : "refused",
        ...(result.error ? { error: result.error } : {}),
      };
      return result.ok ? c.json(body) : c.json(body, result.status as 404 | 409 | 502 | 504);
    }

    const noCheckout = shellLaunchBlockedReason(session);
    if (noCheckout) return c.json({ ok: false, error: noCheckout }, 400);
    let shellRoot: string;
    try {
      shellRoot = await requireLiveWorkspace(session.id);
    } catch (error) {
      const known = error instanceof SessionFileError ? error : null;
      return c.json({ ok: false, error: known?.message ?? "Pipeline workspace is unavailable" }, 409);
    }

    // From the DAEMON's own environment, never the checkout. A repo-supplied shell would
    // be arbitrary code execution on this host from a button labelled "Terminal".
    //
    // `-l` because the README calls this a LOGIN shell, and without it the promise is
    // false in a way an operator feels immediately: bash and zsh skip their login startup
    // files, so PATH, nvm/rbenv shims and prompt all differ from the terminal that person
    // opens by hand - in a window that exists to run the same commands they would. Every
    // shell this can resolve to (bash, zsh, fish, ksh, dash, csh/tcsh) accepts `-l`.
    const argv = [process.env.SHELL || FIXED_OS_EXECUTABLES.sh, "-l"];
    const result = await terminalLauncher(backend, { name: session.name, cwd: shellRoot, argv });
    const body = {
      ok: result.ok,
      backend,
      label: result.label,
      ...(result.error ? { error: result.error } : {}),
    };
    return result.ok ? c.json(body) : c.json(body, result.status as 404 | 409 | 502 | 504);
  });
  app.get("/api/reviews", (c) => c.json(registry.reviewList()));
  // One review by id, settled or not: the earlier version of a revised plan form, which leaves
  // the live snapshot at the next restart. The registry copy first, for what it derives.
  app.get("/api/reviews/:id", (c) => {
    const id = c.req.param("id");
    const review = registry.getReview(id) ?? loadReview(id);
    return review ? c.json(review) : c.json({ error: "no such review" }, 404);
  });
  // Every task read applies the one shaping reader rule: a record left by an earlier launch
  // describes another session and is not returned.
  app.get("/api/tasks", (c) => c.json(tasks.list().map(taskShapingForReads)));
  app.get("/api/tasks/sessionless-failures", requireFeature(SESSIONLESS_FAILED_TASK_HISTORY_FLAG_ID), (c) => {
    const query = c.req.query();
    if (Object.keys(query).length === 0) return c.json(sessionlessFailedTaskPage(null));
    const cursor = SessionlessFailedTaskCursorSchema.safeParse(query);
    if (!cursor.success) return c.json({ error: "Invalid failed task cursor" }, 400);
    return c.json(sessionlessFailedTaskPage(cursor.data));
  });
  app.get("/api/tasks/:id/plan-dependencies", (c) => {
    const task = tasks.get(c.req.param("id"));
    return task ? c.json(taskPlanDependencyRequirements(task)) : c.json({ error: "no such task" }, 404);
  });
  // Git repos under the workspace roots - the pickable bases for a new dispatch. Answers
  // from the last scan and rescans behind it; `?rescan=1` waits for a scan started after the
  // request instead. The header orders scans, so a browser holding two answers keeps the
  // newer one rather than whichever arrived last.
  app.get("/api/repos", async (c) => {
    try {
      const { repos, scannedAt, identity } = await listReposScan({ rescan: c.req.query("rescan") === "1" });
      c.header(REPOS_SCANNED_AT_HEADER, String(scannedAt));
      c.header(REPO_INDEX_IDENTITY_HEADER, identity);
      return c.json(repos);
    } catch (error) {
      return scanUnavailableAnswer(c, error);
    }
  });

  // The machine-local source of those workspace roots. The environment remains the
  // launch-time authority; when present, the view says so and the saved list is read-only.
  const applyRepoIndexSettings: typeof setRepoIndexConfig = patch => {
    const result = setRepoIndexConfig(patch);
    announceRepoIndexChanged(registry);
    return result;
  };
  app.get("/api/repo-index", async (c) => c.json(await repoIndexView()));
  app.put("/api/repo-index", async (c) => {
    const override = repositoryIndexEnvironmentOverride();
    if (override) {
      return c.json({
        error: `Repository index directories are read-only while ${override.variable} is set.`,
      }, 409);
    }
    const parsed = await parseBody(c, RepoIndexUpdateSchema);
    if (!parsed.ok) return parsed.res;
    const { revision, ...patch } = parsed.data;
    if (revision !== appConfigRevision(APP_CONFIG_ENTRIES.repoIndex)) {
      return c.json({ error: "Repository index changed. Review the current directories and try again." }, 409);
    }
    try {
      applyRepoIndexSettings(patch);
    } catch (error) {
      if (error instanceof RepoIndexConfigError) {
        return c.json({ error: error.message }, 400);
      }
      throw error;
    }
    // The save is persisted from here on, so nothing below may answer as if it failed - a
    // client told "rejected" would keep showing the directories it just replaced.
    return c.json(await repoIndexView());
  });
  app.post("/api/repo-index/rescan", async (c) => {
    invalidateReposCache();
    return c.json(await repoIndexView());
  });

  // Agent setup for a repository (`docs/repo-setup.md`), behind the `repo-setup` preview.
  registerRepoSetupRoutes(app, registry, repoSetupFilerDeps(deps));
  // Resolve a typed path to its canonical git repo root, so the Foreman allowlist
  // picker stores what the server actually gates on (a realpath'd top-level) and
  // rejects a non-repo path instead of letting a typo sit inertly on the list.
  app.post("/api/repos/resolve", async (c) => {
    const parsed = await parseBody(c, ResolveRepoSchema);
    if (!parsed.ok) return parsed.res;
    // Both the repository AND the canonical path asked about: a caller configuring a
    // per-package check command needs the subdirectory back, which `repoRoot` alone has
    // already discarded. Existing callers read `repoRoot` and ignore the rest.
    const probe = await probeRepoPath(parsed.data.path);
    if (probe.kind === "unanswered") return c.json({ error: "Repository check did not finish. Try again." }, 503);
    if (probe.kind === "not-a-repo") {
      return c.json({ error: `not a git repository: ${parsed.data.path}`, reason: RESOLVE_REPO_NOT_A_REPOSITORY }, 400);
    }
    return c.json(probe.resolved);
  });
  // Roundup report (/bearings). The registry readers supply just the data the report folds.
  // Resolve task references in activity and reasons as each report item is built.
  const roundup = () => {
    const presenter = taskTitlePresenter(registry);
    return buildReport({
      sessions: registry.sessionList(),
      tasks: registry.listTasks(),
      pipelineRuns: registry.listPipelineRuns(),
      pipelineCommissions: registry.listPipelineCommissions(),
    }, Date.now(), (text) => presenter.text(text));
  };
  app.get("/api/report/counts", (c) => c.json(registry.reportCountsNow()));
  app.get("/api/report", (c) => c.json(roundup()));
  app.get("/api/report.md", (c) => c.text(renderReportMarkdown(roundup())));

  const backupUnavailable = (c: Context) => c.json({
    error: "service_unavailable" as const,
    message: "Settings backup service is unavailable",
  }, 503);
  const backupFailure = (c: Context, _error: unknown) => c.json({
    error: "service_error" as const,
    message: "Settings backup operation failed",
  }, 500);
  const localPathStart = /file:\/\/\/|\\\\|(?<![A-Za-z0-9])[A-Za-z]:[\\/]|~[\\/]|(?<![A-Za-z0-9/])\/(?!\/)/i;
  const redactLocalPaths = (message: string): string => {
    const match = localPathStart.exec(message);
    if (!match) return message.slice(0, SETTINGS_BACKUP_LIMITS.errorCharacters);
    // An unquoted path may contain spaces, so no suffix after the path start is safe to retain.
    // This intentionally gives up trailing diagnostic detail instead of guessing at a boundary.
    return `${message.slice(0, match.index)}[local path]`
      .slice(0, SETTINGS_BACKUP_LIMITS.errorCharacters);
  };
  const publicPreview = (preview: SettingsRestorePreview): SettingsRestorePreview => ({
    ...preview,
    exclusions: preview.exclusions.map(redactLocalPaths),
    warnings: preview.warnings.map(redactLocalPaths),
    blockers: preview.blockers.map(redactLocalPaths),
  });
  const publicPreviewResult = (
    result: SettingsRestorePreviewResult,
  ): SettingsRestorePreviewResult => {
    if (result.status === "ready" || result.status === "preflight_blocked") {
      return { ...result, preview: publicPreview(result.preview) };
    }
    return {
      ...result,
      reason: result.status === "io_error"
        ? "Snapshot could not be read"
        : redactLocalPaths(result.reason),
    };
  };
  const publicRestoreResult = (result: SettingsRestoreResult): SettingsRestoreResult => {
    if (result.status === "restored") {
      return { ...result, warnings: result.warnings.map(redactLocalPaths) };
    }
    if (result.status === "in_progress") return result;
    if (result.status === "preflight_blocked") {
      return { ...result, preview: publicPreview(result.preview) };
    }
    if (result.status === "io_error") {
      return { ...result, reason: "Snapshot could not be read" };
    }
    if (result.status === "restore_failed") {
      return { ...result, reason: "Restore failed and current settings were preserved" };
    }
    return { ...result, reason: redactLocalPaths(result.reason) };
  };
  const publicBackupItem = (
    item: ReturnType<SettingsBackupService["list"]>[number],
  ): SettingsBackupPublicItem | null => {
    if (item.status === "not_found") return null;
    if (item.status === "ready") {
      return {
        status: item.status,
        id: item.id,
        size: item.size,
        modifiedAt: new Date(item.modifiedAt).toISOString(),
        kind: item.kind,
        createdAt: item.createdAt,
        localDate: item.localDate,
        appVersion: item.appVersion,
        counts: item.counts,
        digest: item.digest,
      };
    }
    return {
      status: item.status,
      id: item.id,
      size: item.size,
      modifiedAt: item.modifiedAt === null ? null : new Date(item.modifiedAt).toISOString(),
      reason: item.status === "unreadable"
        ? "Snapshot could not be read"
        : redactLocalPaths(item.reason),
    };
  };

  app.get("/api/settings-backups", (c) => {
    if (!settingsBackups) return backupUnavailable(c);
    try {
      const snapshots = settingsBackups.list()
        .map(publicBackupItem)
        .filter((item): item is SettingsBackupPublicItem => item !== null);
      return c.json({
        status: "available" as const,
        snapshots,
        retention: {
          daily: SETTINGS_BACKUP_RETENTION.daily,
          preRestore: SETTINGS_BACKUP_RETENTION.pre_restore,
        },
        lastSuccessfulSnapshot: snapshots.find((item) => item.status === "ready") ?? null,
        lastError: settingsBackups.lastError
          ? { at: settingsBackups.lastError.at, message: "Automatic settings snapshot failed" }
          : null,
      });
    } catch (error) {
      return backupFailure(c, error);
    }
  });

  app.get("/api/settings-backups/:id/preview", (c) => {
    if (!settingsBackups) return backupUnavailable(c);
    const id = SettingsBackupIdSchema.safeParse(c.req.param("id"));
    if (!id.success) return c.json({ status: "not_found", reason: "Snapshot was not found" }, 404);
    try {
      const result = publicPreviewResult(settingsBackups.previewRestore(id.data));
      switch (result.status) {
        case "ready": return c.json(result);
        case "not_found": return c.json(result, 404);
        case "preflight_blocked": return c.json(result, 409);
        case "incompatible":
        case "io_error": return c.json(result, 422);
      }
    } catch (error) {
      return backupFailure(c, error);
    }
  });

  app.post(
    "/api/settings-backups/:id/restore",
    bodyLimit({
      maxSize: 4 * 1024,
      onError: (c) => c.json({
        error: "invalid_request" as const,
        message: "Restore request is too large",
      }, 413),
    }),
    async (c) => {
    const refusal = operatorRefusal(c);
    if (refusal) {
      return c.json({ error: "forbidden", message: "Only the operator can restore settings snapshots" }, 403);
    }
    if (!settingsBackups) return backupUnavailable(c);
    const id = SettingsBackupIdSchema.safeParse(c.req.param("id"));
    if (!id.success) return c.json({ status: "not_found", reason: "Snapshot was not found" }, 404);
    const parsed = await parseBody(c, SettingsRestoreRequestSchema);
    if (!parsed.ok) {
      return c.json({ error: "invalid_request", message: "Restore confirmation is invalid" }, 400);
    }
    try {
      const serviceResult = await settingsBackups.restore(id.data, parsed.data.expectedDigest);
      const result = publicRestoreResult(serviceResult);
      switch (result.status) {
        case "restored":
          registry.emitSettingsRestored({
            snapshotId: result.snapshotId,
            restoredAt: result.restoredAt,
            requestId: parsed.data.requestId,
          });
          return c.json(result);
        case "not_found": return c.json(result, 404);
        case "in_progress":
        case "stale_digest":
        case "preflight_blocked": return c.json(result, 409);
        case "incompatible":
        case "io_error": return c.json(result, 422);
        case "restore_failed": return c.json(result, 500);
      }
    } catch (error) {
      return backupFailure(c, error);
    }
    },
  );

  app.get("/events", sseHandler(registry));
  // Live transcript for the session detail (localhost-only, like the actions).
  app.get("/api/sessions/:id/transcript/stream", transcriptStreamHandler(registry));
  // One-shot transcript window for a non-streaming reader (Foreman's triage
  // reviewer, the queue verifier, and the dashboard's scroll-back).
  //
  // `?since=<byteOffset>` reads FORWARD from an offset - how the queue scopes a
  // window to one work item. A turn count can't do that: the default 60-turn window
  // can span three items, and the head+tail window elides the middle of a big file, so
  // filtering it by timestamp would silently drop an item's earliest turns (the
  // ones that establish what the agent set out to do). The transcript is
  // append-only, so a stored file size is an exact, O(1) item boundary.
  //
  // `?before=<byteOffset>` reads BACKWARD from one, which is what lets the conversation
  // panel scroll past the turns its stream opened on. Same anchor currency for the same
  // reason, and it chains: each page reports the `start` the next call passes back. The
  // panel is the only caller, but it belongs on this route rather than the SSE stream
  // because it is a request for history, not a subscription to new turns.
  /**
   * The tool call that launched one of this session's background sub-agents, as its
   * transcript file records it: `{ toolUseId }`, null when it records none.
   *
   * Asked by "Jump to launch" for an agent whose source did not name its launching call. The
   * answer comes from the file because only the file always holds both halves of a launch -
   * the call and the result naming its agent are written apart, so the dashboard can receive
   * them in separate appends or on separate pages. The browser then finds the call by its id
   * among the turns it holds, paging older ones in, exactly as for an agent the source named.
   */
  app.get("/api/sessions/:id/subagents/:agentId/launch", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const agentId = c.req.param("agentId");
    if (!agentId || agentId.length > 256) return c.json({ error: "agentId must be a sub-agent id" }, 400);
    const spec = transcriptFor(session);
    // A harness whose transcript ties no call to its agents answers "none", as does a file
    // that has not appeared yet: both read as a launch this transcript does not record.
    const path = spec?.subagentLaunch ? spec.locate(session) : null;
    return c.json({ toolUseId: path && spec?.subagentLaunch ? await spec.subagentLaunch(path, agentId) : null });
  });

  app.get("/api/sessions/:id/transcript", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    // `unavailable` covers every reason there are no turns to serve - a harness declares
    // no conversation capability, or its file hasn't appeared yet - because the readers
    // downstream degrade the same way for all of them: Tier 1 routes UP rather than
    // judging a session it couldn't read.
    const t = sessionMessages(session);
    if (!t) return c.json({ messages: [], truncated: false, unavailable: true });
    // Read `before` off the raw query, not through Number(): `Number("")` is 0, and a 0
    // that arrived as an absent parameter would answer "no older history" for every
    // caller that forgot to send one - the same trap `since` sits in below.
    const beforeRaw = c.req.query("before");
    if (beforeRaw !== undefined && beforeRaw !== "") {
      const before = Number(beforeRaw);
      if (!Number.isSafeInteger(before) || before < 0) {
        return c.json({ error: "before must be a byte offset" }, 400);
      }
      const turns = Number(c.req.query("turns"));
      const want = Number.isFinite(turns) && turns > 0 ? Math.min(turns, 200) : undefined;
      const version = featureEnabled("voice") ? t.read.snapshot?.(t.path)?.version : undefined;
      const page = t.read.before(t.path, before, want);
      // The panel's own history pages, so they carry the same launch presentation the stream
      // put on `init` - decorated here rather than in the reader, because paging back far
      // enough to reach the launch turn must not make it reappear in full.
      const projected = await attributeTranscriptPage(
        session.id, page.messages, resolveLaunchMarker(registry, session.id),
        (messageId) => bindLaunchTurnMessage(registry, session.id, messageId),
        { key: noteKeyFor(session), transcript: t },
        { end: page.end, version, reread: () => t.read.before(t.path, page.end, want).messages },
      );
      return c.json({ ...page, ...projected, messages: taskTitlePresenter(registry).transcript(projected.messages) });
    }
    const since = Number(c.req.query("since"));
    if (Number.isFinite(since) && since >= 0) return c.json(t.read.since(t.path, since));
    const turns = Number(c.req.query("turns"));
    const tail = Number.isFinite(turns) && turns > 0 ? Math.min(turns, 200) : TRANSCRIPT_DEFAULT_TAIL_TURNS;
    return c.json(t.read.window(t.path, TRANSCRIPT_HEAD_TURNS, tail));
  });

  // The child's rendered screen - the only place an ask that is BLOCKING on the user
  // exists (see `ReviewInput.pane`). Foreman's reviewer reads it alongside the transcript.
  //
  // Captured on demand rather than served off the poll's snapshot, even though
  // `annotatePaneState` already captures every pane each tick, parsing the mode line and the
  // dialog out of it. A review fires after a settle debounce, so a snapshot would be up to a
  // tick stale - and "stale by one tick" here is not a slightly-old screen, it is the wrong
  // question: the menu the reviewer is about to answer may have replaced the one the poll
  // saw. The cost is one `tmux capture-pane` per review, which is noise beside the
  // `claude -p` it feeds.
  app.get("/api/sessions/:id/pane", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    return c.json({ text: await capturePaneText(session) });
  });

  // The transcript's current byte size - the anchor a work item records when it's
  // delivered, so its verify window starts exactly at its first turn.
  app.get("/api/sessions/:id/transcript/size", (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const t = sessionMessages(session);
    return c.json({ size: t ? t.read.size(t.path) : null });
  });

  // The repo standards the queue verifier judges an item's diff against.
  //
  // Resolved against the git TOPLEVEL, not the session's cwd: `paths` come from the
  // diff, and git emits those relative to the toplevel wherever it was invoked from.
  // A session sitting in a subdirectory (a monorepo package - the ordinary case)
  // would otherwise look for the root AGENTS.md one level down and resolve every
  // changed path into a directory chain that doesn't exist, quietly loading NO
  // standards at all. Worse, `truncated` would be false, so the prompt wouldn't even
  // print its "some standards docs were omitted" line - the verifier would judge
  // against the repo's main contract without it, and nothing would say so.
  //
  // A POST carrying the paths in its body, though it is a pure read: the list comes
  // from a patch capped at 1.2MB, so as `path=` query params a large refactor's few
  // hundred encoded paths overrun Node's 16KB default `maxHeaderSize` and the request
  // never arrives. The caller degrades that to an empty bundle, which is the exact
  // silent failure the paragraph above is about.
  app.post("/api/sessions/:id/standards", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, StandardsRequestSchema);
    if (!parsed.ok) return parsed.res;
    if (!taskHasRepository(session.task ?? {})) return c.json({ docs: [], truncated: false });
    const resolved = await resolveRouteWorkspace(session.id);
    if (
      resolved.view?.authority === "provider" &&
      resolved.root === null &&
      resolved.view.capabilities.files &&
      resolved.view.commit &&
      resolved.repoRoot
    ) {
      return c.json(await readStandardsFromGitTree(
        resolved.repoRoot,
        resolved.view.commit,
        parsed.data.paths,
      ));
    }
    if (resolved.view?.authority === "provider" && resolved.root === null) {
      return c.json({ docs: [], truncated: true });
    }
    const root = await repoRootOf(resolved.root);
    return c.json(readStandards(root, parsed.data.paths));
  });

  // Foreman's standing instructions - the prose half of its configuration.
  //
  // GLOBAL, not per-session, because that is what it is: one setting for the operator, not a
  // property of whichever session happens to be under review. It reads the stored value if
  // they have edited it and the shipped `FOREMAN.md` otherwise, so the worker never has to
  // know which of the two it got.
  //
  // The document route carries the exact effective text, built-in Reset target, durable source,
  // and opaque ETag together. Status carries only the source so this document never joins the
  // frequent global poll.
  app.get("/api/foreman/instructions", (c) => c.json(foremanInstructionsView()));

  // Replace or reset only from the exact view the caller read. An empty string is a real choice
  // ("judge by your own policy alone") and is stored as such; reset writes null so the shipped
  // default applies and older builds remain able to read the same row.
  app.put("/api/foreman/instructions", bodyLimit({
    maxSize: FOREMAN_INSTRUCTIONS_BODY_MAX_BYTES,
    onError: (c) => c.json({ error: "Foreman instructions request is too large" }, 413),
  }), async (c) => {
    const parsed = await parseBody(c, ForemanInstructionsSchema);
    if (!parsed.ok) return parsed.res;
    const result = updateForemanInstructions(parsed.data);
    if (result.ok) return c.json(result.view);
    const conflict = {
      error: FOREMAN_INSTRUCTIONS_CONFLICT_MESSAGE,
      code: FOREMAN_INSTRUCTIONS_CONFLICT_CODE,
      current: result.current,
    } satisfies ForemanInstructionsConflict;
    return c.json(conflict, 409);
  });


  // Repository standing instructions - one box per repository, in the operator's own words,
  // sent to every session Mission Control opens into that checkout.
  //
  // MACHINE-LOCAL and per-repository, which is the intersection nothing else here covers:
  // `AGENTS.md` is per-repository and committed, so it reaches every teammate on every
  // machine, and Foreman's instructions are machine-local but global and never reach a
  // session at all.
  app.get("/api/instructions", (c) => c.json(standingInstructionsView()));

  // Compare-and-swap, from the exact view the caller read. `repositories` is a PATCH: an
  // absent key is left alone, a string sets it, and `null` removes it - so a panel saving
  // one repository sends that one key and cannot persist a neighbouring box's unsaved draft.
  app.put(
    "/api/instructions",
    bodyLimit({
      maxSize: STANDING_INSTRUCTIONS_BODY_MAX_BYTES,
      onError: (c) => c.json({ error: "Standing instructions request is too large" }, 413),
    }),
    async (c) => {
      const parsed = await parseBody(c, StandingInstructionsUpdateSchema);
      if (!parsed.ok) return parsed.res;
      if (parsed.data.residents !== undefined) {
        if (sessionControlCallerRefusal(c) !== null) {
          return c.json({ error: "Only the operator can edit resident standing instructions." }, 403);
        }
        const disabled = disabledFeatureResponse(c, RESIDENT_STANDING_INSTRUCTIONS_FLAG_ID);
        if (disabled) return disabled;
      }

      // Every repository key is canonicalized HERE, on the way in, and the stored key is
      // `.path` and never `.repoRoot`. The two differ in exactly the way that breaks this
      // feature: `resolveRepoRoot` is lossy by design, so `<root>/packages/api` would
      // collapse to `<root>` - the package rule silently becomes the monorepo rule,
      // overwrites whatever was there, and the longest-match behaviour the store advertises
      // cannot be configured at all. `.path` still carries the guard that matters, re-rooting
      // a pooled worktree onto its owning main checkout so a throwaway path never reaches
      // durable config.
      const repositories: Record<string, string | null> = {};
      for (const [key, value] of Object.entries(parsed.data.repositories ?? {})) {
        const repoPath = await canonicalRepoPath(key);
        if (!repoPath) return c.json({ error: `not a git repository: ${key}` }, 400);
        // Two spellings of one checkout in a single patch - a symlink and its target, a
        // pool slot and its main checkout - would otherwise be last-wins in whatever order
        // the object happened to iterate.
        if (repoPath in repositories && repositories[repoPath] !== value) {
          return c.json({ error: `listed twice, as the same repository: ${repoPath}` }, 400);
        }
        repositories[repoPath] = value;
      }

      const result = updateStandingInstructions({
        expectedEtag: parsed.data.expectedEtag,
        ...(parsed.data.default !== undefined ? { default: parsed.data.default } : {}),
        ...(parsed.data.residents !== undefined ? { residents: parsed.data.residents } : {}),
        ...(parsed.data.repositories !== undefined ? { repositories } : {}),
      });
      if (result.ok) return c.json(result.view);
      if ("refusal" in result) return c.json({ error: result.refusal }, 400);
      const conflict = {
        error: STANDING_INSTRUCTIONS_CONFLICT_MESSAGE,
        code: STANDING_INSTRUCTIONS_CONFLICT_CODE,
        current: result.conflict,
      } satisfies StandingInstructionsConflict;
      return c.json(conflict, 409);
    },
  );

  /**
   * What a session launched into these checkouts WOULD be sent, from live configuration.
   *
   * `repoPath` repeats, once per attached repository in the launch manifest's order,
   * because a launch composes a block for EVERY attached repository that has rules. A
   * preview of one would tell a two-repo dispatch that nothing will be sent while the launch
   * sends the second repository's rules - and a marker saying "nothing" is the reason an
   * operator stops looking.
   *
   * `agent` and `runtime` are required and validated, because the MECHANISM is a property of
   * the pair rather than of the repository: the same text is a system prompt on
   * `claude · terminal`, developer instructions on `codex · sdk`, and turn-one prose on
   * `pi · terminal`. An unknown agent, or a runtime the harness does not offer, is a refusal
   * rather than a default - `resolveSessionRuntime` already owns that degradation and the
   * answer must not be invented a second time here.
   *
   * Composed through the SAME `compose.ts` a launch uses, over the same ordered list, so the
   * preview cannot drift from the delivery. This answers "what WILL a session get"; what a
   * session DID get is the launch snapshot below, whose text and provenance are immutable.
   *
   * `personaId`, when the form has chosen one, appends that Persona's section exactly as the
   * launch will, and is refused for the reason the launch would refuse it. `kind`, when given,
   * answers for that kind's launch: a Pipeline's Engineer host receives no repository block.
   */
  app.get("/api/instructions/resolved", async (c) => {
    const repoPaths = c.req.queries("repoPath") ?? [];
    if (repoPaths.length === 0) return c.json({ error: "repoPath is required" }, 400);
    // The launch manifest's own cap - primary plus the secondaries a dispatch may attach.
    const maxPreview = MAX_TASK_EXTRA_REPOS + 1;
    if (repoPaths.length > maxPreview) {
      return c.json({ error: `at most ${maxPreview} repositories may be previewed` }, 400);
    }
    const agentParam = c.req.query("agent") ?? "";
    const agent = AGENT_TYPES.find((a) => a === agentParam);
    if (!agent) return c.json({ error: `unknown agent: ${agentParam}` }, 400);
    const runtimeParam = c.req.query("runtime") ?? "";
    const runtime = SESSION_RUNTIMES.find((r) => r === runtimeParam);
    if (!runtime || !harnessOffersRuntime(agent, runtime)) {
      return c.json({ error: `${agent} cannot be driven over runtime: ${runtimeParam}` }, 400);
    }
    // Canonicalized for the reason the PUT is, and one more: the browser hands this route a
    // path it had lying around - a picker selection, a session's cwd - and sessions normally
    // run in pooled worktrees. A raw `~/.treehouse/<pool>/16/mono/packages/api` matches no
    // stored key, so an uncanonicalized preview would report that nothing will be sent while
    // the launch from that very slot delivers the block.
    const candidates: { repoPath: string }[] = [];
    for (const raw of repoPaths) {
      const repoPath = await canonicalRepoPath(raw);
      if (!repoPath) return c.json({ error: `not a git repository: ${raw}` }, 400);
      candidates.push({ repoPath });
    }
    const kindParam = c.req.query("kind");
    const kind = kindParam === undefined ? null : TASK_KINDS.find((k) => k === kindParam);
    if (kind === undefined) return c.json({ error: `unknown task kind: ${kindParam}` }, 400);
    const personaId = c.req.query("personaId");
    let persona: Persona | null = null;
    if (personaId) {
      const library = personaManager()?.store;
      const resolved = resolveTaskPersona(library && ((id) => library.getPersona(id)), personaId);
      if (!resolved.ok) return c.json({ error: resolved.error }, 409);
      persona = resolved.persona;
    }
    // A provider-launched kind is not this harness launch at all: its Engineer host is sent what
    // `pipelineHostStanding` says for the runtime the daemon will launch it on - never the
    // repository block - so the preview asks the same function the dispatcher does.
    if (kind && TASK_KIND_BEHAVIOR[kind].launch === "pipeline") {
      return c.json(pipelineHostStanding(persona, agent, getPipelinesConfig().launchRuntime));
    }
    const repository = composeStandingInstructions(standingInstructionsConfig(), candidates, agent, runtime);
    return c.json(persona ? withTaskPersona(repository, persona, agent, runtime) : repository);
  });

  /**
   * What THIS session was actually sent at launch, or 404.
   *
   * Read back by identity and never re-resolved: a session outlives the setting that
   * launched it, so live configuration would quote a running session a text it never saw the
   * moment the operator edits the rule - or show nothing at all once the override is removed.
   *
   * A dedicated fetch rather than a field on the session wire type. The text runs to 8,000
   * characters and `session_upsert` is broadcast over SSE for every session on every change,
   * so a field would put the whole corpus on the wire repeatedly to serve one detail view.
   */
  app.get("/api/sessions/:id/standing-instructions", (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const snapshot = registry.standingInstructionsFor(session.id);
    if (!snapshot) return c.json({ error: "this session received no standing instructions" }, 404);
    return c.json({
      text: snapshot.text,
      mechanism: snapshot.mechanism,
      sources: snapshot.sources,
      // Present only for a launch that included or skipped a repository task skill, so a
      // session without one answers exactly as it did before.
      ...(snapshot.repoTaskSkills ? { repoTaskSkills: snapshot.repoTaskSkills } : {}),
    } satisfies StandingInstructionsResponse);
  });

  // Diff of a session's worktree/branch vs its source branch (localhost read).
  app.get("/api/sessions/:id/diff", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    if (!taskHasRepository(session.task ?? {})) return c.json(await computeSessionDiff(null));
    const resolved = await resolveRouteWorkspace(session.id);
    // `commit` isolates ONE commit (`<sha>^..<sha>`). Distinct from `base`, which
    // diffs from the merge-base and would answer with everything since that sha.
    const commit = c.req.query("commit");
    if (commit) return c.json(await computeCommitDiff(resolved.root ?? resolved.repoRoot, commit));
    const source = c.req.query("base") || undefined;
    if (resolved.view?.authority === "provider" && resolved.root === null) {
      if (resolved.view.capabilities.diff && resolved.view.commit && resolved.repoRoot) {
        return c.json(await computePinnedRefDiff(
          resolved.repoRoot,
          resolved.view.commit,
          resolved.view.branch,
        ));
      }
      return c.json({
        ok: false,
        error: pipelineWorkspaceUnavailable(resolved.view),
        base: null,
        baseSha: null,
        headSha: resolved.view.commit?.slice(0, 12) ?? null,
        repoRoot: resolved.repoRoot,
        branch: resolved.view.branch,
        filesChanged: 0,
        insertions: 0,
        deletions: 0,
        patch: "",
        truncated: false,
      });
    }
    return c.json(await computeSessionDiff(resolved.root, source));
  });

  const authed = (c: { req: { header: (k: string) => string | undefined } }) =>
    checkToken(c.req.header("x-harness-token"));

  // --- hook ingest (token-guarded) ---
  app.post("/hooks/:event", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    // oxlint-disable-next-line repository/parse-request-body -- Hook ingest preserves its JSON error and adds the event from the path before validation.
    const body = await c.req.json().catch(() => null);
    if (!body) return c.json({ error: "invalid json" }, 400);
    const parsed = HookIngestSchema.safeParse({ ...(body as object), event: c.req.param("event") });
    if (!parsed.success) return c.json({ error: parsed.error.message }, 400);
    // A Codex session running with its private skills home reports its rollout through that
    // home's `sessions` link. Spelled as the operator's home spells it, the path is the one
    // discovery and a session without that home report, so the hook matches its session.
    parsed.data.transcriptPath = operatorPathFromCodexSessionHome(parsed.data.transcriptPath) ?? null;
    // Asked BEFORE the event is applied, and the ordering is the whole point: a refused prompt
    // must leave no trace of a turn. Applying first would mark the card `working` and open a
    // work cycle for a generation that is about to be refused, which is a lie the board would
    // then have to be corrected out of.
    //
    // Ordinary events still return 204. An explicit refusal also stops a recognized PR edit
    // before it reaches GitHub.
    const refusal = registry.promptRefusalForHook(parsed.data);
    if (refusal) return c.json({ decision: "block", reason: refusal });
    const edit = parsed.data.pullRequestEdit;
    if (edit && (parsed.data.event === "PreToolUse" || parsed.data.event === "BeforeTool")) {
      const { env, sessionId, agent, cwd } = parsed.data;
      const session = registry.findSessionByEnv(env, sessionId);
      if (session?.agent === agent && registry.sessionControlIdentity(session.id)) {
        const writing = workflowManager()?.pullRequestWriting;
        const checkout = edit.checkout === undefined ? cwd : edit.checkout;
        let handoff;
        try {
          handoff = checkout && edit.targetPullRequest
            ? await writing?.currentEditPublicationHandoff(session, checkout, edit.targetPullRequest) : null;
        } catch (error) {
          if (!(error instanceof PullRequestPublicationError)) throw error;
          return c.json({ decision: "block", reason: error.message });
        }
        const problem = pullRequestRefreshProblem(session, handoff ?? null, {
          kind: "edit", digest: edit.writingDigest, checkoutKnown: !!checkout,
        });
        if (problem) return c.json({ decision: "block", reason: problem });
      }
      if (edit.checkOnly) return c.body(null, 204);
    }
    registry.applyHook(parsed.data);
    return c.body(null, 204);
  });

  // --- statusLine ingest (token-guarded): Claude's live model / effort / context
  // %, forwarded by hooks/harness-statusline.mjs on every terminal render. ---
  app.post("/statusline", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, StatusLineIngestSchema);
    if (!parsed.ok) return parsed.res;
    registry.applyStatusLine(parsed.data);
    return c.body(null, 204);
  });

  // --- pipeline event ingest (token-guarded): an external SDLC engine's own events,
  // pushed by the Mission Control visualizer plugin that ships from
  // `integrations/ai-conductor/mission-control/`.
  //
  // In the ingest family and guarded like the rest of it - `x-harness-token` on the first
  // line, no loopback check. That is the family's shape rather than a relaxation: these are
  // the routes a cooperating LOCAL process posts to, and the token is what separates one
  // from any other process on the machine. `requireLoopback` covers `/api/*` and `/events`.
  //
  // NDJSON rather than a JSON array, because the producer is a visualizer inside somebody
  // else's event loop: it appends a line per event and flushes whatever it has, and a line
  // that fails to parse costs that line. A batch is a stream of independent observations,
  // so one bad line never fails the POST - the counts say what happened, and the file tail
  // still covers whatever was dropped.
  app.post("/ingest/conductor", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const tooLarge = () =>
      c.json({ error: `batch too large; the limit is ${MAX_INGEST_BYTES} bytes` }, 413);
    // Refused on the DECLARED length first, so an oversized batch is turned away before it
    // is read into this single-threaded process at all. The producer runs unattended inside
    // another program, and a body without a ceiling is one bug upstream from a JSON.parse
    // that owns the event loop.
    const declared = Number(c.req.header("content-length"));
    if (Number.isFinite(declared) && declared > MAX_INGEST_BYTES) return tooLarge();
    // A body that could not be READ is refused, and it is worth being exact about why this
    // one line is not a swallowed error. The producer treats any 2xx as delivered and drops
    // the batch from its buffer; a dropped connection, a stream error or the plugin's own
    // shutdown abort would otherwise arrive here as the empty string, be counted as a batch
    // of nothing, and answer 200 - so a TRANSPORT failure would destroy exactly the events
    // no file records. 5xx is what the plugin retries, and retrying is the whole posture the
    // unpersisted kinds depend on.
    let body: string;
    try {
      body = await c.req.text();
    } catch {
      return c.json({ error: "could not read the batch body" }, 503);
    }
    // Then on the MEASURED length, because the header is the producer's claim rather than a
    // fact - it can be absent entirely under chunked encoding, and wrong otherwise. Measured
    // in BYTES: a JavaScript string is counted in UTF-16 code units, so a body of three-byte
    // characters costs up to three times what `String.length` reports, and non-ASCII is
    // ordinary here (step names, branch names, commit subjects all reach this stream).
    if (Buffer.byteLength(body, "utf8") > MAX_INGEST_BYTES) return tooLarge();
    const { counts, touched, commissions } = ingestConductorEvents(body);
    for (const commission of commissions) registry.upsertPipelineCommission(commission);
    // Then fold the repositories it named, a tick early. See `schedulePipelineRefresh`.
    if (touched.length > 0) schedulePipelineRefresh(registry, touched);
    return c.json(counts);
  });

  // --- OTLP metrics ingest (token-guarded): Claude Code's own API-equivalent cost
  // arithmetic. It joins Mission Control's Codex estimate in fleet totals while retaining
  // its client-reported provenance on each ledger row.
  // The exporter posts here when the `env` block in ~/.claude/settings.json points
  // `OTEL_EXPORTER_OTLP_ENDPOINT` at the daemon; the path is OTLP's, not ours - the SDK
  // appends `/v1/metrics` to the base. ---
  app.post("/v1/metrics", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, OtlpMetricsSchema);
    if (!parsed.ok) return parsed.res;
    registry.applyOtelMetrics(parsed.data);
    // A JSON body, NOT a 204: the OTel SDK reads a non-JSON 2xx as a partial failure and
    // retries the export, which would double the request volume from every session on
    // the machine while looking, from here, like everything was fine.
    return c.json({});
  });

  // --- MCP product issues (token-guarded; source and session are daemon-derived) ---
  app.post(
    "/mcp/product-issues/preview",
    bodyLimit({
      maxSize: PRODUCT_ISSUE_LIMITS.requestJsonBytes,
      onError: (c) => c.json({ error: "Product issue request is too large" }, 413),
    }),
    async (c) => {
      if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
      if (!productIssues) {
        return c.json({
          outcome: "configuration",
          message: "Product issue service unavailable",
          retrySafe: true,
        } as const, 503);
      }
      const parsed = await parseBody(c, McpProductIssuePreviewRequestSchema);
      if (!parsed.ok) return parsed.res;
      const { env, sessionId, cwd, ...request } = parsed.data;
      const session = registry.findSessionByEnv(env, sessionId, cwd);
      if (!session || session.state === "exited") {
        return c.json({ error: "no matching active session" }, 404);
      }
      const result = productIssues.preview("agent", request);
      if (result.outcome === "preview") return c.json(result);
      return c.json(result, result.outcome === "configuration" ? 503 : 409);
    },
  );

  app.post(
    "/mcp/product-issues",
    bodyLimit({
      maxSize: PRODUCT_ISSUE_LIMITS.requestJsonBytes,
      onError: (c) => c.json({ error: "Product issue request is too large" }, 413),
    }),
    async (c) => {
      if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
      if (!productIssues) {
        return c.json({
          outcome: "configuration",
          message: "Product issue service unavailable",
          retrySafe: true,
        } as const, 503);
      }
      const parsed = await parseBody(c, McpProductIssueSubmitRequestSchema);
      if (!parsed.ok) return parsed.res;
      const { env, sessionId, cwd, ...request } = parsed.data;
      const session = registry.findSessionByEnv(env, sessionId, cwd);
      if (!session || session.state === "exited") {
        return c.json({ error: "no matching active session" }, 404);
      }
      const response = productIssueSubmitResponse(
        await productIssues.submit("agent", request),
      );
      return c.json(response.body, response.status);
    },
  );

  // --- MCP review channel (token-guarded) ---
  async function createMcpReview(c: Context, managedPlans: boolean) {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, CreateReviewSchema);
    if (!parsed.ok) return parsed.res;
    const { env, sessionId, cwd, kind, title, body, decisions, snoozable, revises } = parsed.data;
    const session = registry.findSessionByEnv(env, sessionId, cwd);
    if (!session) return c.json({ error: "no matching session" }, 404);
    // A recovery question names the offer it was built from. If the run has moved on since the
    // agent read it (the operator acted in the dashboard, or a push changed the Inspector
    // verdict), no card opens: an obsolete decision must never reach the inbox.
    // Only a `request_input` question can be one: a diff or plan review that quotes the marker is not.
    const stale = kind === "input"
      && (featureEnabled(WORKFLOW_SESSION_RECOVERY_FLAG_ID) || featureEnabled(WORKFLOW_INBOX_CARDS_FLAG_ID))
      ? staleRecoveryMarker(body, workflowManager())
      : null;
    if (stale) {
      return c.json({ error: "Already handled: the workflow run no longer offers what this question asks about."
        + " Nothing was shown to the human. Read the run again with get_workflow_run.", code: "recovery_offer_stale" }, 409);
    }
    // How this ask waits, decided once here and said in the response. `call` is the long poll;
    // `message` returns the receipt for the MCP child to hand the agent at once.
    // Remote Control on (D14): every kind a receipt-capable child asks waits as a message.
    const remote = featureEnabled(REMOTE_CONTROL_FLAG_ID) && remoteControlOn(session);
    const wait = decideWaitMode({
      kind,
      snoozable: snoozable === true,
      asyncCapable: parsed.data.asyncCapable === true,
      messageable: canMessage(session),
      remote,
    });
    // `revises` rides with the wait: every branch below that files a form passes it, and the
    // review manager validates it and withdraws an open target with the insert.
    const waitOptions = {
      ...(wait === "message" ? { waitMode: "message" as const } : {}),
      ...(wait === "message" && remote ? { remote: true } : {}),
      callerPolls: parsed.data.asyncCapable !== true,
      convertible: parsed.data.convertible === true,
      ...(revises !== undefined ? { revises } : {}),
    };
    // An exact duplicate re-attaches to the open row, whichever way that row waits, so the
    // answer names the row's own mode rather than the one this ask would have had.
    const created = (review: ReviewItem) => {
      if (review.waitMode !== "message") {
        if (parsed.data.convertible !== true) blockReviewVoiceConversion(review.id);
        return c.json({ id: review.id, sessionId: session.id, wait: "call" });
      }
      return c.json({ id: review.id, sessionId: session.id, wait: "message", receipt: filedReviewReceipt(review) });
    };
    try {
      const target = parsed.data.managedPlan;
      if (target) {
        if (!managedPlans || kind !== "plan-decisions") return c.json({ error: "Managed final approval requires the versioned plan-decisions route" }, 400);
        const manager = workflowManager();
        if (!manager) return c.json({ error: "Workflow authority unavailable" }, 503);
        const authority = planAuthority(registry, session, target.repoSlot);
        await authorizePlan(authority, target.planId);
        const saved = readPlanRevision(target.planId, target.revision);
        const input = { planId: target.planId, revision: target.revision, repoKey: saved.manifest.repoKey };
        validatePlanReview(authority, input, manager);
        const fullBody = `${body}\n\nFinal bundle: [${saved.manifest.slug}, revision ${target.revision}](${saved.preview}). Files: ${saved.manifest.files.map((f) => f.name).join(", ")}. Approval applies only to this complete immutable revision.`;
        const allDecisions = [...(decisions ?? []).filter((d) => d.id !== PLAN_APPROVAL_DECISION), finalBundleDecision];
        // The operator ticked "approve all future bundles for this task" on an earlier one, so
        // this bundle is approved without a prompt and logged in the session's conversation.
        // Any other open choice still needs a person, so only those are asked, as their own review.
        if (hasStandingBundleApproval(authority.taskId)) {
          // A retried identical ask reuses its approval rather than logging a second one.
          let approvedId = reusableStandingApproval(authority, input, manager);
          const remaining = allDecisions.filter((d) => d.id !== PLAN_APPROVAL_DECISION);
          // With nothing else to ask, the recorded approval is the revision. A reused approval
          // answers a revision request only when it is that same revision (a retry); any other is
          // set aside, so `revises` is checked and applied below.
          if (approvedId && revises !== undefined && remaining.length === 0
            && loadReview(approvedId)?.revision?.previousId !== revises) approvedId = null;
          if (!approvedId) {
            // Refused before the binding, so an invalid `revises` leaves no approval behind. With
            // nothing else to ask, the recorded approval is the revision and carries the link.
            if (revises !== undefined) reviews.assertRevisable(session.id, kind, revises);
            approvedId = randomUUID();
            bindPlanReview(authority, input, approvedId, manager);
            // The binding and the record cannot share a transaction, so a failed record takes its
            // binding back rather than leaving one that names no review.
            try {
              reviews.record({
                id: approvedId, sessionId: session.id, kind, title, body: fullBody,
                ...standingBundleAnswer(), resolvedBy: "standing-approval", at: Date.now(),
                ...(revises !== undefined && remaining.length === 0 ? { revises } : {}),
              });
            } catch (error) {
              unbindPlanReview(approvedId);
              throw error;
            }
          }
          // Born settled: said as `call` even to a capable child, whose one poll returns the
          // recorded approval as the tool result. Nothing is filed, so nothing is waited on.
          if (remaining.length === 0) return c.json({ id: approvedId, sessionId: session.id, wait: "call" });
          const followUp = reviews.create(session.id, kind, title,
            `${fullBody}\n\nThis final bundle was approved automatically by your standing approval for this task. Only the remaining decisions need your answer.`,
            remaining, waitOptions);
          recordStandingFollowUp(followUp.id, approvedId);
          return created(followUp);
        }
        const review = reviews.create(session.id, kind, title, fullBody, allDecisions, waitOptions);
        bindPlanReview(authority, input, review.id, manager);
        // Offer "approve all future bundles" only where the resolve route can keep it.
        if (authority.taskId && !review.standingApprovalEligible) registry.upsertReview({ ...review, standingApprovalEligible: true });
        return created(review);
      }
      const review = reviews.create(session.id, kind, title, body, decisions ?? null, {
        snoozable,
        // Earlier MCP children marked request_input questions with the snooze flag.
        workflowDecisionEligible: parsed.data.workflowDecisionEligible ?? (kind === "input" && snoozable === true),
        ...waitOptions,
        meanwhile: parsed.data.meanwhile || null,
        question: parsed.data.question || null,
        bodyIsContext: parsed.data.bodyIsContext === true,
      });
      return created(review);
    } catch (error) {
      if (error instanceof OpenQuestionLimitError || error instanceof RevisionRefusal || error instanceof ReviewResolutionError) return c.json({ error: error.message }, 409);
      return planFailure(c, error);
    }
  }
  app.post("/mcp/reviews", (c) => createMcpReview(c, false));
  app.post("/mcp/v2/reviews", (c) => createMcpReview(c, true));

  async function createMcpTask(
    c: Context,
    data: McpCreateTaskV3,
    allowShortNames: boolean,
    validateWorkflow = false,
  ) {
    const {
      env,
      sessionId,
      cwd,
      dependsOnTaskIds,
      dependsOnCurrentSession,
    } = data;
    const kind = data.kind ?? "ship";
    const shortNameSelectors = !allowShortNames
      ? "none"
      : data.targetRepository === undefined
        ? "extras"
        : "all";
    const prepared = await prepareTaskRepositories({
      primary: data.targetRepository ?? data.repoRoot,
      extras: data.additionalRepositories,
      kind,
      agent: data.agent,
      shortNameSelectors,
    });
    if (!prepared.ok) return c.json({ error: prepared.error }, prepared.status);

    const { planInputs } = data;
    // Both MCP dependency spellings share the same scoped approval checks.
    const planPrerequisites = [...data.planPrerequisites, ...(data.dependencies ?? []).filter((edge) => edge.type === "plan")];
    if (planInputs.length || planPrerequisites.length) {
      const caller = registry.findSessionByEnv(env, sessionId, cwd);
      if (!caller) return c.json({ error: "Pinned plan inputs require a registered calling session" }, 403);
      try {
        const authorities = sessionPlanAuthorities(registry, caller);
        for (const input of [...planInputs, ...planPrerequisites]) {
          const grants = await Promise.allSettled(authorities.map((authority) => authorizePlan(authority, input.planId)));
          if (!grants.some((result) => result.status === "fulfilled")) throw new PlanStoreError("Pinned plan is outside the caller's issued repositories", 403);
        }
        validatePlanInputs(planInputs, [prepared.repoRoot, ...prepared.extraRepoRoots]);
        for (const input of planPrerequisites) {
          const readiness = localPlans?.readiness(input);
          if (!readiness || !["approved", "waiting-workflow", "published"].includes(readiness.state)) throw new PlanStoreError(readiness?.reason ?? "Local plan publication authority unavailable");
          if (!planInputs.some((ref) => ref.planId === input.planId && ref.revision === input.revision && ref.repoKey === input.repoKey)) throw new PlanStoreError("A plan prerequisite must also be an exact Markdown input");
        }
        for (const input of planInputs) {
          const saved = readPlanRevision(input.planId, input.revision);
          const localEdge = planPrerequisites.some((p) => p.planId === input.planId && p.revision === input.revision && p.repoKey === input.repoKey);
          if (saved.manifest.policy.storage === "repository" && localEdge) throw new PlanStoreError("Repository plans cannot use a local artifact prerequisite");
        }
      } catch (error) { return planFailure(c, error); }
    }
    const dependencies: TaskDependencyInput[] = (data.dependencies ?? []).filter((edge) => edge.type !== "plan");
    for (const taskId of dependsOnTaskIds) dependencies.push({ type: "task", taskId });
    dependencies.push(...planPrerequisites.map((input) => ({ ...input, type: "plan" as const })));
    if (dependsOnCurrentSession) {
      const session = registry.findSessionByEnv(env, sessionId, cwd);
      if (!session || session.state === "exited") return c.json({ error: "no matching active session" }, 404);
      dependencies.push({ type: "session", sessionId: session.id });
    }

    let creationPolicy;
    try {
      creationPolicy = tasks.prepareCreationPolicy({ kind, workflowId: data.workflowId, planStorage: data.planStorage });
    } catch (error) {
      if (error instanceof PlanStoreError) return c.json({ error: error.message }, 409);
      throw error;
    }
    const { workflowId } = creationPolicy;
    if (validateWorkflow && workflowId) {
      const manager = workflowManager();
      if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
      const blocked = manager.workflowSelectionBlock(workflowId);
      if (blocked) return c.json(workflowLaunchRefusal(blocked), 409);
    }
    // Resolved on every call, not only for plan inputs: a plan task's session shares its work
    // unit with the tasks it creates (decision D1). A caller that resolves to no session is not
    // an error unless it asked to inherit.
    const caller = registry.findSessionByEnv(env, sessionId, cwd);
    const callerTask = caller ? registry.taskForSession(caller.id, caller.cwd) ?? null : null;
    const callerBoundTaskId =
      caller && callerTask && callerTask.sessionId === caller.id && callerTask.kind !== "resident"
        ? callerTask.id
        : null;
    const workUnit = mcpCreateWorkUnitSource(data.workUnit, callerTask);
    if (!workUnit.ok) return c.json({ error: workUnit.error }, 409);
    const workStream = mcpCreateWorkStreamSource(data.workStream, callerBoundTaskId);
    if (!workStream.ok) return c.json({ error: workStream.error }, workStream.status);

    try {
      const task = tasks.create({
        repoRoot: prepared.repoRoot,
        extraRepoRoots: prepared.extraRepoRoots,
        title: data.title,
        intent: data.intent,
        kind,
        // Resolved during repository preparation so the capability check and stored pin
        // cannot observe different task-kind defaults.
        agent: prepared.agent,
        model: data.model ?? undefined,
        effort: data.effort ?? undefined,
        callSign: data.callSign ?? undefined,
        workflowId,
        enabled: data.enabled,
        priority: data.priority,
        labels: data.labels,
        backlog: true,
        dependencies, planInputs,
      }, undefined, undefined, creationPolicy, workUnit.source, false, workStream.source);
      if (!featureEnabled(WORK_STREAMS_FLAG_ID)) {
        const { workStreamId: _omitted, ...withoutWorkStream } = task;
        return c.json(withoutWorkStream);
      }
      return c.json({ ...task, workStreamId: task.workStreamId ?? null });
    } catch (error) {
      if (error instanceof TaskDependencyError || error instanceof PlanStoreError) return c.json({ error: error.message }, 409);
      if (error instanceof TaskWorkStreamError) return c.json({ error: error.message }, error.status);
      if (
        error instanceof TaskEffortUnsupportedError ||
        error instanceof TaskHarnessUnavailableError ||
        error instanceof TaskCallSignReservedError
      ) {
        return c.json({ error: error.message }, 400);
      }
      throw error;
    }
  }

  app.post("/mcp/tasks", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, McpCreateTaskSchema);
    if (!parsed.ok) return parsed.res;
    // Preserve the selector-free endpoint for older bundles. The caller's own repoRoot still
    // walks a pooled worktree back to its main checkout through the shared preparation door.
    return createMcpTask(
      c,
      { ...parsed.data, targetRepository: undefined, additionalRepositories: [], planInputs: [], planPrerequisites: [] },
      false,
    );
  });

  app.post("/mcp/v2/tasks", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, McpCreateTaskV2Schema);
    if (!parsed.ok) return parsed.res;
    return createMcpTask(c, { ...parsed.data, planInputs: [], planPrerequisites: [] }, true);
  });

  app.post("/mcp/v3/tasks", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, McpCreateTaskV3Schema);
    if (!parsed.ok) return parsed.res;
    return createMcpTask(c, parsed.data, true, true);
  });

  // Same token authority as task creation/update. These read durable task facts only,
  // never private session state, so session-control capability is intentionally not used.
  app.post("/mcp/tasks/list", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, McpListTasksSchema);
    if (!parsed.ok) return parsed.res;
    const query = parsed.data;
    if (query.workStreamId !== undefined) {
      const disabled = disabledFeatureResponse(c, WORK_STREAMS_FLAG_ID);
      if (disabled) return disabled;
    }
    if (featureEnabled(WORK_STREAMS_FLAG_ID)) workStreams?.ensureReady();
    if (query.repository !== undefined) {
      const selected = await resolveTaskRepositorySelector(query.repository);
      if (!selected.ok) return c.json({ error: selected.error }, selected.status);
      const resolved = await resolveTaskRepoRoot(selected.path);
      if (!resolved.ok) return c.json({ error: resolved.error }, 400);
      query.repository = resolved.repoRoot;
    }
    try {
      return c.json(readTaskPage(query));
    } catch (error) {
      if (error instanceof InvalidTaskCursorError) {
        return c.json({ error: error.message }, 400);
      }
      throw error;
    }
  });

  app.post("/mcp/tasks/get", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, McpGetTaskSchema);
    if (!parsed.ok) return parsed.res;
    if (featureEnabled(WORK_STREAMS_FLAG_ID)) workStreams?.ensureReady();
    const task = tasks.getDurable(parsed.data.taskId);
    return task ? c.json(taskReadSnapshot(task)) : c.json({ error: "no such task" }, 404);
  });

  app.post("/mcp/work-streams/list", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const disabled = disabledFeatureResponse(c, WORK_STREAMS_FLAG_ID);
    if (disabled) return disabled;
    if (!workStreams) return c.json({ error: "Work streams manager unavailable" }, 503);
    const parsed = await parseBody(c, McpListWorkStreamsSchema);
    if (!parsed.ok) return parsed.res;
    const result = workStreams.listPage("open", parsed.data.cursor);
    if (!result.ok) return c.json({ error: result.error }, result.status);
    const items = [
      ...(!parsed.data.cursor
        ? [{
            id: null,
            workStream: "default" as const,
            name: WORK_STREAM_DEFAULT_NAME,
            color: null,
            isDefault: true,
            counts: { ...result.page.defaultCounts },
          }]
        : []),
      ...result.page.streams.map((stream) => ({
        id: stream.id,
        workStream: stream.id,
        name: stream.name,
        color: stream.color,
        isDefault: false,
        counts: {
          backlog: stream.counts.backlog,
          active: stream.counts.active,
          hibernated: stream.counts.hibernated,
          done: stream.counts.done,
          failed: stream.counts.failed,
          cancelled: stream.counts.cancelled,
          openSessions: stream.openSessions,
          needsYou: stream.needsYou,
        },
      })),
    ];
    return c.json({
      workStreams: items,
      totalOpen: result.page.totals.open,
      nextCursor: result.page.nextCursor,
    });
  });

  app.post("/mcp/work-streams/create", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const disabled = disabledFeatureResponse(c, WORK_STREAMS_FLAG_ID);
    if (disabled) return disabled;
    if (!workStreams) return c.json({ error: "Work streams manager unavailable" }, 503);
    const parsed = await parseBody(c, McpCreateWorkStreamSchema);
    if (!parsed.ok) return parsed.res;
    const result = workStreams.create(parsed.data);
    if (result.ok) return c.json(result, 201);
    const { status, ...refusal } = result;
    return c.json(refusal, status);
  });

  app.post("/mcp/work-streams/move-tasks", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const disabled = disabledFeatureResponse(c, WORK_STREAMS_FLAG_ID);
    if (disabled) return disabled;
    if (!workStreams) return c.json({ error: "Work streams manager unavailable" }, 503);
    const parsed = await parseBody(c, McpMoveTasksToWorkStreamSchema);
    if (!parsed.ok) return parsed.res;
    const { taskIds, workStream } = parsed.data;
    const results = workStreams.moveTasks(taskIds, workStream === "default" ? null : workStream);
    const ok = results.some(({ status }) => status === "moved" || status === "already_there");
    return c.json({ ok, results });
  });

  app.post("/mcp/tasks/:id/update", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, McpUpdateTaskSchema);
    if (!parsed.ok) return parsed.res;
    const { repository, additionalRepositories, ...patch } = parsed.data;
    const id = c.req.param("id");
    const existing = tasks.get(id);
    if (!existing) return c.json({ error: "no such task" }, 404);
    if (existing.status !== "backlog") {
      return c.json({ error: `task is ${existing.status}, not in the backlog` }, 409);
    }
    const update: UpdateTask = { ...patch };
    if (repository !== undefined) {
      const resolved = await resolveTaskRepositorySelector(repository);
      if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status);
      update.repoRoot = resolved.path;
    }
    if (additionalRepositories !== undefined) {
      update.extraRepoRoots = [];
      for (const selector of additionalRepositories) {
        const resolved = await resolveTaskRepositorySelector(selector);
        if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status);
        update.extraRepoRoots.push(resolved.path);
      }
    }
    const validated = UpdateTaskSchema.safeParse(update);
    if (!validated.success) return c.json({ error: validated.error.message }, 400);
    return updateTask(c, id, validated.data, true, true);
  });

  app.post("/mcp/tasks/cancel", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, McpCancelTaskSchema);
    if (!parsed.ok) return parsed.res;
    const r = await tasks.cancel(parsed.data.taskId);
    return c.json(r, r.ok ? 200 : r.error === "no such task" ? 404 : 409);
  });

  app.post("/mcp/tasks/delete", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, McpDeleteTaskSchema);
    if (!parsed.ok) return parsed.res;
    const r = await tasks.remove(parsed.data.taskId);
    return c.json(r, r.ok ? 200 : r.error === "no such task" ? 404 : 409);
  });

  // Same task authority as creation/update. The dashboard and MCP share every launch gate.
  app.post("/mcp/tasks/:id/dispatch", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    return dispatchSavedTask(c, c.req.param("id"), "agent");
  });

  app.post("/mcp/retros/no-change", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, CompleteRetroNoChangeSchema);
    if (!parsed.ok) return parsed.res;
    const { env, sessionId, cwd } = parsed.data;
    const session = registry.findSessionByEnv(env, sessionId, cwd);
    if (!session) return c.json({ error: "no matching active session" }, 404);
    const result = await tasks.completeRetroNoChange(session.id, cwd);
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json({ task: result.task, sourceTaskId: result.sourceTaskId, replayed: result.replayed });
  });

  // FR-06: a retro tells the outcome ledger what it produced (`report_retro_outcome`). Like the
  // no-change exit above, the body names no task: the daemon attributes the session, decides
  // which completion the report settles, checks the review and reads the commits itself
  // (`outcome-ledger/report.ts`). Behind the `outcome-ledger` preview.
  app.post("/mcp/retros/outcome", requireFeature(OUTCOME_LEDGER_FLAG_ID), async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, ReportRetroOutcomeSchema);
    if (!parsed.ok) return parsed.res;
    const { env, sessionId, cwd, result, reviewId, commits } = parsed.data;
    const session = registry.findSessionByEnv(env, sessionId, cwd);
    if (!session) return c.json({ error: "no matching active session" }, 404);
    const task = registry.taskForSession(session.id, cwd);
    if (!task) return c.json({ error: "no task is attributed to this session" }, 404);
    const outcome = await reportRetroOutcome({
      sessionId: session.id,
      cwd,
      task,
      result,
      reviewId: reviewId ?? null,
      commits: commits ?? [],
    });
    if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
    return c.json(outcome);
  });

  // `get_intent` (docs/plans/editable-intent, plan section 4b): the calling session's own intent.
  // Answers with the preview off too, so the tool can say so rather than fail.
  app.post("/mcp/intent/read", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, McpIntentReadSchema);
    if (!parsed.ok) return parsed.res;
    const { env, sessionId, cwd } = parsed.data;
    const session = registry.findSessionByEnv(env, sessionId, cwd);
    if (!session) return c.json({ error: "no matching active session" }, 404);
    if (!featureEnabled(EDITABLE_INTENT_FLAG_ID)) return c.json({ error: INTENT_PROPOSAL_REFUSALS.off }, 404);
    return c.json(sessionIntentView(registry, session));
  });

  // `propose_intent_change`: the calling session proposes a new intent, as a card for the operator,
  // or applied at once under the task's stop-asking grant (plan section 4b). The proposer is the
  // session its signed Registry credential names, never the body's `env` or `sessionId`, which any
  // holder of the machine token can write: a proposal can change intent, so a body naming another
  // session is refused rather than retargeted.
  app.post("/mcp/intent/propose", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, McpIntentProposeSchema);
    if (!parsed.ok) return parsed.res;
    const { env, sessionId, cwd, proposedIntent, reason } = parsed.data;
    const callerId = sessionControlCaller(registry, c.req.header(SCOUT_SUBMISSION_CREDENTIAL_HEADER));
    if (!callerId) return c.json({ error: "Only a live session Mission Control registered can propose its own intent." }, 403);
    const named = registry.findSessionByEnv(env, sessionId, cwd);
    if (named && named.id !== callerId) return c.json({ error: "A session can only propose its own intent." }, 403);
    const session = registry.getSession(callerId);
    if (!session) return c.json({ error: "no matching active session" }, 404);
    const result = proposeSessionIntent(registry, reviews, session, proposedIntent, reason);
    return result.kind === "refused" ? c.json({ error: result.reason }, result.status) : c.json(result);
  });

  function questionCaller(c: Context, { env, sessionId, cwd }: {
    env: Parameters<Registry["findSessionByEnv"]>[0];
    sessionId?: string | null;
    cwd?: string | null;
  }): { sessionId: string; copilotRunId?: string } | undefined {
    // Restricted Copilot tools act on the session proven by their credential. Body hints
    // still identify ordinary MCP callers, including older children with no credential.
    if (systemResidentCredential(registry, missionMcpCredential(c))) {
      const caller = copilotCaller(c, registry);
      return caller ? { sessionId: caller.sessionId, copilotRunId: caller.runId } : undefined;
    }
    const session = registry.findSessionByEnv(env, sessionId, cwd);
    return session ? { sessionId: session.id } : undefined;
  }

  app.post("/mcp/questions/list", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, ListOpenQuestionsSchema);
    if (!parsed.ok) return parsed.res;
    const caller = questionCaller(c, parsed.data);
    if (!caller) return c.json({ error: "no matching session" }, 404);
    // Filed plan forms too (`openAsks`), each with its kind so the agent can tell the two apart.
    return c.json({ questions: reviews.openAsks(caller.sessionId).map(({ id, kind, title, createdAt, meanwhile, status }) =>
      ({ id, kind, title, createdAt, meanwhile: meanwhile ?? null, status })) });
  });

  app.post("/mcp/questions/:id/withdraw", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, WithdrawQuestionSchema);
    if (!parsed.ok) return parsed.res;
    const caller = questionCaller(c, parsed.data);
    if (!caller) return c.json({ error: "no matching session" }, 404);
    if (caller.copilotRunId) {
      if (c.req.header(MISSION_MCP_TOOL_HEADER) !== "withdraw_question") {
        return c.json({ code: COPILOT_TOOL_NOT_ALLOWED, error: "Copilot must use withdraw_question to withdraw a filed question." }, 403);
      }
      // The turn can change between the tool gate and the awaited request body.
      if (residentTurnOrigin(caller.copilotRunId) === "wake") {
        return c.json({ code: COPILOT_WAKE_CANNOT_ACT, error: "Copilot may not withdraw a question on a wake turn." }, 403);
      }
    }
    try {
      const review = reviews.withdrawQuestion(caller.sessionId, c.req.param("id"), parsed.data.reason);
      return c.json({ id: review.id, status: review.status });
    } catch (error) {
      if (error instanceof ReviewResolutionError) return c.json({ error: error.message }, 409);
      throw error;
    }
  });

  app.get("/mcp/reviews/:id/wait", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    // Answered as a timeout when the daemon stops, so the caller long-polls the next daemon.
    const ended = new AbortController();
    const release = openEndedRequests.add(() => ended.abort());
    try {
      const review = await reviews.wait(c.req.param("id"), WAIT_TIMEOUT_MS,
        AbortSignal.any([ended.signal, c.req.raw.signal]), c.req.query("convertible") === "1");
      if (!review) return c.json({ error: "no such review" }, 404);
      return c.json(review);
    } catch (error) {
      if (error instanceof ReviewResolutionError) return c.json({ error: error.message }, 409);
      throw error;
    } finally {
      release();
    }
  });

  app.post("/mcp/reviews/:id/detach", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, DetachReviewWaitSchema);
    if (!parsed.ok) return parsed.res;
    const session = registry.findSessionByEnv(
      parsed.data.env,
      parsed.data.sessionId,
      parsed.data.cwd,
    );
    if (!session) return c.json({ error: "no matching session" }, 404);
    const review = reviews.detachWait(c.req.param("id"), session.id);
    if (!review) return c.json({ error: "no such review for this session" }, 404);
    return c.json({ id: review.id, detached: true });
  });

  /**
   * The agent's answer to one line comment. Phase 4's whole door.
   *
   * In the `/mcp/reviews` shape - token, `parseBody`, `findSessionByEnv` - and deliberately
   * NOT behind `requireLoopback`: `/mcp/*` is reached by an MCP child that may not present a
   * loopback `host`, and the token is the gate there. Non-blocking by construction: it posts
   * and answers, because an agent must never wait on a human here.
   *
   * The session is established BEFORE the handle is resolved, and that order is the whole
   * safety property: `short_id` is unique per session, so resolving it inside the session
   * that just authenticated is what stops a reply landing on another session's identically
   * named thread.
   */
  app.post("/mcp/file-comments/replies", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const unavailable = fileCommentsUnavailable(c);
    if (unavailable) return unavailable;
    const parsed = await parseBody(c, RespondToFileCommentsSchema);
    if (!parsed.ok) return parsed.res;
    const { env, sessionId, cwd, commentId, body, addressed } = parsed.data;
    const session = registry.findSessionByEnv(env, sessionId, cwd);
    if (!session) return c.json({ error: "no matching session" }, 404);
    try {
      const reply = fileComments!.agentReply(session.id, commentId, body, addressed);
      // Only a released turn is worth waking the walkthrough for. It advances on its own
      // timer regardless, so this is what turns "within ten seconds" into "immediately" -
      // and the walkthrough re-reads everything durably, so nothing is passed to it.
      if (reply.released) fileCommentWalkthrough?.onCommentAnswered(session.id);
      return c.json({
        sessionId: session.id,
        threadId: reply.thread.id,
        commentId: reply.thread.shortId,
        status: reply.thread.status,
        released: reply.released,
      });
    } catch (error) {
      return fileCommentFailure(c, error);
    }
  });

  app.post("/mcp/status", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, StatusSchema);
    if (!parsed.ok) return parsed.res;
    registry.applyStatus(parsed.data.env, parsed.data.sessionId, parsed.data.activity);
    return c.body(null, 204);
  });

  app.post("/mcp/spoken-reply", requireFeature(VOICE_SPOKEN_REPLIES_FLAG), async c => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, BriefedSpokenReplyInputSchema);
    if (!parsed.ok) return c.json({ error: parsed.issues?.[0]?.message ?? parsed.error }, 400);
    const caller = sessionControlCaller(registry, c.req.header(SCOUT_SUBMISSION_CREDENTIAL_HEADER));
    const identity = caller && registry.operatorReplyIdentity(caller);
    if (!caller || !identity) return c.json({ error: "A live registered caller is required." }, 403);
    if (parsed.data.update) {
      const { requestId, update } = parsed.data;
      const admitted = admitWorkUpdate(registry, caller, identity, requestId, update);
      if (admitted === "pending") return c.json({ error: "Checking the active request." }, 425);
      if (!admitted) return c.json({ error: "No eligible new milestone. Continue work without repeating this update." }, 409);
      return c.json({ instruction: "work-update", receipt: null });
    }
    if (!parsed.data.final && parsed.data.kind !== "work") return c.json({ error: "Only work can announce a start." }, 409);
    const session = registry.getSession(caller);
    if (!parsed.data.final) {
      const start = admitWorkStart(registry, caller, identity, parsed.data.requestId);
      if (start === "pending") return c.json({ error: "Reading the delivered request from its native transcript." }, 425);
      if (start) return c.json({ instruction: "work-started", receipt: null });
    }
    const proposal = stageWrittenReply(caller, identity, parsed.data, session && sessionMessages(session), session?.agentSessionId, voiceStateStore.conversation);
    if (proposal && "needsSummary" in proposal) return c.json({
      error: "Supply a spoken summary once for this same request. Keep the full written reply intact. Add or correct just the standalone <spoken>One to three short sentences.</spoken> line, 25 words maximum. Call spoken_reply again with the exact corrected writtenAnswer. Do no other work and use no other tools.",
    }, 409);
    if (proposal && "pending" in proposal) return c.json({ error: "Reading the delivered request from its native transcript." }, 425);
    if (proposal && "needsWrittenAnswer" in proposal) return c.json({ error: "Call spoken_reply again with writtenAnswer set to the exact full final you will write." }, 409);
    if (proposal) {
      // Staged: while replies are filed in the inbox, its spoken version and `covers` are kept
      // for filing and Play. The in-memory takeaway speech uses is unchanged.
      replies?.stage(caller, parsed.data.requestId, { takeaway: parsed.data.takeaway, covers: parsed.data.covers,
        spokenAnswer: parsed.data.spokenAnswer, brief: parsed.data.brief, level: deliveredAnswerLevel(parsed.data.requestId) });
      return c.json(proposal);
    }
    if (session && operatorDeliveryPending(caller, registry.taskForSession(caller, session.cwd)?.id ?? null, parsed.data.requestId)) {
      return c.json({ error: "This request is awaiting delivery confirmation." }, 425);
    }
    return c.json({ error: "No matching delivered request awaiting a final." }, 409);
  });

  // The blocked session's own report: bound to the caller like `/mcp/status` (pane key or
  // Mission session id), never to a body-named target. Refused while the session has a pending
  // `request_input` of its own - it is already waiting on the operator.
  app.post("/mcp/blocker", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, McpReportBlockerSchema);
    if (!parsed.ok) return parsed.res;
    const { env, sessionId, ...body } = parsed.data;
    const session = registry.findSessionByEnv(env, sessionId);
    if (!session) return c.json({ error: "no matching session" }, 404);
    const result = registry.reportBlocker(session.id, body);
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json({ sessionId: session.id, created: result.created, blocker: result.blocker });
  });

  // The session a declared-wait call is about: the one its signed Registry credential names,
  // never the body's `env` or `sessionId`, which any holder of the machine token can write. A
  // body naming a different session is refused rather than silently retargeted.
  const awaitingCaller = (
    c: Context,
    env: Parameters<Registry["findSessionByEnv"]>[0],
    sessionId: string | null,
  ): { ok: true; sessionId: string } | { ok: false; status: 403; error: string } => {
    const caller = sessionControlCaller(registry, c.req.header(SCOUT_SUBMISSION_CREDENTIAL_HEADER));
    if (!caller) return { ok: false, status: 403, error: "Only a live session Mission Control registered can declare or clear its own wait." };
    const named = registry.findSessionByEnv(env, sessionId);
    if (named && named.id !== caller) return { ok: false, status: 403, error: "A session can only declare or clear its own wait." };
    return { ok: true, sessionId: caller };
  };

  // A session declaring it is idle on purpose while a background process finishes. Bound to the
  // caller by its signed credential (`awaitingCaller`), and refused while the session has a
  // `request_input` pending or stands on a blocker.
  app.post("/mcp/awaiting", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, McpReportAwaitingSchema);
    if (!parsed.ok) return parsed.res;
    const { env, sessionId, ...body } = parsed.data;
    const caller = awaitingCaller(c, env, sessionId);
    if (!caller.ok) return c.json({ error: caller.error }, caller.status);
    const result = registry.reportAwaiting(caller.sessionId, body);
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json({ sessionId: caller.sessionId, created: result.created, awaiting: result.awaiting });
  });

  // The session ending its own wait. Not gated on the preview, so a session can always end a
  // wait it declared; with none it is a no-op success.
  app.post("/mcp/awaiting/clear", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, McpClearAwaitingSchema);
    if (!parsed.ok) return parsed.res;
    const caller = awaitingCaller(c, parsed.data.env, parsed.data.sessionId);
    if (!caller.ok) return c.json({ error: caller.error }, caller.status);
    const cleared = registry.clearAwaiting(caller.sessionId, "session", parsed.data.resolution);
    return c.json({ sessionId: caller.sessionId, cleared });
  });

  // The session clearing its own blocker. Clearing a session with none is a no-op success.
  app.post("/mcp/blocker/clear", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, McpClearBlockerSchema);
    if (!parsed.ok) return parsed.res;
    const session = registry.findSessionByEnv(parsed.data.env, parsed.data.sessionId);
    if (!session) return c.json({ error: "no matching session" }, 404);
    const cleared = registry.clearBlocker(session.id, "session", parsed.data.resolution);
    return c.json({ sessionId: session.id, cleared });
  });

  app.post("/mcp/pipelines/adopt", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, McpAdoptPipelineRunSchema);
    if (!parsed.ok) return parsed.res;
    const credential = c.req.header(PIPELINE_CALLER_CREDENTIAL_HEADER);
    const caller = credential ? registry.managedPipelineCaller(credential) : null;
    if (!caller) {
      return c.json({ error: "the caller has no managed Pipeline launch capability" }, 403);
    }
    const task = registry.getTask(caller.taskId);
    if (!task) return c.json({ error: "no matching Pipeline task" }, 404);
    if (!task.pipelineRun) {
      return c.json({ error: "the Pipeline task has no launch reservation" }, 409);
    }
    if (task.sessionId !== caller.sessionId) {
      return c.json({ error: "the caller does not own this Pipeline task" }, 403);
    }
    const session = registry.getSession(caller.sessionId);
    if (session?.state === "exited") return c.json({ error: "no matching active session" }, 404);
    if (session) {
      if (session.cwd !== caller.cwd) {
        return c.json({ error: "the caller does not match the managed Pipeline host" }, 403);
      }
    } else {
      const launch = registry.managedPipelineLaunch(caller.sessionId);
      if (!launch) return c.json({ error: "no matching active session" }, 404);
      if (launch.taskId !== task.id || launch.cwd !== caller.cwd) {
        return c.json({ error: "the caller does not match the pending managed Pipeline host" }, 403);
      }
    }
    const result = tasks.adoptPipelineRun(
      task,
      {
        provider: task.pipelineRun.provider,
        repoRoot: task.repoRoot,
        slug: parsed.data.slug,
      },
      session
        ? { kind: "managed", session }
        : { kind: "managed-launch", sessionId: caller.sessionId },
    );
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json({ task: result.task, replayed: result.replayed });
  });

  app.post("/mcp/pipelines/workspace", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, McpReportPipelineWorkspaceSchema);
    if (!parsed.ok) return parsed.res;
    const credential = c.req.header(PIPELINE_CALLER_CREDENTIAL_HEADER);
    const caller = credential ? registry.managedPipelineCaller(credential) : null;
    if (!caller) {
      return c.json({ error: "the caller has no managed Pipeline launch capability" }, 403);
    }
    const task = registry.getTask(caller.taskId);
    if (!task) return c.json({ error: "no matching Pipeline task" }, 404);
    if (task.sessionId !== caller.sessionId) {
      return c.json({ error: "the caller does not own this Pipeline task" }, 403);
    }
    const session = registry.getSession(caller.sessionId);
    if (session?.state === "exited") return c.json({ error: "no matching active session" }, 404);
    if (session) {
      if (
        session.cwd !== caller.cwd ||
        session.runtime !== "sdk" ||
        session.pipeline !== null
      ) {
        return c.json({ error: "the caller does not match the managed Pipeline host" }, 403);
      }
    } else {
      const launch = registry.managedPipelineLaunch(caller.sessionId);
      if (!launch) return c.json({ error: "no matching active session" }, 404);
      if (launch.taskId !== task.id || launch.cwd !== caller.cwd) {
        return c.json({ error: "the caller does not match the pending managed Pipeline host" }, 403);
      }
    }
    const result = tasks.reportPipelineWorkspace(task.id, parsed.data.path);
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json({ task: result.task, replayed: result.replayed });
  });

  app.post("/mcp/plan-publication", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, McpPlanPublicationSchema);
    if (!parsed.ok) return parsed.res;
    const session = registry.findSessionByEnv(parsed.data.env, parsed.data.sessionId, parsed.data.cwd);
    if (!session || session.state === "exited") return c.json({ error: "no matching active session" }, 404);
    return c.json(manager.planPublicationContext(session.id));
  });

  const planFailureResult = (error: unknown) => ({
    body: { error: error instanceof Error ? error.message : "Plan operation failed" },
    status: error instanceof PlanStoreError ? error.status : 409 as const,
  });
  const planFailure = (c: Context, error: unknown) => {
    const result = planFailureResult(error);
    return c.json(result.body, result.status);
  };
  app.post("/mcp/plans/context", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, McpPlanPublicationSchema.merge(PlanContextInputSchema));
    if (!parsed.ok) return parsed.res;
    const session = registry.findSessionByEnv(parsed.data.env, parsed.data.sessionId, parsed.data.cwd);
    if (!session) return c.json({ error: "Managed plans require a registered Mission Control session; launch or register this session first" }, 403);
    try { return c.json(await planContext(planAuthority(registry, session, parsed.data.repoSlot))); }
    catch (error) { return planFailure(c, error); }
  });
  app.post("/mcp/plans/save", bodyLimit({ maxSize: MANAGED_PLAN_BODY_MAX_BYTES, onError: (c) => c.json({ error: "Plan request is too large" }, 413) }), async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, McpPlanPublicationSchema.merge(SavePlanInputSchema));
    if (!parsed.ok) return parsed.res;
    const session = registry.findSessionByEnv(parsed.data.env, parsed.data.sessionId, parsed.data.cwd);
    if (!session) return c.json({ error: "Managed plans require a registered Mission Control session" }, 403);
    const { env: _env, sessionId: _sessionId, cwd: _cwd, ...input } = parsed.data;
    try {
      const authority = planAuthority(registry, session, input.repoSlot);
      const context = await planContext(authority);
      const task = registry.taskForSession(session.id, session.cwd);
      if (context.policy.storage === "local" && task?.kind === "plan") {
        const manager = workflowManager();
        if (!manager) throw new PlanStoreError("Workflow authority unavailable");
        localPlanAuthorityContext(manager, session.id);
      }
      return c.json(await savePlan(authority, input));
    }
    catch (error) { return planFailure(c, error); }
  });
  app.post("/mcp/plans/publish", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, McpPlanPublicationSchema.merge(PlanReviewInputSchema));
    if (!parsed.ok) return parsed.res;
    const session = registry.findSessionByEnv(parsed.data.env, parsed.data.sessionId, parsed.data.cwd);
    if (!session || !localPlans) return c.json({ error: "Registered plan publication authority unavailable" }, 403);
    try {
      const authority = planAuthority(registry, session, parsed.data.repoSlot);
      await authorizePlan(authority, parsed.data.planId);
      const { manifest } = readPlanRevision(parsed.data.planId, parsed.data.revision);
      const receipt = await localPlans.publish(authority, { repoKey: manifest.repoKey, planId: manifest.planId, revision: manifest.revision });
      localPlans.reconcile();
      return c.json(receipt);
    } catch (error) { return planFailure(c, error); }
  });
  app.post("/mcp/plans/read", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, McpPlanPublicationSchema.extend({ input: ReadPlanInputSchema }));
    if (!parsed.ok) return parsed.res;
    const session = registry.findSessionByEnv(parsed.data.env, parsed.data.sessionId, parsed.data.cwd);
    if (!session) return c.json({ error: "Managed plans require a registered Mission Control session" }, 403);
    try {
      const input = parsed.data.input;
      const authority = planAuthority(registry, session, input.repoSlot);
      if (!input.planId) return c.json(await listPlans(authority, input.cursor));
      await authorizePlan(authority, input.planId);
      if (input.file) return c.json({ content: readPlanFile(input.planId, input.revision!, input.file).toString("utf8") });
      const saved = readPlanRevision(input.planId, input.revision!);
      return c.json({ ...saved, ...(saved.manifest.policy.storage === "local" && localPlans ? { readiness: localPlans.readiness(saved.manifest) } : {}) });
    } catch (error) { return planFailure(c, error); }
  });
  app.get("/api/sessions/:id/plans", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "No such session" }, 404);
    try {
      const slot = c.req.query("repoSlot");
      const cursor = PlanCatalogCursorSchema.optional().safeParse(c.req.query("cursor"));
      if (!cursor.success) return c.json({ error: "Invalid plan catalog cursor" }, 400);
      const authorities = slot === undefined ? sessionPlanAuthorities(registry, session) : [planAuthority(registry, session, slot)];
      return c.json(await listPlans(authorities, cursor.data));
    }
    catch (error) { return planFailure(c, error); }
  });
  app.get("/api/plans/:id/:revision", (c) => {
    try {
      const saved = readPlanRevision(c.req.param("id"), Number(c.req.param("revision")));
      return c.json({ ...saved, ...(saved.manifest.policy.storage === "local" && localPlans ? { readiness: localPlans.readiness(saved.manifest) } : {}) });
    }
    catch (error) { return planFailure(c, error); }
  });
  app.get("/api/plans/:id/:revision/files/:file", (c) => {
    try {
      const bytes = readPlanFile(c.req.param("id"), Number(c.req.param("revision")), c.req.param("file"));
      return c.body(new Uint8Array(bytes), 200, { "Content-Type": "text/plain; charset=utf-8", "Content-Disposition": "attachment", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox; default-src 'none'", "Cache-Control": "no-store" });
    } catch (error) { return planFailure(c, error); }
  });

  app.post("/mcp/workflow-evidence", bodyLimit({
    maxSize: WORKFLOW_EVIDENCE_BODY_MAX_BYTES,
    onError: (c) => c.json({ error: "Workflow evidence request is too large" }, 413),
  }), async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, SubmitWorkflowEvidenceSchema);
    if (!parsed.ok) return parsed.res;
    if (parsed.data.sessionId && (transferForNote(parsed.data.sessionId) || transferForSource(parsed.data.sessionId))) {
      return c.json({ error: "Handoff awaiting discovery. Retry evidence registration after the terminal transfer is verified", code: "handoff_awaiting_discovery", retryable: true }, 409);
    }
    const session = registry.findSessionByEnv(
      parsed.data.env,
      parsed.data.sessionId,
      parsed.data.cwd,
    );
    if (!session || session.state === "exited") {
      return c.json({ error: "no matching active session" }, 404);
    }
    try {
      return c.json(await manager.stageAgentEvidence(session.id, {
        images: parsed.data.images,
        artifacts: parsed.data.artifacts,
        commandOutputs: parsed.data.commandOutputs,
        coverage: parsed.data.coverage,
        withdrawClientCriterionIds: parsed.data.withdrawClientCriterionIds,
        withdrawClientItemIds: parsed.data.withdrawClientItemIds,
      }));
    } catch (error) {
      const known = error instanceof WorkflowImageEvidenceError ? error : null;
      return c.json({
        error: known?.message ?? "Workflow evidence staging failed",
        code: known?.code ?? "workflow_evidence_failed",
      }, (known?.status ?? 409) as 400 | 403 | 404 | 409 | 410);
    }
  });

  // --- ensemble member submission (token-guarded MCP; attribution is server-side) ---
  app.post("/mcp/ensembles/submit", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const manager = ensembleManager();
    if (!manager) return c.json({ error: "Ensemble manager unavailable" }, 503);
    const parsed = await parseBody(c, SubmitEnsembleResultSchema);
    if (!parsed.ok) return parsed.res;
    // No id from the caller: the member is derived from its authenticated session, its Task, and
    // its worktree. A guessed ensemble/member id reaches nothing.
    const result = await manager.submitFromSession({
      env: parsed.data.env,
      sessionId: parsed.data.sessionId,
      cwd: parsed.data.cwd,
      claims: parsed.data.result,
    });
    const response = ensembleSubmitResponse(result);
    return c.json(response.body, response.status);
  });

  // --- scout report submission (token-guarded MCP; attribution is server-side) ---
  //
  // The one door a scout's evidence comes through, and the shape of the body is the argument:
  // a report path, a summary, tags, and locators made of a slot this task was issued. No task,
  // session, episode, producer, archive, destination, or absolute path - the daemon derives
  // every one of those from the authenticated session, so a submission can neither archive on
  // another scout's behalf nor choose where the bytes land.
  //
  // Deliberately does NOT write task status. Completion is the task owner's, and a scout that
  // has submitted is a scout that CAN finish, not one that has - see `TaskManager.complete`.
  app.post("/mcp/scouts/submit", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const library = archiveLibrary();
    if (!library) return c.json({ error: "archive library unavailable" }, 503);
    const parsed = await parseBody(c, SubmitScoutArtifactsSchema);
    if (!parsed.ok) return parsed.res;
    const authority = verifyScoutSubmissionCredential(
      c.req.header(SCOUT_SUBMISSION_CREDENTIAL_HEADER),
    );
    if (!authority) {
      return c.json({ error: "this session has no valid report capability. Let Mission Control observe the live session, then use its current MCP bridge to retry." }, 403);
    }
    if (parsed.data.sendToInbox) {
      const disabled = disabledFeatureResponse(c, INBOX_SCOUT_REPORTS_FLAG_ID);
      if (disabled) return disabled;
      if (!reports) return c.json({ error: "Reports are unavailable in this build" }, 503);
    }
    const result = await library.submit({
      authority,
      sendToInbox: parsed.data.sendToInbox && reports ? async (sessionId, scout) => {
        const session = registry.getSession(sessionId);
        if (!session) throw new Error("Scout session disappeared");
        return (await reports.postScout(session, scout)).id;
      } : undefined,
      submission: {
        files: parsed.data.files,
        title: parsed.data.title,
        reportPath: parsed.data.reportPath,
        summary: parsed.data.summary,
        tags: parsed.data.tags,
        supporting: parsed.data.supporting,
      },
    });
    if (result.ok) {
      return c.json({ ok: true, replayed: result.replayed, archive: result.archive, reportId: result.reportId });
    }
    // An attribution refusal carries its own status (no live session, not a scout, already
    // terminal). A capture refusal is always a 409: the request was well formed and the
    // checkout is untouched, so the agent fixes the named paths and calls again.
    const status = "status" in result ? (result.status as 400 | 404 | 409 | 500 | 503) : 409;
    return c.json({ error: result.problems.join("; "), problems: result.problems }, status);
  });

  // --- ensemble catalog: list, side-effect-free preview, idempotent create ---
  app.get("/api/ensembles", (c) => {
    const manager = ensembleManager();
    if (!manager) return c.json({ error: "Ensemble manager unavailable" }, 503);
    // Compact summaries only; full members/artifacts/evaluations stay on the detail route. An
    // optional status filter and a bounded page keep the list bounded when a strategy launches many.
    const statusFilter = c.req.query("status");
    const limit = boundedLimit(c.req.query("limit"), ENSEMBLE_LIMITS.detailPageSize);
    const all = manager.summaries();
    const filtered = statusFilter ? all.filter((s) => s.status === statusFilter) : all;
    return c.json({ ensembles: filtered.slice(0, limit), total: filtered.length });
  });

  app.post("/api/ensembles/preview", async (c) => {
    const manager = ensembleManager();
    if (!manager) return c.json({ error: "Ensemble manager unavailable" }, 503);
    const parsed = await parseBody(c, EnsemblePreviewSchema);
    if (!parsed.ok) return parsed.res;
    // Side-effect-free: nothing is pinned or launched, so a bad draft is a 200 carrying its own
    // validation result, never a refusal status - the form shows the issues inline.
    return c.json(await manager.preview(parsed.data));
  });

  app.post("/api/ensembles", async (c) => {
    const manager = ensembleManager();
    if (!manager) return c.json({ error: "Ensemble manager unavailable" }, 503);
    const parsed = await parseBody(c, EnsembleCreateInputSchema);
    if (!parsed.ok) return parsed.res;
    const outcome = await manager.createAndLaunch(parsed.data);
    if (!outcome.ok) {
      const status = outcome.reason === "request_conflict" ? 409 : 400;
      return c.json({ error: outcome.reason, code: `ensemble_create_${outcome.reason}`, issues: outcome.issues }, status);
    }
    // `created: false` is the response-loss retry doing exactly what the source key exists for - one
    // run, not a second fleet - so it is a 200, not a conflict.
    return c.json({ run: outcome.run, summary: outcome.summary, created: outcome.created }, outcome.created ? 201 : 200);
  });

  app.post("/api/ensembles/:id/actions", async (c) => {
    const manager = ensembleManager();
    if (!manager) return c.json({ error: "Ensemble manager unavailable" }, 503);
    const parsed = await parseBody(c, EnsembleActionSchema);
    if (!parsed.ok) return parsed.res;
    const result = await manager.applyAction(c.req.param("id"), parsed.data);
    if (result.ok) {
      return c.json({ summary: result.summary, decision: result.decision ?? null, replayed: result.replayed ?? false });
    }
    const status = result.reason === "not_found" ? 404 : result.reason === "conflict" ? 409 : result.reason === "unavailable" ? 503 : 400;
    return c.json({ error: result.detail, code: `ensemble_action_${result.reason}` }, status);
  });

  app.delete("/api/ensembles/:id", async (c) => {
    const manager = ensembleManager();
    if (!manager) return c.json({ error: "Ensemble manager unavailable" }, 503);
    const parsed = await parseBody(c, EnsembleDeleteSchema);
    if (!parsed.ok) return parsed.res;
    // Terminal-only, and the id must be echoed in the body: deletion removes generated private refs,
    // and this is the one place an ensemble's evidence is destroyed.
    const result = await manager.deleteRun(c.req.param("id"), parsed.data.confirmId);
    if (result.ok) return c.json({ deleted: true });
    const status =
      result.reason === "not_found"
        ? 404
        : result.reason === "not_terminal"
          ? 409
          : result.reason === "incomplete"
            ? 500
            : 400;
    return c.json({ error: result.detail, code: `ensemble_delete_${result.reason}` }, status);
  });

  // --- ensemble read + manual submission (localhost only) ---
  app.get("/api/ensembles/:id", (c) => {
    const manager = ensembleManager();
    if (!manager) return c.json({ error: "Ensemble manager unavailable" }, 503);
    const detail = manager.detail(c.req.param("id"));
    if (!detail) return c.json({ error: "no such ensemble" }, 404);
    // Bounded on the way out: a later strategy may generate hundreds of events or attempts, and a
    // detail read must not become an unbounded transfer. The full patch is never here - it is its
    // own on-demand route.
    const eventsLimit = boundedLimit(c.req.query("eventsLimit"), ENSEMBLE_LIMITS.detailPageSize);
    const attemptsLimit = boundedLimit(c.req.query("attemptsLimit"), ENSEMBLE_LIMITS.detailPageSize);
    const events = detail.events.slice(-eventsLimit);
    const attempts = detail.attempts.slice(0, attemptsLimit);
    return c.json({
      ...detail,
      events,
      attempts,
      pagination: {
        eventsTotal: detail.events.length,
        eventsReturned: events.length,
        attemptsTotal: detail.attempts.length,
        attemptsReturned: attempts.length,
      },
    });
  });

  app.get("/api/ensembles/:id/artifacts/:artifactId", (c) => {
    const manager = ensembleManager();
    if (!manager) return c.json({ error: "Ensemble manager unavailable" }, 503);
    const detail = manager.detail(c.req.param("id"));
    if (!detail) return c.json({ error: "no such ensemble" }, 404);
    const artifact = detail.artifacts.find((a) => a.id === c.req.param("artifactId"));
    if (!artifact) return c.json({ error: "no such artifact" }, 404);
    // Metadata and bounded evidence only; the exact patch is the separate `/patch` route.
    return c.json({ artifact });
  });

  app.get("/api/ensembles/:id/artifacts/:artifactId/patch", async (c) => {
    const manager = ensembleManager();
    if (!manager) return c.json({ error: "Ensemble manager unavailable" }, 503);
    const detail = manager.detail(c.req.param("id"));
    if (!detail) return c.json({ error: "no such ensemble" }, 404);
    const artifact = detail.artifacts.find((a) => a.id === c.req.param("artifactId"));
    if (!artifact) return c.json({ error: "no such artifact" }, 404);
    if (artifact.status !== "ready" || artifact.kind === null) {
      return c.json({ error: `artifact is ${artifact.status ?? "unreadable"}` }, 409);
    }
    const adapter = artifactAdapterFor(artifact.kind);
    if (!adapter) return c.json({ error: `no adapter for ${artifact.kind} artifacts` }, 409);
    // Two cheaper questions than "the whole patch", both narrowing the patch text alone:
    // `?path=` is one exact file's hunks: a directory is refused, an absent file is an empty
    // patch, and either end of a rename selects that same one-file rename diff.
    // `?filesOnly=1` is the file list with no patch body at all. The statistics come back
    // complete either way, so `files` - never an empty patch - says whether a file was touched.
    //
    // ONE path per request, and a repeated key is refused rather than quietly reduced to the
    // first. The `/api/sessions/:id/standards` route above is the precedent for why there is no
    // list form: a few hundred encoded paths as query params overrun Node's 16KB default
    // `maxHeaderSize` and the request never arrives, which the caller can only see as an empty
    // answer. Taking the first of several would be the same silent wrongness in miniature - a
    // caller that meant to batch would get one file's diff labelled as the set.
    const requestedPaths = c.req.queries("path") ?? [];
    if (requestedPaths.length > 1) {
      return c.json({ error: "one path per request: repeat the request, not the path parameter" }, 400);
    }
    const path = requestedPaths[0];
    if (path !== undefined) {
      const refusal = snapshotPathRefusal(path);
      if (refusal) return c.json({ error: refusal }, 400);
    }
    const filesOnly = ["1", "true"].includes(c.req.query("filesOnly") ?? "");
    // Materialized on demand from the immutable commit, never stored - the ref lives in the shared
    // git dir, so the run's repo root can read it. The cap is explicit and its truncation honest.
    const maxBytes = boundedLimit(c.req.query("maxBytes"), 400 * 1024, 4 * 1024 * 1024);
    try {
      const material = await adapter.materialize(artifact.locator, {
        repoPath: detail.run.repoRoot,
        maxPatchBytes: maxBytes,
        paths: path === undefined ? undefined : [path],
        patch: !filesOnly,
      });
      return c.json(material);
    } catch (error) {
      if (error instanceof SnapshotPathRefused) return c.json({ error: error.message }, 400);
      throw error;
    }
  });

  app.post("/api/ensembles/:id/members/:memberId/submit", async (c) => {
    const manager = ensembleManager();
    if (!manager) return c.json({ error: "Ensemble manager unavailable" }, 503);
    const parsed = await parseBody(c, EnsembleMemberSubmitSchema);
    if (!parsed.ok) return parsed.res;
    // The operator names the member, but the daemon still verifies it is active and holds a live
    // worktree before capturing, and labels the result `operator` rather than a session's provenance.
    const result = await manager.submitManual(c.req.param("id"), c.req.param("memberId"), parsed.data.result);
    const response = ensembleSubmitResponse(result);
    return c.json(response.body, response.status);
  });

  const resolveReview = createReviewResolver(registry, reviews, residentInstructions,
    (session, by) => foremanWriteRefusal(registry, composerActivity, session, by, true), authoringProposals);
  app.post("/api/reviews/:id/resolve", async (c) => {
    const parsed = await parseBody(c, ResolveReviewSchema);
    if (!parsed.ok) return parsed.res;
    const by = sessionControlActor(c.req.raw) ?? parsed.data.by;
    const id = c.req.param("id");
    const voiceClaim = c.req.header(VOICE_FORM_CLAIM_HEADER);
    const target = registry.getReview(id);
    const native = voiceClaim && target && target.status === "pending" && by === "human" && isIntentOperator(c)
      && trustedLoopbackJsonRequest(c) && parsed.data.action === "answer" && parsed.data.response?.trim()
      && (target.kind === "input" || (target.kind === "plan-decisions" && parsed.data.voiceSubmitId))
      ? registry.voiceRouter?.formOwner?.beginNativeSubmission("inbox", voiceClaim, (_, binding) =>
        binding?.id === id && binding.revision === inboxPin(target).revision &&
        binding.submissionDigest === inboxDigest(parsed.data.response, parsed.data.selections, parsed.data.approveFutureBundles === true))
      : undefined;
    if (voiceClaim !== undefined && !native) return c.json({ error: "This voice answer is no longer available." }, 409);
    // Who may be recorded as answering: the dashboard for `human`, the token for `foreman`
    // (plan 8.3). Later phases must not add a bypass here; the phone has its own guarded route.
    const callerRefusal = reviewResolveRefusal(c, by, !!native);
    if (callerRefusal) return c.json({ error: callerRefusal }, 403);
    if (parsed.data.voiceSubmitId) {
      const review = registry.getReview(id);
      if (!featureEnabled(VOICE_FLAG) || !getVoiceConfig().planFormsByVoice || by !== "human" ||
          parsed.data.action !== "answer" || review?.kind !== "plan-decisions" || review.status !== "pending" ||
          !registry.voiceRouter?.forms.take(parsed.data.voiceSubmitId, id, voiceClaim)) {
        return c.json({ error: "The voice submit request expired." }, 409);
      }
      const effectiveDecisions = restoreRequestInputText(
        review.kind,
        review.decisions ?? null,
        featureEnabled(INBOX_DIRECT_ANSWERS_FLAG_ID),
      );
      const complete = effectiveDecisions?.every(d => {
        const answer = parsed.data.selections?.find(s => s.decisionId === d.id);
        return answer && (answer.chat || (d.allowOther && answer.other?.trim()) || answer.selected.some(id => d.options.some(o => o.id === id)));
      });
      if (!complete) return c.json({ error: "Answer every decision first." }, 400);
    }
    const { response, action } = parsed.data;
    const review = registry.getReview(id);
    const decisionRequestId = parsed.data.workflowDecisionRequestId;
    if (decisionRequestId && !workflowDecisionChannel) {
      return c.json({ code: "workflow_decision_channel_unavailable",
        error: WORKFLOW_DECISION_CHANNEL_UNAVAILABLE }, 409);
    }
    const workflowDecisionVerified = !!(decisionRequestId && response && action === "answer"
      && review?.kind === "input" && (review.workflowDecisionEligible ?? review.snoozable)
      && by === "human" && trustedLoopbackJsonRequest(c) && !sessionControlCallerRefusal(c)
      && c.req.header("x-mission-operation-actor") !== "foreman"
      && await authorizeWorkflowDecision({ reviewId: id, requestId: decisionRequestId, decision: response }));
    if (decisionRequestId && !workflowDecisionVerified) {
      return c.json({ error: "The desktop could not verify this answer. Try submitting it again." }, 403);
    }
    const click = parsed.data.goalAmendmentClick;
    const confirmed = !!(click && review && by === "human" && !sessionControlCallerRefusal(c)
      && await (authorizeSessionControl ?? sessionControlAuthorization())({
        requestId: click, enabled: true, sessionId: review.sessionId, goalAmendmentReviewId: id,
      }));
    // An intent card: the operator's alone (contract C9), and a desktop click armed for its session
    // labels the answer `desktop` (contract C7). Read only for an intent card, so no other answer
    // spends a click.
    const intentCard = !!review && isIntentProposalReview(review);
    const intentClick = intentCard ? parsed.data.intentClick : undefined;
    const intent = {
      operator: intentCard && isIntentOperator(c),
      surface: (intentClick && review && await (authorizeSessionControl ?? sessionControlAuthorization())({
        requestId: intentClick, enabled: true, sessionId: review.sessionId, intentClick: true,
      }) ? "desktop" : "browser") as IntentSurface,
    };
    if (native) {
      if (review?.kind === "input" && (review.workflowDecisionEligible ?? review.snoozable) &&
          !parsed.data.selections?.every(a => a.chat) && !workflowDecisionVerified) {
        return c.json({ error: "Confirm this workflow decision in the desktop app." }, 403);
      }
      if (!native.commit()) return c.json({ error: "The voice answer changed. Review and submit it again." }, 409);
    }
    // Keep the desktop verification and the operator's answer in the ledger.
    // An exact workflow retry does not change the requirements it asks to retry.
    const retryOnly = workflowDecisionVerified && review && response && featureEnabled(WORKFLOW_SESSION_RECOVERY_FLAG_ID)
      && isRecoveryRetryAnswer(review, parsed.data.selections, response, workflowManager());
    const result = resolveReview(id, parsed.data, by, {
      desktopConfirmed: confirmed, workflowDecisionVerified: retryOnly ? "recovery" : workflowDecisionVerified, intent,
    });
    return result.kind === "committed" ? c.json(result.review) : c.json({ error: result.error }, result.status);
  });

  // Who is asking to snooze or wake a question: `reviewOperatorActor` (`operator-caller.ts`).
  const ONLY_THE_OPERATOR = "Only the operator can choose Remind me later";

  // "Remind me later" on a request_input question. The operator's alone: a session driving
  // another through session control may answer its questions, but parking one tells its agent
  // to carry on without a person, which is not a call one agent makes for another. Session
  // control offers no snooze command today; the manager refuses any other actor regardless.
  app.post("/api/reviews/:id/snooze", async (c) => {
    const parsed = await parseBody(c, SnoozeReviewSchema);
    if (!parsed.ok) return parsed.res;
    const by = reviewOperatorActor(c);
    if (!by) return c.json({ error: ONLY_THE_OPERATOR }, 403);
    try {
      const updated = reviews.snooze(
        c.req.param("id"),
        reviewSnoozeDelay(parsed.data.delay).ms,
        parsed.data.meanwhile,
        Date.now(),
        by,
      );
      if (!updated) return c.json({ error: "no such review" }, 404);
      return c.json(updated);
    } catch (error) {
      if (error instanceof SnoozeActorRefusal) return c.json({ error: error.message }, 403);
      if (error instanceof ReviewResolutionError) return c.json({ error: error.message }, 409);
      throw error;
    }
  });

  // Answer now: bring a snoozed question back to the operator before its time. The operator's
  // too, by the same test: it reopens a question the operator chose to set aside.
  app.post("/api/reviews/:id/wake", (c) => {
    if (reviewOperatorActor(c) !== "human") return c.json({ error: "Only the operator can bring back a snoozed question" }, 403);
    const current = registry.getReview(c.req.param("id"));
    if (!current) return c.json({ error: "no such review" }, 404);
    if (current.status !== "snoozed") return c.json({ error: "This question is not snoozed" }, 409);
    const updated = reviews.wake(current.id);
    if (!updated) return c.json({ error: "This question is not snoozed" }, 409);
    return c.json(updated);
  });

  // --- session actions (localhost only) ---
  app.post("/api/sessions/:id/composer-activity", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, ComposerActivitySchema);
    if (!parsed.ok) return parsed.res;
    composerActivity.record(session.id, parsed.data.clientId, parsed.data);
    return c.json({ ok: true });
  });

  /**
   * A human composer send. Only the operator's own dashboard can carry a recalled spoken row back
   * out as a voice request; any other caller's send is typed, as it always was.
   */
  function submitComposerMessage(manager: PendingTurnManager, c: Context, sessionId: string,
    data: { text: string; answerAloud?: boolean; answerCommand?: boolean; recalledTurnId?: string }) {
    const operator = sessionControlCallerRefusal(c) === null;
    if (!operator || !data.recalledTurnId) return manager.submit(sessionId, data.text, operator, data.answerAloud, data.answerCommand);
    const result = manager.submitRecalled(sessionId, data.text, data.recalledTurnId, data.answerAloud, data.answerCommand);
    // As the spoken deliverer does: queued speech can convert an open question now, not at its next poll.
    if (result.pendingTurn?.spokenWords !== undefined) reviews.tryFileForQueuedSpeech(sessionId);
    // A reply sent from a Reply, recalled and sent again, is still that Reply's answer: its new
    // request inherits the Reply's scope as the recalled one would have.
    if (result.ok && result.pendingTurn) replies?.replyRequestResent(data.recalledTurnId, result.pendingTurn.id);
    return result;
  }

  app.post("/api/sessions/:id/send", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, SendTextSchema);
    if (!parsed.ok) return parsed.res;
    const origin = sessionControlActor(c.req.raw) ? "session" : parsed.data.origin;
    // The twin of /inject's backstop, and the reason `origin` exists on this schema at
    // all: the Foreman worker splits one delivery across the two routes, sending a
    // SUBMITTED answer through /inject and an unsubmitted one - a draft the model asked to
    // leave in the composer - through here. Gating only the submitted half would leave
    // text appearing in an uninvited session's composer, which is the same intrusion
    // arriving one Enter short.
    const refusal = foremanWriteRefusal(registry, composerActivity, registry.getSession(session.id) ?? session, origin);
    if (refusal) {
      return c.json({ error: refusal.error }, refusal.status);
    }
    if (origin === "human" && parsed.data.submit && pendingTurns) {
      const result = submitComposerMessage(pendingTurns, c, session.id, parsed.data);
      if (result.ok && result.pendingTurn) retainTurnOperation(result.pendingTurn.id, promptActor(origin, c.req.raw.headers));
      return c.json(result, result.ok ? 200 : 409);
    }
    // A literal newline can submit a terminal prompt even without the trailing Enter.
    const literalSubmit = /[\r\n]/.test(parsed.data.text);
    const startsTerminalTurn = session.runtime === "terminal" && (parsed.data.submit || literalSubmit);
    const draining = () => ({
      ok: false as const, pasted: false as const, error: new LiveRunDraining().message, code: LIVE_RUN_DRAINING_CODE,
    });
    if (startsTerminalTurn && !liveRun.allowsStart()) return c.json(draining(), 409);
    // These words may race a delegated send of the same ones; say so before they are written.
    // An unsubmitted draft counts too: the operator's Enter turns it into a message outside
    // Mission Control, so it stays in flight until the race window closes.
    const otherSend = noteOtherSend({ key: noteKeyFor(session), transcript: sessionMessages(session) }, parsed.data.text);
    // A person's words (the operator's, or a controlling session's) are always the session's
    // wake, even when they repeat an automated delivery still on its way, so say so first.
    // Taken back only on positive evidence that nothing landed, below; an unknown outcome keeps
    // it, since the person's turn may still start.
    let personSend: PersonDelivery | null = null;
    if (origin === "human" || origin === "session") {
      try {
        personSend = notePersonDelivery(session.id, parsed.data.text);
      } catch (error) {
        if (!(error instanceof PersonAttributionError)) throw error;
        // Refused before anything is written: what these words are could not be stored on the
        // waiting session's wait. Nothing landed, so it races nothing either.
        if (otherSend) withdrawOtherSend(otherSend);
        return c.json({ ok: false, error: error.message, pasted: false }, 500);
      }
    }
    // An embedded session has no composer to type into, and `submit` has no meaning for it:
    // a turn is one acked call, not a paste followed by an Enter that may or may not land.
    // `canMessage` is what the Send box asks, so this arm is what makes that button honest.
    if (session.runtime === "sdk") {
      const sent = await deliverToDriver(
        sdkSessions,
        session,
        parsed.data.text,
        origin === "foreman" ? () => foremanBlockedNow(registry, session.id, origin) : undefined,
        origin,
      );
      // A driver refusal is positive evidence nothing landed, so it races nothing after all.
      if (sent.pasted === false) {
        if (otherSend) withdrawOtherSend(otherSend);
        withdrawPersonDelivery(personSend);
      }
      // AFTER the delivery, because "delivered" is the only fact worth recording and it is
      // not known before. No text, no length and no draft content travels with it: the
      // question this answers is how often conversation operations land, not what they said.
      observeSessionOperation({
        session,
        operation: "send",
        outcome: sent.ok ? "delivered" : "refused",
        actor: promptActor(origin, c.req.raw.headers),
        operationId: resolveOperationContext(c.req.raw.headers).operationId ?? undefined,
      });
      if (sent.code === LIVE_RUN_DRAINING_CODE) return c.json(sent, 409);
      return c.json(
        {
          ok: sent.ok,
          ...(sent.delivery ? { delivery: sent.delivery } : {}),
          ...(sent.error ? { error: sent.error } : {}),
        },
        sent.ok ? 200 : 500,
      );
    }
    using _operation = startsTerminalTurn ? liveRun.track() : undefined;
    let admitted = false;
    let drainRefused = false;
    let releaseSubmission: (() => void) | undefined;
    const r = await sendText(session, parsed.data.text, parsed.data.submit, undefined, phase => {
      const blocker = foremanBlockedNow(registry, session.id, origin) ?? registry.promptResourceBlockerForSession(session.id);
      if (blocker) return blocker;
      if (startsTerminalTurn && !admitted) {
        if (!liveRun.allowsStart()) {
          drainRefused = true;
          return draining().error;
        }
        admitted = true;
      }
      if (startsTerminalTurn && (phase === "submit" || literalSubmit)) {
        releaseSubmission ??= pendingTurns?.retainTerminalSubmission(session.id, Date.now());
      }
      return null;
    });
    if (r.pasted === false || (r.submitRefused && !literalSubmit)) releaseSubmission?.();
    if (r.pasted === false) {
      if (drainRefused && otherSend) withdrawOtherSend(otherSend);
    }
    // Refused before anything reached the pane (no handle, the pane lock held, a guard): the
    // person's words never landed. A write that was attempted, even one whose Enter failed and
    // left a draft, keeps the announcement.
    if (!r.ok && r.pasted === false) withdrawPersonDelivery(personSend);
    observeSessionOperation({
      session,
      // An unsubmitted write leaves a draft in somebody's composer and starts no turn, which
      // is a different operation from a send and is recorded as one.
      operation: parsed.data.submit ? "send" : "queued",
      outcome: r.ok ? "delivered" : "refused",
      actor: promptActor(origin, c.req.raw.headers),
      operationId: resolveOperationContext(c.req.raw.headers).operationId ?? undefined,
    });
    if (drainRefused) return c.json(draining(), 409);
    return c.json(r, r.ok ? 200 : 500);
  });

  // A Stuck row's fixed message, or a Stalled card's in Idle: Nudge, Continue or Tell it to push.
  // The request names a kind; the outbox picks the words and records them as daemon-written, so
  // the agent's prompt hook never takes them for the operator's Goal. A free-form reply from the
  // same row goes through /send like any other message.
  postRecovery(app, "inbox-message", async (c) => {
    const parsed = await parseBody(c, InboxMessageSchema);
    // A driver can replace the conversation while the request body is being read.
    const session = registry.getSession(c.req.param("id")!);
    if (!session) return c.json({ ok: false, error: "no such session" }, 404);
    if (!parsed.ok) return parsed.res;
    if (!pendingTurns) return c.json({ ok: false, error: "pending turns are unavailable" }, 503);
    const manager = parsed.data.runId && featureEnabled(WORKFLOW_INBOX_CARDS_FLAG_ID) ? workflowManager() : null;
    const run = manager && parsed.data.runId && manager.store.runSummary(parsed.data.runId);
    if (manager && (!run || run.sessionId !== session.id || run.bindingState !== "active" || run.noteKey !== noteKeyFor(session))) {
      return c.json({ error: "This run no longer belongs to this session." }, 409);
    }
    const result = pendingTurns.submitInboxMessage(session.id, parsed.data.kind);
    if (result.ok && result.pendingTurn) retainTurnOperation(result.pendingTurn.id, promptActor("human", c.req.raw.headers));
    const response = c.json(result, result.ok ? 200 : 409);
    return run && manager ? { store: manager.store, result, response, runId: run.id, move: parsed.data.kind } : response;
  });

  // Answer the option menu a session is showing by selecting a row.
  //
  // A refusal is a 409, not a 500: every way this fails is the pane declining to confirm
  // (no menu on screen, the row moved, the dialog closed under us), which is a state
  // conflict rather than a server fault - and, because the Enter is never pressed, the
  // child is left exactly as it was found. Foreman's client throws on it either way; the
  // distinction is for the human reading the log, who should not be hunting a crash.
  app.post("/api/sessions/:id/select-option", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, SelectOptionSchema);
    if (!parsed.ok) return parsed.res;
    const by = sessionControlActor(c.req.raw) ?? parsed.data.by;
    // An absent invite stays 403 because it will not change when the pane settles. Active
    // human composition is 409 because retrying after the quiet period is expected.
    // Nothing is typed and no ask is retired in either case.
    const refusal = foremanWriteRefusal(registry, composerActivity, session, by, true);
    if (refusal) {
      return c.json({ ok: false as const, error: refusal.error }, refusal.status);
    }
    // Held before either branch delivers, because both clear the ask they answered - see
    // `retireForemanNoteForDialog`.
    const asked = activePaneDialog(session);
    // One route, two runtimes, one refusal code. A driver request is answered by resolving
    // the callback the agent is blocked on rather than by walking a cursor, but everything
    // the CALLER sees is the same - `{number, label}` in, 409 and "nothing was selected"
    // out - which is what keeps the dashboard's prompt, Foreman's `answer.option` and the
    // MCP tool on one grammar instead of three.
    if (session.runtime === "sdk") {
      const r = await answerDriverRequest(
        sdkSessions,
        session,
        (dialog) => driverOptionAnswer(dialog, parsed.data),
        { reviews, by, requestId: parsed.data.requestId, operator: isIntentOperator(c) },
      );
      if (r.ok) retireForemanNoteForDialog(registry, session, asked, by);
      observeQuestionResponse(session, r.ok, by, c.req.raw.headers);
      return c.json(r, r.ok ? 200 : 409);
    }
    // Re-read at the Enter: the walk to the row takes captures, and a pause can freeze the
    // agent in between. `session` is the snapshot from before it.
    const r = await selectPaneOption(session, parsed.data, panes, () => writeHold(registry.getSession(session.id) ?? session));
    if (r.ok) retireForemanNoteForDialog(registry, session, asked, by);
    observeQuestionResponse(session, r.ok, by, c.req.raw.headers);
    return c.json(r, r.ok ? 200 : 409);
  });

  // Fill in and send a multi-select `AskUserQuestion`. Separate from select-option because
  // pressing a row of one of these answers nothing - it ticks a box, and the answers reach
  // Claude only when the form's Submit tab is confirmed (see `submitPaneForm`).
  //
  // 409 on refusal for the same reason as above: every failure is the pane declining, and
  // the walk stops before the send rather than half-way through it.
  app.post("/api/sessions/:id/submit-options", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, SubmitOptionsSchema);
    if (!parsed.ok) return parsed.res;
    const by = sessionControlActor(c.req.raw) ?? parsed.data.by;
    // See `/select-option`: refuse before the shape check and before anything is ticked.
    const refusal = foremanWriteRefusal(registry, composerActivity, session, by, true);
    if (refusal) {
      return c.json({ ok: false as const, error: refusal.error }, refusal.status);
    }
    const { options, answers } = parsed.data;
    // See the same line in `/select-option`: the ask is gone once it has been answered.
    const asked = activePaneDialog(session);
    // The two bodies are not interchangeable, and each runtime takes exactly one. A pane
    // form is a list of checkbox ROWS on one screen; a driver form is an answers map across
    // several questions, each numbering its own options from 1. Sending the wrong one is a
    // caller bug, so it is refused rather than coerced - a flattened driver form would tick
    // the right-numbered row of the wrong question.
    if (session.runtime === "sdk") {
      if (!answers) {
        return c.json(
          { ok: false, error: "this session's form is answered with a driver answers map" },
          409,
        );
      }
      const r = await answerDriverRequest(
        sdkSessions,
        session,
        (dialog) => driverFormAnswer(dialog, answers, parsed.data.requestId),
        { reviews, by, requestId: parsed.data.requestId, operator: isIntentOperator(c) },
      );
      if (r.ok) retireForemanNoteForDialog(registry, session, asked, by);
      observeQuestionResponse(session, r.ok, by, c.req.raw.headers);
      return c.json(r.ok ? { ...r, outcome: "submitted" as const } : r, r.ok ? 200 : 409);
    }
    if (!options) {
      return c.json(
        { ok: false, error: "this session's form is answered with pane rows" },
        409,
      );
    }
    const r = await submitPaneForm(session, options, panes, () => writeHold(registry.getSession(session.id) ?? session));
    // `formDelivered`, not `ok`: a pane form reports `ok` for two states that sent the child
    // nothing, and retiring on either drops a decision that is still owed.
    if (formDelivered(r)) retireForemanNoteForDialog(registry, session, asked, by);
    // `formDelivered`, not `ok`, for the same reason the retirement above uses it: a pane form
    // reports `ok` for two states that sent the child nothing, and recording those as answered
    // questions would count decisions that are still owed.
    observeQuestionResponse(session, formDelivered(r), by, c.req.raw.headers);
    return c.json(r, r.ok ? 200 : 409);
  });

  // Hand an embedded session back to a real terminal, continuing the same conversation.
  //
  // The escape hatch that makes the SDK runtime's one real loss survivable: no pane to look
  // at or type into. Both vendors share a session store between their programmatic and
  // interactive surfaces, so this stops the driver and reopens the SAME conversation under
  // `claude --resume <id>`; discovery adopts the new process and the task's binding follows
  // it. Not idempotent and not a toggle - there is no way back, because the terminal
  // session is now the one holding the conversation.
  app.post("/api/sessions/:id/handoff", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const r = await handoffSession(session);
    return c.json(r, r.ok ? 200 : 409);
  });

  // A likely answer to this session's blocker, flagged by the operator or (through
  // `control_session flag_blocker_reply`) by a controller. Never clears the blocker and never
  // sends anything to the session; the flag is a card pill, not an alert.
  app.post("/api/sessions/:id/blocker/reply", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, FlagBlockerReplySchema);
    if (!parsed.ok) return parsed.res;
    const stale = staleBlockerRefusal(registry.getBlocker(session.id), parsed.data.blockerId);
    if (stale) return c.json({ error: stale }, 409);
    const actor = sessionControlActor(c.req.raw) ?? "operator";
    const blocker = registry.flagBlockerReply(session.id, actor, parsed.data);
    if (!blocker) return c.json({ error: "this session has no blocker" }, 409);
    return c.json({ ok: true, blocker });
  });

  // End this session's declared wait, from the dashboard's Clear or `control_session
  // clear_awaiting`. Not gated on the preview: ending a hold is always allowed. The caller must
  // name the wait it saw (`awaitingId`, required by the schema), and a stale one (the session
  // re-declared since the caller looked) is refused rather than ending a wait it never saw.
  app.post("/api/sessions/:id/awaiting/clear", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, ClearAwaitingSchema);
    if (!parsed.ok) return parsed.res;
    const current = registry.getAwaiting(session.id);
    if (current && current.id !== parsed.data.awaitingId) {
      return c.json({ error: "This session declared a different wait since you looked. Read it again before clearing." }, 409);
    }
    const actor = sessionControlActor(c.req.raw) ?? "operator";
    const cleared = registry.clearAwaiting(session.id, actor, parsed.data.resolution);
    return c.json({ ok: true, cleared });
  });

  // Clear this session's blocker, from the dashboard or `control_session clear_blocker`.
  app.post("/api/sessions/:id/blocker/clear", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, ClearBlockerSchema);
    if (!parsed.ok) return parsed.res;
    const stale = staleBlockerRefusal(registry.getBlocker(session.id), parsed.data.blockerId);
    if (stale) return c.json({ error: stale }, 409);
    const actor = sessionControlActor(c.req.raw) ?? "operator";
    const cleared = registry.clearBlocker(session.id, actor, parsed.data.resolution);
    return c.json({ ok: true, cleared });
  });

  // Rename the session. On the terminal runtime that means the session's handle - discovery
  // reads the new name back onto the card - and on the embedded one it means the durable row,
  // which is the only place an SDK session's name can live. Either way the registry echoes it
  // immediately so the card doesn't lag a poll. A name the backing handle can't accept, or one
  // a task's teardown still aims at, is a 400 the editor can show; a failure to land it a 500.
  //
  // ONE route for both runtimes rather than a second endpoint: everything the caller sees is
  // the same - `{name}` in, the card renamed out - which is what keeps the title click, the
  // command bar's keycap and Shift+R on one code path instead of branching per runtime in the
  // browser, where the runtime is the least interesting thing about the session being named.
  app.post("/api/sessions/:id/rename", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, RenameSchema);
    if (!parsed.ok) return parsed.res;
    const valid = validateSessionName(session, parsed.data.name);
    if (!valid.ok) return c.json({ ok: false, error: valid.error }, 400);
    const free = validateSessionNameAgainstTasks(session, valid.name, registry.listTasks());
    if (!free.ok) return c.json({ ok: false, error: free.error }, 400);
    const r = await rename(session, valid.name, undefined, renameDriverSession);
    if (r.ok) registry.renameSession(session.id, valid.name);
    return c.json(r, r.ok ? 200 : 500);
  });

  // Deliver a whole prompt as ONE submission (bracketed paste), unlike /send's
  // literal send-keys where every embedded newline submits. This is the only way
  // to deliver a multi-line intent or a bulleted gap list at all.
  //
  // Mirrors /send's contract exactly - `c.json(r, r.ok ? 200 : 500)` - so the
  // client genuinely throws on failure. That's what lets the worker write
  // `awaiting_pickup` only AFTER the inject resolves (the send-first-then-stamp
  // discipline applyVerdict already encodes).
  // The response carries `pasted`, which is what lets the worker tell a delivery
  // that never happened (retryable) from one that may be sitting unsubmitted in the
  // pane (must not be retyped over). Every refusal below reports it too, since
  // rejecting a request outright is the one case where we KNOW nothing was typed.
  // It also carries `paneBlocked` when a pane in a tmux mode refused the write, which
  // is what stops the worker charging an attempt for a human reading their scrollback.
  // Both ride along on the ActionResult itself, so neither can be forgotten here.
  const codeRabbitSending = new Set<string>();
  const stackSending = new Set<string>();
  app.post("/api/sessions/:id/inject", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session", pasted: false }, 404);
    // `parseBody`'s generic 400 carries no `pasted`, and the client reads a MISSING
    // field as "may have landed" (absence of evidence is not evidence - see
    // InjectError). That default is right everywhere else and exactly wrong here: a
    // rejected body never reached tmux, so reporting the refusal without the field
    // terminally escalates the item ("Foreman couldn't tell whether this reached the
    // pane", no undo) instead of taking the clean re-queue. Say what we know.
    const parsed = await parseBody(c, InjectPromptSchema);
    if (!parsed.ok) return c.json({ error: parsed.error, pasted: false }, 400);
    const controller = sessionControlActor(c.req.raw)?.slice("session:".length);
    const origin = controller ? "session" : parsed.data.origin;
    const edit = parsed.data.proposeGoalAmendment;
    if (edit && !controller) return c.json({ error: "Only a verified controller can propose an amendment.", pasted: false }, 403);
    const amendment = edit && controller ? proposeGoalAmendment(registry, session, controller, parsed.data.text, edit) : null;
    if (typeof amendment === "string") return c.json({ error: amendment, pasted: false }, 409);
    // Before any delivery path, and carrying `pasted` for the same reason the 400 above
    // does: a refusal here is positive evidence that nothing reached the pane, which is
    // the one state the worker may cleanly re-queue from rather than escalate.
    const refusal = foremanWriteRefusal(registry, composerActivity, registry.getSession(session.id) ?? session, origin);
    if (refusal) {
      return c.json({ error: refusal.error, pasted: false }, refusal.status);
    }
    // A stack prompt is never buffered: its claim settles on THIS delivery's outcome.
    if (origin === "human" && parsed.data.buffer && pendingTurns && !parsed.data.stack) {
      const result = submitComposerMessage(pendingTurns, c, session.id, parsed.data);
      // Retained for the delivery seam, exactly as /send does: the row reaches the agent later,
      // through `onTurnDelivered`, and without this that `send` is recorded with no actor.
      if (result.ok && result.pendingTurn) retainTurnOperation(result.pendingTurn.id, promptActor(origin, c.req.raw.headers));
      // QUEUED, not sent. A row in `pending_turns` has not reached the agent and may never -
      // it can be recalled or dropped - so recording it as a delivery would count turns the
      // session never saw. `mission.session.operation` keeps the two apart by name.
      observeSessionOperation({
        session,
        operation: "queued",
        outcome: result.ok ? "delivered" : "refused",
        actor: promptActor(origin, c.req.raw.headers),
        operationId: resolveOperationContext(c.req.raw.headers).operationId ?? undefined,
      });
      return c.json(result, result.ok ? 200 : 409);
    }
    let text = parsed.data.text;
    let claim: { id: string; noteKey: string; episodeKey: string; checkout: string } | null = null;
    const postPrMarker = parsed.data.postPrHoldMarker;
    const postPrHoldGuard = (): string | null => {
      if (!postPrMarker) return null;
      const live = registry.getSession(session.id);
      const manager = workflowManager();
      const queue = queues.get(session.id);
      const recovery = queue?.promptedRecovery;
      if (origin !== "foreman" || !live || !manager || !queue || !recovery?.postPr
        || recovery.marker !== postPrMarker || recovery.lastDelivery !== "unknown"
        || live.task?.id !== recovery.taskId || !isActiveTask(live.task.status)
        || live.runtime !== session.runtime || paneToken(live) !== paneToken(session)) {
        return "Post-PR hold claim or session changed";
      }
      const pr = recoveryPr(live);
      if (pr.url !== recovery.postPr.url) return pr.refusal ?? "Task pull request changed";
      const cycle = live.workCycle;
      if (!cycle || cycle.logicalKey !== recovery.logicalKey || cycle.generation !== recovery.generation
        || cycle.active || cycle.completedAt === null || live.state !== "idle" || live.pendingTurns.length
        || queue.items.length || isAwaiting(live) || shipRecoveryHumanOwnsSession(live, registry.sessionList())) {
        return "Session is no longer idle or available";
      }
      const runs = manager.runs().filter(run => run.noteKey === recovery.logicalKey || run.sessionId === live.id);
      if (activeWorkflowOwnsSession(runs)) return "An active workflow owns this session";
      const cfg = getForemanConfig();
      if (!cfg.enabled || !cfg.keepShipTasksMoving || !foremanMayActLive(cfg, live.cwd, live.repoRoot)) {
        return "Foreman recovery is no longer authorized";
      }
      return foremanWriteRefusal(registry, composerActivity, live, origin)?.error ?? null;
    };
    const postPrRefusal = postPrHoldGuard();
    if (postPrRefusal) return c.json({ error: postPrRefusal, pasted: false }, 409);
    const request = parsed.data.codeRabbit;
    const codeRabbitGuard = (): string | null => {
      if (!request) return null;
      try {
        if (origin !== "foreman" || !workflowManager()) return "CodeRabbit delivery requires Foreman and workflow ownership";
        const candidate = codeRabbitCandidate(registry, session.id, request, claim !== null);
        if (candidate.error !== undefined) return candidate.error;
        if (candidate.session.runtime !== session.runtime || paneToken(candidate.session) !== paneToken(session)) return "CodeRabbit delivery channel changed";
        if (claim && (candidate.owner.noteKey !== claim.noteKey || candidate.owner.episodeKey !== claim.episodeKey || candidate.checkout !== claim.checkout)) return "CodeRabbit owner changed";
        const refusal = foremanWriteRefusal(registry, composerActivity, candidate.session, origin);
        if (refusal) return refusal.error;
        const queue = queues.get(session.id);
        if (queue?.items.some((item) => !codeRabbitTerminalItem(item.state))) return "Queued work owns this session";
        const runs = workflowManager()!.runs().filter((run) => run.noteKey === candidate.owner.noteKey || run.sessionId === session.id);
        if (activeWorkflowOwnsSession(runs)) return "An active workflow owns this session";
        return null;
      } catch { return "CodeRabbit delivery prerequisites are unavailable"; }
    };
    // Stacked pull requests: the catch-up and restack prompts and the broken-stack actions,
    // on the same rails as the CodeRabbit follow-up above - the text is rebuilt from the row,
    // every guard is re-run inside the transport, a prompt is claimed before it is typed and
    // the claim settles only on a known outcome. Foreman sends a prompt automatically; the
    // operator's button sends one manually (re-arming an uncertain claim) or sends an action.
    const stackRequest = parsed.data.stack;
    const stackOrigin = origin === "foreman" ? "foreman" : origin === "human" ? "human" : null;
    let stackClaim: string | null = null;
    // The parent as read just before delivery, for a recovery action. The guard below runs
    // inside the transport's write lock and cannot read GitHub (it is synchronous, and every
    // sender shares it), so it checks the ledger's latest observation against this read instead.
    let stackParentRead: PrRefs | null = null;
    const stackGuard = (): string | null => {
      if (!stackRequest) return null;
      try {
        if (stackParentRead && !isStackPromptKind(stackRequest.kind)) {
          const changed = stackParentDiffers(getInspectorPr(stackRequest.prKey)?.stack?.observation, stackParentRead, stackRequest.kind);
          if (changed) return changed;
        }
        if (!stackOrigin) return "Stack prompts are sent by Foreman or the operator";
        const candidate = stackPromptCandidate(registry, session.id, stackRequest, stackOrigin,
          getInspectorPr(stackRequest.prKey), getForemanConfig(), stackClaim !== null);
        if (candidate.error !== undefined) return candidate.error;
        if (candidate.session.runtime !== session.runtime || paneToken(candidate.session) !== paneToken(session)) return "Stack prompt delivery channel changed";
        const refusal = foremanWriteRefusal(registry, composerActivity, candidate.session, origin);
        if (refusal) return refusal.error;
        const queue = queues.get(session.id);
        if (queue?.items.some((item) => !codeRabbitTerminalItem(item.state))) return "Queued work owns this session";
        const runs = (workflowManager()?.runs() ?? []).filter((run) => run.noteKey === noteKeyFor(session) || run.sessionId === session.id);
        if (activeWorkflowOwnsSession(runs)) return "An active workflow owns this session";
        return null;
      } catch { return "Stack prompt delivery prerequisites are unavailable"; }
    };
    if (stackRequest) {
      if (request) return c.json({ error: "One follow-up per delivery", pasted: false }, 400);
      // A recovery action was chosen from the parent's last observed state; read it again
      // before typing, so a parent that merged or closed since never gets a stale instruction.
      if (!isStackPromptKind(stackRequest.kind)) {
        const recheck = await recheckStackParent(getInspectorPr(stackRequest.prKey), stackRequest.kind, activeStackGitHub());
        if (recheck.error !== undefined) return c.json({ error: recheck.error, pasted: false }, 409);
        stackParentRead = recheck.parent;
      }
      const blocked = stackGuard();
      if (blocked) return c.json({ error: blocked, pasted: false }, 409);
      const candidate = stackPromptCandidate(registry, session.id, stackRequest, stackOrigin!,
        getInspectorPr(stackRequest.prKey), getForemanConfig());
      if (candidate.error !== undefined) return c.json({ error: candidate.error, pasted: false }, 409);
      if (stackSending.has(stackRequest.prKey)) return c.json({ error: "A stack prompt is already being delivered", pasted: false }, 409);
      // Every prompt and recovery action is claimed before it is typed. The operator's send is
      // the explicit re-arm of an uncertain claim; Foreman's never is.
      stackClaim = claimStackPrompt(stackRequest.prKey, candidate.claim.kind, candidate.claim.tip, session.id, Date.now(), origin === "human");
      if (!stackClaim) return c.json({ error: "That stack prompt was already claimed", pasted: false }, 409);
      text = candidate.payload;
    }
    if (request) {
      const blocked = codeRabbitGuard();
      if (blocked) return c.json({ error: blocked, pasted: false }, 409);
      const candidate = codeRabbitCandidate(registry, session.id, request);
      if (candidate.error !== undefined) return c.json({ error: candidate.error, pasted: false }, 409);
      if (codeRabbitSending.has(candidate.owner.noteKey)) return c.json({ error: "A PR follow-up is already being delivered", pasted: false }, 409);
      const id = claimCodeRabbit(request.prKey, candidate.owner, request.observationId);
      if (!id) return c.json({ error: "CodeRabbit feedback was already claimed or its history limit was reached", pasted: false }, 409);
      claim = { id, ...candidate.owner, checkout: candidate.checkout };
      text = candidate.payload;
    }
    // The same delivery, reported in this route's own vocabulary. Both of its ambiguous
    // states are unreachable for an embedded session - see `deliverToDriver` - so a refusal
    // here is positive evidence that nothing landed, which is the only state a caller may
    // safely retry from.
    // Claimed BEFORE the delivery, for the reason `reserveInjection` states: the agent's
    // prompt hook can report this text back while the send is still unresolved, and an echo
    // that arrives with no authorship on file is captured as the human's Goal. This is the
    // path Foreman's recovery packets and the workflow's repair packets travel, so the window
    // is the one that put a completion-review packet under "Original user goal" in the first
    // place. Claiming afterwards left it open on exactly the deliveries that matter most.
    // Narrowed once into a value rather than re-tested, so the reservation and its release
    // cannot drift apart on which origins they consider ours.
    const daemonOrigin = origin === "human" ? null : origin;
    // Refused when its attribution could not be stored on a waiting session's wait, an automated
    // delivery's or a person's: nothing is typed, and the delivery settles below as one that
    // never reached the pane.
    let attributionRefused: string | null = null;
    // Whether this call's own reservation was made: only that one is released below, since a
    // refused one recorded nothing and releasing would give back an earlier one of the same text.
    let reserved = false;
    if (daemonOrigin) {
      try {
        reserveInjection(session.id, text, daemonOrigin);
        reserved = true;
      } catch (error) {
        if (!(error instanceof AutomatedAttributionError)) throw error;
        attributionRefused = error.message;
      }
    }
    // A person's words, the operator's or a controller's, announced as such before the write,
    // for the reason `/send` gives.
    let personSend: PersonDelivery | null = null;
    if (origin === "human" || origin === "session") {
      try {
        personSend = notePersonDelivery(session.id, text);
      } catch (error) {
        if (!(error instanceof PersonAttributionError)) throw error;
        attributionRefused = error.message;
      }
    }
    // The durable sender, reserved on the same terms. Named as the controller is now, so the
    // target's log still says who sent it after that session ends or the daemon restarts.
    // Any other sender of these words is reported first, so a race leaves both unattributed.
    const delegatedKey = noteKeyFor(session);
    const conversation = { key: delegatedKey, transcript: sessionMessages(session) };
    const otherSend = controller ? null : noteOtherSend(conversation, text);
    const delegatedTurn = controller
      ? reserveDelegatedTurn(conversation, text, {
          id: controller,
          name: registry.getSession(controller)?.name ?? controller,
        })
      : null;
    // All reservations above are synchronous. Acquire only when the transport's finally
    // can release it, so a reservation failure cannot strand this conversation's lock.
    if (claim) codeRabbitSending.add(claim.noteKey);
    if (stackRequest) stackSending.add(stackRequest.prKey);
    const r = await (attributionRefused !== null
      ? Promise.resolve({ ok: false, error: attributionRefused, pasted: false })
      : injectPromptForRuntime(
        sdkSessions,
        session,
        text,
        undefined,
        () => (amendment && !amendmentDeliveryCurrent(registry, amendment) ? "The proposed amendment is stale." : null)
          ?? postPrHoldGuard() ?? codeRabbitGuard() ?? stackGuard() ?? foremanBlockedNow(registry, session.id, origin)
          ?? registry.promptResourceBlockerForSession(session.id),
        origin,
        (sessionId, boundaryAt) => pendingTurns?.retainTerminalSubmission(sessionId, boundaryAt),
      )
    ).catch((error: unknown) => ({ ok: false, error: String(error), pasted: undefined }))
      .finally(() => {
        if (claim) codeRabbitSending.delete(claim.noteKey);
        if (stackRequest) stackSending.delete(stackRequest.prKey);
      });
    if (stackRequest) {
      try {
        // Delivered confirms; a POSITIVE non-delivery releases; anything else stays uncertain
        // and is never retried automatically - the merge queue says so and offers the send.
        if (stackClaim && (r.ok || r.pasted === false)) finishStackPrompt(stackClaim, r.ok ? "delivered" : "refused", Date.now());
        registry.refreshInspections();
      } catch (error) {
        console.warn(`[mission-control] stack prompt bookkeeping failed for ${stackRequest.prKey}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (request && claim) {
      try {
        if (r.ok || r.pasted === false) finishCodeRabbit(request.prKey, claim.id, r.ok ? "delivered" : "refused");
        registry.refreshInspections();
      } catch (error) {
        // Transport already completed. A failed receipt stays uncertain, but must not
        // prevent attribution from settling or replace the actual delivery response.
        console.warn(`[mission-control] CodeRabbit delivery bookkeeping failed for ${request.prKey}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (reserved && daemonOrigin) {
      // Landed: confirmed rather than recorded afresh, or the reservation and the confirmation
      // would each owe an echo for one delivery.
      if (r.ok) confirmReservedInjection(session.id, text, daemonOrigin);
      // `pasted === false` and nothing weaker, which is the same line every other sender
      // draws. The note above about a refusal being positive evidence is true of the DRIVER
      // arm; this route also serves pane-backed sessions, where `ok: false, pasted: true` is
      // a real outcome - the text is in the composer and only the Enter failed. That echo may
      // still arrive, so the claim stands. Releasing on a bare `!r.ok` handed it back and
      // reopened this race on the path Foreman's recovery packets travel.
      else if (r.pasted === false) releaseInjection(session.id, text);
    }
    if (delegatedTurn && !r.ok && r.pasted === false) releaseDelegatedTurn(delegatedKey, delegatedTurn);
    if (otherSend && !r.ok && r.pasted === false) withdrawOtherSend(otherSend);
    if (!r.ok && r.pasted === false) withdrawPersonDelivery(personSend);
    // The dashboard composer's real route, and the one the fleet's automation shares. Recorded
    // here rather than at the button for the reason this whole route exists: `ok` is the only
    // place delivery is actually known, and on the pane arm it is genuinely different from
    // "the text is in the composer". No text, no length and no origin prose travels with it.
    observeSessionOperation({
      session,
      operation: "send",
      outcome: r.ok ? "delivered" : "refused",
      actor: promptActor(origin, c.req.raw.headers),
      operationId: resolveOperationContext(c.req.raw.headers).operationId ?? undefined,
    });
    if (r.ok && amendment && delegatedTurn) {
      try {
        if (!("submitVerified" in r && r.submitVerified) || !amendmentDeliveryCurrent(registry, amendment))
          return c.json({ ...r, amendmentError: "Submission or target revision could not be verified. No confirmation was filed." });
        return c.json({ ...r, amendmentReviewId: fileAmendment(reviews, amendment.proposal, delegatedTurn) });
      } catch (error) {
        console.warn("[goal] could not file amendment confirmation", error);
        return c.json({ ...r, amendmentError: "Could not file the Goal amendment confirmation." });
      }
    }
    return c.json(r, r.ok ? 200 : "code" in r && r.code === LIVE_RUN_DRAINING_CODE ? 409 : 500);
  });

  // Ask a session to run its own retrospective, or create the appropriate follow-up Task.
  //
  // The one optional body field, `startNow`, only decides whether the task an unreachable session's
  // retro files is dispatched at once; there is exactly one retro and nothing else about it is a
  // parameter. What the daemon does is decided by durable pull-request posture first: a merged
  // work review gets one linked, immediately dispatched Task, while a current open review keeps
  // the same-session delivery. With no merged source posture, an unreachable session gets the
  // backlog fallback, or that task dispatched at once under `startNow`. None is a choice the caller
  // may override. See `runRetro`.
  //
  // 404 is the session, and it means the registry has no row at all: an EXITED session is not a
  // 404 here, it is the fallback's ordinary input, and it is the only place the branch and pull
  // request the retro task must name are still readable.
  app.post("/api/sessions/:id/retro", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    // Strict: a garbled body must not quietly become the default retro.
    const parsed = await parseBody(c, RetroRequestSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    const result = await runRetro(session, {
      tasks,
      sdkSessions,
      promptBlocker: (id) => registry.promptResourceBlockerForSession(id),
    }, { ...parsed.data, overridePauseHold: parsed.data.startNow === true && mayOverridePauseHold(c) });
    // Lesson learned reads the proposal review of a memory retro the operator asked for, so the
    // retro is remembered where it went: the session it was typed into, or the task filed for
    // it. A resident's retro proposes instruction changes, not memories, and is not one.
    if (result.kind !== "refused" && session.task?.kind !== "resident") {
      // Once a retro has started for this session - typed into it, filed, or followed up after a
      // merge - it is not offered another, on the dashboard or in the headless inbox, and the
      // record survives a restart. Asking again is still answered (a post-merge retro reuses its
      // task), it just is not suggested.
      registry.markRetroStarted(session.id);
    }
    if (result.kind !== "refused" && session.task?.kind !== "resident" && achievementOperatorRequest(c)) {
      noteAchievementSignal(result.kind === "delivered"
        ? { type: "retro-started", sessionId: result.sessionId, taskId: null }
        : { type: "retro-started", sessionId: null, taskId: result.task.id });
    }
    // `pasted` rides along on a refusal that attempted a write, exactly as `/inject`'s
    // contract requires: a caller that retries a 503 whose text is already in the composer
    // appends a second retro instruction under the first.
    if (result.kind === "refused") {
      return c.json(
        {
          error: result.error,
          ...(result.pasted === undefined ? {} : { pasted: result.pasted }),
          ...(result.code === undefined ? {} : { code: result.code }),
          ...(result.skillId === undefined ? {} : { skillId: result.skillId }),
        },
        result.status,
      );
    }
    return c.json(result);
  });

  app.post("/api/sessions/:id/pending-turns/:turnId/deliver", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    if (!pendingTurns) return c.json({ error: "pending turns are unavailable" }, 503);
    const parsed = await parseBody(c, PendingTurnDeliverSchema);
    if (!parsed.ok) return parsed.res;
    const accepted = pendingTurns.expedite(session.id, c.req.param("turnId"), parsed.data.revision, parsed.data.action);
    return accepted
      ? c.json({ ok: true as const })
      : c.json({ ok: false as const, error: "That message changed, delivery is blocked, or this session does not support the requested action." }, 409);
  });

  app.post("/api/sessions/:id/pending-turns/:turnId/recall", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    if (!pendingTurns) return c.json({ error: "pending turns are unavailable" }, 503);
    const parsed = await parseBody(c, PendingTurnRevisionSchema);
    if (!parsed.ok) return parsed.res;
    const turn = pendingTurns.recall(session.id, c.req.param("turnId"), parsed.data.revision);
    // A recall CANCELS a queued turn: the row leaves the outbox and its text goes back to the
    // composer, so the agent never sees it. Recorded as a cancellation rather than left silent,
    // because a `queued` with no matching `send` and no `cancel` reads as a turn that vanished.
    // Keyed on the durable row id, so a retried recall of the same row records one cancel.
    observeSessionOperation({
      session,
      operation: "cancel",
      outcome: turn ? "delivered" : "refused",
      actor: promptActor("human", c.req.raw.headers),
      operationId: resolveOperationContext(c.req.raw.headers).operationId ?? undefined,
      ...(turn ? { identity: c.req.param("turnId") } : {}),
    });
    return turn
      ? c.json({ ok: true as const, text: turn.spokenWords ?? turn.text })
      : c.json({ ok: false as const, error: "that queued message is no longer editable" }, 409);
  });

  app.post("/api/sessions/:id/pending-turns/:turnId/retry", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    if (!pendingTurns) return c.json({ error: "pending turns are unavailable" }, 503);
    const parsed = await parseBody(c, PendingTurnRevisionSchema);
    if (!parsed.ok) return parsed.res;
    const turn = pendingTurns.retry(session.id, c.req.param("turnId"), parsed.data.revision);
    // A retried turn is going out again, so a review paused behind THIS turn resumes - the
    // walkthrough checks that for itself, because this route fires for every retried row in the
    // session and most of them have nothing to do with a review. The THREAD needs no write:
    // `retryPendingTurn` moves the existing row `uncertain` -> `queued` and leaves its id alone,
    // so `delivery_id` still names the row about to be delivered, the thread stays `sending` -
    // it never left the outstanding set - and `delivered_at` stays NULL, which is what makes the
    // SAME message go rather than the next one.
    if (turn) fileCommentWalkthrough?.onTurnRetried(session.id, c.req.param("turnId"));
    return turn
      ? c.json({ ok: true as const })
      : c.json({ ok: false as const, error: "that message can no longer be retried" }, 409);
  });

  app.post("/api/sessions/:id/pending-turns/:turnId/resolve", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    if (!pendingTurns) return c.json({ error: "pending turns are unavailable" }, 503);
    const parsed = await parseBody(c, PendingTurnRevisionSchema);
    if (!parsed.ok) return parsed.res;
    const resolved = pendingTurns.resolve(session.id, c.req.param("turnId"), parsed.data.revision);
    // "Mark sent" is the human supplying the confirmation the daemon could not observe, so it
    // performs the confirmed-delivery write on the correlated thread. Without it the thread
    // would stay `sending` - outstanding, indexed - and the partial unique index would block
    // every later delivery, leaving the review stuck behind a comment the human just dealt with.
    // Correlated is the operative word, and the walkthrough decides it: this fires for every
    // resolved row in the session, so an ordinary conversation turn marked sent by hand must
    // not stamp a comment or restart a review somebody paused.
    if (resolved) fileCommentWalkthrough?.onTurnMarkedSent(session.id, c.req.param("turnId"));
    return resolved
      ? c.json({ ok: true as const })
      : c.json({ ok: false as const, error: "that message can no longer be resolved" }, 409);
  });

  // Park a dropped image on disk and hand back its path, which the caller pastes
  // into a prompt for the agent to read - the same trick a terminal plays when you
  // drag a file onto it, and the only one available when the last hop is a pty.
  //
  // Not bound to a session: the dispatch modal drops images before a session
  // exists, and an upload is inert until a path is typed somewhere, so scoping it
  // to a session would buy nothing.
  //
  // The response is a path this daemon just wrote inside its own state dir, never
  // one the client named - the request supplies bytes and a display name, and
  // `saveImageUpload` decides where they land. That, plus the sniff (bytes must
  // BE an image, whatever the client claims) and the loopback guard above, is what
  // keeps "write a file the agent will act on" from being a wider door than /send.
  //
  // `bodyLimit` runs first so an oversized request is refused while it's still a
  // stream - `formData()` would otherwise buffer the whole thing into memory before
  // anyone could object to its size. The slack over the cap covers the multipart
  // envelope (boundaries, headers) wrapping the bytes; the route re-checks the
  // decoded part below, which is what lets the refusal talk about the IMAGE's size
  // rather than the request's.
  app.post(
    "/api/uploads",
    bodyLimit({
      maxSize: MAX_UPLOAD_BYTES + 64 * 1024,
      onError: (c) => c.json({ error: `image is larger than ${TOO_BIG_MB}MB` }, 413),
    }),
    async (c) => {
      const form = await c.req.formData().catch(() => null);
      const file = form?.get("file");
      if (!(file instanceof File)) return c.json({ error: "expected a `file` part" }, 400);
      if (file.size > MAX_UPLOAD_BYTES) {
        return c.json({ error: `image is larger than ${TOO_BIG_MB}MB` }, 413);
      }
      try {
        const saved = saveImageUpload(new Uint8Array(await file.arrayBuffer()), file.name);
        return c.json(saved);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    },
  );

  app.post("/api/sessions/:id/focus", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const r = await focus(session, focusTerminals ?? configuredTerminalDeps);
    return c.json(r, r.ok ? 200 : 500);
  });

  // Recovery state is read on the worker's clock, the one that expires links and refuses Restore.
  // Batched across the listed episodes, so the query count does not grow with the history.
  app.get("/api/managed-episodes", (c) => {
    const episodes = episodeHistory();
    const ids = episodes.map(episode => episode.id);
    const views = recovery ? recovery.viewsFor(ids) : recoveryViewsFor(ids);
    return c.json(episodes.map(episode => ({ ...episode, recovery: views.get(episode.id) ?? [] })));
  });
  // A browser write: refuse a cross-site simple request before the body is read, and cap the body
  // at what the schema can accept (a 4096-character destination, each at most one JSON escape).
  app.post(
    "/api/recovery-items/:id/restore",
    async (c, next) => trustedLoopbackJsonRequest(c) ? next() : c.json({ ok: false, error: "forbidden" }, 403),
    bodyLimit({
      maxSize: 4096 * JSON_UTF8_MAX_BYTES_PER_CHAR + 1024,
      onError: (c) => c.json({ ok: false, error: "Restore request is too large" }, 413),
    }),
    async (c) => {
      const parsed = await parseBody(c, RestoreRecoveryItemSchema);
      if (!parsed.ok) return parsed.res;
      if (!recovery) return c.json({ ok: false, error: "Recovery diffs are unavailable" }, 503);
      const result = await recovery.restore(c.req.param("id"), parsed.data.destination);
      return result.ok ? c.json(result) : c.json({ ok: false, error: result.error }, result.status);
    },
  );

  // Retry the guarded return of an ended episode's held checkouts. Every guard is rechecked; a
  // checkout whose provider cannot prove safety stays held with its reason.
  // Like Restore, it accepts only a same-origin JSON request, so another site cannot trigger it.
  app.post("/api/managed-episodes/:id/return", async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ ok: false, error: "forbidden" }, 403);
    if (!managedReturns) return c.json({ ok: false, error: "Checkout return is unavailable" }, 503);
    const id = c.req.param("id");
    if (!episodeEnded(id))
      return c.json({ ok: false, error: "No ended managed episode has that id" }, 404);
    await managedReturns.retry(id);
    return c.json({ ok: true, recovery: recoveryViews(id) });
  });
  app.post("/api/managed-episodes/:id/end", async (c) => {
    const parsed = await parseBody(c, EndManagedEpisodeSchema);
    if (!parsed.ok) return parsed.res;
    try {
      const result = await tasks.completeManagedEpisode(c.req.param("id"), parsed.data, workflows?.cancel.bind(workflows));
      if (!result.ok) return c.json({ok: false, error: result.error}, result.reason === "missing" ? 404 : 409);
      return c.json(result);
    } catch (err) { return c.json({ok:false,error:String(err)},409); }
  });
  app.post("/api/managed-episodes/:id/resume", async (c) => {
    const parsed = await parseBody(c, LaunchSessionTerminalSchema);
    if (!parsed.ok) return parsed.res;
    const result = await resumeManagedEpisode(c.req.param("id"), parsed.data,
      {registry, tasks, terminalLauncher, workflows, ensembles, sdkSessions});
    return c.json(result, result.ok ? 200 : "missing" in result ? 404 : 409);
  });

  app.post("/api/sessions/:id/complete-and-close", completeAndCloseHandler(app, (id) => registry.getSession(id)));

  app.post("/api/sessions/:id/kill", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    // Retention observes the normal session eviction after either Kill or unrequested loss.
    // SDK teardown may spend seconds flushing its subprocess and event stream. Interactive
    // Kill and Complete need only the supervisor's accepted stop; terminal handoff and
    // daemon shutdown keep using the blocking `stopSession`/`SdkSupervisor.stop` contract.
    const boundTask = registry.taskForSession(session.id, session.cwd);
    using request = boundTask ? tasks.taskKills.begin(boundTask, session) : null;
    const r = await requestSessionStop(session, sdkSessions, undefined, pauses);
    // The INTENT, recorded whether or not an ending follows. P2 requires the two stay
    // orthogonal: a kill the agent survives and a session that vanishes with no request are
    // both real, and neither implies the other.
    observeKillRequested({
      session,
      taskId: registry.taskForSession(session.id, session.cwd)?.id ?? null,
      outcome: r.ok ? "accepted" : "refused",
      actor: resolveOperationContext(c.req.raw.headers).actor,
      operationId: resolveOperationContext(c.req.raw.headers).operationId ?? undefined,
    });
    if (r.ok && request) {
      try {
        tasks.taskKills.accept(request.attempt, registry.getSession(session.id));
      } catch (error) {
        console.warn(`[mission-control] could not record quarantine cleanup proof for accepted Kill of ${session.id}:`, error);
      }
    }
    return c.json(r, r.ok ? 200 : 500);
  });

  /**
   * Stop this session's current turn, and everything queued behind it, without ending it.
   *
   * The gap between "wait" and "kill". No request body, because there is nothing to choose:
   * an interrupt has one meaning, and the queue drop is not an option the caller may decline
   * - leaving the outbox armed would restart the work the operator just stopped.
   *
   * 400 rather than 500 when the harness/runtime pair has no mechanism. A refusal here is
   * not a failure of this request but a property of this session that no retry can change,
   * and the card already draws the control disabled with the identical sentence - so a 400
   * is what a client hitting it anyway has actually done.
   *
   * 409 when the pane declined, which on the terminal runtime means it is sitting in a
   * multiplexer mode that would have swallowed the Escape. Same reasoning as
   * `/select-option` and `/submit-options`: the cause is a person reading their own
   * scrollback, so it is a state conflict that clears on its own rather than a server fault,
   * and 500 stays for the faults.
   */
  app.post("/api/sessions/:id/interrupt", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const unsupported = interruptUnsupportedWhy(session.agent, session.runtime);
    if (unsupported) return c.json({ error: unsupported }, 400);
    const r = await interruptSession(session, sdkSessions, pendingTurns, panes, pauses);
    observeSessionOperation({
      session,
      operation: "interrupt",
      outcome: r.ok ? "delivered" : "refused",
      actor: resolveOperationContext(c.req.raw.headers).actor,
      operationId: resolveOperationContext(c.req.raw.headers).operationId ?? undefined,
    });
    return c.json(r, r.ok ? 200 : r.paneBlocked ? 409 : 500);
  });

  // Cycle the session's permission mode one Shift+Tab step - only for a harness whose
  // live control is a cycle. Menu-based harnesses use the named-mode route below.
  app.post("/api/sessions/:id/mode/cycle", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const refusal = noPermissionModeCycle(session);
    if (refusal) return c.json({ error: refusal }, 400);
    const r = await cyclePermissionMode(session);
    // `r.mode` was read back off the pane, so recording it can't diverge from
    // what Claude actually did; it's null when the pane didn't show us a mode.
    if (r.ok) registry.recordObservedPermissionMode(session.id, r.mode ?? null);
    return c.json(r, r.ok ? 200 : 500);
  });

  // Drive the session to a specific permission mode through the harness's declared
  // live control: a verified Shift+Tab walk or a verified native picker selection.
  app.post("/api/sessions/:id/mode", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const refusal = noPermissionModes(session);
    if (refusal) return c.json({ error: refusal }, 400);
    const parsed = await parseBody(c, SetPermissionModeSchema);
    if (!parsed.ok) return parsed.res;
    const r = session.runtime === "sdk"
      ? await (async () => {
          const modes = harnessFor(session.agent).permissionModes;
          if (!modes?.pickable.includes(parsed.data.mode)) {
            return {
              ok: false,
              error: `${parsed.data.mode} is not available for this agent`,
              mode: session.permissionMode,
            };
          }
          if (!sdkSessions) {
            return { ok: false, error: "this build has no session supervisor", mode: null };
          }
          try {
            const observation = await sdkSessions.setPermissionMode(session.id, parsed.data.mode);
            if (observation !== "reported") {
              registry.recordObservedPermissionMode(session.id, parsed.data.mode);
            }
            return { ok: true, mode: parsed.data.mode };
          } catch (err) {
            return {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
              mode: registry.getSession(session.id)?.permissionMode ?? null,
            };
          }
        })()
      : await setPermissionMode(session, parsed.data.mode);
    // A cycle walk can stop early in a mode it read off the footer, so retain that
    // observation even on failure. SDK changes are recorded above or through driver events.
    const liveControl = harnessFor(session.agent).permissionModes?.liveControl;
    if (session.runtime !== "sdk" && (r.ok || liveControl?.kind === "cycle")) {
      registry.recordObservedPermissionMode(session.id, r.mode ?? null);
    }
    return c.json(r, r.ok ? 200 : 409);
  });

  // Remote Control (`remote-control` preview): the operator's switch on an Agent SDK session, and
  // Send /remote-control for a terminal one.
  registerRemoteControlRoutes(app, { registry, sdkSessions });
  // The phone inbox (Phase 5): a Remote Control turn lists and answers inbox cards through two
  // Mission tools, and a tool call that would hold a phone turn is declined and relayed. Guarded
  // like the resident instruction changes above, because route tests build the app without reviews.
  if (reviews) {
    const remoteInbox = new RemoteInbox({ registry, reviews, resolve: resolveReview });
    sdkSessions?.registerRemoteApprovals?.((id) => remoteInbox.gateFor(id));
    registerRemoteInboxRoutes(app, { registry, inbox: remoteInbox, authed });
  }

  app.post("/api/sessions/:id/model", async (c) => {
    const parsed = await parseBody(c, SetSessionModelSchema);
    if (!parsed.ok) return parsed.res;
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ ok: false, error: "no such session" }, 404);
    if (session.runtime !== "sdk" || session.state === "exited" || session.state === "stopping") {
      return c.json({ ok: false, error: "model changes require a live Agent SDK session" }, 409);
    }
    if (!sdkSessions) return c.json({ ok: false, error: "this build has no session supervisor" }, 409);
    try {
      await sdkSessions.setModel(session.id, parsed.data.model);
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 409);
    }
  });

  app.post("/api/sessions/:id/effort", async (c) => {
    const sessionId = c.req.param("id");
    if (!registry.getSession(sessionId)) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, SetSessionEffortSchema);
    if (!parsed.ok) return parsed.res;
    const session = registry.getSession(sessionId);
    if (!session) return c.json({ error: "no such session" }, 404);
    const baseline = readRuntimeEffortBaseline(session);
    if (baseline === undefined) {
      return c.json({
        ok: false,
        error: "the session's passive effort baseline is not ready; no setting was changed",
        effort: null,
      }, 409);
    }
    if (!registry.recordRuntimeEffortBaseline(session.id, baseline, session)) {
      return c.json({
        ok: false,
        error: "the session changed before its effort baseline could be recorded",
        effort: null,
      }, 409);
    }
    // Stamped the instant the driver's own call RESOLVES, not after the route gets back to
    // publishing. Codex can start the first turn that carries the new level inside that gap,
    // and a later stamp would make its `turn_context` look older than the acceptance it is
    // evidence for - so the one record able to settle the selection would be refused and the
    // chip would stay pending through a turn already running the new level.
    let acceptedAt: number | null = null;
    const r = session.runtime === "sdk"
      ? await (async () => {
          // The DRIVER gate, not the pane one: a `shortcuts` picker's one-step-at-a-time
          // reachability is a fact about keystrokes, and an embedded session has none.
          const targetResult = driverEffortTargetResult(session, parsed.data.effort);
          if (targetResult) return targetResult;
          if (!sdkSessions) {
            return {
              ok: false,
              error: "this build has no session supervisor",
              effort: null,
            };
          }
          try {
            await sdkSessions.setEffort(session.id, parsed.data.effort);
            acceptedAt = Date.now();
            return { ok: true, effort: parsed.data.effort };
          } catch (err) {
            return {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
              effort: null,
            };
          }
        })()
      : await setSessionEffort(session, parsed.data.effort, {
          ...defaultPaneDeps,
          assertBeforeWrite: () => {
            const current = registry.getSession(session.id);
            return current?.agent === session.agent &&
              current.agentSessionId === session.agentSessionId &&
              current.transcriptPath === session.transcriptPath;
          },
        });
    // WHEN an accepted level takes effect is a fact about the harness, declared once on
    // `EffortSpec.driverApplies`, not a branch on an agent name. A pane walk always
    // applies now - it types into the harness's own picker - so only a driver can defer.
    //
    // Deferred means the level rides the driver's next turn: the running one keeps the
    // old level and a steered follow-up joins it, so the card goes on reporting what the
    // conversation is ACTUALLY on and the selection is published beside it as pending.
    // The rollout's next `turn_context` is what retires it.
    const deferred =
      session.runtime === "sdk" &&
      harnessFor(session.agent).effort?.driverApplies === "next-turn";
    const published = !r.ok
      ? true
      : deferred
        // Both measurements come from HERE, and neither may be taken inside the registry:
        // `baseline` is the revision this decision was made against, captured before the
        // driver was asked (a poll landing while the call waited its turn would otherwise
        // become the baseline), and `acceptedAt` is when the driver said yes. The fallback
        // covers the arm that never reached a driver at all - `driverEffortTargetResult`
        // short-circuits only when there is nothing left to change, where the record
        // retires the selection and neither measurement is read.
        ? registry.recordPendingSessionEffort(
            session.id,
            r.effort,
            { revision: baseline, at: acceptedAt ?? Date.now() },
            session,
          )
        : registry.recordObservedSessionEffort(session.id, r.effort, session);
    if (!published) {
      return c.json({
        ok: false,
        error: "the live effort changed, but the session identity changed before it could be published",
        effort: null,
      }, 409);
    }
    // Reported from the PROJECTION rather than from `deferred`, so the one deferred case
    // that settles immediately - choosing back the level the conversation is already on -
    // does not announce a pending change nothing is waiting for.
    const pending = deferred && registry.getSession(session.id)?.pendingEffort === r.effort;
    // The SELECTION, which is not the same fact as what the session is executing. `applies`
    // is read from `pending` rather than from `deferred`, for the reason directly above: a
    // deferred request that settled on arrival took effect on the current turn, and reporting
    // it as next-turn would leave a pending selection in the data that nothing ever retires.
    observeEffortSelected({
      session,
      requested: parsed.data.effort,
      outcome: r.ok ? "accepted" : "refused",
      applies: !r.ok ? "unknown" : pending ? "next_turn" : "current_turn",
      actor: resolveOperationContext(c.req.raw.headers).actor,
      operationId: resolveOperationContext(c.req.raw.headers).operationId ?? undefined,
    });
    return c.json({ ...r, ...(r.ok ? { pending } : {}) }, r.ok ? 200 : 409);
  });

  // Preview what a reset-to-origin would discard (fetches origin; localhost read).
  app.get("/api/sessions/:id/reset/preview", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    return c.json(await resetPreview(session));
  });

  // Pull latest and hard-reset the checkout to origin's default branch, then
  // clear the agent's context. The UI confirms (with the loss preview) first.
  app.post("/api/sessions/:id/reset", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, ResetSchema);
    if (!parsed.ok) return parsed.res;
    // The git reset AND every piece of session-scoped state that described the work it
    // discarded - see `resetSession`, which `TaskManager.assign` shares.
    const r = await resetSession(
      registry,
      session,
      parsed.data.clear,
      undefined,
      driverClearFor(sdkSessions),
      pendingTurns,
      pauses,
    );
    return c.json(r, r.ok ? 200 : 500);
  });

  // --- Foreman session notes (localhost only) ---
  // Full note incl. handledMarker, for the worker's idempotency check.
  app.get("/api/sessions/:id/note", (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    return c.json(registry.getNote(session.id));
  });

  app.put("/api/sessions/:id/note", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, SetNoteSchema);
    if (!parsed.ok) return parsed.res;
    const note = registry.upsertNote(session.id, parsed.data);
    if (!note) return c.json({ error: "no such session" }, 404);
    return c.json(note);
  });

  // --- Foreman invites (whether Foreman may act in a session) ---
  //
  // Both routes are deliberately body-less (POST carries no options - the source is
  // always 'operator' - and DELETE matches every existing DELETE), so neither needs a
  // protocol.ts schema. State changes reach the dashboard as ordinary session_upserts.

  // Invite - restore-then-elevate, not a blind 'operator' write: a no-op when already
  // invited, deletes a 'withdrawn' tombstone so runtime-implied grants resume (a
  // withdrawn SDK session gets "sdk" back rather than a permanent invisible "operator"
  // downgrade), and writes 'operator' only when the state would otherwise stay null.
  app.post("/api/sessions/:id/foreman-invite", (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const foremanInvite = registry.inviteForeman(session.id);
    if (foremanInvite === undefined) return c.json({ error: "no such session" }, 404);
    return c.json({ foremanInvite });
  });

  // Withdraw. DELETE still removes the resource (the invite); the 'withdrawn' tombstone
  // it stores is how that removal stays authoritative for sessions that would otherwise
  // re-derive a grant from their runtime, and how it survives a daemon restart.
  app.delete("/api/sessions/:id/foreman-invite", (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const foremanInvite = registry.withdrawForemanInvite(session.id);
    if (foremanInvite === undefined) return c.json({ error: "no such session" }, 404);
    return c.json({ foremanInvite });
  });

  // --- Foreman episodes: the append-only record behind the note ---

  // Written by the worker (a separate process with no DB access of its own) once it
  // has acted, carrying the context it is about to drop - above all the pane, which
  // for a terminal ask is the only copy of the question that ever exists.
  app.post("/api/sessions/:id/foreman-episode", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, RecordEpisodeSchema);
    if (!parsed.ok) return parsed.res;
    try {
      registry.recordEpisode(session.id, parsed.data);
    } catch (err) {
      // Fail soft: by the time the worker posts this it has already delivered its
      // answer and stamped the note.
      // The episode is the audit trail for an act that already happened, so a DB
      // failure must cost the record and nothing else - 500ing would make the worker
      // log an error for work that succeeded.
      console.error("[foreman] could not record the episode:", err);
    }
    return c.json({ ok: true });
  });

  // Stamped by the dashboard when the human answers an episode Foreman left open.
  app.post("/api/sessions/:id/foreman-episode/resolve", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, ResolveEpisodeSchema);
    if (!parsed.ok) return parsed.res;
    try {
      const stamped = registry.resolveEpisode(session.id, parsed.data);
      // Second opinion: the operator sending Foreman's drafted answer, which the dashboard stamps
      // here only after the answer was delivered. A dismissal sends no text.
      if (stamped && parsed.data.disposition === "answered" && parsed.data.sentText?.trim() && achievementOperatorRequest(c)) {
        noteAchievementSignal({ type: "achieved", key: "second-opinion" });
      }
    } catch (err) {
      console.error("[foreman] could not stamp the episode:", err);
    }
    return c.json({ ok: true });
  });

  app.get("/api/sessions/:id/foreman-episodes", (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    return c.json(registry.listEpisodes(session.id));
  });

  /**
   * The answers this session's human gave, for the conversation to replay.
   *
   * Read from SQLite rather than from the registry's review map, which is the live one the
   * SSE stream publishes. That map holds a resolved review only until the daemon restarts -
   * `loadPendingReviews` restores exactly the pending rows at boot, by design - so serving
   * the conversation from it would quietly empty every answer out of the log on restart,
   * while the transcript beside them survived. The dashboard folds the live reviews in on
   * top of this for immediacy; this is the half that is still there tomorrow.
   */
  app.get("/api/sessions/:id/resolved-reviews", (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    // `?lineage=1`: the same history for the sessions this conversation was transferred from,
    // never this one's own. The dashboard reads it only to draw an answer delivered here whose
    // question a predecessor asked (`mergeConversation`), never as entries of this session.
    const lineage = c.req.query("lineage") === "1";
    const owners = lineage
      ? runtimeTransferPredecessors(session.id, noteKeyFor(session)).filter((id) => id !== session.id)
      : [session.id];
    const history = owners.flatMap((id) => loadConversationResolvedReviews(id));
    // The history is capped to its newest rows. A review an answer delivered into this
    // conversation names is added whatever its age, so the delivered turn can always draw its
    // card rather than "no longer available" while the review still exists.
    const present = new Set(history.map((review) => review.id));
    const owned = new Set(owners);
    const delivered = loadReviewsByIds(deliveredReviewIds(noteKeyFor(session)).filter((id) => !present.has(id)))
      .filter((review) => owned.has(review.sessionId));
    return c.json([...history, ...delivered]);
  });

  // --- Foreman session work queues (localhost only) ---
  app.get("/api/sessions/:id/queue", (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    return c.json(queues.get(session.id));
  });

  app.post("/api/sessions/:id/queue", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, AddWorkItemSchema);
    if (!parsed.ok) return parsed.res;
    const item = queues.add(session.id, parsed.data.intent);
    // The session resolved above, so a refusal is a capability or hook-authorization
    // answer rather than "no such session". Compose it from the same policy the panel
    // reads so the write boundary cannot drift from its presentation.
    if (!item) {
      return c.json(
        { error: workQueueBlockedReason(session) ?? "could not create work queue" },
        409,
      );
    }
    return c.json(item);
  });

  // Edit: 409 on a CAS miss or an item that has left queued/proposed - Foreman may
  // already have typed it into a pane, and "edited" would then be a lie.
  app.patch("/api/sessions/:id/queue/:itemId", async (c) => {
    const owned = ownedItem(registry, queues, c);
    if (!owned.ok) return owned.res;
    const parsed = await parseBody(c, EditWorkItemSchema);
    if (!parsed.ok) return parsed.res;
    const r = queues.edit(owned.item.id, parsed.data.intent, parsed.data.revision);
    if (r.ok) return c.json(r.item);
    return c.json({ error: r.error }, r.error === "no such item" ? 404 : 409);
  });

  app.delete("/api/sessions/:id/queue/:itemId", (c) => {
    const owned = ownedItem(registry, queues, c);
    if (!owned.ok) return owned.res;
    const r = queues.remove(owned.item.id);
    return c.json(r, r.ok ? 200 : r.error === "no such item" ? 404 : 409);
  });

  app.put("/api/sessions/:id/queue/order", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, ReorderQueueSchema);
    if (!parsed.ok) return parsed.res;
    const r = queues.reorder(session.id, parsed.data.ids);
    return c.json(r, r.ok ? 200 : 409);
  });

  app.post("/api/sessions/:id/queue/:itemId/approve", async (c) => {
    let revision: number | undefined;
    if (sessionControlActor(c.req.raw)) {
      const parsed = await parseBody(c, ApproveWorkItemSchema);
      if (!parsed.ok) return parsed.res;
      revision = parsed.data.revision;
    }
    const owned = ownedItem(registry, queues, c);
    if (!owned.ok) return owned.res;
    const r = queues.approve(owned.item.id, Date.now(), revision);
    return c.json(r, r.ok ? 200 : r.error === "no such item" ? 404 : 409);
  });

  app.put("/api/sessions/:id/queue/:itemId/state", async (c) => {
    const owned = ownedItem(registry, queues, c);
    if (!owned.ok) return owned.res;
    const parsed = await parseBody(c, SetWorkItemStateSchema);
    if (!parsed.ok) return parsed.res;
    const r = queues.setState(owned.item.id, parsed.data);
    if (r.ok) return c.json(r.item);
    // 409, not 500: a single-flight refusal means the caller broke the invariant,
    // and it must be able to tell that from the daemon falling over.
    return c.json({ error: r.error }, r.error === "no such item" ? 404 : 409);
  });

  // Stamp delivery. Separate from /state because `sentAt` is the daemon's clock,
  // not the worker's: the pickup guard compares it against `lastActivity`, which
  // the registry stamps from the hook payload, so the two must share a writer.
  app.post("/api/sessions/:id/queue/:itemId/sent", async (c) => {
    const owned = ownedItem(registry, queues, c);
    if (!owned.ok) return owned.res;
    const parsed = await parseBody(c, MarkItemSentSchema);
    if (!parsed.ok) return parsed.res;
    const r = queues.markSent(owned.item.id, parsed.data.baseSha, parsed.data.transcriptAnchor);
    if (r.ok) return c.json(r.item);
    return c.json({ error: r.error }, r.error === "no such item" ? 404 : 409);
  });

  // Adopt an item a restart left mid-send (see QueueManager.recover).
  app.post("/api/sessions/:id/queue/:itemId/recover", (c) => {
    const owned = ownedItem(registry, queues, c);
    if (!owned.ok) return owned.res;
    const r = queues.recover(owned.item.id);
    if (r.ok) return c.json(r.item);
    return c.json({ error: r.error }, r.error === "no such item" ? 404 : 409);
  });

  // The human's answer to an ask, or Foreman's receipt for a direct handoff.
  app.put("/api/sessions/:id/queue/wrapup", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, WrapupSchema);
    if (!parsed.ok) return parsed.res;
    const queue = queues.get(session.id);
    if (!queue) return c.json({ error: "no queue for this session" }, 404);
    const { answer, expectedDirectHandoff } = parsed.data;
    if (!queues.setWrapupAnswer(queue.noteKey, answer, undefined, { expectedDirectHandoff })) {
      return c.json({ error: "Wrap-up handoff changed" }, 409);
    }
    return c.json(queues.get(session.id));
  });

  // The worker's "I've raised the ask" stamp - what makes it fire exactly once.
  // Separate from the answer above because they have different writers: this is
  // Foreman recording that it asked, that is the human recording what they said.
  //
  // `ensureQueue` rather than a 404 on a missing row, because the `prompted` trigger
  // fires on sessions that have NO work queue - that is its entire premise - and the
  // Ship it? card it raises renders off `wrapupAskedAt` on the queue row. Without a
  // row to stamp there is nowhere for the ask to live and the trigger would verify the
  // work, decide to ask, and then silently drop the question. Creating the row is not a
  // side effect being smuggled in: `ensureQueue` writes cwd/branch and nothing else, an
  // itemless queue renders no item list, and `addItem` already creates one this way.
  const recordWrapupAsk = async (c: Context, sessionId: string, guardedDrain: boolean) => {
    const session = registry.getSession(sessionId);
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, WrapupAskedSchema);
    if (!parsed.ok) return parsed.res;
    // Asking "ship it?" is an idle-triggered wrap-up; a blocked session is not finished.
    // Clearing a stored answer is a reset, not an ask, and stays open.
    // The live session, not the one read before the body: a blocker reported while the
    // request was in flight must still refuse the ask.
    if (hasBlocker(registry.getSession(session.id) ?? session) && !parsed.data.clearAnswer) {
      return c.json({ error: FOREMAN_SESSION_BLOCKED }, 409);
    }
    // Nor is one awaiting its own background process inside the deadline it declared.
    if (isAwaiting(registry.getSession(session.id) ?? session) && !parsed.data.clearAnswer) {
      return c.json({ error: "This session is awaiting a background process, so it is not finished yet." }, 409);
    }
    const expected = parsed.data.expectedIntent;
    if (guardedDrain !== (expected !== undefined) || (guardedDrain ? parsed.data.clearAnswer : parsed.data.retire)) {
      return c.json({ error: "Wrap-up mode does not match its route" }, 400);
    }
    const current = registry.getGoal(session.id);
    if (expected !== undefined && (expected
      ? !sessionIntentMatches(current, expected)
      : current !== null && !isHandoffReleaseOnlyGoal(current))) {
      return c.json({ error: "Queue completion intent changed" }, 409);
    }
    const key = registry.ensureQueue(session.id);
    if (!key) return c.json({ error: "no queue for this session" }, 404);
    if (parsed.data.retire) {
      queues.setWrapupAnswer(key, "foreman:automatic-wrapup-skipped", undefined, { retire: true });
    } else {
      queues.markWrapupAsked(key, undefined, { clearAnswer: parsed.data.clearAnswer });
    }
    return c.json(queues.get(session.id));
  };
  app.post("/api/sessions/:id/queue/wrapup/asked", (c) => recordWrapupAsk(c, c.req.param("id"), false));
  // A worker talking to an older daemon gets a 404, never an unguarded ask.
  app.post("/api/sessions/:id/queue/wrapup/drain", (c) => recordWrapupAsk(c, c.req.param("id"), true));

  // Consume one durable prompted work-cycle generation. `ask` atomically raises the
  // matching Ship it? card too; splitting those writes can spend a verified generation
  // and then permanently lose its question on a daemon error. The Registry rechecks the
  // logical key, generation and resolved intent at this daemon-owned write boundary.
  //
  // `decision` records, in that same statement, WHY this generation stopped - the verifier
  // summary and blocking gaps of a hold, or the terminal disposition of any other outcome.
  // Same one-write argument as `ask`: a reason persisted afterwards can be lost by the very
  // failure that makes it matter, leaving a spent generation nobody can explain. It is
  // nullable on the wire for a caller from an older build, and a null CLEARS the stored
  // reason rather than leaving one that describes a generation this write just replaced.
  //
  // `directHandoff` records, in that same statement, that Foreman is about to type the
  // direct shipping instruction. It is a request field rather than a second call because
  // the ordering IS the safety property: the mark must be durable before anything types,
  // and a failed or ambiguous injection afterwards is never retried - the human Ship it?
  // card is the only recovery. Foreman asks for the stamp here; only the daemon writes it.
  app.post("/api/sessions/:id/queue/wrapup/prompted", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, PromptedWrapupSchema);
    if (!parsed.ok) return parsed.res;
    const now = Date.now();
    if (!registry.consumePromptedGeneration(session.id, parsed.data, now)) {
      return c.json({ error: "prompted work-cycle generation is no longer current" }, 409);
    }
    // AFTER the durable consumption, never instead of it, and never before: this reads a
    // verdict the database has already recorded, and a task concluded from a consumption that
    // then failed would be a `done` row explaining itself with a decision nobody kept.
    //
    // Only a recurring mission's task with `auto-on-conclusion` moves here; `TaskManager` owns
    // every one of those gates, and for everything else this is a no-op.
    if (parsed.data.decision) {
      // Awaited: the concluded run's agent is asked to go before this request answers, so no
      // window opens between Foreman recording the verdict and anything starting the teardown.
      await tasks.concludeScheduledMissionRun(session.id, parsed.data.decision);
    }
    return c.json(queues.get(session.id));
  });

  // Correct a recorded direct handoff whose instruction never reached the agent.
  //
  // Mark-before-inject is not negotiable - the mark must be durable before anything types,
  // because a retried direct injection IS the double push - so a failed injection cannot be
  // undone by rolling the mark back. It is undone by telling the truth about it instead:
  // the generation stays consumed, the latch stays latched, and the stored reason stops
  // claiming the agent was handed anything. Foreman calls this one statement after its own
  // injection threw, beside the Ship it? card that is the actual recovery.
  //
  // A 409 here is not worth acting on and the caller ignores it: it means the row already
  // moved on - another generation was consumed, or this correction already landed - and in
  // both cases the stored reason is one nobody should overwrite.
  app.post("/api/sessions/:id/queue/wrapup/prompted/undelivered", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, PromptedHandoffUndeliveredSchema);
    if (!parsed.ok) return parsed.res;
    if (
      !registry.markPromptedHandoffUndelivered(
        session.id,
        parsed.data.logicalKey,
        parsed.data.generation,
      )
    ) {
      return c.json({ error: "no current direct handoff decision for that generation" }, 409);
    }
    return c.json(queues.get(session.id));
  });

  // Claim one exact recovery attempt before Foreman types. The worker's earlier
  // snapshot is never authority: re-read every live owner and the checkout diff here, then
  // let the database compare-and-set the exact current recovery sequence.
  // The unstarted-workflow wrappers' one set of deps. A record write emits no registry event, so
  // each wrapper reports it through `onRecordChanged`, and the away watcher re-reads the Stuck
  // rows and chips at once instead of on its next one-minute pass.
  const unstartedRecordChanged = { onRecordChanged: () => away?.tick() };
  const unstartedDepsFor = (workflows: NonNullable<ReturnType<typeof workflowManager>>): UnstartedDeps => ({
    registry,
    workflows,
    ...unstartedRecordChanged,
  });

  app.post("/api/sessions/:id/queue/ship-recovery/claim", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, PromptedRecoveryClaimSchema);
    if (!parsed.ok) return parsed.res;
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const queue = queues.get(session.id);
    const task = registry.getTask(parsed.data.taskId);
    // The same live publication read the worker made: a plan is claimable only while its
    // `foreman_complete` workflow still waits on Foreman's completion claim.
    const planStartsWorkflow = task?.kind === "plan"
      && planStartsWorkflowOnCompletion(task, manager.planPublicationContext(session.id));
    // The unstarted-workflow net's own read (`foreman-workflow-auto-submit`): it admits a bound chat
    // session for its continuation and held-gap relay, and names the cause the shepherd sends for.
    const unstartedDeps = unstartedDepsFor(manager);
    const unstarted = unstartedView(unstartedDeps, session);
    if (
      !queue
      || !task
      || session.task?.id !== task.id
      || !(heldGapRecoveryApplies(task.kind, planStartsWorkflow) || unstartedAdmitsChat(task.kind, unstarted?.autoBound ?? false))
      || !isActiveTask(task.status)
    ) {
      return c.json({ error: "the managed task is no longer current" }, 409);
    }
    const diff = await computeSessionDiff(taskHasRepository(session.task ?? {}) ? session.cwd : null);
    if (!diff.ok) return c.json({ error: "the current checkout diff is unavailable" }, 409);
    // The session can report a blocker while the diff runs; the decision below reads the
    // object taken before the await, so ask the live one first.
    const live = registry.getSession(session.id) ?? session;
    if (hasBlocker(live) || isAwaiting(live) || heldBySnoozedPlan(live)) {
      return c.json({ error: "the ship recovery attempt is no longer eligible" }, 409);
    }
    // A binding can be replaced or switched to Manual while the diff runs too. Re-read plan
    // ownership so a stale foreman_complete answer cannot authorize this attempt.
    const livePlanStartsWorkflow = task.kind === "plan"
      && planStartsWorkflowOnCompletion(task, manager.planPublicationContext(session.id));
    const liveUnstarted = unstartedView(unstartedDeps, live);
    if (!(heldGapRecoveryApplies(task.kind, livePlanStartsWorkflow) || unstartedAdmitsChat(task.kind, liveUnstarted?.autoBound ?? false))) {
      return c.json({ error: "the ship recovery attempt is no longer eligible" }, 409);
    }
    const cfg = getForemanConfig();
    const runs = manager.runs().filter(
      (run) => run.noteKey === parsed.data.logicalKey || run.sessionId === session.id,
    );
    const recoveryInput = {
      session: live,
      queue: queues.get(live.id) ?? null,
      episodeKey: resolvedSessionIntent(registry.getGoal(session.id))?.episodeKey ?? null,
      // The live session, read after the diff: a plan the operator snoozed while it ran holds this.
      humanOwnsSession: shipRecoveryHumanOwnsSession(live, registry.sessionList()),
      workflowOwnsSession: activeWorkflowOwnsSession(runs),
      workflowEvidenceEligible: manager.agentEvidenceBinding(session.id) !== null,
      planStartsWorkflowOnCompletion: livePlanStartsWorkflow,
      diffHasChanges: diff.filesChanged > 0 || diff.insertions > 0 || diff.deletions > 0,
      featureEnabled: cfg.keepShipTasksMoving,
      mayActLive: foremanMayActLive(cfg, live.cwd, live.repoRoot),
      recoveryMinutes: cfg.shipRecoveryMinutes,
      unstarted: liveUnstarted,
      now: Date.now(),
    };
    const decision = parsed.data.deliveryRoute === "immediate-held"
      ? decideImmediateHeldGapDelivery(recoveryInput)
      : decideShipShepherd(recoveryInput);
    if (
      decision.kind === "skip"
      || decision.reason !== parsed.data.reason
      || decision.attempt !== parsed.data.attempt
      || decision.marker !== parsed.data.marker
      || (parsed.data.episodeKey !== undefined
        && decision.episodeKey !== parsed.data.episodeKey)
      || (decision.decision?.generation ?? null) !== parsed.data.decisionGeneration
      || (decision.decision?.outcome ?? null) !== parsed.data.decisionOutcome
    ) {
      const error = parsed.data.postPr && decision.kind === "skip" ? decision.why : "the ship recovery attempt is no longer eligible";
      return c.json({ error }, 409);
    }
    const claimed = registry.claimPromptedRecovery(session.id, parsed.data);
    if (!claimed) return c.json({ error: prHoldRefusal(parsed.data) ?? "the ship recovery state changed before it could be claimed" }, 409);
    if (parsed.data.postPr) return c.json(claimed);
    // The unstarted-workflow precondition was just sent: arm its countdown. A failed arm costs the
    // auto-submit for this send, never the send itself.
    try {
      armUnstartedAfterRecoveryClaim(unstartedDeps, session.id, parsed.data);
    } catch (error) {
      console.error(`[workflow-unstarted] could not arm ${session.id}:`, error);
    }
    return c.json(claimed);
  });

  // A success confirms the audit projection. Only positive evidence that nothing reached
  // the child releases the exact claim; a lost/unknown result sends no request and remains
  // durably spent.
  app.post("/api/sessions/:id/queue/ship-recovery/delivery", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, PromptedRecoveryDeliverySchema);
    if (!parsed.ok) return parsed.res;
    const resolved = registry.resolvePromptedRecoveryDelivery(session.id, parsed.data);
    if (!resolved) return c.json({ error: "no matching current ship recovery claim" }, 409);
    if (parsed.data.postPr) return c.json(resolved);
    try {
      settleUnstartedArmDelivery(unstartedRecordChanged, session, parsed.data);
    } catch (error) {
      console.error(`[workflow-unstarted] could not follow the delivery for ${session.id}:`, error);
    }
    return c.json(resolved);
  });

  // The full intent record, including its durable objective and latest human prompt.
  // Loopback-only like the rest of the worker's surface: `SessionGoal.prompt` is
  // deliberately never denormalized onto a card (it can be 4KB of someone's paste),
  // so this is how the worker and intent drawer inspect the full completion contract.
  app.get("/api/sessions/:id/goal", (c) => {
    const goal = registry.getGoal(c.req.param("id"));
    if (!goal) return c.json({ error: "no goal for this session" }, 404);
    return c.json(goal);
  });

  // A person's exit from a paused goal: every pending instruction becomes steering and the
  // current objective is confirmed as the completion contract, unchanged and at the same
  // version. Foreman judges completion on its next tick. No body; idempotent on a goal that
  // is already resolved. The answer is the full record, so the drawer can render it at once.
  app.post("/api/sessions/:id/goal/accept", (c) => {
    // With the editable intent on, an operator's accept also records that the operator confirmed
    // this version of the intent (`SessionGoal.operatorConfirmedAt`).
    const confirmed = featureEnabled(EDITABLE_INTENT_FLAG_ID) && isIntentOperator(c);
    // While an intent card is open for the conversation, the card is where that decision is made.
    const acceptingSession = registry.getSession(c.req.param("id"));
    const card = acceptingSession ? registry.openIntentProposal(noteKeyFor(acceptingSession)) : null;
    if (card) {
      return c.json({ error: "An intent card is open for this session. Answer it in the inbox.", reviewId: card.reviewId }, 409);
    }
    const result = registry.acceptGoalObjective(c.req.param("id"), Date.now(), confirmed);
    if (!result) return c.json({ error: "no goal for this session" }, 404);
    if (!result.accepted) {
      if (result.reason === "handoff_pending") {
        return c.json({ error: "The operator's handoff instruction is still being reconciled." }, 409);
      }
      return c.json({ error: "this session has no objective to accept yet" }, 409);
    }
    return c.json(result.goal);
  });

  // The unstarted-workflow safety net (docs/workflows.md#when-a-bound-workflow-has-not-started):
  // the inbox row's Submit now and Hold, and Accept intent and start workflow for an unresolved
  // intent, which are the operator's; and Foreman's view and claim, which are the worker's. Each
  // action names the episode it was drawn for, and the daemon recomputes the classification first.
  app.get("/api/workflow-unstarted", requireFeature(WORKFLOW_AUTO_SUBMIT_FLAG_ID), (c) => {
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    return c.json({ items: unstartedViews(unstartedDepsFor(manager), registry.sessionList()) });
  });
  // Foreman's own submit at the end of the countdown. The worker's due list is never authority:
  // `submitUnstartedWorkflow` re-reads every condition and wins only an `armed` record.
  app.post("/api/sessions/:id/workflow-unstarted/claim", requireFeature(WORKFLOW_AUTO_SUBMIT_FLAG_ID), async (c) => {
    if (!isForemanCaller(c)) return c.json({ error: "Only Foreman claims an unstarted workflow." }, 403);
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, WorkflowUnstartedSubmitSchema);
    if (!parsed.ok) return parsed.res;
    const result = submitUnstartedWorkflow(
      unstartedDepsFor(manager), c.req.param("id"), parsed.data.expected, "foreman",
    );
    return result.ok
      ? c.json({ record: result.record, runId: result.runId, idempotent: result.idempotent }, result.idempotent ? 200 : 202)
      : c.json({ error: result.error, code: result.code, record: result.record }, result.status);
  });
  app.post("/api/sessions/:id/workflow-unstarted/hold", requireFeature(WORKFLOW_AUTO_SUBMIT_FLAG_ID), async (c) => {
    if (!isIntentOperator(c)) return c.json({ error: "Only the operator can hold this workflow." }, 403);
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, WorkflowUnstartedSubmitSchema);
    if (!parsed.ok) return parsed.res;
    const result = holdUnstartedWorkflow(unstartedDepsFor(manager), c.req.param("id"), parsed.data.expected);
    return result.ok
      ? c.json({ record: result.record, idempotent: result.idempotent })
      : c.json({ error: result.error, code: result.code }, result.status);
  });
  app.post("/api/sessions/:id/workflow-unstarted/submit", requireFeature(WORKFLOW_AUTO_SUBMIT_FLAG_ID), async (c) => {
    if (!isIntentOperator(c)) return c.json({ error: "Only the operator can start this workflow from here." }, 403);
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, WorkflowUnstartedSubmitSchema);
    if (!parsed.ok) return parsed.res;
    const result = submitUnstartedWorkflow(
      unstartedDepsFor(manager), c.req.param("id"), parsed.data.expected, "operator",
    );
    return result.ok
      ? c.json({ record: result.record, runId: result.runId, idempotent: result.idempotent }, result.idempotent ? 200 : 202)
      : c.json({
        error: result.error,
        code: result.code,
        record: result.record,
        ...(result.reviewId ? { reviewId: result.reviewId } : {}),
      }, result.status);
  });
  app.post("/api/sessions/:id/workflow-unstarted/accept-and-start", requireFeature(WORKFLOW_AUTO_SUBMIT_FLAG_ID), async (c) => {
    if (!isIntentOperator(c)) return c.json({ error: "Only the operator can accept this intent and start its workflow." }, 403);
    const manager = workflowManager();
    if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
    const parsed = await parseBody(c, WorkflowUnstartedSubmitSchema);
    if (!parsed.ok) return parsed.res;
    const result = acceptAndStartUnstartedWorkflow(
      unstartedDepsFor(manager),
      c.req.param("id"),
      parsed.data.expected,
      featureEnabled(EDITABLE_INTENT_FLAG_ID),
    );
    if (!result.ok) {
      return c.json({
        error: result.error,
        code: result.code,
        accepted: false,
        ...(result.reviewId ? { reviewId: result.reviewId } : {}),
      }, result.status);
    }
    const submit = result.submit;
    // Both results: the intent is accepted either way, and a refused submit says why.
    return submit.ok
      ? c.json({ accepted: true, record: submit.record, runId: submit.runId, idempotent: submit.idempotent }, 202)
      : c.json({
        accepted: true,
        error: submit.error,
        code: submit.code,
        record: submit.record,
        ...(submit.reviewId ? { reviewId: submit.reviewId } : {}),
      }, submit.status);
  });

  // The intent a session is judged against, as a document (docs/plans/editable-intent, contract
  // C6): the Goal, its History, the opening request and the steering notes. A dashboard read,
  // behind the `editable-intent` preview like every intent route.
  app.get("/api/sessions/:id/intent", requireFeature(EDITABLE_INTENT_FLAG_ID), (c) => {
    const id = c.req.param("id");
    if (!registry.getSession(id)) return c.json({ error: "no such session" }, 404);
    const read = readSessionIntent(registry, id);
    return read ? c.json(read) : c.json({ error: "no goal for this session" }, 404);
  });

  // The fleet-wide Intent changes list (docs/plans/editable-intent, phase 5): the newest 100
  // changes applied without the operator's click, other than opening seeds, across every session,
  // each with its live session and whether it can be reverted. A dashboard read (contract C9),
  // behind the `editable-intent` preview; Revert goes through the edit route below.
  app.get("/api/intent-changes", requireFeature(EDITABLE_INTENT_FLAG_ID), (c) => c.json(readIntentChangesLedger(registry)));

  // The operator's edit or revert of a session's intent (plan section 2). The operator's alone
  // (contract C9): an agent, a session acting through session control and Foreman are refused,
  // and `mctl` has its own door under `/dispatch`. A desktop click armed for this session labels
  // the change `desktop`; without one it is logged as `browser` (contract C7).
  app.put("/api/sessions/:id/intent", requireFeature(EDITABLE_INTENT_FLAG_ID), async (c) => {
    if (!isIntentOperator(c)) return c.json({ error: "Only the operator can edit a session's intent." }, 403);
    const parsed = await parseBody(c, IntentEditSchema);
    if (!parsed.ok) return parsed.res;
    const id = c.req.param("id");
    if (!registry.getSession(id)) return c.json({ error: "no such session" }, 404);
    const click = parsed.data.intentClick;
    const desktop = !!click && await (authorizeSessionControl ?? sessionControlAuthorization())({
      requestId: click, enabled: true, sessionId: id, intentClick: true,
    });
    const result = editIntent(registry, id, parsed.data, { actor: "human", surface: desktop ? "desktop" : "browser" });
    return result.ok
      ? c.json({ goal: result.goal, change: result.change, notice: result.notice })
      : c.json({ error: result.error, ...(result.goal ? { goal: result.goal } : {}) }, result.status);
  });

  // A task's stop-asking grant (plan section 5): the Intent tab's switch. The operator's alone
  // (contract C9); `mctl` has its own door under `/dispatch`. `sessionId` names the conversation
  // whose History records it, and a desktop click armed for that session labels it (contract C7).
  app.put("/api/tasks/:id/intent-stop-asking", requireFeature(EDITABLE_INTENT_FLAG_ID), async (c) => {
    if (!isIntentOperator(c)) return c.json({ error: "Only the operator can change whether intent changes are asked about." }, 403);
    const parsed = await parseBody(c, IntentStopAskingSchema);
    if (!parsed.ok) return parsed.res;
    const { enabled, sessionId, intentClick } = parsed.data;
    const desktop = !!intentClick && await (authorizeSessionControl ?? sessionControlAuthorization())({
      requestId: intentClick, enabled: true, sessionId, intentClick: true,
    });
    const result = setIntentStopAsking(registry, c.req.param("id"), sessionId, enabled,
      { actor: "human", surface: desktop ? "desktop" : "browser" });
    return result.ok
      ? c.json({ stopAsking: result.stopAsking, change: result.change })
      : c.json({ error: result.error }, result.status);
  });

  // Foreman's mismatch card (docs/plans/editable-intent, plan section 4c). The worker never opens
  // SQLite, so it reads the current episode's mismatch state and files its card here. Foreman's own
  // client only (contract C9), and only for a session Foreman is invited into.
  app.get("/api/sessions/:id/intent/mismatch", requireFeature(EDITABLE_INTENT_FLAG_ID), (c) => {
    if (!isForemanCaller(c)) return c.json({ error: "Only Foreman reads an intent mismatch." }, 403);
    const result = readIntentMismatch(registry, c.req.param("id"));
    return result.kind === "ok" ? c.json(result.read) : c.json({ error: result.error }, result.status);
  });
  app.post("/api/sessions/:id/intent/mismatch", requireFeature(EDITABLE_INTENT_FLAG_ID), async (c) => {
    if (!isForemanCaller(c)) return c.json({ error: "Only Foreman files an intent mismatch." }, 403);
    const parsed = await parseBody(c, FileIntentMismatchSchema);
    if (!parsed.ok) return parsed.res;
    const result = fileIntentMismatch(registry, reviews, c.req.param("id"), parsed.data);
    return result.kind === "filed"
      ? c.json({ reviewId: result.reviewId }, 201)
      : c.json({ error: result.error, ...(result.state ? { state: result.state } : {}) }, result.status);
  });

  // Re-attach an orphaned queue onto this live session. Always an explicit click:
  // a different agent at the same cwd may be doing something else entirely.
  app.post("/api/sessions/:id/queue/reattach", async (c) => {
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "no such session" }, 404);
    const parsed = await parseBody(c, ReattachQueueSchema);
    if (!parsed.ok) return parsed.res;
    const blocked = workQueueBlockedReason(session);
    if (blocked) return c.json({ error: blocked }, 409);
    const r = queues.reattach(parsed.data.noteKey, session.id);
    return c.json(r, r.ok ? 200 : 409);
  });

  // Cross-session: queues with no live session at all, so nothing is stranded with
  // no surface whatsoever (the cwd-match hint only covers a queue whose cwd still
  // has a live session on it).
  app.get("/api/queues", (c) =>
    c.json(c.req.query("orphaned") === "1" ? queues.orphaned() : queues.list()),
  );

  /*
    The same write, addressed by QUEUE KEY - the orphan sweep's route.

    It exists because the session-scoped routes above now insist the session
    resolves, and the sweep's whole subject is a queue whose session is GONE: it
    terminalizes the in-flight item of a queue nothing can drive any more, so there
    is no `:id` for it to name. It previously borrowed the session route by passing
    the note key as the session id, which worked only because that route ignored the
    segment entirely - i.e. the sweep was relying on the very bug that let any tab
    write to any queue.

    Ownership is checked the same way, against the key the caller named.
  */
  app.put("/api/queues/:key/items/:itemId/state", async (c) => {
    const item = queues.getItem(c.req.param("itemId"));
    if (!item) return c.json({ error: "no such item" }, 404);
    if (item.noteKey !== c.req.param("key")) {
      return c.json({ error: "that item is not in this queue" }, 404);
    }
    const parsed = await parseBody(c, SetWorkItemStateSchema);
    if (!parsed.ok) return parsed.res;
    const r = queues.setState(item.id, parsed.data);
    if (r.ok) return c.json(r.item);
    return c.json({ error: r.error }, r.error === "no such item" ? 404 : 409);
  });

  // --- Foreman config + status (localhost only) ---
  // The effects of a committed Foreman write, shared with the trusted-folder routes, which write
  // the Foreman allowlist on their own.
  const foremanSettingsSaved = (before: ForemanConfig, config: ForemanConfig): void => {
    // Stacked pull requests: every cached stack standing says whether Foreman will send its
    // prompt, so a change to Foreman's switches has to reach them now rather than at the next
    // Inspector sweep - or Foreman reads "pending" on a session it may no longer drive, and the
    // merge queue hides the manual send it now needs.
    if (before.enabled !== config.enabled || before.mode !== config.mode
      || !isDeepStrictEqual(before.repoAllowlist, config.repoAllowlist)) registry.refreshInspections();
    if (config.enabled) workflowManager()?.reconcileDispatchedTaskWorkflows();
  };
  const applyForemanSettings: SettingsOwners["foreman"] = patch => {
    const before = getForemanConfig();
    refuseNewBroadAllowlistEntry(before.repoAllowlist, patch.repoAllowlist);
    const config = setForemanConfig(patch);
    foremanSettingsSaved(before, config);
    return config;
  };
  app.get("/api/foreman/config", (c) => c.json(getForemanConfig()));
  app.put("/api/foreman/config", async (c) => {
    const parsed = await parseBody(c, ForemanConfigPatchSchema);
    if (!parsed.ok) return parsed.res;
    try { return c.json(applyForemanSettings(parsed.data)); }
    catch (error) { return broadEntryAnswer(c, error); }
  });
  app.get("/api/foreman/status", async (c) => {
    await modelCatalogs?.ensureCodexCatalog();
    return c.json(foremanStatus(registry));
  });
  app.post("/api/foreman/health", async (c) => {
    const parsed = await parseBody(c, ForemanHealthReportSchema);
    if (!parsed.ok) return parsed.res;
    if (!recordForemanHealth(parsed.data)) {
      return c.json({ error: "that worker does not hold the Foreman lease" }, 409);
    }
    return c.json({ ok: true });
  });
  // The operator's acknowledgement. Filters the projection only; the worker's report is kept.
  app.post("/api/foreman/health/dismiss", async (c) => {
    const parsed = await parseBody(c, ForemanHealthDismissSchema);
    if (!parsed.ok) return parsed.res;
    return c.json({ dismissed: dismissForemanHealthIssues(parsed.data.issues) });
  });
  // The worker owns this circuit. These routes only project its bounded report and carry
  // an operator's retry signal across the daemon/worker process boundary.
  app.get("/api/foreman/planner/control", (c) => c.json(foremanPlannerControl()));
  app.post("/api/foreman/planner/control/claim", async (c) => {
    const parsed = await parseBody(c, ForemanPlannerRetryClaimSchema);
    if (!parsed.ok) return parsed.res;
    return c.json({
      claimed: claimForemanPlannerRetry(
        parsed.data.workerId,
        parsed.data.retryGeneration,
      ),
    });
  });
  app.post("/api/foreman/planner/health", async (c) => {
    const parsed = await parseBody(c, ForemanPlannerHealthReportSchema);
    if (!parsed.ok) return parsed.res;
    if (!recordForemanPlannerHealth(parsed.data)) {
      return c.json({ error: "that worker does not hold the Foreman lease" }, 409);
    }
    return c.body(null, 204);
  });
  app.post("/api/foreman/planner/retry", async (c) => {
    const parsed = await parseBody(c, ForemanPlannerRetrySchema);
    if (!parsed.ok) return parsed.res;
    return c.json(requestForemanPlannerRetry());
  });
  // The fleet-wide episode ledger, newest first - the cross-session counterpart to
  // `/api/sessions/:id/foreman-episodes`, and the direct analogue of `/api/inspector/prs`
  // above. Capped because it is a display; nothing else reads it.
  //
  // A plain fetch rather than an SSE collection, deliberately: an episode carries the
  // child's screen at decision time, so putting the fleet's worth of them on the live
  // channel would ship a screen capture to every client on every frame - the reasoning
  // `Registry.recordEpisode` already states for the per-session list, and it holds just
  // as well for a 4s poll.
  app.get("/api/foreman/episodes", (c) => c.json(recentEpisodes(FOREMAN_EPISODE_LEDGER)));
  // One episode in full, which is the read the summary above exists to avoid making a
  // hundred times over. Opening a ledger row fetches exactly the decision being opened, so
  // the pane, the brief, the recommendation and the delivered text stay off the poll and
  // are still one click away - the same trade `/api/sessions/:id/foreman-episodes` makes
  // for a surface that shows one session, made here for a surface that shows the fleet.
  //
  // 404 rather than `null` on a miss, unlike the backlog plan below: a row is either in the
  // 30-day window or it has been pruned out of it, and "this decision no longer exists" is
  // a different answer from "there is nothing to show", which is what the ledger's own
  // empty state already says.
  app.get("/api/foreman/episodes/:id", (c) => {
    const id = Number(c.req.param("id"));
    const episode = Number.isInteger(id) ? episodeById(id) : null;
    return episode ? c.json(episode) : c.json({ error: "no such episode" }, 404);
  });

  // --- backlog autopilot: Foreman's reading of the backlog (localhost only) ---
  //
  // Written by the worker (which never touches the DB) and read by the board. `null`
  // rather than a 404 for "no plan yet": the absence of a plan is the ordinary starting
  // state, not an error, and both readers already branch on it.
  // The reasons and note are model prose the board prints, so they are served with every task
  // id shown as its title (`task-titles.ts`). The stored plan keeps the model's own words; the
  // worker reads only its ids and logs the note.
  app.get("/api/backlog/plan", (c) => c.json(taskTitlePresenter(registry).plan(getBacklogPlan())));
  app.put("/api/backlog/plan", async (c) => {
    const parsed = await parseBody(c, BacklogPlanSchema);
    if (!parsed.ok) return parsed.res;
    return c.json(setBacklogPlan(parsed.data));
  });

  // --- Away mode (localhost only) ---
  const applyAwayPreferences = (patch: Parameters<typeof setAwayConfig>[0]) => {
    const next = setAwayConfig(patch);
    // Close a return window before the operator's follow-up digest read.
    if (!next.away) away?.flush();
    return next;
  };
  app.get("/api/away", (c) => c.json(getAwayConfig()));
  app.put("/api/away", async (c) => {
    const parsed = await parseBody(c, AwayConfigPatchSchema);
    if (!parsed.ok) return parsed.res;
    const next = applyAwayPreferences(parsed.data);
    registry.emitSettingsConfigChanged("away");
    return c.json(next);
  });

  /** Currently-stalled sessions. Empty when stall detection is off. */
  app.get("/api/away/stalls", (c) => c.json(away?.stalls() ?? []));

  /**
   * A LOOK at the window still open, for the topbar's away card. Never consumes.
   *
   * Beside `/api/away/digest` rather than folded into it, because that route cannot
   * answer this question even in principle: it hands the buffer over exactly once, and
   * it reports nothing at all while you are still away, since the pending slot only
   * fills when the window CLOSES. Polling it for a live count would read 204 for the
   * whole away window and then destroy the digest on the one read that worked.
   */
  app.get("/api/away/buffer", (c) => {
    const buf = away?.buffer() ?? null;
    // Achievement unlocks are the operator's own and shown only while achievements are: an agent's
    // read, or one while the flag or the off switch is off, counts the window's other events alone.
    // The buffer itself keeps them, so they still reach the return digest once achievements are on.
    const shown = buf && !(achievementOperatorRequest(c) && achievementsShownNow()) ? withoutAchievements(buf) : buf;
    return c.json(summarizeBuffer(shown));
  });

  /**
   * The return digest, read once. 204 when there is nothing to report - either you
   * were never away, or nothing happened while you were, and a digest that says "0
   * finished" is a notification that says nothing.
   *
   * Achievements earned while away are the exception to "read once". Their lines are rebuilt
   * from the achievements store on every read while Away is off, whether or not the watcher
   * has a window to hand over, and the response names their batches; only the dashboard's
   * receipt (`POST /api/achievements/digest/ack`) settles them, so a lost response or a
   * restart never hides them. A digest of achievement lines alone is still a digest. An agent's
   * read gets none of them: agents see nothing about achievements.
   */
  app.get("/api/away/digest", async (c) => {
    const buf = away?.takePending() ?? null;
    const operator = achievementOperatorRequest(c);
    let achievements: ReturnType<typeof readAchievementDigest> = null;
    if (operator && !getAwayConfig().away) {
      try {
        achievements = readAchievementDigest();
      } catch (error) {
        console.warn("[away] could not read the achievements waiting for the digest:", error);
      }
    }
    if (!buf && !achievements) return c.body(null, 204);
    const now = Date.now();
    const workflowCards = buf && featureEnabled(WORKFLOW_INBOX_CARDS_FLAG_ID) && getUiConfig(false).inbox.categories.workflowRuns
      ? workflowInboxRows({
        workflowRuns: registry.workflowRunSummaries(),
        dismissed: new Map(listAttentionDismissals().map(row => [row.itemId, row.occurrence])),
        snoozes: new Map(listAttentionSnoozes().map(row => [row.itemId, row])),
        now,
      }, new Map(registry.sessionList().map(session => [session.id, session]))).workflowRows
      : [];
    const digest = await buildDigest(buf ?? emptyBuffer(now), now, { achievements, workflowCards });
    if (digest.empty) return c.body(null, 204);
    // Away and back: the dashboard claiming the return digest once the operator is back.
    if (achievementOperatorRequest(c)) noteAchievementSignal({ type: "achieved", key: "away-and-back" });
    return c.json(digest);
  });

  // A LEASED heartbeat: acquires when free/expired, renews when already ours, and
  // reports leader:false otherwise. The old bare heartbeat was one module-global
  // timestamp that couldn't detect a second worker at all - it just got beaten
  // twice, and both workers would draacross the sessions.
  app.post("/api/foreman/heartbeat", async (c) => {
    const parsed = await parseBody(c, ForemanHeartbeatSchema);
    if (!parsed.ok) return parsed.res;
    const { workerId, liveWork } = parsed.data;
    if (!liveWork) return c.json({ ...claimForemanLease(workerId), liveRun: liveRun.state });
    if (liveWork.kind === "release") {
      releaseForemanLiveWork(workerId, liveWork.id);
      return c.body(null, 204);
    }
    // Work admission is subordinate to the existing lease. It cannot acquire leadership.
    if (!holdsForemanLease(workerId)) return c.json({ error: "that worker does not hold the Foreman lease" }, 409);
    if (!liveRun.allowsStart()) {
      return c.json({ error: new LiveRunDraining().message, code: LIVE_RUN_DRAINING_CODE }, 409);
    }
    const remainingMs = liveRun.remainingMs;
    if (remainingMs === null) return c.body(null, 204);
    if (remainingMs <= 0) {
      return c.json({ error: new LiveRunDraining().message, code: LIVE_RUN_DRAINING_CODE }, 409);
    }
    return holdForemanLiveWork(workerId, liveWork.id, c.req.raw.signal, remainingMs)
      ?? c.json({ error: "that Foreman live grant is unavailable" }, 409);
  });

  // A leader handing the lease back on a clean shutdown, so a standby takes over
  // at once rather than waiting out the TTL. Best-effort by nature: a crash just
  // lets the lease expire, which is exactly what the TTL is for.
  app.post("/api/foreman/heartbeat/release", async (c) => {
    const parsed = await parseBody(c, ForemanHeartbeatSchema);
    if (!parsed.ok) return parsed.res;
    releaseForemanLease(parsed.data.workerId);
    return c.body(null, 204);
  });

  /**
   * The Foreman worker reporting what one of its headless runs cost.
   *
   * Loopback-only like every other `/api/*` route, and unlike `/v1/metrics` above there is
   * no token check: this is the worker talking to its own daemon over 127.0.0.1, the same
   * trust boundary its lease and its work-queue writes already sit on. The OTLP route needs
   * a token because it is reached by every Claude Code process on the machine.
   *
   * 204, with nothing to say. The worker cannot act on the outcome - the run already
   * happened and the tokens are already spent - so a body would only invite it to branch on
   * something that must never fail a review.
   */
  app.post("/api/usage/automation", async (c) => {
    const parsed = await parseBody(c, SpendReportSchema);
    if (!parsed.ok) return parsed.res;
    const outcome = recordSpendReport(parsed.data);
    if (outcome.kind === "recorded") {
      registry.applyAutomationUsage();
      return c.body(null, 204);
    }
    // A report this daemon CANNOT record must not be acknowledged. The worker treats any
    // 2xx as proof the spend landed and erases its durable copy, so a 204 here would delete
    // an already-paid-for run that never reached the ledger - and the case is real rather
    // than theoretical: a worker newer than its daemon can name a runner this build has no
    // pricing for. 422 puts it in the worker's quarantine instead, where it survives until
    // the daemon is upgraded.
    if (outcome.kind === "unsupported") {
      return c.json({ error: `cannot record this spend report: ${outcome.reason}` }, 422);
    }
    // `empty` is genuinely nothing to store - a run that reported no tokens at all.
    // Acknowledging it is right: there is no spend to lose, and refusing would have the
    // worker hold a zero-token report for a recovery that has nothing to recover.
    return c.body(null, 204);
  });

  // --- custom skills: the catalog + what's switched on (localhost only) ---

  /**
   * The whole panel in one read: the catalog, what's enabled, how many sessions are
   * behind, and anything the reconciler refused.
   *
   * One route rather than a config/status pair, because unlike Foreman there is no
   * second consumer - the worker process doesn't read this - and the two halves are
   * only ever rendered together. A split would be two polls to draw one panel.
   */
  const skillsView = (): SkillsView => {
    const { config: cfg, problem } = readSkillsDeliveryConfig();
    const policy = readLivePullRequestPolicy();
    const catalog = readCatalog();
    return {
      enabled: cfg.enabled,
      globalInstall: cfg.globalInstall,
      delivery: skillDeliveryRows(),
      commitPlanHtml: cfg.commitPlanHtml,
      alwaysDraftPr: "alwaysDraftPr" in policy ? policy.alwaysDraftPr : false,
      planStorage: cfg.planStorage,
      grillFirstKinds: cfg.grillFirstKinds,
      skills: catalog.skills.map((s) => ({ ...s, enabled: skillEnabled(cfg, s.id) })),
      pending: pendingReloads(registry.sessionList(), getSkillsAcks(), cfg),
      // Catalog problems plus a fresh look at the DISK. The drift check is what keeps a
      // failed STARTUP reconcile from being invisible: its problems had no PUT to answer,
      // so they went to a console nobody reads, and every toggle would render on while
      // the sessions had none of them.
      problems: [...new Set([problem, "error" in policy ? policy.error : null, ...catalog.problems,
        ...skillDrift(cfg, catalog, installedSkillsDirs(cfg))].filter((p): p is string => p !== null))],
    };
  };

  app.get("/api/extensions/pi/config", (c) => c.json(getPiExtensionConfig()));
  app.put("/api/extensions/pi/config", async (c) => {
    const parsed = await parseBody(c, PiExtensionConfigPatchSchema);
    if (!parsed.ok) return parsed.res;
    const result = await applyPiExtensionConfig(parsed.data);
    return c.json(result, result.blocked.length ? 409 : 200);
  });

  app.get("/api/skills", (c) => c.json(skillsView()));

  /** The catalog skills sessions receive right now: the master switch and each skill's own. */
  const effectivelyEnabledSkills = (): Set<string> => {
    const cfg = getSkillsDeliveryConfig();
    if (!cfg.enabled) return new Set();
    return new Set(readCatalog().skills.filter((skill) => skillEnabled(cfg, skill.id)).map((skill) => skill.id));
  };

  // Read the live preference, including for sessions launched outside Mission Control.
  // Corrupt stored settings must never be interpreted as permission to create a ready PR.
  app.get("/api/skills/pull-request-policy", (c) => {
    const id = authed(c) && !copilotCaller(c, registry) ? sessionControlCaller(registry, missionMcpCredential(c)) : null;
    const session = id ? registry.getSession(id) : null;
    const requestedSlot = c.req.query("repoSlot");
    const slot = PullRequestRepoSlotSchema.safeParse(requestedSlot ?? "repo-01");
    if (!slot.success) return c.json({ error: "Use an issued repository slot." }, 400);
    if (session && requestedSlot !== undefined) {
      try { planAuthority(registry, session, slot.data); }
      catch (error) {
        if (error instanceof PlanStoreError) return c.json({ error: error.message }, error.status);
        throw error;
      }
    }
    const writing = session ? workflowManager()?.pullRequestWriting : null;
    const handoff = session && writing ? writing.currentPublicationHandoff(session, slot.data) : null;
    const problem = (handoff && writing?.publicationBaseProblem(handoff))
      ?? pullRequestRefreshProblem(session ?? null, handoff ?? null, { kind: "create", version: c.req.query("writingVersion") });
    if (problem) return c.json({ error: problem }, 409);
    const policy = readLivePullRequestPolicy();
    if ("error" in policy) return c.json(policy, 409);
    // An agent setup task's pull request is always a draft, whatever this machine's preference.
    const setupTask = session ? registry.taskForSession(session.id, session.cwd) : undefined;
    return c.json(repoSetupPullRequestPolicy(policy, setupTask?.id));
  });

  const readPullRequestWritingSettings = () => {
    const setting = pullRequestWritingSetting();
    if ("error" in setting) return setting;
    try { return { ...setting, active: resolvePullRequestWriting() }; }
    catch (error) { return { revision: setting.revision, error: String(error) }; }
  };
  app.get("/api/skills/pull-request-writing", (c) => {
    if (!achievementOperatorRequest(c)) return c.json({ error: "Use the scoped pull request writing reader." }, 403);
    if (!pullRequestWritingEnabled()) return c.json({ error: "Pull request writing preview is off." }, 404);
    const setting = readPullRequestWritingSettings();
    return c.json(setting, "error" in setting ? 409 : 200);
  });
  app.put("/api/skills/pull-request-writing", bodyLimit({
    maxSize: PULL_REQUEST_WRITING_MAX_BYTES * 6 + 1024,
  }), async (c) => {
    if (!trustedLoopbackJsonRequest(c) || !achievementOperatorRequest(c)) {
      return c.json({ error: "Only the operator can change pull request writing instructions." }, 403);
    }
    if (!pullRequestWritingEnabled()) return c.json({ error: "Pull request writing preview is off." }, 404);
    const parsed = await parseBody(c, PullRequestWritingUpdateSchema, { utf8: true });
    if (!parsed.ok) return c.json({ error: parsed.issues?.[0]?.message ?? parsed.error, issues: parsed.issues }, 400);
    if (!updatePullRequestWriting(parsed.data)) {
      const { revision } = pullRequestWritingSetting();
      return c.json({ revision, error: revision === parsed.data.expectedRevision
        ? skillsConfigProblem() ?? "Pull request writing settings could not be saved."
        : "Pull request writing settings changed. Reload before saving." }, 409);
    }
    registry.emitSettingsConfigChanged("skills");
    const setting = readPullRequestWritingSettings();
    return c.json(setting, "error" in setting ? 409 : 200);
  });

  app.post("/mcp/pull-request-writing", bodyLimit({ maxSize: 4 * 1024 }), async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const id = sessionControlCaller(registry, c.req.header(SCOUT_SUBMISSION_CREDENTIAL_HEADER));
    const session = id && registry.getSession(id);
    if (!session) return c.json({ error: "A signed, registered Mission Control session is required." }, 403);
    const parsed = await parseBody(c, PullRequestWritingReadSchema);
    if (!parsed.ok) return c.json({ error: "Use the version 1 Pull Request skill with an issued repository slot and draft or publish operation." }, 400);
    if (parsed.data.pullRequestUrl && parsed.data.operation !== "publish") {
      return c.json({ error: "An existing pull request can only be verified during publication." }, 400);
    }
    try {
      const manager = workflowManager();
      if (manager) return c.json(await manager.pullRequestWriting.read(session, parsed.data));
      planAuthority(registry, session, parsed.data.repoSlot);
      if (parsed.data.operation === "publish") {
        return c.json({ error: "No current reviewed pull request handoff was delivered for this repository." }, 409);
      }
      const problem = pullRequestRefreshProblem(session, null, { kind: "writing" });
      if (problem) return c.json({ error: problem }, 409);
      return c.json({ repoSlot: parsed.data.repoSlot, workflow: false, writing: resolvePullRequestWriting() });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : "Pull request writing is unavailable." },
        error instanceof PlanStoreError ? error.status : 409);
    }
  });

  /**
   * Reconcile, then persist - both inside `applySkillsConfig`, so this route cannot
   * do one without the other.
   *
   * The patch schema accepts only `enabled` and `skills`. The generation is the
   * server's watermark, and a client that could set it could either silence every
   * session's reload (set it back) or type into every pane on the machine at will (set
   * it forward). Excluding it at the boundary beats trusting the route.
   *
   * 409 on `refused` and NOT on `problems`, which is the difference between "your
   * toggle didn't work" and "something else is wrong". A reconcile pass reports on every
   * enabled skill, so `problems` is routinely non-empty for reasons the caller had
   * nothing to do with - one skill dropped from the catalog by a `git pull` says so on
   * every pass, forever. 409ing on that turned a toggle that had fully applied into
   * "nothing changed" in the panel, reverted the switch, and let the next poll flip it
   * back on - and wedged every other toggle the same way. Those problems reach the
   * operator through the view, which reports them continuously anyway.
   */
  app.put("/api/skills/config", async (c) => {
    const parsed = await parseBody(c, SkillsConfigPatchSchema);
    if (!parsed.ok) return parsed.res;
    const wasOn = effectivelyEnabledSkills();
    const synced = applySkillsConfig(parsed.data);
    if (synced.refused.length > 0) return c.json({ error: synced.refused.join("; ") }, 409);
    // Equipped: a skill switched from off to on.
    const nowOn = effectivelyEnabledSkills();
    if ([...nowOn].some((id) => !wasOn.has(id)) && achievementOperatorRequest(c)) {
      noteAchievementSignal({ type: "achieved", key: "equipped" });
    }
    return c.json(skillsView());
  });

    // --- Inspector: automated review of the PRs Mission Control opened ---
  // The effects of a committed Inspector write, shared with the trusted-folder routes.
  const inspectorSettingsSaved = (): void => {
    // The per-session chip bakes `mode` in when the summary is resolved, and the tick
    // that would otherwise re-resolve it only runs while the feature is ENABLED. Without
    // this, flipping live -> dry-run leaves every card claiming the last review was
    // posted publicly, and flipping enabled -> off freezes the chips in whatever mode
    // was in force, indefinitely. This chip's whole job is that distinction.
    registry.inspectorConfigChanged();
    // The rail dots and gear read Inspector enabled+mode off the live channel, so a write
    // that could move either has to push the new tuple (dropped downstream if unchanged).
    publishSettingsStatus(registry);
  };
  const applyInspectorSettings: SettingsOwners["inspector"] = patch => {
    refuseNewBroadAllowlistEntry(getInspectorConfig().repoAllowlist, patch.repoAllowlist);
    const next = setInspectorConfig(patch);
    inspectorSettingsSaved();
    return next;
  };
  app.get("/api/inspector/config", (c) => c.json(getInspectorConfig()));
  app.put("/api/inspector/config", async (c) => {
    const parsed = await parseBody(c, InspectorConfigPatchSchema);
    if (!parsed.ok) return parsed.res;
    if (parsed.data.localReview !== undefined && !featureEnabled(LOCAL_INSPECTOR_FLAG_ID)) {
      return c.json({ error: "This feature is disabled.", feature: LOCAL_INSPECTOR_FLAG_ID }, 404);
    }
    try { return c.json(applyInspectorSettings(parsed.data)); }
    catch (error) { return broadEntryAnswer(c, error); }
  });
  // The ledger. This is what makes dry-run legible: without somewhere to read what it
  // WOULD have said, a preview mode is indistinguishable from a broken one.
  //
  // Two readings of the same rows, because there are two questions. Without a parameter:
  // the 50 most recently REVIEWED, which is the Inspector settings panel's list - capped
  // because it is a display, and the registry's own copy is deliberately not.
  //
  // With `adoptedSince` (epoch ms): every pull request ADOPTED since then, newest
  // adoption first, uncapped. That is the ledger as a ship log, and it has to be a
  // separate reading rather than a bigger limit - review recency is not ship order, so
  // paging the default further back would still hand a caller a week whose order moves
  // whenever the Inspector re-reviews something, and a cap would truncate a busy week
  // against the Line's Shipped count, which is uncapped by construction (`prsOpenedSince`).
  // One route rather than two over the same table, for the reason `useShipping` records:
  // a second endpoint over one ledger is a second thing to keep honest.
  //
  // With `state=open`: every open row, uncapped, for Foreman's follow-through to find a pull
  // request the Inspector adopted under a session whose card no longer carries it. It does not
  // combine with `adoptedSince`, since the two orderings answer different questions.
  app.get("/api/inspector/prs", (c) => {
    const raw = c.req.query("adoptedSince");
    const state = c.req.query("state");
    const withStanding = (rows: InspectorInspection[]) => {
      const sessions = registry.liveSessions();
      const foreman = getForemanConfig();
      return rows.map((row) => ({
        ...row,
        codeRabbit: codeRabbitStanding(registry, row.key),
        stackStanding: row.stack ? safeStackStanding(row, sessions, foreman) : null,
      }));
    };
    if (state !== undefined) {
      const parsed = InspectorPrsStateSchema.safeParse(state);
      if (!parsed.success) return c.json({ error: "state must be open" }, 400);
      if (raw !== undefined) return c.json({ error: "state and adoptedSince do not combine" }, 400);
      return c.json(withStanding(loadOpenInspectorInspections()));
    }
    if (raw === undefined) return c.json(withStanding(loadInspectorInspections(50)));
    // Two guards, each doing work the other cannot.
    //
    // The SHAPE is matched as text before anything is coerced, because `Number()` is far too
    // willing here: it reads `""`, `"  "` and `"\n"` as 0, and 0 means "the entire ledger,
    // from the epoch" - the most expensive answer this route has, returned confidently for a
    // typo or for an unset variable a caller interpolated. Digits only, so what counts as a
    // timestamp has one definition rather than whatever the coercion happens to accept
    // ("1e3", "0x10", " 5 ", "-1"). The length cap bounds what gets parsed at all.
    //
    // The VALUE is then checked for exactness, which the shape cannot speak to: a 17-digit
    // run of digits is well formed and still lands past 2^53, where it silently stops being
    // the number the caller wrote.
    const since = /^\d{1,20}$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(since)) {
      return c.json({ error: "adoptedSince must be an epoch-ms timestamp" }, 400);
    }
    return c.json(loadInspectionsAdoptedSince(since));
  });
  /**
   * One pull request's findings, every one of them and in every status, with whether each
   * reached GitHub - for Foreman's relay and the dashboard's findings view, which have no
   * other way to read finding text: Foreman's worker never touches SQLite.
   *
   * The key is a query parameter rather than a path segment because it is `owner/repo#123`,
   * and its shape is checked before the ledger is asked, so a malformed key is a 400 rather
   * than a confident "no such pull request". Read-only.
   */
  app.get("/api/inspector/findings", (c) => {
    const prKey = c.req.query("pr");
    if (!prKey || !INSPECTOR_PR_KEY_PATTERN.test(prKey)) {
      return c.json({ error: "pr must be a pull request key like owner/repo#123" }, 400);
    }
    const pr = loadInspectorInspection(prKey);
    if (!pr) return c.json({ error: "no adopted pull request with that key" }, 404);
    const findings = orderInspectorFindings(loadInspectorComments(prKey));
    return c.json({ pr, findings } satisfies InspectorFindingsResponse);
  });
  /**
   * Close the findings the Inspector is carrying on one pull request.
   *
   * A finding that has genuinely been addressed could otherwise hold
   * `mergeBlock: findings` forever - see `resolveInspectorFindings` for the mechanism and
   * for what this pointedly does not loosen.
   *
   * Refuses a PR the ledger has never heard of rather than reporting a no-op success: the
   * caller supplied the key, so a miss is a mistyped or stale key, and "resolved 0
   * findings" reads as "there were none" for a pull request nobody is tracking at all.
   *
   * A CLOSED pull request is refused too, and separately, with a 409 rather than a 404: the
   * row exists and the caller is not confused about which pull request they mean, they are
   * asking to rewrite the record of one that has already landed. `resolveInspectorFindings`
   * enforces this as well - that is the real guard, since it also binds callers that never
   * come through here - but it can only answer 0, which is indistinguishable from "there
   * was nothing open". The status code is what makes the panel's error line say something
   * true when a pull request closes between its poll and the operator's click.
   */
  // Stacked pull requests: the operator's *Wait for a replacement* on a child whose parent
  // closed without merging. It only records the choice; the Inspector tick runs the
  // replacement-parent transition once the parent task opens a replacement in the same work
  // episode. Offered, and accepted, only while the child is open and that is its state.
  app.post("/api/inspector/stack/await-replacement", async (c) => {
    const parsed = await parseBody(c, StackAwaitReplacementSchema);
    if (!parsed.ok) return parsed.res;
    const pr = getInspectorPr(parsed.data.prKey);
    if (!pr?.stack) return c.json({ error: "no stacked pull request with that key" }, 404);
    if (parsed.data.wait) {
      const standing = safeStackStanding(pr, registry.liveSessions(), getForemanConfig());
      if (pr.state !== "open" || !standing?.actions.includes("await-replacement")) {
        return c.json({ error: "waiting for a replacement is offered only for an open child whose parent closed" }, 409);
      }
    }
    setStackAwaitReplacement(pr.key, parsed.data.wait ? Date.now() : null, Date.now());
    registry.refreshInspections();
    return c.json({ ok: true });
  });

  app.get("/api/inspector/review-allowance", (c) => {
    const prKey = c.req.query("pr");
    if (!prKey || !INSPECTOR_PR_KEY_PATTERN.test(prKey)) {
      return c.json({ error: "pr must be a pull request key like owner/repo#123" }, 400);
    }
    const allowance = inspectorReviewAllowance(prKey);
    return allowance ? c.json(allowance) : c.json({ error: "No adopted pull request with that key" }, 404);
  });

  app.post("/api/inspector/review-allowance", async (c) => {
    if (!trustedLoopbackJsonRequest(c) || sessionControlActor(c.req.raw) || sessionControlCallerRefusal(c)) {
      return c.json({ error: "Only the operator can grant additional Inspector reviews" }, 403);
    }
    const parsed = await parseBody(c, GrantInspectorReviewsSchema);
    if (!parsed.ok) return parsed.res;
    const result = await grantInspectorReviews(parsed.data);
    return result.ok
      ? c.json({ grant: result.grant, idempotent: result.idempotent })
      : c.json({ error: result.error }, result.status);
  });

  app.post("/api/inspector/resolve-findings", async (c) => {
    const parsed = await parseBody(c, ResolveFindingsSchema);
    if (!parsed.ok) return parsed.res;
    const pr = getInspectorPr(parsed.data.prKey);
    if (!pr) {
      return c.json({ error: "no adopted pull request with that key" }, 404);
    }
    if (pr.state !== "open") {
      return c.json(
        { error: "that pull request has closed - its findings are the record of what was said about it" },
        409,
      );
    }
    const resolved = resolveInspectorFindings(parsed.data.prKey, Date.now());
    // Clear the recorded block ONLY when it was the one this call just answered.
    //
    // `findings` is derived from the ledger we changed, so it is stale the moment this
    // returns - and `recordBlock` only rewrites the reason when the answer CHANGES, so
    // leaving it would keep publishing "the Inspector has open findings" about a pull
    // request that no longer has any. Null is the honest reading until the next sweep, and
    // it is what an adopted-but-unevaluated row already carries.
    //
    // Any OTHER reason has to survive untouched, which is the part that is easy to miss:
    // `mergeVerdict` reports only the FIRST failing gate, and several of them are checked
    // ahead of `findings`. A pull request that has been pushed to since its last review
    // reads `not-reviewed` while still carrying the previous head's open findings, so
    // resolving them there is a real edit to the ledger that does not make `not-reviewed`
    // any less true. Blanking it would replace an accurate reason with "nothing known" for
    // the ~90s until the next sweep re-derives it - self-healing, and still the panel
    // confidently reporting no known block on a pull request that is waiting for a review.
    if (resolved > 0 && pr.mergeBlock === "findings") {
      updateInspectorPr(parsed.data.prKey, { mergeBlock: null }, Date.now());
    }
    // The panels poll, but the per-session chip rides SSE off this same ledger, so the
    // count on the card would otherwise stay wrong until the Inspector's own 90s sweep.
    registry.refreshInspections();
    return c.json({ resolved } satisfies ResolveFindingsResult);
  });
  // What the Inspector will actually spawn with, resolved HERE rather than in the panel
  // for the reason `ForemanStatus.models` documents: the env layer is invisible to the
  // browser, so a panel showing `config || default` would confidently print a model a
  // `MISSION_INSPECTOR_MODEL` in the daemon's environment is overriding.
  app.get("/api/inspector/status", async (c) => {
    const execution = await liveInspectorExecution();
    const localReviewCapability = await resolveLocalInspectorCapability({
      execution,
      offeredAgyModelIds: modelCatalogs?.cachedModelIds("gemini"),
    });
    return c.json({ model: execution.model, runner: execution.runner, localReviewCapability } satisfies InspectorStatus);
  });

  // --- LLM: which provider does the app's own offline work, and on which model ---
  //
  // The runner is app-wide; the models here are the DAEMON's own background jobs. Foreman's
  // four roles and the Inspector's one keep their own routes and their own blobs, because
  // each is edited by the panel that owns that subsystem - a second writer would turn a
  // per-key merge into a lost update.
  const hiddenLlmJobs = () => LLM_JOB_IDS.filter((job) => {
    const flag = LLM_JOB_SPECS[job].previewFlag;
    return flag && !featureEnabled(flag);
  });
  const visibleLlmConfig = (config: ReturnType<typeof getLlmConfig>) => {
    const models = { ...config.models };
    const runners = { ...config.runners };
    const efforts = { ...config.efforts };
    for (const job of hiddenLlmJobs()) {
      delete models[job];
      delete runners[job];
      delete efforts[job];
    }
    return { ...config, models, runners, ...(config.efforts && { efforts }) };
  };
  const applyLlmSettings: SettingsOwners["llm"] = patch => {
    const previousRunner = getLlmConfig().runner;
    const config = visibleLlmConfig(setLlmConfig(patch));
    // Personas without a provider override follow this setting. Refresh their top-level SSE
    // projections in the same mutation so the editor never advertises a stale effective model.
    if (previousRunner !== config.runner) personas?.refreshExecution();
    // Notify in-process listeners (including automatic Inbox summary provenance/isolation checks)
    // when provider or transport config changes.
    registry.emitSettingsConfigChanged("llm");
    return config;
  };
  app.get("/api/llm/config", (c) => c.json(visibleLlmConfig(getLlmConfig())));
  app.put("/api/llm/config", async (c) => {
    const parsed = await parseBody(c, LlmConfigPatchSchema);
    if (!parsed.ok) return parsed.res;
    for (const job of hiddenLlmJobs()) {
      if (parsed.data.runners?.[job] !== undefined || parsed.data.models?.[job] !== undefined || parsed.data.efforts?.[job] !== undefined) {
        return c.json({ error: "This feature is disabled.", feature: LLM_JOB_SPECS[job].previewFlag }, 404);
      }
    }
    for (const job of LLM_JOB_IDS) {
      if (LLM_JOB_SPECS[job].fixedThinking && parsed.data.efforts?.[job]) {
        return c.json({ error: "Thinking is fixed for this job." }, 400);
      }
      if (LLM_JOB_SPECS[job].originalProviderOnly && parsed.data.runners?.[job]) {
        return c.json({ error: "This job always uses each conversation's verified original provider." }, 400);
      }
    }
    return c.json(applyLlmSettings(parsed.data));
  });
  // Resolved HERE rather than in the panel, for the reason `ForemanStatus.models` documents:
  // the env layer is invisible to the browser, so a panel showing `config || default` would
  // confidently print a model a `MISSION_GOAL_MODEL` in the daemon's environment is
  // overriding. The Foreman worker reads its runner off this route too - it is a separate
  // process and never touches the DB.
  app.get("/api/llm/status", async (c) => {
    await modelCatalogs?.ensureCodexCatalog();
    return c.json(llmStatus() satisfies LlmStatus);
  });

  // --- Shipping: YOLO mode, which merges the clean ones ---
  //
  // The ledger this panel reads is the Inspector's (`/api/inspector/prs` above), because
  // it is the same ledger: a PR's merge block lives on the row that says we opened it.
  // Only the config is separate, and it is separate because the grant is.
  const applyShippingSettings: SettingsOwners["shipping"] = patch => {
    const before = getShippingConfig();
    refuseNewBroadAllowlistEntry(before.repoAllowlist, patch.repoAllowlist);
    const next = setShippingConfig(patch);
    // The Stacked pull requests default decides which readiness stamps still stand, so a
    // dependent that would now wait for merge stops reading as ready at once.
    if (before.stacking !== next.stacking || before.maxStackDepth !== next.maxStackDepth) tasks.reconcileStackReadiness();
    // YOLO's armed state is an amber dot; a toggle here has to reach the rail and gear.
    publishSettingsStatus(registry);
    return next;
  };
  app.get("/api/shipping/config", (c) => c.json(getShippingConfig()));
  app.put("/api/shipping/config", async (c) => {
    const parsed = await parseBody(c, ShippingConfigPatchSchema);
    if (!parsed.ok) return parsed.res;
    try { return c.json(applyShippingSettings(parsed.data)); }
    catch (error) { return broadEntryAnswer(c, error); }
  });

  // --- Harnesses: dispatch-time defaults for launched sessions (localhost only) ---
  const applyHarnessesSettings: SettingsOwners["harnesses"] = patch => {
    const next = setHarnessesConfig(patch);
    // Announced like every sibling settings route publishes its own change. Without this the
    // settings panel learned of another tab's edit only on its next poll, and an already-open
    // dispatch modal - which reads these defaults once, when it opens - never learned at all
    // and went on naming a model that was no longer the default.
    registry.emitHarnessesConfigChanged();
    return next;
  };
  app.get("/api/harnesses/config", (c) => c.json(getHarnessesConfig()));
  // What each harness's own settings say about its advisor, so the panel can tell the
  // operator whether a dispatched session will consult one. Read-only and read fresh: the
  // operator edits those files outside Mission Control.
  app.get("/api/harnesses/advisor", (c) => {
    const view = Object.fromEntries(
      AGENT_TYPES.map((agent) => [agent, harnessFor(agent).advisorEnvironment?.() ?? null]),
    );
    return c.json(HarnessAdvisorEnvironmentsSchema.parse(view));
  });
  app.get("/api/harnesses/models", async (c) => {
    if (!modelCatalogs) return c.json({ error: "Harness model catalog service unavailable" }, 503);
    const query = HarnessModelCatalogQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ error: query.error.message }, 400);
    const result = await modelCatalogs.getCatalogs({ refresh: query.data.refresh === "1" });
    const parsed = HarnessModelCatalogsSchema.safeParse(result);
    if (!parsed.success) return c.json({ error: "Harness model catalog response was invalid" }, 500);
    return c.json(parsed.data);
  });
  app.put("/api/harnesses/config", async (c) => {
    const parsed = await parseBody(c, HarnessesConfigPatchSchema);
    if (!parsed.ok) return parsed.res;
    let next;
    try {
      next = applyHarnessesSettings(parsed.data);
    } catch (error) {
      // A pair only the merge can judge - a model landing on a row that inherits its agent.
      // A refusal the panel can print, not a 500.
      if (error instanceof HarnessesConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
    return c.json(next);
  });

  // --- Task sources: pulling work INTO the backlog from systems that already hold it ---
  //
  // Every route HERE files into the backlog and nothing else - these are the inbound half,
  // and they are periodic and unattended.
  //
  // The feature has exactly one outward write, and it is deliberately not among them:
  // `POST /api/tasks/:id/push`, with the task routes below, files one of OUR tasks as an
  // item upstream. It sits there rather than here because it acts on a TASK, and it fires
  // only on an explicit per-task operator action - never from the sweep loop, because it
  // publishes to a place other people are watching and deleting a row here does not take
  // it back.
  //
  // In neither direction does anything dispatch, provision, or type into a pane - see
  // `src/shared/task-source.ts`.

  /** The whole panel in one read: what is configured, how it is doing, what is on offer. */
  const taskSourcesView = async (): Promise<TaskSourcesView> => {
    const cfg = getTaskSourcesConfig();
    return {
      revision: appConfigRevision(APP_CONFIG_ENTRIES.taskSources),
      sources: cfg.sources,
      status: taskSourceStatuses(cfg.sources),
      sync: sourceSyncReviews(cfg.sources),
      // Derived from the ledger on every read, unlike `status`, which is process-local: a
      // sweep's outcome is re-established by sweeping again, while an owed write-back is a
      // fact that survived a restart, so its counts come from the table that survived with
      // it. One row per CONFIGURED source, never one per source the ledger still holds rows
      // for: a removed source's rows are discarded by the removal itself, and reporting a
      // queue against a source nobody has any more would be a count with no control beside
      // it.
      writeback: cfg.sources.map((s) => countWritebacks(s.id)),
      // Resolved on every read, never stored, so the editor's "Resolves to" hint follows the
      // checkout's remotes and gh default pin exactly as the next sweep will.
      repositories: await sourceRepositories(cfg.sources),
      kinds: taskSourceKinds(),
    };
  };

  const applyTaskSourceSettings = (patch: TaskSourcesConfigPatch) => {
    const before = getTaskSourcesConfig();
    const saved = setTaskSourcesConfig(patch);
    noteTaskSourceConfigChange(before.sources, saved.sources);
    publishSettingsStatus(registry);
    return saved;
  };
  app.get("/api/task-sources/config", async (c) => c.json(await taskSourcesView()));

  app.post("/api/task-sources/:id/sync/:taskId/resolve", async (c) => {
    const parsed = await parseBody(c, ResolveSourceSyncSchema);
    if (!parsed.ok) return parsed.res;
    const inst = taskSourceById(c.req.param("id"));
    if (!inst) return c.json({ error: "no such task source" }, 404);
    const result = await resolveSourceSync(inst, c.req.param("taskId"), parsed.data.version, parsed.data.choice, tasks);
    if (!result.ok) return c.json(result, 409);
    return c.json({ ok: true, view: await taskSourcesView() });
  });

  app.post("/api/task-sources/:id/sync/resolve",
    requireFeature(TASK_SOURCE_SYNC_REVIEW_FLAG_ID),
    bodyLimit({ maxSize: 128 * 1024, onError: (c) => c.json({ error: "Too many sync reviews in one request." }, 413) }),
    async (c) => {
      const parsed = await parseBody(c, ResolveSourceSyncBatchSchema);
      if (!parsed.ok) return parsed.res;
      const inst = taskSourceById(c.req.param("id"));
      if (!inst) return c.json({ error: "no such task source" }, 404);
      const { choice, reviews } = parsed.data;
      const results: SourceSyncResolution[] = [];
      // Resolve in order so dependency and task guards see each preceding acceptance.
      for (const { taskId, version } of reviews) {
        const result = await resolveSourceSync(inst, taskId, version, choice, tasks);
        results.push({ taskId, error: result.ok ? null : result.error ?? "This review could not be resolved." });
      }
      return c.json({ results });
    });

  /**
   * Replace the configured set.
   *
   * Each source's repo is resolved to a git root here so a typo cannot enter its config.
   * This intentionally uses the general resolver: a human may configure a checkout that
   * is valid even when it cannot be attributed to a main checkout. The sweep applies
   * `resolveTaskRepoRoot` before filing any task and reports that stricter refusal there.
   */
  app.put("/api/task-sources/config", async (c) => {
    const parsed = await parseBody(c, TaskSourcesUpdateSchema);
    if (!parsed.ok) return parsed.res;
    const staleSources = () => c.json({ error: "Task sources changed. Review the current settings and try again." }, 409);
    const { revision } = parsed.data;
    if (revision !== appConfigRevision(APP_CONFIG_ENTRIES.taskSources)) return staleSources();
    const before = getTaskSourcesConfig();
    const beforeById = new Map(before.sources.map((source) => [source.id, source]));
    const sources = [];
    for (const s of parsed.data.sources) {
      const repoRoot = await resolveRepoRoot(s.repoRoot);
      if (!repoRoot) {
        // A repository can disappear after this source was configured - most commonly when
        // its checkout is renamed. The whole-list PUT must still let an operator add another
        // source, repair one stale source while a sibling remains stale, or remove either one.
        // Carry only the exact stored (id, path) pair through unchanged. A new source or a
        // changed path still has to resolve, so this does not let a typo enter the config.
        const stored = beforeById.get(s.id);
        if (!stored || stored.repoRoot !== s.repoRoot) {
          return c.json({ error: `not a git repository: ${s.repoRoot}` }, 400);
        }
        sources.push(s);
        continue;
      }
      sources.push({ ...s, repoRoot });
    }
    if (revision !== appConfigRevision(APP_CONFIG_ENTRIES.taskSources)) {
      return staleSources();
    }
    try {
      applyTaskSourceSettings({ sources });
    } catch (error) {
      if (error instanceof TaskSourceWorkStreamError) {
        return c.json({ error: error.message }, error.status);
      }
      throw error;
    }
    for (const s of sources) await ensureGhDefaultRepository(s.repoRoot);
    return c.json(await taskSourcesView());
  });

  /**
   * Sweep now, and say what it filed.
   *
   * Runs whether or not the source is ENABLED: the switch governs the background loop,
   * and being able to sweep a source once by hand before turning it loose is the whole
   * way to find out what it would do.
   */
  app.post("/api/task-sources/:id/sweep", async (c) => {
    const inst = taskSourceById(c.req.param("id"));
    if (!inst) return c.json({ error: "no such task source" }, 404);
    const report = await sweepOnce(inst, tasks);
    // A hand sweep records or clears this source's `lastError`, which is exactly what the
    // red dot counts. The background loop pushes the same way via its `onSwept` hook.
    publishSettingsStatus(registry);
    return c.json(report);
  });

  // "Is this actually going to work?" - the question an empty sweep cannot answer.
  app.post("/api/task-sources/:id/preflight", async (c) => {
    const inst = taskSourceById(c.req.param("id"));
    if (!inst) return c.json({ error: "no such task source" }, 404);
    const problem = await preflightOnce(inst);
    return c.json({ ok: problem === null, problem });
  });

  // Forget what this source has filed, so it can file it again. The deliberate act that
  // answers "a task you deleted stays deleted" - and the only thing that undoes it.
  app.delete("/api/task-sources/:id/seen", (c) => {
    const id = c.req.param("id");
    if (!taskSourceById(id)) return c.json({ error: "no such task source" }, 404);
    return c.json({ forgotten: forgetTaskSourceSeen(id) });
  });

  /**
   * Put this source's stalled write-backs back in the queue.
   *
   * `includeUnknown` is the operator asserting they have gone and looked upstream, and it
   * is a separate flag rather than a wider default for the reason
   * `TaskSourceWritebackRetrySchema` gives: a `failed` row is proof that nothing was
   * written, while an `unknown` row may already have commented or closed. Retrying the
   * first costs nothing; retrying the second can duplicate a comment or re-close an item a
   * human deliberately reopened.
   *
   * Answers with the refreshed view, so the panel's counts move with the press rather than
   * on its next four-second poll - and with how many rows actually moved, which is the one
   * fact the view cannot state, since "nothing was retryable" and "everything was retried"
   * both leave `failed` at zero.
   */
  app.post("/api/task-sources/:id/writeback/retry", async (c) => {
    const id = c.req.param("id");
    if (!taskSourceById(id)) return c.json({ error: "no such task source" }, 404);
    const parsed = await parseBody(c, TaskSourceWritebackRetrySchema);
    if (!parsed.ok) return parsed.res;
    const retried = retryWritebacks(id, parsed.data.includeUnknown);
    // A queue that was failing may not be any more, and the gear's dot counts it.
    publishSettingsStatus(registry);
    // The view is NESTED rather than spread. `TaskSourcesView` has a `status` field, and the
    // browser's request helper stamps the HTTP status onto every reply under that same name -
    // so a spread would hand the panel `status: 200` where it expected the per-source health
    // array, and the source lookup would fail on a 200 response.
    return c.json({ retried, view: await taskSourcesView() });
  });

  /**
   * Discard this source's whole queue.
   *
   * The counterpart to "Forget seen items", and the way out for somebody who turned a
   * switch on by mistake: it drops what has not been written yet and the record of what
   * has, without touching the switches or the source. What it cannot do is take back a
   * comment that has already been posted - nothing here can - which is why the panel asks
   * before it calls this.
   */
  app.delete("/api/task-sources/:id/writeback", async (c) => {
    const id = c.req.param("id");
    if (!taskSourceById(id)) return c.json({ error: "no such task source" }, 404);
    const discarded = discardWritebacks(id);
    publishSettingsStatus(registry);
    // Nested, for the collision `retry` above explains.
    return c.json({ discarded, view: await taskSourcesView() });
  });

  // --- Pipelines: observing an external SDLC engine (localhost only) ---
  //
  // Detection, registration, observation consent, and guided installation remain separate
  // facts. Provider-owned commands are composed behind typed routes; the browser never sends
  // argv, and the watcher remains a reader of provider-owned files.
  //
  // The probe is the one subprocess in this neighbourhood, and it is cached behind a TTL
  // because the panel polls - `refresh=1` is the panel's own "Check again", which is an
  // operator asking on purpose.

  /** The whole panel in one read: what is consented to, what was detected, how it is doing. */
  const pipelinesView = async (force: boolean): Promise<PipelinesView> => ({
    config: getPipelinesConfig(),
    probes: await probeAllPipelineProviders({ force }),
    status: pipelineRepoStatuses(),
  });

  app.get("/api/pipelines/config", async (c) =>
    c.json(await pipelinesView(c.req.query("refresh") === "1")),
  );

  /**
   * Register a canonical repository through its provider. This changes provider state only;
   * observation consent remains the separate whole-config PUT below.
   */
  app.post("/api/pipelines/register", async (c) => {
    const parsed = await parseBody(c, PipelineRepoRegistrationSchema);
    if (!parsed.ok) return parsed.res;
    const repoRoot = await resolveRepoRoot(parsed.data.repoRoot);
    if (!repoRoot) return c.json({ error: `not a git repository: ${parsed.data.repoRoot}` }, 400);

    const registration = await registerPipelineRepo(parsed.data.provider, repoRoot);
    return c.json({
      registration,
      view: await pipelinesView(registration.ok),
    });
  });

  /** Verified local source checkouts eligible for this provider's interactive installer. */
  app.get("/api/pipelines/installers", async (c) => {
    const provider = c.req.query("provider") ?? "";
    if (!isPipelineProviderId(provider)) {
      return c.json({ error: "no such pipeline provider" }, 400);
    }
    try {
      return c.json(await pipelineInstallerCandidates(provider, await listRepos()));
    } catch (error) {
      return scanUnavailableAnswer(c, error);
    }
  });

  /**
   * Open the provider's upstream installer in a visible selected terminal.
   *
   * Workspace-catalog membership and every trust marker are checked in this request. Only provider,
   * checkout, and backend came from the browser; the provider owns argv/cwd/title and the
   * daemon owns the trusted hold-open shell wrapper.
   */
  app.post("/api/pipelines/install", async (c) => {
    const parsed = await parseBody(c, PipelineInstallerLaunchSchema);
    if (!parsed.ok) return parsed.res;
    const body = parsed.data;
    // `fresh`: the launch re-verifies the checkout against the catalog, and must not accept one
    // from a scan that predates a removal. The candidate list above is a picker and stays instant.
    let catalog: string[];
    try {
      catalog = await listRepos({ fresh: true });
    } catch (error) {
      return scanUnavailableAnswer(c, error);
    }
    const launch = await pipelineInstallerLaunch(body.provider, body.checkout, catalog);
    if (!launch.ok) {
      const answer: PipelineInstallerLaunchResult = {
        ok: false,
        provider: body.provider,
        checkout: body.checkout,
        outcome: "refused",
        label: "",
        detail: launch.error,
      };
      return c.json(answer, 409);
    }

    const installerArgv = [
      FIXED_OS_EXECUTABLES.env,
      ...Object.entries(launch.terminalEnv).map(([name, value]) => `${name}=${value}`),
      ...launch.argv,
    ];
    const hold =
      `${shellCommand(installerArgv)}\n` +
      `status=$?\n` +
      `printf '\\n[installer exited %s] press enter to close ' "$status"\n` +
      `read -r _\n`;
    const result = await terminalLauncher(body.backend, {
      name: launch.title,
      cwd: launch.cwd,
      argv: [process.env.SHELL || FIXED_OS_EXECUTABLES.sh, "-c", hold],
    });
    const answer: PipelineInstallerLaunchResult = {
      ok: result.ok,
      provider: body.provider,
      checkout: launch.candidate.checkout,
      outcome: result.ok ? "opened" : result.status === 504 ? "maybe-opening" : "refused",
      label: result.label,
      detail: result.ok
        ? "Installer terminal opened. Setup is not complete until Mission Control detects conduct-ts; finish the interactive installer there, then check again."
        : (result.error ?? `${result.label} could not open the installer terminal.`),
    };
    return result.ok ? c.json(answer) : c.json(answer, result.status as 404 | 409 | 502 | 504);
  });

  /**
   * The repositories being READ, for the Pipelines rail's group headings.
   *
   * Separate from the route above rather than a field on it, and the difference is what it
   * does NOT do: no probe, no subprocess, no consent config. The Runs page polls this while
   * its Pipelines tab is open, and answering it out of `/api/pipelines/config` would put an
   * engine spawn behind a rail that only needs to know whether a daemon is alive - on a
   * cadence, for as long as the tab is on screen.
   */
  app.get("/api/pipelines/repos", (c) => {
    const config = getPipelinesConfig();
    return c.json({
      repos: activePipelineRepoStatuses(config),
      launchRuntime: config.launchRuntime,
    });
  });

  /**
   * One run's gate evidence, read from the engine's files at request time.
   *
   * On demand rather than on the projection because the projection rides every reconnect
   * for every run on the fleet, and `test/pipeline-sse.test.ts` pins that budget with this
   * route named as the answer. The three parts of the run's identity are query parameters
   * because one of them is an absolute path: `repoRoot` cannot be a path segment without
   * being double-encoded at every call site.
   *
   * 404 for anything that names nothing - an unknown provider, a repository nobody
   * consented to, a slug with no worktree - because a surface draws all three as the same
   * stale link, and telling them apart would answer questions about the filesystem to
   * anything that can reach the loopback API.
   */
  app.get("/api/pipelines/run", async (c) => {
    const provider = c.req.query("provider") ?? "";
    const repoRoot = c.req.query("repoRoot") ?? "";
    const slug = c.req.query("slug") ?? "";
    if (!isPipelineProviderId(provider) || !repoRoot || !slug) {
      return c.json({ error: "no such pipeline run" }, 404);
    }
    const detail = await readPipelineRunDetail(provider, repoRoot, slug);
    return detail ? c.json(detail) : c.json({ error: "no such pipeline run" }, 404);
  });

  /**
   * Replace the consent config.
   *
   * Each repository is resolved to a git root here so a typo cannot enter it, using the
   * general resolver for the same reason the task-source route does: an operator may
   * legitimately consent to a checkout that cannot be attributed to a main checkout.
   *
   * The reconciliation after the write is not an optimization. Withdrawing consent has to
   * be felt at once - the rows go, the live catalog entries go, and a `pipeline_remove`
   * reaches every open dashboard - rather than up to one watch tick later, because an
   * operator who switches a repository off and keeps looking at the page is entitled to
   * see it happen.
   */
  const applyPipelineSettings: typeof setPipelinesConfig = config => {
    const saved = setPipelinesConfig(config);
    reconcilePipelineConsent(registry);
    publishSettingsStatus(registry);
    return saved;
  };
  const applyPipelineLaunchRuntime = (launchRuntime: PipelineLaunchRuntime): PipelineLaunchRuntime => {
    const current = getPipelinesConfig();
    if (current.launchRuntime === launchRuntime) return launchRuntime;
    const saved = applyPipelineSettings({ ...current, launchRuntime });
    settingsChanged("pipelines.launchRuntime");
    return saved.launchRuntime;
  };
  app.patch("/api/pipelines/config", async (c) => {
    const parsed = await parseBody(c, PipelineRuntimePatchSchema);
    if (!parsed.ok) return parsed.res;
    applyPipelineLaunchRuntime(parsed.data.launchRuntime);
    return c.json(await pipelinesView(false));
  });
  app.put("/api/pipelines/config", async (c) => {
    const parsed = await parseBody(c, PipelinesConfigPatchSchema);
    if (!parsed.ok) return parsed.res;
    const repos = [];
    // Resolution is what makes duplicates possible, so the duplicate check has to happen
    // after it. The schema rejects two entries naming the same path, but a symlink and its
    // target - or a repository root and a subdirectory of it - are two different paths that
    // land on one root. Left to `setPipelinesConfig`, that throws out of an unguarded
    // handler and the operator loses the edit behind a generic error instead of being told
    // which repository they listed twice.
    const seen = new Set<string>();
    for (const repo of parsed.data.repos) {
      const repoRoot = await resolveRepoRoot(repo.repoRoot);
      if (!repoRoot) return c.json({ error: `not a git repository: ${repo.repoRoot}` }, 400);
      const key = pipelineRepoKey(repo.provider, repoRoot);
      if (seen.has(key))
        return c.json({ error: `listed twice, as the same repository: ${repoRoot}` }, 400);
      seen.add(key);
      repos.push({ ...repo, repoRoot });
    }
    applyPipelineSettings({
      enabled: parsed.data.enabled,
      launchRuntime: parsed.data.launchRuntime ?? getPipelinesConfig().launchRuntime,
      foremanMechanicalTriage: parsed.data.foremanMechanicalTriage,
      repos,
    });
    return c.json(await pipelinesView(false));
  });

  /** Both independent operator grants required for Foreman to touch an external pipeline. */
  const pipelineForemanEnabled = (): boolean => {
    const pipeline = getPipelinesConfig();
    return getForemanConfig().enabled && pipeline.enabled && pipeline.foremanMechanicalTriage;
  };

  const pipelineForemanDisabled = (c: Context) =>
    c.json({ error: "Foreman pipeline triage is disabled" }, 403);

  /**
   * Ask the engine to do one thing: start, stop, pause, resume, park, unpark, grant.
   *
   * ONE route over a validated verb rather than one route per verb, which is a deviation
   * from this phase's own sketch and the better shape for the same reason every registry in
   * this daemon exists: the verbs are a shared tuple with an exhaustive `Record` behind them,
   * so seven handlers would be seven copies of this body differing only in a string - and the
   * eighth verb would be added to six of them. Phase 6's Foreman triage calls this one route
   * with a different verb, which is precisely the surface it was promised.
   *
   * ALWAYS 200 when the engine was reached, with `ok` inside. A refusal by conductor is the
   * ANSWER to "please pause this", not a failure of the request, and the surface has to draw
   * the engine's own words either way - the shape `POST /api/ensembles/preview` uses. The two
   * cases that do get a status are the ones with no engine answer to carry: a body that does
   * not parse, and a repository or run this daemon is not projecting.
   *
   * Consent is enforced inside `runPipelineAction`, not here, because the repository path
   * arrives in the body: without it this route would spawn an engine CLI with a working
   * directory of anywhere on the machine, for anything that can reach the loopback API.
   */
  app.post("/api/pipelines/action", async (c) => {
    const parsed = await parseBody(c, PipelineActionSchema);
    if (!parsed.ok) return parsed.res;
    const { provider, repoRoot, slug, action, step, reason, requestedBy } = parsed.data;
    if (requestedBy === "foreman") {
      if (!pipelineForemanEnabled()) return pipelineForemanDisabled(c);
      const run = registry
        .listPipelineRuns()
        .find(
          (candidate) =>
            candidate.provider === provider &&
            candidate.repoRoot === repoRoot &&
            candidate.slug === slug,
        );
      if (action !== "unpark" || run?.halt?.class !== "mechanical") {
        return c.json({ error: "Foreman may only unpark a current mechanical pipeline halt" }, 403);
      }
      if (!foremanEpisodeExists(pipelineEpisodeKey(run), pipelineHaltMarker(run))) {
        return c.json({ error: "Foreman must reserve the pipeline halt before acting" }, 409);
      }
    }
    const outcome = await runPipelineAction(registry, action, {
      provider,
      repoRoot,
      slug,
      step,
      reason,
    });
    if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
    return c.json(outcome.result satisfies PipelineActionResult);
  });

  /** Halt observations for the standalone Foreman worker, with no probe or subprocess. */
  app.get("/api/pipelines/foreman", (c) => {
    const enabled = pipelineForemanEnabled();
    const items = enabled
      ? registry
          .listPipelineRuns()
          .filter((run) => run.halt !== null)
          .map((run) => {
            const marker = pipelineHaltMarker(run);
            return {
              run,
              marker,
              handled: foremanEpisodeExists(pipelineEpisodeKey(run), marker),
            };
          })
      : [];
    return c.json({ enabled, items } satisfies PipelineForemanView);
  });

  /**
   * Persist a pipeline triage episode for Foreman, through the daemon's only-writer boundary.
   * A reservation re-derives its marker from the current projection so a worker cannot stamp
   * a stale observation and then act on a newer halt under its identity. A later outcome is
   * different: Unpark can refresh the projection and clear that halt before the worker writes
   * its result, so the existing durable reservation is the authority for finalizing it.
   */
  app.post("/api/pipelines/foreman-episode", async (c) => {
    const parsed = await parseBody(c, PipelineForemanEpisodeSchema);
    if (!parsed.ok) return parsed.res;
    if (!pipelineForemanEnabled()) return pipelineForemanDisabled(c);
    const { provider, repoRoot, slug, episode } = parsed.data;
    const run = registry
      .listPipelineRuns()
      .find(
        (candidate) =>
          candidate.provider === provider &&
          candidate.repoRoot === repoRoot &&
          candidate.slug === slug,
      );
    if (!run) return c.json({ error: "no such pipeline run" }, 404);
    const noteKey = pipelineEpisodeKey(run);
    if (episode.disposition !== "pending") {
      if (episode.classification !== "mechanical") {
        return c.json({ error: "Foreman may only finalize mechanical pipeline triage" }, 403);
      }
      if (!foremanEpisodeExists(noteKey, episode.marker)) {
        return c.json({ error: "Foreman must reserve the pipeline halt before finalizing it" }, 409);
      }
      recordForemanEpisode(pipelineEpisodeWrite(run, episode));
      return c.json({ ok: true });
    }
    if (!run.halt) return c.json({ error: "no such halted pipeline run" }, 404);
    if (run.halt.class !== "mechanical" || episode.classification !== "mechanical") {
      return c.json({ error: "Foreman may only reserve a mechanical pipeline halt" }, 403);
    }
    if (episode.marker !== pipelineHaltMarker(run)) {
      return c.json({ error: "the pipeline halt changed before Foreman could act" }, 409);
    }
    recordForemanEpisode(pipelineEpisodeWrite(run, episode));
    return c.json({ ok: true });
  });

  /**
   * Open a hosted terminal on the engine: its daemon console, or the reseal ceremony.
   *
   * A terminal rather than a verb because neither of these has an answer to parse. The
   * console ATTACHES for as long as somebody watches it, and reseal refuses to run at all
   * without a TTY - a guard conductor added so a build agent cannot re-seal the artifact it
   * was told not to touch, since its providers all feed their children through stdin.
   *
   * The daemon composes the argv from the verb and a validated body; nothing the browser
   * sends becomes a command line. That is the same rule `POST /api/sessions/:id/launch`
   * holds, and it is why this takes a console name and a path list rather than a command.
   *
   * The status echoes the launcher's, including its 504 - the backend that did not report
   * back. That one is not a refusal: the window may well have opened, so what travels is the
   * launcher's own "may still be opening" sentence, which the surface shows verbatim rather
   * than restating as a failure of its own.
   */
  app.post("/api/pipelines/console", async (c) => {
    const parsed = await parseBody(c, PipelineConsoleSchema);
    if (!parsed.ok) return parsed.res;
    const body = parsed.data;
    const launch = pipelineConsoleLaunch(body.console, {
      provider: body.provider,
      repoRoot: body.repoRoot,
      slug: body.slug,
      step: null,
      reason: body.reason,
      paths: body.paths,
      clearHalt: body.clearHalt,
    });
    if (!launch.ok) return c.json({ error: launch.error }, launch.status);
    // Held open after the command exits, and this is the difference between a console an
    // operator can use and one that vanishes. Neither verb prompts: `reseal` prints one line
    // and returns, and a `daemon connect` that cannot find a session prints why and exits 1.
    // On every backend here the window closes with the process, so the outcome of both -
    // including the refusal an operator most needs to read - would flash past unread.
    const hold =
      `${shellCommand(launch.argv)}\n` +
      `status=$?\n` +
      `printf '\\n[%s exited %s] press enter to close ' ${shellCommand([body.console])} "$status"\n` +
      `read -r _\n`;
    const result = await terminalLauncher(body.backend, {
      name: pipelineConsoleName(body.provider, body.console, body.slug),
      cwd: launch.cwd,
      argv: [process.env.SHELL || FIXED_OS_EXECUTABLES.sh, "-c", hold],
    });
    const answer: PipelineConsoleResult = {
      ok: result.ok,
      console: body.console,
      label: result.label,
      ...(result.error ? { error: result.error } : {}),
    };
    return result.ok ? c.json(answer) : c.json(answer, result.status as 404 | 409 | 502 | 504);
  });



  // --- Dashboard UI preferences (localhost only) ---
  //
  // Layout, keybindings, alert delivery, rich text. The daemon only stores these; nothing
  // server-side reads them. They are here because `localStorage` is per-ORIGIN and per
  // Electron profile, and a rename moved both out from under the operator - see
  // docs/plans/ui-settings-to-daemon/plan.md.
  // The GET carries `configured` alongside the config because an unset key parses to the
  // defaults, and the dashboard's one-time adoption of pre-rename `localStorage` MUST NOT
  // fire against a config the operator already has.
  app.get("/api/ui/config", (c) => c.json(uiConfigView()));
  app.put("/api/ui/name-prompt", async (c) => {
    const parsed = await parseBody(c, NamePromptAnswerSchema);
    if (!parsed.ok) return parsed.res;
    if (answerNamePrompt(parsed.data)) registry.emitSettingsConfigChanged("ui");
    // A late answer is already settled. Return the winning choice to the stale window.
    return c.json(uiConfigView());
  });
  // Skin invalidations and reconnects only need this scalar. Keep the separate voice revisions
  // and full config hydration on their existing read path.
  app.get("/api/ui/skin", (c) => c.json({ skin: getUiConfig(false).skin }));
  app.put("/api/ui/config", async (c) => {
    const parsed = await parseBody(c, UiConfigPatchSchema);
    if (!parsed.ok) return parsed.res;
    // `ui.voice` is behind its flag like the voice routes: with it off a write is refused, and
    // nothing in the patch is saved. `ui.voice.placements` follows the same rule for its preview flag.
    if (parsed.data.voice !== undefined) {
      const voiceDisabled = disabledFeatureResponse(c, VOICE_FLAG);
      if (voiceDisabled) return voiceDisabled;
    }
    if (parsed.data.voice?.placements !== undefined) {
      const placementDisabled = disabledFeatureResponse(c, VOICE_SURFACE_PLACEMENT_FLAG);
      if (placementDisabled) return placementDisabled;
    }
    if (parsed.data.inbox?.categories?.workflowRuns !== undefined) {
      if (operatorRefusal(c)) return c.json({ error: "Only the operator can change workflow visibility." }, 403);
      const disabled = disabledFeatureResponse(c, WORKFLOW_INBOX_CARDS_FLAG_ID);
      if (disabled) return disabled;
    }
    if (parsed.data.inbox?.workflowRuns !== undefined) {
      if (operatorRefusal(c)) return c.json({ error: "Only the operator can change workflow Inbox settings." }, 403);
      const disabled = disabledFeatureResponse(c, WORKFLOW_INBOX_CARDS_FLAG_ID);
      if (disabled) return disabled;
    }
    // `ui.inbox.writtenDetail` shapes future agents' Report guidance, so only the operator can
    // write it, and only while `focused-inbox` is enabled.
    if (parsed.data.inbox?.writtenDetail !== undefined) {
      if (operatorRefusal(c)) {
        return c.json({ error: "Only the operator can change Inbox written detail." }, 403);
      }
      if (!featureEnabled(FOCUSED_INBOX_FLAG_ID)) {
        return c.json({ error: "This feature is disabled.", feature: FOCUSED_INBOX_FLAG_ID }, 404);
      }
    }
    // `ui.inbox.automaticSummaries` governs whether eligible Reply text can be sent to the
    // verified original provider and incur usage, so only the operator can change it while
    // `focused-inbox` is enabled.
    if (parsed.data.inbox?.automaticSummaries !== undefined) {
      if (operatorRefusal(c)) {
        return c.json({ error: "Only the operator can change automatic Inbox summaries." }, 403);
      }
      if (!featureEnabled(FOCUSED_INBOX_FLAG_ID)) {
        return c.json({ error: "This feature is disabled.", feature: FOCUSED_INBOX_FLAG_ID }, 404);
      }
    }
    let nextPatch = parsed.data;
    if (parsed.data.voice !== undefined) {
      const { expectedVersion: voiceExpectedVersion, ...voicePatch } = parsed.data.voice;
      const currentVoice = getUiConfig().voice;
      const currentVersion = voiceIndicatorVersion(currentVoice);
      const versionMatches = voiceExpectedVersion !== undefined
        && voiceExpectedVersion.source === currentVersion.source
        && voiceExpectedVersion.revision === currentVersion.revision;
      if (voiceExpectedVersion !== undefined && !versionMatches) {
        return c.json(
          {
            error: "The voice selection changed before these preferences were saved.",
            ...uiConfigView(),
          },
          409,
        );
      }
      if (voicePatch.placements !== undefined) {
        if (voiceExpectedVersion === undefined) {
          return c.json(
            {
              error: "The voice selection changed before these placements were saved.",
              ...uiConfigView(),
            },
            409,
          );
        }
      } else if (voiceSurfacePlacementActive() && voicePatch.confirmation !== currentVoice.confirmation) {
        return c.json(
          {
            error: "Use PUT /api/voice/confirmation with a current revision to change legacy placement while independent voice placements are active.",
            ...uiConfigView(),
          },
          409,
        );
      }
      nextPatch = { ...parsed.data, voice: voicePatch };
    }
    setUiConfig(nextPatch);
    if (parsed.data.operatorName !== undefined || parsed.data.inbox !== undefined || parsed.data.alerts !== undefined) {
      registry.emitSettingsConfigChanged("ui");
    }
    return c.json(uiConfigView());
  });

  // --- Cost telemetry config (localhost only) ---
  //
  // The GET reports what is actually in `~/.claude/settings.json` alongside the stored
  // intent, because those genuinely diverge (a hand-edited file, an install from another
  // checkout) and a panel showing only the intent would be confidently wrong.
  app.get("/api/cost/config", (c) => c.json(costTelemetryStatus()));
  app.put("/api/cost/config", async (c) => {
    const parsed = await parseBody(c, CostConfigPatchSchema);
    if (!parsed.ok) return parsed.res;
    // 409 rather than 500: every way this fails is the user's settings file being
    // unwritable or unparseable - a state they can see and fix, not a daemon fault.
    try {
      setCostConfig(parsed.data);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
    }
    return c.json(costTelemetryStatus());
  });
  registerCostDashboardRoutes(app, costReader, setCostDashboardConfig);

  // --- General telemetry: collection, export destinations and queue health ---
  //
  // Deliberately NOT the same family as `/api/cost/*` above, and not the same family as the
  // inbound `/v1/metrics` receiver either. Those two are one feature: Claude Code exporting
  // its own cost metrics INTO Mission Control. This is the opposite direction - Mission
  // Control exporting its own domain facts OUT - and the two share no storage, no
  // configuration and no queue. Folding them together would put one switch on two unrelated
  // consents.
  //
  // Phase 2 adds the operations and the ingress the Settings panel drives. What is deliberately
  // NOT here: any route that returns a stored credential, a queued payload or an endpoint an
  // operator did not just send us. `telemetryStatus()` reports whether a secret exists; there
  // is no read path for its value, here or anywhere.
  //
  // The managed lock. While an organization manages this Mac, a person's settings writes and
  // the two destructive operations are refused here, at the route: the daemon's own apply
  // path calls `setTelemetryConfig` directly and is not a request. Test connection, Try again
  // and Re-check change no setting and stay available. Nothing outside these routes locks.
  //
  // Each of these routes first waits out any organization recheck in flight - the startup one
  // above all. Until it settles nobody knows whether this Mac is managed, and answering in
  // that window would render the panel editable and accept a write the lock exists to refuse.
  // The lock check and the write it guards run together inside `whileOrganizationSettled`,
  // in one synchronous step, so no recheck can begin between them.
  const managedRefusal = (): { error: string; managedBy: string } | null => {
    const organization = currentOrganization();
    return organization === null
      ? null
      : managedTelemetryRefusal(organization.entry.id, organization.entry.label);
  };
  app.get("/api/telemetry/config", async (c) => {
    await organizationSettled();
    return c.json(telemetryStatusResponse());
  });
  app.put("/api/telemetry/config", async (c) => {
    const parsed = await parseBody(c, TelemetryConfigPatchSchema);
    if (!parsed.ok) return parsed.res;
    const outcome = await whileOrganizationSettled(() => {
      const managed = managedRefusal();
      return managed ? { managed } : { applied: setTelemetryConfig(parsed.data) };
    });
    if ("managed" in outcome) return c.json(outcome.managed, 403);
    // Attribution, never authorization. Nothing below branches on it, and nothing anywhere in
    // the daemon reads it to decide whether this request is allowed: the headers say who the
    // app THINKS asked, and `basis` says how much that is worth.
    const context = resolveOperationContext(c.req.raw.headers);
    const applied = outcome.applied;
    // 409 rather than 500: every refusal here is a configuration the operator can see and
    // fix - an unencrypted remote endpoint carrying a credential, our own address, the
    // product audience that has no service behind it, or a revision that moved underneath.
    if (!applied.ok) {
      recordTelemetryControl({ action: "configure", profile: "all", outcome: "refused", context });
      return c.json({ error: applied.error, conflict: applied.conflict === true }, 409);
    }
    // Only a real change is recorded and republished. A duplicate save stores nothing, so
    // capturing a fact for it would report activity that did not happen, and pushing a frame
    // for it would wake every open dashboard over an unchanged tuple.
    if (applied.changed) {
      recordTelemetryControl({ action: "configure", profile: "all", outcome: "applied", context });
      publishSettingsStatus(registry);
    }
    return c.json(telemetryStatus());
  });

  // The three maintenance operations. Not settings - none of them has a stored value - so they
  // are one POST with a closed action vocabulary rather than three shapes of config write.
  app.post("/api/telemetry/operation", async (c) => {
    const parsed = await parseBody(c, TelemetryOperationRequestSchema);
    if (!parsed.ok) return parsed.res;
    // `retry` changes no setting - it clears a pause the daemon applied - so it stays open.
    const { action, profile } = parsed.data;
    const outcome = await whileOrganizationSettled(() => {
      const managed = action === "retry" ? null : managedRefusal();
      return managed ? { managed } : { result: runTelemetryOperation(action, profile) };
    });
    if ("managed" in outcome) return c.json(outcome.managed, 403);
    const context = resolveOperationContext(c.req.raw.headers);
    const result = outcome.result;
    recordTelemetryControl({
      action: parsed.data.action,
      profile: result.profile ?? "all",
      outcome: "applied",
      context,
    });
    // Every one of these moves the queue the settings tuple reports, so the tuple is
    // republished rather than left for the next thirty-second cycle to notice.
    publishSettingsStatus(registry);
    return c.json(result);
  });

  // Join or leave the managing organization's pilot on this Mac. The one telemetry write a
  // person on a managed Mac can make, because Settings there has no switches: 409 unless an
  // organization is active and its rollout is still `pilot`.
  app.post("/api/telemetry/organization/pilot", async (c) => {
    const parsed = await parseBody(c, TelemetryOrganizationPilotRequestSchema);
    if (!parsed.ok) return parsed.res;
    const result = await whileOrganizationSettled(() => setPilotEnrollment(parsed.data.enrolled));
    if (!result.ok) return c.json({ error: result.error }, result.status);
    if (result.changed) publishSettingsStatus(registry);
    return c.json(telemetryStatus());
  });

  app.post("/api/telemetry/organization/notice", async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const parsed = await parseBody(c, TelemetryOrganizationNoticeRequestSchema);
    if (!parsed.ok) return parsed.res;
    const result = await whileOrganizationSettled(() => acknowledgeOrganizationNotice());
    if (!result.ok) return c.json({ error: result.error }, result.status);
    if (result.changed) publishSettingsStatus(registry);
    return c.json({ acknowledged: true });
  });

  // Detect the managing organization again and apply what it finds - managed, unchanged, or
  // withdrawn - then answer the status the panel renders.
  app.post("/api/telemetry/organization/recheck", async (c) => {
    let outcome;
    try {
      outcome = await recheckOrganization();
    } catch (error) {
      // The store refused the write. The lock still holds - see `settledLock` - so this is
      // reported, and Re-check can simply be pressed again.
      publishSettingsStatus(registry);
      const detail = error instanceof Error ? error.message : String(error);
      return c.json({ error: `Could not update telemetry settings: ${detail}` }, 500);
    }
    if (outcome.kind === "refused") return c.json({ error: outcome.error }, 409);
    if (outcome.kind === "indeterminate") {
      return c.json(
        {
          error:
            "Could not read this Mac's device management enrollment just now, so nothing changed. Re-check again in a moment.",
        },
        503,
      );
    }
    publishSettingsStatus(registry);
    return c.json(telemetryStatus());
  });

  app.get("/api/telemetry/health", (c) => c.json(telemetryHealthResponse()));

  // The synthetic connection probe. Sends a real, empty OTLP request, then captures the
  // result through the ordinary durable path - so it answers "can I reach the endpoint?" now
  // and proves the whole pipeline on the next drain.
  app.post("/api/telemetry/probe", async (c) => {
    const parsed = await parseBody(c, TelemetryProbeRequestSchema);
    if (!parsed.ok) return parsed.res;
    return c.json(await runTelemetryProbe(parsed.data.profile));
  });

  // Run one projection and delivery cycle now instead of waiting for the cadence.
  //
  // Exists for the reference stack and for tests: a thirty-second wait between an action and
  // a panel is what makes an end-to-end check flaky, and an operator watching a first export
  // land should not have to guess whether it is queued or broken.
  //
  // Through `telemetryCycle`, which is SINGLE-FLIGHTED across the process, not through the
  // underlying `runTelemetryCycle`. A drain landing on the same tick as the thirty-second
  // cadence would otherwise start a second, independent delivery pass against the same
  // destination: per-batch leasing stops the two taking the same batch, but nothing would stop
  // two concurrent OTLP requests to one endpoint, which is precisely what
  // `maxInFlightPerDestination: 1` promises. A drain arriving mid-cycle joins the running one
  // and reports its real result.
  app.post("/api/telemetry/drain", async (c) => {
    const result = await telemetryCycle();
    // 500 on a failed cycle. An all-zero result is what both "nothing to do" and "it threw"
    // look like, so returning 200 for the second would tell an operator who pressed drain that
    // an empty queue was drained successfully.
    // The drain moved delivery state, so the tuple every open dashboard holds is stale.
    publishSettingsStatus(registry);
    return result.ok ? c.json(result) : c.json(result, 500);
  });

  /**
   * The typed browser ingress.
   *
   * The one way a fact the daemon cannot observe gets in, and the reason it is narrow: the
   * dashboard is a page, not a trusted subsystem. Only catalog entries declared browser-eligible
   * are admitted, only inside their own strict fact schema, only at a bounded rate, and only
   * with the attribution the request's operation context earns - never one the body claims.
   *
   * Always 200, even when every record was refused. The application action that produced the
   * record already succeeded, and a telemetry refusal surfacing as an HTTP error would turn a
   * fact nobody asked for into a failure somebody has to look at. The body says what happened
   * per record for the caller that does check.
   *
   * The exceptions are a body that is too big to be worth parsing and one that is not the
   * declared shape at all. Both are 4xx, because neither is a telemetry outcome - they are a
   * malformed request, and answering them with a cheerful 200 would make a client bug invisible.
   */
  app.post("/api/telemetry/ingress", async (c) => {
    // `parseBoundedBody`, not `parseBody`: the byte ceiling this endpoint publishes is MEASURED
    // off the stream rather than read off `Content-Length`. The header is caller-supplied, is
    // absent entirely on a chunked request, and can be understated, so a check against it
    // refuses only a caller who was going to behave anyway - which is the whole population this
    // limit does not exist for.
    const parsed = await parseBoundedBody(
      c,
      TelemetryIngressRequestSchema,
      TELEMETRY_INGRESS_LIMITS.maxRequestBytes,
    );
    if (!parsed.ok) return parsed.res;
    const context = resolveOperationContext(c.req.raw.headers);
    return c.json(admitBrowserTelemetry(parsed.data.records, context));
  });

  // --- Terminals: which terminal app each multiplexer's sessions are focused into ---
  //
  // Its own pair rather than a key on `/api/harnesses/config`, because that object is keyed
  // and merged per AGENT and this one is keyed and merged per MULTIPLEXER. Folding them
  // together would give one route two merge rules.
  app.get("/api/terminals/config", (c) => c.json(getTerminalsConfig()));
  app.put("/api/terminals/config", async (c) => {
    const parsed = await parseBody(c, TerminalsConfigPatchSchema);
    if (!parsed.ok) return parsed.res;
    return c.json(setTerminalsConfig(parsed.data));
  });

  // --- Database backups: how many full recovery points of each kind are kept ---
  //
  // Saving prunes at once, so a lowered count frees its copies on save.
  const databaseBackupsUnavailable = (c: Context) => c.json({
    error: "service_unavailable" as const,
    message: "Database backup service is unavailable",
  }, 503);
  // Recomputed on read, so a copy written or removed behind the daemon's back shows at once
  // and reaches every open dashboard through the same `storage_health` event.
  const storageUnavailable = (c: Context) => c.json({
    error: "service_unavailable" as const,
    message: "Storage health service is unavailable",
  }, 503);
  app.get("/api/storage", (c) => {
    if (!storageHealth) return storageUnavailable(c);
    const view: StorageView = { health: storageHealth.recompute(), config: getDatabaseBackupsConfig() };
    return c.json(view);
  });
  const saveBackupSettings = (patch: Parameters<typeof setDatabaseBackupsConfig>[0], expectRemove: string[]) => {
    if (!databaseBackups) throw new Error("Database backup service is unavailable");
    const saved = setDatabaseBackupsConfig(patch, databaseBackups, expectRemove);
    registry.emitStorageConfigChanged();
    return saved;
  };
  app.put("/api/storage/backups/config", async (c) => {
    if (!databaseBackups) return databaseBackupsUnavailable(c);
    const parsed = await parseBody(c, DatabaseBackupsSaveRequestSchema);
    if (!parsed.ok) return parsed.res;
    const { expectRemove, ...patch } = parsed.data;
    // No save deletes a copy its caller did not name. A request without `expectRemove` is taken
    // to expect no deletions: one that deletes nothing (an interval, a raised count) goes through
    // as before, and one that would delete copies is refused with the exact list, which the
    // caller confirms by sending it back. That refusal is the preview for any API caller.
    // The validated patch always parses, so what throws here is SQLite, as with a full disk, or
    // a list the copies no longer match.
    let saved;
    try {
      saved = saveBackupSettings(patch, expectRemove ?? []);
    } catch (error) {
      if (error instanceof StaleBackupPreviewError) {
        return c.json(expectRemove === undefined
          ? {
              error: "preview_required" as const,
              message: `Saving these limits deletes ${error.remove.length} ${error.remove.length === 1 ? "copy" : "copies"}. Nothing was saved or deleted; send them as expectRemove to confirm.`,
              remove: error.remove,
            }
          : { error: "stale_preview" as const, message: error.message, remove: error.remove }, 409);
      }
      return c.json({
        error: "save_failed" as const,
        message: error instanceof Error ? error.message : String(error),
      }, 500);
    }
    return c.json(saved);
  });

  app.get("/api/agent-environment", async (c) => {
    const view = await agentEnvironmentPresence();
    return c.json(view, view.variables === null ? 409 : 200);
  });
  app.put("/api/agent-environment", async (c) => {
    const parsed = await parseBody(c, AgentEnvironmentSaveSchema);
    if (!parsed.ok) return c.json({ error: "Enter up to 32 unique, non-reserved variable names." }, 400);
    const saved = saveAgentEnvironment(parsed.data.names, parsed.data.expectedRevision);
    if (!saved.ok) return c.json({ ...saved.selection, variables: null }, 409);
    const view = await agentEnvironmentPresence(saved.selection);
    return c.json(view, view.variables === null ? 409 : 200);
  });
  app.post("/api/whats-new/ack", async (c) => {
    const parsed = await parseBody(c, WhatsNewAckAllSchema);
    if (!parsed.ok) return parsed.res;
    const acknowledgedIds = acknowledgeCards(parsed.data.ids);
    if (!acknowledgedIds) return c.json({ error: "Card unavailable" }, 404);
    for (const id of acknowledgedIds) registry.emitWhatsNewSeen(id);
    return c.json({ ok: true, acknowledgedIds });
  });
  app.post("/api/whats-new/:id/ack", (c) => {
    const id = c.req.param("id");
    const acknowledgment = acknowledgeCard(id, getFeatureFlagsConfig());
    if (!acknowledgment) return c.json({ error: "Card unavailable" }, 404);
    registry.emitWhatsNewSeen(id);
    return c.json({ ok: true, ...acknowledgment });
  });

  app.get("/api/feature-flags", (c) => c.json({ config: getFeatureFlagsConfig() }));
  app.put("/api/feature-flags", async (c) => {
    const parsed = await parseBody(c, FeatureFlagIntentSchema);
    if (!parsed.ok) return parsed.res;
    try {
      const result = applyFeatureFlagIntent(parsed.data);
      if (!result.ok) return c.json({ error: result.error }, 400);
      return c.json({ config: result.config });
    } catch (error) {
      return c.json({ error: "save_failed", message: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  // Task shaping, behind its preview flag. See docs/task-shaping.md.
  registerShapingRoutes(app, { taskById: (id) => tasks.get(id) ?? tasks.getDurable(id) });
  // The setup skill's guidance tools, behind the guidance matching preview flag. See docs/task-shaping.md.
  registerGuidanceSetupRoutes(app, { registry, authed });

  // Voice addressing, behind its preview flag. See docs/voice.md.
  // An intent card is answered in a dashboard text box by the operator, never by voice.
  const voiceQuestion = (q: ReviewItem) => q.kind === "input" && (q.decisions?.length ?? 0) <= 1 && !isStoredIntentCard(q);
  const questionsForSession = (sessionId: string) => registry.reviewsFor(sessionId).filter(voiceQuestion);
  const commitVoiceAnswer = (answer: SpokenChoice) => {
    const review = registry.getReview(answer.reviewId);
    if (!featureEnabled(VOICE_FLAG) || review?.kind !== "input" || review.status !== "pending") return false;
    const response = answer.selections ? formatResponse(review.decisions!, answer.selections, decisionLead("input")) : answer.text;
    const resolution = ResolveReviewSchema.safeParse({ action: "answer", by: "human", response, selections: answer.selections });
    return resolution.success && resolveReview(review.id, resolution.data, "human").kind === "committed";
  };
  registerVoiceRoutes(app);
  registerSpeakerRoutes(app, registry);
  registerCallHoldRoutes(app);
  registerVoiceReplyRoutes(app, replies, {
    // A reply to a Reply is the operator's request, as the composer's Send is, so the agent's
    // answer is tracked like any other and can file as a fresh Reply.
    submit: pendingTurns
      ? (sessionId, text) => {
        const result = pendingTurns.submit(sessionId, text, true);
        if (result.ok && result.pendingTurn) retainTurnOperation(result.pendingTurn.id, { kind: "human", origin: "dashboard", basis: "declared" });
        return result;
      }
      : undefined,
    followUpTasks,
  });
  const voiceResumes = new Map<string, {
    active: Set<() => boolean>;
    result: Promise<Awaited<ReturnType<typeof hibernation.resume>> | null>;
  }>();
  function resumeForVoice(taskId: string, active: () => boolean) {
    const pending = voiceResumes.get(taskId);
    if (pending) {
      pending.active.add(active);
      return pending.result;
    }
    const waiters = new Set([active]);
    const result = (async () => {
      const record = registry.getTask(taskId)?.hibernation;
      if (record?.runtime === "sdk") await registry.waitForPendingEviction(record.sessionId);
      if (!featureEnabled(VOICE_FLAG) || ![...waiters].some(stillActive => stillActive())) return null;
      return hibernation.resume(taskId);
    })().finally(() => voiceResumes.delete(taskId));
    voiceResumes.set(taskId, { active: waiters, result });
    return result;
  }
  registry.voiceRouter = registerVoiceUtteranceRoutes(app, {
    available(sessionId) {
      const session = registry.getSession(sessionId);
      return !!session && session.state !== "exited";
    },
    openQuestions: sessionId => reviews.openAsks(sessionId).length,
    async deliver(target, text, utteranceId, command, active, onQueued) {
      if (target.state === "not-running") return "not-running";
      let sessionId = target.sessionId;
      if (target.state === "hibernated") {
        if (command === "stop" || !target.taskId) return "not-running";
        if (!active?.()) return { outcome: "failed", detail: "Voice delivery cancelled." };
        const resumed = await resumeForVoice(target.taskId, active);
        if (!resumed || !active() || !featureEnabled(VOICE_FLAG)) return { outcome: "failed", detail: "Voice delivery cancelled." };
        if (!resumed.ok) return { outcome: "failed", detail: resumed.error };
        sessionId = resumed.task.sessionId;
      }
      const session = sessionId && registry.getSession(sessionId);
      if (!session || session.state === "exited" || session.state === "stopping") return "not-running";
      if (command === "stop") {
        const unsupported = interruptUnsupportedWhy(session.agent, session.runtime);
        if (unsupported) return { outcome: "failed", detail: unsupported };
        const result = await interruptSession(session, sdkSessions, pendingTurns, panes, pauses);
        return result.ok ? "sent" : { outcome: "failed", detail: result.error || "Interrupt refused." };
      }
      if (!pendingTurns) return { outcome: "failed", detail: "Pending turns are unavailable." };
      const result = pendingTurns.submitSpoken(session.id, text, utteranceId, onQueued);
      const turn = result.pendingTurn;
      if (!turn) return { outcome: "failed", detail: result.error || "Queue refused the message." };
      reviews.tryFileForQueuedSpeech(session.id);
      const held = registry.hasPendingReviewCall(session.id);
      return { outcome: held ? "held" : "queued", turnId: turn.id };
    },
  }, (card) => registry.emitVoiceCard(card), voiceDecider, {
    inbox: {
      forms: () => registry.pendingReviews().filter(q => q.kind === "plan-decisions"),
      formsEnabled: () => getVoiceConfig().planFormsByVoice,
      emit: event => registry.emitQuestionEvent(event),
      markReadTarget: (target, open) => {
        const key = target.kind === "resident" ? target.key : target.sessionId && sessionAuthorKey(target.sessionId);
        // A task keeps its call sign when redispatched under a new session author.
        const sameTask = (taskId: string | null) => target.kind === "session" && target.taskId !== null && target.taskId === taskId;
        const focused = featureEnabled(FOCUSED_INBOX_FLAG_ID);
        const visibleOpenReports = (authorKey: string) => {
          const all = reports ? reports.openReportsBy(authorKey).filter(reportToRead) : [];
          return focused && reports ? reports.filterVisibleInInbox(all) : all;
        };
        if (open?.kind === "reply") {
          const reply = replies?.get(open.id);
          return reply && replies?.isListedVisible(reply) && (reply.author.key === key || sameTask(reply.taskId)) ? open : undefined;
        }
        if (open) {
          const report = reports?.get(open.id);
          if (!report || !reportToRead(report)) return undefined;
          return report.author.key === key || sameTask(report.taskId) ? open : undefined;
        }
        if (!key) return undefined;
        // The agent's only unread item, counting its listed Replies with its visible reports.
        // A paired Report + Reply still has two distinct unread sources (so singular voice
        // commands never implicitly clear both without opening the card).
        const openReports = visibleOpenReports(key);
        const report = resolveMarkReadTarget(key, openReports, null);
        const listed = replies?.listedFor(key) ?? [];
        if (openReports.length + listed.length !== 1) return undefined;
        return report ? { kind: "report", id: report.id } : { kind: "reply", id: listed[0]!.id };
      },
      unreadKind: target => {
        const key = target.kind === "resident" ? target.key : target.sessionId && sessionAuthorKey(target.sessionId);
        if (!key) return undefined;
        const openReports = reports ? reports.openReportsBy(key).filter(reportToRead) : [];
        const visibleReports = featureEnabled(FOCUSED_INBOX_FLAG_ID) && reports
          ? reports.filterVisibleInInbox(openReports)
          : openReports;
        if (visibleReports.length > 0) return "report";
        return replies?.listedFor(key).length ? "reply" : undefined;
      },
      markUndrawnRead: async read => read.kind === "reply"
        ? (await app.request(`/api/voice/replies/${encodeURIComponent(read.id)}/read`, { method: "POST", headers: { host: "localhost" } })).ok
        : (await markReportRead(read.id, path => app.request(path, { method: "POST", headers: { host: "localhost" } }))).ok,
    },
    pending: () => registry.pendingReviews().filter(voiceQuestion),
    forSession: questionsForSession,
    publish: (reviewId, answer) => registry.emitQuestionEvent({ type: "voice_answer", reviewId, answer }),
    removeCompanion: id => registry.emitQuestionEvent({ type: "voice_card_remove", id }),
    open: (windowId, review) => registry.emitQuestionEvent({ type: "voice_open_question", windowId, sessionId: review.sessionId, reviewId: review.id }),
    dictate: (windowId, target, text, capture, interim) => registry.emitQuestionEvent({ type: "voice_dictation", windowId, target, text, capture, interim }),
    requestForm: (windowId, reference, channel) => registry.emitVoiceFormRequest(windowId, reference, channel),
    probeDictation: (windowId, sequence) => registry.emitQuestionEvent({ type: "voice_dictation_probe", windowId, sequence }),
    confirmFocus: (windowId, sequence) => registry.emitQuestionEvent({ type: "voice_confirm_focus", windowId, sequence }),
    focusSession: event => registry.emitQuestionEvent(event),
    openInbox: event => registry.emitQuestionEvent(event),
    async resolve(answer) {
      return commitVoiceAnswer(answer);
    },
  }, (taskId) => isVoicePracticeTask(registry.getTask(taskId)));
  voiceStateStore.connectConversation({
    questions: {
      forSession: questionsForSession,
      commit: commitVoiceAnswer,
      privateAnnouncements: () => getVoiceConfig().spokenReplies.privateAnnouncements,
    },
    registry,
    operatorName: () => getUiConfig(false).operatorName,
    retract: () => registry.voiceRouter?.enterConversation(),
    submit(turn, queued) {
      const session = turn.sessionId && registry.getSession(turn.sessionId);
      if (!session || !pendingTurns || registry.operatorReplyIdentity(session.id) !== turn.identity) return "failed";
      const result = pendingTurns.submitSpoken(session.id, turn.utterance.text, turn.utterance.id, id => {
        queued(id);
        registry.voiceRouter?.trackConversation(session, turn.utterance, id);
      }, "conversation");
      if (!result.pendingTurn) return "failed";
      // Only the outbox knows whether this busy turn can steer or must wait.
      return "accepted";
    },
  });

  // Settings > Storage's own limits. Saving never deletes anything: the limits warn, and the
  // idle-cache budget only chooses what a cleanup preview offers.
  const saveStorageLimits: NonNullable<SettingsOwners["storageLimits"]> = patch => {
    const limits = setStorageLimitsConfig(patch);
    // The aggregate publishes the new limits and any warning they start or end.
    storageHealth?.recompute();
    return limits;
  };
  app.put("/api/storage/limits", async (c) => {
    if (!storageHealth) return storageUnavailable(c);
    const parsed = await parseBody(c, StorageLimitsConfigPatchSchema);
    if (!parsed.ok) return parsed.res;
    let limits;
    try {
      limits = saveStorageLimits(parsed.data);
    } catch (error) {
      return c.json({
        error: "save_failed" as const,
        message: error instanceof Error ? error.message : String(error),
      }, 500);
    }
    return c.json({ limits });
  });

  // Measure now. The walk runs in the background and can take minutes; the answer is the state
  // it started, and the finished measurement arrives through `storage_health`.
  const settingsChanged = (key: string) => {
    const domain = settingsRefreshDomain(key);
    if (domain) registry.emitSettingsConfigChanged(domain);
  };
  const getTypedSettings = typedSettings({
    advisorModelIds: agent => modelCatalogs?.cachedModelIds(agent) ?? [],
    worktreePoolRoots: () => worktreeOperations?.manager?.store.pools().map(pool => pool.gitCommonDirectory) ?? [],
    workflows: applyWorkflowPreferences,
    harnesses: patch => {
      try { return applyHarnessesSettings(patch); }
      catch (error) {
        if (error instanceof HarnessesConfigError) throw new InvalidSettingValue();
        throw error;
      }
    },
    foreman: applyForemanSettings,
    inspector: applyInspectorSettings,
    llm: applyLlmSettings,
    shipping: applyShippingSettings,
    cost: setCostConfig,
    costDashboard: setCostDashboardConfig,
    skills: patch => {
      const result = applySkillsConfig(patch);
      if (result.refused.length) throw new InvalidSettingValue();
      return result.config;
    },
    worktrees: worktreeOperations ? patch => worktreeOperations.setLimits(patch) : undefined,
    storageLimits: storageHealth ? saveStorageLimits : undefined,
    backups: databaseBackups ? patch => {
      try { return saveBackupSettings(patch, []); }
      catch (error) {
        if (error instanceof StaleBackupPreviewError) throw new InvalidSettingValue();
        throw error;
      }
    } : undefined,
  }, settingsChanged);
  const specialized = specializedSettings({
    away: applyAwayPreferences,
    repoIndex: patch => {
      if (repositoryIndexEnvironmentOverride()) throw new InvalidSettingValue();
      try { return applyRepoIndexSettings(patch); }
      catch (error) {
        if (error instanceof RepoIndexConfigError) throw new InvalidSettingValue();
        throw error;
      }
    },
  }, settingsChanged);
  const workflowDefaults = workflowDefaultSettings(workflowManager, applyWorkflowPreferences, settingsChanged);
  const pipelineRuntime = pipelineRuntimeSetting(applyPipelineLaunchRuntime);
  registerSessionSettingsRoutes(app, registry, authorizeSessionSettings, caller => [
    ...getTypedSettings(), ...specialized, ...workflowDefaults, pipelineRuntime,
    ...taskSourceSettings({ read: getTaskSourcesConfig, apply: applyTaskSourceSettings, changed: settingsChanged }),
    ...(residents ? residentLoopSettings(residents, registry, caller) : []),
    ...(residents ? residentRemoteControlSettings() : []),
  ]);

  app.get("/api/storage/reconciles", (c) => {
    if (!storageUsage) return storageUnavailable(c);
    return c.json({ reconciles: storageUsage.listReconciles() });
  });

  app.post("/api/storage/usage/measure", (c) => {
    if (!storageUsage || !storageHealth) return storageUnavailable(c);
    void storageUsage.measure();
    void storageUsage.checkVolume(false);
    return c.json({ usage: storageUsage.usage() }, 202);
  });

  // What the idle-cache budget would remove right now. On demand rather than in the aggregate,
  // because it observes every native slot through Git.
  app.get("/api/storage/pool-caches", async (c) => {
    if (!storageUsage || !worktreeOperations) {
      return c.json({
        error: "worktrees_unavailable",
        message: "Native worktree pools are unavailable",
      } satisfies IdleCachePlanUnavailable, 503);
    }
    const limits = getStorageLimitsConfig();
    try {
      const status = await worktreeOperations.manager.status();
      return c.json(planIdleCache({
        status,
        slotBytes: (path) => storageUsage.slotBytes(path),
        sizesMeasuredAt: storageUsage.oldestIdleMeasurement(status),
        budgetBytes: limits.poolIdleBudgetBytes,
        keepWarm: limits.poolKeepWarm,
        now: Date.now(),
      }));
    } catch (error) {
      return c.json({
        error: "worktrees_unavailable",
        message: error instanceof Error ? error.message : String(error),
      } satisfies IdleCachePlanUnavailable, 503);
    }
  });

  // Back up now: a `manual` copy through the same single-flight capture as the hourly one.
  // It is never refused by the scheduled backoff; the service records its outcome either way.
  app.post("/api/storage/backups", async (c) => {
    if (!databaseBackups) return databaseBackupsUnavailable(c);
    try {
      const { kind, filename, createdAt } = await databaseBackups.captureManual();
      return c.json({ kind, filename, createdAt }, 201);
    } catch (error) {
      return c.json({
        error: "backup_failed" as const,
        message: error instanceof Error ? error.message : String(error),
      }, 500);
    }
  });

  // --- Environment checks: what the MACHINE says about the tooling a dispatch inherits ---
  //
  // Always 200, carrying its own result - the shape `POST /api/ensembles/preview` uses: "your
  // machine has a problem" is the ANSWER to this question, not a failure of the request, and a
  // non-2xx here would make the dispatch form's optional fetch drop a finding it asked for.
  //
  // Computed per request rather than at boot; see `environmentCheckViews` for why an operator
  // who fixes what a warning names must not have to restart the daemon to stop seeing it.
  app.get("/api/environment/checks", async (c) =>
    c.json({
      checks: await (setupDeps
        ? setupDeps.environmentChecks(setupDeps.environment)
        : environmentCheckViews()),
    } satisfies EnvironmentChecksView));

  // Uncached. Re-checking reflects installs and sign-ins without restarting, while every
  // remedy remains inert data for the browser to link or copy. The one write during this read
  // only retires acknowledgements for rows the fresh result proved repaired or removed.
  //
  // A read that arrives while a round is still probing joins that round instead of starting a
  // second one. A round starts about a dozen version and sign-in probes, and a dashboard load
  // followed by a reload, a second tab, or a Re-check mid-round would otherwise run two side by
  // side. Each response still gets its own snapshot token, and a read after the round settles
  // probes again.
  app.get("/api/setup/checks", async (c) => {
    const activeDeps = setupDeps ?? defaultSetupDeps();
    const flagsKey = setupReadingFlags(activeDeps.flagEnabled ?? featureEnabled) ?? "";
    let round = setupRound && setupRound.flagsKey === flagsKey ? setupRound : null;
    if (!round) {
      const started: { flagsKey: string; promise: Promise<SetupChecksView> } = {
        flagsKey,
        promise: setupChecksView(activeDeps).finally(() => {
          if (setupRound === started) setupRound = null;
          // A Copilot paused because no harness could run it checks again once Setup has looked.
          deps.copilot?.harnessesChecked();
        }),
      };
      setupRound = started;
      round = started;
    }
    return c.json(setupSnapshots.issue(await round.promise));
  });

  // Pi's independently launched CLI asks the serving daemon which runtime owns our bridge.
  app.get("/api/integrations/runtime", (c) => c.json(currentOwnedRuntime()));
  // The same resource path as the read, so dismissal adds no second setup read or endpoint.
  // The browser sends the required broken row ids from the snapshot it is dismissing; argv,
  // probes, and any install behavior remain completely outside this write.
  app.put("/api/setup/checks", async (c) => {
    const parsed = await parseBody(c, SetupBannerDismissRequestSchema);
    if (!parsed.ok) return parsed.res;
    if (!setupSnapshots.consume(parsed.data.snapshotToken, parsed.data.acknowledged)) {
      return c.json({ error: "Setup checks changed. Re-check before dismissing." }, 409);
    }
    const deps = setupDeps ?? defaultSetupDeps();
    deps.writeBannerDismissal(acknowledgeSetupRows(
      deps.readBannerDismissal(),
      parsed.data.acknowledged,
    ));
    return c.json({ ok: true });
  });

  /**
   * Open one catalog-owned remedy in a visible terminal. The request carries identity and a
   * terminal selection only; argv, cwd, environment, title, and shell text stay daemon-owned.
   */
  app.post("/api/setup/install", async (c) => {
    const parsed = await parseBody(c, SetupInstallerLaunchSchema);
    if (!parsed.ok) return parsed.res;
    if (parsed.data.id === "pi-integration") {
      // JSON requires a CORS preflight. No cross-origin CORS permission is granted;
      // validate Origin too, while allowing the dashboard's loopback Vite proxy.
      if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
      const result = await (setupInstallDeps?.installPiExtension ?? installPiExtensionFromSetup)();
      return c.json({ ...result, id: "pi-integration" }, result.ok ? 200 : result.status);
    }
    let result: Awaited<ReturnType<typeof executeSetupInstall>>;
    try {
      result = await executeSetupInstall(parsed.data, {
        catalog: setupInstallDeps?.catalog ?? DEFAULT_SETUP_INSTALL_CATALOG,
        // `homedir()` reads this process's HOME, the same effective home the daemon's own
        // probes run under, so a sign-in pinned to it stores credentials where they are read.
        homeDir: setupInstallDeps?.homeDir ?? homedir(),
        // `fresh`: this picks the one verified installer checkout and launches it, so it acts on
        // the catalog rather than offering it.
        listRepoRoots: setupInstallDeps?.listRepoRoots ?? (() => listRepos({ fresh: true })),
        listProviderInstallers:
          setupInstallDeps?.listProviderInstallers ?? pipelineInstallerCandidates,
        prepareProviderInstaller:
          setupInstallDeps?.prepareProviderInstaller ?? pipelineInstallerLaunch,
        resolveExecutable:
          setupInstallDeps?.resolveExecutable ?? (async (id) => (await locateExecutable(id))?.path ?? null),
        ...(setupInstallDeps?.conductorIntegration
          ? { conductorIntegration: setupInstallDeps.conductorIntegration }
          : {}),
        ...(setupInstallDeps?.flagEnabled ? { flagEnabled: setupInstallDeps.flagEnabled } : {}),
        launchTerminal: terminalLauncher,
      });
    } catch (error) {
      return scanUnavailableAnswer(c, error);
    }
    return c.json(result.body, result.status as ContentfulStatusCode);
  });

  /**
   * Start one local background service a Setup row offered to start.
   *
   * Separate from `/api/setup/install` because it is a different act. That route opens a
   * command in a terminal and can only report that the window opened; this one runs the
   * daemon's own start and reports whether the service is answering, so the browser can
   * re-check immediately rather than telling the operator to watch a window.
   */
  app.post("/api/setup/service", async (c) => {
    const parsed = await parseBody(c, SetupServiceStartSchema);
    if (!parsed.ok) return parsed.res;
    const result = await startSetupService(parsed.data.service);
    return c.json(result.body, result.status as ContentfulStatusCode);
  });

  // --- dispatch: launch/queue agents (localhost only) ---
  /**
   * File one task from a dispatch input, through every check the dispatch form meets: the
   * repositories, the creation policy, the Workflow and plan-skill blocks, and `create`'s own
   * refusals. The one path a route takes to file a task, so a report session or a retried chat
   * cannot become a task the form would have refused.
   */
  /**
   * `create` and `alongside` in one transaction. A rollback (a throw from `create` after it
   * published the task, from `alongside`, or a failed COMMIT) leaves no registry entry: every
   * task that appeared in the registry during the attempt and has no durable row is removed,
   * which also tells every window it is gone. Found by comparison rather than from `create`'s
   * return, so a throw inside `create` (a `task_upsert` listener, say) is cleaned up too. The
   * attempt is synchronous, so nothing else can add a task meanwhile. The task is a backlog task,
   * so nothing was launched.
   */
  function createWithin(create: () => Task, alongside: (task: Task) => void): Task {
    const before = new Set(registry.listTasks().map((task) => task.id));
    try {
      return inTransaction(() => {
        const created = create();
        alongside(created);
        return created;
      });
    } catch (error) {
      for (const task of registry.listTasks()) {
        if (!before.has(task.id) && !getDurableTaskRow(task.id)) registry.removeTask(task.id);
      }
      throw error;
    }
  }

  type DispatchRefusal = { ok: false; status: 400 | 404 | 409 | 503; body: Record<string, unknown> };
  type CheckedDispatch = {
    ok: true;
    repoRoot: string;
    extraRepoRoots: string[];
    agent: AgentType;
    creationPolicy: ReturnType<typeof tasks.prepareCreationPolicy>;
  };

  /**
   * Every check a dispatch meets before a task exists, in the order the dispatch form meets
   * them. `createTaskFromDispatch` runs it and then files the task; `mctl run --dry-run` runs it
   * alone, so a preview and a real run can never disagree about what is refused.
   */
  async function checkDispatch(
    data: TypeOf<typeof DispatchSchema>,
    operatorRequest = true,
  ): Promise<CheckedDispatch | DispatchRefusal> {
    const prepared = await prepareTaskRepositories({
      primary: data.repoRoot,
      extras: data.extraRepoRoots,
      kind: data.kind,
      agent: data.agent,
      shortNameSelectors: "none",
    });
    if (!prepared.ok) return { ok: false, status: prepared.status, body: { error: prepared.error } };
    const { repoRoot, extraRepoRoots, agent } = prepared;
    let creationPolicy;
    try {
      creationPolicy = tasks.prepareCreationPolicy(data);
    } catch (error) {
      if (error instanceof PlanStoreError) return { ok: false, status: 409, body: { error: error.message } };
      throw error;
    }
    const { workflowId, grillFirst } = creationPolicy;
    if (capabilitiesFor(agent).interactiveDispatchOnly) {
      if (data.runtime !== undefined && data.runtime !== "sdk") {
        return { ok: false, status: 400, body: { error: "Factory Droid only supports the Agent SDK runtime." } };
      }
      const refused = dispatchHarnessUnavailable(agent, operatorRequest && plainInteractiveDispatch({
        kind: data.kind, repoRoot, extraCount: extraRepoRoots.length,
        requiresLaunchOptions: Boolean(data.backlog || data.dependencies.length || data.planInputs.length ||
          data.personaId || workflowId || grillFirst || featureEnabled(EDITABLE_INTENT_FLAG_ID)),
      }));
      if (refused) return { ok: false, status: 400, body: { error: refused } };
    }
    // Resolved HERE rather than left to `TaskManager.create`, because the checks below
    // - the multi-repo capability, the Workflow dispatch block, and the plan-skill block -
    // are all questions about the harness this task will actually get, and an omitted agent
    // is exactly the case where that is the kind's answer rather than Claude. Passed on
    // explicitly, so the route and the task agree by construction rather than by both
    // running the same resolution and hoping the config did not move between them.
    if (workflowId) {
      const manager = workflowManager();
      if (!manager) return { ok: false, status: 503, body: { error: "Workflow manager unavailable" } };
      const blocked = data.backlog
        ? manager.workflowSelectionBlock(workflowId)
        : manager.dispatchWorkflowBlock(workflowId, agent, repoRoot);
      if (blocked) return { ok: false, status: 409, body: workflowLaunchRefusal(blocked) };
    }
    // A plan task's intent invokes the planning skills instead of restating them, so a
    // dispatch that could not invoke them is refused before the task exists - the operator
    // reads the reason on the form they are still standing in, and there is no card to clean
    // up. Only when it would DISPATCH: backlogging is not dispatching, the toggle can be
    // flipped before the task launches, and `TaskManager.dispatch` asks again at that moment.
    if (!data.backlog) {
      const planBlock = planDispatchBlock({ ...data, agent })
        ?? grillFirstDispatchBlock({ kind: data.kind, agent, grillFirst });
      if (planBlock) return { ok: false, status: 409, body: { error: planBlock } };
    }
    if (data.workStreamId !== undefined) {
      const checked = validateExplicitWorkStreamSelection(data.workStreamId, {
        ensureReady: () => workStreams?.ensureReady(),
      });
      if (!checked.ok) {
        return { ok: false, status: checked.status, body: { error: checked.error } };
      }
    }
    return { ok: true, repoRoot, extraRepoRoots, agent, creationPolicy };
  }

  const inactiveVoiceSubmission = { error: "Voice submission is no longer pending. Review your draft and send again." };

  async function createTaskFromDispatch(
    data: TypeOf<typeof DispatchSchema>,
    workUnit?: TaskWorkUnitSource,
    /**
     * A write that must land with the task row or not at all: run inside the transaction that
     * creates the task, and a throw from it rolls the task back. Only for a backlog task, so
     * nothing is launched before the transaction commits; `tasks.create` does publish the task
     * to the registry inside it, so a rolled-back creation removes that entry again.
     */
    alongside?: (task: Task) => void,
    operatorRequest = false,
    authorizeWrite?: () => boolean,
    workStream?: TaskWorkStreamSource,
  ): Promise<{ ok: true; task: Task } | DispatchRefusal> {
    if (alongside && !data.backlog) {
      throw new Error("createTaskFromDispatch: a write alongside the task row needs a backlog task, so nothing launches before it commits");
    }
    const checked = await checkDispatch(data, operatorRequest);
    if (!checked.ok) return checked;
    if (authorizeWrite && !authorizeWrite()) {
      return { ok: false, status: 409, body: inactiveVoiceSubmission };
    }
    const { repoRoot, extraRepoRoots, agent, creationPolicy } = checked;
    const { workflowId } = creationPolicy;
    try {
      const create = () => tasks.create(
        { ...data, agent, repoRoot, extraRepoRoots, workflowId },
        undefined,
        MANUAL_DISPATCH_TASK_CREATE,
        creationPolicy,
        workUnit,
        operatorRequest,
        workStream,
      );
      return {
        ok: true,
        task: alongside ? createWithin(create, alongside) : create(),
      };
    } catch (error) {
      if (error instanceof LiveRunDraining) {
        return { ok: false, status: 409, body: { error: `${error.message} Use Add to backlog to save this task.` } };
      }
      if (error instanceof TaskDependencyError || error instanceof PlanStoreError) {
        return { ok: false, status: 409, body: { error: error.message } };
      }
      if (error instanceof TaskWorkStreamError) {
        return { ok: false, status: error.status, body: { error: error.message } };
      }
      // The pair only `TaskManager.create` can judge: an effort chosen with no agent named,
      // against the harness the kind turned out to resolve to. A refusal, not a 500.
      if (
        error instanceof TaskEffortUnsupportedError ||
        error instanceof TaskHarnessUnavailableError ||
        error instanceof TaskPersonaError ||
        error instanceof TaskCallSignReservedError
      ) {
        return { ok: false, status: 400, body: { error: error.message } };
      }
      throw error;
    }
  }

  if (workStreams) {
    registerWorkStreamRoutes(app, workStreams, tasks);
  }
  registerSystemNotificationRoutes(app, systemNotifications);

  app.post("/api/tasks", async (c) => {
    const voiceClaim = c.req.header(VOICE_FORM_CLAIM_HEADER);
    const parsed = await parseBody(c, DispatchSchema);
    if (!parsed.ok) return voiceClaim === undefined ? parsed.res : c.json({ error: parsed.error, confirmedRefusal: true }, 400);
    const operatorRequest = sessionControlCallerRefusal(c) === null;
    if (parsed.data.workStreamId !== undefined && !operatorRequest) {
      return c.json({ error: "Only the operator can assign tasks to a work stream." }, 403);
    }
    if (voiceClaim !== undefined && (!operatorRequest || !trustedLoopbackJsonRequest(c))) {
      return c.json({ error: "forbidden", confirmedRefusal: true }, 403);
    }
    const requestedOperation = c.req.header(VOICE_FORM_OPERATION_HEADER);
    const voiceSubmission = voiceClaim !== undefined &&
      requestedOperation === preparedDispatchOperation(parsed.data.backlog, parsed.data.dependencies?.length ?? 0, requestedOperation)
      ? registry.voiceRouter?.formOwner?.beginNativeSubmission(dispatchForm.id, voiceClaim,
        (action, binding) => action.operation === requestedOperation && binding?.target === dispatchForm.id &&
          binding.submissionDigest === dispatchSubmissionDigest(parsed.data))
      : undefined;
    if (voiceClaim !== undefined && !voiceSubmission) {
      return c.json({ ...inactiveVoiceSubmission, confirmedRefusal: true }, 409);
    }
    if (parsed.data.workStreamId !== undefined && !operatorRequest) {
      return c.json({ error: "Only the operator can assign a work stream during dispatch." }, 403);
    }
    const created = await createTaskFromDispatch(parsed.data, undefined, undefined, operatorRequest, voiceSubmission?.commit);
    // Call sign: one the operator chose on the form, never the one a dispatch allocates.
    if (created.ok && created.task.callSign && parsed.data.callSign && achievementOperatorRequest(c)) {
      noteAchievementSignal({ type: "achieved", key: "call-sign" });
    }
    if (created.ok) return c.json(created.task);
    if (voiceSubmission) {
      voiceSubmission.refuse();
      return c.json({ ...created.body, confirmedRefusal: true }, created.status);
    }
    return c.json(created.body, created.status);
  });

  /** Why an existing task's armed Workflow refuses its dispatch, or null when nothing does. */
  function taskWorkflowDispatchRefusal(
    task: Task | undefined,
  ): { status: 409 | 503; body: Record<string, unknown> } | null {
    if (!task?.workflowId) return null;
    const manager = workflowManager();
    if (!manager) return { status: 503, body: { error: "Workflow manager unavailable" } };
    const blocked = manager.dispatchWorkflowBlock(task.workflowId, task.agent, task.repoRoot);
    return blocked ? { status: 409, body: workflowLaunchRefusal(blocked) } : null;
  }

  // ---- launch failures: a dispatch that never started (@shared/launch-failure.ts) ----

  app.post("/api/launch-failures/dismiss", async (c) => {
    const parsed = await parseBody(c, DismissLaunchFailuresSchema);
    if (!parsed.ok) return parsed.res;
    return c.json({ ok: true, dismissed: dismissLaunchFailures(registry, parsed.data.taskIds, Date.now()) });
  });

  // ---- attention inbox: rows the operator dismissed without resolving them ----

  // The stored decisions only. Which rows exist, and what each one currently says, is the
  // dashboard's fold (`src/web/lib/attention.ts`); this remembers what was dismissed so a
  // reload, a restart or a second window does not bring it back.
  app.get("/api/attention/dismissals", (c) => c.json({ dismissals: listAttentionDismissals() }));
  app.post(
    "/api/attention/dismissals",
    bodyLimit({
      maxSize: ATTENTION_DISMISSAL_BODY_MAX_BYTES,
      onError: (c) => c.json({ error: "Too many rows to dismiss in one request" }, 413),
    }),
    async (c) => {
      const parsed = await parseBody(c, DismissAttentionItemsSchema);
      if (!parsed.ok) return parsed.res;
      const written = dismissAttentionItems(parsed.data.items, Date.now(), id => worktreeSweep?.caseOccurrence(id));
      if (!written.stored) {
        return c.json({
          error: "another window dismissed this since this one last looked - check it and dismiss again",
          superseded: written.superseded,
        }, 409);
      }
      registry.emitAttentionDismissalsChanged();
      // Unstuck: the operator dismissing a Stuck row.
      if (parsed.data.items.some((item) => item.itemId.startsWith("stuck:")) && achievementOperatorRequest(c)) {
        noteAchievementSignal({ type: "achieved", key: "unstuck" });
      }
      // The revisions just stored, and nothing more: each window reads the whole set through GET.
      return c.json({ ok: true, accepted: written.accepted });
    },
  );

  // ---- outcome ledger ----

  // FR-06: read-only outcome and lesson routes, behind the `outcome-ledger` preview.
  registerOutcomeLedgerRoutes(app);
  const trustedFolderDeps: TrustedFolderRouteDeps = {
    emitSettingsConfigChanged: domain => registry.emitSettingsConfigChanged(domain),
    foremanSaved: foremanSettingsSaved,
    inspectorSaved: inspectorSettingsSaved,
    repoIndexSaved: () => announceRepoIndexChanged(registry),
  };
  registerTrustedFolderRoutes(app, trustedFolderDeps);
  // Clone a GitHub repository by owner/name through the operator's gh, behind the
  // `repository-clone` flag. Trust on success goes through the same writers, and the same
  // post-save effects, as the trust routes above.
  registerRepoCloneRoutes(app, {
    changed: id => registry.emitRepoCloneChanged(id),
    indexChanged: () => {
      announceRepoIndexChanged(registry);
      registry.emitSettingsConfigChanged("repoIndex");
    },
    grantTrust: grant => grantCloneTrust(trustedFolderDeps, grant),
    trustedFoldersEnabled: () => featureEnabled(TRUSTED_FOLDERS_FLAG_ID),
  });

  // ---- Copilot ----

  // The read-only docs lookup behind `copilot_search_docs` and `copilot_read_doc`, behind the
  // `copilot` preview. See `docs/copilot.md#looking-things-up`.
  registerCopilotDocsRoutes(app, registry);
  // `copilot_show`: open a screen, point at an element or start a tour on the person's dashboard,
  // and the windows' reports back. See `docs/copilot.md#showing-you-around`.
  registerCopilotShowRoutes(app, registry);
  // What Copilot remembers about the person, its tips and the one read of their progress.
  // See `docs/copilot.md#memory`.
  registerCopilotMemoryRoutes(app, registry, deps.copilotMemory);

  // ---- achievements ----

  // Behind the `achievements` preview. The operator's alone: agents see nothing about achievements,
  // so a caller carrying any mark of an agent is answered as if the route did not exist. Read
  // straight from the store, so the view is the same whether or not the tracker is running (a
  // demo daemon's store is simply empty). Every write to it is the tracker's, announced as the
  // `achievements` event.
  app.get("/api/achievements", requireFeature(ACHIEVEMENTS_FLAG_ID), (c) => {
    if (sessionControlCallerRefusal(c) !== null) return c.json({ error: "not found" }, 404);
    return c.json(achievementsView(getUiConfig(false).achievementsEnabled));
  });

  // A dashboard's guided tour: `started` when it opens (and every two minutes while it runs, and
  // again after a reconnect), `finished` on its last step, `exited` otherwise. The daemon holds
  // the tour window open while any run is active (`achievements/tour-window.ts`); the tracker
  // announces each opening and closing. Finishing a tour is Tour guide. The browser's alone, like
  // the read: an agent's request is answered as if the route did not exist.
  app.post("/api/achievements/tour", requireFeature(ACHIEVEMENTS_FLAG_ID), async (c) => {
    if (sessionControlCallerRefusal(c) !== null) return c.json({ error: "not found" }, 404);
    const parsed = await parseBody(c, AchievementTourSignalSchema);
    if (!parsed.ok) return parsed.res;
    applyTourSignal(parsed.data);
    if (parsed.data.state === "finished") noteAchievementSignal({ type: "achieved", key: "tour-guide" });
    return c.body(null, 204);
  });

  // A dashboard showed a celebration: its batch, `pending`, becomes `celebrated`, and the event
  // tells every other dashboard window to drop it. A batch no longer `pending` (another window
  // got there first, or it went to the Away digest) changes nothing, so a repeat is harmless.
  app.post("/api/achievements/batches/:id/ack", requireFeature(ACHIEVEMENTS_FLAG_ID), (c) => {
    // Only the operator's own dashboard settles a batch: not an agent, a session driving
    // another, an MCP route or Foreman.
    if (!achievementOperatorRequest(c)) return c.json({ error: "not found" }, 404);
    const changed = acknowledgeBatch(c.req.param("id"));
    if (changed) registry.emitAchievements(achievementsView(getUiConfig(false).achievementsEnabled), null);
    return c.json({ ok: true, changed });
  });

  // The "While you were away" card rendered these batches' achievement lines: each still
  // `digest` becomes `digest-claimed`, which turns `awayDigestWaiting` false in every window.
  // Nothing else sets `digest-claimed`; ids in any other status change nothing.
  app.post("/api/achievements/digest/ack", requireFeature(ACHIEVEMENTS_FLAG_ID), async (c) => {
    // Only the operator's own dashboard settles a batch: not an agent, a session driving
    // another, an MCP route or Foreman.
    if (!achievementOperatorRequest(c)) return c.json({ error: "not found" }, 404);
    const parsed = await parseBody(c, AchievementDigestReceiptSchema);
    if (!parsed.ok) return parsed.res;
    const claimed = claimDigestBatches(parsed.data.batchIds);
    if (claimed > 0) registry.emitAchievements(achievementsView(getUiConfig(false).achievementsEnabled), null);
    return c.json({ ok: true, claimed });
  });

  // Stuck, Workflow runs, worktree cleanup, and system alerts share the reminder clock. Each preview can be enabled alone.
  // One exhaustive table owns each rule's feature gate and pairs with ATTENTION_SNOOZE_RULE_SPECS for item ids and Unstuck eligibility.
  const SNOOZE_RULE_GATES: Record<
    AttentionSnoozeRule,
    { readonly flagId: FeatureFlagId; readonly isEnabled?: () => boolean }
  > = {
    escalated: { flagId: INBOX_TITLE_BAR_FLAG_ID },
    "silent-working": { flagId: INBOX_TITLE_BAR_FLAG_ID },
    "unfinished-work": { flagId: INBOX_TITLE_BAR_FLAG_ID },
    "workflow-parked": { flagId: INBOX_TITLE_BAR_FLAG_ID },
    "workflow-unstarted": { flagId: INBOX_TITLE_BAR_FLAG_ID },
    "workflow-run": { flagId: WORKFLOW_INBOX_CARDS_FLAG_ID },
    "worktree-cleanup": { flagId: WORKTREE_CLEANUP_RECOVERY_FLAG_ID, isEnabled: cleanupEnabled },
    "system-alert": { flagId: SYSTEM_NOTIFICATIONS_FLAG_ID },
  };
  const SNOOZE_RULE_ENTRIES = ATTENTION_SNOOZE_RULES.map((rule) => ({
    rule,
    ...SNOOZE_RULE_GATES[rule],
    ...ATTENTION_SNOOZE_RULE_SPECS[rule],
  }));
  const requireSnoozes: MiddlewareHandler = (c, next) =>
    SNOOZE_RULE_ENTRIES.some((entry) => (entry.isEnabled ? entry.isEnabled() : featureEnabled(entry.flagId)))
      ? next()
      : requireFeature(INBOX_TITLE_BAR_FLAG_ID)(c, next);
  const snoozeGateForRule = (rule: AttentionSnoozeRule) => SNOOZE_RULE_GATES[rule].flagId;
  const snoozeGateForItemId = (itemId: string) =>
    SNOOZE_RULE_ENTRIES.find((entry) => entry.matchesItemId?.(itemId))?.flagId ?? INBOX_TITLE_BAR_FLAG_ID;
  app.get("/api/attention/snoozes", requireSnoozes, (c) =>
    c.json({ snoozes: listAttentionSnoozes() }));
  // Both writes are the operator's alone, by the test the question snooze routes use: an
  // identified agent may neither hide an Inbox row nor cancel the operator's reminder.
  const ONLY_THE_OPERATOR_REMINDER = "Only the operator can set an Inbox row aside or bring it back";
  app.post("/api/attention/snoozes", requireSnoozes, async (c) => {
    if (reviewOperatorActor(c) !== "human") return c.json({ error: ONLY_THE_OPERATOR_REMINDER }, 403);
    const parsed = await parseBody(c, SnoozeAttentionItemSchema);
    if (!parsed.ok) return parsed.res;
    const disabled = disabledFeatureResponse(c, snoozeGateForRule(parsed.data.rule));
    if (disabled) return disabled;
    const now = Date.now();
    const snooze = snoozeAttentionItem({
      itemId: parsed.data.itemId,
      rule: parsed.data.rule,
      until: now + attentionSnoozeLengthMs(parsed.data.delay),
      snoozedAt: now,
    });
    registry.emitAttentionDismissalsChanged();
    // Unstuck: the operator asking to be reminded about a Stuck row later.
    if (ATTENTION_SNOOZE_RULE_SPECS[parsed.data.rule].isStuck && achievementOperatorRequest(c)) {
      noteAchievementSignal({ type: "achieved", key: "unstuck" });
    }
    return c.json({ ok: true, snooze });
  });
  // Show now: the same clear-and-broadcast path the sweep takes when a snooze falls due.
  app.delete("/api/attention/snoozes/:itemId", requireSnoozes, (c) => {
    if (reviewOperatorActor(c) !== "human") return c.json({ error: ONLY_THE_OPERATOR_REMINDER }, 403);
    const disabled = disabledFeatureResponse(c, snoozeGateForItemId(c.req.param("itemId")));
    if (disabled) return disabled;
    const cleared = releaseAttentionSnoozes({ itemId: c.req.param("itemId") }, () => registry.emitAttentionDismissalsChanged());
    return c.json({ ok: true, cleared });
  });

  // Start the session that catalogs one failure and drafts its public bug report. The brief
  // is built here from the task, never sent by the browser; publication stays behind the
  // human review `report_product_issue` already requires.
  /**
   * Report creations in flight, by failure group. "One reason, one report" is a read of the
   * group followed by an await on task creation and only then a write of the report id, so two
   * presses for the same reason could both read "no report yet" and both start a session. The
   * second press for a group waits on the first's creation instead, and is answered with the
   * session it started.
   */
  const reportsInFlight = new Map<string, Promise<{ status: 200 | 400 | 404 | 409 | 503; body: Record<string, unknown> }>>();

  async function startLaunchFailureReport(
    task: Task,
    repoRoot: string,
  ): Promise<{ status: 200 | 400 | 404 | 409 | 503; body: Record<string, unknown> }> {
    const group = launchFailureGroupFor(registry.listTasks(), task);
    // One report per reason: a live report session for this group is the answer.
    const reportId = group.map((t) => t.launchFailure!.reportTaskId).find((id) => id !== null) ?? null;
    const existing = reportId ? registry.getTask(reportId) : undefined;
    if (existing && isActiveTask(existing.status)) return { status: 200, body: { ok: true, task: existing, existing: true } };
    const input = DispatchSchema.safeParse({
      repoRoot,
      intent: launchFailureReportBrief(task, group),
      title: launchFailureReportTitle(task),
      kind: "chat",
      agent: "claude",
      workflowId: null,
    });
    if (!input.success) return { status: 400, body: { error: input.error.issues[0]?.message ?? "invalid report" } };
    const created = await createTaskFromDispatch(input.data);
    if (!created.ok) return { status: created.status, body: created.body };
    // The session's own identity, on the session: what keeps a report that fails to start from
    // offering a Report bug of its own, whatever later happens to the failure it reports.
    const report = markLaunchFailureReport(registry, created.task.id, task.id, Date.now()) ?? created.task;
    recordLaunchFailureReport(registry, launchFailureGroupFor(registry.listTasks(), task), report.id, Date.now());
    return { status: 200, body: { ok: true, task: report, existing: false } };
  }

  app.post("/api/launch-failures/report", async (c) => {
    const parsed = await parseBody(c, ReportLaunchFailureSchema);
    if (!parsed.ok) return parsed.res;
    const task = registry.getTask(parsed.data.taskId);
    if (!task?.launchFailure) return c.json({ error: "that task has no launch failure to report" }, 404);
    const key = launchFailureGroupKey(task);
    const inFlight = reportsInFlight.get(key);
    if (inFlight) {
      const first = await inFlight;
      return first.status === 200
        ? c.json({ ...first.body, existing: true })
        : c.json(first.body, first.status);
    }
    const work = startLaunchFailureReport(task, parsed.data.repoRoot);
    reportsInFlight.set(key, work);
    try {
      const outcome = await work;
      return c.json(outcome.body, outcome.status);
    } finally {
      reportsInFlight.delete(key);
    }
  });

  /**
   * Chat retries in flight, by work key. A chat is retried by filing a new task, and the failure
   * it answers stays open until that task starts - so without this, a second press while the
   * first replacement is still being filed or still starting would file a second one.
   */
  const retriesInFlight = new Set<string>();

  // Try a failed launch again. A backlog kind retries as the same task; a chat, which has no
  // backlog to come back through, is filed again as a new task with the same settings - and
  // when that one starts, the dispatcher dismisses this failure as answered.
  app.post("/api/launch-failures/retry", async (c) => {
    const parsed = await parseBody(c, RetryLaunchFailureSchema);
    if (!parsed.ok) return parsed.res;
    const task = registry.getTask(parsed.data.taskId);
    if (!task?.launchFailure) return c.json({ error: "that task has no launch failure to retry" }, 404);
    if (launchFailureOutcome(task) !== "not-started") {
      return c.json({ error: "only a launch that failed with no session can be retried here" }, 409);
    }
    if (taskKindCreator(task.kind) === "resident-launch") {
      return c.json({ error: "launch this resident again from its profile" }, 409);
    }
    if (taskAllowsBacklog(task)) {
      const refused = taskWorkflowDispatchRefusal(task);
      if (refused) return c.json(refused.body, refused.status);
      // A failure that kept a worktree cannot be dispatched over it; re-file it first, which
      // reclaims that tree, then dispatch the clean row.
      if (task.worktreePath) {
        const filed = await tasks.reschedule(task.id);
        if (!filed.ok) return c.json({ error: filed.error }, 409);
      }
      // The operator's own retry of a failed launch: it is neither held as parked nor by a pause.
      // Only the operator's: an agent calling this route is held like any other launch.
      const r = await tasks.dispatch(task.id, {
        overrideDisabled: true,
        overridePauseHold: mayOverridePauseHold(c),
        operatorRequest: sessionControlCallerRefusal(c) === null,
      });
      return r.ok ? c.json({ ok: true, task: r.task }) : c.json({ error: r.error }, 409);
    }
    const workKey = launchWorkKey(task);
    const starting = registry.listTasks().some((other) =>
      other.id !== task.id && isActiveTask(other.status) && launchWorkKey(other) === workKey);
    if (starting || retriesInFlight.has(workKey)) {
      return c.json({ error: "a retry of this is already starting" }, 409);
    }
    retriesInFlight.add(workKey);
    try {
      return await fileChatRetry(c, task);
    } finally {
      retriesInFlight.delete(workKey);
    }
  });

  /** File a failed chat again as a new task with the same settings, keeping a report's identity. */
  async function fileChatRetry(c: Context, task: Task): Promise<Response> {
    const input = DispatchSchema.safeParse({
      repoRoot: task.repoRoot,
      extraRepoRoots: task.extraRepos.map((extra) => extra.repoRoot),
      intent: task.intent,
      title: task.title,
      kind: task.kind,
      agent: task.agent,
      model: task.model ?? undefined,
      effort: task.effort ?? undefined,
      personaId: task.personaId ?? undefined,
      // The same agent tried again answers to the same name, unless it is a practice name the
      // task kept from before the reservation: the retry launches with a fresh automatic one.
      callSign: answeringCallSign(task) ?? undefined,
      workflowId: task.workflowId,
      grillFirst: task.grillFirst ?? false,
      priority: task.priority,
      labels: task.labels,
    });
    if (!input.success) return c.json({ error: input.error.issues[0]?.message ?? "this task cannot be filed again" }, 400);
    // The same piece of work tried again, so the same work unit and work stream.
    const created = await createTaskFromDispatch(
      input.data,
      { inherit: [task.id] },
      undefined,
      sessionControlCallerRefusal(c) === null,
      undefined,
      { inherit: [task.id] },
    );
    if (!created.ok) return c.json(created.body, created.status);
    // A report session filed again is still a report session.
    const filed = task.launchReportFor
      ? markLaunchFailureReport(registry, created.task.id, task.launchReportFor, Date.now()) ?? created.task
      : created.task;
    return c.json({ ok: true, task: filed });
  }

  if (residents && residentLoop) registerResidentLoopRoutes(app, { registry, loop: residentLoop, residents, copilot: deps.copilot });
  if (residentInstructions) registerResidentInstructionRoutes(app, { registry, changes: residentInstructions });
  app.get("/api/residents/skills", (c) => c.json(residentSkillIndex()));
  app.put("/api/residents/skill-sources", async (c) => {
    const parsed = await parseBody(c, UpdateResidentSkillSourcesSchema);
    if (!parsed.ok) return parsed.res;
    try { return c.json(saveResidentSkillSources(parsed.data.config, parsed.data.expectedRevision)); }
    catch (error) {
      if (error instanceof ResidentSkillSourcesConflictError) return c.json({ error: error.message }, 409);
      if (error instanceof ResidentSkillScanCooldownError) {
        c.header("Retry-After", "1");
        return c.json({ error: error.message }, 429);
      }
      if (error instanceof RepoIndexConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
  });
  app.post("/api/residents/skills/rescan", async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const parsed = await parseBody(c, RescanResidentSkillsSchema);
    if (!parsed.ok) return parsed.res;
    try { return c.json(rescanResidentSkillIndex()); }
    catch (error) {
      if (error instanceof ResidentSkillScanCooldownError) {
        c.header("Retry-After", "1");
        return c.json({ error: error.message }, 429);
      }
      throw error;
    }
  });

  // --- resident MCP servers ---
  //
  // The catalog is on demand, never an SSE collection: global servers as allowlisted metadata
  // and custom servers whose secret fields say only "set" or "not set". No route here returns a
  // secret value, except `redeem` to the scoped launcher holding that server's single-use ticket.
  app.get("/api/residents/mcp-catalog", async (c) => {
    if (!residents) return c.json({ error: "Resident service unavailable" }, 503);
    return c.json(await residents.mcpServerCatalog());
  });
  app.post("/api/residents/mcp-catalog/refresh", async (c) => {
    if (!residents) return c.json({ error: "Resident service unavailable" }, 503);
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const parsed = await parseBody(c, RefreshResidentMcpCatalogSchema);
    if (!parsed.ok) return parsed.res;
    return c.json(await residents.mcpServerCatalog(true));
  });
  const mcpServerWrite = async (c: Context, write: () => Promise<unknown> | unknown, status: 200 | 201 = 200) => {
    try {
      const result = await write();
      return result === undefined ? c.json({ ok: true }) : c.json(result, status);
    } catch (error) {
      if (error instanceof ResidentMcpServerError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  };
  app.post("/api/residents/mcp-servers", async (c) => {
    if (!residents) return c.json({ error: "Resident service unavailable" }, 503);
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const parsed = await parseBody(c, CreateResidentMcpServerSchema);
    if (!parsed.ok) return parsed.res;
    return mcpServerWrite(c, () => residents.createMcpServer(parsed.data), 201);
  });
  app.put("/api/residents/mcp-servers/:id", async (c) => {
    if (!residents) return c.json({ error: "Resident service unavailable" }, 503);
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const parsed = await parseBody(c, UpdateResidentMcpServerSchema);
    if (!parsed.ok) return parsed.res;
    return mcpServerWrite(c, () => residents.updateMcpServer(c.req.param("id"), parsed.data));
  });
  app.delete("/api/residents/mcp-servers/:id", async (c) => {
    if (!residents) return c.json({ error: "Resident service unavailable" }, 503);
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const parsed = await parseBody(c, DeleteResidentMcpServerSchema);
    if (!parsed.ok) return parsed.res;
    return mcpServerWrite(c, () => residents.deleteMcpServer(c.req.param("id"), parsed.data.expectedRevision));
  });
  // The scoped launcher's redemption. The ticket is the whole credential: single-use, bound to
  // one run, one server and one start, and expiring within seconds. The answer is that server's
  // definition and secrets alone; it is never logged.
  app.post("/api/residents/mcp/redeem", async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const parsed = await parseBody(c, RedeemResidentMcpTicketSchema);
    if (!parsed.ok) return parsed.res;
    const redeemed = redeemResidentMcpTicket(parsed.data);
    return redeemed.ok
      ? c.json({ definition: redeemed.definition })
      : c.json({ error: redeemed.error }, redeemed.status);
  });

  // --- resident profiles and their one launch path ---
  //
  // `ResidentManager` owns profiles, launch reservations and task-driven run ends;
  // `residents/loop-store.ts` owns durable loop transitions, wake claims and pacing.
  // The Registry is their live cache and notifier, so a GET and a reconnect return
  // the same catalog.
  app.get("/api/residents/profiles", (c) => {
    if (!residents) return c.json({ error: "Resident service unavailable" }, 503);
    return c.json(registry.listResidentProfiles());
  });

  app.get("/api/residents/profiles/:id/state", async (c) => {
    if (!stateProfile(c.req.param("id"))) return c.json({ error: "No such resident profile" }, 404);
    try {
      const directory = ensureResidentState(c.req.param("id"));
      return c.json({ directory, files: await listSessionFiles(directory, { kind: "resident", workspaceKind: "resident-workspace" }) });
    } catch (error) { return c.json({ error: error instanceof Error ? error.message : "State unavailable" }, 409); }
  });
  app.get("/api/residents/profiles/:id/state/file", (c) => {
    if (!stateProfile(c.req.param("id"))) return c.json({ error: "No such resident profile" }, 404);
    try { return c.json({ text: readResidentStateFile(c.req.param("id"), c.req.query("path") ?? "") }); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "State file unavailable" }, 409); }
  });
  app.post("/api/residents/profiles/:id/state/reset", async (c) => {
    if (!residents) return c.json({ error: "Resident service unavailable" }, 503);
    const parsed = await parseBody(c, ResetResidentStateSchema);
    if (!parsed.ok) return parsed.res;
    // While Copilot is on, its reset completes the live run (if any, as after launch failures stop
    // it), clears the folder and launches again (C6). With it off the state is only cleared. Every
    // other resident's reset is refused while a run is live.
    const id = c.req.param("id");
    const profile = registry.listResidentProfiles().find((candidate) => candidate.id === id);
    if (profile && isSystemResident(profile) && deps.copilot && (deps.copilot.status().enabled || liveSystemResidentRunId(id))) {
      if (sessionControlCallerRefusal(c) !== null) return c.json({ error: "Only the operator can reset this resident's state." }, 403);
      const reset = await deps.copilot.restartSystemResident(id, "reset", { resetState: true });
      deps.copilotMemory?.cleared();
      return reset.ok ? c.json({ ok: true }) : c.json({ error: reset.error }, 409);
    }
    try {
      await residents.resetState(id);
      if (profile && isSystemResident(profile)) deps.copilotMemory?.cleared();
      return c.json({ ok: true });
    }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "State reset failed" }, 409); }
  });

  // A system resident's overrides on its shipped defaults (C5). Operator only: an agent, a tool
  // or a foreign origin never customizes Copilot. A change restarts Copilot when it is next idle.
  app.get("/api/residents/profiles/:id/overrides", (c) => {
    if (!residents) return c.json({ error: "Resident service unavailable" }, 503);
    const view = residents.profileOverrides(c.req.param("id"));
    return view ? c.json(view) : c.json({ error: "No system resident has this id" }, 404);
  });
  /** Write a system resident's overrides, and apply them: a new revision restarts it when idle, and its own settings apply live. */
  const writeSystemResidentOverrides = (
    id: string,
    expectedRevision: number,
    overrides: ResidentProfileOverrides | null,
    expectedOverridesRevision?: number,
  ) => {
    const result = residents!.writeProfileOverrides(id, expectedRevision, overrides, expectedOverridesRevision);
    if (!result.ok) return result;
    if (result.changed) deps.copilot?.profileChanged();
    // Copilot's own settings apply live: the wake time re-arms its wake, and tips are decided again.
    const live = liveSystemResidentRunId(id);
    if (live) deps.residentLoop?.rearm(live);
    deps.copilotMemory?.settingsChanged();
    return result;
  };
  const overridesWrite = (
    c: Context,
    expected: { expectedRevision: number; expectedOverridesRevision?: number | undefined },
    overrides: ResidentProfileOverrides | null,
  ) => {
    if (!residents) return c.json({ error: "Resident service unavailable" }, 503);
    if (sessionControlCallerRefusal(c) !== null) return c.json({ error: "Only the operator can customize this resident." }, 403);
    const id = c.req.param("id")!;
    const result = writeSystemResidentOverrides(id, expected.expectedRevision, overrides, expected.expectedOverridesRevision);
    if (!result.ok) return c.json({ error: result.error, ...(result.profile ? { profile: result.profile } : {}) }, result.status);
    return c.json(residents.profileOverrides(id));
  };
  // Copilot changing its own settings (`update_copilot_settings`, Phase 5): the same write as the
  // operator's, from the stored overrides and the four groups the patch names, then Restart on new
  // profile at the end of the turn that asked (C6). Model, spend cap, connectors and instructions
  // are outside the patch schema, so Copilot never changes them.
  registerCopilotSettingsRoutes(app, registry, residents && deps.copilot ? async (caller, patch) => {
    const view = residents.profileOverrides(caller.profileId);
    if (!view) return { ok: false, status: 404, error: "Copilot's profile is unavailable." };
    const overrides = copilotSettingsPatchOverrides(view.overrides, view.defaults, patch);
    const result = writeSystemResidentOverrides(caller.profileId, view.revision, overrides, view.overridesRevision);
    if (!result.ok) return { ok: false, status: result.status, error: result.error };
    const restart = await deps.copilot!.restartSystemResident(caller.profileId, "self-edit", { runId: caller.runId });
    if (!restart.ok) return { ok: false, status: 409, saved: true, error: `Saved, but Copilot could not arrange its restart: ${restart.error}` };
    return {
      ok: true,
      message: "Saved. Copilot restarts on its new settings when this turn ends: a new conversation begins, and this one stays readable.",
    };
  } : undefined);
  app.put("/api/residents/profiles/:id/overrides", async (c) => {
    if (!residents) return c.json({ error: "Resident service unavailable" }, 503);
    const parsed = await parseBody(c, PutResidentProfileOverridesSchema);
    if (!parsed.ok) return parsed.res;
    return overridesWrite(c, parsed.data, parsed.data.overrides);
  });
  app.delete("/api/residents/profiles/:id/overrides", async (c) => {
    if (!residents) return c.json({ error: "Resident service unavailable" }, 503);
    const parsed = await parseBody(c, ResetResidentProfileOverridesSchema);
    if (!parsed.ok) return parsed.res;
    return overridesWrite(c, parsed.data, null);
  });
  app.get("/api/copilot/status", (c) => {
    if (!deps.copilot) return c.json({ error: "Copilot supervision is unavailable" }, 503);
    return c.json(deps.copilot.status());
  });
  // The console's Try again: a fresh start after the supervisor stopped relaunching, when there
  // is no live run to restart through the resident controls. Operator only, like those controls.
  app.post("/api/copilot/restart", async (c) => {
    if (!deps.copilot) return c.json({ error: "Copilot supervision is unavailable" }, 503);
    const refusal = sessionControlCallerRefusal(c);
    if (refusal !== null) return c.json({ error: "Only a dashboard window can restart Copilot." }, 403);
    const status = deps.copilot.status();
    const result = await deps.copilot.restartSystemResident(status.profileId, "restart");
    return result.ok ? c.json(deps.copilot.status()) : c.json({ error: result.error }, 409);
  });

  app.post("/api/residents/profiles", async (c) => {
    if (!residents) return c.json({ error: "Resident service unavailable" }, 503);
    const parsed = await parseBody(c, CreateResidentProfileSchema);
    if (!parsed.ok) return parsed.res;
    const remoteRefused = residentRemoteControlSaveRefusal(c, null, parsed.data.settings);
    if (remoteRefused) return remoteRefused;
    const result = residents.createProfile(parsed.data.settings);
    return result.ok
      ? c.json(result.profile, 201)
      : c.json({ error: result.error, ...(result.profile ? { profile: result.profile } : {}) }, result.status);
  });

  app.patch("/api/residents/profiles/:id", async (c) => {
    if (!residents) return c.json({ error: "Resident service unavailable" }, 503);
    const parsed = await parseBody(c, UpdateResidentProfileSchema);
    if (!parsed.ok) return parsed.res;
    const current = registry.listResidentProfiles().find((profile) => profile.id === c.req.param("id"));
    const remoteRefused = residentRemoteControlSaveRefusal(c, current?.settings, parsed.data.settings);
    if (remoteRefused) return remoteRefused;
    const result = residents.updateProfile(
      c.req.param("id"),
      parsed.data.expectedRevision,
      parsed.data.settings,
    );
    return result.ok
      ? c.json(result.profile)
      : c.json({ error: result.error, ...(result.profile ? { profile: result.profile } : {}) }, result.status);
  });

  app.delete("/api/residents/profiles/:id", async (c) => {
    if (!residents) return c.json({ error: "Resident service unavailable" }, 503);
    const parsed = await parseBody(c, ArchiveResidentProfileSchema);
    if (!parsed.ok) return parsed.res;
    const result = residents.archiveProfile(c.req.param("id"), parsed.data.expectedRevision);
    return result.ok
      ? c.json(result.profile)
      : c.json({ error: result.error, ...(result.profile ? { profile: result.profile } : {}) }, result.status);
  });

  // The ONE resident launch route. Idempotent on the body's `requestId`: 200 launched,
  // 202 still starting (replay the same request to read the outcome), 409 for a failed launch
  // (with its recorded reason) or a request id reused for a different launch. A body with
  // `answerWhen: "accepted"` is answered once the run's task exists, so Dispatch closes as
  // quickly as a task dispatch; its still-starting run answers 202.
  //
  // Like the resident restart route, it lets the manager consume a desktop launch click. A
  // tool, an agent or a foreign origin still launches, but never consumes a click: its run
  // starts without control, exactly as a launch from the standalone browser does.
  app.post("/api/residents/profiles/:id/launch", async (c) => {
    if (!residents) return c.json({ error: "Resident service unavailable" }, 503);
    const parsed = await parseBody(c, LaunchResidentRequestSchema);
    if (!parsed.ok) return parsed.res;
    const outcome = await residents.launch(c.req.param("id"), parsed.data, {
      mayConsumeControlClick: sessionControlCallerRefusal(c) === null,
    });
    if ("result" in outcome) return c.json(outcome.result, outcome.status);
    return c.json({ error: outcome.error, code: outcome.code }, outcome.status);
  });

  // The tour route family. The body chooses a repository and can verify the preview's model,
  // while `SERVER_TOURS` fixes the prompt, agent, model, kind, Workflow posture, and MCP tool
  // list of every task a tour may create. An unknown tour, or an operation a tour does not
  // declare, is refused here rather than falling through to general dispatch.
  async function runTourRecipe(c: Context, operation: TourOperation) {
    const tour = serverTour(c.req.param("tourId"));
    if (!tour) return c.json({ ok: false, error: "no such tour" }, 404);
    const recipe = tour.operations[operation];
    if (!recipe) {
      return c.json({ ok: false, error: `that tour does not support ${operation}` }, 404);
    }
    const parsed = await parseBody(c, TourDispatchSchema);
    if (!parsed.ok) return parsed.res;
    const resolved = await resolveTaskRepoRoot(parsed.data.repoRoot);
    if (!resolved.ok) return c.json({ error: resolved.error }, 400);

    if (recipe.dispatch) await modelCatalogs?.ensureCodexCatalog();
    const create = { ...recipe.create, repoRoot: resolved.repoRoot, extraRepoRoots: [] };
    if (recipe.dispatch && parsed.data.expectedModel && parsed.data.expectedModel !== create.model) {
      return c.json({
        ok: false,
        error: `The tour model changed to ${create.model}. Check the Model field before dispatching again.`,
      }, 409);
    }
    let task: Task;
    try { task = tasks.create(create, undefined, MANUAL_DISPATCH_TASK_CREATE); }
    catch (error) {
      if (error instanceof LiveRunDraining) return c.json({ ok: false, error: error.message, code: LIVE_RUN_DRAINING_CODE }, 409);
      throw error;
    }
    if (!recipe.dispatch) return c.json({ ok: true, task });
    const launched = await tasks.dispatch(task.id, {
      overrideDisabled: recipe.dispatch.overrideDisabled,
      // A tour the operator started: theirs to launch whatever is paused. Not a token caller's.
      overridePauseHold: mayOverridePauseHold(c),
      missionMcp: recipe.dispatch.missionMcp,
    });
    if (!launched.ok) {
      await tasks.complete(task.id, recipe.outcome);
      return c.json({ ok: false, error: launched.error, task: tasks.get(task.id) ?? task }, 409);
    }
    return c.json({ ok: true, task: launched.task ?? task });
  }

  app.post("/api/tours/:tourId/dispatch", (c) => runTourRecipe(c, "dispatch"));

  // An empty fleet has no real desk for See the work's third stop to reveal. Its preview
  // recipe creates one fixed Chat task through the manual-dispatch capability, which is the
  // only supported way Chat can launch.
  app.post("/api/tours/:tourId/preview", (c) => runTourRecipe(c, "preview"));

  // The Follow the review tour's one daemon ask: a No-Mistakes run to read. With any run of
  // the built-in already in history the newest answers and nothing is written; only a machine
  // with no history at all receives the fabricated demonstration record (tour-demo-run.ts).
  // Only this tour seeds runs, so the guard is the literal id rather than a recipe table.
  app.post("/api/tours/:tourId/seed-run", (c) => {
    if (c.req.param("tourId") !== "workflows") {
      return c.json({ ok: false, error: "no such tour" }, 404);
    }
    const manager = workflowManager();
    if (!manager) return c.json({ ok: false, error: "Workflow manager unavailable" }, 503);
    return c.json({ ok: true, ...manager.seedTourDemoRun() });
  });

  // Voice practice: launch its two scripted agents. The operator talks to the first and
  // practises resending to the second, which stops as soon as it has said hello. Practice agents
  // an earlier run left open are closed first, so their call signs are free again, and each new
  // agent takes the first practice call sign no real agent answers to.
  /** How long practice cleanup waits for an accepted stop to end the session. */
  const PRACTICE_STOP_WAIT_MS = 10_000;
  /** How soon Nova's stop is tried again after a refusal. */
  const PRACTICE_STOP_RETRY_MS = 2_000;
  /**
   * Voice practice runs, by the ID each page mints for its start (`VoicePracticeStartSchema`). A
   * page that leaves while its start is still under way never receives its agents' IDs, so the
   * stop it sends as it closes names the run. A stop that comes before the start has launched
   * anything abandons it, and the start then launches nothing; one that comes after closes what the
   * run launched, and keeps any it could not close for the next stop. A stop can even overtake its
   * start, so a run it does not know is kept as abandoned. A run ID starts once: a repeat would
   * replace the record its page's stop reads. Past the newest `PRACTICE_RUNS_KEPT` runs, a record is
   * dropped once nothing it launched is still open: every start closes all practice agents anyway.
   * A run whose start is still under way, or with an agent still to close, is never dropped, or a
   * stop that names only the run could miss it.
   */
  interface PracticeRun { taskIds: readonly string[] | null; abandoned: boolean; starting: boolean }
  const practiceRuns = new Map<string, PracticeRun>();
  const PRACTICE_RUNS_KEPT = 32;
  const keepPracticeRun = (runId: string, run: PracticeRun) => {
    practiceRuns.delete(runId);
    practiceRuns.set(runId, run);
    for (const [kept, record] of practiceRuns) {
      if (practiceRuns.size <= PRACTICE_RUNS_KEPT) break;
      if (!record.starting && !record.taskIds?.some(practiceAgentOpen)) practiceRuns.delete(kept);
    }
  };

  /**
   * The live session a practice agent runs in: the one bound to its task, or one its launch has
   * registered and not bound yet, which a stop that overtakes the launch would otherwise miss.
   */
  function practiceSession(task: Task): Session | null {
    const bound = registry.getTask(task.id)?.sessionId ?? task.sessionId;
    const session = bound
      ? registry.getSession(bound)
      : registry.liveSessions().find((candidate) => registry.sdkLaunchTaskId(candidate.id) === task.id);
    return session && session.state !== "exited" ? session : null;
  }

  /** Whether a practice agent is still open: its task not closed, or a session of its still running. */
  function practiceAgentOpen(taskId: string): boolean {
    const task = registry.getTask(taskId);
    if (!task) return false;
    return (task.status !== "done" && task.status !== "cancelled") || practiceSession(task) !== null;
  }

  /**
   * Close the voice practice agents still open: every one for a start, which sweeps up what an
   * earlier run left behind, or only `only` for the page that launched them, so a page closing in
   * one window never closes the run another window started since. `closed` counts the agents this
   * call saw end; an agent already gone counts in neither list. `failed` names each one still open.
   */
  async function closeVoicePractice(only?: ReadonlySet<string>): Promise<{ closed: number; failed: VoicePracticeLeftover[] }> {
    const tour = serverTour(VOICE_PRACTICE_TOUR_ID)!;
    let closed = 0;
    const failed: VoicePracticeLeftover[] = [];
    for (const task of registry.listTasks()) {
      if (only && !only.has(task.id)) continue;
      const recipe = tourRecipeFor(tour, task);
      if (!recipe) continue;
      let error: string | null = null;
      let closing = false;
      if (task.status !== "done" && task.status !== "cancelled") {
        // A practice agent whose session ended is `failed` but still on the roster: close it too.
        const result = await closeTourTask(task, recipe);
        if (result.status === 404) continue;
        closing = true;
        if (result.status !== 200) error = String(result.body.error ?? "the session could not be closed");
      }
      // Closing records the outcome before it stops the session, so an earlier close whose stop
      // failed left a done task with its session still running. A launch still under way can also
      // have registered its session without binding it, so closing the task stopped nothing. Stop
      // either one.
      const session = error === null ? practiceSession(task) : null;
      if (session) {
        closing = true;
        if (session.state !== "stopping") {
          const stopped = await closeTourSession(session);
          if (!stopped.ok) error = stopped.error ?? "the session could not be closed";
        }
        // An accepted stop is not yet an ended session: a drain that fails restores it.
        if (error === null) error = await practiceSessionEnded(session.id);
      }
      if (!closing) continue;
      if (error === null) closed += 1;
      else failed.push({ taskId: task.id, callSign: task.callSign ?? null, error });
    }
    return { closed, failed };
  }

  /**
   * Wait for a practice agent's accepted stop to finish, joining the supervisor's drain. Null once
   * the session has ended, or why it has not: the drain failed (and the supervisor restored the
   * session) or it did not finish in time. The scripted player exits as soon as its input closes.
   */
  async function practiceSessionEnded(sessionId: string | null): Promise<string | null> {
    const session = sessionId ? registry.getSession(sessionId) : null;
    if (!session || session.state === "exited" || session.runtime !== "sdk" || !sdkSessions) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve("the session is still stopping"), PRACTICE_STOP_WAIT_MS);
      timer.unref?.();
    });
    try {
      return await Promise.race([sdkSessions.stop(session.id).then(() => null), late]);
    } catch (error) {
      return `the session could not be stopped: ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Nova says hello, then stops, so the roster lists a name that is not running. The daemon stops
   * it rather than the scripted player leaving on its own: an exit before the dispatcher records
   * the launch is a failed launch, with no session, and the roster would not list Nova at all.
   * This waits for the launch to bind and the greeting turn to end, then stops the session the
   * way the operator's Stop does. A refused stop is logged and tried again; a launch that never
   * binds, or a stop still refused, is given up after a minute, and the page then says it is
   * waiting for Nova to stop.
   */
  function stopWhenGreeted(taskId: string): void {
    let finished = false;
    let stopping = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      clearTimeout(retry);
      unsubscribe();
    };
    const check = () => {
      if (finished || stopping) return;
      const task = registry.getTask(taskId);
      if (!task || isTerminalTask(task.status)) return finish();
      const session = task.status === "running" && task.sessionId ? registry.getSession(task.sessionId) : null;
      if (!session || session.state !== "idle") return;
      stopping = true;
      void requestSessionStop(session, sdkSessions, undefined, pauses)
        .catch((error: unknown): ActionResult => ({ ok: false, error: error instanceof Error ? error.message : String(error) }))
        .then((result) => {
          stopping = false;
          if (result.ok) return finish();
          console.warn(`[voice-practice] could not stop ${task.callSign ?? taskId}, trying again: ${result.error ?? "refused"}`);
          clearTimeout(retry);
          retry = setTimeout(check, PRACTICE_STOP_RETRY_MS);
          retry.unref?.();
        });
    };
    const deadline = setTimeout(() => {
      if (!finished) console.warn(`[voice-practice] gave up stopping ${taskId} after a minute`);
      finish();
    }, 60_000);
    deadline.unref();
    const unsubscribe = registry.subscribe(check);
    check();
  }

  // Setup guidance is available before activation. Keep the full Voice config behind its flag.
  app.get(`/api/tours/${VOICE_PRACTICE_TOUR_ID}/preferences`, (c) => {
    const { listeningMode, speech } = getVoiceConfig();
    return c.json({ listeningMode, playback: speech.playback } satisfies VoicePracticePreferences);
  });

  // Voice practice's two agents, launched together for one practice run. The body names only the
  // repository they open in; everything else is the recipes' (`VOICE_PRACTICE_RECIPES`). Each takes
  // its own call sign (`VOICE_PRACTICE_CALL_SIGNS`): the names are reserved, so no other agent is
  // given one or answers to one on the roster, and a leftover practice agent is closed first.
  app.post(`/api/tours/${VOICE_PRACTICE_TOUR_ID}/start`, async (c) => {
    const disabled = disabledFeatureResponse(c, VOICE_FLAG);
    if (disabled) return disabled;
    const parsed = await parseBody(c, VoicePracticeStartSchema);
    if (!parsed.ok) return parsed.res;
    const { runId } = parsed.data;
    const pageLeft = () => {
      if (runId) practiceRuns.delete(runId);
      return c.json({ ok: false, error: "The practice page closed before its agents started." }, 409);
    };
    const known = runId ? practiceRuns.get(runId) : undefined;
    // The page that minted this run has already left: its stop overtook this start.
    if (known?.abandoned && !known.starting) return pageLeft();
    if (known) return c.json({ ok: false, error: "This practice run has already started." }, 409);
    const run: PracticeRun = { taskIds: null, abandoned: false, starting: true };
    if (runId) keepPracticeRun(runId, run);
    try {
      const resolved = await resolveTaskRepoRoot(parsed.data.repoRoot);
      if (!resolved.ok) return c.json({ ok: false, error: resolved.error }, 400);
      // A page that left meanwhile sweeps nothing: another window may have started a run since.
      if (run.abandoned) return pageLeft();
      const tour = serverTour(VOICE_PRACTICE_TOUR_ID)!;
      // A leftover agent still running keeps its call sign, so launching beside it would give the
      // operator two agents answering to one name. Refuse until it is closed.
      const leftover = (await closeVoicePractice()).failed[0];
      if (leftover) {
        const name = leftover.callSign ?? "A practice agent";
        return c.json({
          ok: false,
          error: `${name} from an earlier practice run could not be closed (${leftover.error}). Stop its session, then start practice again.`,
        }, 409);
      }
      // The last wait before anything launches: from here to the answer, no stop can come between.
      if (run.abandoned) return pageLeft();
      const agents: VoicePracticeAgent[] = [];
      const abandon = async (error: string, status: 409 | 500) => {
        for (const agent of agents) {
          const task = registry.getTask(agent.taskId);
          const recipe = task && tourRecipeFor(tour, task);
          if (task && recipe) await closeTourTask(task, recipe);
        }
        return c.json({ ok: false, error }, status);
      };
      for (const role of VOICE_PRACTICE_ROLES) {
        const callSign = VOICE_PRACTICE_CALL_SIGNS[role];
        const recipe = VOICE_PRACTICE_RECIPES[role];
        try {
          const task = tasks.createVoicePracticeAgent(
            { ...recipe.create, intent: voicePracticeIntent(role, callSign), callSign, repoRoot: resolved.repoRoot, extraRepoRoots: [] },
            MANUAL_DISPATCH_TASK_CREATE,
          );
          agents.push({ role, taskId: task.id, callSign });
          if (role === "absent") stopWhenGreeted(task.id);
        } catch (error) {
          return abandon(error instanceof Error ? error.message : String(error), error instanceof LiveRunDraining ? 409 : 500);
        }
      }
      run.taskIds = agents.map((agent) => agent.taskId);
      return c.json({ ok: true, agents });
    } finally {
      run.starting = false;
    }
  });

  // Finish, Exit and leaving the practice page all end here, naming the agents that page launched
  // (`taskIds`) and its run (`runId`, see `practiceRuns`), so a page closing in one window leaves
  // alone a run another window started since. Only an empty body closes every practice agent: a
  // body that cannot be read or parsed is refused rather than taken for that sweep. A page that is
  // closing sends it with `keepalive`. Not gated on the voice flag: turning voice off must not
  // strand agents a practice run already launched.
  app.post(`/api/tours/${VOICE_PRACTICE_TOUR_ID}/stop`, async (c) => {
    const parsed = await parseBody(c, VoicePracticeStopSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    const { taskIds, runId } = parsed.data;
    const only = taskIds || runId ? new Set<string>(taskIds) : undefined;
    if (runId) {
      const run = practiceRuns.get(runId);
      if (run?.taskIds) {
        for (const id of run.taskIds) only!.add(id);
      } else if (run) {
        // Its start is still under way: it sees the page has gone and launches nothing.
        run.abandoned = true;
      } else {
        keepPracticeRun(runId, { taskIds: null, abandoned: true, starting: false });
      }
    }
    const { closed, failed } = await closeVoicePractice(only);
    // A run keeps the agents this stop could not close, so a retry that names only the run still reaches them.
    const kept = runId ? practiceRuns.get(runId) : undefined;
    if (runId && kept?.taskIds) {
      const open = kept.taskIds.filter((id) => failed.some((agent) => agent.taskId === id));
      if (open.length) kept.taskIds = open;
      else practiceRuns.delete(runId);
    }
    if (failed.length === 0) return c.json({ ok: true, closed });
    // The page sends this as it closes and cannot show an answer, so the log is what keeps it.
    for (const agent of failed) {
      console.warn(`[voice-practice] could not close ${agent.callSign ?? agent.taskId}: ${agent.error}`);
    }
    const names = failed.map((agent) => agent.callSign ?? agent.taskId).join(", ");
    return c.json({ ok: false, closed, failed, error: `Could not close ${names}.` }, 500);
  });

  // A tour's single terminal path for every task it created. A live demo follows
  // CompleteModal's ordering: record the outcome, then stop the session. An Exit during
  // provisioning has no session to stop, so cancellation first closes that race.
  app.post("/api/tours/:tourId/tasks/:id/complete", async (c) => {
    const tour = serverTour(c.req.param("tourId"));
    if (!tour) return c.json({ ok: false, error: "no such tour" }, 404);
    const id = c.req.param("id");
    const task = tasks.get(id);
    if (!task) return c.json({ ok: false, error: "no such task" }, 404);
    // The identity check is what keeps this route off a task the tour did not create. It
    // reads the title, labels, and intent prefix the recipe itself wrote, never the caller.
    const recipe = tourRecipeFor(tour, task);
    if (!recipe) {
      return c.json({ ok: false, error: "that task does not belong to the tour" }, 409);
    }

    const closed = await closeTourTask(task, recipe);
    return c.json(closed.body, closed.status);
  });

  /**
   * Close one task a tour created: record the recipe's outcome, then stop its session. Shared by
   * the complete route and by voice practice's start, which closes what an earlier run left open.
   */
  async function closeTourTask(task: Task, recipe: TourTaskRecipe): Promise<{ status: 200 | 404 | 500; body: Record<string, unknown> }> {
    let session = task.sessionId ? registry.getSession(task.sessionId) : null;
    // A cancel that could not reclaim every resource still CANCELLED the task; its `ok: false`
    // reports leftover trees, not a refusal. Returning on it abandoned the completion this
    // route exists to perform, leaving the tour's own task closed as `cancelled` with a null
    // outcome - and worktree teardown contends with the pool, so that is an ordinary outcome
    // on a loaded machine rather than an exceptional one. The warning is carried to the
    // response instead, where the caller can see it without losing the outcome.
    let resourceWarning: string | null = null;
    if (!session && task.status !== "done") {
      const cancelled = await tasks.cancel(task.id);
      if (!cancelled.ok) {
        resourceWarning = cancelled.error ?? "the task's resources remain tracked";
      }
    }
    const completed = await tasks.complete(task.id, recipe.outcome);
    if (!completed) return { status: 404, body: { ok: false, error: "no such task" } };
    session ??= completed.sessionId ? registry.getSession(completed.sessionId) : null;
    if (session) {
      const stopped = await closeTourSession(session);
      if (!stopped.ok) {
        return {
          status: 500,
          body: { ok: false, error: `task marked done, but the session could not be closed: ${stopped.error ?? "failed"}`, task: completed },
        };
      }
    }
    return { status: 200, body: { ok: true, task: completed, ...(resourceWarning ? { warning: resourceWarning } : {}) } };
  }

  /** Stop the session of a task a tour has closed. */
  async function closeTourSession(session: Session): Promise<ActionResult> {
    // A finished SDK handle can disappear just before this request reaches the supervisor,
    // while its registry projection is still inside the normal exit linger. Confirm that
    // absence through the supervisor, then feed the ordinary driver exit event back through
    // Registry so session_remove still comes from its one supported eviction path.
    if (session.runtime === "sdk" && sdkSessions?.handleFor(session.id) === null) {
      registry.applyDriverEvent(session.id, {
        kind: "exited",
        reason: "tour cleanup found no live embedded driver",
        resumable: false,
      });
      return { ok: true };
    }
    return requestSessionStop(session, sdkSessions, undefined, pauses);
  }

  /**
   * The board's bulk edit: one change to several backlog tasks, applied to all of them or
   * to none. Refusals mirror the single edit, with the task named in the message. The
   * workflow gate is asked once, of the workflow being SET. Tasks that keep their own
   * workflow are not re-judged by an edit that never touched it.
   */
  app.post("/api/tasks/bulk-update", async (c) => {
    const parsed = await parseBody(c, BulkUpdateTasksSchema);
    if (!parsed.ok) return parsed.res;
    if (
      "workStreamId" in parsed.data.set &&
      parsed.data.set.workStreamId !== undefined &&
      sessionControlCallerRefusal(c) !== null
    ) {
      return c.json({ error: "Only the operator can move tasks between work streams." }, 403);
    }
    const workflowId = parsed.data.set.workflowId;
    if (workflowId) {
      const manager = workflowManager();
      if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
      const blocked = manager.workflowSelectionBlock(workflowId);
      if (blocked) return c.json(workflowLaunchRefusal(blocked), 409);
    }
    const r = await tasks.bulkUpdate(parsed.data);
    return c.json(r, r.ok ? 200 : r.error === "no such task" ? 404 : 409);
  });

  /**
   * Delete several backlog tasks. Checked up front and then removed one by one, so a late
   * failure answers 409 with the ids that did and did not go. See `TaskManager.bulkRemove`.
   */
  app.post("/api/tasks/bulk-delete", async (c) => {
    const parsed = await parseBody(c, BulkDeleteTasksSchema);
    if (!parsed.ok) return parsed.res;
    const r = await tasks.bulkRemove(parsed.data.taskIds);
    return c.json(r, r.ok ? 200 : r.error === "no such task" ? 404 : 409);
  });

  // Edit a task. A repo change is resolved the same way `POST /api/tasks` resolves one,
  // so a task cannot be edited into pointing at an invalid task root. Refusals mirror
  // `assign`: 404 for a task that is gone, 409 for one that has left the backlog and can
  // no longer be REWRITTEN - though a priority/labels-only patch is annotation and stays
  // allowed in any status (see `TaskManager.update`).
  app.post("/api/tasks/:id/update", async (c) => {
    const parsed = await parseBody(c, UpdateTaskSchema);
    if (!parsed.ok) return parsed.res;
    return updateTask(c, c.req.param("id"), parsed.data);
  });

  async function updateTask(c: Context, id: string, patch: UpdateTask, backlogOnly = false, mcpResponse = false) {
    if ("workStreamId" in patch && sessionControlCallerRefusal(c) !== null) {
      return c.json({ error: "Only the operator can move tasks between work streams." }, 403);
    }
    const existing = tasks.get(id);
    // Resolved only when the repo actually MOVES. A caller restating the root it was
    // handed is not asking for anything, and re-checking it makes a task uneditable the
    // moment its repo goes away - a reclaimed worktree, a directory since renamed - so a
    // priority change would be refused on the strength of a path the edit never touched,
    // under an error message about git that names neither the field nor the task.
    if (patch.repoRoot !== undefined && patch.repoRoot !== tasks.get(id)?.repoRoot) {
      const resolved = await resolveTaskRepoRoot(patch.repoRoot);
      if (!resolved.ok) return c.json({ error: resolved.error }, 400);
      // Assigned in place rather than spread as `{...patch, repoRoot}`: that spread names
      // the key even when it is undefined, and `isAnnotationOnlyUpdate` counts KEYS - so a
      // priority-only patch would look like it touched the repo and get refused on any
      // task that had already been dispatched.
      patch.repoRoot = resolved.repoRoot;
    }
    // The secondaries are resolved whenever the patch NAMES them, against whichever root
    // the task ends up with. Unlike the primary above there is no "did it move" shortcut:
    // this key is only ever present because the operator edited the repo set, so there is
    // no untouched value to protect from a re-check.
    if (patch.extraRepoRoots !== undefined) {
      const primary = patch.repoRoot ?? existing?.repoRoot;
      if (!primary) return c.json({ error: "no such task" }, 404);
      const resolved = await resolveTaskExtraRepoRoots(primary, patch.extraRepoRoots);
      if (!resolved.ok) return c.json({ error: resolved.error }, 400);
      patch.extraRepoRoots = resolved.repoRoots;
    }
    if (existing) {
      const workflowId =
        patch.workflowId === undefined ? existing.workflowId : patch.workflowId;
      if (workflowId) {
        const manager = workflowManager();
        if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
        const blocked = manager.workflowSelectionBlock(workflowId);
        if (blocked) return c.json(workflowLaunchRefusal(blocked), 409);
      }
    }
    const r = await tasks.update(id, patch, { backlogOnly });
    // Call sign: the operator naming (or renaming) a task's agent themselves.
    if (r.ok && patch.callSign && patch.callSign !== existing?.callSign && achievementOperatorRequest(c)) {
      noteAchievementSignal({ type: "achieved", key: "call-sign" });
    }
    if (r.ok && mcpResponse) {
      const projectMcpTask = (task: Task) => {
        if (!featureEnabled(WORK_STREAMS_FLAG_ID)) {
          const { workStreamId: _omitted, ...withoutWorkStream } = task;
          return withoutWorkStream;
        }
        return { ...task, workStreamId: task.workStreamId ?? null };
      };
      return c.json({
        ...r,
        ...(r.task ? { task: projectMcpTask(r.task) } : {}),
        ...(r.before ? { before: projectMcpTask(r.before) } : {}),
      }, 200);
    }
    return c.json(r, r.ok ? 200 : r.error === "no such task" ? 404 : 409);
  }

  /**
   * The operator's "New call sign" for an ordinary task that still holds a voice practice call
   * sign from before the names were reserved: it takes a fresh automatic name, or none when no
   * distinctive one is free (`TaskManager.replacePracticeCallSign`). Nothing calls this on its
   * own, so no agent is renamed mid-work unless the operator asks. 404 for no such task, 409 for
   * one that holds no practice name or cannot be changed.
   */
  app.post("/api/tasks/:id/call-sign/replace", async (c) => {
    const r = await tasks.replacePracticeCallSign(c.req.param("id"));
    return c.json(r, r.ok ? 200 : r.error === "no such task" ? 404 : 409);
  });

  /**
   * File this backlog task as an item in the external tracker a configured source points
   * at - the one outward write in the task-sources feature.
   *
   * The task STAYS in the backlog. Nothing is dispatched, nothing is provisioned, and the
   * only change to the row is that it now carries the ref of the item that was created for
   * it, which is what the modal renders as a link.
   *
   * The status codes are the contract, and the 502/504 split is the load-bearing part of
   * it - the same reading `POST /api/sessions/:id/open-file` takes, for the same reason:
   *
   *   400 the request could never work (bad body; a kind with no outward verb)
   *   404 no such task, or no such task source
   *   409 a state conflict the operator can see and resolve - not backlog, already linked,
   *       a source bound to a different repo, a push already running, or a task that moved
   *       while `gh` was running (that last one CREATED the item and says so)
   *   502 the tracker refused. Nothing was published, so retrying is safe.
   *   504 the outcome is unknown. The item MAY exist, so retrying may file a duplicate -
   *       the body carries `outcomeUnknown: true` so a caller can drop its retry
   *       affordance rather than having to parse the sentence.
   *
   * A 200 returns the updated `Task`, like its dispatch/assign/complete siblings, so the
   * caller reads the new `source` off the reply instead of racing the `task_upsert` event.
   */
  app.post("/api/tasks/:id/push", async (c) => {
    const parsed = await parseBody(c, PushTaskSchema);
    if (!parsed.ok) return parsed.res;
    const task = tasks.get(c.req.param("id"));
    if (!task) return c.json({ error: "no such task" }, 404);
    const inst = taskSourceById(parsed.data.sourceId);
    if (!inst) return c.json({ error: "no such task source" }, 404);
    const r = await pushTask(inst, task, tasks);
    if (r.ok) return c.json(r.task);
    switch (r.kind) {
      case "unpushable":
        return c.json({ error: r.error }, 400);
      case "conflict":
        return c.json({ error: r.error }, 409);
      case "upstream":
        return c.json({ error: r.error }, 502);
      // Flagged as well as worded. The sentence is what a human reads; the flag is what a
      // client branches on, and this is the one failure a client must not offer to retry.
      case "unknown-outcome":
        return c.json({ error: r.error, outcomeUnknown: true }, 504);
    }
  });

  /**
   * Whether this request may lift the operator's launch hold (`overridePauseHold`): only the
   * operator's own, by the same test the pause routes apply. An agent holding the daemon token
   * can call any of these routes directly, so a flag in the body is never trusted on its own.
   */
  const mayOverridePauseHold = (c: Context): boolean => sessionControlCallerRefusal(c) === null;

  async function dispatchSavedTask(c: Context, id: string, caller: "dashboard" | "agent" = "dashboard") {
    const parsed = await parseBody(c, DispatchBacklogTaskSchema);
    if (!parsed.ok) return parsed.res;
    const refused = taskWorkflowDispatchRefusal(tasks.get(id));
    if (refused) return c.json(refused.body, refused.status);
    // An agent may not lift the operator's launch hold for itself: the pause is the operator's,
    // unlike `overrideDisabled`, which the MCP tool documents as the agent's to set. Checked at
    // this boundary, not only on the MCP route: the dashboard route is reachable with the token.
    const before = tasks.get(id);
    const r = await tasks.dispatch(id, {
      ...parsed.data,
      overridePauseHold: parsed.data.overridePauseHold && caller === "dashboard" && mayOverridePauseHold(c),
      operatorRequest: caller === "dashboard" && sessionControlCallerRefusal(c) === null,
    });
    if (!r.ok) {
      return c.json({ error: r.error }, r.error === "no such task" ? 404 : 409);
    }
    noteAutopilotDispatch(c, before);
    return c.json(r.task!);
  }

  app.post("/api/tasks/:id/dispatch", (c) => dispatchSavedTask(c, c.req.param("id")));

  /**
   * Standing orders, autopilot path: Foreman's backlog autopilot is the only Foreman caller of
   * the dispatch and assign routes, and it declares itself on every request. A task that opted
   * into the autopilot and was started by it is remembered, and its merge is Standing orders.
   */
  function noteAutopilotDispatch(c: Context, task: Task | undefined): void {
    if (!task || task.enabled === false || !foremanDeclaredRequest(c) || isTourDemoTask(task)) return;
    noteAchievementSignal({ type: "autopilot-dispatch", taskId: task.id });
  }

  app.post("/api/tasks/:id/pipeline/readiness", async (c) => {
    const r = await tasks.recheckPipelineReadiness(c.req.param("id"));
    if (!r.ok) {
      return c.json({ error: r.error }, r.error === "no such task" ? 404 : 409);
    }
    return c.json(r.task!);
  });

  app.post("/api/tasks/:id/pipeline/start", async (c) => {
    const r = await tasks.startPipelineAfterReadiness(c.req.param("id"));
    if (!r.ok) {
      return c.json({ error: r.error }, r.error === "no such task" ? 404 : 409);
    }
    return c.json(r.task!);
  });

  const pipelineRecoveryResponse = (
    c: Context,
    result: Awaited<ReturnType<TaskManager["retryPipelineAttempt"]>>,
  ) => {
    if (result.ok) return c.json(result.task);
    const status = result.error === "no such task"
      ? 404
      : result.code === "provider_outcome_unknown"
        ? 504
        : result.code === "provider_failure"
          ? 502
        : result.code === "host_launch_failure"
          ? 500
          : result.code === "readiness_blocked" || result.code === "unsupported_provider"
            ? 422
            : 409;
    return c.json(
      { error: result.error, code: result.code, ...(result.outcomeUnknown ? { outcomeUnknown: true } : {}) },
      status,
    );
  };

  app.post("/api/tasks/:id/pipeline/retry", async (c) => {
    const parsed = await parseBody(c, PipelineRetrySchema);
    if (!parsed.ok) return parsed.res;
    return pipelineRecoveryResponse(c, await tasks.retryPipelineAttempt(c.req.param("id"), parsed.data));
  });

  app.post("/api/tasks/:id/pipeline/successor/refresh", async (c) => {
    const parsed = await parseBody(c, PipelineRetrySchema);
    if (!parsed.ok) return parsed.res;
    return pipelineRecoveryResponse(c, await tasks.refreshPipelineSuccessor(c.req.param("id"), parsed.data));
  });

  app.post("/api/tasks/:id/pipeline/successor/adopt", async (c) => {
    const parsed = await parseBody(c, PipelineAdoptSuccessorSchema);
    if (!parsed.ok) return parsed.res;
    return pipelineRecoveryResponse(c, await tasks.adoptPipelineSuccessor(c.req.param("id"), parsed.data));
  });

  app.post("/api/tasks/:id/pipeline/abandon", async (c) => {
    const parsed = await parseBody(c, PipelineSettlementSchema);
    if (!parsed.ok) return parsed.res;
    return pipelineRecoveryResponse(
      c,
      await tasks.settlePipelineCommission(c.req.param("id"), parsed.data, "abandon"),
    );
  });

  app.post("/api/tasks/:id/pipeline/cancel", async (c) => {
    const parsed = await parseBody(c, PipelineSettlementSchema);
    if (!parsed.ok) return parsed.res;
    return pipelineRecoveryResponse(
      c,
      await tasks.settlePipelineCommission(c.req.param("id"), parsed.data, "cancel"),
    );
  });

  // Assign a backlog task to an already-running agent. A refusal here is a 409, not a
  // 500: every way it fails (task already dispatched, agent busy, agent in another
  // repo, pane locked) is a state conflict the operator can see and resolve on the
  // board - and in none of them was anything typed at the agent.
  //
  // "The handover would discard something" is one of those refusals, and it carries a
  // `resetConfirm` breakdown for the caller to render. Answering it is a re-POST with
  // `confirmReset`, not a second preview route: one round trip, and no window between
  // reading the loss and acting on it in which the loss can change.
  app.post("/api/tasks/:id/assign", async (c) => {
    const parsed = await parseBody(c, AssignTaskSchema);
    if (!parsed.ok) return parsed.res;
    const id = c.req.param("id");
    const task = tasks.get(id);
    const session = registry.getSession(parsed.data.sessionId);
    if (task && session) {
      const manager = workflowManager();
      if (task.workflowId) {
        if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
        const blocked = manager.dispatchWorkflowBlock(
          task.workflowId,
          session.agent,
          task.repoRoot,
        );
        if (blocked) return c.json(workflowLaunchRefusal(blocked), 409);
      }
      // Explicit None is intent too: it must not be assigned onto a conversation whose
      // existing binding would still run a Workflow after this task completes.
      const conflict = manager?.assignmentWorkflowBlock(task.workflowId, session) ?? null;
      if (conflict) return c.json({ error: conflict }, 409);
    }
    const r = await tasks.assign(id, parsed.data.sessionId, {
      overrideDisabled: parsed.data.overrideDisabled,
      overridePauseHold: parsed.data.overridePauseHold === true && mayOverridePauseHold(c),
      confirmReset: parsed.data.confirmReset,
    });
    if (r.ok) noteAutopilotDispatch(c, task);
    return c.json(r, r.ok ? 200 : r.error === "no such task" ? 404 : 409);
  });

  /**
   * Move one backlog task in the operator's order - the one route that writes a rank.
   *
   * The body names an ANCHOR rather than an index, for the reason `ReorderTaskSchema` gives:
   * an index is a claim about a list the caller last saw, and the daemon's has moved on.
   *
   *   404 no such task, or no such anchor
   *   409 the task is not in the backlog, the anchor is not in the backlog, or the anchor is
   *       the task itself - every one of them a state conflict the operator can see
   *   200 the updated `Task`
   *
   * A 200 returns the moved task, like its dispatch/assign/complete siblings, so the caller
   * reads the new rank off the reply instead of racing its own `task_upsert`.
   */
  app.post("/api/tasks/:id/reorder", async (c) => {
    const parsed = await parseBody(c, ReorderTaskSchema);
    if (!parsed.ok) return parsed.res;
    const r = tasks.reorder(c.req.param("id"), parsed.data);
    if (!r.ok) return c.json({ error: r.error }, r.status);
    return c.json(r.task);
  });

  app.post("/api/tasks/:id/cancel", async (c) => {
    const r = await tasks.cancel(c.req.param("id"));
    return c.json(r, r.ok ? 200 : r.error === "no such task" ? 404 : 409);
  });

  // Put a cancelled/failed task back into the backlog so it can run again. A refusal is a
  // 404 when the task is gone and a 409 when it is in a state that cannot be re-filed (a
  // done task, a live one) - a state conflict the operator can see, exactly like assign.
  app.post("/api/tasks/:id/reschedule", async (c) => {
    const parsed = await parseBody(c, RescheduleTaskSchema);
    if (!parsed.ok) return parsed.res;
    const r = await tasks.reschedule(c.req.param("id"));
    return c.json(r, r.ok ? 200 : r.error === "no such task" ? 404 : 409);
  });

  // Send a dispatched task back to the backlog from its own session: a live one is cancelled
  // first, a stopped one is re-filed as it stands. The same status mapping as reschedule, so
  // a done task, a chat task, or a Pipeline commission is a 409 the operator can read.
  app.post("/api/tasks/:id/requeue", async (c) => {
    const parsed = await parseBody(c, RequeueTaskSchema);
    if (!parsed.ok) return parsed.res;
    const r = await tasks.requeue(c.req.param("id"));
    return c.json(r, r.ok ? 200 : r.error === "no such task" ? 404 : 409);
  });

  // Free a terminal task's leftover worktree/agent, keeping its status + outcome.
  app.post("/api/tasks/:id/reclaim", async (c) => {
    const r = await tasks.reclaim(c.req.param("id"));
    return c.json(r, r.ok ? 200 : 404);
  });

  app.post("/api/tasks/:id/complete", async (c) => {
    const parsed = await parseBody(c, CompleteTaskSchema);
    if (!parsed.ok) return parsed.res;
    let t;
    try {
      // Awaited now: a scout's completion waits for its durable archive to be published and
      // verified, so the modal that called this stays open until the evidence exists rather
      // than reporting `done` over a report that was never captured.
      t = await tasks.complete(
        c.req.param("id"),
        parsed.data.outcome,
        parsed.data.outcomeUrl,
        parsed.data.satisfyDependents,
        parsed.data.requireStopped,
        parsed.data.confirmIncompleteScout,
      );
    } catch (error) {
      if (error instanceof TaskStatusConflictError) return c.json({ error: error.message }, 409);
      // The task is untouched and its checkout is intact, so this is a conflict the caller can
      // fix and retry - and it carries every problem rather than one, because the fix is
      // usually several paths at once. 422 would read as "malformed request"; the request was
      // fine, the world was not ready.
      if (error instanceof ScoutArchiveNotReadyError) {
        return c.json({
          error: error.message,
          problems: error.problems,
          confirmIncompleteScout: true,
        }, 409);
      }
      throw error;
    }
    if (!t) return c.json({ error: "no such task" }, 404);
    return c.json({ ...t, sessionClosureRequested: !episodeForTask(t) && taskHasWorktrees(t) && t.sessionId !== null });
  });

  app.delete("/api/tasks/:id", async (c) => {
    const r = await tasks.remove(c.req.param("id"));
    return c.json(r, r.ok ? 200 : r.error === "no such task" ? 404 : 409);
  });

  /**
   * Inspect provider-native close options and prior recoverable state before deleting a
   * source-linked backlog task. Read-only, operator-only, behind the preview flag (while
   * keeping existing pending recovery rows accessible even if the preview is later disabled).
   */
  const isOperatorSourceCloseCaller = (c: Context): boolean =>
    sessionControlCallerRefusal(c) === null &&
    (c.req.header("x-mission-operation-actor") ?? "").trim().toLowerCase() !== "foreman";

  app.get("/api/tasks/:id/source-close", async (c) => {
    const id = c.req.param("id");
    if (!featureEnabled(BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID) && !hasPendingTaskSourceCloseRecovery(id)) {
      return disabledFeatureResponse(c, BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID)!;
    }
    if (!isOperatorSourceCloseCaller(c)) {
      return c.json({ error: "Only the operator can inspect external task-source closure." }, 403);
    }
    const task = tasks.get(id);
    if (!task) return c.json({ error: "no such task" }, 404);
    if (task.status !== "backlog") {
      return c.json({ error: `task is ${task.status}, not in the backlog` }, 409);
    }
    if (!task.source) {
      return c.json({ error: "this task is not linked to a task source" }, 409);
    }
    const localOnly = c.req.query("localOnly") === "1";
    return c.json(await inspectTaskSourceClose(task, undefined, { localOnly }));
  });

  /**
   * Operator-authorized one-time close/resolve of a linked task-source item followed by local
   * backlog task deletion. Never deletes the upstream item; keeps the local task on failure
   * or unknown network outcome with durable recovery status.
   *
   *   403 non-operator caller
   *   404 preview flag off (without pending recovery), or no such task
   *   409 task not in backlog, unlinked, unsupported/missing source, or close already running
   *   502 upstream refused (retry-safe; local task preserved with recovery state)
   *   504 upstream outcome unknown (local task preserved; check upstream before retrying)
   */
  app.post(
    "/api/tasks/:id/delete-with-source-close",
    async (c, next) => {
      const id = c.req.param("id");
      const flagOn = featureEnabled(BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID);
      if (!flagOn && !hasAnyTaskSourceCloseRecord(id)) {
        return disabledFeatureResponse(c, BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID)!;
      }
      if (!isOperatorSourceCloseCaller(c)) {
        return c.json({ error: "Only the operator can close external task-source items." }, 403);
      }
      return next();
    },
    bodyLimit({
      maxSize: TASK_SOURCE_DELETE_CLOSE_BODY_MAX_BYTES,
      onError: (c) => c.json({ ok: false, error: "Source-close request is too large" }, 413),
    }),
    async (c) => {
      const id = c.req.param("id");
      const parsed = await parseBody(c, DeleteTaskWithSourceCloseSchema);
      if (!parsed.ok) return parsed.res;
      const r = await deleteTaskWithSourceClose(id, parsed.data, tasks, registry, undefined, {
        requireExistingRecovery: !featureEnabled(BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID),
      });
      if (r.ok) return c.json(r);
      switch (r.kind) {
        case "disabled":
          return disabledFeatureResponse(c, BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID)!;
        case "not_found":
          return c.json({ ok: false, error: r.error, recovery: r.recovery }, 404);
        case "conflict":
        case "unsupported":
          return c.json({ ok: false, error: r.error, recovery: r.recovery }, 409);
        case "upstream":
          return c.json({ ok: false, error: r.error, recovery: r.recovery }, 502);
        case "unknown-outcome":
          return c.json({ ok: false, error: r.error, outcomeUnknown: true, recovery: r.recovery }, 504);
      }
    },
  );

  /** Clear an incomplete delete-close recovery status and keep the backlog task intact. */
  app.delete(
    "/api/tasks/:id/source-close",
    async (c) => {
      const id = c.req.param("id");
      if (!featureEnabled(BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID) && !hasPendingTaskSourceCloseRecovery(id)) {
        return disabledFeatureResponse(c, BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID)!;
      }
      if (!isOperatorSourceCloseCaller(c)) {
        return c.json({ error: "Only the operator can dismiss source-close recovery." }, 403);
      }
      if (!tasks.get(id)) return c.json({ error: "no such task" }, 404);
      const recoveryRevision = c.req.query("recoveryRevision")?.trim() || undefined;
      const r = dismissTaskSourceCloseRecovery(id, registry, recoveryRevision);
      if (!r.ok) return c.json({ ok: false, error: r.error, recovery: r.recovery ?? null }, 409);
      return c.json(r);
    },
  );

  // --- Recurring Missions: schedule catalog, preview, and paginated history ---
  //
  // Thin adapters over the schedule service. Each validates SHAPE through `parseBody`, calls
  // exactly one service method, and maps its durable result to HTTP. No recurrence, policy,
  // or schedule SQL lives here: the service owns that, and under it Phase 1's store. The
  // service is the only schedule writer; the Registry is its live cache and notifier.
  const scheduleService = (): ScheduleService | null => schedules ?? null;

  /** A service validation refusal, carrying the field so the editor can attach the message. */
  const scheduleValidationFailure = (c: Context, error: ScheduleValidationError) =>
    c.json({ error: error.message, field: error.field }, 400);

  // MCP aliases share the dashboard handlers and daemon-owned validation.
  const scheduleMcpAuth: MiddlewareHandler = async (c, next) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    await next();
  };
  app.use("/mcp/schedules", scheduleMcpAuth);
  app.use("/mcp/schedules/*", scheduleMcpAuth);

  const listScheduleCatalog = (c: Context) => {
    const svc = scheduleService();
    if (!svc) return c.json({ error: "Schedule service unavailable" }, 503);
    // Served from the Registry, the SAME live collection the SSE snapshot carries, so a GET
    // and a reconnect return byte-identical catalogs. Non-archived schedules only.
    return c.json(registry.listSchedules());
  };
  app.get("/api/schedules", listScheduleCatalog);
  app.get("/mcp/schedules", listScheduleCatalog);

  // Archived missions are out of the live catalog and out of the SSE snapshot. This is the
  // one place they are listed, read on demand when the operator opens the Archived filter.
  app.get("/api/schedules/archived", (c) => {
    const svc = scheduleService();
    if (!svc) return c.json({ error: "Schedule service unavailable" }, 503);
    return c.json(svc.listArchived());
  });

  // Preview is a READ: no schedule, revision, occurrence, or task is written and no
  // ServerEvent is emitted. It forwards the WHOLE definition and the service runs the same
  // validation save does - cadence, name, title, intent, and repo-root resolution - so the
  // browser can never preview a definition the save route would then refuse.
  const previewScheduleDefinition = async (c: Context) => {
    const svc = scheduleService();
    if (!svc) return c.json({ error: "Schedule service unavailable" }, 503);
    const parsed = await parseBody(c, SchedulePreviewSchema);
    if (!parsed.ok) return parsed.res;
    const d = parsed.data;
    const result = await svc.previewDefinition({
      name: d.name,
      expression: d.expression,
      timezone: d.timezone,
      overlapPolicy: d.overlapPolicy,
      missedPolicy: d.missedPolicy,
      completionPolicy: d.completionPolicy,
      template: d.template,
      after: d.after,
      count: d.count,
      sleepStartedAt: d.sleepStartedAt,
      resumedAt: d.resumedAt,
      excludeScheduleId: d.excludeScheduleId,
    });
    // A definition the shape layer passed but the service rejects (a bad IANA zone, a
    // sub-hour interval, a non-repository root) returns `ok:false` with the offending field -
    // a 400, not a 500.
    return result.ok ? c.json(result) : scheduleValidationFailure(c, result.error);
  };
  app.post("/api/schedules/preview", previewScheduleDefinition);
  app.post("/mcp/schedules/preview", previewScheduleDefinition);

  const createScheduleDefinition = async (c: Context) => {
    const svc = scheduleService();
    if (!svc) return c.json({ error: "Schedule service unavailable" }, 503);
    const parsed = await parseBody(c, CreateScheduleSchema);
    if (!parsed.ok) return parsed.res;
    const d = parsed.data;
    // The service canonicalizes cadence and repo root and returns the canonical schedule.
    // `executionMode` / `runnerId` are validated by the schema but not forwarded: V1 pins them.
    const result = await svc.create({
      name: d.name,
      expression: d.expression,
      timezone: d.timezone,
      overlapPolicy: d.overlapPolicy,
      missedPolicy: d.missedPolicy,
      completionPolicy: d.completionPolicy,
      template: d.template,
      enabled: d.enabled,
    });
    return result.ok ? c.json(result.schedule, 201) : scheduleValidationFailure(c, result.error);
  };
  app.post("/api/schedules", createScheduleDefinition);
  app.post("/mcp/schedules", createScheduleDefinition);

  const updateScheduleDefinition = async (c: Context) => {
    const svc = scheduleService();
    if (!svc) return c.json({ error: "Schedule service unavailable" }, 503);
    const parsed = await parseBody(c, UpdateScheduleSchema);
    if (!parsed.ok) return parsed.res;
    const existing = svc.get(c.req.param("id") ?? "");
    if (!existing) return c.json({ error: "no such schedule" }, 404);
    // An archived schedule is present but out of the catalog: it cannot be edited, and that
    // is a 404 (no editable schedule under this id), not a validation 400.
    if (existing.archivedAt !== null) return c.json({ error: "this schedule is archived" }, 404);
    const d = parsed.data;
    const result = await svc.update(existing.id, {
      name: d.name,
      expression: d.expression,
      timezone: d.timezone,
      overlapPolicy: d.overlapPolicy,
      missedPolicy: d.missedPolicy,
      completionPolicy: d.completionPolicy,
      template: d.template,
    });
    return result.ok ? c.json(result.schedule) : scheduleValidationFailure(c, result.error);
  };
  app.post("/api/schedules/:id/update", updateScheduleDefinition);
  // Copilot's `update_schedule`. Only Copilot's own live session may edit a mission over MCP: every
  // other session edits missions on the Missions page, so the route checks the caller rather than
  // resting on which servers list the tool.
  app.post("/mcp/schedules/:id/update", async (c) => {
    if (!copilotCaller(c, registry)) {
      return c.json({ error: "Only Copilot's own live session can edit a recurring mission through MCP. Edit it on the Missions page." }, 403);
    }
    return updateScheduleDefinition(c);
  });

  const setScheduleEnabledRoute = async (c: Context) => {
    const svc = scheduleService();
    if (!svc) return c.json({ error: "Schedule service unavailable" }, 503);
    const parsed = await parseBody(c, SetScheduleEnabledSchema);
    if (!parsed.ok) return parsed.res;
    const existing = svc.get(c.req.param("id") ?? "");
    if (!existing) return c.json({ error: "no such schedule" }, 404);
    if (existing.archivedAt !== null) return c.json({ error: "this schedule is archived" }, 404);
    // The service recomputes the cursor from the resume instant (enabling) or clears it
    // (pausing); the route never does date math.
    const result = await svc.setEnabled(existing.id, parsed.data.enabled);
    return result.ok ? c.json(result.schedule) : scheduleValidationFailure(c, result.error);
  };
  app.post("/api/schedules/:id/set-enabled", setScheduleEnabledRoute);
  app.post("/mcp/schedules/:id/set-enabled", setScheduleEnabledRoute);

  // Run now works while paused and leaves the cron cursor untouched (see the service). The
  // occurrence it returns carries its own terminal status, so an overlap skip or a failed
  // fire-time repo check is a 200 with that outcome rather than an HTTP error.
  app.post("/api/schedules/:id/run-now", async (c) => {
    const svc = scheduleService();
    if (!svc) return c.json({ error: "Schedule service unavailable" }, 503);
    const parsed = await parseBody(c, RunScheduleNowSchema);
    if (!parsed.ok) return parsed.res;
    const existing = svc.get(c.req.param("id"));
    if (!existing) return c.json({ error: "no such schedule" }, 404);
    if (existing.archivedAt !== null) return c.json({ error: "this schedule is archived" }, 404);
    const result = await svc.runNow(existing.id);
    // After the pre-checks above, a refusal is a claim race or an unreadable revision - a
    // state conflict the operator can retry, i.e. a 409.
    return result.ok
      ? c.json({ occurrence: result.occurrence, schedule: result.schedule })
      : c.json({ error: result.error }, 409);
  });

  // Archive is idempotent and removes the schedule from the live catalog ONLY after the
  // durable archive write: the service notifies `remove` post-commit, which emits
  // `schedule_remove`. Direct occurrence history stays reachable afterwards.
  const archiveScheduleRoute = async (c: Context) => {
    const svc = scheduleService();
    if (!svc) return c.json({ error: "Schedule service unavailable" }, 503);
    const parsed = await parseBody(c, ArchiveScheduleSchema);
    if (!parsed.ok) return parsed.res;
    const schedule = await svc.archive(c.req.param("id") ?? "");
    return schedule ? c.json(schedule) : c.json({ error: "no such schedule" }, 404);
  };
  app.post("/api/schedules/:id/archive", archiveScheduleRoute);
  app.post("/mcp/schedules/:id/archive", archiveScheduleRoute);

  // Unarchive returns the mission to the live catalog PAUSED (an upsert after the durable
  // write); Resume is a separate, explicit step. Idempotent on a live mission.
  app.post("/api/schedules/:id/unarchive", async (c) => {
    const svc = scheduleService();
    if (!svc) return c.json({ error: "Schedule service unavailable" }, 503);
    const parsed = await parseBody(c, UnarchiveScheduleSchema);
    if (!parsed.ok) return parsed.res;
    const schedule = await svc.unarchive(c.req.param("id"));
    return schedule ? c.json(schedule) : c.json({ error: "no such schedule" }, 404);
  });

  // Delete is permanent and works on a live or an archived mission. The service serializes
  // it with the scheduler and emits `schedule_remove` only after the durable delete. Tasks
  // the mission filed are untouched; a deep link from one then finds no schedule (404).
  // It is the operator's alone, by the test the inbox's operator-only controls use: a request
  // carrying an agent's marks is refused before anything is read or removed.
  const deleteScheduleRoute = async (c: Context) => {
    if (reviewOperatorActor(c) !== "human") {
      return c.json({ error: "Only the operator can delete a recurring mission" }, 403);
    }
    const svc = scheduleService();
    if (!svc) return c.json({ error: "Schedule service unavailable" }, 503);
    const parsed = await parseBody(c, DeleteScheduleSchema);
    if (!parsed.ok) return parsed.res;
    const id = c.req.param("id");
    if (!id) return c.json({ error: "no such schedule" }, 404);
    const result = await svc.delete(id);
    return result
      ? c.json({ id, deleted: true, ...result })
      : c.json({ error: "no such schedule" }, 404);
  };
  app.post("/api/schedules/:id/delete", deleteScheduleRoute);

  // Occurrence history is page-oriented and fetched on demand, never in the SSE snapshot.
  // The page carries the schedule INCLUDING an archived one, so a generated task can still
  // deep-link to its run history after the schedule has left the catalog.
  app.get("/api/schedules/:id/occurrences", (c) => {
    const svc = scheduleService();
    if (!svc) return c.json({ error: "Schedule service unavailable" }, 503);
    const query = ScheduleHistoryQuerySchema.safeParse({
      before: c.req.query("before"),
      limit: c.req.query("limit"),
    });
    // An unparseable cursor or an out-of-range limit is refused, not clamped: paging through
    // the wrong window silently is worse than a 400 the caller can see.
    if (!query.success) return c.json({ error: query.error.message }, 400);
    const page = svc.history(c.req.param("id"), {
      before: query.data.before ?? null,
      limit: query.data.limit ?? SCHEDULE_HISTORY_DEFAULT_LIMIT,
    });
    return page ? c.json(page) : c.json({ error: "no such schedule" }, 404);
  });

  return app;
}

export { hostIsLoopback } from "./loopback.ts";

/**
 * What a write into somebody's session is attributed to.
 *
 * The prompt origin is a DECLARATION by the caller, and it is treated as one: a
 * `foreman`-marked send earns `declared`, never `owner`. The app's own operation headers can
 * raise a human send to `app_context`, which is as strong as a request can get - P0's rule
 * that `owner` is unreachable from a request holds here exactly as it does for the telemetry
 * controls. A user-role message is not proof of a human sender, which is why this reads the
 * origin rather than assuming one.
 */
function promptActor(
  origin: ReviewActor | "workflow" | "session",
  headers: { get(name: string): string | null },
): TelemetryActor {
  const context = resolveOperationContext(headers);
  if (origin === "session" || origin.startsWith("session:")) return { kind: "agent", origin: "mcp", basis: "declared" };
  if (context.actor.kind !== "unknown" && context.actor.kind !== origin) {
    return { kind: "unknown", origin: context.actor.origin, basis: "unknown" };
  }
  if (origin === "foreman") return { kind: "foreman", origin: "mcp", basis: "declared" };
  if (origin === "workflow") return { kind: "workflow", origin: "daemon", basis: "declared" };
  return { kind: "human", origin: "dashboard", basis: context.actor.basis };
}

/**
 * One answered driver question, on whichever of the four seams settled it.
 *
 * Extracted rather than repeated because all four ask exactly the same question of exactly
 * the same facts, and four copies is four chances for one of them to start recording a
 * refusal as an answer.
 */
function observeQuestionResponse(
  session: Session,
  delivered: boolean,
  by: ReviewActor | "workflow" | "session",
  headers: { get(name: string): string | null },
): void {
  observeSessionOperation({
    session,
    operation: "question_response",
    outcome: delivered ? "delivered" : "refused",
    actor: promptActor(by, headers),
    operationId: resolveOperationContext(headers).operationId ?? undefined,
  });
}
