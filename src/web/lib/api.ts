import type { CloseHibernatedTask } from "@shared/hibernation.ts";
import type { SkillsConfigPatch } from "@shared/skills-config.ts";
import type {
  WorkStreamBacklogCompletionChoice,
  WorkStreamColor,
  WorkStreamCompleteResult,
  WorkStreamDeleteResult,
  WorkStreamDetail,
  WorkStreamPage,
  WorkStreamStatus,
  WorkStreamSummary,
  WorkStreamTaskHistoryPage,
} from "@shared/work-stream.ts";
import { newRequestId } from "./request-id.ts";
import { SystemNotificationRetryResponseSchema, type SystemNotificationFixResponse } from "@shared/system-notifications.ts";
import { ForceChoices, CleanupCasePageSchema, CleanupHistory, CleanupReceipt, CleanupReview, type CleanupRetryControl, type CleanupPreviewRequest } from "@shared/worktree-automatic-cleanup.ts";
import {
  RepoSetupChoiceAnswerSchema,
  RepoSetupNeverListSchema,
  RepoSetupRefusalSchema,
  RepoSetupViewSchema,
  repoSetupReceipt,
  type RepoSetupChoice,
  type RepoSetupChoiceAnswer,
  type RepoSetupNeverList,
  type RepoSetupRefusal,
  type RepoSetupView,
} from "@shared/repo-setup.ts";
import type { PullRequestWritingSettings } from "@shared/pull-request-writing.ts";
import type { PullRequestWritingUpdate } from "@shared/pull-request-writing-source.ts";
import { managedEndDisposition, type ManagedEpisodeView } from "@shared/types.ts";
import type { SessionlessFailedTaskCursor, SessionlessFailedTaskPage } from "@shared/sessionless-failed-tasks.ts";
import { markReportRead, type ReportItem } from "@shared/reports.ts";
import type { IntentChangesRead, IntentNoticeStatus, IntentStopAsking, SessionIntentChange, SessionIntentRead } from "@shared/intent.ts";
import type { SpeakerSummary } from "@shared/voice-announcements.ts";
import type { InboxMessageKind } from "@shared/inbox.ts";
import type { WorkflowUnstartedExpected } from "@shared/workflow-unstarted.ts";
import { freshReviewParameters } from "@shared/workflow-recovery-moves.ts";
import type { TaskPlanInputChange } from "@shared/managed-plans.ts";
import type { FeatureFlagIntent, FeatureFlagsConfig } from "@shared/feature-flags.ts";
import type { WhatsNewAcknowledgment, WhatsNewBulkAcknowledgment } from "@shared/whats-new.ts";
import type {
  GitHubRepositoriesView,
  RepoCloneConfigView,
  RepoCloneErrorCode,
  RepoCloneJob,
  RepoCloneResolution,
  RepoCloneStart,
  RepoCloneStarted,
  RepoClonesView,
} from "@shared/repo-clone.ts";
import type {
  TrustGrantChanges,
  TrustGrantChangesResult,
  TrustedFolderWriteResult,
  TrustedFoldersOfferView,
  TrustedFoldersView,
  TrustedRepositoryOffer,
  TrustedRepositoryWriteResult,
} from "@shared/trusted-folders.ts";
import { BACKGROUND_SERVICE_ROUTES, type BackgroundServiceRead } from "@shared/background-service.ts";
import { HEADLESS_KEYBINDINGS_ROUTE, type HeadlessKeybindingsView, type HeadlessKeybindingWrite } from "@shared/headless-shortcut-settings.ts";
import { HEADLESS_SETUP_ROUTES, type HeadlessSetupRead, type HeadlessSetupLine, type SetupStepId } from "@shared/headless-setup.ts";
import type { HeardEntry, VoiceCard } from "@shared/voice-routing.ts";
import type { HeardLogPage, HeardLogStatus } from "@shared/voice-heard-log.ts";
import type { CallHoldList } from "@shared/voice-call-holds.ts";
import { VOICE_PRACTICE_TOUR_ID, type VoicePracticeAgent, type VoicePracticeLeftover, type VoicePracticePreferences } from "@shared/voice-practice.ts";
import { VOICE_DASHBOARD_CONFIRM_MS } from "@shared/voice-answers.ts";
import { VOICE_FORM_CLAIM_HEADER, VOICE_FORM_OPERATION_HEADER, type DispatchOperation } from "@shared/voice-form-targets.ts";
import type { VoiceConfig, VoiceConfigPatch, VoiceIndicatorId, VoiceInputDevice, VoiceModelState, VoicePlaybackWaitResponse, VoiceProviderIntent, VoiceRevision, VoiceState } from "@shared/voice.ts";
import type { VoiceDecisionKeyReport, VoiceKeyProvider } from "@shared/voice-decide.ts";
import {
  SHAPING_WRITE_ORDER_HEADER,
  type ShaperSignInReply,
  type ShaperSignOutReply,
  type ShapingConfigView,
  type ShapingIntent,
  type ShapingReply,
  type ShapingRun,
  type ShapingTestRequest,
  type TaskShaping,
  type TaskSkillPrompt,
} from "@shared/shaping.ts";
import type { PluginRefusalCode } from "@shared/plugin-api/v1/operations.ts";
import type {
  ApproveUiPlugin, RunUiPluginOperation, SetUiPluginScreens, UiPluginActivityReply, UiPluginFolderReply, UiPluginView, UiPluginsReply,
} from "@shared/ui-plugins.ts";
import { readShapingRun } from "./shaping-settings.ts";
import type { TaskPlanDependencyRequirements } from "@shared/managed-plans.ts";
import type { SessionPauseMode } from "@shared/pause.ts";
import type { SessionTransferPage, SessionTransferSummary } from "@shared/session-transfer.ts";
import { actionFetch } from "./experience.ts";
import type { DatabaseBackupsSaveRequest } from "@shared/database-backups.ts";
import type { IdleCachePlan, StorageView } from "@shared/storage-health.ts";
import type { StorageLimitsConfigPatch } from "@shared/storage-limits.ts";
import type { CostDashboardConfigPatch } from "@shared/cost-dashboard.ts";
import type { ReviewSnoozeDelayId, ReviewSnoozeMeanwhile } from "@shared/review-snooze.ts";
import type {
  AgentType,
  AssignResetConfirm,
  BacklogPlan,
  FileCommentReview,
  FileCommentThread,
  ForemanEpisode,
  ForemanEpisodeSummary,
  ForemanStatus,
  InspectorInspection,
  InspectorStatus,
  KeepAwakeStatus,
  LlmStatus,
  MessageSendDisposition,
  PendingTurn,
  PermissionMode,
  PlanDecisionAnswer,
  ResetPreview,
  ReviewItem,
  SessionDiff,
  SessionGoal,
  SessionFileDocument,
  SessionFileEntry,
  SessionFileSaveResult,
  SessionQueue,
  SessionRuntime,
  SkillsView,
  Task,
  TaskKind,
  TaskPriority,
  TranscriptMessage,
} from "@shared/types.ts";
import type { HumanSettableThreadStatus } from "@shared/file-comments.ts";
import {
  SettingsBackupsListResponseSchema,
  SettingsRestorePreviewResultSchema,
  SettingsRestoreResultSchema,
  type SettingsBackupsListResponse,
  type SettingsRestorePreviewResult,
  type SettingsRestoreRequest,
  type SettingsRestoreResult,
} from "@shared/settings-backups.ts";
import type {
  AwayConfig,
  AwayConfigPatch,
  CreateFileCommentBody,
  HtmlBlockAnchorBody,
  HtmlBlockPathStep,
  HtmlBlockTargetBody,
  ForemanConfig,
  ForemanConfigPatch,
  FormOutcome,
  CostConfigPatch,
  CostTelemetryStatus,
  HarnessesConfig,
  HarnessesConfigPatch,
  HarnessAdvisorEnvironments,
  HarnessModelCatalogs,
  TerminalsConfig,
  TerminalsConfigPatch,
  InspectorConfig,
  InspectorConfigPatch,
  LlmConfig,
  LlmConfigPatch,
  ResolveEpisode,
  ResolveFindingsResult,
  RetroResponse,
  ShippingConfig,
  ShippingConfigPatch,
  SetNote,
  UiConfig,
  NamePromptAnswer,
  UiConfigPatch,
  UiConfigView,
  PipelinesConfigPatch,
  PipelineInstallerLaunchBody,
  PipelineAdoptSuccessor,
  PipelineRetry,
  SetupInstallerLaunchBody,
  SetupServiceStartBody,
  TaskSourcesConfigPatch,
  DeleteTaskWithSourceClose,
  ReorderTask,
  UpdateTask,
  BulkUpdateTasksInput,
  TaskDependencyInput,
  EnsembleActionBody,
  StandingInstructionsUpdate,
  StandingInstructionsView,
  WorktreesConfig,
  WorktreesConfigPatch,
  AttentionDismissal,
  AttentionDismissalWrite,
  AttentionSnooze,
  SnoozeAttentionItem,
  InspectorFindingsResponse,
  ReportGuidanceView,
  IntentEdit,
} from "@shared/protocol.ts";
import {
  HarnessModelCatalogsSchema,
  ReportGuidanceViewSchema,
  InspectorFindingsResponseSchema,
  RESOLVE_REPO_NOT_A_REPOSITORY,
  StandingInstructionsConflictSchema,
  StandingInstructionsViewSchema,
} from "@shared/protocol.ts";
import type { StandingInstructionsDelivery } from "@shared/standing-instructions.ts";
import type {
  WorktreeActionPreview,
  WorktreeActionRequest,
  WorktreeActionSubmitResult,
  WorktreeInventory,
  WorktreeLeftoversView,
  WorktreeRiskKey,
} from "@shared/worktrees.ts";
import type {
  EnsembleCreateInput,
  EnsembleDecision,
  EnsembleRun,
  EnsembleSummary,
} from "@shared/ensemble.ts";
import {
  TelemetryConfigSchema,
  type TelemetryConfigPatch,
  type TelemetryHealth,
  type TelemetryOperationRequest,
  type TelemetryOperationResult,
  type TelemetryProbeResult,
  type TelemetryStatus,
} from "@shared/telemetry.ts";
import type {
  TelemetryIngressRecord,
  TelemetryIngressResult,
} from "@shared/telemetry-ingress.ts";
import type { AppOperation } from "./operation-context.ts";
import type { TourId } from "../tour/contracts.ts";
import type {
  EnsembleArtifactPatch,
  EnsemblePreviewResult,
  EnsembleRunDetailResponse,
  EnsembleSubmitAck,
} from "../ensembles/types.ts";
import type { EnvironmentChecksView } from "@shared/environment-checks.ts";
import type { SetupChecksSnapshot, SetupRowId, SetupServicePrerequisite } from "@shared/setup-catalog.ts";
import type { OpenFileResult, OpenTargetId, OpenTargetView } from "@shared/open-targets.ts";
import type { TerminalBackendId, TerminalTargetView } from "@shared/terminal.ts";
import type {
  MissionSchedule,
  ScheduleCompletionPolicy,
  ScheduleHistoryPage,
  ScheduleMissedPolicy,
  ScheduleOccurrence,
  ScheduleOverlapPolicy,
  SchedulePreviewResult,
  ScheduleTemplate,
  ScheduleValidationField,
} from "@shared/schedules.ts";
import type {
  SweepReport,
  TaskSourceCloseInspection,
  TaskSourceCloseRecovery,
  TaskSourceRef,
  TaskSourcesView,
} from "@shared/task-source.ts";
import type { SourceSyncResolution, SourceSyncResolutionTarget } from "@shared/task-source-sync.ts";
import type {
  PipelineActionRequest,
  PipelineActionResult,
  PipelineConsoleRequest,
  PipelineConsoleResult,
  PipelineInstallerCandidatesResult,
  PipelineInstallerLaunchResult,
  PipelineProviderId,
  PipelineRepoRegistrationResponse,
  PipelineReposView,
  PipelineRunDetail,
  PipelineLaunchRuntime,
  PipelinesView,
} from "@shared/pipeline.ts";
import type { Attachment } from "@shared/attachments.ts";
import type {
  ProductIssuePreflight,
  ProductIssueConfirmResponse,
  ProductIssuePreviewResponse,
  ProductIssueRequest,
  ProductIssueSubmitResult,
} from "@shared/product-issues.ts";
import type {
  ArchiveDetail,
  ArchivePage,
  ArchiveSearchQuery,
} from "@shared/archives.ts";
import type { AwayBufferSummary, AwayDigest } from "@shared/away-buffer.ts";
import type { Stall } from "@shared/stall.ts";
import type {
  PersonaDefaultsView,
  WorkflowConfig,
  WorkflowLaunchFix,
  WorkflowUploadEvidenceLocator,
  WorkflowEngine,
} from "@shared/workflow.ts";
import {
  REPO_INDEX_IDENTITY_HEADER,
  REPO_INDEX_IDENTITY_UNKNOWN,
  REPOS_SCANNED_AT_HEADER,
  type RepoIndexConfigPatch,
  type RepoIndexView,
} from "@shared/repo-index.ts";

/** What the unstarted-workflow routes answer: the record, and the run on success. */
export interface UnstartedWorkflowResult extends ActionResult {
  runId?: string;
  /** Set on Accept intent and start workflow: whether the intent was accepted, refused submit or not. */
  accepted?: boolean;
  code?: string;
  /** The intent card that refused the submit, for `workflow_intent_proposal_open`. */
  reviewId?: string;
}

export interface ActionResult {
  ok: boolean;
  error?: string;
  /** Present when Mission Control or an embedded driver acknowledges the submission. */
  delivery?: MessageSendDisposition;
  /** The durable outbox row created for an editable submission. */
  pendingTurn?: PendingTurn;
  /** HTTP status, so a caller can tell a CAS conflict (409) from a real failure. */
  status?: number;
}

/** What the visible setup terminal launch established, never whether installation finished. */
export interface SetupInstallerLaunchResult extends ActionResult {
  id?: SetupInstallerLaunchBody["id"];
  outcome?: "opened" | "maybe-opening" | "refused";
  label?: string;
  detail?: string;
}

/** Whether the named service is answering now. Unlike an install, this one settles here. */
export interface SetupServiceStartResult extends ActionResult {
  service?: SetupServiceStartBody["service"];
  outcome?: "started" | "refused" | "unknown";
  label?: string;
  detail?: string;
  prerequisite?: SetupServicePrerequisite;
}

/**
 * A refused assign, which may be asking rather than complaining: `resetConfirm` present
 * means nothing was touched and the same POST with `confirmReset` would go through.
 */
export interface AssignResult extends ActionResult {
  resetConfirm?: AssignResetConfirm;
}

/**
 * A refused launch that names where the grant it was missing is made.
 *
 * The daemon answers a Workflow refusal with a settings DESTINATION beside the sentence, so
 * the form can put that screen one press away instead of asking the reader to go and find
 * it. Absent when the refusal is answered on the form itself, such as picking another
 * workflow.
 */
export interface DispatchResult extends ActionResult {
  id?: Task["id"];
  /** The dispatch service knows the rejected request created no task. */
  confirmedRefusal?: true;
  fix?: WorkflowLaunchFix;
}

/**
 * A scout completion refusal that is also a confirmation prompt. The daemon includes the
 * problems it just verified so the operator confirms this exact missing archive state.
 */
export interface CompleteAndCloseResult extends ActionResult {
  confirmIncompleteScout?: boolean;
  problems?: string[];
}

export interface CompleteTaskResult extends ActionResult {
  sessionClosureRequested?: boolean;
  confirmIncompleteScout?: boolean;
  problems?: string[];
}

/**
 * How a GET that may be retried came out: its value, or a failure that is `definite` when the
 * server answered with a 4xx (asking again will not change it) and transient otherwise (a network
 * error or a 5xx).
 */
export type JsonRead<T> = { ok: true; value: T } | { ok: false; definite: boolean };

/** GET a JSON endpoint, saying whether a failure is worth retrying. A timeout is transient. */
async function readJson<T>(path: string, init?: RequestInit): Promise<JsonRead<T>> {
  try {
    const res = await actionFetch(path, init);
    if (!res.ok) return { ok: false, definite: res.status >= 400 && res.status < 500 };
    return { ok: true, value: (await res.json()) as T };
  } catch {
    return { ok: false, definite: false };
  }
}

/** GET a JSON endpoint, returning null on any failure (for optional UI data). */
async function fetchJson<T>(path: string, init?: RequestInit): Promise<T | null> {
  try {
    const res = await actionFetch(path, init);
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

/**
 * The daemon's unauthenticated health answer, unparsed: callers read only the fields they need.
 * Bounded, because a caller may be holding a control until it answers; a daemon that is too busy to
 * answer in time reads as one that said nothing.
 */
export const fetchDaemonHealth = () => fetchJson<unknown>("/api/health", { signal: AbortSignal.timeout(3000) });
export const fetchForemanConfig = () => fetchJson<ForemanConfig>("/api/foreman/config");
export const fetchForemanStatus = () => fetchJson<ForemanStatus>("/api/foreman/status");
/**
 * The fleet-wide episode ledger - every decision Foreman has faced, newest first.
 *
 * Fetched rather than streamed for the reason the route states: an episode carries the
 * child's screen at decision time. Rides `useForeman`'s existing 4s tick, so the panel
 * that shows it costs no second timer.
 */
export const fetchForemanEpisodes = () =>
  fetchJson<ForemanEpisodeSummary[]>("/api/foreman/episodes");
/**
 * One decision in full, fetched when a reader opens a ledger row.
 *
 * The other half of the trade above. The poll ships a hundred summaries and no screen
 * captures; this ships one whole episode, on a click, and only for the row being read - so
 * the fleet ledger can show the ask, the brief, the recommendation and what was actually
 * delivered without any of it riding the 4s tick. `null` on a miss, which is a pruned or
 * unknown id and reads as "this decision is gone" in the row that asked for it.
 */
export const fetchForemanEpisode = (id: number) =>
  fetchJson<ForemanEpisode>(`/api/foreman/episodes/${id}`);
/**
 * Foreman's reading of the backlog - what waits on what, and in what order.
 *
 * Polled beside the config rather than streamed: it changes only when the backlog
 * gains an item, which is far rarer than the SSE traffic it would ride on, and the
 * board's use of it (a blocked chip, a "next up" marker) is chrome that can be a
 * poll behind. `null` is the ordinary answer before Foreman has ever read the backlog,
 * and is indistinguishable here from a failed fetch on purpose - both mean "draw the
 * column with no plan", which is exactly the pre-autopilot rendering.
 */
export const fetchBacklogPlan = () => fetchJson<BacklogPlan>("/api/backlog/plan");
/** Dispatch-time defaults the harness applies to the sessions it launches. */
export const fetchHarnessesConfig = () => fetchJson<HarnessesConfig>("/api/harnesses/config");
/** What each harness's own settings say about its advisor; null while unreachable. */
export const fetchHarnessAdvisorEnvironments = () =>
  fetchJson<HarnessAdvisorEnvironments>("/api/harnesses/advisor");
/** Which terminal app each multiplexer's detached sessions are focused into. */
export const fetchTerminalsConfig = () => fetchJson<TerminalsConfig>("/api/terminals/config");
/**
 * The complete dispatch-time model catalog, read once by the root browser provider.
 *
 * Unlike most optional reads in this module, this response is narrowed at the browser
 * boundary. A stale tab can be talking to an older daemon, and a malformed aggregate must
 * degrade to the shipped catalog rather than become three partially trusted picker lists.
 */
export async function fetchHarnessModelCatalogs(
  refresh = false,
  signal?: AbortSignal,
): Promise<HarnessModelCatalogs | null> {
  const value = await fetchJsonWithSignal<unknown>(
    `/api/harnesses/models${refresh ? "?refresh=1" : ""}`,
    signal,
  );
  const parsed = HarnessModelCatalogsSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
export const fetchWorktrees = (signal?: AbortSignal) =>
  fetchJsonWithSignal<WorktreeInventory>("/api/worktrees", signal);

/** Settings > Worktrees > Leftover checkouts alone, for Storage's overview. Null when unavailable. */
export const fetchWorktreeLeftovers = (signal?: AbortSignal) =>
  fetchJsonWithSignal<WorktreeLeftoversView>("/api/worktrees/leftovers", signal);

async function fetchJsonWithSignal<T>(path: string, signal?: AbortSignal): Promise<T | null> {
  try {
    const res = await actionFetch(path, { signal });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export interface WorktreeApiFailure {
  ok: false;
  status: number;
  error: string;
  code?: string;
}

async function worktreeRequest<T>(path: string, method: "POST" | "PUT", body: unknown): Promise<({ ok: true } & T) | WorktreeApiFailure> {
  try {
    const res = await actionFetch(path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string; code?: string };
    if (!res.ok) return { ok: false, status: res.status, error: data.error ?? `HTTP ${res.status}`, code: data.code };
    return { ok: true, ...data };
  } catch (error) {
    return { ok: false, status: 0, error: error instanceof Error ? error.message : String(error) };
  }
}

export const updateWorktreesConfig = (patch: WorktreesConfigPatch) =>
  worktreeRequest<{ config: WorktreesConfig }>("/api/worktrees/config", "PUT", patch);

export const previewWorktreeAction = (request: WorktreeActionRequest) =>
  worktreeRequest<WorktreeActionPreview>("/api/worktrees/actions/preview", "POST", request);

export const executeWorktreeAction = (token: string, acknowledgements: WorktreeRiskKey[]) =>
  worktreeRequest<WorktreeActionSubmitResult>("/api/worktrees/actions/execute", "POST", {
    token,
    acknowledgements,
  });

/** Automatic worktree cleanup: run one sweep now (joining one already running). */
export const runAutomaticCleanup = () =>
  worktreeRequest<{ view: import("@shared/worktree-automatic-cleanup.ts").AutomaticCleanupView }>("/api/worktrees/automatic-cleanup/run", "POST", {});

/** Held entries from `offset`, newest first; null when the request failed. */
export const fetchHeldCheckouts = (offset: number, limit: number) =>
  fetchJsonWithSignal<import("@shared/worktree-automatic-cleanup.ts").HeldPage>(
    `/api/worktrees/automatic-cleanup/held?offset=${offset}&limit=${limit}`);

/** Due ignored-file copies from `offset`, oldest first; null when the request failed. */
export const fetchIgnoredEvidencePage = (offset: number, limit: number) =>
  fetchJsonWithSignal<import("@shared/worktree-automatic-cleanup.ts").IgnoredEvidencePage>(
    `/api/worktrees/automatic-cleanup/ignored-evidence?offset=${offset}&limit=${limit}`);

/** Approve deleting exactly the legacy copies `listingFingerprint` names; 409 when they changed. */
export const acknowledgeLegacyEvidenceDrain = (listingFingerprint: string) =>
  worktreeRequest<{ view: import("@shared/worktree-automatic-cleanup.ts").AutomaticCleanupView }>(
    "/api/worktrees/automatic-cleanup/acknowledge-legacy-evidence", "POST", { listingFingerprint });

/** Put one leftover the sweep holds back where it was taken from. */
export const restoreHeldCheckout = (id: string) =>
  worktreeRequest<{ view: import("@shared/worktree-automatic-cleanup.ts").AutomaticCleanupView }>(
    "/api/worktrees/automatic-cleanup/held/" + encodeURIComponent(id) + "/restore", "POST", {});

const cleanupPath = "/api/worktrees/inbox-cleanup/";

export async function readCleanupHistory(offset: number) {
  const response = await fetchJsonWithSignal<unknown>(cleanupPath + "history?offset=" + offset, AbortSignal.timeout(15_000));
  const result = CleanupHistory.safeParse(response);
  return result.success ? result.data : null;
}

function matchingReceipt(data: unknown, requestId: string, action: CleanupReceipt["action"]) {
  const receipt = CleanupReceipt.safeParse(data).data;
  return receipt?.requestId === requestId && receipt.action === action ? receipt : null;
}

export async function readCleanupReceipt(requestId: string, action: CleanupReceipt["action"]) {
  const read = await fetchJsonWithSignal<unknown>(cleanupPath + "operations/" + requestId, AbortSignal.timeout(15_000));
  return matchingReceipt(read, requestId, action);
}

export async function readForceChoices() {
  const response = await fetchJsonWithSignal<unknown>(cleanupPath + "force-choices", AbortSignal.timeout(15_000));
  return ForceChoices.safeParse(response).data ?? [];
}

/**
 * Removing and saving wait behind a running sweep and then do the work, which takes minutes for a
 * large checkout. Giving up sooner would report a delete still in progress as unknown.
 */
const REMOVAL_REQUEST_MS = 5 * 60_000;
const cleanupRequestMs = (action: CleanupReceipt["action"]) => action === "ordinary" ? 15_000 : REMOVAL_REQUEST_MS;

const postCleanup = (step: string, data: unknown, timeoutMs = 15_000) => actionFetch(cleanupPath + step, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify(data), signal: AbortSignal.timeout(timeoutMs),
});

export async function controlCleanupRetry(request: CleanupRetryControl) {
  const response = await postCleanup("retry", request);
  return response.ok && matchingReceipt(await response.json(), request.requestId, "ordinary");
}

export async function checkCleanupAgain() {
  return (await postCleanup("recheck", {})).ok;
}

export class CleanupPreviewError extends Error {
  /** `detail` is the daemon's own reason, when it sent one. */
  constructor(readonly status: number, readonly detail?: string) {
    super("Review unavailable");
  }
}

export async function prepareCleanup(action: CleanupPreviewRequest["action"], targets: CleanupPreviewRequest["targets"],
  copy?: CleanupPreviewRequest["copy"], checkoutRevision?: string) {
  const requestId = newRequestId();
  const preview = await postCleanup("preview", { requestId, action, targets, copy, checkoutRevision }, cleanupRequestMs(action));
  if (!preview.ok) {
    const body = await preview.json().catch(() => null) as { error?: unknown } | null;
    throw new CleanupPreviewError(preview.status, typeof body?.error === "string" ? body.error : undefined);
  }
  const review = CleanupReview.parse(await preview.json());
  if (review.action !== action || review.requestId !== requestId || review.targets.length !== targets.length ||
      review.targets.some((t, i) => t.id !== targets[i]?.id || t.generation !== targets[i]?.generation ||
        (action === "force" && t.outcome === "ready" && !t.loss))) {
    throw new Error("Review does not match the selection");
  }
  return review;
}

export async function cancelCleanupReview({ requestId, token, action }: CleanupReview) {
  try { await postCleanup("cancel", { requestId, action, token }); }
  catch { /* The daemon releases abandoned reviews on expiry. */ }
}

export async function checkOrdinaryCleanup(targets: CleanupPreviewRequest["targets"]) {
  return executeCleanup(await prepareCleanup("ordinary", targets));
}

export async function executeCleanup({ requestId, action, token }: CleanupReview) {
  try {
    const response = await postCleanup("execute", { requestId, action, token }, cleanupRequestMs(action));
    if (response.ok) {
      const receipt = matchingReceipt(await response.json(), requestId, action);
      if (receipt) return receipt;
    } else if (response.status < 500) return "rejected" as const;
  } catch { /* The daemon may have accepted this request. Never resubmit it. */ }
  return readCleanupReceipt(requestId, action);
}

/** Direct snapshot-bound cleanup for flagged worktrees shown in the Attention Inbox. */
export const cleanupInboxWorktrees = (itemIds: readonly string[]) =>
  worktreeRequest<import("@shared/worktree-automatic-cleanup.ts").InboxWorktreeCleanupResult>(
    "/api/worktrees/inbox-cleanup", "POST", { itemIds: [...itemIds] });

/** Ask a read-only question about flagged worktrees shown in the Attention Inbox. */
export const askInboxWorktreeQuestion = (
  payload: import("@shared/worktree-automatic-cleanup.ts").InboxWorktreeQuestionRequest,
) =>
  worktreeRequest<import("@shared/worktree-automatic-cleanup.ts").InboxWorktreeQuestionAccepted>(
    "/api/worktrees/inbox-cleanup/question", "POST", payload);

/** Hide the worktree cleanup card or some of its cases for a period, or bring them back with null. */
export const snoozeCleanup = (request: import("@shared/worktree-automatic-cleanup.ts").SnoozeCleanupRequest) =>
  worktreeRequest<Record<string, never>>("/api/worktrees/inbox-cleanup/snooze", "POST", request);

export const dismissWorktreeOperation = (id: string) =>
  worktreeRequest<Record<string, never>>(`/api/worktrees/operations/${encodeURIComponent(id)}/dismiss`, "POST", {});

/**
 * Stop the dependency claim running in a slot. The claim fails and its lease is granted with
 * the warning, so a dispatch waiting on it continues. The result reaches every card through the
 * task and worktree events; a 404 means the claim had already finished.
 */
export const stopWorktreeClaim = (slotId: string, claimId: string) =>
  worktreeRequest<Record<string, never>>(`/api/worktrees/${encodeURIComponent(slotId)}/claim/stop`, "POST", { claimId });

export const openWorktreeTerminal = (slotId: string, backend: TerminalBackendId) =>
  worktreeRequest<{ label?: string }>(`/api/worktrees/${encodeURIComponent(slotId)}/open`, "POST", { backend });
/**
 * What this MACHINE says about third-party tooling a dispatched session will inherit from
 * `~/.claude` - see `src/shared/environment-checks.ts`.
 *
 * Read when a dispatch form opens rather than streamed: the answers change when the operator
 * repairs their own machine, which no server event can announce, and every one of them is
 * chrome the form can simply do without. `null` on failure, like every other optional read
 * here, and the form treats that as "nothing to warn about" - a fetch that did not land must
 * never be the reason a dispatch does not go.
 */
export const fetchEnvironmentChecks = () =>
  fetchJson<EnvironmentChecksView>("/api/environment/checks");
/** One fresh machine setup snapshot, shared by the App banner and Settings > Setup. */
export const fetchSetupChecks = () => fetchJson<SetupChecksSnapshot>("/api/setup/checks");
/** Ask the daemon to resolve and open one catalog-owned remedy in a visible terminal. */
export const openSetupInstaller = (body: SetupInstallerLaunchBody) =>
  post<SetupInstallerLaunchResult>("/api/setup/install", body);
/** Ask the daemon to start one local background service a Setup row offered to start. */
export const startSetupService = (body: SetupServiceStartBody) =>
  post<SetupServiceStartResult>("/api/setup/service", body);

// ---- Headless mode setup (Settings > Feature flags > Headless mode > mctl setup) ----
/** The daemon's readiness rows, or null when the read failed or the flag is off. */
/** `fresh` asks the daemon to forget its short-lived answers first, for a read that follows the person's own action. */
export const fetchHeadlessSetup = (fresh = false) => fetchJson<HeadlessSetupRead>(HEADLESS_SETUP_ROUTES.readiness + (fresh ? "?fresh=1" : ""));
/** The background service: not behind the headless-mode flag, so it can always be removed. */
export const fetchBackgroundService = () => fetchJson<BackgroundServiceRead>(BACKGROUND_SERVICE_ROUTES.read);
export const installBackgroundService = (replaceLegacy: boolean) =>
  post<ActionResult & { message?: string }>(BACKGROUND_SERVICE_ROUTES.install, { consent: true, ...(replaceLegacy ? { replaceLegacy: true } : {}) });
export const restartBackgroundService = () => post(BACKGROUND_SERVICE_ROUTES.restart, {});
export const uninstallBackgroundService = () => post(BACKGROUND_SERVICE_ROUTES.uninstall, {});
/** Write the `mctl` command shim. */
export const fetchHeadlessKeybindings = (signal?: AbortSignal) => fetchJsonWithSignal<HeadlessKeybindingsView>(HEADLESS_KEYBINDINGS_ROUTE, signal);
export const saveHeadlessKeybinding = (body: HeadlessKeybindingWrite) => put(HEADLESS_KEYBINDINGS_ROUTE, body);
export const installHeadlessShim = () => post(HEADLESS_SETUP_ROUTES.installShim, {});
/** Run one `mctl setup` step. A failed step answers `ok: false` with its line's message. */
export const runHeadlessSetupStep = (id: SetupStepId) =>
  post<ActionResult & { line?: HeadlessSetupLine }>(HEADLESS_SETUP_ROUTES.runStep, { id });
/** Run every `mctl setup` step, in order. */
export const runHeadlessSetup = () =>
  post<ActionResult & { failed?: number; lines?: HeadlessSetupLine[] }>(HEADLESS_SETUP_ROUTES.runAll, {});
/**
 * The operator's dashboard preferences, plus whether one was ever saved. `configured` is
 * what gates the one-time adoption of pre-rename `localStorage`; see `lib/uiConfig.ts`.
 */
export const fetchSessionSettingsAccess = (signal?: AbortSignal) =>
  fetchJsonWithSignal<import("@shared/settings-mcp.ts").SessionSettingsAccess>("/api/session-settings-access", signal);
export const fetchUiSkin = (signal?: AbortSignal) => fetchJsonWithSignal<{ skin: UiConfigView["config"]["skin"] }>("/api/ui/skin", signal);
export const fetchUiConfig = (signal?: AbortSignal) => fetchJsonWithSignal<UiConfigView>("/api/ui/config", signal);
/**
 * Cost telemetry: the stored config PLUS what is actually in the user's settings.json.
 * Both, because they diverge for real reasons (a hand-edited file, an install from
 * another checkout) and a panel showing only the intent would be confidently wrong.
 */
export const fetchCostConfig = () => fetchJson<CostTelemetryStatus>("/api/cost/config");

const UNANSWERED = "The daemon did not answer in time.";
/** Far longer than any cost read takes, so only a daemon that has stopped answering reaches it. */
const COST_READ_REQUEST_MS = 30_000;

/** One of the cost dashboard's reads, with the reason when it fails so the page can say it beside Retry. */
export async function fetchCostRead<T>(path: string, signal: AbortSignal): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  const deadline = AbortSignal.timeout(COST_READ_REQUEST_MS);
  try {
    const res = await actionFetch(path, { signal: AbortSignal.any([signal, deadline]) });
    const body = await res.json().catch(() => null) as (T & { error?: string }) | null;
    if (res.ok && body !== null) return { ok: true, value: body };
    if (deadline.aborted) return { ok: false, error: UNANSWERED };
    return { ok: false, error: body?.error ?? `HTTP ${res.status}` };
  } catch (error) {
    return { ok: false, error: deadline.aborted ? UNANSWERED : error instanceof Error ? error.message : String(error) };
  }
}
export const fetchInspectorConfig = () => fetchJson<InspectorConfig>("/api/inspector/config");
/**
 * The adoption ledger, in one of its two readings.
 *
 * Bare: the 50 most recently REVIEWED, which is the Inspector settings panel's list.
 *
 * With `adoptedSince` (epoch ms): every pull request adopted since then, newest adoption
 * first and uncapped - the ship-log reading. The Ship log must pass it and must never fall
 * back to the bare form on a wide range, because review recency is not ship order: the
 * default's cap would truncate a busy week and its ordering would reshuffle the same week
 * whenever the Inspector re-reviewed something, leaving a page that disagrees with the
 * Line's Shipped count about a number they both take from this one table.
 */
export const fetchInspectorPrs = (adoptedSince?: number) =>
  fetchJson<InspectorInspection[]>(
    adoptedSince === undefined
      ? "/api/inspector/prs"
      : `/api/inspector/prs?adoptedSince=${Math.floor(adoptedSince)}`,
  );
/**
 * Every GitHub Inspector finding on one pull request, in every status, with whether each
 * reached GitHub. Parsed through the same schema Foreman's client uses, so the two readers
 * agree on the shape; null for a failed read, a 400 or 404, or a body that does not parse.
 */
export async function fetchInspectorFindings(prKey: string): Promise<InspectorFindingsResponse | null> {
  const body = await fetchJson<unknown>(`/api/inspector/findings?pr=${encodeURIComponent(prKey)}`);
  const parsed = InspectorFindingsResponseSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}
export const fetchInspectorStatus = () => fetchJson<InspectorStatus>("/api/inspector/status");
/** Which provider the app's offline work uses, and each background job's model override. */
export const fetchLlmConfig = () => fetchJson<LlmConfig>("/api/llm/config");
/**
 * The RESOLVED runner and models, plus the providers this build has.
 *
 * Separate from the config for the reason the Inspector's status is: the config is what was
 * stored, this is what the daemon will actually spawn with once the env layer - which the
 * browser cannot see - has had its say.
 */
export const fetchLlmStatus = () => fetchJson<LlmStatus>("/api/llm/status");
export const fetchPersonaDefaults = () => fetchJson<PersonaDefaultsView>("/api/personas/defaults");
/** YOLO mode: whether adopted PRs may merge themselves, and how long they must soak. */
export const fetchShippingConfig = () => fetchJson<ShippingConfig>("/api/shipping/config");
interface AgentEnvironmentSettingsView {
  names: string[];
  revision: string;
  variables: import("@shared/worktrees.ts").WorktreeClaimVariableView[];
}
export async function fetchAgentEnvironment(): Promise<AgentEnvironmentSettingsView | null> {
  const path = "/api/agent-environment";
  try {
    const response = await actionFetch(path);
    // The names changed while the shell probe was running. Read the committed revision
    // once more, both for an initial load and for recovery from a superseded save.
    if (response.status === 409) return fetchJson<AgentEnvironmentSettingsView>(path);
    return response.ok ? await response.json() as AgentEnvironmentSettingsView : null;
  } catch {
    return null;
  }
}
export const fetchFeatureFlags = () => fetchJson<{ config: FeatureFlagsConfig }>("/api/feature-flags");
type VoiceUiWriteResult = ActionResult & Partial<UiConfig["voice"]> & { voiceIndicatorVersion?: VoiceRevision };
export interface VoiceDashboardSnapshot {
  providerRevision: string;
  snapshotOrder: number;
  serverTime: number;
  intentReceipt?: string;
}

export interface VoiceKeyWriteOptions {
  revision: string;
  expiresAt: number;
  signal: AbortSignal;
}

function keyWriteRequest({ revision, expiresAt, signal }: VoiceKeyWriteOptions) {
  return { signal, headers: { "x-voice-key-revision": revision, "x-voice-key-expires-at": String(expiresAt) } };
}

export const fetchVoicePracticePreferences = (signal: AbortSignal) =>
  fetchJson<VoicePracticePreferences>(`/api/tours/${VOICE_PRACTICE_TOUR_ID}/preferences`, { signal });
/** Voice settings, or null while the `voice` flag is off (the route answers 404) or on a failed read. */
export const fetchVoiceConfig = (signal?: AbortSignal) => fetchJson<VoiceDashboardSnapshot & { config: VoiceConfig }>("/api/voice/config",
  { signal, headers: { "x-voice-provider-revision": "read" } });
/** The mute endpoint's read-only snapshot includes current listener progress. */
export const fetchVoiceState = (signal: AbortSignal, whileSpeaking?: number) =>
  fetchJsonWithSignal<{ state: VoiceState; waitReason?: VoicePlaybackWaitResponse["waitReason"] }>(
    whileSpeaking === undefined ? "/api/voice/mute" : `/api/voice/mute?whileSpeaking=${whileSpeaking}`, signal);
/** A card with an uncertain countdown only needs the daemon clock. Voice settings stay lazy. */
export async function fetchVoiceCardTime(signal: AbortSignal, header = "X-Voice-Server-Time-Ms"): Promise<number | null> {
  try {
    const res = await fetch("/api/voice/config", { method: "HEAD", signal, cache: "no-store" });
    const stamp = res.headers.get(header);
    return res.ok && stamp && Number.isFinite(Number(stamp)) ? Number(stamp) : null;
  } catch {
    return null;
  }
}
export const fetchRecentlyHeard = (signal: AbortSignal) =>
  fetchJsonWithSignal<{ entries: HeardEntry[]; log?: HeardLogStatus }>("/api/voice/heard", signal);
/** Spoken replies held during a call, oldest first. Null while the preview is off or on a failed read. */
export const fetchHeldReplies = (signal: AbortSignal) => fetchJsonWithSignal<CallHoldList>("/api/voice/held", signal);
/**
 * A page of the heard log, newest first: strictly below a `before`/`beforeId` cursor, heard at or
 * after `since`, the rows named in `ids`, or from the newest when `from` is null. Null on a failed read.
 */
export async function fetchHeardLogPage(from: { before: number; beforeId: string } | { since: number } | { ids: readonly string[] } | null,
  limit: number, signal: AbortSignal) {
  const query = new URLSearchParams({ limit: String(limit) });
  if (from && "since" in from) query.set("since", String(from.since));
  else if (from && "ids" in from) query.set("ids", from.ids.join(","));
  else if (from) {
    query.set("before", String(from.before));
    query.set("beforeId", from.beforeId);
  }
  const read = await fetchJsonWithSignal<{ log: HeardLogPage }>("/api/voice/heard?" + query.toString(), signal);
  return read?.log ?? null;
}
/** The live listener's input devices, or null while the `voice` flag is off or on a failed read. */
export const fetchVoiceDevices = (signal?: AbortSignal) => fetchJson<{ devices: VoiceInputDevice[]; listener: boolean }>("/api/voice/devices", { signal });
/** The decision provider in use and each provider's key source; never a key. Null while voice is off. */
export const fetchVoiceDecisionKey = (signal?: AbortSignal) =>
  fetchJson<VoiceDashboardSnapshot & VoiceDecisionKeyReport & { selection: VoiceConfig["decisionProvider"]; keyRevisions: Record<VoiceKeyProvider, string> }>("/api/voice/decision-key",
    { signal, headers: { "x-voice-provider-revision": "read" } });

/** Settings > Storage: the storage aggregate plus the database backup config. */
export const fetchStorage = () => fetchJson<StorageView>("/api/storage");
/** Settings > Storage: what the idle-cache budget would remove now. Observes every slot. */
export const fetchIdleCachePlan = () => fetchJson<IdleCachePlan>("/api/storage/pool-caches");
/** Machine-local roots that feed every repository picker and name resolver. */
export const fetchRepoIndex = () => fetchJson<RepoIndexView>("/api/repo-index");
/**
 * The Task sources panel in one read: what is configured, how each is doing, and which
 * kinds this build offers. One route rather than a config/status pair, for the reason
 * `/api/skills` is one: nothing else reads any half of it, and the halves are only ever
 * rendered together.
 */
export const fetchTaskSources = (signal?: AbortSignal) => fetchJson<TaskSourcesView>("/api/task-sources/config", { signal });
// The daemon applies a batch's reviews sequentially.
const SOURCE_SYNC_BATCH_REQUEST_MS = 60_000;
/**
 * The Conductor panel in one read: consent, detection, and per-repository health.
 *
 * One route rather than a config/detection pair for `fetchTaskSources`' reason - nothing
 * else reads any half of it. `refresh` forces the daemon to re-run its engine probe rather
 * than answer from its TTL cache; the poll never sets it, because a probe is a subprocess
 * and only an operator pressing "Check again" is asking for a fresh one.
 */
export const fetchPipelines = (refresh = false) =>
  fetchJson<PipelinesView>(`/api/pipelines/config${refresh ? "?refresh=1" : ""}`);

/**
 * Save pipeline config and keep the returned repository status array intact.
 *
 * This cannot use the generic mutation helper: that helper adds the HTTP `status` number to
 * every answer, while `PipelinesView.status` is the repository health array. Flattening both
 * shapes would replace the array with `200` precisely when a consent write succeeds.
 */
async function writePipelinesConfig(
  request: { method: "PUT"; config: PipelinesConfigPatch }
    | { method: "PATCH"; config: { launchRuntime: PipelineLaunchRuntime } },
): Promise<{ ok: true; view: PipelinesView } | { ok: false; error: string }> {
  try {
    const res = await actionFetch("/api/pipelines/config", {
      method: request.method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request.config),
    });
    const data = (await res.json().catch(() => ({}))) as Partial<PipelinesView> & {
      error?: string;
    };
    if (!res.ok || !data.config || !data.probes || !data.status) {
      return { ok: false, error: data.error ?? `HTTP ${res.status}` };
    }
    return {
      ok: true,
      view: { config: data.config, probes: data.probes, status: data.status },
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function setPipelinesConfig(config: PipelinesConfigPatch) {
  return writePipelinesConfig({ method: "PUT", config });
}
// ---- Repository standing instructions ----
//
// Four reads over Phase 1's routes, and the split between the last two is the point: the
// dispatch note asks what a session WOULD get and reads live configuration, while the
// session chip asks what a session DID get and reads that session's immutable launch
// snapshot. Pointing both at the resolved route makes the chip start lying the first time
// the operator edits a rule - which is exactly when they are most likely to be reading it.

/** The whole document plus the compare-and-swap token a save must echo back. */
export const fetchStandingInstructions = () =>
  fetchJson<StandingInstructionsView>("/api/instructions");

/**
 * Compare-and-swap one patch onto the document.
 *
 * `409` is a first-class answer and carries the daemon's current view, so it is returned
 * rather than flattened into an error string: the panel needs the newer document to say
 * which repository moved underneath the operator.
 */
export async function saveStandingInstructions(
  update: StandingInstructionsUpdate,
): Promise<
  | { ok: true; view: StandingInstructionsView }
  | { ok: false; conflict: StandingInstructionsView }
  | { ok: false; error: string }
> {
  try {
    const res = await actionFetch("/api/instructions", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(update),
    });
    const body = (await res.json().catch(() => null)) as unknown;
    // Parsed rather than cast, the way `foremanProfileApi.ts` parses its twin. The panel
    // adopts whatever comes back here as the baseline it compare-and-swaps future saves
    // against, so an unreadable body must not become a baseline that quietly disagrees with
    // the daemon - and the 409 branch below has to be able to tell a real conflict body from
    // any other refusal that happens to arrive with that status.
    if (res.ok) {
      const parsed = StandingInstructionsViewSchema.safeParse(body);
      if (parsed.success) return { ok: true, view: parsed.data };
      return { ok: false, error: "the daemon returned an unreadable standing-instructions document" };
    }
    if (res.status === 409) {
      const conflict = StandingInstructionsConflictSchema.safeParse(body);
      if (conflict.success) return { ok: false, conflict: conflict.data.current };
    }
    const error = body && typeof body === "object" && "error" in body
      && typeof body.error === "string"
      ? body.error
      : `HTTP ${res.status}`;
    return { ok: false, error };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * What a session launched into these checkouts WOULD be sent, from live configuration.
 *
 * `repoPaths` repeats once per ATTACHED repository, in the launch manifest's order, because
 * a launch composes a block for every one of them. Previewing only the primary would tell a
 * two-repo dispatch that nothing is coming while the launch sends the secondary's rules -
 * and a note saying "nothing" is the reason an operator stops looking.
 */
export const fetchResolvedStandingInstructions = (
  repoPaths: readonly string[],
  agent: AgentType,
  runtime: SessionRuntime,
  signal?: AbortSignal,
  launch: {
    /** The dispatch Persona the form has chosen, appended the way the launch appends it. */
    personaId?: string | null;
    /** The task kind, whose launch owner decides what is sent - a Pipeline host gets no rules. */
    kind?: TaskKind;
  } = {},
) => {
  const q = new URLSearchParams();
  for (const path of repoPaths) q.append("repoPath", path);
  q.set("agent", agent);
  q.set("runtime", runtime);
  if (launch.personaId) q.set("personaId", launch.personaId);
  if (launch.kind) q.set("kind", launch.kind);
  return fetchJsonWithSignal<StandingInstructionsDelivery>(`/api/instructions/resolved?${q}`, signal);
};

/**
 * `GET /api/repos/setup?repo=<root>`: the daemon's one answer to "has this repository run agent
 * setup?" (`docs/repo-setup.md`). Null when the request failed, the flag is off, the answer is not
 * the contract's shape, or the read was aborted; the note then shows nothing.
 */
export const fetchRepoSetup = async (repoRoot: string, signal?: AbortSignal): Promise<RepoSetupView | null> => {
  const body = await fetchJsonWithSignal<unknown>(`/api/repos/setup?repo=${encodeURIComponent(repoRoot)}`, signal);
  const parsed = RepoSetupViewSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
};

/**
 * `POST /api/repos/setup`: one answer to the nudge. A 200 is the answer, a 409 or 503 the shared
 * refusal, and anything else (a closed daemon, the flag turned off, a body that is not the
 * contract's) a failure with no refusal. Every failure carries its `receipt` sentence: the
 * refusal's own, or the shared `unavailable` receipt for the repository, so each surface (the
 * dashboard note, Settings, and the next ones) words the same failure the same way.
 */
export type RepoSetupChoiceResult =
  | { ok: true; answer: RepoSetupChoiceAnswer }
  | { ok: false; refusal: RepoSetupRefusal | null; receipt: string };

/**
 * How long a choice may take before the form stops waiting. Start looks for an earlier setup pull
 * request on GitHub (up to 20 s) before it files, so this is well past the daemon's own work and
 * only ends a request that never completes, which would leave every choice disabled. A choice that
 * did go through is picked up by the `repo_setup_changed` reread.
 */
export const REPO_SETUP_REQUEST_TIMEOUT_MS = 90_000;

export async function chooseRepoSetup(repoRoot: string, repoName: string, choice: RepoSetupChoice): Promise<RepoSetupChoiceResult> {
  const unavailable = (): RepoSetupChoiceResult => ({
    ok: false,
    refusal: null,
    receipt: repoSetupReceipt({ kind: "unavailable", repoName, reason: "the request did not go through" }),
  });
  try {
    const res = await actionFetch("/api/repos/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repoRoot, choice }),
      signal: AbortSignal.timeout(REPO_SETUP_REQUEST_TIMEOUT_MS),
    });
    const body: unknown = await res.json().catch(() => null);
    if (res.ok) {
      const answer = RepoSetupChoiceAnswerSchema.safeParse(body);
      return answer.success ? { ok: true, answer: answer.data } : unavailable();
    }
    const refusal = RepoSetupRefusalSchema.safeParse(body);
    return refusal.success ? { ok: false, refusal: refusal.data, receipt: refusal.data.receipt } : unavailable();
  } catch {
    return unavailable();
  }
}

/** `GET /api/repos/setup/never`: every repository marked Never, newest first; null when unavailable. */
export const fetchRepoSetupNever = async (signal?: AbortSignal): Promise<RepoSetupNeverList | null> => {
  const body = await fetchJsonWithSignal<unknown>("/api/repos/setup/never", signal);
  const parsed = RepoSetupNeverListSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
};

/** `GET /api/tasks/:id/shaping`: what the task's current session received from task shaping. */
export interface TaskShapingView {
  summary: TaskShaping;
  /** The section delivered in turn one, or null when nothing was kept. */
  text: string | null;
  /** The launch's after-work prompt, null until one was written. Absent from an older daemon. */
  afterWork?: TaskSkillPrompt | null;
}

/** Null on the route's 404, which is the ordinary answer for a task nothing shaped. */
export const fetchTaskShaping = (taskId: string, signal?: AbortSignal) =>
  fetchJsonWithSignal<TaskShapingView>(`/api/tasks/${encodeURIComponent(taskId)}/shaping`, signal);

/** What THIS session was actually sent at launch. `null` covers the route's 404. */
export const fetchSessionStandingInstructions = (id: string, signal?: AbortSignal) =>
  fetchJsonWithSignal<StandingInstructionsDelivery>(
    `/api/sessions/${encodeURIComponent(id)}/standing-instructions`,
    signal,
  );

/**
 * The repositories being read, for the Pipelines rail's headings.
 *
 * Deliberately not `fetchPipelines`. That route carries the consent config and answers
 * behind an engine probe; this one is a config read and a map lookup, which is what a rail
 * polling while its tab is open should cost.
 */
export const fetchPipelineRepos = () =>
  fetchJson<PipelineReposView>("/api/pipelines/repos");

/** Ephemeral, provider-verified local source checkouts eligible for guided installation. */
export const fetchPipelineInstallers = (provider: PipelineProviderId) =>
  fetchJson<PipelineInstallerCandidatesResult>(
    `/api/pipelines/installers?provider=${encodeURIComponent(provider)}`,
  );

/** Open the reverified upstream installer in the selected hosted terminal. */
export const openPipelineInstaller = (body: PipelineInstallerLaunchBody) =>
  post<ActionResult & PipelineInstallerLaunchResult>("/api/pipelines/install", body);
/**
 * One run's gate evidence, read from the engine's files at request time.
 *
 * On demand rather than over the stream because the projection rides every reconnect for
 * every run on the fleet - see the per-run wire budget in `test/pipeline-sse.test.ts`. Null
 * for a run that no longer exists or a repository nobody is observing, which the detail view
 * draws as a stale link rather than as an error.
 */
export const fetchPipelineRunDetail = (
  provider: PipelineProviderId,
  repoRoot: string,
  slug: string,
) =>
  fetchJson<PipelineRunDetail>(
    `/api/pipelines/run?provider=${encodeURIComponent(provider)}&repoRoot=${encodeURIComponent(repoRoot)}&slug=${encodeURIComponent(slug)}`,
  );
/**
 * Ask the engine to do one thing, and answer with what it said about it.
 *
 * Deliberately not `post()`: that helper flattens every 2xx to `ok: true`, and this route's
 * whole shape is a 200 carrying the ENGINE's own `ok`. A refused pause is the answer to
 * "please pause this" rather than a failed request, so flattening it would draw an engine that
 * ignored the operator as one that obeyed. Every failure - a refusal, a non-2xx, a dead fetch -
 * comes back in the same record, because the surface needs one sentence for all of them.
 *
 * Nothing here re-reads the run afterwards. The daemon re-projects as part of the action and
 * emits `pipeline_upsert`, so the row updates from the stream that already owns it.
 */
export async function runPipelineAction(req: PipelineActionRequest): Promise<PipelineActionResult> {
  const failed = (detail: string): PipelineActionResult => ({
    ok: false,
    action: req.action,
    command: "",
    detail,
    output: "",
  });
  try {
    const res = await actionFetch("/api/pipelines/action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    const data = (await res.json().catch(() => ({}))) as Partial<PipelineActionResult> & {
      error?: string;
    };
    if (!res.ok) return failed(data.error ?? `HTTP ${res.status}`);
    return {
      ok: data.ok === true,
      action: data.action ?? req.action,
      command: data.command ?? "",
      detail: data.detail ?? "",
      output: data.output ?? "",
    };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

/** Open one hosted terminal on the engine - its daemon console, or the reseal ceremony. */
export async function openPipelineConsole(
  req: PipelineConsoleRequest,
): Promise<PipelineConsoleResult> {
  try {
    const res = await actionFetch("/api/pipelines/console", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    const data = (await res.json().catch(() => ({}))) as Partial<PipelineConsoleResult> & {
      error?: string;
    };
    return {
      ok: res.ok && data.ok !== false,
      console: req.console,
      label: data.label ?? "",
      ...(data.error ? { error: data.error } : res.ok ? {} : { error: `HTTP ${res.status}` }),
    };
  } catch (err) {
    return {
      ok: false,
      console: req.console,
      label: "",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Away mode: whether you're away, since when, and the stall thresholds. */
export const fetchAwayConfig = () => fetchJson<AwayConfig>("/api/away");
/**
 * The return digest, read once - the daemon drops it as it hands it over, so a
 * refresh doesn't re-announce it. Null when there is nothing to report (a 204),
 * which is the common case: you were never away, or nothing happened.
 */
export const fetchAwayDigest = () => fetchJson<AwayDigest>("/api/away/digest");
/**
 * What has piled up in the window still open, for the away card's count and preview.
 *
 * Separate from the digest read above and NOT interchangeable with it: this one only
 * looks. `fetchAwayDigest` claims the digest for good, and answers nothing at all until
 * you are back at the desk, so it can never source a figure shown while you are away.
 */
export const fetchAwayBuffer = () => fetchJson<AwayBufferSummary>("/api/away/buffer");
/**
 * One agent report, read or not, and the latest of its chain when it was replaced. What a report
 * notification opens when this window no longer holds the report. Null on any failure.
 */
export const fetchReport = (id: string) =>
  fetchJson<{ report: ReportItem; latest: ReportItem | null }>(`/api/reports/${encodeURIComponent(id)}`);
/**
 * The sessions the daemon currently reads as stuck. Fetched rather than derived:
 * a stall is elapsed silence, and `sessionEqual` keeps `lastActivity` out of the
 * SSE change comparison, so the session stream cannot carry the signal.
 */
export const fetchAwayStalls = () => fetchJson<Stall[]>("/api/away/stalls");

export type SettingsRestoreApiResult<T> =
  | { ok: true; status: number; value: T }
  | { ok: false; status: number; error: string; value?: T };

async function settingsRestoreJson<T>(
  path: string,
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  init?: RequestInit,
): Promise<SettingsRestoreApiResult<T>> {
  try {
    const response = await actionFetch(path, init);
    const body = await response.json().catch(() => null) as unknown;
    const parsed = schema.safeParse(body);
    if (response.ok && parsed.success) {
      return { ok: true, status: response.status, value: parsed.data };
    }
    const routeError = body && typeof body === "object"
      ? body as { message?: unknown; reason?: unknown; error?: unknown }
      : {};
    const error = [routeError.message, routeError.reason, routeError.error]
      .find((value): value is string => typeof value === "string")
      ?? `Request failed (HTTP ${response.status})`;
    return {
      ok: false,
      status: response.status,
      error,
      ...(parsed.success ? { value: parsed.data } : {}),
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function fetchSettingsBackups(): Promise<SettingsRestoreApiResult<SettingsBackupsListResponse>> {
  return settingsRestoreJson("/api/settings-backups", SettingsBackupsListResponseSchema);
}

export function previewSettingsRestore(
  snapshotId: string,
): Promise<SettingsRestoreApiResult<SettingsRestorePreviewResult>> {
  return settingsRestoreJson(
    `/api/settings-backups/${encodeURIComponent(snapshotId)}/preview`,
    SettingsRestorePreviewResultSchema,
  );
}

export function submitSettingsRestore(
  snapshotId: string,
  body: SettingsRestoreRequest,
): Promise<SettingsRestoreApiResult<SettingsRestoreResult>> {
  return settingsRestoreJson(
    `/api/settings-backups/${encodeURIComponent(snapshotId)}/restore`,
    SettingsRestoreResultSchema,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
}
/** The skills catalog, what's on, and how many sessions are behind - one read. */
export const fetchSkills = () => fetchJson<SkillsView>("/api/skills");

/** Fetch what a reset-to-origin would discard. Never throws - maps failures into the shape. */
export async function fetchResetPreview(id: string): Promise<ResetPreview> {
  const fail = (error: string): ResetPreview => ({
    ok: false, error, target: null, branch: null, dirtyFiles: 0, untrackedFiles: 0,
    aheadCommits: 0, aheadSubjects: [], clean: false, canClear: false,
  });
  try {
    const res = await actionFetch(`/api/sessions/${encodeURIComponent(id)}/reset/preview`);
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      return fail(data.error ?? `HTTP ${res.status}`);
    }
    return (await res.json()) as ResetPreview;
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Fetch a session's diff vs its source branch, or - with `commit` - the diff of
 * that one commit alone. Never throws - maps failures into the shape.
 */
export async function fetchSessionDiff(id: string, commit?: string): Promise<SessionDiff> {
  const fail = (error: string): SessionDiff => ({
    ok: false, error, base: null, baseSha: null, headSha: null, repoRoot: null, branch: null,
    filesChanged: 0, insertions: 0, deletions: 0, patch: "", truncated: false,
  });
  try {
    const q = commit ? `?commit=${encodeURIComponent(commit)}` : "";
    const res = await actionFetch(`/api/sessions/${encodeURIComponent(id)}/diff${q}`);
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      return fail(data.error ?? `HTTP ${res.status}`);
    }
    return (await res.json()) as SessionDiff;
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

// ---- ensembles ----
//
// These do not go through the `request`/`post` helpers below: those flatten every 2xx to
// `ok: true`, which would clobber preview's own `ok` (the draft's validity) and hide the
// `409` an action's `expectedStatus` mismatch reports. Each ensemble call instead preserves
// the raw HTTP status and the `code`/body the daemon returns, so the detail controller can
// tell a deleted run (404) from a real failure and refetch on a stale-state conflict.

/** The result of one ensemble call: the parsed body on success, the status + code on refusal. */
export type EnsembleFetch<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; error: string; code?: string; data: Record<string, unknown> };

async function ensembleJson<T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<EnsembleFetch<T>> {
  try {
    const res = await actionFetch(path, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: typeof data.error === "string" ? data.error : `HTTP ${res.status}`,
        code: typeof data.code === "string" ? data.code : undefined,
        data,
      };
    }
    return { ok: true, status: res.status, data: data as T };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err), data: {} };
  }
}

/** Compact run summaries. The dashboard prefers the live SSE collection; this is the fallback. */
export const fetchEnsembles = (status?: string) =>
  fetchJson<{ ensembles: EnsembleSummary[]; total: number }>(
    `/api/ensembles${status ? `?status=${encodeURIComponent(status)}` : ""}`,
  );

/** The full bounded detail for one run: members, artifacts, stages, evaluations, decisions. */
export const fetchEnsembleDetail = (id: string) =>
  ensembleJson<EnsembleRunDetailResponse>("GET", `/api/ensembles/${encodeURIComponent(id)}`);

/** One artifact's on-demand, byte-bounded diff. Never carried in SSE. */
export const fetchEnsembleArtifactPatch = (runId: string, artifactId: string, maxBytes?: number) =>
  ensembleJson<EnsembleArtifactPatch>(
    "GET",
    `/api/ensembles/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}/patch${
      maxBytes ? `?maxBytes=${maxBytes}` : ""
    }`,
  );

/** Complete file stats for one artifact, with no patch bytes. Used by the compare matrix. */
export const fetchArtifactFiles = (runId: string, artifactId: string) =>
  ensembleJson<EnsembleArtifactPatch>(
    "GET",
    `/api/ensembles/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}/patch?filesOnly=1`,
  );

/**
 * One exact repo-relative path from one artifact. The route deliberately accepts one `path` per
 * request; compare fans these out instead of growing an unbounded multi-path query string.
 */
export function fetchArtifactFilePatch(
  runId: string,
  artifactId: string,
  path: string,
  maxBytes?: number,
) {
  const params = new URLSearchParams({ path });
  if (maxBytes !== undefined) params.set("maxBytes", String(maxBytes));
  return ensembleJson<EnsembleArtifactPatch>(
    "GET",
    `/api/ensembles/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}/patch?${params}`,
  );
}

/**
 * The side-effect-free launch/budget/handoff estimate. Always returns a body: `ok: false`
 * with per-field `issues` for an invalid draft is the ordinary case, not an error.
 */
export async function previewEnsemble(input: EnsembleCreateInput): Promise<EnsemblePreviewResult> {
  const r = await ensembleJson<EnsemblePreviewResult>("POST", "/api/ensembles/preview", input);
  return r.ok
    ? r.data
    : { ok: false, reason: "preview_failed", issues: [{ path: "", message: r.error }], estimate: null, workflow: null };
}

/** Idempotently create and launch one run. `created: false` is a same-`sourceKey` replay. */
export const createEnsemble = (input: EnsembleCreateInput) =>
  ensembleJson<{ run: EnsembleRun; summary: EnsembleSummary; created: boolean }>(
    "POST",
    "/api/ensembles",
    input,
  );

/** One generic operator action (decide, retry, withdraw, cancel, restore, resolve-finalization). */
export const ensembleAction = (id: string, body: EnsembleActionBody) =>
  ensembleJson<{ summary: EnsembleSummary | null; decision: EnsembleDecision | null; replayed: boolean }>(
    "POST",
    `/api/ensembles/${encodeURIComponent(id)}/actions`,
    body,
  );

/** The manual fallback for a member that cannot reach the MCP submission tool. */
export const submitEnsembleMember = (
  runId: string,
  memberId: string,
  result: { summary: string; checks?: string[]; testEvidence?: string | null },
) =>
  ensembleJson<EnsembleSubmitAck>(
    "POST",
    `/api/ensembles/${encodeURIComponent(runId)}/members/${encodeURIComponent(memberId)}/submit`,
    { result },
  );

/** Terminal-only history + private-ref deletion, confirmed by echoing the run id. */
export const deleteEnsemble = (id: string, confirmId: string) =>
  ensembleJson<{ deleted: true }>("DELETE", `/api/ensembles/${encodeURIComponent(id)}`, {
    confirmId,
  });

/**
 * Resolve a typed path to its canonical git repo root, validated server-side.
 * Used by the Foreman allowlist picker so a typo can't enter the trusted list -
 * a non-repo path comes back as an error rather than a silently-inert entry.
 */
export async function resolveRepo(
  path: string,
): Promise<
  | { ok: true; repoRoot: string; path: string }
  | { ok: false; error: string; reason?: typeof RESOLVE_REPO_NOT_A_REPOSITORY }
> {
  try {
    const res = await actionFetch("/api/repos/resolve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      repoRoot?: string;
      path?: string;
      error?: string;
      reason?: string;
    };
    if (!res.ok || !data.repoRoot) {
      const error = data.error ?? `HTTP ${res.status}`;
      // Only the one stable code is passed on; an unknown reason is just the error.
      return data.reason === RESOLVE_REPO_NOT_A_REPOSITORY
        ? { ok: false, error, reason: RESOLVE_REPO_NOT_A_REPOSITORY }
        : { ok: false, error };
    }
    // `path` is the CANONICAL form of what was asked about, which a caller needs when the
    // subdirectory matters. An older daemon does not send it; falling back to the root
    // reproduces the previous behaviour rather than failing the lookup.
    return { ok: true, repoRoot: data.repoRoot, path: data.path ?? data.repoRoot };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** A trusted-folder route's answer: the view, or the daemon's refusal sentence and status. */
export type TrustedFoldersResult<T> = { ok: true; view: T } | { ok: false; error: string; status?: number };

/**
 * How long a trusted-folder request may take, answer and body together. Longer than the daemon's
 * own repository-scan deadline (60 s), which a folder write or read can wait behind, so only a
 * request that is genuinely stuck runs out - and then the folder-write queue moves on rather than
 * holding every later folder change until the connection drops.
 */
export const TRUSTED_FOLDERS_REQUEST_TIMEOUT_MS = 90_000;

async function trustedFoldersRequest<T>(
  method: "GET" | "POST" | "DELETE",
  body?: unknown,
  url = "/api/trust/folders",
): Promise<TrustedFoldersResult<T>> {
  try {
    const signal = AbortSignal.timeout(TRUSTED_FOLDERS_REQUEST_TIMEOUT_MS);
    const res = await actionFetch(url, body === undefined ? { method, signal } : {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    const read = await res.json().then((data: T & { error?: string }) => ({ data }), () => null);
    if (!res.ok) return { ok: false, error: read?.data?.error ?? `HTTP ${res.status}`, status: res.status };
    // A success whose body cannot be read is not a view: never hand back `{}` as one.
    if (!read || read.data === null || typeof read.data !== "object") {
      return { ok: false, error: "The daemon's answer could not be read.", status: res.status };
    }
    return { ok: true, view: read.data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** What `POST /api/trust/grants` answered: the three lists after the write, or the refusal. */
export type TrustGrantChangeResult =
  | { ok: true; lists: TrustGrantChangesResult["lists"] }
  | { ok: false; error: string; status?: number };

/**
 * Change the Foreman, Workflows and GitHub Inspector allowlists by additions and removals the
 * daemon applies to the lists as it holds them, in one transaction (`trusted-folders` preview).
 * Trust's repository writes use this rather than replacing whole lists with the page's copies,
 * which could drop an entry another client saved since - a folder's, with its grant for every
 * repository inside it. All changes land or none do.
 */
export async function changeTrustGrants(changes: TrustGrantChanges["changes"]): Promise<TrustGrantChangeResult> {
  try {
    const res = await actionFetch("/api/trust/grants", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ changes }),
      // Answer and body together, so a stalled change ends as a refusal and an add can finish.
      signal: AbortSignal.timeout(TRUSTED_FOLDERS_REQUEST_TIMEOUT_MS),
    });
    const data = await res.json().then((body: { lists?: TrustGrantChangesResult["lists"]; error?: string }) => body, () => null);
    if (!res.ok) return { ok: false, error: data?.error ?? `HTTP ${res.status}`, status: res.status };
    if (!data?.lists) return { ok: false, error: "The daemon's answer could not be read.", status: res.status };
    return { ok: true, lists: data.lists };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Every trusted folder and the repositories it covers (`trusted-folders` preview). */
export const fetchTrustedFolders = () => trustedFoldersRequest<TrustedFoldersView>("GET");

/**
 * Trust a folder for Foreman, Workflows and GitHub Inspector, and index it when nothing indexed
 * covers it. A folder that cannot be indexed is refused, with nothing written.
 */
export const trustFolder = (path: string) => trustedFoldersRequest<TrustedFolderWriteResult>("POST", { path });

/**
 * Mark the arrivals the pane showed tagged **new** as seen, each with the `firstSeenAt` it was
 * drawn with. Answers the folder view after the write; arrivals the pane did not show stay new.
 */
export const markTrustedFolderArrivalsSeen = (arrivals: readonly { path: string; firstSeenAt: number }[]) =>
  trustedFoldersRequest<TrustedFolderWriteResult>("POST", { arrivals }, "/api/trust/folders/arrivals/seen");

/** Stop trusting a folder; `keepRepositories` first gives each covered repository its own grants. */
export const untrustFolder = (path: string, options: { keepRepositories?: boolean } = {}) =>
  trustedFoldersRequest<TrustedFolderWriteResult>("DELETE", { path, ...options });

/** A clone route's answer: the value, or the refusal with the stable `code` and gh's SSO link when it has them. */
export type RepoCloneResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string; code?: RepoCloneErrorCode; authorizeUrl?: string; status?: number };

/** Long enough for `gh repo view` (20 s) and the viewer's three `gh` calls, short of a hung daemon. */
export const REPO_CLONE_REQUEST_TIMEOUT_MS = 90_000;

async function repoCloneRequest<T>(
  method: "GET" | "PUT" | "POST",
  url: string,
  body?: unknown,
  /** The caller's own patience: aborting it ends this request, which the daemon sees as the caller leaving. */
  caller?: AbortSignal,
): Promise<RepoCloneResult<T>> {
  try {
    const timeout = AbortSignal.timeout(REPO_CLONE_REQUEST_TIMEOUT_MS);
    const signal = caller ? AbortSignal.any([timeout, caller]) : timeout;
    const res = await actionFetch(url, body === undefined ? { method, signal } : {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    const data = await res.json().then((value: unknown) => value, () => null) as
      | (T & { error?: string; code?: RepoCloneErrorCode; authorizeUrl?: string })
      | null;
    if (!res.ok) {
      return {
        ok: false,
        error: data?.error ?? `HTTP ${res.status}`,
        status: res.status,
        ...(data?.code ? { code: data.code } : {}),
        ...(data?.authorizeUrl ? { authorizeUrl: data.authorizeUrl } : {}),
      };
    }
    if (data === null || typeof data !== "object") {
      return { ok: false, error: "The daemon's answer could not be read.", status: res.status };
    }
    return { ok: true, value: data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** The clone folder, its suggestion and whether the index is managed by the environment (`repository-clone` flag). */
export const fetchCloneConfig = () => repoCloneRequest<RepoCloneConfigView>("GET", "/api/repos/clone/config");
/** Save the clone folder. Operator only: a request from an agent or the CLI is refused. */
export const saveCloneDirectory = (directory: string) =>
  repoCloneRequest<RepoCloneConfigView>("PUT", "/api/repos/clone/config", { directory });
/** What `gh` says about `owner/name` (or a github.com URL), and where a clone would land. */
export const resolveClone = (repository: string, directory?: string) =>
  repoCloneRequest<RepoCloneResolution>("POST", "/api/repos/clone/resolve", directory === undefined ? { repository } : { repository, directory });
/** Start a clone, or join the one already running for the same repository. */
export const startClone = (request: RepoCloneStart) =>
  repoCloneRequest<RepoCloneStarted>("POST", "/api/repos/clone", request);
/**
 * The picker's GitHub group: the signed-in account's recently pushed repositories (no `query`), or
 * a scoped name search (`query` of two or more characters). `signal` ends the request, so a search
 * the user has typed past never keeps a daemon call waiting.
 */
export const fetchGitHubRepositories = (query: string | null, signal?: AbortSignal) =>
  repoCloneRequest<GitHubRepositoriesView>(
    "GET",
    query === null ? "/api/github/repositories" : `/api/github/repositories?q=${encodeURIComponent(query)}`,
    undefined,
    signal,
  );
/** Active clone jobs first, then the last finished ones. */
export const fetchCloneJobs = () => repoCloneRequest<RepoClonesView>("GET", "/api/repos/clones");
/** Stop a clone and remove what it wrote. A job already finishing is left as it is (`cancelled: false`). */
export const cancelClone = (id: string) =>
  repoCloneRequest<{ job: RepoCloneJob; cancelled: boolean }>("POST", `/api/repos/clones/${encodeURIComponent(id)}/cancel`);

/**
 * What the Dispatch trust card may offer for one repository: which of Foreman, Workflows and
 * GitHub Inspector already cover it, and the trusted folder the daemon would accept for it.
 */
export const fetchRepositoryTrustOffer = (path: string, options: { fresh?: boolean } = {}) =>
  trustedFoldersRequest<TrustedRepositoryOffer>(
    "GET",
    undefined,
    `/api/trust/repositories?path=${encodeURIComponent(path)}${options.fresh ? "&fresh=1" : ""}`,
  );

/** The one-time Trusted folders offer Settings > Setup > Repositories shows an upgraded install. */
export const fetchTrustedFoldersOffer = () =>
  trustedFoldersRequest<TrustedFoldersOfferView>("GET", undefined, "/api/trust/folders/offer");

/**
 * Answer the Setup offer: trust the folders named (each a `path` the offer listed), or none for
 * **Not now**. All or nothing; a refusal leaves the offer pending.
 */
export const answerTrustedFoldersOffer = (trust: readonly string[]) =>
  trustedFoldersRequest<TrustedFoldersOfferView>("POST", { trust }, "/api/trust/folders/offer");

/** Trust one repository for Foreman, Workflows and GitHub Inspector, the Add repositories set. */
export const trustRepository = (path: string) =>
  trustedFoldersRequest<TrustedRepositoryWriteResult>("POST", { path }, "/api/trust/repositories");

/** What accepting a goal's objective answered: the full record, or the refusal. */
export type AcceptGoalResult =
  | { ok: true; goal: SessionGoal }
  | { ok: false; error: string; status?: number; unknown?: true };

/**
 * A write that got no answer (a timeout or a dropped connection) may still have committed, so
 * its outcome is unknown rather than a refusal. Null for any other error.
 */
function unansweredWrite(err: unknown): { ok: false; error: string; unknown: true } | null {
  if (err instanceof DOMException && err.name === "TimeoutError") {
    return { ok: false, error: "the daemon did not answer in time", unknown: true };
  }
  if (err instanceof TypeError) return { ok: false, error: err.message, unknown: true };
  return null;
}

/**
 * POST the accept route and hand back the full goal it answers with. Its own fetch rather than
 * `post`, which spreads the body into an `ActionResult` and would mix the record's fields with
 * the transport's. Never throws.
 */
async function acceptGoal(id: string, timeoutMs?: number): Promise<AcceptGoalResult> {
  try {
    const res = await actionFetch(`/api/sessions/${encodeURIComponent(id)}/goal/accept`, {
      method: "POST",
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
    const data = (await res.json().catch(() => ({}))) as SessionGoal & { error?: string };
    if (!res.ok) return { ok: false, error: data.error ?? `HTTP ${res.status}`, status: res.status };
    return { ok: true, goal: data };
  } catch (err) {
    const unanswered = timeoutMs ? unansweredWrite(err) : null;
    if (unanswered) return unanswered;
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** What an intent edit or revert answered: the new Goal, or the refusal and the Goal it saw. */
export type EditIntentResult =
  | { ok: true; goal: SessionGoal; change: SessionIntentChange | null; notice: IntentNoticeStatus }
  | { ok: false; error: string; status?: number; goal?: SessionGoal; unknown?: true };

/**
 * How long the Intent tab waits for the daemon before giving up on a read or a write, so an
 * unanswered request ends in Retry or an error rather than a tab left loading or busy.
 */
export const INTENT_REQUEST_TIMEOUT_MS = 15_000;

/** PUT an intent edit or revert (`editable-intent`). Its own fetch for `acceptGoal`'s reason. */
async function editIntent(id: string, body: IntentEdit): Promise<EditIntentResult> {
  try {
    const res = await actionFetch(`/api/sessions/${encodeURIComponent(id)}/intent`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(INTENT_REQUEST_TIMEOUT_MS),
    });
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      goal?: SessionGoal;
      change?: SessionIntentChange;
      notice?: IntentNoticeStatus;
    };
    if (!res.ok || !data.goal) {
      return { ok: false, error: data.error ?? `HTTP ${res.status}`, status: res.status, ...(data.goal ? { goal: data.goal } : {}) };
    }
    return { ok: true, goal: data.goal, change: data.change ?? null, notice: data.notice ?? "skipped" };
  } catch (err) {
    const unanswered = unansweredWrite(err);
    if (unanswered) return unanswered;
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** What the stop-asking switch answered: the grant as it now stands, or the refusal. */
export type SetIntentStopAskingResult =
  | { ok: true; stopAsking: IntentStopAsking }
  | { ok: false; error: string; status?: number };

async function setIntentStopAsking(
  taskId: string,
  body: { enabled: boolean; sessionId: string; intentClick?: string },
): Promise<SetIntentStopAskingResult> {
  try {
    const res = await actionFetch(`/api/tasks/${encodeURIComponent(taskId)}/intent-stop-asking`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(INTENT_REQUEST_TIMEOUT_MS),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string; stopAsking?: IntentStopAsking };
    if (!res.ok || !data.stopAsking) return { ok: false, error: data.error ?? `HTTP ${res.status}`, status: res.status };
    return { ok: true, stopAsking: data.stopAsking };
  } catch (err) {
    // No answer may still have committed: the switch rereads the setting after every attempt.
    const unanswered = unansweredWrite(err);
    if (unanswered) return { ok: false, error: `${unanswered.error}, so the setting may or may not have changed` };
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** What **Apply to this run** answered: the adoption's intent version, or the refusal. */
export type AdoptRunIntentResult =
  | { ok: true; objectiveVersion: number }
  | { ok: false; error: string; status?: number };

/** POST **Apply to this run** (`editable-intent`, phase 3). Its own fetch for `editIntent`'s reason. */
async function adoptRunIntent(
  runId: string,
  body: { expectedObjectiveVersion: number; intentClick?: string },
): Promise<AdoptRunIntentResult> {
  try {
    const res = await actionFetch(`/api/workflow-runs/${encodeURIComponent(runId)}/adopt-intent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(INTENT_REQUEST_TIMEOUT_MS),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string; adoption?: { objectiveVersion: number } };
    if (!res.ok || !data.adoption) return { ok: false, error: data.error ?? `HTTP ${res.status}`, status: res.status };
    return { ok: true, objectiveVersion: data.adoption.objectiveVersion };
  } catch (err) {
    // No answer may still have committed: the Intent tab rereads the runs after every attempt.
    const unanswered = unansweredWrite(err);
    if (unanswered) return { ok: false, error: `${unanswered.error}, so the intent may or may not have been applied` };
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * The newest repository list this window has received, with when the daemon's scan behind it
 * started. Null before the first list lands, and again after the indexed directories change:
 * a list of other directories is not an answer, and opening a picker on one would offer a
 * repository the operator just removed.
 */
let lastRepos: { repos: string[]; scannedAt: number; identity: string | null } | null = null;

/** Told whenever the window drops its list, so a picker already open stops offering it. */
const repoListDropListeners = new Set<() => void>();

/** Subscribe to the window dropping its repository list. Returns the unsubscribe. */
export function onCachedReposDropped(listener: () => void): () => void {
  repoListDropListeners.add(listener);
  return () => {
    repoListDropListeners.delete(listener);
  };
}

/** The newest repository list this window has received, for a picker to open on before it asks. */
export function cachedRepos(): string[] | null {
  return lastRepos?.repos ?? null;
}

/** Bumped by `forgetCachedRepos`, so a read sent before the change cannot repopulate the list. */
let repoCacheGeneration = 0;

/**
 * The index identity the daemon last announced to this window, or null before the first
 * announcement and after `forgetCachedRepos`. Tracked even while no list is held: a first
 * load in flight when the directories change must not be answered by the index that was.
 * Only an announcement sets it; while it is unknown, any answer is taken.
 */
let announcedIdentity: string | null = null;

/**
 * Forget the window's repository list - the indexed directories changed or were restored.
 *
 * Also drops every read already sent (they answer for the directories that were) and the
 * announced identity, so answers are taken again until the next announcement: the window that
 * saved hears its own `repo_index_changed` only after its PUT, and must not refuse the new
 * index meanwhile.
 */
export function forgetCachedRepos(): void {
  lastRepos = null;
  announcedIdentity = null;
  repoCacheGeneration += 1;
  for (const listener of Array.from(repoListDropListeners)) listener();
}

/**
 * The daemon named the index it walks now (on the SSE snapshot, and on `repo_index_changed`).
 * A list answering for any other index is dropped; a list answering for this one is kept -
 * which is what lets a reconnect under load keep the list the picker most needs, while one
 * that missed a directory change while disconnected still lets go of a stale list.
 */
export function noteRepoIndexIdentity(identity: string): void {
  if (identity === REPO_INDEX_IDENTITY_UNKNOWN) {
    // The daemon cannot vouch for any index right now: let go of what is held, and take the
    // next real answer rather than refuse it against an identity that is not one.
    if (lastRepos !== null || announcedIdentity !== null) forgetCachedRepos();
    return;
  }
  const superseded = announcedIdentity !== null && announcedIdentity !== identity;
  const stale = lastRepos !== null && lastRepos.identity !== identity;
  // A changed index forgets even when no list is held yet: that is what drops a first load
  // still in flight for the directories that were, and tells an open picker to ask again.
  if (superseded || stale) forgetCachedRepos();
  announcedIdentity = identity;
}

/**
 * Fetch the workspace's git repos (dispatch bases). Never throws: a read that fails answers
 * with the newest list this window has, or [] when it has none.
 *
 * The daemon answers from its last scan and rescans behind it. `rescan` asks it to wait for
 * a scan started after the request instead, so a checkout cloned a moment ago is included.
 *
 * Answers are ordered by the scan behind them, not by arrival: a caller that sends both
 * reads can receive the rescan first, and the ordinary one landing after it must not put
 * the older list back. The answer is always the newest list held, so a caller rendering it
 * never shows a regression either.
 */
export async function fetchRepos(options: { rescan?: boolean } = {}): Promise<string[]> {
  return (await fetchReposAnswer(options)).repos;
}

/**
 * How one repository read ended, for a caller that must tell an empty index from no answer.
 *
 * - `answered`: the daemon answered for the current index; `repos` is the newest list held.
 * - `held`: the read failed, and `repos` is the list the window already had.
 * - `failed`: the read failed and the window holds no list; `repos` is [] and means nothing.
 * - `dropped`: the indexed directories changed while it was out (or its answer named another
 *   index), so it says nothing about the current one. A picker that hears `onCachedReposDropped`
 *   has already asked again; this answer is not for it.
 */
export type RepoReadOutcome = "answered" | "held" | "failed" | "dropped";

/** `fetchRepos`, with how the read ended. Never throws; a read that `signal` stops ends as a failed one. */
export async function fetchReposAnswer(
  options: { rescan?: boolean; signal?: AbortSignal } = {},
): Promise<{ repos: string[]; outcome: RepoReadOutcome }> {
  // Captured before the request: one sent before the directories changed answers for the
  // directories that were, and is dropped rather than cached or returned.
  const generation = repoCacheGeneration;
  // What this window had heard when it asked - see the identity check below.
  const announcedAtSend = announcedIdentity;
  const held = (): string[] => lastRepos?.repos ?? [];
  const failure = (): { repos: string[]; outcome: RepoReadOutcome } =>
    generation !== repoCacheGeneration
      ? { repos: held(), outcome: "dropped" }
      : { repos: held(), outcome: lastRepos ? "held" : "failed" };
  try {
    const res = await actionFetch(options.rescan ? "/api/repos?rescan=1" : "/api/repos", options.signal ? { signal: options.signal } : {});
    if (!res.ok || generation !== repoCacheGeneration) return failure();
    const data = (await res.json()) as unknown;
    if (!Array.isArray(data) || generation !== repoCacheGeneration) return failure();
    // The daemon stamps each scan uniquely and increasingly, so only a strictly later stamp
    // is a newer scan. A daemon too old to stamp is taken in arrival order, as before.
    const header = res.headers.get(REPOS_SCANNED_AT_HEADER);
    const stamp = header === null ? Number.NaN : Number(header);
    const scannedAt = Number.isFinite(stamp) ? stamp : 0;
    const identity = res.headers.get(REPO_INDEX_IDENTITY_HEADER);
    // An answer for an index other than the one announced. Which of the two is newer is
    // decided by whether an announcement landed while this read was out:
    //  - one did (including the very first): the answer may predate it, so it is dropped -
    //    the announcement already made the window forget, and an open picker asked again.
    //  - none did: the daemon answered after everything this window has heard, so the index
    //    moved on while it was not listening (a dropped event stream). The answer is the
    //    news: the old list goes, an open picker is told, and this list is the new one.
    if (announcedIdentity !== null && identity !== null && identity !== announcedIdentity) {
      if (announcedIdentity !== announcedAtSend) return { repos: held(), outcome: "dropped" };
      forgetCachedRepos();
      announcedIdentity = identity;
      lastRepos = { repos: data as string[], scannedAt, identity };
      return { repos: held(), outcome: "answered" };
    }
    // A list for a different index is never compared by stamp: it replaces the old one.
    if (!lastRepos || lastRepos.identity !== identity || scannedAt === 0 || scannedAt > lastRepos.scannedAt) {
      lastRepos = { repos: data as string[], scannedAt, identity };
    }
    return { repos: held(), outcome: "answered" };
  } catch {
    return failure();
  }
}

/**
 * The repositories Trust has granted the Workflows cell, for a picker that wants to offer
 * them first. Never throws - [] on failure, which degrades a picker rather than a page.
 *
 * A read of POLICY, not of the Command catalog: the catalog rides the SSE snapshot and is
 * never fetched a second time. This is the one fact the Library's Command editor needs that
 * lives in the workflow config blob, and it is read once because a consent grant moves about
 * as often as the app itself.
 */
export async function fetchWorkflowRepoAllowlist(): Promise<string[]> {
  try {
    const res = await actionFetch("/api/workflows/config");
    if (!res.ok) return [];
    const data = (await res.json()) as { repoAllowlist?: unknown };
    return Array.isArray(data.repoAllowlist) ? (data.repoAllowlist as string[]) : [];
  } catch {
    return [];
  }
}

/** What decides the after-work workflow of a task nobody chose one for. */
export type WorkflowDefaults = Pick<WorkflowConfig, "kindWorkflowDefaults" | "builtinDefaults">;

/**
 * The per-kind dispatch defaults from Settings and the built-ins behind them, or null when the
 * config cannot be read.
 *
 * The one read of these rows for surfaces that need nothing else from the workflow config.
 * Null is "not known", never "none configured": a caller must not resolve a kind against it
 * as though it were `{}`, which would pass a built-in off as the operator's choice.
 */
export async function fetchKindWorkflowDefaults(): Promise<WorkflowDefaults | null> {
  try {
    const res = await actionFetch("/api/workflows/config");
    if (!res.ok) return null;
    const { kindWorkflowDefaults, builtinDefaults } = (await res.json()) as Partial<WorkflowDefaults>;
    return kindWorkflowDefaults && builtinDefaults ? { kindWorkflowDefaults, builtinDefaults } : null;
  } catch {
    return null;
  }
}

/**
 * The refusal body is KEPT, not reduced to its message. A route that answers a conflict
 * with structure - what a destructive action would cost, which the caller then renders -
 * would otherwise have that structure thrown away here, and every such route would have
 * to bypass this helper to be usable. `T` is how a caller names what it expects back.
 */
async function request<T extends ActionResult = ActionResult>(
  method: string,
  path: string,
  body?: unknown,
  options: { signal?: AbortSignal; headers?: Record<string, string> } = {},
): Promise<T> {
  try {
    const res = await actionFetch(path, {
      method,
      headers: { ...(body ? { "content-type": "application/json" } : {}), ...options.headers },
      body: body ? JSON.stringify(body) : undefined,
      signal: options.signal,
    });
    const data = (await res.json().catch(() => ({}))) as T;
    options.signal?.throwIfAborted();
    if (!res.ok) {
      return { ...data, ok: false, error: data.error ?? `HTTP ${res.status}`, status: res.status };
    }
    // Task endpoints return the Task object (no `ok` field); a 2xx is success.
    // Errors always arrive as a non-2xx (handled above), so this can't mask one.
    return { ...data, ok: true, status: res.status };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) } as T;
  }
}

const systemNotificationPath = (id: string, action: "acknowledge" | "fix" | "retry") =>
  `/api/system-notifications/${encodeURIComponent(id)}/${action}`;

/** How long Acknowledge and Fix with agent wait for the daemon before the card's controls come back. */
const SYSTEM_NOTIFICATION_REQUEST_MS = 15_000;
/** Retry waits longer: the daemon answers only once the failed work has run again. */
const SYSTEM_NOTIFICATION_RETRY_MS = 120_000;
const NO_ANSWER_IN_TIME = "the daemon did not answer in time";

async function systemNotificationAction<T extends ActionResult>(id: string, action: "acknowledge" | "fix"): Promise<T> {
  const signal = AbortSignal.timeout(SYSTEM_NOTIFICATION_REQUEST_MS);
  const result = await post<T>(systemNotificationPath(id, action), {}, { signal });
  return result.ok || !signal.aborted ? result : { ...result, error: NO_ANSWER_IN_TIME };
}

const post = <T extends ActionResult = ActionResult>(path: string, body?: unknown, options?: { signal?: AbortSignal }) =>
  request<T>("POST", path, body, options);

/**
 * How long an unstarted workflow's Submit now or Accept intent and start workflow may wait for
 * the daemon. A start reserves the session's evidence, so it gets longer than an intent answer.
 * A timeout reads as a failed request and re-enables the control; the retry is safe, because the
 * daemon keys the start on the episode and answers a repeat with the run it already started.
 */
const UNSTARTED_WORKFLOW_REQUEST_MS = 30_000;
/**
 * How long Check now waits before its button comes back. Longer than the daemon gives one reading
 * of a repository (`GIT_FETCH_LIMITS.timeMs`), so a slow repository still says why it failed.
 */
const UI_PLUGIN_CHECK_REQUEST_MS = 90_000;
const put = <T extends ActionResult = ActionResult>(path: string, body?: unknown, options?: { signal?: AbortSignal; headers?: Record<string, string> }) =>
  request<T>("PUT", path, body, options);
const patch = (path: string, body?: unknown) => request("PATCH", path, body);

/** How long saving the cost dashboard's sizes may take before its form can be used again. */
const COST_SETTINGS_REQUEST_MS = 15_000;
const del = (path: string) => request("DELETE", path);

/** How long one try at a plugin's change may take before it is asked for again. */
const UI_PLUGIN_OPERATION_REQUEST_MS = 15_000;

/** How long a batch mark-read may wait for the daemon (`markVoiceRepliesReadBatch`). */
const voiceReplyBatchRequestMs = 30_000;
type VoiceReplyBatchResult = ActionResult & { clearedIds?: string[]; alreadyHandledIds?: string[]; code?: string };

const pullRequestWritingPath = "/api/skills/pull-request-writing";
const pullRequestWritingRequestMs = 5000;
type PullRequestWritingSettingsResult = ActionResult & Partial<PullRequestWritingSettings>;

export async function readPullRequestWritingSettings(signal?: AbortSignal): Promise<PullRequestWritingSettingsResult> {
  const deadline = AbortSignal.timeout(pullRequestWritingRequestMs);
  const result = await request<PullRequestWritingSettingsResult>("GET", pullRequestWritingPath, undefined, {
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
  return deadline.aborted && !signal?.aborted
    ? { ok: false, error: "Loading the active instructions timed out." }
    : result;
}
export async function savePullRequestWritingSettings(update: PullRequestWritingUpdate): Promise<PullRequestWritingSettingsResult> {
  const deadline = AbortSignal.timeout(pullRequestWritingRequestMs);
  const result = await put<PullRequestWritingSettingsResult>(pullRequestWritingPath, { ...update, format: "body" }, { signal: deadline });
  return deadline.aborted
    ? { ok: false, error: "Saving the instructions timed out. Review the active revision before retrying." }
    : result;
}

/**
 * How long voice practice waits for start or stop, and for the repository list a start needs.
 * Start and stop may wait on the daemon closing up to two earlier agents, 10 seconds each
 * (`PRACTICE_STOP_WAIT_MS` in `routes.ts`), so this leaves room.
 */
export const VOICE_PRACTICE_REQUEST_MS = 60_000;

/**
 * How long **New call sign** waits for the daemon. The rename waits out any titling still running
 * for the task, so this leaves room for that; a request that never answers must not leave the
 * button disabled.
 */
export const PRACTICE_CALL_SIGN_REQUEST_MS = 30_000;

const WHATS_NEW_ACK_TIMEOUT_MS = 5_000;

function voiceSpeechRequestOptions(cancel?: AbortSignal): { signal: AbortSignal } {
  const deadline = AbortSignal.timeout(5000);
  return { signal: cancel ? AbortSignal.any([cancel, deadline]) : deadline };
}

// ---- Recurring Missions ----
//
// Typed helpers over the schedule routes, everything Phase 4 needs to preview, save,
// enable/pause, Run now, archive, and page history without inventing a payload. Preview
// returns the daemon's own `SchedulePreviewResult` - the browser does no date math - and the
// mutations PRESERVE the validation field so the editor can put a refusal under the input
// that caused it. History is on-demand only: no interval, no effect poller, no global
// collection. The live catalog is SSE-owned (see `useEventStream`).

/** The editable definition the preview, create, and update routes accept. */
export interface ScheduleDefinitionPayload {
  name: string;
  expression: string;
  timezone: string;
  overlapPolicy: ScheduleOverlapPolicy;
  missedPolicy: ScheduleMissedPolicy;
  completionPolicy: ScheduleCompletionPolicy;
  template: ScheduleTemplate;
}

/** The definition plus the knobs a preview alone needs (count, standby window, self-exclude). */
export interface SchedulePreviewPayload extends ScheduleDefinitionPayload {
  count?: number;
  after?: number;
  sleepStartedAt?: number;
  resumedAt?: number;
  excludeScheduleId?: string;
}

export interface ScheduleMutationResult extends ActionResult {
  schedule?: MissionSchedule;
  /** The input a validation refusal belongs to, so the editor can attach the message. */
  field?: ScheduleValidationField;
}

export interface RunScheduleNowResult extends ActionResult {
  /** The occurrence the run recorded - its own status says whether work was filed or skipped. */
  occurrence?: ScheduleOccurrence;
  schedule?: MissionSchedule;
}

/** A create/update/enable/archive that returns the canonical schedule, field errors intact. */
async function scheduleMutation(path: string, body?: unknown): Promise<ScheduleMutationResult> {
  try {
    const res = await actionFetch(path, {
      method: "POST",
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json().catch(() => ({}))) as Partial<MissionSchedule> & {
      error?: string;
      field?: ScheduleValidationField;
    };
    if (!res.ok) {
      return { ok: false, error: data.error ?? `HTTP ${res.status}`, field: data.field, status: res.status };
    }
    return { ok: true, schedule: data as MissionSchedule, status: res.status };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Enumerate an unsaved cadence without writing anything. Returns the daemon's own result. */
export async function previewSchedule(payload: SchedulePreviewPayload): Promise<SchedulePreviewResult> {
  try {
    const res = await actionFetch("/api/schedules/preview", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = (await res.json().catch(() => ({}))) as SchedulePreviewResult & {
      error?: string;
      field?: ScheduleValidationField;
    };
    if (!res.ok) {
      return { ok: false, error: { field: data.field ?? "expression", message: data.error ?? `HTTP ${res.status}` } };
    }
    return data;
  } catch (err) {
    return { ok: false, error: { field: "expression", message: err instanceof Error ? err.message : String(err) } };
  }
}

/** Save a new schedule. `enabled` is explicit: Save paused sends false, Save & enable true. */
export const createSchedule = (payload: ScheduleDefinitionPayload & { enabled: boolean }) =>
  scheduleMutation("/api/schedules", payload);

export const updateSchedule = (id: string, payload: ScheduleDefinitionPayload) =>
  scheduleMutation(`/api/schedules/${encodeURIComponent(id)}/update`, payload);

export const setScheduleEnabled = (id: string, enabled: boolean) =>
  scheduleMutation(`/api/schedules/${encodeURIComponent(id)}/set-enabled`, { enabled });

export const archiveSchedule = (id: string) =>
  scheduleMutation(`/api/schedules/${encodeURIComponent(id)}/archive`, {});

/** Return an archived mission to the live catalog, paused. */
export const unarchiveSchedule = (id: string) =>
  scheduleMutation(`/api/schedules/${encodeURIComponent(id)}/unarchive`, {});

/**
 * Archived missions, newest archive first. On demand only: the live catalog is SSE-owned and
 * excludes them, and this list is read when the operator opens the rail's Archived filter.
 */
export const fetchArchivedSchedules = () => fetchJson<MissionSchedule[]>("/api/schedules/archived");

/** Permanently delete a mission, live or archived. The route requires `confirm: true`. */
export async function deleteSchedule(id: string): Promise<ActionResult> {
  try {
    const res = await actionFetch(`/api/schedules/${encodeURIComponent(id)}/delete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true }),
    });
    if (res.ok) return { ok: true, status: res.status };
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    return { ok: false, error: data.error ?? `HTTP ${res.status}`, status: res.status };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** File this mission's work now, paused or not, without touching the cron cursor. */
export async function runScheduleNow(id: string): Promise<RunScheduleNowResult> {
  try {
    const res = await actionFetch(`/api/schedules/${encodeURIComponent(id)}/run-now`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    const data = (await res.json().catch(() => ({}))) as {
      occurrence?: ScheduleOccurrence;
      schedule?: MissionSchedule;
      error?: string;
    };
    if (!res.ok) return { ok: false, error: data.error ?? `HTTP ${res.status}`, status: res.status };
    return { ok: true, occurrence: data.occurrence, schedule: data.schedule, status: res.status };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * One page of a schedule's occurrence history, newest first, paged by an opaque `before`
 * cursor. On-demand only - deliberately not wired into any interval, effect poller, or
 * global collection - and it carries the schedule (including an archived one) so a
 * generated task can deep-link here after the schedule leaves the catalog.
 */
export async function fetchScheduleHistory(
  id: string,
  cursor: { before?: number | null; limit?: number } = {},
): Promise<ScheduleHistoryPage | null> {
  const result = await fetchScheduleHistoryPage(id, cursor);
  return result.ok ? result.page : null;
}

/**
 * The same read, saying WHY it failed. `missing` is the daemon answering 404: there is no
 * schedule under this id any more, which for a generated task's deep link means the mission
 * was deleted - a state to show plainly, not a load error to retry.
 */
export async function fetchScheduleHistoryPage(
  id: string,
  cursor: { before?: number | null; limit?: number } = {},
): Promise<{ ok: true; page: ScheduleHistoryPage } | { ok: false; missing: boolean }> {
  const params = new URLSearchParams();
  if (cursor.before != null) params.set("before", String(cursor.before));
  if (cursor.limit != null) params.set("limit", String(cursor.limit));
  const query = params.toString();
  try {
    const res = await actionFetch(
      `/api/schedules/${encodeURIComponent(id)}/occurrences${query ? `?${query}` : ""}`,
    );
    if (!res.ok) return { ok: false, missing: res.status === 404 };
    return { ok: true, page: (await res.json()) as ScheduleHistoryPage };
  } catch {
    return { ok: false, missing: false };
  }
}

/**
 * Fetch a session's work queue, saying WHICH kind of nothing it got.
 *
 * `fetchJson` collapses "this session has no queue" (a 200 with a null body) and
 * "the request failed" into the same null, and those two must never render the
 * same: a populated queue whose GET fails would otherwise draw as an empty one,
 * under an add box, inviting the human to re-queue work that already exists.
 */
export async function fetchQueue(
  id: string,
): Promise<{ ok: true; queue: SessionQueue | null } | { ok: false }> {
  try {
    const res = await actionFetch(`/api/sessions/${encodeURIComponent(id)}/queue`);
    if (!res.ok) return { ok: false };
    return { ok: true, queue: (await res.json()) as SessionQueue | null };
  } catch {
    return { ok: false };
  }
}

/** The newest turns of a session's conversation, or null on a failed read. */
export const fetchTranscriptTail = (id: string, signal?: AbortSignal) =>
  fetchJsonWithSignal<{ messages?: TranscriptMessage[]; truncated?: boolean }>(`/api/sessions/${encodeURIComponent(id)}/transcript`, signal);

/**
 * The page of turns immediately before a byte offset - the conversation panel's
 * scroll-back.
 *
 * The live stream deliberately opens on a bounded tail, so this is the only way to reach
 * a turn older than it. Anchored in bytes because that is the one currency an
 * append-only file indexes for free, and each page reports the `start` that anchors the
 * next call - see `transcript-history.ts` for why the ranges must abut exactly.
 */
export async function fetchTranscriptBefore(
  id: string,
  before: number,
  signal?: AbortSignal,
): Promise<
  | { ok: true; messages: TranscriptMessage[]; start: number; end: number; atStart: boolean; spokenDeferred?: true }
  | { ok: false; error: string }
> {
  try {
    const res = await actionFetch(
      `/api/sessions/${encodeURIComponent(id)}/transcript?before=${encodeURIComponent(String(before))}`,
      { signal },
    );
    const data = (await res.json().catch(() => ({}))) as {
      messages?: TranscriptMessage[];
      start?: number;
      end?: number;
      spokenDeferred?: true;
      atStart?: boolean;
      error?: string;
    };
    if (!res.ok || !data.messages || typeof data.start !== "number" || typeof data.end !== "number") {
      return { ok: false, error: data.error ?? `HTTP ${res.status}` };
    }
    return {
      ok: true,
      messages: data.messages,
      start: data.start,
      end: data.end,
      ...(data.spokenDeferred && { spokenDeferred: true }),
      // A response that omits the flag is treated as "nothing older", which stops the
      // scroll-back rather than looping on an anchor the server never moved.
      atStart: data.atStart ?? true,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The tool call that launched a session's background sub-agent, as its transcript file
 * records it - null when it records none. "Jump to launch" asks this for an agent whose
 * source did not name its launching call; see the route for why the file answers it.
 */
export async function fetchSubagentLaunch(
  sessionId: string,
  agentId: string,
): Promise<{ ok: true; toolUseId: string | null } | { ok: false; error: string }> {
  try {
    const res = await actionFetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(agentId)}/launch`,
    );
    const data = (await res.json().catch(() => ({}))) as { toolUseId?: unknown; error?: string };
    if (!res.ok) return { ok: false, error: data.error ?? `HTTP ${res.status}` };
    return { ok: true, toolUseId: typeof data.toolUseId === "string" && data.toolUseId ? data.toolUseId : null };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function fetchSessionFiles(
  id: string,
): Promise<{ ok: true; files: SessionFileEntry[] } | { ok: false; error: string; status?: number }> {
  try {
    const res = await actionFetch(`/api/sessions/${encodeURIComponent(id)}/files`);
    const data = (await res.json().catch(() => ({}))) as { files?: SessionFileEntry[]; error?: string };
    // `status` is the daemon's answer, absent when it never answered: a caller that must tell "the
    // checkout is gone" from "the daemon could not be reached" reads it with `sessionCheckoutIsGone`.
    if (!res.ok || !data.files) return { ok: false, error: data.error ?? `HTTP ${res.status}`, status: res.status };
    return { ok: true, files: data.files };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function fetchSessionFile(
  id: string,
  path: string,
  signal?: AbortSignal,
): Promise<{ ok: true; file: SessionFileDocument } | { ok: false; error: string }> {
  try {
    const res = await actionFetch(
      `/api/sessions/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`,
      { signal },
    );
    const data = (await res.json().catch(() => ({}))) as SessionFileDocument & { error?: string };
    if (!res.ok) return { ok: false, error: data.error ?? `HTTP ${res.status}` };
    return { ok: true, file: data };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** What a re-check of an open document found. */
export type SessionFileRecheck =
  | { ok: true; unchanged: true }
  | { ok: true; unchanged: false; file: SessionFileDocument }
  | { ok: false; error: string };

/**
 * Re-read a file only if it has moved past `known`, the revision the reader already holds.
 *
 * `unchanged` carries no text, so re-checking an open document costs a hash on the daemon
 * rather than the document over the wire.
 */
export async function fetchSessionFileIfChanged(
  id: string,
  path: string,
  known: string,
): Promise<SessionFileRecheck> {
  try {
    const res = await actionFetch(
      `/api/sessions/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`
        + `&known=${encodeURIComponent(known)}`,
    );
    const data = (await res.json().catch(() => ({}))) as
      & SessionFileDocument
      & { error?: string; unchanged?: boolean };
    if (!res.ok) return { ok: false, error: data.error ?? `HTTP ${res.status}` };
    if (data.unchanged === true) return { ok: true, unchanged: true };
    return { ok: true, unchanged: false, file: data };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Which "Open in" targets this build has, and whether the daemon's host can use each.
 *
 * Null on failure, not an empty list: an empty list is a real answer meaning "this build
 * registers no targets", and drawing it for a failed fetch would hide the control rather
 * than say why. See `useOpenTargets`.
 */
export const fetchOpenTargets = () =>
  fetchJson<{ targets: OpenTargetView[] }>("/api/open-targets");

/**
 * Which terminals the daemon's host can open a window in.
 *
 * Null on failure for `fetchOpenTargets`'s reason: an empty list would be a real answer,
 * and drawing it for a dropped connection reads as "you have no terminals". See
 * `useTerminalTargets`.
 */
export const fetchTerminalTargets = () =>
  fetchJson<{ targets: TerminalTargetView[] }>("/api/terminal-targets");

/**
 * Park a dropped image on the daemon's disk, resolving to the path an agent can
 * read. Never throws - maps failures into the shape, like the other uploaders
 * here, because a failed drop is a chip that says why, not a broken compose box.
 */
export async function uploadImage(
  file: File,
): Promise<
  | { ok: true; upload: Attachment; uploadId: string; bytes: number }
  | { ok: false; error: string }
> {
  try {
    const body = new FormData();
    body.append("file", file);
    const res = await actionFetch("/api/uploads", { method: "POST", body });
    const data = (await res.json().catch(() => ({}))) as Partial<Attachment> & {
      uploadId?: string;
      bytes?: number;
      error?: string;
    };
    if (!res.ok) return { ok: false, error: data.error ?? `HTTP ${res.status}` };
    if (!data.path || !data.name) return { ok: false, error: "upload returned no path" };
    if (!data.uploadId || !Number.isInteger(data.bytes) || (data.bytes ?? 0) <= 0) {
      return { ok: false, error: "upload returned no workflow locator" };
    }
    return {
      ok: true,
      upload: { path: data.path, name: data.name },
      uploadId: data.uploadId,
      bytes: data.bytes!,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Public product reporting, all three calls in one place.
 *
 * The browser sends REPORTER CONTENT ONLY. Target repository, the three labels, the
 * `dashboard` source, the environment block and the rendered Markdown body are the daemon's,
 * derived per call from Phase 1's service - so there is nothing here for a stale tab, a
 * crafted draft or a well-meaning refactor to steer.
 *
 * None of the three throw. A report form that vanished into a rejected promise would lose a
 * draft someone just wrote, so a transport failure arrives as an ordinary typed outcome the
 * modal can draw beside the fields that are still on screen.
 */
export async function fetchProductIssuePreflight(): Promise<ProductIssuePreflight> {
  try {
    const res = await actionFetch("/api/product-issues/preflight");
    const data = (await res.json().catch(() => null)) as ProductIssuePreflight | null;
    if (!data || typeof data.ready !== "boolean") {
      return {
        ready: false,
        target: null,
        attachments: { enabled: false, reason: null },
        problems: [{ code: "invalid-target", message: `Mission Control replied HTTP ${res.status}` }],
      };
    }
    return data;
  } catch (err) {
    return {
      ready: false,
      target: null,
      attachments: { enabled: false, reason: null },
      problems: [
        {
          code: "invalid-target",
          message: err instanceof Error ? err.message : String(err),
        },
      ],
    };
  }
}

export async function previewProductIssue(
  request: ProductIssueRequest,
): Promise<ProductIssuePreviewResponse> {
  try {
    const res = await actionFetch("/api/product-issues/preview", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    const data = (await res.json().catch(() => null)) as ProductIssuePreviewResponse | null;
    if (!data || !("outcome" in data)) {
      return {
        outcome: "configuration",
        message: `Mission Control could not build the preview (HTTP ${res.status})`,
        retrySafe: true,
      };
    }
    return data;
  } catch (err) {
    return {
      outcome: "configuration",
      message: err instanceof Error ? err.message : String(err),
      retrySafe: true,
    };
  }
}

/**
 * Take the confirming step for the report on screen.
 *
 * The dashboard immediately spends the returned grant in the same Report action. Keeping this
 * separate from preview ensures that reading or editing does not mint publishing authority.
 *
 * Never throws, like every mutator here; a failure is a retry-safe refusal because confirming
 * reaches no `gh` and publishes nothing.
 */
export async function confirmProductIssue(
  request: ProductIssueRequest,
): Promise<ProductIssueConfirmResponse> {
  try {
    const res = await actionFetch("/api/product-issues/confirm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    const data = (await res.json().catch(() => null)) as ProductIssueConfirmResponse | null;
    if (!data || !("outcome" in data)) {
      return {
        outcome: "refused",
        message: `Mission Control could not confirm the report (HTTP ${res.status})`,
        retrySafe: true,
      };
    }
    return data;
  } catch (err) {
    return {
      outcome: "refused",
      message: err instanceof Error ? err.message : String(err),
      retrySafe: true,
    };
  }
}

/**
 * File the confirmed report.
 *
 * `confirmationToken` is the single-use grant returned by `confirmProductIssue` for the
 * preview that is on screen right now - the one a person read, and then confirmed. It is
 * deliberately not fetched at press time: anything requested inside the click handler could
 * return content React never rendered, which would publish something nobody was shown.
 *
 * A network error here is `unknown`, NOT a refusal: the request may well have created a
 * public issue, and telling someone it is safe to retry is how a duplicate gets filed.
 */
export async function submitProductIssue(
  request: ProductIssueRequest,
  confirmationToken: string,
): Promise<ProductIssueSubmitResult> {
  try {
    const res = await actionFetch("/api/product-issues", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...request, confirmationToken }),
    });
    const data = (await res.json().catch(() => null)) as ProductIssueSubmitResult | null;
    if (!data || !("outcome" in data)) {
      return {
        outcome: "unknown",
        message:
          `Mission Control replied HTTP ${res.status} without a result; ` +
          "check the target repository before reporting this again",
        retrySafe: false,
      };
    }
    return data;
  } catch (err) {
    return {
      outcome: "unknown",
      message:
        `${err instanceof Error ? err.message : String(err)} - the issue may exist, ` +
        "so check the target repository before reporting this again",
      retrySafe: false,
    };
  }
}

/**
 * Turn the Keep Awake mode on or off: `PUT /api/keep-awake`. The daemon remembers the choice
 * across restarts and upgrades.
 *
 * Resolves with the daemon's OBSERVED status - never an echo of the request - and never
 * throws into React, like the other mutators here. On a refusal (unsupported host, failed
 * OS transition) the server sends its observed status beside the error, so the control
 * can draw the failure at once instead of waiting for the SSE frame that carries it.
 */
export async function setKeepAwake(
  enabled: boolean,
): Promise<
  | { ok: true; status: KeepAwakeStatus }
  | { ok: false; error: string; status: KeepAwakeStatus | null }
> {
  try {
    const res = await actionFetch("/api/keep-awake", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        status?: KeepAwakeStatus;
      };
      return { ok: false, error: data.error ?? `HTTP ${res.status}`, status: data.status ?? null };
    }
    return { ok: true, status: (await res.json()) as KeepAwakeStatus };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), status: null };
  }
}

/**
 * What `POST /api/tasks/:id/push` answers, in the two readings a caller must tell apart.
 *
 * A 200 returns the updated `Task`, so `source` is the ref of the item that was just created -
 * read off the reply rather than waited for over SSE, which is what lets the modal draw the
 * link in the same tick the button was pressed.
 *
 * `outcomeUnknown` is the 504, and it is the one failure a caller must NOT offer to retry:
 * the item may already exist upstream, and a second attempt files a duplicate into a tracker
 * other people are reading. A refusal without it (the 502) published nothing, so retrying is
 * safe. Flagged rather than only worded, so this decision is never a sentence match.
 */
export interface PushTaskResult extends ActionResult {
  source?: TaskSourceRef | null;
  outcomeUnknown?: boolean;
}

export interface InspectTaskSourceCloseResult extends ActionResult {
  inspection?: TaskSourceCloseInspection;
}

export interface DeleteTaskWithSourceCloseResult extends ActionResult {
  deleted?: boolean;
  idempotentReplay?: boolean;
  alreadyClosed?: boolean;
  commentPosted?: boolean;
  detail?: string | null;
  outcomeUnknown?: boolean;
  recovery?: TaskSourceCloseRecovery | null;
}

export interface DispatchInput {
  repoRoot: string;
  /** Secondary repos to attach; the daemon resolves, dedupes and refuses each one. */
  extraRepoRoots?: string[];
  intent: string;
  title?: string;
  kind: TaskKind;
  agent: AgentType;
  /** Optional urgency; omitted or null means unset, which is not the same as "low". */
  priority?: TaskPriority | null;
  /** Optional free-form tags; the server normalizes them. */
  labels?: string[];
  /** Model override; omitted follows the configured harness default at dispatch time. */
  model?: string;
  /** Reasoning-effort override; omitted follows the harness default at dispatch time. */
  effort?: import("@shared/types.ts").ThinkingLevel;
  /** Library Persona the agent launches with; omitted launches with none. */
  personaId?: string;
  /** A short spoken name that addresses the session by voice; omitted is none. */
  callSign?: string;
  /** After-work Workflow; omitted follows the dispatch default, null explicitly opts out. */
  workflowId?: string | null;
  planStorage?: "repository" | "local" | null;
  /** Grill me first; omitted follows the Settings -> Tasks default. */
  grillFirst?: boolean;
  /** Backlog-task or live-session prerequisites. */
  dependencies?: TaskDependencyInput[];
  /** Optional work stream membership; omitted or null places the task in Default. */
  workStreamId?: string | null;
  backlog?: boolean;
  /** Whether Foreman's backlog autopilot may schedule a shelved task. */
  enabled?: boolean;
}

// ---- Archives ----
//
// The archive read model. Everything here is BOUNDED and on demand: the catalog is unbounded
// history that is deliberately absent from the SSE snapshot, so the page asks for one window
// at a time and the daemon's `scout_archive_changed` invalidation tells it when to ask again.
//
// These do not use `fetchJson`, and that is the whole point of the section. `fetchJson`
// answers every failure with `null`, which the Scouts page cannot tell apart from a library
// that genuinely holds nothing - and "no scouts yet" drawn over a daemon that refused the
// request is the one wrong answer this page must never give. Every read below returns its
// failure instead.

/** A bounded read that distinguishes "nothing there" from "could not ask". */
export type ArchiveRead<T> =
  | { ok: true; value: T }
  | { ok: false; error: string; status?: number };

/**
 * GET a scout endpoint, preserving the daemon's own refusal.
 *
 * `AbortError` is reported as a normal failure with `aborted: true` filtered out by the
 * caller: a superseded keystroke is not a fault, and the page drops it rather than drawing
 * an error for a request it cancelled itself.
 */
async function archiveJson<T>(path: string, signal?: AbortSignal): Promise<ArchiveRead<T>> {
  try {
    const res = await actionFetch(path, signal ? { signal } : {});
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, error: body.error ?? `HTTP ${res.status}`, status: res.status };
    }
    return { ok: true, value: (await res.json()) as T };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** True when a rejected read was this page cancelling itself, not a failure worth showing. */
export function isArchiveAbort(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

/**
 * Serializes the page's filters into the query the daemon validates.
 *
 * Built HERE rather than in the component so there is one place that knows an out-of-range
 * `limit` or a malformed `cursor` is REFUSED by the route rather than clamped, and one place
 * that spells each parameter. The names match `ArchiveSearchQuerySchema` exactly.
 */
export function archiveSearchPath(query: Partial<ArchiveSearchQuery>): string {
  const params = new URLSearchParams();
  if (query.q) params.set("q", query.q);
  if (query.producer) params.set("producer", query.producer);
  if (query.session) params.set("session", query.session);
  if (query.kind) params.set("kind", query.kind);
  if (query.repo) params.set("repo", query.repo);
  if (query.agent) params.set("agent", query.agent);
  if (query.status) params.set("status", query.status);
  if (query.from !== undefined && query.from !== null) params.set("from", String(query.from));
  if (query.to !== undefined && query.to !== null) params.set("to", String(query.to));
  if (query.cursor) params.set("cursor", query.cursor);
  if (query.limit !== undefined && query.limit !== null) params.set("limit", String(query.limit));
  const search = params.toString();
  return search ? `/api/archives?${search}` : "/api/archives";
}

/** One artifact's bytes, plus what the daemon said they are. */
export interface ArchiveArtifactBody {
  blob: Blob;
  mediaType: string;
}

export type WorkStreamPageResult =
  | { ok: true; page: WorkStreamPage }
  | { ok: false; error: string; status?: number };

export type WorkStreamDetailResult =
  | { ok: true; detail: WorkStreamDetail }
  | { ok: false; error: string; status?: number; notFound?: boolean };

export type WorkStreamTaskHistoryResult =
  | { ok: true; page: WorkStreamTaskHistoryPage }
  | { ok: false; error: string; status?: number };

export type WorkStreamMutationResult =
  | { ok: true; stream: WorkStreamSummary }
  | { ok: false; reason?: string; error: string; existingId?: string; status?: number };

/** Deadline for Work streams API reads and mutations so pending requests never stall UI controls indefinitely. */
const WORK_STREAM_REQUEST_TIMEOUT_MS = 15_000;

function workStreamRequestSignal(caller?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(WORK_STREAM_REQUEST_TIMEOUT_MS);
  return caller ? AbortSignal.any([caller, deadline]) : deadline;
}

function isAbortOrTimeoutError(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

function workStreamRequestError(err: unknown, mutation: boolean): string {
  if (isAbortOrTimeoutError(err)) {
    return mutation
      ? "Request timed out. Check current work streams before retrying."
      : "Request timed out.";
  }
  return err instanceof Error ? err.message : String(err);
}

async function parseWorkStreamMutationJson<T>(res: Response, fallback: T): Promise<T> {
  try {
    return (await res.json()) as T;
  } catch (err) {
    if (isAbortOrTimeoutError(err)) throw err;
    return fallback;
  }
}

export const api = {
  listWorkStreams: async (
    status: WorkStreamStatus,
    cursor?: string | null,
    signal?: AbortSignal,
  ): Promise<WorkStreamPageResult> => {
    try {
      const qs = new URLSearchParams({ status });
      if (cursor) qs.set("cursor", cursor);
      const res = await actionFetch(`/api/work-streams?${qs}`, {
        signal: workStreamRequestSignal(signal),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        return { ok: false, error: data.error ?? `HTTP ${res.status}`, status: res.status };
      }
      return { ok: true, page: (await res.json()) as WorkStreamPage };
    } catch (err) {
      return { ok: false, error: workStreamRequestError(err, false) };
    }
  },
  getWorkStreamDetail: async (
    id: string,
    signal?: AbortSignal,
  ): Promise<WorkStreamDetailResult> => {
    try {
      const res = await actionFetch(`/api/work-streams/${encodeURIComponent(id)}`, {
        signal: workStreamRequestSignal(signal),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        return {
          ok: false,
          error: data.error ?? `HTTP ${res.status}`,
          status: res.status,
          notFound: res.status === 404,
        };
      }
      return { ok: true, detail: (await res.json()) as WorkStreamDetail };
    } catch (err) {
      return { ok: false, error: workStreamRequestError(err, false) };
    }
  },
  listWorkStreamTasks: async (
    id: string,
    cursor?: string | null,
    signal?: AbortSignal,
  ): Promise<WorkStreamTaskHistoryResult> => {
    try {
      const qs = cursor ? `?${new URLSearchParams({ cursor })}` : "";
      const res = await actionFetch(`/api/work-streams/${encodeURIComponent(id)}/tasks${qs}`, {
        signal: workStreamRequestSignal(signal),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        return { ok: false, error: data.error ?? `HTTP ${res.status}`, status: res.status };
      }
      return { ok: true, page: (await res.json()) as WorkStreamTaskHistoryPage };
    } catch (err) {
      return { ok: false, error: workStreamRequestError(err, false) };
    }
  },
  createWorkStream: async (body: { name: string; color: WorkStreamColor }): Promise<WorkStreamMutationResult> => {
    try {
      const res = await actionFetch("/api/work-streams", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: workStreamRequestSignal(),
      });
      const data = await parseWorkStreamMutationJson<{
        ok?: boolean;
        stream?: WorkStreamSummary;
        reason?: string;
        error?: string;
        existingId?: string;
      }>(res, {});
      if (!res.ok || !data.ok || !data.stream) {
        return {
          ok: false,
          reason: data.reason,
          error: data.error ?? `HTTP ${res.status}`,
          ...(data.existingId ? { existingId: data.existingId } : {}),
          status: res.status,
        };
      }
      return { ok: true, stream: data.stream };
    } catch (err) {
      return { ok: false, error: workStreamRequestError(err, true) };
    }
  },
  updateWorkStream: async (
    id: string,
    body: { name?: string; color?: WorkStreamColor },
  ): Promise<WorkStreamMutationResult> => {
    try {
      const res = await actionFetch(`/api/work-streams/${encodeURIComponent(id)}/update`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: workStreamRequestSignal(),
      });
      const data = await parseWorkStreamMutationJson<{
        ok?: boolean;
        stream?: WorkStreamSummary;
        reason?: string;
        error?: string;
        existingId?: string;
      }>(res, {});
      if (!res.ok || !data.ok || !data.stream) {
        return {
          ok: false,
          reason: data.reason,
          error: data.error ?? `HTTP ${res.status}`,
          ...(data.existingId ? { existingId: data.existingId } : {}),
          status: res.status,
        };
      }
      return { ok: true, stream: data.stream };
    } catch (err) {
      return { ok: false, error: workStreamRequestError(err, true) };
    }
  },
  completeWorkStream: async (
    id: string,
    body: {
      revision: string;
      backlog?: WorkStreamBacklogCompletionChoice;
      closeSessions?: boolean;
    },
  ): Promise<WorkStreamCompleteResult> => {
    try {
      const res = await actionFetch(`/api/work-streams/${encodeURIComponent(id)}/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: workStreamRequestSignal(),
      });
      const data = await parseWorkStreamMutationJson<WorkStreamCompleteResult | null>(res, null);
      if (data && typeof data.ok === "boolean") return data;
      return { ok: false, reason: "blocked", error: `HTTP ${res.status}` };
    } catch (err) {
      return {
        ok: false,
        reason: "blocked",
        error: workStreamRequestError(err, true),
      };
    }
  },
  reopenWorkStream: async (id: string): Promise<WorkStreamMutationResult> => {
    try {
      const res = await actionFetch(`/api/work-streams/${encodeURIComponent(id)}/reopen`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
        signal: workStreamRequestSignal(),
      });
      const data = await parseWorkStreamMutationJson<{
        ok?: boolean;
        stream?: WorkStreamSummary;
        reason?: string;
        error?: string;
      }>(res, {});
      if (!res.ok || !data.ok || !data.stream) {
        return {
          ok: false,
          reason: data.reason,
          error: data.error ?? `HTTP ${res.status}`,
          status: res.status,
        };
      }
      return { ok: true, stream: data.stream };
    } catch (err) {
      return { ok: false, error: workStreamRequestError(err, true) };
    }
  },
  deleteWorkStream: async (id: string): Promise<WorkStreamDeleteResult> => {
    try {
      const res = await actionFetch(`/api/work-streams/${encodeURIComponent(id)}`, {
        method: "DELETE",
        signal: workStreamRequestSignal(),
      });
      const data = await parseWorkStreamMutationJson<WorkStreamDeleteResult | null>(res, null);
      if (data && typeof data.ok === "boolean") return data;
      return { ok: false, reason: "not_found", error: `HTTP ${res.status}` };
    } catch (err) {
      return {
        ok: false,
        reason: "not_found",
        error: workStreamRequestError(err, true),
      };
    }
  },
  /** `controlRequestId` names the session's own ask when the click is its card's Accept. */
  setSessionControl: (id: string, enabled: boolean, requestId: string, controlRequestId?: string) =>
    request("PUT", `/api/sessions/${encodeURIComponent(id)}/session-control`,
      { enabled, requestId, ...(controlRequestId ? { controlRequestId } : {}) }),
  declineSessionControlRequest: (id: string, requestId: string) =>
    request("POST", `/api/sessions/${encodeURIComponent(id)}/session-control/requests/${encodeURIComponent(requestId)}/decline`),
  listFiles: fetchSessionFiles,
  readFile: fetchSessionFile,
  readFileIfChanged: fetchSessionFileIfChanged,
  saveFile: (id: string, path: string, text: string, expectedRevision: string) =>
    put<SessionFileSaveResult>(`/api/sessions/${encodeURIComponent(id)}/file`, {
      path,
      text,
      expectedRevision,
    }),
  /**
   * Hand one checkout file to an application outside Mission Control. The daemon resolves
   * the target to a command; the caller only ever names a registered id.
   */
  openFile: (id: string, path: string, target: OpenTargetId) =>
    post<OpenFileResult & ActionResult>(
      `/api/sessions/${encodeURIComponent(id)}/file/open`,
      { path, target },
    ),
  sendText: (id: string, text: string, submit = true, answerAloud?: boolean, answerCommand?: boolean, recalledTurnId?: string) =>
    post(`/api/sessions/${encodeURIComponent(id)}/send`, { text, submit, answerAloud, answerCommand, recalledTurnId }),
  /** Queue a Stuck row's fixed Nudge, Continue or push message. */
  sendInboxMessage: (id: string, kind: InboxMessageKind) =>
    post(`/api/sessions/${encodeURIComponent(id)}/inbox-message`, { kind }),
  /**
   * Start a bound Foreman Complete workflow that has not started after finished work: the
   * unstarted-workflow Stuck row's Submit now. Names the episode the row was drawn for.
   */
  submitUnstartedWorkflow: (id: string, expected: WorkflowUnstartedExpected) =>
    post<UnstartedWorkflowResult>(
      `/api/sessions/${encodeURIComponent(id)}/workflow-unstarted/submit`,
      { expected },
      { signal: AbortSignal.timeout(UNSTARTED_WORKFLOW_REQUEST_MS) },
    ),
  /** Stop Foreman's automatic start of this unstarted workflow for the current instruction. */
  holdUnstartedWorkflow: (id: string, expected: WorkflowUnstartedExpected) =>
    post<UnstartedWorkflowResult>(
      `/api/sessions/${encodeURIComponent(id)}/workflow-unstarted/hold`,
      { expected },
      { signal: AbortSignal.timeout(UNSTARTED_WORKFLOW_REQUEST_MS) },
    ),
  /** Accept the session's current intent, then start its unstarted workflow on it, as one request. */
  acceptAndStartUnstartedWorkflow: (id: string, expected: WorkflowUnstartedExpected) =>
    post<UnstartedWorkflowResult>(
      `/api/sessions/${encodeURIComponent(id)}/workflow-unstarted/accept-and-start`,
      { expected },
      { signal: AbortSignal.timeout(UNSTARTED_WORKFLOW_REQUEST_MS) },
    ),
  /**
   * Open a parked run's next repair round, as the Runs page's Resubmit does with a fresh
   * request id.
   */
  resubmitWorkflowRun: (runId: string, expectedSubmissionId: string | undefined) =>
    post(`/api/workflow-runs/${encodeURIComponent(runId)}/resubmit`, {
      requestId: crypto.randomUUID(),
      ...freshReviewParameters(expectedSubmissionId),
    }),
  deliverPendingTurn: (id: string, turnId: string, revision: number, action: "steer" | "interrupt") =>
    post(`/api/sessions/${encodeURIComponent(id)}/pending-turns/${encodeURIComponent(turnId)}/deliver`, { revision, action }),
  reportComposerActivity: (
    id: string,
    clientId: string,
    focused: boolean,
    typed = false,
  ) => post(`/api/sessions/${encodeURIComponent(id)}/composer-activity`, {
    clientId,
    focused,
    typed,
  }),
  recallPendingTurn: (id: string, turnId: string, revision: number, signal?: AbortSignal) =>
    post<ActionResult & { text?: string }>(
      `/api/sessions/${encodeURIComponent(id)}/pending-turns/${encodeURIComponent(turnId)}/recall`,
      { revision }, { signal },
    ),
  retryPendingTurn: (id: string, turnId: string, revision: number) =>
    post(
      `/api/sessions/${encodeURIComponent(id)}/pending-turns/${encodeURIComponent(turnId)}/retry`,
      { revision },
    ),
  resolvePendingTurn: (id: string, turnId: string, revision: number) =>
    post(
      `/api/sessions/${encodeURIComponent(id)}/pending-turns/${encodeURIComponent(turnId)}/resolve`,
      { revision },
    ),
  focus: (id: string) => post(`/api/sessions/${encodeURIComponent(id)}/focus`),
  /**
   * Open a terminal on this session's checkout - a shell, or its own agent CLI resumed on
   * this conversation.
   *
   * `payload` picks between two argvs the DAEMON composes; nothing here becomes part of a
   * command line, which is why this takes two enums and no strings.
   */
  sessionTransfers: async (offset = 0): Promise<SessionTransferPage> => {
    const page = await fetchJson<SessionTransferPage>(`/api/session-transfers?offset=${offset}`);
    if (!page) throw new Error("Could not load terminal transfers");
    return page;
  },
  latestSessionTransferForSource: async (sourceSessionId: string): Promise<SessionTransferSummary | null> => {
    const page = await fetchJson<SessionTransferPage>(`/api/session-transfers?sourceSessionId=${encodeURIComponent(sourceSessionId)}`);
    if (!page) throw new Error("Could not resolve the source's terminal transfer");
    return page.transfers[0] ?? null;
  },
  recheckSessionTransfer: (id: string): Promise<ActionResult & { transfer?: SessionTransferSummary }> => post(`/api/session-transfers/${encodeURIComponent(id)}/recheck`, {}),
  resolveSessionTransfer: (id: string, revision: number, confirmUncertain?: boolean): Promise<ActionResult & { transfer?: SessionTransferSummary }> =>
    post(`/api/session-transfers/${encodeURIComponent(id)}/resolve`, { revision, action: "end", confirmUncertain }),
  launchTerminal: (
    id: string,
    backend: TerminalBackendId,
    payload: "shell" | "agent",
  ): Promise<ActionResult & { label?: string; homeName?: string; sessionId?: string | null; transfer?: SessionTransferSummary }> =>
    post(`/api/sessions/${encodeURIComponent(id)}/launch`, { backend, payload }),
  rename: (id: string, name: string) =>
    post(`/api/sessions/${encodeURIComponent(id)}/rename`, { name }),
  /**
   * Flag a likely answer on this session's blocker. Never clears it, never messages it.
   * `blockerId` names the blocker on screen, so a stale band cannot act on a newer one.
   */
  flagBlockerReply: (id: string, input: { blockerId: string; note?: string; referenceUrl?: string }) =>
    post(`/api/sessions/${encodeURIComponent(id)}/blocker/reply`, input),
  clearBlocker: (id: string, blockerId: string, resolution?: string) =>
    post(`/api/sessions/${encodeURIComponent(id)}/blocker/clear`, { blockerId, ...(resolution ? { resolution } : {}) }),
  /** End a session's declared wait. `awaitingId` refuses a wait the session re-declared since. */
  clearAwaiting: (id: string, awaitingId: string) =>
    post(`/api/sessions/${encodeURIComponent(id)}/awaiting/clear`, { awaitingId }),
  managedHistory: () => fetchJson<import("@shared/types.ts").ManagedEpisodeView[]>("/api/managed-episodes"),
  endEpisode: (episode: ManagedEpisodeView) => post(`/api/managed-episodes/${encodeURIComponent(episode.id)}/end`, {
    expectedSessionId: episode.sessionId, expectedTaskId: episode.taskId, expectedDisposition: managedEndDisposition(episode)
  }),
  resumeEpisode: (id: string, backend: string) => post(`/api/managed-episodes/${encodeURIComponent(id)}/resume`, {backend,payload:"agent"}),
  /** Retry the guarded return of an ended episode's held checkouts; every guard is rechecked. */
  retryEpisodeReturn: (id: string) => post(`/api/managed-episodes/${encodeURIComponent(id)}/return`, {}),
  /** Restore a recovery diff to a separate checkout. The daemon replays and verifies before handoff. */
  restoreRecoveryItem: (itemId: string, destination: string) =>
    post<ActionResult & { restore?: import("@shared/types.ts").RecoveryRestoreView; baseOid?: string }>(
      `/api/recovery-items/${encodeURIComponent(itemId)}/restore`, { destination }),
  kill: (id: string) => post(`/api/sessions/${encodeURIComponent(id)}/kill`),
  /** Pause one session: freeze it now, or once its current turn ends. */
  pauseSession: (id: string, mode: SessionPauseMode = "now") =>
    post(`/api/sessions/${encodeURIComponent(id)}/pause`, { mode }),
  /** Resume one session, whatever paused it. */
  resumeSession: (id: string) => post(`/api/sessions/${encodeURIComponent(id)}/resume`),
  /** Hibernate a task's session: stop its agent and keep its conversation for Resume. */
  hibernateSession: (id: string) => post(`/api/sessions/${encodeURIComponent(id)}/hibernate`),
  closeHibernatedTask: (taskId: string, input: CloseHibernatedTask) =>
    post<CompleteTaskResult>(`/api/tasks/${encodeURIComponent(taskId)}/close-hibernated`, input),
  /** Reopen a hibernated task's conversation in its worktree. A terminal one gets a new session, which the task names. */
  resumeHibernatedTask: (taskId: string) =>
    post<ActionResult & { task?: Task }>(`/api/tasks/${encodeURIComponent(taskId)}/resume`),
  /**
   * Give a task that still holds a voice practice call sign from before the names were reserved
   * a fresh automatic one: the operator's "New call sign", never run on its own.
   */
  replacePracticeCallSign: (taskId: string) =>
    post<ActionResult & { from?: string; callSign?: string | null }>(`/api/tasks/${encodeURIComponent(taskId)}/call-sign/replace`,
      undefined, { signal: AbortSignal.timeout(PRACTICE_CALL_SIGN_REQUEST_MS) }),
  /** Pause every live session; optionally hold automatic launches and resume at a set time. */
  pauseFleet: (options: { holdDispatch: boolean; resumeAt: number | null }) => post("/api/pause/fleet", options),
  /** Resume what Pause all paused. Sessions paused one at a time stay paused. */
  resumeFleet: () => post("/api/pause/fleet/resume"),
  /** Make one session the priority session: every other live session pauses for it. */
  setPriority: (id: string) => post(`/api/sessions/${encodeURIComponent(id)}/priority`),
  /** End priority and resume the sessions it paused. */
  endPriority: () => post("/api/pause/priority/end"),
  /**
   * Stop what the session is doing right now and drop what was queued behind it, leaving
   * the conversation open. Nothing to send: the gesture has one meaning.
   *
   * `stoppedTurn: false` is a SUCCESS that found nothing - the turn ended on its own in the
   * window between the keypress and the request landing. The queue is deliberately left
   * alone in that case, so a caller must report it rather than treating a 200 as a stop.
   */
  interrupt: (
    id: string,
  ): Promise<ActionResult & { stoppedTurn?: boolean; droppedQueued?: number }> =>
    post(`/api/sessions/${encodeURIComponent(id)}/interrupt`),
  cycleMode: (id: string) => post(`/api/sessions/${encodeURIComponent(id)}/mode/cycle`),
  /**
   * Drive a session to a specific permission mode through its harness's native live
   * control (a verified Shift+Tab walk or a numbered permissions menu).
   */
  setMode: (id: string, mode: PermissionMode) =>
    post(`/api/sessions/${encodeURIComponent(id)}/mode`, { mode }),
  /**
   * Apply a reasoning effort to one live session.
   *
   * `pending` on a successful answer means the harness ACCEPTED the level for its next
   * turn and the conversation is still running the old one - the daemon has published that
   * on `Session.pendingEffort`, so the caller must not hold a local copy of it.
   */
  setEffort: (id: string, effort: import("@shared/types.ts").ThinkingLevel) =>
    post<ActionResult & { pending?: boolean }>(
      `/api/sessions/${encodeURIComponent(id)}/effort`,
      { effort },
    ),
  setModel: (id: string, model: string) =>
    post(`/api/sessions/${encodeURIComponent(id)}/model`, { model }),
  /** Turn Remote Control on or off for a live Agent SDK session (`remote-control` preview). */
  setRemoteControl: (id: string, enabled: boolean) =>
    post<ActionResult & { state?: "on" | "off"; url?: string }>(
      `/api/sessions/${encodeURIComponent(id)}/remote-control`,
      { enabled },
    ),
  /** Type the harness's `/remote-control` into a terminal session at its prompt. */
  sendRemoteControlCommand: (id: string) =>
    post<ActionResult & { message?: string }>(`/api/sessions/${encodeURIComponent(id)}/remote-control/terminal`),
  reset: (id: string, clear = true) =>
    post(`/api/sessions/${encodeURIComponent(id)}/reset`, { clear }),
  /**
   * Ask a session to run its own retrospective, or file one when it can no longer be typed
   * into. The daemon decides which; there is nothing to send and nothing to choose.
   *
   * The two success arms are worth distinguishing to the person who clicked, which is why the
   * response body is kept rather than reduced to `ok`: same-session delivery, dead-session
   * fallback, accepted post-merge launch, and recoverably queued post-merge launch each leave
   * the operator looking in a different place.
   */
  runRetro: (id: string) =>
    post<ActionResult & RetroResponse>(
      `/api/sessions/${encodeURIComponent(id)}/retro`,
    ),
  /**
   * Answer the option menu a session is showing by selecting one of its rows.
   *
   * `label` is not decoration: the card renders a snapshot up to one poll (1.5s) old, and
   * the daemon re-reads the pane and refuses unless the row still reads as the label the
   * human was actually shown. Always pass the label off the row that was clicked, never a
   * remembered or re-derived one, or the check is checking our own guess.
   *
   * A 409 means the screen moved out from under the click (the menu closed, the rows
   * repainted, Foreman answered first). Nothing was pressed - re-render and let the human
   * look again rather than retrying blind.
   */
  selectOption: (id: string, number: number, label: string, requestId?: string) =>
    post(`/api/sessions/${encodeURIComponent(id)}/select-option`, { number, label, requestId }),
  /**
   * Fill in and SEND a multi-select `AskUserQuestion`, which `selectOption` cannot do:
   * pressing a row of one ticks its box and answers nothing, so the whole form goes at
   * once and the daemon walks Claude's own Submit tab (see `submitPaneForm`).
   *
   * Send every checkbox row with the state the human left it in - not just the ones they
   * changed - so the daemon diffs against the live pane rather than replaying clicks onto
   * a form that may have been ticked in the terminal since.
   */
  submitOptions: (
    id: string,
    options: Array<{ number: number; label: string; checked: boolean }>,
  ): Promise<ActionResult & { outcome?: FormOutcome; note?: string }> =>
    post(`/api/sessions/${encodeURIComponent(id)}/submit-options`, { options }),
  /**
   * Submit a DRIVER form - one answer per question, keyed by the question's own text.
   *
   * A second call rather than a wider `submitOptions`, because the bodies are not
   * interchangeable: a pane form is a list of checkbox rows on one screen, and a driver
   * form is several questions each numbering its options from 1. Flattening them would tick
   * the right-numbered row of the wrong question. `text` carries free prose where the
   * harness accepts it, which a pane form has to refuse for want of a field to type into.
   */
  submitAnswers: (
    id: string,
    answers: Array<{ question: string; labels: string[]; text?: string }>,
    requestId?: string,
  ): Promise<ActionResult & { outcome?: FormOutcome; note?: string }> =>
    post(`/api/sessions/${encodeURIComponent(id)}/submit-options`, { answers, requestId }),
  /**
   * Hand an embedded session back to a terminal, continuing the same conversation.
   *
   * One-way and not a toggle: the driver stops, `claude --resume <id>` opens on the same
   * session file, and discovery adopts the new process. There is no route back, because
   * after this the terminal session is the one holding the conversation.
   */
  handoff: (
    id: string,
  ): Promise<ActionResult & { homeName?: string; sessionId?: string | null; transfer?: SessionTransferSummary }> =>
    post(`/api/sessions/${encodeURIComponent(id)}/handoff`),
  /** Record that the operator opened an agent report. Idempotent; the first time is kept. */
  openReport: (id: string) => post(`/api/reports/${encodeURIComponent(id)}/opened`),
  /** Mark an agent report read. Idempotent; the first time and way are kept. */
  markReportRead: (id: string) => markReportRead(id, post),
  /** Mark a visible paired agent report and linked voice Reply read in one transaction (Focused Inbox Phase 4). */
  markReportReadWithReply: async (
    id: string,
    input: { reportVersion: number; replyId: string; pairToken: string },
    deadlineMs = voiceReplyBatchRequestMs,
  ): Promise<ActionResult & { report?: ReportItem; alreadyRead?: boolean; code?: string; timedOut?: boolean }> => {
    const deadline = AbortSignal.timeout(deadlineMs);
    const result = await post<ActionResult & { report?: ReportItem; alreadyRead?: boolean; code?: string }>(
      `/api/reports/${encodeURIComponent(id)}/read-with-reply`,
      input,
      { signal: deadline },
    );
    return deadline.aborted
      ? {
          ok: false,
          timedOut: true,
          error: "Marking this report and reply read timed out. The change may still have completed; check whether they cleared before trying again.",
        }
      : result;
  },
  /** Reply to an agent report: delivered as the operator's message, and marks it read. */
  replyToReport: (id: string, text: string) => post(`/api/reports/${encodeURIComponent(id)}/reply`, { text }),
  /**
   * Start a report's follow-up task, or dispatch the one an earlier press created. A failure
   * after the task was created still names it (`taskId`).
   */
  followUpReport: (id: string, text: string) =>
    post<ActionResult & { taskId?: string | null }>(`/api/reports/${encodeURIComponent(id)}/follow-up`, { text }),
  /**
   * Mark all read: exactly the reports the Reports section listed when it was pressed, so one
   * that arrived after the click stays. Answers the reports it cleared.
   */
  markAllReportsRead: (ids: readonly string[]) =>
    post<ActionResult & { reports?: ReportItem[] }>("/api/reports/read-all", { ids }),
  /** Mute an author's reports from now on. Its reports are hidden, never marked read. */
  muteReports: (authorKey: string) => post("/api/reports/mutes", { authorKey }),
  /** Unmute an author: its reports still waiting to be read are listed again. */
  unmuteReports: (authorKey: string) => del(`/api/reports/mutes/${encodeURIComponent(authorKey)}`),
  /** Mark a voice Reply read: it leaves the inbox. Its stored text stays until the retention cap. */
  markVoiceReplyRead: (id: string) => post(`/api/voice/replies/${encodeURIComponent(id)}/read`),
  /** Mark a captured subset of unread Replies in one conversation group read (Focused Inbox Phase 3). */
  markVoiceRepliesReadBatch: async (
    input: { ids: readonly string[]; groupKey: string; snapshotToken: string },
    deadlineMs = voiceReplyBatchRequestMs,
  ): Promise<VoiceReplyBatchResult> => {
    const deadline = AbortSignal.timeout(deadlineMs);
    const result = await post<VoiceReplyBatchResult>("/api/voice/replies/read-batch", input, { signal: deadline });
    // Settled, never left pending: the card re-enables its controls and Retry remaining sends only the
    // captured ids still unread (a batch that did commit answers them as already handled).
    return deadline.aborted
      ? { ok: false, error: "Marking these replies read took too long. Retry to mark the ones still unread." }
      : result;
  },
  dismissVoiceReplyFailure: (id: string) => del(`/api/voice/replies/failures/${encodeURIComponent(id)}`),
  /** Send reply: the operator's words to a Reply's agent, through its outbox. Takes the Reply out of the inbox. */
  replyToVoiceReply: (id: string, text: string, confirmTargetSessionId?: string) =>
    post<ActionResult & { code?: string; currentTargetSessionId?: string; currentTargetName?: string }>(
      `/api/voice/replies/${encodeURIComponent(id)}/reply`,
      confirmTargetSessionId ? { text, confirmTargetSessionId } : { text },
    ),
  /**
   * Start a Reply's follow-up task, or dispatch the one an earlier press created. A failure after
   * the task was created still names it (`taskId`).
   */
  followUpVoiceReply: (id: string, text: string) =>
    post<ActionResult & { taskId?: string | null }>(`/api/voice/replies/${encodeURIComponent(id)}/follow-up`, { text }),
  /** Speak a Reply's stored spoken version in its recorded voice. Never clears it. */
  playVoiceReply: (id: string) => post<ActionResult & { id?: string; reason?: string }>(`/api/voice/replies/${encodeURIComponent(id)}/play`),
  /** Why Play cannot speak this Reply now, or null when it can. */
  voiceReplyPlayback: async (id: string): Promise<{ ok: true; unavailable: string | null } | { ok: false; error: string }> => {
    try {
      const response = await fetch(`/api/voice/replies/${encodeURIComponent(id)}/play`);
      const body = await response.json().catch(() => null) as { unavailable?: unknown; error?: unknown } | null;
      if (!response.ok) return { ok: false, error: typeof body?.error === "string" ? body.error : `HTTP ${response.status}` };
      return { ok: true, unavailable: typeof body?.unavailable === "string" ? body.unavailable : null };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
  /** Hide a speaker's Replies from the inbox without marking any read. */
  muteVoiceReplies: (sourceKey: string) => post("/api/voice/replies/mutes", { sourceKey }),
  /** Unmute a speaker: its Replies still waiting are listed again. */
  unmuteVoiceReplies: (sourceKey: string) => del(`/api/voice/replies/mutes/${encodeURIComponent(sourceKey)}`),
  /**
   * Settings > Reports' guidance: the saved text, the text in force, the default and the limit.
   * An answer missing any of them is a failed read, never filled in.
   */
  reportGuidance: async (): Promise<JsonRead<ReportGuidanceView>> => {
    const read = await readJson<unknown>("/api/reports/guidance");
    if (!read.ok) return read;
    const view = ReportGuidanceViewSchema.safeParse(read.value);
    return view.success ? { ok: true, value: view.data } : { ok: false, definite: true };
  },
  /**
   * Save the guidance new sessions' `post_report` carries, or null to reset it to the default.
   * Resolves to the stored view, or to why it failed; an accepted save whose answer is not a
   * whole view is a failure, never filled in.
   */
  saveReportGuidance: async (guidance: string | null): Promise<{ ok: true; view: ReportGuidanceView } | { ok: false; error: string }> => {
    const result = await put("/api/reports/guidance", { guidance });
    if (!result.ok) return { ok: false, error: result.error ?? "Could not save the report guidance" };
    const view = ReportGuidanceViewSchema.safeParse(result);
    return view.success
      ? { ok: true, view: view.data }
      : { ok: false, error: "Mission Control saved the guidance but did not answer with it. Reload to see what is stored" };
  },
  /**
   * Publish as scout: archive the report's stored document. Sends no page: the daemon builds it.
   * A page the archive's checker refused answers with every problem in `problems`.
   */
  publishReport: (id: string) =>
    post<ActionResult & { archiveKey?: string; problems?: string[] }>(`/api/reports/${encodeURIComponent(id)}/publish`),
  /** The stored copy of a report's attached document, as text. */
  reportDocumentUrl: (id: string) => `/api/reports/${encodeURIComponent(id)}/document`,
  /** Every report a session posted, every version, read or not, for its conversation. */
  sessionReports: (id: string) =>
    readJson<{ reports: ReportItem[] }>(`/api/sessions/${encodeURIComponent(id)}/reports`),
  /**
   * `selections` rides along only when a decision form was filled in. It is what the
   * conversation replays afterwards - `response` is the flattened string the agent reads,
   * which cannot say which options went untaken. The route attributes this to the human;
   * only the Foreman worker declares otherwise.
   */
  resolveReview: (
    id: string,
    action: "approve" | "reject" | "answer" | "dismiss",
    response?: string | null,
    selections?: PlanDecisionAnswer[] | null,
    approveFutureBundles = false,
    voiceSubmitId?: string,
    workflowDecisionRequestId?: string,
    goalAmendmentClick?: string,
    /** An intent card's answer: the box's text, the stop-asking checkbox and a desktop click id. */
    intent?: { intentText?: string; stopAskingIntent?: boolean; intentClick?: string },
    voiceClaim?: string,
  ) =>
    request<ActionResult & { code?: string }>("POST", `/api/reviews/${encodeURIComponent(id)}/resolve`,
      { action, response, selections, approveFutureBundles, voiceSubmitId, workflowDecisionRequestId, goalAmendmentClick, ...intent },
      // An intent card's answer is bounded like the Intent tab's writes, so a stalled request
      // gives its buttons back instead of leaving them disabled.
      intent ? { signal: AbortSignal.timeout(INTENT_REQUEST_TIMEOUT_MS) } : voiceClaim ? { headers: { [VOICE_FORM_CLAIM_HEADER]: voiceClaim } } : undefined),
  /**
   * "Remind me later" on a `request_input` question: park it for `delay` and release the agent
   * with what to do meanwhile. The daemon adds the delay to its own clock.
   */
  snoozeReview: (id: string, delay: ReviewSnoozeDelayId, meanwhile: ReviewSnoozeMeanwhile) =>
    post(`/api/reviews/${encodeURIComponent(id)}/snooze`, { delay, meanwhile }),
  /** Answer now: bring a snoozed question back before its time. */
  wakeReview: (id: string) => post(`/api/reviews/${encodeURIComponent(id)}/wake`),
  acknowledgeSystemNotification: (id: string) => systemNotificationAction<ActionResult>(id, "acknowledge"),
  fixSystemNotification: (id: string) =>
    systemNotificationAction<ActionResult & Partial<SystemNotificationFixResponse>>(id, "fix"),
  /**
   * Run an alert's retry. Not `post`, which reads every 2xx as success: a retry that ran and
   * failed answers 200 with `ok: false` and why.
   */
  retrySystemNotification: async (id: string): Promise<{ ok: boolean; message: string }> => {
    const signal = AbortSignal.timeout(SYSTEM_NOTIFICATION_RETRY_MS);
    try {
      const res = await actionFetch(systemNotificationPath(id, "retry"), {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal,
      });
      const body: unknown = await res.json().catch(() => null);
      signal.throwIfAborted();
      const result = res.ok ? SystemNotificationRetryResponseSchema.safeParse(body).data : undefined;
      if (result) return { ok: result.ok, message: result.message ?? (result.ok ? "Retry finished." : "Retry failed.") };
      const { error } = (body ?? {}) as ActionResult;
      return { ok: false, message: error ?? `HTTP ${res.status}` };
    } catch (err) {
      if (signal.aborted) return { ok: false, message: "No answer yet. The retry may still be running, and this alert clears if it works." };
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  },
  /** One review by id, settled or not: the earlier version a revised plan form links to. */
  review: (id: string) => readJson<ReviewItem>(`/api/reviews/${encodeURIComponent(id)}`),
  // --- dispatch (agents) ---
  dispatch: (input: DispatchInput, voice?: { claim: string; operation: DispatchOperation }) => request<DispatchResult>("POST", "/api/tasks", input,
    voice ? { headers: { [VOICE_FORM_CLAIM_HEADER]: voice.claim, [VOICE_FORM_OPERATION_HEADER]: voice.operation } } : undefined),
  /**
   * A tour's own task family, addressed by tour id.
   *
   * The body still chooses only a repository. Every other launch property - prompt, agent,
   * model, kind, Workflow, MCP posture - is fixed by the named tour's server-side recipe, so
   * these stay one narrow doorway per tour rather than a second general dispatcher.
   */
  startTourDemo: (tourId: TourId, repoRoot: string, expectedModel: string) =>
    post<ActionResult & { task?: Task }>(
      `/api/tours/${encodeURIComponent(tourId)}/dispatch`,
      { repoRoot, expectedModel },
    ),
  /** Launch the fixed conversation a tour uses when it starts on an empty fleet. */
  startTourPreview: (tourId: TourId, repoRoot: string) =>
    post<ActionResult & { task?: Task }>(
      `/api/tours/${encodeURIComponent(tourId)}/preview`,
      { repoRoot },
    ),
  /**
   * Ask the daemon for the workflows tour's run to read. With any No-Mistakes run already
   * in history the newest answers; only an empty machine receives the seeded demo record.
   */
  seedTourRun: (tourId: TourId) =>
    post<ActionResult & { runId?: string; seeded?: boolean }>(
      `/api/tours/${encodeURIComponent(tourId)}/seed-run`,
    ),
  /**
   * Launch voice practice's two agents in `repoRoot`, closing any an earlier run left open. The
   * call signs are the daemon's choice: the first of each fixed list no real agent answers to.
   */
  /**
   * Launch the practice agents for the page's run (`runId`), which its stop names when it leaves.
   * Bounded, like stop, so one answer that never comes cannot hold the page's later calls.
   */
  startVoicePractice: (repoRoot: string, runId?: string) =>
    post<ActionResult & { agents?: VoicePracticeAgent[] }>(`/api/tours/${VOICE_PRACTICE_TOUR_ID}/start`,
      { repoRoot, ...(runId ? { runId } : {}) }, { signal: AbortSignal.timeout(VOICE_PRACTICE_REQUEST_MS) }),
  /** Close the practice agents a page launched (`taskIds`, its `runId`), or with neither every one still open. */
  stopVoicePractice: (taskIds?: readonly string[], runId?: string) => post<ActionResult & { closed?: number; failed?: VoicePracticeLeftover[] }>(
    `/api/tours/${VOICE_PRACTICE_TOUR_ID}/stop`, taskIds?.length || runId
      ? { ...(taskIds?.length ? { taskIds } : {}), ...(runId ? { runId } : {}) } : undefined,
    { signal: AbortSignal.timeout(VOICE_PRACTICE_REQUEST_MS) }),
  /**
   * The practice page's typed fallback: route one typed line the way a heard one is routed, among
   * the practice agents only. `accepted` is false when voice is off.
   */
  sendVoicePracticeLine: (text: string) =>
    post<ActionResult & { accepted?: boolean }>("/api/voice/practice/utterance", { text }),
  /** Record the tour's fixed outcome and close any session it launched. */
  completeTourTask: (tourId: TourId, taskId: string) =>
    post<ActionResult & { task?: Task }>(
      `/api/tours/${encodeURIComponent(tourId)}/tasks/${encodeURIComponent(taskId)}/complete`,
    ),
  /**
   * Launch an existing task. Dashboard callers claim `overrideDisabled` for this manual
   * action; without that claim the daemon refuses a parked task. Every dashboard launch is a
   * person's, so it always claims `overridePauseHold`: a pause holds the autopilot, not you.
   */
  dispatchBacklog: (id: string, overrideDisabled: boolean) =>
    post<DispatchResult>(`/api/tasks/${encodeURIComponent(id)}/dispatch`, { overrideDisabled, overridePauseHold: true }),
  recheckPipelineReadiness: (id: string) =>
    post(`/api/tasks/${encodeURIComponent(id)}/pipeline/readiness`),
  startPipelineAfterReadiness: (id: string) =>
    post(`/api/tasks/${encodeURIComponent(id)}/pipeline/start`),
  retryPipelineAttempt: (id: string, input: PipelineRetry) =>
    post(`/api/tasks/${encodeURIComponent(id)}/pipeline/retry`, input),
  refreshPipelineSuccessor: (id: string, input: PipelineRetry) =>
    post(`/api/tasks/${encodeURIComponent(id)}/pipeline/successor/refresh`, input),
  adoptPipelineSuccessor: (id: string, input: PipelineAdoptSuccessor) =>
    post(`/api/tasks/${encodeURIComponent(id)}/pipeline/successor/adopt`, input),
  abandonPipelineCommission: (id: string, input: PipelineRetry) =>
    post(`/api/tasks/${encodeURIComponent(id)}/pipeline/abandon`, input),
  cancelPipelineCommission: (id: string, input: PipelineRetry) =>
    post(`/api/tasks/${encodeURIComponent(id)}/pipeline/cancel`, input),
  /** Validate a pinned revision change and return both task snapshots without saving. */
  previewPlanChange: (id: string, planInputChange: TaskPlanInputChange, signal?: AbortSignal) =>
    post<ActionResult & { task?: Task; before?: Task }>(`/api/tasks/${encodeURIComponent(id)}/update`, { planInputChange, previewOnly: true }, { signal }),
  taskPlanDependencies: (id: string) =>
    fetchJson<TaskPlanDependencyRequirements>(`/api/tasks/${encodeURIComponent(id)}/plan-dependencies`),
  /**
   * Edit a task - the dispatch modal reopened on a card, the backlog column's priority
   * picker, or its enable/disable toggle.
   * Rewriting repo/intent/title/kind/agent/model/effort/dependencies/enabled is refused (409)
   * once the task has been dispatched, when its launch configuration is already in use;
   * a priority/labels-only patch is annotation and is accepted in any status.
   * An omitted key means "leave it"; `priority: null` explicitly clears it to unset.
   */
  updateTask: (id: string, patch: UpdateTask) =>
    post<DispatchResult & { task?: Task }>(`/api/tasks/${encodeURIComponent(id)}/update`, patch),
  /**
   * Move a backlog task in the operator's order - the ONLY client entry point for a rank,
   * which is not writable through `updateTask` or any create body.
   *
   * `before`/`after` name the NEIGHBOUR rather than a position number, because an index is
   * a claim about the list this browser last rendered and the daemon's list has moved on
   * since. The refusals are worth surfacing rather than swallowing: a 404 means the card is
   * gone and a 409 means it moved on, and both are things the operator can see.
   *
   * A 200 carries the moved task's own fields at the TOP level, not under a `task` key:
   * this route replies with the bare `Task`, like its dispatch/assign/push siblings, and
   * `request` adds the `ok`. So the new rank reads off `r.backlogRank` - typing it as
   * `{ task?: Task }` would describe the tours routes, which really do wrap it, and would
   * hand every caller an always-undefined field.
   */
  reorderTask: (id: string, body: ReorderTask) =>
    post<ActionResult & Partial<Task>>(
      `/api/tasks/${encodeURIComponent(id)}/reorder`,
      body,
    ),
  /**
   * Hand a backlog task to an agent that is already running, rather than launching one.
   * Dashboard callers claim `overrideDisabled` for the manual handoff; without it the
   * daemon refuses a parked task.
   *
   * The agent is reset first, so an agent holding anything the reset would take - a work
   * queue, a branch - refuses with a `resetConfirm` breakdown instead. Re-POST with
   * `confirmReset` once the operator has seen it; a clean agent never gets that far.
   */
  assignTask: (
    id: string,
    sessionId: string,
    overrideDisabled: boolean,
    confirmReset = false,
  ) =>
    post<AssignResult>(`/api/tasks/${encodeURIComponent(id)}/assign`, {
      sessionId,
      overrideDisabled,
      // A person's handover, so never held by a pause; see `dispatchBacklog`.
      overridePauseHold: true,
      confirmReset,
    }),
  cancelTask: (id: string) => post(`/api/tasks/${encodeURIComponent(id)}/cancel`),
  reclaimTask: (id: string) => post(`/api/tasks/${encodeURIComponent(id)}/reclaim`),
  // Put a cancelled/failed task back into the backlog so the autopilot can run it again.
  // The "run it" half of unblocking a dependent stranded behind a stopped prerequisite;
  // `completeTask(id, ..., true)` is the "it already landed" half. Refused (409) on a task
  // that is done or still live.
  rescheduleTask: (id: string) => post(`/api/tasks/${encodeURIComponent(id)}/reschedule`, {}),
  // Send a dispatched task back to the backlog at the rank it had, cancelling it first when it
  // is still live. The session footer's Return to backlog; refused (409) on a done task.
  requeueTask: (id: string) => post(`/api/tasks/${encodeURIComponent(id)}/requeue`, {}),
  // A dispatch that never started (`@shared/launch-failure.ts`). Dismiss answers every attempt
  // a failed tile stands for; report starts the session that catalogs the failure and drafts
  // its public bug report, which still waits for the operator to submit it; retry dispatches a
  // backlog kind again as the same task, and files a chat again as a new one.
  dismissLaunchFailures: (taskIds: readonly string[]) =>
    post<ActionResult & { dismissed?: number }>(`/api/launch-failures/dismiss`, { taskIds }),
  // Attention-inbox rows dismissed without resolving them (`src/server/attention-dismissals.ts`).
  // Null from the read means "not known", never "nothing dismissed".
  cleanupCases: async (offset: number) => {
    const page = await fetchJsonWithSignal<unknown>(`/api/worktrees/inbox-cleanup/cases?offset=${offset}`);
    const parsed = CleanupCasePageSchema.safeParse(page);
    return parsed.success ? parsed.data : null;
  },
  listAttentionDismissals: () =>
    fetchJsonWithSignal<{ dismissals: AttentionDismissal[] }>("/api/attention/dismissals"),
  // Refused with 409 and `superseded` when another window dismissed one of these rows since this
  // window last saw it (see `AttentionDismissalWriteSchema`).
  dismissAttentionItems: (items: readonly AttentionDismissalWrite[]) =>
    post<ActionResult & {
      accepted?: { itemId: string; revision: number }[];
      superseded?: string[];
    }>(`/api/attention/dismissals`, { items }),
  // Stuck rows set aside with Remind me later (`src/server/attention-snoozes.ts`), under the
  // `inbox-title-bar` flag. Null from the read means "not known", never "nothing snoozed".
  listAttentionSnoozes: () =>
    fetchJsonWithSignal<{ snoozes: AttentionSnooze[] }>("/api/attention/snoozes"),
  // The daemon sets the return time from its own clock and the chosen preset.
  snoozeAttentionItem: (snooze: SnoozeAttentionItem) =>
    post<ActionResult & { snooze?: AttentionSnooze }>(`/api/attention/snoozes`, snooze),
  // Show now: brings the row back before its time, through the sweep's own clear path.
  clearAttentionSnooze: (itemId: string) => del(`/api/attention/snoozes/${encodeURIComponent(itemId)}`),
  reportLaunchFailure: (taskId: string, repoRoot: string) =>
    post<ActionResult & { task?: Task; existing?: boolean }>(`/api/launch-failures/report`, { taskId, repoRoot }),
  retryLaunchFailure: (taskId: string) =>
    post<ActionResult & { task?: Task }>(`/api/launch-failures/retry`, { taskId }),
  // `satisfyDependents` is the operator's explicit override of the merge gate on
  // declared dependencies - omitted rather than sent as false so the request body stays
  // the one every existing caller already sends. See `CompleteTaskSchema`.
  completeTask: (
    id: string,
    outcome: string,
    outcomeUrl?: string,
    satisfyDependents?: boolean,
    requireStopped?: boolean,
    confirmIncompleteScout?: boolean,
  ) =>
    post<CompleteTaskResult>(`/api/tasks/${encodeURIComponent(id)}/complete`, {
      outcome,
      outcomeUrl,
      ...(satisfyDependents ? { satisfyDependents: true } : {}),
      ...(requireStopped ? { requireStopped: true } : {}),
      ...(confirmIncompleteScout ? { confirmIncompleteScout: true } : {}),
    }),
  /** The Complete dialog's confirm: mark the session's task done, then close the session, in one daemon call. */
  completeAndClose: (
    sessionId: string,
    choices: { outcome?: string; satisfyDependents?: boolean; confirmIncompleteScout?: boolean },
  ) =>
    post<CompleteAndCloseResult>(`/api/sessions/${encodeURIComponent(sessionId)}/complete-and-close`, {
      ...(choices.outcome ? { outcome: choices.outcome } : {}),
      ...(choices.satisfyDependents ? { satisfyDependents: true } : {}),
      ...(choices.confirmIncompleteScout ? { confirmIncompleteScout: true } : {}),
    }),
  deleteTask: (id: string) => del(`/api/tasks/${encodeURIComponent(id)}`),
  sessionlessFailedTasks: (cursor: SessionlessFailedTaskCursor | null, signal?: AbortSignal) => {
    const query = cursor ? `?${new URLSearchParams({ createdAt: String(cursor.createdAt), id: cursor.id })}` : "";
    return request<SessionlessFailedTaskPage & ActionResult>("GET", `/api/tasks/sessionless-failures${query}`, undefined, { signal });
  },
  /** Inspect provider-native close options and prior recovery state for a source-linked backlog task. */
  inspectTaskSourceClose: async (
    id: string,
    opts?: { localOnly?: boolean },
  ): Promise<InspectTaskSourceCloseResult> => {
    try {
      const qs = opts?.localOnly ? "?localOnly=1" : "";
      const r = await fetch(`/api/tasks/${encodeURIComponent(id)}/source-close${qs}`);
      const text = await r.text();
      const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      if (!r.ok) {
        return {
          ok: false,
          status: r.status,
          error: typeof body.error === "string" ? body.error : `HTTP ${r.status}`,
        };
      }
      return { ok: true, status: r.status, inspection: body as unknown as TaskSourceCloseInspection };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Could not reach Mission Control",
      };
    }
  },
  /** Close/resolve a task's linked upstream source item and delete the local backlog task. */
  deleteTaskWithSourceClose: (id: string, body: DeleteTaskWithSourceClose) =>
    post<DeleteTaskWithSourceCloseResult>(
      `/api/tasks/${encodeURIComponent(id)}/delete-with-source-close`,
      body,
    ),
  /** Dismiss an incomplete delete-close recovery state and keep the task in the backlog. */
  dismissTaskSourceClose: (id: string, recoveryRevision?: string) => {
    const qs = recoveryRevision ? `?recoveryRevision=${encodeURIComponent(recoveryRevision)}` : "";
    return request<ActionResult & { dismissed?: boolean; recovery?: TaskSourceCloseRecovery | null }>(
      "DELETE",
      `/api/tasks/${encodeURIComponent(id)}/source-close${qs}`,
    );
  },
  /**
   * The board's bulk edit: one change to several backlog tasks, written to all of them or
   * to none. A refusal names the task that stopped it.
   */
  bulkUpdateTasks: (body: BulkUpdateTasksInput) => post(`/api/tasks/bulk-update`, body),
  /**
   * Drop one dependency edge from a backlog task. The daemon removes it from the task as it
   * holds it now, so an edge added after the caller last rendered the task survives.
   */
  removeTaskDependency: (id: string, dependency: TaskDependencyInput) =>
    post(`/api/tasks/bulk-update`, { taskIds: [id], dependencies: { remove: [dependency] } } satisfies BulkUpdateTasksInput),
  /**
   * Delete several backlog tasks. Not atomic (see `TaskManager.bulkRemove`), so a late
   * refusal carries the ids that did and did not go.
   */
  bulkDeleteTasks: (taskIds: string[]) =>
    post<ActionResult & { removed?: string[]; failed?: Array<{ taskId: string; error: string }> }>(
      `/api/tasks/bulk-delete`,
      { taskIds },
    ),
  /**
   * File this backlog task as an item in the tracker a configured source points at - the one
   * outward write in the task-sources feature, and the only call here that PUBLISHES.
   *
   * The task stays in the backlog; what changes is that its row now carries the ref of the
   * item created for it. See `PushTaskResult` for why the two failure readings are not
   * interchangeable, and never retry one carrying `outcomeUnknown`.
   */
  pushTaskToSource: (id: string, sourceId: string) =>
    post<PushTaskResult>(`/api/tasks/${encodeURIComponent(id)}/push`, { sourceId }),

  // --- Foreman (auto-responder) ---
  setForemanConfig: (cfg: ForemanConfigPatch) => put(`/api/foreman/config`, cfg),
  retryForemanPlanner: () => post(`/api/foreman/planner/retry`, {}),
  /** Each group with the occurrence the operator was shown; resolves with how many hid. */
  dismissForemanErrors: (issues: { id: string; occurrenceId: string }[]) =>
    post<ActionResult & { dismissed?: number }>(`/api/foreman/health/dismiss`, { issues }),
  setSkillsConfig: (cfg: SkillsConfigPatch) => put(`/api/skills/config`, cfg),

  // --- Harnesses (dispatch-time defaults) ---
  setHarnessesConfig: (cfg: HarnessesConfigPatch) => put(`/api/harnesses/config`, cfg),
  // --- Terminals (which terminal app a multiplexer's sessions are focused into) ---
  setTerminalsConfig: (cfg: TerminalsConfigPatch) => put(`/api/terminals/config`, cfg),
  setInspectorConfig: (cfg: InspectorConfigPatch) => put(`/api/inspector/config`, cfg),
  /**
   * Close the findings the Inspector is carrying on one pull request.
   *
   * The way out of a finding that has genuinely been addressed but that nothing can mark
   * resolved - the review round only closes fingerprints the model lists, and it stops
   * running once the head has been reviewed. It does not merge anything and it does not
   * relax a gate: every other merge condition, including GitHub's own unresolved review
   * threads, is still checked on the next sweep.
   */
  resolveInspectorFindings: (prKey: string) =>
    post<ActionResult & ResolveFindingsResult>(`/api/inspector/resolve-findings`, { prKey }),
  /**
   * Stacked pull requests: send a catch-up or restack prompt, or a broken-stack action, to the
   * child's owning session. Through the same inject route and guards Foreman's follow-up uses;
   * the daemon builds the text, so `text` here is only a placeholder the route replaces.
   */
  sendStackPrompt: (sessionId: string, stack: import("@shared/stacking.ts").StackPromptRequest) =>
    post(`/api/sessions/${encodeURIComponent(sessionId)}/inject`, {
      text: `Stacked pull request: ${stack.kind}`, buffer: false, origin: "human", stack,
    }),
  /** *Wait for a replacement* on a broken stack, or withdraw it. */
  stackAwaitReplacement: (prKey: string, wait: boolean) =>
    post(`/api/inspector/stack/await-replacement`, { prKey, wait }),

  // --- LLM (which provider does the app's own offline work, and on which model) ---
  setLlmConfig: (cfg: LlmConfigPatch) => put(`/api/llm/config`, cfg),

  // --- Shipping (YOLO mode: merging the clean ones) ---
  setShippingConfig: (cfg: ShippingConfigPatch) => put(`/api/shipping/config`, cfg),
  /** `expectRemove` is the exact deletion list the page showed; a mismatch answers 409. */
  setDatabaseBackupsConfig: (request: DatabaseBackupsSaveRequest) =>
    put<ActionResult & { message?: string }>(`/api/storage/backups/config`, request),
  /** Back up now: a `manual` database copy. A failure carries the capture's own message. */
  backUpDatabase: () => post<ActionResult & { message?: string }>(`/api/storage/backups`),
  /** `signal` lets a caller bound the write; an abort settles as `{ ok: false }`. */
  setAgentEnvironment: (names: string[], expectedRevision: string) =>
    put<ActionResult & Partial<AgentEnvironmentSettingsView>>("/api/agent-environment", { names, expectedRevision }),
  setFeatureFlags: (intent: FeatureFlagIntent, options?: { signal?: AbortSignal }) =>
    put<ActionResult & { config?: FeatureFlagsConfig }>("/api/feature-flags", intent, options),
  // --- Voice, behind its preview flag (404 while it is off) ---
  reserveVoiceProviderWrite: (intent: VoiceProviderIntent, signal: AbortSignal) =>
    post<ActionResult & { ticket?: string; intentReceipt?: string; config?: VoiceConfig; providerRevision?: string; intentWindow?: { token: string; receipt: string; quietForMs: number; pendingSelection: boolean } }>(
      "/api/voice/config/provider-intent", intent, { signal }),
  setVoiceConfig: (
    patch: VoiceConfigPatch,
    ticket: string | undefined,
    signal: AbortSignal,
    settingsExpiry?: number,
    expectedRetentionDays?: number,
  ) =>
    put<ActionResult & { config?: VoiceConfig; providerRevision?: string; code?: string }>("/api/voice/config", patch,
      {
        signal,
        headers: {
          ...(ticket && { "x-voice-provider-ticket": ticket }),
          ...(settingsExpiry !== undefined && { "x-voice-config-expires-at": String(settingsExpiry) }),
          ...(expectedRetentionDays !== undefined && { "x-voice-expected-retention-days": String(expectedRetentionDays) }),
        },
      }),
  voiceFollowUpRepository: (id: string) => request<ActionResult & { repoRoot?: string }>(
    "GET", `/api/voice/tasks/${encodeURIComponent(id)}/follow-up`, undefined, { signal: AbortSignal.timeout(5000) }),
  setVoicePlacement: (confirmation: import("@shared/voice.ts").VoiceConfirmationPlacement, expectedVersion: VoiceRevision, writeId: string, signal: AbortSignal) =>
    put<VoiceUiWriteResult & { writeId?: string }>("/api/voice/confirmation", { confirmation, expectedVersion, writeId }, { signal }),
  setVoicePlacements: (
    placements: Partial<import("@shared/voice.ts").VoiceSurfacePlacements>,
    expectedVersion: VoiceRevision,
    writeId: string,
    signal: AbortSignal,
  ) =>
    put<VoiceUiWriteResult & { writeId?: string }>("/api/voice/placements", { placements, expectedVersion, writeId }, { signal }),
  voiceAnswerAction: (id: string, action: "cancel" | "send-now", windowId?: string, editedReview?: string) =>
    request<ActionResult>("POST", `/api/voice/cards/${encodeURIComponent(id)}/${action}` + (windowId && action === "send-now" ? "?windowId=" + encodeURIComponent(windowId) : ""),
      undefined, { signal: AbortSignal.timeout(10_000), ...(editedReview && { headers: { "x-voice-edit-review": editedReview } }) }),
  voiceCardAction: async (id: string, action: "cancel" | "send-now" | "pick", options: {
    candidate?: VoiceCard["candidates"][number]; deadline?: number | null; answerCompanion?: boolean;
  } = {}) => {
    // Leave the transport alive through the possible delivery window, plus a short
    // grace period for the reply. The card can offer a retry independently.
    const remaining = options.deadline == null ? 0 : Math.max(0, options.deadline - performance.now());
    const confirmation = options.candidate?.kind === "question" ? VOICE_DASHBOARD_CONFIRM_MS : 0;
    const signal = AbortSignal.timeout(Math.max(Math.ceil(remaining), confirmation) + 2000);
    const source = options.answerCompanion && action === "send-now" ? "?source=card" : "";
    const result = await post(`/api/voice/cards/${encodeURIComponent(id)}/${action}${source}`,
      options.candidate ? { id: options.candidate.id } : undefined, { signal });
    return signal.aborted ? { ok: false, error: "The request timed out." } : result;
  },
  clearRecentlyHeard: (signal: AbortSignal) => request("DELETE", "/api/voice/heard", undefined, { signal }),
  clearHeardLog: (signal: AbortSignal) => request("DELETE", "/api/voice/heard/log", undefined, { signal }),
  setVoiceIndicator: (id: VoiceIndicatorId, enabled: boolean, signal: AbortSignal) =>
    put<VoiceUiWriteResult>("/api/voice/indicators", { id, enabled }, { signal }),
  setVoiceMuted: (muted: boolean, signal: AbortSignal) =>
    post<ActionResult & { state?: VoiceState }>("/api/voice/mute", { muted }, { signal }),
  /** A 409 carries `reason` when there is no model to download. */
  startVoiceModelDownload: () =>
    post<ActionResult & { model?: VoiceModelState; reason?: string }>("/api/voice/model/download"),
  cancelVoiceModelDownload: () =>
    request<ActionResult & { model?: VoiceModelState }>("DELETE", "/api/voice/model/download"),
  auditionVoiceSpeech: (cancel: AbortSignal) =>
    post<ActionResult & { id?: string; reason?: string }>("/api/voice/speech/audition", undefined, voiceSpeechRequestOptions(cancel)),
  startVoiceSpeechDownload: () =>
    post<ActionResult & { reason?: string }>("/api/voice/speech/model/download", undefined, voiceSpeechRequestOptions()),
  cancelVoiceSpeechDownload: () => request("DELETE", "/api/voice/speech/model/download", undefined, voiceSpeechRequestOptions()),
  stopVoiceSpeech: (id: string) => post("/api/voice/speech/stop", { id }, voiceSpeechRequestOptions()),
  /** Play the named held replies, or every unread one, oldest first. A refusal carries `reason`. */
  playHeldReplies: (ids?: readonly string[]) =>
    post<ActionResult & Partial<CallHoldList> & { reason?: string }>("/api/voice/held/play", ids ? { ids } : {}, voiceSpeechRequestOptions()),
  stopHeldReplies: () => post<ActionResult & Partial<CallHoldList>>("/api/voice/held/stop", {}, voiceSpeechRequestOptions()),
  markHeldRepliesRead: (ids?: readonly string[]) =>
    post<ActionResult & Partial<CallHoldList>>("/api/voice/held/read", ids ? { ids } : {}, voiceSpeechRequestOptions()),
  clearHeldReplies: () => request<ActionResult & Partial<CallHoldList>>("DELETE", "/api/voice/held", undefined, voiceSpeechRequestOptions()),
  /** Spoken replies (`voice-spoken-replies`): a session's or resident's voice and mute. */
  cancelConversationQuestion: (request: import("@shared/voice.ts").ConversationCancellation) =>
    post<ActionResult & { inactive?: boolean }>("/api/voice/conversation/question/cancel", request, voiceSpeechRequestOptions()),
  changeConversation: async (change: import("@shared/voice.ts").ConversationMutation) => {
    const options = voiceSpeechRequestOptions();
    const result = await put<ActionResult>("/api/voice/conversation", change, options);
    return options.signal.aborted
      ? { ok: false, error: "Conversation change timed out. Check the status before retrying." }
      : result;
  },
  getVoiceSpeaker: (of: { session: string } | { resident: string }) =>
    request<ActionResult & Partial<SpeakerSummary>>("GET", "session" in of
      ? `/api/voice/speakers?session=${encodeURIComponent(of.session)}`
      : `/api/voice/speakers?resident=${encodeURIComponent(of.resident)}`),
  setVoiceSpeakerMuted: (sourceKey: string, muted: boolean) =>
    put<ActionResult & { sourceKey?: string; muted?: boolean }>("/api/voice/speakers/mute", { sourceKey, muted }),
  /** Save one provider's decision-model key. The answer is the report, never the key. */
  saveVoiceDecisionKey: (provider: VoiceKeyProvider, key: string, options: VoiceKeyWriteOptions) =>
    put<ActionResult & Partial<VoiceDecisionKeyReport> & { reason?: string }>("/api/voice/decision-key", { provider, key },
      keyWriteRequest(options)),
  removeVoiceDecisionKey: (provider: VoiceKeyProvider, options: VoiceKeyWriteOptions) =>
    request<ActionResult & Partial<VoiceDecisionKeyReport> & { reason?: string }>(
      "DELETE", `/api/voice/decision-key?provider=${encodeURIComponent(provider)}`, undefined, keyWriteRequest(options)),
  // --- Plugins, behind their preview flag (404 while it is off) ---
  /** Every plugin, and how this daemon can take an approval. Checks the approved copies first. */
  uiPlugins: () => request<ActionResult & Partial<UiPluginsReply>>("GET", "/api/plugins"),
  /** Copy the plugin in a folder or at a Git link. A refusal carries every reason in `problems`. */
  addUiPlugin: (path: string) =>
    post<ActionResult & { plugin?: UiPluginView; waiting?: boolean; problems?: string[] }>("/api/plugins", { path }),
  /** Approve one exact copy. Call it through `approveWithClick`, which arms the click first. */
  approveUiPlugin: (id: string, body: ApproveUiPlugin) =>
    post(`/api/plugins/${encodeURIComponent(id)}/approve`, body),
  /** Whether a plugin's folder holds other files than the approved ones. */
  uiPluginFolder: (id: string) => request<ActionResult & Partial<UiPluginFolderReply>>("GET", `/api/plugins/${encodeURIComponent(id)}/folder`),
  /** Copy and approve what a plugin's folder holds now. Also through `approveWithClick`. */
  loadUiPluginChanges: (id: string, body: ApproveUiPlugin) =>
    post(`/api/plugins/${encodeURIComponent(id)}/load`, body),
  /** Look for a newer version of a plugin from Git. Why it failed, if it did, is in its `checkError`. */
  checkUiPlugin: async (id: string) => {
    const signal = AbortSignal.timeout(UI_PLUGIN_CHECK_REQUEST_MS);
    const result = await post(`/api/plugins/${encodeURIComponent(id)}/check`, {}, { signal });
    return result.ok || !signal.aborted ? result : { ...result, error: "Mission Control did not answer in time. Try again." };
  },
  /** Run the version before this one. */
  goBackUiPlugin: (id: string) => post(`/api/plugins/${encodeURIComponent(id)}/back`, {}),
  setUiPluginEnabled: (id: string, enabled: boolean) =>
    put(`/api/plugins/${encodeURIComponent(id)}/enabled`, { enabled }),
  /** Put a plugin's board or conversation window in place of the built-in one, or the built-in one back. */
  setUiPluginScreens: (change: SetUiPluginScreens) => put("/api/plugins/screens", change),
  removeUiPlugin: (id: string) => request("DELETE", `/api/plugins/${encodeURIComponent(id)}`),
  /**
   * One change a plugin's page asked for. Retry with the same request id, which never makes it
   * twice. That holds after a timeout too: the daemon goes on, and a retry waits for its answer.
   */
  runUiPluginOperation: (id: string, body: RunUiPluginOperation) =>
    post<ActionResult & { result?: unknown; code?: PluginRefusalCode }>(`/api/plugins/${encodeURIComponent(id)}/operations`, body,
      { signal: AbortSignal.timeout(UI_PLUGIN_OPERATION_REQUEST_MS) }),
  uiPluginActivity: (id: string) =>
    request<ActionResult & Partial<UiPluginActivityReply>>("GET", `/api/plugins/${encodeURIComponent(id)}/activity`),
  /** What a plugin's page keeps for itself. Called for the page, which can make no request of its own. */
  getPluginStorage: (id: string, key: string) =>
    request<ActionResult & { value?: string | null }>("GET", `/api/plugins/${encodeURIComponent(id)}/storage/${encodeURIComponent(key)}`),
  setPluginStorage: (id: string, key: string, value: string) =>
    put(`/api/plugins/${encodeURIComponent(id)}/storage/${encodeURIComponent(key)}`, { value }),
  deletePluginStorage: (id: string, key: string) =>
    request("DELETE", `/api/plugins/${encodeURIComponent(id)}/storage/${encodeURIComponent(key)}`),
  // --- Task shaping, behind its preview flag (404 while it is off) ---
  /** The config view, the folder's shapers and whether each named variable is set. Never a value. */
  getShaping: (signal?: AbortSignal) =>
    request<ActionResult & Partial<ShapingReply> & { reason?: string }>("GET", "/api/shaping", undefined, { signal }),
  /**
   * Start a sign-in for a shaper that carries the `auth` marker (404 while `shaper-sign-in` is
   * off). The reply's `authorizationUrl` is the one place the link appears: the sign-in list
   * never carries it. A refusal carries the daemon's fixed `reason`.
   */
  signInShaper: (shaper: string) =>
    post<ActionResult & Partial<ShaperSignInReply> & { reason?: string }>("/api/shaping/sign-in", { shaper }),
  /** End a connection's sign-in, pending or held. A refusal carries the daemon's fixed `reason`. */
  signOutShaper: (connection: string) =>
    post<ActionResult & Partial<ShaperSignOutReply> & { reason?: string }>("/api/shaping/sign-out", { connection }),
  /** Apply one intent. A refusal carries the daemon's `reason`. */
  setShaping: (intent: ShapingIntent, options?: { signal?: AbortSignal; order?: string }) =>
    put<ActionResult & { config?: ShapingConfigView; reason?: string; floor?: number }>("/api/shaping", intent, {
      signal: options?.signal,
      ...(options?.order ? { headers: { [SHAPING_WRITE_ORDER_HEADER]: options.order } } : {}),
    }),
  /**
   * Dry-run one shaper against a checkout. A shaper that fails is an outcome in the reply, not an
   * error. Aborting `signal` closes the request, and the daemon stops the shaper with it.
   */
  testShaper: async (body: ShapingTestRequest, signal?: AbortSignal): Promise<
    { ok: true; run: ShapingRun } | { ok: false; aborted: boolean; reason: string }
  > => {
    try {
      const res = await actionFetch("/api/shaping/test", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal,
      });
      const data = (await res.json().catch(() => undefined)) as unknown;
      if (!res.ok) {
        const failure = (data ?? {}) as { error?: string; reason?: string };
        return { ok: false, aborted: false, reason: failure.reason ?? failure.error ?? `HTTP ${res.status}` };
      }
      // A success reply is read against the run's own shape, never padded out: a reply missing a
      // field must not draw as a run that would add nothing.
      const run = readShapingRun(data);
      if (!run) return { ok: false, aborted: false, reason: "The daemon's dry-run reply was incomplete, so its result cannot be shown." };
      return { ok: true, run };
    } catch (error) {
      return { ok: false, aborted: signal?.aborted === true, reason: error instanceof Error ? error.message : String(error) };
    }
  },
  setStorageLimits: (patch: StorageLimitsConfigPatch) =>
    put<ActionResult & { message?: string }>(`/api/storage/limits`, patch),
  /** Start measuring the state directory. It finishes in the background. */
  measureStorage: () => post<ActionResult & { message?: string }>(`/api/storage/usage/measure`),

  // --- Repository discovery roots ---
  // Forgets the window's repository list once the save is ACCEPTED: the directories it
  // answered for have changed, and a picker must not offer a repository just removed. A
  // refused or failed save changed nothing, so the list, every read in flight and any open
  // picker are left alone. Forgetting here rather than waiting for `repo_index_changed` also
  // drops reads sent before the save, and clears the announced identity so this window takes
  // its new index before its own announcement arrives. A rescan keeps the list - same
  // directories, and a list that is a few seconds old beats none.
  setRepoIndex: async (cfg: RepoIndexConfigPatch, revision: string) => {
    const saved = await put<ActionResult & RepoIndexView>(`/api/repo-index`, { ...cfg, revision });
    if (saved.ok) forgetCachedRepos();
    return saved;
  },
  rescanRepoIndex: () => post<ActionResult & RepoIndexView>(`/api/repo-index/rescan`),

  // --- Pipelines (observing an external SDLC engine) ---
  setPipelines: setPipelinesConfig,
  setPipelineRuntime: (launchRuntime: PipelineLaunchRuntime) =>
    writePipelinesConfig({ method: "PATCH", config: { launchRuntime } }),
  registerPipelineRepo: (provider: PipelineProviderId, repoRoot: string) =>
    post<ActionResult & PipelineRepoRegistrationResponse>(`/api/pipelines/register`, {
      provider,
      repoRoot,
    }),

  // --- Task sources (pulling work into the backlog) ---
  setTaskSources: (cfg: TaskSourcesConfigPatch, revision: string) =>
    put<ActionResult & Pick<TaskSourcesView, "revision">>(`/api/task-sources/config`, { ...cfg, revision }),
  /** Sweep one source now. The report says what it filed, skipped and dropped. */
  sweepTaskSource: (id: string) =>
    post<ActionResult & SweepReport>(`/api/task-sources/${encodeURIComponent(id)}/sweep`),
  resolveTaskSourceSync: (id: string, taskId: string, version: string, choice: "source" | "local") =>
    post<ActionResult & { view: TaskSourcesView }>(
      `/api/task-sources/${encodeURIComponent(id)}/sync/${encodeURIComponent(taskId)}/resolve`, { version, choice },
    ),
  resolveTaskSourceSyncBatch: (id: string, reviews: SourceSyncResolutionTarget[], choice: "source" | "local") =>
    post<ActionResult & { results: SourceSyncResolution[] }>(
      `/api/task-sources/${encodeURIComponent(id)}/sync/resolve`, { reviews, choice },
      { signal: AbortSignal.timeout(SOURCE_SYNC_BATCH_REQUEST_MS) },
    ),
  /** "Is this actually going to work?" - the question an empty sweep cannot answer. */
  preflightTaskSource: (id: string) =>
    post<ActionResult & { problem: string | null }>(
      `/api/task-sources/${encodeURIComponent(id)}/preflight`,
    ),
  /** Forget what this source has filed, so it can file it again. */
  forgetTaskSourceSeen: (id: string) =>
    del(`/api/task-sources/${encodeURIComponent(id)}/seen`),
  /**
   * Put this source's stalled write-backs back in the queue.
   *
   * `includeUnknown` is always sent, never defaulted away, because the two presses it
   * distinguishes are different acts: retrying a refusal costs nothing, while retrying a
   * delivery whose outcome could not be read may comment twice or re-close an item
   * somebody reopened. A caller that omitted it would be making the riskier request by
   * accident.
   */
  retryTaskSourceWriteback: (id: string, includeUnknown: boolean) =>
    post<ActionResult & { retried: number; view: TaskSourcesView }>(
      `/api/task-sources/${encodeURIComponent(id)}/writeback/retry`,
      { includeUnknown },
    ),
  /** Drop this source's whole write-back queue. The counterpart to forgetting seen items. */
  discardTaskSourceWriteback: (id: string) =>
    request<ActionResult & { discarded: number; view: TaskSourcesView }>(
      "DELETE",
      `/api/task-sources/${encodeURIComponent(id)}/writeback`,
    ),

  // --- Dashboard UI preferences (layout, keybindings, alerts, rich text) ---
  setSessionSettingsAccess: (input: import("@shared/session-control-authorization.ts").SessionSettingsAuthorization, signal: AbortSignal) =>
    put("/api/session-settings-access", input, { signal }),
  setUiConfig: (cfg: UiConfigPatch, signal?: AbortSignal) => put<ActionResult & Partial<UiConfigView>>(`/api/ui/config`, cfg, { signal }),
  answerNamePrompt: (answer: NamePromptAnswer, signal: AbortSignal) =>
    put<ActionResult & Partial<UiConfigView>>("/api/ui/name-prompt", answer, { signal }),
  setCostConfig: (cfg: CostConfigPatch) => put(`/api/cost/config`, cfg),
  setCostDashboardConfig: async (patch: CostDashboardConfigPatch): Promise<ActionResult> => {
    const deadline = AbortSignal.timeout(COST_SETTINGS_REQUEST_MS);
    const result = await put(`/api/cost/dashboard`, patch, { signal: deadline });
    return !result.ok && deadline.aborted ? { ok: false, error: UNANSWERED } : result;
  },

  acknowledgeWhatsNew: (id: string) =>
    post<ActionResult & Partial<WhatsNewAcknowledgment>>(`/api/whats-new/${encodeURIComponent(id)}/ack`,
      undefined, { signal: AbortSignal.timeout(WHATS_NEW_ACK_TIMEOUT_MS) }),
  acknowledgeAllWhatsNew: (ids: readonly string[]) =>
    post<ActionResult & Partial<WhatsNewBulkAcknowledgment>>("/api/whats-new/ack",
      { ids }, { signal: AbortSignal.timeout(WHATS_NEW_ACK_TIMEOUT_MS) }),

  // --- First-run setup reminder ---
  dismissSetupBanner: (snapshotToken: string, acknowledged: SetupRowId[]) =>
    put(`/api/setup/checks`, { snapshotToken, acknowledged }),

  // --- Away mode ---
  setAwayConfig: (cfg: AwayConfigPatch) => put(`/api/away`, cfg),
  setNote: (id: string, note: SetNote) => put(`/api/sessions/${encodeURIComponent(id)}/note`, note),

  // --- Foreman invites: whether Foreman may act in this session at all ---
  //
  // Both body-less, matching the routes. The answer never comes back through the
  // response: the daemon re-resolves the session and emits a `session_upsert`, so the
  // rail and every "not-invited" sentence flip from the stream that already owns the
  // session record rather than from a second, racing copy of it held here.
  /** Let Foreman triage, wrap up, and follow PRs in this session. */
  inviteForeman: (id: string) => post(`/api/sessions/${encodeURIComponent(id)}/foreman-invite`),
  /** Remove Foreman from this session. Authoritative even for embedded SDK sessions. */
  withdrawForemanInvite: (id: string) =>
    del(`/api/sessions/${encodeURIComponent(id)}/foreman-invite`),

  // --- Foreman episodes: the append-only record behind the note ---
  /**
   * Stamp your answer onto the episode Foreman left open.
   *
   * Paired with `setNote`, not replaced by it. The note is current state, so
   * answering correctly clears its recommendation; the episode is the record, so it
   * keeps what was sent and who sent it. Before this existed, Approve nulled the
   * recommendation and the words that went to the child survived nowhere at all.
   */
  resolveEpisode: (id: string, p: ResolveEpisode) =>
    post(`/api/sessions/${encodeURIComponent(id)}/foreman-episode/resolve`, p),
  episodes: (id: string) =>
    fetchJson<ForemanEpisode[]>(`/api/sessions/${encodeURIComponent(id)}/foreman-episodes`),
  /** Full resolved intent for the Foreman drawer; the session snapshot carries only its summary. */
  goal: (id: string) =>
    fetchJson<SessionGoal>(`/api/sessions/${encodeURIComponent(id)}/goal`),
  /**
   * Accept the current objective as is: record every pending instruction as steering and let
   * Foreman judge completion against this objective on its next tick. Never changes the
   * objective. 404 without a goal, 409 without an objective, otherwise the full record.
   */
  acceptGoal: (id: string, timeoutMs?: number) => acceptGoal(id, timeoutMs),
  /**
   * The session's intent as the Intent tab reads it: the Goal, its change history newest
   * first, the opening request and the steering notes. Null when the `editable-intent` flag
   * is off, the session has no Goal, or the read failed.
   */
  /** A definite (4xx) refusal means no intent; anything else is worth retrying. */
  intent: (id: string) =>
    readJson<SessionIntentRead>(`/api/sessions/${encodeURIComponent(id)}/intent`, {
      signal: AbortSignal.timeout(INTENT_REQUEST_TIMEOUT_MS),
    }),
  /** Replace or revert the session's intent, as the operator. Never throws. */
  editIntent: (id: string, body: IntentEdit) => editIntent(id, body),
  adoptRunIntent: (runId: string, body: { expectedObjectiveVersion: number; intentClick?: string }) =>
    adoptRunIntent(runId, body),
  /**
   * Turn a task's stop-asking grant on or off (`editable-intent`), recorded in `sessionId`'s
   * History. `intentClick` is a desktop click armed for that session. Never throws.
   */
  setIntentStopAsking: (taskId: string, body: { enabled: boolean; sessionId: string; intentClick?: string }) =>
    setIntentStopAsking(taskId, body),
  /**
   * The fleet-wide Intent changes list: the newest changes applied without the operator's click,
   * other than opening seeds, across every session. Null when `editable-intent` is off or the
   * read failed.
   */
  intentChanges: () => fetchJson<IntentChangesRead>("/api/intent-changes"),

  /**
   * The answers this session's human gave, oldest first - the durable half of the
   * conversation's review entries. Served from SQLite, so a reopened dashboard or a
   * restarted daemon still shows what was decided; the live SSE reviews are folded in on
   * top of these for immediacy (see `useTimelineReviews`).
   */
  resolvedReviews: (id: string) =>
    readJson<ReviewItem[]>(`/api/sessions/${encodeURIComponent(id)}/resolved-reviews`),
  /**
   * The same history for the sessions this conversation was runtime-transferred from. Read only
   * to draw an answer delivered here whose question a predecessor asked.
   */
  lineageReviews: (id: string) =>
    readJson<ReviewItem[]>(`/api/sessions/${encodeURIComponent(id)}/resolved-reviews?lineage=1`),

  // --- Foreman session work queues ---
  addWorkItem: (id: string, intent: string) =>
    post(`/api/sessions/${encodeURIComponent(id)}/queue`, { intent }),
  /** Edit a waiting item. CAS on `revision` - a 409 means Foreman got there first. */
  editWorkItem: (id: string, itemId: string, intent: string, revision: number) =>
    patch(`/api/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(itemId)}`, {
      intent,
      revision,
    }),
  removeWorkItem: (id: string, itemId: string) =>
    del(`/api/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(itemId)}`),
  reorderQueue: (id: string, ids: string[]) =>
    put(`/api/sessions/${encodeURIComponent(id)}/queue/order`, { ids }),
  approveWorkItem: (id: string, itemId: string) =>
    post(`/api/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(itemId)}/approve`),
  setWrapupAnswer: (id: string, answer: string | null) =>
    put(`/api/sessions/${encodeURIComponent(id)}/queue/wrapup`, { answer }),
  startBuiltinReview: (
    id: string,
    requestId: string,
    engine: WorkflowEngine,
    evidence: WorkflowUploadEvidenceLocator[] = [],
  ) =>
    post<{ run?: { id: string } } & ActionResult>(
      `/api/sessions/${encodeURIComponent(id)}/workflow-review`,
      { requestId, engine, evidence },
    ),
  reattachQueue: (id: string, noteKey: string) =>
    post(`/api/sessions/${encodeURIComponent(id)}/queue/reattach`, { noteKey }),
  /** Deliver a whole multi-line prompt as one bracketed-paste submission. */
  injectPrompt: (id: string, text: string, buffer = true, answerAloud?: boolean, answerCommand?: boolean, recalledTurnId?: string) =>
    post(`/api/sessions/${encodeURIComponent(id)}/inject`, { text, buffer, answerAloud, answerCommand, recalledTurnId }),

  // ---- Archives ----

  /** One bounded, cursor-paged window of the archive catalog, newest first. */
  listArchives: (query: Partial<ArchiveSearchQuery>, signal?: AbortSignal) =>
    archiveJson<ArchivePage>(archiveSearchPath(query), signal),

  /**
   * One archive in full: provenance, completeness, and artifact metadata, but no bodies.
   *
   * Fetched even for a key absent from the current window, which is what makes a deep link
   * to a filtered-out archive open the archive instead of an empty reader.
   */
  archiveDetail: (archiveKey: string, signal?: AbortSignal) =>
    archiveJson<ArchiveDetail>(`/api/archives/${encodeURIComponent(archiveKey)}`, signal),

  /**
   * One artifact's bytes, addressed by its GENERATED id.
   *
   * The caller never builds a path: the daemon resolves the stored relative path beneath the
   * verified archive root and refuses anything that escapes it, so an artifact id is the only
   * thing that crosses this boundary. The route always answers as an attachment with
   * `default-src 'none'; sandbox`, so these bytes are inert wherever they land - a blob URL
   * made from one cannot execute, and the caller is expected to revoke it.
   */
  archiveArtifact: async (
    archiveKey: string,
    artifactId: string,
    signal?: AbortSignal,
  ): Promise<ArchiveRead<ArchiveArtifactBody>> => {
    try {
      const res = await actionFetch(
        `/api/archives/${encodeURIComponent(archiveKey)}/artifacts/${encodeURIComponent(artifactId)}`,
        signal ? { signal } : {},
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        return { ok: false, error: body.error ?? `HTTP ${res.status}`, status: res.status };
      }
      const blob = await res.blob();
      // The daemon's own content type wins over the blob's, which is empty for anything it
      // served with `nosniff` and a generic type.
      const mediaType = res.headers.get("content-type")?.split(";")[0]?.trim() || blob.type;
      return { ok: true, value: { blob, mediaType: mediaType || "application/octet-stream" } };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },

  /** Hand one archived artifact to an application outside Mission Control. */
  openArchiveArtifact: (archiveKey: string, artifactId: string, target: OpenTargetId) =>
    post<OpenFileResult & ActionResult>(
      `/api/archives/${encodeURIComponent(archiveKey)}/artifacts/${encodeURIComponent(artifactId)}/open`,
      { target },
    ),

  /** Change only this machine's display name for an immutable archive. */
  renameArchive: (archiveKey: string, title: string) =>
    request<ActionResult & { title?: string }>(
      "PATCH",
      `/api/archives/${encodeURIComponent(archiveKey)}`,
      { title },
    ),

  /**
   * Delete one archive from THIS machine's library.
   *
   * `confirmArchiveKey` is echoed and must equal the route's key or the daemon refuses with
   * a 409. That is not belt-and-braces: it binds the deletion to the record the operator was
   * looking at, so a list that reordered under a stale browser cannot turn a confirmed
   * delete into a delete of whatever now occupies that position.
   */
  deleteArchive: (archiveKey: string) =>
    request<{ deletedBundle?: boolean } & ActionResult>(
      "DELETE",
      `/api/archives/${encodeURIComponent(archiveKey)}`,
      { confirmArchiveKey: archiveKey },
    ),
};

// ---- line comments in the Files workspace ----
//
// Writers only. There is deliberately no `fetchFileComments` poll beside these: the
// snapshot and the two `file_comment_thread_*` frames are the whole read path, so a surface
// that polled would be a second answer to "what threads does this file have" that drifts
// the moment a second window writes one. The one read here is the single-thread route, and
// it exists for exactly one reason - the snapshot caps a thread's message list, and this is
// how a surface that has been told it is looking at a tail gets the rest.

/**
 * Every mutating file-comment call answers `{ thread }` or an `{ error }`, and each returns
 * the thread the daemon just wrote. The live frame is what the UI actually re-renders from;
 * the returned thread is for the caller that needs the id or the refusal.
 */
async function fileCommentWrite(
  path: string,
  init?: RequestInit,
): Promise<{ ok: true; thread: FileCommentThread } | { ok: false; error: string }> {
  try {
    const res = await actionFetch(path, {
      method: "POST",
      headers: init?.body ? { "content-type": "application/json" } : undefined,
      ...init,
    });
    const data = (await res.json().catch(() => ({}))) as {
      thread?: FileCommentThread;
      error?: string;
    };
    if (!res.ok || !data.thread) return { ok: false, error: data.error ?? `HTTP ${res.status}` };
    return { ok: true, thread: data.thread };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export const createFileComment = (sessionId: string, body: CreateFileCommentBody) =>
  fileCommentWrite(`/api/sessions/${encodeURIComponent(sessionId)}/file-comments`, {
    body: JSON.stringify(body),
  });

/**
 * Which SOURCE lines the block clicked in the HTML preview covers.
 *
 * A READ despite the POST - it writes nothing, and the create route is still the only way a
 * comment comes into being. It is a POST because the structural path is a list.
 *
 * The refusal is passed through verbatim rather than replaced with a status code, because
 * the daemon's sentence is the one a person can act on: it says the render is stale and to
 * reload it, which is the only way this can honestly fail.
 */
export async function resolveHtmlBlockAnchor(
  sessionId: string,
  body: HtmlBlockAnchorBody,
): Promise<
  | {
      ok: true;
      startLine: number;
      endLine: number;
      quote: string;
      blockPath: HtmlBlockPathStep[];
      blockQuote: string;
      revision: string | null;
    }
  | { ok: false; error: string; status: number | null }
> {
  try {
    const res = await actionFetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/html-block-anchor`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    const data = (await res.json().catch(() => ({}))) as {
      startLine?: number;
      endLine?: number;
      quote?: string;
      blockPath?: HtmlBlockPathStep[];
      blockQuote?: string;
      revision?: string | null;
      error?: string;
    };
    if (
      !res.ok
      || typeof data.startLine !== "number"
      || typeof data.quote !== "string"
      || !Array.isArray(data.blockPath)
      || typeof data.blockQuote !== "string"
    ) {
      return { ok: false, error: data.error ?? `HTTP ${res.status}`, status: res.status };
    }
    return {
      ok: true,
      startLine: data.startLine,
      endLine: data.endLine ?? data.startLine,
      quote: data.quote,
      blockPath: data.blockPath,
      blockQuote: data.blockQuote,
      revision: data.revision ?? null,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      status: null,
    };
  }
}

/** Which rendered HTML element currently covers a stored comment's source range. */
export async function resolveHtmlBlockTarget(
  sessionId: string,
  body: HtmlBlockTargetBody,
): Promise<
  | { ok: true; blockPath: HtmlBlockPathStep[]; revision: string | null }
  | { ok: false; error: string }
> {
  try {
    const res = await actionFetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/html-block-target`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    const data = (await res.json().catch(() => ({}))) as {
      blockPath?: HtmlBlockPathStep[];
      revision?: string | null;
      error?: string;
    };
    if (!res.ok || !Array.isArray(data.blockPath)) {
      return { ok: false, error: data.error ?? `HTTP ${res.status}` };
    }
    return { ok: true, blockPath: data.blockPath, revision: data.revision ?? null };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Submit a draft, or put a replied-to thread back at the TAIL of the queue. One route. */
export const queueFileComment = (threadId: string) =>
  fileCommentWrite(`/api/file-comments/${encodeURIComponent(threadId)}/queue`);

export const appendFileCommentMessage = (threadId: string, body: string) =>
  fileCommentWrite(`/api/file-comments/${encodeURIComponent(threadId)}/messages`, {
    body: JSON.stringify({ body }),
  });

export const editFileCommentMessage = (messageId: string, body: string) =>
  fileCommentWrite(`/api/file-comment-messages/${encodeURIComponent(messageId)}`, {
    body: JSON.stringify({ body }),
  });

export const markFileCommentRead = (threadId: string) =>
  fileCommentWrite(`/api/file-comments/${encodeURIComponent(threadId)}/read`);

/**
 * `HumanSettableThreadStatus`, not `FileCommentThreadStatus`: `orphaned` is what a thread
 * becomes when its session goes away, written by session cleanup alone, so phase 2's resolve
 * control cannot even compile a call that asks for it.
 */
export const setFileCommentStatus = (threadId: string, status: HumanSettableThreadStatus) =>
  fileCommentWrite(`/api/file-comments/${encodeURIComponent(threadId)}/status`, {
    body: JSON.stringify({ status }),
  });

/** The whole thread with its messages UNCAPPED - the read path past the snapshot's cap. */
export const fetchFileCommentThread = (threadId: string) =>
  fetchJson<{ thread: FileCommentThread }>(`/api/file-comments/${encodeURIComponent(threadId)}`);

export async function reorderFileComments(
  sessionId: string,
  order: readonly string[],
): Promise<{ ok: true; threads: FileCommentThread[] } | { ok: false; error: string }> {
  try {
    const res = await actionFetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/file-comments/reorder`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ order }),
      },
    );
    const data = (await res.json().catch(() => ({}))) as {
      threads?: FileCommentThread[];
      error?: string;
    };
    if (!res.ok || !data.threads) return { ok: false, error: data.error ?? `HTTP ${res.status}` };
    return { ok: true, threads: data.threads };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Start, resume, or pause a session's walkthrough.
 *
 * `start` covers resume, because the daemon treats them as one transition - `started_at` is
 * kept on a resume rather than rewritten, so a review that pauses and continues stays "comment
 * 4 of 12" instead of restarting its numbering. See `FileCommentReviewControlSchema`.
 */
export async function controlFileCommentReview(
  sessionId: string,
  action: "start" | "pause" | "dismiss",
  reason?: string,
): Promise<{ ok: true; review: FileCommentReview } | { ok: false; error: string }> {
  try {
    const res = await actionFetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/file-comment-review`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(reason === undefined ? { action } : { action, reason }),
      },
    );
    const data = (await res.json().catch(() => ({}))) as {
      review?: FileCommentReview;
      error?: string;
    };
    if (!res.ok || !data.review) return { ok: false, error: data.error ?? `HTTP ${res.status}` };
    return { ok: true, review: data.review };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function deleteFileComment(
  threadId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await actionFetch(`/api/file-comments/${encodeURIComponent(threadId)}`, {
      method: "DELETE",
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, error: data.error ?? `HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

// ---- general telemetry: collection, export destinations, queue operations ----
//
// Its own small family rather than entries on the `api` object above, for one reason worth
// stating: every WRITE here carries an app-issued operation context, and the shared `request`
// helper has no place to put one. Making that explicit at each call site is the point - a
// telemetry control action is exactly the kind of thing whose provenance has to be deliberate.
//
// Nothing here reads a credential, because no such route exists. `TelemetryStatus` reports
// whether one is stored; the value has no read path anywhere in the daemon.

/** The stored intent, plus whether a credential exists and whether the endpoint is usable. */
export const fetchTelemetryConfig = async (): Promise<TelemetryStatus | null> => {
  const status = await fetchJson<TelemetryStatus>("/api/telemetry/config");
  return status === null ? null : rehydrateTelemetryStatus(status);
};

/**
 * The status with every defaulted field restored. The legacy wire shape a daemon with no
 * stored intent sends leaves out the newer destination fields and `organization`.
 */
function rehydrateTelemetryStatus(status: TelemetryStatus): TelemetryStatus {
  return {
    ...status,
    config: TelemetryConfigSchema.parse(status.config),
    organization: status.organization ?? null,
  };
}

/** The full health view: per-profile counts, ages, gap records and the byte budget. */
export const fetchTelemetryHealth = async (): Promise<TelemetryHealth | null> => {
  const health = await fetchJson<TelemetryHealth>("/api/telemetry/health");
  return health === null
    ? null
    : {
        ...health,
        profiles: health.profiles.map((profile) => ({
          ...profile,
          waitingForNetwork: profile.waitingForNetwork ?? false,
          waitingSince: profile.waitingSince ?? null,
          latePointsSent: profile.latePointsSent ?? 0,
        })),
      };
};

/**
 * One JSON write carrying an operation context.
 *
 * Returns the daemon's own sentence on a refusal rather than an HTTP status: every refusal
 * these routes produce is something the operator can act on - an unencrypted remote endpoint,
 * this daemon's own address, a revision that moved - and replacing that with "HTTP 409" would
 * throw away the only part a person can use.
 */
async function telemetryWrite<T>(
  path: string,
  method: "PUT" | "POST",
  body: unknown,
  operation: AppOperation,
): Promise<{ ok: true; data: T } | { ok: false; error: string; conflict: boolean }> {
  try {
    const res = await actionFetch(path, {
      method,
      headers: { "content-type": "application/json", ...operation.headers },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string; conflict?: boolean };
    if (!res.ok) {
      return {
        ok: false,
        error: data.error ?? `HTTP ${res.status}`,
        conflict: data.conflict === true,
      };
    }
    return { ok: true, data: data as T };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      conflict: false,
    };
  }
}

export const setTelemetryConfig = (patch: TelemetryConfigPatch, operation: AppOperation) =>
  telemetryWrite<TelemetryStatus>("/api/telemetry/config", "PUT", patch, operation);

export const runTelemetryOperation = (
  body: TelemetryOperationRequest,
  operation: AppOperation,
) => telemetryWrite<TelemetryOperationResult>("/api/telemetry/operation", "POST", body, operation);

/** Detect the managing organization again and answer the status it leaves behind. */
export const recheckTelemetryOrganization = async (operation: AppOperation) => {
  const res = await telemetryWrite<TelemetryStatus>(
    "/api/telemetry/organization/recheck",
    "POST",
    {},
    operation,
  );
  return res.ok ? { ...res, data: rehydrateTelemetryStatus(res.data) } : res;
};

/** Persist the one-time managed telemetry notice acknowledgement on this Mac. */
export const acknowledgeTelemetryOrganizationNotice = (operation: AppOperation) =>
  telemetryWrite<{ acknowledged: true }>(
    "/api/telemetry/organization/notice",
    "POST",
    {},
    operation,
  );

export const probeTelemetryEndpoint = (
  profile: "user" | "product",
  operation: AppOperation,
) => telemetryWrite<TelemetryProbeResult>("/api/telemetry/probe", "POST", { profile }, operation);

/** Run one projection and delivery cycle now, instead of waiting out the export cadence. */
export const drainTelemetry = (operation: AppOperation) =>
  telemetryWrite<{ consumed: number; batches: number; sent: number; accepted: number }>(
    "/api/telemetry/drain",
    "POST",
    {},
    operation,
  );

/**
 * Submit browser-originated telemetry.
 *
 * Fire and forget by construction: the result is returned for the tests that assert on it, and
 * every caller in the app ignores it. That is the contract the endpoint promises from its side
 * too - a refused record answers 200 with a reason, because the application action that
 * produced it already succeeded and a telemetry refusal must not surface as a failure.
 */
export async function submitBrowserTelemetry(
  records: TelemetryIngressRecord[],
  operation: AppOperation,
): Promise<TelemetryIngressResult | null> {
  try {
    const res = await actionFetch("/api/telemetry/ingress", {
      method: "POST",
      headers: { "content-type": "application/json", ...operation.headers },
      body: JSON.stringify({ records }),
    });
    if (!res.ok) return null;
    return (await res.json()) as TelemetryIngressResult;
  } catch {
    return null;
  }
}
