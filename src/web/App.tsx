import { hibernatedTasks } from "@shared/hibernation.ts";
import { reportCopilotFeatureUse, useCopilotFeatureReports } from "./copilot/feature-use.ts";
import { useFeatureFlagsSettings } from "./useFeatureFlagsSettings.ts";
import { useShapingSettings } from "./useShapingSettings.ts";
import { FeatureFlagsContext } from "./useFeatureFlag.ts";
import { RepoCloneRevisionContext } from "./useCloneJobs.ts";
import { ModelCatalogProvider } from "./model-catalog.tsx";

import { resolveFeatureFlag } from "@shared/feature-flags.ts";
import { availableCardCategory, type WhatsNewCard } from "@shared/whats-new.ts";
import type { Stall } from "@shared/stall.ts";
import { useNow } from "./useNow.ts";
import { anyAwaiting, awaitingSessionIds, keepAwaitingIds, NO_AWAITING_SESSIONS } from "./lib/awaiting.ts";
import { costView } from "./lib/cost-view.ts";
import { RecentlyHeard } from "./components/RecentlyHeard.tsx";
import { HeldReplies } from "./components/HeldReplies.tsx";
import { useVoiceSurface, VoiceCardOutlet, voicePortal } from "./components/VoiceFloatingSurface.tsx";
import { VoiceCardHost, type VoiceMuteFailureNotice } from "./components/VoiceCardHost.tsx";
import { CountdownAnnouncement, type VoiceCardActions } from "./components/VoiceCardView.tsx";
import { launchResident } from "./residents/launch.ts";
import { VoiceIndicator, VoiceWindowProvider } from "./components/VoiceIndicators.tsx";
import {
  VOICE_FLAG,
  VOICE_FORM_FILL_FLAG,
  VOICE_SURFACE_CATEGORIES,
  VOICE_SURFACE_CATEGORY_PRIORITY,
  VOICE_SURFACE_PLACEMENT_FLAG,
  resolveEffectivePlacement,
  resolvedVoicePlacements,
  uniformVoicePlacements,
  voiceCapable,
  voiceCardSurfaceCategory,
  voiceCardsShowCallSigns,
  voiceCardsShowSpokenNames,
  type VoiceInWindowZone,
  type VoiceSurfaceCategory,
  type VoiceSurfacePlacements,
} from "@shared/voice.ts";
import {
  VOICE_FOCUS_PRIORITIES,
  VOICE_MUTE_FAILURE_CARD_ID,
  focusVoiceCardInDocument,
  selectVoiceFocusTarget,
  voiceCardFocusPriority,
  type VoiceFocusCandidate,
  type VoiceFocusHostId,
  type VoiceFocusZone,
} from "@shared/voice-focus-runtime.ts";
import { voiceCardDeadline, type DashboardVoiceCard } from "./lib/voice-card-clock.ts";
import { useVoiceCardOperations } from "./lib/voice-card-operations.ts";
import { useVoiceAwayNotifications } from "./lib/voice-away-notifications.ts";
import { useVoiceStackCollisions, type ActiveInWindowStackDescriptor } from "./lib/voice-stack-collisions.ts";
import { SpeakerOverlay } from "./components/SpeakerOverlay.tsx";
import { SPEAKER_OVERLAY_FLAGS, VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
import { VOICE_INBOX_REPLIES_FLAG, type VoiceReplyItem } from "@shared/voice-replies.ts";
import { replyDraftKey, type InboxReplyControls } from "./components/ReplyCard.tsx";
import { mutedAuthorKeys, replyTarget, reportSession, reportToRead, type ReportItem as AgentReport } from "@shared/reports.ts";
import type { ReportEntryControls } from "./lib/sessionReports.ts";
import { clearReportDraft } from "./lib/reportDrafts.ts";
import { ResidentNamesContext } from "./lib/agent-names.ts";
import { LiveSessionsContext } from "./lib/inbox-subject.ts";
import { voiceReviewEligible } from "@shared/voice-form-inbox.ts";
import { useVoiceNavigation } from "./components/VoiceNavigation.tsx";
import { useVoiceForms } from "./lib/voice-forms.ts";
import { useConversationQuestions, useVoiceOpenCards, VoiceAnswersContext } from "./lib/voice-open-cards.ts";
import { VoiceHintsContext, WakeWordHintContext } from "./lib/agent-names.ts";
import { NO_SPOKEN_NAMES, VoiceRosterContext } from "./lib/voice-roster.ts";
import { sessionCallSign, withCurrentReferenceNames } from "@shared/display-name.ts";

import { isFrozen } from "@shared/pause.ts";
import { taskHasRepository } from "@shared/task.ts";
import { FleetPauseContext, fleetPauseView } from "./lib/fleet-pause.ts";
import { FleetPauseBanner } from "./components/FleetPauseControl.tsx";
import { featureVisit, endFeatureVisit } from "./lib/experience.ts";
import type { FeatureId } from "@shared/telemetry-sources/experience.ts";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  type Session,
  type Task,
} from "@shared/types.ts";
import { agentList } from "@shared/agent.ts";
import { visibleAgentTypes } from "@shared/harness-capabilities.ts";
import {
  activePaneDialog,
  backlogTasks,
  canCycleMode,
  canInterruptSession,
  liveActivity,
  lostTasks,
  provisioningTasks,
  sessionWorkspaceRoot,
} from "@shared/session.ts";
import { subagentActivityLine } from "@shared/subagents.ts";
import { agentLaunchAction } from "@shared/session-launch.ts";
import { sessionTransferUnresolved } from "@shared/session-transfer.ts";
import { api, acknowledgeTelemetryOrganizationNotice, fetchKindWorkflowDefaults, fetchReport, fetchRepos } from "./lib/api.ts";
import { pinnedToShow, placeReport, reportToShow, resolvedReport, type ReportPlacement } from "./lib/report-notification.ts";
import { reportPairSnapshotToken } from "@shared/inbox/report-pairs.ts";
import { markAllReportsRead } from "./lib/report-state.ts";
import { markReplyGroupRead } from "./lib/reply-batch.ts";
import type { ReportItem } from "@shared/reports.ts";
import { beginOperation } from "./lib/operation-context.ts";
import { useEventStream } from "./useEventStream.ts";
import { useVoiceConfig } from "./useVoiceConfig.ts";
import { useAttentionDismissals } from "./useAttentionDismissals.ts";
import { useAttentionSnoozes } from "./useAttentionSnoozes.ts";
import { ACHIEVEMENTS_FLAG_ID, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, COPILOT_FLAG_ID, COST_DASHBOARD_FLAG_ID, EDITABLE_INTENT_FLAG_ID, FOCUSED_INBOX_FLAG_ID, INBOX_SCOUT_REPORTS_FLAG_ID, GEMINI_INTEGRATION_FLAG_ID, HEADLESS_MODE_FLAG_ID, INBOX_LAUNCH_FAILURES_FLAG_ID, INBOX_TITLE_BAR_FLAG_ID, PLUGINS_FLAG_ID, SYSTEM_NOTIFICATIONS_FLAG_ID, TOP_BAR_WORKFLOWS_FLAG_ID, WORKFLOW_INBOX_CARDS_FLAG_ID, WORK_STREAMS_FLAG_ID, WORKFLOWS_V2_FLAG_ID, WORKTREE_CLEANUP_RECOVERY_FLAG_ID, WORKTREES_SPLIT_VIEW_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { WORKTREE_CLEANUP_ANCHOR } from "./lib/worktree-view.ts";
import { WORK_STREAM_COLORS, type WorkStreamSummary } from "@shared/work-stream.ts";
import {
  WORK_STREAM_DEFAULT_FILTER,
  missingWorkStreamMarkerIds,
  resolveFleetWorkStreamFilter,
  restoringMatchesWorkStreamFilter,
  sessionMatchesWorkStreamFilter,
  taskMatchesWorkStreamFilter,
  useWorkStreamsCatalogue,
  type WorkStreamFilter,
} from "./lib/work-streams-catalogue.ts";
import { WorkStreamRail } from "./components/work-streams/WorkStreamRail.tsx";
import { WorkStreamNotices, type WorkStreamNotice } from "./components/work-streams/WorkStreamNotices.tsx";
import { WorkStreamMovePicker } from "./components/work-streams/WorkStreamMovePicker.tsx";
import { WorkStreamsPage } from "./components/work-streams/WorkStreamsPage.tsx";
import { WorkStreamFormModal } from "./components/work-streams/WorkStreamFormModal.tsx";
import { WorkStreamDeleteModal } from "./components/work-streams/WorkStreamDeleteModal.tsx";
import type { WorkStreamsPickerContext } from "./components/work-streams/WorkStreamCombobox.tsx";
import type { TaskSourceReassignHighlight } from "./components/TaskSourcesPanel.tsx";
import type { ScheduleCatalogFilter } from "./lib/schedules.ts";
import { WorkStreamCompleteModal } from "./components/work-streams/WorkStreamCompleteModal.tsx";
import type { ActiveWorkStreamContext } from "./components/layouts/types.ts";
import { AchievementsPage } from "./achievements/AchievementsPage.tsx";
import { achievementsShown } from "@shared/achievements.ts";
import { useChosenPluginScreens } from "./ui-plugins/chosen-screens.ts";
import { pluginBackgroundPages, pluginPages, pluginPageUrl, pluginsTopbarItem } from "./ui-plugins/pages.ts";
import { PluginBackground } from "./ui-plugins/PluginBackground.tsx";
import { PluginBoard, PluginFallbackNotices } from "./ui-plugins/PluginScreens.tsx";
import { PluginsPage } from "./ui-plugins/PluginsPage.tsx";
import { usePluginHost } from "./ui-plugins/usePluginHost.ts";
import { isAchievementsRoute } from "./achievements/telemetry.ts";
import { AchievementCelebrations } from "./achievements/Celebrations.tsx";
import { useAchievements } from "./achievements/store.ts";
import { inboxFigures, type AttentionInput } from "@shared/inbox/index.ts";
import { NO_NEED_YOU_GAPS, needYouGaps, needYouTooltip, titleBarBubbles } from "./lib/inbox-title-bar.ts";
import type { InboxOpen, InboxViewBookmark } from "./lib/inbox-split.ts";
import { setInboxCategory } from "./lib/inbox-categories.ts";
import { fitTopbar, observeTopbar } from "./topbarLadder.ts";
import type { ActionBarHandle } from "./components/ActionBar.tsx";
import type { SessionLaunchersHandle } from "./components/LaunchMenu.tsx";
import type {
  TranscriptFindHandle,
  TranscriptScrollDistance,
} from "./components/TranscriptPanel.tsx";
import { ReviewModal } from "./components/ReviewModal.tsx";
import { requestComposerFocus, subscribeAnyComposerFocus } from "./lib/composer-focus.ts";
import { useVoiceFocusRequests } from "./lib/voice-focus.ts";
import { inboxForConversation, listenForVoiceOpenInbox } from "./lib/voice-open-inbox.ts";
import { canMessage, composerUnavailableSentence, messageBlockReason } from "@shared/pane.ts";
import { ReportDocumentReader } from "./components/ReportDocumentReader.tsx";
import type { ReportPublishState } from "./lib/sessionReports.ts";
import { AttentionInbox, type InboxReportControls, type PinnedReport } from "./components/AttentionInbox.tsx";
import type { SystemAlertControls } from "./components/SystemAlertCard.tsx";
import { isActiveTask } from "@shared/task-status.ts";
import { systemAlertItemId } from "@shared/system-notifications.ts";
import { DispatchLayer, type DispatchWorkStreamsProps } from "./components/DispatchModal.tsx";
import { resolveDispatchOpening, type DispatchRequest } from "./lib/dispatch-mode.ts";
import { newRequestId } from "./lib/request-id.ts";
import { ProductIssueLayer } from "./components/ProductIssueModal.tsx";
import {
  LaunchFailureProvider,
  LaunchFailureToasts,
  ReportLaunchFailureDialog,
  revealLaunchFailure,
  type LaunchFailureControls,
} from "./components/LaunchFailures.tsx";
import { latestLaunchFailure, openLaunchFailureGroups } from "@shared/launch-failure.ts";
import { ResetModal } from "./components/ResetModal.tsx";
import { CompleteModal } from "./components/CompleteModal.tsx";
import { ResidentRestartPromptContext } from "./residents/restart-prompt.ts";
import { KillModal } from "./components/KillModal.tsx";
import { RequeueModal } from "./components/RequeueModal.tsx";
import { ReportPanel } from "./components/ReportPanel.tsx";
import { RecurringMissionsPanel } from "./components/RecurringMissionsPanel.tsx";
import { AwayDigestCard } from "./components/AwayDigestCard.tsx";
import { SETUP_TOURS_ANCHOR } from "@shared/settings-controls.ts";
import { SettingsPage } from "./components/SettingsPage.tsx";
import {
  DEFAULT_SETTINGS_CATEGORY,
  type SettingsCategoryId,
} from "./lib/settings-registry.ts";
import { settingsGearDot } from "./lib/settings-dots.ts";
import { WORKFLOW_LAUNCH_FIX_DOORS } from "./lib/workflow-fix.ts";
import type { WorkflowLaunchFix } from "@shared/workflow.ts";
import type { EnvironmentCheckId } from "@shared/environment-checks.ts";
import { SETUP_REPOSITORY_ANCHORS, setupFamilyFlagOn, setupReadingFlags, setupRowAnchor } from "@shared/setup-catalog.ts";
import { setupReportsNoRepositories } from "@shared/setup-banner.ts";
import { ShipLogPage } from "./components/ShipLogPage.tsx";
import { ScoutsPage } from "./components/scouts/ScoutsPage.tsx";
import { LineStageDock, LineStrip, type LineDockProps } from "./components/LineStrip.tsx";
import { ReviewDrawer } from "./components/line/ReviewDrawer.tsx";
import { DecideDrawer } from "./components/line/DecideDrawer.tsx";
import { IntakeDrawer } from "./components/line/IntakeDrawer.tsx";
import { BacklogDrawer } from "./components/line/BacklogDrawer.tsx";
import { ShippedDrawer } from "./components/line/ShippedDrawer.tsx";
import { LINE_STAGE_TARGETS } from "./lib/line-targets.ts";
import { nextLineDrawer, type LineDrawerStage } from "./lib/line-drawer.ts";
import type { LineStageId } from "@shared/line.ts";
import { Tooltip } from "./components/Tooltip.tsx";
import { FirstRunFleetActions } from "./components/FirstRunFleetActions.tsx";
import { Topbar } from "./components/Topbar.tsx";
import { ConsoleView } from "./components/layouts/ConsoleView.tsx";
import { ManagedEpisodeHistory, useManagedEpisodeHistory } from "./components/ManagedEpisodeHistory.tsx";
import { BoardView } from "./components/layouts/BoardView.tsx";
import type {
  SessionViewProps,
  WorkflowDisclosureHandle,
} from "./components/layouts/types.ts";
import { dropMessageDrafts } from "./lib/drafts.ts";
import { dropHistory } from "./lib/transcript-history.ts";
import { useNotifier } from "./useNotifier.ts";
import { useForeman } from "./useForeman.ts";
import { providerModelDefault } from "@shared/model.ts";
import { useCost } from "./useCost.ts";
import { useLlm } from "./useLlm.ts";
import { useAlertSettings } from "./lib/alertSettings.ts";
import { useAwayMode } from "./lib/awayMode.ts";
import { workflowNeedYou } from "@shared/inbox/figures.ts";
import { workflowInboxRows } from "@shared/inbox/fold.ts";
import { sessionActionFitsEngine, workflowRunParkedOnSession } from "@shared/workflow.ts";
import { workflowActivityTotals } from "@shared/workflow-activity.ts";
import { useStalls } from "./lib/stalls.ts";
import { workflowOffered } from "@shared/workflow-v2/doors.ts";
import { enginesShown } from "./workflows/pickable.ts";
import { inboxStalls, NO_STALLED_DRAWN, stalledSessions } from "./lib/stalled.ts";
import { cardRunSession } from "./lib/run-session.ts";
import { detailLayer, useLayoutMode, type LayoutMode } from "./lib/layout.ts";
import { lineChoice, toggleLineDensity, useLineDensity } from "./lib/line-density.ts";
import { toggleSessionRail } from "./lib/session-rail.ts";
import { idleRailFocusFallback, idleRailSections, type IdleRailSections } from "./lib/idle-rail-sections.ts";
import { moveSelection, type ArrowKey } from "./lib/layoutNav.ts";
import { conversationReveal } from "./lib/conversationReveal.ts";
import { orderSessions, stalledInOrder } from "./lib/fleet-order.ts";
import { useDisplayItems } from "./lib/board-card.ts";
import { isTopbarItemShown, PAGE_SEGMENTS, useTopbarLayout } from "./lib/topbar-items.ts";
import {
  assignCardShortcuts,
  cardShortcutTarget,
  NO_CARD_SHORTCUTS,
} from "./lib/card-shortcuts.ts";
import {
  refreshAnnouncedTours,
  uiConfig,
  uiConfigHydrated,
  updateUiConfig,
  useUiConfig,
  useUiConfigHydrated,
} from "./lib/uiConfig.ts";
import { hiddenSessionIds, useRepoCollapsed } from "./lib/repo-collapse.ts";
import { collapsedColumnSessionIds, setColumnWidth } from "./lib/column-width.ts";
import { reviewChordTarget } from "./lib/review-shortcut.ts";
import { HeldSessionsContext, heldSessionIds, ownBindingBySession } from "./lib/held.ts";
import { UnstartedWorkflowsContext, unstartedBySession } from "./lib/workflow-unstarted.ts";
import { InboxReplyBoxesContext, withInboxReplyBox } from "./lib/inbox-reply-boxes.ts";
import { foldAttention, foldWhileDismissalsUnknown, launchFailureItemId, stallDismissalKey } from "./lib/attention.ts";
import { snoozedQuestions } from "./lib/review-snooze.ts";
import {
  useKeybindings,
  chordFromEvent,
  chordHasCommandModifier,
  chordUsesFunctionKey,
  chordYieldsToSelection,
  isTypingTarget,
  residentShortcutIndex,
} from "./lib/keybindings.ts";
import type { ActionId } from "./lib/keybindings.ts";
import { canRenameSession, stateDisplay } from "./lib/format.ts";
import { matchesRestoringFilter, matchesSessionFilter } from "./lib/fleet-filter.ts";
import { matchesBacklogSearch } from "./lib/backlog-filter.ts";
import { autopilotGate, type BacklogTrustView } from "./lib/backlog-copy.ts";
import { clearInterrupting, markInterrupting } from "./lib/interrupting.ts";
import {
  OverlayHost,
  OverlayRegistration,
  OVERLAY_IDS,
  useOverlayHost,
} from "./components/Overlay.tsx";
import { FileWindow } from "./components/FileWindow.tsx";
import { FilePicker } from "./components/FilePicker.tsx";
import { useSessionFilesStore, type FileSelectOptions } from "./lib/sessionFiles.ts";
import { workspaceFileTarget } from "./lib/workspaceLinks.ts";
import { WorkflowRuns } from "./workflows/WorkflowRuns.tsx";
import { EnsembleRuns } from "./workflows/EnsembleRuns.tsx";
import {
  pageShortcutRoute,
  parseMissionRoute,
  pipelineRunRoute,
  useWorkflowRoute,
} from "./workflows/useWorkflowRoute.ts";
import type { LibrarySurface, MissionRoute } from "./workflows/useWorkflowRoute.ts";
import { PipelineRuns } from "./pipelines/PipelineRuns.tsx";
import { RunsKindTabs, type RunsKind } from "./pipelines/RunsKindTabs.tsx";
import { pipelineRunKeyOf, type PipelineRun } from "@shared/pipeline.ts";
import { CONDUCTOR_INTEGRATION_ENABLED } from "@shared/conductor-integration.ts";
import { LibraryPage } from "./library/LibraryPage.tsx";
import type { EnsembleStrategyId } from "@shared/ensemble.ts";
import { NO_MISTAKES_REVIEW_WORKFLOW_ID } from "@shared/builtin-workflow.ts";
import { PersonaLibrary } from "./workflows/PersonaLibrary.tsx";
import { personaDriftSurface, usePersonaDrift } from "./workflows/usePersonaDrift.ts";
import { SessionActionLibrary } from "./workflows/SessionActionLibrary.tsx";
import { CommandLibrary } from "./workflows/CommandLibrary.tsx";
import { WorkflowLibrary } from "./workflows/WorkflowLibrary.tsx";
import { AppPageShell } from "./components/AppPageShell.tsx";
import { readPracticeReturn, savePracticeReturn, usePracticeClosure, type PracticeReturn } from "./lib/voice-practice-entry.ts";
import { VoicePracticePage } from "./components/VoicePracticePage.tsx";
import { isVoicePracticeTask } from "@shared/voice-practice.ts";
import { ExecutionPage } from "./workflows/ExecutionPage.tsx";
import { ResidentsPage } from "./residents/ResidentsPage.tsx";
import { SIDEKICK_PROFILE_ID, isBuiltinResidentProfileId, isSystemResident } from "@shared/residents.ts";
import { CopilotConsole, copilotAskNotRunning } from "./copilot/CopilotConsole.tsx";
import { CopilotHighlight, showCopilotHighlight } from "./copilot/CopilotHighlight.tsx";
import { reportCopilotShow, runCopilotShow, useCopilotShowEvents, waitForElement } from "./copilot/show.ts";
import { dispatchCopilotLayout, dispatchCopilotSession, openCopilotConsole } from "./copilot/store.ts";
import { pinnedResidentSessions, residentMarksBySession, residentMarkTitle, residentReplacementsBySession } from "./residents/marker.ts";
import { ResidentsDrawer, ResidentsEdgeTab, defaultResidentSelection, matchesResidentDrawerFilter, residentDrawerEntries, residentDrawerGroups, residentEntryAmber } from "./residents/ResidentsDrawer.tsx";
import type { ResidentLoopFeedback } from "./residents/ResidentLoopControls.tsx";
import { RESIDENT_LOOP_CONTROLS_LABEL, residentLoopActions, residentLoopSearchFields, residentMarkOnCall } from "./residents/loop-presentation.ts";
import { RESIDENT_VISITOR_NOTE } from "./residents/ResidentVisitorCard.tsx";
import { CleanupResults } from "./components/CleanupResults.tsx";
import { CleanupContext, CleanupSnoozesContext } from "./components/CleanupCases.tsx";
import { AttentionDismissalsContext, PausedResidentsContext, asQuestionAgent, pausedResidentSessionIds, selectSessionModalReviews } from "./lib/async-questions.ts";
import { useResidentLaunches } from "./residents/useResidentLaunches.ts";
import { detailSessionLookup, residentPlacement as placeResidents, unnumberedResidents } from "./lib/resident-placement.ts";
import { WorkflowConfirmModal } from "./workflows/WorkflowConfirmModal.tsx";
import {
  WorkflowBindingDialogHost,
  type WorkflowBindingTarget,
} from "./workflows/WorkflowBindingDialog.tsx";
import { Palette } from "./components/Palette.tsx";
import { ContextMenuHost, type ContextMenuHandle } from "./components/ContextMenu.tsx";
import type { PaletteStores, PaletteTarget } from "./lib/palette-index.ts";
import { buildSettingsBindings } from "./lib/settings-search.ts";
import { useRichText } from "./lib/rich-text.ts";
import { useDesktopUpdates } from "./useDesktopUpdates.ts";
import { useUpdateDialog } from "./useUpdateDialog.ts";
import { UpdateBanner } from "./components/UpdateBanner.tsx";
import { UpdateDialog } from "./components/UpdateDialog.tsx";
import { SettingsRestoredBanner } from "./components/SettingsRestoredBanner.tsx";
import { WhatsNew } from "./components/WhatsNew.tsx";
import { SetupBanner } from "./components/SetupBanner.tsx";
import { ShaperSignInLapseBanner } from "./components/ShaperSignInLapseBanner.tsx";
import { StorageBanner, useStorageNotifications } from "./components/StorageBanner.tsx";
import { OrganizationTelemetryNotice } from "./components/OrganizationTelemetryNotice.tsx";
import { useSetupChecks } from "./useSetupChecks.ts";
import { ShaperSignInProvider } from "./useShaperSignIn.ts";
import { ShapingRunAllProvider } from "./useShapingRunAll.ts";
import { shapingSetupKey } from "./lib/shaping-sign-ins.ts";
import { useGuidedDispatch } from "./lib/guided-dispatch.ts";
import { activateDeleteShortcut, deleteShortcutMatchesChord } from "./lib/delete-shortcut.ts";
import { GuidedTourController } from "./tour/GuidedTourController.tsx";
import { OperatorNamePrompt } from "./components/OperatorName.tsx";
import { TourPicker } from "./components/TourPicker.tsx";
import { TourPreferenceNotice } from "./components/TourPreferenceNotice.tsx";
import { tourCatalog } from "./tour/catalog.ts";
import {
  pendingTourAnnouncement,
  recordTourAnnouncements,
  startupTourDecision,
  withOwedAnnouncements,
  announcementAwaitsFlags,
} from "./tour/startup.ts";
import {
  oweAnnouncement,
  owedAnnouncementsMark,
  readOwedAnnouncements,
  settleOwedAnnouncements,
} from "./tour/owed-announcements.ts";
import { isPageTour, type GuidedTourId, type TourEnding, type TourId } from "./tour/contracts.ts";
import { tourClosed, tourOpened } from "./achievements/tour-signal.ts";
import { TOUR_DEFINITIONS } from "./tour/definitions.ts";
import { availableTourEntries, PREVIEW_TOURS, tourEntry } from "./tour/entries.ts";
import {
  SEE_WORK_TOUR,
  type SeeWorkTourNavigation,
  type SeeWorkTourRuntime,
} from "./tour/tours/see-work.ts";
import {
  LIBRARY_TOUR,
  LIBRARY_TOUR_COMMAND_SLOT,
  selectLibraryTourRun,
  type LibraryTourNavigation,
  type LibraryTourRun,
  type LibraryTourRuntime,
} from "./tour/tours/library.ts";
import {
  WORKFLOWS_TOUR,
  selectWorkflowsTourSession,
  type WorkflowsTourNavigation,
  type WorkflowsTourRun,
  type WorkflowsTourRuntime,
} from "./tour/tours/workflows.ts";
import { SETUP_TOUR, type SetupTourNavigation } from "./tour/tours/setup.ts";
import {
  RESIDENTS_TOUR,
  selectResidentsTourProfile,
  type ResidentsTourNavigation,
  type ResidentsTourRuntime,
} from "./tour/tours/residents.ts";
import { createTourTargetRegistry, type TourTargetId } from "./tour/target-registry.ts";
import { TourTargetHost, useOwnedTourTargetRef } from "./tour/target-context.tsx";
import {
  captureFocusBookmark,
  restoreFocusBookmark,
  type FocusBookmark,
} from "./tour/focus-containment.ts";

/**
 * The chords that act through the selected session's action bar, and the method each
 * one calls on it.
 *
 * A table rather than a chain of `else if`s because the board has to be able to NAME the
 * action it is deferring, not just perform it: its overview draws no action bar, so the
 * chord opens the drill-in first and the bar that mounts with it runs this. A sixth entry
 * is a row here; nothing else changes.
 */
const BAR_ACTIONS: readonly (readonly [ActionId, keyof ActionBarHandle])[] = [
  ["send", "startSend"],
  ["focus", "focusPane"],
  ["handoff", "handoff"],
  ["queue", "toggleQueue"],
  ["mode", "cycleMode"],
  ["interrupt", "requestInterrupt"],
  ["requeue", "requestRequeue"],
  ["complete", "requestComplete"],
  ["kill", "requestKill"],
];

/** The two conversation-toolbar controls driven by selection shortcuts. */
const LAUNCHER_ACTIONS: readonly (
  readonly [ActionId, keyof SessionLaunchersHandle]
)[] = [
  ["terminal", "openTerminal"],
  ["agent", "openAgent"],
];

/**
 * What the worst-of settings dot on the gear is telling you, so its meaning reaches the
 * button's tooltip and label rather than living in the colour alone.
 */
function gearDotPhrase(tone: ReturnType<typeof settingsGearDot>): string | null {
  switch (tone) {
    case "failing":
      return "a task source failed its last sweep";
    case "armed":
      return "YOLO mode is armed";
    case "live":
      return "GitHub Inspector is live";
    // Foreman's purple never reaches the gear; the gear ranks only settingsStatus facts.
    case "foreman":
    case "neutral":
    case null:
      return null;
  }
}

/**
 * Everything a tour moves and therefore owes back.
 *
 * The complete `MissionRoute` is the authority - it already carries the Library shelf and the
 * asset a surface has open - so a tour that navigates anywhere is restored by replaying one
 * value rather than by a per-tour list of fields to put back.
 */
interface TourSnapshot {
  route: MissionRoute;
  layout: LayoutMode;
  selectedId: string | null;
  boardOpen: boolean;
  filter: string;
  lineDrawer: LineDrawerStage | null;
}

/** The one active tour run. Which tour it is lives in `tourId`, never in a second state slot. */
interface TourRun {
  id: string;
  tourId: GuidedTourId;
  snapshot: TourSnapshot;
  /** A resource the starting tour picked out for itself, such as a session to open on. */
  sessionId: string | null;
  focus: FocusBookmark;
}

/**
 * What App supplies for one tour.
 *
 * `mount` is a plain factory rather than a runtime/navigator pair so each tour keeps its own
 * `Runtime` and `Navigation` types all the way to the controller. Generic tour code holds a
 * `TourBinding` without ever naming a concrete tour, and without a cast that would let a
 * definition meet a runtime it was not written against.
 */
interface TourBinding {
  /** The task this run created, so its task-scoped targets can pick their one owner. */
  activeTaskId: string | null;
  /** The run this tour singled out, so its run-scoped targets can pick their one owner. */
  activeRunId: string | null;
  /** Reclaim everything the run created. Throwing leaves the run installed and retryable. */
  cleanup: () => Promise<void>;
  /** Null while this tour is not ready to be driven yet. */
  mount: (props: { isTop: boolean; onFinish: (how: TourEnding) => Promise<void> }) => React.JSX.Element | null;
}

/** Shown in place of a disabled voice card. One object, so effects keyed on `route` hold still. */
const VOICE_DISABLED_ROUTE: MissionRoute = { page: "fleet" };
/** The part of a key press the shortcuts read, so one a plugin passes on takes the same path. */
type ShortcutKey = Pick<KeyboardEvent,
  "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "repeat" | "target" | "defaultPrevented" | "preventDefault">;

type ResolvedVoiceHost =
  | { desiredHost: VoiceFocusHostId; host: "floating-pill" }
  | { desiredHost: VoiceFocusHostId; host: "floating-popover" }
  | { desiredHost: VoiceFocusHostId; host: "dashboard"; zone: VoiceInWindowZone };

function resolveVoiceCategoryHosts(
  placements: VoiceSurfacePlacements,
  desktopFloating: boolean,
  roots: { pill: HTMLElement | null; popover: HTMLElement | null },
): Record<VoiceSurfaceCategory, ResolvedVoiceHost> {
  const hosts = {} as Record<VoiceSurfaceCategory, ResolvedVoiceHost>;
  for (const category of VOICE_SURFACE_CATEGORIES) {
    const placement = placements[category];
    const effective = resolveEffectivePlacement(placement, desktopFloating);
    if (effective.kind === "floating") {
      const desiredHost: VoiceFocusHostId = effective.surface === "pill" ? "floating-pill" : "floating-popover";
      if (effective.surface === "pill" && roots.pill) {
        hosts[category] = { desiredHost, host: "floating-pill" };
      } else if (effective.surface === "popover" && roots.popover) {
        hosts[category] = { desiredHost, host: "floating-popover" };
      } else {
        const fallback = resolveEffectivePlacement(placement, false);
        hosts[category] = {
          desiredHost,
          host: "dashboard",
          zone: fallback.kind === "in-window" ? fallback.zone : "top-center",
        };
      }
    } else {
      hosts[category] = { desiredHost: "dashboard", host: "dashboard", zone: effective.zone };
    }
  }
  return hosts;
}

export function App(): React.JSX.Element {
  const desktopUpdates = useDesktopUpdates();
  // The updater's own questions. The banner reports state the operator can act on at their
  // leisure; this is the shell asking one it is waiting on an answer to.
  const updateDialog = useUpdateDialog();
  const {
    sessions: streamSessions,
    restoringSessions,
    reviews,
    reports,
    reportMutes,
    voiceReplies,
    replyMutes,
    voiceReplyDeliveryFailures,
    inboxReplySummaries,
    inboxReplySummaryReasons,
    tasks: streamTasks,
    personas,
    sessionActions: streamSessionActions,
    workflowCommands,
    workflowSummaries,
    workflowRunSummaries: workflowRuns,
    workflowBindingSummaries,
    ensembleSummaries,
    pipelineRuns,
    pipelineCommissions,
    fileCommentThreads,
    fileCommentReviews,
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
    voiceCards, voiceAnswers, openVoiceQuestion, consumeVoiceQuestion, voiceWindowId, daemonClockSample,
    fadingVoiceCards,
    setVoiceCardRetention,
    dismissVoiceCard,
    acknowledgeVoiceMode,
    settingsStatus,
    keepAwakeStatus,
    pauseState,
    storageHealth,
    harnessesRevision,
    worktreesRevision,
    worktreeCleanupAttention,
    systemNotifications,
    repoCloneRevision,
    storageConfigRevision,
    attentionDismissalsRevision,
    // One counter, bumped per reconciled batch of archives and once per reconnect. It is
    // how the Scouts page learns to refetch its current window without the browser polling
    // and without unbounded history entering the SSE snapshot.
    archivesRevision,
    settingsRestoreNotice,
    schedules,
    residentProfiles,
    residentRuns,
    connected,
    hasSnapshot,
    hasLiveSnapshot,
    sessionTransfers,
    latestSessionTransfer,
    workStreams,
    workStreamsPagesRevision,
    latestWorkStreamAutoReopen,
  } = useEventStream();
  // Copilot, the system resident, runs out of sight: its sessions and tasks, live or ended, are
  // left out of fleet surfaces and fleet-derived Inbox rows. The Inbox uses `streamSessions`
  // to join questions, required dialogs and live reply targets, including Copilot.
  // The mark is the task's own (`Task.systemResident`), so it outlives the run.
  const systemResidentTaskIds = useMemo(
    () => new Set(streamTasks.filter((task) => task.systemResident).map((task) => task.id)),
    [streamTasks],
  );
  const sessions = useMemo(
    () => systemResidentTaskIds.size === 0
      ? streamSessions
      : streamSessions.filter((session) => !(session.task && systemResidentTaskIds.has(session.task.id))),
    [streamSessions, systemResidentTaskIds],
  );
  const tasks = useMemo(
    () => systemResidentTaskIds.size === 0 ? streamTasks : streamTasks.filter((task) => !systemResidentTaskIds.has(task.id)),
    [streamTasks, systemResidentTaskIds],
  );
  const [workflowDirty, setWorkflowDirty] = useState(false);
  const { route: requestedRoute, navigate, replace, pendingRoute, confirmPending, cancelPending } =
    useWorkflowRoute(workflowDirty);
  const spokenNames = resolveFeatureFlag(VOICE_FLAG, featureFlags);
  // Voice replies in the inbox: effective only with Voice addressing and spoken announcements on.
  const announcementsOn = spokenNames && resolveFeatureFlag(VOICE_SPOKEN_REPLIES_FLAG, featureFlags);
  const repliesOn = announcementsOn && resolveFeatureFlag(VOICE_INBOX_REPLIES_FLAG, featureFlags);
  const speakerOverlayOn = spokenNames && SPEAKER_OVERLAY_FLAGS.every(id => resolveFeatureFlag(id, featureFlags));
  // The initial flag defaults precede the snapshot, including on an enabled shell deep link.
  // A practice deep link can still explain how to turn Voice back on.
  const disabledVoiceRoute = requestedRoute.page === "voice-card" && hasSnapshot && !spokenNames;
  // The Achievements page exists only while its preview flag is on, decided live rather than by
  // the parser. Before the first snapshot the flag is unknown, so the page slot stays empty
  // instead of redirecting a kept link away.
  const workflowsV2On = resolveFeatureFlag(WORKFLOWS_V2_FLAG_ID, featureFlags);
  // An action only V2 workflows can run says nothing to somebody who doesn't have them.
  const showsV2 = enginesShown(workflowsV2On, workflowSummaries);
  const openedAssetId = requestedRoute.page === "library" ? requestedRoute.assetId : undefined;
  // With the preview off, a V2 built-in that a kind of task uses stays listed, as the daemon lists it.
  const [kindWorkflowIds, setKindWorkflowIds] = useState<readonly (string | null | undefined)[]>([]);
  const readsKindWorkflows = requestedRoute.page === "library" && hasSnapshot && !workflowsV2On;
  useEffect(() => {
    if (!readsKindWorkflows) return;
    let current = true;
    void fetchKindWorkflowDefaults().then((defaults) => {
      if (current && defaults) setKindWorkflowIds(Object.values(defaults.kindWorkflowDefaults));
    });
    return () => { current = false; };
  }, [readsKindWorkflows]);
  const libraryWorkflows = useMemo(
    () => workflowSummaries.filter((workflow) => workflowOffered(workflow, workflowsV2On, [openedAssetId, ...kindWorkflowIds])),
    [kindWorkflowIds, openedAssetId, workflowSummaries, workflowsV2On],
  );
  const sessionActions = useMemo(
    () => showsV2 ? streamSessionActions : streamSessionActions.filter((action) => sessionActionFitsEngine(action, "v1")),
    [streamSessionActions, showsV2],
  );
  const achievementsFlag = resolveFeatureFlag(ACHIEVEMENTS_FLAG_ID, featureFlags);
  const worktreesSplitView = resolveFeatureFlag(WORKTREES_SPLIT_VIEW_FLAG_ID, featureFlags);
  const workStreamsOn = resolveFeatureFlag(WORK_STREAMS_FLAG_ID, featureFlags);
  const costDashboardOn = resolveFeatureFlag(COST_DASHBOARD_FLAG_ID, featureFlags);
  const disabledAchievementsRoute = requestedRoute.page === "achievements" && hasSnapshot && !achievementsFlag;
  const disabledWorkStreamsRoute = requestedRoute.page === "work-streams" && hasSnapshot && !workStreamsOn;
  const pluginsOn = resolveFeatureFlag(PLUGINS_FLAG_ID, featureFlags);
  const pluginScreens = useMemo(() => (pluginsOn ? pluginPages(uiPlugins) : []), [pluginsOn, uiPlugins]);
  const pluginBackgrounds = useMemo(() => (pluginsOn ? pluginBackgroundPages(uiPlugins) : []), [pluginsOn, uiPlugins]);
  const disabledPluginsRoute = requestedRoute.page === "plugins" && hasSnapshot && !pluginsOn;
  const route = disabledVoiceRoute || disabledAchievementsRoute || disabledWorkStreamsRoute || disabledPluginsRoute ? VOICE_DISABLED_ROUTE : requestedRoute;
  // A successful acknowledgment can remove the card via SSE before its HTTP response.
  const currentRoute = useRef(route);
  useLayoutEffect(() => { currentRoute.current = route; }, [route]);
  // A flag frame can precede the HTTP response but still be waiting for React to render.
  const confirmedFlags = useRef(featureFlags);
  useLayoutEffect(() => subscribeFeatureFlags(config => {
    confirmedFlags.current = config;
  }), [subscribeFeatureFlags]);
  function canOpenCardShortcut(card: WhatsNewCard, category: SettingsCategoryId) {
    return currentRoute.current === route && parseMissionRoute(window.location.hash).page === "fleet"
      && hasLiveSnapshot() && availableCardCategory(card, confirmedFlags.current) === category;
  }
  useEffect(() => {
    if (disabledVoiceRoute || disabledAchievementsRoute || disabledWorkStreamsRoute || disabledPluginsRoute) {
      replace({ page: "fleet" });
    } else if (
      requestedRoute.page === "fleet" &&
      requestedRoute.stream &&
      hasSnapshot &&
      !workStreamsOn
    ) {
      replace({
        page: "fleet",
        ...(requestedRoute.session
          ? { session: requestedRoute.session }
          : requestedRoute.task
            ? { task: requestedRoute.task }
            : {}),
      });
    }
  }, [
    disabledVoiceRoute,
    disabledAchievementsRoute,
    disabledWorkStreamsRoute,
    disabledPluginsRoute,
    requestedRoute,
    hasSnapshot,
    workStreamsOn,
    replace,
  ]);

  // Work streams client catalogue, URL filter resolution, notices, and modals (Phase 2).
  const workStreamsCatalogue = useWorkStreamsCatalogue(
    workStreamsOn,
    workStreams,
    workStreamsPagesRevision,
  );
  const [workStreamNotices, setWorkStreamNotices] = useState<WorkStreamNotice[]>([]);
  const dismissWorkStreamNotice = useCallback((id: string) => {
    setWorkStreamNotices((prev) => prev.filter((n) => n.id !== id));
  }, []);
  const pushWorkStreamNotice = useCallback((notice: WorkStreamNotice) => {
    setWorkStreamNotices((prev) => [
      ...prev.filter((n) => n.id !== notice.id),
      notice,
    ]);
  }, []);
  const [wsFormModal, setWsFormModal] = useState<
    | { mode: "create" }
    | { mode: "edit"; stream: WorkStreamSummary }
    | null
  >(null);
  const [wsDeleteModal, setWsDeleteModal] = useState<WorkStreamSummary | null>(null);
  const [wsCompleteModal, setWsCompleteModal] = useState<WorkStreamSummary | null>(null);
  const [wsMovePicker, setWsMovePicker] = useState<{
    taskIds: string[];
    currentStreamId: string | null | "mixed";
    anchor: { x: number; y: number };
  } | null>(null);
  const [wsMoveBusy, setWsMoveBusy] = useState(false);
  const [wsMoveError, setWsMoveError] = useState<string | null>(null);

  const openMoveWorkStreamPicker = useCallback(
    (req: {
      taskIds: string[];
      currentStreamId: string | null | "mixed";
      anchor: { x: number; y: number };
    }) => {
      setWsMoveError(null);
      setWsMovePicker(req);
    },
    [],
  );

  const selectFleetWorkStreamFilter = useCallback(
    (next: WorkStreamFilter) => {
      if (next === "all") navigate({ page: "fleet" });
      else navigate({ page: "fleet", stream: next });
    },
    [navigate],
  );

  const routeStreamParam = route.page === "fleet" ? route.stream : undefined;
  const workStreamResolution = useMemo(
    () =>
      resolveFleetWorkStreamFilter({
        streamParam: routeStreamParam,
        enabled: workStreamsOn,
        hasSnapshot,
        snapshot: workStreams,
        openStreams: workStreamsCatalogue.openStreams,
        archivedStreams: workStreamsCatalogue.archivedStreams,
        probedDetails: workStreamsCatalogue.probedDetails,
      }),
    [
      routeStreamParam,
      workStreamsOn,
      hasSnapshot,
      workStreams,
      workStreamsCatalogue.openStreams,
      workStreamsCatalogue.archivedStreams,
      workStreamsCatalogue.probedDetails,
    ],
  );

  const { ensureStreamDetail, probedDetails: workStreamProbedMap } = workStreamsCatalogue;
  // Probe off-page stream ids and load touched repos for the active filtered stream.
  // Never auto-retry already-probed (including failed) streams; explicit retry passes `{ force: true }`.
  useEffect(() => {
    if (!workStreamsOn) return;
    if (workStreamResolution.kind === "pending" && workStreamResolution.needsProbe) {
      void ensureStreamDetail(workStreamResolution.streamId);
    } else if (
      workStreamResolution.kind === "stream" &&
      workStreamResolution.touchedRepos === null &&
      workStreamResolution.stream.firstTaskAt !== null &&
      !workStreamProbedMap.has(workStreamResolution.stream.id)
    ) {
      void ensureStreamDetail(workStreamResolution.stream.id);
    }
  }, [workStreamsOn, workStreamResolution, workStreamProbedMap, ensureStreamDetail]);

  // Fallback to All streams with View 20 notice when an archived, deleted, or invalid `?stream=` link is visited.
  const routeSession = route.page === "fleet" ? route.session : undefined;
  const routeTask = route.page === "fleet" ? route.task : undefined;
  useEffect(() => {
    if (!workStreamsOn || route.page !== "fleet") return;
    if (workStreamResolution.kind !== "fallback") return;
    if (workStreamResolution.reason === "archived") {
      pushWorkStreamNotice({
        id: `archived:${workStreamResolution.streamId}`,
        kind: "archived",
        streamId: workStreamResolution.streamId,
        streamName: workStreamResolution.streamName,
        streamColor: workStreamResolution.streamColor,
      });
    } else {
      pushWorkStreamNotice({
        id: `not_found:${workStreamResolution.streamId}`,
        kind: "not_found",
        streamId: workStreamResolution.streamId,
      });
    }
    replace({
      page: "fleet",
      ...(routeSession
        ? { session: routeSession }
        : routeTask
          ? { task: routeTask }
          : {}),
    });
  }, [workStreamsOn, route.page, routeSession, routeTask, workStreamResolution, pushWorkStreamNotice, replace]);

  // Surface one-time live auto-reopen notices (View 19 Option A).
  const seenAutoReopenRef = useRef<typeof latestWorkStreamAutoReopen>(null);
  useEffect(() => {
    if (!workStreamsOn || !latestWorkStreamAutoReopen) return;
    if (latestWorkStreamAutoReopen === seenAutoReopenRef.current) return;
    seenAutoReopenRef.current = latestWorkStreamAutoReopen;
    const summary = workStreamsCatalogue.byId.get(latestWorkStreamAutoReopen.streamId);
    pushWorkStreamNotice({
      id: `reopen:${latestWorkStreamAutoReopen.streamId}:${latestWorkStreamAutoReopen.taskId}`,
      kind: "reopen",
      streamId: latestWorkStreamAutoReopen.streamId,
      streamName: latestWorkStreamAutoReopen.streamName,
      streamColor: summary?.color ?? WORK_STREAM_COLORS[0],
      message: latestWorkStreamAutoReopen.message,
    });
  }, [workStreamsOn, latestWorkStreamAutoReopen, workStreamsCatalogue.byId, pushWorkStreamNotice]);

  // Clear open work-stream modals/notices if the preview flag is turned off live.
  useEffect(() => {
    if (workStreamsOn) return;
    setWsFormModal(null);
    setWsDeleteModal(null);
    setWsCompleteModal(null);
    setWsMovePicker(null);
    setWorkStreamNotices([]);
  }, [workStreamsOn]);

  const activeWorkStreamFilter: WorkStreamFilter =
    workStreamResolution.kind === "default"
      ? WORK_STREAM_DEFAULT_FILTER
      : workStreamResolution.kind === "stream"
        ? workStreamResolution.stream.id
        : "all";
  const activeWorkStreamName =
    workStreamResolution.kind === "default"
      ? "Default"
      : workStreamResolution.kind === "stream"
        ? workStreamResolution.stream.name
        : null;
  const tasksById = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  // The ✦ glyph and the palette row: the flag is on and Settings > Achievements has not turned
  // achievements off.
  const achievementsOn = achievementsShown(achievementsFlag, useUiConfig().achievementsEnabled);
  const [alertSettings, updateAlerts] = useAlertSettings();
  // Achievement lines waiting for a "While you were away" card are read even by a dashboard that
  // never saw the return (opened later, or after a restart).
  const awayDigestWaiting = useAchievements().view?.awayDigestWaiting ?? false;
  // The standalone voice card never draws the digest card, so it leaves the claim to a dashboard.
  const { away, setAway, digest, dismissDigest, digestShown, buffered, returning: returningFromAway } =
    useAwayMode(awayDigestWaiting, route.page !== "voice-card");
  // Stalls come from the daemon (only it has the clock), but only the browser can
  // raise a notification - so they are polled back in here to give the `stuck` alert
  // a delivery path instead of leaving it to the return digest.
  const { reported: reportedStalls, current: stalls } = useStalls(sessions, hasSnapshot ? workflowRuns : undefined);
  // The unstarted-workflow facts by session, for the bind chip and dialog. Read from the stalls
  // before any dismissal: dismissing the inbox row hides the row, not the chip's state.
  const unstartedWorkflows = useMemo(() => unstartedBySession(stalls), [stalls]);
  // Alert titles name an agent by the one naming rule, which reads the resident runs; the
  // daemon's Away watcher passes them too.
  // The runs as the naming rule reads them: each with its profile's current reference name, the
  // name the operator says to it (`withCurrentReferenceNames`).
  const residentNames = useMemo(
    () => withCurrentReferenceNames(residentRuns, residentProfiles),
    [residentRuns, residentProfiles],
  );
  // Call signs and reference names are voice's names: they name an agent only while it is on.
  const focusedInbox = resolveFeatureFlag(FOCUSED_INBOX_FLAG_ID, featureFlags);
  // Read while Settings > Voice, Settings > Inbox (under Focused Inbox), or voice practice is open.
  const voiceConfig = useVoiceConfig(
    spokenNames
    && ((route.page === "settings" && (route.category === "voice" || (focusedInbox && route.category === "inbox")))
      || (hasSnapshot && route.page === "voice-practice")),
  );
  // Muted report authors: left out of the fold and its to read figure, and never notified.
  const mutedReportAuthors = useMemo(() => mutedAuthorKeys(reportMutes), [reportMutes]);
  // Muted Reply speakers: left out of the Replies section and the to read figure, never read.
  const mutedReplySpeakers = useMemo(() => new Set(replyMutes.map((mute) => mute.sourceKey)), [replyMutes]);
  const inboxReplies = useMemo(
    () => (repliesOn ? { voiceReplies, mutedReplySpeakers } : {}),
    [repliesOn, voiceReplies, mutedReplySpeakers],
  );
  const workflowInbox = resolveFeatureFlag(WORKFLOW_INBOX_CARDS_FLAG_ID, featureFlags);
  // Undefined while the flag is off, so neither the fold nor the notifier has the section at all.
  const systemAlertsOn = resolveFeatureFlag(SYSTEM_NOTIFICATIONS_FLAG_ID, featureFlags);
  const openSystemAlerts = useMemo(
    () => (systemAlertsOn ? [...systemNotifications.values()] : undefined),
    [systemAlertsOn, systemNotifications],
  );
  const alertScope = useMemo(
    () => ({
      sessions, tasks, reviews, stalls: reportedStalls, workflowRuns, ensembleSummaries, pipelineCommissions, pipelineRuns,
      liveWorkflowAttention: workflowInbox,
      // Reports too: a report's announce stamp raises its notification, whether or not reports
      // are listed in the inbox.
      names: residentNames, spokenNames, reports,
      systemNotifications: openSystemAlerts,
      // When this scope was built, so a report posted and stamped inside one batch of events is
      // still news (see `AlertScope.takenAt`).
      takenAt: Date.now(),
    }),
    [sessions, tasks, reviews, reportedStalls, workflowRuns, workflowInbox, ensembleSummaries, pipelineCommissions, pipelineRuns, residentNames, spokenNames, reports, openSystemAlerts],
  );
  // Who can be addressed by voice, for the fields that check a new name against it.
  const voiceRoster = voice?.roster ?? NO_SPOKEN_NAMES;
  // What a click on a report notification does. Assigned further down, once the inbox's fold
  // exists; the notifier reads it when the click lands, so the toast never holds a stale one.
  const openReportFromNotification = useRef<(reportId: string) => void>(() => undefined);
  const workflowAlerts = useUiConfig().inbox.workflowRuns.alerts;
  useNotifier(alertScope, alertSettings, hasSnapshot, {
    workflowAlerts: workflowInbox ? workflowAlerts : undefined,
    notify: alertSettings.notify,
    // Still away until the daemon has closed the window and marked what its digest counted, and
    // unknown (null) until its first answer, so a report stamped during page load waits for it.
    away: away === null ? null : away.away || returningFromAway,
    onOpenReport: (reportId) => openReportFromNotification.current(reportId),
    onOpenInput: sessionId => {
      // Only open a live wait. An already open inbox also needs expired
      // clicks so it can clear another session's approval controls.
      const row = notificationReads.current.attention.items.find(item =>
        (item.kind === "session_dialog" || item.kind === "session_blocked") && item.session.id === sessionId);
      setInbox(current => !row && !current ? null : {
        focusSessionId: sessionId, dialogTarget: { key: row?.id ?? null },
      });
    },
    // An alert that has since cleared opens the inbox saying so, never on another row.
    onOpenSystemAlert: (id) => {
      const key = systemAlertItemId(id);
      const listed = notificationReads.current.attention.items.some((item) => item.id === key);
      setInbox({ focusSessionId: null, dialogTarget: { key: listed ? key : null } });
    },
    muted: mutedReportAuthors,
  });
  const { bindings } = useKeybindings();
  useEffect(() => {
    if (route.page === "voice-card") return;
    // Achievements are kept out of telemetry: their page and Settings category record no visit,
    // and leaving the previous page here ends its visit without recording anything.
    // A plugin's page is the operator's own, and its address names the plugin: not recorded either.
    if (isAchievementsRoute(route) || route.page === "plugins") { endFeatureVisit("page"); return; }
    const feature: FeatureId = route.page === "fleet" ? "board" : route.page === "scouts" ? "archives"
      : route.page === "settings" ? "settings" : route.page === "library" ? "library"
      : route.page === "ensembles" ? "ensembles" : route.page === "shipped" ? "reports"
      : route.page === "residents" ? "residents"
      : route.page === "runs" && route.kind === "pipelines" ? "pipelines" : "runs";
    featureVisit("page", JSON.stringify(route), feature);
  }, [route]);
  const [layout, setLayout] = useLayoutMode();
  const [lineDensity, setLineDensity] = useLineDensity();
  // Switched off in Settings (Display > Top bar > The Line > Disabled). Its own key, not a
  // density - see `LINE_DENSITIES` for why an older daemon must never read a third one.
  const lineHidden = useUiConfig().lineHidden;
  const foreman = useForeman();
  // Owned here rather than by SettingsPage, on the `foreman` precedent: the topbar spend
  // popover and the Cost panel read the same `view` setting, so a local copy in the page
  // would leave the popover showing the old choice until the next reload - and double-poll.
  const cost = useCost();
  const llm = useLlm(resolveFeatureFlag(GEMINI_INTEGRATION_FLAG_ID, featureFlags));
  // One uncached mount read, shared by the App-level reminder and Settings > Setup. The
  // panel's Re-check calls this same owner; there is no second hook and no polling tick.
  // Re-read when a flag Setup depends on is switched in any window (the Voice family).
  const liveSetupFlags = useMemo(
    () => (hasSnapshot ? setupReadingFlags((id) => resolveFeatureFlag(id, featureFlags)) ?? "" : null),
    [hasSnapshot, featureFlags],
  );
  // What Setup's Sign-ins row depends on in the shaping config, only while the row can exist: both flags on.
  const signInsSetupKey = useMemo(
    () => (hasSnapshot && setupFamilyFlagOn("sign-ins", (id) => resolveFeatureFlag(id, featureFlags)) ? shapingSetupKey(shaping) : null),
    [hasSnapshot, featureFlags, shaping],
  );
  const setup = useSetupChecks(true, liveSetupFlags, signInsSetupKey);
  // Owned here for the same reason as `cost` above: two surfaces read one answer. The Library
  // shelf badges reviewer cards with it and the Persona editor badges the open row, and a copy
  // per surface would mean two requests and two chances to disagree about the same file.
  //
  // Keyed to WHICH badge-rendering surface is open, not to the Library route: the shelf and the
  // Persona editor share that route, so a boolean stayed true while an operator clicked a card to
  // open the very Persona they wanted the badge for. This component mounts once, so without the
  // key the answer would be whatever the disk said when the tab was opened.
  const personaDrift = usePersonaDrift(personaDriftSurface(
    route.page,
    route.page === "library" ? route.shelf ?? null : null,
  ));
  // The worst subsystem status, inherited by the topbar gear from the settings rail dots.
  // Null status ("unknown", pre-snapshot) and an all-clear both render no dot.
  const gearDot = settingsGearDot(settingsStatus);
  const gearPhrase = gearDotPhrase(gearDot);
  // Storage's size and free-space warnings, as a desktop notification when the operator asked.
  useStorageNotifications(storageHealth);
  const voiceHints = spokenNames && !!voice && voice.mode !== "off";
  const questionFor = useConversationQuestions(voiceHints ? voice?.conversation : undefined, reviews);
  const formClient = useVoiceForms(voiceHints && connected && resolveFeatureFlag(VOICE_FORM_FILL_FLAG, featureFlags)
    && route.page !== "voice-card" && route.page !== "voice-practice"
    && voice.mode !== "muted" && voice.mode !== "unavailable" ? voiceWindowId : undefined);
  useVoiceOpenCards(voiceHints && connected ? voiceWindowId : undefined, route.page !== "voice-card", formClient?.available);
  const [reviewRequest, setReviewRequest] = useState<{ sessionId: string; questionId?: string } | null>(null);
  const reviewSessionId = reviewRequest?.sessionId ?? null;
  const setReviewSessionId = useCallback((sessionId: string | null) => {
    setReviewRequest(sessionId ? { sessionId } : null);
  }, []);
  // The entry point can ask for initial focus on a conversation's question. The inbox still
  // renders the live attention fold.
  const [inbox, setInbox] = useState<InboxOpen | null>(null);
  // The `inbox-title-bar` flag: the title-bar Inbox mark, the `i` key, and the per-session
  // entry points (the conversation's question badge and Answer, the Residents drawer's ask row)
  // opening Inbox on their item instead of the review modal. This is the one switch the modal's
  // retirement removes.
  const inboxTitleBar = resolveFeatureFlag(INBOX_TITLE_BAR_FLAG_ID, featureFlags);
  const editableIntent = resolveFeatureFlag(EDITABLE_INTENT_FLAG_ID, featureFlags);
  // Copilot's console: its live run is the system resident's, and its session is found through
  // the unfiltered stream, since `sessions` leaves Copilot out of every fleet surface. Copilot is on
  // by default, so before the first snapshot the flag would resolve on even where it was switched
  // off; nothing of Copilot's mounts or reads its routes until the daemon's choice is known.
  const copilotOn = hasSnapshot && resolveFeatureFlag(COPILOT_FLAG_ID, featureFlags);
  // The palette, shortcuts and the inbox key count toward Copilot's learner record (counts only).
  useCopilotFeatureReports(copilotOn, bindings);
  const copilotRun = useMemo(
    () => copilotOn ? residentRuns.find((run) => isSystemResident(run)) ?? null : null,
    [copilotOn, residentRuns],
  );
  const copilotSession = useMemo(() => {
    if (!copilotRun) return null;
    return streamSessions.find((session) => session.task?.id === copilotRun.taskId) ?? null;
  }, [copilotRun, streamSessions]);
  const copilotSessionIdRef = useRef<string | null>(null);
  copilotSessionIdRef.current = copilotSession?.id ?? null;
  /** Open Inbox on one session's item: a session-targeted open (`initialSplitKey`). */
  const openInboxOn = useCallback((sessionId: string, reviewId?: string) => {
    setInbox({ focusSessionId: sessionId, sessionTargeted: true, ...(reviewId ? { focusItemId: reviewId } : {}) });
  }, []);
  /** Close Inbox if it is still open on one session's item, as voice practice does once its question is answered. */
  const closeInboxOn = useCallback((sessionId: string) => {
    setInbox((current) => current?.focusSessionId === sessionId ? null : current);
  }, []);
  /** Where a per-session entry point goes: Inbox on its item under the preview, else the review modal. */
  const openSessionAsks = useCallback((sessionId: string, reviewId?: string) => {
    if (inboxTitleBar) openInboxOn(sessionId, reviewId);
    // The modal opens on the named item when there is one (an intent card's Review link), and on
    // every pending ask for the session otherwise.
    else setReviewRequest(reviewId ? { sessionId, questionId: reviewId } : { sessionId });
  }, [inboxTitleBar, openInboxOn]);
  // The agent report open on screen in the inbox, if any. Held here rather than in a card so there
  // is one answer to "which report is open", which a later voice layer binds "reply" and "mark
  // read" to. Opening a report records that it was opened (once) and never marks it read.
  const [openReportId, setOpenReportId] = useState<string | null>(null);
  // The chain (`rootId`) of the open report, so that when the agent replaces it the replacement
  // takes its place on screen rather than the card closing under the operator.
  const openReportRoot = useRef<string | null>(null);
  // Whether the open report has been seen waiting to be read since it was opened. Only a report
  // that was live and has just left the live list was replaced under the operator; an older
  // version opened on purpose from its conversation entry was never live, and stays open.
  const openReportLive = useRef<{ id: string | null; live: boolean }>({ id: null, live: false });
  useEffect(() => {
    const live = openReportId !== null && reports.some((report) => report.id === openReportId);
    const seen = openReportLive.current;
    if (seen.id !== openReportId) {
      openReportLive.current = { id: openReportId, live };
      return;
    }
    if (live) {
      seen.live = true;
      return;
    }
    if (openReportId === null || !seen.live) return;
    seen.live = false;
    const successor = reports.find((report) => report.rootId === openReportRoot.current && reportToRead(report));
    if (successor) setOpenReportId(successor.id);
  }, [reports, openReportId]);
  const reportOpenPosted = useRef(new Set<string>());
  // Record the first time the operator opened a report, whichever way they opened it.
  const recordReportOpened = useCallback((report: ReportItem) => {
    if (report.openedAt !== null || reportOpenPosted.current.has(report.id)) return;
    reportOpenPosted.current.add(report.id);
    void api.openReport(report.id).then((result) => {
      if (!result.ok) reportOpenPosted.current.delete(report.id);
    });
  }, []);
  // The report a notification opened that the inbox does not list, drawn on its own above the
  // sections. Gone when the inbox closes; a fetch still in flight then is dropped by its number.
  const [pinnedReport, setPinnedReport] = useState<PinnedReport | null>(null);
  const pinnedRequest = useRef(0);
  const inboxOpen = inbox !== null;
  useEffect(() => {
    if (inboxOpen) return;
    pinnedRequest.current += 1;
    setPinnedReport(null);
  }, [inboxOpen]);
  // An action on the pinned report (Mark read, a reply, a follow-up) takes it out of `reports`,
  // which holds only reports waiting to be read, so the band would fall back to its copy from the
  // click, unread. Re-read it from the daemon instead. A band showing another report, or none,
  // by the time the read lands is left alone.
  const refreshPinned = useCallback((id: string) => {
    void fetchReport(id).then((answer) => {
      if (!answer) return;
      setPinnedReport((current) =>
        current?.status === "ready" && current.report.id === id
          ? { status: "ready", report: answer.latest ?? answer.report }
          : current);
    });
  }, []);
  // The report whose attached document the reader is showing, if any.
  const [documentReport, setDocumentReport] = useState<AgentReport | null>(null);
  const inboxScouts = resolveFeatureFlag(INBOX_SCOUT_REPORTS_FLAG_ID, featureFlags);
  useEffect(() => {
    if (!inboxScouts && documentReport && !documentReport.document) setDocumentReport(null);
  }, [inboxScouts, documentReport]);
  // Publish as scout's state per report id. Held here, not in the card, so a refusal or a request
  // still in flight survives the card being collapsed or the inbox being closed, until the next
  // attempt starts.
  const [publishStates, setPublishStates] = useState<ReadonlyMap<string, ReportPublishState>>(new Map());
  // What a report's conversation entry needs: which report is open, opening it, opening its
  // document, and Mark read. Kept apart from the inbox's controls so that typing a draft, or a
  // session or resident run changing, does not hand the open conversation new controls and
  // re-merge its transcript. Everything here depends only on the open report and stable setters.
  const reportEntryControls = useMemo<ReportEntryControls>(() => {
    return {
      openReportId,
      onToggle: (report) => {
        const opening = openReportId !== report.id;
        setOpenReportId(opening ? report.id : null);
        openReportRoot.current = opening ? report.rootId : null;
        if (opening) recordReportOpened(report);
      },
      // Open report: the stored copy of its document. Posts opened, and never marks it read.
      onOpenDocument: (report) => {
        setDocumentReport(report);
        recordReportOpened(report);
      },
      onMarkRead: async (report) => {
        const result = await api.markReportRead(report.id);
        if (!result.ok) return result.error ?? "Could not mark the report read";
        setOpenReportId((current) => (current === report.id ? null : current));
        refreshPinned(report.id);
        return null;
      },
    };
  }, [openReportId, recordReportOpened, refreshPinned]);
  // The Replies section's controls. Which Reply is playing is the daemon's speech job, so every
  // window draws Stop on the same card; Play's disabled reason is asked again as voice state moves.
  // Reply and follow-up follow the report card's rule, read from the live sessions and resident
  // runs, and an accepted send clears the card's draft; the daemon removes the row from every window.
  const playingReplyJob = voice?.speech.job?.purpose === "reply" ? voice.speech.job : null;
  const replyControls = useMemo<InboxReplyControls>(() => {
    const result = (outcome: { ok: boolean; error?: string; reason?: string }, fallback: string) =>
      outcome.ok ? null : outcome.reason ?? outcome.error ?? fallback;
    const sent = (reply: VoiceReplyItem, text: string, refused: string | null) => {
      if (refused === null) clearReportDraft(replyDraftKey(reply), text);
      return refused;
    };
    return {
      targetFor: (reply: VoiceReplyItem) => replyTarget(reply, streamSessions, residentRuns),
      onReply: async (reply: VoiceReplyItem, text: string) =>
        sent(reply, text, result(await api.replyToVoiceReply(reply.id, text), "Could not send the reply")),
      onReplyWithHandoff: async (reply: VoiceReplyItem, text: string, confirmTargetSessionId?: string) => {
        const outcome = await api.replyToVoiceReply(reply.id, text, confirmTargetSessionId);
        const refused = result(outcome, "Could not send the reply");
        if (refused === null) clearReportDraft(replyDraftKey(reply), text);
        return {
          error: refused,
          ...(outcome.code ? { code: outcome.code } : {}),
          ...(outcome.currentTargetSessionId ? { currentTargetSessionId: outcome.currentTargetSessionId } : {}),
          ...(outcome.currentTargetName ? { currentTargetName: outcome.currentTargetName } : {}),
        };
      },
      onFollowUp: async (reply: VoiceReplyItem, text: string) =>
        sent(reply, text, result(await api.followUpVoiceReply(reply.id, text), "Could not start the follow-up task")),
      onMarkRead: async (reply: VoiceReplyItem) => result(await api.markVoiceReplyRead(reply.id), "Could not mark this reply read"),
      onMarkGroupRead: (groupKey: string, capturedReplies: readonly VoiceReplyItem[]) =>
        markReplyGroupRead(groupKey, capturedReplies, (batch) => api.markVoiceRepliesReadBatch(batch)),
      onPlay: async (reply: VoiceReplyItem) => playingReplyJob?.cardId === reply.id
        ? result(await api.stopVoiceSpeech(playingReplyJob.id), "Could not stop playback")
        : result(await api.playVoiceReply(reply.id), "Could not play this reply"),
      onMute: async (reply: VoiceReplyItem) => result(await api.muteVoiceReplies(reply.author.key), "Could not mute these replies"),
      playing: (reply: VoiceReplyItem) => (playingReplyJob?.cardId === reply.id ? playingReplyJob : null),
      voiceRevision: voice,
      playUnavailable: async (reply: VoiceReplyItem) => {
        const read = await api.voiceReplyPlayback(reply.id);
        return read.ok ? read.unavailable : null;
      },
      sessionNameFor: (sessionId: string) => streamSessions.find((session) => session.id === sessionId)?.name ?? null,
      aiSummaryFor: (groupKey: string, snapshotToken: string, detail) => {
        const candidate = inboxReplySummaries.get(groupKey);
        if (!candidate || candidate.snapshotToken !== snapshotToken || candidate.detail !== detail) return null;
        return candidate;
      },
      summaryReasonFor: (groupKey: string) => inboxReplySummaryReasons.get(groupKey) ?? null,
    };
  }, [playingReplyJob, voice, streamSessions, residentRuns, inboxReplySummaries, inboxReplySummaryReasons]);
  // The inbox card's controls: the entry's, plus where a reply can go, reply and follow-up, and
  // Publish as scout. The card's draft lives in its own store (`lib/reportDrafts.ts`), so typing
  // re-renders the card alone; a send that is accepted clears it here.
  const reportControls = useMemo<InboxReportControls>(() => ({
    ...reportEntryControls,
    archivesRevision,
    // Read from the live sessions and resident runs, so a card changes what it offers the moment
    // its agent exits or a resident is relaunched.
    targetFor: (report) => replyTarget(report, streamSessions, residentRuns),
    sessionFor: (report) => reportSession(report, streamSessions, residentRuns),
    onReply: async (report, text) => {
      const result = await api.replyToReport(report.id, text);
      if (!result.ok) return result.error ?? "Could not send the reply";
      clearReportDraft(report.rootId, text);
      setOpenReportId((current) => (current === report.id ? null : current));
      refreshPinned(report.id);
      return null;
    },
    onFollowUp: async (report, text) => {
      const result = await api.followUpReport(report.id, text);
      if (!result.ok) return result.error ?? "Could not start the follow-up task";
      clearReportDraft(report.rootId, text);
      setOpenReportId((current) => (current === report.id ? null : current));
      refreshPinned(report.id);
      return null;
    },
    mutedAuthors: mutedReportAuthors,
    // The author's rows leave the inbox as soon as the daemon's `report_mutes` lands; nothing is
    // marked read, so Unmute in Settings brings them back.
    onMute: async (report) => {
      const result = await api.muteReports(report.author.key);
      return result.ok ? null : result.error ?? "Could not mute these reports";
    },
    onMarkAllRead: async (ids) => {
      // Batched: a Reports section longer than one request's bound is still cleared by one press.
      const refused = await markAllReportsRead(ids, (batch) => api.markAllReportsRead(batch));
      if (refused) return refused;
      setOpenReportId((current) => (current !== null && ids.includes(current) ? null : current));
      return null;
    },
    // Publish as scout. The request carries no page; the daemon builds it from the stored copy.
    onPublish: (report) => {
      const set = (state: ReportPublishState) =>
        setPublishStates((current) => new Map(current).set(report.id, state));
      set({ busy: true, refusal: null });
      void api.publishReport(report.id).then((result) => {
        if (result.ok) return set({ busy: false, refusal: null });
        const error = result.error ?? "Could not publish the report";
        set({
          busy: false,
          refusal: {
            error,
            problems: result.problems?.length ? result.problems : [error],
            failed: result.status === undefined || result.status >= 500,
          },
        });
      });
    },
    publishStateFor: (report) => publishStates.get(report.id) ?? { busy: false, refusal: null },
    onOpenArchive: (report) => {
      if (!report.publishedArchiveKey) return;
      setInbox(null);
      navigate({ page: "scouts", archiveKey: report.publishedArchiveKey });
    },
    onMarkReadWithReply: async (report, reply) => {
      const pairToken = reportPairSnapshotToken(report, reply);
      const result = await api.markReportReadWithReply(report.id, {
        reportVersion: report.version,
        replyId: reply.id,
        pairToken,
      });
      if (!result.ok) {
        if (result.timedOut) refreshPinned(report.id);
        return result.error ?? "Could not mark the report and reply read together";
      }
      setOpenReportId((current) => (current === report.id ? null : current));
      refreshPinned(report.id);
      return null;
    },
  }), [reportEntryControls, archivesRevision, streamSessions, residentRuns, publishStates, navigate, refreshPinned, mutedReportAuthors]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Which half of the Console holds the keyboard: the rail selector, or the open
  // conversation reader. Tab hands it right, Shift+Tab (and Escape) hands it back. It
  // decides what the vertical arrows do and which surface wears the active focus treatment,
  // so it means nothing in the other layouts and is reset to "rail" whenever the selection
  // or layout changes (a fresh detail is never opened mid-read).
  const [consoleZone, setConsoleZone] = useState<"rail" | "detail">("rail");
  // Board keyboard selection is deliberately separate from its open console detail:
  // arrows move the cursor among tiles, then Enter promotes it into the drill-in.
  // Pointer clicks set both in one gesture, as they always have.
  //
  // A flag, not a second id, because the drill-in is ALWAYS the selected session. Holding
  // an id of its own let another layout's arrows move the selection out from under it, so
  // coming back to the board reopened the session you left while the tile cursor sat on a
  // different one - and it needed the arrow keys to remember to keep the two in step.
  // `boardOpenId` below derives the invariant instead of restating it.
  const [queueTabSession, setQueueTabSession] = useState<string | null>(null);
  const clearQueueTab = useCallback(() => setQueueTabSession(null), []);
  const [boardOpen, setBoardOpen] = useState(false);
  // What the dispatch form was last asked to be, or null for closed - ONE value, written
  // whole by whichever opener ran last. It used to be three (an open flag, a task being
  // edited, an Ensemble intent), each opener clearing the other two by convention and a
  // precedence chain deciding the form whenever a convention was missed. As one value, two
  // requests at once cannot be written. The draft the form edits still belongs to
  // DispatchLayer, deliberately out of this component: App re-renders the whole session
  // layout, and the draft has to survive a close without dragging every keystroke through it.
  // An edit holds only the task id: the row is read back out of `tasks` on every render, so an
  // edit made anywhere else - or the task being dispatched out from under the modal - is seen
  // here rather than shadowed by a copy taken at open time.
  const [dispatchRequest, setDispatchRequest] = useState<DispatchRequest | null>(null);
  const pendingVoiceFollowUp = useRef<string | null>(null);
  useEffect(() => () => { pendingVoiceFollowUp.current = null; }, [spokenNames]);
  const requestDispatch = useCallback((request: Parameters<typeof setDispatchRequest>[0]) => {
    pendingVoiceFollowUp.current = null;
    setDispatchRequest(request);
  }, []);
  const [reportOpen, setReportOpen] = useState(false);
  useEffect(() => {
    if (reportOpen) featureVisit("report", "open", "reports");
    else endFeatureVisit("report");
  }, [reportOpen]);
  // Whether the public Feedback form is on screen - and ONLY that. The draft, the last
  // result and this opening's request id belong to `ProductIssueLayer`, for the reason
  // `dispatchOpen` gives above: the draft has to outlive a close, and a fleet re-render
  // must not drag every keystroke through it.
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  /**
   * The one opener, shared by the topbar glyph and the palette command.
   *
   * Memoised because both entry points close over it, and single because two openers
   * would eventually become two modals with two drafts - which is exactly the retention
   * bug this form is built to avoid.
   */
  const openFeedback = useCallback(() => setFeedbackOpen(true), []);
  const closeFeedback = useCallback(() => setFeedbackOpen(false), []);
  // Whether the ⌘K palette is open. Owned here, and rendered in the overlay slot that every
  // page shares, because it indexes BOTH homes: it opens over the fleet, the Library, a run,
  // an ensemble and Settings alike, and navigating from it must not close it out from under
  // the navigation it just performed.
  const [paletteOpen, setPaletteOpen] = useState(false);
  const paletteInvokerRef = useRef<FocusBookmark>(captureFocusBookmark(null));
  const openPalette = useCallback((): void => {
    paletteInvokerRef.current = captureFocusBookmark(document.activeElement);
    setPaletteOpen(true);
    reportCopilotFeatureUse("palette-opened");
  }, []);
  const {
    hasMoreOpen: wsHasMoreOpen,
    loadingMoreOpen: wsLoadingMoreOpen,
    loadAllOpen: wsLoadAllOpen,
  } = workStreamsCatalogue;
  useEffect(() => {
    if (paletteOpen && workStreamsOn && wsHasMoreOpen && !wsLoadingMoreOpen) {
      void wsLoadAllOpen();
    }
  }, [paletteOpen, workStreamsOn, wsHasMoreOpen, wsLoadingMoreOpen, wsLoadAllOpen]);
  /** The one Line drawer state is also part of the temporary tour's restoration snapshot. */
  const [lineDrawer, setLineDrawer] = useState<LineDrawerStage | null>(null);
  const tourTargets = useMemo(createTourTargetRegistry, []);
  /** The one active tour run, whichever tour it is. A second activation is a no-op. */
  const [activeTour, setActiveTour] = useState<TourRun | null>(null);
  const [seeWorkTourPreviewTaskId, setSeeWorkTourPreviewTaskId] = useState<string | null>(null);
  const [seeWorkTourPreviewError, setSeeWorkTourPreviewError] = useState<string | null>(null);
  const [seeWorkTourTaskId, setSeeWorkTourTaskId] = useState<string | null>(null);
  const [seeWorkTourBriefReady, setSeeWorkTourBriefReady] = useState(false);
  const [seeWorkTourRepoRoot, setSeeWorkTourRepoRoot] = useState<string | null>(null);
  /**
   * The finished run the Library tour pinned when it started, or null when none qualified.
   *
   * Held for the whole run rather than re-selected per stop: a newer run landing mid-tour
   * must not move the operator to a different artifact than the one the previous stop just
   * explained, and the summary keeps its durable `sessionName` after the live collection
   * drops the session it reviewed.
   */
  const [libraryTourRun, setLibraryTourRun] = useState<LibraryTourRun | null>(null);
  /**
   * The run the workflows tour pinned when it started, held for the same reason the Library
   * tour's is: a newer run landing mid-tour must not move the operator off the artifact the
   * previous stop just explained.
   */
  const [workflowsTourRun, setWorkflowsTourRun] = useState<WorkflowsTourRun | null>(null);
  const [workflowsTourSeedError, setWorkflowsTourSeedError] = useState<string | null>(null);
  const workflowsTourSeedStartedRef = useRef<string | null>(null);
  const [workflowsTourPreviewTaskId, setWorkflowsTourPreviewTaskId] = useState<string | null>(null);
  const [workflowsTourPreviewError, setWorkflowsTourPreviewError] = useState<string | null>(null);
  const [workflowsTourRepoRoot, setWorkflowsTourRepoRoot] = useState<string | null>(null);
  const workflowsTourPreviewTaskIdRef = useRef<string | null>(null);
  const workflowsTourPreviewStartedRef = useRef<string | null>(null);
  const tourSequence = useRef(0);
  const activeTourRef = useRef<TourRun | null>(null);
  const tourBindingsRef = useRef<Record<GuidedTourId, TourBinding> | null>(null);
  const seeWorkTourPreviewTaskIdRef = useRef<string | null>(null);
  const seeWorkTourPreviewStartedRef = useRef<string | null>(null);
  const seeWorkTourTaskIdRef = useRef<string | null>(null);
  const sessionsRef = useRef(sessions);
  const tasksRef = useRef(tasks);
  // Start/finish own this ref synchronously. During async cleanup the retiring controller
  // stays mounted for error recovery, but renders must not reactivate its closed run.
  /** The active run, only when it is See the work's. Every other tour reads null here. */
  const seeWorkRun = activeTour?.tourId === "see-work" ? activeTour : null;
  /** The active run, only when it is the workflows tour's. Every other tour reads null. */
  const workflowsRun = activeTour?.tourId === "workflows" ? activeTour : null;
  const pluginScreensInUse = useChosenPluginScreens({
    on: pluginsOn,
    builtInOnly: activeTour !== null,
    boardInUse: layout === "board",
    plugins: uiPlugins,
    screens: uiPluginScreens,
  });
  const pluginBoard = layout === "board" ? pluginScreensInUse.board : null;
  seeWorkTourPreviewTaskIdRef.current = seeWorkTourPreviewTaskId;
  seeWorkTourTaskIdRef.current = seeWorkTourTaskId;
  workflowsTourPreviewTaskIdRef.current = workflowsTourPreviewTaskId;
  sessionsRef.current = sessions;
  tasksRef.current = tasks;
  const dispatchTourRef = useOwnedTourTargetRef<HTMLButtonElement>(tourTargets, "see-work:dispatch");
  // The top bar's Residents button, registered here rather than by the dock that draws it:
  // Settings > Display renders a preview top bar whose dock would overwrite the real one.
  const residentsButtonTourRef = useOwnedTourTargetRef<HTMLButtonElement>(
    tourTargets,
    "residents:topbar-button",
  );
  // The gear, for the Setup tour's first stop. App renders the topbar above `TourTargetHost`,
  // so it registers through the owned hook exactly as Dispatch does.
  const settingsGearTourRef = useOwnedTourTargetRef<HTMLButtonElement>(
    tourTargets,
    "setup:settings-gear",
  );
  // The settings control the palette last asked to land on, if any.
  //
  // The anchor is deliberately not in the hash (the settings route is category-only), so it
  // travels as a prop to `SettingsPage`, which owns the one scroll-and-flash implementation.
  // The nonce is what makes asking twice for the same control flash twice - without it the
  // second request would be a prop that did not change, and nothing would happen.
  const [settingsJump, setSettingsJump] = useState<{ anchor: string; nonce: number } | null>(null);
  // A one-shot request rather than lifted popover state: ForemanBar still owns its ordinary
  // toggle/close lifecycle, while the System profile can ask that existing control to open.
  const [foremanOpenRequest, setForemanOpenRequest] = useState(0);
  // The same one-shot shape for the Residents dock beside it: its chord and its palette row.
  const [residentsDockRequest, setResidentsDockRequest] = useState(0);
  const openResidentsDock = useCallback(() => setResidentsDockRequest((n) => n + 1), []);
  // Where residents live (Settings → Display → Residents), and the Residents drawer's state.
  // One drawer, one column beside the fleet, open by either of two facts: `residentDrawerOpen`,
  // for this page load only, or the stored pin, which outlives a reload and a restart.
  const { residentPlacement, residentDrawerPinned } = useUiConfig();
  const residentsInDrawer = residentPlacement === "drawer";
  const [residentDrawerOpen, setResidentDrawerOpen] = useState(false);
  /** The drawer's selected resident, by session id: its card is the expanded one. */
  const [residentDrawerSelected, setResidentDrawerSelected] = useState<string | null>(null);
  /** A one-shot request to focus a card in the drawer. */
  const [residentCardFocus, setResidentCardFocus] = useState<{ sessionId: string | null; nonce: number } | null>(null);
  /**
   * The Meet your residents tour shows this drawer whatever the placement. Under Board and
   * Console it borrows the drawer for the length of the tour - only one the tour opened, never
   * the stored pin - the way See the work borrows a switched-off Line, and writes nothing.
   */
  const residentsTourBorrowsDrawer = !residentsInDrawer && activeTour?.tourId === "residents";
  const residentDrawerShown = residentsInDrawer
    ? residentDrawerOpen || residentDrawerPinned
    : residentsTourBorrowsDrawer && residentDrawerOpen;
  const residentDrawerShownRef = useRef(residentDrawerShown);
  residentDrawerShownRef.current = residentDrawerShown;
  // The one launch state behind the dock and the drawer, so a launch outlives either closing.
  const residentLauncher = useResidentLaunches();
  /**
   * The resident actions, read through a ref by the palette and the global key handler: both
   * are declared above the session plumbing these need, and reading the latest through a ref
   * keeps the key listener from re-subscribing on every fleet event.
   */
  const residentActionsRef = useRef({
    /** The top-bar button, `⇧H` and the palette command: the drawer, or the dock. */
    openSurface: (): void => {},
    toggleSurface: (): void => {},
    openDetail: (_sessionId: string): void => {},
  });
  const [fleetActionError, setFleetActionError] = useState<string | null>(null);
  const fleetActionErrorTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The Recurring Missions overlay. `missionsTarget` carries an optional deep link from a
  // generated task's provenance mark - a schedule, and the occurrence whose history to open
  // - so opening Missions from a card lands on the right run rather than the catalog root.
  const [missionsOpen, setMissionsOpen] = useState(false);
  const [missionsTarget, setMissionsTarget] = useState<{
    scheduleId: string;
    occurrenceId: string | null;
    // The occurrence's instant, so history can seed its cursor and open the exact run
    // without a page cap - see ScheduleHistory.
    scheduledFor: number | null;
    initialFilter?: ScheduleCatalogFilter;
    initialEdit?: boolean;
    initialFocusWorkStream?: boolean;
  } | null>(null);
  const [taskSourceReassignHighlight, setTaskSourceReassignHighlight] =
    useState<TaskSourceReassignHighlight | null>(null);
  const [filesSessionId, setFilesSessionId] = useState<string | null>(null);
  const [filePickerSessionId, setFilePickerSessionId] = useState<string | null>(null);
  const [fileTabRequest, setFileTabRequest] = useState<{
    sessionId: string;
    nonce: number;
  } | null>(null);
  /**
   * Deep-linking's last mile: which line the reader asked for, and how many times.
   *
   * `workspaceFileTarget` has always parsed `path:line`, and until now `openSessionPath` took
   * only a path, so the line was parsed and then dropped - "open plan.md line 84" opened
   * plan.md at the top. This is the channel that was missing, shaped like `fileTabRequest`
   * beside it: a NONCE, because asking for the same line twice is an ordinary thing to do and
   * a bare line would fire only on a change.
   */
  const [fileLineRequest, setFileLineRequest] = useState<{
    sessionId: string;
    path: string;
    line: number;
    nonce: number;
  } | null>(null);
  const [fileCommentRequest, setFileCommentRequest] = useState<{
    sessionId: string;
    path: string;
    nonce: number;
  } | null>(null);
  const [conversationTabRequest, setConversationTabRequest] = useState<{
    sessionId: string;
    nonce: number;
  } | null>(null);

  const openSettingsAnchor = useCallback(
    (category: SettingsCategoryId, anchor: string): void => {
      navigate({ page: "settings", category });
      setSettingsJump((previous) => ({
        anchor,
        nonce: (previous?.nonce ?? 0) + 1,
      }));
    },
    [navigate],
  );
  // `#/settings/<category>?anchor=<id>`: a link (Copilot's, or one a person kept) asks for one
  // setting. Take it once as the same jump the in-app doors make, then drop it from the address
  // so a reload or Back does not flash it again.
  const routeAnchor = route.page === "settings" ? route.anchor : undefined;
  useEffect(() => {
    if (route.page !== "settings" || !routeAnchor) return;
    setSettingsJump((previous) => ({ anchor: routeAnchor, nonce: (previous?.nonce ?? 0) + 1 }));
    replace({ page: "settings", category: route.category });
  }, [routeAnchor, route, replace]);
  const standalone = route.page === "voice-card";
  const desktopVoice = spokenNames && !standalone && !!window.missionDesktop?.isDesktop;
  const trayHistory = desktopVoice && !!window.missionDesktop?.onRecentlyHeard;
  const independentVoicePlacement = spokenNames && !standalone && resolveFeatureFlag(VOICE_SURFACE_PLACEMENT_FLAG, featureFlags);
  const voiceUiConfig = useUiConfig().voice;
  const preferredPlacement = voiceUiConfig.confirmation;
  const desktopFloating = desktopVoice && voiceCapable(voice, "floating-windows");
  const voicePlacement = desktopFloating ? preferredPlacement : "toast";
  const voicePlacements = useMemo(() => resolvedVoicePlacements(voiceUiConfig), [voiceUiConfig]);
  const effectiveVoicePlacements = useMemo(
    () => independentVoicePlacement ? voicePlacements : uniformVoicePlacements(voicePlacement),
    [independentVoicePlacement, voicePlacements, voicePlacement],
  );
  const [voiceMuteFailure, setVoiceMuteFailure] = useState<{ message: string; dismiss: () => void } | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const closeTrayHistory = useCallback(() => setHistoryOpen(false), []);
  const wantsFloatingSurface = (surface: "pill" | "popover") =>
    VOICE_SURFACE_CATEGORIES.some((category) => {
      const effective = resolveEffectivePlacement(effectiveVoicePlacements[category], desktopFloating);
      return effective.kind === "floating" && effective.surface === surface;
    });
  const { root: pillRoot, requestOpen: requestPill } = useVoiceSurface("pill", wantsFloatingSurface("pill"));
  const { root: popRoot, requestOpen: requestPopover } = useVoiceSurface(
    "popover",
    wantsFloatingSurface("popover") || (trayHistory && historyOpen),
    closeTrayHistory,
  );
  const voiceCategoryHosts = useMemo(
    () => resolveVoiceCategoryHosts(effectiveVoicePlacements, desktopFloating, { pill: pillRoot, popover: popRoot }),
    [effectiveVoicePlacements, desktopFloating, pillRoot, popRoot],
  );
  const previousCards = useRef(voiceCards);
  const previousMuteFailure = useRef<string | null>(null);
  useEffect(() => {
    const previous = previousCards.current;
    previousCards.current = voiceCards;
    const prevFailure = previousMuteFailure.current;
    previousMuteFailure.current = voiceMuteFailure?.message ?? null;
    const newCards = [...voiceCards.values()].filter((card) => !previous.has(card.id));
    const newMuteFailure = Boolean(voiceMuteFailure && voiceMuteFailure.message !== prevFailure);
    if (!newCards.length && (!independentVoicePlacement || !newMuteFailure)) return;
    let needPill = false;
    let needPopover = false;
    const markNeeded = (desired: VoiceFocusHostId) => {
      if (desired === "floating-pill") needPill = true;
      else if (desired === "floating-popover") needPopover = true;
    };
    for (const card of newCards) markNeeded(voiceCategoryHosts[voiceCardSurfaceCategory(card)].desiredHost);
    if (independentVoicePlacement && newMuteFailure) markNeeded(voiceCategoryHosts.notices.desiredHost);
    if (needPill) requestPill();
    if (needPopover) requestPopover();
  }, [voiceCards, voiceMuteFailure, independentVoicePlacement, voiceCategoryHosts, requestPill, requestPopover]);
  const openTrayHistory = useCallback(() => { setHistoryOpen(true); requestPopover(); }, [requestPopover]);
  const surfaceRoot = voicePlacement === "popover" ? popRoot : voicePlacement === "pill" ? pillRoot : null;
  const voiceCardOperations = useVoiceCardOperations(voiceCards);
  useVoiceAwayNotifications(
    {
      enabled: spokenNames && !standalone && independentVoicePlacement,
      independentPlacement: independentVoicePlacement,
      desktopVoice,
      desktopFloating,
      legacyInWindow: voicePlacement === "toast",
      placements: voicePlacements,
      cards: voiceCards,
      sound: alertSettings.sound,
      notifications: alertSettings.notifications,
    },
    voiceCardOperations,
  );
  const partitionedVoice = useMemo(() => {
    const pillCards = new Map<string, DashboardVoiceCard>();
    const popoverCards = new Map<string, DashboardVoiceCard>();
    const inWindow = new Map<VoiceInWindowZone, { cards: Map<string, DashboardVoiceCard>; hasMuteFailure: boolean; priority: number }>();
    const cardOriginZones = new Map<string, VoiceInWindowZone>();
    let pillHasMuteFailure = false;
    let popoverHasMuteFailure = false;
    let noticesOriginZone: VoiceInWindowZone | undefined;

    if (!independentVoicePlacement) {
      return {
        pillCards,
        popoverCards,
        pillHasMuteFailure,
        popoverHasMuteFailure,
        inWindow,
        activeInWindowStacks: [] as ActiveInWindowStackDescriptor[],
        cardOriginZones,
        noticesOriginZone,
      };
    }

    const ensureZone = (zone: VoiceInWindowZone) => {
      let bucket = inWindow.get(zone);
      if (!bucket) {
        bucket = { cards: new Map(), hasMuteFailure: false, priority: 0 };
        inWindow.set(zone, bucket);
      }
      return bucket;
    };

    for (const [id, card] of voiceCards) {
      const category = voiceCardSurfaceCategory(card);
      const resolved = voiceCategoryHosts[category];
      if (resolved.host === "floating-pill") {
        pillCards.set(id, card);
      } else if (resolved.host === "floating-popover") {
        popoverCards.set(id, card);
      } else {
        const bucket = ensureZone(resolved.zone);
        bucket.cards.set(id, card);
        bucket.priority = Math.max(bucket.priority, VOICE_SURFACE_CATEGORY_PRIORITY[category]);
        cardOriginZones.set(id, resolved.zone);
      }
    }

    if (voiceMuteFailure) {
      const resolved = voiceCategoryHosts.notices;
      if (resolved.host === "floating-pill") {
        pillHasMuteFailure = true;
      } else if (resolved.host === "floating-popover") {
        popoverHasMuteFailure = true;
      } else {
        const bucket = ensureZone(resolved.zone);
        bucket.hasMuteFailure = true;
        bucket.priority = Math.max(bucket.priority, VOICE_SURFACE_CATEGORY_PRIORITY.notices);
        noticesOriginZone = resolved.zone;
      }
    }

    const activeInWindowStacks: ActiveInWindowStackDescriptor[] = [...inWindow.entries()].map(([zone, bucket]) => ({
      zone,
      cards: [...bucket.cards.values()],
      hasMuteFailure: bucket.hasMuteFailure,
      priority: bucket.priority || VOICE_SURFACE_CATEGORY_PRIORITY.notices,
    }));

    return {
      pillCards,
      popoverCards,
      pillHasMuteFailure,
      popoverHasMuteFailure,
      inWindow,
      activeInWindowStacks,
      cardOriginZones,
      noticesOriginZone,
    };
  }, [independentVoicePlacement, voiceCards, voiceMuteFailure, voiceCategoryHosts]);
  const voiceStackCollisions = useVoiceStackCollisions(
    spokenNames && !standalone && independentVoicePlacement,
    partitionedVoice.activeInWindowStacks,
  );
  const bestVoiceFocusTarget = useMemo(() => {
    if (!spokenNames || standalone) return null;
    const candidates: VoiceFocusCandidate[] = [];
    let order = 0;
    const pushHostCandidates = (
      host: VoiceFocusHostId,
      cards: Iterable<DashboardVoiceCard>,
      hasMuteFailure: boolean,
      zone?: VoiceFocusZone,
    ) => {
      for (const card of cards) {
        candidates.push({
          host,
          cardId: card.id,
          priority: voiceCardFocusPriority(card),
          ...(zone ? { zone } : {}),
          order: order++,
        });
      }
      if (hasMuteFailure) {
        candidates.push({
          host,
          cardId: VOICE_MUTE_FAILURE_CARD_ID,
          priority: VOICE_FOCUS_PRIORITIES.settled,
          ...(zone ? { zone } : {}),
          order: order++,
        });
      }
    };
    if (!independentVoicePlacement) {
      const legacyHost = voiceCategoryHosts.countdown.host;
      if (!(legacyHost === "floating-popover" && historyOpen)) {
        pushHostCandidates(legacyHost, voiceCards.values(), false, legacyHost === "dashboard" ? "bottom-right" : undefined);
      }
      return selectVoiceFocusTarget(candidates);
    }
    pushHostCandidates("floating-pill", partitionedVoice.pillCards.values(), partitionedVoice.pillHasMuteFailure);
    if (!historyOpen) {
      pushHostCandidates("floating-popover", partitionedVoice.popoverCards.values(), partitionedVoice.popoverHasMuteFailure);
    }
    const compactZones = voiceStackCollisions?.compactZones;
    for (const [zone, bucket] of partitionedVoice.inWindow) {
      pushHostCandidates("dashboard", bucket.cards.values(), bucket.hasMuteFailure, compactZones?.has(zone) ? "compact-lane" : zone);
    }
    return selectVoiceFocusTarget(candidates);
  }, [spokenNames, standalone, independentVoicePlacement, historyOpen, voiceCategoryHosts, voiceCards, partitionedVoice, voiceStackCollisions]);
  useEffect(() => {
    window.missionDesktop?.reportVoiceFocusTarget?.(bestVoiceFocusTarget);
  }, [bestVoiceFocusTarget]);
  useEffect(() => () => {
    window.missionDesktop?.reportVoiceFocusTarget?.(null);
  }, []);
  useEffect(() => {
    if (standalone) return;
    return window.missionDesktop?.onFocusVoiceConfirmation?.((cardId) => {
      focusVoiceCardInDocument(document, cardId);
    });
  }, [standalone]);
  useEffect(() => {
    if (!trayHistory) { setHistoryOpen(false); return; }
    return window.missionDesktop?.onRecentlyHeard?.(openTrayHistory);
  }, [trayHistory, openTrayHistory]);
  useEffect(() => {
    const child = popRoot?.ownerDocument.defaultView;
    if (!historyOpen || !child) return;
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") closeTrayHistory(); };
    child.addEventListener("blur", closeTrayHistory);
    child.addEventListener("keydown", escape);
    return () => { child.removeEventListener("blur", closeTrayHistory); child.removeEventListener("keydown", escape); };
  }, [historyOpen, popRoot, closeTrayHistory]);
  // Remember a detour independently of the picker and of passed/skipped progress.
  const [practiceReturn, setPracticeReturn] = useState<PracticeReturn | null>(readPracticeReturn);
  const [inboxReturn, setInboxReturn] = useState<{
    inbox: InboxOpen;
    view: InboxViewBookmark;
    returnRoute: typeof route;
    pinnedReport: PinnedReport | null;
  } | null>(null);
  const practiceClosure = usePracticeClosure();
  useEffect(() => {
    savePracticeReturn(route.page === "settings" ? practiceReturn : null);
    if (route.page !== "settings" && route.page !== "voice-practice") setPracticeReturn(null);
    if (route.page !== "settings") setInboxReturn(null);
  }, [route.page, practiceReturn]);
  const openInboxSettings = useCallback((view: InboxViewBookmark) => {
    if (!inbox) return;
    // The notification click has already been handled. Only the bookmark
    // should decide which tab and row to show on return.
    const savedInbox = { ...inbox, dialogTarget: undefined };
    const savedRoute = route;
    const savedPinned = pinnedReport?.status === "ready" ? pinnedReport : null;
    navigate({ page: "settings", category: "inbox" }, (allowed) => {
      if (!allowed) return;
      setInboxReturn({ inbox: savedInbox, view, returnRoute: savedRoute, pinnedReport: savedPinned });
      setInbox(null);
    });
  }, [inbox, route, pinnedReport, navigate]);
  const returnToInbox = useCallback(() => {
    if (!inboxReturn) return;
    const saved = inboxReturn;
    navigate(saved.returnRoute, (allowed) => {
      if (!allowed) return;
      setInboxReturn(null);
      setPinnedReport(saved.pinnedReport);
      setInbox({ ...saved.inbox, restoreView: saved.view });
    });
  }, [inboxReturn, navigate]);
  const openVoiceSetup = useCallback(() => openSettingsAnchor("setup", "setup/family-voice"), [openSettingsAnchor]);
  const openForemanTrust = useCallback(
    (): void => openSettingsAnchor("trust", "trust/matrix"),
    [openSettingsAnchor],
  );
  /**
   * The door a refused launch offered, opened.
   *
   * The destination comes from the same record the refusal's label came from, so the control
   * cannot promise Trust and land on Workflows - and the daemon names which of the two halves
   * of Live delivery's authorization is missing rather than this guessing.
   */
  const openLaunchFix = useCallback(
    (fix: WorkflowLaunchFix): void => {
      const door = WORKFLOW_LAUNCH_FIX_DOORS[fix];
      openSettingsAnchor(door.category, door.anchor);
    },
    [openSettingsAnchor],
  );
  /**
   * The door an environment warning in the dispatch form offers, opened: that check's own
   * Setup row, which carries the remedy (the Install button, or the command to run).
   *
   * Re-reads the setup snapshot too. The dispatch form asked the machine a moment ago, but
   * the Setup panel shows what was read at startup, and a row the operator was just sent to
   * must not be missing because the warning is newer than the snapshot.
   */
  const refreshSetup = setup.refresh;
  const openEnvironmentFix = useCallback(
    (check: EnvironmentCheckId): void => {
      void refreshSetup();
      openSettingsAnchor("setup", setupRowAnchor({ source: "environment-check", id: check }));
    },
    [openSettingsAnchor, refreshSetup],
  );
  // Re-read for the same reason: the index may have changed since startup.
  const openRepositorySetup = useCallback((): void => {
    void refreshSetup();
    openSettingsAnchor("setup", SETUP_REPOSITORY_ANCHORS.add);
  }, [openSettingsAnchor, refreshSetup]);
  // The empty fleet offers Dispatch and repository setup only while Setup's reading says
  // nothing is indexed, so an install with repositories keeps the fleet it always had.
  const noRepositories = setup.view ? setupReportsNoRepositories(setup.view.rows) : false;
  const refreshSetupReading = useCallback((): void => { void refreshSetup(); }, [refreshSetup]);
  const [scoutsTabRequest, setScoutsTabRequest] = useState<{ sessionId: string; nonce: number } | null>(null);
  const [intentTabRequest, setIntentTabRequest] = useState<{ sessionId: string; nonce: number } | null>(null);
  const [workflowsTabRequest, setWorkflowsTabRequest] = useState<{
    sessionId: string;
    nonce: number;
  } | null>(null);
  // Console and Board own a session's diff as a detail tab. The nonce makes a new
  // request observable when the same session/fix is opened again.
  const [diffTabRequest, setDiffTabRequest] = useState<{
    sessionId: string;
    commit: string | null;
    nonce: number;
  } | null>(null);
  const [resetSessionId, setResetSessionId] = useState<string | null>(null);
  const [completeSessionId, setCompleteSessionId] = useState<string | null>(null);
  /** Set while the Complete dialog is Restart's offer, so it can say why it opened. */
  const [restartPrompt, setRestartPrompt] = useState<{ sessionId: string; sameProfile: boolean } | null>(null);
  const [killSessionId, setKillSessionId] = useState<string | null>(null);
  const [requeueSessionId, setRequeueSessionId] = useState<string | null>(null);
  // The session the Return to backlog confirm was showing when it sent its request. Requeueing
  // a live task cancels it first, which takes its session off the fleet while the request is
  // still pending, so from that moment the dialog renders from this snapshot and is no longer
  // closed by the session leaving - a failed re-file must still be read in the dialog.
  const [requeueSentFor, setRequeueSentFor] = useState<Session | null>(null);
  const [workflowBindingTarget, setWorkflowBindingTarget] = useState<WorkflowBindingTarget | null>(null);
  // Bumped for a session each time it's reset. The compose boxes are uncontrolled
  // (their text is parked in the draft map, not React state), so clearing the map
  // alone leaves a box that's OPEN at reset still showing the old text - the same
  // way clearing the queue wouldn't empty an open panel if the panel weren't driven
  // by pushed state. This nonce is the reply box's remount key, so a reset re-hydrates
  // it from the now-empty draft, matching how reset visibly clears the queue.
  const [resetNonces, setResetNonces] = useState<Record<string, number>>({});
  const files = useSessionFilesStore(connected);
  // The controller object is rebuilt on every file change; its methods are `useCallback`-stable,
  // so callbacks below depend on these rather than on `files`.
  const { drop: dropFiles, ensure: ensureFiles, flush: flushFiles, probe: probeFile, select: selectFile } = files;

  // A session was reset: forget its half-written messages and conversation history,
  // then bump its nonce so open conversation state reseeds from the cleared stores.
  const onSessionReset = useCallback((id: string) => {
    dropMessageDrafts(id);
    dropHistory(id);
    dropFiles(id);
    setResetNonces((m) => ({ ...m, [id]: (m[id] ?? 0) + 1 }));
  }, [dropFiles]);
  // Which session title is being edited (its inline rename box is open). App owns
  // this so the rename shortcut and a title click drive the same session.
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  // The operator's Top bar choices (Settings > Display). Hiding Search drops any term the box
  // held: a filter with no box on screen would leave the fleet missing cards with nothing
  // saying why.
  const topbarLayout = useTopbarLayout();
  const searchShown = isTopbarItemShown(topbarLayout, "search");
  useEffect(() => {
    if (!searchShown) setFilter("");
  }, [searchShown]);

  // The single source of truth for "is an overlay open". Populated by the overlays
  // themselves as they mount (see Overlay.tsx), so the guards below can never fall out
  // of step with what is actually on screen - which is what used to happen when a new
  // overlay was added and one of the lists here was missed.
  const overlays = useOverlayHost();
  const contextMenuRef = useRef<ContextMenuHandle>(null);

  // Read by the global key handler below instead of closing over `overlays` directly.
  // That handler is installed by a passive effect, so a closure over `overlays` keeps the
  // value from the render BEFORE the overlay opened until the next passive flush - and a
  // keydown arriving in that interval drives the session behind the overlay. Synced in a
  // layout effect, which runs in the same commit as the overlay's own registration
  // (Overlay.tsx), so the guard is never behind what is on screen.
  const overlaysRef = useRef(overlays);
  useLayoutEffect(() => {
    overlaysRef.current = overlays;
  }, [overlays]);
  const isOverlayOpen = useCallback(() => overlaysRef.current.anyOpen, []);

  // The native "Settings…" menu item (⌘,) pushes here over IPC; the topbar gear navigates
  // to the same route directly. No-op in a plain browser (no preload bridge).
  //
  // The IPC channel is reused exactly as it was - `mission:open-settings`, main and preload
  // untouched - because what changed is what the renderer DOES with it, not what the shell
  // sends. Only this listener's body is a navigation now.
  useEffect(
    () =>
      window.missionDesktop?.onOpenSettings(() => {
        navigate({ page: "settings", category: DEFAULT_SETTINGS_CATEGORY });
      }),
    [navigate],
  );

  // Live element + imperative-handle maps for the keyboard-selected session.
  const sessionEls = useRef<Map<string, HTMLElement>>(new Map());
  const actionHandles = useRef<Map<string, ActionBarHandle>>(new Map());
  // Board workflow disclosures stay local to their tiles, but the global, rebindable
  // expand action needs to drive the selected one through the exact same transition as
  // its Show full workflow / Collapse workflow button.
  const workflowDisclosureHandles = useRef<Map<string, WorkflowDisclosureHandle>>(new Map());
  const launcherHandles = useRef<Map<string, SessionLaunchersHandle>>(new Map());
  const findHandles = useRef<Map<string, TranscriptFindHandle>>(new Map());
  // The session whose find was asked for before its transcript existed. Held for exactly
  // one mount: `registerFind` replays it and clears it, so revealing a conversation for
  // some other reason later never opens a find nobody asked for.
  const pendingFind = useRef<string | null>(null);
  const detailScrollers = useRef<Map<
    string,
    (
      direction: -1 | 1,
      fromReader: boolean,
      distance: TranscriptScrollDistance,
    ) => boolean
  >>(new Map());
  // Tab cycles the open detail's tabs (Conversation -> Work queue -> Gate -> Diff -> Files);
  // ConsoleDetail owns that state, so it registers a stepper here that App's global key
  // handler drives. "edge" means there is no further tab that way - forward it clamps, back
  // it hands the keyboard to the rail. Shared by the console and the board drill-in, which
  // mount the same ConsoleDetail.
  const readerTabbers = useRef<Map<string, (dir: -1 | 1) => "moved" | "edge">>(new Map());
  // The board's arrow cursor, armed to take DOM focus once the tile it names has
  // rendered. Same one-shot ref as above, for the same reason.
  const pendingTileFocus = useRef<string | null>(null);
  // A selection chord the board's overview had no action bar to run yet: it opens the
  // drill-in and this holds what to do against the bar that mounts with it.
  const pendingBarAction = useRef<{ id: string; run: keyof ActionBarHandle } | null>(null);
  // The open session whose shortcut needs the built-in conversation window, which has the action
  // bar, search and terminal buttons. Used until that session is closed.
  const [builtInWindowFor, setBuiltInWindowFor] = useState<string | null>(null);
  // Only the built-in conversation window has a message box.
  useEffect(() => subscribeAnyComposerFocus(setBuiltInWindowFor), []);
  // A launcher chord may have to reveal the conversation pane before its button exists.
  // Registration below consumes this the moment that exact session's toolbar mounts.
  const pendingLauncherAction = useRef<{
    id: string;
    run: keyof SessionLaunchersHandle;
  } | null>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const topbarRef = useRef<HTMLElement>(null);
  const committedIdleSections = useRef<IdleRailSections["sections"] | undefined>(undefined);

  const registerEl = useCallback((id: string, el: HTMLElement | null) => {
    if (el) {
      sessionEls.current.set(id, el);
      return;
    }
    const previous = sessionEls.current.get(id);
    sessionEls.current.delete(id);
    const idleSectionRow = ".has-idle-sections .rail-row";
    if (previous !== document.activeElement || !previous?.matches(idleSectionRow)) return;
    const rail = previous.closest(".has-idle-sections");
    // A status update can remount a session under a different heading. Let React attach
    // the replacement ref and keep any focus the operator has already moved elsewhere.
    queueMicrotask(() => {
      if (document.activeElement !== document.body) return;
      const replacement = sessionEls.current.get(id);
      if (replacement?.matches(idleSectionRow)) {
        replacement.focus({ preventScroll: true });
        replacement.scrollIntoView({ block: "nearest", inline: "nearest" });
        return;
      }
      const destination = committedIdleSections.current?.find((section) =>
        !section.expanded && section.sessionIds.includes(id));
      const heading = destination && rail?.querySelector<HTMLButtonElement>(
        `.idle-rail-section-toggle[data-idle-section="${CSS.escape(destination.key)}"]`,
      );
      (heading ?? idleRailFocusFallback(rail))?.focus();
    });
  }, []);

  const registerWorkflowDisclosure = useCallback(
    (id: string, handle: WorkflowDisclosureHandle | null) => {
      if (handle) workflowDisclosureHandles.current.set(id, handle);
      else workflowDisclosureHandles.current.delete(id);
    },
    [],
  );

  // The rail row is a RailRow in BOTH the console rail and the board drill-in column, so
  // this focuses the left-bar selection in either layout. `.cdetail` is ConsoleDetail's
  // root, shared by both details - the guard keeps an arrow walk from yanking the cursor
  // out of an editor that is NOT the reader (the topbar filter).
  const focusReaderRail = useCallback((id: string) => {
    const active = document.activeElement as HTMLElement | null;
    const activeEditor = active?.closest("input, textarea, select, [contenteditable='true']");
    if (activeEditor && !active?.closest(".cdetail")) return;
    // A folded rail draws no rows, so no row is registered for the id. The strip that stands
    // in for them takes the keyboard instead: leaving the reader must still leave it, or every
    // Escape would land back inside the reader and the next one could never peel further.
    const target = sessionEls.current.get(id)
      ?? document.querySelector<HTMLElement>(".idle-rail-section-toggle[data-contains-selection]")
      ?? document.querySelector<HTMLElement>(".session-rail-strip");
    target?.focus({ preventScroll: true });
    if (target?.closest(".has-idle-sections")) {
      target.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, []);

  const focusReaderBody = useCallback(() => {
    // Files Preview has a reader inside the detail body. Enter it directly so the next
    // vertical arrow scrolls the document; before Tab, those arrows belong to the file list.
    // Every other tab lands on the body itself, preserving the conversation reader ring.
    const target = document.querySelector<HTMLElement>(".cdetail .file-preview-reader")
      ?? document.querySelector<HTMLElement>(".cdetail .detail-body")
      ?? document.querySelector<HTMLElement>(".plugin-window .plugin-frame");
    target?.focus({ preventScroll: true });
  }, []);

  const registerActions = useCallback((id: string, handle: ActionBarHandle | null) => {
    if (handle) actionHandles.current.set(id, handle);
    else actionHandles.current.delete(id);
  }, []);

  const registerLaunchers = useCallback(
    (id: string, handle: SessionLaunchersHandle | null) => {
      if (!handle) {
        launcherHandles.current.delete(id);
        return;
      }
      launcherHandles.current.set(id, handle);
      const pending = pendingLauncherAction.current;
      if (!pending || pending.id !== id) return;
      pendingLauncherAction.current = null;
      handle[pending.run]();
    },
    [],
  );

  const registerFind = useCallback(
    (id: string, handle: TranscriptFindHandle | null) => {
      if (!handle) {
        findHandles.current.delete(id);
        return;
      }
      findHandles.current.set(id, handle);
      // The chord fired while this panel was still unmounted; the reveal it asked for
      // has now happened, so honour the original keystroke.
      if (pendingFind.current !== id) return;
      pendingFind.current = null;
      handle.open();
    },
    [],
  );

  const registerDetailScroll = useCallback((
    id: string,
    scroll: ((
      direction: -1 | 1,
      fromReader: boolean,
      distance: TranscriptScrollDistance,
    ) => boolean) | null,
  ) => {
    if (scroll) detailScrollers.current.set(id, scroll);
    else detailScrollers.current.delete(id);
  }, []);

  const registerReaderTab = useCallback(
    (id: string, nav: ((dir: -1 | 1) => "moved" | "edge") | null) => {
      if (nav) readerTabbers.current.set(id, nav);
      else readerTabbers.current.delete(id);
    },
    [],
  );

  /**
   * A kill landed: close whatever detail it was ordered from, straight away.
   *
   * The session does NOT leave the list when it dies - it is marked `exited` and lingers
   * ~8s before eviction, and only then does the reconciliation effect below drop the
   * selection. Until then the board stayed drilled into a transcript that can no longer
   * change, its action bar already gone, with Escape the only way out. Killing is the one
   * gesture that ends the reason the detail was open, so it takes the detail with it.
   *
   * Which layer that is is the layout's answer, not this callback's. `detailLayer` is the
   * same split Escape peels one press at a time.
   */
  const onKilled = useCallback(
    (id: string) => {
      const layer = detailLayer(layout);
      if (layer === "board") {
        // The board's drill-in holds no id of its own - it is whatever is selected - so
        // "was this kill ordered from inside it" is asked of the selection.
        if (selectedId === id) setBoardOpen(false);
        return;
      }
      setSelectedId((cur) => (cur === id ? null : cur));
    },
    [layout, selectedId],
  );

  const closeDispatch = useCallback(() => requestDispatch(null), [requestDispatch]);
  const followUpRequest = dispatchRequest?.kind === "new" && dispatchRequest.followUp ? dispatchRequest : null;
  const closeDispatchOpening = useCallback(() => {
    setDispatchRequest(current => {
      const activeFollowUp = current?.kind === "new" && current.followUp ? current : null;
      return activeFollowUp === followUpRequest ? null : current;
    });
  }, [followUpRequest]);
  const closeComplete = useCallback(() => {
    setCompleteSessionId(null);
    setRestartPrompt(null);
  }, []);
  /**
   * Restart succeeded somewhere - a card menu, the band, the dock or the
   * Residents page - and left the original task open. Offer to complete it now, with the
   * ordinary Complete dialog over whatever page the operator is on; Cancel keeps it open, and
   * the replaced session's band keeps the offer afterwards.
   */
  const promptRestartCompletion = useCallback((replacedTaskId: string, sameProfile: boolean) => {
    const session = sessionsRef.current.find((candidate) => candidate.task?.id === replacedTaskId);
    if (!session) return;
    setRestartPrompt({ sessionId: session.id, sameProfile });
    setCompleteSessionId(session.id);
  }, []);
  /**
   * Open the dispatch modal over a backlog task.
   *
   * Replaces whatever was asked before, so one modal is over one thing, and closing it goes
   * all the way out rather than dropping back onto a new-dispatch form nobody asked for.
   */
  const openTaskEditor = useCallback((taskId: string) => {
    requestDispatch({ kind: "edit", taskId });
  }, [requestDispatch]);
  /** The other way in - the topbar button and the dispatch chord - and its mirror image. */
  const openDispatch = useCallback(() => requestDispatch(current => current?.kind === "repair-follow-up"
    ? { kind: "new", followUp: current.followUp } : { kind: "new" }), [requestDispatch]);
  /** Dispatch in Resident mode on one profile: the Residents page's Launch. */
  const openResidentLaunch = useCallback(
    (profileId: string) => requestDispatch({ kind: "resident", profileId }),
    [requestDispatch],
  );
  /**
   * The third way in: a Library strategy launcher, which opens the same modal already in
   * Ensemble mode on that strategy.
   *
   * Written as its own request rather than as a flag beside an open one, so an ordinary
   * Dispatch after one of these - which writes `new` over it - is an ordinary Dispatch rather
   * than an Ensemble the operator did not ask for.
   */
  const launchEnsemble = useCallback((strategyId: EnsembleStrategyId) => {
    requestDispatch({ kind: "ensemble", strategyId });
  }, [requestDispatch]);
  const closeMissions = useCallback(() => {
    setMissionsOpen(false);
    setMissionsTarget(null);
  }, []);
  /**
   * Open Recurring Missions, optionally deep-linked to one schedule's run history.
   *
   * Stands the other operator overlays down first - opening Missions from a Sitrep row or
   * a dispatch surface should not leave one hanging behind it - then opens with the deep
   * link a generated task's provenance mark supplied. Nothing here reads a schedule table:
   * the panel consumes the live SSE catalog and fetches history on demand.
   */
  const onOpenSchedule = useCallback(
    (scheduleId: string, occurrenceId?: string, scheduledFor?: number) => {
      setReportOpen(false);
      closeDispatch();
      setMissionsTarget({
        scheduleId,
        occurrenceId: occurrenceId ?? null,
        scheduledFor: scheduledFor ?? null,
      });
      setMissionsOpen(true);
    },
    [closeDispatch],
  );
  const openMissions = useCallback(() => {
    setReportOpen(false);
    closeDispatch();
    setMissionsTarget(null);
    setMissionsOpen(true);
  }, [closeDispatch]);

  // The formatting store, read here so the palette can flip that toggle from any page.
  // `AppearancePanel` reads the same module-level store, so there is no second copy.
  const [richText, setRichText] = useRichText();
  // The guided-dispatch preference, read here for the same reason: the palette may flip it
  // from any page, and `DispatchSettingsPanel` and the dispatch modal's header switch read
  // the same module-level store, so this is a third reader of one value rather than a copy.
  const [guidedDispatch, setGuidedDispatch] = useGuidedDispatch();
  const { showToursOnStartup, announcedTours, namePromptSeen } = useUiConfig();
  const tourPreferenceHydrated = useUiConfigHydrated();
  const namePromptPending = tourPreferenceHydrated && !namePromptSeen && !standalone;
  // List a tour only while its required feature is on.
  const catalog = useMemo(
    () => tourCatalog(availableTourEntries({ voice: spokenNames })),
    [spokenNames],
  );
  const announcedToursRef = useRef(announcedTours);
  announcedToursRef.current = announcedTours;
  /**
   * The new tour this profile is owed an announcement of, or null - from the daemon's record and
   * this browser's midway-dismissal debt, read afresh on every ask. The debt lives in shared
   * `localStorage`, and another window can announce the tour and settle it at any moment, so no
   * copy of it is kept: a startup opening that waited behind another dialog, and a Browse tours
   * opening, both decide from what is owed now. Nothing is owed before hydration, because the
   * cache cannot say whether a profile predates a tour.
   */
  const owedTourAnnouncement = useCallback((): TourId | null => (
    uiConfigHydrated()
      ? pendingTourAnnouncement(
        withOwedAnnouncements(announcedToursRef.current, readOwedAnnouncements()),
        catalog.map((entry) => entry.id),
      )
      : null
  ), [catalog]);
  const startupTourHandled = useRef(false);
  /**
   * The daemon's `announcedTours` has been re-read for the automatic opening about to happen.
   * Cleared whenever that opening has to wait again, so the record is confirmed at the moment it
   * opens rather than at some earlier one.
   */
  const startupAnnouncementConfirmed = useRef(false);
  const startupAnnouncementChecking = useRef(false);
  /**
   * Counts every time the startup opening is made to wait. A confirming read counts only if no
   * wait happened between its start and its landing: a dialog that opened meanwhile can stay open
   * while another window announces the tour, so that read says nothing about the moment the
   * picker can actually open, and the decision reads again then.
   */
  const startupAnnouncementWaits = useRef(0);
  /** Re-runs the startup decision once a confirming read lands. */
  const [startupRecheck, setStartupRecheck] = useState(0);
  const [tourPickerOpen, setTourPickerOpen] = useState(false);
  /** The tour the open picker announces, captured as it opened. */
  const [tourPickerFeatured, setTourPickerFeatured] = useState<TourId | null>(null);
  const tourPickerOrigin = useRef<FocusBookmark>(captureFocusBookmark(null));
  const [tourPreferenceSaving, setTourPreferenceSaving] = useState(false);
  const tourPreferenceSavingRef = useRef(false);
  const [tourPreferenceError, setTourPreferenceError] = useState(false);

  const openTourPicker = useCallback((
    origin = captureFocusBookmark(document.activeElement),
    fromPalette = false,
  ): void => {
    if (activeTourRef.current || (fromPalette
      ? !overlaysRef.current.onlyOpen(OVERLAY_IDS.palette)
      : !overlaysRef.current.onlyOpen(OVERLAY_IDS.whatsNew))) return;
    startupTourHandled.current = true;
    // A palette opened from the document root has no focusable invoker to return to.
    tourPickerOrigin.current = origin.element === document.body
      ? captureFocusBookmark(null) : origin;
    // Whichever way the picker opens, the first opening that features a new tour is its
    // announcement, and recording it lets the next window honor the startup preference again.
    // A refused write rolls back and the next window announces it once more; nothing to report.
    const featured = owedTourAnnouncement();
    setTourPickerFeatured(featured);
    if (featured) {
      const recorded = recordTourAnnouncements(
        announcedToursRef.current,
        catalog.map((entry) => entry.id),
      );
      // Only debts that existed as this write began are its to settle: the operator can start
      // the tour from this very picker and leave it midway before the write lands, and that
      // newer dismissal must survive it.
      const mark = owedAnnouncementsMark();
      void updateUiConfig({ announcedTours: recorded }).then((saved) => {
        if (saved) settleOwedAnnouncements(recorded, undefined, mark);
      });
    }
    setTourPickerOpen(true);
  }, [catalog, owedTourAnnouncement]);

  const closeTourPicker = useCallback((): void => {
    setTourPickerOpen(false);
    // Restore synchronously on dismissal only. A successful handoff lets the tour own focus.
    if (!restoreFocusBookmark(tourPickerOrigin.current)) {
      tourTargets.get("setup:settings-gear")?.focus();
    }
  }, [tourTargets]);

  const saveTourPreference = useCallback(async (next: boolean): Promise<void> => {
    if (!tourPreferenceHydrated || tourPreferenceSavingRef.current) return;
    tourPreferenceSavingRef.current = true;
    setTourPreferenceSaving(true);
    setTourPreferenceError(false);
    const saved = await updateUiConfig({ showToursOnStartup: next });
    setTourPreferenceError(!saved);
    tourPreferenceSavingRef.current = false;
    setTourPreferenceSaving(false);
  }, [tourPreferenceHydrated]);
  /**
   * Runtime get/set for the settings toggles the palette may flip in place.
   *
   * Three of the five are wired, and the other two are `null` ON PURPOSE. `buildSettingsBindings`
   * already states the rule: a source that has not loaded gets NO binding, and the control
   * degrades to a jump rather than drawing a switch for a value nobody has read. Auto mode and
   * the Skills master switch are backed by daemon configs that the Settings page alone polls
   * (`useHarnesses`, `useSkills`, deliberately scoped to that page so they stop polling when
   * you leave it) - so from a palette that opens on ANY page there is no loaded value for
   * them, and they jump to their panel, consistently, from everywhere.
   *
   * The formatting and guided-dispatch toggles are browser-local stores with shipped defaults
   * and cost telemetry is already App-owned, so all three are honestly bindable wherever the
   * palette opens.
   */
  const featureFlagsSettings = useFeatureFlagsSettings(featureFlags, hasSnapshot && connected, subscribeFeatureFlags);
  // Owned here beside the flags' settings: its confirmed state is the event stream's, which App holds.
  const shapingSettings = useShapingSettings(shaping, hasSnapshot && connected, subscribeShaping);
  const { status: costStatus, update: updateCost } = cost;
  // Settings → Inbox's toggles, bindable from the palette only while the preview lists them.
  const uiInboxCategories = useUiConfig().inbox.categories;
  const paletteInboxCategories = resolveFeatureFlag(INBOX_TITLE_BAR_FLAG_ID, featureFlags) ? uiInboxCategories : null;
  const paletteBindings = useMemo(
    () =>
      buildSettingsBindings({
        formatMessages: { value: richText, set: setRichText },
        guidedDispatch: { value: guidedDispatch, set: setGuidedDispatch },
        featureFlags: featureFlagsSettings,
        ...(paletteInboxCategories ? { inboxCategories: { value: paletteInboxCategories, set: setInboxCategory } } : {}),
        autoMode: null,
        skillsEnabled: null,
        costTrack: costStatus
          ? { value: costStatus.config.enabled, set: (v) => void updateCost({ enabled: v }) }
          : null,
      }),
    [richText, setRichText, guidedDispatch, setGuidedDispatch, costStatus, updateCost, featureFlagsSettings, paletteInboxCategories],
  );
  /**
   * Session names, for the run rows that are bound to one.
   *
   * Derived here rather than passed whole, so the palette's dependency is honestly "the names
   * on the cards" rather than "the fleet" - sessions are not a searchable kind yet, and this
   * keeps the index unable to become one by accident.
   */
  const sessionNames = useMemo(
    () => new Map(sessions.map((session) => [session.id, session.name])),
    [sessions],
  );
  /**
   * The live residents in the order the drawer, the dock and `⌥1`…`⌥9` share. One derivation
   * for the drawer's cards, the jump keys and the palette's resident rows.
   */
  const spokenCardNames = voiceCardsShowSpokenNames(voice);
  // Which sessions are residents, joined through their task to the live run that launched
  // them: the marker and pin from that run's pinned revision. One join, handed to every
  // layout, and its pins reach `orderSessions` here and in both views from the same map.
  const residentBySession = useMemo(
    () => residentMarksBySession(sessions, residentRuns, residentProfiles, spokenCardNames),
    [sessions, residentRuns, residentProfiles, spokenCardNames],
  );
  const residentEntries = useMemo(
    () => residentDrawerEntries(residentRuns, residentProfiles, sessions, spokenCardNames, residentBySession),
    [residentRuns, residentProfiles, sessions, spokenCardNames, residentBySession],
  );
  // The fleet filter matches a call sign whenever voice can hear you (`voiceCardsShowSpokenNames`).
  // A session card keeps its title and draws its call sign beside it only while Always-on listens
  // or the Push-to-talk shortcut is held (`voiceCardsShowCallSigns`).
  const allCallSigns = useMemo(() => {
    const out = new Map<string, string>();
    if (!spokenCardNames) return out;
    for (const session of sessions) {
      const callSign = sessionCallSign(session);
      if (callSign) out.set(session.id, callSign);
    }
    return out;
  }, [sessions, spokenCardNames]);
  const noCallSigns = useMemo(() => new Map<string, string>(), []);
  const cardCallSignElements = voiceCardsShowCallSigns(voice) ? allCallSigns : noCallSigns;
  // The filter and both card surfaces share each run's feedback across menu and card unmounts.
  const [residentLoopFeedback, setResidentLoopFeedback] = useState<ReadonlyMap<string, ResidentLoopFeedback>>(() => new Map());
  const updateResidentLoopFeedback = useCallback((runId: string, feedback: ResidentLoopFeedback) => {
    setResidentLoopFeedback((current) => {
      const next = new Map(current);
      if (feedback.busy || feedback.error) next.set(runId, feedback);
      else next.delete(runId);
      return next;
    });
  }, []);
  useEffect(() => {
    if (residentLoopFeedback.size === 0) return;
    const live = new Set(residentRuns.map((run) => run.id));
    if ([...residentLoopFeedback.keys()].every((id) => live.has(id))) return;
    setResidentLoopFeedback((current) => new Map([...current].filter(([id]) => live.has(id))));
  }, [residentRuns, residentLoopFeedback]);
  const pendingReviews = useMemo(() => reviews.filter((review) => review.status === "pending"), [reviews]);
  const fleetQuery = filter.trim();
  const residentSearchNow = useNow(route.page === "fleet" && Boolean(fleetQuery) && residentRuns.some((run) => run.nextWakeAt !== null));
  const visibleResidentEntries = useMemo(() => {
    if (!residentDrawerShown || !fleetQuery) return residentEntries;
    return residentEntries.filter((entry) =>
      matchesResidentDrawerFilter(entry, fleetQuery, pendingReviews, residentSearchNow,
        residentLoopFeedback.get(entry.run.id)?.error));
  }, [residentDrawerShown, fleetQuery, residentEntries, pendingReviews, residentSearchNow, residentLoopFeedback]);
  // The drawer always has a card selected while it is on screen: the one it was asked to open
  // on, or the one it last had while that resident is still live, else the first needing you.
  useEffect(() => {
    if (!residentDrawerShown) return;
    if (residentEntries.some((entry) => entry.session && entry.session.id === residentDrawerSelected)) return;
    setResidentDrawerSelected(defaultResidentSelection(residentEntries));
  }, [residentDrawerShown, residentEntries, residentDrawerSelected]);
  const paletteResidents = useMemo(
    () => residentEntries.flatMap((entry) => {
      if (!entry.session) return [];
      const state = stateDisplay(entry.session);
      return [{
        sessionId: entry.session.id,
        name: entry.mark.name,
        label: entry.mark.label,
        state: state.label,
        attention: state.tone === "attention",
      }];
    }),
    [residentEntries],
  );
  /** Everything the palette's providers read, in one object. */
  const paletteStores = useMemo<PaletteStores>(
    () => ({
      workflows: workflowSummaries,
      runs: workflowRuns,
      ensembles: ensembleSummaries,
      personas,
      sessionActions,
      schedules,
      sessionNames,
      residents: paletteResidents,
      settingsBindings: paletteBindings,
      featureFlags,
      achievements: achievementsOn,
      copilot: copilotOn,
      pluginPages: pluginScreens,
      ...(workStreamsOn
        ? {
            workStreams: {
              open: workStreamsCatalogue.totals.open,
              archived: workStreamsCatalogue.totals.archived,
              openStreams: workStreamsCatalogue.openStreams,
              defaultCounts: workStreamsCatalogue.defaultCounts,
              activeFilter:
                route.page === "fleet"
                  ? workStreamResolution.kind === "default"
                    ? "default"
                    : workStreamResolution.kind === "stream"
                      ? workStreamResolution.stream.id
                      : "all"
                  : "all",
            },
          }
        : {}),
    }),
    [
      achievementsOn,
      copilotOn,
      pluginScreens,
      featureFlags,
      workStreamsOn,
      workStreamsCatalogue.totals,
      workStreamsCatalogue.openStreams,
      workStreamsCatalogue.defaultCounts,
      route.page,
      workStreamResolution,
      paletteResidents,
      workflowSummaries,
      workflowRuns,
      ensembleSummaries,
      personas,
      sessionActions,
      schedules,
      sessionNames,
      paletteBindings,
    ],
  );

  const workStreamsPickerContext = useMemo<WorkStreamsPickerContext>(
    () => ({
      enabled: workStreamsOn,
      openStreams: workStreamsCatalogue.openStreams,
      streamsById: workStreamsCatalogue.byId,
      totals: workStreamsCatalogue.totals,
      hasMoreOpen: workStreamsCatalogue.hasMoreOpen,
      loadingMoreOpen: workStreamsCatalogue.loadingMoreOpen,
      openLoadError: workStreamsCatalogue.openLoadError,
      onLoadMoreOpen: () => void workStreamsCatalogue.loadMoreOpen(),
      ensureStreamDetail: workStreamsCatalogue.ensureStreamDetail,
    }),
    [workStreamsOn, workStreamsCatalogue],
  );

  /**
   * The session See the work opens its third stop on, chosen before the run is committed.
   * An empty fleet answers null, which is what makes the tour start its own Chat preview.
   */
  const pickSeeWorkSession = useCallback((): string | null => (
    selectedId && sessions.some((session) => session.id === selectedId)
      ? selectedId
      : (sessions[0]?.id ?? null)
  ), [selectedId, sessions]);

  /** Clear the previous See the work run's temporary state and resolve the repo it needs. */
  const beginSeeWorkRun = useCallback((run: TourRun): void => {
    seeWorkTourPreviewTaskIdRef.current = null;
    seeWorkTourPreviewStartedRef.current = null;
    setSeeWorkTourPreviewTaskId(null);
    setSeeWorkTourPreviewError(null);
    setSeeWorkTourTaskId(null);
    setSeeWorkTourBriefReady(false);
    const preferredRepo = run.sessionId
      ? sessions.find((session) => session.id === run.sessionId)?.repoRoot ?? null
      : tasks.find((task) => taskHasRepository(task) && task.repoRoot)?.repoRoot ?? null;
    setSeeWorkTourRepoRoot(preferredRepo);
    if (preferredRepo) return;
    void fetchRepos().then((repos) => {
      if (activeTourRef.current?.id !== run.id) return;
      const repoRoot = repos[0] ?? null;
      setSeeWorkTourRepoRoot(repoRoot);
      if (!repoRoot && run.sessionId === null) {
        setSeeWorkTourPreviewError("No git repository is available for the tour conversation.");
      }
    });
  }, [sessions, tasks]);

  /**
   * The version of the built-in workflow the tour teaches, and so the only version whose runs
   * it will open. Null until the catalog lands, or if the built-in is not published here.
   */
  const libraryTourWorkflowVersion = useMemo((): number | null => (
    workflowSummaries.find((workflow) => workflow.id === NO_MISTAKES_REVIEW_WORKFLOW_ID)
      ?.publishedVersion ?? null
  ), [workflowSummaries]);

  /** The run the Library tour pins when it starts. The rule itself lives with the tour. */
  const pickLibraryTourRun = useCallback((): LibraryTourRun | null => (
    selectLibraryTourRun(
      workflowRuns,
      new Set(sessions.map((session) => session.id)),
      libraryTourWorkflowVersion,
    )
  ), [libraryTourWorkflowVersion, sessions, workflowRuns]);

  /** Pin that run on this Library tour run. The tour creates nothing else to reclaim. */
  const beginLibraryRun = useCallback((): void => {
    setLibraryTourRun(pickLibraryTourRun());
  }, [pickLibraryTourRun]);

  /** The session whose chip and dialog the workflows tour stands on, armed sessions first. */
  const pickWorkflowsTourSession = useCallback((): string | null => (
    selectWorkflowsTourSession(
      sessions.map((session) => session.id),
      new Set(
        workflowBindingSummaries
          .filter((binding) => binding.state === "active" && binding.sessionId)
          .map((binding) => binding.sessionId!),
      ),
    )
  ), [sessions, workflowBindingSummaries]);

  /**
   * Clear the previous workflows tour run's temporary state, and on an empty fleet resolve
   * the repository its temporary conversation needs - the same launch See the work's
   * preview uses, because the two stops that point at a binding chip and the Bind workflow
   * dialog need a session desk to exist, whichever session it is.
   */
  const beginWorkflowsTourRun = useCallback((run: TourRun): void => {
    workflowsTourPreviewTaskIdRef.current = null;
    workflowsTourPreviewStartedRef.current = null;
    setWorkflowsTourPreviewTaskId(null);
    setWorkflowsTourPreviewError(null);
    if (run.sessionId !== null) {
      setWorkflowsTourRepoRoot(null);
      return;
    }
    const preferredRepo = tasks.find((task) => taskHasRepository(task) && task.repoRoot)?.repoRoot ?? null;
    setWorkflowsTourRepoRoot(preferredRepo);
    if (preferredRepo) return;
    void fetchRepos().then((repos) => {
      if (activeTourRef.current?.id !== run.id) return;
      const repoRoot = repos[0] ?? null;
      setWorkflowsTourRepoRoot(repoRoot);
      if (!repoRoot) {
        setWorkflowsTourPreviewError("No git repository is available for the tour conversation.");
      }
    });
  }, [tasks]);


  /**
   * Whether this residents run reached its last stop, which is what seeing it through means.
   * A run that ends without it was dismissed midway, and its cleanup announces the tour again.
   */
  const residentsTourReachedEnd = useRef(false);
  const beginResidentsRun = useCallback((): void => {
    residentsTourReachedEnd.current = false;
  }, []);

  /**
   * How each tour opens: the resource it wants to point at, and the run state it seeds.
   *
   * Keyed by `TourId`, so a new tour cannot be registered without saying both, and the
   * generic start path below never learns which tour it is starting.
   */
  const tourStarters = useMemo<Record<GuidedTourId, {
    resource: () => string | null;
    begin: (run: TourRun) => void;
  }>>(() => ({
    "see-work": { resource: pickSeeWorkSession, begin: beginSeeWorkRun },
    // The Library tour singles out a run rather than a session, and it pins it in `begin`
    // rather than as the run's `resource`: the run is a whole summary, not an id.
    "library": { resource: () => null, begin: beginLibraryRun },
    // The workflows tour singles out the session its chip stops stand on - an armed one
    // first, any live one next, and on an empty fleet its `begin` starts a temporary
    // conversation to point at. Its run is NOT picked from history: the seed effect below
    // pins the daemon's deterministic demonstration run, whatever the fleet holds.
    "workflows": { resource: pickWorkflowsTourSession, begin: beginWorkflowsTourRun },
    "setup": { resource: () => null, begin: () => {} },
    // Meet your residents reads the live profile collection and the drawer, both of which
    // already exist, so it singles nothing out. Each run starts not having reached its end.
    "residents": { resource: () => null, begin: beginResidentsRun },
  }), [
    beginLibraryRun,
    beginResidentsRun,
    beginSeeWorkRun,
    beginWorkflowsTourRun,
    pickSeeWorkSession,
    pickWorkflowsTourSession,
  ]);

  /**
   * Start a tour. One active run at a time, whichever tour asks.
   *
   * The entry route transition is a PREFLIGHT: it runs before any tour state is committed, so
   * a dirty draft raises the existing leave dialog with no tour active and the ordinary route
   * flow owns the answer. Only a transition the app accepted commits a run.
   */
  const startTour = useCallback((
    tourId: TourId,
    focus = paletteInvokerRef.current,
  ): boolean => {
    if (activeTourRef.current) return false;
    // A page tour is its own page: Start opens it, and the page owns the run from there.
    if (isPageTour(tourId)) {
      if (!navigate(tourEntry(tourId).entryRoute)) return false;
      startupTourHandled.current = true;
      return true;
    }
    // A tour that returns to its launcher remounts Setup. Open the gallery before
    // restoring keyboard focus. Tours with an explicit exit still hand over that page.
    const origin = route.page === "settings" && route.category === "setup"
      && focus.element?.closest(`[data-anchor="${SETUP_TOURS_ANCHOR}"]`)
      ? { ...route, anchor: SETUP_TOURS_ANCHOR } : route;
    const snapshot: TourSnapshot = { route: origin, layout, selectedId, boardOpen, filter, lineDrawer };
    if (!navigate(tourEntry(tourId).entryRoute)) return false;
    const starter = tourStarters[tourId];
    const run: TourRun = {
      id: `${tourId}-${++tourSequence.current}`,
      tourId,
      snapshot,
      sessionId: starter.resource(),
      focus,
    };
    // Set the ref in the same turn as state so a fast second activation cannot start a
    // second controller before React commits this one.
    activeTourRef.current = run;
    startupTourHandled.current = true;
    starter.begin(run);
    setActiveTour(run);
    // The achievements tour window: hands-on achievements wait while any tour runs.
    tourOpened(tourId);
    return true;
  }, [boardOpen, filter, layout, lineDrawer, navigate, route, selectedId, tourStarters]);

  const nonWhatsNewOverlayOpen = !overlays.onlyOpen(OVERLAY_IDS.whatsNew);

  useEffect(() => {
    const decision = startupTourDecision({
      handled: startupTourHandled.current,
      // Wait for stored choices before recording any announcement that depends on a flag.
      hydrated: tourPreferenceHydrated && (hasSnapshot || !announcementAwaitsFlags(
        withOwedAnnouncements(announcedToursRef.current, readOwedAnnouncements()),
        PREVIEW_TOURS,
      )),
      enabled: showToursOnStartup,
      // Read now rather than when this document loaded: an opening that waited behind another
      // dialog must not open past an opt-out for a debt another window has since settled.
      announcing: owedTourAnnouncement() !== null,
      hasTours: catalog.length > 0,
      busy: namePromptPending || !overlaysRef.current.onlyOpen(OVERLAY_IDS.whatsNew) || activeTour !== null,
    });
    if (decision === "settle") startupTourHandled.current = true;
    if (decision === "wait") {
      startupAnnouncementConfirmed.current = false;
      startupAnnouncementWaits.current += 1;
    }
    if (decision !== "open") return;
    // Opening on account of an announcement: confirm the daemon still owes it. Preferences do
    // not live-sync between windows, so another window may have announced the tour while this
    // one loaded or waited behind a dialog, and opening past an opt-out to announce it twice is
    // exactly what this must not do. A daemon that cannot answer leaves the loaded record in
    // force, which errs toward one more showing rather than none.
    if (owedTourAnnouncement() !== null && !startupAnnouncementConfirmed.current) {
      if (startupAnnouncementChecking.current) return;
      startupAnnouncementChecking.current = true;
      const waitsAtStart = startupAnnouncementWaits.current;
      void refreshAnnouncedTours().finally(() => {
        startupAnnouncementChecking.current = false;
        startupAnnouncementConfirmed.current = startupAnnouncementWaits.current === waitsAtStart;
        setStartupRecheck((n) => n + 1);
      });
      return;
    }
    openTourPicker(captureFocusBookmark(null));
  }, [
    activeTour,
    announcedTours,
    catalog,
    hasSnapshot,
    namePromptPending,
    nonWhatsNewOverlayOpen,
    openTourPicker,
    owedTourAnnouncement,
    showToursOnStartup,
    startupRecheck,
    tourPreferenceHydrated,
  ]);

  const startPickerTour = useCallback((id: TourId): void => {
    if (startTour(id, tourPickerOrigin.current)) setTourPickerOpen(false);
  }, [startTour]);

  // Only an empty fleet needs a synthetic desk. Start its fixed Chat session as soon as the
  // repository is known, while the operator is reading the Line and Board stops. A late
  // response after Exit is reclaimed immediately instead of appearing off-screen.
  useEffect(() => {
    const run = seeWorkRun;
    const repoRoot = seeWorkTourRepoRoot;
    if (
      !run ||
      run.sessionId !== null ||
      !repoRoot ||
      seeWorkTourPreviewStartedRef.current === run.id
    ) return;
    seeWorkTourPreviewStartedRef.current = run.id;
    void api.startTourPreview("see-work", repoRoot).then(async (result) => {
      const taskId = result.task?.id ?? null;
      if (!result.ok || !taskId) {
        if (activeTourRef.current === run) {
          setSeeWorkTourPreviewError(
            result.error ?? "Mission Control did not return a tour conversation.",
          );
        }
        return;
      }
      if (activeTourRef.current !== run) {
        await api.completeTourTask("see-work", taskId);
        return;
      }
      seeWorkTourPreviewTaskIdRef.current = taskId;
      setSeeWorkTourPreviewTaskId(taskId);
    }).catch((error: unknown) => {
      if (activeTourRef.current === run) {
        setSeeWorkTourPreviewError(
          error instanceof Error ? error.message : "The tour conversation could not start.",
        );
      }
    });
  }, [seeWorkRun, seeWorkTourRepoRoot]);

  // The workflows tour's run chapter reads the daemon's demonstration record and nothing
  // else, so every machine walks the identical run whatever its own history holds. The ask
  // is idempotent server-side: the record is fabricated on the first start and the same run
  // answers every later one.
  useEffect(() => {
    const run = activeTour;
    if (
      !run ||
      run.tourId !== "workflows" ||
      workflowsTourRun !== null ||
      workflowsTourSeedStartedRef.current === run.id
    ) return;
    workflowsTourSeedStartedRef.current = run.id;
    void api.seedTourRun("workflows").then((result) => {
      if (activeTourRef.current?.id !== run.id) return;
      if (result.ok && result.runId) {
        setWorkflowsTourRun({ id: result.runId });
      } else {
        setWorkflowsTourSeedError(
          result.error ?? "Mission Control did not return a run to read.",
        );
      }
    }).catch((error: unknown) => {
      if (activeTourRef.current?.id !== run.id) return;
      setWorkflowsTourSeedError(
        error instanceof Error ? error.message : "The demonstration run could not be seeded.",
      );
    });
  }, [activeTour, workflowsTourRun]);

  // An empty fleet gives the workflows tour's binding stops no desk to point at, so it
  // starts the fixed temporary conversation its server recipe describes, exactly as See
  // the work's preview does. A late response after Exit is reclaimed immediately.
  useEffect(() => {
    const run = workflowsRun;
    const repoRoot = workflowsTourRepoRoot;
    if (
      !run ||
      run.sessionId !== null ||
      !repoRoot ||
      workflowsTourPreviewStartedRef.current === run.id
    ) return;
    workflowsTourPreviewStartedRef.current = run.id;
    void api.startTourPreview("workflows", repoRoot).then(async (result) => {
      const taskId = result.task?.id ?? null;
      if (!result.ok || !taskId) {
        if (activeTourRef.current === run) {
          setWorkflowsTourPreviewError(
            result.error ?? "Mission Control did not return a tour conversation.",
          );
        }
        return;
      }
      if (activeTourRef.current !== run) {
        await api.completeTourTask("workflows", taskId);
        return;
      }
      workflowsTourPreviewTaskIdRef.current = taskId;
      setWorkflowsTourPreviewTaskId(taskId);
    }).catch((error: unknown) => {
      if (activeTourRef.current === run) {
        setWorkflowsTourPreviewError(
          error instanceof Error ? error.message : "The tour conversation could not start.",
        );
      }
    });
  }, [workflowsRun, workflowsTourRepoRoot]);

  const dispatchSeeWorkTourDemo = useCallback(async (repoRoot: string, expectedModel: string) => {
    if (seeWorkTourTaskIdRef.current) {
      return {
        ok: true,
        task: tasksRef.current.find((task) => task.id === seeWorkTourTaskIdRef.current),
      };
    }
    const run = activeTourRef.current;
    if (!run) return { ok: false, error: "the tour is no longer active" };
    const result = await api.startTourDemo("see-work", repoRoot, expectedModel);
    const taskId = result.task?.id ?? null;
    if (!result.ok || !taskId) {
      return { ok: false, error: result.error ?? "Mission Control did not return a demo task." };
    }
    // A slow response can land after Exit. Close that task instead of attaching it to a
    // newer run or leaving it alive off-screen.
    if (activeTourRef.current !== run) {
      await api.completeTourTask("see-work", taskId);
      return { ok: false, error: "The tour ended while the demo task was starting." };
    }
    seeWorkTourTaskIdRef.current = taskId;
    setSeeWorkTourTaskId(taskId);
    return result;
  }, []);

  const seeWorkNavigation = useMemo<SeeWorkTourNavigation | null>(() => {
    if (!seeWorkRun) return null;
    const enterFleet = (): boolean => {
      if (!navigate({ page: "fleet" })) return false;
      setFilter("");
      setLineDrawer(null);
      return true;
    };
    return {
      showLine: () => {
        if (!enterFleet()) return false;
        setBoardOpen(false);
        return true;
      },
      showBoard: () => {
        if (!enterFleet()) return false;
        setLayout("board");
        setBoardOpen(false);
        return true;
      },
      showSessionDetail: () => {
        if (!enterFleet()) return false;
        setLayout("board");
        const previewSession = seeWorkRun.sessionId
          ? sessionsRef.current.find((session) => session.id === seeWorkRun.sessionId) ?? null
          : sessionsRef.current.find(
              (session) => session.task?.id === seeWorkTourPreviewTaskIdRef.current,
            ) ?? null;
        setSelectedId(previewSession?.id ?? null);
        setBoardOpen(previewSession !== null);
        return true;
      },
      showDispatch: () => {
        if (!enterFleet()) return false;
        closeDispatch();
        setBoardOpen(false);
        return true;
      },
      showDispatchModal: () => {
        if (!enterFleet()) return false;
        setBoardOpen(false);
        openDispatch();
        return true;
      },
      closeDispatch,
      writeDemoBrief: () => setSeeWorkTourBriefReady(true),
      showDemoBoard: () => {
        if (!enterFleet()) return false;
        setLayout("board");
        setFilter("Tour demo");
        const session = sessionsRef.current.find(
          (candidate) => candidate.task?.id === seeWorkTourTaskIdRef.current,
        );
        setSelectedId(session?.id ?? null);
        setBoardOpen(false);
        return true;
      },
      showReview: () => {
        const session = sessionsRef.current.find(
          (candidate) => candidate.task?.id === seeWorkTourTaskIdRef.current,
        );
        if (session) {
          document.documentElement.dataset.mcTourReview = "true";
          setReviewSessionId(session.id);
        }
        return true;
      },
      closeReview: () => {
        delete document.documentElement.dataset.mcTourReview;
        setReviewSessionId(null);
      },
      showDemoDetail: () => {
        if (!enterFleet()) return false;
        setLayout("board");
        setFilter("Tour demo");
        const session = sessionsRef.current.find(
          (candidate) => candidate.task?.id === seeWorkTourTaskIdRef.current,
        );
        setSelectedId(session?.id ?? null);
        setBoardOpen(session != null);
        return true;
      },
      showComplete: () => {
        const session = sessionsRef.current.find(
          (candidate) => candidate.task?.id === seeWorkTourTaskIdRef.current,
        );
        if (session) setCompleteSessionId(session.id);
        return true;
      },
      closeComplete,
    };
  }, [closeComplete, closeDispatch, navigate, openDispatch, seeWorkRun, setLayout, setReviewSessionId]);

  /**
   * Reclaim everything a See the work run created, and forget the run once it has.
   *
   * Kept whole and separate from the generic close below because a refusal here is the one
   * case the operator can retry: the surface is already restored, the ids are still held, and
   * the same controller offers Retry cleanup against the same two tasks.
   */
  const cleanupSeeWorkRun = useCallback(async (): Promise<void> => {
    const taskIds = [
      seeWorkTourPreviewTaskIdRef.current,
      seeWorkTourTaskIdRef.current,
    ].filter((taskId): taskId is string => taskId !== null);
    const failures: string[] = [];
    for (const taskId of new Set(taskIds)) {
      try {
        const result = await api.completeTourTask("see-work", taskId);
        if (!result.ok) failures.push(result.error ?? `task ${taskId} could not be closed`);
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (failures.length > 0) throw new Error(failures.join("; "));

    seeWorkTourPreviewTaskIdRef.current = null;
    seeWorkTourPreviewStartedRef.current = null;
    seeWorkTourTaskIdRef.current = null;
    setSeeWorkTourPreviewTaskId(null);
    setSeeWorkTourPreviewError(null);
    setSeeWorkTourTaskId(null);
    setSeeWorkTourBriefReady(false);
    setSeeWorkTourRepoRoot(null);
  }, []);

  /**
   * Reclaim what a Library run held, which is one pinned run summary and nothing else.
   *
   * It cannot fail, and that is a property of the tour rather than of this function: nothing
   * was created, dispatched, saved, or bound, so there is no daemon round trip to refuse.
   */
  const cleanupLibraryRun = useCallback(async (): Promise<void> => {
    setLibraryTourRun(null);
  }, []);
  /**
   * Reclaim what a workflows run held: one pinned run id, plus the read-only Bind workflow
   * dialog it may have left open - the one overlay `finishTour`'s generic closes miss.
   */
  const cleanupWorkflowsRun = useCallback(async (): Promise<void> => {
    // Close the temporary conversation FIRST: a refusal leaves the run installed so the
    // controller can retry against the same task, exactly as See the work's cleanup does.
    const taskId = workflowsTourPreviewTaskIdRef.current;
    if (taskId) {
      const result = await api.completeTourTask("workflows", taskId);
      if (!result.ok) throw new Error(result.error ?? `task ${taskId} could not be closed`);
    }
    workflowsTourPreviewTaskIdRef.current = null;
    workflowsTourPreviewStartedRef.current = null;
    setWorkflowsTourPreviewTaskId(null);
    setWorkflowsTourPreviewError(null);
    setWorkflowsTourRepoRoot(null);
    setWorkflowsTourRun(null);
    setWorkflowsTourSeedError(null);
    workflowsTourSeedStartedRef.current = null;
    setWorkflowBindingTarget(null);
  }, []);
  // Setup only navigates and spotlights existing page chrome, so it creates nothing to reclaim.
  const cleanupSetupRun = useCallback(async (): Promise<void> => {}, []);
  /**
   * Whether the Residents drawer on screen is one the residents tour opened, rather than one
   * the operator already had open or pinned. Only that one is the tour's to put away.
   */
  const residentsTourOpenedDrawer = useRef(false);
  /**
   * The residents tour creates nothing. What it may hold is a drawer it opened: in Drawer
   * placement that is handed over open on the fleet, which is where the tour ends; under Board
   * and Console it was borrowed, so it goes away with the tour rather than lying in wait to
   * spring open if the operator later switches placement.
   */
  const cleanupResidentsRun = useCallback(async (): Promise<void> => {
    if (residentsTourOpenedDrawer.current && uiConfig().residentPlacement !== "drawer") {
      setResidentDrawerOpen(false);
    }
    residentsTourOpenedDrawer.current = false;
    // Dismissed midway: the tour is owed its announcement again, so the next window's picker
    // features it once more. The debt lives in this browser only, and the daemon is never asked
    // to take the tour back off `announcedTours`: that list only grows, and a late re-arm could
    // land after another window had already announced the tour and quietly owe it a second time. A picker opening's own record write, or a run seen through, settles it.
    if (residentsTourReachedEnd.current) settleOwedAnnouncements(["residents"]);
    else oweAnnouncement("residents");
    residentsTourReachedEnd.current = false;
  }, []);

  /**
   * Close whichever tour is active.
   *
   * The order is the promise the popover makes while it says "Completing": put the operator
   * back where they started FIRST, then ask the tour to reclaim what it made. A tour that
   * cannot finish reclaiming leaves the run installed again so its controller can retry
   * against the same resources rather than stranding them.
   *
   * "Where they started" is the snapshot for a tour that only demonstrates, and the entry's
   * declared `exit` route for one whose point is to hand a page over - Set up this machine
   * ends on Trust. Only the route differs; every other snapshotted field is replayed either
   * way, so a tour still owes back the layout, selection, filter, and drawer it moved.
   */
  const finishTour = useCallback(async (how: TourEnding = "exited"): Promise<void> => {
    const run = activeTourRef.current;
    if (!run) return;
    // Existing tour-owned dialogs can take a commit to unregister during teardown.
    // Only a newly opened overlay is a new focus owner.
    const leavingOverlays = new Set(overlaysRef.current.openEntries.map((entry) => entry.token));
    const leavingFocus = document.activeElement;
    const newFocusOwner = (): boolean => activeTourRef.current !== null
      || overlaysRef.current.openEntries.some((entry) => !leavingOverlays.has(entry.token));
    // A slow preview or Dispatch response must see the tour as closed while cleanup runs, so
    // it reclaims its own task instead of attaching it to a controller that is leaving.
    activeTourRef.current = null;
    const { snapshot, focus } = run;
    const exit = tourEntry(run.tourId).exit ?? null;
    cancelPending();
    for (const flag of TOUR_DEFINITIONS[run.tourId].documentFlags) {
      delete document.documentElement.dataset[flag];
    }
    closeComplete();
    // Tour teardown closes its demo form. The operator's repository lookup and draft
    // both belong to the follow-up that requested them.
    setDispatchRequest(current =>
      current?.kind === "repair-follow-up" || (current?.kind === "new" && current.followUp) ? current : null);
    setReviewSessionId(null);
    navigate(exit?.route ?? snapshot.route);
    setLayout(snapshot.layout);
    setSelectedId(snapshot.selectedId);
    setBoardOpen(snapshot.boardOpen);
    setFilter(snapshot.filter);
    setLineDrawer(snapshot.lineDrawer);

    try {
      await tourBindingsRef.current?.[run.tourId].cleanup();
    } catch (error) {
      activeTourRef.current = run;
      throw error;
    }
    setActiveTour(null);
    // Finishing the last step is Tour guide; any other ending is not.
    tourClosed(how);

    /**
     * Put the keyboard on the exit route's landing control, once that page exists.
     *
     * Its own pass rather than a branch of the bookmark loop below, because it answers a
     * different question. The bookmark names a control that was on screen a moment ago; this
     * one is on a page that has not mounted yet - Exit at stop one of Set up this machine
     * leaves the fleet for Trust, and the panel has to commit first.
     *
     * It keeps watching rather than acting once, because two things move focus out from under
     * it and both are late: the page it is waiting for commits, and the coachmark's own
     * teardown refocuses whatever was active when the tour began, which on the startup picker is the document root. A single attempt lost that race on a loaded
     * machine, and abandoning the pass because the leaving popover still held focus lost it
     * every time.
     *
     * It stops the frame after the focus STICKS, which is the difference between surviving
     * that teardown and lying in wait. A pass that ran out its whole window would still be
     * watching a minute of frames later, and the vacuum it waits for is also what an ordinary
     * click on a non-focusable area leaves behind - so it would answer that click by pulling
     * focus back. One frame of the element holding focus means the teardown has either already
     * fired or never will, and there is nothing left to do.
     *
     * Two more guards, each for its own failure: it focuses only into a vacuum, so a control
     * the operator reached for while the page was still committing keeps focus; and it gives
     * up entirely if another tour has started, because that tour owns the screen and this
     * landing is stale. Neither is a substitute for not starting the pass at all when the
     * invoker survived - its caller below decides that.
     */
    const land = (target: TourTargetId, frames = 120): void => {
      if (newFocusOwner()) return;
      const element = tourTargets.get(target);
      if (element && document.activeElement === element) return;
      const active = document.activeElement;
      if (active && active !== document.body && active !== leavingFocus
        && !active.closest(".driver-popover")) return;
      if (element?.isConnected && (!active || active === document.body)) element.focus();
      if (frames > 0) requestAnimationFrame(() => land(target, frames - 1));
    };

    // Route restoration can remount the invoking control. Try the original node first, then
    // its semantic replacement for a few frames while the restored page commits.
    let attempts = 5;
    let settledFocus: Element | null = null;
    const restore = (): void => {
      if (newFocusOwner()) return;
      const owner = document.activeElement;
      if (owner && owner !== document.body && owner !== settledFocus
        && owner !== focus.element && owner !== leavingFocus && !owner.closest(".driver-popover")) return;
      const restored = restoreFocusBookmark(focus);
      const active = restored ? document.activeElement : null;
      const settled = restored && active === settledFocus;
      settledFocus = active;
      if (!settled && attempts-- > 0) requestAnimationFrame(restore);
      // Only where the invoker did NOT survive, which is what `exit.focus` is for. A tour
      // started from the Settings rail ends with that row focused, on the very page it handed
      // over, and there is nothing left to land - starting the pass anyway would leave it
      // watching for two seconds, ready to pull focus off the next non-focusable click the
      // operator makes. The startup picker has no invoker at all, so the retry
      // budget runs out unsettled, and that is the case this covers.
      else if (!settled) land(exit?.focus ?? "setup:settings-gear");
    };
    requestAnimationFrame(restore);
  }, [cancelPending, closeComplete, navigate, setLayout, setReviewSessionId, tourTargets]);

  /**
   * The palette's Ask Copilot: open the console and send the question as the person's own
   * message. With no live run (Copilot starting, restarting or stopped) there is no conversation to
   * send it to, so the console opens on the supervisor's state with a notice that quotes the
   * question back, rather than dropping it without a word. A failed send says so the same way.
   */
  const askCopilot = useCallback((query: string): void => {
    openCopilotConsole();
    const sessionId = copilotSessionIdRef.current;
    if (!sessionId) {
      dispatchCopilotSession({ type: "notice", text: copilotAskNotRunning(query) });
      return;
    }
    // A refusal arrives as `{ ok: false }`, not a throw, so both are reported.
    const refused = (): void => {
      dispatchCopilotSession({ type: "notice", text: `Copilot couldn't take "${query}". Try again in a moment.` });
    };
    void api.injectPrompt(sessionId, query, true).then((result) => { if (!result.ok) refused(); }, refused);
  }, []);

  // `copilot_show`: Copilot asked this window to open a screen, point at something, or start a
  // tour. Only the window that runs it reports, and the daemon takes the first report.
  const copilotShowDepsRef = useRef<{
    navigate: (hash: string) => boolean;
    openSettingsAnchor: (category: SettingsCategoryId, anchor: string) => void;
    startTour: (tour: TourId) => boolean;
  } | null>(null);
  useCopilotShowEvents(copilotOn && !standalone, (detail) => {
    const deps = copilotShowDepsRef.current;
    if (!deps) return;
    void runCopilotShow(detail, {
      openConsole: () => dispatchCopilotLayout({ type: "open" }),
      notice: (text) => dispatchCopilotSession({ type: "notice", text }),
      navigate: deps.navigate,
      openSettingsAnchor: (category, anchor) => deps.openSettingsAnchor(category as SettingsCategoryId, anchor),
      startTour: deps.startTour,
      tourTarget: (id) => tourTargets.get(id as TourTargetId),
      highlight: showCopilotHighlight,
      waitFor: waitForElement,
      report: reportCopilotShow,
    });
  });
  copilotShowDepsRef.current = {
    navigate: (hash) => navigate(parseMissionRoute(hash)),
    openSettingsAnchor,
    startTour: (tour) => startTour(tour),
  };

  /**
   * Perform one palette row.
   *
   * Every branch below hands off to an opener that already exists and is already used by a
   * button somewhere: `navigate` for the routes phases 2 and 4 published, the three dispatch
   * and binding overlays, and the Missions panel. The palette adds a doorway, never a second
   * implementation - which is why this switch has no logic of its own beyond the settings
   * anchor, and why a row can only ask for something the app could already do in one click.
   */
  const onPaletteActivate = useCallback(
    (target: PaletteTarget): void => {
      switch (target.kind) {
        case "route":
          navigate(target.route);
          // Set unconditionally when the row carries one, INCLUDING when `navigate` was a
          // no-op because we were already on that category: the operator asked to be shown
          // this control, and being on the right page already is not a reason to show them
          // nothing. The nonce makes the repeat a fresh request.
          if (target.anchor) {
            const anchor = target.anchor;
            setSettingsJump((prev) => ({ anchor, nonce: (prev?.nonce ?? 0) + 1 }));
          }
          return;
        case "toggle": {
          const binding = paletteBindings.get(target.controlId);
          binding?.set(!binding.get());
          return;
        }
        case "dispatch":
          openDispatch();
          return;
        case "launch-ensemble":
          launchEnsemble(target.strategyId);
          return;
        case "bind-workflow":
          // Opened with no target at all, exactly as the runs rail and the Line's Review
          // drawer open it: the dialog asks for the session and the published version itself.
          setWorkflowBindingTarget({});
          return;
        case "browse-tours":
          openTourPicker(paletteInvokerRef.current, true);
          return;
        case "start-tour":
          startTour(target.tourId);
          return;
        case "report-product-issue":
          openFeedback();
          return;
        case "open-mission":
          onOpenSchedule(target.scheduleId);
          return;
        case "residents-dock":
          residentActionsRef.current.openSurface();
          return;
        case "open-resident":
          residentActionsRef.current.openDetail(target.sessionId);
          return;
        case "ask-copilot":
          askCopilot(target.query);
          return;
        case "new-work-stream":
          if (workStreamsOn) setWsFormModal({ mode: "create" });
          return;
        case "filter-work-stream":
          if (workStreamsOn) {
            selectFleetWorkStreamFilter(
              target.streamId === "all"
                ? "all"
                : target.streamId === null
                  ? "default"
                  : target.streamId,
            );
          }
          return;
        default: {
          // Exhaustiveness: a new target kind fails to compile here rather than silently
          // doing nothing when its row is pressed.
          const unhandled: never = target;
          void unhandled;
        }
      }
    },
    [
      navigate,
      openDispatch,
      openFeedback,
      launchEnsemble,
      onOpenSchedule,
      paletteBindings,
      startTour,
      openTourPicker,
      askCopilot,
      workStreamsOn,
      selectFleetWorkStreamFilter,
    ],
  );
  /**
   * Which Line stage has its drawer open, or null. The one carrier of that fact: the strip
   * reads it for `aria-expanded`, the fleet body renders from it, and `esc` clears it.
   */
  /** Every stage button, so closing a drawer can put the keyboard back on the one that opened it. */
  const lineStageButtons = useRef(new Map<LineStageId, HTMLButtonElement>());
  const registerLineStage = useCallback(
    (stage: LineStageId, button: HTMLButtonElement | null): void => {
      if (button) lineStageButtons.current.set(stage, button);
      else lineStageButtons.current.delete(stage);
    },
    [],
  );
  /**
   * Close, and hand the keyboard back.
   *
   * The focus half is not decoration: the drawer takes focus as it opens (see `LineDrawer`),
   * so without this every close - ✕, `esc`, or a second click on the stage - would drop the
   * keyboard on `<body>` and the next Tab would restart from the top of the page.
   */
  // Mirrored in a ref so the closer can read what is open WITHOUT doing it from inside a
  // state updater: React may call an updater twice, and moving the keyboard is not a thing
  // to do twice. Same reason the router mirrors its held route.
  const lineDrawerRef = useRef<LineDrawerStage | null>(null);
  lineDrawerRef.current = lineDrawer;
  const closeLineDrawer = useCallback((): void => {
    const open = lineDrawerRef.current;
    if (open) lineStageButtons.current.get(open)?.focus();
    setLineDrawer(null);
  }, []);

  /**
   * Open one workflow run's reader, from anywhere.
   *
   * Six surfaces reach it now - a session detail's workflow chip, the board tile, the runs
   * rail, the ensembles detail's handoff link, the Review drawer, and the Library's
   * cross-link - and they used to spell the destination themselves. One opener, because the
   * FILTER rule is the part worth stating once: a run opened while the runs page is already
   * filtered keeps that filter, so Back returns to the list you were reading rather than to
   * an unfiltered one. Opened from anywhere else there is no filter to keep.
   */
  const keptRunFilters = route.page === "runs" ? route.filters : undefined;
  /**
   * How many repositories an external SDLC engine is being observed in, and therefore
   * whether the Runs page has two surfaces at all.
   *
   * Zero - which is every fleet until somebody consents to a repository in Settings - means
   * no tab strip, no pipelines surface, and nothing on that page asking the daemon anything
   * about pipelines. It rides the settings-status tuple already in the connect snapshot for
   * the same reason `present` does: the page has to decide on its first paint, and computing
   * it costs the daemon a config read.
   *
   * A pipelines hash on a fleet observing nothing falls back to the workflow rail rather
   * than to an empty page, which is the rule every unresolvable deep link in this router
   * already takes.
   */
  // Zero while the ai-conductor integration is hidden, so the Pipelines tab cannot appear
  // even against a daemon that still reports observed repositories.
  const pipelinesObserving = CONDUCTOR_INTEGRATION_ENABLED ? settingsStatus?.pipelines.observing ?? 0 : 0;
  const runsKind: RunsKind =
    route.page === "runs" && route.kind === "pipelines" && pipelinesObserving > 0
      ? "pipelines"
      : "workflows";
  const [pipelineCommissionSelection, setPipelineCommissionSelection] = useState<string | null>(null);
  const openWorkflowRun = useCallback(
    (runId: string): void => {
      navigate({ page: "runs", runId, ...(keptRunFilters ? { filters: keptRunFilters } : {}) });
    },
    [navigate, keptRunFilters],
  );
  const openEnsembleRun = useCallback(
    (ensembleId: string): void => {
      navigate({ page: "ensembles", ensembleId });
    },
    [navigate],
  );
  /**
   * Open one pipeline run, through the route helper that owns the address shape.
   *
   * No filter is kept: the pipelines rail has none. Its grouping comes from the daemon's
   * own classification of the engine's state, so there is nothing an operator narrowed that
   * a link out of the rail could lose.
   */
  const openPipelineRun = useCallback(
    // The run's KEY, not a whole `PipelineRun`: a session's own `pipeline` link carries the
    // three coordinates and nothing else, and it is the caller a detail, a ladder and an inbox
    // row all reach this through. `pipelineRunRoute` asks for exactly these three, so both
    // shapes satisfy it structurally and neither caller has to destructure.
    (run: { provider: PipelineRun["provider"]; repoRoot: string; slug: string }): void => {
      setPipelineCommissionSelection(null);
      navigate(pipelineRunRoute(run));
    },
    [navigate],
  );
  const openPipelineCommission = useCallback(
    (commissionId: string): void => {
      setPipelineCommissionSelection(commissionId);
      navigate({ page: "runs", kind: "pipelines" });
    },
    [navigate],
  );
  /**
   * Resolve whether focusing `sessionId` on Fleet preserves the active work-stream filter or
   * switches the window back to All streams with a one-time cross-stream reveal notice (D25).
   */
  const resolveFleetStreamForSession = useCallback(
    (sessionId: string): WorkStreamFilter => {
      if (!workStreamsOn || activeWorkStreamFilter === "all") return "all";
      const target = sessions.find((s) => s.id === sessionId);
      if (
        target &&
        sessionMatchesWorkStreamFilter(
          target,
          tasksById,
          activeWorkStreamFilter,
          residentBySession.has(target.id),
        )
      ) {
        return activeWorkStreamFilter;
      }
      if (target) {
        pushWorkStreamNotice({
          id: `reveal:${sessionId}`,
          kind: "cross_stream_reveal",
          sessionName: target.name || target.id,
          previousStreamName: activeWorkStreamName ?? "the active stream",
        });
      }
      return "all";
    },
    [
      workStreamsOn,
      activeWorkStreamFilter,
      activeWorkStreamName,
      sessions,
      tasksById,
      residentBySession,
      pushWorkStreamNotice,
    ],
  );
  /** Land on the fleet with this session selected, drilling the board in if that is the layout. */
  const openSessionOnFleet = useCallback(
    (sessionId: string): void => {
      const nextStream = resolveFleetStreamForSession(sessionId);
      navigate(nextStream === "all" ? { page: "fleet" } : { page: "fleet", stream: nextStream });
      setSelectedId(sessionId);
      if (layout === "board") setBoardOpen(true);
    },
    [resolveFleetStreamForSession, navigate, layout],
  );
  /**
   * Open a resident's full detail: the Board drill-in on the Board, the detail pane in Console,
   * through `openSessionOnFleet`, in both placements. An open drawer stays on screen beside the
   * detail with the resident still selected.
   */
  const openResidentDetail = useCallback(
    (sessionId: string): void => {
      setResidentDrawerSelected(sessionId);
      openSessionOnFleet(sessionId);
    },
    [openSessionOnFleet],
  );
  // The fleet as filtered at the last render, for a voice focus deciding whether its target shows.
  const voiceFocusFleet = useRef<readonly Session[]>([]);
  /**
   * Open a resident from the dock (Open, Talk to it). The dock serves Board placement, where the
   * detail shows a session only while the fleet filter admits it, so a filter that hides the
   * resident is cleared first, as a voice focus and an inbox deep link clear it.
   */
  const openSessionFromDock = useCallback((sessionId: string): void => {
    if (!voiceFocusFleet.current.some((s) => s.id === sessionId)) setFilter("");
    openSessionOnFleet(sessionId);
  }, [openSessionOnFleet]);
  // `mctl open` links here (`#/fleet?session=` or `#/fleet?task=`). The item is acted on once the
  // stream has delivered it, then the address goes back to plain `#/fleet` so a reload or Back does
  // not reopen it. A link to an item this daemon does not hold stays in the address and does nothing.
  const fleetLinkSession = route.page === "fleet" ? route.session : undefined;
  const fleetLinkTask = route.page === "fleet" ? route.task : undefined;
  // Like the routes `mctl open` reads, the links it prints are headless mode's: with the flag off
  // a link is left in the address and does nothing.
  const headlessModeOn = resolveFeatureFlag(HEADLESS_MODE_FLAG_ID, featureFlags);
  useEffect(() => {
    if (!headlessModeOn) return;
    if (fleetLinkSession !== undefined && sessions.some((s) => s.id === fleetLinkSession)) {
      openSessionFromDock(fleetLinkSession);
      replace({ page: "fleet" });
    } else if (fleetLinkTask !== undefined && tasks.some((t) => t.id === fleetLinkTask)) {
      openTaskEditor(fleetLinkTask);
      replace({ page: "fleet" });
    }
  }, [headlessModeOn, fleetLinkSession, fleetLinkTask, sessions, tasks, openSessionFromDock, openTaskEditor, replace]);
  // Copilot's footer hands ongoing work to Sidekick (R2.2): open its live session, or launch it
  // through the dashboard's own Launch, the click that can give it its session-control grant.
  // Copilot never launches Sidekick itself.
  const sidekickProfile = residentProfiles.find((profile) => profile.id === SIDEKICK_PROFILE_ID) ?? null;
  const sidekickSessionId = useMemo(() => {
    const run = residentRuns.find((candidate) => candidate.profileId === SIDEKICK_PROFILE_ID);
    return run ? streamSessions.find((session) => session.task?.id === run.taskId)?.id ?? null : null;
  }, [residentRuns, streamSessions]);
  const copilotSidekick = useMemo(() => sidekickProfile ? {
    sessionId: sidekickSessionId,
    launching: residentLauncher.launches[SIDEKICK_PROFILE_ID]?.busy ?? false,
    onOpen: (sessionId: string) => openSessionFromDock(sessionId),
    onLaunch: () => {
      void residentLauncher.launch(sidekickProfile).then((answer) => {
        // No default repository: Dispatch > Resident asks for one, and its Launch is the click.
        if (answer === "needs-repository") openResidentLaunch(SIDEKICK_PROFILE_ID);
      });
    },
  } : null, [sidekickProfile, sidekickSessionId, residentLauncher, openSessionFromDock, openResidentLaunch]);
  const practiceKeepsFocus = (sessionId: string): boolean => route.page === "voice-practice"
    && tasks.some((task) => task.sessionId === sessionId && isVoicePracticeTask(task));
  // A voice focus ("focus Steve") the daemon sent this dashboard window. The floating pill and
  // the tray popover are not dashboards: they never move for one.
  useVoiceFocusRequests(voiceHints && connected && route.page !== "voice-card" ? voiceWindowId : undefined, {
    overlayOpen: () => overlays.anyOpen,
    session: (sessionId) => {
      // Copilot is left out of `sessions`, so its session is looked up beside them.
      const session = sessions.find((s) => s.id === sessionId)
        ?? (copilotSession?.id === sessionId ? copilotSession : undefined);
      if (!session) return null;
      const block = messageBlockReason(session);
      return { canMessage: canMessage(session), blockReason: block ? composerUnavailableSentence(block) : null };
    },
    // On the voice practice page a focus on a practice agent stays there: the page's own box
    // takes the caret (`VoicePracticePage`), so the step can watch it happen.
    navigateToFleet: (sessionId) => {
      if (practiceKeepsFocus(sessionId)) return true;
      const nextStream = resolveFleetStreamForSession(sessionId);
      return navigate(nextStream === "all" ? { page: "fleet" } : { page: "fleet", stream: nextStream });
    },
    open: (sessionId, resident) => {
      if (practiceKeepsFocus(sessionId)) return;
      // The detail pane shows a session only while the fleet filter admits it, or a resident in the
      // drawer. A filter that hides the target is cleared, as an inbox deep link clears it.
      const shown = voiceFocusFleet.current.some((s) => s.id === sessionId) || (resident && residentsInDrawer);
      if (!shown) setFilter("");
      (resident ? openResidentDetail : openSessionOnFleet)(sessionId);
    },
    // "focus Copilot" opens the console on whatever page is showing (`runVoiceFocus`).
    isCopilot: (sessionId) => copilotOn && copilotSession?.id === sessionId,
    openCopilot: () => {
      dispatchCopilotLayout({ type: "open" });
      dispatchCopilotSession({ type: "read" });
    },
    requestComposerFocus: (sessionId, report) => {
      requestComposerFocus(sessionId, Date.now(), report);
    },
    reveal: (activate) => window.missionDesktop?.revealVoiceDashboard?.({ activate }),
  });
  /**
   * Put the keyboard on one resident's card once the drawer can show it, or, with `null`, on
   * whichever card the drawer selects once it has one: opened before any resident has arrived,
   * the request waits for the first card rather than being dropped.
   */
  const focusResidentCard = useCallback((sessionId: string | null): void => {
    setResidentCardFocus((prev) => ({ sessionId, nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);
  /**
   * Open the drawer, or bring it forward: the column lives on Fleet, so opening it from another
   * page goes there to show it. The keyboard goes onto the selected resident's card while that
   * resident is still live, else the first that needs you - which the drawer decides against the
   * cards it actually has, so a selection whose resident has since ended is never waited on.
   */
  /** Set while a requested drawer waits on a leave dialog for the move to Fleet. */
  const residentDrawerAwaitsFleet = useRef(false);
  const showResidentDrawer = useCallback((): void => {
    if (navigate({ page: "fleet" })) {
      setResidentDrawerOpen(true);
      focusResidentCard(null);
    } else {
      // A dirty draft is holding the move to Fleet behind its leave dialog. The drawer opens
      // only if the operator leaves; see the effect below.
      residentDrawerAwaitsFleet.current = true;
    }
  }, [navigate, focusResidentCard]);
  /**
   * The drawer was asked for from a page whose unsaved draft held the move to Fleet. Opening it
   * then and there would leave it - and a focus request - waiting to spring open on some later
   * visit to Fleet if the operator chose to stay. So it opens when the route actually becomes
   * Fleet, and the ask is dropped when the move is cancelled or another destination is held.
   *
   * Confirming the dialog sets the address to Fleet at once and the route follows on the next
   * hashchange; cancelling leaves the address where it was. The address is what tells the two
   * apart in the render between, when the held route has already cleared either way.
   */
  useEffect(() => {
    if (!residentDrawerAwaitsFleet.current) return;
    if (route.page === "fleet") {
      residentDrawerAwaitsFleet.current = false;
      setResidentDrawerOpen(true);
      focusResidentCard(null);
    } else if (pendingRoute ? pendingRoute.page !== "fleet" : parseMissionRoute(window.location.hash).page !== "fleet") {
      residentDrawerAwaitsFleet.current = false;
    }
  }, [route.page, pendingRoute, focusResidentCard]);
  /**
   * A drawer card's ask row: the review modal on that resident's pending reviews, or the menu it
   * is parked on, with its card selected. The drawer names a requested decision; the modal is
   * where it is answered.
   */
  const openResidentReview = useCallback((sessionId: string): void => {
    setResidentDrawerSelected(sessionId);
    openSessionAsks(sessionId);
  }, [openSessionAsks]);
  /** Close the drawer, pinned or not: a pinned drawer closed is no longer pinned. */
  const closeResidentDrawer = useCallback((): void => {
    setResidentDrawerOpen(false);
    if (residentDrawerPinned) void updateUiConfig({ residentDrawerPinned: false });
  }, [residentDrawerPinned]);
  /** `⇧H` and the top-bar button in Drawer placement. */
  const toggleResidentDrawer = useCallback((): void => {
    if (residentDrawerShown && route.page === "fleet") closeResidentDrawer();
    else showResidentDrawer();
  }, [residentDrawerShown, route.page, closeResidentDrawer, showResidentDrawer]);
  /**
   * Pin or unpin. Either way the drawer stays open now; the pin only decides whether it is
   * still open after a reload or a restart.
   */
  const setResidentDrawerPinned = useCallback((pinned: boolean): void => {
    setResidentDrawerOpen(true);
    if (pinned) navigate({ page: "fleet" });
    void updateUiConfig({ residentDrawerPinned: pinned });
  }, [navigate]);
  residentActionsRef.current = {
    openSurface: () => {
      if (!residentsInDrawer) openResidentsDock();
      else showResidentDrawer();
    },
    toggleSurface: () => (residentsInDrawer ? toggleResidentDrawer() : openResidentsDock()),
    openDetail: (sessionId) => openResidentDetail(sessionId),
  };
  // Leaving the drawer placement puts the drawer away for this page load. A stored pin is left
  // as it is, so switching back brings a pinned drawer back with it.
  useEffect(() => {
    if (residentsInDrawer) return;
    setResidentDrawerOpen(false);
  }, [residentsInDrawer]);
  // The failure a Report bug press is confirming, or null.
  const [reportingLaunchFailure, setReportingLaunchFailure] = useState<Task | null>(null);
  const launchFailureControls = useMemo<LaunchFailureControls>(
    () => ({
      tasks,
      openReport: setReportingLaunchFailure,
      launchResident: (profileId) => openResidentLaunch(profileId),
      openProfile: (profileId) => navigate({ page: "residents", profileId }),
      openSession: openSessionOnFleet,
    }),
    [tasks, openResidentLaunch, navigate, openSessionOnFleet],
  );
  // "Show" from a toast or the top bar: back to the fleet, then to the surface drawing it once
  // that page has painted. The failure is drawn from the task row, so it is there to find.
  const showLaunchFailure = useCallback(
    (taskId: string): void => {
      navigate({ page: "fleet" });
      const afterPaint = (then: () => void): void => {
        requestAnimationFrame(() => requestAnimationFrame(then));
      };
      // Drawn, but inert: a drilled-in session makes every other column inert, so close the
      // drill-in. Not drawn: a folded Working column draws only its strip, so unfold it. Both can
      // hold at once - a folded Working behind a drilled-in Idle session - so each fix is followed
      // by another look, and there are at most two to make. A failure already on the drilled rail
      // is shown on the first look, and the open session stays put.
      const look = (fixesLeft: number): void => afterPaint(() => {
        const seen = revealLaunchFailure(tasks, taskId);
        if (seen === "shown" || layout !== "board" || fixesLeft === 0) return;
        if (seen === "inert") setBoardOpen(false);
        else setColumnWidth("working", "normal");
        look(fixesLeft - 1);
      });
      look(2);
    },
    [navigate, tasks, layout],
  );
  /**
   * Run a Line stage click.
   *
   * The mapping itself is not here - it is `LINE_STAGE_TARGETS`, one table in one file - so
   * this only knows how to perform the four kinds of destination the dashboard has. Five of
   * the six stages now open a drawer between the strip and the board; Working still goes
   * somewhere, and NEITHER kind is a special case of the other.
   *
   * Two arms - `route` and `sitrep` - have no stage pointing at them right now. They stay
   * because a retarget is then a one-line edit to the table and nothing here, which is the
   * whole point of the seam: it has already absorbed three of them without this handler
   * changing at all.
   *
   * A stage that navigates also closes any open drawer, because the strip is one surface: a
   * press changes what it is showing you, and "swap to a stage that has no drawer" is a
   * close. The other half of that rule - leaving the fleet by any route at all - is the
   * effect below, which is where it has to live: most navigations away from an open drawer
   * start INSIDE it ("Open run", "All ensembles →").
   */
  const onLineStage = useCallback(
    (stage: LineStageId) => {
      const target = LINE_STAGE_TARGETS[stage];
      switch (target.kind) {
        case "drawer":
          setLineDrawer((open) => nextLineDrawer(open, target.stage));
          break;
        case "route":
          setLineDrawer(null);
          navigate(target.route);
          break;
        case "sitrep":
          setLineDrawer(null);
          setReportOpen(true);
          break;
        case "fleet":
          // Already the page under the strip, so the useful half is the filter: the stage
          // counts every live session and a filter box with something in it means the board
          // is showing fewer. Clearing it makes the count and the cards agree again.
          setLineDrawer(null);
          navigate({ page: "fleet" });
          setFilter("");
          break;
      }
    },
    [navigate],
  );
  /**
   * Leaving the fleet closes the drawer.
   *
   * An effect on the ROUTE rather than a call in each opener, because almost every navigation
   * away from an open drawer starts inside it - "Open run", "All ensembles →", the ensemble
   * provenance link - and one of those would eventually be added without the close. The
   * symptom is quiet and confusing: App never unmounts, so a drawer left open comes back the
   * moment you return to the fleet, still showing the rows you already triaged, and the next
   * click on that stage TOGGLES IT SHUT instead of opening it. (This is not hypothetical -
   * the drawers spec caught exactly that.)
   *
   * No focus restoration here on purpose: the keyboard is on whatever the operator clicked to
   * leave with, and pulling it back to a stage button on a page they are no longer looking at
   * would be worse than dropping the drawer quietly.
   */
  useEffect(() => {
    if (route.page !== "fleet") setLineDrawer(null);
  }, [route.page]);
  const closeReset = useCallback(() => setResetSessionId(null), []);
  const closeKill = useCallback(() => setKillSessionId(null), []);
  const closeRequeue = useCallback(() => {
    setRequeueSessionId(null);
    setRequeueSentFor(null);
  }, []);
  const closeFiles = useCallback(() => {
    if (filesSessionId) flushFiles(filesSessionId);
    setFilesSessionId(null);
  }, [filesSessionId, flushFiles]);
  const closeFilePicker = useCallback(() => setFilePickerSessionId(null), []);
  const requestFilesTab = useCallback((sessionId: string) => {
    ensureFiles(sessionId);
    setFileTabRequest((request) => ({ sessionId, nonce: (request?.nonce ?? 0) + 1 }));
  }, [ensureFiles]);
  const requestConversationTab = useCallback((sessionId: string) => {
    setConversationTabRequest((request) => ({ sessionId, nonce: (request?.nonce ?? 0) + 1 }));
  }, []);
  const requestWorkflowsTab = useCallback((sessionId: string) => {
    setWorkflowsTabRequest((request) => ({ sessionId, nonce: (request?.nonce ?? 0) + 1 }));
  }, []);

  /**
   * Every move the Library tour makes.
   *
   * All seven are route transitions the dashboard already performs for a link, plus the one
   * existing Workflows-tab request. Nothing here clicks a control, opens an editor, or writes:
   * the tour's whole subject is authoring, and it teaches it without authoring anything.
   */
  const libraryNavigation = useMemo<LibraryTourNavigation>(() => ({
    showLibrary: () => navigate({ page: "library" }),
    showPersona: (personaId) => navigate({ page: "library", shelf: "personas", assetId: personaId }),
    showAction: (actionId) => navigate({ page: "library", shelf: "actions", assetId: actionId }),
    showCommandSlot: () => navigate({
      page: "library",
      shelf: "commands",
      assetId: LIBRARY_TOUR_COMMAND_SLOT,
    }),
    showWorkflow: () => navigate({
      page: "library",
      shelf: "workflows",
      assetId: NO_MISTAKES_REVIEW_WORKFLOW_ID,
    }),
    // ON THE WORKLIST, explicitly. The run record's initial pane opens on whichever pane holds
    // something blocking, so a run with a refused delivery would not have the worklist mounted
    // at all - and `run-moving` resolves that element or falls back to "the run is opening".
    showRun: (runId) => navigate({ page: "runs", runId, pane: "worklist" }),
    showRunSession: (sessionId) => {
      if (!navigate({ page: "fleet" })) return false;
      setSelectedId(sessionId);
      if (layout === "board") setBoardOpen(true);
      // The existing request owner, nonce and all, rather than a second way to reveal a tab.
      requestWorkflowsTab(sessionId);
      return true;
    },
  }), [layout, navigate, requestWorkflowsTab]);
  /**
   * Every move the workflows tour makes: route transitions the dashboard already performs,
   * plus the two existing modal owners - Dispatch and the Bind workflow dialog. Opening the
   * dialog writes nothing; only its own buttons do, and the tour never presses them.
   */
  const workflowsNavigation = useMemo<WorkflowsTourNavigation>(() => ({
    showRuns: () => navigate({ page: "runs" }),
    showDispatchModal: () => {
      if (!navigate({ page: "fleet" })) return false;
      setFilter("");
      setLineDrawer(null);
      setBoardOpen(false);
      openDispatch();
      return true;
    },
    closeDispatch,
    showBindingChip: (sessionId) => {
      closeDispatch();
      setWorkflowBindingTarget(null);
      if (!navigate({ page: "fleet" })) return false;
      setFilter("");
      setLineDrawer(null);
      // With no session to stand on, the fleet itself is the surface the fallback copy
      // describes, so the move still succeeds.
      if (!sessionId) return true;
      setLayout("board");
      setSelectedId(sessionId);
      setBoardOpen(true);
      return true;
    },
    openBindingDialog: (sessionId) => {
      if (!sessionId) return true;
      setWorkflowBindingTarget({ sessionId });
      return true;
    },
    closeBindingDialog: () => setWorkflowBindingTarget(null),
    showRun: (runId, pane) => {
      setWorkflowBindingTarget(null);
      closeDispatch();
      return navigate({ page: "runs", runId, pane });
    },
  }), [closeDispatch, navigate, openDispatch, setLayout]);
  /**
   * The Setup tour's four moves, all of them ordinary route transitions.
   *
   * `showSettings` lands on the same category the gear itself opens, so the stop that points
   * at Setup in the rail is pointing at a row that is not selected yet. `showSetup` does the
   * same job twice over for the same reason: the stop that points at Trust in the rail is
   * still on Setup, so that row is unselected when it is spotlighted too.
   */
  const setupNavigation = useMemo<SetupTourNavigation>(() => ({
    showFleet: () => navigate({ page: "fleet" }),
    showSettings: () => navigate({ page: "settings", category: DEFAULT_SETTINGS_CATEGORY }),
    showSetup: () => navigate({ page: "settings", category: "setup" }),
    showTrust: () => navigate({ page: "settings", category: "trust" }),
  }), [navigate]);
  /**
   * The residents tour's moves: the Residents page on a profile, the fleet, and the drawer.
   *
   * `showDrawer` is not `showResidentDrawer`: that one puts the keyboard on a card, which would
   * pull focus out of the tour's popover, and the pin it never touches is the operator's.
   */
  const residentsNavigation = useMemo<ResidentsTourNavigation>(() => ({
    showProfile: (profileId) =>
      navigate(profileId ? { page: "residents", profileId } : { page: "residents" }),
    showFleet: () => navigate({ page: "fleet" }),
    showDrawer: () => {
      if (!navigate({ page: "fleet" })) return false;
      if (!residentDrawerShownRef.current) residentsTourOpenedDrawer.current = true;
      setResidentDrawerOpen(true);
      return true;
    },
    hideDrawer: () => {
      if (!residentsTourOpenedDrawer.current) return;
      residentsTourOpenedDrawer.current = false;
      setResidentDrawerOpen(false);
    },
    reachedEnd: () => {
      residentsTourReachedEnd.current = true;
    },
  }), [navigate]);
  const showFleetActionError = useCallback((message: string) => {
    if (fleetActionErrorTimer.current) clearTimeout(fleetActionErrorTimer.current);
    setFleetActionError(message);
    fleetActionErrorTimer.current = setTimeout(() => {
      fleetActionErrorTimer.current = null;
      setFleetActionError(null);
    }, 6000);
  }, []);
  useEffect(
    () => () => {
      if (fleetActionErrorTimer.current) clearTimeout(fleetActionErrorTimer.current);
    },
    [],
  );
  const openDiff = useCallback((sessionId: string, commit?: string) => {
    setSelectedId(sessionId);
    if (layout === "board") setBoardOpen(true);
    setDiffTabRequest((request) => ({
      sessionId,
      commit: commit ?? null,
      nonce: (request?.nonce ?? 0) + 1,
    }));
  }, [layout]);
  /**
   * Show one EXACT checkout-relative path in the session's Files workspace.
   *
   * The destination half of `openSessionFile`, split out because not every caller has
   * prose to parse. A path that came from `git diff` is already exact, and running it
   * through `workspaceFileTarget` would apply that function's `:line[:column]` rule to
   * it - correct for a path a human typed in a sentence, wrong for a file genuinely
   * named `notes:12`, which would silently open `notes` instead.
   *
   * `options.readOnly` opens the file without letting this window edit it, until the same path
   * is opened another way, except that a file already holding unsaved edits opens as it is, so no
   * edit is hidden (`applyReadOnlyRequest`). Its one caller is the task context review's Open file.
   */
  const openSessionPath = useCallback((
    sessionId: string,
    path: string,
    line?: number | null,
    options?: FileSelectOptions,
  ): void => {
    ensureFiles(sessionId);
    selectFile(sessionId, path, options);
    setSelectedId(sessionId);
    if (layout === "board") setBoardOpen(true);
    requestFilesTab(sessionId);
    // Carried beside the selection rather than through it: `files.select` is the file
    // controller's business and a scroll position is the viewer's, so folding a line into
    // `SessionFilesState` would put a transient request in durable per-session state.
    if (typeof line === "number" && line > 0) {
      setFileLineRequest((request) => ({
        sessionId,
        path,
        line,
        nonce: (request?.nonce ?? 0) + 1,
      }));
    }
  }, [ensureFiles, layout, requestFilesTab, selectFile]);

  /**
   * Open one of a session's checkout files from the inbox, from wherever the operator was.
   *
   * `focusSession`'s reason, for a file: the inbox opens over any page, and `openSessionPath`
   * only selects - so from Settings it closed the inbox and left Settings on screen, and a Fleet
   * filter that excluded the session hid the detail the file opens in. The file opens only once
   * the move to Fleet is accepted, so a dirty draft's "leave anyway?" still gets its say.
   *
   * A stable callback, not a plain function: it reaches every inbox question's `Markdown`,
   * whose memo compares the link handler by identity, so a new one per App render re-parsed
   * every open question on every SSE frame.
   */
  const openSessionPathOnFleet = useCallback((sessionId: string, path: string, line?: number | null): void => {
    navigate({ page: "fleet" }, (allowed) => {
      if (!allowed) return;
      setFilter("");
      openSessionPath(sessionId, path, line);
    });
  }, [navigate, openSessionPath]);

  const commentOnSessionPath = useCallback((sessionId: string, path: string): void => {
    openSessionPath(sessionId, path);
    setFileCommentRequest((request) => ({
      sessionId,
      path,
      nonce: (request?.nonce ?? 0) + 1,
    }));
  }, [openSessionPath]);

  const openSessionFile = useCallback((
    sessionId: string,
    href: string,
    probe = false,
  ): boolean | Promise<boolean> => {
    const session = sessions.find((candidate) => candidate.id === sessionId);
    const workspaceRoot = session ? sessionWorkspaceRoot(session) : null;
    let ambiguousRoot = false;
    const target = workspaceRoot ? workspaceFileTarget(href, workspaceRoot, () => {
      ambiguousRoot = true;
      return true;
    }) : null;
    if (!target) return false;
    if (probe) return ambiguousRoot ? probeFile(sessionId, target.path) : true;
    openSessionPath(sessionId, target.path, target.line);
    return true;
  }, [openSessionPath, probeFile, sessions]);

  /**
   * The overlays keyed on a session id, and how to drop that id.
   *
   * Whether an overlay is OPEN is answered by the registry, which the overlay populates
   * itself. This is the one fact the registry can't supply: which session an overlay is
   * bound to, so its id can be released when that session leaves the fleet. Declared
   * once here and consumed by the reconciliation effect below, so a new session-bound
   * overlay is one entry rather than another hand-written `if` in that effect.
   *
   * `reviewSessionId` is deliberately absent: the review modal is rendered from a lookup
   * that also requires a PENDING review, so it already closes on its own, and clearing
   * the id here would additionally stop it reopening when a session briefly drops out of
   * a sweep and comes back. That asymmetry predates this change; it isn't introduced by it.
   */
  const sessionBoundOverlays = useMemo(
    () => [
      { sessionId: resetSessionId, close: closeReset },
      { sessionId: completeSessionId, close: closeComplete },
      { sessionId: killSessionId, close: closeKill },
      { sessionId: requeueSentFor ? null : requeueSessionId, close: closeRequeue },
      { sessionId: filesSessionId, close: closeFiles },
      { sessionId: filePickerSessionId, close: closeFilePicker },
      {
        sessionId: workflowBindingTarget?.sessionId ?? null,
        close: () => setWorkflowBindingTarget(null),
      },
    ],
    [
      resetSessionId,
      completeSessionId,
      killSessionId,
      requeueSessionId,
      requeueSentFor,
      filesSessionId,
      filePickerSessionId,
      workflowBindingTarget,
      closeReset,
      closeComplete,
      closeKill,
      closeRequeue,
      closeFiles,
      closeFilePicker,
    ],
  );

  /**
   * The runs each conversation is carrying, in a stable order, keyed by session.
   *
   * A session running a multi-repo task has ONE RUN PER REPOSITORY it changed, and a surface
   * that showed only the newest would silently hide a review. So the fold keeps them all, and
   * `workflowRunsFor` below picks the newest per REPOSITORY rather than per session: a
   * repository whose review finished and was run again should show its current run, not two.
   *
   * Ordered by repository so a card's chips do not reshuffle every time one run updates. The
   * session's own repository sorts first because its `repoRoot` is resolved to the session's
   * root and the sort is stable within a repository - and for the fleet's single-repo
   * sessions, which have exactly one run, order is not a question.
   */
  const workflowRunsBySession = useMemo(() => {
    const bySession = new Map<string, Map<string, (typeof workflowRuns)[number]>>();
    for (const run of workflowRuns) {
      if (!run.sessionId) continue;
      const byRepo = bySession.get(run.sessionId) ?? new Map();
      const key = run.repoRoot ?? "";
      const current = byRepo.get(key);
      if (!current || run.updatedAt > current.updatedAt) byRepo.set(key, run);
      bySession.set(run.sessionId, byRepo);
    }
    const out = new Map<string, (typeof workflowRuns)[number][]>();
    for (const [sessionId, byRepo] of bySession) {
      out.set(
        sessionId,
        [...byRepo.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, run]) => run),
      );
    }
    return out;
  }, [workflowRuns]);

  /**
   * The workflow each live conversation is armed with, keyed by session.
   *
   * Only `active` bindings: orphaned and paused ones still exist and still describe the
   * conversation's history, but they will not run at this session's completion, and a chip
   * that named them would promise a review that is not coming. The dialog still shows them -
   * it is where reattaching happens - which is the difference between a card's one-line claim
   * and a surface that exists to manage the binding.
   */
  const workflowBindingBySession = useMemo(
    () => ownBindingBySession(
      workflowBindingSummaries,
      new Map(sessions.map((session) => [session.id, session.repoRoot])),
    ),
    [workflowBindingSummaries, sessions],
  );

  // The nav-bar filter matches every word of the query against the card's text.
  //
  // Ordered AFTER filtering, not before: `orderSessions` pulls an ensemble's siblings adjacent
  // and anchors the cluster at its first member, so a filter that hides that member has to be
  // applied first or the surviving siblings would sit at a position decided by a row nobody can
  // see. Keyboard nav and all three layouts read the result, so they stay in lockstep with
  // what's on screen.
  // Which sessions an open workflow run owns, folded once here off the same map the tile reads.
  // It reaches `orderSessions` as an argument rather than being looked up inside it because
  // held-ness is a join, not a property of a Session - see `heldSessionIds`.
  //
  // Folded from EVERY run rather than from `workflowRunsBySession`, which keeps only the newest
  // per repository for display: an older run of the same repository that is still open holds
  // the session just as surely, and the Pause menu refuses Hibernate on exactly this set.
  const heldIds = useMemo(() => {
    const runsBySession = new Map<string, (typeof workflowRuns)[number][]>();
    for (const run of workflowRuns) {
      if (run.sessionId) runsBySession.set(run.sessionId, [...(runsBySession.get(run.sessionId) ?? []), run]);
    }
    return heldSessionIds(runsBySession);
  }, [workflowRuns]);
  const pipelineRunByKey = useMemo(() => {
    const map = new Map<string, PipelineRun>();
    for (const run of pipelineRuns) map.set(pipelineRunKeyOf(run), run);
    return map;
  }, [pipelineRuns]);
  const pipelineCommissionById = useMemo(() => {
    const map = new Map<string, (typeof pipelineCommissions)[number]>();
    for (const commission of pipelineCommissions) map.set(commission.id, commission);
    return map;
  }, [pipelineCommissions]);

  // Repository grouping reorders the fleet, so it belongs to this memo's inputs rather than to
  // a view: `boardColumns` below is derived from the result, and the arrow keys walk those
  // arrays. Read from the same `useUiConfig` store BoardView and ConsoleView read it from, so
  // all three orderings agree by construction rather than by a prop being threaded correctly.
  // Where idle blocked sessions are drawn (Settings → Display → Blocked sessions), for the same
  // reason: the placement moves sessions between `boardColumns` arrays, so it is an input to
  // the one ordering rather than a decision a view makes while drawing.
  const { groupBoardByRepo: groupByRepo, blockedPlacement, blockedFrameCollapsed } = useUiConfig();
  const pinnedResidents = useMemo(() => pinnedResidentSessions(residentBySession), [residentBySession]);
  const residentReplacementBySession = useMemo(
    () => residentReplacementsBySession(sessions, tasks, residentRuns),
    [sessions, tasks, residentRuns],
  );
  // Console's detail is its selection. Board keeps its detail separate from the arrow-key
  // cursor; Enter or a click opens it, and what it opens is the cursor's session.
  const boardOpenId = boardOpen ? selectedId : null;
  const detailId = layout === "board" ? boardOpenId : selectedId;
  // Which residents are placed on the fleet (Settings → Display → Residents). Decided here,
  // once, from the open detail rather than from `visible`, so the rule never reads its own
  // output; the fleet memo below applies it before ordering, so the Board columns, both rails,
  // the arrow keys and the ⌘-numbers all inherit it and no view branches on placement. While a
  // detail is open, every resident that needs you is a row in the Needs you rail.
  const placement = useMemo(
    () => placeResidents({
      placement: residentPlacement,
      residentIds: residentBySession.keys(),
      toneOf: (id) => {
        const session = sessions.find((candidate) => candidate.id === id);
        return session ? stateDisplay(session).tone : null;
      },
      drawerOpen: residentDrawerShown,
      openDetailId: detailId,
    }),
    [residentPlacement, residentBySession, sessions, residentDrawerShown, detailId],
  );
  // The inbox and Idle share dismissals. Until the first read, the inbox holds back dismissible
  // rows and their counts. Idle shows stalled cards so a delayed or failed read still leaves
  // their fixes reachable. A previously dismissed card can appear briefly after a reload.
  const attentionDismissals = useAttentionDismissals(attentionDismissalsRevision, stalls);
  // The `inbox-title-bar` flag: Settings → Inbox categories, Stuck Remind me later and
  // rule-scoped Dismiss, report Dismiss, and mutes that silence notifications only. With the flag
  // off none of these reach the fold, so it is exactly the fold it was.
  const inboxRules = resolveFeatureFlag(INBOX_TITLE_BAR_FLAG_ID, featureFlags);
  // The `inbox-launch-failures` flag: a Did not start row per open launch failure, and the
  // `did not start` figure opening the inbox on the newest one instead of the board.
  const inboxLaunchFailures = resolveFeatureFlag(INBOX_LAUNCH_FAILURES_FLAG_ID, featureFlags);
  const inboxCategories = useUiConfig().inbox.categories;
  // Read only once the daemon's flag snapshot is applied. Before it, `inboxRules` is the registry
  // stage (default-on), which a stored off contradicts; the daemon answers a read it gates with a
  // 404, so asking early logs a console error on every load of an install with the flag off.
  const cleanupRecovery = resolveFeatureFlag(AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, featureFlags)
    && resolveFeatureFlag(WORKTREE_CLEANUP_RECOVERY_FLAG_ID, featureFlags);
  const reminders = inboxRules || workflowInbox || cleanupRecovery || systemAlertsOn;
  const attentionSnoozes = useAttentionSnoozes(attentionDismissalsRevision, reminders && hasSnapshot);
  // Snoozes are set-aside rows like dismissals, so while they are unknown under the preview the
  // inbox holds back as it does for unknown dismissals.
  const attentionHeld = attentionDismissals.dismissed === null || (reminders && attentionSnoozes.snoozes === null);
  // Idle's Stalled section: the idle stalls, by session, that the Board and the
  // Console rail draw under the Stalled rule and the inbox no longer folds. One map, handed to the
  // fleet ordering below and to both views, so the arrow keys walk the order the columns draw.
  const stalledById = useMemo(
    () => stalledSessions(stalls, attentionDismissals.dismissed, inboxRules),
    [stalls, attentionDismissals.dismissed, inboxRules],
  );
  // Idle points to the first visible parked run in Inbox order. A session can also
  // have an unrelated real stall, which keeps its own facts and dismissal.
  const workflowInboxLinks = useMemo(() => {
    const links = new Map<string, string>();
    if (!workflowInbox || attentionHeld || !inboxCategories.workflowRuns) return links;
    const { workflowRows } = workflowInboxRows({
      workflowRuns, categories: inboxCategories, dismissed: attentionDismissals.dismissed ?? undefined,
      snoozes: attentionSnoozes.snoozes ?? undefined, now: Date.now(),
    }, new Map(streamSessions.map(session => [session.id, session])));
    for (const { id, session, run } of workflowRows) {
      if (workflowRunParkedOnSession(run.status) && !links.has(session.id)) links.set(session.id, id);
    }
    return links;
  }, [attentionDismissals.dismissed, inboxCategories, attentionSnoozes.snoozes, attentionHeld, workflowRuns, workflowInbox, streamSessions]);
  const dismissAttention = attentionDismissals.dismiss;
  const dismissStall = useCallback(async (sessionId: string, stall: Stall) => {
    const name = sessionsRef.current.find(session => session.id === sessionId)?.name;
    const error = await dismissAttention([stallDismissalKey(sessionId, stall)]);
    if (error) showFleetActionError(name ? `${name} · ${error}` : error);
  }, [dismissAttention, showFleetActionError]);
  // Which sessions sit under Idle's Awaiting rule. Time-dependent (an overdue wait leaves the
  // section), so a slow clock runs while any wait stands. Computed once, here, and handed to
  // BoardView and ConsoleView (`awaitingIds`), so the arrow keys walk the order the columns draw
  // even in the tick a deadline passes.
  const awaitingNow = useNow(anyAwaiting(sessions), 15_000);
  // The same Set object while its members are unchanged, so a tick that moves no wait across
  // its deadline does not rerun the fleet ordering below or redraw its cards.
  const awaitingIdsRef = useRef<ReadonlySet<string>>(NO_AWAITING_SESSIONS);
  const awaitingIds = useMemo(() => {
    awaitingIdsRef.current = keepAwaitingIds(awaitingIdsRef.current, awaitingSessionIds(sessions, awaitingNow));
    return awaitingIdsRef.current;
  }, [sessions, awaitingNow]);
  const fleet = useMemo(() => {
    const placed = placement.excluded.size > 0
      ? sessions.filter((s) => !placement.excluded.has(s.id))
      : sessions;
    const streamScoped = activeWorkStreamFilter === "all"
      ? placed
      : placed.filter((s) =>
          sessionMatchesWorkStreamFilter(
            s,
            tasksById,
            activeWorkStreamFilter,
            residentBySession.has(s.id),
          ),
        );
    const matched = !fleetQuery ? streamScoped : streamScoped.filter((session) => {
      const mark = residentBySession.get(session.id);
      if (!mark) return matchesSessionFilter(session, fleetQuery, [allCallSigns.get(session.id)]);
      const residentFields = [mark.listeningTitle ?? "", mark.name, mark.label, residentMarkTitle(mark), mark.pin ? "⤒" : null];
      if (placement.visitors.has(session.id)) {
        residentFields.push(RESIDENT_VISITOR_NOTE, "needs you");
      } else {
        residentFields.push(session.activity, liveActivity(session) ?? subagentActivityLine(session));
        if (mark.loop) {
          residentFields.push(...residentLoopSearchFields(mark.loop, session, residentSearchNow));
          if (layout === "board") {
            residentFields.push(
              RESIDENT_LOOP_CONTROLS_LABEL,
              ...residentLoopActions(mark).map(({ label }) => label),
              residentMarkOnCall(mark) ? "Talk to it" : null,
              residentLoopFeedback.get(mark.runId)?.error ?? null,
            );
          }
        }
      }
      return matchesSessionFilter(session, fleetQuery, residentFields);
    });
    return orderSessions(
      matched, heldIds, groupByRepo, pipelineCommissionById, pipelineRunByKey, pinnedResidents, blockedPlacement,
      awaitingIds, stalledById, workflowInboxLinks,
    );
  }, [sessions, placement, activeWorkStreamFilter, tasksById, fleetQuery, allCallSigns, residentBySession, residentSearchNow,
    residentLoopFeedback, layout, heldIds, groupByRepo, pipelineCommissionById, pipelineRunByKey,
    pinnedResidents, blockedPlacement, awaitingIds, stalledById, workflowInboxLinks]);
  const visible = fleet.sessions;
  voiceFocusFleet.current = visible;
  // The sessions Idle's Stalled section draws, which are the only stalls the inbox leaves out
  // (`inboxStalls`). Read off the ordering itself rather than re-derived from the stall kinds, so
  // a stalled session the fleet does not hold - a resident in the residents drawer - keeps its
  // Stuck row instead of being shown nowhere. Ordered over the placed fleet WITHOUT either the
  // text search filter or the work-stream filter, matching `src/server/inbox-figures.ts`: a card
  // hidden by a filter is still in Idle, so filtering or clearing a filter to open a session
  // never moves sibling stalls into or out of the inbox.
  const stalledDrawn = useMemo(() => {
    if (stalledById.size === 0) return NO_STALLED_DRAWN;
    const drawnStalls = (groups: typeof fleet.groups) => {
      const drawn = stalledInOrder(groups);
      return workflowInboxLinks.size ? new Set([...drawn].filter(id => stalledById.has(id))) : drawn;
    };
    if (!fleetQuery && activeWorkStreamFilter === "all") return drawnStalls(fleet.groups);
    const placed = placement.excluded.size > 0
      ? sessions.filter((s) => !placement.excluded.has(s.id))
      : sessions;
    return drawnStalls(orderSessions(
      placed, heldIds, groupByRepo, pipelineCommissionById, pipelineRunByKey, pinnedResidents, blockedPlacement,
      awaitingIds, stalledById, workflowInboxLinks,
    ).groups);
  }, [stalledById, workflowInboxLinks, fleetQuery, activeWorkStreamFilter, fleet, placement, sessions, heldIds, groupByRepo, pipelineCommissionById,
    pipelineRunByKey, pinnedResidents, blockedPlacement, awaitingIds]);
  /**
   * The session whose detail is open: the fleet list first, then - in Drawer placement - the
   * open resident, which no fleet list holds. The views draw the detail from this, and the
   * selected-session actions below act on it.
   */
  const detailSession = detailSessionLookup({
    id: detailId,
    fleet: visible,
    sessions,
    placement: residentPlacement,
    isResident: (id) => residentBySession.has(id),
  });
  // The selection, read the same way. A resident counts only while it IS the open detail, so a
  // Board cursor left on a resident whose drill-in closed never aims a key at a session nobody
  // can see.
  const selected = selectedId
    ? visible.find((s) => s.id === selectedId) ?? (selectedId === detailId ? detailSession : null)
    : null;
  /** An open resident's detail: on screen while no fleet list names it. */
  const openResident = detailSession && !visible.includes(detailSession) ? detailSession : null;
  /**
   * The open detail's resident in Drawer placement, whether or not a rail row names it: a
   * resident asking in the Needs you rail is on the fleet, and the Escape that leaves its detail
   * still hands the keyboard back to its drawer card.
   */
  const detailResidentId = residentsInDrawer && detailSession && residentBySession.has(detailSession.id)
    ? detailSession.id
    : null;
  /**
   * The drawer's Needs you group, including residents in the rail. The review shortcut
   * uses this group when the inbox entry point does not apply.
   */
  const drawerAsking = useMemo(() => {
    if (!residentDrawerShown) return [];
    return residentDrawerGroups(visibleResidentEntries).needsYou.flatMap((entry) => (entry.session ? [entry.session] : []));
  }, [residentDrawerShown, visibleResidentEntries]);
  /**
   * Residents the operator paused, by session: a paused resident does not wake, so its open
   * questions read as stopped on every surface (`questionAgentStatus`). Components read it from
   * `PausedResidentsContext`; the review chord is handed it through `residentKeysRef`.
   */
  const pausedResidents = useMemo(() => pausedResidentSessionIds(residentRuns, streamSessions), [residentRuns, streamSessions]);
  /**
   * What the global key handler needs about residents, read through a ref so the listener does
   * not re-subscribe on every resident or drawer change.
   */
  const residentKeysRef = useRef({
    entries: residentEntries,
    openResident,
    detailResidentId,
    drawerAsking,
    pausedResidents,
    detailId,
    visitors: placement.visitors,
    openDetail: openResidentDetail,
    leftDetail: (_sessionId: string): void => {},
    leaveConsoleDetail: (_sessionId: string): void => {},
  });
  residentKeysRef.current = {
    entries: residentEntries,
    openResident,
    detailResidentId,
    drawerAsking,
    pausedResidents,
    detailId,
    visitors: placement.visitors,
    openDetail: openResidentDetail,
    // The Escape that left a resident's detail. With the drawer on screen beside it, the
    // keyboard goes back to that resident's card.
    leftDetail: (sessionId) => {
      if (!residentDrawerShown) return;
      setResidentDrawerSelected(sessionId);
      focusResidentCard(sessionId);
    },
    // Console: an open resident has no rail row to hand the keyboard back to, so the Escape that
    // would peel the reader leaves the detail instead.
    leaveConsoleDetail: (sessionId) => {
      setSelectedId(null);
      residentKeysRef.current.leftDetail(sessionId);
    },
  };

  const openConversationInbox = useCallback(() => {
    const sessionId = route.page === "fleet" ? residentKeysRef.current.detailId : null;
    setInbox(current => inboxForConversation(current, sessionId));
  }, [route.page]);
  useEffect(() => {
    if (!voiceHints || !connected || !voiceWindowId || route.page === "voice-card") return;
    return listenForVoiceOpenInbox(window, voiceWindowId, () => {
      window.missionDesktop?.revealVoiceDashboard?.();
      openConversationInbox();
    });
  }, [voiceHints, connected, voiceWindowId, route.page, openConversationInbox]);

  // Restoring rows are Board-only, but while they are visible there they obey the same
  // nav-bar filter contract as real session cards: title, displayed state, and agent. Keep
  // this derivation in App beside `visible`, so the layout remains an arranger rather than
  // growing a second opinion about what the operator asked to see.
  const visibleRestoringSessions = useMemo(() => {
    const scoped = activeWorkStreamFilter === "all"
      ? restoringSessions
      : restoringSessions.filter((session) =>
          restoringMatchesWorkStreamFilter(session, tasksById, activeWorkStreamFilter),
        );
    const q = filter.trim().toLowerCase();
    return q
      ? scoped.filter((session) => matchesRestoringFilter(session, q))
      : scoped;
  }, [restoringSessions, tasksById, activeWorkStreamFilter, filter]);

  // The same filter over the board's Backlog column. A backlog item is a card the
  // operator is looking at, so the one filter box has to narrow it too - it used to
  // read straight off the unfiltered task list, which left "ghostty" showing all
  // fourteen items while the session layout beside it narrowed to none.
  const visibleBacklog = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const items = backlogTasks(tasks).filter((t) =>
      taskMatchesWorkStreamFilter(t, activeWorkStreamFilter, false),
    );
    if (!q) return items;
    return items.filter((t) => matchesBacklogSearch(t, q));
  }, [tasks, activeWorkStreamFilter, filter]);
  // The Backlog's Hibernated section, narrowed by the same filter box for the same reason.
  const visibleHibernated = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const items = hibernatedTasks(tasks).filter((t) =>
      taskMatchesWorkStreamFilter(t, activeWorkStreamFilter, false),
    );
    if (!q) return items;
    return items.filter((t) => matchesBacklogSearch(t, q));
  }, [tasks, activeWorkStreamFilter, filter]);

  // Dispatched, not yet standing on a session. Deliberately NOT narrowed by text `filter`: this
  // is the answer to "did my dispatch land?", asked in the seconds after pressing Dispatch,
  // and a search left over from browsing the fleet must not make the reply look like "no".
  // Work stream filtering DOES scope the visible provisioning placeholders (residents exempt).
  const dispatchingTasks = useMemo(() => provisioningTasks(tasks), [tasks]);
  const visibleDispatchingTasks = useMemo(
    () =>
      dispatchingTasks.filter((t) =>
        taskMatchesWorkStreamFilter(t, activeWorkStreamFilter, t.kind === "resident"),
      ),
    [dispatchingTasks, activeWorkStreamFilter],
  );
  // Dispatches that never started and have not been dismissed: the failed tiles, the Backlog
  // and session-card notices, and the top bar's `did not start` count all read these groups.
  const launchFailureGroups = useMemo(() => openLaunchFailureGroups(tasks), [tasks]);
  // Held at zero until the first snapshot: before it, every running task would look
  // sessionless only because no session has arrived yet.
  const lostTaskCount = useMemo(
    () => (hasSnapshot ? lostTasks(tasks, sessions).length : 0),
    [hasSnapshot, tasks, sessions],
  );
  // Any open failure keeps the layout mounted: on the Console rail every one of them is a row,
  // and on the Board a returned one whose Backlog card is hidden becomes a tile.
  // `failedLaunchTiles` stays fleet-wide for top-bar counts; `visibleFailedLaunchTiles` scopes
  // layout mounting to the active work stream (residents exempt).
  const failedLaunchTiles = launchFailureGroups.length;
  const visibleFailedLaunchTiles = useMemo(
    () =>
      launchFailureGroups.filter((group) => {
        const latest = latestLaunchFailure(group);
        return taskMatchesWorkStreamFilter(latest, activeWorkStreamFilter, latest.kind === "resident");
      }).length,
    [launchFailureGroups, activeWorkStreamFilter],
  );

  const counts = useMemo(() => summarize(sessions), [sessions]);
  // Every pause control reads this one fold (`lib/fleet-pause.ts`), so the title bar, the
  // cards and the console cannot count paused sessions differently.
  const fleetPause = useMemo(() => fleetPauseView(sessions, pauseState), [sessions, pauseState]);
  // Questions parked with "Remind me later", for the inbox's Snoozed section and the topbar's
  // `snoozed` segment - one list, so the figure and what opens under it cannot disagree.
  const snoozed = useMemo(() => snoozedQuestions(reviews, streamSessions), [reviews, streamSessions]);

  // Live schedule names by id, so a generated task's provenance mark reads "Scheduled by
  // <name>" without every renderer re-deriving it. Archived schedules leave the live
  // catalog, so their tasks fall back to a generic label - the deep link still works.
  const scheduleNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const schedule of schedules) map.set(schedule.id, schedule.name);
    return map;
  }, [schedules]);
  // Live ensemble runs by id, so a cluster header, a chip's progress suffix and a tile flag's
  // hover copy all read the same summary. Keyed by RUN, not by session: a cluster header is
  // drawn once for several sessions, so a per-session join (the shape `workflowRunBySession`
  // takes) would answer a question nothing here is asking.
  const ensembleSummaryByRun = useMemo(() => {
    const map = new Map<string, (typeof ensembleSummaries)[number]>();
    for (const summary of ensembleSummaries) map.set(summary.id, summary);
    return map;
  }, [ensembleSummaries]);
  // The same shape for the other kind of run a session can sit under: an external engine's
  // pipeline - keyed by `pipelineRunKey` because that is what a session's own link
  // reconstitutes and what `orderSessions` buckets by. EMPTY on every fleet observing no
  // engine, which is the map every consumer of it is written to fall back from.
  // The Ensembles tab badge: runs the DAEMON flagged as needing attention (a parked decision,
  // a failure, an unreadable row, or a member sitting on your answer). Counted here, never
  // recomputed - `ensembleNeedsAttention` is the server's derivation and the run list's dot,
  // the away digest and this badge must not invent competing thresholds.
  const ensembleAttentionCount = useMemo(
    () => ensembleSummaries.filter((s) => s.attention).length,
    [ensembleSummaries],
  );
  // Everything waiting on a person, in one ordered queue: the inbox renders it and the topbar
  // segment counts it, so the figure and what opens under it are the same fold rather than two
  // questions that agree until they don't. Folded here because every input is already in this
  // scope - and NOT through `detectAlerts`, which answers a different question (what deserves
  // an OS notification while you are away) and deliberately excludes reviews.
  //
  // Stuck rows whose message box is open, by session: the inbox's half of the `onReplyBox`
  // contract, which the session detail reads so its send composer gives way to that box.
  const [inboxReplyBoxes, setInboxReplyBoxes] = useState<ReadonlySet<string>>(() => new Set());
  const noteInboxReplyBox = useCallback((sessionId: string, present: boolean) => {
    setInboxReplyBoxes((boxes) => withInboxReplyBox(boxes, sessionId, present));
  }, []);
  // The full fold's input, or null while the inbox is held (its dismissals, or under the preview
  // its snoozes, are not known yet). Kept apart from the fold so the `need you` tooltip can fold
  // the same input with every category on to name why a Needs you session counts no ask.
  const attentionInput = useMemo<AttentionInput | null>(
    () =>
      attentionDismissals.dismissed === null || (reminders && attentionSnoozes.snoozes === null)
        ? null
        : {
            sessions,
            ...(workflowInbox ? { workflowRuns, categories: { workflowRuns: inboxCategories.workflowRuns } } : {}),
            ...(reminders && attentionSnoozes.snoozes ? { snoozes: attentionSnoozes.snoozes, now: Date.now() } : {}),
            reviewSessions: streamSessions,
            reviews: pendingReviews,
            residentRuns,
            ensembles: ensembleSummaries,
            pipelineRuns,
            pipelineCommissions,
            tasks,
            dismissed: attentionDismissals.dismissed,
            // "Agent reports are listed in the inbox" off leaves out the Reports section and the
            // to read figure without marking anything read; each conversation keeps its reports.
            ...(inboxRules
              // Under the preview the Reports category decides, a mute only silences
              // notifications, and Stuck rows honour snoozes and rule-scoped dismissals.
              ? {
                  reports,
                  categories: inboxCategories,
                  inboxRules: true,
                }
              : alertSettings.reportsInInbox ? { reports, mutedAuthors: mutedReportAuthors } : {}),
            // Stuck rows fold the daemon's stalls, and leave the idle ones Idle's Stalled section
            // draws to it.
            ...(stalls ? { stalls: inboxStalls(stalls, stalledDrawn) } : {}),
            ...(inboxLaunchFailures ? { launchFailures: true } : {}),
            ...(focusedInbox ? { focusedInbox: true } : {}),
            worktreeCleanupAttention,
            ...(openSystemAlerts ? { systemNotifications: openSystemAlerts } : {}),
            ...inboxReplies,
          },
    [
      sessions,
      streamSessions,
      workflowRuns,
      workflowInbox,
      reminders,
      pendingReviews,
      stalls,
      stalledDrawn,
      ensembleSummaries,
      pipelineRuns,
      pipelineCommissions,
      tasks,
      residentRuns,
      attentionDismissals.dismissed,
      alertSettings.reportsInInbox,
      reports,
      mutedReportAuthors,
      inboxRules,
      inboxCategories,
      attentionSnoozes.snoozes,
      inboxLaunchFailures,
      focusedInbox,
      worktreeCleanupAttention,
      openSystemAlerts,
      inboxReplies,
    ],
  );
  const attention = useMemo(
    () =>
      attentionInput === null
        // Held, but under the same rule as the full fold: "Agent reports are listed in the inbox"
        // off lists and counts no report here either, and a muted author's reports are left out.
        // Under the preview the categories decide instead, and mutes hide nothing.
        ? inboxRules
          ? foldWhileDismissalsUnknown(reports, sessions, undefined, {
            reviewSessions: streamSessions,
            categories: inboxCategories,
            inboxRules: true,
            ...(focusedInbox ? { focusedInbox: true } : {}),
            ...(inboxLaunchFailures ? { launchFailureTasks: tasks } : {}),
            ...inboxReplies,
          })
          : foldWhileDismissalsUnknown(
            alertSettings.reportsInInbox ? reports : undefined,
            sessions,
            mutedReportAuthors,
            {
              reviewSessions: streamSessions,
              ...(focusedInbox ? { focusedInbox: true } : {}),
              ...(inboxLaunchFailures ? { launchFailureTasks: tasks } : {}),
              ...inboxReplies,
            },
          )
        : foldAttention(attentionInput),
    [attentionInput, inboxRules, focusedInbox, reports, sessions, streamSessions, inboxCategories, alertSettings.reportsInInbox, mutedReportAuthors,
      inboxLaunchFailures, tasks, inboxReplies],
  );
  const voiceNavigation = useVoiceNavigation(!activeTour && !overlays.anyOpen && !workflowDirty ? formClient : undefined,
    confirmedFlags, achievementsOn && tourPreferenceHydrated, navigate, openSettingsAnchor);
  const [voiceInbox, setVoiceInbox] = useState<string>();
  // If a review leaves while focus confirmation is in flight, its replacement
  // must not become the sole destination of speech captured before it arrived.
  const inboxCandidates = formClient && !activeTour && overlays.onlyOpen(OVERLAY_IDS.attention)
    ? attention.items.flatMap(item => item.kind === "session_reviews"
      ? item.reviews.filter(r => voiceReviewEligible(r, voice?.planFormsByVoice !== false)).map(r => r.id) : []) : [];
  const inboxClient = inboxCandidates.length ? formClient : undefined;
  const inboxScope = JSON.stringify(inboxCandidates);
  useLayoutEffect(() => {
    inboxClient?.setInboxGeneration(crypto.randomUUID());
    return () => inboxClient?.setInboxGeneration(undefined);
  }, [inboxClient, inboxScope]);
  useLayoutEffect(() => inboxClient?.offer("inbox", instance => {
    setVoiceInbox(instance);
    openConversationInbox();
  }, () => setVoiceInbox(undefined)), [inboxClient, openConversationInbox]);

  // The topbar's `snoozed` figure: snoozed questions, plus, under the preview, the Stuck rows a
  // snooze is holding back while the Stuck category is on (`inboxFigures`).
  const inboxRulesControls = useMemo(
    () => ({ onRemindLater: attentionSnoozes.snooze, onShowNow: attentionSnoozes.showNow }),
    [attentionSnoozes.snooze, attentionSnoozes.showNow],
  );
  const { snooze: snoozeItem, showNow: showItemNow } = attentionSnoozes;
  const systemAlertControls = useMemo<SystemAlertControls>(() => ({
    onFix: async (id) => {
      const result = await api.fixSystemNotification(id);
      return result.ok
        ? { ok: true, taskId: result.task?.id ?? null, sessionId: result.sessionId ?? null }
        : { ok: false, error: `Could not start an agent: ${result.error ?? "the daemon refused"}` };
    },
    taskEnded: (taskId) => {
      const task = tasksById.get(taskId);
      return task !== undefined && !isActiveTask(task.status);
    },
    onRetry: api.retrySystemNotification,
    onAcknowledge: async (id) => {
      const result = await api.acknowledgeSystemNotification(id);
      return result.ok ? null : `Could not acknowledge: ${result.error ?? "the daemon refused"}`;
    },
    onRemindLater: (itemId, delay) => snoozeItem(itemId, "system-alert", delay),
    onShowNow: showItemNow,
    onOpenSettings: (link) => openSettingsAnchor(link.category, link.anchor),
  }), [snoozeItem, showItemNow, openSettingsAnchor, tasksById]);
  // Under the preview, the one `inboxFigures` the title bar reads: the Inbox mark's badge, ring
  // and neutral count, and the Needs you header's dots (its per-session shares).
  const titleBarFigures = useMemo(
    () => (inboxRules ? inboxFigures(attention, { snoozedQuestions: snoozed.length }) : null),
    [inboxRules, attention, snoozed.length],
  );
  const snoozedFigure = titleBarFigures ? titleBarFigures.snoozed : snoozed.length + (attention.snoozedWorkflowRuns?.length ?? 0)
    + (attention.snoozedSystemAlerts?.length ?? 0);
  // Under the preview, `need you` and `working` are the Board's own Needs you and Working columns
  // over the whole fleet: every session, unfiltered and with drawer residents in, placed with the
  // same inputs as `stalledDrawn`, so a search or the drawer never changes them.
  const titleBarCounts = useMemo(
    () => (inboxRules
      ? titleBarBubbles(sessions, {
          held: heldIds,
          groupByRepo,
          pipelineCommissionById,
          pipelineRunByKey,
          pinnedResidents,
          blockedPlacement,
          awaiting: awaitingIds,
          stalls: stalledById,
          workflowInboxLinks,
        })
      : null),
    [inboxRules, sessions, heldIds, groupByRepo, pipelineCommissionById, pipelineRunByKey, pinnedResidents,
      blockedPlacement, awaitingIds, stalledById, workflowInboxLinks],
  );
  // What the engines say is at work, over every run the stream holds.
  const topBarWorkflows = resolveFeatureFlag(TOP_BAR_WORKFLOWS_FLAG_ID, featureFlags);
  const workflowsAtWork = useMemo(
    () => (topBarWorkflows ? workflowActivityTotals(workflowRuns.values()) : null),
    [topBarWorkflows, workflowRuns],
  );
  // The `need you` tooltip: what it counts, and why a Needs you session adds no ask, from the
  // fold's own inputs. While the inbox is held the hold is the one cause it names.
  const needYou = workflowInbox
    ? workflowNeedYou(attention, titleBarCounts?.needYouIds ?? sessions.filter(s => stateDisplay(s).tone === "attention").map(s => s.id))
    : titleBarCounts?.needYou ?? counts.attention;
  const needYouTip = useMemo(() => {
    if (!titleBarCounts || !titleBarFigures) return undefined;
    const gaps = attentionInput === null
      ? NO_NEED_YOU_GAPS
      : needYouGaps(
          titleBarCounts.needYouIds,
          titleBarFigures.bySession,
          () => foldAttention({ ...attentionInput, categories: undefined }),
          new Set(snoozed.map((entry) => entry.session.id)),
        );
    return needYouTooltip({ needYou, workflow: needYou !== titleBarCounts.needYou, filtered: fleetQuery !== "", held: attentionHeld, gaps });
  }, [needYou, titleBarCounts, titleBarFigures, attentionInput, attentionHeld, snoozed, fleetQuery]);
  const reportsById = useMemo(() => new Map(reports.map((report) => [report.id, report])), [reports]);
  // The band's report as the window's state moves on: followed to its replacement, and gone once
  // a Reports row lists it (`pinnedToShow`).
  const pinnedBand = useMemo<PinnedReport | null>(() => {
    if (pinnedReport?.status !== "ready") return pinnedReport;
    const report = pinnedToShow(pinnedReport.report, reportsById, attention);
    return report ? { status: "ready", report } : null;
  }, [pinnedReport, reportsById, attention]);
  // The pin follows what the band draws: once it draws a replacement (or a newer copy), that is
  // what it falls back to when the report later leaves the waiting reports, never the version it
  // replaced.
  useEffect(() => {
    if (pinnedReport?.status !== "ready" || pinnedBand?.status !== "ready") return;
    if (pinnedBand.report !== pinnedReport.report) setPinnedReport({ status: "ready", report: pinnedBand.report });
  }, [pinnedBand, pinnedReport]);
  // Read when a report notification is clicked, which may be long after it was raised: the
  // reports and the fold are taken as they are at the click.
  const notificationReads = useRef({ reportsById, attention });
  notificationReads.current = { reportsById, attention };
  openReportFromNotification.current = (reportId) => {
    // Opens the inbox if it is closed; one already open keeps whatever it was asked to focus.
    setInbox((current) => current ?? { focusSessionId: null });
    const show = ({ where, report }: ReportPlacement) => {
      setPinnedReport(where === "band" ? { status: "ready", report } : null);
      // Opened as a click on its row would open it: recorded once, never marked read.
      setOpenReportId(report.id);
      openReportRoot.current = report.rootId;
      recordReportOpened(report);
    };
    const request = ++pinnedRequest.current;
    const found = reportToShow(reportId, notificationReads.current.reportsById, notificationReads.current.attention);
    if (found.where !== "fetch") {
      show(found);
      return;
    }
    // Already read, or replaced by a report this window never saw: the daemon resolves it.
    setPinnedReport({ status: "loading" });
    void fetchReport(reportId).then((answer) => {
      if (request !== pinnedRequest.current) return;
      if (!answer) {
        setPinnedReport({ status: "failed" });
        return;
      }
      const now = notificationReads.current;
      show(placeReport(resolvedReport(answer, now.reportsById), now.attention));
    });
  };
  // The topbar badge: enabled schedules the daemon flagged as needing attention. Health is
  // the server's derivation (`schedule.health`); this only counts it, never recomputes it.
  const scheduleAttentionCount = useMemo(
    () => schedules.filter((s) => s.health === "attention").length,
    [schedules],
  );
  // First pending `input` review per session, so Foreman's Approve resolves the
  // right one instead of typing a terminal reply the blocked agent won't see.
  const inputReviewBySession = useMemo(() => {
    const m = new Map<string, string>();
    for (const r of pendingReviews) {
      if (r.kind === "input" && !m.has(r.sessionId)) m.set(r.sessionId, r.id);
    }
    return m;
  }, [pendingReviews]);
  // Every pending review id, so Foreman's Approve can tell whether the review a
  // draft targets (its `handledMarker`) is still live or has since been resolved.
  const pendingReviewIds = useMemo(
    () => new Set(pendingReviews.map((r) => r.id)),
    [pendingReviews],
  );
  const foremanMode = foreman.config?.mode ?? "dry-run";
  const foremanAllowlist = foreman.config?.repoAllowlist;
  // The shipped default is OFF, and the worker short-circuits its whole loop on it -
  // so a card that reports only the MODE would explain a queue that isn't running by
  // describing what Foreman would do if it were running at all.
  const foremanEnabled = foreman.config?.enabled ?? false;
  // Null until BOTH reads land. A missing status cannot prove that a live worker owns the
  // lease, and a missing config cannot prove which repositories it may act in.
  const backlogTrust: BacklogTrustView | null = foreman.config && foreman.status
    ? {
        enabled: foreman.config.enabled,
        mode: foreman.config.mode,
        running: foreman.status.running,
        autoBacklog: foreman.config.autoBacklog,
        repoAllowlist: foreman.config.repoAllowlist,
      }
    : null;

  // The board's columns as ids, so the arrow keys can cross between them. Read off the same
  // `orderSessions` result the board renders - not a second grouping pass - so navigation
  // can't disagree with what's on screen, cluster reordering included.
  // Sessions inside a folded repository frame. A fold takes cards out of the DOM, so navigation
  // has to step over them: without this the cursor walked into rows nobody could see, nothing
  // drew as selected, and Enter opened a session that was not on screen. Read from the same
  // store the two views fold through, so what the arrow keys skip and what the board hides are
  // one fact. Empty for every fleet nobody has folded, which is nearly all of them.
  // Memoized because a fresh Set on every render would re-install the keyboard listener that
  // reads it, and recompute `boardColumns` beneath it, on every render. Both inputs are stable
  // between renders - the store hands back the same set until a fold changes it, and `fleet` is
  // itself a memo - so this recomputes exactly when a fold or the fleet moves.
  const collapsedRepoKeys = useRepoCollapsed();
  // And the sessions in a Board column collapsed to a strip, for the same reason. Only on the
  // Board OVERVIEW: the Console rail has no columns to collapse, and once you drill in the
  // focused column is drawn as the rail in full whatever the overview had folded, so its rows
  // have to stay walkable there.
  const { collapsedBoardColumns: collapsedColumns, boardSidebarAllSessions } = useUiConfig();
  const replyDeliveryFailureCount = focusedInbox && repliesOn ? voiceReplyDeliveryFailures.length : 0;
  const hasAnswers = attention.total > 0;
  const hasOtherInboxItems = attention.toRead > 0 || snoozedFigure > 0 || replyDeliveryFailureCount > 0;
  // A filter can hide the selected detail without clearing the saved drill-in intent.
  // Navigation follows the overview that BoardView renders until a detail is visible again.
  const boardDetailOpen = layout === "board" && boardOpen && selected !== null;
  const allSessionsRail = boardDetailOpen && boardSidebarAllSessions;
  const idleColumn = boardDetailOpen && !allSessionsRail
    ? fleet.columns.find((column) => column.id === "idle" && column.sessions.some((session) => session.id === detailId))
    : undefined;
  const idleSectionRows = useMemo(() => idleColumn && idleRailSections(idleColumn), [idleColumn]);
  const selectedIdleSectionKey = idleSectionRows?.find((section) => detailId && section.sessionIds.includes(detailId))?.key;
  const [idleSectionState, setIdleSectionState] = useState({
    detailId,
    selectedSectionKey: selectedIdleSectionKey,
    overrides: new Map<string, boolean>(),
  });
  if (idleSectionState.detailId !== detailId || idleSectionState.selectedSectionKey !== selectedIdleSectionKey) {
    // An explicit collapse applies to the current conversation. When a session opens
    // or moves to another section, reveal its row before the rail renders.
    const overrides = new Map(idleSectionState.overrides);
    if (selectedIdleSectionKey) overrides.delete(selectedIdleSectionKey);
    setIdleSectionState({ detailId, selectedSectionKey: selectedIdleSectionKey, overrides });
  }
  const idleSections = useMemo(() => idleSectionRows?.map((section, index) => ({
    ...section,
    expanded: idleSectionState.overrides.get(section.key) ?? (index === 0 || section.key === selectedIdleSectionKey),
  })), [idleSectionRows, idleSectionState.overrides, selectedIdleSectionKey]);
  useLayoutEffect(() => {
    committedIdleSections.current = idleSections;
  }, [idleSections]);
  const hideCollapsedColumns = layout === "board" && !boardDetailOpen && collapsedColumns.length > 0;
  // The folded At the top of Idle frame hides its cards on the Board overview only, like a
  // collapsed column: the rails always list the Blocked group in full.
  const hideFoldedBlocked = layout === "board" && !boardDetailOpen && blockedFrameCollapsed
    && fleet.blockedPlacement === "idle";
  const foldedIds = useMemo(() => {
    const folded = new Set(hiddenSessionIds(fleet.groups, collapsedRepoKeys));
    for (const section of idleSections ?? []) {
      if (!section.expanded) for (const id of section.sessionIds) folded.add(id);
    }
    const inStrips = hideCollapsedColumns
      ? collapsedColumnSessionIds(fleet.columns, new Set(collapsedColumns))
      : new Set<string>();
    const inFrame = hideFoldedBlocked ? fleet.blocked : [];
    if (inStrips.size === 0 && inFrame.length === 0) return folded;
    return new Set([...folded, ...inStrips, ...inFrame.map((s) => s.id)]);
  }, [fleet, collapsedRepoKeys, hideCollapsedColumns, collapsedColumns, hideFoldedBlocked, idleSections]);

  // One array per drawn column, in Board order, so a Blocked lane or frame is walked as part
  // of the column that draws it and the Own column placement adds a sixth array.
  const boardColumns = useMemo(
    () => fleet.columns.map((c) => c.sessions.filter((s) => !foldedIds.has(s.id)).map((s) => s.id)),
    [fleet, foldedIds],
  );

  // ⌘1 … ⌘9, ⌘0, ⌘-, ⌘= over the fleet's sessions, derived from the arrays directly above.
  //
  // Off the SAME `boardColumns` the arrow keys walk, deliberately: the numbering has to cross
  // the tone columns in reading order and skip whatever a folded repository frame is hiding,
  // and both of those are already true of these arrays. Deriving it from a second pass over
  // the fleet would be a second opinion about the fleet's order, and the symptom would be a
  // keycap that opens its neighbour.
  //
  // BOTH fleet layouts, off that one derivation. The Console rail is what a Board column
  // morphs into on drill-in, and it draws its rows from the same `orderSessions` result in the
  // same order, so the concatenation of these columns IS the rail top to bottom: switching
  // layout re-draws the same twelve keys against the same twelve sessions rather than
  // renumbering them. A second assignment pass per layout could only ever be a second opinion
  // about one order.
  //
  // The registry item gates BOTH halves - see `board-card.ts` - so an operator who unchecks
  // it gets ⌘0/⌘-/⌘= back for whatever else they use them for, rather than keeping twelve
  // invisible chords.
  const shownDisplayItem = useDisplayItems();
  // The SAME two conditions the keydown arm needs to act, in one place, because this value
  // is also what tells the desktop shell whether to keep zoom's accelerators. The fleet route
  // is part of it rather than only a guard inside the handler: the layout state stays whatever
  // it was while an operator is on Library, Runs or Settings, so a condition that did not ask
  // about the page claimed ⌘0/⌘-/⌘= from the View menu on every one of those pages while the
  // handler returned early and nothing could answer them. Dead keys, and most visibly on the
  // Settings page that carries this very checkbox.
  //
  // No layout term any more, and that is the change rather than an omission: both fleet
  // layouts now print the keys and answer them, so a layout test here would release the row
  // on a Console that draws twelve keycaps.
  const cardShortcutsOn = route.page === "fleet" && shownDisplayItem("cardShortcut");
  const cardShortcuts = useMemo(
    // Visitor cards and residents asking in the rail are skipped, so the numbers do not shift
    // while a resident's ask is open or as a detail opens and closes.
    () => {
      if (!cardShortcutsOn) return NO_CARD_SHORTCUTS;
      const skipped = unnumberedResidents(placement);
      return assignCardShortcuts(skipped.size > 0
        ? boardColumns.map((column) => column.filter((id) => !skipped.has(id)))
        : boardColumns);
    },
    [cardShortcutsOn, boardColumns, placement],
  );
  // Read by the keydown handler through a ref, and synced in a LAYOUT effect - which is the
  // whole point of it being one.
  //
  // A passive `useEffect` flushes after paint, so re-subscribing the listener there left a
  // window in which the cards on screen already showed the new numbering while the installed
  // handler still closed over the previous map: ⌘3 pressed in that window opened the card that
  // WAS third. `useLayoutEffect` runs inside the commit, after the DOM mutation and before the
  // browser can paint or deliver a keystroke, so what is drawn and what the key opens cannot
  // come apart - which is the promise the keycap makes.
  //
  // It also takes `cardShortcuts` out of the listener's dependency array. That map is a fresh
  // Map whenever `boardColumns` moves, which is every session event on the fleet, so the array
  // was tearing down and re-installing a window keydown listener on every board reflow. Same
  // reason `overlaysRef` and `lineDrawerRef` are read through refs further down.
  const cardShortcutsRef = useRef(cardShortcuts);
  useLayoutEffect(() => {
    cardShortcutsRef.current = cardShortcuts;
  }, [cardShortcuts]);
  // Tell the desktop shell, so its View menu can hold ⌘0/⌘-/⌘= for zoom whenever this
  // dashboard is not using them. Without this the menu gave them up for good and the
  // preference could switch the feature off without giving the keys back - three keys that
  // nothing at all answered to, which is what its own description promises it undoes.
  //
  // The PREFERENCE, not `cardShortcuts.size`: the slot set moves every time a session
  // appears or leaves, and a zoom shortcut silently lost to a tenth agent showing up would
  // be worse than one that is plainly the board's while the feature is on. See
  // `main/menu-template.ts`, which owns that reasoning and the rule it implies.
  //
  // No-ops in a browser tab, where `missionDesktop` is undefined and there is no menu to
  // rebuild - the guard every caller of this bridge carries.
  //
  // TWO optional links, not one. `?.` on the bridge alone covers its absence and not this
  // METHOD's, and a bridge object without the member - an older preload beside a newer
  // renderer bundle - would throw a TypeError out of this effect and unmount the whole
  // dashboard. That is a white screen, not a missing menu update. The member is declared
  // optional so the compiler refuses the unguarded spelling.
  useEffect(() => {
    void window.missionDesktop?.setCardJumpKeys?.(cardShortcutsOn);
  }, [cardShortcutsOn]);

  // A tab request is an instruction for the detail currently on screen, not a saved tab
  // preference. Leaving that detail consumes it so returning to the session later starts
  // on Conversation as usual.
  useEffect(() => {
    setFileTabRequest((request) =>
      request && request.sessionId !== detailId ? null : request,
    );
    setScoutsTabRequest((request) =>
      request && request.sessionId !== detailId ? null : request,
    );
    setBuiltInWindowFor((id) => (id === detailId ? id : null));
  }, [detailId]);
  /**
   * The plugin conversation window to draw. A link or shortcut to something only the built-in
   * window has, such as Diff or Files, opens that session in the built-in one until it is closed.
   */
  const needsBuiltInWindow = detailId !== null && (builtInWindowFor === detailId || renamingId === detailId
    || [fileTabRequest, diffTabRequest, workflowsTabRequest, scoutsTabRequest, intentTabRequest]
      .some((request) => request?.sessionId === detailId));
  const pluginWindow = needsBuiltInWindow ? null : pluginScreensInUse.sessionView;
  useEffect(() => {
    setDiffTabRequest((request) =>
      request && request.sessionId !== detailId ? null : request,
    );
  }, [detailId]);
  useEffect(() => {
    setWorkflowsTabRequest((request) =>
      request && request.sessionId !== detailId ? null : request,
    );
  }, [detailId]);
  // The Intent tab's request is consumed the same way, and also when its preview turns off, so
  // turning it back on does not replay a request made before.
  useEffect(() => {
    setIntentTabRequest((request) =>
      request && (!editableIntent || request.sessionId !== detailId) ? null : request,
    );
  }, [detailId, editableIntent]);

  const modalSession = reviewSessionId ? sessions.find((s) => s.id === reviewSessionId) : null;
  const modalReviews = modalSession
    ? selectSessionModalReviews(pendingReviews, modalSession.id, attentionDismissals.dismissed, reviewRequest?.questionId)
    : [];
  // A menu the session is parked on is answered in the same modal as its reviews: a resident
  // card's menu row opens it, as its review rows do.
  const modalDialog = modalSession && !reviewRequest?.questionId ? activePaneDialog(modalSession) : null;
  const seeWorkPreviewTask = seeWorkTourPreviewTaskId
    ? tasks.find((task) => task.id === seeWorkTourPreviewTaskId) ?? null
    : null;
  const seeWorkPreviewSession = seeWorkRun?.sessionId
    ? sessions.find((session) => session.id === seeWorkRun.sessionId) ?? null
    : seeWorkTourPreviewTaskId
      ? sessions.find((session) => session.task?.id === seeWorkTourPreviewTaskId) ?? null
      : null;
  const seeWorkPreviewFailed = Boolean(
    seeWorkTourPreviewError ||
    taskLaunchStopped(seeWorkPreviewTask),
  );
  const seeWorkDemoTask = seeWorkTourTaskId
    ? tasks.find((task) => task.id === seeWorkTourTaskId) ?? null
    : null;
  const seeWorkDemoSession = seeWorkTourTaskId
    ? sessions.find((session) => session.task?.id === seeWorkTourTaskId) ?? null
    : null;
  const seeWorkDemoReviewPending = seeWorkDemoSession
    ? pendingReviews.some((review) => review.sessionId === seeWorkDemoSession.id)
    : false;
  const seeWorkTourDispatchPreview = seeWorkRun
    ? {
        id: seeWorkRun.id,
        briefReady: seeWorkTourBriefReady,
        repoRoot: seeWorkTourRepoRoot,
        model: providerModelDefault("codex", "balanced", llm.status?.codexModelIds),
        dispatch: dispatchSeeWorkTourDemo,
      }
    : null;

  /**
   * The task the editor is over, or null. Deliberately requires `backlog` status, not
   * just existence: the whole form is a rewrite of a shelved row, and the daemon refuses
   * to rewrite one that has been dispatched - so a task that starts while its editor is
   * open must take the editor with it rather than leave a form whose Save can only fail.
   * The card can leave under you for good reasons (dropped onto an idle agent from the
   * same board, launched from the Sitrep panel, deleted), which is the task-shaped case
   * of the session-disappeared reconciliation below.
   */
  const editingTaskId = dispatchRequest?.kind === "edit" ? dispatchRequest.taskId : null;
  const editingTask = useMemo(
    () => (editingTaskId ? tasks.find((t) => t.id === editingTaskId && t.status === "backlog") ?? null : null),
    [editingTaskId, tasks],
  );
  useEffect(() => {
    if (!editingTaskId || editingTask) return;
    // Only the request that named THIS row: an opener that ran since has already moved on.
    setDispatchRequest((current) =>
      current?.kind === "edit" && current.taskId === editingTaskId ? null : current);
  }, [editingTaskId, editingTask]);

  /**
   * What the dispatch form is open FOR, or why it is not open - resolved once, here, from the
   * one request and the one other thing that can claim the form (the See the work tour).
   * `resolveDispatchOpening` owns that rule and says why it is a rule rather than a tie-break;
   * a collision is refused rather than won, and the refusal is logged below.
   */
  const dispatchResolution = resolveDispatchOpening(dispatchRequest, {
    editTask: editingTask,
    tourDemo: seeWorkTourDispatchPreview,
  });
  const dispatchOpening = dispatchResolution.opening;
  const dispatchRefusal = dispatchResolution.problem;
  useEffect(() => {
    if (dispatchRefusal) console.error(`Dispatch did not open: it was given ${dispatchRefusal}.`);
  }, [dispatchRefusal]);
  /** The fresh-dispatch form is on screen - what both tours wait on. Never the backlog editor. */
  const dispatchOpen = dispatchOpening !== null && dispatchOpening.kind !== "edit";

  const seeWorkTourRuntime: SeeWorkTourRuntime = {
    previewSessionId: seeWorkPreviewSession?.id ?? null,
    previewPhase: seeWorkPreviewSession
      ? "ready"
      : seeWorkPreviewFailed
        ? "failed"
        : "launching",
    previewError: seeWorkTourPreviewError ?? seeWorkPreviewTask?.error ?? null,
    taskId: seeWorkTourTaskId,
    sessionId: seeWorkDemoSession?.id ?? null,
    phase: !seeWorkTourTaskId
      ? "not-started"
      : taskLaunchStopped(seeWorkDemoTask)
        ? "failed"
        : !seeWorkDemoSession
          ? "launching"
          : seeWorkDemoReviewPending
            ? "needs-you"
            : stateDisplay(seeWorkDemoSession).tone === "idle"
              ? "idle"
              : "working",
    dispatchOpen,
    dispatchBriefReady: seeWorkTourBriefReady,
    dispatchRepoReady: seeWorkTourRepoRoot !== null,
    dispatchModel: seeWorkTourDispatchPreview?.model ?? null,
    completeOpen: Boolean(
      seeWorkDemoSession && completeSessionId === seeWorkDemoSession.id
    ),
    reviewPending: seeWorkDemoReviewPending,
    reviewOpen: Boolean(
      seeWorkDemoSession && reviewSessionId === seeWorkDemoSession.id && modalReviews.length > 0
    ),
    error: seeWorkDemoTask?.error ?? null,
  };

  /** The built-in Persona and Session action the Library tour teaches on.
   *
   * Chosen from the live catalogs rather than pinned to a literal id: built-in asset ids are
   * durable app data, but the tour has no business hard-coding which shipped reviewer exists.
   * The lowest id among the active built-ins is deterministic across machines and reloads, and
   * an install with no built-in at all falls back to the tour's own "still loading" copy.
   */
  const libraryTourPersonaId = useMemo(() => (
    personas
      .filter((persona) => persona.builtin && persona.archivedAt === null)
      .map((persona) => persona.id)
      .sort()[0] ?? null
  ), [personas]);
  const libraryTourActionId = useMemo(() => (
    sessionActions
      .filter((action) => action.builtin && action.archivedAt === null)
      .map((action) => action.id)
      .sort()[0] ?? null
  ), [sessionActions]);
  const residentsTourRuntime: ResidentsTourRuntime = {
    profileId: selectResidentsTourProfile(residentProfiles),
    drawerShown: residentDrawerShown,
  };
  const libraryTourRuntime: LibraryTourRuntime = {
    personaId: libraryTourPersonaId,
    actionId: libraryTourActionId,
    workflowReady: workflowSummaries.some(
      (workflow) => workflow.id === NO_MISTAKES_REVIEW_WORKFLOW_ID,
    ),
    run: libraryTourRun,
    // Read every render against the LIVE collection, so a session evicted between the run
    // stop and the ladder stop moves the tour to its own fallback through the ordinary event
    // path rather than through a state reading of the session it lost.
    runSessionLive: Boolean(
      libraryTourRun?.sessionId
      && sessions.some((session) => session.id === libraryTourRun.sessionId),
    ),
  };

  // The session the binding stops stand on: the one pinned from the fleet at start, or the
  // tour's own temporary conversation once its task has a live session.
  const workflowsPreviewSession = workflowsRun && workflowsRun.sessionId === null
    && workflowsTourPreviewTaskId
      ? sessions.find((session) => session.task?.id === workflowsTourPreviewTaskId) ?? null
      : null;
  const workflowsPreviewTask = workflowsTourPreviewTaskId
    ? tasks.find((task) => task.id === workflowsTourPreviewTaskId) ?? null
    : null;
  const workflowsTourSessionId = workflowsRun?.sessionId ?? workflowsPreviewSession?.id ?? null;
  const workflowsTourRuntime: WorkflowsTourRuntime = {
    run: workflowsTourRun,
    seedError: workflowsTourSeedError,
    sessionId: workflowsTourSessionId,
    // Read every render against the LIVE collection, so a session evicted between the chip
    // stop and the dialog stop moves the tour to its own fallback through the ordinary
    // event path rather than through a state reading of the session it lost.
    sessionLive: Boolean(
      workflowsTourSessionId
      && sessions.some((session) => session.id === workflowsTourSessionId),
    ),
    sessionError: workflowsTourPreviewError
      ?? (taskLaunchStopped(workflowsPreviewTask)
        ? workflowsPreviewTask?.error ?? "the tour conversation stopped before it joined the fleet"
        : null),
    dispatchOpen,
    bindingDialogOpen: workflowBindingTarget !== null,
  };

  /**
   * Every tour's binding, keyed by `TourId`.
   *
   * The record type is the contract: a tour cannot be registered without saying how it is
   * driven and how it is cleaned up. `mount` closes over this render's runtime, so the
   * controller receives a fresh reading without generic App code touching it.
   */
  const tourBindings: Record<GuidedTourId, TourBinding> = {
    "see-work": {
      activeTaskId: seeWorkTourTaskId,
      activeRunId: null,
      cleanup: cleanupSeeWorkRun,
      mount: ({ isTop, onFinish }) => seeWorkNavigation && (
        <GuidedTourController
          definition={SEE_WORK_TOUR}
          registry={tourTargets}
          navigation={seeWorkNavigation}
          runtime={seeWorkTourRuntime}
          isTop={isTop}
          onFinish={onFinish}
        />
      ),
    },
    "library": {
      // This tour creates nothing, so it owns no task; the one resource it singles out is a
      // run that already existed, and forgetting it is the whole of its cleanup.
      activeTaskId: null,
      activeRunId: libraryTourRun?.id ?? null,
      cleanup: cleanupLibraryRun,
      mount: ({ isTop, onFinish }) => (
        <GuidedTourController
          definition={LIBRARY_TOUR}
          registry={tourTargets}
          navigation={libraryNavigation}
          runtime={libraryTourRuntime}
          isTop={isTop}
          onFinish={onFinish}
        />
      ),
    },
    "workflows": {
      // This tour creates nothing: the session and run it singles out already existed, and
      // forgetting them - plus closing the read-only dialog - is the whole of its cleanup.
      activeTaskId: null,
      activeRunId: workflowsTourRun?.id ?? null,
      cleanup: cleanupWorkflowsRun,
      mount: ({ isTop, onFinish }) => (
        <GuidedTourController
          definition={WORKFLOWS_TOUR}
          registry={tourTargets}
          navigation={workflowsNavigation}
          runtime={workflowsTourRuntime}
          isTop={isTop}
          onFinish={onFinish}
        />
      ),
    },
    "setup": {
      activeTaskId: null,
      activeRunId: null,
      cleanup: cleanupSetupRun,
      mount: ({ isTop, onFinish }) => (
        <GuidedTourController
          definition={SETUP_TOUR}
          registry={tourTargets}
          navigation={setupNavigation}
          runtime={null}
          isTop={isTop}
          onFinish={onFinish}
        />
      ),
    },
    "residents": {
      activeTaskId: null,
      activeRunId: null,
      cleanup: cleanupResidentsRun,
      mount: ({ isTop, onFinish }) => (
        <GuidedTourController
          definition={RESIDENTS_TOUR}
          registry={tourTargets}
          navigation={residentsNavigation}
          runtime={residentsTourRuntime}
          isTop={isTop}
          onFinish={onFinish}
        />
      ),
    },
  };
  tourBindingsRef.current = tourBindings;
  const activeTourBinding = activeTour ? tourBindings[activeTour.tourId] : null;

  const visibleSelectedId = selected?.id ?? null;
  const resetSession = resetSessionId ? sessions.find((s) => s.id === resetSessionId) ?? null : null;
  const completeSession = completeSessionId
    ? sessions.find((s) => s.id === completeSessionId) ?? null
    : null;
  // A built-in resident's profile is app data, so its Complete dialog offers no retro that would
  // propose edits nothing may write. An ended run is no longer listed; the route still knows.
  const completeResidentRun = completeSession?.task?.kind === "resident"
    ? residentRuns.find((run) => run.taskId === completeSession.task?.id) ?? null
    : null;
  const completeResident = completeResidentRun
    ? { builtin: isBuiltinResidentProfileId(completeResidentRun.profileId) }
    : undefined;
  const killSession = killSessionId ? sessions.find((s) => s.id === killSessionId) ?? null : null;
  const requeueSession = requeueSessionId
    ? sessions.find((s) => s.id === requeueSessionId) ?? requeueSentFor
    : null;
  const filesSession = filesSessionId ? sessions.find((s) => s.id === filesSessionId) ?? null : null;
  const filePickerSession = filePickerSessionId
    ? sessions.find((s) => s.id === filePickerSessionId) ?? null
    : null;

  /**
   * Focus a session on the fleet, from wherever the operator was.
   *
   * The inbox's deep links are the callers: an item's home is a card, and a click that only
   * selected it would leave the operator on the Workflows page wondering what happened.
   *
   */
  function focusSession(sessionId: string): void {
    setFilter("");
    openSessionOnFleet(sessionId);
  }

  // Probe off-page work stream metadata for sessions and backlog/hibernated tasks whose
  // stream sits beyond the bounded reconnect snapshot so All-streams card markers render.
  const {
    byId: workStreamsById,
    probedDetails: workStreamProbedDetails,
    ensureStreamDetail: ensureWorkStreamDetail,
  } = workStreamsCatalogue;
  useEffect(() => {
    if (!workStreamsOn || !hasSnapshot) return;
    const missing = missingWorkStreamMarkerIds(
      sessions,
      tasksById,
      [...visibleBacklog, ...visibleHibernated],
      workStreamsById,
      workStreamProbedDetails,
    );
    for (const id of missing) {
      void ensureWorkStreamDetail(id);
    }
  }, [
    workStreamsOn,
    hasSnapshot,
    sessions,
    tasksById,
    visibleBacklog,
    visibleHibernated,
    workStreamsById,
    workStreamProbedDetails,
    ensureWorkStreamDetail,
  ]);

  const activeWorkStreamContext: ActiveWorkStreamContext | undefined = workStreamsOn
    ? {
        filter: activeWorkStreamFilter,
        stream:
          workStreamResolution.kind === "stream" ? workStreamResolution.stream : null,
        touchedRepos:
          workStreamResolution.kind === "stream" ? workStreamResolution.touchedRepos : null,
        totalFleetSessions: sessions.length,
        visibleResidentCount: visible.filter((s) => residentBySession.has(s.id)).length,
        streamsById: workStreamsCatalogue.byId,
        openStreams: workStreamsCatalogue.openStreams,
        totals: workStreamsCatalogue.totals,
        hasMoreOpen: workStreamsCatalogue.hasMoreOpen,
        loadingMoreOpen: workStreamsCatalogue.loadingMoreOpen,
        openLoadError: workStreamsCatalogue.openLoadError,
        onLoadMoreOpen: () => void workStreamsCatalogue.loadMoreOpen(),
        onClearFilter: () => selectFleetWorkStreamFilter("all"),
        onManage: () => navigate({ page: "work-streams" }),
        onDispatchIntoStream: () => openDispatch(),
        onOpenMovePicker: openMoveWorkStreamPicker,
      }
    : undefined;

  const dispatchWorkStreams: DispatchWorkStreamsProps | undefined = workStreamsOn
    ? {
        activeFilterStreamId:
          workStreamResolution.kind === "stream" ? workStreamResolution.stream.id : null,
        unresolvedFilter:
          workStreamResolution.kind === "pending"
            ? {
                streamId: workStreamResolution.streamId,
                error: workStreamResolution.error ?? null,
                onRetry: () =>
                  void ensureStreamDetail(workStreamResolution.streamId, { force: true }),
              }
            : null,
        openStreams: workStreamsCatalogue.openStreams,
        archivedStreams: workStreamsCatalogue.archivedStreams,
        streamsById: workStreamsCatalogue.byId,
        totals: workStreamsCatalogue.totals,
        hasMoreOpen: workStreamsCatalogue.hasMoreOpen,
        hasMoreArchived: workStreamsCatalogue.hasMoreArchived,
        loadingMoreOpen: workStreamsCatalogue.loadingMoreOpen,
        openLoadError: workStreamsCatalogue.openLoadError,
        onLoadMoreOpen: () => void workStreamsCatalogue.loadMoreOpen(),
        loadAllOpen: workStreamsCatalogue.loadAllOpen,
        loadAllArchived: workStreamsCatalogue.loadAllArchived,
        ensureStreamDetail: workStreamsCatalogue.ensureStreamDetail,
      }
    : undefined;

  // Everything a layout needs, and nothing it could decide for itself. App stays the
  // one owner of session state; a view only arranges what it's handed.
  // Whether the CURRENT layout has anything to draw. Both layouts render provisioning tasks;
  // the board additionally renders backlog, hibernated and restoring-session rows.
  const episodeHistory = useManagedEpisodeHistory(layout === "board" && route.page === "fleet", JSON.stringify(sessions.map(s => s.id)));
  const hasHistory = layout === "board" && (episodeHistory.episodesNeedingAttention.length > 0 || !!episodeHistory.readError);
  const layoutHasContent =
    hasHistory ||
    // A plugin's board draws its own empty screen.
    pluginBoard !== null ||
    visible.length > 0 ||
    // An open resident's detail is drawn by the layout even though no fleet list holds it, and
    // a fleet whose only sessions are residents in the drawer still draws its (empty) layout
    // rather than a "nothing matches" that no filter caused.
    detailSession !== null ||
    (placement.excluded.size > 0 && !filter.trim()) ||
    visibleDispatchingTasks.length > 0 ||
    visibleFailedLaunchTiles > 0 ||
    (workStreamsOn && activeWorkStreamFilter !== "all" && !fleetQuery) ||
    (layout === "board" &&
      (visibleBacklog.length > 0 || visibleHibernated.length > 0 || visibleRestoringSessions.length > 0));
  const filterableSessionCount =
    sessions.length - placement.excluded.size + (layout === "board" ? restoringSessions.length : 0);
  const drawerHasMatches = residentDrawerShown && visibleResidentEntries.length > 0;
  const filterableSessionNoun =
    layout === "board"
      ? `session ${filterableSessionCount === 1 ? "row" : "rows"}`
      : filterableSessionCount === 1
        ? "session"
        : "sessions";

  /**
   * The Line's drawer stages for a Console whose Line is switched off, or undefined.
   *
   * Exactly while the strip is not drawn, so the fleet never has two doors to one drawer: the
   * See work tour borrows the strip while the Line is off, and for that stretch the strip is
   * the door. The same handler and the same button registry as the strip, which is what makes
   * `closeLineDrawer` hand the keyboard back to whichever one opened the drawer.
   */
  const lineDock: LineDockProps | undefined = layout === "console" && lineHidden && !seeWorkRun
    ? { summary: lineSummary, openStage: lineDrawer, stageRef: registerLineStage, onStage: onLineStage }
    : undefined;

  const viewProps: SessionViewProps = {
    sessions: visible,
    managedHistory: hasHistory && <ManagedEpisodeHistory tasks={tasks} {...episodeHistory} />,
    idleRailSections: idleSections && {
      sections: idleSections,
      onToggle: (key, expanded) => setIdleSectionState((previous) => ({
        ...previous,
        overrides: new Map(previous.overrides).set(key, expanded),
      })),
    },
    restoringSessions: visibleRestoringSessions,
    tasks,
    backlog: visibleBacklog,
    hibernated: visibleHibernated,
    backlogPlan: foreman.backlogPlan,
    backlogTrust,
    onManageForemanTrust: openForemanTrust,
    stackShipping: settingsStatus?.shipping,
    workflowSummaries,
    selectedId,
    consoleZone,
    onConsoleZoneChange: setConsoleZone,
    queueTabSession,
    onQueueTabOpened: clearQueueTab,
    onSelect:
      layout === "board"
        ? (id, tab) => {
            setQueueTabSession(tab === "queue" ? id : null);
            if (tab === "queue") setBuiltInWindowFor(id);
            setSelectedId(id);
            setBoardOpen(true);
          }
        : setSelectedId,
    // Selection alone, with no drill-in. The board is the
    // one caller today (a tile's workflow panel), and it wants exactly what an arrow key does.
    onCursorTo: setSelectedId,
    onDeselect: layout === "board" ? () => setBoardOpen(false) : () => setSelectedId(null),
    detailId,
    detailSession,
    residentVisitors: placement.visitors,
    onOpenResident: openResidentDetail,
    onOpenReviews: openSessionAsks,
    askShares: titleBarFigures?.bySession ?? null,
    onOpenFiles: setFilesSessionId,
    onOpenFile: openSessionFile,
    onOpenFilePath: openSessionPath,
    onCommentInFiles: commentOnSessionPath,
    fileTabRequest,
    diffTabRequest,
    conversationTabRequest,
    workflowsTabRequest,
    scoutsTabRequest,
    intentTabRequest,
    archivesRevision,
    onOpenScout: (archiveKey, sessionId, producerId) => { navigate({ page: "scouts", archiveKey, filters: { session: sessionId, producer: producerId, kind: "scout" } }); },
    files,
    fileCommentThreads,
    fileCommentReviews,
    fileCommentsLoaded: hasSnapshot,
    fileLineRequest,
    fileCommentRequest,
    onReset: setResetSessionId,
    onComplete: setCompleteSessionId,
    onKill: setKillSessionId,
    onRequeue: setRequeueSessionId,
    onKilled,
    resetNonces,
    registerEl,
    registerWorkflowDisclosure,
    registerActions,
    registerLaunchers,
    registerFind,
    registerDetailScroll,
    isOverlayOpen,
    registerReaderTab,
    renamingId,
    onRenameStart: setRenamingId,
    onRenameClose: () => setRenamingId(null),
    foremanMode,
    foremanEnabled,
    foremanAllowlist,
    inputReviewBySession,
    pendingReviewIds,
    // The whole list, unnarrowed - the conversation replays RESOLVED reviews, which every
    // other consumer here filters out. See `SessionViewProps.reviews`.
    reviews,
    // Agent reports' conversation entries.
    reports,
    reportControls: reportEntryControls,
    onEditTask: openTaskEditor,
    workflowRunsBySession,
    onOpenWorkflowRun: openWorkflowRun,
    workflowBindingBySession,
    onBindWorkflow: (sessionId) => setWorkflowBindingTarget({ sessionId }),
    onOpenSchedule,
    scheduleNameById,
    onOpenEnsemble: openEnsembleRun,
    ensembleSummaryByRun,
    onOpenPipelineRun: openPipelineRun,
    onOpenPipelineCommission: openPipelineCommission,
    pipelineRunByKey,
    pipelineCommissionById,
    cardShortcutBySession: cardShortcuts,
    cardCallSignElementBySession: cardCallSignElements,
    residentBySession,
    residentLoopFeedbackFor: (runId) => ({
      value: residentLoopFeedback.get(runId),
      onChange: (feedback) => updateResidentLoopFeedback(runId, feedback),
    }),
    awaitingIds,
    stalledById,
    workflowInboxLinks,
    onOpenInboxItem: focusEntryKey => setInbox({ focusSessionId: null, focusEntryKey }),
    onDismissStall: dismissStall,
    residentReplacementBySession,
    onFocusSession: focusSession,
    onOpenResidentProfile: (profileId) => navigate({ page: "residents", profileId }),
    workStreams: activeWorkStreamContext,
  };

  // Drop selection / collapse / close the diff if the session disappears
  // (exited + reaped, etc.).
  //
  // The rename editor lives inside a session detail, so it reconciles against `visible`
  // rather than every known session. A session that leaves the filter (its status label
  // is part of the haystack, so an agent
  // going idle is enough) unmounts its editor without an unmount-time onBlur, and
  // nothing else would ever clear `renamingId`; the stand-down guard below would
  // then swallow every session shortcut for good. The overlay ids stay on `sessions`
  // because their modals are bound to a session, not to a mounted card.
  useEffect(() => {
    for (const bound of sessionBoundOverlays) {
      if (bound.sessionId && !sessions.some((s) => s.id === bound.sessionId)) bound.close();
    }
    for (const id of Object.keys(files.sessions)) {
      if (!sessions.some((session) => session.id === id)) dropFiles(id);
    }
    if (renamingId && renamingId !== detailSession?.id && !visible.some((s) => s.id === renamingId)) {
      setRenamingId(null);
    }
  }, [sessions, visible, detailSession, sessionBoundOverlays, renamingId, files.sessions, dropFiles]);

  useEffect(() => {
    if (latestSessionTransfer?.state === "adopted" && selectedId === latestSessionTransfer.sourceSessionId
      && latestSessionTransfer.successorSessionId && sessions.some((s) => s.id === latestSessionTransfer.successorSessionId)) {
      setSelectedId(latestSessionTransfer.successorSessionId);
      return;
    }
    if (!selectedId || sessions.some((s) => s.id === selectedId)
      || sessionTransfers.transfers.some((transfer) => transfer.sourceSessionId === selectedId)
      || (latestSessionTransfer?.sourceSessionId === selectedId && latestSessionTransfer.successorSessionId)) return;
    // Resolved transfers deliberately leave the bounded snapshot. Resolve the selected
    // source from durable history before clearing a drill-in after a missed adoption.
    let current = true;
    void api.latestSessionTransferForSource(selectedId).then((transfer) => {
      if (!current) return;
      if (transfer && sessionTransferUnresolved(transfer.state)) return;
      if (transfer?.state === "adopted" && transfer.successorSessionId
        && sessions.some((s) => s.id === transfer.successorSessionId)) {
        setSelectedId(transfer.successorSessionId);
      } else {
        setSelectedId(null);
        setBoardOpen(false);
      }
    }).catch(() => { /* Keep selection when its outcome cannot be read; the next snapshot retries. */ });
    return () => { current = false; };
  }, [latestSessionTransfer, selectedId, sessions, sessionTransfers]);

  // Keep the keyboard-selected session in view as selection moves.
  useEffect(() => {
    if (!selectedId) return;
    sessionEls.current.get(selectedId)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selectedId]);

  // The Console's keyboard lands on the rail whenever the selection or the layout
  // changes or the selected session leaves the filtered view: opening a different
  // session, filtering it away, or leaving Console and coming back all start from the
  // rail selector rather than dropping the operator mid-scroll into a reader they never
  // Tabbed into.
  useEffect(() => {
    setConsoleZone("rail");
  }, [visibleSelectedId, layout]);

  // Move DOM focus with the board's arrow cursor, onto the tile's own stretched open
  // button - the keyboard half SessionTile already draws for exactly this.
  //
  // Without it the last thing CLICKED keeps focus indefinitely (arrow selection moves no
  // focus of its own, and closing an overlay restores none), and Enter - which this app
  // deliberately leaves to a focused control rather than stealing - would fire that stale
  // button instead of opening the selected tile. Focusing the cursor makes the two the
  // same thing: native activation is the open. Scrolling is the effect above's job, hence
  // `preventScroll`.
  useEffect(() => {
    const id = pendingTileFocus.current;
    pendingTileFocus.current = null;
    if (!id || id !== selectedId) return;
    sessionEls.current
      .get(id)
      ?.querySelector<HTMLElement>("button.tile-open")
      ?.focus({ preventScroll: true });
  }, [selectedId]);

  // Fit the topbar to one row, and publish the height it settles at as `--topbar-h` for
  // the full-height Console and Board shells. See `topbarLadder.ts` for why the rungs are
  // measured rather than keyed on a width.
  //
  // After EVERY render, not once on mount: the bar's width requirement is a function of its
  // content, and its content is the fleet. A session arriving adds a pulse segment, which is
  // ~150px on a bar that may have had 40px to spare. `fitTopbar` guards its own cost.
  useLayoutEffect(() => {
    if (topbarRef.current) fitTopbar(topbarRef.current);
  });

  // And for the changes a render cannot report - the window resizing, or anything that resizes
  // the bar's content at a fixed width, like a browser minimum font size. Both live in
  // `observeTopbar`, with the reasoning, because telling those apart from the fit's own
  // settling is the subtle part and it belongs beside the fit.
  useEffect(() => (topbarRef.current ? observeTopbar(topbarRef.current) : undefined), [standalone]);

  // The palette does NOT close when the page changes - that is the whole difference between
  // it and the settings-only search it replaced. It navigates for a living, and a row that
  // flipped a setting or landed on a run would otherwise close the surface that performed it.
  // Every path that acts on a row closes it explicitly (`Palette.activate`), so the only
  // thing left to clear here is the settings anchor: once we have left settings, a stale
  // pointer at a control would flash the wrong thing on the next visit.
  useEffect(() => {
    if (route.page !== "settings") setSettingsJump(null);
  }, [route.page]);

  // Global keyboard driving. Every action's key comes from the editable bindings
  // (see useKeybindings): a keydown is normalized to a canonical chord and matched
  // against them. Esc and the arrow keys stay fixed as structural navigation.
  // Typing fields and the overlays keep their own keys.
  //
  // Read through effect events rather than listed below: `boardColumns` is rebuilt on every
  // session event and `focusSession` on every render, so listing either would re-install the
  // listener for each, and the key handler only needs their values at the moment a key lands.
  const runShortcut = useRef<(e: ShortcutKey, typing: boolean) => void>(() => {});
  const currentBoardColumns = useEffectEvent((): string[][] => boardColumns);
  const focusSessionFromKey = useEffectEvent((sessionId: string): void => focusSession(sessionId));
  useEffect(() => {
    function onKey(e: ShortcutKey, typing = isTypingTarget(e.target)): void {
      // Null for a key a plugin's page passed on.
      const target = e.target as HTMLElement | null;
      const chord = chordFromEvent(e);
      if (!chord) return; // a lone modifier press
      // An embedded session surface can own navigation without being a screen-owning
      // overlay. The inline diff uses this for its file list.
      if (e.defaultPrevented) return;

      // The interrupt chord yields to a live text selection, and this is the ONE gate that
      // makes it do so - ahead of every dispatch path below rather than inside any of them.
      //
      // ⌃C is Copy on Windows and Linux, which the Electron shell inherits, so the plan's
      // second decision is that a selection wins. Placing that check inside the typing
      // bypass further down would look sufficient and would not be: `typing` is true only
      // for focus inside an editable field, so selecting a transcript line, a diff hunk or
      // captured terminal output leaves it FALSE and falls straight through to the
      // `BAR_ACTIONS` dispatch, which calls `preventDefault()` unconditionally - as does the
      // board arm. Copying read-only text off a card is the most common copy in this app,
      // and it is exactly the case a bypass-local check would have broken while appearing to
      // handle the obvious one.
      //
      // Returning WITHOUT `preventDefault` is the whole point: the browser then performs the
      // copy it was always going to.
      const field = target as Partial<HTMLTextAreaElement> | null;
      if (
        chordYieldsToSelection({
          chord,
          interruptChord: bindings.interrupt,
          documentSelection: window.getSelection()?.toString() ?? "",
          fieldSelection:
            typeof field?.selectionStart === "number" || typeof field?.selectionEnd === "number"
              ? { start: field.selectionStart ?? null, end: field.selectionEnd ?? null }
              : null,
        })
      ) {
        return;
      }

      // Preserve the native activation of a focused link or button - including the
      // selected tile's own open button, which the arrow keys put the cursor on.
      if (chord === "Enter" && target?.closest("button, a[href]")) return;

      // The palette (⌘K by default) opens from ANY page and stays where it is - it indexes
      // both homes, so it no longer navigates anywhere to open, which is why this block sits
      // above the non-fleet return below and no longer touches the route. It is a plain
      // bubble-phase handler, so the Keyboard panel's capture-phase chord recorder still
      // swallows ⌘K while recording - "recording wins", the same contract the palette keeps.
      //
      // `onlyOpen` is the sitrep chord's pattern: fire when nothing is open, OR when the only
      // thing open is this palette (so ⌘K toggles it shut), but STAND DOWN for anyone else's
      // overlay - a dispatch dialog or Files must not end up mounted behind a palette. The
      // text-field bypass is gated on a ⌘/⌃ modifier: ⌘K is unambiguous mid-sentence, but a
      // bare-key rebinding must stay behind the typing guard, or that character would open
      // the palette from inside any input.
      if (
        route.page !== "voice-card" && chord === bindings.settingsSearch &&
        (!typing || chordHasCommandModifier(bindings.settingsSearch)) &&
        overlaysRef.current.openEntries.every((entry) => entry.id === OVERLAY_IDS.palette || entry.id === OVERLAY_IDS.whatsNew)
      ) {
        e.preventDefault();
        setPaletteOpen((open) => {
          if (!open) {
            paletteInvokerRef.current = captureFocusBookmark(document.activeElement);
            // Throttled per feature, so a repeated updater call still counts one use.
            reportCopilotFeatureUse("palette-opened");
          }
          return !open;
        });
        return;
      }

      // The customizable Shift+F10 action and the keyboard's dedicated Menu key open the
      // same global host, from every page and from inside text fields. A rebound editing,
      // navigation or printable key still respects the typing guard; function keys have no
      // native text-field behavior and may keep the default's access from the composer.
      if (
        (e.key === "ContextMenu" || chord === bindings.contextMenu)
        && (
          !typing
          || e.key === "ContextMenu"
          || chordUsesFunctionKey(bindings.contextMenu)
        )
      ) {
        const focusTarget = target ?? (document.activeElement instanceof Element
          ? document.activeElement
          : null);
        if (contextMenuRef.current?.openFromKeyboard(focusTarget)) e.preventDefault();
        return;
      }

      const readerSession = route.page === "fleet"
        ? layout === "console" ? selected : layout === "board" && boardOpen ? selected : null
        : null;

      // Conversation page keys are detail-local, fixed gestures like Files Preview's u/d.
      // They work from the rail as well as from inside the reader, and get first refusal on
      // bare d before the contextual Delete action. A different detail tab returns false,
      // preserving Delete there. Text fields and overlays keep ownership of their keys.
      if (
        readerSession
        && !typing
        && !renamingId
        && !overlaysRef.current.anyOpen
        && (chord === "u" || chord === "d")
      ) {
        const detailScroll = detailScrollers.current.get(readerSession.id);
        const fromReader = Boolean(target?.closest(".cdetail"));
        if (detailScroll?.(chord === "u" ? -1 : 1, fromReader, "page")) {
          e.preventDefault();
          return;
        }
      }

      // Delete is page-contextual rather than fleet-only. Every participating button
      // registers itself in the DOM; resolution prefers the focused row/current surface and
      // fails closed when several destructive controls are otherwise equally plausible.
      // A bare binding never fires while typing, including confirmation phrase fields.
      if (
        !typing
        && deleteShortcutMatchesChord({
          chord,
          deleteBinding: bindings.delete,
          diffBinding: bindings.diff,
        })
        // A key passed on by a plugin has no target, and must never press one of these buttons.
        && target && activateDeleteShortcut(target)
      ) {
        e.preventDefault();
        return;
      }

      // Fleet, Library and Runs are direct destinations rather than toggles. Their chords
      // fire off every page and sit above the fleet-only guard for that reason. The shared
      // pure helper keeps their typing/rename/overlay stand-downs testable without a DOM.
      const pageTarget = PAGE_SEGMENTS.find(({ action }) => chord === bindings[action])?.id ?? null;
      const shortcutTarget = pageShortcutRoute({
        target: pageTarget,
        typing,
        renaming: Boolean(renamingId),
        overlayOpen: overlaysRef.current.anyOpen,
      });
      if (shortcutTarget) {
        e.preventDefault();
        navigate(shortcutTarget);
        return;
      }
      // Residents is a route rather than a title-bar segment, with the same stand-downs.
      if (
        chord === bindings.residents && !typing && !renamingId && !overlaysRef.current.anyOpen
      ) {
        e.preventDefault();
        navigate({ page: "residents" });
        return;
      }
      // The dock lives in the top bar on every page, so its chord works from every page too.
      // In Drawer placement it toggles the drawer, which is a column rather than an overlay.
      if (chord === bindings.residentsDock && !typing && !renamingId && !overlaysRef.current.anyOpen) {
        e.preventDefault();
        residentActionsRef.current.toggleSurface();
        return;
      }
      // `i` toggles the Inbox (the `inbox-title-bar` flag), from every page, as the title-bar
      // mark it stands for does. It stands down while typing, while renaming, and under any other
      // overlay; `onlyOpen` is the Sitrep chord's pattern, which lets it close its own. In a
      // conversation it opens on that session's first pending item (a session-targeted open);
      // with none open it opens untargeted, as the mark does. `e` is unchanged.
      if (
        inboxTitleBar && chord === bindings.inbox && route.page !== "voice-card" && !typing && !renamingId &&
        overlaysRef.current.onlyOpen(OVERLAY_IDS.attention)
      ) {
        e.preventDefault();
        if (overlaysRef.current.anyOpen) {
          setInbox(null);
          return;
        }
        openConversationInbox();
        reportCopilotFeatureUse("inbox-opened-by-key");
        return;
      }
      // Shift+C opens Copilot's console from every page (and closes it), standing down while
      // typing, renaming or under an overlay. Opening puts the caret in Copilot's composer.
      if (
        copilotOn && chord === bindings.copilotConsole && route.page !== "voice-card"
        && !typing && !renamingId && !overlaysRef.current.anyOpen
      ) {
        e.preventDefault();
        if (uiConfig().copilot.open) dispatchCopilotLayout({ type: "close" });
        else openCopilotConsole();
        return;
      }
      // ⌥1 … ⌥9 open live resident N's detail, from any page and in both placements, in the
      // order the drawer and the dock list them. Matched on the physical key (macOS turns
      // Option+digit into a symbol) and ignored while typing.
      const residentIndex = residentShortcutIndex(e);
      if (residentIndex !== null) {
        if (typing || renamingId || overlaysRef.current.anyOpen) return;
        const residentSession = residentKeysRef.current.entries[residentIndex]?.session;
        if (!residentSession) return;
        e.preventDefault();
        residentActionsRef.current.openDetail(residentSession.id);
        return;
      }

      // Every page that is not the fleet owns its own keys - the Workflows editor, the
      // Settings rail and its Escape. Fleet shortcuts must not dispatch, select, or drive a
      // session merely because its state remains mounted in App.
      if (route.page !== "fleet") return;

      // ⌘1 … ⌘9, ⌘0, ⌘-, ⌘= open a session's console. The keycap the Board card prints in
      // its top corner, and the one the Console rail prints beside the state word, are the
      // same derivation this reads (`lib/card-shortcuts.ts`), so the key a row shows is the
      // key that opens it on either layout.
      //
      // ABOVE the overlay stand-down below and gated on its own `anyOpen` check, because it
      // is also above the typing guard: every chord here carries ⌘, which is the rule this
      // handler already applies to the palette and to interrupt - ⌘4 is unambiguous
      // mid-sentence, and a jump you have to click out of the composer for is a jump you
      // would have made with the mouse. It still stands down for an open overlay: a dispatch
      // dialog or Files owns the screen, and re-pointing the board behind one is not what
      // the keystroke means there.
      //
      // Claims the key only when a card actually holds the slot, which is what leaves ⌘-/⌘=
      // to the browser on a fleet of three cards instead of swallowing zoom for nothing. The
      // map is empty whenever the operator has the item switched off, so that case is the
      // same "not ours" answer rather than a second guard.
      //
      // Through the REF, never the closed-over map: the ref is written in a layout effect, so
      // it is already the numbering the cards are drawing by the time any keystroke can be
      // delivered. See where it is declared.
      const jumpToId = cardShortcutTarget(chord, cardShortcutsRef.current);
      if (jumpToId && !overlaysRef.current.anyOpen && !renamingId) {
        e.preventDefault();
        setSelectedId(jumpToId);
        // The same two steps Enter on a tile performs, in the same order - the drill-in opens
        // whatever the cursor is on, so this must not be reversed. Already drilled in, this
        // re-points the open detail at the new card, which is what a click on a rail row does.
        //
        // Harmless on the Console, where the selection IS the open detail: the flag only
        // decides whether the Board shows a column or a drill-in, so setting it here is what
        // makes one arm serve both layouts instead of branching on the layout.
        setBoardOpen(true);
        return;
      }

      // Sitrep toggles whether it's open or closed, so it stands down for every overlay
      // EXCEPT its own - `onlyOpen` is what draws that distinction without naming the
      // others. Asking the registry rather than listing overlays here is the point: a new
      // overlay is counted the moment it renders, with no edit to this guard.
      if (
        !typing &&
        !renamingId &&
        overlaysRef.current.onlyOpen(OVERLAY_IDS.sitrep) &&
        chord === bindings.roundup
      ) {
        e.preventDefault();
        setReportOpen((v) => !v);
        return;
      }

      // Stand down while any overlay owns the screen (or a session title is being
      // edited), so layout shortcuts don't drive a background session behind it.
      if (overlaysRef.current.anyOpen || renamingId) return;

      // Fold or unfold the Line. Chrome above every layout, so it sits here with the other
      // page-level toggles rather than among the session actions below - it drives no
      // session and needs no selection.
      //
      // `!typing` and no modifier exemption: this is a bare letter, and the one thing it
      // must never do is eat an `L` out of a half-written reply. Unlike interrupt below
      // there is no argument for reaching it from inside the composer - the strip is still
      // fully readable while you type, and the caret is one click away.
      if (!typing && chord === bindings.lineDensity) {
        e.preventDefault();
        // `toggleLineDensity()` rather than `setLineDensity(next(lineDensity))`: this
        // listener is registered by an effect with an explicit dependency list, and reading
        // the density from render here made every press after the first a no-op. See that
        // function for the whole story.
        toggleLineDensity();
        return;
      }

      // Fold or unfold the session rail, a bare key for the reason the Line's is. Only while a
      // rail is actually beside a detail - the Console, or a Board drill-in. On the Board
      // overview there is no rail to fold, and flipping a preference nobody can see would
      // surprise whoever opens a card next.
      if (!typing && chord === bindings.sessionRail && (layout === "console" || boardDetailOpen)) {
        e.preventDefault();
        toggleSessionRail();
        return;
      }

      // Escape closes the Line's drawer, but only while the keyboard is INSIDE it or on the
      // strip (or, with the Line off, the Console's stage dock) that opened it.
      //
      // Scoped by focus rather than taken unconditionally, because Escape on this page is
      // already a ladder that peels one layer at a time - session detail, then reader, then
      // board drill-in, then selection - and the drawer is not above any of those. It is
      // beside them. A drawer left open while you work in the console reader must not eat
      // the Escape that hands the keyboard back to the rail; a drawer you are reading must
      // close on the first press, which is where the keyboard actually is (the drawer takes
      // focus as it opens, and a close returns it to the stage button - so both ends of that
      // journey are in scope). It sits below the overlay stand-down above, which is what
      // makes "the drawer closes only when it is the topmost surface" true.
      if (
        chord === "Escape" &&
        lineDrawerRef.current &&
        (target?.closest(".line-drawer") || target?.closest(".line") || target?.closest(".line-dock"))
      ) {
        e.preventDefault();
        closeLineDrawer();
        return;
      }

      // Reader navigation - identical in the console and the board drill-in, because both
      // mount the same ConsoleDetail. A session's detail is open (the console always shows
      // one beside the rail; the board shows one while drilled in), and Tab walks the
      // keyboard rightward through it: from the rail INTO the reader - landing on the
      // conversation pane the arrows scroll - then across the tab strip Conversation -> Work
      // queue -> Gate -> Diff -> Files, clamping at the last rather than tabbing away.
      // Shift+Tab walks left, and from the first tab hands the keyboard back to the rail.
      //
      // The gate is where DOM focus ACTUALLY is (`.cdetail` ancestry), never the
      // `consoleZone` React state, which lags and once desynced let a bare Tab fall through
      // to native browser tabbing (it walked to the next rail row). Reading focus is self-
      // correcting: outside the reader Tab always enters, inside it Shift+Tab always steps.
      // `consoleZone` is still set so the console's rail dimming follows, but it no longer
      // gates anything. `!typing` keeps native Tab in the topbar filter and the reply
      // composer; Shift+Tab outside the reader falls through to the `mode` binding below.
      // The Console's stage dock is a row of ordinary buttons, so Tab and Shift+Tab move along
      // it natively. Without this they would act as they do on a rail row: Tab dives into the
      // reader and Shift+Tab cycles the selected session's permission mode, so a keyboard could
      // never get from Intake to Backlog. The achievement ribbon also relies on native Tab order
      // between its buttons.
      // In the Idle preview, Tab enters a section's controls and rows natively.
      // Once a row has focus, Tab and Shift+Tab keep their session shortcuts.
      const inIdleSections = Boolean(target?.closest(".has-idle-sections"));
      if (chord === "Home" && inIdleSections && target?.closest(".rail-row")) {
        e.preventDefault();
        target.closest(".idle-rail-section")
          ?.querySelector<HTMLButtonElement>(".idle-rail-section-toggle")?.focus();
        return;
      }
      if ((chord === "Tab" || chord === "shift+Tab") && (
        target?.closest(".line-dock, .voice-card, .voice-card-surface, .unlock-ribbon, .wt-checkout-result") ||
        (inIdleSections && !target?.closest(".rail-row"))
      )) return;

      // Inside a plugin's page Tab and Shift+Tab move through the page, as the browser moves them.
      if ((chord === "Tab" || chord === "shift+Tab") && target === null) return;

      if (readerSession && !typing) {
        const inReader = Boolean(target?.closest(".cdetail"));
        // A session awaiting a background process draws its band's controls (Open, Clear,
        // Details) in the Conversation pane, which the tab strip walk below would skip: without
        // this a hold could only be ended with a pointer. Tab order inside the reader is
        // therefore body, then the band's controls, then the tab strip; Shift+Tab walks back to
        // the body. Only while a band is drawn, so every other reader tabs exactly as before.
        // The Intent tab's controls (Edit, Accept intent as is, Diff, Revert) are walked the same
        // way, so a keyboard reaches them before the strip moves on to the next tab.
        if ((chord === "Tab" || chord === "shift+Tab") && inReader) {
          const band = target?.closest(".awaiting-band, .intent-view") ?? null;
          const onBody = Boolean(target?.matches(".detail-body"));
          const scope = band ?? (onBody && chord === "Tab" ? target?.closest(".cdetail")?.querySelector(".awaiting-band, .intent-view") : null);
          // A collapsed Details keeps its Markdown in the DOM, hidden: a link or button in it cannot
          // take focus, and stepping onto one would leave the keyboard stuck on the summary. Only
          // controls a person can see are on the path, so a closed Details offers its summary alone.
          const controls = scope
            ? [...scope.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), summary, textarea:not([disabled])")].filter((el) => {
                const closed = el.closest("details:not([open])");
                return !closed || (el.tagName === "SUMMARY" && el.parentElement === closed);
              })
            : [];
          if (controls.length > 0) {
            const at = band ? controls.indexOf(target as HTMLElement) : -1;
            const next = controls[at + (chord === "Tab" ? 1 : -1)];
            e.preventDefault();
            if (next) next.focus({ preventScroll: true });
            else if (chord === "Tab") readerTabbers.current.get(readerSession.id)?.(1);
            else focusReaderBody();
            return;
          }
        }
        if (chord === "Tab") {
          e.preventDefault();
          if (!inReader) {
            setConsoleZone("detail");
            focusReaderBody();
          } else {
            readerTabbers.current.get(readerSession.id)?.(1);
          }
          return;
        }
        if (chord === "shift+Tab" && inReader) {
          e.preventDefault();
          // Step one tab left; running off the front ("edge", or no stepper) is the signal
          // to leave the reader and hand the keyboard back to the rail selection.
          if (readerTabbers.current.get(readerSession.id)?.(-1) !== "moved") {
            setConsoleZone("rail");
            focusReaderRail(readerSession.id);
          }
          return;
        }
      }

      // Interrupt is the second action allowed to fire from inside a text field, and the
      // only one that HAS to be. The whole reason the gesture exists is that the
      // replacement instruction gets typed immediately, so the cursor is usually already in
      // the composer when it is pressed - and the guard below would otherwise make this the
      // one chord that is dead exactly where it is most wanted.
      //
      // Gated on a ⌘/⌃ modifier the way the palette above is, so a rebinding to a bare key
      // falls back behind the guard rather than eating that character out of a half-written
      // message. The selection case is already settled at the top of this handler and must
      // not be re-implemented here.
      //
      // It runs against the selected session's own bar, which is the same handle the
      // `BAR_ACTIONS` dispatch below reaches; with no bar mounted there is no composer to
      // have been typing in, so the guard takes it.
      if (typing && chord === bindings.interrupt && chordHasCommandModifier(chord)) {
        const bar = selectedId ? actionHandles.current.get(selectedId) : undefined;
        if (bar) {
          e.preventDefault();
          bar.requestInterrupt();
          return;
        }
      }

      if (typing) return;

      // Global chords that don't need a selected session. Kept above the empty-fleet
      // guard so dispatch still opens when there are no sessions yet.
      if (chord === bindings.dispatch) {
        e.preventDefault();
        openDispatch();
        return;
      }
      if (chord === bindings.filter) {
        e.preventDefault();
        filterRef.current?.focus();
        return;
      }

      // The inbox can hold items even with no visible session rows.
      if (chord === bindings.review && (
        (layout === "board" && hasAnswers) || (readerSession && (hasAnswers || hasOtherInboxItems))
      )) {
        e.preventDefault();
        setInbox({ focusSessionId: readerSession?.id ?? null });
        return;
      }

      // A plugin's board shows no cursor of ours, so no key may move or act on one.
      if (pluginBoard && !boardDetailOpen) return;

      // The flat rail order, minus anything a folded repository frame is hiding. `visible` itself
      // is NOT filtered: the views still need every session to draw a frame's count and to know
      // what a fold is covering. Only what the keyboard walks is narrowed.
      const ids = visible.filter((s) => !foldedIds.has(s.id)).map((s) => s.id);
      // An open resident is on screen with no fleet row, so an empty fleet still has Escape.
      const residentOpen = residentKeysRef.current.openResident;
      // Any open resident, rail row or not: leaving its detail goes back to its drawer card.
      const detailResident = residentKeysRef.current.detailResidentId;
      // The drawer's Needs you group keeps the review chord live on a fleet with no rows.
      const drawerReview = chord === bindings.review && residentKeysRef.current.drawerAsking.length > 0;
      // The selected session's section can hide the last row while its reader stays open.
      const escapingDetail = chord === "Escape" && readerSession
        && (boardDetailOpen || target?.closest(".cdetail"));
      if (ids.length === 0 && !residentOpen && !drawerReview && !escapingDetail) return;
      const handle = (): ActionBarHandle | undefined =>
        selectedId ? actionHandles.current.get(selectedId) : undefined;

      // Fixed structural navigation (not rebindable).
      switch (e.key) {
        case "Escape":
          // Files Preview has one closer keyboard layer inside the detail. Escape leaves the
          // rendered page for its selected file first, matching Shift+Tab; only a later press
          // peels the whole detail back to the session rail.
          if (
            readerSession
            && target?.closest(".file-preview-reader")
            && readerTabbers.current.get(readerSession.id)?.(-1) === "moved"
          ) {
            e.preventDefault();
            return;
          }
          // The reader (console detail or board drill-in) sits above the selection: if the
          // keyboard is inside it, one Escape hands it back to the
          // rail, and only the NEXT closes the board drill-in or drops the selection.
          if (readerSession && target?.closest(".cdetail")) {
            e.preventDefault();
            // A Console resident has no rail row to hand the keyboard back to, so this is the
            // Escape that leaves its detail.
            if (layout === "console" && residentOpen) {
              residentKeysRef.current.leaveConsoleDetail(residentOpen.id);
              return;
            }
            setConsoleZone("rail");
            focusReaderRail(readerSession.id);
            return;
          }
          if (layout === "board" && boardOpen) {
            e.preventDefault();
            setBoardOpen(false);
            if (detailResident) residentKeysRef.current.leftDetail(detailResident);
            return;
          }
          if (!selectedId) return;
          e.preventDefault();
          handle()?.cancel();
          setSelectedId(null);
          if (detailResident) residentKeysRef.current.leftDetail(detailResident);
          return;
        case "ArrowRight":
        case "ArrowLeft":
        case "ArrowUp":
        case "ArrowDown": {
          e.preventDefault();
          // Preview owns vertical arrows before focus enters its rendered page, using them
          // to walk files. Other tabs claim them only with focus inside the reader. Anything
          // unclaimed falls through to `moveSelection` and walks the session rail.
          if (
            readerSession &&
            (e.key === "ArrowUp" || e.key === "ArrowDown")
          ) {
            const detailScroll = detailScrollers.current.get(readerSession.id);
            const fromReader = Boolean(target?.closest(".cdetail"));
            if (detailScroll?.(e.key === "ArrowUp" ? -1 : 1, fromReader, "arrow")) return;
          }
          const nextId = moveSelection({
            mode: allSessionsRail ? "console" : layout,
            key: e.key as ArrowKey,
            ids,
            currentId: selectedId,
            columns: currentBoardColumns(),
          });
          if (nextId) {
            setSelectedId(nextId);
            // Walking the console rail: focus follows to the new row (we only reach here
            // when the keyboard was NOT in the reader - that path returned above).
            if (layout === "console" || allSessionsRail || inIdleSections) focusReaderRail(nextId);
            // Once drilled in, the board is a console rail: arrows switch the open detail
            // too, which `boardOpenId` gets for free. In the overview they only move the
            // tile cursor - and take DOM focus with them, so Enter opens what you see.
            if (layout === "board" && !boardDetailOpen) {
              setBoardOpen(false);
              pendingTileFocus.current = nextId;
            }
          }
          return;
        }
        case "Enter":
          // A MODIFIED Enter is an ordinary bindable chord and must reach the matching
          // below - the switch keys off `e.key`, so it lands here too and used to be
          // eaten by the key it merely shares.
          if (chord !== "Enter") break;
          if (!selectedId) break;
          // A visitor card opens its resident's conversation, as its click does.
          if (residentKeysRef.current.visitors.has(selectedId)) {
            e.preventDefault();
            residentKeysRef.current.openDetail(selectedId);
            return;
          }
          if (layout === "board" && !boardOpen) {
            e.preventDefault();
            setBoardOpen(true);
            return;
          }
          break;
      }

      // Actions on the selected session.
      if (chord === bindings.expand) {
        // This action is the Board card's in-place workflow disclosure only. It never
        // opens Conversation (Enter owns the drill-in), never closes an open drill-in,
        // and stays unclaimed where there is no selected session with a bound workflow.
        if (layout !== "board" || boardOpen || !selectedId) return;
        const disclosure = workflowDisclosureHandles.current.get(selectedId);
        if (!disclosure) return;
        e.preventDefault();
        disclosure.toggle();
        return;
      }
      // "Show me this session's conversation" - which is a different action in each
      // layout, so WHICH one is decided by `conversationReveal` and only performed here.
      // The decision is pure and lives in lib/ because nothing in test/ can dispatch a
      // keydown into this handler; see that module's comment.
      if (chord === bindings.conversation) {
        const sel = selected;
        const reveal = conversationReveal({
          layout,
          hasSelection: sel != null,
          boardDetailOpen: boardOpen,
        });
        if (reveal === "none" || !sel) return;
        e.preventDefault();
        if (reveal === "drill-in") setBoardOpen(true);
        else if (reveal === "tab") requestConversationTab(sel.id);
        return;
      }
      // Find in the selected session's conversation. Reuses `conversationReveal` rather
      // than requiring the transcript to be on screen already: asking to search a
      // conversation is asking to see it, so an unrevealed one is revealed first and the
      // open is replayed by `registerFind` when that panel mounts. A transcript already
      // mounted takes the direct path and opens on this keystroke.
      if (chord === bindings.findInConversation) {
        const sel = selected;
        if (!sel) return;
        e.preventDefault();
        const mounted = findHandles.current.get(sel.id);
        if (mounted) {
          mounted.open();
          return;
        }
        const reveal = conversationReveal({
          layout,
          hasSelection: true,
          boardDetailOpen: boardOpen,
        });
        if (reveal === "none") return;
        if (pluginWindow) setBuiltInWindowFor(sel.id);
        pendingFind.current = sel.id;
        if (reveal === "drill-in") setBoardOpen(true);
        else if (reveal === "tab") requestConversationTab(sel.id);
        return;
      }
      if (chord === bindings.diff) {
        if (!selectedId) return;
        e.preventDefault();
        openDiff(selectedId); // the shortcut means the whole branch, not a stale fix
        return;
      }
      if (chord === bindings.files) {
        const sel = selected;
        if (!sel?.cwd) return;
        const detailOpen = layout === "console" || (layout === "board" && boardOpen);
        if (!detailOpen) return;
        e.preventDefault();
        requestFilesTab(sel.id);
        return;
      }
      // "Show me how this session's run is going" - the Workflows tab, which holds both the
      // workflow ladder.
      if (chord === bindings.sessionScouts) {
        const sel = selected;
        if (!sel) return;
        e.preventDefault();
        if (layout === "board") setBoardOpen(true);
        setScoutsTabRequest((request) => ({ sessionId: sel.id, nonce: (request?.nonce ?? 0) + 1 }));
        return;
      }
      // The Intent tab (`editable-intent` preview). Off, the key does nothing, as the
      // keyboard registry's `featureFlag` promises.
      if (chord === bindings.sessionIntent && editableIntent) {
        const sel = selected;
        if (!sel) return;
        e.preventDefault();
        if (layout === "board") setBoardOpen(true);
        setIntentTabRequest((request) => ({ sessionId: sel.id, nonce: (request?.nonce ?? 0) + 1 }));
        return;
      }
      if (chord === bindings.sessionWorkflows) {
        const sel = selected;
        if (!sel) return;
        e.preventDefault();
        // The board's overview shows tiles, not the detail that owns the tab, so drill in
        // first - the same reveal-then-act `openDiff` performs for the Diff tab.
        if (layout === "board") setBoardOpen(true);
        requestWorkflowsTab(sel.id);
        return;
      }
      if (chord === bindings.filePicker) {
        const sel = selected;
        if (!sel?.cwd) return;
        e.preventDefault();
        ensureFiles(sel.id);
        setFilePickerSessionId(sel.id);
        return;
      }
      if (chord === bindings.rename) {
        if (!selectedId) return;
        const sel = selected;
        // Only renameable sessions (a live terminal pane) open the editor.
        if (!sel || !canRenameSession(sel)) return;
        e.preventDefault();
        setBuiltInWindowFor(selectedId);
        setRenamingId(selectedId);
        return;
      }
      // Hard-resets the selected session's checkout to origin's default branch and
      // clears its context - a "start this checkout over" chord, confirmed first by
      // ResetModal. Needs a session with a working dir; without one we leave the chord
      // alone, so the default Ctrl+R still falls through to a harmless browser reload.
      if (chord === bindings.reset) {
        const sel = selected;
        if (!sel?.cwd) return;
        e.preventDefault();
        setResetSessionId(sel.id);
        return;
      }
      // Session and resident shortcuts when the inbox entry point does not apply.
      if (chord === bindings.review) {
        const keys = residentKeysRef.current;
        const mark = (s: Session) => asQuestionAgent(s, keys.pausedResidents);
        const target = reviewChordTarget(visible.map(mark), selectedId, keys.drawerAsking.map(mark), keys.detailId);
        if (!target) return;
        e.preventDefault();
        if (target.kind === "resident" && target.opens === "conversation") {
          if (target.sessionId !== keys.detailId) keys.openDetail(target.sessionId);
          requestComposerFocus(target.sessionId);
          return;
        }
        if (target.kind === "resident") setResidentDrawerSelected(target.sessionId);
        else if (target.refocus) focusSessionFromKey(target.sessionId);
        setReviewSessionId(target.sessionId);
        return;
      }
      const launcher = LAUNCHER_ACTIONS.find(([id]) => chord === bindings[id]);
      if (launcher) {
        const sel = selected;
        if (!sel) return;
        e.preventDefault();
        const run = launcher[1];
        const mounted = launcherHandles.current.get(sel.id);
        if (mounted) {
          mounted[run]();
          return;
        }
        if (run === "openAgent") {
          const action = agentLaunchAction(sel);
          if (!action) return;
          if (action === "focus") {
            void api.focus(sel.id).then((result) => {
              if (!result.ok) {
                showFleetActionError(result.error ?? "could not focus");
              }
            });
            return;
          }
        }

        // The Board overview mounts the toolbar only after it drills in. Console and an
        // already-open Board detail may be sitting on another
        // tab. Reveal Conversation in the appropriate vocabulary, then registration runs
        // the exact button action rather than choosing a terminal backend on the user's
        // behalf.
        if (pluginWindow) setBuiltInWindowFor(sel.id);
        pendingLauncherAction.current = { id: sel.id, run };
        if (layout === "board" && !boardOpen) {
          setBoardOpen(true);
        } else {
          requestConversationTab(sel.id);
        }
        return;
      }
      const bar = BAR_ACTIONS.find(([id]) => chord === bindings[id]);
      if (!bar) return;
      const run = bar[1];
      const h = handle();
      if (h) {
        e.preventDefault();
        h[run]();
        return;
      }
      // No bar registered for the selection. On the board's overview that is structural
      // rather than an absence: only the drill-in draws an action bar, so a tile the
      // arrows merely landed on has none - which made `s`/`⇧F`/`q`/`k` silent no-ops
      // there and broke "every shortcut works in every layout". Drill in and run against
      // the bar that mounts with it, one render later. A plugin's conversation window has no bar
      // either, and the built-in one takes its place for the same reason.
      if (!selectedId || (!pluginWindow && (layout !== "board" || boardOpen))) return;
      // Shift+Tab is the exception: cycling the permission mode is a live control on the
      // session's pane, not a reveal inside the detail, so run it in place. Drilling in for
      // it opened the detail for a keystroke that never needed it - the reported bug. If the
      // session cannot cycle, it does nothing (and still swallows the key, so the board keeps
      // its cursor) rather than opening.
      if (run === "cycleMode") {
        e.preventDefault();
        if (selected && canCycleMode(selected)) void api.cycleMode(selected.id);
        return;
      }
      // Interrupt is the second of those, for the identical reason: stopping an agent is a
      // live control, not a reveal, and drilling into a detail nobody asked for while the
      // agent goes on working is the bug the arm above was added to fix. The shared
      // `canInterruptSession` is the same gate the ActionBar button reads, so a tile and a
      // card cannot disagree about whether the key does anything - and the optimistic badge
      // is raised here too, or the board would show nothing at all until the driver replied.
      if (run === "requestInterrupt") {
        e.preventDefault();
        if (selected && canInterruptSession(selected)) {
          markInterrupting(selected.id);
          void api.interrupt(selected.id).then((r) => {
            // `stoppedTurn: false` alongside it: the turn ended on its own before the request
            // landed, so there is no stop for the badge to be describing. The overview draws
            // no flash, so retiring the badge is the whole of what this surface can say - and
            // the tile's own state, which is about to read `idle`, is the honest answer.
            if (!r.ok || r.stoppedTurn === false) clearInterrupting(selected.id);
          });
        }
        return;
      }
      e.preventDefault();
      pendingBarAction.current = { id: selectedId, run };
      if (pluginWindow) setBuiltInWindowFor(selectedId);
      if (layout === "board") setBoardOpen(true);
    }
    window.addEventListener("keydown", onKey);
    runShortcut.current = onKey;
    return () => window.removeEventListener("keydown", onKey);
    // No `overlays` entry: the guards read `overlaysRef`, so this listener does not need
    // re-subscribing when an overlay opens - and, more to the point, its correctness no
    // longer depends on that re-subscription having happened yet. This dependency array
    // was the third place a new overlay used to have to be remembered, and the one with no
    // visible symptom when it was missed.
    // No `lineDrawer` entry either, for the same reason: the guard reads `lineDrawerRef`.
    // No `cardShortcuts` entry, and that one is load-bearing rather than an optimization: it
    // is a fresh Map on every board reflow, so listing it re-installed this listener on every
    // session event AND left the handler a paint behind the keycaps it has to agree with. The
    // jump arm reads `cardShortcutsRef`, which a layout effect keeps in step with the commit.
    // No `focusSession` or `boardColumns` entry: both are read through the effect events above.
  }, [visible, foldedIds, selectedId, selected, consoleZone, boardOpen, boardDetailOpen, allSessionsRail, renamingId, bindings, layout, ensureFiles, openDispatch, setReviewSessionId, requestFilesTab, requestConversationTab, requestWorkflowsTab, showFleetActionError, openDiff, route.page, navigate, focusReaderRail, focusReaderBody, closeLineDrawer, hasAnswers, hasOtherInboxItems, inboxTitleBar, editableIntent, openConversationInbox, copilotOn, pluginBoard, pluginWindow]);

  /** Open a task where it can be seen: its session, its editor, or the sitrep. False when it is unknown. */
  const openTask = (taskId: string): boolean => {
    const task = tasks.find((candidate) => candidate.id === taskId);
    if (!task) return false;
    const liveSession = task.sessionId
      ? sessions.find((session) => session.id === task.sessionId)
      : sessions.find((session) => session.task?.id === taskId);
    if (liveSession) {
      navigate({ page: "fleet" });
      setFilter("");
      setSelectedId(liveSession.id);
      if (layout === "board") setBoardOpen(true);
    } else if (task.status === "backlog") {
      openTaskEditor(taskId);
    } else {
      navigate({ page: "fleet" });
      setReportOpen(true);
    }
    return true;
  };
  const pluginsItem = pluginsTopbarItem(pluginScreens);
  const pluginHost = usePluginHost({
    sessions,
    tasks,
    workflowRuns,
    inbox: attention.items,
    residents: residentRuns,
    residentProfiles,
    spokenNames,
    search: filter,
    pages: pluginScreens,
    navigate,
    openSession: openSessionFromDock,
    openTask,
    openInbox: (focusEntryKey) => setInbox({ focusSessionId: null, focusEntryKey }),
    onKey: ({ typing, ...key }) => runShortcut.current(
      { ...key, target: null, defaultPrevented: false, preventDefault: () => {} }, typing),
  });

  // Run the chord the board's overview had to open a detail for. Deferred for the same
  // reason as the reply focus below - the action bar it drives mounts on the render this
  // effect trails - and reconciled against what actually opened, so a selection that moved
  // in between doesn't get an action aimed at its neighbour.
  useEffect(() => {
    const pending = pendingBarAction.current;
    pendingBarAction.current = null;
    if (!pending || pending.id !== detailId) return;
    actionHandles.current.get(pending.id)?.[pending.run]();
  }, [detailId, builtInWindowFor]);

  /**
   * Record which asset a Library surface has open, in the address bar, without a history
   * entry and without waking the dirty-draft gate.
   *
   * The surface owns the selection and has already asked its own discard question by the
   * time this runs, so `replace` rather than `navigate`: routing it would raise the router's
   * "leave anyway?" dialog on top of the editor's, about a draft the operator just answered
   * for, on a page they are not leaving.
   */
  const replaceLibrarySelection = useCallback(
    (shelf: LibrarySurface, assetId: string | null): void => {
      replace({
        page: "library",
        shelf,
        // No asset open on a surface that was asked for a blank draft means the draft IS what
        // is open, so `/new` stays in the address bar rather than being replaced by the bare
        // shelf - which would have reloaded into somebody else's first Persona. It gives way
        // the moment a real asset is selected or the draft is saved.
        ...(assetId ? { assetId } : creatingRef.current ? { creating: true as const } : {}),
      });
    },
    [replace],
  );
  // Per-shelf and memoized, because each is a dependency of the effect inside its surface
  // that reports the selection: a callback rebuilt every render would re-run that effect on
  // every render.
  const onWorkflowSelected = useCallback(
    (id: string | null) => replaceLibrarySelection("workflows", id),
    [replaceLibrarySelection],
  );
  const onPersonaSelected = useCallback(
    (id: string | null) => replaceLibrarySelection("personas", id),
    [replaceLibrarySelection],
  );
  const onActionSelected = useCallback(
    (id: string | null) => replaceLibrarySelection("actions", id),
    [replaceLibrarySelection],
  );
  const onCommandSelected = useCallback(
    (id: string | null) => replaceLibrarySelection("commands", id),
    [replaceLibrarySelection],
  );

  /**
   * The way out of an authoring surface, for its back row and its Escape ladder alike.
   *
   * `navigate`, not `replace` and not `history`: the surfaces report their own SELECTION
   * through `replace` precisely because that bypasses the dirty gate, and leaving the page
   * is the opposite case - the gate is what turns Escape from a way to lose a draft into a
   * question about one. One callback for both exits, so there is one path to keep honest.
   */
  const leaveLibrary = useCallback(() => {
    navigate({ page: "library" });
  }, [navigate]);

  const libraryShelf = route.page === "library" ? route.shelf ?? null : null;
  const libraryAssetId = route.page === "library" ? route.assetId ?? null : null;
  const libraryCreating = route.page === "library" && route.creating === true;
  // Mirrored so `replaceLibrarySelection` can read it without becoming a new function on
  // every route change - it is a dependency of the effect inside each surface that reports
  // the selection, and rebuilding it would re-run that effect on every render.
  const creatingRef = useRef(libraryCreating);
  creatingRef.current = libraryCreating;
  /**
   * The Library page: the shelves, or one authoring surface one level deeper.
   *
   * The surfaces are the same components the Workflows page used to mount by tab id, moved
   * rather than reimplemented. They learned exactly two things on the way: which asset the
   * route named as they mount, and how to say which one they have open. Selection itself,
   * and the discard question that guards it, stayed where the draft is.
   */
  const libraryBody = libraryShelf === "workflows"
    ? (
      <main className="lib-surface">
        <WorkflowLibrary
          summaries={libraryWorkflows}
          personas={personas}
          providers={llm.status?.runners ?? []}
          sessionActions={sessionActions}
          workflowCommands={workflowCommands}
          hasSnapshot={hasSnapshot}
          initialWorkflowId={libraryAssetId}
          startNew={libraryCreating}
          isOverlayOpen={isOverlayOpen}
          onLeave={leaveLibrary}
          onDirtyChange={setWorkflowDirty}
          onSelectionChange={onWorkflowSelected}
          onBindVersion={(version) => setWorkflowBindingTarget({
            workflowVersionId: version.id,
            workflowId: version.workflowId,
            bindingDefaults: version.bindingDefaults,
          })}
          onBindWorkflow={(workflow) => setWorkflowBindingTarget({
            workflowId: workflow.id,
            // Null only while a draft has never been published, and the button that reaches
            // here is not offered for one. Passing it through regardless keeps the dialog's
            // "choose a version" state reachable instead of inventing a selection.
            workflowVersionId: workflow.currentVersionId ?? undefined,
          })}
        />
      </main>
    )
    : libraryShelf === "commands"
    ? (
      // The one Library surface with a CLOSED catalog: built-in slots, no New, and the
      // live views straight off the snapshot rather than a second fetch of the same rows.
      <main className="lib-surface">
        <CommandLibrary
          commands={workflowCommands}
          hasSnapshot={hasSnapshot}
          initialSlot={libraryAssetId}
          isOverlayOpen={isOverlayOpen}
          onLeave={leaveLibrary}
          onDirtyChange={setWorkflowDirty}
          onSelectionChange={onCommandSelected}
        />
      </main>
    )
    : libraryShelf === "personas"
      ? (
        <main className="lib-surface">
          <PersonaLibrary
            personas={personas}
            workflowSummaries={libraryWorkflows}
            workflowRuns={workflowRuns}
            hasSnapshot={hasSnapshot}
            providers={llm.status?.runners ?? []}
            defaults={llm.personaDefaults}
            foremanSummary={{
              runner: foreman.status?.runner ?? null,
              models: foreman.status?.models ?? null,
              roleRunners: foreman.status?.roleRunners ?? null,
            }}
            upstream={personaDrift.upstream}
            onCheckUpstream={personaDrift.refresh}
            onOpenForemanModels={() => openSettingsAnchor("models", "models/foreman")}
            onOpenForemanPosture={() => openSettingsAnchor("foreman", "foreman/cheap-tier")}
            onOpenForemanTrust={openForemanTrust}
            onOpenForemanControl={() => setForemanOpenRequest((request) => request + 1)}
            initialPersonaId={libraryAssetId}
            startNew={libraryCreating}
            isOverlayOpen={isOverlayOpen}
            onLeave={leaveLibrary}
            onDirtyChange={setWorkflowDirty}
            onSelectionChange={onPersonaSelected}
          />
        </main>
      )
      : libraryShelf === "actions"
        ? (
          <main className="lib-surface">
            <SessionActionLibrary
              sessionActions={sessionActions}
              workflowSummaries={libraryWorkflows}
              workflowRuns={workflowRuns}
              hasSnapshot={hasSnapshot}
              initialActionId={libraryAssetId}
              startNew={libraryCreating}
              isOverlayOpen={isOverlayOpen}
              onLeave={leaveLibrary}
              onDirtyChange={setWorkflowDirty}
              onSelectionChange={onActionSelected}
            />
          </main>
        )
        : (
          <LibraryPage
            filter={filter}
            workflowSummaries={libraryWorkflows}
            personas={personas}
            foremanSummary={{
              runner: foreman.status?.runner ?? null,
              models: foreman.status?.models ?? null,
              roleRunners: foreman.status?.roleRunners ?? null,
            }}
            personaUpstream={personaDrift.upstream}
            sessionActions={sessionActions}
            workflowCommands={workflowCommands}
            hasSnapshot={hasSnapshot}
            workflowRuns={workflowRuns}
            ensembleSummaries={ensembleSummaries}
            ensembleAttentionCount={ensembleAttentionCount}
            schedules={schedules}
            onOpenAsset={(shelf, assetId) => navigate({ page: "library", shelf, assetId })}
            onCreateAsset={(shelf) => navigate({ page: "library", shelf, creating: true })}
            onLaunchEnsemble={launchEnsemble}
            onOpenRuns={() => navigate({ page: "runs" })}
            onOpenEnsembles={() => navigate({ page: "ensembles" })}
            onOpenMissions={openMissions}
            onOpenTaskSources={() => navigate({ page: "settings", category: "task-sources" })}
          />
        );

  useEffect(() => {
    if (!openVoiceQuestion) return;
    if (route.page === "voice-card") consumeVoiceQuestion(openVoiceQuestion);
    else {
      window.missionDesktop?.revealVoiceDashboard?.();
      setReviewSessionId(openVoiceQuestion.sessionId);
    }
  }, [openVoiceQuestion, setReviewSessionId, consumeVoiceQuestion, route.page]);

  const voiceCardActions = (revealDashboard: boolean): VoiceCardActions => ({
    speechJob: voice?.speech?.job,
    sessions,
    roster: voiceRoster,
    reviews: pendingReviews,
    setVoiceCardRetention,
    dismiss: dismissVoiceCard,
    openRecentlyHeard: () => trayHistory ? openTrayHistory() : openSettingsAnchor("voice", "voice/heard"),
    openQuestion: (sessionId, questionId) => {
      if (revealDashboard) window.missionDesktop?.revealVoiceDashboard?.();
      navigate({ page: "fleet" }, allowed => {
        if (allowed) setReviewRequest({ sessionId, questionId });
      });
    },
    followUp: async taskId => {
      const id = newRequestId();
      pendingVoiceFollowUp.current = id;
      const superseded = { ok: false, error: "Another Dispatch opening took precedence." };
      const task = await api.voiceFollowUpRepository(taskId);
      if (pendingVoiceFollowUp.current !== id) return superseded;
      if (!task.ok || !task.repoRoot) return { ok: false, error: task.error ?? "The task repository is unavailable." };
      const repoRoot = task.repoRoot;
      if (revealDashboard) window.missionDesktop?.revealVoiceDashboard?.();
      return new Promise(resolve => navigate({ page: "fleet" }, allowed => {
        if (pendingVoiceFollowUp.current !== id) return resolve(superseded);
        if (allowed) requestDispatch({ kind: "new", followUp: { id, repoRoot } });
        resolve(allowed ? { ok: true } : { ok: false, error: "Follow-up stayed closed. Your draft is still open." });
      }));
    },
    relaunch: async (target, requestId) => {
      const profile = residentProfiles.find(p => "resident:" + p.id === target.key);
      if (!profile) return { ok: false, error: "The resident profile is unavailable." };
      const { defaultRepoRoot, additionalRepoRoots } = profile.settings.workspace;
      const result = await launchResident(profile.id, { repoRoot: defaultRepoRoot, additionalRepoRoots, requestId, answerWhen: "accepted" }, { profile });
      return result.state === "failed" || result.state === "refused" ? { ok: false, error: result.error } : { ok: true };
    },
  });

  const legacyVoiceCardHost = <VoiceHintsContext.Provider value={voiceHints}><VoiceCardHost cards={voiceCards} fadingCards={fadingVoiceCards}
    surface={route.page === "voice-card" ? route.placement : surfaceRoot && voicePlacement !== "toast" ? voicePlacement : undefined}
    operations={voiceCardOperations}
    sound={alertSettings.sound} notifications={alertSettings.notifications}
    actions={voiceCardActions(Boolean(surfaceRoot))} /></VoiceHintsContext.Provider>;

  const renderPartitionedVoiceHosts = () => {
    const muteFailureNotice = (originZone?: VoiceInWindowZone): VoiceMuteFailureNotice | null =>
      voiceMuteFailure ? { message: voiceMuteFailure.message, onDismiss: voiceMuteFailure.dismiss, originZone } : null;
    const nowMs = performance.now();
    const activeCountdowns = [...voiceCards.values()].filter(
      (card) => card.state === "pending" && (voiceCardDeadline(card) ?? 0) > nowMs,
    );
    const pillActive = partitionedVoice.pillCards.size > 0 || partitionedVoice.pillHasMuteFailure;
    const popoverActive = partitionedVoice.popoverCards.size > 0 || partitionedVoice.popoverHasMuteFailure;
    const compactZones = voiceStackCollisions?.compactZones ?? new Set<VoiceInWindowZone>();
    const compactLanes = voiceStackCollisions?.compactLanes ?? [];

    return <VoiceHintsContext.Provider value={voiceHints}>
      <div className="sr-only" role="region" aria-live="polite" aria-relevant="additions" aria-label="Voice countdown">
        {activeCountdowns.map((card) => (
          <CountdownAnnouncement key={JSON.stringify([card.id, card.deadline])} card={card} deadline={voiceCardDeadline(card)!} />
        ))}
      </div>
      {pillActive && pillRoot && (
        <VoiceCardOutlet root={pillRoot} placement="pill" hidden={false}>
          <VoiceCardHost
            cards={partitionedVoice.pillCards}
            fadingCards={fadingVoiceCards}
            surface="pill"
            muteFailure={partitionedVoice.pillHasMuteFailure ? muteFailureNotice() : null}
            operations={voiceCardOperations}
            suppressLiveRegion
            disableHostNotifications
            allowCoLocatedNotices
            sound={alertSettings.sound}
            notifications={alertSettings.notifications}
            actions={voiceCardActions(true)}
          />
        </VoiceCardOutlet>
      )}
      {popoverActive && popRoot && (
        <VoiceCardOutlet root={popRoot} placement="popover" hidden={historyOpen}>
          <VoiceCardHost
            cards={partitionedVoice.popoverCards}
            fadingCards={fadingVoiceCards}
            surface="popover"
            muteFailure={partitionedVoice.popoverHasMuteFailure ? muteFailureNotice() : null}
            operations={voiceCardOperations}
            suppressLiveRegion
            disableHostNotifications
            sound={alertSettings.sound}
            notifications={alertSettings.notifications}
            actions={voiceCardActions(true)}
          />
        </VoiceCardOutlet>
      )}
      {[...partitionedVoice.inWindow.entries()].map(([zone, bucket]) => {
        if (compactZones.has(zone)) return null;
        const placed = voiceStackCollisions?.zones.get(zone);
        const stackStyle: Record<string, string | number> = {
          "--voice-stack-z": 70 + bucket.priority,
        };
        if (placed) {
          stackStyle["--voice-stack-max-h"] = `${placed.maxHeight}px`;
          if (placed.collisionTop !== undefined) stackStyle["--voice-stack-collision-top"] = `${placed.collisionTop}px`;
          if (placed.collisionBottom !== undefined) stackStyle["--voice-stack-collision-bottom"] = `${placed.collisionBottom}px`;
        }
        return (
          <VoiceCardHost
            key={`zone:${zone}`}
            zone={zone}
            cards={bucket.cards}
            fadingCards={fadingVoiceCards}
            cardOriginZones={partitionedVoice.cardOriginZones}
            muteFailure={bucket.hasMuteFailure ? muteFailureNotice(zone) : null}
            operations={voiceCardOperations}
            suppressLiveRegion
            disableHostNotifications
            stackStyle={stackStyle as React.CSSProperties}
            sound={alertSettings.sound}
            notifications={alertSettings.notifications}
            actions={voiceCardActions(false)}
          />
        );
      })}
      {compactLanes.map((lane) => {
        const laneCards = new Map<string, DashboardVoiceCard>();
        let laneMuteFailure: VoiceMuteFailureNotice | null = null;
        for (const zone of lane.zones) {
          const bucket = partitionedVoice.inWindow.get(zone);
          if (!bucket) continue;
          for (const [id, card] of bucket.cards) laneCards.set(id, card);
          if (bucket.hasMuteFailure && !laneMuteFailure) laneMuteFailure = muteFailureNotice(zone);
        }
        if (laneCards.size === 0 && !laneMuteFailure) return null;
        const stackStyle: Record<string, string> = {
          "--voice-compact-left": `${lane.left}px`,
          "--voice-compact-width": `${lane.width}px`,
          "--voice-compact-top": `${lane.top}px`,
          "--voice-compact-max-h": `${lane.maxHeight}px`,
        };
        return (
          <VoiceCardHost
            key={`compact:${lane.id}`}
            compactLane
            cards={laneCards}
            fadingCards={fadingVoiceCards}
            cardOriginZones={partitionedVoice.cardOriginZones}
            muteFailure={laneMuteFailure}
            operations={voiceCardOperations}
            suppressLiveRegion
            disableHostNotifications
            stackStyle={stackStyle as React.CSSProperties}
            sound={alertSettings.sound}
            notifications={alertSettings.notifications}
            actions={voiceCardActions(false)}
          />
        );
      })}
    </VoiceHintsContext.Provider>;
  };
  const history = <><HeldReplies summary={voice?.callHold} roster={voiceRoster} mode={voice?.mode} />
    <RecentlyHeard roster={voiceRoster} mode={voice?.mode ?? "off"} /></>;

  return (
    <OverlayHost value={overlays}>
      <FeatureFlagsContext.Provider value={featureFlags}>
      <ShaperSignInProvider signIns={shapingSignIns} config={shaping}>
      <ShapingRunAllProvider>
      <RepoCloneRevisionContext.Provider value={repoCloneRevision}>
      <ModelCatalogProvider>
      <FleetPauseContext.Provider value={fleetPause}>
      <HeldSessionsContext.Provider value={heldIds}>
      <UnstartedWorkflowsContext.Provider value={unstartedWorkflows}>
      <PausedResidentsContext.Provider value={pausedResidents}>
      <CleanupContext.Provider value={worktreeCleanupAttention}>
      <CleanupSnoozesContext.Provider value={attentionSnoozes}>
      <CleanupResults onOpenArchive={archiveKey => {
        setInbox(null);
        navigate({ page: "scouts", archiveKey });
      }}>
      <AttentionDismissalsContext.Provider value={attentionDismissals.dismissed}>
      <ResidentNamesContext.Provider value={residentNames}>
      <LiveSessionsContext.Provider value={sessions}>
      <VoiceWindowProvider
        enabled={spokenNames && !standalone}
        state={voice}
        acknowledgeVoiceMode={acknowledgeVoiceMode}
        openSetup={openVoiceSetup}
        routeFailureToNotices={independentVoicePlacement}
        onMuteFailureChange={setVoiceMuteFailure}
      >
      <VoiceAnswersContext.Provider value={voiceHints ? { conversation: voice?.conversation, questionFor, planFormsByVoice: voice?.planFormsByVoice ?? true, answers: voiceAnswers, windowId: connected ? voiceWindowId : undefined } : null}>
      <WakeWordHintContext.Provider value={spokenNames ? voice?.alwaysOnWakeWord : undefined}>
      <VoiceRosterContext.Provider value={voiceRoster}>
      <InboxReplyBoxesContext.Provider value={inboxReplyBoxes}>
      <LaunchFailureProvider value={launchFailureControls}>
      <ResidentRestartPromptContext.Provider value={promptRestartCompletion}>
      <TourTargetHost
        registry={tourTargets}
        activeTaskId={activeTourBinding?.activeTaskId ?? null}
        activeRunId={activeTourBinding?.activeRunId ?? null}
      >
      {!standalone && (
        <ContextMenuHost
          ref={contextMenuRef}
          onOpenMoveWorkStream={
            workStreamsOn
              ? ({ taskId, currentStreamId, anchor }) =>
                  openMoveWorkStreamPicker({ taskIds: [taskId], currentStreamId, anchor })
              : undefined
          }
        />
      )}
      <div className={route.page === "voice-card" ? `voice-standalone voice-${route.placement}` : `app app-${layout}`} role={standalone ? "main" : undefined}>
        {spokenNames && (independentVoicePlacement
          ? renderPartitionedVoiceHosts()
          : <VoiceCardOutlet root={voiceCards.size ? surfaceRoot : null} placement={voicePlacement}
              hidden={voicePlacement === "popover" && historyOpen}>{legacyVoiceCardHost}</VoiceCardOutlet>)}
        {historyOpen && popRoot && voicePortal(popRoot, <div className="voice-standalone voice-popover">{history}</div>)}
        {!standalone && <>
        <VoiceIndicator id="edge" />
        <Topbar
          barRef={topbarRef}
          layout={topbarLayout}
          page={route.page}
          onNavigatePage={(page) => navigate({ page })}
          filter={filter}
          onFilterChange={setFilter}
          filterRef={filterRef}
          connected={connected}
          keepAwake={keepAwakeStatus}
          sessions={sessions.length}
          attention={needYou}
          working={titleBarCounts ? titleBarCounts.working : counts.working}
          {...(workflowsAtWork
            ? {
                workflows: workflowsAtWork,
                onOpenWorkflows: () => navigate({ page: "runs", filters: { status: "running" } }),
              }
            : {})}
          {...(needYouTip !== undefined ? { needYouTip } : {})}
          {...(titleBarFigures
            ? {
                // Held exactly when the fold it counts is held (`attentionInput` is null): unknown
                // dismissals, or unknown snoozes under the preview. The Inbox it opens and the
                // `need you` tooltip read the same predicate, so none of them claims an all-clear
                // while the others say the inbox is held.
                inboxMark: { figures: titleBarFigures, held: attentionHeld, replyFailures: replyDeliveryFailureCount },
              }
            : {})}
          inbox={attention.total}
          snoozed={snoozedFigure}
          toRead={attention.toRead}
          replyFailures={replyDeliveryFailureCount}
          inboxUnavailable={attentionDismissals.dismissed === null && attentionDismissals.unreadable}
          onOpenInbox={() => setInbox({ focusSessionId: null })}
          didNotStart={launchFailureGroups.length}
          didNotStartOpensInbox={inboxLaunchFailures}
          onShowDidNotStart={() => {
            const first = launchFailureGroups[0];
            if (!first) return;
            if (inboxLaunchFailures) setInbox({ focusSessionId: null, focusEntryKey: launchFailureItemId(first) });
            else showLaunchFailure(first.tasks[0]!.id);
          }}
          lostTasks={lostTaskCount}
          onOpenLostTasks={() => {
            // Sitrep is a modal over the fleet, so it opens from any page without leaving it.
            closeLineDrawer();
            setReportOpen(true);
          }}
          fleetActionError={fleetActionError}
          fleetCost={fleetCost}
          selectedUsage={route.page === "fleet" ? detailSession ?? selected : null}
          costView={cost.status?.config.view ?? "usd"}
          onOpenCostSettings={() => navigate({ page: "settings", category: "cost", ...(costDashboardOn ? { cost: costView({ tab: "settings" }) } : {}) })}
          onOpenCostDashboard={costDashboardOn ? () => navigate({ page: "settings", category: "cost" }) : undefined}
          scheduleAttentionCount={scheduleAttentionCount}
          onOpenMissions={openMissions}
          foreman={foreman}
          foremanOpenRequest={foremanOpenRequest}
          onOpenModels={() => navigate({ page: "settings", category: "models" })}
          onOpenForemanSettings={() => navigate({ page: "settings", category: "foreman" })}
          residents={{
            runs: residentRuns,
            profiles: residentProfiles,
            sessions,
            openRequest: residentsDockRequest,
            onOpenSession: openSessionFromDock,
            onOpenLaunch: openResidentLaunch,
            onManage: () => navigate({ page: "residents" }),
            launcher: residentLauncher,
            buttonTourRef: residentsButtonTourRef,
            // Drawer placement: the same button opens the drawer, and the dock stays shut.
            ...(residentsInDrawer
              ? { onToggleDrawer: toggleResidentDrawer, drawerOpen: residentDrawerShown }
              : {}),
          }}
          onOpenDispatch={openDispatch}
          dispatchRef={dispatchTourRef}
          onOpenFeedback={openFeedback}
          {...(achievementsOn ? { onOpenAchievements: () => navigate({ page: "achievements" }) } : {})}
          {...(pluginsItem ? { plugins: { ...pluginsItem, onOpen: () => navigate(pluginsItem.route) } } : {})}
          gearDot={gearDot}
          gearPhrase={gearPhrase}
          onGear={() =>
            navigate(
              route.page === "settings"
                ? { page: "fleet" }
                : { page: "settings", category: DEFAULT_SETTINGS_CATEGORY },
            )
          }
          gearRef={settingsGearTourRef}
          alertSettings={alertSettings}
          updateAlerts={updateAlerts}
          away={away}
          setAway={setAway}
          buffered={buffered}
        />

        <UpdateBanner
          snapshot={desktopUpdates.snapshot}
          onApply={desktopUpdates.apply}
          onInstall={desktopUpdates.install}
          onKeepSystem={desktopUpdates.keepSystem}
          onRepairMigration={desktopUpdates.repairMigration}
          onCancel={desktopUpdates.cancel}
          onDefer={desktopUpdates.defer}
          onCheck={desktopUpdates.check}
          onDismiss={desktopUpdates.dismiss}
        />
        <UpdateDialog request={updateDialog.request} onAnswer={updateDialog.answer} snapshot={desktopUpdates.snapshot} />
        <SettingsRestoredBanner
          event={settingsRestoreNotice}
          onReload={() => window.location.reload()}
        />
        <SetupBanner view={setup.view} onDismiss={setup.dismissBanner} />
        <ShaperSignInLapseBanner setup={setup.view} />
        <FleetPauseBanner />
        <StorageBanner health={storageHealth} />
        <OrganizationTelemetryNotice
          notice={settingsStatus?.telemetry?.organizationNotice ?? null}
          onDismiss={async () => {
            const result = await acknowledgeTelemetryOrganizationNotice(beginOperation("settings"));
            return result.ok ? null : result.error;
          }}
        />
        {tourPreferenceError && !tourPickerOpen && !overlays.anyOpen && !activeTour && (
          <TourPreferenceNotice onBrowse={() => openTourPicker()}
            onDismiss={() => setTourPreferenceError(false)} />
        )}

        <AppPageShell
          page={route.page}
          library={libraryBody}
          runs={(
            <ExecutionPage
              title={runsKind === "pipelines" ? "Pipelines" : "Workflow runs"}
              blurb={runsKind === "pipelines"
                ? "Features an external SDLC engine is driving, in the repositories you observe."
                : "Every review a workflow has run over a session's work, live and finished."}
              actions={runsKind === "pipelines" ? (
                <Tooltip label="Which repositories are observed, and whether the engine was found, in Settings">
                  <button
                    className="btn btn-ghost wf-settings-link"
                    onClick={() => navigate({ page: "settings", category: "conductor" })}
                  >
                    Conductor settings
                    <span aria-hidden>→</span>
                  </button>
                </Tooltip>
              ) : (
                <Tooltip label="Live delivery, its allowed repositories, retention and health, in Settings">
                  <button
                    className="btn btn-ghost wf-settings-link"
                    onClick={() => navigate({ page: "settings", category: "workflows" })}
                  >
                    Workflow settings
                    <span aria-hidden>→</span>
                  </button>
                </Tooltip>
              )}
            >
              {/* The kind tab, and the ONLY change this page's chrome takes for pipelines.
                  It sits above both surfaces rather than inside either, so the workflow
                  rail and its reader below are the components that shipped before this
                  feature - unmodified, and pinned that way by
                  `e2e/specs/runs-workflows-unchanged.spec.ts`.

                  Absent unless something is actually being observed, which is what makes
                  "with the integration off, this page is byte-for-byte today's" a property
                  of the markup rather than a promise. */}
              {pipelinesObserving > 0 && (
                <RunsKindTabs
                  kind={runsKind}
                  workflowRuns={workflowRuns.length}
                  pipelineRuns={pipelineRuns.length + pipelineCommissions.length}
                  onKind={(kind) => navigate(
                    kind === "pipelines" ? { page: "runs", kind } : { page: "runs" },
                  )}
                />
              )}
              {runsKind === "pipelines" ? (
                <PipelineRuns
                  runs={pipelineRuns}
                  commissions={pipelineCommissions}
                  tasks={tasks}
                  selectedCommissionId={pipelineCommissionSelection}
                  onSelectCommission={openPipelineCommission}
                  selected={route.page === "runs" ? route.pipelineRun ?? null : null}
                  onSelect={openPipelineRun}
                  onOpenSettings={() => navigate({ page: "settings", category: "conductor" })}
                />
              ) : (
                <WorkflowRuns
                  runs={workflowRuns}
                  sessions={sessions}
                  selectedRunId={route.page === "runs" ? route.runId ?? null : null}
                  pane={route.page === "runs" ? route.pane ?? null : null}
                  filters={route.page === "runs" ? route.filters : undefined}
                  onSelectRun={openWorkflowRun}
                  // The pane joins the run in the hash rather than replacing anything already
                  // there: a filtered rail is how most readers reach a run, and losing the
                  // filter on the first tab click would take them off the list they came from.
                  // The RAIL's resolved run, not `route.runId`: `#/runs` carries no run id and
                  // still draws a reader, so rebuilding the route from the hash would produce a
                  // pane with no run to hold it, which `missionRouteHash` drops - leaving every
                  // tab on the bare rail a control that does nothing. The filters ride along
                  // because a filtered rail is how most readers reach a run, and losing the
                  // filter on the first tab click would take them off the list they came from.
                  onPane={(pane, runId) => navigate({
                    page: "runs",
                    runId,
                    ...(route.page === "runs" && route.filters ? { filters: route.filters } : {}),
                    pane,
                  })}
                  onFilters={(filters) => navigate({
                    page: "runs",
                    ...(route.page === "runs" && route.runId ? { runId: route.runId } : {}),
                    ...(route.page === "runs" && route.pane ? { pane: route.pane } : {}),
                    filters,
                  })}
                  onOpenSession={openSessionOnFleet}
                  isOverlayOpen={isOverlayOpen}
                  // The worklist's "Open file" on a change that cites one, through the same
                  // reveal the diff's "Open in Files" uses, so one path opens one way.
                  onOpenSessionPath={openSessionPath}
                  onOpenInspectorSettings={() => {
                    navigate({ page: "settings", category: "inspector" });
                  }}
                  // No session and no version pinned: the dialog already supports being opened
                  // empty and asking for both.
                  onBindWorkflow={() => setWorkflowBindingTarget({})}
                />
              )}
            </ExecutionPage>
          )}
          ensembles={(
            <ExecutionPage
              title="Ensembles"
              blurb="Multi-agent runs racing one goal: their evidence, their judges, and your decision."
            >
              <EnsembleRuns
                summaries={ensembleSummaries}
                sessions={sessions}
                reviews={pendingReviews}
                selectedId={route.page === "ensembles" ? route.ensembleId ?? null : null}
                hasSnapshot={hasSnapshot}
                onSelect={(ensembleId) => navigate({
                  page: "ensembles",
                  ...(ensembleId ? { ensembleId } : {}),
                })}
                onOpenSession={openSessionOnFleet}
                onOpenTask={openTask}
                onOpenWorkflowRun={openWorkflowRun}
              />
            </ExecutionPage>
          )}
          residents={route.page === "residents" ? (
            <ResidentsPage
              sessions={streamSessions}
              runs={residentRuns}
              profiles={residentProfiles}
              personas={personas}
              selectedId={route.profileId ?? null}
              creating={route.creating === true}
              skillSources={route.skillSources === true}
              onSkillSources={() => navigate({ page: "residents", skillSources: true })}
              mcpServers={route.mcpServers === true}
              onMcpServers={() => navigate({ page: "residents", mcpServers: true })}
              onSelect={(profileId) => navigate(profileId ? { page: "residents", profileId } : { page: "residents" })}
              onCreate={() => navigate({ page: "residents", creating: true })}
              // Ungated: the page itself just settled the draft (saved, archived, discarded).
              onSettle={(profileId) => replace(profileId ? { page: "residents", profileId } : { page: "residents" })}
              onDirtyChange={setWorkflowDirty}
              onLaunch={(profile) => openResidentLaunch(profile.id)}
              onCreatePersona={() => navigate({ page: "library", shelf: "personas", creating: true })}
            />
          ) : null}
          scouts={
            // Mounted only when the route IS Scouts, like every other slot, so the archive
            // list and detail fetches never run while somebody is on the fleet. The page
            // owns its own header rather than an `ExecutionPage` frame: its search rail is
            // the first thing on screen and has no page blurb above it.
            route.page === "scouts" ? (
              <ScoutsPage
                route={route}
                navigate={navigate}
                replace={replace}
                revision={archivesRevision}
                overlayOpen={overlays.anyOpen}
              />
            ) : null
          }
          achievements={route.page === "achievements" && achievementsFlag ? (
            <AchievementsPage {...(route.item ? { item: route.item } : {})} />
          ) : null}
          work-streams={route.page === "work-streams" && workStreamsOn ? (
            <WorkStreamsPage
              openStreams={workStreamsCatalogue.openStreams}
              archivedStreams={workStreamsCatalogue.archivedStreams}
              defaultCounts={workStreamsCatalogue.defaultCounts}
              totals={workStreamsCatalogue.totals}
              hasMoreOpen={workStreamsCatalogue.hasMoreOpen}
              hasMoreArchived={workStreamsCatalogue.hasMoreArchived}
              loadingMoreOpen={workStreamsCatalogue.loadingMoreOpen}
              loadingMoreArchived={workStreamsCatalogue.loadingMoreArchived}
              openLoadError={workStreamsCatalogue.openLoadError}
              archivedLoadError={workStreamsCatalogue.archivedLoadError}
              initialSection={route.section}
              getTouchedRepos={workStreamsCatalogue.getTouchedRepos}
              ensureStreamDetail={workStreamsCatalogue.ensureStreamDetail}
              onFilterStream={(id) => selectFleetWorkStreamFilter(id)}
              onCreateNew={() => setWsFormModal({ mode: "create" })}
              onEditStream={(stream) => setWsFormModal({ mode: "edit", stream })}
              onCompleteStream={(stream) => setWsCompleteModal(stream)}
              onDeleteStream={(stream) => setWsDeleteModal(stream)}
              onLoadMoreOpen={() => void workStreamsCatalogue.loadMoreOpen()}
              onLoadMoreArchived={() => void workStreamsCatalogue.loadMoreArchived()}
            />
          ) : null}
          plugins={route.page === "plugins" && pluginsOn ? (
            <PluginsPage route={route} pages={pluginScreens} plugins={uiPlugins} loaded={hasSnapshot}
              host={pluginHost} covered={overlays.anyOpen} navigate={navigate} />
          ) : null}
          voice-practice={route.page === "voice-practice" ? (
            <VoicePracticePage
              enabled={hasSnapshot ? spokenNames : null}
              returnTo={practiceReturn}
              practiceClosure={practiceClosure}
              onStepChange={setPracticeReturn}
              onOpenVoiceSetup={openVoiceSetup}
              voice={voice}
              voiceSettings={voiceConfig}
              tasks={tasks}
              questions={pendingReviews}
              onOpenQuestion={openInboxOn}
              onCloseQuestion={closeInboxOn}
              onOpenVoiceSettings={(anchor) => openSettingsAnchor("voice", anchor)}
              onExit={() => {
                setPracticeReturn(null);
                navigate({ page: "fleet" });
              }}
            />
          ) : null}
          shipped={
            // The Ship log owns its own `ExecutionPage` frame, unlike the two above: the
            // header's trailing slot holds its range chips, which are the page's own state,
            // and lifting that state up here would park a page's filter in App for the
            // lifetime of the session. Still only CONSTRUCTED here, so the ledger fetch
            // inside it happens the first time `#/shipped` is the route and never before.
            <ShipLogPage fleetCost={fleetCost} now={Date.now()} />
          }
          settings={(
            <SettingsPage
              onReturnToPractice={practiceReturn ? () => navigate({ page: "voice-practice" }) : undefined}
              onReturnToInbox={inboxReturn ? returnToInbox : undefined}
              voiceConfig={voiceConfig}
              featureFlagsSettings={featureFlagsSettings}
              shapingSettings={shapingSettings}
              uiPlugins={uiPlugins}
              uiPluginScreens={uiPluginScreens}
              reportMutes={reportMutes}
              replyMutes={repliesOn ? replyMutes : undefined}
              voice={voice}
              sessions={sessions}
              residentProfiles={residentProfiles}
              tasks={tasks}
              category={route.page === "settings" ? route.category : DEFAULT_SETTINGS_CATEGORY}
              onNavigate={(cat) => navigate({ page: "settings", category: cat })}
              // The return leg of the Workflows page's own "Workflow settings →" button:
              // the settings panel's health tiles open the real run list rather than
              // growing a second one. Through `navigate`, like every other route change,
              // so the dirty-draft gate and history behave the same.
              onOpenRuns={(filters) => navigate({
                page: "runs",
                ...(Object.keys(filters).length > 0 ? { filters } : {}),
              })}
              // The return leg of the Pipelines tab's own "Conductor settings" button.
              onOpenPipelines={() => navigate({ page: "runs", kind: "pipelines" })}
              onLeave={() => { if (!isOverlayOpen()) navigate({ page: "fleet" }); }}
              foreman={foreman}
              cost={cost}
              costView={route.page === "settings" && route.cost ? route.cost : costView()}
              // One entry in the history however often a filter changes, so Back leaves the page.
              onCostView={(view) => replace({ page: "settings", category: "cost", cost: view })}
              llm={llm}
              setup={setup}
              layout={layout}
              onLayoutChange={setLayout}
              settingsStatus={settingsStatus}
              storageHealth={storageHealth}
              storageConfigRevision={storageConfigRevision}
              harnessesRevision={harnessesRevision}
              worktreesRevision={worktreesRevision}
              workflowSummaries={workflowSummaries}
              workStreams={workStreamsPickerContext}
              taskSourceReassignHighlight={taskSourceReassignHighlight}
              onOpenPalette={openPalette}
              tours={catalog}
              onBrowseTours={() => openTourPicker()}
              onStartTour={(tourId) => {
                startTour(tourId, captureFocusBookmark(document.activeElement));
              }}
              // The Intent changes list's way into a session: the fleet, that session, its Intent tab.
              onOpenSessionIntent={(sessionId) => {
                focusSession(sessionId);
                setIntentTabRequest((request) => ({ sessionId, nonce: (request?.nonce ?? 0) + 1 }));
              }}
              // Task shaping's last shaped launch: the fleet, that session.
              onOpenSession={(sessionId) => focusSession(sessionId)}
              onOpenForemanProfile={() => navigate({
                page: "library",
                shelf: "personas",
                assetId: "foreman",
              })}
              voiceNavigation={voiceNavigation}
              jump={settingsJump}
            />
          )}
          fleet={(() => {
            const fleetBody = (
              <>
        {/* The Line. Above every layout and outside the `layoutHasContent` gate below, on
            purpose: it is the one thing on this page that is worth reading when the board
            is empty. A fleet with no sessions still has a backlog, sources due to sweep and
            pull requests that shipped this week, and the strip is where that is said. */}
        <LineStrip
          summary={lineSummary}
          // Switched off draws nothing - except under the See work tour, whose first stop
          // spotlights this strip and would otherwise point at nothing. It borrows the
          // condensed row for the length of the tour and writes no preference.
          density={lineHidden && seeWorkRun ? "condensed" : lineChoice({ lineDensity, lineHidden })}
          openStage={lineDrawer}
          stageRef={registerLineStage}
          onStage={onLineStage}
          // No caret on a strip the tour borrowed while the Line is off: folding it would send
          // a density, which the daemon reads as switching the Line back on.
          onDensity={lineHidden ? undefined : setLineDensity}
        />

        {workStreamsOn &&
          workStreamResolution.kind === "pending" &&
          workStreamResolution.error && (
            <div className="ws-unresolved-bar" role="alert">
              <span>
                Could not load work stream filter ({workStreamResolution.error}). Showing All
                streams until resolved.
              </span>
              <div className="ws-unresolved-actions">
                <Tooltip label="Retry loading the requested work stream filter">
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={() =>
                      void ensureStreamDetail(workStreamResolution.streamId, { force: true })
                    }
                  >
                    Retry
                  </button>
                </Tooltip>
                <Tooltip label="Switch back to All streams">
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost"
                    onClick={() => selectFleetWorkStreamFilter("all")}
                  >
                    Show All streams
                  </button>
                </Tooltip>
              </div>
            </div>
          )}

        {/* A Console with nothing to arrange has no rail, so the stages the rail would carry
            sit where the strip would have been. An empty fleet still has a backlog, and a
            filter that matches no session still leaves the queue worth opening. */}
        {lineDock && !layoutHasContent && (
          <div className="line-dock-loose">
            <LineStageDock {...lineDock} />
          </div>
        )}

        {/* A dispatched task with no session now renders inside the fleet, at the top of the
            Working group where its real row will land. Both layouts own that placement through
            `PendingDispatch`, and `layoutHasContent` keeps the fleet mounted for a first
            dispatch onto a quiet fleet. */}

        {/* The drawer, between the Line and the layouts and a sibling of both. It pushes
            the board down and hands the space back on close; the cards below are the same
            cards at the same size in every state, which is the one thing this whole surface
            was not allowed to change. Mounted only while open, so the two drawers that fetch
            - Intake's task sources, Shipped's adoption ledger - each make their single read
            on the click that asks for it and never otherwise. The other three, Backlog
            included, are pure projections of state this page already holds. */}
        {lineDrawer === "review" && (
          <ReviewDrawer
            runs={workflowRuns}
            sessions={sessions}
            onClose={closeLineDrawer}
            onOpenRun={openWorkflowRun}
            onOpenAllRuns={() => navigate({ page: "runs" })}
            onBindWorkflow={() => setWorkflowBindingTarget({})}
            onOpenEnsemble={openEnsembleRun}
          />
        )}
        {lineDrawer === "decide" && (
          <DecideDrawer
            summaries={ensembleSummaries}
            attentionCount={ensembleAttentionCount}
            now={Date.now()}
            onClose={closeLineDrawer}
            onOpenEnsemble={openEnsembleRun}
            onOpenAllEnsembles={() => navigate({ page: "ensembles" })}
          />
        )}
        {lineDrawer === "intake" && (
          <IntakeDrawer
            schedules={schedules}
            now={Date.now()}
            onClose={closeLineDrawer}
            onOpenMissions={openMissions}
            onOpenTaskSources={() => navigate({ page: "settings", category: "task-sources" })}
          />
        )}
        {lineDrawer === "backlog" && (
          <BacklogDrawer
            // Every task, not `visibleBacklog`: the fleet filter narrows the BOARD, and a
            // queue that answered "what would autopilot take next" out of a filtered list
            // would contradict the count on the button that opened it. Dependencies also
            // point at tasks that have already left the backlog.
            tasks={tasks}
            backlogPlan={foreman.backlogPlan}
            now={Date.now()}
            // The same three values the Foreman popover reads, from the same hook: the
            // config the switch writes, the derived readout, and the gate that decides
            // whether an armed autopilot actually launches anything (`autopilotGate`: the
            // worker's `enabled && mode === "live"`, then a granted repository). Threaded
            // rather than re-fetched, so the two surfaces cannot disagree about a switch
            // they both write.
            autoBacklog={foreman.config?.autoBacklog ?? null}
            autopilot={foreman.status?.autopilot ?? null}
            autopilotGate={autopilotGate(foreman.config)}
            onSetAutoBacklog={(next) => foreman.update({ autoBacklog: next })}
            backlogTrust={backlogTrust}
            onManageTrust={openForemanTrust}
            stackShipping={settingsStatus?.shipping}
            onClose={closeLineDrawer}
            onEditTask={openTaskEditor}
            onOpenSitrep={() => {
              // Closed, not swapped behind: the Sitrep is a modal panel over the fleet, and
              // a drawer still pushing the board down under it is a surface the operator
              // came back to without asking for it. This is also the one gesture that has
              // to move the keyboard, which `closeLineDrawer` is exactly for.
              closeLineDrawer();
              setReportOpen(true);
            }}
          />
        )}
        {lineDrawer === "shipped" && (
          <ShippedDrawer
            now={Date.now()}
            onClose={closeLineDrawer}
            // No `closeLineDrawer()` beside it: leaving the fleet already drops the drawer
            // through the route effect above, and calling both would move the keyboard back
            // onto a stage button on a page we are navigating off.
            onOpenShipLog={() => navigate({ page: "shipped" })}
          />
        )}

        <PluginFallbackNotices notices={pluginScreensInUse.notices} onRetry={pluginScreensInUse.retry}
          onDismiss={pluginScreensInUse.dismiss} />

        {/* Nothing to arrange means no layout: one of the two empty states below says why,
            and every layout would otherwise dress that silence up as furniture - an empty
            rail beside a "no session selected" pane, five empty board columns.

            "Nothing" is per-layout, though. The board draws the Backlog column, which is
            content the other two have no place for, so a filter matching only backlog
            items leaves the board with something to arrange and Console with none.
            Reading `visible` alone here is what hid a task named "P5: Ghostty terminal
            emulator adapter" the moment you typed "ghostty". */}
        {(() => {
          const layoutProps: SessionViewProps = {
            ...viewProps,
            pluginWindow: pluginWindow && {
              page: pluginWindow,
              host: pluginHost,
              covered: overlays.anyOpen,
              onStopped: () => pluginScreensInUse.onStopped("sessionView"),
            },
          };
          const layoutView = !layoutHasContent ? null
            : layout === "console" ? <ConsoleView {...layoutProps} lineDock={lineDock} />
            : pluginBoard ? (
              <div className="plugin-board-shell">
                <PluginBoard key={pluginPageUrl(pluginBoard)} page={pluginBoard} host={pluginHost} covered={overlays.anyOpen}
                  session={detailSession?.id ?? null} onStopped={() => pluginScreensInUse.onStopped("board")} />
                {detailSession && <BoardView {...layoutProps} />}
              </div>
            )
            : <BoardView {...layoutProps} />;
          // Open, the drawer is a column beside the layout, so the Board or Console narrows
          // instead of being covered. Otherwise the layout is exactly as it always was. A plugin's
          // screen keeps its place in the page either way, because moving a frame loads it again.
          if (!residentDrawerShown && !pluginBoard && !pluginWindow) return layoutView;
          return (
            <div className={residentDrawerShown ? "residents-pinned-row" : "plugin-screen-row"}>
              {layoutView ?? <div className="residents-pinned-spacer" />}
              {residentDrawerShown && <ResidentsDrawer
                entries={visibleResidentEntries}
                live={residentEntries.length}
                loopFeedback={residentLoopFeedback}
                onLoopFeedbackChange={updateResidentLoopFeedback}
                profiles={residentProfiles}
                pinned={residentDrawerPinned}
                selectedId={residentDrawerSelected}
                onSelect={setResidentDrawerSelected}
                onOpen={openResidentDetail}
                onClose={closeResidentDrawer}
                onPinnedChange={setResidentDrawerPinned}
                launcher={residentLauncher}
                onOpenLaunch={openResidentLaunch}
                onManage={() => navigate({ page: "residents" })}
                focusRequest={residentCardFocus}
                onFocusRequestHandled={() => setResidentCardFocus(null)}
                reviews={pendingReviews}
                onOpenReview={openResidentReview}
              />}
            </div>
          );
        })()}
        {/* The edge tab: the drawer's handle on the window's right edge while it is closed. */}
        {residentsInDrawer && !residentDrawerShown && (
          <ResidentsEdgeTab
            live={residentEntries.length}
            needsYou={residentEntries.some(residentEntryAmber)}
            working={residentEntries.some((entry) => entry.session && stateDisplay(entry.session).tone === "working")}
            onOpen={() => showResidentDrawer()}
          />
        )}

        {filesSession && (
          <FileWindow
            session={filesSession}
            controller={files}
            fileCommentThreads={fileCommentThreads}
            fileCommentReviews={fileCommentReviews}
            fileCommentsLoaded={hasSnapshot}
            fileLineRequest={fileLineRequest}
            fileCommentRequest={fileCommentRequest}
            onClose={closeFiles}
          />
        )}

        {filePickerSession && (
          <FilePicker
            session={filePickerSession}
            controller={files}
            onClose={closeFilePicker}
            onChoose={(path) => {
              files.select(filePickerSession.id, path);
              closeFilePicker();
              if (layout === "board") setBoardOpen(true);
              requestFilesTab(filePickerSession.id);
            }}
          />
        )}

        {resetSession && (
          <ResetModal
            session={resetSession}
            unsavedFiles={Object.values(files.sessions[resetSession.id]?.buffers ?? {}).filter(
              (buffer) => buffer.saveState !== "saved" && buffer.saveState !== "readonly",
            ).length}
            onReset={() => onSessionReset(resetSession.id)}
            onClose={() => setResetSessionId(null)}
          />
        )}

        {killSession && (
          <KillModal
            session={killSession}
            onKilled={() => onKilled(killSession.id)}
            // Offered only where there is something to complete, so the dialog never
            // points at a door that opens on "nothing to mark done".
            onComplete={
              killSession.task ? () => setCompleteSessionId(killSession.id) : undefined
            }
            onClose={closeKill}
          />
        )}

        {requeueSession && (
          <RequeueModal
            session={requeueSession}
            onSent={() => setRequeueSentFor(requeueSession)}
            onRequeued={() => onKilled(requeueSession.id)}
            onClose={closeRequeue}
          />
        )}

        {/* Not while something is starting. A dispatch that has been accepted but has not
            bound its session yet is already drawn as a placeholder in the fleet below, and
            this screen would sit directly over it saying the opposite - "No agent sessions
            detected", telling the operator to go start one by hand in the seconds after they
            asked for exactly that. `layoutHasContent` counts these tasks so the layout holding
            the placeholder remains mounted even when there are no sessions yet. */}
        {sessions.length === 0 && !hasHistory && pluginBoard === null &&
          !(residentDrawerShown && residentEntries.length > 0) &&
          (layout !== "board" || restoringSessions.length === 0) &&
          dispatchingTasks.length === 0 &&
          failedLaunchTiles === 0 && (
          hasSnapshot ? (
            <div className="empty">
              <p className="empty-title">No agent sessions detected</p>
              {/* Names the harnesses off the union, not by hand: an operator running an
                  agent this build can discover but this sentence never mentioned would
                  read it as "that one isn't supported" and stop looking. */}
              <p className="empty-sub">
                Start a {agentList(visibleAgentTypes(resolveFeatureFlag(GEMINI_INTEGRATION_FLAG_ID, featureFlags)))} session in a terminal pane and it will appear
                here.
              </p>
              {noRepositories && (
                <FirstRunFleetActions
                  onDispatch={openDispatch}
                  onSetUpRepositories={openRepositorySetup}
                  onRepositoriesFound={refreshSetupReading}
                />
              )}
              {/* The stream can be reconnecting behind this screen, which looks identical to
                  "nothing is running" - so the way out of a stale view is printed here rather
                  than left for the operator to guess. */}
              <p className="empty-sub empty-hint">
                Already running one? Press <kbd>⌘R</kbd> or <kbd>Ctrl+R</kbd> to refresh.
              </p>
            </div>
          ) : (
            // Before the first snapshot lands, "No agent sessions detected" is not a fact -
            // it is a guess dressed as one, and on a cold daemon or a slow disk it can sit on
            // screen long enough to read as the fleet genuinely having nothing, or as the app
            // having failed to start, rather than as data still arriving. `workflowCommandFact`
            // already draws this exact line for the Library shelves ("Not configured" vs
            // "waiting for the daemon"); this is the same distinction for the page that reads
            // it first.
            <div className="empty" role="status" aria-label="Loading sessions">
              <span className="empty-spinner" aria-hidden="true" />
              <p className="empty-title">Waiting for the daemon…</p>
              <p className="empty-sub">The fleet's session list has not arrived yet.</p>
            </div>
          )
        )}

        {/* Backlog and drawer matches also count as results. */}
        {filterableSessionCount > 0 && !layoutHasContent && !drawerHasMatches && (
          <div className="empty">
            <p className="empty-title">Nothing matches "{filter}"</p>
            <p className="empty-sub">
              No {layout === "board" ? "session row or backlog task" : "session"} matches that
              search.{" "}
              <Tooltip label="Clear the filter">
                <button className="link-btn" onClick={() => setFilter("")}>
                  Clear the filter
                </button>
              </Tooltip>{" "}
              to see all {filterableSessionCount} {filterableSessionNoun}.
            </p>
          </div>
        )}

              </>
            );
            if (!workStreamsOn) return fleetBody;
            return (
              <div className="fleet-ws-shell">
                <WorkStreamRail
                  activeFilter={activeWorkStreamFilter}
                  openStreams={workStreamsCatalogue.openStreams}
                  defaultCounts={workStreamsCatalogue.defaultCounts}
                  totals={workStreamsCatalogue.totals}
                  totalSessions={sessions.length}
                  totalNeedsYou={needYou}
                  offPageNeedsYou={workStreamsCatalogue.offPageNeedsYou}
                  hasMoreOpen={workStreamsCatalogue.hasMoreOpen}
                  loadingMoreOpen={workStreamsCatalogue.loadingMoreOpen}
                  openLoadError={workStreamsCatalogue.openLoadError}
                  onSelectFilter={selectFleetWorkStreamFilter}
                  onOpenNew={() => setWsFormModal({ mode: "create" })}
                  onOpenManage={() => navigate({ page: "work-streams" })}
                  onLoadMoreOpen={() => void workStreamsCatalogue.loadMoreOpen()}
                  onLoadAllOpen={() => void workStreamsCatalogue.loadAllOpen()}
                />
                <div className="fleet-ws-main">{fleetBody}</div>
              </div>
            );
          })()}
          overlays={(
            <>
              {workStreamsOn && wsFormModal && (
                <WorkStreamFormModal
                  stream={wsFormModal.mode === "edit" ? wsFormModal.stream : null}
                  onSaved={() => setWsFormModal(null)}
                  onClose={() => setWsFormModal(null)}
                />
              )}
              {workStreamsOn && wsDeleteModal && (
                <WorkStreamDeleteModal
                  stream={wsDeleteModal}
                  onDeleted={() => setWsDeleteModal(null)}
                  onMarkCompleteInstead={(stream) => {
                    setWsDeleteModal(null);
                    setWsCompleteModal(stream);
                  }}
                  onOpenReference={(ref, stream) => {
                    setWsDeleteModal(null);
                    if (ref.kind === "schedule") {
                      setReportOpen(false);
                      closeDispatch();
                      setMissionsTarget({
                        scheduleId: ref.id,
                        occurrenceId: null,
                        scheduledFor: null,
                        ...(ref.state === "archived"
                          ? { initialFilter: "archived" }
                          : { initialEdit: true, initialFocusWorkStream: true }),
                      });
                      setMissionsOpen(true);
                      return;
                    }
                    if (ref.kind === "task_source") {
                      setTaskSourceReassignHighlight({
                        sourceId: ref.id,
                        streamId: stream.id,
                        streamName: stream.name,
                      });
                      navigate({ page: "settings", category: "task-sources" });
                      setSettingsJump((prev) => ({
                        anchor: `task-sources/source:${ref.id}`,
                        nonce: (prev?.nonce ?? 0) + 1,
                      }));
                    }
                  }}
                  onClose={() => setWsDeleteModal(null)}
                />
              )}
              {workStreamsOn && wsCompleteModal && (
                <WorkStreamCompleteModal
                  stream={wsCompleteModal}
                  onCompleted={() => setWsCompleteModal(null)}
                  onClose={() => setWsCompleteModal(null)}
                />
              )}
              {workStreamsOn && (
                <WorkStreamMovePicker
                  open={wsMovePicker !== null}
                  anchor={wsMovePicker?.anchor ?? null}
                  taskCount={wsMovePicker?.taskIds.length ?? 0}
                  currentStreamId={wsMovePicker?.currentStreamId ?? null}
                  openStreams={workStreamsCatalogue.openStreams}
                  totals={workStreamsCatalogue.totals}
                  hasMoreOpen={workStreamsCatalogue.hasMoreOpen}
                  loadingMoreOpen={workStreamsCatalogue.loadingMoreOpen}
                  openLoadError={workStreamsCatalogue.openLoadError}
                  busy={wsMoveBusy}
                  error={wsMoveError}
                  onLoadMoreOpen={() => void workStreamsCatalogue.loadMoreOpen()}
                  onClose={() => {
                    if (wsMoveBusy) return;
                    setWsMovePicker(null);
                    setWsMoveError(null);
                  }}
                  onSelect={(targetStreamId) => {
                    if (!wsMovePicker || wsMoveBusy) return;
                    const ids = wsMovePicker.taskIds;
                    setWsMoveBusy(true);
                    setWsMoveError(null);
                    const run =
                      ids.length === 1
                        ? api.updateTask(ids[0]!, { workStreamId: targetStreamId })
                        : api.bulkUpdateTasks({ taskIds: ids, set: { workStreamId: targetStreamId } });
                    void run.then((res) => {
                      setWsMoveBusy(false);
                      if (!res.ok) {
                        setWsMoveError(res.error ?? "Could not move task to that work stream.");
                        return;
                      }
                      setWsMovePicker(null);
                    });
                  }}
                />
              )}
              {workStreamsOn && workStreamNotices.length > 0 && (
                <WorkStreamNotices
                  notices={workStreamNotices}
                  onDismiss={dismissWorkStreamNotice}
                  onFilterStream={(streamId) => selectFleetWorkStreamFilter(streamId)}
                  onViewCompleted={() =>
                    navigate({ page: "work-streams", section: "completed" })
                  }
                />
              )}
              {/* In the slot every page shares: Restart offers it from the
                  Residents page and the dock as well as the fleet. */}
              {completeSession && (
                <CompleteModal
                  session={completeSession}
                  tasks={tasks}
                  tourOutcome={
                    completeSession.task?.id === seeWorkTourTaskId ? "Tour demo" : undefined
                  }
                  lead={restartPrompt?.sessionId === completeSession.id
                    ? restartPrompt.sameProfile
                      ? "Restart ended this session's run and is starting a replacement. You can complete this session now or leave it open and complete it later from its resident banner."
                      : "Restart ended this session's run and is moving the resident to its new profile revision. This session stays open: complete it now, or cancel to keep it - its band keeps this offer."
                    : undefined}
                  resident={completeResident}
                  onCompleted={() => { episodeHistory.refresh(); onKilled(completeSession.id); }}
                  onClose={closeComplete}
                />
              )}
              {/* The everything-palette lives in the slot every page shares, because it
                  indexes every page: it opens over the fleet, the Library, a run reader and
                  Settings alike, and a row's navigation must not unmount the surface that
                  performed it. */}
              <Palette
                open={paletteOpen}
                onClose={() => setPaletteOpen(false)}
                onActivate={onPaletteActivate}
                stores={paletteStores}
              />

              {/* Centered What's new deck: sits behind any active tour, tour picker, or higher-priority
                  dialog, surfacing automatically once that layer closes. */}
              {route.page === "fleet"
                && whatsNew.length > 0
                && !tourPickerOpen
                && !activeTour
                && !nonWhatsNewOverlayOpen && (
                  <WhatsNew
                    cards={whatsNew}
                    shortcutsReady={connected && hasSnapshot}
                    canOpenShortcut={canOpenCardShortcut}
                    onAcknowledged={(card, category) => {
                      removeWhatsNewCard(card.id);
                      if (category && canOpenCardShortcut(card, category)) navigate({ page: "settings", category });
                    }}
                    onAcknowledgedAll={removeWhatsNewCards}
                  />
                )}

              <OperatorNamePrompt pending={namePromptPending && !activeTour && !tourPickerOpen
                && overlays.openEntries.every((entry) => entry.id === OVERLAY_IDS.operatorName || entry.id === OVERLAY_IDS.whatsNew)} />
              {tourPickerOpen && (
                <TourPicker entries={catalog} featuredId={tourPickerFeatured} enabled={showToursOnStartup}
                  hydrated={tourPreferenceHydrated} saving={tourPreferenceSaving}
                  saveError={tourPreferenceError} onSave={saveTourPreference}
                  onStart={startPickerTour} onClose={closeTourPicker} />
              )}

              {/* One overlay slot for one active tour, whichever tour is running. */}
              {activeTourBinding && (
                <OverlayRegistration id={OVERLAY_IDS.tour}>
                  {(isTop) => activeTourBinding.mount({ isTop, onFinish: finishTour })}
                </OverlayRegistration>
              )}

              {inbox && (
                <AttentionInbox
                  voiceFill={inboxClient && voiceInbox ? { client: inboxClient, instance: voiceInbox } : undefined}
                  fold={attention}
                  focusSessionId={inbox.focusSessionId}
                  dialogTarget={inbox.dialogTarget}
                  {...(inbox.focusItemId ? { focusItemId: inbox.focusItemId } : {})}
                  {...(inbox.focusEntryKey ? { focusEntryKey: inbox.focusEntryKey } : {})}
                  sessionTargeted={inboxRules && inbox.sessionTargeted === true}
                  titleBar={inboxRules}
                  snoozed={snoozed}
                  onDismiss={attentionDismissals.dismiss}
                  onClose={() => setInbox(null)}
                  onOpenEnsemble={openEnsembleRun}
                  onOpenSession={(sessionId) => {
                    if (sessionId === copilotSession?.id) openCopilotConsole();
                    else focusSession(sessionId);
                  }}
                  runSessionFor={(review) => cardRunSession(review, workflowRuns, streamSessions, tasks)}
                  onOpenWorktreeSettings={() => openSettingsAnchor("worktrees", worktreesSplitView ? WORKTREE_CLEANUP_ANCHOR : "worktrees/automatic-cleanup")}
                  onOpenPipelineCommission={openPipelineCommission}
                  onShowLaunchFailure={showLaunchFailure}
                  onComplete={setCompleteSessionId}
                  onReplyBox={noteInboxReplyBox}
                  reports={reportControls}
                  replies={repliesOn ? replyControls : undefined}
                  replyDeliveryFailures={repliesOn ? voiceReplyDeliveryFailures : []}
                  onDismissReplyDeliveryFailure={
                    repliesOn
                      ? async (id) => {
                          const outcome = await api.dismissVoiceReplyFailure(id);
                          return outcome.ok ? null : outcome.error ?? "Could not dismiss that notice";
                        }
                      : undefined
                  }
                  liveSessionIds={new Set(streamSessions.map((session) => session.id))}
                  held={attentionHeld}
                  pinned={pinnedBand}
                  files={files}
                  // The question stays pending; "to answer" brings the operator back to decide.
                  onOpenPath={openSessionPathOnFleet}
                  rules={inboxRules ? inboxRulesControls : undefined}
                  workflowRules={workflowInbox ? inboxRulesControls : undefined}
                  systemAlerts={systemAlertsOn ? systemAlertControls : undefined}
                  initialView={inbox.restoreView ?? null}
                  onOpenInboxSettings={openInboxSettings}
                />
              )}
              {/* Open report: an agent report's attached document, from its stored copy. Opened from
                  an inbox card or a conversation entry, so it sits over either. */}
              {documentReport && (
                <ReportDocumentReader archivesRevision={archivesRevision} report={documentReport} onClose={() => setDocumentReport(null)} />
              )}

              {modalSession && (modalReviews.length > 0 || modalDialog) && (
                <ReviewModal
                  session={modalSession}
                  focusQuestion={openVoiceQuestion}
                  onQuestionFocused={consumeVoiceQuestion}
                  reviews={modalReviews}
                  dialog={modalDialog}
                  onClose={() => {
                    delete document.documentElement.dataset.mcTourReview;
                    setReviewSessionId(null);
                  }}
                  // "Chat about it": the conversation is the next stop, so close the modal even
                  // with other reviews still pending, and land in the session's message box.
                  onMovedToChat={(sessionId) => {
                    delete document.documentElement.dataset.mcTourReview;
                    setReviewSessionId(null);
                    focusSession(sessionId);
                    requestComposerFocus(sessionId);
                  }}
                  files={files}
                  // The review stays pending; "to review" brings the operator back to decide.
                  // Fleet-aware, like the Inbox: the modal also opens over Sitrep and other pages,
                  // and a Fleet filter could otherwise hide the session the file opens in.
                  onOpenPath={openSessionPathOnFleet}
                />
              )}

              <ProductIssueLayer open={feedbackOpen} onClose={closeFeedback} />

              {reportOpen && (
                <ReportPanel
                  sessionTransfers={sessionTransfers}
                  sessions={sessions}
                  tasks={tasks}
                  backlogPlan={foreman.backlogPlan}
                  backlogTrust={backlogTrust}
                  onManageTrust={openForemanTrust}
                  onClose={() => setReportOpen(false)}
                  onOpenReviews={(id) => {
                    setReportOpen(false);
                    setReviewSessionId(id);
                  }}
                  onEditTask={(id) => {
                    setReportOpen(false);
                    openTaskEditor(id);
                  }}
                  onOpenSchedule={onOpenSchedule}
                  scheduleNameById={scheduleNameById}
                />
              )}

              {missionsOpen && (
                <RecurringMissionsPanel
                  schedules={schedules}
                  workflowSummaries={workflowSummaries}
                  workStreams={workStreamsPickerContext}
                  connected={connected}
                  hasSnapshot={hasSnapshot}
                  initialScheduleId={missionsTarget?.scheduleId ?? null}
                  initialOccurrenceId={missionsTarget?.occurrenceId ?? null}
                  initialScheduledFor={missionsTarget?.scheduledFor ?? null}
                  initialFilter={missionsTarget?.initialFilter ?? "all"}
                  initialEdit={missionsTarget?.initialEdit === true}
                  initialFocusWorkStream={missionsTarget?.initialFocusWorkStream === true}
                  onViewWorkStream={() => {
                    closeMissions();
                    navigate({ page: "work-streams", section: "completed" });
                  }}
                  onClose={closeMissions}
                  onOpenTask={(taskId) => {
                    const task = tasks.find((candidate) => candidate.id === taskId);
                    if (!task) return;
                    if (task.status === "backlog") {
                      closeMissions();
                      openTaskEditor(taskId);
                      return;
                    }
                    const liveSession = task.sessionId
                      ? sessions.find((session) => session.id === task.sessionId)
                      : null;
                    if (liveSession) {
                      closeMissions();
                      navigate({ page: "fleet" });
                      setFilter("");
                      setSelectedId(liveSession.id);
                      if (layout === "board") setBoardOpen(true);
                      return;
                    }
                    if (task.outcomeUrl) {
                      window.open(task.outcomeUrl, "_blank", "noopener");
                    }
                  }}
                  // History renders a generated-task link as clickable only when it leads
                  // somewhere - a live backlog task to edit, a live bound session to focus,
                  // or an outcome URL to open. A finished task with none of those has no live
                  // surface (its result is already in the occurrence audit), so this returns
                  // a reason and the link is shown disabled with that explanation rather than
                  // as a dead click. Kept in lockstep with onOpenTask above.
                  resolveTaskLink={(taskId) => {
                    const task = tasks.find((candidate) => candidate.id === taskId);
                    if (!task) return { openable: false, blockedReason: "This task no longer exists." };
                    if (task.status === "backlog") return { openable: true, blockedReason: null };
                    if (task.sessionId && sessions.some((s) => s.id === task.sessionId)) {
                      return { openable: true, blockedReason: null };
                    }
                    if (task.outcomeUrl) return { openable: true, blockedReason: null };
                    return {
                      openable: false,
                      blockedReason: "This task has finished; its outcome is shown in the audit here.",
                    };
                  }}
                />
              )}

              {digest && (
                <AwayDigestCard
                  digest={digest}
                  onDismiss={dismissDigest}
                  onShown={digestShown}
                  onOpenReport={() => {
                    dismissDigest();
                    setReportOpen(true);
                  }}
                  {...(achievementsOn
                    ? {
                        onOpenAchievements: () => {
                          dismissDigest();
                          navigate({ page: "achievements" });
                        },
                      }
                    : {})}
                />
              )}

              {/* Unlocks celebrated in the app: the ribbon under the title bar, or a level-up or
                  summary dialog. Never while a spoken reply plays, push-to-talk is held, Away
                  mode is on, a tour runs or the digest card is open. */}
              {achievementsFlag && !standalone && (
                <AchievementCelebrations
                  voice={voice}
                  away={away === null ? null : away.away}
                  localTourActive={activeTour !== null}
                  digestShowing={digest !== null}
                  onOpenTrack={(item) => navigate(item ? { page: "achievements", item } : { page: "achievements" })}
                />
              )}

              <WorkflowBindingDialogHost
                target={workflowBindingTarget}
                sessions={sessions}
                workflows={workflowSummaries}
                foremanEnabled={foreman.config?.enabled ?? false}
                promptedWrapupEnabled={foreman.config?.wrapupTriggers.includes("prompted") ?? false}
                workflowBindingBySession={workflowBindingBySession}
                workflowRunsBySession={workflowRunsBySession}
                onClose={() => setWorkflowBindingTarget(null)}
                onRun={openWorkflowRun}
                onOpenReview={openSessionAsks}
              />
            </>
          )}
        />

        {/* The dirty-draft gate, outside the page slots because it is raised by LEAVING one:
            back/forward can fire it while the Workflows page is already unmounting, and a
            dialog rendered inside that page would have gone with it. */}
        {pendingRoute && (
          <WorkflowConfirmModal
            request={{
              title: "Leave with unsaved changes",
              body:
                "The workflow, Persona or resident profile open in the editor has changes that have not been "
                + "saved. Leaving this page discards them.",
              confirmLabel: "Discard and leave",
              confirmHint: "Throw the unsaved edits away and go to the page you asked for",
              danger: true,
              onConfirm: confirmPending,
            }}
            onClose={cancelPending}
          />
        )}
        {reportingLaunchFailure && (
          <ReportLaunchFailureDialog
            task={reportingLaunchFailure}
            onClose={() => setReportingLaunchFailure(null)}
          />
        )}
        <LaunchFailureToasts
          tasks={tasks}
          ready={hasSnapshot}
          onShow={showLaunchFailure}
          onReport={setReportingLaunchFailure}
        />
        {copilotOn && (
          <>
            <CopilotConsole
              session={copilotSession}
              run={copilotRun}
              sidekick={copilotSidekick}
              onOpenSettings={() => navigate(copilotRun
                ? { page: "residents", profileId: copilotRun.profileId }
                : { page: "residents" })}
            />
            <CopilotHighlight />
          </>
        )}
        <VoiceIndicator id="floating" />
        <VoiceIndicator id="status-line" />
        {connected && hasSnapshot && speakerOverlayOn && voice && <SpeakerOverlay key={voice.modeVersion?.source} voice={voice}
          daemonClockSample={daemonClockSample} />}
        </>}
        <PluginBackground pages={pluginBackgrounds} host={pluginHost} />
        <DispatchLayer
          opening={dispatchOpening}
          formClient={!activeTour && !dispatchRefusal && (!dispatchRequest || (dispatchRequest.kind === "new" && !dispatchRequest.followUp))
            && (!overlays.anyOpen || overlays.onlyOpen(OVERLAY_IDS.dispatch)) ? formClient : undefined}
          onVoiceOpen={openDispatch}
          suspended={standalone}
          repairFollowUpId={dispatchRequest?.kind === "repair-follow-up" ? dispatchRequest.followUp.id : undefined}
          tasks={tasks}
          sessions={sessions}
          personas={personas}
          workflowSummaries={workflowSummaries}
          foremanEnabled={foreman.config?.enabled ?? false}
          backlogTrust={backlogTrust}
          harnessesRevision={harnessesRevision}
          stackingDefault={settingsStatus?.shipping.stacking}
          pipelinesRevision={
            settingsStatus?.pipelines.observedRepoKeys
              ? JSON.stringify({
                  repos: settingsStatus.pipelines.observedRepoKeys,
                  launchRuntime: settingsStatus.pipelines.launchRuntime ?? null,
                })
              : `count:${settingsStatus?.pipelines.observing ?? 0}`
          }
          onClose={closeDispatchOpening}
          onOpenSchedule={onOpenSchedule}
          onOpenLaunchFix={fix => {
            if (followUpRequest?.followUp) requestDispatch({ kind: "repair-follow-up", followUp: followUpRequest.followUp });
            openLaunchFix(fix);
          }}
          onOpenEnvironmentFix={check => {
            if (followUpRequest?.followUp) requestDispatch({ kind: "repair-follow-up", followUp: followUpRequest.followUp });
            openEnvironmentFix(check);
          }}
          onOpenRepositorySetup={() => {
            if (followUpRequest?.followUp) requestDispatch({ kind: "repair-follow-up", followUp: followUpRequest.followUp });
            openRepositorySetup();
          }}
          onEnsembleLaunched={openEnsembleRun}
          residentProfiles={residentProfiles}
          onEditResidentProfile={(profileId) =>
            navigate(profileId ? { page: "residents", profileId } : { page: "residents" })}
          workStreams={dispatchWorkStreams}
        />
      </div>
      </TourTargetHost>
      </ResidentRestartPromptContext.Provider>
      </LaunchFailureProvider>
      </InboxReplyBoxesContext.Provider>
      </VoiceRosterContext.Provider>
      </WakeWordHintContext.Provider>
      </VoiceAnswersContext.Provider>
      </VoiceWindowProvider>
      </LiveSessionsContext.Provider>
      </ResidentNamesContext.Provider>
      </AttentionDismissalsContext.Provider>
      </CleanupResults>
      </CleanupSnoozesContext.Provider>
      </CleanupContext.Provider>
      </PausedResidentsContext.Provider>
      </UnstartedWorkflowsContext.Provider>
      </HeldSessionsContext.Provider>
      </FleetPauseContext.Provider>
      </ModelCatalogProvider>
      </RepoCloneRevisionContext.Provider>
      </ShapingRunAllProvider>
      </ShaperSignInProvider>
      </FeatureFlagsContext.Provider>
    </OverlayHost>
  );
}

/** A launch failure can be terminal, or safely returned to Backlog with its reason. */
function taskLaunchStopped(task: Task | null): boolean {
  return Boolean(
    task &&
      (task.status === "failed" ||
        task.status === "cancelled" ||
        (task.status === "backlog" && task.error !== null)),
  );
}

function summarize(sessions: Session[]): { attention: number; working: number } {
  let attention = 0;
  let working = 0;
  for (const s of sessions) {
    const tone = stateDisplay(s).tone;
    if (tone === "attention") attention++;
    // A frozen agent keeps its column but is not working; the title bar's count says so.
    else if (tone === "working" && !isFrozen(s)) working++;
  }
  return { attention, working };
}
