import {
  Activity,
  ArrowLeft,
  ArrowRight,
  AudioWaveform,
  Bot,
  CheckCircle2,
  Compass,
  Cpu,
  DollarSign,
  FilePenLine,
  Flag,
  GitBranch,
  GitPullRequestArrow,
  HardDrive,
  Inbox,
  Keyboard,
  Layers,
  LayoutGrid,
  ListOrdered,
  Mail,
  Play,
  Plus,
  Puzzle,
  Rocket,
  RotateCcw,
  Search,
  SearchCode,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trophy,
  Wand2,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import { FeatureFlagsPanel } from "./FeatureFlagsPanel.tsx";
import { Icon } from "./Icon.tsx";
import type { FeatureFlagsSettings } from "../useFeatureFlagsSettings.ts";
import { FeatureFlagsContext } from "../useFeatureFlag.ts";
import { TaskShapingPanel } from "./TaskShapingPanel.tsx";
import { ReportsSettingsPanel } from "./ReportsSettingsPanel.tsx";
import { InboxSettingsPanel } from "./InboxSettingsPanel.tsx";
import { AchievementsSettingsPanel } from "./AchievementsSettingsPanel.tsx";
import type { ReportMute } from "@shared/reports.ts";
import type { ReplyMute } from "@shared/voice-replies.ts";
import { ListeningModeRow, VoiceSettingsPanel } from "./VoiceSettingsPanel.tsx";
import { SpeechPlaybackRow } from "./SpokenReplies.tsx";
import { SavedPracticePreferences, VoiceActivation } from "./VoiceActivation.tsx";
import type { VoiceConfigState } from "../useVoiceConfig.ts";
import { VOICE_FLAG, type VoiceState } from "@shared/voice.ts";
import { resolveFeatureFlag } from "@shared/feature-flags.ts";
import type { ResidentProfile } from "@shared/residents.ts";

const NO_SESSIONS: readonly Session[] = [];
const NO_RESIDENT_PROFILES: readonly ResidentProfile[] = [];
const NO_TASKS: readonly Task[] = [];
import type { ShapingSettings } from "../useShapingSettings.ts";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { PauseControlsPanel } from "./PauseControlsPanel.tsx";
import { KeyboardPanel } from "./KeyboardPanel.tsx";
import { SkillsPanel, skillsPanelScope } from "./SkillsPanel.tsx";
import { useSkills } from "../useSkills.ts";
import { useInspector } from "../useInspector.ts";
import { ForemanSettingsPanel } from "./ForemanSettingsPanel.tsx";
import { CostSettingsPanel } from "./CostSettingsPanel.tsx";
import { CostTabs } from "./cost/CostTabs.tsx";
import type { CostView } from "../lib/cost-view.ts";
import { TelemetrySettingsPanel } from "./TelemetrySettingsPanel.tsx";
import { useTelemetry } from "../useTelemetry.ts";
import { RestoreSettingsPanel } from "./RestoreSettingsPanel.tsx";
import { StorageSettingsPanel } from "./StorageSettingsPanel.tsx";
import { InspectorSettingsPanel } from "./InspectorSettingsPanel.tsx";
import { LlmSettingsPanel } from "./LlmSettingsPanel.tsx";
import { ShippingSettingsPanel } from "./ShippingSettingsPanel.tsx";
import { useShipping } from "../useShipping.ts";
import { HarnessesPanel } from "./HarnessesPanel.tsx";
import { WorktreeSettingsPanel } from "./WorktreeSettingsPanel.tsx";
import { WorktreesSplitView } from "./worktrees/WorktreesSplitView.tsx";
import { TaskSourcesPanel, type TaskSourceReassignHighlight } from "./TaskSourcesPanel.tsx";
import type { WorkStreamsPickerContext } from "./work-streams/WorkStreamCombobox.tsx";
import { StandingInstructionsPanel } from "./StandingInstructionsPanel.tsx";
import { ConductorPanel } from "./ConductorPanel.tsx";
import { TrustPanel } from "./TrustPanel.tsx";
import { checksArmedReading } from "../lib/trust.ts";
import { WorkflowSettingsPanel } from "./WorkflowSettingsPanel.tsx";
import { TaskSettingsPanel } from "./TaskSettingsPanel.tsx";
import { useWorkflowSettings } from "../useWorkflowSettings.ts";
import type { WorkflowRunFilters } from "../workflows/useWorkflowRoute.ts";
import { ResidentPlacementPanel } from "./ResidentPlacementPanel.tsx";
import { BlockedPlacementPanel } from "./BlockedPlacementPanel.tsx";
import { LayoutPanel } from "./LayoutPanel.tsx";
import { ConversationViewPanel } from "./ConversationViewPanel.tsx";
import { BoardCardPanel } from "./BoardCardPanel.tsx";
import { TopbarPanel } from "./TopbarPanel.tsx";
import { AppearancePanel } from "./AppearancePanel.tsx";
import { DisplaySettingsPanel } from "./DisplaySettingsPanel.tsx";
import { UpdateSettingsPanel } from "./UpdateSettingsPanel.tsx";
import { BackgroundServicePanel } from "./BackgroundServicePanel.tsx";
import { DispatchSettingsPanel } from "./DispatchSettingsPanel.tsx";
import { COST_DASHBOARD_FLAG_ID, DISPLAY_SETTINGS_HUB_FLAG_ID, SETUP_TOURS_FLAG_ID, WORKTREES_SPLIT_VIEW_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { SetupTabs } from "./SetupTabs.tsx";
import type { TourCatalogEntry } from "../tour/catalog.ts";
import { SetupPanel } from "./SetupPanel.tsx";
import type { SetupChecksState } from "../useSetupChecks.ts";
import { useHarnesses } from "../useHarnesses.ts";
import { useWorktrees } from "../useWorktrees.ts";
import { useTaskSources } from "../useTaskSources.ts";
import { useStandingInstructions } from "../useStandingInstructions.ts";
import { useConductor } from "../useConductor.ts";
import { formatChord, useKeybindingHints, useKeybindings } from "../lib/keybindings.ts";
import type { LayoutMode } from "../lib/layout.ts";
import type { ForemanState } from "../useForeman.ts";
import type { CostState } from "../useCost.ts";
import type { LlmState } from "../useLlm.ts";
import type { Session, SettingsStatus, Task } from "@shared/types.ts";
import type { StorageHealth } from "@shared/storage-health.ts";
import type { WorkflowSummary } from "@shared/workflow.ts";
import { repoAllowlisted } from "@shared/allowlist.ts";
import {
  SETTINGS_CATEGORIES,
  SETTINGS_GROUPS,
  SETTINGS_SCOPES,
  DEFAULT_SETTINGS_CATEGORY,
  settingsCategoryAvailable,
  settingsCategory,
  type SettingsCategoryId,
} from "../lib/settings-registry.ts";
import { inboxSettingsHubDrawn } from "../lib/inbox-settings-sections.ts";
import { settingsRailDot, storageDotTone, type SettingsDotTone } from "../lib/settings-dots.ts";
import { NO_UI_PLUGIN_SCREENS, type UiPluginScreens, type UiPluginView } from "@shared/ui-plugins.ts";
import { NO_UI_PLUGINS } from "../lib/ui-plugins.ts";
import { PluginsPanel } from "./PluginsPanel.tsx";
import { Tooltip } from "./Tooltip.tsx";
import type { TourId } from "../tour/contracts.ts";
import { availableTourEntries } from "../tour/entries.ts";
import { useTourTargetRef } from "../tour/target-context.tsx";

/** Stable per-tab id, so the pane can name its tab as its `aria-labelledby` label. */
function tabDomId(id: SettingsCategoryId): string {
  return `settings-tab-${id}`;
}

/** One uniform Lucide chrome icon per settings category, mapped here so shared/ stays pure data. */
const SETTINGS_CATEGORY_ICONS: Record<SettingsCategoryId, LucideIcon> = {
  display: LayoutGrid,
  keyboard: Keyboard,
  dispatch: Plus,
  setup: CheckCircle2,
  "feature-flags": Flag,
  harnesses: SlidersHorizontal,
  tasks: Layers,
  "task-shaping": Sparkles,
  worktrees: GitBranch,
  skills: Wand2,
  plugins: Puzzle,
  "standing-instructions": FilePenLine,
  reports: Mail,
  achievements: Trophy,
  inbox: Inbox,
  voice: AudioWaveform,
  cost: DollarSign,
  telemetry: Activity,
  storage: HardDrive,
  restore: RotateCcw,
  foreman: Bot,
  workflows: Workflow,
  "task-sources": GitPullRequestArrow,
  conductor: ListOrdered,
  models: Cpu,
  inspector: SearchCode,
  shipping: Rocket,
  trust: ShieldCheck,
};

/**
 * How long the `settings-flash` class stays on a deep-linked control - the full length of
 * its CSS animation (two 1.6s passes), matched here so the class is not stripped mid-fade.
 */
const FLASH_MS = 3200;

/**
 * How long a deep link waits for its control to appear before giving up on it.
 *
 * A panel that fetches its config renders its fields only after the read returns, so an
 * anchor arriving from off the page is routinely asked for before it exists. Generous enough
 * to cover a slow local round trip, short enough that a control this build simply does not
 * render stops being watched for.
 */
const ANCHOR_WAIT_MS = 5000;

/** How far this category reaches, as the badge the rail and the panel head carry. */
function ScopeBadge({ scope }: { scope: keyof typeof SETTINGS_SCOPES }): React.JSX.Element {
  const { label, hint } = SETTINGS_SCOPES[scope];
  return (
    <Tooltip label={hint}>
      <span className={`settings-scope settings-scope-${scope}`}>{label}</span>
    </Tooltip>
  );
}

/** What one rail dot means, for the title and screen-reader label the colour alone can't. */
function dotLabel(
  tone: SettingsDotTone,
  status: SettingsStatus | null,
  /**
   * Which row the dot sits on. Needed because `armed` stopped meaning one thing when Trust
   * gained the check-execution input: a Trust dot can now be amber with YOLO switched off
   * entirely, and the tone alone cannot tell you which of the two lit it. Without this, a
   * screen reader announced "YOLO mode is armed" on a fleet where YOLO was off and the real
   * cause was a workflow that may execute branch code - the one reading a sighted operator
   * gets from the panel and a blind one could not.
   */
  category: SettingsCategoryId,
): string {
  switch (tone) {
    case "live": {
      // `live` now belongs to two rows, so it switches on the category for `armed`'s
      // reason: without this, a screen reader announced the Inspector's sentence on the
      // Conductor row - a reading a sighted operator never gets.
      if (category === "conductor") {
        const n = status?.pipelines.observing ?? 0;
        return `Conductor pipelines are being read in ${n} ${n === 1 ? "repository" : "repositories"}`;
      }
      // Three rows now. The same reason as Conductor's: a screen reader announcing the
      // Inspector's sentence on the Telemetry row is a reading a sighted operator never gets.
      if (category === "telemetry") {
        return "Telemetry is being exported to a configured destination";
      }
      return "GitHub Inspector is live - reviews post to GitHub";
    }
    case "armed":
      if (category === "storage") return "Mission Control is near its storage limit";
      return category === "trust"
        ? "Trust needs a look - a repository grant is armed"
        : "YOLO mode is armed - clean pull requests may merge themselves";
    case "failing": {
      if (category === "storage") return "Storage needs attention: free space is low or a backup failed";
      if (category === "telemetry") {
        return "A telemetry destination stopped or is not getting through";
      }
      const n = status?.taskSources.failing ?? 0;
      return `${n} task source${n === 1 ? "" : "s"} failed their last sweep`;
    }
    case "neutral":
      return category === "telemetry"
        ? "A telemetry destination is waiting for network access"
        : "Waiting";
    case "foreman":
      return "Foreman is on";
  }
}

/**
 * The status dot at a rail item's trailing edge, or nothing when it has nothing to flag.
 *
 * Colour alone is not a signal a screen reader can hear, so `role="img"` plus an
 * `aria-label` names what it flags - which also folds the status into the tab's accessible
 * name ("Inspector, Inspector is live ..."). No native `title`: the house rule is one
 * tooltip mechanism, and this dot lives inside a button already carrying the category's
 * hover blurb, so a second bubble here would be a theme the stylesheet does not reach.
 */
function RailDot({
  tone,
  status,
  category,
}: {
  tone: SettingsDotTone | null;
  status: SettingsStatus | null;
  category: SettingsCategoryId;
}): React.JSX.Element | null {
  if (!tone) return null;
  return (
    <span
      className={`settings-dot settings-dot-${tone}`}
      role="img"
      aria-label={dotLabel(tone, status, category)}
    />
  );
}

/**
 * App settings, as a routed page (`#/settings/<category>`) rather than a modal.
 *
 * A two-pane surface at page width: a category rail on the left, the selected category's
 * panel on the right. Only the active category renders, so no setting is ever buried below
 * another - Skills is one click from open, not the tail of a scroll. The panels themselves
 * are unchanged; this component only arranges them and says which one is showing.
 *
 * The rail groups by BLAST RADIUS, from *This screen* down to *Leaves the machine*, and
 * every group carries a scope badge. Eleven flat peers said nothing about which settings
 * stay in this browser and which merge code under your GitHub account; the groups are that
 * sentence, drawn. Groups and their members both come from the registry
 * (`lib/settings-registry.ts`) - never from a list written out here - so a new category
 * cannot appear in the nav without declaring what it reaches.
 *
 * `LayoutPanel`, `AppearancePanel`, and `KeyboardPanel` are the page's local-only,
 * synchronous settings (localStorage). Skills is the one that leaves this machine: it
 * writes to the daemon, and through it to `~/.claude/skills`, so it is also the first that
 * can fail asynchronously. `SkillsPanel` owns that error path. `useSkills` lives here
 * rather than inside the Skills panel so the catalog keeps polling (and `pending` keeps
 * moving) while you're on another category.
 */
export function SettingsPage({
  category,
  onNavigate,
  onOpenRuns,
  onOpenPipelines,
  onLeave,
  foreman,
  cost,
  costView,
  onCostView,
  llm,
  setup,
  layout,
  onLayoutChange,
  settingsStatus,
  storageHealth = null,
  storageConfigRevision = 0,
  harnessesRevision = 0,
  worktreesRevision = 0,
  workflowSummaries = [],
  onOpenPalette,
  tours,
  onStartTour,
  onBrowseTours,
  onOpenForemanProfile,
  onOpenSessionIntent,
  onOpenSession,
  featureFlagsSettings,
  shapingSettings,
  uiPlugins = NO_UI_PLUGINS,
  uiPluginScreens = NO_UI_PLUGIN_SCREENS,
  reportMutes = [],
  replyMutes,
  voice = null,
  voiceConfig,
  sessions = NO_SESSIONS,
  residentProfiles = NO_RESIDENT_PROFILES,
  tasks = NO_TASKS,
  onReturnToPractice,
  onReturnToInbox,
  voiceNavigation,
  jump = null,
  workStreams,
  taskSourceReassignHighlight = null,
}: {
  /** Settings > Reports' muted agents, App's because the event stream holds them (`report_mutes`). */
  reportMutes?: readonly ReportMute[];
  /** Speakers whose voice Replies are muted; absent while `voice-inbox-replies` is off. */
  replyMutes?: readonly ReplyMute[];
  featureFlagsSettings?: FeatureFlagsSettings;
  /** Settings > Task shaping's state, App's because its confirmed config is the event stream's. */
  shapingSettings?: ShapingSettings;
  /** The operator's plugins from the event stream, empty while the `plugins` flag is off. */
  uiPlugins?: UiPluginView[];
  /** Which of their screens stand in for the built-in ones. */
  uiPluginScreens?: UiPluginScreens;
  /** `MissionState.voice`, which Settings > Voice's mode line and roster draw. */
  voice?: VoiceState | null;
  voiceConfig: VoiceConfigState;
  /** The live sessions, which Settings > Voice counts when no spoken name reaches them. */
  sessions?: readonly Session[];
  /** The live resident profiles, which name Settings > Voice's roster rows. */
  residentProfiles?: readonly ResidentProfile[];
  /** The task catalog, which Settings > Voice reads for agents that kept a practice name. */
  tasks?: readonly Task[];
  /** Which category is showing, from the route. The page holds no copy of it. */
  category: SettingsCategoryId;
  /** Move to another category - a hash navigation, so back/forward walk the categories. */
  onNavigate: (category: SettingsCategoryId) => void;
  /**
   * Leave the settings page for a Workflows run-list view, optionally filtered. Only the
   * Workflows panel's health tiles use it.
   *
   * Deliberately NOT part of `onNavigate`: that one is typed to `SettingsCategoryId`,
   * because every other navigation this page performs stays inside it. Widening it to carry
   * a destination that is not a settings category would make the type stop describing what
   * the rail can reach, so this is a second, honestly-typed prop instead.
   */
  onOpenRuns?: (filters: WorkflowRunFilters) => void;
  /**
   * Leave settings for the Pipelines tab. The Conductor panel's detail pane uses it.
   *
   * A third navigation prop rather than a widening of either of the two above, for
   * `onOpenRuns`' own reason: `onNavigate` is typed to settings categories, and the
   * Pipelines tab is a `runs` route with no filter to carry. Optional, so the render tests
   * mount the page without a router.
   */
  onOpenPipelines?: () => void;
  /** Escape, and the page's own way back. App points this at the fleet route. */
  onLeave: () => void;
  /**
   * Foreman config/status, OWNED BY App - the topbar ForemanBar shares this exact state,
   * so it is passed in rather than re-instantiated here, and an edit in the panel and an
   * edit in the popover can never drift or double-poll. Skills is the opposite: App
   * doesn't use it, so it stays a local `useSkills()` below.
   */
  foreman: ForemanState;
  /**
   * Cost telemetry config, OWNED BY App for the same reason as `foreman`: the topbar's
   * fleet strip reads the same `view` setting this panel edits, so a local copy here
   * would leave the strip on the old choice after an edit, and poll for it twice.
   */
  cost: CostState;
  /** What the cost dashboard shows, from the address. */
  costView: CostView;
  onCostView: (view: CostView) => void;
  llm: LlmState;
  /** App-owned because the first-run banner reads the same uncached machine snapshot. */
  setup: SetupChecksState;
  /**
   * The live layout, OWNED BY App for the same reason as `foreman`: App renders the
   * layout, so it holds the state and this panel only edits it. A local `useLayoutMode()`
   * here would be a second copy of the same localStorage key.
   */
  layout: LayoutMode;
  onLayoutChange: (mode: LayoutMode) => void;
  /**
   * The subsystem status the rail dots read (Inspector live, YOLO armed, failing task
   * sources), from `MissionState` over SSE. Null before the first snapshot - "unknown",
   * so the affected dots stay off rather than claiming an all-clear. The Foreman dot does
   * NOT come from here: it derives from the App-owned `foreman` prop above.
   */
  settingsStatus: SettingsStatus | null;
  /** `MissionState.storageHealth`, the live aggregate Settings > Storage draws. */
  storageHealth?: StorageHealth | null;
  /** `MissionState.storageConfigRevision`: Settings > Storage re-reads its config when it moves. */
  storageConfigRevision?: number;
  /**
   * `MissionState.harnessesRevision` - bumped whenever the daemon announces a change to the
   * per-harness dispatch defaults. Handed to `useHarnesses` so this page reflects an edit
   * made in another tab at once instead of at the end of its backstop poll.
   */
  harnessesRevision?: number;
  /** Content-free invalidation counter for the bounded worktree inventory. */
  worktreesRevision?: number;
  /** Published Workflow catalog used by the dispatch-default picker. */
  workflowSummaries?: WorkflowSummary[];
  /**
   * Open the app-wide ⌘K palette. The rail's search box is one of its three doorways (the
   * chord and the topbar are the others), so the box asks App rather than owning a palette
   * of its own - there is one input over everything, and this page is not a second one.
   */
  onOpenPalette?: () => void;
  tours: readonly TourCatalogEntry[];
  onStartTour: (tourId: TourId) => void;
  onBrowseTours: () => void;
  /** Leave Settings for Foreman's fixed System profile in Library. */
  onOpenForemanProfile?: () => void;
  /** Land on the fleet with a session's Intent tab open (Foreman's Intent changes list). */
  onOpenSessionIntent?: (sessionId: string) => void;
  /** Land on the fleet with a session focused (Task shaping's last shaped launch). */
  onOpenSession?: (sessionId: string) => void;
  onReturnToPractice?: () => void;
  /** Return to the Inbox with preserved filter, selection, scroll, and drafts. */
  onReturnToInbox?: () => void;
  voiceNavigation?: React.ReactNode;
  /**
   * A control to scroll to and flash, handed down by App when the palette lands on a setting.
   *
   * A `{ anchor, nonce }` pair rather than a bare string because the same control can be
   * asked for twice in a row, and the second ask has to flash again: the nonce is what makes
   * a repeat a new request. It rides a prop rather than the route because the settings hash
   * grammar is deliberately category-only - an anchor is a transient pointer at a control,
   * not a location worth a history entry.
   */
  jump?: { anchor: string; nonce: number } | null;
  /** Shared Work streams catalogue for Settings > Task sources when the preview flag is on. */
  workStreams?: WorkStreamsPickerContext;
  /** Reassignment highlight when Settings > Task sources was opened from a Work stream Delete refusal. */
  taskSourceReassignHighlight?: TaskSourceReassignHighlight | null;
}): React.JSX.Element {
  // A category this build does not offer (Conductor, while the ai-conductor integration is
  // hidden), or one whose feature flag is off, renders the default panel, so no caller can
  // mount it by naming it directly. The flags are the event stream's, so a category behind one
  // appears and disappears here the moment it changes in any window.
  const flags = useContext(FeatureFlagsContext);
  const setupTours = resolveFeatureFlag(SETUP_TOURS_FLAG_ID, flags);
  const displaySettingsHub = resolveFeatureFlag(DISPLAY_SETTINGS_HUB_FLAG_ID, flags);
  const worktreesSplitView = resolveFeatureFlag(WORKTREES_SPLIT_VIEW_FLAG_ID, flags);
  const costDashboard = resolveFeatureFlag(COST_DASHBOARD_FLAG_ID, flags);
  // Only a practice detour can expose the two read-only rows with Voice off. Keep the
  // full settings panel and its live API readers behind the actual flag.
  const voiceActivation = onReturnToPractice && !resolveFeatureFlag(VOICE_FLAG, flags) ? featureFlagsSettings : undefined;
  const categories = SETTINGS_CATEGORIES.filter(({ id }) =>
    settingsCategoryAvailable(id, flags) || (id === "voice" && voiceActivation));
  const shown = categories.some(c => c.id === category) ? category : DEFAULT_SETTINGS_CATEGORY;
  // The Setup rail row, for the tour that teaches where Setup is. One row of the same
  // registry-driven loop below, so it is registered from that loop's ref callback rather
  // than by lifting Setup out of the list it belongs to.
  const setupTabTourRef = useTourTargetRef<HTMLButtonElement>("setup:settings-tab");
  // The Trust rail row, for the second half of the same tour. Registered from the same loop
  // and in the same namespace: a target belongs to the TOUR that spotlights it, and only Set
  // up this machine walks from the gear to Setup to here.
  const trustTabTourRef = useTourTargetRef<HTMLButtonElement>("setup:trust-tab");
  const skills = useSkills();
  // Owned here rather than by App, like `skills`: nothing outside this page reads the
  // harnesses config, so it polls only while the page is open.
  const harnesses = useHarnesses(harnessesRevision);
  const worktrees = useWorktrees(worktreesRevision, shown === "worktrees");
  // Owned here rather than by App, like `skills` and `harnesses`: nothing outside this
  // page reads the Inspector config, so it polls only while the page is open.
  const inspector = useInspector();
  // Owned here for the same reason as `inspector`: nothing outside this page reads the
  // Shipping config, so it polls only while the page is open.
  const shipping = useShipping();
  // Owned here for the same reason again - and this one's poll is load-bearing rather
  // than merely tidy: it is what keeps each source's last-swept line and its error moving
  // while you watch the panel, including for a sweep the background loop ran.
  const taskSources = useTaskSources();
  // Only while its own permanent category is actually on screen. Opening unrelated Settings
  // destinations must not probe an external engine or fetch the workspace catalog.
  const conductor = useConductor(shown === "conductor");
  // Gated on its own category for `useConductor`'s reason, and one more: this panel holds
  // uncommitted text, so a poll running while the operator is elsewhere is pure noise
  // against a document only this panel edits.
  const standingInstructions = useStandingInstructions(shown === "standing-instructions");
  // Owned here for the same reason as the four above: nothing outside this page reads the
  // Workflow config, so it polls only while the page is open. Its poll is load-bearing
  // rather than tidy - the health strip, retention readout and health card are what it
  // keeps moving, which is what let the drawer's Refresh health button go.
  const workflowSettings = useWorkflowSettings();
  // Owned here, and unlike every hook above it this one does NOT poll. Its live input is the
  // telemetry summary already riding the settings-status channel this page is handed, and its
  // two reads are triggered by that summary changing. A poll beside it would be a second store
  // of queue state, disagreeing with the live one by up to one interval.
  const telemetry = useTelemetry(settingsStatus?.telemetry ?? null, shown === "telemetry");
  // The resolved chord for the palette, shown as the rail box's hint so the box and the
  // shortcut always agree even after a rebind.
  const { bindings: keyBindings } = useKeybindings();
  const searchChord = formatChord(keyBindings.settingsSearch);
  const [keybindingHints] = useKeybindingHints();
  const tabRefs = useRef(new Map<SettingsCategoryId, HTMLButtonElement>());

  // Deep-link with a flash: something asks to move to a category and light up one control
  // there. Two callers, one implementation - a panel (Shipping's dependency warnings, the
  // settings consoles' "Manage in Trust") through `navigateWithAnchor`, and the ⌘K palette
  // through the `jump` prop, because App navigated before this page was even mounted. The
  // route change is App's; the flash is this page's, because the anchor is a transient
  // pointer at a control and was deliberately kept out of the hash grammar (which is
  // category-only).
  //
  // The request is STATE carrying its own id, not a ref plus a nonce. It was the latter, and
  // that shape cannot survive a request that has to WAIT for its control (below): bumping a
  // nonce to re-fire the effect also re-runs the effect's CLEANUP, which tore down the wait
  // the previous run had just set up. One `seq` counter for both callers, so an id is unique
  // whichever door the request came through and `handled` can never skip a real one.
  const seq = useRef(0);
  const [pending, setPending] = useState<{ anchor: string; id: number } | null>(null);
  const handled = useRef(0);
  const requestFlash = useCallback((anchor: string): void => {
    seq.current += 1;
    setPending({ anchor, id: seq.current });
  }, []);
  const navigateWithAnchor = useCallback(
    (cat: SettingsCategoryId, anchor?: string): void => {
      onNavigate(cat);
      if (anchor) requestFlash(anchor);
    },
    [onNavigate, requestFlash],
  );
  // Replay the requested preference when activation replaces the read-only rows with
  // the tabbed panel, so the operator can edit the same control immediately.
  const previewingPreference = !!voiceActivation && !!jump?.anchor.startsWith("voice/");
  useEffect(() => {
    if (jump) requestFlash(jump.anchor);
  }, [jump, requestFlash, previewingPreference]);
  // Replay a Display, Worktrees, Inbox or Cost deep link if the flag that picks its layout flips after
  // hydration while the operator is there and the initial render already consumed the link.
  const drawnLayout = shown === "display" ? displaySettingsHub
    : shown === "worktrees" ? worktreesSplitView
      : shown === "inbox" ? inboxSettingsHubDrawn(flags)
        : shown === "cost" ? costDashboard
          : null;
  const prevLayout = useRef({ shown, drawnLayout });
  useEffect(() => {
    const flipped = prevLayout.current.shown === shown && prevLayout.current.drawnLayout !== drawnLayout;
    prevLayout.current = { shown, drawnLayout };
    if (flipped && jump?.anchor.startsWith(`${shown}/`)) requestFlash(jump.anchor);
  }, [drawnLayout, shown, jump, requestFlash]);
  useEffect(() => {
    // Consumed once, tracked in a ref so recording it cannot re-render and cancel the run it
    // is recording.
    if (!pending || pending.id === handled.current) return;
    // A cross-category jump lands here twice: once still on the source category (the anchor
    // prefix won't match, so wait), and once the route caught up and the target panel is
    // mounted. Keyed on `category` as well, so that second render re-runs it.
    if (pending.anchor.split("/")[0] !== category) return;
    handled.current = pending.id;
    const anchor = pending.anchor;

    let lit: HTMLElement | null = null;
    let fade: number | undefined;
    let giveUp: number | undefined;
    let watcher: MutationObserver | undefined;

    const flash = (el: HTMLElement): void => {
      lit = el;
      el.scrollIntoView({ block: "center", behavior: "smooth" });
      el.classList.add("settings-flash");
      fade = window.setTimeout(() => el.classList.remove("settings-flash"), FLASH_MS);
    };
    const findAnchor = (): HTMLElement | null =>
      document.querySelector<HTMLElement>(`[data-anchor="${anchor}"]`);

    const present = findAnchor();
    if (present) {
      flash(present);
    } else {
      // The panel is mounted, but its CONTROL may not be yet: Shipping, Inspector, Trust and
      // Task sources all render their fields only once their config has come back, and half
      // this page's panels behave the same way. A deep link that arrives before that read -
      // which is every link from off the page, because the panel starts fetching as it
      // mounts - would otherwise find nothing and silently flash nothing at all. That was
      // invisible from inside the page (where the config had long since landed) and is
      // exactly what a link from the ⌘K palette does every time.
      //
      // So wait for it, briefly, and stop waiting: a control that never appears is a jump to
      // a setting this build does not render, and an observer left running would sit on
      // every DOM change the dashboard makes for the life of the page.
      watcher = new MutationObserver(() => {
        const late = findAnchor();
        if (!late) return;
        watcher?.disconnect();
        watcher = undefined;
        window.clearTimeout(giveUp);
        flash(late);
      });
      watcher.observe(document.querySelector(".settings-page") ?? document.body, {
        childList: true,
        subtree: true,
      });
      giveUp = window.setTimeout(() => {
        watcher?.disconnect();
        watcher = undefined;
      }, ANCHOR_WAIT_MS);
    }

    return () => {
      watcher?.disconnect();
      window.clearTimeout(fade);
      window.clearTimeout(giveUp);
      lit?.classList.remove("settings-flash");
    };
  }, [pending, category]);

  // Inputs to the rail dots (Phase 4). Foreman is App-owned, not in the status payload. The
  // trust blind spot is a merge-without-review gap - a repo YOLO may merge that the Inspector
  // is not allowlisted to review - computed from the two grant lists the page already holds,
  // through the same `repoAllowlisted` predicate the daemon gates on so the dot cannot mean
  // something different from the panels. It feeds the trust dot, now that Phase 2 has added
  // the `trust` category to the registry the rail draws from.
  const foremanEnabled = !!foreman.config?.enabled;
  // The last CONFIRMED answer to "may a check run branch-authored code somewhere". A ref
  // rather than state: it is written during render from a value already being rendered, so
  // setting state here would be a second pass that produces the identical output.
  const rememberedChecksArmed = useRef(false);
  const inspectorAllow = inspector.config?.repoAllowlist ?? null;
  const shippingAllow = shipping.config?.repoAllowlist ?? null;
  const trustBlindSpot =
    inspectorAllow !== null &&
    shippingAllow !== null &&
    shippingAllow.some((repo) => !repoAllowlisted(repo, null, inspectorAllow));
  // The panel's second amber: checks are switched on and at least one repository holds the
  // Workflows grant, so a Check node may run branch-authored code right now.
  //
  // Remembered ACROSS a failed poll, which is the whole subtlety - see `checksArmedReading`.
  // `useWorkflowSettings` nulls its config on any read that fails, so deriving this straight
  // off `config?.checksEnabled` retired the warning five seconds after the daemon went
  // quiet, while claiming in three places that it could not.
  //
  // Owned HERE rather than inside TrustPanel because this component stays mounted for the
  // whole settings session while TrustPanel mounts only on its own category: a ref in the
  // panel would forget every time you navigated away, so the dot and the footnote would
  // disagree about the same fact the moment you came back with the daemon still down. The
  // panel is handed the reading for the same reason it is handed the four subsystem states.
  const checksReading = checksArmedReading(
    workflowSettings.config,
    rememberedChecksArmed.current,
  );
  // Only a CONFIRMED reading updates the memory; an unconfirmed one must not overwrite the
  // last thing we actually saw with a guess derived from itself.
  if (checksReading.confirmed) rememberedChecksArmed.current = checksReading.armed;
  const trustCheckExecution = checksReading.armed;

  // Escape returns to the fleet, which is the modal's muscle memory kept intact now that
  // there is no backdrop to dismiss.
  //
  // A plain BUBBLE-phase listener, deliberately, and with no "is a shortcut recording?"
  // guard - the same contract `Overlay` had. While KeyboardPanel records a chord its
  // CAPTURE-phase listener swallows the keystroke (stopPropagation) before any
  // bubble-phase handler runs, so Escape cancels the capture instead of leaving the page,
  // and neither side has to know about the other. A capture-phase listener here would
  // break that and navigate away mid-record.
  const leaveRef = useRef(onLeave);
  leaveRef.current = onLeave;
  useEffect(() => {
    function onKey(e: KeyboardEvent): void {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      // A text box's own Escape (clear, or blur) comes first, exactly as it does on the
      // fleet: leaving the page out from under a half-typed model id is not a back button.
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      e.preventDefault();
      leaveRef.current();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Arrow/Home/End move the tab set, per the WAI-ARIA tabs pattern: selection follows
  // focus, so a keyboard user lands on the panel the same way a click gets there. It walks
  // the FLAT registry, which is why the registry's order has to match the grouped render
  // order (see `SETTINGS_CATEGORIES`) - otherwise Down moves the selection somewhere the
  // eye is not. The stopPropagation keeps these keys inside the rail.
  function onTablistKey(e: React.KeyboardEvent<HTMLButtonElement>): void {
    const walk = categories;
    const last = walk.length - 1;
    const idx = walk.findIndex((c) => c.id === shown);
    let next: number;
    switch (e.key) {
      case "ArrowUp":
      case "ArrowLeft":
        next = idx <= 0 ? last : idx - 1;
        break;
      case "ArrowDown":
      case "ArrowRight":
        next = idx >= last ? 0 : idx + 1;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = last;
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
    const nextId = walk[next]?.id;
    if (!nextId) return;
    onNavigate(nextId);
    tabRefs.current.get(nextId)?.focus();
  }

  // `pending` remains as the record of the latest request after its flash completes. Panels
  // may unmount as the operator changes categories, so only hand Foreman a request this page
  // has not consumed; otherwise a remount would mistake the stale record for a new jump and
  // reopen its old tab.
  const unhandledJump = pending && pending.id !== handled.current ? pending : null;

  function renderCategory(id: SettingsCategoryId): React.JSX.Element {
    switch (id) {
      case "display":
        return displaySettingsHub ? (
          <DisplaySettingsPanel
            layout={layout}
            onLayoutChange={onLayoutChange}
            uiPlugins={uiPlugins}
            uiPluginScreens={uiPluginScreens}
            jumpAnchor={unhandledJump?.anchor ?? null}
            jumpRequestId={unhandledJump?.id ?? null}
          />
        ) : (
          <>
            <LayoutPanel layout={layout} onLayoutChange={onLayoutChange} uiPlugins={uiPlugins} uiPluginScreens={uiPluginScreens} />
            <ResidentPlacementPanel />
            <BlockedPlacementPanel />
            <ConversationViewPanel />
            <AppearancePanel />
            <BoardCardPanel />
            <PauseControlsPanel />
            <TopbarPanel />
          </>
        );
      case "keyboard":
        return <KeyboardPanel />;
      case "dispatch":
        // Its own rail peer rather than a fourth panel stacked under Display: Display is
        // "how the dashboard arranges sessions, and how transcripts are drawn", and how the
        // dispatch form asks its questions is neither. Filing it there would have widened
        // that category into a drawer of browser preferences, which is the thing its own
        // stacking comment above exists to avoid.
        return <DispatchSettingsPanel />;
      case "setup": {
        // Handed the jump as well as the state: the panel shows one family at a time, so a
        // link to a row in an unselected family has to move the rail before this page's
        // flash observer can ever find that row in the DOM.
        const checks = (
          <UpdateSettingsPanel>
            <SetupPanel
              state={setup}
              voice={voice}
              voiceActivation={voiceActivation}
              jumpAnchor={unhandledJump?.anchor ?? null}
              jumpRequestId={unhandledJump?.id ?? null}
            />
          </UpdateSettingsPanel>
        );
        return (
          <SetupTabs enabled={setupTours} tours={tours} onStartTour={onStartTour} onBrowseTours={onBrowseTours} jump={unhandledJump}>
            {checks}
            <BackgroundServicePanel />
          </SetupTabs>
        );
      }
      case "feature-flags":
        return <FeatureFlagsPanel state={featureFlagsSettings} jumpAnchor={unhandledJump?.anchor} />;
      case "task-shaping":
        return (
          <TaskShapingPanel state={shapingSettings} tasks={tasks} sessions={sessions} onOpenSession={onOpenSession}
            onOpenFlag={(flag) => navigateWithAnchor("feature-flags", `feature-flags/${flag}`)}
            jumpAnchor={unhandledJump?.anchor ?? null} jumpRequestId={unhandledJump?.id ?? null} />
        );
      case "plugins":
        return <PluginsPanel plugins={uiPlugins} />;
      case "reports":
        return <ReportsSettingsPanel mutes={reportMutes} onNavigate={navigateWithAnchor} />;
      case "inbox":
        return (
          <InboxSettingsPanel
            voiceConfig={voiceConfig}
            replyMutes={replyMutes}
            reportMutes={reportMutes}
            onNavigate={navigateWithAnchor}
            onReturnToInbox={onReturnToInbox}
            jumpAnchor={unhandledJump?.anchor ?? null}
            jumpRequestId={unhandledJump?.id ?? null}
          />
        );
      case "achievements":
        return <AchievementsSettingsPanel onNavigate={navigateWithAnchor} />;
      case "skills":
        return <SkillsPanel state={skills} />;
      case "harnesses":
        return <HarnessesPanel state={harnesses} setup={setup} />;
      case "tasks":
        return (
          <TaskSettingsPanel
            state={workflowSettings}
            workflows={workflowSummaries}
            foremanEnabled={foreman.config?.enabled ?? false}
            skills={skills}
          />
        );
      case "worktrees":
        return worktreesSplitView
          ? <WorktreesSplitView state={worktrees} jumpAnchor={unhandledJump?.anchor ?? null} jumpRequestId={unhandledJump?.id ?? null} />
          : <WorktreeSettingsPanel state={worktrees} />;
      case "task-sources":
        return (
          <TaskSourcesPanel
            state={taskSources}
            workStreams={workStreams}
            jumpAnchor={unhandledJump?.anchor ?? null}
            jumpRequestId={unhandledJump?.id ?? null}
            reassignHighlight={taskSourceReassignHighlight}
          />
        );
      case "standing-instructions":
        return <StandingInstructionsPanel state={standingInstructions} />;
      case "voice":
        if (voiceActivation) return (
          <section className="settings-section">
            <VoiceActivation activation={voiceActivation}>
              Turn on Voice for all windows to edit these preferences, or return to practice to keep your saved choices.
            </VoiceActivation>
            <SavedPracticePreferences>
              {saved => (
                <div className="settings-group" role="group" aria-label="Saved Voice preferences">
                  <ListeningModeRow mode={saved.listeningMode} />
                  <SpeechPlaybackRow playback={saved.playback} />
                </div>
              )}
            </SavedPracticePreferences>
          </section>
        );
        return (
          <VoiceSettingsPanel
            state={voiceConfig}
            featureFlagsSettings={featureFlagsSettings}
            voice={voice}
            replyMutes={replyMutes}
            sessions={sessions}
            residentProfiles={residentProfiles}
            tasks={tasks}
            onNavigate={navigateWithAnchor}
            jumpAnchor={unhandledJump?.anchor ?? null}
            jumpRequestId={unhandledJump?.id ?? null}
          />
        );
      case "conductor":
        return <ConductorPanel state={conductor} onOpenPipelines={onOpenPipelines} />;
      case "models":
        // Handed Foreman's and the Inspector's state rather than opening pollers of its own:
        // this page already holds both, and two readers of one blob on one screen is two
        // ideas of what Review is running as, seconds apart.
        return (
          <LlmSettingsPanel
            state={llm}
            harnesses={harnesses}
            foreman={foreman}
            inspector={inspector}
          />
        );
      case "foreman":
        return (
          <ForemanSettingsPanel
            state={foreman}
            onNavigate={navigateWithAnchor}
            onOpenProfile={onOpenForemanProfile ?? (() => {})}
            onOpenSessionIntent={onOpenSessionIntent}
            jumpAnchor={unhandledJump?.anchor ?? null}
            jumpRequestId={unhandledJump?.id ?? null}
          />
        );
      case "workflows":
        return (
          <WorkflowSettingsPanel
            state={workflowSettings}
            workflows={workflowSummaries}
            onNavigate={navigateWithAnchor}
            onOpenRuns={onOpenRuns}
          />
        );
      case "cost":
        return costDashboard ? (
          <CostTabs view={costView} onView={onCostView} jump={unhandledJump}>
            <CostSettingsPanel state={cost} />
          </CostTabs>
        ) : <CostSettingsPanel state={cost} />;
      case "telemetry":
        return <TelemetrySettingsPanel state={telemetry} />;
      case "storage":
        return (
          <StorageSettingsPanel
            health={storageHealth}
            configRevision={storageConfigRevision}
            worktreesRevision={worktreesRevision}
            onNavigate={navigateWithAnchor}
            jumpAnchor={unhandledJump?.anchor ?? null}
            jumpRequestId={unhandledJump?.id ?? null}
          />
        );
      case "restore":
        return <RestoreSettingsPanel />;
      case "inspector":
        return <InspectorSettingsPanel state={inspector} onNavigate={navigateWithAnchor} />;
      case "shipping":
        // Handed the Inspector's `enabled` because YOLO mode merges what the Inspector
        // reviewed clean: with it off, nothing qualifies and the panel has to say so
        // rather than look armed. `null` before the first poll lands, which is not the
        // same as "off" and must not be drawn as a warning.
        return (
          <ShippingSettingsPanel
            state={shipping}
            foreman={foreman}
            inspectorConfig={inspector.config ?? null}
            onNavigate={navigateWithAnchor}
          />
        );
      case "trust":
        // The one view over the four allowlists. It gets all four states rather than its
        // own hooks: Foreman's is App's, Workflows', the Inspector's and Shipping's are this
        // page's, and a second poll of the same routes would let a cell and a panel disagree
        // about a list.
        return (
          <TrustPanel
            foreman={foreman}
            workflows={workflowSettings}
            inspector={inspector}
            shipping={shipping}
            checks={checksReading}
          />
        );
    }
  }

  const active = settingsCategory(shown);

  return (
    <main className="settings-page">
      <div className="settings-rail">
        {/* Outside the tablist, deliberately: a tablist's children are its tabs, and a
            heading plus a link in there is two things assistive tech has to announce as
            tabs or skip. */}
        <div className="settings-page-title">
          <h2>Settings</h2>
          <Tooltip label="Back to the fleet (Escape)">
            <button type="button" className="settings-leave" aria-label="← Fleet" onClick={onLeave}>
              <Icon icon={ArrowLeft} size="sm" />
              <span>Fleet</span>
            </button>
          </Tooltip>
        </div>
        {onReturnToPractice && (
          <Tooltip label="Go back to where you left voice practice">
            <button type="button" className="btn" onClick={onReturnToPractice}>Return to voice practice</button>
          </Tooltip>
        )}
        {onReturnToInbox && (
          <Tooltip label="Return to the Inbox with your filter, selection, scroll position, and drafts preserved">
            <button type="button" className="btn" onClick={onReturnToInbox}>Return to Inbox</button>
          </Tooltip>
        )}
        {/* Phase 1 deliberately shipped no rail box - a dead one would lie. This is that box,
            showing the current chord so it doubles as the shortcut's discovery point. It
            opens the app-wide palette rather than a settings-only one: the same input, from
            this page as from anywhere else. Outside the tablist for the same reason the
            title is. */}
        <Tooltip label={`Search everything (${searchChord})`}>
          <button
            type="button"
            className="settings-rail-search"
            onClick={() => onOpenPalette?.()}
            aria-label="Search everything"
          >
            <span className="settings-rail-search-glyph" aria-hidden="true">
              <Icon icon={Search} size="sm" />
            </span>
            <span className="settings-rail-search-text">Search everything…</span>
            {/* Answers to "Show keybindings on buttons" like every other on-button
                keycap. Its own class, not `Keycap`: this one is right-aligned in a
                search box rather than annotating a label, so it keeps that shape - the
                switch decides only whether it is drawn. The tooltip still names the
                chord either way. */}
            {keybindingHints && <kbd className="settings-rail-search-kbd">{searchChord}</kbd>}
          </button>
        </Tooltip>
        <div
          className="settings-nav"
          role="tablist"
          aria-orientation="vertical"
          aria-label="Settings categories"
        >
          {SETTINGS_GROUPS.map((group) => (
            <div className="settings-nav-group" key={group.id}>
              <p className="settings-nav-label">
                {group.label}
                <ScopeBadge scope={group.scope} />
              </p>
              {categories.filter(c => c.group === group.id).map((c) => (
                <Tooltip key={c.id} label={c.blurb}>
                  <button
                    id={tabDomId(c.id)}
                    type="button"
                    className={`settings-nav-item${shown === c.id ? " is-active" : ""}`}
                    role="tab"
                    aria-selected={shown === c.id}
                    // Roving tabindex: one Tab stop for the whole rail, arrows move within it.
                    tabIndex={shown === c.id ? 0 : -1}
                    ref={(el) => {
                      if (el) tabRefs.current.set(c.id, el);
                      else tabRefs.current.delete(c.id);
                      if (c.id === "setup") setupTabTourRef(el);
                      if (c.id === "trust") trustTabTourRef(el);
                    }}
                    onClick={() => onNavigate(c.id)}
                    // On each tab rather than the tablist: only a tab holds focus here.
                    onKeyDown={onTablistKey}
                  >
                    <span className="settings-nav-icon" aria-hidden="true">
                      <Icon icon={SETTINGS_CATEGORY_ICONS[c.id]} size="md" />
                    </span>
                    {c.label}
                    <RailDot
                      tone={settingsRailDot(c.id, {
                        status: settingsStatus,
                        foremanEnabled,
                        trustBlindSpot,
                        trustCheckExecution,
                        storageTone: storageDotTone(storageHealth),
                      })}
                      status={settingsStatus}
                      category={c.id}
                    />
                  </button>
                </Tooltip>
              ))}
            </div>
          ))}
        </div>
        {!setupTours && (
          <div
            className="settings-rail-footer"
            role="group"
            aria-labelledby="settings-help-title"
          >
            <p className="settings-rail-footer-label" id="settings-help-title">
              Help &amp; tours
            </p>
            <Tooltip label="Preview all available tours and choose a walkthrough">
              <button type="button" className="settings-tour-start" onClick={onBrowseTours} aria-label="Browse tours">
                <span className="settings-tour-start-icon" aria-hidden="true"><Icon icon={Compass} size="sm" /></span>
                <span className="settings-tour-start-copy"><strong>Browse tours</strong><small>Choose a walkthrough</small></span>
                <span className="settings-tour-start-arrow" aria-hidden="true"><Icon icon={ArrowRight} size="sm" /></span>
              </button>
            </Tooltip>
            {/* Direct shortcuts retain registry order. */}
            {availableTourEntries({ voice: resolveFeatureFlag(VOICE_FLAG, flags) }).map((tour) => (
              <Tooltip key={tour.id} label={tour.settings.tooltip}>
                <button
                  type="button"
                  className="settings-tour-start"
                  onClick={() => onStartTour(tour.id)}
                  aria-label={tour.settings.ariaLabel}
                >
                  <span className="settings-tour-start-icon" aria-hidden="true">
                    <Icon icon={Play} size="xs" />
                  </span>
                  <span className="settings-tour-start-copy">
                    <strong>{tour.settings.heading}</strong>
                    <small>{tour.settings.hint}</small>
                  </span>
                  <span className="settings-tour-start-arrow" aria-hidden="true">
                    <Icon icon={ArrowRight} size="sm" />
                  </span>
                </button>
              </Tooltip>
            ))}
          </div>
        )}
      </div>

      <div className="settings-pane" role="tabpanel" aria-labelledby={tabDomId(shown)}>
        {voiceNavigation}
        {/* The precise claim, beside the panel it is about. The rail's badge is its
            group's - a summary that can be gentler than a member's own, which is why the
            header repeats it rather than trusting the nav to have said it. */}
        <div className="settings-panel-head">
          <h2>{active.label}</h2>
          <ScopeBadge scope={shown === "skills" ? skillsPanelScope(skills.view, active.scope) : active.scope} />
        </div>
        {renderCategory(shown)}
      </div>
    </main>
  );
}
