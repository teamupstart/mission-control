export const RELAYED_GOAL_FLAG = "relayed-goal-amendments" as const;
export const WORKFLOW_HISTORY_RETENTION_FLAG = "workflow-history-retention" as const;
export const ENSEMBLE_LIVE_REVIEW_FLAG_ID = "ensemble-live-review" as const;
export const WORKFLOW_DECISION_RECORDING_FLAG = "workflow-decision-recording" as const;
export const WORKFLOW_INBOX_CARDS_FLAG_ID = "workflow-inbox-cards" as const;
export const WORKFLOW_CHECK_CONTROLS_FLAG_ID = "workflow-check-controls" as const;
export const WORKFLOW_STAGE_LEDGER_FLAG_ID = "workflow-inbox-stage-ledger" as const;
export const WORKFLOW_INFRASTRUCTURE_AUTO_RETRY_FLAG_ID = "workflow-infrastructure-auto-retry" as const;
export const WORKFLOW_SESSION_RECOVERY_FLAG_ID = "workflow-session-recovery" as const;
export const LOCAL_INSPECTOR_FLAG_ID = "local-inspector-opt-in" as const;
export const INSPECTOR_RECOVERY_FLAG_ID = "local-inspector-recovery" as const;
export const INSPECTOR_REVIEW_RECOVERY_FLAG_ID = "inspector-review-recovery" as const;
export const BUG_FIX_INSPECTOR_FLAG_ID = "bug-fix-inspector" as const;
export const PERSONA_REPOSITORY_ACCESS_FLAG_ID = "persona-repository-access" as const;
export const INBOX_TITLE_BAR_FLAG_ID = "inbox-title-bar" as const;
export const INBOX_LAUNCH_FAILURES_FLAG_ID = "inbox-launch-failures" as const;
export const INBOX_FILE_PREVIEWS_FLAG_ID = "inbox-file-previews" as const;
export const INBOX_SCOUT_REPORTS_FLAG_ID = "inbox-scout-reports" as const;
export const FOCUSED_INBOX_FLAG_ID = "focused-inbox" as const;
export const INBOX_DIRECT_ANSWERS_FLAG_ID = "inbox-direct-answers" as const;
import type { FeatureFlagDefinition } from "../../src/shared/feature-flags.ts";

// The shipped registry also exports these ids; the private builds that substitute it keep the export.
export const HEADLESS_MODE_FLAG_ID = "headless-mode" as const;
export const ONE_PRESS_SHORTCUTS_FLAG_ID = "one-press-shortcuts" as const;
export const SHAPER_SIGN_IN_FLAG_ID = "shaper-sign-in" as const;
export const CODE_BLOCK_COPY_FLAG_ID = "code-block-copy" as const;
export const SCOUT_READER_LAYOUT_FLAG_ID = "scout-reader-layout" as const;
export const WORKFLOWS_V2_FLAG_ID = "workflows-v2" as const;
export const PLUGINS_FLAG_ID = "plugins" as const;
export const TOP_BAR_WORKFLOWS_FLAG_ID = "top-bar-workflows" as const;
export const TASK_SHAPING_FLAG_ID = "task-shaping" as const;
export const FACTORY_DROID_PREVIEW_FLAG_ID = "factory-droid-preview" as const;
export const RESIDENT_CARD_NAMES_FLAG_ID = "resident-card-names" as const;
export const RESIDENT_LOOP_SETTINGS_FLAG_ID = "resident-loop-settings" as const;
export const RESIDENT_MODEL_FALLBACK_FLAG_ID = "resident-model-fallback" as const;
export const RESIDENT_STANDING_INSTRUCTIONS_FLAG_ID = "resident-standing-instructions" as const;
export const ACHIEVEMENTS_FLAG_ID = "achievements" as const;
export const OUTCOME_LEDGER_FLAG_ID = "outcome-ledger" as const;
export const GEMINI_INTEGRATION_FLAG_ID = "gemini-integration" as const;
export const GITHUB_KIND_MAPPING_EDITOR_FLAG_ID = "github-kind-mapping-editor" as const;
export const GUIDANCE_MATCHING_FLAG_ID = "guidance-matching" as const;
export const TASK_SOURCE_SYNC_REVIEW_FLAG_ID = "task-source-sync-review" as const;
export const HERDR_DESKTOP_FLAG_ID = "herdr-desktop" as const;
export const SESSION_SCOPED_SKILLS_FLAG_ID = "session-scoped-skills" as const;
export const LEFTOVER_CHECKOUTS_FLAG_ID = "leftover-checkouts" as const;
export const AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID = "automatic-worktree-cleanup" as const;
export const WORKTREE_CLEANUP_RECOVERY_FLAG_ID = "worktree-cleanup-recovery" as const;
export const WORKTREE_EVIDENCE_CLEANUP_FLAG_ID = "worktree-evidence-cleanup" as const;
export const PULL_REQUEST_WRITING_FLAG_ID = "pull-request-writing" as const;
export const EDITABLE_INTENT_FLAG_ID = "editable-intent" as const;
export const COPILOT_FLAG_ID = "copilot" as const;
export const SESSIONLESS_FAILED_TASK_HISTORY_FLAG_ID = "sessionless-failed-task-history" as const;
export const SETUP_TOURS_FLAG_ID = "setup-tours" as const;
export const TRUSTED_FOLDERS_FLAG_ID = "trusted-folders" as const;
export const REPOSITORY_CLONE_FLAG_ID = "repository-clone" as const;
export const BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID = "backlog-delete-close-source" as const;
export const DISPLAY_SETTINGS_HUB_FLAG_ID = "display-settings-hub" as const;
export const INBOX_SETTINGS_HUB_FLAG_ID = "inbox-settings-hub" as const;
export const REMOTE_CONTROL_FLAG_ID = "remote-control" as const;
export const WORKFLOW_AUTO_SUBMIT_FLAG_ID = "foreman-workflow-auto-submit" as const;
export const WORKFLOW_MCP_AUTHORING_FLAG_ID = "workflow-mcp-authoring" as const;
export const WORK_STREAMS_FLAG_ID = "work-streams" as const;
export const REPORT_BRIEFS_FLAG_ID = "report-briefs" as const;
export const REPLY_BRIEFS_FLAG_ID = "reply-briefs" as const;
export const SYSTEM_NOTIFICATIONS_FLAG_ID = "system-notifications" as const;
export const WORKTREES_SPLIT_VIEW_FLAG_ID = "worktrees-split-view" as const;
export const COST_DASHBOARD_FLAG_ID = "cost-dashboard" as const;

export const FEATURE_FLAGS = [
  { id: "preview-navigation", label: "Preview navigation", description: "Try a new way to move between sessions while keeping your existing workspace, preferences and running tasks exactly where you left them.", stage: "preview", keywords: ["wayfinding"] },
  { id: "preview-timeline", label: "Preview timeline", description: "See a chronological overview of session activity.", stage: "preview", keywords: ["chronology"] },
  { id: "compact-history", label: "Compact history", description: "Group older activity into a compact history view.", stage: "default-on", keywords: ["archive"] },
  { id: "quick-replies", label: "Quick replies", description: "Keep common replies close to the composer.", stage: "default-on", keywords: ["shortcuts"] },
] as const satisfies readonly FeatureFlagDefinition[];
export const RETIRED_FEATURE_FLAG_IDS = [] as const;
