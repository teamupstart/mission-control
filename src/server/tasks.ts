import { ArchiveCaptureStore, retryableCheckoutCapture } from "./archives/capture-store.ts";
import { cleanupOwned } from "./worktrees/cleanup-receipts.ts";
import type { CleanupTargetResult, RecoveryIssue } from "@shared/worktree-automatic-cleanup.ts";
import { cleanupReservedCheckout } from "./worktrees/task-checkout-cleanup.ts";
import { discarded, discardedSlot, refusedDiscard, uncertainDiscard, type DiscardResult } from "./worktrees/case-discard.ts";
import { NativeWorktreeGit } from "./worktrees/git.ts";
import { checkoutRegistration, directoryId, folderIdentity } from "./worktrees/registration.ts";
import { removeTree } from "./util/remove-tree.ts";
import { verifiedMissingCheckout } from "./worktrees/cleanup-cases.ts";
import { absentSlotIdentity } from "./worktrees/marker.ts";
import { CLOSED_WITHOUT_RESUMING, type CloseHibernatedTask } from "@shared/hibernation.ts";
import { isTerminalTask } from "@shared/task-status.ts";
import { liveRun, LiveRunDraining } from "./live-run.ts";
import { type ManagedEpisode, endManagedEpisode, endManagedEpisodeInTransaction, joinEpisodeLauncher, holdManagedShutdown, cancelAbandonedPreparations, activeManagedEpisodes, managedDeparture, episodeForTask, reconcileManagedReceipt, settleAbandonedManagedReceipt, runtimeDeparted, confirmManagedShutdown, managedEpisode, recordProvisionalCompletion, recordEpisodeDelivery } from "./managed-episodes.ts";
import { underTestRunner } from "./util/test-runner.ts";
import { getSdkSession, listSdkSessions, sdkSessionIsLive, setSdkSessionStatus } from "./sdk/store.ts";
import { CheckLeaseStore } from "./workflows/check-lease.ts";
import { checkoutUseBlocker } from "./worktrees/checkout-use.ts";
import {
  noteWorktreeUse, onWorktreeUse, reserveWorktreeCleanup, worktreeCleanupReserved, worktreeUseReservedIn, worktreeUseTouches,
} from "./worktrees/use-reservation.ts";
import { featureEnabled } from "./feature-flags/index.ts";
import { selectPinChangeDependencies } from "./plans/pin-change.ts";
import { run } from "./util/exec.ts";
import {
  getInspectorPr,
  settledStackEpisodesForTask,
  episodeHasOwnPullRequests,
  managedCheckoutHeld,
  resolveWorkEpisodeSiblingPrs,
  stackHoldsTaskCompletion,
  stackOwnershipConflictsForTask,
  stackDecisionPrsForTask,
  unresolvedSiblingPrsForTask,
} from "./db.ts";
import { parsePrUrl } from "./inspector/github.ts";
import { resolveCommitTree } from "./workflows/commit-id.ts";
import { activeWorkflowOwnsSession } from "./foreman/review-followup.ts";
import { v1DeliveredActionOwnsPrompt, workflowEngineOfId, type DeliveredPromptRef } from "./workflow-engines/index.ts";
import { heldBySnoozedPlan, questionsAwaitingOperator } from "@shared/async-input.ts";
import { followedDefaults, taskDefaultWorkflowId } from "@shared/task.ts";
import type { PauseRelease } from "./pause/release.ts";
import { newPlanPolicy, taskPlanStorageLocked, planRevisionRecord, readPlanRevision, reserveTaskPlans, PlanStoreError } from "./plans/store.ts";
import { publicationReceipt, validatePlanInputs, validatePlanInputDependencies, taskPlanInputProblem, taskPlanDiscovery } from "./plans/inputs.ts";
import { localWorkflowProblem, localPlanRecoveryPending } from "./plans/publication.ts";
import type { LocalPlanStoreTarget, LocalPlanValidationStore } from "./workflow-engines/index.ts";
import type { ManagedPlanPolicy, TaskPlanInput } from "@shared/managed-plans.ts";
import { transferForSource, transferForTask, unresolvedSessionTransfers } from "./session-transfers/store.ts";
import {
  canRefreshSourceTask, localSourceContent, sameSourceContent, sourceBlockerOf, sourceBlockers,
  type SourceBlocker, type SourceContent, type SourceKindDefaults,
} from "@shared/task-source-sync.ts";
import { saveSourceSync } from "./task-sources/sync-store.ts";
import { isTaskSourceCloseInFlight } from "./task-sources/delete-close.ts";
import { blockerDependencies } from "./task-sources/relations.ts";
import { inTransaction } from "./db.ts";
import { TaskKillReceipts } from "./task-kill-receipts.ts";
import { isActiveTask } from "@shared/task-status.ts";
import { terminalHomeNames, terminalResourceIds } from "@shared/pane.ts";
import { observeTaskCreated } from "./telemetry/experience.ts";
import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { missionToolsAvailability } from "./mission-tools.ts";
import { AGENT_TYPES, managedEndDisposition } from "@shared/types.ts";
import type {
  AgentType,
  AssignRefusalScope,
  AssignResetConfirm,
  ResetResult,
  Session,
  Task,
  TaskDependency,
  TaskKind,
  TaskPriority,
  TaskSourceItemState,
} from "@shared/types.ts";
import type {
  BulkUpdateTasks,
  EndManagedEpisode,
  PipelineAdoptSuccessor,
  PipelineRetry,
  PromptedCompletionDisposition,
  ReorderTask,
  TaskDependencyInput,
  UpdateTask,
} from "@shared/protocol.ts";
import { sameSourceRef, type TaskSourceRef } from "@shared/task-source.ts";
import {
  pipelineRecoveryOutcomeFor,
  pipelineRunKeyOf,
  type PipelineRecoveryGuard,
  type PipelineRecoveryResultCode,
  type PipelineRun,
  type PipelineRunLink,
} from "@shared/pipeline.ts";
import { isAnnotationOnlyUpdate, TASK_ANNOTATION_FIELDS } from "@shared/protocol.ts";
import {
  callSignReservationRefusal,
  heldPracticeCallSign,
  isVoicePracticeTask,
  VOICE_PRACTICE_IDENTITY_REFUSAL,
} from "@shared/voice-practice.ts";
import { bulkTaskPatch } from "@shared/task-bulk.ts";
import { capabilitiesFor, plainInteractiveDispatch, supportsAdvisor, supportsEffort } from "@shared/harness-capabilities.ts";
import { EDITABLE_INTENT_FLAG_ID, OUTCOME_LEDGER_FLAG_ID, WORK_STREAMS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import {
  getWorkStreamRow,
  movePrunedTaskMembership,
  validateExplicitWorkStreamSelection,
} from "./work-streams/store.ts";
import type { WorkStreamManager } from "./work-streams/manager.ts";
import { recordCompletionOutcome } from "./outcome-ledger/record.ts";
import {
  hibernatedTaskOwningAny,
  hibernatedWorktreeRefusal,
  taskOwnedCheckoutPaths,
} from "./hibernation/worktree-guard.ts";
import { RETRO_NO_CHANGE_OUTCOME } from "./retro-tool.ts";
import { canMessage, canRename, innermostPane, paneToken } from "@shared/pane.ts";
import { foremanConcludedMission } from "@shared/schedules.ts";
import { declaredBlockers, type BacklogBlocker } from "@shared/backlog.ts";
import { dependencyInputOf, dependencyKey, isWorkDependency, type WorkDependency } from "@shared/task-dependency.ts";
import {
  CHAT_DEPENDENCY_REFUSAL,
  CHAT_WORKFLOW_REFUSAL,
  taskHasRepository,
  dispatchHasNoProvisionedResources,
  isGrillFirstTaskKind,
  taskGrillsFirst,
  RESIDENT_TASK_REFUSAL,
  providerOwnsTaskCompletion,
  taskAllowsBacklog,
  taskKindAllowsBacklog,
  taskKindBacklogRefusal,
  taskKindCreator,
  taskKindPersonaRefusal,
  taskRequeueRefusal,
  taskKindHasWorkUnit,
  MAX_TASK_DEPENDENCIES,
} from "@shared/task.ts";
import { isWorkUnitId, launchWorkUnitConflicts, WORK_UNIT_REUSE_REFUSAL } from "@shared/work-unit.ts";
import { mintWorkUnitId, sessionWorkUnitId } from "./work-unit.ts";
import {
  isPersonaLaunchRefusal,
  personaLaunchRefusal,
  resolveTaskPersona,
  type PersonaLookup,
} from "./instructions/persona.ts";
import { completableByMerge, type Registry, type TaskPrMerged } from "./registry.ts";
import type { WritebackEnqueuer } from "./task-sources/writeback.ts";
import {
  Dispatcher,
  type DispatcherDeps as TaskDispatcherDeps,
  deriveTitle,
  reclaimedFrom,
  headBranch,
  headCommit,
  releasedTaskResources,
  slugify,
  teardownWorktree,
  worktreeSlotPath,
  type TaskDispatchOptions,
  type TeardownExtensions,
} from "./dispatcher.ts";
import {
  classifyTaskCheckout,
  orphanedCheckoutEvidence,
  orphanedCheckoutFingerprint,
  orphanedWorktreeReclaimMode,
  worktreeCleanupReportOnly,
  proveOrphanedContent,
  type LocalOnlyFile,
  type OrphanReturnEvidence,
  type RecordedPullRequestLookup,
} from "./worktrees/orphaned-task-checkout.ts";
import type { CheckoutPreservation } from "./archives/manager.ts";
import { exactTaskSlots, taskOwner, taskOwnerKey } from "./worktrees/owners.ts";
import { pathAbsent, WorktreeManager } from "./worktrees/manager.ts";
import { ENV_COPY_OWNERSHIP_QUARANTINE, type TerminalTaskHandoff, type WorktreeSlotRow } from "./worktrees/store.ts";
import { LegacyTreehouseService } from "./worktrees/legacy-treehouse.ts";
import {
  branchReleasedByReset,
  injectPrompt,
  kill,
  nameRulesFor,
  paneAcceptsPrompt,
  rename,
  resetWouldDestroyWork,
  validateSessionName,
  validateSessionNameAgainstTasks,
  type ActionResult,
  type InjectResult,
} from "./actions.ts";
import {
  claimTaskWorkUnitId,
  clearTaskSessionClosure,
  completeTaskWithSessionClosure,
  getTask as getDurableTask,
  getTaskSessionClosure,
  getTaskWorktreeRetention,
  deleteTaskWorktreeRetention,
  taskOwesWorktreeReturn,
  holdTaskWorktreeRetention,
  listTaskSessionClosures,
  openDb,
  pendingTerminalSubmissions,
  recordTaskSessionClosureAttempt,
  settleTaskWithRetentionAdoption,
  applyTaskSettlementInTransaction,
  taskSessionClosureForSession,
  historicalTaskWorkEpisodeBindingsForTask,
  primaryRepoPrForTask,
  reserveRetroFollowup,
  retroFollowupForTask,
  taskReposFor,
  taskWorkEpisodeForTask,
  taskWorkEpisodeForSession,
  upsertTask as dbUpsertTask,
  workEpisodeRepoPrsForTask,
  updatePipelineCommissionRecovery,
  type TaskSessionClosureRow,
  type TaskWorkEpisodeBinding,
} from "./db.ts";
import { completionPolicyForOccurrence } from "./schedules/store.ts";
import { taskHasWorktrees, taskHoldsLaunchResources, taskMergeQuorum, taskRepoRefs, type QuorumVerdict, type TaskRepoRef } from "@shared/task-repos.ts";
import { appendRank, placeBacklogRank, prependRank } from "./backlog-rank.ts";
import {
  isRetentionRetryable,
  taskCheckoutIdentities,
  taskHoldsCleanupResources,
  taskResourceGeneration,
} from "./task-resource-generation.ts";
import { checkoutSetDigest, defaultWorktreeActivityDeps, readFailureClass, taskActivityFingerprint, worktreeActivityFingerprint, type ActivityFingerprint } from "./git/worktree-activity.ts";
import {
  ignoredInventoryUnchanged,
  worktreeRegistrationBlocker,
  worktreeReturnBlocker,
  type IgnoredReturnInventory,
  type ReadReturnActivity,
  type ReturnBlockerOptions,
} from "./git/worktree-return-safety.ts";
import { collectNativeLocalWork, type NativeReturnRetention, holdsOnlyNativeLeases, nativeLeaseAutoReturnEnabled } from "./worktrees/native-lease-return.ts";
import { preserveDisposableIgnored } from "./worktrees/disposable-ignored.ts";
import { inspectWorktreeOccupancy, worktreeOccupancyBlocker } from "./worktrees/occupancy.ts";
import { gitInfo, worktreeRepositoryIdentity } from "./util/git.ts";
import { isTaskStartingBranch, startTaskBranch, taskShortId } from "./git/task-branch.ts";
import {
  grillFirstMissionMcpTools,
  kindMissionMcpRequirement,
  assignmentKindMissionMcpTools,
  missionMcpDescriptor,
  verifyMissionMcpToolsForRunningSession,
} from "./mission-mcp.ts";
import { isPlanTask } from "./plans/prompt.ts";
import { planDispatchBlock, planSkillsForSession } from "./plans/skills.ts";
import { grillAction, grillFirstDispatchBlock, grillFirstForSession } from "./grill-first.ts";
import { repoSetupDispatchBlock, withRepoSetupTaskLock } from "./repo-setup/guards.ts";
import { provisionScoutSubmissionCredential } from "./scouts/submission-auth.ts";
import { discardTerminalReceipt, pruneTerminalReceipts, restoredTerminalInactive } from "./terminal/dispatch-observation.ts";
import { cleanupAgentSubprocessEnv } from "./agent-subprocess-env.ts";
import { SUBMIT_WORKFLOW_EVIDENCE_TOOL } from "./workflows/evidence-tool.ts";
import {
  discardScoutPromptBoundary,
  freezeScoutPromptBoundary,
} from "./scouts/prompt-journal.ts";
import { withTaskKindContract } from "./task-contract.ts";
import {
  CHECKOUT_UNVERIFIED_REASON,
  PANE_UNVERIFIED_REASON,
  deliveredWithoutContext,
  launchUnconfirmed,
  shapeLaunch,
  withTaskContext,
} from "./shaping/launch.ts";
import type { shapeTask } from "./shaping/engine.ts";
import { appleScriptPasteFits, DRIVER_TURN_ONE, PASTE_TURN_ONE, pasteTravelsAsArgument, platformArgMax } from "./turn-one-budget.ts";
import { withStandingInstructions } from "./instructions/compose.ts";
import { TASK_KIND_BEHAVIOR } from "@shared/task.ts";
import { getSkillsDeliveryConfig } from "./skills/config.ts";
import { newLaunchFailure, UNKNOWN_TERMINAL_GUIDANCE, type PendingTerminalLaunch, type TaskLaunchFailure } from "@shared/launch-failure.ts";
import { residentRunForTask } from "./residents/store.ts";
import { resolveTaskAgent } from "./harnesses.ts";
import { dispatchHarnessUnavailable } from "./harness/dispatch-availability.ts";
import { cancelPipelineCommission } from "./pipelines/commissions.ts";
import { PIPELINE_PROVIDERS } from "./pipelines/providers.ts";
import { conductorIntegrationEnabled } from "./pipelines/availability.ts";
import { CONDUCTOR_UNAVAILABLE_DETAIL } from "@shared/conductor-integration.ts";
import {
  PIPELINE_RECOVERY_CONSENT_WITHDRAWN,
  pipelineRepoConsented,
} from "./pipelines/config.ts";
import {
  checkPipelineCommissionReadiness,
  refreshPipelineCommission,
} from "./pipelines/index.ts";
import {
  adoptPipelineSuccessor as adoptValidatedPipelineSuccessor,
  completedPipelineAdoptionMatches,
  pipelineRecoveryGuard,
  preparePipelineRetry,
} from "./pipelines/recovery.ts";

/** Compare recovery identity without depending on object property insertion order. */
function pipelineGuardsMatch(a: PipelineRecoveryGuard, b: PipelineRecoveryGuard): boolean {
  return a.commissionId === b.commissionId &&
    a.activeAttempt === b.activeAttempt &&
    a.engineerRunId === b.engineerRunId &&
    a.providerRevision === b.providerRevision;
}

/**
 * What a SATISFIED quorum records as the task's outcome: every pull request that landed, in
 * repo order, behind the one link every existing consumer of `outcomeUrl` means by it.
 *
 * Shared by both completion paths rather than spelled at each, because they would otherwise
 * be free to disagree about what a finished multi-repo task is called - and one of them runs
 * while the agent is still watching.
 *
 * `outcomeUrl` is the PRIMARY's pull request, falling back to the first that landed only when
 * the primary was not one of the repositories that changed.
 */
function quorumOutcome(
  quorum: QuorumVerdict,
  fallbackUrl: string | null,
): { outcome: string; url: string } | null {
  const primary = quorum.merged.find((entry) => entry.role === "primary");
  const url = primary?.prUrl ?? quorum.merged[0]?.prUrl ?? fallbackUrl;
  if (!url) return null;
  return { outcome: `merged ${quorum.merged.map((entry) => entry.prUrl).join(", ")}`, url };
}
import {
  driverClearFor,
  resetSession,
  type PendingTurnResetBoundary,
} from "./reset.ts";
import { getShippingConfig } from "./shipping/config.ts";
import { StackReadiness, UNSTACKED } from "./stacking/readiness.ts";
import { defaultStackGitHub, type StackGitHub } from "./stacking/github.ts";
import { stackStartEdge, withoutStackStamp } from "@shared/stacking.ts";
import { normalizeSpokenName, RESIDENT_CALL_SIGN_REFUSAL, taskKindTakesCallSign } from "@shared/voice-names.ts";
import { wakeWordNameRefusal } from "@shared/voice-wake-word.ts";
import { requiredWakeWord } from "./voice/config.ts";
import { unref } from "./util/timers.ts";
import { homeAbsenceEstablished, homeAlive, killHome } from "./terminal/home.ts";
import { configuredTerminalDeps } from "./terminals-config.ts";
import type { SdkSupervisor } from "./sdk/supervisor.ts";
import { stopSession } from "./sdk/control.ts";
import { renameDriverSession } from "./sdk/rename.ts";
import { noteTaskDeparture, sessionTraceContext } from "./telemetry/index.ts";
import { summariseTaskTitle } from "./task-title.ts";
import { builtinWorkflowDefaults, getWorkflowPolicy, resolveTaskWorkflowId } from "./workflows/config.ts";
import { canonicalWorktreePath } from "./worktrees/path.ts";
import { isTourDemoTask } from "./achievements/exclusions.ts";
import { noteAchievementSignal } from "./achievements/signals.ts";

export interface CreateTaskInput {
  repoRoot: string;
  /**
   * Secondary repositories to attach, already resolved through `resolveTaskRepoRoot`,
   * deduped, and checked against the primary by the caller - the same contract `repoRoot`
   * has. Omitted by every single-repo caller, which is nearly all of them.
   */
  extraRepoRoots?: string[];
  intent: string;
  title?: string;
  kind: TaskKind;
  /**
   * Which harness files this task. OMITTED means "whatever this kind is configured to run
   * on" (`resolveTaskAgent`), which is what an MCP `create_task` and any other creator with
   * no opinion should get; a caller that names one is making a pin and always wins.
   *
   * Resolved at CREATION rather than at launch, and that asymmetry with `model`/`effort`
   * below is forced by the schema: `tasks.agent` is `TEXT NOT NULL`, so there is no "unset"
   * for a row to carry. See `resolveTaskAgent`.
   */
  agent?: AgentType;
  /** Optional urgency. Omitted means unset, which is not the same as `low`. */
  priority?: TaskPriority | null;
  /** Optional tags, already normalized by the schema that parsed them. */
  labels?: string[];
  /**
   * Whether backlog autopilot may schedule this task. Omitted means enabled; task sources
   * name it when their per-source default parks newly swept work for review.
   */
  enabled?: boolean;
  /** Launch this agent on a specific model; omitted follows the harness default. */
  model?: string;
  /** Launch with a specific reasoning effort; omitted follows the harness default. */
  effort?: import("@shared/types.ts").ThinkingLevel;
  /** Launch with this Library Persona's guidance as standing instructions; omitted is none. */
  personaId?: string;
  /** A call sign the operator can say to address the session by voice; omitted is none. */
  callSign?: string;
  /**
   * Published Workflow identity to arm when the launched session appears. Omitted follows
   * the machine default; null explicitly means none.
   */
  workflowId?: string | null;
  /** Explicit operator work stream membership (`ws_<ULID>`), or `null` for Default. */
  workStreamId?: string | null;
  /**
   * Grill me first. Omitted follows the kind's default (`SkillsConfig.grillFirstKinds`),
   * resolved once in `prepareCreationPolicy`; ignored for a kind that does not offer it.
   */
  grillFirst?: boolean;
  /** Prerequisites selected from current backlog tasks or live sessions. */
  dependencies?: TaskDependencyInput[];
  planInputs?: TaskPlanInput[];
  planStorage?: "repository" | "local" | null;
  /**
   * External items this task waits on, recovered from blocking links by a task source's
   * sweep (`relations.ts`). Each becomes a new `source` dependency edge.
   *
   * A separate field rather than a `source` entry in `dependencies`, and that is the trust
   * boundary: `dependencies` arrives from request bodies, where a `source` input may only
   * KEEP an edge the task already has. No wire schema declares this field, so only daemon
   * code - the sweep's ingest - can originate an external dependency.
   */
  sourceDependencies?: TaskSourceRef[];
  /**
   * Where a task source swept this from. Omitted by every human-facing caller, which is
   * nearly all of them. Provenance only (see `Task.source`) - it is never consulted to
   * decide whether an item has been filed before.
   */
  source?: TaskSourceRef;
  /**
   * The item `source` is a sub-issue of, as the sweep read it. Display only (see
   * `Task.sourceParent`): it never becomes a dependency edge.
   */
  sourceParent?: TaskSourceRef;
  /** Only add to the backlog (no worktree/session) - dispatch it later. */
  backlog: boolean;
}

/**
 * THE rule for a task's Grill me first pin, which creation and every edit ask, so the column
 * holds what its schema says: 0 on every kind that does not offer it. On a kind that does, it
 * is the choice the caller named; otherwise a task that already offered it keeps its pin, and
 * a task arriving at such a kind (a new one, or one switched from a kind without it) takes
 * that kind's default from Settings -> Tasks then.
 */
export function resolveGrillFirstPin(
  kind: TaskKind,
  explicit: boolean | undefined,
  previous?: Pick<Task, "kind" | "grillFirst">,
): boolean {
  if (!isGrillFirstTaskKind(kind)) return false;
  if (explicit !== undefined) return explicit;
  if (isGrillFirstTaskKind(previous?.kind)) return previous?.grillFirst ?? false;
  return getSkillsDeliveryConfig().grillFirstKinds.includes(kind);
}

/** Daemon-resolved creation decisions, never accepted from a request body. */
export interface TaskCreationPolicy {
  planPolicy: ManagedPlanPolicy | null;
  workflowId: string | null;
  /** The task's Grill me first pin; false for a kind that does not offer it. */
  grillFirst: boolean;
}

export interface CreateRetroFollowupInput {
  sourceTask: Task;
  sourceEpisodeId: string;
  sourceSessionId: string;
  title: string;
  intent: string;
  agent: AgentType;
}

export { RETRO_NO_CHANGE_OUTCOME };

export type CompleteRetroNoChangeOutcome =
  | { ok: true; task: Task; sourceTaskId: string; replayed: boolean }
  | { ok: false; status: 404 | 409; error: string };

/**
 * The three provenance values a schedule-created task carries, moved as one.
 *
 * A struct rather than three optional fields on `CreateTaskInput` because they are one
 * fact - which occurrence of which schedule filed this, and for what instant - and two of
 * three populated is not a partially-known task, it is a corrupt one.
 */
export interface TaskScheduleProvenance {
  scheduleId: string;
  scheduleOccurrenceId: string;
  /** The instant the task is FOR, not when it was filed. See `Task.scheduledFor`. */
  scheduledFor: number;
}

/**
 * What an INTERNAL, durable producer supplies that no human caller may: a task id it
 * chose itself, plus schedule provenance only when the scheduler is the producer. Ensemble
 * ownership stays normalized in `ensemble_members`; copying it onto Task would create a
 * second source of truth.
 *
 * The id is the whole mechanism behind retry-safe creation. The scheduler reserves an
 * occurrence and task id in one transaction; the ensemble engine persists a member attempt
 * and task id before creating the Task. Recovery repeats the same call, which returns an
 * existing Task only when its owning inputs still match and otherwise fails closed - see
 * `create`.
 *
 * Deliberately a second argument rather than fields on `CreateTaskInput`: every ordinary
 * caller parses a request body into that type, and an id accepted there would be an id an
 * HTTP client could choose.
 */
export type InternalCreateOptions =
  | {
      id: string;
      schedule: TaskScheduleProvenance;
      resident?: undefined;
      remediation?: undefined;
    }
  | {
      id: string;
      schedule?: undefined;
      resident?: undefined;
      remediation?: undefined;
    }
  | {
      /** The task id the resident run reserved before this task existed. */
      id: string;
      schedule?: undefined;
      /** The run that owns this task. Identity only; the run row stays the source of truth. */
      resident: { runId: string; workspaceDir?: string | null };
      remediation?: undefined;
    }
  | {
      id?: string;
      schedule?: undefined;
      resident?: undefined;
      /** Repo-less workspace directory owned by a system alert remediation chat. */
      remediation: { workspaceDir: string };
    };

/**
 * Where a new task's work unit id comes from. Internal, like `InternalCreateOptions`, and a
 * separate argument for the same reason: no request body can name a work unit. Omitted, the
 * task gets a new one. See `docs/work-units.md`.
 *
 *  - `inherit`: the first task in `from` that exists and whose kind has a work unit. A task that
 *    predates the column is given its id first, and the new task copies it. When no task in
 *    `from` qualifies the new task gets its own: an automatic inheritor never fails for want of
 *    a source. A refusal to inherit is the caller's to make before it creates anything.
 *  - `supplied`: a well-formed id chosen by an internal producer, kept for the later Agent
 *    Platform handoff. A malformed one is a programming error and throws.
 */
export type TaskWorkUnitSource =
  | { inherit: readonly string[] }
  | { supplied: string };

/**
 * How a new task gets its work stream membership at creation (`TaskManager.create`).
 * Every creation path passes a trusted source or leaves it omitted for Default; no raw
 * column write bypasses this resolver.
 */
export type TaskWorkStreamSource =
  | { explicit: string | null }
  | { inherit: readonly string[]; fallbackStreamId?: string | null };

/** Explicit work stream assignment refused (flag off, missing, archived, or resident). */
export class TaskWorkStreamError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409 = 409,
  ) {
    super(message);
    this.name = "TaskWorkStreamError";
  }
}

/** A preallocated id already belongs to a DIFFERENT task. Corruption, never idempotency. */
export class TaskIdCollisionError extends Error {}

export interface Ok {
  ok: boolean;
  error?: string;
}

/** The merge identity needed to close the session after its task finishes. */
type MergedSessionRef = Pick<TaskPrMerged, "taskId" | "sessionId" | "episodeId">;

/**
 * What `reorder` answers with. The status is chosen HERE rather than reverse-engineered
 * from the sentence at the route, because the two refusals read the same to a string match
 * and mean opposite things to a caller: 404 is "that card is gone, stop drawing it" and 409
 * is "that card moved on, re-read and try again".
 */
export type TaskReorderResult =
  | { ok: true; task: Task }
  | { ok: false; status: 404 | 409; error: string };

/** A user-fixable dependency selection conflict, safe to return as HTTP 409. */
export class TaskDependencyError extends Error {}

export class TaskDependencyCycleError extends TaskDependencyError {}

/** The live session a task is bound to, if any - what makes a non-backlog task a target. */
function activeSessionFor(taskId: string, sessions: Session[]): Session | undefined {
  return sessions.find((session) => session.state !== "exited" && session.task?.id === taskId);
}

/**
 * Why a NEW task edge may not point at `target`, or null when it may.
 *
 * A backlogged task, or one bound to a live session whose lifecycle hooks report, since that
 * is what lets the edge follow the work to its merge. Asked only for an edge the dependent
 * does not already carry: an existing edge is kept whatever became of its target.
 */
function newTaskEdgeRefusal(target: Task, activeSession: Session | undefined): string | null {
  if (target.status === "backlog") return null;
  if (!activeSession) return "dependency task is neither backlogged nor active";
  if (!activeSession.hooksSeen) return "dependency task has no observable work lifecycle";
  return null;
}

/** A chat task was sent through a surface without the manual Dispatch capability. */
export class TaskKindBacklogError extends Error {}

/** A call sign kept for the voice practice agents, asked for by a task that is not one. */
/** `update`'s refusal when its `commitIf` no longer holds at the write. */
const COMMIT_PRECONDITION_FAILED = "the task changed while the update was prepared";

export class TaskCallSignReservedError extends Error {}

/**
 * `stale` with the annotation `current` holds now (`TASK_ANNOTATION_FIELDS`), for a write built
 * from a copy read before an await: a priority, label or call sign edit that landed meanwhile is
 * kept rather than written back over. An annotation `current` lacks is absent from the result too,
 * since absent and null both mean none.
 */
export function withCurrentAnnotation(stale: Task, current: Task | undefined): Task {
  if (!current || current === stale) return stale;
  const next: Record<string, unknown> = { ...stale };
  for (const field of TASK_ANNOTATION_FIELDS) {
    if (field in current) next[field] = current[field];
    else delete next[field];
  }
  return next as unknown as Task;
}

/** A launch effort named for a harness that cannot be launched with it. */
export class TaskEffortUnsupportedError extends Error {}
export class TaskHarnessUnavailableError extends Error {}

/** A Persona the task cannot launch with: missing, archived, or on a kind that cannot carry one. */
export class TaskPersonaError extends Error {}

/**
 * Capability held only by the localhost manual Dispatch route. Requiring the exact symbol
 * keeps generic and durable task producers from constructing an immediate chat by accident.
 */
export const MANUAL_DISPATCH_TASK_CREATE = Symbol("manual-dispatch-task-create");

/**
 * Capability held only by `ResidentManager.launch`. A resident task is created with the id its
 * run reserved, and only after that reservation exists, so no other creator - the Dispatch
 * route included - can file one.
 */
export const RESIDENT_LAUNCH_TASK_CREATE = Symbol("resident-launch-task-create");

/**
 * Capability held only by `TaskManager.createRemediationChat` (and system alert remediation).
 * Allows launching an immediate repo-less `chat` task with `workspaceKind: "remediation-workspace"`.
 */
export const SYSTEM_REMEDIATION_TASK_CREATE = Symbol("system-remediation-task-create");

export class TaskStatusConflictError extends Error {}

export const INTERRUPTED_BEFORE_PROVISION_ERROR =
  "Dispatch was interrupted before a worktree or agent was created. It is back in the backlog and safe to launch again.";

export const INTERRUPTED_CHAT_BEFORE_PROVISION_ERROR =
  "Chat dispatch was interrupted before a worktree or agent was created. Launch a new chat from Dispatch.";

export const INTERRUPTED_RESIDENT_BEFORE_PROVISION_ERROR =
  "Resident launch was interrupted before a worktree or agent was created. Launch the resident again from its profile.";

/**
 * One authorized automatic cleanup, as the retention service presents it.
 *
 * The claim facts are passed in rather than read here on purpose: the ledger is retention's
 * to own, and `TaskManager` must not learn to read or write it. What it receives is "here is
 * a generation and a fingerprint somebody durably claimed, and here is how to re-measure the
 * second one" - and everything it decides, it decides by re-measuring.
 */
export interface AutomaticReclaimRequest {
  taskId: string;
  /** The resource generation the ledger claim was taken against. */
  generation: string;
  /** The aggregate Git-visible fingerprint that claim was taken against. */
  fingerprint: string;
  /**
   * Phase 1's aggregate activity probe, injected.
   *
   * Injected rather than imported so this file gains no second opinion about what counts as
   * Git-visible activity, and so a test can drive both guards without a real checkout.
   */
  probe: (task: Task) => Promise<ActivityFingerprint>;
  /**
   * "Has the caller given up on this?" - checked once, when the job reaches the front of the
   * repository queue.
   *
   * Cleanup is serialized per physical repository, so a due fleet in one repository is a
   * queue of teardowns, and the daemon awaits the retention pass during shutdown so a probe
   * cannot outlive the allocator. Without this, quitting during a large sweep would wait for
   * every queued teardown to run. A job that has not STARTED is abandoned cleanly instead -
   * its claim goes back untouched and the deadline it was working toward is still there on
   * the next boot. A job already past this point is not interrupted: it is mid-teardown, and
   * the safe place to stop is after it finishes accounting for what it released.
   */
  abandoned?: () => boolean;
  /** Re-read the durable claim after asynchronous checks and before each provider action. */
  claimIsCurrent?: () => boolean;
  /**
   * The claim was taken before the retention window ended, for a task whose native pool slots
   * were proved clean and published. Such an attempt never discards or archives local work: a
   * refusal simply leaves the task waiting for the window, which is why it is never penalised.
   */
  early?: boolean;
}

/**
 * What an automatic attempt actually did. Every branch is a durable transition for the caller.
 *
 * The distinction that matters most is between `activity-changed` and everything else that
 * stops a teardown: fresh work means the tree earns a whole new 30-day window, while an
 * external replacement means the old window applies to nothing and observation starts over,
 * and a refusal means the tree is still due and should be retried without either.
 */
export type AutomaticReclaimOutcome =
  /** Every worktree released. The task update has already gone out. */
  | { kind: "reclaimed" }
  /** A fresh probe disagreed with the claim: somebody worked in that checkout. */
  | { kind: "activity-changed" }
  /** The task, its attempt, or its recorded resources were replaced by something else. */
  | { kind: "ownership-changed"; detail: string }
  /** A required validation could not be trusted. Never treated as inactivity. */
  | { kind: "validation-unknown"; detail: string }
  /** A scout report could not be published, so its tree must not be removed yet. */
  | { kind: "archive-refused"; detail: string }
  /** Quiescence or provider teardown refused. Whatever came back is already released. */
  | { kind: "failed"; detail: string };

export interface TaskManagerStartupDeps {
  /**
   * The BACKGROUND teardown seam, injectable so cleanup ordering can be exercised without real
   * providers.
   *
   * Covers background startup, retention and lifecycle return, not the manual paths. An
   * operator's Clean up, Cancel, Remove and Reschedule keep calling `teardownWorktree`
   * directly at `foreground` priority, because there is nothing about them a test needs to
   * stand in for and every one of them is somebody watching.
   */
  teardown?: typeof teardownWorktree;
  occupancy?: typeof inspectWorktreeOccupancy;
  processSnapshot?: typeof import("./discovery/processes.ts").listProcessesSnapshot;
  processLaunchOrigins?: typeof import("./discovery/process-origins.ts").processLaunchOrigins;
  returnBlocker?: typeof worktreeReturnBlocker;
  registrationBlocker?: typeof worktreeRegistrationBlocker;
  /** Orphaned-checkout evidence, injectable so a test can drive the decision without Git. */
  orphanEvidence?: typeof orphanedCheckoutEvidence;
  /** The recorded pull request lookup, injectable so a test needs no episode binding. */
  orphanPullRequest?: (task: Task, ref: TaskRepoRef) => RecordedPullRequestLookup;
  /** Positive terminal-home absence, injectable so a test needs no terminal backend. */
  homeAbsent?: (task: Task) => Promise<boolean>;
  /**
   * The Mission-tools probe an edit awaits after reading its base row. Injectable so a test can
   * hold an edit at exactly that point and land another write underneath it.
   */
  missionTools?: typeof missionToolsAvailability;
}

interface TaskCleanupJob {
  /**
   * The job's typed identity: `task:<id>` for a task's cleanup, `episode:<id>:<repo>` for a
   * managed end obligation's guarded return. One key is queued or running at a time.
   */
  key: `task:${string}` | `episode:${string}`;
  repoKeys: readonly string[];
  run: () => Promise<void>;
}

/**
 * Starts at most one background cleanup touching a given repository.
 *
 * Bounding work per repository is what keeps restart recovery - and now automatic retention
 * cleanup, which can come due for a hundred tasks in the same repository on the same morning -
 * from issuing a same-repository convoy all at once. Jobs touching disjoint repositories still
 * progress together, so a fleet spread over several repositories is not serialized into one
 * queue by accident.
 *
 * This is deliberately NOT a priority queue and does not know about foreground work. The
 * native allocator already gives `WorktreeManager.release("foreground")` precedence over
 * background releases, and duplicating that ordering here would be a second scheduler with a
 * second opinion. What this owns is narrower and is the thing the allocator cannot see: two
 * cleanups reaching into the same physical repository's `.git` at once.
 *
 * Shared by startup reconciliation and retention rather than copied, because the KEY SPACE is
 * the contract - both must canonicalize repository roots the same way, or two jobs on the same
 * repository spelled differently would run together and the bound would silently not exist.
 */
class TaskCleanupQueue {
  private pending: TaskCleanupJob[] = [];
  private activeRepoKeys = new Set<string>();
  /** In-flight and queued jobs by key, so the same task or obligation cannot be enqueued twice. */
  private readonly enqueued = new Set<string>();
  private readonly idleWaiters: (() => void)[] = [];

  async settled(): Promise<void> {
    if (this.size === 0) return;
    await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }

  /**
   * Queue a job, or refuse when this task already has one.
   *
   * The refusal matters for retention: a pass that comes round again while a task's cleanup
   * is still waiting behind a busy repository must not stack a second attempt behind the
   * first. Returns false so the caller can leave its ledger claim alone rather than treating
   * the queue as an acceptance.
   */
  enqueue(job: TaskCleanupJob): boolean {
    if (this.enqueued.has(job.key)) return false;
    this.enqueued.add(job.key);
    this.pending.push(job);
    this.drain();
    return true;
  }

  /** How many jobs are queued or running. Retention bounds its own fan-in against this. */
  get size(): number {
    return this.enqueued.size;
  }

  private drain(): void {
    for (let index = 0; index < this.pending.length;) {
      const job = this.pending[index]!;
      if (job.repoKeys.some((key) => this.activeRepoKeys.has(key))) {
        index += 1;
        continue;
      }
      this.pending.splice(index, 1);
      for (const key of job.repoKeys) this.activeRepoKeys.add(key);
      void job.run()
        .catch((error: unknown) => {
          console.error(
            `[tasks] background cleanup failed for ${job.key}:`,
            error,
          );
        })
        .finally(() => {
          for (const key of job.repoKeys) this.activeRepoKeys.delete(key);
          this.enqueued.delete(job.key);
          this.drain();
          if (this.size === 0) for (const resolve of this.idleWaiters.splice(0)) resolve();
        });
    }
  }
}

/** Every repository whose cleanup one task can reach, in the queue's canonical key space. */
function taskCleanupRepoKeys(task: Task): string[] {
  if (!taskHasRepository(task)) return [];
  return [...new Set(
    [task.repoRoot, ...task.extraRepos.map((entry) => entry.repoRoot)].map(canonicalWorktreePath),
  )];
}

function pendingTerminalLaunch(task: Task | undefined): PendingTerminalLaunch | undefined {
  if (task?.status === "failed" && !task.sessionId && !task.homeName && task.launchFailure?.sessionKept) {
    return task.launchFailure.pendingTerminal;
  }
}

function needsStartupReconcile(task: Task): boolean {
  if (task.closedHibernation) return false;
  return (
    task.status === "dispatching" ||
    // `taskHasWorktrees` rather than the primary path alone. A multi-repo teardown clears each
    // repository's path as that tree is actually released, so a run that released the primary
    // and then failed on an attached repository leaves a terminal task whose primary is null
    // and whose attached checkout is still on disk - and reading the primary alone meant
    // nothing reconciled that survivor on restart at all. Home ownership stays a separate
    // disjunct: a task holding only a dead terminal home has no checkout to observe.
    (taskHoldsCleanupResources(task) &&
      (task.status === "running" ||
        task.status === "failed" ||
        task.status === "done" ||
        task.status === "cancelled"))
  );
}

/**
 * A scout whose durable archive is not ready, refusing its own completion.
 *
 * Carries every problem rather than one sentence, because the caller is usually an agent or
 * an operator about to fix them: four bad supporting paths should cost one round trip, not
 * four. Distinct from `TaskStatusConflictError` so a route can answer with the list.
 */
export class ScoutArchiveNotReadyError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join("; "));
  }
}

/** One completion request, as the owner's serialized path takes it. */
interface CompletionInput {
  closedHibernation?: Task["closedHibernation"];
  outcome: string;
  outcomeUrl?: string;
  satisfyDependents: boolean;
  requireStopped: boolean;
  /** A human has accepted the archive problems returned by a prior completion attempt. */
  confirmIncompleteScout: boolean;
  /**
   * The session whose idleness this completion was INFERRED from, or null for a stated one.
   *
   * Present only for `settleIfEpisodeFinished`, and it is what makes that conclusion
   * reversible: `reopenIfWorkResumed` undoes a completion this class inferred and never one a
   * human recorded. Threaded through the completion rather than set by the caller afterwards
   * so it lands in the same tick as the write it describes.
   */
  inferredFrom: string | null;
  /**
   * The session this completion also finishes with, or null when it finishes with nobody.
   *
   * Used for a concluded recurring mission or a replaced resident. Threaded through the completion
   * rather than recorded by the caller afterwards because the two writes must be ONE: a
   * daemon that died between a durable `done` task and the closure it owes leaves a live
   * agent nothing will ever revisit. See `completeTaskWithSessionClosure`.
   */
  closeSessionId?: string | null;
  /** Called after the closure commits and before synchronous task listeners can run. */
  onClosureCommitted?: (sessionId: string) => void;
  /**
   * A stated completion: the operator (or a caller acting for them) concluded this task, so
   * any same-session stacked pull request still open is resolved by that decision rather than
   * left holding the task's dependents. Never set by a merge-driven completion.
   */
  resolvesStackedPrs?: boolean;
  /**
   * Durable state that must commit with this completion or not at all. `finishCompletion` runs
   * `persist` inside the same transaction as the task's status write, after every check, so a
   * throw or a failed write rolls back both and leaves the task untouched; `publish` runs only
   * after the commit. Merge-driven completion closes the session's outstanding request_input
   * questions this way: a scout whose archive check refuses never reaches it, and a failed
   * status write cannot leave questions closed behind a task that is still running.
   */
  joinCompletion?: { persist: () => void; publish: () => void };
  /** Auto-settlement must revalidate publication after archive I/O and state at the write. */
  finishGuard?: { verify: () => Promise<boolean>; current: () => boolean };
}

/**
 * Compose the outcome ledger's completion write into a completion's join: it persists after the
 * join's own state, inside the same transaction. The ledger write keeps its own SAVEPOINT, so it
 * never fails the completion, and it leaves nothing to publish.
 */
function withOutcomeLedger(
  join: CompletionInput["joinCompletion"],
  updated: Task,
  previous: Task,
): NonNullable<CompletionInput["joinCompletion"]> {
  return {
    persist: () => {
      join?.persist();
      recordCompletionOutcome(updated, previous);
    },
    publish: () => join?.publish(),
  };
}

/**
 * How long a mission run's recorded outcome may be, counted in CODE POINTS.
 *
 * The verifier's summary is prose from a model, and `Task.outcome` is rendered on a board
 * card, a rail row and the mission's own run history. Bounded here rather than trusted,
 * for the reason every other bound in this file exists.
 */
const MISSION_RUN_OUTCOME_MAX = 200;

/**
 * The sentence a Foreman-concluded mission run leaves on its task.
 *
 * It names the concluder, because a reader looking at a `done` row weeks later needs to know
 * this was an inference from Foreman's verdict rather than something a person typed - and
 * carries Foreman's own summary, because "why is this done when nothing shipped?" is the
 * first question that row provokes.
 *
 * The cut is made on CODE POINTS, not on `String.prototype.slice`'s UTF-16 code units. The
 * summary is model-authored prose and routinely carries emoji, so a code-unit cut can land
 * between the halves of a surrogate pair and persist a lone surrogate - which renders as a
 * replacement glyph on the board card, the rail row and the run history, for ever, because
 * this string is written once at completion and never revised.
 *
 * Code points rather than grapheme clusters, deliberately. A ZWJ sequence or a combining
 * mark can still be split here, and that is a cosmetic loss; splitting a surrogate pair
 * produces a string that is not valid text at all, which is the defect being fixed.
 */
function missionRunOutcome(decision: PromptedCompletionDisposition): string {
  const why = decision.summary.trim();
  const line = why
    ? `Foreman concluded this recurring mission run: ${why}`
    : "Foreman concluded this recurring mission run";
  const points = [...line];
  return points.length > MISSION_RUN_OUTCOME_MAX
    ? `${points.slice(0, MISSION_RUN_OUTCOME_MAX - 1).join("")}\u2026`
    : line;
}

/** The task facts a scout completion must not cross while its archive gate awaits. */
interface ScoutCompletionSnapshot {
  status: Task["status"];
  sessionId: string | null;
  episodeId: string | null;
  cleanupResources: string;
}

/**
 * What `TaskManager` needs from the archive owner, and nothing else.
 *
 * A narrow port rather than the class, for two reasons. The archive manager is injected into
 * this class so completion can wait on it, so it cannot in turn depend on this class; and the
 * many focused tests that construct a bare `TaskManager` keep compiling and keep behaving
 * exactly as they did, because an absent gate means "nothing here is archived".
 *
 * The two methods are asymmetric on purpose, and the asymmetry is an approved product
 * decision rather than an accident of growth. Cleanup settles for EVERY archived kind, so a
 * plan's directories and a scout's report both leave through `settleBeforeCleanup`. Completion
 * waits only for a scout: `scoutGateFor` hands this over for a `scout` task and nothing else,
 * so a plan finishes on Foreman's ordinary boundary exactly as a ship task does.
 */
export interface TaskArchiveGate {
  withCompletion?<T>(taskId: string, complete: () => Promise<T>): Promise<T>;
  /** Drain accepted reports and refuse new ones until the checkout decision commits. */
  withCleanup?<T>(taskId: string, cleanup: () => Promise<T>): Promise<T>;
  /** Resolve once the task's verified COMPLETE bundle exists, or say what is wrong. */
  ensureReady(taskId: string): Promise<{ ok: true } | { ok: false; problems: string[] }>;
  /** Publish whatever this task produced before its checkout is destroyed. */
  settleBeforeCleanup(taskId: string): Promise<{ ok: true } | { ok: false; error: string }>;
  /**
   * Archive an orphaned checkout's local-only files, or replay the verification of the bundle
   * that already holds them. Absent means no orphan with local-only files can be removed.
   */
  preserveCheckoutFiles?(input: CheckoutPreservation): Promise<{ ok: true } | { ok: false; error: string }>;
  retryCheckoutCapture?(operationKey: string, taskId: string, path: string): Promise<boolean>;
  /**
   * Run an orphaned checkout's removal while the archive of its local-only files is held
   * present and re-verified, so an archive delete cannot land between the check and the delete.
   */
  withCheckoutFilesHeld?<T>(input: CheckoutPreservation, removal: (key?: string) => Promise<T>): Promise<T>;
}

/**
 * Why the disabled toggle refuses by DEFAULT rather than trusting callers to identify
 * themselves, spelled out once for both options objects below.
 *
 * The first design had the autopilot declare itself and be refused on that basis. It
 * cannot work: the Foreman worker is a separate process started by hand
 * (`npm run foreman`), so it can outlive a daemon restart, and a worker that predates
 * this field sends nothing - which an "are you the autopilot?" flag reads as a human
 * override. That stale worker also has no `readyBacklog` filter of its own, so it would
 * cheerfully launch a task somebody had just parked.
 *
 * Inverting it removes the question. Nothing has to be identified: a request that does
 * not CLAIM an override does not get one, so the stale worker is refused by
 * construction. The dashboard ships in the same bundle as the daemon and can never be
 * skewed against it, so it can always claim the override behind the operator's own
 * "launch anyway" button - which is the one path that must keep working.
 */
const DISABLED_REFUSAL =
  "task is disabled - Foreman will not schedule it (launch it yourself to override)";
const RETAINED_LAUNCH_RESOURCES_REFUSAL = "reclaim the retained terminal or worktrees before starting this task";

/**
 * Give a resolved edge the operator's stack/after-merge choice. An absent `mode` means
 * inherit the Shipping default, so it is removed rather than stored. Changing the mode drops
 * the readiness stamp: a stamp records a decision made under the old mode, and the daemon
 * re-derives it on its next pass.
 */
function withEdgeMode<T extends WorkDependency>(
  edge: T,
  mode: "merge" | "stack" | undefined,
): T {
  if ((edge.mode ?? undefined) === mode) return edge;
  const { mode: _previous, ...rest } = withoutStackStamp(edge);
  return { ...rest, ...(mode ? { mode } : {}) } as T;
}

/** True when this call must be refused because the task is parked and nobody claimed an override. */
function refusedAsDisabled(task: Task, overrideDisabled: boolean | undefined): boolean {
  // Scoped to `backlog`: `enabled` gates SCHEDULING, and the retry path for a cleanly
  // failed task is not scheduling - that task already ran.
  return task.status === "backlog" && !task.enabled && overrideDisabled !== true;
}

/**
 * What a caller asks of ONE launch: the launch options the Dispatcher acts on
 * (`TaskDispatchOptions` - pinned base, required Mission MCP tools, the launch-time default
 * model Foreman may supply for an otherwise-unpinned backlog task) plus the one thing that
 * is a TaskManager decision rather than a launch property.
 *
 * The split is the point. `overrideDisabled` is an authorization the caller is claiming
 * about this request; everything else describes the agent that is about to start, and is
 * forwarded verbatim. Nothing here is persisted - see `TaskDispatchOptions`.
 */
export interface DispatchOptions extends TaskDispatchOptions {
  /** The caller is deliberately starting a parked task. See `DISABLED_REFUSAL`. */
  overrideDisabled?: boolean;
  /**
   * The caller is a person (or a launch a person started) launching while the operator's
   * launch hold stands - Pause all with launches held, or a priority session. A separate claim
   * from `overrideDisabled` because the two holds are separate decisions: starting a parked
   * task is not consent to launch during a pause, nor the other way round. Absent means held,
   * by `DISABLED_REFUSAL`'s inversion, so a Foreman worker older than this field is held too.
   */
  overridePauseHold?: boolean;
}

/** The seams and the one decision `TaskManager.assign` takes from its caller. */
export interface AssignOptions {
  /** The caller is deliberately handing over a parked task. See `DISABLED_REFUSAL`. */
  overrideDisabled?: boolean;
  /** The caller is handing work over during the operator's launch hold. See `DispatchOptions`. */
  overridePauseHold?: boolean;
  /**
   * The caller has accepted what the handover reset discards beyond git state. False -
   * the default, and what an omitted flag gets - means a reset with anything to lose is
   * refused with the breakdown attached instead of run.
   */
  confirmReset?: boolean;
  /** Deliver the task's intent to the agent. The one call that types. */
  inject?: typeof injectPrompt;
  /**
   * Task shaping's engine, for a test that stands in a run. Production takes `shapeTask`, and
   * calls it only while the `task-shaping` flag is on.
   */
  shapeTask?: typeof shapeTask;
  /** Ask whether the pane could take a prompt, before anything is done to the agent. */
  paneReady?: (session: Session) => Promise<ActionResult>;
  /** Hand the agent's checkout back in the shape a fresh one starts in. */
  reset?: (session: Session) => Promise<ResetResult>;
  /** Rename the agent's terminal after the task it just took. Cosmetic, never fatal. */
  rename?: (session: Session, name: string) => Promise<ActionResult>;
  /**
   * Whether Mission Control's MCP bundle can be launched on this machine.
   *
   * A seam only so a test can drive the scout capability refusal without deleting `dist/`.
   * It answers a machine-level question - is the bundle on disk - which is the honest one for
   * an assignment: the target session's own launch allowlist was fixed before we arrived.
   */
  missionMcpDescriptor?: typeof missionMcpDescriptor;
  /**
   * Whether the bundle THIS SESSION is running publishes the scout submission tool.
   *
   * The companion to the seam above, and the reason it is a second one: "the bundle is on
   * disk" and "the bundle serves `submit_scout_artifacts`" were the same question right up
   * until a stale `dist/` made them different ones. Session-scoped rather than the plain
   * disk check a dispatch uses, because an assignment targets an agent that is already
   * running against a bundle it loaded earlier.
   */
  verifyMissionMcpToolsForRunningSession?: typeof verifyMissionMcpToolsForRunningSession;
  /** Publish the checkout-scoped bearer before a scout's prompt is delivered. */
  provisionScoutCredential?: typeof provisionScoutSubmissionCredential;
  /**
   * Which planning-skill invocations THIS SESSION could be told to run.
   *
   * A seam only so a test can drive the plan refusal, and the watermark-aware resolver by
   * construction: an assignment types into a conversation that already exists, and one that
   * has not acknowledged the current skills generation is still holding the previous set.
   */
  requirePlanSkills?: typeof planSkillsForSession;
}

/** Evidence that the daemon resolved before a Pipeline task may change its durable run. */
export type PipelineRunAdoptionProof =
  | { kind: "managed"; session: Session }
  | { kind: "managed-launch"; sessionId: string }
  | { kind: "terminal"; session: Session };

export type PipelineRunAdoptionResult =
  | { ok: true; task: Task; replayed: boolean }
  | { ok: false; status: 403 | 404 | 409; error: string };

export type PipelineWorkspaceReportResult =
  | { ok: true; task: Task; replayed: boolean }
  | { ok: false; status: 404 | 409; error: string };

/**
 * How long after a concluded recurring mission run's recorded completion its agent session is
 * guaranteed to be out of the active-session registry.
 *
 * Four minutes, and it is a GUARANTEE rather than an aspiration: the session is out of the
 * registry by then whether or not its backend cooperated, because
 * `MISSION_SESSION_CLOSURE_ESCALATE_MS` retires one that will not go. Wide enough to cover a
 * driver that takes its time going down plus the registry's own exit linger, and far short of
 * the hourly cadence these missions run on - a session that outlived the next occurrence is the
 * failure this whole path exists to prevent.
 */
export const MISSION_SESSION_CLOSURE_DEADLINE_MS = 240_000;

/**
 * How often an unconfirmed closure is re-attempted.
 *
 * Fixed rather than backing off, unlike the retention ledger's hourly doubling, because the
 * deadline is four minutes rather than a month and every pass is cheap: a stop against a
 * driver that is already going down, or one keystroke into a pane. The common case does not
 * wait for it at all - `session_remove` kicks the sweep the moment the registry evicts the
 * session it just stopped.
 */
export const MISSION_SESSION_CLOSURE_RETRY_MS = 10_000;

/**
 * When asking stops being enough and the session is retired instead.
 *
 * Three minutes, deliberately INSIDE the four-minute guarantee rather than at it. Retirement
 * goes through `Registry.beginEviction`, which lingers the card before removing it, so an
 * escalation that fired exactly on the deadline would remove the session just after the moment
 * it had promised to be gone. The gap leaves room for the eviction linger and a retry tick, and
 * still gives a slow-but-honest driver eighteen attempts to go by itself first.
 */
export const MISSION_SESSION_CLOSURE_ESCALATE_MS = 180_000;

/**
 * How long ONE stop attempt may take before the sweep stops waiting on its answer.
 *
 * The guarantee is only a guarantee if nothing can hold the sweep open. `stopSession` awaits
 * the driver all the way down - `SdkSupervisor.stop` waits on the pump, deliberately, so a
 * caller handing the conversation to a terminal knows the file is written - and a driver that
 * wedges never answers at all. Without a bound the pass stays in flight for ever, every later
 * pass returns early on `sweepingClosures`, and the escalation that exists precisely for an
 * agent that will not go is the thing that never runs. The session then outlives the four
 * minutes while the daemon believes it is mid-close.
 *
 * Twenty seconds: long enough that an ordinary stop, even a slow one draining a real driver,
 * answers well inside it; short enough that several attempts and the retirement all fit before
 * the deadline. Worst case is a pass starting a moment before the escalation instant - it
 * gives up at 200s, retires, and the registry's own linger removes the session by ~208s.
 *
 * The abandoned attempt is not cancelled, because nothing here can cancel it. It is simply no
 * longer waited on, and its eventual rejection is absorbed rather than left unhandled.
 */
export const MISSION_SESSION_CLOSURE_STOP_TIMEOUT_MS = 20_000;

/** The bounded sentence a refused stop contributes to the operator-visible summary. */
function closureRefusal(result: ActionResult): string {
  return result.error ?? "the agent could not be stopped";
}

/** A rolled-over episode can settle only if its current checkout still matches the merge. */
export async function mergedPublicationCoversCheckout(session: Session, url: string, exec = run): Promise<boolean> {
  const parsed = parsePrUrl(url);
  const pr = parsed ? getInspectorPr(parsed.key) : null;
  const merged = pr?.observedState === "MERGED" || pr?.mergedAt != null;
  // A detached checkout, or one still on its task's starting branch, can have published under
  // another name. The tree is the proof there; a branch the agent chose must also match.
  const ownBranch = session.gitBranch !== null && !(session.task && isTaskStartingBranch(session.gitBranch, session.task.id));
  if (!session.cwd || !pr?.repoRoot || !merged || !pr.observedHeadSha
    || (ownBranch && pr.headRefName !== session.gitBranch)) return false;
  const git = (root: string, args: string[]) => exec("git", ["-C", root, ...args]);
  const [localRepo, adoptedRepo, status, headTree, mergedTree, branch] = await Promise.all([
    git(session.cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    git(pr.repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    git(session.cwd, ["status", "--porcelain", "--untracked-files=normal"]),
    git(session.cwd, ["rev-parse", "HEAD^{tree}"]),
    resolveCommitTree(session.cwd, pr.observedHeadSha),
    git(session.cwd, ["branch", "--show-current"]),
  ]);
  const matches = localRepo.code === 0 && adoptedRepo.code === 0
    && realpathSync(localRepo.stdout.trim()) === realpathSync(adoptedRepo.stdout.trim())
    && branch.code === 0 && branch.stdout.trim() === (session.gitBranch ?? "")
    && status.code === 0 && !status.stdout.trim()
    && headTree.code === 0 && headTree.stdout.trim() === mergedTree;
  if (!matches) return false;
  // Tree resolution may take time. Recheck after it, including files hidden by user config.
  const freshStatus = await git(session.cwd, ["status", "--porcelain", "--untracked-files=normal"]);
  const freshTree = await git(session.cwd, ["rev-parse", "HEAD^{tree}"]);
  return freshStatus.code === 0 && !freshStatus.stdout.trim()
    && freshTree.code === 0 && freshTree.stdout.trim() === mergedTree;
}

/** See `TaskManager.useMergeQuestions`. */
export interface MergeQuestions {
  /** The closure split for the completion's transaction; see `ReviewManager.mergeClosure`. */
  closure(sessionId: string): { persist: () => void; publish: () => void };
  blockedInCall(sessionId: string): boolean;
}

export interface CloseMergedSessionDeps {
  resetWouldDestroyWork: typeof resetWouldDestroyWork;
  mergedPublicationCoversCheckout?: typeof mergedPublicationCoversCheckout;
  workflowDeliveredCurrentPrompt: (runId: string, sessionId: string, episodeId: string, promptedAt: number, promptRevision: number | null) => boolean;
  kill: typeof kill;
}

function defaultCloseMergedSessionDeps(): CloseMergedSessionDeps {
  return {
    mergedPublicationCoversCheckout,
    workflowDeliveredCurrentPrompt: (runId, sessionId, episodeId, promptedAt, promptRevision) =>
      v1DeliveredActionOwnsPrompt({ runId, sessionId, episodeId, promptedAt, promptRevision }),
    resetWouldDestroyWork,
    kill,
  };
}

/**
 * An assign's answer. A refusal says whose fault it is, and - when the caller only has
 * to say yes - exactly what saying yes would spend.
 */
export interface AssignOutcome extends Ok {
  scope?: AssignRefusalScope;
  resetConfirm?: AssignResetConfirm;
}

export type DispatchOutcome =
  | { ok: true; task: Task }
  /**
   * `launchHeld`: refused only because the operator's launch hold stands (Pause all with
   * launches held, or a priority session). A caller that launches on its own waits that out
   * rather than treating it as a failure, and it reads that from here, never by asking the
   * hold again later, when it may already have lifted.
   * `draining`: the daemon's admission window expired before dispatch.
   */
  | { ok: false; error: string; task?: Task; launchHeld?: true; draining?: true };

export type PipelineRecoveryOutcome =
  | { ok: true; task: Task }
  | {
      ok: false;
      code: PipelineRecoveryResultCode;
      error: string;
      task?: Task;
      outcomeUnknown?: boolean;
    };

function pipelineRecoveryConsentFailure(task: Task): PipelineRecoveryOutcome {
  return {
    ok: false,
    code: "task_conflict",
    error: PIPELINE_RECOVERY_CONSENT_WITHDRAWN,
    task,
  };
}

/** Whether the handover would take anything the caller has not already agreed to. */
function needsResetConfirm(c: AssignResetConfirm): boolean {
  // `clearsContext` is deliberately NOT a trigger, though it IS reported. Every agent
  // that can be assigned at all has a pane, so treating the `/clear` as something to ask
  // about would put a dialog in front of every drop - including onto a pooled worktree
  // sitting detached with nothing in it, which is the case that must stay one gesture.
  return c.queuedItems > 0 || c.branch != null;
}

/** The loss in one sentence, for the refusal a caller may show as-is. */
function describeResetLoss(c: AssignResetConfirm): string {
  const parts: string[] = [];
  if (c.queuedItems > 0) parts.push(`${c.queuedItems} queued work item(s)`);
  if (c.branch) parts.push(`the branch ${c.branch}`);
  if (c.clearsContext) parts.push("the agent's context");
  return parts.join(", ");
}

/** What the task manager needs of the daemon's `PauseManager`. */
export interface TaskPause extends PauseRelease {
  /** Why automatic launches are held right now, or null. */
  launchHoldReason(): string | null;
}

/**
 * Owns the task lifecycle: create/queue, kick off dispatch, cancel (tearing down
 * the live session + terminal home + optional worktree), complete with an outcome, and
 * remove from the list. The registry is the single store; this class is the
 * policy layer routes call into - the task analog of ReviewManager.
 */
/**
 * Automatic worktree cleanup's holding area, as retention's removals use it: a registered
 * disposable checkout moves with Git, an orphaned one Git no longer knows as a plain folder.
 */
export interface CheckoutHolding {
  enabled: () => boolean;
  /** `beforeMove` is the caller's last proof, run at the move itself; a reason refuses it. */
  hold: (path: string, repoRoot: string, beforeMove: () => Promise<string | null>) => Promise<void>;
  /** `beforeMove` is the remover's own last checks, run at the move itself. */
  holdFolder: (source: string, originalPath: string, beforeMove?: () => Promise<string | null>) => Promise<void>;
}

export class TaskManager {
  /** Why automatic launches are held right now, or null; nothing without a `PauseManager`. */
  private launchHold(): string | null {
    return this.pause?.launchHoldReason() ?? null;
  }

  private dispatcher: Dispatcher;
  private readonly teardownWorktree: typeof teardownWorktree = (
    task, legacy = this.legacyWorktrees, priority, manager = this.worktrees, beforeReturn, extensions,
  ) => teardownWorktree(task, legacy, priority, manager, beforeReturn, extensions);
  private readonly worktrees: WorktreeManager;
  private readonly legacyWorktrees: LegacyTreehouseService;
  /**
   * In-flight titling runs, by task id.
   *
   * A backlogged untitled task is on the board - and dispatchable - the instant `create`
   * returns, while its title is still being decided. Dispatching in that window would cut
   * the branch and terminal home name from the heuristic title and then rename only the card,
   * which is the exact mismatch the awaited-titling ordering exists to prevent. `dispatch`
   * awaits this first, so an early click waits a beat and gets the model's title instead.
   * Held here rather than checked at the route so the invariant holds on every path.
   */
  private titling = new Map<string, Promise<void>>();
  private assigningTasks = new Set<string>();
  private assigningSessions = new Set<string>();
  private reschedulingTasks = new Set<string>();
  /**
   * Repository-serialized background cleanup, shared by startup reconciliation and by
   * automatic worktree retention. See `TaskCleanupQueue`.
   */
  private readonly cleanupQueue = new TaskCleanupQueue();
  /**
   * Tasks whose resources one destructive path currently owns.
   *
   * The in-process half of a two-part exclusion, and it is not redundant with the retention
   * ledger's claim. The ledger closes overlap ACROSS daemon lives - a claim written before a
   * crash is still there afterwards. This closes overlap WITHIN one, between callers that
   * never look at the ledger at all: manual Clean up, Remove, Cancel, Reschedule, startup
   * reconciliation, and another automatic attempt. Two of those tearing the same tree down
   * together is a double `git worktree remove` and a lease returned twice.
   *
   * Held across the whole destructive window, quiescence and archives included, because those
   * are exactly the awaits during which a second caller used to be able to walk in.
   */
  private readonly cleanupReservations = new Set<string>();
  /** One in-process launcher per durable retry reservation. SQLite owns cross-request CAS. */
  private readonly pipelineRecoveries = new Set<string>();
  /** One completion in flight per task, so two signals cannot both publish one archive. */
  private completing = new Map<string, Promise<Task | null>>();
  /** Tasks concluded from an agent's idleness, and so reversible. See `reopenIfWorkResumed`. */
  private autoCompleted = new Map<string, string>();
  /** Re-entrancy guard for `reconcileMergedTasks`, which its own completions can re-enter. */
  private reconcilingMergedTasks = false;
  /** The self-rescheduling closure sweep, alive only while a closure is actually owed. */
  private closureTimer: ReturnType<typeof setTimeout> | null = null;
  /** When that timer is due, so an earlier kick can pre-empt a pending retry. */
  private closureDueAt: number | null = null;
  private readonly managedShutdowns = new Map<string, Promise<void>>();
  private legacyClosureSweep: Promise<void> | null = null;
  /** A pass asked for while one was running, so the urgent request is not lost to the retry. */
  private sweepUrgentlyRequested = false;
  private closuresStopped = false;
  private readonly subscriptions: (() => void)[] = [];
  private stopping: Promise<void> | null = null;
  private completedInitialSessionSweep = false;
  /**
   * The running, sessionless rows this daemon inherited, by object identity: any write that
   * replaces a row's object is this daemon's lifecycle claiming it. See the constructor and
   * `reconcileTasksWithNoLiveSession`. `ensureWorkUnit` is the one write that does not count.
   */
  private readonly sessionlessAtStartup = new Set<Task>();
  private readonly publicationSettlements = new Map<string, Promise<void>>();
  private readonly publicationSettlementRechecks = new Set<string>();

  private workflowEvidenceEnabledForTask: (
    task: Pick<Task, "kind" | "workflowId">,
  ) => boolean = () => false;
  private submitWorkTextFor: (task: Pick<Task, "workflowId" | "kind" | "planPolicy">) => string | null = () => null;
  /** The resident launch composer, installed by the daemon once `ResidentManager` exists. */
  private residentLaunch?: NonNullable<TaskDispatcherDeps["residentLaunch"]>;
  /** The Library's Persona reader, installed by the daemon once `PersonaManager` exists. */
  private personaLookup?: PersonaLookup;
  private callSignAllocation?: (task: Task) => string | null;
  private residentMcp?: NonNullable<TaskDispatcherDeps["residentMcp"]>;
  /**
   * Where a completion is announced to the task-source write-back ledger, when the daemon
   * installed one. Absent in every focused test, which is exactly the shipped default
   * behaviour: nothing is owed and nothing is written.
   */
  private writeback?: WritebackEnqueuer;
  /**
   * Stacked pull requests: the readiness stamp on dependency edges and the revalidation a
   * stacked dispatch runs before it pins its prerequisite's head. See `stacking/readiness.ts`.
   * Its GitHub and git seam is replaceable for tests through `replaceStackGitHub`.
   */
  private stackReadiness: StackReadiness;
  private readonly stackDispatching = new Set<string>();
  /** How a merge reaches a session's request_input questions; see `useMergeQuestions`. */
  private mergeQuestions?: MergeQuestions;
  /** Tasks inside `settleIfEpisodeFinished`'s close-then-complete, against re-entry. */
  private readonly mergeSettling = new Set<string>();
  private closeMergedSessionDeps: CloseMergedSessionDeps;
  constructor(
    private registry: Registry,
    closeMergedSessionDeps: Partial<CloseMergedSessionDeps> = {},
    /**
     * The owner of embedded (SDK-runtime) sessions, when the daemon built one.
     *
     * Optional so the many route-unit tests that construct a bare TaskManager still
     * compile; production always supplies it. Without it, dispatch refuses the SDK runtime
     * out loud rather than taking the terminal path an operator did not ask for, and
     * startup reconciliation falls through to the terminal axis - which for a task with no
     * `homeName` means "keep the worktree", the safe direction.
     */
    private supervisor?: SdkSupervisor,
    /**
     * Coordinates claimed message delivery with every task-assignment reset, and keeps a
     * timed drain open for an assigned terminal turn until its pickup is observed.
     */
    private pendingTurns?: PendingTurnResetBoundary & {
      retainTerminalSubmission?(sessionId: string, writeBoundaryAt: number): (() => void) | undefined;
    },
    /**
     * The archive owner, when the daemon built one.
     *
     * Optional for the same reason `supervisor` is - the focused tests that construct a bare
     * TaskManager exercise no archives and must keep behaving identically. Absent means every
     * completion is a ship completion and every cleanup is unguarded, which is exactly what
     * this file did before any kind had archives.
     */
    private archives?: TaskArchiveGate,
    private startupDeps: TaskManagerStartupDeps = {},
    worktrees?: WorktreeManager,
    legacyWorktrees?: LegacyTreehouseService,
    /**
     * The daemon's `PauseManager`: the launch hold automatic launches respect, and the thaw a
     * stop or reset starts with. Absent - every focused test's bare manager - nothing is held
     * and nothing can be frozen.
     */
    private pause?: TaskPause,
  ) {
    this.closeMergedSessionDeps = { ...defaultCloseMergedSessionDeps(), ...closeMergedSessionDeps };
    this.worktrees = worktrees ?? new WorktreeManager();
    this.legacyWorktrees = legacyWorktrees ?? new LegacyTreehouseService();
    this.stackReadiness = new StackReadiness(registry, getShippingConfig, defaultStackGitHub);
    this.dispatcher = new Dispatcher(registry, undefined, {
      supervisor,
      workflowEvidenceEnabled: (task) => this.workflowEvidenceEnabledForTask(task),
      submitWorkText: (task) => this.submitWorkTextFor(task),
      workflowName: (workflowId) => this.workflowNameFor(workflowId),
      worktrees: this.worktrees,
      legacy: this.legacyWorktrees,
      // The launch no longer waits for a model to name it, so the name can arrive on either
      // side of the session. This is the "session arrived" half; see `settleTitleName`.
      onSessionBound: (taskId) => void this.settleTitleName(taskId),
      // Late-bound: the composer's owner is built after this manager, because it creates its
      // tasks through `create`. A resident dispatched with no composer installed is refused.
      residentLaunch: (task, repository, runtime) => {
        if (!this.residentLaunch) {
          throw new Error("this daemon has no resident launch composer, so it cannot launch a resident");
        }
        return this.residentLaunch(task, repository, runtime);
      },
      residentMcp: (task) => this.residentMcp?.(task) ?? null,
      residentProfileId: (task) => residentRunForTask(task.id)?.run.profileId ?? null,
      // Late-bound for the same reason: a task naming a Persona is refused without a reader.
      persona: (id) => this.personaLookup?.(id) ?? null,
      // Late-bound: the voice name registry the choice reads is the daemon's, wired at start.
      assignCallSign: (task) => this.callSignAllocation?.(task) ?? null,
    });
    // Only unchanged inherited rows are evidence of a lost binding. A task created,
    // assigned, or displaced during restore belongs to this daemon's live lifecycle.
    for (const task of registry.listTasks()) {
      if (task.status === "running" && task.sessionId === null) this.sessionlessAtStartup.add(task);
    }
    const sessionlessAtStartup = this.sessionlessAtStartup;
    // A restart severs the in-flight dispatch promises but leaves worktrees + terminal
    // homes on disk. Reconcile every task that still holds resources by checking
    // whether its agent's terminal home survived (emulator pane identity or mux name).
    const startupTasks = registry.listTasks();
    const interruptedSubmissions = pendingTerminalSubmissions();
    const receipts = new Set<string>();
    for (const t of startupTasks) {
      const interrupted = interruptedSubmissions.get(t.id);
      let pending = pendingTerminalLaunch(t);
      if (interrupted && t.status === "dispatching" && !t.homeName && !t.sessionId) {
        // The backend may have started the wrapper before the old daemon lost its reply.
        // Transfer the receipt to the usual recovery record in the same write that clears the submission.
        registry.upsertTask({ ...t, status: "failed", updatedAt: Date.now(),
          error: "terminal dispatch interrupted by a restart" + UNKNOWN_TERMINAL_GUIDANCE,
          launchFailure: { ...this.launchFailureFor(t, true), pendingTerminal: interrupted } });
        pending = interrupted;
      }
      if (pending) {
        receipts.add(pending.receipt);
        // An unconfirmed terminal has no backend identity for the regular home probe.
        void this.restorePendingTerminal(t.id, pending);
        continue;
      }
      const recovery = t.pipelineCommissionId
        ? registry.pipelineCommission(t.pipelineCommissionId)?.recovery
        : null;
      const recoveryOutcome = recovery ? pipelineRecoveryOutcomeFor(recovery) : null;
      if (
        recovery && recoveryOutcome && !recoveryOutcome.ok &&
        recoveryOutcome.code === "recovery_in_flight"
      ) {
        const guard = {
          commissionId: t.pipelineCommissionId!,
          activeAttempt: recovery.predecessorAttempt,
          engineerRunId: recovery.predecessorEngineerRunId,
          providerRevision: recovery.predecessorProviderRevision,
        };
        if (recovery.kind === "retry") {
          void this.retryPipelineAttempt(t.id, { guard });
        } else {
          const commission = registry.pipelineCommission(t.pipelineCommissionId!);
          const candidate = commission?.successorCandidate;
          if (candidate?.fingerprint) {
            void this.adoptPipelineSuccessor(t.id, {
              guard,
              candidateEngineerRunId: candidate.engineerRunId,
              candidateRevision: candidate.providerRevision,
              candidateFingerprint: candidate.fingerprint,
            });
          }
        }
        continue;
      }
      // Every `dispatching` task needs reconciling even before it acquired a
      // worktree (a restart mid-provision would otherwise strand it forever);
      // terminal tasks only when they still hold resources to check/reclaim.
      if (!needsStartupReconcile(t)) continue;
      // No cleanup exists in this state, so do not make visibility wait behind cleanup.
      // The async function reaches this branch before its first await.
      if (dispatchHasNoProvisionedResources(t)) {
        void this.reconcileOnStartup(t);
        continue;
      }
      this.cleanupQueue.enqueue({
        key: `task:${t.id}`,
        repoKeys: taskCleanupRepoKeys(t),
        run: async () => {
          // A queued job can wait minutes. Re-read instead of resurrecting the startup
          // snapshot after an operator has already reclaimed, removed, or rescheduled it.
          const current = this.registry.getTask(t.id);
          if (current && needsStartupReconcile(current)) {
            await this.reconcileOnStartup(current);
          }
        },
      });
    }

    pruneTerminalReceipts(receipts);

    // A bound session can also go away while the daemon is UP: the (k) kill, a terminal
    // the operator closed, an agent that exited by itself. Registry emits `session_remove`
    // only from its eviction timer, which is the durable answer - a session marked exited
    // by one sweep and rediscovered by the next never reaches it.
    // Stack readiness follows the same two signals every other "has the prerequisite
    // finished" question here does: a session changing state, and a task (a dependent or its
    // prerequisite) being edited. One coalesced pass per burst.
    this.subscriptions.push(onWorktreeUse((use) => {
      for (const task of registry.listTasks()) {
        if (isRetentionRetryable(task) && worktreeUseTouches(use, this.cleanupPaths(task))) {
          holdTaskWorktreeRetention(task.id, "checkout is in use or reserved for launch", Date.now());
        }
      }
    }));
    this.subscriptions.push(registry.subscribe((e) => {
      if (e.type === "session_upsert" || e.type === "task_upsert" || e.type === "session_remove") {
        this.stackReadiness.schedule();
      }
      if (e.type === "workflow_run_upsert" && e.run.sessionId
        && !activeWorkflowOwnsSession([e.run])) {
        const session = this.registry.getSession(e.run.sessionId);
        if (session) this.settleIfEpisodeFinished(session);
      }
      if (e.type === "session_remove") {
        // Before `agentWentAway`, so a task whose work landed reads as done rather than
        // as a failure with a merged pull request sitting in its record. Registry deletes
        // the session before it emits this, so the reconciler sees the agent as gone;
        // `agentWentAway` keeps its own `mergedPrFor` check as the belt for any caller
        // that does not.
        this.reconcileMergedTasks();
        this.taskKills.removed(e.id, e.reason === "runtime_departed");
        this.reconcileTasksBoundTo(e.id);
        // Recheck promptly after registry removal. Forced retirement still owes runtime
        // cleanup until discovery or the SDK supervisor confirms that it stopped.
        this.scheduleMissionSessionClosureSweep(0);
      }
      if (e.type === "task_remove") {
        this.autoCompleted.delete(e.id);
      }
      if (e.type === "task_upsert" &&
          (!isRetentionRetryable(e.task) || (e.task.sessionId && registry.getSession(e.task.sessionId)))) {
        noteWorktreeUse(this.taskReservedPaths(e.task));
      }
      if (
        e.type === "task_upsert" &&
        this.autoCompleted.has(e.task.id) &&
        (e.task.status !== "done" ||
          e.task.sessionId !== this.autoCompleted.get(e.task.id))
      ) {
        this.autoCompleted.delete(e.task.id);
      }
      // The other end of a merged task's life, for an agent that is still here. See
      // `settleIfEpisodeFinished`.
      if (e.type === "session_upsert") {
        this.taskKills.sessionChanged(e.session);
        const sessionPaths = this.sessionCheckoutPaths(e.session);
        const grants = e.session.runtime === "sdk" ? getSdkSession(e.session.id)?.extraDirs ?? [] : [];
        const episodeTask = taskWorkEpisodeForSession(e.session.id)?.taskId;
        for (const task of registry.listTasks()) {
          if (episodeTask === task.id || this.sessionOwnsTaskResources(e.session, task)) {
            sessionPaths.push(...this.cleanupPaths(task));
          }
        }
        noteWorktreeUse(sessionPaths, grants);
        this.rebindTaskAtCwd(e.session);
        this.bindPipelineTask(e.session);
        this.settleIfEpisodeFinished(e.session);
        this.reopenIfWorkResumed(e.session);
        this.interceptWorkOnClosingSession(e.session);
        // And the rows no session can settle: a terminal task whose pull request has since
        // merged, or one still bound to a session id nothing answers to. Cheap on the hot
        // path - a task whose agent is right here costs no query at all.
        this.reconcileMergedTasks();
      }
    }));

    // And one that went away while the daemon was DOWN is in no map at all until discovery
    // rebuilds it, so the same reconciliation waits for the first completed sweep. This is
    // the half the startup loop above cannot reach: it only visits a task still holding a
    // worktree or a home, so an ASSIGNED task - handed to an agent the operator started, so
    // it never had resources of ours - was skipped by it on every restart, forever.
    this.subscriptions.push(registry.onDiscoveryCompleted(seen => {
      this.taskKills.recoverAfterDiscovery((sessionId, taskId) =>
        !seen.has(sessionId) && !registry.getSession(sessionId) && !this.supervisor?.handleFor(sessionId) &&
        this.supervisor?.taskLiveness(taskId) !== true, seen);
    }));
    this.subscriptions.push(registry.onSessionsObserved(() => {
      this.completedInitialSessionSweep = true;
      cancelAbandonedPreparations();
      for (const episode of activeManagedEpisodes()) {
        if (episode.state === "live" && !this.registry.getSession(episode.sessionId) &&
            !this.supervisor?.handleFor(episode.sessionId) && !this.supervisor?.reopening(episode.sessionId)) managedDeparture(episode.sessionId);
      }
      for (const session of this.registry.sessionList()) this.settleIfEpisodeFinished(session);
      this.reconcileMergedTasks();
      this.reconcileTasksWithNoLiveSession(sessionlessAtStartup);
      // And the closures a previous daemon left owed. Nothing before this point may act on
      // one: until the process table has been read, a session missing from the registry has
      // not been observed to be gone. See `sweepMissionSessionClosures`.
      this.scheduleMissionSessionClosureSweep(0);
      }));

    // The other way a task ends: its work landed. See `settleMergedTask`.
    this.subscriptions.push(registry.onTaskPrMerged((e) => this.settleMergedTask(e)));
    // And the periodic backstop for the tasks that announcement cannot reach: whatever the
    // by-URL poller recorded this tick. Also revisit live idle sessions (for example a
    // rolled-over episode whose historical PR merged after its workflow finished, or a
    // secondary repo merge). No timer of its own - the poller's tick is it.
    this.subscriptions.push(registry.onPrMergesRecorded(() => {
      for (const session of this.registry.sessionList()) this.settleIfEpisodeFinished(session);
      this.reconcileMergedTasks();
    }));
    // A same-session stacked pull request merged or closed. Its task's agent may be here and
    // idle with nothing else coming to touch it, so the live settle is asked for that session.
    this.subscriptions.push(registry.onStackedPrsMoved((taskId) => {
      const sessionId = this.registry.getTask(taskId)?.sessionId;
      const session = sessionId ? this.registry.getSession(sessionId) : undefined;
      if (session) this.settleIfEpisodeFinished(session);
      this.reconcileMergedTasks();
    }));
    // A pipeline task belongs to the provider run rather than to any one child agent.
    // The provider projection is therefore its durable completion authority, including
    // the boot-time restore of a run that finished while Mission Control was down.
    this.subscriptions.push(registry.onPipelineRun((run) => this.settlePipelineTask(run)));
  }

  /** Persist the strong terminal-home plus projected-worktree join for a pipeline task. */
  private bindPipelineTask(session: Session): void {
    const link = session.pipeline;
    if (!link || session.state === "exited") return;
    try {
      const task = this.registry.taskResourceOwnerForSession(
        session.id,
        undefined,
        (candidate) =>
          candidate.kind === "pipeline" &&
          isActiveTask(candidate.status),
      );
      if (!task || task.repoRoot !== link.repoRoot) return;
      this.adoptPipelineRun(task, link, { kind: "terminal", session });
    } catch (error) {
      // Session discovery must survive a persistence failure. The next discovery frame or
      // projection update retries the same idempotent join.
      console.warn("[tasks] could not bind pipeline task:", error);
    }
  }

  /**
   * Adopt one observed provider run as an active Pipeline task's durable completion key.
   *
   * The caller supplies only the provider slug. Provider, repository, task and session
   * authority all come from daemon-owned state. Every guard and the write remain synchronous
   * so two claims cannot both pass the active-owner check before either becomes visible.
   */
  adoptPipelineRun(
    resolvedTask: Task,
    target: PipelineRunLink,
    proof: PipelineRunAdoptionProof,
  ): PipelineRunAdoptionResult {
    const task = this.registry.getTask(resolvedTask.id);
    if (!task) return { ok: false, status: 404, error: "no matching Pipeline task" };
    if (
      task.kind !== "pipeline" ||
      !isActiveTask(task.status)
    ) {
      return { ok: false, status: 409, error: "this task is not an active Pipeline task" };
    }

    let sessionPipeline: PipelineRunLink | null = null;
    if (proof.kind === "managed-launch") {
      const launch = this.registry.managedPipelineLaunch(proof.sessionId);
      if (!launch || launch.taskId !== task.id || task.sessionId !== launch.sessionId) {
        return {
          ok: false,
          status: 403,
          error: "only this task's pending managed Engineer launch may adopt its Pipeline run",
        };
      }
    } else {
      const session = this.registry.getSession(proof.session.id);
      if (!session || session.state === "exited") {
        return { ok: false, status: 403, error: "the Pipeline task host is no longer active" };
      }
      if (proof.kind === "managed") {
        if (task.sessionId !== session.id || session.runtime !== "sdk" || session.pipeline !== null) {
          return {
            ok: false,
            status: 403,
            error: "only this task's live managed Engineer host may adopt its Pipeline run",
          };
        }
      } else {
        const owner = this.registry.taskResourceOwnerForSession(
          session.id,
          undefined,
          (candidate) =>
            candidate.id === task.id &&
            candidate.kind === "pipeline" &&
            isActiveTask(candidate.status),
        );
        if (session.runtime !== "terminal" || owner?.id !== task.id || !session.pipeline) {
          return {
            ok: false,
            status: 403,
            error: "the terminal session does not prove ownership of this Pipeline task",
          };
        }
      }
      sessionPipeline = session.pipeline;
    }

    const provider = task.pipelineRun?.provider ?? sessionPipeline?.provider;
    const runLink: PipelineRunLink = {
      provider: target.provider,
      repoRoot: target.repoRoot,
      slug: target.slug,
    };
    if (
      !provider ||
      target.provider !== provider ||
      target.repoRoot !== task.repoRoot ||
      (task.pipelineRun?.repoRoot !== undefined && task.pipelineRun.repoRoot !== task.repoRoot)
    ) {
      return { ok: false, status: 409, error: "the task has no valid provider reservation" };
    }
    const targetKey = pipelineRunKeyOf(runLink);
    if (task.pipelineRun && pipelineRunKeyOf(task.pipelineRun) === targetKey) {
      return { ok: true, task, replayed: true };
    }
    const runs = this.registry.listPipelineRuns();
    if (
      task.pipelineRun &&
      (proof.kind === "terminal" ||
        runs.some((candidate) =>
          pipelineRunKeyOf(candidate) === pipelineRunKeyOf(task.pipelineRun!),
        ))
    ) {
      return {
        ok: false,
        status: 409,
        error: proof.kind === "terminal"
          ? `the terminal join cannot replace reserved Pipeline run "${task.pipelineRun.slug}"`
          : `the reserved Pipeline run "${task.pipelineRun.slug}" is already observed and cannot be reassigned`,
      };
    }
    const observed = runs.find((candidate) => pipelineRunKeyOf(candidate) === targetKey);
    if (!observed) {
      return {
        ok: false,
        status: 409,
        error: `Pipeline run "${target.slug}" is not observed in this task's repository`,
      };
    }
    if (
      proof.kind === "terminal" &&
      pipelineRunKeyOf(sessionPipeline!) !== targetKey
    ) {
      return {
        ok: false,
        status: 403,
        error: "the terminal session does not match the observed Pipeline run",
      };
    }

    const owner = this.registry.listTasks().find(
      (candidate) =>
        candidate.id !== task.id &&
        candidate.kind === "pipeline" &&
        isActiveTask(candidate.status) &&
        candidate.pipelineRun !== null &&
        pipelineRunKeyOf(candidate.pipelineRun) === targetKey,
    );
    if (owner) {
      return {
        ok: false,
        status: 409,
        error: `Pipeline run "${target.slug}" is already owned by active task ${owner.id}`,
      };
    }

    let adopted: Task;
    try {
      adopted = {
        ...task,
        pipelineRun: runLink,
        updatedAt: Date.now(),
      };
      this.registry.upsertTask(adopted);
    } catch (error) {
      return {
        ok: false,
        status: 409,
        error: `could not persist Pipeline run adoption: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
    if (observed.group === "processed") this.settlePipelineTask(observed);
    return { ok: true, task: this.registry.getTask(task.id) ?? adopted, replayed: false };
  }

  /** Persist the provider-owned authoring checkout used by a managed Pipeline host. */
  reportPipelineWorkspace(
    taskId: string,
    requestedPath: string,
  ): PipelineWorkspaceReportResult {
    const task = this.registry.getTask(taskId);
    if (!task) return { ok: false, status: 404, error: "no matching Pipeline task" };
    if (
      task.kind !== "pipeline" ||
      !isActiveTask(task.status)
    ) {
      return { ok: false, status: 409, error: "this task is not an active Pipeline task" };
    }
    if (!isAbsolute(requestedPath)) {
      return { ok: false, status: 409, error: "the Pipeline workspace path must be absolute" };
    }

    let workspace: string;
    let repoRoot: string;
    let worktreesRoot: string;
    try {
      workspace = realpathSync(requestedPath);
      repoRoot = realpathSync(task.repoRoot);
      worktreesRoot = realpathSync(join(repoRoot, ".worktrees"));
    } catch {
      return { ok: false, status: 409, error: "the Pipeline workspace path does not exist" };
    }
    const info = gitInfo(workspace);
    if (
      dirname(workspace) !== worktreesRoot ||
      info.root !== workspace ||
      info.repoRoot !== repoRoot
    ) {
      return {
        ok: false,
        status: 409,
        error: "the Pipeline workspace must be a direct .worktrees checkout of this task repository",
      };
    }

    const owner = this.registry.listTasks().find(
      (candidate) =>
        candidate.id !== task.id &&
        candidate.kind === "pipeline" &&
        isActiveTask(candidate.status) &&
        candidate.pipelineWorkspacePath === workspace,
    );
    if (owner) {
      return {
        ok: false,
        status: 409,
        error: `the Pipeline workspace is already owned by active task ${owner.id}`,
      };
    }
    if (task.pipelineWorkspacePath === workspace) {
      return { ok: true, task, replayed: true };
    }

    const updated = { ...task, pipelineWorkspacePath: workspace, updatedAt: Date.now() };
    try {
      this.registry.upsertTask(updated);
    } catch (error) {
      return {
        ok: false,
        status: 409,
        error: `could not persist Pipeline workspace: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
    return { ok: true, task: this.registry.getTask(task.id) ?? updated, replayed: false };
  }

  /** Settle every live task durably correlated with a provider-completed run. */
  private settlePipelineTask(run: PipelineRun): void {
    if (run.group !== "processed") return;
    for (const task of this.registry.listTasks()) {
      if (
        task.kind !== "pipeline" ||
        !isActiveTask(task.status) ||
        task.pipelineRun?.provider !== run.provider ||
        task.pipelineRun.repoRoot !== run.repoRoot ||
        task.pipelineRun.slug !== run.slug
      ) {
        continue;
      }
      this.completeInBackground(task.id, {
        outcome: run.prUrl ? `pipeline opened ${run.prUrl}` : `pipeline processed ${run.slug}`,
        outcomeUrl: run.prUrl ?? undefined,
        // A provider finishing or opening its pull request concludes this run, but it is not
        // evidence that the pull request merged. Declared dependencies retain the ordinary
        // merge-only satisfaction rule.
        satisfyDependents: false,
        requireStopped: false,
        confirmIncompleteScout: false,
        inferredFrom: null,
      });
    }
  }

  /**
   * Install the write-back enqueuer after both owners exist.
   *
   * A registration rather than a ninth positional constructor parameter, following
   * `registerWorkflowEvidenceEligibility` below: the many route-unit tests that construct a
   * bare `TaskManager` keep compiling unchanged, and a daemon that forgets to call this
   * simply writes nothing back - which is the same behaviour as every write-back switch
   * being off, and therefore not a state that can surprise anyone.
   */
  registerWritebackEnqueuer(enqueuer: WritebackEnqueuer): void {
    this.writeback = enqueuer;
  }

  /** A launch-failure record for a dispatch this manager settles outside the dispatcher. */
  private launchFailureFor(t: Task, sessionKept = false): TaskLaunchFailure {
    const resident = TASK_KIND_BEHAVIOR[t.kind].launch === "resident";
    return newLaunchFailure(t, Date.now(), resident ? residentRunForTask(t.id)?.run.profileId ?? null : null, sessionKept);
  }

  /** Install the resident launch composer after `ResidentManager` exists. */
  registerResidentLaunch(
    compose: NonNullable<TaskDispatcherDeps["residentLaunch"]>,
    mcp?: NonNullable<TaskDispatcherDeps["residentMcp"]>,
  ): void {
    this.residentLaunch = compose;
    this.residentMcp = mcp;
  }

  /** Install the Library's Persona reader, which task creation, editing and launch all ask. */
  registerPersonaLookup(lookup: PersonaLookup): void {
    this.personaLookup = lookup;
  }

  /**
   * Install the automatic call sign choice a launch asks for a task dispatched without one
   * (`allocateCallSign`). Absent, as in a focused test's bare manager, no task is named.
   */
  useCallSignAllocation(allocate: ((task: Task) => string | null) | undefined): void {
    this.callSignAllocation = allocate;
  }

  /** Why a task of this kind cannot launch with this Persona, or null when it can. */
  private personaProblem(kind: TaskKind, personaId: string): string | null {
    const refusal = taskKindPersonaRefusal(kind);
    if (refusal) return refusal;
    const resolved = resolveTaskPersona(this.personaLookup, personaId);
    return resolved.ok ? null : resolved.error;
  }

  private workflowNameFor: (workflowId: string) => string | null = () => null;

  private localPlanStore: ((target: LocalPlanStoreTarget) => LocalPlanValidationStore | null) | null = null;

  /** Install the router-backed local plan validation store lookup. */
  registerLocalPlanStore(lookup: (target: LocalPlanStoreTarget) => LocalPlanValidationStore | null): void {
    this.localPlanStore = lookup;
  }

  /** Install the workflow prompt-ownership reader used when settling merged sessions. */
  registerWorkflowPromptOwnership(check: (prompt: DeliveredPromptRef) => boolean): void {
    this.closeMergedSessionDeps = {
      ...this.closeMergedSessionDeps,
      workflowDeliveredCurrentPrompt: (
        runId: string,
        sessionId: string,
        episodeId: string,
        promptedAt: number,
        promptRevision: number | null,
      ) =>
        check({ runId, sessionId, episodeId, promptedAt, promptRevision }),
    };
  }

  /** Install the workflow name reader task shaping describes the after-work step with. */
  registerWorkflowNames(resolve: (workflowId: string) => string | null): void {
    this.workflowNameFor = resolve;
  }

  /** Install the daemon's immutable workflow-graph eligibility reader after both owners exist. */
  registerWorkflowEvidenceEligibility(
    resolve: (task: Pick<Task, "kind" | "workflowId">) => boolean,
  ): void {
    this.workflowEvidenceEnabledForTask = resolve;
  }

  /** Install what a workflow tells the session that hands in its own work with `submit_work`. */
  registerSubmitWorkText(resolve: (task: Pick<Task, "workflowId" | "kind" | "planPolicy">) => string | null): void {
    this.submitWorkTextFor = resolve;
  }

  /**
   * A task's pull request merged. Settle it if its episode appears finished, and end its
   * agent if the operator asked for that.
   *
   * A merge is not proof the task is over: an agent may be mid-turn or roll onto more
   * work, and no timer can rule out a prompt that has not arrived yet. An idle, empty,
   * still-current episode is enough to conclude provisionally; `reopenIfWorkResumed`
   * reverses that inference if the agent contradicts it by working again. A working
   * session is left alone, while a session that later disappears settles through
   * `agentWentAway`.
   *
   * The disposition of the agent remains a separate preference. The shared idle-completion
   * path below applies it only AFTER the task has been recorded done, whether idleness came
   * before this event or later. `closeMergedSession` then rechecks the task and episode after
   * its asynchronous checkout-safety probe. Work resuming during that probe reopens the
   * inferred completion and cancels the close.
   *
   * Errors are swallowed to a log line: this runs inside the PR poller's reconciliation,
   * where a throw would abandon the rest of the sweep.
   */
  private settleMergedTask(e: TaskPrMerged): void {
    try {
      const t = this.registry.getTask(e.taskId);
      if (!t || !isActiveTask(t.status)) return;
      if (providerOwnsTaskCompletion(t.kind)) return;
      const session = this.registry.getSession(e.sessionId);
      // The common ordering, and the one a `session_upsert` listener alone misses: the
      // agent finished its turn BEFORE the poller noticed the merge. Nothing further is
      // guaranteed to touch that session, so the same finished-episode question has to be
      // asked here too or the task stays running for ever. Both callers land on one
      // predicate rather than two that could drift.
      if (session) this.settleIfEpisodeFinished(session);
    } catch (error) {
      console.error("[merge] settling merged task failed:", e.taskId, error);
    }
  }

  /**
   * Land a merged task whose agent is still here but has finished the episode.
   *
   * The counterpart to `agentWentAway`, and the reason both exist: waiting for the agent
   * to go away is unimpeachable but it never arrives for the ordinary case, where an
   * agent ships its pull request and then sits idle forever. That session keeps a
   * `running` task, so `agentIsFree` refuses it and the backlog cannot reuse the agent -
   * which is the whole problem this change is about, left in place by the safe half of
   * the fix.
   *
   * So the episode is concluded on EVIDENCE that it finished, never on a clock:
   *
   *  - the agent is idle, so its turn is over rather than merely paused;
   *  - its work queue is empty, so nothing pending is about to continue this task;
   *  - the merged episode is still its CURRENT one, so it has not already rolled onto
   *    new work (this live-session gate does not apply after `agentWentAway`);
   *  - and a merge is durably recorded against that binding.
   *
   * An idle agent can still be wrong about being finished - it may be idle only because
   * nobody has typed yet. That is why this conclusion is REVERSIBLE: see
   * `reopenIfWorkResumed`. Every other route to `done` is a human's and stays put.
   */
  private settleIfEpisodeFinished(s: Session): void {
    // Deliberately no review hold: a merge is the operator's own conclusion, so
    // an outstanding request_input question does not hold this completion. The questions are
    // closed with the reason `merged` as part of it, below, rather than left behind it.
    //
    // The one non-idle state handled here: an agent blocked inside a request_input call. It can
    // never go idle while it waits, so the merge completes the task and closes its questions in
    // one transaction, which returns the call.
    const blockedInCall = s.state !== "idle" && this.mergeQuestions?.blockedInCall(s.id) === true;
    if (s.state !== "idle" && !blockedInCall) return;
    if (s.queue && s.queue.openCount > 0) return;
    if (!blockedInCall && activeWorkflowOwnsSession(this.registry.workflowRunSummaries()
      .filter(run => run.sessionId === s.id))) return;
    // The one task this agent is executing, per the serial invariant - never "the task
    // this session ever ran", which is what the bindings are for.
    const t = this.executingTaskOn(s.id);
    if (!t) return;
    // A chat's PR can land between conversational turns without ending the conversation.
    if (t.kind === "chat" || providerOwnsTaskCompletion(t.kind)) return;
    const binding = taskWorkEpisodeForTask(t.id);
    if (!binding) return;
    // Rolled onto new work since the merge - not ours to conclude while the agent is still
    // HERE. This is deliberately narrower than `mergedPrFor`, and the asymmetry is the point:
    // a present agent that got a follow-up prompt may still be mid-turn, so an intermediate
    // merge is not yet its outcome; a DEPARTED agent (which is what `mergedPrFor`/`agentWentAway`
    // answer for) has no such turn left, so any merge it produced IS the outcome. So this
    // path keeps the episode-currency gate and reads only THIS episode's evidence.
    const current = this.registry.workEpisodeForSession(s.id);
    if ((current && current.episodeId !== binding.episodeId) || !this.currentEpisodeLanded(t, binding)) {
      this.settlePublishedWorkAfterWorkflow(t, s);
      return;
    }
    // This episode's own work has to have landed, and for a multi-repo task that is any repo
    // it shipped rather than the PRIMARY specifically. Gating on the primary's own binding -
    // the only thing this line used to read - meant a task that never touched the primary
    // could not finish here at all: it had no primary pull request to merge, so it sat
    // `running` holding its agent's slot until the session went away, contradicting the
    // exemption every other path grants an untouched repo.
    if (!this.currentEpisodeLanded(t, binding)) return;
    const outcome = this.liveEpisodeOutcome(t, binding);
    if (!outcome) return;
    // Closing a question publishes a `session_upsert`, which re-enters this listener for the
    // same session before the close has returned. One settle per task at a time.
    if (this.mergeSettling.has(t.id)) return;
    const guarded = (fn: () => void) => {
      const held = this.mergeSettling.has(t.id);
      this.mergeSettling.add(t.id);
      try { fn(); }
      finally { if (!held) this.mergeSettling.delete(t.id); }
    };
    const closure = this.mergeQuestions?.closure(s.id);
    this.mergeSettling.add(t.id);
    try {
      // Backgrounded rather than awaited because this runs inside a `session_upsert` listener.
      // For a ship task the whole completion - status, broadcast, and the `autoCompleted`
      // provenance that makes it reversible - still happens synchronously inside this call, so
      // the reopen path sees exactly what it always did. For a scout it lands once the archive
      // is verified, which is the only ordering that can be true: a scout is not done until its
      // report is durable.
      //
      // Closing the questions is part of that completion (`joinCompletion`), never ahead of it:
      // their settles commit in the same transaction as the task's status write. A failed close
      // or a failed write rolls back both, leaving the questions open and the task running for
      // the next observation. A completion that refuses first (a scout whose archive is not
      // ready) never reaches them, so the operator can still answer.
      //
      // An agent blocked inside a request_input call completes here too, in the same transaction:
      // closing its question is what releases the call, so the two cannot be separated without
      // leaving a closed question behind a running task. That completion is not recorded as
      // inferred (`inferredFrom: null`): the agent is mid-turn by construction, and the turn it
      // finishes reading the closure would otherwise reopen the task the merge concluded.
      this.completeInBackground(t.id, {
        outcome: outcome.outcome,
        outcomeUrl: outcome.url,
        satisfyDependents: false,
        requireStopped: false,
        confirmIncompleteScout: false,
        inferredFrom: blockedInCall ? null : s.id,
        ...(closure ? { joinCompletion: { persist: closure.persist, publish: () => guarded(closure.publish) } } : {}),
      }, undefined, () => {
        this.closeMergedSessionAfterCompletion({
          taskId: t.id,
          sessionId: s.id,
          episodeId: binding.episodeId,
        });
      });
    } finally {
      this.mergeSettling.delete(t.id);
    }
  }

  /**
   * Install how a merge reaches a session's request_input questions: `closure`
   * settles every outstanding one with the reason `merged` inside the completion's own
   * transaction; `blockedInCall` says the agent is waiting inside a call the merge must close,
   * since it can never go idle on its own. A setter rather than a constructor argument,
   * like `replaceStackGitHub`, because the review manager is the daemon's and every focused test
   * that never asks a question constructs this class without one.
   */
  useMergeQuestions(questions: MergeQuestions): void {
    this.mergeQuestions = questions;
  }

  /** Workflow delivery can roll the episode after merge; content proof closes that case. */
  private settlePublishedWorkAfterWorkflow(task: Task, session: Session): void {
    if (this.stopping || task.extraRepos.length > 0) return;
    if (this.publicationSettlements.has(task.id)) {
      this.publicationSettlementRechecks.add(task.id);
      return;
    }
    const episode = this.registry.recordedWorkEpisodeForSession(session.id);
    const sessionRuns = this.registry.workflowRunSummaries().filter(run => run.sessionId === session.id)
      .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
    if (!episode || episode.promptedAt === null || !sessionRuns.length || activeWorkflowOwnsSession(sessionRuns)) return;
    const promptedAt = episode.promptedAt;
    const promptRevision = this.registry.getGoal(session.id)?.promptRevision ?? null;
    if (!sessionRuns.some(run => this.closeMergedSessionDeps.workflowDeliveredCurrentPrompt(
      run.id, session.id, episode.episodeId, promptedAt, promptRevision))) return;
    const outcome = this.mergeOutcomeFor(task);
    if (!outcome) return;
    const current = () => {
      const fresh = this.registry.getSession(session.id);
      const latestTask = this.registry.getTask(task.id);
      const latestEpisode = this.registry.recordedWorkEpisodeForSession(session.id);
      return !this.stopping && !!fresh && fresh.state === "idle" && fresh.lastActivity === session.lastActivity
        && fresh.workCycle?.generation === session.workCycle?.generation && !fresh.queue?.openCount
        && latestTask?.status === "running" && latestTask.sessionId === session.id
        && latestTask.dispatchedAt === task.dispatchedAt && this.mergeOutcomeFor(latestTask)?.url === outcome.url
        && latestEpisode?.episodeId === episode.episodeId && latestEpisode.promptedAt === episode.promptedAt
        && (this.registry.getGoal(session.id)?.promptRevision ?? null) === promptRevision
        && !activeWorkflowOwnsSession(this.registry.workflowRunSummaries().filter(run => run.sessionId === session.id));
    };
    const verify = async () => {
      try {
        return await (this.closeMergedSessionDeps.mergedPublicationCoversCheckout ?? mergedPublicationCoversCheckout)(session, outcome.url);
      } catch {
        // Unknown publication proof leaves the task running.
        return false;
      }
    };
    const pending = (async () => {
      if (!await verify() || !current()) return;
      await this.runCompletion(task.id, {
        outcome: outcome.outcome, outcomeUrl: outcome.url, satisfyDependents: false,
        requireStopped: false, confirmIncompleteScout: false, inferredFrom: session.id,
        finishGuard: { verify, current },
      });
    })().catch((error: unknown) => {
      console.error("[merge] settling published task after workflow failed:", task.id, error);
    })
      .finally(() => {
        this.publicationSettlements.delete(task.id);
        if (this.publicationSettlementRechecks.delete(task.id) && !this.stopping) {
          const fresh = this.registry.getSession(session.id);
          if (fresh) this.settleIfEpisodeFinished(fresh);
        }
      });
    this.publicationSettlements.set(task.id, pending);
  }

  /**
   * Conclude a recurring mission's generated task on Foreman's own settled verdict.
   *
   * The gap this closes. Every existing route to `done` for an autonomous task runs through a
   * merged pull request - `settleIfEpisodeFinished`, `settleMergedTask`,
   * `reconcileMergedTasks` all read `currentEpisodeLanded`. A recurring mission whose run has
   * nothing to ship produces no pull request to merge: the sweep found nothing, the report was
   * written, the audit came back clean. That task never leaves `running`, and under the
   * default `skip-active` overlap policy it then blocks every later occurrence of the same
   * mission for ever - the exact failure the cadence exists to prevent, recorded run after run
   * as `skipped_overlap` naming a task that finished its work weeks ago.
   *
   * The gates each refuse a different wrong answer:
   *
   *  - **The verdict must be a conclusion, not a step.** `foremanConcludedMission` owns that
   *    list; a `held` verdict is Foreman saying the work is UNFINISHED, and an `asked` or
   *    `direct_handoff` says shipping is still under way and the merge path still owns it.
   *  - **The task must be a mission's.** `scheduleOccurrenceId` is what makes this policy
   *    reachable at all: an ordinary dispatched task's completion stays the operator's, and
   *    nothing here changes what happens to one.
   *  - **The mission must have asked for it.** The policy is read from the immutable revision
   *    that FILED this task, so an edit or an archive since then cannot retroactively conclude
   *    work in flight, and an unreadable stored value leaves the task alone.
   *  - **Provider-owned completion is never overridden**, exactly as the merge paths refuse it.
   *  - **A chat with a pull request stays open.** Publication can be one step in an ongoing
   *    conversation, even when Foreman has consumed the current turn.
   *
   * TERMINAL, and deliberately not registered as an inference. This used to pass
   * `inferredFrom` so `reopenIfWorkResumed` could undo it, on the same bargain
   * `settleIfEpisodeFinished` makes about idleness - and for a mission run that bargain was
   * the bug. The completion left the agent alive: it kept its context and its slot, it was
   * still free to be prompted, and a prompt an hour later reopened a task Foreman had
   * concluded and the operator had seen finish. Observed in the field over three consecutive
   * hourly runs, one of which took new work thirty-five minutes after its conclusion.
   *
   * So the conclusion and the closure of the agent that produced it are ONE boundary. The
   * completion lands, `openTaskSessionClosure` records that the session is owed a close, and
   * `settleMissionSessionClosure` keeps asking until nothing live answers to that id. Reopening
   * has nothing left to be true about: the session this would have handed the task back to is
   * the session being closed, and until it goes `promptResourceBlockerForSession` refuses to
   * deliver anything to it.
   *
   * The two evidence bases really are different, which is what makes the asymmetry honest
   * rather than an inconsistency with `settleIfEpisodeFinished`. That path concludes on
   * IDLENESS - an agent that has not been typed at yet looks exactly like one that is
   * finished - so it must be reversible. This one concludes on a settled verdict Foreman
   * recorded ABOUT this generation, against a mission whose operator asked in advance for
   * exactly this, and its own recurrence is what makes a lingering session compound.
   *
   * Non-throwing, and it AWAITS the first close attempt rather than leaving one scheduled: the
   * agent is asked to go inside the request that concluded it, so there is no asynchronous gap
   * between "this run is over" and "something started closing it". The completion itself is
   * still backgrounded - this is called from a route that has already committed the durable
   * consumption, and a scout whose archive is not submitted yet simply stays running rather
   * than failing the request that reported the verdict.
   */
  async concludeScheduledMissionRun(
    sessionId: string,
    decision: PromptedCompletionDisposition,
  ): Promise<void> {
    if (!foremanConcludedMission(decision.outcome)) return;
    const t = this.executingTaskOn(sessionId);
    if (!t || !t.scheduleOccurrenceId) return;
    if (providerOwnsTaskCompletion(t.kind)) return;
    if (completionPolicyForOccurrence(t.scheduleOccurrenceId) !== "auto-on-conclusion") return;
    // A concluded run that DID open a pull request has to carry it, and this is the only
    // chance to record one: `completableByMerge` excludes `done`, so once this row is
    // terminal the merge reconciler will never revisit it, and a later merge has nowhere
    // to write itself. Without this the ordinary `retired` case - a review-only artifact
    // that still opened a PR for its diff - lands a `done` task pointing at nothing.
    //
    // Read from the same bindings every merge path reads, so the url on the card is the
    // one those paths would have recorded. Absent for the `empty` case by construction,
    // which is the case with no pull request to name.
    const pr = primaryRepoPrForTask(t.id).prUrl;
    // The live link also covers creation before polling has bound the PR to the task.
    if (t.kind === "chat" && (pr || this.registry.getSession(sessionId)?.prUrl)) return;
    this.completeInBackground(t.id, {
      outcome: missionRunOutcome(decision),
      ...(pr ? { outcomeUrl: pr } : {}),
      satisfyDependents: false,
      requireStopped: false,
      confirmIncompleteScout: false,
      inferredFrom: null,
      // The other half of the boundary, written in the same transaction as the `done` row.
      closeSessionId: sessionId,
    });
    // AWAITED, and aimed at THIS run's own closure rather than routed through the shared sweep.
    //
    // The point of awaiting is a guarantee about one session: the agent is asked to stop before
    // the request that concluded it returns, so no interval opens in which the run is over, the
    // card is still up, and nothing has begun closing it. That is the interval the reported
    // failure lived in.
    //
    // The whole-table sweep cannot carry that guarantee, and it took a review to see why. It is
    // mutex-guarded, so a pass already in flight - a retry, the zero-delay pass `session_remove`
    // kicks, another mission concluding in the same tick - makes this call return having asked
    // nobody, deferring the ask to whenever that other pass finishes. And when it does run, it
    // walks every owed row, so this request would wait out the stop budget of closures that have
    // nothing to do with it.
    //
    // Settling one row directly costs the ordinary case nothing and can at worst duplicate an
    // attempt a concurrent sweep is already making. That is harmless in every arm: the
    // supervisor dedupes a stop it is already running, a repeated terminal kill is idempotent,
    // `beginEviction` keeps the deadline it already had, and the only visible cost is an inflated
    // attempt count on a row that is being closed anyway.
    //
    // Only when the session is actually here. Absence is what CLOSES a closure, and a session
    // this daemon has not observed yet is not an absent one - that judgement belongs to the
    // sweep, behind the discovery gate.
    try {
      const episode = episodeForTask(t);
      if (episode?.state === "ending" && this.registry.getSession(sessionId)) await this.sweepManagedEpisode(episode);
      const owed = getTaskSessionClosure(t.id);
      if (owed && this.registry.getSession(sessionId)) {
        await this.settleMissionSessionClosure(owed);
      }
    } catch (error) {
      // The closure is durable, so a first attempt that could not even be made costs nothing
      // but time: the row is still owed and the sweep will come back to it. What must not
      // happen is this failing the request that reported the verdict, which has already
      // committed the durable consumption behind it.
      console.warn(`[mission] could not begin closing session ${sessionId}:`, error);
    }
    // Keep the cadence armed for whatever remains owed, including asynchronous completion.
    //
    // Inside the same guard as the settle above: reading the ledger is the very thing that
    // fails when the ledger is what is broken, and this must not be the throw that escapes a
    // route which has already committed its durable consumption.
    try {
      if (listTaskSessionClosures().length > 0) this.scheduleMissionSessionClosureSweep();
    } catch (error) {
      console.warn(`[mission] could not arm the closure sweep for ${sessionId}:`, error);
    }
  }

  /**
   * Ask the sweep to run, once, after `delayMs`.
   *
   * A `setTimeout` chain rather than a `setInterval`, for the reason `startScheduleManager` is
   * one: the next sleep is scheduled from the END of a pass, so a pass that waits on a driver
   * stop cannot have a second one started on top of it. Unref'd, so an owed closure never holds
   * the process open - it is durable, and the next daemon picks it up.
   *
   * Nothing schedules itself while the ledger is empty, which is why every test that never
   * concludes a mission run pays nothing for this.
   *
   * An EARLIER request replaces a later one, which is not a refinement - it is the difference
   * between confirming a closure now and confirming it a retry interval from now. `session_remove`
   * asks for zero, and it is the one signal that can actually settle a row; dropping it because
   * a routine ten-second retry was already pending would leave the ledger claiming a live agent
   * that the registry has just deleted, and the operator reading that.
   */
  private scheduleMissionSessionClosureSweep(
    delayMs: number = MISSION_SESSION_CLOSURE_RETRY_MS,
  ): void {
    if (this.closuresStopped) return;
    const dueAt = Date.now() + delayMs;
    if (this.closureTimer) {
      if (this.closureDueAt !== null && this.closureDueAt <= dueAt) return;
      clearTimeout(this.closureTimer);
    }
    this.closureDueAt = dueAt;
    this.closureTimer = unref(setTimeout(() => {
      this.closureTimer = null;
      this.closureDueAt = null;
      void this.sweepMissionSessionClosures();
    }, delayMs));
  }

  /** Stop scheduling closure sweeps. Owed closures stay in SQLite for the next daemon. */
  stopMissionSessionClosures(): void {
    this.closuresStopped = true;
    if (this.closureTimer) clearTimeout(this.closureTimer);
    this.closureTimer = null;
    this.closureDueAt = null;
  }

  /** Detach producers before draining their work. Durable obligations resume on next start. */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopMissionSessionClosures();
    this.stackReadiness.stop();
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe();
    this.stopping = Promise.all(this.publicationSettlements.values())
      .then(() => this.settleWorktreeReturns());
    return this.stopping;
  }

  /**
   * One pass over every owed closure, and the reschedule that keeps the guarantee alive.
   *
   * Exported to the daemon only through the timer and the two registry signals that kick it;
   * it is public for the tests, which drive it directly rather than waiting out a real cadence.
   *
   * Gated on the first COMPLETED discovery sweep, and that gate is the whole of restart
   * recovery. Before it, a session missing from the registry has not been observed to be gone -
   * the process table has not been read yet - and clearing a row there would abandon exactly
   * the closure a restart exists to resume.
   */
  async sweepMissionSessionClosures(): Promise<void> {
    if (this.stopping) return;
    const managed = activeManagedEpisodes().filter(episode => episode.state === "ending" || episode.receipt);
    // A live, exactly bound target can be stopped immediately. Only absence needs a completed inventory.
    if (!this.completedInitialSessionSweep && !managed.some(e =>
      e.state === "ending" && this.registry.getSession(e.sessionId)?.managedEpisode?.id === e.id)) return;
    const attempts = managed.map(episode => this.sweepManagedEpisode(episode));
    // The legacy pass rearms the timer independently of any outstanding managed stop.
    await Promise.all([this.sweepLegacySessionClosures(), ...attempts]);
  }

  private sweepLegacySessionClosures(): Promise<void> {
    // A pass asked for while one is already running is REMEMBERED rather than dropped, and
    // that is not tidiness. The urgent caller is `interceptWorkOnClosingSession`: an agent we
    // are closing has started working, and the answer must not be "in up to ten seconds".
    // Dropping the request left exactly that, because the running pass then rescheduled on
    // the ordinary retry interval and the news that a turn had started was already gone.
    if (this.legacyClosureSweep) {
      this.sweepUrgentlyRequested = true;
      return Promise.resolve();
    }
    // Publish ownership before a stop callback can synchronously re-enter this boundary.
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const sweep = new Promise<void>((done, failed) => { resolve = done; reject = failed; });
    this.legacyClosureSweep = sweep;
    void this.runLegacySessionClosureSweep().then(resolve, reject);
    return sweep;
  }

  async managedRuntimeDepartureBlocker(episode: ManagedEpisode, reason: string): Promise<string | null> {
    let detail = "";
    const departed = await runtimeDeparted(episode, this.startupDeps.processSnapshot, ({pid, startMs}) => {
      const started = startMs > 0 ? ` (started ${new Date(startMs).toISOString()})` : "";
      detail = `. PID ${pid}${started} could belong to the previous SDK runtime. If the service owner identifies it as their process, they can start a replacement and retire the old process. Then retry from history.`;
    }, this.startupDeps.processLaunchOrigins);
    return departed ? null : reason + detail;
  }

  /** `reason` is kept on the task's outcome after the disposition, for an end no person confirmed. */
  async completeManagedEpisode(id: string, expected: EndManagedEpisode, cancelWorkflow?: (runId: string, requestId: string) => void, reason?: string):
    Promise<{ok: true} | {ok: false; reason: "missing" | "conflict"; error: string}> {
    const episode = managedEpisode(id);
    if (!episode || episode.refusal) return {ok: false, reason: "missing", error: "Unknown managed episode"};
    if (episode.sessionId !== expected.expectedSessionId)
      return {ok: false, reason: "conflict", error: "The session changed. Review the current session before completing."};
    if (episode.taskId !== expected.expectedTaskId)
      return {ok: false, reason: "conflict", error: "The task binding changed. Review the current task before completing."};
    if (managedEndDisposition(episode) !== expected.expectedDisposition)
      return {ok: false, reason: "conflict", error: "Delivery changed. Review the updated outcome before completing."};
    const current = this.registry.getSession(episode.sessionId);
    if ((current && current.managedEpisode?.id !== id) || transferForSource(episode.sessionId))
      return {ok: false, reason: "conflict", error: "The session binding changed or is transferring"};
    const hibernated = hibernatedTaskOwningAny({ taskId: episode.taskId, paths: episode.checkouts });
    if (hibernated) return { ok: false, reason: "conflict", error: hibernatedWorktreeRefusal(hibernated) };

    const change = endManagedEpisode(episode.id, reason);
    if (episode.taskId) this.autoCompleted.delete(episode.taskId);
    if (change) this.registry.publishPersistedTask(change.updated, change.displaced);
    try {
      for (const run of this.registry.workflowRunSummaries()) {
        if (run.sessionId === episode.sessionId && run.noteKey === episode.source.agentSessionId && activeWorkflowOwnsSession([run])) {
          cancelWorkflow?.(run.id, "managed-end-" + episode.id);
        }
      }
      await this.sweepManagedEpisode(managedEpisode(episode.id)!);
      return {ok: true};
    } finally {
      this.scheduleMissionSessionClosureSweep();
    }
  }

  async finishManagedEpisodeLaunch(id: string, receipt: string): Promise<void> {
    joinEpisodeLauncher(id, receipt);
    const episode = managedEpisode(id);
    if (episode) {
      await this.sweepManagedEpisode(episode);
      if (episode.receipt || episode.state === "ending") this.scheduleMissionSessionClosureSweep();
    }
  }

  /** A retry and a periodic sweep join just this episode's outstanding stop. */
  private sweepManagedEpisode(episode: ManagedEpisode): Promise<void> {
    if (this.stopping) return Promise.resolve();
    const pending = this.managedShutdowns.get(episode.id);
    if (pending) return pending;
    try {
      reconcileManagedReceipt(episode);
    } catch (error) {
      console.warn("[managed episode] receipt held", episode.id, error);
      return Promise.resolve();
    }
    if (episode.state !== "ending") return Promise.resolve();

    // Publish the promise before the stop callback can re-enter the sweep.
    const sweep = Promise.resolve().then(() => this.settleManagedShutdown(episode))
      .catch(error => { console.warn("[managed episode] shutdown held", episode.id, error); })
      .finally(() => this.managedShutdowns.delete(episode.id));
    this.managedShutdowns.set(episode.id, sweep);
    return sweep;
  }

  private async settleManagedShutdown(e: ManagedEpisode): Promise<void> {
    const target = this.registry.getSession(e.sessionId);
    if (target) {
      if (activeWorkflowOwnsSession(this.registry.workflowRunSummaries().filter(run => run.sessionId === target.id))) {
        holdManagedShutdown(e.id, "Workflow still owns this session");
      } else if (target.managedEpisode?.id === e.id && target.state !== "exited") {
        const result = await this.stopWithinBudget(target);
        if (!result.ok) holdManagedShutdown(e.id, result.error ?? "Runtime stop failed");
      }
      return;
    }
    if (!this.completedInitialSessionSweep) return;
    const held = managedEpisode(e.id);
    if (held?.receipt) {
      const waiting = await settleAbandonedManagedReceipt(held, this.startupDeps.processSnapshot);
      if (waiting) {
        holdManagedShutdown(e.id, waiting);
        return;
      }
    }
    const reason = "Runtime departure has not been verified";
    const blocker = this.supervisor?.handleFor(e.sessionId) ? reason : await this.managedRuntimeDepartureBlocker(e, reason);
    if (blocker) {
      holdManagedShutdown(e.id, blocker);
      return;
    }
    const task = e.taskId ? getDurableTask(e.taskId) : undefined;
    if (task && e.checkouts.length) {
      const blocked = await this.backgroundWorktreeOccupancyBlocker(task) ?? this.trackedWorktreeUseBlocker(task);
      if (blocked) { holdManagedShutdown(e.id, blocked); return; }
    }
    if (!this.registry.getSession(e.sessionId)) confirmManagedShutdown(e.id, e.sessionId);
  }

  private async runLegacySessionClosureSweep(): Promise<void> {
    try {
      const legacy = this.completedInitialSessionSweep ? listTaskSessionClosures() : [];
      const legacyAttempts = legacy.map(async row => {
        try {
          await this.settleMissionSessionClosure(row);
        } catch (error) {
          console.warn(`[mission] could not close session ${row.sessionId}:`, error);
        }
      });
      await Promise.all(legacyAttempts);
    } finally {
      this.legacyClosureSweep = null;
      const urgent = this.sweepUrgentlyRequested;
      this.sweepUrgentlyRequested = false;
      if (listTaskSessionClosures().length > 0 || activeManagedEpisodes().some(e => e.state === "ending" || e.receipt)) {
        this.scheduleMissionSessionClosureSweep(urgent ? 0 : MISSION_SESSION_CLOSURE_RETRY_MS);
      }
    }
  }

  /**
   * Settle one owed closure: drop it, confirm it, or try again.
   *
   * The order of the three questions is the correctness argument.
   *
   *  - **Is it still ours?** A task that was removed, rescheduled, or handed to another session
   *    is not a closure this ledger can act on, and holding the row would let a later sweep
   *    kill an agent that is legitimately working. Dropped without a stop.
   *  - **Are the session and runtime gone?** Only observed absence closes a row. `stopSession`
   *    answering ok is a request that was serviced, not an agent that has left - the registry
   *    lingers an exited session before removing it, a terminal kill can be refused by the
   *    multiplexer after the write, and a driver can throw on the way down. So absence is
   *    observed rather than inferred, which is what "if closure cannot be confirmed, retry"
   *    actually requires.
   *  - **Otherwise, stop it again** - and, past `MISSION_SESSION_CLOSURE_ESCALATE_MS`, also retire
   *    its registry entry. Asking is not a guarantee: a multiplexer can refuse a kill, and
   *    a driver can accept a stop and then not go. Retrying a refused request until the heat
   *    death of the fleet is not "the session is removed within four minutes", it is a promise
   *    the daemon never keeps, so the last resort goes through `Registry.beginEviction` - the
   *    one producer of `session_remove` - and the refusal stays on the record.
   *
   * Every attempt is counted, and a refusal - or a stop that was accepted and did not take -
   * is recorded as a bounded sentence that reaches the operator through the task's
   * automatic-cleanup summary for as long as the closure is outstanding.
   *
   * Worktree return is queued only after absence is confirmed. Archives and provider safety
   * remain independent gates, so a refused return never reopens the completed task.
   */
  private async settleMissionSessionClosure(row: TaskSessionClosureRow): Promise<void> {
    // SQLite, not `registry.getTask`. The in-memory task map is BOUNDED and evicts terminal
    // rows (see `pruneTerminalTasks`), so a mission task that finished a while ago is exactly
    // the one this would fail to find - and "not in memory" would then be read as "no longer
    // ours" and drop a closure that is still owed, silently, for the runs that waited longest.
    const task = getDurableTask(row.taskId);
    if (!task || task.status !== "done" || task.sessionId !== row.sessionId) {
      this.dropMissionSessionClosure(row.taskId);
      return;
    }
    const session = this.registry.getSession(row.sessionId);
    let target = this.registry.missionSessionClosureTarget(row.sessionId);
    if (target?.runtime === "sdk" && !this.supervisor?.handleFor(row.sessionId)) {
      this.registry.forgetMissionSessionClosureTarget(row.sessionId);
      target = session;
    }
    if (!target) {
      this.dropMissionSessionClosure(row.taskId);
      return;
    }
    // Already on its way out - the stop landed and the registry is lingering the card before
    // it removes it. Asking again would be answered "this session has no live embedded driver"
    // and recorded as a refusal, which is a sentence about our own timing rather than about
    // anything the operator could act on. Wait for `session_remove`, which is due in seconds.
    if (target.state === "exited" && row.retiredAt === null &&
        Date.now() < row.requestedAt + MISSION_SESSION_CLOSURE_ESCALATE_MS) return;
    if (target.runtime === "sdk" && !this.supervisor?.handleFor(row.sessionId)) return;
    const stopped = await this.stopWithinBudget(target);
    const now = Date.now();
    const overdue = now >= row.requestedAt + MISSION_SESSION_CLOSURE_ESCALATE_MS;
    // A stop this pass ACCEPTED, on a session that is still here well past the point one should
    // have taken, is its own kind of refusal and is recorded as one. Without this the summary
    // would go quiet for exactly the case it is most needed on - a driver that says yes and
    // does nothing - because there was no error to publish.
    const refusal = stopped.ok
      ? (overdue ? "the agent accepted the stop and did not leave" : null)
      : closureRefusal(stopped);
    recordTaskSessionClosureAttempt(row.taskId, now, refusal);
    // The summary only says anything once an attempt has been refused or the guarantee has
    // passed, so the ordinary close publishes nothing and a stuck one publishes on every pass.
    this.registry.refreshTaskAutomaticCleanup(row.taskId);
    if (!overdue) return;
    // `stopSession` may have awaited a driver all the way down, so ask the registry again
    // rather than escalating against the session as it looked before the stop.
    if (!this.registry.retireConcludedMissionSession(row.taskId, row.sessionId)) return;
    this.registry.refreshTaskAutomaticCleanup(row.taskId);
    console.warn(
      `[mission] task ${row.taskId}: session ${row.sessionId} would not close after ` +
        `${row.attempts + 1} attempts (${refusal ?? "no reason recorded"}) - retiring it to keep ` +
        "the mission's completion boundary. Runtime cleanup remains owed until confirmed, " +
        "and the task stays done.",
    );
  }

  /**
   * Cut short a turn that started on a session Mission Control has already finished with.
   *
   * `promptResourceBlockerForSession` refuses every prompt this daemon would DELIVER, and that
   * is the whole of what a delivery boundary can promise. It is not the whole of what happens:
   * a person can type straight into the pane, and the agent's own harness accepts that prompt
   * and fires `UserPromptSubmit` without asking us. That is not a hypothetical - it is the
   * reported failure, where a concluded mission run took a prompt thirty-five minutes after
   * its conclusion and finished another whole generation six minutes later.
   *
   * So the transition itself is treated as the signal it is: an agent we are in the middle of
   * closing has started working again, and the closure that was going to happen on its next
   * ten-second tick happens NOW instead. What this can honestly promise is bounded and worth
   * stating - a prompt already accepted by the agent's own harness cannot be un-accepted, so
   * the guarantee is that the turn does not get to run, not that the keystroke never landed.
   *
   * Costs one indexed lookup on a normally-empty table, and only for a session that has just
   * gone to work.
   */
  private interceptWorkOnClosingSession(s: Session): void {
    if (s.state !== "working") return;
    if (!taskSessionClosureForSession(s.id)) return;
    this.scheduleMissionSessionClosureSweep(0);
  }

  /**
   * Ask a session to stop, and stop waiting after `MISSION_SESSION_CLOSURE_STOP_TIMEOUT_MS`.
   *
   * A timed-out attempt is reported as a REFUSAL rather than a success, which is the honest
   * reading and also the useful one: the sweep goes on to count it, publish it, and - once the
   * escalation instant has passed - retire the session itself. Retirement goes through the
   * registry and needs nothing from the driver, so it works precisely when the driver is the
   * thing that is stuck.
   *
   * The losing promise is left running with its rejection absorbed. There is no cancellation
   * to reach for - neither a driver's `stop()` nor a multiplexer kill takes an abort signal -
   * so the choice is between waiting for ever and letting it finish unobserved. A stop that
   * eventually lands is harmless: the session leaves, `session_remove` confirms the closure,
   * and the ledger row is cleared by the pass that sees the absence.
   */
  private async stopWithinBudget(session: Session): Promise<ActionResult> {
    // Keep the SDK card truthfully unavailable while its ordinary stop/pump drain runs.
    // requestStop and stopSession join the supervisor's same deduplicated stop promise.
    // A retired card can already be exited or absent while its driver still owes cleanup.
    // Presentation refusal must not prevent stopSession from retrying that live handle.
    if (session.runtime === "sdk") this.supervisor?.requestStop(session.id, { endRemoteControl: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<ActionResult>((resolve) => {
      timer = unref(setTimeout(
        () => resolve({ ok: false, error: "the stop did not answer within its budget" }),
        MISSION_SESSION_CLOSURE_STOP_TIMEOUT_MS,
      ));
    });
    const attempt = stopSession(session, this.supervisor, this.closeMergedSessionDeps.kill, this.pause)
      .catch((error: unknown): ActionResult => ({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }));
    try {
      return await Promise.race([attempt, budget]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Close the ledger on a task that no longer owes a session, and refresh what a browser reads. */
  private dropMissionSessionClosure(taskId: string): void {
    const row = getTaskSessionClosure(taskId);
    if (row) this.registry.forgetMissionSessionClosureTarget(row.sessionId);
    clearTaskSessionClosure(taskId);
    this.registry.refreshTaskAutomaticCleanup(taskId);
  }

  /**
   * Put back a task this class concluded, when its agent turns out to be working again.
   *
   * The honest answer to the one thing an idle agent cannot tell us. Concluding on
   * idleness is what makes a shipped agent reusable at all, but idleness is not proof
   * the work is over - the operator may simply not have typed yet. Landing an
   * intermediate pull request, reading the diff, and then saying "now do the follow-up"
   * is an ordinary sequence, and it produces a terminal task while its agent works on.
   *
   * Rather than guess for longer before concluding - every fixed window is outrunnable,
   * which is what the timer this replaced got wrong - the conclusion is simply undone
   * once the agent contradicts it. The evidence is unambiguous and it is the agent's
   * own: it is working again on the very task we called finished.
   *
   * Only inferred completions are reversible. Managed episodes retain the inferred completion
   * timestamp through restart and adoption. Other sessions use the in-memory marker.
   *
   * It has to be the agent working on THAT task, not merely the same agent - and it is,
   * without a clause of its own. A session runs tasks serially, so once it has taken
   * another task the agent typing again is typing at the NEW one; reopening the finished
   * row there would double-book it. What rules that out is the exclusive pointer rather
   * than a guard here: claiming the next task moves `sessionId` off the completed row
   * (`upsertTask`), so the `find` below no longer matches it, and the `task_upsert`
   * listener in the constructor drops it from `autoCompleted` on that same write. Two
   * independent reasons, both structural. A guard was tried and removed as dead code -
   * it could not be made to fire. Pinned by `task-multi-session.test.ts`, which is what
   * would catch a future writer of the pointer that skipped `upsertTask`.
   */
  private reopenIfWorkResumed(s: Session): void {
    if (s.state !== "working") return;
    const task = this.registry.listTasks().find(task => task.sessionId === s.id && task.status === "done");
    if (!task) return;
    const episode = episodeForTask(task);
    if (episode) {
      if (episode.disposition || episode.deliveryOutcome || !task.completedAt || episode.provisionalCompletedAt !== task.completedAt) return;
    } else if (this.autoCompleted.get(task.id) !== s.id) return;
    const updated: Task = {...task, status: "running", outcome: null, outcomeUrl: null, completedAt: null, updatedAt: Date.now()};
    this.autoCompleted.delete(task.id);
    if (episode) {
      const displaced = inTransaction(() => {
        recordProvisionalCompletion(episode.id, null);
        return dbUpsertTask(updated);
      });
      this.registry.publishPersistedTask(updated, displaced);
    } else this.registry.upsertTask(updated);
  }

  /**
   * The newest pull request any of this task's work episodes produced, if one was observed
   * merged - or null.
   *
   * The durable-record contract: a merge on ANY of this task's episodes is durable
   * completion evidence, and the session's CURRENT episode is irrelevant to the
   * session-independent consumers. They wait for a live `running`/`dispatching` turn to
   * disappear, while already-concluded `failed`/`cancelled` rows need no liveness gate.
   * Read from `task_work_episode_bindings` AND `historical_task_work_episode_bindings`, both
   * stamped by `markWorkEpisodeMerged` at the moment the merge is seen. That is the durable
   * acknowledgement the settle needs: it survives a restart, it cannot be outrun by a
   * prompt arriving later, and unlike a timer it is a FACT rather than an inference.
   *
   * This reverses the earlier "current binding only" rule deliberately (adopted plan
   * decision). That rule read only the current binding so that a task whose episode rolled
   * over after its merge stayed `failed` - the reasoning being the agent was handed more
   * work and then vanished mid-flight. Its consumers, `agentWentAway` and
   * `reconcileMergedTasks`, only use this to conclude a `running`/`dispatching` task once
   * the session is GONE, so there is no "more work" in progress to strand; the reconciler
   * also upgrades already-concluded `failed`/`cancelled` rows. Reporting any of those as a
   * stopped blocker strands every dependent for work that shipped. When several episodes
   * merged (a fix-forward task can open more than one PR), the NEWEST `mergedAt` is the
   * outcome to display.
   */
  private mergedPrFor(taskId: string): string | null {
    const current = taskWorkEpisodeForTask(taskId);
    const candidates = [
      ...(current ? [current] : []),
      ...historicalTaskWorkEpisodeBindingsForTask(taskId),
    ];
    let best: { mergedAt: number; prUrl: string } | null = null;
    for (const binding of candidates) {
      if (binding.mergedAt === null || !binding.prUrl) continue;
      if (best === null || binding.mergedAt > best.mergedAt) {
        best = { mergedAt: binding.mergedAt, prUrl: binding.prUrl };
      }
    }
    return best?.prUrl ?? null;
  }

  /**
   * The adopted all-merged quorum for one MULTI-repo task: has every repository it changed
   * had its pull request merged?
   *
   * The facts are gathered here and the RULE lives in `@shared/task-repos.ts`, which is the
   * whole point of that module: per-repo review runs decide what to review from the same
   * changed-set predicate, and two implementations of "changed" would eventually disagree
   * about whether a repository's work had shipped.
   *
   * Read from durable state rather than from the in-memory row, deliberately. The projection
   * onto `Task.extraRepos` exists for surfaces; a completion is irreversible, so it asks the
   * tables. Heads come from the poller's sweep - a worktree nobody has looked at yet reads as
   * "unknown" and HOLDS, which is what stops a restart completing a task on one merged
   * sibling before anything has looked at the others.
   */
  private mergeQuorumFor(t: Task): QuorumVerdict {
    const primary = primaryRepoPrForTask(t.id);
    const task = { ...t, extraRepos: taskReposFor(t.id) };
    const changes = [taskWorkEpisodeForTask(t.id), ...historicalTaskWorkEpisodeBindingsForTask(t.id)]
      .flatMap(binding => binding?.repoChanges ?? []);
    return taskMergeQuorum(task, (ref) => {
      const entry = ref.role === "primary" ? null : task.extraRepos[ref.position - 1];
      return {
        prUrl: entry ? entry.prUrl : primary.prUrl,
        mergedAt: entry ? entry.mergedAt : primary.mergedAt,
        headSha: this.registry.worktreeHead(ref.worktreePath),
        retainedChange: ref.worktreePath === null
          ? changes.some(v => v.repoRoot === ref.repoRoot && v.verdict === "changed") ? "changed"
            : changes.some(v => v.repoRoot === ref.repoRoot && v.verdict === "unknown") ? "unknown"
              : changes.some(v => v.repoRoot === ref.repoRoot) ? "unchanged" : "unknown"
          : undefined,
      };
    });
  }

  /**
   * The outcome a merged pull request records for this task, or null while it is not over.
   *
   * The single fork between the one-repo world and the many-repo one, and single-repo takes
   * the branch it always took: `mergedPrFor`, unchanged, so every existing rule about which
   * merge counts and which status a merge upgrades is untouched for the tasks that are
   * nearly all of them.
   *
   * A multi-repo task instead asks the quorum, and `outcome` then names EVERY pull request
   * that landed, in repo order. `outcomeUrl` stays the primary's, which is what every
   * existing consumer of that field means by it - falling back to the first merged only when
   * the primary repository was not one of the ones that changed.
   */
  private mergeOutcomeFor(t: Task): { outcome: string; url: string } | null {
    // A stacked pull request this task's session also opened is still open, or the stack's base
    // is disputed with another task: part of the work has not landed or owes an operator's
    // decision, so no merge is yet the task's outcome (#1955).
    if (stackHoldsTaskCompletion(t.id)) return null;
    const merged = this.mergedPrFor(t.id);
    if (t.extraRepos.length === 0) {
      return merged ? { outcome: `merged ${merged}`, url: merged } : null;
    }
    const quorum = this.mergeQuorumFor(t);
    return quorum.satisfied ? quorumOutcome(quorum, merged) : null;
  }

  /**
   * Did the episode this agent is on right now actually ship something?
   *
   * The generalisation of the single-repo rule this used to be spelled as - "the current
   * binding's own pull request merged" - to a task with several. It is what keeps a LIVE
   * agent's intermediate merge from concluding work it is still in the middle of: evidence
   * from an episode the task has already rolled past is enough for a departed agent
   * (`mergedPrFor` reads it) and deliberately not enough here.
   *
   * The primary's merge lives on the binding; a secondary's lives on the episode's own row,
   * and either one counts. Requiring the PRIMARY's specifically is the bug this replaced.
   */
  private currentEpisodeLanded(t: Task, binding: TaskWorkEpisodeBinding): boolean {
    if (binding.mergedAt !== null && binding.prUrl) return true;
    if (t.extraRepos.length === 0) return false;
    return workEpisodeRepoPrsForTask(t.id).some(
      (row) => row.episodeId === binding.episodeId && row.mergedAt !== null,
    );
  }

  /** The outcome to record for a task settled while its agent is still here and idle. */
  private liveEpisodeOutcome(
    t: Task,
    binding: TaskWorkEpisodeBinding,
  ): { outcome: string; url: string } | null {
    if (stackHoldsTaskCompletion(t.id)) return null;
    if (t.extraRepos.length === 0) {
      return binding.prUrl && binding.mergedAt !== null
        ? { outcome: `merged ${binding.prUrl}`, url: binding.prUrl }
        : null;
    }
    const quorum = this.mergeQuorumFor(t);
    return quorum.satisfied ? quorumOutcome(quorum, binding.prUrl) : null;
  }

  /**
   * Complete every task whose durable record shows a merged pull request, whatever became
   * of the session that produced it.
   *
   * The single owner of pull-request-driven completion, and the answer to the requirement
   * the two session-shaped paths could not reach between them: `settleIfEpisodeFinished`
   * needs an agent that is here and idle, `agentWentAway` needs the exact moment one is
   * evicted. A task whose agent was killed while the daemon was down, or whose merge only
   * happened days after everyone stopped looking, met neither - and sat behind a `stopped`
   * blocker holding up every dependent for work that had shipped.
   *
   * Three rules, each load-bearing:
   *
   *  - **A live agent is left to the narrower path.** While the session that owns a
   *    `running` task is still on the process table, the merge is not necessarily its
   *    outcome: an agent routinely lands an intermediate pull request and carries on, so
   *    only `settleIfEpisodeFinished`'s idle-and-still-on-that-episode evidence may
   *    conclude it, and that conclusion stays reversible. This path is what happens
   *    afterwards, when there is no turn left to interrupt.
   *  - **`failed` and `cancelled` are upgraded**, per `completableByMerge`. Those statuses
   *    record what was concluded before anyone could see the pull request merge, and a
   *    merge is evidence that outranks it. `complete` clears the error, records the pull
   *    request as the outcome, and keeps the worktree and terminal home for the operator's
   *    confirmed Clean up - freeing a checkout stays a human's click.
   *  - **The completion is NOT registered in `autoCompleted`.** `reopenIfWorkResumed`
   *    exists to reverse an inference drawn from idleness; this one is drawn from a merged
   *    pull request. An agent typing again must not resurrect a task whose work landed.
   *
   * `satisfyDependents` is on for the same reason `satisfyDeclaredEdgesTo` writes on the
   * edge: terminal rows are eventually pruned, so a completion recorded only in this task's
   * row stops being readable and every dependent silently re-blocks.
   *
   * Done sources with unresolved dependents are revisited for edge repair only. Their
   * outcome, completion time, writeback and cleanup obligations are never replayed.
   */
  reconcileMergedTasks(): void {
    // Completing re-enters here: `complete` upserts, which resyncs the bound session, which
    // emits `session_upsert`, which this class listens to. The inner pass would re-scan the
    // same rows the outer loop is still walking, so it is refused and the outer pass simply
    // carries on to them.
    if (this.reconcilingMergedTasks) return;
    this.reconcilingMergedTasks = true;
    try {
      for (const source of this.registry.completedDependencySources()) {
        const outcome = this.mergeOutcomeFor(source);
        if (outcome) this.satisfyDeclaredEdgesTo(source.id, Date.now(), outcome.url, true);
      }
      for (const { id } of this.registry.listTasks()) {
        // Re-read rather than trusting the snapshot: a completion mid-loop can settle
        // another row through that same re-entrancy, and can evict a terminal one entirely.
        const t = this.registry.getTask(id);
        if (!t || !completableByMerge(t.status)) continue;
        if (t.kind === "chat" || providerOwnsTaskCompletion(t.kind)) continue;
        // A reschedule mid-teardown holds a cancelled/failed row it is about to re-file as
        // backlog. `complete` throws on that, and this runs inside event listeners and the
        // PR poller's reconciliation, where a throw abandons the rest of the sweep.
        if (this.reschedulingTasks.has(t.id)) continue;
        if (this.agentMayStillBeUndiscovered(t)) continue;
        if (this.agentIsStillHere(t)) continue;
        // The one fork: a single-repo task completes on its merge exactly as it always has,
        // a multi-repo one only once every repository it changed has landed.
        const outcome = this.mergeOutcomeFor(t);
        if (!outcome) continue;
        // A ship task still settles inside this iteration; a scout's settles once its archive
        // is verified, and a scout that has not submitted one is simply not completed by this
        // sweep. Either way the sweep is not abandoned, which is what the background form buys
        // over an `await` this synchronous, re-entrant loop could not take.
        this.completeInBackground(t.id, {
          outcome: outcome.outcome,
          outcomeUrl: outcome.url,
          satisfyDependents: true,
          requireStopped: false,
          confirmIncompleteScout: false,
          inferredFrom: null,
        });
      }
    } finally {
      this.reconcilingMergedTasks = false;
    }
  }

  /**
   * Before the first completed discovery sweep, an absent session map entry means the
   * process table has not been authoritatively observed, not that the task's agent is gone.
   */
  private agentMayStillBeUndiscovered(t: Task): boolean {
    return (
      !this.completedInitialSessionSweep &&
      isActiveTask(t.status)
    );
  }

  /**
   * Is the agent that was executing this task still on the process table?
   *
   * Only asked of live statuses: a `failed` or `cancelled` task may still name the session
   * it ran on (`cancel` leaves `sessionId` alone), and that agent being alive says nothing
   * about a status something already concluded.
   */
  private agentIsStillHere(t: Task): boolean {
    return (
      isActiveTask(t.status) &&
      t.sessionId !== null &&
      this.registry.getSession(t.sessionId) !== undefined
    );
  }

  /** Apply the operator's preference after either merge/idle event ordering completes. */
  private closeMergedSessionAfterCompletion(e: MergedSessionRef): void {
    // Managed completion owns durable closure and return, regardless of the assigned-agent
    // reuse preference. Do not race that owner with the older optional close path.
    const task = this.registry.getTask(e.taskId);
    if (task && (taskHasWorktrees(task) || episodeForTask(task))) return;
    if (!getShippingConfig().closeSessionAfterMerge) return;
    void this.closeMergedSession(e).catch((error: unknown) => {
      console.error("[merge] closing merged session failed:", e.taskId, error);
    });
  }

  /**
   * Close the agent of a task that was completed after its merge, and reclaim its
   * checkout if that is safe.
   *
   * Two separate judgements. Closing is allowed only while the session is still idle,
   * its task is already done, and it still owns this merged episode. The checkout-safety
   * probe awaits filesystem work, so all four facts are re-read afterwards; a follow-up
   * prompt during the probe reopens an inferred completion and cancels the close instead
   * of terminating a working agent.
   *
   * Reclaiming is not. A merge proves the COMMITTED work landed; it says nothing about
   * uncommitted edits or untracked files still sitting in that checkout, and `reclaim`
   * runs `git worktree remove --force` over them. So the tree is freed only when the same
   * `resetWouldDestroyWork` probe the assign path consults says there is nothing to lose,
   * and otherwise kept - the row stays visible with Clean up on it, exactly as a killed
   * session's does. That is the house rule holding: freeing a tree is the operator's call
   * whenever anything could be lost by it.
   */
  private async closeMergedSession(e: MergedSessionRef): Promise<void> {
    const session = this.registry.getSession(e.sessionId);
    if (!session) return;
    // Probed BEFORE the kill: the answer is about the checkout, and asking first keeps
    // the reason readable in the log even when the kill races the process away.
    const holding = await this.closeMergedSessionDeps.resetWouldDestroyWork(session);
    const currentSession = this.registry.getSession(e.sessionId);
    const currentTask = this.registry.getTask(e.taskId);
    const currentEpisode = this.registry.workEpisodeForSession(e.sessionId);
    if (
      !currentSession ||
      currentSession.state !== "idle" ||
      (currentSession.queue?.openCount ?? 0) > 0 ||
      currentTask?.sessionId !== e.sessionId ||
      currentEpisode?.episodeId !== e.episodeId ||
      currentTask.status !== "done" ||
      this.autoCompleted.get(e.taskId) !== e.sessionId
    ) {
      return;
    }
    const killed = await stopSession(
      currentSession,
      this.supervisor,
      this.closeMergedSessionDeps.kill,
      this.pause,
    );
    if (!killed.ok) {
      throw new Error(killed.error ?? "could not close the merged task's session");
    }
    if (holding !== null) {
      console.log(
        `[merge] task ${e.taskId}: session closed, checkout kept - ${holding}. ` +
          "Clean up on the task row frees it.",
      );
      return;
    }
    await this.reclaim(e.taskId);
  }

  list(): Task[] {
    return this.registry.listTasks();
  }

  /**
   * Settle every task bound to a session that is gone for good.
   *
   * A `running` task used to be reconciled ONLY on a daemon restart, so until this existed
   * a killed session left a row claiming to be executing - and holding a worktree and a
   * terminal home that nothing would ever offer to reclaim. The Foreman already had to
   * defend against exactly that (`inFlightTasks` re-reads the session list because such a
   * row "is a row nothing will ever move"), which treated the symptom at one reader while
   * every other reader - the board, the report, `agentIsFree` - still believed the row.
   *
   * EVERY row carrying the id, not the first one found: a terminal row may still name the
   * session it ran on, and `agentWentAway` is a no-op on those, so the loop costs nothing
   * and cannot miss the live one. It runs AFTER `reconcileMergedTasks` at both call sites,
   * which is the ordering that matters - completion by merge outranks "ended with no
   * outcome recorded", and `agentWentAway` keeps its own `mergedPrFor` check as the belt.
   */
  /**
   * Why a running task's agent is NOT provably gone, or null when it is. Read-only.
   *
   * Automatic worktree cleanup asks this of a running task whose pool slot no live session
   * works in. Session removal and the restart reconciliation settle such a task on their own;
   * this is for one neither reached. Every positive owner those paths respect is respected here:
   * a tracked or launching session, a live runtime, a transfer, a provider-owned completion,
   * hibernation, and a completion or recovery already in flight.
   */
  departedSessionBlocker(taskId: string): string | null {
    const task = this.registry.getTask(taskId);
    if (!task || task.status !== "running") return "the task is not running";
    if (!this.registry.sessionsObserved()) return "session discovery has not completed";
    if (providerOwnsTaskCompletion(task.kind)) return "a provider owns this task's completion";
    if (task.hibernation) return "the task is hibernated";
    if (this.completing.has(task.id) || this.pipelineRecoveries.has(task.id)) return "the task is already settling";
    if (transferForTask(task.id)) return "a session transfer still owns the task";
    // `agentWentAway` declines while a local plan's validation owns completion, so settling it
    // would report a settle that never happened. Checked here, before anything is called.
    if (localPlanRecoveryPending(this.registry, task, this.localPlanStore ? this.localPlanStore({ taskId: task.id }) : undefined)) return "a local plan's validation still owns the task's completion";
    // Departure is proved, never assumed: an answer that is missing or unknown blocks. The
    // proof names the agent (the task's recorded session), has the supervisor answer that the
    // task's embedded agent is not live (a definite false: null means it cannot tell), finds the
    // session in no tracked session, runtime or launch, and finds no embedded session for the
    // task live or able to resume. A terminal agent has no such answer; its departure is proved
    // by session removal, which settles the task itself.
    if (!this.supervisor) return "the embedded session supervisor is unavailable, so the agent's departure cannot be proved";
    const liveness = this.supervisor.taskLiveness(task.id);
    if (liveness === true) return "the task's agent is still live";
    if (liveness !== false) return "the supervisor cannot tell whether the task's agent is live, so its departure is not proved";
    if (!task.sessionId) return "the task records no session, so its agent's departure cannot be proved";
    if (this.registry.getSession(task.sessionId)) return "the task's session is still tracked";
    if (this.supervisor.handleFor(task.sessionId)) return "the task's session runtime is still present";
    if (this.registry.managedPipelineLaunch(task.sessionId)?.taskId === task.id) return "the task's session is still launching";
    const embedded = [getSdkSession(task.sessionId), ...listSdkSessions().filter((row) => row.taskId === task.id)];
    if (embedded.some((row) => row && (row.status === null || row.status === "hibernated" || sdkSessionIsLive(row)))) {
      return "an embedded session of the task may still resume";
    }
    return null;
  }

  /**
   * Settle a running task whose agent is provably gone, through the same `agentWentAway` that
   * session removal and restart reconciliation use: merged work reads `done`, anything else
   * `failed`, and the checkouts are kept for task worktree retention, whose proofs then decide
   * whether its pool slots go back. Returns the blocker instead when the departure is not proved.
   */
  settleDepartedTask(taskId: string): string | null {
    const blocker = this.departedSessionBlocker(taskId);
    if (blocker) return blocker;
    this.agentWentAway(this.registry.getTask(taskId)!);
    return null;
  }

  private reconcileTasksBoundTo(sessionId: string): void {
    for (const t of this.registry.listTasks()) {
      if (t.sessionId === sessionId) this.agentWentAway(t);
    }
  }

  /** The same reconciliation for a restart: whatever the first completed sweep did not find. */
  private reconcileTasksWithNoLiveSession(sessionlessAtStartup: ReadonlySet<Task>): void {
    for (const t of this.registry.listTasks()) {
      if (!t.sessionId) {
        // A running row can have lost its binding before the daemon stopped. Discovery
        // has now had a chance to rebind by cwd. Preserve other positive owners: SDK
        // restore, provider runs, and (inside agentWentAway) durable terminal transfers.
        // Dispatching is provisional and remains owned by dispatch/startup recovery.
        if (!sessionlessAtStartup.has(t) || t.status !== "running" || providerOwnsTaskCompletion(t.kind) ||
          this.supervisor?.taskLiveness(t.id) === true) continue;
        this.agentWentAway(t);
        continue;
      }
      if (this.registry.getSession(t.sessionId)) continue;
      // A managed Pipeline reserves its SDK id before the driver starts so its first MCP
      // call can prove which task launched it. A discovery sweep can complete inside that
      // launch window, when the task already names the id but the supervisor has not yet
      // registered the session. The registry's launch marker is the positive evidence that
      // this absence is provisional, not a host that vanished while the daemon was down.
      const launch = this.registry.managedPipelineLaunch(t.sessionId);
      if (launch?.taskId === t.id) continue;
      this.agentWentAway(t);
    }
  }

  /**
   * Settle a task whose terminal handoff stopped its agent and then could not open a home.
   *
   * The one narrow door into `agentWentAway` from outside the eviction path, and it exists
   * because that path cannot reach this case: the handoff clears `Task.sessionId` BEFORE
   * stopping the driver (so the ordinary stop does not settle a task that is merely
   * transferring), and when the spawn then fails there is no session left to bind to and no
   * `session_remove` anyone can key on. The task would sit `running` with no agent for ever,
   * and `rebindTaskAtCwd` cannot rescue it either - no terminal is ever going to appear in
   * that checkout.
   *
   * Routed through `agentWentAway` rather than writing a status here so this case inherits
   * its two rules rather than approximating them: work that MERGED still reads `done`, and
   * the worktree, branch and home are KEPT for the operator's confirmed Clean up.
   */
  settleAfterFailedHandoff(taskId: string): void {
    const t = this.registry.getTask(taskId);
    if (t) this.agentWentAway(t);
  }

  private rebindTaskAtCwd(session: Session): void {
    if (!session.cwd || session.state === "exited") return;
    const tasks = this.registry.listTasks();
    if (
      tasks.some(
        (task) =>
          task.sessionId === session.id &&
          isActiveTask(task.status),
      )
    ) return;
    const candidates = tasks.filter(
      (task) =>
        task.sessionId === null &&
        !transferForTask(task.id) &&
        task.worktreePath === session.cwd &&
        (!task.terminalResourceId?.startsWith("emulator:") ||
          terminalResourceIds(session).has(task.terminalResourceId)) &&
        task.status === "running",
    );
    if (candidates.length !== 1) return;
    const task = candidates[0]!;
    this.registry.upsertTask({ ...task, sessionId: session.id, updatedAt: Date.now() });
    this.registry.bindTaskToWorkEpisode(task.id, session.id);
  }

  /**
   * Mark one task's agent gone, KEEPING everything it holds.
   *
   * Deliberately not a teardown, and the asymmetry with `reconcileOnStartup` is the point:
   * that path reclaims because a row nobody can see leaks invisibly, while this one makes
   * the row visible the moment it happens - settled, resources intact, one confirmed Clean
   * up away from being freed. Tearing down here would run `git worktree remove --force`
   * seconds after a mis-aimed (k), which is the one thing `complete` already refuses to do
   * ("Mark done must not discard work"). Freeing a tree is the operator's call; saying the
   * agent is gone is ours.
   *
   * When no episode recorded a merge, `failed` is the least-wrong terminal state, and the
   * sentence is careful not to overclaim what it means. An agent that finished cleanly and
   * exited is indistinguishable here from one that crashed - the only thing observed is
   * that the session went away with no outcome recorded, so that is what it says. It is
   * also the status `reconcileOnStartup` already reaches for in the same situation, and
   * the one whose row carries the affordances this state wants: Retry when the tree is
   * gone, Clean up when it is not.
   */
  private agentWentAway(t: Task): void {
    if (transferForTask(t.id)) return;
    // Frozen local validation or its receipt still owns completion after the author leaves.
    if (localPlanRecoveryPending(this.registry, t, this.localPlanStore ? this.localPlanStore({ taskId: t.id }) : undefined)) return;
    this.autoCompleted.delete(t.id);
    if (providerOwnsTaskCompletion(t.kind)) {
      if (episodeForTask(t)) {
        const run = this.projectedPipelineRun(t);
        if (run?.group === "processed") this.settlePipelineTask(run);
        return;
      }
      if (isActiveTask(t.status)) this.pipelineHostWentAway(t);
      else if (t.sessionId !== null) {
        this.registry.upsertTask({ ...t, sessionId: null, updatedAt: Date.now() });
      }
      return;
    }
    if (!isActiveTask(t.status)) return;
    // The agent is gone AND its work landed, which is the one combination that means the
    // task finished rather than merely stopped. This is the boundary a later prompt
    // cannot outrun: while an agent is still being given work it is still here, so
    // nothing reaches this line; once it is gone, no prompt is coming. `failed` below
    // says "ended with no outcome recorded", and a merged pull request IS the outcome -
    // reporting it as a failure would strand every task declared to wait on this one
    // behind a `stopped` blocker, for work that shipped.
    // Disappearance keeps the normal failure/retention path for chats. A past PR is
    // dependency evidence, not permission to complete the chat and return its checkout.
    const outcome = t.kind === "chat" ? null : this.mergeOutcomeFor(t);
    if (outcome) {
      // A scout can refuse this: its pull request merged but no verified report was archived,
      // and `done` would claim a durable answer that does not exist. The agent is gone, so
      // the row still has to settle - it falls through to the same `failed` write, with a
      // sentence that says which of the two things went wrong. The archive itself is settled
      // separately by the exit reservation and by every cleanup guard.
      this.completeInBackground(
        t.id,
        {
          outcome: outcome.outcome,
          outcomeUrl: outcome.url,
          satisfyDependents: false,
          requireStopped: false,
          confirmIncompleteScout: false,
          inferredFrom: null,
        },
        (problems) => {
          const current = this.registry.getTask(t.id);
          if (current?.sessionId === t.sessionId && current.dispatchedAt === t.dispatchedAt) this.settleAgentGone(t.id, problems);
        },
      );
      return;
    }
    this.settleAgentGone(t.id, null, t.kind === "chat" ? null : this.stackedHoldReason(t));
  }

  /**
   * Why a task whose pull request merged is still waiting, when the reason is stacked pull
   * requests its own session opened beside it - or null. Shown as the task's error once the
   * agent is gone, so the operator sees exactly which pull requests are unowned and how to
   * release the task: the hold lifts on its own when they merge or close, and Mark done
   * resolves it now.
   */
  private stackedHoldReason(t: Task): string | null {
    const conflicts = stackOwnershipConflictsForTask(t.id);
    if (conflicts.length > 0) {
      const named = conflicts.map((conflict) => {
        const others = conflict.otherTaskIds.map((id) => {
          const other = this.registry.getTask(id) ?? getDurableTask(id);
          return other ? `"${other.title}"` : "another task";
        });
        return `${conflict.prUrl} (also tracked by ${others.join(", ")})`;
      });
      return `the agent's session ended while the base of the pull requests it stacked is also another task's own ` +
        `pull request: ${named.join("; ")}. Which task owns it is an operator decision, so its merges do not ` +
        "complete this task; Mark done resolves the stack hold for this task, and " +
        "work that depends on this task still waits for its selected episode's verified delivery";
    }
    const open = unresolvedSiblingPrsForTask(t.id);
    const merged = open.length > 0 ? this.mergedPrFor(t.id) : null;
    const undecided = stackDecisionPrsForTask(t.id);
    const decision = undecided.length > 0
      ? `. ${undecided.join(", ")} came from a branch not built on the task's own, so whether it belongs to this task is your decision`
      : "";
    if (merged === null) {
      // Nothing merged yet, but the session left a stack with an undecided pull request: say
      // so, rather than the generic "no outcome", so the decision it owes is visible.
      if (undecided.length === 0) return null;
      // Its siblings may already have closed: the undecided primary is then all that is open.
      const pending = open.length > 0 ? open.map((row) => row.prUrl) : undecided;
      return `the agent's session ended while pull requests it opened are still open: ` +
        `${pending.join(", ")}. The task completes when its work merges; ` +
        "Mark done resolves the stack hold now, and work that depends on this task still waits for " +
        "its selected episode's verified delivery" + decision;
    }
    return `the agent's session ended after ${merged} merged, while pull requests it also opened ` +
      `are still open: ${open.map((row) => row.prUrl).join(", ")}. The task completes when they merge or close; ` +
      "Mark done resolves the stack hold now, and work that depends on this task still waits for " +
      "its selected episode's verified delivery" + decision;
  }

  /** The exact projected provider run this task prebound, or null when it has not appeared. */
  private projectedPipelineRun(t: Task): PipelineRun | null {
    const link = t.pipelineRun;
    if (!link) return null;
    return this.registry.listPipelineRuns().find(
      (run) =>
        run.provider === link.provider &&
        run.repoRoot === link.repoRoot &&
        run.slug === link.slug,
    ) ?? null;
  }

  /** Reconcile a managed Engineer host that disappeared without claiming provider completion. */
  private pipelineHostWentAway(t: Task): void {
    const run = this.projectedPipelineRun(t);
    if (run) {
      if (run.group === "processed") {
        this.settlePipelineTask(run);
        return;
      }
      this.registry.upsertTask({
        ...t,
        sessionId: null,
        updatedAt: Date.now(),
      });
      return;
    }
    const expected = t.pipelineRun?.slug ? ` "${t.pipelineRun.slug}"` : "";
    this.registry.upsertTask({
      ...t,
      status: "failed",
      // The provider run this dispatch exists to create never appeared: it did not start.
      launchFailure: this.launchFailureFor(t),
      error: `the managed Agent SDK host ended before Conductor created pipeline run${expected}`,
      sessionId: null,
      updatedAt: Date.now(),
    });
  }

  /**
   * Write the terminal row for a task whose agent is gone, keeping everything it holds.
   *
   * Split out of `agentWentAway` because a scout reaches it a beat later - after its archive
   * refused the completion - and by then the row has to be re-read: a cancel or a fresh
   * dispatch may have landed inside that window, and resurrecting the old snapshot would put
   * a `failed` row over live work.
   */
  private settleAgentGone(taskId: string, scoutProblems: string[] | null, stackedHold: string | null = null): void {
    const t = this.registry.getTask(taskId);
    if (!t || episodeForTask(t)) return;
    if (!isActiveTask(t.status)) return;
    // The one telemetry call in this file, and it records a LIMIT rather than a result: this
    // row is about to be written `failed` because the agent went away, and a clean exit
    // cannot be distinguished from a crash. The marker is what makes the exported fact carry
    // `completion_evidence: missing` beside that status, so nothing downstream can present an
    // unknown ending as a measured correctness failure. Marked here, not in the observer,
    // because this is the only place that knows which of the two happened.
    noteTaskDeparture(taskId);
    const holdsResources = taskHasWorktrees(t) || Boolean(t.homeName);
    const now = Date.now();
    const kept = holdsResources
      ? " - use Clean up or re-dispatch for any retained worktrees"
      : "";
    this.registry.upsertTask({
      ...t,
      status: "failed",
      error: scoutProblems
        ? `the agent's session ended and this scout's report was not archived: ${scoutProblems.join("; ")}${kept}`
        : stackedHold
          ? `${stackedHold}${kept}`
          : `the agent's session ended with no outcome recorded${kept}`,
      // A synthetic id carries the pid and the process start time, so this one can never
      // name a running agent again.
      sessionId: null,
      updatedAt: now,
    });
  }

  get(id: string): Task | undefined {
    return this.registry.getTask(id);
  }

  /** Set only while `createVoicePracticeAgent` runs `create`, which is synchronous. */
  private creatingVoicePracticeAgent = false;

  /**
   * Create a voice practice agent: the one creator that may write the practice identity
   * (`isVoicePracticeTask`) and so a practice call sign. Called only by the practice start route;
   * `create` refuses both to every other creator, so a task that reads as a practice agent, and
   * answers to Echo or Nova, is one this made.
   */
  createVoicePracticeAgent(input: CreateTaskInput, manualDispatch?: symbol): Task {
    if (!isVoicePracticeTask({ labels: input.labels ?? [], title: input.title ?? "", intent: input.intent })) {
      throw new Error("createVoicePracticeAgent: the input does not carry the voice practice identity");
    }
    this.creatingVoicePracticeAgent = true;
    try {
      return this.create(input, undefined, manualDispatch);
    } finally {
      this.creatingVoicePracticeAgent = false;
    }
  }

  /**
   * Give an ordinary task that still holds a voice practice call sign from before the names were
   * reserved (`heldPracticeCallSign`) a fresh automatic one, chosen as a launch would choose it,
   * or none when no distinctive name is free. Never run on its own: the task keeps working under
   * the stored name, which it no longer answers to, until the operator asks for this from
   * Settings > Voice or the practice page, so no agent is renamed mid-work without them.
   */
  async replacePracticeCallSign(id: string): Promise<Ok & { task?: Task; from?: string; callSign?: string | null }> {
    const task = this.registry.getTask(id);
    if (!task) return { ok: false, error: "no such task" };
    const from = heldPracticeCallSign(task);
    if (!from) return { ok: false, error: `${task.title} does not hold a voice practice call sign.` };
    // The name is chosen before `update` waits out its preparation, and a launch or another
    // replacement can claim it meanwhile. So the choice is made again in the synchronous step
    // that writes it, and a name that is no longer the one the catalog gives starts over.
    const allocate = (row: Task) => this.callSignAllocation?.({ ...row, callSign: null }) ?? null;
    let callSign: string | null = null;
    let result: Ok & { task?: Task } = { ok: false, error: COMMIT_PRECONDITION_FAILED };
    for (let attempt = 0; attempt < 3 && !result.ok && result.error === COMMIT_PRECONDITION_FAILED; attempt++) {
      const current = this.registry.getTask(id);
      if (!current) return { ok: false, error: "no such task" };
      if (!heldPracticeCallSign(current)) return { ok: false, error: `${current.title} does not hold a voice practice call sign.` };
      const chosen = allocate(current);
      callSign = chosen;
      result = await this.update(id, { callSign: chosen }, { commitIf: (row) => allocate(row) === chosen });
    }
    if (!result.ok) {
      return result.error === COMMIT_PRECONDITION_FAILED
        ? { ok: false, error: "Other agents kept taking the name chosen for it. Try again." }
        : result;
    }
    console.info(`[voice] "${task.title}" gave up ${from}, which is kept for voice practice; ${callSign ? `it now answers to ${callSign}` : "no distinctive name was free, so it has none"}`);
    return { ok: true, ...(result.task ? { task: result.task } : {}), from, callSign };
  }

  /** A durable lookup for provenance workflows whose completed source may be off the board. */
  getDurable(id: string): Task | undefined {
    return getDurableTask(id);
  }

  /**
   * Re-derive every stack readiness stamp now. The Shipping config route calls this after a
   * save, so a dependent that would now wait for merge stops reading as ready at once.
   */
  reconcileStackReadiness(): void {
    this.stackReadiness.reconcile();
  }

  /** Replace the GitHub and git seam stacking reads through. For tests. */
  replaceStackGitHub(github: StackGitHub): void {
    this.stackReadiness.stop();
    this.stackReadiness = new StackReadiness(this.registry, getShippingConfig, github);
  }

  /** Explicit blockers are enforced on every path that can start a task. */
  dependencyBlockers(task: Task): BacklogBlocker[] {
    const declared = declaredBlockers(task, this.registry.listTasks());
    const problem = taskPlanInputProblem(task);
    return problem ? [...declared, { taskId: task.id, title: problem, state: "stopped", source: "declared" }] : declared;
  }

  private observedPrFor(session: Session, taskId?: string): string | null {
    const observation = this.registry.prObservationFor(session.id);
    const episode = this.registry.workEpisodeForSession(session.id);
    if (
      !observation ||
      !episode ||
      observation.url !== session.prUrl ||
      observation.branch !== session.gitBranch ||
      observation.agentSessionId !== session.agentSessionId ||
      observation.episodeId !== episode.episodeId ||
      (taskId !== undefined && !this.registry.taskOwnsWorkEpisode(taskId, session.id, observation.url))
    ) {
      return null;
    }
    return observation.url;
  }

  /**
   * Resolve untrusted ids to durable dependency edges and reject deadlocks.
   *
   * A selected session already carrying a task becomes a task edge. That is what lets
   * the dependency survive a process restart and follow the work through its PR merge.
   * Bare operator-started sessions remain session edges.
   */
  private resolveDependencies(
    inputs: TaskDependencyInput[],
    taskId: string,
    current: Task["dependencies"] = [],
    /** The item this task stands for, when it is being created and is not registered yet. */
    selfSource?: TaskSourceRef,
  ): TaskDependency[] {
    const selectedAt = Date.now();
    const kept = new Map(current.map((dependency) => [dependencyKey(dependency), dependency]));
    // Task and session edges, which the branches below rebuild from live state.
    const existing = new Map(
      current.filter(isWorkDependency).map((dependency) => [dependencyKey(dependency), dependency]),
    );
    const sessions = this.registry.sessionList();
    const resolved: TaskDependency[] = [];
    const seen = new Set<string>();

    for (const input of inputs) {
      let dependency: TaskDependency;
      if (input.type === "plan") {
        const saved = planRevisionRecord(input.planId, input.revision);
        const source = saved.task_id ? this.getDurable(saved.task_id) : null;
        const manifest = readPlanRevision(input.planId, input.revision).manifest;
        if (manifest.repoKey !== input.repoKey || manifest.policy.storage !== "local" || ((source?.kind !== "plan" || source.planPolicy?.storage !== "local") && !publicationReceipt(input))) throw new TaskDependencyError("Artifact prerequisites require an exact local plan-only source; code and repository plans retain merge dependencies");
        if (saved.task_id === taskId) throw new TaskDependencyError("a task cannot depend on its own plan publication");
        dependency = { ...input, title: `${manifest.slug} revision ${input.revision} publication`, sessionId: null, episodeId: null, agentSessionId: null, branch: null, prUrl: null,
          selectedAt, satisfiedAt: publicationReceipt(input)?.publishedAt ?? null };
      } else if (input.type === "source") {
        // An external item. Only a task source's sweep originates one (see
        // `CreateTaskInput.sourceDependencies`); a request can keep or remove it, never
        // create it, so its observed state survives an edit and cannot be fabricated.
        const stored = kept.get(dependencyKey(input));
        if (stored?.type !== "source") {
          throw new TaskDependencyError("dependency is no longer available");
        }
        dependency = stored;
      } else if (input.type === "unknown") {
        // Written by a newer build. It can be kept or removed, never created.
        const stored = kept.get(dependencyKey(input));
        if (stored?.type !== "unknown") {
          throw new TaskDependencyError("dependency is no longer available");
        }
        dependency = stored;
      } else if (input.type === "session") {
        const kept = existing.get(`session:${input.sessionId}`);
        if (kept?.type === "session") {
          dependency = withEdgeMode(kept, input.mode);
          const key = dependencyKey(dependency);
          if (!seen.has(key)) resolved.push(dependency);
          seen.add(key);
          continue;
        }
        const session = sessions.find((candidate) => candidate.id === input.sessionId && candidate.state !== "exited");
        // Preserve an existing edge whose target disappeared so the operator can edit
        // other fields or remove dependencies without the daemon resurrecting/dropping it.
        if (!session) {
          throw new TaskDependencyError("dependency session is no longer active");
        }
        const episode = this.registry.workEpisodeForSession(session.id);
        if (!session.agentSessionId || !episode || episode.awaitingAgentRebind) {
          throw new TaskDependencyError("dependency session has no stable work identity yet");
        } else if (!session.hooksSeen) {
          throw new TaskDependencyError("dependency session has no observable work lifecycle");
        } else if (session.task && this.registry.getTask(session.task.id)) {
          const target = this.registry.getTask(session.task.id)!;
          const observedPr = this.observedPrFor(session, target.id);
          const previouslySatisfied =
            existing.get(`task:${target.id}`)?.satisfiedAt ??
            existing.get(`session:${session.id}`)?.satisfiedAt;
          const previousEdge =
            existing.get(`task:${target.id}`) ?? existing.get(`session:${session.id}`);
          dependency = {
            type: "task",
            taskId: target.id,
            title: target.title,
            sessionId: previousEdge?.sessionId ?? session.id,
            episodeId: previousEdge?.episodeId ?? episode?.episodeId ?? null,
            agentSessionId: previousEdge?.agentSessionId ?? episode?.agentSessionId ?? null,
            branch: previousEdge?.branch ?? episode?.branch ?? null,
            prUrl: previousEdge?.prUrl ?? observedPr,
            selectedAt: previousEdge ? previousEdge.selectedAt : selectedAt,
            // A merged primary does not satisfy an edge while a stacked sibling holds its task.
            satisfiedAt:
              observedPr && session.prState === "merged" && !stackHoldsTaskCompletion(target.id)
                ? Date.now()
                : previouslySatisfied ?? null,
          };
        } else {
          const observedPr = this.observedPrFor(session);
          dependency = {
            type: "session",
            sessionId: session.id,
            title: session.name,
            episodeId: episode.episodeId,
            agentSessionId: session.agentSessionId,
            branch: session.gitBranch,
            prUrl: observedPr,
            selectedAt,
            satisfiedAt: observedPr && session.prState === "merged" ? Date.now() : null,
          };
        }
      } else {
        const target = this.registry.getTask(input.taskId) ??
          (existing.has(`task:${input.taskId}`) ? getDurableTask(input.taskId) : undefined);
        if (!target) {
          const kept = existing.get(`task:${input.taskId}`);
          if (!kept) throw new TaskDependencyError("dependency task is no longer available");
          dependency = kept;
        } else {
          const activeSession = activeSessionFor(target.id, sessions);
          const previousEdge = existing.get(`task:${target.id}`);
          const binding = this.registry.workEpisodeForTask(target.id);
          const observedPr = activeSession ? this.observedPrFor(activeSession, target.id) : null;
          const merged = target.status === "done" ? this.mergeOutcomeFor(target) : null;
          const mergeCandidate: TaskDependency = previousEdge ?? {
            type: "task", taskId: target.id, title: target.title,
            sessionId: binding?.sessionId ?? null, episodeId: binding?.episodeId ?? null,
            agentSessionId: binding?.agentSessionId ?? null, branch: binding?.branch ?? null,
            prUrl: null, selectedAt, satisfiedAt: null,
          };
          const mergedUrl = merged && (previousEdge || binding)
            ? this.mergeUrlForDependency(mergeCandidate, merged.url)
            : null;
          if (!previousEdge) {
            const refusal = newTaskEdgeRefusal(target, activeSession);
            if (refusal) throw new TaskDependencyError(refusal);
          }
          dependency = {
            type: "task",
            taskId: target.id,
            title: target.title,
            sessionId: previousEdge?.sessionId ?? binding?.sessionId ?? null,
            episodeId: previousEdge?.episodeId ?? binding?.episodeId ?? null,
            agentSessionId: previousEdge?.agentSessionId ?? binding?.agentSessionId ?? null,
            branch: previousEdge?.branch ?? binding?.branch ?? null,
            prUrl: previousEdge?.satisfiedAt != null
              ? previousEdge.prUrl
              : mergedUrl ?? previousEdge?.prUrl ?? observedPr ?? binding?.prUrl ?? null,
            selectedAt: previousEdge ? previousEdge.selectedAt : selectedAt,
            satisfiedAt:
              previousEdge?.satisfiedAt ?? (mergedUrl || (target.status !== "done" && observedPr && activeSession?.prState === "merged"
                && !stackHoldsTaskCompletion(target.id))
                ? Date.now()
                : null),
          };
        }
      }

      if ((input.type === "task" || input.type === "session") && isWorkDependency(dependency)) {
        dependency = withEdgeMode(dependency, input.mode);
      }
      const key = dependencyKey(dependency);
      if (dependency.type === "task" && dependency.taskId === taskId) {
        throw new TaskDependencyError("a task cannot depend on itself");
      }
      if (!seen.has(key)) resolved.push(dependency);
      seen.add(key);
    }

    if (this.createsDependencyCycle(taskId, resolved, selfSource ?? this.registry.getTask(taskId)?.source ?? undefined)) {
      throw new TaskDependencyCycleError("task dependencies cannot form a cycle");
    }
    return resolved;
  }

  /**
   * Whether a NEW task edge may point at this task - the rule `resolveDependencies` holds,
   * asked ahead of time. A task source's ingest reads it to decide between a task edge and
   * a `source` edge, so the rule has one owner and a sweep cannot build an edge the
   * resolver would refuse (which would refuse the whole swept item).
   */
  acceptsNewTaskEdgeTo(taskId: string): boolean {
    const target = this.registry.getTask(taskId);
    if (!target) return false;
    return newTaskEdgeRefusal(target, activeSessionFor(target.id, this.registry.sessionList())) === null;
  }

  /**
   * `resolved` with `source` edges added for `refs`. Refused past the limit every task
   * request enforces, since a task saved over it could not be edited back under it, and
   * refused when a new edge closes a cycle: an item can have a task that may not take a new
   * task edge (one that failed, say) and that already waits on this one.
   */
  private withSourceDependencyEdges(
    resolved: TaskDependency[], refs: TaskSourceRef[], taskId: string, selfSource?: TaskSourceRef,
  ): TaskDependency[] {
    const added = this.sourceDependencyEdges(refs, resolved);
    const dependencies = [...resolved, ...added];
    if (dependencies.length > MAX_TASK_DEPENDENCIES) {
      throw new TaskDependencyError(`would carry more than ${MAX_TASK_DEPENDENCIES} dependencies`);
    }
    if (added.length > 0 && this.createsDependencyCycle(taskId, added, selfSource)) {
      throw new TaskDependencyCycleError("task dependencies cannot form a cycle");
    }
    return dependencies;
  }

  /**
   * Live tasks plus the durable row of each edge target the registry has evicted, so which
   * of `task`'s edges stand for a source's items never depends on terminal-task eviction.
   */
  sourceRelationTasks(task: Task): Task[] {
    const live = this.registry.listTasks();
    const liveIds = new Set(live.map((t) => t.id));
    const evicted = task.dependencies.flatMap((d) => {
      if (d.type !== "task" || liveIds.has(d.taskId)) return [];
      const durable = getDurableTask(d.taskId);
      return durable ? [durable] : [];
    });
    return evicted.length > 0 ? [...live, ...evicted] : live;
  }

  /** New `source` edges for a sweep's external blockers, de-duplicated against `resolved`. */
  private sourceDependencyEdges(refs: TaskSourceRef[], resolved: TaskDependency[]): TaskDependency[] {
    const seen = new Set(resolved.map(dependencyKey));
    const selectedAt = Date.now();
    const out: TaskDependency[] = [];
    for (const ref of refs) {
      const edge: TaskDependency = {
        type: "source",
        sourceId: ref.sourceId,
        externalId: ref.externalId,
        url: ref.url,
        title: ref.externalId,
        // Open until the owning source's next re-check reads the item (`observeSourceItems`).
        state: "open",
        checkedAt: null,
        selectedAt,
        satisfiedAt: null,
      };
      const key = dependencyKey(edge);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(edge);
    }
    return out;
  }

  private createsDependencyCycle(taskId: string, proposed: TaskDependency[], selfSource?: TaskSourceRef): boolean {
    const tasks = new Map(this.registry.listTasks().map((task) => [task.id, task]));
    // A source edge waits on its item closing, which happens when the task filed for that
    // item finishes, so for the cycle check it leads to that task.
    const itemKey = (sourceId: string, externalId: string): string => JSON.stringify([sourceId, externalId]);
    const filedFor = new Map<string, string>();
    for (const task of tasks.values()) if (task.source) filedFor.set(itemKey(task.source.sourceId, task.source.externalId), task.id);
    if (selfSource) filedFor.set(itemKey(selfSource.sourceId, selfSource.externalId), taskId);
    const targetOf = (dependency: TaskDependency): string | null =>
      dependency.type === "plan" ? planRevisionRecord(dependency.planId, dependency.revision).task_id
        : dependency.type === "task" ? dependency.taskId
          : dependency.type === "source" ? filedFor.get(itemKey(dependency.sourceId, dependency.externalId)) ?? null
            : null;
    const visiting = new Set<string>();
    const reachesTask = (id: string): boolean => {
      if (id === taskId) return true;
      if (visiting.has(id)) return false;
      visiting.add(id);
      const dependencies = id === taskId ? proposed : tasks.get(id)?.dependencies ?? [];
      for (const dependency of dependencies) {
        if (dependency.satisfiedAt !== null) continue;
        const target = targetOf(dependency);
        if (target && reachesTask(target)) return true;
      }
      return false;
    };
    return proposed.some((dependency) => {
      if (dependency.satisfiedAt !== null) return false;
      const target = targetOf(dependency);
      if (dependency.type === "source" && target === taskId) return false;
      return target !== null && reachesTask(target);
    });
  }

  /** Resolve once so pre-creation route checks and the persisted task use the same pair. */
  prepareCreationPolicy(input: Pick<CreateTaskInput, "kind" | "workflowId" | "planStorage" | "grillFirst">): TaskCreationPolicy {
    if (input.planStorage !== undefined && input.kind !== "plan") throw new PlanStoreError("Plan storage is only available for plan tasks");
    const planPolicy = input.kind === "plan" ? newPlanPolicy(input.planStorage) : null;
    return {
      planPolicy,
      workflowId: resolveTaskWorkflowId(input.workflowId, input.kind, planPolicy?.storage),
      // Pinned like the plan policy, so a default changed later never rewrites a filed task.
      grillFirst: resolveGrillFirstPin(input.kind, input.grillFirst),
    };
  }

  /**
   * Whether this is the scheduler filing backlog work that `taskAllowsBacklog` admits only
   * because a Recurring Mission filed it. Plain backlog work, no source, no dependencies and
   * no after-work Workflow: the provenance is the only thing that admits it, so nothing else
   * may ride along. `workflowId` must be an explicit null - an absent one would resolve to
   * the dispatch default.
   */
  private isScheduledBacklogCreate(input: CreateTaskInput, internal?: InternalCreateOptions): boolean {
    return (
      internal?.schedule !== undefined &&
      input.backlog === true &&
      input.source === undefined &&
      (input.dependencies?.length ?? 0) === 0 &&
      input.workflowId === null &&
      taskAllowsBacklog({ kind: input.kind, scheduleId: internal.schedule.scheduleId })
    );
  }

  private workStreams: WorkStreamManager | null = null;
  /** Attach the daemon's WorkStreamManager for explicit validation and pruned-task moves. */
  setWorkStreams(manager: WorkStreamManager | null): void {
    this.workStreams = manager;
  }

  /**
   * Create a task, and - when the operator left the title blank - name it with a model
   * before anything downstream reads that name.
   *
   * Stays synchronous so the POST returns a task immediately: the card must appear the
   * instant it is dispatched, not after a subprocess. It appears under the heuristic title,
   * which `autoTitleThenDispatch` replaces over SSE a beat later.
   *
   * `internal` is the durable producer's door - today the Recurring Missions scheduler and
   * the ensemble engine. It makes this call idempotent on a caller-chosen id, which is the
   * property both recovery paths are built on. See `InternalCreateOptions`. Omitting it is
   * every other caller, and their behaviour here is unchanged: fresh UUID, model titling
   * when the title is blank, dispatch when it is not.
   *
   * `manualDispatch` is an explicit capability rather than another input field. Request
   * bodies and generic producers therefore cannot opt themselves into creating chat tasks.
   * `creationPolicy` carries the pair already resolved for route preflight; other creators
   * resolve it here once, after any durable producer recovery.
   */
  /**
   * Narrow creation entry for automated producers (Recurring Missions and Task Sources)
   * that supply only task input, optional internal occurrence metadata, and optional work
   * stream targeting without positional dispatch/policy parameters.
   */
  createAutomatedTask(
    input: CreateTaskInput,
    options?: {
      internal?: InternalCreateOptions;
      workStream?: TaskWorkStreamSource;
    },
  ): Task {
    return this.create(
      input,
      options?.internal,
      undefined,
      undefined,
      undefined,
      false,
      options?.workStream,
    );
  }

  /**
   * Create and immediately launch a repo-less troubleshooting chat for a system alert.
   * Uses the operator's default chat harness (falling back to the first enabled harness if
   * unavailable) and leaves model, effort, and workflowId unset/null so Dispatcher resolves
   * operator defaults at launch time.
   */
  createRemediationChat(input: {
    title: string;
    intent: string;
    workspaceDir: string;
  }): Task {
    const preferred = resolveTaskAgent("chat");
    const agent =
      dispatchHarnessUnavailable(preferred, false) === null
        ? preferred
        : (AGENT_TYPES.find((candidate) => dispatchHarnessUnavailable(candidate, false) === null) ?? preferred);
    return this.create(
      {
        repoRoot: input.workspaceDir,
        title: input.title,
        intent: input.intent,
        kind: "chat",
        agent,
        backlog: false,
        workflowId: null,
      },
      { remediation: { workspaceDir: input.workspaceDir } },
      SYSTEM_REMEDIATION_TASK_CREATE,
      undefined,
      undefined,
      true,
    );
  }

  create(
    input: CreateTaskInput,
    internal?: InternalCreateOptions,
    manualDispatch?: symbol,
    creationPolicy?: TaskCreationPolicy,
    workUnit?: TaskWorkUnitSource,
    operatorRequest = false,
    workStream?: TaskWorkStreamSource,
  ): Task {
    const creator = taskKindCreator(input.kind);
    const refusal = taskKindBacklogRefusal(input.kind);
    if (creator === "resident-launch") {
      // Only the resident launch, and only with the id its run reserved: a resident task with
      // no run row behind it would be work no lifecycle owns.
      if (manualDispatch !== RESIDENT_LAUNCH_TASK_CREATE || !internal?.resident) {
        throw new TaskKindBacklogError(refusal);
      }
      if (internal.resident.workspaceDir &&
          (input.repoRoot !== internal.resident.workspaceDir || input.extraRepoRoots?.length)) {
        throw new TaskKindBacklogError("a resident workspace cannot attach repositories");
      }
    } else if (internal?.resident) {
      throw new TaskKindBacklogError(`a ${input.kind} task cannot be reserved by a resident run`);
    } else if (internal?.remediation) {
      if (manualDispatch !== SYSTEM_REMEDIATION_TASK_CREATE || input.kind !== "chat") {
        throw new TaskKindBacklogError("remediation workspaces are only allowed for system alert chats");
      }
      if (input.repoRoot !== internal.remediation.workspaceDir || input.extraRepoRoots?.length) {
        throw new TaskKindBacklogError("a remediation workspace cannot attach repositories");
      }
    } else if (
      creator === "dispatch" &&
      manualDispatch !== MANUAL_DISPATCH_TASK_CREATE &&
      // A Recurring Mission's scheduler is the one other creator of a `scheduled-only` kind,
      // and only as backlog work with no source or dependencies - see `taskAllowsBacklog`.
      !this.isScheduledBacklogCreate(input, internal)
    ) {
      throw new TaskKindBacklogError(refusal);
    }
    if (
      !this.isScheduledBacklogCreate(input, internal) &&
      !taskKindAllowsBacklog(input.kind) &&
      (input.backlog || (internal !== undefined && !internal.resident && !internal.remediation) ||
        input.source !== undefined || (input.dependencies?.length ?? 0) > 0)
    ) {
      throw new TaskKindBacklogError(refusal);
    }
    // The rule `update` holds, held here too, where every creator arrives, the resident launch
    // included: the dispatch and MCP schemas refuse a resident kind before it gets this far.
    if (input.callSign && !taskKindTakesCallSign(input.kind)) {
      throw new TaskKindBacklogError(RESIDENT_CALL_SIGN_REFUSAL);
    }
    // Every creator arrives here: the dispatch form, MCP `create_task`, a schedule, a source sweep,
    // a retry. The practice identity is plain data any of them could copy, so only the practice
    // start (`createVoicePracticeAgent`) may write it, and with it a practice call sign; any other
    // creator is refused either one, whatever labels, title or intent it sends. Judged on the
    // values the row will store (the trimmed title, or the one derived from the intent), so a
    // padded or omitted title cannot slip past and be normalized into the identity afterwards.
    const identity = { labels: input.labels ?? [], title: input.title?.trim() || deriveTitle(input.intent), intent: input.intent };
    if (!this.creatingVoicePracticeAgent && isVoicePracticeTask(identity)) {
      throw new TaskCallSignReservedError(VOICE_PRACTICE_IDENTITY_REFUSAL);
    }
    const reserved = callSignReservationRefusal(identity, input.callSign) ??
      (input.callSign && !this.creatingVoicePracticeAgent ? wakeWordNameRefusal(input.callSign, requiredWakeWord(), "call sign") : null);
    if (reserved) throw new TaskCallSignReservedError(reserved);
    const now = Date.now();
    const explicitTitle = input.title?.trim();
    // The ONE place an omitted agent becomes a real one, so every creator - the dispatch
    // route, an MCP `create_task`, a task source sweep, a recurring mission, a retro
    // follow-up, an ensemble member - inherits the kind default without any of them
    // learning that kind defaults exist. A caller that named an agent keeps it verbatim.
    const agent = resolveTaskAgent(input.kind, input.agent);
    // The half of `DispatchSchema`'s effort refinement that a browser-safe schema cannot run:
    // with the agent omitted there, the harness the level was chosen for is not known until
    // this line.
    //
    // Applied to EVERY caller, including one whose agent was inherited. An earlier draft let
    // an inheriting creator through on the reasoning that its author never made the
    // resolution - but the task row it writes is a PIN, and a stored pin is the one thing the
    // launch ladder used to pass on without checking. Refusing here is where the operator can
    // still act on it: `PUT /api/schedules` and the task-source save answer 400, naming the
    // level and the harness, instead of a mission that files silently and launches wrong.
    if (input.effort && !supportsEffort(agent, input.effort)) {
      throw new TaskEffortUnsupportedError(
        `reasoning effort ${input.effort} is not supported by ${agent}`,
      );
    }
    // Every creator, for the same reason: the row it writes is what the launch will read.
    if (input.personaId) {
      const problem = this.personaProblem(input.kind, input.personaId);
      if (problem) throw new TaskPersonaError(problem);
    }
    const id = internal?.id ?? randomUUID();
    if (internal) {
      // Two producer-specific identity checks, with the same recovery rule. A scheduled id
      // must carry THIS occurrence's provenance; an ensemble id must still carry the exact
      // member Task inputs its attempt reserved. A match closes the crash window without
      // re-emitting, re-titling or re-dispatching. Anything else means the id belongs to a
      // different Task, so fail closed rather than adopt and rewrite a stranger's work.
      const existing = internal.id ? getDurableTask(id) : undefined;
      if (existing) {
        if (internal.resident) {
          // The resident producer's identity check: the reserved id must still hold a resident
          // task carrying exactly the launch the run recorded. Anything else is somebody
          // else's task under a colliding id, and is refused rather than adopted.
          if (
            existing.kind !== "resident" ||
            existing.repoRoot !== input.repoRoot ||
            (existing.workspaceKind ?? null) !== (internal.resident.workspaceDir ? "resident-workspace" : null) ||
            existing.intent !== input.intent ||
            existing.title !== explicitTitle ||
            existing.agent !== agent ||
            existing.model !== (input.model ?? null) ||
            existing.effort !== (input.effort ?? null) ||
            existing.advisorModel !== null ||
            existing.personaId !== null ||
            existing.workflowId !== null
          ) {
            throw new TaskIdCollisionError(
              `task ${id} already exists and is not resident run ${internal.resident.runId}'s task`,
            );
          }
          return existing;
        }
        if (internal.remediation) {
          if (
            existing.kind !== "chat" ||
            existing.workspaceKind !== "remediation-workspace" ||
            existing.repoRoot !== input.repoRoot ||
            existing.intent !== input.intent ||
            existing.title !== explicitTitle
          ) {
            throw new TaskIdCollisionError(
              `task ${id} already exists and is not a matching remediation task`,
            );
          }
          return existing;
        }
        if (internal.schedule) {
          const p = internal.schedule;
          if (
            existing.scheduleId !== p.scheduleId ||
            existing.scheduleOccurrenceId !== p.scheduleOccurrenceId ||
            existing.scheduledFor !== p.scheduledFor
          ) {
            throw new TaskIdCollisionError(
              `task ${id} already exists and was not filed by occurrence ${p.scheduleOccurrenceId}`,
            );
          }
        } else {
          const workflowId = resolveTaskWorkflowId(input.workflowId, input.kind, existing.planPolicy?.storage);
          if (
            existing.repoRoot !== input.repoRoot ||
            existing.intent !== input.intent ||
            existing.title !== explicitTitle ||
            existing.kind !== input.kind ||
            existing.agent !== agent ||
            existing.model !== (input.model ?? null) ||
            existing.effort !== (input.effort ?? null) ||
            existing.advisorModel !== null ||
            existing.personaId !== (input.personaId ?? null) ||
            existing.workflowId !== workflowId ||
            existing.scheduleId !== null
          ) {
            throw new TaskIdCollisionError(`task ${id} already exists with different ensemble input`);
          }
        }
        return existing;
      }
      // Shared contract for every durable producer, asserted here rather than trusted at
      // each call site: first persist a named ordinary backlog Task. The scheduler stops
      // there; the ensemble engine separately dispatches through TaskManager only after the
      // complete wave exists. A blank title would also put model titling on a recovery path.
      // Residents and remediation chats launch immediately rather than stopping in backlog.
      if (!input.backlog && !internal.resident && !internal.remediation) {
        throw new Error(`internally created task ${id} must be backlog`);
      }
      if (!explicitTitle) throw new Error(`internally created task ${id} must carry a title`);
    }
    // Checked after durable reserved-id replay so crash-recovery retries of an already-saved
    // task still return that row when the preview flag is off, while fresh creation refuses
    // before writing anything to SQLite.
    const { planPolicy, workflowId, grillFirst } = creationPolicy ?? this.prepareCreationPolicy(input);
    const unavailableHarness = dispatchHarnessUnavailable(agent, operatorRequest && !internal && plainInteractiveDispatch({
      kind: input.kind, repoRoot: input.repoRoot, extraCount: input.extraRepoRoots?.length ?? 0,
      requiresLaunchOptions: Boolean(input.backlog || input.dependencies?.length || input.planInputs?.length ||
        input.personaId || workflowId || grillFirst || featureEnabled(EDITABLE_INTENT_FLAG_ID)),
    }));
    if (unavailableHarness) {
      throw new TaskHarnessUnavailableError(unavailableHarness);
    }
    const planInputs = input.planInputs ?? [];
    validatePlanInputs(planInputs, [input.repoRoot, ...(input.extraRepoRoots ?? [])]);
    for (const edge of input.dependencies ?? []) {
      if (edge.type === "plan") validatePlanInputs([{ repoKey: edge.repoKey, planId: edge.planId, revision: edge.revision, files: ["plan.md"] }], [input.repoRoot, ...(input.extraRepoRoots ?? [])]);
    }
    if (planPolicy?.storage === "local") {
      const problem = localWorkflowProblem(workflowId, this.localPlanStore && workflowId ? this.localPlanStore({ workflowId }) : undefined);
      if (problem) throw new PlanStoreError(problem);
    }
    const resolvedDependencies = this.resolveDependencies(input.dependencies ?? [], id, [], input.source);
    // Another task's source edge naming this task's item is followed by the cycle check, which
    // is how an upstream cycle is refused; this task's own source edges are checked as added.
    const dependencies = this.withSourceDependencyEdges(resolvedDependencies, input.sourceDependencies ?? [], id, input.source);
    validatePlanInputDependencies({ planInputs, dependencies });
    const mustBacklog = dependencies.some((dependency) => dependency.satisfiedAt === null);
    const backlogged = Boolean(input.backlog) || mustBacklog;
    if (!backlogged && !liveRun.allowsStart()) throw new LiveRunDraining();
    // The ONE edit that makes "work that files itself arrives at the bottom" true for every
    // automatic filer at once - a task source sweep, a recurring mission, a retro follow-up,
    // an ensemble member, an MCP `create_task`. They all come through here with
    // `backlog: true`, so none of them needs to know the rule and none of them can forget
    // it. Nothing that files itself gets to jump the queue the operator arranged.
    //
    // A task dispatched straight out (no backlog stop) gets no rank at all: rank is
    // meaningful only in the backlog, and inventing one for a row that never sits there
    // would put a number in the column that means nothing. `reschedule` is what gives one
    // to a task that arrives in the backlog later.
    const backlogRank = backlogged ? this.allocateBacklogRank("bottom") : null;
    // Last, after every refusal above: resolve/validate stream membership BEFORE assigning an
    // inherited work unit, since `creationWorkUnitId` can write `work_unit_id` onto an older
    // parent task and a refused creation must not mutate another task.
    const workStreamId = this.creationWorkStreamId(input.kind, workStream, input.workStreamId);
    const workUnitId = taskKindHasWorkUnit(input.kind) ? this.creationWorkUnitId(workUnit) : null;
    const task: Task = {
      id,
      workUnitId,
      workStreamId,
      title: explicitTitle || deriveTitle(input.intent),
      intent: input.intent,
      kind: input.kind,
      agent,
      priority: input.priority ?? null,
      labels: input.labels ?? [],
      dependencies,
      planInputs, planPolicy, planInputError: null, planPolicyError: null,
      grillFirst,
      backlogRank,
      // Human and internal callers remain schedulable by default. A task source can make
      // the opposite choice explicit in its settings, so every item it files arrives on
      // hold for review without a second, non-atomic update after creation.
      enabled: input.enabled ?? true,
      // Stored as an override, not a resolved value: unset means the dispatcher asks
      // the harness config at launch time, so shelving a task doesn't freeze the
      // defaults it happened to see (see `resolveDispatchModel` and
      // `resolveDispatchEffort`).
      model: input.model ?? null,
      effort: input.effort ?? null,
      // A task no longer pins an advisor: Settings -> Harnesses chooses it per launch model.
      // The column stays for tasks filed before that move, whose pin still applies.
      advisorModel: null,
      // An id, read again at launch like model and effort: a Persona edited while the task
      // waits reaches it, and the launch's standing-instruction snapshot pins what was sent.
      personaId: input.personaId ?? null,
      // Present only when given, so a task with none carries no key, as a stored row reads back.
      ...(input.callSign ? { callSign: input.callSign } : {}),
      // The binding is intentionally deferred: a fresh task has no session or durable
      // conversation key yet. WorkflowManager watches the task/session join and pins the
      // selected workflow's current immutable version there.
      workflowId,
      source: input.source ?? null,
      sourceParent: input.sourceParent ?? null,
      // Filled by pipeline dispatch before its host starts. Null remains valid for backlog
      // rows and for tasks persisted by builds that learned the link only from a child.
      pipelineRun: null,
      repoRoot: input.repoRoot,
      workspaceKind: internal?.resident?.workspaceDir
        ? "resident-workspace"
        : internal?.remediation?.workspaceDir
          ? "remediation-workspace"
          : null,
      worktreePath: null,
      branch: null,
      provider: null,
      worktreeLeaseId: null,
      baseSha: null,
      // Already resolved and validated by the caller (the route), exactly as `repoRoot` is.
      // Recorded at creation so a backlog task carries its full repo set before anything is
      // provisioned - which is what lets Foreman answer the allowlist question about all of
      // them, and what makes a repo-set edit a provisioning change the status guard refuses.
      extraRepos: (input.extraRepoRoots ?? []).map((repoRoot) => ({
        repoRoot,
        worktreePath: null,
        branch: null,
        provider: null,
        worktreeLeaseId: null,
        baseSha: null,
        prUrl: null,
        prState: null,
        mergedAt: null,
      })),
      homeName: null,
      homeBackend: null,
      terminalResourceId: null,
      sessionId: null,
      // Null for every human or external caller - the dispatch form, an MCP tool, a task
      // source sweep - none of which has an occurrence to point at. All three arrive
      // together or not at all, from the scheduler's internal producer above.
      scheduleId: internal?.schedule?.scheduleId ?? null,
      scheduleOccurrenceId: internal?.schedule?.scheduleOccurrenceId ?? null,
      scheduledFor: internal?.schedule?.scheduledFor ?? null,
      status: backlogged ? "backlog" : "dispatching",
      outcome: null,
      outcomeUrl: null,
      error: null,
      // A brand new task has no checkout, so retention has nothing to observe and nothing to
      // say. It stays null until an automatic cleanup of this task's trees actually fails.
      automaticCleanup: null,
      createdAt: now,
      updatedAt: now,
      dispatchedAt: null,
      completedAt: null,
    };
    this.registry.upsertTask(task);
    observeTaskCreated(task.id, internal?.schedule !== undefined);
    if (explicitTitle) {
      if (task.status === "dispatching") void this.dispatcher.dispatch(task.id, operatorRequest ? { operatorRequest } : undefined);
    } else {
      // Registered synchronously, before this returns, so no caller can observe the task
      // without also observing that its title is still in flight.
      const settled = this.autoTitleThenDispatch(task.id, input.intent, task.status === "backlog", operatorRequest)
        .catch((err) => console.error("[title] titling failed:", err))
        .finally(() => this.titling.delete(task.id));
      this.titling.set(task.id, settled);
    }
    return task;
  }

  /** The work unit id a task being created gets from `source`. See `TaskWorkUnitSource`. */
  private creationWorkUnitId(source: TaskWorkUnitSource | undefined): string {
    if (source && "supplied" in source) {
      if (!isWorkUnitId(source.supplied)) throw new TypeError(`not a work unit id: ${source.supplied}`);
      return source.supplied;
    }
    for (const taskId of source?.inherit ?? []) {
      const parent = this.registry.getTask(taskId) ?? getDurableTask(taskId);
      if (!parent || !taskKindHasWorkUnit(parent.kind)) continue;
      const inherited = this.ensureWorkUnit(parent).workUnitId;
      if (inherited) return inherited;
    }
    return mintWorkUnitId();
  }

  /**
   * The single work stream resolver for task creation (`Section 4`, Phase 1 Step 4).
   * - Residents always belong to Default (`null`).
   * - Explicit selection validates that the preview flag is on and the target stream is open.
   * - Automatic inheritance suppresses stream assignment while the preview flag is off; while
   *   on, it reads durable parent rows at write time and allows archived streams (reopened in
   *   the same SQLite transaction on write).
   */
  private creationWorkStreamId(
    kind: TaskKind,
    source: TaskWorkStreamSource | undefined,
    explicitFromInput: string | null | undefined,
  ): string | null {
    const explicit =
      explicitFromInput !== undefined
        ? explicitFromInput
        : source && "explicit" in source
          ? source.explicit
          : undefined;
    if (taskKindCreator(kind) === "resident-launch") {
      if (explicit !== undefined && explicit !== null) {
        throw new TaskWorkStreamError("Resident tasks stay in Default and cannot join a work stream.", 400);
      }
      return null;
    }
    if (explicit !== undefined) {
      const checked = this.validateExplicitWorkStream(explicit);
      if (!checked.ok) {
        throw new TaskWorkStreamError(checked.error, checked.status);
      }
      return checked.workStreamId;
    }
    if (source && "inherit" in source) {
      if (!featureEnabled(WORK_STREAMS_FLAG_ID)) return null;
      this.workStreams?.ensureReady();
      for (const taskId of source.inherit) {
        const parent = getDurableTask(taskId) ?? this.registry.getTask(taskId);
        if (!parent || taskKindCreator(parent.kind) === "resident-launch") continue;
        if (parent.workStreamId && getWorkStreamRow(parent.workStreamId)) {
          return parent.workStreamId;
        }
        return null;
      }
      if (source.fallbackStreamId && getWorkStreamRow(source.fallbackStreamId)) {
        return source.fallbackStreamId;
      }
    }
    return null;
  }

  private validateExplicitWorkStream(
    workStreamId: string | null,
  ): { ok: true; workStreamId: string | null } | { ok: false; status: 400 | 409; error: string } {
    const validated = validateExplicitWorkStreamSelection(workStreamId, {
      ensureReady: () => this.workStreams?.ensureReady(),
    });
    return validated.ok
      ? { ok: true, workStreamId: validated.workStreamId }
      : { ok: false, status: validated.status, error: validated.error };
  }

  /**
   * `task` with the work unit id it has once this returns. A task that predates the column, and
   * whose kind has a work unit, is given one here and the row is saved before this returns, so
   * whatever reads the task next - a launch, an assign, a child inheriting from it - sees it.
   *
   * The write is conditional (`claimTaskWorkUnitId`) and the stored value is what is returned,
   * never the id minted here: when two operations reach the same task at once, the first write
   * wins and every other one uses it. A null in this copy is not trusted either, because the
   * copy may have been read before another operation gave the id.
   */
  ensureWorkUnit(task: Task): Task {
    if (task.workUnitId !== null || !taskKindHasWorkUnit(task.kind)) return task;
    const stored = claimTaskWorkUnitId(task.id, mintWorkUnitId());
    if (stored === null) return task;
    const live = this.registry.getTask(task.id);
    if (live && live.workUnitId !== stored) {
      // Already saved, so broadcast without writing the row again.
      this.registry.publishPersistedTask({ ...live, workUnitId: stored }, []);
      // An id is not a lifecycle change. A row restart reconciliation is still waiting to
      // judge keeps its place under the object the board now holds, or a dispatch or assign
      // that reached it before the first sweep would leave it running with no session.
      const published = this.registry.getTask(task.id);
      if (published && this.sessionlessAtStartup.delete(live)) this.sessionlessAtStartup.add(published);
    }
    return { ...task, workUnitId: stored };
  }

  /**
   * Create or recover the one post-merge retro task owned by a source work episode.
   *
   * The normalized relation reserves the id first. A crash after that reservation leaves no
   * second source of task state: retrying reconstructs the ordinary Task under the reserved id,
   * and `create` verifies that an existing row still describes this exact follow-up.
   */
  createRetroFollowup(input: CreateRetroFollowupInput): Task {
    const reserved = reserveRetroFollowup({
      sourceTaskId: input.sourceTask.id,
      sourceEpisodeId: input.sourceEpisodeId,
      sourceSessionId: input.sourceSessionId,
      retroTaskId: randomUUID(),
      now: Date.now(),
    }).relation;
    const extraRepoRoots = input.sourceTask.extraRepos.map((repo) => repo.repoRoot);
    const task = this.create(
      {
        repoRoot: input.sourceTask.repoRoot,
        extraRepoRoots,
        title: input.title,
        intent: input.intent,
        kind: "ship",
        agent: input.agent,
        workflowId: null,
        backlog: true,
      },
      { id: reserved.retroTaskId },
      undefined,
      undefined,
      { inherit: [input.sourceTask.id] },
      false,
      { inherit: [input.sourceTask.id] },
    );
    // A completed source may remain clickable after the bounded board projection evicted this
    // older follow-up. Re-admit the durable row before `dispatch` inspects it; the upsert does
    // not change its status or create another Task.
    if (!this.registry.getTask(task.id)) this.registry.upsertTask(task);
    const actualExtraRepos = task.extraRepos.map((repo) => repo.repoRoot);
    if (
      actualExtraRepos.length !== extraRepoRoots.length ||
      actualExtraRepos.some((repo, index) => repo !== extraRepoRoots[index])
    ) {
      throw new TaskIdCollisionError(
        `retro task ${task.id} already exists with a different repository set`,
      );
    }
    return task;
  }

  /**
   * Settle exactly the retro follow-up running in the authenticated caller's session.
   *
   * There is no caller-supplied task id and no general-purpose outcome. Session attribution
   * selects the Task, the durable relation proves its special kind, and dependency edges stay
   * untouched. Replaying the one accepted terminal outcome is a no-op.
   */
  async completeRetroNoChange(
    sessionId: string,
    cwd: string | null,
  ): Promise<CompleteRetroNoChangeOutcome> {
    const task = this.registry.taskForSession(sessionId, cwd);
    if (!task) {
      return { ok: false, status: 404, error: "no task is attributed to this session" };
    }
    const relation = retroFollowupForTask(task.id);
    if (!relation) {
      return {
        ok: false,
        status: 409,
        error: "this session is not running a post-merge retro follow-up task",
      };
    }
    if (task.status === "done") {
      if (task.outcome !== RETRO_NO_CHANGE_OUTCOME || task.outcomeUrl !== null) {
        return {
          ok: false,
          status: 409,
          error: "this retro follow-up already completed with a different outcome",
        };
      }
      return { ok: true, task, sourceTaskId: relation.sourceTaskId, replayed: true };
    }
    if (!isActiveTask(task.status)) {
      return {
        ok: false,
        status: 409,
        error: `this retro follow-up is ${task.status}, so it cannot report a no-change result`,
      };
    }
    const completed = await this.complete(task.id, RETRO_NO_CHANGE_OUTCOME);
    if (!completed) {
      return { ok: false, status: 404, error: "the retro follow-up no longer exists" };
    }
    return { ok: true, task: completed, sourceTaskId: relation.sourceTaskId, replayed: false };
  }

  /**
   * Dispatch NOW, and let the model's title rename what it named.
   *
   * This ordering was the reverse until the wait was measured. Dispatch reads `task.title`
   * once to build the terminal home name (`sessionLabel`), so naming used to gate the entire
   * launch behind the titling call, and the justification written here was that neither the
   * branch nor the terminal "can be renamed afterwards from the dashboard". That premise was
   * false on both halves:
   *
   *  - The SESSION can be renamed. `POST /api/sessions/:id/rename` does it, and
   *    `Registry.renameSession` deliberately carries the task's resource binding across so a
   *    renamed agent's worktree is not force-removed underneath it. `renameForTask` below is
   *    that operation applied from a task's title, and `assign` has always called it.
   *  - The BRANCH is not cut from the title on the path this actually runs. A pooled lease is
   *    DETACHED - `provisionWorktree` reads its branch back off the tree with `currentBranch`
   *    and never sees the slug. Only the git FALLBACK arm names a branch, and that arm is
   *    reached when the pool is disabled or declines.
   *
   * What the old ordering bought, then, was a correctly-named branch in the fallback case, at
   * the price of every dispatch waiting on a headless model call - measured at 4.5-7.7s
   * against the configured provider, of which only ~0.3-0.6s is the process and none of it is
   * prompt size. That is the whole of the delay between pressing Dispatch and an agent
   * existing. The fallback branch keeps the heuristic slug now, which is the same string the
   * card carried at that instant and is never rewritten afterwards.
   *
   * Never throws, and never lets a titling failure cost a launch: the dispatch is started
   * before the model is asked, so a missing, logged-out or hanging provider costs a rougher
   * name and nothing else.
   */
  private async autoTitleThenDispatch(id: string, intent: string, backlog: boolean, operatorRequest: boolean): Promise<void> {
    // Launch first. A backlog item is not launching at all, so it simply waits for its title.
    if (!backlog && this.registry.getTask(id)?.status === "dispatching") {
      void this.dispatcher.dispatch(id, operatorRequest ? { operatorRequest } : undefined);
    }
    const title = await summariseTaskTitle(intent, id);
    // Re-read rather than closing over the created task: the operator can cancel or remove a
    // task while the model is thinking, and both of those are decisions this must not undo.
    const cur = this.registry.getTask(id);
    if (!cur) return;
    if (!title || title === cur.title) return;
    // A model title is a write like any other: it never turns a task into a practice agent.
    if (isVoicePracticeTask({ ...cur, title }) && !isVoicePracticeTask(cur)) return;
    try {
      this.registry.upsertTask({ ...cur, title, updatedAt: Date.now() });
    } catch (err) {
      // A failed write must not cost the dispatch. The heuristic title stands, and with it
      // the name already on the session, which is a consistent pair rather than a broken one.
      console.error("[title] could not store the title:", err);
      return;
    }
    if (backlog) return;
    // Second half of the rename race. If the session is already bound this renames it now; if
    // it is not, `onSessionBound` will call the same method the moment it binds. Both paths
    // are no-ops once the name matches, so whichever runs second settles it and a third call
    // changes nothing.
    await this.settleTitleName(id);
  }

  /**
   * Bring a launched session's name up to date with its task's title.
   *
   * Reached from BOTH sides of a race that has no fixed winner: the model can answer before
   * the agent's session is discovered, or minutes after it. `autoTitleThenDispatch` calls this
   * when the title lands, and the Dispatcher's `onSessionBound` calls it when the session
   * does. Whichever completes second performs the rename; the other finds nothing to do.
   *
   * Silent about everything it declines to do, because every one of those is a correct
   * outcome rather than an error: no task, no session yet, a session the operator has since
   * renamed by hand onto something else, or a task that never had a model title at all.
   * `renameForTask` is itself best-effort and leaves the old name standing on refusal - a
   * cosmetic name must never be able to disturb an agent that is already working.
   */
  private async settleTitleName(id: string): Promise<void> {
    const task = this.registry.getTask(id);
    if (!task?.sessionId) return;
    // Only while the task is actually running on that session. A cancelled or completed task
    // is being torn down, and renaming its terminal home mid-teardown would point `killHome`
    // at a name that no longer exists.
    if (!isActiveTask(task.status)) return;
    const session = this.registry.getSession(task.sessionId);
    if (!session) return;
    try {
      await this.renameForTask(
        session,
        task,
        (s, name) => rename(s, name, undefined, renameDriverSession),
      );
    } catch (err) {
      console.error(`[title] could not rename the session for ${id}:`, err);
    }
  }

  /**
   * Dispatch a backlog task, or retry a failed one - but only when the failure was
   * cleanly torn down (no lingering worktree). A failed task that still holds a
   * worktree means its agent may still be running; the user should Cancel it first
   * (which reclaims the tree) rather than dispatch a second agent onto it.
   *
   * Waits out any in-flight titling first: the branch and initial terminal home name are cut
   * from `task.title`, and later title edits do not propagate to them. Dispatching
   * mid-titling would name them after the heuristic title and leave the card disagreeing.
   *
   * This is the other way a task acquires its `Task.sessionId` "currently executing on"
   * pointer. Dispatch launches a brand-new agent, so the binding is the pointer's first
   * value rather than a move from a prior task. It needs no equivalent of `assign`'s serial
   * re-check; any future path that binds an existing session would.
   */
  async dispatch(id: string, options: DispatchOptions = {}): Promise<DispatchOutcome> {
    await this.titling.get(id);
    if (!liveRun.allowsStart()) return { ok: false, error: new LiveRunDraining().message, draining: true };
    // Read only AFTER the wait - the task may have been cancelled or removed during it.
    const found = this.registry.getTask(id);
    if (!found) return { ok: false, error: "no such task" };
    if (capabilitiesFor(found.agent).interactiveDispatchOnly) {
      const refused = dispatchHarnessUnavailable(found.agent, options.operatorRequest === true && plainInteractiveDispatch({
        kind: found.kind, repoRoot: found.repoRoot, extraCount: found.extraRepos.length,
        requiresLaunchOptions: Boolean(found.scheduleId || found.personaId || found.workflowId || found.advisorModel || options.missionMcp || options.defaultModel),
      }));
      if (refused) return { ok: false, error: refused, task: found };
    }
    if (worktreeCleanupReserved(this.cleanupPaths(found))) {
      return { ok: false, error: "automatic cleanup currently owns a task checkout", task: found };
    }
    // First, before anything in this dispatch reads the task: an older row gets its work unit
    // here (decision D3), and the launch that follows reads it.
    const t = this.ensureWorkUnit(found);
    if (this.assigningTasks.has(id)) {
      return { ok: false, error: "task is being assigned", task: t };
    }
    if (t.kind === "pipeline" && t.pipelineCommissionId) {
      const commission = this.registry.pipelineCommission(t.pipelineCommissionId);
      const guard = commission ? pipelineRecoveryGuard(commission) : null;
      if (commission?.lifecycle === "failed" && guard) {
        const recovered = await this.retryPipelineAttempt(id, { guard });
        return recovered.ok
          ? recovered
          : { ok: false, error: recovered.error, task: recovered.task };
      }
    }
    // A resident launches only through its profile: retrying the task would start a second
    // session under a run that already settled.
    if (taskKindCreator(t.kind) === "resident-launch") {
      return { ok: false, error: RESIDENT_TASK_REFUSAL, task: t };
    }
    if (t.status === "backlog" || (t.status === "failed" && !t.worktreePath)) {
      if (taskHoldsLaunchResources(t)) return { ok: false, error: RETAINED_LAUNCH_RESOURCES_REFUSAL, task: t };
      if (!taskAllowsBacklog(t)) {
        return { ok: false, error: taskKindBacklogRefusal(t.kind), task: t };
      }
      // Asked before dependencies, like the allowlist is in `decideBacklogTick`: it is
      // the coarser fact and the one the operator can act on immediately.
      if (refusedAsDisabled(t, options.overrideDisabled)) {
        return { ok: false, error: DISABLED_REFUSAL, task: t };
      }
      if (t.sourceClose || isTaskSourceCloseInFlight(id)) {
        return {
          ok: false,
          error: "task has an unfinished upstream source close - finish or dismiss recovery before dispatching",
          task: t,
        };
      }
      // The operator's launch hold (Pause all, or a priority session), by the same inversion
      // and with its own claim: only a launch that claims `overridePauseHold` gets through it.
      const held = options.overridePauseHold === true ? null : this.launchHold();
      if (held) return { ok: false, error: held, task: t, launchHeld: true };
      const blockers = this.dependencyBlockers(t);
      if (blockers.length > 0) {
        return {
          ok: false,
          error: `task is waiting on ${blockers.map((blocker) => blocker.title).join(", ")}`,
          task: t,
        };
      }
      // A plan whose contract cannot be honoured is turned away HERE, synchronously, rather
      // than left to fail on the card a few seconds later. The Dispatcher refuses it too and
      // that is not redundancy: this is the answer the operator's click and the autopilot's
      // pass both read, and that one is the backstop for every door that does not come
      // through here. Null for every other kind, so nothing else changes.
      // An agent setup task's skill gate asks the same question at the same door: a setup skill
      // turned off since filing, or a harness its invocation no longer matches, leaves it here.
      const planBlock = planDispatchBlock(t) ?? grillFirstDispatchBlock(t) ?? repoSetupDispatchBlock(t);
      if (planBlock) return { ok: false, error: planBlock, task: t };
      // The same backstop shape for a Persona archived or deleted while the task waited: the
      // click reads the refusal here, and the Dispatcher refuses it again for every other door.
      const personaBlock = t.personaId ? this.personaProblem(t.kind, t.personaId) : null;
      if (personaBlock) {
        // Recorded on the task, which stays in the backlog, because the refusal will not change
        // until the operator does something: `readyBacklog` passes over a task with an error, so
        // autopilot cannot pick it again every tick and hold up the work behind it, and the card
        // says why. Choosing another Persona clears it (see `prepareUpdate`).
        const error = personaLaunchRefusal(personaBlock);
        const refused = { ...t, error, updatedAt: Date.now() };
        this.registry.upsertTask(refused);
        return { ok: false, error, task: refused };
      }
      // Stacked pull requests. A task whose start rests on a readiness stamp is revalidated
      // and pinned to its prerequisite's current head here; every other dispatch records that
      // it is NOT stacked, so a rescheduled task's new episode never inherits an earlier
      // episode's parent. The revalidation awaits GitHub, so a second dispatch of the same
      // task arriving meanwhile is refused rather than racing it.
      if (this.stackDispatching.has(id)) {
        return { ok: false, error: "task is already being dispatched", task: t };
      }
      this.stackDispatching.add(id);
      let launch: DispatchOptions = options;
      try {
        const stackEdgeOf = (task: Task) =>
          stackStartEdge(task, new Map(this.registry.listTasks().map((candidate) => [candidate.id, candidate])));
        // Bounded: a parent pushing on every attempt is refused after the last one, never
        // looped on forever, and the next dispatch tries again.
        const MAX_PLANS = 3;
        let planned = t;
        for (let attempt = 1; ; attempt += 1) {
          // The stamp this plan starts from. Readiness may rewrite it while GitHub answers -
          // to a new head when the parent pushes - and a plan made against the old one would
          // launch the child without the parent's latest work.
          const before = stackEdgeOf(planned);
          const stacked = await this.stackReadiness.planStackedDispatch(planned);
          if (stacked && !stacked.ok) {
            return { ok: false, error: stacked.error, task: this.registry.getTask(id) ?? t };
          }
          if (stacked?.ok && options.baseSha) {
            return { ok: false, error: "a stacked task starts from its prerequisite's head and cannot take another pinned base", task: t };
          }
          const current = this.registry.getTask(id);
          if (!current || current.status !== t.status || this.dependencyBlockers(current).length > 0) {
            return { ok: false, error: "task changed while it was being dispatched", task: current ?? t };
          }
          if (current.sourceClose || isTaskSourceCloseInFlight(id)) {
            return {
              ok: false,
              error: "task has an unfinished upstream source close - finish or dismiss recovery before dispatching",
              task: current,
            };
          }
          // The plan was made on the task as it stood before GitHub answered. An edit meanwhile
          // can remove or replace the stacked dependency - or stamp one - and still leave the
          // task with no blockers, so the plan's parent is checked against the task NOW: the
          // stamped edge it starts on must be the very edge the plan pinned, and an unstacked
          // plan must still have none. Otherwise the task would be pinned to, and record as its
          // lineage, a parent it no longer depends on (or start on the default branch while a
          // stack is pending).
          const nowEdge = stackEdgeOf(current);
          const samePlan = stacked?.ok
            ? nowEdge !== null &&
              nowEdge.taskId === stacked.fields.stackParentTaskId &&
              nowEdge.stackPrUrl === stacked.fields.stackPrUrl &&
              nowEdge.stackBaseBranch === stacked.fields.stackBaseBranch
            : nowEdge === null;
          if (!samePlan) {
            return { ok: false, error: "task changed while it was being dispatched", task: current };
          }
          // Same parent, pull request and branch, but the stamp moved to another head while
          // this plan was made: the parent pushed, and the plan may pin the commit before it.
          // Check the parent's head again rather than launch on a superseded one.
          if (stacked?.ok && nowEdge!.stackBaseSha !== before?.stackBaseSha) {
            if (attempt >= MAX_PLANS) {
              return {
                ok: false,
                error: `${nowEdge!.title} kept moving while this task was being dispatched; it will be tried again`,
                task: current,
              };
            }
            planned = current;
            continue;
          }
          const fields = stacked?.ok ? stacked.fields : UNSTACKED;
          if (
            (current.stackParentTaskId ?? null) !== fields.stackParentTaskId ||
            (current.stackBaseBranch ?? null) !== fields.stackBaseBranch ||
            (current.stackBaseSha ?? null) !== fields.stackBaseSha ||
            (current.stackPrUrl ?? null) !== fields.stackPrUrl
          ) {
            this.registry.upsertTask({ ...current, ...fields, updatedAt: Date.now() });
          }
          if (stacked?.ok) launch = { ...options, baseSha: stacked.baseSha };
          break;
        }
      } finally {
        this.stackDispatching.delete(id);
      }
      // Forwarded whole: `TaskDispatchOptions` describes the launch, and the Dispatcher is
      // the layer that acts on it - including `defaultModel`, which it ranks between the
      // task's own pin and the Harnesses panel default (see `Dispatcher.dispatch`).
      //
      // This method used to WRITE `options.defaultModel` onto the task row first, so the
      // card's model would match the command line. That pinned the task: `t.model` outranks
      // the Harnesses default, `reschedule` does not clear it, and nothing in the UI had
      // asked for it - so a task Foreman launched once could never follow a changed default
      // again. The launch-only value now travels with the launch, and an unpinned task stays
      // unpinned; the model a session actually ran on is recorded on the SESSION, which is
      // where it belongs and where the card reads it from.
      //
      // The launch hold asked again, in front of the launch: stacked readiness above can wait
      // on GitHub, and Pause all or a priority session may have begun meanwhile. The same claim
      // and the same refusal as the first check.
      if (!liveRun.allowsStart()) return { ok: false, error: new LiveRunDraining().message, task: this.registry.getTask(id) ?? t, draining: true };
      const heldNow = options.overridePauseHold === true ? null : this.launchHold();
      if (heldNow) return { ok: false, error: heldNow, task: this.registry.getTask(id) ?? t, launchHeld: true };
      void this.dispatcher.dispatch(id, launch);
    }
    return { ok: true, task: this.registry.getTask(id) ?? t };
  }

  /** Re-run readiness for the same reserved provider attempt without minting a retry. */
  async recheckPipelineReadiness(id: string): Promise<DispatchOutcome> {
    const task = this.registry.getTask(id);
    if (!task) return { ok: false, error: "no such task" };
    if (!conductorIntegrationEnabled()) return { ok: false, error: CONDUCTOR_UNAVAILABLE_DETAIL, task };
    if (task.kind !== "pipeline" || !task.pipelineCommissionId) {
      return { ok: false, error: "task has no Pipeline commission", task };
    }
    const commission = this.registry.pipelineCommission(task.pipelineCommissionId);
    if (!commission?.readinessRequired || commission.readiness?.permitted !== false) {
      return { ok: false, error: "Pipeline readiness is not currently blocking this task", task };
    }
    if (task.sessionId || task.status !== "running") {
      return { ok: false, error: "Pipeline task is not waiting at the readiness gate", task };
    }
    const lifecycle = PIPELINE_PROVIDERS[commission.provider].engineerLifecycle;
    if (!commission.capabilities?.readiness || !lifecycle) {
      return { ok: false, error: "the provider no longer exposes Pipeline readiness", task };
    }
    const checked = await checkPipelineCommissionReadiness(this.registry, commission, lifecycle);
    if (!checked.ok) return { ok: false, error: checked.error, task };
    const current = this.registry.getTask(id) ?? task;
    this.registry.upsertTask({
      ...current,
      error: checked.commission.readiness?.permitted
        ? null
        : checked.commission.readiness?.summary ?? "Provider readiness remains blocked",
      updatedAt: Date.now(),
    });
    return { ok: true, task: this.registry.getTask(id) ?? task };
  }

  /** Launch a ready initial provider attempt after a separate, non-launching recheck. */
  async startPipelineAfterReadiness(id: string): Promise<DispatchOutcome> {
    const task = this.registry.getTask(id);
    if (!task) return { ok: false, error: "no such task" };
    if (!conductorIntegrationEnabled()) return { ok: false, error: CONDUCTOR_UNAVAILABLE_DETAIL, task };
    if (task.kind !== "pipeline" || !task.pipelineCommissionId) {
      return { ok: false, error: "task has no Pipeline commission", task };
    }
    const commission = this.registry.pipelineCommission(task.pipelineCommissionId);
    const attempt = commission?.attempts.find(
      (candidate) => candidate.attempt === commission.activeAttempt,
    );
    if (
      !commission?.readinessRequired ||
      commission.readiness?.permitted !== true ||
      attempt?.state !== "created"
    ) {
      return { ok: false, error: "Pipeline is not ready for its initial host launch", task };
    }
    if (task.sessionId || task.status !== "running") {
      return { ok: false, error: "Pipeline task is not waiting for its initial host", task };
    }
    if (!liveRun.allowsStart()) return { ok: false, error: new LiveRunDraining().message, task, draining: true };
    void this.dispatcher.dispatch(id);
    return { ok: true, task };
  }

  /** Retire one predecessor through Registry's sole managed-session eviction path. */
  private async stopPipelineEngineerHost(taskId: string, sessionId: string): Promise<boolean> {
    return await this.registry.replacePipelineEngineerHost(taskId, sessionId, async () => {
      if (this.supervisor?.handleFor(sessionId)) await this.supervisor.stop(sessionId);
    });
  }

  /** Reserve and launch the one Mission Control-owned successor to a retryable failure. */
  async retryPipelineAttempt(id: string, input: PipelineRetry): Promise<PipelineRecoveryOutcome> {
    if (!liveRun.allowsStart()) return { ok: false, code: "task_conflict", error: new LiveRunDraining().message };
    using _operation = liveRun.track();
    const task = this.registry.getTask(id);
    if (!task) return { ok: false, code: "task_conflict", error: "no such task" };
    if (!conductorIntegrationEnabled()) {
      return { ok: false, code: "unsupported_provider", error: CONDUCTOR_UNAVAILABLE_DETAIL, task };
    }
    if (task.kind !== "pipeline" || task.pipelineCommissionId !== input.guard.commissionId) {
      return { ok: false, code: "task_conflict", error: "task has no matching Pipeline commission", task };
    }
    const commission = this.registry.pipelineCommission(input.guard.commissionId);
    if (!commission) {
      return { ok: false, code: "stale_guard", error: "the Pipeline commission no longer exists", task };
    }
    const authorized = (): boolean => pipelineRepoConsented(commission.provider, commission.repoRoot);
    if (!authorized()) {
      return pipelineRecoveryConsentFailure(task);
    }
    const lifecycle = PIPELINE_PROVIDERS[commission.provider].engineerLifecycle;
    if (!lifecycle) {
      return { ok: false, code: "unsupported_provider", error: "the provider has no Engineer lifecycle", task };
    }
    const capability = await lifecycle.capability();
    const drainRefusal = (): string | null => liveRun.allowsStart() ? null : new LiveRunDraining().message;
    const afterCapability = drainRefusal();
    if (afterCapability) return { ok: false, code: "task_conflict", error: afterCapability, task };
    if (!authorized()) {
      return pipelineRecoveryConsentFailure(task);
    }
    if (!capability.ok || !capability.value.supported) {
      return {
        ok: false,
        code: capability.ok ? "unsupported_provider" : "provider_outcome_unknown",
        error: capability.ok ? "the provider does not support Engineer recovery" : capability.error,
        task,
        ...(!capability.ok && capability.outcomeUnknown ? { outcomeUnknown: true } : {}),
      };
    }
    const prepared = await preparePipelineRetry({
      sink: this.registry,
      commission,
      guard: input.guard,
      lifecycle,
      capabilities: capability.value,
      authorized,
      beforeReserve: drainRefusal,
    });
    if (!prepared.ok) return { ...prepared, task };
    const recoveryAttempt = prepared.commission.recovery?.attempt;
    if (!recoveryAttempt) {
      return { ok: false, code: "task_conflict", error: "the retry reservation was not retained", task };
    }
    if (prepared.commission.recovery?.state === "complete") {
      return { ok: true, task: this.registry.getTask(id) ?? task };
    }
    const recoveryKey = `${prepared.commission.id}:${recoveryAttempt}`;
    if (this.pipelineRecoveries.has(recoveryKey)) {
      return { ok: false, code: "recovery_in_flight", error: "this Pipeline retry is already launching", task };
    }
    this.pipelineRecoveries.add(recoveryKey);
    const persistHostFailure = (error: string, expectedState?: "replacing_host"): void => {
      const failed = updatePipelineCommissionRecovery({
        commissionId: prepared.commission.id,
        attempt: recoveryAttempt,
        ...(expectedState ? { expectedState } : {}),
        state: "host_launch_failed",
        error,
      });
      if (failed) this.registry.upsertPipelineCommission(failed);
    };
    try {
      if (!authorized()) {
        return pipelineRecoveryConsentFailure(task);
      }
      const liveRecovery = this.registry.pipelineCommission(prepared.commission.id)?.recovery;
      if (
        liveRecovery?.attempt === recoveryAttempt &&
        liveRecovery.state === "launching_host" &&
        task.sessionId &&
        this.registry.getSession(task.sessionId)
      ) {
        const completed = updatePipelineCommissionRecovery({
          commissionId: prepared.commission.id,
          attempt: recoveryAttempt,
          state: "complete",
          error: null,
        });
        if (completed) this.registry.upsertPipelineCommission(completed);
      } else {
        liveRun.assertCanStart();
        const replacing = updatePipelineCommissionRecovery({
          commissionId: prepared.commission.id,
          attempt: recoveryAttempt,
          state: "replacing_host",
          error: null,
        });
        if (replacing) this.registry.upsertPipelineCommission(replacing);
        try {
          liveRun.assertCanStart();
          if (task.sessionId) {
            const replaced = await this.stopPipelineEngineerHost(id, task.sessionId);
            const current = this.registry.getTask(id);
            if (!replaced && current?.sessionId) {
              const error = "the Pipeline task changed host ownership before recovery replacement";
              persistHostFailure(error, "replacing_host");
              return {
                ok: false,
                code: "task_conflict",
                error,
                task: current,
              };
            }
          }
          if (!authorized()) {
            return pipelineRecoveryConsentFailure(this.registry.getTask(id) ?? task);
          }
          liveRun.assertCanStart();
          if (task.homeName) {
            const stopped = await killHome(
              task.homeName,
              undefined,
              task.homeBackend ?? null,
              task.terminalResourceId,
            );
            if (!stopped.asked || !stopped.ok) {
              throw new Error(stopped.error ?? `no terminal backend could stop ${task.homeName}`);
            }
            const current = this.registry.getTask(id);
            if (current?.homeName === task.homeName) {
              this.registry.upsertTask({
                ...current,
                homeName: null,
                homeBackend: null,
                terminalResourceId: null,
                updatedAt: Date.now(),
              });
            }
          }
          if (!authorized()) {
            return pipelineRecoveryConsentFailure(this.registry.getTask(id) ?? task);
          }
          const launchTask = this.registry.getTask(id);
          const launchCommission = this.registry.pipelineCommission(prepared.commission.id);
          if (
            !launchTask || launchTask.kind !== "pipeline" ||
            launchTask.pipelineCommissionId !== prepared.commission.id ||
            launchTask.status !== "running" || launchTask.sessionId ||
            launchCommission?.activeAttempt !== recoveryAttempt ||
            launchCommission.recovery?.kind !== "retry" ||
            launchCommission.recovery.attempt !== recoveryAttempt ||
            launchCommission.recovery.state !== "replacing_host"
          ) {
            const error = "the Pipeline task or recovery ownership changed before host launch";
            persistHostFailure(error, "replacing_host");
            return {
              ok: false,
              code: "task_conflict",
              error,
              task: launchTask ?? task,
            };
          }
          liveRun.assertCanStart();
          await this.dispatcher.dispatch(id);
        } catch (error) {
          if (error instanceof LiveRunDraining) throw error;
          const message = error instanceof Error ? error.message : String(error);
          persistHostFailure(message);
          return { ok: false, code: "host_launch_failure", error: message, task: this.registry.getTask(id) ?? task };
        }
      }
      const current = this.registry.getTask(id) ?? task;
      const latest = this.registry.pipelineCommission(prepared.commission.id);
      if (!latest?.recovery || latest.recovery.attempt !== recoveryAttempt) {
        return {
          ok: false,
          code: "task_conflict",
          error: "the retry recovery state changed during launch",
          task: current,
        };
      }
      const outcome = pipelineRecoveryOutcomeFor(latest.recovery);
      return outcome.ok ? { ok: true, task: current } : { ...outcome, task: current };
    } catch (error) {
      if (!(error instanceof LiveRunDraining)) throw error;
      return { ok: false, code: "task_conflict", error: error.message, task: this.registry.getTask(id) ?? task };
    } finally {
      this.pipelineRecoveries.delete(recoveryKey);
    }
  }

  /** Refresh review evidence for one direct provider successor without adopting it. */
  async refreshPipelineSuccessor(id: string, input: PipelineRetry): Promise<PipelineRecoveryOutcome> {
    const task = this.registry.getTask(id);
    if (task && !conductorIntegrationEnabled()) {
      return { ok: false, code: "unsupported_provider", error: CONDUCTOR_UNAVAILABLE_DETAIL, task };
    }
    const commission = task?.pipelineCommissionId
      ? this.registry.pipelineCommission(task.pipelineCommissionId)
      : null;
    if (!task || !commission) {
      return { ok: false, code: "task_conflict", error: "no such Pipeline commission", ...(task ? { task } : {}) };
    }
    const authorized = (): boolean => pipelineRepoConsented(commission.provider, commission.repoRoot);
    if (!authorized()) {
      return pipelineRecoveryConsentFailure(task);
    }
    const before = pipelineRecoveryGuard(commission);
    if (!before || !pipelineGuardsMatch(before, input.guard)) {
      return { ok: false, code: "stale_guard", error: "the failed Engineer attempt changed", task };
    }
    await refreshPipelineCommission(this.registry, commission, { refreshSuccessor: true });
    if (!authorized()) {
      return pipelineRecoveryConsentFailure(task);
    }
    const latest = this.registry.pipelineCommission(commission.id);
    const after = latest ? pipelineRecoveryGuard(latest) : null;
    if (!latest || !after || !pipelineGuardsMatch(after, input.guard)) {
      return { ok: false, code: "stale_guard", error: "the failed Engineer attempt changed during inspection", task };
    }
    return { ok: true, task: this.registry.getTask(id) ?? task };
  }

  /** Adopt one revalidated external successor before replaying any of its journal. */
  async adoptPipelineSuccessor(id: string, input: PipelineAdoptSuccessor): Promise<PipelineRecoveryOutcome> {
    const task = this.registry.getTask(id);
    if (task && !conductorIntegrationEnabled()) {
      return { ok: false, code: "unsupported_provider", error: CONDUCTOR_UNAVAILABLE_DETAIL, task };
    }
    const commission = task?.pipelineCommissionId
      ? this.registry.pipelineCommission(task.pipelineCommissionId)
      : null;
    if (!task || !commission) {
      return { ok: false, code: "task_conflict", error: "no such Pipeline commission", ...(task ? { task } : {}) };
    }
    const authorized = (): boolean => pipelineRepoConsented(commission.provider, commission.repoRoot);
    if (!authorized()) {
      return pipelineRecoveryConsentFailure(task);
    }
    if (!completedPipelineAdoptionMatches(commission, input)) {
      const lifecycle = PIPELINE_PROVIDERS[commission.provider].engineerLifecycle;
      if (!lifecycle) {
        return { ok: false, code: "unsupported_provider", error: "the provider has no Engineer lifecycle", task };
      }
      const capability = await lifecycle.capability();
      if (!authorized()) {
        return pipelineRecoveryConsentFailure(task);
      }
      if (!capability.ok || !capability.value.supported) {
        return {
          ok: false,
          code: capability.ok ? "unsupported_provider" : "provider_outcome_unknown",
          error: capability.ok ? "the provider does not support Engineer recovery" : capability.error,
          task,
        };
      }
      const adopted = await adoptValidatedPipelineSuccessor({
        sink: this.registry,
        commission,
        guard: input.guard,
        candidateEngineerRunId: input.candidateEngineerRunId,
        candidateRevision: input.candidateRevision,
        candidateFingerprint: input.candidateFingerprint,
        lifecycle,
        authorized,
      });
      if (!adopted.ok) return { ...adopted, task };
    }
    if (!authorized()) {
      return pipelineRecoveryConsentFailure(this.registry.getTask(id) ?? task);
    }
    if (task.sessionId) {
      try {
        await this.stopPipelineEngineerHost(id, task.sessionId);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.warn(
          `[pipelines] successor adopted, but the predecessor host could not be retired: ${detail.slice(0, 500)}`,
        );
      }
    }
    return { ok: true, task: this.registry.getTask(id) ?? task };
  }

  /** Settle a failed commission only when the browser still names its exact predecessor. */
  async settlePipelineCommission(
    id: string,
    input: PipelineRetry,
    action: "abandon" | "cancel",
  ): Promise<PipelineRecoveryOutcome> {
    const task = this.registry.getTask(id);
    const commission = task?.pipelineCommissionId
      ? this.registry.pipelineCommission(task.pipelineCommissionId)
      : null;
    const guard = commission ? pipelineRecoveryGuard(commission) : null;
    if (!task || !commission || !guard || !pipelineGuardsMatch(guard, input.guard)) {
      return { ok: false, code: "stale_guard", error: "the Pipeline commission changed", ...(task ? { task } : {}) };
    }
    if (!pipelineRepoConsented(commission.provider, commission.repoRoot)) {
      return pipelineRecoveryConsentFailure(task);
    }
    if (action === "cancel") {
      const cancelled = await this.cancel(id);
      return cancelled.ok
        ? { ok: true, task: this.registry.getTask(id) ?? task }
        : { ok: false, code: "task_conflict", error: cancelled.error ?? "Pipeline cancellation failed", task };
    }
    if (task.sessionId) {
      try {
        await this.stopPipelineEngineerHost(id, task.sessionId);
      } catch (error) {
        return {
          ok: false,
          code: "task_conflict",
          error: `could not retire the Engineer host before abandoning: ${error instanceof Error ? error.message : String(error)}`,
          task,
        };
      }
    }
    if (!pipelineRepoConsented(commission.provider, commission.repoRoot)) {
      return pipelineRecoveryConsentFailure(this.registry.getTask(id) ?? task);
    }
    let abandoned;
    try {
      abandoned = cancelPipelineCommission({
        commissionId: commission.id,
        reason: "Operator abandoned the failed Engineer commission",
      });
    } catch (error) {
      return {
        ok: false,
        code: "task_conflict",
        error: `could not abandon the Engineer commission: ${error instanceof Error ? error.message : String(error)}`,
        task: this.registry.getTask(id) ?? task,
      };
    }
    this.registry.upsertPipelineCommission(abandoned);
    const current = this.registry.getTask(id) ?? task;
    this.registry.upsertTask({
      ...current,
      status: "failed",
      sessionId: null,
      error: "Pipeline commission abandoned by operator",
      updatedAt: Date.now(),
    });
    return { ok: true, task: this.registry.getTask(id) ?? task };
  }

  /**
   * Edit a task - the dispatch modal reopened on a card, or the backlog column's
   * priority picker and enable/disable toggle.
   *
   * The status guard applies to the PROVISIONING fields only, and that split is the
   * whole rule. The moment a task dispatches, its title has supplied a git branch and an
   * initial terminal home name (see `autoTitleThenDispatch`), and its intent has already
   * been typed at an agent. A title edit after that point would change the card without
   * propagating to those resources, which is worse than a refusal. Every
   * other status is a conflict the caller shows, not retries.
   *
   * Dependencies share that guard because changing them can change whether launch is
   * allowed, and `enabled` shares it because it is the same kind of statement: it
   * decides whether the autopilot may start this item, and a task that already started
   * has no such question left to answer.
   * `priority` and `labels` are exempt because nothing is provisioned from them. They
   * are annotation, so re-marking a RUNNING task `blocker` is safe, and re-marking a
   * finished one keeps the record honest - the two things the guard above is protecting
   * simply are not at stake. Refusing them would make the board's priority picker dead
   * the instant its card was dispatched, for no reason anyone could name.
   *
   * Waits out any in-flight titling for the same reason `dispatch` does, inverted: the
   * model writes the whole row back when it lands, so an edit applied before it would be
   * silently reverted a beat later, in front of an operator who watched their text go in.
   */
  async update(
    id: string,
    patch: UpdateTask,
    options: { backlogOnly?: boolean; commitIf?: (current: Task) => boolean } = {},
  ): Promise<Ok & { task?: Task; before?: Task }> {
    // Support durable annotation-only work stream move on a pruned terminal task without
    // resurrecting resources or re-admitting the pruned task into Registry.tasks.
    if (
      !options.backlogOnly &&
      !this.registry.getTask(id) &&
      !patch.previewOnly &&
      isAnnotationOnlyUpdate(patch) &&
      Object.keys(patch).length === 1 &&
      "workStreamId" in patch
    ) {
      const durable = getDurableTask(id);
      if (!durable) return { ok: false, error: "no such task" };
      if (options.commitIf && !options.commitIf(durable)) {
        return { ok: false, error: COMMIT_PRECONDITION_FAILED };
      }
      const targetStreamId = patch.workStreamId ?? null;
      const moved = this.workStreams
        ? this.workStreams.movePrunedTask(id, targetStreamId)
        : movePrunedTaskMembership({
            taskId: id,
            targetWorkStreamId: targetStreamId,
            refreshSession: (sessionId, movedTaskId, streamId) => {
              this.registry.refreshSessionWorkStream(sessionId, movedTaskId, streamId);
            },
          });
      if (!moved.ok) return moved;
      return { ok: true, task: getDurableTask(id) ?? { ...durable, workStreamId: targetStreamId, updatedAt: Date.now() } };
    }
    // Preparation can await tool availability or the plan-storage lock after reading its base
    // row, and writing the prepared row would undo anything written meanwhile, a dispatch
    // included. A dashboard edit prepares once more from the newer row, which re-runs every
    // check; an MCP edit is refused outright and must also still name a shelved row.
    for (let attempt = 0; ; attempt++) {
      const prepared = await this.prepareUpdate(id, patch);
      if (!prepared.ok) return prepared;
      const current = this.registry.getTask(id);
      if (!current) return { ok: false, error: "no such task" };
      if (options.backlogOnly && current.status !== "backlog") {
        return { ok: false, error: `task is ${current.status}, not in the backlog` };
      }
      if (current === prepared.base) {
        // Checked in the same synchronous step as the write, so nothing can land in between.
        if (options.commitIf && !options.commitIf(current)) return { ok: false, error: COMMIT_PRECONDITION_FAILED };
        if (!patch.previewOnly && "workStreamId" in patch && patch.workStreamId !== undefined) {
          const checked = this.validateExplicitWorkStream(patch.workStreamId);
          if (!checked.ok) return { ok: false, error: checked.error };
        }
        if (!patch.previewOnly) this.registry.upsertTask(prepared.task);
        return { ok: true, task: prepared.task, ...(patch.previewOnly ? { before: prepared.base } : {}) };
      }
      if (options.backlogOnly || attempt > 0) {
        return { ok: false, error: "task changed while preparing the update; retry" };
      }
    }
  }

  /**
   * Everything `update` decides, without the write: the row this patch would produce, or
   * the refusal. Split out so a bulk edit can check every task before it writes any of them.
   *
   * `base` is the row the result was built from. A caller that holds the result across
   * another await compares it against the live row before writing, because the result
   * carries every field of that row and would otherwise put back anything written since.
   */
  private async prepareUpdate(
    id: string,
    patch: UpdateTask,
  ): Promise<{ ok: true; task: Task; base: Task } | { ok: false; error: string }> {
    await this.titling.get(id);
    const t = this.registry.getTask(id);
    if (!t) return { ok: false, error: "no such task" };
    if (patch.agent !== undefined && patch.agent !== t.agent && capabilitiesFor(patch.agent).interactiveDispatchOnly) {
      return { ok: false, error: dispatchHarnessUnavailable(patch.agent, false)! };
    }
    // A voice practice agent is one because of its labels, title and intent: its launch reads
    // them to run the scripted player instead of `claude` (`voice-practice/launch.ts`), and its
    // cleanup reads them to find it. Voice practice owns these tasks, so no edit may change that.
    if (isVoicePracticeTask(t)) {
      return { ok: false, error: "Voice practice manages this task, so it cannot be edited. Close it from voice practice." };
    }
    let planChangeDependencies: TaskDependency[] | undefined;
    if (patch.planInputChange || patch.previewOnly) {
      if (t.status !== "backlog") return { ok: false, error: "task is not in the backlog" };
    }
    if (patch.planInputChange) {
      if (patch.planInputs !== undefined || patch.dependencies !== undefined) return { ok: false, error: "Use planInputChange separately from planInputs and dependencies" };
      try {
        const { from, to, expectedUpdatedAt } = patch.planInputChange;
        if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== t.updatedAt) throw new PlanStoreError("Task changed; reopen the editor and preview again");
        const index = (t.planInputs ?? []).findIndex(input => input.repoKey === from.repoKey && input.planId === from.planId && input.revision === from.revision && JSON.stringify(input.files) === JSON.stringify(from.files));
        if (index < 0) throw new PlanStoreError("Pinned input changed; reopen the editor and preview again");
        validatePlanInputs([to], [t.repoRoot, ...t.extraRepos.map(r => r.repoRoot)]);
        const planInputs = [...t.planInputs!];
        planInputs[index] = to;
        const saved = planRevisionRecord(to.planId, to.revision);
        const source = saved.task_id ? this.getDurable(saved.task_id) ?? null : null;
        const selection = selectPinChangeDependencies({
          current: t.dependencies,
          from: { input: from, origin: planRevisionRecord(from.planId, from.revision) },
          to: { input: to, origin: saved },
          remainingPins: planInputs.map(input => ({ input, origin: planRevisionRecord(input.planId, input.revision) })),
          storage: readPlanRevision(to.planId, to.revision).manifest.policy.storage,
          published: Boolean(publicationReceipt(to)),
          source,
          bindings: saved.task_id
            ? [taskWorkEpisodeForTask(saved.task_id), ...historicalTaskWorkEpisodeBindingsForTask(saved.task_id)]
              .filter((binding): binding is TaskWorkEpisodeBinding => binding !== null)
            : [],
          now: Date.now(),
        });
        const { dependencies, addition, mergeCandidate } = selection;
        if (addition) {
          const candidates = [...dependencies];
          if (mergeCandidate) {
            const mergedUrl = this.mergeUrlForDependency(mergeCandidate.edge, "");
            if (mergedUrl) candidates.push({ ...mergeCandidate.edge, prUrl: mergedUrl,
              satisfiedAt: mergeCandidate.mergedAt ?? Date.now() });
          }
          if (addition.type === "task" && source?.status === "done"
            && !candidates.some(edge => dependencyKey(edge) === dependencyKey(addition))) {
            throw new PlanStoreError(`Completed replacement origin ${JSON.stringify(source.title)} has no merge proof for work episode ${saved.episode_id ?? "unknown"}. Select a revision with verified merge proof.`);
          }
          dependencies.push(...this.resolveDependencies([addition], t.id, candidates));
        }
        if (dependencies.length > MAX_TASK_DEPENDENCIES) throw new TaskDependencyError("Too many task dependencies");
        planChangeDependencies = dependencies;
        patch = { ...patch, planInputs, dependencies: dependencies.map(dependencyInputOf) };
      } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
    }
    if (this.assigningTasks.has(id) && !isAnnotationOnlyUpdate(patch)) {
      return { ok: false, error: "task is being assigned" };
    }
    if (
      t.sessionId
      && patch.workflowId !== undefined
      && patch.workflowId !== t.workflowId
    ) {
      return {
        ok: false,
        error: "the after-work workflow cannot change once the task has a session",
      };
    }
    if (t.status !== "backlog" && !isAnnotationOnlyUpdate(patch)) {
      return { ok: false, error: `task is ${t.status}, not in the backlog` };
    }
    if (!isAnnotationOnlyUpdate(patch) && !taskAllowsBacklog({ kind: patch.kind ?? t.kind, scheduleId: t.scheduleId })) {
      return { ok: false, error: taskKindBacklogRefusal(patch.kind ?? t.kind) };
    }
    // Checked here because only the stored row knows its kind. Taking one off stays allowed.
    if (patch.callSign && !taskKindTakesCallSign(patch.kind ?? t.kind)) {
      return { ok: false, error: RESIDENT_CALL_SIGN_REFUSAL };
    }
    if ("workStreamId" in patch) {
      if (taskKindCreator(patch.kind ?? t.kind) === "resident-launch") {
        return { ok: false, error: "Resident tasks stay in Default and cannot be moved." };
      }
      const checked = this.validateExplicitWorkStream(patch.workStreamId ?? null);
      if (!checked.ok) return { ok: false, error: checked.error };
    }
    const intent = patch.intent?.trim() ?? t.intent;
    const title = patch.title?.trim();
    // No edit makes a task a practice agent: the identity is the practice start's to write
    // (`createVoicePracticeAgent`), and a practice agent itself is refused any edit above.
    // Judged on the values the row will store, as `create` judges them, so padding cannot hide it.
    const storedTitle = title === undefined ? t.title : title || deriveTitle(intent);
    const identity = { labels: patch.labels ?? t.labels, title: storedTitle, intent };
    if (isVoicePracticeTask(identity)) {
      return { ok: false, error: VOICE_PRACTICE_IDENTITY_REFUSAL };
    }
    // Giving a task a reserved call sign is refused; a task that already held one from before
    // the names were kept may still be saved with it, so an unrelated edit never forces a rename.
    if (patch.callSign && normalizeSpokenName(patch.callSign) !== normalizeSpokenName(t.callSign ?? "")) {
      const refusal = callSignReservationRefusal(identity, patch.callSign) ??
        wakeWordNameRefusal(patch.callSign, requiredWakeWord(), "call sign");
      if (refusal) return { ok: false, error: refusal };
    }
    const agent = patch.agent ?? t.agent;
    const agentChanged = agent !== t.agent;
    const model = patch.model === undefined ? (agentChanged ? null : t.model) : patch.model;
    const effort = patch.effort === undefined ? (agentChanged ? null : t.effort) : patch.effort;
    if (effort !== null && !supportsEffort(agent, effort)) {
      return { ok: false, error: `reasoning effort ${effort} is not supported by ${agent}` };
    }
    // A pin from before the advisor moved to Settings -> Harnesses can only be cleared here,
    // never set (the patch schema accepts only null). Reset with the model and effort on an
    // agent change: a pin chosen for Claude means nothing to a harness with no advisor.
    const advisorModel = patch.advisorModel === undefined
      ? (agentChanged ? null : t.advisorModel)
      : patch.advisorModel;
    if (advisorModel !== null && !supportsAdvisor(agent, advisorModel)) {
      return { ok: false, error: `an advisor override (${advisorModel}) is not supported by ${agent}` };
    }
    // A move to a kind that cannot carry a Persona drops the one the task held, the way an agent
    // change drops model and effort. Naming one for such a kind is refused, and so is a newly
    // named Persona that no longer exists. One already stored is not re-checked on an unrelated
    // edit: the launch refuses it, and the editor is where the operator takes it off.
    const kind = patch.kind ?? t.kind;
    const personaId = patch.personaId === undefined
      ? (taskKindPersonaRefusal(kind) ? null : t.personaId)
      : patch.personaId;
    if (personaId !== null) {
      const problem = personaId === t.personaId
        ? taskKindPersonaRefusal(kind)
        : this.personaProblem(kind, personaId);
      if (problem) return { ok: false, error: problem };
    }
    // A drained backlog task can still own checkouts. Both the repository roots and their
    // order address the retained worktrees, so only a reclaimed task can replace them.
    const changesRepositories = patch.extraRepoRoots !== undefined
      || (patch.repoRoot !== undefined && patch.repoRoot !== t.repoRoot);
    if (changesRepositories && taskHoldsLaunchResources(t)) {
      return { ok: false, error: "reclaim the retained terminal or worktrees before editing the task's repositories" };
    }
    const extraRepos =
      patch.extraRepoRoots === undefined
        ? t.extraRepos
        : patch.extraRepoRoots.map((repoRoot) => ({
            repoRoot,
            worktreePath: null,
            branch: null,
            provider: null,
            worktreeLeaseId: null,
            baseSha: null,
            prUrl: null,
            prState: null,
            mergedAt: null,
          }));
    // The primary must not also be attached as a secondary, asked of the set this edit
    // RESULTS in rather than of the field it happened to touch.
    //
    // The route resolves and checks whenever `extraRepoRoots` is in the patch, but that is
    // only half the collision: moving the PRIMARY onto a path already attached sends a patch
    // carrying `repoRoot` alone (`taskUpdatePatch` names a field only when it changed), and
    // nothing in that direction was looking. The task would save with one repo listed twice,
    // and the failure would surface much later as a raw `git worktree add` error during the
    // all-or-nothing unwind - a message that names neither the duplicate nor the edit.
    //
    // A string comparison rather than a re-resolution, deliberately: both sides are already
    // canonical roots by this type's contract, and re-resolving a repo set the edit did not
    // touch would make a task uneditable the moment one of its directories went away.
    const collision = extraRepos.find((entry) => entry.repoRoot === (patch.repoRoot ?? t.repoRoot));
    if (collision) {
      return {
        ok: false,
        error:
          `${collision.repoRoot} is attached to this task as another repo - detach it before ` +
          `making it the primary`,
      };
    }
    // Asked of the agent this edit RESULTS in, which is what catches the case a check on
    // the incoming repo set alone would miss: switching a multi-repo task onto a harness
    // whose write scope cannot leave its cwd, without touching the repos at all.
    if (extraRepos.length > 0 && !capabilitiesFor(agent).multiRepoDispatch) {
      return {
        ok: false,
        error: `${agent} cannot be given write access to more than one repo`,
      };
    }
    const missionToolsTask = {
      kind: patch.kind ?? t.kind,
      workflowId: patch.workflowId === undefined ? t.workflowId : patch.workflowId,
      grillFirst: resolveGrillFirstPin(patch.kind ?? t.kind, patch.grillFirst, t),
    };
    if (
      (patch.agent !== undefined || patch.kind !== undefined || patch.workflowId !== undefined
        || patch.grillFirst !== undefined) &&
      (kindMissionMcpRequirement(
        missionToolsTask,
        null,
        this.workflowEvidenceEnabledForTask(missionToolsTask),
      ) || (this.submitWorkTextFor(missionToolsTask) !== null && capabilitiesFor(agent).missionTools !== null))
    ) {
      const tools = await (this.startupDeps.missionTools ?? missionToolsAvailability)(agent);
      if (!tools.available) return { ok: false, error: tools.reason! };
    }
    const becomesPlan = patch.kind === "plan" && t.kind !== "plan";
    let planPolicy = t.planPolicy;
    let workflowId = patch.workflowId === undefined ? t.workflowId : patch.workflowId;
    // A row edited into a kind with no backlog of its own - a chat a mission filed - takes
    // that kind's None instead of inheriting the previous kind's review Workflow. Launch arms
    // whatever the row names without asking its kind, so a kind-only patch must not carry it
    // over; a Workflow the patch names is refused below with `CHAT_WORKFLOW_REFUSAL`.
    if (patch.workflowId === undefined && patch.kind !== undefined && patch.kind !== t.kind
      && !taskKindAllowsBacklog(patch.kind)) {
      workflowId = null;
    }
    try {
      if (patch.planStorage !== undefined && (patch.kind ?? t.kind) !== "plan") {
        throw new PlanStoreError("Plan storage is only available for plan tasks");
      }
      if (patch.planStorage !== undefined || becomesPlan) {
        if (t.planPolicyError) throw new PlanStoreError(t.planPolicyError);
        const requested = newPlanPolicy(patch.planStorage);
        // Storage edits preserve the task's HTML preference; only new policies read it anew.
        planPolicy = { ...requested, commitPlanHtml: t.planPolicy?.commitPlanHtml ?? requested.commitPlanHtml };
        if (planPolicy.storage !== (t.planPolicy?.storage ?? "repository")) {
          if (await taskPlanStorageLocked(t)) throw new PlanStoreError("Plan storage is locked after planning starts; existing plans cannot be moved");
        }
        const rows = getWorkflowPolicy().kindWorkflowDefaults;
        const builtins = builtinWorkflowDefaults();
        const storedAs = t.planPolicy?.storage ?? "repository";
        const followed = becomesPlan ? builtins
          : planPolicy.storage === storedAs ? undefined
            // A None plan row makes a stored null look like the default; it is an opt-out.
            : followedDefaults(t.workflowId, t.workflowId ? workflowEngineOfId(t.workflowId) : null, "plan", rows, builtins, storedAs);
        if (patch.workflowId === undefined && followed) workflowId = taskDefaultWorkflowId("plan", rows, followed, planPolicy.storage);
      }
      const roots = [patch.repoRoot ?? t.repoRoot, ...(patch.extraRepoRoots ?? t.extraRepos.map((r) => r.repoRoot))];
      validatePlanInputs(patch.planInputs ?? t.planInputs ?? [], roots);
      for (const edge of patch.dependencies ?? t.dependencies) {
        if (edge.type === "plan") validatePlanInputs([{ repoKey: edge.repoKey, planId: edge.planId, revision: edge.revision, files: ["plan.md"] }], roots);
      }
      if (planPolicy?.storage === "local" && (patch.kind ?? t.kind) === "plan") {
        const problem = localWorkflowProblem(workflowId, this.localPlanStore && workflowId ? this.localPlanStore({ workflowId }) : undefined);
        if (problem) return { ok: false, error: problem };
      }
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
    let dependencies = t.dependencies;
    if (patch.planInputs !== undefined && patch.dependencies === undefined) {
      try { validatePlanInputDependencies({ planInputs: patch.planInputs, dependencies }); } catch (error) { return { ok: false, error: String(error) }; }
    }
    try {
      if (patch.dependencies !== undefined) {
        dependencies = this.resolveDependencies(patch.dependencies, t.id, planChangeDependencies ?? t.dependencies);
        validatePlanInputDependencies({ planInputs: patch.planInputs ?? t.planInputs, dependencies });
      }
    } catch (error) {
      if (error instanceof TaskDependencyError || error instanceof PlanStoreError) return { ok: false, error: error.message };
      throw error;
    }
    // A kind with no backlog of its own never waits on other work, even on the one row that
    // may hold it - a chat a Recurring Mission filed. Checked on the RESULT, so an edit that
    // turns a dependent task into a chat is refused as surely as one that adds an edge to a chat.
    if (!isAnnotationOnlyUpdate(patch) && !taskKindAllowsBacklog(patch.kind ?? t.kind) && dependencies.length > 0) {
      return { ok: false, error: CHAT_DEPENDENCY_REFUSAL };
    }
    // Nor does it run after-work: the only chat a non-annotation edit can reach is one a
    // Recurring Mission filed (the status guard above keeps every other edit to the backlog),
    // and that run exists so nothing reviews it. Asked of the RESULT, so naming a Workflow on
    // an existing chat and switching a row to chat with one are both refused. A priority or
    // label edit is left alone: it also reaches a running hand-dispatched chat, which may
    // hold the Workflow it opted into in Dispatch, and the edit does not touch it.
    if (!isAnnotationOnlyUpdate(patch) && !taskKindAllowsBacklog(patch.kind ?? t.kind) && workflowId !== null) {
      return { ok: false, error: CHAT_WORKFLOW_REFUSAL };
    }
    const grillFirst = resolveGrillFirstPin(patch.kind ?? t.kind, patch.grillFirst, t);
    const next: Task = {
      ...t,
      repoRoot: patch.repoRoot ?? t.repoRoot,
      extraRepos,
      intent,
      // Emptying the title asks for one to be derived again - and from the intent as it
      // now reads, not the one the task was first shelved under. Derived here rather than
      // re-run through the model: an edit is a synchronous answer to a click, and the
      // titling wait it would cost buys a nicety on a name the operator is looking at and
      // can simply type.
      title: storedTitle,
      kind: patch.kind ?? t.kind,
      agent,
      // Read by `in`, not by truthiness: `priority: null` is a caller deliberately
      // clearing the field back to unset, and `?? t.priority` would silently ignore them.
      priority: "priority" in patch ? (patch.priority ?? null) : t.priority,
      labels: patch.labels ?? t.labels,
      dependencies,
      ...(patch.planInputs === undefined ? {} : { planInputs: patch.planInputs, planInputError: null }),
      ...(planPolicy === t.planPolicy ? {} : { planPolicy }),
      // Written only when the pin moves, like the plan policy above: an edit that leaves it
      // alone (a retriage, a retitle) must not add a key the task did not carry.
      ...(grillFirst === (t.grillFirst ?? false) ? {} : { grillFirst }),
      // Guarded by the status check above, like the provisioning fields and unlike
      // priority/labels: it is a statement about scheduling, and there is nothing left
      // to schedule once the task has left the backlog.
      enabled: patch.enabled ?? t.enabled,
      // `undefined` leaves an override as it stands unless the agent changed; `null` is
      // the caller clearing it, which is a value the row can hold and cannot use `??`.
      model,
      effort,
      advisorModel,
      personaId,
      // Annotation, like priority: `undefined` leaves it and `null` takes it off, and either may
      // reach a running task (`isAnnotationOnlyUpdate`).
      ...(patch.callSign === undefined ? {} : { callSign: patch.callSign }),
      // A recorded Persona refusal is answered by choosing another Persona (or none), so that
      // edit returns the task to autopilot. Any other recorded error is left for its own fix.
      ...(personaId !== t.personaId && isPersonaLaunchRefusal(t.error) ? { error: null } : {}),
      // Like model and effort, this is provisioning intent: it can change while shelved
      // and is frozen once the session that will carry the binding has launched.
      workflowId,
      ...(patch.workStreamId === undefined ? {} : { workStreamId: patch.workStreamId }),
      updatedAt: Date.now(),
    };
    // When the saved prompt's text changed, and only then: the editable intent's carry-over
    // (phase 5) weighs this against the newest intent change from an earlier conversation.
    if (intent !== t.intent) next.intentEditedAt = next.updatedAt;
    return { ok: true, task: next, base: t };
  }

  /**
   * Apply one change to several backlog tasks: all of them, or none.
   *
   * Every task is checked by `prepareUpdate`, the same checks a single edit gets, before any
   * row is written. The first refusal ends the request with the task's title in the message,
   * so the operator can find the card that stopped it. The rows are then written in one
   * transaction (`Registry.upsertTasks`).
   *
   * Two things a single edit cannot meet need checking here.
   *
   *  - A prerequisite that is itself in the selection. Each task's cycle check reads the
   *    STORED graph, so two selected tasks that each gained the other would each pass on
   *    their own and deadlock together. The selection's own members are refused as
   *    prerequisites outright instead.
   *  - A row written while the others were being checked. Preparation awaits (titling, the
   *    Mission tools probe), and the prepared rows carry every field of the row they were
   *    built from. Writing one over a newer row would silently undo that newer write, so
   *    the whole request is refused and the operator can apply it again. The check compares
   *    the whole row, not `updatedAt`: two writes in one millisecond share a timestamp, and
   *    a timestamp match would wave the second one through to be overwritten.
   *
   * Backlog only, even for priority and labels, which a single edit allows in any status.
   * The board only lets backlog cards be selected, and a selection that had partly left
   * the backlog is one the operator is no longer looking at.
   */
  async bulkUpdate(
    input: BulkUpdateTasks,
  ): Promise<Ok & { taskId?: string; tasks?: Task[] }> {
    const selected = new Set(input.taskIds);
    const circular = input.dependencies?.add.find(
      (dependency) => dependency.type === "task" && selected.has(dependency.taskId),
    );
    if (circular) {
      return {
        ok: false,
        error: "a selected task cannot also be a prerequisite of the selection",
      };
    }
    // `seen` is the exact row each result was built from, serialized as it was read. Every
    // registry write REPLACES a task object rather than editing it, so any write since shows
    // up as a different row here, whatever its timestamp says.
    const prepared: Array<{ task: Task; base: Task; seen: string }> = [];
    for (const id of input.taskIds) {
      // Titling rewrites the whole row when it lands, so wait it out BEFORE reading the row
      // the label and dependency lists are built from. Reading first would build them from a
      // row that `prepareUpdate` (which waits too) then no longer prepares from.
      await this.titling.get(id);
      const t = this.registry.getTask(id);
      if (!t) return { ok: false, error: "no such task", taskId: id };
      if (t.status !== "backlog") {
        return { ok: false, error: `"${t.title}" is ${t.status}, not in the backlog`, taskId: id };
      }
      const share = bulkTaskPatch(t, input);
      if (!share.ok) return { ok: false, error: `"${t.title}" ${share.error}`, taskId: id };
      const built = JSON.stringify(t);
      const r = await this.prepareUpdate(id, share.patch);
      if (!r.ok) {
        return {
          ok: false,
          error: r.error === "no such task" ? r.error : `"${t.title}": ${r.error}`,
          taskId: id,
        };
      }
      // The lists in the patch replace the task's own, so they are only right for the row
      // they were built from. A write that landed between building them and preparing would
      // be erased by them, and the final check below compares against the PREPARED row, so
      // it would not see it. Refuse here instead.
      const seen = JSON.stringify(r.base);
      if (seen !== built) {
        return {
          ok: false,
          error: `"${t.title}" changed while this edit was being checked - apply it again`,
          taskId: id,
        };
      }
      prepared.push({ task: r.task, base: r.base, seen });
    }
    for (const { task, base, seen } of prepared) {
      const live = this.registry.getTask(task.id);
      if (!live || live.status !== "backlog" || JSON.stringify(live) !== seen) {
        return {
          ok: false,
          error: `"${base.title}" changed while this edit was being checked - apply it again`,
          taskId: task.id,
        };
      }
    }
    if ("workStreamId" in input.set && input.set.workStreamId !== undefined) {
      const checked = this.validateExplicitWorkStream(input.set.workStreamId);
      if (!checked.ok) return { ok: false, error: checked.error };
    }
    const tasks = prepared.map(({ task }) => task);
    this.registry.upsertTasks(tasks);
    return { ok: true, tasks };
  }

  /**
   * Delete several backlog tasks, one at a time.
   *
   * NOT all-or-nothing, and it cannot be. `remove` reclaims resources outside SQLite, and a
   * reclaimed worktree cannot be put back if a later task refuses. So every id is checked
   * FIRST (it exists and is still in the backlog), which catches the refusals a selection
   * can predictably meet. Only then are the tasks removed, and any that still fail are
   * reported by id beside the ones that went, so the caller can say exactly which cards
   * are still there.
   */
  async bulkRemove(
    ids: readonly string[],
  ): Promise<Ok & { removed: string[]; failed: Array<{ taskId: string; error: string }> }> {
    for (const id of ids) {
      const t = this.registry.getTask(id);
      if (!t) return { ok: false, error: "no such task", removed: [], failed: [] };
      if (t.status !== "backlog") {
        return {
          ok: false,
          error: `"${t.title}" is ${t.status}, not in the backlog`,
          removed: [],
          failed: [],
        };
      }
      if (isTaskSourceCloseInFlight(id)) {
        return {
          ok: false,
          error: `"${t.title}" has an upstream source close in progress - wait for it to finish`,
          removed: [],
          failed: [],
        };
      }
    }
    const removed: string[] = [];
    const failed: Array<{ taskId: string; error: string }> = [];
    for (const id of ids) {
      const r = await this.remove(id);
      if (r.ok) removed.push(id);
      else failed.push({ taskId: id, error: r.error ?? "could not delete the task" });
    }
    if (failed.length === 0) return { ok: true, removed, failed };
    const first = failed[0]!;
    const title = this.registry.getTask(first.taskId)?.title;
    return {
      ok: false,
      error: `${failed.length} of ${ids.length} could not be deleted${title ? ` - "${title}": ${first.error}` : `: ${first.error}`}`,
      removed,
      failed,
    };
  }

  /**
   * Apply only source-owned content, atomically with its accepted comparison baseline.
   *
   * With `relates` (the source's kind can relate), the content's `blockedBy` is the
   * `dependencies` group and is compared and applied too: see `sourceSyncedDependencies`.
   * Synced edges a hand edit would refuse (the resolver's rules, the dependency limit, or a
   * pinned plan input losing its prerequisite) refuse the whole update with `refused: true`,
   * and `cycle: true` when the refusal is a cycle, so nothing is half-applied and the caller
   * can say why.
   */
  async applySourceContent(
    id: string,
    source: TaskSourceRef,
    expected: SourceContent,
    content: SourceContent,
    persist: (kindDefaults: SourceKindDefaults | undefined) => void,
    stillCurrent: () => boolean,
    relates = false,
    /**
     * The item's parent as the source reports it now. Source-owned display data outside the
     * merge: overwritten whenever given, with no group and no conflict review. Undefined
     * leaves the stored parent as it is.
     */
    parent?: TaskSourceRef | null,
    /** A different kind requires the source defaults that describe its current provenance. */
    kindDefaults?: SourceKindDefaults,
  ): Promise<Ok & { refused?: boolean; cycle?: boolean; kindRefusal?: boolean }> {
    await this.titling.get(id);
    const task = this.registry.getTask(id);
    if (!task || !canRefreshSourceTask(task) || this.assigningTasks.has(id)
      || taskWorkEpisodeForTask(id) || historicalTaskWorkEpisodeBindingsForTask(id).length > 0) {
      return { ok: false, error: "the task has started, is being assigned, or is no longer in the backlog" };
    }
    const readLocal = () => localSourceContent(task,
      relates ? { sourceId: source.sourceId, tasks: this.sourceRelationTasks(task) } : null,
      expected.kind !== undefined);
    const local = readLocal();
    if (!sameSourceRef(task.source, source)
      || !sameSourceContent(local, expected) || !stillCurrent()) {
      return { ok: false, error: "the task or source changed; sweep again before applying this update" };
    }
    const sourceParent = parent === undefined ? task.sourceParent : parent;
    const changed = !sameSourceContent(local, content)
      || !sameSourceRef(sourceParent, task.sourceParent);
    const { blockedBy: _blockedBy, kind, ...fields } = content;
    let kindEdit = task;
    if (kind !== undefined && kind !== task.kind) {
      if (!kindDefaults) {
        return { ok: false, kindRefusal: true, error: "the source did not supply kind provenance" };
      }
      const inheritsAgent = kindDefaults.agent === task.agent
        && task.model === null && task.effort === null && task.advisorModel === null;
      const inheritsWorkflow = kindDefaults.workflowId === task.workflowId;
      const agent = inheritsAgent ? resolveTaskAgent(kind) : task.agent;
      let workflowId = task.workflowId;
      if (inheritsWorkflow) {
        try {
          workflowId = this.prepareCreationPolicy({ kind }).workflowId;
        } catch (error) {
          if (error instanceof PlanStoreError) return { ok: false, kindRefusal: true, error: error.message };
          throw error;
        }
      }
      const prepared = await this.prepareUpdate(id, { kind, agent, workflowId });
      if (this.registry.getTask(id) !== task || this.assigningTasks.has(id)
        || taskWorkEpisodeForTask(id) || historicalTaskWorkEpisodeBindingsForTask(id).length > 0
        || !sameSourceContent(readLocal(), expected) || !stillCurrent()) {
        return { ok: false, error: "the task or source changed; sweep again before applying this update" };
      }
      if (!prepared.ok) return { ...prepared, kindRefusal: true };
      kindEdit = prepared.task;
      kindDefaults = {
        fallback: kindDefaults.fallback,
        ...(inheritsAgent && { agent }),
        ...(inheritsWorkflow && { workflowId }),
      };
    }
    let dependencies = task.dependencies;
    if (relates && content.blockedBy && !sameSourceContent({ ...local, blockedBy: content.blockedBy }, local)) {
      try {
        dependencies = this.sourceSyncedDependencies(task, source.sourceId, content.blockedBy);
        validatePlanInputDependencies({ planInputs: task.planInputs, dependencies });
      } catch (error) {
        if (error instanceof TaskDependencyError || error instanceof PlanStoreError) {
          return { ok: false, refused: true, cycle: error instanceof TaskDependencyCycleError, error: error.message };
        }
        throw error;
      }
    }
    const next: Task = { ...kindEdit, ...fields, dependencies, sourceParent, updatedAt: Date.now() };
    const displaced = inTransaction(() => {
      persist(kindDefaults);
      return changed ? dbUpsertTask(next) : [];
    });
    if (changed) this.registry.publishPersistedTask(next, displaced);
    return { ok: true };
  }

  /**
   * The task's edges once its synced blockers are `blockedBy`.
   *
   * Only edges that stand for this source's items are in play (see `localSourceContent`);
   * every other edge is kept as it is. A blocker already present keeps its edge. A new one
   * gets the edge ingest would give it (`blockerDependencies`). The result goes through the same
   * resolver as an operator's edit, so a synced task edge that would close a cycle throws.
   */
  private sourceSyncedDependencies(task: Task, sourceId: string, blockedBy: SourceBlocker[]): TaskDependency[] {
    const tasks = this.sourceRelationTasks(task);
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const refOf = (d: TaskDependency): string | null => sourceBlockerOf(d, sourceId, byId)?.externalId ?? null;
    const wanted = new Map(blockedBy.map((b) => [b.externalId, b]));
    const kept = task.dependencies.filter((d) => {
      const ref = refOf(d);
      return ref === null || wanted.has(ref);
    });
    const present = new Set(kept.map(refOf));
    const added = blockerDependencies(
      task.source?.externalId ?? "",
      blockedBy.filter((b) => !present.has(b.externalId)).map((b) => ({ sourceId, ...b })),
      tasks,
      (taskId) => this.acceptsNewTaskEdgeTo(taskId),
    );
    const inputs: TaskDependencyInput[] = [...kept.map(dependencyInputOf), ...added.dependencies];
    const resolved = this.resolveDependencies(inputs, task.id, task.dependencies);
    return this.withSourceDependencyEdges(resolved, added.sourceDependencies, task.id, task.source ?? undefined);
  }

  /**
   * Link a backlog task to the external item that was just created FOR it.
   *
   * The counterpart of `create({source})`, for the direction that did not exist until
   * push did: a swept task is born carrying its ref, and this is the only way a task
   * born here acquires one. `UpdateTask` deliberately cannot set `source` - provenance
   * is not something an HTTP client gets to assert about a row - so this is a separate,
   * narrower call rather than another optional field on the edit path.
   *
   * SYNCHRONOUS, and that is a requirement rather than a convenience. Its caller
   * (`src/server/task-sources/push.ts`) supplies a transaction wrapper that also writes
   * `task_source_seen`, and SQLite transaction bodies are synchronous - an async
   * body would commit before it resolved and split the pair this feature exists to keep
   * together. So this cannot wait out in-flight titling the way `update` does, and it does
   * not need to: `autoTitleThenDispatch` re-reads the row before writing its title, so a
   * title that lands after this one carries the link forward, and one that lands before is
   * simply the row this reads.
   *
   * Every refusal is RETURNED, never thrown, and that is the second requirement. A throw
   * would roll the caller's transaction back, taking the seen row with it - and the seen
   * row is precisely what must survive a task that vanished mid-push, or the next sweep
   * re-files the very issue this push just created.
   *
   * There are exactly two refusals, and STATUS is deliberately not one of them - which is
   * where this parts company with `update`. That guard exists because a dispatched task's
   * title and repo have already been cut into a branch name and a terminal home, so
   * rewriting them changes the card without propagating. Nothing is provisioned from
   * `source`: it is a record of something that HAPPENED, and it happened while the task
   * was in the backlog, because `pushTask` refuses to publish for a task that has left it.
   * Refusing to write it down because the operator dispatched the task during the two
   * seconds `gh` was running would throw away the identity of an issue that exists - and
   * with it the "already linked" guard that stops a later push filing a second one.
   */
  attachSource(
    id: string,
    ref: TaskSourceRef,
    transaction: typeof inTransaction = inTransaction,
    /** The blocking links the push confirmed: the `dependencies` baseline. Absent means none. */
    pushedBlockers?: SourceBlocker[],
  ): Ok & { task?: Task } {
    const attached = transaction(() => {
      const t = this.registry.getTask(id);
      // Deleted while the push was in flight. Return the refusal so the caller's seen
      // marker still commits and the next sweep cannot re-file the created issue.
      if (!t) return { ok: false as const, error: "no such task" };
      // Re-check after the subprocess: a second link must never overwrite the first.
      if (t.source) {
        return { ok: false as const, error: `task is already linked to ${t.source.externalId}` };
      }
      const task: Task = { ...t, source: ref, updatedAt: Date.now() };
      const displaced = dbUpsertTask(task);
      saveSourceSync(task.id, ref.sourceId, {
        origin: "pushed", externalId: ref.externalId,
        defaults: { priority: task.priority, labels: task.labels },
        // A pushed task syncs only `dependencies`; the rest of the baseline is never read.
        baseline: pushedBlockers
          ? { ...localSourceContent(task, null), blockedBy: sourceBlockers(pushedBlockers) }
          : null,
        pending: null, conflicts: [], checkedAt: null, appliedAt: null, error: null,
      });
      return { ok: true as const, task, displaced };
    });
    if (!attached.ok) return attached;
    // A failed provenance write or commit must leave both memory and the dashboard
    // unchanged. Publish only after the caller's entire transaction has committed.
    this.registry.publishPersistedTask(attached.task, attached.displaced);
    return { ok: true, task: attached.task };
  }

  /**
   * The task this session is executing right now, or undefined - the serial-execution
   * invariant, asked as a question.
   *
   * A session runs tasks SERIALLY over its life: `Task.sessionId` is a "currently
   * executing on" pointer that moves from one task to the next, and at most one
   * NON-TERMINAL row may hold it at a time. Filtered on STATUS rather than on the
   * pointer alone, because a `done` or `failed` row keeps naming its session until the
   * agent takes its next task (see `Task.sessionId`) - reading those as "busy" would
   * make an agent that finished permanently ineligible for more work, which is the
   * whole problem the completion paths exist to remove.
   */
  private executingTaskOn(sessionId: string): Task | undefined {
    return this.registry
      .listTasks()
      .find(
        (t) =>
          t.sessionId === sessionId &&
          isActiveTask(t.status),
      );
  }

  /**
   * Hand a backlog task to an agent that is ALREADY running, instead of cutting a
   * fresh worktree and launching one. This is what the board's drag-onto-an-idle-
   * agent gesture calls: the operator has an agent sitting free in the right repo
   * and would rather feed it than pay for another checkout.
   *
   * An agent may take SEVERAL tasks over its life, one after another - that is the
   * point of recycling it - but never two at once. This is one of the two enforcement
   * points of that serial-execution invariant (`agentIsFree` is the other, for the
   * autopilot's own selection): the refusal below is the server-side re-check, and it
   * has to be here rather than only in the caller because a session can pick up a task
   * between the moment something decided it was free and the POST that acts on it.
   *
   * The critical difference from `dispatch`: an assigned task owns no worktree. The
   * agent keeps its own checkout - very often the operator's real one - so
   * `worktreePath` stays null, and that is precisely what keeps a later Cancel from
   * running `git worktree remove --force` over a directory we did not create.
   *
   * That reuse is what the reset below is for: the agent keeps the checkout, so unless
   * something puts it back to origin's default branch the new task inherits the last
   * one's branch and context. It also means an assign CLEARS the session's work queue,
   * because the reset does - those items were authored against a branch that no longer
   * exists.
   *
   * Which is why an assign that would take any of that ASKS FIRST. `resetWouldDestroyWork`
   * covers only what git holds; the queue, the context and the branch name are losses
   * origin cannot undo, and a drag gesture that spends them unannounced is the same
   * unconfirmed destruction the Reset button's dialog exists to prevent. An agent with
   * nothing to lose - empty queue, no branch - still takes a task in one gesture.
   *
   * Every refusal below is a state conflict the caller should surface, not retry, and
   * each says whose fault it is (`scope`) - see `AssignRefusalScope`.
   *
   * `inject` and `paneReady` are parameters for the same reason `inject` is one on
   * `injectPrompt` itself: they are the calls here that leave the process, and the
   * window they hold open is where this method's ordering rules can be broken.
   */
  async assign(id: string, sessionId: string, opts: AssignOptions = {}): Promise<AssignOutcome> {
    using _operation = liveRun.track();
    if (!liveRun.allowsStart()) return { ok: false, error: new LiveRunDraining().message, scope: "task" };
    const found = this.registry.getTask(id);
    if (!found) return { ok: false, error: "no such task", scope: "task" };
    // First, as in `dispatch`: an older row gets its work unit before this assign reads it.
    const t = this.ensureWorkUnit(found);
    if (t.status !== "backlog") {
      return { ok: false, error: `task is ${t.status}, not in the backlog`, scope: "task" };
    }
    if (taskHoldsLaunchResources(t)) return { ok: false, error: RETAINED_LAUNCH_RESOURCES_REFUSAL, scope: "task" };
    if (!taskKindAllowsBacklog(t.kind)) {
      return { ok: false, error: taskKindBacklogRefusal(t.kind), scope: "task" };
    }
    // Provider-owned tasks need the provider's own terminal launch. Handing one to an
    // existing harness session would bypass that launch and type an engine idea into an
    // agent, which is a different operation with no engine run behind it.
    if (TASK_KIND_BEHAVIOR[t.kind].launch !== "harness") {
      return {
        ok: false,
        error: `${t.title} must be dispatched so its pipeline provider can open the terminal session`,
        scope: "task",
      };
    }
    // Multi-repo tasks are DISPATCH-ONLY, and this is where that is enforced for every
    // caller - the board's drag, Foreman's autopilot, the HTTP route.
    //
    // Not a policy preference: assignment hands a task to a session that already exists,
    // and everything a secondary repo needs was decided when that session LAUNCHED. Its
    // extra worktrees are provisioned by the dispatcher, and its write access to them is a
    // launch-time grant that neither harness can widen afterwards (Claude's runtime
    // directory control refuses anything outside the launch set; Codex's sandbox is fixed
    // for a thread). Accepting one here would produce a session holding an intent that
    // names repositories it cannot reach, which fails as confused agent output rather than
    // as an error anybody can act on.
    if (t.extraRepos.length > 0) {
      return {
        ok: false,
        error:
          `${t.title} attaches ${t.extraRepos.length} more ` +
          `${t.extraRepos.length === 1 ? "repo" : "repos"} - a multi-repo task has to be ` +
          `dispatched, because its extra worktrees and their write access are granted at launch`,
        scope: "task",
      };
    }
    // The same refusal `dispatch` applies, and it has to be here too: assigning onto a
    // running agent is the autopilot's OTHER way of starting a parked task, and a guard
    // on one path only is the drift this whole feature is built to avoid.
    if (refusedAsDisabled(t, opts.overrideDisabled)) {
      return { ok: false, error: DISABLED_REFUSAL, scope: "task" };
    }
    if (t.sourceClose || isTaskSourceCloseInFlight(id)) {
      return {
        ok: false,
        error: "task has an unfinished upstream source close - finish or dismiss recovery before assigning",
        scope: "task",
      };
    }
    const held = opts.overridePauseHold === true ? null : this.launchHold();
    if (held) return { ok: false, error: held, scope: "task" };
    const dependencyBlockers = this.dependencyBlockers(t);
    if (dependencyBlockers.length > 0) {
      return {
        ok: false,
        error: `task is waiting on ${dependencyBlockers.map((blocker) => blocker.title).join(", ")}`,
        scope: "task",
      };
    }
    // A task starting on its prerequisite's open pull request has to be CUT from that
    // pull request's head, which only a fresh worktree can be. An existing session is
    // standing on whatever it last checked out. Dispatch it instead.
    if (stackStartEdge(t, new Map(this.registry.listTasks().map((task) => [task.id, task])))) {
      return {
        ok: false,
        error: `${t.title} is stacked on its prerequisite's pull request, so it has to be dispatched into a fresh worktree cut from it`,
        scope: "task",
      };
    }
    // A Persona is delivered as the launch's standing instructions, and a live process's
    // system prompt cannot be rewritten - so a task that names one has to be dispatched.
    if (t.personaId) {
      return {
        ok: false,
        error: `${t.title} launches with a Persona, which is delivered only when an agent starts, so it has to be dispatched`,
        scope: "task",
      };
    }

    const s = this.registry.getSession(sessionId);
    if (!s) return { ok: false, error: "no such session", scope: "session" };
    // Decision D7. The agent's environment was fixed when it started, and an assign starts no
    // process, so an agent started with one work unit would tag this task's MCP calls with
    // that one. Asked of the launch record, never of the flag: the environment is already
    // set, so this holds after the preview is switched off too. An agent started with none
    // takes any task, which then emits nothing until the agent's next start.
    //
    // First among the session refusals, because it is the only PERMANENT one: an agent that is
    // busy or mid-handover frees up, and saying so would send the operator to wait for an agent
    // that will refuse this task all the same.
    if (launchWorkUnitConflicts(s.launchWorkUnitId, t.workUnitId)) {
      return { ok: false, error: WORK_UNIT_REUSE_REFUSAL, scope: "session" };
    }
    if (this.assigningTasks.has(id)) {
      return { ok: false, error: "task is already being assigned", scope: "task" };
    }
    if (this.assigningSessions.has(sessionId)) {
      return { ok: false, error: "that agent is already taking another task", scope: "session" };
    }
    // The serial-execution invariant, refused as early as it can be seen. Reaching the
    // claim with a second non-terminal task bound would not merely double-book the agent:
    // `upsertTask` keeps the session pointer exclusive, so the first task would be
    // silently unbound and left `running` with nothing left that could ever settle it -
    // `reconcileTasksBoundTo` and `reconcileTasksWithNoLiveSession` both find their rows
    // through that pointer.
    const executing = this.executingTaskOn(sessionId);
    if (executing) {
      return {
        ok: false,
        error: `that agent is already running ${executing.title} - it takes one task at a time`,
        scope: "session",
      };
    }
    this.assigningTasks.add(id);
    this.assigningSessions.add(sessionId);
    try {
      return await this.assignReserved(t, s, opts);
    } finally {
      this.assigningTasks.delete(id);
      this.assigningSessions.delete(sessionId);
    }
  }

  private async assignReserved(
    t: Task,
    s: Session,
    opts: AssignOptions,
  ): Promise<AssignOutcome> {
    const inject = opts.inject ?? injectPrompt;
    const paneReady = opts.paneReady ?? paneAcceptsPrompt;
    const reset =
      opts.reset ??
      ((session: Session) =>
        // The supervisor is what lets an embedded agent's context actually be wiped before
        // its next task's intent is typed at it. Without it the reset reports
        // `cleared: false`, `workIdentityReady` stays false, and `assignReserved` correctly
        // refuses to hand the task over - so this is the difference between an SDK session
        // taking a second task and never taking one.
        resetSession(
          this.registry,
          session,
          true,
          undefined,
          driverClearFor(this.supervisor),
          this.pendingTurns,
          this.pause,
        ));
    // The driver arm is supplied here rather than left to `rename`'s default for the same
    // reason `driverClearFor` is above: an embedded session handed a new task has to stop
    // advertising the old one, and its name lives in a row rather than on a handle. Without
    // this the auto-titler would run, find no pane, and silently leave the previous task's
    // title on the card - the exact state `renameForTask` exists to prevent.
    const doRename: NonNullable<AssignOptions["rename"]> =
      opts.rename ?? ((session, name) => rename(session, name, undefined, renameDriverSession));

    if (s.state !== "idle") {
      return {
        ok: false,
        error: `that agent is ${s.state.replace("_", " ")} - drop onto an idle one`,
        scope: "session",
      };
    }
    if (!s.instrumented) {
      return {
        ok: false,
        error: "that agent has no live hook instrumentation to confirm a safe handover",
        scope: "session",
      };
    }
    // Reports idle, but something is already parked on it waiting for the human. The
    // dashboard files such a session under "needs you" rather than "idle" and won't
    // offer it as a target; refuse it here too, so the API can't route around a rule
    // the operator can see being applied on screen.
    // A message-mode question counts too: its agent is waiting on the answer
    // just as surely, and reassigning underneath it would lose the work it reconciles. So does a
    // plan form the operator snoozed: not amber, but its agent is stopped on an unapproved plan.
    if (
      questionsAwaitingOperator(s) > 0
      || heldBySnoozedPlan(s)
      || this.registry.pendingReviews(s.id).some((r) => this.registry.reviewStillApplies(r))
    ) {
      return {
        ok: false,
        error: "that agent has a review waiting on you - clear it first",
        scope: "session",
      };
    }
    // Running a task's intent against the wrong checkout is the one way this gesture
    // does damage you cannot undo from the dashboard, so a mismatch is refused rather
    // than best-efforted. Compared on repoRoot, not cwd: a linked worktree of the
    // task's repo is a legitimate home for it, a different repo never is.
    if (!s.repoRoot || s.repoRoot !== t.repoRoot) {
      return {
        ok: false,
        error: `that agent is in a different repo (${s.repoRoot ?? "no repo"})`,
        scope: "session",
      };
    }
    const resourceOwner = this.registry.taskResourceOwnerForSession(s.id);
    if (resourceOwner) {
      return {
        ok: false,
        error: `that agent still holds resources for ${resourceOwner.title} - clean up that task before reusing it`,
        scope: "session",
      };
    }
    // Asked BEFORE the reset, and that ordering is the whole reason it is a separate
    // probe. Everything below strips the agent - detaches its checkout, drops its work
    // queue, wipes its context - for the sake of a prompt that is typed at the very end.
    // Finding out then that the pane has no handle, or that a human is sitting in
    // copy-mode reading their scrollback, leaves an agent taken apart for a task that
    // goes straight back to the backlog.
    const pane = await paneReady(s);
    if (!pane.ok) {
      return { ok: false, error: pane.error ?? "that agent's pane cannot take a prompt", scope: "session" };
    }

    // A scout cannot finish its normal contract without submitting its report through our MCP
    // server, and an assignment cannot change an already-running process's launch allowlist - so if the
    // bundle it would have to call is not on this machine at all, the assignment is refused
    // HERE, before the reset. The alternative is an agent whose checkout has just been wiped
    // working towards a task it can provably never complete normally.
    //
    // The bundle's presence is what can honestly be established: whether THIS session's launch
    // registered it is a property of a process we did not necessarily start. A dispatched
    // session carried `--mcp-config` (see `askChannelArgs`), and an operator's own session
    // reaches the same server through `claude mcp add` if they installed the integration. The
    // agent's own submission failure is the backstop for the remaining case, and it happens
    // with the checkout intact rather than after it was reset.
    const workflowEvidence = this.workflowEvidenceEnabledForTask(t);
    const submitWork = this.submitWorkTextFor(t);
    // A harness without Mission tools can still run the task: its work is submitted when it stops.
    const submits = submitWork !== null && capabilitiesFor(s.agent).missionTools !== null;
    const grillsFirst = taskGrillsFirst(t);
    const kindTools = assignmentKindMissionMcpTools(t.kind);
    const requiresSubmissionTool = kindTools.length > 0 || workflowEvidence || submits || !!t.planInputs?.length || grillsFirst;
    const usesInstalledExtension = capabilitiesFor(s.agent).missionTools?.mechanism === "installed-extension";
    if (requiresSubmissionTool && usesInstalledExtension) {
      const tools = await (this.startupDeps.missionTools ?? missionToolsAvailability)(s.agent);
      if (!tools.available) {
        return {
          ok: false,
          error: tools.reason ?? "Required Mission Control tools are unavailable.",
          scope: "task",
        };
      }
    }
    const mcpDescriptor = requiresSubmissionTool && !usesInstalledExtension
      ? await (opts.missionMcpDescriptor ?? missionMcpDescriptor)(s.cwd ?? undefined)
      : null;
    if (requiresSubmissionTool && !usesInstalledExtension && !mcpDescriptor) {
      return {
        ok: false,
        error: t.kind === "scout"
          ? "this is a scout, and Mission Control's MCP server is not built on this machine, so "
            + "the agent could not submit the report the task needs to finish"
          : t.planInputs?.length ? "This task has pinned plan inputs, but Mission Control's MCP reader is not built on this machine"
          : grillsFirst && !workflowEvidence
            ? "this task starts with Grill me first, but Mission Control's MCP server is not built on this "
              + "machine, so the agent could not ask its questions"
          : kindTools.length > 0
            ? `this is a bugfix task${workflowEvidence ? " with a workflow that accepts evidence" : ""}, `
              + "and Mission Control's MCP server is not built on this machine, so the agent could not "
              + `${workflowEvidence ? "ask the operator which fix path to take or register workflow evidence" : "ask the operator which fix path to take"}`
          : submits ? "this task's workflow takes the work through submit_work, but Mission Control's MCP server is not built on this machine"
          : "this workflow accepts image evidence, but Mission Control's MCP server is not built on this machine",
        scope: "task",
      };
    }
    // Present is not the same as usable. A bundle can be on disk and still not publish
    // `submit_scout_artifacts` - `dist/mcp/server.mjs` is rebuilt only by `npm run build` and
    // ignored by git, so it drifts behind the source that introduced the tool, and an operator
    // who pulled the scout feature has the tool in `src/` and not in the file the agent runs.
    // That reads to this probe exactly like a working install, and the scout it admits is one
    // whose checkout we are about to reset for a task it can provably never finish - which is
    // the precise outcome the guard above exists to prevent. Same question, asked of the bytes.
    //
    // Asked THROUGH the session, not of the file alone. This agent is already running and its
    // MCP server is a child it spawned at launch, so the file on disk only speaks for it while
    // the two are the same build - see `verifyMissionMcpToolsForRunningSession`. Interrogating
    // the current file after a rebuild would report on a process this agent is not using.
    if (requiresSubmissionTool && !usesInstalledExtension) {
      // Handed the descriptor resolved just above rather than a second resolution of it, so
      // this reports on the very bundle the check above admitted - and asked about EVERY tool
      // this assignment needs rather than one of them. The two requirements are independent:
      // a scout needs its report tool, and a workflow-armed task of any kind needs the
      // evidence tool. A scout carrying a Persona workflow needs both, so asking about the
      // first and inferring the second would admit a bundle publishing only the older of the
      // two - the same stale `dist/` this probe exists for, one tool later.
      let published: Awaited<ReturnType<typeof verifyMissionMcpToolsForRunningSession>>;
      try {
        published = await (
          opts.verifyMissionMcpToolsForRunningSession ?? verifyMissionMcpToolsForRunningSession
        )(
          [
            ...kindTools,
            ...(t.planInputs?.length ? ["read_plan" as const] : []),
            ...(workflowEvidence ? [SUBMIT_WORKFLOW_EVIDENCE_TOOL] : []),
            ...(submits ? ["submit_work" as const] : []),
            ...grillFirstMissionMcpTools(t),
          ],
          s.startedAt,
          mcpDescriptor,
        );
      } finally {
        cleanupAgentSubprocessEnv(mcpDescriptor?.env);
      }
      if (!published.ok) {
        return {
          ok: false,
          // Names what this assignment needed, so a scout or bugfix task that also carries a workflow
          // does not report only half of why it was refused.
          error: t.kind === "scout"
            ? `this is a scout${workflowEvidence ? " with a workflow that accepts evidence" : ""}, `
              + `and ${published.reason}, so the agent could not hand over what the task needs to finish`
            : grillsFirst && !workflowEvidence
              ? `this task starts with Grill me first, and ${published.reason}`
            : kindTools.length > 0
              ? `this is a bugfix task${workflowEvidence ? " with a workflow that accepts evidence" : ""}, `
                + `and ${published.reason}, so the agent could not `
                + `${workflowEvidence ? "ask the operator which fix path to take or register workflow evidence" : "ask the operator which fix path to take"}`
              : submits ? `this task's workflow takes the work through submit_work, and ${published.reason}`
              : `this workflow accepts image evidence, and ${published.reason}`,
          scope: published.cause === "stale-session" ? "session" : "task",
        };
      }
    }
    if (t.kind === "scout") {
      if (!s.cwd) {
        return {
          ok: false,
          error: "this agent has no checkout to authorize for scout submission",
          scope: "session",
        };
      }
      try {
        (opts.provisionScoutCredential ?? provisionScoutSubmissionCredential)(t.id, s.cwd);
      } catch (error) {
        return {
          ok: false,
          error: `could not authorize this scout's submission channel - ${error instanceof Error ? error.message : String(error)}`,
          scope: "task",
        };
      }
    }

    // The plan equivalent of the scout probes above, and refused in the same place for the
    // same reason: everything below this line is destructive, so a plan whose contract cannot
    // be honoured has to be turned away with the agent's checkout still intact rather than
    // after it has been reset for work it can provably not do.
    //
    // `planSkillsForSession`, NOT the launch-time resolver. This types into a conversation
    // that already exists, and a session that has not acknowledged the current skills
    // generation is still holding the previous set - so the launch-time answer would have this
    // seam paste an invocation naming a skill the agent cannot load, which is exactly the
    // silent degradation the watermark rung exists to turn into a refusal.
    let planDiscovery: string;
    try {
      const problem = taskPlanInputProblem(t) ?? (t.kind === "plan" && t.planPolicy?.storage === "local" ? localWorkflowProblem(t.workflowId, this.localPlanStore && t.workflowId ? this.localPlanStore({ workflowId: t.workflowId }) : undefined) : null);
      if (problem) return { ok: false, error: problem, scope: "task" };
      reserveTaskPlans(t);
      planDiscovery = await taskPlanDiscovery(t, s.cwd);
    } catch (error) { return { ok: false, error: String(error), scope: "task" }; }
    const planSkills = isPlanTask(t)
      ? (opts.requirePlanSkills ?? planSkillsForSession)(s)
      : null;
    if (planSkills && !planSkills.ok) {
      return { ok: false, error: planSkills.message, scope: "task" };
    }
    // Grill me first's skill, against this session's watermark like the planning skills above.
    const grillFirst = grillsFirst
      ? grillFirstForSession(s, grillAction((id) => this.registry.getSessionAction(id)))
      : null;
    if (grillFirst && !grillFirst.ok) {
      return { ok: false, error: grillFirst.message, scope: "task" };
    }

    // A reused agent starts the new task from origin's default branch with a cleared
    // context, not wherever the last one left it.
    //
    // The state this fixes is the ordinary one, not an edge case: an agent that just
    // shipped is standing on its own feature branch with that work committed. Typing
    // the next task in stacks unrelated commits on top of it, so two tasks can arrive
    // in one pull request.
    // `resetSession` is the same operation the Reset button performs (git reset --hard
    // onto origin/main, clean, detach the branch, /clear), so a recycled agent is handed
    // over in the shape a freshly dispatched one starts in.
    //
    // Guarded rather than unconditional, and the guard REFUSES rather than proceeding.
    // A reset is destructive and the autopilot's is unwatched: the button has a confirm
    // dialog with a loss preview in front of it. So a checkout holding work sends the
    // task back to the backlog with a sentence saying what is in the way, which the
    // operator can act on - the one outcome we cannot offer is silently discarding it.
    const holding = await resetWouldDestroyWork(s);
    if (holding) {
      return { ok: false, error: `that agent's checkout cannot be reset - ${holding}`, scope: "session" };
    }
    // Git is not the whole loss. The reset also drops the agent's work queue, wipes its
    // context and takes its branch away, and none of that is recoverable from origin -
    // so the human drag gesture is told what it is about to spend and asked once. The
    // breakdown travels WITH the refusal so the dialog and the action cannot disagree
    // about a queue that moved in between.
    if (!opts.confirmReset) {
      const confirm = await this.resetConfirmFor(s);
      if (needsResetConfirm(confirm)) {
        return {
          ok: false,
          error: `resetting that agent first would discard ${describeResetLoss(confirm)}`,
          scope: "session",
          resetConfirm: confirm,
        };
      }
    }
    // Re-read immediately before the destructive step. The idle check above is by now
    // several git invocations old, and the reset itself spends up to 30s in a fetch -
    // an agent a human woke up in that window must not be reset out from under them.
    const fresh = this.registry.getSession(s.id);
    if (
      !fresh ||
      !fresh.instrumented ||
      fresh.state !== "idle" ||
      questionsAwaitingOperator(fresh) > 0 ||
      heldBySnoozedPlan(fresh) ||
      this.registry.pendingReviews(fresh.id).some((r) => this.registry.reviewStillApplies(r))
    ) {
      return { ok: false, error: "that agent stopped being idle - try again", scope: "session" };
    }
    // And the serial invariant again, in the same breath and for the same reason: the
    // probes above spend up to 30s in a fetch, and a dispatch or a Foreman assignment
    // could have bound this agent a task in that window. Asked HERE, in front of the
    // reset, because everything below is destructive - past this line the checkout is
    // detached and the context wiped, so a refusal costs the operator work rather than
    // merely a retry.
    const claimed = this.executingTaskOn(s.id);
    if (claimed) {
      return {
        ok: false,
        error: `that agent started running ${claimed.title} - it takes one task at a time`,
        scope: "session",
      };
    }
    const taskBeforeReset = this.registry.getTask(t.id);
    if (!taskBeforeReset || taskBeforeReset.status !== "backlog") {
      return {
        ok: false,
        error: taskBeforeReset ? `task is ${taskBeforeReset.status}, not in the backlog` : "no such task",
        scope: "task",
      };
    }
    if (taskBeforeReset.sourceClose || isTaskSourceCloseInFlight(t.id)) {
      return {
        ok: false,
        error: "task has an unfinished upstream source close - finish or dismiss recovery before assigning",
        scope: "task",
      };
    }

    // Admit the reset separately from the task's prompt. Once the reset starts, finish
    // retiring the old conversation's work even if the deadline later refuses the prompt.
    if (!liveRun.allowsStart()) return { ok: false, error: new LiveRunDraining().message, scope: "task" };
    const done = await reset(s);
    if (!done.ok) {
      return { ok: false, error: `could not reset that agent's checkout - ${done.error}`, scope: "session" };
    }
    // `cleared` means the agent was SEEN acting on the `/clear`, not that tmux took the
    // keystrokes. Believing the weaker one is how a task gets claimed with nothing
    // running it: a `/clear` processed after the paste below wipes the prompt off the
    // composer, and the pane read that follows the paste finds nothing pending and calls
    // that success. Unconfirmed, the task stays in the backlog.
    if (!done.cleared) {
      return {
        ok: false,
        error: "could not confirm the agent cleared its context, so the task was not typed",
        scope: "session",
      };
    }
    if (done.workIdentityReady === false || (!opts.reset && !done.workIdentityReady)) {
      return {
        ok: false,
        error: "could not confirm the agent's new work identity, so the task was not typed",
        scope: "session",
      };
    }
    if (opts.reset) {
      this.registry.resetWorkEpisode(s.id);
    }
    if (this.registry.workEpisodeForSession(s.id)?.awaitingAgentRebind) {
      return {
        ok: false,
        error: "could not confirm the agent's new work identity, so the task was not typed",
        scope: "session",
      };
    }

    const ready = this.registry.getTask(t.id);
    if (!ready || ready.status !== "backlog") {
      return {
        ok: false,
        error: ready ? `task is ${ready.status}, not in the backlog` : "no such task",
        scope: "task",
      };
    }
    if (ready.sourceClose || isTaskSourceCloseInFlight(t.id)) {
      return {
        ok: false,
        error: "task has an unfinished upstream source close - finish or dismiss recovery before assigning",
        scope: "task",
      };
    }
    const blockers = this.dependencyBlockers(ready);
    if (blockers.length > 0) {
      return {
        ok: false,
        error: `task is waiting on ${blockers.map((blocker) => blocker.title).join(", ")}`,
        scope: "task",
      };
    }

    // The reset put this checkout on the latest default branch, detached. Give the task its own
    // branch there, as a dispatched one gets. A checkout the reset left on its default branch is
    // somebody's main checkout, and stays on it.
    if (done.detached && done.root) await startTaskBranch(done.root, slugify(ready.title), taskShortId(ready.id));

    // Type the prompt BEFORE claiming the task: if the pane refuses (it is locked, or
    // the agent died between the drop and here) the task must stay in the backlog,
    // droppable again, rather than sit marked `running` with nothing running it.
    //
    // The kind's contract rides on the SAME text, composed here rather than in the dispatcher,
    // because this seam types `ready.intent` straight into a live pane and a dispatcher-only
    // helper would leave every assigned scout with no idea it owed an HTML page and every
    // assigned plan with no idea which skill to reach for. `assign` refuses a multi-repo task,
    // so the one repository slot this resolves is the session's own checkout - which is also
    // the tree the capture path will read.
    // The scout boundary is frozen here rather than at dispatch's seam for the same reason
    // the contract is composed here: this is where the prompt crosses into the runtime on
    // this path. It matters more on an assignment than on a dispatch - the session already
    // holds a conversation, so the offset recorded now is the only thing that later
    // separates this scout's follow-ups from whatever the agent was doing beforehand.
    // The turn this handover types, before any task context: composed once, so the shaping
    // step's last check and the inject below see the same text.
    //
    // AN ASSIGNMENT RESOLVES NOTHING. The repository cannot have changed - `assign`
    // refuses a multi-repo task and stands in the session's own checkout - so the only
    // thing that could have is the configuration, and a live process's system prompt
    // cannot be rewritten. Re-resolving here would give the pairs with a durable channel
    // one mid-session semantic and the pairs without one another, for the same feature.
    // One boundary instead: a session keeps the standing instructions it launched with.
    //
    // So this replays the session's own launch snapshot, and only for a session whose
    // pair had no out-of-band channel. On the three pairs that do, the block is still
    // installed on that process - that is what "durable" means - and prefixing it again
    // would have the agent read the same rule twice. A session with no snapshot acquires
    // nothing mid-life.
    const launched = this.registry.standingInstructionsFor(s.id);
    const standingPrefix = launched?.mechanism === "prompt-prefix" ? launched.text : "";
    const unshapedTurn = withTaskKindContract(ready, withStandingInstructions(standingPrefix, ready.intent), {
      fallbackRoot: s.cwd,
      planDiscovery,
      planSkills: planSkills?.ok ? planSkills.commands : null,
      grillFirst: grillFirst?.ok ? grillFirst.delivery : null,
      workflowEvidence,
      submitWork,
    });
    // Task shaping on the handover, the second call site beside `Dispatcher.dispatch`: the same
    // input builder and section helper, awaited before the turn is typed. The repository is the
    // session's own checkout, which is the one slot `assign` allows, on the branch and commit the
    // reset above left it on. Its trace context is the one the session's agent was launched
    // with - an embedded session's own, none for a pane. A message to a live session has no byte
    // ceiling unless its pane pastes through AppleScript, which is checked. The step itself never
    // throws; the handover stops only if the task was edited while shapers ran.
    const live = this.registry.getSession(s.id) ?? s;
    const shapingOn = featureEnabled("task-shaping");
    // What the shapers are told is what the agent is handed: these fields of the task, read now.
    const inputs = (task: Task) => JSON.stringify([task.intent, task.title, task.kind, task.labels, task.priority,
      task.workflowId, task.repoRoot, task.planInputs ?? null, task.grillFirst]);
    const shapedFrom = inputs(ready);
    const writePane = innermostPane(live);
    // The pane the paste budget was checked for; a section is only sent into that same pane.
    const shapedPane = paneToken(live);
    // The baseline is read before the step's own clock starts, so it gets a short bound of its
    // own: a Git probe that hangs leaves the baseline unknown rather than the session waiting.
    // A turn the operator starts and finishes while shapers run leaves the session idle again, so
    // its state alone cannot tell; any departure from idle after the reset is recorded here, until
    // the delivery's own guard has had its say.
    let leftIdle = false;
    const watchTurns = (event: { type: string; session?: { id: string; state: string } }) => {
      if (event.type === "session_upsert" && event.session?.id === s.id && event.session.state !== "idle") leftIdle = true;
    };
    if (shapingOn) this.registry.on("event", watchTurns);
    const stopWatching = () => { this.registry.off("event", watchTurns); };
    // Released however the handover ends: a refusal, a probe or delivery that throws, or success.
    try {
      // Branch and commit read from the same post-reset checkout, not the registry's cached branch,
      // which a reset that detached HEAD leaves on the previous one until discovery catches up.
      const checkout = shapingOn && live.cwd
        ? await boundedCheckoutState(live.cwd, HANDOVER_BASELINE_TIMEOUT_MS)
        : { baseSha: null, branch: live.gitBranch ?? null };
      let shaping = await shapeLaunch({
        // The baseline is the commit the reset left the checkout on, read only when shaping runs.
        task: { ...ready, worktreePath: live.cwd, branch: checkout.branch, baseSha: checkout.baseSha },
        runtime: live.runtime,
        workflowName: () => (ready.workflowId ? this.workflowNameFor(ready.workflowId) : null),
        trace: live.runtime === "sdk" ? sessionTraceContext(live.id) : null,
        // No process starts here, so the work unit is the one the agent was started with, from
        // its launch record, while the task has that same id - never the preview as it reads
        // now. The reuse guard above already refused an agent started for another work unit,
        // so this is the task's id or, for an agent started with none, nothing.
        workUnitId: sessionWorkUnitId(live, ready),
        delivery: live.runtime === "sdk" ? DRIVER_TURN_ONE : PASTE_TURN_ONE,
        turnOnes: [],
        launch: null,
        stillDispatching: () => this.registry.getTask(t.id)?.status === "backlog",
        onShaping: (active) => this.registry.setTaskShapingContext(t.id, active),
        // The session's own pane decides how the paste travels, as `Dispatcher` checks a launch.
        ...(live.runtime !== "sdk" && writePane?.kind === "emulator" && pasteTravelsAsArgument(writePane.backend)
          ? { finalCheck: async (section: string) => appleScriptPasteFits(withTaskContext(unshapedTurn, section), process.env, await platformArgMax())
            ? null
            : "the pane paste travels as an AppleScript argument that would not fit this platform's argument limit with the context" }
          : {}),
      }, { shapeTask: opts.shapeTask, enabled: shapingOn });
      // Whether the turn carries context. The session and task checks below are cheap and run whenever
      // the handover waited on shaping at all; the extra pane probe and checkout comparison guard the
      // context itself, so they run only when there is a section to deliver. A run that added nothing
      // - no shaper applied, or one failed or timed out - goes on with the original prompt, and its
      // record is still settled after the inject.
      const carriesContext = shapingOn && shaping.section.length > 0;
      const after = this.registry.getTask(t.id);
      if (after?.status !== "backlog") {
        return { ok: false, error: "the task left the backlog while its context was being shaped", scope: "task" };
      }
      // An edit made while shapers ran would be handed over as the older text with context chosen
      // for it, while the card shows the newer one. The task stays in the backlog to be handed
      // over again, as it is for every other refusal after the reset.
      if (inputs(after) !== shapedFrom) {
        return { ok: false, error: "the task was edited while its context was being shaped, so it was not typed - hand it over again", scope: "task" };
      }
      // The session was checked before the reset, and shapers can take seconds: an operator who
      // started a turn in the meantime, or a review that arrived, makes it no longer a session to
      // type into. Asked again only when shaping ran, so a handover with the flag off is unchanged.
      // Asked here, and again by the guard `inject` runs at the instant of delivery, since the pane
      // probe below is itself an await a turn could start during.
      const sessionChanged = (): string | null => {
        if (!shapingOn) return null;
        // The task too: still in the backlog, with the inputs its context was chosen for.
        const current = this.registry.getTask(t.id);
        if (current?.status !== "backlog") return "the task left the backlog while its context was being shaped";
        if (inputs(current) !== shapedFrom) return "the task was edited while its context was being shaped, so it was not typed - hand it over again";
        const receiving = this.registry.getSession(s.id);
        const changed = !receiving ? "went away"
          // The context, its baseline and the checkout checks were all taken for this directory.
          : receiving.cwd !== live.cwd ? "moved to another checkout"
          // A section sized for one pane is not pasted into another (an AppleScript pane has its own limit).
          : shaping.section && paneToken(receiving) !== shapedPane ? "moved to another pane"
          : receiving.state !== "idle" ? `became ${receiving.state.replace("_", " ")}`
          : leftIdle ? "took a turn"
          : receiving.pendingReviews > 0 || this.registry.pendingReviews(receiving.id).some((r) => this.registry.reviewStillApplies(r)) ? "got a review waiting on you"
          : null;
        return changed && `that agent ${changed} while the task's context was being shaped, so it was not typed - hand it over again`;
      };
      if (shapingOn) {
        const changed = sessionChanged();
        if (changed) return { ok: false, error: changed, scope: "session" };
      }
      if (carriesContext) {
        const receiving = this.registry.getSession(s.id);
        if (!receiving) {
          return { ok: false, error: "that agent went away while the task's context was being shaped, so it was not typed - hand it over again", scope: "session" };
        }
        // A probe that throws is inconclusive rather than a "no": the session is already reset, so
        // the original prompt goes ahead without the context, through the delivery's own guard.
        const stillReady = await paneReady(receiving).catch(() => null);
        if (stillReady === null) {
          shaping = deliveredWithoutContext(shaping, PANE_UNVERIFIED_REASON);
        } else if (!stillReady.ok) {
          return { ok: false, error: stillReady.error ?? "that agent's pane cannot take a prompt", scope: "session" };
        }
      }
      // The context was chosen for this branch and commit; another terminal in the same checkout
      // could have moved it while shapers ran or the pane was probed. Read last, as the final await
      // before delivery: the session and task are then rechecked by the guard `inject` runs at the
      // write itself, which cannot run Git.
      // Asked of the section as it now stands: one the probe above dropped has nothing left to verify.
      if (carriesContext && shaping.section && live.cwd) {
        const now = await boundedCheckoutState(live.cwd, HANDOVER_BASELINE_TIMEOUT_MS);
        if (now.baseSha === null || checkout.baseSha === null) {
          // Unreadable is not changed: with either read unknown nothing can be compared, and the agent
          // is already reset, so the original prompt goes ahead without context that could not be
          // confirmed to fit this checkout. Only two known states that differ refuse.
          shaping = deliveredWithoutContext(shaping, CHECKOUT_UNVERIFIED_REASON);
        } else if (now.baseSha !== checkout.baseSha || now.branch !== checkout.branch) {
          return { ok: false, error: "that agent's checkout changed while the task's context was being shaped, so it was not typed - hand it over again", scope: "session" };
        }
      }
      const boundary = freezeScoutPromptBoundary(this.registry, ready, s.id, "current");
      // A THROW is a failed delivery too, and it has to undo the boundary for the same reason
      // a refusal does - the task stays in the backlog, so a surviving row would claim an
      // episode saw a task nobody has been given. `inject` is injectable here and the guard
      // callback runs inside it, so neither is bound to resolve `{ ok: false }` rather than
      // reject; the dispatcher's seam guards the same risk the same way.
      let r: InjectResult;
      // A terminal turn stays owned by the timed drain from the pane write until the
      // agent's pickup is observed, as `/send` and `/inject` retain theirs.
      let releaseSubmission: (() => void) | undefined;
      try {
        r = await inject(
          this.registry.getSession(s.id) ?? s,
          withTaskContext(unshapedTurn, shaping.section),
          undefined,
          (phase) => {
            // Once pasted, complete that admitted write even if the live deadline has passed.
            // Refusing Enter on expiry would leave the prompt liable to be pasted twice.
            if (phase !== "submit" && !liveRun.allowsStart()) return new LiveRunDraining().message;
            const liveTask = this.registry.getTask(t.id);
            if (!liveTask || liveTask.status !== "backlog" || liveTask.sourceClose || isTaskSourceCloseInFlight(t.id)) {
              return "task is no longer eligible for assignment";
            }
            return taskPlanInputProblem(ready) ?? this.registry.promptResourceBlockerForSession(s.id) ?? sessionChanged();
          },
          (phase) => {
            liveRun.assertCanStart();
            if (phase === "write") releaseSubmission = this.pendingTurns?.retainTerminalSubmission?.(s.id, Date.now());
          },
        );
      } catch (err) {
        // The write callback may already have run. A transport exception cannot prove
        // that nothing reached the pane. Release only on a known non-paste or submit refusal.
        discardScoutPromptBoundary(boundary);
        if (err instanceof LiveRunDraining) return { ok: false, error: err.message, scope: "session" };
        throw err;
      }
      if (r.pasted === false || r.submitRefused) releaseSubmission?.();
      // The boundary is discarded on anything short of a VERIFIED submit, which is a wider
      // refusal than the task's own. `injectPrompt` returns `{ ok: true, submitVerified: false }`
      // on two reachable paths - a harness that renders no pending-paste placeholder, and a run
      // of unreadable captures - and both mean the Enter went out while the text may still be
      // sitting in the composer. The task still proceeds on `ok` alone, exactly as it always
      // has: reversing that would change what assignment MEANS, which is not archive
      // bookkeeping's call to make. But a boundary is a claim that this episode was handed this
      // prompt, and an unconfirmed paste cannot support that claim.
      //
      // The cost of being wrong this way is a scout that loses its frozen title and anchor and
      // falls back to the legacy task title with an honestly truncated trail. The cost of being
      // wrong the other way is an archive anchored into a conversation that never started.
      if (!r.ok || !r.submitVerified) discardScoutPromptBoundary(boundary);
      if (!r.ok) {
        // A drain refusal occurs before paste. Other guards can still refuse submission.
        // Discard the boundary in both cases because the pane did not confirm the turn.
        return { ok: false, error: r.error ?? "could not type into the agent's pane", scope: "session" };
      }

      // Merge onto the LATEST snapshot, not the one read before the injection, for the
      // same reason `cancel` and `reclaim` do it: typing into a pane takes long enough
      // for a retriage to land, and priority/labels stay editable in every status - so a
      // stale spread here writes yesterday's priority back over one just set on the card,
      // silently, on a gesture that was only meant to hand the task to an agent.
      // The turn reached the session: only now does this handover's shaping record replace the
      // task's last one, stamped with the session it was delivered to and this delivery's id.
      // Settled whether or not shaping ran, so a handover nothing shaped clears an earlier
      // record, as a launch does. The row naming the receiving session is written in the same
      // transaction, so a stop between the two can never leave one without the other; and a
      // record that cannot be committed still binds the task under this delivery's id, so the
      // record an earlier delivery to this same session left never reads as this one's.
      // A paste whose submit was not seen may still be sitting in the composer: the assignment
      // proceeds as it always has, but its context is recorded as unconfirmed rather than delivered.
      // Only a turn that carried a section has anything to confirm; an empty run keeps its outcome.
      const delivered = r.submitVerified || !shaping.section ? shaping : launchUnconfirmed(shaping);
      const cur = this.registry.getTask(t.id) ?? t;
      const now = Date.now();
      // Handed to an agent without a call sign, it takes one in this claim, as a launch does.
      const callSign = this.callSignAllocation?.(cur) ?? null;
      this.registry.commitTaskShaping(t.id, s.id, delivered.summary, delivered.section, {
        ...cur,
        ...(callSign ? { callSign } : {}),
        status: "running",
        sessionId: s.id,
        dispatchedAt: now,
        updatedAt: now,
      });
      this.registry.bindTaskToWorkEpisode(t.id, s.id);
      // Shelved for later: handing a backlog task to an agent is dispatching it from the backlog.
      if (!isTourDemoTask(t)) noteAchievementSignal({ type: "achieved", key: "shelved-for-later" });
      // The agent now IS this task, so its terminal has to say so - see `renameForTask`.
      // Last, and after the claim: it is the one step here that changes nothing about
      // whether the task is running, so it must not sit in front of anything that does.
      await this.renameForTask(
        // Re-read for the same reason the task is: the reset detached the checkout and the
        // injection took a round trip, and `rename` targets the terminal home BY NAME.
        this.registry.getSession(s.id) ?? s,
        this.registry.getTask(t.id) ?? cur,
        doRename,
      );
      return { ok: true };
    } finally {
      stopWatching();
    }
  }

  /**
   * Name the agent's terminal after the task it just took, the way a fresh dispatch does.
   *
   * A dispatch cuts its session name from the task title, so a launched agent's card is
   * titled by its work from the first frame. An assign reuses a terminal that was
   * named for something else - the pooled worktree it was handed out as, or the task it
   * finished ten minutes ago - and everything else about the handover (branch back to
   * origin's default, work queue dropped, context cleared) already says this is a fresh
   * start. Leaving the name behind is how a board ends up with a card reading one task
   * while running another, which is worse than either name alone: the operator cannot tell
   * from the card which of the two is the lie.
   *
   * Best-effort, and deliberately AFTER the task is claimed. The task is typed and running
   * by the time this is reached; failing the assign over a cosmetic rename would send a
   * task that an agent is already working on back to the backlog, to be handed to a second
   * agent. So every refusal below is a silent no-op that leaves the old name standing.
   *
   * The fallback name exists for one reason: a rename onto a name a live terminal home
   * already holds fails, and `validateSessionNameAgainstTasks` refuses a name a task's
   * teardown still aims at (taking it would point that task's `killHome` at this agent).
   * Both are answered the same way `spawnUniquely` answers them - retry once under a name
   * the task id makes unique.
   */
  private async renameForTask(
    s: Session,
    t: Task,
    doRename: NonNullable<AssignOptions["rename"]>,
  ): Promise<void> {
    // This session's OWN backend spells the name, not the one a fresh dispatch would land
    // on: the two can differ (an operator's multiplexer session on a machine where a dispatch
    // would open a tab), and sanitizing for the wrong one strips characters this rename
    // could have kept - or keeps ones it cannot.
    const label = nameRulesFor(s).sanitize(t.title);
    if (s.name === label) return;
    if (!canRename(s)) {
      this.registry.nameDispatchedEmulatorSession(s.id, label);
      return;
    }
    for (const candidate of [label, `${label}-${t.id.slice(0, 6)}`]) {
      // `sanitize` already strips what this backend's names cannot hold, so this normally
      // only refuses a session with nowhere for a name to live at all - a terminal session
      // with no handle, whose card is named after its process.
      const valid = validateSessionName(s, candidate);
      if (!valid.ok) continue;
      if (!validateSessionNameAgainstTasks(s, valid.name, this.list()).ok) continue;
      const r = await doRename(s, valid.name).catch((err) => ({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }));
      if (r.ok) {
        this.registry.renameSession(s.id, valid.name);
        return;
      }
    }
  }

  /**
   * What the handover reset would take from this agent that git cannot give back.
   *
   * Read from the registry and the checkout at the moment of deciding, and returned
   * with the refusal, so the dialog the operator answers describes the same state the
   * assign will act on.
   */
  private async resetConfirmFor(s: Session): Promise<AssignResetConfirm> {
    return {
      queuedItems: s.queue?.openCount ?? 0,
      // Whether the handover can clear the agent's context, which is a delivery question
      // rather than a pane one: a pane-backed session is typed at, a driver-run one is asked
      // through its handle. `assign` has already refused a session it cannot reach at all by
      // the time this is asked.
      clearsContext: canMessage(s),
      branch: await branchReleasedByReset(s),
    };
  }

  /** Stop only an agent this task launched, leaving assigned operator sessions alone. */
  private async quiesceLaunchedAgentBeforeCapture(t: Task): Promise<void> {
    // A provisional SDK launch can show an operator question before its task binds.
    const provisional = liveRun.deadline !== null && t.status === "dispatching" &&
      !t.sessionId && !providerOwnsTaskCompletion(t.kind);
    const pendingId = provisional ? this.supervisor?.liveSessionForTask(t.id) : null;
    const id = t.sessionId ?? (pendingId && this.registry.sdkLaunchTaskId(pendingId) === t.id ? pendingId : null);
    const session = id ? this.registry.getSession(id) : undefined;
    if ((!taskHasRepository(t) || taskHasWorktrees(t) || providerOwnsTaskCompletion(t.kind)) && session?.runtime === "sdk") {
      if (!this.supervisor) throw new Error("this build has no session supervisor");
      // Cancel, reschedule, reclaim and remove end the task's session, and with it Remote Control (D17).
      if (this.supervisor.handleFor(session.id)) await this.supervisor.stop(session.id, { endRemoteControl: true });
    }
    if (!t.homeName) return;
    if (session) {
      const stopped = await this.closeMergedSessionDeps.kill(session);
      if (!stopped.ok) throw new Error(stopped.error ?? "could not stop the task agent");
      return;
    }
    const alive = await homeAlive(t.homeName, configuredTerminalDeps, t.homeBackend ?? null, t.terminalResourceId);
    if (alive === false) return;
    const stopped = await killHome(t.homeName, undefined, t.homeBackend ?? null, t.terminalResourceId);
    if (!stopped.asked || !stopped.ok) {
      throw new Error(stopped.error ?? `no terminal backend could stop ${t.homeName}`);
    }
  }

  /**
   * Publish this task's archives before anything destroys the checkout they live in.
   *
   * Every destructive path in this class runs `teardownWorktree`, which is
   * `git worktree remove --force` or a pooled lease handed back, and it takes the checkout
   * with it. So the last moment at which durable work can be saved is right here, before the
   * teardown, on every one of those paths rather than on the visible Reclaim button alone.
   *
   * Kind-neutral by name because it is now kind-neutral in fact: a scout's report and a plan
   * task's plan directories both reach the archive library through this one line, and which
   * of them applies is settled inside the gate rather than here. That keeps the five call
   * sites below identical and stops a sixth teardown path being added that remembered only
   * one kind.
   *
   * A refusal is returned rather than swallowed, and the caller must stop: the resources stay
   * tracked and the operator can retry, which is strictly better than freeing a worktree and
   * discovering afterwards that the work went with it. A ship task, a task with no archive
   * gate, and a task whose bundles are already published all return `ok` without touching the
   * filesystem - as does a plan task that produced no plan at all, which is a real and
   * allowed outcome rather than an anomaly, and must not hold a worktree for ever.
   */
  private async settleArchivesBeforeTeardown(id: string): Promise<Ok> {
    if (!this.archives) return { ok: true };
    try {
      const settled = await this.archives.settleBeforeCleanup(id);
      return settled.ok ? { ok: true } : { ok: false, error: settled.error };
    } catch (error) {
      return {
        ok: false,
        error: `this task's archive could not be published: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /**
   * Stop a task's agent and reclaim its (ephemeral) worktree, marking it
   * cancelled. A dispatched agent's tree is throwaway - to preserve work you
   * Focus and commit/PR it before cancelling - so cancel always reclaims, which
   * keeps the teardown model simple and leak-free (no keep/remove ambiguity that
   * an in-flight dispatch could race).
   *
   * Cancel only kills agents we LAUNCHED. An assigned task (dropped onto an agent
   * that was already running) never had a terminal home of ours, and killing it would
   * take down the operator's own session - along with whatever else it was doing
   * before we handed it this task. For those, cancel means "stop tracking it", and
   * the human stops the agent themselves if they want it stopped.
   */
  async cancel(id: string): Promise<Ok> {
    // The Registry bounds its finished-task history. A record can still be cancelled
    // after it ages out, through the same reservation and archive checks as live tasks.
    const t = this.registry.getTask(id) ?? getDurableTask(id);
    if (!t) return { ok: false, error: "no such task" };
    if (t.status === "hibernated") return { ok: false, error: "Close this task from its hibernated card." };
    if (t.closedHibernation && t.status === "cancelled") return { ok: true };
    if (t.status === "done") {
      return { ok: false, error: "task is done and cannot be cancelled" };
    }
    if (isTaskSourceCloseInFlight(id)) {
      return { ok: false, error: "a source close for this task is currently in progress - wait for it to finish" };
    }
    const engineerReservation = t.kind === "pipeline"
      ? this.registry.requestPipelineEngineerReservationCancellation(id)
      : null;
    try {
      return await this.withCleanupReservation<Ok>(
        id,
        { ok: false, error: "this task's resources are being cleaned up - try again in a moment" },
        () => this.cancelReserved(id, t),
        t,
      );
    } finally {
      // A dispatch waiting on a dependency claim would otherwise wait the claim out, up to its
      // whole timeout, before it noticed this cancel. Stopped only once the task IS cancelled:
      // the stopped claim hands its slot over at once, and the dispatch must then find the
      // task settled and tear the tree down, never launch into it.
      const cancelled = (this.registry.getTask(id) ?? getDurableTask(id))?.status === "cancelled";
      if (cancelled) this.worktrees.stopTaskClaims(id);
      if (engineerReservation) {
        this.registry.finishPipelineEngineerReservationCancellation(
          id,
          cancelled,
        );
      }
    }
  }

  /** `cancel`'s body, once the cleanup reservation is held. */
  private async cancelReserved(id: string, t: Task): Promise<Ok> {
    const latest = this.registry.getTask(id) ?? getDurableTask(id) ?? t;
    if (latest.status === "done") {
      return { ok: false, error: "task is done and cannot be cancelled" };
    }
    if (isTaskSourceCloseInFlight(id)) {
      return { ok: false, error: "a source close for this task is currently in progress - wait for it to finish" };
    }
    const cancellationWarnings: string[] = [];
    const commission = this.registry.pipelineCommissionForTask(id);
    // Once Engineer handed off a specification, cancelling the Task applies to the later
    // implementation run. The authoring commission is successful history at that point, so
    // rewriting it to `cancelled` would make every projection claim Engineer failed to finish.
    const authoringCommission =
      commission &&
      commission.handoff === null &&
      commission.linkedRun === null &&
      !["awaiting_spec_merge", "cancelled", "settled"].includes(commission.lifecycle)
        ? commission
        : null;
    if (authoringCommission) {
      const active = authoringCommission.attempts.find(
        (attempt) => attempt.attempt === authoringCommission.activeAttempt,
      );
      if (active && !active.engineerRunId && !["cancelled", "failed", "settled"].includes(active.state)) {
        const reservation = this.registry.requestPipelineEngineerReservationCancellation(id);
        if (!reservation) {
          return {
            ok: false,
            error: "the provider Engineer run reservation is still in progress - try cancellation again",
          };
        }
        if (!(await reservation)) {
          return {
            ok: false,
            error: "the provider Engineer run reservation did not produce a cancellable run",
          };
        }
        return await this.cancelReserved(id, this.registry.getTask(id) ?? getDurableTask(id) ?? t);
      }
      if (active?.engineerRunId && !["cancelled", "failed", "settled"].includes(active.state)) {
        const lifecycle = PIPELINE_PROVIDERS[authoringCommission.provider].engineerLifecycle;
        if (!lifecycle) {
          return { ok: false, error: "the Pipeline provider cannot cancel its active Engineer run" };
        }
        let stopped;
        try {
          stopped = await lifecycle.cancel({
            engineerRunId: active.engineerRunId,
            reason: "Pipeline task cancelled in Mission Control",
          });
        } catch (error) {
          return {
            ok: false,
            error: `could not cancel the provider Engineer run: ${
              error instanceof Error ? error.message : String(error)
            }`,
          };
        }
        if (!stopped.ok) {
          return { ok: false, error: `could not cancel the provider Engineer run: ${stopped.error}` };
        }
        await refreshPipelineCommission(this.registry, authoringCommission);
      }
      try {
        const cancelled = cancelPipelineCommission({
          commissionId: authoringCommission.id,
          reason: "Pipeline task cancelled in Mission Control",
        });
        this.registry.upsertPipelineCommission(cancelled);
      } catch (error) {
        // Provider cancellation may have succeeded just before replay advances the durable
        // commission to a terminal lifecycle. Keep cancelling the local task and its agent;
        // an exception here must not strand them after the provider already stopped.
        cancellationWarnings.push(
          `could not cancel the Engineer commission: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    if (commission && (commission.handoff !== null || commission.linkedRun !== null)) {
      // A successful Engineer commission is immutable history, so the task is the terminal
      // cancellation boundary after handoff. Publish that boundary before stopping the SDK
      // host or capturing archives: either await can observe a native identity rotation, and
      // a still-running task would otherwise be rebound to the new episode while cancellation
      // already owns its resources. A teardown failure keeps those resources on this cancelled
      // row and remains retryable through Cancel.
      const current = this.registry.getTask(id) ?? getDurableTask(id) ?? t;
      const now = Date.now();
      this.registry.upsertTask({
        ...current,
        status: "cancelled",
        completedAt: now,
        updatedAt: now,
      });
    }
    // Stop an agent we launched BEFORE inspecting its checkout. Otherwise a scout can finish
    // writing after capture published an immutable partial but before teardown deletes the
    // tree. Assigned tasks own no worktree and no home, so this deliberately preserves the
    // existing rule that Cancel never kills the operator's own agent.
    try {
      await this.quiesceLaunchedAgentBeforeCapture(t);
    } catch (error) {
      return {
        ok: false,
        error: `could not stop task agent: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    // The agent is now quiescent and the checkout still exists. A report that was complete at
    // the stop boundary is captured; a failure keeps every resource tracked for a retry.
    const archived = await this.settleArchivesBeforeTeardown(id);
    this.autoCompleted.delete(id);
    if (!archived.ok) {
      const current = this.registry.getTask(id) ?? getDurableTask(id) ?? t;
      const now = Date.now();
      this.registry.upsertTask({
        ...current,
        status: "cancelled",
        completedAt: now,
        updatedAt: now,
      });
      return {
        ok: false,
        error: `task cancelled, but ${[
          ...cancellationWarnings,
          `its resources remain tracked: ${archived.error ?? "this task's archive could not be published"}`,
        ].join("; ")}`,
      };
    }

    let teardownError: string | null = null;
    // Which worktrees actually came back. Null means every one of them did - the ordinary
    // case - and a partial failure narrows it to the ones that are really gone.
    let reclaimed: readonly string[] | null = null;
    try {
      // Re-read before tearing down so we don't miss resources a concurrent dispatch
      // created during the stop/capture awaits. teardownWorktree also closes the terminal
      // home if it survived the direct stop above.
      const teardownTarget = this.registry.getTask(id) ?? getDurableTask(id) ?? t;
      await this.teardownWorktree(
        teardownTarget,
        undefined,
        undefined,
        undefined,
        undefined,
        teardownTarget.status === "hibernated" ? { allowHibernatedTaskId: teardownTarget.id } : undefined,
      );
    } catch (error) {
      teardownError = error instanceof Error ? error.message : String(error);
      reclaimed = reclaimedFrom(error);
    }

    // Merge onto the LATEST snapshot, not a stale one, so we don't resurrect fields
    // the dispatcher patched during the awaits.
    const cur = this.registry.getTask(id) ?? getDurableTask(id) ?? t;
    const now = Date.now();
    this.registry.upsertTask({
      ...cur,
      status: "cancelled",
      hibernation: null,
      // Per TREE, not per teardown. `teardownWorktree` attempts every one of a task's trees
      // even after an earlier one fails, so "the teardown failed" no longer means "nothing
      // came back": clearing the whole collection would have the row forget trees that are
      // still standing, and keeping it would leave rows naming trees already released.
      // `releasedTaskResources` splits it on what was reclaimed.
      ...releasedTaskResources(cur, reclaimed),
      homeName: teardownError === null ? null : cur.homeName,
      homeBackend: teardownError === null ? null : cur.homeBackend,
      terminalResourceId: teardownError === null ? null : cur.terminalResourceId,
      completedAt: now,
      updatedAt: now,
    });
    if (teardownError !== null) {
      cancellationWarnings.push(`its resources remain tracked: ${teardownError}`);
    }
    return cancellationWarnings.length === 0
      ? { ok: true }
      : { ok: false, error: `task cancelled, but ${cancellationWarnings.join("; ")}` };
  }

  /** Called under HibernationManager's per-task lock. Ordinary Cancel tears down every
   * checkout. Here both outcomes keep them, including attached repos and native leases. */
  async closeHibernated(task: Task, input: CloseHibernatedTask): Promise<Task | null> {
    const record = task.hibernation ?? null;
    const current = () => {
      const latest = this.registry.getTask(task.id);
      return latest?.status === "hibernated" && !latest.sessionId &&
        (latest.hibernation ?? null) === record && !this.cleanupReservations.has(task.id);
    };
    if (!current() || transferForTask(task.id) || isTaskSourceCloseInFlight(task.id)) return null;
    const closedHibernation = { record };
    const outcome = CLOSED_WITHOUT_RESUMING;
    // Retire the sleeping driver in the same transaction. Keep its transcript pointer,
    // and never change a row which has since been reused for another conversation.
    const persist = () => {
      if (record?.runtime !== "sdk") return;
      const row = getSdkSession(record.sessionId);
      if (row?.status === "hibernated" && row.agentSessionId === record.agentSessionId) {
        setSdkSessionStatus(record.sessionId, "exited");
      }
    };
    if (input.status === "done") {
      return this.runCompletion(task.id, {
        outcome, closedHibernation, inferredFrom: null, resolvesStackedPrs: true,
        satisfyDependents: false, requireStopped: false, confirmIncompleteScout: !!input.confirmIncompleteScout,
        finishGuard: { verify: async () => current(), current },
        joinCompletion: { persist, publish: () => {} },
      });
    }
    const now = Date.now();
    const updated: Task = {
      ...task, status: "cancelled", hibernation: null, closedHibernation,
      outcome, outcomeUrl: null, error: null, completedAt: now, updatedAt: now,
    };
    const displaced = inTransaction(() => {
      persist();
      return dbUpsertTask(updated);
    });
    this.autoCompleted.delete(task.id);
    this.registry.publishPersistedTask(updated, displaced);
    return updated;
  }

  /** A resident without worktrees still owes a durable stop of this exact SDK session. */
  completeReplacedResident(
    id: string, outcome: string, sessionId: string,
    joinCompletion?: CompletionInput["joinCompletion"],
    onClosureCommitted?: CompletionInput["onClosureCommitted"],
  ): Promise<Task | null> {
    const task = this.registry.getTask(id);
    if (task?.kind !== "resident" || task.sessionId !== sessionId || task.status !== "running") return Promise.resolve(null);
    return this.runCompletion(id, {
      outcome, closeSessionId: sessionId, joinCompletion, onClosureCommitted,
      satisfyDependents: false, requireStopped: false, confirmIncompleteScout: false, inferredFrom: null,
    });
  }

  /**
   * Complete a system resident's task and close its SDK session (and managed episode, if any).
   * A system resident has no worktrees and never surfaces in Session history for manual
   * completion, so ending its run must close its session and end its managed episode in the
   * same transaction instead of leaving an orphan session or a Recoverable history card.
   */
  completeSystemResident(id: string, outcome: string): Promise<Task | null> {
    const task = this.registry.getTask(id);
    if (!task || task.kind !== "resident" || !task.systemResident) return Promise.resolve(null);
    return this.runCompletion(id, {
      outcome,
      closeSessionId: task.sessionId,
      satisfyDependents: false,
      requireStopped: false,
      confirmIncompleteScout: false,
      inferredFrom: null,
    });
  }

  /**
   * Record a final outcome synchronously. Managed worktrees owe durable session closure,
   * archive capture and background reset/return; the initial workflow handoff does not enter
   * this boundary. Assigned sessions without owned trees retain their existing close policy.
   *
   * `satisfyDependents` additionally closes the operator-declared edges pointing HERE.
   * Off by default, and that default is load-bearing - see `CompleteTaskSchema` for why
   * a merge is ordinarily the only thing that satisfies a declared dependency, and what
   * this exists to rescue. Callers that pass nothing behave exactly as before.
   */
  complete(
    id: string,
    outcome: string,
    outcomeUrl?: string,
    satisfyDependents = false,
    requireStopped = false,
    confirmIncompleteScout = false,
  ): Promise<Task | null> {
    return this.runCompletion(id, {
      outcome,
      outcomeUrl,
      satisfyDependents,
      requireStopped,
      confirmIncompleteScout,
      inferredFrom: null,
      resolvesStackedPrs: true,
    });
  }

  /**
   * The one door every completion goes through, and the fork that keeps ship behaviour exact.
   *
   * A ship task never awaits anything, so it takes the synchronous path and its status write,
   * broadcast, dependency satisfaction and inferred-completion provenance all happen INSIDE
   * the caller's call, exactly as they did before completion returned a promise. That is not
   * an optimisation: `complete` runs from `session_upsert` and `session_remove` listeners that
   * read the registry on the very next line, and a completion deferred to a microtask would
   * silently stop being visible to them.
   *
   * A scout awaits its durable archive, so it takes the asynchronous path - and only that path
   * touches the in-flight map. Serializing ship completions through the same map was tried and
   * removed: the map entry outlives the write by a microtask, so a second synchronous
   * completion signal in the same turn chained onto it and was deferred, which is precisely
   * the regression above.
   */
  private runCompletion(id: string, input: CompletionInput): Promise<Task | null> {
    if (transferForTask(id)) return Promise.reject(new TaskStatusConflictError("task is being transferred to a terminal"));
    const gate = this.scoutGateFor(id);
    if (!gate) {
      try {
        if (input.finishGuard) return input.finishGuard.verify()
          .then(verified => verified ? this.finishCompletion(id, input) : null);
        return Promise.resolve(this.finishCompletion(id, input));
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }
    // Two completion signals for one scout must not both publish. Chained rather than
    // deduplicated so the second acts on the state the first left behind.
    const inflight = this.completing.get(id);
    const run = inflight
      ? inflight.catch(() => null).then(() => this.completeScout(id, input, gate))
      : this.completeScout(id, input, gate);
    const tracked = run.finally(() => {
      if (this.completing.get(id) === tracked) this.completing.delete(id);
    });
    this.completing.set(id, tracked);
    return tracked;
  }

  /** The archive gate for this task, or null when there is nothing durable to wait for. */
  private scoutGateFor(id: string): TaskArchiveGate | null {
    if (!this.archives) return null;
    return this.registry.getTask(id)?.kind === "scout" ? this.archives : null;
  }

  /**
   * A scout's completion, in the order the durable evidence requires.
   *
   * 1. validate the task's current state, so a refusal costs no capture work;
   * 2. await a verified COMPLETE archive - the only await in any completion;
   * 3. finish through the same synchronous write every other completion uses, which re-reads
   *    and re-validates the row: a cancel or a reschedule can land inside a capture.
   *
   * Step 2 is a refusal on the first request rather than a fallback. There is no transcript
   * to fall back to: the archive contract is one submitted HTML page, and manufacturing an
   * archive from conversation text would publish something nobody wrote as the durable answer
   * to the question. An explicitly confirmed request may still close the task without that
   * archive, after the operator has seen the exact problems and accepted the missing record.
   */
  private async completeScout(
    id: string,
    input: CompletionInput,
    gate: TaskArchiveGate,
  ): Promise<Task | null> {
    const complete = async () => {
      const before = this.scoutCompletionSnapshot(id, input.requireStopped);
      if (!before) return null;
      const ready = await gate.ensureReady(id);
      if (!ready.ok && !input.confirmIncompleteScout) {
        throw new ScoutArchiveNotReadyError(ready.problems);
      }
      this.assertScoutCompletionUnchanged(id, input.requireStopped, before);
      if (input.finishGuard && !await input.finishGuard.verify()) return null;
      // A stacked sibling can reopen while the archive is verified. Checked after the last await,
      // so no merge-driven completion writes done past a hold that came back; a stated
      // completion resolves the stack in its own transaction and is not held.
      if (!input.resolvesStackedPrs && stackHoldsTaskCompletion(id)) return null;
      return this.finishCompletion(id, input);
    };
    return gate.withCompletion ? gate.withCompletion(id, complete) : complete();
  }

  /**
   * Freeze the lifecycle facts an asynchronous scout completion is allowed to finish over.
   *
   * `status` catches cancel, `episodeId` catches a cancel/reschedule/re-dispatch that has
   * already returned to running, and the cleanup fields catch reclaim, which deliberately
   * preserves status while releasing the session and worktrees. Other task edits may proceed
   * while the archive is verified; only a lifecycle change makes the evidence stale.
   */
  private scoutCompletionSnapshot(
    id: string,
    requireStopped: boolean,
  ): ScoutCompletionSnapshot | null {
    this.assertCompletable(id, requireStopped);
    const task = this.registry.getTask(id);
    if (!task) return null;
    return {
      status: task.status,
      sessionId: task.sessionId,
      episodeId: this.registry.workEpisodeForTask(id)?.episodeId ?? null,
      cleanupResources: JSON.stringify([
        task.worktreePath,
        task.branch,
        task.provider,
        task.baseSha,
        task.homeName,
        task.terminalResourceId,
        task.extraRepos.map((repo) => [
          repo.repoRoot,
          repo.worktreePath,
          repo.branch,
          repo.provider,
          repo.baseSha,
        ]),
      ]),
    };
  }

  /** Refuse to write `done` over a lifecycle transition that landed during archive I/O. */
  private assertScoutCompletionUnchanged(
    id: string,
    requireStopped: boolean,
    before: ScoutCompletionSnapshot,
  ): void {
    const after = this.scoutCompletionSnapshot(id, requireStopped);
    if (!after) return;
    if (
      after.status !== before.status ||
      after.sessionId !== before.sessionId ||
      after.episodeId !== before.episodeId ||
      after.cleanupResources !== before.cleanupResources
    ) {
      throw new TaskStatusConflictError(
        "task changed while its scout archive was being verified; retry completion against its current run",
      );
    }
  }

  /**
   * The state guards, shared so the pre-capture check and the write cannot disagree.
   *
   * Refuses EVERY completion while a reschedule holds this task, not only the stopped-only
   * dead-blocker path: a reschedule mid-teardown still has the row cancelled/failed, so an
   * ordinary Mark done would flip it to `done` and the reschedule would then tear its worktree
   * out from under that done row, leaving it pointing at reclaimed resources. The reservation
   * covers the whole teardown window. The internal auto-settle callers never reach this throw:
   * they only complete a running/dispatching task, and a reschedule only ever holds a
   * cancelled/failed one.
   */
  private assertCompletable(id: string, requireStopped: boolean): void {
    if (transferForTask(id)) throw new TaskStatusConflictError("task is being transferred to a terminal");
    if (this.reschedulingTasks.has(id)) {
      throw new TaskStatusConflictError("task is being rescheduled");
    }
    if (isTaskSourceCloseInFlight(id)) {
      throw new TaskStatusConflictError("a source close for this task is currently in progress - wait for it to finish");
    }
    const t = this.registry.getTask(id);
    if (!t) return;
    if (t.sourceClose) {
      throw new TaskStatusConflictError(
        "task has an unfinished upstream source close - finish or dismiss recovery before completing",
      );
    }
    if (t.kind === "pipeline" && t.pipelineCommissionId) {
      const commission = this.registry.pipelineCommission(t.pipelineCommissionId);
      const linkedKey = t.pipelineRun ? pipelineRunKeyOf(t.pipelineRun) : null;
      const processed = linkedKey
        ? this.registry.listPipelineRuns().some(
            (run) => pipelineRunKeyOf(run) === linkedKey && run.group === "processed",
          )
        : false;
      if (!commission || !processed) {
        throw new TaskStatusConflictError(
          "Pipeline completion is provider-owned until its linked implementation run is processed",
        );
      }
    }
    if (requireStopped && t.status !== "cancelled" && t.status !== "failed") {
      throw new TaskStatusConflictError(
        `task is ${t.status}, only a cancelled or failed task can be completed from a blocked dependent`,
      );
    }
  }

  /** The synchronous status write. Unchanged from before completion became awaitable. */
  private finishCompletion(id: string, input: CompletionInput): Task | null {
    if (input.finishGuard && !input.finishGuard.current()) return null;
    this.assertCompletable(id, input.requireStopped);
    const t = this.registry.getTask(id);
    if (!t) return null;
    if (t.status === "hibernated" && !input.closedHibernation) {
      throw new TaskStatusConflictError("Close this task from its hibernated card.");
    }
    const episode = episodeForTask(t);
    if (episode && t.status === "done") {
      if (episode.disposition) return null;
      if (episode.deliveryOutcome) return t;
    }
    this.autoCompleted.delete(id);
    const now = Date.now();
    // A stated completion is the operator's explicit resolution of any stacked pull request its
    // session left open. It joins the completion's own transaction, so the task never reads done
    // while the resolution it carries is unrecorded, and a refused or failed write leaves both
    // the task and its open pull requests holding exactly as before.
    const stated = input.resolvesStackedPrs
      ? {
          persist: () => {
            input.joinCompletion?.persist();
            resolveWorkEpisodeSiblingPrs(id, now);
          },
          publish: () => input.joinCompletion?.publish(),
        }
      : input.joinCompletion;
    const updated: Task = {
      ...t,
      status: "done",
      ...(input.closedHibernation ? { hibernation: null, closedHibernation: input.closedHibernation } : {}),
      outcome: input.outcome,
      outcomeUrl: input.outcomeUrl ?? null,
      error: null,
      completedAt: now,
      updatedAt: now,
    };
    // The outcome ledger joins the completion's transaction while its flag is on, so a
    // completion that would otherwise take the plain `upsertTask` branch takes the joined one.
    // Flag off adds no join, and every branch below is exactly as before.
    const join = featureEnabled(OUTCOME_LEDGER_FLAG_ID) ? withOutcomeLedger(stated, updated, t) : stated;
    // One transaction records any return obligation and session closure with completion, so
    // an interruption cannot lose either. Historical done rows have no return obligation.
    // `publishPersistedTask` broadcasts what that transaction already wrote.
    const closeSessionId = input.closeSessionId ?? (taskHasWorktrees(t) ? t.sessionId : null);
    if (!episode && (closeSessionId || taskHasWorktrees(t))) {
      const displaced = completeTaskWithSessionClosure(updated, closeSessionId ? {
        sessionId: closeSessionId,
        requestedAt: now,
        deadlineAt: now + MISSION_SESSION_CLOSURE_DEADLINE_MS,
      } : null, join?.persist);
      // Armed HERE, beside the write, and that placement is the invariant: a closure row is
      // never committed without something scheduled to settle it.
      //
      // This was briefly removed as redundant, on the reasoning that
      // `concludeScheduledMissionRun` settles its own row the moment it returns. That holds
      // only when this ran synchronously inside that call. A scout's completion awaits
      // `gate.ensureReady` first, so the conclusion had already looked at an empty ledger and
      // moved on by the time the row landed here - leaving a live session with nothing
      // scheduled to close it until some unrelated event happened by. Found in review.
      //
      // The ordinary path pays one extra pass, which costs a stop attempt against a session
      // that is usually already exiting and refused by the guard at the top of the settle.
      this.scheduleMissionSessionClosureSweep(0);
      if (closeSessionId) input.onClosureCommitted?.(closeSessionId);
      this.registry.publishPersistedTask(updated, displaced);
    } else if (episode || join) {
      const displaced = inTransaction(() => {
        if (episode) {
          if (input.inferredFrom) recordProvisionalCompletion(episode.id, updated.completedAt);
          else recordEpisodeDelivery(episode.id, updated);
        }
        join?.persist();
        const displaced = dbUpsertTask(updated);
        if (episode && input.closeSessionId === episode.sessionId) endManagedEpisodeInTransaction(episode.id);
        return displaced;
      });
      if (episode && input.closeSessionId === episode.sessionId) {
        this.scheduleMissionSessionClosureSweep(0);
        input.onClosureCommitted?.(episode.sessionId);
      }
      this.registry.publishPersistedTask(updated, displaced);
    } else {
      this.registry.upsertTask(updated);
    }
    // Recorded HERE rather than by the caller, and immediately after the upsert, because the
    // window between them is the whole correctness argument: `upsertTask` may evict this row
    // from the bounded in-memory list, and its `task_upsert` listener clears exactly this map.
    // Setting it from a `.then` would put both of those between the write and the record.
    if (input.inferredFrom && (episode || !taskHasWorktrees(t)) && this.registry.getTask(id) === updated) {
      this.autoCompleted.set(id, input.inferredFrom);
    }
    // After the commit and the task's own broadcast, so a listener re-entering on the closed
    // questions' `session_upsert` already reads the task as done.
    join?.publish();
    // The task's upstream item, if it came from one, is owed a note. A LOCAL INSERT and
    // nothing else - the enqueuer spawns nothing and the worker does the delivering - so
    // this stays as synchronous as the rest of this function.
    //
    // The try/catch is not defensive decoration. `finishCompletion` runs inside
    // `session_upsert` and `session_remove` listeners, and a throw here would abort a
    // completion that has already been persisted and broadcast, in order to fail at
    // writing a comment nobody is waiting for.
    try {
      this.writeback?.completed(updated);
    } catch (err) {
      console.error("[writeback] enqueue on completion failed:", id, err);
    }
    const merged = this.mergeOutcomeFor(updated);
    // The operator's resolution of a stack whose primary landed is that stack's delivery. A
    // follow-up prompt may since have re-pinned a dependent to an episode with no pull request
    // of its own; that dependent is released on the stack's delivery. A dependent pinned to an
    // episode that opened its own pull request still waits for that one, and nothing landed
    // means nothing is released.
    const stackLanded = input.resolvesStackedPrs ? this.stackDeliveryFor(id) : null;
    if (input.satisfyDependents || merged || stackLanded) {
      this.satisfyDeclaredEdgesTo(id, now, merged?.url ?? stackLanded ?? undefined, !input.satisfyDependents, stackLanded);
    }
    return updated;
  }

  /**
   * Complete from a place that cannot await: an event listener, a reconciliation sweep.
   *
   * The rejection has to be absorbed HERE rather than leaked as an unhandled promise, and the
   * two failures it absorbs are both ordinary rather than exceptional - a reschedule holding
   * the row, and a scout that has not submitted its report. Neither is a reason to abandon a
   * sweep over every other task.
   */
  private completeInBackground(
    id: string,
    input: CompletionInput,
    onScoutRefusal?: (problems: string[]) => void,
    onCompleted?: (task: Task) => void,
  ): void {
    void this.runCompletion(id, input)
      .then((task) => {
        if (task) onCompleted?.(task);
      })
      .catch((error: unknown) => {
        if (error instanceof ScoutArchiveNotReadyError) {
          // Ordinary while a scout is still working: the merge landed but the report has not
          // been submitted, so the task stays running and the agent still owes its page.
          // Callers whose own signal was terminal - an agent that went away - pass a handler
          // and settle the row themselves.
          onScoutRefusal?.(error.problems);
          return;
        }
        if (error instanceof TaskStatusConflictError) return;
        console.warn(`[tasks] could not complete ${id}:`, error);
      });
  }

  /**
   * Stamp `satisfiedAt` on every unsatisfied declared edge aimed at `taskId`.
   *
   * Written on the EDGE rather than inferred from the target's status, which is the
   * same reason `TaskDependency.satisfiedAt` is persisted at all: terminal task rows are
   * eventually pruned, so a completion that lives only in the target's row stops being
   * readable once that row is gone, and every dependent silently re-blocks. One
   * timestamp per edge survives that.
   *
   * Task edges only. `resolveDependencies` normalizes a session reference to a task
   * reference whenever that session carries a task row, so a surviving `session` edge is
   * by construction operator-started work with no task to complete - nothing this call
   * could be about.
   */
  private mergeUrlForDependency(dependency: TaskDependency, fallback: string): string | null {
    if (dependency.type !== "task" || dependency.episodeId === null) return fallback;
    const bindings = [taskWorkEpisodeForTask(dependency.taskId), ...historicalTaskWorkEpisodeBindingsForTask(dependency.taskId)];
    const bound = bindings.find((binding) => binding?.episodeId === dependency.episodeId &&
      binding.sessionId === dependency.sessionId);
    // A retained, unmerged episode cannot borrow another episode's delivery. Legacy or
    // stale provenance without a surviving binding still uses the task's durable outcome.
    if (!bound) return fallback;
    return this.episodeDelivery(dependency.taskId, bound);
  }

  /**
   * What a settled same-session stack delivered, for an operator's stated completion: the
   * merged pull request of the stack's episode, read through the same merge quorum as any
   * dependency (`episodeDelivery`), so a changed secondary repository still has to land.
   * Null when no settled stack episode delivered.
   */
  private stackDeliveryFor(taskId: string): string | null {
    const bindings = [taskWorkEpisodeForTask(taskId), ...historicalTaskWorkEpisodeBindingsForTask(taskId)];
    for (const episodeId of settledStackEpisodesForTask(taskId)) {
      const bound = bindings.find((binding) => binding?.episodeId === episodeId);
      const delivered = bound ? this.episodeDelivery(taskId, bound) : null;
      if (delivered) return delivered;
    }
    return null;
  }

  /**
   * The pull request one bound episode of a task delivered, under the task's merge quorum:
   * every changed repository's pull request merged, then the primary's URL (or a merged
   * secondary's when the primary repository was unchanged). Null while the quorum holds.
   */
  private episodeDelivery(taskId: string, bound: TaskWorkEpisodeBinding): string | null {
    const source = this.registry.getTask(taskId) ?? getDurableTask(taskId);
    if (source && source.extraRepos.length > 0) {
      const secondary = workEpisodeRepoPrsForTask(taskId).filter(row =>
        row.episodeId === bound.episodeId && row.sessionId === bound.sessionId);
      const quorum = taskMergeQuorum(source, ref => {
        const row = secondary.find(row => row.repoRoot === ref.repoRoot);
        return {
          prUrl: ref.role === "primary" ? bound.prUrl : row?.prUrl ?? null,
          mergedAt: ref.role === "primary" ? bound.mergedAt : row?.mergedAt ?? null,
          retainedChange: bound.repoChanges?.find(v => v.repoRoot === ref.repoRoot)?.verdict ?? "unknown",
        };
      });
      if (!quorum.satisfied) return null;
    }
    if (bound.mergedAt !== null && bound.prUrl) return bound.prUrl;
    // The primary can be unchanged. Once the task quorum passes, a merged secondary
    // belonging to this same episode is delivery evidence for its dependent as well.
    return workEpisodeRepoPrsForTask(taskId).find((row) =>
      row.episodeId === bound.episodeId && row.sessionId === bound.sessionId && row.mergedAt !== null)?.prUrl ?? null;
  }

  private satisfyDeclaredEdgesTo(
    taskId: string,
    at: number,
    prUrl?: string,
    verifyEpisode = false,
    prlessEpisodeDelivery: string | null = null,
  ): void {
    for (const task of this.registry.listTasks()) {
      let changed = false;
      const dependencies = task.dependencies.map((dependency) => {
        if (
          dependency.type !== "task" ||
          dependency.taskId !== taskId ||
          dependency.satisfiedAt !== null
        ) {
          return dependency;
        }
        let verifiedUrl = verifyEpisode && prUrl ? this.mergeUrlForDependency(dependency, prUrl) : prUrl;
        if (verifiedUrl === null && prlessEpisodeDelivery !== null && dependency.episodeId !== null &&
          !episodeHasOwnPullRequests(dependency.episodeId, taskId)) verifiedUrl = prlessEpisodeDelivery;
        if (verifiedUrl === null) return dependency;
        changed = true;
        return { ...dependency, satisfiedAt: at, prUrl: verifiedUrl ?? dependency.prUrl };
      });
      if (changed) {
        this.registry.upsertTask({ ...task, dependencies, updatedAt: Math.max(task.updatedAt, at) });
      }
    }
  }

  /**
   * Record what a task source just read about the external items `source` edges wait on.
   *
   * The only writer of a source edge's `state`. An item closed as completed stamps
   * `satisfiedAt`, exactly as a merged pull request does for a task edge, and it stays
   * satisfied: a later reopen upstream does not re-block work that may already be running.
   * Closed as not planned, the edge stays unsatisfied and reports `stopped`. An item the
   * read could not answer for (`state: null`) only has its `checkedAt` moved, so one broken
   * link cannot hold the oldest-first re-check queue on itself.
   */
  observeSourceItems(
    sourceId: string,
    observations: { externalId: string; state: TaskSourceItemState | null; title?: string }[],
    at = Date.now(),
  ): void {
    const byId = new Map(observations.map((o) => [o.externalId, o]));
    for (const task of this.registry.listTasks()) {
      let changed = false;
      const dependencies = task.dependencies.map((dependency) => {
        if (dependency.type !== "source" || dependency.sourceId !== sourceId) return dependency;
        if (dependency.satisfiedAt !== null) return dependency;
        const seen = byId.get(dependency.externalId);
        if (!seen) return dependency;
        changed = true;
        const state = seen.state ?? dependency.state;
        return {
          ...dependency,
          state,
          title: seen.title?.trim() || dependency.title,
          checkedAt: at,
          satisfiedAt: state === "completed" ? at : null,
        };
      });
      if (changed) {
        this.registry.upsertTask({ ...task, dependencies, updatedAt: Math.max(task.updatedAt, at) });
      }
    }
  }

  /**
   * Put a stopped task back into the backlog so it can be run again. The escape hatch
   * for a prerequisite that was cancelled or failed while the work it stood for still
   * needs doing: its dependents stay blocked (a `stopped` dependency never satisfies)
   * until it is either marked done or actually run, and this is the "run it" half - the
   * companion to `complete(..., satisfyDependents)`, which is the "it already landed" half.
   *
   * Only `cancelled` and `failed` tasks are eligible: a `done` task's result is already
   * recorded and a live one is on its way, so neither is a thing to re-file. Any leftover
   * worktree/agent is reclaimed first - the same teardown `reclaim` performs, behind the
   * same human click - because a fresh backlog dispatch provisions its own, and keeping
   * the old one would leak it. The row is reset to the shape `create` leaves a backlog
   * task in, so nothing stale (an old outcome, a dead branch) survives into the relaunch,
   * and re-enabled so the autopilot it was filed for can actually pick it up again.
   *
   * Schedule provenance (`scheduleId` / `scheduleOccurrenceId` / `scheduledFor`) is left
   * untouched: it records which occurrence FILED this task, a fact rescheduling does not
   * change. Its declared dependencies are kept too - re-running it means re-running it
   * under the same prerequisites, which the backlog re-evaluates on the next plan.
   */
  /**
   * Allocate a rank at one end of the backlog, publishing any row a repair moved on the way.
   *
   * Every allocation is a potential repair - `appendRank` and `prependRank` heal a row
   * that has no rank before they read the end they are extending - and a repair that moved
   * rows nobody was told about would leave every open dashboard drawing a stale column
   * until the next reload. So the publish is here rather than at each caller. In the
   * ordinary case it publishes nothing, because in the ordinary case the repair wrote
   * nothing.
   *
   * NULL when that end of the rank space has no integer left. The task is then filed with
   * no rank at all, which `byBacklogRank` sorts LAST - which is the bottom, which is where
   * an arrival belongs. Several such arrivals keep their order, because the comparator
   * breaks the tie by age. The alternative - renumbering the whole backlog to manufacture
   * one gap - is the thing sparse ranks exist to avoid, and it would rewrite an order the
   * operator arranged in order to file a task they did not ask to have filed anywhere in
   * particular.
   */
  private allocateBacklogRank(end: "top" | "bottom"): number | null {
    const d = openDb();
    const placement = end === "top" ? prependRank(d) : appendRank(d);
    if (!placement) return null;
    this.publishBacklogRanks(placement.normalized);
    return placement.rank;
  }

  /** Broadcast rows a rank repair rewrote in SQL, so the in-memory snapshot follows. */
  private publishBacklogRanks(ranks: ReadonlyMap<string, number>): void {
    for (const [id, backlogRank] of ranks) {
      const task = this.registry.getTask(id);
      if (!task || task.backlogRank === backlogRank) continue;
      // Already persisted by the normalize, so this publishes without writing again.
      this.registry.publishPersistedTask({ ...task, backlogRank }, []);
    }
  }

  /**
   * Move a backlog task in the operator's order - the one route that writes a rank by hand.
   *
   * Every refusal is a state the operator can SEE, which is why none of them is a silent
   * no-op: a card that dispatched between the click and the request is a 409, and a control
   * that quietly sprang back would look broken rather than late.
   *
   * The placement, any renormalization it needed and the row write all happen inside ONE
   * transaction. Two dashboards reordering at once therefore produce two orderings that are
   * each a real ordering of the real backlog, and never a half-applied one - there is no
   * lock and no version field, because the anchor is re-read inside the transaction rather
   * than trusted from the request.
   *
   * A reorder never makes Foreman's plan stale. `planStale` is COVERAGE - does every
   * plannable backlog item have an entry - not a fingerprint of the order, so moving a card
   * costs zero model calls. That is the reason rank lives on the task row and not in the
   * stored plan.
   */
  reorder(id: string, request: ReorderTask): TaskReorderResult {
    const task = this.registry.getTask(id);
    if (!task) return { ok: false, status: 404, error: "no such task" };
    if (task.status !== "backlog") {
      return {
        ok: false,
        status: 409,
        error: `task is ${task.status}, only a backlog task can be reordered`,
      };
    }
    const anchorId = "anchorTaskId" in request ? request.anchorTaskId : null;
    if (anchorId !== null) {
      if (anchorId === id) {
        return { ok: false, status: 409, error: "a task cannot be moved relative to itself" };
      }
      const anchor = this.registry.getTask(anchorId);
      if (!anchor) return { ok: false, status: 404, error: "no such anchor task" };
      if (anchor.status !== "backlog") {
        return {
          ok: false,
          status: 409,
          error: `the anchor task is ${anchor.status}, so it has no place in the backlog order`,
        };
      }
    }
    const d = openDb();
    const ownsTransaction = !d.isTransaction;
    if (ownsTransaction) d.exec("BEGIN IMMEDIATE");
    let moved: Task;
    let normalized: ReadonlyMap<string, number>;
    let displaced: readonly string[] = [];
    try {
      const placement = placeBacklogRank(d, id, request.position, anchorId);
      // The backlog has no integer left where the operator pointed. Refused rather than
      // approximated: a move that silently landed somewhere else is worse than one that
      // says it could not happen.
      if (!placement) {
        if (ownsTransaction && d.isTransaction) d.exec("ROLLBACK");
        return { ok: false, status: 409, error: "the backlog has no room left at that position" };
      }
      normalized = placement.normalized;
      // Re-read INSIDE the transaction: a normalize may have just rewritten this very
      // row's rank, and writing the pre-normalize snapshot back would undo it.
      const current = this.registry.getTask(id) ?? task;
      moved = {
        ...current,
        backlogRank: placement.rank,
        updatedAt: Date.now(),
      };
      // Persisted INSIDE the transaction, published only after it commits.
      //
      // `upsertTask` would do both at once, and a `task_upsert` cannot be recalled: if
      // COMMIT then threw, the catch below would roll the row back while every connected
      // dashboard had already drawn the card in its new place, and the registry's
      // in-memory copy - now disagreeing with SQLite - could persist that phantom move
      // later. Being synchronous prevents an interleaving, which is a different hazard
      // and not this one. This is the same split `settleTaskWithRetentionAdoption` uses,
      // and `publishPersistedTask` exists for it.
      displaced = dbUpsertTask(moved);
      if (ownsTransaction) d.exec("COMMIT");
    } catch (error) {
      if (ownsTransaction && d.isTransaction) d.exec("ROLLBACK");
      throw error;
    }
    this.registry.publishPersistedTask(moved, displaced);
    // Also after the commit, and only for the rows the repair moved - the one the operator
    // asked about was published just above.
    this.publishBacklogRanks(new Map([...normalized].filter(([rowId]) => rowId !== id)));
    return { ok: true, task: moved };
  }

  async reschedule(id: string, options: { enabled?: boolean } = {}): Promise<Ok> {
    if (this.reschedulingTasks.has(id)) {
      return { ok: false, error: "task is being rescheduled" };
    }
    if (this.cleanupReservations.has(id)) {
      // A reschedule tears the old attempt's tree down before re-filing it, so it is one of
      // the destructive paths and must not run alongside another. It refuses rather than
      // waits: the caller is an operator, and a background cleanup that is already releasing
      // these exact resources makes the re-file safe a moment later anyway.
      return { ok: false, error: "this task's resources are being cleaned up - try again in a moment" };
    }
    const t = this.registry.getTask(id);
    if (!t) return { ok: false, error: "no such task" };
    if (!taskAllowsBacklog(t)) {
      return { ok: false, error: taskKindBacklogRefusal(t.kind) };
    }
    if (t.status !== "cancelled" && t.status !== "failed") {
      return {
        ok: false,
        error: `task is ${t.status}, only a cancelled or failed task can be rescheduled`,
      };
    }
    if (t.kind === "pipeline" && t.status === "cancelled" && t.pipelineCommissionId) {
      return {
        ok: false,
        error: "a cancelled Pipeline commission is terminal; create a new Pipeline task",
      };
    }
    this.reschedulingTasks.add(id);
    try {
      return await this.withCleanupReservation<Ok>(
        id,
        { ok: false, error: "this task's resources are being cleaned up - try again in a moment" },
        () => this.rescheduleReserved(id, t, options.enabled ?? true),
      );
    } finally {
      this.reschedulingTasks.delete(id);
    }
  }

  /** `reschedule`'s body, once cleanup and submission admission are reserved. */
  private async rescheduleReserved(id: string, t: Task, enabled: boolean): Promise<Ok> {
    try {
      await this.quiesceLaunchedAgentBeforeCapture(this.registry.getTask(id) ?? t);
    } catch (error) {
      return {
        ok: false,
        error: `could not stop task agent: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    // Re-filing a scout tears its worktree down and gives the next attempt a fresh one, so
    // whatever the first attempt found is archived here or lost. The new attempt gets its
    // own work episode and therefore its own archive, which is why this cannot simply be
    // left to the relaunch.
    const archived = await this.settleArchivesBeforeTeardown(id);
    if (!archived.ok) return archived;
    this.autoCompleted.delete(id);
    // `taskHasWorktrees` rather than the primary path: a task whose primary tree was
    // released and whose attached repository's tree survived a partial teardown still has
    // something to release, and reading the primary alone skipped it entirely - re-filing
    // the task on top of a checkout the previous attempt still held.
    if (taskHasWorktrees(t) || t.homeName) {
      try {
        const current = this.registry.getTask(id) ?? t;
        await this.teardownWorktree(current);
      } catch (error) {
        const partial = this.registry.getTask(id) ?? t;
        this.registry.upsertTask({
          ...partial,
          ...releasedTaskResources(partial, reclaimedFrom(error)),
          updatedAt: Date.now(),
        });
        return {
          ok: false,
          error: `could not reclaim task resources: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
    const cur = this.registry.getTask(id);
    if (!cur) return { ok: false, error: "no such task" };
    if (cur.status !== "cancelled" && cur.status !== "failed") {
      return {
        ok: false,
        error: `task is ${cur.status}, only a cancelled or failed task can be rescheduled`,
      };
    }
    this.registry.upsertTask({
      ...cur,
      status: "backlog",
      closedHibernation: null,
      // Publish the scheduling permission with the backlog transition, never afterward:
      // Foreman must not see a runnable row while Return to backlog is parking it.
      enabled,
      // A re-entering task KEEPS the rank it already has, so a recovered dispatch
      // reappears where it was rather than at the bottom of a queue it never left. A task
      // that never had one - dispatched straight out, never a backlog row - is appended,
      // because arriving somewhere is the whole rule and an unranked row would sit below
      // everything filed after it.
      backlogRank: cur.backlogRank ?? this.allocateBacklogRank("bottom"),
      // Everything came back: this path returns early when the teardown throws.
      ...releasedTaskResources(cur, null),
      homeName: null,
      homeBackend: null,
      terminalResourceId: null,
      sessionId: null,
      pipelineRun: null,
      outcome: null,
      outcomeUrl: null,
      error: null,
      // Re-filed on purpose: a launch failure it carried was answered by this.
      launchFailure: null,
      dispatchedAt: null,
      completedAt: null,
      updatedAt: Date.now(),
    });
    return { ok: true };
  }

  /**
   * Send a dispatched task back to the backlog, whatever it is doing now.
   *
   * The operator's "run this later" answer, reachable from the task's own session. The
   * parts already exist and are composed here rather than copied: a live task is cancelled
   * first (agent stopped, archives settled, checkout reclaimed), and then `reschedule`
   * re-files the stopped row at the rank it had, with autopilot disabled so it stays put.
   * A task that already stopped skips straight to the second step.
   *
   * `taskRequeueRefusal` is checked BEFORE the cancel, because a cancel that would be
   * followed by a refused re-file leaves the operator with a stopped task they never asked
   * to stop. A cancel that fails is returned as it stands and nothing is re-filed: a task
   * whose resources are still tracked must not become a backlog row on top of them.
   */
  async requeue(id: string): Promise<Ok> {
    // An agent setup task is requeued under its repository's setup lock, so a requeue lands
    // before or after a Start's or a launch's decision, never between its check and its filing.
    return withRepoSetupTaskLock(id, () => this.requeueUnlocked(id));
  }

  private async requeueUnlocked(id: string): Promise<Ok> {
    const t = this.registry.getTask(id);
    if (!t) return { ok: false, error: "no such task" };
    const refusal = taskRequeueRefusal(t);
    if (refusal) return { ok: false, error: refusal };
    if (isActiveTask(t.status)) {
      const cancelled = await this.cancel(id);
      if (!cancelled.ok) return cancelled;
    }
    return this.reschedule(id, { enabled: false });
  }

  /**
   * Take exclusive in-process ownership of a task's resources for the duration of `fn`.
   *
   * Every destructive path in this class runs inside one of these. A caller that finds the
   * task already reserved is REFUSED rather than queued: all of these are either an operator
   * click, which should say so immediately rather than block on a background sweep, or a
   * background attempt, which has a retry schedule of its own and loses nothing by waiting
   * for the next one.
   */
  private async withCleanupReservation<T>(
    id: string,
    conflict: T,
    fn: () => Promise<T>,
    task = this.registry.getTask(id),
  ): Promise<T> {
    if (this.cleanupReservations.has(id) || transferForTask(id)) return conflict;
    if (task) {
      const episode = episodeForTask(task);
      if ((episode && episode.state !== "ended") || managedCheckoutHeld(task)) return conflict;
    }
    this.cleanupReservations.add(id);
    try {
      return this.archives?.withCleanup ? await this.archives.withCleanup(id, fn) : await fn();
    } finally {
      this.cleanupReservations.delete(id);
    }
  }

  /**
   * Automatic worktree cleanup's holding area, for retention's removal of a disposable Git
   * checkout. Set once by the daemon; absent, retention removes checkouts as it always has.
   */
  private checkoutHolding: CheckoutHolding | null = null;

  useCheckoutHolding(holding: CheckoutHolding): void {
    this.checkoutHolding = holding;
  }

  /** Is some destructive path already holding this task? Read by the non-destructive guards. */
  taskCleanupIsReserved(id: string): boolean {
    return this.cleanupReservations.has(id);
  }

  /** Is an assignment currently holding this task? Read by interactive source-close admission. */
  taskIsBeingAssigned(id: string): boolean {
    return this.assigningTasks.has(id);
  }

  private cleanupPaths(task: Task): string[] {
    return taskRepoRefs(task).flatMap((ref) => ref.worktreePath ? [canonicalWorktreePath(ref.worktreePath)] : []);
  }

  private taskReservedPaths(task: Task): string[] {
    return taskOwnedCheckoutPaths(task);
  }

  private sessionCheckoutPaths(session: Session): string[] {
    return [session.cwd, session.gitRoot, session.workspaceRoot]
      .filter((path): path is string => Boolean(path)).map(canonicalWorktreePath);
  }

  private sessionOwnsTaskResources(session: Session, task: Task): boolean {
    return task.sessionId === session.id || this.registry.sdkLaunchTaskId(session.id) === task.id ||
      (task.terminalResourceId !== null && terminalResourceIds(session).has(task.terminalResourceId)) ||
      (task.homeName !== null && terminalHomeNames(session).has(task.homeName));
  }

  /** Background rebuilds of quarantined slots in progress, by task. */
  private readonly quarantineRebuilds = new Map<string, Promise<void>>();

  /** Lets an operator's Delete wait for a background rebuild. Settles after its lock is released. */
  private async trackRebuild(taskId: string, rebuild: Promise<void>): Promise<void> {
    if (!this.quarantineRebuilds.has(taskId)) {
      this.quarantineRebuilds.set(taskId, rebuild.catch(() => {})
        .finally(() => { this.quarantineRebuilds.delete(taskId); }));
    }
    await rebuild;
  }

  readonly taskKills = new TaskKillReceipts(() => this.registry.emitWorktreesChanged());

  /**
   * A quarantined slot whose task was deleted has no archive left to capture and no task that
   * will ever settle, so it is rebuilt like any lease-free slot.
   * The rebuild's own checks still refuse while a process occupies it or a row references it.
   */
  private async rebuildDeletedTaskSlot(slot: WorktreeSlotRow, taskId: string): Promise<void> {
    await this.withCleanupReservation(taskId, undefined, async () => {
      using reservation = reserveWorktreeCleanup([slot.path]);
      if (!reservation || cleanupOwned([slot.path]) || getDurableTask(taskId)) return;
      const result = await this.worktrees.rebuildSlot(
        slot.id,
        `a task slot quarantine, after its task was deleted: ${slot.quarantineReason ?? "no reason was recorded"}`,
        slot.version,
        { taskOwnerGone: true },
      );
      if (result.outcome !== "removed" && result.outcome !== "alreadyRemoved") {
        console.info(`[worktrees] ${JSON.stringify({ event: "rebuild_deferred", slotId: slot.id, reason: result.reason })}`);
      }
    });
  }

  /**
   * Scan slot history too: a released task can already have left the board.
   *
   * This is how a task's quarantined slot is rebuilt, whatever
   * ended the task: its completion archive is captured first, and a slot whose archive cannot
   * be captured is held, with `held_reason` saying why, and tried again on the next pass. That
   * protects the task's unsaved work. Held slots use none of the pool's capacity.
   */
  async destroyTerminalQuarantines(): Promise<void> {
    if (worktreeCleanupReportOnly()) return;
    for (const slot of this.worktrees.store.slots()) {
      if (slot.state !== "quarantined" || slot.quarantineCategory === ENV_COPY_OWNERSHIP_QUARANTINE) continue;
      const active = slot.activeLeaseId !== null;
      const leaseId = active ? slot.activeLeaseId : slot.lastReleasedLeaseId;
      const kind = active ? slot.activeOwnerKind : slot.lastReleasedOwnerKind;
      const key = active ? slot.activeOwnerKey : slot.lastReleasedOwnerKey;
      const owner = key && taskOwner(key);
      if (kind !== "task" || !leaseId || !key || !owner || key !== taskOwnerKey(owner.taskId, owner.position)) continue;
      const original = getDurableTask(owner.taskId);
      if (!original) {
        await this.rebuildDeletedTaskSlot(slot, owner.taskId);
        continue;
      }
      const settled = (task: Task) => !task.closedHibernation && (
        (task.status === "done" && task.completedAt !== null) ||
        ((task.status === "failed" || task.status === "cancelled") && task.sessionId === null));
      if (!settled(original) || new ArchiveCaptureStore().heldForTask(original.id)) continue;
      const generation = taskResourceGeneration(original);
      const current = () => {
        const task = getDurableTask(owner.taskId);
        if (worktreeCleanupReportOnly() || !task || !settled(task) || cleanupOwned([slot.path, ...this.cleanupPaths(task)]) ||
            taskOwesWorktreeReturn(task) ||
            task.status !== original.status || task.completedAt !== original.completedAt ||
            taskResourceGeneration(task) !== generation) return false;
        const db = openDb();
        const [match] = exactTaskSlots(db, task, slot.id);
        if (!match || match.leaseId !== leaseId || match.position !== owner.position || match.path !== slot.path) return false;
        const ledger = getTaskWorktreeRetention(task.id);
        if (ledger && (ledger.generation !== generation || ledger.cleanupState !== "observing" || ledger.claimToken)) return false;
        const episode = taskWorkEpisodeForTask(task.id);
        if (db.prepare(`SELECT 1 FROM workflow_open_runs
            WHERE session_id IN (?, ?) OR session_cwd = ? OR note_key = ? LIMIT 1`)
          .get(task.sessionId, episode?.sessionId ?? null, slot.path, episode?.agentSessionId ?? null)) return false;
        return !this.backgroundWorktreeUseBlocker(task, [canonicalWorktreePath(slot.path)]);
      };
      await this.trackRebuild(owner.taskId, this.withCleanupReservation(owner.taskId, undefined, async () => {
        using reservation = reserveWorktreeCleanup([slot.path]);
        if (!reservation || !current() || await this.backgroundWorktreeOccupancyBlocker(original, slot.path)) return;
        const archived = await this.settleArchivesBeforeTeardown(owner.taskId);
        if (!archived.ok) {
          this.worktrees.store.markArchiveHeld(slot.id, slot.version, archived.error ?? "the task's archive could not be captured");
          return;
        }
        if (slot.heldReason !== null) this.worktrees.store.clearArchiveHeld(slot.id);
        if (!current()) return;
        const remainingRefs = taskRepoRefs(original).filter(ref => ref.worktreePath && ref.worktreePath !== slot.path);
        const partial = remainingRefs.length > 0 && taskRepoRefs(original).some(ref => ref.worktreePath === slot.path);
        let projection: { before: string; after: string } | undefined;
        if (partial && getTaskWorktreeRetention(original.id)) {
          // Only carry a clock across a subset change when we can reproduce its
          // aggregate. A real edit is first observed by the ordinary retention pass.
          const activity = await this.backgroundWorktreeActivity(original);
          if (activity.kind !== "known" || !activity.checkouts) return;
          const after = checkoutSetDigest(remainingRefs, activity.checkouts);
          if (!after) return;
          projection = { before: activity.digest, after };
        }
        // Commit the task's handoff with the prune intent. After a crash, reconciliation
        // can finish the removal without leaving a task pointing at a vanished checkout.
        await this.worktrees.removeTerminalTaskSlot({
          slotId: slot.id, expectedVersion: slot.version, leaseId, ownerKey: key,
          handoff: {
            current: () => {
              if (!current()) return false;
              const ledger = partial && getTaskWorktreeRetention(original.id);
              return !ledger || ledger.fingerprint === projection?.before;
            },
            releaseInTransaction: (db) => {
              const task = getDurableTask(owner.taskId)!;
              if (!taskRepoRefs(task).some(ref => ref.worktreeLeaseId === leaseId && ref.worktreePath === slot.path)) return;
              const now = Date.now();
              const settled = { ...task, ...releasedTaskResources(task, [slot.path]), updatedAt: now };
              const result = applyTaskSettlementInTransaction(db, { settled, expectedStatus: original.status,
                expectedGeneration: generation, now, fingerprintProjection: projection });
              if (!result.applied) throw new Error("terminal task changed before prune intent");
              return () => this.registry.publishPersistedTask(result.task ?? settled, result.displaced);
            },
          },
        });
      }));
    }
  }

  /** Save on the Inbox card names one completed checkout. Do not shut down a session, reclaim
   * an attached repository or drop a branch to satisfy that selection. */
  async cleanupTaskCheckout(issue: RecoveryIssue, target: CleanupTargetResult,
    reviewed: () => boolean): Promise<CleanupTargetResult> {
    const task = issue.ownership.kind === "task" && getDurableTask(issue.ownership.taskId);
    const blocked = { ...target, outcome: "blocked", reason: "occupied" } as const;
    const archives = this.archives;
    if (!task || !archives || task.status !== "done" || task.sessionId || task.extraRepos.length ||
        task.worktreePath !== issue.path || task.repoRoot !== issue.repoRoot || task.provider !== issue.recovery.checkout?.provider ||
        (task.terminalResourceId && !task.homeName) || (task.provider === "git" &&
          canonicalWorktreePath(worktreeSlotPath(task.id, 0)) !== issue.path)) return { ...blocked, reason: "changed" };
    const generation = taskResourceGeneration(task);
    const path = issue.path;
    const captures = new ArchiveCaptureStore();
    const retries = new Set(captures.forTask(task.id).filter(job => retryableCheckoutCapture(job, task.id, path))
      .map(job => job.operationKey));
    const pending = () => captures.forTask(task.id).some(job =>
      job.status !== "published" && job.status !== "deleted" &&
      !(retries.has(job.operationKey) && retryableCheckoutCapture(job, task.id, path)));
    const current = () => {
      const owner = getDurableTask(task.id);
      if (!owner || owner.status !== "done" || owner.completedAt !== task.completedAt ||
          taskResourceGeneration(owner) !== generation || transferForTask(task.id) || taskOwesWorktreeReturn(owner) ||
          pending() || !reviewed() || this.backgroundWorktreeUseBlocker(owner, [path])) return false;
      const ledger = getTaskWorktreeRetention(task.id);
      if (ledger && (ledger.generation !== generation || ledger.claimToken || ledger.cleanupState === "claimed")) return false;
      const episode = taskWorkEpisodeForTask(task.id);
      return !openDb().prepare(`SELECT 1 FROM workflow_open_runs
          WHERE session_id = ? OR session_cwd = ? OR note_key = ? LIMIT 1`)
        .get(episode?.sessionId ?? null, path, episode?.agentSessionId ?? null);
    };
    return this.withCleanupReservation<CleanupTargetResult>(task.id, blocked, async () => {
      using reservation = reserveWorktreeCleanup([path]);
      if (pending()) return { ...blocked, reason: "archive" };
      const occupied = () => this.backgroundWorktreeOccupancyBlocker(task, path);
      if (!reservation || !current() || await occupied()) return blocked;
      // Retry under both reservations. No outstanding job may pass the handoff below.
      for (const key of retries) {
        if (!current()) return { ...blocked, reason: "changed" };
        if (!await archives.retryCheckoutCapture?.(key, task.id, path)) return { ...blocked, reason: "captureFailed" };
      }
      retries.clear();
      if (pending()) return { ...blocked, reason: "archive" };
      if (!(await this.settleArchivesBeforeTeardown(task.id)).ok) return { ...blocked, reason: "archive" };
      if (!current()) return { ...blocked, reason: "changed" };
      return await cleanupReservedCheckout({
        task, issue, target, manager: this.worktrees, archives, occupied,
        handoff: {
          current,
          releaseInTransaction: db => {
            const owner = getDurableTask(task.id)!;
            const now = Date.now();
            const settled = { ...owner, ...releasedTaskResources(owner, [path]), updatedAt: now };
            const result = applyTaskSettlementInTransaction(db, { settled, expectedStatus: "done", expectedGeneration: generation, now });
            if (!result.applied) throw new Error("Task changed before checkout release");
            if (!owner.homeName && !owner.terminalResourceId) deleteTaskWorktreeRetention(task.id);
            return () => this.registry.publishPersistedTask(result.task ?? settled, result.displaced);
          },
        },
      });
    }, task);
  }

  /**
   * The Inbox card's Delete for a finished task: remove only the checkout at `path`, whatever it
   * holds. No session is stopped, no sibling checkout is touched and no branch is dropped. An
   * unfinished archive that reads the checkout is tried once, then discarded with it.
   */
  async discardTaskCheckout(taskId: string, path: string, reviewed: () => boolean): Promise<DiscardResult> {
    // Read before the first wait: a folder put here from now on is not the one being deleted.
    const admitted = folderIdentity(path);
    // A Delete that failed quarantines its slot, and the background pass then rebuilds it under
    // this task's cleanup lock. Let that finish: the click is not refused for a cleanup nobody
    // asked for. The rebuild can remove the folder itself.
    let waited = false;
    for (let rebuild; (rebuild = this.quarantineRebuilds.get(taskId)); waited = true) await rebuild;
    if (waited && await pathAbsent(path)) return discarded();
    const original = getDurableTask(taskId);
    if (!original) return refusedDiscard("the task no longer exists", "changed");
    if (!isTerminalTask(original.status)) return refusedDiscard("the task is still running", "locked");
    const ref = taskRepoRefs(original).find(entry => entry.worktreePath === path);
    const slot = this.worktrees.store.slotByPath(path);
    // The slot can outlive the task's own record of it.
    const holder = slot && (slot.activeLeaseId === null ? slot.lastReleasedOwnerKey : slot.activeOwnerKey);
    const archives = new ArchiveCaptureStore();
    const changed = "the task changed after you clicked";
    if (!ref && !(holder && taskOwner(holder)?.taskId === taskId)) {
      // The folder is no longer this task's. Only its unfinished archive remains.
      if (!reviewed()) return refusedDiscard(changed, "changed");
      archives.abandonSources(taskId, path);
      return discarded("abandoned");
    }
    const generation = taskResourceGeneration(original);
    const blocker = (): string | null => {
      const task = getDurableTask(taskId);
      if (!task || task.status !== original.status || taskResourceGeneration(task) !== generation || !reviewed()) return changed;
      const hibernated = hibernatedTaskOwningAny({ taskId, slot, paths: [path] });
      if (hibernated) return hibernatedWorktreeRefusal(hibernated);
      if (transferForTask(taskId)) return "a session transfer still reserves this task";
      if (taskOwesWorktreeReturn(task)) return "the task is still handing off its finished work";
      const ledger = getTaskWorktreeRetention(taskId);
      if (ledger && (ledger.claimToken || ledger.cleanupState === "claimed")) return "automatic cleanup is returning this task's worktrees";
      const episode = taskWorkEpisodeForTask(taskId);
      if (openDb().prepare(`SELECT 1 FROM workflow_open_runs
          WHERE session_id = ? OR session_cwd = ? OR note_key = ? LIMIT 1`)
        .get(episode?.sessionId ?? null, path, episode?.agentSessionId ?? null)) return "a workflow run is still open for this task";
      return this.backgroundWorktreeUseBlocker(task, [path]);
    };
    const early = blocker();
    if (early) return refusedDiscard(early);
    return this.withCleanupReservation(taskId, refusedDiscard("a session or cleanup for this task has not ended"), async () => {
      using reservation = reserveWorktreeCleanup([path]);
      if (!reservation) return refusedDiscard("a launch, resume or cleanup is using this folder");
      // The row has to say what to close, so this check names the process.
      const inUse = async () =>
        await worktreeOccupancyBlocker(this.startupDeps.occupancy ?? inspectWorktreeOccupancy, [path]) ??
        await this.terminalHomeBlocker(original);
      const occupied = blocker() ?? await inUse();
      if (occupied) return refusedDiscard(occupied);
      // Save what an unfinished archive can still save. Its failure does not stop the Delete.
      await this.settleArchivesBeforeTeardown(taskId);
      const projection = await this.retentionProjection(original, path);
      const late = blocker();
      if (late) return refusedDiscard(late);
      const result = await this.removeDiscardedCheckout(original, path, admitted, {
        current: () => blocker() === null,
        releaseInTransaction: db => {
          const task = getDurableTask(taskId)!;
          const now = Date.now();
          const settled = { ...task, ...releasedTaskResources(task, [path]), updatedAt: now };
          const fingerprint = getTaskWorktreeRetention(taskId)?.fingerprint;
          const applied = applyTaskSettlementInTransaction(db, { settled, expectedStatus: original.status,
            expectedGeneration: generation, now,
            fingerprintProjection: projection && fingerprint === projection.before ? projection : undefined });
          if (!applied.applied) throw new Error("Task changed before checkout release");
          if (!taskHoldsCleanupResources(settled)) deleteTaskWorktreeRetention(taskId);
          return () => this.registry.publishPersistedTask(applied.task ?? settled, applied.displaced);
        },
      }, inUse);
      if (result.outcome === "removed") archives.abandonSources(taskId, path);
      return result;
    }, original);
  }

  /** Removing one of several checkouts must not read as new activity in the others: retention
   * keeps their clock and its record of why each still waits. */
  private async retentionProjection(task: Task, path: string): Promise<{ before: string; after: string } | undefined> {
    const remaining = taskRepoRefs(task).filter(ref => ref.worktreePath && ref.worktreePath !== path);
    const ledger = getTaskWorktreeRetention(task.id);
    if (!remaining.length || !ledger) return;
    const activity = await this.backgroundWorktreeActivity(task).catch(() => null);
    if (activity?.kind !== "known" || !activity.checkouts || activity.digest !== ledger.fingerprint) return;
    const after = checkoutSetDigest(remaining, activity.checkouts);
    return after ? { before: activity.digest, after } : undefined;
  }

  /**
   * The removal itself, by what holds the checkout: a pool slot, legacy Treehouse or Git. A pool
   * slot checks its own use. The other two ask `inUse` again just before they remove anything,
   * because settling the archives took time.
   */
  private async removeDiscardedCheckout(task: Task, path: string, admitted: string | null,
    handoff: TerminalTaskHandoff, inUse: () => Promise<string | null>): Promise<DiscardResult> {
    const ref = taskRepoRefs(task).find(entry => entry.worktreePath === path);
    const release = () => {
      if (!ref) return;
      const publish = inTransaction(() => handoff.releaseInTransaction(openDb()));
      publish?.();
    };
    const slot = this.worktrees.store.slotByPath(path);
    if (slot) {
      const ownerKey = ref && taskOwnerKey(task.id, ref.position);
      const leaseId = ref?.worktreeLeaseId;
      const holds = !!leaseId && ((slot.activeLeaseId === leaseId && slot.activeOwnerKey === ownerKey) ||
        (slot.lastReleasedLeaseId === leaseId && slot.lastReleasedOwnerKey === ownerKey));
      // The pool took this folder back and has used it since, so it is not this task's to delete.
      // Only the task's stale record of it goes.
      if (!holds && slot.state === "available") {
        release();
        return discarded("abandoned");
      }
      const result = discardedSlot(await this.worktrees.discardSlot({
        slotId: slot.id, expectedVersion: slot.version, admitted,
        ...(holds && { owner: { leaseId, ownerKey: ownerKey!, handoff } }),
      }));
      // A slot the task holds releases the task in its own transaction.
      if (result.outcome === "removed" && !holds) release();
      return result;
    }
    if (!ref) return discarded("abandoned");
    const replaced = "this folder was replaced after the card listed it";
    const sameFolder = () => folderIdentity(path) === admitted;
    if (ref.provider === "treehouse") {
      const returned = await this.legacyWorktrees.executeReturn({
        kind: "task", id: task.id, position: ref.position, path, leaseId: ref.worktreeLeaseId,
      }, async () => await inUse() ?? (!sameFolder() ? replaced
        : handoff.current() ? null : "the task changed after you clicked"));
      if (returned.outcome !== "returned") return refusedDiscard(returned.reason);
      release();
      return discarded();
    }
    const repository = worktreeRepositoryIdentity(ref.repoRoot);
    const git = new NativeWorktreeGit();
    /** Git's own record of the checkout, or why Git could not say. */
    const recorded = async () => {
      const listed = await git.list(repository!);
      return listed.ok ? { ok: true as const, entry: listed.value.find(entry => entry.path === path) } : listed;
    };
    // A lock on that record refuses before anything is removed.
    if (repository) {
      const record = await recorded();
      if (!record.ok) return refusedDiscard(record.reason, "inspection");
      if (record.entry?.locked) return refusedDiscard("Git has this checkout locked", "inspection");
    }
    const present = !await pathAbsent(path);
    if (present) {
      if ((await this.worktrees.rebuildsBlockedByMounts([path])).size) return refusedDiscard("a volume is mounted inside this folder");
      const stat = await lstat(path, { bigint: true });
      if (!stat.isDirectory() || directoryId(stat) !== admitted) return refusedDiscard(replaced, "changed");
      const linked = repository && checkoutRegistration(path, repository.gitCommonDirectory);
      if (linked) {
        const prepared = await git.prepareTerminalRemoval(repository, path, true,
          () => sameFolder() && checkoutRegistration(path, repository.gitCommonDirectory) === linked);
        if (!prepared.ok) return refusedDiscard(prepared.reason, "inspection");
        const busy = await inUse();
        if (busy) return refusedDiscard(busy);
        if (!handoff.current()) return refusedDiscard("the task changed after you clicked", "changed");
        const removed = await prepared.value();
        if (!removed.ok) {
          return removed.outcomeUnknown ? uncertainDiscard(removed.reason) : refusedDiscard(removed.reason, "inspection");
        }
      } else {
        // Git no longer speaks for this folder. Remove it only from the place Mission Control made it.
        if (canonicalWorktreePath(worktreeSlotPath(task.id, ref.position)) !== path) {
          return refusedDiscard("Mission Control did not create this folder", "inspection");
        }
        const busy = await inUse();
        if (busy) return refusedDiscard(busy);
        if (!handoff.current()) return refusedDiscard("the task changed after you clicked", "changed");
        // With no Git pointer to compare, the folder must still be the one looked at above.
        const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        if (current && directoryId(current) !== admitted) return refusedDiscard(replaced, "changed");
        await removeTree(path, { allowMissing: true });
      }
    }
    // A missing or directly removed checkout can leave Git's record of it behind. The task keeps
    // the checkout until that record is gone too.
    if (repository) {
      const record = await recorded();
      // Git's removal takes whatever is at the path, so a folder put back while Git listed stays.
      if (record.ok && record.entry && !await pathAbsent(path)) {
        const back = "a folder appeared here during the Delete";
        return present ? uncertainDiscard(back) : refusedDiscard(back, "changed");
      }
      const gone = !record.ok ? record : record.entry ? await git.remove(repository, path, true) : { ok: true as const };
      if (!gone.ok) return present ? uncertainDiscard(gone.reason) : refusedDiscard(gone.reason, "inspection");
    }
    if (!await pathAbsent(path)) return uncertainDiscard("the folder could not be removed");
    release();
    this.worktrees.reportCheckoutChange(path, "removed");
    return discarded();
  }

  async withArchiveRecovery(taskId: string, path: string, publish: () => Promise<boolean>) {
    const task = getDurableTask(taskId);
    return this.withCleanupReservation(taskId, false, async () => {
      using reservation = reserveWorktreeCleanup([path]);
      if (!reservation || transferForTask(taskId) || (task && (!isTerminalTask(task.status) || task.sessionId ||
          this.backgroundWorktreeUseBlocker(task, [path])))) return false;
      return await publish();
    }, task ?? undefined);
  }

  async repairMissingSlot(slot: WorktreeSlotRow, repository: string, repositoryIdentity: string,
    commit: boolean, reviewed: () => boolean): Promise<boolean> {
    const key = slot.activeOwnerKey;
    const leaseId = slot.activeLeaseId;
    const owner = key && taskOwner(key);
    if (!owner || !key || !leaseId) return false;
    const original = getDurableTask(owner.taskId);
    const pool = this.worktrees.store.poolForSlot(slot.id);
    const marker = pool && absentSlotIdentity(pool.poolPath, pool.id, slot.path);
    if (!original || !marker || !isTerminalTask(original.status) || original.sessionId ||
        (original.terminalResourceId && !original.homeName)) return false;
    const generation = taskResourceGeneration(original);
    const current = () => {
      const task = getDurableTask(owner.taskId);
      if (!task || task.status !== original.status || taskResourceGeneration(task) !== generation ||
          taskOwesWorktreeReturn(task) || transferForTask(task.id) || !reviewed()) return false;
      const db = openDb();
      const [match] = exactTaskSlots(db, task, slot.id);
      if (!match || match.leaseId !== leaseId || match.position !== owner.position || match.path !== slot.path) return false;
      const ledger = getTaskWorktreeRetention(task.id);
      if (ledger && (ledger.generation !== generation || ledger.claimToken || ledger.cleanupState === "claimed")) return false;
      if (db.prepare("SELECT 1 FROM workflow_check_leases WHERE lease_id=? AND cleanup_state IN ('held','returning')").get(leaseId)) return false;
      const episode = taskWorkEpisodeForTask(task.id);
      if (db.prepare(`SELECT 1 FROM workflow_open_runs
          WHERE session_id = ? OR session_cwd = ? OR note_key = ? LIMIT 1`)
        .get(episode?.sessionId ?? null, slot.path, episode?.agentSessionId ?? null)) return false;
      return !this.backgroundWorktreeUseBlocker(task, [slot.path]);
    };
    return this.withCleanupReservation(original.id, false, async () => {
      using reservation = reserveWorktreeCleanup([slot.path]);
      if (!reservation || !current()) return false;
      return await this.worktrees.repairAbsentTaskSlot({
        slotId: slot.id, path: slot.path, expectedVersion: slot.version, leaseId, ownerKey: key,
        repository, marker, commit,
        verifyMissing: async () => {
          if (original.homeName && await homeAlive(original.homeName, configuredTerminalDeps, original.homeBackend ?? null,
              original.terminalResourceId) !== false && !await this.terminalHomeProvedAbsent(original)) return false;
          // A registration can appear while terminal verification is in flight.
          return verifiedMissingCheckout(slot.path, repository, repositoryIdentity);
        },
        handoff: {
          current,
          releaseInTransaction: db => {
            const task = getDurableTask(original.id)!;
            const now = Date.now();
            new ArchiveCaptureStore(db).holdRepairedSource(task.id, slot.path);
            const cleared = releasedTaskResources(task, [slot.path]);
            const settled = { ...task, ...(owner.position === 0 ? cleared : {}),
              extraRepos: task.extraRepos.map((entry, index) =>
                index + 1 === owner.position ? cleared.extraRepos[index]! : entry), updatedAt: now };
            const result = applyTaskSettlementInTransaction(db, { settled, expectedStatus: original.status,
              expectedGeneration: generation, now });
            if (!result.applied || taskRepoRefs(getDurableTask(task.id)!).some(ref =>
              ref.worktreeLeaseId === leaseId || ref.worktreePath === slot.path)) throw new Error("Lease settlement failed");
            if (!taskHoldsCleanupResources(settled)) deleteTaskWorktreeRetention(task.id);
            return () => this.registry.publishPersistedTask(result.task ?? settled, result.displaced);
          },
        },
      });
    }, original);
  }

  /** Terminal owners can leave the registry while retention still tracks their checkouts. */
  cleanupTaskInUse(id: string): boolean {
    const task = this.registry.getTask(id) ?? this.getDurable(id);
    return !task || !!this.backgroundWorktreeUseBlocker(task);
  }

  /** Account for all tracked users and durable reservations before observing a departure. */
  backgroundWorktreeUseBlocker(task: Task, paths = this.cleanupPaths(task)): string | null {
    if (managedCheckoutHeld(task, paths)) return "Managed episode holds this checkout for guarded recovery";
    return this.trackedWorktreeUseBlocker(task, paths);
  }

  private trackedWorktreeUseBlocker(task: Task, paths = this.cleanupPaths(task)): string | null {
    if (!this.registry.sessionsObserved()) return "session discovery has not completed";
    if (getTaskSessionClosure(task.id)) return "task session closure is still pending";
    if (task.sessionId && this.supervisor?.handleFor(task.sessionId)) return "task session runtime is still present";
    if (task.hibernation || this.completing.has(task.id) || this.pipelineRecoveries.has(task.id) ||
        worktreeUseReservedIn(paths)) return "checkout is reserved for another operation";
    return this.checkoutPathUseBlocker(paths, task);
  }

  leftoverUseBlocker(path: string): string | null {
    if (!this.registry.sessionsObserved()) return "session discovery has not completed";
    return this.checkoutPathUseBlocker([canonicalWorktreePath(path)]);
  }

  private checkoutPathUseBlocker(paths: string[], task?: Task): string | null {
    const { sessions, hiddenCwds } = this.registry.worktreeSessionInventory();
    return checkoutUseBlocker({
      taskId: task?.id ?? "",
      paths,
      sessions: sessions.map((session) => ({
        id: session.id, ownsTask: !!task && this.sessionOwnsTaskResources(session, task), paths: this.sessionCheckoutPaths(session),
      })),
      episodeSessionId: task ? taskWorkEpisodeForTask(task.id)?.sessionId ?? null : null,
      hiddenCwds: [...hiddenCwds].map(canonicalWorktreePath),
      otherTasks: this.registry.listTasks().filter((other) => other.id !== task?.id).map((other) => this.taskReservedPaths(other)),
      sdkSessions: listSdkSessions().filter((row) =>
        row.status === null || row.status === "hibernated" || sdkSessionIsLive(row) ||
        this.supervisor?.handleFor(row.id) || sessions.some((session) => session.id === row.id))
        .map((row) => ({
          taskId: row.taskId, cwd: canonicalWorktreePath(row.cwd),
          extraDirs: row.extraDirs === null ? null : (row.extraDirs ?? []).map(canonicalWorktreePath),
        })),
      transfers: unresolvedSessionTransfers().map((transfer) => ({
        taskId: transfer.taskId, cwd: canonicalWorktreePath(transfer.facts.cwd),
      })),
      checkLeasePaths: new CheckLeaseStore().livePaths().map(canonicalWorktreePath),
    });
  }

  async backgroundWorktreeOccupancyBlocker(task: Task, path?: string): Promise<string | null> {
    return await this.processOccupancyBlocker(path ? [path] : this.cleanupPaths(task)) ?? await this.terminalHomeBlocker(task);
  }

  private async terminalHomeBlocker(task: Task): Promise<string | null> {
    if (task.homeName && await homeAlive(task.homeName, configuredTerminalDeps, task.homeBackend ?? null,
        task.terminalResourceId ?? null) !== false && !(await this.terminalHomeProvedAbsent(task))) {
      return "the task's terminal home is present or its absence could not be verified";
    }
    return null;
  }

  private async processOccupancyBlocker(paths: readonly string[]): Promise<string | null> {
    const occupancy = await (this.startupDeps.occupancy ?? inspectWorktreeOccupancy)(paths).catch(() => null);
    for (const checkout of paths) {
      const state = occupancy?.get(checkout);
      if (state?.status !== "known") return "checkout process occupancy could not be verified";
      if (state.occupants.length) return "a process still uses a checkout";
    }
    return null;
  }

  /**
   * The one addition orphaned-checkout reclaim makes to terminal homes: a home `homeAlive`
   * cannot identify counts as gone only when its recording backend positively answers that no
   * server is running and no process of it runs (`homeAbsenceEstablished`).
   */
  private async terminalHomeProvedAbsent(task: Task): Promise<boolean> {
    if (!task.homeName) return false;
    if (this.startupDeps.homeAbsent) return this.startupDeps.homeAbsent(task);
    return homeAbsenceEstablished(task.homeName, configuredTerminalDeps, task.homeBackend ?? null,
      task.terminalResourceId ?? null);
  }

  /**
   * Retention's activity probe. The ordinary fingerprint, except that a disposable checkout Git
   * no longer knows is read through its own read-only fingerprint (content against the recorded
   * base commit) instead of failing.
   */
  backgroundWorktreeActivity(task: Task): Promise<ActivityFingerprint> {
    return taskActivityFingerprint(task, defaultWorktreeActivityDeps, (ref) => this.orphanedActivity(task, ref));
  }

  private async orphanedActivity(task: Task, ref: TaskRepoRef): Promise<ActivityFingerprint | null> {
    if (ref.provider !== "git" || !ref.worktreePath) return null;
    return orphanedCheckoutFingerprint(ref, worktreeSlotPath(task.id, ref.position));
  }

  /** The pull request the daemon recorded for this task's branch in this repository. */
  private orphanPullRequest(task: Task, ref: TaskRepoRef): RecordedPullRequestLookup {
    if (this.startupDeps.orphanPullRequest) return this.startupDeps.orphanPullRequest(task, ref);
    const bindings = [taskWorkEpisodeForTask(task.id), ...historicalTaskWorkEpisodeBindingsForTask(task.id)]
      .filter((binding): binding is NonNullable<typeof binding> =>
        // Exactly this checkout's branch: a binding with no recorded branch cannot prove that
        // its pull request is the one this checkout's content came from.
        binding !== null && binding.branch !== null && binding.branch === ref.branch);
    const records = ref.role === "primary"
      ? bindings.flatMap((binding) => binding.prUrl
        ? [{ url: binding.prUrl, headSha: binding.prHeadSha, merged: binding.mergedAt !== null }] : [])
      : workEpisodeRepoPrsForTask(task.id)
        .filter((pr) => pr.repoRoot === ref.repoRoot && bindings.some((binding) => binding.episodeId === pr.episodeId))
        .map((pr) => ({ url: pr.prUrl, headSha: pr.prHeadSha, merged: pr.mergedAt !== null || pr.prState === "merged" }));
    const merged = records.filter((record) => record.merged);
    if (merged.length === 0) return null;
    if (new Set(merged.map((record) => record.headSha)).size > 1) return "ambiguous";
    return merged[0]!;
  }

  private orphanEvidence(task: Task, ref: TaskRepoRef, fetchRemote: boolean): Promise<OrphanReturnEvidence> {
    return (this.startupDeps.orphanEvidence ?? orphanedCheckoutEvidence)({
      ref,
      slotPath: worktreeSlotPath(task.id, ref.position),
      fetchRemote,
      pullRequest: () => this.orphanPullRequest(task, ref),
    });
  }

  /** What one checkout's local-only files, an orphan's or a pool slot's, are archived as. */
  private checkoutPreservation(task: Task, ref: TaskRepoRef,
    evidence: { commit: string | null; localOnly: readonly LocalOnlyFile[] }): CheckoutPreservation {
    return {
      taskId: task.id,
      title: `Local files left in ${task.title}`.slice(0, 200),
      repoLabel: basename(ref.repoRoot) || null,
      checkout: ref.worktreePath!,
      commit: evidence.commit,
      files: evidence.localOnly,
    };
  }

  /**
   * The orphaned-checkout half of `backgroundWorktreeSafety`, or undefined for a checkout the
   * ordinary registered rules own. `final` is the provider boundary, after the archive step:
   * only there must local-only files already be held by a verified archive.
   */
  private async orphanedCheckoutSafety(
    task: Task,
    ref: TaskRepoRef,
    fetch: boolean,
    readActivity: ReadReturnActivity | undefined,
    final: boolean,
  ): Promise<string | null | undefined> {
    // The scratch fetch of a pull request head never touches the user's repository, so the
    // provider boundary may make it even when the ordinary origin refresh is not repeated.
    // Report-only never reaches the network.
    const evidence = await this.orphanEvidence(task, ref, (fetch || final) && orphanedWorktreeReclaimMode() === "enforce");
    if (evidence.kind === "registered") return undefined;
    if (evidence.kind === "held") return evidence.reason;
    if (readActivity) {
      const activity = await readActivity();
      if ("blocker" in activity) return activity.blocker;
    }
    if (evidence.kind === "absent" || !final || evidence.localOnly.length === 0) return null;
    const preserved = await this.archives?.preserveCheckoutFiles?.(this.checkoutPreservation(task, ref, evidence));
    return preserved?.ok ? null : preserved?.error ?? "local-only files in the orphaned checkout need the archive library";
  }

  /**
   * The read-only report for one due checkout in report-only mode, or null for the ordinary
   * "passed read-only eligibility checks" line. Never archives and never fetches.
   */
  async backgroundWorktreeReportOnly(task: Task, path: string): Promise<string | null> {
    const ref = taskRepoRefs(task).find((entry) => entry.worktreePath === path);
    const blocked = await this.backgroundWorktreeSafety(task, path, false);
    if (blocked || !ref || ref.provider !== "git") return blocked;
    const evidence = await this.orphanEvidence(task, ref, false);
    if (evidence.kind === "absent") return "report only: the checkout is already gone; its record would be released";
    if (evidence.kind !== "orphaned") return null;
    return evidence.localOnly.length > 0
      ? `report only: orphaned checkout would be removed after archiving ${evidence.localOnly.length} local-only file(s)`
      // Only a merged-head proof names the pull request. `local-only` with no files is a base
      // comparison whose only differences are deleted tracked files, which the base still holds.
      : `report only: orphaned checkout matches its ${evidence.proof === "merged-pr" ? "merged pull request head" : "base commit"} and would be removed`;
  }

  /**
   * Archive every orphaned checkout's local-only files before guard 2. The same settlement
   * rule as `settleArchivesBeforeTeardown`: a refusal stops the cleanup and holds the task.
   */
  private async preserveOrphanedCheckouts(task: Task): Promise<Ok> {
    if (orphanedWorktreeReclaimMode() !== "enforce") return { ok: true };
    for (const ref of taskRepoRefs(task)) {
      if (ref.provider !== "git" || !ref.worktreePath) continue;
      const evidence = await this.orphanEvidence(task, ref, true);
      if (evidence.kind === "held") return { ok: false, error: evidence.reason };
      if (evidence.kind !== "orphaned" || evidence.localOnly.length === 0) continue;
      if (!this.archives?.preserveCheckoutFiles) {
        return { ok: false, error: "local-only files in the orphaned checkout need the archive library" };
      }
      const preserved = await this.archives.preserveCheckoutFiles(this.checkoutPreservation(task, ref, evidence));
      if (!preserved.ok) return preserved;
    }
    return { ok: true };
  }

  /**
   * Teardown's extensions for this class, or none while it is not enforced. `claimed` is the
   * per-checkout digest the cleanup claim was taken against, which removal must still find.
   */
  private retentionTeardownExtensions(
    task: Task,
    claimed: (path: string) => string | undefined,
    /** Receives a removal refusal's bounded, path-free reason, so it becomes the row's blocker. */
    refused: (reason: string) => void,
  ): TeardownExtensions {
    if (orphanedWorktreeReclaimMode() !== "enforce") return {};
    return {
      unregistered: (path) => this.removeOrphanedForRetention(task, path, claimed).catch((error: unknown) => {
        refused(error instanceof Error ? error.message.slice(0, 200) : "orphaned checkout removal was refused");
        throw error;
      }),
      homeAbsent: () => this.terminalHomeProvedAbsent(task),
    };
  }

  /** `unregistered` for one checkout. Every message it throws is a bounded sentence with no path. */
  private async removeOrphanedForRetention(
    task: Task,
    path: string,
    claimed: (path: string) => string | undefined,
  ): Promise<"removed" | "absent" | "registered"> {
        const ref = taskRepoRefs(task).find((entry) => entry.worktreePath === path && entry.provider === "git");
        if (!ref) return "registered";
        const slot = worktreeSlotPath(task.id, ref.position);
        const checkout = await classifyTaskCheckout(ref, slot);
        if (checkout.kind === "registered") return "registered";
        if (checkout.kind === "unproven") throw new Error(checkout.reason);
        // The guard runs on the set-aside directory, after every identity and content check, so
        // the local-only set it archives is computed from the exact bytes the delete removes,
        // and that archive is held - present and re-verified - until the delete has finished.
        return this.worktrees.removeOrphanedTaskCheckout(ref, slot, claimed(path), (at) => this.processOccupancyBlocker([at]),
          async (aside, commonDir, finish) => {
            const proof = await proveOrphanedContent({ ref, commonDir, contentPath: aside, fetchRemote: true,
              pullRequest: () => this.orphanPullRequest(task, ref) });
            if (proof.kind === "held") throw new Error(proof.reason);
            if (proof.localOnly.length === 0) return finish();
            if (!this.archives?.withCheckoutFilesHeld) {
              throw new Error("local-only files in the orphaned checkout need the archive library");
            }
            return this.archives.withCheckoutFilesHeld(this.checkoutPreservation(task, ref, proof), finish);
          },
          // An orphan Git no longer knows is held as a plain folder, under the slot it came from.
          this.checkoutHolding?.enabled() ? (aside, beforeMove) => this.checkoutHolding!.holdFolder(aside, slot, beforeMove) : undefined);
  }

  async backgroundWorktreeSafety(
    task: Task,
    path: string,
    fetch: boolean,
    {
      readActivity, final = false, preservedLocalWork = false, captureIgnored,
    }: {
      readActivity?: ReadReturnActivity;
      /** The provider boundary, after the archive step. See `orphanedCheckoutSafety`. */
      final?: boolean;
      /** Uncommitted and untracked files of a native slot are held by a verified archive. */
      preservedLocalWork?: boolean;
      captureIgnored?: ReturnBlockerOptions["captureIgnored"];
    } = {},
  ): Promise<string | null> {
    const ref = taskRepoRefs(task).find((entry) => entry.worktreePath === path);
    if (!ref) return "task checkout ownership changed";
    if (ref.provider === "git") {
      const expected = worktreeSlotPath(task.id, ref.position);
      if (join(canonicalWorktreePath(dirname(expected)), basename(expected)) !== canonicalWorktreePath(path)) {
        return "disposable checkout path does not match its task";
      }
      const orphaned = await this.orphanedCheckoutSafety(task, ref, fetch, readActivity, final);
      if (orphaned !== undefined) return orphaned;
    } else if (ref.provider === "mission") {
      if (!ref.worktreeLeaseId || this.worktrees?.lookupLease({
        leaseId: ref.worktreeLeaseId, path, owner: { kind: "task", key: taskOwnerKey(task.id, ref.position) },
      }).state !== "active") return "native task lease could not be verified";
    } else if (ref.provider === "treehouse") {
      const identity = await this.legacyWorktrees.ownership({
        kind: "task", id: task.id, position: ref.position, path, leaseId: ref.worktreeLeaseId,
      });
      if (identity.state !== "exact") return "legacy task lease could not be verified";
    } else {
      return "task checkout provider is unknown";
    }
    const registration = await (this.startupDeps.registrationBlocker ?? worktreeRegistrationBlocker)(path, ref.repoRoot);
    if (registration) return registration;
    return (this.startupDeps.returnBlocker ?? worktreeReturnBlocker)(path, {
      fetch, strictIndex: true, readActivity, expectedBranch: ref.provider === "git" ? ref.branch : undefined,
      ...this.nativeReturnOptions(task, ref, preservedLocalWork),
      captureIgnored: ref.provider === "git" ? captureIgnored : undefined,
    });
  }

  /**
   * What differs about a native pool slot, outside report-only mode.
   *
   * Its return keeps ignored files and the previous occupant's branch ref, so neither blocks it.
   * A merged pull request's recorded head counts as published, because squash merging and
   * branch deletion leave the task's commits on no `origin` ref at all. Everything else keeps
   * the disposable-checkout rules.
   */
  private nativeReturnOptions(task: Task, ref: TaskRepoRef, preservedLocalWork: boolean): ReturnBlockerOptions {
    // A task that also holds a disposable or Treehouse checkout is never an early or stale
    // candidate, so none of its checkouts gets the pool rules either.
    if (ref.provider !== "mission" || !holdsOnlyNativeLeases(task) || !nativeLeaseAutoReturnEnabled()) return {};
    const pullRequest = this.orphanPullRequest(task, ref);
    return {
      ignoredFiles: "allow",
      publishedHead: pullRequest && pullRequest !== "ambiguous" ? pullRequest.headSha : null,
      localWork: preservedLocalWork ? "preserved" : "block",
    };
  }

  /**
   * Null when a finished task's pool slots can go back now, without waiting for the retention
   * window: not in report-only mode, nothing but native leases is held, no process or terminal home is
   * in them, and every one is clean and published under the ordinary return rules. Anything
   * else is a reason, and the window applies as it always did. Read-only.
   */
  /**
   * Why a finished task's pool slots may not go back at their deadline, or null. Used while
   * automatic worktree cleanup is on: every native slot must pass the same proof as an early
   * return, clean and published against a refreshed origin, so local work or a local-only
   * commit holds the slot and is reported instead of being archived and reset.
   */
  async backgroundPoolSlotWindowBlocker(task: Task): Promise<string | null> {
    for (const ref of taskRepoRefs(task)) {
      if (ref.provider !== "mission" || !ref.worktreePath) continue;
      const blocked = await this.backgroundWorktreeSafety(task, ref.worktreePath, true);
      if (blocked) return blocked;
    }
    return null;
  }

  async backgroundNativeEarlyReturnBlocker(task: Task): Promise<string | null> {
    if (!nativeLeaseAutoReturnEnabled()) return "automatic pool slot return is off";
    if (!holdsOnlyNativeLeases(task)) return "the task holds a checkout that is not a native pool lease";
    const occupied = await this.backgroundWorktreeOccupancyBlocker(task);
    if (occupied) return occupied;
    for (const ref of taskRepoRefs(task)) {
      if (!ref.worktreePath) continue;
      const blocked = await this.backgroundWorktreeSafety(task, ref.worktreePath, true);
      if (blocked) return blocked;
    }
    return null;
  }

  /**
   * Archive the uncommitted and untracked files of every native slot the task holds, before the
   * slot is reset. A slot with no local files needs no archive. Commits are not archived: the
   * slot's return keeps the branch they are on, and a slot whose unpublished commits would be
   * unreachable is refused by the safety check instead.
   *
   * Nothing here needs to prove the files unchanged afterwards. The claim's activity
   * fingerprint hashes the content of every modified and untracked file, and it is compared
   * again before the provider is reached and at its boundary, so a write after the claim's
   * probe aborts the attempt before anything is reset.
   */
  private async preserveNativeLocalWork(task: Task): Promise<
    { ok: true; held: CheckoutPreservation[]; retainedUnder: Map<string, NativeReturnRetention> } | { ok: false; error: string }
  > {
    const held: CheckoutPreservation[] = [];
    const retainedUnder = new Map<string, NativeReturnRetention>();
    for (const ref of taskRepoRefs(task)) {
      if (ref.provider !== "mission" || !ref.worktreePath) continue;
      const lease = ref.worktreeLeaseId ? { path: ref.worktreePath, leaseId: ref.worktreeLeaseId } : undefined;
      const work = await collectNativeLocalWork(ref.worktreePath, () => this.worktrees.retentionReturnTarget(ref.repoRoot, lease));
      if (work.kind === "held") return { ok: false, error: work.reason };
      if (work.retainedUnder) retainedUnder.set(ref.worktreePath, work.retainedUnder);
      if (work.files.length === 0) continue;
      if (!this.archives?.preserveCheckoutFiles || !this.archives.withCheckoutFilesHeld) {
        return { ok: false, error: "local files in the pool slot need the archive library" };
      }
      const preservation: CheckoutPreservation = {
        ...this.checkoutPreservation(task, ref, { commit: await headCommit(ref.worktreePath), localOnly: work.files }),
        source: "pool-slot",
      };
      const preserved = await this.archives.preserveCheckoutFiles(preservation);
      if (!preserved.ok) return { ok: false, error: preserved.error };
      held.push(preservation);
    }
    return { ok: true, held, retainedUnder };
  }

  /**
   * Run `release` while each of these archives is guaranteed present and verified, so an
   * operator's delete cannot land between proving the files are archived and the reset that
   * discards them. An archive that is gone, or no longer holds its files, stops the reset before
   * it starts, and `refused` receives a bounded reason that becomes the row's blocker.
   */
  private async holdingArchives(
    held: readonly CheckoutPreservation[],
    release: () => Promise<void>,
    refused: (reason: string) => void,
  ): Promise<void> {
    if (held.length === 0) return release();
    const archives = this.archives;
    let entered = false;
    const innermost = async (): Promise<void> => {
      entered = true;
      await release();
    };
    const hold = held.reduceRight<() => Promise<void>>(
      (inner, preservation) => () => archives!.withCheckoutFilesHeld!(preservation, inner),
      innermost,
    );
    try {
      await hold();
    } catch (error) {
      if (!entered) refused("the archive of the slot's local files could not be held through the reset");
      throw error;
    }
  }

  /**
   * The ownership facts a reserved cleanup must find UNCHANGED at its destructive boundary.
   *
   * Deliberately narrower than the resource generation, and the difference is the whole point
   * of there being two guards. The generation includes `homeName`, `terminalResourceId` and
   * `sessionId` - it has to, because cleanup can clear all three - so comparing the generation
   * after quiescence would have every automatic attempt reject the mutation it just performed
   * itself, forever. What this carries instead is the set of things a reserved cleanup does NOT
   * touch before teardown: the attempt boundary, the status, and the exact ordered tuple of
   * repository roots, checkout paths, providers and leases that `teardownWorktree` will act on.
   *
   * A change here between the first guard and the last means somebody ELSE moved the task -
   * a reschedule, a manual reclaim, a re-dispatch - and the attempt aborts.
   */
  private stableCleanupOwnership(task: Task): string {
    return JSON.stringify({
      status: task.status,
      dispatchedAt: task.dispatchedAt,
      repos: taskCheckoutIdentities(task),
    });
  }

  /**
   * Reclaim a terminal task's worktrees because their 30-day retention window expired.
   *
   * The automatic twin of `reclaim()`, sharing its teardown, its partial-release accounting
   * and its task update - and differing only in what it must PROVE before it is allowed to
   * run. A person clicking Clean up is the authorization; here the authorization is a
   * persisted claim, so this re-establishes at every step that the claim still describes
   * reality.
   *
   * The order of the two guards is load-bearing and was got wrong once already:
   *
   *  1. Before anything mutates - before quiescence, before archives - the complete claimed
   *     generation and the claimed fingerprint must both still hold. This is the check that
   *     can safely be strict, because nothing has happened yet.
   *  2. Immediately before `teardownWorktree`, the stable ownership snapshot and a FRESH
   *     fingerprint must both still hold. Quiescence and archive settlement legitimately
   *     stop the terminal home and clear the session, so this guard deliberately does not
   *     look at those - it looks at the attempt, the status and the exact trees about to be
   *     removed, plus whether anything wrote into them while the agent was being stopped.
   *
   * Everything is reported rather than thrown, because the caller has durable state to move
   * and needs to know WHICH of these happened: fresh work postpones, an external replacement
   * abandons, and an unreadable tree or a refusing provider retries.
   */
  async reclaimForRetention(request: AutomaticReclaimRequest): Promise<AutomaticReclaimOutcome> {
    // Legacy ledger/queue fixtures can exercise teardown accounting without a live inventory.
    // Every daemon call requires the departure-aware claim, including the configured window.
    if (!request.claimIsCurrent && !underTestRunner()) {
      return { kind: "validation-unknown", detail: "verified departure claim is required" };
    }
    const { taskId } = request;
    return this.withCleanupReservation<AutomaticReclaimOutcome>(
      taskId,
      { kind: "ownership-changed", detail: "another cleanup holds this task" },
      async () => {
        /**
         * The activity half of both guards.
         *
         * A task with no checkout left is skipped rather than probed, and that is not a
         * loosened guard: what a fingerprint buys is "never destroy a tree somebody has worked
         * in", and this task has no tree - only an unreleased terminal home, which carries no
         * unpushed work. Probing it would compare the digest of nothing against the digest of
         * the trees that are already gone and refuse the attempt that finishes the release,
         * forever. Ownership and generation are still checked, both times.
         */
        let checkoutActivity: ReadonlyMap<string, string> | undefined;
        const activityUnchanged = async (t: Task): Promise<AutomaticReclaimOutcome | null> => {
          if (!taskHasWorktrees(t)) return null;
          const read = await request.probe(t);
          if (read.kind === "unknown") return { kind: "validation-unknown", detail: read.reason };
          if (read.digest !== request.fingerprint) return { kind: "activity-changed" };
          checkoutActivity = read.checkouts;
          return null;
        };

        // --- guard 1: nothing has been mutated yet, so this can be strict ---
        const before = this.registry.getTask(taskId) ?? getDurableTask(taskId);
        // The KEEPING rule: an attempt that has to finish releasing a terminal home left over
        // from a partial teardown reaches here holding no worktree at all.
        if (!before || !isRetentionRetryable(before)) {
          return { kind: "ownership-changed", detail: "task no longer holds these resources" };
        }
        if (taskResourceGeneration(before) !== request.generation) {
          return { kind: "ownership-changed", detail: "task resources were replaced" };
        }
        const paths = taskRepoRefs(before).flatMap((ref) => ref.worktreePath ? [ref.worktreePath] : []);
        using pathReservation = request.claimIsCurrent ? reserveWorktreeCleanup(paths) : null;
        const lifecycleBlocker = (task: Task): string | null => {
          if (!request.claimIsCurrent) return null;
          if (!pathReservation || !request.claimIsCurrent()) return "checkout retention claim was invalidated";
          return this.backgroundWorktreeUseBlocker(task);
        };
        const ownership = this.stableCleanupOwnership(before);
        const stillOwns = (task: Task | undefined): task is Task =>
          !!task && this.stableCleanupOwnership(task) === ownership &&
          (!request.claimIsCurrent || taskResourceGeneration(task) === request.generation);
        const checkOwner = (): string | null => {
          const task = getDurableTask(taskId);
          return stillOwns(task) ? lifecycleBlocker(task) : "task checkout ownership changed";
        };
        let blocked = lifecycleBlocker(before);
        if (blocked) return { kind: "validation-unknown", detail: blocked };
        // The stale-lease backstop: this claim waited out the whole window, the task holds only
        // native pool slots, and report-only mode is unset. Local work no longer holds
        // such a slot; it is archived first, below, and the activity guards that already bracket
        // the provider keep proving it unchanged. An early claim never takes this path, and
        // neither does any other provider.
        const backstop = Boolean(request.claimIsCurrent) && !request.early &&
          nativeLeaseAutoReturnEnabled() && holdsOnlyNativeLeases(before);
        const ignoredByPath = new Map<string, IgnoredReturnInventory>();
        const preflight = await activityUnchanged(before);
        if (preflight) return preflight;
        if (request.claimIsCurrent) {
          blocked = await this.backgroundWorktreeOccupancyBlocker(before) ?? checkOwner();
          if (blocked) return { kind: "validation-unknown", detail: blocked };
          for (const path of paths) {
            const captureIgnored = !request.early && !worktreeCleanupReportOnly()
              ? (inventory: IgnoredReturnInventory) => {
                if (inventory.roots.length) ignoredByPath.set(path, inventory);
                return null;
              }
              : undefined;
            blocked = await this.backgroundWorktreeSafety(before, path, true, { preservedLocalWork: backstop, captureIgnored }) ?? checkOwner();
            if (blocked) return { kind: "validation-unknown", detail: blocked };
          }
        }

        // --- the reserved cleanup itself, which may legitimately move terminal identity ---
        try {
          if (!request.claimIsCurrent) await this.quiesceLaunchedAgentBeforeCapture(before);
        } catch (error) {
          return { kind: "failed", detail: `could not stop the task agent (${readFailureClass(error)})` };
        }
        const archived = await this.settleArchivesBeforeTeardown(taskId);
        if (!archived.ok) {
          return { kind: "archive-refused", detail: "this task's archive could not be published" };
        }
        // Local-only files of an orphaned checkout are archived on the same terms, before guard
        // 2 and the provider boundary that re-proves them archived.
        if (request.claimIsCurrent) {
          const preserved = await this.preserveOrphanedCheckouts(this.registry.getTask(taskId) ?? before);
          if (!preserved.ok) {
            return { kind: "archive-refused", detail: preserved.error ?? "local-only files could not be archived" };
          }
        }
        let heldArchives: readonly CheckoutPreservation[] = [];
        let retainedUnder: ReadonlyMap<string, NativeReturnRetention> | undefined;
        if (backstop) {
          const nativePreserved = await this.preserveNativeLocalWork(this.registry.getTask(taskId) ?? before);
          if (!nativePreserved.ok) return { kind: "archive-refused", detail: nativePreserved.error };
          heldArchives = nativePreserved.held;
          retainedUnder = nativePreserved.retainedUnder;
        }

        // --- guard 2: the trees about to be removed, and what is in them, right now ---
        const current = this.registry.getTask(taskId) ?? getDurableTask(taskId);
        if (!current || !isRetentionRetryable(current)) {
          return { kind: "ownership-changed", detail: "task no longer holds these resources" };
        }
        if (this.stableCleanupOwnership(current) !== ownership) {
          return { kind: "ownership-changed", detail: "task resources were replaced" };
        }
        const final = await activityUnchanged(current);
        if (final) return final;
        blocked = checkOwner();
        if (blocked) return { kind: "ownership-changed", detail: blocked };

        // The aggregate probe covers the whole task before any provider runs. Per-checkout
        // probes let the provider recheck activity even after a sibling has already returned.
        // `deleted` names ignored entries this cleanup has already deleted. Everything else must match
        // the inventory. Every check below still runs for each deletion; `deleted` only spares the
        // remote another fetch.
        const guardReturn = async (path: string, expected?: IgnoredReturnInventory, deleted?: ReadonlySet<string>): Promise<string | null> => {
          const refusal = checkOwner();
          if (refusal) return (blocked = refusal);
          const captureIgnored = expected && !worktreeCleanupReportOnly() ? (inventory: IgnoredReturnInventory) =>
            ignoredInventoryUnchanged(expected, inventory, deleted) ? null : "checkout ignored work changed during cleanup" : undefined;
          const safety = await this.backgroundWorktreeSafety(current, path, !deleted?.size, { final: true, preservedLocalWork: backstop, captureIgnored });
          if (safety) return (blocked = safety);
          const occupied = await this.backgroundWorktreeOccupancyBlocker(current, path);
          if (occupied) return (blocked = occupied);
          const gitRef = taskRepoRefs(current).find((ref) => ref.worktreePath === path && ref.provider === "git");
          const readActivity: ReadReturnActivity = async () => {
            const orphaned = gitRef ? await this.orphanedActivity(current, gitRef) : null;
            const activity = orphaned ?? await worktreeActivityFingerprint(path, defaultWorktreeActivityDeps);
            if (activity.kind === "unknown") return { blocker: activity.reason };
            if (!orphaned && !activity.head) return { blocker: "checkout HEAD could not be verified" };
            if (activity.digest !== checkoutActivity?.get(path)) return { blocker: "Git activity changed during cleanup" };
            return { head: activity.head ?? null };
          };
          const nativeRef = taskRepoRefs(current).find((ref) => ref.worktreePath === path);
          const finalSafety = await (gitRef
            ? this.backgroundWorktreeSafety(current, path, false, { final: true, readActivity, captureIgnored })
            : worktreeReturnBlocker(path, {
              strictIndex: true, readActivity, ...(nativeRef ? this.nativeReturnOptions(current, nativeRef, backstop) : {}),
            }));
          if (finalSafety) return (blocked = finalSafety);
          const finalBlocker = checkOwner();
          if (finalBlocker) blocked = finalBlocker;
          return finalBlocker;
        };
        const beforeLeaseCleanup = async (path: string): Promise<string | null> => {
          const refusal = checkOwner() ?? await this.backgroundWorktreeOccupancyBlocker(current, path) ?? checkOwner();
          if (refusal) blocked = refusal;
          return refusal;
        };
        const disposableIgnored: TeardownExtensions["disposableIgnored"] = (path) => {
          const inventory = ignoredByPath.get(path);
          if (!inventory) return undefined;
          return {
            guard: () => guardReturn(path, inventory),
            preserve: async () => {
              const refusal = await preserveDisposableIgnored(path, inventory.roots, () => checkOwner() ??
                (worktreeCleanupReportOnly() ? "worktree cleanup is report-only" : null),
              { recheck: (deleted) => guardReturn(path, inventory, deleted) });
              if (refusal) {
                blocked = refusal;
                throw new Error(refusal);
              }
            },
          };
        };

        // Past the last guard, and only now. `autoCompleted` is a one-way in-memory drop that
        // makes an inferred completion irreversible, and doing it above would mean an attempt
        // that correctly aborted had still quietly changed the task's lifecycle on its way out.
        this.autoCompleted.delete(taskId);
        try {
          // `background`, unlike every manual path's `foreground`. The native allocator uses
          // that to let an operator's dispatch acquire ahead of maintenance, which is the
          // ordering that keeps a large stale fleet from standing in front of live work.
          const teardown = this.startupDeps.teardown ?? this.teardownWorktree;
          await this.holdingArchives(heldArchives, () => teardown(current, this.legacyWorktrees, "background", this.worktrees, request.claimIsCurrent ? (path) => guardReturn(path) : undefined,
            request.claimIsCurrent
              ? {
                ...this.retentionTeardownExtensions(current, (path) => checkoutActivity?.get(path), (reason) => { blocked ??= reason; }),
                retainedUnder, disposableIgnored, beforeLeaseCleanup,
                // Read per attempt, so turning the preview off returns retention to plain removal.
                ...(this.checkoutHolding?.enabled() ? { holdCheckout: this.checkoutHolding.hold } : {}),
              }
              : {}), (reason) => { blocked ??= reason; });
        } catch (error) {
          const partial = getDurableTask(taskId);
          if (!stillOwns(partial)) {
            return { kind: "ownership-changed", detail: "task checkout ownership changed during provider return" };
          }
          // Every durable resource fact this attempt did not actually release SURVIVES,
          // terminal identity included. A teardown that handed back the last checkout and then
          // failed on the home leaves that home genuinely still there, so clearing the field
          // would delete the only record of a live resource; the ledger row stays retryable
          // instead, and finishes the release on a later attempt.
          this.registry.upsertTask({
            ...partial,
            ...releasedTaskResources(partial, reclaimedFrom(error)),
            updatedAt: Date.now(),
          });
          // Deliberately NOT written onto `task.error`. That field is this task's own record
          // of why the work failed, and a maintenance failure overwriting it would destroy the
          // only account of the run. The bounded explanation rides `automaticCleanup` instead.
          return { kind: "failed", detail: blocked ?? `could not release this task's resources (${readFailureClass(error)})` };
        }
        const after = getDurableTask(taskId);
        if (!stillOwns(after)) {
          return { kind: "ownership-changed", detail: "task checkout ownership changed during provider return" };
        }
        this.registry.upsertTask({
          ...after,
          ...releasedTaskResources(after, null),
          homeName: null,
          homeBackend: null,
          terminalResourceId: null,
          sessionId: null,
          updatedAt: Date.now(),
        });
        return { kind: "reclaimed" };
      },
    );
  }

  /**
   * Run one retention cleanup through the shared repository-serialized queue.
   *
   * Retention enters here rather than calling `reclaimForRetention` directly so that automatic
   * cleanup and startup reconciliation contend for a repository through ONE mechanism. The
   * refusal when the queue already holds this task is not an error: the ledger claim stays
   * exactly as it was and the next pass tries again.
   */
  async enqueueRetentionCleanup(
    request: AutomaticReclaimRequest,
  ): Promise<AutomaticReclaimOutcome | { kind: "not-queued" }> {
    const task = this.registry.getTask(request.taskId) ?? getDurableTask(request.taskId);
    if (!task) return { kind: "not-queued" };
    type Settled = AutomaticReclaimOutcome | { kind: "not-queued" };
    let resolve!: (outcome: Settled) => void;
    const settled = new Promise<Settled>((r) => {
      resolve = r;
    });
    const accepted = this.cleanupQueue.enqueue({
      key: `task:${request.taskId}`,
      repoKeys: taskCleanupRepoKeys(task),
      run: async () => {
        // Queue position is never authorization. A job can wait minutes behind a busy
        // repository, and `reclaimForRetention` re-reads and re-probes everything from
        // scratch - this call site proves nothing on its own.
        if (request.abandoned?.()) {
          resolve({ kind: "not-queued" });
          return;
        }
        // Always resolves, including on a throw from deep inside teardown. The caller awaits
        // this to move durable ledger state, so a promise that never settles would strand the
        // claim on the row and stall the whole observation pass behind it.
        try {
          resolve(await this.reclaimForRetention(request));
        } catch (error) {
          resolve({ kind: "failed", detail: `cleanup failed unexpectedly (${readFailureClass(error)})` });
        }
      },
    });
    if (!accepted) return { kind: "not-queued" };
    return settled;
  }

  /**
   * Run one managed end obligation's guarded return through the same repository-serialized
   * queue as task cleanup. Its repository keys come from the obligation's persisted repository,
   * canonicalized the same way, so a return and a task cleanup on one repository never overlap.
   * Returns false when this obligation is already queued or running.
   */
  enqueueManagedReturn(key: `episode:${string}`, repoRoots: readonly string[], run: () => Promise<void>): boolean {
    return this.cleanupQueue.enqueue({ key, repoKeys: [...new Set(repoRoots.map(canonicalWorktreePath))], run });
  }

  /** Queued plus in-flight background cleanups, so retention can bound how many it adds. */
  get pendingCleanupJobs(): number {
    return this.cleanupQueue.size;
  }

  /** Drain producers first: an empty queue alone says nothing about a pending closure/archive. */
  async settleWorktreeReturns(): Promise<void> {
    await Promise.allSettled(this.completing.values());
    await this.legacyClosureSweep;
    await Promise.all(this.managedShutdowns.values());
    await this.cleanupQueue.settled();
  }

  /**
   * Free a terminal task's leftover worktree + agent (the explicit, confirmed
   * "reclaim" action) while KEEPING its status and outcome - unlike cancel, which
   * aborts an active task.
   */
  async reclaim(id: string): Promise<Ok> {
    // The Registry bounds its finished-task history. A retention-blocked terminal task
    // that aged out of the in-memory list can still be reclaimed through SQLite.
    const t = this.registry.getTask(id) ?? getDurableTask(id);
    if (!t) return { ok: false, error: "no such task" };
    const hibernated = hibernatedTaskOwningAny({ taskId: t.id, paths: taskOwnedCheckoutPaths(t) });
    if (hibernated) return { ok: false, error: hibernatedWorktreeRefusal(hibernated) };
    // Reserved for the same reason the automatic path is, and against the same set of
    // callers - including that automatic path. Two teardowns of one tree is a double
    // `git worktree remove` and a lease handed back twice; an operator who clicks while a
    // background cleanup is mid-flight is told so rather than made to wait behind it.
    return this.withCleanupReservation<Ok>(
      id,
      { ok: false, error: "this task's resources are already being cleaned up" },
      () => this.reclaimReserved(id, t),
      t,
    );
  }

  /** `reclaim`'s body, once the reservation is held. */
  private async reclaimReserved(id: string, t: Task): Promise<Ok> {
    try {
      await this.quiesceLaunchedAgentBeforeCapture(t);
    } catch (error) {
      return {
        ok: false,
        error: `could not stop task agent: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    // A normally completed scout already has its verified bundle, so this is a cheap replay.
    // A scout that was never archived - one whose agent went away, or that failed - gets its
    // last chance here, because after this line its report is gone.
    const archived = await this.settleArchivesBeforeTeardown(id);
    if (!archived.ok) return archived;
    this.autoCompleted.delete(id);
    const current = this.registry.getTask(id) ?? getDurableTask(id) ?? t;
    const hibernatedNow = hibernatedTaskOwningAny({ taskId: current.id, paths: taskOwnedCheckoutPaths(current) });
    if (hibernatedNow) return { ok: false, error: hibernatedWorktreeRefusal(hibernatedNow) };
    try {
      await this.teardownWorktree(current);
    } catch (error) {
      // A partial reclaim still releases what came back. The refusal stands - the operator
      // is told the reclaim failed, and the trees still standing keep their record so a
      // retry can reach them - but a tree already back in its pool stops being pinned.
      const partial = this.registry.getTask(id) ?? getDurableTask(id) ?? t;
      this.registry.upsertTask({
        ...partial,
        ...releasedTaskResources(partial, reclaimedFrom(error)),
        updatedAt: Date.now(),
      });
      return {
        ok: false,
        error: `could not reclaim task resources: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const cur = this.registry.getTask(id) ?? getDurableTask(id) ?? t;
    this.registry.upsertTask({
      ...cur,
      ...releasedTaskResources(cur, null),
      homeName: null,
      homeBackend: null,
      terminalResourceId: null,
      sessionId: null,
      updatedAt: Date.now(),
    });
    return { ok: true };
  }

  async remove(
    id: string,
    opts?: { allowInFlightSourceClose?: boolean; beforeCommit?: () => void },
  ): Promise<Ok> {
    if (!opts?.allowInFlightSourceClose && isTaskSourceCloseInFlight(id)) {
      return { ok: false, error: "a source close for this task is currently in progress - wait for it to finish" };
    }
    // The Registry bounds its finished-task history. A record can still be deleted
    // after it ages out, through the same reservation and archive checks as live tasks.
    const t = this.registry.getTask(id) ?? getDurableTask(id);
    if (!t) return { ok: false, error: "no such task" };
    return this.withCleanupReservation<Ok>(
      id,
      { ok: false, error: "this task's resources are being cleaned up - try again in a moment" },
      () => this.removeReserved(id, t, opts),
      t,
    );
  }

  /** `remove`'s body, once the cleanup reservation is held. */
  private async removeReserved(
    id: string,
    t: Task,
    opts?: { allowInFlightSourceClose?: boolean; beforeCommit?: () => void },
  ): Promise<Ok> {
    if (!opts?.allowInFlightSourceClose && isTaskSourceCloseInFlight(id)) {
      return { ok: false, error: "a source close for this task is currently in progress - wait for it to finish" };
    }
    if (isActiveTask(t.status)) {
      return { ok: false, error: "cancel the task before removing it" };
    }
    try {
      await this.quiesceLaunchedAgentBeforeCapture(t);
    } catch (error) {
      return {
        ok: false,
        error: `could not stop task agent: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    // Removing the task must not remove its evidence: an archive is deliberately independent
    // of the task that produced it, so the bundle is published first and then outlives the row
    // entirely. This is also the only place a `remove` could silently discard a report.
    const archived = await this.settleArchivesBeforeTeardown(id);
    if (!archived.ok) return archived;
    this.autoCompleted.delete(id);
    // A terminal task may still hold a tree (e.g. a failed-but-alive dispatch);
    // reclaim it so removing the record never leaks a worktree/lease. `taskHasWorktrees`
    // rather than the primary path, for the reason `reschedule` says above: an attached-only
    // survivor of a partial teardown is a real checkout, and removing the row without it
    // leaks the tree and its lease with no record left that could ever reclaim them.
    if (taskHasWorktrees(t) || t.homeName) {
      try {
        const teardownTarget = this.registry.getTask(id) ?? getDurableTask(id) ?? t;
        await this.teardownWorktree(
          teardownTarget,
          undefined,
          undefined,
          undefined,
          undefined,
          teardownTarget.status === "hibernated" ? { allowHibernatedTaskId: teardownTarget.id } : undefined,
        );
      } catch (error) {
        // The row survives a failed remove, so the same partial-release rule applies to it.
        const partial = this.registry.getTask(id) ?? t;
        this.registry.upsertTask({
          ...partial,
          ...releasedTaskResources(partial, reclaimedFrom(error)),
          updatedAt: Date.now(),
        });
        return {
          ok: false,
          error: `could not reclaim task resources: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
    // Re-check after all async teardown awaits so a source close that entered inFlight
    // cannot race with the final row deletion commit.
    if (!opts?.allowInFlightSourceClose && isTaskSourceCloseInFlight(id)) {
      return { ok: false, error: "a source close for this task is currently in progress - wait for it to finish" };
    }
    try {
      this.registry.removeTask(id, opts?.beforeCommit ? { beforeCommit: opts.beforeCommit } : undefined);
    } catch (error) {
      return {
        ok: false,
        error: `could not delete the task: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    return { ok: true };
  }

  /** Use only this failed attempt's durable proof. The restart policy retains every checkout,
   * so changing the launch outcome neither tears down resources nor resets the retention clock. */
  private async restorePendingTerminal(taskId: string, pending: PendingTerminalLaunch): Promise<void> {
    const ownsFailure = () => {
      return !this.stopping && pendingTerminalLaunch(this.registry.getTask(taskId))?.receipt === pending.receipt
        && !transferForTask(taskId);
    };
    const inactive = await restoredTerminalInactive(pending, ownsFailure);
    if (inactive && ownsFailure()) {
      const current = this.registry.getTask(taskId)!;
      this.registry.upsertTask({
        ...current, updatedAt: Date.now(),
        error: current.error?.endsWith(UNKNOWN_TERMINAL_GUIDANCE) ? current.error.slice(0, -UNKNOWN_TERMINAL_GUIDANCE.length) : current.error,
        launchFailure: { ...current.launchFailure!, sessionKept: false, terminalInactive: true, pendingTerminal: undefined },
      });
    }
    if (pendingTerminalLaunch(this.registry.getTask(taskId))?.receipt !== pending.receipt) discardTerminalReceipt(pending.receipt);
  }

  /**
   * Reconcile a resource-holding task after a restart. If its agent's terminal home
   * survived, keep it (a `running`/`failed` task re-binds to its rediscovered
   * session; a `dispatching` one can't confirm its prompt landed, so it fails
   * honestly but keeps the live agent to Focus/Cancel). If the home is gone, the
   * agent died with the daemon - reclaim its worktree so nothing leaks invisibly.
   *
   * `homeAlive` has three answers and only ONE of them may reclaim. `null` - no installed
   * backend could hold a named home, so the recorded name proves nothing either way - is
   * grouped with "survived", because this is the most destructive branch in the product:
   * the reclaim path runs `git worktree remove --force` and hands a pooled lease back. A
   * wrong "gone" deletes work an agent is still doing; a wrong "survived" leaves a tree the
   * operator frees with one Reclaim.
   *
   * A MISSING home name defaults to `null` here, not `false`, and that is a deliberate
   * departure from the live dispatch path. On the first start after the `tmux_session` ->
   * `home_name` migration, a name that failed to carry across would read as absent - and an
   * absent name reclaiming by omission (`? probe : false`) is exactly how a rename destroys
   * a live agent's worktree. This is a restart, where an absent name cannot be told apart
   * from an unmigrated one, so it fails safe: keep the tree, surface the task. (The
   * dispatcher's own catch keeps `: false` - there the absence is this process's own
   * knowledge that no home was ever spawned, not a value that might have been lost.)
   */
  private async reconcileOnStartup(t: Task): Promise<void> {
    if (transferForTask(t.id) || episodeForTask(t)) return;
    // A repo-less resident can have a durable SDK row before dispatch binds its task,
    // with no worktree milestone. The row is stronger evidence than empty resource fields.
    const embedded = this.supervisor?.taskLiveness(t.id) ?? null;
    if (dispatchHasNoProvisionedResources(t) && embedded !== true) {
      const current = this.registry.getTask(t.id);
      if (!current || !dispatchHasNoProvisionedResources(current)) return;
      this.registry.upsertTask({
        ...current,
        status: taskAllowsBacklog(current) ? "backlog" : "failed",
        error: taskAllowsBacklog(current)
          ? INTERRUPTED_BEFORE_PROVISION_ERROR
          : taskKindCreator(current.kind) === "resident-launch"
            ? INTERRUPTED_RESIDENT_BEFORE_PROVISION_ERROR
            : INTERRUPTED_CHAT_BEFORE_PROVISION_ERROR,
        // A dispatch the restart interrupted before anything was provisioned never started:
        // drawn where its placeholder was, or on its Backlog card when it went back there.
        launchFailure: this.launchFailureFor(current),
        dispatchedAt: null,
        updatedAt: Date.now(),
      });
      return;
    }
    // The embedded arm answers first, and it answers `true` or `false` - never the `null`
    // that means "nobody could tell us". `homeAlive`'s uncertainty is about terminal
    // backends, a question an embedded session never poses: the supervisor either holds
    // this task's handle or has a durable row saying what became of it. Asking it before
    // `homeName` also closes the trap that shape would otherwise set - an embedded task has
    // no home name at all, so the terminal reading would be a confident "gone".
    //
    // Note this runs BEFORE `restore()` has relaunched anything, which is why the
    // supervisor answers from the row: a row that says it was alive is a session this
    // daemon is about to pick back up, and reading the empty handle map would reclaim its
    // worktree out from under it.
    if (providerOwnsTaskCompletion(t.kind) && t.homeName === null && t.pipelineRun !== null) {
      const session = this.supervisor?.liveSessionForTask(t.id) ?? null;
      if (embedded === true && session) {
        this.registry.upsertTask({
          ...t,
          status: "running",
          sessionId: session,
          error: null,
          updatedAt: Date.now(),
        });
        return;
      }
      const run = this.projectedPipelineRun(t);
      if (run) {
        if (run.group === "processed") this.settlePipelineTask(run);
        else {
          this.registry.upsertTask({
            ...t,
            status: "running",
            sessionId: null,
            error: null,
            updatedAt: Date.now(),
          });
        }
        return;
      }
      if (embedded === false || t.status === "dispatching") {
        this.pipelineHostWentAway(t);
        return;
      }
    }
    const alive = embedded ?? (
      t.homeName ? await homeAlive(t.homeName, configuredTerminalDeps, t.homeBackend ?? null, t.terminalResourceId) : null
    );
    if (alive !== false) {
      if (t.status === "dispatching") {
        // An embedded dispatch that was interrupted mid-flight is COMPLETED, not failed,
        // and the difference is that its agent is real. `supervisor.start()` persists the
        // row and registers the card before `dispatchEmbedded` records `running` and the
        // session id, so a daemon that died between the two left a task whose conversation
        // exists and whose driver `restore()` is about to resume. Failing it there would
        // leave that agent working under a failed row nothing can settle - and the
        // dispatch's own reason for failing here does not apply: the intent is turn ONE of
        // the conversation, delivered by the launch itself, so there is no pasted prompt
        // whose landing a restart cannot confirm.
        const session = this.supervisor?.liveSessionForTask(t.id) ?? null;
        if (embedded === true && session) {
          this.registry.upsertTask({
            ...t,
            status: "running",
            sessionId: session,
            error: null,
            updatedAt: Date.now(),
          });
          // Its work episode binds when the resumed driver reports `bound`, exactly as it
          // would have on the original dispatch - the task now records the session id that
          // `applyDriverBinding` looks up.
          return;
        }
        this.registry.upsertTask({
          ...t,
          status: "failed",
          // Its home survived the restart (or its session is being resumed): kept, like the
          // dispatcher's own kept branch, so it is opened or cancelled rather than retried.
          launchFailure: this.launchFailureFor(t, true),
          error:
            embedded === true
              ? "dispatch interrupted by a restart - its session is being resumed; Cancel it if you don't want it"
              : "dispatch interrupted by a restart - Focus or Cancel it",
          updatedAt: Date.now(),
        });
      }
      return; // resource-holding tasks stay loaded; live sessions re-bind by cwd
    }
    // Everything past the terminal probe is destructive: it settles the row, publishes
    // archives, and can stop the home and tear worktrees down. So it runs under the same
    // in-process reservation every operator path takes - without it, a restart could be
    // stopping this home while an operator's Remove, Cancel or Clean up stops it too, and
    // hand the same lease back twice.
    //
    // Deliberately NOT held across the probe above. `homeAlive` reaches a terminal backend
    // and can take seconds; refusing an operator for that whole window would be a worse
    // bargain than the race it closes. The re-read and the ownership comparison that open
    // the section below happen INSIDE the reservation, so an operator who won the race is
    // observed rather than raced with.
    await this.withCleanupReservation(t.id, undefined, () => this.reconcileAfterProbe(t));
  }

  /** The destructive tail of `reconcileOnStartup`, run under the cleanup reservation. */
  private async reconcileAfterProbe(t: Task): Promise<void> {
    // A completion authority may have moved the row while the terminal probe awaited. The
    // pipeline projection is one such authority during boot restore. Re-read before cleanup
    // so its `done` result is preserved instead of being overwritten from the startup
    // snapshot as a failed task.
    const currentAfterProbe = this.registry.getTask(t.id);
    if (!currentAfterProbe || episodeForTask(currentAfterProbe)) return;
    if (
      currentAfterProbe.dispatchedAt !== t.dispatchedAt ||
      currentAfterProbe.worktreePath !== t.worktreePath ||
      currentAfterProbe.homeName !== t.homeName ||
      currentAfterProbe.terminalResourceId !== t.terminalResourceId ||
      currentAfterProbe.sessionId !== t.sessionId ||
      JSON.stringify(currentAfterProbe.extraRepos) !== JSON.stringify(t.extraRepos)
    ) {
      // Reschedule or re-dispatch replaced the launch while this probe was in flight. Its
      // resources belong to a different attempt and this startup job has no claim on them.
      return;
    }
    t = currentAfterProbe;
    // Startup must preserve the same durable publication obligation as live eviction.
    if (localPlanRecoveryPending(this.registry, t, this.localPlanStore ? this.localPlanStore({ taskId: t.id }) : undefined)) return;
    const settledStatus = t.status === "done" || t.status === "cancelled" ? t.status : "failed";
    const settledError =
      t.status === "done" || t.status === "cancelled"
        ? t.error
        : t.status === "dispatching"
          ? "dispatch interrupted by a restart - re-dispatch"
          : "the agent's session did not survive a restart";
    // A dispatch the restart interrupted never reached its session: a launch failure, drawn
    // where its placeholder was. A session that ran and died with the daemon is not one.
    const interrupted = t.status === "dispatching" ? { launchFailure: this.launchFailureFor(t) } : {};

    if (taskHasWorktrees(t)) {
      // The agent died WITH the daemon, and this used to be where its checkout was removed on
      // the spot. It no longer is, and that is the point of the approved policy: a tree with
      // staged work, a local commit, or an afternoon of untracked notes in it is not less
      // valuable because the machine rebooted, and a restart is not evidence that anybody is
      // finished with it. So the task is SETTLED - honest status, honest reason, dead session
      // binding cleared - and every worktree, provider and lease fact it holds is preserved
      // for the same 30-day clock a task that ended while the daemon was up gets. The operator
      // keeps the ordinary Clean up affordance throughout, and retention reclaims it later.
      //
      // Nothing is archived here either. A scout's report stays in its tree and is published by
      // the shared reclaim core immediately before the teardown that would actually destroy it,
      // which is both later and better: a restart is no longer a deadline for capture.
      //
      // The settlement and the retention ledger's adoption of it go in one transaction because
      // the session binding is part of the resource generation. Written separately, a crash
      // between them - or simply the ordinary next observation - would read the settled task as
      // a brand new set of resources and hand a checkout 29 days into its window a fresh 30.
      const expectedStatus = t.status;
      const expectedGeneration = taskResourceGeneration(t);
      const now = Date.now();
      const settled: Task = {
        ...t,
        ...interrupted,
        status: settledStatus,
        error: settledError,
        // The one resource fact restart is entitled to clear, and only because the existing
        // reconciliation contract has just PROVEN this session gone. Everything else -
        // worktree paths, providers, leases, the terminal home and its resource id - is
        // retained so the shared reclaim core can resolve it safely whenever cleanup runs.
        sessionId: null,
        updatedAt: now,
      };
      const result = settleTaskWithRetentionAdoption({
        settled,
        expectedStatus,
        expectedGeneration,
        now,
      });
      // A refusal means the task moved under this job between the re-read above and the
      // transaction. Nothing was written at all - not half a task update, not a stranded
      // ledger row - and the next pass or the next event reconciles whatever it became.
      if (result.committed) this.registry.publishPersistedTask(result.task ?? settled, result.displaced);
      return;
    }

    // No checkout at all, only a dead terminal home. There is nothing here for a Git-visible
    // activity clock to observe and nothing of a person's work to protect, so this keeps the
    // behavior it always had: stop the home, clear its identity, and settle. Retention is a
    // worktree policy, and holding a ledger row open for a shell would be inventing one.
    const archived = await this.settleArchivesBeforeTeardown(t.id);
    // Each write below is built from `t`, read before these awaits, so each takes the annotation
    // the task holds when it is written: an edit that landed meanwhile is not undone.
    if (!archived.ok) {
      this.registry.upsertTask({
        ...withCurrentAnnotation(t, this.registry.getTask(t.id)),
        ...interrupted,
        status: settledStatus,
        error: t.status === "done" || t.status === "cancelled" ? t.error : archived.error ?? null,
        sessionId: null,
        updatedAt: Date.now(),
      });
      return;
    }
    try {
      const teardown = this.startupDeps.teardown ?? this.teardownWorktree;
      await teardown(t, this.legacyWorktrees, "background");
    } catch (error) {
      const now = Date.now();
      this.registry.upsertTask({
        ...withCurrentAnnotation(t, this.registry.getTask(t.id)),
        // Whatever came back is released even though the teardown failed overall; the rest
        // keeps its record so it stays reclaimable. See `releasedTaskResources`.
        ...releasedTaskResources(t, reclaimedFrom(error)),
        ...interrupted,
        status: settledStatus,
        error:
          t.status === "done" || t.status === "cancelled"
            ? t.error
            : `could not reclaim task resources: ${error instanceof Error ? error.message : String(error)}`,
        sessionId: null,
        updatedAt: now,
      });
      return;
    }
    this.registry.upsertTask({
      ...withCurrentAnnotation(t, this.registry.getTask(t.id)),
      ...interrupted,
      status: settledStatus,
      error: settledError,
      ...releasedTaskResources(t, null),
      homeName: null,
      homeBackend: null,
      terminalResourceId: null,
      sessionId: null,
      updatedAt: Date.now(),
    });
  }
}

/** How long a handover waits for its checkout's HEAD before shaping with an unknown baseline. */
const HANDOVER_BASELINE_TIMEOUT_MS = 2000;

/**
 * The checkout's commit and branch (null when detached), read together; both unknown once `ms`
 * pass first or either read fails. The timer never outlives the race.
 */
async function boundedCheckoutState(dir: string, ms: number): Promise<{ baseSha: string | null; branch: string | null }> {
  const unknown = { baseSha: null, branch: null };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      // A branch that could not be read makes the whole state unknown, as an unreadable commit does,
      // so it takes the original-prompt fallback rather than passing for "detached" on both reads.
      Promise.all([headCommit(dir), headBranch(dir)])
        .then(([baseSha, branch]) => (baseSha === null || branch === undefined ? unknown : { baseSha, branch }))
        .catch(() => unknown),
      new Promise<typeof unknown>((resolve) => { timer = setTimeout(() => resolve(unknown), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
