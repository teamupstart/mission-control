import type { SessionRemoteControl } from "@shared/remote-control.ts";
import { managedTransferSource, managedEpisode, activeManagedEpisodes, episodeForTask, managedDeparture, witnessEpisodeResume, observeManagedEpisode, witnessManagedLaunch, awaitingReceiptAdoption, managedRestoreState, adoptManagedReceipt } from "./managed-episodes.ts";
import { noteWorktreeUse } from "./worktrees/use-reservation.ts";
import { isStandaloneHandoffRelease, withoutHandoffRestrictions } from "./goal/handoff-restrictions.ts";
import { promptDigest, withRecentPrompt } from "./goal/prompt.ts";
import type { GoalRecentPrompt, MissionReport } from "@shared/types.ts";
import { resolveFeatureFlag, sameFeatureFlagsConfig, type FeatureFlagsConfig } from "@shared/feature-flags.ts";
import { AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, COPILOT_FLAG_ID, EDITABLE_INTENT_FLAG_ID, FOCUSED_INBOX_FLAG_ID, INBOX_TITLE_BAR_FLAG_ID, SYSTEM_NOTIFICATIONS_FLAG_ID, WORKFLOW_INBOX_CARDS_FLAG_ID, OUTCOME_LEDGER_FLAG_ID, PLUGINS_FLAG_ID, RELAYED_GOAL_FLAG, WORK_STREAMS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { SystemNotification } from "@shared/system-notifications.ts";
import type { WorkStreamSnapshot } from "@shared/work-stream.ts";
import type { WorkStreamManager } from "./work-streams/manager.ts";
import { getSessionBoundTask } from "./work-streams/store.ts";
import { EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE, type WorktreeCleanupAttentionState } from "@shared/worktree-automatic-cleanup.ts";
import { whatsNewSnapshot } from "./whats-new.ts";
import { pruneSummarizedUsage } from "./cost-summary/retention.ts";
import type { WhatsNewCard } from "@shared/whats-new.ts";
import { featureEnabled, getFeatureFlagsConfig } from "./feature-flags/index.ts";
import { recordSessionRetroCorrection } from "./outcome-ledger/store.ts";
import type { VoiceRouter } from "./voice/router.ts";
import type { VoiceCard } from "@shared/voice-routing.ts";
import { canonicalVoiceRoster, canonicalVoiceState, VOICE_FLAG, VOICE_FORM_FILL_FLAG, VOICE_SURFACE_PLACEMENT_FLAG, voiceStateOff, type VoiceState } from "@shared/voice.ts";
import type { SpokenName } from "@shared/voice-names.ts";
import { answeringCallSign } from "@shared/voice-practice.ts";
import { voiceStateStore } from "./voice/state.ts";
import { getUiConfig, onUiConfigChanged, publicVoiceUi, storedVoiceUi, voiceIndicatorVersion, voiceSurfacePlacementActive } from "./ui-config.ts";
import { computeInboxFigures, sessionsHoldingAsks, type DaemonInboxFigures, type InboxFiguresInputs } from "./inbox-figures.ts";
import { listAttentionDismissals } from "./attention-dismissals.ts";
import { listAttentionSnoozes } from "./attention-snoozes.ts";
import type { Stall } from "@shared/stall.ts";
import { reportToRead, type ReportItem, type ReportMute } from "@shared/reports.ts";
import {
  INBOX_SUMMARY_MAX_CACHED_GROUPS,
  INBOX_SUMMARY_MAX_RESULT_BYTES,
  type InboxReplyGroupSummary,
  type InboxReplySummarySnapshot,
  type InboxSummaryFallbackReason,
} from "@shared/inbox/automatic-summaries.ts";
import {
  MAX_REPLY_DELIVERY_FAILURES,
  type ReplyMute,
  type ReplyRemovalReason,
  type VoiceReplyDeliveryFailure,
  type VoiceReplyItem,
} from "@shared/voice-replies.ts";
import { agentKeepsWorking, heldBySnoozedPlan, isFiledGate, questionHoldsCompletion } from "@shared/async-input.ts";
import { isInactiveGoalAmendment } from "./goal/relayed-amendment.ts";
import { isInactiveIntentProposal, openIntentProposal } from "./intent/proposals.ts";
import { waitingHandoffChange, waitingInstructions } from "./goal/waiting.ts";
import { canonicalJson, type ShapingConfigView, type ShapingSignInView } from "@shared/shaping.ts";
import { getShapingConfig } from "./shaping/index.ts";
import { NO_UI_PLUGIN_SCREENS, type UiPluginScreens, type UiPluginView } from "@shared/ui-plugins.ts";
import { uiPluginStore } from "./ui-plugins/store.ts";
import { daemonShapingView } from "./shaping/revisions.ts";
import { shaperSignInEnabled, shaperSignIns } from "./shaping/sign-in/index.ts";
import { TASK_KIND_BEHAVIOR, taskHasRepository } from "@shared/task.ts";
import { codeRabbitSummary } from "./db.ts";
import { judgeLatePrompt, judgeTurn, recordAutomatedDelivery, recordPersonDelivery } from "./awaiting-attribution.ts";
import { inspectorSummaryOf } from "@shared/inspector.ts";
import { homeRecord } from "./terminal/home.ts";
import { restoreMissingLoopbackToken } from "./agent-subprocess-env.ts";
import { sessionTransferPage, transferForNote, transferForSource, transferHold, transferRetiredSource,
  adoptedTransferHome, transferSummary, updateSessionTransfer, transferScopeMatches, unresolvedSessionTransfers, type SessionTransfer } from "./session-transfers/store.ts";
import type { SessionTransferPage } from "@shared/session-transfer.ts";
import { EMULATORS } from "./terminal/registry.ts";
import { EMULATOR_IDS } from "@shared/terminal.ts";
import type { PlanPublicationContext } from "@shared/plan-publication.ts";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import { stateDir } from "@shared/harness-runtime.mjs";
import { canRenameTerminal } from "./terminal/registry.ts";
import { isWorkflowRunCard } from "@shared/workflow-v2/cards.ts";
import { workflowListed } from "@shared/workflow-v2/doors.ts";
import { WORKFLOW_STEERING_LIMITS, type WorkflowEngine, type WorkflowSteeringNote } from "@shared/workflow.ts";
import { PERMISSION_MODES, SESSION_AWAITING_LIMITS } from "@shared/types.ts";
import { currentShaping, type TaskShaping } from "@shared/shaping.ts";
import { sessionShapingForReads, taskShapingForReads } from "./shaping/reads.ts";
import { EMPTY_PAUSE_STATE, PAUSED_SESSION_REASON, type PauseState, type SessionPause } from "@shared/pause.ts";
import type {
  AgentType,
  ForemanEpisode,
  ForemanInvite,
  MetaSource,
  FleetCost,
  OrphanedQueueHint,
  PaneDialog,
  PendingTurn,
  SteeredTurn,
  SteerReceipt,
  PermissionMode,
  RateLimits,
  RateLimitWindow,
  RateLimitSource,
  AccountRateLimitWindow,
  PrChecks,
  PrState,
  FileCommentReview,
  FileCommentThread,
  ReviewItem,
  RestoringSession,
  ServerEvent,
  Session,
  SessionContextNotice,
  SessionControlRequestView,
  SessionCost,
  SessionMeta,
  SessionGoal,
  SessionAwaiting,
  SessionBlocker,
  PromptedDirectHandoffKind,
  SessionIntentGuard,
  SessionGoalSummary,
  SessionNote,
  SessionNoteSummary,
  SessionQueue,
  SessionQueueSummary,
  SessionState,
  Task,
  TaskProvisioning,
  TaskSummary,
  ThinkingLevel,
  WorkItem,
  InspectorInspection,
  InspectorSummary,
  RepoPrFeedback,
  InspectionUpdated,
  KeepAwakeStatus,
  RetroSummary,
  SubagentSummary,
  SettingsStatus,
} from "@shared/types.ts";
import type { EnsembleSummary, TaskEnsembleLink } from "@shared/ensemble.ts";
import type { MissionSchedule } from "@shared/schedules.ts";
import { residentRunSummary, type ResidentProfile, type ResidentRunSummary } from "@shared/residents.ts";
import type { StorageHealth } from "@shared/storage-health.ts";
import {
  PIPELINE_CALLER_CREDENTIAL_TTL_MS,
  pipelineCommissionFrameMayReplace,
  pipelineRunKey,
  pipelineRunKeyOf,
  pipelineCommissionKey,
  type PipelineCommission,
  type PipelineCommissionId,
  type PipelineProviderId,
  type PipelineRun,
  type PipelineRunLink,
  type PipelineWorkspaceView,
  type SessionPipelineLink,
} from "@shared/pipeline.ts";
import {
  projectPipelineWorkspace,
  resolvePipelineWorkspace,
  type PipelineWorkspaceResolution,
} from "./pipelines/workspace.ts";
import { EffortLevelSchema } from "@shared/protocol.ts";
import type {
  HookIngest,
  OtlpMetrics,
  PromptedCompletionDisposition,
  PromptedRecoveryClaim,
  PromptedRecoveryDelivery,
  RecordEpisode,
  ResolveEpisode,
  SetGoal,
  ReportAwaitingBody,
  ReportBlockerBody,
  SetNote,
  StatusLineIngest,
  Wrapup,
} from "@shared/protocol.ts";
import { inFlightItem as inFlightItemOf, isTerminalState } from "@shared/queue.ts";
import { noteAwaitsYou } from "@shared/foreman.ts";
import { agentActive, hasBlocker, isAwaiting, lastCompletedWorkGeneration, reportBucket } from "@shared/session.ts";
import { isReviewDismissed as isReviewDismissedByMap } from "@shared/inbox/index.ts";
import { INTENT_CARRIED_OVER_RATIONALE, intentChangedNotice, isIntentProposalReview, type IntentActor, type IntentChangeOrigin, type IntentProposalDetails, type IntentProposalSource, type IntentSurface, type SessionIntentChange } from "@shared/intent.ts";
import { sendIntentNotice } from "./intent/notice.ts";
import { GOAL_ACCEPTED_RATIONALE, GOAL_KEPT_AS_STEERING_RATIONALE, goalLine, isGoalAmendmentReview, isHandoffReleaseOnlyGoal, resolvedSessionIntent, sessionIntentMatches } from "@shared/goal.ts";
import { fullTaskTitle } from "@shared/title.ts";
import { taskHasWorktrees, taskRepoPrSummaries, taskRepoRefs, repoChangeVerdict } from "@shared/task-repos.ts";
import { isActiveTask, isTerminalTask } from "@shared/task-status.ts";
import { isWorkDependency } from "@shared/task-dependency.ts";
import { capabilitiesFor, workQueueBlockedReason } from "@shared/harness-capabilities.ts";
import { canWriteTo, innermostPane, itermPaneToken, muxHandle, paneToken, terminalHomeNames, terminalResourceId, terminalResourceIds, tmuxPaneToken, weztermPaneToken } from "@shared/pane.ts";
import type { EmulatorHandle, MuxHandle, TerminalHandle } from "@shared/terminal.ts";
import type {
  PersonaView,
  SessionAction,
  WorkflowBindingSummary,
  WorkflowCommandView,
  WorkflowRunSummary,
  WorkflowSummary,
} from "@shared/workflow.ts";
import {
  billedEffort,
  effectiveContextWindow,
  isLongContext,
  modelLabel,
  parseContextWindowSize,
} from "@shared/model.ts";
import type { DiscoveredSession, DiscoveryAdmission, DiscoveryAdmit } from "./discovery/correlate.ts";
import { originatingAgent } from "./discovery/hook-origin.ts";
import { getTerminalsConfig } from "./terminals-config.ts";
import type { TerminalEnumeration } from "./terminal/enumerate.ts";
import type { SpawnedHome } from "./terminal/home.ts";
import { launchedSessionMatcher, spawnHasLaunchIdentity, verifiesEmulatorLaunch } from "./terminal/launch-process.ts";
import type {
  RuntimeMetaRead,
  SdkEvent,
  SdkRemoteTurn,
  SdkUsage,
  SessionActivityRead,
  WorkCycleSignal,
} from "./harness/types.ts";
// The one projection of a driver request into the dialog shape every surface already
// renders. Pure and its own module - see `sdk/dialog.ts`.
import { driverDialog } from "./sdk/dialog.ts";
import { listSdkSessions } from "./sdk/store.ts";
import { settingsStatus } from "./settings-status.ts";
import { loadClaudeRateLimits, saveClaudeRateLimits } from "./claude-rate-limit-cache.ts";
import { hooksFor, sessionMessages, transcriptFor } from "./harness/index.ts";
import {
  emptyHookSubagents,
  hookSubagentSummary,
  reduceHookSubagents,
  type HookSubagentState,
} from "./harness/hook-subagents.ts";
import type { HookSpec, SdkTurnFailure } from "./harness/types.ts";
// Who typed a given user turn, reserved at delivery by every non-human sender. Read here so
// a packet this daemon typed is never captured as the human's Goal - see
// `isDaemonAuthoredPrompt`. The CONSUMING reader: one delivery buys one suppression, so the
// same text arriving again is the human retyping it.
import {
  claimHumanEcho,
  claimInjectionEcho,
  expireHumanEchoes,
  injectionFingerprint,
  outstandingAutomatedClaims,
  markHumanEchoCaptured,
  markHumanEchoSeen,
  type HumanEchoClaim,
} from "./injections.ts";
// The live catalog is seeded from the Phase 1 store at boot; it is a read of durable state,
// the same shape as `loadActiveTasks` above. The store never imports the registry, so this
// direct import is cycle-free - unlike ensembles, whose projection is a registered callback
// because it runs per session per sweep.
import { listSchedules as loadActiveSchedules } from "./schedules/store.ts";
import type { SessionGrantScope } from "@shared/residents.ts";
import { listLiveResidentProfiles, listOpenResidentRuns } from "./residents/store.ts";
// The Line's fold. Pure and input-driven (see `line-summary.ts`), so this import brings no
// store with it: everything it reads is gathered by `lineSummaryNow` below.
import type { LineSummary } from "@shared/line.ts";
import { SEVEN_DAY_MS } from "@shared/cost.ts";
import { refreshFleetLedger, type FleetLedgerFigures } from "./fleet-ledger-reader.ts";
import { foldLineSummary, lineSummaryEqual } from "./line-summary.ts";
import { reportCounts } from "./report.ts";
import { getBacklogPlan } from "./backlog.ts";
import { getTaskSourcesConfig } from "./task-sources/config.ts";
import { taskSourceStatuses } from "./task-sources/sweeper.ts";
import { clampPrompt } from "./util/prompt-text.ts";
// The repository's one segment-safe "is this path at or under that one" predicate. Reached
// for rather than re-spelled as a `startsWith`, which would read `.worktrees/add-widgets` as
// living inside `.worktrees/add`.
import { withinRoot } from "./util/repo-doc.ts";
import { gitInfo, gitRemoteUrls, headContainsBranch } from "./util/git.ts";
import { isTaskStartingBranch } from "./git/task-branch.ts";
import {
  clearPendingTurns as clearPendingTurnsDb,
  clearQueue as clearQueueDb,
  deleteQueueItem,
  deleteTask as dbDeleteTask,
  reconcileInterruptedTaskSourceDeleteCloses,
  getQueueItem,
  getQueueRow,
  getSessionGoal,
  getSessionNote,
  listQueueItems,
  listQueueRows,
  listPendingTurns,
  getTask as getDurableTask,
  loadActiveTasks,
  loadResourceHoldingTerminalTasks,
  loadPrPendingTerminalTasks,
  loadPendingReviews,
  loadRecentTerminalTasks,
  loadSessionGoals,
  loadSessionLaunchTurns,
  loadFileCommentReviews,
  loadStandingInstructions,
  loadFileCommentThreads,
  pruneFileCommentThreads,
  pruneSessionGoals,
  pruneSessionLaunchTurns,
  loadSessionNotes,
  loadForemanInvites,
  upsertForemanInvite,
  deleteForemanInvite,
  moveForemanInvite as moveForemanInviteDb,
  pruneForemanInvites as pruneForemanInvitesDb,
  hooksEverSeen,
  lastAgentBinding,
  sessionsBoundToAgents,
  logEvent,
  markWorkCycleActive,
  completeWorkCycle,
  workStartPredatesCompletion,
  bootstrapPromptedConsumedGeneration,
  consumePromptedGeneration as dbConsumePromptedGeneration,
  claimPromptedRecovery as dbClaimPromptedRecovery,
  resolvePromptedRecoveryDelivery as dbResolvePromptedRecoveryDelivery,
  markPromptedHandoffUndelivered as dbMarkPromptedHandoffUndelivered,
  recordAgentBinding,
  rekeyQueue,
  listQueueRowsForCwd,
  countOpenQueueItems,
  pruneDeadQueues,
  pruneEpisodes,
  recordEpisode as dbRecordEpisode,
  resolveEpisode as dbResolveEpisode,
  episodesFor,
  firstWorkEpisodePromptAfter,
  prsOpenedSince,
  pruneUsageSources,
  noteOtelExportSeen,
  recordDriverSessionUsage,
  reorderQueueItems,
  sdkOwnedNoteKey,
  sessionCostFor,
  taskIdForSession as dbTaskIdForSession,
  bindTaskWorkEpisode as dbBindTaskWorkEpisode,
  recordTaskWorkEpisodeHead,
  recordTaskRepoChanges,
  clearClosedCompletedPr,
  deleteHistoricalTaskWorkEpisodeBinding,
  deleteSessionWorkEpisode,
  deleteSessionWorkEpisodeWithOwnership,
  deleteWorkEpisodePrompts,
  historicalTaskWorkEpisodeBindings,
  historicalTaskWorkEpisodeBindingsForTask,
  rebindPendingSessionWorkEpisodeWithDependencies,
  replaceSessionWorkEpisode,
  replaceSessionWorkEpisodeWithDependencies,
  bindInitialSdkOperatorRequests,
  bindOperatorDispatchIdentity,
  sessionWorkEpisodeFor,
  taskWorkEpisodeForSession,
  taskWorkEpisodeForTask,
  taskAutomaticCleanupSummaries,
  taskResidentRestartSummaries,
  systemResidentTaskIds,
  withSystemResidentMark,
  taskSessionClosureForSession,
  getTaskSessionClosure,
  listTaskSessionClosures,
  retireTaskSessionClosure,
  taskHasPrCarryingBinding,
  updateWorkEpisodePr,
  syncTaskWorkEpisodeBranch,
  adoptMergedCreatedPrimaryPr,
  updateHistoricalTaskWorkEpisodePr,
  primaryRepoPrForTask,
  recordWorkEpisodeRepoPr,
  retargetInspectorPrCheckout,
  taskReposFor,
  workEpisodeRepoPr,
  workEpisodeRepoPrsForTask,
  managedTasksAwaitingPrMerge,
  recordManagedPrObservation,
  recordWorkEpisodeCreatedPr,
  unresolvedSiblingPrsForTask,
  unadoptedCreatedPrsForTask,
  createdPrOwnedByEpisode,
  stackHoldsTaskCompletion,
  stackDecisionPrsForTask,
  workEpisodeSiblingPrsForTask,
  isSameSessionStackPr,
  markWorkEpisodeSiblingPrMerged,
  markWorkEpisodeSiblingPrClosed,
  reopenWorkEpisodeSiblingPr,
  closedSiblingPrsForTask,
  pullRequestKey,
  openStackCreationsForEpisode,
  gitHubRepoKeys,
  workCycleFor as dbWorkCycleFor,
  hasDeliveredSpokenHold,
  workCycleForBoundSession,
  upsertQueue,
  upsertQueueItem,
  upsertSessionGoal,
  upsertSessionGoalWithSteering,
  upsertSessionGoalWithSteeringNotes,
  inSessionGoalTransaction,
  insertSessionIntentChange,
  newestTaskIntentChange,
  firstSessionIntentChange,
  type NewSessionIntentChange,
  readSessionGoalSteering,
  isSessionGoalSteering,
  pruneSessionGoalSteering,
  upsertSessionLaunchTurn,
  deleteSessionLaunchTurn,
  moveSessionLaunchTurn,
  deleteStandingInstructions,
  insertStandingInstructions,
  moveStandingInstructions,
  pruneStandingInstructions as pruneStandingInstructionsDb,
  loadLaunchWorkUnits,
  upsertLaunchWorkUnit,
  deleteLaunchWorkUnit,
  moveLaunchWorkUnit,
  pruneLaunchWorkUnits as pruneLaunchWorkUnitsDb,
  type LaunchWorkUnitRecord,
  loadSessionBlockers,
  upsertSessionBlocker,
  deleteSessionBlocker,
  moveSessionBlocker,
  touchSessionBlockersHeld,
  type SessionBlockerRecord,
  loadSessionAwaitings,
  upsertSessionAwaiting,
  deleteSessionAwaiting,
  moveSessionAwaiting,
  type SessionAwaitingRecord,
  type StandingInstructionsSnapshot,
  upsertSessionNote,
  upsertTask as dbUpsertTask,
  commitTaskShaping as dbCommitTaskShaping,
  rekeyTaskLaunch as dbRekeyTaskLaunch,
  openDb,
  taskShapingRecord as dbTaskShapingRecord,
  taskShapingState as dbTaskShapingState,
  storedTaskWorkUnitId,
  inTransaction,
  upsertUsageCell,
  loadInspectorInspection,
  loadInspectorInspections,
  hasHumanResolvedReview,
  markWorkEpisodeMerged,
  type TaskDependencyRewrite,
  recordWorkEpisodePrompt,
  workEpisodePromptIdentities,
  getInspectorPr as getInspectorPrRow,
  readCarriedMergeLanding,
  loadIntentStopAsking,
  loadIntentStopAskingTaskIds,
  recordRetroStarted,
  loadRetroStartedSessionIds,
  forgetRetroStarted,
  retroTaskIdForSession,
  retroStartSessionsLinkedTo,
} from "./db.ts";
// The ONE telemetry call in this file, and deliberately so: everything else Phase 3 needs
// from the Registry arrives through the event stream it already publishes. This is the
// exception because the driver's per-turn usage never reaches that stream - it is written
// straight to the ledger here - and observing it anywhere else would either miss it or
// re-read it from a source that cannot deduplicate.
import { observeUsageRecorded } from "./telemetry/index.ts";
import type { ForemanInviteRow, SessionWorkEpisode, TaskWorkEpisodeBinding, UsageCol } from "./db.ts";
import {
  launchEchoFingerprint,
  launchTextFingerprint,
  type LaunchTurnMarker,
} from "./launch-presentation.ts";
import type { RepoTaskSkillRecord, StandingInstructionsDelivery } from "@shared/standing-instructions.ts";
import type { SettingsRestoredEvent } from "@shared/settings-backups.ts";
import { refreshScoutPromptTitle } from "./scouts/prompt-journal.ts";
import { unref } from "./util/timers.ts";
import { getInspectorConfig } from "./inspector/config.ts";
import { recoveryPr } from "./foreman/ship-shepherd.ts";
import { getForemanConfig } from "./foreman/config.ts";
import { readStackStanding } from "./stacking/delivery.ts";
import { stackBrokenReason, type StackStanding } from "@shared/stacking.ts";
import type { InspectorPr as StackRow } from "@shared/types.ts";
import { parsePrUrl } from "./inspector/github.ts";
import { retroSummary } from "./retro-summary.ts";
import { pruneDelegatedTurns } from "./delegated-turns.ts";
import { prunePluginMessages } from "./ui-plugins/messages.ts";
import { pruneExpiredSpokenTurns, spokenLedger } from "./delivery-ledgers.ts";
import { emittedWorkUnitId, isWorkUnitId } from "@shared/work-unit.ts";
import { pruneTerminalLaunchWarnings, restoreTerminalLaunchWarning } from "./terminal-launch-warnings.ts";
import { bindSessionBundleSighting } from "./skills/session-bundle.ts";
import { takeTerminalLaunchWorkUnit, type TerminalLaunchWorkUnit } from "./terminal-launch-work-units.ts";
import { typedByWorkflowV2 } from "./workflows-v2/store.ts";
import { claimReviewDeliveryEcho, expireReviewDeliveryEchoes, pruneReviewDeliveries } from "./review-deliveries.ts";

/**
 * A pull request a session's agent was PROVEN to have just opened, carried to whoever
 * is keeping the adoption ledger. Everything but `url` is context for that row: which
 * session, and which checkout to run `gh` from later.
 */
export interface PrOpened {
  url: string;
  sessionId: string;
  /**
   * The session's agent id once bound, which is its note key and survives the synthetic id
   * re-minting on restart. Null before it binds: the synthetic id would stop matching then.
   */
  noteKey: string | null;
  cwd: string | null;
  repoRoot: string | null;
}

/** A driver-run session's conversation was compacted. See `Registry.onCompacted`. */
export interface SessionCompacted {
  sessionId: string;
}

/** A driver-run session's turn ended. See `Registry.onDriverTurnDone`. */
export interface DriverTurnDone {
  sessionId: string;
  /** Why the provider ended it early, or null for an ordinary end. */
  failure: SdkTurnFailure | null;
}

/** One pending turn's bytes positively reached the agent. See `Registry.onTurnDelivered`. */
export interface TurnDelivered {
  sessionId: string;
  /** The `pending_turns` row id returned by `submit()`. */
  turnId: string;
  /** The operator's own words, when a person wrote the turn rather than the daemon. */
  humanText?: string;
  deliveredAt: number;
  /** For a spoken message, the work-cycle generation observed at handoff. */
  spoken?: { generation: number; awaitingRead?: boolean };
}

/** Daemon-minted authority for the interval before a managed Pipeline host is registered. */
export interface ManagedPipelineLaunch {
  taskId: string;
  sessionId: string;
  cwd: string;
}

/** In-process handoff between provider run reservation and task cancellation. */
interface PipelineEngineerReservationBoundary {
  cancelRequested: boolean;
  reservationSettled: boolean;
  reservation: Promise<boolean>;
  settleReservation: (bound: boolean) => void;
  cancellationSettled: boolean;
  cancellation: Promise<void>;
  settleCancellation: () => void;
}

/** Capability-backed identity of the MCP child belonging to one managed Pipeline host. */
export interface ManagedPipelineCaller {
  taskId: string;
  sessionId: string;
  cwd: string;
  expiresAt: number;
}

/**
 * The id space of driver-run sessions.
 *
 * Disjoint from discovery's `proc:<tty>:<pid>:<startMs>` so the two writers into one map
 * cannot collide, and that is ALL it is for: it is validated once, at registration, and
 * nothing else in the codebase may branch on it. `Session.runtime` is the axis - an id
 * prefix is a spelling, and a spelling is exactly what stops being reliable the moment
 * someone needs a second one.
 */
export const SDK_SESSION_ID_PREFIX = "sdk:";

/**
 * What the supervisor has to say to put a driver-run session on the dashboard.
 *
 * The required four are the identity and the checkout; everything else is optional because
 * it is either not known yet (the subprocess pid, which may arrive only when the driver
 * binds) or a fact about the checkout the caller resolves once (the git triple, which
 * discovery computes for a pane-backed session and the supervisor computes for this one).
 * An omitted field is the same "not known" a freshly discovered session carries, never a
 * guess.
 */
export interface SdkSessionRegistration {
  configuredModel?: string | null;
  /**
   * The work unit this launch's agent was started with (`launchWorkUnitId`), or null for none.
   * Set by every registration that follows a driver launch that succeeded - a fresh start or
   * a restore - and installed as the session's launch record before its first event. Omitted
   * by a registration that launched nothing, which leaves the record as it was.
   */
  launchWorkUnitId?: string | null;
  /** Only the names unavailable to this launch. */
  missingEnvironment?: string[];
  unreadEnvironment?: string[];
  /** `sdk:<uuid>`, minted by the supervisor and durable across a daemon restart. */
  id: string;
  agent: AgentType;
  name: string;
  cwd: string;
  /**
   * The durable harness-native identity when restoring a known conversation.
   *
   * Fresh launches omit it until the driver's `bound` event. Restores already know it from
   * SQLite and must publish it on the first session frame: briefly falling back to the
   * synthetic SDK id makes workflow bindings believe the conversation changed.
   */
  agentSessionId?: string | null;
  /**
   * The lifecycle projection the card carries until the driver reports a state.
   *
   * Omitted for a fresh launch or an interrupted restore, both of which are genuinely
   * starting work. The supervisor passes `idle` only when it is restoring a durable row
   * that owes no turn; the driver's `bound` event then confirms that projection without
   * requiring a harness to manufacture an idle frame.
   */
  initialState?: "starting" | "idle";
  /**
   * The task this runtime was launched for, from its durable `sdk_sessions` row.
   *
   * Carried because the session registers BEFORE the task's `sessionId` points at it, so
   * the card's task chip can still be empty on the first frame. The Foreman invite is
   * policy that has to be right on that frame: a resident must never publish the implicit
   * `"sdk"` grant even briefly (see `foremanInviteFor`).
   */
  taskId?: string | null;
  pid?: number;
  permissionMode?: PermissionMode | null;
  gitBranch?: string | null;
  gitRoot?: string | null;
  repoRoot?: string | null;
  /** Injectable clock, for the same reason every other seam in here has one: tests. */
  now?: number;
}

/** A task whose work landed: the PR of the episode it was bound to merged. */
export interface TaskPrMerged {
  taskId: string;
  sessionId: string;
  /** The episode that merged. Compared later against the session's current one. */
  episodeId: string;
  url: string;
  mergedAt: number;
}

/**
 * A pull request that has just become a TASK's, in one of its repositories.
 *
 * Carries a repository rather than a session, because the consumer's question is which
 * upstream item to write onto and a multi-repo task legitimately owes one note per repo.
 */
export interface TaskPrLinked {
  taskId: string;
  /** The repository this pull request is in - the primary's, or an attached repo's. */
  repoRoot: string;
  prUrl: string;
  /** When the association was made, not when the pull request was opened. */
  observedAt: number;
}

/** An open-or-merged PR the poller matched to a session's current branch. */
export type PrMatch = {
  /** Time the branch lookup read this disposition. */
  observedAt?: number;
  url: string;
  number: number | null;
  state: PrState;
  /** Rolled-up CI status for the PR, or null when it carries no checks. */
  checks: PrChecks | null;
  checkDetails?: import("@shared/pr-check-details.ts").PrCheckDetails | null;
  branch: string;
  agentSessionId: string | null;
  episodeId: string | null;
  createdAt: number | null;
  mergedAt: number | null;
  /** The merge commit `gh` reported for a merged pull request; stored beside its merge stamp. */
  mergeCommitSha?: string | null;
  headSha: string | null;
  worktreeHeadSha: string | null;
};

export type PrObservation = {
  state: PrState;
  observedAt: number;
  checks: PrChecks | null;
  url: string;
  branch: string | null;
  agentSessionId: string | null;
  episodeId: string;
  headSha: string | null;
};

/**
 * One SECONDARY repository of a live multi-repo task, as the branch poller has to ask about
 * it: which worktree to run `gh` in, and which branch to ask for.
 *
 * Keyed by `(session, repo)` rather than by session alone, which is the whole reason this is
 * a separate harvest from `prPollTargets`: one session can be waiting on a pull request in
 * each of several repositories at once, and a session-keyed map has room for one.
 */
export interface RepoPrPollTarget {
  /** `${sessionId}\0${repoRoot}` - what the poller keys its results by. */
  key: string;
  sessionId: string;
  taskId: string;
  repoRoot: string;
  /** The attached repo's provisioned worktree - where `gh` resolves this repo from. */
  cwd: string;
  branch: string;
  agentSessionId: string | null;
  episodeId: string | null;
}

/** The `(session, repo)` key a repo poll result is carried under. */
export function repoPrTargetKey(sessionId: string, repoRoot: string): string {
  return `${sessionId}\0${repoRoot}`;
}

/** One repository's open pull request as the last poll saw it. See `Registry.livePrs`. */
interface LivePrObservation {
  url: string;
  number: number;
  checks: PrChecks | null;
  checkDetails?: import("@shared/pr-check-details.ts").PrCheckDetails | null;
}

/** Why a hook found no session; see `Registry.noteUnmatchedHook`. */
export type UnmatchedHookReason = "hidden_by_admission" | "ambiguous_cwd" | "no_match";
/** Out-parameter `findSessionByEnv` fills when its cwd fallback is what found no session. */
export interface HookMiss {
  reason?: Exclude<UnmatchedHookReason, "no_match">;
  /** The lookup refused on purpose (a tracked transfer): not a binding failure, so not recorded. */
  expected?: true;
}
export interface UnmatchedHookRecord {
  agent: string;
  agentSessionId: string;
  reason: UnmatchedHookReason;
  cwd: string | null;
  /** The first event seen from this agent session, which fixed the reason. */
  event: string;
  firstAt: number;
  lastAt: number;
  events: number;
}
/** Most agent session ids `unmatchedHooks` remembers before the oldest leaves. */
const MAX_UNMATCHED_HOOKS = 256;
/** How many finished tasks to rehydrate on start, so "recent outcomes" survives a restart. */
const RECENT_TERMINAL_TASKS = 50;
const DEFAULT_WORK_BRANCHES = new Set(["main", "master"]);

/** How long an exited session lingers on the dashboard before removal (ms). */
const EXIT_LINGER_MS = 8000;

/**
 * How often a launch's discovery wait re-checks the sessions in its checkout (ms), for a check
 * that came back undecided on a session no later sweep will change. See
 * `waitForLaunchedSessionAtCwd`.
 */
const LAUNCH_RECHECK_MS = 500;
/**
 * How long a FINISHED, session-less queue is kept before it's pruned.
 *
 * Generous on purpose. Nothing can act on such a queue any more - the only thing
 * that reads it is the re-attach hint, which skips it because it has no open items -
 * so this is a floor on how long its record stays legible to a human going back
 * through what a batch did, not a bound on anything the system needs. A queue with
 * open work is never pruned at any age; see `pruneDeadQueues`.
 */
const QUEUE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * How long a Foreman episode is kept.
 *
 * Shorter than a gate byline and longer than a queue, because it is read for a
 * different span than either: the drawer answers "what has Foreman been deciding on
 * this session", which is a question about recent judgment, not about a branch that
 * may sit open for months. The rows are also the fattest of the three - each can
 * carry a whole pane capture - so generosity costs more here than it does there.
 */
const EPISODE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * How long a usage-ledger row is kept.
 *
 * The most generous of the four, because it is the only one whose value is CUMULATIVE:
 * every other record answers a question about one session, while these rows are summed
 * to answer "what was the fleet's API-equivalent estimate last quarter". Deleting one does
 * not make a record less legible, it makes a total wrong. Two quarters is enough to compare
 * one against the last; the rows are a handful of numbers each, on a table that grows with
 * export windows rather than with events, so generosity is nearly free here.
 */
const USAGE_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
/** How often the retention sweep runs. It rides the discovery sweep, which is ~1.5s. */
const QUEUE_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
/**
 * Floor on how often the fleet estimate figures are recomputed off the back of a sweep.
 *
 * The sweep is ~1.5s and this is two SUM queries on the synchronous handle that also
 * serves hook ingest and SSE, so it is not free. Nothing here is urgent either: an
 * ingest recomputes immediately (that is when the number actually changed), and this
 * exists only so a QUIET fleet still rolls "today" over at midnight and lets the recent
 * rate decay instead of freezing at the last export's value.
 */
export const FLEET_COST_IDLE_INTERVAL_MS = 30 * 1000;
// How long the fleet strip reuses ledger figures between commits.
const FLEET_LEDGER_CACHE_MS = 15 * 1000;
/**
 * Floor on how often the Line refolds off the back of a sweep.
 *
 * The event-driven path (`LINE_INPUT_EVENTS`) covers everything that arrives as an SSE
 * event, which is most of it. This covers the rest, and it is a real remainder rather than
 * belt-and-braces: a task-source sweep that succeeds moves `lastSweepAt` without emitting
 * anything, Foreman's plan write moves "next up" through a route that emits nothing, and
 * the strip's own relative times ("swept 4m ago", "next mission in 3h") go stale on a fleet
 * where literally nothing happened. Thirty seconds is under the minute those strings are
 * quantised to, so they never skip a value; the change-gate means a genuinely still fleet
 * still emits nothing.
 */
const LINE_IDLE_INTERVAL_MS = 30 * 1000;
/**
 * The events whose payload is an input to the Line's fold.
 *
 * Reviews are deliberately absent even though a pending review is exactly what makes a
 * session "need you": the fold reads `Session.pendingReviews`, which is denormalized onto
 * the session and emitted as `session_upsert`, so the review's own frame would buy a second
 * identical fold. Personas, workflow definitions and session actions are absent because
 * they are authoring state - the Line is about execution. `line_summary` is absent for the
 * obvious reason.
 *
 * A new event type is NOT automatically a member. Adding one means asking whether it names
 * a store the strip reads; if it does, it belongs here and in `LineFoldInput`.
 * `settings_restored` is deliberately absent: it invalidates browser configuration and
 * catalogs, none of which is a Line fold input.
 */
// Neither whats_new_seen nor feature_flags is a Line input: flags gate surfaces, and supply no stage data.
// shaping_config is not one either: shapers are authoring state, read at dispatch, never folded.
// Nor is shaping_sign_ins: whether a shaper is signed in is no stage figure.
// Nor is ui_plugins: a plugin adds screens, never work.
// voice_state is not one: whether voice is listening is no stage figure. Nor is voice_roster:
// who answers to a name is folded from the task and session frames above, never on its own.
const LINE_INPUT_EVENTS = new Set<ServerEvent["type"]>([
  "session_upsert",
  "session_remove",
  "task_upsert",
  "task_remove",
  "workflow_run_upsert",
  "workflow_run_remove",
  "ensemble_upsert",
  "ensemble_remove",
  "schedule_upsert",
  "schedule_remove",
  // `resident_profile_upsert` / `resident_profile_remove` are DELIBERATELY absent: a profile is
  // authoring state, like a Persona. A launched resident reaches the Line as its task and its
  // session, through the frames above.
  // `resident_run_upsert` / `resident_run_remove` are DELIBERATELY absent too: the
  // `residentRuns` collection only joins a session to the run that launched it, for the board
  // marker and pin. Nothing in it is a Line input - the run's task and session already are.
  // Moves the Shipped stage's per-PR figure.
  "cost_fleet",
  // Moves the Intake stage's tone: `taskSources.failing` and this tuple are the same read.
  "settings_status",
  // Changes which model/effort/runtime the NEXT dispatch uses, so the pickers naming those
  // defaults have to re-read rather than wait out a poll.
  "harnesses_config_changed",
  // Deliberately absent: worktree inventory and policy do not feed the Line's execution
  // fold. Its content-free event only tells an open Settings panel to re-observe.
  // `storage_config_changed` is absent for the same reason: backup counts are no Line input.
  // `repo_index_changed` too: which directories are indexed feeds the Dispatch picker only.
  // `repo_clone_changed` likewise: a clone job's progress is no stage figure, and a clone that
  // lands reaches the Line through its own index and task frames.
  // `repo_setup_changed` too: a repository's agent setup choices feed the new-task form's note only.
  // `pipeline_upsert` / `pipeline_remove` are DELIBERATELY absent, and the question was
  // asked rather than skipped. The Line folds Mission Control's own execution - its
  // sessions, tasks, runs and ensembles - and a pipeline run is a second engine's, which
  // the fold has no input for and could not count without double-counting the session the
  // engine spawned (which the strip already sees, as a session). What a halted pipeline
  // owes an operator is attention, not a stage figure, and that is phase 3's
  // `pipeline_halt` item - which reaches the strip through the attention fold this set
  // does not feed.
  //
  // `file_comment_thread_upsert` / `file_comment_thread_remove` are DELIBERATELY absent,
  // and the question was asked rather than skipped. The Line folds EXECUTION - what is
  // waiting, running, shipped - and a line comment is authoring state, in the same class as
  // personas and workflow definitions: writing one starts nothing and finishes nothing. The
  // strip reads no store these frames name, so membership would buy a refold per keystroke
  // in a draft comment - the drafts are persisted from the first keystroke - for a fold
  // whose output could not move.
  //
  // `work_stream_upsert` / `work_stream_remove` are DELIBERATELY absent: the Line reads no
  // work stream state, and task/session execution changes already reach the Line through
  // `task_upsert`, `task_remove`, `session_upsert`, and `session_remove`.
  //
  // `system_notification_upsert` / `system_notification_remove` are DELIBERATELY absent:
  // daemon system alerts feed the Attention Inbox, not the fleet execution Line.
  //
  // What WOULD change the answer is a later phase teaching the Line that a session is
  // blocked on an unanswered review comment. That is attention, not a stage figure, and it
  // reaches the strip through `Session.pendingReviews` and `session_upsert` the way a
  // pending review already does - which is the same reason `review_upsert` is absent above.
  //
  // `session_transfers` is absent: the Line counts existing tasks and runs, not transport reservations.
  // `pause_state` is DELIBERATELY absent: Pause all and priority are fleet-wide controls the
  // Line has no stage for. A session's own pause rides `session_upsert`, already a member.
  // `restoring_session_upsert` / `restoring_session_remove` are DELIBERATELY absent. A
  // provisional row has no driver and is excluded from every fleet execution count; these
  // frames move only its inert Board presentation, so a Line refold could not change.
  // `voice_reply_delivery_failure_upsert` / `voice_reply_delivery_failure_remove` are DELIBERATELY
  // absent: content-free storage failures do not alter fleet execution counts or attention totals.
]);
/** Hook overlays older than this are ignored/pruned (a session went quiet). */
const OVERLAY_TTL_MS = 30 * 60 * 1000;
/**
 * How long a Claude statusLine reading stays authoritative. While fresh, the
 * passive transcript poller won't overwrite it (statusLine is exact + carries
 * thinking level). Once a session goes quiet past this, the transcript read is
 * allowed to take over so an idle card doesn't freeze on a stale exact figure.
 */
const STATUSLINE_TTL_MS = 3 * 60 * 1000;

/** The workflows the dashboard lists, by id. */
function listedWorkflows(workflows: readonly WorkflowSummary[]): Map<string, WorkflowSummary> {
  return new Map(workflows.filter(workflowListed).map((workflow) => [workflow.id, workflow]));
}

/**
 * Passive effort revisions are source-specific. Codex supplies ISO timestamps, which
 * we can order; Claude supplies record UUIDs, which we cannot. A different opaque
 * revision is therefore not evidence that the read happened after a verified change.
 */
function isLaterEffortRevision(previous: string | null, next: string | null): boolean {
  if (previous === null || next === null) return false;
  const previousTime = Date.parse(previous);
  const nextTime = Date.parse(next);
  return Number.isFinite(previousTime) && Number.isFinite(nextTime) && nextTime > previousTime;
}

/**
 * Whether a passive read proves a turn began after an effort selection was accepted.
 *
 * TWO conditions, and the second is what makes the snapshot in `recordPendingSessionEffort`
 * safe to take BEFORE the driver call rather than after it.
 *
 * The record has to post-date the instant the driver accepted - which the CALLER measures
 * when its driver call resolves, never this method - because a turn can start while the
 * request is still in flight, serialized behind an in-flight send, and that turn was
 * necessarily started with the OLD level. Settling against it would retire the selection on
 * evidence from a turn that could not have carried it. Codex writes these timestamps from
 * the same machine's clock as the daemon reading them (it is a child of that daemon), so
 * the comparison is sound; skew in the wrong direction costs one more turn before the card
 * settles and never settles it falsely.
 *
 * And it has to be strictly later than the revision measured when the selection landed,
 * which is the ordinary case and the only one when the clocks agree. When no revision could
 * be measured at all - a rollout with usage records but no `turn_context` yet - the first
 * record to appear IS the first turn since, and the acceptance check alone answers.
 */
function turnRanSince(
  pending: { effortRevision: string | null; acceptedAt: number },
  effortRevision: string | null,
): boolean {
  const observed = effortRevision === null ? Number.NaN : Date.parse(effortRevision);
  if (!Number.isFinite(observed) || observed < pending.acceptedAt) return false;
  return pending.effortRevision === null || isLaterEffortRevision(pending.effortRevision, effortRevision);
}

/** Hook-derived state for a session, applied over passive discovery. */
interface HookOverlay {
  /**
   * The harness whose bridge produced this. Overlays are keyed by PANE, and a pane
   * outlives the agent in it: quit Claude, start Codex in the same tmux pane, and
   * without this the Codex card inherits Claude's last state, activity, permission mode
   * and transcript path - reported as `instrumented`, from an agent that pushes nothing.
   * A hookless harness is supposed to fall through to the passive path, and this is what
   * keeps it there.
   */
  agent: AgentType;
  agentSessionId: string | null;
  transcriptPath: string | null;
  state: SessionState;
  activity: string | null;
  /** Last-known harness permission mode; sticky across events that omit it. */
  permissionMode: PermissionMode | null;
  lastActivity: number;
  updatedAt: number;
}

/**
 * Transcript-derived state for a session, applied in `mergeDiscovered` ONLY when no
 * fresh hook overlay exists. The hook-free fallback that keeps a quiet session's
 * queue moving: unlike a `HookOverlay` it needs no live event to refresh it - the
 * passive poller re-derives it from the on-disk transcript every tick - so it
 * survives both a daemon restart and a session going silent past the overlay TTL.
 */
interface PassiveState {
  /** Synthetic process identity. A pane can outlive the process that produced this read. */
  sessionId: string;
  /** Conversation identity at the time of the read; catches /clear on the same process. */
  agentSessionId: string | null;
  /** Exact passive source where discovery could name it. */
  transcriptPath: string | null;
  state: SessionState;
  /** Epoch ms of the newest transcript record (drives `settledIdle`'s settle gap). */
  lastActivity: number;
  turnStartedAt?: number;
  /** When the poller last refreshed this read; bounds staleness if the poller stalls. */
  updatedAt: number;
}

/**
 * Whether two telemetry summaries say the same thing.
 *
 * Its own function rather than another dozen lines inside `emitSettingsStatus`, because it has
 * a list to walk and the surrounding compare is a flat field sweep. The rule it inherits is the
 * same and matters more here, since this sub-tuple is the one that moves on its own: **every
 * field has to appear below**, or a change that moves only that field compares equal and no
 * frame is sent - which for this payload means a queue that started failing, or a destination
 * that paused itself, silently never reaching the panel drawing it.
 *
 * `undefined` is compared as a value rather than coalesced to a default: a daemon that stopped
 * reporting the summary is a real transition the dashboard has to see.
 */
function sameTelemetrySummary(
  a: SettingsStatus["telemetry"],
  b: SettingsStatus["telemetry"],
): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (
    a.enabled !== b.enabled ||
    a.organizationNotice?.label !== b.organizationNotice?.label ||
    a.configRevision !== b.configRevision ||
    a.productEnrollment !== b.productEnrollment ||
    a.usedBytes !== b.usedBytes ||
    a.maxBytes !== b.maxBytes ||
    a.gaps !== b.gaps ||
    a.profiles.length !== b.profiles.length
  ) {
    return false;
  }
  return a.profiles.every((profile, index) => {
    const other = b.profiles[index];
    return (
      other !== undefined &&
      profile.profile === other.profile &&
      profile.capturing === other.capturing &&
      profile.exporting === other.exporting &&
      profile.paused === other.paused &&
      profile.pausedReason === other.pausedReason &&
      profile.pending === other.pending &&
      profile.pendingBytes === other.pendingBytes &&
      profile.lastAcceptedAt === other.lastAcceptedAt &&
      profile.failing === other.failing &&
      profile.waitingForNetwork === other.waitingForNetwork &&
      profile.waitingSince === other.waitingSince &&
      profile.latePointsSent === other.latePointsSent &&
      // The oldest-pending AGE is derived from the clock, so it differs on every recompose for
      // as long as anything is queued - comparing it exactly would push a frame to every open
      // dashboard on every task-source sweep. Compared at ten-second granularity instead, which
      // is finer than the thirty-second export cadence that can actually change the figure and
      // coarse enough that an idle recompose is still free. Null and non-null always differ,
      // which is the transition that matters: a queue emptying or a first batch arriving.
      bucketedAge(profile.oldestPendingAgeMs) === bucketedAge(other.oldestPendingAgeMs)
    );
  });
}

/** Ten-second buckets, so a clock-derived age does not make every recompose a change. */
function bucketedAge(ms: number | null): number | null {
  return ms === null ? null : Math.floor(ms / 10_000);
}

/** Subscribers the Registry carries before Node reports a possible listener leak. */
const REGISTRY_SUBSCRIBER_LIMIT = 100;

/**
 * The recent-instruction record after one more capture. A Goal written before the record existed
 * knows only its latest instruction, so that one is seeded and history is complete only after its
 * capture instant; a Goal with nothing captured yet is complete from the start.
 */
function recentPromptHistory(
  prev: SessionGoal | null,
  next: GoalRecentPrompt,
): { recentPrompts: GoalRecentPrompt[]; recentPromptsSince?: number } {
  if (prev?.recentPrompts?.length || !prev || prev.promptRevision < 1) {
    return withRecentPrompt(prev?.recentPrompts, prev?.recentPromptsSince, next);
  }
  const known = prev.prompt && prev.latestPromptAcceptedAt !== undefined
    ? [{ revision: prev.promptRevision, digest: promptDigest(prev.prompt), acceptedAt: prev.latestPromptAcceptedAt }]
    : [];
  // Complete only AFTER the seeded instant: another revision captured in that same millisecond
  // would be unrecorded, so captures at the instant itself count as unknown.
  return withRecentPrompt(known, known[0]?.acceptedAt ?? next.acceptedAt, next);
}

/**
 * In-memory source of truth for live sessions and pending reviews. Emits a
 * `ServerEvent` on every change; the SSE layer forwards those to browsers.
 *
 * Terminal sessions are keyed by their synthetic discovery id (tty+pid+start). Hook
 * events cannot see that id, so they bind through a terminal-pane overlay that survives
 * the next discovery sweep. SDK sessions use the supervisor's durable `sdk:<uuid>` and
 * report directly through the handle that owns that entry.
 */
/** The Inbox figures' inputs the registry does not hold itself. */
export interface InboxFiguresSources {
  /** The away watcher's current stalls. Unset until the daemon wires it: no Stuck rows. */
  stalls?: () => readonly Stall[];
  readDismissals: InboxFiguresInputs["readDismissals"];
  readSnoozes: InboxFiguresInputs["readSnoozes"];
  now: () => number;
  /** Initial retry delay (ms) after a failed review-dismissal cache read; defaults to 250ms with exponential backoff. */
  reviewDismissalsRetryMs?: number;
}


export type IntentPair = Pick<IntentProposalDetails, "currentIntent" | "proposed">;
type IntentSummaryUpdate =
  | { summaryState: "loading"; summary?: never }
  | { summary: string | null; summaryState?: never };

function sameIntentPair(a: IntentPair, b: IntentPair): boolean {
  return a.currentIntent === b.currentIntent && a.proposed === b.proposed;
}

/** Every field a Goal write may carry: the shared patch plus provenance only the daemon sets. */
type GoalPatch = SetGoal & {
  openingPrompt?: string;
  handoffReleasedAt?: number;
  latestPromptAcceptedAt?: number;
  contextPolicy?: number | null;
  contextPending?: true | null;
  recentPrompts?: GoalRecentPrompt[];
  recentPromptsSince?: number;
  operatorConfirmedAt?: number;
  operatorConfirmedVersion?: number;
};

/** What a caller of the intent writer names besides the patch (contract C2). */
export interface IntentChangeInput {
  patch: GoalPatch;
  origin: IntentChangeOrigin;
  actor: IntentActor;
  /** The surface of a clicked change; ignored on an unclicked one. */
  surface?: IntentSurface | null;
  clicked?: boolean;
  source?: IntentProposalSource | null;
  instruction?: string | null;
  reviewId?: string | null;
  revertedChangeId?: number | null;
  steering?: WorkflowSteeringNote | WorkflowSteeringNote[];
  /** When the instruction behind a deliverable change was accepted; defaults to now. */
  acceptedAt?: number;
  /** Stamp `operatorConfirmedAt` with now and `operatorConfirmedVersion` with the new version. */
  operatorConfirmed?: boolean;
}

/**
 * What a clicked intent change asks of the workflow runs in progress (contract C3, phase 3): the
 * conversation, the Goal about to be written with the steering notes written beside it, and who
 * made the change. The writer builds each run's adoption before the transaction opens.
 */
export interface IntentAdoptionRequest {
  sessionId: string;
  noteKey: string;
  goal: SessionGoal;
  steering: WorkflowSteeringNote[];
  actor: IntentActor;
  surface: IntentSurface | null;
  now: number;
}

/**
 * Adoptions built for one clicked change. `persist` runs inside the change's `persist()`, after
 * its log row is written and given that row's id; a failure there rolls the intent change back.
 * `publish` runs after the commit.
 */
export interface PreparedIntentAdoptions {
  persist(changeId: number | null): void;
  publish(): void;
}

/** The workflow manager's builder of run adoptions (`Registry.setIntentAdoptionWriter`). */
export type IntentAdoptionWriter = (request: IntentAdoptionRequest) => PreparedIntentAdoptions | null;

/** A Goal write built but not yet written. `persist()` answers the log row it wrote, if any. */
export interface PreparedIntentChange {
  goal: SessionGoal;
  /** The log row `persist()` will write, or null when the objective text is unchanged. */
  change: NewSessionIntentChange | null;
  persist(): SessionIntentChange | null;
  publish(): void;
}

/**
 * The origin of a refiner verdict that changes the objective: its `initial` verdict is the
 * conversation's opening, a change to the handoff restriction line alone is `handoff_update`, and
 * any other change is the classifier's amend or replace.
 */
function refinerIntentOrigin(previous: string | null, patch: GoalPatch): IntentChangeOrigin {
  if (patch.relationship === "initial") return "opening";
  const next = patch.objective ?? previous ?? "";
  if (withoutHandoffRestrictions(next) === withoutHandoffRestrictions(previous ?? "")) return "handoff_update";
  return patch.relationship === "amend" ? "amend_auto" : "replace_auto";
}

/** Write one Goal row with the steering notes its verdict carries. Joins an open transaction. */
function writeGoalRow(goal: SessionGoal, steering?: WorkflowSteeringNote | WorkflowSteeringNote[]): void {
  if (Array.isArray(steering)) upsertSessionGoalWithSteeringNotes(goal, steering);
  else if (steering) upsertSessionGoalWithSteering(goal, steering);
  else upsertSessionGoal(goal);
}

/**
 * The next Goal for one write, merged like `upsertNote` so capturing a prompt never clears the
 * durable objective from an earlier one. `updatedAt` moves only when the effective objective
 * changes. Opening provenance is private to accepted-prompt capture, not part of SetGoal.
 */
function composeGoal(
  key: string,
  prev: SessionGoal | null,
  patch: GoalPatch,
  now: number,
  acceptedAt: number,
): SessionGoal {
  const text = patch.text !== undefined ? patch.text : prev?.text ?? null;
  const objective = patch.objective !== undefined ? patch.objective : prev?.objective ?? null;
  const changed = text !== (prev?.text ?? null) || objective !== (prev?.objective ?? null);
  const handoffReleasedAt = patch.handoffReleasedAt ?? prev?.handoffReleasedAt;
  const latestPromptAcceptedAt = patch.latestPromptAcceptedAt
    ?? (patch.prompt === undefined || patch.prompt === prev?.prompt ? prev?.latestPromptAcceptedAt : undefined);
  const contextPolicy = patch.contextPolicy !== undefined ? patch.contextPolicy : prev?.contextPolicy;
  const contextPending = patch.contextPending !== undefined ? patch.contextPending : prev?.contextPending;
  const recentPrompts = patch.recentPrompts ?? prev?.recentPrompts;
  const recentPromptsSince = patch.recentPrompts ? patch.recentPromptsSince : prev?.recentPromptsSince;
  const operatorConfirmedAt = patch.operatorConfirmedAt ?? prev?.operatorConfirmedAt;
  const operatorConfirmedVersion = patch.operatorConfirmedVersion ?? prev?.operatorConfirmedVersion;
  const deliverableChanged = objective !== (prev?.objective ?? null)
    && withoutHandoffRestrictions(objective ?? "") !== withoutHandoffRestrictions(prev?.objective ?? "");
  const next: SessionGoal = {
    noteKey: key,
    text,
    source: patch.source !== undefined ? patch.source : prev?.source ?? null,
    objective,
    openingPrompt: prev?.openingPrompt ?? patch.openingPrompt ?? null,
    prompt: patch.prompt !== undefined ? patch.prompt : prev?.prompt ?? null,
    focus: patch.focus !== undefined ? patch.focus : prev?.focus ?? null,
    relationship:
      patch.relationship !== undefined ? patch.relationship : prev?.relationship ?? null,
    rationale: patch.rationale !== undefined ? patch.rationale : prev?.rationale ?? null,
    objectiveVersion:
      patch.objectiveVersion !== undefined
        ? patch.objectiveVersion
        : prev?.objectiveVersion ?? (objective ? 1 : 0),
    promptRevision:
      patch.promptRevision !== undefined ? patch.promptRevision : prev?.promptRevision ?? 0,
    resolvedPromptRevision:
      patch.resolvedPromptRevision !== undefined
        ? patch.resolvedPromptRevision
        : prev?.resolvedPromptRevision ?? 0,
    pendingPrompts:
      patch.pendingPrompts !== undefined
        ? patch.pendingPrompts
        : prev?.pendingPrompts ?? [],
    ...(handoffReleasedAt === undefined ? {} : { handoffReleasedAt }),
    ...(latestPromptAcceptedAt === undefined ? {} : { latestPromptAcceptedAt }),
    ...(contextPolicy === undefined || contextPolicy === null ? {} : { contextPolicy }),
    ...(contextPending ? { contextPending: true as const } : {}),
    ...(recentPrompts?.length ? { recentPrompts } : {}),
    ...(recentPromptsSince === undefined ? {} : { recentPromptsSince }),
    ...(operatorConfirmedAt === undefined || operatorConfirmedVersion === undefined
      ? {} : { operatorConfirmedAt, operatorConfirmedVersion }),
    deliverableUpdatedAt: deliverableChanged ? acceptedAt : prev?.deliverableUpdatedAt ?? prev?.updatedAt ?? now,
    updatedAt: changed ? now : prev?.updatedAt ?? now,
  };
  return next;
}

/** Whether any flag that can add the Inbox figures to `reportCountsNow` is on. */
function inboxFiguresMayPublish(): boolean {
  return featureEnabled(INBOX_TITLE_BAR_FLAG_ID)
    || featureEnabled(WORKFLOW_INBOX_CARDS_FLAG_ID)
    || featureEnabled(SYSTEM_NOTIFICATIONS_FLAG_ID);
}

/**
 * Whether an event changes what `reportCountsNow` returns. The session, task and pipeline events
 * move the fleet counts. Under the `inbox-title-bar` flag, every other input of the Inbox fold
 * does too: reviews (a snoozed question the sweep wakes comes back as `review_upsert`), ensemble
 * decisions and stuck finalizations, resident runs, workflow runs (which hold sessions in Idle),
 * system alerts, reports, dismissals and Stuck snoozes (an expired snooze the sweep clears comes back as
 * `attention_dismissals_changed`), and the UI settings the fold and the Board order read. A
 * session control request is a field of its session, so `session_upsert` carries it. The flag's
 * own change always invalidates, so turning it off drops `inbox` at once.
 */
export function invalidatesReportCounts(event: ServerEvent): boolean {
  switch (event.type) {
    case "session_upsert":
    case "session_remove":
    case "task_upsert":
    case "task_remove":
    case "pipeline_commission_upsert":
    case "pipeline_commission_remove":
    case "pipeline_upsert":
    case "pipeline_remove":
    case "feature_flags":
      return true;
    case "review_upsert":
    case "review_remove":
    case "ensemble_upsert":
    case "ensemble_remove":
    case "resident_run_upsert":
    case "resident_run_remove":
    case "workflow_run_upsert":
    case "workflow_run_remove":
    case "report_upsert":
    case "voice_reply_upsert":
    case "voice_reply_remove":
    case "reply_mutes":
    case "attention_dismissals_changed":
    case "settings_restored":
    case "worktree_cleanup_changed":
    case "system_notification_upsert":
    case "system_notification_remove":
      return inboxFiguresMayPublish();
    case "settings_config_changed":
      return event.domain === "ui" && inboxFiguresMayPublish();
    default:
      return false;
  }
}

/** Registry values are replaced on update. Track Shipping inputs at the
 * mutation boundary, including negative polls that emit no session event. */
class ObservationMap<T> extends Map<string, T> {
  revision = 0;

  constructor(private readonly changed: (prior: T | undefined, next: T) => boolean) {
    super();
  }

  override set(id: string, value: T): this {
    if (this.changed(this.get(id), value)) this.revision++;
    return super.set(id, value);
  }

  override delete(id: string): boolean {
    if (!super.delete(id)) return false;
    this.revision++;
    return true;
  }

  override clear(): void {
    if (this.size) this.revision++;
    super.clear();
  }
}

function isPathInsideStateDir(cwd: string | null): boolean {
  if (!cwd) return false;
  const home = stateDir();
  const roots = new Set<string>([resolve(home)]);
  try {
    roots.add(realpathSync(home));
  } catch {
    // State dir may not exist on disk yet.
  }
  const candidates = [resolve(cwd)];
  try {
    candidates.push(realpathSync(cwd));
  } catch {
    // Synthetic test paths may not exist on disk.
  }
  for (const root of roots) {
    const prefix = root.endsWith(sep) ? root : root + sep;
    if (candidates.some((candidate) => candidate === root || candidate.startsWith(prefix))) return true;
  }
  return false;
}

export class Registry extends EventEmitter {
  private readonly sessions = new ObservationMap<Session>((prior, next) =>
    prior?.prUrl !== next.prUrl || prior?.prState !== next.prState ||
    (prior?.state === "exited") !== (next.state === "exited"));
  /** A successful partial lookup (null) is checked again when the wrapper home appears. */
  private readonly checkedWarningHomes = new Map<string, string | null>();
  /** The launch home observed for each live Mission-launched terminal session. */
  private readonly missionLaunchHomes = new Map<string, string>();
  /** Accepted steers the agent has not read yet, by note key. See `recordSteeredTurn`. */
  private readonly steered = new Map<string, SteeredTurn[]>();
  /** The last few receipts per note key, for the conversation's "received" label. */
  private readonly steerReceipts = new Map<string, SteerReceipt[]>();
  /** The Remote Control turn each driver-run session is running now (`currentRemoteTurn`). */
  private readonly remoteTurns = new Map<string, SdkRemoteTurn>();
  /**
   * The last few `prompt_id`s each session's Remote Control turns carried, and the ones the
   * operator's own prompt hook already captured into Goal: one phone prompt reaches both the
   * driver and the settings hook, and is captured once (`captureRemoteTurnPrompt`).
   */
  private readonly remotePromptIds = new Map<string, string[]>();
  private readonly hookCapturedPromptIds = new Map<string, string[]>();
  /**
   * Driverless startup views, kept apart from `sessions` so no live-session consumer can
   * mistake a persisted row for an adopted driver. Bounded by the one startup restore read.
   */
  private restoringSessions = new Map<string, RestoringSession>();
  private managedPipelineLaunches = new Map<string, ManagedPipelineLaunch>();
  private managedPipelineCallers = new Map<string, ManagedPipelineCaller>();
  /** Transient provider reservations that cancellation may need to name before host launch. */
  private pipelineEngineerReservations = new Map<string, PipelineEngineerReservationBoundary>();
  private readonly prObservations = new ObservationMap<PrObservation | null>((prior, next) => prior !== next);

  get shippingObservationRevision(): number {
    return this.sessions.revision + this.prObservations.revision;
  }

  /**
   * Pull requests each session has already been announced as the author of.
   *
   * See `announcePrOpened`. In memory and per session, because the durable half of this
   * fact is the adoption row the announcement produces.
   */
  private announcedPrs = new Map<string, Set<string>>();
  /**
   * Each TERMINAL session's background sub-agents as its hooks have reported them, by session
   * id. In memory only, like the summary it feeds: a daemon restart forgets it. A Claude
   * session's next `Stop` lists the in-flight set and brings its running agents back; Codex hooks
   * carry no such list, so a Codex child started before the restart is not shown again.
   */
  private hookSubagents = new Map<string, HookSubagentState>();
  /**
   * Last observed head of each multi-repo worktree the completion quorum asks about, by
   * path. A `null` value is "we looked and could not answer"; a MISSING key is "nothing has
   * looked yet", and the quorum holds on that rather than concluding. See
   * `recordWorktreeHeads`.
   */
  private worktreeHeads = new Map<string, string | null>();
  /** Re-entrancy state for `emitEvent`: a change announced from inside another's delivery. */
  private emitting = false;
  private emitQueue: ServerEvent[] = [];
  private publishingCommittedReview: string | null = null;
  private reviews = new Map<string, ReviewItem>();
  /**
   * Agent reports waiting to be read, by id: a cache and a notifier for `ReportManager`, which
   * owns the table. Bounded by what the operator has not read: a report leaves when it is read
   * or replaced. Never touched by eviction - a report outlives its session.
   */
  private reports = new Map<string, ReportItem>();
  /** Muted report authors: a cache and a notifier for `ReportManager`, which owns `report_mutes`. */
  private reportMutes: ReportMute[] = [];
  /**
   * Filed voice Replies not yet handled, by request id: a cache and a notifier for `ReplyManager`,
   * which owns `voice_replies`. Bounded by the retention cap. Never touched by eviction.
   */
  private voiceReplies = new Map<string, VoiceReplyItem>();
  /** Muted Reply speakers: a cache and a notifier for `ReplyManager`, which owns `reply_mutes`. */
  private replyMutes: ReplyMute[] = [];
  /**
   * Bounded content-free storage failures (`MAX_REPLY_DELIVERY_FAILURES` = 32), owned by
   * `ReplyManager`. Never carries written or spoken text.
   */
  private voiceReplyDeliveryFailures = new Map<string, VoiceReplyDeliveryFailure>();
  /**
   * Bounded in-memory validated automatic Inbox Reply summaries (`focused-inbox` Phase 5), owned
   * by `InboxSummaryScheduler`. Strictly cosmetic: excluded from Line placement and Inbox counts.
   */
  private inboxReplySummaries = new Map<string, InboxReplyGroupSummary>();
  private inboxReplySummaryReasons = new Map<string, InboxSummaryFallbackReason>();
  private inboxReplySummaryGeneration = 0;
  private tasks = new Map<string, Task>();
  /** Reusable workflow Personas, including archived rows for durable history links. */
  private personas = new Map<string, PersonaView>();
  /**
   * Reusable SessionActions, including archived rows for durable history links.
   *
   * The FULL record rides the snapshot, prompt Markdown included, exactly as a Persona's
   * guidance does. Measured against that precedent rather than assumed: the four shipped
   * Personas already carry roughly 60 KB of guidance in every snapshot, and one shipped
   * action's prompt is under 2 KB. A detail-only fetch is the right answer if this catalog
   * ever grows large, and `session-action-sse.test.ts` pins the current size so making that
   * switch has to be a decision rather than an accident.
   */
  private sessionActions = new Map<string, SessionAction>();
  /**
   * The Global Command catalog, one entry per built-in slot and never more.
   *
   * Bounded by construction rather than by policy: the map's key space is the append-only
   * slot list, so this collection cannot grow with operator data the way a Persona catalog
   * can. Its bytes scale only with the overrides an operator wrote, each of them a path and
   * a short argv.
   */
  private workflowCommands = new Map<string, WorkflowCommandView>();
  /** Bounded catalog projections only; full drafts and guidance stay on HTTP. */
  private workflowSummaries = new Map<string, WorkflowSummary>();
  /** Compact execution projections only. Graphs, evidence, and timelines stay on HTTP. */
  private workflowRuns = new Map<string, WorkflowRunSummary>();
  /** Which workflow engine owns each run in `workflowRuns`, so per-engine initializes stay isolated. */
  private workflowRunEngines = new Map<string, WorkflowEngine>();
  /**
   * What each conversation is ARMED with, as distinct from what is running on it.
   *
   * Separate from `workflowRuns` because the two answer different questions and a binding
   * outlives every run it starts - under the `foreman_complete` trigger it precedes the first
   * run by the whole length of the session's work. Archived bindings never enter.
   */
  private workflowBindings = new Map<string, WorkflowBindingSummary>();
  /** Which workflow engine owns each binding in `workflowBindings`. */
  private workflowBindingEngines = new Map<string, WorkflowEngine>();
  /** Compact ensemble projections only. Members, artifacts and evaluations stay on HTTP. */
  private ensembles = new Map<string, EnsembleSummary>();
  /**
   * The live Recurring Missions catalog: non-archived schedules only.
   *
   * A cache and a notifier, never a second persistence authority - the schedule service is
   * the only writer, and it calls `upsertSchedule`/`removeSchedule` here AFTER its durable
   * write returns. Occurrence history stays out of this map on purpose: it is page-oriented
   * and fetched on demand, not live catalog state.
   */
  private schedules = new Map<string, MissionSchedule>();
  /**
   * Live resident profiles. A cache and a notifier, like `schedules`: `ResidentManager` is the
   * only writer of the resident tables and announces each change here after its write.
   * Bounded by `RESIDENT_LIMITS.liveProfiles`.
   */
  private residentProfiles = new Map<string, ResidentProfile>();
  /**
   * Live resident runs, by run id. A cache and a notifier on the same terms as the profiles
   * above. Bounded by the residents running: only open runs enter, and each leaves when it
   * ends or its launch fails.
   */
  private residentRuns = new Map<string, ResidentRunSummary>();
  /**
   * The pipeline projection, keyed `provider repoRoot slug` (see `pipelineRunKey`).
   *
   * A cache and a notifier, exactly like `schedules`: the pipelines watcher is the only
   * writer of `pipeline_runs`, and it calls `upsertPipelineRun` / `removePipelineRun`
   * here AFTER its durable write returns.
   *
   * Bounded by operator consent rather than by history. It holds one entry per feature
   * currently in an enabled repository's provider worktrees; a feature whose worktree is
   * gone leaves through `pipeline_remove`, and a repository whose consent is withdrawn
   * takes all of its entries with it. On the shipped configuration - no provider enabled
   * anywhere - it is empty and stays empty.
   */
  private pipelineRuns = new Map<string, PipelineRun>();
  /** Active task-owned lifecycle projections, loaded from SQLite before serving traffic. */
  private pipelineCommissions = new Map<string, PipelineCommission>();
  private pipelineWorkspaceRefreshes = new Map<string, {
    key: string;
    promise: Promise<void>;
  }>();
  private pipelineWorkspaceResolvedKeys = new Map<string, string>();
  /**
   * Live line-comment threads, keyed by id.
   *
   * A cache and a notifier, like `schedules` and `pipelineRuns`: the routes and the
   * FileCommentManager are the writers of `file_comment_threads`, and they call
   * `upsertFileCommentThread` / `removeFileCommentThread` here AFTER their durable write
   * returns.
   *
   * BOUNDED BY LIVE SESSIONS, not by history. A thread belongs to exactly one session and
   * ends with it, so an orphaned thread leaves this map immediately and a throttled prune
   * finally deletes the settled row. Empty on every fleet where nobody has written a
   * comment, which is the shipped state.
   */
  private fileCommentThreads = new Map<string, FileCommentThread>();
  /**
   * Each session's walkthrough run state, keyed by session id.
   *
   * The same cache-and-notifier shape as `fileCommentThreads` above, and strictly smaller:
   * one row per session that has ever started a review, deleted with that session's threads.
   * `FileCommentWalkthrough` is the only writer; this holds the projection and emits.
   */
  private fileCommentReviews = new Map<string, FileCommentReview>();
  /**
   * How a task finds out it is an ensemble member.
   *
   * Registered by the daemon rather than imported, so nothing in here has to know what an
   * ensemble store is - the same seam `registerWorkflowReset` uses. Null until the manager
   * is constructed, which is also every build and test that has no ensembles at all.
   */
  private ensembleProjection: ((taskId: string) => TaskEnsembleLink | null) | null = null;
  private workflowResets = new Map<
    WorkflowEngine,
    { cleanup: (noteKey: string) => void; check: (noteKey: string) => string | null }
  >();
  /** Explicit grants, bounded by live sessions and never persisted. */
  private sessionControlGrants = new Map<string, { identity: string; scope: SessionGrantScope; grantId: string }>();
  /**
   * Each session's pending ask for a grant, keyed by session id. `SessionControlRequests` is
   * the only writer; the registry only decorates it onto every session it emits, as it does
   * the grant. Bounded by live sessions, and never persisted: a restart forgets the ask.
   */
  private sessionControlRequests = new Map<string, SessionControlRequestView>();
  /** A terminal side effect must not cross the asynchronous reset boundary. */
  private resettingSessionCounts = new Map<string, number>();
  /** Foreman notes keyed by note key (agentSessionId ?? synthetic id). */
  private notes = new Map<string, SessionNote>();
  /** Session goals, keyed by the SAME note key - a sibling record, not part of the note. */
  private goals = new Map<string, SessionGoal>();
  /** The one extension of an intent change's `persist()` (contract C3): run adoptions, phase 3. */
  private intentAdoptionWriter: IntentAdoptionWriter | null = null;
  /**
   * Foreman invites, keyed by the SAME note key. In memory like notes/goals because
   * `foremanInviteFor` runs per session per ~1.5s sweep, and a per-sweep SELECT is the
   * exact cost the note cache exists to avoid. Holds every row, the `'withdrawn'`
   * tombstones included - resolution, not storage, is where the tombstone becomes null.
   */
  private invites = new Map<string, ForemanInviteRow>();
  /**
   * The task each SDK runtime was launched for, keyed by session id, from
   * `SdkSessionRegistration.taskId`, with that task's kind captured at registration. Read
   * only by `foremanInviteFor`; forgotten when the session row goes. The kind is held here
   * rather than looked up later because `this.tasks` is a prunable cache
   * (`pruneTerminalTasks`): a resident whose launch task was evicted must stay uninvited.
   */
  private sdkLaunchTasks = new Map<string, { taskId: string; kind: Task["kind"] | null }>();
  /**
   * The cwd of every session the last completed sweep refused (`discoveryAdmission`). A
   * hidden session has no card, but it still runs hooks, so `findSessionByEnv`'s unique-cwd
   * fallback counts it: otherwise it would bind that hook to the one visible card beside it.
   * The sweep hands its own set to `applyDiscovery`, which commits it.
   */
  private hiddenCwds: ReadonlySet<string> = new Set<string>();
  /**
   * Hooks that reached `applyHook` and matched no session, one entry per agent session id
   * (`agent:sessionId`), not per event. Insertion-ordered and capped at
   * `MAX_UNMATCHED_HOOKS`: the oldest entry leaves first, so a long-lived daemon that sees
   * many hidden sessions holds a bounded amount. An evicted id that hooks again is recorded
   * (and warned about) afresh, which is the price of the bound.
   */
  private unmatchedHooks = new Map<string, UnmatchedHookRecord>();
  /**
   * Launch presentation markers, keyed by the SAME note key. In memory like notes, goals
   * and invites because `launchTurnFor` is consulted once per transcript frame - every SSE
   * append on every open conversation - and a per-frame SELECT is the exact cost these
   * caches exist to avoid.
   */
  private launchTurns = new Map<string, LaunchTurnMarker>();
  /**
   * What each session was ACTUALLY sent as standing instructions at launch, keyed by the
   * same note key. In memory for the reason the invites are: it is read on every assignment
   * into a live session, and it is small - one row exists only for a session that received
   * something.
   */
  private standingInstructions = new Map<string, StandingInstructionsSnapshot>();
  /**
   * The work unit each session's agent was started with, keyed by the same note key - the
   * launch record (`docs/work-units.md`). In memory beside the standing instructions because
   * it is the same kind of fact: something a launch installed on the process. Only a session
   * whose agent carries a work unit has a row.
   */
  private launchWorkUnits = new Map<string, LaunchWorkUnitRecord>();
  /** Durable session blockers, keyed by the SAME note key. See `reportBlocker`. */
  private blockers = new Map<string, SessionBlockerRecord>();
  /** Declared waits on background processes, by note key. Every write goes through this map. */
  private awaitings = new Map<string, SessionAwaitingRecord>();
  /**
   * When each wait's key was last seen held by a live session. In memory only: it measures the
   * grace a restarted daemon gives a session to be rediscovered before its wait is dropped.
   */
  private awaitingSeenAt = new Map<string, number>();
  /**
   * The state each waiting session was last emitted in. In memory only: the declaring turn's
   * end is an observed TRANSITION into idle, or a fresher idle reading after the declaration
   * (`declaringTurnEnded` in `awaiting-attribution.ts`), so a state that lagged the
   * declaration (already idle when the tool was called) cannot settle the turn still making it.
   */
  private awaitingLastState = new Map<string, Session["state"]>();
  /**
   * The lifecycle report (`lifecycleReport`) each wait was declared against, by wait key: the
   * exact hook overlay or transcript read the registry held at that moment, or null. In memory
   * only, like `awaitingLastState`, which a restart resets to a reading that settles anyway.
   */
  private awaitingDeclaredReport = new Map<string, object | null>();
  /**
   * The person deliveries (`notePersonDelivery`) written into each waiting session recently,
   * by wait key, so an automated delivery of the same words claimed just after one is stored as
   * contested by it too. In memory only: the window is a couple of minutes, and what outlives it
   * (which sends contest which delivery) is stored on the wait itself.
   */
  private awaitingPersonSends = new Map<string, Array<{ id: string; at: number; key: string }>>();
  /**
   * The prompt fingerprints of the hook event being applied right now, for
   * `observeAwaitingTurn` to read while that event's emit is in flight. Set and cleared around
   * the one emit in `applyHook`.
   */
  private awaitingTurnPrompts = new Map<string, string[]>();
  /**
   * Sessions whose own hooks have reported a turn's prompt at least once. A turn that ends with
   * no prompt reported reads as the session's own wake only on these: a session whose prompts
   * never reach the registry (a Codex SDK launch has no prompt hook, though its driver marks
   * it instrumented) would otherwise have every delivery of Mission Control's read as a wake.
   * In memory: after a restart a session is judged as a prompt-less one until its next prompt.
   */
  private promptReporters = new Set<string>();
  private exitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Cleanup targets only, never published or eligible for work. Bounded by owed closures. */
  private retiredMissionTargets = new Map<string, Session>();
  private driverDialogs = new Map<string, PaneDialog[]>();
  /** overlay keyed by pane token ("tmux:%12" | "wezterm:12") - see `@shared/pane.ts`. */
  private overlays = new Map<string, HookOverlay>();
  /** Transcript-derived state keyed by pane token and attributed inside the value to
   *  the process + conversation that produced it. Consulted only when a session has
   *  no fresh hook overlay. See `PassiveState` and `applyPassiveActivity`. */
  private passiveStates = new Map<string, PassiveState>();
  private observedEfforts = new Map<string, {
    agentSessionId: string | null;
    transcriptPath: string | null;
    modelId: string | null;
    previous: ThinkingLevel;
    effort: ThinkingLevel;
    effortRevision: string | null;
    statusLineTimestamp: number | null;
    verifiedAt: number;
  }>();
  private runtimeEffortRevisions = new Map<string, string | null>();
  /**
   * An accepted effort the conversation has NOT run under yet, keyed by session id, for
   * the harnesses whose `EffortSpec.driverApplies` is `"next-turn"`.
   *
   * The sibling of `observedEfforts` and deliberately not the same thing. That map holds a
   * level the harness is CONFIRMED to be on and defends it against a passive read that has
   * not proved it is newer. This one holds a level the harness has merely PROMISED, and
   * defends nothing about `meta.thinkingLevel` - the running turn really is still on the
   * old level, so the card keeps saying so and the pending value is published beside it.
   *
   * `effortRevision` is the newest `turn_context` timestamp at the moment the selection was
   * accepted, which is what makes settling it evidence rather than a timer: only a rollout
   * read carrying a LATER one has seen a turn start since, and that record's own effort
   * says whether the promise was kept. A generic `SessionMeta.updatedAt` cannot - the
   * active turn refreshes it on every `token_count`, all of them describing the old level.
   */
  private pendingEfforts = new Map<string, {
    effort: ThinkingLevel;
    agentSessionId: string | null;
    transcriptPath: string | null;
    modelId: string | null;
    effortRevision: string | null;
    acceptedAt: number;
  }>();
  private statusLineTimestamps = new Map<string, number>();
  private effortFreshnessGuards = new Map<string, {
    agentSessionId: string | null;
    transcriptPath: string | null;
    model: string | null;
    modelId: string | null;
    effortRevision: string | null;
    statusLineTimestamp: number | null;
    verifiedAt: number;
  }>();
  /**
   * A menu selection is visible immediately, but Codex does not append its new
   * `turn_context` until the next turn. Hold that verified selection over passive
   * rollout reads until their own timestamp proves they happened afterwards.
   */
  private permissionModeFreshnessGuards = new Map<string, {
    agentSessionId: string | null;
    transcriptPath: string | null;
    verifiedAt: number;
  }>();
  /**
   * What DISCOVERY said this session's conversation is, keyed by synthetic id - the
   * subset of `Session.agentSessionId` / `transcriptPath` that was read off the live
   * process itself (the rollout an exact pid holds open, via `annotateCodexRollouts`).
   *
   * Kept apart from the session because the field on the session is not the same claim.
   * There it is the last binding we LEARNED, from a hook or from `lastAgentBinding` after
   * a restart, and a `/clear` is supposed to replace it. Here it is evidence from the
   * process table, which a hook cannot contradict - so for terminal sessions this is what
   * `applyHook` refuses a mismatching event against. Reading the session's own field
   * instead makes the guard reject the rebinding it exists to protect.
   */
  private discoveredIdentity = new Map<string, { agentSessionId: string | null; transcriptPath: string | null }>();
  /** Whether a discovery sweep has ever completed - see `sessionsObserved`. */
  private sweptSessions = false;
  private lastDiscoveredIds: ReadonlySet<string> | undefined;
  /** Latest completed discovery input, also used when a task refreshes its session. */
  private terminalInventory: readonly TerminalEnumeration[] = [];
  /** Positive launch observations newer than the cached inventory, scoped to exact resources. */
  private verifiedLaunchesSinceDiscovery = new Set<string>();
  /** The Inspector's ledger, by PR key. Rebuilt from the DB; see `refreshInspections`. */
  private inspections = new Map<string, InspectorInspection>();
  /**
   * The last poll's answer for each `(session, repo)` of a multi-repo task, while it was OPEN.
   *
   * The per-repository twin of the `prUrl`/`prNumber`/`prChecks` scalars `reconcilePrs` writes
   * onto a session, and it exists because those scalars answer for the session's own checkout
   * only: a secondary repository's pull request is polled (`extraRepoPrPollTargets` gives it
   * its own `gh` call) and its checks were then thrown away, so nothing downstream could tell
   * a red sibling from a green one.
   *
   * In memory and RETRACTED, unlike the durable per-repo association in `work_episode_prs`.
   * That association is never taken back once made - a card and the completion quorum need it
   * to survive the worktree - but "is there an open pull request here right now" is an
   * observation, and Foreman types instructions off it. A poll that reports no open pull
   * request for a repository deletes its entry; a poll that ERRORED (`skip`) changes nothing,
   * because `gh` failing says nothing about the pull request.
   */
  private livePrs = new Map<string, LivePrObservation>();
  /**
   * Session ids whose human has STEERED them - the worthiness half of the retro offer.
   *
   * Two evidence sources feed this one set, and they are one set rather than two flags
   * because the browser reads a single `Session.retro` and must not learn to combine them:
   *
   *  - the transcript scanner, when it sees a human turn beyond the opening brief; and
   *  - `ReviewManager`, when a review this session asked has been durably settled by the
   *    human (`isHumanResolvedReview`). That covers the answers no transcript can carry -
   *    an SDK `AskUserQuestion` and the MCP `request_input`/`request_plan_decisions` forms
   *    land in the JSONL as pure tool results, which every harness parser drops.
   *
   * Written only by `recordRetroCorrections` and held until the session ROW is removed, not
   * until the session exits: an exited card still offers a retro (the route files a task for
   * it), so forgetting the reason the moment the agent stopped would withdraw the offer at
   * precisely the moment it is most likely to be taken.
   *
   * In memory rather than persisted, like the injection attribution it depends on. A daemon
   * restart therefore loses it, and the two halves rebuild differently: the poller re-reads
   * what it can from the transcript still on disk - `originOf` cannot re-derive who typed a
   * turn it never saw delivered - while the review half is reconstructed exactly, from the
   * durable rows, by `seedRetroFromReviews` when a session is first introduced.
   */
  private retroCorrections = new Set<string>();
  /**
   * Sessions a memory retro has been started for. Loaded from the database on first read and
   * written through, because "a retro already started" must survive a restart: an offer that came
   * back after one would send a second retro. Held until the session ROW goes, like
   * `retroCorrections`. While a session is here `Session.retro` is absent, so the dashboard and
   * the headless inbox both stop offering - there is one place that decides it.
   */
  private retroStarted: Set<string> | null = null;
  private retroStartedLoadFailed = false;
  /** Started retros whose database write failed and is being retried. */
  private retroStartUnwritten = new Set<string>();
  private lastQueuePrune = 0;
  private pruningUsageLedger = false;
  /**
   * The last rate-limit reading either Claude live transport reported.
   *
   * ONE value for the whole registry, not one per session, because that is what the fact
   * is: a five-hour window is a property of the ACCOUNT, and every session on the machine
   * reports the same one. Persisted so a restart during quota exhaustion does not erase
   * the only reading available. Expired windows travel separately as last-known readings.
   */
  private latestRateLimits: RateLimits | null = null;
  private latestRateLimitSources = new Map<AgentType, RateLimitSource>();
  /** Last fleet figures emitted, so an unchanged recompute doesn't wake every browser. */
  private lastFleetCost: FleetCost | null = null;
  private lastFleetCostAt = 0;
  /** The cost dashboard's 7-day figure. Kept here so that no fleet read has to work it out. */
  private perMergedPr: FleetCost["perMergedPr"] = undefined;
  private lastFeatureFlags: FeatureFlagsConfig | null = null;
  /**
   * The last `shaping_config` frame, as canonical JSON, or null for a cleared one. Undefined
   * until the first: a window may hold a snapshot's config that no frame has restated, so the
   * first clear is never mistaken for a repeat.
   */
  private lastShaping: string | null | undefined = undefined;
  /**
   * The last `shaping_sign_ins` frame, as canonical JSON. Starts as the empty list, which is what
   * a window holds before any frame and while a flag is off, so a daemon that starts with a flag
   * off sends nothing, and switching one off sends one clearing frame only when a non-empty list
   * was sent last.
   */
  private lastShapingSignIns: string = canonicalJson([]);
  /** The last `ui_plugins` frame, as canonical JSON. Starts as the empty list and no choice, which a window holds before any. */
  private lastUiPlugins: string = canonicalJson({ plugins: [], screens: NO_UI_PLUGIN_SCREENS });
  /**
   * The last `voice_state` frame, canonical. Starts as the `off` state, so a daemon that starts
   * with the `voice` flag off sends nothing, and switching it off sends exactly one frame.
   */
  private lastVoice: string = canonicalVoiceState(voiceStateOff());
  /**
   * The last `voice_roster` frame, canonical, or null before the first. Reset when voice is
   * switched off, so the roster is sent again with the first frame after it is switched back on.
   */
  private lastVoiceRoster: string | null = null;
  /** Last settings tuple emitted, so an unchanged config write wakes no browser either. */
  private lastSettingsStatus: SettingsStatus | null = null;
  /**
   * One bounded reconnect marker for the latest restore completed by this daemon.
   * It is set before the single incremental event is emitted, so a dashboard that was
   * disconnected for that event can compare the next snapshot with its prior marker.
   */
  private latestSettingsRestore: SettingsRestoredEvent | null = null;
  /**
   * The current Keep Awake observation, held for the snapshot and emitted on change.
   *
   * Held rather than computed: the manager owns the child process and pushes every
   * transition through `setKeepAwakeStatus`, so this cache IS the daemon's answer. The
   * default is a truthful placeholder for a registry no manager has seeded yet (the
   * ~20 hand-built route-test registries): unsupported and off, which a browser renders
   * as unavailable rather than as a claim about host power state. `src/server/index.ts`
   * seeds the real status before the server accepts traffic. An OBSERVATION, never
   * persisted here: the operator's saved choice lives in `app_config.keepAwake`, and the
   * manager applies it once the daemon is serving, so a new daemon snapshots `off` until
   * that acquisition is confirmed.
   */
  private keepAwake: KeepAwakeStatus = {
    supported: false,
    unavailableReason: "this daemon did not initialize a keep-awake provider",
    state: "off",
    provider: null,
    since: null,
    error: null,
  };
  /**
   * Each paused session's pause, keyed by session id. `PauseManager` is the only writer; the
   * registry only decorates it onto every session it emits (`emitSession`), the way it does
   * `sessionControlEnabled`, so no discovery pass or SDK frame can drop it. Bounded by live
   * sessions: `session_remove` clears an entry through the manager's subscriber.
   */
  private sessionPauses = new Map<string, SessionPause>();
  /** `sessionResumedAt`'s store. Bounded by `PauseManager`, which prunes what can no longer matter. */
  private sessionResumes = new Map<string, number>();
  /** Pause all and the priority session, held for the snapshot and emitted on change. */
  private pauseState: PauseState = EMPTY_PAUSE_STATE;
  /**
   * The storage aggregate, held for the snapshot. `StorageHealthService` computes it and pushes
   * only changed values here. Null until it does: an empty placeholder would read as "no copies
   * and no problems" and hide the real answer the Storage panel reads from its route.
   */
  private storageHealth: StorageHealth | null = null;
  /**
   * Reads what automatic worktree cleanup flagged for the operator, live from its sweep. The
   * sweep holds the one copy; the registry never keeps a second one.
   */
  private worktreeCleanupSequence = 0;
  private worktreeCleanupAttentionReader: (() => WorktreeCleanupAttentionState) | null = null;
  /**
   * Reads open Mission Control system alerts live from `SystemNotificationService`.
   * The service owns SQLite persistence and flag gating; the registry never holds a second copy.
   */
  private systemNotificationsReader: (() => SystemNotification[]) | null = null;
  /** Last Line fold emitted, for the same reason as the two above. */
  private lastLineSummary: LineSummary | null = null;
  private lastLineSummaryAt = 0;
  /**
   * The pending coalesced fold, or null when none is scheduled.
   *
   * The Line's inputs are five stores plus two config blobs, and they move CONSTANTLY: one
   * discovery sweep emits a session upsert per session, and a busy workflow emits a run
   * upsert per node. Recomputing per mutation - which is what `cost_fleet` does, because its
   * ingest points are few and each one genuinely changed a figure - would run the fold, its
   * two zod parses and its `COUNT` a dozen times to produce one identical answer.
   *
   * `setImmediate`, not a millisecond debounce: it fires at the end of the current event-loop
   * turn, which is exactly the boundary a sweep or an HTTP handler completes on, so a burst
   * collapses to one fold with no added latency and nothing to tune. Unreffed, so a pending
   * fold never holds the process open at shutdown.
   */
  private lineRecomputeHandle: ReturnType<typeof setImmediate> | null = null;

  /** Cached `review:*` rows from `attention_dismissals`, mapping item id to dismissed occurrence. */
  private reviewDismissals = new Map<string, string>();
  /** Unreffed backoff retry scheduled when reading `attention_dismissals` fails transiently. */
  private reviewDismissalsRetry: ReturnType<typeof setTimeout> | null = null;
  private reviewDismissalsRetryFailures = 0;
  /** The Inbox figures' inputs held outside the registry (`configureInboxFigures`). */
  private inboxFiguresSources: InboxFiguresSources = {
    readDismissals: listAttentionDismissals,
    readSnoozes: listAttentionSnoozes,
    now: () => Date.now(),
  };
  /** The last Inbox figures, until the next counts invalidation. */
  private inboxFiguresMemo: { figures: DaemonInboxFigures | null } | null = null;
  /** Counts readers woken by `invalidateReportCounts`. */
  private readonly reportCountsListeners = new Set<() => void>();

  constructor() {
    super();
    // A fan-out bus by design: about a dozen services subscribe at boot and every open
    // dashboard tab adds one through SSE. Node's default of ten warned on every boot; this
    // bound still warns on a subscriber that leaks per request.
    this.setMaxListeners(REGISTRY_SUBSCRIBER_LIMIT);
    this.latestRateLimits = loadClaudeRateLimits();
    for (const r of loadPendingReviews()) this.reviews.set(r.id, r);
    this.reloadReviewDismissals();
    for (const n of loadSessionNotes()) this.notes.set(n.noteKey, n);
    for (const g of loadSessionGoals()) this.goals.set(g.noteKey, g);
    for (const i of loadForemanInvites()) this.invites.set(i.noteKey, i);
    for (const m of loadSessionLaunchTurns()) this.launchTurns.set(m.noteKey, m);
    for (const r of loadStandingInstructions()) this.standingInstructions.set(r.noteKey, r);
    for (const r of loadLaunchWorkUnits()) this.launchWorkUnits.set(r.noteKey, r);
    for (const b of loadSessionBlockers()) this.blockers.set(b.noteKey, b);
    for (const a of loadSessionAwaitings()) this.awaitings.set(a.noteKey, a);
    // Reconcile any source-close checkpoints interrupted by a previous daemon stop BEFORE loading
    // backlog tasks, so interrupted tasks stay held out of autopilot and expose recovery state.
    reconcileInterruptedTaskSourceDeleteCloses();
    for (const t of loadActiveTasks()) this.tasks.set(t.id, t);
    for (const t of loadRecentTerminalTasks(RECENT_TERMINAL_TASKS)) this.tasks.set(t.id, t);
    // Always load terminal tasks that still hold resources so they get reconciled, even if newer
    // terminal tasks would push them past the recent cap.
    for (const t of loadResourceHoldingTerminalTasks()) this.tasks.set(t.id, t);
    // And the same for terminal tasks whose OUTCOME is still open - a failed or cancelled row
    // whose pull request has yet to be seen merged. Past the cap it would not be loaded, so
    // nothing would poll that pull request and the merge would never be observed.
    for (const t of loadPrPendingTerminalTasks()) this.tasks.set(t.id, t);
    for (const row of loadInspectorInspections()) this.inspections.set(row.key, row);
    // Seed the live catalog so a reconnect snapshot is truthful before the scheduler's first
    // tick. Empty on every machine that has never saved a schedule.
    for (const s of loadActiveSchedules()) this.schedules.set(s.id, s);
    for (const profile of listLiveResidentProfiles()) this.residentProfiles.set(profile.id, profile);
    for (const { run } of listOpenResidentRuns()) {
      const summary = residentRunSummary(run);
      if (summary) this.residentRuns.set(summary.id, summary);
    }
    // Every non-orphaned thread, so a dashboard reconnecting after a daemon restart is
    // handed the same queue it was looking at. Threads whose session went away while the
    // daemon was down are still here at this point and are settled by the
    // FileCommentManager's first-completed-sweep arm, not by this load.
    for (const t of loadFileCommentThreads()) this.fileCommentThreads.set(t.id, t);
    // And the run state beside them, for the same reason: a review that was RUNNING when the
    // daemon went down is resumed by `FileCommentWalkthrough.resume`, and a dashboard that
    // reconnects first must already see it as running rather than as never started.
    for (const r of loadFileCommentReviews()) this.fileCommentReviews.set(r.sessionId, r);
    this.hydrateTaskDependencyProvenance();
    this.cleanupDependencyProvenance();
  }

  private lastTransferPage = "";

  publishSessionTransfers(changed?: SessionTransfer): void {
    const page = sessionTransferPage();
    const serialized = JSON.stringify(page);
    if (serialized === this.lastTransferPage && !changed) return;
    this.lastTransferPage = serialized;
    this.emitEvent({ type: "session_transfers", page, ...(changed ? { changed: transferSummary(changed) } : {}) });
  }

  /** Daemon inventory includes exited cards through their linger and hidden discoveries. */
  worktreeSessionInventory(): { sessions: readonly Session[]; hiddenCwds: ReadonlySet<string> } {
    return { sessions: [...this.sessions.values()], hiddenCwds: this.hiddenCwds };
  }

  sdkLaunchTaskId(sessionId: string): string | null {
    return this.sdkLaunchTasks.get(sessionId)?.taskId ?? null;
  }

  /**
   * Every session, shaped exactly as `snapshot().sessions` shapes them.
   *
   * For callers that need only the sessions. `snapshot()` composes the whole dashboard frame -
   * fleet cost, the Line, settings status and every catalog - and internal loops that called
   * it for `.sessions` alone paid for all of that, synchronously, on every pass.
   */
  sessionList(): Session[] {
    return [...this.sessions.values()].map(sessionShapingForReads);
  }

  reportCountsNow(): MissionReport["counts"] {
    const counts = reportCounts({
      sessions: [...this.sessions.values()],
      tasks: this.listTasks(),
      pipelineCommissions: this.listPipelineCommissions(),
      pipelineRuns: this.listPipelineRuns(),
    });
    if (!featureEnabled(INBOX_TITLE_BAR_FLAG_ID) &&
        !(featureEnabled(WORKFLOW_INBOX_CARDS_FLAG_ID) && this.workflowRunSummaries().some(run => run.attention)) &&
        // An alert has no session, so `needsYou` alone would leave the tray without it.
        this.systemNotificationsNow().length === 0) return counts;
    const inbox = this.inboxFiguresNow();
    return inbox ? { ...counts, inbox } : counts;
  }

  /**
   * The Inbox figures (`computeInboxFigures`), computed at most once per invalidation however
   * many counts readers ask. Null when the assembler fails, so the counts still go out and the
   * tray falls back to `needsYou` rather than losing every count.
   */
  private inboxFiguresNow(): DaemonInboxFigures | null {
    if (this.inboxFiguresMemo) return this.inboxFiguresMemo.figures;
    let figures: DaemonInboxFigures | null = null;
    try {
      figures = computeInboxFigures(this.inboxFiguresInputs());
    } catch (error) {
      console.error("[inbox] computing the Inbox figures failed:", error);
    }
    this.inboxFiguresMemo = { figures };
    return figures;
  }

  /** The sessions holding an open attention-inbox item right now: what `mctl ls` marks as needing the operator. */
  sessionsNeedingYou(): ReadonlySet<string> {
    // Like the counts, a fold that fails must not take every reader down: rows still list, unmarked.
    try {
      return sessionsHoldingAsks(this.inboxFiguresInputs());
    } catch (err) {
      console.error("[registry] could not work out which sessions need the operator:", err);
      return new Set();
    }
  }

  private inboxFiguresInputs(): InboxFiguresInputs {
    const sources = this.inboxFiguresSources;
    const stalls = sources.stalls?.();
    return {
      sessions: this.sessionList(),
      tasks: this.taskListForReads(),
      reviews: this.reviewList(),
      ensembles: this.ensembleList(),
      residentRuns: this.listResidentRuns(),
      workflowRuns: this.workflowRunSummaries(),
      pipelineRuns: this.listPipelineRuns(),
      pipelineCommissions: this.listPipelineCommissions(),
      reports: this.reportsToRead(),
      voiceReplies: this.voiceRepliesNow(),
      replyMutes: this.listReplyMutes(),
      focusedInbox: featureEnabled(FOCUSED_INBOX_FLAG_ID),
      ...(stalls ? { stalls } : {}),
      worktreeCleanupAttention: this.worktreeCleanupAttention(),
      systemNotifications: this.systemNotificationsNow(),
      ui: getUiConfig(false),
      readDismissals: sources.readDismissals,
      readSnoozes: sources.readSnoozes,
      now: sources.now(),
    };
  }

  /**
   * Wire the Inbox figures' inputs the registry does not hold: the away watcher's stalls, and in
   * tests a clock or a failing dismissals reader. Each call invalidates the counts.
   */
  configureInboxFigures(sources: Partial<InboxFiguresSources>): void {
    this.inboxFiguresSources = { ...this.inboxFiguresSources, ...sources };
    if ("readDismissals" in sources) {
      this.reloadReviewDismissals();
      this.refreshAllPendingCounts();
    }
    this.invalidateReportCounts();
  }

  /**
   * Invalidate the counts on every saved UI config change. The Inbox figures read the Inbox
   * categories and the Board placement settings, and `PUT /api/ui/config` broadcasts no registry
   * event. Returns the unsubscribe.
   */
  followUiConfig(): () => void {
    return onUiConfigChanged(() => this.invalidateReportCounts());
  }

  /**
   * A counts input that travels on no registry event changed: the stalls the away watcher
   * detected, or the UI config. Drops the memo and wakes every counts reader.
   */
  invalidateReportCounts(): void {
    this.inboxFiguresMemo = null;
    for (const invalidate of this.reportCountsListeners) invalidate();
  }

  /**
   * Invalidate the in-memory inputs to reportCountsNow: on the registry events that change them,
   * and on `invalidateReportCounts`.
   */
  onReportCountsInvalidated(invalidate: () => void): () => void {
    const unsubscribe = this.subscribe(event => {
      if (invalidatesReportCounts(event)) invalidate();
    });
    this.reportCountsListeners.add(invalidate);
    return () => {
      unsubscribe();
      this.reportCountsListeners.delete(invalidate);
    };
  }

  /** Tasks projected for reads with only the current session's shaping record. */
  taskListForReads(): Task[] {
    return Array.from(this.tasks.values(), taskShapingForReads);
  }

  reviewList(): ReviewItem[] {
    return [...this.reviews.values()];
  }

  private ensembleList(): EnsembleSummary[] {
    return [...this.ensembles.values()];
  }

  /** In-memory inputs to Away's stall detection and alert diff. */
  awayScopeView() {
    return {
      sessions: this.sessionList(),
      tasks: this.taskListForReads(),
      reviews: this.reviewList(),
      reports: this.reportsToRead(),
      reportMutes: this.listReportMutes(),
      workflowRunSummaries: this.workflowRunSummaries(),
      ensembleSummaries: this.ensembleList(),
      residentProfiles: this.listResidentProfiles(),
      residentRuns: this.listResidentRuns(),
      pipelineRuns: this.listPipelineRuns(),
      pipelineCommissions: this.listPipelineCommissions(),
      // Absent, not empty, while the flag is off: the alert diff takes the first list it sees as
      // already known, so turning the flag on never announces alerts raised before it.
      ...(featureEnabled(SYSTEM_NOTIFICATIONS_FLAG_ID) ? { systemNotifications: this.systemNotificationsNow() } : {}),
    };
  }

  snapshot(now = Date.now(), fleetCost = this.fleetCostNow(now)): {
    sessionTransfers: SessionTransferPage;
    sessions: Session[];
    restoringSessions: RestoringSession[];
    reviews: ReviewItem[];
    reports?: ReportItem[];
    reportMutes?: ReportMute[];
    voiceReplies?: VoiceReplyItem[];
    replyMutes?: ReplyMute[];
    voiceReplyDeliveryFailures?: VoiceReplyDeliveryFailure[];
    inboxReplySummaries?: InboxReplySummarySnapshot;
    tasks: Task[];
    workStreams?: WorkStreamSnapshot;
    personas: PersonaView[];
    sessionActions: SessionAction[];
    workflowCommands: WorkflowCommandView[];
    workflowSummaries: WorkflowSummary[];
    workflowRunSummaries: WorkflowRunSummary[];
    workflowBindingSummaries: WorkflowBindingSummary[];
    ensembleSummaries: EnsembleSummary[];
    schedules: MissionSchedule[];
    residentProfiles: ResidentProfile[];
    residentRuns: ResidentRunSummary[];
    pipelineRuns: PipelineRun[];
    pipelineCommissions: PipelineCommission[];
    fileCommentThreads: FileCommentThread[];
    fileCommentReviews: FileCommentReview[];
    fleetCost: FleetCost | null;
    lineSummary: LineSummary;
    featureFlags: FeatureFlagsConfig;
    whatsNew?: WhatsNewCard[];
    shaping?: ShapingConfigView;
    shapingSignIns?: ShapingSignInView[];
    uiPlugins?: UiPluginView[];
    uiPluginScreens?: UiPluginScreens;
    voice?: VoiceState;
    voiceConfirmation?: import("@shared/voice.ts").VoiceConfirmationPlacement;
    voicePlacements?: import("@shared/voice.ts").VoiceSurfacePlacements;
    voiceIndicators?: string[];
    voiceIndicatorVersion?: ReturnType<typeof voiceIndicatorVersion>;
    voiceCards?: VoiceCard[];
    voiceAnswers?: import("@shared/voice-answers.ts").VoiceAnswer[];
    settingsStatus: SettingsStatus;
    keepAwake: KeepAwakeStatus;
    pause: PauseState;
    storageHealth: StorageHealth | null;
    worktreeCleanupSequence: number;
    worktreeCleanupAttention: WorktreeCleanupAttentionState;
    systemNotifications?: SystemNotification[];
    latestSettingsRestore: SettingsRestoredEvent | null;
  } {
    const featureFlags = getFeatureFlagsConfig();
    const voiceUi = featureEnabled(VOICE_FLAG) ? storedVoiceUi() : undefined;
    return {
      sessionTransfers: sessionTransferPage(),
      sessions: this.sessionList(),
      restoringSessions: [...this.restoringSessions.values()],
      reviews: this.reviewList(),
      reports: this.reportsToRead(),
      reportMutes: this.listReportMutes(),
      voiceReplies: this.voiceRepliesNow(),
      replyMutes: this.listReplyMutes(),
      voiceReplyDeliveryFailures: this.voiceReplyDeliveryFailuresNow(),
      ...(featureEnabled(FOCUSED_INBOX_FLAG_ID) ? { inboxReplySummaries: this.inboxReplySummarySnapshot() } : {}),
      tasks: this.taskListForReads(),
      ...(this.workStreams ? (() => { const ws = this.workStreams.snapshot(); return ws ? { workStreams: ws } : {}; })() : {}),
      personas: [...this.personas.values()],
      sessionActions: [...this.sessionActions.values()],
      workflowCommands: [...this.workflowCommands.values()],
      workflowSummaries: [...this.workflowSummaries.values()],
      workflowRunSummaries: this.workflowRunSummaries(),
      workflowBindingSummaries: [...this.workflowBindings.values()],
      ensembleSummaries: this.ensembleList(),
      schedules: [...this.schedules.values()],
      residentProfiles: this.listResidentProfiles(),
      residentRuns: this.listResidentRuns(),
      pipelineRuns: this.listPipelineRuns(),
      pipelineCommissions: this.listPipelineCommissions(),
      // Seeded from SQLite at boot, like pipeline runs, so the first frame has the live queue.
      fileCommentThreads: [...this.fileCommentThreads.values()],
      fileCommentReviews: [...this.fileCommentReviews.values()],
      // Computed on demand rather than served from `lastFleetCost`, which is null until
      // the first ingest: a dashboard opened before any export would otherwise show a
      // blank strip over a ledger that already holds a week of estimated usage.
      fleetCost,
      // Folded fresh rather than served from `lastLineSummary`, which is null until the
      // first mutation: the strip is permanent chrome, so a dashboard opened onto a quiet
      // fleet must read "nothing waiting · no sessions open" rather than six blanks.
      lineSummary: this.lineSummaryNow(now, fleetCost),
      featureFlags,
      ...whatsNewSnapshot(featureFlags),
      // Behind its flag, like the routes: with it off nothing reads the stored shapers, and no
      // window is handed them. The view, never raw envelopes.
      ...(featureEnabled("task-shaping") ? { shaping: daemonShapingView(getShapingConfig()) } : {}),
      // Behind both flags, like the sign-in routes. The list never holds a token or a link.
      ...(shaperSignInEnabled() ? { shapingSignIns: shaperSignIns.view() } : {}),
      // Behind its flag, like the routes: with it off nothing reads the plugin tables.
      ...(featureEnabled(PLUGINS_FLAG_ID) ? { uiPlugins: uiPluginStore().list(), uiPluginScreens: uiPluginStore().screens() } : {}),
      // Behind its flag, like the routes: computed now, so lapsed readings are already dropped.
      ...(voiceUi ? (() => {
        const publicVoice = publicVoiceUi(voiceUi);
        return {
          voice: this.voiceStateForSnapshot(), voiceCards: this.voiceRouter?.activeCards() ?? [],
          voiceAnswers: this.voiceRouter?.activeAnswers() ?? [],
          voiceConfirmation: publicVoice.confirmation, voiceIndicators: publicVoice.indicators,
          ...(publicVoice.placements ? { voicePlacements: publicVoice.placements } : {}),
          voiceIndicatorVersion: voiceIndicatorVersion(voiceUi),
        };
      })() : {}),
      // Composed fresh for the same reason: the rail dots and gear must be right on the
      // first render, not blank until the next config write happens to change something.
      settingsStatus: settingsStatus(),
      // The held observation, not a recompute: the manager pushes every transition here,
      // and a daemon that just started holds the seeded `off` - which is exactly the
      // restart-reset a reconnecting dashboard must converge on.
      keepAwake: this.keepAwake,
      // The held state, pushed by `PauseManager` on every change - two nullable singletons.
      pause: this.pauseState,
      storageHealth: this.storageHealth,
      worktreeCleanupSequence: this.worktreeCleanupSequence,
      worktreeCleanupAttention: this.worktreeCleanupAttention(),
      ...(featureEnabled(SYSTEM_NOTIFICATIONS_FLAG_ID) ? { systemNotifications: this.systemNotificationsNow() } : {}),
      latestSettingsRestore: this.latestSettingsRestore,
    };
  }

  private workStreams: WorkStreamManager | null = null;

  /** Attach the daemon's WorkStreamManager for bounded snapshot reads and live session counts. */
  setWorkStreams(manager: WorkStreamManager | null): void {
    this.workStreams = manager;
  }

  /** Publish a `work_stream_upsert` or `work_stream_remove` frame on the SSE stream. */
  emitWorkStreamEvent(event: ServerEvent): void {
    this.emitEvent(event);
  }

  /** Re-project `Session.task` for every live session (e.g. when `work-streams` toggles live). */
  resyncAllSessionTasks(): void {
    for (const [id, observed] of this.sessions) {
      if (observed.task?.boundToSession && !this.tasks.has(observed.task.id)) {
        const durable = getSessionBoundTask(id);
        if (durable && durable.taskId === observed.task.id) {
          this.refreshSessionWorkStream(id, durable.taskId, durable.workStreamId);
          continue;
        }
      }
      this.resyncSessionTask(id);
    }
  }

  /**
   * Synchronize a live session's `Session.task.workStreamId` after a durable membership move,
   * including when its bound terminal task was already pruned from `this.tasks`.
   */
  refreshSessionWorkStream(sessionId: string, taskId: string, workStreamId: string | null): void {
    const observed = this.sessions.get(sessionId);
    if (!observed) return;
    if (this.tasks.has(taskId)) {
      this.resyncSessionTask(sessionId);
      return;
    }
    if (!observed.task?.boundToSession || observed.task.id !== taskId) return;
    const enabled = featureEnabled(WORK_STREAMS_FLAG_ID);
    const current = observed.task.workStreamId;
    if (enabled ? current === workStreamId : current === undefined) return;
    const nextTask: TaskSummary = { ...observed.task };
    if (enabled) nextTask.workStreamId = workStreamId;
    else delete nextTask.workStreamId;
    const next: Session = { ...observed, task: nextTask };
    this.sessions.set(sessionId, next);
    this.emitSession(next);
  }

  /** Register the live reader of automatic worktree cleanup's attention state. */
  setWorktreeCleanupAttentionReader(read: () => WorktreeCleanupAttentionState): void {
    this.worktreeCleanupAttentionReader = read;
  }

  /** Register the live reader of open Mission Control system alerts. */
  setSystemNotificationsReader(read: (() => SystemNotification[]) | null): void {
    this.systemNotificationsReader = read;
  }

  /** Open Mission Control system alerts, or empty while `system-notifications` is off. */
  systemNotificationsNow(): SystemNotification[] {
    if (!this.systemNotificationsReader || !featureEnabled(SYSTEM_NOTIFICATIONS_FLAG_ID)) {
      return [];
    }
    try {
      return this.systemNotificationsReader();
    } catch (error) {
      console.error("[system-notifications] open alerts could not be read:", error);
      return [];
    }
  }

  /** Broadcast an open or updated system alert to connected SSE clients. */
  upsertSystemNotification(notification: SystemNotification): void {
    this.emitEvent({ type: "system_notification_upsert", notification });
  }

  /** Broadcast removal of a system alert from connected SSE clients. */
  removeSystemNotification(id: string): void {
    this.emitEvent({ type: "system_notification_remove", id });
  }

  /** What automatic worktree cleanup flagged for the operator: the empty state while its flag is off. */
  worktreeCleanupAttention(): WorktreeCleanupAttentionState {
    if (!this.worktreeCleanupAttentionReader || !featureEnabled(AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID)) {
      return EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE;
    }
    try {
      return this.worktreeCleanupAttentionReader();
    } catch (error) {
      console.error("[worktrees] cleanup attention could not be read:", error);
      return EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE;
    }
  }

  /** Broadcast a changed attention state to every open dashboard. Never stored here. */
  emitWorktreeCleanupChanged(state: WorktreeCleanupAttentionState): void {
    this.emitEvent({
      type: "worktree_cleanup_changed",
      sequence: ++this.worktreeCleanupSequence,
      state: featureEnabled(AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID) ? state : EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE,
    });
  }

  /** Adopt a recomputed storage aggregate. The service already dropped unchanged ones. */
  setStorageHealth(health: StorageHealth): void {
    this.storageHealth = health;
    this.emitEvent({ type: "storage_health", health });
  }

  /** The pause the registry is drawing for one session, or null. */
  sessionPause(id: string): SessionPause | null {
    return this.sessionPauses.get(id) ?? null;
  }

  /**
   * Adopt `PauseManager`'s answer for one session and re-emit it. Returns false for a session
   * the registry does not hold, so the manager can drop a record that outlived its session.
   */
  setSessionPause(id: string, pause: SessionPause | null): boolean {
    if (pause) this.sessionPauses.set(id, pause);
    else this.sessionPauses.delete(id);
    const session = this.sessions.get(id);
    if (!session) return false;
    // Stored, not only emitted: the snapshot, `getSession` and every server-side gate read
    // the map, so an emitted copy alone would leave them answering with the old pause.
    const next: Session = { ...session, pause: pause ?? null };
    this.sessions.set(id, next);
    this.emitSession(next);
    return true;
  }

  /**
   * When this session last resumed from a pause, or null. `PauseManager` owns and persists it;
   * the outbox reads it so a message held through a pause counts its steer and interrupt
   * deadlines from the resume, and it rides on `Session.resumedAt` for Foreman's worker, which
   * reads sessions over the API and measures a queue item's pickup window from it.
   */
  sessionResumedAt(id: string): number | null {
    return this.sessionResumes.get(id) ?? null;
  }

  setSessionResumedAt(id: string, at: number | null): void {
    if (at === null) this.sessionResumes.delete(id);
    else this.sessionResumes.set(id, at);
    const session = this.sessions.get(id);
    if (!session || (session.resumedAt ?? null) === at) return;
    const next: Session = { ...session, resumedAt: at };
    this.sessions.set(id, next);
    this.emitSession(next);
  }

  /** The fleet-wide half: Pause all and the priority session. */
  currentPauseState(): PauseState {
    return this.pauseState;
  }

  /** Adopt the manager's fleet-wide state, dropping a frame that restates the last one. */
  setPauseState(state: PauseState): void {
    const same = JSON.stringify(state) === JSON.stringify(this.pauseState);
    this.pauseState = state;
    if (same) return;
    this.emitEvent({ type: "pause_state", state });
  }

  /**
   * Adopt the manager's Keep Awake observation, dropping a frame that restates the last
   * one. The suppression mirrors `emitSettingsStatus`: the manager publishes on every
   * transition attempt, and an idempotent re-request (double-enable from two windows)
   * must not wake every browser with a status none of them can see move.
   */
  setKeepAwakeStatus(status: KeepAwakeStatus): void {
    const prev = this.keepAwake;
    const same =
      prev.supported === status.supported &&
      prev.unavailableReason === status.unavailableReason &&
      prev.state === status.state &&
      prev.provider === status.provider &&
      prev.since === status.since &&
      prev.error === status.error;
    this.keepAwake = status;
    if (same) return;
    this.emitEvent({ type: "keep_awake_status", status });
  }

  emitWhatsNewSeen(id: string): void {
    this.emitEvent({ type: "whats_new_seen", id });
  }

  /** Publish the full bounded config, suppressing identical writes. */
  emitFeatureFlags(config: FeatureFlagsConfig): void {
    if (this.lastFeatureFlags && sameFeatureFlagsConfig(this.lastFeatureFlags, config)) return;
    const shapingWasOn = this.lastFeatureFlags ? resolveFeatureFlag("task-shaping", this.lastFeatureFlags) : null;
    const voiceWasOn = this.lastFeatureFlags && resolveFeatureFlag(VOICE_FLAG, this.lastFeatureFlags);
    const placementsWereOn = this.lastFeatureFlags && resolveFeatureFlag(VOICE_SURFACE_PLACEMENT_FLAG, this.lastFeatureFlags);
    const amendmentsWereOn = this.lastFeatureFlags && resolveFeatureFlag(RELAYED_GOAL_FLAG, this.lastFeatureFlags);
    const intentWasOn = this.lastFeatureFlags && resolveFeatureFlag(EDITABLE_INTENT_FLAG_ID, this.lastFeatureFlags);
    const alertsWereOn = this.lastFeatureFlags && resolveFeatureFlag(SYSTEM_NOTIFICATIONS_FLAG_ID, this.lastFeatureFlags);
    this.lastFeatureFlags = { ...config, overrides: { ...config.overrides } };
    const placementsWereActive = Boolean(voiceWasOn && placementsWereOn);
    const placementsAreActive = resolveFeatureFlag(VOICE_FLAG, config) && resolveFeatureFlag(VOICE_SURFACE_PLACEMENT_FLAG, config);
    if (!placementsWereActive && placementsAreActive) {
      // Persist any migrated map or reconciled legacy fallback before exposing the newly active preview.
      storedVoiceUi();
    }
    this.emitEvent({
      type: "feature_flags", config, ...whatsNewSnapshot(config),
      ...(!alertsWereOn && resolveFeatureFlag(SYSTEM_NOTIFICATIONS_FLAG_ID, config)
        ? { systemNotifications: this.systemNotificationsNow() } : {}),
    });
    if (amendmentsWereOn !== resolveFeatureFlag(RELAYED_GOAL_FLAG, config)) {
      const sessions = new Set(this.pendingReviews().filter(isGoalAmendmentReview).map(review => review.sessionId));
      for (const id of sessions) this.refreshPendingCount(id);
    }
    // An intent card holds only while the preview is on: recount the sessions that have one.
    if (intentWasOn !== resolveFeatureFlag(EDITABLE_INTENT_FLAG_ID, config)) {
      const sessions = new Set(this.pendingReviews().filter(isIntentProposalReview).map(review => review.sessionId));
      for (const id of sessions) this.refreshPendingCount(id);
    }
    if (
      resolveFeatureFlag(VOICE_FLAG, config)
      && (!voiceWasOn || placementsWereActive !== placementsAreActive)
    ) {
      this.emitVoiceIndicators(storedVoiceUi().indicators);
    }
    if (shapingWasOn === false && resolveFeatureFlag("task-shaping", config)) this.republishShaping();
  }

  /**
   * Task shaping was just turned back on: a window that connected while it was off holds tasks
   * and session cards with their records and progress marks stripped (`taskShapingForReads`), and nothing else
   * would send them again until each one changed. Publish every task and card that has one.
   */
  private republishShaping(): void {
    for (const task of this.tasks.values()) {
      // A record to show, or a step still running whose "Shaping context" mark was stripped too.
      if (currentShaping(task) || task.shapingContext) this.emitEvent({ type: "task_upsert", task });
    }
    for (const session of this.sessions.values()) {
      if (session.task?.shaping !== undefined) this.emitEvent({ type: "session_upsert", session });
    }
  }

  /**
   * Publish task shaping's config view, or null to clear it, suppressing a frame that restates
   * the last one. Only the caller knows whether the flag is on, so it decides which to send;
   * `wireShapingConfigEvents` is that caller.
   */
  emitShapingConfig(config: ShapingConfigView | null): void {
    const key = config === null ? null : canonicalJson(config);
    if (this.lastShaping !== undefined && this.lastShaping === key) return;
    this.lastShaping = key;
    this.emitEvent({ type: "shaping_config", config });
  }

  /**
   * Publish shaper sign-in's list, suppressing a frame that restates the last one. Only the caller
   * knows whether both flags are on, so it decides when to send the empty list;
   * `wireShapingSignInEvents` is that caller.
   */
  emitShapingSignIns(signIns: ShapingSignInView[]): void {
    const key = canonicalJson(signIns);
    if (this.lastShapingSignIns === key) return;
    this.lastShapingSignIns = key;
    this.emitEvent({ type: "shaping_sign_ins", signIns });
  }

  /**
   * Publish the plugin list and the chosen screens, suppressing a frame that restates the last one. Only
   * `wireUiPluginEvents` calls it, which knows whether the flag is on.
   */
  emitUiPlugins(plugins: UiPluginView[], screens: UiPluginScreens): void {
    const key = canonicalJson({ plugins, screens });
    if (this.lastUiPlugins === key) return;
    this.lastUiPlugins = key;
    this.emitEvent({ type: "ui_plugins", plugins, screens });
  }

  voiceRouter?: VoiceRouter;

  voiceHold(sessionId: string): boolean {
    if (!featureEnabled(VOICE_FLAG)) return false;
    const session = this.getSession(sessionId);
    if (!session) return false;
    if (this.voiceRouter?.holdsSession(sessionId, session.task?.id) ||
        session.pendingTurns.some(turn => turn.spokenWords !== undefined)) return true;
    return hasDeliveredSpokenHold(noteKeyFor(session));
  }

  emitUiSkinChanged(): void {
    this.emitEvent({ type: "ui_skin_changed" });
  }

  emitSettingsConfigChanged(domain: import("@shared/session-settings-metadata.ts").SettingsRefreshDomain): void {
    this.emitEvent({ type: "settings_config_changed", domain });
  }

  emitSessionSettingsAccessChanged(): void {
    this.emitEvent({ type: "session_settings_access_changed" });
  }

  emitVoiceIndicators(indicators: string[], writeId?: string): void {
    if (!featureEnabled(VOICE_FLAG)) return;
    const selection = { ...storedVoiceUi(), indicators };
    const publicSelection = publicVoiceUi(selection);
    this.emitEvent({
      type: "voice_indicators",
      confirmation: publicSelection.confirmation,
      indicators: publicSelection.indicators,
      ...(publicSelection.placements ? { placements: publicSelection.placements } : {}),
      voiceIndicatorVersion: voiceIndicatorVersion(selection),
      ...(voiceSurfacePlacementActive() && writeId ? { writeId } : {}),
    });
  }

  // Single-use reference only. Neither the Line nor reconnect snapshots consume draft events.
  emitVoiceFormRequest(windowId: string, reference: string, channel?: import("@shared/voice-form-targets.ts").FormRequestChannel): void {
    if (featureEnabled(VOICE_FLAG) && featureEnabled(VOICE_FORM_FILL_FLAG)) {
      this.emitEvent({ type: "voice_form_request", windowId, reference, channel });
    }
  }

  emitQuestionEvent(event: Extract<ServerEvent, { type: "voice_dictation_probe" | "voice_dictation" | "voice_focus_session" | "voice_form_fill" | "voice_form_submit" | "voice_inbox_action" | "voice_answer" | "voice_open_question" | "voice_open_inbox" | "voice_confirm_focus" | "voice_card_remove" }>): void {
    if (featureEnabled(VOICE_FLAG)) this.emitEvent(event);
  }

  /** Copilot's `copilot_show` (C9), only while its flag is on. Never replayed: a reconnect carries none. */
  emitCopilotShow(event: Extract<ServerEvent, { type: "copilot_show" }>): void {
    if (featureEnabled(COPILOT_FLAG_ID)) this.emitEvent(event);
  }

  /** Copilot's pending tip changed (`copilot_tip`, C9), only while its flag is on. Never replayed. */
  emitCopilotTip(tip: import("@shared/copilot.ts").CopilotPendingTip | null): void {
    if (featureEnabled(COPILOT_FLAG_ID)) this.emitEvent({ type: "copilot_tip", tip });
  }

  emitVoiceCard(card: VoiceCard): void {
    if (featureEnabled(VOICE_FLAG)) this.emitEvent({ type: "voice_card", card });
  }

  /**
   * Publish the voice state, suppressing a frame that restates the last one. The store
   * recomputes on every flag change, config write, hello, report and lapse, so without this an
   * unrelated flag toggle or a listener's steady hello would wake every follower.
   * `wireVoiceStateEvents` is the caller.
   */
  emitVoiceState(state: VoiceState): void {
    if (state.mode === "off") this.voiceRouter?.clearActionsAndHistory();
    if (state.planFormsByVoice === false) this.voiceRouter?.forms.clear();
    const key = canonicalVoiceState(state);
    if (key === this.lastVoice) return;
    this.lastVoice = key;
    // A sent frame carries the roster as it stands, so that is what every window holds now.
    this.lastVoiceRoster = state.mode === "off" ? null : canonicalVoiceRoster(state.roster);
    this.emitEvent({ type: "voice_state", state });
  }

  /**
   * The voice state a connecting window is handed, published first when it differs from the last
   * frame. A lapse is published by a timer, and a snapshot taken after the lapse but before that
   * timer fires computes the lapsed state already; without this the next frame, a fresh hello's
   * `listening`, would match the stale `lastVoice` and be dropped, leaving that window on
   * `unavailable`. Publishing keeps every follower and `lastVoice` on the state just handed out.
   */
  private voiceStateForSnapshot(): VoiceState {
    const state = voiceStateStore.state();
    this.emitVoiceState(state);
    return state;
  }

  /**
   * Publish who can be addressed, suppressing a frame that restates the last one. Only while the
   * `voice` flag is on: with it off no window holds a voice state to put a roster in, and the
   * frame that switches voice on carries the roster. `wireVoiceNameEvents` is the caller.
   */
  emitVoiceRoster(roster: readonly SpokenName[]): void {
    if (!featureEnabled(VOICE_FLAG)) return;
    const key = canonicalVoiceRoster(roster);
    if (key === this.lastVoiceRoster) return;
    this.lastVoiceRoster = key;
    this.emitEvent({ type: "voice_roster", roster: [...roster] });
  }

  /**
   * Emit the settings status tuple, dropping a frame that restates the last one.
   *
   * The suppression mirrors `recomputeFleetCost`: `publishSettingsStatus` recomposes on
   * every config write and after every sweep, so without this an operator toggling one
   * source's interval would push an identical tuple to every open dashboard. The compare
   * is a shallow field walk over a handful of small scalars and one bounded string tuple, so
   * serializing the entire payload would be the same answer at more cost.
   *
   * **Every field of the tuple has to appear below.** A field left out is not merely
   * compared loosely: it is a field whose CHANGE is silently dropped, because a tuple that
   * moved only there compares equal and no frame is sent. That includes the exact observed
   * repository keys: a count-preserving root swap still has to invalidate Dispatch.
   */
  emitSettingsStatus(status: SettingsStatus): void {
    const prev = this.lastSettingsStatus;
    const same =
      prev != null &&
      prev.inspector.enabled === status.inspector.enabled &&
      prev.inspector.mode === status.inspector.mode &&
      prev.shipping.autoMerge === status.shipping.autoMerge &&
      (prev.shipping.stacking ?? null) === (status.shipping.stacking ?? null) &&
      (prev.shipping.maxStackDepth ?? null) === (status.shipping.maxStackDepth ?? null) &&
      prev.taskSources.failing === status.taskSources.failing &&
      prev.pipelines.present === status.pipelines.present &&
      prev.pipelines.observing === status.pipelines.observing &&
      (prev.pipelines.launchRuntime ?? null) === (status.pipelines.launchRuntime ?? null) &&
      (prev.pipelines.observedRepoKeys?.length ?? 0) ===
        (status.pipelines.observedRepoKeys?.length ?? 0) &&
      (prev.pipelines.observedRepoKeys ?? []).every(
        (key, index) => key === status.pipelines.observedRepoKeys?.[index],
      ) &&
      sameTelemetrySummary(prev.telemetry, status.telemetry);
    this.lastSettingsStatus = status;
    if (same) return;
    this.emitEvent({ type: "settings_status", status });
  }

  /**
   * Announce that the per-harness dispatch defaults were rewritten.
   *
   * No no-change suppression, unlike `emitSettingsStatus`: this frame carries no body to
   * compare (see the event's declaration), and it is emitted only from the one route that
   * writes the config, so there is no recompute-driven caller to debounce. A write that
   * happens to store an identical config costs one re-read in each open dashboard.
   */
  emitHarnessesConfigChanged(): void {
    this.emitEvent({ type: "harnesses_config_changed" });
  }

  /** Announce that the bounded Worktrees route should be re-observed. */
  emitWorktreesChanged(source?: "automatic_cleanup"): void {
    this.emitEvent(source ? { type: "worktrees_changed", source } : { type: "worktrees_changed" });
  }

  /** Announce saved indexed directories, so every open window drops a list that no longer applies. */
  emitRepoIndexChanged(identity: string): void {
    this.emitEvent({ type: "repo_index_changed", identity });
  }

  /** Announce a clone job's change, so every open window re-reads the clone list. Carries the job id only. */
  emitRepoCloneChanged(id: string): void {
    this.emitEvent({ type: "repo_clone_changed", id });
  }

  /** Announce a repository's changed agent setup state, so an open new-task form re-reads its view. */
  emitRepoSetupChanged(repoRoot: string): void {
    this.emitEvent({ type: "repo_setup_changed", repoRoot });
  }

  /** Announce a saved database backup config, so every open Storage panel re-reads it. */
  emitStorageConfigChanged(): void {
    this.emitEvent({ type: "storage_config_changed" });
  }

  /** Announce a change to the achievements view; only the achievements tracker calls this. */
  emitAchievements(
    view: import("@shared/achievements.ts").AchievementsView,
    batch: import("@shared/achievements.ts").AchievementBatchView | null,
  ): void {
    this.emitEvent({ type: "achievements", view, batch });
  }

  /** Announce that the attention-inbox dismissals changed, so every dashboard re-reads them. */
  emitAttentionDismissalsChanged(): void {
    this.reloadReviewDismissals();
    this.refreshAllPendingCounts();
    this.emitEvent({ type: "attention_dismissals_changed" });
  }

  private reloadReviewDismissals(): boolean {
    try {
      const next = new Map<string, string>();
      for (const entry of this.inboxFiguresSources.readDismissals()) {
        if (entry.itemId.startsWith("review:")) next.set(entry.itemId, entry.occurrence);
      }
      this.reviewDismissals = next;
      if (this.reviewDismissalsRetry) {
        clearTimeout(this.reviewDismissalsRetry);
        this.reviewDismissalsRetry = null;
      }
      this.reviewDismissalsRetryFailures = 0;
      return true;
    } catch {
      // Retain the last known dismissals and retry with backoff so a transient read error
      // after a saved dismissal reconciles session counts automatically once reads recover.
      this.scheduleReviewDismissalsRetry();
      return false;
    }
  }

  private scheduleReviewDismissalsRetry(): void {
    if (this.reviewDismissalsRetry) return;
    const baseMs = Math.max(1, this.inboxFiguresSources.reviewDismissalsRetryMs ?? 250);
    const delayMs = Math.min(5_000, baseMs * 2 ** Math.min(this.reviewDismissalsRetryFailures, 5));
    this.reviewDismissalsRetryFailures += 1;
    const timer = setTimeout(() => {
      this.reviewDismissalsRetry = null;
      if (!this.reloadReviewDismissals()) return;
      this.refreshAllPendingCounts();
      this.invalidateReportCounts();
    }, delayMs);
    timer.unref();
    this.reviewDismissalsRetry = timer;
  }

  /**
   * Announce that the local archive library moved.
   *
   * Raised once per reconciliation BATCH by the archive manager, never per bundle: the
   * reconciler already coalesces a pass into one decision about whether derived state
   * changed, and this is the frame that carries it. Content-free for the reason the event's
   * declaration gives - archive history is bounded, filtered, paginated HTTP state, and it
   * stays out of both this frame and the reconnect snapshot.
   */
  emitArchiveChanged(): void {
    this.emitEvent({ type: "archive_changed" });
  }

  /** Announce one fully committed, reconciled settings restore to every open dashboard. */
  emitSettingsRestored(event: {
    snapshotId: string;
    restoredAt: string;
    requestId: string;
  }): void {
    const restored: SettingsRestoredEvent = { type: "settings_restored", ...event };
    this.latestSettingsRestore = restored;
    this.emitEvent(restored);
  }

  /** Shared binding for private click authorization and the resulting transient grant. */
  sessionControlIdentity(id: string): string | null {
    return this.boundIdentity(id, false);
  }

  /** A restored SDK process may verify the same native conversation and work episode. */
  operatorReplyIdentity(id: string, episode: "live" | "recorded" = "live"): string | null {
    return this.boundIdentity(id, true, episode);
  }

  private boundIdentity(id: string, forReply: boolean, source: "live" | "recorded" = "live"): string | null {
    const session = this.sessions.get(id);
    if (!session || session.state === "exited" || session.state === "stopping" || this.sessionResetInProgress(id)) return null;
    const episode = source === "recorded" ? this.recordedWorkEpisodeForSession(id) : this.workEpisodeForSession(id);
    if (!episode || episode.awaitingAgentRebind) return null;
    return JSON.stringify([forReply && session.runtime === "sdk" ? null : session.pid, session.agentSessionId, session.cwd, episode.episodeId, this.taskForSession(id, session.cwd)?.id ?? null]);
  }

  /** The ask `SessionControlRequests` is drawing for one session, or null. */
  sessionControlRequest(id: string): SessionControlRequestView | null {
    return this.sessionControlRequests.get(id) ?? null;
  }

  /**
   * Adopt `SessionControlRequests`' answer for one session and re-emit it. Returns false for a
   * session the registry does not hold, so the manager can drop an ask that outlived it.
   */
  setSessionControlRequest(id: string, request: SessionControlRequestView | null): boolean {
    const session = this.sessions.get(id);
    if (request && session) this.sessionControlRequests.set(id, request);
    else this.sessionControlRequests.delete(id);
    if (!session) return false;
    const next: Session = { ...session, sessionControlRequest: request };
    this.sessions.set(id, next);
    this.emitSession(next);
    return true;
  }

  /** Grants never survive a daemon restart, reset, or replacement work episode. */
  sessionControlEnabled(id: string, required: SessionGrantScope = "control"): boolean {
    const grant = this.sessionControlGrants.get(id);
    if (!grant) return false;
    const valid = grant.identity === this.sessionControlIdentity(id);
    if (!valid) this.sessionControlGrants.delete(id);
    return valid && (required === "read" || grant.scope === "control");
  }

  /** Comparison only. A menu grant is a new issuance even on the same
   * conversation. A verified resident launch restores its one run-bound grant. */
  sessionControlGrant(id: string): { scope: SessionGrantScope; grantId: string } | null {
    if (!this.sessionControlEnabled(id, "read")) return null;
    const { scope, grantId } = this.sessionControlGrants.get(id)!;
    return { scope, grantId };
  }

  setSessionControlEnabled(id: string, enabled: boolean, scope: SessionGrantScope = "control", residentRunId?: string): boolean {
    const session = this.sessions.get(id);
    if (!session || session.state === "exited" || session.state === "stopping") return false;
    const identity = this.sessionControlIdentity(id);
    if (enabled && !identity) return false;
    if (enabled) this.sessionControlGrants.set(id, { identity: identity!, scope, grantId: residentRunId ?? randomUUID() });
    else this.sessionControlGrants.delete(id);
    const next = { ...session, sessionControlEnabled: enabled && scope === "control", sessionInspectionOnly: enabled && scope === "read" };
    this.sessions.set(id, next);
    this.emitSession(next);
    return true;
  }

  sessionIds(): IterableIterator<string> {
    return this.sessions.keys();
  }

  getSession(id: string): Session | undefined {
    return this.sessions.get(id);
  }

  missionLaunchHomeForSession(id: string): string | null {
    return this.missionLaunchHomes.get(id) ?? null;
  }

  /**
   * Detach and retire the failed Engineer host before a recovery launches its replacement.
   * The existing eviction path remains the sole producer of session_remove.
   */
  async replacePipelineEngineerHost(
    taskId: string,
    sessionId: string,
    stop: () => Promise<void>,
  ): Promise<boolean> {
    const task = this.tasks.get(taskId);
    const session = this.sessions.get(sessionId);
    if (!task || task.kind !== "pipeline" || task.sessionId !== sessionId || !session) {
      return false;
    }
    this.upsertTask({ ...task, sessionId: null, updatedAt: Date.now() });
    try {
      await stop();
    } catch (error) {
      const held = this.tasks.get(taskId);
      if (held?.sessionId === null) {
        this.upsertTask({ ...held, sessionId, updatedAt: Date.now() });
      }
      throw error;
    }
    const current = this.sessions.get(sessionId);
    if (current) this.beginEviction(current, "retired");
    return true;
  }

  /**
   * Retire the agent of a concluded recurring mission run that would not stop when asked.
   *
   * The escalation behind the four-minute guarantee, and the reason it exists at all: asking
   * politely is not a guarantee. A stop the multiplexer refuses, or a driver that accepts one
   * and then does not go, used to mean the closure retried for ever while the session stayed on
   * the fleet - which is the state the whole boundary was built to make impossible.
   *
   * NOT a second eviction path. It goes through `beginEviction`, exactly as
   * `replacePipelineEngineerHost` does, so `session_remove` keeps its single producer and every
   * durable subscriber - workflow bindings, task settling, review orphaning - sees the ordinary
   * event. `beginEviction` is idempotent through its own timer, so a session already on its way
   * out keeps the deadline it had.
   *
   * Self-authorizing rather than trusting its caller: it retires a session only when the
   * DURABLE closure ledger says that exact task is owed that exact session's close. A caller
   * that has confused two sessions cannot get one retired through here.
   *
   * Retirement is not proof of runtime shutdown. Persist it before eviction so discovery
   * cannot readopt a surviving process, and retain its cleanup target until observation or
   * the SDK supervisor confirms the runtime is gone.
   */
  retireConcludedMissionSession(taskId: string, sessionId: string): boolean {
    const owed = getTaskSessionClosure(taskId);
    if (!owed || owed.sessionId !== sessionId) return false;
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    retireTaskSessionClosure(taskId, sessionId, Date.now());
    if (!this.retiredMissionTargets.has(sessionId)) this.retiredMissionTargets.set(sessionId, session);
    this.beginEviction(session, "retired");
    return owed.retiredAt === null;
  }

  missionSessionClosureTarget(sessionId: string): Session | undefined {
    return this.retiredMissionTargets.get(sessionId) ?? this.sessions.get(sessionId);
  }

  forgetMissionSessionClosureTarget(sessionId: string): void {
    this.retiredMissionTargets.delete(sessionId);
  }

  beginManagedPipelineLaunch(taskId: string, sessionId: string, cwd: string): void {
    this.managedPipelineLaunches.set(sessionId, { taskId, sessionId, cwd });
  }

  endManagedPipelineLaunch(taskId: string, sessionId: string): void {
    const launch = this.managedPipelineLaunches.get(sessionId);
    if (launch?.taskId === taskId) this.managedPipelineLaunches.delete(sessionId);
  }

  managedPipelineLaunch(sessionId: string): ManagedPipelineLaunch | null {
    return this.managedPipelineLaunches.get(sessionId) ?? null;
  }

  beginPipelineEngineerReservation(taskId: string): void {
    if (this.pipelineEngineerReservations.has(taskId)) {
      throw new Error(`Pipeline task ${taskId} already has an Engineer reservation in flight`);
    }
    let settleReservation!: (bound: boolean) => void;
    let settleCancellation!: () => void;
    this.pipelineEngineerReservations.set(taskId, {
      cancelRequested: false,
      reservationSettled: false,
      reservation: new Promise<boolean>((resolve) => {
        settleReservation = resolve;
      }),
      settleReservation,
      cancellationSettled: false,
      cancellation: new Promise<void>((resolve) => {
        settleCancellation = resolve;
      }),
      settleCancellation,
    });
  }

  requestPipelineEngineerReservationCancellation(taskId: string): Promise<boolean> | null {
    const boundary = this.pipelineEngineerReservations.get(taskId);
    if (!boundary) return null;
    if (boundary.cancellationSettled) {
      boundary.cancellationSettled = false;
      boundary.cancellation = new Promise<void>((resolve) => {
        boundary.settleCancellation = resolve;
      });
    }
    boundary.cancelRequested = true;
    return boundary.reservation;
  }

  settlePipelineEngineerReservation(taskId: string, bound: boolean): boolean {
    const boundary = this.pipelineEngineerReservations.get(taskId);
    if (!boundary) return false;
    if (!boundary.reservationSettled) {
      boundary.reservationSettled = true;
      boundary.settleReservation(bound);
    }
    return boundary.cancelRequested;
  }

  waitForPipelineEngineerReservationCancellation(taskId: string): Promise<void> | null {
    return this.pipelineEngineerReservations.get(taskId)?.cancellation ?? null;
  }

  finishPipelineEngineerReservationCancellation(taskId: string, cancelled: boolean): void {
    const boundary = this.pipelineEngineerReservations.get(taskId);
    if (!boundary || boundary.cancellationSettled) return;
    if (!cancelled) boundary.cancelRequested = false;
    boundary.cancellationSettled = true;
    boundary.settleCancellation();
  }

  claimPipelineEngineerHostLaunch(taskId: string): Promise<void> | null {
    const boundary = this.pipelineEngineerReservations.get(taskId);
    if (!boundary) return null;
    if (boundary.cancelRequested) return boundary.cancellation;
    this.pipelineEngineerReservations.delete(taskId);
    return null;
  }

  endPipelineEngineerReservation(taskId: string): void {
    const boundary = this.pipelineEngineerReservations.get(taskId);
    if (!boundary) return;
    if (!boundary.reservationSettled) boundary.settleReservation(false);
    if (!boundary.cancellationSettled) boundary.settleCancellation();
    this.pipelineEngineerReservations.delete(taskId);
  }

  registerManagedPipelineCaller(
    taskId: string,
    sessionId: string,
    cwd: string,
    credential: string,
  ): void {
    this.managedPipelineCallers.set(credential, {
      taskId,
      sessionId,
      cwd,
      expiresAt: Date.now() + PIPELINE_CALLER_CREDENTIAL_TTL_MS,
    });
  }

  endManagedPipelineCaller(taskId: string, sessionId: string, credential: string): void {
    const caller = this.managedPipelineCallers.get(credential);
    if (caller?.taskId === taskId && caller.sessionId === sessionId) {
      this.managedPipelineCallers.delete(credential);
    }
  }

  managedPipelineCaller(credential: string): ManagedPipelineCaller | null {
    const caller = this.managedPipelineCallers.get(credential) ?? null;
    if (caller && caller.expiresAt <= Date.now()) {
      this.managedPipelineCallers.delete(credential);
      return null;
    }
    return caller;
  }

  /**
   * Surface an accepted SDK stop while its driver drains.
   *
   * This is deliberately NOT eviction. The card remains registered, no durable subscriber
   * runs, and only the driver's later `exited` event may enter `beginEviction`. The previous
   * presentation fields are returned so the supervisor can put the card back if requesting
   * the stop itself fails while the handle is still live.
   */
  markSessionStopping(id: string): Pick<Session, "state" | "stateConfirmed" | "activity" | "lastActivity"> | null {
    const session = this.sessions.get(id);
    if (!session || session.state === "exited") return null;
    const previous = {
      state: session.state,
      stateConfirmed: session.stateConfirmed,
      activity: session.activity,
      lastActivity: session.lastActivity,
    };
    if (session.state === "stopping") return previous;
    const now = Date.now();
    const stopping: Session = {
      ...session,
      state: "stopping",
      stateConfirmed: true,
      activity: null,
      lastActivity: now,
    };
    this.sessions.set(id, stopping);
    this.emitSession(stopping);
    return previous;
  }

  /** Undo only the transient presentation written by `markSessionStopping`. */
  restoreSessionAfterStopFailure(
    id: string,
    previous: Pick<Session, "state" | "stateConfirmed" | "activity" | "lastActivity">,
  ): void {
    const session = this.sessions.get(id);
    if (!session || session.state !== "stopping") return;
    const restored: Session = { ...session, ...previous };
    this.sessions.set(id, restored);
    this.emitSession(restored);
  }

  /** Resolve a durable conversation key back to its current live session. */
  sessionForNoteKey(noteKey: string): Session | undefined {
    if (transferForNote(noteKey)) return undefined;
    let owner: Session | undefined;
    for (const session of this.sessions.values()) {
      if (session.state === "exited" || noteKeyFor(session) !== noteKey) continue;
      if (owner) return undefined;
      owner = session;
    }
    return owner;
  }

  beginSessionReset(id: string): void {
    if (this.sessionControlGrants.has(id)) this.setSessionControlEnabled(id, false);
    this.resettingSessionCounts.set(id, (this.resettingSessionCounts.get(id) ?? 0) + 1);
    this.refreshPendingCount(id);
  }

  endSessionReset(id: string): void {
    const count = this.resettingSessionCounts.get(id);
    if (!count || count === 1) {
      this.resettingSessionCounts.delete(id);
      this.refreshPendingCount(id);
      return;
    }
    this.resettingSessionCounts.set(id, count - 1);
  }

  sessionResetInProgress(id: string): boolean {
    return this.resettingSessionCounts.has(id);
  }

  subscribe(fn: (e: ServerEvent) => void): () => void {
    this.on("event", fn);
    return () => this.off("event", fn);
  }

  /** A failed observer cannot interrupt publication of a review and Goal that committed together. */
  publishCommittedReview(id: string, publish: () => ReviewItem): ReviewItem {
    const previous = this.publishingCommittedReview;
    this.publishingCommittedReview = id;
    try {
      return publish();
    } finally {
      this.publishingCommittedReview = previous;
    }
  }

  /** Publish one driverless startup view after its durable row has been classified. */
  upsertRestoringSession(session: RestoringSession): void {
    this.restoringSessions.set(session.id, session);
    this.emitEvent({ type: "restoring_session_upsert", session });
  }

  /** Retire a startup view after real registration or the ordinary failure lifecycle. */
  removeRestoringSession(id: string): void {
    if (!this.restoringSessions.delete(id)) return;
    this.emitEvent({ type: "restoring_session_remove", id });
  }

  /** Completed process observations include retired terminals that have lost their dashboard card. */
  onDiscoveryCompleted(fn: (seen: ReadonlySet<string>) => void): () => void {
    this.on("discovery_completed", fn);
    if (this.lastDiscoveredIds) fn(this.lastDiscoveredIds);
    return () => this.off("discovery_completed", fn);
  }

  onSessionsObserved(fn: () => void): () => void {
    if (this.sweptSessions) {
      fn();
      return () => {};
    }
    this.once("sessions_observed", fn);
    return () => this.off("sessions_observed", fn);
  }

  /**
   * Fired when a hook PROVED a session's agent just ran `gh pr create`.
   *
   * Separate from `subscribe` because this is not a state change anyone renders - it
   * is a one-shot fact about consent, and the only listener is the Inspector's
   * adoption ledger. Pushed rather than polled precisely because nothing persists it:
   * `Session.prUrl` is rebuilt from the OS every sweep and says nothing about who
   * opened the PR, so if this event isn't caught as it happens the proof is gone and
   * the PR is indistinguishable from a stranger's forever after.
   *
   * Listeners must not throw; `applyHook` is on the hook-ingest path.
   */
  onPrOpened(fn: (e: PrOpened) => void): () => void {
    this.on("pr_opened", fn);
    return () => this.off("pr_opened", fn);
  }

  /** A projected pipeline moved, including the boot-time projection restore. */
  onPipelineRun(fn: (run: PipelineRun) => void): () => void {
    this.on("pipeline_run", fn);
    return () => this.off("pipeline_run", fn);
  }

  /**
   * Fired ONCE as a session starts being evicted, while its row and its transcript still
   * exist.
   *
   * The window this exists for is small and shuts hard: `beginEviction` gives a session
   * `EXIT_LINGER_MS` before `remove` deletes it, and that is SHORTER than some pollers'
   * intervals - so "catch it on the next tick" is not a strategy, it is a race that the
   * poller usually loses. A subscriber gets the transition itself instead.
   *
   * Deliberately not `session_remove`: by then the row is gone, and a listener that wanted
   * to record something ABOUT the session would have nowhere to put it.
   */
  onSessionExit(fn: (s: Session) => void): () => void {
    this.on("session_exit", fn);
    return () => this.off("session_exit", fn);
  }

  /**
   * Fired when the pull request a TASK's work episode produced was observed merged.
   *
   * Emitted from `reconcileWorkEpisodeMerge`, which is the one place both merge
   * observers converge: the per-session branch queries and the shared by-URL queries. That
   * matters more than it looks. Hanging this off YOLO mode's `maybeMerge` instead would
   * cover only the merges Mission Control performs, leaving a PR the OPERATOR merged to
   * strand its task exactly as before - and YOLO is off by default, so the fix would
   * ship dark. Hanging it off `Session.prState` would not work at all: this function
   * clears the match on merge, so the session never durably reads `merged`.
   *
   * NOT "the task is over". For a live task on the current binding, the merge is one half
   * of that answer and the agent having finished its episode is the other, which only
   * `TaskManager` can weigh - see `settleMergedTask`. What is announced here is the merge
   * of a current task binding, once.
   *
   * Listeners must not throw; this runs inside the PR poller's reconciliation.
   */
  onTaskPrMerged(fn: (e: TaskPrMerged) => void): () => void {
    this.on("task_pr_merged", fn);
    return () => this.off("task_pr_merged", fn);
  }

  /**
   * Fired when a pull request was FIRST associated with a task's work episode.
   *
   * Emitted from `acceptPrForEpisode` and `acceptRepoPrForEpisode`, which already compute
   * `firstAssociation` and are the two places the durable record gains a pull request -
   * and emitted only AFTER that durable write succeeded, because a signal about a record
   * that was not written is a comment about a link that does not exist. Once per (task,
   * repository): a second observation of the same url is not news, and the per-repo
   * emission is what makes a multi-repo task announce each of its pull requests rather
   * than only the primary's.
   *
   * Deliberately NOT `pr_opened` above. That signal is the hook's optimistic "the agent
   * ran `gh pr create`" evidence, scoped to a SESSION and carrying no task binding - which
   * is exactly right for the Inspector's per-PR adoption ledger and wrong here, where the
   * question is which TASK, and therefore which upstream item, this pull request belongs
   * to.
   *
   * Listeners must not throw; this runs inside the PR poller's reconciliation.
   */
  onTaskPrLinked(fn: (e: TaskPrLinked) => void): () => void {
    this.on("task_pr_linked", fn);
    return () => this.off("task_pr_linked", fn);
  }

  /**
   * Fired once per by-URL reconciliation pass that recorded at least one merge.
   *
   * The periodic backstop behind session-independent completion, and deliberately not a
   * second timer: the PR poller's own tick is the clock. `task_pr_merged` above cannot
   * serve this - it announces only a current task binding, and its consumer handles only
   * live `running`/`dispatching` tasks. Historical bindings and already-terminal rows are
   * exactly what this signal must also wake. This says only "the durable record moved",
   * leaving `TaskManager.reconcileMergedTasks` to decide what that completes: the Registry
   * stores, the TaskManager decides, the same split `session_remove` makes.
   *
   * Listeners must not throw; this runs inside the PR poller's reconciliation.
   */
  onPrMergesRecorded(fn: () => void): () => void {
    this.on("pr_merges_recorded", fn);
    return () => this.off("pr_merges_recorded", fn);
  }

  /**
   * Fired with a task id when one of its same-session stacked pull requests merged or closed.
   *
   * The task's agent may still be here and idle, and nothing else would touch that session
   * again, so `TaskManager` re-asks the live-agent settle for it. Listeners must not throw.
   */
  onStackedPrsMoved(fn: (taskId: string) => void): () => void {
    this.on("task_stacked_prs_moved", fn);
    return () => this.off("task_stacked_prs_moved", fn);
  }

  /**
   * A pending turn POSITIVELY reached the agent.
   *
   * Raised from the one place that already knew it - `PendingTurnManager.journalDelivered`,
   * whose two callers are the only sites that retire a CLAIMED row - so this is a second
   * subscriber to an established fact rather than a second mechanism. `journalScoutPrompt`
   * was the first, and it stays exactly where it was.
   *
   * **Submitting is not delivering, and a row leaving `pending_turns` is not proof of
   * delivery either.** `submit()` only creates a `queued` row; `recallPendingTurn` and
   * `dropQueuedPendingTurns` remove rows that never went anywhere. A consumer that needs to
   * know a turn's bytes were taken keys off this and off nothing else.
   *
   * Emitted synchronously, with no `await` between the row's retirement and this call, so a
   * poller can never observe the window in between - which is what lets the walkthrough read
   * "the row is gone and this never fired" as a recall rather than as a race.
   *
   * Listeners must not throw; this runs inside a delivery.
   */
  onTurnDelivered(fn: (e: TurnDelivered) => void): () => void {
    this.on("turn_delivered", fn);
    return () => this.off("turn_delivered", fn);
  }

  /** Announce a confirmed delivery. `PendingTurnManager.journalDelivered` is the only caller. */
  turnDelivered(e: TurnDelivered): void {
    if (e.spoken) this.confirmSpokenDelivery(e.turnId, e.spoken);
    this.emit("turn_delivered", e);
  }

  /** A transport acceptance can require a later read. Neither native evidence
   * nor the operator marking an uncertain send should emit a second delivery. */
  confirmSpokenDelivery(id: string, evidence: NonNullable<TurnDelivered["spoken"]> | "native-read" | "marked-sent") {
    if (typeof evidence !== "string" && evidence.awaitingRead) return;
    this.voiceRouter?.settleSpoken(id, "sent");
  }

  /**
   * A driver-run session's conversation was compacted. Internal, like `onTurnDelivered`: the
   * resident loop owes the next wake a restatement of the standing task. Listeners must not throw.
   */
  onCompacted(fn: (e: SessionCompacted) => void): () => void {
    this.on("session_compacted", fn);
    return () => this.off("session_compacted", fn);
  }

  /**
   * A driver-run session's turn ended, with the failure its provider reported, if any. Internal,
   * like `onCompacted`: a resident's model fallback relaunches on an `exhausted` one, and an
   * ordinary end tells it the last human message was answered (`src/server/residents/fallback.ts`).
   * Listeners must not throw.
   */
  onDriverTurnDone(fn: (e: DriverTurnDone) => void): () => void {
    this.on("driver_turn_done", fn);
    return () => this.off("driver_turn_done", fn);
  }

  /** The operator stopped a session's running turn. Whatever it ends with is no failure of its own. */
  noteTurnStopped(sessionId: string): void {
    this.emit("turn_stopped", sessionId);
  }

  /** Listeners must not throw. */
  onTurnStopped(fn: (sessionId: string) => void): () => void {
    this.on("turn_stopped", fn);
    return () => this.off("turn_stopped", fn);
  }

  /** Internal Inspector-to-workflow wakeup. This is deliberately not browser SSE. */
  onInspectionUpdated(fn: (e: InspectionUpdated) => void): () => void {
    this.on("inspection_updated", fn);
    return () => this.off("inspection_updated", fn);
  }

  /**
   * Refresh one adopted ledger row and report the GitHub observation that caused it.
   * Finding bodies stay in SQLite; the signal carries only the compact inspection row.
   */
  inspectionUpdated(
    prKey: string,
    observedHeadSha: string | null,
    observedState: InspectionUpdated["observedState"],
    observedAt = Date.now(),
    reviewHold?: boolean,
  ): void {
    const ledger = loadInspectorInspection(prKey);
    if (!ledger) return;
    this.inspections.set(prKey, ledger);
    this.emit("inspection_updated", {
      prKey,
      observedHeadSha,
      observedState,
      observedAt,
      ledger,
      ...(reviewHold !== undefined ? { reviewHold } : {}),
    } satisfies InspectionUpdated);
  }

  onInspectorConfigChanged(fn: (rows: ReadonlyMap<string, InspectorInspection>) => void): () => void {
    this.on("inspector_config_changed", fn);
    return () => this.off("inspector_config_changed", fn);
  }

  /** The refreshed ledger is one settings invalidation, irrespective of its history size. */
  inspectorConfigChanged(): void {
    this.refreshInspections();
    this.emit("inspector_config_changed", this.inspections);
  }

  /**
   * Broadcast one change, and keep a change CAUSED BY that broadcast behind it.
   *
   * The queue is the whole of this. Listeners run synchronously, and one of them - the task
   * manager - concludes work from what it just heard: a `session_upsert` carrying a merged
   * pull request makes it complete the task, which writes a new session entry and emits
   * again, from inside the first emit. Delivered depth-first, the browser then receives the
   * CONSEQUENCE before the event that caused it, and last-write-wins leaves it holding the
   * stale one - a finished task drawn as still running, for as long as nothing else happens
   * to that session. Which, for a task that has just finished, is a long time.
   *
   * So a nested emit is queued and delivered after the outer one drains, and the wire order
   * matches the order the store actually moved in. Still fully synchronous by the time this
   * returns, which every caller and every test that asserts straight after an `applyHook` or
   * a `reconcilePrs` depends on - this is a reordering, not a deferral.
   */
  private emitEvent(e: ServerEvent): void {
    if (this.emitting) {
      this.emitQueue.push(e);
      return;
    }
    this.emitting = true;
    try {
      this.deliverEvent(e);
      // `shift` rather than a for-of: a delivery can queue more, and those belong at the
      // back of this same drain rather than in a second one.
      while (this.emitQueue.length > 0) this.deliverEvent(this.emitQueue.shift()!);
    } finally {
      this.emitting = false;
      // A listener that threw abandons the drain; clearing keeps the next emit from
      // replaying a burst whose ordering no longer means anything.
      this.emitQueue.length = 0;
    }
  }

  private deliverEvent(event: ServerEvent): void {
    // A task leaves the daemon as every task read returns it: with only its current session's
    // shaping record, and none while the flag is off. Memory may still hold an earlier launch's
    // (see `withShaping`).
    // A session's task card is gated the same way.
    const e: ServerEvent = event.type === "task_upsert"
      && (event.task.shaping !== undefined || event.task.shapingContext !== undefined || event.task.shapingDelivery !== undefined)
      ? { ...event, task: taskShapingForReads(event.task) }
      : event.type === "session_upsert" && event.session.task?.shaping !== undefined
        ? { ...event, session: sessionShapingForReads(event.session) }
        : event;
    // Drop the Inbox figures' memo before any counts reader hears the event that staled it.
    if (invalidatesReportCounts(e)) this.inboxFiguresMemo = null;
    if (this.publishingCommittedReview) {
      for (const listener of this.rawListeners("event")) {
        try {
          listener.call(this, e);
        } catch (error) {
          console.warn(`[registry] listener failed during publication of committed review ${this.publishingCommittedReview}`, error);
        }
      }
    } else {
      this.emit("event", e);
    }
    // The Line's one hook into the stores it folds over.
    //
    // Here rather than in each of the ten `upsert*`/`remove*` methods, and that is the whole
    // reason it is correct: every path that changes a store MUST emit, or no dashboard would
    // see the change either - so a mutation path added later cannot forget to refresh the
    // strip the way it could forget a call at its own end. The recompute is coalesced and
    // change-gated, so a burst costs one fold and a fold that moved nothing costs no frame.
    if (LINE_INPUT_EVENTS.has(e.type)) this.scheduleLineRecompute();
    if (e.type === "session_upsert") this.workStreams?.observeSessionUpsert(e.session);
    else if (e.type === "session_remove") this.workStreams?.observeSessionRemove(e.id);
  }
  private managedViewFor(s: Session): Session["managedEpisode"] {
    const taskId = dbTaskIdForSession(s.id);
    return observeManagedEpisode(s, taskId ? this.tasks.get(taskId) ?? getDurableTask(taskId) : undefined);
  }

  private applyCreatedPrimaryPr(next: Session, binding: SessionWorkEpisode | null, url: string): boolean {
    // A creation can precede the first authoritative poll, or replay after a
    // replacement was accepted. Only the poller can replace a bound primary.
    const accepted = binding && !binding.awaitingAgentRebind && binding.agentSessionId === next.agentSessionId ? binding : null;
    if (accepted && ((accepted.prUrl && accepted.prUrl !== url) || accepted.mergedAt !== null)) return false;
    const recorded = !!accepted && recordManagedPrObservation(url, "open", accepted, "creation");
    if (!recorded && accepted) {
      const episode = managedEpisode(accepted.episodeId);
      if (episode?.observedPrState === "closed" || episode?.observedPrState === "merged") {
        const changed = next.prState !== episode.observedPrState || next.managedEpisode?.observedPrState !== episode.observedPrState;
        next.prState = episode.observedPrState;
        return changed;
      }
    }
    next.prUrl = url;
    next.prNumber = prNumberFromUrl(url);
    next.prState = "open";
    next.prChecks = null;
    next.prCheckDetails = null;
    return recorded;
  }

  private emitSession(s: Session): void {
    // Wait bookkeeping writes SQLite, and must never stop a publish: a failure is logged, and the
    // wait is left to a later reading, `pruneAwaitings` or its own deadline.
    try {
      this.observeAwaitingTurn(s);
    } catch (err) {
      console.error(`[registry] could not judge the wait of session ${s.id}:`, err);
    }
    s.managedEpisode = this.managedViewFor(s);
    s.sessionControlEnabled = this.sessionControlEnabled(s.id);
    s.sessionInspectionOnly = !s.sessionControlEnabled && this.sessionControlEnabled(s.id, "read");
    s.sessionControlRequest = this.sessionControlRequests.get(s.id) ?? null;
    s.pause = this.sessionPauses.get(s.id) ?? null;
    s.resumedAt = this.sessionResumes.get(s.id) ?? null;
    this.emitEvent({ type: "session_upsert", session: s });
  }

  /**
   * Atomically replace every settings-owned Library projection after a restore commit.
   * Phase 3 supplies the one global invalidation later; this boundary emits no row burst.
   */
  replaceSettingsCatalogs(catalogs: {
    personas: readonly PersonaView[];
    sessionActions: readonly SessionAction[];
    workflowCommands: readonly WorkflowCommandView[];
    workflows: readonly WorkflowSummary[];
  }): void {
    const personas = new Map(catalogs.personas.map((row) => [row.id, row]));
    const sessionActions = new Map(catalogs.sessionActions.map((row) => [row.id, row]));
    const workflowCommands = new Map(catalogs.workflowCommands.map((row) => [row.slot, row]));
    const workflows = listedWorkflows(catalogs.workflows);
    this.personas = personas;
    this.sessionActions = sessionActions;
    this.workflowCommands = workflowCommands;
    this.workflowSummaries = workflows;
  }

  // ---- workflow Persona catalog ----

  /** Boot-time catalog install. It precedes serving SSE, so no incremental emit is needed. */
  initializePersonas(personas: PersonaView[]): void {
    this.personas = new Map(personas.map((persona) => [persona.id, persona]));
  }

  upsertPersona(persona: PersonaView): void {
    this.personas.set(persona.id, persona);
    this.emitEvent({ type: "persona_upsert", persona });
  }

  removePersona(id: string): void {
    if (this.personas.delete(id)) this.emitEvent({ type: "persona_remove", id });
  }

  // ---- Global Command catalog ----

  /** Boot-time catalog install. It precedes serving SSE, so no incremental emit is needed. */
  initializeWorkflowCommands(views: WorkflowCommandView[]): void {
    this.workflowCommands = new Map(views.map((view) => [view.slot, view]));
  }

  /**
   * The ONLY incremental Command event, and it carries a whole slot.
   *
   * There is no remove twin: a built-in slot is never deleted, only emptied, and an emptied
   * slot is still four cards' worth of live state ("Not configured") rather than an absence.
   */
  upsertWorkflowCommand(view: WorkflowCommandView): void {
    this.workflowCommands.set(view.slot, view);
    this.emitEvent({ type: "workflow_command_upsert", command: view });
  }

  // ---- workflow SessionAction catalog ----

  /** Boot-time catalog install. It precedes serving SSE, so no incremental emit is needed. */
  initializeSessionActions(actions: SessionAction[]): void {
    this.sessionActions = new Map(actions.map((action) => [action.id, action]));
  }

  /** One SessionAction as the catalog holds it now: an edited built-in carries its edit. */
  getSessionAction(id: string): SessionAction | undefined {
    return this.sessionActions.get(id);
  }

  /**
   * Archive comes through HERE and not through `removeSessionAction`. An archived action is
   * still addressable - drafts and published versions name its id, and history reports it -
   * so dropping it from the browser's map would make an existing node's source unnameable.
   */
  upsertSessionAction(action: SessionAction): void {
    this.sessionActions.set(action.id, action);
    this.emitEvent({ type: "session_action_upsert", action });
  }

  removeSessionAction(id: string): void {
    if (this.sessionActions.delete(id)) this.emitEvent({ type: "session_action_remove", id });
  }

  // ---- workflow definition catalog ----

  initializeWorkflows(workflows: WorkflowSummary[]): void {
    this.workflowSummaries = listedWorkflows(workflows);
  }

  upsertWorkflow(workflow: WorkflowSummary): void {
    if (!workflowListed(workflow)) return this.removeWorkflow(workflow.id);
    this.workflowSummaries.set(workflow.id, workflow);
    this.emitEvent({ type: "workflow_upsert", workflow });
  }

  removeWorkflow(id: string): void {
    if (this.workflowSummaries.delete(id)) this.emitEvent({ type: "workflow_remove", id });
  }

  initializeWorkflowRuns(engine: WorkflowEngine, runs: WorkflowRunSummary[]): void {
    for (const [id, owner] of this.workflowRunEngines) {
      if (owner === engine) {
        this.workflowRuns.delete(id);
        this.workflowRunEngines.delete(id);
      }
    }
    for (const run of runs) {
      this.workflowRuns.set(run.id, run);
      this.workflowRunEngines.set(run.id, engine);
    }
  }

  /** Live workflow ownership without computing the full dashboard snapshot. */
  workflowRunSummaries(): WorkflowRunSummary[] {
    return [...this.workflowRuns.values()];
  }

  upsertWorkflowRun(run: WorkflowRunSummary, engine?: WorkflowEngine): void {
    const firstPublication = !this.workflowRuns.has(run.id);
    this.workflowRuns.set(run.id, run);
    this.workflowRunEngines.set(run.id, engine ?? this.workflowRunEngines.get(run.id) ?? "v1");
    // The first run freezes the binding's Goal before the manager publishes it.
    if (firstPublication) this.syncSessionsForGoal(run.noteKey);
    this.emitEvent({ type: "workflow_run_upsert", run });
  }

  removeWorkflowRun(id: string): void {
    this.workflowRunEngines.delete(id);
    if (this.workflowRuns.delete(id)) this.emitEvent({ type: "workflow_run_remove", id });
  }

  initializeWorkflowBindings(engine: WorkflowEngine, bindings: WorkflowBindingSummary[]): void {
    for (const [id, owner] of this.workflowBindingEngines) {
      if (owner === engine) {
        this.workflowBindings.delete(id);
        this.workflowBindingEngines.delete(id);
      }
    }
    for (const binding of bindings) {
      this.workflowBindings.set(binding.id, binding);
      this.workflowBindingEngines.set(binding.id, engine);
    }
  }

  upsertWorkflowBinding(binding: WorkflowBindingSummary, engine?: WorkflowEngine): void {
    const previous = this.workflowBindings.get(binding.id);
    this.workflowBindings.set(binding.id, binding);
    this.workflowBindingEngines.set(
      binding.id,
      engine ?? this.workflowBindingEngines.get(binding.id) ?? "v1",
    );
    const oldActiveKey = previous?.state === "active" ? previous.noteKey : null;
    const activeKey = binding.state === "active" ? binding.noteKey : null;
    if (activeKey !== oldActiveKey) {
      if (oldActiveKey) this.syncSessionsForGoal(oldActiveKey);
      if (activeKey) this.syncSessionsForGoal(activeKey);
    }
    this.emitEvent({ type: "workflow_binding_upsert", binding });
  }

  removeWorkflowBinding(id: string): void {
    const previous = this.workflowBindings.get(id);
    if (!previous) return;
    this.workflowBindings.delete(id);
    this.workflowBindingEngines.delete(id);
    if (previous.state === "active") this.syncSessionsForGoal(previous.noteKey);
    this.emitEvent({ type: "workflow_binding_remove", id });
  }

  // ---- ensemble catalog ----

  /** Boot-time catalog install. It precedes serving SSE, so no incremental emit is needed. */
  initializeEnsembles(summaries: EnsembleSummary[]): void {
    this.ensembles = new Map(summaries.map((summary) => [summary.id, summary]));
  }

  upsertEnsemble(summary: EnsembleSummary): void {
    this.ensembles.set(summary.id, summary);
    this.emitEvent({ type: "ensemble_upsert", ensemble: summary });
  }

  removeEnsemble(id: string): void {
    if (this.ensembles.delete(id)) this.emitEvent({ type: "ensemble_remove", id });
  }

  /**
   * Teach the registry how to say which ensemble member a task is.
   *
   * A registered lookup rather than an import, so this file keeps no dependency on the
   * ensemble store and the projection stays one in-memory map read - `taskSummaryFor` runs
   * for every session on every discovery sweep, and a SQLite query there would be a query
   * per session per 1.5 seconds for a feature most operators are not using.
   */
  registerEnsembleProjection(lookup: (taskId: string) => TaskEnsembleLink | null): void {
    this.ensembleProjection = lookup;
    for (const id of this.sessions.keys()) this.resyncSessionTask(id);
  }

  // ---- schedule catalog (Recurring Missions live state) ----
  //
  // The schedule service is the only writer of the schedule tables; these methods are the
  // live-state adapter it notifies, and each emits AFTER the durable write it reflects (an
  // SSE emission cannot be rolled back). `upsertSchedule` / `removeSchedule` are the two
  // halves of the `ScheduleNotifier` the manager was built against in Phase 2.

  getSchedule(id: string): MissionSchedule | undefined {
    return this.schedules.get(id);
  }

  listSchedules(): MissionSchedule[] {
    return [...this.schedules.values()];
  }

  upsertSchedule(schedule: MissionSchedule): void {
    this.schedules.set(schedule.id, schedule);
    this.emitEvent({ type: "schedule_upsert", schedule });
  }

  // Emitted even when the mission was not live: deleting an ARCHIVED mission removes nothing
  // from this catalog, but every open Missions panel still has to hear it to drop the row
  // from its Archived list and count. A client drops an unknown id as a no-op.
  removeSchedule(id: string): void {
    this.schedules.delete(id);
    this.emitEvent({ type: "schedule_remove", id });
  }

  // ---- resident profiles (live catalog) ----
  //
  // The same notifier shape as the schedule catalog above: `ResidentManager` writes the tables,
  // then calls these, so every frame follows the durable write it reflects.

  getResidentProfile(id: string): ResidentProfile | undefined {
    return this.residentProfiles.get(id);
  }

  listResidentProfiles(): ResidentProfile[] {
    return [...this.residentProfiles.values()];
  }

  upsertResidentProfile(profile: ResidentProfile): void {
    if (profile.archivedAt !== null) {
      this.removeResidentProfile(profile.id);
      return;
    }
    this.residentProfiles.set(profile.id, profile);
    this.emitEvent({ type: "resident_profile_upsert", profile });
  }

  removeResidentProfile(id: string): void {
    if (this.residentProfiles.delete(id)) this.emitEvent({ type: "resident_profile_remove", id });
  }

  listResidentRuns(): ResidentRunSummary[] {
    return [...this.residentRuns.values()];
  }

  /** Announce a live run. `ResidentManager` calls this after the write it reflects. */
  upsertResidentRun(summary: ResidentRunSummary): void {
    this.residentRuns.set(summary.id, summary);
    this.emitEvent({ type: "resident_run_upsert", run: summary });
  }

  removeResidentRun(id: string): void {
    if (this.residentRuns.delete(id)) this.emitEvent({ type: "resident_run_remove", id });
  }

  /** Replace the live catalog after a settings restore, emitting only what changed. */
  replaceResidentProfiles(profiles: readonly ResidentProfile[]): void {
    const next = new Map(profiles.filter((profile) => profile.archivedAt === null)
      .map((profile) => [profile.id, profile]));
    for (const id of Array.from(this.residentProfiles.keys())) {
      if (!next.has(id)) this.removeResidentProfile(id);
    }
    for (const profile of next.values()) {
      const current = this.residentProfiles.get(profile.id);
      if (current && current.revision === profile.revision && current.updatedAt === profile.updatedAt) continue;
      this.upsertResidentProfile(profile);
    }
  }

  // ---- line comments in the Files workspace ----
  //
  // The same shape as the two catalogs below: this class holds the live projection and
  // emits the frames, while `db.ts` owns the SQL and `FileCommentManager` owns the
  // session-scoped lifetime. Nothing here knows what an anchor is or when a comment is
  // due to be sent - those are the shared anchor module's and phase 3's.

  listFileCommentThreads(): FileCommentThread[] {
    return [...this.fileCommentThreads.values()];
  }

  getFileCommentThread(id: string): FileCommentThread | undefined {
    return this.fileCommentThreads.get(id);
  }

  /** This session's threads, in queue order then creation order - the gutter's read. */
  fileCommentThreadsForSession(sessionId: string): FileCommentThread[] {
    return [...this.fileCommentThreads.values()]
      .filter((t) => t.sessionId === sessionId)
      .sort(
        (a, b) =>
          (a.queueSeq ?? Number.MAX_SAFE_INTEGER) - (b.queueSeq ?? Number.MAX_SAFE_INTEGER) ||
          a.createdAt - b.createdAt,
      );
  }

  /**
   * Adopt a thread and tell every browser.
   *
   * Unconditional, unlike `upsertPipelineRun`'s suppression: nothing polls this table, so
   * every call here is already a write somebody made - a keystroke in a draft, a reorder, a
   * re-anchor, an agent's reply. There is no cadence to protect a quiet fleet from.
   */
  upsertFileCommentThread(thread: FileCommentThread): void {
    this.fileCommentThreads.set(thread.id, thread);
    this.emitEvent({ type: "file_comment_thread_upsert", thread });
  }

  /**
   * A thread left the live collection - deleted outright, or settled to `orphaned` because
   * its session went away.
   *
   * The orphan case is NOT a durable delete: the row survives by UPDATE, which is the
   * standing rule for session-scoped cleanup here. This only says the browser should stop
   * holding it.
   */
  removeFileCommentThread(id: string): void {
    if (this.fileCommentThreads.delete(id)) {
      this.emitEvent({ type: "file_comment_thread_remove", id });
    }
  }

  /**
   * Finally delete settled threads whose session key is gone.
   *
   * `pruneGoals`' twin, for `pruneGoals`' reasons, and with the same `sweptSessions` gate:
   * "no live session owns this thread" is a claim about the session map, and before the
   * first completed sweep that map is empty because nobody has filled it in - not because
   * there are no sessions. The constructor loads the whole thread table while `sessions` is
   * still empty, so an ungated sweep at boot would read every thread as stranded.
   *
   * `sessions` rather than `liveSessions()`, also for `pruneGoals`' reason: an exited card
   * is still on screen with its file open, and it keeps its threads until it is evicted.
   */
  /** This session's review state, from the projection. Absent reads as `idle`, never null. */
  fileCommentReview(sessionId: string): FileCommentReview {
    return (
      this.fileCommentReviews.get(sessionId) ?? {
        sessionId,
        state: "idle",
        pauseReason: null,
        startedAt: null,
        updatedAt: 0,
      }
    );
  }

  /** Every session that has ever started a review. The walkthrough's restart-resume read. */
  listFileCommentReviews(): FileCommentReview[] {
    return [...this.fileCommentReviews.values()];
  }

  /** Adopt a review's new run state and tell every browser. */
  upsertFileCommentReview(review: FileCommentReview): void {
    this.fileCommentReviews.set(review.sessionId, review);
    this.emitEvent({ type: "file_comment_review_upsert", review });
  }

  /**
   * The session went away, so its review went with it.
   *
   * A DELETE rather than an orphan, unlike the threads beside it, and the asymmetry is the
   * point: a comment is a record of what a person asked and is kept, while "we were three
   * comments into walking through it" is a fact about a session that no longer exists.
   * `orphanFileCommentThreadsForSession` already removes the row; this drops the projection.
   */
  removeFileCommentReview(sessionId: string): void {
    if (this.fileCommentReviews.delete(sessionId)) {
      this.emitEvent({ type: "file_comment_review_remove", sessionId });
    }
  }

  pruneFileComments(olderThan: number): number {
    if (!this.sweptSessions) return 0;
    const live = new Set(this.sessions.keys());
    const removed = pruneFileCommentThreads(live, olderThan);
    if (!removed) return 0;
    // The map holds only non-terminal threads for live sessions, so a pruned row is
    // normally already gone from it. Dropping any straggler keeps the two from drifting
    // the way `pruneGoals` keeps `this.goals` from drifting.
    for (const [id, t] of this.fileCommentThreads) {
      if (live.has(t.sessionId) || t.updatedAt >= olderThan) continue;
      this.fileCommentThreads.delete(id);
    }
    return removed;
  }

  // ---- pipeline projection (external SDLC engines) ----
  //
  // The same shape as the schedule catalog above and for the same reason: the pipelines
  // watcher is the only writer of `pipeline_runs`, and these are the live-state adapter it
  // notifies after each durable write. Nothing here reads a provider's files, spawns a
  // provider's CLI, or decides what a run's group is - all three are the watcher's, so this
  // class stays free of any knowledge that a pipeline provider exists beyond its shape.

  listPipelineRuns(): PipelineRun[] {
    return [...this.pipelineRuns.values()];
  }

  listPipelineCommissions(): PipelineCommission[] {
    return [...this.pipelineCommissions.values()];
  }

  pipelineCommission(id: PipelineCommissionId): PipelineCommission | null {
    return this.pipelineCommissions.get(pipelineCommissionKey(id)) ?? null;
  }

  pipelineCommissionForTask(taskId: string): PipelineCommission | null {
    return [...this.pipelineCommissions.values()].find(
      (commission) => commission.taskId === taskId,
    ) ?? null;
  }

  pipelineCommissionForRun(run: PipelineRunLink): PipelineCommission | null {
    const key = pipelineRunKeyOf(run);
    return [...this.pipelineCommissions.values()].find(
      (commission) => commission.linkedRun && pipelineRunKeyOf(commission.linkedRun) === key,
    ) ?? null;
  }

  initializePipelineCommissions(commissions: readonly PipelineCommission[]): void {
    this.pipelineCommissions = new Map(
      commissions.map((commission) => [pipelineCommissionKey(commission.id), commission]),
    );
    // SDK sessions may already have been restored before the pipeline projection. Rebuild
    // their task summaries now so a reconnect does not lose the commission join until some
    // unrelated session mutation happens to emit another frame.
    for (const session of this.sessions.values()) this.resyncSessionTask(session.id);
  }

  upsertPipelineCommission(commission: PipelineCommission): void {
    const key = pipelineCommissionKey(commission.id);
    const previous = this.pipelineCommissions.get(key);
    if (previous && !pipelineCommissionFrameMayReplace(previous, commission)) return;
    this.pipelineCommissions.set(key, commission);
    if (commission.linkedRun) {
      const task = this.tasks.get(commission.taskId);
      if (
        task &&
        (!task.pipelineRun || pipelineRunKeyOf(task.pipelineRun) !== pipelineRunKeyOf(commission.linkedRun))
      ) {
        this.upsertTask({ ...task, pipelineRun: commission.linkedRun, updatedAt: Date.now() });
      }
    }
    if (previous && JSON.stringify(previous) === JSON.stringify(commission)) return;
    this.emitEvent({ type: "pipeline_commission_upsert", commission });
    const task = this.tasks.get(commission.taskId);
    if (task?.sessionId) this.resyncSessionTask(task.sessionId);
  }

  removePipelineCommission(id: PipelineCommissionId): void {
    if (!this.pipelineCommissions.delete(pipelineCommissionKey(id))) return;
    this.emitEvent({ type: "pipeline_commission_remove", id });
  }

  /**
   * Boot-time install of the projection read back from SQLite. It precedes serving SSE, so
   * it emits no browser frame, the same contract `initializeWorkflowCommands` holds. The
   * internal event lets server-owned consumers such as Inspector rebuild their projections.
   */
  initializePipelineRuns(runs: readonly PipelineRun[]): void {
    this.pipelineRuns = new Map(runs.map((run) => [pipelineRunKeyOf(run), run]));
    for (const run of runs) this.emit("pipeline_run", run);
  }

  /**
   * Adopt a run and tell every browser, unless nothing a human could see moved.
   *
   * The suppression is not an optimization the way `emitSettingsStatus`' is - it is what
   * makes a polling watcher tolerable at all. The loop re-reads each enabled repository's
   * state files on a cadence and re-derives a whole `PipelineRun` every time; without this
   * check a quiet fleet would push one frame per run per tick, for ever.
   *
   * `updatedAt` is excluded from the comparison deliberately: it is the projection's own
   * clock, not a fact about the run, so including it would defeat the check entirely.
   */
  upsertPipelineRun(run: PipelineRun): void {
    const key = pipelineRunKeyOf(run);
    const prev = this.pipelineRuns.get(key);
    this.pipelineRuns.set(key, run);
    if (prev && pipelineRunDisplayEqual(prev, run)) return;
    this.emit("pipeline_run", run);
    this.emitEvent({ type: "pipeline_upsert", run });
    // After the frame, and after the map already holds the new run: the sessions this moves
    // are re-derived FROM the projection, so it has to be current before they are asked.
    this.syncSessionsForPipelineRun(run.provider, run.repoRoot, run.slug, run.worktree);
  }

  removePipelineRun(provider: PipelineProviderId, repoRoot: string, slug: string): void {
    const gone = this.pipelineRuns.get(pipelineRunKey(provider, repoRoot, slug));
    if (this.pipelineRuns.delete(pipelineRunKey(provider, repoRoot, slug))) {
      this.emitEvent({ type: "pipeline_remove", provider, repoRoot, slug });
      // A retired run - the engine tore its worktree down, or consent was withdrawn - has to
      // give its sessions back. They are ordinary sessions again, composer included, which
      // is the fail-open posture stated on `Session.pipeline`.
      this.syncSessionsForPipelineRun(provider, repoRoot, slug, gone?.worktree ?? null);
    }
  }

  registerWorkflowReset(
    engine: WorkflowEngine,
    cleanup: (noteKey: string) => void,
    check: (noteKey: string) => string | null,
  ): void {
    this.workflowResets.set(engine, { cleanup, check });
  }

  workflowResetBlocker(noteKey: string): string | null {
    for (const hook of this.workflowResets.values()) {
      const blocker = hook.check(noteKey);
      if (blocker !== null) return blocker;
    }
    return null;
  }

  clearWorkflowState(noteKey: string): void {
    for (const hook of this.workflowResets.values()) {
      hook.cleanup(noteKey);
    }
  }

  // ---- passive discovery ----

  /**
   * Which discovered sessions this sweep may show (`admit`, undefined to show every one), and
   * the cwds of the ones it refused (`hiddenCwds`, filled in as the sweep calls `admit`). The
   * caller passes that set to this same sweep's `applyDiscovery`, so a hidden set can only
   * ever be committed by the sweep that produced it.
   *
   * Read once per tick by the poller, before the sweep, so the setting, the task bindings,
   * the invites, the observed pipeline runs and the closure ledger are one snapshot. With
   * **Show sessions started outside Mission Control** on (`TerminalsConfig.externalSessions`)
   * everything is admitted, which is the old behavior. Off, a session is admitted when:
   *
   * 1. it runs beneath one of Mission Control's own launch wrappers (`missionLaunched`);
   * 2. it is a live task's `sessionId`, or holds a `"dispatch"` Foreman invite - a fallback,
   *    so a wrapper the predicate fails to recognize degrades to a card shown rather than a
   *    task's session evicted. Not a work episode: `mergeDiscovered` opens one for every
   *    session it merges, so an episode says nothing about who launched it; or
   * 3. its cwd is inside an observed pipeline run's worktree (`pipelineLinkFor`). Pipeline
   *    workers are spawned by an external engine, and pipelines are already opt-in; or
   * 4. it is owed a task session closure (`listTaskSessionClosures`), retired or not. Its
   *    task is done, so rule 2 no longer holds, and refusing it would drop the teardown
   *    target while the process still runs.
   *
   * There is no eviction here. A refused session is absent from the sweep, and the unseen
   * loop in `applyDiscovery` hands any card it had to `beginEviction`, like any other exit.
   */
  discoveryAdmission(): DiscoveryAdmission {
    const hidden = new Set<string>();
    if (getTerminalsConfig().externalSessions) return { admit: undefined, hiddenCwds: hidden };
    const bound = new Set(activeManagedEpisodes().map(episode => episode.sessionId));
    for (const task of this.tasks.values()) {
      if (task.sessionId && isActiveTask(task.status)) bound.add(task.sessionId);
    }
    const dispatchKeys = new Set<string>();
    for (const [key, row] of this.invites) if (row.source === "dispatch") dispatchKeys.add(key);
    // Invite keys no live card accounts for. Only these can need the stored binding, so a
    // steady fleet asks the database nothing.
    const unresolved = new Set(dispatchKeys);
    for (const live of this.sessions.values()) unresolved.delete(noteKeyFor(live));
    // After a restart the map is empty, and a pane's invite sits under its agent's session id,
    // so the stored binding is the only way back to it. Read backwards, once per sweep: which
    // synthetic ids are bound to an unresolved invite. Never per candidate, because an outside
    // session is refused every sweep and would ask again on every one. Not cached across
    // sweeps either, because the binding can be recorded after the first sweep, and a cached
    // miss would hide that invited session for good. Lazy, so a sweep in which no card-less
    // candidate needs it asks the database nothing.
    let boundToUnresolved: Set<string> | undefined;
    const invited = (id: string): boolean => {
      if (dispatchKeys.has(id)) return true;
      const live = this.sessions.get(id);
      if (live) return dispatchKeys.has(noteKeyFor(live));
      if (unresolved.size === 0) return false;
      boundToUnresolved ??= sessionsBoundToAgents(unresolved);
      return boundToUnresolved.has(id);
    };
    // A session owed a task closure is ours to close, whether or not it is retired yet. Its
    // task is done, so it is not in `bound`, and after a restart `retiredMissionTargets` is
    // empty: only the durable ledger still says so. Refusing it would drop its teardown
    // target while the process runs, and `tasks.ts` would then drop the closure itself. The
    // ledger holds a row only until the session is seen to leave, so this one read is small.
    let owedClosures: Set<string> | undefined;
    const owed = (id: string): boolean => {
      owedClosures ??= new Set(listTaskSessionClosures().map((row) => row.sessionId));
      return owedClosures.has(id);
    };
    const admit: DiscoveryAdmit = (candidate) => {
      const admitted =
        candidate.missionLaunched ||
        bound.has(candidate.syntheticId) ||
        invited(candidate.syntheticId) ||
        this.pipelineLinkFor(candidate.cwd) !== null ||
        owed(candidate.syntheticId);
      if (!admitted && candidate.cwd) hidden.add(candidate.cwd);
      return admitted;
    };
    return { admit, hiddenCwds: hidden };
  }

  /**
   * `hiddenCwds` is the set this same sweep's `discoveryAdmission` produced. Only a completed
   * sweep reaches here, so only a completed sweep commits what it hid; a sweep that ran without
   * admission hid nothing.
   */
  applyDiscovery(
    discovered: DiscoveredSession[],
    terminals: readonly TerminalEnumeration[] = [],
    hiddenCwds: ReadonlySet<string> = new Set<string>(),
  ): void {
    noteWorktreeUse([...hiddenCwds].filter((cwd) => !this.hiddenCwds.has(cwd)));
    this.hiddenCwds = hiddenCwds;
    this.terminalInventory = terminals;
    this.verifiedLaunchesSinceDiscovery.clear();
    const now = Date.now();
    const seen = new Set<string>();
    // Only a COMPLETED sweep reaches here - the poller logs and skips on failure -
    // so this is the moment the session map starts meaning anything. See `sessionsObserved`.
    const firstSweep = !this.sweptSessions;
    this.sweptSessions = true;

    for (const d of discovered) {
      seen.add(d.syntheticId);
      const closing = taskSessionClosureForSession(d.syntheticId);
      if (closing?.retiredAt != null) {
        // Refresh only the teardown target. A sighting must neither cancel the eviction
        // timer nor publish this retired process as a usable session, even after restart.
        const previous = this.retiredMissionTargets.get(d.syntheticId) ?? this.sessions.get(d.syntheticId);
        this.retiredMissionTargets.set(d.syntheticId, this.mergeDiscovered(previous, d, now, discovered));
        const live = this.sessions.get(d.syntheticId);
        if (live) this.beginEviction(live, "retired");
        continue;
      }
      this.retiredMissionTargets.delete(d.syntheticId);
      const timer = this.exitTimers.get(d.syntheticId);
      if (timer) {
        clearTimeout(timer);
        this.exitTimers.delete(d.syntheticId);
      }
      const prev = this.sessions.get(d.syntheticId);
      if (d.missionLaunchHome) this.missionLaunchHomes.set(d.syntheticId, d.missionLaunchHome);
      const next = this.mergeDiscovered(prev, d, now, discovered);
      if (d.missionLaunchHome) {
        const legacyOwned = Boolean(next.task) || isPathInsideStateDir(next.cwd);
        if (restoreMissingLoopbackToken(d.missionLaunchHome, undefined, { legacyOwned })) {
          console.log(`[launch] restored missing loopback-token for live session ${d.syntheticId}`);
        }
      }
      this.storeSessionBinding(next);
      // Passive reads can observe a whole turn between sweeps: idle stays idle,
      // but its lifecycle timestamp moved. Delivery subscribers need that edge
      // just as they need applyHook's timestamp-only updates.
      if (!prev || !sessionEqual(prev, next) || prev.lastActivity !== next.lastActivity) {
        this.emitSession(next);
      }
    }

    // Only a completed process observation can confirm a retired terminal is gone.
    for (const [id, target] of this.retiredMissionTargets) {
      if (target.runtime === "terminal" && !seen.has(id)) this.retiredMissionTargets.delete(id);
    }

    // Anything a COMPLETED sweep didn't see is gone, and gets an eviction timer -
    // whether or not it already reads as exited.
    //
    // Skipping on `state === "exited"` instead left a permanent zombie: `applyHook`
    // writes that state straight into the map on SessionEnd with no timer, and this
    // loop then skipped it forever, so `remove` (which only this timer calls) never
    // ran. Its key counted as live to `orphanedQueueFor`, so a queue the human could
    // still resume was never offered on any card - stranded, with nothing to heal it.
    // Keying the skip on the TIMER instead says what was meant ("already on its way
    // out"), and makes the two ways a session can be marked exited converge here.
    //
    // SCOPED TO PANE-BACKED SESSIONS, and that scope is load-bearing rather than tidy.
    // "Unseen" here means terminal discovery produced no matching process. An SDK session
    // has no terminal-discovery identity by construction, and `groupAgentsByTty` excludes
    // its daemon-owned subprocesses, so this loop would have evicted every one of them on
    // the very first sweep after registration. Their lifecycle has an authority that cannot
    // be wrong about it: the supervisor holds the handle, and its `exited` event goes through
    // `beginEviction` below - the same sequence, so `session_remove` reaches WorkflowManager
    // and TaskManager identically.
    for (const [id, s] of this.sessions) {
      if (s.runtime !== "terminal") continue;
      if (seen.has(id) || this.exitTimers.has(id)) continue;
      this.beginEviction(s, "runtime_departed");
    }

    // Hints LAST, once the map is whole. `mergeDiscovered` resolved each session's
    // hint as it merged, i.e. against a map still being filled one session at a time:
    // on the first sweep after a restart the first session merged saw only its own
    // key as live, so every OTHER live session's queue looked orphaned to it. That
    // hint is actionable, and `reattachQueue` trusts it - it checks only that the
    // target is queue-eligible and holds no open items, never that the source is really
    // orphaned - so a click inside that window re-keys a healthy session's live queue
    // onto another card and drops the original row. The hint's correctness is the
    // only guard on that write, so it must never be computed from a partial map.
    this.syncAllOrphanHints();
    this.pruneQueues(now);
    // Waits whose process is gone. After the merge and eviction loops, for `pruneQueues`'
    // reason: a key the map has not been filled in with yet would read as dead.
    this.pruneAwaitings(AWAITING_LIVENESS_GRACE_MS, now);
    // Throttled hard: an ingest already recomputes when estimated usage changes, so this is
    // only here to keep a QUIET fleet honest - "today" has to roll over at midnight, and the
    // recent rate has to fall back to zero when the exports stop.
    if (now - this.lastFleetCostAt >= FLEET_COST_IDLE_INTERVAL_MS) this.recomputeFleetCost(now);
    // The Line's own idle floor, for the inputs no event announces - see the constant.
    // Through the coalescer rather than folded inline, so it shares the one guarded path:
    // the fold reads two config blobs and the ledger, and a throw here would otherwise take
    // down the discovery sweep that keeps the whole dashboard current.
    if (now - this.lastLineSummaryAt >= LINE_IDLE_INTERVAL_MS) this.scheduleLineRecompute();
    this.lastDiscoveredIds = seen;
    this.emit("discovery_completed", seen);
    if (firstSweep) this.emit("sessions_observed");
  }

  /**
   * Age out queues nothing can reach any more, at most hourly.
   *
   * Rides the discovery sweep because this is the one place a freshly-reconciled live
   * key set exists - and it must run AFTER the merge and eviction loops above, since
   * a key the map hasn't been filled in with yet reads as dead. Throttled because the
   * sweep is ~1.5s and this is neither cheap nor urgent.
   */
  private pruneQueues(now: number): void {
    if (now - this.lastQueuePrune < QUEUE_PRUNE_INTERVAL_MS) return;
    this.lastQueuePrune = now;
    try {
      pruneDeadQueues(this.liveNoteKeys(), now - QUEUE_RETENTION_MS);
    } catch (err) {
      // Retention is housekeeping: a failure here must not take down the sweep that
      // keeps the whole dashboard current.
      console.error("[registry] queue prune failed:", err);
    }
    try {
      pruneTerminalLaunchWarnings(this.sessions);
    } catch {
      console.warn("[registry] Could not prune terminal launch warnings");
    }
    // Independently caught so housekeeping cannot stop the discovery sweep.
    try {
      pruneEpisodes(now - EPISODE_RETENTION_MS);
    } catch (err) {
      console.error("[registry] foreman episode prune failed:", err);
    }
    // Independently caught again: these are the rows an estimate is summed from, so
    // a throw here must not be able to take the sweep or the other prunes down.
    if (!this.pruningUsageLedger) {
      this.pruningUsageLedger = true;
      void pruneSummarizedUsage(now - USAGE_RETENTION_MS)
        .catch(err => console.error("[registry] usage ledger prune failed:", err))
        .finally(() => { this.pruningUsageLedger = false; });
    }
    try {
      pruneUsageSources(now - USAGE_RETENTION_MS);
    } catch (err) {
      console.error("[registry] usage source prune failed:", err);
    }
  }

  private mergeDiscovered(
    prev: Session | undefined,
    d: DiscoveredSession,
    now: number,
    /** The whole sweep `d` came in, for the questions one session cannot answer alone. */
    batch: readonly DiscoveredSession[] = [d],
  ): Session {
    // First sight of this pane-backed session in this process, which is the one moment the
    // durable review half is worth a query - see `seedRetroFromReviews`. Before `base.retro`
    // is derived below, so the first payload this session emits already carries it.
    d = { ...d, terminals: this.launchedEmulatorTerminals(d.syntheticId, d.terminals) };
    if (!prev) this.seedRetroFromReviews(d.syntheticId);
    // Read the stored binding ONCE, on first sight. After that the in-memory value
    // is the freshest truth - every rebinding goes through this process first - so
    // re-reading each sweep could only ever return what we already have.
    const known = d.agentSessionId ?? (prev ? prev.agentSessionId : lastAgentBinding(d.syntheticId));
    // What this process was bound to before this daemon saw it, read before `rememberAgentSession`
    // below overwrites it. Only a first sight that discovered a different conversation asks:
    // the process rotated (a `/clear`) while no daemon was watching. The synthetic id names one
    // process (`proc:<tty>:<pid>:<start>`), so the stored binding is this same agent's.
    const boundBeforeSight = !prev && d.agentSessionId ? lastAgentBinding(d.syntheticId) : null;
    // Record the passive half separately - see `discoveredIdentity`. A sweep that could
    // not read the rollout this tick says nothing rather than retracting what it read
    // last tick, so one failed `lsof` does not briefly disarm the attribution guard.
    if (d.agentSessionId || d.transcriptPath) {
      const held = this.discoveredIdentity.get(d.syntheticId);
      this.discoveredIdentity.set(d.syntheticId, {
        agentSessionId: d.agentSessionId ?? held?.agentSessionId ?? null,
        transcriptPath: d.transcriptPath ?? held?.transcriptPath ?? null,
      });
    }
    const base: Session = {
      id: d.syntheticId,
      agent: d.agent,
      // Discovery finds processes on ttys, so everything it produces is pane-backed by
      // definition. An SDK session never passes through here at all - it arrives through
      // `registerSdkSession`, which is the only other door into this map.
      runtime: "terminal",
      missingEnvironment: prev?.missingEnvironment,
      unreadEnvironment: prev?.unreadEnvironment,
      // Resolved below with note/goal, once the overlay may have supplied the binding
      // that decides the key.
      foremanInvite: null,
      sessionInspectionOnly: prev?.sessionInspectionOnly ?? false,
      sessionControlEnabled: prev?.sessionControlEnabled ?? false,
      sessionControlRequest: this.sessionControlRequests.get(d.syntheticId) ?? null,
      // Daemon-owned like the grant above: a sweep carries the manager's answer, and an
      // explicit null keeps `byJson` from reading absent-vs-null as a change every tick.
      pause: this.sessionPauses.get(d.syntheticId) ?? null,
      resumedAt: this.sessionResumes.get(d.syntheticId) ?? null,
      name: d.name,
      nameSource: d.nameSource,
      renameable: canRenameTerminal(d),
      state: "working",
      cwd: d.cwd,
      workspaceRoot: d.cwd,
      gitBranch: d.gitBranch,
      gitRoot: d.gitRoot,
      repoRoot: d.repoRoot,
      pid: d.pid,
      tty: d.tty,
      // A mode read straight off the pane outranks every remembered value; absent
      // one (Codex, no pane, or a dialog covering Claude's mode line) we keep the
      // last we knew rather than blanking the chip.
      permissionMode: d.permissionMode ?? prev?.permissionMode ?? null,
      // Pointedly NOT sticky, unlike the mode above: a menu that has been answered
      // must leave the card, and remembering the last one we saw would leave a
      // button offering to answer a question nobody is asking any more. Undefined
      // means the pane couldn't be read at all (no capture, no information), and
      // only then do we keep what we had; a successful read that found no menu is
      // an explicit null and clears it.
      //
      // And only while there is still a pane to read it from. A session whose handle
      // has gone is never annotated at all (`annotatePaneState` skips it), so its
      // dialog would ride `prev` forward for as long as the session lives - a card
      // still offering rows that no keystroke can reach, because the answer would
      // have nowhere to land. That is the exact shape of "it has been sitting there
      // for ages and clicking does nothing", and it gets quieter, not louder, the
      // longer it lasts. `annotatePaneState` bounds the other half: a capture that
      // keeps failing on a pane that IS still there eventually clears too.
      paneDialog:
        d.paneDialog !== undefined
          ? d.paneDialog
          : canWriteTo(d)
            ? (prev?.paneDialog ?? null)
            : null,
      terminals: d.terminals,
      // Seeded from the DB for the same reason `hooksSeen` below is: only a live
      // hook/statusLine reports it, so on a daemon restart a quiet-but-healthy
      // session would rebuild with a null binding - and `noteKeyFor` would hand its
      // note and its WORK QUEUE to the synthetic id instead, making every stored
      // queue across the sessions look orphaned. See `recordAgentBinding`.
      agentSessionId: known,
      transcriptPath: d.transcriptPath ?? prev?.transcriptPath ?? null,
      instrumented: false,
      stateConfirmed: false,
      // Sticky, and seeded from the DB the first time we see a session so it
      // survives a daemon restart. `instrumented` above is rebuilt as false every
      // sweep because it tracks the overlay's freshness; this tracks whether hooks
      // exist at all, which nothing but uninstalling them can un-learn.
      hooksSeen: prev?.hooksSeen ?? hooksEverSeen(d.syntheticId),
      activity: prev?.activity ?? null,
      startedAt: d.startedAt || prev?.startedAt || null,
      firstSeen: prev?.firstSeen ?? now,
      lastSeen: now,
      lastActivity: prev?.lastActivity ?? null,
      workCycle: undefined,
      pendingReviews: prev?.pendingReviews ?? 0,
      openQuestions: this.countOpenQuestions(d.syntheticId),
      snoozedPlanForms: this.countSnoozedPlanForms(d.syntheticId),
      // Resolved below after `pipeline` is known. A first-seen provider worker is not in
      // `this.sessions` yet, so resolving here cannot follow its commission-to-task join.
      task: null,
      // Carried forward like the PR fields for the same reason: discovery cannot see it.
      // Re-resolved from the ledger just below, once cwd/prUrl are settled.
      inspector: prev?.inspector ?? null,
      // Derived from `cwd` against the projection's own worktree paths, exactly as `task`
      // above is derived from it against the task rows'. Null on every fleet with no
      // pipeline provider enabled, which is the check `pipelineLinkFor` makes first.
      // Re-stamped below, once cwd has settled.
      pipeline: this.pipelineLinkFor(d.cwd),
      retro: prev?.retro,
      // Carried, because discovery cannot see sub-agents: only this session's hooks report them
      // (`applyHookSubagents`), and a sweep that dropped the field would blank the sub-cards
      // between one hook and the next.
      ...(prev?.subagents ? { subagents: prev.subagents } : {}),
      prUrl: prev?.prUrl ?? null,
      prNumber: prev?.prNumber ?? null,
      prState: prev?.prState ?? null,
      prChecks: prev?.prChecks ?? null,
      prCheckDetails: prev?.prCheckDetails ?? null,
      prBranchUpdates: prev?.prBranchUpdates,
      meta: prev?.meta ?? null,
      effortBaselineReady: prev?.effortBaselineReady ?? false,
      pendingEffort: prev?.pendingEffort ?? null,
      cost: null,
      note: null,
      goal: null,
      queue: null,
      blocker: null,
      awaiting: null,
      pendingTurns: prev?.pendingTurns ?? [],
      orphanedQueue: null,
    };
    const overlay = this.overlayFor(base);
    if (overlay) base.hooksSeen = true;
    if (overlay && now - overlay.updatedAt < OVERLAY_TTL_MS) {
      base.instrumented = true;
      base.stateConfirmed = true;
      base.state = overlay.state;
      base.activity = overlay.activity;
      // The hook overlay is a fallback for the pane read, never an override of it.
      base.permissionMode = d.permissionMode ?? overlay.permissionMode ?? base.permissionMode;
      base.lastActivity = overlay.lastActivity;
      base.agentSessionId = overlay.agentSessionId ?? base.agentSessionId;
      base.transcriptPath = overlay.transcriptPath ?? base.transcriptPath;
    } else {
      // No fresh hook. Fall back to the transcript-derived state that the passive
      // poller keeps current from disk, so a session whose hooks lapsed - a 30-min
      // silence, or EVERY session for the moment after a restart wipes the in-memory
      // overlays - reports a truthful idle/working instead of the base `working`
      // default that silently strands its work queue.
      //
      // Deliberately does NOT set `instrumented`: that stays "a fresh hook exists"
      // for the UI badge and `reportBucket`. `settledIdle` trusts hook-free idle
      // through the `state === "idle"` claim itself, which is only ever a real
      // report (the rebuild default is `working`), never an absence of data.
      const passive = this.passiveStateFor(base);
      if (passive && now - passive.updatedAt < OVERLAY_TTL_MS) {
        base.stateConfirmed = true;
        base.state = passive.state;
        base.lastActivity = passive.lastActivity;
      }
    }
    // Work-cycle state follows the logical conversation key, not the pane-backed map key.
    // Read SQLite only on first sight or rotation; otherwise the in-memory projection is the
    // freshest value and avoids adding one synchronous query to every discovery poll.
    base.workCycle =
      prev && noteKeyFor(prev) === noteKeyFor(base)
        ? prev.workCycle
        : (workCycleForBoundSession(base.id, noteKeyFor(base)) ?? undefined);
    // The overlay may have just supplied a binding nothing has persisted yet, and
    // that is the ORDINARY case at launch, not an edge: a hook whose session hasn't
    // been discovered yet has no live session to apply to, so it only ever reaches
    // a Session here. Left to `applyHook` alone the binding would then never be
    // written at all - its live-session branch writes on CHANGE, and by the time it
    // runs the overlay has already put the same id on the card.
    this.rememberAgentSession(base, known);
    // A sweep can itself be what rotates the note key - a Codex rollout annotation or a
    // hook overlay supplying the first agentSessionId - so carry the invite across the
    // rotation BEFORE resolving off the new key, or a freshly dispatched session's
    // `'dispatch'` row strands under the synthetic key and Foreman silently loses the
    // session it just launched. Notes and goals accept that stranding; an invite is
    // policy, not prose, so it may not.
    if (prev) this.moveForemanInviteKey(noteKeyFor(prev), noteKeyFor(base));
    if (prev) this.moveStandingInstructionsKey(noteKeyFor(prev), noteKeyFor(base));
    if (prev) this.moveBlockerKey(noteKeyFor(prev), noteKeyFor(base));
    if (prev) this.moveAwaitingKey(noteKeyFor(prev), noteKeyFor(base));
    // And the launch marker, but only across a FIRST bind - see the method for why a
    // /clear's native-to-native rotation must strand it instead.
    if (prev) this.moveLaunchTurnOnInitialBind(prev, base);
    // First sight of an agent a Mission Control terminal launch started: that launch handed its
    // work unit decision over before it spawned (`terminal-launch-work-units.ts`), keyed by the
    // launch's own state home, which discovery read off this agent's wrapper ancestry - so a
    // pane that merely shares the checkout cannot take it. This is the step that puts the
    // session in the map, before anything publishes it, so the record is installed here, under
    // the key the session holds now, and the rotation moves carry it from there.
    //
    // A rotation no daemon saw still moves the launch record: the record describes the process,
    // and it is the same process under a new key. Not when another session holds the old key -
    // that conversation was reopened elsewhere, and its record is that agent's.
    if (!prev && boundBeforeSight && boundBeforeSight !== noteKeyFor(base)
      && !this.noteKeyHeldElsewhere(boundBeforeSight, d.syntheticId, batch)) {
      this.moveLaunchWorkUnitKey(boundBeforeSight, noteKeyFor(base));
    }
    // The same launch home names this agent's private skill folder, if its launch made one:
    // tie them so the required-skill gate can read what this session holds. Repeated on every
    // daemon's first sight, so the tie needs no persistence; never able to stop the sighting.
    if (!prev && d.missionLaunchHome) {
      try {
        bindSessionBundleSighting(d.missionLaunchHome, d.syntheticId);
      } catch (err) {
        console.error("[skills] could not tie a session to its skill folder:", err);
      }
    }
    if (!prev) {
      takeTerminalLaunchWorkUnit(d.missionLaunchHome, (launched) => {
        this.installHandedLaunchWorkUnit(base, launched, now);
        base.missingEnvironment = launched.missingEnvironment;
        base.unreadEnvironment = launched.unreadEnvironment;
      });
    }
    const checkedHome = this.checkedWarningHomes.get(d.syntheticId);
    if (d.startedAt && (checkedHome === undefined || (checkedHome === null && d.missionLaunchHome))) {
      try {
        const warning = restoreTerminalLaunchWarning(d.syntheticId, d.missionLaunchHome);
        if (warning) {
          base.missingEnvironment = warning.missingEnvironment;
          base.unreadEnvironment = warning.unreadEnvironment;
        }
        if (warning !== null) this.checkedWarningHomes.set(d.syntheticId, d.missionLaunchHome ?? null);
      } catch {
        // Publish the session with its current warning and retry the failed read or bind on the next scan.
      }
    }
    // Resolve the note + queue only after the overlay may have supplied
    // agentSessionId, so their key (which prefers agentSessionId) is stable.
    base.note = this.noteSummaryFor(base);
    base.goal = this.goalSummaryFor(base);
    base.blocker = this.blockerFor(base);
    base.awaiting = this.awaitingFor(base);
    base.foremanInvite = this.foremanInviteFor(base);
    base.launchWorkUnitId = this.launchWorkUnitForKey(noteKeyFor(base));
    // Read the ledger on FIRST SIGHT and on a key rotation, and carry the figure the rest
    // of the time. First sight is the case that matters: the ledger outlives the daemon,
    // so a session rebuilt after a restart has usage recorded by a previous process and
    // must not read as unpriced until some later hook happens to fire. After that nothing
    // reaches the figure except the ingest, which re-denormalizes through
    // `syncSessionsForCost` after a durable write.
    base.cost =
      prev && noteKeyFor(prev) === noteKeyFor(base) ? prev.cost : sessionCostFor(noteKeyFor(base));
    base.queue = this.queueSummaryFor(base);
    base.pendingTurns = this.pendingTurnsFor(base);
    base.steeredTurns = this.steeredTurnsFor(base);
    base.steerReceipts = this.steerReceiptsFor(base);
    this.resolveInspectionSummaries(base);
    // The orphan hint is NOT resolved here, unlike the note and queue above: it is a
    // statement about every session ("no live session holds that key"), and this
    // runs per session while `applyDiscovery` is still filling the map. Carry the
    // last known value and let `applyDiscovery` re-resolve every hint once the map is
    // whole. `applyHook` resolves its own inline because by then the map already is.
    base.orphanedQueue = prev?.orphanedQueue ?? null;
    if (
      prev &&
      prev.agentSessionId !== null &&
      base.agentSessionId !== null &&
      prev.agentSessionId !== base.agentSessionId &&
      base.transcriptPath === prev.transcriptPath
    ) {
      base.transcriptPath = null;
    }
    if (prev && this.clearEffortTrackingOnRebind(prev, base) && base.meta) {
      base.meta = { ...base.meta, thinkingLevel: null };
    }
    if (d.missionLaunchHome && d.startedAt > 0) {
      witnessManagedLaunch(d.missionLaunchHome, base);
      const adopted = adoptManagedReceipt(base, d.missionLaunchHome, d.missionLaunchOwner);
      if (adopted) {
        base.agentSessionId = adopted.nativeId;
        for (const change of adopted.changes) this.publishPersistedTask(change.updated, change.displaced);
      }
    }
    this.ensureWorkEpisode(
      base,
      now,
      d.agentSessionId && d.transcriptPath
        ? {
            kind: "passive_identity",
            agentSessionId: d.agentSessionId,
            transcriptPath: d.transcriptPath,
          }
        : { kind: "none" },
    );
    base.pipeline = this.pipelineLinkFor(base.cwd);
    base.task = this.taskSummaryFor(base.id, base.cwd, base.pipeline, base);
    base.name = this.emulatorDisplayName(base);
    return base;
  }

  // ---- sdk-driven sessions ----
  //
  // The counterpart of passive discovery for sessions terminal discovery deliberately does
  // not produce. Two methods, mirroring the two the terminal axis has: one that puts a
  // session in the map, one that ingests what the thing running it says about it. Everything
  // else about an SDK session - its note, goal, queue, task, cost, eviction - goes through
  // the SAME machinery a pane-backed session does, which is the entire point of making this
  // a runtime axis rather than a second kind of card.

  /**
   * Put a driver-run session in the map, as `applyDiscovery` does for a pane-backed one.
   *
   * The supervisor owns the id and mints it as `sdk:<uuid>`, disjoint from
   * `proc:<tty>:<pid>:<startMs>` by construction. That prefix is checked HERE and nowhere
   * else: it exists so the two id spaces cannot collide, not as a thing to branch on -
   * `Session.runtime` is the axis every reader asks (see `Session.runtime`'s doc).
   *
   * No attribution guard, unlike `applyHook`: the supervisor started the subprocess it is
   * reporting, which is a stronger claim than any hook can make. `discoveredIdentity` stays
   * exactly as it is - it holds what `lsof` read off a terminal session's live process, and
   * the daemon-owned subprocess behind this session is deliberately excluded from discovery.
   */
  registerSdkSession(input: SdkSessionRegistration): Session {
    const refusal = this.sdkRegistrationRefusal(input.id);
    if (refusal) throw new Error(refusal);
    const now = input.now ?? Date.now();
    this.driverDialogs.delete(input.id);
    if (input.taskId) {
      const launched = this.tasks.get(input.taskId) ?? getDurableTask(input.taskId);
      this.sdkLaunchTasks.set(input.id, { taskId: input.taskId, kind: launched?.kind ?? null });
    } else this.sdkLaunchTasks.delete(input.id);
    // The launch record, installed in the step that registers a launched process and before
    // this session's first event below. Only a registration that IS a launch says what the
    // agent carries; one that only surfaces a row (an unresumable session shown and evicted)
    // leaves the record alone.
    //
    // A registration that throws before its session is published puts back the record it
    // replaced: its caller stops the driver it launched, so nothing runs with that value.
    if (input.launchWorkUnitId === undefined) return this.publishSdkSession(input, now);
    const launchKey = noteKeyFor({ id: input.id, agentSessionId: input.agentSessionId ?? null });
    const replaced = this.launchWorkUnits.get(launchKey) ?? null;
    this.installLaunchWorkUnit(launchKey, input.launchWorkUnitId, now);
    try {
      return this.publishSdkSession(input, now);
    } catch (error) {
      if (!this.sessions.has(input.id)) this.putBackLaunchWorkUnit(launchKey, replaced);
      throw error;
    }
  }

  /** The rest of `registerSdkSession`, once the launch record is in place. */
  private publishSdkSession(input: SdkSessionRegistration, now: number): Session {
    const s: Session = {
      id: input.id,
      agent: input.agent,
      runtime: "sdk",
      missingEnvironment: input.missingEnvironment,
      unreadEnvironment: input.unreadEnvironment,
      configuredModel: input.configuredModel ?? null,
      // Resolved below with note/goal. Ordinarily `"sdk"` with no stored row - Mission
      // Control runs this session by definition - unless a `'withdrawn'` tombstone says
      // the operator kicked Foreman out.
      foremanInvite: null,
      sessionControlRequest: this.sessionControlRequests.get(input.id) ?? null,
      // A restored SDK session that was paused before the restart is still paused.
      pause: this.sessionPauses.get(input.id) ?? null,
      resumedAt: this.sessionResumes.get(input.id) ?? null,
      name: input.name,
      // Nothing holds a pane to name this session, so the supervisor that launched it said
      // what it is called - which is what this `NameSource` value records.
      nameSource: "sdk",
      // Fresh launches learn this from `bound`; restored sessions carry the durable identity
      // immediately so note-keyed state never observes a synthetic-id interlude.
      state: input.initialState ?? "starting",
      cwd: input.cwd,
      workspaceRoot: input.cwd,
      gitBranch: input.gitBranch ?? null,
      gitRoot: input.gitRoot ?? null,
      repoRoot: input.repoRoot ?? null,
      // 0 until registration or `bound` identifies the subprocess the driver spawned. A
      // driver with no separate process leaves it there, and `signalProcess` must keep
      // refusing that sentinel because POSIX interprets pid 0 as the caller's process group.
      pid: input.pid ?? 0,
      // No controlling tty, and no pane. Both are what keeps the discovery sweep, the pane
      // lock, the capture-miss counter and the overlay maps from ever keying this session.
      tty: null,
      permissionMode: input.permissionMode ?? null,
      terminals: [],
      agentSessionId: input.agentSessionId ?? null,
      transcriptPath: null,
      instrumented: false,
      stateConfirmed: false,
      hooksSeen: false,
      activity: null,
      startedAt: now,
      firstSeen: now,
      lastSeen: now,
      lastActivity: null,
      workCycle: undefined,
      pendingReviews: 0,
      openQuestions: this.countOpenQuestions(input.id),
      snoozedPlanForms: this.countSnoozedPlanForms(input.id),
      task: null,
      prUrl: null,
      prNumber: null,
      prState: null,
      prChecks: null,
      prCheckDetails: null,
      meta: null,
      effortBaselineReady: false,
      pendingEffort: null,
      cost: null,
      note: null,
      goal: null,
      queue: null,
      blocker: null,
      awaiting: null,
      pendingTurns: [],
      orphanedQueue: null,
      inspector: null,
      // Always null here, and structurally so rather than by omission: an engine-driven
      // agent is a subprocess the ENGINE started in its own worktree, and this door is
      // only ever taken by a session Mission Control's own supervisor launched.
      pipeline: null,
      paneDialog: null,
    };
    s.task = this.taskSummaryFor(s.id, s.cwd, s.pipeline, s);
    const workspace = this.workspaceFor(s.id, s.cwd, s.runtime);
    s.workspaceRoot = workspace.root;
    s.workspace = workspace.view;
    s.note = this.noteSummaryFor(s);
    s.goal = this.goalSummaryFor(s);
    s.blocker = this.blockerFor(s);
    s.awaiting = this.awaitingFor(s);
    s.foremanInvite = this.foremanInviteFor(s);
    s.launchWorkUnitId = this.launchWorkUnitForKey(noteKeyFor(s));
    s.cost = sessionCostFor(noteKeyFor(s));
    s.queue = this.queueSummaryFor(s);
    s.pendingTurns = this.pendingTurnsFor(s);
    s.steeredTurns = this.steeredTurnsFor(s);
    s.steerReceipts = this.steerReceiptsFor(s);
    s.workCycle = workCycleForBoundSession(s.id, noteKeyFor(s)) ?? undefined;
    // The SDK door's half of the same first-introduction seeding `mergeDiscovered` does, and
    // the one that matters most: a driver session's questions are answered natively, so its
    // steering evidence exists ONLY as a review row.
    this.seedRetroFromReviews(s.id);
    this.resolveInspectionSummaries(s);
    this.storeSessionBinding(s);
    this.emitSession(s);
    // A newly live key is the mirror of `remove`'s reason for doing this: a queue looks
    // orphaned exactly while no live session holds its key, so registering one can
    // un-orphan a hint on a sibling card that has no other reason to re-emit.
    this.syncAllOrphanHints();
    return s;
  }

  sdkRegistrationRefusal(id: string): string | null {
    if (!id.startsWith(SDK_SESSION_ID_PREFIX)) {
      return `an SDK session id must start with "${SDK_SESSION_ID_PREFIX}": ${id}`;
    }
    if (this.sessions.has(id)) {
      // One id per launch. A repeat means two handles believe they own one card, and
      // silently returning the existing entry would leave the loser pumping events into a
      // session it does not drive.
      return `SDK session ${id} is already registered`;
    }
    return null;
  }

  /** A native read can precede the SDK's start event. Multiple inputs can
   * belong to one observed turn. An inactive generation during deferred
   * idle is the gap before another start, not proof of consumption. */
  queuedSpokenRead(session: Session, acceptedGeneration: number, matched: boolean): number | "pending" | "unconfirmed" {
    const cycle = session.workCycle;
    if (!cycle || session.state === "exited" || session.state === "stopping" || session.state === "starting") {
      return "unconfirmed";
    }
    const completed = lastCompletedWorkGeneration(cycle);
    if (completed !== null && completed > acceptedGeneration) {
      // The completion scan can prove a read even during deferred idle.
      // Once another turn starts, an unmatched read is ambiguous.
      if (cycle.active || completed !== acceptedGeneration + 1) return "unconfirmed";
      if (matched) return completed;
      return session.state === "working" ? "pending" : "unconfirmed";
    }
    return matched && cycle.active && cycle.generation > acceptedGeneration ? cycle.generation : "pending";
  }

  /**
   * Persist one normalized lifecycle signal, then return the matching session projection.
   *
   * The database write comes first so an emitted session can never advertise a generation
   * that a daemon restart would lose. A completion without an armed row returns no summary,
   * which is the fail-closed meaning of idle/end noise on a conversation with no work.
   */
  private withWorkCycleSignal(
    s: Session,
    signal: WorkCycleSignal,
    occurredAt: number,
    updatedAt: number,
  ): Session {
    const logicalKey = noteKeyFor(s);
    const workCycle = signal === "work_started"
      ? markWorkCycleActive(logicalKey, updatedAt, occurredAt)
      : completeWorkCycle(logicalKey, occurredAt, updatedAt);
    // A completed turn ends the wait for every human follow-up that belonged to it, and starts
    // the clock on the one queued behind it. Idempotent, so a completion that changed nothing
    // (idle noise, or the hook and the driver both reporting one Stop) changes nothing here.
    if (signal === "turn_completed" && workCycle) {
      expireHumanEchoes(s.id, logicalKey, workCycle.generation, updatedAt);
      // And the echo each review message delivered into that turn owed (`review-deliveries.ts`).
      expireReviewDeliveryEchoes(logicalKey, workCycle.generation, updatedAt);
    }
    const projected = workCycle ?? undefined;
    if (JSON.stringify(s.workCycle) === JSON.stringify(projected)) return s;
    return { ...s, workCycle: projected };
  }

  /** Persist and emit a lifecycle-only change, used when an SDK completion stays busy. */
  private applyWorkCycleOnly(
    s: Session,
    signal: WorkCycleSignal,
    occurredAt: number,
    updatedAt: number,
  ): void {
    const next = this.withWorkCycleSignal(s, signal, occurredAt, updatedAt);
    this.sessions.set(next.id, next);
    if (!sessionEqual(s, next)) this.emitSession(next);
  }

  /** Set or clear a session's turn notice after a turn ends (`turnContextNotice`). */
  private applyTurnContextNotice(id: string, failure: SdkTurnFailure | null, now: number): void {
    const s = this.sessions.get(id);
    if (!s) return;
    const notice = turnContextNotice(failure, now, s.contextNotice);
    if (!notice && !s.contextNotice) return;
    const next: Session = { ...s, contextNotice: notice };
    this.sessions.set(id, next);
    this.emitSession(next);
  }

  /**
   * Ingest one event from a session's driver - the first-class sibling of `applyHook`.
   *
   * Refuses anything about a session that is not driver-run, which is the same shape of
   * refusal `applyHook` makes for a harness that declares no hooks: a card we reach by
   * typing must not have its state written by something claiming to hold its handle.
   */
  applyDriverEvent(
    id: string,
    evt: SdkEvent,
    options: {
      deferIdle?: boolean;
      retryPending?: string | null;
      workCycleKey?: string;
      holdWorkCycle?: boolean;
    } = {},
  ): void {
    const s = this.sessions.get(id);
    if (!s || s.runtime !== "sdk") return;
    if (taskSessionClosureForSession(id)?.retiredAt != null && evt.kind !== "exited") return;
    const now = Date.now();
    switch (evt.kind) {
      case "bound":
        this.applyDriverBinding(s, evt, now);
        return;
      case "permission_mode_fallback": {
        const next: Session = { ...s, permissionModeNotice: evt.message };
        this.sessions.set(id, next);
        this.emitSession(next);
        return;
      }
      case "context_notice": {
        // A turn's refusal is the turn notice; anything else is what the start reported about
        // its connectors, null when it started whole, and turns never touch that one.
        const next: Session = evt.notice?.kind === "turn_overflow"
          ? { ...s, contextNotice: evt.notice }
          : { ...s, connectorsNotice: evt.notice ?? undefined };
        this.sessions.set(id, next);
        this.emitSession(next);
        return;
      }
      case "permission_mode":
        this.applyObservedPermissionMode(s, evt.mode);
        return;
      case "remote_control": {
        const next: Session = { ...s, remoteControl: nextRemoteControl(s.remoteControl, evt, now) };
        this.sessions.set(id, next);
        this.emitSession(next);
        return;
      }
      case "remote_turn":
        this.applyRemoteTurn(s, evt, now);
        return;
      case "state":
        this.applyDriverState(
          s,
          evt.state,
          evt.activity,
          now,
          evt.state === "working" ? "work_started" : null,
        );
        return;
      case "turn_done":
        // The turn ended, so the session is idle - the same fact a `Stop` hook carries -
        // unless the supervisor still holds an accepted queued turn. The event still comes
        // through in that case so every non-idle projection stays observable; only the
        // transient idle transition is withheld.
        //
        // `usage` IS spent here when the driver attributed it, which reverses the rule this
        // handler used to state. The old rule - one writer per harness, OTel for Claude -
        // made the driver's figure redundant, and it was correct only while that writer
        // worked. It is a single point of failure with no error path: an exporter that stops
        // producing (an inert metrics pipeline, an org policy, a version regression) takes
        // every Claude session's spend to zero and reports nothing, because the ledger
        // cannot tell "nothing was spent" from "nobody wrote it down". The driver reads the
        // same figure off a stream it already owns, so it cannot be switched off from
        // outside, and `sdkOwnedNoteKey` makes OTel yield for these keys instead - one
        // writer per note key still, chosen by runtime rather than fixed to the exporter.
        //
        // AFTER the idle transition, and the order is load-bearing rather than stylistic.
        // `applyDriverState` rebuilds the session from the `s` captured at the top of this
        // method and writes it back to the map, so anything that re-denormalized a field onto
        // the session first is silently reverted by it - the ledger row survives, the card's
        // own figure does not, and the fleet total then disagrees with every chip on it.
        // Recording last means `applyDurableUsage` re-reads the session it is updating.
        if (options.retryPending) {
          // The provider ended the turn at capacity and the supervisor will retry it. The
          // work is unfinished, so the cycle must not complete and the card must not go
          // idle: either would hand half-done work to whatever is waiting on this turn.
          this.applyDriverState(s, "working", options.retryPending, now, null);
        } else if (options.workCycleKey && options.workCycleKey !== noteKeyFor(s)) {
          // The turn belonged to a conversation a clear has since replaced on this card. Its
          // completion is recorded against that conversation, never the replacement, whose
          // cycle has not started; the card itself is idle either way.
          completeWorkCycle(options.workCycleKey, now, now);
          this.applyDriverState(s, "idle", null, now, null);
        } else if (options.holdWorkCycle) {
          // A capacity failure with an accepted turn still queued: that turn continues the
          // unfinished work, so this ending is neither idle nor a completed cycle. The queued
          // turn's own completion settles both.
        } else if (!options.deferIdle) {
          this.applyDriverState(s, "idle", null, now, "turn_completed");
        } else {
          // The next accepted turn keeps the card working, but the cycle that just ended
          // still advances. Emit only that durable projection instead of a transient idle.
          this.applyWorkCycleOnly(s, "turn_completed", now, now);
        }
        this.recordDriverTurnUsage(s, evt.usage, now, evt.usageSnapshot);
        // After the idle transition, which rebuilds the session from `s`: a refused turn's plain
        // explanation replaces the last one, and a turn that fits clears it.
        this.applyTurnContextNotice(id, evt.failure ?? null, now);
        // After the idle transition above, so a listener that relaunches the session's work
        // elsewhere reads it idle. Nothing else changes: an exhausted turn ends like any other.
        this.emit("driver_turn_done", { sessionId: id, failure: evt.failure ?? null } satisfies DriverTurnDone);
        return;
      case "rate_limits":
        this.recordRateLimits(evt.rateLimits);
        return;
      case "request":
        {
          const queue = this.driverDialogs.get(id) ?? [];
          if (!queue.some((dialog) => dialog.requestId === evt.request.id)) {
            queue.push(driverDialog(evt.request));
            this.driverDialogs.set(id, queue);
          }
          if (queue[0]?.requestId === evt.request.id) {
            this.applyDriverDialog(s, queue[0], now);
          }
        }
        return;
      case "request_resolved":
        {
          const queue = this.driverDialogs.get(id) ?? [];
          const visible = queue[0]?.requestId === evt.requestId;
          const remaining = queue.filter((dialog) => dialog.requestId !== evt.requestId);
          if (remaining.length === 0) this.driverDialogs.delete(id);
          else this.driverDialogs.set(id, remaining);
          if (visible) this.applyDriverDialog(s, remaining[0] ?? null, now);
        }
        return;
      case "pr_created":
        if (evt.urls.length > 0) this.applyDriverPrCreated(s, evt.urls);
        return;
      case "subagents":
        this.setSubagents(id, evt.subagents);
        return;
      case "compacted":
        this.emit("session_compacted", { sessionId: id } satisfies SessionCompacted);
        return;
      case "exited":
        // The same exited-then-linger-then-`session_remove` sequence a vanished pane gets.
        // `reason` and `resumable` are the supervisor's to act on (a resumable exit is what
        // a restart relaunches from); the card only ever needed to know it is over.
        // The running remote turn ends with the session; its prompt ids go with the row (`remove`).
        this.remoteTurns.delete(id);
        this.beginEviction(s, "runtime_departed");
        return;
    }
  }

  /**
   * Replace a session's background sub-agent summary - the ONLY writer of
   * `Session.subagents`. Null removes the field, so a session with nothing to show is the
   * same object shape it was before it ever launched an agent.
   *
   * Touches nothing else: not state, not activity, not the work cycle. A parent that is
   * idle with agents still running stays idle; the "still running" line is the browser's
   * reading of this field beside that state.
   */
  setSubagents(id: string, subagents: SubagentSummary | null): void {
    const s = this.sessions.get(id);
    if (!s) return;
    const next: Session = { ...s };
    if (subagents && (subagents.agents.length > 0 || subagents.finishedFolded > 0)) {
      next.subagents = subagents;
    } else {
      delete next.subagents;
    }
    if (sessionEqual(s, next)) return;
    this.sessions.set(id, next);
    this.emitSession(next);
  }

  /**
   * The driver reported the identity the harness minted for this session.
   *
   * This one event is what keeps the entire FILE-BASED READ PATH working for a session with
   * no pane: `transcript.locate` and the goal/queue/verification readers all key on
   * `agentSessionId` and `transcriptPath`, and they are the same fields a hook fills. And
   * the three instrumentation flags go true here for a reason that is stronger than a
   * hook's: an SDK session is instrumented BY CONSTRUCTION - the push channel is the handle
   * itself - so every gate that asks "can we see this session's lifecycle?"
   * (`hooksSeen` for the work queue, `stateConfirmed` for the buckets) is satisfied the
   * moment it binds rather than 20 seconds later on hope.
   */
  private applyDriverBinding(
    s: Session,
    evt: Extract<SdkEvent, { kind: "bound" }>,
    now: number,
  ): void {
    const { agentSessionId, transcriptPath, modelId, pid } = evt;
    const next: Session = {
      ...s,
      agentSessionId,
      permissionMode: evt.permissionMode ?? s.permissionMode,
      permissionModeNotice: undefined,
      transcriptPath,
      // A bound driver knows the actual model before the passive file reader does. Seed
      // the confirmed level too when the driver owns the live effort setting.
      meta: modelId
        ? metaFromRead(
            {
              modelId,
              contextTokens: null,
              contextWindow: null,
              contextPct: null,
              longContext: parseContextWindowSize(modelId).longContext,
              thinkingLevel: null,
              effortRevision: null,
            },
            "driver",
            now,
          )
        : s.meta,
      pid: pid !== null && Number.isInteger(pid) && pid > 0 ? pid : s.pid,
      instrumented: true,
      stateConfirmed: true,
      hooksSeen: true,
      lastActivity: now,
    };
    if (this.clearEffortTrackingOnRebind(s, next) && next.meta) {
      next.meta = { ...next.meta, thinkingLevel: null };
    }
    if (evt.effort !== undefined && next.meta) {
      next.meta = { ...next.meta, thinkingLevel: evt.effort };
      next.effortBaselineReady = evt.effort !== null || !!capabilitiesFor(s.agent).effort?.driverOwnsEffort;
    }
    if (noteKeyFor(next) !== noteKeyFor(s)) {
      next.workCycle = workCycleForBoundSession(next.id, noteKeyFor(next)) ?? undefined;
    }
    // Binding changes the note key, so everything keyed on it is re-resolved NOW rather
    // than on some later event, exactly as `applyHook` does and for the same reason: until
    // it is, the card shows the synthetic id's (empty) note, queue and goal.
    this.rememberAgentSession(next, s.agentSessionId);
    // A CLEARED rotation is `clear_start`'s counterpart, and it has to be distinguished
    // here or a reset that worked reports that it did not: `resetSession` arms the work
    // episode for a rebind, and only clear-grade evidence can resolve that arm (see
    // `ensureWorkEpisode`). `driver_identity` is the ordinary case - the agent reported a
    // new id for some reason of its own - and must not be able to claim a reset's arm.
    this.ensureWorkEpisode(
      next,
      now,
      evt.cleared
        ? { kind: "driver_clear", agentSessionId, transcriptPath }
        : { kind: "driver_identity" },
    );
    // The invite MOVES with the rotation rather than merely re-resolving, unlike the
    // note and goal: stranding those costs stale prose, stranding this un-invites
    // Foreman from a session Mission Control launched. Move first, resolve after.
    this.moveForemanInviteKey(noteKeyFor(s), noteKeyFor(next));
    this.moveStandingInstructionsKey(noteKeyFor(s), noteKeyFor(next));
    this.moveBlockerKey(noteKeyFor(s), noteKeyFor(next));
    this.moveAwaitingKey(noteKeyFor(s), noteKeyFor(next));
    // The launch marker moves on the FIRST bind only. `evt.cleared` is a replacement
    // conversation, and the guard inside refuses it because the source key is already
    // native by then - so the projection cannot follow a /clear onto a real human turn.
    this.moveLaunchTurnOnInitialBind(s, next);
    // After the moves: the task summary carries the work unit this session emits, read from
    // the launch record under the key the session holds now, which the moves just put there.
    next.task = this.taskSummaryFor(next.id, next.cwd, next.pipeline, next);
    next.note = this.noteSummaryFor(next);
    next.goal = this.goalSummaryFor(next);
    next.blocker = this.blockerFor(next);
    next.awaiting = this.awaitingFor(next);
    next.foremanInvite = this.foremanInviteFor(next);
    next.launchWorkUnitId = this.launchWorkUnitForKey(noteKeyFor(next));
    if (noteKeyFor(next) !== noteKeyFor(s)) next.cost = sessionCostFor(noteKeyFor(next));
    next.queue = this.queueSummaryFor(next);
    next.pendingTurns = this.pendingTurnsFor(next);
    next.steeredTurns = this.steeredTurnsFor(next);
    next.steerReceipts = this.steerReceiptsFor(next);
    next.orphanedQueue = this.orphanedQueueFor(next);
    this.resolveInspectionSummaries(next);
    this.storeSessionBinding(next, evt.cleared);
    logEvent(next.id, now, "SdkBound", { agentSessionId });
    this.emitSession(next);
  }

  private applyDriverState(
    s: Session,
    state: "working" | "idle",
    activity: string | null,
    now: number,
    workCycleSignal: WorkCycleSignal | null = null,
  ): void {
    // A final result/state frame may race an operator stop. It can update the durable turn
    // mirror in the supervisor, but it must not make this card actionable again after the
    // supervisor has closed delivery and acknowledged that fact to the browser.
    if (s.state === "stopping") {
      if (workCycleSignal) this.applyWorkCycleOnly(s, workCycleSignal, now, now);
      return;
    }
    let next: Session = {
      ...s,
      state,
      activity,
      // Stays true for as long as the session lives, and that is truthful rather than
      // sticky: `instrumented` means "we have current push-sourced state", and for an SDK
      // session the push channel is the handle we are holding. Nothing has to age it out
      // because nothing rebuilds this entry - when the handle ends, so does the card.
      instrumented: true,
      stateConfirmed: true,
      lastActivity: now,
    };
    if (workCycleSignal) next = this.withWorkCycleSignal(next, workCycleSignal, now, now);
    this.sessions.set(next.id, next);
    if (!sessionEqual(s, next) || s.lastActivity !== now) this.emitSession(next);
  }

  private applyDriverDialog(s: Session, paneDialog: PaneDialog | null, now: number): void {
    const next: Session = { ...s, paneDialog, lastActivity: now };
    this.sessions.set(next.id, next);
    if (!sessionEqual(s, next)) this.emitSession(next);
  }

  /**
   * The driver watched this session's agent run `gh pr create`.
   *
   * The same two things a proving hook does, and for the same reasons: decorate the card at
   * once (the poller confirms it and later flips it to merged), and announce the AUTHORSHIP,
   * because nothing persists it. `prUrl` alone is a text match anything could trip; this
   * event means the command was observed, which is the only evidence `adoptPr` accepts.
   *
   * A repeat is safe HERE (the fields it writes are the same ones) and dangerous downstream,
   * which is why the announcement is not made inline - see `announcePrOpened`.
   *
   * `urls` is a LIST and every one of them is announced, but only the FIRST decorates the
   * card. That asymmetry is the `Session.prUrl` contract: the chip means "this session's
   * current-branch pull request", the poller re-decides it every tick from `gh`, and a
   * multi-repo agent that opened three pull requests still has one branch checked out at
   * `cwd`. Authorship is per pull request; the chip is per session.
   */
  private applyDriverPrCreated(s: Session, urls: string[]): void {
    if (!taskHasRepository(s.task ?? {})) return;
    const url = urls[0];
    if (!url) return;
    // The stored branch can still be the one the task started on, or none. The driver observed
    // `gh pr create`, so read the branch from the checkout now and adopt it in place before the
    // poller confirms the PR. The ordinary discovery refresh remains authoritative for later moves.
    const gitBranch = this.settledBranch(s) ?? (s.cwd ? gitInfo(s.cwd).branch : null) ?? s.gitBranch;
    const createdAt = Date.now();
    const next: Session = {
      ...s,
      gitBranch,
      ...(gitBranch !== s.gitBranch ? { lastSeen: Math.max(s.lastSeen, createdAt) } : {}),
    };
    const episode = sessionWorkEpisodeFor(s.id);
    const recorded = this.applyCreatedPrimaryPr(next, episode, url);
    this.recordCreatedPrs(next, episode, urls, createdAt);
    this.resolveInspectionSummaries(next);
    this.sessions.set(next.id, next);
    if (recorded || !sessionEqual(s, next)) this.emitSession(next);
    for (const opened of urls) this.announcePrOpened(next, opened);
  }

  /**
   * Announce, ONCE per session per pull request, that this session's agent opened it.
   *
   * The one emitter of `pr_opened`, shared by the hook path and the driver path, because
   * "once" is a property of the ANNOUNCEMENT and a rule with two implementations has one
   * too many. Both callers hold proof-grade evidence - the hook matched the `gh pr create`
   * COMMAND, the driver watched it on its own tool stream - and `prUrl` alone never
   * reaches here, because a text match is what `gh pr view` also trips.
   *
   * The dedupe is what makes the sentence above true rather than aspirational. A hook
   * fires once per command, but a driver's event stream is a stream: an adapter that
   * reconnects, replays, or reports a tool result twice would announce the same authorship
   * again, and the listener that catches this writes to a ledger that decides where the
   * Inspector comments in public. Today `adoptInspectorPr` absorbs a repeat (its upsert is
   * `ON CONFLICT DO NOTHING`, and every side effect the listener has is gated on the insert
   * having happened), so this closes the gap at the source rather than relying on a
   * downstream table to keep being forgiving.
   *
   * Keyed on the PR as well as the session, so a session that legitimately opens a SECOND
   * pull request still announces it - the thing being suppressed is a repeat, not a
   * sequence. Held in memory and dropped with the session (see `remove`), like every other
   * per-session decoration: nothing here is durable, because the adoption row it produces
   * is.
   */
  private announcePrOpened(s: Session, url: string): void {
    const announced = this.announcedPrs.get(s.id);
    if (announced?.has(url)) return;
    if (announced) announced.add(url);
    else this.announcedPrs.set(s.id, new Set([url]));
    try {
      this.emit("pr_opened", {
        url,
        sessionId: s.id,
        noteKey: s.agentSessionId ?? null,
        cwd: s.cwd,
        repoRoot: s.repoRoot,
      } satisfies PrOpened);
    } catch (err) {
      // Guarded because both callers are on an INGEST path: adoption must never be able to
      // break the event that a live session's whole card depends on.
      console.error("[registry] pr_opened listener threw:", err);
    }
  }

  // ---- hooks ----

  applyHook(evt: HookIngest): void {
    // Whose vocabulary this event is written in. A harness that declares no hooks has no
    // way to say what `event` means, and inventing one is how a hookless session gets
    // pinned: the old switch answered `working` for everything it didn't recognize, so
    // one stray ingest would have parked the card there until something else moved it.
    // Refusing leaves the session exactly where it belongs, on the passive path.
    const spec = hooksFor(evt.agent);
    if (!spec) return;
    const now = Date.now();
    const ts = evt.ts ?? now;
    const key = overlayKeyFromEnv(evt.env);
    const { state, activity } = spec.toState(evt);
    // A hook a sub-agent's own work raised describes that sub-agent, never its parent. It may
    // still bind identity, carry a PR or a permission mode, but it moves neither the parent's
    // state, its activity line, nor its work cycle - otherwise a background agent's tool call
    // flips an idle parent back to working with no turn left to close it.
    const fromSubagent = evt.agentId !== undefined;
    const signal = fromSubagent ? null : spec.workCycleSignal(evt);
    // A keyless emulator hook can arrive before OS discovery. Retain its exact native
    // identity across restart, but let only the coordinator's launch proof attach it.
    if (evt.event === "SessionStart" && evt.source === "resume" && evt.sessionId && evt.cwd) {
      witnessEpisodeResume(evt.agent, evt.sessionId, evt.cwd, ts);
    }
    const transfer = evt.sessionId ? transferForNote(evt.sessionId) : null;
    if (transfer && evt.event === "SessionStart" && evt.source === "resume" && transfer.facts.sourceStopped
      && ts >= (transfer.facts.launchAt ?? Infinity)
      && transferScopeMatches(transfer.facts, { agent: evt.agent, agentSessionId: evt.sessionId, cwd: evt.cwd,
        repoRoot: transfer.facts.repoRoot })) {
      updateSessionTransfer(transfer, { facts: { ...transfer.facts, resumeHookAt: ts } });
    }
    const miss: HookMiss = {};
    const target = this.findSessionForHook(evt, key, { miss });
    if (!target && !miss.expected) this.noteUnmatchedHook(evt, ts, miss.reason ?? "no_match");
    if (target && taskSessionClosureForSession(target.id)?.retiredAt != null) return;
    // A hook process starts and POSTs on its own schedule, so one stamped before its
    // conversation's last completion can land after it - an SDK driver's `turn_done` most
    // often, since it travels a different path. That hook describes the turn that already
    // ended. Like a sub-agent's hook it moves neither the card's state nor its work cycle:
    // reading it as new work leaves an idle card working, with no turn left to close it.
    const cycleKey = evt.sessionId ?? (target ? noteKeyFor(target) : null);
    const late = signal === "work_started" && cycleKey !== null && workStartPredatesCompletion(dbWorkCycleFor(cycleKey), ts);
    const workCycleSignal = late ? null : signal;
    const describesParent = !fromSubagent && !late;

    // SDK identity belongs to the owned driver, including initial binding and clears.
    // An auxiliary CLI can inherit this cwd or pane without MISSION_HEADLESS, so those
    // coordinates alone cannot authorize its hooks. Refuse before retaining an overlay
    // or rotating the work episode and its task/workflow ownership. Matching native
    // hooks may still supply instrumentation; only driver events can replace the owner.
    if (target?.runtime === "sdk" && (!evt.sessionId || evt.sessionId !== target.agentSessionId)) return;

    // A query/context ending is not the owned driver's final exit. Only the supervisor
    // can close an SDK session durably; late hooks must not revive its closing card either.
    if (target?.runtime === "sdk" &&
      (state === "exited" || target.state === "exited" || target.state === "stopping")) return;

    // Passive PID/open-file identity is exact. A conflicting hook belongs to another
    // process/pane and must not move this card or poison its pane overlay.
    //
    // Only against what DISCOVERY read off the process (`discoveredIdentity`), never
    // against `target.agentSessionId`. That field is also where a REMEMBERED binding
    // lives, and a `/clear` mints a new agent session id on the same pane - so guarding
    // on it refuses the very event that is supposed to rebind the card, leaving its
    // note, queue and goal on a dead key that no later hook can move either.
    const witnessed = target ? this.discoveredIdentity.get(target.id) : undefined;
    if (witnessed && (
      (evt.sessionId && witnessed.agentSessionId && evt.sessionId !== witnessed.agentSessionId) ||
      (evt.transcriptPath && witnessed.transcriptPath && evt.transcriptPath !== witnessed.transcriptPath)
    )) return;

    // Herdr and other terminals without a legacy hook-env key still resolve through
    // native conversation identity or a unique cwd. Retain that accepted hook on the
    // resolved pane, or the next discovery sweep overwrites Stop with passive state.
    // Resolve only after the witnessed-identity guard above has accepted the target.
    const retainedKey = key ?? (target ? sessionKey(target) : null)
      ?? (evt.sessionId && transferForNote(evt.sessionId) ? `transfer:${evt.agent}:${evt.sessionId}` : null);

    // Permission mode is sticky: events that omit it keep the last known value
    // (from this pane's prior overlay) rather than clearing the card's chip. Only from
    // an overlay this same harness left - mode vocabularies and controls are harness-owned,
    // and carrying one across an agent change would be a chip nothing can clear.
    const prior = retainedKey ? this.overlays.get(retainedKey) : undefined;
    const priorOverlay = prior?.agent === evt.agent ? prior : undefined;
    const permissionMode =
      normalizePermissionMode(evt.permissionMode) ?? priorOverlay?.permissionMode ?? null;

    const overlay: HookOverlay = {
      agent: evt.agent,
      agentSessionId: evt.sessionId ?? null,
      transcriptPath: evt.transcriptPath ?? null,
      state,
      activity,
      permissionMode,
      lastActivity: ts,
      updatedAt: now,
    };
    // The overlay is the parent's lifecycle reading that later sweeps replay, so a sub-agent's
    // hook leaves it as it was.
    if (retainedKey && describesParent) this.overlays.set(retainedKey, overlay);

    // Apply immediately to a matching live session for instant feedback.
    if (target) {
      // A PR link from `gh pr create` decorates the card at once as an open PR; the poller
      // confirms it and later flips it to merged.
      //
      // Only when the agent OPENED the pull request, and only for a session the poller can
      // retract. The hook bridge sniffs a URL out of ANY tool output, so `prUrl` alone is
      // also what `gh pr view` trips: an agent that merely READ someone else's pull request
      // would wear its chip. `prCreated` is the command-side proof that it was
      // `gh pr create`. A session whose task has no repository (a resident in its own
      // workspace) is outside both `prPollTargets` and `reconcilePrs`, so nothing would
      // ever confirm or clear a chip there. Same two conditions `applyDriverPrCreated`
      // holds the SDK drivers to.
      //
      // The poller (`reconcilePrs`) is the only other writer, and it does NOT require
      // creation provenance. It asks `gh` only for the branch checked out in this session's
      // own worktree, and `acceptPrForEpisode` refuses a pull request created before this
      // session's current work episode began - but a PR on that branch created DURING the
      // episode is accepted whoever opened it (the agent, a person in the GitHub UI, `gh
      // api`, an MCP tool). That is deliberate for now: the operator chose to keep the poller
      // as it is, because `prCreated` is held in memory and never persisted, and requiring
      // it there would stop such PRs from completing their tasks on merge. Strict creation
      // provenance for the poller was requested later in review and remains an open scope
      // question, not a guarantee this code makes. What the hook path above does guarantee
      // is that a URL an agent merely printed (`gh pr view`) never decorates a card.
      const createdPr = evt.prCreated && taskHasRepository(target.task ?? {}) ? evt.prUrl : null;
      const agentSessionId = evt.sessionId ?? target.agentSessionId;
      const agentRebound =
        target.agentSessionId !== null &&
        agentSessionId !== null &&
        target.agentSessionId !== agentSessionId;
      const transcriptPath = agentRebound && evt.transcriptPath === target.transcriptPath
        ? null
        : evt.transcriptPath ?? (agentRebound ? null : target.transcriptPath);
      // A task starts on a branch Mission Control named, or detached. A live SDK hook after the
      // agent creates its own is a better moment to observe that branch than a later passive
      // sweep. Keep a known branch untouched, but let the agent's first one replace the starting
      // point so the existing PR and workflow lifecycles can use it immediately.
      const gitBranch = this.settledBranch(target) ??
        (target.runtime === "sdk" && target.cwd && taskHasRepository(target.task ?? {})
          ? gitInfo(target.cwd).branch
          : null) ?? target.gitBranch;
      let next: Session = {
        ...target,
        instrumented: true,
        stateConfirmed: true,
        hooksSeen: true,
        state: describesParent ? state : target.state,
        activity: describesParent ? activity : target.activity,
        permissionMode,
        lastActivity: describesParent ? ts : target.lastActivity,
        agentSessionId,
        transcriptPath,
        gitBranch,
        ...(gitBranch !== target.gitBranch ? { lastSeen: Math.max(target.lastSeen, now) } : {}),
      };
      if (noteKeyFor(next) !== noteKeyFor(target)) {
        next.workCycle = workCycleForBoundSession(next.id, noteKeyFor(next)) ?? undefined;
      }
      if (workCycleSignal) {
        next = this.withWorkCycleSignal(next, workCycleSignal, ts, now);
      }
      if (this.clearEffortTrackingOnRebind(target, next) && next.meta) {
        next.meta = { ...next.meta, thinkingLevel: null };
      }
      const binding = this.ensureWorkEpisode(
        next,
        ts,
        evt.sessionId && !fromSubagent
          ? evt.event === "SessionStart" && evt.source === "clear"
            ? {
                kind: "clear_start",
                agentSessionId: evt.sessionId,
                transcriptPath: evt.transcriptPath ?? null,
              }
            : evt.event === "SessionStart" || evt.event === "SessionEnd"
              ? { kind: "hook_identity" }
              // As new work, a notification landing just after a merge would roll the PR's
              // episode over in `reconcileWorkEpisodeMerge` and strand the task.
              : evt.event === "UserPromptSubmit"
                ? spec.isScaffoldingOnlyPrompt(evt) ? { kind: "hook_work" } : { kind: "new_work" }
              : { kind: "hook_work" }
          : { kind: "none" },
      );
      const recorded = createdPr && this.applyCreatedPrimaryPr(next, binding, createdPr);
      if (createdPr) this.recordCreatedPrs(next, binding, evt.prUrls ?? [createdPr], ts);
      // Binding the agent session id can change the note key, so re-resolve
      // everything keyed by it NOW rather than waiting for the next discovery
      // sweep. A `/clear` mints a new agent session id mid-pane, and until this
      // re-resolves the card would keep showing the PREVIOUS key's queue while its
      // real one sits orphaned and unoffered - stale in the exact moment the human
      // is looking, since a /clear is something they just did.
      // The invite moves with the rotation - see `applyDriverBound` for why it may not
      // strand the way the note and goal below are allowed to.
      this.moveForemanInviteKey(noteKeyFor(target), noteKeyFor(next));
      this.moveStandingInstructionsKey(noteKeyFor(target), noteKeyFor(next));
      this.moveBlockerKey(noteKeyFor(target), noteKeyFor(next));
      this.moveAwaitingKey(noteKeyFor(target), noteKeyFor(next));
      this.moveLaunchTurnOnInitialBind(target, next);
      // After the moves, so the emitted work unit is read from the launch record under the
      // key this session now holds.
      next.task = this.taskSummaryFor(next.id, next.cwd, next.pipeline, next);
      next.note = this.noteSummaryFor(next);
      next.goal = this.goalSummaryFor(next);
      next.blocker = this.blockerFor(next);
      next.awaiting = this.awaitingFor(next);
      next.foremanInvite = this.foremanInviteFor(next);
      next.launchWorkUnitId = this.launchWorkUnitForKey(noteKeyFor(next));
      // On a key ROTATION only, exactly as `applyRuntimeMeta` and `mergeDiscovered`
      // decide it. The ledger is not the only writer of this field - `applyPassiveUsage`
      // puts an unpriced token count straight onto the session for a harness that reports
      // no cost - so re-reading it on every event answers null for those and blanks the
      // chip until the next poll tick restores it, several times a turn. Nothing but a
      // rotation can move the figure here anyway: the ledger's own writer re-denormalizes
      // through `syncSessionsForCost`.
      if (noteKeyFor(next) !== noteKeyFor(target)) next.cost = sessionCostFor(noteKeyFor(next));
      next.queue = this.queueSummaryFor(next);
      next.pendingTurns = this.pendingTurnsFor(next);
      next.steeredTurns = this.steeredTurnsFor(next);
      next.steerReceipts = this.steerReceiptsFor(next);
      next.orphanedQueue = this.orphanedQueueFor(next);
      // A hook is how a PR url first reaches a card, and the summary is keyed on it -
      // so resolving here is what makes the chip appear on the same event that
      // produced the PR, rather than up to a poll tick later.
      this.resolveInspectionSummaries(next);
      this.rememberAgentSession(next, target.agentSessionId);
      this.storeSessionBinding(next);
      logEvent(next.id, ts, evt.event, fromSubagent ? { activity, state, agentId: evt.agentId } : { activity, state });
      // A prompt hook names the turn it starts: a waiting session's wait reads it during the emit
      // (whose turn is starting) and after it (a turn whose prompt arrives late).
      if (!fromSubagent && (spec.promptText(evt)?.trim() || spec.submittedPromptText(evt)?.trim())) {
        this.promptReporters.add(next.id);
      }
      // The main session's own prompt only: a subagent's is not the prompt of the turn a wait
      // judges, so it never decides one, as it never makes the session a prompt reporter above.
      const promptKeys = !fromSubagent && this.awaitings.size > 0 ? this.hookPromptKeys(spec, evt) : null;
      if (promptKeys) this.awaitingTurnPrompts.set(next.id, promptKeys);
      try {
        if (recorded || !sessionEqual(target, next) || next.lastActivity !== target.lastActivity) this.emitSession(next);
      } finally {
        this.awaitingTurnPrompts.delete(next.id);
      }
      // After the emit, so outside `emitSession`'s own guard: a late prompt's wake writes SQLite
      // too, and a failure there is logged rather than stopping the rest of this hook.
      if (promptKeys) {
        try {
          this.observeAwaitingPrompt(this.sessions.get(next.id) ?? next, promptKeys);
        } catch (err) {
          console.error(`[registry] could not judge the wait of session ${next.id} on its prompt:`, err);
        }
      }
      // After the emit above, so the summary is written through `setSubagents` - the field's
      // only writer - onto the projection that is now current, rather than onto `next` and then
      // overwritten by it.
      this.applyHookSubagents(next, spec, evt, ts);
      // Last, deliberately. `upsertGoal` re-denormalizes and emits through
      // `syncSessionsForGoal`, so running it before the emit above would leave that emit
      // shipping the pre-goal object and the card would show the change only on the next
      // unrelated event.
      this.captureHookGoalPrompt(next, spec, evt, now);
      // Last of all, and only on the proof-grade signal. `prUrl` alone is a text match
      // that `gh pr view` trips; `prCreated` means the command was `gh pr create`. Nothing
      // persists that distinction, so this firing is the only chance to record that this PR
      // is ours - see `announcePrOpened`, which owns both the once-per-PR rule and the
      // guard that keeps adoption from breaking hook ingest.
      //
      // Every url the command printed, falling back to the scalar for a hook installed
      // before `prUrls` existed - those hooks keep running with the environment they were
      // installed with, so the fallback is a live path rather than a courtesy.
      if (evt.prCreated) {
        for (const url of evt.prUrls ?? (evt.prUrl ? [evt.prUrl] : [])) {
          this.announcePrOpened(next, url);
        }
      }
    } else if (workCycleSignal && evt.sessionId) {
      // Hooks can beat process discovery during launch. The harness session id is already
      // the logical key, so persist the lifecycle edge now and let the first discovery
      // projection read it back. Without this branch the first prompt of a new session can
      // be the one cycle whose active bit disappears on a daemon restart.
      if (workCycleSignal === "work_started") markWorkCycleActive(evt.sessionId, now, ts);
      else completeWorkCycle(evt.sessionId, ts, now);
    }
    this.pruneOverlays(now);
  }

  /**
   * Record that a hook found no session, once per agent session id. Why it found none is
   * told apart only where the lookup can say (`findSessionByEnv` reports it through `HookMiss`, so
   * the candidate rule lives in one place): the cwd belongs to a session discovery hid
   * (expected while `terminals.externalSessions` is off, so counted but never warned), the
   * cwd fallback met several candidates and refused to guess, or nothing matched. The last
   * two are the silent-binding-breakage shapes, so they log one warning to `daemon.log`.
   * The reason is fixed by an id's first miss; repeated hooks only bump its count.
   */
  private noteUnmatchedHook(evt: HookIngest, ts: number, reason: UnmatchedHookReason): void {
    if (!evt.sessionId) return;
    const key = `${evt.agent}:${evt.sessionId}`;
    const seen = this.unmatchedHooks.get(key);
    if (seen) {
      seen.events += 1;
      seen.lastAt = ts;
      return;
    }
    this.unmatchedHooks.set(key, {
      agent: evt.agent,
      agentSessionId: evt.sessionId,
      reason,
      cwd: evt.cwd ?? null,
      event: evt.event,
      firstAt: ts,
      lastAt: ts,
      events: 1,
    });
    while (this.unmatchedHooks.size > MAX_UNMATCHED_HOOKS) {
      // Non-empty here (size > cap), so there is always an oldest key.
      this.unmatchedHooks.delete(this.unmatchedHooks.keys().next().value!);
    }
    if (reason !== "hidden_by_admission") {
      console.warn(
        `[registry] hook ${evt.event} from ${evt.agent} session ${evt.sessionId} matched no session (${reason}` +
          `${evt.cwd ? `, cwd ${evt.cwd}` : ""}); further hooks from it are counted, not logged`,
      );
    }
  }

  /** Hooks that matched no session: totals by reason (distinct agent sessions) and the capped records. */
  unmatchedHookSummary(): {
    byReason: Record<UnmatchedHookReason, number>;
    records: readonly UnmatchedHookRecord[];
  } {
    const byReason: Record<UnmatchedHookReason, number> = { hidden_by_admission: 0, ambiguous_cwd: 0, no_match: 0 };
    for (const r of this.unmatchedHooks.values()) byReason[r.reason] += 1;
    return { byReason, records: [...this.unmatchedHooks.values()].map((r) => ({ ...r })) };
  }

  /**
   * A terminal session's background sub-agents, from this hook. An SDK session's sub-agents
   * belong to its driver (`SdkEvent` kind `subagents`), so its hooks' sub-agent signals - the
   * machine-wide bridge fires for it too - are ignored rather than allowed to race the driver.
   */
  private applyHookSubagents(session: Session, spec: HookSpec, evt: HookIngest, ts: number): void {
    if (session.runtime !== "terminal") return;
    const signals = spec.subagentSignals(evt);
    if (signals.length === 0) return;
    const prior = this.hookSubagents.get(session.id) ?? emptyHookSubagents();
    const next = reduceHookSubagents(prior, signals, ts);
    if (next === prior) return;
    this.hookSubagents.set(session.id, next);
    this.setSubagents(session.id, hookSubagentSummary(next));
  }

  /**
   * Record a permission mode we just *read off a session's pane*, so the chip
   * reflects it immediately instead of waiting up to a poll interval for the next
   * sweep to observe the same thing. Called after a mode change succeeds.
   *
   * This is an observation, not a guess: the caller read the mode back from the
   * terminal (see `setPermissionMode`), so unlike the mode we infer from a
   * keystroke, it can't diverge from what Claude is actually doing. A null mode -
   * one we couldn't read - is ignored rather than written, leaving the last known
   * value up for the next poll to correct.
   *
   * The pane overlay's mode is updated whenever one exists, regardless of its age.
   * Both readers handle that correctly: `mergeDiscovered` gates the overlay behind
   * its own OVERLAY_TTL_MS freshness check, so a stale one won't resurface passive
   * state (and the mode still reaches the next sweep via the updated session, which
   * `mergeDiscovered` seeds from `prev`); `applyHook` reads the overlay's mode with
   * no TTL check as its sticky fallback, so keeping it current means a later hook
   * that omits permission_mode reconciles to the new mode rather than the old one.
   * `updatedAt` is deliberately left alone: that stamp is the overlay's freshness
   * clock, and bumping it here would revive an overlay already past OVERLAY_TTL_MS,
   * re-applying all of its stale fields (instrumented, stateConfirmed, state, activity)
   * over the card.
   */
  recordObservedPermissionMode(sessionId: string, mode: PermissionMode | null): void {
    if (!mode) return;
    const s = this.sessions.get(sessionId);
    if (!s) return;
    if (capabilitiesFor(s.agent).permissionModes?.liveControl?.kind === "menu") {
      this.permissionModeFreshnessGuards.set(sessionId, {
        agentSessionId: s.agentSessionId,
        transcriptPath: s.transcriptPath,
        verifiedAt: Date.now(),
      });
    }
    this.applyObservedPermissionMode(s, mode);
  }

  /**
   * Apply a mode from a harness-owned append-only file. This is deliberately separate
   * from `recordObservedPermissionMode`: passive reads must not start a freshness guard
   * of their own, and must respect the guard made by a just-completed menu selection.
   */
  applyPassivePermissionMode(
    sessionId: string,
    mode: PermissionMode | null,
    revision: string | null,
  ): void {
    if (!mode) return;
    const s = this.sessions.get(sessionId);
    if (!s) return;
    const guard = this.permissionModeFreshnessGuards.get(sessionId);
    if (guard) {
      const identityChanged =
        (guard.agentSessionId !== null &&
          s.agentSessionId !== null &&
          guard.agentSessionId !== s.agentSessionId) ||
        (guard.transcriptPath !== null &&
          s.transcriptPath !== null &&
          guard.transcriptPath !== s.transcriptPath);
      if (!identityChanged) {
        const revisionTime = revision === null ? NaN : Date.parse(revision);
        if (!Number.isFinite(revisionTime) || revisionTime <= guard.verifiedAt) return;
      }
      this.permissionModeFreshnessGuards.delete(sessionId);
    }
    this.applyObservedPermissionMode(s, mode);
  }

  private applyObservedPermissionMode(s: Session, mode: PermissionMode | null): void {
    if (s.permissionMode === mode) return;
    const overlay = this.overlayFor(s);
    if (overlay) overlay.permissionMode = mode;
    const updated: Session = { ...s, permissionMode: mode, permissionModeNotice: undefined };
    this.sessions.set(s.id, updated);
    this.emitSession(updated);
  }

  bindLaunchedAgentSession(
    sessionId: string,
    agent: AgentType,
    agentSessionId: string,
  ): Session | null {
    const s = this.sessions.get(sessionId);
    if (!s || s.state === "exited" || s.agent !== agent) return null;
    if (s.agentSessionId === agentSessionId) return s;
    const next: Session = {
      ...s,
      agentSessionId,
      transcriptPath: null,
      workCycle: workCycleForBoundSession(s.id, agentSessionId) ?? undefined,
    };
    if (this.clearEffortTrackingOnRebind(s, next) && next.meta) {
      next.meta = { ...next.meta, thinkingLevel: null };
    }
    // The Pi-dispatch rebind: the dispatcher wrote the `'dispatch'` invite under the
    // pre-rebind synthetic key moments ago, and Pi's runtime is `terminal`, so no
    // implicit grant catches a stranded row - missing this move silently un-invites
    // Foreman from a session Mission Control just dispatched.
    this.moveForemanInviteKey(noteKeyFor(s), noteKeyFor(next));
    this.moveStandingInstructionsKey(noteKeyFor(s), noteKeyFor(next));
    this.moveBlockerKey(noteKeyFor(s), noteKeyFor(next));
    this.moveAwaitingKey(noteKeyFor(s), noteKeyFor(next));
    // Pi's turn one travelled in the argv, so its marker was written under the synthetic
    // key moments ago and this rebind is exactly the first bind the guard allows.
    this.moveLaunchTurnOnInitialBind(s, next);
    next.note = this.noteSummaryFor(next);
    next.goal = this.goalSummaryFor(next);
    next.blocker = this.blockerFor(next);
    next.awaiting = this.awaitingFor(next);
    next.foremanInvite = this.foremanInviteFor(next);
    next.launchWorkUnitId = this.launchWorkUnitForKey(noteKeyFor(next));
    next.cost = sessionCostFor(noteKeyFor(next));
    next.queue = this.queueSummaryFor(next);
    next.pendingTurns = this.pendingTurnsFor(next);
    next.steeredTurns = this.steeredTurnsFor(next);
    next.steerReceipts = this.steerReceiptsFor(next);
    next.orphanedQueue = this.orphanedQueueFor(next);
    this.rememberAgentSession(next, s.agentSessionId);
    this.ensureWorkEpisode(next);
    this.storeSessionBinding(next);
    this.emitSession(next);
    return next;
  }

  recordRuntimeEffortBaseline(
    sessionId: string,
    revision: string | null,
    expected: Pick<Session, "agent" | "agentSessionId" | "transcriptPath">,
  ): boolean {
    const s = this.sessions.get(sessionId);
    if (
      !s ||
      s.agent !== expected.agent ||
      s.agentSessionId !== expected.agentSessionId ||
      s.transcriptPath !== expected.transcriptPath
    ) return false;
    this.runtimeEffortRevisions.set(sessionId, revision);
    if (s.effortBaselineReady) return true;
    const updated: Session = { ...s, effortBaselineReady: true };
    this.sessions.set(sessionId, updated);
    this.emitSession(updated);
    return true;
  }

  recordObservedSessionEffort(
    sessionId: string,
    effort: ThinkingLevel | null,
    expected?: Pick<Session, "agentSessionId" | "transcriptPath">,
  ): boolean {
    if (!effort || !this.runtimeEffortRevisions.has(sessionId)) return false;
    const s = this.sessions.get(sessionId);
    if (
      !s?.meta ||
      !s.effortBaselineReady ||
      (expected &&
        expected.agentSessionId !== null &&
        expected.agentSessionId !== s.agentSessionId) ||
      (expected &&
        expected.transcriptPath !== null &&
        expected.transcriptPath !== s.transcriptPath)
    ) return false;
    const freshness = {
      agentSessionId: s.agentSessionId,
      transcriptPath: s.transcriptPath,
      model: s.meta.model,
      modelId: s.meta.modelId,
      effortRevision: this.runtimeEffortRevisions.get(sessionId)!,
      statusLineTimestamp: this.statusLineTimestamps.get(sessionId) ?? null,
      verifiedAt: Date.now(),
    };
    this.effortFreshnessGuards.set(sessionId, freshness);
    this.observedEfforts.set(sessionId, {
      ...freshness,
      previous: s.meta.thinkingLevel ?? effort,
      effort,
    });
    if (s.meta.thinkingLevel === effort) return true;
    const updated: Session = {
      ...s,
      meta: { ...s.meta, thinkingLevel: effort },
    };
    this.sessions.set(sessionId, updated);
    this.emitSession(updated);
    return true;
  }

  /**
   * Record an accepted effort the conversation has NOT run under yet.
   *
   * The sibling of `recordObservedSessionEffort` for a harness whose driver applies the
   * level on its next turn (`EffortSpec.driverApplies === "next-turn"`). It deliberately
   * leaves `meta.thinkingLevel` alone: the running turn is still on the old level, and a
   * steered follow-up joins that turn rather than starting a new one, so claiming
   * otherwise would be a lie the next rollout read would contradict.
   *
   * Choosing the level the session is ALREADY on retires any outstanding selection rather
   * than recording a new one - there is nothing left for a next turn to change.
   *
   * BOTH halves of `accepted` are the caller's measurements, and neither may be taken here.
   *
   * `revision` is its snapshot of the newest `turn_context`, taken before the driver was
   * asked, rather than a read of `runtimeEffortRevisions` - that map belongs to the passive
   * poller, and a driver call can be serialized behind an in-flight send, so a poll landing
   * inside that window would move it onto a turn that started while the request was still
   * travelling. Recording THAT as the baseline asks for a turn after it, so a change the
   * following turn already applied would sit on the card as pending until some third turn
   * happened to run.
   *
   * `at` is the instant the driver ACCEPTED, taken the moment its call resolved. A
   * `Date.now()` here would be later than that by however long the route took to reach this
   * line - and Codex can start the first eligible turn inside that gap. Its `turn_context`
   * would then pre-date the recorded acceptance, `turnRanSince` would refuse the one record
   * that could answer, and the chip would stay pending through a turn that was already
   * running the new level. Resolution time is also the tightest lower bound that is SAFE:
   * the setting was certainly applied at or before it, so a turn after it certainly carries
   * the new level, and the cost of being conservative is a settle one turn late rather than
   * a selection retired on a turn that could not have carried it.
   *
   * Returns false when the session moved out from under the caller, which is the same
   * 409 its observed twin produces.
   */
  recordPendingSessionEffort(
    sessionId: string,
    effort: ThinkingLevel | null,
    accepted: { revision: string | null; at: number },
    expected?: Pick<Session, "agentSessionId" | "transcriptPath">,
  ): boolean {
    const s = this.sessions.get(sessionId);
    if (
      !s ||
      !effort ||
      (expected &&
        expected.agentSessionId !== null &&
        expected.agentSessionId !== s.agentSessionId) ||
      (expected &&
        expected.transcriptPath !== null &&
        expected.transcriptPath !== s.transcriptPath)
    ) return false;
    const pending = effort === (s.meta?.thinkingLevel ?? null) ? null : effort;
    if (pending === null) {
      this.pendingEfforts.delete(sessionId);
    } else {
      this.pendingEfforts.set(sessionId, {
        effort: pending,
        agentSessionId: s.agentSessionId,
        transcriptPath: s.transcriptPath,
        modelId: s.meta?.modelId ?? null,
        effortRevision: accepted.revision,
        acceptedAt: accepted.at,
      });
    }
    if (s.pendingEffort === pending) return true;
    const updated: Session = { ...s, pendingEffort: pending };
    this.sessions.set(sessionId, updated);
    this.emitSession(updated);
    return true;
  }

  clearObservedSessionEffort(sessionId: string): void {
    this.clearSessionEffortTracking(sessionId);
    const s = this.sessions.get(sessionId);
    if (
      !s ||
      (!s.effortBaselineReady &&
        s.pendingEffort === null &&
        (!s.meta || s.meta.thinkingLevel === null))
    ) return;
    const updated: Session = {
      ...s,
      meta: s.meta ? { ...s.meta, thinkingLevel: null } : null,
      effortBaselineReady: false,
      pendingEffort: null,
    };
    this.sessions.set(sessionId, updated);
    this.emitSession(updated);
  }

  /**
   * Optimistically apply a rename to the live card the instant the terminal rename
   * lands, rather than waiting up to a poll interval for discovery to read the new
   * name back. For a multiplexer-hosted session the display name IS the multiplexer
   * session name, so that handle's `session` field moves with it - otherwise Focus
   * and Kill (which target it BY NAME) would address the now-renamed session by its
   * old name until the next sweep. The emulator handle's `tabTitle` is kept in step
   * for the same consistency, though no action keys off it.
   *
   * Discovery converges on this exact value on its next tick (the terminal really
   * was renamed), so there's nothing to reconcile - a stale in-flight sweep that
   * started before the rename can briefly show the old name, then self-heals.
   *
   * Renaming a multiplexer session renames it for every card hosted on it:
   * `correlate` groups agents by tty, so two agents in two panes of one multiplexer
   * home are two cards sharing that handle's `session`. All of them are
   * re-pointed, or a sibling's Focus would attach by a name that no longer resolves
   * until the next sweep. A sibling named by that same backend (`nameSource`) takes
   * the new display name too - its title just IS the session name.
   *
   * A dispatched task holds its own persisted copy of the home name, and that copy
   * drives destructive teardown: `reconcileOnStartup` reads `homeName` back after
   * a restart and reclaims the worktree when the name no longer resolves. Left
   * stale, a renamed agent's tree would be force-removed out from under it, so the
   * binding moves with the rename here, persisted through `upsertTask` to reach
   * SQLite. The old name alone is too weak a key: it is unique only among LIVE
   * sessions, while `homeName` is a historical record and a multiplexer frees a dead
   * session's name for immediate reuse. So the task must also hold the worktree of
   * a session actually on this terminal home (the `cwd` join `activeTaskForCwd`
   * uses) - otherwise a long-dead task that merely recorded a since-reused name
   * would be re-pointed onto a live session and later kill it. `sessionId` can't be
   * the key: the dispatcher only sets it on the success path, so a failed-but-alive
   * task - which still holds a worktree and must still follow - has none.
   */
  renameSession(sessionId: string, name: string): void {
    const s = this.sessions.get(sessionId);
    if (!s || s.name === name) return;
    const priorMux = muxHandle(s)?.session ?? null;
    const priorHomeNames = terminalHomeNames(s);
    const priorResourceIds = terminalResourceIds(s);
    const renameHandle = (h: TerminalHandle): TerminalHandle => {
      if (h.kind === "emulator") return { ...h, tabTitle: name };
      return {
        ...h,
        session: h.session === h.sessionName ? name : h.session,
        sessionName: name,
      };
    };
    const renamedHandles = s.terminals.map(renameHandle);
    const resourceRenames = new Map(
      s.terminals.map((handle, index) => [terminalResourceId(handle), terminalResourceId(renamedHandles[index]!)])
    );
    const next: Session = {
      ...s,
      name,
      terminals: renamedHandles,
    };
    this.sessions.set(sessionId, next);
    this.emitSession(next);
    // Keep a scout's frozen episode title level with the card. Capture reads the live
    // `session.name` when the session is still there and this stored copy when it is not,
    // so letting the two drift would archive the same scout under two different titles
    // depending only on whether it was captured before or after its session was evicted.
    // Hung off the one rename path rather than off a second mechanism, which is also why
    // it is here and not in the route: `renameForTask` and the rename route both land here.
    //
    // It cannot throw - see the note on `prompt-journal.ts`. That matters here rather than
    // being belt and braces: the card has already been repainted and broadcast above, and
    // the sibling-pane rename and the task resource re-pointing below have not run yet, so
    // an exception escaping this line would leave a renamed session whose siblings and
    // bound tasks are silently stale.
    // The session's CURRENT episode, read rather than ensured: a rename must not mint an
    // episode as a side effect. Scoping to it is what stops a reused agent's next task
    // renaming the frozen title of the finished scout still waiting to be captured.
    refreshScoutPromptTitle(sessionId, sessionWorkEpisodeFor(sessionId)?.episodeId ?? null, name);

    const hostedCwds = new Set<string>();
    if (s.cwd) hostedCwds.add(s.cwd);
    if (priorMux) {
      for (const [id, other] of Array.from(this.sessions)) {
        if (id === sessionId) continue;
        const pane = muxHandle(other);
        if (!pane || pane.session !== priorMux) continue;
        if (other.cwd) hostedCwds.add(other.cwd);
        const renamed: Session = {
          ...other,
          name: other.nameSource === pane.backend ? name : other.name,
          terminals: other.terminals.map((h) =>
            h.kind === "multiplexer" && h.session === priorMux ? renameHandle(h) : h,
          ),
        };
        this.sessions.set(id, renamed);
        this.emitSession(renamed);
        // A sibling pane whose name follows the multiplexer's has just been renamed too, so
        // its frozen scout title has to move with it for the same reason the direct rename's
        // does. Guarded on the name actually changing rather than fired unconditionally: a
        // sibling that carries its own name keeps it here, and refreshing that one would
        // overwrite a scout's frozen title with a heading its card never showed.
        if (renamed.name !== other.name) {
          refreshScoutPromptTitle(id, sessionWorkEpisodeFor(id)?.episodeId ?? null, renamed.name);
        }
      }
    }

    const candidates = this.listTasks().filter((t) =>
      (Boolean(t.worktreePath) || Boolean(t.homeName)) &&
      ((t.terminalResourceId !== null && priorResourceIds.has(t.terminalResourceId)) ||
        (t.homeName !== null && priorHomeNames.has(t.homeName)))
    );
    const strong = candidates.filter((t) =>
      (t.terminalResourceId !== null && priorResourceIds.has(t.terminalResourceId)) ||
      t.sessionId === sessionId ||
      Boolean(t.worktreePath && hostedCwds.has(t.worktreePath))
    );
    const owners = strong.length > 0 ? strong : candidates.length === 1 ? candidates : [];
    for (const t of owners) {
      this.upsertTask({
        ...t,
        homeName: name,
        terminalResourceId: t.terminalResourceId
          ? resourceRenames.get(t.terminalResourceId) ?? t.terminalResourceId
          : null,
        updatedAt: Date.now(),
      });
    }
  }

  /**
   * Why a prompt this hook is announcing must not be processed, or null to let it through.
   *
   * The other half of the concluded-mission boundary, and the half that reaches a prompt
   * Mission Control never sees. `promptResourceBlockerForSession` refuses everything this
   * daemon would DELIVER; a person typing into the pane bypasses all of it, because the
   * agent's own harness takes the keystrokes and only then asks its hooks whether to go
   * ahead. This is that question, answered.
   *
   * What it can and cannot promise, stated plainly: the keystrokes have already landed and
   * nothing can un-type them. What a refusal buys is that no TURN begins - the prompt is not
   * processed, no generation opens, and the concluded run's agent does no further work.
   *
   * Scoped hard, because a wrong answer here refuses a person's prompt at their own terminal:
   * only a session that the DURABLE closure ledger says is owed a close is ever refused, and
   * that ledger exists only while a final task completion owes its agent a close. Every other session, and every other event, is none of this function's business.
   */
  promptRefusalForHook(evt: HookIngest): string | null {
    if (evt.event !== "UserPromptSubmit") return null;
    const session = this.findSessionForHook(evt, overlayKeyFromEnv(evt.env), { includeRetiredMissionTargets: true });
    if (!session) return null;
    const closing = taskSessionClosureForSession(session.id);
    if (!closing) return null;
    const task = this.tasks.get(closing.taskId);
    return `This session's task${task ? ` (${task.title})` : ""} was completed and Mission Control is closing the session, so this prompt was not run. Dispatch a new agent for follow-up work.`;
  }

  /**
   * The session this event speaks for, or undefined. Prompt refusal may include retired
   * cleanup targets; ordinary hook ingest only resolves live cards.
   *
   * The agent check is the same property the overlay's is, arriving by the other door:
   * a pane is reused, and `findSessionByEnv` resolves by pane first. A Claude hook that
   * landed on the Codex session now in that pane would rewrite its state, its activity
   * and - worst - its `agentSessionId` and `transcriptPath`, which are the keys its
   * note, queue and transcript hang off. Not folded into `findSessionByEnv` itself: its
   * cwd branch deliberately does NOT filter by agent (see the note there), and its other
   * caller is the MCP channel, which identifies itself differently.
   */
  private findSessionForHook(
    evt: HookIngest,
    key: string | null,
    options: { includeRetiredMissionTargets?: boolean; miss?: HookMiss } = {},
  ): Session | undefined {
    const s = this.findSessionByEnv(evt.env, evt.sessionId, evt.cwd, key, { ...options, agent: evt.agent });
    return s?.agent === evt.agent ? s : undefined;
  }

  /**
   * Resolve which live session a hook / MCP call belongs to, using the terminal
   * pane it captured (preferred), then its registered or linked agent session id,
   * then the agent process the hook came from (exact against a discovered root pid, and
   * the only exact key a host with no pane env offers), then a unique cwd match. Shared by hook ingest and the MCP review channel. Only prompt
   * refusal opts into retired cleanup targets, using these same identity rules.
   */
  findSessionByEnv(
    env: HookIngest["env"],
    agentSessionId?: string | null,
    cwd?: string | null,
    key: string | null = overlayKeyFromEnv(env),
    options: { includeRetiredMissionTargets?: boolean; agent?: AgentType; miss?: HookMiss } = {},
  ): Session | undefined {
    if (agentSessionId && (transferForNote(agentSessionId) || transferForSource(agentSessionId))) {
      if (options.miss) options.miss.expected = true;
      return undefined;
    }
    let candidates = new Map([...this.sessions].filter(([id]) => !transferRetiredSource(id)));
    if (options.includeRetiredMissionTargets) {
      candidates = new Map(candidates);
      // A live pane occupant wins over a retired snapshot. A card still lingering during
      // retirement counts once, so its snapshot cannot make a unique cwd ambiguous.
      for (const [id, target] of this.retiredMissionTargets) {
        if (!candidates.has(id) && !transferRetiredSource(id)) candidates.set(id, target);
      }
    }
    if (key) {
      for (const s of candidates.values()) if (sessionKey(s) === key && !transferHold(s)) return s;
    }
    if (agentSessionId) {
      const registered = candidates.get(agentSessionId);
      if (registered) return registered;
      for (const s of candidates.values())
        if (s.agentSessionId === agentSessionId) return s;
    }
    // The agent process the hook came from, found by walking up from the pid it reported.
    // Looked up only now, after the pane key and conversation id found nothing. A discovered
    // session binds when its root pid IS that process. The conversation id is not compared:
    // a reset (`/clear`) changes it while the process stays, and it is this process identity
    // that says the new id is the same card's. An origin that is not a session's root (an
    // undiscovered `claude -p` child under a discovered parent) binds nothing, and a
    // different agent's process never binds.
    const origin = env.agentPid ? originatingAgent(env.agentPid) : null;
    if (origin) {
      if (options.agent && origin.agent !== options.agent) return undefined;
      for (const s of candidates.values()) if (s.pid === origin.pid && !transferHold(s)) return s;
    } else if (env.agentPid) {
      // No agent found above the reported pid (the Pi extension's own process, a title the
      // detector does not know): the reported pid itself may still be a session's root.
      for (const s of candidates.values()) {
        if (s.pid === env.agentPid && (!options.agent || s.agent === options.agent) && !transferHold(s)) return s;
      }
    }
    if (cwd) {
      // Every candidate in that cwd, whatever it runs. The agent was pinned to
      // "claude" here, which was an accident rather than a capability: the caller is a
      // hook or an MCP call that has already identified itself, and the tie-break this
      // fallback needs is UNIQUENESS - exactly one session in the directory. Filtering by
      // agent doesn't make the match safer, it makes it wrong in the one case that
      // matters, a Claude and a Codex session sharing a worktree: the filter hides the
      // ambiguity and binds the caller to the Claude card with full confidence.
      //
      // A session discovery hid (outside sessions off) counts toward that uniqueness too.
      // It has no card but still runs hooks, and it would otherwise be bound to the one
      // visible card that shares its directory. With the setting on, nothing is hidden.
      const matches = [...candidates.values()].filter((s) => s.cwd === cwd && !transferHold(s));
      if (this.hiddenCwds.has(cwd)) {
        // A visible session sharing the directory with a hidden one may be the caller: that
        // hook failed to bind and is as ambiguous as any shared cwd, so it must still warn.
        if (options.miss) options.miss.reason = matches.length > 0 ? "ambiguous_cwd" : "hidden_by_admission";
        return undefined;
      }
      // Uniqueness is judged over every card in the directory, exactly as before: a PID-less
      // card (an SDK session) beside a terminal parent is still two cards, and the caller
      // cannot be told apart from either. Only then is the one match vetoed when its root pid
      // is known and is NOT the originating agent, so a parent sharing the cwd cannot be
      // mistaken for its own undiscovered child.
      const only = matches.length === 1 ? matches[0]! : undefined;
      if (only && !(origin && only.pid > 0 && only.pid !== origin.pid)) return only;
      if (matches.length > 1 && options.miss) options.miss.reason = "ambiguous_cwd";
    }
    return undefined;
  }

  private startWorkEpisode(
    sessionId: string,
    agentSessionId: string | null,
    branch: string | null,
    startedAt: number,
    invalidateOwnership = true,
    awaitingAgentRebind = false,
    rebindFromTranscriptPath: string | null = null,
    promptedAt: number | null = null,
    dependencyRebind: "none" | "all" | "session-prless" = "none",
  ): SessionWorkEpisode | null {
    const previous = sessionWorkEpisodeFor(sessionId);
    // Once Engineer handed off an exact provider run, the task belongs to the commission,
    // not to one Agent SDK conversation identity. The retained Engineer stays interactive,
    // so a restart or clear can legitimately rotate its native id without cancelling the
    // task that the later provider worker must join. Explicit post-handoff cancellation marks
    // the task terminal before any cleanup await and therefore does not enter this exception;
    // the successful Engineer commission itself remains immutable history.
    const retainedPipelineTask = invalidateOwnership
      ? this.retainedPipelineTaskForEpisodeRotation(sessionId)
      : null;
    const shouldInvalidateOwnership = invalidateOwnership && retainedPipelineTask === null;
    if (!agentSessionId) {
      let invalidatedTaskIds: string[] = [];
      if (shouldInvalidateOwnership) {
        invalidatedTaskIds = deleteSessionWorkEpisodeWithOwnership(sessionId, startedAt);
      } else {
        deleteSessionWorkEpisode(sessionId);
      }
      this.prObservations.delete(sessionId);
      this.publishEpisodeTaskChanges([], invalidatedTaskIds, sessionId, startedAt);
      this.cleanupDependencyProvenance();
      return null;
    }
    const episode: SessionWorkEpisode = {
      episodeId: randomUUID(),
      sessionId,
      agentSessionId,
      branch,
      prUrl: null,
      prHeadSha: null,
      mergedAt: null,
      promptedAt,
      awaitingAgentRebind,
      rebindFromTranscriptPath: awaitingAgentRebind ? rebindFromTranscriptPath : null,
      startedAt,
      updatedAt: startedAt,
    };
    const rebinds =
      previous !== null &&
      (dependencyRebind === "all" ||
        (dependencyRebind === "session-prless" && previous.prUrl === null))
        ? this.pendingDependencyRebinds(
            previous,
            episode,
            startedAt,
            dependencyRebind === "all" ? "all" : "none",
          )
        : [];
    const invalidatedTaskIds = replaceSessionWorkEpisodeWithDependencies(
      episode,
      rebinds.map(this.taskDependencyRewrite),
      shouldInvalidateOwnership ? sessionId : null,
    );
    if (retainedPipelineTask) {
      this.bindTaskToWorkEpisode(retainedPipelineTask.id, sessionId, episode, startedAt);
    }
    this.prObservations.delete(sessionId);
    this.publishEpisodeTaskChanges(rebinds, invalidatedTaskIds, sessionId, startedAt);
    if (previous?.episodeId !== episode.episodeId) this.cleanupDependencyProvenance();
    return episode;
  }

  /** The commissioned task whose exact handoff survives its retained host rotating identity. */
  private retainedPipelineTaskForEpisodeRotation(sessionId: string): Task | null {
    const taskId = dbTaskIdForSession(sessionId);
    const task = taskId ? this.tasks.get(taskId) : null;
    if (
      !task ||
      task.kind !== "pipeline" ||
      !isActiveTask(task.status) ||
      !task.pipelineCommissionId ||
      !task.pipelineRun
    ) {
      return null;
    }
    const commission = this.pipelineCommission(task.pipelineCommissionId);
    return commission?.linkedRun && commission.lifecycle !== "cancelled" ? task : null;
  }

  private cleanupDependencyProvenance(): void {
    const legacyTaskIds = new Set<string>();
    const completedSources = new Set([...this.completedDependencySources().map((task) => task.id), ...managedTasksAwaitingPrMerge()]);
    const episodeKeys = new Set<string>();
    for (const task of this.tasks.values()) {
      for (const dependency of task.dependencies) {
        if (dependency.satisfiedAt !== null || !isWorkDependency(dependency)) continue;
        if (dependency.type === "task") {
          if (dependency.episodeId === null) legacyTaskIds.add(dependency.taskId);
          else if (dependency.sessionId !== null) {
            episodeKeys.add(`${dependency.sessionId}\0${dependency.episodeId}`);
          }
        } else if (dependency.episodeId !== null) {
          episodeKeys.add(`${dependency.sessionId}\0${dependency.episodeId}`);
        }
      }
    }
    for (const binding of historicalTaskWorkEpisodeBindings()) {
      // A historical binding survives for two independent reasons, and the completion one
      // is the newer: a rolled-past episode's pull request is what `mergedPrFor` reads to
      // complete the task, and - once a merge can be observed by URL rather than only
      // through a live session - what the poller is still WATCHING before that. Both are
      // `preservesCompletionEvidence`. Legacy edges and unresolved edges to completed
      // sources also retain PR-carrying bindings, including sources pruned from memory.
      // An unresolved edge additionally retains its branch-only episode before completion,
      // so rollover cannot erase the only way to discover that episode's later PR.
      const owner = this.tasks.get(binding.taskId) ??
        (completedSources.has(binding.taskId) ? getDurableTask(binding.taskId) : undefined);
      const mergeEvidence =
        binding.prUrl !== null &&
        preservesCompletionEvidence(owner, binding.mergedAt !== null);
      const dependencyEvidence =
        ((legacyTaskIds.has(binding.taskId) || completedSources.has(binding.taskId)) && binding.prUrl !== null) ||
        (binding.branch !== null && this.unresolvedDependencyReferences(binding));
      if (!mergeEvidence && !dependencyEvidence) {
        deleteHistoricalTaskWorkEpisodeBinding(binding.taskId, binding.episodeId);
        continue;
      }
      episodeKeys.add(`${binding.sessionId}\0${binding.episodeId}`);
    }
    for (const identity of workEpisodePromptIdentities()) {
      const current = sessionWorkEpisodeFor(identity.sessionId);
      if (current?.episodeId === identity.episodeId) continue;
      if (episodeKeys.has(`${identity.sessionId}\0${identity.episodeId}`)) continue;
      deleteWorkEpisodePrompts(identity.sessionId, identity.episodeId);
    }
  }

  private hydrateTaskDependencyProvenance(): void {
    const historical = new Map<string, TaskWorkEpisodeBinding[]>();
    for (const binding of historicalTaskWorkEpisodeBindings()) {
      const list = historical.get(binding.taskId) ?? [];
      list.push(binding);
      historical.set(binding.taskId, list);
    }
    for (const task of Array.from(this.tasks.values())) {
      let changed = false;
      const dependencies = task.dependencies.map((dependency) => {
        if (dependency.type === "plan") return dependency;
        if (
          dependency.type !== "task" ||
          dependency.satisfiedAt !== null ||
          dependency.episodeId !== null
        ) {
          return dependency;
        }
        const active = taskWorkEpisodeForTask(dependency.taskId);
        const binding = active ?? historical.get(dependency.taskId)?.[0] ?? null;
        if (!binding) return dependency;
        changed = true;
        return {
          ...dependency,
          sessionId: binding.sessionId,
          episodeId: binding.episodeId,
          agentSessionId: binding.agentSessionId,
          branch: binding.branch,
          prUrl: binding.prUrl,
        };
      });
      if (changed) this.upsertTask({ ...task, dependencies }, true);
    }
  }

  private bindPendingTaskDependencies(
    taskId: string,
    episode: Pick<
      SessionWorkEpisode,
      "sessionId" | "episodeId" | "agentSessionId" | "branch" | "prUrl"
    >,
    at: number,
  ): void {
    for (const task of Array.from(this.tasks.values())) {
      let changed = false;
      const dependencies = task.dependencies.map((dependency) => {
        if (dependency.type === "plan") return dependency;
        if (
          dependency.type !== "task" ||
          dependency.taskId !== taskId ||
          dependency.satisfiedAt !== null ||
          (dependency.episodeId !== null &&
            (dependency.sessionId !== episode.sessionId ||
              dependency.episodeId !== episode.episodeId ||
              dependency.agentSessionId !== episode.agentSessionId))
        ) {
          return dependency;
        }
        changed = true;
        return {
          ...dependency,
          sessionId: episode.sessionId,
          episodeId: episode.episodeId,
          agentSessionId: episode.agentSessionId,
          branch: episode.branch,
          prUrl: episode.prUrl,
        };
      });
      if (changed) this.upsertTask({ ...task, dependencies, updatedAt: at }, true);
    }
  }

  private pendingDependencyRebinds(
    previous: Pick<
      SessionWorkEpisode,
      "sessionId" | "episodeId" | "agentSessionId" | "branch" | "prUrl"
    >,
    next: SessionWorkEpisode,
    at: number,
    taskRebind: "all" | "bound" | "none" = "bound",
  ): Task[] {
    const rebinds: Task[] = [];
    const boundTaskMatches = new Map<string, boolean>();
    for (const task of Array.from(this.tasks.values())) {
      let changed = false;
      const dependencies = task.dependencies.map((dependency) => {
        if (dependency.type === "plan") return dependency;
        if (
          dependency.satisfiedAt !== null ||
          !isWorkDependency(dependency) ||
          dependency.sessionId !== previous.sessionId ||
          dependency.episodeId !== previous.episodeId ||
          dependency.agentSessionId !== previous.agentSessionId ||
          dependency.branch !== previous.branch ||
          dependency.prUrl !== previous.prUrl
        ) {
          return dependency;
        }
        if (dependency.type === "task") {
          if (taskRebind === "none") return dependency;
          if (taskRebind === "bound") {
            let matches = boundTaskMatches.get(dependency.taskId);
            if (matches === undefined) {
              matches = this.taskDependencyOwnsEpisode(dependency.taskId, previous);
              boundTaskMatches.set(dependency.taskId, matches);
            }
            if (!matches) return dependency;
          }
        }
        changed = true;
        return {
          ...dependency,
          sessionId: next.sessionId,
          episodeId: next.episodeId,
          agentSessionId: next.agentSessionId,
          branch: next.branch,
          prUrl: next.prUrl,
        };
      });
      if (changed) rebinds.push({ ...task, dependencies, updatedAt: at });
    }
    return rebinds;
  }

  private taskDependencyOwnsEpisode(
    taskId: string,
    episode: Pick<
      SessionWorkEpisode,
      "sessionId" | "episodeId" | "agentSessionId" | "branch" | "prUrl"
    >,
  ): boolean {
    const binding = taskWorkEpisodeForTask(taskId);
    return Boolean(
      binding &&
      binding.sessionId === episode.sessionId &&
      binding.episodeId === episode.episodeId &&
      binding.agentSessionId === episode.agentSessionId &&
      binding.branch === episode.branch &&
      binding.prUrl === episode.prUrl,
    );
  }

  private readonly taskDependencyRewrite = (task: Task): TaskDependencyRewrite => ({
    taskId: task.id,
    dependencies: task.dependencies,
    updatedAt: task.updatedAt,
  });

  private publishEpisodeTaskChanges(
    rebinds: Task[],
    invalidatedTaskIds: string[],
    sessionId: string,
    at: number,
  ): void {
    const updates = new Map(rebinds.map((task) => [task.id, task]));
    for (const taskId of invalidatedTaskIds) {
      const task = updates.get(taskId) ?? this.tasks.get(taskId);
      if (task?.sessionId === sessionId) {
        const active = isActiveTask(task.status);
        updates.set(taskId, {
          ...task,
          sessionId: null,
          status: active ? "cancelled" : task.status,
          completedAt: active ? task.completedAt ?? at : task.completedAt,
          updatedAt: Math.max(task.updatedAt, at),
        });
      }
    }
    for (const task of updates.values()) {
      const previous = this.tasks.get(task.id);
      this.tasks.set(task.id, task);
      this.emitEvent({ type: "task_upsert", task });
      this.syncSessionsForWorktree(task.worktreePath);
      if (task.sessionId) this.resyncSessionTask(task.sessionId);
      // A task this episode change cancelled ends the wait declared for it, as a terminal
      // write through `upsertTask` does: a reset that cancels the task leaves nothing to wait for.
      if (isTerminalTask(task.status) && previous && !isTerminalTask(previous.status)) {
        this.clearAwaitingsForTask(task, previous, at);
        this.releaseRetroStarts(task.id);
      }
    }
    this.resyncSessionTask(sessionId);
  }

  private rebindPendingDependencies(
    previous: Pick<
      SessionWorkEpisode,
      "sessionId" | "episodeId" | "agentSessionId" | "branch" | "prUrl"
    >,
    next: SessionWorkEpisode,
    at: number,
  ): void {
    for (const task of this.pendingDependencyRebinds(previous, next, at, "bound")) {
      this.upsertTask(task, true);
    }
  }

  private reconcileTaskDependencyEpisodes(
    episode: Pick<SessionWorkEpisode, "sessionId" | "episodeId" | "agentSessionId">,
    branch: string | null,
    prUrl: string,
    at: number,
  ): void {
    for (const task of Array.from(this.tasks.values())) {
      let changed = false;
      const dependencies = task.dependencies.map((dependency) => {
        if (dependency.type === "plan") return dependency;
        if (
          dependency.type !== "task" ||
          dependency.satisfiedAt !== null ||
          dependency.sessionId !== episode.sessionId ||
          dependency.episodeId !== episode.episodeId ||
          dependency.agentSessionId !== episode.agentSessionId ||
          (dependency.prUrl !== null && dependency.prUrl !== prUrl)
        ) {
          return dependency;
        }
        if (dependency.branch === branch && dependency.prUrl === prUrl) return dependency;
        changed = true;
        return { ...dependency, branch, prUrl };
      });
      if (changed) this.upsertTask({ ...task, dependencies, updatedAt: at }, true);
    }
  }

  private dropTaskDependencyProvenance(taskId: string, at: number): void {
    for (const task of Array.from(this.tasks.values())) {
      let changed = false;
      const dependencies = task.dependencies.map((dependency) => {
        if (dependency.type === "plan") return dependency;
        if (
          dependency.type !== "task" ||
          dependency.taskId !== taskId ||
          dependency.satisfiedAt !== null ||
          dependency.episodeId === null
        ) {
          return dependency;
        }
        changed = true;
        return {
          ...dependency,
          sessionId: null,
          episodeId: null,
          agentSessionId: null,
          branch: null,
          prUrl: null,
        };
      });
      if (changed) this.upsertTask({ ...task, dependencies, updatedAt: at }, true);
    }
  }

  private rolloverWorkEpisode(
    previous: SessionWorkEpisode,
    startedAt: number,
    session = this.sessions.get(previous.sessionId),
  ): SessionWorkEpisode | null {
    if (
      session?.agentSessionId !== null &&
      session?.agentSessionId !== undefined &&
      session.agentSessionId !== previous.agentSessionId
    ) {
      return null;
    }
    const taskId = dbTaskIdForSession(previous.sessionId);
    const next = this.startWorkEpisode(
      previous.sessionId,
      session?.agentSessionId ?? previous.agentSessionId,
      session?.gitBranch ?? previous.branch,
      startedAt,
      false,
      false,
      null,
      startedAt,
      "all",
    );
    if (!next) return null;
    if (taskId) this.bindTaskToWorkEpisode(taskId, previous.sessionId, next, startedAt);
    return next;
  }

  private reconcileWorkEpisodeMerge(
    target: Pick<
      SessionWorkEpisode,
      "sessionId" | "episodeId" | "agentSessionId" | "branch" | "prUrl"
    > & { prUrl: string },
    mergedAt: number,
    taskIds = new Set<string>(),
    mergeCommitSha: string | null = null,
  ): boolean {
    const current = sessionWorkEpisodeFor(target.sessionId);
    const isCurrent = Boolean(
      current &&
        current.episodeId === target.episodeId &&
        current.agentSessionId === target.agentSessionId &&
        current.branch === target.branch &&
        current.prUrl === target.prUrl,
    );
    const latestPromptAt =
      isCurrent && typeof current?.promptedAt === "number" && current.promptedAt > mergedAt
        ? current.promptedAt
        : null;
    const promptAt = firstWorkEpisodePromptAfter(target.sessionId, target.episodeId, mergedAt);
    const dependencyBoundaryAt = promptAt ?? (latestPromptAt !== null ? mergedAt : null);
    const binding = taskWorkEpisodeForSession(target.sessionId);
    const activeTaskId =
      binding &&
      binding.episodeId === target.episodeId &&
      binding.agentSessionId === target.agentSessionId &&
      binding.branch === target.branch &&
      binding.prUrl === target.prUrl
        ? binding.taskId
        : null;
    if (activeTaskId !== null) taskIds.add(activeTaskId);

    for (const task of Array.from(this.tasks.values())) {
      let changed = false;
      const dependencies = task.dependencies.map((dependency) => {
        if (dependency.type === "plan") return dependency;
        if (dependency.satisfiedAt !== null) return dependency;
        const matchesSession =
          dependency.type === "session" &&
          dependency.sessionId === target.sessionId &&
          dependency.episodeId === target.episodeId &&
          dependency.agentSessionId === target.agentSessionId &&
          dependency.branch === target.branch &&
          dependency.prUrl === target.prUrl;
        const matchesTask =
          dependency.type === "task" &&
          ((dependency.sessionId === target.sessionId &&
            dependency.episodeId === target.episodeId &&
            dependency.agentSessionId === target.agentSessionId &&
            dependency.branch === target.branch &&
            dependency.prUrl === target.prUrl) ||
            (dependency.episodeId === null && taskIds.has(dependency.taskId)));
        if (!matchesSession && !matchesTask) return dependency;
        // A done task may still owe a multi-repo quorum. TaskManager repairs its edges
        // from that quorum; observing only the primary here must not release them early.
        if (dependency.type === "task") {
          const source = this.tasks.get(dependency.taskId) ?? getDurableTask(dependency.taskId);
          if (source?.status === "done" || (source && source.extraRepos.length && episodeForTask(source))) return dependency;
          // Its session also opened stacked pull requests that have not landed, or the stack's
          // base is disputed with another task: part of the source's work is still open or
          // owes an operator's decision, so its dependents wait for the task's own completion.
          if (stackHoldsTaskCompletion(dependency.taskId)) return dependency;
        }
        if (
          dependencyBoundaryAt !== null &&
          (dependency.selectedAt === null || dependency.selectedAt >= dependencyBoundaryAt)
        ) {
          return dependency;
        }
        changed = true;
        return { ...dependency, satisfiedAt: mergedAt };
      });
      if (changed) {
        this.upsertTask(
          { ...task, dependencies, updatedAt: Math.max(task.updatedAt, mergedAt) },
          true,
        );
      }
    }

    markWorkEpisodeMerged(target.sessionId, target.episodeId, target.prUrl, mergedAt, mergeCommitSha);
    const rolloverAt = promptAt ?? latestPromptAt;
    let rolledOver = false;
    if (rolloverAt !== null && current && isCurrent) {
      rolledOver = this.rolloverWorkEpisode(current, rolloverAt) !== null;
    } else if (
      promptAt !== null &&
      current &&
      current.episodeId !== target.episodeId
    ) {
      this.rebindPendingDependencies(target, current, current.startedAt);
    }
    // The work this task was dispatched for has landed. Announced rather than acted on
    // here: the Registry is the store, and settling a task (and possibly ending its
    // session) is `TaskManager`'s to decide - the same split `session_remove` makes.
    //
    // `rolledOver` is only the ROLLOVER WE CAN SEE FROM HERE - one already recorded when
    // the merge was observed. The prompt that continues a task usually arrives after
    // this, so the listener re-checks `episodeId` against the session's current one
    // before acting. See `TaskManager.settleMergedTask`.
    if (activeTaskId !== null && !rolledOver) {
      this.emit("task_pr_merged", {
        taskId: activeTaskId,
        sessionId: target.sessionId,
        episodeId: target.episodeId,
        url: target.prUrl,
        mergedAt,
      } satisfies TaskPrMerged);
    }
    return rolledOver;
  }

  private resolvePendingWorkEpisode(
    episode: SessionWorkEpisode,
    agentSessionId: string,
    now: number,
  ): SessionWorkEpisode | null {
    if (!episode.awaitingAgentRebind) return episode;
    const retainedPipelineTask = this.retainedPipelineTaskForEpisodeRotation(episode.sessionId);
    const next = {
      ...episode,
      agentSessionId,
      awaitingAgentRebind: false,
      rebindFromTranscriptPath: null,
      updatedAt: now,
    };
    const rebinds = this.pendingDependencyRebinds(episode, next, now, "bound");
    let invalidatedTaskIds: string[];
    if (episode.agentSessionId !== agentSessionId) {
      const result = rebindPendingSessionWorkEpisodeWithDependencies(
        episode.sessionId,
        episode.episodeId,
        agentSessionId,
        now,
        rebinds.map(this.taskDependencyRewrite),
        retainedPipelineTask ? null : episode.sessionId,
      );
      if (!result.rebound) {
        return null;
      }
      invalidatedTaskIds = result.invalidatedTaskIds;
    } else {
      invalidatedTaskIds = replaceSessionWorkEpisodeWithDependencies(
        next,
        rebinds.map(this.taskDependencyRewrite),
        retainedPipelineTask ? null : episode.sessionId,
      );
    }
    if (retainedPipelineTask) {
      this.bindTaskToWorkEpisode(
        retainedPipelineTask.id,
        episode.sessionId,
        next,
        now,
      );
    }
    this.publishEpisodeTaskChanges(rebinds, invalidatedTaskIds, episode.sessionId, now);
    this.cleanupDependencyProvenance();
    return next;
  }

  private ensureWorkEpisode(
    session: Session,
    now = Date.now(),
    evidence:
      // `driver_identity` is `hook_identity`'s counterpart for a session whose harness
      // reports through a handle rather than a hook script: the AGENT announced who it is,
      // which is what the ownership rules below weigh (see `agentAnnouncedNewIdentity`).
      // Kept distinct from `hook_identity` rather than borrowed, because the vocabularies
      // are, and a driver event read as a hook event is the kind of thing that only shows
      // up once the two stop meaning the same thing.
      | { kind: "none" | "hook_identity" | "driver_identity" | "hook_work" | "new_work" }
      | {
          // `driver_clear` is `clear_start`'s counterpart on the driver channel: the agent
          // announced a new identity BECAUSE we asked it to wipe its context. It is grouped
          // with the two identity-carrying kinds rather than with `driver_identity` because
          // that is what it is - a rotation we caused, whose new id and transcript path are
          // both known - and that grouping is exactly what lets a pre-armed reset resolve
          // against it instead of timing out and stranding the episode on a dead key.
          kind: "clear_start" | "driver_clear" | "passive_identity";
          agentSessionId: string;
          transcriptPath: string | null;
        } = { kind: "none" },
  ): SessionWorkEpisode | null {
    if (!session.agentSessionId) return null;
    let existing = sessionWorkEpisodeFor(session.id);
    if (!existing) {
      if (awaitingReceiptAdoption(session.id)) return null;
      // Leave the successor unbound until the coordinator verifies the launch and
      // moves the original episode, including its PR observations and checkout grants.
      const transfer = session.runtime === "terminal" ? transferForNote(session.agentSessionId) : null;
      if (transfer && transfer.sourceSessionId !== session.id && managedTransferSource(transfer)
          && transferScopeMatches(transfer.facts, session)) return null;
      const episode = this.startWorkEpisode(
        session.id,
        session.agentSessionId,
        session.gitBranch,
        session.startedAt ?? now,
        false,
        false,
        null,
        evidence.kind === "new_work" ? now : null,
      );
      if (episode) this.bindActiveSessionTaskToEpisode(session.id, episode, now);
      return episode;
    }
    if (existing.agentSessionId !== session.agentSessionId) {
      const identityEvidence =
        evidence.kind === "clear_start" ||
        evidence.kind === "driver_clear" ||
        evidence.kind === "passive_identity"
          ? evidence
          : null;
      const clearEvidence =
        identityEvidence?.kind === "clear_start" || identityEvidence?.kind === "driver_clear";
      // What the transcript path is doing here is CORROBORATION: a hook can report the same
      // identity twice, so "the file it names is a different one" is what separates a genuine
      // rotation from a re-read of the session we were already on.
      //
      // A DRIVER clear needs a weaker form of it, and the difference is not a relaxation - it
      // is what the two channels can actually know. A hook fires after the harness has opened
      // the new session file, so its path is always there to compare. A driver reports the new
      // identity the instant the harness mints it, and the file is written lazily: measured
      // against Claude 2.1.220, the `bound` that follows a `/clear` carries `transcriptPath:
      // null` roughly every time, because `claudeSdkTranscriptPath` returns null for a file
      // that is not on disk YET rather than inventing a path that might never exist. Demanding
      // a non-null path there fails every embedded reset - `workIdentityReady: false` on a
      // reset that worked - and strands the episode, and with it the task's ownership of its
      // branch, on the identity the clear just destroyed.
      //
      // Nothing is being taken on trust to buy that. A `driver_clear` is latched by the
      // `clearContext()` WE issued and spent by the first rotation after it, and the id is
      // already proven different two lines below. So the path can only ever confirm what is
      // established; when the harness does report one it must still not be the old file.
      const pathReplaced = existing.rebindFromTranscriptPath === null
        ? clearEvidence || identityEvidence?.transcriptPath !== null
        : identityEvidence?.kind === "driver_clear"
          ? identityEvidence.transcriptPath !== existing.rebindFromTranscriptPath
          : identityEvidence?.transcriptPath !== null &&
            identityEvidence?.transcriptPath !== existing.rebindFromTranscriptPath;
      const canResolvePending = Boolean(
        existing.awaitingAgentRebind &&
        identityEvidence &&
        identityEvidence.agentSessionId === session.agentSessionId &&
        now >= existing.startedAt &&
        pathReplaced
      );
      if (canResolvePending) {
        const rebound = this.resolvePendingWorkEpisode(existing, session.agentSessionId, now);
        if (rebound) existing = rebound;
      } else if (existing.awaitingAgentRebind && evidence.kind === "none") {
        return existing;
      } else {
        // A session id is `proc:tty:pid:start`, so reaching here means the SAME live
        // process reported a different agent session id - our own read of a running
        // agent changed, not the agent. Dropping task ownership on that reading cancels
        // a task whose agent never stopped working, and the same write clears
        // `sessionId`, so nothing can reconcile the task back to the session still
        // sitting in its worktree: the agent ends up unable to be prompted at all, with
        // no cleanup that does not kill it.
        //
        // Giving up the task follows the AGENT saying it is someone new - a hook it
        // emitted - or an episode already awaiting a reset it cannot prove, where the
        // reset was asked for and an unproven identity must not inherit what it was
        // giving up.
        //
        // `none` and `passive_identity` are neither: they are our own passive read of a
        // process that never stopped working (for Codex, whichever rollout it had open
        // when we looked). Dropping ownership on our own re-read cancels a task whose
        // agent is mid-work, and the same write clears `sessionId`, so nothing can
        // reconcile the task back to the session still sitting in its worktree - the
        // agent ends up unpromptable, with no cleanup that does not kill it.
        const agentAnnouncedNewIdentity =
          evidence.kind !== "none" && evidence.kind !== "passive_identity";
        return this.startWorkEpisode(
          session.id,
          session.agentSessionId,
          session.gitBranch,
          now,
          agentAnnouncedNewIdentity || existing.awaitingAgentRebind,
          false,
          null,
          evidence.kind === "new_work" ? now : null,
        );
      }
    }
    if (
      existing.awaitingAgentRebind &&
      (evidence.kind === "hook_work" || evidence.kind === "new_work") &&
      now >= existing.startedAt
    ) {
      const resumed = this.resolvePendingWorkEpisode(existing, existing.agentSessionId, now);
      if (resumed) existing = resumed;
    }
    if (
      evidence.kind === "new_work" &&
      existing.mergedAt !== null &&
      now >= existing.mergedAt
    ) {
      return this.rolloverWorkEpisode(existing, now, session);
    }
    if (evidence.kind === "new_work" && now >= existing.startedAt) {
      if (recordWorkEpisodePrompt(session.id, existing.episodeId, now)) {
        existing = {
          ...existing,
          promptedAt: Math.max(existing.promptedAt ?? 0, now),
          updatedAt: Math.max(existing.updatedAt, now),
        };
      }
    }
    const taskId = existing.branch !== session.gitBranch ? dbTaskIdForSession(session.id) : null;
    // Nothing has been published from here yet, so the first other branch is this work's own.
    const unsettled =
      existing.branch === null ||
      DEFAULT_WORK_BRANCHES.has(existing.branch) ||
      this.onUnusedStartingBranch(existing, taskId);
    const branchChanged =
      !unsettled &&
      session.gitBranch !== null &&
      existing.branch !== session.gitBranch;
    if (branchChanged) {
      // Leaving a stacked pull request that merged into its parent's branch is the recovery
      // starting, not the session walking away from its task: the recovery prompt asks for a
      // new branch cut from the default branch, because both merged branches must stay as they
      // are. So the task moves to a new episode with the session, as after an ordinary merge,
      // and the recovery pull request opened there is the one whose merge completes it.
      if (this.recoveringStrayMerge(existing)) {
        const next = this.rolloverWorkEpisode(existing, now, session);
        if (next) return next;
      }
      // A session in the middle of shipping a stack moves between its own branches: it opens
      // PR A, checks out a new branch for B, comes back to rebase. Ending its claim on the task
      // there would cancel the task and orphan every pull request it already opened (#1955),
      // so while it is continuing that stack the episode, and with it the task, stays.
      if (this.keepsStackedWorkAcrossBranches(existing, session)) return existing;
      // Going back to the branch its task started on is not leaving the task.
      if (taskId && isTaskStartingBranch(session.gitBranch, taskId)) return existing;
      return this.startWorkEpisode(
        session.id,
        session.agentSessionId,
        session.gitBranch,
        now,
        true,
        false,
        null,
        evidence.kind === "new_work" ? now : null,
      );
    }
    if (
      session.gitBranch !== null &&
      existing.branch !== session.gitBranch &&
      session.lastSeen >= existing.startedAt &&
      unsettled
    ) {
      const next = { ...existing, branch: session.gitBranch, updatedAt: now };
      replaceSessionWorkEpisode(next);
      syncTaskWorkEpisodeBranch(session.id, existing.episodeId, existing.branch, session.gitBranch, now);
      this.bindActiveSessionTaskToEpisode(session.id, next, now);
      return next;
    }
    this.bindActiveSessionTaskToEpisode(session.id, existing, now);
    return existing;
  }

  /**
   * Whether an episode still sits on the branch its task started on with no pull request opened
   * from it. Mission Control chose that name, not the agent, so it says where the work began and
   * nothing about whose work it is: moving off it is the agent naming its branch, exactly as
   * leaving a detached checkout or the default branch is.
   */
  private onUnusedStartingBranch(episode: SessionWorkEpisode, taskId: string | null): boolean {
    return taskId !== null && episode.prUrl === null && isTaskStartingBranch(episode.branch, taskId)
      && openStackCreationsForEpisode(episode.episodeId, taskId, null).length === 0;
  }

  /** Whether a session is detached or still on the branch its task started on, so its branch need not name its PR's. */
  private onNoBranchOfItsOwn(s: Session): boolean {
    return s.gitBranch === null || (!!s.task && isTaskStartingBranch(s.gitBranch, s.task.id));
  }

  /** The session's branch once its work has settled on one, or null while the agent may yet pick it. */
  private settledBranch(s: Session): string | null {
    return s.prUrl === null && s.task && isTaskStartingBranch(s.gitBranch, s.task.id) ? null : s.gitBranch;
  }

  /**
   * Bind a task whose `session_id` names `sessionId` to `episode` when no binding exists yet, or
   * when an active task still carries an earlier session's binding (for example after retry or
   * re-dispatch whose new session emitted its native identity after launch binding ran).
   */
  private bindActiveSessionTaskToEpisode(
    sessionId: string,
    episode: SessionWorkEpisode,
    now: number,
  ): void {
    const taskId = dbTaskIdForSession(sessionId);
    if (!taskId) return;
    const existingBinding = taskWorkEpisodeForTask(taskId);
    if (!existingBinding) {
      this.bindTaskToWorkEpisode(taskId, sessionId, episode, now);
      return;
    }
    if (existingBinding.sessionId !== sessionId) {
      const owner = this.tasks.get(taskId) ?? getDurableTask(taskId);
      if (owner && isActiveTask(owner.status)) {
        this.bindTaskToWorkEpisode(taskId, sessionId, episode, now);
      }
    }
  }

  /**
   * Stacked pull requests the PR poller confirmed merged off the default branch (lowercased
   * URLs). A merged pull request's base never changes, so an entry never goes stale; it is lost
   * on restart, by which time the Inspector's own observation says the same.
   */
  private readonly strayStackedMerges = new Set<string>();

  /** The poller confirmed this stacked pull request merged somewhere other than the default branch. */
  noteStrayStackedMerge(url: string): void {
    this.strayStackedMerges.add(url.toLowerCase());
  }

  /**
   * Whether an episode's pull request is a stacked child that merged into its parent's branch
   * rather than the default branch. The poller never recorded that merge, so the episode still
   * reads unmerged: the poller's stray verdict, or the Inspector's lifecycle observation, is
   * what says it happened.
   */
  private recoveringStrayMerge(episode: SessionWorkEpisode): boolean {
    if (!episode.prUrl || episode.mergedAt !== null) return false;
    // The poller's own verdict, so a session that starts its recovery before the next Inspector
    // tick has recorded the merge still keeps its task.
    if (this.strayStackedMerges.has(episode.prUrl.toLowerCase())) return true;
    const parsed = parsePrUrl(episode.prUrl);
    const observation = parsed ? getInspectorPrRow(parsed.key)?.stack?.observation : null;
    return Boolean(observation && stackBrokenReason(observation) === "merged-into-parent");
  }

  resetWorkEpisode(
    sessionId: string,
    options: {
      awaitingAgentRebind?: boolean;
      previousAgentSessionId?: string | null;
      at?: number;
    } = {},
  ): SessionWorkEpisode | null {
    const session = this.sessions.get(sessionId);
    // A driver can publish its cleared identity before clearContext returns. That
    // rotation already cancelled the previous task; replaying the earlier clear-issued
    // timestamp here would put the replacement episode before its own cancellation and
    // incorrectly block every subsequent prompt as reuse of cancelled resources.
    const at = Math.max(options.at ?? Date.now(), sessionWorkEpisodeFor(sessionId)?.startedAt ?? 0);
    const awaitingAgentRebind = Boolean(
      options.awaitingAgentRebind &&
      session?.agentSessionId === options.previousAgentSessionId
    );
    return this.startWorkEpisode(
      sessionId,
      session?.agentSessionId ?? null,
      null,
      at,
      true,
      awaitingAgentRebind,
      session?.transcriptPath ?? null,
      null,
      "session-prless",
    );
  }

  workEpisodeForSession(sessionId: string): SessionWorkEpisode | null {
    const session = this.sessions.get(sessionId);
    return session ? this.ensureWorkEpisode(session) : sessionWorkEpisodeFor(sessionId);
  }

  recordedWorkEpisodeForSession(sessionId: string): SessionWorkEpisode | null {
    return sessionWorkEpisodeFor(sessionId);
  }

  workEpisodeForTask(taskId: string): TaskWorkEpisodeBinding | null {
    return taskWorkEpisodeForTask(taskId);
  }

  waitForWorkEpisodeReady(
    sessionId: string,
    episodeId: string,
    timeoutMs: number,
  ): Promise<boolean> {
    const current = sessionWorkEpisodeFor(sessionId);
    if (current?.episodeId !== episodeId) return Promise.resolve(false);
    if (!current.awaitingAgentRebind) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const timer = unref(setTimeout(() => {
        unsub();
        resolve(false);
      }, timeoutMs));
      const unsub = this.subscribe((event) => {
        if (event.type !== "session_upsert" || event.session.id !== sessionId) return;
        const episode = sessionWorkEpisodeFor(sessionId);
        if (episode?.episodeId === episodeId && episode.awaitingAgentRebind) return;
        clearTimeout(timer);
        unsub();
        resolve(episode?.episodeId === episodeId);
      });
    });
  }

  /** Verify once, then persist and publish the task's matching launch binding together. */
  async adoptTerminalLaunch(
    taskId: string | null,
    home: SpawnedHome,
    observed: Session,
  ): Promise<{ session: Session; newlyBound: boolean } | null> {
    if (!await verifiesEmulatorLaunch(home, observed)) return null;
    let newlyBound = false;
    if (taskId) {
      // Verification can await a process inventory. A settled, rebound or replaced launch
      // must not inherit the proof of the launch that was observed before that wait.
      const task = this.getTask(taskId);
      if (!task || (task.status !== "running" && task.status !== "dispatching") ||
          (task.sessionId !== null && task.sessionId !== observed.id) ||
          task.terminalResourceId !== home.terminalResourceId) return null;
      newlyBound = task.sessionId === null;
      if (home.terminalResourceId?.startsWith("emulator:")) {
        this.verifiedLaunchesSinceDiscovery.add(home.terminalResourceId);
      }
      this.upsertTask({
        ...task,
        sessionId: observed.id,
        terminalLaunch: home.terminalResourceId?.startsWith("emulator:")
          ? { resourceId: home.terminalResourceId, sessionId: observed.id } : null,
        updatedAt: Date.now(),
      });
      this.bindTaskToWorkEpisode(taskId, observed.id);
    }
    return { session: this.getSession(observed.id) ?? observed, newlyBound };
  }

  /** Owner-only synchronous portion of runtime adoption; publish after the outer commit. */
  persistRuntimeTransferTask(task: Task, session: Session, home: SpawnedHome, prior: TaskWorkEpisodeBinding | null): { task: Task; displaced: string[] } {
    const episode = sessionWorkEpisodeFor(session.id);
    if (!episode || episode.awaitingAgentRebind) throw new Error("Successor work episode is not ready");
    const at = Date.now();
    // The conversation moves runtimes and keeps what it was given at launch.
    const shaping = this.carryShapingToSuccessor(task.id, session.id, episode.episodeId, prior);
    const next = { ...task, ...(shaping ? { shaping } : {}),
      ...homeRecord(home), sessionId: session.id,
      terminalLaunch: home.terminalResourceId?.startsWith("emulator:")
        ? { resourceId: home.terminalResourceId, sessionId: session.id } : null, updatedAt: at };
    const displaced = dbUpsertTask(next);
    dbBindTaskWorkEpisode({ taskId: task.id, sessionId: session.id, episodeId: episode.episodeId,
      agentSessionId: episode.agentSessionId, branch: episode.branch, prUrl: episode.prUrl,
      prHeadSha: episode.prHeadSha, mergedAt: episode.mergedAt, boundAt: at, updatedAt: at });
    return { task: next, displaced };
  }

  /**
   * The durable half of binding a resumed hibernated task (`HibernationManager`), inside the
   * caller's transaction: its row and, when the session's work episode is recorded, the
   * work-episode binding - so a failure after the commit cannot leave the task pointing at the
   * stopped session's episode. Publishes nothing and touches no other task: the caller
   * publishes with `publishPersistedTask` after the commit, then runs `bindTaskToWorkEpisode`
   * for the dependency bookkeeping, which may upsert and broadcast other tasks.
   */
  persistResumedTask(task: Task, sessionId: string, at = Date.now()): string[] {
    const displaced = dbUpsertTask(task);
    const episode = sessionWorkEpisodeFor(sessionId);
    if (episode && !episode.awaitingAgentRebind) {
      // The resumed conversation keeps what it was given at launch. Read before the binding
      // below moves, because the outgoing binding is what names the session being replaced.
      this.carryShapingToSuccessor(task.id, sessionId, episode.episodeId);
      dbBindTaskWorkEpisode({ taskId: task.id, sessionId, episodeId: episode.episodeId,
        agentSessionId: episode.agentSessionId, branch: episode.branch, prUrl: episode.prUrl,
        prHeadSha: episode.prHeadSha, mergedAt: episode.mergedAt, boundAt: at, updatedAt: at });
    }
    return displaced;
  }

  publishRuntimeTransferSession(sessionId: string, home: SpawnedHome): void {
    if (home.terminalResourceId) this.verifiedLaunchesSinceDiscovery.add(home.terminalResourceId);
    this.resyncSessionTask(sessionId, true);
  }

  publishRuntimeTransferTask(task: Task, displaced: string[]): void {
    if (task.terminalLaunch) this.verifiedLaunchesSinceDiscovery.add(task.terminalLaunch.resourceId);
    this.publishPersistedTask(task, displaced);
    this.bindTaskToWorkEpisode(task.id, task.sessionId!);
  }

  bindTaskToWorkEpisode(
    taskId: string,
    sessionId: string,
    episode = this.workEpisodeForSession(sessionId),
    at = Date.now(),
  ): boolean {
    if (!episode || episode.awaitingAgentRebind) return false;
    const prior = taskWorkEpisodeForTask(taskId);
    const binding: TaskWorkEpisodeBinding = {
      taskId,
      episodeId: episode.episodeId,
      sessionId,
      agentSessionId: episode.agentSessionId,
      branch: episode.branch,
      prUrl: episode.prUrl,
      prHeadSha: episode.prHeadSha,
      mergedAt: episode.mergedAt,
      boundAt: at,
      updatedAt: at,
    };
    dbBindTaskWorkEpisode(binding);
    // The same conversation continuing in another session: the record of what it was given
    // at launch follows it. A new episode is a new launch, whose own commit settles its record.
    if (prior && prior.episodeId === binding.episodeId && prior.sessionId !== sessionId) {
      this.followShapingSession(taskId, prior.sessionId, sessionId);
    }
    this.bindPendingTaskDependencies(taskId, binding, at);
    this.cleanupDependencyProvenance();
    return true;
  }

  taskOwnsWorkEpisode(taskId: string, sessionId: string, prUrl: string): boolean {
    const binding = taskWorkEpisodeForTask(taskId);
    const episode = sessionWorkEpisodeFor(sessionId);
    return Boolean(
      binding &&
        episode &&
        binding.sessionId === sessionId &&
        binding.episodeId === episode.episodeId &&
        binding.agentSessionId === episode.agentSessionId &&
        binding.branch === episode.branch &&
        binding.prUrl === prUrl &&
        binding.prHeadSha === episode.prHeadSha,
    );
  }

  private canAssociateCompletedPr(binding: TaskWorkEpisodeBinding, endedAt: number | null, match: PrMatch): boolean {
    if (match.createdAt === null) return false;
    if (endedAt !== null && match.createdAt < endedAt) return true;
    // Keep late-opened PRs in branch discovery until merged, so the final source head
    // is verified. Caching an open URL would hand it to a state-only merge poll later.
    return match.state === "merged" && binding.workHeadSha != null && binding.workHeadSha === match.headSha;
  }

  private acceptPrForEpisode(
    session: Session,
    match: PrMatch,
    at: number,
  ): SessionWorkEpisode | null {
    if (!match.episodeId || !session.agentSessionId) return null;
    const episode = sessionWorkEpisodeFor(session.id);
    const firstAssociation = episode?.prUrl === null;
    const matchesPolledWorktreeHead =
      match.worktreeHeadSha !== null && match.headSha === match.worktreeHeadSha;
    const createdDuringEpisode =
      episode !== null && match.createdAt !== null && match.createdAt >= episode.startedAt;
    if (
      !episode ||
      episode.awaitingAgentRebind ||
      episode.episodeId !== match.episodeId ||
      episode.agentSessionId !== match.agentSessionId ||
      match.branch !== session.gitBranch ||
      match.headSha === null ||
      (firstAssociation && !matchesPolledWorktreeHead && !createdDuringEpisode) ||
      (match.createdAt !== null && match.createdAt < episode.startedAt) ||
      (episode.prUrl !== null && episode.prUrl !== match.url)
    ) {
      return null;
    }
    const binding = taskWorkEpisodeForSession(session.id);
    const owner = binding && (this.tasks.get(binding.taskId) ?? getDurableTask(binding.taskId));
    if (owner?.status === "done" && binding && binding.episodeId === episode.episodeId &&
      !this.canAssociateCompletedPr(binding, owner.completedAt, match)) return null;
    if (
      !updateWorkEpisodePr(
        session.id,
        episode.episodeId,
        match.branch,
        match.url,
        match.headSha,
        match.state,
        at,
        match.observedAt,
      )
    ) {
      return null;
    }
    // AFTER the durable write, and only on a first association: this episode's record now
    // holds a pull request it did not hold a moment ago, which is the fact. The task
    // binding is read the same way `reconcilePrs` reads it, so a session working outside a
    // task announces nothing.
    if (firstAssociation) {
      const binding = taskWorkEpisodeForSession(session.id);
      // The TASK's own repoRoot in preference to the session's, because that is the one a
      // task source was configured against and the one a multi-repo task's entries are
      // spelled in. `session.repoRoot` is the same path for an ordinary worktree and is
      // the fallback rather than the answer, since it is null outside a repo.
      const repoRoot = binding
        ? (this.tasks.get(binding.taskId)?.repoRoot ?? session.repoRoot)
        : null;
      if (binding && repoRoot && binding.episodeId === episode.episodeId) {
        this.emit("task_pr_linked", {
          taskId: binding.taskId,
          repoRoot,
          prUrl: match.url,
          observedAt: at,
        } satisfies TaskPrLinked);
      }
    }
    return {
      ...episode,
      branch: match.branch,
      prUrl: match.url,
      prHeadSha: match.headSha,
      prObservation: { state: match.state, observedAt: match.observedAt ?? at },
      updatedAt: at,
    };
  }

  /**
   * Is this branch move the session continuing a stack it is shipping, rather than leaving its
   * task for unrelated work? Only for the episode a still-active task is bound to, and only on
   * creation evidence:
   *
   * - the task is still held by stacked siblings, or its stack's primary merged and the
   *   siblings have resolved (the completion is due), or the episode's agent has already opened
   *   two or more pull requests still open in one repository the checkout pushes to: a stack
   *   exists, and moving between its branches is part of shipping it;
   * - the agent has opened exactly one: an ordinary single pull request, kept when the
   *   session moved onto a branch a recorded creation was opened from, or onto one built on
   *   the episode's branch (its HEAD contains that branch's tip), which is where B is cut;
   * - otherwise, only while the agent is mid-turn: it may be splitting the next pull request
   *   out on a branch cut from the default branch right now. Every later observation asks
   *   again, so if the turn ends without a second pull request, the ordinary rule ends the
   *   claim then; if it opened one, there are two, and the claim stays.
   *
   * A move to an unrelated branch with nothing opened there keeps the ordinary rule and ends
   * the claim, and so does a session whose pull request nobody watched it create.
   */
  private keepsStackedWorkAcrossBranches(existing: SessionWorkEpisode, session: Session): boolean {
    if (existing.awaitingAgentRebind) return false;
    const binding = taskWorkEpisodeForSession(existing.sessionId);
    if (!binding || binding.episodeId !== existing.episodeId || binding.agentSessionId !== existing.agentSessionId) return false;
    const task = this.tasks.get(binding.taskId);
    if (!task || !isActiveTask(task.status) || task.kind === "chat") return false;
    // An open sibling, a primary whose ownership is disputed with another task, or an open pull
    // request still awaiting the operator's ownership decision: each is owed to an operator, and a
    // branch move must not erase it by ending the claim it is read from.
    if (stackHoldsTaskCompletion(task.id) || stackDecisionPrsForTask(task.id).length > 0) return true;
    // The stack's primary merged and every sibling has since resolved: the task's completion
    // is due, and a branch move cannot be allowed to cancel it first.
    if (existing.mergedAt !== null &&
      workEpisodeSiblingPrsForTask(task.id).some((row) => row.episodeId === existing.episodeId)) return true;
    const open = openStackCreationsForEpisode(existing.episodeId, task.id, existing.prUrl);
    // A stack is two or more open pull requests in ONE repository. One in each of two
    // repositories the checkout pushes to is not a same-repository stack.
    const perRepo = new Map<string, number>();
    for (const created of open) {
      if (created.repo !== null) perRepo.set(created.repo, (perRepo.get(created.repo) ?? 0) + 1);
    }
    if ([...perRepo.values()].some((count) => count >= 2)) return true;
    if (open.length === 0) return false;
    if (session.gitBranch !== null && open.some((created) => created.branch === session.gitBranch)) return true;
    if (headContainsBranch(session.cwd, existing.branch) === true) return true;
    // A turn in progress, as last reported: a discovery rebuild starts from an unconfirmed
    // `working` default, so it reads the live session's confirmed state instead.
    const reported = session.stateConfirmed ? session : this.sessions.get(session.id);
    return reported?.stateConfirmed === true && reported.state === "working";
  }

  /**
   * Remember a pull request this session's own agent was just observed creating.
   *
   * The primary guard refuses a second URL for one episode, and it is right to: the scalar is
   * the episode's deliverable and must not be overwritten. But a session that splits its
   * change into a stack opens PR B and PR C beside A, and before this those were simply
   * dropped - so A's merge completed the task, closed the session and released its dependents
   * while B and C sat open with nobody to land them (#1955).
   *
   * Ownership is taken only from proof-grade creation evidence - the hook matched the
   * `gh pr create` command, or the driver watched it on its own tool stream - for this
   * agent's CURRENT, settled work episode, while that episode belongs to a task. A URL an agent
   * merely printed, viewed or named in a blocker never reaches here. Which recorded creations
   * are siblings (same repository as the primary, not the primary, not some task's own pull
   * request) is decided on read; see `workEpisodeSiblingPrsForTask`.
   */
  private recordCreatedPrs(session: Session, episode: SessionWorkEpisode | null, urls: readonly string[], at: number): void {
    if (!episode || episode.awaitingAgentRebind || !session.agentSessionId ||
      episode.agentSessionId !== session.agentSessionId || at < episode.startedAt) return;
    const binding = taskWorkEpisodeForSession(session.id);
    if (!binding || binding.episodeId !== episode.episodeId || binding.agentSessionId !== episode.agentSessionId) return;
    const owner = this.tasks.get(binding.taskId) ?? getDurableTask(binding.taskId);
    if (!owner || !isActiveTask(owner.status) || urls.length === 0) return;
    // Read once per creation event, not per URL: both are synchronous Git reads, and neither
    // depends on which pull request was created.
    // Which GitHub repositories this checkout pushes to, read from its git config on disk. Only a
    // pull request in one of them can make a later branch move part of the same stack.
    const remotes = gitRemoteUrls(session.cwd);
    // Opened from a branch not built on the episode's own, such as one cut from the default
    // branch: the same agent's verified creation keeps it attributed and holding, and whether
    // it belongs to this task is left to the operator.
    // The checkout's branch as of this creation, read from its HEAD: the agent can switch branches
    // and run `gh pr create` before discovery next refreshes the session's stored branch. Only the
    // record reads it; the session's branch, and the branch-change rule, stay discovery's.
    const branch = gitInfo(session.cwd).branch ?? session.gitBranch;
    const needsDecision = episode.branch !== null && branch !== null &&
      branch !== episode.branch && !this.onUnusedStartingBranch(episode, binding.taskId) && headContainsBranch(session.cwd, episode.branch) !== true;
    const repoKeys = remotes === null ? null : gitHubRepoKeys(remotes);
    for (const url of urls) {
      recordWorkEpisodeCreatedPr({
        episodeId: episode.episodeId,
        prUrl: url,
        sessionId: session.id,
        taskId: binding.taskId,
        branch,
        needsDecision,
      }, repoKeys, at);
    }
  }

  /**
   * Live sessions the PR poller should consider, with the branch and cwd it needs
   * to ask `gh` for an open PR. Sessions with no cwd or that have exited are
   * dropped (nothing to poll, and an exited session's link is about to go away
   * with it). Everything else is a candidate - the poller decides which actually
   * warrant a `gh` call, and any candidate left without a match is cleared.
   */
  /** Publish only while this session still owns the URL observed by the updater. */
  setPrBranchUpdate(id: string, url: string, update: import("@shared/pr-branch-update.ts").PrBranchUpdate | null): void {
    const session = this.sessions.get(id);
    if (!session) return;
    const owned = session.prUrl === url || session.task?.repoPrs?.some(pr => pr.prUrl === url);
    if (!owned) return;
    const updates = { ...session.prBranchUpdates };
    if (update) updates[url] = update;
    else delete updates[url];
    if (JSON.stringify(updates) === JSON.stringify(session.prBranchUpdates ?? {})) return;
    const next = { ...session, prBranchUpdates: updates };
    this.sessions.set(id, next);
    this.emitSession(next);
  }

  prPollTargets(): {
    id: string;
    cwd: string;
    branch: string | null;
    prUrl: string | null;
    agentSessionId: string | null;
    episodeId: string | null;
  }[] {
    const out: {
      id: string;
      cwd: string;
      branch: string | null;
      prUrl: string | null;
      agentSessionId: string | null;
      episodeId: string | null;
    }[] = [];
    for (const s of this.sessions.values()) {
      if (!s.cwd || s.state === "exited" || !taskHasRepository(s.task ?? {})) continue;
      const episode = this.ensureWorkEpisode(s);
      out.push({
        id: s.id,
        cwd: s.cwd,
        branch: s.gitBranch,
        prUrl: s.prUrl,
        agentSessionId: s.agentSessionId,
        episodeId: episode?.episodeId ?? null,
      });
    }
    return out;
  }

  /**
   * The SECONDARY repositories of every live multi-repo task, as the branch poller needs to
   * ask `gh` about them: one `(cwd, branch)` pair per attached worktree.
   *
   * The fan-out that makes a secondary repo's pull request discoverable at all. The primary
   * list above is one entry per SESSION, because `Session.prUrl` is one chip; a multi-repo
   * task has one branch checked out in each of N worktrees, and `gh pr list --head` only
   * answers for the repo it is run in. Still one `gh` call per distinct cwd, which is the
   * cost rule the poller has always kept - these cwds are simply new ones.
   *
   * Empty on a single-repo install, and empty for every single-repo task, so the poller's
   * shape is unchanged for the tasks that are nearly all of them.
   */
  extraRepoPrPollTargets(): RepoPrPollTarget[] {
    const out: RepoPrPollTarget[] = [];
    for (const s of this.sessions.values()) {
      if (!s.cwd || s.state === "exited" || !taskHasRepository(s.task ?? {})) continue;
      const task = this.activeTaskFor(s.id, s.cwd);
      if (!task || task.extraRepos.length === 0) continue;
      const episode = sessionWorkEpisodeFor(s.id);
      for (const entry of task.extraRepos) {
        // The record holds the branch the checkout was provisioned on. Agents often publish
        // from one they named later, so observe the checkout now and use the record only while
        // it is detached, as a rebase leaves it. Do not write it back to the task: its resource
        // record remains the exact acquisition result.
        if (!entry.worktreePath) continue;
        const branch = gitInfo(entry.worktreePath).branch ?? entry.branch;
        if (!branch) continue;
        out.push({
          key: repoPrTargetKey(s.id, entry.repoRoot),
          sessionId: s.id,
          taskId: task.id,
          repoRoot: entry.repoRoot,
          cwd: entry.worktreePath,
          branch,
          agentSessionId: s.agentSessionId,
          episodeId: episode?.episodeId ?? null,
        });
      }
    }
    return out;
  }

  /**
   * Adopt the pull requests the poller found in each attached repository's worktree.
   *
   * Deliberately NOT part of `reconcilePrs`, and not because it would be awkward there. That
   * function's single rule is "every session not in `skip` is set to what `gh` says about its
   * branch, including to nothing", which is what retracts a stale chip. A secondary repo has
   * no chip and no session field to retract: what it has is a durable per-repo association on
   * the work episode, which - exactly like the primary's - is never retracted once made. So a
   * repo absent from `found` is a no-op here rather than a clear.
   *
   * `skip` is honoured for the same reason it is there: a `gh` that timed out says nothing.
   */
  reconcileRepoPrs(found: Map<string, PrMatch>, skip: Set<string>): void {
    const at = Date.now();
    const touchedTasks = new Set<string>();
    const observedSessions = new Set<string>();
    for (const target of this.extraRepoPrPollTargets()) {
      if (skip.has(target.key)) continue;
      const match = found.get(target.key);
      // The live observation, recorded before the durable one and on a different rule: this
      // repository has an open pull request right now, or it has not. `!match` here is `gh`
      // answering "nothing on this branch", which the durable association below deliberately
      // ignores and Foreman's follow-through must not.
      const moved = this.recordLivePr(
        target.key,
        match && match.state === "open" && match.number !== null
          ? { url: match.url, number: match.number, checks: match.checks, checkDetails: match.checkDetails }
          : null,
      );
      // A live observation moving changes this session's card and nothing in the DATABASE, so
      // the durable refresh below cannot notice it: a repository whose pull request merely
      // went red touches no row. Without this the new reading waits for the next poll pass to
      // rebuild the summary for some unrelated reason, and Foreman decides on the old one.
      if (moved) observedSessions.add(target.sessionId);
      if (!match) continue;
      // A merged pull request whose merge instant `gh` did not report is not yet a merge -
      // the same refusal `reconcilePrs` makes, so nothing lands a null `mergedAt`.
      if (match.state === "merged" && match.mergedAt === null) continue;
      const episodeId = this.acceptRepoPrForEpisode(target, match, match.observedAt ?? at);
      if (!episodeId) continue;
      touchedTasks.add(target.taskId);
      // The measurement that fixes adoption's one blind spot: the hook proved WE opened this
      // pull request but could only name the session's own repo, and `gh` has now answered
      // for it from inside this repository's worktree. See `retargetInspectorPrCheckout`.
      const parsed = parsePrUrl(match.url);
      if (parsed && retargetInspectorPrCheckout(parsed.key, target.repoRoot, target.cwd, at)) {
        this.refreshInspections();
      }
      if (match.state === "merged" && match.mergedAt !== null) {
        markWorkEpisodeMerged(target.sessionId, episodeId, match.url, match.mergedAt, match.mergeCommitSha ?? null);
      }
    }
    for (const taskId of touchedTasks) this.refreshTaskRepoPrs(taskId);
    // After the durable refresh, which already resyncs the sessions it moved: this covers the
    // ones it did not, and re-deriving a summary that is already current is a no-op.
    for (const sessionId of observedSessions) this.resyncSessionTask(sessionId);
  }

  /**
   * Associate one pull request with one SECONDARY repository of a task's current episode.
   *
   * The per-repo twin of `acceptPrForEpisode`, guard for guard, with two substitutions that
   * are the whole of the difference:
   *
   *  - the branch compared against is the ENTRY's branch, not `session.gitBranch`. The
   *    session's branch is the primary worktree's; a pooled secondary lease can legitimately
   *    arrive on a different one, which phase 1 records per entry and the manifest states.
   *  - "does this episode already hold a pull request" is asked per repository, so repo A
   *    holding one does not refuse repo B's, while a SECOND, different url for repo A is
   *    refused exactly as the scalar guard refuses a second primary pull request.
   */
  private acceptRepoPrForEpisode(
    target: RepoPrPollTarget,
    match: PrMatch,
    at: number,
  ): string | null {
    const session = this.sessions.get(target.sessionId);
    if (!session?.agentSessionId) return null;
    const episode = sessionWorkEpisodeFor(session.id);
    if (!episode || episode.awaitingAgentRebind) return null;
    const existing = workEpisodeRepoPr(episode.episodeId, target.repoRoot);
    const firstAssociation = existing === null;
    const matchesPolledWorktreeHead =
      match.worktreeHeadSha !== null && match.headSha === match.worktreeHeadSha;
    const createdDuringEpisode = match.createdAt !== null && match.createdAt >= episode.startedAt;
    if (
      episode.episodeId !== match.episodeId ||
      episode.agentSessionId !== match.agentSessionId ||
      match.branch !== target.branch ||
      match.headSha === null ||
      (firstAssociation && !matchesPolledWorktreeHead && !createdDuringEpisode) ||
      (match.createdAt !== null && match.createdAt < episode.startedAt) ||
      (existing !== null && existing.prUrl !== match.url)
    ) {
      return null;
    }
    const recorded = recordWorkEpisodeRepoPr(
      {
        episodeId: episode.episodeId,
        repoRoot: target.repoRoot,
        sessionId: session.id,
        taskId: target.taskId,
        prUrl: match.url,
        prState: match.state,
        prHeadSha: match.headSha,
      },
      at,
    );
    // The per-repository twin of the primary's emission, and the reason `TaskPrLinked`
    // carries a repoRoot at all: this task opened a pull request in each of its attached
    // repositories, and an upstream item that named only one of them would be a report
    // that is quietly incomplete. The target already knows which task it belongs to.
    if (recorded && firstAssociation) {
      this.emit("task_pr_linked", {
        taskId: target.taskId,
        repoRoot: target.repoRoot,
        prUrl: match.url,
        observedAt: at,
      } satisfies TaskPrLinked);
    }
    return recorded ? episode.episodeId : null;
  }

  /**
   * Re-read a task's per-repo pull request state and broadcast it if anything moved.
   *
   * The one place the projection reaches the board. `Task.extraRepos` is filled on READ from
   * `work_episode_prs`, so the in-memory row a card was last sent goes stale the moment a
   * pull request is adopted or observed merged - and nothing else would push it out, because
   * none of the task's own columns changed.
   */
  private refreshTaskRepoPrs(taskId: string): void {
    const task = this.tasks.get(taskId);
    if (!task || task.extraRepos.length === 0) return;
    const extraRepos = taskReposFor(taskId);
    if (JSON.stringify(extraRepos) === JSON.stringify(task.extraRepos)) return;
    const next = { ...task, extraRepos };
    this.tasks.set(taskId, next);
    this.emitEvent({ type: "task_upsert", task: next });
    if (next.sessionId) this.resyncSessionTask(next.sessionId);
  }

  /**
   * A freshly derived task summary when this session is running a MULTI-repo task, and the
   * one the session already carries otherwise.
   *
   * The narrow half of `taskSummaryFor`, for the one caller that has to notice a change the
   * task row cannot express. Single-repo sessions get back the identical object, so the
   * caller's equality check sees no movement and nothing about them is re-emitted.
   */
  private repoPrSummaryFor(s: Session): TaskSummary | null {
    const task = this.activeTaskFor(s.id, s.cwd);
    if (!task || task.extraRepos.length === 0) return s.task;
    return this.taskSummaryFor(s.id, s.cwd, s.pipeline, s);
  }

  /**
   * Record (or retract) what a poll saw of ONE repository's pull request. See `livePrs`.
   *
   * `null` is the retraction and it is the whole reason this is a method rather than two map
   * writes: the caller that has an answer and the caller that has "nothing here" must reach
   * the same place, or the map keeps saying `open` about a pull request somebody closed.
   */
  private recordLivePr(key: string, observed: LivePrObservation | null): boolean {
    const prev = this.livePrs.get(key) ?? null;
    if (
      prev?.url === observed?.url &&
      prev?.number === observed?.number &&
      prev?.checks === observed?.checks &&
      JSON.stringify(prev?.checkDetails) === JSON.stringify(observed?.checkDetails)
    ) {
      return false;
    }
    if (observed) this.livePrs.set(key, observed);
    else this.livePrs.delete(key);
    return true;
  }

  /**
   * The live feedback for one repository of a multi-repo task, or null when the last poll saw
   * no open pull request there.
   *
   * The url is compared, not just the key: the durable association and the live observation
   * are written by different passes, and answering with the checks of a pull request this
   * repository has since moved off would be worse than answering with nothing.
   */
  private repoPrFeedbackFor(
    sessionId: string,
    repoRoot: string,
    prUrl: string | null,
  ): RepoPrFeedback | null {
    if (!prUrl) return null;
    const live = this.livePrs.get(repoPrTargetKey(sessionId, repoRoot));
    if (!live || live.url !== prUrl) return null;
    return {
      prNumber: live.number,
      prChecks: live.checks,
      prCheckDetails: live.checkDetails,
      inspector: this.inspectorSummaryForUrl(prUrl, this.sessions.get(sessionId)),
    };
  }

  /**
   * The worktrees whose head the completion quorum still needs read.
   *
   * Every multi-repo task a merge could still complete or release dependents for,
   * so a fleet with no multi-repo task in flight spends nothing on this. The PRIMARY is in
   * the list: it is a repository like any other to the changed-set rule, and leaving it out
   * is precisely how a task whose primary changed without opening a primary pull request
   * would complete on a merged secondary alone.
   */
  worktreeHeadTargets(): string[] {
    const paths = new Set<string>();
    for (const task of this.mergeObservationTasks()) {
      if (task.extraRepos.length === 0) continue;
      for (const ref of taskRepoRefs(task)) {
        if (ref.worktreePath) paths.add(ref.worktreePath);
      }
    }
    return [...paths];
  }

  /**
   * Record what a head sweep saw. `null` means "we looked and could not answer" - a tree that
   * has been torn down or a `git` that failed - which the changed-set rule reads as unchanged.
   *
   * In memory rather than persisted, and that is what makes the three-state
   * `undefined`/`null`/sha distinction in `repoChangeVerdict` load-bearing: after a restart
   * nothing has been observed yet, and a quorum that read "unobserved" as "unchanged" would
   * complete a task on one merged sibling in the seconds before the first sweep.
   */
  repoChangeEvidenceTargets(): Array<{ task: Task; binding: TaskWorkEpisodeBinding }> {
    return this.mergeObservationTasks().flatMap(task => {
      const binding = taskWorkEpisodeForTask(task.id);
      return binding && task.extraRepos.length > 0 ? [{ task, binding }] : [];
    });
  }

  recordWorktreeHeads(heads: Map<string, string | null>, targets = this.repoChangeEvidenceTargets()): void {
    for (const { task, binding } of targets) {
      const current = taskWorkEpisodeForTask(task.id);
      const live = this.tasks.get(task.id) ?? getDurableTask(task.id);
      if (!current || !live || current.episodeId !== binding.episodeId || current.sessionId !== binding.sessionId ||
        current.agentSessionId !== binding.agentSessionId || current.branch !== binding.branch ||
        JSON.stringify(taskRepoRefs(live)) !== JSON.stringify(taskRepoRefs(task))) continue;
      recordTaskRepoChanges(current, taskRepoRefs(task).map(ref => {
        if (!ref.worktreePath) return current.repoChanges?.find(v => v.repoRoot === ref.repoRoot) ?? { repoRoot: ref.repoRoot, verdict: "unknown" };
        const head = heads.get(ref.worktreePath);
        return { repoRoot: ref.repoRoot, verdict: head == null ? "unknown" : repoChangeVerdict(ref, { prUrl: null, headSha: head }) };
      }));
    }
    for (const [path, sha] of heads) this.worktreeHeads.set(path, sha);
    // Bounded by what is still worth asking about, so a long-lived daemon does not
    // accumulate an entry per worktree it ever polled.
    const live = new Set(this.worktreeHeadTargets());
    for (const path of this.worktreeHeads.keys()) {
      if (!live.has(path)) this.worktreeHeads.delete(path);
    }
  }

  /**
   * The last observed head of a worktree: a sha, `null` for "looked and could not answer",
   * or `undefined` for "nothing has looked yet".
   */
  worktreeHead(path: string | null): string | null | undefined {
    return path === null ? null : this.worktreeHeads.get(path);
  }

  /**
   * Driver-run sessions whose checkout has to be re-read, with the cwd to read it in.
   *
   * The counterpart to `applyDiscovery` for the one runtime that never passes through it.
   * A pane-backed session's Git facts are re-resolved from its cwd on every sweep, so it
   * follows the agent onto whatever branch it cuts. A driver-run session is registered once
   * and never passes through that sweep. Without this counterpart a pooled worktree can stay
   * branchless for its whole session.
   *
   * Scoped to `runtime === "sdk"` for the same reason `applyDiscovery`'s unseen-means-exited
   * loop is scoped to `"terminal"`: this is the arm for sessions the sweep cannot answer for,
   * not a second answer for the ones it already does.
   */
  driverGitTargets(): { id: string; cwd: string }[] {
    const out: { id: string; cwd: string }[] = [];
    for (const s of this.sessions.values()) {
      if (s.runtime !== "sdk" || !s.cwd || s.state === "exited" || !taskHasRepository(s.task ?? {})) continue;
      out.push({ id: s.id, cwd: s.cwd });
    }
    return out;
  }

  /**
   * Adopt the mutable Git facts for each driver-run session's checkout.
   *
   * `null` overwrites a known branch rather than being ignored, which is deliberate and is
   * exactly what a pane-backed session already does: a detached HEAD (every `git rebase`
   * passes through one) and a worktree that has gone away both read as "no branch", and
   * `branchFromHead` returning null is what lets the first REAL branch be adopted in place
   * instead of looking like a branch change that invalidates task ownership
   * (`ensureWorkEpisode`). Making the driver arm agree with the pane arm is the fix; a
   * special case that held the last value here would be a third answer to "what branch is
   * this session on".
   *
   * `cwd` is fixed for the life of a driver-run session, so `gitRoot` and `repoRoot` cannot
   * have changed and the launch-time answers stay authoritative. The branch is mutable as
   * agents cut branches after the session launches.
   */
  applyDriverGit(
    snapshots: Map<string, { cwd: string; branch: string | null }>,
  ): void {
    const now = Date.now();
    for (const [id, snapshot] of snapshots) {
      const s = this.sessions.get(id);
      if (!s || s.cwd !== snapshot.cwd || s.runtime !== "sdk" || s.state === "exited" || !taskHasRepository(s.task ?? {})) continue;
      // Every refresh is also the session's heartbeat, branch change or not. A driver session has
      // no other event that moves `lastSeen` while it sits on one branch, and `ensureWorkEpisode`
      // refuses to adopt a branch into an episode that started after `lastSeen`. The write is the
      // usual copy, set and gated emit. The gate sends nothing for a heartbeat alone because
      // `lastSeen` is `alwaysEqual` in `SESSION_FIELD_COMPARATORS`: the discovery sweep moves it
      // on every tick by definition, and no client renders it (the card's "last seen" reads
      // `lastActivity`), so an unchanged branch must not churn SSE.
      const next: Session = {
        ...s,
        gitBranch: snapshot.branch,
        lastSeen: Math.max(s.lastSeen, now),
      };
      this.sessions.set(next.id, next);
      if (!sessionEqual(s, next)) this.emitSession(next);
    }
  }

  /** A successful negative PR poll is distinct from a session still awaiting its first poll. */
  hasPolledSessionPr(sessionId: string): boolean {
    return this.prObservations.has(sessionId);
  }

  prObservationFor(sessionId: string): PrObservation | null {
    return this.prObservations.get(sessionId) ?? null;
  }

  /**
   * Reconcile each session's PR chip against what `gh` reported this tick.
   * `found` holds the open, merged, or closed PR for every session that has one right now;
   * `skip` holds sessions whose `gh` query failed (missing/unauthenticated `gh`, a
   * timeout) so their existing chip is left untouched rather than wrongly wiped.
   * Every other session is set to "no PR": that single rule retracts the chip when
   * the session is reset onto a branch with no matching PR (the branch drops out
   * of `found`) - so a reused session never carries a stale chip from its previous
   * branch. A merged PR stays in `found` (the poller keeps reporting it) and so
   * lingers until the branch changes, as does a closed-unmerged PR.
   */
  reconcilePrs(found: Map<string, PrMatch>, skip: Set<string>): void {
    for (const [id, s] of this.sessions) {
      if (skip.has(id)) {
        // Keep the association for its existing readers. A failed poll supplies no CI witness.
        const prior = this.prObservations.get(id);
        if (prior?.checks) this.prObservations.set(id, { ...prior, checks: null });
        continue;
      }
      if (!taskHasRepository(s.task ?? {})) continue;
      let match = found.get(id) ?? null;
      const currentEpisode = sessionWorkEpisodeFor(id);
      // A detached checkout has no branch for the branch poller to query, and one still on its
      // task's starting branch may have published from a branch it only named remotely. Preserve a link
      // that this session's current episode itself created or owns while by-URL polling tracks it.
      if (
        match === null &&
        this.onNoBranchOfItsOwn(s) &&
        s.prUrl !== null &&
        currentEpisode !== null &&
        !currentEpisode.awaitingAgentRebind &&
        currentEpisode.agentSessionId === s.agentSessionId &&
        ((currentEpisode.prUrl !== null && pullRequestKey(currentEpisode.prUrl) === pullRequestKey(s.prUrl)) ||
          createdPrOwnedByEpisode(currentEpisode.episodeId, s.prUrl))
      ) {
        continue;
      }
      if (
        match &&
        (match.branch !== s.gitBranch ||
          match.agentSessionId !== s.agentSessionId ||
          match.episodeId !== (currentEpisode?.episodeId ?? null))
      )
        continue;
      if (match?.state === "merged" && match.mergedAt === null) continue;
      const at = Date.now();
      const acceptedEpisode = match?.episodeId ? this.acceptPrForEpisode(s, match, at) : null;
      if (match?.episodeId && !acceptedEpisode) match = null;
      if (match && acceptedEpisode) {
        if (match.state !== "merged") recordManagedPrObservation(match.url, match.state, acceptedEpisode);
        this.reconcileSessionDependencies(s, match, at);
        this.reconcileTaskDependencyEpisodes(acceptedEpisode, match.branch, match.url, at);
        const binding = taskWorkEpisodeForSession(s.id);
        if (
          binding &&
          binding.episodeId === acceptedEpisode.episodeId &&
          binding.agentSessionId === acceptedEpisode.agentSessionId
        ) {
          this.bindPendingTaskDependencies(
            binding.taskId,
            { ...acceptedEpisode, prUrl: match.url },
            at,
          );
        }
      }
      if (match?.state === "merged" && match.mergedAt !== null && acceptedEpisode) {
        if (
          this.reconcileWorkEpisodeMerge(
            { ...acceptedEpisode, prUrl: match.url },
            match.mergedAt,
            undefined,
            match.mergeCommitSha ?? null,
          )
        ) {
          match = null;
        }
      }
      // Re-read this session AFTER the merge reconciliation above, which is not a pure write:
      // it announces `task_pr_merged`, and the listener that settles the task runs
      // synchronously up to its first await - completing the task, upserting it, and
      // rewriting this very map entry with the finished summary. `s` is the snapshot the
      // loop started with, so spreading it below would revert the card to the summary it had
      // BEFORE its task completed, and nothing would rebuild it: the task row has already
      // stopped changing. That leaves a finished task drawn as still running until some
      // unrelated event happens along.
      const live = this.sessions.get(id) ?? s;
      const url = match?.url ?? null;
      const number = match?.number ?? null;
      const state = match?.state ?? null;
      const checks = match?.checks ?? null;
      const checkDetails = match?.checkDetails ?? null;
      if (match && acceptedEpisode) {
        this.prObservations.set(id, {
          state: match.state,
          observedAt: match.observedAt ?? at, checks,
          url: match.url,
          branch: match.branch,
          agentSessionId: match.agentSessionId,
          episodeId: acceptedEpisode.episodeId,
          headSha: match.headSha,
        });
      } else if (found.has(id)) {
        // A rejected match is inconclusive about the PR already owned by this episode.
        this.prObservations.delete(id);
      } else {
        this.prObservations.set(id, null);
      }
      // The PRIMARY repository's live observation, recorded on exactly the rule its
      // secondaries get in `reconcileRepoPrs` - because to the follow-through the primary is
      // a repository like any other, and reading its feedback off the session scalars while
      // reading its siblings' off this map is how the two come apart. Written for every
      // session; only a multi-repo task's summary ever reads it back.
      const primaryRoot = this.activeTaskFor(id, live.cwd)?.repoRoot;
      if (primaryRoot !== undefined) {
        this.recordLivePr(
          repoPrTargetKey(id, primaryRoot),
          match && state === "open" && number !== null
            ? { url: match.url, number, checks, checkDetails }
            : null,
        );
      }
      // A multi-repo task's per-repo lines live on THIS session's card, and the PRIMARY
      // repo's line moves the moment the merge recorded just above lands. Nothing else
      // re-derives that summary - the task ROW did not change, only the binding its pull
      // request hangs off - so without this the card would go on saying "open" until some
      // unrelated event happened to rebuild it. Identical for a single-repo session, which
      // gets back the summary it already had.
      const task = this.repoPrSummaryFor({ ...live, prUrl: url, prState: state });
      const taskMoved = JSON.stringify(task) !== JSON.stringify(live.task);
      if (
        !taskMoved &&
        live.prUrl === url &&
        live.prNumber === number &&
        live.prState === state &&
        live.prChecks === checks &&
        JSON.stringify(live.prCheckDetails) === JSON.stringify(checkDetails)
      )
        continue;
      const next: Session = {
        ...live,
        prUrl: url,
        prNumber: number,
        prState: state,
        prChecks: checks,
        prCheckDetails: checkDetails,
        task,
      };
      // `prUrl` is the key the Inspector summary hangs off, so changing it here without
      // re-resolving leaves the chip answering for the PREVIOUS pull request - or, on the
      // ordinary startup ordering (this poller runs seconds after the first sweep, which
      // saw no PR yet), leaves an adopted PR with no chip at all until something unrelated
      // happens to rebuild the session. Same reason `applyHook` re-resolves.
      this.resolveInspectionSummaries(next);
      this.sessions.set(id, next);
      this.emitSession(next);
    }
    this.cleanupDependencyProvenance();
  }

  private dependencyWorkHeadTargetFor(taskId: string): { cwd: string; binding: TaskWorkEpisodeBinding } | null {
    const task = this.tasks.get(taskId);
    if (!task || !completableByMerge(task.status)) return null;
    const binding = taskWorkEpisodeForTask(task.id);
    const session = binding && this.sessions.get(binding.sessionId);
    const episode = binding && sessionWorkEpisodeFor(binding.sessionId);
    if (!binding?.branch || binding.prUrl || !session?.cwd || session.state === "exited" || !episode || episode.awaitingAgentRebind ||
      episode.episodeId !== binding.episodeId || episode.agentSessionId !== binding.agentSessionId ||
      episode.branch !== binding.branch) return null;
    return { cwd: session.cwd, binding };
  }

  dependencyWorkHeadTargets(): Array<{ cwd: string; binding: TaskWorkEpisodeBinding }> {
    return this.listTasks().flatMap((task) => {
      const target = this.dependencyWorkHeadTargetFor(task.id);
      return target ? [target] : [];
    });
  }

  recordDependencyWorkHead(target: ReturnType<Registry["dependencyWorkHeadTargets"]>[number], sha: string | null): void {
    if (!sha || !/^[0-9a-f]{40}$/.test(sha)) return;
    const current = this.dependencyWorkHeadTargetFor(target.binding.taskId);
    if (current && current.cwd === target.cwd && current.binding.episodeId === target.binding.episodeId &&
      current.binding.sessionId === target.binding.sessionId && current.binding.agentSessionId === target.binding.agentSessionId &&
      current.binding.branch === target.binding.branch) recordTaskWorkEpisodeHead(current.binding, sha);
  }

  /** Completed sources still owed merge evidence, bounded by unresolved task edges. */
  completedDependencySources(): Task[] {
    const ids = new Set<string>();
    for (const task of this.tasks.values()) {
      for (const edge of task.dependencies) {
        if (edge.type === "task" && edge.satisfiedAt === null) ids.add(edge.taskId);
      }
    }
    return [...ids].flatMap((id) => {
      const task = this.tasks.get(id) ?? getDurableTask(id);
      return task?.status === "done" ? [task] : [];
    });
  }

  private mergeObservationTasks(): Task[] {
    const sources = new Map(this.completedDependencySources().map(task => [task.id, task]));
    for (const id of managedTasksAwaitingPrMerge()) {
      if (sources.has(id)) continue;
      const task = this.tasks.get(id) ?? getDurableTask(id);
      if (task) sources.set(id, task);
    }
    for (const task of this.tasks.values()) if (completableByMerge(task.status)) sources.set(task.id, task);
    return [...sources.values()];
  }

  private unresolvedDependencyReferences(binding: TaskWorkEpisodeBinding): boolean {
    return this.listTasks().some((task) => task.dependencies.some((edge) =>
      edge.type === "task" && edge.taskId === binding.taskId && edge.satisfiedAt === null &&
      (edge.episodeId === null ||
        (edge.episodeId === binding.episodeId && edge.sessionId === binding.sessionId &&
          edge.agentSessionId === binding.agentSessionId && edge.branch === binding.branch))));
  }

  /**
   * A stacked sibling closed without merging is resolved: nobody is going to land it, so it no
   * longer holds its task. Its task is then asked again whether it is finished.
   */
  reconcileClosedSiblingPrs(urls: Set<string>): void {
    if (urls.size === 0) return;
    const now = Date.now();
    const moved = new Set<string>();
    for (const url of urls) for (const taskId of markWorkEpisodeSiblingPrClosed(url, now)) moved.add(taskId);
    if (moved.size === 0) return;
    this.emit("pr_merges_recorded");
    for (const taskId of moved) this.emit("task_stacked_prs_moved", taskId);
  }

  reconcileClosedDependencyPrs(urls: Set<string>): void {
    if (urls.size === 0) return;
    for (const source of this.completedDependencySources()) {
      for (const binding of [taskWorkEpisodeForTask(source.id), ...historicalTaskWorkEpisodeBindingsForTask(source.id)]) {
        if (!binding?.branch || !binding.prUrl || binding.mergedAt !== null || !urls.has(binding.prUrl)) continue;
        if (clearClosedCompletedPr(binding, binding.prUrl)) {
          this.bindPendingTaskDependencies(source.id, { ...binding, prUrl: null }, Date.now());
        }
      }
    }
  }

  /** A closed session may never have observed its PR, including on an earlier episode. */
  completedDependencyBranchTargets(): Array<{ taskId: string; cwd: string; binding: TaskWorkEpisodeBinding; historical: boolean; startedAt: number; endedAt: number | null }> {
    return this.completedDependencySources().flatMap((task) => {
      if (!taskHasRepository(task)) return [];
      const current = taskWorkEpisodeForTask(task.id);
      const candidates = [
        ...(current ? [{ binding: current, historical: false,
          startedAt: sessionWorkEpisodeFor(current.sessionId)?.startedAt ?? current.boundAt, endedAt: task.completedAt }] : []),
        ...historicalTaskWorkEpisodeBindingsForTask(task.id)
          .filter((binding) => this.unresolvedDependencyReferences(binding))
          .map((binding) => ({ binding, historical: true, startedAt: binding.boundAt,
            endedAt: binding.endedAt === null || task.completedAt === null
              ? null : Math.min(binding.endedAt, task.completedAt) })),
      ];
      return candidates.filter(({ binding }) => binding.branch && !binding.prUrl)
        .map((candidate) => ({ taskId: task.id, cwd: task.repoRoot, ...candidate }));
    });
  }

  reconcileCompletedDependencyPr(
    target: ReturnType<Registry["completedDependencyBranchTargets"]>[number],
    match: PrMatch,
  ): void {
    // Re-read after the network call. A reset, reassignment or removed edge revokes it.
    const current = this.completedDependencyBranchTargets().find((candidate) =>
      candidate.taskId === target.taskId && candidate.cwd === target.cwd &&
      candidate.historical === target.historical &&
      candidate.binding.episodeId === target.binding.episodeId &&
      candidate.binding.sessionId === target.binding.sessionId &&
      candidate.binding.agentSessionId === target.binding.agentSessionId &&
      candidate.binding.branch === target.binding.branch);
    // A late-opened PR needs the exact source commit retained while the episode was active.
    // Compare the PR head, never its merge commit: squash merges produce a different target SHA.
    if (!current || match.branch !== target.binding.branch || !match.headSha || match.state === "closed" ||
      match.createdAt === null || (match.state === "merged" && match.mergedAt === null)) return;
    if (!this.canAssociateCompletedPr(current.binding, current.endedAt, match)) return;
    const at = Date.now();
    if (target.historical) {
      // The live session now describes B, not A. A's retained binding is its authority;
      // refuse PRs older than the task's ownership of that episode.
      if (match.createdAt < current.binding.boundAt ||
        !updateHistoricalTaskWorkEpisodePr(current.binding, match.url, match.headSha, at)) return;
    } else {
      const episode = sessionWorkEpisodeFor(target.binding.sessionId);
      if (!episode || episode.episodeId !== target.binding.episodeId ||
        episode.agentSessionId !== target.binding.agentSessionId || episode.awaitingAgentRebind ||
        match.createdAt < episode.startedAt ||
        !updateWorkEpisodePr(episode.sessionId, episode.episodeId, match.branch, match.url, match.headSha, match.state, at, match.observedAt)) return;
    }
    if (match.state !== "merged") recordManagedPrObservation(match.url, match.state, target.binding);
    this.bindPendingTaskDependencies(target.taskId, { ...target.binding, prUrl: match.url }, at);
    if (match.state === "merged" && match.mergedAt !== null) {
      // TaskManager applies the task's full merge quorum before releasing its edges.
      markWorkEpisodeMerged(target.binding.sessionId, target.binding.episodeId, match.url, match.mergedAt, match.mergeCommitSha ?? null);
      this.emit("pr_merges_recorded");
    }
  }

  dependencyPrPollTargets(): string[] {
    const urls = new Set<string>();
    const bindings = new Map<string, TaskWorkEpisodeBinding | null>();
    const historical = new Map<string, TaskWorkEpisodeBinding[]>();
    for (const binding of historicalTaskWorkEpisodeBindings()) {
      const list = historical.get(binding.taskId) ?? [];
      list.push(binding);
      historical.set(binding.taskId, list);
    }
    for (const task of this.tasks.values()) {
      for (const dependency of task.dependencies) {
        if (dependency.satisfiedAt !== null || !isWorkDependency(dependency)) continue;
        if (dependency.type === "session") {
          if (dependency.prUrl) urls.add(dependency.prUrl);
          continue;
        }
        if (dependency.prUrl) {
          urls.add(dependency.prUrl);
          continue;
        }
        let binding = bindings.get(dependency.taskId);
        if (binding === undefined) {
          binding = taskWorkEpisodeForTask(dependency.taskId);
          bindings.set(dependency.taskId, binding);
        }
        if (binding?.prUrl) urls.add(binding.prUrl);
        for (const prior of historical.get(dependency.taskId) ?? []) {
          if (prior.prUrl) urls.add(prior.prUrl);
        }
      }
    }
    return [...urls];
  }

  /**
   * Every pull request URL a task's OWN completion could still be waiting on.
   *
   * The second harvest feeding the one by-URL poller; `dependencyPrPollTargets` above is
   * the first, and the two share a cadence rather than each keeping one. A standalone
   * task - one nothing declared a dependency on - had no merge observer at all once its
   * agent was gone: the branch poller asks `gh` about LIVE sessions only, so a killed
   * agent's pull request could merge on GitHub and nothing here would ever look. Its task
   * then sat `running` or `failed` for ever, holding a blocker over every dependent for
   * work that shipped.
   *
   * Only bindings whose merge has NOT been recorded are returned: `merged_at` is stamped
   * once and never re-read from GitHub, so a landed pull request costs exactly one `gh`
   * call in total. Statuses come from `completableByMerge`, so the harvest and the
   * reconciler cannot disagree about which rows are still in question.
   *
   * URLs, not episode tuples: the poller only needs to know what to ask about, and
   * `reconcilePrMerges` re-reads the binding that owns each merged URL anyway - handing
   * tuples out and back would be a second copy of the same lookup, free to drift.
   */
  taskPrPollTargets(): string[] {
    const urls = new Set<string>();
    const historical = new Map<string, TaskWorkEpisodeBinding[]>();
    for (const binding of historicalTaskWorkEpisodeBindings()) {
      const list = historical.get(binding.taskId) ?? [];
      list.push(binding);
      historical.set(binding.taskId, list);
    }
    for (const task of this.mergeObservationTasks()) {
      const candidates = [
        taskWorkEpisodeForTask(task.id),
        ...(historical.get(task.id) ?? []),
      ];
      for (const candidate of candidates) {
        if (candidate?.prUrl && candidate.mergedAt === null) urls.add(candidate.prUrl);
      }
      // And the SECONDARY repositories' pull requests, on the same rule. Without them a
      // multi-repo task's quorum could never be met once its agent was gone: the branch
      // poller only asks about LIVE sessions, so nothing would ever observe repo B's merge
      // and the task would sit `running` for ever with repo A's already landed.
      for (const repoPr of workEpisodeRepoPrsForTask(task.id)) {
        if (repoPr.mergedAt === null) urls.add(repoPr.prUrl);
      }
      // And the same-session stacked siblings, so their merge or close is observed after the
      // session has moved off their branches - or gone away entirely.
      for (const sibling of unresolvedSiblingPrsForTask(task.id)) urls.add(sibling.prUrl);
      // And proof-grade created pull requests for episodes with no branch-polled primary yet
      // (for example detached checkouts or sessions that left their branch before the first poll).
      for (const created of unadoptedCreatedPrsForTask(task.id)) urls.add(created.prUrl);
    }
    for (const url of this.closedStackedPrUrls()) urls.add(url);
    return [...urls];
  }

  /**
   * Stacked siblings closed without merging, on tasks that can still complete. A closed pull
   * request can be reopened, so the poller re-reads these EVERY tick rather than on the
   * backoff: a reopen must be seen before another sibling's merge can finish the task.
   */
  closedStackedPrUrls(): string[] {
    // One URL per pull request, keyed canonically: two spellings are one pull request to poll.
    const urls = new Map<string, string>();
    for (const task of this.tasks.values()) {
      if (task.status === "done" || task.kind === "chat") continue;
      for (const sibling of closedSiblingPrsForTask(task.id)) {
        if (!urls.has(pullRequestKey(sibling.prUrl))) urls.set(pullRequestKey(sibling.prUrl), sibling.prUrl);
      }
    }
    return [...urls.values()];
  }

  /**
   * Siblings recorded closed whose close this tick did NOT confirm: the poller read them open
   * again, read a merge that has not reached the default branch, or got no answer at all. A
   * close counts only while it is confirmed, so each holds its task once more until a later
   * tick reads it closed again. Run BEFORE the tick's merges are recorded, so another
   * sibling's merge in the same tick finds it already holding.
   */
  reconcileReopenedSiblingPrs(urls: Set<string>): void {
    if (urls.size === 0) return;
    const now = Date.now();
    for (const url of urls) {
      for (const taskId of reopenWorkEpisodeSiblingPr(url, now)) {
        console.log(`[pr] ${url} is no longer confirmed closed: it holds task ${taskId} again until it merges or is read closed`);
      }
    }
  }

  /**
   * Record every merge the by-URL poller observed, against the episode that produced it.
   *
   * One entry point for both harvests on purpose. `reconcileWorkEpisodeMerge` is not a
   * pure write - it satisfies dependency edges, can roll a live episode over and announces
   * `task_pr_merged` - so running a dependency pass and a task-completion pass separately
   * would put the same episode through it twice in one tick.
   */
  reconcilePrMerges(
    mergedUrls: Map<string, number>,
    /** The merge commit `gh` reported for each merged URL that had one. */
    mergeCommits: ReadonlyMap<string, string> = new Map(),
  ): void {
    if (mergedUrls.size === 0) return;
    const bindings = new Map<string, TaskWorkEpisodeBinding | null>();
    const targets = new Map<string, {
      episode: Pick<
        SessionWorkEpisode,
        "sessionId" | "episodeId" | "agentSessionId" | "branch" | "prUrl"
      > & { prUrl: string };
      taskIds: Set<string>;
      historical: Array<{ taskId: string; episodeId: string }>;
    }>();
    const addTarget = (
      episode: Pick<
        SessionWorkEpisode,
        "sessionId" | "episodeId" | "agentSessionId" | "branch" | "prUrl"
      > & { prUrl: string },
      taskId: string | null = null,
      retained = false,
    ): void => {
      const key = `${episode.sessionId}\0${episode.episodeId}\0${episode.prUrl}`;
      const target = targets.get(key) ?? {
        episode,
        taskIds: new Set<string>(),
        historical: [],
      };
      if (taskId !== null) {
        target.taskIds.add(taskId);
        if (retained) target.historical.push({ taskId, episodeId: episode.episodeId });
      }
      targets.set(key, target);
    };
    const historical = new Map<string, TaskWorkEpisodeBinding[]>();
    for (const binding of historicalTaskWorkEpisodeBindings()) {
      const list = historical.get(binding.taskId) ?? [];
      list.push(binding);
      historical.set(binding.taskId, list);
    }
    for (const task of this.tasks.values()) {
      for (const dependency of task.dependencies) {
        if (dependency.satisfiedAt !== null || !isWorkDependency(dependency)) continue;
        if (dependency.type === "session") {
          if (
            !dependency.prUrl ||
            !mergedUrls.has(dependency.prUrl) ||
            dependency.episodeId === null ||
            dependency.agentSessionId === null
          ) {
            continue;
          }
          addTarget({
            sessionId: dependency.sessionId,
            episodeId: dependency.episodeId,
            agentSessionId: dependency.agentSessionId,
            branch: dependency.branch,
            prUrl: dependency.prUrl,
          });
          continue;
        }
        if (
          dependency.prUrl &&
          mergedUrls.has(dependency.prUrl) &&
          dependency.sessionId !== null &&
          dependency.episodeId !== null &&
          dependency.agentSessionId !== null
        ) {
          addTarget(
            {
              sessionId: dependency.sessionId,
              episodeId: dependency.episodeId,
              agentSessionId: dependency.agentSessionId,
              branch: dependency.branch,
              prUrl: dependency.prUrl,
            },
            dependency.taskId,
          );
          continue;
        }
        let binding = bindings.get(dependency.taskId);
        if (binding === undefined) {
          binding = taskWorkEpisodeForTask(dependency.taskId);
          bindings.set(dependency.taskId, binding);
        }
        const candidates = [binding, ...(historical.get(dependency.taskId) ?? [])];
        for (const candidate of candidates) {
          if (!candidate?.prUrl || !mergedUrls.has(candidate.prUrl)) continue;
          addTarget(
            {
              sessionId: candidate.sessionId,
              episodeId: candidate.episodeId,
              agentSessionId: candidate.agentSessionId,
              branch: candidate.branch,
              prUrl: candidate.prUrl,
            },
            dependency.taskId,
            candidate !== binding,
          );
        }
      }
    }
    // The other harvest's merges: a URL carried by a task's own binding, whether or not
    // anything ever declared a dependency on that task. Recorded with THAT binding's
    // episode tuple, which is what lets `markWorkEpisodeMerged` reach a row that rolled to
    // historical long before the merge was seen - the ordering a standalone task produces.
    //
    // No task id is contributed to `taskIds`, and no historical row is queued for deletion.
    // Both belong to dependency satisfaction, which the loop above decides and
    // `complete(..., satisfyDependents)` finishes once `TaskManager` acts on this record.
    // Widening either here would satisfy an edge from a merge that has completed nothing
    // yet, and would delete the very evidence the completion is about to read.
    const now = Date.now();
    const mergedByKey = new Map<string, { url: string; mergedAt: number }>();
    for (const [url, mergedAt] of mergedUrls) {
      const key = pullRequestKey(url);
      if (!mergedByKey.has(key)) mergedByKey.set(key, { url, mergedAt });
    }
    const mergedAtFor = (prUrl: string): number | undefined =>
      mergedUrls.get(prUrl) ?? mergedByKey.get(pullRequestKey(prUrl))?.mergedAt;
    const mergeCommitFor = (prUrl: string): string | null => {
      const direct = mergeCommits.get(prUrl);
      if (direct) return direct;
      const canonical = mergedByKey.get(pullRequestKey(prUrl))?.url;
      return canonical ? (mergeCommits.get(canonical) ?? null) : null;
    };
    for (const task of this.mergeObservationTasks()) {
      let binding: TaskWorkEpisodeBinding | null = bindings.get(task.id) ?? null;
      if (!bindings.has(task.id)) {
        binding = taskWorkEpisodeForTask(task.id);
        bindings.set(task.id, binding);
      }
      for (const candidate of [binding, ...(historical.get(task.id) ?? [])]) {
        if (!candidate?.prUrl || mergedAtFor(candidate.prUrl) === undefined) continue;
        addTarget({
          sessionId: candidate.sessionId,
          episodeId: candidate.episodeId,
          agentSessionId: candidate.agentSessionId,
          branch: candidate.branch,
          prUrl: candidate.prUrl,
        });
      }
      // Proof-grade created pull requests whose episode had no branch-polled primary (for example
      // detached checkouts or sessions that left their branch before the first branch poll).
      // Once one merges, promote it as the episode's primary so merge reconciliation and
      // completion run through the one path. Only a stacked pull request's merge is held back
      // until it reaches the default branch (`StackMergeWatch`, upstream of `mergedUrls`); any
      // other merge counts here exactly as it does for an ordinary named-branch pull request.
      for (const created of unadoptedCreatedPrsForTask(task.id)) {
        if (mergedAtFor(created.prUrl) === undefined) continue;
        const isCurrent: boolean = binding !== null && binding.episodeId === created.episodeId && binding.prUrl === null;
        const matched: TaskWorkEpisodeBinding | null = isCurrent
          ? binding
          : (historical.get(task.id) ?? []).find((prior) => prior.episodeId === created.episodeId && prior.prUrl === null) ?? null;
        if (!matched) continue;
        if (!adoptMergedCreatedPrimaryPr(matched, created.prUrl, created.branch, !isCurrent, now)) continue;
        const adoptedBranch: string | null = matched.branch ?? created.branch;
        if (isCurrent && binding) {
          binding = { ...binding, branch: adoptedBranch, prUrl: created.prUrl, updatedAt: now };
          bindings.set(task.id, binding);
        }
        if (task.repoRoot) {
          this.emit("task_pr_linked", {
            taskId: task.id,
            repoRoot: task.repoRoot,
            prUrl: created.prUrl,
            observedAt: now,
          } satisfies TaskPrLinked);
        }
        addTarget({
          sessionId: matched.sessionId,
          episodeId: matched.episodeId,
          agentSessionId: matched.agentSessionId,
          branch: adoptedBranch,
          prUrl: created.prUrl,
        });
      }
    }
    for (const target of targets.values()) {
      const mergedAt = mergedAtFor(target.episode.prUrl);
      if (mergedAt === undefined) continue;
      this.reconcileWorkEpisodeMerge(
        target.episode,
        mergedAt,
        target.taskIds,
        mergeCommitFor(target.episode.prUrl),
      );
      // Keep the card chip of a live session with no branch of its own in step when the by-URL path lands its merge.
      const live = this.sessions.get(target.episode.sessionId);
      const liveEpisode = live ? sessionWorkEpisodeFor(live.id) : null;
      if (
        live &&
        this.onNoBranchOfItsOwn(live) &&
        liveEpisode?.episodeId === target.episode.episodeId &&
        liveEpisode.agentSessionId === target.episode.agentSessionId &&
        (live.prUrl !== target.episode.prUrl || live.prState !== "merged")
      ) {
        const updatedTask = this.repoPrSummaryFor({ ...live, prUrl: target.episode.prUrl, prState: "merged" });
        const next: Session = {
          ...live,
          prUrl: target.episode.prUrl,
          prNumber: prNumberFromUrl(target.episode.prUrl),
          prState: "merged",
          task: updatedTask,
        };
        this.resolveInspectionSummaries(next);
        this.sessions.set(live.id, next);
        this.emitSession(next);
      }
      for (const binding of target.historical) {
        // This cleanup ran unconditionally before durable completion. Now the same
        // historical binding is also this task's merge evidence: `reconcileWorkEpisodeMerge`
        // just stamped its `merged_at`, and `mergedPrFor` must still be able to read it to
        // complete the task - including from `failed` or `cancelled`, which is precisely the
        // upgrade this row is the evidence for. Only a `backlog` task (rescheduled: being
        // re-run, so a previous attempt's merge is not its outcome) drops it here; the rest
        // are pruned with the task itself.
        const owner = this.tasks.get(binding.taskId) ?? getDurableTask(binding.taskId);
        if (!preservesCompletionEvidence(owner, true)) {
          deleteHistoricalTaskWorkEpisodeBinding(binding.taskId, binding.episodeId);
        }
      }
    }
    // The SECONDARY repositories' merges. Their own pass rather than a `reconcileWorkEpisodeMerge`
    // target, because none of what that function does applies to one: dependency edges are
    // scalar and bind to the primary's pull request, a rollover is decided by the episode's own
    // pull request, and `task_pr_merged` announces "this task's work landed" - which a single
    // sibling merge on a multi-repo task is precisely not. What a secondary merge is, is a
    // durable stamp plus a reason to re-ask the quorum, and that is what this does.
    let repoMerges = 0;
    for (const task of this.mergeObservationTasks()) {
      if (task.extraRepos.length === 0) continue;
      let stamped = false;
      for (const repoPr of workEpisodeRepoPrsForTask(task.id)) {
        if (repoPr.mergedAt !== null) continue;
        const mergedAt = mergedAtFor(repoPr.prUrl);
        if (mergedAt === undefined) continue;
        if (markWorkEpisodeMerged(repoPr.sessionId, repoPr.episodeId, repoPr.prUrl, mergedAt, mergeCommitFor(repoPr.prUrl))) {
          repoMerges += 1;
          stamped = true;
        }
      }
      if (stamped) this.refreshTaskRepoPrs(task.id);
    }
    // Same-session stacked siblings. A durable stamp and a reason to re-ask whether the task
    // is finished, exactly like a secondary repository's merge, and for the same reasons none
    // of `reconcileWorkEpisodeMerge` applies: a sibling's merge alone completes nothing.
    const siblingTasks = new Set<string>();
    for (const [url, mergedAt] of mergedUrls) {
      for (const taskId of markWorkEpisodeSiblingPrMerged(url, mergedAt, now)) siblingTasks.add(taskId);
    }
    this.cleanupDependencyProvenance();
    // Announced after the cleanup above, so the listener that reads this record reads it
    // settled. See `onPrMergesRecorded`.
    if (targets.size > 0 || repoMerges > 0 || siblingTasks.size > 0) this.emit("pr_merges_recorded");
    for (const taskId of siblingTasks) this.emit("task_stacked_prs_moved", taskId);
  }

  /** MCP `report_status`: update a session's activity line without a hook. */
  applyStatus(env: HookIngest["env"], agentSessionId: string | null, activity: string): void {
    const s = this.findSessionByEnv(env, agentSessionId);
    if (!s) return;
    // An SDK-launched MCP bridge carries the registered Mission Control id so calls stay
    // attributable even when several sessions share a cwd. That routing identity is not the
    // harness conversation id: keep the binding the driver reported instead of rotating the
    // transcript, note, queue and work-cycle keys to the synthetic card id.
    const nextAgentSessionId = agentSessionId === s.id
      ? s.agentSessionId
      : agentSessionId ?? s.agentSessionId;
    const agentRebound =
      s.agentSessionId !== null &&
      nextAgentSessionId !== null &&
      s.agentSessionId !== nextAgentSessionId;
    const next: Session = {
      ...s,
      instrumented: true,
      stateConfirmed: true,
      hooksSeen: true,
      activity,
      lastActivity: Date.now(),
      agentSessionId: nextAgentSessionId,
      transcriptPath: agentRebound ? null : s.transcriptPath,
    };
    if (this.clearEffortTrackingOnRebind(s, next) && next.meta) {
      next.meta = { ...next.meta, thinkingLevel: null };
    }
    if (noteKeyFor(next) !== noteKeyFor(s)) {
      // `report_status` can carry the first (or a new) agent session id, which rotates
      // the note key like any other binding - and the invite moves with the key.
      this.moveForemanInviteKey(noteKeyFor(s), noteKeyFor(next));
      this.moveStandingInstructionsKey(noteKeyFor(s), noteKeyFor(next));
      this.moveBlockerKey(noteKeyFor(s), noteKeyFor(next));
      this.moveAwaitingKey(noteKeyFor(s), noteKeyFor(next));
      this.moveLaunchTurnOnInitialBind(s, next);
      next.foremanInvite = this.foremanInviteFor(next);
      next.launchWorkUnitId = this.launchWorkUnitForKey(noteKeyFor(next));
      next.blocker = this.blockerFor(next);
      next.awaiting = this.awaitingFor(next);
      next.workCycle = workCycleForBoundSession(next.id, noteKeyFor(next)) ?? undefined;
    }
    this.rememberAgentSession(next, s.agentSessionId);
    this.storeSessionBinding(next);
    this.emitSession(next);
  }

  /** Resolve deliveries accepted before this session published its first native conversation. */
  private storeSessionBinding(next: Session, cleared = false): void {
    const previous = this.sessions.get(next.id);
    this.sessions.set(next.id, next);
    // A new binding can invalidate an outstanding proposal even at the same Goal revision.
    // Episode and task changes already refresh the count in resyncSessionTask.
    next.pendingReviews = previous && previous.agentSessionId === next.agentSessionId && previous.cwd === next.cwd
      && previous.pid === next.pid && previous.state === next.state
      ? previous.pendingReviews : this.countPending(next.id);
    if (cleared || previous?.agentSessionId || !next.agentSessionId) return;
    const identity = this.operatorReplyIdentity(next.id);
    if (!identity) return;
    if (next.runtime === "sdk") bindInitialSdkOperatorRequests(next.id, identity);
    if (next.task) bindOperatorDispatchIdentity(next.task.id, next.id, identity);
  }

  /**
   * Persist a session's agent binding the moment it changes, so the note/queue key
   * it decides outlives this process. Written only on a CHANGE because every hook
   * event reaches here: on a restart the row is what seeded `agentSessionId` in the
   * first place, so a hook merely restating it has nothing to record.
   */
  private rememberAgentSession(s: Session, prev: string | null): void {
    if (s.agentSessionId && s.agentSessionId !== prev) {
      recordAgentBinding(s.id, s.agentSessionId, Date.now());
    }
  }

  // ---- runtime metadata (model / thinking level / context %) ----

  /** Non-exited sessions, for the runtime-meta poller to read model/context from. */
  liveSessions(): Session[] {
    return [...this.sessions.values()].filter((s) => s.state !== "exited");
  }

  /** A missed discovery sweep can mark a terminal exited before its active turn has settled. */
  hasInFlightTerminalWork(): boolean {
    for (const session of this.sessions.values()) {
      if (session.runtime === "terminal" &&
        ((session.stateConfirmed && (session.state === "working" || session.state === "starting"))
          || session.workCycle?.active === true)) return true;
    }
    return false;
  }

  /**
   * Apply a Claude statusLine reading (the authoritative live source: exact
   * context %, thinking level, model). Binds to a session by pane/id/cwd like a
   * hook. Always records the reading (so its freshness governs precedence) but
   * only emits when a *displayed* value changed.
   */
  applyStatusLine(ingest: StatusLineIngest): void {
    // Rate limits FIRST, and outside the session lookup on purpose: they are an
    // account-global fact, so a reading from a session we haven't discovered yet (or
    // can't bind) is still the truth about the subscription. Gating them on the bind
    // would blank the topbar meters for exactly the sessions the binder is worst at.
    this.recordRateLimits(ingest.rateLimits);
    const s = this.findSessionByEnv(ingest.env, ingest.sessionId, ingest.cwd);
    if (!s) return;
    const statusLineTimestamp = ingest.ts ?? null;
    if (statusLineTimestamp !== null) {
      const previousTimestamp = this.statusLineTimestamps.get(s.id);
      if (previousTimestamp !== undefined && statusLineTimestamp <= previousTimestamp) return;
      this.statusLineTimestamps.set(s.id, statusLineTimestamp);
    }
    const agentSessionId = ingest.sessionId ?? s.agentSessionId;
    const agentRebound =
      s.agentSessionId !== null &&
      agentSessionId !== null &&
      s.agentSessionId !== agentSessionId;
    const transcriptPath = agentRebound ? null : s.transcriptPath;
    const guarded = this.guardEffortFreshness(
      s.id,
      s.meta?.thinkingLevel ?? null,
      metaFromStatusLine(ingest, Date.now()),
      agentSessionId,
      transcriptPath,
      "statusline",
      null,
      statusLineTimestamp,
    );
    const reconciled = this.reconcileObservedEffort(
      s.id,
      guarded.meta,
      agentSessionId,
      transcriptPath,
      "statusline",
      null,
      statusLineTimestamp,
    );
    const rejectedStatusLineEffort =
      guarded.rejectedStatusLineEffort || reconciled.rejectedStatusLineEffort;
    const statusLineMeta = rejectedStatusLineEffort && s.meta
      ? { ...reconciled.meta, source: s.meta.source, updatedAt: s.meta.updatedAt }
      : reconciled.meta;
    // A statusLine does not report the advisor, so the transcript's last reading stands -
    // unless the agent session rebound, when it described a conversation this no longer is.
    const meta = agentRebound ? statusLineMeta : withAdvisorModel(statusLineMeta, s.meta?.advisorModel);
    const next: Session = { ...s, meta, agentSessionId, transcriptPath };
    this.clearEffortTrackingOnRebind(s, next);
    // A statusLine can be the first thing to bind an agent session id (it carries one and
    // fires on every render, where a hook fires on events). That rotates the note key, so
    // re-resolve the cost the same way `applyHook` re-resolves note/goal/queue - otherwise
    // a session picks up its already-ledgered estimate only on the next unrelated change.
    //
    // Ingest already refreshes the current key through `syncSessionsForCost`.
    const key = noteKeyFor(next);
    if (key !== noteKeyFor(s)) {
      next.cost = sessionCostFor(key);
      // Same rotation, same rule as `applyDriverBound`: the invite moves with the key.
      // Inside the rotation guard for the same per-render economy the cost re-read is.
      this.moveForemanInviteKey(noteKeyFor(s), key);
      this.moveStandingInstructionsKey(noteKeyFor(s), key);
      this.moveBlockerKey(noteKeyFor(s), key);
      this.moveAwaitingKey(noteKeyFor(s), key);
      this.moveLaunchTurnOnInitialBind(s, next);
      next.foremanInvite = this.foremanInviteFor(next);
      next.launchWorkUnitId = this.launchWorkUnitForKey(noteKeyFor(next));
      next.blocker = this.blockerFor(next);
      next.awaiting = this.awaitingFor(next);
      next.workCycle = workCycleForBoundSession(next.id, key) ?? undefined;
    }
    this.rememberAgentSession(next, s.agentSessionId);
    this.storeSessionBinding(next);
    if (!sessionEqual(s, next)) this.emitSession(next);
  }

  // ---- cost telemetry ingest + fleet roll-up ----

  /**
   * Record the subscription's rate-limit windows from either live Claude transport.
   *
   * An ABSENT reading is not a clearing signal, and that asymmetry is the whole of this
   * method. It is ordinary for an API-key user and before a Pro/Max session's first API
   * response, so clearing on absence would make the meters strobe. Only a transport that
   * actually carries windows updates them; nothing takes them away but their own reset
   * time passing (applied where the value is read, in `fleetCostNow`).
   *
   * The one exception is a reading that carries the seven-day window but no five-hour
   * window. Both transports read the two windows from one payload, so this method treats a
   * seven-day-only reading as the signal that the account has no five-hour limit, which is
   * what Ultra (formerly Max 20x) looks like. That is an interpretation, not a documented
   * Claude guarantee: a Pro or Max reading that ever omitted the window would hide its bar
   * until the next reading that carries it. The held five-hour value is dropped there, expired or
   * not, so the popover never shows a bar for a window the account no longer has. The
   * reverse is not true: a five-hour-only reading still holds the seven-day window,
   * because every plan has a weekly limit.
   *
   * A payload that RESTATES the windows we already hold is not a change and is dropped
   * here, before `updatedAt` is restamped. That matters more than it looks: the
   * forwarder posts on every terminal render, `updatedAt` is a reading timestamp rather
   * than anything a human sees, and leaving it to move would make the fleet emit's
   * suppression always miss - putting a `cost_fleet` frame on every open dashboard
   * several times a second, per session, carrying numbers that never moved.
   */
  private recordRateLimits(
    rl: Partial<Pick<RateLimits, "fiveHour" | "sevenDay">> | null | undefined,
  ): void {
    if (!rl) return;
    if (!rl.fiveHour && !rl.sevenDay) return;
    // A five-hour-only reading holds the last known seven-day window. A reading with no
    // five-hour window must carry a seven-day one (see the guard above), so it means the
    // account has no five-hour limit, and nothing is held for it (see above).
    const prev = this.latestRateLimits;
    const fiveHour = rl.fiveHour ?? null;
    const sevenDay = rl.sevenDay ?? prev?.sevenDay ?? null;
    if (prev && rateWindowEqual(prev.fiveHour, fiveHour) && rateWindowEqual(prev.sevenDay, sevenDay)) {
      return;
    }
    const now = Date.now();
    const recorded = (window: RateLimitWindow | null, previous: RateLimitWindow | null | undefined) =>
      window && (previous && rateWindowEqual(window, previous) ? previous : { ...window, recordedAt: now });
    this.latestRateLimits = {
      fiveHour: recorded(fiveHour, prev?.fiveHour),
      sevenDay: recorded(sevenDay, prev?.sevenDay),
      updatedAt: now,
    };
    saveClaudeRateLimits(this.latestRateLimits);
    this.recomputeFleetCost(Date.now(), false);
  }

  /**
   * Ingest one OTLP/HTTP JSON metrics export from Claude Code.
   *
   * Reads exactly five attributes off each datapoint - `session.id`, `model`,
   * `query_source`, `type`, `effort` - and discards the rest AT PARSE TIME. That is not tidiness:
   * the datapoints carry `user.email`, `user.account_uuid`, `user.account_id` and
   * `organization.id`, and the ledger is a durable file in the user's home directory.
   * PII that is never read cannot be written by a later change to a row mapper.
   *
   * A datapoint with no `session.id` is DROPPED rather than bucketed under a placeholder.
   * It is unattributable by construction (that attribute is what ties usage to a card),
   * and a synthetic bucket would quietly become the fleet's largest "session" the moment
   * `OTEL_METRICS_INCLUDE_SESSION_ID` were ever set false - which is precisely the
   * misconfiguration the daemon warns about at boot.
   *
   * A datapoint for a note key a DRIVEN session owns is dropped too, and for a different
   * reason: not that it cannot be attributed, but that it already has been. This ingest is no
   * longer Claude's only writer - see the `turn_done` handler - and it is now the FALLBACK of
   * the two, covering the sessions no driver owns. Those are the ones Mission Control merely
   * discovered: a human's terminal `claude`, which exports here or is not counted at all.
   */
  applyOtelMetrics(body: OtlpMetrics): void {
    const touched = new Set<string>();
    const sdkOwned = new Map<string, boolean>();
    let sawAttributableExport = false;
    for (const rm of body.resourceMetrics ?? []) {
      for (const sm of rm.scopeMetrics ?? []) {
        for (const m of sm.metrics ?? []) {
          const isCost = m.name === "claude_code.cost.usage";
          const isTokens = m.name === "claude_code.token.usage";
          // `claude_code.session.count` and `claude_code.active_time.total` also arrive
          // on this stream and are deliberately ignored - neither is cost or token usage.
          if (!isCost && !isTokens) continue;
          const sum = m.sum;
          if (!sum) continue;
          // 2 = cumulative: the value is a running total for a series with one fixed
          // start, so the START is the row identity and each export REPLACES it. 1 =
          // delta (Claude Code's default, verified on the wire): each export is its own
          // window and the rows accumulate. Either way `SUM` at read time is correct.
          const cumulative = sum.aggregationTemporality === 2;
          for (const dp of sum.dataPoints ?? []) {
            const attrs = attrMap(dp.attributes);
            const noteKey = attrs["session.id"];
            if (!noteKey) continue;
            // The exporter is ALIVE, and this is the only place that can honestly say so -
            // before a single datapoint has been filtered. Recorded here rather than inferred
            // from rows later because the next few lines throw most of these away on a driven
            // fleet, and a row test would then read a healthy exporter as a dead one.
            sawAttributableExport = true;
            // A DRIVEN session's subprocess is ordinary Claude Code, so it exports these
            // datapoints for turns its driver has already written under the same note key.
            // Whichever of the two wrote it, the spend is recorded once; admitting both
            // would make every embedded card read roughly double. Resolved per note key and
            // cached for the export, because one POST carries many datapoints for the same
            // handful of sessions and this is a database read on the ingest path.
            let owned = sdkOwned.get(noteKey);
            if (owned === undefined) {
              owned = sdkOwnedNoteKey(noteKey);
              sdkOwned.set(noteKey, owned);
            }
            if (owned) continue;
            const col: UsageCol | undefined = isCost
              ? "costUsd"
              : TOKEN_TYPE_COL[attrs["type"] ?? ""];
            if (!col) continue;
            const endNs = nanoString(dp.timeUnixNano);
            const startNs = nanoString(dp.startTimeUnixNano);
            const windowEndNs = cumulative ? (startNs ?? endNs) : (endNs ?? startNs);
            if (!windowEndNs) continue;
            const ts = epochMsFromNanos(endNs ?? windowEndNs);
            if (ts == null) continue;
            const value = Number(dp.asDouble ?? dp.asInt ?? 0);
            if (!Number.isFinite(value)) continue;
            upsertUsageCell(
              {
                noteKey,
                sessionId: this.sessionIdForNoteKey(noteKey),
                agent: "claude",
                // Empty string, never null: the UNIQUE index the upsert conflicts on
                // treats NULLs as distinct, so a null here would insert a fresh row on
                // every retry instead of replacing one. See the table definition.
                modelId: attrs["model"] ?? "",
                querySource: attrs["query_source"] ?? "",
                windowEndNs,
                ts,
                effort: EffortLevelSchema.safeParse(attrs["effort"]).data ?? null,
              },
              col,
              value,
            );
            touched.add(noteKey);
          }
        }
      }
    }
    // Stamped even when every datapoint was dropped: an export whose rows all belonged to
    // driven sessions still proves the exporter ran, which is the one thing this records.
    if (sawAttributableExport) noteOtelExportSeen(Date.now());
    if (touched.size === 0) return;
    for (const key of touched) this.syncSessionsForCost(key);
    this.recomputeFleetCost();
  }

  /**
   * Spend one driven turn's usage into the ledger.
   *
   * Requires BOTH halves of the driver's attribution - a turn identity and a per-model
   * breakdown - and writes nothing without them. A breakdown with no identity cannot
   * deduplicate, and an identity with no breakdown has nothing to record; Codex's driver
   * supplies neither, which is how the rollout reader keeps sole ownership of Codex spend
   * without this method having to name a harness.
   */
  private recordDriverTurnUsage(s: Session, usage: SdkUsage | null, now: number,
    snapshot?: Extract<SdkEvent, { kind: "turn_done" }>["usageSnapshot"]): void {
    if (!usage?.turnId || !usage.models?.length) return;
    const noteKey = noteKeyFor(s);
    const models = recordDriverSessionUsage({
      noteKey,
      sessionId: s.id,
      agent: s.agent,
      turnId: usage.turnId,
      ts: now,
      models: usage.models,
      quotaOnly: usage.quotaOnly,
      effort: s.meta?.thinkingLevel ?? null,
      effortModel: s.meta?.modelId ?? null,
      snapshot,
    });
    // The third canonical writer, observed on the same terms as the other two: AFTER the
    // ledger commit, keyed on the ledger's own conflict target. That key is the turn id, so a
    // driver re-emitting a `result` it already reported - a resumed stream replaying its tail,
    // a supervisor reconnecting - returns no committed models and emits no second set of
    // tokens. Snapshot-backed events return the durable delta rather than the adapter
    // instance's local estimate. The basis is `reported` because Claude Code priced this itself, from rates the
    // account has and this repository does not.
    for (const model of models) {
      const estimated = model.reportedCostUsd === null ? model.apiEquivalent ?? null : null;
      observeUsageRecorded({
        identity: `${noteKey}|${usage.turnId}|${model.modelId}`,
        usageOrigin: "authoring",
        costBasis: model.reportedCostUsd !== null ? "reported" : estimated ? "api-equivalent" : "unpriced",
        modelId: model.modelId,
        input: model.input,
        output: model.output,
        reasoningOutput: model.reasoningOutput,
        cacheRead: model.cacheRead,
        cacheWrite: model.cacheWrite,
        costUsd: model.reportedCostUsd ?? estimated?.costUsd ?? null,
        effort: billedEffort(model.modelId, { effort: s.meta?.thinkingLevel, model: s.meta?.modelId }),
        agent: s.agent,
        sessionId: s.id,
        conversationId: s.agentSessionId,
        occurredAt: now,
        now,
      });
    }
    if (models.length > 0) this.applyDurableUsage(noteKey);
  }

  /** Which live session currently holds this note key, for the ledger's provenance column. */
  private sessionIdForNoteKey(noteKey: string): string | null {
    for (const s of this.sessions.values()) if (noteKeyFor(s) === noteKey) return s.id;
    return null;
  }

  /**
   * Re-denormalize `cost` onto every session holding `key`. The `syncSessionsForGoal`
   * shape exactly, for the same reason: the ledger is keyed on the note key, and more
   * than one map entry can hold it across a restart.
   */
  private syncSessionsForCost(key: string): void {
    const cost = sessionCostFor(key);
    for (const [id, s] of this.sessions) {
      if (noteKeyFor(s) !== key) continue;
      if (JSON.stringify(s.cost) === JSON.stringify(cost)) continue;
      const next: Session = { ...s, cost };
      this.sessions.set(id, next);
      this.emitSession(next);
    }
  }

  /** Refresh denormalized session and fleet summaries after a durable usage commit. */
  applyDurableUsage(noteKey: string): void {
    this.syncSessionsForCost(noteKey);
    this.recomputeFleetCost();
  }

  /**
   * Refresh the fleet strip after a headless run was recorded.
   *
   * No `syncSessionsForCost`, and that absence is the point rather than an omission: an
   * automation row's note key is a ROLE, so no session holds it and there is no card
   * whose denormalized cost could have changed. Calling the session sync with a role key
   * would walk every session to match a key none of them can ever have.
   */
  applyAutomationUsage(): void {
    this.recomputeFleetCost();
  }

  /**
   * The ledger-derived fleet figures, cached briefly.
   *
   * The strip and the Line share the same time-bucket totals. A usage commit
   * requests a refresh for both. The short cache also expires when midnight
   * changes the reporting day or elapsed time moves the rolling hour.
   */
  private fleetLedgerCache: {
    at: number;
    dayStart: number;
    figures: FleetLedgerFigures;
  } | null = null;

  private fleetRead: { at: number; done: Promise<void> } | null = null;
  private fleetRefreshQueued = false;

  private refreshFleetFigures(now: number, fresh: boolean): void {
    if (this.fleetRead) {
      // One follow-up covers every commit that arrives during the WAL read.
      const age = now - this.fleetRead.at;
      if (fresh || age < 0 || age >= FLEET_LEDGER_CACHE_MS || startOfLocalDay(now) !== startOfLocalDay(this.fleetRead.at)) {
        this.fleetRefreshQueued = true;
      }
      return;
    }
    const dayStart = startOfLocalDay(now);
    const cached = this.fleetLedgerCache;
    if (!fresh && cached && cached.dayStart === dayStart && now - cached.at >= 0 && now - cached.at < FLEET_LEDGER_CACHE_MS) return;
    const result = refreshFleetLedger(openDb(), dayStart, now - 3_600_000);
    if (!(result instanceof Promise)) {
      this.fleetLedgerCache = { at: now, dayStart, figures: result };
      return;
    }
    const done = result.then(figures => {
      const finishedAt = Date.now();
      if (startOfLocalDay(finishedAt) !== dayStart) {
        // The daily windows expired during the WAL read. Refresh even when
        // no usage arrived and the dashboard stayed connected overnight.
        this.fleetRefreshQueued = true;
        return;
      }
      this.fleetLedgerCache = { at: now, dayStart, figures };
      this.publishFleetCost(this.composeFleetCost(figures, finishedAt, now));
    }, error => {
      // A commit invalidated the last successful read. The next connection
      // must retry even if those earlier figures are still inside the cache TTL.
      this.fleetLedgerCache = null;
      throw error;
    }).finally(() => {
      this.fleetRead = null;
      if (this.fleetRefreshQueued) {
        this.fleetRefreshQueued = false;
        this.recomputeFleetCost();
      }
    });
    // Periodic updates run detached. A connecting stream also awaits this
    // promise, so a failed read cannot be delivered as a fresh snapshot.
    this.fleetRead = { at: now, done };
    void done.catch(error => console.error("[fleet-cost] ledger read failed", error));
  }

  /** Wait for a view that includes the commits already requested when this stream connected. */
  async snapshotForStream(onCaptured?: () => void) {
    let now = Date.now();
    for (;;) {
      this.refreshFleetFigures(now, false);
      const followUp = this.fleetRefreshQueued;
      try {
        if (this.fleetRead) await this.fleetRead.done;
        if (followUp && this.fleetRead) await this.fleetRead.done;
      } catch {
        // Keep sessions and Settings available. Publish the next successful
        // refresh even when it matches the last value sent to older clients.
        this.lastFleetCost = null;
        this.lastFleetCostAt = 0;
        const snapshot = this.snapshot(Date.now(), null);
        onCaptured?.();
        return snapshot;
      }
      // A worker can span local midnight. Use the same reporting time for the
      // day check, the fleet strip and the Line in the first frame.
      now = Date.now();
      if (this.fleetLedgerCache?.dayStart === startOfLocalDay(now)) {
        const snapshot = this.snapshot(now);
        onCaptured?.();
        return snapshot;
      }
    }
  }

  private fleetCostNow(now = Date.now()): FleetCost | null {
    this.refreshFleetFigures(now, false);
    const cached = this.fleetLedgerCache;
    if (!cached || cached.dayStart !== startOfLocalDay(now)) return null;
    return this.composeFleetCost(cached.figures, now, this.fleetRead ? cached.at : now);
  }

  private composeFleetCost(figures: FleetLedgerFigures, now: number, updatedAt = now): FleetCost {
    return {
      ...figures,
      // Expired at READ, not on a timer: nothing then depends on a tick having fired,
      // and a snapshot served between recomputes is as honest as an emitted one.
      ...(this.perMergedPr === undefined ? {} : { perMergedPr: this.perMergedPr }),
      rateLimits: unexpiredRateLimits(this.latestRateLimits, now),
      lastKnownRateLimits: this.latestRateLimits,
      rateLimitSources: [...this.latestRateLimitSources.values()]
        .map((source) => ({ ...source, windows: source.windows.filter((w) => w.resetsAt === null || w.resetsAt * 1000 > now) }))
        .filter((source) => source.windows.length > 0),
      updatedAt,
    };
  }

  /** Take the cost dashboard's 7-day figure: undefined while it is off, null while it is not known. */
  setPerMergedPr(figure: FleetCost["perMergedPr"]): void {
    if (JSON.stringify(figure) === JSON.stringify(this.perMergedPr)) return;
    this.perMergedPr = figure;
    this.recomputeFleetCost(Date.now(), false);
  }

  /**
   * Recompute the fleet strip and emit only when a figure a human can see moved.
   *
   * BOTH `updatedAt`s are excluded on purpose, the strip's and the nested reading's -
   * they are timestamps, not figures, and each changes by construction. Including
   * either makes the suppression do nothing and puts an SSE frame on every browser for
   * a strip that hasn't moved: the strip's own on every sweep, forever, and the
   * reading's on every terminal render of every session, which is far worse.
   */
  private recomputeFleetCost(now = Date.now(), freshLedger = true): void {
    this.refreshFleetFigures(now, freshLedger);
    this.lastFleetCostAt = now;
    if (!this.fleetRead && this.fleetLedgerCache) this.publishFleetCost(this.composeFleetCost(this.fleetLedgerCache.figures, now));
  }

  private publishFleetCost(fleet: FleetCost): void {
    const same =
      this.lastFleetCost != null &&
      this.lastFleetCost.estimatedCostToday === fleet.estimatedCostToday &&
      this.lastFleetCost.estimatedBurnPerHour === fleet.estimatedBurnPerHour &&
      this.lastFleetCost.tokensToday === fleet.tokensToday &&
      this.lastFleetCost.prsToday === fleet.prsToday &&
      JSON.stringify(this.lastFleetCost.perMergedPr) === JSON.stringify(fleet.perMergedPr) &&
      // Compared through the same `JSON.stringify` shortcut `syncSessionsForCost` uses on
      // `SessionCost`, and for the same reason: the roles array is a handful of flat
      // records built in a fixed order by one SQL ORDER BY, so structural equality and
      // string equality coincide, and a hand-rolled comparator would be a third place the
      // shape has to be kept in step. Without this the strip would sit on a stale
      // automation line whenever the loops spent but the fleet did not.
      JSON.stringify(this.lastFleetCost.automation) === JSON.stringify(fleet.automation) &&
      rateLimitsDisplayEqual(this.lastFleetCost.rateLimits, fleet.rateLimits) &&
      rateLimitsDisplayEqual(this.lastFleetCost.lastKnownRateLimits ?? null, fleet.lastKnownRateLimits ?? null) &&
      rateLimitSourcesEqual(this.lastFleetCost.rateLimitSources, fleet.rateLimitSources);
    this.lastFleetCost = fleet;
    if (same) return;
    this.emitEvent({ type: "cost_fleet", fleet });
  }

  // ---- the Line ----

  /**
   * Gather every store the Line folds over and hand them to the pure builder.
   *
   * This method is the ONLY thing that knows where each input lives, which is what keeps
   * `line-summary.ts` free of the registry, the database and the clock. Two inputs come
   * from outside the registry - the task-source sweeper's in-memory status map and Foreman's
   * plan blob - and both are read exactly the way their existing owners are read
   * (`settings-status.ts` reads the same sweeper; `readyBacklog` takes the same plan), so
   * the strip cannot disagree with the settings dot or the board's "next up" marker.
   */
  lineSummaryNow(now = Date.now(), fleetCost = this.fleetCostNow(now)): LineSummary {
    const sources = getTaskSourcesConfig().sources;
    const status = new Map(taskSourceStatuses(sources).map((s) => [s.sourceId, s]));
    // Copilot, the system resident, runs out of sight, so the strip leaves its sessions and tasks
    // out, live or ended, just as the dashboard's fleet surfaces do (`Task.systemResident`).
    const hidden = new Set([...this.tasks.values()].filter((task) => task.systemResident).map((task) => task.id));
    return foldLineSummary({
      now,
      sessions: [...this.sessions.values()].filter((session) => !(session.task && hidden.has(session.task.id))),
      tasks: [...this.tasks.values()].filter((task) => !hidden.has(task.id)),
      backlogPlan: getBacklogPlan(),
      schedules: [...this.schedules.values()],
      taskSources: sources.map((source) => ({ source, status: status.get(source.id) })),
      workflowRuns: [...this.workflowRuns.values()],
      ensembles: [...this.ensembles.values()],
      pipelineCommissions: [...this.pipelineCommissions.values()],
      pipelineRuns: [...this.pipelineRuns.values()],
      // The same adoption buckets as `prsToday`, on a rolling seven-day cutoff.
      // A week rather than a day because "shipped" is the one stage whose emptiness on a
      // Monday morning would say nothing true about a fleet that shipped four things on
      // Friday.
      prsThisWeek: prsOpenedSince(now - SEVEN_DAY_MS),
      // Consumed exactly as the strip consumes it and never recomputed: `fleetCostNow` is
      // already the one answer to what today cost.
      cost: fleetCost,
    });
  }

  /**
   * Ask for a fold at the end of this event-loop turn.
   *
   * Every store mutation calls this; the coalescing is what makes that affordable. See
   * `lineRecomputeHandle` for why it is `setImmediate` and not a debounce.
   */
  private scheduleLineRecompute(): void {
    if (this.lineRecomputeHandle) return;
    this.lineRecomputeHandle = setImmediate(() => {
      this.lineRecomputeHandle = null;
      try {
        this.recomputeLineSummary();
      } catch (err) {
        // The one place this MUST be caught, and it is not defensiveness. Every other
        // recompute in this file runs inside its caller - an HTTP handler, an ingest - where
        // a throw becomes that request's 500. This one runs detached on the event loop, so
        // an uncaught throw is an uncaught exception and the daemon exits. The Line is a
        // strip of summary text; it must never be able to take the fleet down with it, so
        // it degrades to a stale strip and a log line, the way `pruneQueues` degrades.
        console.error("[registry] line summary fold failed:", err);
      }
    });
    this.lineRecomputeHandle.unref?.();
  }

  /**
   * Recompute the strip and emit only when a stage a human can read actually moved.
   *
   * Public so a test can fold synchronously instead of waiting on the coalescer, and so a
   * caller that has just finished a batch can settle it now. Idempotent either way: a
   * recompute that changes nothing emits nothing.
   */
  recomputeLineSummary(now = Date.now()): void {
    const line = this.lineSummaryNow(now);
    this.lastLineSummaryAt = now;
    const same = lineSummaryEqual(this.lastLineSummary, line);
    this.lastLineSummary = line;
    if (same) return;
    this.emitEvent({ type: "line_summary", line });
  }

  /**
   * Apply a passive runtime read (transcript for Claude, rollout for Codex). A
   * null read means "nothing found this tick" and is a no-op, so a briefly
   * unreadable file never clears a good reading. A fresh statusLine reading wins
   * over any passive source, so an installed forwarder is never downgraded.
   */
  applyRuntimeMeta(sessionId: string, read: RuntimeMetaRead | null, source: MetaSource): void {
    const s = this.sessions.get(sessionId);
    if (!s || !read) return;
    this.runtimeEffortRevisions.set(sessionId, read.effortRevision);
    const now = Date.now();
    const statusLineHasPrecedence =
      s.meta?.source === "statusline" &&
      source !== "statusline" &&
      now - s.meta.updatedAt < STATUSLINE_TTL_MS;
    const hasEffortFreshnessGuard = this.effortFreshnessGuards.has(sessionId);
    if (statusLineHasPrecedence && !hasEffortFreshnessGuard) {
      // The statusLine owns every field it reports. The advisor model is not one of them,
      // so the transcript still supplies it here.
      const advised = s.meta ? withAdvisorModel(s.meta, read.advisorModel) : s.meta;
      if (!s.effortBaselineReady || advised !== s.meta) {
        const next: Session = { ...s, meta: advised, effortBaselineReady: true };
        this.sessions.set(sessionId, next);
        this.emitSession(next);
      }
      return;
    }
    // An ACP transcript records the last answer, not the session's current controls.
    if (s.runtime === "sdk" && s.meta && capabilitiesFor(s.agent).effort?.driverOwnsEffort) {
      read = { ...read, modelId: s.meta.modelId ?? read.modelId, thinkingLevel: s.meta.thinkingLevel };
    }
    const guarded = this.guardEffortFreshness(
      sessionId,
      s.meta?.thinkingLevel ?? null,
      metaFromRead(read, source, now),
      s.agentSessionId,
      s.transcriptPath,
      source,
      read.effortRevision,
      null,
    );
    const reconciled = this.reconcileObservedEffort(
      sessionId,
      guarded.meta,
      s.agentSessionId,
      s.transcriptPath,
      source,
      read.effortRevision,
      null,
    );
    const meta = statusLineHasPrecedence && s.meta
      ? withAdvisorModel({ ...s.meta, thinkingLevel: reconciled.meta.thinkingLevel }, read.advisorModel)
      : reconciled.meta;
    const pendingEffort = this.reconcilePendingEffort(
      sessionId,
      meta,
      s.agentSessionId,
      s.transcriptPath,
      read.effortRevision,
    );
    const changed =
      !metaDisplayEqual(s.meta, meta) ||
      !s.effortBaselineReady ||
      s.pendingEffort !== pendingEffort;
    const next: Session = { ...s, meta, effortBaselineReady: true, pendingEffort };
    this.sessions.set(sessionId, next);
    if (changed) this.emitSession(next);
  }

  /** Publish the settled selection. Only drivers reporting live effort update the running header. */
  recordConfiguredModel(sessionId: string, model: string, effort?: ThinkingLevel | null): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.runtime !== "sdk") return;
    if (session.configuredModel === model && (effort === undefined ||
      (session.meta?.modelId === model && session.meta.thinkingLevel === effort))) return;
    const next = { ...session, configuredModel: model };
    if (effort !== undefined && session.meta) {
      next.meta = { ...session.meta, modelId: model, model: modelLabel(model), thinkingLevel: effort };
      next.effortBaselineReady = effort !== null || !!capabilitiesFor(session.agent).effort?.driverOwnsEffort;
    }
    this.sessions.set(sessionId, next);
    this.emitSession(next);
  }

  /**
   * Record a transcript-derived idle/working read for a live session, keyed by pane
   * token like a hook overlay so it survives the next discovery sweep. Consulted by
   * `mergeDiscovered` only when the session has no fresh hook. A null read (nothing
   * datable this tick) is a no-op, so a briefly unreadable file never clears a good
   * reading; a session with no pane key is skipped (nothing to type into anyway).
   *
   * The actual apply happens on the next discovery sweep (which rebuilds the card
   * from `passiveStateFor`), matching how hook overlays that arrive before discovery
   * take effect - the poller runs at the discovery cadence, so the lag is one tick.
   */
  applyPassiveActivity(session: Session, read: SessionActivityRead | null): void {
    if (!read) return;
    const key = sessionKey(session);
    if (!key) return;
    const discovered = this.discoveredIdentity.get(session.id);
    this.passiveStates.set(key, {
      sessionId: session.id,
      agentSessionId: discovered?.agentSessionId ?? session.agentSessionId,
      transcriptPath: discovered?.transcriptPath ?? session.transcriptPath,
      state: read.state,
      lastActivity: read.lastActivity,
      turnStartedAt: read.turnStartedAt,
      updatedAt: Date.now(),
    });
  }

  /** Apply cumulative unpriced usage from a passive harness source without touching the daily ledger. */
  applyPassiveUsage(sessionId: string, cost: SessionCost | null): void {
    if (!cost) return;
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const prev = session.cost;
    // A durable ledger summary outranks this cumulative tail convenience. The empty
    // pricing metadata is the signature of the passive Codex reading.
    if (prev && (prev.basis !== "unpriced" || prev.pricingModels.length > 0 || prev.pricingVersions.length > 0)) return;
    if (prev && prev.costUsd === null && prev.input === cost.input && prev.output === cost.output &&
        prev.cacheRead === cost.cacheRead && prev.reasoningOutput === cost.reasoningOutput) return;
    const next = { ...session, cost };
    this.sessions.set(sessionId, next);
    this.emitSession(next);
  }

  applyPassiveRateLimits(read: RateLimitSource | null): void {
    if (!read) return;
    const prev = this.latestRateLimitSources.get(read.source);
    if (prev && rateLimitSourceEqual(prev, read)) return;
    this.latestRateLimitSources.set(read.source, read);
    this.recomputeFleetCost(Date.now(), false);
  }

  /**
   * The hook overlay speaking for this session, if any.
   *
   * Scoped to the session's own harness on both lookups - see `HookOverlay.agent`. An
   * overlay left by a different agent is not a stale reading to be aged out, it is a
   * reading about someone else, so it is skipped rather than returned and TTL'd.
   */
  private overlayFor(s: Session): HookOverlay | undefined {
    const key = sessionKey(s);
    const byKey = key ? this.overlays.get(key) : undefined;
    if (byKey && byKey.agent === s.agent) return byKey;
    if (s.agentSessionId) {
      for (const o of this.overlays.values())
        if (o.agent === s.agent && o.agentSessionId === s.agentSessionId) return o;
    }
    return undefined;
  }

  /**
   * The transcript-derived state for this exact process + conversation.
   *
   * The map is pane-keyed so the reading survives ordinary discovery rebuilds, but a
   * pane is not identity: the terminal can replace its process, and `/clear` can replace
   * the rollout under the same process. Refuse either mismatch rather than confirming
   * the new card from the old occupant's lifecycle marker.
   */
  private passiveStateFor(s: Session): PassiveState | undefined {
    const key = sessionKey(s);
    const passive = key ? this.passiveStates.get(key) : undefined;
    if (!passive || passive.sessionId !== s.id) return undefined;
    const discovered = this.discoveredIdentity.get(s.id);
    const agentSessionId = discovered?.agentSessionId ?? s.agentSessionId;
    const transcriptPath = discovered?.transcriptPath ?? s.transcriptPath;
    if (passive.agentSessionId !== agentSessionId || passive.transcriptPath !== transcriptPath) {
      return undefined;
    }
    return passive;
  }

  /** Pickup evidence from this process and conversation, including a turn missed between polls. */
  passiveTurnStartedAt(session: Session): number | null {
    if (session.runtime !== "terminal") return null;
    const passive = this.passiveStateFor(session);
    if (!passive || Date.now() - passive.updatedAt >= OVERLAY_TTL_MS) return null;
    return passive.turnStartedAt ?? null;
  }

  private pruneOverlays(now: number): void {
    // Hook ingest sweeps every pane key, including sessionKey fallbacks. Cleanup is
    // TTL-based rather than tied to session eviction, so pre-discovery hooks age out too.
    for (const [k, o] of this.overlays)
      if (now - o.updatedAt > OVERLAY_TTL_MS) this.overlays.delete(k);
    for (const [k, p] of this.passiveStates)
      if (now - p.updatedAt > OVERLAY_TTL_MS) this.passiveStates.delete(k);
  }

  /**
   * Mark a session exited and start its eviction timer - the ONE way a session leaves.
   *
   * Extracted from `applyDiscovery`'s unseen loop so the supervisor's `exited` event runs
   * the identical sequence rather than a lookalike: exited state emitted first (the card
   * greys out immediately), then `remove` after the linger, which is what emits
   * `session_remove`. All three durable subscribers - `WorkflowManager` orphaning its
   * bindings, `TaskManager.reconcileTasksBoundTo` settling the task, and
   * `ReviewManager` orphaning the questions that session was blocked on - are keyed on that
   * event and on nothing else, so a second teardown path would be a session that disappears
   * from the dashboard while its task stays `running` forever.
   *
   * Idempotent by way of the timer: a session already on its way out keeps its original
   * deadline instead of having it pushed back by a repeat signal.
   */
  private beginEviction(s: Session, reason: "runtime_departed" | "retired"): void {
    if (this.exitTimers.has(s.id)) return;
    if (s.state !== "exited") {
      const exited: Session = { ...s, state: "exited" };
      this.sessions.set(s.id, exited);
      this.emitSession(exited);
    }
    const t = unref(setTimeout(() => this.remove(s.id, reason), EXIT_LINGER_MS));
    this.exitTimers.set(s.id, t);
    // AFTER the timer is armed, so the `exitTimers` guard above has already made this
    // once-per-eviction, and BEFORE `remove` can run, so a listener still finds the row it
    // wants to write to. Handed the current projection rather than `s`, which may be the
    // pre-exit copy.
    const current = this.sessions.get(s.id);
    if (current) this.emit("session_exit", current);
  }

  /** A voice resume can arrive while the hibernated SDK card still owns its id. */
  async waitForPendingEviction(id: string): Promise<void> {
    if (!this.exitTimers.has(id)) return;
    await new Promise<void>((resolve) => {
      const finish = () => {
        unsubscribe();
        clearTimeout(timer);
        resolve();
      };
      const unsubscribe = this.subscribe(event => {
        if (event.type === "session_remove" && event.id === id) finish();
      });
      // A rediscovered session may cancel eviction. Resume rechecks ownership in either case.
      const timer = setTimeout(finish, EXIT_LINGER_MS + 1000);
    });
  }

  private remove(id: string, reason: "runtime_departed" | "retired"): void {
    this.exitTimers.delete(id);
    this.prObservations.delete(id);
    // Per-repo observations are keyed `(session, repo)`, so one session leaves several. The
    // poller retracts them while the session lives; this is what stops a finished multi-repo
    // task's entries outliving the row that could ever read them again.
    for (const key of this.livePrs.keys()) {
      if (key.startsWith(repoPrTargetKey(id, ""))) this.livePrs.delete(key);
    }
    this.announcedPrs.delete(id);
    this.forgetRemoteTurns(id);
    this.hookSubagents.delete(id);
    this.discoveredIdentity.delete(id);
    this.checkedWarningHomes.delete(id);
    this.missionLaunchHomes.delete(id);
    this.clearSessionEffortTracking(id);
    this.permissionModeFreshnessGuards.delete(id);
    this.statusLineTimestamps.delete(id);
    this.driverDialogs.delete(id);
    for (const [credential, caller] of this.managedPipelineCallers) {
      if (caller.sessionId === id) this.managedPipelineCallers.delete(credential);
    }
    this.pipelineWorkspaceRefreshes.delete(id);
    this.pipelineWorkspaceResolvedKeys.delete(id);
    // Held until the ROW goes, not until the agent stopped - see `retroCorrections`. This is
    // where "the row goes", so this is where it is forgotten.
    this.retroCorrections.delete(id);
    this.retroStartedIds().delete(id);
    this.retroStartUnwritten.delete(id);
    try {
      // A retro task that is still going keeps its start: its review waits on the person, and the band finds the
      // retro through this row when the worker's own row is gone. A finished one is forgotten with the worker.
      const linked = retroTaskIdForSession(id);
      if (!linked || isTerminalTask(this.tasks.get(linked)?.status ?? "done")) forgetRetroStarted(id);
    } catch (err) {
      console.error("[retro] could not forget a started retro for", id, err);
    }
    this.sdkLaunchTasks.delete(id);
    this.promptReporters.delete(id);
    const leaving = this.sessions.get(id);
    if (leaving?.managedEpisode) managedDeparture(id);
    if (!this.sessions.delete(id)) return;
    this.sessionControlGrants.delete(id);
    this.sessionControlRequests.delete(id);
    this.emitEvent({ type: "session_remove", id, reason });
    // Eviction is the INSTANT a queue becomes orphaned - `orphanedQueueFor` derives
    // liveness from this very map - so no sibling's hint is right until this runs.
    // Waiting for the next sweep to notice isn't enough on its own either: the card
    // that should show the hint is typically an idle session at the same cwd, which
    // is exactly the case where nothing else about it moves.
    this.syncAllOrphanHints();
    // The session is gone for good, so a wait it declared ends with it: the wake source it
    // named was its own command, monitor or wakeup, presumed gone with the process. Here and
    // not on its `exited` reading, which an eviction a later sweep cancels also emits. Kept
    // when another live session still holds the key, as a rotation or a resumed process does.
    // Last, and never able to stop the removal above: a wait that cannot be cleared stays
    // stored, and is pruned once its session has been gone past the grace.
    if (leaving) {
      const key = noteKeyFor(leaving);
      const held = [...this.sessions.values()].some((other) => other.state !== "exited" && noteKeyFor(other) === key);
      if (!held) {
        spokenLedger.forgetConversation(key);
        this.tryClearAwaitingKey(key, id, "exit", undefined, Date.now());
      }
    }
  }

  private reconcileObservedEffort(
    sessionId: string,
    meta: SessionMeta,
    agentSessionId: string | null,
    transcriptPath: string | null,
    source: MetaSource,
    effortRevision: string | null,
    statusLineTimestamp: number | null,
  ): { meta: SessionMeta; rejectedStatusLineEffort: boolean } {
    const observed = this.observedEfforts.get(sessionId);
    if (!observed) return { meta, rejectedStatusLineEffort: false };
    const identityChanged =
      (observed.agentSessionId !== null && agentSessionId !== null && agentSessionId !== observed.agentSessionId) ||
      (observed.transcriptPath !== null && transcriptPath !== null && transcriptPath !== observed.transcriptPath);
    if (identityChanged) {
      this.observedEfforts.delete(sessionId);
      return { meta, rejectedStatusLineEffort: false };
    }
    const freshStatusLine =
      source !== "statusline" ||
      (statusLineTimestamp !== null &&
        statusLineTimestamp > observed.verifiedAt &&
        (observed.statusLineTimestamp === null || statusLineTimestamp > observed.statusLineTimestamp));
    if (!freshStatusLine) {
      return {
        meta: { ...meta, thinkingLevel: observed.effort },
        rejectedStatusLineEffort: source === "statusline",
      };
    }
    if (
      meta.modelId !== observed.modelId ||
      meta.thinkingLevel === observed.effort ||
      (meta.thinkingLevel !== null &&
        (meta.thinkingLevel !== observed.previous ||
          source === "statusline" ||
          isLaterEffortRevision(observed.effortRevision, effortRevision)))
    ) {
      this.observedEfforts.delete(sessionId);
      return { meta, rejectedStatusLineEffort: false };
    }
    observed.agentSessionId ??= agentSessionId;
    observed.transcriptPath ??= transcriptPath;
    return {
      meta: { ...meta, thinkingLevel: observed.effort },
      rejectedStatusLineEffort: false,
    };
  }

  /**
   * Decide what an accepted-but-unapplied effort is worth in the light of one passive read.
   *
   * The question is never "is this read newer" - the active turn refreshes
   * `SessionMeta.updatedAt` on every `token_count` and every one of those reads describes
   * the OLD level. It is "has a turn STARTED since the selection was accepted", and the
   * only thing that answers it is a `turn_context` record: Codex appends one per turn and
   * `effortRevision` is its ISO timestamp. A read carrying a later one has seen the next
   * turn begin, so its own effort settles the promise either way - kept, and the card's
   * level has already caught up; or contradicted (a terminal `/model`, a config change, a
   * harness that refused), and holding the selection longer would be the same lie the
   * pending projection exists to avoid.
   *
   * A model change retires it without waiting: effort levels are a fact about the model,
   * so a selection made for the old one is not a promise about the new one.
   */
  private reconcilePendingEffort(
    sessionId: string,
    meta: SessionMeta,
    agentSessionId: string | null,
    transcriptPath: string | null,
    effortRevision: string | null,
  ): ThinkingLevel | null {
    const pending = this.pendingEfforts.get(sessionId);
    if (!pending) return null;
    const identityChanged =
      (pending.agentSessionId !== null &&
        agentSessionId !== null &&
        agentSessionId !== pending.agentSessionId) ||
      (pending.transcriptPath !== null &&
        transcriptPath !== null &&
        transcriptPath !== pending.transcriptPath);
    const modelChanged =
      pending.modelId !== null && meta.modelId !== null && meta.modelId !== pending.modelId;
    if (!identityChanged && !modelChanged && !turnRanSince(pending, effortRevision)) {
      return pending.effort;
    }
    this.pendingEfforts.delete(sessionId);
    return null;
  }

  private guardEffortFreshness(
    sessionId: string,
    currentEffort: ThinkingLevel | null,
    meta: SessionMeta,
    agentSessionId: string | null,
    transcriptPath: string | null,
    source: MetaSource,
    effortRevision: string | null,
    statusLineTimestamp: number | null,
  ): { meta: SessionMeta; rejectedStatusLineEffort: boolean } {
    const guard = this.effortFreshnessGuards.get(sessionId);
    if (!guard) return { meta, rejectedStatusLineEffort: false };
    const identityChanged =
      (guard.agentSessionId !== null && agentSessionId !== null && agentSessionId !== guard.agentSessionId) ||
      (guard.transcriptPath !== null && transcriptPath !== null && transcriptPath !== guard.transcriptPath);
    if (identityChanged) {
      this.effortFreshnessGuards.delete(sessionId);
      return { meta, rejectedStatusLineEffort: false };
    }
    const fresh = source === "statusline"
      ? statusLineTimestamp !== null &&
        statusLineTimestamp > guard.verifiedAt &&
        (guard.statusLineTimestamp === null || statusLineTimestamp > guard.statusLineTimestamp)
      : isLaterEffortRevision(guard.effortRevision, effortRevision);
    if (!fresh) {
      return {
        // This reading has not proved it is newer than the setting we just verified.
        // Its model is as stale as its effort: keeping one but not the other lets the
        // reconciliation below treat the stale model id as a real model change and
        // discard the verified observation.
        meta: { ...meta, model: guard.model, modelId: guard.modelId, thinkingLevel: currentEffort },
        rejectedStatusLineEffort: source === "statusline",
      };
    }
    if (meta.modelId !== guard.modelId) this.effortFreshnessGuards.delete(sessionId);
    return { meta, rejectedStatusLineEffort: false };
  }

  private clearEffortTrackingOnRebind(previous: Session, next: Session): boolean {
    const rebound =
      (previous.agentSessionId !== null &&
        next.agentSessionId !== null &&
        previous.agentSessionId !== next.agentSessionId) ||
      (previous.transcriptPath !== null &&
        next.transcriptPath !== null &&
        previous.transcriptPath !== next.transcriptPath);
    if (rebound) {
      this.clearSessionEffortTracking(next.id);
      this.permissionModeFreshnessGuards.delete(next.id);
      next.effortBaselineReady = false;
      next.pendingEffort = null;
    }
    return rebound;
  }

  private clearSessionEffortTracking(sessionId: string): void {
    this.observedEfforts.delete(sessionId);
    this.runtimeEffortRevisions.delete(sessionId);
    this.effortFreshnessGuards.delete(sessionId);
    // A promise made to one conversation says nothing about the next one, and the
    // baseline it was measured against is going with it.
    this.pendingEfforts.delete(sessionId);
  }

  // ---- reviews (used by phase 3) ----

  /**
   * Pending reviews this session's agent has stopped on: one it waits on inside a tool call, or a
   * filed plan form (`isFiledGate`), which is a gate though its call returned. A message-mode
   * question is counted by `countOpenQuestions` instead, so every reader of
   * `pendingReviews` keeps the meaning it has always had: an agent stopped on the operator. That
   * is what turns a filed plan form's session amber and counts it in "to answer" from filing.
   */
  private countPending(sessionId: string): number {
    let n = 0;
    for (const r of this.reviews.values())
      if (
        r.sessionId === sessionId
        && r.status === "pending"
        && !agentKeepsWorking(r)
        && this.reviewStillApplies(r)
        && !this.isReviewDismissed(r)
      ) n++;
    return n;
  }

  /** Whether this review is currently dismissed in `attention_dismissals` at its active occurrence. */
  private isReviewDismissed(review: ReviewItem): boolean {
    return isReviewDismissedByMap(review, this.reviewDismissals);
  }

  /**
   * Whether a review's request still applies: false for a Goal amendment or an intent card that went
   * inactive (superseded, its flag turned off). The one answer `countPending` and the headless inbox
   * share, so neither shows a request the dashboard no longer asks for.
   */
  reviewStillApplies(review: ReviewItem): boolean {
    return !isInactiveGoalAmendment(this, review) && !isInactiveIntentProposal(this, review);
  }

  /** Recheck the current card and publish its stale notice once, independent of model work.
   * An answer publishing its own Goal change is already committed and about to settle. */
  refreshIntentProposalApplicability(review: ReviewItem, expected?: IntentPair): boolean {
    if (!review.intentProposal || review.status !== "pending" || review.id === this.publishingCommittedReview
      || this.reviews.get(review.id) !== review || review.intentProposal.summaryState === "stale") return false;
    if (expected && !sameIntentPair(review.intentProposal, expected)) return false;
    if (this.reviewStillApplies(review)) return true;
    this.publishIntentSummary(review, { summaryState: "stale" });
    return false;
  }

  /**
   * The pending reviews a person can still act on, optionally narrowed to one session: `pendingReviews`
   * without the inactive daemon-filed cards. A question an agent asked while it kept working is kept,
   * because it is still a real question (`countOpenQuestions` counts it the same way).
   */
  actionablePendingReviews(sessionId?: string): ReviewItem[] {
    return this.pendingReviews(sessionId).filter(
      (review) => this.reviewStillApplies(review) && !this.isReviewDismissed(review),
    );
  }

  /** Pending questions filed by an agent that kept working (`agentKeepsWorking`). Snoozed and dismissed ones excluded. */
  private countOpenQuestions(sessionId: string): number {
    let n = 0;
    for (const r of this.reviews.values())
      if (
        r.sessionId === sessionId
        && r.status === "pending"
        && agentKeepsWorking(r)
        && !this.isReviewDismissed(r)
      ) n++;
    return n;
  }

  /**
   * Filed plan forms the operator snoozed (`Session.snoozedPlanForms`): its agent is still stopped
   * on each, though none is amber or counted in "to answer".
   */
  private countSnoozedPlanForms(sessionId: string): number {
    let n = 0;
    for (const r of this.reviews.values())
      if (r.sessionId === sessionId && r.status === "snoozed" && isFiledGate(r)) n++;
    return n;
  }

  /**
   * Whether an outstanding `request_input` question or filed plan form holds this session's completion: prompted
   * completion, workflow resumption and automatic evidence preparation refuse while it does.
   *
   * Read from the reviews themselves, not from the bucket, because a snoozed question turns
   * nothing amber and must hold completion all the same. Not conditional on session state: the
   * gates already refuse a working session, so in practice this decides the outcome once the
   * session has stopped. A resident has no completion to hold (`questionHoldsCompletion`).
   */
  completionHeldByQuestion(session: Pick<Session, "id" | "task">): boolean {
    if (session.task?.kind === "resident") return false;
    return this.outstandingReviews(session.id).some((review) => questionHoldsCompletion(review)
      && !isInactiveGoalAmendment(this, review) && !isInactiveIntentProposal(this, review));
  }

  /** Make the whole committed batch visible before synchronous listeners can answer any member. */
  upsertReviews(reviews: ReviewItem[]): void {
    const stored = reviews.map(review => this.storeReview(review));
    for (const review of stored) {
      if (this.reviews.get(review.id) === review) this.publishReview(review);
    }
  }

  upsertReview(review: ReviewItem): void {
    this.publishReview(this.storeReview(review));
  }

  /** A matching pair can still belong to an obsolete objective, especially before the restore scan. */
  setIntentSummary(id: string, expected: IntentPair, state: IntentSummaryUpdate): boolean {
    const current = this.reviews.get(id);
    if (!current || !this.refreshIntentProposalApplicability(current, expected)) return false;
    this.publishIntentSummary(current, state);
    return true;
  }

  /** Disabling the feature cancels work without making the pending proposal permanently stale. */
  cancelIntentSummary(id: string, expected: IntentPair): void {
    const current = this.reviews.get(id);
    if (current?.status !== "pending" || current.intentProposal?.summaryState !== "loading"
      || !sameIntentPair(current.intentProposal, expected)) return;
    this.publishIntentSummary(current, {});
  }

  /** Presentation only. Re-filing a question here would clear a new wait and notify voice again. */
  private publishIntentSummary(current: ReviewItem, state: Pick<IntentProposalDetails, "summary" | "summaryState">): void {
    if (!current.intentProposal) return;
    const { summary, summaryState } = state;
    const review = { ...current, intentProposal: { ...current.intentProposal, summary, summaryState } };
    this.reviews.set(current.id, review);
    this.emitEvent({ type: "review_upsert", review });
  }

  private storeReview(review: ReviewItem): ReviewItem {
    const previous = this.reviews.get(review.id);
    // Database reloads (including joined alternatives) omit the in-memory comparison.
    // Carry it across only for the same pair of texts, never onto a replacement draft.
    const before = previous?.intentProposal;
    const next = review.intentProposal;
    if (before && next) {
      const same = previous.status === "pending" && review.status === "pending" && sameIntentPair(before, next);
      review = { ...review, intentProposal: {
        ...next,
        summary: same ? before.summary : undefined,
        summaryState: same ? before.summaryState : undefined,
      } };
    }
    this.reviews.set(review.id, review);
    if (this.voiceRouter && review.kind === "input" && featureEnabled(VOICE_FLAG)) {
      this.voiceRouter.observeQuestion(review, previous);
    }
    return review;
  }

  private publishReview(review: ReviewItem): void {
    // Keep the question visible until its session stops counting it. Otherwise a window
    // rendering between events substitutes a "Waiting on you" row for the last answer
    // and the inbox moves to that row instead of closing. Filing uses the reverse order.
    if (review.status !== "pending") {
      this.voiceRouter?.reviewSettled(review.id);
      try {
        this.refreshPendingCount(review.sessionId);
      } finally {
        // A synchronous session subscriber may already have published a newer revision.
        if (this.reviews.get(review.id) === review) this.emitEvent({ type: "review_upsert", review });
      }
      return;
    }
    try {
      this.emitEvent({ type: "review_upsert", review });
    } finally {
      this.refreshPendingCount(review.sessionId);
    }
    // A pending question for the operator must never sit behind a declared wait: the session
    // is asking now, so the wait ends and the question reads as what it is.
    // Never able to stop the question being published: a failed clear is logged, and the wait is
    // left to its own deadline.
    if (review.kind === "input" && review.sessionId && !isWorkflowRunCard(review)) {
      try {
        this.clearAwaiting(review.sessionId, "input");
      } catch (err) {
        console.error(`[registry] could not end the wait of session ${review.sessionId} for its question:`, err);
      }
    }
  }

  /**
   * Adopt `ReportManager`'s current state of one report and tell every window. A read or
   * replaced report leaves the cache; its event still goes out, so a window drops it from the
   * inbox.
   */
  upsertReport(report: ReportItem): void {
    if (reportToRead(report)) this.reports.set(report.id, report);
    else this.reports.delete(report.id);
    this.emitEvent({ type: "report_upsert", report });
  }

  /** Every report waiting to be read, as the snapshot carries them. */
  reportsToRead(): ReportItem[] {
    return [...this.reports.values()];
  }

  /** Replace the muted authors and tell every window. */
  setReportMutes(mutes: readonly ReportMute[]): void {
    this.reportMutes = [...mutes];
    this.emitEvent({ type: "report_mutes", mutes: [...mutes] });
  }

  /** The muted report authors, as the snapshot carries them. */
  listReportMutes(): ReportMute[] {
    return [...this.reportMutes];
  }

  /** Adopt `ReplyManager`'s newly filed Reply and tell every window. Only that owner calls it. */
  upsertVoiceReply(reply: VoiceReplyItem): void {
    this.voiceReplies.set(reply.id, reply);
    this.emitEvent({ type: "voice_reply_upsert", reply });
  }

  /** A Reply left the inbox (handled or expired): tell every window. Only `ReplyManager` calls it. */
  removeVoiceReply(id: string, reason?: ReplyRemovalReason): void {
    this.voiceReplies.delete(id);
    this.emitEvent(reason ? { type: "voice_reply_remove", id, reason } : { type: "voice_reply_remove", id });
  }

  /** Publish a bounded content-free Reply storage failure. Only `ReplyManager` calls it. */
  upsertVoiceReplyFailure(failure: VoiceReplyDeliveryFailure): void {
    if (!this.voiceReplyDeliveryFailures.has(failure.id) && this.voiceReplyDeliveryFailures.size >= MAX_REPLY_DELIVERY_FAILURES) {
      const oldest = this.voiceReplyDeliveryFailures.keys().next().value;
      if (oldest !== undefined) this.removeVoiceReplyFailure(oldest);
    }
    this.voiceReplyDeliveryFailures.set(failure.id, failure);
    this.emitEvent({ type: "voice_reply_delivery_failure_upsert", failure });
  }

  /** Clear one Reply storage failure notice. Only `ReplyManager` calls it. */
  removeVoiceReplyFailure(id: string): boolean {
    if (!this.voiceReplyDeliveryFailures.delete(id)) return false;
    this.emitEvent({ type: "voice_reply_delivery_failure_remove", id });
    return true;
  }

  /** Clear every Reply storage failure notice. Only `ReplyManager` calls it. */
  clearVoiceReplyFailures(): void {
    for (const id of this.voiceReplyDeliveryFailures.keys()) this.removeVoiceReplyFailure(id);
  }

  /** Current content-free Reply storage failures, oldest first. */
  voiceReplyDeliveryFailuresNow(): VoiceReplyDeliveryFailure[] {
    return [...this.voiceReplyDeliveryFailures.values()];
  }

  /** The feature turned off: every listed Reply leaves every window, and the mutes with them. */
  clearVoiceReplies(): void {
    // Deleting the entry being visited is safe while iterating a Map.
    for (const id of this.voiceReplies.keys()) this.removeVoiceReply(id, "disabled");
    this.clearVoiceReplyFailures();
    if (this.replyMutes.length) this.setReplyMutes([]);
  }

  /** Every filed Reply not yet handled, as the snapshot carries them. */
  voiceRepliesNow(): VoiceReplyItem[] {
    return [...this.voiceReplies.values()];
  }

  /** Replace the muted Reply speakers and tell every window. Only `ReplyManager` calls it. */
  setReplyMutes(mutes: readonly ReplyMute[]): void {
    this.replyMutes = [...mutes];
    this.emitEvent({ type: "reply_mutes", mutes: [...mutes] });
  }

  /** The muted Reply speakers, as the snapshot carries them. */
  listReplyMutes(): ReplyMute[] {
    return [...this.replyMutes];
  }

  /** Publish a validated automatic Inbox Reply summary (`InboxSummaryScheduler` only). */
  upsertInboxReplySummary(summary: InboxReplyGroupSummary): boolean {
    if (summary.generation < this.inboxReplySummaryGeneration) return false;
    const bytes = new TextEncoder().encode(JSON.stringify(summary)).byteLength;
    if (bytes > INBOX_SUMMARY_MAX_RESULT_BYTES) return false;
    if (summary.generation > this.inboxReplySummaryGeneration) {
      this.inboxReplySummaryGeneration = summary.generation;
    }
    if (!this.inboxReplySummaries.has(summary.groupKey) && this.inboxReplySummaries.size >= INBOX_SUMMARY_MAX_CACHED_GROUPS) {
      const oldest = this.inboxReplySummaries.keys().next().value;
      if (oldest !== undefined) this.inboxReplySummaries.delete(oldest);
    }
    this.inboxReplySummaries.set(summary.groupKey, summary);
    this.inboxReplySummaryReasons.delete(summary.groupKey);
    this.emitEvent({ type: "inbox_reply_summary_upsert", summary });
    return true;
  }

  /** Invalidate one group's derived AI summary and optionally record a safe local fallback reason. */
  removeInboxReplySummary(groupKey: string, generation: number, reason?: InboxSummaryFallbackReason): boolean {
    if (generation < this.inboxReplySummaryGeneration) return false;
    if (generation > this.inboxReplySummaryGeneration) {
      this.inboxReplySummaryGeneration = generation;
    }
    const hadSummary = this.inboxReplySummaries.delete(groupKey);
    const prevReason = this.inboxReplySummaryReasons.get(groupKey);
    if (reason) {
      if (!this.inboxReplySummaryReasons.has(groupKey) && this.inboxReplySummaryReasons.size >= INBOX_SUMMARY_MAX_CACHED_GROUPS) {
        const oldest = this.inboxReplySummaryReasons.keys().next().value;
        if (oldest !== undefined) this.inboxReplySummaryReasons.delete(oldest);
      }
      this.inboxReplySummaryReasons.set(groupKey, reason);
    } else {
      this.inboxReplySummaryReasons.delete(groupKey);
    }
    if (!hadSummary && prevReason === reason) return false;
    this.emitEvent(
      reason
        ? { type: "inbox_reply_summary_remove", groupKey, generation, reason }
        : { type: "inbox_reply_summary_remove", groupKey, generation },
    );
    return true;
  }

  /** Clear all derived Inbox Reply summaries and advance the generation fence. */
  clearInboxReplySummaries(generation: number): void {
    const nextGen = Math.max(this.inboxReplySummaryGeneration, generation);
    const hadAny = this.inboxReplySummaries.size > 0 || this.inboxReplySummaryReasons.size > 0 || nextGen !== this.inboxReplySummaryGeneration;
    this.inboxReplySummaryGeneration = nextGen;
    this.inboxReplySummaries.clear();
    this.inboxReplySummaryReasons.clear();
    if (hadAny) {
      this.emitEvent({ type: "inbox_reply_summaries_clear", generation: nextGen });
    }
  }

  /** Bounded snapshot of current derived Inbox Reply summaries and safe fallback reason codes. */
  inboxReplySummarySnapshot(): InboxReplySummarySnapshot {
    return {
      generation: this.inboxReplySummaryGeneration,
      summaries: [...this.inboxReplySummaries.values()],
      reasons: Object.fromEntries(this.inboxReplySummaryReasons.entries()),
    };
  }

  /** Notify in-process listeners (e.g. `InboxSummaryScheduler`) that a session was reset via `resetSession`. */
  noteSessionReset(sessionId: string): void {
    this.emit("session_reset", sessionId);
  }

  getReview(id: string): ReviewItem | undefined {
    return this.reviews.get(id);
  }

  /**
   * Every review still awaiting a human, optionally narrowed to one session.
   *
   * The read half of the map `ReviewManager` decides over - the registry stores, the
   * manager decides, the same split `session_remove` makes. Its two callers are that
   * manager's eviction halves, which have to ask "what is still outstanding for a session
   * that has gone?" and "which of these is bound to nothing at all?" without either
   * reaching into this map or re-querying SQLite for rows already held here.
   */
  pendingReviews(sessionId?: string): ReviewItem[] {
    const out: ReviewItem[] = [];
    for (const r of this.reviews.values()) {
      if (r.status !== "pending") continue;
      if (sessionId !== undefined && r.sessionId !== sessionId) continue;
      out.push(r);
    }
    return out;
  }

  /** A filed plan still gates completion, but its agent can receive an addressed message. */
  hasPendingReviewCall(sessionId: string): boolean {
    if (!this.sessions.has(sessionId)) return false;
    // A daemon-filed card (a Goal amendment or an intent card) waits in no call: its session keeps working.
    // Reads `pendingReviews` directly rather than `Session.pendingReviews` so an Inbox-dismissed
    // call-mode review is still recognized as holding an active tool call.
    return this.pendingReviews(sessionId).some(review => review.waitMode !== "message" && !review.goalAmendment
      && !isIntentProposalReview(review) && this.reviewStillApplies(review));
  }

  /**
   * Every review still unanswered, optionally narrowed to one session: the pending ones and the
   * ones the operator snoozed. What the eviction halves settle, because a session that has gone
   * can hear neither kind of answer.
   */
  outstandingReviews(sessionId?: string): ReviewItem[] {
    const out: ReviewItem[] = [];
    for (const r of this.reviews.values()) {
      if (r.status !== "pending" && r.status !== "snoozed") continue;
      if (sessionId !== undefined && r.sessionId !== sessionId) continue;
      out.push(r);
    }
    return out;
  }

  /** Every question the operator chose "Remind me later" on that has not yet come back. */
  snoozedReviews(): ReviewItem[] {
    const out: ReviewItem[] = [];
    for (const r of this.reviews.values()) if (r.status === "snoozed") out.push(r);
    return out;
  }

  /**
   * Every review this daemon holds for one session, settled ones included.
   *
   * Workflow commands read the operator's answer. Voice routing also needs questions
   * that settled after the operator started speaking.
   */
  reviewsFor(sessionId: string): ReviewItem[] {
    const out: ReviewItem[] = [];
    for (const r of this.reviews.values()) if (r.sessionId === sessionId) out.push(r);
    return out;
  }

  private refreshAllPendingCounts(): void {
    for (const id of this.sessions.keys()) this.refreshPendingCount(id);
  }

  private refreshPendingCount(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    const n = this.countPending(sessionId);
    const open = this.countOpenQuestions(sessionId);
    const snoozedPlans = this.countSnoozedPlanForms(sessionId);
    // Every count in one `session_upsert`, so no frame shows a question counted twice or not at
    // all, and a plan form snoozed or brought back never leaves its session unheld for a frame.
    if (s.pendingReviews !== n || s.openQuestions !== open || (s.snoozedPlanForms ?? 0) !== snoozedPlans) {
      const next = { ...s, pendingReviews: n, openQuestions: open, snoozedPlanForms: snoozedPlans };
      this.sessions.set(sessionId, next);
      this.emitSession(next);
    }
  }

  // ---- tasks (dispatch, phase: agents) ----

  getTask(id: string): Task | undefined {
    return this.tasks.get(id);
  }

  private reconcileSessionDependencies(session: Session, match: PrMatch | null, at: number): void {
    for (const task of Array.from(this.tasks.values())) {
      let changed = false;
      const dependencies = task.dependencies.map((dependency) => {
        if (dependency.type === "plan") return dependency;
        if (
          dependency.type !== "session" ||
          dependency.sessionId !== session.id ||
          dependency.satisfiedAt !== null
        ) {
          return dependency;
        }
        if (
          !match ||
          dependency.episodeId === null ||
          dependency.agentSessionId === null ||
          dependency.episodeId !== match.episodeId
        ) {
          return dependency;
        }
        if (dependency.prUrl !== null) {
          if (match.url !== dependency.prUrl) return dependency;
        }
        const branch = match.branch;
        const agentSessionId = match.agentSessionId;
        const prUrl = dependency.prUrl ?? match.url;
        if (
          branch === dependency.branch &&
          agentSessionId === dependency.agentSessionId &&
          prUrl === dependency.prUrl
        ) {
          return dependency;
        }
        changed = true;
        return { ...dependency, branch, agentSessionId, prUrl };
      });
      if (changed) this.upsertTask({ ...task, dependencies, updatedAt: at }, true);
    }
  }

  listTasks(): Task[] {
    return [...this.tasks.values()];
  }

  /**
   * True when a terminal task's resources passed to the session's CURRENT work rather
   * than being stranded by an outcome the session predates.
   *
   * An episode rollover - the agent restarts under a new session id - invalidates task
   * ownership in the same transaction that opens the new episode, so the two share a
   * timestamp. The session still holding the worktree there is the live agent that never
   * stopped working, not a leftover squatter, and it is the only session that can ever
   * hold those resources: the rollover cleared `sessionId` too, so nothing can reconcile
   * the task back to it and no "clean up" exists that does not kill the running agent.
   *
   * A session whose work began BEFORE the outcome is the case the barrier is for - the
   * operator cancelled a task, teardown failed, and the resources it named are still on
   * disk under an agent nobody meant to keep talking to.
   *
   * The task keeps naming its resources either way, deliberately: `reconcileOnStartup`
   * reclaims the worktree once the agent's home is gone, so clearing them here to settle
   * the barrier would leak the lease instead.
   *
   * Prompt delivery and SDK restoration share this ownership boundary. Handing the agent
   * a DIFFERENT task is a separate question - `assign` still refuses, because reusing an
   * agent whose last outcome left
   * resources behind is exactly the reset it is guarding.
   */
  outcomePrecedesSessionWork(task: Task, sessionId: string): boolean {
    if (task.completedAt === null) return false;
    const episode = sessionWorkEpisodeFor(sessionId);
    return episode !== null && episode.startedAt >= task.completedAt;
  }

  taskResourceOwnerForSession(
    sessionId: string,
    status?: Task["status"],
    accept: (task: Task) => boolean = () => true,
  ): Task | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;
    const homeNames = terminalHomeNames(session);
    const resourceIds = terminalResourceIds(session);
    return this.listTasks().find((task) =>
      (status === undefined || task.status === status) &&
      (Boolean(task.worktreePath) || Boolean(task.homeName)) &&
      (task.sessionId === sessionId ||
        (task.terminalResourceId !== null && resourceIds.has(task.terminalResourceId)) ||
        (Boolean(session.cwd) && task.worktreePath === session.cwd) ||
        (task.homeName !== null && homeNames.has(task.homeName))) &&
      accept(task)
    );
  }

  /**
   * Why nothing may be delivered to this session right now, or null.
   *
   * Two refusals, and they answer different questions. The first is about RESOURCES a
   * cancelled task still holds. The second is about a session that has been FINISHED WITH:
   * when Foreman concludes a recurring mission run set to complete automatically, the task is
   * done and its agent is owed a close, and a prompt arriving in that window is exactly the
   * failure that boundary exists to remove - it reopened work the operator had seen finish and
   * kept a mission's session alive across its own next occurrence.
   *
   * Reading the durable ledger rather than any in-memory flag is what makes the refusal
   * survive the restart the closure itself survives, and it costs one indexed lookup on a
   * table that is normally empty.
   */
  promptResourceBlockerForSession(sessionId: string): string | null {
    const heldSession = this.getSession(sessionId);
    if (managedRestoreState(sessionId) === "ending") return "This managed session is being closed";
    if (heldSession && transferHold(heldSession)) return transferHold(heldSession);
    // The operator's pause, pending or frozen: nothing new is typed into a paused session.
    // Every scheduler that should HOLD rather than fail asks `session.pause` itself first;
    // this is the backstop for every path that only asks here.
    if (heldSession?.pause) return PAUSED_SESSION_REASON;
    const closing = taskSessionClosureForSession(sessionId);
    if (closing) {
      const task = this.tasks.get(closing.taskId);
      return `this session's task was completed${task ? ` (${task.title})` : ""} and the session is being closed - dispatch a new agent for follow-up work`;
    }
    const owner = this.taskResourceOwnerForSession(
      sessionId,
      "cancelled",
      (task) => !this.outcomePrecedesSessionWork(task, sessionId),
    );
    return owner
      ? `this session still holds resources for ${owner.title} - clean up that cancelled task before sending new work`
      : null;
  }

  /** Persist + broadcast a task, and refresh any session bound to it. */
  upsertTask(task: Task, deferDependencyCleanup = false): void {
    this.publishTask(task, dbUpsertTask(task), deferDependencyCleanup);
  }

  /**
   * Persist several tasks in ONE SQLite transaction, then broadcast each.
   *
   * The bulk edit's write. Every row lands or none does, so a failure halfway through a
   * selection cannot leave some cards edited and the rest not. Broadcasting waits until
   * the commit, so no dashboard is shown a row that was then rolled back.
   */
  upsertTasks(tasks: readonly Task[]): void {
    const displaced = inTransaction(() => tasks.map((task) => dbUpsertTask(task)));
    tasks.forEach((task, i) => this.publishTask(task, displaced[i] ?? [], false));
  }

  /**
   * Broadcast a task that has ALREADY been persisted, without writing it again.
   *
   * The one caller is restart settlement, which has to commit the task row and the adoption
   * of its retention deadline in a single SQLite transaction (see
   * `settleTaskWithRetentionAdoption`). Publishing through `upsertTask` afterwards would
   * re-write the row outside that transaction - harmless for the row itself, but it would
   * also re-derive `automaticCleanup` and re-run the displacement query for a write that
   * already happened, which is exactly the kind of duplicate the transaction exists to avoid.
   *
   * `displaced` is what the transaction's own `upsertTask` returned, so the in-memory
   * unbinding of any session pointer this write moved still happens.
   */
  publishPersistedTask(task: Task, displaced: readonly string[]): void {
    this.publishTask(task, displaced, false);
  }

  /**
   * Where a dispatching task's `provisioning` comes from; null until a dispatcher sets one.
   */
  private taskProvisioningSource: ((task: Task) => TaskProvisioning | null) | null = null;

  /**
   * Name what a dispatching task's `provisioning` is derived from: the worktree manager's
   * claim registry, as the dispatcher reads it. The registry never imports the manager.
   */
  setTaskProvisioningSource(source: (task: Task) => TaskProvisioning | null): void {
    this.taskProvisioningSource = source;
  }

  /**
   * A task with its derived `provisioning` recomputed. Only a dispatching task can be waiting
   * on a claim, and a task that is not carries no `provisioning` key at all, so every other
   * task's payload is exactly what it was. A value carried in by spreading an earlier snapshot
   * is never trusted: it is read again here, on every publish.
   */
  private withProvisioning(task: Task): Task {
    const provisioning = task.status === "dispatching" ? this.taskProvisioningSource?.(task) ?? null : null;
    if (provisioning) return { ...task, provisioning };
    if (task.provisioning === undefined) return task;
    const { provisioning: _dropped, ...rest } = task;
    return rest;
  }

  /**
   * Re-derive and re-send one in-memory task's `provisioning`, when the claim it waits on
   * starts a step or ends. Silent when nothing a dashboard draws changed. A task outside the
   * in-memory board is skipped: nothing is drawing it, and it cannot be dispatching.
   */
  refreshTaskProvisioning(taskId: string): void {
    const current = this.tasks.get(taskId);
    if (!current) return;
    const next = this.withProvisioning(current);
    if (JSON.stringify(next.provisioning ?? null) === JSON.stringify(current.provisioning ?? null)) return;
    this.tasks.set(taskId, next);
    this.emitEvent({ type: "task_upsert", task: next });
  }

  /**
   * Tasks whose shaping record a transaction re-keyed to a successor session. Memory catches up
   * from the database at the task's next publish, which callers make only after their commit; a
   * rollback leaves the database, and therefore that publish, on the original session.
   */
  private readonly carriedShaping = new Set<string>();

  /** Dispatches shaping context right now, by task id, with when each started. */
  private readonly shapingStartedAt = new Map<string, number>();

  /**
   * A task with its shaping record and "Shaping context" mark applied.
   *
   * The record and its delivery id (`shapingDelivery`) are owned by `commitTaskShaping`, never
   * by the caller: a writer that built its row from a snapshot taken before the latest commit
   * would otherwise publish the superseded pair, and `upsertTask` writes neither column, so
   * memory and disk would disagree. The in-memory values carry forward; a task not in memory
   * reads the stored ones. Every key is absent when there is nothing to show, so an unshaped
   * task's payload is unchanged.
   */
  private withShaping(task: Task, previous: Task | undefined): Task {
    // A record re-keyed inside a caller's transaction is read back from the database here, at
    // the first publish after that commit: memory is never told about a write that could still
    // roll back (see `carryShapingToSuccessor`).
    const carried = this.carriedShaping.delete(task.id);
    const owned = previous && !carried ? previous : dbTaskShapingState(task.id);
    const shaping = owned.shaping ?? null;
    const delivery = owned.shapingDelivery ?? null;
    // Set by a dispatch or a handover for exactly as long as its step runs, and cleared in that
    // step's `finally`, so it needs no status of its own: a handed-over task is still `backlog`.
    const startedAt = this.shapingStartedAt.get(task.id) ?? null;
    if (!shaping && !delivery && startedAt === null && task.shaping === undefined
      && task.shapingContext === undefined && task.shapingDelivery === undefined) return task;
    const { shaping: _record, shapingContext: _mark, shapingDelivery: _binding, ...rest } = task;
    return {
      ...rest,
      ...(shaping ? { shaping } : {}),
      ...(delivery ? { shapingDelivery: delivery } : {}),
      ...(startedAt !== null ? { shapingContext: { startedAt } } : {}),
    };
  }

  /**
   * Mark a task as shaping context, for a dispatch or a handover, or clear the mark. Never
   * persisted: a restart drops it with the step, whose own recovery reports the outcome.
   */
  setTaskShapingContext(taskId: string, active: boolean): void {
    if (active) this.shapingStartedAt.set(taskId, Date.now());
    else if (!this.shapingStartedAt.delete(taskId)) return;
    const current = this.tasks.get(taskId);
    if (!current) return;
    const next = this.withShaping(current, current);
    if (JSON.stringify(next.shapingContext ?? null) === JSON.stringify(current.shapingContext ?? null)) return;
    this.tasks.set(taskId, next);
    this.emitEvent({ type: "task_upsert", task: next });
  }

  /**
   * Settle a turn-one delivery once it reached the worker: its shaping record and the task's
   * binding, in one transaction. The delivery gets a fresh id. The summary is stamped with
   * `sessionId`, the session it was delivered to, and that id, and written with the delivered
   * text; a null summary clears the record. The id is written to the task's binding
   * (`shapingDelivery`) whether or not there is a record, and `binding` - the row naming the
   * receiving session, a launch's or a handover's - is written in the same transaction, so no
   * stop between them leaves the record and the binding out of step. Without `binding`, the task
   * row as it stands is the binding.
   *
   * A commit that fails is logged, and the delivery binds under its own id all the same: the
   * binding row is written on its own, carrying the id, in one write. The record an earlier
   * delivery left then carries an id the binding does not, so `currentShaping` rejects it even
   * when it names this same session, with no clean-up that must succeed and nothing a restart
   * forgets. Returns whether the record was committed. A commit failure never throws - a launch
   * that reached its worker is not failed by its own bookkeeping - but a binding that cannot be
   * written at all throws, as `upsertTask` does, and leaves the task as it was in memory and on
   * disk alike. Memory takes the new id only once it is on disk.
   */
  commitTaskShaping(
    taskId: string,
    sessionId: string,
    unstamped: TaskShaping | null,
    text: string,
    binding: Task | null = null,
  ): boolean {
    const deliveryId = randomUUID();
    const summary = unstamped ? { ...unstamped, sessionId, deliveryId } : null;
    const current = this.tasks.get(taskId);
    const bound = binding ?? current ?? null;
    let displaced: string[] = [];
    let committed = true;
    try {
      inTransaction(() => {
        // Named explicitly, so a launch that no shaper applied to still supersedes the after-work
        // prompt an earlier launch into this session left.
        (this.shapingCommitter ?? dbCommitTaskShaping)(taskId, summary, text, Date.now(), sessionId, deliveryId);
        if (bound) displaced = dbUpsertTask(bound);
      });
    } catch (error) {
      console.warn(`[shaping] could not record what task ${taskId}'s launch received:`, error);
      committed = false;
    }
    // The binding still has to land: without the record, under the delivery's own id, in one write.
    // A write that throws here leaves memory as it was, matching the row, which it left as it was.
    if (bound && !committed) displaced = dbUpsertTask(bound, { shapingDelivery: deliveryId });
    if (current) {
      // Only now that the delivery id is on disk: bound under it from here on, with its record,
      // or keeping the earlier record when this one could not be written, whose id is not this
      // delivery's. Live readers never move ahead of what durable readers see.
      const { shaping: _previous, shapingDelivery: _binding, ...rest } = current;
      const record = committed ? summary : current.shaping ?? null;
      this.tasks.set(taskId, { ...rest, ...(record ? { shaping: record } : {}), shapingDelivery: deliveryId });
    }
    if (committed) {
      // An earlier launch's after-work turn may have just left this session's outbox.
      const delivered = this.sessions.get(sessionId);
      if (delivered) this.refreshPendingTurns(noteKeyFor(delivered));
    }
    // Published as `upsertTask` publishes, with the record and id just set carried over it.
    if (bound) this.publishTask(bound, displaced, false);
    return committed;
  }

  /**
   * Inside a caller's transaction that is about to bind `taskId` to `toSessionId` in
   * `episodeId`: when the task's current binding is the same episode under another session -
   * the same conversation continuing - re-key the shaping record that named that session in the
   * database, and return it. Null when nothing moves.
   *
   * Only the database is written here. The caller's transaction may still roll back, so memory
   * is left alone and the task is marked: its next publish, after the commit, reads the record
   * back from the database (see `withShaping`).
   */
  private carryShapingToSuccessor(taskId: string, toSessionId: string, episodeId: string,
    prior = taskWorkEpisodeForTask(taskId)): TaskShaping | null {
    if (!prior || prior.episodeId !== episodeId || prior.sessionId === toSessionId) return null;
    const live = this.tasks.get(taskId);
    const record = live ? live.shaping ?? null : dbTaskShapingRecord(taskId);
    if (!record || record.sessionId !== prior.sessionId) return null;
    try {
      // The record and the launch's after-work prompt row move in one transaction: the same
      // conversation continuing is the same launch, so it is never prompted a second time.
      if (!dbRekeyTaskLaunch(taskId, prior.sessionId, toSessionId)) return null;
    } catch (error) {
      // The successor still binds: the record keeps naming the prior session, so
      // `currentShaping` hides it rather than show it for a conversation it no longer describes.
      console.warn(`[shaping] could not carry task ${taskId}'s shaping record to its successor session:`, error);
      return null;
    }
    this.carriedShaping.add(taskId);
    return { ...record, sessionId: toSessionId };
  }

  /** Test seam for a commit that fails. Production always takes the database function. */
  shapingCommitter: typeof dbCommitTaskShaping | null = null;

  /**
   * Carry a task's shaping record to the session that continues its conversation. Called where
   * a task is bound to a successor session of the SAME work episode - a resume or a runtime
   * transfer - so the record follows the conversation it describes and never a new launch.
   */
  private followShapingSession(taskId: string, fromSessionId: string, toSessionId: string): void {
    const current = this.tasks.get(taskId);
    const record = current ? current.shaping ?? null : dbTaskShapingRecord(taskId);
    if (!record || record.sessionId !== fromSessionId || fromSessionId === toSessionId) return;
    try {
      if (!dbRekeyTaskLaunch(taskId, fromSessionId, toSessionId)) return;
    } catch (error) {
      console.warn(`[shaping] could not carry task ${taskId}'s shaping record to its resumed session:`, error);
      return;
    }
    // Inside a caller's transaction the write is not settled yet: defer memory to the next
    // publish, as `carryShapingToSuccessor` does, rather than broadcast a record that may roll back.
    if (openDb().isTransaction) {
      this.carriedShaping.add(taskId);
      return;
    }
    if (!current) return;
    const next: Task = { ...current, shaping: { ...record, sessionId: toSessionId } };
    this.tasks.set(taskId, next);
    this.emitEvent({ type: "task_upsert", task: next });
    if (next.sessionId) this.resyncSessionTask(next.sessionId);
  }

  /**
   * Refresh one task's derived automatic-cleanup summary and broadcast the whole task.
   *
   * Called by the retention service after it moves the ledger, and it re-reads rather than
   * being handed a value so there is still exactly one place that decides what crosses to a
   * browser - `taskAutomaticCleanupSummaries`. The event is the ordinary `task_upsert` every
   * open dashboard already handles, which is why activating automatic cleanup needs no new
   * `ServerEvent` and no polling.
   *
   * A task that is not in memory is skipped rather than loaded: it is outside the bounded
   * recent-terminal window, so no dashboard is drawing it, and the summary will be projected
   * the next time it is read from SQLite.
   */
  refreshTaskAutomaticCleanup(taskId: string): void {
    const current = this.tasks.get(taskId);
    if (!current) return;
    const summary = taskAutomaticCleanupSummaries([taskId]).get(taskId) ?? null;
    if (JSON.stringify(summary) === JSON.stringify(current.automaticCleanup)) return;
    const next = { ...current, automaticCleanup: summary };
    this.tasks.set(taskId, next);
    this.emitEvent({ type: "task_upsert", task: next, source: "automatic_cleanup_summary" });
  }

  /**
   * Re-derive one task's `residentRestart` record and broadcast it on the ordinary `task_upsert`,
   * the way `refreshTaskAutomaticCleanup` does. Restart calls it after it ends the old run and
   * again after the replacement launch settles, so the replaced session's Complete offer appears
   * at once and names its replacement as soon as one exists.
   */
  refreshTaskResidentRestart(taskId: string): void {
    const current = this.tasks.get(taskId);
    if (!current) return;
    const record = taskResidentRestartSummaries([taskId]).get(taskId) ?? null;
    if (JSON.stringify(record) === JSON.stringify(current.residentRestart ?? null)) return;
    const next = { ...current, residentRestart: record };
    this.tasks.set(taskId, next);
    this.emitEvent({ type: "task_upsert", task: next });
  }

  private publishTask(written: Task, displaced: readonly string[], deferDependencyCleanup: boolean): void {
    // Re-derived on every resident write rather than trusted from the caller. A writer that
    // built its row from a copy taken before Restart ended the run would otherwise broadcast it
    // without the record, and the replaced session would silently lose its Complete offer.
    // The system mark likewise: from the task's durable run, so it holds after the run ends.
    const published: Task = written.kind === "resident"
      ? withSystemResidentMark(
        { ...written, residentRestart: taskResidentRestartSummaries([written.id]).get(written.id) ?? null },
        systemResidentTaskIds(),
      )
      : written;
    const previous = this.tasks.get(published.id);
    const workUnitId = this.publishedWorkUnitId(published, previous);
    // Copied only when it differs, so a caller that wrote a task still holds the object the
    // board shows. The shaping overlay then carries the in-memory record (see `withShaping`).
    const task = this.withShaping(
      this.withProvisioning(workUnitId === published.workUnitId ? published : { ...published, workUnitId }),
      previous,
    );
    const dependenciesChanged = Boolean(
      previous && JSON.stringify(previous.dependencies) !== JSON.stringify(task.dependencies),
    );
    for (const id of displaced) {
      const prior = this.tasks.get(id);
      if (!prior) continue;
      const unbound = { ...prior, sessionId: null };
      this.tasks.set(id, unbound);
      this.emitEvent({ type: "task_upsert", task: unbound });
    }
    this.tasks.set(task.id, task);
    this.emitEvent({ type: "task_upsert", task });
    this.syncSessionsForWorktree(task.worktreePath);
    // Pipeline tasks deliberately have neither `sessionId` nor a Mission Control worktree.
    // Their nested agents still need their task card refreshed when the durable provider
    // lifecycle moves, including when explicit cleanup releases the terminal home.
    if (previous) this.syncSessionsForTaskResources(previous);
    this.syncSessionsForTaskResources(task);
    if (previous?.sessionId && previous.sessionId !== task.sessionId) {
      this.resyncSessionTask(previous.sessionId);
    }
    if (task.sessionId) this.resyncSessionTask(task.sessionId);
    if (isTerminalTask(task.status)) this.clearBlockersForTask(task, previous);
    if (isTerminalTask(task.status)) this.clearAwaitingsForTask(task, previous);
    if (isTerminalTask(task.status)) this.releaseRetroStarts(task.id);
    if (isTerminalTask(task.status)) this.pruneTerminalTasks();
    if (dependenciesChanged && !deferDependencyCleanup) this.cleanupDependencyProvenance();
  }

  /**
   * The work unit id to show for a task just written. The column is written once
   * (`upsertTask` keeps a stored value), so a writer holding a copy read before the id was given
   * must not erase it here either: the board would then disagree with the database. A value
   * already shown wins, and a null is checked against the row.
   */
  private publishedWorkUnitId(written: Task, previous: Task | undefined): string | null {
    if (previous?.workUnitId) return previous.workUnitId;
    return written.workUnitId ?? storedTaskWorkUnitId(written.id);
  }

  /**
   * Keep the in-memory map bounded: evict all but the most recent terminal tasks
   * (the DB retains the full history; a restart rehydrates the same cap). Without
   * this, every finished task would linger in memory and in every SSE snapshot.
   */
  private pruneTerminalTasks(): void {
    // Only evict fully-cleaned terminal tasks. A failed-but-alive task still holds
    // a worktree + terminal home and decorates its live card, so it must never be
    // evicted (that would orphan its resources and drop the card's chip).
    //
    // `taskHasWorktrees` rather than `!t.worktreePath`, and the difference is a shape the
    // product reaches: multi-repo teardown clears each repository's path as that tree is
    // actually released, so a run that released the primary and then failed on an attached
    // repository leaves a terminal task whose primary path is null and whose attached
    // checkout is still on disk. Reading the primary alone called that task fully cleaned
    // and evicted it - orphaning a real worktree, and taking with it the durable activity
    // clock's only in-memory candidate.
    const evictable = [...this.tasks.values()].filter(
      (t) => isTerminalTask(t.status) && !taskHasWorktrees(t) && !t.homeName,
    );
    if (evictable.length <= RECENT_TERMINAL_TASKS) return;
    evictable.sort((a, b) => b.updatedAt - a.updatedAt);
    let removed = false;
    for (const t of evictable.slice(RECENT_TERMINAL_TASKS)) {
      // A loose OUTCOME keeps a row here just as a loose RESOURCE does above, and it is
      // asked only of the handful actually being dropped. `taskPrPollTargets` reads this
      // map, so evicting a task still waiting on its pull request would silently stop the
      // polling that was going to settle it - and undo `loadPrPendingTerminalTasks` on the
      // very next terminal task to arrive. A `done` row never qualifies, so this costs no
      // query at all in the ordinary case.
      if (completableByMerge(t.status) && taskHasPrCarryingBinding(t.id)) continue;
      this.tasks.delete(t.id);
      this.emitEvent({ type: "task_remove", id: t.id });
      removed = true;
    }
    if (removed) this.cleanupDependencyProvenance();
  }

  /**
   * A retro task that finished or was deleted no longer needs its start record to find it: the record stays
   * only for a worker that still has its row (the band lists that retro as history until the worker goes,
   * and `remove` forgets it then). The other half of `remove`'s rule, so a record is never left behind.
   */
  private releaseRetroStarts(retroTaskId: string): void {
    try {
      for (const sessionId of retroStartSessionsLinkedTo(retroTaskId)) {
        if (!this.sessions.has(sessionId)) forgetRetroStarted(sessionId);
      }
    } catch (err) {
      console.error("[retro] could not release the starts of retro task", retroTaskId, err);
    }
  }

  removeTask(id: string, opts?: { beforeCommit?: () => void }): void {
    const t = this.tasks.get(id);
    const commission = this.pipelineCommissionForTask(id);
    const stored = dbDeleteTask(id, opts);
    if (commission) this.removePipelineCommission(commission.id);
    this.dropTaskDependencyProvenance(id, Date.now());
    // Published for a stored task too, not only a cached one: a task already evicted from
    // memory can still be held by a subscriber, such as the voice roster keeping its name.
    const cached = this.tasks.delete(id);
    this.releaseRetroStarts(id);
    if (cached || stored) this.emitEvent({ type: "task_remove", id });
    if (t) this.syncSessionsForWorktree(t.worktreePath);
    if (t?.sessionId) this.resyncSessionTask(t.sessionId);
    this.cleanupDependencyProvenance();
  }

  /**
   * Resolve a session running in a given worktree, once discovery has bound one.
   * Resolves immediately if already present, else waits for the next matching
   * `session_upsert`, else null on timeout.
   *
   * This proves a PROCESS exists at `cwd`. It does NOT prove the agent can read
   * input, and the difference is not academic: discovery is a `ps` sweep, so this
   * fires the moment the binary is exec'd - seconds before a TUI is up. Injecting
   * on this signal types into a pty nobody is reading yet, and tmux reports that
   * write as a success. Callers about to type want `waitForReadySessionAtCwd`.
   */
  waitForSessionAtCwd(cwd: string, timeoutMs: number): Promise<Session | null> {
    return this.waitForSessionAtCwdMatching(cwd, timeoutMs, () => true);
  }

  /**
   * Resolve the session at `cwd` that THIS spawn started, once discovery has bound it, or null
   * on timeout. `waitForSessionAtCwd` answers "some agent is here", which is the wrong question
   * whenever two launches share a checkout: a cancelled launch and its replacement can both be
   * live in one worktree, and the replacement would take whichever process the map yields first
   * - typing its turn one into a worker the old attempt is about to retire.
   *
   * A session qualifies only by carrying the identity the spawn returned
   * (`launchedSessionMatcher`): the terminal resource it opened, or the launch wrapper it
   * descends from. When the spawn returned no identity at all this resolves null at once. When
   * a worker appeared is no evidence of whose it is - a cancelled launch's agent can be
   * discovered late - so a home that cannot name its worker never binds one.
   *
   * Every live session at `cwd` is checked on each sighting and again every
   * `LAUNCH_RECHECK_MS`. A check can come back undecided - the wrapper's record or the process
   * table could not be read - and an unchanged session produces no further sighting to retry
   * on. One session is never checked twice at once. A session is resolved only if, re-read once
   * its check settles, it is still live and still at `cwd`.
   *
   * A check that throws (an unreadable state home, a failed `ps`) leaves that session undecided
   * and is retried like any other. `onCheckSettled` hears how each check of each session ended:
   * the error it threw, or null when it completed. A caller that times out can then name a
   * failure that is still current, rather than one a later check of the same session got past.
   *
   * Like `waitForSessionAtCwd`, this proves a process exists, not that it reads input.
   * `matches` defaults to `launchedSessionMatcher(home)`.
   */
  waitForLaunchedSessionAtCwd(
    cwd: string,
    home: SpawnedHome,
    timeoutMs: number,
    {
      matches = launchedSessionMatcher(home),
      onCheckSettled,
    }: {
      matches?: (session: Session) => Promise<boolean>;
      onCheckSettled?: (sessionId: string, error: unknown) => void;
    } = {},
  ): Promise<Session | null> {
    if (!spawnHasLaunchIdentity(home)) return Promise.resolve(null);
    return new Promise<Session | null>((resolve) => {
      let settled = false;
      const checking = new Set<string>();
      const finish = (session: Session | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(recheck);
        unsub();
        resolve(session);
      };
      const consider = (s: Session): void => {
        if (settled || s.cwd !== cwd || s.state === "exited" || checking.has(s.id)) return;
        checking.add(s.id);
        void matches(s).then(
          (ok) => {
            if (settled) return;
            onCheckSettled?.(s.id, null);
            if (!ok) return;
            const current = this.sessions.get(s.id);
            // It may have exited, or moved to another checkout, while its identity was read;
            // a later sighting at `cwd` can still qualify.
            if (current && current.state !== "exited" && current.cwd === cwd) finish(current);
          },
          (error: unknown) => {
            if (!settled) onCheckSettled?.(s.id, error ?? new Error("the identity check failed"));
          },
        ).finally(() => checking.delete(s.id));
      };
      const scan = (): void => {
        for (const s of this.sessions.values()) consider(s);
      };
      const timer = unref(setTimeout(() => finish(null), timeoutMs));
      const recheck = unref(setInterval(scan, LAUNCH_RECHECK_MS));
      // Subscribed before the scan, so a sighting between the two is not lost.
      const unsub = this.subscribe((e) => {
        if (e.type === "session_upsert") consider(e.session);
      });
      scan();
    });
  }

  /**
   * Resolve the named session at `cwd` once it has proven it can read input. Returns
   * null if that session is missing, exits while watched, or reaches the timeout.
   *
   * The proof is `hooksSeen`: a hook fired, which means the agent booted far enough to
   * run one - so its input loop exists. Nothing weaker works. Discovery only sees a
   * process, and a fixed post-discovery sleep is a guess about boot time that a cold
   * cache or a loaded machine invalidates (a 2s guess lost to a ~4s boot is how a
   * dispatched task's opening prompt was silently swallowed; the task sat `running`
   * against an empty session).
   *
   * For a session that is still live, timeout does NOT mean "not ready" - it means "no
   * evidence either way", which is the honest answer for an agent with no hooks installed.
   * A caller that needs to distinguish that silence from exit must re-read `sessionId`.
   */
  waitForReadySessionAtCwd(
    cwd: string,
    sessionId: string,
    timeoutMs: number,
  ): Promise<Session | null> {
    return this.waitForSessionAtCwdMatching(cwd, timeoutMs, (s) => s.hooksSeen, sessionId);
  }

  /**
   * Resolve true on POSITIVE evidence that an agent at `cwd` ingested a prompt: a
   * hook-driven transition into `working`, which only `UserPromptSubmit` produces.
   *
   * False means "no evidence", never "it definitely didn't land" - an uninstrumented
   * session can't produce this signal at all. Callers must not treat a false as proof
   * of non-delivery unless they know hooks are live (see the dispatcher).
   *
   * Subscribe BEFORE typing, then await this after: the hook can beat the caller's next
   * line, and a check-after-the-fact would miss it and re-type over a live prompt.
   *
   * With `sessionId`, only that session's transition counts. Another worker in the same
   * checkout - a cancelled launch still finishing its own turn - is no evidence that the
   * prompt typed into this one landed.
   */
  waitForPromptAcceptedAtCwd(
    cwd: string,
    timeoutMs: number | null,
    signal?: AbortSignal,
    sessionId?: string,
    taskId?: string,
  ): Promise<boolean> {
    if (signal?.aborted || (taskId !== undefined && this.getTask(taskId)?.status !== "dispatching")) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unsub = (): void => {};
      const finish = (accepted: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        unsub();
        signal?.removeEventListener("abort", onAbort);
        resolve(accepted);
      };
      const onAbort = (): void => finish(false);

      if (timeoutMs !== null) timer = unref(setTimeout(() => finish(false), timeoutMs));
      unsub = this.subscribe((e) => {
        if ((e.type === "session_remove" && e.id === sessionId)
          || (e.type === "task_remove" && e.id === taskId)
          || (e.type === "task_upsert" && e.task.id === taskId && e.task.status !== "dispatching")) {
          finish(false);
          return;
        }
        if (e.type === "session_upsert" && e.session.cwd === cwd && e.session.state === "working" &&
          (sessionId === undefined || e.session.id === sessionId)) {
          finish(true);
        }
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) finish(false);
    });
  }

  /**
   * Shared wait: an existing match short-circuits, else the next `session_upsert` that
   * fits. A watched id must already name a live session at this cwd, and its exit ends
   * the wait rather than allowing another process at the same cwd to satisfy it.
   */
  private waitForSessionAtCwdMatching(
    cwd: string,
    timeoutMs: number,
    ready: (s: Session) => boolean,
    watchedId?: string,
  ): Promise<Session | null> {
    const existing = watchedId ? this.sessions.get(watchedId) : this.firstSessionAtCwd(cwd);
    if (
      watchedId &&
      (!existing || existing.cwd !== cwd || existing.state === "exited")
    ) {
      return Promise.resolve(null);
    }
    if (existing && ready(existing)) return Promise.resolve(existing);
    return new Promise<Session | null>((resolve) => {
      const timer = unref(
        setTimeout(() => {
          unsub();
          resolve(null);
        }, timeoutMs),
      );
      const unsub = this.subscribe((e) => {
        if (
          e.type === "session_upsert" &&
          watchedId !== undefined &&
          e.session.id === watchedId &&
          e.session.state === "exited"
        ) {
          clearTimeout(timer);
          unsub();
          resolve(null);
          return;
        }
        if (
          e.type === "session_upsert" &&
          e.session.cwd === cwd &&
          e.session.state !== "exited" &&
          (watchedId === undefined || e.session.id === watchedId) &&
          ready(e.session)
        ) {
          clearTimeout(timer);
          unsub();
          resolve(e.session);
        }
      });
    });
  }

  private firstSessionAtCwd(cwd: string): Session | undefined {
    for (const s of this.sessions.values())
      if (s.cwd === cwd && s.state !== "exited") return s;
    return undefined;
  }

  /** The active task a session is executing, as a compact card summary. */
  private taskSummaryFor(
    sessionId: string,
    cwd: string | null,
    sessionPipeline: SessionPipelineLink | null = this.sessions.get(sessionId)?.pipeline ?? null,
    session: Session | undefined = this.sessions.get(sessionId),
  ): TaskSummary | null {
    const t = this.activeTaskFor(sessionId, cwd, sessionPipeline);
    // The id this session emits for its task: what its agent was started with, while the task
    // has the same one. Read by the session's CURRENT key, which is why callers that are
    // rebuilding a session pass the new object rather than letting the map's old one answer.
    const workUnitId = t && session
      ? emittedWorkUnitId(this.launchWorkUnitForKey(noteKeyFor(session)), t.workUnitId)
      : null;
    // Only the record of the launch this session received: one left by an earlier launch of
    // the task describes a different session and is never carried to this card.
    const shaping = t && t.sessionId === sessionId ? currentShaping(t) : null;
    const callSign = t ? answeringCallSign(t) : null;
    const primaryPr = t && t.extraRepos.length > 0 ? primaryRepoPrForTask(t.id) : null;
    // Bindings retain merge outcomes; the matching live observation also knows closure.
    if (
      primaryPr &&
      primaryPr.mergedAt === null &&
      session?.prUrl === primaryPr.prUrl &&
      session?.prState
    ) {
      primaryPr.prState = session.prState;
    }
    return t
      ? {
          id: t.id,
          title: t.title,
          fullTitle: fullTaskTitle(t.title, t.intent),
          boundToSession: t.sessionId === sessionId,
          kind: t.kind,
          workspaceKind: t.workspaceKind ?? null,
          workflowId: t.workflowId,
          planPolicy: t.planPolicy,
          planInputs: t.planInputs,
          status: t.status,
          outcome: t.outcome,
          outcomeUrl: t.outcomeUrl,
          pipelineRun: t.pipelineRun,
          pipelineCommissionId: t.pipelineCommissionId ?? null,
          scheduleId: t.scheduleId,
          scheduleOccurrenceId: t.scheduleOccurrenceId,
          scheduledFor: t.scheduledFor,
          // Null in every build with no ensembles, and in every build where nothing has
          // registered the projection - which is the whole product until a member is
          // launched. The join lives on the daemon side of one seam rather than on
          // `Session`, so it needs no comparator: `task` is already compared by JSON.
          ensemble: this.ensembleProjection?.(t.id) ?? null,
          // Guarded on the empty case rather than inside, so a single-repo card - which is
          // nearly every card, re-emitted several times a second - pays no query at all.
          repoPrs:
            t.extraRepos.length === 0
              ? []
              : taskRepoPrSummaries(t, primaryPr!, (repoRoot, prUrl) =>
                  this.repoPrFeedbackFor(sessionId, repoRoot, prUrl)),
          ...(t.claimWarnings && t.claimWarnings.length > 0 ? { claimWarnings: t.claimWarnings } : {}),
          // Present only when the session emits one, so every other card's payload is what it
          // was before work units existed.
          ...(workUnitId ? { workUnitId } : {}),
          // Exposed while `work-streams` is on so cards and switchers read one source of truth.
          ...(featureEnabled(WORK_STREAMS_FLAG_ID) ? { workStreamId: t.workStreamId ?? null } : {}),
          // The binding rides with the record, so the card's readers check one against the other.
          ...(shaping ? { shaping, ...(t.shapingDelivery ? { shapingDelivery: t.shapingDelivery } : {}) } : {}),
          // Present only while the task has one, so every other card's payload is unchanged. A
          // practice name ordinary work kept from before the reservation is not one it answers to.
          ...(callSign ? { callSign } : {}),
          // Present only while the task stopped intent prompts, for the Intent tab to reread.
          ...(this.intentStopAskingGranted(t.id) ? { intentStopAsking: true as const } : {}),
        }
      : null;
  }

  /**
   * The task this session is executing.
   *
   * Two ways a task reaches an agent, so two ways to correlate one back:
   *  - ASSIGNED (dropped onto an already-running agent from the backlog). It owns no
   *    worktree of its own - the agent keeps its existing checkout - so the only link
   *    is the `sessionId` the assignment stamped on it. Checked first: it is the
   *    stronger claim, being an explicit binding rather than a path coincidence.
   *  - DISPATCHED (the daemon cut a worktree and launched an agent in it), which
   *    correlates by that worktree path - see `activeTaskForCwd`.
   *
   * A session runs tasks SERIALLY over its life, so the row this finds CHANGES: it is
   * whatever `Task.sessionId` currently points at, never "the task this session ran".
   * Exactly one row can point here - `idx_tasks_session` is a partial UNIQUE index and
   * `upsertTask` moves the pointer rather than duplicating it - so the loop's job is not
   * to choose between rivals, it is to be independent of iteration order all the same:
   * a non-terminal row wins outright, and among terminal rows the newest `updatedAt`.
   * Stated here because the guarantee lives in a schema three thousand lines away in
   * another file, and a reader whose correctness rests on that silently is one a second
   * in-memory writer would break with nothing failing.
   */
  private activeTaskFor(
    sessionId: string,
    cwd: string | null,
    sessionPipeline: SessionPipelineLink | null = this.sessions.get(sessionId)?.pipeline ?? null,
  ): Task | undefined {
    let bound: Task | undefined;
    for (const t of this.tasks.values()) {
      if (t.sessionId !== sessionId) continue;
      if (t.status === "backlog" || t.status === "cancelled") continue;
      if (isActiveTask(t.status)) return t;
      if (!bound || t.updatedAt > bound.updatedAt) bound = t;
    }
    if (bound) return bound;
    if (sessionPipeline) {
      const commission = this.pipelineCommissionForRun(sessionPipeline);
      const commissionedTask = commission ? this.tasks.get(commission.taskId) : undefined;
      if (
        commissionedTask &&
        isActiveTask(commissionedTask.status)
      ) {
        return commissionedTask;
      }
    }
    const pipelineTask = this.taskResourceOwnerForSession(
      sessionId,
      undefined,
      (task) =>
        task.kind === "pipeline" &&
        task.status !== "backlog" &&
        task.status !== "cancelled",
    );
    if (pipelineTask) return pipelineTask;
    const task = this.activeTaskForCwd(cwd);
    if (!task) return undefined;
    const episode = sessionWorkEpisodeFor(sessionId);
    if (!episode) return task;
    const binding = taskWorkEpisodeForTask(task.id);
    return binding?.sessionId === sessionId && binding.episodeId === episode.episodeId
      ? task
      : undefined;
  }

  /**
   * The checkout that file-facing surfaces inspect.
   *
   * A managed Pipeline host stays interactive and daemon-owned, so its process cwd and
   * `Session.pipeline` remain unchanged. Only its workspace projection follows Engineer:
   * first the exact provider run worktree once observed, otherwise the reported authoring
   * checkout, otherwise an explicit unavailable state.
   */
  private workspaceFor(
    sessionId: string,
    cwd: string | null,
    runtime: Session["runtime"],
  ): { root: string | null; view: PipelineWorkspaceView | null } {
    if (runtime !== "sdk") return { root: cwd, view: null };
    const task = this.activeTaskFor(sessionId, cwd);
    if (task?.kind !== "pipeline" || task.sessionId !== sessionId) {
      return { root: cwd, view: null };
    }
    const link = task.pipelineRun;
    const run = link
      ? this.pipelineRuns.get(pipelineRunKey(link.provider, link.repoRoot, link.slug))
      : null;
    const commission = task.pipelineCommissionId
      ? this.pipelineCommission(task.pipelineCommissionId)
      : null;
    if (!commission) return { root: null, view: null };
    const input = { task, commission, linkedRun: run ?? null };
    const projected = projectPipelineWorkspace(input);
    const refreshKey = this.pipelineWorkspaceRefreshKey(input);
    const currentSession = this.sessions.get(sessionId);
    const current = currentSession?.workspace ?? null;
    const resolvedForProjection = this.pipelineWorkspaceResolvedKeys.get(sessionId) === refreshKey;
    const sameIdentity = current?.authority === "provider" &&
      current.kind === projected.view.kind &&
      (current.reportedPath === projected.view.reportedPath || resolvedForProjection) &&
      current.attempt === projected.view.attempt &&
      current.commit === projected.view.commit &&
      current.commitFrozenAt === projected.view.commitFrozenAt &&
      current.planSlug === projected.view.planSlug &&
      (current.kind === "implementation" ||
        projected.view.branch === null ||
        current.branch === projected.view.branch);
    if (sameIdentity && projected.view.reason === "provider_pending") {
      if (
        current.availability === "pending" &&
        !resolvedForProjection
      ) {
        this.schedulePipelineWorkspaceRefresh(sessionId, input);
      }
      const view = current.providerRevision === projected.view.providerRevision
        ? current
        : { ...current, providerRevision: projected.view.providerRevision };
      return {
        root: view.availability === "available" ? currentSession?.workspaceRoot ?? null : null,
        view,
      };
    }
    this.schedulePipelineWorkspaceRefresh(sessionId, input);
    return { root: null, view: projected.view };
  }

  /** Revalidate the exact Pipeline workspace before a route reads or mutates it. */
  async resolveSessionWorkspace(sessionId: string): Promise<{
    root: string | null;
    view: PipelineWorkspaceView | null;
    repoRoot: string | null;
  }> {
    const session = this.sessions.get(sessionId);
    if (!session) return { root: null, view: null, repoRoot: null };
    const task = this.activeTaskFor(session.id, session.cwd);
    if (session.runtime !== "sdk" || task?.kind !== "pipeline" || task.sessionId !== session.id) {
      const resolved = this.workspaceFor(session.id, session.cwd, session.runtime);
      return { ...resolved, repoRoot: session.repoRoot };
    }
    const commission = task.pipelineCommissionId
      ? this.pipelineCommission(task.pipelineCommissionId)
      : null;
    if (!commission) return { root: null, view: null, repoRoot: task.repoRoot };
    const link = task.pipelineRun;
    const linkedRun = link
      ? this.pipelineRuns.get(pipelineRunKey(link.provider, link.repoRoot, link.slug)) ?? null
      : null;
    const resolved = await resolvePipelineWorkspace({ task, commission, linkedRun });
    this.pipelineWorkspaceResolvedKeys.set(
      session.id,
      this.pipelineWorkspaceRefreshKey({ task, commission: resolved.commission, linkedRun }),
    );
    this.applyPipelineWorkspaceResolution(session.id, commission, resolved);
    return {
      root: resolved.liveRoot,
      view: resolved.view,
      repoRoot: task.repoRoot,
    };
  }

  private pipelineWorkspaceRefreshKey(input: {
    task: Task;
    commission: PipelineCommission;
    linkedRun: PipelineRun | null;
  }): string {
    const attempt = input.commission.attempts.find(
      (candidate) => candidate.attempt === input.commission.activeAttempt,
    );
    return JSON.stringify({
      taskId: input.task.id,
      lifecycle: input.commission.lifecycle,
      attempt: input.commission.activeAttempt,
      engineerRunId: attempt?.engineerRunId ?? null,
      providerRevision: attempt?.providerRevision ?? null,
      evidenceCommit: attempt?.evidenceCommit ?? null,
      evidenceFrozenAt: attempt?.evidenceFrozenAt ?? null,
      authoringWorktree: input.commission.authoringWorktree ?? input.task.pipelineWorkspacePath ?? null,
      authoringBranch: input.commission.authoringBranch,
      planSlug: input.commission.planSlug,
      implementationWorktree: input.linkedRun?.worktree ?? null,
    });
  }

  private schedulePipelineWorkspaceRefresh(
    sessionId: string,
    input: { task: Task; commission: PipelineCommission; linkedRun: PipelineRun | null },
  ): void {
    const key = this.pipelineWorkspaceRefreshKey(input);
    if (this.pipelineWorkspaceRefreshes.get(sessionId)?.key === key) return;
    let promise!: Promise<void>;
    promise = resolvePipelineWorkspace(input)
      .then((resolved) => {
        const session = this.sessions.get(sessionId);
        if (!session) return;
        const task = this.activeTaskFor(session.id, session.cwd);
        const commission = task?.pipelineCommissionId
          ? this.pipelineCommission(task.pipelineCommissionId)
          : null;
        if (!task || !commission) return;
        const link = task.pipelineRun;
        const linkedRun = link
          ? this.pipelineRuns.get(pipelineRunKey(link.provider, link.repoRoot, link.slug)) ?? null
          : null;
        if (this.pipelineWorkspaceRefreshKey({ task, commission, linkedRun }) !== key) return;
        this.pipelineWorkspaceResolvedKeys.set(
          sessionId,
          this.pipelineWorkspaceRefreshKey({ task, commission: resolved.commission, linkedRun }),
        );
        this.applyPipelineWorkspaceResolution(sessionId, commission, resolved);
      })
      .catch(() => {
        // The resolver returns named degraded states. This catches only an unexpected failure.
      })
      .finally(() => {
        if (this.pipelineWorkspaceRefreshes.get(sessionId)?.promise === promise) {
          this.pipelineWorkspaceRefreshes.delete(sessionId);
        }
      });
    this.pipelineWorkspaceRefreshes.set(sessionId, { key, promise });
  }

  private applyPipelineWorkspaceResolution(
    sessionId: string,
    previousCommission: PipelineCommission,
    resolved: PipelineWorkspaceResolution,
  ): void {
    if (JSON.stringify(resolved.commission) !== JSON.stringify(previousCommission)) {
      this.pipelineCommissions.set(
        pipelineCommissionKey(resolved.commission.id),
        resolved.commission,
      );
      this.emitEvent({ type: "pipeline_commission_upsert", commission: resolved.commission });
    }
    const session = this.sessions.get(sessionId);
    if (!session || (
      session.workspaceRoot === resolved.liveRoot &&
      JSON.stringify(session.workspace ?? null) === JSON.stringify(resolved.view)
    )) return;
    const next = {
      ...session,
      workspaceRoot: resolved.liveRoot,
      workspace: resolved.view,
    };
    this.sessions.set(sessionId, next);
    this.emitSession(next);
  }

  /**
   * The task a live session is running, for a server-side attribution boundary.
   *
   * The same correlation `taskSummaryFor` decorates a card with, exposed for the one caller
   * that needs the whole Task rather than the compact summary: an MCP submission resolves its
   * session through `findSessionByEnv`, then this to the member Task it is running, then the
   * ensemble member off that Task's id. Public because attribution must come from the live
   * session and its worktree, never from an id a caller could name.
   */
  taskForSession(sessionId: string, cwd: string | null): Task | undefined {
    return this.activeTaskFor(sessionId, cwd);
  }

  carriedStackLanding(url: string): { completionHold: string | null } | null {
    const parsed = parsePrUrl(url);
    const row = parsed ? getInspectorPrRow(parsed.key) : null;
    return row ? readCarriedMergeLanding(row) : null;
  }

  /**
   * Whether a pull request is a stacked child, for the merge gate: only a stacked child's merge
   * has to have reached the default branch to complete anything (see `StackMergeWatch`).
   *
   * Stacked when its Inspector row carries stack lineage, which is written in the same step
   * that adopts it, or - for a pull request the Inspector never adopted - when it is in the
   * primary repository of a stacked task: the task named, else any stacked task one of whose
   * bindings carries this URL. A secondary repository is never stacked, and neither is any
   * pull request of an ordinary task.
   */
  isStackedTaskPr(url: string, taskId: string | null): boolean {
    const parsed = parsePrUrl(url);
    if (!parsed) return false;
    if (getInspectorPrRow(parsed.key)?.stack) return true;
    // Every member of a same-session stack, the episode's primary included: a member can be
    // based on another member's branch until GitHub retargets it, and which one became the
    // primary depends only on what the poller adopted first. A merge into a branch other than
    // the default branch is not that work landing.
    // Scoped to the named task when there is one, so another task's stack never changes the
    // merge handling of a pull request this task tracks.
    if (isSameSessionStackPr(url, taskId)) return true;
    const sameRepo = (task: Task | undefined): boolean => {
      const parent = task?.stackParentTaskId && task.stackPrUrl ? parsePrUrl(task.stackPrUrl) : null;
      return Boolean(parent && parent.owner.toLowerCase() === parsed.owner.toLowerCase()
        && parent.repo.toLowerCase() === parsed.repo.toLowerCase());
    };
    if (taskId !== null) return sameRepo(this.tasks.get(taskId) ?? getDurableTask(taskId) ?? undefined);
    const wantedKey = pullRequestKey(url);
    for (const task of this.tasks.values()) {
      if (!sameRepo(task)) continue;
      const bindings = [taskWorkEpisodeForTask(task.id), ...historicalTaskWorkEpisodeBindingsForTask(task.id)];
      if (bindings.some((binding) => binding?.prUrl && pullRequestKey(binding.prUrl) === wantedKey)) return true;
      if (unadoptedCreatedPrsForTask(task.id).some((created) => pullRequestKey(created.prUrl) === wantedKey)) return true;
    }
    return false;
  }

  /**
   * Most-recently-updated task whose worktree matches this cwd. A backlog task has
   * no worktree; a cancelled or cleanly-failed task cleared its worktree fields, so
   * it can't match a cwd here. A failed-but-alive task keeps its worktree, so it
   * still decorates its live session's card - the agent stays actionable there.
   */
  private activeTaskForCwd(cwd: string | null): Task | undefined {
    if (!cwd) return undefined;
    let best: Task | undefined;
    for (const t of this.tasks.values()) {
      if ((taskHasRepository(t) ? t.worktreePath : t.repoRoot) !== cwd) continue;
      if (t.status === "backlog" || t.status === "cancelled") continue;
      if (!best || t.updatedAt > best.updatedAt) best = t;
    }
    return best;
  }

  /**
   * The pipeline run whose worktree this session is working inside, or null.
   *
   * THE CORRELATION RULE, in one place: a session whose cwd is at or below a projected run's
   * own worktree is doing that run's work. The projection is the only thing consulted, which
   * is what makes consent free rather than a second check - the watcher retires every run of
   * a repository the operator switched off (`reconcilePipelineConsent`), so a disabled
   * repository has no rows here and every session in it goes back to being an ordinary one.
   * A fleet observing nothing pays one `size === 0` per session per sweep.
   *
   * CONTAINMENT, not equality, because an agent legitimately works below the worktree root -
   * conductor spawns it at the top, but a shell that has `cd`'d into `src/` is the same
   * session doing the same run's work. Segment-safe (`withinRoot`), so `.worktrees/add`
   * cannot claim a session sitting in `.worktrees/add-widgets`.
   *
   * DEEPEST WINS when two runs' worktrees nest, which they can: nothing stops an operator's
   * engine from cutting `.worktrees/a` and `.worktrees/a/.worktrees/b`, and the inner run is
   * the one whose work is happening there. Ties break on the run key so two projections of
   * one fleet cannot disagree about which of two equally-deep runs claimed a session.
   *
   * Paths are compared as the two sides spell them. Both sides descend from a repository root
   * the daemon resolved through `realpathSync` (`resolveRepoRoot`), and a session's cwd comes
   * from `lsof`, which prints the kernel's own physical path - so the one arrangement this
   * cannot see is a `.worktrees/<slug>` that is itself a symlink somewhere else. That is not
   * a shape the engine produces (it cuts real git worktrees), and reading it wrong fails
   * OPEN: the session is simply not correlated and behaves exactly as it does today.
   */
  private pipelineLinkFor(cwd: string | null): SessionPipelineLink | null {
    if (!cwd || this.pipelineRuns.size === 0) return null;
    let best: PipelineRun | null = null;
    for (const run of this.pipelineRuns.values()) {
      if (!run.worktree || !withinRoot(run.worktree, cwd)) continue;
      if (
        !best ||
        run.worktree.length > best.worktree!.length ||
        (run.worktree.length === best.worktree!.length &&
          pipelineRunKeyOf(run) < pipelineRunKeyOf(best))
      ) {
        best = run;
      }
    }
    return best
      ? {
          provider: best.provider,
          repoRoot: best.repoRoot,
          slug: best.slug,
          step: best.lastStep,
        }
      : null;
  }

  /**
   * Re-stamp the sessions one pipeline run's movement could have changed, and emit.
   *
   * The counterpart of `syncSessionsForWorktree` for the other correlation, and needed for
   * the same reason: a run's `lastStep` advances with nothing about the session moving, so a
   * card that only re-derived on a discovery sweep would show the step the run was on when
   * the agent was first seen. Called from `upsertPipelineRun`/`removePipelineRun` AFTER their
   * own no-op suppression, so a quiet fleet does no work here at all.
   *
   * The candidate set is deliberately wider than "sessions inside this worktree": a run that
   * was just retired has no worktree to test against any more, and the sessions that must be
   * cleared are exactly the ones still NAMING it. Both halves are cheap - the map is the
   * fleet, and `pipelineLinkFor` returns on an empty projection.
   *
   * DRIVER-RUN SESSIONS ARE SKIPPED, which is the same invariant `upsertSdkSession` states by
   * writing `pipeline: null` structurally - repeated here because this is the only other door
   * to the field, and an invariant one door enforces is not an invariant. A session Mission
   * Control's own supervisor launched is YOURS: the fact that its worktree happens to sit
   * inside a directory an engine also manages does not make it somebody else's, and taking its
   * composer away over a path coincidence would strand a conversation nothing else can answer.
   */
  private syncSessionsForPipelineRun(
    provider: PipelineProviderId,
    repoRoot: string,
    slug: string,
    worktree: string | null,
  ): void {
    const key = pipelineRunKey(provider, repoRoot, slug);
    for (const session of Array.from(this.sessions.values())) {
      if (session.runtime === "sdk") {
        const workspace = this.workspaceFor(session.id, session.cwd, session.runtime);
        if (
          session.workspaceRoot === workspace.root &&
          JSON.stringify(session.workspace ?? null) === JSON.stringify(workspace.view)
        ) continue;
        const next = { ...session, workspaceRoot: workspace.root, workspace: workspace.view };
        this.sessions.set(session.id, next);
        this.emitSession(next);
        continue;
      }
      const named = session.pipeline
        ? pipelineRunKey(
            session.pipeline.provider,
            session.pipeline.repoRoot,
            session.pipeline.slug,
          ) === key
        : false;
      const inside =
        worktree !== null && session.cwd !== null && withinRoot(worktree, session.cwd);
      if (!named && !inside) continue;
      const link = this.pipelineLinkFor(session.cwd);
      if (JSON.stringify(session.pipeline) === JSON.stringify(link)) continue;
      const next = { ...session, pipeline: link };
      this.sessions.set(session.id, next);
      this.emitSession(next);
    }
  }

  private syncSessionsForWorktree(cwd: string | null): void {
    if (!cwd) return;
    for (const id of this.sessions.keys()) {
      if (this.sessions.get(id)?.cwd === cwd) this.resyncSessionTask(id);
    }
  }

  /** Refresh cards sharing a pipeline task's terminal home, without binding its children. */
  private syncSessionsForTaskResources(task: Pick<Task, "homeName" | "terminalResourceId">): void {
    if (task.homeName === null && task.terminalResourceId === null) return;
    for (const session of this.sessions.values()) {
      const sharesHome = task.homeName !== null && terminalHomeNames(session).has(task.homeName);
      const sharesResource =
        task.terminalResourceId !== null &&
        terminalResourceIds(session).has(task.terminalResourceId);
      if (sharesHome || sharesResource) this.resyncSessionTask(session.id);
    }
  }

  /**
   * Recompute one session's task chip and emit only if it actually changed.
   * Per-session rather than per-worktree because an assigned task binds to a single
   * session id, not to a directory that may hold several agents.
   */
  private resyncSessionTask(id: string, forcePublish = false): void {
    const observed = this.sessions.get(id);
    if (!observed) return;
    const s = { ...observed, terminals: this.launchedEmulatorTerminals(id, observed.terminals) };
    const summary = this.taskSummaryFor(id, s.cwd);
    const workspace = this.workspaceFor(id, s.cwd, s.runtime);
    const name = this.emulatorDisplayName(s);
    const pendingReviews = this.countPending(id);
    // The invite depends on the task's kind (see `foremanInviteFor`), so a chip that just
    // arrived or moved re-resolves it in the same frame.
    const foremanInvite = this.foremanInviteFor({ ...s, task: summary });
    if (
      !forcePublish && terminalsEqual(observed.terminals, s.terminals) &&
      (!s.managedEpisode || managedEpisode(s.managedEpisode.id)?.deliveryOutcome === s.managedEpisode.deliveryOutcome) &&
      s.name === name && s.pendingReviews === pendingReviews &&
      JSON.stringify(s.task) === JSON.stringify(summary) &&
      s.foremanInvite === foremanInvite &&
      s.workspaceRoot === workspace.root &&
      JSON.stringify(s.workspace ?? null) === JSON.stringify(workspace.view)
    ) return;
    const next = { ...s, name, task: summary, pendingReviews, foremanInvite, workspaceRoot: workspace.root, workspace: workspace.view };
    this.sessions.set(id, next);
    this.emitSession(next);
  }

  /**
   * A task's exact process-lifetime session id can retain its launch address when inventory
   * is unavailable. Never recover this association by cwd or mutable tab title.
   */
  private launchedEmulatorTerminals(sessionId: string, observed: Session["terminals"]): Session["terminals"] {
    const owners = this.listTasks().filter((task) =>
      task.sessionId === sessionId && task.terminalLaunch?.sessionId === sessionId &&
      task.terminalLaunch.resourceId === task.terminalResourceId &&
      task.terminalResourceId?.startsWith("emulator:"),
    );
    if (owners.length > 1) return observed;
    const task = owners[0] ?? adoptedTransferHome(sessionId);
    if (!task?.terminalResourceId?.startsWith("emulator:")) return observed;
    const backend = EMULATOR_IDS.find((id) => task.terminalResourceId!.startsWith(`emulator:${id}:`));
    if (!backend || (task.homeBackend !== null && task.homeBackend !== backend)) return observed;
    const paneId = task.terminalResourceId!.slice(`emulator:${backend}:`.length);
    const target = EMULATORS[backend].restoreTarget?.(paneId);
    if (!target) return observed;
    const inventory = this.terminalInventory.find((entry) => entry.kind === "emulator" && entry.backend === backend);
    if (inventory?.kind === "emulator" && inventory.panes !== null &&
        !this.verifiedLaunchesSinceDiscovery.has(task.terminalResourceId!)) {
      const pane = inventory.panes.find((entry) => entry.paneId === paneId);
      if (!pane) return observed.filter((h) => h.kind !== "emulator" || h.backend !== backend);
      return [...observed.filter((h) => h.kind !== "emulator" || h.backend !== backend), {
        kind: "emulator", backend, paneId: pane.paneId, tabId: pane.tabId,
        windowId: pane.windowId, tabTitle: pane.tabTitle, isActive: pane.isActive,
      }];
    }
    if (observed.some((h) => h.kind === "emulator" && h.backend === backend && h.paneId === paneId)) return observed;
    return [...observed.filter((h) => h.kind !== "emulator" || h.backend !== backend), {
      kind: "emulator", backend, ...target, windowId: "", tabTitle: "", isActive: false,
    }];
  }

  /** A launch name belongs only to the task's bound session on its exact emulator resource. */
  private dispatchedEmulatorTask(s: Session): Task | undefined {
    const pane = innermostPane(s);
    if (s.runtime !== "terminal" || pane?.kind !== "emulator") return undefined;
    const resource = terminalResourceId(pane);
    return this.listTasks().find((task) =>
      task.sessionId === s.id && task.homeName && task.terminalResourceId === resource,
    );
  }

  private emulatorDisplayName(s: Session): string {
    const pane = innermostPane(s);
    if (s.runtime !== "terminal" || pane?.kind !== "emulator") return s.name;
    return this.dispatchedEmulatorTask(s)?.homeName ??
      (pane.tabTitle || (s.cwd ? basename(s.cwd) : "") || `${s.agent} ${s.pid}`);
  }

  /** Update a launched card when its backend cannot retitle. Handles stay observed facts. */
  nameDispatchedEmulatorSession(sessionId: string, name: string): boolean {
    const session = this.sessions.get(sessionId);
    const task = session && this.dispatchedEmulatorTask(session);
    if (!task) return false;
    this.upsertTask({ ...task, homeName: name, updatedAt: Date.now() });
    refreshScoutPromptTitle(sessionId, sessionWorkEpisodeFor(sessionId)?.episodeId ?? null, name);
    return true;
  }

  // ---- Foreman notes (auto-responder) ----

  /** Full note for a session (includes handledMarker), or null. For the worker. */
  getNote(id: string): SessionNote | null {
    const s = this.sessions.get(id);
    if (!s) return null;
    return this.notes.get(noteKeyFor(s)) ?? null;
  }

  /** All stored Foreman notes (for the status counts). */
  listNotes(): SessionNote[] {
    return [...this.notes.values()];
  }

  /** The compact note view denormalized onto a session card. */
  private noteSummaryFor(s: Session): SessionNoteSummary | null {
    const n = this.notes.get(noteKeyFor(s));
    if (!n) return null;
    return {
      purpose: n.purpose,
      brief: n.brief,
      recommendation: n.recommendation,
      disposition: n.disposition,
      lastAction: n.lastAction,
      handledMarker: n.handledMarker,
      updatedAt: n.updatedAt,
    };
  }

  /**
   * Patch a session's Foreman note (create on first write), merging over the
   * existing row so a purpose-only update never wipes a brief. Persists, then
   * re-denormalizes onto every live session sharing the note key. Returns the
   * stored note, or null when the session id is unknown.
   */
  upsertNote(id: string, patch: SetNote, now = Date.now()): SessionNote | null {
    const s = this.sessions.get(id);
    if (!s) return null;
    const key = noteKeyFor(s);
    const prev = this.notes.get(key) ?? getSessionNote(key);
    const next: SessionNote = {
      noteKey: key,
      purpose: patch.purpose !== undefined ? patch.purpose : prev?.purpose ?? null,
      brief: patch.brief !== undefined ? patch.brief : prev?.brief ?? null,
      recommendation:
        patch.recommendation !== undefined ? patch.recommendation : prev?.recommendation ?? null,
      disposition: patch.disposition ?? prev?.disposition ?? "pending",
      lastAction: patch.lastAction !== undefined ? patch.lastAction : prev?.lastAction ?? null,
      handledMarker:
        patch.handledMarker !== undefined ? patch.handledMarker : prev?.handledMarker ?? null,
      updatedAt: now,
    };
    this.notes.set(key, next);
    upsertSessionNote(next);
    this.syncSessionsForNote(key);
    return next;
  }

  // ---- Foreman episodes (the append-only record behind the note) ----

  /**
   * Record one Foreman decision against this session's note key.
   *
   * Keyed the same way the note is, and deliberately so: the episode IS the note's
   * history, so a session whose key re-mints (a `/clear`) starts a fresh log for the
   * same reason it starts a fresh note. Unlike the note, nothing is denormalized onto
   * the session - the list is fetched by the panel that shows it, because a card
   * carrying every pane it ever saw would put a screen capture into every SSE frame.
   */
  recordEpisode(id: string, e: RecordEpisode, now = Date.now()): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    const owningTaskId = this.taskForSession(s.id, s.cwd)?.id ?? null;
    dbRecordEpisode({
      noteKey: noteKeyFor(s),
      sessionId: s.id,
      taskId: owningTaskId,
      marker: e.marker,
      situation: e.situation,
      surface: e.surface,
      question: e.question,
      pane: e.pane ?? null,
      menu: e.menu ?? null,
      reviewId: e.reviewId ?? null,
      purpose: e.purpose ?? null,
      brief: e.brief ?? null,
      recommendation: e.recommendation ?? null,
      classification: e.classification ?? null,
      confidence: e.confidence ?? null,
      tier: e.tier ?? null,
      // Absent on every posture but `shadow`, where the worker measured the cheap tier
      // against the full review. Undefined and null are the same claim - not measured.
      cheapAction: e.cheapAction ?? null,
      divergence: e.divergence ?? null,
      // Why the ladder landed here, and why a skip was not a judgment. Absent on the
      // postures and paths that have no answer, where undefined and null again mean the
      // same thing - the ledger renders the reason it was given or nothing at all, and
      // never a reason nobody reported.
      triageReason: e.triageReason ?? null,
      skipReason: e.skipReason ?? null,
      disposition: e.disposition,
      lastAction: e.lastAction ?? null,
      sentText: e.sentText ?? null,
      sentOption: e.sentOption ?? null,
      sentBy: e.sentBy ?? null,
      createdAt: now,
      // An episode Foreman closed itself is resolved the moment it is recorded;
      // one it handed over stays open until a human acts on it.
      resolvedAt: e.disposition === "answered" || e.disposition === "skipped" ? now : null,
      // Derived from the same test, and deliberately not from `sentBy`: Foreman
      // resolves an episode by skipping it as well as by answering it, and only the
      // latter sends anything. A `skipped` episode with no author is one Foreman left
      // for the human; the human's own dismissal comes through `resolveEpisode` and
      // stamps `you` here, which is what keeps the two legible apart in the record.
      resolvedBy: e.disposition === "answered" || e.disposition === "skipped" ? "foreman" : null,
    });
    return true;
  }

  /** Stamp the human's answer onto an open episode. */
  resolveEpisode(id: string, p: ResolveEpisode, now = Date.now()): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    dbResolveEpisode({
      noteKey: noteKeyFor(s),
      marker: p.marker,
      disposition: p.disposition,
      sentText: p.sentText ?? null,
      resolvedBy: "you",
      resolvedAt: now,
    });
    return true;
  }

  /**
   * You answered the ask yourself, so retire the note Foreman pinned about that same ask.
   *
   * Foreman's note is a claim on your attention: "needs your decision", with a suggested
   * answer and an Approve button. Answering the question through any other channel spends
   * that claim - the decision is made, the child is unblocked, and the recommendation is
   * about a question that is closed. Nothing used to say so, so the note stayed pinned with
   * a live Approve on it until someone clicked Dismiss, and on the driver surface that
   * button would have injected Foreman's prose into a session that already had its answer.
   *
   * Keyed on the MARKER rather than on "this session has a note", and that is the whole
   * safety argument. A note whose marker names a DIFFERENT ask - a `no-question`
   * escalation, a `terminal-no-pane` one - is a decision you still owe, raised about
   * something other than the question just answered. Retiring it because an unrelated
   * permission prompt got answered would silently drop it, which is strictly worse than the
   * stale note this method exists to clear. Marker equality is the only evidence that the
   * thing you answered is the thing Foreman was waiting on.
   *
   * Episode first, then the note, because `upsertNote` nulls the recommendation and the
   * record must be stamped while the evidence is still there - the ordering rule
   * `closeForemanNote` documents for the dashboard's own Approve and Dismiss.
   *
   * The note write is what reaches the browser: `upsertNote` re-denormalizes onto every
   * live session sharing the key and emits `session_upsert`, so the strip unmounts on
   * `noteAwaitsYou` with no reload and no poll.
   *
   * Returns whether anything was retired, which is what lets a caller stay quiet: every
   * answer route calls this, and almost none of them have a note to clear.
   */
  retireNoteAnsweredByYou(sessionId: string, marker: string, now = Date.now()): boolean {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    const note = this.notes.get(noteKeyFor(s));
    // `answered` and `skipped` are terminal and own no pin, so there is nothing to retire -
    // and rewriting one would overwrite a decision that was already reached.
    if (!note || !noteAwaitsYou(note.disposition)) return false;
    if (note.handledMarker !== marker) return false;
    // `skipped` + the "you" author `resolveEpisode` stamps is what `episodeOutcome` reads as
    // `dismissed`: the escalation was closed without Foreman's answer being used. Identical
    // in the ledger to the Dismiss a human used to have to click, which is the point - the
    // outcome was always this, and all that changes is who had to do the clicking.
    this.resolveEpisode(sessionId, { marker, disposition: "skipped", sentText: null }, now);
    this.upsertNote(
      sessionId,
      {
        disposition: "skipped",
        lastAction: "you answered this yourself",
        // The question is closed, so neither the suggestion nor the reasoning behind it is
        // live any more. Both survive on the episode, which is where a finished decision
        // belongs; leaving them on the note would keep offering an answer to nothing.
        recommendation: null,
        brief: null,
      },
      now,
    );
    return true;
  }

  /** Every episode recorded for this session's key, newest first. */
  listEpisodes(id: string): ForemanEpisode[] {
    const s = this.sessions.get(id);
    if (!s) return [];
    return episodesFor(noteKeyFor(s));
  }

  // ---- launch presentation (how the dashboard draws a managed launch) ----

  /**
   * Record that this exact prompt is the launch turn of the session's conversation.
   *
   * Written at the DELIVERY boundary - immediately before a terminal paste, immediately
   * after Pi's launch identity binds, before an SDK session becomes streamable - because
   * that is the only place both facts exist at once: the complete text the runtime is about
   * to receive, and the operator's own request it was composed from.
   *
   * `displayText` is what the conversation window draws instead. Null is a deliberate
   * value, not a missing one: it means this launch had no distinct human-authored request,
   * and the turn is omitted rather than rendered as platform instructions.
   *
   * Returns null for an unknown session, which is the caller's signal that nothing was
   * recorded - a launch whose session vanished has no conversation to present.
   */
  recordLaunchTurn(
    sessionId: string,
    prompt: string,
    displayText: string | null,
    now = Date.now(),
  ): LaunchTurnMarker | null {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    return this.recordLaunchTurnForKey(noteKeyFor(s), prompt, displayText, now);
  }

  /**
   * The same door, addressed by logical key rather than by session.
   *
   * It exists for one caller: `SdkSupervisor.adopt` persists a marker BEFORE
   * `registerSdkSession`, so the first transcript frame cannot outrun its own presentation
   * metadata - and at that instant there is no session to look the key up from. A fresh
   * SDK session's key is its own id (nothing has bound yet), which is what makes passing
   * the registration id here correct rather than a shortcut.
   */
  recordLaunchTurnForKey(
    noteKey: string,
    prompt: string,
    displayText: string | null,
    now = Date.now(),
  ): LaunchTurnMarker | null {
    const text = prompt.trim();
    // An empty launch prompt is a resume, not a launch. There is no turn to present.
    if (!text) return null;
    const display = displayText?.trim() ? displayText.trim() : null;
    const prev = this.launchTurns.get(noteKey);
    const marker: LaunchTurnMarker = {
      noteKey,
      fingerprint: launchTextFingerprint(text),
      echoFingerprint: launchEchoFingerprint(text),
      displayText: display,
      // Null on every record, including one that replaces an earlier marker under this key.
      // The turn this launch will write does not exist yet, and inheriting the PREVIOUS
      // launch's anchor would point the projection at a turn belonging to the conversation
      // this one replaced.
      messageId: null,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    };
    upsertSessionLaunchTurn(marker);
    this.launchTurns.set(noteKey, marker);
    return marker;
  }

  /**
   * Drop a marker whose delivery did not happen.
   *
   * The rollback half of recording before the paste. A marker with no launch behind it
   * claims the dashboard should project a turn that was never written, and the next real
   * human message under that key is what it would be compared against.
   */
  discardLaunchTurn(marker: LaunchTurnMarker | null): void {
    if (!marker) return;
    // Only if this is still the marker we wrote. A later dispatch into the same key owns
    // the row now, and a failed earlier launch must not delete the one that succeeded.
    if (this.launchTurns.get(marker.noteKey)?.updatedAt !== marker.updatedAt) return;
    deleteSessionLaunchTurn(marker.noteKey);
    this.launchTurns.delete(marker.noteKey);
  }

  /**
   * Carry a marker from the provisional session key to the harness-native conversation key,
   * and ONLY on that first bind.
   *
   * The guard is the whole method, and it is what separates this from
   * `moveForemanInviteKey`, which moves on every rotation. A `/clear` starts a new logical
   * conversation whose first turn is whatever the operator or the daemon says next; carrying
   * a launch marker into it would let the projection swallow a real message. So the move
   * fires only when the source key is the session's own synthetic id - the one state that
   * can only ever mean "nothing had bound yet" - and a native-to-native rotation strands the
   * row for the pruner, exactly as the note and the goal are stranded.
   */
  private moveLaunchTurnOnInitialBind(previous: Session, next: Session): void {
    const fromKey = noteKeyFor(previous);
    const toKey = noteKeyFor(next);
    if (fromKey === toKey) return;
    if (fromKey !== previous.id) return;
    const marker = this.launchTurns.get(fromKey);
    if (!marker) return;
    moveSessionLaunchTurn(fromKey, toKey);
    this.launchTurns.delete(fromKey);
    this.launchTurns.set(toKey, { ...marker, noteKey: toKey });
  }

  /**
   * Anchor a launch marker to the native transcript turn a decorated read just identified.
   *
   * Write-once by design: an anchored marker is never re-pointed, so a later turn carrying
   * the identical bytes cannot steal the projection from the turn that actually started the
   * conversation. A repeat rendering literally is the correct outcome - it really is a
   * separate message.
   *
   * Called from the transcript seams rather than from a launch seam, because this is the one
   * fact about the launch turn that only a READ can supply: at dispatch the prompt has not
   * been written yet and has no id.
   */
  bindLaunchTurnMessage(sessionId: string, messageId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s || !messageId) return;
    const key = noteKeyFor(s);
    const marker = this.launchTurns.get(key);
    if (!marker || marker.messageId !== null) return;
    const anchored: LaunchTurnMarker = { ...marker, messageId };
    upsertSessionLaunchTurn(anchored);
    this.launchTurns.set(key, anchored);
  }

  /**
   * This session's launch marker, for transcript decoration. Null when Mission Control did
   * not launch this conversation, which is every manually discovered session and every
   * conversation a `/clear` replaced.
   *
   * Deliberately NOT denormalized onto `Session`. A card has no question to ask of it: it
   * is a per-message decoration on a transcript read, and putting it on the snapshot would
   * ship a fingerprint of the operator's prompt to every dashboard on every sweep.
   */
  launchTurnFor(sessionId: string): LaunchTurnMarker | null {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    return this.launchTurns.get(noteKeyFor(s)) ?? null;
  }

  /**
   * Delegated-turn senders: live keys are never touched. Before the first sweep liveness is
   * unknown and nothing is pruned; after it, an empty session map is a known "none live", so
   * old rows of finished conversations still go.
   */
  pruneDelegatedTurns(olderThan: number): number {
    return pruneDelegatedTurns(this.sweptSessions ? [...this.sessions.values()].map((s) => noteKeyFor(s)) : null, olderThan);
  }

  /** Messages sent with a plugin, by the same rule. */
  prunePluginMessages(olderThan: number): number {
    return prunePluginMessages(this.sweptSessions ? [...this.sessions.values()].map((s) => noteKeyFor(s)) : null, olderThan);
  }

  async pruneExpiredSpokenTurns(now: number, unavailableBefore?: number, signal?: AbortSignal): Promise<number> {
    if (!this.sweptSessions) return 0;
    return pruneExpiredSpokenTurns(now, (key, locators) => {
      // A runtime can move the native file and leave a readable copy behind. Look in every
      // known location for this exact conversation before absence can retire an unseen UUID.
      const sources = new Map<string | null, ReturnType<typeof sessionMessages>>();
      const add = (source: ReturnType<typeof sessionMessages>) => sources.set(source?.path ?? null, source);
      const addSessionPaths = (session: Parameters<typeof sessionMessages>[0]) => {
        if (session.transcriptPath) {
          const read = transcriptFor(session)?.messages;
          // A concrete location is owed a read even while it is missing or unsupported.
          add(read ? { path: session.transcriptPath, read } : null);
        }
        // Default-path discovery is an additional source when it succeeds. A miss does
        // not invalidate a complete scan of the conversation's known concrete locations.
        const located = sessionMessages({ ...session, transcriptPath: null });
        if (located) add(located);
      };
      for (const session of this.sessions.values()) {
        if (session.agentSessionId === key) addSessionPaths(session);
      }
      for (const row of listSdkSessions(key)) {
        if (row.agent) addSessionPaths({ id: row.id, agent: row.agent, cwd: row.cwd,
          agentSessionId: key, startedAt: row.createdAt, transcriptPath: null });
      }
      for (const locator of locators) {
        if (locator.transcriptAgent) addSessionPaths({ id: key, agent: locator.transcriptAgent, cwd: locator.transcriptCwd,
          agentSessionId: key, startedAt: null, transcriptPath: locator.transcriptPath });
        else if (locator.transcriptPath) add(null);
      }
      return [...sources.values()];
    }, unavailableBefore, signal);
  }

  /**
   * Drop ordinary review-message deliveries that never bound and are past the delivery window,
   * once a binding walk has expired them. The tick walks every live conversation that has such a
   * row, so expiry does not wait for someone to open it; a conversation no live session holds is
   * given up on after `olderThan`, the goal table's own age. Contested and offset-less rows, and
   * bound ones, are kept. Bound
   * rows are kept for good, so an old conversation keeps its answer cards, and so are contested
   * and offset-less rows, which keep a turn with their words from reading as the operator's.
   */
  pruneReviewDeliveries(now: number, olderThan: number): number {
    if (!this.sweptSessions) return pruneReviewDeliveries(now, { conversation: null });
    const byKey = new Map([...this.sessions.values()].map((s) => [noteKeyFor(s), s] as const));
    return pruneReviewDeliveries(now, {
      conversation: (noteKey) => {
        const session = byKey.get(noteKey);
        return session ? { transcript: sessionMessages(session) } : undefined;
      },
      abandonedBefore: olderThan,
    });
  }

  /**
   * Drop markers belonging to no live session and older than `olderThan`. Returns how many.
   *
   * Owned here, gated on `sweptSessions`, and protecting `sessions` rather than
   * `liveSessions()` for exactly the three reasons `pruneGoals` documents at length: the
   * in-memory map accumulates alongside the table so both drop together or neither does,
   * an unswept session map is "liveness unknown" rather than "nothing is live", and an
   * exited card a human is still reading keeps its conversation until it is evicted.
   */
  pruneLaunchTurns(olderThan: number): number {
    if (!this.sweptSessions) return 0;
    const liveKeys = new Set([...this.sessions.values()].map((s) => noteKeyFor(s)));
    const removed = pruneSessionLaunchTurns(liveKeys, olderThan);
    if (!removed) return 0;
    for (const [key, marker] of this.launchTurns) {
      if (liveKeys.has(key) || marker.updatedAt >= olderThan) continue;
      this.launchTurns.delete(key);
    }
    return removed;
  }

  // ---- standing instructions (what a launch actually delivered) ----

  /**
   * Record what this session was sent at launch. Called once, at the moment the delivery is
   * composed, and only when the composed block is non-empty - a session with no standing
   * instruction has no row and no marker.
   *
   * Keyed on whatever note key the session holds RIGHT NOW, which for a terminal launch is
   * usually still the synthetic id: the agent has not reported its own session id yet. The
   * rotation move below carries the row to the native key when the binding arrives, and to
   * every key after that.
   */
  recordStandingInstructions(
    sessionId: string,
    delivery: StandingInstructionsDelivery,
    repoTaskSkills?: RepoTaskSkillRecord | null,
  ): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    const key = noteKeyFor(s);
    // `undefined` means the caller does not speak for skills, so a record already stored under
    // this key is kept. Defaulting to erase would let a later write that only knows the
    // standing text wipe the launch's recorded skills. With no text either, there is nothing
    // this call can say and the stored row is left alone.
    if (repoTaskSkills === undefined) {
      if (!delivery.text) return;
      this.writeStandingInstructions(key, delivery, this.standingInstructions.get(key)?.repoTaskSkills ?? null);
      return;
    }
    // An explicit record, or an explicit null ("this launch had none"), speaks for the launch.
    const skills =
      repoTaskSkills && (repoTaskSkills.included.length > 0 || repoTaskSkills.skipped.length > 0)
        ? repoTaskSkills
        : null;
    if (!delivery.text && !skills) {
      this.retireStaleRepoTaskSkills(key);
      return;
    }
    this.writeStandingInstructions(key, delivery, skills);
  }

  /**
   * Store one launch's row. A launch that included or skipped a repository task skill is
   * recorded even with no standing text, as a row of empty text on the "none" channel, which
   * every reader of the mechanism already treats as "nothing to replay".
   */
  private writeStandingInstructions(
    key: string,
    delivery: StandingInstructionsDelivery,
    repoTaskSkills: RepoTaskSkillRecord | null,
  ): void {
    const snapshot: StandingInstructionsSnapshot = {
      noteKey: key,
      text: delivery.text,
      mechanism: delivery.text ? delivery.mechanism : "none",
      sources: delivery.sources,
      createdAt: Date.now(),
      repoTaskSkills,
    };
    insertStandingInstructions(snapshot);
    this.standingInstructions.set(snapshot.noteKey, snapshot);
  }

  /**
   * A launch that explicitly had no skills (and no standing text) retires a skill record an
   * earlier launch left under this key: a row that held only skills goes away, and a row that
   * also holds standing text keeps its text and loses only the stale skills. Nothing stored
   * means nothing to do.
   */
  private retireStaleRepoTaskSkills(key: string): void {
    const prior = this.standingInstructions.get(key);
    if (!prior?.repoTaskSkills) return;
    if (prior.text) {
      const cleared: StandingInstructionsSnapshot = { ...prior, repoTaskSkills: null };
      insertStandingInstructions(cleared);
      this.standingInstructions.set(key, cleared);
      return;
    }
    deleteStandingInstructions(key);
    this.standingInstructions.delete(key);
  }

  /**
   * Correct a snapshot to say the block rode PROSE after all, keeping everything else.
   *
   * A resumed Codex session can only discover at resume that `developerInstructions` is
   * unusable now, and the adapter falls back to sending the stored block as a message. The
   * text delivered is unchanged, so the row's text, sources and age are unchanged - but the
   * CHANNEL is not what the launch recorded, and the mechanism is not decoration: `tasks.ts`
   * reads it to decide whether a later assignment has to repeat the rule, because a prefix
   * governs the turn it rode in and a durable channel governs every turn. Left saying
   * `codex-developer-instructions`, this snapshot would tell that assignment the rule was
   * still installed on a process that only ever heard it once.
   *
   * Idempotent, and never moves a snapshot the other way: a channel that worked cannot become
   * a prefix retroactively, and a prefix that was corrected once stays corrected.
   */
  markStandingInstructionsPrefixed(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    const key = noteKeyFor(s);
    const existing = this.standingInstructions.get(key);
    if (!existing || existing.mechanism === "prompt-prefix") return;
    const snapshot: StandingInstructionsSnapshot = { ...existing, mechanism: "prompt-prefix" };
    insertStandingInstructions(snapshot);
    this.standingInstructions.set(key, snapshot);
  }

  /**
   * What this session received at launch, or null.
   *
   * The ONLY source for "what was this session told". Never re-resolved from live
   * configuration: an edit after the launch cannot reach a running process's system prompt,
   * so re-resolving would answer with a rule that was never in effect for this session.
   */
  standingInstructionsFor(sessionId: string): StandingInstructionsSnapshot | null {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    return this.standingInstructions.get(noteKeyFor(s)) ?? null;
  }

  /**
   * Carry a snapshot across a note-key rotation - EVERY rotation.
   *
   * Public for `resetSession`, which rotates the key on its own path. See
   * `moveStandingInstructions` in db.ts for why this follows `moveForemanInviteKey`'s policy
   * and not `moveLaunchTurnOnInitialBind`'s: a `/clear` starts a new conversation but does
   * not end the PROCESS, and the flag or developer instruction that carried this text is
   * installed on the process.
   */
  moveStandingInstructionsKey(fromKey: string, toKey: string): void {
    if (fromKey === toKey) return;
    // The launch record describes the same process, so it rides every rotation this one does -
    // moved here rather than beside each caller so that no site can carry one and strand the
    // other. See `moveLaunchWorkUnitKey`.
    this.moveLaunchWorkUnitKey(fromKey, toKey);
    const row = this.standingInstructions.get(fromKey);
    if (!row) return;
    moveStandingInstructions(fromKey, toKey);
    this.standingInstructions.delete(fromKey);
    this.standingInstructions.set(toKey, { ...row, noteKey: toKey });
  }

  /**
   * Drop snapshots belonging to no live session and older than `olderThan`. Returns how many.
   *
   * `pruneLaunchTurns`' twin, and the `sweptSessions` gate is where the whole liveness
   * question is decided: an unswept session map is "liveness unknown" and nothing is dropped.
   * Past that line the set below is AUTHORITATIVE even when it is empty - a daemon whose
   * sessions have all exited has no live keys, and that is a fact rather than a gap. The db
   * helper is written to that contract and deliberately does not re-guard on emptiness, which
   * would leave these rows unprunable in precisely that state.
   */
  pruneStandingInstructions(olderThan: number): number {
    if (!this.sweptSessions) return 0;
    const liveKeys = new Set([...this.sessions.values()].map((s) => noteKeyFor(s)));
    const removed = pruneStandingInstructionsDb(liveKeys, olderThan);
    if (!removed) return 0;
    for (const [key, row] of this.standingInstructions) {
      if (liveKeys.has(key) || row.createdAt >= olderThan) continue;
      this.standingInstructions.delete(key);
    }
    return removed;
  }

  // ---- launch work units (what each agent was started with) ----

  /** The work unit the agent holding `noteKey` was started with, or null. */
  private launchWorkUnitForKey(noteKey: string): string | null {
    return this.launchWorkUnits.get(noteKey)?.workUnitId ?? null;
  }

  /**
   * Whether a session other than `selfId` holds `noteKey`: a live one, or one later in this
   * same sweep that has not been merged yet. The sweep merges its sessions one at a time, so
   * after a restart the session holding a key can still be ahead in the batch. Its key is the
   * one its first sight will settle on: the discovered conversation, or else its stored
   * binding. Asked only on the rare first sight that finds a rotation no daemon saw.
   */
  private noteKeyHeldElsewhere(noteKey: string, selfId: string, batch: readonly DiscoveredSession[]): boolean {
    for (const s of this.sessions.values()) {
      if (s.id !== selfId && noteKeyFor(s) === noteKey) return true;
    }
    return batch.some((other) => {
      if (other.syntheticId === selfId || this.sessions.has(other.syntheticId)) return false;
      return (other.agentSessionId ?? lastAgentBinding(other.syntheticId) ?? other.syntheticId) === noteKey;
    });
  }

  /**
   * Put back the launch record a failed SDK registration replaced, exactly as it was. Never
   * throws: the registration's own error is the one its caller acts on.
   */
  private putBackLaunchWorkUnit(noteKey: string, replaced: LaunchWorkUnitRecord | null): void {
    try {
      if (replaced) {
        upsertLaunchWorkUnit(replaced);
        this.launchWorkUnits.set(noteKey, replaced);
      } else if (this.launchWorkUnits.has(noteKey)) {
        deleteLaunchWorkUnit(noteKey);
        this.launchWorkUnits.delete(noteKey);
      }
    } catch (error) {
      console.error(`[work-unit] could not put back the launch record for ${noteKey}:`, error);
    }
  }

  /**
   * Install what a launch that succeeded carries, under the key its session holds now.
   *
   * Replaces whatever an earlier launch into this session recorded, and removes the row when
   * this launch carries none: the record describes the agent that is running, and that agent
   * is the one this launch started. Called only from the steps that put a launched process in
   * the map - `registerSdkSession` for an embedded launch or restore, `mergeDiscovered` on first
   * sight of a terminal launch - and before either publishes the session, so no reader of its
   * first event finds it without its record. A launch that fails before either step changes
   * nothing, and an SDK registration that throws before publishing puts back what it replaced
   * (`putBackLaunchWorkUnit`).
   */
  private installLaunchWorkUnit(noteKey: string, workUnitId: string | null, now = Date.now()): void {
    if (workUnitId && isWorkUnitId(workUnitId)) {
      const record: LaunchWorkUnitRecord = { noteKey, workUnitId, createdAt: now };
      upsertLaunchWorkUnit(record);
      this.launchWorkUnits.set(noteKey, record);
      return;
    }
    if (!this.launchWorkUnits.has(noteKey)) return;
    deleteLaunchWorkUnit(noteKey);
    this.launchWorkUnits.delete(noteKey);
  }

  /**
   * Install a terminal launch's handed-over decision for the session first seen as `session`.
   *
   * Final once installed. The agent was seen beneath this launch's own wrapper, so it is running
   * with this environment whatever else the launch then fails at: its record lasts as long as it
   * does, which is what keeps the reuse guard from handing it another work unit's task and its
   * spans in step with its MCP calls. When it ends, the record describes a process that has
   * ended, and the next launch of its conversation replaces it.
   *
   * A reopened conversation will bind to its known key, where the stopped process's record
   * still sits; this agent replaces that process, so the decision goes there too.
   */
  private installHandedLaunchWorkUnit(session: Session, launched: TerminalLaunchWorkUnit, now: number): void {
    const keys = new Set([noteKeyFor(session), launched.conversationKey].filter((key): key is string => Boolean(key)));
    for (const key of keys) this.installLaunchWorkUnit(key, launched.workUnitId, now);
  }

  /**
   * Carry a launch record across a note-key rotation - every rotation, as the standing
   * instructions are carried: a `/clear` or an assign starts a new conversation and not a new
   * process, and `WORK_UNIT_ID` is in the process's environment. Called from
   * `moveStandingInstructionsKey`, which every rotation site already calls.
   */
  private moveLaunchWorkUnitKey(fromKey: string, toKey: string): void {
    if (fromKey === toKey) return;
    const row = this.launchWorkUnits.get(fromKey);
    if (!row) return;
    moveLaunchWorkUnit(fromKey, toKey);
    this.launchWorkUnits.delete(fromKey);
    this.launchWorkUnits.set(toKey, { ...row, noteKey: toKey });
  }

  /**
   * Drop launch records belonging to no live session and older than `olderThan`. Returns how
   * many. `pruneStandingInstructions`' twin, gated on the same proof of liveness.
   */
  pruneLaunchWorkUnits(olderThan: number): number {
    if (!this.sweptSessions) return 0;
    const liveKeys = new Set([...this.sessions.values()].map((s) => noteKeyFor(s)));
    const removed = pruneLaunchWorkUnitsDb(liveKeys, olderThan);
    if (!removed) return 0;
    for (const [key, row] of this.launchWorkUnits) {
      if (liveKeys.has(key) || row.createdAt >= olderThan) continue;
      this.launchWorkUnits.delete(key);
    }
    return removed;
  }

  // ---- session blockers (waiting on someone other than the operator) ----

  /** The blocker this session stands on, projected onto `Session.blocker`. */
  private blockerFor(s: Session): SessionBlocker | null {
    return this.blockers.get(noteKeyFor(s))?.blocker ?? null;
  }

  /** Whether a blocker stands on this note key, whether or not a session holds it now. */
  hasBlockerForKey(noteKey: string): boolean {
    return this.blockers.has(noteKey);
  }

  /** A session's current blocker, or null. */
  getBlocker(sessionId: string): SessionBlocker | null {
    const s = this.sessions.get(sessionId);
    return s ? this.blockerFor(s) : null;
  }

  /**
   * Record (or re-report) what this session is waiting on.
   *
   * A first report sets the blocker. A later one updates it and keeps `startedAt`; when a
   * reply had been flagged, the re-report means "I checked, still blocked", so it clears
   * `reply` and stamps `checkedAt`. Refused while the session has a pending `request_input`
   * of its own: that session is already waiting on the operator, which is not a blocker.
   */
  reportBlocker(
    sessionId: string,
    body: ReportBlockerBody,
    now = Date.now(),
  ): { ok: true; blocker: SessionBlocker; created: boolean } | { ok: false; status: 404 | 409; error: string } {
    const s = this.sessions.get(sessionId);
    if (!s || s.state === "exited") return { ok: false, status: 404, error: "no matching session" };
    // A terminal task already ran its blocker clear, and nothing would ever clear one stored
    // against it. Read from the task map at the report itself, so a report racing the terminal
    // write lands on whichever side of it the daemon processed first, never in between.
    const task = s.task ? this.tasks.get(s.task.id) : undefined;
    if (task && isTerminalTask(task.status)) {
      return {
        ok: false,
        status: 409,
        error: `This session's task is already ${task.status}, so there is nothing for it to wait on.`,
      };
    }
    // A message-mode question does not refuse: its agent kept working past it,
    // so a blocker on someone else is a separate wait the operator should still see.
    const asking = this.pendingReviews(s.id).some((r) => r.kind === "input" && r.waitMode !== "message");
    if (asking) {
      return {
        ok: false,
        status: 409,
        error: "This session is already waiting on the operator through request_input. A blocker is only for waiting on someone or something else.",
      };
    }
    const key = noteKeyFor(s);
    const prev = this.blockers.get(key)?.blocker ?? null;
    const blocker: SessionBlocker = {
      // A re-report keeps the blocker's identity; a first report mints one.
      id: prev?.id ?? randomUUID(),
      kind: body.kind,
      reason: body.reason,
      waitingOn: body.waitingOn,
      resumeWhen: body.resumeWhen,
      details: body.details ?? null,
      referenceUrl: body.referenceUrl ?? null,
      startedAt: prev?.startedAt ?? now,
      updatedAt: now,
      checkedAt: prev?.reply ? now : (prev?.checkedAt ?? null),
      reply: null,
    };
    // Reported by a live session, so the key is held right now.
    const record: SessionBlockerRecord = { noteKey: key, taskId: s.task?.id ?? null, blocker, lastHeldAt: now };
    // A human answer outranks a process: a blocker replaces any declared wait, so the two
    // never stand together and the card never shows both a red and a grey hold. The wait's
    // row goes in the same transaction the blocker's lands in, so a failed blocker write keeps
    // the wait rather than leaving the session with neither; the caches follow the commit.
    // The audit rows commit with the writes they describe: a failed insert rolls the whole
    // replacement back rather than leaving a blocker in SQLite the Registry never installed.
    const replaced = this.awaitings.get(key) ?? null;
    inTransaction(() => {
      if (replaced) {
        deleteSessionAwaiting(key);
        this.logAwaitingCleared(s.id, replaced, "blocker", undefined, now);
      }
      upsertSessionBlocker(record);
      logEvent(s.id, now, prev ? "session_blocker_updated" : "session_blocker_set", {
        actor: "session",
        kind: blocker.kind,
        reason: blocker.reason,
        ...(prev ? { sinceMs: now - blocker.startedAt, checked: Boolean(prev.reply) } : {}),
      });
    });
    // Both caches follow the commit, and `syncSessionsForBlocker` publishes the wait's end and
    // the blocker together, once.
    if (replaced) this.forgetAwaiting(key);
    this.blockers.set(key, record);
    this.syncSessionsForBlocker(key);
    return { ok: true, blocker, created: !prev };
  }

  /**
   * Flag a likely answer on a blocker. It does NOT clear the blocker and sends nothing to the
   * session: whoever flagged it follows up (usually a `message` telling it to check).
   */
  flagBlockerReply(
    sessionId: string,
    actor: string,
    input: { note?: string; referenceUrl?: string },
    now = Date.now(),
  ): SessionBlocker | null {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    const key = noteKeyFor(s);
    const record = this.blockers.get(key);
    if (!record) return null;
    const blocker: SessionBlocker = {
      ...record.blocker,
      reply: {
        flaggedAt: now,
        flaggedBy: actor,
        note: input.note?.trim() || null,
        referenceUrl: input.referenceUrl ?? null,
      },
    };
    const next = { ...record, blocker };
    upsertSessionBlocker(next);
    this.blockers.set(key, next);
    logEvent(s.id, now, "session_blocker_reply_flagged", { actor, sinceMs: now - blocker.startedAt });
    this.syncSessionsForBlocker(key);
    return blocker;
  }

  /** Clear a session's blocker. A session with none is a no-op that reports `false`. */
  clearBlocker(sessionId: string, actor: string, resolution?: string, now = Date.now()): boolean {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    return this.clearBlockerKey(noteKeyFor(s), s.id, actor, resolution, now);
  }

  private clearBlockerKey(key: string, sessionId: string, actor: string, resolution: string | undefined, now: number): boolean {
    const record = this.blockers.get(key);
    if (!record) return false;
    deleteSessionBlocker(key);
    this.blockers.delete(key);
    logEvent(sessionId, now, "session_blocker_cleared", {
      actor,
      durationMs: now - record.blocker.startedAt,
      ...(resolution ? { resolution } : {}),
    });
    this.syncSessionsForBlocker(key);
    return true;
  }

  /**
   * A task that reached a terminal status (merge settlement, Mark done, cancel, fail) ends
   * the blocker reported for THAT task, and only that one. A late terminal write for an
   * earlier task must not clear the blocker a session reported for the task it holds now, so
   * a session's key is matched only when its recorded task is this one, or when the blocker
   * recorded no task and the session is still bound to this one.
   */
  private clearBlockersForTask(task: Task, previous: Task | undefined, now = Date.now()): void {
    const sessionFor = (key: string) => [...this.sessions.values()].find((s) => noteKeyFor(s) === key);
    const keys = new Map<string, string>();
    for (const [key, record] of this.blockers) {
      if (record.taskId === task.id) keys.set(key, sessionFor(key)?.id ?? task.sessionId ?? previous?.sessionId ?? key);
    }
    for (const sid of [task.sessionId, previous?.sessionId]) {
      const s = sid ? this.sessions.get(sid) : undefined;
      if (!s || s.task?.id !== task.id) continue;
      const record = this.blockers.get(noteKeyFor(s));
      if (record && record.taskId === null) keys.set(noteKeyFor(s), s.id);
    }
    for (const [key, sid] of keys) this.clearBlockerKey(key, sid, "task", `task ${task.status}`, now);
  }

  /**
   * Carry a blocker across a note-key rotation - EVERY rotation, like standing instructions:
   * a `/clear` inside the same task does not resolve what the task is waiting on.
   */
  moveBlockerKey(fromKey: string, toKey: string): void {
    if (fromKey === toKey) return;
    const record = this.blockers.get(fromKey);
    if (!record) return;
    moveSessionBlocker(fromKey, toKey);
    this.blockers.delete(fromKey);
    this.blockers.set(toKey, { ...record, noteKey: toKey });
    // Re-project onto whoever already holds the destination key, so a session rediscovered
    // under it (a reset's rebind) is blocked at once rather than on the next sweep. Only the
    // DESTINATION re-syncs: the rotation sites re-resolve their own `next`, and syncing
    // `fromKey` would emit the mid-rotation session with a momentarily-null blocker.
    this.syncSessionsForBlocker(toKey);
  }

  /**
   * Drop blockers no session has held for the window. `pruneGoals`' twin, gated on the first
   * sweep for the same reason: before it, an empty session map means "liveness unknown".
   * An exit alone never ends a blocker, because a resumed conversation keeps its key, so the
   * clock is the later of its last report and `lastHeldAt` - the last tick a live session was
   * seen holding the key. That is stored, so a restart does not reset it: a session briefly
   * missing from the first sweep after a restart keeps a blocker it held before the restart.
   * An exited session does not hold its key: its card lingers in the map until eviction, and
   * counting it would keep refreshing the clock for a blocker nobody is holding any more.
   * Every write to the table goes through this map, so the map decides which rows go.
   */
  pruneBlockers(olderThan: number, now = Date.now()): number {
    if (!this.sweptSessions) return 0;
    const liveKeys = new Set(
      [...this.sessions.values()].filter((s) => s.state !== "exited").map((s) => noteKeyFor(s)),
    );
    // A hibernated task holds its conversation's key while nothing runs: Resume reopens that
    // conversation, and it must come back still blocked however long it slept.
    for (const task of this.tasks.values()) {
      if (task.status === "hibernated" && task.hibernation) liveKeys.add(task.hibernation.noteKey);
    }
    const held: string[] = [];
    let removed = 0;
    for (const [key, record] of this.blockers) {
      if (liveKeys.has(key)) {
        held.push(key);
        this.blockers.set(key, { ...record, lastHeldAt: now });
        continue;
      }
      const last = Math.max(record.blocker.updatedAt, record.lastHeldAt ?? 0);
      if (last >= olderThan) continue;
      deleteSessionBlocker(key);
      this.blockers.delete(key);
      logEvent(key, now, "session_blocker_cleared", { actor: "prune", durationMs: now - record.blocker.startedAt });
      removed++;
    }
    touchSessionBlockersHeld(held, now);
    return removed;
  }

  private syncSessionsForBlocker(key: string): void {
    for (const [id, s] of this.sessions) {
      if (noteKeyFor(s) !== key) continue;
      // The wait is projected beside the blocker, so a blocker that replaces a wait is published
      // as ONE update carrying both: no listener ever sees the session with neither hold.
      const blocker = this.blockerFor(s);
      const awaiting = this.awaitingFor(s);
      if (JSON.stringify([s.blocker ?? null, s.awaiting ?? null]) === JSON.stringify([blocker, awaiting])) continue;
      const next = { ...s, blocker, awaiting };
      this.sessions.set(id, next);
      this.emitSession(next);
    }
  }

  // ---- session awaitings (idle on purpose while a background process finishes) ----

  /** The wait this session declared, projected onto `Session.awaiting`. */
  private awaitingFor(s: Session): SessionAwaiting | null {
    return this.awaitings.get(noteKeyFor(s))?.awaiting ?? null;
  }

  /** A session's current declared wait, or null. */
  getAwaiting(sessionId: string): SessionAwaiting | null {
    const s = this.sessions.get(sessionId);
    return s ? this.awaitingFor(s) : null;
  }

  /**
   * Record (or re-declare) that this session is waiting on a background process and will
   * resume on its own when it reports back.
   *
   * Every declaration gets a new id, so a Clear sent from a view of an earlier one is refused. A
   * re-declaration keeps the wait's start time and its pending deliveries, moves the deadline and
   * restarts the wake watch: the session is mid-turn again, so only a turn after this one is its
   * wake. Refused for a session that is not live, whose task is already terminal, that has a
   * `request_input` pending (a question for the operator never hides behind a wait), or that
   * stands on a blocker (a human answer outranks a process, so the blocker wins).
   */
  reportAwaiting(
    sessionId: string,
    body: ReportAwaitingBody,
    now = Date.now(),
  ): { ok: true; awaiting: SessionAwaiting; created: boolean } | { ok: false; status: 400 | 404 | 409; error: string } {
    // The deadline is bounded against the daemon's own clock at the moment it arrives: it must
    // be in the future, and no further out than the ceiling, because a wait silences the
    // stuck-session alerts and a dead watcher must not hide a stalled session past it.
    if (!(body.expectedBy > now)) {
      return { ok: false, status: 400, error: "expectedBy must be in the future." };
    }
    const ceiling = now + SESSION_AWAITING_LIMITS.maxMinutes * 60_000;
    if (body.expectedBy > ceiling) {
      return {
        ok: false,
        status: 400,
        error: `expectedBy must be at most ${SESSION_AWAITING_LIMITS.maxMinutes} minutes from now.`,
      };
    }
    const s = this.sessions.get(sessionId);
    if (!s || s.state === "exited") return { ok: false, status: 404, error: "no matching session" };
    const task = s.task ? this.tasks.get(s.task.id) : undefined;
    if (task && isTerminalTask(task.status)) {
      return {
        ok: false,
        status: 409,
        error: `This session's task is already ${task.status}, so there is nothing left to wait for.`,
      };
    }
    if (this.pendingReviews(s.id).some((r) => r.kind === "input" && !isWorkflowRunCard(r))) {
      return {
        ok: false,
        status: 409,
        error: "This session has a request_input question pending for the operator. Wait for the answer instead of declaring a wait on a background process.",
      };
    }
    if (hasBlocker(s)) {
      return {
        ok: false,
        status: 409,
        error: "This session stands on a blocker, which already holds it. Clear the blocker first if it is resolved.",
      };
    }
    const key = noteKeyFor(s);
    const prev = this.awaitings.get(key)?.awaiting ?? null;
    const awaiting: SessionAwaiting = {
      // A new id for every declaration, re-declarations included: a Clear sent from a view of
      // an earlier declaration (an older reason or deadline) is refused rather than ending a
      // hold its sender never saw. `startedAt` is what carries the wait's age across them.
      id: randomUUID(),
      what: body.what,
      wakeSource: body.wakeSource,
      expectedBy: body.expectedBy,
      referenceUrl: body.referenceUrl ?? null,
      details: body.details ?? null,
      startedAt: prev?.startedAt ?? now,
      updatedAt: now,
    };
    const record: SessionAwaitingRecord = {
      noteKey: key, taskId: s.task?.id ?? null, sessionId: s.id, awaiting, settledAt: null,
      // A re-declaration keeps the deliveries still on their way: each will still start a turn
      // of Mission Control's own, whatever the session now says it is waiting for. A first
      // declaration starts from the deliveries Mission Control claimed into this session just
      // before it and whose prompt has not come back yet: claimed before the wait existed, but
      // landing after it, their turns are still Mission Control's.
      pendingNudges: this.awaitings.get(key)?.pendingNudges
        ?? outstandingAutomatedClaims(s.id, now - AWAITING_SEED_WINDOW_MS),
      // A re-declaration inside a turn still undecided (one that started while a delivery was
      // pending, its prompt not yet reported) keeps that turn undecided, so its prompt or its end
      // still decides it and a delivery that started it is still used up. Marked, because the
      // agent has just said it is still waiting: that turn can no longer be the wake.
      undecidedTurn: this.awaitings.get(key)?.undecidedTurn ?? false,
      redeclaredInTurn: this.awaitings.get(key)?.undecidedTurn ?? false,
      // Turns already judged stay judged across a re-declaration.
      judgedTurnAt: this.awaitings.get(key)?.judgedTurnAt ?? null,
    };
    // The declaration and its audit row commit together, and the caches follow the commit: a
    // failed insert leaves the previous wait (or none) standing everywhere, with no event.
    commitAwaiting(() => {
      upsertSessionAwaiting(record);
      logEvent(s.id, now, prev ? "session_awaiting_updated" : "session_awaiting_set", {
        actor: "session",
        what: awaiting.what,
        wakeSource: awaiting.wakeSource,
        expectedBy: awaiting.expectedBy,
        ...(prev ? { sinceMs: now - awaiting.startedAt } : {}),
      });
    });
    this.awaitings.set(key, record);
    this.awaitingSeenAt.set(key, now);
    this.awaitingLastState.set(key, s.state);
    this.awaitingDeclaredReport.set(key, this.lifecycleReport(s)?.ref ?? null);
    this.syncSessionsForAwaiting(key);
    return { ok: true, awaiting, created: !prev };
  }

  /**
   * End a session's declared wait. `actor` names who ended it: the session itself, the
   * operator, a controller (`session:<id>`), or the daemon (`wake`, `exit`, `task`, `input`,
   * `blocker`, `flag`). A session with none is a no-op that reports `false`.
   */
  clearAwaiting(sessionId: string, actor: string, resolution?: string, now = Date.now()): boolean {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    return this.clearAwaitingKey(noteKeyFor(s), s.id, actor, resolution, now);
  }

  private clearAwaitingKey(
    key: string,
    sessionId: string,
    actor: string,
    resolution: string | undefined,
    now: number,
    sync = true,
  ): boolean {
    const record = this.awaitings.get(key);
    if (!record) return false;
    // The delete and its `session_awaiting_cleared` row commit together, and the caches follow
    // the commit: a failed insert leaves the wait standing in SQLite and in the Registry.
    commitAwaiting(() => {
      deleteSessionAwaiting(key);
      this.logAwaitingCleared(sessionId, record, actor, resolution, now);
    });
    this.forgetAwaiting(key);
    if (sync) this.syncSessionsForAwaiting(key);
    return true;
  }

  /**
   * End a wait as the side effect of another write: a task ending, the preview switched off, a
   * session removed or pruned. A failure is logged and never stops that other write; the wait is
   * left standing, to a later reading, the prune or its own deadline. Returns whether it ended.
   */
  private tryClearAwaitingKey(
    key: string,
    sessionId: string,
    actor: string,
    resolution: string | undefined,
    now: number,
  ): boolean {
    try {
      return this.clearAwaitingKey(key, sessionId, actor, resolution, now);
    } catch (err) {
      console.error(`[registry] could not end the wait of session ${sessionId} (${actor}):`, err);
      return false;
    }
  }

  /** Drop a wait's in-memory state: its record and every map kept under its note key. */
  private forgetAwaiting(key: string): void {
    this.awaitings.delete(key);
    this.awaitingSeenAt.delete(key);
    this.awaitingLastState.delete(key);
    this.awaitingDeclaredReport.delete(key);
    this.awaitingPersonSends.delete(key);
  }

  /** The `session_awaiting_cleared` audit row for a wait that ended. */
  private logAwaitingCleared(
    sessionId: string,
    record: SessionAwaitingRecord,
    actor: string,
    resolution: string | undefined,
    now: number,
  ): void {
    logEvent(sessionId, now, "session_awaiting_cleared", {
      actor,
      durationMs: now - record.awaiting.startedAt,
      overdue: now >= record.awaiting.expectedBy,
      ...(resolution ? { resolution } : {}),
    });
  }

  /**
   * A task that reached a terminal status ends the wait declared for THAT task, matched the way
   * `clearBlockersForTask` matches, so a late terminal write for an earlier task cannot end the
   * wait a session declared for the task it holds now.
   */
  private clearAwaitingsForTask(task: Task, previous: Task | undefined, now = Date.now()): void {
    const sessionFor = (key: string) => [...this.sessions.values()].find((s) => noteKeyFor(s) === key);
    const keys = new Map<string, string>();
    for (const [key, record] of this.awaitings) {
      if (record.taskId === task.id) {
        keys.set(key, sessionFor(key)?.id ?? task.sessionId ?? previous?.sessionId ?? record.sessionId ?? key);
      }
    }
    for (const sid of [task.sessionId, previous?.sessionId]) {
      const s = sid ? this.sessions.get(sid) : undefined;
      if (!s || s.task?.id !== task.id) continue;
      const record = this.awaitings.get(noteKeyFor(s));
      if (record && record.taskId === null) keys.set(noteKeyFor(s), s.id);
    }
    for (const [key, sid] of keys) this.tryClearAwaitingKey(key, sid, "task", `task ${task.status}`, now);
  }

  /**
   * Watch the session that declared a wait, on every emit, for the turn that ends it.
   *
   * Which turn that is, and whether a turn is the session's own wake or one of Mission Control's
   * own nudges, is decided by `judgeTurn` (`awaiting-attribution.ts`), a pure function of the
   * stored wait and this reading. This gathers the reading, stores what it decides, and
   * publishes a wake. Only confirmed states are read, so a restart neither invents a turn from
   * discovery's presumed `working` nor misses one already under way.
   *
   * Mutates `s` rather than re-syncing, because this runs inside `emitSession` on the very
   * object about to be emitted: re-syncing would emit the session twice.
   */
  private observeAwaitingTurn(s: Session): void {
    if (this.awaitings.size === 0) return;
    const key = noteKeyFor(s);
    const record = this.awaitings.get(key);
    if (!record) return;
    const now = Date.now();
    // An `exited` reading is provisional: `beginEviction` emits it before its linger, and a
    // process the next sweep sees again cancels the eviction. The wait ends when the session
    // is actually removed (`remove`), never here.
    if (s.state === "exited") return;
    this.awaitingSeenAt.set(key, now);
    const holder = record.sessionId ? this.sessions.get(record.sessionId) : undefined;
    if (record.sessionId !== s.id && (!holder || holder.state === "exited")) {
      // The last session seen holding the wait (a resumed process can hold the key under a new
      // id), so a clear with no live holder still logs under a session. Taken over only from a
      // holder that is gone, so two live sessions sharing the key never trade it on each emit.
      const held = { ...record, sessionId: s.id };
      upsertSessionAwaiting(held);
      this.awaitings.set(key, held);
      this.observeAwaitingTurn(s);
      return;
    }
    // A live sibling on the same key (a resumed process while the old one lingers) only keeps the
    // key fresh. Its readings are not the holder's turns, and one last-state shared by the two
    // would read each session's state change as the other's turn starting or ending.
    if (record.sessionId !== s.id) return;
    // A presumed state says nothing about turns: discovery presumes `working` until a hook, a
    // transcript or a driver confirms what the session is doing.
    if (!s.stateConfirmed) return;
    const last = this.awaitingLastState.get(key);
    this.awaitingLastState.set(key, s.state);
    // A fresh idle report is one from the session's own lifecycle source other than the very
    // report the wait was declared against, judged by identity rather than by its millisecond.
    const report = this.lifecycleReport(s);
    const judged = judgeTurn(record, {
      now,
      state: s.state,
      last,
      active: agentActive(s),
      prompt: this.awaitingTurnPrompts.get(s.id) ?? null,
      reportsPrompts: this.promptReporters.has(s.id),
      freshIdleAt: report && report.state === "idle" && report.ref !== this.awaitingDeclaredReport.get(key) ? report.at : null,
      // The transcript's turn marker is read whenever the reading itself came from the
      // transcript, whose sweeps can miss a turn whole. Decided by the source of this reading,
      // not by `hooksSeen`, which `report_status` or a reloaded event log can set on a session
      // whose lifecycle still arrives only through its transcript. A fresh hook overlay reports
      // each turn as it starts, so its marker is not needed.
      passiveTurnStartedAt: report?.source === "transcript" ? this.passiveTurnStartedAt(s) : null,
    });
    if (judged.wake) {
      this.endAwaitingFromTurn(s, key, "wake", now);
      return;
    }
    this.storeAwaiting(key, record, judged.next);
  }

  /** Persist and cache a wait a judgement changed; an unchanged record is left alone. */
  private storeAwaiting(key: string, record: SessionAwaitingRecord, next: SessionAwaitingRecord): void {
    if (next === record) return;
    upsertSessionAwaiting(next);
    this.awaitings.set(key, next);
  }

  /**
   * This session's current report from its own lifecycle source: what it says, when (in that
   * source's time), and the report itself, which is a new object for every hook and every
   * transcript read. The same precedence discovery applies (`mergeDiscovered`): a fresh hook
   * overlay, else a fresh transcript read, else null. Only those two: each changes only when the
   * agent's own lifecycle moves, unlike the session's activity stamp.
   */
  private lifecycleReport(
    s: Session,
  ): { state: Session["state"]; at: number; ref: object; source: "hook" | "transcript" } | null {
    const now = Date.now();
    const overlay = this.overlayFor(s);
    if (overlay && now - overlay.updatedAt < OVERLAY_TTL_MS) {
      return { state: overlay.state, at: overlay.lastActivity, ref: overlay, source: "hook" };
    }
    const passive = this.passiveStateFor(s);
    if (passive && now - passive.updatedAt < OVERLAY_TTL_MS) {
      return { state: passive.state, at: passive.lastActivity, ref: passive, source: "transcript" };
    }
    return null;
  }

  /**
   * End a wait from inside `emitSession`, on the very object about to be emitted, for
   * `observeAwaitingTurn`'s reason: re-syncing there would emit the session twice.
   */
  private endAwaitingFromTurn(s: Session, key: string, actor: string, now: number): void {
    this.clearAwaitingKey(key, s.id, actor, undefined, now, false);
    s.awaiting = null;
    for (const [id, other] of this.sessions) {
      if (noteKeyFor(other) !== key || !other.awaiting) continue;
      const cleared = { ...other, awaiting: null };
      this.sessions.set(id, cleared);
      // A sibling sharing the key has no emit of its own coming, so a client holding its wait
      // would keep drawing it. The waking session is published by the emit this runs inside.
      if (id !== s.id) this.emitSession(cleared);
    }
  }

  /**
   * A prompt reported for a waiting session whose turn started before its prompt was known
   * (an SDK driver's state can arrive before the prompt hook), decided by `judgeLatePrompt`.
   */
  private observeAwaitingPrompt(s: Session, prompt: readonly string[]): void {
    const key = noteKeyFor(s);
    const record = this.awaitings.get(key);
    if (!record?.undecidedTurn) return;
    const judged = judgeLatePrompt(record, prompt);
    if (judged.wake) {
      this.clearAwaiting(s.id, "wake");
      return;
    }
    this.storeAwaiting(key, record, judged.next);
  }

  /** The fingerprints a prompt hook event reports for its turn, or null for any other event. */
  private hookPromptKeys(spec: HookSpec, evt: HookIngest): string[] | null {
    const keys = [spec.promptText(evt), spec.submittedPromptText(evt)]
      .filter((text): text is string => typeof text === "string" && text.trim().length > 0)
      .map((text) => injectionFingerprint(text));
    return keys.length ? keys : null;
  }

  /**
   * Store on a waiting session's wait one delivery Mission Control's own automation claimed into
   * it (from `onAutomatedDelivery`), with its text's fingerprint, or, `released`, remove the one
   * claimed at `at`, which provably never landed.
   *
   * One entry per delivery, so two deliveries that both land are two turns of Mission Control's
   * own, each matched to its turn by that turn's prompt. A withdrawn delivery removes only itself.
   *
   * Wired by the daemon, and stored rather than kept in memory: the turn a delivery starts may
   * only be observed after a restart, and the reloaded wait must still know it is Mission
   * Control's nudge and not the session's wake.
   */
  noteAutomatedDelivery(sessionId: string, at: number, textKey: string, released = false): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    const key = noteKeyFor(s);
    const record = this.awaitings.get(key);
    if (!record) return;
    // A person sent these exact words moments ago and their turn may not have started yet: this
    // delivery is contested by those sends from the start (see `notePersonDelivery`).
    const contestedBy = released ? [] : this.recentPersonSends(key, at).filter((send) => send.key === textKey).map((send) => send.id);
    this.storeAwaiting(key, record, recordAutomatedDelivery(record, { at, key: textKey, released }, contestedBy));
  }

  /**
   * Store on a waiting session's wait that a person's own words (from `onPersonDelivery`) are
   * about to be written into it: the operator's, or a controlling session's. `released` takes
   * back the send `id` because it provably never landed.
   *
   * A person's turn is always the wake, and it needs no help being one when its prompt is its
   * own. It does when the words are byte-for-byte those of an automated delivery still pending
   * on the wait: the prompt then matches that nudge, and the person's turn would be used up as
   * Mission Control's. So every pending delivery of the same words records this send as
   * contesting it (`contestedBy`), stored on the wait, which `consumeNudge` reads as the
   * wake. The send is also remembered for a couple of minutes, for an automated delivery of the
   * same words claimed after it.
   *
   * A send taken back leaves no person's turn to come, so it withdraws its own claim and only
   * its own: another send of the same words, even one made before a daemon restart, still
   * contests the delivery. Otherwise the automated delivery's own turn would read as the wake
   * and end a wait whose process may still be running, or a person's turn as the nudge.
   */
  notePersonDelivery(delivery: { sessionId: string; id: string; at: number; key: string; released: boolean }): void {
    const s = this.sessions.get(delivery.sessionId);
    if (!s) return;
    const key = noteKeyFor(s);
    const record = this.awaitings.get(key);
    if (!record) return;
    // The claims on the stored wait are `recordPersonDelivery`'s, written first. The recent-sends
    // window is the Registry's own in-memory bookkeeping and follows that write, so a send
    // refused because the wait could not be written leaves no contest behind either.
    this.storeAwaiting(key, record, recordPersonDelivery(record, delivery));
    if (delivery.released) {
      const sends = (this.awaitingPersonSends.get(key) ?? []).filter((send) => send.id !== delivery.id);
      if (sends.length > 0) this.awaitingPersonSends.set(key, sends);
      else this.awaitingPersonSends.delete(key);
    } else {
      this.awaitingPersonSends.set(
        key,
        [...this.recentPersonSends(key, delivery.at), { id: delivery.id, at: delivery.at, key: delivery.key }].slice(-32),
      );
    }
  }

  /** The person deliveries into this wait's session still inside the contest window at `now`. */
  private recentPersonSends(key: string, now: number): Array<{ id: string; at: number; key: string }> {
    return (this.awaitingPersonSends.get(key) ?? []).filter((send) => now - send.at <= AWAITING_CONTEST_WINDOW_MS);
  }

  /**
   * Carry a declared wait across a note-key rotation, at every boundary a blocker moves: the
   * process that declared it is the same one, so it still waits for the same thing, and a card
   * and automation guards reading the new key must still see it.
   */
  moveAwaitingKey(fromKey: string, toKey: string): void {
    if (fromKey === toKey) return;
    const record = this.awaitings.get(fromKey);
    if (!record) return;
    moveSessionAwaiting(fromKey, toKey);
    this.awaitings.delete(fromKey);
    this.awaitings.set(toKey, { ...record, noteKey: toKey });
    for (const map of [
      this.awaitingSeenAt, this.awaitingLastState, this.awaitingDeclaredReport, this.awaitingPersonSends,
    ] as Map<string, unknown>[]) {
      if (!map.has(fromKey)) continue;
      map.set(toKey, map.get(fromKey));
      map.delete(fromKey);
    }
    // Re-project onto whoever already holds the destination key, as `moveBlockerKey` does.
    this.syncSessionsForAwaiting(toKey);
  }

  /**
   * Drop waits whose session has not been seen live for `graceMs`. A restart that lost the
   * agent process (an SDK session dies with the daemon) must not leave its card awaiting a
   * process nobody is running; the grace lets a terminal session be rediscovered first.
   * Gated on the first completed sweep, like every liveness prune here.
   */
  pruneAwaitings(graceMs: number, now = Date.now()): number {
    if (!this.sweptSessions || this.awaitings.size === 0) return 0;
    const live = new Set(
      [...this.sessions.values()].filter((s) => s.state !== "exited").map((s) => noteKeyFor(s)),
    );
    let removed = 0;
    for (const key of this.awaitings.keys()) {
      if (live.has(key)) {
        this.awaitingSeenAt.set(key, now);
        continue;
      }
      const seen = this.awaitingSeenAt.get(key);
      if (seen === undefined) {
        this.awaitingSeenAt.set(key, now);
        continue;
      }
      if (now - seen < graceMs) continue;
      // Logged under the last session seen holding the wait, so the audit row is found by
      // session id even though no live session holds the key now.
      if (this.tryClearAwaitingKey(key, this.awaitings.get(key)?.sessionId ?? key, "exit", undefined, now)) removed++;
    }
    return removed;
  }

  private syncSessionsForAwaiting(key: string): void {
    for (const [id, s] of this.sessions) {
      if (noteKeyFor(s) !== key) continue;
      const awaiting = this.awaitingFor(s);
      if (JSON.stringify(s.awaiting ?? null) === JSON.stringify(awaiting)) continue;
      const next = { ...s, awaiting };
      this.sessions.set(id, next);
      this.emitSession(next);
    }
  }

  // ---- goals (what a session is attempting to solve) ----

  /**
   * Keep the human's ask from a `UserPromptSubmit`, as the raw material for this session's
   * Goal.
   *
   * The full prompt already arrives on every one of these events and is thrown away:
   * the spec's `toState` trims it to 120 chars for `activity`, which is the right thing for a
   * ticker ("what is it doing this second") and the wrong length and lifetime for a goal.
   * `evt.prompt` is the only place the whole text exists, and only for this tick.
   *
   * Most of what arrives here is not a prompt at all - 200 of 396 real events on this
   * machine were `<task-notification>` blocks from background tasks reporting in - so
   * `substantivePrompt` returning null is the COMMON path, not an error one. Storing
   * nothing then is what keeps a goal describing the last thing a human actually asked for,
   * rather than being overwritten by machinery every time a task finishes.
   *
   * The first prompt establishes an immediate provisional objective. Later prompts update the
   * tactical focus but deliberately leave that objective standing until the intent reconciler
   * classifies them. This is the safety boundary between "fix this small thing next" and "the
   * whole session is now about this small thing". Prompt revisions, not `source`, are the
   * reconciler's durable queue.
   *
   * WHICH event carries a prompt and WHAT inside it a human actually typed are both the
   * harness's to answer - `UserPromptSubmit` is Claude's event name and the scaffolding
   * grammar is Claude's syntax - so both live behind `HookSpec.promptText` and this reads
   * neither directly. A harness whose bridge fires no prompt event answers null throughout,
   * and a session simply has no captured prompt for the refiner to work from. The same rule
   * puts the unreshaped text behind `HookSpec.submittedPromptText` rather than reading
   * `evt.prompt` here; see `isDaemonAuthoredPrompt` for why authorship needs it.
   */
  private captureHookGoalPrompt(s: Session, spec: HookSpec, evt: HookIngest, now: number): void {
    const prompt = spec.promptText(evt);
    if (!prompt) return;
    if (this.isSeededLaunchEcho(s, prompt)) return;
    // Authorship BEFORE the human claim. When Mission Control has typed the same words as a
    // pending human follow-up, claiming first would hand the daemon's packet the human's
    // revision and leave the human's own echo to be swallowed as the daemon's. Checked first,
    // the packet spends its own owed echo and the human entry waits for its real one.
    //
    // A review message owes its echo on its durable delivery row as well, so a
    // restart between the delivery and its echo cannot capture the daemon's text as the Goal.
    // Both debts describe the same one delivery, so one arrival spends both: evaluated without
    // short-circuiting, or the in-memory claim would leave the durable one to swallow the
    // operator's next copy of the same words.
    const noteKey = noteKeyFor(s);
    const submittedText = spec.submittedPromptText(evt);
    // An arrival that spends the echo of a delivery the runtime then refuses was never that
    // delivery's echo: it is the operator's, and is captured once the refusal is known.
    const reviewEcho = claimReviewDeliveryEcho(noteKey, submittedText === null ? [prompt] : [submittedText, prompt], now,
      () => { this.captureAcceptedPrompt(s.id, prompt, noteKey); });
    const daemonEcho = this.isDaemonAuthoredPrompt(s, spec, evt, prompt);
    const workflowV2Echo = typedByWorkflowV2(noteKey,
      (submittedText === null ? [prompt] : [submittedText, prompt]).map(injectionFingerprint));
    if (reviewEcho || daemonEcho || workflowV2Echo) return;
    const claim = this.claimHumanFollowUpEcho(s, spec, evt, prompt, now);
    if (claim.kind === "skip") return;
    // A prompt the operator typed through Remote Control reaches this hook too. Its Remote Control
    // turn captures it, with the words Claude Code recorded, so it is not captured twice.
    if (claim.kind !== "capture" && this.isRemoteTurnPrompt(s, evt.promptId, prompt)) return;
    if (evt.promptId) rememberPromptId(this.hookCapturedPromptIds, s.id, evt.promptId);
    if (claim.kind === "capture") {
      // Claim, capture and mark are one synchronous stretch. The acknowledging door resumes
      // on a later tick, so it sees either the untouched entry or the captured one, and a
      // capture that returns null or throws leaves the entry for that door to record.
      //
      // The echo is spent FIRST, whatever the capture then does: it has arrived, and an entry
      // still open to it would absorb the next identical send's echo instead.
      markHumanEchoSeen(claim.ticket, now);
      if (this.captureAcceptedPrompt(s.id, claim.spokenWords ?? prompt, noteKey, now)) {
        markHumanEchoCaptured(claim.ticket, { echoed: true, now });
      }
      return;
    }
    this.captureAcceptedPrompt(s.id, prompt, noteKey, now);
  }

  /**
   * Whether this prompt is the echo of a human follow-up an SDK send door is handling.
   *
   * The follow-up's other door. `SdkSupervisor.send` and `PendingTurnManager.deliverSdk`
   * register every human SDK follow-up before the driver takes it and capture it themselves
   * on acknowledgement, and then the agent reports the same text back here. Whichever door
   * gets there first captures it; the second is skipped. See `ExpectedHumanEcho` for the
   * lifetime and for why a retype, being its own send, is still heard.
   *
   * Matched on the submitted text first and the reshaped prompt second, for the reason
   * `isDaemonAuthoredPrompt` gives.
   */
  private claimHumanFollowUpEcho(
    s: Session,
    spec: HookSpec,
    evt: HookIngest,
    prompt: string,
    now: number,
  ): HumanEchoClaim {
    const noteKey = noteKeyFor(s);
    const submitted = spec.submittedPromptText(evt);
    const bySubmitted = submitted === null
      ? { kind: "none" as const }
      : claimHumanEcho(s.id, noteKey, submitted, now);
    if (bySubmitted.kind !== "none" || submitted === prompt) return bySubmitted;
    return claimHumanEcho(s.id, noteKey, prompt, now);
  }

  /**
   * Whether Mission Control typed this prompt itself.
   *
   * A prompt event says a prompt was submitted. It does not say who wrote it, and every
   * non-human path that drives a session - Foreman's recovery packets, workflow repair and
   * evidence-preflight delivery, the skills broadcast, the retro packet, the restart
   * continuation - lands as an ordinary user turn, byte-identical in shape to a typed one.
   * Round 0 of a work item is the human's ask delivered verbatim, so nothing may be prepended
   * to make one recognisable; the only moment authorship is known is the moment of delivery,
   * and `recordInjection` is where the daemon writes it down.
   *
   * Both the SDK send door (`sdk/deliver.ts`) and the composer door (`pending-turns.ts`)
   * already refuse to seed a Goal from a delivery they know is not the human's. This is the
   * hook door and it used to be the only one that guessed, so a completion-review packet
   * became the session's ask, was frozen onto the next workflow run, and came back to the
   * agent labelled "Original user goal" - the review then judging the work against Mission
   * Control's own complaint.
   *
   * Matched on the SUBMITTED text, never on `promptText`'s reading of it: the goal reading
   * collapses whitespace, so a multi-line packet arrives as one line and hashes to nothing
   * that was recorded. The reshaped form is checked too, for a harness whose bridge reports
   * an already-normalised prompt - a false match there costs a duplicate of text the daemon
   * really did send.
   *
   * CONSUMING, and that is the difference between suppressing an echo and deafening the
   * session. One delivery owes exactly one echo, so `claimInjectionEcho` spends it and the
   * same text arriving a second time is captured as the instruction it now is. Text equality
   * alone would mean a human who scrolls back, copies a packet out of the transcript and
   * sends it again to redirect the work is silently ignored - unable to move the Goal by
   * saying the same thing twice, with nothing on screen to say why. `isSeededLaunchEcho`
   * bounds its own suppression for exactly this reason; this bounds by delivery count rather
   * than by turn generation, because a packet can arrive at any point in a conversation
   * while a launch can only arrive at the start of one.
   *
   * Deliberately keyed off the in-memory delivery record, which a daemon restart forgets. A
   * restart between a delivery and its echo lets that one packet through, exactly as it lets
   * the conversation log mis-label that turn today; nothing is silently wrong for longer than
   * the tick it happened in.
   */
  private isDaemonAuthoredPrompt(
    s: Session,
    spec: HookSpec,
    evt: HookIngest,
    prompt: string,
  ): boolean {
    const submitted = spec.submittedPromptText(evt);
    const delivered = (submitted !== null && claimInjectionEcho(s.id, submitted, evt) !== undefined)
      || claimInjectionEcho(s.id, prompt, evt) !== undefined;
    return delivered && !this.isRelayedWorkItemIntent(s, submitted, prompt);
  }

  /**
   * Whether a delivery this daemon made was carrying the HUMAN'S words rather than its own.
   *
   * `recordInjection` answers who TYPED a turn, which is the right question for the
   * conversation log: Foreman really did type it, and crediting the operator would hide the
   * machinery doing its job. The Goal needs the other question - who WROTE it - and the two
   * answers differ for exactly one payload. Round 0 of a work item is `item.intent`, the
   * operator's own text delivered verbatim (see `payloadFor`), so suppressing it would leave
   * a queued instruction moving nothing: no focus on the card, no revision for the intent
   * reconciler, and `resolvedSessionIntent` still describing whatever the session launched
   * with. Every OTHER recorded payload is prose this daemon composed - recovery packets, fix
   * rounds, repair and preflight packets, the skills broadcast, the retro, the restart
   * continuation - and none of them is anybody's ask.
   *
   * The queue is the source of that fact and is consulted rather than re-derived, so nothing
   * here pattern-matches on what a packet looks like. Fix rounds are `renderFixPrompt`
   * output and never equal an intent, so they stay suppressed.
   *
   * Compared with whitespace collapsed, because the two candidates reach here shaped
   * differently: `submittedPromptText` is the payload verbatim while `promptText` has already
   * been through the harness's grammar.
   */
  private isRelayedWorkItemIntent(
    s: Session,
    submitted: string | null,
    prompt: string,
  ): boolean {
    const flatten = (text: string): string => text.replace(/\s+/g, " ").trim();
    const candidates = new Set([flatten(prompt), ...(submitted ? [flatten(submitted)] : [])]);
    return listQueueItems(noteKeyFor(s)).some((item) => candidates.has(flatten(item.intent)));
  }

  /**
   * Whether this hook prompt is a launch this conversation's Goal was already seeded from.
   *
   * A managed launch reaches the Goal pipeline twice, by two doors that cannot see each
   * other. `SdkSupervisor` captures the operator's own request the moment the conversation
   * binds, and then the composed prompt - that request plus the repository manifest, the
   * execution authorization and the task kind's contract - is delivered to the agent, whose
   * prompt hook reports it back here. Both are accepted human instructions by every test
   * available at each door, so both opened a revision, and the second one made the durable
   * objective look amended by text no human wrote.
   *
   * Every later human follow-up on an SDK session has the same two doors, and those meet
   * through the expected-echo ledger instead (`claimHumanFollowUpEcho`): the send registers
   * the text it is about to hand the driver, so the echo carries the same words and can be
   * matched exactly. The launch cannot use it, because what the hook reports is the COMPOSED
   * prompt and not the request the supervisor captured, so it keeps this fingerprint check.
   *
   * That second revision is what wedged automatic completion. `refine` classifies it against
   * the first, an `amend` verdict has to survive `amendmentPreservesObjective`, and the
   * platform's contract sections do not read as an extension of the operator's ask. The
   * revision then stays unresolved with `relationship: "unclear"` FOREVER - the retry key is
   * set, nothing clears it, `resolvedSessionIntent` returns null from then on, and Foreman's
   * prompted wrap-up skips the session at "the latest instruction has unresolved intent"
   * every tick. A dispatched task simply never reaches the Workflow it was bound to.
   *
   * ALL THREE CONJUNCTS ARE LOAD-BEARING, and each guards a different failure:
   *
   * - The echo fingerprint is what makes this the launch rather than something shaped like
   *   it. Absent (a marker predating the column) it never matches, and the old duplicate
   *   comes back rather than a real message going missing.
   * - `promptRevision >= 1` is what makes it ALREADY SEEDED. A terminal or Pi launch has no
   *   supervisor door: its hook IS the only capture, and suppressing it on the fingerprint
   *   alone would leave those sessions with no Goal at all. Requiring a revision to exist
   *   first means the first delivery always lands and only a duplicate is refused - which
   *   also, for free, absorbs the identical turn `deliverIntent` writes when it retries an
   *   unacknowledged paste.
   * - Generation zero is what makes it THIS DELIVERY. Without it the suppression never
   *   expires, and a human who copies the prompt back out of the transcript to rerun the
   *   task is silently ignored. See the window comment on the check itself.
   *
   * Ordering is not assumed as a matter of taste: `SdkBound` precedes the first
   * `UserPromptSubmit` in 238 of 238 dispatched sessions on this machine, minimum gap 84ms,
   * because the bind arrives on the driver's init frame and the hook cannot fire until the
   * agent has the prompt. If that ever inverted, the hook would seed revision one and the
   * supervisor would add the operator's request as revision two - still wrong, but wrong in
   * the direction the reconciler handles, since a narrower human ask against a broader
   * objective is exactly the `steer` it is built to read.
   */
  private isSeededLaunchEcho(s: Session, prompt: string): boolean {
    const noteKey = noteKeyFor(s);
    const marker = this.launchTurns.get(noteKey);
    if (!marker?.echoFingerprint) return false;
    if ((this.goals.get(noteKey)?.promptRevision ?? 0) < 1) return false;
    // THE DELIVERY WINDOW. A marker lives as long as its conversation does, so matching on
    // it alone would suppress the launch text FOREVER - including a human who scrolls back,
    // copies the prompt out of the transcript and sends it again to rerun the task. That is
    // an accepted instruction and it has to open a revision.
    //
    // A launch is delivered before its conversation has finished anything, so the window is
    // exactly "no turn has completed yet". `completeWorkCycle` is the only thing that
    // advances the generation, and it runs on the harness's turn-end signal, so generation
    // zero means the opening turn is still the one in progress. It reads from
    // `session_work_cycles`, so a daemon restart mid-session does not re-arm the window,
    // and a fresh dispatch has no row at all.
    //
    // This keeps the retry it is meant to absorb: `deliverIntent` re-pastes an
    // unacknowledged prompt within the same opening turn, which is still generation zero.
    // The case it now lets through is the one that arrives after the agent has parked,
    // which is the only way a human can be the one re-sending it.
    if ((s.workCycle?.generation ?? 0) > 0) return false;
    return marker.echoFingerprint === launchEchoFingerprint(prompt);
  }

  /**
   * The Remote Control turn a driver-run session is running right now (plan section 4): from the
   * driver's `started` emission until its `endedAt` one, null otherwise. `text` is the prompt
   * hook's, null until the hook fires, and is never replaced by the transcript's while the turn
   * runs.
   */
  currentRemoteTurn(sessionId: string): SdkRemoteTurn | null {
    const turn = this.remoteTurns.get(sessionId);
    return turn ? { ...turn } : null;
  }

  /**
   * One `remote_turn` from a session's driver. The turn's working state and `turn_in_progress`
   * travel on the driver's own `state` and `turn_done` events like any other turn's; this keeps the
   * current remote turn, and on its ending captures the prompt as the operator's steering.
   */
  private applyRemoteTurn(s: Session, evt: Extract<SdkEvent, { kind: "remote_turn" }>, now: number): void {
    const { kind: _kind, endedAt, ...turn } = evt;
    if (turn.promptId) rememberPromptId(this.remotePromptIds, s.id, turn.promptId);
    if (endedAt === undefined) {
      this.remoteTurns.set(s.id, turn);
      return;
    }
    // Only its own ending clears it: a later phone message may already have started a new turn
    // while this one's transcript row was being read.
    if (this.remoteTurns.get(s.id)?.commandUuid === turn.commandUuid) this.remoteTurns.delete(s.id);
    // The phone inbox completes the answers this turn gave with the device its row named.
    this.emit("remote_turn_ended", { sessionId: s.id, turn } satisfies RemoteTurnEnded);
    if (!turn.text) return;
    // The operator's own prompt hook may have captured these words first (an older bridge, or a
    // hook that beat the driver's pairing); then they are in Goal already.
    if (turn.promptId && this.hookCapturedPromptIds.get(s.id)?.includes(turn.promptId)) return;
    // Accepted when it started, not when it ended: the agent reply it answers sits before the
    // phone's row, which is written at submission. Endings arrive in start order (the driver's
    // tracker), so an earlier phone message never lands after a later one.
    this.captureAcceptedPrompt(s.id, turn.text, noteKeyFor(s), now, turn.startedAt);
  }

  /**
   * Whether a prompt the operator's settings hook reported belongs to a Remote Control turn,
   * which captures it itself. By `prompt_id` when the hook sent one; from a bridge too old to send
   * it, by the running remote turn whose text it is (or whose text is not known yet).
   */
  private isRemoteTurnPrompt(s: Session, promptId: string | undefined, prompt: string): boolean {
    if (promptId) return this.remotePromptIds.get(s.id)?.includes(promptId) ?? false;
    const turn = this.remoteTurns.get(s.id);
    return turn !== undefined && (turn.text === null || turn.text.trim() === prompt.trim());
  }

  private forgetRemoteTurns(id: string): void {
    this.remoteTurns.delete(id);
    this.remotePromptIds.delete(id);
    this.hookCapturedPromptIds.delete(id);
  }

  /**
   * Put one accepted human instruction into the runtime-neutral Goal pipeline.
   *
   * Hook adapters decide which hook payload contains a human prompt and SDK callers decide
   * which acknowledged turns were human-authored. Both meet here, after acceptance. The
   * expected key is the ownership guard: an SDK send can wait behind another operation, and
   * a prompt accepted for one native conversation must never seed the Goal of a replacement
   * conversation that bound while the acknowledgement was in flight.
   */
  captureAcceptedPrompt(
    id: string,
    prompt: string,
    expectedNoteKey: string,
    now = Date.now(),
    /**
     * When the instruction was submitted, if earlier than its capture: a Remote Control turn is
     * captured when it ends, but its reply context and order are those of its submission.
     */
    acceptedAt = now,
  ): SessionGoal | null {
    const s = this.sessions.get(id);
    if (!s || noteKeyFor(s) !== expectedNoteKey) return null;
    const text = prompt.trim();
    if (!text) return null;
    const raw = clampPrompt(text);
    const prev = this.getGoal(id);
    const releasesHandoff = isStandaloneHandoffRelease(raw);
    if (releasesHandoff && (!prev || isHandoffReleaseOnlyGoal(prev))) {
      return this.mergeGoal(id, { handoffReleasedAt: now }, now);
    }
    const firstObjective = !prev?.objective;
    const revision = (prev?.promptRevision ?? 0) + 1;
    // An `unclear` verdict resolved its revision without incorporating it anywhere, and this
    // capture is about to overwrite both that verdict and the only copy of its text (`prompt`).
    // Re-queue it ahead of the new instruction instead: the refiner reconsiders it with the
    // newer context, and accepting the objective as is records it as steering with the rest.
    const unclearHead = prev && prev.relationship === "unclear" && prev.prompt &&
      prev.promptRevision >= 1 && prev.resolvedPromptRevision === prev.promptRevision &&
      prev.pendingPrompts.length === 0
      ? { revision: prev.promptRevision, prompt: prev.prompt,
          ...(prev.latestPromptAcceptedAt === undefined ? {} : { acceptedAt: prev.latestPromptAcceptedAt }) }
      : null;
    const patch: GoalPatch = {
      ...(releasesHandoff ? { handoffReleasedAt: now } : {}),
      latestPromptAcceptedAt: acceptedAt,
      ...recentPromptHistory(prev, { revision, digest: promptDigest(raw), acceptedAt }),
      prompt: raw,
      focus: goalLine(raw),
      relationship: null,
      rationale: null,
      // The verdict this clears was the only thing the policy described.
      contextPolicy: null,
      contextPending: null,
      promptRevision: revision,
      ...(unclearHead ? { resolvedPromptRevision: unclearHead.revision - 1 } : {}),
      pendingPrompts: [
        ...(unclearHead ? [unclearHead] : prev?.pendingPrompts ?? []),
        { revision, prompt: raw, acceptedAt },
      ],
      ...(firstObjective
        ? {
            objective: raw,
            // A pre-feature row cannot recover its opening ask from a later prompt.
            ...(!prev?.promptRevision && !prev?.prompt ? { openingPrompt: prompt } : {}),
            text: goalLine(raw),
            source: "heuristic" as const,
            objectiveVersion: Math.max(1, prev?.objectiveVersion ?? 0),
          }
        : {}),
    };
    if (!firstObjective) return this.mergeGoal(id, patch, now);
    const carried = this.carriedIntentFor(s, expectedNoteKey);
    if (carried) {
      return this.seedCarriedIntent(s, carried, patch, raw, revision,
        !unclearHead && (prev?.pendingPrompts.length ?? 0) === 0, now);
    }
    // The seed is the one objective write capture makes, logged as the conversation's opening.
    return this.applyIntentChange(id, { patch, origin: "opening", actor: "daemon", instruction: raw }, now);
  }

  /**
   * The intent a new conversation for a task starts from (docs/plans/editable-intent, phase 5,
   * plan section 7), or null to seed from its first instruction as before. With the
   * `editable-intent` preview on and a task behind the session: the task's newest change from
   * another conversation, other than a stop-asking row, when it is newer than the task's saved
   * prompt (`intentEditedAt`, or the task's creation when the prompt was never edited). Whichever
   * changed most recently wins (D21). The task's saved prompt is never rewritten here.
   */
  private carriedIntentFor(s: Session, noteKey: string): { change: SessionIntentChange; task: Task } | null {
    if (!featureEnabled(EDITABLE_INTENT_FLAG_ID)) return null;
    const task = this.taskForSession(s.id, s.cwd);
    if (!task) return null;
    const change = newestTaskIntentChange(task.id, noteKey);
    if (!change?.objective.trim()) return null;
    return change.createdAt > (task.intentEditedAt ?? task.createdAt) ? { change, task } : null;
  }

  /**
   * Seed a new conversation's objective from the task's carried intent: logged as `carry_over` by
   * the daemon, unclicked, and announced with an intent notice that queues behind the first turn.
   * `openingPrompt` still records the first instruction verbatim.
   *
   * The first instruction does not overwrite the carried text. When it is the task's own
   * dispatched prompt, the timestamps already decided the carried intent is newer, so it is
   * recorded as steering at once, with no model call. Any other first message stays queued and the
   * refiner classifies it against the carried intent like a later instruction
   * (`intentCarriedOver`), rather than forcing `initial`.
   */
  private seedCarriedIntent(
    s: Session,
    carried: { change: SessionIntentChange; task: Task },
    patch: GoalPatch,
    instruction: string,
    revision: number,
    queueEmpty: boolean,
    now: number,
  ): SessionGoal | null {
    const objective = carried.change.objective;
    const dispatched = queueEmpty && this.isTaskDispatchedPrompt(s, carried.task, instruction);
    const rationale = `${INTENT_CARRIED_OVER_RATIONALE} the task's dispatched prompt is older than the intent carried from an earlier conversation, so it was recorded as steering.`;
    const steering: WorkflowSteeringNote | undefined = dispatched
      ? { revision, instruction, relationship: "steer",
          rationale: rationale.slice(0, WORKFLOW_STEERING_LIMITS.rationale), timestamp: now }
      : undefined;
    const prepared = this.prepareIntentChange(s.id, {
      patch: {
        ...patch,
        objective,
        text: goalLine(objective),
        // An applied intent, not a raw prompt awaiting refinement.
        source: "model",
        ...(dispatched ? { relationship: "steer", rationale, resolvedPromptRevision: revision, pendingPrompts: [] } : {}),
      },
      origin: "carry_over",
      actor: "daemon",
      instruction: `Carried over from version ${carried.change.objectiveVersion} of an earlier conversation for this task.`,
      ...(steering ? { steering } : {}),
    }, now);
    if (!prepared) return null;
    const change = prepared.persist();
    // The seed has committed: a failing subscriber must not stop the session being told, since
    // the next prompt sees the carried objective and never seeds (or notifies) again.
    try {
      prepared.publish();
    } catch (error) {
      console.error(`[intent] publishing the carry-over of ${s.id} failed:`, error instanceof Error ? error.message : String(error));
    }
    // After the commit: the session is told the intent it now works to. Its first turn is in
    // progress, so the notice queues behind it (contract C4).
    sendIntentNotice(s.id, intentChangedNotice(prepared.goal.objectiveVersion, objective), change?.id);
    return prepared.goal;
  }

  /**
   * Whether a conversation's first instruction is its task's own dispatched prompt: the launch
   * marker's echo fingerprint (a terminal or Pi launch's composed prompt, as its hook reports it),
   * or the task's saved prompt (what an SDK launch captures as the operator's request).
   */
  private isTaskDispatchedPrompt(s: Session, task: Task, prompt: string): boolean {
    const fingerprint = launchEchoFingerprint(prompt);
    if (this.launchTurns.get(noteKeyFor(s))?.echoFingerprint === fingerprint) return true;
    return task.intent.trim() !== "" && launchEchoFingerprint(task.intent) === fingerprint;
  }

  /**
   * Whether a conversation was seeded by carrying a task's intent over (phase 5): its first log
   * row is a `carry_over`. The refiner then classifies its first instruction against that intent
   * instead of forcing `initial`, which would overwrite the carried text with the message.
   */
  intentCarriedOver(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    return !!s && firstSessionIntentChange(noteKeyFor(s))?.origin === "carry_over";
  }

  /** The compact goal view denormalized onto a session card. */
  private goalSummaryFor(s: Session): SessionGoalSummary | null {
    const g = this.goals.get(noteKeyFor(s));
    // A row exists as soon as a prompt is captured, which is BEFORE any sentence is derived
    // from it. Reporting that as a goal would put an empty line on the card, so a goal with
    // no text is reported as no goal.
    if (!g || !g.text) return null;
    return {
      text: g.text,
      source: g.source,
      focus: g.focus,
      relationship: g.relationship,
      objectiveVersion: g.objectiveVersion,
      promptRevision: g.promptRevision,
      resolvedPromptRevision: g.resolvedPromptRevision,
      updatedAt: g.updatedAt,
    };
  }

  /** A session's full goal record, including the refiner's stored input. */
  getGoal(id: string): SessionGoal | null {
    const s = this.sessions.get(id);
    if (!s) return null;
    return this.goals.get(noteKeyFor(s)) ?? null;
  }

  /**
   * Patch a session's goal (create on first write), merging like `upsertNote` so capturing
   * a prompt never clears the durable objective from an earlier one, and intent
   * reconciliation never drops the latest prompt it classified.
   *
   * `updatedAt` moves only when the effective objective changes. A steering prompt moves the
   * focus and prompt revision, but not the "when did this session change course" timestamp.
   */
  upsertGoal(id: string, patch: SetGoal, now = Date.now()): SessionGoal | null {
    return this.mergeGoal(id, patch, now);
  }

  /**
   * The refiner's successful classification, still under its synchronous revision guard.
   * `contextPolicy` records which goal-context policy produced the verdict; it is not part of
   * `SetGoal`, so no other writer can claim a verdict saw context it did not.
   */
  resolveGoal(
    id: string,
    patch: SetGoal & { contextPolicy?: number; contextPending?: true | null },
    instruction: string,
    now = Date.now(),
  ): SessionGoal | null {
    const session = this.sessions.get(id);
    if (!session) return null;
    // An `unclear` verdict while newer instructions already wait is this instruction's last
    // chance to be kept: the next resolution replaces the goal's `prompt`, and nothing else
    // holds its text. Keep it as steering without adopting a different deliverable.
    // The patch can already carry an explicit operator handoff restriction. A final `unclear`,
    // with nothing newer queued, still pauses wrap-up; capture re-queues it if a newer
    // instruction arrives later.
    if (patch.relationship === "unclear" && (patch.pendingPrompts?.length ?? 0) > 0) {
      patch = {
        ...patch,
        relationship: "steer",
        rationale: goalLine(
          `${GOAL_KEPT_AS_STEERING_RATIONALE}${patch.rationale ? ` ${patch.rationale}` : ""}`,
          480,
        ),
      };
    }
    const revision = patch.resolvedPromptRevision;
    // Accepted revisions already passed the Goal pipeline's consuming authorship guard.
    // A permanent transcript label would wrongly suppress a later human retype here.
    const steering: WorkflowSteeringNote | undefined = patch.relationship === "steer"
      && revision !== undefined
      ? { revision, instruction: clampPrompt(instruction.trim()), relationship: "steer",
          rationale: (patch.rationale ?? "").slice(0, WORKFLOW_STEERING_LIMITS.rationale), timestamp: now }
      : undefined;
    const goal = this.getGoal(id);
    const queued = goal?.pendingPrompts.find((p) => p.revision === revision);
    // A reconsidered verdict has no queue entry: its instruction is the latest accepted one,
    // so the latest capture time is that instruction's own.
    const acceptedAt = queued
      ? queued.acceptedAt
      : revision !== undefined && revision === goal?.promptRevision ? goal.latestPromptAcceptedAt : undefined;
    // Legacy prompts may lack a capture time. Keep the prior
    // deliverable cutoff rather than treating the later model write as a new instruction.
    return this.applyIntentChange(id, {
      patch,
      origin: refinerIntentOrigin(goal?.objective ?? null, patch),
      actor: "classifier",
      instruction,
      ...(steering ? { steering } : {}),
      acceptedAt: acceptedAt ?? goal?.deliverableUpdatedAt ?? goal?.updatedAt ?? now,
    }, now);
  }

  /**
   * A person's way out of a paused goal: confirm the current objective as the completion
   * contract and record every pending instruction as steering, so Foreman judges completion
   * on its next tick.
   *
   * Confirms, never rewrites. `objective`, `text`, `source`, `objectiveVersion` and
   * `openingPrompt` are not in the patch, so neither a shrink nor a growth of the contract
   * can come through here; changing it stays the refiner's job, through `amend` or `replace`.
   * A refinement already in flight for an accepted revision is dropped when it returns:
   * the refiner refuses any verdict whose revision is already resolved
   * (`resolvedPromptRevision >= prompt.revision`), because accepting moves neither
   * `promptRevision` nor `objectiveVersion`.
   *
   * Null without a session or goal; `{ accepted: false }` without an objective (there is no
   * contract to accept). A goal that is already resolved and not `unclear` is returned as is.
   */
  acceptGoalObjective(
    id: string,
    now = Date.now(),
    /** The caller passed the operator test with `editable-intent` on: stamp the confirmation. */
    operatorConfirmed = false,
  ): { accepted: true; goal: SessionGoal } | { accepted: false; reason?: "handoff_pending" } | null {
    const goal = this.getGoal(id);
    if (!goal) return null;
    if (!goal.objective?.trim()) return { accepted: false };
    const confirmation = operatorConfirmed
      ? { operatorConfirmedAt: now, operatorConfirmedVersion: goal.objectiveVersion }
      : {};
    // An `unclear` verdict already resolved its revision and left nothing pending; the
    // instruction it judged is the one being accepted, at its own revision.
    const accepted = waitingInstructions(goal);
    if (accepted.length === 0) {
      if (!operatorConfirmed || goal.operatorConfirmedVersion === goal.objectiveVersion) return { accepted: true, goal };
      const confirmed = this.mergeGoal(id, confirmation, now);
      return confirmed ? { accepted: true, goal: confirmed } : null;
    }
    // Acceptance cannot change the contract. Leave authority-changing instructions
    // pending for reconciliation so the previous objective cannot ship in the meantime.
    if (waitingHandoffChange(goal, accepted)) return { accepted: false, reason: "handoff_pending" };
    const notes: WorkflowSteeringNote[] = accepted.map((p) => ({
      revision: p.revision,
      instruction: p.prompt?.trim() ? clampPrompt(p.prompt.trim()) : "(not captured)",
      relationship: "steer",
      rationale: GOAL_ACCEPTED_RATIONALE,
      timestamp: now,
    }));
    const lastPrompt = [...accepted].reverse().find((p) => p.prompt?.trim())?.prompt ?? null;
    const count = notes.length;
    const next = this.mergeGoal(id, {
      relationship: "steer",
      rationale: `${GOAL_ACCEPTED_RATIONALE} ${count} ${count === 1 ? "instruction was" : "instructions were"} recorded as steering.`,
      resolvedPromptRevision: goal.promptRevision,
      pendingPrompts: [],
      // A lost legacy prompt has nothing to show; the focus it already had stays.
      ...(lastPrompt ? { focus: goalLine(lastPrompt) } : {}),
      ...confirmation,
    }, now, notes);
    return next ? { accepted: true, goal: next } : null;
  }

  /**
   * A Keep on an intent card (docs/plans/editable-intent, plan section 4a): no objective change, so
   * no change-log row. For a classifier card, its instruction is recorded as one steering note
   * through the single-note writer the refiner uses for a steer verdict, resolving that revision
   * and leaving later instructions queued. Every Keep the operator makes stamps the
   * operator-confirmed fields. Built, not written: the card's answer persists it with its own row.
   */
  prepareIntentKeep(
    id: string,
    keep: { steering: WorkflowSteeringNote | null; rationale: string; operatorConfirmed: boolean },
    now = Date.now(),
  ): PreparedIntentChange | null {
    const goal = this.getGoal(id);
    if (!goal) return null;
    const note = keep.steering;
    return this.prepareIntentChange(id, {
      patch: note
        ? {
            relationship: "steer",
            rationale: note.rationale,
            resolvedPromptRevision: Math.max(goal.resolvedPromptRevision, note.revision),
            pendingPrompts: goal.pendingPrompts.filter((p) => p.revision !== note.revision),
            contextPolicy: null,
            contextPending: null,
          }
        : { rationale: keep.rationale },
      // No objective moves, so none of these reach the log; they name the write for the type.
      origin: "proposal_accepted",
      actor: "human",
      operatorConfirmed: keep.operatorConfirmed,
      ...(note ? { steering: note } : {}),
    }, now);
  }

  /**
   * Tasks with a stop-asking grant, read from the database on first use and kept in step by
   * `refreshIntentStopAsking`, so a task summary can carry the flag without a query on every
   * re-emit of the card.
   */
  private intentStopAskingTasks: Set<string> | null = null;

  private intentStopAskingGranted(taskId: string): boolean {
    this.intentStopAskingTasks ??= new Set(loadIntentStopAskingTaskIds());
    return this.intentStopAskingTasks.has(taskId);
  }

  /**
   * A task's stop-asking grant changed (the Intent tab switch, `mctl`, or a card's checkbox):
   * re-read it after the commit and republish the task's sessions, so an open Intent tab rereads.
   */
  refreshIntentStopAsking(taskId: string): void {
    this.intentStopAskingTasks ??= new Set(loadIntentStopAskingTaskIds());
    if (loadIntentStopAsking(taskId).enabled) this.intentStopAskingTasks.add(taskId);
    else this.intentStopAskingTasks.delete(taskId);
    for (const s of this.sessions.values()) {
      if (s.task?.id === taskId) this.resyncSessionTask(s.id);
    }
  }

  /** The conversation's active intent card, or null (`openIntentProposal`). */
  openIntentProposal(noteKey: string): ReturnType<typeof openIntentProposal> {
    return openIntentProposal(this, noteKey);
  }

  getGoalSteering(id: string, resolvedRevision: number): WorkflowSteeringNote[] {
    const session = this.sessions.get(id);
    return session ? readSessionGoalSteering(noteKeyFor(session), resolvedRevision) : [];
  }

  isGoalSteering(id: string, resolvedRevision: number, text: string): boolean {
    const session = this.sessions.get(id);
    return !!session && isSessionGoalSteering(noteKeyFor(session), resolvedRevision, clampPrompt(text.trim()));
  }

  /**
   * Persist with the human's answer, then publish the committed Goal to its live sessions. The
   * prepared change is returned whole, so the review that confirmed it can run `persist()` inside
   * its own transaction and `publish()` after it commits.
   */
  prepareConfirmedAmendment(id: string, instruction: string, objective: string, sender: string, reviewId: string): PreparedIntentChange {
    const prev = this.getGoal(id)!;
    const now = Date.now();
    const revision = prev.promptRevision + 1;
    const prepared = this.prepareIntentChange(id, {
      patch: {
        ...recentPromptHistory(prev, { revision, digest: promptDigest(instruction), acceptedAt: now }),
        text: goalLine(objective), source: "heuristic", objective, prompt: instruction, focus: goalLine(instruction),
        rationale: `Operator confirmed instruction from ${sender} in review ${reviewId}.`,
        relationship: "amend", objectiveVersion: prev.objectiveVersion + 1, promptRevision: revision,
        resolvedPromptRevision: revision, pendingPrompts: [], latestPromptAcceptedAt: now,
        contextPolicy: null, contextPending: null,
      },
      // Confirmed by the operator's desktop click on the card; its instruction already reached the
      // session, so no intent notice follows.
      origin: "relayed_amendment", source: "relayed", actor: "human", surface: "desktop", clicked: true,
      operatorConfirmed: true, instruction, reviewId,
    }, now);
    if (!prepared) throw new Error("A relayed amendment needs a live session");
    return prepared;
  }

  /**
   * The one writer of a Goal's objective (contract C2). Builds the next Goal and, when the
   * objective text changes, its change-log row; writes nothing until `persist()`, which commits
   * the Goal row, any steering notes and the log row together, joining a transaction that is
   * already open. `publish()` then updates the in-memory Goal and its sessions' cards.
   *
   * A write that leaves the objective equal is still a Goal write, and logs no row. Null without
   * a live session.
   */
  prepareIntentChange(id: string, input: IntentChangeInput, now = Date.now()): PreparedIntentChange | null {
    const s = this.sessions.get(id);
    if (!s) return null;
    const key = noteKeyFor(s);
    const prev = this.goals.get(key) ?? getSessionGoal(key) ?? null;
    const goal = composeGoal(key, prev, input.patch, now, input.acceptedAt ?? now);
    if (input.operatorConfirmed) {
      goal.operatorConfirmedAt = now;
      goal.operatorConfirmedVersion = goal.objectiveVersion;
    }
    const previousObjective = prev?.objective?.trim() ? prev.objective : null;
    const change: NewSessionIntentChange | null = goal.objective !== null && goal.objective !== (prev?.objective ?? null)
      ? {
          noteKey: key,
          sessionId: s.id,
          taskId: this.taskForSession(s.id, s.cwd)?.id ?? null,
          objectiveVersion: goal.objectiveVersion,
          previousVersion: prev?.objectiveVersion ?? 0,
          objective: goal.objective,
          previousObjective,
          origin: input.origin,
          source: input.source ?? null,
          actor: input.actor,
          surface: input.clicked ? input.surface ?? null : null,
          clicked: input.clicked ?? false,
          instruction: input.instruction?.trim() ? input.instruction.trim() : null,
          reviewId: input.reviewId ?? null,
          revertedChangeId: input.revertedChangeId ?? null,
          createdAt: now,
        }
      : null;
    // A clicked change that alters the text reaches every run in progress of the conversation
    // (contract C3). Built here, before the transaction, from the Goal about to be written; a
    // relayed amendment is excluded, because none is filed once a bound workflow has started.
    const adoptions = change && change.clicked && input.origin !== "relayed_amendment" && this.intentAdoptionWriter
      ? this.intentAdoptionWriter({
          sessionId: s.id,
          noteKey: key,
          goal,
          steering: input.steering === undefined ? [] : Array.isArray(input.steering) ? input.steering : [input.steering],
          actor: input.actor,
          surface: change.surface,
          now,
        })
      : null;
    return {
      goal,
      change,
      persist: () => {
        let written: SessionIntentChange | null = null;
        inSessionGoalTransaction(() => {
          writeGoalRow(goal, input.steering);
          if (change) written = insertSessionIntentChange(change);
          adoptions?.persist((written as SessionIntentChange | null)?.id ?? null);
        });
        return written;
      },
      publish: () => {
        this.goals.set(key, goal);
        // The adoptions are already committed: a session listener that throws must not keep the
        // runs that adopted them from being published.
        try {
          this.syncSessionsForGoal(key);
        } finally {
          adoptions?.publish();
        }
      },
    };
  }

  /**
   * Register the builder of run adoptions for clicked intent changes (contract C3). The workflow
   * manager registers one when it starts; nothing else does. With `release`, clear it only while it
   * is still the one registered, so a stopped manager cannot remove its successor's.
   */
  setIntentAdoptionWriter(writer: IntentAdoptionWriter, release = false): void {
    if (!release) this.intentAdoptionWriter = writer;
    else if (this.intentAdoptionWriter === writer) this.intentAdoptionWriter = null;
  }

  /** Prepare, persist and publish one Goal write in a single call (contract C2). */
  applyIntentChange(id: string, input: IntentChangeInput, now = Date.now()): SessionGoal | null {
    const prepared = this.prepareIntentChange(id, input, now);
    if (!prepared) return null;
    prepared.persist();
    prepared.publish();
    return prepared.goal;
  }

  /**
   * Every Goal write that leaves the objective alone. An objective change carries change metadata
   * and goes through `applyIntentChange`, so it is logged; one that reaches here is a bug, and
   * throws before anything is written.
   */
  private mergeGoal(
    id: string,
    patch: GoalPatch,
    now: number,
    steering?: WorkflowSteeringNote | WorkflowSteeringNote[],
    acceptedAt = now,
  ): SessionGoal | null {
    const s = this.sessions.get(id);
    if (!s) return null;
    const key = noteKeyFor(s);
    const prev = this.goals.get(key) ?? getSessionGoal(key) ?? null;
    const next = composeGoal(key, prev, patch, now, acceptedAt);
    if (next.objective !== (prev?.objective ?? null)) {
      throw new Error("An objective change must go through Registry.applyIntentChange, which logs it");
    }
    writeGoalRow(next, steering);
    this.goals.set(key, next);
    this.syncSessionsForGoal(key);
    return next;
  }

  /**
   * Drop goals belonging to no live session and older than `olderThan`. Returns how many.
   *
   * Owned here rather than called straight against `db.ts` because the table is only half the
   * accumulation: `this.goals` holds every row `loadSessionGoals` read at boot plus one per
   * key seen since, so a sweep that pruned only the table would leave the map to grow for the
   * daemon's whole life and quietly refill the table on nothing. Both drop together, keyed on
   * the same live set, or neither does.
   *
   * `sessions` - not `liveSessions()` - is the protected set on purpose. An exited card is
   * still on screen with its goal showing, and it keeps that goal until the session is
   * evicted; pruning by liveness would blank a card a human is still reading.
   *
   * Gated on `sweptSessions` for the same reason `orphaned` and `reattachQueue` are: "no live
   * session holds this key" is a claim about the session map, and before the first sweep that
   * map is empty because nobody has filled it in - not because there are no sessions. The
   * constructor loads the whole goal table while `sessions` is still empty, so an ungated
   * sweep at boot would read every goal as stranded and delete each one past the window. See
   * `sessionsObserved`.
   */
  pruneGoals(olderThan: number): number {
    if (!this.sweptSessions) return 0;
    const liveKeys = new Set([...this.sessions.values()].map((s) => noteKeyFor(s)));
    pruneSessionGoalSteering(liveKeys, olderThan);
    const removed = pruneSessionGoals(liveKeys, olderThan);
    if (!removed) return 0;
    for (const [key, g] of this.goals) {
      if (liveKeys.has(key) || g.updatedAt >= olderThan) continue;
      this.goals.delete(key);
    }
    return removed;
  }

  private syncSessionsForGoal(key: string): void {
    for (const [id, s] of this.sessions) {
      if (noteKeyFor(s) !== key) continue;
      const summary = this.goalSummaryFor(s);
      const pendingReviews = this.countPending(id);
      if (s.pendingReviews === pendingReviews && JSON.stringify(s.goal) === JSON.stringify(summary)) continue;
      const next = { ...s, goal: summary, pendingReviews };
      this.sessions.set(id, next);
      this.emitSession(next);
      if (s.goal?.objectiveVersion !== summary?.objectiveVersion) {
        for (const review of this.pendingReviews(id)) this.refreshIntentProposalApplicability(review);
      }
    }
  }

  private syncSessionsForNote(key: string): void {
    for (const [id, s] of this.sessions) {
      if (noteKeyFor(s) !== key) continue;
      const summary = this.noteSummaryFor(s);
      if (JSON.stringify(s.note) === JSON.stringify(summary)) continue;
      const next = { ...s, note: summary };
      this.sessions.set(id, next);
      this.emitSession(next);
    }
  }

  // ---- Foreman invites ----
  //
  // Whether Foreman may act in a session. One resolution rule, three write doors, and a
  // key-move that rides every noteKey rotation. The registry is the ONLY writer of the
  // `foreman_invites` table (through `setForemanInvite` / `inviteForeman` /
  // `withdrawForemanInvite`); the dispatcher and the Foreman worker reach it through
  // these methods and HTTP respectively, never through SQLite. Nothing reads the
  // resolved field yet - worker gating is phase 2 of docs/plans/foreman-invite.

  /**
   * Resolve a session's invite state: a `'withdrawn'` row means `null` (the tombstone
   * beats even the implicit grant); any other row speaks for itself; no row means the
   * runtime decides - an SDK session is invited by construction, everything else is not.
   * The one exception to the implicit grant is a task kind that launches uninvited
   * (`TASK_KIND_BEHAVIOR[kind].foremanInvite`, false for residents): its SDK session
   * resolves to `null` until the operator invites Foreman, which writes `'operator'`.
   * Only two facts can override the SDK default: a task explicitly bound to this session
   * (its `sessionId` names it), then the task the runtime was launched for. A chip matched
   * only by working directory never decides, in either direction - it may be a DIFFERENT
   * task sharing the directory, so a resident chip must not strip an unrelated session's
   * grant, and a non-resident chip must not give a resident one before its own task binds.
   * `resyncSessionTask` re-resolves it whenever the chip moves.
   */
  private foremanInviteFor(s: Session): ForemanInvite | null {
    const row = this.invites.get(noteKeyFor(s));
    if (row) return row.source === "withdrawn" ? null : row.source;
    if (s.runtime !== "sdk") return null;
    const kind = this.inviteTaskKindFor(s);
    return kind && !TASK_KIND_BEHAVIOR[kind].foremanInvite ? null : "sdk";
  }

  /**
   * The task kind whose `foremanInvite` decides an SDK session's implicit grant, or
   * undefined when nothing ties the session to a task and the SDK default stands.
   */
  private inviteTaskKindFor(s: Session): Task["kind"] | undefined {
    const chip = s.task ? this.tasks.get(s.task.id) : undefined;
    if (chip?.sessionId === s.id) return chip.kind;
    const launch = this.sdkLaunchTasks.get(s.id);
    // Captured at registration; refreshed from the cache when the row was not loadable then.
    const launchKind = launch ? (launch.kind ?? this.tasks.get(launch.taskId)?.kind ?? null) : null;
    if (launch && launch.kind === null && launchKind !== null) launch.kind = launchKind;
    return launchKind ?? undefined;
  }

  /**
   * Carry an invite (tombstones included - a withdrawal belongs to the pane as much as a
   * grant does) across a note-key rotation or a session reset. A no-op when the keys
   * match or nothing is stored under `fromKey`; when a row already sits under `toKey`,
   * the moved row wins - it followed the pane, and the resident row is the same pane's
   * earlier state (see `moveForemanInvite` in db.ts).
   *
   * Public for `resetSession` (src/server/reset.ts), which moves the invite to the
   * post-reset key beside its `clearPendingTurns` pair. Not a write door: it changes
   * which key holds the state, never what the state is.
   *
   * Only the DESTINATION key re-syncs. The rotation call sites re-resolve their own
   * `next` before emitting, and syncing `fromKey` here would emit the mid-rotation
   * session they are about to replace with a momentarily-stranded (null) invite - a
   * false frame on every /clear. A session left holding `fromKey` in some path this
   * reasoning misses is corrected by the next discovery sweep's re-resolution.
   */
  moveForemanInviteKey(fromKey: string, toKey: string): void {
    if (fromKey === toKey) return;
    const row = this.invites.get(fromKey);
    if (!row) return;
    moveForemanInviteDb(fromKey, toKey);
    this.invites.delete(fromKey);
    this.invites.set(toKey, { ...row, noteKey: toKey });
    this.syncSessionsForInvite(toKey);
  }

  /**
   * The dispatcher's door: record that Mission Control launched this terminal session
   * for a task, the moment discovery confirms the spawn. A plain upsert - a dispatch
   * into a pane whose key holds an old tombstone is a fresh grant, and `'dispatch'`
   * replacing `'withdrawn'` is exactly the restore the phased plan documents.
   *
   * Returns the resolved state, or undefined when the session is unknown.
   */
  setForemanInvite(sessionId: string, source: "dispatch"): ForemanInvite | null | undefined {
    const s = this.sessions.get(sessionId);
    if (!s) return undefined;
    const key = noteKeyFor(s);
    const row: ForemanInviteRow = { noteKey: key, source, createdAt: Date.now() };
    upsertForemanInvite(key, source, row.createdAt);
    this.invites.set(key, row);
    this.syncSessionsForInvite(key);
    return this.foremanInviteFor(this.sessions.get(sessionId) ?? s);
  }

  /**
   * The operator's door - restore-then-elevate, never a blind `'operator'` upsert:
   *
   * 1. Already invited: a no-op. This is also what keeps the API from downgrading a
   *    live `'dispatch'` row to `'operator'`.
   * 2. A `'withdrawn'` tombstone exists: delete it and re-resolve, so runtime-implied
   *    grants resume - a withdrawn SDK session gets `"sdk"` back (backlog eligibility
   *    included, once phase 2 reads the field) rather than a permanent, invisible
   *    `"operator"` downgrade.
   * 3. Still `null` after that: write `'operator'`. This is also how a withdrawn
   *    resident comes back in one click - its kind has no implicit grant to restore
   *    (`TASK_KIND_BEHAVIOR.resident.foremanInvite`), so step 2 leaves it null and the
   *    explicit row is what persists the invite. One documented residue: a
   *    withdrawn, previously dispatched terminal re-invites as `"operator"` (its
   *    `'dispatch'` row was replaced by the tombstone) until a fresh dispatch restores
   *    `"dispatch"`.
   *
   * Returns the resolved state, or undefined when the session is unknown.
   */
  inviteForeman(sessionId: string): ForemanInvite | null | undefined {
    const s = this.sessions.get(sessionId);
    if (!s) return undefined;
    const key = noteKeyFor(s);
    if (this.foremanInviteFor(s) !== null) return this.foremanInviteFor(s);
    if (this.invites.get(key)?.source === "withdrawn") {
      deleteForemanInvite(key);
      this.invites.delete(key);
    }
    if (this.foremanInviteFor(s) === null) {
      const row: ForemanInviteRow = { noteKey: key, source: "operator", createdAt: Date.now() };
      upsertForemanInvite(key, "operator", row.createdAt);
      this.invites.set(key, row);
    }
    this.syncSessionsForInvite(key);
    return this.foremanInviteFor(s);
  }

  /**
   * Withdraw Foreman from a session: upsert the `'withdrawn'` tombstone. A stored fact
   * rather than a deleted row because the withdrawal must beat the implicit SDK grant -
   * which no absence of a row can do - and must survive a restart. Authoritative for
   * every session, embedded ones included.
   *
   * Returns the resolved state (always `null` for a live session), or undefined when
   * the session is unknown.
   */
  withdrawForemanInvite(sessionId: string): ForemanInvite | null | undefined {
    const s = this.sessions.get(sessionId);
    if (!s) return undefined;
    const key = noteKeyFor(s);
    const row: ForemanInviteRow = { noteKey: key, source: "withdrawn", createdAt: Date.now() };
    upsertForemanInvite(key, "withdrawn", row.createdAt);
    this.invites.set(key, row);
    this.syncSessionsForInvite(key);
    return this.foremanInviteFor(s);
  }

  /**
   * Drop invites belonging to no live session and older than `olderThan`. Returns how
   * many. `pruneGoals`' twin, for `pruneGoals`' reasons: the map holds every row read at
   * boot, the table gains a row per key a dispatch or an operator ever touched, and
   * every rotation the move above could not see (a daemon that was down when the key
   * changed) strands one for good. Same protected set (`sessions`, not `liveSessions()` -
   * an exited card's key stays protected until eviction), same `sweptSessions` gate.
   */
  pruneForemanInvites(olderThan: number): number {
    if (!this.sweptSessions) return 0;
    const liveKeys = new Set([...this.sessions.values()].map((s) => noteKeyFor(s)));
    const removed = pruneForemanInvitesDb(liveKeys, olderThan);
    if (!removed) return 0;
    for (const [key, row] of this.invites) {
      if (liveKeys.has(key) || row.createdAt >= olderThan) continue;
      this.invites.delete(key);
    }
    return removed;
  }

  private syncSessionsForInvite(key: string): void {
    for (const [id, s] of this.sessions) {
      if (noteKeyFor(s) !== key) continue;
      const resolved = this.foremanInviteFor(s);
      if (s.foremanInvite === resolved) continue;
      const next = { ...s, foremanInvite: resolved };
      this.sessions.set(id, next);
      this.emitSession(next);
    }
  }

  // ---- Foreman work queues ----

  /** Re-read pending turns after the outbox manager commits a lifecycle transition. */
  refreshPendingTurns(key: string): void {
    this.syncSessionsForPendingTurns(key);
  }

  /** Reset cleanup for human turns authored against discarded conversation state. */
  clearPendingTurns(key: string, preserveIds: readonly string[] = []): boolean {
    // A steer the discarded conversation accepted will never be read by the new one.
    this.forgetSteers(key);
    const removed = clearPendingTurnsDb(key, preserveIds);
    if (removed.count === 0) return false;
    for (const id of removed.spokenIds) this.voiceRouter?.settleSpoken(id, "cancelled");
    this.syncSessionsForPendingTurns(key);
    return true;
  }

  /**
   * Keep a steered message on screen after its outbox row retires.
   *
   * The outbox manager calls this at the moment it deletes a row the driver accepted as
   * `steered`, and is the one owner of what happens next: it retires the row when the
   * transcript shows the message (`retireSteeredTurns`), or clears it when the turn can no
   * longer read it (`clearSteeredTurns`). Memory only: a restart drops the indicator rather
   * than resurrecting a message whose receipt nobody is watching for any more.
   */
  recordSteeredTurn(key: string, turn: SteeredTurn): void {
    const list = this.steered.get(key) ?? [];
    if (list.some((row) => row.id === turn.id)) return;
    this.steered.set(key, [...list, turn]);
    this.syncSessionsForSteeredTurns(key);
  }

  /**
   * The agent read these: each steer id maps to the transcript turn that shows it.
   *
   * The receipt is kept (the last `STEER_RECEIPTS_KEPT`) so the conversation labels the turn
   * the daemon actually matched, rather than searching its whole log and finding an earlier
   * message with the same words.
   */
  retireSteeredTurns(key: string, receipts: ReadonlyMap<string, string>, at: number): void {
    const list = this.steered.get(key);
    if (!list) return;
    const retired = list.filter((row) => receipts.has(row.id));
    if (retired.length === 0) return;
    const remaining = list.filter((row) => !receipts.has(row.id));
    if (remaining.length > 0) this.steered.set(key, remaining);
    else this.steered.delete(key);
    const kept = [
      ...(this.steerReceipts.get(key) ?? []),
      ...retired.map((row) => ({ steerId: row.id, messageId: receipts.get(row.id)!, at })),
    ];
    this.steerReceipts.set(key, kept.slice(-STEER_RECEIPTS_KEPT));
    this.syncSessionsForSteeredTurns(key);
  }

  steeredTurns(key: string): readonly SteeredTurn[] {
    return this.steered.get(key) ?? [];
  }

  /**
   * The agent can no longer read them: its turn ended. Receipts stay, because a turn often
   * ends right after the step that read the steer, and its label is still owed.
   */
  clearSteeredTurns(key: string): void {
    if (!this.steered.delete(key)) return;
    this.syncSessionsForSteeredTurns(key);
  }

  /** The conversation went away or was reset: nothing about its steers applies any more. */
  forgetSteers(key: string): void {
    const had = this.steered.delete(key);
    if (!this.steerReceipts.delete(key) && !had) return;
    this.syncSessionsForSteeredTurns(key);
  }

  /** Follow a conversation whose note key rotated, the way its outbox rows do. */
  moveSteeredTurns(fromKey: string, toKey: string): void {
    const list = this.steered.get(fromKey);
    const receipts = this.steerReceipts.get(fromKey);
    if (!list && !receipts) return;
    this.steered.delete(fromKey);
    this.steerReceipts.delete(fromKey);
    if (list) this.steered.set(toKey, [...(this.steered.get(toKey) ?? []), ...list]);
    if (receipts) {
      this.steerReceipts.set(toKey, [...(this.steerReceipts.get(toKey) ?? []), ...receipts].slice(-STEER_RECEIPTS_KEPT));
    }
    this.syncSessionsForSteeredTurns(fromKey);
    this.syncSessionsForSteeredTurns(toKey);
  }

  hasSteeredTurns(key: string): boolean {
    return this.steered.has(key);
  }

  /** The compact queue view denormalized onto a session card. */
  private queueSummaryFor(s: Session): SessionQueueSummary | null {
    const key = noteKeyFor(s);
    const row = getQueueRow(key);
    const items = listQueueItems(key);
    if (!row && items.length === 0) return null;
    return summarizeQueue(
      items,
      { askedAt: row?.wrapupAskedAt ?? null, answer: row?.wrapupAnswer ?? null },
      row?.updatedAt ?? 0,
    );
  }

  /** The complete editable outbox projection for one conversation. */
  private pendingTurnsFor(s: Session): PendingTurn[] {
    return listPendingTurns(noteKeyFor(s));
  }

  /** Absent rather than empty, so the field costs nothing on the sessions without one. */
  private steeredTurnsFor(s: Session): SteeredTurn[] | undefined {
    return this.steered.get(noteKeyFor(s));
  }

  private steerReceiptsFor(s: Session): SteerReceipt[] | undefined {
    return this.steerReceipts.get(noteKeyFor(s));
  }

  /**
   * The Inspector's state for this session's pull request, keyed on `prUrl`.
   *
   * Keyed on the PR rather than the session because that is what the ledger is about:
   * a PR outlives the session that opened it, gets reviewed after that session exits,
   * and can be shown on a different session that later checks out the same branch.
   *
   * Null when the PR was never adopted, and that is INFORMATION rather than an absence:
   * the Inspector only adopts what it can prove Mission Control opened, so a card with
   * a PR chip and no inspector chip is saying that PR came from somewhere else.
   */
  private inspectorSummaryFor(s: Session): InspectorSummary | null {
    return this.inspectorSummaryForUrl(s.prUrl, s);
  }

  /**
   * The same projection for a pull request named by url rather than by session.
   *
   * Split out for the per-repository summaries: a multi-repo task's secondary pull request is
   * in this very ledger and reaches no session scalar, so the only difference between its chip
   * facts and the primary's is which url you ask about.
   */
  private inspectorSummaryForUrl(prUrl: string | null, session?: Session): InspectorSummary | null {
    if (!prUrl) return null;
    const parsed = parsePrUrl(prUrl);
    if (!parsed) return null;
    const row = this.inspections.get(parsed.key);
    if (!row) return null;
    const episodeKey = session ? resolvedSessionIntent(this.getGoal(session.id))?.episodeKey : undefined;
    const owner = session && episodeKey ? { noteKey: noteKeyFor(session), episodeKey } : undefined;
    return {
      ...inspectorSummaryOf(row, getInspectorConfig(), codeRabbitSummary(row.key, owner)),
      // Stacked pull requests: the lifecycle standing Foreman's follow-up reads to deliver a
      // catch-up or restack prompt, and the card reads to say why the child is held.
      stack: row.stack ? this.stackStanding(row) : null,
    };
  }

  /** One stacked row's lifecycle standing; null when it cannot be computed. */
  private stackStanding(row: StackRow): StackStanding | null {
    try {
      return readStackStanding(row, this.liveSessions(), getForemanConfig());
    } catch (error) {
      console.error("[registry] could not compute a stack standing:", row.key, error);
      return null;
    }
  }

  /**
   * Whether this session is worth retrospecting, and why.
   *
   * Sits beside `inspectorSummaryFor` and is resolved with it at every one of its call sites,
   * because half of it is the SAME ledger row: `resolvedFindings` comes out of the grouped
   * query that already produced the chip's counts, so the findings half costs one map read
   * and follows `prUrl` wherever the inspector summary follows it. The corrections half is a
   * flag the poller sets; combining them here is what keeps one answer on the wire.
   *
   * `undefined` rather than `null` for "nothing to retrospect", so the field is simply absent
   * from the JSON a browser receives - see `Session.retro`.
   */
  private retroSummaryFor(s: Session): RetroSummary | undefined {
    // A retro that has started is not offered again, whatever else holds.
    if (this.retroStartedIds().has(s.id) || this.retroStartUnwritten.has(s.id)) return undefined;
    const parsed = s.prUrl ? parsePrUrl(s.prUrl) : null;
    const row = parsed ? this.inspections.get(parsed.key) : undefined;
    return retroSummary({
      corrections: this.retroCorrections.has(s.id),
      resolvedFindings: row?.resolvedFindings ?? 0,
    }) ?? undefined;
  }

  /**
   * Re-resolve every summary derived from the Inspector's ledger.
   *
   * One call rather than two assignments at each of the seven sites that re-resolve after a
   * pull request moves. `inspector` and `retro` read the same row for the same reason - the
   * ledger is keyed on the PR, so a session that gains, loses or switches one has both facts
   * go stale at once - and a site that remembered only the first would leave the retro offer
   * answering for the previous pull request.
   */
  private resolveInspectionSummaries(s: Session): void {
    s.inspector = this.inspectorSummaryFor(s);
    s.retro = this.retroSummaryFor(s);
  }

  /**
   * Record that this session's human has steered it, and light the offer if that is new.
   *
   * The transcript poller's door - it calls this for a session it just read out of the live
   * map, so no row check is made here. The review path enters through
   * `recordRetroHumanReview`, which adds one.
   *
   * Idempotent and one-way, because the fact is: the poller calls this on every tick once a
   * session has flipped, and a correction cannot be taken back. The early return is what
   * keeps that from being an emit per tick.
   */
  recordRetroCorrections(sessionId: string): void {
    if (this.retroCorrections.has(sessionId)) return;
    this.retroCorrections.add(sessionId);
    // The outcome ledger classifies at completion, which often comes after the session has
    // gone or the daemon has restarted, so while its flag is on the first flip is also kept
    // durably. Write-only from here: the offer above never reads it back.
    if (featureEnabled(OUTCOME_LEDGER_FLAG_ID)) {
      try {
        recordSessionRetroCorrection(sessionId, Date.now());
      } catch (err) {
        console.error("[outcome-ledger] could not record a retro correction for", sessionId, err);
      }
    }
    const s = this.sessions.get(sessionId);
    if (!s) return;
    const next: Session = { ...s, retro: this.retroSummaryFor(s) };
    if (sessionEqual(s, next)) return;
    this.sessions.set(sessionId, next);
    this.emitSession(next);
  }

  private retroStartedIds(): Set<string> {
    if (!this.retroStarted) {
      try {
        this.retroStarted = loadRetroStartedSessionIds();
        if (this.retroStartedLoadFailed) {
          // The first read failed, so sessions that had started a retro were offered one again.
          // Recovered: withdraw those offers (deferred, since this runs inside a summary).
          this.retroStartedLoadFailed = false;
          queueMicrotask(() => this.withdrawStartedRetroOffers());
        }
      } catch (err) {
        // Not cached: the next read tries again. Offering meanwhile is the visible, recoverable
        // side to err on.
        console.error("[retro] could not read the started retros", err);
        this.retroStartedLoadFailed = true;
        return new Set();
      }
    }
    if (this.retroStartUnwritten.size > 0) this.persistRetroStarts();
    return this.retroStarted;
  }

  /** Write the starts whose write failed earlier; a start that still fails stays queued. */
  private persistRetroStarts(): void {
    for (const id of this.retroStartUnwritten) {
      try {
        recordRetroStarted(id, Date.now());
        this.retroStartUnwritten.delete(id);
      } catch (err) {
        console.error("[retro] could not record a started retro for", id, err);
        return;
      }
    }
  }

  private withdrawStartedRetroOffers(): void {
    for (const id of this.retroStarted ?? []) this.markRetroStarted(id);
  }

  /**
   * A memory retro has started for this session (typed into it, filed as a task, or followed up
   * after a merge), so it is no longer offered one. Written through to the database so the offer
   * stays withdrawn after a restart; a write that fails is kept and retried, never forgotten. A
   * session with no row is ignored, like `recordRetroHumanReview`: an id kept for a row that will
   * never return is a leak.
   */
  markRetroStarted(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    const started = this.retroStartedIds();
    if (!started.has(sessionId)) {
      started.add(sessionId);
      this.retroStartUnwritten.add(sessionId);
    }
    if (this.retroStartUnwritten.size > 0) this.persistRetroStarts();
    const next: Session = { ...s, retro: this.retroSummaryFor(s) };
    if (sessionEqual(s, next)) return;
    this.sessions.set(sessionId, next);
    this.emitSession(next);
  }

  /**
   * Whether this daemon has seen this session's human steer it. Read-only, for the outcome
   * ledger, which is handed it once at daemon start (`setLiveRetroCorrections`).
   */
  hasRetroCorrections(sessionId: string): boolean {
    return this.retroCorrections.has(sessionId);
  }

  /**
   * A human just settled one of this session's reviews, so it has been steered.
   *
   * Separate from `recordRetroCorrections` for one reason, and it is the dangling-review
   * case: `ReviewManager` settles rows for sessions that are already GONE - the orphan
   * sweeps, and a decision that lands in the window between eviction and the route
   * returning. `recordRetroCorrections` remembers an id whether or not a row exists, because
   * the transcript poller only ever calls it for a session it just read out of the live map.
   * This caller has no such guarantee, and an id kept for a row that will never come back is
   * a leak that `remove` can no longer collect - `remove` has already run.
   *
   * So the row is the gate. A session still present gets the signal and the emit; a session
   * that has gone gets nothing, and gains nothing later either: `ReviewManager.record` refuses
   * to write a durable answer for a session with no row, so the dangling case leaves no row
   * for `seedRetroFromReviews` to read back on this daemon or on any later one. The exclusion
   * is structural rather than a piece of memory a restart would discard, which is what lets
   * this method stay a one-line guard instead of an ownership ledger.
   */
  recordRetroHumanReview(sessionId: string): void {
    if (!this.sessions.has(sessionId)) return;
    this.recordRetroCorrections(sessionId);
  }

  /**
   * Restore review-backed worthiness for a session being introduced into the live map.
   *
   * Called from the two doors into `sessions` - `mergeDiscovered` on first sight, and
   * `registerSdkSession` - and from nowhere else. That bound is the design: the alternative
   * considered was loading every session id with a human-resolved review at boot, which is a
   * process-lifetime set that grows with the whole review history and is mostly ids of
   * sessions that will never be seen again. One indexed existence read per introduced
   * session costs less and forgets on eviction like everything else here.
   *
   * A read that throws is logged and treated as "no evidence": the honest failure for this
   * signal is to under-offer, and a database hiccup must not take a discovery sweep with it.
   *
   * What this reads is ONLY answers given while the session was live to receive them, and
   * that is enforced where the row is written rather than filtered here: the query cannot tell
   * a dangling answer from an ordinary one, so `ReviewManager.record` refuses to write one at
   * all. That is the whole of the dangling-path exclusion, and it holds across a restart
   * because it is a property of the table rather than of this process's memory.
   */
  private seedRetroFromReviews(sessionId: string): void {
    if (this.retroCorrections.has(sessionId)) return;
    try {
      if (hasHumanResolvedReview(sessionId)) this.retroCorrections.add(sessionId);
    } catch (err) {
      console.error("[registry] could not read human-resolved reviews for", sessionId, err);
    }
  }

  /**
   * Re-read the ledger and push any changed summary onto its session.
   *
   * Called by the Inspector at the end of a tick rather than on a timer: a review round
   * is minutes of work and then one moment where the counts change, so polling the DB
   * per sweep would be constant reads to observe an event that happens rarely.
   */
  refreshInspections(): void {
    this.inspections.clear();
    for (const row of loadInspectorInspections()) this.inspections.set(row.key, row);
    for (const [id, s] of this.sessions) {
      const updated: Session = { ...s };
      this.resolveInspectionSummaries(updated);
      // A THIRD summary off the same rows, for a multi-repo task: each repository's line
      // carries that repository's own findings, and this is the only pass that runs when they
      // move. Without it a secondary pull request's review would land and nothing on the wire
      // would say so until the branch poller happened to change something else. A no-op for a
      // single-repo session, which gets its existing summary back by identity.
      updated.task = this.repoPrSummaryFor(updated);
      // Both summaries, because both are derived from the row this just re-read: a round
      // that resolves the last finding clears the chip AND is the moment the retro becomes
      // worth offering, and checking only the chip would hold the offer back until some
      // unrelated change happened to rebuild the session.
      if (sessionEqual(s, updated)) continue;
      this.sessions.set(id, updated);
      this.emitSession(updated);
    }
    // The adoption that triggered this is also the denominator of the strip's cost-per-PR,
    // and the recompute suppresses itself when nothing moved - so this is free on the
    // ticks that only re-read comment counts, and saves the figure sitting a whole idle
    // interval behind the PR chip that appeared beside it.
    this.recomputeFleetCost();
  }

  /**
   * A queue whose own session is gone but whose cwd matches this live one - the
   * re-attach hint.
   *
   * Without this a queue orphaned by a `/clear` (which mints a new agent session
   * id) would match NO live session, so it would appear on NO card and nothing
   * would drive its tick. It is deliberately only a hint: a different agent at
   * that cwd may be doing something else entirely, so rebinding is always an
   * explicit click, never automatic.
   */
  private orphanedQueueFor(s: Session): OrphanedQueueHint | null {
    if (!s.cwd) return null;
    // No sweep yet means no evidence, only an empty map - and "no live session holds
    // that key" read off it is a statement about a map nobody has filled in, not a
    // finding. Same rule as the exit linger, and the same reason: the hint is what
    // `reattachQueue` relies on to know a queue is really orphaned. See sessionsObserved.
    if (!this.sweptSessions) return null;
    const key = noteKeyFor(s);
    // Every OTHER live session's key, plus this session's CURRENT one. Its stored copy
    // is deliberately excluded: `s` may be in the map under a key it just moved off -
    // a `/clear` rebinds agentSessionId, and the queue it just orphaned is keyed on
    // the old id. Counting that stale entry as live would mean the queue this session
    // just abandoned looks like it still has a session, so the hint that offers to
    // resume it never appears. Liveness goes through `holdsKey`, the same predicate
    // the worker's sweep uses, so the card and the sweep cannot disagree about who is
    // still here.
    const liveKeys = new Set<string>();
    for (const [id, o] of this.sessions) {
      if (o.id !== s.id && this.holdsKey(id, o)) liveKeys.add(noteKeyFor(o));
    }
    liveKeys.add(key);
    let best: OrphanedQueueHint | null = null;
    // Indexed by cwd rather than scanning every queue the DB has ever held: this runs
    // per discovered session per sweep, i.e. O(sessions x queues) several times a
    // second, on the one synchronous SQLite handle that also serves hook ingest and
    // SSE.
    for (const q of listQueueRowsForCwd(s.cwd)) {
      if (liveKeys.has(q.noteKey)) continue;
      const open = countOpenQueueItems(q.noteKey);
      if (open === 0) continue; // nothing left to resume - not worth a hint
      if (!best || open > best.itemCount) {
        best = { noteKey: q.noteKey, itemCount: open, branch: q.branch };
      }
    }
    return best;
  }

  /** Full queue for a session (items + wrap-up state), or null when it has none. */
  getQueue(id: string): SessionQueue | null {
    const s = this.sessions.get(id);
    if (!s) return null;
    const key = noteKeyFor(s);
    const intent = resolvedSessionIntent(this.getGoal(s.id));
    if (intent) bootstrapPromptedConsumedGeneration(key, intent.episodeKey);
    return this.getQueueByKey(key);
  }

  /** Full queue by note key - the orphan path, where no live session resolves it. */
  getQueueByKey(key: string): SessionQueue | null {
    const row = getQueueRow(key);
    const items = listQueueItems(key);
    if (!row && items.length === 0) return null;
    return {
      noteKey: key,
      cwd: row?.cwd ?? null,
      branch: row?.branch ?? null,
      wrapupAskedAt: row?.wrapupAskedAt ?? null,
      wrapupAnswer: row?.wrapupAnswer ?? null,
      promptedGoal: row?.promptedGoal ?? null,
      promptedEvidence: row?.promptedEvidence ?? null,
      promptedActivityAt: row?.promptedActivityAt ?? null,
      promptedLegacyCutoverGeneration: row?.promptedLegacyCutoverGeneration ?? null,
      promptedConsumedGeneration: row?.promptedConsumedGeneration ?? null,
      promptedDirectHandoff: row?.promptedDirectHandoff ?? null,
      promptedDecision: row?.promptedDecision ?? null,
      promptedRecovery: row?.promptedRecovery ?? null,
      updatedAt: row?.updatedAt ?? 0,
      items,
    };
  }

  /** Every stored queue (items included) - the orphan sweep + the cross-session list. */
  listQueues(): SessionQueue[] {
    const out: SessionQueue[] = [];
    for (const row of listQueueRows()) {
      out.push({ ...row, items: listQueueItems(row.noteKey) });
    }
    return out;
  }

  /**
   * Whether a session in the map still counts as holding its note key.
   *
   * A session inside its exit linger counts as LIVE. `exited` is provisional by
   * design: `applyDiscovery` marks any session missing from a single sweep as exited
   * and only evicts it EXIT_LINGER_MS later, cancelling that timer if it reappears.
   * Reading `state === "exited"` as gone ignores the very guard the linger exists to
   * provide - one hiccuping `ps` sweep would mark every session exited, and
   * `sweepOrphanedQueues` (which runs several times a second) would escalate every
   * in-flight item before the next poll un-marked them. Escalation is terminal and
   * has no undo, so it must not turn on a single missed poll.
   *
   * Defined ONCE because two readers must agree on it: `liveNoteKeys` (the worker's
   * orphan sweep) and `orphanedQueueFor` (the card's re-attach hint). They previously
   * held separate copies, and the copies disagreed about a session marked exited by a
   * hook - the sweep skipped it and escalated its in-flight item, while the hint
   * counted it as live and so never offered the leftover queue to anyone.
   */
  private holdsKey(id: string, s: Session): boolean {
    return s.state !== "exited" || this.exitTimers.has(id);
  }

  /** Note keys with at least one live session - what makes a queue "not orphaned". */
  liveNoteKeys(): Set<string> {
    const keys = new Set<string>(unresolvedSessionTransfers().map((transfer) => transfer.noteKey));
    for (const [id, s] of this.sessions) {
      if (this.holdsKey(id, s)) keys.add(noteKeyFor(s));
    }
    return keys;
  }

  /**
   * Whether the session map has ever been reconciled against the OS - i.e. whether
   * "no live session holds this key" is a FINDING or merely a fact about a map
   * nobody has filled in yet.
   *
   * The daemon serves `/api/*` the instant it binds its port, while the first
   * discovery sweep is an async `ps` scan that lands some time after. Anything
   * reading `liveNoteKeys` in that window sees an empty set and concludes the whole
   * session list is gone - and the orphan sweep polls several times a second, so it will be
   * in that window. Same rule as the exit linger just above, and the same reason:
   * escalation is terminal and has no undo, so it must not turn on an absence of
   * evidence. A sweep that completes and genuinely finds nothing DOES flip this -
   * that's a session list we looked at, so a queue with no session really is orphaned.
   */
  sessionsObserved(): boolean {
    return this.sweptSessions;
  }

  /**
   * Ensure a queue row exists for a session, refreshing its cwd/branch (the
   * re-attach hint must track where the session actually is). Returns the key.
   *
   * Refused when the harness has no `workQueue` capability or this session has never
   * reported a hook, and refused HERE because this is the boundary the write crosses -
   * the panel hiding its add box is presentation, not enforcement, and the loopback API
   * goes straight past it. A queue on such a session cannot be observed through pickup
   * and completion, yet its live key would keep both recovery surfaces from offering the
   * batch elsewhere. `reattachQueue` enforces the same rule at its write boundary.
   */
  ensureQueue(id: string, now = Date.now()): string | null {
    const s = this.sessions.get(id);
    if (!s) return null;
    if (workQueueBlockedReason(s)) return null;
    const key = noteKeyFor(s);
    const prev = getQueueRow(key);
    upsertQueue({
      noteKey: key,
      cwd: s.cwd,
      branch: s.gitBranch,
      wrapupAskedAt: prev?.wrapupAskedAt ?? null,
      wrapupAnswer: prev?.wrapupAnswer ?? null,
      directHandoffDeliveredAt: prev?.directHandoffDeliveredAt ?? null,
      promptedGoal: prev?.promptedGoal ?? null,
      promptedEvidence: prev?.promptedEvidence ?? null,
      promptedActivityAt: prev?.promptedActivityAt ?? null,
      promptedLegacyCutoverGeneration: prev?.promptedLegacyCutoverGeneration ?? null,
      promptedConsumedGeneration: prev?.promptedConsumedGeneration ?? null,
      // Carried through, never re-derived: this row's whole purpose here is to refresh
      // cwd/branch, and dropping the latch would re-arm a direct handoff that already ran.
      promptedDirectHandoff: prev?.promptedDirectHandoff ?? null,
      // Carried for the same reason, and the reason is stronger here: this decision is the
      // only durable record of why the current generation stopped, and a cwd refresh has
      // learned nothing that could revise it.
      promptedDecision: prev?.promptedDecision ?? null,
      // Recovery belongs to the same key and exact work-cycle identity. Refreshing the
      // checkout location neither spends nor releases it.
      promptedRecovery: prev?.promptedRecovery ?? null,
      updatedAt: now,
    });
    return key;
  }

  /** Patch a queue's wrap-up state, then re-denormalize. */
  setQueueWrapup(
    key: string,
    patch: {
      wrapupAskedAt?: number | null;
      wrapupAnswer?: string | null;
      expectedDirectHandoff?: Wrapup["expectedDirectHandoff"];
      promptedGoal?: string | null;
      promptedEvidence?: string | null;
      promptedActivityAt?: number | null;
      promptedLegacyCutoverGeneration?: number | null;
      promptedConsumedGeneration?: number | null;
    },
    now = Date.now(),
    /**
     * A durable write that must commit with this one or not at all, such as the after-work
     * prompts an answered wrap-up releases. Database writes only: it runs inside the transaction,
     * and the session is published after the commit.
     */
    alongside?: () => void,
  ): boolean {
    const prev = getQueueRow(key);
    if (!prev) return false;
    const handoff = patch.expectedDirectHandoff;
    const decision = prev.promptedDecision;
    if (handoff && (
      typeof patch.wrapupAnswer !== "string"
      || handoff.logicalKey !== key
      || decision?.outcome !== "direct_handoff"
      || decision.generation !== handoff.generation
      || (prev.wrapupAskedAt !== null && prev.wrapupAskedAt >= decision.decidedAt)
    )) return false;
    const next: typeof prev = {
      ...prev,
      wrapupAskedAt: patch.wrapupAskedAt !== undefined ? patch.wrapupAskedAt : prev.wrapupAskedAt,
      wrapupAnswer: patch.wrapupAnswer !== undefined ? patch.wrapupAnswer : prev.wrapupAnswer,
      // Only a receipt naming this direct handoff proves its delivery for restart recovery.
      directHandoffDeliveredAt: handoff ? (prev.directHandoffDeliveredAt ?? now)
        : patch.wrapupAnswer === null || patch.wrapupAskedAt !== undefined ? null : prev.directHandoffDeliveredAt,
      promptedGoal: patch.promptedGoal !== undefined ? patch.promptedGoal : prev.promptedGoal,
      promptedEvidence:
        patch.promptedEvidence !== undefined
          ? patch.promptedEvidence
          : patch.promptedGoal === null
            ? null
            : prev.promptedEvidence,
      promptedActivityAt:
        patch.promptedActivityAt !== undefined
          ? patch.promptedActivityAt
          : patch.promptedGoal === null
            ? null
            : prev.promptedActivityAt,
      promptedLegacyCutoverGeneration:
        patch.promptedLegacyCutoverGeneration !== undefined
          ? patch.promptedLegacyCutoverGeneration
          : prev.promptedLegacyCutoverGeneration,
      promptedConsumedGeneration:
        patch.promptedConsumedGeneration !== undefined
          ? patch.promptedConsumedGeneration
          : prev.promptedConsumedGeneration,
      updatedAt: now,
    };
    // The row and `alongside` commit together. Inside a caller's transaction, that one holds both.
    const d = openDb();
    const owns = alongside !== undefined && !d.isTransaction;
    if (owns) d.exec("BEGIN IMMEDIATE");
    try {
      upsertQueue(next);
      alongside?.();
      if (owns) d.exec("COMMIT");
    } catch (error) {
      if (owns && d.isTransaction) d.exec("ROLLBACK");
      throw error;
    }
    this.syncSessionsForQueue(key);
    return true;
  }

  /** Re-read a queue after another daemon-owned transaction updated its guard columns. */
  refreshQueue(key: string): void {
    this.syncSessionsForQueue(key);
  }

  /** Atomically consume the expected settled generation for one live logical session. */
  consumePromptedGeneration(
    id: string,
    input: {
      logicalKey: string;
      generation: number;
      expectedIntent: SessionIntentGuard;
      expectedPlanPublication?: PlanPublicationContext;
      ask: boolean;
      /** Record a direct-shipping handoff in the same write, or null to consume only. */
      directHandoff: PromptedDirectHandoffKind | null;
      /**
       * Why this generation stopped, stored in the same write. Null only for a wire caller
       * that predates the field; nothing here invents one.
       */
      decision: PromptedCompletionDisposition | null;
    },
    now = Date.now(),
  ): boolean {
    const session = this.sessions.get(id);
    if (!session || session.state === "exited" || workQueueBlockedReason(session)) return false;
    // Refused, not consumed: a blocked session keeps its generation for after the clear, and
    // a session awaiting a background process keeps it for after the wake.
    if (hasBlocker(session) || isAwaiting(session, now)) return false;
    if (noteKeyFor(session) !== input.logicalKey) return false;
    if (session.state !== "idle" || reportBucket(session, [...this.sessions.values()]) === "needs-you") {
      return false;
    }
    // Refused, not consumed: an outstanding request_input question, snoozed or not, keeps the
    // generation for after it is answered (the completion hold).
    if (this.completionHeldByQuestion(session)) return false;
    if (listQueueItems(input.logicalKey).length > 0) return false;
    if (!sessionIntentMatches(this.getGoal(id), input.expectedIntent)) return false;
    const cycle = session.workCycle;
    if (
      !cycle ||
      cycle.logicalKey !== input.logicalKey ||
      cycle.generation !== input.generation ||
      cycle.generation < 1 ||
      cycle.active ||
      cycle.completedAt === null
    ) return false;
    // Upgrade compatibility is resolved at the daemon mutation boundary too, not
    // only when the worker happened to read the queue first. A matching historical
    // guard must remain spent even for a direct HTTP consumer.
    bootstrapPromptedConsumedGeneration(input.logicalKey, input.expectedIntent.episodeKey);
    const pr = input.decision?.outcome === "held" ? recoveryPr(session) : null;
    const consumed = dbConsumePromptedGeneration({
      heldPrUrl: pr?.refusal ? null : pr?.url,
      noteKey: input.logicalKey,
      sessionCwd: session.cwd,
      generation: input.generation,
      episodeKey: input.expectedIntent.episodeKey,
      expectedPlanPublication: input.expectedPlanPublication,
      ask: input.ask,
      // The authorizing episode is the one this boundary just RE-VERIFIED against the
      // live goal, not the one the caller sent. `sessionIntentMatches` above already
      // refused a stale guard, so the two are equal here - taking it from the verified
      // guard keeps it that way if either side ever grows a field.
      directHandoff: input.directHandoff
        ? { kind: input.directHandoff, episodeKey: input.expectedIntent.episodeKey }
        : null,
      decision: input.decision,
      now,
    });
    if (consumed) this.syncSessionsForQueue(input.logicalKey);
    return consumed;
  }

  /** Claim one exact daemon-validated ship recovery attempt before delivery. */
  claimPromptedRecovery(
    id: string,
    input: PromptedRecoveryClaim,
    now = Date.now(),
  ): SessionQueue | null {
    const session = this.sessions.get(id);
    if (!session || noteKeyFor(session) !== input.logicalKey) return null;
    if (session.task?.id !== input.taskId) return null;
    // Read off the LIVE session at the write, so a blocker reported (or a plan form the operator
    // snoozed) while the route awaited the checkout diff still refuses the claim; the route's
    // decision used an earlier object.
    if (hasBlocker(session) || isAwaiting(session, now) || heldBySnoozedPlan(session)) return null;
    const claimed = dbClaimPromptedRecovery(input, now);
    if (!claimed) return null;
    this.syncSessionsForQueue(input.logicalKey);
    return this.getQueue(id);
  }

  /** Confirm delivery, or release only a positively undelivered exact recovery claim. */
  resolvePromptedRecoveryDelivery(
    id: string,
    input: PromptedRecoveryDelivery,
    now = Date.now(),
  ): SessionQueue | null {
    const session = this.sessions.get(id);
    if (!session || noteKeyFor(session) !== input.logicalKey) return null;
    if (session.task?.id !== input.taskId) return null;
    const resolved = dbResolvePromptedRecoveryDelivery(input, now);
    if (!resolved) return null;
    this.syncSessionsForQueue(input.logicalKey);
    return this.getQueue(id);
  }

  /**
   * Correct a recorded direct handoff whose instruction never reached the agent.
   *
   * A much lighter guard than `consumePromptedGeneration`, and deliberately so. That one
   * decides whether a generation may be SPENT, so it re-verifies intent, idleness, report
   * bucket and the live work cycle. This one spends nothing and can only narrow a decision
   * the daemon already wrote: the caller is Foreman, one statement after its own injection
   * threw, and by then the session may be anything at all - that failure is often the
   * session going away. Insisting it still looks idle would refuse exactly the case this
   * exists for.
   *
   * The key check stays, because a decision belongs to a logical key. The rest is the
   * compare-and-set in `db.ts`, which refuses anything that is not this generation's own
   * `direct_handoff`.
   */
  markPromptedHandoffUndelivered(id: string, logicalKey: string, generation: number, now = Date.now()): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    if (noteKeyFor(session) !== logicalKey) return false;
    const marked = dbMarkPromptedHandoffUndelivered(logicalKey, generation, now);
    if (marked) this.syncSessionsForQueue(logicalKey);
    return marked;
  }

  /**
   * Persist an item and re-denormalize onto every live session sharing its key.
   *
   * The item write also touches its QUEUE ROW's `updatedAt`, which is what makes the
   * card's summary move at all. `SessionQueueSummary` is a deliberately compact
   * projection - counts, the in-flight state - so transitions it doesn't model
   * produce a byte-identical summary, `syncSessionsForQueue` short-circuits on its
   * equality check, and no `session_upsert` is emitted. `queued -> proposed` is
   * exactly that shape: `proposed` isn't in-flight and isn't terminal, so neither
   * `inFlightState` nor `openCount` moves, and in dry-run - the default mode - the
   * panel would never learn a draft was waiting on the one action that advances the
   * queue. Timestamping the row makes "an item changed" observable to the summary
   * without teaching it every state, and keeps the fix at the write rather than
   * spreading a special case across the readers.
   */
  putQueueItem(item: WorkItem): void {
    upsertQueueItem(item);
    this.touchQueue(item.noteKey, item.updatedAt);
    this.syncSessionsForQueue(item.noteKey);
  }

  /**
   * Move a queue row's `updatedAt`, so any item write is visible in the summary.
   *
   * STRICTLY increasing, not just `max(now, …)`: this is a change token, not a
   * displayed time (nothing renders it - the panel only diffs it), and two writes
   * inside the same millisecond are ordinary. A signal that silently fails to move
   * when the clock doesn't tick is a signal that works until it doesn't.
   */
  private touchQueue(key: string, now: number): void {
    const row = getQueueRow(key);
    if (!row) return;
    upsertQueue({ ...row, updatedAt: Math.max(now, row.updatedAt + 1) });
  }

  getQueueItem(id: string): WorkItem | undefined {
    return getQueueItem(id);
  }

  /**
   * Drop an item, then make the change observable.
   *
   * `touchQueue` for the reason `putQueueItem` documents, and removing a TERMINAL
   * item is the case that needs it most: the summary projects `openCount` and the
   * in-flight state, neither of which a finished item contributes to, so the delete
   * produced a byte-identical summary and every OTHER viewer kept rendering the item
   * that is no longer there - indefinitely, on an idle queue, since nothing would
   * ever heal it. Removing a waiting item happened to be fine only because
   * `openCount` moved; that's a coincidence of the projection, not a rule.
   */
  removeQueueItem(id: string, now = Date.now()): void {
    const item = getQueueItem(id);
    if (!item) return;
    deleteQueueItem(id);
    this.touchQueue(item.noteKey, now);
    this.syncSessionsForQueue(item.noteKey);
  }

  /**
   * Clear a whole queue - every item AND the row - then make it observable.
   *
   * The RESET action's cleanup: a reset discards the task these items were authored
   * for, so the batch goes with it. Distinct from a bare /clear, whose backlog
   * deliberately survives (orphaned) for the re-attach affordance - this is the
   * explicit "start over", so it drops in-flight items too (see `clearQueueDb`).
   *
   * Two syncs, mirroring `reattachQueue`, because clearing changes the queue
   * landscape twice over: `syncSessionsForQueue` blanks the summary on the card
   * whose key this was, and `syncAllOrphanHints` retracts any sibling's re-attach
   * hint that pointed at the batch just deleted. A no-op (no emit) when the key held
   * no queue. Returns whether anything was cleared.
   */
  clearQueue(key: string): boolean {
    if (!getQueueRow(key)) return false;
    clearQueueDb(key);
    this.syncSessionsForQueue(key);
    this.syncAllOrphanHints();
    return true;
  }

  /**
   * Re-sequence a queue, then make the change observable.
   *
   * `touchQueue` for the reason `putQueueItem` documents, and a reorder is the
   * purest case of it: the summary projects counts and the in-flight item but never
   * `seq`, so re-ordering produces a byte-identical summary and every reader other
   * than the tab that dragged would keep rendering the old order - indefinitely, on
   * an idle queue, since nothing else would ever heal it.
   */
  reorderQueue(key: string, ids: string[], now = Date.now()): void {
    reorderQueueItems(key, ids, now);
    this.touchQueue(key, now);
    this.syncSessionsForQueue(key);
  }

  /**
   * Re-key a queue onto a live session (the explicit re-attach). Rewrites the
   * queue row and every item to the new note key, so the queue resumes on the
   * session the human pointed at.
   *
   * The SOURCE must actually be orphaned, and that is checked HERE rather than
   * trusted from the hint the button was drawn from. The hint is stale by
   * construction: `applyHook` re-resolves only the hooked session's own
   * `orphanedQueue`, so a sibling card's copy waits for the next `applyDiscovery`,
   * and a browser tab holds whatever it last received over SSE for longer still. A
   * session can reappear on `fromKey` in that gap (an exit-linger cancel after a
   * missed `ps` sweep), and by then Foreman may have typed its in-flight item into
   * that pane - so a click on the stale button would re-key live work onto another
   * session, verify it against the wrong transcript and diff (baseSha and
   * transcriptAnchor are anchored on the session it was sent to), and delete the
   * source row inside the transaction with no undo.
   *
   * `sessionsObserved` is required for the same reason `orphaned()` requires it, in the
   * same direction: "no live session holds this key" read off a map no sweep has
   * filled in is a statement about the map, not about the sessions. The daemon answers
   * routes the instant it binds its port, so a tab that outlives a restart can land a
   * click in exactly that window. Refusing costs a re-click; guessing costs the batch.
   */
  reattachQueue(fromKey: string, toSessionId: string, now = Date.now()): boolean {
    const s = this.sessions.get(toSessionId);
    const row = getQueueRow(fromKey);
    if (!s || !row) return false;
    // Only onto a session that can actually RUN a queue. `orphanedQueueFor` matches
    // on cwd alone, so the hint can be offered beside a session with no queue capability
    // or no hook authorization. Re-keying onto it is a one-way trip to nowhere: the
    // target's live key prevents either recovery surface from offering the batch again.
    if (workQueueBlockedReason(s)) return false;
    const toKey = noteKeyFor(s);
    // Already where the human wants it: nothing to write, so nothing to guard.
    if (toKey === fromKey) return true;
    // The source must really be orphaned - see the note above on why the hint that
    // drew the button cannot be the thing that authorises the write.
    if (!this.sweptSessions) return false;
    if (this.liveNoteKeys().has(fromKey)) return false;
    // A live queue at the target key would collide on the single-flight index and
    // silently merge two batches of work; refuse rather than guess which wins.
    //
    // Only OPEN items count. A finished batch left on this key can't collide (the
    // index only covers in-flight states) and isn't work anyone is waiting on, so
    // refusing over it would block the re-attach in a case that is actually safe -
    // and the card would be offering a button that always 409s.
    const existing = listQueueItems(toKey);
    if (existing.some((i) => !isTerminalItem(i.state))) return false;
    const items = listQueueItems(fromKey);
    // Renumber onto the END of whatever the target already holds. Source seqs start
    // at 0 and so do the finished batch's the guard above deliberately allows, so
    // preserving them would collide - and `listQueueItems` orders by seq with an
    // arbitrary tiebreak, leaving the re-attached work interleaved among completed
    // items. `items` is already in seq order, so the offset keeps their order.
    const base = existing.reduce((max, i) => Math.max(max, i.seq + 1), 0);
    rekeyQueue(
      fromKey,
      {
        noteKey: toKey,
        cwd: s.cwd,
        branch: s.gitBranch,
        wrapupAskedAt: row.wrapupAskedAt,
        wrapupAnswer: row.wrapupAnswer,
        promptedGoal: row.promptedGoal,
        promptedEvidence: row.promptedEvidence,
        promptedActivityAt: row.promptedActivityAt,
        promptedLegacyCutoverGeneration: row.promptedLegacyCutoverGeneration,
        promptedConsumedGeneration: row.promptedConsumedGeneration,
        // DROPPED, like the latch below and for a related reason: a decision NAMES the
        // logical key it was decided about, and no decision migrates across keys. Carried
        // onto `toKey` it would fail its own key check on every read and log a diagnostic
        // for state that is not corrupt, merely re-homed. The re-attached row reads exactly
        // like a legacy one - consumed, historical reason unknown - which is the truth.
        promptedDecision: null,
        // Recovery identities include the source logical key, so none migrates across a
        // reattach. The new session will earn its own attempt only after its own settled
        // work cycle satisfies the policy.
        promptedRecovery: null,
        // DROPPED, not carried. Every other guard on this row is a statement about the
        // SOURCE logical key's own lifecycle, and re-keying moves it wholesale. The
        // direct-shipping latch is a statement about an INTENT EPISODE, and episode keys
        // are per-conversation counters (`intent:<objectiveVersion>:<promptRevision>`) -
        // so the source's `intent:1:1` would collide with the target conversation's own
        // first episode and silently disarm prompted completion on work it never shipped.
        // A re-attached queue has made no handoff on behalf of its new session.
        promptedDirectHandoff: null,
        updatedAt: now,
      },
      items.map((i, n) => ({ ...i, noteKey: toKey, seq: base + n, updatedAt: now })),
    );
    // BOTH keys, not just the target. The guard above proves no LIVE session holds
    // `fromKey`, but a session ended by a `SessionEnd` hook is marked exited without
    // an exit timer - so it stops holding its key while staying in the map until a
    // sweep evicts it. Its card would go on rendering a summary of the queue that is
    // no longer there, and with no sessions moving nothing else would ever heal it.
    this.syncSessionsForQueue(fromKey);
    this.syncSessionsForQueue(toKey);
    this.syncAllOrphanHints();
    return true;
  }

  private syncSessionsForQueue(key: string): void {
    for (const [id, s] of this.sessions) {
      if (noteKeyFor(s) !== key) continue;
      const summary = this.queueSummaryFor(s);
      if (JSON.stringify(s.queue) === JSON.stringify(summary)) continue;
      const next = { ...s, queue: summary };
      this.sessions.set(id, next);
      this.emitSession(next);
    }
  }

  private syncSessionsForSteeredTurns(key: string): void {
    const steeredTurns = this.steered.get(key);
    const steerReceipts = this.steerReceipts.get(key);
    for (const [id, s] of this.sessions) {
      if (noteKeyFor(s) !== key) continue;
      if (
        JSON.stringify(s.steeredTurns) === JSON.stringify(steeredTurns) &&
        JSON.stringify(s.steerReceipts) === JSON.stringify(steerReceipts)
      ) continue;
      const next = { ...s, steeredTurns, steerReceipts };
      this.sessions.set(id, next);
      this.emitSession(next);
    }
  }

  private syncSessionsForPendingTurns(key: string): void {
    const pendingTurns = listPendingTurns(key);
    for (const [id, s] of this.sessions) {
      if (noteKeyFor(s) !== key) continue;
      if (JSON.stringify(s.pendingTurns) === JSON.stringify(pendingTurns)) continue;
      const next = { ...s, pendingTurns };
      this.sessions.set(id, next);
      this.emitSession(next);
    }
  }

  /** Re-resolve every card's orphan hint (after a re-attach changes who's orphaned). */
  private syncAllOrphanHints(): void {
    for (const [id, s] of this.sessions) {
      const hint = this.orphanedQueueFor(s);
      if (JSON.stringify(s.orphanedQueue) === JSON.stringify(hint)) continue;
      const next = { ...s, orphanedQueue: hint };
      this.sessions.set(id, next);
      this.emitSession(next);
    }
  }
}

/**
 * The lifecycle predicates, exported under this module's historical names.
 *
 * The definitions live in @shared/queue.ts because the DB's partial unique index is
 * built from the same constant - one set of states, one place to change it.
 */
export const isTerminalItem = isTerminalState;
export const inFlightOf = inFlightItemOf;

/** Project a queue's items into the compact card summary. Pure, for tests. */
export function summarizeQueue(
  items: WorkItem[],
  /**
   * The row's wrap-up state, taken as a pair rather than as two positional args: the
   * card has to tell an OPEN question from an answered one, and passing only the
   * timestamp is what made that undecidable at the call site.
   */
  wrapup: { askedAt: number | null; answer: string | null },
  updatedAt: number,
): SessionQueueSummary {
  const open = items.filter((i) => !isTerminalItem(i.state));
  const inFlight = inFlightOf(items);
  return {
    openCount: open.length,
    totalCount: items.length,
    inFlightState: inFlight?.state ?? null,
    inFlightIntent: inFlight?.intent ?? null,
    round: inFlight?.round ?? 0,
    blockingGaps: inFlight ? inFlight.gaps.filter((g) => g.severity === "blocking").length : 0,
    verifiedCount: items.filter((i) => i.state === "verified").length,
    escalatedCount: items.filter((i) => i.state === "escalated").length,
    drained: items.length > 0 && open.length === 0,
    wrapupAskedAt: wrapup.askedAt,
    wrapupAnswered: wrapup.answer !== null,
    updatedAt,
  };
}

// ---- pure helpers ----

/**
 * The task statuses a merged pull request can still decide.
 *
 * Three readers share it so they cannot drift: `taskPrPollTargets` (which URLs are still
 * worth a `gh` call), `preservesCompletionEvidence` (which bindings must outlive rollover
 * to be read later), and `TaskManager.reconcileMergedTasks` (which rows a merge completes).
 *
 * `failed` and `cancelled` are in it because a merge UPGRADES them - the adopted decision
 * that a pull request which actually landed is the task's outcome, whatever was concluded
 * before anyone could see it merge. `hibernated` is NOT in it: the operator parked that task
 * and only the operator can resume or close it (issue #1547). Only a merge does that; a closed-unmerged pull request
 * changes nothing. `done` is not in it: its outcome is already recorded, and rewriting one
 * would overwrite what an operator typed. `backlog` is not either: a rescheduled task is
 * being re-run, so its previous attempt's merge is not this run's outcome.
 */
export function completableByMerge(status: Task["status"]): boolean {
  return (
    isActiveTask(status) ||
    status === "failed" ||
    status === "cancelled"
  );
}

/**
 * Does a rolled-past binding still answer a question about its task?
 *
 * Two answers, retiring at different moments. A binding whose pull request was OBSERVED
 * MERGED is the task's outcome - what `mergedPrFor` reads - and is kept for every status
 * but `backlog`: `done` because an idle auto-completion may still be reopened by a prompt,
 * `failed` and `cancelled` because `reconcileMergedTasks` upgrades them from exactly this
 * row. A binding whose pull request has NOT been seen merged is what the by-URL poller is
 * still watching, so it survives precisely while `taskPrPollTargets` would harvest it;
 * once the task is `done` there is nothing left for that URL to decide, and deleting it
 * is what stops an abandoned branch being polled for ever.
 *
 * A task that has left memory keeps nothing - nothing can read the row again.
 */
function preservesCompletionEvidence(task: Task | undefined, merged: boolean): boolean {
  if (!task) return false;
  return merged ? task.status !== "backlog" : completableByMerge(task.status);
}

/**
 * Pane token for a hook's captured env: tmux pane wins over the outer wezterm pane.
 *
 * Built from the same two constructors `paneToken` uses, so a hook's key and the
 * discovered session's key are spelled identically - which is the whole mechanism
 * by which an overlay finds its session (`test/hooks.test.ts` pins the agreement).
 * The env carries pane ids as STRINGS, so it cannot go through `paneToken` itself.
 */
export function overlayKeyFromEnv(env: HookIngest["env"]): string | null {
  if (env.tmuxPane) return tmuxPaneToken(env.tmuxPane);
  if (env.weztermPane) return weztermPaneToken(env.weztermPane);
  if (env.itermSession) return itermPaneToken(env.itermSession);
  return null;
}

/** Pane token for a discovered session: its own pane, tmux preferred. */
export function sessionKey(s: Session): string | null {
  return paneToken(s);
}

/** Every permission mode this build knows; unknown newer values remain unreadable. */
const KNOWN_PERMISSION_MODES = new Set<PermissionMode>(PERMISSION_MODES);

/**
 * Narrow a raw `permission_mode` string to a known PermissionMode, or null when
 * it's absent or a value we don't recognize (a mode a newer Claude adds) - so an
 * unknown mode never masquerades as a known one on the card.
 */
export function normalizePermissionMode(raw: string | undefined | null): PermissionMode | null {
  return raw && KNOWN_PERMISSION_MODES.has(raw as PermissionMode) ? (raw as PermissionMode) : null;
}

/**
 * Stable key for a session's Foreman note. Prefers the Claude agent session id
 * (stable across the synthetic discovery id churning as pids/ttys change), and
 * falls back to the synthetic id for an uninstrumented session. Foreman only
 * writes a note once it has read the transcript, by which point agentSessionId
 * is known, so a note is keyed on the agent id in practice.
 */
export function noteKeyFor(s: Pick<Session, "id" | "agentSessionId">): string {
  return s.agentSessionId ?? s.id;
}

/**
 * OTLP attribute list -> lookup, keeping ONLY the five keys the ledger stores.
 *
 * The allowlist is the PII boundary, and it is here rather than at the write so nothing
 * downstream can reach a value it was never meant to see. Datapoints carry `user.email`,
 * `user.account_uuid`, `user.account_id` and `organization.id`; none of them survives
 * this function, and a future column added to the ledger cannot accidentally pick one up.
 */
export function attrMap(
  attributes: Array<{ key: string; value: { stringValue?: string } }> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of attributes ?? []) {
    if (!OTEL_KEPT_ATTRS.has(a.key)) continue;
    const v = a.value?.stringValue;
    if (typeof v === "string" && v) out[a.key] = v;
  }
  return out;
}

/** The only datapoint attributes that ever leave `attrMap`. Everything else is PII or noise. */
const OTEL_KEPT_ATTRS = new Set(["session.id", "model", "query_source", "type", "effort"]);

/**
 * `claude_code.token.usage`'s `type` attribute -> the ledger column it belongs in.
 *
 * The names are camelCase on the wire (`cacheRead`, not `cache_read`) while the columns
 * are snake_case, which is exactly the sort of near-miss that silently drops half the
 * tokens - hence a table rather than a transformation. An unknown type has no entry and
 * is skipped: a tier we cannot name is a tier we cannot bill to a column.
 */
const TOKEN_TYPE_COL: Record<string, UsageCol | undefined> = {
  input: "input",
  output: "output",
  cacheRead: "cacheRead",
  cacheCreation: "cacheWrite",
};

/**
 * A `timeUnixNano` field as a decimal STRING, or null when it isn't one.
 *
 * OTLP/JSON encodes 64-bit ints as strings and these are ~1.78e18 - well past
 * `Number.MAX_SAFE_INTEGER` (9.007e15). A number that reached here has already lost
 * precision, so it is stringified through `BigInt` where possible and rejected outright
 * when it can't be: a truncated nano value collides adjacent export windows, which is
 * silent data loss dressed as idempotency.
 */
export function nanoString(v: string | number | undefined): string | null {
  if (typeof v === "string") return /^\d+$/.test(v) ? v : null;
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return String(v);
  return null;
}

/** Nanos (as text) -> epoch ms, via BigInt so the division never rounds through a double. */
export function epochMsFromNanos(ns: string | null): number | null {
  if (!ns) return null;
  try {
    return Number(BigInt(ns) / 1_000_000n);
  } catch {
    return null;
  }
}

/** Local midnight for `now`, the boundary "estimated cost today" is measured from. */
export function startOfLocalDay(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Two readings compared on what a human can see, so `updatedAt` never forces an emit. */
export function rateLimitsDisplayEqual(a: RateLimits | null, b: RateLimits | null): boolean {
  if (!a || !b) return a === b;
  return rateWindowEqual(a.fiveHour, b.fiveHour) && rateWindowEqual(a.sevenDay, b.sevenDay);
}

function rateLimitSourceEqual(a: RateLimitSource, b: RateLimitSource): boolean {
  return a.source === b.source && a.windows.length === b.windows.length && a.windows.every((w, i) => {
    const other = b.windows[i];
    return !!other && w.id === other.id && w.label === other.label &&
      w.durationMinutes === other.durationMinutes && rateWindowEqual(w, other);
  });
}

function rateLimitSourcesEqual(a: RateLimitSource[] | undefined, b: RateLimitSource[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((source, i) => !!right[i] && rateLimitSourceEqual(source, right[i]!));
}

/** Two rate-limit windows compared on what a human can see, ignoring when we read them. */
export function rateWindowEqual(a: AccountRateLimitWindow | null, b: AccountRateLimitWindow | null): boolean {
  if (!a || !b) return a === b;
  return a.usedPercentage === b.usedPercentage && a.resetsAt === b.resetsAt;
}

/**
 * The reading with any window whose reset time has already passed dropped.
 *
 * `resetsAt` is epoch SECONDS. Once it passes, the window has rolled over and the
 * percentage we hold describes a quota that no longer exists - so it goes, rather than
 * sitting in the topbar as "85% used" next to a countdown that has collapsed to "now".
 * Absent renders as no meter at all, which is the same way this feature already treats
 * an API-key user: not told and no longer true are both better said than guessed at.
 */
export function unexpiredRateLimits(rl: RateLimits | null, now: number): RateLimits | null {
  if (!rl) return null;
  const live = (w: RateLimitWindow | null): RateLimitWindow | null =>
    w && w.resetsAt * 1000 > now ? w : null;
  const fiveHour = live(rl.fiveHour);
  const sevenDay = live(rl.sevenDay);
  if (!fiveHour && !sevenDay) return null;
  if (fiveHour === rl.fiveHour && sevenDay === rl.sevenDay) return rl;
  return { ...rl, fiveHour, sevenDay };
}

/** How one `Session` field decides whether a change is worth an emit. */
type FieldEqual<K extends keyof Session> = (a: Session[K], b: Session[K]) => boolean;

/**
 * A comparator for EVERY field of `Session`, with no gaps allowed: the mapped type
 * makes a missing key and a stray key both compile errors, so growing `Session`
 * breaks the build until the new field says how it participates here.
 *
 * That enforcement is the whole point, because the failure it replaces is silent.
 * Sessions reach the dashboard only when `sessionEqual` returns false, so a field
 * added to `Session` and forgotten here renders once from the initial snapshot and
 * then never updates again - no error, no failing test, just a card that quietly
 * goes stale while the daemon holds the fresh value. See `orphanedQueue` below for
 * an instance that actually shipped.
 */
type SessionFieldComparators = { [K in keyof Session]-?: FieldEqual<K> };

/** Scalar identity - the default for a field the card renders directly. */
const byValue = <T>(a: T, b: T): boolean => a === b;

/** Structural compare, for a nested object the card renders as a unit. */
const byJson = <T>(a: T, b: T): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * A session's turn notice after a turn ends (`Session.contextNotice`), from the one it had.
 *
 * - A turn the provider refused as too long replaces it with its own plain explanation, on every
 *   such turn.
 * - A turn that ended cleanly clears it: the request fits again.
 * - A turn that failed for another reason, capacity, usage or any other error (`failed`), keeps
 *   it. Nothing showed the request fits, and a resident paused for it stays paused until a clean
 *   turn (`ResidentLoop`), so its explanation stays with it.
 *
 * The start's `connectorsNotice` is a separate field no turn changes.
 */
export function turnContextNotice(
  failure: SdkTurnFailure | null,
  now: number,
  current: SessionContextNotice | undefined,
): SessionContextNotice | undefined {
  if (failure?.kind === "context_overflow") return { kind: "turn_overflow", message: failure.message, at: now };
  return failure ? current : undefined;
}

/**
 * Never triggers an emit on its own. Only valid with a reason at the use site -
 * "I did not think about this one" is exactly what the record exists to prevent.
 */
const alwaysEqual = (): boolean => true;

/**
 * How long a declared wait survives with no live session holding its key. Long enough for a
 * restarted daemon to rediscover a terminal session and bind its conversation again; short
 * enough that a wait whose agent process died stops holding the card within a few minutes.
 */
const AWAITING_LIVENESS_GRACE_MS = 3 * 60_000;

/**
 * How far back a new declaration looks for Mission Control deliveries still on their way into
 * the session. A delivery claimed just before the wait and landing after it starts a turn of
 * Mission Control's own; one claimed long before has long since been read or dropped.
 */
const AWAITING_SEED_WINDOW_MS = 10 * 60_000;

/**
 * Commit a wait's row and its audit row as one transaction this call owns: a failed insert of
 * either leaves both as they were, and the Registry's caches, changed only after this returns,
 * always match what committed. Never joined to a caller's transaction, which could still roll
 * back after the caches moved. Called inside one, `inTransaction`'s BEGIN throws before anything
 * is written, and the caller's transaction is left as it was.
 */
function commitAwaiting(write: () => void): void {
  inTransaction(write);
}

/**
 * How long a person's delivery into a waiting session contests an automated delivery of the
 * same words claimed after it. A delivery starts its turn within moments of being written, so
 * this only has to outlast a slow hook; past it, the person's turn has long since been judged.
 */
const AWAITING_CONTEST_WINDOW_MS = 2 * 60_000;

/** Receipts kept per conversation: enough for a burst of steers, never an unbounded log. */
const STEER_RECEIPTS_KEPT = 5;

/**
 * `Session.remoteControl` after one driver report. The bridge id is the supervisor's alone and
 * never copied here. `since` survives a reconnect; `movedAt` survives until Remote Control is off,
 * so the dashboard shows the new-link notice once per move (D16).
 */
export function nextRemoteControl(
  prev: SessionRemoteControl | undefined,
  evt: Extract<SdkEvent, { kind: "remote_control" }>,
  now: number,
): SessionRemoteControl {
  const at = new Date(now).toISOString();
  const movedAt = evt.moved ? at : prev?.movedAt;
  const moved = movedAt ? { movedAt } : {};
  switch (evt.state) {
    case "off":
      return { state: "off" };
    case "connecting": {
      // A relaunch reconnecting to the same remote session keeps its link and the time it came on.
      const kept = prev?.state === "on" || prev?.state === "connecting" ? prev : undefined;
      return { state: "connecting", ...(kept?.url ? { url: kept.url } : {}), ...(kept?.since ? { since: kept.since } : {}), ...moved };
    }
    case "on": {
      const url = evt.url ?? (prev?.state === "on" || prev?.state === "connecting" ? prev.url : undefined);
      const since = (prev?.state === "on" || prev?.state === "connecting") && prev.since && !evt.moved ? prev.since : at;
      return { state: "on", ...(url ? { url } : {}), since, ...moved };
    }
    case "error":
      return { state: "error", error: evt.error ?? "Remote Control could not start.", ...moved };
  }
}

/**
 * The identity fields (`id`, `agent`, `tty`, `startedAt`, `firstSeen`) are grouped
 * into a deliberate block up top since they share one reason; everything after
 * follows `Session`'s own field order, so the two can be diffed by eye.
 */
export const SESSION_FIELD_COMPARATORS: SessionFieldComparators = {
  // Invariant for the life of a map entry, not state: terminal sessions use one
  // `proc:<tty>:<pid>:<startMs>` identity and SDK sessions one `sdk:<uuid>` registration;
  // both call sites compare a session against its prior value under that same key. These
  // fields cannot differ without creating a new entry, so comparing them would only cost work.
  id: alwaysEqual,
  agent: alwaysEqual,
  tty: alwaysEqual,
  startedAt: alwaysEqual,
  // Set once, on first sight (`prev?.firstSeen ?? now`), and never rewritten.
  firstSeen: alwaysEqual,

  // Fixed for the life of an entry, like the identity block above - but compared anyway
  // rather than declared `alwaysEqual`, because it decides which affordances a card draws
  // and the cost of the compare is one string. `alwaysEqual` is for fields whose comparison
  // could only ever waste work; this one would be a silent lie if the invariant ever
  // loosened.
  runtime: byValue,
  // Scalar, and it moves: an invite, a withdrawal, or a rotation-carried row landing
  // resolves to a new value with often nothing else on the session changing - left out,
  // the phase 3 rail control would swap only when something unrelated shook the card.
  foremanInvite: byValue,
  // Scalar, and it moves on its own: a restore or a managed resume that succeeds replaces the
  // record with nothing else on the card changing, and the reuse guard on Foreman's side
  // reads it from the snapshot.
  launchWorkUnitId: byValue,
  missingEnvironment: byJson,
  unreadEnvironment: byJson,
  sessionControlEnabled: byValue,
  sessionInspectionOnly: byValue,
  // Nested, and moves on its own: an ask arriving or settling changes nothing else on the session.
  sessionControlRequest: byJson,
  // Nested and moves on its own, like `blocker`: a declaration, a wake or a clear changes
  // nothing else on the session.
  awaiting: byJson,
  // Nested and moves on its own: a pause, its after-turn freeze and its lift change nothing
  // else on the session, so leaving it out would let a card keep saying "paused" after resume.
  pause: byJson,
  // Scalar, and moves on its own when a pause lifts; Foreman's pickup clock reads it.
  resumedAt: byValue,
  name: byValue,
  nameSource: byValue,
  renameable: byValue,
  state: byValue,
  cwd: byValue,
  workspaceRoot: byValue,
  workspace: byJson,
  gitBranch: byValue,
  gitRoot: byValue,
  repoRoot: byValue,
  pid: byValue,
  permissionMode: byValue,
  permissionModeNotice: byValue,
  contextNotice: byJson,
  connectorsNotice: byJson,
  remoteControl: byJson,
  terminals: terminalsEqual,
  agentSessionId: byValue,
  transcriptPath: byValue,
  instrumented: byValue,
  stateConfirmed: byValue,
  hooksSeen: byValue,
  activity: byValue,
  // Excluded so a still-alive session doesn't spam the UI every poll: `lastSeen`
  // moves on every sweep and `lastActivity` on every hook, both by definition. The
  // stall detector consumes `lastActivity` server-side for this exact reason - see
  // the note in `shared/stall.ts`. `applyHook` re-checks `lastActivity` itself at
  // its call site when it needs the timestamp to force an emit.
  lastSeen: alwaysEqual,
  lastActivity: alwaysEqual,
  // Small durable projection. A generation or active edge can be the only change on an
  // SDK session whose next accepted turn suppresses the transient idle state.
  workCycle: byJson,
  pendingReviews: byValue,
  openQuestions: byValue,
  snoozedPlanForms: byValue,
  task: byJson,
  prUrl: byValue,
  prNumber: byValue,
  prState: byValue,
  // Only the *visible* fields of SessionMeta, so re-reading an identical model /
  // context% doesn't re-render the meter. See `metaDisplayEqual`.
  meta: metaDisplayEqual,
  effortBaselineReady: byValue,
  pendingEffort: byValue,
  configuredModel: byValue,
  // A nested object the chip renders as a unit, so structural. Not `alwaysEqual` despite
  // being written only by the ingest: a session that binds its agent session id LATE
  // rotates its note key, and `mergeDiscovered` / `applyHook` / `applyStatusLine` each
  // re-resolve the figure on that rotation - picking up a whole backlog of usage with no
  // other field moving. Left out, the badge would appear only on the next unrelated
  // change. (`syncSessionsForCost` emits directly for the key it touched, so the ingest
  // itself does not depend on this.)
  cost: byJson,
  note: byJson,
  goal: byJson,
  // The other denormalized fields `mergeDiscovered` resolves next to `note`.
  // Omitting them made a sweep's recomputation invisible: `orphanedQueue` in
  // particular depends on OTHER sessions (a queue is orphaned only once its own
  // session is evicted), so the session whose hint changes need not have changed
  // in any way of its own - an idle sibling is equal by every other field, stays
  // quiet, and never surfaces the stranded batch.
  queue: byJson,
  // Nested and moves on its own (a report, a reply flag, a clear), so JSON like `goal`.
  blocker: byJson,
  pendingTurns: byJson,
  steeredTurns: byJson,
  steerReceipts: byJson,
  orphanedQueue: byJson,
  prChecks: byValue,
  prCheckDetails: byJson,
  prBranchUpdates: byJson,
  // byJson: a small object the chip renders as a unit - counts, mode and a timestamp
  // that all change together at the end of a review round.
  inspector: byJson,
  // byJson over an OPTIONAL field, which `byValue` could not do: absent and present-with-one
  // -reason are different offers, and two present summaries differ by the contents of an
  // array. Included rather than excluded because this field is the offer's whole condition -
  // the tick that flips it is a tick where, on a finished session, nothing else moves at all,
  // so leaving it out would withhold the prompt until something unrelated shook the card.
  retro: byJson,
  // byJson over an OPTIONAL bounded list: an agent finishing, a fold, or a counter tick each
  // move nothing else on the card - the parent is typically idle and still while its agents
  // work - so leaving it out would freeze the sub-cards until something unrelated moved.
  managedEpisode: byJson,
  subagents: byJson,
  // byJson over a small nested object the badge renders as a unit, and the one field here
  // whose comparison matters most while it is NULL: on a fleet with no pipeline provider
  // enabled every session carries null and this is one `undefined === undefined` per
  // session per sweep. When it is set, its `step` moves on its own - an engine-driven
  // session walking from `build` to `test_suite` changes nothing else about the card - so
  // leaving it out would freeze the chip at whichever step happened to be running when
  // something unrelated last shook the session.
  pipeline: byJson,
  // Load-bearing: a dialog opening is a tick where almost nothing ELSE changes.
  // `permissionMode` is sticky and so doesn't flip when the menu covers the
  // footer, and a session parked on a question is by definition not doing
  // anything to move the other fields - so leaving this out doesn't merely delay
  // the buttons, it withholds them until some unrelated change happens to shake
  // the card loose. That reads as a flaky parser rather than a missing compare.
  paneDialog: byJson,
};

/**
 * Whether two projections of one pipeline run would draw the same thing, or move a session.
 *
 * `updatedAt` is deliberately excluded: it is the projection's own clock rather than a
 * fact about the run, and every re-derivation moves it, so including it would make this
 * comparison always false and the suppression it exists for a no-op.
 *
 * Everything else is compared structurally, in one `JSON.stringify` over a record whose
 * keys are written out. Written out rather than spread-and-delete so that a field added
 * to `PipelineRun` has to be considered here - a new field silently omitted would be one
 * the browser never sees move.
 *
 * **`worktree` is in here and is not drawn anywhere.** It is the one field whose comparison
 * is about CORRELATION rather than about pixels: `upsertPipelineRun` returns early when this
 * says nothing moved, and that early return is all that stands between an engine re-cutting a
 * feature's worktree and `syncSessionsForPipelineRun` following it. Drop it as dead weight -
 * which is what "would draw the same thing" alone invites, since no surface renders a
 * worktree path - and the symptom appears nowhere near here: the agent left in the old path
 * keeps a chip and a suppressed composer for a directory the run no longer owns, and the
 * agent in the new one goes on looking like an ordinary session anybody may interrupt, both
 * until some unrelated change happens to shake the run loose. `pipeline-correlation.test.ts`
 * pins that update and this comparison separately, so removing the field fails a test that
 * names the reason rather than one about a rail.
 */
export function pipelineRunDisplayEqual(a: PipelineRun, b: PipelineRun): boolean {
  const display = (run: PipelineRun): string =>
    JSON.stringify([
      run.provider,
      run.repoRoot,
      run.slug,
      run.worktree,
      run.tier,
      run.track,
      run.steps,
      run.lastStep,
      run.halt,
      run.group,
      run.prUrl,
      run.costTokens,
    ]);
  return display(a) === display(b);
}

/**
 * Compare the fields that decide whether the UI would look different. Only real
 * changes emit; see `SESSION_FIELD_COMPARATORS` for what each field contributes
 * and why the excluded ones are excluded.
 */
export function sessionEqual(a: Session, b: Session): boolean {
  for (const key of Object.keys(SESSION_FIELD_COMPARATORS) as (keyof Session)[]) {
    // The record's type pins each comparator to its own field; that per-key
    // correlation just isn't expressible while iterating a union of keys.
    const equal = SESSION_FIELD_COMPARATORS[key] as (a: unknown, b: unknown) => boolean;
    if (!equal(a[key], b[key])) return false;
  }
  return true;
}

/**
 * Compare two handle lists by what a card actually reads off them.
 *
 * Field-by-field rather than `byJson`, and the reason is the loop it runs in: this is the
 * 1500ms discovery sweep, every session, every tick, and the two per-vendor comparators it
 * replaces were each a single `===`. Stringifying a two-element array of six-key objects to
 * answer a question three string compares answer is the kind of cost that only shows up on
 * the machine with forty sessions open.
 *
 * WHICH fields is the same judgement those two made - would the UI look different? - and
 * the answer grew by two, both of which the old pair missed. `paneId` reaches the subtitle
 * (`tmux · %3`) and the multiplexer session name reaches Kill's confirm tooltip, so a pane
 * or session that moved under a card whose every other field held still would have gone on
 * displaying the old one until something unrelated shook it loose. The geometry that churns
 * without ever being rendered - `windowIndex`, `windowId` - stays out.
 */
function terminalsEqual(a: readonly TerminalHandle[], b: readonly TerminalHandle[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((x, i) => {
    const y = b[i];
    if (!y || x.kind !== y.kind || x.backend !== y.backend || x.paneId !== y.paneId) return false;
    if (x.kind === "multiplexer") {
      const o = y as MuxHandle;
      return x.session === o.session && x.sessionName === o.sessionName && x.windowName === o.windowName;
    }
    const o = y as EmulatorHandle;
    return x.tabTitle === o.tabTitle && x.isActive === o.isActive;
  });
}

/**
 * Compare only the *visible* fields of two SessionMeta - the model, thinking
 * level, and rounded context% (plus the 1M marker). `updatedAt`, `source`, and
 * the raw token counts are deliberately excluded so refreshing a still-identical
 * reading (a statusLine ping, a poll tick) doesn't spam the UI; the meter only
 * re-renders when a displayed value actually moves.
 */
function metaDisplayEqual(a: SessionMeta | null, b: SessionMeta | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.model === b.model &&
    a.modelId === b.modelId &&
    a.longContext === b.longContext &&
    a.thinkingLevel === b.thinkingLevel &&
    a.nativeEffort === b.nativeEffort &&
    a.thinkingEnabled === b.thinkingEnabled &&
    a.contextPct === b.contextPct &&
    (a.advisorModel ?? null) === (b.advisorModel ?? null)
  );
}

/**
 * `meta` carrying the given advisor model, or without one when there is none. Returns `meta`
 * itself when nothing changes, so a caller can compare by identity. Absent rather than null,
 * so a session that never ran with an advisor keeps exactly the meta shape it always had.
 */
function withAdvisorModel(meta: SessionMeta, advisorModel: string | null | undefined): SessionMeta {
  if (advisorModel) return meta.advisorModel === advisorModel ? meta : { ...meta, advisorModel };
  if (meta.advisorModel === undefined) return meta;
  const next = { ...meta };
  delete next.advisorModel;
  return next;
}

/** Build a SessionMeta from a transcript/rollout read (friendly name applied). */
function metaFromRead(read: RuntimeMetaRead, source: MetaSource, now: number): SessionMeta {
  return {
    model: modelLabel(read.modelId),
    modelId: read.modelId,
    longContext: read.longContext,
    thinkingLevel: read.thinkingLevel,
    thinkingEnabled: null,
    contextPct: read.contextPct,
    contextTokens: read.contextTokens,
    contextWindow: read.contextWindow,
    source,
    updatedAt: now,
    ...(read.advisorModel ? { advisorModel: read.advisorModel } : {}),
  };
}

/** Build a SessionMeta from a normalized Claude statusLine payload. */
function metaFromStatusLine(ingest: StatusLineIngest, now: number): SessionMeta {
  const modelId = ingest.model?.id ?? null;
  const inferred = parseContextWindowSize(modelId);
  // Claude's own `contextWindowSize` is authoritative; when it's absent we fall
  // back to the id-inferred size, floored up by observed tokens so a marker-less
  // 1M session isn't mistaken for the 200k default (same correction as the
  // transcript path).
  const usedPct = ingest.contextWindow?.usedPercentage;
  const tokens = ingest.contextWindow?.tokens ?? null;
  const window =
    ingest.contextWindow?.contextWindowSize ?? effectiveContextWindow(inferred.size, tokens);
  let contextPct: number | null = null;
  if (typeof usedPct === "number") contextPct = Math.round(Math.max(0, Math.min(100, usedPct)));
  else if (tokens !== null && window > 0) contextPct = Math.round(Math.min(100, (tokens / window) * 100));
  return {
    model: modelLabel(modelId) ?? ingest.model?.displayName ?? null,
    modelId,
    // `window` is Claude's authoritative size when given, else the floored inference -
    // so it governs the 1M badge directly (an explicit 200k must not be overridden).
    longContext: isLongContext(window),
    thinkingLevel: ingest.effort ?? null,
    nativeEffort: ingest.nativeEffort ?? null,
    thinkingEnabled: ingest.thinkingEnabled ?? null,
    contextPct,
    contextTokens: contextPct !== null ? tokens : null,
    contextWindow: contextPct !== null ? window : null,
    source: "statusline",
    updatedAt: now,
  };
}

/** Parse the numeric id out of a GitHub PR URL, or null when absent. */
export function prNumberFromUrl(url: string): number | null {
  const m = /\/pull\/(\d+)/.exec(url);
  return m ? Number(m[1]) : null;
}

/** `remote_turn_ended`: a Remote Control turn's last `remote_turn`, after its transcript row was read. */
export interface RemoteTurnEnded {
  sessionId: string;
  turn: SdkRemoteTurn;
}

/** How many `prompt_id`s per session `rememberPromptId` keeps: a phone prompt pairs within seconds. */
const REMEMBERED_PROMPT_IDS = 32;

/** Remember one `prompt_id` for a session, forgetting its oldest past `REMEMBERED_PROMPT_IDS`. */
function rememberPromptId(map: Map<string, string[]>, sessionId: string, promptId: string): void {
  const ids = (map.get(sessionId) ?? []).filter((id) => id !== promptId);
  ids.push(promptId);
  map.set(sessionId, ids.slice(-REMEMBERED_PROMPT_IDS));
}
