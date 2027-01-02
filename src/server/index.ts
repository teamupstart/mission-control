// FIRST, and above every other local import: renames a state dir from an older name
// onto ~/.mission-control. ES modules evaluate imports in source order, so this runs
// before ./config.ts resolves STATE_DIR - move it down and the daemon would open its db
// under a path that is about to be renamed. See migrate-state.ts.
import "./migrate-state.ts";
import "./service-bundle-watch.ts";
// Next, before anything else can log: timestamps every stdout and stderr line, so daemon.log
// can be read against a clock (issue #1843). The migration above writes nothing, and this
// imports nothing that resolves state. See log-timestamps.ts.
import "./daemon-log-timestamps.ts";
// Then, for the migration's reason: it adds the system certificate store to the default TLS
// roots before any later import can open a connection. See system-trust-startup.ts.
import "./system-trust-startup.ts";
import { configureLiveRun, liveRun, parseLiveDuration, watchLiveRun } from "./live-run.ts";
import { DAEMON_LIVE_DURATION_EXIT_CODE, DAEMON_LIVE_DURATION_REFUSED_EXIT_CODE } from "@shared/daemon-protocol.ts";
import { reconcileTerminalEnvironmentHandoffs, stopTerminalEnvironmentHandoffs } from "./terminal/environment-handoff.ts";
import { scanWrittenReplies } from "./voice/direct-answer-records.ts";
import { admitWrittenAnswer } from "./voice/direct-answer-playback.ts";
import { unseenReportsNote } from "@shared/reports.ts";
import { featureEnabled, onFeatureFlagsChanged } from "./feature-flags/index.ts";
import { setTerminalPreviewFlagReader } from "./terminal/previews.ts";
import { BUG_FIX_INSPECTOR_FLAG_ID, COPILOT_FLAG_ID, GEMINI_INTEGRATION_FLAG_ID, INBOX_TITLE_BAR_FLAG_ID, OUTCOME_LEDGER_FLAG_ID, RESIDENT_MODEL_FALLBACK_FLAG_ID, SESSION_SCOPED_SKILLS_FLAG_ID, WORKFLOW_AUTO_SUBMIT_FLAG_ID, WORK_STREAMS_FLAG_ID, WORKTREE_EVIDENCE_CLEANUP_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { WorkStreamManager } from "./work-streams/index.ts";
import { unstartedProjections } from "./workflow-unstarted.ts";
import { COPILOT_PROFILE_ID, CopilotSupervisor } from "./copilot/supervisor.ts";
import { reconcileCrashedCopilotSessions, reconcileReplacedCopilotSessions } from "./copilot/recovery.ts";
import { CopilotMemory } from "./copilot/memory.ts";
import { readCopilotMemorySettings } from "./copilot/settings.ts";
import { copilotDailyWakeAt } from "@shared/copilot.ts";
import { isSystemResident } from "@shared/residents.ts";
import { announceShaperFolder } from "./shaping/discovery.ts";
import { wireShapingConfigEvents } from "./shaping/events.ts";
import { startShaperSignIns } from "./shaping/sign-in/index.ts";
import { wireShapingSignInEvents } from "./shaping/sign-in/events.ts";
import { wireUiPluginEvents } from "./ui-plugins/events.ts";
import { serveDesktopLink, servesDesktopLink } from "./desktop-link/link.ts";
import { voiceStateStore, wireVoiceStateEvents } from "./voice/state.ts";
import { getVoiceConfig } from "./voice/config.ts";
import { InboxAnnouncer } from "./voice/announcements.ts";
import { speakerStore } from "./voice/speakers.ts";
import { announcementClaims } from "./voice/announcement-claims.ts";
import { VoiceNameRegistry, wireVoiceNameEvents } from "./voice/names.ts";
import { allocateCallSign } from "./voice/call-sign-allocation.ts";
import { VOICE_FLAG } from "@shared/voice.ts";
import { onUiSkinChanged, onVoiceIndicatorsChanged, seedInboxCategories, storedSkin, syncWindowBackground } from "./ui-config.ts";
import { DASHBOARD_CONTENT_POLICY } from "@shared/dashboard-policy.ts";
import { renderDashboardDocument } from "./dashboard-document.ts";
import { ResidentLoop } from "./residents/loop.ts";
import { defaultResidentHarnessAvailability, ResidentFallback, residentHarnessesUnavailable } from "./residents/fallback.ts";
import { SessionTransferCoordinator } from "./session-transfers/coordinator.ts";
import { maintainScoutSessionCredentials } from "./scouts/session-credentials.ts";
import { getRequestListener, serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Server } from "node:http";
import { sizeSettledPrs } from "./cost-summary/pr-lines.ts";
import { startCostSummaries } from "./cost-summary/service.ts";
import { closeHttpServer, HTTP_CLOSE_GRACE_MS } from "./http-shutdown.ts";
import { abortAllRepoClones } from "./repo-clone/jobs.ts";
import type { Context } from "hono";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { CHECK_WORKTREES_DIR, DB_PATH, HOST, LOOP_STALL_REPORTS_DIR, PORT, residentLaunchWaitMs, STATE_DIR, WORKTREES_DIR } from "./config.ts";
import { measureLeftoverBytes, WorktreeLeftovers } from "./worktrees/leftovers.ts";
import { startLoopWatchdog, type LoopWatchdog } from "./loop-watchdog.ts";
import { resolveLoopWatchdogConfig, resolveLoopWatchdogTuning } from "./loop-watchdog-policy.ts";
import { closeDb, databaseCreatedOnOpen, databaseMigratedOnOpen, getAppConfig, getTask as getDurableTask, loadFinishedTasksWithCallSign, managedCheckoutPathsAmong, taskNameRetirement, openDb, refuseInterruptedWorkflowUnstartedSubmits, setAppConfig, walCheckpointMode } from "./db.ts";
import { inspectWorktreeOccupancy } from "./worktrees/occupancy.ts";
import { PauseManager } from "./pause/manager.ts";
import { processFreezer } from "./pause/freezer.ts";
import { StoredPauseStateSchema } from "@shared/protocol.ts";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { confirmPreviousDaemonRuntimeClosures, retireEndedSystemResidentEpisodes, runtimeDeparted } from "./managed-episodes.ts";
import { RecoveryDiffWorker } from "./recovery/worker.ts";
import { ManagedReturnCoordinator } from "./recovery/return.ts";
import { acquireStateOwnership } from "./state-ownership.ts";
import { ensureToken } from "./auth.ts";
import { noteKeyFor, Registry, FLEET_COST_IDLE_INTERVAL_MS } from "./registry.ts";
import { startAgyQuota } from "./harness/gemini/quota.ts";
import { observeInjections, onAutomatedDelivery, onPersonDelivery } from "./injections.ts";
import { journalScoutPrompt } from "./scouts/prompt-journal.ts";
import { allLlmRunners, killLiveLlmRuns, llmRunner } from "./llm/index.ts";
import { retainedTurnOperation } from "./telemetry/experience.ts";
import {
  claudeTransportChoice,
  codexTransportChoice,
  geminiTransportChoice,
  getLlmConfig,
  liveLlmRunnerAvailable,
  llmJobModel,
  llmJobRunner,
  llmRunnerChoice,
} from "./llm/config.ts";
import { configureClaudeRunnerTransport } from "./llm/claude.ts";
import { configureCodexRunnerTransport } from "./llm/codex.ts";
import { configureGeminiRunnerTransport } from "./llm/gemini.ts";
import { WORKFLOW_PERSONA_MODEL_ENV } from "@shared/workflow.ts";
import { desktopVoiceEndpointPath, envVar } from "@shared/harness-runtime.mjs";
import { DESKTOP_VOICE_DAEMON_STOPPING, removeDesktopVoiceEndpoint, serveDesktopVoice } from "./voice/desktop-endpoint.ts";
import { reconcileDisposableAgentStateHomes } from "./agent-subprocess-env.ts";
import { recheckManagedResumes } from "./harness/resume.ts";
import { resolveEvaluatorExecution } from "./ensembles/reviews/execution.ts";
import { ReviewManager } from "./reviews.ts";
import { RESIDENT_LAUNCH_TASK_CREATE, TaskManager } from "./tasks.ts";
import { SystemNotificationService } from "./system-notifications/index.ts";
import { isDisposableStateDir, startSystemNotificationFixture } from "./system-notifications/test-fixture.ts";
import { QueueManager } from "./queue.ts";
import { getForemanConfig } from "./foreman/config.ts";
import { startPoller } from "./discovery/poller.ts";
import { createDaemonRetentionObserver, retentionNudgesEnabled, subscribeNativeLeaseReturns } from "./task-worktree-retention.ts";
import { missingCaptureSource, createDaemonWorktreeSweep, subscribeCleanupAttention, WORKTREE_HOLDING_DIR } from "./worktrees/automatic-cleanup-daemon.ts";
import { OrdinaryCleanup } from "./worktrees/ordinary-cleanup.ts";
import { recoverCleanupReceipts, unresolvedCleanup } from "./worktrees/cleanup-receipts.ts";
import { createDaemonWorktreeInboxCleanup } from "./worktrees/inbox-cleanup.ts";
import { createDaemonWorktreeCleanupQa } from "./worktrees/inbox-cleanup-qa.ts";
import { SdkSupervisor, startSdkLoopbackTokenMaintenance } from "./sdk/supervisor.ts";
import { startDiscoveryAfterSdkRestore } from "./sdk/startup.ts";
import { PendingTurnManager } from "./pending-turns.ts";
import { bindIntentNoticeOutbox } from "./intent/notice.ts";
import { AfterWorkSkills, wireAfterWorkSkills } from "./shaping/after-work.ts";
import { runtimePromptInjector } from "./sdk/deliver.ts";
import { startAgentsShadow } from "./discovery/agents-shadow.ts";
import { CheckLeaseManager, CheckLeaseStore } from "./workflows/check-lease.ts";
import { CheckRuntime } from "./workflows/check-runtime.ts";
import { WorkflowCommandArtifactService } from "./workflows/command-artifacts.ts";
import { subscribeRepoSetupTaskEvents } from "./repo-setup/task-events.ts";
import { startPrPoller } from "./pr.ts";
import { reobserveInspectorPr, startInspector } from "./inspector/worker.ts";
import { refreshRuntimeMeta, startRuntimeMetaPoller } from "./runtime-meta.ts";
import { startRetroWorthinessPoller } from "./retro-worthiness.ts";
import { setLiveRetroCorrections } from "./outcome-ledger/evidence.ts";
import { pruneSessionRetroCorrections } from "./outcome-ledger/store.ts";
import { startLessonPublication } from "./outcome-ledger/publish.ts";
import { startUsagePoller } from "./usage.ts";
import { setLlmSpendSink } from "./llm/spend.ts";
import { jobSpend } from "./llm/jobs.ts";
import { recordSpendReport } from "./spend-ledger.ts";
import { startGoalRefiner } from "./goal/refiner.ts";
import { refinerIntentHooks } from "./intent/proposals.ts";
import { startIntentSummaries } from "./intent/summary.ts";
import { startAwayWatcher } from "./away/watcher.ts";
import { startAchievementTracker } from "./achievements/tracker.ts";
import { achievementAwayAlerts } from "./achievements/digest.ts";
import { createUnpushedObserver } from "./away/unpushed-observer.ts";
import { startHeadlessPruner } from "./goal/prune.ts";
import { buildApp } from "./routes.ts";
import { reportMissionMcpDrift } from "./mission-mcp.ts";
import { ArchiveManager } from "./archives/manager.ts";
import { RegistryArchiveTaskGateway } from "./archives/task-gateway.ts";
import { KeepAwakeManager } from "./keep-awake.ts";
import { keepAwakePreferenceStore } from "./keep-awake-preference.ts";
import { getCostConfig, reconcileCostTelemetry, warnIfSessionAttributionDisabled } from "./cost.ts";
import { refreshManagedMetricsPolicy } from "./environment/claude-managed.ts";
import { reconcilePiExtension } from "./extensions/config.ts";
import { globalSkillRetirementWaitsOnSessions, reconcileSkills } from "./skills/config.ts";
import { setGlobalSkillCleanupNoticeSink } from "./skills/cleanup-notice.ts";
import { setPreviewHarnessGate } from "./skills/reconcile.ts";
import { configureFactoryPreview } from "./harness/factory.ts";
import { pendingPlanWriteWarnings } from "./plans/store.ts";
import { startSkillsReloader } from "./skills/reload.ts";
import {
  releaseSessionBundles,
  setSessionBundleLiveness,
  setSessionBundleSessions,
  sweepSessionBundles,
} from "./skills/session-bundle.ts";
import { startTaskSourceSweeper } from "./task-sources/sweeper.ts";
import {
  makeWritebackEnqueuer,
  startWritebackWorker,
} from "./task-sources/writeback.ts";
import { restorePipelineProjection, startPipelineWatcher } from "./pipelines/index.ts";
import { publishSettingsStatus } from "./settings-status.ts";
import { ScheduleManager } from "./schedules/manager.ts";
import { ResidentManager } from "./residents/manager.ts";
import { ResidentRecovery } from "./residents/recovery.ts";
import { transferForSource } from "./session-transfers/store.ts";
import { BUILTIN_RESIDENTS } from "./residents/builtin-residents.ts";
import { getAvailableResidentProfile, listLiveResidentProfiles, reconcileBuiltinResidentProfiles } from "./residents/store.ts";
import { ResidentMcpCatalogCache, readGlobalMcp } from "./residents/mcp-catalog.ts";
import { startScheduleManager } from "./schedules/loop.ts";
import { sweepUploads } from "./uploads.ts";
import { PersonaManager } from "./workflows/personas.ts";
import { SessionActionManager } from "./workflows/session-actions.ts";
import { WorkflowCommandManager } from "./workflows/commands.ts";
import { WorkflowManager } from "./workflows/manager.ts";
import { LocalPlanPublication } from "./plans/publication.ts";
import { createWorkflowLibraryStore, V1WorkflowEngineAdapter, WorkflowEngineRouter } from "./workflow-engines/index.ts";
import { WorkflowsV2 } from "./workflows-v2/port.ts";
import { connectCatalogEffects } from "./workflows/catalog-effects.ts";
import { EnsembleManager } from "./ensembles/manager.ts";
import { TaskManagerGateway } from "./ensembles/member-launch.ts";
import { createFinalizeDeps, resolveEnsembleWorkflowVersion } from "./ensembles/finalize-deps.ts";
import { createReviewScheduler } from "./llm/review-scheduler.ts";
import { createCheckScheduler } from "./workflows/checks.ts";
import { getWorkflowPolicy } from "./workflows/config.ts";
import { WorktreeManager, type NativePoolStatus } from "./worktrees/manager.ts";
import {
  LegacyTreehouseService,
  warnRetiredTreehouseCadence,
} from "./worktrees/legacy-treehouse.ts";
import { WorktreeOperationsService } from "./worktrees/operations.ts";
import { nativeWorktreeOwnerReferenced } from "./worktrees/owners.ts";
import { codexProviderModelIds, configureDaemonModelCatalogs, ensureProviderModelCatalog } from "./harness/model-catalog-service.ts";
import type { LlmRunnerId } from "@shared/llm.ts";
import { ReportManager } from "./reports.ts";
import { ReplyManager } from "./voice-replies.ts";
import { InboxSummaryScheduler } from "./inbox-summary-scheduler.ts";
import { FileCommentManager } from "./file-comments.ts";
import { adoptQueuedOnFirstSweep, createFileCommentWalkthrough } from "./file-comment-walkthrough-port.ts";
import {
  PRODUCT_ISSUE_ATTACHMENTS_ENABLED,
  ProductIssueService,
} from "./product-issues.ts";
import { SettingsBackupService } from "./settings-backups/service.ts";
import { startSettingsBackupLoop } from "./settings-backups/loop.ts";
import { DatabaseBackupService } from "./database-backups/service.ts";
import { startDatabaseBackupLoop } from "./database-backups/loop.ts";
import {
  reconcileDatabaseBackupNotifications,
  wireDatabaseBackupNotifications,
} from "./database-backups/notifications.ts";
import { storagePacing } from "./storage-pacing.ts";
import { StorageHealthService } from "./storage-health.ts";
import { RemovedWorktreesStatus } from "./worktrees/removed-worktrees-status.ts";
import { getStorageAlertState, getStorageLimitsConfig, setStorageAlertState } from "./storage-limits.ts";
import { StorageLedgerStore } from "./storage-ledger-store.ts";
import { storageWarnAtBytes } from "@shared/storage-limits.ts";
import { StorageUsageMonitor } from "./storage-usage.ts";
import { STORAGE_BASE_RECONCILE_MS } from "@shared/storage-health.ts";
import { idleCacheSelection } from "./storage-pools.ts";
import { initializeExecutableEnvironment } from "./executables/locator.ts";
import { holdIdleConnections } from "./http-keep-alive.ts";
import {
  attachSessionTelemetry,
  describeOrganizationOutcome,
  noteDaemonShuttingDown,
  observeDaemonStart,
  observeLoopStall,
  observeStorageReconcile,
  observeSessionOperation,
  recheckOrganization,
  registerBuiltinTelemetry,
  attachPrObservationTelemetry,
  startTelemetry,
  type TelemetryService,
} from "./telemetry/index.ts";
import { configureOrganizationLaunchMode } from "./environment/organization.ts";

// Every launch mode owns the same executable snapshot before any subsystem can detect or
// start a child. An adopted daemon ran this in its own process when it originally launched.
await initializeExecutableEnvironment();
// Before SQLite is opened or migrations can run. The ownership file lives beside the
// database, so API ports are irrelevant and two independent state homes remain independent.
// Its native handle holds an OS lock for this process lifetime; crashes release that lock in
// the kernel while leaving the metadata available to explain who owned the previous run.
const stateOwnership = acquireStateOwnership();
const database = openDb();
function refuseLiveDuration(error: unknown): never {
  if (!process.parentPort) throw error;
  console.error(error instanceof Error ? error.message : error);
  closeDb();
  stateOwnership.release();
  process.exit(DAEMON_LIVE_DURATION_REFUSED_EXIT_CODE);
}

function liveDurationAtStartup(): number | undefined {
  try {
    return parseLiveDuration(process.env.MISSION_LIVE_DURATION);
  } catch (error) {
    refuseLiveDuration(error);
  }
}
configureLiveRun(liveDurationAtStartup());

// A failure is logged where it happens, and the writer falls back to inline checkpoints.
void walCheckpointMode().then(mode => { if (mode === "worker") console.log("[sqlite] checkpoint worker ready"); });
confirmPreviousDaemonRuntimeClosures(undefined, stateOwnership);
// The desktop window's launch colour follows the stored skin, whoever stored it.
syncWindowBackground();
for (const problem of pendingPlanWriteWarnings()) console.warn("Plan write recovery:", problem);
// An unstarted-workflow start the previous daemon won but never settled shows its row again.
const interruptedUnstartedSubmits = refuseInterruptedWorkflowUnstartedSubmits(Date.now());
if (interruptedUnstartedSubmits > 0) {
  console.warn(`[workflow-unstarted] settled ${interruptedUnstartedSubmits} interrupted start(s) as refused`);
}
// Only the daemon can read app_config. The Foreman imports the same runner in a separate
// process and receives this resolved transport over HTTP. Resolve on every run so an API
// config edit reaches the next call in both processes.
configureClaudeRunnerTransport(claudeTransportChoice);
configureCodexRunnerTransport(codexTransportChoice);
configureGeminiRunnerTransport(geminiTransportChoice);
ensureToken();
// Register the telemetry catalog projection and the daemon's own sources, before anything in
// this process can capture or project. Registration only - no timers, no network, no capture:
// collection is off by default and an installation that never opts in does nothing here beyond
// populating two in-memory maps. The recurring cycle starts after the port is won, below,
// because export is background work and backend availability is not a launch condition.
registerBuiltinTelemetry();
// Reclaim expired image drops now, while we know no send is mid-flight. An upload
// outlives its send on purpose (the agent reads the path on its own schedule), so
// a clock is the only thing that can retire one.
sweepUploads();
// Heal any drift between the enabled skills and `~/.claude/skills` while nothing is
// mid-flight: a link deleted by hand, an app bundle that moved on disk, a DB restored
// onto a fresh machine. Idempotent, so the healthy case writes nothing and reloads
// nobody. Best-effort - it touches the operator's home directory, and a daemon that
// refused to start because of it would be worse than one running without a skill.
// The reconciler leaves a preview harness's skills directory alone until it is told the flag.
setPreviewHarnessGate(() => featureEnabled(GEMINI_INTEGRATION_FLAG_ID));
configureFactoryPreview(featureEnabled);
setTerminalPreviewFlagReader(featureEnabled);
// Terminal sessions outlive a restart, and none is known until discovery's first pass: until
// then the global skill cleanup removes no folder's links (see `setSessionBundleSessions` below).
setSessionBundleSessions(null);
try {
  reconcileSkills();
} catch (err) {
  console.error("[skills] could not reconcile ~/.claude/skills:", err);
}
try {
  const result = await reconcilePiExtension();
  if (result.changed) console.log("[extensions]", { linked: result.linked, unlinked: result.unlinked });
  for (const problem of result.problems) console.error("[extensions]", problem);
} catch (err) {
  console.error("[extensions] could not reconcile:", err);
}
try {
  reconcileCostTelemetry();
} catch (err) {
  console.error("[cost] could not reconcile Claude telemetry settings:", err);
}
// Say it out loud at boot rather than letting someone find an empty ledger later: with
// OTEL_METRICS_INCLUDE_SESSION_ID false, Claude Code exports cost metrics that carry no
// session id at all, and the ingest can only drop them. The feature would look installed
// and record nothing.
warnIfSessionAttributionDisabled();
// Read the managed Claude Code policy now, in the background, so Settings > Cost can name a
// policy that redirects metrics from its first poll rather than from its second. Only when Cost
// is on: that is the only time the panel names it, and an installation that never switched Cost
// on has no reason to read its organization's policy.
if (getCostConfig().enabled) void refreshManagedMetricsPolicy();
warnRetiredTreehouseCadence();
reconcileDisposableAgentStateHomes();
reconcileTerminalEnvironmentHandoffs(STATE_DIR);
const reconcileManagedResumeResources = () => {
  try { recheckManagedResumes(); } catch (error) {
    console.error("[managed-resume] resource journal requires inspection:", error instanceof Error ? error.message : "unreadable journal");
  }
};
reconcileManagedResumeResources();
setInterval(reconcileManagedResumeResources, 30_000).unref();
// Install this build's built-in residents before the Registry reads the profile catalog, so the
// first snapshot already carries them and an upgrade's new revision. A failure costs the
// built-ins, never startup: operator profiles are untouched by it.
const installBuiltinResidents = () => {
  try {
    reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, Date.now());
    return true;
  } catch (error) {
    console.error("[residents] could not install the built-in resident profiles:", error);
    return false;
  }
};
let builtinResidentsInstalled = installBuiltinResidents();
const registry = new Registry();
// The outcome ledger reads the live transcript-correction flag at completion, from either
// writer of `done`, and keeps its durable correction rows for 180 days.
setLiveRetroCorrections((sessionId) => registry.hasRetroCorrections(sessionId));
if (featureEnabled(OUTCOME_LEDGER_FLAG_ID)) {
  try {
    pruneSessionRetroCorrections(Date.now());
  } catch (error) {
    console.error("[outcome-ledger] could not prune retro corrections:", error);
  }
}
// Lessons reach `published` when the pull request carrying them merges: on each merge stamp, and
// in a sweep now and every ten minutes, which also publishes merges recorded while the daemon was
// down. Each evaluation checks the flag itself.
const stopLessonPublication = startLessonPublication();
// One bridge for every writer, including settings restore and daemon listeners.
let inspectorAvailable = featureEnabled(BUG_FIX_INSPECTOR_FLAG_ID);
let copilotAvailable = featureEnabled(COPILOT_FLAG_ID);
let geminiAvailable = featureEnabled(GEMINI_INTEGRATION_FLAG_ID);
let sessionScopedSkills = featureEnabled(SESSION_SCOPED_SKILLS_FLAG_ID);
let workStreamsAvailable = featureEnabled(WORK_STREAMS_FLAG_ID);
let workStreams: WorkStreamManager | null = null;
// The Inbox's Reports category takes the old reports-in-inbox switch's value the first time the
// `inbox-title-bar` flag is on, here or on the change below, so every window reads one answer.
const seedInbox = () => {
  try {
    if (seedInboxCategories(featureEnabled(INBOX_TITLE_BAR_FLAG_ID))) registry.emitSettingsConfigChanged("ui");
  } catch (error) {
    console.error("[ui-config] could not seed the Inbox categories:", error);
  }
};
const stopFeatureFlags = onFeatureFlagsChanged((config) => {
  registry.emitFeatureFlags(config);
  seedInbox();
  // Retry a failed installation on the next notification. Once installed, flags
  // only change catalog visibility, never the shipped settings.
  const recovered = !builtinResidentsInstalled && installBuiltinResidents();
  if (recovered) builtinResidentsInstalled = true;
  const available = featureEnabled(BUG_FIX_INSPECTOR_FLAG_ID);
  const copilot = featureEnabled(COPILOT_FLAG_ID);
  if (recovered || available !== inspectorAvailable || copilot !== copilotAvailable) {
    inspectorAvailable = available;
    copilotAvailable = copilot;
    registry.replaceResidentProfiles(listLiveResidentProfiles());
  }
  // A preview harness's skills directory joins the reconcile when its flag turns on and
  // has our links taken back when it turns off. The session-scoped-skills preview moves which
  // global folders get our links at all: on, a harness with per-session delivery has them
  // removed (unless the global switch is on); off, they are written back.
  const gemini = featureEnabled(GEMINI_INTEGRATION_FLAG_ID);
  const scoped = featureEnabled(SESSION_SCOPED_SKILLS_FLAG_ID);
  if (gemini !== geminiAvailable || scoped !== sessionScopedSkills) {
    geminiAvailable = gemini;
    sessionScopedSkills = scoped;
    try {
      reconcileSkills();
    } catch (err) {
      console.error("[skills] could not reconcile after a skills preview flag changed:", err);
    }
  }
  const workStreamsNow = featureEnabled(WORK_STREAMS_FLAG_ID);
  if (workStreamsNow !== workStreamsAvailable) {
    workStreamsAvailable = workStreamsNow;
    try {
      workStreams?.handleFeatureFlagChanged();
      registry.resyncAllSessionTasks();
    } catch (err) {
      console.error("[work-streams] could not reconcile after feature flag changed:", err);
    }
  }
});
// Mission Control's own deliveries, stored on a waiting session's wait as they are claimed, so
// the turn one starts is never taken for the session's wake, even across a restart.
const stopAutomatedDeliveries = onAutomatedDelivery((delivery) =>
  registry.noteAutomatedDelivery(delivery.sessionId, delivery.at, delivery.key, delivery.released));
// And a person's own words, so an automated delivery of the same words cannot pass off the
// person's turn as Mission Control's nudge.
const stopPersonDeliveries = onPersonDelivery((delivery) => registry.notePersonDelivery(delivery));
// Task shaping's config reaches open windows the same way, behind its flag.
const stopShapingConfig = wireShapingConfigEvents((config) => registry.emitShapingConfig(config));
// And shaper sign-in's list, behind both its flags. It never carries a token or a link.
const stopShapingSignIns = wireShapingSignInEvents((signIns) => registry.emitShapingSignIns(signIns));
// The operator's plugins, behind their flag. Starting checks every approved copy against its files.
const stopUiPlugins = wireUiPluginEvents((plugins, screens) => registry.emitUiPlugins(plugins, screens));
// Who can be addressed by voice, read from the Registry's own catalogs and frames. Wired before
// the voice state, which reads its roster from it on its first publish.
const voiceNames = new VoiceNameRegistry(registry, {
  now: () => Date.now(),
  enabled: () => featureEnabled(VOICE_FLAG),
  taskStored: (id) => getDurableTask(id) !== undefined,
  retirement: taskNameRetirement,
  finishedNamedTasks: (since) => loadFinishedTasksWithCallSign(since),
});
const stopVoiceNames = wireVoiceNameEvents(voiceNames, (roster) => registry.emitVoiceRoster(roster));
// The voice state reaches open windows and the shell the same way, behind its flag.
const stopVoiceState = wireVoiceStateEvents((state) => registry.emitVoiceState(state));
const stopUiSkin = onUiSkinChanged(() => registry.emitUiSkinChanged());
const stopVoiceIndicators = onVoiceIndicatorsChanged((indicators, writeId) => registry.emitVoiceIndicators(indicators, writeId));
// The shapers folder is read at start, and again at every shaping run: never watched.
if (featureEnabled("task-shaping")) void announceShaperFolder();
// Full recovery points are separate from logical Settings snapshots. They capture the whole
// SQLite database through SQLite itself and are never restored by the running daemon.
const databaseBackups = new DatabaseBackupService(database);
// The storage aggregate behind Settings > Storage. It recomputes after every capture and prune,
// and the backup loop's startup prune seeds it.
// The state directory's measured size and its volume's free space. `storageHealth` is assigned
// on the next line, before any measurement or volume check can finish and call back.
const pacing = storagePacing(process.env.MISSION_STORAGE_PACE_DIVISOR);
const storageUsage: StorageUsageMonitor = new StorageUsageMonitor({
  reconciled: observeStorageReconcile,
  pacing,
  store: new StorageLedgerStore(database, stateOwnership.generations),
  newStateDatabase: databaseCreatedOnOpen(),
  ledgerEnabled: featureEnabled("storage-ledger"),
  leasedUnitPaths: () => {
    const inventory = registry.worktreeSessionInventory();
    return [...worktrees.store.slots().filter(slot => slot.state === "leased" || slot.state === "provisioning").map(slot => slot.path),
      ...checkLeases.pinnedPaths(), ...inventory.hiddenCwds,
      ...inventory.sessions.flatMap(session => session.state !== "exited" && session.cwd ? [session.cwd] : [])];
  },
  storageThresholds: () => {
    const limits = getStorageLimitsConfig();
    const warning = storageWarnAtBytes(limits);
    return warning !== null && limits.limitBytes !== null ? {warning, limit: limits.limitBytes} : null;
  },
  root: STATE_DIR,
  expandedCategories: () => featureEnabled(WORKTREE_EVIDENCE_CLEANUP_FLAG_ID),
  onChange: () => storageHealth.recompute(),
  // The floor is judged on every free-space check, not only once the reading moves 64 MiB.
  volumeThresholds: () => {
    const floor = getStorageLimitsConfig().freeFloorBytes;
    return floor === null ? [] : [floor];
  },
});
// Assigned once the sweep it reads exists, below.
let removedWorktrees: RemovedWorktreesStatus | null = null;
const storageHealth: StorageHealthService = new StorageHealthService({
  pacing,
  backups: databaseBackups,
  usage: storageUsage,
  removedWorktrees: () => removedWorktrees?.current() ?? null,
  limits: getStorageLimitsConfig,
  alerts: { read: getStorageAlertState, write: setStorageAlertState },
  publish: (health) => registry.setStorageHealth(health),
});
// Startup recovery can return a check lease or finish removing a pool slot.
const checkoutStorage = { storageUnitSink: storageUsage };
// The one daemon-owned native allocator. It is reconciled before Workflow check recovery,
// then shared by task dispatch, checks, manual leases, routes, and recurring maintenance.
const worktrees = new WorktreeManager(undefined, {
  ...checkoutStorage,
  ownerReferenced: async (reference) => nativeWorktreeOwnerReferenced(reference, database),
  publishChanged: () => registry.emitWorktreesChanged(),
});
const legacyWorktrees = new LegacyTreehouseService();
try {
  await worktrees.reconcile();
} catch (err) {
  console.error("[mission-control] could not reconcile native worktrees:", err);
}
// Durable attribution for the scout prompt trail, wired to the one chokepoint every
// non-human delivery already reports through. In-memory attribution is enough to colour a
// live conversation, but a scout archive outlives this process: without this, a daemon
// restarted between a Foreman instruction and the capture that reads the transcript
// publishes that instruction as something the operator wrote.
observeInjections((sessionId, text, origin) => {
  journalScoutPrompt(registry, sessionId, text, origin);
});
// Spoken inbox announcements, behind their preview: the review and report owners are handed this
// announcer, which decides whether, in whose voice and in what words the speech manager hears it.
const inboxAnnouncer = new InboxAnnouncer({
  conversationQuestion: (...args) => voiceStateStore.conversation?.question(...args) ?? false,
  registry, speakers: speakerStore, claims: announcementClaims, speech: () => voiceStateStore.speech,
  enabled: featureEnabled, config: getVoiceConfig, now: Date.now,
});
// Voice replies in the inbox, behind their preview: the one owner of `voice_replies` and
// `reply_mutes`. Constructed before the scan that confirms finals, because it files them. Its
// constructor files any reply a previous daemon left waiting for its line's outcome, then deletes
// what passed the retention cap, before anything can read either table.
const replies = new ReplyManager(registry, {
  speech: () => voiceStateStore.speech,
  speakerUnavailable: voiceId => voiceStateStore.replyPlayUnavailable(voiceId),
  speechParts: () => voiceStateStore.speechParts(),
  callHolds: () => voiceStateStore.callHolds,
});
const inboxSummaries = new InboxSummaryScheduler(registry, replies);
// Voice intake connects its coordinator when the routes are built below.
const conversation = () => voiceStateStore.conversation;
const directAnswerScan = setInterval(() => {
  try {
    scanWrittenReplies(registry, (sessionId, requestId, evidence, final) =>
      admitWrittenAnswer(registry, sessionId, requestId, evidence, final, replies, conversation));
  } catch (error) {
    console.warn("[spoken-replies] Could not check pending written finals", error instanceof Error ? error.name : "error");
  }
}, 1000);
directAnswerScan.unref();
const reviews = new ReviewManager(registry, {
  announcements: inboxAnnouncer,
  // SDK restore leaves crashed residents for the post-discovery recovery scan.
  startupRecoveryTask: id => {
    const task = registry.taskForSession(id, null);
    return task?.kind === "resident" ? task.id : undefined;
  },
});
// Embedded (SDK-runtime) sessions. Constructed HERE, above `TaskManager`, because the
// dispatcher branches on it and the startup reconciliation below asks it whether an
// embedded task's agent survived. `restore()` is a separate step further down, and its
// ordering against `startPoller` is the contract - see the comment there.
maintainScoutSessionCredentials(registry);
// The one owner of pausing: a session, Pause all, and the priority session. Constructed before
// the SDK supervisor and the task manager, which take it as an explicit dependency for the
// thaw every stop and reset starts with. Its freezer reads the supervisor's driver pids through
// a closure, called only once a pause is asked for - long after both exist. `start()` publishes
// what the last daemon left and freezes the sessions that come back once the first sweep has
// observed them.
const pauses: PauseManager = new PauseManager({
  registry,
  freezer: processFreezer({ sdkDriverPid: (id): number | null => sdkSessions.driverProcessId(id) }),
  store: {
    load: () => {
      const stored = getAppConfig(APP_CONFIG_ENTRIES.pauseState);
      const parsed = stored === undefined ? null : StoredPauseStateSchema.safeParse(stored);
      return parsed?.success ? parsed.data : undefined;
    },
    save: (state) => setAppConfig(APP_CONFIG_ENTRIES.pauseState, state),
  },
});
pauses.start();
const sdkSessions: SdkSupervisor = new SdkSupervisor(registry, { pause: pauses });
startSdkLoopbackTokenMaintenance(sdkSessions);
const pendingTurns = new PendingTurnManager(registry, sdkSessions, {
  conversationDelivery: conversation,
  unseenReports: session => unseenReportsNote(reports.openReportsBy(reports.authorFor(session).key)),
  // Bound lazily: the resident loop is built below, and no turn is claimed before startup ends.
  prefaceTurn: (session, turnId) => residentLoop.prefaceHumanTurn(session, turnId),
});
// Intent notices queue through this outbox, behind a busy session's current turn.
bindIntentNoticeOutbox(pendingTurns);
// The portable archive library and its disposable index. CONSTRUCTED here, above `TaskManager`,
// and that ordering is load-bearing rather than tidy: the TaskManager constructor's startup
// reconciliation reclaims the worktree of every task whose agent did not survive the restart,
// and a scout's report is an untracked file in exactly that tree. Building the archive owner
// afterwards would mean the first thing a restart does is destroy the evidence the archive
// exists to keep.
//
// Deliberately not STARTED here: discovery is scheduled below, after this process has won the
// port and is answering requests. An installation whose database was deleted, or whose library
// was restored from a backup, reindexes everything on its first pass, and a daemon that held
// its own startup for that would 503 for as long as hashing somebody's whole archive history
// takes.
//
// The watcher is a latency hint; the recurring scan is the authority. Both live inside the
// manager, and the Registry is how a finished batch reaches open dashboards - one invalidation
// per batch, no history in the snapshot, no browser polling.
// Bound once the report manager exists below: a pass that prunes vanished bundles hands their
// keys over, so only reports published under exactly those archives are re-checked.
let onArchivesPruned: (keys: readonly string[]) => void = () => undefined;
const archives = new ArchiveManager({
  missingSource: job => missingCaptureSource(job, worktrees),
  onChanged: () => registry.emitArchiveChanged(),
  onPruned: (keys) => onArchivesPruned(keys),
  watch: true,
  tasks: new RegistryArchiveTaskGateway(registry),
});
// The last-chance reservation. `onSessionExit` fires inside `beginEviction`, while the session
// row, its task binding and its worktree paths can all still be derived - which is precisely
// what a capture needs and precisely what `session_remove` no longer has.
registry.onSessionExit((session) => archives.reserveOnExit(session));
registry.subscribe((event) => {
  if (event.type === "session_remove") archives.sessionRemoved(event.id);
});
const tasks = new TaskManager(
  registry,
  undefined,
  sdkSessions,
  pendingTurns,
  archives,
  undefined,
  worktrees,
  legacyWorktrees,
  pauses,
);
workStreams = new WorkStreamManager(registry);
registry.setWorkStreams(workStreams);
tasks.setWorkStreams(workStreams);
try {
  workStreams.reconcileOnStartup();
} catch (err) {
  console.error("[work-streams] startup reconciliation failed; reads will retry from durable state:", err);
}
// A merge completes the task even with a question open; this closes those questions with the
// reason `merged` as a condition of that completion.
tasks.useMergeQuestions({
  closure: (sessionId) => {
    const closure = reviews.mergeClosure(sessionId);
    return { persist: closure.persist, publish: () => { closure.publish(); } };
  },
  blockedInCall: (sessionId) => reviews.blockedInRequestInputCall(sessionId),
});
// A task dispatched without a call sign takes a distinctive one as it launches, whatever the
// `voice` flag says, so the name is already stable when voice is turned on: chosen against the
// roster (computed with the flag off too) and every unfinished task's name, inside the claim.
tasks.useCallSignAllocation((task) => allocateCallSign(task, voiceNames.roster(), registry.listTasks()));
const queues = new QueueManager(registry);
// Task shaping's after-work prompt. Told by the workflow manager when the after-work step starts
// or a completion claim finds no binding, and by the queue when Foreman's wrap-up is answered,
// which is what releases a prompt held behind it. Delivered through the one outbox.
const afterWorkSkills: AfterWorkSkills = new AfterWorkSkills({
  registry,
  outbox: pendingTurns,
  // `workflowRouter` is constructed below; this is read only when a prompt is written, long after.
  workflowSkills: (sessionId): ReadonlySet<string> => {
    const session = registry.getSession(sessionId);
    const owner = session ? workflowRouter.ownership(noteKeyFor(session)) : null;
    return new Set(owner?.state === "active" ? owner.ownSkillIds : []);
  },
  // Read at start and when task shaping is turned on again, after `workflowRouter` exists.
  owedSessions: () => workflowRouter.submittedSessions(),
  unboundWrapup: (session) => workflowRouter.unboundWrapup(session),
});
wireAfterWorkSkills(afterWorkSkills, queues, (key) => registry.sessionForNoteKey(key)?.id ?? null);
const personas = new PersonaManager(registry, createWorkflowLibraryStore());
const modelCatalogs = configureDaemonModelCatalogs(() => personas.refreshExecution());
// Shares the Persona manager's store handle, so both catalogs and the workflow family are
// read through one connection and one transaction boundary.
const sessionActions = new SessionActionManager(registry, personas.store);
// Shares the same store handle for the same reason, and is constructed BEFORE the workflow
// manager: its constructor runs the one-time legacy command import, and the engine below
// resolves every Check through the catalog that import populates.
const workflowCommands = new WorkflowCommandManager(registry, personas.store);
// One ceiling on tool-less review work for the whole daemon, constructed here and injected,
// never reached for as a module global. Workflow Persona attempts and context compaction
// share it today. The Foreman is a separate process and unrelated background jobs keep
// their own limits on purpose - see llm/review-scheduler.ts.
const reviewScheduler = createReviewScheduler();
// The SECOND ceiling, and deliberately not the first one. A Workflow check runs a build,
// not a tool-less model call, so it is not a member of the budget above by that budget's own
// definition - and a three-minute test suite holding one of its three slots would starve the
// Persona reviews it exists to pace. Constructed here and injected for the same reason: a
// subsystem reaching for its own limiter is a subsystem whose "two" quietly becomes four.
// Its ceiling is the operator's `checkConcurrency` workflow setting, read live: what a machine
// can build at once is a property of the machine, and the engine's own default is only what an
// untouched install runs. A CodeRabbit review is not counted (`checkTakesSlot`).
const checkScheduler = createCheckScheduler(() => getWorkflowPolicy().checkConcurrency);
// Workflow check leases and the runtime that takes them. The ORDERING here is the whole
// protection, not tidiness: `workflows.start()` recovers runs and can schedule a check attempt
// immediately, and a check must not be able to lease a tree before the daemon knows which
// trees it already holds.
//
// A check can hold a worktree with no session, task, or process. Its durable row and the native
// manager's provisional grant are therefore the ownership authority, and startup reconciliation
// must restore those rows before new attempts may allocate.
//
// Reconciliation resolves only what it can prove safe. It returns a tree whose supervisor
// gate was never released, and otherwise asks the supervisor's group recovery whether
// anything is still running in it: proving the tree is ours is not proving that nothing is
// still writing in it, and only the second authorizes provider release. That seam is injected
// here with a refusing default, so missing recovery keeps the resource instead of guessing.
//
// Not awaited. A recovered row keeps its tree while the pass runs - a native slot stays leased
// to it until its return, and a Git fallback tree's path names its own attempt - and
// `reconcileOnStartup` pins every live tree before its first await. Resolving a row runs Git
// returns and can remove a whole checkout, which would hold the listener back. Best-effort,
// because one unreconcilable lease must not stop the daemon.
const checkLeases = new CheckLeaseManager(undefined, {
  ...checkoutStorage,
  manager: worktrees,
  legacy: legacyWorktrees,
});
const commandArtifacts = new WorkflowCommandArtifactService();
const checkRuntime = new CheckRuntime(checkLeases, { artifacts: commandArtifacts });
checkLeases.reconcileOnStartup(checkRuntime.groupRecovery).catch((err) => {
  console.error("[mission-control] could not reconcile check leases:", err);
});
// Assigned once Settings > Storage's measurer exists, below: a cleanup that removed slots
// lowers its totals at once instead of at the next measurement.
let onWorktreesChanged = () => {};
// Likewise: the slots the saved idle-cache budget removes, which a `trimIdle` removal is checked
// against when it is previewed and again, on the daemon, when it is executed.
let currentIdleSelection: (status: NativePoolStatus[]) => ReadonlySet<string> = () => new Set();
const worktreeOperations = new WorktreeOperationsService(worktrees, {
  retryUseBlocker: issue => {
    if (issue.ownership.kind !== "task") return !!tasks.leftoverUseBlocker(issue.path);
    return tasks.cleanupTaskInUse(issue.ownership.taskId);
  },
  legacy: legacyWorktrees,
  tasks: {
    get: (id) => {
      const task = registry.getTask(id);
      if (!task) return null;
      return {
        id: task.id,
        title: task.title,
        resources: [
          {
            position: 0,
            repoRoot: task.repoRoot,
            path: task.worktreePath,
            provider: task.provider,
            leaseId: task.worktreeLeaseId,
            branch: task.branch,
          },
          ...task.extraRepos.map((entry, index) => ({
            position: index + 1,
            repoRoot: entry.repoRoot,
            path: entry.worktreePath,
            provider: entry.provider,
            leaseId: entry.worktreeLeaseId,
            branch: entry.branch,
          })),
        ].flatMap((resource) => resource.path === null ? [] : [{ ...resource, path: resource.path }]),
      };
    },
    withArchiveRecovery: tasks.withArchiveRecovery.bind(tasks),
    cleanupTaskCheckout: tasks.cleanupTaskCheckout.bind(tasks),
    discardTaskCheckout: tasks.discardTaskCheckout.bind(tasks),
    leftoverUseBlocker: tasks.leftoverUseBlocker.bind(tasks),
    repairMissingSlot: tasks.repairMissingSlot.bind(tasks),
    reclaim: (id) => tasks.reclaim(id),
  },
  checks: checkLeases,
  checkRecovery: checkRuntime.groupRecovery,
  notifyChanged: () => {
    registry.emitWorktreesChanged();
    onWorktreesChanged();
  },
  trimIdleSelection: (status) => currentIdleSelection(status),
  // Settings > Worktrees > Leftover checkouts. Ownership is read from the same rows every other
  // removal is driven by; local files go through the archive library's checkout preservation.
  leftovers: new WorktreeLeftovers({
    unresolvedCleanup,
    unfinishedArchive: path => archives.hasUnfinishedCapture(path),
    ordinaryUseBlocker: path => tasks.leftoverUseBlocker(path),
    roots: { task: WORKTREES_DIR, check: CHECK_WORKTREES_DIR },
    tasks: () => registry.listTasks(),
    // A returned lease is history: its tree was confirmed back. Every other state still names
    // the path, `lost` included, which another token holds.
    checkOwned: (paths) => new Set([...new CheckLeaseStore().statesForPaths(paths)]
      .filter(([, state]) => state !== "returned").map(([path]) => path)),
    managedOwned: (paths) => managedCheckoutPathsAmong(paths),
    pools: () => worktrees.store.pools(),
    slots: () => worktrees.store.slots(),
    occupancy: (paths) => inspectWorktreeOccupancy(paths),
    archives,
    diskBytes: measureLeftoverBytes,
    notifyChanged: () => registry.emitWorktreesChanged(),
  }),
});
// Assigned below. The Workflow binding guard reaches it through this reference, and the reference
// is safe because the guard fires only at bind time - long after `ensembles` is constructed. This
// is the two-way seam the plan requires: Workflow asks Ensemble whether a session may be bound,
// and Ensemble asks Workflow to bind/submit the finalized winner, without either importing the
// other's store. The guard hands back only a reason string or null.
let ensembles: EnsembleManager;
const injectWorkflowPrompt = runtimePromptInjector(sdkSessions, (sessionId, boundaryAt) => pendingTurns.retainTerminalSubmission(sessionId, boundaryAt));
const workflows = new WorkflowManager(registry, personas.store, {
  // The hidden recovery note rides the composer's outbox; the question it prompts is withdrawn
  // through the review manager once the run moves on (`workflow-session-recovery`).
  recoveryNoteOutbox: () => pendingTurns,
  publishOutbox: () => pendingTurns,
  recoveryReviews: () => reviews,
  trackCiFailures: () => getForemanConfig().trackCiFailures,
  afterWorkSkills,
  queueManager: queues,
  reviewScheduler,
  checkScheduler,
  commandArtifacts,
  // The gate stops being a formality here. A configured, allowlisted check now leases a
  // pooled worktree pinned to the captured commit, runs the operator's argv in it, and a
  // non-zero exit FAILS the submission - where before it recorded "not run" and passed.
  checkDeps: (attempt) => ({ execute: checkRuntime.executorFor(attempt) }),
  // And its other half: no check node may be retried onto a second worktree while the first
  // attempt's lease is still unresolved.
  unresolvedCheckLease: (submissionId, nodeId) =>
    checkRuntime.unresolvedLeaseForNode(submissionId, nodeId),
  checkCleanupAttention: (submissionId, nodeId) =>
    checkRuntime.cleanupAttentionForNode(submissionId, nodeId),
  inject: injectWorkflowPrompt,
  // A recheck of a closed-PR block asks GitHub again, because the Inspector sweep never reads
  // a row it retired as closed.
  reobservePullRequest: (prKey) => reobserveInspectorPr(registry, prKey),
  // How often the resumption observer and the session action sweep look, in ms.
  //
  // Overridable for the reason `INSPECTOR_POLL_MS` and `MISSION_POLL_MS` are: both loops ask
  // "has the bound session stopped?", and the shipped fifteen seconds is a cadence chosen for
  // a laptop with real agents on it. A browser test driving a real action turn otherwise waits
  // that long per state transition for a fake agent that answered instantly. Unset, the
  // shipped default stands - this is not a setting an operator has any reason to touch.
  ...(envVar("WORKFLOW_SWEEP_MS")
    ? { resumptionIntervalMs: Number(envVar("WORKFLOW_SWEEP_MS")) }
    : {}),
  canBindSessionToWorkflow: (sessionId) => ensembles.canBindSessionToWorkflow(sessionId),
  externalBindingEligibility: ({ sessionId }) => ensembles.canBindSessionToWorkflow(sessionId),
});
const workflowsV1 = new V1WorkflowEngineAdapter(workflows);
const workflowsV2 = new WorkflowsV2({
  registry, reviews, workflows: personas.store, schedule: reviewScheduler, inject: injectWorkflowPrompt,
  // The same limit V1's Commands follow, so the two engines together run no more than you allow.
  scheduleCommand: checkScheduler, commands: workflowCommands,
  canBindSession: (sessionId) => ensembles.canBindSessionToWorkflow(sessionId),
  afterWorkSkills,
  followCi: () => getForemanConfig().trackCiFailures,
});
const workflowRouter = new WorkflowEngineRouter(workflowsV1, workflowsV2, registry);
// Every Persona and Session Action write, through any surface, refreshes workflow summaries.
connectCatalogEffects(workflows, personas, sessionActions);
// The selected workflow's own graph decides this, and the task's KIND does not. Any kind can
// carry a workflow - `DispatchModal` only defaults a diffless kind to None and drops that
// default the moment an operator picks one by hand - and `bindDispatchedTaskWorkflow` arms
// whatever was selected without consulting the kind either. Reading `ship` here meant a scout
// dispatched with a Persona workflow got the binding, the run, and a Persona asking for
// evidence, while its launch withheld the very tool that registers it.
tasks.registerWorkflowEvidenceEligibility((task) =>
  Boolean(task.workflowId && workflowRouter.facts(task.workflowId)?.acceptsEvidence)
);
tasks.registerSubmitWorkText((task) => task.workflowId ? workflowRouter.launchInstructions(task.workflowId, task.kind === "plan" && task.planPolicy?.storage === "local") : null);
tasks.registerWorkflowNames((workflowId) => workflowRouter.facts(workflowId)?.name ?? null);
tasks.registerWorkflowPromptOwnership((prompt) => workflowRouter.ownsLastPrompt(prompt));
tasks.registerLocalPlanStore((target) => workflowRouter.localPlanStore(target));
const localPlanPublication = new LocalPlanPublication(registry, workflowRouter, tasks);
// A task's dispatch Persona: creation, editing and launch all read the Library through this.
tasks.registerPersonaLookup((id) => personas.store.getPersona(id));
// Reports own durable Inbox notices, including a resident's harness switch.
// The first snapshot after a restart carries the reports still waiting to be read.
const reports = new ReportManager(registry, { announcements: inboxAnnouncer, replies });
// Resident profiles and the one resident launch path. It creates its tasks through
// `TaskManager.create` with the resident capability, and the dispatcher asks it for each
// resident's standing instructions, so both directions are installed here, after both exist.
// Its startup reconciliation writes durable rows and starts after the port is won, below.
const residents = new ResidentManager({
  refreshOpening: key => registry.refreshPendingTurns(key),
  postNotice: notice => { reports.postNotice(notice); },
  registry,
  createTask: (input, internal) => tasks.create(input, internal, RESIDENT_LAUNCH_TASK_CREATE),
  persona: (id) => personas.store.getPersona(id),
  launchResponseWaitMs: residentLaunchWaitMs(),
  hasLiveDriver: (id) => sdkSessions.handleFor(id) !== null,
  // The real harness configuration, read only - never written.
  mcpCatalog: new ResidentMcpCatalogCache(readGlobalMcp),
});
// A resident whose session went away unexpectedly is reopened in place, or relaunched when it
// cannot be. Started with the resident manager, after the port is won: it writes rows.
const residentRecovery = new ResidentRecovery({
  task: (id) => registry.getTask(id) ?? getDurableTask(id),
  sessionActive: (id) => !!registry.getSession(id) || !!sdkSessions.handleFor(id) || sdkSessions.reopening(id) || !!transferForSource(id),
  canStart: () => liveRun.allowsStart(),
  endedUnexpectedly: (id) => sdkSessions.endedUnexpectedly(id),
  resumeDeferred: (id) => sdkSessions.resumeDeferred(id),
  settleUnexpectedEnd: (id) => sdkSessions.settleUnexpectedEnd(id),
  departureBlocker: (episode) => tasks.managedRuntimeDepartureBlocker(episode, "Original runtime departure is unconfirmed"),
  reopen: (id, keepDeferred) => sdkSessions.reopenAfterExit(id, { keepDeferred }),
  afterReopen: (runId) => residents.rewatchGrantForReopen(runId),
  afterScan: waitingTasks => reviews.reconcileStartupReviews(waitingTasks),
  complete: (id, expected, reason) => tasks.completeManagedEpisode(id, expected, workflowRouter.cancel.bind(workflowRouter), reason),
  launch: (profileId, input) => residents.launch(profileId, { ...input, answerWhen: "accepted" }),
  replaceSystemResident: (profileId, runId) => copilot.restartSystemResident(profileId, "restart", { runId, sessionDeparted: true }),
});
const residentLoop = new ResidentLoop({
  registry,
  sdk: sdkSessions,
  refreshSession: (session) => refreshRuntimeMeta(registry, session),
  // Copilot's daily wake fires at its `dailyWake.time` when one is set (`docs/copilot.md#the-daily-wake`).
  wakeAt: (run, dueAt, now) => {
    if (!isSystemResident(run)) return undefined;
    const time = readCopilotMemorySettings(run.profileId).settings.dailyWake.time;
    return time ? copilotDailyWakeAt(time, run.settings.schedule.timeZone, dueAt, now) : undefined;
  },
  returnToPrimary: (run, stillIdle): Promise<boolean> => residentFallback.returnAtWake(run, stillIdle),
});
// Keeps Copilot, the one system resident, running while its preview flag is on. It writes rows,
// so it starts after the port is won and the resident loop has started, below.
const copilot = new CopilotSupervisor({
  registry,
  residents,
  loop: residentLoop,
  hasOutstandingTurn: id => sdkSessions.hasOutstandingTurn(id),
  requestStop: id => !sdkSessions.reopening(id) && sdkSessions.requestStop(id),
  runtimeStopped: async sessionId => {
    const owned = () => sdkSessions.handleFor(sessionId) || sdkSessions.reopening(sessionId);
    return !owned() && await runtimeDeparted({ sessionId, source: { runtime: "sdk" } }) && !owned();
  },
  completeTask: (taskId, outcome, closure) => closure
    ? tasks.completeReplacedResident(taskId, outcome, closure.sessionId, closure, closure.onClosureCommitted)
    : tasks.complete(taskId, outcome),
  enabled: () => featureEnabled(COPILOT_FLAG_ID),
  onFlagsChanged: (listener) => onFeatureFlagsChanged(() => listener()),
  // Asked before every launch, so a machine with neither Claude Code nor (with its preview on) the
  // Codex fallback pauses Copilot with the reason instead of failing a launch on every start.
  unavailable: async () => {
    const profile = getAvailableResidentProfile(COPILOT_PROFILE_ID);
    return profile
      ? residentHarnessesUnavailable(profile.settings, defaultResidentHarnessAvailability, featureEnabled(RESIDENT_MODEL_FALLBACK_FLAG_ID))
      : null;
  },
  // Copilot always runs on the SDK runtime; a state reset stops the ended run's session first.
  stopSession: async (sessionId) => { if (registry.getSession(sessionId)?.runtime === "sdk") await sdkSessions.stop(sessionId); },
});
// Copilot's memory: the learner record's one daemon writer, the feature-use counters and the tip
// engine. Never calls a model. Starts with the supervisor, below.
const copilotMemory = new CopilotMemory({
  registry,
  enabled: () => featureEnabled(COPILOT_FLAG_ID),
  read: () => readCopilotMemorySettings(),
  flagEnabled: (id) => featureEnabled(id),
});
// A resident's model fallback: it moves a run to its fallback when its provider runs out of
// usage, and back at a later wake. Every move goes through `residents.launch`.
const residentFallback: ResidentFallback = new ResidentFallback({
  registry,
  residents,
  pause: (runId, reason) => residentLoop.pause(runId, reason),
  resume: (runId) => residentLoop.resume(runId),
  submit: (sessionId, text, join, runId) => pendingTurns.submitResidentHandoff(sessionId, text, join, runId),
  completeTask: (taskId, outcome, sessionId, join) => tasks.completeReplacedResident(taskId, outcome, sessionId, join),
});
tasks.registerResidentLaunch(
  (task, repository, runtime) => residents.composeLaunch(task, repository, runtime),
  (task) => residents.mcpLaunchForTask(task),
);
// A resumed resident renders its MCP servers from its run's snapshot, through the same reader.
sdkSessions.registerResidentMcp((task) => residents.mcpLaunchForTask(task));
workflowRouter.start();
// One logical snapshot owner, sharing the same WorkflowStore as every Library manager.
// It starts only after the port is won, so the daemon remains the sole durable writer.
const settingsBackups = new SettingsBackupService(personas.store, { registry });
let stopSettingsBackups = () => {};
let stopDatabaseBackups = async () => {};
// Shaper sign-in: held tokens and their background refresh. It starts once this process wins
// the port, because a refresh spends a single-use refresh token.
let stopShaperSignIns = async () => {};
const stopLedgerFlag = onFeatureFlagsChanged(() => storageUsage.setLedgerEnabled(featureEnabled("storage-ledger")));
databaseBackups.onChange(() => {
  storageUsage.backupsChanged();
  storageHealth.recompute();
});
onWorktreesChanged = () => { if (!featureEnabled("storage-ledger")) storageUsage.forgetRemovedSlots(); };
currentIdleSelection = (status) => {
  const limits = getStorageLimitsConfig();
  return idleCacheSelection({
    status,
    slotBytes: (path) => storageUsage.slotBytes(path),
    sizesMeasuredAt: storageUsage.oldestIdleMeasurement(status),
    budgetBytes: limits.poolIdleBudgetBytes,
    keepWarm: limits.poolKeepWarm,
  });
};
let stopStorageUsage = () => {};
// The ensemble manager: it populates the registry's ensemble collection so a reconnect snapshot
// is truthful, registers the task projection so a member's session card names its group, owns the
// engine that launches member waves, captures submissions and recovers, runs the Best-of-N
// comparison through the human-decision boundary, and drives the confirmed finalization through
// its injected Task/Workflow seams. Public creation is enabled now that every production driver
// is executable; an existing installation still creates no rows until an operator calls that API.
//
// Its Persona resolver is the manager's own store, so a comparison configured against a Persona
// snapshots that Persona's exact revision, name, guidance and overrides at creation instead of
// re-reading a Markdown file that may since have been edited or archived. The review executor
// shares the daemon-wide `reviewScheduler`, so a comparison counts against the SAME ceiling as
// Workflow review and compaction; it resolves runner/model per attempt through the persona ladder
// or the `ensemble-comparison` job, and its provider call is tool-less by construction.
ensembles = new EnsembleManager(registry, undefined, {
  resolvePersona: (personaId) => {
    const persona = personas.store.getPersona(personaId);
    return persona
      ? {
          id: persona.id,
          revision: persona.revision,
          name: persona.name,
          guidanceMarkdown: persona.guidanceMarkdown,
          runner: persona.runner,
          model: persona.model,
          ...(persona.effort && { effort: persona.effort }),
          archived: persona.archivedAt !== null,
        }
      : null;
  },
  tasks: new TaskManagerGateway(tasks, registry),
  review: {
    scheduler: reviewScheduler,
    resolveExecution: async (guidance, pins) => {
      const cfg = getLlmConfig();
      const deps = {
        appRunner: llmRunnerChoice(cfg),
        personaEnvModel: envVar(WORKFLOW_PERSONA_MODEL_ENV) ?? null,
        jobRunner: llmJobRunner("ensemble-comparison", cfg),
        jobModel: (runnerId: LlmRunnerId) => llmJobModel("ensemble-comparison", cfg, runnerId).id,
        jobEffort: cfg.efforts?.["ensemble-comparison"],
        available: liveLlmRunnerAvailable,
      };
      const execution = resolveEvaluatorExecution(guidance, pins, deps);
      const catalog = ensureProviderModelCatalog(execution.runnerId);
      if (!catalog) return execution;
      await catalog;
      return resolveEvaluatorExecution(guidance, pins, { ...deps, codexModels: codexProviderModelIds() });
    },
    runModel: (runnerId, prompt, opts) =>
      llmRunner(runnerId).run(prompt, {
        model: opts.modelId,
        effort: opts.effort,
        timeoutMs: opts.timeoutMs,
        schema: opts.schema,
        ...jobSpend("ensemble-comparison"),
      }),
    guaranteesSchema: (runnerId) =>
      llmRunner(runnerId).structuredOutput?.guaranteesInputShape === true,
  },
  // The finalization authorities: exact restore through `resetSession`, replacement Task
  // materialization through TaskManager, guarded pane injection, and the Workflow external
  // boundary. This is what lets a human-confirmed decision reap losers, preserve one exact winner,
  // and optionally submit its clean snapshot into a published Workflow - all restart-safe.
  finalize: createFinalizeDeps({
    registry,
    tasks,
    workflows: workflowRouter,
    sdk: sdkSessions,
    pendingTurns,
    pause: pauses,
  }),
  // Pin the selected Workflow version at creation and report any eligibility issue.
  resolveWorkflowVersion: (...args) => resolveEnsembleWorkflowVersion(workflowRouter, ...args),
  // Pause all with launches held, or a priority session: later member launches and the winner's
  // replacement Task wait it out.
  launchHold: () => pauses.launchHoldReason(),
});
// Resume non-terminal ensembles once the first discovery sweep makes member Task/Session state
// real - the same gate TaskManager and WorkflowManager recovery use, and registered after both so
// their reconstruction runs first. Recovery is derived from SQLite plus current registry state,
// never from missed events. A deletion interrupted mid-flight is resumed in the same pass.
registry.onSessionsObserved(() => {
  void ensembles.recoverNonTerminalRuns();
  void ensembles.recoverDeletions();
});
const sessionTransfers = new SessionTransferCoordinator(registry, {
  workflows: workflowRouter, reviews, settleTask: (id) => tasks.settleAfterFailedHandoff(id),
  taskBlocked: (id) => tasks.taskCleanupIsReserved(id),
});
sessionTransfers.start(true);
// Restore provider commissions first. A retained Engineer may rotate its native conversation
// identity while resuming; that rotation must resolve against the exact handoff commission
// before generic work-episode ownership decides whether the task was abandoned.
restorePipelineProjection(registry);
// Older builds recorded Copilot's outcome without closing its session. Recover the
// missing closure before SDK restore can launch the obsolete driver.
reconcileReplacedCopilotSessions(registry);
await reconcileCrashedCopilotSessions(registry, sdkSessions);
retireEndedSystemResidentEpisodes();
// Capture the bounded, inert view of every readable live SDK row BEFORE HTTP can answer.
// Driver restoration itself starts only after the listener wins the port below. The split
// removes serial provider handshakes from first paint without weakening the load-bearing
// discovery gate: `startPoller` is still started only after the owned restore promise settles.
sdkSessions.prepareRestore();
// The daemon's half of usage accounting. Installed before the Inspector starts, because
// the Inspector runs IN this process and would otherwise spend before there was anywhere
// to record it. Straight to the ledger - the daemon is the only process allowed to write
// it, which is exactly why the Foreman worker POSTs instead (`/api/usage/automation`).
setLlmSpendSink((report) => {
  if (recordSpendReport(report).kind === "recorded") registry.applyAutomationUsage();
});
let stopPoller = () => {};
// First completed discovery establishes session ownership. TaskManager, workflow and
// ensemble recovery register before retention, so their reconciliation starts first.
// Automatic worktree cleanup rides retention's schedule and task-end nudges: no timer of its own.
const worktreeSweep = createDaemonWorktreeSweep({
  registry, worktrees, operations: worktreeOperations, tasks,
});
recoverCleanupReceipts();
const worktreeInboxCleanup = createDaemonWorktreeInboxCleanup({
  registry, tasks, operations: worktreeOperations, sweep: worktreeSweep,
});
// A question the previous daemon was answering is never answered: bring its card back. Then the
// registry's snapshot reads the sweep's attention state live, and task and worktree changes
// re-validate it between sweeps. Mark any retired static cleanup notices read so they do not
// duplicate the live Attention Inbox card.
worktreeSweep.clearStalePendingOnBoot();
reports.markLegacyWorktreeCleanupNoticesRead();
registry.setWorktreeCleanupAttentionReader(() => worktreeSweep.attentionState());
const stopCleanupAttention = subscribeCleanupAttention(registry, worktreeSweep);
// Settings > Storage's Removed worktrees row. Every sweep, restore, removal and saved cleanup
// setting announces `worktrees_changed`, so nothing here needs a timer.
const heldWorktrees = removedWorktrees = new RemovedWorktreesStatus({
  enabled: () => featureEnabled(WORKTREE_EVIDENCE_CLEANUP_FLAG_ID),
  read: () => worktreeSweep.removedWorktrees(),
  changed: () => storageHealth.recompute(),
});
void heldWorktrees.refresh();
let evidenceCleanup = featureEnabled(WORKTREE_EVIDENCE_CLEANUP_FLAG_ID);
const stopRemovedWorktrees = registry.subscribe((event) => {
  if (event.type === "worktrees_changed") {
    void heldWorktrees.refresh();
  } else if (event.type === "feature_flags") {
    const enabled = featureEnabled(WORKTREE_EVIDENCE_CLEANUP_FLAG_ID);
    if (enabled !== evidenceCleanup) {
      evidenceCleanup = enabled;
      // The categories are worked out from the last measurement, so they change without a walk.
      storageHealth.recompute();
      // Open Worktrees pages re-read their inventory, which gains or loses the saved copies.
      registry.emitWorktreesChanged("automatic_cleanup");
    } else void heldWorktrees.refresh();
  }
});
const worktreeCleanupQa = createDaemonWorktreeCleanupQa({
  worktreeSweep,
  registry,
  holdingRoot: WORKTREE_HOLDING_DIR,
});
// Retention's removal of a finished task's checkout goes to the sweep's holding area while the
// preview is on.
tasks.useCheckoutHolding(worktreeSweep.checkoutHolding());
const retentionObserver = createDaemonRetentionObserver(registry, tasks, Date.now,
  async (result, trigger) => { await worktreeSweep.run(trigger, result.reclaimed); });
const ordinaryCleanup = new OrdinaryCleanup(worktreeSweep, worktreeOperations, () => worktreeSweep.recoveryEnabled(),
  Date.now, undefined, archives);
retentionObserver.attachRetries(ordinaryCleanup);
registry.onSessionsObserved(() => retentionObserver.start());
// A finished task's pool slots are observed as soon as the task or its session leaves, rather
// than at the next six-hourly pass. Silent in report-only mode, unless automatic worktree cleanup
// is on: its Dry run still reports what a finishing task leaves behind.
const stopNativeLeaseNudges = subscribeNativeLeaseReturns(registry, retentionObserver, retentionNudgesEnabled);
// Off unless MISSION_AGENTS_SHADOW_MS is set; returns a no-op stopper when disabled.
const stopAgentsShadow = startAgentsShadow(registry);
const stopPrPoller = startPrPoller(registry);
const stopInspector = startInspector(registry, {
  workflowGate: (prKey) => workflowRouter.mergeGate(prKey),
  localReview: (prKey, head) => workflowRouter.localReview(prKey, head),
  afterSweep: sizeSettledPrs,
});
const stopCostSummaries = startCostSummaries((figure) => registry.setPerMergedPr(figure));
const stopRuntimeMeta = startRuntimeMetaPoller(registry);
// Whether each live session has been corrected by its human, which is half of whether the
// dashboard offers it a retrospective. Its own loop rather than a sixth reader on the meta
// poll above: different question, different read, and a session that has already flipped is
// never looked at again. See `retro-worthiness.ts` for why the steady-state cost is a stat.
const stopRetroWorthiness = startRetroWorthinessPoller(registry);
const stopUsage = startUsagePoller(registry);
const stopAgyQuota = startAgyQuota(registry, FLEET_COST_IDLE_INTERVAL_MS);
// The refiner files intent cards for judged sessions while `editable-intent` is on.
const stopGoalRefiner = startGoalRefiner(registry, { intent: refinerIntentHooks(registry, reviews) });
const stopIntentSummaries = startIntentSummaries(registry);
// Generic daemon system alerts: persists open/acknowledged/resolved rows in SQLite, links
// repo-less remediation chats, and publishes SSE updates while `system-notifications` is on.
// Startup pruning and early-boot handoff ingestion run once this process wins the port below.
// Before the Away watcher, whose first pass is its baseline: read without this, every alert
// already open would be counted as new on the next one.
const systemNotifications = new SystemNotificationService({
  registry,
  tasks,
});
const stopDatabaseBackupNotifications = wireDatabaseBackupNotifications({
  backups: databaseBackups,
  systemNotifications,
  dbPath: DB_PATH,
});
registry.setSystemNotificationsReader(() => systemNotifications.listOpen());
let stopSystemNotificationFixture: (() => void) | null = null;

// The repeat-offender derivation is detail-only (it walks a run's submissions and attempts),
// so it reaches the alert engine on its own channel rather than by widening the SSE summary.
const away = startAwayWatcher(registry, undefined, {
  workflowRepeatOffenders: () => workflowRouter.repeatOffenders(),
  // Same channel, same reason: resolving a run to the checkout it reviews means reading its
  // binding, which the watcher cannot do without importing this store. The observer keeps the
  // git read off the watcher's tick as well - see `unpushed-observer.ts`.
  unpushedObserver: createUnpushedObserver({
    checkoutFor: (run) => workflowRouter.checkout(run.bindingId),
  }),
  // Reports a return digest counted before they were announced stay quiet when they are.
  // `reports` is constructed further down; this runs only when an away window closes.
  reportsCountedInDigest: (ids) => reports.countedInDigest(ids),
  reportsDigestClaimed: () => reports.digestClaimed(),
  // A stall is no registry event, so a new or cleared one reaches the tray's Inbox figure here.
  stallsChanged: () => registry.invalidateReportCounts(),
  // Achievements earned while away, counted in the open window's summary.
  achievementAlerts: achievementAwayAlerts,
  // Bound sessions whose Foreman Complete workflow has not started, under the preview only.
  unstartedWorkflows: (sessions, now) => featureEnabled(WORKFLOW_AUTO_SUBMIT_FLAG_ID)
    ? unstartedProjections({ registry, workflows, workflowRouter }, sessions, now)
    : new Map(),
});
// Achievements: inert in a demo daemon and while the `achievements` flag is off. It follows the
// flag itself, backfilling the first time each of its sources is on, and owns every write to the
// achievements tables.
const achievements = startAchievementTracker({ registry });
// The Inbox figures fold the watcher's stalls into Stuck rows, and read the UI config, whose
// writes broadcast no registry event (`followUiConfig`).
registry.configureInboxFigures({ stalls: () => away.stalls() });
registry.followUiConfig();
// Every runner that leaves files behind declares where (`LlmRunner.litter`); the sweep reads
// that rather than a list of its own.
const stopHeadlessPruner = startHeadlessPruner(() =>
  allLlmRunners().flatMap((runner) => runner.litter ? [runner.litter] : []));
// Check-domain crash recovery rides the native manager's cadence. It still runs when no
// native pool exists because persisted legacy check rows remain domain-owned resources.
worktrees.startMaintenance(() => checkLeases.reclaimLeaked(checkRuntime.groupRecovery));
const stopSkillsReloader = startSkillsReloader(registry);
// Session skill folders (`skills/session-bundle.ts`): an embedded session's folder lives while
// the registry holds it, and goes when it leaves - through `session_remove`, never a second
// eviction path. Folders whose owner is gone, from a crash or an earlier daemon, are swept once
// the first discovery pass has said which sessions exist.
setSessionBundleLiveness((id) => registry.getSession(id) !== undefined);
// Every status change of an agent setup task re-reads its repository's setup view.
const stopRepoSetupTaskEvents = subscribeRepoSetupTaskEvents(registry);
// The global skill cleanup keeps a folder's links while a session Mission Control started reads
// them with no folder of its own; once such a session leaves, the cleanup is tried again. The
// session list is handed over only after discovery's first pass (below), so a startup pass can't
// remove links a surviving session still reads.
const stopSessionBundleRelease = registry.subscribe((event) => {
  if (event.type !== "session_remove") return;
  try {
    releaseSessionBundles(event.id);
  } catch (err) {
    console.error("[skills] could not release a session skill folder:", err);
  }
  if (!globalSkillRetirementWaitsOnSessions()) return;
  try {
    reconcileSkills();
  } catch (err) {
    console.error("[skills] could not retry the global skill cleanup after a session left:", err);
  }
});
let sessionBundleSessionsKnown = false;
registry.onSessionsObserved(() => {
  try {
    sweepSessionBundles();
  } catch (err) {
    console.error("[skills] could not sweep session skill folders:", err);
  }
  if (sessionBundleSessionsKnown) return;
  sessionBundleSessionsKnown = true;
  setSessionBundleSessions(() => registry.sessionList());
  if (!globalSkillRetirementWaitsOnSessions()) return;
  try {
    reconcileSkills();
  } catch (err) {
    console.error("[skills] could not run the global skill cleanup after discovery's first pass:", err);
  }
});
// Pulls work INTO the backlog from systems that already hold it. In the daemon because
// ingest writes to the DB and the daemon is the only writer; needs none of the reload
// loop's pane gate because it never types (see src/shared/task-source.ts).
const stopTaskSources = startTaskSourceSweeper(tasks, () => publishSettingsStatus(registry));
// The other direction: when a swept task gets a pull request or finishes, say so on the
// item it came from. Two observation points feed a durable ledger and one worker drains
// it, because both of those points are synchronous listeners that must not throw and
// cannot await a subprocess - see `task-sources/writeback.ts`.
//
// Inert on the shipped configuration, and that is structural rather than lucky: a task
// with no `source` is nearly every task, and all three write-back switches ship off per
// source, so an installation that has not opted in enqueues nothing and the worker's tick
// is one indexed query.
const writebackEnqueuer = makeWritebackEnqueuer(registry);
registry.onTaskPrLinked((e) => writebackEnqueuer.prLinked(e));
// Phase 3's session attribution, attached as an OBSERVER of the stream the Registry already
// publishes rather than as a second announcement inside it. Session existence, effective
// model and effort, turn boundaries and durable departure are all reconciled there already,
// and a competing lifecycle for facts that have one owner is exactly what the boundaries
// forbid. Inert while collection is off, which is the shipped default.
attachSessionTelemetry(registry);
// A queued turn's bytes POSITIVELY reached the agent. The authoritative delivery seam for
// everything the composer buffered while a session was busy: `submit()` only creates a row,
// and `recallPendingTurn` / `dropQueuedPendingTurns` remove rows that never went anywhere, so
// the route records `queued` and this records the `send`. Keyed on the durable row id, so a
// resumed stream re-announcing a delivery deduplicates rather than counting a second send.
registry.onTurnDelivered((e) => {
  const session = registry.getSession(e.sessionId);
  if (!session) return;
  const operation = retainedTurnOperation(e.turnId);
  observeSessionOperation({
    session,
    operation: "send",
    outcome: "delivered",
    // Phase 5 retains the submitting surface across the outbox; older/unobserved turns keep
    // unknown provenance. The turn owner still contributes exactly one delivery fact.
    actor: operation?.actor ?? { kind: "unknown", origin: "dashboard", basis: "unknown" },
    operationId: operation?.operationId,
    identity: e.turnId,
    now: e.deliveredAt,
  });
});
// And the one pull request fact that has to be retained while its source ownership still
// exists. `onTaskPrLinked` fires only after the durable work-episode write succeeded, which
// is what makes this a VERIFIED association rather than an agent's claim - and it is the last
// moment at which the task's repository and kind can still be read, because
// `invalidateTaskOwnershipInTransaction` may delete the binding at any point after it.
attachPrObservationTelemetry(registry);
tasks.registerWritebackEnqueuer(writebackEnqueuer);
const stopWriteback = startWritebackWorker(registry);
// Observes an external SDLC engine's own state files for the repositories an operator has
// consented to, and projects them. In the daemon for the sweeper's two reasons: it writes
// to the DB, and the port bind guarantees exactly one of it.
//
// The restore runs BEFORE the watcher and before the server accepts traffic, so a dashboard
// connecting in the first tick gets the last known projection rather than an empty page -
// and so a repository whose consent was withdrawn while the daemon was down never comes
// back as a frame about a repository nobody enabled. Inert on the shipped configuration:
// with no repository consented to, the restore prunes nothing and each tick is one KV read.
const stopPipelines = startPipelineWatcher(registry);
// Recurring Missions, for the same two reasons as the sweeper above: it writes to the DB,
// and the port bind guarantees exactly one of it. It files backlog tasks and stops there -
// Foreman is still the only autonomous path to a running agent. Inert until an operator
// saves a schedule through the routes below.
//
// The Registry is its live-state notifier: the manager announces a durable schedule change
// through `upsert`/`remove`, and the Registry both caches it and emits the SSE variant. The
// adapter is thin because the two names differ (the Registry's methods are `*Schedule`, so
// they sit beside `upsertEnsemble` / `upsertWorkflow`), but it IS the Registry.
const schedules = new ScheduleManager({
  tasks,
  workflowExists: (workflowId) => workflowRouter.facts(workflowId) !== null,
  notifier: {
    upsert: (schedule) => registry.upsertSchedule(schedule),
    remove: (id) => registry.removeSchedule(id),
  },
});
let stopSchedules = () => {};
let stopSnoozeClock = () => {};

// The Keep Awake owner. Constructed before the app so the routes never see a daemon without
// it, and SEEDED into the registry before the server accepts traffic so the very first
// snapshot already carries a truthful status - which is `off` until the operator's saved
// choice has been applied. That happens in the listening callback below, once this process
// has won the port: a daemon that lost it must not take a power assertion.
const keepAwake = new KeepAwakeManager({
  onStatus: (status) => registry.setKeepAwakeStatus(status),
  preference: keepAwakePreferenceStore(),
});
registry.setKeepAwakeStatus(keepAwake.status());


// The only external writer for public product reports. Screenshot locators resolve through
// the daemon-owned upload store and require a stable gh release with first-party attachments.
const productIssues = new ProductIssueService({
  attachments: PRODUCT_ISSUE_ATTACHMENTS_ENABLED,
});

// Line comments in the Files workspace. Constructed here rather than inside `buildApp`
// because it subscribes to `session_remove` and reconciles on the first completed sweep -
// a route-built twin would be a second teardown path for state whose whole contract is
// that it has exactly three.
const fileComments = new FileCommentManager(registry);
fileComments.start();
// The walkthrough is a CALLER of the existing human outbox, never a peer to it: it renders one
// comment, hands it to `pendingTurns.submit`, and waits for the confirmed-delivery signal that
// outbox already raises. Constructed after `pendingTurns` so it can subscribe to that signal.
const fileCommentWalkthrough = createFileCommentWalkthrough(registry, pendingTurns);
// Sending a comment is the request to deliver it: there is no separate Start step.
fileComments.onQueued((sessionId) => fileCommentWalkthrough.onQueued(sessionId));
// The one-time "skills are no longer installed globally" notice (session-scoped-skills) is a
// report Mission Control posts itself. A cleanup at startup, before this point, is raised now.
setGlobalSkillCleanupNoticeSink((notice) => {
  reports.postNotice(notice);
  return true;
});
onArchivesPruned = (keys) => {
  void reports.reconcilePublishedArchives((key) => archives.archivePresent(key), keys).catch((error: unknown) => {
    console.warn("[mission-control] could not reconcile reports for pruned archives:", error);
  });
};

// Named rather than positional. Every service below reaches its route domain by field name,
// so adding one here cannot re-point another domain's dependency, and a misspelled field is
// rejected by `buildApp` naming the offending key instead of arriving as a silent `undefined`.
//
// A `RouteDeps` field this omits is a seam with a production default, and the default is named
// at that field's own declaration in `routes.ts` rather than listed here - an inventory kept in
// this comment goes stale the next time a dependency is added, which is exactly how
// `focusTerminals` came to be missing from it.
// Recovery diffs for explicitly ended managed episodes: capture, expiry and Restore. The
// first pass reconciles attempts a previous daemon left before it sweeps expired items.
// `RECOVERY_POLL_MS` exists for browser tests, like `WORKFLOW_SWEEP_MS`.
const recovery = new RecoveryDiffWorker();
recovery.start(Number(envVar("RECOVERY_POLL_MS")) || 30_000);
// Guarded return of those checkouts once their recovery evidence is verified. It shares the
// task cleanup queue's per-repository serialization and holds wherever the provider cannot
// prove write exclusion, which on ordinary storage is every checkout.
const managedReturns = new ManagedReturnCoordinator({
  ...checkoutStorage,
  worktrees,
  evidence: recovery,
  enqueue: (key, repoRoots, run) => tasks.enqueueManagedReturn(key, repoRoots, run),
  publishTask: (task, displaced) => registry.publishPersistedTask(task, displaced),
});
managedReturns.start(Number(envVar("RECOVERY_POLL_MS")) || 30_000);

const app = buildApp({
  recovery,
  managedReturns,
  sessionTransfers,
  registry,
  reviews,
  tasks,
  workStreams,
  systemNotifications,
  queues,
  away,
  personas,
  workflowRouter,
  workflowsV2,
  workflows,
  localPlanPublication,
  schedules,
  residents,
  residentLoop,
  copilot,
  copilotMemory,
  ensembles,
  sdkSessions,
  sessionActions,
  pendingTurns,
  keepAwake,
  pauses,
  archives,
  workflowCommands,
  worktrees,
  worktreeOperations,
  ordinaryCleanup,
  worktreeSweep,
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
});

// In production the daemon serves the built SPA; in dev, Vite serves it and
// proxies /api + /events here, so the dist may be absent - that's fine.
//
// Resolve the web root to an ABSOLUTE path so serving never depends on the
// daemon's working directory (it's unpredictable when spawned by the Electron
// app). `MISSION_WEB_DIR` lets the desktop shell point at the built UI inside the
// app bundle's Resources; otherwise fall back to this module's sibling dist/web,
// which covers both `tsx src/server/index.ts` (dev) and `node dist/server/index.mjs`.
const webDir =
  process.env.MISSION_WEB_DIR ?? fileURLToPath(new URL("../../dist/web", import.meta.url));
const hasDist = existsSync(webDir);
if (hasDist) {
  // The document itself carries the stored skin, so a profile with no local cache - a first
  // desktop launch after a skin was chosen in a browser - paints it from the first frame. Read
  // per request: a rebuild replaces the file, and the skin can change between loads.
  // `storedSkin()`: serving a page never writes the config, and a malformed field elsewhere in
  // the record cannot fail the page.
  //
  // Its frames may hold only this daemon's own pages and text the dashboard writes itself. A
  // plugin's frame could otherwise take itself to any website, carrying what it has read.
  const dashboardDocument = (c: Context) =>
    c.html(renderDashboardDocument(readFileSync(join(webDir, "index.html"), "utf8"), storedSkin()), 200, {
      "Content-Security-Policy": DASHBOARD_CONTENT_POLICY,
    });
  app.get("/", dashboardDocument);
  app.get("/index.html", dashboardDocument);
  app.use("/*", serveStatic({ root: webDir }));
  app.get("*", dashboardDocument);
}

let stopDesktopVoice = () => {};
let stopDesktopLink = () => {};
function watchDesktopVoice() {
  const endpointFile = desktopVoiceEndpointPath();
  let active: AbortController | undefined;
  let retry: NodeJS.Timeout | undefined;
  function reconcile() {
    clearTimeout(retry);
    if (featureEnabled(VOICE_FLAG)) {
      if (active) return;
      const controller = active = new AbortController();
      void serveDesktopVoice(getRequestListener(app.fetch, { overrideGlobalObjects: false }), endpointFile, controller.signal).catch(error => {
        if (controller.signal.aborted) return;
        console.error("[voice] Could not start private desktop endpoint:", error);
        active = undefined;
        retry = setTimeout(reconcile, 5000);
      });
    } else {
      active?.abort();
      active = undefined;
      removeDesktopVoiceEndpoint(endpointFile);
    }
  }
  const unsubscribe = onFeatureFlagsChanged(reconcile);
  reconcile();
  return () => { unsubscribe(); clearTimeout(retry); active?.abort(DESKTOP_VOICE_DAEMON_STOPPING); };
}

let shutdownStarted = false;
let stopLiveRun = () => {};
let telemetry: TelemetryService | null = null;
let loopWatchdog: LoopWatchdog | null = null;

/**
 * Issue #1843: the loop has stopped for minutes with nothing in the log to say why. The watchdog
 * captures the main thread's stack from a worker while it is blocked, logs each stall, and records
 * it as telemetry, which is inert unless collection is on. `MISSION_LOOP_STALL_MS` sets the
 * threshold, and `0` turns it off; `MISSION_LOOP_STALL_REPORTS_KEPT`,
 * `MISSION_LOOP_STALL_REPORTS_MAX_BYTES` and `MISSION_LOOP_STALL_COOLDOWN_MS` tune retention and
 * the capture cooldown.
 */
function startDaemonLoopWatchdog(): void {
  const config = resolveLoopWatchdogConfig(envVar("LOOP_STALL_MS"));
  if (config.warning) console.warn(`[watchdog] ${config.warning}`);
  if (!config.enabled) return;
  const tuning = resolveLoopWatchdogTuning((suffix) => envVar(suffix));
  for (const warning of tuning.warnings) console.warn(`[watchdog] ${warning}`);
  loopWatchdog = startLoopWatchdog({
    thresholdMs: config.thresholdMs,
    reportsKept: tuning.reportsKept,
    reportsMaxBytes: tuning.reportsMaxBytes,
    cooldownMs: tuning.cooldownMs,
    reportDir: LOOP_STALL_REPORTS_DIR,
    onStall: (stall) => {
      observeLoopStall(stall);
    },
  });
}

const server = serve({ fetch: app.fetch, hostname: HOST, port: PORT }, (info) => {
  stopLiveRun = watchLiveRun(liveRun, () =>
    !registry.sessionsObserved()
      || sdkSessions.hasInFlightWork()
      || workflowRouter.hasInFlightWork()
      || pendingTurns.hasInFlightTerminalWork()
      || registry.hasInFlightTerminalWork(),
  () => void shutdown("duration"));
  // First, so a stall anywhere in the startup work below is already observed.
  startDaemonLoopWatchdog();
  // Reading checkout previews can take minutes. Start only after binding, with
  // the registry ready to publish the completed inspection to early clients.
  if (worktreeSweep.recoveryEnabled()) {
    void worktreeSweep.revalidateAttention().catch(error => console.error("[worktrees] startup inspection failed", error));
  }
  if (process.platform === "darwin") stopDesktopVoice = watchDesktopVoice();
  if (servesDesktopLink()) stopDesktopLink = serveDesktopLink();
  // Restoration remains serial, but is no longer on the listener's critical path. Terminal
  // discovery and every first-observation reconciliation still wait for every prepared SDK
  // row to adopt or follow register-and-evict. A failed port bind never reaches this callback,
  // so it cannot launch a driver.
  void startDiscoveryAfterSdkRestore(
    sdkSessions.restore(),
    () => {
      // Every native session must be restored before claim reconciliation reads its transcript.
      residents.watchRestoredGrants();
      residentLoop.start();
      residentFallback.start();
      if (!shutdownStarted) {
        copilot.start();
        copilotMemory.start();
      }
      return startPoller(registry);
    },
    () => shutdownStarted,
    (err) => console.error("[sdk] could not restore embedded sessions:", err),
  ).then((stop) => {
    if (stop) stopPoller = stop;
  });
  // Startup recovery changes durable rows, so it starts only after this process wins the
  // loopback port and is therefore the daemon's sole SQLite writer.
  pendingTurns.start();
  try {
    systemNotifications.pruneOldResolved();
    systemNotifications.ingestBootHandoff();
    reconcileDatabaseBackupNotifications({
      backups: databaseBackups,
      systemNotifications,
      dbPath: DB_PATH,
      ranMigrationOnOpen: databaseMigratedOnOpen(),
    });
    // Browser specs only: refused unless the state directory is a temporary one.
    stopSystemNotificationFixture = startSystemNotificationFixture(systemNotifications, STATE_DIR);
  } catch (error) {
    console.warn("[system-notifications] startup maintenance failed:", error);
  }
  // After the outbox: a delivery it confirms settles the prompt row it was queued as.
  afterWorkSkills.start();
  stopSettingsBackups = startSettingsBackupLoop(settingsBackups);
  // Before the first capture, no capture of this daemon is in flight, so an interrupted one's
  // temporary files can be removed safely.
  try {
    databaseBackups.removeLeftoverTemporaries();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[mission-control] database backup leftovers were not removed: ${reason}`);
  }
  databaseBackups.startSchedule();
  const testBackupWakeRaw = envVar("TEST_DATABASE_BACKUP_WAKE_MS");
  const testBackupWakeMs = testBackupWakeRaw ? Number.parseInt(testBackupWakeRaw, 10) : NaN;
  const backupLoopOverrides =
    Number.isSafeInteger(testBackupWakeMs) && testBackupWakeMs >= 1 && isDisposableStateDir(STATE_DIR)
      ? { wakeMs: testBackupWakeMs }
      : {};
  stopDatabaseBackups = startDatabaseBackupLoop(databaseBackups, backupLoopOverrides);
  // After the shaping events are wired at module load. With either flag off it reads nothing.
  stopShaperSignIns = startShaperSignIns();
  // The first walk waits out startup's own disk work; then one every six hours, and never
  // sooner on its own: a walk saturates the disk for minutes, so lost free space (which swap
  // and every other program on the volume also cause) no longer starts one. The free space is
  // read every minute, which is cheap and is what a low-space warning needs to be timely.
  stopStorageUsage = storageUsage.start({
    firstMeasureMs: 2 * 60 * 1_000,
    measureEveryMs: STORAGE_BASE_RECONCILE_MS,
    volumeEveryMs: 60 * 1_000,
  });
  // Adopt every review the store still believes is running, so a daemon restart RESUMES a
  // walkthrough rather than re-sending its outstanding comment. There is nothing to re-send:
  // `recoverSendingPendingTurns` has just turned any in-flight row `uncertain`, which lands on
  // the walkthrough's existing pause-and-confirm path. Ordered after `pendingTurns.start()` for
  // exactly that reason.
  fileCommentWalkthrough.resume(registry.listFileCommentReviews().map((r) => r.sessionId));
  // Comments left queued in an idle review - written before sending started delivery on its
  // own - are sent too, once the first completed sweep has put every live session back in the
  // map. Here, after `FileCommentManager`'s own sweep hook and after the port is won.
  adoptQueuedOnFirstSweep(registry, fileCommentWalkthrough);
  reviews.startContinuationRecovery((review, text, kind) =>
    pendingTurns.submitReviewContinuation(review.id, review.sessionId, text, kind).ok,
  );
  // Snoozed questions come back on time from here, including any that fell due while the
  // daemon was down. After the port, like every other writer, and after continuation recovery,
  // so a question woken now is one whose earlier answers have already been handed on.
  stopSnoozeClock = reviews.startSnoozeClock();
  // A config write, so after the port like the clock above: a preview already on at launch seeds
  // the Inbox's Reports category here, and a change of flags seeds it from the listener.
  seedInbox();
  // Startup recovery treats every open claim as abandoned, so it may begin only after
  // this daemon has won the port that makes it the single writer.
  stopSchedules = startScheduleManager(schedules);
  // Settle resident runs a previous process left pending, from session-start evidence, then
  // follow run ends. After the port for the reason the schedules above are: it writes rows.
  residents.start();
  // After the first observation, which follows SDK restore: what restore could not resume is
  // known by then. Afterwards, each session that leaves may be one that went away by itself.
  registry.onSessionsObserved(() => {
    void residentRecovery.recover();
    registry.subscribe((event) => { if (event.type === "session_remove") void residentRecovery.recover(); });
  });
  // Put the Mac back in the state the operator chose before this daemon (or the one an
  // upgrade replaced) went away. The assertion died with that process; the choice did not.
  // After the port, like every other writer, because it takes a process-owned OS assertion.
  if (!shutdownStarted) {
    void keepAwake.restore().catch((error: unknown) => {
      console.warn("[mission-control] could not restore the Keep awake choice:", error);
    });
  }
  // Discovery starts HERE, after the callback that means "we are serving", for the reason
  // the manager's construction documents: the first pass over a restored library can be
  // long, and it must not be able to delay the port answering. It is fire-and-forget by
  // design - a library that could not be walked is a background failure to log, never a
  // reason a daemon does not start.
  archives.start();
  // Every published report's archive, checked once at startup: a report whose bundle is gone (a
  // delete interrupted between removing the bundle and clearing the key) goes back to
  // unpublished. Later removals reach a report only through `onArchivesPruned`, above.
  void reports.reconcilePublishedArchives((key) => archives.archivePresent(key)).catch((error: unknown) => {
    console.warn("[mission-control] could not reconcile published reports:", error);
  });
  // And the captures this daemon already owed when it stopped. Separate from discovery
  // because they are different jobs: discovery indexes bundles that exist, this one finishes
  // writing bundles that do not yet. It runs after the port for the same reason, and it skips
  // any scout still waiting on a live agent - that one settles through the ordinary paths.
  void archives.recoverJobs().then(() => {
    registry.onSessionsObserved(() => archives.reconcilePromptContexts(new Set(registry.liveSessions().map((session) => session.id))));
  }).catch((error: unknown) => {
    console.warn("[mission-control] could not resume archive captures:", error);
  });
  // Say at BOOT whether the MCP bundle this daemon would hand a dispatched agent still serves
  // the tools this build knows about. The dispatch guards refuse a launch that needs a missing
  // one, but a refusal is something the operator meets at the worst moment - when they finally
  // dispatch the scout - and the answer was knowable the whole time. Fire-and-forget after the
  // port for the reason the scout jobs above are: it spawns the bundle, and nothing about that
  // may delay the daemon serving. It also warms the per-build cache, so the first dispatch pays
  // nothing for the check.
  void reportMissionMcpDrift().catch((error: unknown) => {
    console.warn("[mission-control] could not check the MCP bundle:", error);
  });
  // Adopt any Personas the operator's installed plugin catalogs offer. After the port for
  // `scouts.start()`'s reason - it reads directories the daemon does not own, so it must not be
  // able to delay a boot - and fire-and-forget for a sharper one: a catalog that cannot be read
  // costs an operator some reviewers they can still import by hand, while a boot that failed
  // over it would cost them Mission Control.
  //
  // Reported rather than silent. Eleven reviewers appearing in a library unannounced is a
  // surprise, and so is one of them missing because a name was already taken.
  void personas.syncFromPluginCatalogs()
    .then((result) => {
      if (result.imported.length > 0) {
        console.log(
          `[mission-control] imported ${result.imported.length} Persona(s) from installed plugin catalogs: ${result.imported.map((one) => one.name).join(", ")}`,
        );
      }
      for (const skipped of result.skipped) {
        console.warn(
          `[mission-control] did not import ${skipped.sourceKey}: ${skipped.reason}`,
        );
      }
      for (const source of result.truncated) {
        console.warn(
          `[mission-control] ${source} offers more Persona documents than one sync will read; the rest were not imported`,
        );
      }
    })
    .catch((error: unknown) => {
      console.warn("[mission-control] could not read installed plugin catalogs:", error);
    });
  // Telemetry's recurring cycle, started HERE rather than beside the database for the reason
  // every job in this callback is: it is background work, and nothing about a backend being
  // unreachable may delay a daemon becoming available. Startup lease recovery runs inside it.
  // `publishSettingsStatus` is handed in rather than imported by the telemetry module, so the
  // registry's graph stays on this side of the boundary. It fires only on a cycle that moved
  // something, which on an installation with collection off is never.
  //
  // A managing organization is recognized and applied FIRST, so the cycle's first pass already
  // exports to the right place - and never to a product destination the organization is about
  // to replace. After the port is won, because applying writes durable rows. Detection is one
  // bounded `profiles` call on macOS and nothing at all elsewhere.
  //
  // `recheckOrganization` registers itself synchronously, here in the listening callback,
  // before the server reads its first request. The telemetry settings routes wait on it, so an
  // Upstart Mac never answers an editable panel or accepts a settings write while its startup
  // recognition is still running.
  //
  // Telemetry starts even when that step fails. A failed withdrawal leaves the Mac locked as
  // withdrawing, and Product analytics export is suspended in that state, so local collection
  // and the person's own backend keep working while nothing reaches the organization's gateway.
  const launchMode = process.env.MISSION_WEB_DIR ? "desktop" : hasDist ? "daemon" : "dev";
  // The first fact this installation captures, if it has opted in, is that the daemon started
  // and how long it took to answer. Measured to HERE, which is what an operator would call
  // startup; captured once the organization step below has settled, so it carries the
  // environment and destination that step decides.
  const startupMs = Math.round(process.uptime() * 1000);
  configureOrganizationLaunchMode(launchMode);
  void recheckOrganization()
    .then((outcome) => {
      const line = describeOrganizationOutcome(outcome);
      if (line) console.log(line);
    })
    .catch((error: unknown) => {
      console.error("[organization] could not check for a managing organization:", error);
    })
    .finally(() => {
      if (shutdownStarted) return;
      telemetry = startTelemetry({}, { onHealthChanged: () => publishSettingsStatus(registry) });
      publishSettingsStatus(registry);
      // Inert when collection is off, which is the shipped default: `captureTelemetry`
      // returns `disabled` without touching a table.
      observeDaemonStart({
        startupMs,
        schemaUpgraded: databaseMigratedOnOpen(),
        launchMode,
      });
    });
  const where = hasDist
    ? `http://${HOST}:${info.port}`
    : `http://${HOST}:5173 (dev) - API on :${info.port}`;
  console.log(`[mission-control] listening on ${where}`);
});
// `serve` without a `createServer` option is Node's own `http.Server`. Holding idle sockets
// does not hold shutdown: the `server.close()` that `shutdown()` awaits closes idle connections.
holdIdleConnections(server as Server);

async function shutdown(reason?: "duration"): Promise<void> {
  if (shutdownStarted) return;
  shutdownStarted = true;
  stopLiveRun();
  const dispatchDrain = liveRun.drainForShutdown();
  clearInterval(directAnswerScan);
  const shutdownStartedAt = Date.now();
  // Before anything tears a session down, so the departures that follow are attributed to the
  // daemon stopping rather than reported as endings with no known reason.
  //
  // The observer is deliberately NOT detached here. Shutdown is when managed sessions actually
  // leave, and unsubscribing first would drop precisely the `session_remove` events this
  // reason exists to label - leaving a clean exit indistinguishable from a crash in the one
  // case where it is perfectly well known.
  noteDaemonShuttingDown();
  // First: shutdown's own synchronous drains are not stalls worth a capture, and the worker
  // must not be pausing the main thread while it exits.
  const stoppingLoopWatchdog = loopWatchdog?.stop();
  const stoppingHandoffs = stopTerminalEnvironmentHandoffs();
  stopFeatureFlags();
  stopLessonPublication();
  stopAutomatedDeliveries();
  stopPersonDeliveries();
  stopShapingConfig();
  stopShapingSignIns();
  stopUiPlugins();
  registry.voiceRouter?.reset();
  stopDesktopVoice();
  stopDesktopLink();
  stopVoiceState();
  stopUiSkin();
  stopVoiceIndicators();
  stopVoiceNames();
  const stoppingWorkflows = Promise.all([
    localPlanPublication.stop(),
    workflowRouter.stop(),
  ]);
  await stopDatabaseBackups();
  await databaseBackups.stop();
  await stopShaperSignIns();
  stopLedgerFlag();
  stopRemovedWorktrees();
  stopStorageUsage();
  stopSettingsBackups();
  stopPoller();
  stopAgentsShadow();
  stopPrPoller();
  stopInspector();
  stopCostSummaries();
  stopRuntimeMeta();
  stopRetroWorthiness();
  stopAgyQuota();
  stopUsage();
  stopGoalRefiner();
  stopIntentSummaries();
  // Abort Pi model discovery now, then await its TERM-to-KILL cleanup before exiting.
  // Starting the stop before longer subsystem drains ensures the child cannot be left
  // behind if shutdown reaches the explicit process.exit below.
  const stopModelCatalogs = modelCatalogs.stop();
  // Stopping the refiner only stops it STARTING runs; one already in flight is a detached
  // process that outlives us and would go on burning tokens for a card nobody is watching.
  // `claude-cli.ts` hooks `process.exit` for the same reason, but this path calls it
  // explicitly rather than relying on that ordering.
  //
  // Through the REGISTRY rather than one provider's kill: the daemon's background jobs
  // spawn through whichever runner is configured, so a shutdown that only knew how to kill
  // `claude -p` would leave a second provider's children running - which is the shape of
  // leak `killLiveRuns` is required (not optional) on the interface to prevent.
  // Kill before awaiting workflow workers, or a 120s Persona timeout becomes a 120s
  // daemon shutdown.
  killLiveLlmRuns();
  // A running clone's `gh` and `git` are detached from us: stop them and remove the hidden folder
  // they were writing before the process goes.
  const stoppingRepoClones = abortAllRepoClones();
  // The same reason, for dependency claims: a claim may run for hours inside a dispatch nobody
  // awaits, so it is killed here, long before `worktrees.stop()`, and no lease is granted
  // after this point. Startup marks its slot interrupted.
  worktrees.stopClaims();
  // Ask every embedded session's driver to close before we go. An SDK subprocess is OUR
  // child, unlike an agent in a tmux pane that outlives us, so this is the difference
  // between a harness closing its session file cleanly and it being killed mid-turn.
  copilotMemory.stop();
  const stoppingCopilot = copilot.stop();
  const stoppingResidentFallback = residentFallback.stop();
  const stoppingResidentLoop = residentLoop.stop();
  await sessionTransfers.stop();
  afterWorkSkills.stop();
  pendingTurns.stop();
  fileCommentWalkthrough.stop();
  reports.stop();
  stopSystemNotificationFixture?.();
  stopDatabaseBackupNotifications();
  systemNotifications.stop();
  inboxSummaries.stop();
  replies.stop();
  // Before the drivers drain: a stopped SDK child cannot answer the interrupt its driver's
  // stop opens with. Pane agents stay frozen - they outlive us, and quitting is not resuming.
  await pauses.stop();
  // Before the drivers drain, and awaited: a recovery scan already under way must not reopen or
  // relaunch a resident after `stopAll` has closed every session.
  await residentRecovery.stop();
  await dispatchDrain;
  await sdkSessions.stopAll();
  // Runs beside the drains below; awaited before the HTTP server and the database close.
  const stoppingSessionLeftovers = sdkSessions.leftoversStopped;
  // `workflows.stop()` cancels any live check process group and then waits for its attempt to
  // release its provider-authoritative worktree before native maintenance stops.
  await stoppingWorkflows;
  await stoppingRepoClones;
  ensembles.stop();
  away.stop();
  achievements.stop();
  stopHeadlessPruner();
  // Before `worktrees.stop()`, for the reason the workflow engine is: a probe in flight is
  // reading checkouts the allocator is about to reconcile, and one still running past that
  // would report "unreadable" about trees that were healthy when it started.
  stopNativeLeaseNudges();
  stopCleanupAttention();
  await retentionObserver.stop();
  await managedReturns.stop();
  await recovery.stop();
  // Owed closures are durable, so stopping the sweep loses nothing: the next daemon picks up
  // any recurring mission run whose agent it has not yet observed leave.
  await tasks.stop();
  await worktrees.stop();
  stopSkillsReloader();
  stopSessionBundleRelease();
  stopRepoSetupTaskEvents();
  stopTaskSources();
  // Awaited, unlike its siblings: an in-flight tick may be mid-`gh` on a row it has
  // not settled yet, and exiting there would deliver that row again on the next boot.
  await stopWriteback();
  stopPipelines();
  stopSchedules();
  stopSnoozeClock();
  await stoppingResidentLoop;
  await stoppingResidentFallback;
  await stoppingCopilot;
  await residents.stop();
  // Closes the library watcher and cancels the cadence. A pass already in flight is left to
  // finish or be abandoned with the process: every write it makes is an idempotent replace of
  // derived rows, so a half-finished pass costs the next one a re-verify and nothing else.
  archives.stop();
  // Release the idle-sleep assertion while we can still do it gracefully. This releases the
  // assertion only: the operator's saved choice stays, so the next daemon puts it back.
  // `caffeinate`'s own `-w <daemon PID>` covers every exit that never reaches this line, so
  // this is the orderly half of a two-part cleanup, not the only one.
  await keepAwake.stop();
  // Stop taking new export work, commit whatever is captured but unprojected, and release this
  // process's leases. Time-bounded by construction: the local commit gets a budget and the
  // remote flush gets only what is left of it, so an offline exit never waits for a server.
  if (telemetry) await telemetry.stop();
  await stopModelCatalogs;
  await stoppingHandoffs;
  await stoppingLoopWatchdog;
  await stoppingSessionLeftovers;
  // Ends the open-ended requests (event and transcript streams, review long-polls), then bounds
  // the rest. An unbounded close held every desktop quit until the shell gave up on this process.
  // See `http-shutdown.ts`.
  const { forced } = await closeHttpServer(server as Server);
  // No subsystem or request can reach SQLite now. Close it before dropping ownership so a
  // replacement daemon cannot acquire the state home while this process still has an open
  // connection. A crash skips these lines but still closes both descriptors in the kernel.
  workStreams?.dispose();
  closeDb();
  stateOwnership.release();
  // After the last cleanup step, so the figure is the whole shutdown the shell waited for.
  console.log(
    `[mission-control] shutdown finished in ${Date.now() - shutdownStartedAt}ms` +
      (forced ? ` (requests still open after ${HTTP_CLOSE_GRACE_MS}ms were closed)` : ""),
  );
  process.exit(reason === "duration" && process.parentPort ? DAEMON_LIVE_DURATION_EXIT_CODE : 0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

// Request the existing shutdown lifecycle before the Electron shell exits.
process.parentPort?.on("message", ({data}) => {
  if (data?.type === "mission:shutdown") process.emit("SIGTERM");
});
