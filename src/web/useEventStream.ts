import { invalidateSettingsConfig } from "./lib/settings-config-refresh.ts";
import { dispatchCopilotSession } from "./copilot/store.ts";
import type { ReportItem, ReportMute } from "@shared/reports.ts";
import type { SystemNotification } from "@shared/system-notifications.ts";
import type { InboxReplyGroupSummary, InboxSummaryFallbackReason } from "@shared/inbox/automatic-summaries.ts";
import type { ReplyMute, VoiceReplyDeliveryFailure, VoiceReplyItem } from "@shared/voice-replies.ts";
import {
  preserveReplyDraftIfActive,
  reconcilePreservedReplyDrafts,
  restorePreservedReplyDraftIfReturned,
} from "./lib/reportDrafts.ts";
import { clearReplyGroupSummaryCache } from "./lib/inbox-split.ts";
import { withReportUpserted } from "./lib/report-state.ts";
import type { WhatsNewCard } from "@shared/whats-new.ts";
import { FEATURE_FLAGS_DEFAULTS, resolveFeatureFlag, type FeatureFlagsConfig } from "@shared/feature-flags.ts";
import { ACHIEVEMENTS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { receiveAchievementsEvent, syncAchievements } from "./achievements/store.ts";
import { syncTourSignal } from "./achievements/tour-signal.ts";
import type { ShapingConfigView, ShapingSignInView } from "@shared/shaping.ts";
import { receiveVoiceCard, receiveVoiceCountdown, streamClockSample, VoiceCardClock, type DashboardVoiceAnswer, type DashboardVoiceCard, type VoiceCardRetention, type VoiceClockSample } from "./lib/voice-card-clock.ts";
import { voiceCardCanExpire, type VoiceCard } from "@shared/voice-routing.ts";
import type { VoiceState } from "@shared/voice.ts";
import type { SessionTransferPage, SessionTransferSummary } from "@shared/session-transfer.ts";
import { observeBrowserConnection } from "./lib/experience.ts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  FileCommentReview,
  FileCommentThread,
  FleetCost,
  KeepAwakeStatus,
  ReviewItem,
  RestoringSession,
  ServerEvent,
  Session,
  SettingsStatus,
  Task,
} from "@shared/types.ts";
import type { WorkStreamAutoReopenReason, WorkStreamSnapshot } from "@shared/work-stream.ts";
import {
  INITIAL_WORK_STREAM_STREAM_STATE,
  applyWorkStreamRemove,
  applyWorkStreamSnapshot,
  applyWorkStreamUpsert,
  type WorkStreamStreamState,
} from "./lib/work-stream-stream.ts";
import type { LineSummary } from "@shared/line.ts";
import type { StorageHealth } from "@shared/storage-health.ts";
import { EMPTY_PAUSE_STATE, type PauseState } from "@shared/pause.ts";
import { EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE, type WorktreeCleanupAttentionState } from "@shared/worktree-automatic-cleanup.ts";
import type {
  PersonaView,
  SessionAction,
  WorkflowBindingSummary,
  WorkflowCommandView,
  WorkflowRunSummary,
  WorkflowSummary,
} from "@shared/workflow.ts";
import type { EnsembleSummary } from "@shared/ensemble.ts";
import {
  pipelineCommissionFrameMayReplace,
  pipelineRunKey,
  pipelineRunKeyOf,
  type PipelineCommission,
  type PipelineRun,
} from "@shared/pipeline.ts";
import type { MissionSchedule } from "@shared/schedules.ts";
import type { ResidentProfile, ResidentRunSummary } from "@shared/residents.ts";
import { dropSessionView } from "./lib/conversation-view.ts";
import { dropSessionDrafts } from "./lib/drafts.ts";
import { settleReviewDrafts } from "./lib/review-drafts.ts";
import { dropSessionArtifactState } from "./lib/conversationArtifacts.ts";
import { dropInterrupting, reconcileInterrupting } from "./lib/interrupting.ts";
import { dropHistory } from "./lib/transcript-history.ts";
import { dropRunActions } from "./workflows/run-action-store.ts";
import { fetchVoiceCardTime, forgetCachedRepos, noteRepoIndexIdentity } from "./lib/api.ts";
import { noteRepoSetupChanged } from "./lib/repo-setup-signal.ts";
import { applyVoiceIndicatorSelection, refreshUiPreferences, refreshUiSkin } from "./lib/uiConfig.ts";

/** Parse an incoming SSE `data` frame and apply module-level store updates (`review-drafts`, `uiConfig`). */
export function processEventStreamFrame(rawData: string): ServerEvent | null {
  let msg: ServerEvent;
  try {
    msg = JSON.parse(rawData) as ServerEvent;
  } catch {
    return null;
  }
  // A review resolved anywhere takes its parked draft with it; see `settleReviewDrafts`.
  settleReviewDrafts(msg);
  if (msg.type === "snapshot") {
    if (msg.voiceIndicators) {
      applyVoiceIndicatorSelection(
        msg.voiceIndicators,
        msg.voiceIndicatorVersion,
        msg.voiceConfirmation,
        msg.voicePlacements,
      );
    }
  } else if (msg.type === "voice_indicators") {
    applyVoiceIndicatorSelection(
      msg.indicators,
      msg.voiceIndicatorVersion,
      msg.confirmation,
      msg.placements,
      msg.writeId,
    );
  }
  return msg;
}
import { invalidateSessionSettingsAccess } from "./lib/session-settings-access.ts";
import type { SettingsRestoredEvent } from "@shared/settings-backups.ts";
import {
  observeSettingsRestored,
  settingsRestoreMarkerChanged,
} from "./lib/settings-restore-coordinator.ts";
import { NO_SHAPING_SIGN_INS, shapingSignInsAfter } from "./lib/shaping-sign-ins.ts";
import { NO_UI_PLUGIN_SCREENS, type UiPluginScreens, type UiPluginView } from "@shared/ui-plugins.ts";
import { NO_UI_PLUGINS, uiPluginScreensAfter, uiPluginsAfter } from "./lib/ui-plugins.ts";

/**
 * Unknown event types already warned about. A version-skewed daemon emitting an
 * unknown variant emits it repeatedly - often once per sweep - so warning on every
 * message would grow the console without end for as long as the skew lasts. One
 * line per distinct type carries the same diagnostic.
 */
const warnedUnknownEventTypes = new Set<string>();

function hydrateSettingsStatus(status: SettingsStatus): SettingsStatus {
  if (!status.telemetry) return status;
  return {
    ...status,
    telemetry: {
      ...status.telemetry,
      organizationNotice: status.telemetry.organizationNotice ?? null,
      profiles: status.telemetry.profiles.map((profile) => ({
        ...profile,
        waitingForNetwork: profile.waitingForNetwork ?? false,
        waitingSince: profile.waitingSince ?? null,
        latePointsSent: profile.latePointsSent ?? 0,
      })),
    },
  };
}

export interface MissionState {
  sessionTransfers: SessionTransferPage;
  latestSessionTransfer: SessionTransferSummary | null;
  sessions: Session[];
  /** Inert startup rows only; real sessions with the same stable id always suppress them. */
  restoringSessions: RestoringSession[];
  reviews: ReviewItem[];
  /**
   * Agent reports waiting to be read: the snapshot's, kept current by `report_upsert`. A report
   * that is read or replaced leaves (`withReportUpserted`), so this never grows past what the
   * inbox can show. A session's full history is read from `GET /api/sessions/:id/reports`.
   */
  reports: ReportItem[];
  /**
   * Muted report authors: the snapshot's, replaced whole by `report_mutes`. `reports` still holds
   * a muted author's reports; the fold leaves them out, so Unmute brings them straight back.
   */
  reportMutes: ReportMute[];
  /**
   * Filed voice Replies not yet handled (`voice-inbox-replies`): the snapshot's, kept current by
   * `voice_reply_upsert` and `voice_reply_remove`. Empty while the feature is off.
   */
  voiceReplies: VoiceReplyItem[];
  /** Speakers whose Replies are muted: the snapshot's, replaced whole by `reply_mutes`. */
  replyMutes: ReplyMute[];
  /** Content-free Reply storage failure notices (bounded to 32). Never holds reply text. */
  voiceReplyDeliveryFailures: VoiceReplyDeliveryFailure[];
  /** Validated automatic Inbox Reply summaries keyed by opaque groupKey (`focused-inbox` Phase 5). */
  inboxReplySummaries: ReadonlyMap<string, InboxReplyGroupSummary>;
  /** Safe content-free fallback reason codes keyed by opaque groupKey (`focused-inbox` Phase 5). */
  inboxReplySummaryReasons: ReadonlyMap<string, InboxSummaryFallbackReason>;
  /**
   * Open Mission Control system alerts keyed by deterministic notification id while
   * `system-notifications` is on; empty before the first snapshot or while the flag is off.
   */
  systemNotifications: ReadonlyMap<string, SystemNotification>;
  tasks: Task[];
  /** Bounded reconnect window of Work streams while `work-streams` is on; null when off. */
  workStreams: WorkStreamSnapshot | null;
  /** Bumped on reconnect and off-page/membership deltas so paged work-stream queries refresh. */
  workStreamsPagesRevision: number;
  /** Latest one-time live auto-reopen notice (never populated from snapshot). */
  latestWorkStreamAutoReopen: WorkStreamAutoReopenReason | null;
  personas: PersonaView[];
  /** The SessionAction catalog, archived rows included so a node can always name its source. */
  sessionActions: SessionAction[];
  /**
   * The Global Command catalog: what each portable workflow slot runs on this machine.
   *
   * Always exactly four entries, in slot order, configured or not - the daemon projects the
   * built-in slots rather than only the written ones, so a surface never has to decide
   * whether a missing entry means "unconfigured" or "not loaded yet". Snapshot and one
   * upsert event are the ONLY refresh mechanism; nothing here polls the command routes.
   */
  workflowCommands: WorkflowCommandView[];
  workflowSummaries: WorkflowSummary[];
  workflowRunSummaries: WorkflowRunSummary[];
  /** What each conversation is ARMED with, which precedes and outlives its runs. */
  workflowBindingSummaries: WorkflowBindingSummary[];
  /**
   * Compact ensemble projections. Members, artifacts, evaluations and patches are fetched
   * over HTTP when a detail view asks for them, so this collection stays bounded however
   * large a run's roster or evaluation history grows.
   */
  ensembleSummaries: EnsembleSummary[];
  /**
   * The live Recurring Missions catalog. The SOLE catalog source: EventSource reconnect and
   * the snapshot are the only refresh mechanism - this hook never polls the schedule routes.
   * Non-archived schedules only; occurrence history is fetched on demand elsewhere.
   */
  schedules: MissionSchedule[];
  /**
   * Live resident profiles with their current revisions. The SOLE source, on the same terms
   * as `schedules`: the snapshot and the two incremental frames, never a poll. Bounded by
   * `RESIDENT_LIMITS.liveProfiles`.
   */
  residentProfiles: ResidentProfile[];
  /**
   * Live resident runs, each with its pinned revision's settings: what joins a session to the
   * resident it is, for the board marker, pin and Console band. Snapshot plus the two
   * incremental frames, never a poll; bounded by the residents actually running.
   */
  residentRuns: ResidentRunSummary[];
  /**
   * Every pipeline run an external SDLC engine is driving, for the repositories this
   * operator has consented to. The SOLE source of these facts, on the same terms as
   * `schedules`: the snapshot and the two incremental frames are the only refresh
   * mechanism, and nothing here polls a pipelines route.
   *
   * EMPTY on the shipped configuration, where no provider is enabled anywhere - so a
   * dashboard with no conductor installed carries this array and never renders it.
   */
  pipelineRuns: PipelineRun[];
  /** Dormant until Phase 3 activates dispatch, but restart-safe and SSE-only now. */
  pipelineCommissions: PipelineCommission[];
  /**
   * Every line-comment thread the daemon holds for a session it still knows about, each
   * carrying its own messages so a thread renders from ONE frame.
   *
   * The SOLE source of these facts, on the same terms as `schedules` and `pipelineRuns`:
   * the snapshot and the two incremental frames are the only refresh mechanism, and nothing
   * here polls a file-comments route. Bounded by live sessions rather than by history - see
   * the snapshot field's declaration in `types.ts` for the arithmetic.
   *
   * EMPTY on every fleet where nobody has written a comment, which is the shipped state.
   */
  fileCommentThreads: FileCommentThread[];
  /**
   * Each session's walkthrough run state, on the same terms as the threads above.
   *
   * A frame of its own rather than something derived from the threads: "paused" and "never
   * started" are the same set of rows - everything queued, nothing outstanding - and between
   * two comments the outstanding set is briefly empty, so a derived "running" would flicker.
   *
   * Bounded by the same thing the threads are, and more tightly: at most one row per session,
   * removed when that session goes away. EMPTY until somebody sends a comment.
   */
  fileCommentReviews: FileCommentReview[];
  /**
   * Fleet spend and the subscription's rate limits, for the topbar strip. A single
   * value rather than a per-session field because that is the shape of the fact: the
   * rate-limit windows belong to the ACCOUNT, so one copy is the only way for the
   * dashboard to have exactly one answer. Null until the daemon has anything to say -
   * which is the ordinary state for anyone who hasn't switched telemetry on.
   */
  fleetCost: FleetCost | null;
  /**
   * The Line's six stage folds, computed WHOLE on the daemon.
   *
   * The one rule this store carries: nothing here re-derives it. The browser holds sessions,
   * tasks, runs and ensembles, so a client-side fold would compile and look plausible - and
   * would be a second answer to "how is the fleet doing" that drifts the moment either side
   * learns something the other has not, and that is simply blind to the two stages whose
   * inputs never cross the wire (task-source sweep recency, the adoption ledger).
   *
   * Null only before the first snapshot lands. After that it is always a whole strip: a
   * quiet fleet is six real sentences, not an absence.
   */
  lineSummary: LineSummary | null;
  /** Whole flag config from SSE, defaulting off before the first snapshot. */
  featureFlags: FeatureFlagsConfig;
  whatsNew: WhatsNewCard[];
  removeWhatsNewCard: (id: string) => void;
  removeWhatsNewCards: (ids: readonly string[]) => void;
  /** Observe each confirmed config before React can batch successive stream updates. */
  subscribeFeatureFlags: (listener: (config: FeatureFlagsConfig) => void) => () => void;
  /**
   * Task shaping's config view from SSE. Null before the first snapshot and whenever the
   * `task-shaping` flag is off: the daemon sends it only while the flag is on, and clears it
   * with a `null` frame when the flag turns off.
   */
  shaping: ShapingConfigView | null;
  /** Observe each confirmed shaping config, as `subscribeFeatureFlags` does for flags. */
  subscribeShaping: (listener: (config: ShapingConfigView | null) => void) => () => void;
  /**
   * Shaper sign-in's list from SSE. Empty before the first snapshot and whenever `task-shaping`
   * or `shaper-sign-in` is off: the daemon sends it only while both are on, and clears it with an
   * empty frame when either turns off. It never holds an authorization URL: a sign-in's link is
   * only in the reply of the request that started it.
   */
  shapingSignIns: ShapingSignInView[];
  /** The operator's plugins, empty while the `plugins` flag is off. */
  uiPlugins: UiPluginView[];
  /** The plugin screens chosen in place of the built-in ones, none while the flag is off. */
  uiPluginScreens: UiPluginScreens;
  /**
   * The daemon's voice state (contract B of the voice plan). Null before the first snapshot and
   * while the `voice` flag is off at connect time. Mute replies and stream frames share a mode
   * revision. The stream supplies the remaining fields, including roster-only updates (contract C).
   */
  voice: VoiceState | null;
  acknowledgeVoiceMode: (ack: VoiceState) => void;
  voiceWindowId?: string;
  /** The snapshot's monotonic timestamp and the local interval in which it was sampled. */
  daemonClockSample?: VoiceClockSample;
  voiceAnswers: Map<string, DashboardVoiceAnswer>;
  openVoiceQuestion: { sessionId: string; reviewId: string } | null;
  consumeVoiceQuestion: (request: { reviewId: string }) => void;
  voiceCards: Map<string, DashboardVoiceCard>;
  fadingVoiceCards: ReadonlySet<string>;
  setVoiceCardRetention: (id: string, retention: VoiceCardRetention) => void;
  /** Close one settled receipt now. Other cards keep their own expiry timers. */
  dismissVoiceCard: (id: string) => void;
  /**
   * The subsystem status the Settings rail dots and topbar gear read (Inspector live,
   * YOLO armed, failing task sources). The ONE client-side source of these facts - no
   * surface re-polls for them. Null until the first snapshot lands, which is "unknown",
   * NOT "all off": a null renders no gear dot rather than a green all-clear.
   */
  settingsStatus: SettingsStatus | null;
  /**
   * The daemon's Keep Awake observation, or null while it is UNKNOWN - before the first
   * snapshot, and again whenever the stream drops. Null is never "off": while the channel
   * is down the OS child may exit or the daemon may restart and we would not hear it, so
   * the control must disable rather than keep asserting the pre-drop state. The reconnect
   * snapshot restores the truth - which, after a daemon restart, is `off` by design. The
   * ONE client-side source of this fact: no surface polls the keep-awake route for state.
   */
  keepAwakeStatus: KeepAwakeStatus | null;
  /**
   * Pause all and the priority session. Starts empty and is replaced whole by the snapshot and
   * every `pause_state` frame; an older daemon that sends none reads as nothing paused.
   */
  pauseState: PauseState;
  /**
   * Backups and storage problems, or null before the first snapshot and from an older daemon
   * that sends none. Replaced whole by every `storage_health` frame.
   */
  storageHealth: StorageHealth | null;
  /**
   * Worktrees automatic cleanup left for the operator, with any question being investigated and
   * the answers so far. Seeded by the snapshot and replaced whole by every
   * `worktree_cleanup_changed` frame; empty before the first snapshot, from an older daemon,
   * and while `automatic-worktree-cleanup` is off.
   */
  worktreeCleanupAttention: WorktreeCleanupAttentionState;
  /**
   * How many times the per-harness dispatch defaults have changed since this stream opened,
   * plus one per (re)connect. A COUNTER, not the config: `harnesses_config_changed` carries
   * no body, so surfaces that name those defaults - the Harnesses panel and the dispatch
   * modal's "Default - …" labels - watch this number and re-read the route when it moves.
   *
   * Bumped on connect as well as on the event so a change that happened while the stream was
   * down is picked up at once: this config rides no snapshot, so a reconnect is otherwise
   * indistinguishable from nothing having happened.
   */
  harnessesRevision: number;
  /** Content-free invalidation counter for the bounded Settings > Worktrees query. */
  worktreesRevision: number;
  /** Content-free invalidation counter for the backup config Settings > Storage edits. */
  storageConfigRevision: number;
  /**
   * Content-free invalidation counter for repository clone jobs (`GET /api/repos/clones`). Bumped
   * on every `repo_clone_changed` and on every (re)connect: jobs ride no snapshot, so one that
   * moved while the channel was down is otherwise missed.
   */
  repoCloneRevision: number;
  /**
   * Content-free invalidation counter for the attention-inbox dismissals
   * (`GET /api/attention/dismissals`). Bumped on every (re)connect as well as on
   * `attention_dismissals_changed`, because the set rides no snapshot: a row dismissed in
   * another window while this stream was down is otherwise never heard of.
   */
  attentionDismissalsRevision: number;
  /**
   * How many times the local archive library has changed since this stream opened, plus one
   * per (re)connect. A COUNTER, for `harnessesRevision`'s reason and one more: archive
   * history is deliberately absent from the snapshot, so there is nothing for a reconnect to
   * restore and the only honest response to regaining the stream is to re-run whatever
   * bounded query is on screen.
   *
   * Unused until the Archives page exists. It is here now because `ServerEvent` is exhaustive
   * across the daemon and this hook, and a wire contract that only half-lands is a version
   * skew waiting to happen; carrying the number costs nothing and starts no polling.
   */
  archivesRevision: number;
  /** Latest restore committed by another window. Notice only, never an automatic mutation. */
  settingsRestoreNotice: SettingsRestoredEvent | null;
  connected: boolean;
  /** True once the initial `snapshot` has populated state (distinct from the SSE
   * connection opening). Alerting keys off this so opening the dashboard doesn't
   * diff the real snapshot against the empty first render. */
  hasSnapshot: boolean;
  /** Check freshness at async completion, even before React renders a disconnect. */
  hasLiveSnapshot: () => boolean;
}

// A mute reply confirms the mode. The stream owns the roster, shortcut and capabilities.
function withNewerVoiceMode(base: VoiceState | null, candidate: VoiceState | null): VoiceState | null {
  if (!base?.modeVersion || !candidate?.modeVersion || base.modeVersion.source !== candidate.modeVersion.source
    || base.modeVersion.revision >= candidate.modeVersion.revision) return base;
  return { ...base, transcript: undefined, mode: candidate.mode, reasons: candidate.reasons, modeVersion: candidate.modeVersion };
}

/**
 * Subscribe to the daemon's SSE stream and maintain a live view of sessions and
 * reviews. The browser's EventSource auto-reconnects on drop; we surface that
 * as `connected` so the header can show link state. This is the entire
 * auto-refresh mechanism - no polling from the client.
 */
export function useEventStream(): MissionState {
  const [sessionTransfers, setSessionTransfers] = useState<SessionTransferPage>({ transfers: [], overflow: 0 });
  const [latestSessionTransfer, setLatestSessionTransfer] = useState<SessionTransferSummary | null>(null);
  const [sessions, setSessions] = useState<Map<string, Session>>(new Map());
  const [restoringSessions, setRestoringSessions] = useState<Map<string, RestoringSession>>(
    new Map(),
  );
  const [reviews, setReviews] = useState<Map<string, ReviewItem>>(new Map());
  const [reports, setReports] = useState<ReadonlyMap<string, ReportItem>>(new Map());
  const [reportMutes, setReportMutes] = useState<ReportMute[]>([]);
  const [voiceReplies, setVoiceReplies] = useState<ReadonlyMap<string, VoiceReplyItem>>(new Map());
  const [replyMutes, setReplyMutes] = useState<ReplyMute[]>([]);
  const [voiceReplyDeliveryFailures, setVoiceReplyDeliveryFailures] = useState<ReadonlyMap<string, VoiceReplyDeliveryFailure>>(new Map());
  const [inboxReplySummaries, setInboxReplySummaries] = useState<ReadonlyMap<string, InboxReplyGroupSummary>>(new Map());
  const [inboxReplySummaryReasons, setInboxReplySummaryReasons] = useState<ReadonlyMap<string, InboxSummaryFallbackReason>>(new Map());
  const inboxSummaryGenerationRef = useRef(0);
  const [systemNotifications, setSystemNotifications] = useState<ReadonlyMap<string, SystemNotification>>(new Map());
  const [tasks, setTasks] = useState<Map<string, Task>>(new Map());
  const [workStreamState, setWorkStreamState] = useState<WorkStreamStreamState>(
    INITIAL_WORK_STREAM_STREAM_STATE,
  );
  const [personas, setPersonas] = useState<Map<string, PersonaView>>(new Map());
  const [sessionActions, setSessionActions] = useState<Map<string, SessionAction>>(new Map());
  const [workflowCommands, setWorkflowCommands] = useState<Map<string, WorkflowCommandView>>(
    new Map(),
  );
  const [workflowSummaries, setWorkflowSummaries] = useState<Map<string, WorkflowSummary>>(new Map());
  const [workflowRuns, setWorkflowRuns] = useState<Map<string, WorkflowRunSummary>>(new Map());
  const [workflowBindings, setWorkflowBindings] = useState<Map<string, WorkflowBindingSummary>>(new Map());
  const [ensembles, setEnsembles] = useState<Map<string, EnsembleSummary>>(new Map());
  const [schedules, setSchedules] = useState<Map<string, MissionSchedule>>(new Map());
  const [residentProfiles, setResidentProfiles] = useState<Map<string, ResidentProfile>>(new Map());
  const [residentRuns, setResidentRuns] = useState<Map<string, ResidentRunSummary>>(new Map());
  // Keyed `provider repoRoot slug` through `pipelineRunKey` - the engine's own identity for
  // a feature. Never a Mission Control id: nothing mints one, because this whole projection
  // is rebuildable from the engine's files and an id of ours is the one field a rebuild
  // could not reproduce.
  const [pipelineRuns, setPipelineRuns] = useState<Map<string, PipelineRun>>(new Map());
  const [pipelineCommissions, setPipelineCommissions] = useState<Map<string, PipelineCommission>>(
    new Map(),
  );
  const [fileCommentThreads, setFileCommentThreads] = useState<Map<string, FileCommentThread>>(
    new Map(),
  );
  /** Keyed by SESSION id, which is the review's whole identity - there is one per session. */
  const [fileCommentReviews, setFileCommentReviews] = useState<Map<string, FileCommentReview>>(
    new Map(),
  );
  const [fleetCost, setFleetCost] = useState<FleetCost | null>(null);
  const [lineSummary, setLineSummary] = useState<LineSummary | null>(null);
  const [whatsNew, setWhatsNew] = useState<WhatsNewCard[]>([]);
  // A confirmed dismissal outlives any older lists still in flight on the stream.
  const seenWhatsNew = useRef(new Set<string>());
  const removeWhatsNewCard = useCallback((id: string) => {
    if (seenWhatsNew.current.has(id)) return;
    seenWhatsNew.current.add(id);
    setWhatsNew(cards => cards.filter(card => card.id !== id));
  }, []);
  const removeWhatsNewCards = useCallback((ids: readonly string[]) => {
    const added = new Set<string>();
    for (const id of ids) {
      if (!seenWhatsNew.current.has(id)) {
        seenWhatsNew.current.add(id);
        added.add(id);
      }
    }
    if (!added.size) return;
    setWhatsNew(cards => cards.filter(card => !added.has(card.id)));
  }, []);
  const [featureFlags, setFeatureFlags] = useState<FeatureFlagsConfig>(FEATURE_FLAGS_DEFAULTS);
  const featureFlagsListeners = useRef(new Set<(config: FeatureFlagsConfig) => void>());
  const subscribeFeatureFlags = useCallback((listener: (config: FeatureFlagsConfig) => void) => {
    featureFlagsListeners.current.add(listener);
    return () => { featureFlagsListeners.current.delete(listener); };
  }, []);
  const [shaping, setShaping] = useState<ShapingConfigView | null>(null);
  const [shapingSignIns, setShapingSignIns] = useState<ShapingSignInView[]>(NO_SHAPING_SIGN_INS);
  const [uiPlugins, setUiPlugins] = useState<UiPluginView[]>(NO_UI_PLUGINS);
  const [uiPluginScreens, setUiPluginScreens] = useState<UiPluginScreens>(NO_UI_PLUGIN_SCREENS);
  const [voiceWindowId, setVoiceWindowId] = useState<string>();
  const [daemonClockSample, setDaemonClockSample] = useState<VoiceClockSample>();
  const [voiceAnswers, setVoiceAnswers] = useState(new Map<string, DashboardVoiceAnswer>());
  const [openVoiceQuestion, setOpenVoiceQuestion] = useState<{ sessionId: string; reviewId: string } | null>(null);
  const consumeVoiceQuestion = useCallback((request: { reviewId: string }) => {
    setOpenVoiceQuestion(current => current === request ? null : current);
  }, []);
  const [voiceCards, setVoiceCards] = useState(new Map<string, DashboardVoiceCard>());
  const [fadingVoiceCards, setFadingVoiceCards] = useState(new Set<string>());
  const setVoiceCardFading = useCallback((id: string, fading: boolean) => {
    setFadingVoiceCards(current => {
      if (current.has(id) === fading) return current;
      const next = new Set(current);
      if (fading) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const voiceExpiry = useRef(new Map<string, { card: VoiceCard; retention: VoiceCardRetention; timer: number | null; fadeTimer?: number }>()).current;
  const limitVoiceOutcomes = useCallback((cards: Map<string, DashboardVoiceCard>) => {
    if (cards.size <= 50) return cards;
    const completed = [...cards.values()].filter(card => voiceCardCanExpire(card) && voiceExpiry.get(card.id)?.retention !== "in-use");
    if (completed.length <= 50) return cards;
    const next = new Map(cards);
    for (const card of completed.slice(0, completed.length - 50)) next.delete(card.id);
    return next;
  }, [voiceExpiry]);
  const scheduleVoiceExpiry = useCallback((card: VoiceCard, retention: VoiceCardRetention = voiceExpiry.get(card.id)?.retention ?? "reading") => {
    const previous = voiceExpiry.get(card.id);
    window.clearTimeout(previous?.timer ?? undefined);
    window.clearTimeout(previous?.fadeTimer);
    setVoiceCardFading(card.id, false);
    voiceExpiry.delete(card.id);
    if (!voiceCardCanExpire(card)) return;
    const duration = retention === "hidden-feedback" ? 60_000 : 8000;
    const fadeTimer = retention === "reading" ? window.setTimeout(() => setVoiceCardFading(card.id, true), duration - 300) : undefined;
    const timer = retention === "in-use" ? null : window.setTimeout(() => {
      voiceExpiry.delete(card.id);
      setVoiceCardFading(card.id, false);
      setVoiceCards(current => {
        if (current.get(card.id) !== card) return current;
        const next = new Map(current);
        next.delete(card.id);
        return next;
      });
    }, duration);
    voiceExpiry.set(card.id, { card, retention, timer, fadeTimer });
  }, [voiceExpiry, setVoiceCardFading]);
  const setVoiceCardRetention = useCallback((id: string, retention: VoiceCardRetention) => {
    const expiry = voiceExpiry.get(id);
    if (!expiry || expiry.retention === retention) return;
    scheduleVoiceExpiry(expiry.card, retention);
    if (expiry.retention === "in-use") setVoiceCards(limitVoiceOutcomes);
  }, [scheduleVoiceExpiry, voiceExpiry, limitVoiceOutcomes]);
  const dismissVoiceCard = useCallback((id: string) => {
    const expiry = voiceExpiry.get(id);
    // Only a settled receipt leaves early; a countdown or recipient choice stays with the daemon.
    if (!expiry || !voiceCardCanExpire(expiry.card)) return;
    window.clearTimeout(expiry.timer ?? undefined);
    window.clearTimeout(expiry.fadeTimer);
    voiceExpiry.delete(id);
    setVoiceCardFading(id, false);
    setVoiceCards(current => {
      if (!current.has(id)) return current;
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  }, [voiceExpiry, setVoiceCardFading]);
  const [voice, setVoice] = useState<VoiceState | null>(null);
  const acknowledgeVoiceMode = useCallback((ack: VoiceState) => setVoice(current => withNewerVoiceMode(current, ack)), []);
  const shapingListeners = useRef(new Set<(config: ShapingConfigView | null) => void>());
  const subscribeShaping = useCallback((listener: (config: ShapingConfigView | null) => void) => {
    shapingListeners.current.add(listener);
    return () => { shapingListeners.current.delete(listener); };
  }, []);
  const [settingsStatus, setSettingsStatus] = useState<SettingsStatus | null>(null);
  const [keepAwakeStatus, setKeepAwakeStatus] = useState<KeepAwakeStatus | null>(null);
  const [pauseState, setPauseState] = useState<PauseState>(EMPTY_PAUSE_STATE);
  const [storageHealth, setStorageHealth] = useState<StorageHealth | null>(null);
  const cleanupSequence = useRef(0);
  const [worktreeCleanupAttention, setWorktreeCleanupAttention] = useState<WorktreeCleanupAttentionState>(EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE);
  const [harnessesRevision, setHarnessesRevision] = useState(0);
  const [worktreesRevision, setWorktreesRevision] = useState(0);
  const [storageConfigRevision, setStorageConfigRevision] = useState(0);
  const [repoCloneRevision, setRepoCloneRevision] = useState(0);
  const [attentionDismissalsRevision, setAttentionDismissalsRevision] = useState(0);
  const [archivesRevision, setArchivesRevision] = useState(0);
  const [settingsRestoreNotice, setSettingsRestoreNotice] = useState<SettingsRestoredEvent | null>(null);
  const [connected, setConnected] = useState(false);
  const [hasSnapshot, setHasSnapshot] = useState(false);
  const esRef = useRef<EventSource | null>(null);
  const snapshotCurrent = useRef(false);
  const hasLiveSnapshot = useCallback(() =>
    snapshotCurrent.current && esRef.current?.readyState === EventSource.OPEN, []);
  const hasReceivedSnapshotRef = useRef(false);
  const latestSettingsRestoreRequestIdRef = useRef<string | null>(null);

  useEffect(() => {
    let windowId: string | undefined;
    let connectionStartedAt = performance.now();
    const es = new EventSource("/events");
    esRef.current = es;
    let voiceClock = new VoiceCardClock();
    let clockProbe: AbortController | undefined;
    let lastProbeAt = -Infinity;
    function sampleCardClock(frame: { voiceStreamStartedAt?: number; voiceServerTime?: number }, hasCountdown: boolean) {
      const now = performance.now();
      const stamp = frame.voiceServerTime ?? Date.now();
      const sample = voiceClock.observeStream(connectionStartedAt, now, frame.voiceStreamStartedAt ?? stamp, stamp);
      // A long SSE handshake does not tell us which direction was slow. Take an
      // independent timestamped read and refine only the windows still using that estimate.
      if (hasCountdown && sample.uncertain && !clockProbe && now - lastProbeAt > 1000) {
        const epoch = voiceClock.epoch;
        const probe = new AbortController();
        clockProbe = probe;
        lastProbeAt = now;
        void fetchVoiceCardTime(AbortSignal.any([probe.signal, AbortSignal.timeout(5000)])).then(stamp => {
          if (clockProbe !== probe || stamp === null || voiceClock.epoch !== epoch) return;
          const refined = voiceClock.observe(now, performance.now(), stamp, stamp);
          setVoiceAnswers(current => new Map([...current].map(([id, answer]) =>
            [id, answer.provisionalDeadline ? receiveVoiceCountdown(answer, refined, answer) : answer])));
          setVoiceCards(current => {
            const next = new Map(current);
            for (const [id, card] of current) {
              if (card.provisionalDeadline) next.set(id, receiveVoiceCard(card, refined, card));
            }
            return next;
          });
        }).finally(() => { if (clockProbe === probe) clockProbe = undefined; });
      }
      return sample;
    }
    function cancelClockProbe() {
      clockProbe?.abort();
      clockProbe = undefined;
      lastProbeAt = -Infinity;
    }
    function clearVoiceTimers() {
      setOpenVoiceQuestion(null);
      cancelClockProbe();
      voiceClock = new VoiceCardClock();
      for (const { timer, fadeTimer } of voiceExpiry.values()) {
        window.clearTimeout(timer ?? undefined);
        window.clearTimeout(fadeTimer);
      }
      voiceExpiry.clear();
      setFadingVoiceCards(new Set());
    }

    es.onopen = () => {
      if (esRef.current !== es) return;
      observeBrowserConnection(true);
      setConnected(true);
      // A change announced while the channel was down reached nobody, and this config is not
      // part of the reconnect snapshot - so treat regaining the stream as a reason to re-read.
      setHarnessesRevision((n) => n + 1);
      setWorktreesRevision((n) => n + 1);
      setStorageConfigRevision((n) => n + 1);
      setRepoCloneRevision((n) => n + 1);
      setAttentionDismissalsRevision((n) => n + 1);
      // Same rule for the archive library, which rides no snapshot at all: bundles can be
      // reconciled, refused, or pruned while the channel is down, and a mounted Archives page
      // would otherwise go on showing the page it had before the gap.
      setArchivesRevision((n) => n + 1);
      // Copilot's tip rides no snapshot either: a `copilot_tip` sent during the gap is re-read.
      dispatchCopilotSession({ type: "learner-stale" });
    };
    es.onerror = () => {
      if (esRef.current !== es) return;
      snapshotCurrent.current = false;
      cancelClockProbe();
      setOpenVoiceQuestion(null);
      connectionStartedAt = performance.now(); // EventSource will retry after this point.
      observeBrowserConnection(false);
      setConnected(false);
      // A reconnect re-sends a full snapshot; drop the flag so alerting re-baselines
      // off it instead of storming for everything that changed during the gap.
      setHasSnapshot(false);
      // Drop the settings status too: while the channel is down, Inspector/YOLO/task-source
      // health may change and we would not hear it, so the dots must go dark ("unknown")
      // rather than keep asserting the pre-drop state - the reconnect snapshot restores it.
      // This is the status tuple's own contract, not fleet cost's: a stale "armed"/"failing"
      // dot claims a subsystem posture that may no longer hold, where a stale cost figure is
      // just a few-second-old estimate.
      setSettingsStatus(null);
      // And the keep-awake status, under the same contract with a sharper edge: `on` is a
      // claim about a live OS power assertion, and the daemon restarting - the one event
      // most likely to have severed this stream - releases that assertion until the new
      // daemon has reacquired it. Unknown disables the toggle; the reconnect snapshot
      // restores the truth.
      setKeepAwakeStatus(null);
    };

    function replaceWhatsNew(cards: WhatsNewCard[] = []) {
      setWhatsNew(cards.filter(card => !seenWhatsNew.current.has(card.id)));
    }

    es.onmessage = (ev) => {
      // StrictMode closes its first mount before opening the retained stream, but a browser
      // may still deliver frames already buffered on that closed source. Only the currently
      // owned stream may update state, or an older commission frame can overwrite recovery
      // completion that the retained stream already delivered.
      if (esRef.current !== es) return;
      const msg = processEventStreamFrame(ev.data);
      if (!msg) return;
      switch (msg.type) {
        case "session_transfers":
          setSessionTransfers(msg.page);
          if (msg.changed) setLatestSessionTransfer(msg.changed);
          break;
        case "snapshot":
          setDaemonClockSample(streamClockSample(connectionStartedAt, performance.now(), msg.daemonMonotonicTime));
          const reconnecting = windowId !== undefined;
          windowId = msg.windowId;
          setVoiceWindowId(windowId);
          void refreshUiSkin();
          void refreshUiPreferences();
          invalidateSessionSettingsAccess();
          if (reconnecting) invalidateSettingsConfig();
          if (msg.repoIndexIdentity) noteRepoIndexIdentity(msg.repoIndexIdentity);
          setSessionTransfers(msg.sessionTransfers ?? { transfers: [], overflow: 0 });
          setLatestSessionTransfer(null);
          setSessions(new Map(msg.sessions.map((s) => [s.id, s])));
          setRestoringSessions(
            new Map((msg.restoringSessions ?? []).map((session) => [session.id, session])),
          );
          setReviews(new Map(msg.reviews.map((r) => [r.id, r])));
          // Absent from a daemon that predates reports, which is no reports at all.
          setReports(new Map((msg.reports ?? []).map((report) => [report.id, report])));
          setReportMutes(msg.reportMutes ?? []);
          // Absent from a daemon that predates Replies, which is none at all.
          const snapshotReplies = msg.voiceReplies ?? [];
          clearReplyGroupSummaryCache();
          setVoiceReplies(new Map(snapshotReplies.map((reply) => [reply.id, reply])));
          reconcilePreservedReplyDrafts(new Set(snapshotReplies.map((reply) => reply.id)));
          setReplyMutes(msg.replyMutes ?? []);
          setVoiceReplyDeliveryFailures(
            new Map((msg.voiceReplyDeliveryFailures ?? []).map((failure) => [failure.id, failure])),
          );
          if (msg.inboxReplySummaries) {
            inboxSummaryGenerationRef.current = msg.inboxReplySummaries.generation;
            setInboxReplySummaries(
              new Map(msg.inboxReplySummaries.summaries.map((summary) => [summary.groupKey, summary])),
            );
            setInboxReplySummaryReasons(
              new Map(Object.entries(msg.inboxReplySummaries.reasons) as Array<[string, InboxSummaryFallbackReason]>),
            );
          } else {
            inboxSummaryGenerationRef.current = 0;
            setInboxReplySummaries(new Map());
            setInboxReplySummaryReasons(new Map());
          }
          setTasks(new Map(msg.tasks.map((t) => [t.id, t])));
          setSystemNotifications(
            new Map((msg.systemNotifications ?? []).map((notification) => [notification.id, notification])),
          );
          setWorkStreamState((prev) => applyWorkStreamSnapshot(prev, msg.workStreams));
          setPersonas(new Map(msg.personas.map((persona) => [persona.id, persona])));
          setSessionActions(new Map(msg.sessionActions.map((action) => [action.id, action])));
          // Replaced wholesale, like every other collection here. A daemon that migrated or
          // cleared a slot while this tab was disconnected is the authority on reconnect.
          setWorkflowCommands(new Map((msg.workflowCommands ?? []).map((c) => [c.slot, c])));
          setWorkflowSummaries(new Map(msg.workflowSummaries.map((workflow) => [workflow.id, workflow])));
          setWorkflowRuns(new Map(msg.workflowRunSummaries.map((run) => [run.id, run])));
          setWorkflowBindings(new Map(msg.workflowBindingSummaries.map((b) => [b.id, b])));
          setEnsembles(new Map(msg.ensembleSummaries.map((ensemble) => [ensemble.id, ensemble])));
          // Replaced wholesale from the snapshot, like every other collection here: a
          // reconnect after a gap must drop schedules archived while we were away, not merge
          // them back in.
          setSchedules(new Map(msg.schedules.map((schedule) => [schedule.id, schedule])));
          // `?? []` for a daemon that predates residents and sends no such field.
          setResidentProfiles(
            new Map((msg.residentProfiles ?? []).map((profile) => [profile.id, profile])),
          );
          // Replaced, never merged: a run that ended while this tab was away must not linger.
          setResidentRuns(new Map((msg.residentRuns ?? []).map((run) => [run.id, run])));
          // Replaced wholesale for the reason above, with one extra edge this collection
          // has: consent can be withdrawn while a tab is disconnected, and a merge would
          // leave that repository's runs on screen for the rest of the session. The `?? []`
          // is the version-skew guard the keep-awake field carries - an older daemon sends
          // no such field, and `undefined` must read as "none" rather than crash the arm.
          setPipelineRuns(
            new Map((msg.pipelineRuns ?? []).map((run) => [pipelineRunKeyOf(run), run])),
          );
          setPipelineCommissions(
            new Map((msg.pipelineCommissions ?? []).map((commission) => [commission.id, commission])),
          );
          // Replaced wholesale for the same reason, with this collection's own edge: a
          // session removed while a tab was disconnected takes its threads with it, and a
          // merge would leave an orphaned gutter on screen for the rest of the session.
          // The `?? []` is the version-skew guard an older daemon needs.
          setFileCommentThreads(
            new Map((msg.fileCommentThreads ?? []).map((thread) => [thread.id, thread])),
          );
          // Replaced wholesale beside them, for their reason and with the same skew guard: a
          // review whose session went away while this tab was disconnected must not be left
          // saying "running" over a Files toolbar for a session that is gone.
          setFileCommentReviews(
            new Map((msg.fileCommentReviews ?? []).map((review) => [review.sessionId, review])),
          );
          // Carried in the snapshot rather than waited for: the strip would otherwise sit
          // blank until the next export happened to change a figure.
          setFleetCost(msg.fleetCost);
          // And the strip, for the same reason it is in the snapshot at all: it is permanent
          // chrome, so waiting for the next change would open the fleet on six blank stages.
          setLineSummary(msg.lineSummary);
          setFeatureFlags(msg.featureFlags ?? FEATURE_FLAGS_DEFAULTS);
          replaceWhatsNew(msg.whatsNew);
          for (const listener of featureFlagsListeners.current) listener(msg.featureFlags ?? FEATURE_FLAGS_DEFAULTS);
          // The achievements view rides no snapshot, so every connect reads it again.
          syncAchievements(resolveFeatureFlag(ACHIEVEMENTS_FLAG_ID, msg.featureFlags ?? FEATURE_FLAGS_DEFAULTS), { reload: true });
          // A daemon that restarted mid-tour has forgotten this dashboard's tour run.
          syncTourSignal(resolveFeatureFlag(ACHIEVEMENTS_FLAG_ID, msg.featureFlags ?? FEATURE_FLAGS_DEFAULTS), { reconnected: true });
          // Absent while the flag is off, which is the same answer as a cleared frame.
          setShaping(msg.shaping ?? null);
          for (const listener of shapingListeners.current) listener(msg.shaping ?? null);
          // Absent while either flag is off, which is the same answer as a cleared frame.
          setShapingSignIns((prev) => shapingSignInsAfter(prev, msg));
          setUiPlugins((prev) => uiPluginsAfter(prev, msg));
          setUiPluginScreens((prev) => uiPluginScreensAfter(prev, msg));
          if (msg.voice && msg.voice.mode !== "off") {
            // A reconnect also carries receipts missed since this stream's last event ID.
            // Previously seen outcomes keep their local timers and any in-use recovery action.
            const active = msg.voiceCards ?? [];
            const answers = msg.voiceAnswers ?? [];
            const sample = sampleCardClock(msg, answers.length > 0 || active.some(card => card.state === "pending" && card.deadline !== null));
            setVoiceAnswers(current => new Map(answers.map(a => [a.reviewId, receiveVoiceCountdown(a, sample, current.get(a.reviewId))])));
            active.forEach(card => scheduleVoiceExpiry(card));
            setVoiceCards(current => {
              const next = new Map([...current].filter(([, card]) => voiceCardCanExpire(card)));
              for (const card of active) next.set(card.id, receiveVoiceCard(card, sample, current.get(card.id)));
              return next;
            });
          } else {
            setVoiceAnswers(new Map());
            clearVoiceTimers();
            setVoiceCards(new Map());
          }
          setVoice(current => withNewerVoiceMode(msg.voice ?? null, current));
          // Voice indicator/placement selection on snapshot is applied in processEventStreamFrame above.
          // Same reasoning for the settings dots: seed them from the snapshot so they are
          // right on the first render instead of blank until the next config write.
          setSettingsStatus(hydrateSettingsStatus(msg.settingsStatus));
          // Seeded from the snapshot so the live indicator is truthful from the first
          // frame. The `?? null` is a runtime guard the type system cannot see: during
          // development this build can connect to an older daemon whose snapshot has no
          // such field, and `undefined` must read as unknown - never as on.
          setKeepAwakeStatus(msg.keepAwake ?? null);
          // Version-skew guard again: an older daemon's snapshot carries no pause state.
          setPauseState(msg.pause ?? EMPTY_PAUSE_STATE);
          // The `?? null` is the version-skew guard: an older daemon's snapshot has no field.
          setStorageHealth(msg.storageHealth ?? null);
          // Version-skew guard: an older daemon's snapshot carries no cleanup attention.
          cleanupSequence.current = msg.worktreeCleanupSequence ?? 0;
          setWorktreeCleanupAttention(msg.worktreeCleanupAttention ?? EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE);
          // A fresh window loaded current settings before this first snapshot, so the marker
          // is only its baseline. On reconnect, a changed marker means the one-shot event
          // landed during the gap. Reuse the same ownership check as the live event so an
          // ambiguous initiating request still hydrates and reloads instead of showing a
          // peer-window notice.
          const latestSettingsRestore = msg.latestSettingsRestore ?? null;
          if (settingsRestoreMarkerChanged(
            latestSettingsRestore,
            latestSettingsRestoreRequestIdRef.current,
            hasReceivedSnapshotRef.current,
          ) && observeSettingsRestored(latestSettingsRestore) === "external") {
            setSettingsRestoreNotice(latestSettingsRestore);
          }
          latestSettingsRestoreRequestIdRef.current = latestSettingsRestore?.requestId ?? null;
          hasReceivedSnapshotRef.current = true;
          snapshotCurrent.current = true;
          setConnected(true);
          setHasSnapshot(true);
          break;
        case "session_upsert":
          // A real reading retires the optimistic "interrupting" badge the moment it says
          // the agent has stopped, so the transient presentation hands over to the durable
          // one rather than waiting out its own timeout on top of the truth.
          reconcileInterrupting(msg.session);
          setSessions((prev) => new Map(prev).set(msg.session.id, msg.session));
          break;
        case "session_remove":
          // The one signal that positively means a session is gone, rather than not
          // yet re-added: the daemon evicted it after a completed sweep. That makes
          // this the only safe place to collect its half-written compose text, its
          // accumulated conversation history, and the rendering it was being read in -
          // all four are bound to the session the same way and would otherwise be
          // re-hydrated into a reused id.
          dropSessionDrafts(msg.id);
          dropSessionArtifactState(msg.id);
          dropHistory(msg.id);
          dropSessionView(msg.id);
          dropInterrupting(msg.id);
          setSessions((prev) => {
            const next = new Map(prev);
            next.delete(msg.id);
            return next;
          });
          break;
        case "restoring_session_upsert":
          setRestoringSessions((prev) => new Map(prev).set(msg.session.id, msg.session));
          break;
        case "restoring_session_remove":
          setRestoringSessions((prev) => {
            const next = new Map(prev);
            next.delete(msg.id);
            return next;
          });
          break;
        case "review_upsert":
          setReviews((prev) => new Map(prev).set(msg.review.id, msg.review));
          break;
        case "review_remove":
          setReviews((prev) => {
            const next = new Map(prev);
            next.delete(msg.id);
            return next;
          });
          break;
        case "report_upsert":
          setReports((prev) => withReportUpserted(prev, msg.report));
          break;
        case "report_mutes":
          setReportMutes(msg.mutes);
          break;
        case "voice_reply_upsert":
          restorePreservedReplyDraftIfReturned(msg.reply.id);
          setVoiceReplies((prev) => new Map(prev).set(msg.reply.id, msg.reply));
          break;
        case "voice_reply_remove":
          preserveReplyDraftIfActive(msg.id, msg.reason ?? null);
          setVoiceReplies((prev) => {
            if (!prev.has(msg.id)) return prev;
            const next = new Map(prev);
            next.delete(msg.id);
            return next;
          });
          break;
        case "voice_reply_delivery_failure_upsert":
          setVoiceReplyDeliveryFailures((prev) => new Map(prev).set(msg.failure.id, msg.failure));
          break;
        case "voice_reply_delivery_failure_remove":
          setVoiceReplyDeliveryFailures((prev) => {
            if (!prev.has(msg.id)) return prev;
            const next = new Map(prev);
            next.delete(msg.id);
            return next;
          });
          break;
        case "reply_mutes":
          setReplyMutes(msg.mutes);
          break;
        case "inbox_reply_summary_upsert":
          if (msg.summary.generation < inboxSummaryGenerationRef.current) break;
          inboxSummaryGenerationRef.current = msg.summary.generation;
          setInboxReplySummaries((prev) => new Map(prev).set(msg.summary.groupKey, msg.summary));
          setInboxReplySummaryReasons((prev) => {
            if (!prev.has(msg.summary.groupKey)) return prev;
            const next = new Map(prev);
            next.delete(msg.summary.groupKey);
            return next;
          });
          break;
        case "inbox_reply_summary_remove":
          if (msg.generation < inboxSummaryGenerationRef.current) break;
          inboxSummaryGenerationRef.current = msg.generation;
          setInboxReplySummaries((prev) => {
            if (!prev.has(msg.groupKey)) return prev;
            const next = new Map(prev);
            next.delete(msg.groupKey);
            return next;
          });
          setInboxReplySummaryReasons((prev) => {
            if (msg.reason) {
              if (prev.get(msg.groupKey) === msg.reason) return prev;
              return new Map(prev).set(msg.groupKey, msg.reason);
            }
            if (!prev.has(msg.groupKey)) return prev;
            const next = new Map(prev);
            next.delete(msg.groupKey);
            return next;
          });
          break;
        case "inbox_reply_summaries_clear":
          if (msg.generation < inboxSummaryGenerationRef.current) break;
          inboxSummaryGenerationRef.current = msg.generation;
          setInboxReplySummaries(new Map());
          setInboxReplySummaryReasons(new Map());
          break;
        case "system_notification_upsert":
          setSystemNotifications((prev) => new Map(prev).set(msg.notification.id, msg.notification));
          break;
        case "system_notification_remove":
          setSystemNotifications((prev) => {
            if (!prev.has(msg.id)) return prev;
            const next = new Map(prev);
            next.delete(msg.id);
            return next;
          });
          break;
        case "task_upsert":
          setTasks((prev) => new Map(prev).set(msg.task.id, msg.task));
          break;
        case "task_remove":
          setTasks((prev) => {
            const next = new Map(prev);
            next.delete(msg.id);
            return next;
          });
          break;
        case "work_stream_upsert":
          setWorkStreamState((prev) => applyWorkStreamUpsert(prev, msg));
          break;
        case "work_stream_remove":
          setWorkStreamState((prev) => applyWorkStreamRemove(prev, msg));
          break;
        case "persona_upsert":
          setPersonas((prev) => new Map(prev).set(msg.persona.id, msg.persona));
          break;
        case "persona_remove":
          setPersonas((prev) => {
            const next = new Map(prev);
            next.delete(msg.id);
            return next;
          });
          break;
        // Archive arrives here, not at `session_action_remove`: the row stays addressable
        // because drafts and published versions name its id.
        case "session_action_upsert":
          setSessionActions((prev) => new Map(prev).set(msg.action.id, msg.action));
          break;
        case "session_action_remove":
          setSessionActions((prev) => {
            const next = new Map(prev);
            next.delete(msg.id);
            return next;
          });
          break;
        // No remove twin, deliberately: a built-in slot is emptied, never deleted, and an
        // emptied slot is still a card that has to say "Not configured".
        case "workflow_command_upsert":
          setWorkflowCommands((prev) => new Map(prev).set(msg.command.slot, msg.command));
          break;
        case "workflow_upsert":
          setWorkflowSummaries((prev) => new Map(prev).set(msg.workflow.id, msg.workflow));
          break;
        case "workflow_remove":
          setWorkflowSummaries((prev) => {
            const next = new Map(prev);
            next.delete(msg.id);
            return next;
          });
          break;
        case "workflow_run_upsert":
          setWorkflowRuns((prev) => new Map(prev).set(msg.run.id, msg.run));
          break;
        case "workflow_run_remove":
          dropRunActions(msg.id);
          setWorkflowRuns((prev) => {
            const next = new Map(prev);
            next.delete(msg.id);
            return next;
          });
          break;
        case "workflow_binding_upsert":
          setWorkflowBindings((prev) => new Map(prev).set(msg.binding.id, msg.binding));
          break;
        case "workflow_binding_remove":
          setWorkflowBindings((prev) => {
            const next = new Map(prev);
            next.delete(msg.id);
            return next;
          });
          break;
        case "ensemble_upsert":
          setEnsembles((prev) => new Map(prev).set(msg.ensemble.id, msg.ensemble));
          break;
        case "ensemble_remove":
          setEnsembles((prev) => {
            const next = new Map(prev);
            next.delete(msg.id);
            return next;
          });
          break;
        case "schedule_upsert":
          setSchedules((prev) => new Map(prev).set(msg.schedule.id, msg.schedule));
          break;
        case "schedule_remove":
          setSchedules((prev) => {
            const next = new Map(prev);
            next.delete(msg.id);
            return next;
          });
          break;
        case "resident_profile_upsert":
          setResidentProfiles((prev) => new Map(prev).set(msg.profile.id, msg.profile));
          break;
        case "resident_profile_remove":
          setResidentProfiles((prev) => {
            const next = new Map(prev);
            next.delete(msg.id);
            return next;
          });
          break;
        case "resident_run_upsert":
          setResidentRuns((prev) => new Map(prev).set(msg.run.id, msg.run));
          break;
        case "resident_run_remove":
          setResidentRuns((prev) => {
            if (!prev.has(msg.id)) return prev;
            const next = new Map(prev);
            next.delete(msg.id);
            return next;
          });
          break;
        // The whole run, replaced: it is read as one picture of one feature, so a merge
        // could draw a strip whose steps came from two different instants.
        case "pipeline_upsert":
          setPipelineRuns((prev) => new Map(prev).set(pipelineRunKeyOf(msg.run), msg.run));
          break;
        case "pipeline_remove":
          setPipelineRuns((prev) => {
            const next = new Map(prev);
            next.delete(pipelineRunKey(msg.provider, msg.repoRoot, msg.slug));
            return next;
          });
          break;
        case "pipeline_commission_upsert":
          setPipelineCommissions((prev) => {
            const current = prev.get(msg.commission.id);
            if (current && !pipelineCommissionFrameMayReplace(current, msg.commission)) return prev;
            return new Map(prev).set(msg.commission.id, msg.commission);
          });
          break;
        case "pipeline_commission_remove":
          setPipelineCommissions((prev) => {
            const next = new Map(prev);
            next.delete(msg.id);
            return next;
          });
          break;
        // The whole thread, replaced: it is read as one picture of one conversation on one
        // line, so a merge could draw a marker whose state and whose replies came from two
        // different instants.
        case "file_comment_thread_upsert":
          setFileCommentThreads((prev) => new Map(prev).set(msg.thread.id, msg.thread));
          break;
        case "file_comment_thread_remove":
          setFileCommentThreads((prev) => {
            const next = new Map(prev);
            next.delete(msg.id);
            return next;
          });
          break;
        // Whole, like the thread above: state and pause reason are read as one sentence about
        // what the review is doing, and a merge could draw "paused" beside no reason at all.
        case "file_comment_review_upsert":
          setFileCommentReviews((prev) => new Map(prev).set(msg.review.sessionId, msg.review));
          break;
        case "file_comment_review_remove":
          setFileCommentReviews((prev) => {
            const next = new Map(prev);
            next.delete(msg.sessionId);
            return next;
          });
          break;
        case "cost_fleet":
          setFleetCost(msg.fleet);
          break;
        // Replaced whole, never merged per stage: the strip is read as one sentence about
        // the fleet, and a per-stage patch would draw a pipeline that never existed.
        case "line_summary":
          setLineSummary(msg.line);
          break;
        case "whats_new_seen":
          removeWhatsNewCard(msg.id);
          break;
        case "feature_flags":
          replaceWhatsNew(msg.whatsNew);
          setFeatureFlags(msg.config);
          if (msg.systemNotifications) {
            setSystemNotifications(new Map(msg.systemNotifications.map((notification) => [notification.id, notification])));
          }
          for (const listener of featureFlagsListeners.current) listener(msg.config);
          syncAchievements(resolveFeatureFlag(ACHIEVEMENTS_FLAG_ID, msg.config));
          syncTourSignal(resolveFeatureFlag(ACHIEVEMENTS_FLAG_ID, msg.config));
          break;
        case "shaping_config":
          setShaping(msg.config);
          for (const listener of shapingListeners.current) listener(msg.config);
          break;
        case "shaping_sign_ins":
          setShapingSignIns((prev) => shapingSignInsAfter(prev, msg));
          break;
        case "ui_plugins":
          setUiPlugins((prev) => uiPluginsAfter(prev, msg));
          setUiPluginScreens((prev) => uiPluginScreensAfter(prev, msg));
          break;
        case "voice_state":
          setVoice(current => withNewerVoiceMode(msg.state, current));
          if (msg.state.mode === "off") {
            setVoiceAnswers(new Map());
            clearVoiceTimers();
            setVoiceCards(new Map());
          }
          break;
        case "voice_indicators":
          // Applied in processEventStreamFrame above; kept in the exhaustive switch.
          break;
        case "voice_form_fill":
        case "voice_form_submit":
        case "voice_inbox_action":
          if (msg.windowId === windowId) window.dispatchEvent(new CustomEvent("voice-inbox-event", { detail: msg }));
          break;
        case "voice_open_question":
          if (msg.windowId === windowId) setOpenVoiceQuestion(msg);
          break;
        case "voice_dictation":
          if (msg.windowId === windowId) window.dispatchEvent(new CustomEvent("voice-dictation", { detail: msg }));
          break;
        case "voice_form_request":
          if (msg.windowId === windowId) window.dispatchEvent(new CustomEvent("voice-form-request", { detail: msg }));
          break;
        case "voice_dictation_probe":
          if (msg.windowId === windowId) window.dispatchEvent(new CustomEvent("voice-dictation-probe", { detail: msg }));
          break;
        case "voice_confirm_focus":
          if (msg.windowId === windowId) window.dispatchEvent(new CustomEvent("voice-confirm-focus", { detail: msg }));
          break;
        case "voice_focus_session":
          if (msg.windowId === windowId) window.dispatchEvent(new CustomEvent("voice-focus-session", { detail: msg }));
          break;
        case "voice_open_inbox":
          if (msg.windowId === windowId) window.dispatchEvent(new CustomEvent("voice-open-inbox", { detail: msg }));
          break;
        case "copilot_show":
          // Every dashboard window shows it; the console (`src/web/copilot/`) owns what happens.
          window.dispatchEvent(new CustomEvent("copilot-show", { detail: msg }));
          break;
        case "copilot_tip":
          // The console's tip card and the tab's dot read the pending tip from its store.
          dispatchCopilotSession({ type: "tip-event", tip: msg.tip });
          break;
        case "voice_answer": {
          const answer = msg.answer;
          const sample = answer && sampleCardClock(msg, true);
          setVoiceAnswers(prev => {
            const next = new Map(prev);
            if (answer && sample) next.set(msg.reviewId, receiveVoiceCountdown(answer, sample, prev.get(msg.reviewId)));
            else next.delete(msg.reviewId);
            return next;
          });
          break;
        }
        case "voice_card_remove":
          setVoiceCards(prev => {
            const next = new Map(prev);
            next.delete(msg.id);
            return next;
          });
          break;
        case "voice_card": {
          const sample = sampleCardClock(msg, msg.card.state === "pending" && msg.card.deadline !== null);
          scheduleVoiceExpiry(msg.card);
          setVoiceCards((prev) => {
            const next = new Map(prev);
            next.delete(msg.card.id);
            next.set(msg.card.id, receiveVoiceCard(msg.card, sample, prev.get(msg.card.id)));
            return limitVoiceOutcomes(next);
          });
          break;
        }
        // Who can be addressed moved: replace the roster inside the state. A frame that lands
        // while no state is held (voice was off at connect) has nothing to update; the frame
        // that switches voice on carries the roster itself.
        case "voice_roster":
          setVoice((prev) => (prev ? { ...prev, roster: msg.roster } : prev));
          break;
        case "settings_status":
          setSettingsStatus(hydrateSettingsStatus(msg.status));
          break;
        // Replaced whole: the status is one observation of one OS child, and every open
        // window must converge on the same one - this event is how a second dashboard
        // sees a toggle it did not click.
        case "keep_awake_status":
          setKeepAwakeStatus(msg.status);
          break;
        // Replaced whole: two singletons the daemon owns, so every window converges on them.
        case "pause_state":
          setPauseState(msg.state);
          break;
        // Replaced whole: the aggregate is one recompute, and a patch could draw a problem
        // list from one pass beside backup status from another.
        case "storage_health":
          setStorageHealth(msg.health);
          break;
        // Replaced whole: the frame carries the entire bounded state, never a patch.
        case "worktree_cleanup_changed":
          if (msg.sequence !== undefined) {
            if (msg.sequence <= cleanupSequence.current) break;
            cleanupSequence.current = msg.sequence;
          }
          setWorktreeCleanupAttention(current => current.revision !== undefined && msg.state.revision !== undefined &&
            current.revision >= msg.state.revision ? current : msg.state);
          break;
        // Counted, not stored: the event carries no config (see its declaration), so the
        // number is the whole signal - it tells the harness pickers to re-read the route.
        case "harnesses_config_changed":
          setHarnessesRevision((n) => n + 1);
          break;
        case "worktrees_changed":
          setWorktreesRevision((n) => n + 1);
          break;
        case "storage_config_changed":
          setStorageConfigRevision((n) => n + 1);
          break;
        // Not counted: nothing re-reads on it. A repository list answering for any other index
        // is dropped (an open picker re-asks), and the next Dispatch open asks again. The
        // snapshot carries the same identity, so a window that was disconnected for this frame
        // still catches up on reconnect - without dropping a list that is still right.
        case "repo_index_changed":
          noteRepoIndexIdentity(msg.identity);
          break;
        // Counted: the frame names only the job, and the hook holding the list re-reads the route.
        case "repo_clone_changed":
          setRepoCloneRevision((n) => n + 1);
          break;
        // Counted per repository: the frame names only the repository, and a reader of its
        // agent setup view re-reads on the bump (`repo-setup-signal.ts`).
        case "repo_setup_changed":
          noteRepoSetupChanged(msg.repoRoot);
          break;
        // Counted: the frame carries no rows, and the hook holding them re-reads the route.
        case "attention_dismissals_changed":
          setAttentionDismissalsRevision((n) => n + 1);
          break;
        // Counted for the same reason, and one batch of reconciled bundles is one bump: the
        // page's response is to re-run its own bounded, filtered query, and forty frames
        // would not tell it anything one does not.
        case "archive_changed":
          setArchivesRevision((n) => n + 1);
          break;
        case "ui_skin_changed":
          void refreshUiSkin();
          break;
        case "settings_config_changed":
          if (msg.domain === "ui") void refreshUiPreferences();
          invalidateSettingsConfig(msg.domain);
          break;
        case "session_settings_access_changed":
          invalidateSessionSettingsAccess();
          break;
        // Replaced whole, like `storage_health`: the event carries the entire view.
        case "achievements":
          receiveAchievementsEvent(msg.view, msg.batch);
          break;
        case "settings_restored":
          void refreshUiSkin();
          void refreshUiPreferences();
          // A restore can replace the indexed directories along with everything else.
          forgetCachedRepos();
          latestSettingsRestoreRequestIdRef.current = msg.requestId;
          if (observeSettingsRestored(msg) === "external") setSettingsRestoreNotice(msg);
          break;
        default: {
          // Exhaustiveness: this assignment fails to compile the moment `ServerEvent`
          // grows a variant this switch doesn't handle. Without it the new variant
          // would be dropped on the floor here in total silence - the daemon emits,
          // nothing throws, no test fails, and the UI just never reflects it.
          const unhandled: never = msg;
          // Reachable at RUNTIME even while unreachable to the type system: the
          // daemon is a separate process, so a newer one can emit a variant this
          // build has never heard of. Ignoring it is right (there is nothing
          // sensible to do with it), but it should not be invisible.
          const type = (unhandled as { type?: unknown }).type;
          const key = typeof type === "string" ? type : String(type);
          if (!warnedUnknownEventTypes.has(key)) {
            warnedUnknownEventTypes.add(key);
            console.warn("Ignoring unknown server event", unhandled);
          }
        }
      }
    };

    return () => {
      clearVoiceTimers();
      snapshotCurrent.current = false;
      es.close();
      esRef.current = null;
    };
  }, [scheduleVoiceExpiry, voiceExpiry, limitVoiceOutcomes, removeWhatsNewCard]);

  // Every Map above is replaced wholesale only when ITS OWN events change it - `setSessions`
  // on a `session_upsert`, `setTasks` on a task event, and so on. Spreading each one straight
  // into a fresh array on every call of this hook threw that isolation away: the array below
  // is what every downstream prop comparison and dependency array actually sees, and a NEW
  // array on every render is indistinguishable from "everything changed" no matter how well
  // memoized a session card or Tooltip is. With ~130 Tooltip-wrapped controls on a busy
  // Fleet board and an active session emitting SSE events several times a second, that
  // recreated the whole visible tree - board, cards, the Files workspace, the Dispatch
  // modal - on every one of those ticks, not just the session that actually changed.
  // Memoizing on the Map reference restores the isolation: an array's identity now changes
  // only when the Map it is drawn from does.
  const sessionsList = useMemo(() => [...sessions.values()], [sessions]);
  // The real Registry session is authority during the intentional upsert-then-remove handoff.
  // Suppressing by stable id here makes even a React render between those two frames one card.
  const restoringSessionsList = useMemo(
    () => [...restoringSessions.values()].filter((session) => !sessions.has(session.id)),
    [restoringSessions, sessions],
  );
  const reviewsList = useMemo(() => [...reviews.values()], [reviews]);
  const reportsList = useMemo(() => [...reports.values()], [reports]);
  const voiceRepliesList = useMemo(() => [...voiceReplies.values()], [voiceReplies]);
  const voiceReplyDeliveryFailuresList = useMemo(
    () => [...voiceReplyDeliveryFailures.values()],
    [voiceReplyDeliveryFailures],
  );
  const tasksList = useMemo(() => [...tasks.values()], [tasks]);
  const personasList = useMemo(() => [...personas.values()], [personas]);
  const sessionActionsList = useMemo(() => [...sessionActions.values()], [sessionActions]);
  const workflowCommandsList = useMemo(() => [...workflowCommands.values()], [workflowCommands]);
  const workflowSummariesList = useMemo(
    () => [...workflowSummaries.values()],
    [workflowSummaries],
  );
  const workflowRunSummariesList = useMemo(() => [...workflowRuns.values()], [workflowRuns]);
  const workflowBindingSummariesList = useMemo(
    () => [...workflowBindings.values()],
    [workflowBindings],
  );
  const ensembleSummariesList = useMemo(() => [...ensembles.values()], [ensembles]);
  const schedulesList = useMemo(() => [...schedules.values()], [schedules]);
  const residentProfilesList = useMemo(
    () => [...residentProfiles.values()].sort((a, b) => a.name.localeCompare(b.name, "en-US")),
    [residentProfiles],
  );
  // Oldest launch first: the dock lists residents in the order they started.
  const residentRunsList = useMemo(
    () => [...residentRuns.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
    [residentRuns],
  );
  const pipelineRunsList = useMemo(() => [...pipelineRuns.values()], [pipelineRuns]);
  const pipelineCommissionsList = useMemo(
    () => [...pipelineCommissions.values()],
    [pipelineCommissions],
  );
  const fileCommentThreadsList = useMemo(
    () => [...fileCommentThreads.values()],
    [fileCommentThreads],
  );
  const fileCommentReviewsList = useMemo(
    () => [...fileCommentReviews.values()],
    [fileCommentReviews],
  );

  return {
    sessionTransfers,
    latestSessionTransfer,
    sessions: sessionsList,
    restoringSessions: restoringSessionsList,
    reviews: reviewsList,
    reports: reportsList,
    reportMutes,
    voiceReplies: voiceRepliesList,
    replyMutes,
    voiceReplyDeliveryFailures: voiceReplyDeliveryFailuresList,
    inboxReplySummaries,
    inboxReplySummaryReasons,
    systemNotifications,
    tasks: tasksList,
    workStreams: workStreamState.snapshot,
    workStreamsPagesRevision: workStreamState.pagesRevision,
    latestWorkStreamAutoReopen: workStreamState.latestAutoReopen,
    personas: personasList,
    sessionActions: sessionActionsList,
    workflowCommands: workflowCommandsList,
    workflowSummaries: workflowSummariesList,
    workflowRunSummaries: workflowRunSummariesList,
    workflowBindingSummaries: workflowBindingSummariesList,
    ensembleSummaries: ensembleSummariesList,
    schedules: schedulesList,
    residentProfiles: residentProfilesList,
    residentRuns: residentRunsList,
    pipelineRuns: pipelineRunsList,
    pipelineCommissions: pipelineCommissionsList,
    fileCommentThreads: fileCommentThreadsList,
    fileCommentReviews: fileCommentReviewsList,
    fleetCost,
    lineSummary,
    featureFlags,
    whatsNew,
    removeWhatsNewCard,
    removeWhatsNewCards,
    subscribeFeatureFlags,
    shaping,
    subscribeShaping,
    shapingSignIns,
    uiPlugins,
    uiPluginScreens,
    voice,
    acknowledgeVoiceMode,
    voiceCards, voiceAnswers, openVoiceQuestion, consumeVoiceQuestion, voiceWindowId, daemonClockSample,
    fadingVoiceCards,
    setVoiceCardRetention,
    dismissVoiceCard,
    settingsStatus,
    keepAwakeStatus,
    pauseState,
    storageHealth,
    worktreeCleanupAttention,
    harnessesRevision,
    worktreesRevision,
    storageConfigRevision,
    repoCloneRevision,
    attentionDismissalsRevision,
    archivesRevision,
    settingsRestoreNotice,
    connected,
    hasSnapshot,
    hasLiveSnapshot,
  };
}
