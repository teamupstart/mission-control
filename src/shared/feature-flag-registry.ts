import { ENTERPRISE_PACKAGES_FLAG } from "./enterprise-packages.ts";
import type { FeatureFlagDefinition } from "./feature-flags.ts";
import { VOICE_CONVERSATION_FLAG, VOICE_FORM_FILL_FLAG, VOICE_CARD_FILL_FLAG, VOICE_LOCAL_HOLDS_FLAG, VOICE_FIRST_PREVIEW_HOLD_FLAG, VOICE_FLAG, VOICE_PREFIX_RECOVERY_FLAG, VOICE_SURFACE_PLACEMENT_FLAG } from "./voice.ts";
import { VOICE_ANSWER_LENGTH_FLAG, VOICE_SPEAKER_OVERLAY_FLAG, VOICE_SPOKEN_REPLIES_FLAG } from "./voice-announcements.ts";
import { VOICE_INBOX_REPLIES_FLAG } from "./voice-replies.ts";
import { VOICE_CUSTOM_WORDS_FLAG } from "./voice-custom-words.ts";
import { VOICE_WAKE_WORD_FLAG } from "./voice-wake-word.ts";
import { REPO_SETUP_FLAG_ID } from "./repo-setup.ts";

/** The one owner of the headless-mode flag id: the gates and the shared contracts import it from here. */
export const HEADLESS_MODE_FLAG_ID = "headless-mode" as const;

/**
 * The one owner of the One-press shortcuts preview's id: one combination per headless screen, and the
 * right pane renamed Sessions. It does nothing without Headless mode.
 * See `docs/headless-mode.md#one-press-shortcuts-preview`.
 */
export const ONE_PRESS_SHORTCUTS_FLAG_ID = "one-press-shortcuts" as const;

/** The one owner of the session-awaiting flag id: the daemon gates and the dashboard import it. */

/** Preview for the Scouts reader's prompt divider and full reader view. */
export const SCOUT_READER_LAYOUT_FLAG_ID = "scout-reader-layout" as const;
export const WORKFLOWS_V2_FLAG_ID = "workflows-v2" as const;
/** Gates the plugin system: Settings > Plugins, its routes and its live list. */
export const PLUGINS_FLAG_ID = "plugins" as const;

/** Preview for the top bar's figure of workflow runs with something running. */
export const TOP_BAR_WORKFLOWS_FLAG_ID = "top-bar-workflows" as const;

/** Default-on flag for the fenced code block Copy button. */
export const CODE_BLOCK_COPY_FLAG_ID = "code-block-copy" as const;

export const PERSONA_REPOSITORY_ACCESS_FLAG_ID = "persona-repository-access" as const;

export const SETUP_TOURS_FLAG_ID = "setup-tours" as const;

export const BUG_FIX_INSPECTOR_FLAG_ID = "bug-fix-inspector" as const;
export const GITHUB_KIND_MAPPING_EDITOR_FLAG_ID = "github-kind-mapping-editor" as const;
export const TASK_SOURCE_SYNC_REVIEW_FLAG_ID = "task-source-sync-review" as const;

/**
 * Opt-in: Enable all (and so Alpha updates) never turns it on. The id moved from the retired
 * `local-inspector`, so every stored choice, including an explicit on, stops resolving at
 * upgrade; the stored key itself is dropped on the next feature-flag write. Each operator turns
 * it on again by hand. See `docs/feature-flags.md#opt-in-flags`.
 */
export const LOCAL_INSPECTOR_FLAG_ID = "local-inspector-opt-in" as const;
export const INSPECTOR_RECOVERY_FLAG_ID = "local-inspector-recovery" as const;
export const PULL_REQUEST_WRITING_FLAG_ID = "pull-request-writing" as const;
export const INSPECTOR_REVIEW_RECOVERY_FLAG_ID = "inspector-review-recovery" as const;

/** The one owner of the task shaping preview's id. Every shaping surface rides it. */
export const TASK_SHAPING_FLAG_ID = "task-shaping" as const;
export const RESIDENT_STANDING_INSTRUCTIONS_FLAG_ID = "resident-standing-instructions" as const;

/**
 * The one owner of the shaper sign-in preview's id. A remote shaper whose server carries the
 * `auth` marker is called only while it is on and signed in. See `docs/task-shaping.md`.
 */
export const SHAPER_SIGN_IN_FLAG_ID = "shaper-sign-in" as const;

/**
 * The one owner of the guidance matching preview's id. Setup review of repository membership,
 * saved choices and the evidence collector run only while it is on and a selector's manifest has
 * opted in (`guidanceMatching.enabled`), and so does cached dispatch, which applies the saved choices
 * at launch (`src/server/shaping/guidance/dispatch.ts`). Saved choices are not applied while it is off.
 * See `docs/task-shaping.md#guidance-matching`.
 */
export const GUIDANCE_MATCHING_FLAG_ID = "guidance-matching" as const;

export const RESIDENT_CARD_NAMES_FLAG_ID = "resident-card-names" as const;
export const RESIDENT_LOOP_SETTINGS_FLAG_ID = "resident-loop-settings" as const;

/**
 * The one owner of the resident model fallback flag's id, on by default. While it is on, a resident profile
 * may name a second harness, model and effort that a run moves to when its primary is unavailable
 * at launch or out of usage mid-run, and returns from at a later wake. Off, a stored fallback is
 * ignored at launch and at turn end, and the editor hides it. See
 * `docs/residents.md#model-fallback`.
 */
export const RESIDENT_MODEL_FALLBACK_FLAG_ID = "resident-model-fallback" as const;

export const RELAYED_GOAL_FLAG = "relayed-goal-amendments" as const;
/**
 * The one owner of the Editable intent flag's id: a session's Intent tab, its edit and read
 * routes, `mctl`'s intent door and the intent notice. The change log records either way. See
 * `docs/sessions.md#the-intent-tab`.
 */
export const EDITABLE_INTENT_FLAG_ID = "editable-intent" as const;
/**
 * The one owner of the split Worktrees settings page's flag id: `SettingsPage` picks the panel by
 * it and the Inbox's Worktrees link picks its anchor. See `docs/worktrees-and-checks.md`.
 */
export const WORKTREES_SPLIT_VIEW_FLAG_ID = "worktrees-split-view" as const;
/**
 * The one owner of the unstarted-workflow safety net's flag id: the daemon's stall projection, the
 * Submit now and Accept intent and start workflow routes, the inbox row and the bind chip all gate
 * on it. See `docs/workflows.md#when-a-bound-workflow-has-not-started`.
 */
export const WORKFLOW_AUTO_SUBMIT_FLAG_ID = "foreman-workflow-auto-submit" as const;
export const WORKFLOW_HISTORY_RETENTION_FLAG = "workflow-history-retention" as const;
export const WORKFLOW_CHECK_CONTROLS_FLAG_ID = "workflow-check-controls" as const;
export const WORKFLOW_STAGE_LEDGER_FLAG_ID = "workflow-inbox-stage-ledger" as const;
export const WORKFLOW_INBOX_CARDS_FLAG_ID = "workflow-inbox-cards" as const;
export const WORKFLOW_INFRASTRUCTURE_AUTO_RETRY_FLAG_ID = "workflow-infrastructure-auto-retry" as const;
export const ENSEMBLE_LIVE_REVIEW_FLAG_ID = "ensemble-live-review" as const;
/**
 * The one owner of the workflow session recovery flag's id (default-on): the daemon's hidden note,
 * the `recoveryChoices` on `get_workflow_run` and the withdrawal of a stale question all gate on it.
 * See `docs/workflows.md#recovery-from-a-session`.
 */
export const WORKFLOW_SESSION_RECOVERY_FLAG_ID = "workflow-session-recovery" as const;
export const WORKFLOW_DECISION_RECORDING_FLAG = "workflow-decision-recording" as const;
/**
 * The one owner of the Workflow authoring through MCP flag's id (default-on): the `workflow_library`
 * MCP tool's daemon route (`POST /mcp/workflow-library`). Off, every call from a signed session is
 * refused with `flag_disabled`; the tool stays listed. See
 * `docs/workflows.md#workflow-authoring-through-mcp`.
 */
export const WORKFLOW_MCP_AUTHORING_FLAG_ID = "workflow-mcp-authoring" as const;
/**
 * The one owner of the Leftover checkouts flag's id, on by default: Settings > Worktrees lists, and
 * previews removing, worktree directories, registrations and pool folders no owner holds.
 * See `docs/worktrees-and-checks.md#leftover-checkouts`.
 */
export const LEFTOVER_CHECKOUTS_FLAG_ID = "leftover-checkouts" as const;

export const SESSIONLESS_FAILED_TASK_HISTORY_FLAG_ID = "sessionless-failed-task-history" as const;

/**
 * The one owner of the Automatic worktree cleanup flag's id (default-on): the background sweep over
 * finished task checkouts, idle pool leases, check residue and leftovers, its holding area, its
 * Settings > Worktrees status and its settings. Off, task worktree retention behaves as it always
 * has and nothing else is swept. See
 * `docs/worktrees-and-checks.md#automatic-worktree-cleanup`.
 */
export const AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID = "automatic-worktree-cleanup" as const;
export const WORKTREE_CLEANUP_RECOVERY_FLAG_ID = "worktree-cleanup-recovery" as const;
/**
 * The one owner of the Worktree evidence cleanup flag's id. While it is off, removing a disposable
 * Git checkout moves every ignored file to `worktree-ignored-evidence`, and Settings > Storage does
 * not split up Everything else. See `docs/storage.md#overview` and
 * `docs/worktrees-and-checks.md#ignored-files-in-disposable-git-checkouts`.
 */
export const WORKTREE_EVIDENCE_CLEANUP_FLAG_ID = "worktree-evidence-cleanup" as const;

/**
 * The one owner of the title-bar Inbox flag's id. Default-on: an install that never chose gets
 * the Inbox mark and Settings > Inbox, and only a stored off turns it off. See
 * `docs/attention-and-alerts.md#inbox-categories`.
 */
export const INBOX_TITLE_BAR_FLAG_ID = "inbox-title-bar" as const;

/**
 * The one owner of the inbox's Did not start flag (default-on): one inbox row per open launch
 * failure, saying why it did not start and what Mission Control will do next. See
 * `docs/attention-and-alerts.md#did-not-start`.
 */
export const INBOX_LAUNCH_FAILURES_FLAG_ID = "inbox-launch-failures" as const;
export const INBOX_FILE_PREVIEWS_FLAG_ID = "inbox-file-previews" as const;
export const INBOX_SCOUT_REPORTS_FLAG_ID = "inbox-scout-reports" as const;
/**
 * The one owner of the Focused Inbox flag's id (default-on). Gates Inbox volume controls, the Inbox
 * settings link, written detail previews for individual Replies and Reports, and matching Report
 * style guidance for newly started MCP children. See `docs/attention-and-alerts.md`.
 */
export const FOCUSED_INBOX_FLAG_ID = "focused-inbox" as const;
/**
 * Default-on flag for direct multiline free-form answers on every request_input and plan decision,
 * plus the stacked free-text-only request_input composer.
 */
export const INBOX_DIRECT_ANSWERS_FLAG_ID = "inbox-direct-answers" as const;

export const FACTORY_DROID_PREVIEW_FLAG_ID = "factory-droid-preview" as const;

/** Opt-in: Herdr Desktop is offered only while this flag is on, and Automatic dispatch never picks it. */
export const HERDR_DESKTOP_FLAG_ID = "herdr-desktop" as const;

/**
 * The one owner of the Gemini (Antigravity) flag's id (default-on). Persisted schemas and registries
 * accept `"gemini"` unconditionally so stored choices survive flag toggles, while new
 * dispatches, Setup checks, and dashboard pickers gate on this flag live.
 */
export const GEMINI_INTEGRATION_FLAG_ID = "gemini-integration" as const;

/**
 * The one owner of the Achievements preview's id. The daemon's tracker, `GET /api/achievements`
 * and the dashboard's achievements store gate on it. See `docs/achievements.md`.
 */
export const ACHIEVEMENTS_FLAG_ID = "achievements" as const;

/**
 * The one owner of the Outcome ledger preview's id. Gates the completion write, the durable
 * retro-correction signal, the retro report route and the read routes;
 * `src/shared/outcome-ledger.ts` re-exports it for the FR-05 contract. See
 * `docs/outcome-ledger.md`.
 */
export const OUTCOME_LEDGER_FLAG_ID = "outcome-ledger" as const;

/**
 * The one owner of the Session-scoped skills flag's id. While it is on, a Claude, Codex, Pi or
 * Gemini session Mission Control launches or resumes receives the enabled skills from its own
 * private folder (`src/server/skills/session-bundle.ts`). Mission Control's machine-wide links are
 * removed from the global skills folders of every harness with per-session delivery, unless the
 * Settings > Skills switch (`skills.globalInstall`) keeps them installed. See
 * `docs/skills-and-settings.md#session-scoped-skills`.
 */
export const SESSION_SCOPED_SKILLS_FLAG_ID = "session-scoped-skills" as const;

/**
 * The one owner of the Copilot preview's id (C4 in `docs/plans/copilot/phased-plan.md`). Its
 * docs lookup routes gate on it today; the Copilot resident and console gate on it as they land.
 * Copilot itself can never switch it off. See `docs/copilot.md`.
 */
export const COPILOT_FLAG_ID = "copilot" as const;

/**
 * The one owner of the Trusted folders flag's id, default-on. While it is on, `/api/trust/folders`
 * can trust and stop trusting a whole folder: one validated entry in the Foreman, Workflows and
 * GitHub Inspector allowlists. A fresh install trusts the default indexed directories that exist,
 * and an upgraded one is offered them once in Setup. Off, the routes answer 404 and nothing is
 * seeded; a folder entry already stored is still honoured by the unchanged matcher. See
 * `docs/configuration.md#trusted-folders`.
 */
export const TRUSTED_FOLDERS_FLAG_ID = "trusted-folders" as const;

/**
 * The one owner of the repository clone preview's id. While it is on, the daemon's clone routes
 * (`/api/repos/clone*`, `/api/repos/clones*`) can clone a GitHub repository by `owner/name`
 * through the operator's `gh` into the clone folder, index it and, when the operator chose it,
 * trust it. Off, every one of them answers 404. See `docs/configuration.md#clone-repositories-from-github-preview`.
 */
export const REPOSITORY_CLONE_FLAG_ID = "repository-clone" as const;

/**
 * The one owner of the backlog-delete source-close flag's id (default-on). While it is on,
 * deleting a backlog task linked to a task source offers an optional choice to close or
 * resolve the upstream item with an optional reason. Off, backlog deletion stays local-only
 * and the close-on-delete endpoints answer 404. See
 * `docs/dispatch-and-backlog.md#close-a-source-item-when-deleting-a-backlog-task`.
 */
export const BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID = "backlog-delete-close-source" as const;

/**
 * The one owner of the Display settings hub flag's id (default-on). While on, Settings > Display opens
 * on the six-card overview hub and drills into focused sub-panels with a sibling tablist. Off,
 * Display keeps the stacked single-page layout with all saved preferences unchanged.
 */
export const DISPLAY_SETTINGS_HUB_FLAG_ID = "display-settings-hub" as const;

/**
 * The one owner of the Inbox settings hub flag's id (default-on). It chooses only how Settings >
 * Inbox is laid out; every setting key, anchor and saved value is the same either way.
 */
export const INBOX_SETTINGS_HUB_FLAG_ID = "inbox-settings-hub" as const;

/**
 * The one owner of the Remote Control preview's id. While on, the operator can turn Remote Control
 * on and off for a running Claude Agent SDK session from its header, and a Claude terminal session
 * offers Send /remote-control. Off, the routes answer 404 and nothing is drawn. See
 * `docs/sessions.md#remote-control`.
 */
export const REMOTE_CONTROL_FLAG_ID = "remote-control" as const;

/**
 * The one owner of the Work streams flag's id (default-on). While on, the daemon serves
 * `/api/work-streams`, projects bounded work-stream summaries on SSE, reconciles non-terminal
 * archived streams, and inherits membership automatically. Switching it off preserves stored
 * memberships and returns to an undivided fleet. See `docs/feature-flags.md` and
 * `docs/plans/work-streams/plan.md`.
 */
export const WORK_STREAMS_FLAG_ID = "work-streams" as const;

/** Settings > Cost gains a Dashboard tab. The cost summary behind it is kept whatever this says. */
export const COST_DASHBOARD_FLAG_ID = "cost-dashboard" as const;
/**
 * The one owner of the Report briefs flag's id (default-on). While it and `focused-inbox` are on,
 * new sessions' `post_report` requires a `brief` the agent writes (what happened, what the operator
 * needs to do, one warning), and the inbox shows that brief, or the text as written, in place of
 * the extracted Caveats and References boxes. Off, a stored brief is kept and never drawn.
 */
export const REPORT_BRIEFS_FLAG_ID = "report-briefs" as const;

/**
 * The one owner of the Reply briefs flag's id (default-on). While it and `focused-inbox` are on,
 * new sessions' `spoken_reply` asks for a `brief` with the final reply, and the inbox opens a long
 * voice Reply, and a conversation of several, on that brief. Automatic summaries are not written
 * while it is on. Off, a stored brief is kept and never drawn. Independent of `report-briefs`.
 */
export const REPLY_BRIEFS_FLAG_ID = "reply-briefs" as const;

/**
 * The one owner of the System alerts preview's id. While on, daemon subsystems can surface
 * actionable system alerts in the Attention Inbox with acknowledge, snooze, retry, and repo-less
 * troubleshooting chat actions. Off, alerts still persist quietly so enabling the flag reveals
 * any active unresolved problems immediately.
 */
export const SYSTEM_NOTIFICATIONS_FLAG_ID = "system-notifications" as const;

export const FEATURE_FLAGS = [
  {
    id: TASK_SOURCE_SYNC_REVIEW_FLAG_ID,
    label: "Task source sync review",
    description: "Resolve reviews in bulk.",
    stage: "default-on",
    sessionSetting: "read-write",
    keywords: ["task sources", "backlog", "sync", "source updates", "bulk review", "conflicts"],
  },
  {
    id: GITHUB_KIND_MAPPING_EDITOR_FLAG_ID,
    label: "GitHub task kind mapping editor",
    description: "Show the Advanced editor for GitHub issue label rules in Task sources. Each source keeps using its saved mapping when the editor is hidden.",
    stage: "default-on",
    sessionSetting: "read-write",
    keywords: ["github", "issues", "task source", "labels", "mapping", "bugfix", "task kind"],
  },
  {
    id: REPO_SETUP_FLAG_ID,
    label: "Agent setup prompts",
    description: "Turn on agent setup prompts: a check for each repository's AGENTS.md and memory index, offered in the new-task form and above the Claude Code prompt, with Start (which files the setup task), Not now and Never.",
    stage: "preview",
    sessionSetting: "read-write",
    keywords: ["agent setup", "repository", "AGENTS.md", "memory", "nudge", "not now", "never"],
  },
  {
    id: WORKFLOW_MCP_AUTHORING_FLAG_ID,
    label: "Workflow authoring through MCP",
    description: "Let sessions read and write the workflow library through the workflow_library MCP tool: workflows, published versions, Personas, Session Actions and Commands, dry-run validation, and direct edits to workflow drafts, Personas nothing uses and custom Session Actions, each audited on the session. The workflow builder also shows non-blocking warnings and a read-only Repair resumption setting.",
    stage: "default-on",
    sessionSetting: "Only the operator can let sessions use the workflow library through MCP.",
    keywords: ["workflow", "mcp", "library", "authoring", "persona", "session action", "validate"],
  },
  {
    id: SESSION_SCOPED_SKILLS_FLAG_ID,
    label: "Session-scoped skills",
    description: "Give each Claude, Codex, Pi and Gemini session Mission Control starts or resumes its enabled skills from a private folder of its own. Mission Control stops installing them for every session on this machine unless Settings > Skills keeps them installed.",
    stage: "default-on",
    sessionSetting: "Only the operator can change how skills reach sessions.",
    keywords: ["skills", "session", "claude", "codex", "pi", "gemini", "add-dir", "CODEX_HOME", "global", "private folder"],
  },
  {
    id: INBOX_TITLE_BAR_FLAG_ID,
    label: "Inbox in the title bar",
    description: "Choose which kinds of row reach the inbox, remind yourself about a stuck session later, and dismiss stuck rules and reports for good.",
    stage: "default-on",
    sessionSetting: "read-write",
    keywords: ["inbox", "badge", "title bar", "questions"],
  },
  {
    id: INBOX_FILE_PREVIEWS_FLAG_ID,
    label: "Inbox file previews",
    description: "Open linked checkout files over the inbox so you can return to your unfinished answer.",
    stage: "default-on",
    sessionSetting: "read-write",
    keywords: ["mockups", "plans", "questions", "links"],
  },
  {
    id: INBOX_LAUNCH_FAILURES_FLAG_ID,
    label: "Did not start in the inbox",
    description: "List each dispatch that did not start in the attention inbox, with its reason, how many attempts failed, and what Mission Control will do next.",
    stage: "default-on",
    sessionSetting: "read-write",
    keywords: ["inbox", "launch failure", "did not start", "dispatch", "retry"],
  },
  {
    id: INBOX_SCOUT_REPORTS_FLAG_ID,
    label: "Scout reports in Inbox",
    description: "Let sessions send archived scouts to Reports. Read scout evidence and attached documents inline or expand them for more space.",
    stage: "default-on",
    sessionSetting: "Only the operator can allow sessions to send scout archives to the Inbox.",
    keywords: ["inbox", "reports", "scouts", "archive", "evidence"],
  },
  {
    id: FOCUSED_INBOX_FLAG_ID,
    label: "Focused Inbox",
    description: "Inbox volume and written detail in one place, with previews of Replies and Reports and matching Report guidance.",
    stage: "default-on",
    sessionSetting: "Only the operator can enable Focused Inbox because it changes Report writing guidance for future sessions.",
    keywords: ["inbox", "focused", "written detail", "concise", "detailed", "reports", "replies", "quiet", "noise"],
  },
  {
    id: INBOX_DIRECT_ANSWERS_FLAG_ID,
    label: "Direct decision answers",
    description: "Always permit a direct multiline free-form answer on every request_input and plan decision, with stacked actions on free-text questions.",
    stage: "default-on",
    sessionSetting: "read-write",
    keywords: ["inbox", "decisions", "plan", "request input", "free-form", "other", "textarea"],
  },
  {
    id: ENSEMBLE_LIVE_REVIEW_FLAG_ID,
    label: "Live review for ensemble winners",
    description: "Start a Live workflow on the winning session after you confirm the winner in Ensemble.",
    stage: "default-on",
    sessionSetting: "Only the operator can enable Live workflow handoffs to winning sessions.",
    keywords: ["dispatch", "ensemble", "workflow", "winner", "foreman"],
  },
  {
    id: SESSIONLESS_FAILED_TASK_HISTORY_FLAG_ID,
    label: "Failed task history in Sitrep",
    description: "Find and delete failed tasks without a session from Recent outcomes.",
    stage: "preview",
    sessionSetting: "read-write",
    keywords: ["sitrep", "failed tasks", "history", "cleanup"],
  },
  {
    id: WORKFLOW_DECISION_RECORDING_FLAG,
    label: "Workflow decision recording",
    description: "Record a decision directly on a live workflow run from the desktop app.",
    stage: "default-on",
    sessionSetting: "Each decision must be confirmed by the operator in the desktop app.",
    keywords: ["workflow", "intent", "decision", "review"],
  },
  {
    id: WORKFLOW_INBOX_CARDS_FLAG_ID,
    label: "Workflow attention",
    description: "Count live workflow blocks, failures and overdue waits under Needs you on the Line.",
    stage: "preview",
    sessionSetting: "Only the operator can change which workflow runs call for attention.",
    keywords: ["workflow", "blocked", "inbox", "stalled", "needs you"],
  },
  {
    id: WORKFLOW_CHECK_CONTROLS_FLAG_ID,
    label: "Workflow check controls",
    description: "Set binding defaults, inspect the check queue and let controllers disable or prioritize pending Commands.",
    stage: "preview",
    sessionSetting: "Only the operator can authorize changes to workflow coverage and check priority.",
    keywords: ["workflow", "checks", "queue", "disabled", "commands"],
  },
  {
    id: WORKFLOW_STAGE_LEDGER_FLAG_ID,
    label: "Workflow Inbox stage ledger",
    description: "Stage progress, redacted errors and scoped reruns. Needs Workflow attention.",
    stage: "preview",
    sessionSetting: "Only the operator can change workflow incident recovery.",
    keywords: ["workflow", "inbox", "stage", "failure", "evidence"],
  },
  {
    id: WORKFLOW_INFRASTRUCTURE_AUTO_RETRY_FLAG_ID,
    label: "Workflow infrastructure auto-retry",
    description: "Retry Persona timeouts and connection failures after a cool-off.",
    stage: "preview",
    sessionSetting: "Only the operator can enable additional automatic Persona calls.",
    keywords: ["workflow", "persona", "retry", "timeout", "connection"],
  },
  {
    id: WORKFLOW_SESSION_RECOVERY_FLAG_ID,
    label: "Workflow recovery from sessions",
    description: "When a workflow run owned by a Claude session stops and offers recovery moves, tell that session and let it ask you to pick one with the same labels the dashboard shows.",
    stage: "default-on",
    sessionSetting: "The session may only run a move you chose, on its own runs unless Control other sessions is enabled for it.",
    keywords: ["workflow", "recovery", "blocked", "grant rounds", "adopt clean head", "session", "request input"],
  },
  {
    id: "storage-ledger",
    label: "Storage usage ledger",
    description: "Restore the last known storage usage and full-check schedule after restarting.",
    stage: "default-on",
    sessionSetting: "Only the operator can change how storage measurements are persisted.",
    keywords: ["storage", "ledger", "disk", "measurement"],
  },
  {
    id: RELAYED_GOAL_FLAG,
    label: "Relayed Goal amendments",
    description: "Confirm a change to an implementation session's Goal from the attention inbox.",
    stage: "default-on",
    sessionSetting: "Only the operator can authorize a change to the human Goal.",
    keywords: ["goal", "relay", "amendment", "session control"],
  },
  {
    id: EDITABLE_INTENT_FLAG_ID,
    label: "Editable intent",
    description: "Read and edit the intent a session is judged against from its Intent tab, with a History of every change. A task's next conversation starts from its last intent, and changes nobody clicked are listed in Foreman settings.",
    stage: "default-on",
    sessionSetting: "Only the operator can change whether sessions' intent can be edited.",
    keywords: ["intent", "goal", "objective", "history", "foreman"],
  },
  {
    id: ENTERPRISE_PACKAGES_FLAG,
    label: "Enterprise package recommendations",
    description: "Show your organization’s recommended packages and installation guides under each coding agent in Setup.",
    stage: "preview",
    sessionSetting: "read-write",
    keywords: ["setup", "packages", "harness", "enterprise"],
  },
  {
    id: "managed-session-completion",
    label: "Managed session completion",
    description: "Keep managed conversations recoverable until you explicitly complete them.",
    stage: "default-on",
    sessionSetting: "Only the operator can change the lifecycle of new sessions.",
    keywords: ["session", "complete", "resume", "checkout"],
  },
  {
    id: HERDR_DESKTOP_FLAG_ID,
    label: "Herdr Desktop",
    description: "Use Herdr Desktop as a terminal backend: discover its panes, dispatch into a space you choose, and focus them.",
    stage: "preview",
    optIn: true,
    sessionSetting: "Only the operator can add Herdr Desktop as a terminal backend.",
    keywords: ["herdr", "desktop", "terminal", "multiplexer", "hc", "herdr-core"],
  },
  {
    id: FACTORY_DROID_PREVIEW_FLAG_ID,
    label: "Factory Droid preview",
    description: "Show local CLI and API key readiness in Settings > Setup. Does not enable dispatch.",
    stage: "preview",
    optIn: true,
    sessionSetting: "Only the operator can enable Factory Droid readiness checks.",
    keywords: ["factory", "droid", "setup", "api key"],
  },
  {
    id: WORKFLOW_HISTORY_RETENTION_FLAG,
    label: "Workflow history retention",
    description: "Expire finished history by age and automatically cancel stale blocked runs.",
    // The operator explicitly approved automatic migration on upgrade, including for existing
    // installations. A valid saved duration takes precedence over the 30-day default.
    stage: "default-on",
    sessionSetting: "Enabling this policy authorizes unattended cancellation and deletion of workflow history.",
    keywords: ["history", "workflow", "retention", "cleanup", "blocked"],
  },
  {
    id: LEFTOVER_CHECKOUTS_FLAG_ID,
    label: "Leftover checkouts",
    description: "Review and remove unowned worktree folders, orphans and dead Git registrations.",
    stage: "default-on",
    sessionSetting: "Lets the operator remove ownerless worktree leftovers after a preview.",
    keywords: ["worktrees", "leftover", "orphaned", "cleanup", "prune", "storage"],
  },
  {
    id: AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID,
    label: "Automatic worktree cleanup",
    description: "Clean up finished checkouts, idle leases, check residue and leftovers in the background, holding them for a few days.",
    stage: "default-on",
    sessionSetting: "Removes or returns checkouts in the background once every safety proof passes.",
    keywords: ["worktrees", "cleanup", "sweep", "retention", "leftover", "pool", "storage", "disk"],
  },
  {
    id: WORKTREE_CLEANUP_RECOVERY_FLAG_ID,
    label: "Worktree cleanup recovery",
    description: "Delete finished worktrees or save their files from Inbox, dismiss cases, and reopen them in Worktrees.",
    stage: "preview",
    sessionSetting: "Requires automatic worktree cleanup. Delete covers every finished worktree on the card, with no confirmation.",
    keywords: ["worktrees", "cleanup", "dismiss", "recovery", "inbox"],
  },
  {
    id: WORKTREE_EVIDENCE_CLEANUP_FLAG_ID,
    label: "Worktree evidence cleanup",
    description: "Clean up removed worktrees' ignored files.",
    stage: "preview",
    sessionSetting: "Only the operator can turn on deleting ignored files from removed worktrees.",
    keywords: ["storage", "everything else", "worktree", "ignored", "evidence", "cleanup", "node_modules"],
  },
  {
    id: INSPECTOR_REVIEW_RECOVERY_FLAG_ID,
    label: "Inspector review recovery",
    description: "Allow the operator to grant a bounded number of additional reviews to one exhausted pull request.",
    stage: "default-on",
    sessionSetting: "Only the operator can enable recovery of an exhausted GitHub Inspector allowance.",
    keywords: ["github", "inspector", "review", "allowance", "recovery"],
  },
  {
    id: PULL_REQUEST_WRITING_FLAG_ID,
    label: "Pull request writing instructions",
    description: "Use personal pull request writing instructions and preserve the draft reviewed by a workflow.",
    stage: "default-on",
    sessionSetting: "Only the operator can enable personal pull request writing instructions.",
    keywords: ["skills", "github", "markdown", "pull request"],
  },
  {
    id: LOCAL_INSPECTOR_FLAG_ID,
    label: "Local Inspector",
    description: "Review the submitted checkout in a workflow before opening a pull request.",
    stage: "preview",
    optIn: true,
    sessionSetting: "Controls whether the workflow can review the submitted checkout before publication.",
    keywords: ["workflow", "inspector", "review", "repository"],
  },
  {
    id: INSPECTOR_RECOVERY_FLAG_ID,
    label: "Automatic Local Inspector recovery",
    description: "Review large changes in timed steps and retry missing evidence automatically. Requires Local Inspector. Extra provider calls may increase cost.",
    stage: "preview",
    optIn: true,
    sessionSetting: "Only the operator can authorize additional paid Local Inspector calls.",
    keywords: ["workflow", "inspector", "review", "large", "recovery", "cost"],
  },
  {
    id: BUG_FIX_INSPECTOR_FLAG_ID,
    label: "Bug Fix Inspector",
    description: "Offer an optional resident that investigates Mission Control bugs and prepares GitHub issues for approval.",
    stage: "preview",
    sessionSetting: "Offers a resident with log access and a GitHub issue workflow.",
    keywords: ["resident", "bugs", "inspector", "logs", "github"],
  },
  {
    id: PERSONA_REPOSITORY_ACCESS_FLAG_ID,
    label: "Persona repository access",
    description: "Give selected workflow reviewers read-only access to the submitted checkout.",
    stage: "default-on",
    sessionSetting: "Grants workflow reviewers access to a repository.",
    keywords: ["workflows", "review", "repository", "persona"],
  },
  {
    id: RESIDENT_CARD_NAMES_FLAG_ID,
    label: "Resident names on cards",
    description: "Offer a Display setting that shows a resident's profile name on its board card beside the call sign it answers to.",
    stage: "default-on",
    sessionSetting: "read-write",
    keywords: ["residents", "reference name", "call sign", "board card", "display"],
  },
  {
    id: "workflow-persona-model-fallback",
    label: "Workflow Persona model fallback",
    description: "Continue a Persona review on Codex when Claude reaches its account usage limit.",
    stage: "default-on",
    sessionSetting: "read-write",
    keywords: ["workflows", "persona", "quota", "codex"],
  },
  {
    id: RESIDENT_MODEL_FALLBACK_FLAG_ID,
    label: "Resident model fallback",
    description: "Let a resident profile name a second harness and model to run on when Claude Code is missing, signed out or out of usage, and return to its primary at a later wake.",
    stage: "default-on",
    sessionSetting: "read-write",
    keywords: ["residents", "fallback", "usage limit", "harness", "model", "codex", "exhausted"],
  },
  {
    id: RESIDENT_LOOP_SETTINGS_FLAG_ID,
    label: "Resident loop settings",
    description: "Expose resident active hours and wake cadence to session settings. Apply saved schedule edits to live residents.",
    stage: "default-on",
    sessionSetting: "Only the operator can give residents access to live schedule edits.",
    keywords: ["resident", "loop", "active hours", "wake interval", "schedule"],
  },
  {
    id: RESIDENT_STANDING_INSTRUCTIONS_FLAG_ID,
    label: "Resident standing instructions",
    description: "Write shared launch instructions for residents in Settings > Standing instructions.",
    stage: "default-on",
    sessionSetting: "Controls whether operator-written instructions reach resident launches.",
    keywords: ["resident", "standing instructions", "prompt"],
  },
  {
    id: HEADLESS_MODE_FLAG_ID,
    label: "Headless mode",
    description: "Dispatch from a terminal and optionally install the background service. Turning this off removes both login jobs.",
    stage: "preview",
    sessionSetting: "Enables terminal dispatch authority.",
    keywords: ["headless", "terminal", "cli", "dispatch", "mctl", "mctl setup", "headless setup", "claude code", "mod", "background service", "launchd", "foreman"],
  },
  {
    id: ONE_PRESS_SHORTCUTS_FLAG_ID,
    label: "One-press shortcuts",
    description: "One key per screen; needs Headless, mctl setup.",
    stage: "preview",
    sessionSetting: "Changes which keys Claude Code gives Mission Control, once mctl setup runs.",
    keywords: ["shortcut", "keybinding", "ctrl+s", "ctrl+q", "headless", "claude code", "sessions", "inbox", "mctl setup"],
  },
  {
    id: TASK_SHAPING_FLAG_ID,
    label: "Task shaping",
    description: "Call registered shapers at dispatch and add the context they return to a worker's first prompt. Register and dry-run them in Settings > Task shaping.",
    stage: "preview",
    sessionSetting: "Allows configured executables and remote shapers to run at dispatch.",
    keywords: ["shaping", "shaper", "context", "guidance", "prompt"],
  },
  {
    id: SHAPER_SIGN_IN_FLAG_ID,
    label: "Shaper sign-in",
    description: "Sign a remote shaper in to an OAuth-protected server from Settings > Task shaping.",
    stage: "preview",
    sessionSetting: "Enables credential enrollment for remote shapers.",
    keywords: ["shaping", "shaper", "oauth", "sign-in", "login", "token"],
  },
  {
    id: GUIDANCE_MATCHING_FLAG_ID,
    label: "Guidance matching",
    description: "Review in setup which shared guidance a repository matches, applied at launch with a three-day cache.",
    stage: "preview",
    sessionSetting: "Lets setup read a repository's tracked files to propose and save choices. When a launch calls the opted-in selector, it sends those choices with evidence drawn from the repository's tracked files where that can be collected, and neither when no checkout can be read; a launch the local cache fully answers sends nothing.",
    keywords: ["guidance", "matching", "catalog", "setup", "decisions", "cache", "dispatch"],
  },
  {
    id: VOICE_FLAG,
    label: "Voice addressing",
    description:
      "Talk to agents by name, with speech recognized on this machine. Explicitly switching Voice on also " +
      "allows a decision provider or signed-in Codex to receive unclear sentences as text with candidate names or card choices.",
    stage: "default-on",
    sessionSetting: "Controls workstation microphone capture and consent to send ambiguous speech to routing models.",
    keywords: ["voice", "speech", "microphone", "listen", "hands-free", "dictation", "call sign", "reference name", "mute"],
  },
  {
    id: VOICE_LOCAL_HOLDS_FLAG,
    label: "Direct push-to-talk",
    description: "Open and close the macOS microphone directly from the desktop shortcut while Push-to-talk is armed.",
    stage: "default-on",
    sessionSetting: "Controls workstation microphone capture.",
    keywords: ["voice", "shortcut", "microphone", "latency"],
  },
  {
    id: VOICE_FIRST_PREVIEW_HOLD_FLAG,
    label: "Voice first-preview hold",
    description:
      "In Always-on listening, wait until a phrase holds 300 ms of voiced audio before showing its first live words, " +
      "so room noise and typing stop flashing words like \"Okay\" or \"Mm-hmm\". What is sent, and to whom, is unchanged. " +
      "Applies to the macOS listener.",
    stage: "default-on",
    sessionSetting: "read-write",
    keywords: ["voice", "transcript", "preview", "live words", "phantom", "filler", "noise", "always-on"],
  },
  {
    id: VOICE_PREFIX_RECOVERY_FLAG,
    label: "Voice prefix recovery",
    description:
      "Look for the call sign in the first five words, not only the first: \"Yeah. Sidekick, check the build.\" goes to " +
      "Sidekick and the stray \"Yeah.\" is dropped. A name that only sounds close asks who it is for. A push-to-talk hold " +
      "with no name asks you to pick a recipient instead of dropping your words. Speech that names an agent in its first " +
      "five words can be sent to it; the cancel countdown still applies.",
    stage: "default-on",
    sessionSetting: "read-write",
    keywords: ["voice", "call sign", "filler", "noise", "um", "prefix", "dropped", "unrouted", "opening name",
      "first five words", "phantom", "push-to-talk", "who is this for"],
  },
  {
    id: VOICE_FORM_FILL_FLAG,
    label: "Voice form fill",
    description:
      "Requires Voice addressing. Say “Dispatch”, “Inbox” or “Settings” outside an editor. You can also open visible pages by voice. On pauses, model providers can receive " +
      "your speech, task description, labels, kind, repository choices, selected model and effort, selected questions, " +
      "options, draft answers and visible setting names. " +
      "Navigation never sends setting values or submits a form. Voice recognizes the opening keyword and complete " +
      "standalone send commands locally. If you pause before finishing a send command, a provider may receive the partial speech. " +
      "Inferred sends show a two-second countdown you can stop.",
    stage: "preview",
    optIn: true,
    sessionSetting: "Only the operator can consent to sharing draft fields and speech with model providers.",
    keywords: ["voice", "dispatch", "inbox", "form", "fill", "dictation", "draft", "settings"],
  },
  {
    id: VOICE_CARD_FILL_FLAG,
    label: "Voice card fill without a name",
    description:
      "With a question or plan card focused in the inbox, say your answer without a call sign: \"first one A, second one B\", " +
      "\"option two\", \"pick B\" or \"Postgres\" fills that card, and \"submit\" sends a focused plan. " +
      "Starting with a call sign still sends a message to that agent.",
    stage: "default-on",
    sessionSetting: "read-write",
    keywords: ["voice", "card", "question", "plan", "form", "answer", "fill", "call sign", "without a name", "reply", "inbox"],
  },
  {
    id: VOICE_CUSTOM_WORDS_FLAG,
    label: "Voice custom words",
    description:
      "In Settings > Voice > Names & routing, list words voice mishears and what it wrote instead, for dictation, " +
      "messages and the live preview. Exact whole words only; stays on this machine.",
    stage: "default-on",
    sessionSetting: "read-write",
    keywords: ["voice", "custom words", "vocabulary", "misheard", "spelling", "replace", "dictation", "jargon", "names", "boost"],
  },
  {
    id: VOICE_WAKE_WORD_FLAG,
    label: "Voice wake word",
    description: "Let Always-on ignore speech until you say \"Houston\" or your own word. Turn it on in Voice settings.",
    stage: "preview",
    sessionSetting: "read-write",
    keywords: ["voice", "wake word", "houston", "hotword", "always-on", "listening", "background talk", "microphone"],
  },
  {
    id: VOICE_SPOKEN_REPLIES_FLAG,
    label: "Spoken inbox announcements",
    description:
      "Hear direct answers and inbox announcements in each session or resident's own voice. Requires Voice addressing and Speak replies aloud.",
    stage: "default-on",
    sessionSetting: "Controls whether sessions and residents can speak direct answers and announce inbox items on this workstation.",
    keywords: ["voice", "speech", "spoken", "announce", "inbox", "report", "question", "speaker", "mute", "resident voice"],
  },
  {
    id: VOICE_CONVERSATION_FLAG,
    label: "Push-to-talk conversations",
    description: "Say “talk to Sidekick” or “Sidekick, let’s talk” using the agent’s call sign, or use Conversation on a session. On release, ordinary speech goes straight to the connected session, even with a text field focused. Requires Push-to-talk, Voice addressing, Spoken inbox announcements and playback. Answer questions in the inbox.",
    stage: "preview",
    sessionSetting: "Controls whether the operator can route microphone input directly to one running session.",
    keywords: ["voice", "conversation", "push-to-talk", "spoken", "talk to", "let's talk", "microphone"],
  },
  {
    id: VOICE_SURFACE_PLACEMENT_FLAG,
    label: "Independent voice surface placement",
    description: "Choose separate screen positions for send countdowns, errors and small notices, and the recipient picker in Settings > Voice > On screen.",
    stage: "preview",
    optIn: true,
    sessionSetting: "Only the operator can enable the independent voice surface placement preview.",
    keywords: ["voice", "placement", "countdown", "picker", "errors", "toast", "pill", "corner"],
  },
  {
    id: VOICE_INBOX_REPLIES_FLAG,
    label: "Voice replies in the inbox",
    description:
      "File a voice request's written reply in the inbox when it was not fully spoken. Play it, mark it read, mute its agent, " +
      "answer it or start a follow-up task. Its text is deleted after the retention you choose. Requires Spoken inbox announcements.",
    stage: "default-on",
    sessionSetting: "Controls whether written replies to voice requests are stored and filed in the inbox on this workstation.",
    keywords: ["voice", "replies", "inbox", "retention", "spoken", "reply", "written reply", "mark read", "play", "follow-up"],
  },
  {
    id: VOICE_SPEAKER_OVERLAY_FLAG,
    label: "Speaker overlay",
    description: "Show who is speaking in the top right of the dashboard. Turn on live captions in Voice settings to see the spoken words. Requires Spoken inbox announcements.",
    stage: "default-on",
    sessionSetting: "Enabling the overlay can display spoken replies on screen when captions are selected.",
    keywords: ["voice", "spoken replies", "call sign", "live captions"],
  },
  {
    id: VOICE_ANSWER_LENGTH_FLAG,
    label: "Spoken answer length",
    description:
      "Choose how long a spoken answer may be: Brief, Detailed (up to five sentences) or Extended (about eight to ten). " +
      "Say \"in detail\" to hear a longer answer to one message. " +
      "Pressing the talk key stops it. Requires Spoken inbox announcements.",
    stage: "default-on",
    sessionSetting: "read-write",
    keywords: ["voice", "spoken", "answer", "length", "brief", "detailed", "extended", "in detail", "longer", "sentences", "barge-in"],
  },
  {
    id: ACHIEVEMENTS_FLAG_ID,
    label: "Achievements",
    description: "Earn achievements and Mission Control levels for using the app, counted on this machine from what you have already done.",
    stage: "default-on",
    sessionSetting: "read-write",
    keywords: ["achievements", "levels", "goals", "progress"],
  },
  {
    id: OUTCOME_LEDGER_FLAG_ID,
    label: "Outcome ledger",
    description: "Record a learning outcome for every finished task, for headless mode and other harnesses to read.",
    stage: "preview",
    sessionSetting: "Only the operator can change whether task outcomes are recorded.",
    keywords: ["ledger", "retro", "lesson", "outcome", "learning"],
  },
  {
    id: COPILOT_FLAG_ID,
    label: "Copilot",
    description: "Mission Control's built-in guide: ask how to do something and get an answer that cites the docs.",
    stage: "default-on",
    sessionSetting: "Copilot cannot switch itself off.",
    keywords: ["copilot", "guide", "help", "docs", "how do i", "assistant"],
  },
  {
    id: GEMINI_INTEGRATION_FLAG_ID,
    label: "Gemini via Antigravity CLI",
    description: "Enable Gemini sessions, run on Google's Antigravity CLI (agy), across Setup, Harnesses, Dispatch, and backlog pickers.",
    stage: "default-on",
    sessionSetting: "Only the operator can enable Gemini integration.",
    keywords: ["gemini", "google", "antigravity", "agy", "harness", "agent", "sdk", "cli"],
  },
  {
    id: SETUP_TOURS_FLAG_ID,
    label: "Guided tours in Setup",
    description: "Move Help & tours from the Settings sidebar to an illustrated Guided tours tab in Setup.",
    stage: "default-on",
    sessionSetting: "read-write",
    keywords: ["setup", "tours", "walkthroughs", "gallery", "help"],
  },
  {
    id: WORKTREES_SPLIT_VIEW_FLAG_ID,
    label: "Simpler Worktrees settings",
    description: "Tabs, search and plain-language actions in Settings > Worktrees.",
    stage: "default-on",
    sessionSetting: "Controls which layout Settings > Worktrees uses. No worktree changes either way.",
    keywords: ["worktrees", "pool", "repository", "search", "cleanup", "settings", "layout"],
  },
  {
    id: CODE_BLOCK_COPY_FLAG_ID,
    label: "Copy button on code blocks",
    description:
      "Add a Copy button to fenced code blocks in conversations, plans and reports. " +
      "Files preview is unchanged.",
    stage: "default-on",
    sessionSetting: "Controls the Copy button on fenced code blocks in conversations, plans and reports.",
    keywords: ["copy", "clipboard", "code block", "fence", "command", "markdown"],
  },
  {
    id: TRUSTED_FOLDERS_FLAG_ID,
    label: "Trusted folders",
    description: "Trust a whole folder such as ~/code: every repository inside it, at any depth, gets Foreman, Workflows and GitHub Inspector. Never YOLO merges.",
    stage: "default-on",
    sessionSetting: "Only the operator can turn on trusted folders, which grant repository trust.",
    keywords: ["trust", "folder", "code", "workspace", "allowlist"],
  },
  {
    id: REPOSITORY_CLONE_FLAG_ID,
    label: "Clone repositories from GitHub",
    description: "Clone a GitHub repository by owner/name through your gh into your clone folder, index it, and trust it only when you choose, as a visible job you can cancel or retry.",
    stage: "default-on",
    sessionSetting: "Only the operator can turn on cloning, which writes into folders that may be trusted.",
    keywords: ["clone", "github", "repository", "first run"],
  },
  {
    id: BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID,
    label: "Close source item when deleting backlog tasks",
    description:
      "When deleting a backlog task imported from a task source such as GitHub Issues or Jira, offer an optional choice to close or resolve the upstream item with an optional reason.",
    stage: "default-on",
    sessionSetting: "Only the operator can enable closing external source items when deleting backlog tasks.",
    keywords: ["backlog", "delete", "task source", "github", "jira", "close", "resolve", "writeback"],
  },
  {
    id: DISPLAY_SETTINGS_HUB_FLAG_ID,
    label: "Display settings hub",
    description: "Organize Settings > Display into a six-card overview hub with focused sub-panels and a sibling switcher.",
    stage: "default-on",
    sessionSetting: "read-write",
    keywords: ["display", "settings", "hub", "overview", "sub-panels", "tabs", "layout", "cards"],
  },
  {
    id: INBOX_SETTINGS_HUB_FLAG_ID,
    label: "Inbox settings hub",
    description: "Split Settings > Inbox into overview cards and pages.",
    stage: "default-on",
    sessionSetting: "read-write",
    keywords: ["inbox", "settings", "hub", "overview", "pages", "tabs", "layout", "cards"],
  },
  {
    id: REMOTE_CONTROL_FLAG_ID,
    label: "Remote Control",
    description: "Turn Remote Control on for a running Claude Agent SDK session, so you can open and steer it from claude.ai/code and the Claude phone app. Each switch-on asks you to confirm. Claude terminal sessions get a Send /remote-control button.",
    stage: "preview",
    sessionSetting: "Only the operator can turn Remote Control on for a session.",
    keywords: ["remote control", "claude.ai", "phone", "mobile", "remote", "steer", "link", "/remote-control"],
  },
  {
    id: WORKFLOW_AUTO_SUBMIT_FLAG_ID,
    label: "Unstarted workflow notices",
    description: "When a session's Foreman Complete workflow has not started after its work finished, show a Stuck row in the inbox and the same state on the bind chip, naming the workflow and the cause, with Submit now (or Accept intent and start workflow) to start it in one click.",
    stage: "preview",
    sessionSetting: "Only the operator can turn on starting bound workflows from the unstarted-workflow notice.",
    keywords: ["foreman", "workflow", "stuck", "inbox", "submit", "unstarted", "bind chip", "foreman complete"],
  },
  {
    id: WORK_STREAMS_FLAG_ID,
    label: "Work streams",
    description: "Group tasks and sessions across repositories into named streams, filter the fleet, and archive finished work. Switching this off keeps saved memberships and returns to an undivided fleet.",
    stage: "default-on",
    sessionSetting: "Only the operator can enable or disable Work streams.",
    keywords: ["work stream", "work streams", "stream", "group", "filter", "cross-repo", "archive", "default"],
  },
  {
    id: COST_DASHBOARD_FLAG_ID,
    label: "Cost dashboard",
    description: "Open Settings > Cost on what a merged pull request costs, with filters and breakdowns. Off, cost is still recorded.",
    stage: "preview",
    sessionSetting: "read-write",
    keywords: ["cost", "spend", "dashboard", "pull request", "pr", "model", "effort", "judge", "workflow", "breakdown", "usage"],
  },
  {
    id: REPORT_BRIEFS_FLAG_ID,
    label: "Report briefs",
    description: "Reports open on a brief their agent writes; Replies show as written. Needs Focused Inbox.",
    stage: "default-on",
    sessionSetting: "Operator only: it changes what new sessions must send with a report.",
    keywords: ["inbox", "report", "reports", "brief", "summary", "caveats", "references", "preview", "replies"],
  },
  {
    id: REPLY_BRIEFS_FLAG_ID,
    label: "Reply briefs",
    description: "Long Replies open on their agent's brief. Needs Focused Inbox.",
    stage: "default-on",
    sessionSetting: "Operator only: it changes what new sessions are asked to send with a reply.",
    keywords: ["inbox", "reply", "replies", "brief", "summary", "caveats", "references", "conversation", "voice"],
  },
  {
    id: SYSTEM_NOTIFICATIONS_FLAG_ID,
    label: "System alerts",
    description: "Daemon errors, including failed database backups.",
    stage: "preview",
    sessionSetting: "Only the operator can enable or disable system alerts in Inbox.",
    keywords: ["system", "alerts", "notifications", "inbox", "daemon", "errors", "database", "backup", "backups"],
  },
  {
    id: SCOUT_READER_LAYOUT_FLAG_ID,
    label: "Scout reader layout",
    description: "Size a scout's prompt or open a full reader.",
    stage: "preview",
    sessionSetting: "read-write",
    keywords: ["scouts", "scout", "report", "reader", "prompt", "divider", "resize", "collapse", "full screen"],
  },
  {
    id: WORKFLOWS_V2_FLAG_ID,
    label: "Workflows V2",
    description: "Create and bind workflows that run on the new, simpler engine.",
    stage: "preview",
    optIn: true,
    sessionSetting: "Operator only: it changes who reviews a session's work.",
    keywords: ["workflow", "workflows", "v2", "engine", "judges", "review", "submit work", "preview"],
  },
  {
    id: PLUGINS_FLAG_ID,
    label: "Plugins",
    description: "Add plugin folders in Settings > Plugins and approve each exact copy.",
    stage: "preview",
    optIn: true,
    sessionSetting: "Operator only: an approved plugin acts with your authority.",
    keywords: ["plugin", "plugins", "extension", "add-on", "approve", "preview"],
  },
  {
    id: TOP_BAR_WORKFLOWS_FLAG_ID,
    label: "Workflows in the top bar",
    description: "Show how many workflow runs have a reviewer or a Command running, beside the working count.",
    stage: "preview",
    sessionSetting: "read-write",
    keywords: ["top bar", "topbar", "title bar", "workflow", "workflows", "count", "running", "reviewers", "commands", "inspector"],
  },
] as const satisfies readonly (FeatureFlagDefinition & { sessionSetting: string })[];

/** Append-only. Never reuse an id: an old stored choice could gate an unrelated feature. */
export const RETIRED_FEATURE_FLAG_IDS = [
  "codex-resident-native-mcp",
  "local-inspector",
  "headless-pane-extras",
  "session-settings-mcp",
  "agent-environment",
  "pinned-plan-change",
  "resident-active-hours",
  "automatic-pr-branch-update",
  "task-hibernation",
  "session-control-requests",
  "resident-profiles-fold",
  "async-input",
  "filed-plan-decisions",
  "work-unit-id",
  "session-awaiting",
  "inbox",
  "inbox-split",
  "idle-rail-section-counts",
  "idle-stalled",
  "mcp-schedules",
  "macos-terminal",
  "background-reasoning-effort",
  "markdown-questions",
  "seven-day-worktree-cleanup",
  "orphaned-worktree-reclaim",
  "native-lease-auto-return",
  "terminal-task-quarantine-cleanup",
  "modv2-launcher",
  "modv2-keys",
  "lease-owned-slot-state",
  "pooled-ignored-sweep",
  "task-proposal-card",
  "workflow-judge-repair-limits",
  "background-service",
] as const;
