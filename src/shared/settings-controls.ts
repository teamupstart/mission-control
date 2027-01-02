import { DISPLAY_ANCHORS, SESSION_SETTINGS_ACCESS, SKIN_SETTING } from "@shared/session-settings-metadata.ts";
import { HEADLESS_MODE_FLAG_ID, AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID, COST_DASHBOARD_FLAG_ID, EDITABLE_INTENT_FLAG_ID, FEATURE_FLAGS, FOCUSED_INBOX_FLAG_ID, INBOX_TITLE_BAR_FLAG_ID, PULL_REQUEST_WRITING_FLAG_ID, REPOSITORY_CLONE_FLAG_ID, RESIDENT_STANDING_INSTRUCTIONS_FLAG_ID, SESSION_SCOPED_SKILLS_FLAG_ID, SETUP_TOURS_FLAG_ID, SYSTEM_NOTIFICATIONS_FLAG_ID, TRUSTED_FOLDERS_FLAG_ID, WORKFLOW_AUTO_SUBMIT_FLAG_ID, WORKFLOW_INBOX_CARDS_FLAG_ID, WORKFLOWS_V2_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { capabilitiesFor } from "@shared/harness-capabilities.ts";
import { resolveFeatureFlag, type FeatureFlagDefinition, type FeatureFlagId, type FeatureFlagsConfig } from "@shared/feature-flags.ts";
// The settings search index: one flat, control-level list of everything the settings
// page can be told to do.
//
// Pure data and pure functions - no React, no `node:` anything - for the same reason
// `settings-registry.ts` is: the palette, the page (which wires the runtime toggle
// bindings), and the integrity test all read this SAME list. It sits BESIDE the registry
// rather than inside it because the registry is category-level (the rail) and this is
// control-level (the palette); keeping them apart is what lets the anchor integrity test
// prove every entry here points at a control the page actually renders.
//
// This is the shared control-level index. Its entries name the web control's `data-anchor`
// and provide labels and keywords for both the palette and session discovery.
//
// The MATCHER that runs over it lives in `palette-index.ts` now, which wraps this list in a
// provider alongside the Library's assets and the Line's live objects. It kept this file's
// rule - deterministic substring, registry order, no fuzzy ranking - and this file kept the
// shared list. The web layer supplies the runtime toggle bindings.

import { settingsCategoryAvailable, settingsCategoryInBuild, type SettingsCategoryId } from "./settings-registry.ts";
import { CONDUCTOR_INTEGRATION_ENABLED } from "@shared/conductor-integration.ts";
import { ACTIONS } from "./keyboard-settings.ts";
import { HEADLESS_ROWS } from "./headless-shortcut-settings.ts";
import { INBOX_CATEGORIES, type InboxCategory } from "./inbox/categories.ts";
import { VOICE_INBOX_REPLIES_FLAG } from "./voice-replies.ts";
import { VOICE_CUSTOM_WORDS_FLAG } from "./voice-custom-words.ts";
import { VOICE_WAKE_WORD_FLAG } from "./voice-wake-word.ts";
import { VOICE_CONVERSATION_FLAG, VOICE_SURFACE_PLACEMENT_FLAG, voicePlacementControlId } from "./voice.ts";
import { AGENT_TYPES } from "@shared/types.ts";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import {
  backupDomains,
  backupNotApplicable,
  type SettingsBackupCoverage,
} from "@shared/settings-backup-domains.ts";

/**
 * One searchable control.
 *
 *  - `anchor` is the `data-anchor="<category>/<slug>"` the jump scrolls to and flashes.
 *    Its prefix MUST equal `category`, and it MUST be one the page renders - the anchor
 *    integrity test (`settings-search.test.ts`) fails otherwise, which is the whole point
 *    of pinning it from day one.
 *  - `kind` is `"toggle"` for a boolean the palette can flip in place, `"jump"` for
 *    everything else (a scalar, a picker, a whole sub-panel). A `"toggle"` the page did
 *    not wire a binding for degrades to a jump rather than drawing a dead switch.
 *  - `risky` marks the D5 exemption set: booleans that ALWAYS jump to their panel so their
 *    consent copy is on screen when they change, never flipped anonymously from a search
 *    result. The page never builds a binding for a risky control, so it renders as a jump
 *    by the same degrade path - the flag is what keeps that deliberate rather than a
 *    forgotten binding.
 */
export interface SettingsControl {
  id: string;
  label: string;
  description: string;
  category: SettingsCategoryId;
  anchor: string;
  keywords: readonly string[];
  kind: "toggle" | "jump";
  risky?: true;
  backup: SettingsBackupCoverage;
  /** A preview flag the control is drawn under (a gated shortcut's row): off, search leaves it out. */
  featureFlag?: FeatureFlagId;
  /** Multiple flags that must all resolve on for this control to appear in search. */
  requiredFlags?: readonly FeatureFlagId[];
  /**
   * The control is declared (its setting, its searchable metadata, its backup coverage) before the
   * page draws its row. Search leaves it out, flag or not: a hit that jumps to nothing is worse
   * than none. The phase that draws the row deletes this field and its entry in
   * `ANCHORS_NOT_DRAWN_YET` (`test/settings-search.test.ts`).
   */
  withheld?: true;
}

export const SETUP_TOURS_ANCHOR = "setup/tours";
export const OPERATOR_NAME_ANCHOR = "setup/your-name";
/** The Cost settings that sit on its Dashboard tab. The rest are on its Settings tab. */
export const COST_DASHBOARD_ANCHORS: readonly [string, string] = ["cost/size-bands", "cost/ignored-paths"];

export const SHIPPING_LIFECYCLE_CONTROL = {
  id: "shipping-lifecycle",
  label: "Auto-complete tasks",
  description: "Close idle assigned sessions after their merged tasks complete.",
  category: "shipping",
  anchor: "shipping/auto-complete",
  keywords: ["after any merge", "close assigned sessions", "session", "merged pull request"],
  kind: "jump",
  backup: backupDomains("shipping"),
} satisfies SettingsControl;

/**
 * One checkbox per Inbox category (Settings > Inbox), each on its own `inbox/<category>` anchor,
 * derived from the category list so a new category is searchable the moment it exists.
 */
export const INBOX_CATEGORY_COPY: Record<InboxCategory, {
  label: string; description: string; keywords: readonly string[];
  /** The preview a category belongs to: off, the category is neither drawn nor searchable. */
  featureFlag?: FeatureFlagId;
}> = {
  sessionControl: {
    label: "Session control requests",
    description: "A session asking to control your other sessions.",
    keywords: ["permission", "control", "request"],
  },
  parkedMenus: {
    label: "Parked on a menu",
    description: "Optional questions and forms. Permission prompts and single-choice terminal menus always appear.",
    keywords: ["menu", "tui", "permission prompt", "dialog"],
  },
  ensembleGates: {
    label: "Ensemble decisions",
    description: "An ensemble run waiting on your decision, and a stuck finalization.",
    keywords: ["ensemble", "decision", "finalization", "dossier"],
  },
  pipelines: {
    label: "Pipelines",
    description: "A pipeline whose lifecycle or engine stopped for a person.",
    keywords: ["pipeline", "halt", "lifecycle", "conductor"],
  },
  workflowRuns: {
    label: "Workflow runs",
    description: "Runs that need your help, including stalled runs and snoozed reminders.",
    keywords: ["workflow", "blocked", "repair", "stalled"],
    featureFlag: WORKFLOW_INBOX_CARDS_FLAG_ID,
  },
  stuck: {
    label: "Stuck sessions",
    description: "A session the stall rules flagged, and its snoozed reminders.",
    keywords: ["stuck", "stall", "snooze", "remind me later"],
  },
  waitingOnYou: {
    label: "Waiting on you",
    description: "A session waiting on you that nothing else in the inbox accounts for.",
    keywords: ["waiting", "blocked", "amber", "needs you"],
  },
  worktreeCleanup: {
    label: "Worktree cleanup",
    description: "Worktrees automatic cleanup skipped because they need your decision.",
    keywords: ["worktree", "cleanup", "dirty", "unpushed", "orphan", "disk"],
    featureFlag: AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID,
  },
  systemAlerts: {
    label: "System alerts",
    description: "Background failures and problems Mission Control needs your help with, and their snoozed reminders.",
    keywords: ["system", "alert", "background", "failure", "daemon", "fix with agent"],
    featureFlag: SYSTEM_NOTIFICATIONS_FLAG_ID,
  },
  replies: {
    label: "Replies",
    description: "Written replies to voice requests that were not fully spoken.",
    keywords: ["replies", "voice reply", "spoken reply", "to read"],
    featureFlag: VOICE_INBOX_REPLIES_FLAG,
  },
  reports: {
    label: "Reports",
    description: "Agent reports, and the to read count.",
    keywords: ["report", "to read", "post_report", "agent reports"],
  },
};

/**
 * Feature flags that must all be enabled for an Inbox category control to be available.
 * Single source of truth shared by Settings search, session settings owners, and Settings > Inbox.
 */
export function inboxCategoryRequiredFlags(category: InboxCategory): readonly FeatureFlagId[] {
  const categoryFlag = INBOX_CATEGORY_COPY[category].featureFlag;
  return categoryFlag ? [INBOX_TITLE_BAR_FLAG_ID, categoryFlag] : [INBOX_TITLE_BAR_FLAG_ID];
}

/** Whether an Inbox category control is available under the supplied feature-flag predicate. */
export function inboxCategoryAvailable(
  category: InboxCategory,
  isEnabled: (flag: FeatureFlagId) => boolean,
): boolean {
  return inboxCategoryRequiredFlags(category).every(isEnabled);
}

const INBOX_CATEGORY_CONTROLS: SettingsControl[] = INBOX_CATEGORIES.map((category) => ({
  id: `inbox-${category}`,
  label: `Inbox: ${INBOX_CATEGORY_COPY[category].label}`,
  description: `${INBOX_CATEGORY_COPY[category].description} Off, these rows leave the inbox and its counts; nothing is resolved.`,
  category: "inbox",
  anchor: `inbox/${category}`,
  keywords: ["inbox", "category", ...INBOX_CATEGORY_COPY[category].keywords],
  requiredFlags: [...inboxCategoryRequiredFlags(category)],
  kind: "toggle",
  backup: backupDomains("ui"),
}));

const INBOX_WRITTEN_DETAIL_CONTROL: SettingsControl = {
  id: "inbox-written-detail",
  label: "Inbox written detail",
  description: "Choose Concise or Detailed for Inbox previews and future agents' Report writing guidance. Previews update immediately; running sessions keep their Report guidance.",
  category: "inbox",
  anchor: "inbox/written-detail",
  keywords: ["inbox", "written detail", "concise", "detailed", "preview", "reports", "replies", "length", "verbose", "short"],
  featureFlag: FOCUSED_INBOX_FLAG_ID,
  kind: "jump",
  backup: backupDomains("ui"),
};

const INBOX_AUTOMATIC_SUMMARIES_CONTROL: SettingsControl = {
  id: "inbox-automatic-summaries",
  label: "Automatic Inbox summaries",
  description: "Automatically combine 2–12 complete unread replies in one verified conversation using its verified original provider, with immediate local fallback and opt-out.",
  category: "inbox",
  anchor: "inbox/automatic-summaries",
  keywords: ["inbox", "automatic", "summaries", "ai summary", "batch", "provider", "opt out", "opt-out", "local preview", "replies"],
  featureFlag: FOCUSED_INBOX_FLAG_ID,
  kind: "jump",
  backup: backupDomains("ui"),
};

/**
 * The per-harness cards, derived from the harness union rather than hand-listed, so a new
 * agent's card is searchable the moment it exists - the same reason `HarnessesPanel` builds
 * its cards from `AGENT_TYPES`. Each points at that card's `harnesses/<agent>` anchor.
 */
const HARNESS_CONTROLS = AGENT_TYPES.flatMap<SettingsControl>((agent) => {
  const { previewFlag, interactiveDispatchOnly } = capabilitiesFor(agent);
  if (interactiveDispatchOnly) return [];
  return [{
    id: `harness-${agent}`,
    label: `${AGENT_IDENTITY[agent].label} defaults`,
    description: "What a dispatch of this harness launches with - default model and effort.",
    category: "harnesses",
    anchor: `harnesses/${agent}`,
    keywords: ["model", "effort", "dispatch", "default", AGENT_IDENTITY[agent].label.toLowerCase()],
    kind: "jump",
    backup: backupDomains("harnesses"),
    ...(previewFlag ? { featureFlag: previewFlag } : {}),
  }];
});

const FEATURE_FLAG_CONTROLS: SettingsControl[] = (FEATURE_FLAGS as readonly FeatureFlagDefinition[]).map(flag => ({
  id: `feature-flag-${flag.id}`, label: flag.label, description: flag.description,
  category: "feature-flags", anchor: `feature-flags/${flag.id}`,
  keywords: [flag.id, ...flag.keywords], kind: "toggle", backup: backupDomains("feature-flags"),
}));

/**
 * One entry per keyboard shortcut, derived from the `ACTIONS` registry rather than
 * collapsed into a single "Keyboard" row. Each shortcut is an independently rebindable
 * control with its own `keyboard/<id>` anchor, so searching "dispatch" or "kill" has to
 * land on that action's binding, not merely the top of the panel. Deriving from `ACTIONS`
 * (the same way the harness cards derive from `AGENT_TYPES`) keeps a newly added shortcut
 * searchable with nothing to remember here. The shared keywords let a generic "shortcut"
 * query surface the whole set; a specific query matches the action's own label.
 */
const KEYBOARD_CONTROLS: SettingsControl[] = ACTIONS.map((a) => ({
  id: `keyboard-${a.id}`,
  label: a.label,
  description: a.description,
  category: "keyboard",
  anchor: `keyboard/${a.id}`,
  keywords: ["shortcut", "keybinding", "chord", "hotkey", "rebind", "key"],
  kind: "jump",
  backup: backupDomains("ui"),
  ...(a.featureFlag ? { featureFlag: a.featureFlag } : {}),
}));

/** Settings > Keyboard's Headless mode shortcuts, one per row (`HEADLESS_ROWS`), stored in Claude Code's keybindings file. */
const HEADLESS_SHORTCUT_CONTROLS: SettingsControl[] = HEADLESS_ROWS.map((row) => ({
  id: `headless-shortcut-${row.id}`,
  label: `Headless ${row.label} shortcut`,
  description: row.description,
  category: "keyboard",
  anchor: `keyboard/headless-${row.id}`,
  keywords: ["shortcut", "keybinding", "chord", "hotkey", "rebind", "headless", "claude code", "keybindings.json"],
  kind: "jump",
  backup: backupNotApplicable("machine-local"),
  featureFlag: HEADLESS_MODE_FLAG_ID,
}));

export const VOICE_SPEECH_SPEED_CONTROL = {
  id: "voice-speech-speed",
  label: "Speech speed",
  description: "Applies to Mission Control voices. Apple voices use their usual speed.",
  category: "voice",
  anchor: "voice/speech-speed",
  keywords: ["spoken replies", "rate", "playback", "pace", "faster", "Supertonic"],
  kind: "jump",
  backup: backupDomains("voice"),
} satisfies SettingsControl;

/**
 * Every settings control worth searching for, in a stable order (the empty-query preview
 * shows the first few). One entry per control except where a dynamic set collapses to one:
 * the Skills catalog is a single entry (its per-skill rows are runtime data, not indexed),
 * and Foreman's four models and the daemon's background jobs are each one entry over a
 * cluster of `ModelField`s.
 */
/**
 * Every control this registry knows, including those on a category the build withholds.
 * Registry-level checks (backup ownership) read this; search and the palette read
 * `settingsControls`.
 */
export const ALL_SETTINGS_CONTROLS: readonly SettingsControl[] = [
  {
    id: "layout",
    label: "Layout",
    description: "Arrange the fleet as Console or Board.",
    category: "display",
    anchor: "display/layout",
    keywords: ["console", "board", "arrangement", "view"],
    kind: "jump",
    backup: backupDomains("ui"),
  },
  {
    id: "line-density",
    label: "Line density",
    description: "Under Top bar: fold the pipeline strip to one row, expand it to read each stage's sentence, or turn it off.",
    category: "display",
    anchor: "display/line-density",
    keywords: [
      "line",
      "strip",
      "pipeline",
      "collapse",
      "condense",
      "fold",
      "expand",
      "vertical space",
      "real estate",
      "top bar",
      "shipping bar",
      "disable",
      "hide",
    ],
    kind: "jump",
    backup: backupDomains("ui"),
  },
  {
    // A `toggle` rather than a `jump`, unlike the Board card checklist below: this is one
    // boolean, so the palette can flip it from the results list without opening the page.
    id: "board-grouping",
    label: "Group by repository",
    description:
      "Collect the fleet's cards by the repository their session belongs to, under a heading naming it.",
    category: "display",
    anchor: "display/board-grouping",
    // "project" and "monorepo" are what somebody types who thinks about their work rather than
    // about the directory it lives in; "ungroup" and "flat" are what somebody types who wants
    // it OFF and would never think to search for the thing they are trying to remove.
    keywords: [
      "repo",
      "repository",
      "project",
      "group",
      "grouping",
      "ungroup",
      "flat",
      "monorepo",
      "board",
      "column",
      "colour",
      "color",
    ],
    kind: "toggle",
    backup: backupDomains("ui"),
  },
  {
    // The choice names plugins approved on this computer, like the list itself.
    id: "plugin-screens",
    label: "Plugin board and conversation window",
    description: "Use a plugin's board or conversation window in place of the built-in one.",
    category: "display",
    anchor: "display/layout",
    featureFlag: "plugins",
    keywords: ["plugin", "board", "conversation", "window", "session view", "layout", "extension"],
    kind: "jump",
    backup: backupNotApplicable("machine-local"),
  },
  {
    id: "board-sidebar",
    label: "Show all sessions in sidebar",
    description: "Select Board layout to show every session state in the drill-in sidebar.",
    category: "display",
    anchor: "display/layout",
    keywords: ["board", "sidebar", "sessions", "states", "rail", "drill-in"],
    kind: "jump",
    backup: backupDomains("ui"),
  },
  {
    id: "resident-placement",
    label: "Where residents live",
    description:
      "Keep residents in a drawer on the right edge, or on the Board and Console with every other session.",
    category: "display",
    anchor: "display/residents",
    keywords: ["resident", "residents", "drawer", "dock", "board", "console", "rail", "placement", "long-running"],
    kind: "jump",
    backup: backupDomains("ui"),
  },
  {
    id: "blocked-placement",
    label: "Where blocked sessions appear",
    description:
      "Show idle blocked sessions in a lane under Needs you, in a red frame at the top of Idle, or in a column of their own.",
    category: "display",
    anchor: "display/blocked",
    keywords: ["blocked", "blocker", "waiting", "lane", "needs you", "idle", "column", "board", "rail", "placement"],
    kind: "jump",
    backup: backupDomains("ui"),
  },
  {
    id: "conversation-view",
    label: "Conversation rendering",
    description: "Read conversations as a chat log or as a terminal stream.",
    category: "display",
    anchor: "display/conversation-view",
    keywords: ["terminal", "pty", "shell", "stdout", "prompt", "transcript", "chat", "stream"],
    kind: "jump",
    backup: backupDomains("ui"),
  },
  {
    id: "skin",
    ...SKIN_SETTING,
    description: "Repaint the whole dashboard in another colour theme, live, such as the light Daylight skin.",
    category: "display",
    kind: "jump",
    backup: backupDomains("ui"),
  },
  {
    id: "format-messages",
    label: "Format messages",
    description: "Render transcripts as markdown rather than the literal text an agent emitted.",
    category: "display",
    anchor: "display/format-messages",
    keywords: ["rich text", "markdown", "appearance", "code blocks", "syntax"],
    kind: "toggle",
    backup: backupDomains("ui"),
  },
  {
    id: "board-card",
    label: "Board card",
    description: "Choose which items a session card draws in every Board column, how a session shows its background sub-agents, how a card shows its call sign while Always-on listens, and how a resident's card shows its name.",
    category: "display",
    anchor: DISPLAY_ANCHORS.boardCard,
    // "hide"/"show"/"customize" are what an operator types who wants the panel and has not
    // read its label; the item names are what someone types who wants ONE of them gone and
    // does not know they are all in one place. `kind` is "jump" rather than "toggle"
    // because a checklist has no single boolean for the palette to flip.
    keywords: [
      "card",
      "tile",
      "hide",
      "call sign",
      "always-on",
      "show",
      "customize",
      "items",
      "worktree",
      "branch",
      "model",
      "permission mode",
      "auto mode",
      "mode indicator",
      "cost",
      "context",
      "goal",
      "workflow progress",
      "workflow details",
      "expand",
      "collapse",
      "stages",
      "repair rounds",
      "budget",
      // The jump keys, which are the one item in that checklist an operator is likely to
      // hunt for by the KEY rather than by the item's name - "cmd 1" is what somebody types
      // who wants to know where the numbers on their cards or rail rows came from, or to stop ⌘- zooming
      // something else. They land on the panel that switches the whole thing off, because
      // there is no per-chord row anywhere to send them to.
      "jump",
      "shortcut",
      "keycap",
      "cmd 1",
      "command 1",
      "number keys",
      // The Task type picker. Not the kinds' own names: a list of them here would be a
      // second copy of `TASK_KINDS` (`test/task-kinds.test.ts`).
      "task type",
      "task kind",
      "kind",
      "resident name",
      "call sign",
      "reference name",
      "profile name",
      "subtitle",
      "expanding chip",
      // The Background sub-agents picker: what the operator saw, or wants to see, under or on
      // a card while a session's agents run.
      "sub-agents",
      "subagents",
      "background agents",
      "agents",
      "sub-cards",
      "nested",
      "agent chip",
      "popover",
      // The conversation half the same picker switches: the tray above the reply box, or the
      // rail's Agents tab. Listed HERE, on the entry named for the section that holds the
      // picker, rather than on Conversation header - a result labelled for another section
      // reads as a different control even though both jump to the same panel.
      "agents tab",
      "tray",
    ],
    kind: "jump",
    backup: backupDomains("ui"),
  },
  {
    id: "pause-controls",
    label: "Pause controls",
    description:
      "Choose where you pause and resume a session: corner buttons, a run chip or a menu on Board cards, and a toolbar button, a message box button or the state badge in the console.",
    category: "display",
    anchor: "display/pause-controls",
    keywords: [
      "pause",
      "resume",
      "freeze",
      "suspend",
      "stop",
      "priority",
      "focus",
      "bandwidth",
      "network",
      "pause all",
      "run chip",
      "corner",
      "composer",
      "badge",
      "toolbar",
    ],
    kind: "jump",
    backup: backupDomains("ui"),
  },
  {
    id: "topbar",
    label: "Top bar",
    description:
      "Hide session counts, search, the cost estimate, product feedback, alerts or Pause all from the top bar, and keep its page and fleet controls minimized.",
    category: "display",
    anchor: "display/topbar",
    keywords: [
      "top bar",
      "topbar",
      "header",
      "toolbar",
      "menu bar",
      "hide",
      "show",
      "customize",
      "minimize",
      "minimized",
      "compact",
      "expand",
      "sessions",
      "need you",
      "working",
      "search",
      "filter",
      "cost",
      "spend",
      "feedback",
      "alerts",
      "away mode",
      "pause all",
      "missions",
      "foreman",
      "fleet",
      "library",
      "runs",
      "scouts",
    ],
    kind: "jump",
    backup: backupDomains("ui"),
  },
  {
    // Same panel, same anchor, second subject. An operator who wants the path gone from
    // above the conversation would never type "board card" to find it, and the panel's
    // heading is the only other thing that could lead them there. Two entries pointing at
    // one anchor is what the index is for: it is a control-level index, and this section
    // governs two controls' worth of surface.
    id: "conversation-header",
    label: "Conversation header",
    description:
      "Choose how the console marks a task's kind, whether it shows the session permission mode, and whether it states a session's working directory and branch above its conversation.",
    category: "display",
    anchor: DISPLAY_ANCHORS.conversationHeader,
    keywords: [
      "path",
      "working directory",
      "cwd",
      "branch",
      "permission mode",
      "auto mode",
      "mode",
      "mode indicator",
      "console",
      "detail",
      "conversation",
      "header",
      "band",
      "hide",
      "show",
      "task type",
      "task kind",
      "kind",
      "badge",
    ],
    kind: "jump",
    backup: backupDomains("ui"),
  },
  {
    // The panel's third subject. Somebody looking for this types what they saw, or what they
    // wanted to see: a spinner, a progress bar, a timer, "is it still running".
    id: "working-indicator",
    label: "Working indicator",
    description:
      "Choose whether a working session's status row stays pinned while you scroll back, and whether the reply box shows a progress bar.",
    category: "display",
    anchor: DISPLAY_ANCHORS.workingIndicator,
    keywords: [
      "working",
      "busy",
      "thinking",
      "running",
      "spinner",
      "progress",
      "progress bar",
      "loading",
      "timer",
      "elapsed",
      "pin",
      "sticky",
      "reply box",
      "conversation",
    ],
    kind: "jump",
    backup: backupDomains("ui"),
  },
  ...KEYBOARD_CONTROLS,
  ...HEADLESS_SHORTCUT_CONTROLS,
  {
    id: "headless-idle-band",
    label: "Hide the idle Mission Control row",
    description:
      "Under Dispatch: hide the row above the Claude Code prompt that shows what is in flight while nothing needs you.",
    category: "dispatch",
    anchor: "dispatch/idle-band",
    keywords: ["headless", "band", "claude code", "prompt", "statusline", "status line", "idle", "running", "slots", "mctl"],
    kind: "jump",
    backup: backupDomains("ui"),
  },
  {
    id: "guided-dispatch",
    label: "Guided dispatch",
    description:
      "Ask for kind, harness and after work before handing over the dispatch form.",
    category: "dispatch",
    anchor: "dispatch/guided",
    // "wizard" and "walkthrough" are what someone calls this who has not read the label;
    // "kind", "harness" and "after work" are the questions themselves, which is what an
    // operator who met the pass and wants it gone will actually remember about it.
    keywords: ["guided", "wizard", "walkthrough", "steps", "questions", "kind", "harness", "after work"],
    kind: "toggle",
    backup: backupDomains("ui"),
  },
  {
    id: "setup-checks",
    label: "Machine setup checks",
    description: CONDUCTOR_INTEGRATION_ENABLED
      ? "Inspect agent CLIs, terminals, GitHub access, Claude extensions, and ai-conductor."
      : "Inspect agent CLIs, terminals, GitHub access, and Claude extensions.",
    category: "setup",
    anchor: "setup/recheck",
    keywords: [
      "install",
      "agent cli",
      "terminal",
      "tmux",
      "cmux",
      "github",
      "plugins",
      "skills",
      ...(CONDUCTOR_INTEGRATION_ENABLED ? ["ai-conductor"] : []),
      "dependencies",
    ],
    kind: "jump",
    backup: backupNotApplicable("derived-status"),
  },
  {
    id: "operator-name",
    label: "Your name",
    description: "Choose what sessions call you in conversation mode.",
    category: "setup",
    anchor: OPERATOR_NAME_ANCHOR,
    keywords: ["voice", "spoken replies", "commander", "operator", "nickname"],
    kind: "jump",
    backup: backupDomains("ui"),
  },
  {
    id: "setup-tours",
    label: "Guided tours",
    description: "Browse and start Mission Control walkthroughs.",
    category: "setup",
    anchor: SETUP_TOURS_ANCHOR,
    keywords: ["help", "walkthrough", "gallery", "onboarding"],
    kind: "jump",
    featureFlag: SETUP_TOURS_FLAG_ID,
    backup: backupNotApplicable("operational-action"),
  },
  {
    // The setup CHECKS are derived status and back up nothing. This one control on the same
    // panel is an operator choice that does: which terminal app a multiplexer's sessions are
    // focused into, set on that multiplexer's Terminals row.
    id: "multiplexer-terminal",
    label: "Terminal for multiplexer sessions",
    description: "Which terminal app opens a window when you focus a tmux or Herdr session.",
    category: "setup",
    anchor: "setup/family-terminals",
    keywords: [
      "terminal",
      "multiplexer",
      "tmux",
      "herdr",
      "focus",
      "opens in",
      "wezterm",
      "ghostty",
      "iterm",
    ],
    kind: "jump",
    backup: backupDomains("terminals"),
  },
  {
    id: "external-sessions",
    label: "Show sessions started outside Mission Control",
    description: "Also show Claude, Codex, and Pi sessions you started yourself in a terminal.",
    category: "setup",
    anchor: "setup/external-sessions",
    keywords: ["outside", "external", "discovery", "hand-started", "manual", "terminal", "tmux", "hide", "sessions"],
    kind: "toggle",
    backup: backupDomains("terminals"),
  },
  {
    id: "auto-mode",
    label: "Auto mode on dispatch",
    description: "Launch every dispatched session in its most autonomous permission mode.",
    category: "harnesses",
    anchor: "harnesses/auto-mode",
    keywords: ["permission", "bypass", "autonomous", "yolo", "accept edits"],
    kind: "toggle",
    backup: backupDomains("harnesses"),
  },
  { id: "agent-environment-names", label: "Agent environment variables", category: "harnesses",
    description: "Choose the daemon or login-shell variables available to agent sessions.",
    anchor: "harnesses/agent-environment", keywords: ["service token", "login shell", "MCP"],
    kind: "jump", backup: backupDomains("agent-environment") },
  ...HARNESS_CONTROLS,
  ...FEATURE_FLAG_CONTROLS,
  { id: "feature-flags-enable-all", label: "Enable all feature flags",
    description: "Opt in to current and future preview features, keeping individual choices.",
    category: "feature-flags", anchor: "feature-flags/enable-all",
    keywords: ["preview", "alpha", "experimental", "master"], kind: "jump", backup: backupDomains("feature-flags") },
  {
    id: "task-kind-workflow-defaults",
    label: "Default dispatch workflow per task kind",
    description: "The published Workflow each kind of task preselects to run after its work.",
    category: "tasks",
    anchor: "tasks/kinds",
    keywords: ["default", "dispatch", "after work", "workflow", "agent", "task", "task kind", "per kind"],
    kind: "jump",
    backup: backupDomains("workflow-policy"),
  },
  {
    id: "plugins-add",
    label: "Add plugin",
    description: "Copy a plugin from a folder on this Mac or a Git link and read what it wants. Nothing in it runs until you approve it.",
    category: "plugins",
    anchor: "plugins/add",
    keywords: ["plugin", "add", "install", "folder", "git", "github", "link", "repository", "extension", "plugin.json"],
    kind: "jump",
    backup: backupNotApplicable("operational-action"),
  },
  {
    // An approval names files on this computer, so it is not a setting to carry to another.
    id: "plugins-list",
    label: "Your plugins",
    description: "Review and approve a plugin, check for updates, go back to the version before, turn it on or off, or remove it.",
    category: "plugins",
    anchor: "plugins/list",
    keywords: ["plugin", "approve", "review", "update", "check now", "go back", "load changes", "turn off", "remove", "uninstall", "extension"],
    kind: "jump",
    backup: backupNotApplicable("machine-local"),
  },
  {
    // Derived status: the checklist reads the config, the sign-ins and the tasks, and Run all
    // keeps its results in the window only, so there is nothing of its own to back up.
    id: "task-shaping-verify",
    label: "Is task shaping working?",
    description: "A checklist of the flags, the shapers found and switched on, sign-ins, environment variables, a dry run of every switched-on shaper and the last shaped launch, each with its fix.",
    category: "task-shaping",
    // Not `task-shaping/verify`: a shaper may have the id `verify`, and its row anchors there.
    anchor: "task-shaping/checklist/verify",
    keywords: ["verify", "check", "checklist", "working", "status", "run all", "dry run", "sign in", "health", "troubleshoot"],
    kind: "jump",
    backup: backupNotApplicable("derived-status"),
  },
  {
    id: "task-shaping-shapers",
    label: "Shapers",
    description: "Registered shapers and those found on disk in the shapers folder, in run order: switch one on or off, move it, dry-run it, or remove it.",
    category: "task-shaping",
    anchor: "task-shaping/shapers",
    keywords: ["shaper", "gatherer", "selector", "enable", "order", "dry run", "test", "remove", "context", "guidance", "folder", "found on disk", "discovered", "shaper.json"],
    kind: "jump",
    backup: backupDomains("shaping"),
  },
  {
    id: "task-shaping-import",
    label: "Import a shaper manifest",
    description: "Paste or choose a shaper manifest, review what it runs or calls, and save it switched off.",
    category: "task-shaping",
    anchor: "task-shaping/import",
    keywords: ["import", "manifest", "register", "add shaper", "json", "command", "mcp", "http"],
    kind: "jump",
    backup: backupDomains("shaping"),
  },
  {
    id: "task-shaping-identity",
    label: "Shaping caller identity",
    description: "The identity a shaper receives as {caller.user}. Declared, not verified, and not a secret.",
    category: "task-shaping",
    anchor: "task-shaping/identity",
    keywords: ["caller", "identity", "user", "caller.user", "who"],
    kind: "jump",
    backup: backupDomains("shaping"),
  },
  {
    id: "task-shaping-limits",
    label: "Shaping budgets",
    description: "How long one shaping step may take, and how much context it may add to a worker's first prompt.",
    category: "task-shaping",
    anchor: "task-shaping/limits",
    keywords: ["deadline", "timeout", "budget", "bytes", "limit", "context size"],
    kind: "jump",
    backup: backupDomains("shaping"),
  },
  {
    id: "voice-mode",
    label: "Voice mode",
    description: "Whether voice is listening, muted or unable to listen, and why not, with a link to the Setup checks that fix it.",
    category: "voice",
    anchor: "voice/mode",
    keywords: ["listening", "muted", "unavailable", "status", "why not"],
    kind: "jump",
    backup: backupNotApplicable("derived-status"),
  },
  {
    id: "voice-roster",
    label: "Who you can address",
    description: "Every resident and every running session with a call sign, the name to say to each, whether it is running, and any name warning.",
    category: "voice",
    anchor: "voice/roster",
    keywords: ["roster", "call sign", "reference name", "spoken name", "address", "who", "agents", "names"],
    kind: "jump",
    backup: backupNotApplicable("derived-status"),
  },
  {
    id: "voice-custom-words",
    label: "Custom words",
    description: "Words voice mishears and how to write them, applied to dictation, routed messages and the live preview.",
    category: "voice",
    anchor: "voice/custom-words",
    keywords: ["vocabulary", "misheard", "spelling", "replace", "heard as", "jargon", "boost", "import", "export", "try a word"],
    kind: "jump",
    featureFlag: VOICE_CUSTOM_WORDS_FLAG,
    backup: backupDomains("voice"),
  },
  {
    id: "voice-confirmation",
    label: "Confirmation card",
    description: "Choose where routed voice messages appear.",
    category: "voice",
    anchor: "voice/confirmation",
    keywords: ["placement", "toast", "pill", "popover"],
    kind: "jump",
    backup: backupDomains("ui"),
  },
  {
    id: voicePlacementControlId("countdown"),
    label: "Send countdown & receipts placement",
    description: "Choose where active voice send timers and Sent, Queued, or Cancelled receipts appear.",
    category: "voice",
    anchor: "voice/confirmation",
    keywords: ["voice", "placement", "countdown", "timer", "receipt", "sent", "queued", "cancelled", "pill", "corner", "tray"],
    kind: "jump",
    featureFlag: VOICE_SURFACE_PLACEMENT_FLAG,
    backup: backupDomains("ui"),
  },
  {
    id: voicePlacementControlId("notices"),
    label: "Errors & small notices placement",
    description: "Choose where voice error alerts, mute failures, stopped-agent notices, and small status notices appear.",
    category: "voice",
    anchor: "voice/confirmation",
    keywords: ["voice", "placement", "errors", "notices", "not sent", "failed", "relaunch", "mute", "toast", "corner", "tray"],
    kind: "jump",
    featureFlag: VOICE_SURFACE_PLACEMENT_FLAG,
    backup: backupDomains("ui"),
  },
  {
    id: voicePlacementControlId("picker"),
    label: "Recipient picker & larger cards placement",
    description: "Choose where ambiguous recipient prompts, question pickers, and held message cards appear.",
    category: "voice",
    anchor: "voice/confirmation",
    keywords: ["voice", "placement", "picker", "recipient", "who is this for", "held", "focus", "question", "corner", "tray"],
    kind: "jump",
    featureFlag: VOICE_SURFACE_PLACEMENT_FLAG,
    backup: backupDomains("ui"),
  },
  {
    id: "voice-indicators",
    label: "In the window",
    description: "Select voice indicators and preview their modes.",
    category: "voice",
    anchor: "voice/indicators",
    keywords: ["microphone", "mute", "status line", "indicator", "edge", "floating"],
    kind: "jump",
    backup: backupDomains("ui"),
  },
  {
    id: "voice-heard",
    label: "Recently heard",
    description: "Play held replies after a call or review recent utterances, routing outcomes and the heard log.",
    category: "voice",
    anchor: "voice/heard",
    keywords: ["diagnostics", "history", "utterances", "match", "held replies", "play after call"],
    kind: "jump",
    backup: backupNotApplicable("derived-status"),
  },
  {
    id: "voice-input-device",
    label: "Voice input device",
    description: "Which microphone voice listens on: the built-in one, the system default, or another input.",
    category: "voice",
    anchor: "voice/input-device",
    keywords: ["microphone", "input", "device", "mic", "bluetooth", "headset", "built-in"],
    kind: "jump",
    backup: backupDomains("voice"),
  },
  {
    id: "voice-listening-mode",
    label: "Listening mode",
    description: "Choose Always-on listening or hold the global hotkey to speak.",
    category: "voice",
    anchor: "voice/listening-mode",
    keywords: ["push-to-talk", "microphone", "hold", "always-on"],
    kind: "jump",
    backup: backupDomains("voice"),
  },
  {
    id: "voice-conversation-routing",
    label: "Conversation routing",
    description: "Offer one announced guest question during a conversation.",
    category: "voice",
    anchor: "voice/conversation-routing",
    keywords: ["recipient", "guest", "cost", "provider", "conversationRouting", "privacy"],
    featureFlag: VOICE_CONVERSATION_FLAG,
    kind: "jump",
    backup: backupNotApplicable("machine-local"),
  },
  {
    id: "voice-capture-duration",
    label: "Maximum message duration",
    description: "Limit continuous speech captured by the macOS FluidAudio listener.",
    category: "voice",
    anchor: "voice/capture-duration",
    keywords: ["duration", "limit", "minutes", "microphone", "capture"],
    kind: "jump",
    backup: backupDomains("voice"),
  },
  {
    id: "voice-end-of-speech",
    label: "End-of-speech delay",
    description: "How long the listener waits for more speech before submitting an automatic capture.",
    category: "voice",
    anchor: "voice/end-of-speech",
    keywords: ["silence", "pause", "microphone", "seconds", "utterance"],
    kind: "jump",
    backup: backupDomains("voice"),
  },
  {
    id: "voice-separator",
    label: "Separator word",
    description: "The word that ends one Always-on message and starts the next without a pause.",
    category: "voice",
    anchor: "voice/separator",
    keywords: ["bagel", "split", "next message", "utterance", "always-on", "word"],
    kind: "jump",
    backup: backupDomains("voice"),
  },
  {
    id: "voice-wake-word-required",
    label: "Require a wake word",
    description: "Always-on listening ignores speech that does not start with your wake word.",
    category: "voice",
    anchor: "voice/wake-word",
    keywords: ["houston", "wake word", "hotword", "always-on", "listening", "background talk"],
    kind: "jump",
    backup: backupDomains("voice"),
    featureFlag: VOICE_WAKE_WORD_FLAG,
  },
  {
    id: "voice-wake-word",
    label: "Wake word",
    description: "The word that starts a message in Always-on listening. Houston unless you change it.",
    category: "voice",
    anchor: "voice/wake-word",
    keywords: ["houston", "hotword", "always-on", "listening", "word"],
    kind: "jump",
    backup: backupDomains("voice"),
    featureFlag: VOICE_WAKE_WORD_FLAG,
  },
  {
    id: "voice-hotkey",
    label: "Mute hotkey",
    description: "Record a system-wide shortcut to mute voice or hold to talk during call auto-mute.",
    category: "voice",
    anchor: "voice/hotkey",
    keywords: ["keyboard", "chord", "shortcut", "push to talk"],
    kind: "jump",
    backup: backupDomains("voice"),
  },
  {
    id: "voice-auto-mute",
    label: "Auto-mute on calls",
    description: "Pause Always-on listening while another app, such as a call, is using the microphone.",
    category: "voice",
    anchor: "voice/auto-mute",
    keywords: ["call", "meeting", "microphone", "mute", "zoom"],
    kind: "jump",
    backup: backupDomains("voice"),
  },
  {
    id: "voice-cancel-window",
    label: "Voice cancel window",
    description: "How long a spoken message waits for you to say cancel before it is sent.",
    category: "voice",
    anchor: "voice/cancel-window",
    keywords: ["cancel", "delay", "seconds", "confirm", "undo"],
    kind: "jump",
    backup: backupDomains("voice"),
  },
  {
    id: "voice-when-unsure",
    label: "When voice routing is unsure",
    description: "Show the possible agents on screen, or ask aloud which one you meant.",
    category: "voice",
    anchor: "voice/when-unsure",
    keywords: ["unsure", "ambiguous", "ask aloud", "show", "which agent"],
    kind: "jump",
    backup: backupDomains("voice"),
  },
  {
    id: "voice-spoken-replies",
    label: "Spoken replies",
    description: "Choose when sessions and residents answer aloud and which inbox items they announce. Mute spoken replies during calls, or let them play, and keep what a call mutes to play after it. Turn playback on or off, choose a voice, and hear a sample question.",
    category: "voice",
    anchor: "voice/spoken-replies",
    keywords: ["voice picker", "automatic", "play sample", "speak aloud", "playback", "mute speech", "Apple", "system voice", "download", "Supertonic", "OpenRAIL-M",
      "work started", "completion acknowledgment", "direct answers", "answer aloud", "addressed spoken messages", "inbox announcements", "announce questions", "announce reports", "private announcements", "speaker voice",
      "call sign", "say call sign", "who is speaking", "speaker overlay", "live captions", "agent name", "hold during calls", "mute during calls", "play during calls", "call", "headphones", "zoom", "meeting"],
    kind: "jump",
    backup: backupDomains("voice"),
  },
  VOICE_SPEECH_SPEED_CONTROL,
  {
    id: "voice-plan-forms",
    label: "Plan forms by voice",
    description: "Let speech fill a plan-decision form, which still waits for submit.",
    category: "voice",
    anchor: "voice/plan-forms",
    keywords: ["plan", "decisions", "form", "fill", "request_plan_decisions"],
    kind: "jump",
    backup: backupDomains("voice"),
  },
  {
    id: "voice-focus-bring-forward",
    label: "Bring Mission Control forward",
    description: "When you say “focus”, “switch to” or “swap to” and a name while another app is in front, bring Mission Control forward with the cursor in that message box.",
    category: "voice",
    anchor: "voice/focus-bring-forward",
    keywords: ["focus", "focus command", "switch", "switch to", "swap", "swap to", "activate", "foreground", "front", "steal focus", "message box", "cursor"],
    kind: "jump",
    backup: backupDomains("voice"),
  },
  {
    id: "voice-focus-spoken",
    label: "Say who you focused",
    description: "After “focus”, “switch to” or “swap to” and a name opens a conversation, say one short line such as “You're talking to Steve.” in Mission Control's voice.",
    category: "voice",
    anchor: "voice/focus-spoken",
    keywords: ["focus", "focus command", "switch to", "swap to", "confirmation", "spoken", "aloud", "say", "announce"],
    kind: "jump",
    backup: backupDomains("voice"),
  },
  {
    id: "voice-heard-log",
    label: "Heard log",
    description: "Keeps the text of what voice heard on this Mac for 7 days, never audio, to improve routing. Clear it at any time.",
    category: "voice",
    anchor: "voice/heard-log",
    keywords: ["history", "transcript", "privacy", "retention", "dropped", "ignored", "recently heard", "clear log"],
    kind: "jump",
    backup: backupDomains("voice"),
  },
  {
    id: "grill-first-defaults",
    label: "Grill me first per task kind",
    description: "Which kinds of task start by interviewing you in rounds of decision forms.",
    category: "tasks",
    anchor: "tasks/grill-first",
    keywords: ["grill", "interview", "questions", "decisions", "before starting", "task kind", "per kind"],
    kind: "jump",
    backup: backupDomains("skills"),
  },
  {
    id: "worktree-policy",
    label: "Worktree policy",
    description: "How many worktrees each repository keeps, what stays in them between tasks, the setup command and how long unfinished work is saved.",
    category: "worktrees",
    anchor: "worktrees/policy",
    keywords: ["pool", "capacity", "setup", "argv", "repository", "disable", "recovery", "diff", "restore"],
    kind: "jump",
    backup: backupDomains("worktrees"),
  },
  {
    id: "task-worktree-retention-pause",
    label: "Pause task worktree retention",
    description: "Hold automatic returns of finished tasks' checkouts and pool slots while retention clocks keep running.",
    category: "worktrees",
    anchor: "worktrees/retention",
    keywords: ["retention", "pause", "worktree", "cleanup", "pool", "return"],
    kind: "jump",
    backup: backupDomains("worktrees"),
    featureFlag: AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID,
  },
  {
    id: "worktree-automatic-cleanup",
    label: "Automatic worktree cleanup",
    description: "Whether cleanup runs by itself, only reports what it would do (Dry run) or is off, and how long deleted folders can be restored.",
    category: "worktrees",
    anchor: "worktrees/automatic-cleanup",
    keywords: ["sweep", "cleanup", "dry run", "holding", "restore", "reclaim", "disk", "retention", "leftover", "lease", "ignored files", "legacy drain"],
    kind: "jump",
    backup: backupDomains("worktrees"),
    featureFlag: AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID,
  },
  {
    id: "native-worktree-pools",
    label: "Repository worktrees",
    description: "Find a repository, see its worktrees, and free, recheck or delete them.",
    category: "worktrees",
    anchor: "worktrees/native-pools",
    keywords: ["native worktree pools", "slot", "lease", "dirty", "occupied", "quarantine", "cleanup", "prune", "destroy", "return", "reconcile", "disk"],
    kind: "jump",
    backup: backupNotApplicable("operational-action"),
  },
  {
    id: "repository-index-directories",
    label: "Indexed repository directories",
    description: "Choose which machine directories Mission Control walks for git checkouts.",
    category: "setup",
    anchor: "setup/repositories-directories",
    keywords: ["repository", "index", "scan", "directory", "workspace", "folder"],
    kind: "jump",
    backup: backupDomains("repo-index"),
  },
  {
    id: "repository-index-add",
    label: "Add indexed directory",
    description: "Add another absolute or home-relative directory to repository discovery.",
    category: "setup",
    anchor: "setup/repositories-add",
    keywords: ["repository", "add", "path", "directory", "workspace", "folder"],
    kind: "jump",
    backup: backupDomains("repo-index"),
  },
  {
    id: "repository-clone-folder",
    label: "Clone folder",
    description: "Choose the folder repositories cloned from GitHub land in.",
    category: "setup",
    anchor: "setup/repositories-clone-folder",
    keywords: ["clone", "folder", "github", "repository", "directory"],
    kind: "jump",
    featureFlag: REPOSITORY_CLONE_FLAG_ID,
    // A folder on this machine: a snapshot from another one must not point clones at it.
    backup: backupNotApplicable("machine-local"),
  },
  {
    id: "repository-index-rescan",
    label: "Rescan repositories now",
    description: "Drop the repository discovery cache and walk the indexed directories now.",
    category: "setup",
    anchor: "setup/repositories-rescan",
    keywords: ["repository", "refresh", "rescan", "cache", "discovery"],
    kind: "jump",
    backup: backupDomains("repo-index"),
  },
  {
    id: "skills-enabled",
    label: "Enable Mission Control skills",
    description: "Master switch - symlink the skill set into every harness's skills directory.",
    category: "skills",
    anchor: "skills/enabled",
    keywords: ["skill", "slash command", "symlink", "master"],
    kind: "toggle",
    backup: backupDomains("skills"),
  },
  {
    id: "skills-global-install",
    label: "Also install for sessions Mission Control didn't start",
    description: "Link the skill set into every harness's global skills folder, so sessions you start yourself load it too.",
    category: "skills",
    anchor: "skills/global-install",
    keywords: ["skill", "global", "symlink", "machine-wide", "every session", "outside", "hand-started", "~/.claude/skills"],
    kind: "toggle",
    // A jump, not a flip: turning it on writes into the operator's home folders and reaches
    // sessions this app never launched, so the copy naming those folders must be on screen.
    risky: true,
    backup: backupDomains("skills"),
    featureFlag: SESSION_SCOPED_SKILLS_FLAG_ID,
  },
  {
    id: "skills-plan-storage", label: "Plan storage",
    description: "Keep complete new plans in the repository or the machine-local repository plan store.",
    category: "skills", anchor: "skills/plan-storage", keywords: ["plan", "local", "repository", "storage", "Markdown", "Git"],
    kind: "jump", backup: backupDomains("skills"),
  },
  {
    id: "skills-plan-html",
    label: "Commit generated HTML plan files",
    description: "Keep rendered plans locally or include HTML in Git for new managed plans.",
    category: "skills",
    anchor: "skills/commit-plan-html",
    keywords: ["plan", "HTML", "Markdown", "Git", "storage", "preview"],
    kind: "toggle",
    backup: backupDomains("skills"),
  },
  {
    id: "skills-catalog",
    label: "Skills catalog",
    description: "Which individual skills every session gets.",
    category: "skills",
    anchor: "skills/catalog",
    keywords: ["skill", "catalog", "slash command"],
    kind: "jump",
    backup: backupDomains("skills"),
  },
  {
    id: "skills-always-draft-pr",
    label: "Always create draft PRs",
    description: "Create draft pull requests through the skill and workflows; a human promotes them to ready for review.",
    category: "skills",
    anchor: "skills/always-draft-pr",
    keywords: ["pull request", "PR", "draft", "review", "workflow", "human"],
    kind: "toggle",
    backup: backupDomains("skills"),
  },
  {
    id: "skills-pull-request-writing",
    label: "Pull request writing instructions",
    description: "Review, edit or import the Markdown used to draft pull requests on this machine.",
    category: "skills",
    anchor: "skills/pull-request-writing",
    keywords: ["pull request", "Markdown", "SKILL.md", "personal copy"],
    kind: "jump",
    backup: backupDomains("skills"),
    featureFlag: PULL_REQUEST_WRITING_FLAG_ID,
  },
  {
    id: "standing-instructions-default",
    label: "Standing instructions for every repository",
    description: "The machine-wide text a session gets when its checkout has no rule of its own.",
    category: "standing-instructions",
    anchor: "standing-instructions/default",
    keywords: ["instruction", "prompt", "default", "global", "preamble", "always"],
    kind: "jump",
    backup: backupDomains("standing-instructions"),
  },
  {
    id: "standing-instructions-residents",
    label: "Standing instructions for residents",
    description: "Shared instructions sent when Mission Control launches a resident.",
    category: "standing-instructions",
    anchor: "standing-instructions/residents",
    keywords: ["resident", "instruction", "prompt", "every resident", "restart"],
    kind: "jump",
    backup: backupDomains("standing-instructions"),
    featureFlag: RESIDENT_STANDING_INSTRUCTIONS_FLAG_ID,
  },
  {
    id: "standing-instructions-repositories",
    label: "Standing instructions per repository",
    description: "One box per checkout, sent to every session Mission Control opens into it.",
    category: "standing-instructions",
    anchor: "standing-instructions/repositories",
    keywords: ["instruction", "repository", "override", "inherited", "per-repo", "rule"],
    kind: "jump",
    backup: backupDomains("standing-instructions"),
  },
  {
    id: "reports-guidance",
    label: "Report guidance",
    description: "The text that tells agents when to post a report. Sessions started after a change use it; Reset to default puts the shipped text back.",
    category: "reports",
    anchor: "reports/guidance",
    keywords: ["report", "guidance", "when to report", "post_report", "reset", "default", "chatty"],
    kind: "jump",
    backup: backupDomains("reports"),
  },
  {
    id: "reports-muted",
    label: "Muted agents",
    description: "Agents whose reports raise no notification and are not listed in the inbox. Unmute one to list its reports again.",
    category: "reports",
    anchor: "reports/muted",
    keywords: ["mute", "unmute", "muted", "silence", "noisy", "agent", "report"],
    kind: "jump",
    // Muting is an action on a report card, recorded in its own table; a settings snapshot
    // restored onto another installation would name agents that never ran there.
    backup: backupNotApplicable("operational-action"),
  },
  INBOX_WRITTEN_DETAIL_CONTROL,
  INBOX_AUTOMATIC_SUMMARIES_CONTROL,
  ...INBOX_CATEGORY_CONTROLS,
  {
    id: "inbox-workflow-alerts",
    label: "Workflow desktop alerts",
    description: "Choose desktop alerts for hard blocks or for hard blocks and stalls.",
    category: "inbox",
    anchor: "inbox/workflow-alerts",
    requiredFlags: [WORKFLOW_INBOX_CARDS_FLAG_ID],
    keywords: ["workflow", "stall", "desktop", "notifications"],
    kind: "jump",
    backup: backupDomains("ui"),
  },
  {
    id: "inbox-workflow-stall",
    label: "Workflow stall threshold",
    description: "How many minutes a workflow can wait without progress before appearing in the Inbox.",
    category: "inbox",
    anchor: "inbox/workflow-stall",
    requiredFlags: [...inboxCategoryRequiredFlags("workflowRuns")],
    keywords: ["workflow", "stall", "minutes", "threshold"],
    kind: "jump",
    backup: backupDomains("ui"),
  },
  // Settings > Achievements, drawn while the `achievements` preview is on. Jumps rather than
  // toggles: the off switch shows a note during the preview, and the chime row sits beside its
  // Hear it button, which a flip from the palette would leave behind. Both keys stay
  // `operational` in `app-config-entries.ts` (the Phase 1 contract), so a settings backup never
  // carries or restores them.
  {
    id: "achievements-show",
    label: "Show achievements",
    description: "The achievements page, its links and every celebration. Off, progress is still tracked on this machine.",
    category: "achievements",
    anchor: "achievements/show",
    keywords: ["achievements", "off switch", "hide", "level", "goals"],
    kind: "jump",
    backup: backupNotApplicable("operational-action"),
  },
  {
    id: "achievements-chime",
    label: "Achievements chime",
    description: "Play a chime when you unlock something, distinct from the voice routing chime.",
    category: "achievements",
    anchor: "achievements/chime",
    keywords: ["achievements", "chime", "sound", "unlock", "hear it", "audio"],
    kind: "jump",
    backup: backupNotApplicable("operational-action"),
  },
  {
    id: "cost-track",
    label: "Track Claude estimated cost",
    description: "Write a telemetry env block so sessions report usage to the daemon.",
    category: "cost",
    anchor: "cost/track",
    keywords: ["telemetry", "otel", "usage", "spend", "money", "estimate"],
    kind: "toggle",
    backup: backupDomains("cost"),
  },
  {
    id: "cost-interval",
    label: "Export interval",
    description: "How often each session reports its usage.",
    category: "cost",
    anchor: "cost/interval",
    keywords: ["telemetry", "frequency", "seconds", "interval"],
    kind: "jump",
    backup: backupDomains("cost"),
  },
  {
    id: "cost-view",
    label: "Lead with",
    description: "Whether the topbar's usage strip leads with estimated cost or plan usage.",
    category: "cost",
    anchor: "cost/view",
    keywords: ["topbar", "usd", "dollars", "plan", "tokens", "strip"],
    kind: "jump",
    backup: backupDomains("cost"),
  },
  {
    id: "cost-size-bands",
    label: "Pull request sizes",
    description: "Changed lines that make a low or medium pull request.",
    category: "cost",
    anchor: COST_DASHBOARD_ANCHORS[0],
    keywords: ["cost dashboard", "pull request", "size", "lines", "low", "medium", "high", "pr"],
    kind: "jump",
    featureFlag: COST_DASHBOARD_FLAG_ID,
    backup: backupDomains("cost-dashboard"),
  },
  {
    id: "cost-ignored-paths",
    label: "Files that do not count",
    description: "Files left out of a pull request's size.",
    category: "cost",
    anchor: COST_DASHBOARD_ANCHORS[1],
    keywords: ["cost dashboard", "pull request", "ignore", "generated", "lock file", "snapshot", "vendor", "lines", "pattern"],
    kind: "jump",
    featureFlag: COST_DASHBOARD_FLAG_ID,
    backup: backupDomains("cost-dashboard"),
  },
  {
    id: "telemetry-collect",
    label: "Collect telemetry on this machine",
    description: "Record Mission Control's own activity locally. Nothing is sent anywhere.",
    category: "telemetry",
    anchor: "telemetry/collect",
    keywords: ["opentelemetry", "otel", "metrics", "traces", "privacy", "consent", "opt in"],
    // A jump, not a flip, and marked risky so it stays one. This is a consent decision, and its
    // consent copy - local-only means local-only, a destination is a separate decision - has to
    // be on screen when it changes. The D5 exemption exists for exactly this shape of switch.
    kind: "jump",
    risky: true,
    backup: backupNotApplicable("operational-action"),
  },
  {
    id: "telemetry-user",
    label: "Send telemetry to your own backend",
    description: "An OTLP/HTTP endpoint you run, with its own opt-in and its own queue.",
    category: "telemetry",
    anchor: "telemetry/user",
    keywords: ["otlp", "collector", "endpoint", "export", "grafana", "prometheus", "credential"],
    kind: "jump",
    backup: backupNotApplicable("operational-action"),
  },
  {
    id: "telemetry-product",
    label: "Share anonymous product analytics",
    description:
      "A separate opt-in with its own identity and queue. Needs the address of a collector you run.",
    category: "telemetry",
    anchor: "telemetry/product",
    keywords: ["analytics", "anonymous", "product", "share", "opt in", "privacy"],
    kind: "jump",
    risky: true,
    backup: backupNotApplicable("operational-action"),
  },
  {
    id: "telemetry-identity",
    label: "Telemetry installation pseudonym",
    description: "What this installation reports itself as, and how to reset it.",
    category: "telemetry",
    anchor: "telemetry/identity",
    keywords: ["identity", "pseudonym", "installation", "reset", "anonymous"],
    kind: "jump",
    backup: backupNotApplicable("operational-action"),
  },
  {
    id: "storage-overview",
    label: "Disk use",
    description: "What Mission Control keeps on this machine by category, measured, and the volume's free space.",
    category: "storage",
    anchor: "storage/overview",
    keywords: ["disk", "space", "size", "usage", "gib", "volume", "free space", "measure", "state directory"],
    kind: "jump",
    backup: backupNotApplicable("derived-status"),
  },
  {
    id: "database-backups",
    label: "Database backups",
    description: "Backup interval, how many copies are kept, how old and how large they may grow, Back up now, and the kept copies.",
    category: "storage",
    anchor: "storage/backups",
    keywords: [
      "backup",
      "back up now",
      "interval",
      "hourly",
      "pre-migration",
      "retention",
      "copies",
      "age",
      "budget",
      "size",
      "recovery",
      "disk",
      "database",
    ],
    kind: "jump",
    backup: backupDomains("database-backups"),
  },
  {
    id: "storage-pool-caches",
    label: "Idle-cache budget",
    description: "How much idle native-pool cache may stay warm across every pool, and how many warm slots each pool keeps.",
    category: "storage",
    anchor: "storage/pool-caches",
    keywords: ["pool", "worktree", "slot", "idle", "cache", "warm", "budget", "node_modules", "disk"],
    kind: "jump",
    backup: backupDomains("storage-limits"),
  },
  {
    id: "storage-cleanup",
    label: "Storage cleanup",
    description: "The exact idle slots the budget would remove, what they free, and what blocks the rest.",
    category: "storage",
    anchor: "storage/cleanup",
    keywords: ["cleanup", "clean up", "reclaim", "remove", "prune", "free space", "disk"],
    kind: "jump",
    backup: backupNotApplicable("operational-action"),
  },
  {
    id: "storage-limits",
    label: "Storage limits and warnings",
    description: "A size limit, a free-space floor, and whether a banner or desktop notification warns.",
    category: "storage",
    anchor: "storage/limits",
    keywords: ["limit", "warning", "low space", "free space", "floor", "notification", "banner", "disk full"],
    kind: "jump",
    backup: backupDomains("storage-limits"),
  },
  {
    id: "storage-problems",
    label: "Storage problems",
    description: "Failed backups, low free space and the size limit, each linked to where it is fixed.",
    category: "storage",
    anchor: "storage/problems",
    keywords: ["problem", "failed", "backup failed", "disk", "warning", "low space"],
    kind: "jump",
    backup: backupNotApplicable("derived-status"),
  },
  {
    id: "restore-settings",
    label: "Restore settings",
    description: "Preview and restore an owner-only automatic snapshot.",
    category: "restore",
    anchor: "restore/snapshots",
    keywords: ["backup", "snapshot", "recovery", "rollback", "safety"],
    kind: "jump",
    backup: backupNotApplicable("operational-action"),
  },
  {
    id: "foreman-tier",
    label: "Cheap tier",
    description: "Whether the Foreman answers the easy prompts itself - off, shadow, or on.",
    category: "foreman",
    anchor: "foreman/cheap-tier",
    keywords: ["triage", "shadow", "router", "auto-responder"],
    kind: "jump",
    backup: backupDomains("foreman", "foreman-instructions"),
  },
  {
    id: "foreman-skip-scout-wrapup",
    label: "Skip automatic completion for Scout tasks",
    description: "Keep Scout findings out of Ship it, No-Mistakes Review, and Straight to PR.",
    category: "foreman",
    anchor: "foreman/skip-scout-wrapup",
    keywords: ["scout", "kind", "wrap up", "workflow", "pull request", "ship it"],
    kind: "jump",
    backup: backupDomains("foreman"),
  },
  {
    id: "foreman-skip-review-artifact-wrapup",
    label: "Skip automatic completion for mockups and review artifacts",
    description: "Keep review-only deliverables out of automatic shipping actions.",
    category: "foreman",
    anchor: "foreman/skip-review-artifact-wrapup",
    keywords: [
      "mockup",
      "wireframe",
      "prototype",
      "report",
      "plan",
      "review artifact",
      "workflow",
      "pull request",
    ],
    kind: "jump",
    backup: backupDomains("foreman"),
  },
  {
    id: "foreman-auto-submit-unstarted-workflows",
    label: "Auto-submit idle bound workflows",
    description:
      "Start a bound Foreman Complete workflow that has not started once Foreman's one continuation has had the quiet window to land.",
    category: "foreman",
    anchor: "foreman/auto-submit-unstarted-workflows",
    keywords: ["workflow", "auto-submit", "bound", "unstarted", "idle", "countdown", "hold", "Foreman Complete"],
    kind: "jump",
    featureFlag: WORKFLOW_AUTO_SUBMIT_FLAG_ID,
    backup: backupDomains("foreman"),
  },
  {
    id: "foreman-ship-recovery-minutes",
    label: "Pre-PR ship recovery wait",
    description: "Set the quiet window before Foreman resumes an eligible managed Ship task.",
    category: "foreman",
    anchor: "foreman/ship-recovery-minutes",
    keywords: ["ship", "recovery", "idle", "quiet", "minutes", "pull request", "escalation"],
    kind: "jump",
    backup: backupDomains("foreman"),
  },
  {
    id: "foreman-episodes",
    label: "Foreman decisions",
    description: "Every prompt Foreman has decided on, across every session, newest first.",
    category: "foreman",
    anchor: "foreman/episodes",
    keywords: ["episode", "decision", "answered", "escalated", "shadow", "ledger", "history"],
    kind: "jump",
    backup: backupNotApplicable("derived-status"),
  },
  {
    id: "foreman-intent-changes",
    label: "Intent changes",
    description: "Intent changes applied without your click, across every session, newest first, with Diff and Revert.",
    category: "foreman",
    anchor: "foreman/intent-changes",
    keywords: ["intent", "goal", "objective", "classifier", "carried over", "revert", "no click", "ledger", "history"],
    kind: "jump",
    backup: backupNotApplicable("derived-status"),
    featureFlag: EDITABLE_INTENT_FLAG_ID,
  },
  {
    id: "workflow-live-delivery",
    label: "Enable Live workflow delivery",
    description: "Whether Persona repairs may be typed into agent sessions, or only previewed.",
    category: "workflows",
    anchor: "workflows/live-delivery",
    keywords: ["live delivery", "workflow", "repair", "paste", "preview", "persona"],
    kind: "toggle",
    backup: backupDomains("workflow-policy"),
    // Risky for the Inspector master switch's reason in a local key: flipping it anonymously
    // from a search row would arm a paste into somebody's live session with the consent copy
    // off screen. It always jumps to the panel.
    risky: true,
  },
  {
    id: "workflow-default-engine",
    label: "Default workflows",
    description: "Whether new tasks use Mission Control's V1 or V2 workflows when you didn't choose one.",
    category: "workflows",
    anchor: "workflows/default-engine",
    keywords: ["v1", "v2", "default", "engine", "built-in", "workflows v2", "switch", "ship it"],
    kind: "jump",
    backup: backupDomains("workflow-policy"),
    featureFlag: WORKFLOWS_V2_FLAG_ID,
  },
  {
    id: "workflow-v2-next-to-v1",
    label: "V2 next to V1",
    description: "How the runs of each engine went: finished, needed you, time to the pull request, rounds and judges.",
    category: "workflows",
    anchor: "workflows/engines",
    keywords: ["v1", "v2", "compare", "comparison", "runs", "rounds", "pull request", "judges", "history"],
    kind: "jump",
    backup: backupNotApplicable("derived-status"),
    featureFlag: WORKFLOWS_V2_FLAG_ID,
  },
  {
    id: "workflow-judge-passes",
    label: "Skip judges that already passed",
    description: "Keep earned judge passes across repair rounds of the same workflow run.",
    category: "workflows",
    anchor: "workflows/judge-passes",
    keywords: ["judge", "persona", "pass", "skip", "round", "repair"],
    kind: "jump",
    backup: backupDomains("workflow-policy"),
  },
  {
    id: "workflow-check-concurrency",
    label: "Checks at once",
    description: "How many local workflow checks (typecheck, lint, test) run at the same time across every run.",
    category: "workflows",
    anchor: "workflows/check-concurrency",
    keywords: ["check", "checks", "concurrency", "parallel", "queue", "queued", "slot", "builds", "typecheck", "lint", "test", "coderabbit"],
    kind: "jump",
    backup: backupDomains("workflow-policy"),
  },
  {
    id: "workflow-auto-trust",
    label: "Trust repositories Claude Code starts in",
    description: "Add the repository a Claude Code session starts in to the Workflows allowlist.",
    category: "workflows",
    anchor: "workflows/allowlist",
    keywords: ["trust", "auto", "automatic", "repository", "allowlist", "claude code", "headless", "terminal"],
    kind: "jump",
    backup: backupDomains("workflow-policy"),
  },
  {
    id: "workflow-allowlist",
    label: "Workflow allowed repositories",
    // Still a `workflows` row, and it still lands on `workflows/allowlist`, because that is
    // where an operator asking this question is going: the card names the count and carries
    // the Manage-in-Trust link. Pointing the row straight at `trust/matrix` would skip the
    // sentence explaining that one grant covers both delivery and checks.
    description: "Where Live delivery may send and Command nodes may run. Granted in Trust.",
    category: "workflows",
    anchor: "workflows/allowlist",
    keywords: ["allowlist", "repo", "repository", "workflow", "live delivery", "grant", "trust"],
    kind: "jump",
    backup: backupDomains("workflow-policy"),
  },
  {
    id: "workflow-test-evidence",
    label: "Test evidence readiness",
    description:
      "First Auditor acceptance, preflight interceptions, refinements, overrides and disagreements.",
    category: "workflows",
    anchor: "workflows/test-evidence",
    keywords: [
      "test evidence", "auditor", "readiness", "rejection", "first pass", "screenshot",
      "artifact", "evidence", "overreach", "telemetry", "override", "interception",
      "refinement", "unavailable", "disagreement", "evaluator",
    ],
    kind: "jump",
    backup: backupNotApplicable("derived-status"),
  },
  {
    id: "workflow-checks",
    label: "Allow workflow Commands",
    description: "Whether a Command node may run its configured argv, executing branch-authored code.",
    category: "workflows",
    // The anchor is unchanged and permanently so: it is a kept link, and the control it names
    // is the same machine-wide switch it always was. Only the words on it moved.
    anchor: "workflows/checks",
    keywords: [
      "check", "command", "test", "lint", "typecheck", "build", "documentation", "gate", "exit code", "allow",
      "pause",
    ],
    kind: "toggle",
    backup: backupDomains("workflow-policy"),
    // Risky for the same reason Live delivery is, and more so: this one authorizes running
    // code the reviewed branch supplies, with the daemon's filesystem authority.
    risky: true,
  },
  {
    // Kept under its old id and keywords, pointed at the card that now says where the catalog
    // went. An operator searching "check commands" for a table this panel no longer has is
    // exactly who this row exists for, and dropping it would answer them with nothing.
    id: "workflow-check-commands",
    label: "What each Command runs",
    description: "The configured workflow command argvs - authored in Library › Commands.",
    category: "workflows",
    anchor: "workflows/command-catalog",
    keywords: [
      "check", "command", "argv", "slot", "test", "lint", "typecheck", "build", "documentation", "repo",
      "override", "default", "library",
    ],
    kind: "jump",
    backup: backupDomains("workflow-commands"),
  },
  {
    id: "workflow-retention",
    label: "Workflow run retention",
    description: "How long raw evidence and finished run history are kept before a sweep prunes them.",
    category: "workflows",
    anchor: "workflows/retention",
    keywords: ["retention", "history", "evidence", "prune", "sweep", "compact", "delete"],
    kind: "jump",
    backup: backupDomains("workflow-policy"),
  },
  {
    id: "workflow-health",
    label: "Workflow health",
    description: "Active runs, queued Persona calls, waiting deliveries, and the last sweep.",
    category: "workflows",
    anchor: "workflows/health",
    keywords: ["health", "queue", "deliveries", "recovery", "sweep", "counters"],
    kind: "jump",
    backup: backupNotApplicable("derived-status"),
  },
  {
    id: "task-sources",
    label: "Task sources",
    description: "The upstreams that pull work into the backlog.",
    category: "task-sources",
    anchor: "task-sources/sources",
    keywords: ["github issues", "sweep", "backlog", "import", "upstream"],
    kind: "jump",
    backup: backupDomains("task-sources"),
  },
  {
    id: "conductor-repos",
    label: "Conductor repositories",
    description: "The repository directory: which checkouts Conductor manages, and which are observed.",
    category: "conductor",
    anchor: "conductor/repos",
    keywords: ["ai-conductor", "pipeline", "sdlc", "engine", "repository", "consent", "observe", "directory"],
    kind: "jump",
    backup: backupDomains("pipelines"),
  },
  // The other five anchors this panel renders. It drew six and indexed one, so the engine,
  // the master switch, the Engineer host and Foreman triage were reachable only by opening
  // the category and scrolling - which is what the palette exists to replace. Every one is
  // a `jump`: none is a boolean the palette could honestly flip from a search row, and the
  // consent switch is exactly the kind whose copy has to be on screen when it moves.
  {
    id: "conductor-overview",
    label: "Conductor commissioning",
    description: "Where an external SDLC engine's setup stands: engine, registration, observation.",
    category: "conductor",
    anchor: "conductor/pipelines",
    keywords: ["ai-conductor", "pipeline", "sdlc", "commissioning", "setup", "register", "overview"],
    kind: "jump",
    backup: backupNotApplicable("derived-status"),
  },
  {
    id: "conductor-detection",
    label: "Conductor engine detection",
    description: "Whether conduct-ts was found, where, which version, and which registry it read.",
    category: "conductor",
    anchor: "conductor/detection",
    keywords: ["conduct-ts", "engine", "install", "installer", "version", "registry", "probe", "path"],
    kind: "jump",
    backup: backupNotApplicable("derived-status"),
  },
  {
    id: "conductor-enabled",
    label: "Observe Conductor pipelines",
    description: "The master consent switch for reading any Conductor pipeline state at all.",
    category: "conductor",
    anchor: "conductor/enabled",
    keywords: ["observe", "consent", "master switch", "pipeline", "ai-conductor", "read"],
    kind: "jump",
    backup: backupDomains("pipelines"),
  },
  {
    id: "conductor-launch-runtime",
    label: "Conductor Engineer host",
    description: "Which Mission Control host starts Engineer: the managed Agent SDK, or a terminal.",
    category: "conductor",
    anchor: "conductor/launch-runtime",
    keywords: ["engineer", "launch", "runtime", "agent sdk", "terminal", "host", "pipeline"],
    kind: "jump",
    backup: backupDomains("pipelines"),
  },
  {
    id: "conductor-foreman-triage",
    label: "Foreman pipeline triage",
    description: "Whether Foreman may unpark mechanical pipeline halts on its own.",
    category: "conductor",
    anchor: "conductor/foreman-triage",
    keywords: ["foreman", "triage", "halt", "unpark", "mechanical", "pipeline"],
    kind: "jump",
    backup: backupDomains("pipelines"),
  },
  // This is the first configurable group on the Models page: people most often arrive to
  // decide what their plan, ship, scout, or chat tasks launch with.
  {
    id: "task-kind-defaults",
    label: "Agent, model and effort per task kind",
    description: "What a dispatched plan, ship, scout or chat task is filed on and launches with.",
    category: "models",
    anchor: "models/task-kinds",
    // Kind names appear only inside phrases ("plan model"), never as the bare ids. Listing
    // them bare would restate the kind vocabulary outside its registry, which
    // `task-kinds.test.ts` refuses precisely so a stale copy cannot silently drop a kind.
    keywords: [
      "task kind",
      "plan model",
      "plan agent",
      "ship model",
      "scout model",
      "chat model",
      "dispatch default",
      "harness",
      "agent",
      "effort",
      "reasoning",
      "per kind",
      "inherit",
    ],
    kind: "jump",
    backup: backupDomains("harnesses"),
  },
  {
    id: "llm-jobs",
    label: "Background job providers and models",
    description: "The default provider, and a provider and a model per job - titling, goals, digests, workflow context.",
    category: "models",
    anchor: "models/jobs",
    keywords: [
      "title",
      "goal",
      "digest",
      "workflow",
      "voice routing",
      "provider",
      "default provider",
      "app-wide provider",
      "runner",
      "job",
      "per job",
      "reasoning effort",
      "override",
      "inherit",
    ],
    kind: "jump",
    backup: backupDomains("models"),
  },
  // Re-pointed here from the Foreman and GitHub Inspector categories when their model
  // controls moved. The IDS are unchanged - `foreman-models` and `review-model` are the keys
  // a keybinding is stored under (`BINDABLE_CONTROL_IDS`), so renaming one to match its new
  // home would silently orphan a chord somebody had bound. Only the category and the anchor
  // move, which is exactly what changed.
  {
    id: "foreman-models",
    label: "Foreman provider and models",
    description: "The provider and the four models behind Review, Verify, Triage, and Backlog.",
    category: "models",
    anchor: "models/foreman",
    keywords: [
      "foreman",
      "model",
      "review",
      "verify",
      "triage",
      "backlog",
      "provider",
      "runner",
      "per role",
      "reasoning effort",
      "inherit",
    ],
    kind: "jump",
    backup: backupDomains("foreman"),
  },
  {
    id: "review-model",
    label: "GitHub Inspector review model",
    description: "The provider and model GitHub Inspector reviews pull requests with.",
    category: "models",
    anchor: "models/inspector",
    keywords: ["inspector", "github", "model", "reasoning effort", "provider", "runner", "review", "pull request"],
    kind: "jump",
    backup: backupDomains("inspector"),
  },
  {
    id: "inspector-enabled",
    label: "Run GitHub Inspector",
    description: "Whether GitHub Inspector reviews the pull requests we open remotely.",
    category: "inspector",
    anchor: "inspector/enabled",
    keywords: ["review", "pull request", "pr", "enable"],
    kind: "toggle",
    backup: backupDomains("inspector"),
    risky: true,
  },
  {
    id: "inspector-mode",
    label: "GitHub Inspector mode",
    description: "Dry run - record findings and post nothing - or live, posting review comments.",
    category: "inspector",
    anchor: "inspector/mode",
    keywords: ["dry run", "live", "publish", "post", "comments"],
    kind: "jump",
    backup: backupDomains("inspector"),
    risky: true,
  },
  SHIPPING_LIFECYCLE_CONTROL,
  {
    id: "yolo",
    label: "YOLO mode",
    description: "Whether clean pull requests we open merge themselves.",
    category: "shipping",
    anchor: "shipping/yolo",
    keywords: ["auto merge", "automerge", "ship", "self-merge"],
    kind: "toggle",
    backup: backupDomains("shipping"),
    risky: true,
  },
  {
    id: "soak",
    label: "Soak time",
    description: "Minutes a clean pull request stays open before it may merge.",
    category: "shipping",
    anchor: "shipping/soak",
    keywords: ["soak", "window", "delay", "minutes", "wait"],
    kind: "jump",
    backup: backupDomains("shipping"),
  },
  {
    id: "merge-method",
    label: "How to merge",
    description: "Squash, merge commit, or rebase.",
    category: "shipping",
    anchor: "shipping/method",
    keywords: ["squash", "rebase", "merge commit", "method"],
    kind: "jump",
    backup: backupDomains("shipping"),
  },
  {
    id: "stacked-pull-requests",
    label: "Stacked pull requests",
    description: "Whether a same-repository dependent starts on its prerequisite's open pull request or waits for it to merge.",
    category: "shipping",
    anchor: "shipping/stacking",
    keywords: ["stack", "stacked", "dependency", "dependent", "base branch", "parent", "after merge", "depth"],
    kind: "jump",
    backup: backupDomains("shipping"),
  },
  {
    id: "session-settings-access",
    ...SESSION_SETTINGS_ACCESS,
    category: "trust",
    kind: "toggle",
    risky: true,
    backup: backupNotApplicable("operational-action"),
  },
  {
    id: "trust-grants",
    label: "Trust grants",
    description: "Which repositories each subsystem may act in.",
    category: "trust",
    anchor: "trust/matrix",
    keywords: ["allowlist", "repo", "repository", "permission", "grant", "matrix"],
    kind: "jump",
    backup: backupDomains("ui", "foreman", "workflow-policy", "inspector", "shipping"),
  },
  {
    id: "trusted-folders",
    label: "Trusted folders",
    description: "Trust a whole folder such as ~/code: every repository inside it, at any depth, gets Foreman, Workflows and GitHub Inspector.",
    category: "trust",
    anchor: "trust/folders",
    keywords: ["folder", "directory", "workspace", "code", "trust folder", "whole folder", "allowlist", "indexed"],
    kind: "jump",
    featureFlag: TRUSTED_FOLDERS_FLAG_ID,
    // A trusted folder is an entry in the Foreman, Workflows and GitHub Inspector allowlists,
    // and trusting a folder outside the index also adds it to the indexed directories.
    backup: backupDomains("foreman", "workflow-policy", "inspector", "repo-index"),
  },
];

/**
 * The indexed controls drawn under these flags. A control on a category that is not drawn -
 * Conductor's, while the ai-conductor integration is hidden, or Task shaping's while its flag
 * is off - would be a search hit that leads nowhere, so it is not offered. Read through the
 * category gate, live, never frozen at module load.
 */
export function settingsControls(flags: FeatureFlagsConfig): readonly SettingsControl[] {
  const titleBar = resolveFeatureFlag(INBOX_TITLE_BAR_FLAG_ID, flags);
  return ALL_SETTINGS_CONTROLS
    .filter((control) =>
      !control.withheld
      && settingsCategoryAvailable(control.category, flags)
      && (!control.featureFlag || resolveFeatureFlag(control.featureFlag, flags))
      && (!control.requiredFlags || control.requiredFlags.every((flag) => resolveFeatureFlag(flag, flags))))
    .map((control) =>
      control.id === "reports-muted" && titleBar
        ? {
            ...control,
            description: "Agents whose reports raise no notification or spoken announcement. Their reports stay listed in the inbox; unmute one to notify again.",
          }
        : control);
}

/**
 * The control ids the page is expected to wire a boolean binding for: every `"toggle"`
 * that is not risky, on a category this build offers. The page builds its
 * `Map<controlId, ToggleBinding>` for exactly these (see `SettingsPage`), so a risky control
 * can never receive a binding and can never flip from a search result - it degrades to a
 * jump. Exported so the test can pin that without reaching into the page's runtime wiring.
 * Whether a control can be bound is a fact about the control, so no flag changes it.
 */
export const BINDABLE_CONTROL_IDS: readonly string[] = ALL_SETTINGS_CONTROLS.filter(
  (c) => settingsCategoryInBuild(c.category) && c.kind === "toggle" && !c.risky,
).map((c) => c.id);
