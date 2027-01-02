import {
  PullRequestDraftContestationSchema,
  PullRequestDraftSchema, PullRequestPublicationScopeSchema,
  PullRequestReviewBaseSchema,
} from "./pull-request-writing.ts";
import { LocalInspectorReviewSchema } from "./inspector-review.ts";
export { FeatureFlagIntentSchema } from "./feature-flags.ts";
export { shapingConfigView, ShapingIntentSchema, ShapingTestRequestSchema } from "./shaping.ts";
export type { ShapingConfigView, UnsupportedShaperView } from "./shaping.ts";
import type { TaskSkillPrompt } from "./shaping.ts";
import { SIGN_IN_REMINDERS_MAX } from "./shaping-sign-in.ts";
import { INBOX_MESSAGE_KINDS, type InboxMessageKind } from "./inbox.ts";
import { TASK_RETENTION_DEFAULT_DAYS, TASK_RETENTION_MIN_DAYS, TASK_RETENTION_MAX_DAYS, RECOVERY_DIFF_RETENTION_DEFAULT_DAYS, RECOVERY_DIFF_RETENTION_MIN_DAYS, RECOVERY_DIFF_RETENTION_MAX_DAYS } from "./worktree-retention.ts";
import { AutomaticCleanupConfigSchema, AutomaticCleanupPatchSchema, CLEANUP_HOLD_DEFAULT_DAYS } from "./worktree-automatic-cleanup.ts";
import { PLAN_APPROVAL_DECISION, PlanIdentitySchema, PlanReviewInputSchema, TaskPlanInputChangeSchema, TaskPlanInputsSchema } from "./managed-plans.ts";
import { workflowFindingReason } from "./workflow-reasons.ts";
import { NO_MISTAKES_REVIEW_WORKFLOW_ID } from "./builtin-workflow.ts";
import { INTENT_PROPOSAL_DECISION } from "./intent.ts";
import { z } from "zod";
import { PLAN_DECISION_LIMITS } from "./plan-decision-limits.ts";
import { ModelIdSchema } from "./model-id.ts";
import { boundedRecord, partialPatch } from "./zod-shapes.ts";
import { SESSION_PAUSE_MODES, SESSION_PAUSE_REASONS } from "./pause.ts";
import { PlanPublicationContextSchema } from "./plan-publication.ts";
import { WRAPUP_MODES, WRAPUP_TRIGGERS } from "./queue.ts";
import { WORKTREE_INVENTORY_LIMITS, parseLeftoverCheckoutId } from "./worktrees.ts";
import { STACK_DEPTH_LIMITS } from "./stacking.ts";
import { HOOK_BACKGROUND_TASKS_MAX, HOOK_SUBAGENT_TEXT_MAX } from "./hook-subagents.mjs";
import {
  HARNESS_LAUNCHED_TASK_KINDS,
  MAX_LABELS,
  MAX_TASK_DEPENDENCIES,
  MAX_TASK_EXTRA_REPOS,
  RESIDENT_TASK_REFUSAL,
  TASK_PRIORITIES,
  normalizeLabels,
  CHAT_WORKFLOW_REFUSAL,
  taskKindAllowsBacklog,
  taskKindAllowsSchedule,
  taskKindBacklogRefusal,
  taskKindCreator,
  taskKindPersonaRefusal,
} from "./task.ts";
import {
  LaunchResidentSchema,
  NewResidentProfileSettingsSchema,
  RESIDENT_RESTART_REQUEST_ID_REFUSAL,
  ResidentProfileRevisionRequestSchema,
  isResidentRestartRequestId,
} from "./residents.ts";
import { ResidentProfileOverridesSchema } from "./resident-overrides.ts";
import type { HarnessLaunchedTaskKind } from "./task.ts";
import {
  PipelineActionRequestSchema,
  PipelineConsoleRequestSchema,
  ENGINEER_EVENT_LIMITS,
  ENGINEER_STEP_COMPLETION_EVIDENCE,
  ENGINEER_STEP_NAMES,
  PIPELINE_PROVIDER_IDS,
  PipelinesConfigSchema,
} from "./pipeline.ts";
import { TaskSourcesConfigSchema } from "./task-source.ts";
import { WORK_UNIT_ID_PATTERN } from "./work-unit.ts";
import {
  WORK_STREAM_COLORS,
  WORK_STREAM_CURSOR_MAX_LENGTH,
  WORK_STREAM_ID_PATTERN,
  WORK_STREAM_NAME_MAX,
  validateWorkStreamName,
} from "./work-stream.ts";
import { dependencyKey as dependencyInputKey } from "./task-dependency.ts";
import { CHEAP_ACTIONS, DIVERGENCE_KINDS, SKIP_REASONS } from "./foreman.ts";
import { FOREMAN_MODEL_ROLES } from "./foreman-models.ts";
import { LLM_JOB_IDS } from "./llm-jobs.ts";
import { INTENT_MISMATCH_GAP_MAX, INTENT_MISMATCH_GAPS_MAX, INTENT_MISMATCH_REASON_MAX, INTENT_MISMATCH_TRIGGERS } from "./intent.ts";
import { CLAUDE_TRANSPORTS, CODEX_TRANSPORTS, GEMINI_TRANSPORTS, LLM_RUNNER_IDS } from "./llm.ts";
import { RASTER_IMAGE_MIME_TYPES } from "./images.ts";
import { REVIEW_SNOOZE_DELAY_IDS } from "./review-snooze.ts";
import type { StallKind } from "./stall.ts";
import { isWorkflowItemId, isWorkflowSnoozeId } from "./inbox/workflow-keys.ts";
import { isSystemAlertSnoozeId } from "./system-notifications.ts";
import { INBOX_CATEGORIES, type InboxCategory } from "./inbox/categories.ts";
import { DEFAULT_INBOX_WRITTEN_DETAIL, INBOX_WRITTEN_DETAILS, type InboxWrittenDetail } from "./inbox/written-detail.ts";
import { DEFAULT_INBOX_AUTOMATIC_SUMMARIES } from "./inbox/automatic-summaries-types.ts";
import { MEANWHILE_MAX_CHARS, oneLine } from "./async-input.ts";
import { VOICE_UI_DEFAULTS, VoiceRevisionSchema, VoiceUiConfigPatchSchema, VoiceUiConfigSchema } from "./voice.ts";
import { COPILOT_CONSOLE_DEFAULTS, CopilotConsoleConfigPatchSchema, CopilotConsoleConfigSchema } from "./copilot-console.ts";
import { SpokenNameSchema } from "./voice-names.ts";
import { RequestIdSchema, SpokenReplyInputSchema } from "./voice-direct-answers.ts";
import { VOICE_REPLY_SNAPSHOT_TOKEN_RE } from "./voice-replies.ts";
import { REPORT_BRIEF_LIMITS, REPORT_GUIDANCE_LIMIT, REPORT_ID_PATTERN, REPORT_LIMITS, REPORT_READ_ALL_BATCH } from "./reports.ts";
import { plainLinkText } from "./inbox-links.ts";
import {
  type StandingInstructionsDelivery,
  STANDING_INSTRUCTIONS_MAX_KEY_LENGTH,
  STANDING_INSTRUCTIONS_MAX_LENGTH,
  STANDING_INSTRUCTIONS_MAX_REPOSITORIES,
  STANDING_INSTRUCTIONS_MECHANISMS,
} from "./standing-instructions.ts";
import { LLM_SPEND_ROLES, REVIEW_CORRECTION_SPEND_SUFFIX, type LlmSpendContext } from "./llm-spend.ts";
import { OPEN_TARGET_IDS } from "./open-targets.ts";
import { SETUP_DEPENDENCY_IDS, SETUP_SERVICE_IDS } from "./setup-catalog.ts";
import {
  FILE_COMMENT_QUOTE_MAX,
  FILE_COMMENT_SURFACES,
  normalizeQuote,
} from "./file-comment-anchor.ts";
import {
  FILE_COMMENT_TEXT_LIMITS,
  HUMAN_SETTABLE_THREAD_STATUSES,
} from "./file-comments.ts";
import {
  PRODUCT_ISSUE_CLIENTS,
  PRODUCT_ISSUE_LIMITS,
  PRODUCT_ISSUE_PREFLIGHT_PROBLEMS,
  PRODUCT_ISSUE_TYPES,
} from "./product-issues.ts";
import {
  ARCHIVE_INDEX_STATUSES,
  ARCHIVE_KINDS,
  ARCHIVE_SEARCH_LIMITS,
  ARCHIVE_TEXT_LIMITS,
  decodeArchiveCursor,
  isArchiveId,
  isArchiveRepoSlot,
} from "./archives.ts";
import { SCOUT_REPORT_PATH_SHAPE, SCOUT_SUBMISSION_LIMITS, scoutReportSlug } from "./scouts.ts";
import { DEFAULT_SKIN, SKIN_IDS } from "./skins.ts";
import { EMULATOR_IDS, TERMINAL_BACKEND_IDS } from "./terminal.ts";
import type { EmulatorId, MultiplexerId } from "./terminal.ts";
import { SetupRowIdSchema } from "./setup-catalog.ts";
import {
  AGENT_TYPES,
  INSPECTOR_COMMENT_STATUSES,
  INSPECTOR_FAIL_KINDS,
  INSPECTOR_LEGACY_POSTED,
  INSPECTOR_OBSERVED_STATES,
  INSPECTOR_PR_STATES,
  INSPECTOR_SEVERITIES,
  INSPECTOR_SOURCES,
  MANAGED_END_DISPOSITIONS,
  PROMPTED_COMPLETION_OUTCOMES,
  PROMPTED_DIRECT_HANDOFF_KINDS,
  PROMPTED_RECOVERY_DELIVERY_STATES,
  PROMPTED_RECOVERY_REASONS,
  SESSION_AWAITING_LIMITS,
  SESSION_AWAITING_WAKE_SOURCES,
  SESSION_BLOCKER_KINDS,
  SESSION_BLOCKER_LIMITS,
  SESSION_RUNTIMES,
  TASK_KINDS,
  TASK_STATUSES,
  THINKING_LEVELS,
  ADVISOR_CHOICES,
} from "./types.ts";
import type {
  AdvisorChoice,
  AgentType,
  InspectorComment,
  InspectorInspection,
  SessionRuntime,
  StackLineage,
  Task,
  TaskKind,
  TaskRepoPrSummary,
} from "./types.ts";
import type { StackStanding } from "./stacking.ts";
import { supportsAdvisor, supportsEffort } from "./harness-capabilities.ts";
import { HARNESS_MODEL_INPUT_MODES } from "./model.ts";
import { INSPECTOR_LIMITS, INSPECTOR_MAX_EXTRA_REVIEWS, INSPECTOR_POSTURES } from "./inspector.ts";
import {
  DEFAULT_WORKFLOW_BINDING_DEFAULTS,
  WORKFLOW_ENGINES,
  DEFAULT_WORKFLOW_POLICY,
  WORKFLOW_CHECK_CONCURRENCY_LIMITS,
  DEFAULT_WORKFLOW_CONFIG,
  WORKFLOW_RETENTION_MODES,
  DEFAULT_WORKFLOW_RESUMPTION_POLICY,
  DEFAULT_WORKFLOW_EVIDENCE_READINESS_POLICY,
  CONTEXT_EVIDENCE_REF_KINDS,
  PERSONA_REPOSITORY_ACCESS_MODES,
  PERSONA_FINDING_BASES,
  INSPECTOR_FINDINGS_POLICIES,
  SESSION_ACTION_BLOCK_CODES,
  SESSION_ACTION_COMPLETION_KINDS,
  SESSION_ACTION_WARNING_CODES,
  SESSION_ACTION_WAIT_REASONS,
  WORKFLOW_BINDING_STATES,
  WORKFLOW_CHECK_SLOTS,
  WORKFLOW_CHECK_STATUSES,
  WORKFLOW_COMMAND_ARTIFACT_AVAILABILITY,
  WORKFLOW_COMMAND_ARTIFACT_KINDS,
  WORKFLOW_COMMAND_SOURCES,
  WORKFLOW_COMMAND_FAILURE_POLICIES,
  WORKFLOW_COMMAND_OUTPUT_LIMITS,
  WORKFLOW_COMMAND_TIMEOUT_MAX_MS,
  WORKFLOW_COMMAND_TIMEOUT_MIN_MS,
  WORKFLOW_COMPLETION_KINDS,
  WORKFLOW_DELIVERY_MODES,
  WORKFLOW_LIMITS,
  CODERABBIT_COMMAND_HELP,
  isCodeRabbitCommand,
  WORKFLOW_IMAGE_LIMITS,
  WORKFLOW_TEXT_EVIDENCE_LIMITS,
  WORKFLOW_EVIDENCE_COVERAGE_LIMITS,
  WORKFLOW_EVIDENCE_PROOF_CLASSES,
  WORKFLOW_EVIDENCE_PROOF_ROLES,
  WORKFLOW_EVIDENCE_READINESS_GAP_CODES,
  WORKFLOW_EVIDENCE_READINESS_POLICIES,
  WORKFLOW_JUDGE_EXHAUSTION_ACTIONS,
  WORKFLOW_EVIDENCE_READINESS_STATUSES,
  WORKFLOW_EVIDENCE_READINESS_WARNING_CODES,
  WORKFLOW_MISSING_PR_ACTIONS,
  WORKFLOW_EXECUTION_LIMITS,
  WORKFLOW_OPERATOR_ANSWERS_BYTES,
  WORKFLOW_OPERATOR_ANSWERS_TOO_LARGE,
  WORKFLOW_STEERING_LIMITS,
  WORKFLOW_GATE_WAIT_REASONS,
  WORKFLOW_GOAL_PROVENANCE_SIGNALS,
  WORKFLOW_GOAL_PROVENANCE_VERDICTS,
  WORKFLOW_NODE_ATTEMPT_STATES,
  WORKFLOW_RESUMPTION_POLICIES,
  WORKFLOW_RUN_STATUSES,
  WORKFLOW_SOURCE_PORTS,
  WORKFLOW_STALL_DEFAULT_MINUTES,
  WORKFLOW_SUBMISSION_MODES,
  WORKFLOW_SUBMISSION_STATUSES,
  WORKFLOW_TARGET_PORTS,
  WORKFLOW_TRIGGER_MODES,
  WORKFLOW_TRIGGER_SOURCES,
  WORKFLOW_EXTERNAL_SOURCE_KINDS,
  workflowCommandEvidenceContent,
} from "./workflow.ts";
import type {
  WorkflowDraftGraph,
  WorkflowEvidenceCoverageClaim,
  WorkflowEvidenceReadinessResult,
  WorkflowPersonaReviewInput,
  WorkflowEvidenceRepositoryScope,
  WorkflowJson,
  WorkflowPublishedBy,
} from "./workflow.ts";
import {
  ENSEMBLE_ARTIFACT_KINDS,
  ENSEMBLE_ARTIFACT_STATUSES,
  ENSEMBLE_ATTEMPT_STATUSES,
  ENSEMBLE_DECISION_ACTORS,
  ENSEMBLE_DECISION_STATUSES,
  ENSEMBLE_DRIVER_KEYS,
  ENSEMBLE_EVALUATION_STATUSES,
  ENSEMBLE_HARD_LIMITS,
  ENSEMBLE_LIMITS,
  ENSEMBLE_LLM_CALL_STATES,
  ENSEMBLE_LLM_PURPOSES,
  ENSEMBLE_MEMBER_STATUSES,
  ENSEMBLE_OUTCOME_KINDS,
  ENSEMBLE_PAYLOAD_VERSION,
  ENSEMBLE_PLAN_VERSION,
  ENSEMBLE_SOURCE_KINDS,
  ENSEMBLE_STAGE_DRIVER_KINDS,
  ENSEMBLE_STAGE_STATUSES,
  ENSEMBLE_STATUSES,
  ENSEMBLE_STRATEGY_IDS,
  ENSEMBLE_WORKFLOW_HANDOFF_STATES,
} from "./ensemble.ts";
import type {
  EnsembleArtifact,
  EnsembleAttempt,
  EnsembleDecision,
  EnsembleEvaluation,
  EnsembleEvent,
  EnsembleJson,
  EnsembleLlmCall,
  EnsembleMember,
  EnsemblePayloadEnvelope,
  EnsembleRun,
  EnsembleRunDetail,
  EnsembleStageAttempt,
  EnsembleSummary,
  EnsembleUnreadable,
  EnsembleWorkflowHandoff,
} from "./ensemble.ts";
import {
  SCHEDULE_COMPLETION_POLICIES,
  SCHEDULE_CRON_FIELD_COUNT,
  SCHEDULE_HISTORY_MAX_LIMIT,
  SCHEDULE_MISSED_POLICIES,
  SCHEDULE_OVERLAP_POLICIES,
  SCHEDULE_PREVIEW_DEFAULT_COUNT,
  SCHEDULE_PREVIEW_MAX_COUNT,
  cronFieldCount,
} from "./schedules.ts";

export const EffortLevelSchema = z.enum(THINKING_LEVELS);
const EffortOverrideSchema = EffortLevelSchema.nullable();

function effortOverridesPatch(ids: readonly string[]) {
  return boundedRecord(z.string(), EffortOverrideSchema, ids.length)
    .refine((entries) => Object.keys(entries).every((id) => ids.includes(id)), {
      message: "unknown background model slot",
    });
}

const StoredEffortOverridesSchema = z.record(z.string(), EffortOverrideSchema.catch(null))
  .optional().catch(undefined);
/** A Library Persona id, as a task names it. The same bound a resident profile's pin has. */
const TaskPersonaIdSchema = z.string().trim().min(1).max(200);
/** An advisor pin. Inherit is not a value: it is an omitted field, or `null` on an update. */
const AdvisorChoiceSchema = z.enum(ADVISOR_CHOICES);
const harnessEffortSchema = (agent: (typeof AGENT_TYPES)[number]) =>
  EffortLevelSchema.refine((level) => supportsEffort(agent, level), {
    message: "reasoning effort is not supported by this harness",
  });


/**
 * Pull requests one hook event may name. A multi-repository task opens one per repository it
 * changed, so this sits far above `MAX_TASK_EXTRA_REPOS + 1`; it exists so an oversized list is
 * refused before its URLs are parsed.
 */
export const HOOK_PR_URLS_MAX = 100;

/** Terminal env the hook / MCP client captures, used to bind an event to a session. */
export const EnvSchema = z
  .object({
    tmuxPane: z.string().optional(),
    weztermPane: z.string().optional(),
    itermSession: z.string().optional(),
    termProgram: z.string().optional(),
    /** Where the daemon's walk to the calling agent process starts (the hook's parent, or the agent itself). */
    agentPid: z.int().positive().optional(),
  })
  .prefault({});

/** One bounded sub-agent text field from a hook bridge (`hook-subagents.mjs` clips to the same bound). */
const HookSubagentText = z.string().min(1).max(HOOK_SUBAGENT_TEXT_MAX);

/** The Agent tool call a Claude `PostToolUse` reports. See `agentToolDescriptor`. */
const HookAgentToolSchema = z.object({
  agentId: HookSubagentText.optional(),
  /** Claude's `tool_response.status`; `async_launched` is a background agent. */
  status: HookSubagentText.optional(),
  subagentType: HookSubagentText.optional(),
  description: HookSubagentText.optional(),
});

/** One entry of Claude's in-flight `background_tasks`. See `backgroundTaskList`. */
const HookBackgroundTaskSchema = z.object({
  id: HookSubagentText,
  /** Claude's friendly label: `subagent`, `shell`, `monitor`, `workflow`, … */
  type: HookSubagentText.optional(),
  description: HookSubagentText.optional(),
  agentType: HookSubagentText.optional(),
});

/**
 * Payload a Claude Code hook posts to the daemon. The hook script forwards the
 * raw event JSON plus the terminal env it captured (pane ids), which the daemon
 * uses to bind the event to a discovered session.
 */
export const HookIngestSchema = z.object({
  event: z.string(),
  /**
   * Which harness's bridge sent this, and therefore whose event vocabulary `event` and
   * the payload fields below are written in. The daemon reads it to pick a `HookSpec`
   * (`harness/index.ts`); nothing else can tell a Claude `Stop` from another agent's.
   *
   * Defaulted rather than required, and the default can only ever be `claude`: the hook
   * script is installed into `~/.claude/settings.json` from a checkout that may lag this
   * code by any amount, so an ingest with no `agent` is by definition from the only
   * bridge that existed when it was installed. A second bridge sends the field.
   */
  agent: z.enum(AGENT_TYPES).optional().default("claude"),
  sessionId: z.string().nullable().optional().default(null),
  cwd: z.string().nullable().optional().default(null),
  transcriptPath: z.string().nullable().optional().default(null),
  ts: z.number().optional(),
  env: EnvSchema,
  // Selected fields lifted from the raw hook JSON; everything is optional.
  toolName: z.string().optional(),
  pullRequestEdit: z.object({
    writingDigest: z.hash("sha256").nullable(),
    checkout: z.string().max(4096).refine(path => path.startsWith("/") && ![...path].some(char => char.charCodeAt(0) < 32))
      .nullable().optional().catch(null),
    targetPullRequest: z.object({
      repository: z.string().max(256).regex(/^[\w.-]+\/[\w.-]+$/),
      number: z.int().positive(),
    }).optional().catch(undefined),
    checkOnly: z.literal(true).optional(),
  }).optional().catch(undefined),
  prompt: z.string().optional(),
  /**
   * Claude Code's id for the prompt a `UserPromptSubmit` carries (`prompt_id`). The same prompt's
   * Remote Control turn carries it too, so the registry captures a phone prompt into Goal once
   * whichever reports it first. Absent from a bridge installed before it was sent.
   */
  promptId: z.string().max(200).optional(),
  message: z.string().optional(),
  source: z.string().optional(),
  reason: z.string().optional(),
  // The harness's current permission mode, when its hook reports one. Left as a free
  // string on the wire - the registry normalizes it to a known PermissionMode - so a
  // mode a newer harness adds never fails hook ingest, it just doesn't render yet.
  permissionMode: z.string().optional(),
  // A GitHub PR URL the hook sniffed out of a PostToolUse tool result (e.g. the
  // link `gh pr create` prints). Optimistically decorates the session's card;
  // the PR poller is the source of truth that later confirms or clears it.
  prUrl: z.string().url().optional(),
  // EVERY PR URL that same tool result carried, in the order they were printed, with
  // `prUrl` above as its first element.
  //
  // Both, rather than replacing the scalar, because they answer different questions and
  // one of them is older than this field. `prUrl` is what decorates THIS CARD, and a card
  // has one chip; `prUrls` is what the agent opened, which on a multi-repo task is one per
  // repository it changed. Only the plural is fanned out to adoption, so a second
  // repository's pull request stops being invisible to the Inspector and to completion.
  //
  // Optional so a hook installed before this field existed keeps ingesting: the daemon
  // falls back to `[prUrl]`, which is exactly what it used to do.
  prUrls: z.array(z.string().url()).max(HOOK_PR_URLS_MAX).optional(),
  // True when the hook saw the agent RUN `gh pr create` - not merely print a PR URL.
  //
  // The distinction is the whole of the Inspector's consent model. `prUrl` above is a
  // loose text match that `gh pr view` trips just as readily: fine for a chip the
  // poller retracts a tick later, useless as grounds for writing to GitHub. This is
  // read off the command line itself, and it is what adopts a PR for review.
  //
  // Absent (not `false`) when it doesn't match, and absent on every non-Bash event.
  prCreated: z.boolean().optional(),
  // The sub-agent this hook fired inside, when it did. Claude stamps `agent_id` on every hook
  // a sub-agent's own tool calls raise, and those describe the sub-agent, not its parent: a
  // background agent's `PreToolUse` must not flip an idle parent back to working. The daemon
  // reads its presence and nothing else, so the value is a free string.
  //
  // Optional so a hook installed before this field existed keeps ingesting unchanged.
  agentId: z.string().min(1).max(200).optional(),
  // What a TERMINAL session's background sub-agents are read from (`harness/hook-subagents.ts`).
  // An SDK session's driver owns its sub-agents and the daemon ignores these for it.
  //
  // Each one CATCHES to absent rather than failing the parse. They ride on events that also
  // move the parent - `Stop` carries `backgroundTasks` - so a malformed descriptor must cost the
  // sub-agent row, never the parent's own state.
  //
  // The sub-agent's type, on the events a sub-agent raises (`SubagentStart`, `SubagentStop`).
  agentType: HookSubagentText.optional().catch(undefined),
  // The Agent tool call a `PostToolUse` reports: which agent it launched and whether it went to
  // the background.
  agentTool: HookAgentToolSchema.optional().catch(undefined),
  // The session's in-flight background work as `Stop` and `SubagentStop` list it. Present and
  // empty means nothing is running; absent means this event does not say.
  backgroundTasks: z.array(HookBackgroundTaskSchema).max(HOOK_BACKGROUND_TASKS_MAX).optional().catch(undefined),
  // True when the bridge cut `backgroundTasks` at its bound. The list is then NOT the whole
  // in-flight set - an agent past the cut is still running - so it may add agents but never stop
  // one by omission.
  backgroundTasksTruncated: z.literal(true).optional().catch(undefined),
});

export type HookIngest = z.infer<typeof HookIngestSchema>;

/** One rate-limit window as the statusLine forwarder normalizes it. `resetsAt` is epoch SECONDS. */
const RateLimitWindowSchema = z.object({
  usedPercentage: z.number(),
  resetsAt: z.number(),
});

/**
 * Normalized status-line payload the forwarder posts to the daemon. Claude Code
 * pipes a rich JSON blob to the configured statusLine command on every render;
 * our forwarder (hooks/harness-statusline.mjs) lifts the fields we care about
 * into this flat, camelCased shape - model, context window, reasoning effort, and
 * the subscription's rate limits - plus the terminal env used to bind it to a
 * discovered session. Everything but `env` is optional so an older Claude Code that
 * omits a field still validates.
 */
export const StatusLineIngestSchema = z.object({
  sessionId: z.string().nullable().optional().default(null),
  cwd: z.string().nullable().optional().default(null),
  ts: z.number().optional(),
  env: EnvSchema,
  model: z
    .object({ id: z.string().optional(), displayName: z.string().optional() })
    .optional(),
  contextWindow: z
    .object({
      /** Claude's own used-% (authoritative; matches what the terminal shows). */
      usedPercentage: z.number().optional(),
      contextWindowSize: z.number().optional(),
      /** Absolute tokens in context (input + cache), for the tooltip. */
      tokens: z.number().optional(),
    })
    .optional(),
  effort: EffortLevelSchema.optional(),
  /** A harness-native effort with no equivalent in the shared picker vocabulary. */
  nativeEffort: z.string().min(1).max(40).optional(),
  thinkingEnabled: z.boolean().optional(),
  /**
   * The subscription's rate-limit windows, lifted from `payload.rate_limits`.
   *
   * This is the terminal transport for a real subscription's limits; an embedded Claude
   * session can report the same account-global windows through its SDK driver. OpenTelemetry
   * has no quota metric. Cost is pointedly NOT taken from here even though the payload
   * carries it: OTel owns cost, and one source per fact is what keeps two numbers from
   * disagreeing on screen.
   *
   * Every level is optional because every level is genuinely absent for someone: an
   * API-key user has no `rate_limits` at all, a session that has not yet had an API
   * response has the key but no windows, and the two windows arrive independently.
   */
  rateLimits: z
    .object({
      fiveHour: RateLimitWindowSchema.nullable().optional(),
      sevenDay: RateLimitWindowSchema.nullable().optional(),
    })
    .optional(),
});
export type StatusLineIngest = z.infer<typeof StatusLineIngestSchema>;

/**
 * The transcript route's window shape, named here because its two halves live in different
 * processes and used to drift apart in prose: the daemon's `/api/sessions/:id/transcript`
 * route adds this fixed opening head to EVERY windowed read (so the goal the user set is
 * always present), while the tail count is the caller's - the Foreman worker's
 * `client.transcript` asks for `TRANSCRIPT_DEFAULT_TAIL_TURNS` explicitly, and the route
 * falls back to the same value when no `turns` param arrives. A default windowed read is
 * therefore head + tail = 60 turns; any comment counting only the tail undercounts by this
 * head.
 */
export const TRANSCRIPT_HEAD_TURNS = 12;
/** The tail half of the same window - see `TRANSCRIPT_HEAD_TURNS` for how the two compose. */
export const TRANSCRIPT_DEFAULT_TAIL_TURNS = 48;

/**
 * Who is typing, on the two routes that put a caller's own text into a session.
 *
 * ONE schema across `/send` and `/inject` rather than a copy each, because the daemon
 * makes one decision from it - may this actor write here - and two enums would let the
 * twin routes drift into disagreeing about the answer. Defaults to the human for the
 * reason `InjectPromptSchema.origin` states at length: a caller that forgets the field
 * should under-claim, never over-claim, and almost every caller IS a human.
 */
// Delegated session origin is server-owned, just like delegated answer identity.
const PromptOriginSchema = z.enum(["human", "foreman", "workflow"]).default("human");

/**
 * A Stuck row's fixed message: Nudge, Continue or Tell it to push. The text is
 * the daemon's, chosen by kind, so a caller can never send other words under the
 * daemon-written turn prefix.
 */
export const InboxMessageSchema = z.object({
  runId: z.string().min(1).max(500).optional(),
  kind: z.enum(INBOX_MESSAGE_KINDS as [InboxMessageKind, ...InboxMessageKind[]]),
});
export type InboxMessageInput = z.infer<typeof InboxMessageSchema>;

/** A message the user sends into a session from the dashboard. */
export const SendTextSchema = z.object({
  /** A one-send choice. Omit to check the command in the delivered words, false to suppress it. */
  answerAloud: z.boolean().optional(),
  /** Command classification before attachments, trimming, or clipboard edits changed the delivered text. */
  answerCommand: z.boolean().optional(),
  /** The queued row this draft was recalled from. A recalled spoken message stays a voice request. */
  recalledTurnId: z.string().min(1).max(256).optional(),
  text: z.string().min(1),
  /** Whether to submit (press Enter) after typing. Default true. */
  submit: z.boolean().optional().default(true),
  /**
   * See `PromptOriginSchema`. Carried here as well as on `/inject` because this is the
   * OTHER end of one delivery the Foreman worker splits across two routes: a submitted
   * answer goes through `/inject`, while an unsubmitted one - a draft the model asked to
   * leave in the composer - keeps this path deliberately, to spend no Enter. Both type
   * into somebody's pane, so both have to be able to say whose text it is.
   */
  origin: PromptOriginSchema,
});
export type SendText = z.infer<typeof SendTextSchema>;

/**
 * Select a row of the option menu a session is showing (a permission prompt, an
 * `AskUserQuestion` menu). Its own endpoint rather than a flag on `SendTextSchema`, because
 * it is not a message: nothing is typed, and the daemon re-reads the pane and refuses unless
 * the row still reads as `label` before it confirms anything (see `selectPaneOption`).
 *
 * `label` is required for exactly that check. Without it the payload would be a bare
 * position on a screen that may have repainted since the caller looked - which is how a
 * confident, well-formed request confirms the wrong row.
 */
/**
 * Who is answering, on the two routes that settle a session's pending ask.
 *
 * The same field, the same default and the same reason as `ResolveReviewSchema.by`: a
 * driver QUESTION answered here is written down as a resolved review so the conversation
 * can replay it (`sdk/answered-question.ts`), and the conversation may only put an answer
 * in the operator's voice if the operator gave it. Foreman reaches these routes over HTTP
 * exactly as the dashboard does, so it declares itself rather than being inferred - and the
 * default is the human, because every other caller IS one.
 */
// Delegated session identity is server-owned and never accepted in a request body.
const AnswerActorSchema = z.enum(["human", "foreman"]).optional().default("human");

export const SelectOptionSchema = z.object({
  requestId: z.string().min(1).optional(),
  number: z.number().int().min(1).max(99),
  label: z.string().min(1),
  by: AnswerActorSchema,
});
export type SelectOption = z.infer<typeof SelectOptionSchema>;

/**
 * Fill in and send a multi-select `AskUserQuestion` - the form that `SelectOptionSchema`
 * cannot express, because a form is answered by its whole state rather than by one row.
 *
 * Every checkbox row is sent, ticked or not, not just the ones the human changed. The
 * daemon diffs that against a fresh read of the pane and toggles only what differs, so
 * what crosses the wire is the ANSWER ("Alpha and Gamma, nothing else") rather than a list
 * of keystrokes to replay - which is what keeps a box someone ticked in the terminal
 * meanwhile from being silently inverted by a click made before it.
 *
 * `label` carries the same weight as it does above, and each row is re-checked against the
 * screen before anything is typed.
 */
export const SubmitOptionsSchema = z
  .object({
    requestId: z.string().min(1).optional(),
    options: z
      .array(
        z.object({
          number: z.number().int().min(1).max(99),
          label: z.string().min(1),
          checked: z.boolean(),
        }),
      )
      .min(1)
      .max(99)
      .optional(),
    /**
     * A DRIVER form's answers: one entry per question, by the question's own text.
     *
     * A second shape rather than a looser first one, because a driver form genuinely is
     * not a flat list of rows. `AskUserQuestion` carries up to four questions at once, each
     * numbering its own options from 1, so `{number, label, checked}` would be ambiguous
     * across them - two questions both have a row 1. The pane never had this problem
     * because its TUI shows one question at a time and the parser only ever saw that tab,
     * which is exactly why `driverDialog` refuses to flatten them.
     *
     * `text` is what a driver form can do and a pane form cannot: the harness accepts free
     * text where the human would rather write than pick, and the pane path has to refuse it
     * because a menu has no field to type into.
     */
    answers: z
      .array(
        z.object({
          question: z.string().min(1).max(4000),
          labels: z.array(z.string().min(1).max(500)).max(16),
          text: z.string().max(4000).optional(),
        }),
      )
      .min(1)
      .max(8)
      .optional(),
    by: AnswerActorSchema,
  })
  .refine((o) => Boolean(o.options) !== Boolean(o.answers), {
    message: "send either pane form rows or driver form answers, not both and not neither",
  });
export type SubmitOptions = z.infer<typeof SubmitOptionsSchema>;

/**
 * How far a submitted form actually got, returned alongside `ok`.
 *
 * A success here is not always a send, and the difference is the human's to see: the boxes
 * are ticked in all three, but only `submitted` reached Claude. The other two are Claude
 * having more to ask ("next-question") or refusing to call the form complete
 * ("unanswered"), both of which leave it on screen with something still to do.
 *
 * WHERE it is left on screen is the daemon's to say, not the outcome's - an `unanswered`
 * that could be walked back to the question and one stranded on the review tab are the
 * same outcome and different situations - so the response may also carry a `note` that
 * replaces the sentence the outcome alone would produce.
 */
export type FormOutcome = "submitted" | "next-question" | "unanswered";

/**
 * Rename a session from the dashboard - renames the underlying tmux session or
 * wezterm tab, which the next discovery sweep reads back as the card's name. The
 * length cap keeps a stray paste from becoming an unwieldy tmux session name; the
 * handle-specific character rules (tmux forbids `.`/`:`) live in the action, which
 * knows which pane backs the session.
 */
export const RenameSchema = z.object({
  name: z.string().min(1).max(200),
});
export type Rename = z.infer<typeof RenameSchema>;

/** One selectable choice within a `PlanDecision`. */
export { PLAN_DECISION_LIMITS };
// A managed form may append one final-bundle approval to the agent's questions.
export const MAX_PLAN_DECISIONS_WITH_APPROVAL = PLAN_DECISION_LIMITS.decisions + 1;

export const PlanDecisionOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  detail: z.string().optional(),
  recommended: z.boolean().optional(),
});

/** One question the human answers when resolving a `plan-decisions` review. */
export const PlanDecisionSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  options: z.array(PlanDecisionOptionSchema).min(1).max(PLAN_DECISION_LIMITS.options),
  multiSelect: z.boolean().optional(),
  allowOther: z.boolean().optional(),
});
export type PlanDecisionInput = z.infer<typeof PlanDecisionSchema>;

/**
 * Why a `request_input` ask could not be answered on its dashboard card, or null when it can.
 *
 * The card is the human's only way to answer, so an ask it cannot carry is refused before a
 * review exists rather than shown as something nobody can act on: a blank question has nothing
 * to read, a blank option label is a radio with no name, and two options with the same label
 * cannot be told apart - neither by the person choosing nor by the agent, which receives the
 * chosen option back as its LABEL. Shared by the MCP tool, which explains the refusal to the
 * agent in its own words, and by `CreateReviewSchema`, which holds the line for any client.
 */
export function inputQuestionProblem(
  question: string,
  options: ReadonlyArray<{ label: string }> | undefined,
): string | null {
  if (!question.trim()) return "the question is empty";
  const seen = new Set<string>();
  for (const [index, option] of (options ?? []).entries()) {
    const label = option.label.trim();
    if (!label) return `option ${index + 1} has an empty label`;
    const key = label.toLowerCase();
    if (seen.has(key)) return `more than one option is labelled "${label}", so the answer could not say which was chosen`;
    seen.add(key);
  }
  return null;
}

/**
 * An MCP-driven agent creating a review item bound to its session's pane.
 *
 * A `plan-decisions` review must carry at least one decision: the whole point of the
 * kind is to present selectable choices, and a decision-less one would reach the
 * dashboard as an empty form with nothing to submit.
 *
 * `input` MAY carry decisions too, and carries exactly one when it does - that is
 * `request_input` asking with discrete options, the replacement for Claude's built-in
 * `AskUserQuestion` menu (see `server/ask-channel.ts`). It reuses this shape rather than
 * growing a parallel one because `PlanDecision` already IS the question-with-options form,
 * and `DecisionForm` already renders it; the only difference is that an `input` has no plan
 * above it. The bound is asserted here rather than left to convention, because everything
 * downstream - the single `<fieldset>`, the "you answered" lead line - reads the one
 * question by position.
 *
 * `plan` and `diff` take no decisions at all: there is no control to render them on.
 */
export const CreateReviewSchema = z
  .object({
    env: EnvSchema,
    sessionId: z.string().nullable().optional().default(null),
    cwd: z.string().nullable().optional().default(null),
    kind: z.enum(["plan", "diff", "input", "plan-decisions"]),
    managedPlan: PlanReviewInputSchema.optional(),
    title: z.string().min(1),
    body: z.string(),
    /** The questions the human answers: many for `plan-decisions`, exactly one for `input`. */
    decisions: z.array(PlanDecisionSchema).max(PLAN_DECISION_LIMITS.decisions).optional(),
    /**
     * Offer "Remind me later" on this question. Only the `request_input` tool sends it, because
     * its agent is the one told how to carry on without an answer (`ReviewItem.snoozable`).
     */
    snoozable: z.boolean().optional(),
    /** Whether this input question may supply a recorded workflow decision. */
    workflowDecisionEligible: z.boolean().optional(),
    /**
     * The MCP child can return a receipt instead of long-polling, for a question and for a plan
     * form. The daemon decides how the ask waits and answers
     * `wait: "message"` or `wait: "call"`; a child from an older build never sends this and is
     * always told `call`.
     */
    asyncCapable: z.boolean().optional(),
    /** This caller can also accept a receipt after being told to wait inside the call. */
    convertible: z.boolean().optional(),
    /** What the agent does while the question is open: one line, `input` only. */
    meanwhile: z.string()
      .transform((line) => oneLine(line))
      .pipe(z.string().max(MEANWHILE_MAX_CHARS))
      .optional(),
    /** Original unclipped `request_input` question text, independent of the preview `title`. */
    question: z.string().trim().min(1).optional(),
    /** True when a structured `request_input` review stores only submitted context in `body`. */
    bodyIsContext: z.boolean().optional(),
    /**
     * The review id of the filed plan form this one revises, `plan-decisions` only. The daemon
     * accepts it for the same session's filed plan form that is still open, which it withdraws
     * in the same step, or that its own agent withdrew; it refuses anything else and files
     * nothing.
     */
    revises: z.string().trim().min(1).optional(),
  })
  .refine((r) => r.kind === "plan-decisions" || r.revises === undefined, {
    message: "only kind 'plan-decisions' can revise an earlier form",
    path: ["revises"],
  })
  .refine((r) => r.kind === "input" || r.snoozable !== true, {
    message: "only kind 'input' can offer Remind me later",
    path: ["snoozable"],
  })
  .refine((r) => r.kind === "input" || r.workflowDecisionEligible !== true, {
    message: "only kind 'input' can supply workflow decisions",
    path: ["workflowDecisionEligible"],
  })
  .refine((r) => r.kind === "input" || r.meanwhile === undefined, {
    message: "only kind 'input' can carry a meanwhile line",
    path: ["meanwhile"],
  })
  .refine((r) => r.kind === "input" || r.question === undefined, {
    message: "only kind 'input' can carry a question field",
    path: ["question"],
  })
  .refine((r) => r.question === undefined || (r.decisions?.length ?? 0) === 0, {
    message: "structured reviews carry their question in decisions, not a separate question field",
    path: ["question"],
  })
  .refine((r) => r.bodyIsContext !== true || (r.kind === "input" && r.decisions?.[0]?.id === "q"), {
    message: "only structured request_input reviews can mark body as context-only",
    path: ["bodyIsContext"],
  })
  .refine((r) => r.kind !== "plan-decisions" || r.managedPlan !== undefined || (r.decisions?.length ?? 0) > 0, {
    message: "kind 'plan-decisions' requires at least one decision",
    path: ["decisions"],
  })
  .refine((r) => r.kind !== "input" || (r.decisions?.length ?? 0) <= 1, {
    message: "kind 'input' carries at most one decision",
    path: ["decisions"],
  })
  // Reserved for intent cards, which Mission Control files itself (`fileIntentProposal`): a review
  // carrying it is read as a card, so no caller may file one.
  .refine((r) => !r.decisions?.some((d) => d.id === INTENT_PROPOSAL_DECISION), {
    message: `decision id '${INTENT_PROPOSAL_DECISION}' is reserved for Mission Control's intent cards`,
    path: ["decisions"],
  })
  .superRefine((r, ctx) => {
    if (r.kind !== "input") return;
    const decision = r.decisions?.[0];
    const problem = inputQuestionProblem(
      decision ? decision.question : (r.question ?? (r.body.trim() || r.title)),
      decision?.options,
    );
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `This question cannot be answered on its card: ${problem}`, path: ["decisions"] });
  })
  .refine((r) => r.kind === "plan-decisions" || r.kind === "input" || !r.decisions?.length, {
    message: "only kinds 'plan-decisions' and 'input' can carry decisions",
    path: ["decisions"],
  });
export type CreateReview = z.infer<typeof CreateReviewSchema>;

/** An MCP child reporting that its blocking result channel was canceled by the host. */
export const DetachReviewWaitSchema = z.object({
  env: EnvSchema,
  sessionId: z.string().nullable().optional().default(null),
  cwd: z.string().nullable().optional().default(null),
});
export const ListOpenQuestionsSchema = DetachReviewWaitSchema;
export const WithdrawQuestionSchema = DetachReviewWaitSchema.extend({
  reason: z.string().trim().min(1).max(2000),
});
export type DetachReviewWait = z.infer<typeof DetachReviewWaitSchema>;

// ---- public product issue reporting --------------------------------------------------

const productIssueUtf8 = new TextEncoder();
const productIssueUtf8AtMost = (value: string, max: number): boolean =>
  productIssueUtf8.encode(value).byteLength <= max;

const ProductIssueTitleSchema = z
  .string()
  .trim()
  .min(1)
  .max(PRODUCT_ISSUE_LIMITS.titleBytes)
  .refine((value) => productIssueUtf8AtMost(value, PRODUCT_ISSUE_LIMITS.titleBytes), {
    message: `title must be at most ${PRODUCT_ISSUE_LIMITS.titleBytes} UTF-8 bytes`,
  });

const ProductIssueDetailsSchema = z
  .string()
  .trim()
  .min(1)
  .max(PRODUCT_ISSUE_LIMITS.detailsBytes)
  .refine((value) => productIssueUtf8AtMost(value, PRODUCT_ISSUE_LIMITS.detailsBytes), {
    message: `details must be at most ${PRODUCT_ISSUE_LIMITS.detailsBytes} UTF-8 bytes`,
  });

const ProductIssueAttachmentUploadIdsSchema = z
  .array(
    z
      .string()
      .min(1)
      .max(PRODUCT_ISSUE_LIMITS.attachmentUploadIdChars)
      .regex(/^[A-Za-z0-9._-]+$/, "attachment upload ids must be daemon-issued basenames"),
  )
  .max(PRODUCT_ISSUE_LIMITS.attachmentCount)
  .default([])
  .refine((ids) => new Set(ids).size === ids.length, {
    message: "attachment upload ids must be unique",
  });

const PRODUCT_ISSUE_DRAFT_FIELDS = {
  type: z.enum(PRODUCT_ISSUE_TYPES),
  title: ProductIssueTitleSchema,
  details: ProductIssueDetailsSchema,
  attachmentUploadIds: ProductIssueAttachmentUploadIdsSchema,
};

/** Reporter-authored content only. Target, labels, source, and environment are not accepted. */
export const ProductIssueDraftSchema = z.object(PRODUCT_ISSUE_DRAFT_FIELDS).strict();
export type ProductIssueDraftInput = z.infer<typeof ProductIssueDraftSchema>;

/** One preview/submission opening, shared by the dashboard and authenticated MCP routes. */
export const ProductIssueRequestSchema = ProductIssueDraftSchema
  .extend({
    requestId: z.string().guid(),
    client: z.enum(PRODUCT_ISSUE_CLIENTS).default("browser"),
  })
  .strict();
export const ProductIssuePreviewRequestSchema = ProductIssueRequestSchema;
export const ProductIssueSubmitRequestSchema = ProductIssueRequestSchema;
export type ProductIssueRequestInput = z.infer<typeof ProductIssueRequestSchema>;

/**
 * The dashboard's mutation request: the same bounded report, plus the single-use grant minted
 * by the confirming step.
 *
 * Two earlier revisions of this are worth recording, because each was refused for a reason
 * the next one had to keep.
 *
 * It first echoed the preview's `draftIdentity`. That was wrong because `draftIdentity` is a
 * hash OF THE REQUEST: anything holding the draft can recompute it, and the same value then
 * authorizes every submission of that draft forever.
 *
 * It then carried a random token that the PREVIEW reply handed out. That fixed the recompute
 * but not the shape: previewing is a read, it happens on every settled keystroke, and a value
 * that arrives merely by looking is not a decision anybody took. Authority that falls out of
 * a read is authority nobody granted.
 *
 * So the token now comes from `POST /api/product-issues/confirm`, an internal step initiated by
 * the Report press and immediately spent by that same UI action. It expires in two minutes and
 * is retired on first terminal use.
 *
 * It still grants no authority of its own. Target, labels, source, environment and body are
 * re-derived at submission, and the daemon additionally requires that the re-derivation match
 * the content this grant was minted for - so a report whose derived content moved after it
 * was confirmed is refused rather than published unseen.
 */
export const ProductIssueDashboardSubmitRequestSchema = ProductIssueRequestSchema.extend({
  confirmationToken: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();

/** The confirming step takes exactly the report it is confirming, and nothing else. */
export const ProductIssueConfirmRequestSchema = ProductIssueRequestSchema;
export type ProductIssueDashboardSubmitInput = z.infer<
  typeof ProductIssueDashboardSubmitRequestSchema
>;

/** MCP identity is transport-owned and added beside the same bounded report request. */
export const McpProductIssueRequestSchema = ProductIssueRequestSchema
  .extend({
    env: EnvSchema,
    sessionId: z.string().nullable().optional().default(null),
    cwd: z.string().nullable().optional().default(null),
  })
  .strict();
export const McpProductIssuePreviewRequestSchema = McpProductIssueRequestSchema;
export const McpProductIssueSubmitRequestSchema = McpProductIssueRequestSchema;

export const ProductIssueEnvironmentSchema = z.object({
  missionControlVersion: z.string().min(1).max(100),
  platform: z.enum(["macOS", "Linux", "Windows", "Other"]),
  architecture: z.enum(["arm64", "x64", "arm", "ia32", "other"]),
  client: z.enum(PRODUCT_ISSUE_CLIENTS),
});

export const ProductIssueAttachmentStateSchema = z.object({
  enabled: z.boolean(),
  reason: z.string().nullable(),
});

export const ProductIssuePreviewSchema = z.object({
  outcome: z.literal("preview"),
  requestId: z.string().guid(),
  draftIdentity: z.string().regex(/^[0-9a-f]{64}$/),
  draft: ProductIssueDraftSchema,
  target: z.string().min(1),
  labels: z.array(z.string().min(1)),
  environment: ProductIssueEnvironmentSchema,
  body: z.string().max(PRODUCT_ISSUE_LIMITS.reportBodyBytes),
  attachments: ProductIssueAttachmentStateSchema,
});

const ProductIssueRefusedResultSchema = z.object({
  outcome: z.literal("refused"),
  message: z.string().min(1),
  retrySafe: z.literal(true),
});
const ProductIssueConfigurationResultSchema = z.object({
  outcome: z.literal("configuration"),
  message: z.string().min(1),
  retrySafe: z.literal(true),
});
const ProductIssueUnknownResultSchema = z.object({
  outcome: z.literal("unknown"),
  message: z.string().min(1),
  retrySafe: z.literal(false),
});

export const ProductIssuePreviewResponseSchema = z.discriminatedUnion("outcome", [
  ProductIssuePreviewSchema,
  ProductIssueRefusedResultSchema,
  ProductIssueConfigurationResultSchema,
]);

export const ProductIssueConfirmationSchema = z.object({
  outcome: z.literal("confirmation"),
  requestId: z.string().guid(),
  draftIdentity: z.string().regex(/^[0-9a-f]{64}$/),
  target: z.string().min(1),
  token: z.string().regex(/^[0-9a-f]{64}$/),
  expiresAt: z.number().int().positive(),
});

export const ProductIssueConfirmResponseSchema = z.discriminatedUnion("outcome", [
  ProductIssueConfirmationSchema,
  ProductIssueRefusedResultSchema,
  ProductIssueConfigurationResultSchema,
  // Confirming an opening that is already publishing is not retry-safe, and saying so here
  // rather than downgrading it to a refusal keeps the one distinction this feature exists to
  // protect: never invite a second press when an issue may already exist.
  ProductIssueUnknownResultSchema,
]);

export const ProductIssueSubmitResultSchema = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.literal("created"),
    issueUrl: z.string().url(),
    target: z.string().min(1),
    warning: z.string().min(1).max(2_000).optional(),
  }),
  ProductIssueRefusedResultSchema,
  ProductIssueConfigurationResultSchema,
  ProductIssueUnknownResultSchema,
]);

export const ProductIssuePreflightSchema = z.object({
  ready: z.boolean(),
  target: z.string().min(1).nullable(),
  attachments: ProductIssueAttachmentStateSchema,
  problems: z.array(
    z.object({
      code: z.enum(PRODUCT_ISSUE_PREFLIGHT_PROBLEMS),
      message: z.string().min(1),
    }),
  ),
});

/** Defined beside the task kinds so resident launch schemas share it without a cycle. */
export { MAX_TASK_EXTRA_REPOS };

/** MCP `create_task`'s `workUnit`: join the calling session's task's work unit, or start one. */
export const McpWorkUnitChoiceSchema = z.enum(["inherit", "new"]).describe(
  "Work unit for the new task. \"inherit\" joins the work unit of the task this session is running; " +
    "\"new\" starts its own. Omit it to let the session's task kind decide: a plan task's session " +
    "shares its work unit with the tasks it creates, every other session's tasks get their own",
);

/** MCP `create_task`'s `workStream`: inherit from calling task, choose Default, or name an open stream id. */
export const McpWorkStreamChoiceSchema = z.union([
  z.literal("inherit"),
  z.literal("default"),
  z.string().trim().regex(
    WORK_STREAM_ID_PATTERN,
    "workStream must be \"inherit\", \"default\", or a work stream id (ws_ and 26 Crockford base32 characters)",
  ),
]).describe(
  "Work stream for the new task. \"inherit\" (the default when omitted) uses the calling task's work stream; " +
    "\"default\" places the task in Default; an open work stream id (ws_...) places the task in that stream",
);
export type McpWorkStreamChoice = z.infer<typeof McpWorkStreamChoiceSchema>;

const McpCreateTaskBaseSchema = z.object({
  env: EnvSchema,
  sessionId: z.string().nullable().optional().default(null),
  cwd: z.string().min(1),
  repoRoot: z.string().min(1),
  title: z.string().min(1).max(200),
  intent: z.string().min(1),
  dependsOnTaskIds: z.array(z.string().min(1)).max(MAX_TASK_DEPENDENCIES).optional().default([]),
  dependsOnCurrentSession: z.boolean().optional().default(false),
  // Which work unit the new task joins - never an id: no request body chooses one. On the base
  // shape so all three creation routes accept it. Omitted, the calling session's task kind
  // decides (see `mcpCreateWorkUnitSource`).
  workUnit: McpWorkUnitChoiceSchema.optional(),
  // Which work stream the new task joins: inherit from the calling task, explicit Default, or an
  // existing open stream id. On the base shape so all three creation routes accept it.
  workStream: McpWorkStreamChoiceSchema.optional(),
});

const mcpTaskDependenciesAreBounded = ({
  dependsOnTaskIds,
  dependsOnCurrentSession,
}: {
  dependsOnTaskIds: string[];
  dependsOnCurrentSession: boolean;
}) => dependsOnTaskIds.length + (dependsOnCurrentSession ? 1 : 0) <= 50;

const mcpTaskDependencyRefinement = {
  path: ["dependsOnTaskIds"],
  message: "at most 50 task dependencies are allowed",
};

/** MCP supplies its own launch identity; the agent cannot choose a publication owner. */
export const McpPlanPublicationSchema = z.object({
  env: EnvSchema,
  sessionId: z.string().nullable().optional().default(null),
  cwd: z.string().nullable().optional().default(null),
}).strict();

/**
 * MCP `create_task`: create a backlog task and optionally bind it
 * to the session making the call. The daemon resolves that session from the same
 * pane/session/cwd evidence as the review channel; the MCP child never guesses a
 * Mission Control session id.
 */
export const McpCreateTaskSchema = McpCreateTaskBaseSchema.refine(
  mcpTaskDependenciesAreBounded,
  mcpTaskDependencyRefinement,
);
export type McpCreateTask = z.infer<typeof McpCreateTaskSchema>;

/**
 * Selector-bearing MCP task creation. This shape has its own route so an older daemon cannot
 * strip fields it does not know and create a valid-looking task in the wrong repository.
 */
export const McpCreateTaskV2Schema = McpCreateTaskBaseSchema.extend({
  targetRepository: z.string().trim().min(1).optional(),
  additionalRepositories: z
    .array(z.string().trim().min(1))
    .max(MAX_TASK_EXTRA_REPOS)
    .optional()
    .default([]),
}).refine(mcpTaskDependenciesAreBounded, mcpTaskDependencyRefinement);
export type McpCreateTaskV2 = z.infer<typeof McpCreateTaskV2Schema>;

/** The MCP tool exposes only the provider slug; its launch capability carries identity. */
export const McpAdoptPipelineRunSchema = z.object({
  slug: z.string().trim().min(1),
}).strict();
export type McpAdoptPipelineRun = z.infer<typeof McpAdoptPipelineRunSchema>;

/** A managed Engineer host reports the provider-owned checkout where it is authoring. */
export const McpReportPipelineWorkspaceSchema = z.object({
  path: z.string().trim().min(1),
}).strict();
export type McpReportPipelineWorkspace = z.infer<typeof McpReportPipelineWorkspaceSchema>;

/**
 * Identity added by the bundled MCP bridge when a retro follow-up reports no approved change.
 * There is intentionally no task id and no caller-controlled outcome: the daemon attributes
 * the live session, then permits this operation only for its linked retro follow-up Task.
 */
export const CompleteRetroNoChangeSchema = z.object({
  env: EnvSchema,
  sessionId: z.string().nullable().optional().default(null),
  cwd: z.string().nullable().optional().default(null),
}).strict();
export type CompleteRetroNoChange = z.infer<typeof CompleteRetroNoChangeSchema>;

/**
 * What the human picked for one decision, echoed back by option id.
 *
 * Ids and not labels: the label is display text that an agent may rewrite between asking
 * and being answered, while the id is the handle the question was built with. Unbounded
 * `selected` because a `multiSelect` decision has no fixed arity; empty is legal, since a
 * decision with `allowOther` can be answered entirely in free text.
 */
export const PlanDecisionAnswerSchema = z.object({
  decisionId: z.string().min(1),
  selected: z.array(z.string().min(1)).max(PLAN_DECISION_LIMITS.options),
  other: z.string().nullable().optional().default(null),
  note: z.string().nullable().optional(),
  chat: z.boolean().optional(),
});
export type PlanDecisionAnswerInput = z.infer<typeof PlanDecisionAnswerSchema>;

/**
 * The human's decision on a review, from the dashboard.
 *
 * `selections` is the structured twin of `response`, sent only by the decision form. The
 * agent still receives `response` verbatim - that contract is untouched - but the flattened
 * string cannot say which options were NOT taken, so the conversation replays the form from
 * this instead. Optional, because most resolutions have no form behind them: a free-text
 * `input`, an approve/reject note, a dismiss.
 *
 * `by` names the actor, defaulting to the human because this route is the dashboard's. The
 * Foreman worker is the one caller that must say otherwise, and it reaches the daemon
 * through this same HTTP route rather than in-process - so it declares itself here, and its
 * answers stay out of the conversation the human is credited with.
 */
export const ResolveReviewSchema = z.object({
  goalAmendmentClick: z.uuid().optional(),
  voiceSubmitId: z.uuid().optional(),
  workflowDecisionRequestId: z.uuid().optional(),
  action: z.enum(["approve", "reject", "answer", "dismiss"]),
  response: z.string().nullable().optional().default(null),
  selections: z.array(PlanDecisionAnswerSchema).max(MAX_PLAN_DECISIONS_WITH_APPROVAL)
    .refine(answers => answers.length <= PLAN_DECISION_LIMITS.decisions || answers.some(a => a.decisionId === PLAN_APPROVAL_DECISION),
      "The extra decision is reserved for final-bundle approval.")
    .nullable().optional().default(null),
  by: AnswerActorSchema,
  /**
   * "Approve all future bundles for this task", ticked on a managed plan's final-bundle form.
   * Only a submitted answer grants it: a dismissal decided nothing, so the route reads it
   * only beside `action: "answer"`.
   */
  approveFutureBundles: z.boolean().optional(),
  /**
   * An intent card's answer (docs/plans/editable-intent, plan section 4): the text in the card's
   * box, which **Accept** applies. Checked against `INTENT_MAX` when parsed (declared further down).
   */
  intentText: z.string().refine((text) => text.length <= INTENT_MAX, "The intent is too long.").optional(),
  /** "Stop asking about intent changes for this task", ticked on an intent card. Honoured with either answer. */
  stopAskingIntent: z.boolean().optional(),
  /** The request id of a desktop click armed for the card's session (contract C7). Labels the surface only. */
  intentClick: z.uuid().optional(),
}).transform((resolution) => ({
  ...resolution,
  response: resolution.action === "dismiss" ? null : resolution.response,
  // A dismiss chose nothing by definition, so it carries no form to replay. Cleared here
  // beside the response for the same reason that one is: a client sending both a dismiss
  // and a set of selections is contradicting itself, and the stored row must not.
  selections: resolution.action === "dismiss" ? null : resolution.selections,
}));
export type ResolveReview = z.infer<typeof ResolveReviewSchema>;

/**
 * The phone inbox's two MCP routes (`/mcp/remote-inbox/list` and `/answer`, Phase 5 of
 * docs/plans/remote-control-sdk-sessions). The caller is found from `env`, `sessionId` and `cwd` as
 * every MCP route finds it; who is answering is never in the body: the daemon records the operator,
 * via Remote Control, only under its acceptance rule (`src/server/remote-inbox.ts`).
 */
export const RemoteInboxListSchema = DetachReviewWaitSchema;
export const RemoteInboxAnswerSchema = DetachReviewWaitSchema.extend({
  id: z.string().trim().min(1).max(200),
  action: z.enum(["approve", "reject", "answer", "dismiss"]),
  response: z.string().max(20_000).nullable().optional(),
  selections: z.array(PlanDecisionAnswerSchema).max(MAX_PLAN_DECISIONS_WITH_APPROVAL).nullable().optional(),
});
export type RemoteInboxAnswerInput = z.infer<typeof RemoteInboxAnswerSchema>;

/**
 * "Remind me later" on a `request_input` question, from the dashboard.
 *
 * `delay` is an id, never a duration or a timestamp: the daemon owns the clock and adds the
 * delay to its own time. `meanwhile` is what the agent is told to do until the question comes
 * back, and defaults to its best judgment. It is honoured only on the first snooze of a
 * question, because that is the only time the agent hears anything (`ReviewSnooze.mode`).
 */
export const SnoozeReviewSchema = z.object({
  delay: z.enum(REVIEW_SNOOZE_DELAY_IDS),
  meanwhile: z
    .discriminatedUnion("mode", [
      z.object({ mode: z.literal("judgment") }),
      z.object({ mode: z.literal("hold") }),
      z.object({ mode: z.literal("option"), optionId: z.string().min(1).max(64) }),
    ])
    .optional()
    .default({ mode: "judgment" }),
});
export type SnoozeReview = z.infer<typeof SnoozeReviewSchema>;

/** MCP `report_status`: update the session's activity line. */
export const StatusSchema = z.object({
  env: EnvSchema,
  sessionId: z.string().nullable().optional().default(null),
  activity: z.string().min(1),
});
export type StatusReport = z.infer<typeof StatusSchema>;

// ---- session blockers ----

/** One line of operator-readable text: trimmed, non-empty, no line breaks. */
const blockerLine = (max: number) =>
  z.string().trim().min(1).max(max).refine((v) => !/[\r\n]/.test(v), { message: "must be one line" });

/** An http(s) link, or null. Anything else would be a link the dashboard refuses to open. */
const BlockerUrlSchema = z
  .string()
  .trim()
  .max(SESSION_BLOCKER_LIMITS.url)
  .url()
  .refine((v) => /^https?:\/\//i.test(v), { message: "must be an http(s) URL" });

/** What a session reports about itself through `report_blocker`. */
export const ReportBlockerBodySchema = z.object({
  kind: z.enum(SESSION_BLOCKER_KINDS),
  reason: blockerLine(SESSION_BLOCKER_LIMITS.reason),
  waitingOn: blockerLine(SESSION_BLOCKER_LIMITS.waitingOn),
  resumeWhen: blockerLine(SESSION_BLOCKER_LIMITS.resumeWhen),
  referenceUrl: BlockerUrlSchema.nullable().optional().default(null),
  details: z.string().trim().max(SESSION_BLOCKER_LIMITS.details).nullable().optional()
    .transform((v) => (v ? v : null)),
});
export type ReportBlockerBody = z.infer<typeof ReportBlockerBodySchema>;

/** `POST /mcp/blocker`: bound to the caller the way `/mcp/status` is. */
export const McpReportBlockerSchema = ReportBlockerBodySchema.extend({
  env: EnvSchema,
  sessionId: z.string().nullable().optional().default(null),
});

/**
 * The `id` of the blocker the caller was looking at. A re-report keeps it, so it names one
 * blocker across updates; a different blocker reported since has a different one, and the
 * daemon refuses rather than act on a blocker the caller never saw.
 */
const ExpectedBlockerSchema = z.string().min(1).max(64);

/** `POST /api/sessions/:id/blocker/clear`, and the session-control action that maps to it. */
export const ClearBlockerSchema = z.object({
  resolution: blockerLine(SESSION_BLOCKER_LIMITS.resolution).optional(),
  blockerId: ExpectedBlockerSchema.optional(),
}).strict();
export type ClearBlocker = z.infer<typeof ClearBlockerSchema>;

/** `POST /mcp/blocker/clear`: the session clearing its own blocker. */
export const McpClearBlockerSchema = z.object({
  env: EnvSchema,
  sessionId: z.string().nullable().optional().default(null),
  resolution: blockerLine(SESSION_BLOCKER_LIMITS.resolution).optional(),
});

// ---- agent reports ----

/** One line of a brief: whitespace collapses, and only the text the operator reads is counted. */
const reportBriefLine = (max: number) => z.string().max(REPORT_BRIEF_LIMITS.raw).transform(oneLine)
  .refine((text) => plainLinkText(text).length <= max, {
    message: `must be at most ${max} characters, counting a link as its label`,
  });

/**
 * A report's brief, as the agent sends it. `needsYou` is required so the agent has to answer it;
 * empty means nothing is needed. Shared by the tool and the daemon, which stores blanks as null.
 */
export const ReportBriefSchema = z.object({
  outcome: reportBriefLine(REPORT_BRIEF_LIMITS.outcome)
    .refine((text) => text.length > 0, { message: "say what happened" })
    .describe(`What happened or what you found, in one or two plain sentences (${REPORT_BRIEF_LIMITS.outcome} characters)`),
  needsYou: reportBriefLine(REPORT_BRIEF_LIMITS.needsYou)
    .describe(`What the operator has to do now, as an instruction (${REPORT_BRIEF_LIMITS.needsYou} characters). Pass an empty string when nothing is needed`),
  watchOut: reportBriefLine(REPORT_BRIEF_LIMITS.watchOut).optional()
    .describe(`Only something that would change what the operator does next (${REPORT_BRIEF_LIMITS.watchOut} characters). Omit it otherwise; most reports have none`),
});

/**
 * What an agent sends with `spoken_reply`, with the brief of its final reply (`reply-briefs`): the
 * same lines and limits as a report's. Always optional, and refused with a work update, which must
 * stand alone. A session's tool offers `brief` only when the preview was on as it started.
 */
export const BriefedSpokenReplyInputSchema = SpokenReplyInputSchema.safeExtend({
  brief: ReportBriefSchema.extend({
    outcome: ReportBriefSchema.shape.outcome
      .describe(`Your answer, or what happened, in one or two plain sentences (${REPORT_BRIEF_LIMITS.outcome} characters)`),
    watchOut: ReportBriefSchema.shape.watchOut
      .describe(`Only something that would change what the operator does next (${REPORT_BRIEF_LIMITS.watchOut} characters). Omit it otherwise; most replies have none`),
  }).optional().describe("What the operator reads first, written by you. Only with a final reply"),
});

/**
 * What an agent sends with `post_report`. The MCP tool validates the same fields first, so the
 * agent reads a refusal rather than a transport error; this is the daemon's own check.
 */
export const PostReportBodySchema = z.object({
  /** One line: whitespace and line breaks collapse to single spaces. */
  title: z.string().max(REPORT_LIMITS.title * 4).transform(oneLine)
    .pipe(z.string().min(1, "a report needs a title").max(REPORT_LIMITS.title)),
  body: z.string().trim().min(1, "a report needs a body").max(REPORT_LIMITS.body),
  /** Optional here: a session started before `report-briefs` was on has a tool without it. */
  brief: ReportBriefSchema.optional(),
  /** A checkout-relative `.html` or `.md` document, copied when the report is posted. */
  file: z.string().trim().min(1).max(REPORT_LIMITS.path).optional(),
  url: z.string().trim().max(REPORT_LIMITS.url).url()
    .refine((v) => /^https?:\/\//i.test(v), { message: "must be an http(s) URL" }).optional(),
  /** The id of this agent's own earlier report that this one replaces. */
  replaces: z.string().trim().regex(REPORT_ID_PATTERN, "must be a report id such as r-12").optional(),
  /** Optional originating operator request id from a `[mission-control:...]` marker for verified pairing. */
  requestId: RequestIdSchema.optional(),
});
export type PostReportBody = z.infer<typeof PostReportBodySchema>;

/** `POST /mcp/reports`: bound to the caller the way `/mcp/reviews` is. */
export const McpPostReportSchema = PostReportBodySchema.extend({
  env: EnvSchema,
  sessionId: z.string().nullable().optional().default(null),
  cwd: z.string().nullable().optional().default(null),
});

/**
 * `POST /api/reports/:id/reply`: the operator's words, delivered as a message that names and
 * restates the report. The cap leaves room for the restated report inside one message.
 */
export const ReportReplySchema = z.object({
  text: z.string().trim().min(1, "a reply needs words")
    .max(REPORT_LIMITS.body, `a reply can be at most ${REPORT_LIMITS.body} characters`),
});

/**
 * `POST /api/voice/replies/:id/reply`: extends `ReportReplySchema` with an optional deliberate
 * handoff confirmation (`confirmTargetSessionId`) required under `focused-inbox` when the Reply's
 * originating conversation changed or a resident was relaunched in a replacement session.
 */
export const VoiceReplyAnswerSchema = ReportReplySchema.extend({
  confirmTargetSessionId: z.string().trim().min(1).max(200).optional(),
}).strict();

/**
 * `POST /api/reports/:id/follow-up`: the operator's words for the new task. Optional, because a
 * retry dispatches the task the first call created and reads no words.
 */
export const ReportFollowUpSchema = z.object({
  text: z.string().trim()
    .max(REPORT_LIMITS.body, `a follow-up's instructions can be at most ${REPORT_LIMITS.body} characters`)
    .optional().default(""),
});

/**
 * The `reports` settings entry (Settings > Reports). `guidance` is the operator's own text for
 * when to post a report, or null for the default (`DEFAULT_REPORT_GUIDANCE`).
 */
export const ReportsSettingsSchema = z.object({
  guidance: z.string().max(REPORT_GUIDANCE_LIMIT).nullable().catch(null).default(null),
});
export type ReportsSettings = z.infer<typeof ReportsSettingsSchema>;

/**
 * `PUT /api/reports/guidance`: save the operator's guidance, or null to reset it to the default.
 * Trimmed; blank text is the same as null, so a cleared box resets rather than saving nothing.
 */
export const ReportGuidanceUpdateSchema = z.object({
  guidance: z.string().trim()
    .max(REPORT_GUIDANCE_LIMIT, `report guidance can be at most ${REPORT_GUIDANCE_LIMIT} characters`)
    .nullable()
    .transform((text) => (text ? text : null)),
}).strict();

export const InboxWrittenDetailSchema = z.enum(INBOX_WRITTEN_DETAILS);

/**
 * What the dashboard guidance routes (`GET`/`PUT /api/reports/guidance`) answer: the saved text,
 * the text in force, the default, the limit, and (when `focused-inbox` is on) the separate Report
 * writing style and active `writtenDetail`. Every base field (`guidance`, `effective`,
 * `defaultGuidance`, `limit`) is required, and the dashboard parses an answer against this rather
 * than filling a missing base field in, so a malformed answer reads as a failure and never as an
 * empty editor; the two Focused Inbox fields (`style`, `writtenDetail`) are optional and omitted
 * while `focused-inbox` is off. (`GET /mcp/reports/guidance` uses a smaller payload of
 * `{ guidance, style?, brief?, replyBrief? }`: `brief: true` makes `post_report` require one, and
 * `replyBrief: true` makes `spoken_reply` ask for one.)
 */
export const ReportGuidanceViewSchema = z.object({
  /** The operator's own text, or null while the default is in force. */
  guidance: z.string().nullable(),
  /** The guidance new sessions' `post_report` carries. */
  effective: z.string(),
  defaultGuidance: z.string(),
  limit: z.number().int().positive(),
  /** Effective Report writing style appended while `focused-inbox` is on; omitted when off. */
  style: z.string().optional(),
  /** Active `inbox.writtenDetail` preference backing `style`; omitted when `focused-inbox` is off. */
  writtenDetail: InboxWrittenDetailSchema.optional(),
  /** What new sessions are told about the brief; omitted unless `report-briefs` is in force. */
  brief: z.string().optional(),
});
export type ReportGuidanceView = z.infer<typeof ReportGuidanceViewSchema>;

/** `POST /api/reports/mutes`: mute one author, named by the key its reports carry. */
export const ReportMuteBodySchema = z.object({
  authorKey: z.string().trim().min(1).max(512)
    .regex(/^(resident|session):.+$/, "must be an author key such as session:<id> or resident:<id>"),
}).strict();

/**
 * `POST /api/reports/read-all`: Mark all read for exactly the reports the Reports section listed
 * when it was pressed, so a report that arrives after the click is not cleared. One request
 * carries at most `REPORT_READ_ALL_BATCH` ids; the dashboard sends a longer list in batches
 * (`markAllReportsRead`).
 */
export const ReportReadAllSchema = z.object({
  ids: z.array(z.string().regex(REPORT_ID_PATTERN, "must be a report id such as r-12")).min(1).max(REPORT_READ_ALL_BATCH),
}).strict();

/**
 * `POST /api/reports/:id/read-with-reply`: explicitly labeled transactional joint read for one
 * visible paired Report and linked Reply (`focused-inbox` Phase 4). Validates the exact Report
 * version, linked Reply id, and bounded pair snapshot token so stale replacements refuse rather
 * than retargeting.
 */
export const ReportReadWithReplySchema = z.object({
  reportVersion: z.number().int().min(1),
  replyId: RequestIdSchema,
  pairToken: z.string().regex(VOICE_REPLY_SNAPSHOT_TOKEN_RE, "pairToken is invalid"),
}).strict();
export type ReportReadWithReplyRequest = z.infer<typeof ReportReadWithReplySchema>;

/**
 * `POST /api/reports/:id/publish`: Publish as scout. Takes nothing but the report id in its path.
 * The daemon builds the page from the report's stored document, so this body is strict and empty:
 * a request that tries to supply a page, a path or anything else is refused and archives nothing.
 */
export const ReportPublishSchema = z.strictObject({});

/** `POST /api/sessions/:id/blocker/reply`: flag a likely answer without clearing anything. */
export const FlagBlockerReplySchema = z.object({
  note: z.string().trim().max(SESSION_BLOCKER_LIMITS.note).optional(),
  referenceUrl: BlockerUrlSchema.optional(),
  blockerId: ExpectedBlockerSchema.optional(),
}).strict();
export type FlagBlockerReply = z.infer<typeof FlagBlockerReplySchema>;

/** What a session declares about itself through `report_awaiting`. */
export const ReportAwaitingBodySchema = z.object({
  what: blockerLine(SESSION_AWAITING_LIMITS.what),
  wakeSource: z.enum(SESSION_AWAITING_WAKE_SOURCES),
  /**
   * Required: when the process should be done, as an ISO 8601 date-time with a time zone. Read
   * on the wire as text and handed on as epoch ms. Its bounds are relative to the moment the
   * daemon receives it (after now, at most `SESSION_AWAITING_LIMITS.maxMinutes` later), so the
   * registry checks them where the clock is read, not here.
   */
  expectedBy: z.string().trim().datetime({ offset: true }).transform((v) => Date.parse(v)),
  referenceUrl: z.string().trim().max(SESSION_AWAITING_LIMITS.url).url()
    .refine((v) => /^https?:\/\//i.test(v), { message: "must be an http(s) URL" })
    .nullable().optional().default(null),
  details: z.string().trim().max(SESSION_AWAITING_LIMITS.details).nullable().optional()
    .transform((v) => (v ? v : null)),
});
export type ReportAwaitingBody = z.infer<typeof ReportAwaitingBodySchema>;

/** `POST /mcp/awaiting`: bound to the caller the way `/mcp/blocker` is. */
export const McpReportAwaitingSchema = ReportAwaitingBodySchema.extend({
  env: EnvSchema,
  sessionId: z.string().nullable().optional().default(null),
});

/** `POST /mcp/awaiting/clear`: the session clearing its own wait. */
export const McpClearAwaitingSchema = z.object({
  env: EnvSchema,
  sessionId: z.string().nullable().optional().default(null),
  resolution: blockerLine(SESSION_AWAITING_LIMITS.resolution).optional(),
});

/**
 * `POST /api/sessions/:id/awaiting/clear`, and the session-control action that maps to it.
 * `awaitingId` names the wait the caller was looking at, so a replacement is refused. Required:
 * every view that offers Clear holds the id, and a Clear without one could end a wait the
 * session declared after the caller looked.
 */
export const ClearAwaitingSchema = z.object({
  resolution: blockerLine(SESSION_AWAITING_LIMITS.resolution).optional(),
  awaitingId: z.string().min(1).max(64),
}).strict();
export type ClearAwaiting = z.infer<typeof ClearAwaitingSchema>;

/**
 * The two optional triage fields every task-writing schema shares, spread into both
 * `DispatchSchema` and `UpdateTaskSchema` so a task created by the dispatch form, a
 * task source, or a retriage PATCH is validated by exactly one definition.
 *
 * `labels` normalizes in the SCHEMA rather than at a call site: `parseBody` is the
 * only door into a mutating route, so putting the transform here means no writer can
 * reach the DB with duplicated, untrimmed or unbounded tags - including the task
 * sources that will write these without a human in the loop. The pre-transform
 * `.max()` bounds the array before it is walked, so a huge POST is rejected rather
 * than silently truncated.
 */
const TASK_TRIAGE_FIELDS = {
  priority: z.enum(TASK_PRIORITIES).nullable().optional().default(null),
  labels: z.array(z.string()).max(MAX_LABELS).optional().default([]).transform(normalizeLabels),
};

/**
 * How a same-repository dependency releases its dependent: after its pull request merges, or
 * as soon as it has an open one (stacked). Absent means "inherit the Shipping default at
 * evaluation time" (`effectiveEdgeMode` in `@shared/stacking.ts`), so an edge stored before
 * this field existed follows whatever the operator sets later.
 */
export const DependencyModeSchema = z.enum(["merge", "stack"]);

/** A dependency target selected from the backlog or the live-session list. */
export const TaskDependencyInputSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("task"), taskId: z.string().min(1), mode: DependencyModeSchema.optional() }),
  z.object({ type: z.literal("session"), sessionId: z.string().min(1), mode: DependencyModeSchema.optional() }),
  PlanIdentitySchema.extend({ type: z.literal("plan") }).strict(),
  // An item in a task source's tracker. A task source's sweep is what creates these; an
  // edit names an existing one to keep it.
  z.object({
    type: z.literal("source"),
    sourceId: z.string().min(1).max(64),
    externalId: z.string().min(1).max(500),
    url: z.string().max(2000).nullable().optional(),
    title: z.string().max(500).optional(),
  }),
  // An edge a newer build wrote. It can only be kept, never created.
  z.object({ type: z.literal("unknown"), key: z.string().min(1).max(20_000) }),
]);
export type TaskDependencyInput = z.infer<typeof TaskDependencyInputSchema>;

const TaskDependenciesSchema = z
  .array(TaskDependencyInputSchema)
  .max(MAX_TASK_DEPENDENCIES)
  .superRefine((dependencies, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < dependencies.length; i++) {
      const dependency = dependencies[i]!;
      const key = dependencyInputKey(dependency);
      if (seen.has(key)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i], message: "duplicate task dependency" });
      }
      seen.add(key);
    }
  });

/**
 * The model id vocabulary. Defined in `model-id.ts`, a leaf module, so browser-safe shared
 * modules that `protocol.ts` itself imports (the resident profile schema) can use it without
 * an import cycle; re-exported here for every existing reader.
 */
export { ModelIdSchema };

/** Bounds for the aggregate harness model catalog carried over HTTP. */
export const HARNESS_MODEL_CATALOG_LIMITS = {
  choices: 512,
  labelChars: 120,
  hintChars: 160,
  providerChars: 64,
  contextWindow: 100_000_000,
  inputModes: 2,
} as const;

export const HARNESS_MODEL_CATALOG_SOURCES = ["shipped", "live", "cached", "fallback"] as const;
export type HarnessModelCatalogSource = (typeof HARNESS_MODEL_CATALOG_SOURCES)[number];

/** Stable diagnostics only. Child output and error text never enter this vocabulary. */
export const HARNESS_MODEL_CATALOG_PROBLEMS = [
  "unsupported",
  "unavailable",
  "invalid_response",
  "rpc_failed",
  "process_failed",
  "timeout",
  "output_limit",
] as const;
export type HarnessModelCatalogProblem = (typeof HARNESS_MODEL_CATALOG_PROBLEMS)[number];

export const HarnessModelChoiceSchema = z
  .object({
    id: ModelIdSchema,
    label: z.string().min(1).max(HARNESS_MODEL_CATALOG_LIMITS.labelChars),
    hint: z.string().max(HARNESS_MODEL_CATALOG_LIMITS.hintChars).nullable(),
    provider: z.string().min(1).max(HARNESS_MODEL_CATALOG_LIMITS.providerChars).nullable(),
    contextWindow: z
      .number()
      .int()
      .positive()
      .max(HARNESS_MODEL_CATALOG_LIMITS.contextWindow)
      .nullable(),
    reasoning: z.boolean().nullable(),
    launchEfforts: z.array(z.enum(THINKING_LEVELS)).max(THINKING_LEVELS.length).optional(),
    inputModes: z
      .array(z.enum(HARNESS_MODEL_INPUT_MODES))
      .max(HARNESS_MODEL_CATALOG_LIMITS.inputModes),
  })
  .strict();
export type HarnessModelCatalogChoice = z.infer<typeof HarnessModelChoiceSchema>;

export const HarnessModelCatalogSchema = z
  .object({
    choices: z
      .array(HarnessModelChoiceSchema)
      .max(HARNESS_MODEL_CATALOG_LIMITS.choices),
    source: z.enum(HARNESS_MODEL_CATALOG_SOURCES),
    refreshedAt: z.string().datetime().nullable(),
    problem: z.enum(HARNESS_MODEL_CATALOG_PROBLEMS).nullable(),
  })
  .strict();
export type HarnessModelCatalog = z.infer<typeof HarnessModelCatalogSchema>;

const harnessModelCatalogShape = Object.fromEntries(
  AGENT_TYPES.map((agent) => [agent, HarnessModelCatalogSchema]),
) as Record<AgentType, typeof HarnessModelCatalogSchema>;

/** One catalog for every harness, with neither missing nor future/unknown keys accepted. */
export const HarnessModelCatalogsSchema = z.object(harnessModelCatalogShape).strict();
export type HarnessModelCatalogs = z.infer<typeof HarnessModelCatalogsSchema>;

/** The only query form supported by `GET /api/harnesses/models`. */
export const HarnessModelCatalogQuerySchema = z
  .object({ refresh: z.literal("1").optional() })
  .strict();


export const TaskPlanStorageSchema = z.enum(["repository", "local"]).nullable().optional()
  .describe("Plan tasks only: local or repository; null resolves and pins the current global default. Omit on update to keep the pin.");

/**
 * Dispatch (or shelve) a new agent: launch an agent in an isolated worktree of
 * `repoRoot` with `intent` as its first prompt. `backlog: true` only adds it to
 * the backlog (no worktree/session yet); dispatch it later.
 */
export const DispatchSchema = z
  .object({
    repoRoot: z.string().min(1),
    /**
     * SECONDARY repositories to attach, beyond `repoRoot`. Each is resolved through
     * `resolveTaskRepoRoot`, deduped, and refused if it names the primary.
     *
     * The cap of 8 is a sanity bound on a request body, not a product limit on how many
     * repos a task may coordinate - nothing downstream reads it as a maximum.
     */
    extraRepoRoots: z.array(z.string().min(1)).max(MAX_TASK_EXTRA_REPOS).default([]),
    intent: z.string().min(1),
    title: z.string().optional(),
    kind: z.enum(TASK_KINDS).default("ship"),
    /**
     * Which harness to file this on. OPTIONAL, and the absence is load-bearing: it used to
     * carry `.default("claude")`, which meant that by the time a route saw a parsed body an
     * omitted agent had already become an explicit Claude and nothing downstream could
     * recover the difference - so no per-kind default could ever have been consulted by any
     * caller, which is all of them. The default now lives at the single convergence point
     * that can read the kind (`resolveTaskAgent`), and `kind` keeps its own `.default`, so
     * the kind is always known when the agent is resolved.
     */
    agent: z.enum(AGENT_TYPES).optional(),
    /** An explicit runtime assertion on a scoped dispatch; omission uses the stored choice. */
    runtime: z.string().min(1).max(32).optional(),
    /**
     * Run this agent on a specific model instead of the harness default. Omitted
     * means "whatever `harnesses.defaultModel` says at dispatch time" - which is
     * not the same as pinning today's default, and is what lets a backlogged task
     * pick up a default changed after it was shelved.
     */
    model: ModelIdSchema.optional(),
    /** Reasoning-effort override; omitted follows the harness default at launch time. */
    effort: EffortLevelSchema.optional(),
    // No advisor field: the advisor is a harness setting chosen per launch model
    // (`HarnessesConfig.advisor`), not something a task pins. An `advisorModel` sent by an
    // older client is stripped like any other unknown key.
    /**
     * The Library Persona whose guidance this task's agent launches with. Omitted launches
     * with none. Whether the id names a live Persona is a question only the daemon can answer,
     * so `TaskManager.create` asks it; this schema only refuses a kind that cannot carry one.
     */
    personaId: TaskPersonaIdSchema.optional(),
    /**
     * A call sign: a short name the operator can say to address this task's session by voice
     * (the `voice` preview). Trimmed, 1 to 40 characters. Omitted, the task is given one from
     * `AUTO_CALL_SIGN_DICTIONARY` when it launches, whether or not the flag is on, if a safe name is
     * free; when every safe name is taken it launches without one (`chooseAutoCallSign`'s fallback
     * in `src/shared/voice-call-signs.ts`). Accepted whether or not the flag is on, so a task keeps
     * the name it was given; only the dashboard's field is behind the flag.
     */
    callSign: SpokenNameSchema.optional(),
    /**
     * Published Workflow to arm for Foreman Complete. Omitted selects Plan Validation for
     * plan tasks, Bug Fix Review for bugfix tasks, Documentation Review for document tasks,
     * and the machine default for other kinds.
     * An explicit workflow overrides that default; explicit null opts this task out.
     */
    workflowId: z.string().min(1).max(500).nullable().optional(),
    /**
     * Work stream membership (`ws_<ULID>`), or `null` / omitted for Default. Rejected while
     * `work-streams` is off or when naming an archived or unknown stream.
     */
    workStreamId: z
      .string()
      .regex(WORK_STREAM_ID_PATTERN, "workStreamId must be a valid work stream id (ws_ and 26 Crockford base32 characters)")
      .nullable()
      .optional(),
    planStorage: TaskPlanStorageSchema,
    /**
     * Grill me first. Omitted follows the kind's default (`SkillsConfig.grillFirstKinds`);
     * either way the answer is pinned on the task at creation. Ignored for a kind that does
     * not offer it (`GRILL_FIRST_TASK_KINDS`).
     */
    grillFirst: z.boolean().optional(),
    backlog: z.boolean().optional().default(false),
    /**
     * Whether Foreman's backlog autopilot may schedule this task. Defaults on for every
     * existing caller; the dispatch form can turn it off when it shelves a task for review.
     */
    enabled: z.boolean().optional().default(true),
    dependencies: TaskDependenciesSchema.optional().default([]),
    planInputs: TaskPlanInputsSchema.optional().default([]),
    ...TASK_TRIAGE_FIELDS,
  })
  // Only when the harness is NAMED. An effort sent with no agent is a level chosen against
  // whichever harness the kind resolves to, and that harness is not knowable in a browser-safe
  // schema - so the check moves to the one place that knows it, `TaskManager.create`, which
  // refuses the same pair with the same sentence.
  .refine((o) => o.effort === undefined || o.agent === undefined || supportsEffort(o.agent, o.effort), {
    path: ["effort"],
    message: "reasoning effort is not supported by this harness",
  })
  .superRefine((o, ctx) => {
    // A resident is created only by its profile's launch, which reserves the run first.
    if (taskKindCreator(o.kind) === "resident-launch") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["kind"],
        message: RESIDENT_TASK_REFUSAL,
      });
      return;
    }
    const personaRefusal = o.personaId === undefined ? null : taskKindPersonaRefusal(o.kind);
    if (personaRefusal) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["personaId"], message: personaRefusal });
    }
    if (taskKindAllowsBacklog(o.kind)) return;
    if (o.backlog) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["backlog"],
        message: taskKindBacklogRefusal(o.kind),
      });
    }
    if (o.dependencies.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["dependencies"],
        message: taskKindBacklogRefusal(o.kind),
      });
    }
  });
export type Dispatch = z.infer<typeof DispatchSchema>;

/**
 * The label every task a tour creates carries. A tour's own work never counts toward anything the
 * operator earns: the achievements tracker excludes tasks and sessions with this label.
 */
export const TOUR_DEMO_LABEL = "tour-demo";

/** The exact brief rendered in Dispatch and enforced by the temporary tour endpoint. */
export const SEE_WORK_TOUR_DEMO_INTENT = [
  "[Mission Control See the work tour demo]",
  "This is a temporary, read-only product-tour demonstration. Do not edit files, run a workflow, send messages, answer reviews, enable Foreman, grant Trust, change settings, commit, push, or create a pull request.",
  "Wait about three seconds. Then call the Mission Control request_input MCP tool exactly once with the question \"Which review path should this demo take?\" and these two single-select options: \"Looks good\" (Continue the tour without doing more work.) and \"Show me later\" (Acknowledge the choice and do nothing else.).",
  "After the human answers, acknowledge the selection briefly and do nothing else. Let the session become idle. Do not complete the task and do not run a retrospective; the tour owns cleanup.",
].join("\n\n");

/** The fixed opening turn for the empty-fleet Chat session shown at the third tour stop. */
export const SEE_WORK_TOUR_PREVIEW_INTENT = [
  "[Mission Control See the work tour conversation]",
  "This is a temporary Chat session used only to show the session desk during a product tour. Do not edit files, run commands, use tools, change settings, or create any external side effect.",
  "Reply briefly with a welcome and explain that Conversation holds the exchange, Work queue holds follow-up turns, Workflows holds reusable checks, Diff holds changes, and Files holds the checkout. Do nothing else after that reply.",
].join("\n\n");

export const WORKFLOWS_TOUR_PREVIEW_INTENT = [
  "[Mission Control workflows tour conversation]",
  "This is a temporary Chat session used only so the Follow the review product tour can point at a session's workflow binding chip and Bind workflow dialog. Do not edit files, run commands, use tools, change settings, or create any external side effect.",
  "Reply with one short sentence acknowledging the tour, and do nothing else after that reply.",
].join("\n\n");

/**
 * A tour's one deliberately narrow dispatch input.
 *
 * The browser chooses an existing repository. The optional expected model checks that the
 * preview is current; the daemon still owns the actual model and other launch properties.
 */
export const TourDispatchSchema = z.object({
  repoRoot: z.string().min(1),
  expectedModel: ModelIdSchema.optional(),
});
export type TourDispatch = z.infer<typeof TourDispatchSchema>;

/**
 * Resolve a typed path to a canonical git repo root, so the Foreman allowlist
 * picker can reject a typo before it enters the trusted-repos list.
 */
export const ResolveRepoSchema = z.object({
  path: z.string().min(1),
});

/**
 * The `reason` `POST /api/repos/resolve` adds to its 400 when no repository holds the path, so
 * a caller that treats such a path differently (Trust trusts it as a folder) reads a stable
 * code rather than the wording of `error`, which stays the sentence people read.
 */
export const RESOLVE_REPO_NOT_A_REPOSITORY = "not-a-repository" as const;

/**
 * Reset a session's worktree to origin's default branch. The body is optional;
 * `clear` controls whether the agent's context is also reset via `/clear`.
 */
export const ResetSchema = z.object({
  /** Also send `/clear` to the agent after the git reset lands. Default true. */
  clear: z.boolean().optional().default(true),
});
export type ResetInput = z.infer<typeof ResetSchema>;

/** Drive a live session to one of its harness's pickable permission modes. */
export const SetPermissionModeSchema = z.object({
  mode: z.enum([
    "default",
    "acceptEdits",
    "plan",
    "bypassPermissions",
    "auto",
    "askForApproval",
    "approveForMe",
    "fullAccess",
    "readOnly",
  ]),
});
export type SetPermissionModeInput = z.infer<typeof SetPermissionModeSchema>;

/** Change the reasoning effort of the currently selected model in a live session. */
export const SetSessionEffortSchema = z.object({
  effort: EffortLevelSchema,
});
export type SetSessionEffortInput = z.infer<typeof SetSessionEffortSchema>;

/** Change the model of one managed SDK conversation. */
export const SetSessionModelSchema = z.object({ model: ModelIdSchema });
export type SetSessionModelInput = z.infer<typeof SetSessionModelSchema>;

/** Turn Remote Control on or off for a live Agent SDK session: `POST /api/sessions/:id/remote-control`. */
export const SetRemoteControlSchema = z.object({ enabled: z.boolean() }).strict();
export type SetRemoteControlInput = z.infer<typeof SetRemoteControlSchema>;

/**
 * Turn the Keep Awake mode on or off: `PUT /api/keep-awake`.
 *
 * Strict and exactly one boolean on purpose. The daemon remembers this switch itself - the
 * request IS the choice, with nothing else to patch - and a body carrying anything beyond
 * `enabled` is a caller confused about that contract, refused rather than partially honoured.
 */
export const KeepAwakeRequestSchema = z
  .object({
    enabled: z.boolean(),
  })
  .strict();
export type KeepAwakeRequest = z.infer<typeof KeepAwakeRequestSchema>;

/**
 * Close a task with a human-recorded outcome (the `/stow` intent -> result loop).
 *
 * `satisfyDependents` is the operator asserting that this task's work is genuinely in
 * place, so the tasks declared to wait on it may start. It defaults to FALSE, and that
 * default is the whole safety story: a declared dependency is otherwise satisfied only
 * by a MERGED PR, because a dependent cuts a fresh worktree from the default branch and
 * therefore does not contain unmerged prerequisite work. Completion alone is weaker
 * evidence than a merge and must not silently stand in for one.
 *
 * What it buys is the exit that was missing. Work that will never produce a merged PR -
 * a scout that only had to answer a question, a session killed after its change landed
 * by another route - could satisfy nothing, and `blockersIn` states declared blockers
 * cannot be manually overridden. So the graph had no way out: observed as a 17-item
 * backlog with `ready: 0` in which every chain rooted in a cancelled task. This is that
 * way out, and it is deliberately an explicit, confirmed act rather than a side effect
 * of any status change.
 *
 * `confirmIncompleteScout` is a second, narrower confirmation. A scout still attempts to
 * publish and verify its report first. When that is not possible, the daemon refuses the
 * first completion with the exact archive problems; only a repeated request carrying this
 * flag may close the task without a complete archive. Keeping the default false prevents
 * non-interactive completion and older clients from silently dropping the scout deliverable.
 */
export const CompleteTaskSchema = z.object({
  outcome: z.string().min(1),
  outcomeUrl: z.string().url().optional(),
  satisfyDependents: z.boolean().optional().default(false),
  requireStopped: z.boolean().optional().default(false),
  confirmIncompleteScout: z.boolean().optional().default(false),
});
export type CompleteTask = z.infer<typeof CompleteTaskSchema>;

export const RescheduleTaskSchema = z.object({}).strict();

/**
 * Send a dispatched task back to the backlog (`POST /api/tasks/:id/requeue`). Empty and
 * strict like `RescheduleTaskSchema`: the task id is the whole request, and a stray field is
 * a caller expecting an option this route does not have.
 */
export const RequeueTaskSchema = z.object({}).strict();

/**
 * Dismiss open launch failures (`POST /api/launch-failures/dismiss`). A list, because a failed
 * tile stands for every attempt of the same work that failed the same way, and one Dismiss on
 * it answers all of them. Bounded as a request body, not as a product limit.
 */
export const DismissLaunchFailuresSchema = z
  .object({ taskIds: z.array(z.string().min(1)).min(1).max(100) })
  .strict();

/**
 * The bounds on one dismissal request, shared by its schema, the route's byte ceiling and the
 * dashboard, which splits a row into requests of this size.
 *
 * `keysPerRequest` bounds a REQUEST, never a row. A row of questions is one key per pending
 * question with no upper bound, so a row past this is dismissed in several all-or-nothing
 * requests (`dismissalBatches`) rather than refused - the earlier cap of 100 was low enough for
 * a busy session to reach, and left its row undismissable. The bound itself has to stay
 * (GHSA-mrhx-c7xc-m3w5): it is this `.max()` on `DismissAttentionItemsSchema` that Zod checks
 * before it parses a single element, and the route also refuses an oversized body by bytes
 * before the schema sees it.
 */
export const ATTENTION_DISMISSAL_LIMITS = {
  keysPerRequest: 5_000,
  itemIdLength: 512,
  occurrenceLength: 64,
  workflowStopLength: 2048,
} as const;

/**
 * One attention-inbox row the operator dismissed without resolving it.
 *
 * `itemId` names the row (`blocked:<session>`, `pipeline-commission:<id>`, `review:<id>`).
 * `occurrence` names WHAT the row said when it was dismissed, as the fold in
 * `src/web/lib/attention.ts` fingerprints it. The row stays hidden while it still says the
 * same thing, and comes back when it says something new - a different halt reason, a
 * different lifecycle problem - because that is a new obligation, not the dismissed one.
 * A dismissal never expires and is never pruned, so nothing else brings the row back.
 */
export const AttentionDismissalKeySchema = z
  .object({
    itemId: z.string().min(1).max(ATTENTION_DISMISSAL_LIMITS.itemIdLength),
    occurrence: z.string().max(ATTENTION_DISMISSAL_LIMITS.workflowStopLength),
  })
  .strict()
  .refine(key => isWorkflowItemId(key.itemId) || key.occurrence.length <= ATTENTION_DISMISSAL_LIMITS.occurrenceLength);
export type AttentionDismissalKey = z.infer<typeof AttentionDismissalKeySchema>;

/**
 * A stored dismissal, as `GET /api/attention/dismissals` returns it. `revision` is the daemon's
 * own number for this write of the row, larger than every revision it has assigned before.
 */
export interface AttentionDismissal extends AttentionDismissalKey {
  dismissedAt: number;
  revision: number;
}

/**
 * One row to dismiss, with the newest `revision` of that row the dismissing window has seen -
 * 0 when it has seen none.
 *
 * `basis` is what orders dismissals made in DIFFERENT windows. A window that dismissed a row
 * and whose request was delayed can arrive after another window dismissed what the row says
 * NOW; without a basis the daemon kept whichever arrived last, so the older dismissal replaced
 * the newer and the unresolved newer problem came back in every window. The daemon refuses a
 * write whose basis is older than the stored revision: it was made without seeing that
 * dismissal, so it cannot be the operator's latest word on the row. No browser clock is
 * involved; every revision is the daemon's.
 */
export const CLEANUP_CASE_CLEARED = "reopened";
export const AttentionDismissalWriteSchema = AttentionDismissalKeySchema.safeExtend({
  basis: z.number().int().nonnegative(),
  /** The rendered occurrence when explicitly reopening a cleanup case. */
  reopen: z.string().length(64).optional(),
}).strict();
export type AttentionDismissalWrite = z.infer<typeof AttentionDismissalWriteSchema>;

/**
 * Dismiss attention-inbox rows (`POST /api/attention/dismissals`). A list because one row can
 * stand for several keys - a session's row of questions is one key per question. All or
 * nothing: if any key is stale (see `basis`) none is stored, and the 409 names the stale keys.
 * Bounded by `ATTENTION_DISMISSAL_LIMITS`, which says why the bound is what it is.
 *
 * The bound is load-bearing, not decoration (GHSA-mrhx-c7xc-m3w5). From Zod 4.6.6 a `z.array`
 * checks its `.max()` before it parses a single element, so an oversized request is refused
 * as ONE `too_big` issue however many elements it carries. Without the `.max()` every element
 * would be parsed, and an issue recorded for each bad one, before anything stopped it.
 */
export const DismissAttentionItemsSchema = z
  .object({
    items: z.array(AttentionDismissalWriteSchema).min(1).max(ATTENTION_DISMISSAL_LIMITS.keysPerRequest),
  })
  .strict();

/**
 * Append-only rules for Remind me later. Stuck follows the stall kind. A workflow reminder
 * follows one stop, including when a new stop has the same kind as its predecessor. A timed
 * worktree cleanup dismissal follows the card or one checkout, whatever changes on it, and has
 * its own route (`SnoozeCleanupRequest`).
 */
export const ATTENTION_SNOOZE_RULES = [
  "escalated",
  "silent-working",
  "unfinished-work",
  "workflow-parked",
  "workflow-unstarted",
  "workflow-run",
  "worktree-cleanup",
  "system-alert",
] as const satisfies readonly (StallKind | "workflow-run" | "worktree-cleanup" | "system-alert")[];
/** The rule a reminder hides. */
export type AttentionSnoozeRule = (typeof ATTENTION_SNOOZE_RULES)[number];
// Every rule a stall can fire under can be snoozed: a kind missing here fails to compile.
const _everyStallKindSnoozable: Exclude<StallKind, AttentionSnoozeRule> extends never ? true : never = true;
void _everyStallKindSnoozable;

/**
 * A reminder returned by GET /api/attention/snoozes. The item id is `stuck:<sessionId>`,
 * `workflow-run:<runId>:<stopKey>`, `worktree-cleanup` or `cleanup-case:<caseId>`. The daemon's sweep deletes it once `until` has passed.
 */
export interface AttentionSnooze {
  itemId: string;
  rule: AttentionSnoozeRule;
  until: number;
  snoozedAt: number;
}

const isStuckSnoozeId = (itemId: string): boolean =>
  /^stuck:./.test(itemId) && itemId.length <= ATTENTION_DISMISSAL_LIMITS.itemIdLength;

/**
 * Single per-rule definition for attention snoozes: item-id matcher for `/api/attention/snoozes`
 * (`null` when a rule uses a dedicated route, such as `worktree-cleanup`) and whether the rule
 * represents a Stuck session reminder.
 */
export const ATTENTION_SNOOZE_RULE_SPECS: Record<
  AttentionSnoozeRule,
  {
    readonly matchesItemId: ((itemId: string) => boolean) | null;
    readonly isStuck: boolean;
  }
> = {
  escalated: { matchesItemId: isStuckSnoozeId, isStuck: true },
  "silent-working": { matchesItemId: isStuckSnoozeId, isStuck: true },
  "unfinished-work": { matchesItemId: isStuckSnoozeId, isStuck: true },
  "workflow-parked": { matchesItemId: isStuckSnoozeId, isStuck: true },
  "workflow-unstarted": { matchesItemId: isStuckSnoozeId, isStuck: true },
  "workflow-run": { matchesItemId: isWorkflowSnoozeId, isStuck: false },
  "worktree-cleanup": { matchesItemId: null, isStuck: false },
  "system-alert": { matchesItemId: isSystemAlertSnoozeId, isStuck: false },
};

/**
 * Remind me later on an Inbox row (`POST /api/attention/snoozes`). The daemon computes `until` from
 * its own clock and the chosen preset, so no browser clock is ever stored. A newer snooze of the
 * same row replaces the older one.
 */
export const SnoozeAttentionItemSchema = z
  .object({
    itemId: z.string().max(ATTENTION_DISMISSAL_LIMITS.itemIdLength + ATTENTION_DISMISSAL_LIMITS.workflowStopLength),
    rule: z.enum(ATTENTION_SNOOZE_RULES),
    delay: z.enum(REVIEW_SNOOZE_DELAY_IDS),
  })
  .strict()
  .refine((row) => ATTENTION_SNOOZE_RULE_SPECS[row.rule].matchesItemId?.(row.itemId) ?? false);
export type SnoozeAttentionItem = z.infer<typeof SnoozeAttentionItemSchema>;

/**
 * Start a report session for one launch failure (`POST /api/launch-failures/report`).
 *
 * The daemon builds the session's brief from `taskId` alone, so the browser never carries the
 * failure's facts. `repoRoot` is only where the report session runs: every session kind but a
 * resident needs a checkout, and a failed resident has none of its own to offer.
 */
export const ReportLaunchFailureSchema = z
  .object({ taskId: z.string().min(1), repoRoot: z.string().min(1) })
  .strict();

/**
 * Try a failed launch again (`POST /api/launch-failures/retry`): a backlog kind is re-filed and
 * dispatched as the same task, a chat is filed again as a new one. A resident is launched again
 * from its profile instead, through the one resident launch call.
 */
export const RetryLaunchFailureSchema = z.object({ taskId: z.string().min(1) }).strict();

/**
 * Move one backlog task in the operator's order - the ONE route that writes
 * `Task.backlogRank`, and the only way the order ever changes by hand.
 *
 * AN ANCHOR, NEVER AN INDEX. An index is a claim about a list the caller last saw, and the
 * daemon's list has moved on since - a task dispatched, a sweep filed three more. Naming
 * the neighbour says what the operator actually meant ("above this card"), and the daemon
 * re-reads that neighbour inside the transaction, so two dashboards reordering at once
 * produce two orderings that are each a real ordering of the real backlog.
 *
 * A discriminated union rather than one object with an optional anchor, so "before with no
 * anchor" is rejected by the schema instead of by a hand-written check in the route.
 *
 * Deliberately NOT part of `DispatchSchema` or `UpdateTaskSchema`: a rank is never
 * something a creating or editing caller names, because "where in the queue" is a
 * statement about the queue and not about the task. Keeping it off `UpdateTaskSchema` also
 * keeps `isAnnotationOnlyUpdate` - which counts patch keys - from ever having to learn
 * about it.
 */
export const ReorderTaskSchema = z.discriminatedUnion("position", [
  z.object({ position: z.literal("top") }),
  z.object({ position: z.literal("bottom") }),
  z.object({ position: z.literal("before"), anchorTaskId: z.string().min(1) }),
  z.object({ position: z.literal("after"), anchorTaskId: z.string().min(1) }),
]);
export type ReorderTask = z.infer<typeof ReorderTaskSchema>;

/**
 * Edit a task - what the dispatch modal sends when it is reopened on a backlog card,
 * and what the backlog column's priority picker sends.
 *
 * Every field is optional and the server merges over the stored row, so a caller can
 * correct just the intent without restating the repo. `title` is the one field where
 * empty is meaningful rather than absent: clearing it asks for a title to be derived
 * again from the intent as it now reads, the same bargain the create form offers.
 *
 * The fields are NOT equivalent, and `TaskManager.update` treats them differently.
 * `repoRoot`, `intent`, `title`, `kind`, `agent`, `model`, `effort`, `personaId`, `workflowId`,
 * `grillFirst`, `dependencies` and `enabled` are PROVISIONING fields -
 * repo, intent and title are cut into a branch name and terminal home at dispatch and
 * cannot be rewritten afterwards, while model and effort are baked into the launched
 * command line and the Persona into its standing instructions, while dependencies and enabled decide whether a launch is allowed - so a
 * patch touching any of them is refused once the task has left the backlog.
 * `priority`, `labels` and `callSign` are pure annotation that nothing is provisioned from, so
 * they can be changed at any point in a task's life, including while its agent is running.
 *
 * `priority` is `.optional()` WITHOUT the create schema's `.default(null)`: here an
 * absent key has to keep meaning "leave it alone", and a default would turn every patch
 * that didn't mention priority into one that silently cleared it.
 *
 * `model`, `effort` and `personaId` are nullable for the same reason: an absent field leaves the stored override
 * alone, while an explicit `null` takes it back off - which is the only way to say
 * "follow the harness default again" about a row that already names an override.
 *
 * `advisorModel` accepts ONLY `null`. A task can no longer pin an advisor - that moved to
 * `HarnessesConfig.advisor` - but a task filed before the move may still carry one, and the
 * dispatch form's "Use Settings" action is how an operator takes it back off.
 *
 * `enabled` is the backlog's enable/disable toggle, and it is deliberately NOT
 * annotation: it only means anything while the task is in the backlog, so it falls
 * under the same status guard as the provisioning fields. Exempting it would let a
 * patch "disable" a task whose agent is already running, and answer 200 to a caller
 * who would reasonably read that as having paused something.
 */
const UpdateTaskFieldsSchema = z
  .object({
    repoRoot: z.string().min(1).optional(),
    /**
     * Replace the attached secondary repos wholesale. Same resolution and refusals as
     * `DispatchSchema`; see the cap note there.
     *
     * No `isAnnotationOnlyUpdate` change is needed for it: that predicate counts KEYS, so
     * naming this one makes the patch a provisioning change by construction and it stays
     * refused once the task has left the backlog. That is the behaviour we want, for free.
     */
    extraRepoRoots: z.array(z.string().min(1)).max(MAX_TASK_EXTRA_REPOS).optional(),
    intent: z.string().min(1).optional(),
    title: z.string().optional(),
    kind: z
      .enum(TASK_KINDS)
      .refine(taskKindAllowsBacklog, { error: (issue) => taskKindBacklogRefusal(issue.input as TaskKind) })
      .optional(),
    agent: z.enum(AGENT_TYPES).optional(),
    enabled: z.boolean().optional(),
    priority: z.enum(TASK_PRIORITIES).nullable().optional(),
    /**
     * Absent stays absent: `.optional()` sits OUTSIDE the transform, so an omitted list is
     * never normalized into `[]`. On the create schema an omitted list defaulting to `[]` is
     * right - a new task has no labels. On a PATCH it is not: `[]` means "clear them" and
     * undefined means "leave them", and collapsing the two would make every priority-only
     * patch wipe the labels.
     */
    labels: z.array(z.string()).max(MAX_LABELS).transform(normalizeLabels).optional(),
    model: ModelIdSchema.nullable().optional(),
    effort: EffortLevelSchema.nullable().optional(),
    advisorModel: z.null().optional(),
    /** A Persona to launch with, or `null` to take the task's Persona back off. */
    personaId: TaskPersonaIdSchema.nullable().optional(),
    /**
     * A call sign, or `null` to take it off. Annotation like `priority`: a spoken name changes
     * nothing the launch provisioned, so it may change while the agent runs.
     */
    callSign: SpokenNameSchema.nullable().optional().describe(
      "Call sign: a short spoken name (1 to 40 characters) this task's session is listed under in Settings > Voice, for the operator to address it by once voice routing is available. Not the title. Null takes it off. A task launched with none is given a distinctive one if a safe name is free, and launches without one when every safe name is taken. A resident's task takes none",
    ),
    workflowId: z.string().min(1).max(500).nullable().optional(),
    /**
     * Work stream membership (`ws_<ULID>`), or `null` to move to Default. Annotation field,
     * editable in any status (D8); excluded from MCP schemas until Phase 3.
     */
    workStreamId: z
      .string()
      .regex(WORK_STREAM_ID_PATTERN, "workStreamId must be a valid work stream id (ws_ and 26 Crockford base32 characters)")
      .nullable()
      .optional(),
    planStorage: TaskPlanStorageSchema,
    /** Grill me first. Provisioning intent, like `workflowId`. */
    grillFirst: z.boolean().optional(),
    dependencies: TaskDependenciesSchema.optional(),
    planInputs: TaskPlanInputsSchema.optional(),
    planInputChange: TaskPlanInputChangeSchema.optional(),
    previewOnly: z.boolean().optional(),
  });

export const UpdateTaskSchema = UpdateTaskFieldsSchema
  .extend({
    /**
     * Any kind a Recurring Mission may file, so the dashboard can edit a mission-filed row
     * into a chat. Whether THIS row may hold the kind is the task's question, not the
     * schema's: `TaskManager.update` asks `taskAllowsBacklog`, which admits a chat only on a
     * row a mission filed. The MCP schemas keep the backlog kinds: an agent cannot file or
     * edit a chat.
     */
    kind: z
      .enum(TASK_KINDS)
      .refine(taskKindAllowsSchedule, { error: (issue) => taskKindBacklogRefusal(issue.input as TaskKind) })
      .optional(),
  })
  .refine((o) => Object.keys(o).length > 0, { message: "empty task update" })
  .refine(
    (o) => o.agent === undefined || o.effort == null || supportsEffort(o.agent, o.effort),
    { path: ["effort"], message: "reasoning effort is not supported by this harness" },
  );
export type UpdateTask = z.infer<typeof UpdateTaskSchema>;

/**
 * MCP and dashboard task configuration use the same field validators. No `advisorModel`: a
 * new task cannot pin one, and this schema is strict, so a caller still sending it is told.
 */
export const McpTaskConfigurationSchema = UpdateTaskFieldsSchema.omit({
  repoRoot: true,
  extraRepoRoots: true,
  title: true,
  intent: true,
  planInputs: true,
  planInputChange: true,
  previewOnly: true,
  advisorModel: true,
  // Dispatch-form only for now: an agent has no tool that lists the Personas it could name.
  personaId: true,
  // Grill me first is the human's choice at dispatch; a task an agent files takes the
  // Settings default, so MCP neither advertises nor sets it.
  grillFirst: true,
  // Phase 1 keeps stream selection operator-only; Phase 3 adds explicit MCP `workStream`.
  workStreamId: true,
}).strict();

/** A separate route prevents older daemons from silently dropping task overrides. */
export const McpCreateTaskV3Schema = McpCreateTaskBaseSchema.extend({
  ...McpTaskConfigurationSchema.shape,
  targetRepository: z.string().trim().min(1).optional(),
  additionalRepositories: z.array(z.string().trim().min(1)).max(MAX_TASK_EXTRA_REPOS).default([]),
  planInputs: TaskPlanInputsSchema.default([]),
  planPrerequisites: z.array(PlanIdentitySchema).max(16).default([]),
}).strict().refine(
  (o) => o.dependsOnTaskIds.length + (o.dependsOnCurrentSession ? 1 : 0)
    + (o.dependencies?.length ?? 0) + o.planPrerequisites.length <= MAX_TASK_DEPENDENCIES,
  mcpTaskDependencyRefinement,
);
export type McpCreateTaskV3 = z.infer<typeof McpCreateTaskV3Schema>;

export const McpUpdateTaskSchema = UpdateTaskFieldsSchema.omit({
  repoRoot: true,
  extraRepoRoots: true,
  personaId: true,
  // Phase 1 keeps stream moves operator-only; agents inherit automatically.
  workStreamId: true,
}).extend({
  repository: z.string().trim().min(1).optional(),
  additionalRepositories: z.array(z.string().trim().min(1)).max(MAX_TASK_EXTRA_REPOS).optional(),
}).strict();

/**
 * A further pull request the task's own session opened in its primary repository beside
 * `prUrl`, such as one layer of a stack it split its change into. `holdsCompletion` is true
 * while it is still open on an episode the task owns: the task does not complete, close its
 * session or release its dependents on a merge until every such pull request has merged,
 * closed, or been resolved by an operator's Mark done.
 */
export interface McpTaskStackedPr {
  prUrl: string;
  state: "open" | "merged" | "closed" | "resolved";
  holdsCompletion: boolean;
  /**
   * Opened from a branch not built on the task's own branch and still holding: whether it
   * belongs to the task is the operator's decision. It holds until it merges or closes, or
   * until Mark done resolves it.
   */
  awaitingDecision: boolean;
}

export interface McpTaskStackOwnershipConflict {
  prUrl: string;
  otherTaskIds: string[];
}

/** Durable task facts plus pull request references, without session-private state. */
export type McpTaskSnapshot = Task & {
  prUrl: string | null;
  repoPrs: TaskRepoPrSummary[];
  /** Present only when the task's session opened more than one pull request in a repository. */
  stackedPrs?: McpTaskStackedPr[];
  /**
   * Present only when the base of such a stack is also another task's own pull request. The
   * task's merges do not complete it, and its dependents wait, until an operator decides with
   * Mark done.
   */
  stackOwnershipConflicts?: McpTaskStackOwnershipConflict[];
  /**
   * Present only while such a stack holds the task and includes a pull request opened from a
   * branch not built on the task's own: whether it belongs to the task is the operator's call,
   * whichever pull request the poller adopted as the primary. Mark done resolves it.
   */
  stackDecisionPrs?: string[];
  /** The after-work prompt of the launch `shaping` describes, when one was written. */
  shapingAfterWork?: TaskSkillPrompt;
};

/** Read-only task queries share validation between the MCP child and daemon. */
export const McpListTasksSchema = z.object({
  status: z.enum(TASK_STATUSES).optional().describe("Saved task status; done is successful completion"),
  kind: z.enum(TASK_KINDS).optional(),
  repository: z.string().trim().min(1).optional().describe("Absolute checkout path or unique repository directory name; matches primary or attached repositories. Omit for all tasks"),
  labels: z.array(z.string().trim().min(1)).max(MAX_LABELS).optional().describe("Require every supplied label (exact, case-sensitive matches)"),
  priority: z.enum(TASK_PRIORITIES).nullable().optional().describe("Null matches tasks without a priority"),
  enabled: z.boolean().optional(),
  dependsOnTaskId: z.string().trim().min(1).optional().describe("Match a direct task dependency, including one already satisfied"),
  workUnitId: z.string().trim().regex(WORK_UNIT_ID_PATTERN, "workUnitId must be a work unit id (wu_ and 26 Crockford base32 characters)").optional().describe("Match the tasks of one work unit exactly"),
  workStreamId: z.union([
    z.literal("default"),
    z.string().trim().regex(WORK_STREAM_ID_PATTERN, "workStreamId must be null, \"default\", or a work stream id (ws_ and 26 Crockford base32 characters)"),
  ]).nullable().optional().describe("Filter by work stream: null or \"default\" matches tasks in Default; a work stream id (ws_...) matches that stream; omit for all streams"),
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(4096).optional().describe("nextCursor from the previous page; keep filters unchanged"),
  includeIntent: z.boolean().default(false).describe("Include full intent text; omitted by default to keep lists compact"),
}).strict();
export type McpListTasks = z.infer<typeof McpListTasksSchema>;

/** Read-only paged open work stream discovery for MCP callers (Default + open streams). */
export const McpListWorkStreamsSchema = z.object({
  cursor: z.string().trim().min(1).max(WORK_STREAM_CURSOR_MAX_LENGTH).optional().describe("nextCursor from the previous page; omit for the first page (which includes Default)"),
}).strict();
export type McpListWorkStreams = z.infer<typeof McpListWorkStreamsSchema>;

export const McpGetTaskSchema = z.object({
  taskId: z.string().trim().min(1).describe("Id of a task in any status"),
}).strict();

/** MCP cancels one task through the existing lifecycle and cleanup owner. */
export const McpCancelTaskSchema = z.object({
  taskId: z.string().trim().min(1).describe("Id of the task to cancel, even when it has no session"),
}).strict();

/** MCP deletes one task through the existing lifecycle and cleanup owner. */
export const McpDeleteTaskSchema = z.object({
  taskId: z.string().trim().min(1).describe("Id of the task to delete"),
}).strict();

/**
 * How many backlog tasks one bulk request may name. Generous for a hand-made selection and
 * small enough that a runaway client cannot hold the task writer for long.
 */
export const BULK_TASK_LIMIT = 200;

const BulkTaskIdsSchema = z
  .array(z.string().min(1))
  .min(1)
  .max(BULK_TASK_LIMIT)
  .refine((ids) => new Set(ids).size === ids.length, { message: "duplicate task id" });

/**
 * Change the fixed-choice fields of several backlog tasks at once: the board's bulk edit.
 *
 * `set` carries the fields every selected task takes as-is, with `UpdateTaskSchema`'s own
 * meanings: absent leaves a task's value alone, and `null` clears an override back to the
 * default. Freeform fields (title, intent) and repositories are not here. They describe one
 * task, and writing one value over a selection of them would erase the thing that told the
 * tasks apart.
 *
 * `labels` and `dependencies` are EDITS rather than replacements, because the selected
 * tasks rarely share a list. A replacement would strip every label the operator did not
 * name. Each task's resulting list is its own list, minus `remove`, plus `add`.
 *
 * The daemon applies the change to every task or to none. See `TaskManager.bulkUpdate`.
 */
export const BulkUpdateTasksSchema = z
  .object({
    taskIds: BulkTaskIdsSchema,
    set: z
      .object({
        kind: z
          .enum(TASK_KINDS)
          .refine(taskKindAllowsBacklog, { error: (issue) => taskKindBacklogRefusal(issue.input as TaskKind) })
          .optional(),
        agent: z.enum(AGENT_TYPES).optional(),
        enabled: z.boolean().optional(),
        priority: z.enum(TASK_PRIORITIES).nullable().optional(),
        model: ModelIdSchema.nullable().optional(),
        effort: EffortLevelSchema.nullable().optional(),
        workflowId: z.string().min(1).max(500).nullable().optional(),
        workStreamId: z
          .string()
          .regex(WORK_STREAM_ID_PATTERN, "workStreamId must be a valid work stream id (ws_ and 26 Crockford base32 characters)")
          .nullable()
          .optional(),
      })
      .refine(
        (o) => o.agent === undefined || o.effort == null || supportsEffort(o.agent, o.effort),
        { path: ["effort"], message: "reasoning effort is not supported by this harness" },
      )
      .prefault({}),
    labels: z
      .object({
        add: z.array(z.string()).max(MAX_LABELS).optional().default([]).transform(normalizeLabels),
        remove: z.array(z.string()).max(50).optional().default([]),
      })
      .optional(),
    dependencies: z
      .object({
        add: z.array(TaskDependencyInputSchema).max(MAX_TASK_DEPENDENCIES).optional().default([]),
        remove: z.array(TaskDependencyInputSchema).max(MAX_TASK_DEPENDENCIES).optional().default([]),
      })
      .optional(),
  })
  .refine(
    (o) =>
      Object.keys(o.set).length > 0 ||
      (o.labels !== undefined && o.labels.add.length + o.labels.remove.length > 0) ||
      (o.dependencies !== undefined &&
        o.dependencies.add.length + o.dependencies.remove.length > 0),
    { message: "empty bulk task update" },
  );
export type BulkUpdateTasks = z.infer<typeof BulkUpdateTasksSchema>;
/** What a caller sends, before the schema's defaults and label normalization run. */
export type BulkUpdateTasksInput = z.input<typeof BulkUpdateTasksSchema>;

/** Delete several backlog tasks. See `TaskManager.bulkRemove` for why this is not atomic. */
export const BulkDeleteTasksSchema = z.object({ taskIds: BulkTaskIdsSchema });
export type BulkDeleteTasks = z.infer<typeof BulkDeleteTasksSchema>;

/**
 * A task's annotation: the fields that re-describe it and provision nothing, so an update may
 * change them in any status. A writer that awaits between reading a task and writing it back
 * carries these from the task as it reads then, or it undoes an edit that landed meanwhile.
 */
export const TASK_ANNOTATION_FIELDS = ["priority", "labels", "callSign", "workStreamId"] as const satisfies readonly (keyof UpdateTask & keyof Task)[];

// ---- Work stream API schemas ----

export const WorkStreamIdSchema = z
  .string()
  .regex(WORK_STREAM_ID_PATTERN, "workStreamId must be a valid work stream id (ws_ and 26 Crockford base32 characters)");

export const McpMoveTasksToWorkStreamSchema = z.object({
  taskIds: z.array(McpGetTaskSchema.shape.taskId).min(1).max(100)
    .refine(ids => new Set(ids).size === ids.length, { message: "duplicate task id" })
    .describe("1 to 100 distinct task ids in any status"),
  workStream: z.union([z.literal("default"), WorkStreamIdSchema])
    .describe('"default" or an open work stream id from list_work_streams'),
}).strict();

export const WorkStreamColorSchema = z.enum(WORK_STREAM_COLORS);

export const WorkStreamNameSchema = z
  .string()
  .max(WORK_STREAM_NAME_MAX * 4)
  .transform((value, ctx) => {
    const checked = validateWorkStreamName(value);
    if (!checked.ok) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: checked.error });
      return z.NEVER;
    }
    return checked.name;
  });

export const CreateWorkStreamSchema = z.object({
  name: WorkStreamNameSchema,
  color: WorkStreamColorSchema,
});
export type CreateWorkStream = z.infer<typeof CreateWorkStreamSchema>;

export const McpCreateWorkStreamSchema = CreateWorkStreamSchema.extend({
  color: WorkStreamColorSchema.default(WORK_STREAM_COLORS[0]).describe(
    "Optional work stream palette color (one of the 18 named hex swatches; defaults to Coral #e0714a)",
  ),
}).strict();

export const UpdateWorkStreamSchema = z
  .object({
    name: WorkStreamNameSchema.optional(),
    color: WorkStreamColorSchema.optional(),
  })
  .refine((o) => o.name !== undefined || o.color !== undefined, {
    message: "empty work stream update",
  });
export type UpdateWorkStream = z.infer<typeof UpdateWorkStreamSchema>;

export const CompleteWorkStreamSchema = z.object({
  revision: z.string().min(1).max(256),
  backlog: z.enum(["move-to-default", "cancel"]).optional(),
  closeSessions: z.boolean().optional().default(false),
  sessionIds: z.array(z.string().min(1).max(256)).max(200).optional(),
});
export type CompleteWorkStream = z.infer<typeof CompleteWorkStreamSchema>;

/** True when this patch only re-describes a task, so no status guard applies. */
export function isAnnotationOnlyUpdate(patch: UpdateTask): boolean {
  return Object.keys(patch).every((k) => (TASK_ANNOTATION_FIELDS as readonly string[]).includes(k));
}

/**
 * Optional launch-time default supplied by Foreman's backlog autopilot.
 *
 * This is intentionally separate from `DispatchSchema`: a task's own `model` is
 * durable operator input, while this value is only used to fill an unpinned backlog
 * task at the instant Foreman launches it. The daemon persists the selected value
 * before dispatch so the task record honestly describes the command it launched.
 */
export const DispatchBacklogTaskSchema = z.object({
  defaultModel: ModelIdSchema.nullable().optional(),
  overrideDisabled: z.boolean().optional().default(false),
  /** A person's launch, through the operator's launch hold (Pause all, priority). Foreman never sends it. */
  overridePauseHold: z.boolean().optional().default(false),
});
export type DispatchBacklogTask = z.infer<typeof DispatchBacklogTaskSchema>;

const PipelineRecoveryGuardSchema = z.object({
  commissionId: z.string().min(1).max(512),
  activeAttempt: z.number().int().min(1),
  engineerRunId: z.string().min(1).max(512),
  providerRevision: z.number().int().min(1),
});

/** Exact predecessor identity required by every Pipeline recovery mutation. */
export const PipelineRetrySchema = z.object({ guard: PipelineRecoveryGuardSchema });
export type PipelineRetry = z.infer<typeof PipelineRetrySchema>;

export const PipelineAdoptSuccessorSchema = z.object({
  guard: PipelineRecoveryGuardSchema,
  candidateEngineerRunId: z.string().min(1).max(512),
  candidateRevision: z.number().int().min(1),
  candidateFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
});
export type PipelineAdoptSuccessor = z.infer<typeof PipelineAdoptSuccessorSchema>;

export const PipelineSettlementSchema = z.object({ guard: PipelineRecoveryGuardSchema });
export type PipelineSettlement = z.infer<typeof PipelineSettlementSchema>;

/** Hand a backlog task to an agent that is already running (the board's drag-to-dispatch). */
export const AssignTaskSchema = z.object({
  sessionId: z.string().min(1),
  overrideDisabled: z.boolean().optional().default(false),
  /** A person's handover, through the operator's launch hold. Foreman never sends it. */
  overridePauseHold: z.boolean().optional().default(false),
  /**
   * The caller has accepted what the handover reset discards beyond git state - the
   * agent's work queue, its context, the branch it stands on.
   *
   * Defaults to FALSE, which is the whole safety property: an assign that would take
   * any of that is refused until someone says yes, and the refusal carries the
   * breakdown (`AssignResetConfirm`) so the caller can show what it is agreeing to. A
   * caller that simply forgets the flag gets the safe answer.
   */
  confirmReset: z.boolean().optional().default(false),
});
export type AssignTask = z.infer<typeof AssignTaskSchema>;

/**
 * File a backlog task as an item in an external tracker - `POST /api/tasks/:id/push`.
 *
 * One field, and it is required rather than inferred, which is the decision worth stating.
 * The daemon could pick "the configured source whose repo matches", and that would silently
 * choose for the operator the moment a second source watched the same repo - having
 * PUBLISHED to somebody else's tracker, where the wrong choice cannot be taken back by
 * deleting anything here. So the caller names the source it means.
 *
 * Nothing about the ISSUE is accepted: its title, body and labels are derived from the task
 * and from the source's own sweep filter (see `ghIssueCreateArgs`). A body that could
 * override them would be a second, unversioned way to author an external item.
 *
 * The response is the updated `Task` on 200, exactly like its dispatch/complete siblings,
 * so a caller reads the new `source` off the reply rather than racing the `task_upsert`
 * event. The failure codes are part of the contract and are documented on the route: 502
 * means the tracker refused and a retry is safe, 504 means the outcome is unknown and a
 * retry may file a duplicate.
 */
export const PushTaskSchema = z.object({
  /** Which configured task source to file through. See `TaskSourceInstance.id`. */
  sourceId: z.string().min(1),
});
export type PushTask = z.infer<typeof PushTaskSchema>;

/**
 * Operator-authorized one-time deletion of a backlog task together with closing/resolving its
 * linked upstream task-source item. Bounded fields only; never accepts raw argv or credentials.
 */
export const DeleteTaskWithSourceCloseSchema = z.object({
  /** Client-generated idempotency key for this deletion attempt; reused on retries and replays. */
  operationKey: z.string().trim().min(1).max(128),
  /** Optional free-text closing reason posted upstream as a comment when non-empty. */
  reason: z.string().max(2000).optional(),
  /** Provider-native GitHub close state reason; defaults to `not-planned` for backlog deletes. */
  githubCloseReason: z.enum(["not-planned", "completed"]).optional(),
  /** Exact Jira transition id chosen from the issue's live transitions list, when available. */
  jiraTransitionId: z.string().trim().min(1).max(120).optional(),
  /** Jira target status name (transition target or manual status when transitions are unlisted). */
  jiraTargetStatus: z.string().trim().min(1).max(120).optional(),
  /** True when confirming an item already reported closed/done upstream. */
  confirmAlreadyClosed: z.boolean().optional(),
  /**
   * Explicit recovery override after an unknown outcome:
   * - `default`: run any step not yet confirmed done (refuses to re-run `unknown` steps)
   * - `retry-unknown`: operator verified upstream that an unknown step did not land; retry it
   * - `skip-comment`: operator verified the comment already landed upstream; record it delivered and skip re-commenting
   * - `skip-close`: operator verified the item is already closed upstream; skip re-closing
   */
  recoveryAction: z.enum(["default", "retry-unknown", "skip-comment", "skip-close"]).default("default"),
  /**
   * Checkpoint revision from the recovery state the operator reviewed. Required for explicit
   * unknown-outcome actions (`retry-unknown`, `skip-comment`, `skip-close`) so a stale tab
   * cannot settle or retry a newer attempt with a different reason or target.
   */
  recoveryRevision: z.string().trim().min(1).max(256).optional(),
});
export type DeleteTaskWithSourceClose = z.infer<typeof DeleteTaskWithSourceCloseSchema>;

/**
 * Store Foreman's reading of the backlog (see `BacklogPlan`).
 *
 * Written by the worker, which is the only thing that can produce it, and read by the
 * board. `generatedAt` is NOT accepted from the caller - the daemon stamps it, so the
 * "planned N minutes ago" the board shows cannot be back-dated by a worker with a
 * skewed clock, or by a replay of an old body.
 *
 * The shape is permissive about the graph on purpose: cycles, self-references and
 * dangling ids are refused by `sanitizePlan` BEFORE the worker posts, because those
 * are judgments about the current task list that a wire schema cannot make. What this
 * schema guarantees is only that the stored value has the shape every reader assumes.
 *
 * The entry cap is a bound on the stored row, and it sits ABOVE `PLANNABLE_LIMIT`
 * (src/shared/backlog.ts), which is what the worker actually plans up to. The order
 * matters: a plan the schema refuses is a write that fails every time, so a limit above
 * this cap would turn a long backlog into a permanently failing write.
 */
export const BacklogPlanSchema = z.object({
  entries: z
    .array(
      z.object({
        taskId: z.string().min(1),
        // A task can only depend on the other entries of the same plan.
        dependsOn: z.array(z.string().min(1)).max(500).default([]),
        reason: z.string().nullable().optional().default(null),
      }),
    )
    .max(500),
  note: z.string().nullable().optional().default(null),
});
export type BacklogPlanInput = z.infer<typeof BacklogPlanSchema>;

// ---- Foreman (auto-responder) ----

/**
 * Upsert a session's Foreman note. Every field is optional so a caller can patch
 * just the purpose (the common case) or the full brief/disposition; the server
 * merges over the existing row. At least one field must be present.
 */
export const SetNoteSchema = z
  .object({
    purpose: z.string().nullable().optional(),
    brief: z.string().nullable().optional(),
    recommendation: z.string().nullable().optional(),
    disposition: z.enum(["answered", "pending", "escalated", "skipped"]).optional(),
    lastAction: z.string().nullable().optional(),
    handledMarker: z.string().nullable().optional(),
  })
  .refine((o) => Object.keys(o).length > 0, { message: "empty note update" });
export type SetNote = z.infer<typeof SetNoteSchema>;

/**
 * Record one Foreman decision, with the context that produced it.
 *
 * The append-only counterpart to `SetNoteSchema`, and unlike it NOT a patch: an
 * episode is written once, whole, by the worker at the moment it acted, from state
 * it is about to drop. A merge-patch shape would invite a caller to fill it in over
 * several calls, and the fields that matter most (`pane`, `question`) have no second
 * chance to arrive - the pane is read once and discarded.
 *
 * `marker` is required and is the identity: paired with the session's note key it is
 * unique, so re-posting the same marker updates that episode rather than adding one.
 */
export const RecordEpisodeSchema = z.object({
  marker: z.string().min(1),
  situation: z.string().min(1),
  surface: z.enum(["input-review", "terminal", "pipeline"]),
  question: z.string(),
  pane: z.string().nullable().optional(),
  menu: z
    .object({
      // A terminal menu the Foreman read off a pane; no real one comes near this.
      options: z.array(z.object({ number: z.number(), label: z.string() })).max(100),
      highlighted: z.number(),
    })
    .nullable()
    .optional(),
  reviewId: z.string().nullable().optional(),
  purpose: z.string().nullable().optional(),
  brief: z.string().nullable().optional(),
  recommendation: z.string().nullable().optional(),
  classification: z.string().nullable().optional(),
  confidence: z.number().nullable().optional(),
  tier: z.number().nullable().optional(),
  // The shadow measurement, written only under the `shadow` posture. Optional as well as
  // nullable: the worker omits them entirely on the other two postures, and an omitted
  // field and an explicit null mean the same thing here - nothing was measured.
  cheapAction: z.enum(CHEAP_ACTIONS).nullable().optional(),
  divergence: z.enum(DIVERGENCE_KINDS).nullable().optional(),
  // Why the ladder landed where it did. Free text, NOT an enum, and the difference is
  // load-bearing on the wire specifically: one arm of the vocabulary interpolates an error
  // (`tier1-failed: <err>`), and a worker newer than the daemon it posts to must not have
  // its diagnosis rejected by an enum this build has not learned yet. Clamped by
  // `MAX_EPISODE_TEXT` at the store, like every other free field here.
  triageReason: z.string().nullable().optional(),
  skipReason: z.enum(SKIP_REASONS).nullable().optional(),
  disposition: z.enum(["answered", "pending", "escalated", "skipped"]),
  lastAction: z.string().nullable().optional(),
  sentText: z.string().nullable().optional(),
  sentOption: z.object({ number: z.number(), label: z.string() }).nullable().optional(),
  sentBy: z.enum(["foreman", "you"]).nullable().optional(),
});
export type RecordEpisode = z.infer<typeof RecordEpisodeSchema>;

/** A pipeline-owned episode, addressed without inventing a live agent session. */
export const PipelineForemanEpisodeSchema = z.object({
  provider: z.enum(PIPELINE_PROVIDER_IDS),
  repoRoot: z.string().min(1),
  slug: z.string().min(1),
  episode: RecordEpisodeSchema,
});
export type PipelineForemanEpisode = z.infer<typeof PipelineForemanEpisodeSchema>;

/**
 * Stamp the human's answer onto an episode Foreman left open.
 *
 * Deliberately narrow: the dashboard knows which episode it is answering and what it
 * just did, and nothing else. It never saw the pane or the question, so it is given
 * no way to write them - which is what keeps the captured context immutable once the
 * worker has recorded it.
 */
export const ResolveEpisodeSchema = z.object({
  marker: z.string().min(1),
  disposition: z.enum(["answered", "pending", "escalated", "skipped"]),
  sentText: z.string().nullable().optional(),
});
export type ResolveEpisode = z.infer<typeof ResolveEpisodeSchema>;

/**
 * Patch a session's Goal. Separate from SetNoteSchema because the two records have
 * different writers and different lifecycles (see `SessionGoal`); merged the same way, so
 * capturing a prompt never clears the sentence derived from an earlier one.
 *
 * `updatedAt` is NOT accepted from a caller: the server stamps it when the sentence
 * actually changes, so it cannot drift from the value it describes or be back-dated.
 */
export const SetGoalSchema = z
  .object({
    text: z.string().nullable().optional(),
    source: z.enum(["heuristic", "model"]).nullable().optional(),
    objective: z.string().nullable().optional(),
    prompt: z.string().nullable().optional(),
    focus: z.string().nullable().optional(),
    relationship: z.enum(["initial", "steer", "amend", "replace", "unclear"]).nullable().optional(),
    rationale: z.string().nullable().optional(),
    objectiveVersion: z.number().int().nonnegative().optional(),
    promptRevision: z.number().int().nonnegative().optional(),
    resolvedPromptRevision: z.number().int().nonnegative().optional(),
    pendingPrompts: z
      .array(
        z.object({
          revision: z.number().int().positive(),
          prompt: z.string().nullable(),
        }),
      )
      .optional(),
  })
  .refine((o) => Object.keys(o).length > 0, { message: "empty goal update" });
export type SetGoal = z.infer<typeof SetGoalSchema>;

/**
 * The most repositories an allowlist may name, matching `WorkflowPolicySchema.repoAllowlist`.
 * A bound on every request-carried list lets Zod refuse an oversized one before it parses a
 * single element (GHSA-mrhx-c7xc-m3w5).
 */
export const REPO_ALLOWLIST_MAX = 500;

/**
 * The bounds of `ForemanConfig.maxSessions`, the one place the schema and the Foreman
 * popover's input both read them. The ceiling counts every live agent session on the
 * machine, so `max` is a statement about machine load, not a protocol limit.
 *
 * Only ever RAISE `max`. A stored value above the schema bound makes `getForemanConfig()`
 * throw (the parse has no clamp), so lowering it needs a migration that clamps stored
 * values first.
 *
 * The worktree pool does not gate autopilot before this ceiling does. Its `maxSlots`
 * (default 16, at most 128) is per repository, and `provisionWorktree` in `dispatcher.ts`
 * answers an unacquired native lease ("native pool capacity N is exhausted") by cutting a
 * throwaway git worktree instead, so a full pool slows a launch but never refuses it.
 */
export const FOREMAN_MAX_SESSIONS_LIMITS = { min: 1, max: 64 } as const;

/**
 * Foreman's operating config. `dry-run` drafts answers without sending; `live`
 * sends on the human's behalf (only for repos on the allowlist); `semi-auto`
 * drafts a one-click-confirmable action. Ships disabled + dry-run.
 *
 * Only knobs a human should reason about live here (they're surfaced in
 * ForemanBar); operational timings are module constants with an env override,
 * following the FOREMAN_REVIEW_TIMEOUT_MS precedent.
 */
export const ForemanConfigSchema = z.object({
  /**
   * Foreman's GROUP-LEVEL provider: the one every role that has not chosen its own runs on.
   *
   * Not "every Foreman model call" any more. Each of the four roles carries a `*Runner` key
   * beside its `*Model` key, and `resolveForemanRunner` ranks role, then this, then the
   * app-wide ladder. Empty means Foreman itself never chose, which hands the question to
   * that app-wide answer rather than to a literal `"claude"` - which would drop the env
   * layer for the one subsystem that also runs in its own process.
   *
   * Permissive on READ - a string with `.catch("")` rather than the enum it used to be - for
   * the reason `LlmConfig.runner` spells out at length: this value is PERSISTED, so a
   * downgrade or a withdrawn provider leaves a stored id this build cannot resolve, and an
   * enum here would degrade it to empty before `resolveForemanRunner` ever saw it, making
   * the fallback read back as the operator's own pick. A string reaches the resolver intact
   * and is REPORTED. The `.catch` still guards a persisted non-string, which would otherwise
   * fail the whole parse and take Foreman down over a preference - recovering to ABSENT,
   * which is the same fact as empty here and is what every rung of the ladder treats a blank
   * value as. The PATCH below stays strict, so a bad value from the panel is a 400 rather
   * than a silent no-op.
   */
  runner: z.string().optional().catch(undefined),
  /**
   * Whether Foreman is switched on at all. On by default, and that authorises far less than
   * it sounds like.
   *
   * `repoAllowlist` still ships empty, so `mayActLive` is false everywhere even though `mode`
   * ships `live`, and Foreman drafts rather than sends until a human grants a repository in
   * Trust. The worker is a SEPARATE PROCESS (`npm run foreman`) that nothing here starts.
   * Enabled with no worker running is enabled and idle.
   *
   * It flipped because it had become a gate in front of something else: `bindingModeBlock`
   * refuses a `foreman_complete` binding outright when this is false, so the automatic repair
   * loop could not reach its completion trigger on a fresh install no matter what the operator
   * configured in Workflow settings. An operator who explicitly turned Foreman off has a
   * persisted `false` and keeps it - this default is only read when nobody ever answered.
   */
  enabled: z.boolean().default(true),
  /**
   * Ships `live`, on `liveEnabled`'s reasoning in `@shared/workflow.ts`: the allowlist is the
   * consent, and it ships empty, so a fresh install still types into no session until a
   * repository is granted in Trust. A `dry-run` default in front of that grant meant the
   * grant alone never made Foreman act, and the operator had to find a second switch.
   *
   * Only read when nobody ever answered. `setForemanConfig` persists the whole parsed blob,
   * so an install that has saved any Foreman setting keeps the mode it already had.
   */
  mode: z.enum(["dry-run", "live", "semi-auto"]).default("live"),
  /**
   * Repo roots Foreman may act in when live (realpaths). Empty = act nowhere live.
   *
   * `min(1)` is the consent gate, not tidiness: `cwdAllowlisted` compares against
   * `` `${root}/` ``, so a blank entry becomes "/" and every absolute path matches it.
   * One empty string in this array silently grants consent EVERYWHERE, for Foreman and
   * - through the same shared predicate - for the Inspector.
   */
  repoAllowlist: z.array(z.string().min(1)).max(REPO_ALLOWLIST_MAX).default([]),
  /** Whether Foreman may auto-approve non-destructive access asks (still gated by risk). */
  autoApproveAccess: z.boolean().default(true),
  /**
   * The cheap-tier gate in front of the full `claude -p` reviewer (see
   * docs/plans/foreman-watcher/plan.md). `off` = every new marker gets a full review
   * (the pre-triage behaviour); `on` = a pure-code Tier 0 + Haiku Tier 1 dispose the
   * easy cases and only route the hard ones up to the full review; `shadow` = run both
   * the cheap tier and the full review, act on the full review, and log every
   * divergence so the cheap tier's accuracy is measured before it's trusted.
   *
   * Ships `on`. It ships as `shadow` no longer because `shadow` was only ever the
   * EVIDENCE-GATHERING posture, and a default is a bad place to leave one: it is the
   * most expensive of the three - two concurrent model calls per evaluation, one of
   * which by construction cannot act - and it buys that only for an operator who then
   * goes and reads the divergence column. Every install that never opened the panel
   * paid twice per decision to measure something nobody looked at. The measurement is
   * still one click away, still the honest way to answer "is the cheap tier safe here",
   * and the panel still says so under the control.
   *
   * This is only read when nobody ever answered. An operator with a persisted posture -
   * including a `shadow` written by any earlier save, since `setForemanConfig` persists
   * the whole parsed blob - keeps it, exactly as the `enabled` flip above did. Nothing
   * about the safety envelope moves with the default: an `on` answer still flows through
   * the same mode + allowlist + auto-approve gate a Tier 2 answer does, and
   * `triagePosture` still refuses to READ `on` from anything but the literal string.
   */
  triage: z.enum(["off", "shadow", "on"]).default("on"),
  /**
   * Model id for the Tier 1 triage call (a cheap router, not the full reviewer). Falls
   * back to the FOREMAN_TRIAGE_MODEL env var, then a Haiku default.
   *
   * All four model fields resolve through one shared ladder - `resolveForemanModel`
   * (`@shared/foreman-models.ts`) - so the worker's `--model` and the settings panel's
   * readout can never disagree. Empty means "fall through", not "spawn with no model".
   */
  triageModel: z.string().optional(),
  /**
   * Provider for the Tier 1 triage call alone. Empty inherits `runner`, then the app-wide
   * ladder. Read tolerance and write strictness exactly as `runner` above.
   */
  triageRunner: z.string().optional().catch(undefined),
  /**
   * Model id for the full reviewer - the call that judges a stuck session's pending
   * question. Falls back to FOREMAN_REVIEW_MODEL, then an Opus default.
   *
   * Before this existed the reviewer passed no `--model` at all and silently inherited
   * whatever the `claude` CLI was logged in as, which made the question "what does
   * Foreman run as?" unanswerable. See `FOREMAN_MODEL_SPECS`.
   */
  reviewModel: z.string().optional(),
  /**
   * Provider for the full reviewer alone. Empty inherits `runner`, then the app-wide ladder.
   *
   * Its own key rather than a shared one because the four roles have genuinely different
   * cost profiles - see `FOREMAN_MODEL_SPECS` - and the deep pair is exactly what an
   * operator wants to move onto a different account from the cheap pair.
   */
  reviewRunner: z.string().optional().catch(undefined),
  /**
   * Model id for the work-queue verifier - the call that reads a diff and decides
   * whether an item is done. Falls back to FOREMAN_VERIFY_MODEL, then an Opus default.
   *
   * Separate from `reviewModel` despite the same default: the verifier runs once per
   * queued item on a repo diff, so it is the one most worth stepping down when a queue
   * is long, and doing that must not also cheapen the reviewer.
   */
  verifyModel: z.string().optional(),
  /** Provider for the work-queue verifier alone. Empty inherits `runner`, then app-wide. */
  verifyRunner: z.string().optional().catch(undefined),
  /**
   * How many rounds the SAME gap may survive before the item escalates. Counted
   * per gap, not per attempt, so an agent working through several distinct gaps
   * isn't punished for finding more work.
   */
  maxFixAttempts: z.number().int().min(1).max(10).default(3),
  /**
   * Hard per-item round budget - the real termination guarantee. Per-gap strikes
   * are a heuristic (a reminted gap id resets them); this is not.
   */
  maxFixRounds: z.number().int().min(1).max(50).default(10),
  /**
   * Whether a task whose durable Kind is `scout` is retired at completion instead of
   * reaching any automatic wrap-up action.
   *
   * On by default because scout work is an investigation contract: its useful output is
   * the finding itself, not a Workflow submission or a prompt that asks the session to open
   * a pull request. Turning it off deliberately restores the ordinary wrap-up path, subject
   * to the independent review-artifact safeguard below.
   */
  skipScoutWrapup: z.boolean().default(true),
  /**
   * Whether mockups and other explicit review-only artifacts are retired at completion
   * instead of reaching any automatic wrap-up action.
   *
   * The task kind decides which evidence the classifier reads. A ship or bugfix task, or a
   * chat with a Workflow, is judged only by the completed diff's paths: its kind and Workflow
   * already say its output ships for review, so its wording never retires it. A scout or a
   * session with no task is also judged by the resolved objective. It stays independent from
   * `skipScoutWrapup`: a scout task can match both safeguards. On by default to keep
   * No-Mistakes Review and Straight-to-PR for work that actually produced an implementation.
   */
  skipReviewArtifactWrapup: z.boolean().default(true),
  /**
   * WHICH moments count as "this session has finished its work" and should wrap up.
   * Independent of `wrapup`, which says what to DO at whichever moment fires.
   *
   * Both triggers ship armed. `drain` alone was the shipped default and it silently excluded
   * a whole class of session: `drain` fires when a WORK QUEUE empties, so a session driven by
   * a human prompt - which is most of them - has no queue, never drains, and never reaches a
   * wrap-up moment at all. For the automatic repair loop that meant the completion signal
   * simply did not exist for those sessions, and the loop looked broken rather than unarmed.
   *
   * What `prompted` costs is bounded by everything downstream: `wrapup` still defaults to
   * `ask`, so the moment renders a card rather than typing anything, and the auto paths are
   * refused outright unless `mode` is live AND the repository is allowlisted.
   *
   * An empty list means "never wrap up automatically" and is honoured as written; it
   * is NOT treated as unset. Someone running the work queue who wants to ship by hand
   * has no other way to say so, and quietly restoring a default here would type into
   * their sessions against an explicit choice.
   */
  wrapupTriggers: z.array(z.enum(WRAPUP_TRIGGERS)).max(WRAPUP_TRIGGERS.length).default(["drain", "prompted"]),
  /**
   * What happens when a wrap-up fires, whichever trigger fired it.
   *
   * `ask` is the shipped behaviour and the default: Foreman marks the moment and the
   * human picks from the Wrapup card. `pr` lets Foreman type the direct shipping
   * instruction unattended, but only when no Workflow binding owns the completion.
   *
   * Automating this is strictly more dangerous than the per-item send it resembles,
   * because direct PR can ultimately PUSH. So the auto path carries every
   * gate the manual one does and one more - it is refused outright unless `mode` is live
   * AND the repo is on the allowlist (`mayActLive`), exactly like a queue send. Dry-run
   * degrades direct PR to `ask`. Dry-run means dry-run.
   */
  wrapup: z.enum(WRAPUP_MODES).default("ask"),
  /**
   * Whether Foreman keeps a session on track once its work has become an OPEN pull
   * request by nudging it back to address the Inspector's review comments.
   *
   * On by default, because the gap it closes is the common failure the feature was asked
   * for: a session finishes through the review workflow or straight-to-PR, opens the PR, and
   * parks. The Inspector then reviews and posts comments, and nobody is driving the session
   * to fix them, so the PR sits with unresolved feedback until a human notices. This turns
   * each new Inspector round on a parked PR into a fresh instruction typed back at the
   * session that opened it.
   *
   * Like every automated action here it only ever TYPES in live mode on an allowlisted
   * repo (`mayActLive`): the nudge is a live act, and dry-run means dry-run. It also
   * fires only at a settled-idle session - never interrupting one already working the
   * fixes - and at most once per Inspector round, so it re-engages a stalled PR without
   * nagging one that is being handled. Independent of `wrapupTriggers`: those decide how
   * work BECOMES a PR, this decides what happens to the PR afterwards.
   */
  trackReviewFeedback: z.boolean().default(true),
  /**
   * Whether Foreman sends a failing CI episode back to the settled session that owns the
   * OPEN pull request. This setting never creates a pull request: the open PR is a required
   * input, and the instruction explicitly keeps every fix on that same branch and PR.
   *
   * Independent from `trackReviewFeedback` so an operator can automate CI repair without
   * also automating review-comment handling. It carries the same Live-mode, allowlist,
   * settled-idle, queue-ownership and Workflow-ownership gates, and fires at most once per
   * failing episode until CI recovers and fails again.
   */
  trackCiFailures: z.boolean().default(true),
  /** Permission for bounded recovery before the first task-owned pull request exists. */
  keepShipTasksMoving: z.boolean().default(true),
  /** Quiet minutes before the first pre-PR recovery attempt. */
  shipRecoveryMinutes: z.number().int().min(1).max(1440).default(20),
  /**
   * Whether Foreman submits a bound Foreman Complete workflow that has not started after finished
   * work, once its one continuation (or first held-gap relay) has had `shipRecoveryMinutes` to
   * land. Read only under the `foreman-workflow-auto-submit` preview; off, every such session gets
   * the inbox notice and Submit now only. Protected: it enables an unattended action.
   */
  autoSubmitUnstartedWorkflows: z.boolean().default(true),
  /**
   * Whether Foreman schedules the BACKLOG on its own - reading every item, working out
   * what depends on what, and then handing one at a time to an idle agent or to a fresh
   * worktree (see docs/plans/backlog-autopilot/plan.md).
   *
   * Off by default, and - like direct PR wrap-up - it only ever ACTS in live
   * mode on an allowlisted repo. Launching an agent starts unattended work, and
   * assigning to an existing one types a whole task into a pane a human may be sitting
   * in front of; both are strictly more consequential than answering a prompt. In
   * dry-run and semi-auto it still plans, so the board can show what it would take next
   * and the human can click it themselves. Dry-run means dry-run.
   */
  autoBacklog: z.boolean().default(false),
  /**
   * Whether an idle agent whose branch still carries an OPEN pull request is off-limits
   * to the backlog autopilot.
   *
   * On by default, because the default has to be the safe reading of an ambiguous state.
   * An agent that opened a PR and went quiet looks exactly like an agent that finished:
   * `reportBucket` files it under idle, its work queue is empty, and once its task is
   * marked done nothing binds it. Handing it the next backlog item then types into a
   * checkout still standing on the PR's branch, so the new task's commits land on top of
   * work that is out for review - and the reviewer's next `git pull` picks up changes
   * nobody asked that PR for.
   *
   * Scoped to AUTOPILOT, like every other knob here. Dropping a task onto an agent from
   * the board is a human saying "yes, that one", and the same asymmetry already governs
   * the harness check in `freeAgentFor`: the drag gesture may, the background loop may
   * not.
   *
   * Off is a real choice, not a footgun to hide: a fleet whose PRs auto-merge, or one
   * where every task is dispatched into its own worktree anyway, is paying for a refusal
   * that protects nothing.
   */
  backlogRespectOpenPrs: z.boolean().default(true),
  /**
   * The model Foreman selects when it launches a backlog task that did not already
   * name one. Keyed by agent because a Claude model id cannot be passed to Codex.
   *
   * `null` deliberately leaves the task unpinned, so its launch continues through
   * the Harnesses default (or the harness CLI's own default). An explicit task model
   * always wins; this is a default for the autopilot's fresh launches, not a rewrite
   * of a human's choice. Assigning work to an already-running session has no model
   * knob at all, so it is unaffected.
   */
  backlogDefaultModel: z
    .object({
      claude: ModelIdSchema.nullable().default(null),
      codex: ModelIdSchema.nullable().default(null),
      pi: ModelIdSchema.nullable().default(null),
      gemini: ModelIdSchema.nullable().default(null),
      factory: z.null().optional(),
    })
    .prefault({ claude: null, codex: null, pi: null, gemini: null }),
  /**
   * The ceiling on how many agents may be running at once before the backlog autopilot
   * stops launching new ones.
   *
   * Counts EVERY live agent session on the machine plus the tasks still mid-provision,
   * not just the ones Mission launched: "max agents" is a claim about the machine's
   * load, and a count that ignored six hand-started sessions would not be one.
   *
   * It bounds AUTOPILOT only - it never refuses a dispatch a human clicked. Blocking a
   * button you pressed because a background scheduler had reserved the budget is a
   * worse surprise than briefly running over the line.
   */
  maxSessions: z.number().int().min(FOREMAN_MAX_SESSIONS_LIMITS.min).max(FOREMAN_MAX_SESSIONS_LIMITS.max).default(3),
  /**
   * Model id for the backlog dependency read. Falls back to the FOREMAN_BACKLOG_MODEL
   * env var, then a Sonnet default. Not the triage router's model: this is a judgment
   * call over prose the human wrote, not a bucketing.
   */
  backlogModel: z.string().optional(),
  /** Provider for the backlog dependency planner alone. Empty inherits `runner`, then app-wide. */
  backlogRunner: z.string().optional().catch(undefined),
  /** Per-role reasoning effort. Empty entries use the provider default. */
  efforts: StoredEffortOverridesSchema,
});
export type ForemanConfig = z.infer<typeof ForemanConfigSchema>;

/** A provider id, or the empty string meaning "inherit". Strict, because this is a WRITE. */
const ForemanRunnerOverrideSchema = z.union([z.enum(LLM_RUNNER_IDS), z.literal("")]);
const ForemanModelOverrideSchema = z.union([ModelIdSchema, z.literal("")]);

/**
 * Partial update of the Foreman config from the dashboard.
 *
 * `backlogDefaultModel` is spelled out rather than inherited from `.partial()`:
 * the server merges it per harness, so a Claude edit cannot erase a Codex choice.
 *
 * The five provider fields are respelled for the opposite reason: the read schema's
 * tolerance is exactly wrong for a write. `.catch("")` would turn an unknown provider id
 * from the panel into a silent inherit - the select reverts on the next poll and nothing
 * says why - where a 400 is a refusal the operator can read.
 */
export const ForemanConfigPatchSchema = partialPatch(ForemanConfigSchema)
  .extend({
    runner: ForemanRunnerOverrideSchema.optional(),
    reviewRunner: ForemanRunnerOverrideSchema.optional(),
    verifyRunner: ForemanRunnerOverrideSchema.optional(),
    triageRunner: ForemanRunnerOverrideSchema.optional(),
    backlogRunner: ForemanRunnerOverrideSchema.optional(),
    triageModel: ForemanModelOverrideSchema.optional(),
    reviewModel: ForemanModelOverrideSchema.optional(),
    verifyModel: ForemanModelOverrideSchema.optional(),
    backlogModel: ForemanModelOverrideSchema.optional(),
    efforts: effortOverridesPatch(FOREMAN_MODEL_ROLES).optional(),
    backlogDefaultModel: z
      .object({
        claude: ModelIdSchema.nullable().optional(),
        codex: ModelIdSchema.nullable().optional(),
        pi: ModelIdSchema.nullable().optional(),
        gemini: ModelIdSchema.nullable().optional(),
      })
      .optional(),
  })
  .refine((o) => Object.keys(o).length > 0, { message: "empty config update" });
export type ForemanConfigPatch = z.infer<typeof ForemanConfigPatchSchema>;

/**
 * Away mode: what happens while you're away from the machine.
 *
 * Durable and server-side rather than a localStorage flag, for two reasons. The
 * stall detector's input is elapsed `lastActivity`, which `sessionEqual`
 * deliberately excludes from the SSE change comparison - so a client-side
 * detector is blind to the one signal it needs. And away mode is precisely the
 * feature that must survive the tab closing.
 *
 * Thresholds live here rather than as module constants because they are the knob
 * a human actually reasons about ("don't nag me for 20 minutes"), which is the
 * same line ForemanConfigSchema draws.
 */
export const AwayConfigSchema = z.object({
  /** Whether you are away right now. */
  away: z.boolean().default(false),
  /** When away mode was entered (epoch ms), or null. Bounds the return digest. */
  awaySince: z.number().nullable().default(null),
  /**
   * Whether stall detection runs at all. Independent of `away` on purpose: being
   * told an agent is wedged is useful at the desk too, and coupling them would
   * make the feature untestable without pretending to leave.
   */
  detectStalls: z.boolean().default(true),
  /** Minutes of silence before an instrumented, working session reads as stuck. */
  stallWorkingMinutes: z.number().int().min(1).max(240).default(10),
  /**
   * Minutes idle, with work still outstanding, before a session reads as stuck.
   *
   * Covers a parked workflow run as well as an open task or queue: it is one judgement -
   * how long to leave a quiet agent alone - and splitting it would ask an operator to hold
   * two numbers for the same question. See `workOutstanding` in `stall.ts`.
   */
  stallUnfinishedMinutes: z.number().int().min(1).max(240).default(20),
  /** Minutes an unanswered Foreman escalation may sit before it reads as stuck. */
  stallEscalationMinutes: z.number().int().min(1).max(240).default(5),
});
export type AwayConfig = z.infer<typeof AwayConfigSchema>;

/** Semantic ceiling for Foreman's exact standing-guidance document. */
export const FOREMAN_INSTRUCTIONS_MAX_LENGTH = 64_000;

/** Which durable state supplies the effective standing-guidance bytes. */
export const ForemanInstructionsSourceSchema = z.enum(["builtin", "custom", "none"]);
export type ForemanInstructionsSource = z.infer<typeof ForemanInstructionsSourceSchema>;

/**
 * Foreman's current exact-text document, including the shipped Reset target and opaque
 * compare-and-swap token. The source stays explicit because custom text may be byte-identical
 * to the built-in document, while an empty built-in seed is not an intentional clear.
 */
export const ForemanInstructionsViewSchema = z.object({
  text: z.string(),
  defaultText: z.string(),
  source: ForemanInstructionsSourceSchema,
  etag: z.string().min(1),
}).strict();
export type ForemanInstructionsView = z.infer<typeof ForemanInstructionsViewSchema>;

/** The stable conflict vocabulary consumed by every standing-guidance editor. */
export const FOREMAN_INSTRUCTIONS_CONFLICT_MESSAGE =
  "Foreman standing guidance changed in another window";
export const FOREMAN_INSTRUCTIONS_CONFLICT_CODE =
  "foreman_instructions_revision_conflict";

export const ForemanInstructionsConflictSchema = z.object({
  error: z.literal(FOREMAN_INSTRUCTIONS_CONFLICT_MESSAGE),
  code: z.literal(FOREMAN_INSTRUCTIONS_CONFLICT_CODE),
  current: ForemanInstructionsViewSchema,
}).strict();
export type ForemanInstructionsConflict = z.infer<typeof ForemanInstructionsConflictSchema>;

/**
 * Foreman's standing instructions - the prose half of its configuration, edited as one
 * document rather than as fields.
 *
 * A separate route and schema from `ForemanConfigPatch` on purpose. That one carries knobs
 * that grant AUTHORITY (may Foreman type, in which repos, may it approve access asks); this
 * carries prose that shapes JUDGEMENT. Keeping them apart is what stops a sentence in a text
 * box from doing a switch's job - see `PREFS_FRAMING`.
 *
 * Reset and text are strict, disjoint operations because empty is a real value: an operator
 * who clears the box wants Foreman judging by its own policy alone, which is not the same as
 * wanting the shipped default back. Every mutation carries the exact ETag it was based on so
 * a stale window cannot overwrite a newer document silently.
 */
export const ForemanInstructionsSchema = z.union([
  z.object({
    expectedEtag: z.string().min(1),
    text: z.string().max(FOREMAN_INSTRUCTIONS_MAX_LENGTH),
  }).strict(),
  z.object({
    expectedEtag: z.string().min(1),
    reset: z.literal(true),
  }).strict(),
]);
export type ForemanInstructionsUpdate = z.infer<typeof ForemanInstructionsSchema>;

// ---- repository standing instructions ----
//
// The operator's own words, per repository, held on THIS machine and sent to every session
// Mission Control opens into that checkout. The constants and the matching rule live in
// `src/shared/standing-instructions.ts`; only the wire shapes are here.

const StandingInstructionsRepositoryKeySchema = z
  .string()
  .min(1)
  .max(STANDING_INSTRUCTIONS_MAX_KEY_LENGTH);

const StandingInstructionsTextSchema = z.string().max(STANDING_INSTRUCTIONS_MAX_LENGTH);

/**
 * The stored document.
 *
 * An `app_config` blob, so there is no migration: zod defaults apply on every read, and the
 * shipped state - an empty default and no repositories - resolves to nothing everywhere.
 */
export const StandingInstructionsConfigSchema = z
  .object({
    default: StandingInstructionsTextSchema.default(""),
    residents: StandingInstructionsTextSchema.default(""),
    repositories: z
      .record(StandingInstructionsRepositoryKeySchema, StandingInstructionsTextSchema)
      .prefault({}),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (Object.keys(value.repositories).length > STANDING_INSTRUCTIONS_MAX_REPOSITORIES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["repositories"],
        message: `at most ${STANDING_INSTRUCTIONS_MAX_REPOSITORIES} repositories may carry standing instructions`,
      });
    }
  });

/** The whole document plus the opaque compare-and-swap token a mutation must echo. */
export const StandingInstructionsViewSchema = z
  .object({
    default: z.string(),
    residents: z.string(),
    repositories: z.record(z.string(), z.string()),
    etag: z.string().min(1),
  })
  .strict();
export type StandingInstructionsView = z.infer<typeof StandingInstructionsViewSchema>;

/**
 * A partial update, following `WorktreesConfigPatchSchema`.
 *
 * `repositories` is a PATCH: an absent key leaves the stored value alone, a string sets it,
 * and `null` removes it. A caller therefore saves one repository by sending that one key and
 * must not send its whole draft map - doing so would persist every other repository's
 * unsaved text as though the operator had committed to it.
 *
 * The empty string stores an entry with no repository addition. The default still applies.
 * Removal is `null`, which can reveal a shorter matching repository key.
 */
export const StandingInstructionsUpdateSchema = z
  .object({
    expectedEtag: z.string().min(1),
    default: StandingInstructionsTextSchema.optional(),
    residents: StandingInstructionsTextSchema.optional(),
    // Counted before any entry is parsed, so an oversized patch is one issue, not one per key.
    repositories: boundedRecord(
      StandingInstructionsRepositoryKeySchema,
      StandingInstructionsTextSchema.nullable(),
      STANDING_INSTRUCTIONS_MAX_REPOSITORIES,
      `at most ${STANDING_INSTRUCTIONS_MAX_REPOSITORIES} repository patches are allowed`,
    ).optional(),
  })
  .strict()
  .refine(
    (value) => value.default !== undefined || value.residents !== undefined || value.repositories !== undefined,
    "standing instructions update must change at least one field",
  );
export type StandingInstructionsUpdate = z.infer<typeof StandingInstructionsUpdateSchema>;

/** The stable conflict vocabulary, matching Foreman's standing-guidance editor. */
export const STANDING_INSTRUCTIONS_CONFLICT_MESSAGE =
  "Standing instructions changed in another window";
export const STANDING_INSTRUCTIONS_CONFLICT_CODE = "standing_instructions_revision_conflict";

export const StandingInstructionsConflictSchema = z
  .object({
    error: z.literal(STANDING_INSTRUCTIONS_CONFLICT_MESSAGE),
    code: z.literal(STANDING_INSTRUCTIONS_CONFLICT_CODE),
    current: StandingInstructionsViewSchema,
  })
  .strict();
export type StandingInstructionsConflict = z.infer<typeof StandingInstructionsConflictSchema>;

/**
 * What a session gets, composed - the resolved route's answer and the snapshot's row.
 *
 * Annotated against the interface rather than inferred from the schema, so the two spellings
 * of this one shape are pinned together by the checker: the composer and the snapshot are
 * written against the interface in browser-safe code, and a field added to one without the
 * other stops compiling here.
 */
export const StandingInstructionsDeliverySchema: z.ZodType<StandingInstructionsDelivery, StandingInstructionsDelivery> = z
  .object({
    text: z.string(),
    mechanism: z.enum(STANDING_INSTRUCTIONS_MECHANISMS),
    sources: z.array(
      z.object({ repoPath: z.string(), matchedKey: z.string().nullable() }).strict(),
    ),
  })
  .strict();

/** Partial update of the away config from the dashboard. */
export const AwayConfigPatchSchema = partialPatch(AwayConfigSchema).refine(
  (o) => Object.keys(o).length > 0,
  { message: "empty away update" },
);
export type AwayConfigPatch = z.infer<typeof AwayConfigPatchSchema>;

// ---- Custom skills (dashboard-wide skill toggles) ----

/**
 * The one-time notice for the first removal of Mission Control's global skill links
 * (`session-scoped-skills`). Stored once, at that first removal, and never rewritten: its
 * presence is what keeps the notice to one. `deliveredAt` records when the inbox was given it,
 * so a removal made before the inbox owner was ready (daemon startup) is still raised once.
 */
export const GlobalSkillCleanupNoticeSchema = z.object({
  removedAt: z.number().int(),
  /** Each folder links were removed from, with the skill ids whose links went. */
  removals: z.array(z.object({ folder: z.string(), skills: z.array(z.string()) }).strict()).max(64),
  deliveredAt: z.number().int().nullable(),
}).strict();
export type GlobalSkillCleanupNotice = z.infer<typeof GlobalSkillCleanupNoticeSchema>;

// ---- Harnesses (dispatch-time defaults for launched sessions) ----

/**
 * The Inspector's consent model, in one object.
 *
 * Field defaults preserve the posture of older saved configs and backups with missing keys.
 * New databases record the enabled, Live posture when initialized.
 * An empty `repoAllowlist` grants no permission to post under the operator's GitHub identity.
 */
export const InspectorConfigSchema = z.object({
  localReview: z.boolean().default(false),
  /**
   * Provider used for reviews and follow-up replies. Empty means the Inspector never chose,
   * which hands the question to the app-wide ladder (`llm` config, then `MISSION_LLM_RUNNER`,
   * then the shipped default) - NOT to a literal `"claude"`, which is what it used to
   * resolve to and which silently dropped the env layer for this one subsystem.
   *
   * Permissive on read, strict on write - see `ForemanConfig.runner` for the full argument.
   */
  runner: z.string().optional().catch(undefined),
  enabled: z.boolean().default(false),
  /**
   * `dry-run` still adopts PRs, reviews them, and records what it WOULD say - which is
   * the point. A preview mode that reviews nothing tells you nothing about whether the
   * reviewer is any good on your repo.
   */
  mode: z.enum(["dry-run", "live"]).default("dry-run"),
  /**
   * Repos the operator has trusted. Empty = act nowhere. Same rule as Foreman's,
   * including the `min(1)`: a blank entry would match every absolute path and turn the
   * one gate that decides whether anything writes to a public PR into a no-op.
   */
  repoAllowlist: z.array(z.string().min(1)).max(REPO_ALLOWLIST_MAX).default([]),
  /**
   * Overrides the review model, for both the review pass and the follow-up replies.
   * Empty or unset falls back to `MISSION_INSPECTOR_MODEL`, then to
   * `INSPECTOR_MODEL_SPEC.fallback` - see there for why a default is named at all.
   *
   * `ModelIdSchema` rather than a bare string because this value becomes a `--model`
   * argument: an id starting with `-` would be read as a flag rather than rejected.
   *
   * The empty string is admitted ALONGSIDE it, and that is not a loosening - it is the
   * only way to say "clear my override". The settings field is free text, so a cleared
   * box commits `""`; with the regex alone the daemon refused it, the panel reverted, and
   * an operator who had once typed a model could never get back to the default. Nothing
   * downstream can act on it either way: every layer of `resolveModelChoice` treats blank
   * as absent, so `--model ""` is unreachable.
   */
  model: z.union([ModelIdSchema, z.literal("")]).optional(),
  /** Reasoning effort for reviews and follow-up replies. */
  effort: EffortOverrideSchema.optional().catch(undefined),
  /**
   * Ceiling on inline comments per round. A reviewer that leaves thirty notes on one
   * push is one nobody reads, and the cap is what turns "be thorough" into "lead with
   * what matters" - the planner sorts by severity before it truncates.
   */
  maxCommentsPerRound: z.number().int().min(1).max(INSPECTOR_LIMITS.maxCommentsPerRound).default(8),
});
export type InspectorConfig = z.infer<typeof InspectorConfigSchema>;

/** Partial update of the Inspector config from the dashboard. Strict provider, as Foreman's. */
export const InspectorConfigPatchSchema = partialPatch(InspectorConfigSchema)
  .extend({
    runner: ForemanRunnerOverrideSchema.optional(),
    effort: EffortOverrideSchema.optional(),
  })
  .refine((o) => Object.keys(o).length > 0, { message: "empty config update" });
export type InspectorConfigPatch = z.infer<typeof InspectorConfigPatchSchema>;

/**
 * An operator closing the findings the Inspector is carrying on one pull request.
 *
 * The PR is named in the BODY rather than in the path because its key is `owner/repo#123`
 * - a slash and a hash, both of which have to survive a URL segment intact for the daemon
 * to look the row up. Encoding them is a rule every future caller has to remember; a body
 * field is one nobody can get wrong.
 */
export const ResolveFindingsSchema = z.object({
  prKey: z.string().min(1),
});
export type ResolveFindings = z.infer<typeof ResolveFindingsSchema>;

/** What the daemon reports back: how many findings that actually closed. */
export interface ResolveFindingsResult {
  resolved: number;
}

/**
 * A pull request key as the Inspector mints it from a PR URL (`parsePrUrl`):
 * `owner/repo#123`. Carried in a query parameter by the findings route, so its shape is
 * checked rather than trusted.
 */
export const INSPECTOR_PR_KEY_PATTERN = /^[\w.-]+\/[\w.-]+#\d{1,10}$/;

export const GrantInspectorReviewsSchema = z.strictObject({
  prKey: z.string().max(300).regex(INSPECTOR_PR_KEY_PATTERN),
  expectedHeadSha: z.string().regex(/^[0-9a-f]{40}$/),
  requestId: z.uuid(),
  additionalReviews: z.number().int().min(1).max(INSPECTOR_MAX_EXTRA_REVIEWS),
  reason: z.string().trim().min(1).max(500),
});
export type GrantInspectorReviews = z.infer<typeof GrantInspectorReviewsSchema>;

export interface InspectorReviewGrant extends GrantInspectorReviews {
  grantedAt: number;
  grantedBy: "operator";
}

export const InspectorCommentSchema = z.object({
  id: z.string(),
  prKey: z.string(),
  fingerprint: z.string(),
  path: z.string().nullable(),
  line: z.number().int().nullable(),
  title: z.string(),
  body: z.string().nullable(),
  severity: z.enum(INSPECTOR_SEVERITIES),
  round: z.number().int(),
  status: z.enum(INSPECTOR_COMMENT_STATUSES),
  replies: z.number().int(),
  answeredCommentId: z.number().int().nullable(),
  resolutionPending: z.boolean().optional(),
  postedAt: z.number().int().nullable().optional(),
  githubUrl: z.string().nullable().optional(),
  legacyPosted: z.enum(INSPECTOR_LEGACY_POSTED).nullable().optional(),
  postRefusals: z.number().int().nonnegative().optional(),
  lastPostError: z.string().nullable().optional(),
  firstResolvedAt: z.number().int().nullable().optional(),
  openVerifiedUntil: z.number().int().nullable().optional(),
  witnessCommentUrl: z.string().nullable().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});

export const InspectorInspectionSchema = z.object({
  key: z.string(),
  url: z.string(),
  owner: z.string(),
  repo: z.string(),
  number: z.number().int(),
  repoRoot: z.string().nullable(),
  cwd: z.string().nullable(),
  sessionId: z.string().nullable(),
  noteKey: z.string().nullable().optional(),
  source: z.enum(INSPECTOR_SOURCES),
  state: z.enum(INSPECTOR_PR_STATES),
  headSha: z.string().nullable(),
  reviewPosture: z.enum(INSPECTOR_POSTURES).nullable(),
  reviewComplete: z.boolean().nullable().optional(),
  cleanReviewHeadSha: z.string().nullable().optional(),
  round: z.number().int(),
  lastReviewedAt: z.number().nullable(),
  lastError: z.string().nullable(),
  failCount: z.number().int(),
  lastFailKind: z.enum(INSPECTOR_FAIL_KINDS).nullable(),
  emptyReviewBytes: z.number().int().nonnegative().nullable().optional(),
  emptyReviewCount: z.number().int().nonnegative().optional(),
  geminiSerial: z.boolean().optional(),
  nextAttemptAt: z.number().nullable(),
  lastAttemptSha: z.string().nullable(),
  mergedAt: z.number().nullable(),
  mergeBlock: z.string().nullable(),
  observedHeadSha: z.string().nullable(),
  observedState: z.enum(INSPECTOR_OBSERVED_STATES).nullable(),
  observedAt: z.number().nullable(),
  headRefName: z.string().nullable(),
  title: z.string().nullable(),
  baseRefName: z.string().nullable().optional(),
  observedDefaultBranch: z.string().nullable().optional(),
  observedHeadRepository: z.string().nullable().optional(),
  reviewedBaseRef: z.string().nullable().optional(),
  reviewedBaseSha: z.string().nullable().optional(),
  mergeCommitSha: z.string().nullable().optional(),
  localReviewHeadSha: z.string().nullable().optional(),
  // Stacked pull requests' lineage and standing are carried as objects but not restated
  // field by field: no reader of this schema decides anything from them.
  stack: z.custom<StackLineage | null>((value) => value === null || typeof value === "object").optional(),
  stackStanding: z.custom<StackStanding | null>((value) => value === null || typeof value === "object").optional(),
  adoptedAt: z.number(),
  updatedAt: z.number(),
  // `CodeRabbitSummary` in `code-rabbit.ts`, restated for the same reason as the rest of this
  // schema.
  codeRabbit: z.object({
    status: z.enum(["unknown", "complete", "error"]),
    observationId: z.string().nullable(),
    headSha: z.string().nullable(),
    observedAt: z.number().nullable(),
    freshUntil: z.number().nullable(),
    unresolved: z.number().nullable(),
    error: z.string().nullable(),
    threads: z.array(z.object({ id: z.string(), url: z.string(), path: z.string().nullable() })),
    pending: z.number(),
    delivery: z.string(),
  }).optional(),
  openFindings: z.number().int(),
  postedOpenFindings: z.number().int(),
  resolvedFindings: z.number().int(),
});

/** `GET /api/inspector/prs?state=`: only `open` is a reading the route serves. */
export const InspectorPrsStateSchema = z.enum(["open"]);

/**
 * `GET /api/inspector/findings?pr=<prKey>`: one pull request's ledger row and every finding
 * the Inspector recorded on it, in every status, unresolved first and then in the order
 * the findings renderer uses (`orderInspectorFindings`).
 *
 * One schema, parsed by both Foreman's client and the dashboard's, so the two readers
 * cannot disagree about the shape. Read-only: nothing here writes the ledger.
 */
export const InspectorFindingsResponseSchema = z.object({
  pr: InspectorInspectionSchema,
  findings: z.array(InspectorCommentSchema),
});
export type InspectorFindingsResponse = z.infer<typeof InspectorFindingsResponseSchema>;

// The two schemas above restate `InspectorComment` and `InspectorInspection`, whose owners
// are in `types.ts`. Their enums come from the same const arrays the types are derived
// from, and these checks hold the rest: the schema's output and the interface must each be
// assignable to the other. `satisfies z.ZodType<T>` alone is one-way, so a value or a field
// added to the type would still typecheck while every client refused the daemon's answer.
// With this, adding a field or widening a type without updating the schema fails the build.
//
// Assignability alone ignores an OPTIONAL field present on one side only, so the key sets
// are compared as well.
type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type SameShape<A, B> = MutuallyAssignable<A, B> extends true ? MutuallyAssignable<keyof A, keyof B> : false;
const inspectorCommentSchemaMatchesType: SameShape<
  z.infer<typeof InspectorCommentSchema>,
  InspectorComment
> = true;
const inspectorInspectionSchemaMatchesType: SameShape<
  z.infer<typeof InspectorInspectionSchema>,
  InspectorInspection
> = true;
void inspectorCommentSchemaMatchesType;
void inspectorInspectionSchemaMatchesType;

// ---- Shipping (landing the pull requests we opened, unattended) ----

/**
 * YOLO mode's consent model. Same shape and the same defaults-are-off posture as
 * `InspectorConfigSchema`, because it is a bigger version of the same bet: the Inspector
 * writes a comment nobody has to act on, this one writes to the DEFAULT BRANCH.
 *
 * It rides the Inspector's tick and only ever looks at PRs the Inspector adopted, so
 * "only our pull requests" is inherited rather than restated - and with the Inspector off
 * nothing is reviewed, so nothing qualifies and nothing merges.
 */
export const ShippingConfigSchema = z.object({
  /**
   * Prompt the eligible owner about CodeRabbit threads, independently of merge consent.
   *
   * On by default. An install that stored the old default-off value is switched on exactly
   * once by the schema 38 upgrade (`migrateCodeRabbitFollowUp` in `src/server/db.ts`); a later
   * opt-out is an ordinary stored `false` and is kept.
   */
  codeRabbitAutoResolve: z.boolean().default(true),
  /** The master switch. Off means the gate is never even evaluated as passable. */
  autoMerge: z.boolean().default(false),
  /**
   * How long a pull request must have been OPEN before it may merge itself.
   *
   * The one control that is about people rather than about the code: it is the window in
   * which a colleague can look at what an agent has proposed and say no. Ten minutes by
   * default - long enough to notice a PR land in a channel, short enough that a fleet
   * running overnight is not blocked on anyone.
   *
   * Zero is allowed and means "merge as soon as it qualifies", which is the honest
   * reading of YOLO; the ceiling is a day, past which this is not auto-merge any more.
   */
  soakMinutes: z.number().int().min(0).max(1440).default(10),
  /** How to land it. Squash by default, matching what the fleet's own PRs expect. */
  method: z.enum(["squash", "merge", "rebase"]).default("squash"),
  /**
   * Repos the operator has trusted to merge unattended. Empty = merge nowhere.
   *
   * A THIRD consent gate over the same `repoAllowlisted` predicate the Foreman and the
   * Inspector use, and deliberately its own list rather than a reuse of the Inspector's:
   * "you may comment here" and "you may push to main here" are different grants, and
   * folding them would mean switching the Inspector on in a repo silently armed this.
   */
  repoAllowlist: z.array(z.string().min(1)).max(REPO_ALLOWLIST_MAX).default([]),
  /**
   * Close a task's session after its pull request merges and the task is marked done,
   * freeing a fleet slot.
   *
   * The pairing with the rest of this object is deliberate but LOOSE, and the asymmetry
   * is the point. Settling a merged task is unconditional and lives outside this config
   * entirely (`TaskManager.settleMergedTask`) because a stranded `running` row is a bug
   * however the merge happened. This flag only decides what becomes of the AGENT, which
   * is a genuine preference rather than a defect.
   *
   * Off by default. On, a merge first completes the task and then closes its idle
   * session, reclaiming its worktree when safe, so the next dispatch cuts a fresh
   * checkout: `activeAgentCount` counts live sessions whole, so an agent that finished
   * otherwise holds a slot against `maxSessions` indefinitely.
   *
   * Off is NOT "nothing happens". The task still settles, which is what makes that agent
   * pass `agentIsFree`, so the backlog autopilot may hand it the next task in the same
   * checkout - no worktree to provision and no process to start. The real trade is
   * context: a reused agent carries the last task's window into the next one, while a
   * closed one costs a full provision cycle to replace. Neither is free, which is why
   * this is a switch and not a hard-coded answer.
   */
  closeSessionAfterMerge: z.boolean().default(false),
  /**
   * Stacked pull requests: whether a same-repository dependency without its own `mode` lets
   * its dependent start on the prerequisite's open pull request (`stack`) or waits for it to
   * merge (`merge`).
   *
   * Optional with NO default, and that is the contract rather than an omission. Absent means
   * "the shipped default" (`effectiveStacking` / `STACKING_SHIPPED_DEFAULT` in
   * `@shared/stacking.ts`), so an install that never chose follows that constant when a later
   * release changes it. A Zod default here would write the current value into every saved
   * blob and pin every install to it. Only an explicit operator choice writes this key.
   */
  stacking: DependencyModeSchema.optional(),
  /**
   * The deepest a stack may grow: how many unmerged stacked pull requests may sit above one
   * that targets the default branch. A dependent whose parent is already this deep waits for
   * the bottom of its stack to merge.
   */
  maxStackDepth: z.number().int().min(STACK_DEPTH_LIMITS.min).max(STACK_DEPTH_LIMITS.max).default(STACK_DEPTH_LIMITS.default),
});
export type ShippingConfig = z.infer<typeof ShippingConfigSchema>;

/** Partial update of the Shipping config from the dashboard. */
export const ShippingConfigPatchSchema = partialPatch(ShippingConfigSchema).refine(
  (o) => Object.keys(o).length > 0,
  { message: "empty config update" },
);
export type ShippingConfigPatch = z.infer<typeof ShippingConfigPatchSchema>;

/**
 * One runtime choice AS STORED, which is a `string` on purpose.
 *
 * Two things have to be true at once and a `z.enum` here cannot do both. `getHarnessesConfig`
 * parses this blob on the path of every dispatch, so a value written by a NEWER build must
 * not throw - that would take out the model and effort defaults too, over a key the caller
 * never asked about. And the drop has to be REPORTABLE: `resolveSessionRuntime` names the
 * value it could not read, which a `.catch("terminal")` would have already erased, leaving
 * an operator's stored choice indistinguishable from the default they never set.
 *
 * The narrowing is `resolveSessionRuntime` (`@shared/harness-capabilities.ts`), the single
 * gate both the dispatcher and the panel go through. Nothing may read this field raw.
 * The PATCH schema below stays a strict enum, so this build can never WRITE a value it
 * cannot read - the looseness is only ever about reading someone else's.
 */
const StoredSessionRuntimeSchema = z.string();

/** What the dashboard may set. Strict: we write only what we understand. */
const SessionRuntimeSchema = z.enum(SESSION_RUNTIMES);

/**
 * One terminal preference as stored. Null means Automatic; string keeps newer backend ids
 * readable so one future value cannot make the whole Harnesses config fail to parse.
 */
const StoredTerminalBackendSchema = z.string().nullable();

/** What the dashboard may set. Strict: this build writes only registered backend ids. */
const TerminalBackendSchema = z.enum(TERMINAL_BACKEND_IDS);

/**
 * The runtime an untouched installation uses for each harness.
 *
 * Pi stays TERMINAL, and that is now a choice rather than an absence: it has a managed
 * driver, and flipping the default would move every existing Pi dispatch onto a runtime
 * whose provider credentials, project-trust posture and in-process shell isolation the
 * operator has not looked at yet. It is offered in the Harnesses panel and taken on
 * purpose. Claude and Codex keep the Agent SDK they shipped on. Gemini, a preview harness
 * that only a switched-on `gemini-integration` flag offers, starts on its embedded ACP
 * driver; a configuration saved before runtimes were selectable keeps every harness,
 * Gemini included, on the terminal through `LEGACY_SESSION_RUNTIMES`.
 *
 * Kept beside the schema so the server's first read and the browser's pre-load state
 * cannot disagree.
 */
export const DEFAULT_HARNESSES_SESSION_RUNTIMES = {
  claude: "sdk",
  codex: "sdk",
  pi: "terminal",
  gemini: "sdk",
  factory: "sdk",
} as const satisfies Record<AgentType, SessionRuntime>;

/** An untouched installation keeps the existing automatic backend selection. */
export const DEFAULT_HARNESSES_TERMINAL_BACKENDS = {
  claude: null,
  codex: null,
  pi: null,
  gemini: null,
  factory: null,
} as const satisfies Record<AgentType, null>;

/**
 * One task kind's launch defaults: which harness files it, and what that harness launches on.
 *
 * All three nullable, and null means INHERIT - the per-harness default below for the model
 * and the effort, and `"claude"` for the agent. The three are deliberately not symmetric
 * in when they are read, which is the one thing an operator has to know about this row:
 * `tasks.agent` is NOT NULL, so the agent is a SEED written at creation, while `model` and
 * `effort` stay nullable on the row and resolve at LAUNCH. A change to the agent therefore
 * reaches the next task filed; a change to the model reaches a task already shelved.
 *
 * `model` requires `agent`, and that rule is enforced on the way IN rather than here: a model
 * id is agent-namespaced (`claude-opus-4-8` is not a thing Codex can run), so a model stored
 * against no agent is a value that can never apply to anything. The patch schema below
 * refuses the contradiction stated in one write, and `setHarnessesConfig` refuses the one
 * only the MERGE can see - a model landing on a row whose stored agent is already null.
 *
 * The READ path stays tolerant, because it runs on the dispatch path: an entry a newer build
 * persisted that breaks the rule drops its model and keeps its agent and effort, rather than
 * throwing the whole blob away over a key the caller never asked about.
 *
 * `effort` carries no such constraint and is deliberately settable on a row that inherits
 * its agent: the levels are one shared vocabulary (`THINKING_LEVELS`), so "plan with high"
 * is meaningful whichever harness ends up running it. What narrows it is a capability check
 * at launch (`resolveDispatchEffort`), against the model that launch actually resolved.
 */
const TaskKindDefaultSchema = z
  .object({
    agent: z.enum(AGENT_TYPES).nullable().default(null),
    model: ModelIdSchema.nullable().default(null),
    effort: EffortLevelSchema.nullable().default(null),
  })
  .transform((entry) => (entry.agent === null ? { ...entry, model: null } : entry));

/** The same entry as a PATCH: every field optional, and the model rule enforced. */
const TaskKindDefaultPatchSchema = z
  .object({
    agent: z.enum(AGENT_TYPES).nullable().optional(),
    model: ModelIdSchema.nullable().optional(),
    effort: EffortLevelSchema.nullable().optional(),
  })
  .refine((entry) => !entry.model || entry.agent !== null, {
    path: ["model"],
    message: "a task kind that inherits its agent cannot pin a model",
  });

/**
 * The kind rows, keyed by the kinds THIS APP LAUNCHES (`HARNESS_LAUNCHED_TASK_KINDS`).
 *
 * Built from the registry rather than spelled out, the same construction
 * `harnessModelCatalogShape` uses over `AGENT_TYPES`: `pipeline` has no row because
 * Conductor owns its downstream launch, and a kind added later joins or stays out by
 * answering `TASK_KIND_BEHAVIOR` alone.
 *
 * The cast is what keeps that runtime filter HONEST in the types rather than papering over
 * it. `HarnessLaunchedTaskKind` is itself derived from `TASK_KIND_BEHAVIOR`'s literal types,
 * so this record's keys are exactly the kinds that have a row - `kindDefaults.pipeline` does
 * not type-check, instead of type-checking and being `undefined`. A `TaskKind` in hand goes
 * through `taskKindDefaultFor` (`@shared/kind-defaults.ts`) to ask whether there is a row.
 */
const taskKindDefaultsShape = Object.fromEntries(
  HARNESS_LAUNCHED_TASK_KINDS.map((kind) => [kind, TaskKindDefaultSchema.prefault({})]),
) as Record<HarnessLaunchedTaskKind, z.ZodPrefault<typeof TaskKindDefaultSchema>>;
const taskKindDefaultsPatchShape = Object.fromEntries(
  HARNESS_LAUNCHED_TASK_KINDS.map((kind) => [kind, TaskKindDefaultPatchSchema.optional()]),
) as Record<HarnessLaunchedTaskKind, z.ZodOptional<typeof TaskKindDefaultPatchSchema>>;

/** One harness's advisor defaults AS STORED. See `HarnessesConfigSchema.advisor`. */
const HarnessAdvisorDefaultsSchema = z
  .object({
    default: z.string().nullable().default(null),
    overrides: z.record(z.string(), z.string()).default({}),
  })
  .prefault({});

/** Advisor overrides one patch may name, keyed by model id: far past any model catalog. */
export const ADVISOR_OVERRIDES_MAX = 500;

/**
 * One harness's advisor defaults as a PATCH. `default` replaces the stored one; `overrides`
 * merges per model, and a `null` there removes that model's override.
 */
const HarnessAdvisorPatchSchema = z
  .object({
    default: AdvisorChoiceSchema.nullable().optional(),
    overrides: boundedRecord(ModelIdSchema, AdvisorChoiceSchema.nullable(), ADVISOR_OVERRIDES_MAX).optional(),
  })
  .strict();

/** The choices one advisor patch writes, for the capability check below. */
function advisorPatchChoices(patch: z.infer<typeof HarnessAdvisorPatchSchema> | undefined): AdvisorChoice[] {
  if (!patch) return [];
  return [patch.default, ...Object.values(patch.overrides ?? {})].filter(
    (choice): choice is AdvisorChoice => choice != null,
  );
}

/**
 * Defaults the harness applies to the sessions IT dispatches - never to the
 * sessions it merely discovered. A schema-validated blob over the `app_config` KV,
 * exactly like ForemanConfig/SkillsConfig, so a new key needs no migration.
 *
 * The scoping is the whole contract: `autoModeOnDispatch` affects only the dispatch
 * path. Claude starts in `auto` through `dispatchPermissionModeArgs`. Terminal Codex
 * keeps the posture from `prepareCodexLaunch`; embedded Codex receives that same posture
 * through its driver. A session the operator started themselves keeps its existing
 * posture. Ships on so dispatched agents use their harness's declared autonomous posture
 * unless the operator turns it off.
 */
export const HarnessesConfigSchema = z.object({
  /**
   * When on, every Claude session dispatched from Mission Control is launched directly
   * in `auto` permission mode (`--permission-mode auto`) - so it works through its task
   * without pausing on permission prompts. Codex dispatches use the existing
   * workspace-write/on-request posture; terminal launches receive it from
   * `prepareCodexLaunch`, while embedded launches receive the native Approve for me
   * profile through app-server turn parameters.
   */
  autoModeOnDispatch: z.boolean().default(true),
  /**
   * The model each harness is launched on when a task doesn't name one, keyed by
   * agent because "the default model" is meaningless across harnesses - a Claude id
   * is not a thing Codex can run.
   *
   * `null` means "don't pass `--model` at all", which is not the same as naming the
   * CLI's current default: it defers to whatever the operator configured in the
   * harness itself (`~/.claude/settings.json`, `~/.codex/config.toml`, `/model`), and
   * keeps following it when that changes. That is the shipped value, so installing
   * this feature changes nothing about how agents launch until it's set.
   */
  defaultModel: z
    .object({
      claude: ModelIdSchema.nullable().default(null),
      codex: ModelIdSchema.nullable().default(null),
      pi: ModelIdSchema.nullable().default(null),
      gemini: ModelIdSchema.nullable().default(null),
      factory: ModelIdSchema.nullable().default(null),
    })
    .prefault({ claude: null, codex: null, pi: null, gemini: null, factory: null }),
  /** Launch-time reasoning effort per harness; null leaves the harness in control. */
  defaultEffort: z
    .object({
      claude: harnessEffortSchema("claude").nullable().default(null),
      codex: harnessEffortSchema("codex").nullable().default(null),
      pi: harnessEffortSchema("pi").nullable().default(null),
      gemini: harnessEffortSchema("gemini").nullable().default(null),
      factory: harnessEffortSchema("factory").nullable().default(null),
    })
    .prefault({ claude: null, codex: null, pi: null, gemini: null, factory: null }),
  /**
   * How a dispatched session of each harness is DRIVEN: through a terminal pane, or
   * embedded through the harness's own programmatic interface.
   *
   * New installations use the Agent SDK for Claude and Codex. Pi has one too and still
   * ships terminal-backed - see `DEFAULT_HARNESSES_SESSION_RUNTIMES` for why that is a
   * decision rather than a gap. Scoped to dispatch like every other key in this blob: a
   * session an operator started themselves is pane-backed whatever this says, because we
   * do not own their pty.
   *
   * A stored value this build cannot read, or one naming a runtime the harness does not
   * offer, falls back to `"terminal"` and says so - see `resolveDispatchRuntime`. Read at
   * dispatch time, so a flip mid-batch reaches the next launch without a restart.
   */
  sessionRuntime: z
    .object({
      claude: StoredSessionRuntimeSchema.default(DEFAULT_HARNESSES_SESSION_RUNTIMES.claude),
      codex: StoredSessionRuntimeSchema.default(DEFAULT_HARNESSES_SESSION_RUNTIMES.codex),
      pi: StoredSessionRuntimeSchema.default(DEFAULT_HARNESSES_SESSION_RUNTIMES.pi),
      gemini: StoredSessionRuntimeSchema.default(DEFAULT_HARNESSES_SESSION_RUNTIMES.gemini),
      factory: StoredSessionRuntimeSchema.default(DEFAULT_HARNESSES_SESSION_RUNTIMES.factory),
    })
    .prefault(DEFAULT_HARNESSES_SESSION_RUNTIMES),
  /**
   * Which terminal backend each harness uses when its resolved runtime is Terminal.
   * Null preserves the existing automatic policy: multiplexers in registry order when any
   * are installed, otherwise terminal apps in registry order. An explicit id is exact and
   * never silently falls through to a different terminal.
   */
  terminalBackend: z
    .object({
      claude: StoredTerminalBackendSchema.default(null),
      codex: StoredTerminalBackendSchema.default(null),
      pi: StoredTerminalBackendSchema.default(null),
      gemini: StoredTerminalBackendSchema.default(null),
      factory: StoredTerminalBackendSchema.default(null),
    })
    .prefault(DEFAULT_HARNESSES_TERMINAL_BACKENDS),
  /**
   * What a dispatched task of each KIND runs as, when the task itself did not say.
   *
   * Additive with a default, so an untouched installation resolves exactly as it did
   * before this key existed, and a build that predates it simply ignores it and falls back
   * to `defaultModel` / `defaultEffort`. `TASK_KINDS` is append-only, so a key here can be
   * added but can never come to mean a different kind later.
   */
  kindDefaults: z.object(taskKindDefaultsShape).prefault({}),
  /**
   * The advisor each harness's dispatched sessions launch with, chosen by the model the
   * launch resolved. `overrides` is keyed by bare model id (`claude-opus-5-5`); a launch
   * whose model has no override, or that names no model at all, gets `default`.
   *
   * `null` is Inherit: nothing is rendered and the operator's own Claude settings decide,
   * which is the shipped value, so this key changes no launch until it is set. Only a harness
   * that declares `advisor` can hold anything else - the patch refuses the rest.
   *
   * Stored loosely for the reason `sessionRuntime` is: this blob is parsed on every dispatch,
   * so a choice a newer build wrote must not throw. `resolveLaunchAdvisor` narrows every read
   * through `supportsAdvisor`, and nothing may read these values raw.
   */
  advisor: z
    .object({
      claude: HarnessAdvisorDefaultsSchema,
      codex: HarnessAdvisorDefaultsSchema,
      pi: HarnessAdvisorDefaultsSchema,
      gemini: HarnessAdvisorDefaultsSchema,
      factory: HarnessAdvisorDefaultsSchema,
    })
    .prefault({}),
});
export type HarnessesConfig = z.infer<typeof HarnessesConfigSchema>;
/** One harness's stored advisor defaults, as read. */
export type HarnessAdvisorDefaults = HarnessesConfig["advisor"][AgentType];

/** Every harness on Inherit with no overrides - what an untouched installation holds. */
export function emptyHarnessAdvisorDefaults(): HarnessesConfig["advisor"] {
  return Object.fromEntries(
    AGENT_TYPES.map((agent) => [agent, { default: null, overrides: {} }]),
  ) as HarnessesConfig["advisor"];
}
/** One task kind's stored launch defaults, as read. */
export type TaskKindDefault = HarnessesConfig["kindDefaults"][HarnessLaunchedTaskKind];

/**
 * Every harness-launched kind inheriting everything - what an untouched installation holds.
 *
 * Exported so a fixture, and a panel rendering before the daemon has answered, describe the
 * unset state the same way the schema does rather than each spelling out a row set that
 * would go stale the moment a kind is added.
 */
export function emptyTaskKindDefaults(): HarnessesConfig["kindDefaults"] {
  return Object.fromEntries(
    HARNESS_LAUNCHED_TASK_KINDS.map((kind) => [kind, { agent: null, model: null, effort: null }]),
  ) as HarnessesConfig["kindDefaults"];
}

/**
 * Bounds for daemon-owned worktree policy. Kept beside the schemas so a later Settings
 * surface can display the same limits the daemon enforces rather than copying numbers.
 */
export const WORKTREES_CONFIG_LIMITS = {
  minSlots: 1,
  maxSlots: 128,
  maxRepositories: 256,
  maxCommonDirectoryBytes: 4096,
  maxSetupArgs: 32,
  maxSetupArgBytes: 4096,
  maxClaimSteps: 16,
  maxClaimStepVariables: 32,
  maxClaimVariableNameBytes: 128,
  maxClaimFingerprintPaths: 64,
  maxClaimFingerprintPathBytes: 1024,
  defaultClaimTimeoutMinutes: 10,
  maxClaimTimeoutMinutes: 240,
} as const;

const WorktreeSetupArgvSchema = z
  .array(z.string().min(1).max(WORKTREES_CONFIG_LIMITS.maxSetupArgBytes))
  .min(1)
  .max(WORKTREES_CONFIG_LIMITS.maxSetupArgs);

/**
 * Names a claim step may not ask for. `PATH` is the daemon's executable snapshot, and the
 * `MISSION_`/`FLEET_`/`HARNESS_` prefixes are the daemon's own configuration, its state-home
 * override and its admission token among them. A step that needs one of those is asking for the
 * daemon, not for a dependency install.
 */
const RESERVED_CLAIM_VARIABLE = /^(PATH|(MISSION|FLEET|HARNESS)_.*)$/;

export const WorktreeClaimVariableNameSchema = z
  .string()
  .min(1)
  .max(WORKTREES_CONFIG_LIMITS.maxClaimVariableNameBytes)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "a variable name is letters, digits and underscores")
  .refine((name) => !RESERVED_CLAIM_VARIABLE.test(name), "PATH and MISSION_/FLEET_/HARNESS_ names are reserved");

const reservedAgentVariables = new Set([
  ...Object.getOwnPropertyNames(Object.prototype), "WORK_UNIT_ID", "TMUX_PANE", "WEZTERM_PANE",
  "ITERM_SESSION_ID", "TERM_PROGRAM", "TRACEPARENT", "TRACESTATE", "RESIDENT_STATE_DIR",
  "GOCACHE", "CODEX_HOME", "CLAUDE_CODE_DISABLE_ADVISOR_TOOL", "ELECTRON_RUN_AS_NODE",
  // A Gemini launch's private home carries Mission's server and its standing instructions; an
  // agent environment that named it would replace that home with the operator's.
  "GEMINI_CLI_HOME",
]);

export const AgentEnvironmentConfigSchema = z.object({
  names: z.array(WorktreeClaimVariableNameSchema.refine((name) => !reservedAgentVariables.has(name),
    "This name is reserved by the session launcher")).max(32)
    .refine((names) => new Set(names).size === names.length, "Variable names must be unique"),
}).strict();

export const AgentEnvironmentSaveSchema = AgentEnvironmentConfigSchema.extend({
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});

/**
 * One glob matched against Git's repository-relative tree paths (`apps/web/package.json`).
 * Anything that cannot be such a path is refused rather than silently matching nothing: an
 * absolute path, a `.` or `..` segment, an empty segment, or a backslash.
 */
function repositoryRelativeGlob(glob: string): boolean {
  return !glob.startsWith("/") &&
    !glob.includes("\\") &&
    glob.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

const WorktreeClaimFingerprintPathSchema = z
  .string()
  .min(1)
  .max(WORKTREES_CONFIG_LIMITS.maxClaimFingerprintPathBytes)
  .refine(
    repositoryRelativeGlob,
    "a fingerprint path is a repository-relative glob, with no leading slash, empty, . or .. segment, or backslash",
  );

/**
 * A claim once carried `seed`, the paths a cold slot cloned copy-on-write from an idle sibling.
 * Seeding was removed, so a stored or backed-up claim that still names one is read without it
 * rather than refused by the strict schema below.
 */
function dropRetiredClaimSeed(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !("seed" in raw)) return raw;
  const { seed: _retired, ...rest } = raw as Record<string, unknown>;
  return rest;
}

const WorktreeClaimStepSchema = z
  .object({
    /** Operator-authored argv, never a shell string. */
    argv: WorktreeSetupArgvSchema,
    /** Variable NAMES this step receives on top of the scrubbed check base. Never values. */
    env: z
      .array(WorktreeClaimVariableNameSchema)
      .max(WORKTREES_CONFIG_LIMITS.maxClaimStepVariables)
      .refine((names) => new Set(names).size === names.length, "a step names each variable once")
      .default([]),
  })
  .strict();

/**
 * The pool's dependency claim: ordered steps run inside a task lease after reset or add and
 * setup, and before the final proof. Stored beside `setupArgv`, so settings backups capture it
 * with the rest of the repository override.
 */
export const WorktreeClaimSchema = z.preprocess(dropRetiredClaimSeed, z
  .object({
    steps: z.array(WorktreeClaimStepSchema).min(1).max(WORKTREES_CONFIG_LIMITS.maxClaimSteps),
    /** Covers the whole claim, every step together. */
    timeoutMinutes: z
      .number()
      .int()
      .min(1)
      .max(WORKTREES_CONFIG_LIMITS.maxClaimTimeoutMinutes)
      .default(WORKTREES_CONFIG_LIMITS.defaultClaimTimeoutMinutes),
    /** Repository-relative globs whose blob ids decide whether a slot's claim is current. */
    fingerprintPaths: z
      .array(WorktreeClaimFingerprintPathSchema)
      .max(WORKTREES_CONFIG_LIMITS.maxClaimFingerprintPaths)
      .default([]),
  })
  .strict());
export type WorktreeClaim = z.infer<typeof WorktreeClaimSchema>;

const WorktreePreservePathSchema = WorktreeClaimFingerprintPathSchema.refine(
  (glob) => !glob.includes("**") && !glob.includes("\0") && !glob.toLowerCase().split("/").includes(".git"),
  "Use one-level glob segments outside .git",
);
const MAX_WORKTREE_PRESERVE_PATHS = 64;
export const WorktreePreservePathsSchema = z.array(WorktreePreservePathSchema).max(MAX_WORKTREE_PRESERVE_PATHS);

const WorktreeRepositoryConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    maxSlots: z
      .number()
      .int()
      .min(WORKTREES_CONFIG_LIMITS.minSlots)
      .max(WORKTREES_CONFIG_LIMITS.maxSlots)
      .optional(),
    /** Operator-authored argv. It is never read from a repository-controlled file. */
    setupArgv: WorktreeSetupArgvSchema.optional(),
    // A retired setup review could store a merged list of up to twice the editable limit.
    preservePaths: z.array(WorktreePreservePathSchema).max(MAX_WORKTREE_PRESERVE_PATHS * 2).optional(),
    /** Retired setup review marker. Accepted from stored settings and backups, never read. */
    setupPreservationPending: z.literal(true).optional(),
    /** Operator-authored dependency claim. Also never read from the repository. */
    claim: WorktreeClaimSchema.optional(),
  })
  .strict();

const WorktreeRepositoryKeySchema = z
  .string()
  .min(1)
  .max(WORKTREES_CONFIG_LIMITS.maxCommonDirectoryBytes);

/**
 * The only policy authority for native worktrees. Operational pool/slot rows deliberately
 * do not repeat any of these values.
 */
const TaskRetentionDaysSchema = z.number().int().min(TASK_RETENTION_MIN_DAYS).max(TASK_RETENTION_MAX_DAYS);
/** Stamped on each verified recovery diff when it is published; edits apply to future diffs. */
const RecoveryDiffRetentionDaysSchema = z.number().int().min(RECOVERY_DIFF_RETENTION_MIN_DAYS).max(RECOVERY_DIFF_RETENTION_MAX_DAYS);

export const WorktreesConfigSchema = z
  .object({
    taskRetentionDays: TaskRetentionDaysSchema.default(TASK_RETENTION_DEFAULT_DAYS),
    /** Sweep mode, holding period and independent retention pause, gated together. */
    automaticCleanup: AutomaticCleanupConfigSchema.default({ mode: "on", holdDays: CLEANUP_HOLD_DEFAULT_DAYS, pauseRetention: false }),
    recoveryDiffRetentionDays: RecoveryDiffRetentionDaysSchema.default(RECOVERY_DIFF_RETENTION_DEFAULT_DAYS),
    enabled: z.boolean().default(true),
    maxSlots: z
      .number()
      .int()
      .min(WORKTREES_CONFIG_LIMITS.minSlots)
      .max(WORKTREES_CONFIG_LIMITS.maxSlots)
      .default(16),
    repositories: z.record(WorktreeRepositoryKeySchema, WorktreeRepositoryConfigSchema).default({}),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (Object.keys(value.repositories).length > WORKTREES_CONFIG_LIMITS.maxRepositories) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["repositories"],
        message: `at most ${WORKTREES_CONFIG_LIMITS.maxRepositories} repository overrides are allowed`,
      });
    }
  });
export type WorktreesConfig = z.infer<typeof WorktreesConfigSchema>;

const WorktreeRepositoryConfigPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    maxSlots: z
      .number()
      .int()
      .min(WORKTREES_CONFIG_LIMITS.minSlots)
      .max(WORKTREES_CONFIG_LIMITS.maxSlots)
      .optional(),
    /** Null removes an existing operator-authored setup command. */
    setupArgv: WorktreeSetupArgvSchema.nullable().optional(),
    preservePaths: WorktreePreservePathsSchema.optional(),
    /** Replaces the whole claim. Null removes it. */
    claim: WorktreeClaimSchema.nullable().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, "repository patch must change at least one field");

/** Partial update. A null repository value removes that repository's whole override. */
export const WorktreesConfigPatchSchema = z
  .object({
    taskRetentionDays: TaskRetentionDaysSchema.optional(),
    /** Merged field by field into the stored automatic cleanup settings. */
    automaticCleanup: AutomaticCleanupPatchSchema.optional(),
    recoveryDiffRetentionDays: RecoveryDiffRetentionDaysSchema.optional(),
    enabled: z.boolean().optional(),
    maxSlots: z
      .number()
      .int()
      .min(WORKTREES_CONFIG_LIMITS.minSlots)
      .max(WORKTREES_CONFIG_LIMITS.maxSlots)
      .optional(),
    // Counted before any entry is parsed, so an oversized patch is one issue, not one per key.
    repositories: boundedRecord(
      WorktreeRepositoryKeySchema,
      WorktreeRepositoryConfigPatchSchema.nullable(),
      WORKTREES_CONFIG_LIMITS.maxRepositories,
      `at most ${WORKTREES_CONFIG_LIMITS.maxRepositories} repository patches are allowed`,
    ).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, "worktrees patch must change at least one field");
export type WorktreesConfigPatch = z.infer<typeof WorktreesConfigPatchSchema>;

/** Loopback-only request used by `make session`; the daemon derives every destination. */
export const ManualWorktreeAcquireSchema = z
  .object({
    repositoryPath: z.string().min(1).max(4096),
    label: z.string().trim().min(1).max(160).optional(),
  })
  .strict();
export type ManualWorktreeAcquire = z.infer<typeof ManualWorktreeAcquireSchema>;

/** Return one exact manual lease by its unguessable durable identity. */
export const ManualWorktreeReturnSchema = z
  .object({
    leaseId: z.string().min(1).max(512),
  })
  .strict();
export type ManualWorktreeReturn = z.infer<typeof ManualWorktreeReturnSchema>;

const WorktreeStableIdSchema = z.string().min(1).max(128);
const WorktreeOwnerTargetSchema = z
  .object({
    kind: z.enum(["task", "check"]),
    id: WorktreeStableIdSchema,
    position: z.number().int().min(0).max(255).optional(),
  })
  .strict();

/** Closed, stable-id-only operation vocabulary for Settings > Worktrees. */
export const WorktreeActionRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("recover"), slotId: WorktreeStableIdSchema }).strict(),
  z.object({ action: z.literal("return"), slotId: WorktreeStableIdSchema }).strict(),
  z.object({ action: z.literal("rebuildLayer"), slotId: WorktreeStableIdSchema }).strict(),
  z
    .object({
      action: z.literal("prune"),
      poolId: WorktreeStableIdSchema,
      mode: z.enum(["safe", "rightSize"]),
    })
    .strict(),
  z.object({ action: z.literal("reconcile"), poolId: WorktreeStableIdSchema }).strict(),
  z
    .object({
      action: z.literal("destroy"),
      target: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("slot"), slotId: WorktreeStableIdSchema }).strict(),
        z
          .object({
            kind: z.literal("slots"),
            slotIds: z.array(WorktreeStableIdSchema).min(1).max(WORKTREE_INVENTORY_LIMITS.bulkSlots),
          })
          .strict(),
        z.object({ kind: z.literal("pool"), poolId: WorktreeStableIdSchema }).strict(),
      ]),
    })
    .strict(),
  z
    .object({ action: z.literal("legacyReturn"), owner: WorktreeOwnerTargetSchema })
    .strict(),
  // Settings > Storage's idle-cache budget: the exact idle slots its plan chose, across pools.
  z
    .object({
      action: z.literal("trimIdle"),
      slotIds: z.array(WorktreeStableIdSchema).min(1).max(WORKTREE_INVENTORY_LIMITS.bulkSlots),
    })
    .strict(),
  // Settings > Worktrees > Leftover checkouts: directories, registrations and pool folders no
  // owner holds. Each is named by its stable id, never by a path the browser supplies.
  z
    .object({
      action: z.literal("removeLeftovers"),
      entries: z
        .array(z.string().refine((id) => parseLeftoverCheckoutId(id) !== null, "not a leftover checkout id"))
        .min(1)
        .max(WORKTREE_INVENTORY_LIMITS.bulkSlots),
    })
    .strict(),
  z
    .object({
      action: z.literal("pruneRegistrations"),
      registrationIds: z.array(WorktreeStableIdSchema).min(1).max(WORKTREE_INVENTORY_LIMITS.bulkSlots),
    })
    .strict(),
  z.object({ action: z.literal("removeEmptyOrdinals"), poolId: WorktreeStableIdSchema }).strict(),
]);

export const WorktreeActionExecuteSchema = z
  .object({
    token: z.string().guid(),
    acknowledgements: z
      .array(
        z.enum([
          "dirty",
          "unlanded",
          "leased",
          "domain-owned",
          "occupied",
          "unknown-occupancy",
          "quarantined",
          "over-capacity",
          "legacy-unverifiable",
          "foreign",
          "unverifiable",
          "local-files",
        ]),
      )
      .max(16),
  })
  .strict();

export const OpenWorktreeSchema = z
  .object({ backend: z.enum(TERMINAL_BACKEND_IDS) })
  .strict();

/**
 * Stop the dependency claim running in a slot. `claimId` is the running claim's own id, as the
 * slot card and the task card were shown it, so a Stop can never land on a later claim in the
 * same slot.
 */
export const StopWorktreeClaimSchema = z
  .object({ claimId: z.string().min(1).max(128) })
  .strict();

/**
 * Partial update of the harnesses config from the dashboard.
 *
 * Spelled out rather than `HarnessesConfigSchema.partial()`, because `.partial()`
 * only reaches the top level: a partial per-agent map would parse under it, fill the
 * omitted agent from the inner `.default(null)`, and the merge in `setHarnessesConfig`
 * would then wipe a default the caller never mentioned. Here an omitted inner key stays
 * omitted, and the server merges per-agent.
 */
export const HarnessesConfigPatchSchema = z
  .object({
    autoModeOnDispatch: z.boolean().optional(),
    defaultModel: z
      .object({
        claude: ModelIdSchema.nullable().optional(),
        codex: ModelIdSchema.nullable().optional(),
        pi: ModelIdSchema.nullable().optional(),
        gemini: ModelIdSchema.nullable().optional(),
        // Factory pins are per interactive dispatch, not reusable settings defaults.
        factory: z.null().optional(),
      })
      .optional(),
    defaultEffort: z
      .object({
        claude: harnessEffortSchema("claude").nullable().optional(),
        codex: harnessEffortSchema("codex").nullable().optional(),
        pi: harnessEffortSchema("pi").nullable().optional(),
        gemini: harnessEffortSchema("gemini").nullable().optional(),
        factory: z.null().optional(),
      })
      .optional(),
    sessionRuntime: z
      .object({
        claude: SessionRuntimeSchema.optional(),
        codex: SessionRuntimeSchema.optional(),
        pi: SessionRuntimeSchema.optional(),
        gemini: SessionRuntimeSchema.optional(),
        factory: z.literal("sdk").optional(),
      })
      .optional(),
    terminalBackend: z
      .object({
        claude: TerminalBackendSchema.nullable().optional(),
        codex: TerminalBackendSchema.nullable().optional(),
        pi: TerminalBackendSchema.nullable().optional(),
        gemini: TerminalBackendSchema.nullable().optional(),
        factory: z.null().optional(),
      })
      .optional(),
    /**
     * Spelled out per kind for the reason the maps above are, and merged per KIND by
     * `setHarnessesConfig`: a panel that moved the `plan` row must not clear the `ship` row
     * it never showed. Within one row the fields merge too, so setting an effort cannot
     * blank the agent beside it.
     */
    kindDefaults: z.object(taskKindDefaultsPatchShape).strict().optional(),
    /** Merged per harness and then per model by `setHarnessesConfig`. */
    advisor: z
      .object({
        claude: HarnessAdvisorPatchSchema.optional(),
        codex: HarnessAdvisorPatchSchema.optional(),
        pi: HarnessAdvisorPatchSchema.optional(),
        gemini: HarnessAdvisorPatchSchema.optional(),
        factory: HarnessAdvisorPatchSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .refine((o) => Object.keys(o).length > 0, { message: "empty config update" })
  // Read off the capability, so a harness that gains an advisor is settable with no edit here.
  .refine(
    (o) =>
      AGENT_TYPES.every((agent) =>
        advisorPatchChoices(o.advisor?.[agent]).every((choice) => supportsAdvisor(agent, choice)),
      ),
    { path: ["advisor"], message: "this harness has no advisor to set" },
  );
export type HarnessesConfigPatch = z.infer<typeof HarnessesConfigPatchSchema>;

/**
 * What a harness's OWN configuration says about its advisor, which is what Inherit resolves
 * to. Read by the daemon from the operator's settings so the Harnesses panel can say whether
 * a dispatched session will actually consult one. Null for a harness with no advisor.
 */
export const AdvisorEnvironmentSchema = z.object({
  /** The advisor the operator's user settings name, as written there (`opus`), or null. */
  inherited: z.string().nullable(),
  /** Where `inherited` was read from, shown beside it. */
  source: z.string(),
  /**
   * Why no advisor can run in a dispatched session whatever is chosen, as one sentence, or
   * null. An Off choice needs no reason; this is for a pin that will not take effect.
   */
  blocked: z.string().nullable(),
});
export type AdvisorEnvironment = z.infer<typeof AdvisorEnvironmentSchema>;
export const HarnessAdvisorEnvironmentsSchema = z.object({
  claude: AdvisorEnvironmentSchema.nullable(),
  codex: AdvisorEnvironmentSchema.nullable(),
  pi: AdvisorEnvironmentSchema.nullable(),
  gemini: AdvisorEnvironmentSchema.nullable(),
  factory: z.null().optional(),
});
export type HarnessAdvisorEnvironments = z.infer<typeof HarnessAdvisorEnvironmentsSchema>;

/**
 * One stored per-multiplexer terminal preference. Loose for the reason
 * `StoredTerminalBackendSchema` is, and that reason is load-bearing here: a newer build's
 * emulator id has to PARSE so the Setup row can report that it ignored a preference it does
 * not recognise. A strict stored schema would reject that value before
 * `resolveEmulatorBackend` ever saw it, which is the same as losing it.
 */
const StoredEmulatorBackendSchema = z.string().nullable();

/** What the dashboard may set. Strict, and emulators only: a multiplexer is not an answer. */
const EmulatorBackendSchema = z.enum(EMULATOR_IDS);

/**
 * Which terminal app each multiplexer's sessions open in, spelled out per multiplexer so
 * this object stays exhaustive over `MULTIPLEXER_IDS`.
 *
 * The `satisfies` is what enforces that: adding a multiplexer fails typecheck here rather
 * than silently producing a backend with no preference and no control.
 */
const multiplexerTerminalShape = {
  tmux: StoredEmulatorBackendSchema.default(null),
  herdr: StoredEmulatorBackendSchema.default(null),
  "herdr-app": StoredEmulatorBackendSchema.default(null),
  cmux: StoredEmulatorBackendSchema.default(null),
} satisfies Record<MultiplexerId, z.ZodTypeAny>;

const multiplexerTerminalPatchShape = {
  tmux: EmulatorBackendSchema.nullable().optional(),
  herdr: EmulatorBackendSchema.nullable().optional(),
  "herdr-app": EmulatorBackendSchema.nullable().optional(),
  cmux: EmulatorBackendSchema.nullable().optional(),
} satisfies Record<MultiplexerId, z.ZodTypeAny>;

/** An untouched installation leaves every multiplexer on Automatic. */
export const DEFAULT_MULTIPLEXER_TERMINALS = {
  tmux: null,
  herdr: null,
  "herdr-app": null,
  cmux: null,
} as const satisfies Record<MultiplexerId, EmulatorId | null>;

/**
 * The "Terminals" settings blob: terminal settings. What a multiplexer's sessions open in,
 * and whether discovery shows sessions Mission Control did not start (workers in an observed
 * pipeline worktree are shown either way).
 *
 * Deliberately NOT part of `HarnessesConfig`, which answers a different question with a
 * different key. That object says which backend hosts a DISPATCHED session, keyed per agent
 * and admitting multiplexers. This one says which terminal app puts a window in front of a
 * human when they Focus a session already living in a multiplexer, keyed per multiplexer and
 * admitting terminal apps only.
 *
 * `null` is Automatic and preserves the existing registry-order walk exactly.
 */
export const TerminalsConfigSchema = z.object({
  multiplexerTerminal: z
    .object(multiplexerTerminalShape)
    // Unknown KEYS pass through, for the reason the values are loose: a newer build that
    // adds a multiplexer writes a row this one has never heard of, and a plain object would
    // strip it on parse - so the next write from here would delete a preference the operator
    // set, silently, just by visiting the panel. The patch schema stays `.strict()`, so this
    // build still cannot create one.
    .catchall(StoredEmulatorBackendSchema)
    .prefault(DEFAULT_MULTIPLEXER_TERMINALS),
  /**
   * Show Claude, Codex, and Pi sessions started outside Mission Control, which passive
   * discovery would otherwise skip (`Registry.discoveryAdmission`). Off for every install,
   * upgrades included: a stored blob or settings snapshot without the key parses as off.
   */
  externalSessions: z.boolean().default(false),
});
export type TerminalsConfig = z.infer<typeof TerminalsConfigSchema>;

/**
 * One panel edit. Every key optional, merged per multiplexer by `setTerminalsConfig`, so
 * setting tmux's terminal cannot blank Herdr's.
 *
 * Refused at BOTH levels, because with one nested map an outer count is not the same
 * question. `{}` and `{ multiplexerTerminal: {} }` are the same no-op write, and the outer
 * refusal sees one key in the second and lets it through to the merge and a `setAppConfig`
 * that stores what was already there. A write that changed nothing must not answer 200.
 */
export const TerminalsConfigPatchSchema = z
  .object({
    multiplexerTerminal: z
      .object(multiplexerTerminalPatchShape)
      .strict()
      .refine((o) => Object.keys(o).length > 0, {
        message: "empty multiplexer terminal update",
      })
      .optional(),
    externalSessions: z.boolean().optional(),
  })
  .strict()
  .refine((o) => Object.keys(o).length > 0, { message: "empty config update" });
export type TerminalsConfigPatch = z.infer<typeof TerminalsConfigPatchSchema>;

/**
 * The whole set of configured task sources, as the panel sends it back.
 *
 * A whole-list PUT rather than a per-source PATCH, and the reason is the one that makes
 * `repoAllowlist` a list too: adding, editing and removing a source are the same edit to
 * the same panel, and a partial protocol would need a third verb for "remove" plus an
 * id-not-found refusal that the list shape answers for free. The list is small, bounded
 * by the schema, and edited by exactly one surface.
 *
 * Every element goes through `TaskSourceInstanceSchema`, which validates each kind's own
 * config blob - so a source that could never sweep is refused here rather than failing
 * quietly on a background tick nobody is watching.
 */
export const TaskSourcesConfigPatchSchema = TaskSourcesConfigSchema;
export const TaskSourcesUpdateSchema = TaskSourcesConfigSchema.extend({ revision: z.string().max(80) });
export type TaskSourcesConfigPatch = z.infer<typeof TaskSourcesConfigPatchSchema>;

/**
 * Which of a source's stalled write-backs the operator is putting back in the queue.
 *
 * Two states rather than one flag over "everything that is not delivered", because the
 * two they separate are not comparable. A `failed` row is proof that nothing was written,
 * so retrying it costs nothing. An `unknown` row may ALREADY have commented on somebody's
 * issue or closed it, so retrying one can duplicate a comment or re-close an item a human
 * deliberately reopened - and that is a call only somebody who has gone and looked
 * upstream can make.
 *
 * Defaulting to `false` is what makes the safe request the one you get by asking for
 * nothing, so the panel's plain **Retry** and its separate include-unknown control are the
 * same route with the assertion made explicitly or not made at all.
 */
export const TaskSourceWritebackRetrySchema = z.object({
  includeUnknown: z.boolean().default(false),
});
export type TaskSourceWritebackRetry = z.infer<typeof TaskSourceWritebackRetrySchema>;

/**
 * Which repositories an external SDLC engine may be observed in, as the panel sends it back.
 *
 * A whole-object PUT for `TaskSourcesConfigPatchSchema`'s reason: adding a repository,
 * enabling one and removing one are the same edit to the same panel, and the list is small
 * and bounded by its schema. The master switch rides the same write because a panel that
 * could save one without the other would let a browser hold a picture in which the master
 * is off and a repository is on, which is not a state the daemon can be in.
 * Existing callers may include an explicit Engineer runtime in a full replacement.
 */
export const PipelinesConfigPatchSchema = PipelinesConfigSchema.extend({
  launchRuntime: PipelinesConfigSchema.shape.launchRuntime.unwrap().optional(),
});
export type PipelinesConfigPatch = z.infer<typeof PipelinesConfigPatchSchema>;

/** A runtime-only edit has no authority over observation or Foreman consent. */
export const PipelineRuntimePatchSchema = z.strictObject({
  launchRuntime: PipelinesConfigSchema.shape.launchRuntime.unwrap(),
});

/** Register one canonical repository with its provider. Observation consent is a later write. */
export const PipelineRepoRegistrationSchema = z.object({
  provider: z.enum(PIPELINE_PROVIDER_IDS),
  repoRoot: z.string().min(1),
});
export type PipelineRepoRegistrationBody = z.infer<typeof PipelineRepoRegistrationSchema>;

/**
 * Open one provider-owned interactive installer in a selected hosted terminal.
 *
 * Strict on purpose. The browser selects three typed facts and nothing else; argv, shell
 * text, flags, environment, cwd, and title are composed and reverified by the daemon.
 */
export const PipelineInstallerLaunchSchema = z
  .object({
    provider: z.enum(PIPELINE_PROVIDER_IDS),
    checkout: z.string().min(1).max(4096),
    backend: z.enum(TERMINAL_BACKEND_IDS),
  })
  .strict();
export type PipelineInstallerLaunchBody = z.infer<typeof PipelineInstallerLaunchSchema>;

/**
 * Open one catalog-owned setup remedy in a selected visible terminal.
 *
 * Strict on purpose. The browser identifies the dependency and terminal, and nothing else.
 * The daemon resolves any provider checkout and owns argv, shell text, cwd, environment, and
 * the window title.
 */
export const SetupTerminalInstallerLaunchSchema = z
  .object({
    id: z.enum(SETUP_DEPENDENCY_IDS),
    backend: z.enum(TERMINAL_BACKEND_IDS),
  })
  .strict();
export type SetupTerminalInstallerLaunchBody = z.infer<typeof SetupTerminalInstallerLaunchSchema>;
export const SetupInstallerLaunchSchema = z.union([
  SetupTerminalInstallerLaunchSchema,
  z.object({ id: z.literal("pi-integration") }).strict(),
]);
export type SetupInstallerLaunchBody = z.infer<typeof SetupInstallerLaunchSchema>;

/**
 * Start one local background service a Setup row offered to start.
 *
 * Strict, and narrower than its installer sibling: there is no terminal to choose, because
 * nothing here opens a window. The service id is the whole request, and `server/setup/service.ts`
 * owns the only way each one is started.
 */
export const SetupServiceStartSchema = z
  .object({ service: z.enum(SETUP_SERVICE_IDS) })
  .strict();
export type SetupServiceStartBody = z.infer<typeof SetupServiceStartSchema>;

/**
 * One control verb aimed at an external SDLC engine, and one request for a hosted terminal.
 *
 * Aliased here rather than defined here for `PipelinesConfigPatchSchema`'s reason: the cross-
 * field rules they carry are derived from `PIPELINE_ACTION_INFO`, which lives beside the verbs
 * it describes, and a copy of those rules in this file would be a second answer to "does this
 * verb name a feature".
 */
export const PipelineActionSchema = PipelineActionRequestSchema;
export type PipelineActionBody = z.infer<typeof PipelineActionSchema>;
export const PipelineConsoleSchema = PipelineConsoleRequestSchema;
export type PipelineConsoleBody = z.infer<typeof PipelineConsoleSchema>;

// ---- dashboard UI preferences ----

/**
 * Which arrangement the dashboard is in. Lives here rather than in `src/web/lib/layout.ts`
 * so the set of valid modes has ONE definition: the daemon validates a stored layout
 * against the same list the render switch branches on. The labels and descriptions stay
 * in the web lib - the daemon has no use for prose it never shows.
 */
export const LAYOUT_MODES = ["console", "board"] as const;
export const LayoutModeSchema = z.enum(LAYOUT_MODES);
/** Derived from the array, not from the schema, so reading it costs the web no zod. */
export type LayoutMode = (typeof LAYOUT_MODES)[number];

/**
 * Where live residents are drawn. `drawer` keeps them off the Board columns and the Console
 * rail, in the Residents drawer on the right edge; `fleet` is the earlier placement, where a
 * resident is a fleet session with its marker. One list, read by the daemon's validation and by
 * the placement predicate in `src/web/lib/resident-placement.ts`.
 */
export const RESIDENT_PLACEMENTS = ["drawer", "fleet"] as const;
export const ResidentPlacementSchema = z.enum(RESIDENT_PLACEMENTS);
export type ResidentPlacement = (typeof RESIDENT_PLACEMENTS)[number];

/**
 * Where the Board draws idle blocked sessions: sessions with a durable blocker that are idle or
 * unconfirmed. `needs-you` gives them a lane under Needs you, `idle` a red frame at the top of
 * Idle, and `column` a Blocked column of their own between Needs you and Working. One ordering
 * (`src/web/lib/fleet-order.ts`) produces the blocked group; this only decides where it is drawn,
 * so the Console rail, the arrow keys and the ⌘-numbers follow it without a second order.
 *
 * Later builds may append choices. The stored field reads an unknown one as the default, so a
 * downgrade still opens, while the patch schema refuses one.
 */
export const BLOCKED_PLACEMENTS = ["needs-you", "idle", "column"] as const;
export const BlockedPlacementSchema = z.enum(BLOCKED_PLACEMENTS);
export type BlockedPlacement = (typeof BLOCKED_PLACEMENTS)[number];

/**
 * How one session's Conversation is DRAWN - the same rows, read two ways.
 *
 * `chat` is the shipped log: role bylines, bubbles, tool chips. `terminal` is the Native
 * PTY reading (`docs/plans/conversation-native-pty/plan.md`): human turns as prompt
 * lines, agent turns as stdout under a speaker header, tool runs folded into disclosure
 * records, inside a titlebar/status-line frame.
 *
 * A named set rather than a boolean, and here beside `LAYOUT_MODES` for the same reason:
 * the daemon validates a stored value against the one list the render switch branches on.
 * The conversation study drew three concepts and this is the second to ship, so a
 * `terminalConversation: boolean` would have to be renamed the first time a third reading
 * arrives - and this key is persisted on operators' machines.
 */
export const CONVERSATION_VIEWS = ["chat", "terminal"] as const;
export const ConversationViewSchema = z.enum(CONVERSATION_VIEWS);
/** Derived from the array, not from the schema, so reading it costs the web no zod. */
export type ConversationView = (typeof CONVERSATION_VIEWS)[number];

/**
 * How much the Line strip SAYS - the same six stages, at two densities.
 *
 * `expanded` is the two-line strip: glyph, name, count and a sentence per stage.
 * `condensed` drops the sentences and the wires for a single row of inline segments,
 * which measures 38.5px against expanded's 86px in the console layout. The strip is
 * `flex: none` inside a `height: 100dvh` shell that does not scroll, so those 47.5px go
 * straight to the conversation pane underneath it
 * (`docs/plans/line-collapse/plan.md`).
 *
 * A named set rather than a boolean, and here beside `CONVERSATION_VIEWS` for that key's
 * reason exactly: the study drew a third `hidden` density - zero height, with a 3px
 * segmented attention hairline in its place - and it was held in reserve rather than
 * rejected. A `lineCollapsed: boolean` would have to be RENAMED the day it arrives, and
 * this key is persisted on operators' machines. Adding a member to this list is free;
 * renaming a stored key is not.
 *
 * "Free" for the build that adds it, but not for the builds before it: `getUiConfig` parses
 * the whole stored record, and an older daemon's `.default()` covers a MISSING value only,
 * so a member it has never heard of fails every UI preference at once. That is why switching
 * the Line off is NOT a third member here but its own key, `lineHidden` - an older daemon
 * strips a key it does not know and draws the strip, which is the right way to fail.
 */
export const LINE_DENSITIES = ["expanded", "condensed"] as const;
export const LineDensitySchema = z.enum(LINE_DENSITIES);
/** Derived from the array, not from the schema, so reading it costs the web no zod. */
export type LineDensity = (typeof LINE_DENSITIES)[number];

/**
 * Which skin paints the dashboard. The registry, its append-only rule and the reason a stored
 * id is never renamed live in `./skins.ts`; this is only the validator over its ids.
 */
export const SkinIdSchema = z.enum(SKIN_IDS);

/**
 * How the console's conversation header marks a task session's kind (`TaskKindMark`).
 *
 * Every kind is marked, `ship` included, because a kind printed only when it is not the
 * default left the most common kind printed nowhere. `badge` leads the session's name, which
 * is read in the same glance as the name and costs the header no height; the other three are
 * the alternatives the operator weighed (`docs/plans/task-kind-visibility/mockups.html`), and
 * `off` draws nothing.
 *
 * Persisted on operators' machines, so append-only: a member may be added, never renamed.
 * The order is the picker's order, and the default is not necessarily first.
 */
export const TASK_KIND_HEADER_STYLES = ["badge", "eyebrow", "tile", "tabs", "off"] as const;
export const TaskKindHeaderStyleSchema = z.enum(TASK_KIND_HEADER_STYLES);
export type TaskKindHeaderStyle = (typeof TASK_KIND_HEADER_STYLES)[number];

/**
 * How a Board card marks its task's kind (`TaskKindMark`). `tab` sits on the card's top
 * border like a folder tab, so it takes no row inside the card and no width from the name.
 * Append-only for the reason `TASK_KIND_HEADER_STYLES` is.
 */
export const TASK_KIND_CARD_STYLES = ["tab", "chip", "band", "medallion", "off"] as const;
export const TaskKindCardStyleSchema = z.enum(TASK_KIND_CARD_STYLES);
export type TaskKindCardStyle = (typeof TASK_KIND_CARD_STYLES)[number];

/**
 * How a session shows the sub-agents it launched in the background, on its board card and in
 * its conversation together: `nested` hangs sub-cards beneath the card and docks a Background
 * agents tray above the reply box; `chip` puts one chip in the card's flags that opens the
 * agent list, and gives the conversation rail an Agents tab. One value covers both halves,
 * because each was decided as a pair (`docs/plans/background-subagent-visibility/plan.md`).
 *
 * There is no `off`: the decision was one treatment or the other. Persisted on operators'
 * machines, so append-only for the reason `TASK_KIND_HEADER_STYLES` is. The order is the
 * picker's order.
 */
export const BACKGROUND_AGENTS_STYLES = ["nested", "chip"] as const;
export const BackgroundAgentsStyleSchema = z.enum(BACKGROUND_AGENTS_STYLES);
export type BackgroundAgentsStyle = (typeof BACKGROUND_AGENTS_STYLES)[number];

/**
 * How a session's call sign is drawn on its Board card while Always-on is listening or the
 * Push-to-talk shortcut is held, when the card keeps the session's title
 * (`docs/voice.md#call-signs-on-cards`): a muted line under the title, a pill after it, a chip
 * before it, a tab on the card's top border, or not at all. `off` hides the element only: the
 * call sign stays saved and voice still routes to it. Persisted on operators' machines, so
 * append-only for the reason `TASK_KIND_HEADER_STYLES` is. The order is the
 * picker's order.
 */
export const CALL_SIGN_CARD_STYLES = ["subtitle", "badge", "chip", "tab", "off"] as const;
export const CallSignCardStyleSchema = z.enum(CALL_SIGN_CARD_STYLES);
export type CallSignCardStyle = (typeof CALL_SIGN_CARD_STYLES)[number];

/**
 * Resident name with call sign styles (`docs/residents.md`). Persisted on operators' machines, so
 * append-only for the reason `TASK_KIND_HEADER_STYLES` is. The order is the panel's order, and
 * the one a stored list is kept in.
 */
export const RESIDENT_CARD_NAME_STYLES = ["subtitle", "chip"] as const;
export const ResidentCardNameStyleSchema = z.enum(RESIDENT_CARD_NAME_STYLES);
export type ResidentCardNameStyle = (typeof RESIDENT_CARD_NAME_STYLES)[number];

export function residentCardNameStylesOf(list: readonly unknown[]): ResidentCardNameStyle[] {
  return RESIDENT_CARD_NAME_STYLES.filter((style) => list.includes(style));
}

/**
 * The operator's dashboard preferences: layout, rebound chords, alert delivery, and
 * whether messages render as markdown. A schema-validated blob over the `app_config` KV,
 * exactly like ForemanConfig/SkillsConfig/HarnessesConfig, so a new key needs no migration.
 *
 * ONE key rather than four, unlike the settings sections above, and the difference is
 * server-side behaviour: skills writes symlinks, cost rewrites `~/.claude/settings.json`,
 * foreman drives a worker. These four are pure display preferences the daemon only stores,
 * so splitting them would buy four routes and four polls and nothing else.
 *
 * They lived in `localStorage` until the Mission Control rename reset all four at once -
 * that store is keyed by ORIGIN and by Electron profile, and both moved (see
 * `docs/plans/ui-settings-to-daemon/plan.md`). The daemon is the per-machine store these
 * always wanted; `localStorage` is now a disposable first-paint cache in `lib/uiCache.ts`.
 */
/**
 * The shipped preferences, as a PLAIN object - the one definition, which the schema
 * below reads its `.default()`s from.
 *
 * Plain rather than derived from the schema (`UiConfigSchema.parse({})`) because the web
 * needs these synchronously, before any fetch, to paint on a cold cache - and reading them
 * must not be what pulls zod into the web bundle. Everything the web takes from THIS module
 * tree-shakes to a constant. Keep it that way.
 *
 * This comment used to claim zod was absent from `dist/web`, and that has not been true for
 * a while: `@shared/task-source.ts` exports `TASK_SOURCE_KIND_INFO` with a `configSchema`
 * per kind, and `DispatchModal` imports it as a value, so the whole library lands in the
 * bundle (`grep -c ZodError dist/web/assets/index-*.js` says 2, at this commit and at the
 * one before it). Corrected rather than deleted, because the rule it was defending is still
 * the right rule and the breach is a defect to fix, not a licence to add a second one.
 */
/**
 * What a build changed about which display items ship hidden, one rung per build.
 *
 * A rung either HIDES ids - the ordinary case, an item introduced switched off - or SHOWS ids
 * a rung below it hid, which is how a ships-hidden item is later changed to ship on. A
 * `show` rung removes its ids from every record it runs on, once. A stored list cannot tell
 * an id the ladder hid from one the operator unchecked, so a `show` rung also turns an
 * operator's explicit off back on - append one only when that is decided, as it was for the
 * working marks (see the rung itself). A choice made after the rung has run sticks.
 */
export type DisplayItemSeed =
  | { readonly hide: readonly string[] }
  | { readonly show: readonly string[] };

/**
 * Changes to which display items ship hidden, in the order the builds that made them shipped.
 *
 * `UI_CONFIG_DEFAULTS.hiddenDisplayItems` below is NOT sufficient on its own, and that is
 * the defect this ladder exists to fix rather than a subtlety to remember. A stored
 * `hiddenDisplayItems` is returned VERBATIM - the whole point of the field is that it is the
 * operator's list, and merging a default into it would make un-hiding an item impossible.
 * So the default reaches a record that stored no list at all, which is a fresh profile and
 * nobody else: an operator who has ever unchecked one card item carries, say, `["cost"]`,
 * which cannot mention an id that did not exist when they wrote it. Left at the default
 * alone, a ships-hidden item is hidden for new profiles and ON for everyone who ever
 * touched this panel - the opposite of what "ships off" means, and invisible in any test
 * that starts from an empty store.
 *
 * Each entry is one build's worth of change, and `hiddenDisplayItemsSeed` records how many
 * entries a record has been given. `seedHiddenDisplayItems` applies the rest, in order,
 * exactly once and then stops, so checking or unchecking the box afterwards sticks. The
 * marker is a count, so entries are append-only: never remove, edit or reorder one, even to
 * reverse it - append a rung that does.
 *
 * `worktree` is deliberately NOT here - it is in `PRE_SEED_HIDDEN_DISPLAY_ITEMS` below, for
 * the reason given there. This ladder is for items introduced from the marker on, and
 * `workflowDetails` is the first.
 *
 * ADDING ONE: append an entry, and that is the whole job. A fresh profile's default list is
 * COMPOSED from this ladder (see `UI_CONFIG_DEFAULTS.hiddenDisplayItems`), so a new id is
 * hidden (or shown) for new profiles and seeded into existing ones from the same line. The
 * two used to be separate literals, which meant an id added here and forgotten there shipped
 * hidden on upgrade and SHOWN on a fresh profile - the same class of bug this ladder exists
 * to prevent, deferred one item. `test/board-card-items.test.ts` fails if the composition is
 * unpicked.
 */
export const DISPLAY_ITEM_SEEDS: readonly DisplayItemSeed[] = [
  { hide: ["workflowDetails"] },
  // The conversation's working marks, introduced switched off...
  { hide: ["workingPinned", "workingProgressBar"] },
  // ...and switched on by request one build later: the pinned row and the reply box bar are
  // how a working session reads at a glance, and off they were a setting nobody found. The
  // rung above stays, because records have already counted it.
  //
  // This does override an operator who unchecked either mark while the rung above was
  // current, and the operator decided that explicitly (2026-09-28) when asked whether to
  // preserve such choices or turn both marks on everywhere. A stored list cannot tell that
  // choice from the ships-off default, and the rung above never reached a release (v1.25.0
  // predates it), so the only records holding it ran `main` in the days between the two -
  // among them the operator who asked for the marks on, whose own install must get them.
  // Unchecking either mark after this rung has run sticks like any other choice.
  { show: ["workingPinned", "workingProgressBar"] },
  // Hide the permission/auto mode indicator by default on both board cards (`mode`) and the
  // conversation header (`detailMode`). Auto mode is the default across supported harnesses,
  // so showing the mode badge everywhere by default adds noise; operators who want to inspect
  // or change a session's permission mode from the card or conversation header can re-enable
  // either item in Settings > Display, and this rung will not run again once counted.
  { hide: ["mode", "detailMode"] },
];

/**
 * Ids that shipped hidden BEFORE the seed marker existed, and are therefore never seeded.
 *
 * Separate from the ladder rather than its first entry, because the two are different
 * promises. A ladder entry says "add this to every stored list, once". This says "hide this
 * on a fresh profile and touch nobody else": `worktree` shipped before there was any marker
 * to record having seeded it, so an absent id here cannot be told apart from one an operator
 * switched on deliberately - and seeding it now would take away a cell somebody chose to
 * keep. Nothing should be added here; new ships-hidden items belong on the ladder.
 */
const PRE_SEED_HIDDEN_DISPLAY_ITEMS: readonly string[] = ["worktree"];

/** A hidden list with the given rungs applied in order. Never duplicates an id. */
function applyDisplayItemSeeds(
  list: readonly string[],
  seeds: readonly DisplayItemSeed[],
): string[] {
  let next = [...list];
  for (const seed of seeds) {
    next = "hide" in seed
      ? [...next, ...seed.hide.filter((id) => !next.includes(id))]
      : next.filter((id) => !seed.show.includes(id));
  }
  return next;
}

/**
 * Give a stored UI record any ladder rungs it has not been given yet.
 *
 * Takes and returns the RAW record rather than a parsed `UiConfig`, so it can run before
 * schema defaults are applied - which is what lets absence of the seed marker mean "written
 * by a build that did not have one". Returns the input unchanged when there is nothing to
 * do, so the caller can persist on identity and write once rather than on every read.
 *
 * Shared, and called from both sides on purpose: `server/ui-config.ts` for the durable
 * record, and `web/lib/uiCache.ts` for the `localStorage` copy the first paint reads. One
 * without the other is a visible flash of the item switched on before hydration corrects it.
 */
export function seedHiddenDisplayItems(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const stored = raw as Record<string, unknown>;
  const seeded = typeof stored.hiddenDisplayItemsSeed === "number"
    ? stored.hiddenDisplayItemsSeed
    : 0;
  if (seeded >= DISPLAY_ITEM_SEEDS.length) return raw;
  // A record with no list of its own starts from the schema default, which already carries
  // the whole ladder, so the owed rungs change nothing in it. It still takes the marker, so
  // it never migrates again.
  const list = Array.isArray(stored.hiddenDisplayItems)
    ? stored.hiddenDisplayItems.filter((id): id is string => typeof id === "string")
    : [...UI_CONFIG_DEFAULTS.hiddenDisplayItems];
  return {
    ...stored,
    hiddenDisplayItems: applyDisplayItemSeeds(list, DISPLAY_ITEM_SEEDS.slice(seeded)),
    hiddenDisplayItemsSeed: DISPLAY_ITEM_SEEDS.length,
  };
}

/**
 * Disable the Line once for existing profiles upgrading from builds where it shipped enabled.
 *
 * Takes and returns the RAW stored record so absence of `lineHiddenDefaultApplied: true`
 * identifies a pre-upgrade record before schema defaults run. Returns the input unchanged
 * once the marker is set, so callers persist on identity and a user who re-enables the Line
 * afterwards keeps that choice. Preserves `lineDensity` so switching the Line back on
 * restores their previous density cleanly.
 *
 * Shared between `server/ui-config.ts` (durable store) and `web/lib/uiCache.ts` (first-paint
 * cache) so an upgrading browser never flashes the strip before hydration lands.
 */
export function seedLineHiddenDefault(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const stored = raw as Record<string, unknown>;
  if (stored.lineHiddenDefaultApplied === true) return raw;
  return {
    ...stored,
    lineHidden: true,
    lineHiddenDefaultApplied: true,
  };
}

const PRIOR_WORKFLOW_STALL_DEFAULT_MINUTES = 15;

/**
 * Raise a saved prior default of 15 minutes in `inbox.workflowRuns.stallMinutes` to the
 * shipped 30-minute default once on upgrade, while preserving every other chosen value and
 * letting an operator explicitly choose 15 again afterwards.
 *
 * Takes and returns the RAW stored record so absence of `workflowStallDefaultApplied: true`
 * identifies a pre-upgrade record before schema defaults run. Shared between
 * `server/ui-config.ts` and `web/lib/uiCache.ts` so the first paint and the daemon agree.
 */
export function seedWorkflowStallDefault(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const stored = raw as Record<string, unknown>;
  if (stored.workflowStallDefaultApplied === true) return raw;
  const inbox = typeof stored.inbox === "object" && stored.inbox !== null && !Array.isArray(stored.inbox)
    ? stored.inbox as Record<string, unknown>
    : null;
  const workflowRuns = inbox && typeof inbox.workflowRuns === "object" && inbox.workflowRuns !== null && !Array.isArray(inbox.workflowRuns)
    ? inbox.workflowRuns as Record<string, unknown>
    : null;
  const migratedInbox = workflowRuns?.stallMinutes === PRIOR_WORKFLOW_STALL_DEFAULT_MINUTES
    ? {
        ...inbox,
        workflowRuns: { ...workflowRuns, stallMinutes: WORKFLOW_STALL_DEFAULT_MINUTES },
      }
    : undefined;
  return {
    ...stored,
    ...(migratedInbox ? { inbox: migratedInbox } : {}),
    workflowStallDefaultApplied: true,
  };
}

/**
 * Tours the startup tour picker features once to a profile that existed before they shipped.
 *
 * Append-only, oldest first: every id is a web `TourId`, and `src/web/tour/announcements.ts`
 * holds this list to that union. A fresh profile is born having seen all of them - nothing in
 * the catalog is news to someone opening it for the first time - so `announcedTours` defaults to
 * this whole list, while the daemon gives a record stored before that key existed an empty one.
 * That absence is the "upgraded" signal, exactly as it is for `hiddenDisplayItemsSeed`.
 */
export const ANNOUNCED_TOURS = ["residents", "voice-practice"] as const;

export const OPERATOR_NAME_MAX = 80;
export const OperatorNameSchema = z.string().trim().min(1).max(OPERATOR_NAME_MAX)
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}<>]+$/u, "Enter a single line without angle brackets.");
export const NamePromptAnswerSchema = z.union([
  z.strictObject({ operatorName: OperatorNameSchema }),
  z.strictObject({ namePromptSeen: z.literal(true) }),
]);
export type NamePromptAnswer = z.infer<typeof NamePromptAnswerSchema>;

export const UI_CONFIG_DEFAULTS = {
  /**
   * Board, which is the product's intended first view. Retiring Cards (#706) moved this to
   * Console by accident, and fresh installs opened in Console from then on.
   *
   * Only a profile that never stored a layout reads this. Any write to `app_config.ui`
   * persists the whole parsed blob, so an install that has saved any preference keeps the
   * layout it already had, including a Console it was handed by the old default.
   */
  layout: "board",
  /**
   * The drawer, for a fresh install and for every install that never stored a choice -
   * including one upgrading from a build that only had the fleet placement.
   */
  residentPlacement: "drawer",
  /** The drawer floats over the page until someone pins it as a column. */
  residentDrawerPinned: false,
  /** A lane under Needs you, the placement confirmed in review of the blocker plan. */
  blockedPlacement: "needs-you",
  /** The At the top of Idle frame starts open: a blocked session is never folded away unasked. */
  blockedFrameCollapsed: false,
  conversationView: "terminal",
  /**
   * Condensed, which CHANGES what an existing operator sees on upgrade - and is the
   * decided default rather than the cautious one.
   *
   * Defaulting to `expanded` would have been the no-op, and it frees nobody anything
   * until they find the control. The strip's whole reading survives condensing: every
   * count, every tone, every drawer, and the one sentence that is ever load-bearing
   * ("N needs you") is promoted onto the row. What it costs is the per-stage prose,
   * which is a hover or a click away. That trade was put to the operator and taken.
   */
  lineDensity: "condensed",
  /** The Line ships Disabled. `false` shows it (Display > Top bar > The Line > Condensed / Expanded). */
  lineHidden: true,
  /**
   * One-time upgrade marker recording that the Line-disabled default has been applied.
   * Fresh profiles are born with this `true`; existing records missing it have `lineHidden`
   * switched to `true` once on first read (preserving `lineDensity`) so re-enabling the Line
   * afterwards persists.
   */
  lineHiddenDefaultApplied: true,
  /**
   * Headless mode's band above the Claude Code prompt shows `Mission Control  3 running · 4/20 slots`
   * while nothing needs the person. `true` hides that idle row for someone who already puts the count
   * in their own statusline (`mctl status --line`). The Needs you row is never hidden by it.
   */
  idleBandHidden: false,
  /** Today's look. A skin is opt-in; nothing an install already shows changes on upgrade. */
  skin: DEFAULT_SKIN,
  taskKindHeader: "badge",
  taskKindCard: "tab",
  /** Nested sub-cards, the recommended treatment, for a fresh install and an upgrade alike. */
  backgroundAgentsStyle: "nested",
  /** A call sign under the title, shown by default. Off is a choice in the same picker. */
  callSignCardStyle: "subtitle" as CallSignCardStyle,
  residentCardNameStyles: [] as readonly ResidentCardNameStyle[],
  keybindings: {},
  /**
   * `notify` and `reportsInInbox` are the "What notifies you" switches. Each defaults on, which
   * is exactly what its kind of item did before the switches existed, except `systemAlerts`: a
   * desktop alert for Mission Control's own system alerts is opt in.
   */
  alerts: {
    notifications: false,
    sound: true,
    notify: { blockingQuestions: true, filedQuestions: true, reports: true, stuck: true, systemAlerts: false },
    reportsInInbox: true,
  },
  /**
   * Which kinds of row the Inbox lists and counts (Settings > Inbox, behind the
   * `inbox-title-bar` flag). Every category defaults on: turning one off is the operator's
   * choice, never the shipped state.
   */
  inbox: {
    categories: Object.fromEntries(INBOX_CATEGORIES.map((id) => [id, true])) as Record<InboxCategory, boolean>,
    workflowRuns: { stallMinutes: WORKFLOW_STALL_DEFAULT_MINUTES, alerts: "off" as const },
    writtenDetail: DEFAULT_INBOX_WRITTEN_DETAIL as InboxWrittenDetail,
    automaticSummaries: DEFAULT_INBOX_AUTOMATIC_SUMMARIES as boolean,
  },
  /**
   * Whether the Reports category has been given `alerts.reportsInInbox`'s value. Set once, by the
   * daemon, the first time it sees the `inbox-title-bar` flag on, so an operator who had turned
   * reports out of the inbox keeps them out.
   */
  inboxCategoriesSeeded: false,
  /**
   * Whether the one-time 15-to-30 minute workflow stall default upgrade has run on this profile
   * (`seedWorkflowStallDefault`). Fresh profiles start true so an explicit 15 is never overwritten.
   */
  workflowStallDefaultApplied: true,
  richText: true,
  keybindingHints: true,
  guidedDispatch: true,
  // Retained for clients that used the former one-time orientation.
  guidedTour: true,
  operatorName: "Commander",
  // Only profiles upgrading from a build without this setting are owed the prompt.
  namePromptSeen: true,
  showToursOnStartup: true,
  /** Every announced tour: a fresh profile has nothing in the catalog to be told is new. */
  announcedTours: [...ANNOUNCED_TOURS] as readonly string[],
  trustStaged: [],
  /** No reminder is held: the lapse banner shows for every lapsed sign-in. */
  shapingSignInReminders: {} as Readonly<Record<string, number>>,
  /**
   * NOT empty, and this is the one place the reason is written down.
   *
   * The default is "the card this build's predecessor drew", not "every item this build
   * knows about". Almost every id in the registry names something a card already drew, so
   * its absence here means visible and an upgrade moves nothing. `worktree` is the one
   * FACT that is new to the card, so shipping it visible would put a fact on every card
   * in every column on upgrade without anyone asking - which is exactly what defaulting
   * to today's rendering exists to prevent. It is hidden until an operator opts in, and
   * un-hiding it is the ordinary checkbox: the id leaves this list like any other.
   *
   * `workflowDetails` is the one entry that DOES change what an upgrade draws, and it is
   * here by request rather than by that rule. A card with a bound run used to argue its own
   * case on the board - the reviewer's objection, and a control that opened the whole
   * ladder in place - and on a full column that is a paragraph of somebody else's reading
   * per tile. Off, the card still states the whole stage track, which stage it is on and
   * how much repair budget is left; what it stops doing is explaining itself. An operator
   * who wants the reasons back checks one box, and the run's complete evidence was never
   * further away than the card's own link to Runs.
   *
   * COMPOSED, not hand-written, and that is load-bearing. This list is what a FRESH profile
   * reads; `DISPLAY_ITEM_SEEDS` is what an UPGRADED profile is given. They are two
   * questions with one answer - "which ids ship hidden" - and as two independent literals
   * they could disagree silently in either direction: an id on the ladder but missing here
   * ships hidden on upgrade and SHOWN on every new profile, and an id here but missing from
   * the ladder leaves every existing profile unseeded. Deriving one from the other makes the
   * disagreement unexpressible rather than merely tested for, so adding a ships-hidden item
   * is one line on the ladder and nothing else.
   *
   * `cardShortcut` is absent from this list, and it is the one new item that is absent on
   * purpose rather than by inheritance. It is not a fact about the session: it is the
   * keycap for a CAPABILITY - ⌘1 … ⌘= open a card's console - and the rule above exists to
   * stop a card quietly growing a new sentence about its agent, not to stop the app
   * shipping a way to reach a card. Hiding it by default would ship twelve chords that do
   * nothing until an operator finds a checkbox they have no reason to look for, which is
   * the same as not shipping them. Unchecking it stands both the keycaps and the chords
   * down together; see the registry entry.
   */
  hiddenDisplayItems: applyDisplayItemSeeds(PRE_SEED_HIDDEN_DISPLAY_ITEMS, DISPLAY_ITEM_SEEDS),
  /**
   * The head of `DISPLAY_ITEM_SEEDS`, so a fresh profile is born fully seeded.
   *
   * A record parsed from nothing already has every ships-hidden id in the list above, so it
   * is owed no seeds and must never be given any - otherwise the first `workflowDetails` the
   * operator switches ON would be switched back off on the next read.
   */
  hiddenDisplayItemsSeed: DISPLAY_ITEM_SEEDS.length,
  /**
   * TRUE, unlike `hiddenDisplayItems` above, and the difference is worth stating.
   *
   * That list defaults to "the card this build's predecessor drew" because every entry in it
   * removes or restores a FACT on a card, and putting a new fact on every card on upgrade is
   * what defaulting to today's rendering exists to prevent. Repository grouping adds no fact:
   * every card says exactly what it said before, and what changes is the order they sit in and
   * a heading above them. On a single-repository fleet - which is most of them - that heading
   * is the only visible difference at all, and on a multi-repository one it answers the
   * question the board could not previously answer. So it ships on, and an operator who wants
   * one flat list per column unchecks it.
   */
  groupBoardByRepo: true,
  /** Show every state group in the Board drill-in sidebar. */
  boardSidebarAllSessions: false,
  conversationRailCollapsed: false,
  /** No column starts collapsed: a fresh board shows everything it has. */
  collapsedBoardColumns: [],
  /** The session rail starts open, as every build before the fold drew it. */
  sessionRailFolded: false,
  /** Custom dragged width of the session rail in pixels, or null to use the layout's responsive default. */
  sessionRailWidth: null as number | null,
  /** The Scouts reader opens with its header and prompt context shown, not in full reader view. */
  scoutHeaderCollapsed: false,
  /** Custom dragged height of the scout prompt text in pixels, or null for the reader's own cap. */
  scoutPromptHeight: null as number | null,
  /**
   * Empty, both of them: the bar ships the way its predecessor drew it - every item present
   * and every control at full size, with the measured ladder still shedding labels when the
   * window narrows. See `src/web/lib/topbar-items.ts` for which ids each list may hold.
   */
  hiddenTopbarItems: [] as readonly string[],
  compactTopbarItems: [] as readonly string[],
  /**
   * Which pause controls a board card draws (`PAUSE_CARD_CONTROLS`): the run chip on the
   * runtime row alone, out of the box. A paused card's own look is not a control and stays on.
   */
  pauseCardControls: ["chip"] as readonly string[],
  /**
   * Which pause controls the console draws (`PAUSE_CONSOLE_CONTROLS`): the tab-row toolbar
   * button and the state badge's split half with its paused band, out of the box.
   */
  pauseConsoleControls: ["toolbar", "badge"] as readonly string[],
  /**
   * Achievements are shown, and celebrated, out of the box once the `achievements` flag is on.
   * Off, tracking carries on quietly (`src/server/achievements/tracker.ts`).
   */
  achievementsEnabled: true,
  /** An unlock plays its chime out of the box. */
  achievementsChime: true,
  /**
   * Voice's half of the UI config (contract A): the corner toast for confirmations, and the
   * status line and edge light as the default in-window indicators. Read only while the `voice`
   * flag is on.
   */
  voice: VOICE_UI_DEFAULTS,
  /**
   * The Copilot console (`src/shared/copilot-console.ts`): docked at the bottom, at half height,
   * closed, and 380px wide when docked left. Read only while the `copilot` flag is on.
   */
  copilot: COPILOT_CONSOLE_DEFAULTS,
} as const;

/**
 * The session rail's dragged width bounds and detail floor, in pixels.
 * Shared by the schema, the cache reader, and the divider so every layout and persisted write
 * agrees on the same bounds.
 */
export const SESSION_RAIL_WIDTH_MIN = 200;
export const SESSION_RAIL_WIDTH_MAX = 720;
export const SESSION_RAIL_MIN_DETAIL_WIDTH = 440;

/** Clamp a finite width into the session rail's bounds, rounded to a whole pixel. */
export function clampSessionRailWidth(width: number): number {
  return Math.round(Math.min(SESSION_RAIL_WIDTH_MAX, Math.max(SESSION_RAIL_WIDTH_MIN, width)));
}

/**
 * The scout prompt text's dragged height bounds, and the room the report below the divider keeps
 * (the prompt section's own bottom padding, the sandbox note and a readable slice of the report).
 * Shared by the schema, the cache reader, and the divider. The height is a ceiling: a prompt
 * shorter than it takes only what it needs.
 */
export const SCOUT_PROMPT_HEIGHT_MIN = 48;
export const SCOUT_PROMPT_HEIGHT_MAX = 2000;
export const SCOUT_REPORT_MIN_HEIGHT = 280;

/** Clamp a finite height into the scout prompt's bounds, rounded to a whole pixel. */
export function clampScoutPromptHeight(height: number): number {
  return Math.round(Math.min(SCOUT_PROMPT_HEIGHT_MAX, Math.max(SCOUT_PROMPT_HEIGHT_MIN, height)));
}

/**
 * The bound on every list and map a UI config carries - keybindings, staged trust, hidden and
 * collapsed items. Each names things the dashboard draws, so none comes near this; it is what
 * lets a patch be refused before its elements are parsed.
 */
export const UI_CONFIG_LIST_MAX = 1_000;

export const WorkflowAlertsSchema = z.enum(["off", "hard", "all"]);
export type WorkflowAlerts = z.infer<typeof WorkflowAlertsSchema>;
export const WorkflowStallMinutesSchema = z.number().int().min(5).max(240);

export const UiConfigSchema = z.object({
  layout: LayoutModeSchema.default(UI_CONFIG_DEFAULTS.layout),
  /** Where residents live: the drawer, or the Board and Console beside every other session. */
  residentPlacement: ResidentPlacementSchema.default(UI_CONFIG_DEFAULTS.residentPlacement),
  /** Whether the Residents drawer is pinned as a column beside the fleet. Per machine. */
  residentDrawerPinned: z.boolean().default(UI_CONFIG_DEFAULTS.residentDrawerPinned),
  /**
   * Where idle blocked sessions are drawn on the Board and in the Console rail. Permissive on
   * read, like `skin`: a placement a newer build added reads as the default after a downgrade
   * rather than failing the whole config. The patch schema below is strict.
   */
  blockedPlacement: BlockedPlacementSchema
    .default(UI_CONFIG_DEFAULTS.blockedPlacement)
    .catch(UI_CONFIG_DEFAULTS.blockedPlacement),
  blockedFrameCollapsed: z.boolean().default(UI_CONFIG_DEFAULTS.blockedFrameCollapsed),
  /**
   * Which rendering the Conversation opens in. A per-session override lives in the browser
   * only and never reaches here - see `src/web/lib/conversation-view.ts` for why that one is
   * honestly tab-scoped.
   */
  conversationView: ConversationViewSchema.default(UI_CONFIG_DEFAULTS.conversationView),
  /**
   * How dense the Line strip draws. An existing config missing this key parses to the
   * default above like any other new key - no migration is owed, and forgetting a fold
   * state costs nothing.
   */
  lineDensity: LineDensitySchema.default(UI_CONFIG_DEFAULTS.lineDensity),
  /**
   * Whether the Line strip is hidden. Defaults to `true` (Disabled) for all profiles; a separate
   * key rather than a third density, so that a daemon from before it - a downgrade, or a worktree
   * build sharing this state dir - strips it and draws the strip instead of failing to parse this
   * whole record (see `LINE_DENSITIES`). `lineDensity` keeps the density to come back to when it
   * is switched on again.
   */
  lineHidden: z.boolean().default(UI_CONFIG_DEFAULTS.lineHidden),
  /** See `UI_CONFIG_DEFAULTS.lineHiddenDefaultApplied`. A migration marker, never an operator choice. */
  lineHiddenDefaultApplied: z.boolean().default(UI_CONFIG_DEFAULTS.lineHiddenDefaultApplied),
  /** Hides headless mode's idle band row; see `UI_CONFIG_DEFAULTS.idleBandHidden`. */
  idleBandHidden: z.boolean().default(UI_CONFIG_DEFAULTS.idleBandHidden),
  /**
   * The skin. `.catch` rather than `.default`, so an id written by a build that shipped a skin
   * this one does not (a downgrade) reads as Default instead of failing the whole `ui` record.
   * A missing key lands in the same place, so no migration is owed. Tolerant on READ only:
   * `UiConfigPatchSchema` validates this field strictly, so a bad write is a 400 and the
   * dashboard's optimistic store rolls the skin back rather than storing "default" by accident.
   */
  skin: SkinIdSchema.default(UI_CONFIG_DEFAULTS.skin).catch(UI_CONFIG_DEFAULTS.skin),
  taskKindHeader: TaskKindHeaderStyleSchema.default(UI_CONFIG_DEFAULTS.taskKindHeader),
  taskKindCard: TaskKindCardStyleSchema.default(UI_CONFIG_DEFAULTS.taskKindCard),
  /**
   * Which background sub-agent treatment the board and the conversation draw. `.catch` like
   * `skin`, so a value a newer build added reads as Nested sub-cards after a downgrade rather
   * than failing the whole `ui` record. The patch schema below is strict.
   */
  backgroundAgentsStyle: BackgroundAgentsStyleSchema
    .default(UI_CONFIG_DEFAULTS.backgroundAgentsStyle)
    .catch(UI_CONFIG_DEFAULTS.backgroundAgentsStyle),
  /** `.catch` like `backgroundAgentsStyle`: a style a newer build added reads as the default. */
  callSignCardStyle: CallSignCardStyleSchema
    .default(UI_CONFIG_DEFAULTS.callSignCardStyle)
    .catch(UI_CONFIG_DEFAULTS.callSignCardStyle),
  /**
   * Read leniently: a style a newer build added is dropped after a downgrade while the ones this
   * build knows are kept, and anything that is not a list reads as none, rather than failing the
   * whole `ui` record. The patch schema below is strict.
   */
  residentCardNameStyles: z
    .array(z.unknown())
    .transform(residentCardNameStylesOf)
    .default([...UI_CONFIG_DEFAULTS.residentCardNameStyles])
    .catch([...UI_CONFIG_DEFAULTS.residentCardNameStyles]),
  /**
   * Rebound chords, as `ActionId -> chord`. Deliberately a loose record: `ActionId` is a
   * web-only concept (`src/web/lib/keybindings.ts` owns the action table, and the daemon
   * has no opinion on what is bindable), and `loadOverrides` already drops entries for
   * actions it doesn't know. Validating the id set here would mean a build that removed
   * an action could no longer READ its own config - it would 500 on a stored key instead
   * of ignoring it, which is the one failure mode this record must not have.
   */
  keybindings: boundedRecord(z.string(), z.string(), UI_CONFIG_LIST_MAX).default(UI_CONFIG_DEFAULTS.keybindings),
  alerts: z
    .object({
      notifications: z.boolean().default(UI_CONFIG_DEFAULTS.alerts.notifications),
      sound: z.boolean().default(UI_CONFIG_DEFAULTS.alerts.sound),
      /**
       * Which kinds of item raise a notification. A switch only stops the
       * notification; the item is still in the inbox. A record stored before these keys existed
       * parses to its default, which is what it already did, so no migration is owed.
       */
      notify: z
        .object({
          blockingQuestions: z.boolean().default(UI_CONFIG_DEFAULTS.alerts.notify.blockingQuestions),
          filedQuestions: z.boolean().default(UI_CONFIG_DEFAULTS.alerts.notify.filedQuestions),
          reports: z.boolean().default(UI_CONFIG_DEFAULTS.alerts.notify.reports),
          stuck: z.boolean().default(UI_CONFIG_DEFAULTS.alerts.notify.stuck),
          systemAlerts: z.boolean().default(UI_CONFIG_DEFAULTS.alerts.notify.systemAlerts),
        })
        .prefault(UI_CONFIG_DEFAULTS.alerts.notify),
      /**
       * Whether agent reports are listed in the inbox and counted in the to read figure. Off,
       * they stay in each conversation and are not marked read.
       */
      reportsInInbox: z.boolean().default(UI_CONFIG_DEFAULTS.alerts.reportsInInbox),
    })
    .prefault(UI_CONFIG_DEFAULTS.alerts),
  /**
   * The Inbox categories (`UI_CONFIG_DEFAULTS.inbox`). Each key defaults on, so a record stored
   * before a category existed, or before this object existed at all, reads every category on.
   * Published as `inbox.categories.<category>`, which is never renamed.
   */
  inbox: z
    .object({
      categories: z
        .object(Object.fromEntries(INBOX_CATEGORIES.map((id) => [id, z.boolean().default(true)])) as Record<
          InboxCategory,
          z.ZodDefault<z.ZodBoolean>
        >)
        .prefault({}),
      workflowRuns: z.object({
        alerts: WorkflowAlertsSchema.catch(UI_CONFIG_DEFAULTS.inbox.workflowRuns.alerts),
        stallMinutes: WorkflowStallMinutesSchema.catch(UI_CONFIG_DEFAULTS.inbox.workflowRuns.stallMinutes),
      }).prefault(UI_CONFIG_DEFAULTS.inbox.workflowRuns),
      writtenDetail: InboxWrittenDetailSchema
        .default(UI_CONFIG_DEFAULTS.inbox.writtenDetail)
        .catch(UI_CONFIG_DEFAULTS.inbox.writtenDetail),
      automaticSummaries: z
        .boolean()
        .default(UI_CONFIG_DEFAULTS.inbox.automaticSummaries)
        .catch(UI_CONFIG_DEFAULTS.inbox.automaticSummaries),
    })
    .prefault({}),
  /** See `UI_CONFIG_DEFAULTS.inboxCategoriesSeeded`. A migration marker, never an operator choice. */
  inboxCategoriesSeeded: z.boolean().default(UI_CONFIG_DEFAULTS.inboxCategoriesSeeded),
  /** See `UI_CONFIG_DEFAULTS.workflowStallDefaultApplied`. A migration marker, never an operator choice. */
  workflowStallDefaultApplied: z.boolean().default(UI_CONFIG_DEFAULTS.workflowStallDefaultApplied),
  /** Render agent/human turns as markdown. On by default: agents write markdown. */
  richText: z.boolean().default(UI_CONFIG_DEFAULTS.richText),
  /* `usageBarCollapsed` lived here and is gone: the topbar's second row it folded was
     retired for the spend popover, and a preference nothing reads is a preference that
     lies about what the app can do. The key is simply dropped from stored configs on the
     next parse - this object is not `.strict()`, so an existing bag still opens - and no
     migration is owed, because forgetting a fold state costs nothing. */
  /**
   * Whether a button that a keyboard shortcut also drives prints that shortcut on its
   * face. On by default: the shortcut table is only discoverable if the buttons teach
   * it. The off switch is for an operator who has learnt them and wants the chrome back.
   */
  keybindingHints: z.boolean().default(UI_CONFIG_DEFAULTS.keybindingHints),
  /**
   * Whether pressing the dispatch shortcut runs the guided pass - the keyboard walk over
   * repo, kind, harness and after-work - before handing over the ordinary dispatch form.
   *
   * On by default: <kbd>Tab</kbd> hands the operator back to the ordinary form in one key,
   * while an explicit off preference remains off. This is the ONE line that decides which
   * dispatch an unconfigured profile gets, so the e2e dashboard fixture pins its own choice
   * instead of inheriting this product default.
   */
  guidedDispatch: z.boolean().default(UI_CONFIG_DEFAULTS.guidedDispatch),
  /** Legacy one-time orientation flag, no longer consumed by this dashboard. */
  guidedTour: z.boolean().default(UI_CONFIG_DEFAULTS.guidedTour),
  operatorName: OperatorNameSchema.default(UI_CONFIG_DEFAULTS.operatorName),
  namePromptSeen: z.boolean().default(UI_CONFIG_DEFAULTS.namePromptSeen),
  /** Offer the tour catalog once per dashboard document, including upgraded profiles. */
  showToursOnStartup: z.boolean().default(UI_CONFIG_DEFAULTS.showToursOnStartup),
  /**
   * Which `ANNOUNCED_TOURS` this profile's startup picker has already featured.
   *
   * A tour on that list and missing here opens the picker once more, even with
   * `showToursOnStartup` off, preselected on the new tour - the opt-out was a choice about the
   * catalog the operator had seen, not one they made about a tour that did not exist yet. The
   * opening records it, so the next window goes back to honoring the preference. Ids are not
   * validated, as `trustStaged`'s are not: one this build does not know is inert, and a build
   * that retires a tour must still be able to read its own record.
   */
  announcedTours: z
    .array(z.string().min(1))
    .max(UI_CONFIG_LIST_MAX)
    .default([...UI_CONFIG_DEFAULTS.announcedTours]),
  /** The daemon records released card ids here, even when their feature flags are off. */
  whatsNewSeen: z.array(z.string()).optional(),
  /**
   * Repos the Trust panel has STAGED - added to the matrix but granted nothing yet.
   *
   * The Trust matrix is a view over the three `repoAllowlist`s, so a repo with no grant
   * exists in none of them and would vanish on the next reload, breaking "adding is
   * configuration; enabling is consent". This durable per-machine list is that repo's only
   * home until it earns a grant. Owned WHOLE by the Trust panel (the blob's shallow-merge
   * rule): it appends a resolved root on add, and prunes an entry the moment its repo gains
   * a first grant or its row is removed. Persisted on operators' machines once shipped, so
   * append-only in practice - renaming the key orphans staged rows. `trustRows` treats it
   * as one more source of repos; a staged entry that has since gained a grant is redundant,
   * and the allowlists win.
   */
  trustStaged: z.array(z.string().min(1)).max(UI_CONFIG_LIST_MAX).default([]),
  /**
   * Remind me tomorrow on the shaper sign-in lapse banner: a connection id to the epoch
   * milliseconds its reminder lasts until. Bounded, and pruned by the dashboard once a
   * connection signs in again or no shaper names it. Operational: a restored settings snapshot
   * must not silence a banner on another machine. Read only while `task-shaping` and
   * `shaper-sign-in` are both on.
   */
  shapingSignInReminders: boundedRecord(z.string().min(1).max(128), z.number().int().nonnegative(), SIGN_IN_REMINDERS_MAX)
    .default(UI_CONFIG_DEFAULTS.shapingSignInReminders),
  /**
   * Which optional items the Display category has been told NOT to draw - board card
   * items now, and whatever else Display learns to make optional later.
   *
   * A list of HIDDEN ids rather than a map of booleans, for three reasons. An item a
   * later build adds is visible to everyone automatically, because its id is simply
   * absent from every stored list. An id from a future build, or one this build has
   * retired, is inert instead of a parse error. And the failure direction is safe: a
   * renamed id lapses to VISIBLE, which is a shrug, where a booleans map inverted by a
   * bad migration hides facts, which is a support ticket.
   *
   * The ids are deliberately NOT validated here, the same looseness `keybindings` above
   * documents and for the same reason: the id set is a web-only concept (the prose and
   * the registry live in `src/web/lib/board-card.ts`, which the daemon has no use for),
   * and validating it would mean a build that retired an item could no longer READ its
   * own config. `trustStaged` above is the existing precedent for a plain string array
   * owned whole by one panel.
   *
   * Persisted on operators' machines, so the name is effectively permanent: it is
   * `hiddenDisplayItems` and not `boardCardHidden` because ONE array serves every group
   * the Board card panel sections, not the card alone.
   */
  hiddenDisplayItems: z
    .array(z.string().min(1))
    .max(UI_CONFIG_LIST_MAX)
    .default([...UI_CONFIG_DEFAULTS.hiddenDisplayItems]),
  /**
   * How many entries of `DISPLAY_ITEM_SEEDS` this record has already been given.
   *
   * The marker that makes a ships-hidden item actually ship hidden on an UPGRADE. See that
   * constant for the whole reasoning; the short version is that `hiddenDisplayItems` above
   * defaults only for a record that stored no list at all, so the default alone reaches a
   * fresh profile and nobody else.
   *
   * Defaults to the head, so a record parsed from nothing is already fully seeded and never
   * migrates. Absence on a STORED record is the "never seeded" signal - the same trick
   * `migrateGuidedTour` uses one field over, and it works for the same reason: a key this
   * build invented cannot be in a record an older build wrote.
   */
  hiddenDisplayItemsSeed: z
    .number()
    .int()
    .min(0)
    .default(UI_CONFIG_DEFAULTS.hiddenDisplayItemsSeed),
  /**
   * Whether the fleet's tone-grouped surfaces collect their cards by repository.
   *
   * A plain boolean rather than an entry in `hiddenDisplayItems`, and that is a boundary worth
   * keeping. That array answers "which facts does a card draw"; this answers "how is a column
   * arranged", which is not a property of any card and could not be expressed as one of its
   * items - the Board card panel's own preview is a single tile, and a single tile cannot show
   * a grouping.
   *
   * Named for the Board because that is the surface it was asked for and the one it changes
   * most, and it governs the console rail too: the board's idle column BECOMES that rail on
   * drill-in, so a grouping that stopped at the morph would read as the fleet regrouping when
   * only the layout moved.
   */
  groupBoardByRepo: z.boolean().default(UI_CONFIG_DEFAULTS.groupBoardByRepo),
  boardSidebarAllSessions: z.boolean().default(UI_CONFIG_DEFAULTS.boardSidebarAllSessions),
  conversationRailCollapsed: z.boolean().default(UI_CONFIG_DEFAULTS.conversationRailCollapsed),
  /**
   * The Board columns the operator folded down to a strip, by column id: `"backlog"` or a tone.
   *
   * Saved, unlike the expanded column. Folding Backlog away to give the live columns the room
   * is how someone wants their board to look, so it should still be folded tomorrow; expanding
   * a column is "let me read this properly" and stays a gesture (see `lib/column-width.ts`).
   *
   * Ids are not validated, for the reason `hiddenDisplayItems` gives: the column set is a
   * web-side concept, and an id a later build retires must stay readable here rather than
   * failing the whole config. An unknown id simply matches no column.
   */
  collapsedBoardColumns: z.array(z.string().min(1)).max(UI_CONFIG_LIST_MAX).default([]),
  /**
   * Whether the session rail beside an open session's detail is folded down to a strip, so
   * the conversation and terminal take the width it held.
   *
   * One flag for every rail the dashboard draws there - the Console's, and the Board drill-in's
   * in both of its shapes - because they are one surface: the Board's focused column BECOMES
   * that rail, and a fold that held on one side of the morph and not the other would read as
   * the rail reopening by itself. Saved, like `collapsedBoardColumns`: how wide someone wants
   * their reader is a way of working, not a gesture. See `src/web/lib/session-rail.ts`.
   */
  sessionRailFolded: z.boolean().default(UI_CONFIG_DEFAULTS.sessionRailFolded),
  /**
   * Custom width of the session rail in pixels, shared by the Console rail and the Board drill-in
   * rail (in both shapes), or `null` for the layout's default width. Reads leniently on load so
   * values from newer or older builds still open cleanly; writes are validated strictly in
   * `UiConfigPatchSchema`. See `src/web/lib/session-rail.ts`.
   */
  sessionRailWidth: z
    .number()
    .finite()
    .transform(clampSessionRailWidth)
    .nullable()
    .default(UI_CONFIG_DEFAULTS.sessionRailWidth)
    .catch(UI_CONFIG_DEFAULTS.sessionRailWidth),
  /**
   * Whether the Scouts reader hides its header and prompt context so the report gets the pane.
   * Saved per machine, like the session rail's fold: it is how someone likes to read, so it holds
   * while the arrows walk from report to report. Read only while `scout-reader-layout` is on.
   */
  scoutHeaderCollapsed: z.boolean().default(UI_CONFIG_DEFAULTS.scoutHeaderCollapsed),
  /**
   * The ceiling, in pixels, a drag of the Scouts reader's divider gave the prompt text, or `null`
   * for the reader's own cap. Lenient on load, strict in `UiConfigPatchSchema`, like
   * `sessionRailWidth`. See `src/web/lib/scout-reader.ts`.
   */
  scoutPromptHeight: z
    .number()
    .finite()
    .transform(clampScoutPromptHeight)
    .nullable()
    .default(UI_CONFIG_DEFAULTS.scoutPromptHeight)
    .catch(UI_CONFIG_DEFAULTS.scoutPromptHeight),
  /**
   * The topbar's optional items the operator has hidden - the session counts, search, the cost
   * estimate, product feedback, and alerts and away mode.
   *
   * A list of HIDDEN ids for the reasons `hiddenDisplayItems` gives: an item a later build
   * adds is drawn for everyone until they say otherwise, and a retired or unknown id is inert
   * rather than a parse error. Not validated against the id set, which is a web-only concept
   * owned by `src/web/lib/topbar-items.ts`.
   *
   * Its own key rather than more entries in `hiddenDisplayItems`, because that array carries
   * a seed ladder whose marker counts its builds, and none of these ids ever ships hidden.
   */
  hiddenTopbarItems: z.array(z.string().min(1)).max(UI_CONFIG_LIST_MAX).default([...UI_CONFIG_DEFAULTS.hiddenTopbarItems]),
  /**
   * The topbar controls the operator wants ALWAYS drawn minimized - glyph only, as the ladder
   * draws them when the bar runs out of room. These controls cannot be hidden; the page
   * segments, Recurring missions and Foreman are how anyone gets anywhere. Absent means
   * expanded, with the ladder still free to minimize it on a narrow window.
   */
  compactTopbarItems: z.array(z.string().min(1)).max(UI_CONFIG_LIST_MAX).default([...UI_CONFIG_DEFAULTS.compactTopbarItems]),
  /**
   * The pause controls each surface draws, as lists of ENABLED ids - several at once is
   * allowed, and none is allowed. Enabled rather than hidden because these are alternative
   * placements of one control, and a placement a later build adds should not appear on every
   * card unasked. Not validated against the id sets (`@shared/pause.ts`), so a retired or
   * newer id is inert rather than a parse error.
   */
  pauseCardControls: z.array(z.string().min(1)).max(UI_CONFIG_LIST_MAX).default([...UI_CONFIG_DEFAULTS.pauseCardControls]),
  pauseConsoleControls: z.array(z.string().min(1)).max(UI_CONFIG_LIST_MAX).default([...UI_CONFIG_DEFAULTS.pauseConsoleControls]),
  /**
   * The Achievements off switch, read only while the `achievements` flag is on. Off hides every
   * achievement and celebration, while the daemon's tracker keeps counting quietly: what unlocks
   * meanwhile is held, and turning the switch back on shows it as one summary.
   */
  achievementsEnabled: z.boolean().default(UI_CONFIG_DEFAULTS.achievementsEnabled),
  /** Whether a celebration plays its unlock chime, distinct from the voice routing chime. */
  achievementsChime: z.boolean().default(UI_CONFIG_DEFAULTS.achievementsChime),
  /**
   * Where voice confirmations appear and which in-window voice indicators are drawn. Owned whole
   * by Settings > Voice. See `src/shared/voice.ts`.
   */
  voice: VoiceUiConfigSchema,
  /**
   * The Copilot console's dock side, size, open state and left-dock width, per machine. Owned
   * whole by the console. Every field reads leniently (`CopilotConsoleConfigSchema`).
   */
  copilot: CopilotConsoleConfigSchema,
});
export type UiConfig = z.infer<typeof UiConfigSchema>;

/**
 * Partial update from the dashboard. A plain `.partial()` is right here, unlike
 * `HarnessesConfigPatchSchema`: every top-level field is owned whole by exactly one panel
 * (Layout sets `layout`, Keyboard sets `keybindings`, and so on), so replacing a named
 * field wholesale is what the caller means. Nothing merges per-key, so nothing can be
 * blanked by a patch that didn't mention it.
 */
/**
 * A dashboard from #1399 - the one build that stored Disabled as a third density - sends
 * `{ lineDensity: "hidden" }` for it, and switches the Line back on by sending a density
 * alone. A tab left open across the upgrade is still running that code, so both are read as
 * what they meant: "hidden" is `lineHidden: true` (rather than a 400 that would roll the
 * tab's choice back), and a density with no `lineHidden` beside it is `lineHidden: false` -
 * otherwise that tab would draw the strip while every refreshed one still reads it as off.
 *
 * The second rule binds this build too: a density-only patch means "draw the Line". Nothing
 * here sends one while the Line is off - the caret is not drawn then, and `toggleLineDensity`
 * does nothing - and the panel always states `lineHidden` explicitly. Every other unknown
 * density is still refused below.
 */
function bridgeLineDensityPatch(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const { lineDensity, ...rest } = raw as Record<string, unknown>;
  if (lineDensity === "hidden") return { ...rest, lineHidden: true };
  if ((LINE_DENSITIES as readonly unknown[]).includes(lineDensity) && !("lineHidden" in rest)) {
    return { ...rest, lineDensity, lineHidden: false };
  }
  return raw;
}

export const UiConfigPatchSchema = z.preprocess(
  (raw, ctx) => {
    // Reject a copied snapshot as a whole. Stripping the marker alone would leave
    // its default operatorName looking like a deliberate Settings edit.
    if (raw && typeof raw === "object" && "namePromptSeen" in raw) {
      ctx.addIssue({ code: "custom", path: ["namePromptSeen"], message: "Use the name prompt to acknowledge onboarding." });
      return z.NEVER;
    }
    return bridgeLineDensityPatch(raw);
  },
  partialPatch(UiConfigSchema.omit({
    namePromptSeen: true,
    whatsNewSeen: true,
    lineHiddenDefaultApplied: true,
    workflowStallDefaultApplied: true,
  })).extend({
    // Strict, unlike the stored field's `.catch`: a `.partial()` of that would quietly turn
    // `{ skin: "nope" }` into a successful write of Default.
    skin: SkinIdSchema.optional(),
    // Strict for the same reason: a `.partial()` of the stored `.catch` would store the default
    // for a placement this build does not know.
    blockedPlacement: BlockedPlacementSchema.optional(),
    // Strict for the same reason: a bad write is a 400, never a stored Nested sub-cards.
    backgroundAgentsStyle: BackgroundAgentsStyleSchema.optional(),
    // Strict for the same reason: a bad write is a 400, never a stored Subtitle line.
    callSignCardStyle: CallSignCardStyleSchema.optional(),
    // Strict for the same reason: an unknown style is a 400, never silently dropped. Stored
    // once each, in the panel's order.
    residentCardNameStyles: z
      .array(ResidentCardNameStyleSchema)
      .max(RESIDENT_CARD_NAME_STYLES.length * 2)
      .transform(residentCardNameStylesOf)
      .optional(),
    // Strict for the same reason: an unknown confirmation placement is a 400.
    voice: VoiceUiConfigPatchSchema.optional(),
    // Strict for the same reason: an unknown size or side is a 400, never a stored default.
    copilot: CopilotConsoleConfigPatchSchema.optional(),
    // Strict for the same reason: an out-of-range or non-integer rail width is a 400, never silently clamped.
    sessionRailWidth: z
      .number()
      .int()
      .min(SESSION_RAIL_WIDTH_MIN)
      .max(SESSION_RAIL_WIDTH_MAX)
      .nullable()
      .optional(),
    scoutPromptHeight: z
      .number()
      .int()
      .min(SCOUT_PROMPT_HEIGHT_MIN)
      .max(SCOUT_PROMPT_HEIGHT_MAX)
      .nullable()
      .optional(),
    // Partial inbox update: preserves untouched sibling categories, `writtenDetail`, and
    // `automaticSummaries`, while rejecting invalid values instead of silently defaulting them.
    inbox: z
      .object({
        categories: z
          .object(
            Object.fromEntries(INBOX_CATEGORIES.map((id) => [id, z.boolean().optional()])) as Record<
              InboxCategory,
              z.ZodOptional<z.ZodBoolean>
            >,
          )
          .strict()
          .optional(),
        workflowRuns: z.object({
          stallMinutes: WorkflowStallMinutesSchema.optional(),
          alerts: WorkflowAlertsSchema.optional(),
        }).strict().refine(value => value.stallMinutes !== undefined || value.alerts !== undefined).optional(),
        writtenDetail: InboxWrittenDetailSchema.optional(),
        automaticSummaries: z.boolean().optional(),
      })
      .strict()
      .refine(
        (o) =>
          (o.categories !== undefined && Object.keys(o.categories).length > 0)
          || o.writtenDetail !== undefined
          || o.automaticSummaries !== undefined
          || o.workflowRuns !== undefined,
        { message: "empty inbox config update" },
      )
      .optional(),
  }).refine(
    (o) => Object.keys(o).length > 0,
    { message: "empty config update" },
  ),
);
export type UiConfigPatch = z.infer<typeof UiConfigPatchSchema>;

/**
 * What the daemon reports back: the config, plus whether the operator has ever saved one.
 *
 * `configured` exists for exactly one job, and it is not decoration. On a cold origin the
 * dashboard offers to adopt whatever an older build left in `localStorage` under a
 * previous product name - and it must only do that when the daemon has NOTHING, or
 * opening the dashboard on a new port would push months-old strays over the settings the
 * operator is actually using. A bare `UiConfig` cannot express the difference: an unset
 * key parses to the defaults, which is byte-identical to deliberately choosing them.
 */
export const UiConfigViewSchema = z.object({
  configured: z.boolean(),
  voiceIndicatorVersion: VoiceRevisionSchema.optional(),
  /**
   * `voice` is absent while the `voice` flag is off: the daemon withholds it, as it does every
   * voice surface, so the response is the one an install without voice gave.
   */
  config: UiConfigSchema.omit({ voice: true }).extend({ voice: VoiceUiConfigSchema.optional() }),
});
export type UiConfigView = z.infer<typeof UiConfigViewSchema>;

// ---- cost telemetry ----

/**
 * Slowest and fastest export intervals we will write into a user's settings.
 *
 * The OTel SDK default is 60s, which makes a cost badge feel dead beside a context meter
 * that moves every render. Lower is livelier and costs one HTTP request per session on
 * the machine per interval - so the floor is where that stops being free. The ceiling is
 * the SDK default: anything slower is better expressed by turning the feature off.
 */
export const COST_EXPORT_INTERVAL_MIN_MS = 5_000;
export const COST_EXPORT_INTERVAL_MAX_MS = 60_000;

/**
 * The Cost settings section: whether we ask Claude Code for telemetry at all, how often,
 * and which number the fleet strip leads with. A schema-validated blob over `app_config`,
 * exactly like Foreman/Skills/Harnesses, so a new key needs no migration.
 *
 * `enabled` is not merely a display toggle - it is the thing that writes (or removes) the
 * `env` block in `~/.claude/settings.json`, which is the user's file. Off by default for
 * that reason: nothing edits their config until they ask.
 */
export const CostConfigSchema = z.object({
  /** Whether the OTel `env` block is installed in `~/.claude/settings.json`. */
  enabled: z.boolean().default(false),
  /** `OTEL_METRIC_EXPORT_INTERVAL`, in ms. */
  exportIntervalMs: z
    .number()
    .int()
    .min(COST_EXPORT_INTERVAL_MIN_MS)
    .max(COST_EXPORT_INTERVAL_MAX_MS)
    .default(15_000),
  /**
   * What the topbar strip leads with. `usd` is an API-equivalent estimate across both
   * harnesses; `plan` is the truer constraint for a subscriber using included quota.
   */
  view: z.enum(["usd", "plan"]).default("usd"),
});
export type CostConfig = z.infer<typeof CostConfigSchema>;

/** Partial update of the cost config from the dashboard. */
export const CostConfigPatchSchema = partialPatch(CostConfigSchema).refine(
  (o) => Object.keys(o).length > 0,
  { message: "empty config update" },
);
export type CostConfigPatch = z.infer<typeof CostConfigPatchSchema>;

// ---- LLM (which provider does the app's own offline work, and on which model) ----

/** A model id, or the empty string meaning "clear my override" - see `InspectorConfig.model`. */
const ModelOverrideSchema = z.union([ModelIdSchema, z.literal("")]);

/**
 * Which provider the app's own offline calls spawn through, and which model each of the
 * daemon's background jobs uses. A schema-validated blob over the `app_config` KV, so a
 * new key needs no migration.
 *
 * All defaults are the shipped behaviour exactly: an operator who never saves this config
 * gets the same runner, Claude print transport, and model ids the hardcoded constants produced.
 */
export const LlmConfigSchema = z.object({
  /**
   * The runner every offline call goes through, or empty for "whatever the ladder says".
   *
   * `.catch()` rather than a bare enum, and that is load-bearing: this value is PERSISTED,
   * so a downgrade - or a runner withdrawn - leaves a stored id this build cannot resolve.
   * A schema that threw would make `getLlmConfig()` throw, which takes down the settings
   * route, the titler, the goal refiner and the digest at once, over a preference. Falling
   * back is the honest degradation, and `resolveLlmRunner` reports what it dropped so the
   * panel can say so rather than presenting the fallback as the operator's own choice.
   *
   * A permissive STRING rather than the enum, and the `.catch("")` kept: those two answer
   * different failures and both are needed. The enum shape defeated the promise in the
   * paragraph above - an unresolvable stored id degraded to `""` here, `resolveLlmRunner`
   * skips an empty value, and the `unknown` branch was therefore dead for every stored
   * value, so the panel presented the fallback as the operator's own pick after all. A
   * string reaches the resolver intact and gets reported. The `.catch("")` still guards the
   * other failure - a persisted NON-string, from a hand edit or a future build, which would
   * otherwise fail the whole parse and take `getLlmConfig()` down with it. So: an
   * unreadable string is a choice somebody plausibly made and is said out loud; a non-string
   * is corruption and is recovered from silently. The PATCH below stays strict.
   */
  runner: z.string().catch("").default(""),
  /**
   * Claude's headless wire protocol, or empty for the config -> env -> default ladder.
   *
   * Tolerant on read for the runner field's downgrade reason: a newer stored value must
   * not take every background job down over a preference this build cannot understand.
   */
  claudeTransport: z
    .union([z.enum(CLAUDE_TRANSPORTS), z.literal("")])
    .catch("")
    .default(""),
  /** Codex's headless wire protocol. Same ladder and same read tolerance as above. */
  codexTransport: z
    .union([z.enum(CODEX_TRANSPORTS), z.literal("")])
    .catch("")
    .default(""),
  /**
   * Gemini's headless transport: the operator's Antigravity CLI (`agy`) or the in-process Gen AI SDK.
   * Same ladder and read tolerance. Kept while the `gemini-integration` flag is off, so
   * turning the flag back on restores the stored choice.
   */
  geminiTransport: z
    .union([z.enum(GEMINI_TRANSPORTS), z.literal("")])
    .catch("")
    .default(""),
  /**
   * Per-job model overrides, keyed by `LlmJobId`. Empty or absent means the ladder decides.
   *
   * Keys are NOT validated on read for the reason above - a blob from a newer build must
   * still parse here, and `resolveLlmJobModels` simply never asks for a job it does not
   * declare. The PATCH below does validate them, so a typo from the dashboard is a 400
   * rather than a key that sits in the config forever doing nothing.
   *
   * The `.catch` sits on the VALUE, not only on the record, and the placement is the point.
   * A record-level `.catch` alone is all or nothing: one id that fails `ModelIdSchema` -
   * a hand edit, or a vocabulary a newer build introduced - silently discards EVERY other
   * job's override. Per value, that entry recovers to "inherit" and its neighbours survive.
   * The record-level `.catch({})` is kept behind it for the one thing a value catch cannot
   * reach: a stored `models` that is not an object at all.
   */
  models: z.record(z.string(), ModelOverrideSchema.catch("")).catch({}).default({}),
  /**
   * Per-job PROVIDER overrides, keyed by `LlmJobId`. Empty or absent means inherit `runner`.
   *
   * The sibling of `models`, and deliberately its own map rather than a field per job: the
   * job ids are already a declared list and the panel writes one key at a time, so a per-key
   * merge in `setLlmConfig` makes two tabs editing different jobs commute.
   *
   * Value-level `.catch("")` for the reason spelled out on `runner`: an unreadable string
   * passes through so `llmJobRunner` can report it, a non-string recovers to inherit, and
   * neither can fail the parse or disturb another job's override. What an unreadable
   * override falls back to is the rest of the LADDER - the app-wide provider - not the
   * shipped default; "I cannot read your choice here" is much closer to "you did not choose
   * here" than to "use whatever ships".
   */
  runners: z.record(z.string(), z.string().catch("")).catch({}).default({}),
  /** Per-job reasoning effort. Empty entries use the provider default. */
  efforts: StoredEffortOverridesSchema,
});
export type LlmConfig = z.infer<typeof LlmConfigSchema>;

/**
 * Partial update of the LLM config from the dashboard.
 *
 * Declared rather than derived from `LlmConfigSchema.partial()`, because the config's
 * tolerance is exactly wrong for a write: `.catch()` would turn an unknown runner id from
 * the panel into a silent no-op - the box reverts on the next poll and nothing says why -
 * where a 400 is a refusal the operator can read.
 */
export const LlmConfigPatchSchema = z
  .object({
    runner: z.union([z.enum(LLM_RUNNER_IDS), z.literal("")]),
    claudeTransport: z.union([z.enum(CLAUDE_TRANSPORTS), z.literal("")]),
    codexTransport: z.union([z.enum(CODEX_TRANSPORTS), z.literal("")]),
    geminiTransport: z.union([z.enum(GEMINI_TRANSPORTS), z.literal("")]),
    models: boundedRecord(z.string(), ModelOverrideSchema, LLM_JOB_IDS.length)
      .refine((m) => Object.keys(m).every((k) => (LLM_JOB_IDS as readonly string[]).includes(k)), {
        message: "unknown job id",
      }),
    efforts: effortOverridesPatch(LLM_JOB_IDS),
    /** Per-job providers. Strict on both halves, for `models`' reason: a typo is a 400. */
    runners: boundedRecord(z.string(), z.union([z.enum(LLM_RUNNER_IDS), z.literal("")]), LLM_JOB_IDS.length)
      .refine((m) => Object.keys(m).every((k) => (LLM_JOB_IDS as readonly string[]).includes(k)), {
        message: "unknown job id",
      }),
  })
  .partial()
  .refine((o) => Object.keys(o).length > 0, { message: "empty config update" });
export type LlmConfigPatch = z.infer<typeof LlmConfigPatchSchema>;

/**
 * What the daemon reports back about the telemetry wiring, beyond the stored config.
 *
 * The config records intent; this records what is actually true of the user's
 * `settings.json` right now. They diverge for real reasons - a hand-edited file, an
 * install from a different checkout, a `CLAUDE_CODE_ENABLE_TELEMETRY` the user set
 * themselves - and a panel that showed only the intent would be confidently wrong.
 */
/**
 * Which managed Claude Code settings location supplied the policy, highest precedence first:
 * the per-user MDM profile, the machine MDM profile, then `managed-settings.json`.
 */
export type ManagedClaudeSettingsSource = "mdm-user" | "mdm" | "managed-settings";

/**
 * What a managed Claude Code policy does with Claude Code's metrics.
 *
 * Discriminated on `kind`, so each outcome carries only the host shape valid for it: a redirect
 * always names its host, and a policy that turns metrics off never does.
 */
export type CostManagedRedirect =
  | {
      kind: "redirect";
      /** The hostname alone - never a scheme, port, path, query or credential. */
      host: string;
      source: ManagedClaudeSettingsSource;
      organizationLabel: string | null;
    }
  | {
      kind: "disabled";
      host: null;
      source: ManagedClaudeSettingsSource;
      organizationLabel: string | null;
    };

export interface CostTelemetryStatus {
  config: CostConfig;
  /** True when our `env` keys are present in `~/.claude/settings.json`. */
  installed: boolean;
  /**
   * True once ANY export has ever landed in the ledger.
   *
   * The difference between "configured" and "working", which `installed` alone cannot
   * tell you: the `env` block only reaches sessions started AFTER it was written, so the
   * ordinary first-run state is a correctly-installed feature that has recorded nothing
   * and will go on recording nothing until the user opens a new session. Without this the
   * panel would show a switch that is on beside a dashboard with no numbers on it, and
   * nothing to explain the gap.
   */
  receiving: boolean;
  /**
   * True when Claude Code's exporter has been silent for a week WHILE the fleet was working.
   *
   * The state this describes has no other symptom. Spend for a session the daemon RUNS comes
   * off the driver's own stream, so `receiving` is satisfied, the topbar has numbers on it and
   * the `env` block is in the file - every signal reads healthy. But a session the daemon
   * merely DISCOVERED, a human's terminal `claude`, has no driver, and the export is the only
   * way its cost is ever counted. So the total looks complete while an entire category of
   * session is missing from it.
   *
   * All of that is the server's to judge, which is why this arrives as one derived boolean
   * rather than as the timestamps behind it. Silence alone is not a fault - an idle machine
   * exports nothing because it runs nothing - session spend alone is not either, and neither
   * is a fleet that enabled telemetry moments ago: `hasClaudeSessionUsageSince` is satisfied by
   * a DRIVER's own rows, so it goes true seconds after the toggle is flipped, well before the
   * exporter has had one export interval. This is false throughout that grace period, whether
   * it started at the toggle or was backfilled for an installation that reached `installed` a
   * different way (`npm run install-telemetry`, a hand-edited settings file, an upgrade). See
   * `exporterSilentWhileActive`.
   */
  exporterSilent: boolean;
  /**
   * Set when an organization's managed Claude Code policy sends Claude Code's metrics
   * somewhere other than this daemon, or turns them off.
   *
   * A managed policy outranks `~/.claude/settings.json`, and the OTel SDK prefers a
   * signal-specific endpoint to the generic one the Cost switch writes, so a policy that
   * names its own metrics endpoint wins even while the `env` block is in place. Every session
   * the daemon merely discovered then reports to that host, never here. The cause is known
   * the moment the policy is read, so the panel names it at once instead of waiting for a
   * week of `exporterSilent`.
   *
   * `host` is the hostname alone - never a scheme, port, path, query or credential - and is
   * null for `disabled`. `organizationLabel` is the organization that manages this machine,
   * when Mission Control recognizes one. Computed from a cache the poll never waits on, so
   * the first poll after start may read null until the first read completes. See
   * `src/server/environment/claude-managed.ts`.
   */
  managedRedirect: CostManagedRedirect | null;
  /**
   * Set when `OTEL_METRICS_INCLUDE_SESSION_ID` reads false anywhere we can see it. That
   * value silently destroys per-session attribution - every datapoint arrives
   * unattributable and is dropped - so it is surfaced rather than diagnosed later.
   */
  sessionIdDisabled: boolean;
  /** Absolute path of the settings file we would edit, for the panel to name. */
  settingsPath: string;
}

/**
 * How large one OTLP metrics export may be. Claude Code's exporter sends one resource and one
 * scope carrying a handful of metrics, each with a data point per attribute combination, so
 * each bound is orders of magnitude past a real export.
 */
export const OTLP_METRICS_LIMITS = {
  resourceMetrics: 100,
  scopeMetrics: 100,
  metrics: 1_000,
  dataPoints: 10_000,
  attributes: 256,
} as const;

/**
 * OTLP/HTTP JSON metrics, as Claude Code's exporter sends them to `POST /v1/metrics`.
 *
 * Deliberately LOOSE. This is Claude Code's wire shape, not ours: we validate only the
 * fields we actually read and leave everything else optional, so an upstream addition
 * never fails a whole export. The alternative - a strict mirror - would turn any change
 * on their side into total, silent data loss on ours.
 *
 * `asInt` accepts a string as well as a number because OTLP/JSON encodes 64-bit ints as
 * strings, and `timeUnixNano` (~1.78e18) is past `Number.MAX_SAFE_INTEGER` - it is read
 * as text and never parsed as a JS number. See `usage_ledger.window_end_ns`.
 *
 * Loose on fields, never on size: every list carries `OTLP_METRICS_LIMITS`, so an oversized
 * export is refused before Zod parses its elements (GHSA-mrhx-c7xc-m3w5).
 */
export const OtlpMetricsSchema = z.object({
  resourceMetrics: z
    .array(
      z.object({
        scopeMetrics: z
          .array(
            z.object({
              metrics: z
                .array(
                  z.object({
                    name: z.string(),
                    sum: z
                      .object({
                        /** 1 = delta (Claude Code's default), 2 = cumulative. */
                        aggregationTemporality: z.number().optional(),
                        dataPoints: z
                          .array(
                            z.object({
                              asDouble: z.number().optional(),
                              asInt: z.union([z.number(), z.string()]).optional(),
                              startTimeUnixNano: z.union([z.string(), z.number()]).optional(),
                              timeUnixNano: z.union([z.string(), z.number()]).optional(),
                              attributes: z
                                .array(
                                  z.object({
                                    key: z.string(),
                                    value: z
                                      .object({ stringValue: z.string().optional() })
                                      .passthrough(),
                                  }),
                                )
                                .max(OTLP_METRICS_LIMITS.attributes)
                                .optional()
                                .default([]),
                            }),
                          )
                          .max(OTLP_METRICS_LIMITS.dataPoints)
                          .optional()
                          .default([]),
                      })
                      .optional(),
                  }),
                )
                .max(OTLP_METRICS_LIMITS.metrics)
                .optional()
                .default([]),
            }),
          )
          .max(OTLP_METRICS_LIMITS.scopeMetrics)
          .optional()
          .default([]),
      }),
    )
    .max(OTLP_METRICS_LIMITS.resourceMetrics)
    .optional()
    .default([]),
});
export type OtlpMetrics = z.infer<typeof OtlpMetricsSchema>;

/** Top-level keys one conductor event record may carry: an engine record has a few dozen. */
export const CONDUCTOR_EVENT_MAX_KEYS = 1_000;

/**
 * One pushed pipeline event, as the visualizer plugin posts it to `POST /ingest/conductor`.
 *
 * **This shape is frozen.** It is the wire contract between Mission Control's ingest route
 * and an artifact that runs inside somebody else's process, installed by hand into
 * `~/.ai-conductor/plugins/mission-control/` and upgraded on nobody's schedule. An operator
 * can be running a plugin copied from a build months older than the daemon serving it, so
 * this evolves by APPENDING optional fields and in no other way - a renamed or narrowed
 * field silently drops every event from an installation that has not been re-copied.
 *
 * The envelope is deliberately thin, and the thinness is the point: four addressing fields
 * that Mission Control has to be able to read, wrapped around an `event` it reads almost
 * nothing of. `event` is `unknown`-valued on purpose. ai-conductor's event union is
 * TypeScript-only, unversioned and 104 kinds long, so a schema that described its
 * members would be a second copy of a contract with no first copy - and its first effect
 * would be to refuse the events of a conductor release newer than this build. What arrives
 * is stored verbatim and read for two fields (`type`, `ts`) it may not carry.
 *
 * Every field below is validated for SHAPE and nothing more - a non-empty string is a
 * non-empty string. That is deliberate, and it is why the addressing fields are checked
 * against the world instead of against a pattern:
 *
 * - `repo` addresses a repository the operator consented to, and is matched against the
 *   consented roots through `realpath`. An event for one they did not consent to is counted
 *   and dropped: consent is what this whole integration is downstream of, and a push is not
 *   a way around it.
 * - `slug` addresses one run, and must name a worktree the provider is actually driving;
 *   anything else is counted `malformed`. It is the engine's own canonical key.
 * - `worktree` is descriptive. Nothing reads it.
 * - `seq` is the PRODUCER's ordering coordinate, kept as evidence and never as a key. See
 *   `pipeline_events.seq` in `src/server/db.ts` for why the ledger assigns its own.
 */
export const ConductorIngestEnvelopeSchema = z.object({
  /**
   * The repository root this run belongs to, as the producer spells it.
   *
   * Any non-empty string, which is what the schema says and therefore what this comment has
   * to say. A producer is expected to send an absolute path, but nothing here enforces one
   * and nothing should: narrowing a field of a frozen envelope drops every event from an
   * installation that has not been re-copied, which is the failure this contract exists to
   * prevent.
   *
   * It is safe to leave open because the value is never used as a path. It is matched, via
   * `realpath` on both sides, against the roots the operator consented to; anything that
   * does not match one - a relative path, a typo, a fabrication - is counted `unconsented`
   * and stored nowhere.
   */
  repo: z.string().min(1),
  /**
   * The run's own worktree, as the producer spells it.
   *
   * Descriptive, and read by nothing. `slug` is the engine's canonical key and the ledger's,
   * so it is the field that decides what a push may address; deriving a second constraint
   * from this path would refuse correct plugins on a symlinked checkout or a non-default
   * worktrees directory while bounding nothing `slug` does not already bound. Kept in the
   * envelope because it is what a human reads first when diagnosing an install.
   */
  worktree: z.string().min(1).optional(),
  /**
   * The engine's canonical key for the feature - the plan stem.
   *
   * The one addressing field the route checks against reality: it must name a worktree the
   * provider is actually driving, or the line is counted `malformed` and stored nowhere.
   * That check is what keeps the event ledger bounded, since rows are retired by pairing
   * them with the runs a pass enumerates.
   */
  slug: z.string().min(1).optional(),
  /** The producer's own monotonic coordinate for this event within the run. */
  seq: z.number().int().nonnegative(),
  /** The engine's event record, verbatim and unread. */
  event: boundedRecord(z.string(), z.unknown(), CONDUCTOR_EVENT_MAX_KEYS),
  /** Additive Engineer scope. Absent on every legacy implementation-run envelope. */
  engineerRunId: z.string().min(1).optional(),
  correlationId: z.string().min(1).nullable().optional(),
  engineerAttempt: z.number().int().positive().optional(),
  attemptKey: z.string().min(1).optional(),
});
export type ConductorIngestEnvelope = z.infer<typeof ConductorIngestEnvelopeSchema>;

const EngineerEventBaseSchema = z.object({
  schemaVersion: z.literal(1),
  engineerRunId: z.string().min(1).max(ENGINEER_EVENT_LIMITS.identityChars),
  correlationId: z.string().min(1).max(ENGINEER_EVENT_LIMITS.identityChars).nullable(),
  attemptKey: z.string().min(1).max(ENGINEER_EVENT_LIMITS.identityChars),
  attempt: z.number().int().positive(),
  previousEngineerRunId: z.string().min(1).max(ENGINEER_EVENT_LIMITS.identityChars).nullable(),
  repoRoot: z.string().min(1).max(ENGINEER_EVENT_LIMITS.pathChars),
  revision: z.number().int().positive(),
  ts: z.string().datetime().max(ENGINEER_EVENT_LIMITS.identityChars),
});

const EngineerStepEventSchema = z.object({
  step: z.enum(ENGINEER_STEP_NAMES),
  stepAttempt: z.number().int().positive(),
});

/** Exact known Engineer v1 event payloads. Unknown kinds use the base schema below. */
export const EngineerLifecycleEventSchema = z.discriminatedUnion("type", [
  EngineerEventBaseSchema.extend({
    type: z.literal("engineer_run_created"),
    idea: z.string().min(1).max(ENGINEER_EVENT_LIMITS.textChars),
    readinessRequired: z.literal(true).optional(),
    integrationOwner: z.string().min(1).max(256).optional(),
  }),
  EngineerEventBaseSchema.extend({ type: z.literal("engineer_run_started") }),
  EngineerEventBaseSchema.extend({
    type: z.literal("engineer_routing_selected"),
    project: z.string().min(1).max(ENGINEER_EVENT_LIMITS.identityChars),
  }),
  EngineerEventBaseSchema.extend({
    type: z.literal("engineer_worktree_created"),
    worktreePath: z.string().min(1).max(ENGINEER_EVENT_LIMITS.pathChars),
    branch: z.string().min(1).max(ENGINEER_EVENT_LIMITS.identityChars),
    planSlug: z.string().min(1).max(ENGINEER_EVENT_LIMITS.identityChars),
  }),
  EngineerEventBaseSchema.merge(EngineerStepEventSchema).extend({
    type: z.literal("engineer_step_started"),
    provider: z.string().min(1).max(ENGINEER_EVENT_LIMITS.identityChars).optional(),
    model: z.string().min(1).max(ENGINEER_EVENT_LIMITS.identityChars).optional(),
  }),
  EngineerEventBaseSchema.merge(EngineerStepEventSchema).extend({
    type: z.literal("engineer_step_completed"),
    completion: z.enum(ENGINEER_STEP_COMPLETION_EVIDENCE),
    artifactPaths: z
      .array(z.string().min(1).max(ENGINEER_EVENT_LIMITS.pathChars))
      .max(ENGINEER_EVENT_LIMITS.artifactPaths)
      .optional(),
  }),
  EngineerEventBaseSchema.merge(EngineerStepEventSchema).extend({
    type: z.literal("engineer_step_failed"),
    error: z.string().min(1).max(ENGINEER_EVENT_LIMITS.textChars),
  }),
  EngineerEventBaseSchema.merge(EngineerStepEventSchema).extend({
    type: z.literal("engineer_step_retried"),
    reason: z.string().min(1).max(ENGINEER_EVENT_LIMITS.textChars),
  }),
  EngineerEventBaseSchema.merge(EngineerStepEventSchema).extend({
    type: z.literal("engineer_step_skipped"),
    reason: z.string().min(1).max(ENGINEER_EVENT_LIMITS.textChars),
  }),
  EngineerEventBaseSchema.extend({
    type: z.literal("engineer_land_reconciled"),
    planSlug: z.string().min(1).max(ENGINEER_EVENT_LIMITS.identityChars),
    track: z.enum(["product", "technical"]),
    tier: z.enum(["S", "M", "L"]),
    completed: z.array(z.enum(ENGINEER_STEP_NAMES)),
    skipped: z.array(z.enum(ENGINEER_STEP_NAMES)),
  }),
  EngineerEventBaseSchema.extend({
    type: z.literal("engineer_land_refused"),
    reason: z.string().min(1).max(ENGINEER_EVENT_LIMITS.textChars),
  }),
  EngineerEventBaseSchema.extend({
    type: z.literal("engineer_spec_handoff"),
    planSlug: z.string().min(1).max(ENGINEER_EVENT_LIMITS.identityChars),
    branch: z.string().min(1).max(ENGINEER_EVENT_LIMITS.identityChars),
    prUrl: z.string().url().max(ENGINEER_EVENT_LIMITS.urlChars).nullable(),
    outcome: z.enum(["pr_opened", "local_commit"]),
    state: z.literal("awaiting_spec_merge"),
    retainedCommit: z.string().regex(/^[0-9a-f]{40,64}$/i).optional(),
    retainedAt: z.string().datetime().optional(),
    retentionDeadline: z.string().datetime().optional(),
  }),
  EngineerEventBaseSchema.extend({
    type: z.literal("engineer_run_cancelled"),
    reason: z.string().min(1).max(ENGINEER_EVENT_LIMITS.textChars),
  }),
  EngineerEventBaseSchema.extend({
    type: z.literal("engineer_run_failed"),
    error: z.string().min(1).max(2048),
    class: z.enum(["authentication", "authorization", "remote", "workspace", "tooling", "provider", "unknown"]).optional(),
    code: z.string().min(1).max(ENGINEER_EVENT_LIMITS.identityChars).optional(),
    summary: z.string().min(1).max(240).optional(),
    retryable: z.boolean().optional(),
    remedy: z.string().min(1).max(512).nullable().optional(),
    diagnostic: z.string().min(1).max(2048).nullable().optional(),
  }),
  EngineerEventBaseSchema.extend({
    type: z.literal("engineer_run_settled"),
    outcome: z.literal("awaiting_spec_merge"),
  }),
  EngineerEventBaseSchema.extend({
    type: z.literal("engineer_readiness_checked"),
    status: z.enum(["ready", "blocked", "inconclusive"]),
    code: z.string().min(1).max(ENGINEER_EVENT_LIMITS.identityChars),
    summary: z.string().min(1).max(240),
    checkedCapabilities: z.array(z.string().min(1).max(64)).min(1).max(32),
    retryable: z.boolean(),
    remedy: z.string().min(1).max(512).nullable(),
    diagnostic: z.string().min(1).max(2048).nullable(),
    fingerprint: z.string().min(1).max(128),
    permitted: z.boolean(),
  }),
  EngineerEventBaseSchema.extend({
    type: z.literal("engineer_worktree_retired"),
    worktreePath: z.string().min(1).max(ENGINEER_EVENT_LIMITS.pathChars),
    branch: z.string().min(1).max(ENGINEER_EVENT_LIMITS.identityChars),
    planSlug: z.string().min(1).max(ENGINEER_EVENT_LIMITS.identityChars),
    reason: z.enum(["spec_merged", "spec_closed", "task_cancelled", "retention_expired", "operator_cleanup"]),
    retainedCommit: z.string().regex(/^[0-9a-f]{40,64}$/i).nullable(),
  }),
]);

/** Base parser used to retain future event kinds without letting them move projection state. */
export const UnknownEngineerLifecycleEventSchema = EngineerEventBaseSchema.extend({
  type: z.string().min(1).max(ENGINEER_EVENT_LIMITS.typeChars),
}).passthrough();

/** Bounded identity parser for an Engineer schema version this build does not understand. */
export const UnsupportedEngineerLifecycleEventSchema = EngineerEventBaseSchema.omit({
  schemaVersion: true,
})
  .extend({
    schemaVersion: z.number().int().positive().refine((version) => version !== 1),
    type: z.string().min(1).max(ENGINEER_EVENT_LIMITS.typeChars),
  })
  .passthrough();

/**
 * What one ingest batch did, as the route answers it.
 *
 * Counts rather than a bare 204, because the plugin's whole failure posture is to swallow
 * transport errors quietly - so the only way an operator can find out whether their install
 * is working is to post a batch by hand and read this back. Every line of a batch lands in
 * exactly one of these five.
 */
export interface ConductorIngestOutcome {
  /** Lines the batch contained. */
  received: number;
  /** Events new to the ledger. */
  stored: number;
  /** Events already observed - by an earlier push, or by the file tail. */
  duplicate: number;
  /** Lines that were not a valid envelope. Counted, dropped, never fatal to the batch. */
  malformed: number;
  /** Events for a repository this operator has not consented to. */
  unconsented: number;
}

/**
 * One finished headless run, as the Foreman worker reports it to the daemon.
 *
 * The worker is a separate process and never opens the database, so its share of the app's
 * own token spend reaches the ledger the way everything else it does reaches it: over a
 * route. The daemon's own Inspector runs skip the wire and call the same writer directly.
 *
 * TOKENS ONLY - there is deliberately no cost field. The daemon prices what it is told,
 * because a worker that priced its own runs would be a second place the versioned rate
 * snapshot is applied, and the two would disagree the moment one process was restarted and
 * the other was not. `role` is validated against the shipped tuple rather than accepted as
 * free text: these strings become note keys, and a typo would mint a seventh bucket that
 * looks like a role and answers to nothing.
 *
 * Every count is capped at a number no honest run reaches. The bound is not about a hostile
 * caller - the route is loopback-only - but about a parse bug on either side turning into a
 * ledger row that swamps a day's fleet total and cannot be told from real spend afterwards.
 */
export const SpendModelUsageSchema = z.object({
  modelId: z.string().max(200),
  input: z.number().int().min(0).max(1_000_000_000),
  output: z.number().int().min(0).max(1_000_000_000),
  reasoningOutput: z.number().int().min(0).max(1_000_000_000),
  cacheRead: z.number().int().min(0).max(1_000_000_000),
  cacheWrite: z.number().int().min(0).max(1_000_000_000),
  reportedCostUsd: z.number().min(0).max(100_000).nullable(),
  longContextTokens: z.object({
    input: z.number().int().min(0).max(1_000_000_000),
    output: z.number().int().min(0).max(1_000_000_000),
    cacheRead: z.number().int().min(0).max(1_000_000_000),
    cacheWrite: z.number().int().min(0).max(1_000_000_000),
  }).optional(),
  quotaOnly: z.literal(true).optional(),
});

/**
 * What a reported run was for. A field this build cannot read is dropped rather than refused:
 * the run is already paid for, and a 422 over a label would quarantine real spend.
 */
const spendLink = z.string().min(1).max(2_000).optional().catch(undefined);
const SpendContextSchema = z.object({
  taskId: spendLink,
  conversationKey: spendLink,
  prUrl: spendLink,
  workflowId: spendLink,
  workflowName: spendLink,
  workflowRunId: spendLink,
  round: z.number().int().min(0).max(1_000_000).optional().catch(undefined),
  attemptId: spendLink,
  judgeKey: spendLink,
  judgeName: spendLink,
  job: spendLink,
  effort: EffortLevelSchema.optional().catch(undefined),
  effortModel: spendLink,
  callId: spendLink,
} satisfies Record<keyof LlmSpendContext, z.ZodType>);

const ClaudeCorrectionIdentitySchema = z.object({
  runner: z.literal("claude"),
  runId: z.templateLiteral([z.uuid(), REVIEW_CORRECTION_SPEND_SUFFIX]),
});
export const SpendReportSchema = z.object({
  role: z.enum(LLM_SPEND_ROLES),
  runner: z.string().min(1).max(64),
  runId: z.string().min(1).max(200),
  otelSessionId: z.string().uuid().optional(),
  ts: z.number().int().positive(),
  models: z.array(SpendModelUsageSchema).min(1).max(32),
  context: SpendContextSchema.optional().catch(undefined),
}).refine(report => report.otelSessionId === undefined || ClaudeCorrectionIdentitySchema.safeParse(report).success,
  { path: ["otelSessionId"], message: "A separate OTel session ID requires a Claude review correction" });
export type SpendReportBody = z.infer<typeof SpendReportSchema>;

// ---- Foreman session work queues ----

/**
 * A worker's leased heartbeat. `workerId` identifies the process so the daemon
 * can tell "the leader renewed" from "a second worker is trying to take over" -
 * which the old bare heartbeat (one module-global timestamp) could not do at all:
 * it just got beaten twice, and two workers would both draacross the sessions.
 */
export const ForemanHeartbeatSchema = z.object({
  workerId: z.string().min(1),
  liveWork: z.object({ kind: z.enum(["acquire", "release"]), id: z.uuid() }).optional(),
});
export type ForemanHeartbeat = z.infer<typeof ForemanHeartbeatSchema>;

/**
 * The worker's bounded projection of its process-local backlog planner circuit.
 * The daemon keeps this in memory only; accepting the report never makes the worker a
 * database writer or gives the daemon a second scheduler state machine.
 */
export const ForemanPlannerHealthReportSchema = z.object({
  workerId: z.string().min(1).max(256),
  state: z.enum(["healthy", "degraded"]),
  runner: z.enum(LLM_RUNNER_IDS),
  model: z.string().min(1).max(200),
  failureCount: z.number().int().min(0).max(1_000_000),
  lastError: z.string().max(400).nullable(),
  nextRetryAt: z.number().int().nonnegative().nullable(),
});
export type ForemanPlannerHealthReport = z.infer<typeof ForemanPlannerHealthReportSchema>;

/** A body is still schema-checked even though retry needs no operator options. */
export const ForemanPlannerRetrySchema = z.object({}).strict();

/** A live leader atomically claims one outstanding operator retry. */
export const ForemanPlannerRetryClaimSchema = z.object({
  workerId: z.string().min(1).max(256),
  retryGeneration: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
}).strict();
export type ForemanPlannerRetryClaim = z.infer<typeof ForemanPlannerRetryClaimSchema>;

/** Process-local daemon signal polled by the worker; it is not scheduler state. */
export interface ForemanPlannerControl {
  retryGeneration: number;
  /** Worker that consumed this generation, or null while it is waiting for a live leader. */
  retryClaimedBy: string | null;
  /** Changes on daemon restart so a live worker republishes its in-memory health. */
  projectionEpoch: string;
}

/** The daemon's answer to a leased heartbeat: are you the leader, and until when. */
export interface ForemanLeaseResult {
  leader: boolean;
  expiresAt: number;
  /** The worker that currently holds the lease (yours or someone else's). */
  holder: string;
  /** Present once the daemon can own timed Foreman work. */
  liveRun?: "unbounded" | "live" | "draining";
}

/** Relative duration of a timed work grant, measured by the daemon before sending it. */
export const FOREMAN_LIVE_REMAINING_MS_HEADER = "x-mission-foreman-live-remaining-ms";

/** Cap on an item's intent: it gets typed into a pane, so it can't be unbounded. */
export const INTENT_MAX = 8000;

/**
 * `PUT /api/sessions/:id/intent` (docs/plans/editable-intent, plan section 2): replace a session's
 * intent with `objective`, or revert the change `revertChangeId` names. Either is refused unless
 * `expectedObjectiveVersion` is still the Goal's. `intentClick` is the request id of a desktop click
 * armed for this session (contract C7); it labels the change `desktop` and authorizes nothing.
 * `mctl` sends the same body, without `intentClick`, to `POST /dispatch/tasks/:taskId/intent`.
 */
const IntentEditBase = {
  expectedObjectiveVersion: z.number().int().nonnegative(),
  /**
   * The id of the newest History row when the draft was opened, or null for none. Optional; when
   * given, an edit is refused as stale unless it still names the newest row, which also catches a
   * text change that kept the version and a rebound conversation that restarted at version 1.
   */
  expectedChangeId: z.number().int().positive().nullable().optional(),
  intentClick: z.uuid().optional(),
};
export const IntentEditSchema = z.union([
  z.strictObject({ objective: z.string().max(INTENT_MAX), ...IntentEditBase }),
  z.strictObject({ revertChangeId: z.number().int().positive(), ...IntentEditBase }),
]);
export type IntentEdit = z.infer<typeof IntentEditSchema>;

/**
 * `PUT /api/tasks/:id/intent-stop-asking` (plan section 5): turn the task's stop-asking grant on or
 * off. `sessionId` names the conversation whose History records the change; `intentClick` labels a
 * desktop click (contract C7). `mctl` sends `{ enabled }` to `POST /dispatch/tasks/:taskId/intent-stop-asking`.
 */
export const IntentStopAskingSchema = z.strictObject({
  enabled: z.boolean(),
  sessionId: z.string().min(1).max(200),
  intentClick: z.uuid().optional(),
});
export type IntentStopAskingRequest = z.infer<typeof IntentStopAskingSchema>;
export const DispatchIntentStopAskingSchema = z.strictObject({ enabled: z.boolean() });

/**
 * `POST /api/workflow-runs/:id/adopt-intent` (plan section 6): apply the conversation's current
 * intent to a run in progress that is behind. `expectedObjectiveVersion` must still be the Goal's;
 * `intentClick` labels a desktop click armed for the run's session (contract C7). `mctl` sends
 * `{ expectedObjectiveVersion }` to `POST /dispatch/tasks/:taskId/adopt-intent`.
 */
export const IntentAdoptSchema = z.strictObject({
  expectedObjectiveVersion: z.number().int().nonnegative(),
  intentClick: z.uuid().optional(),
});
export type IntentAdoptRequest = z.infer<typeof IntentAdoptSchema>;
export const DispatchIntentAdoptSchema = z.strictObject({
  expectedObjectiveVersion: z.number().int().nonnegative(),
});

/** The most a session's reason for proposing an intent change may hold. */
export const INTENT_PROPOSAL_REASON_MAX = 2000;

/** `POST /mcp/intent/read`: the calling session's own intent (`get_intent`). */
export const McpIntentReadSchema = z.object({
  env: EnvSchema,
  sessionId: z.string().nullable().optional().default(null),
  cwd: z.string().nullable().optional().default(null),
});

/** `POST /mcp/intent/propose`: the calling session proposes a new intent (`propose_intent_change`). */
export const McpIntentProposeSchema = McpIntentReadSchema.extend({
  proposedIntent: z.string().trim().min(1).max(INTENT_MAX),
  reason: z.string().trim().min(1).max(INTENT_PROPOSAL_REASON_MAX),
});

/**
 * Cap on one repo-relative path in a request. The OS won't hand out a longer one -
 * this matches the tightest mainstream PATH_MAX (darwin's 1024; linux allows 4096) -
 * and these are relative to the repo root, so a real path has room to spare.
 */
const REQUEST_PATH_MAX = 1024;
/**
 * Cap on how many paths one request may carry. Sits above `readStandards`'s own
 * MAX_CHANGED_PATHS (1000), which reports what it dropped - so the schema bounds the
 * request without pre-empting the honest truncation the bundle already reports.
 */
const MAX_REQUEST_PATHS = 5000;

/** Add one work item to a session's queue. */
export const AddWorkItemSchema = z.object({
  intent: z.string().min(1).max(INTENT_MAX),
});
export type AddWorkItem = z.infer<typeof AddWorkItemSchema>;

/**
 * Edit a waiting item. `revision` is a compare-and-swap token, not decoration:
 * without it the UI would happily let someone edit an item Foreman has already
 * typed into a pane. The route 409s when it doesn't match (or the item has left
 * `queued`/`proposed`).
 */
export const EditWorkItemSchema = z.object({
  intent: z.string().min(1).max(INTENT_MAX),
  revision: z.number().int().min(0),
});
export type EditWorkItem = z.infer<typeof EditWorkItemSchema>;

/** Delegated approval binds consent to the proposal the controller inspected. */
export const ApproveWorkItemSchema = z.object({
  revision: EditWorkItemSchema.shape.revision,
}).strict();

/** The most items one reorder may name: far past any queue a person curates by hand. */
export const QUEUE_REORDER_MAX = 5_000;

/** Reorder a queue: the full id list in the new authored order, renumbered in a txn. */
export const ReorderQueueSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(QUEUE_REORDER_MAX),
});
export type ReorderQueue = z.infer<typeof ReorderQueueSchema>;

/**
 * The repo-relative paths an item's diff touched - which standards docs apply.
 *
 * A body rather than `path=` query params because the list is derived from a patch
 * capped at 1.2MB and so has no small bound: encoded into a URL, a large refactor's
 * paths overrun Node's default 16KB header limit and the request never arrives.
 * `readStandards` bounds how many it will actually walk, and reports the drop.
 */
export const StandardsRequestSchema = z.object({
  /**
   * Both bounds are load-bearing, and the per-string one especially so.
   *
   * `readStandards` climbs `dirname` from every path to the repo root, pushing an
   * entry per level, so its cost is quadratic in a path's DEPTH - and
   * MAX_CHANGED_PATHS bounds only how many paths it walks, never how deep any one of
   * them goes. A single ~16KB path of nested segments blocks the daemon's event loop
   * for seconds and a slightly longer one exhausts its heap, taking every session
   * down with it. The routes are loopback-only so this is hardening rather than a
   * live exploit, but an unbounded array of unbounded strings is out of step with
   * every sibling schema here, and no real path notices the bound.
   *
   * They bound one path's depth and the number of paths; they do NOT bound the
   * PRODUCT, which is what the climb actually costs. `readStandards` owns that with
   * MAX_WALKED_DIRS - the bound has to live where the walking happens.
   */
  paths: z.array(z.string().max(REQUEST_PATH_MAX)).max(MAX_REQUEST_PATHS),
});
export type StandardsRequest = z.infer<typeof StandardsRequestSchema>;

/**
 * Cap on a recorded base sha. A full sha is 40 hex chars and the worker sources this
 * from `rev-parse`, so this is pure headroom - it exists so the two routes that write
 * the identical field bound it identically.
 */
const BASE_SHA_MAX = 64;

/**
 * The worker's durable state write for one item. Everything the machine decides
 * lands through here, so the daemon stays the only writer of the DB.
 *
 * `sentAt` and `recoveredAt` are deliberately ABSENT: both are clocks the server
 * owns. `sentAt` is compared against `lastActivity` (which the registry stamps
 * from the hook payload) to detect pickup, so the two must share a clock - the
 * `/inject`-then-`markSent` and `/recover` routes stamp them, keeping that true by
 * construction rather than by coincidence.
 */
export const SetWorkItemStateSchema = z
  .object({
    state: z
      .enum([
        "queued",
        "proposed",
        "sending",
        "awaiting_pickup",
        "in_progress",
        "verifying",
        "verified",
        "escalated",
        "cancelled",
      ])
      .optional(),
    round: z.number().int().min(0).optional(),
    baseSha: z.string().max(BASE_SHA_MAX).nullable().optional(),
    transcriptAnchor: z.number().int().min(0).nullable().optional(),
    gaps: z
      .array(
        z.object({
          id: z.string().min(1),
          severity: z.enum(["blocking", "advisory"]),
          kind: z.enum(["incomplete", "untested", "standards", "regression", "unverified"]),
          path: z.string(),
          detail: z.string(),
          fix: z.string(),
          strikes: z.number().int().min(0),
          firstSeenRound: z.number().int().min(0),
        }),
      )
      // The verifier carries a handful into each round; this only refuses an absurd list.
      .max(500)
      .optional(),
    sendAttempts: z.number().int().min(0).optional(),
    /** The daemon-issued sending stamp to match when a drain refusal left a resend unstarted. */
    refundDrainedResendAt: z.number().int().min(0).optional(),
    verifyFailures: z.number().int().min(0).optional(),
    escalationReason: z.string().nullable().optional(),
    lastVerdict: z.string().nullable().optional(),
    proposedPayload: z.string().nullable().optional(),
  })
  .refine((o) => Object.keys(o).length > 0, { message: "empty item update" })
  .refine((o) => o.refundDrainedResendAt === undefined || Object.keys(o).length === 1, {
    message: "a drain refund cannot be combined with another item update",
  });
export type SetWorkItemState = z.infer<typeof SetWorkItemStateSchema>;

/**
 * Cap on a note key in a request. A key is `agentSessionId ?? syntheticId` - a UUID
 * or a short synthetic token - so this is orders of magnitude of headroom, and it
 * keeps an unbounded string out of a SQL lookup + a `Set` probe on the daemon's one
 * synchronous handle.
 */
const NOTE_KEY_MAX = 256;

/**
 * Stamp an item as delivered, with the evidence scope it was sent at.
 *
 * Schema'd rather than hand-checked because `transcriptAnchor` is a BOUND, not a
 * shape: an unvalidated negative anchor doesn't reach `readSync` (the transcript
 * route guards `since >= 0`) - it falls through to the default head+tail window, so
 * the verify scope silently degrades from "this item's turns" to "the last 48
 * turns". A verifier judging cumulative work it was never scoped to invents gaps,
 * which is exactly the quiet fail-open the evidence-first design exists to avoid.
 * `SetWorkItemStateSchema` already validates this identical field this identical way.
 */
export const MarkItemSentSchema = z.object({
  baseSha: z.string().max(BASE_SHA_MAX).nullable().default(null),
  transcriptAnchor: z.number().int().min(0).nullable().default(null),
});
export type MarkItemSent = z.infer<typeof MarkItemSentSchema>;

/** Re-attach an orphaned queue onto a live session: the key to move off. */
export const ReattachQueueSchema = z.object({
  noteKey: z.string().min(1).max(NOTE_KEY_MAX),
});
export type ReattachQueue = z.infer<typeof ReattachQueueSchema>;

const PromptedHandoffIdentitySchema = z.object({
  logicalKey: z.string().min(1).max(NOTE_KEY_MAX),
  generation: z.number().int().min(1),
});

/** Record a wrap-up answer or Foreman's receipt for a prompted direct handoff. */
export const WrapupSchema = z.object({
  // INTENT_MAX like every sibling that carries human text, and for the same reason:
  // the answer is delivered into a pane. The panel injects it (already capped) before
  // recording it here, so today that bound is incidental to the flow rather than
  // enforced at the boundary - and the boundary is where it belongs, since this value
  // is persisted and re-served on every queue read the worker polls.
  answer: z.string().max(INTENT_MAX).nullable(),
  expectedDirectHandoff: PromptedHandoffIdentitySchema.optional(),
});
export type Wrapup = z.infer<typeof WrapupSchema>;

const SessionIntentGuardSchema = z.object({
  objective: z.string().trim().min(1).max(INTENT_MAX),
  objectiveVersion: z.number().int().min(1),
  promptRevision: z.number().int().min(1),
  episodeKey: z.string().min(1).max(200),
}).refine(
  (intent) => intent.episodeKey === `intent:${intent.objectiveVersion}:${intent.promptRevision}`,
  { message: "Intent episode key does not match its revisions" },
);

/**
 * The intent Foreman's mismatch card judged, exactly as `resolvedSessionIntent` gave it: the daemon
 * compares it whole with the Goal's, so it is neither trimmed nor held to the editor's `INTENT_MAX`
 * (a resolved objective is not). The ceiling only bounds the request.
 */
const MISMATCH_INTENT_OBJECTIVE_MAX = 1_000_000;
const MismatchIntentGuardSchema = z.object({
  objective: z.string().min(1).max(MISMATCH_INTENT_OBJECTIVE_MAX),
  objectiveVersion: z.number().int().min(1),
  promptRevision: z.number().int().min(1),
  episodeKey: z.string().min(1).max(200),
}).refine(
  (intent) => intent.episodeKey === `intent:${intent.objectiveVersion}:${intent.promptRevision}`,
  { message: "Intent episode key does not match its revisions" },
);

/**
 * `POST /api/sessions/:id/intent/mismatch` (docs/plans/editable-intent, phase 4): Foreman files its
 * mismatch card. `expectedIntent` is the intent it judged; the daemon refuses the filing once that is
 * no longer the Goal's. Only Foreman's own client may send it.
 */
export const FileIntentMismatchSchema = z.strictObject({
  expectedIntent: MismatchIntentGuardSchema,
  trigger: z.enum(INTENT_MISMATCH_TRIGGERS),
  reason: z.string().trim().min(1).max(INTENT_MISMATCH_REASON_MAX),
  gaps: z.array(z.string().trim().min(1).max(INTENT_MISMATCH_GAP_MAX)).max(INTENT_MISMATCH_GAPS_MAX),
  proposedIntent: z.string().trim().min(1).max(INTENT_MAX),
});
export type FileIntentMismatch = z.infer<typeof FileIntentMismatchSchema>;

/**
 * Stamp the wrap-up ask.
 *
 * `clearAnswer` says this ask opens a NEW question, so any recorded answer on the row
 * is an answer to a previous one and must go in the same write. Only the `prompted`
 * trigger sets it: that trigger fires once per episode, and its second episode lands on
 * a row that may already carry an answer (its own earlier auto-send, or a human's drain
 * answer) - and since the card renders only while `wrapupAnswer` is null, the stale
 * value would swallow the new ask outright. Optional, and absent by default, because the
 * DRAIN path must never set it: there the answer it would clear is the answer to the
 * very ask being raised.
 */
export const WrapupAskedSchema = z.object({
  clearAnswer: z.boolean().optional(),
  expectedIntent: SessionIntentGuardSchema.nullable().optional(),
  retire: z.literal(true).optional(),
});
export type WrapupAsked = z.infer<typeof WrapupAskedSchema>;

/**
 * Which automated prompted handoff a consumption is authorizing, if any.
 *
 * Derived from the shared registry rather than restated, the same way `AGENT_TYPES` and
 * `SESSION_RUNTIMES` are, so the wire vocabulary, the union and the column can never
 * become three different lists.
 */
export const PromptedDirectHandoffKindSchema = z.enum(PROMPTED_DIRECT_HANDOFF_KINDS);

/** Bounds on the stored reason. See `PromptedCompletionDispositionSchema`. */
export const PROMPTED_DECISION_SUMMARY_MAX = 2000;
export const PROMPTED_DECISION_GAPS_MAX = 3;
export const PROMPTED_DECISION_GAP_ID_MAX = 120;
export const PROMPTED_DECISION_GAP_PATH_MAX = 400;
export const PROMPTED_DECISION_GAP_DETAIL_MAX = 600;

/**
 * WHY a consumption is happening, supplied by the caller and stored beside the generation
 * it consumes.
 *
 * The caller sends only the REASON. `logicalKey` and `generation` are not accepted here:
 * the daemon already re-verified both against live lifecycle state at this boundary, so
 * taking them from the request would let a caller label a decision with a key or a
 * generation the write did not actually spend. The stored
 * `PromptedCompletionDecision` is composed from the verified values instead, which is what
 * makes "the decision belongs to the consumed generation" a property of the transaction
 * rather than a claim a reader has to trust.
 *
 * Every bound is enforced here and not merely hoped for: the summary and gap text are
 * model-authored, they are persisted onto a row every queue read re-serves, and Phase 2
 * types the gaps back into a tool-enabled agent.
 */
export const PromptedCompletionDispositionSchema = z.object({
  outcome: z.enum(PROMPTED_COMPLETION_OUTCOMES),
  summary: z.string().max(PROMPTED_DECISION_SUMMARY_MAX).default(""),
  gaps: z
    .array(
      z.object({
        id: z.string().min(1).max(PROMPTED_DECISION_GAP_ID_MAX),
        severity: z.enum(["blocking", "advisory"]).optional(),
        kind: z.enum(["incomplete", "untested", "standards", "regression", "unverified"]).optional(),
        path: z.string().max(PROMPTED_DECISION_GAP_PATH_MAX).default(""),
        detail: z.string().min(1).max(PROMPTED_DECISION_GAP_DETAIL_MAX),
        strikes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
      }),
    )
    .max(PROMPTED_DECISION_GAPS_MAX)
    .optional()
    .default([]),
  /**
   * A review-artifact retire on a session whose Foreman Complete binding is still waiting to
   * start (`PromptedCompletionDecision.bindingPending`). Only `retired` may carry it.
   */
  bindingPending: z.literal(true).optional(),
}).refine(
  // Only a verifier verdict produces gaps. A `retired` or `empty` consumption carrying
  // "blocking gaps" would hand Phase 2 feedback no model ever wrote.
  (decision) => decision.outcome === "held" || decision.gaps.length === 0,
  { message: "Only a held prompted completion may carry blocking gaps" },
).refine(
  (decision) => decision.bindingPending === undefined || decision.outcome === "retired",
  { message: "Only a retired prompted completion may say its binding is pending" },
);
export type PromptedCompletionDisposition = z.infer<typeof PromptedCompletionDispositionSchema>;

/**
 * Consume one completed work-cycle generation for the `prompted` trigger.
 *
 * The daemon compares every field again at the write boundary. A worker result from a
 * rotated conversation, changed intent, restarted turn, or newer completion therefore
 * cannot spend either the stale or current generation.
 */
/**
 * Correct a recorded direct handoff whose instruction never reached the agent.
 *
 * The REASON only - no disposition, and no way to name one. The single legal transition is
 * `direct_handoff` -> `direct_handoff_undelivered` for the generation the row already
 * consumed, and the daemon derives both ends from stored state, so this route cannot be
 * used to write a decision, to spend a generation, or to relabel one that stopped for some
 * other reason.
 */
export const PromptedHandoffUndeliveredSchema = PromptedHandoffIdentitySchema;
export type PromptedHandoffUndelivered = z.infer<typeof PromptedHandoffUndeliveredSchema>;

/** Bounds for the recovery projection and its loopback mutation requests. */
export const PROMPTED_RECOVERY_PAYLOAD_SUMMARY_MAX = 600;
export const PROMPTED_RECOVERY_ATTEMPT_MAX = 4;

const PromptedRecoveryIdentitySchema = z.object({
  taskId: z.string().min(1).max(200),
  logicalKey: z.string().min(1).max(NOTE_KEY_MAX),
  generation: z.number().int().min(1),
  episodeKey: z.string().min(1).max(200).nullable().optional(),
  decisionGeneration: z.number().int().min(1).nullable(),
  decisionOutcome: z.enum(PROMPTED_COMPLETION_OUTCOMES).nullable(),
  reason: z.enum(PROMPTED_RECOVERY_REASONS),
  postPr: z.object({ url: z.string().min(1).max(4096), fingerprint: z.string().regex(/^[0-9a-f]{40}$/) }).optional(),
  attempt: z.number().int().min(1).max(PROMPTED_RECOVERY_ATTEMPT_MAX),
  marker: z.string().min(1).max(200),
});

/** Whole persisted recovery projection. Readers reject contradictions rather than coerce. */
export const PromptedRecoveryStateSchema = PromptedRecoveryIdentitySchema.extend({
  claimedAt: z.number().int().nonnegative(),
  nextEligibleAt: z.number().int().nonnegative().nullable(),
  lastDelivery: z.enum(PROMPTED_RECOVERY_DELIVERY_STATES),
  payloadSummary: z.string().max(PROMPTED_RECOVERY_PAYLOAD_SUMMARY_MAX),
}).refine(
  (state) => (state.decisionGeneration === null) === (state.decisionOutcome === null),
  { message: "Recovery decision generation and outcome must be present together" },
).refine(
  (state) => state.postPr
    ? state.reason === "held_gaps" && state.decisionOutcome === "held"
      && state.decisionGeneration === state.generation && state.attempt === 1
      && state.lastDelivery !== "escalated" && state.nextEligibleAt === null
    : state.attempt === 4
    ? state.lastDelivery === "escalated" && state.nextEligibleAt === null
    : state.lastDelivery !== "escalated" && state.nextEligibleAt !== null,
  { message: "Recovery escalation state contradicts its attempt" },
);

/** Claim one exact recovery attempt before anything reaches the child session. */
export const PromptedRecoveryClaimSchema = PromptedRecoveryIdentitySchema.extend({
  payloadSummary: z.string().max(PROMPTED_RECOVERY_PAYLOAD_SUMMARY_MAX),
  /** Selects which daemon policy admitted the claim; it is request context, not ledger identity. */
  deliveryRoute: z.enum(["shepherd", "immediate-held"]).optional(),
});
export type PromptedRecoveryClaim = z.infer<typeof PromptedRecoveryClaimSchema>;

/**
 * Resolve the delivery knowledge for one exact claim. Unknown outcomes deliberately make
 * no second request and remain `unknown`, which is the conservative durable answer.
 */
export const PromptedRecoveryDeliverySchema = PromptedRecoveryIdentitySchema.extend({
  delivery: z.enum(["delivered", "confirmed_undelivered"]),
});
export type PromptedRecoveryDelivery = z.infer<typeof PromptedRecoveryDeliverySchema>;

export const PromptedWrapupSchema = z.object({
  logicalKey: z.string().min(1).max(NOTE_KEY_MAX),
  generation: z.number().int().min(1),
  expectedIntent: SessionIntentGuardSchema,
  expectedPlanPublication: PlanPublicationContextSchema.optional(),
  // The human-decision path must consume the generation and raise its Ship it?
  // card in one durable write. If that write fails, neither fact lands and the worker
  // can retry the whole verified boundary on its next unhurried tick.
  ask: z.boolean().optional().default(false),
  // The caller is about to type the direct shipping instruction, and wants that fact
  // recorded in the SAME write that consumes the generation. Mark-before-inject: if
  // this write fails nothing was typed, and if the injection then fails the handoff is
  // still recorded, because a retried direct injection IS the double push.
  //
  // A constrained kind rather than a boolean so the durable row says which handoff it
  // was. Foreman supplies it over this route; Foreman never writes SQLite itself.
  directHandoff: PromptedDirectHandoffKindSchema.nullable().optional().default(null),
  // WHY this generation stopped here, written in the same statement that consumes it.
  //
  // Nullable and defaulted for WIRE compatibility only - a request from a build that
  // predates this field still consumes, and consuming CLEARS any stale decision rather
  // than leaving one that claims to describe a generation it never saw. Nothing
  // synthesizes a reason from the shape of the request: a `held` invented for a caller
  // that never said so is exactly the false state Phase 2 would then act on. Every
  // in-repository caller passes one, and `ForemanClient.consumePromptedGeneration`
  // requires it in its signature so a new call site cannot forget.
  decision: PromptedCompletionDispositionSchema.nullable().optional().default(null),
}).refine(
  (body) => !(body.ask && body.directHandoff),
  { message: "A prompted consumption cannot both raise the Ship it? card and hand off to direct shipping" },
).refine(
  // The two action latches and the recorded reason are three views of ONE consumption, so
  // a request that disagrees with itself is refused rather than half-applied. Checked on
  // the wire because this is the boundary where the caller's intent is still legible.
  // BOTH directions. An action without its reason is a consumption nobody can explain; a
  // reason without its action is worse, because it is a consumption that describes an event
  // that never happened. The second is the one a one-way check misses: `asked` with no card
  // raised, or `direct_handoff` with no latch written and therefore nothing that could have
  // been typed, both persist as decisions Phase 2 would read as work already handed over.
  (body) => !body.decision || body.ask === (body.decision.outcome === "asked"),
  { message: "The asked outcome and the Ship it? card are one consumption: record both or neither" },
).refine(
  (body) => !body.decision || Boolean(body.directHandoff) === (body.decision.outcome === "direct_handoff"),
  { message: "The direct_handoff outcome and the handoff latch are one consumption: record both or neither" },
).refine(
  // `workflow_claimed` is written only inside the Workflow claim transaction, which never
  // travels over this route. Accepting it here would let an ordinary consume forge a claim
  // that no run exists for.
  (body) => body.decision?.outcome !== "workflow_claimed",
  { message: "Only the Workflow claim transaction may record a workflow_claimed outcome" },
).refine(
  // `direct_handoff_undelivered` is a CORRECTION, reachable only from a stored
  // `direct_handoff` for a generation this route already consumed. A consumption that
  // opened with it would be claiming an injection failed that nothing ever attempted.
  (body) => body.decision?.outcome !== "direct_handoff_undelivered",
  { message: "Only the undelivered-handoff correction may record a direct_handoff_undelivered outcome" },
);
export type PromptedWrapup = z.infer<typeof PromptedWrapupSchema>;

/** Maximum text one conversation submission may carry through bracketed paste. */
export const CONVERSATION_TEXT_MAX_LENGTH = 100_000;

/**
 * Deliver a whole (possibly multi-line) prompt into a session's input as ONE
 * submission, via bracketed paste. Distinct from SendTextSchema because `/send`
 * types literally, where every embedded newline submits - so it cannot deliver a
 * multi-line intent or a bulleted gap list at all.
 */
const GoalAmendmentEditSchema = z.object({
  replaces: z.string().min(1).max(INTENT_MAX),
  replacement: z.string().min(1).max(4000),
}).strict();
export const InjectPromptSchema = z.object({
  /** Recheck the claimed PR and live owners at the transport boundary. */
  postPrHoldMarker: z.string().min(1).max(200).optional(),
  proposeGoalAmendment: GoalAmendmentEditSchema.optional(),
  /** A one-send choice. Omit to check the command in the delivered words, false to suppress it. */
  answerAloud: z.boolean().optional(),
  /** Command classification before attachments, trimming, or clipboard edits changed the delivered text. */
  answerCommand: z.boolean().optional(),
  /** The queued row this draft was recalled from. A recalled spoken message stays a voice request. */
  recalledTurnId: z.string().min(1).max(256).optional(),
  codeRabbit: z.object({ prKey: z.string().min(1).max(512), observationId: z.string().guid() }).optional(),
  /**
   * A Stacked pull requests prompt or broken-stack action, by identity only (see
   * `StackPromptRequest`). The daemon replaces `text` with the prompt it builds from the pull
   * request row, claims a catch-up or restack before typing it, and refuses anything the
   * child no longer needs.
   */
  stack: z.object({
    prKey: z.string().min(1).max(512),
    kind: z.enum(["catch-up", "restack", "recover-merge", "move-onto-main", "reopen-against-main", "reopen-on-parent"]),
    tip: z.string().min(1).max(128).nullable(),
  }).optional(),
  text: z.string().min(1).max(CONVERSATION_TEXT_MAX_LENGTH),
  /** Human conversation composers opt into the editable outbox by default. */
  buffer: z.boolean().optional().default(true),
  /**
   * Who is typing. Defaults to the human, because that's who almost every caller is and
   * because claiming to be Foreman is the answer that colours a turn - a caller that
   * forgets the field should under-claim, not over-claim.
   *
   * The daemon is the only place this is knowable at all: by the time the text reaches
   * the pane it's just keystrokes, and the transcript records it as a plain user turn
   * indistinguishable from one a person typed. Round 0 of a work item is the human's
   * intent delivered VERBATIM, so no marker can be added to the text itself.
   *
   * Shared with `SendTextSchema` - see `PromptOriginSchema`.
   */
  origin: PromptOriginSchema,
});
export type InjectPrompt = z.infer<typeof InjectPromptSchema>;

/** *Wait for a replacement* on a broken stack: let a replacement parent take the child over. */
export const StackAwaitReplacementSchema = z.object({
  prKey: z.string().min(1).max(512),
  wait: z.boolean(),
});

/** Transient browser presence used only to keep Foreman clear of a human draft. */
export const ComposerActivitySchema = z.object({
  /** One id per dashboard tab, so one tab cannot clear another tab's focus. */
  clientId: z.string().min(1).max(100),
  focused: z.boolean(),
  /** True when this report follows an edit to the composer value. */
  typed: z.boolean().optional().default(false),
});
export type ComposerActivity = z.infer<typeof ComposerActivitySchema>;

/**
 * What `POST /api/sessions/:id/retro` did, discriminated because the two arms are different
 * events with different follow-ups.
 *
 * `delivered` is the source plan's R1: the session that did the work was asked to run its own
 * retrospective, and the next thing a human sees is that session talking to them. `dispatched`
 * is R3, taken when the session can no longer be typed into: a retro task is filed against the
 * repository, and the next thing a human sees is a backlog card. `started` and `queued`
 * are the post-merge split: both name the one separate follow-up task while distinguishing
 * an accepted launch from a synchronous launch refusal that left the task recoverable.
 *
 * A `kind` field rather than a shape test, so a caller never has to infer which happened from
 * which fields are present. The union may GAIN arms and fields; a published arm keeps its
 * spelling, because the dashboard's retro affordances are built against these names.
 */
export type RetroResponse =
  | {
    kind: "delivered";
    sessionId: string;
    /** The delivered packet's SHA-256, correlating this call with the turn it produced. */
    payloadSha256: string;
    /**
     * Whether the submit was OBSERVED. False is "no news" and never "it failed" - the text
     * may be sitting in the composer - so it must not drive a retry.
     */
    submitVerified: boolean;
  }
  | { kind: "dispatched"; task: Task }
  | { kind: "started"; task: Task }
  | { kind: "queued"; task: Task; reason: string };

/** CAS guard for a pending-turn action selected from the current session projection. */
export const PendingTurnRevisionSchema = z.object({
  revision: z.number().int().min(0),
});
export const PendingTurnDeliverSchema = PendingTurnRevisionSchema.extend({
  action: z.enum(["steer", "interrupt"]),
});
export type PendingTurnRevision = z.infer<typeof PendingTurnRevisionSchema>;

/** A checkout-relative file path. The daemon still performs canonical containment checks. */
export const SessionFilePathSchema = z.object({
  path: z.string().min(1).max(4096),
});
export type SessionFilePath = z.infer<typeof SessionFilePathSchema>;

/**
 * Autosave one existing text file. `expectedRevision` is the SHA-256 returned by the
 * last read/save; it makes a write a compare-and-swap instead of silently replacing an
 * agent's concurrent edit.
 */
export const SaveSessionFileSchema = z.object({
  path: z.string().min(1).max(4096),
  text: z.string().max(2 * 1024 * 1024),
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
});
export type SaveSessionFile = z.infer<typeof SaveSessionFileSchema>;

/**
 * Hand one checkout file to an application outside Mission Control.
 *
 * `target` is the registry's id, not a command: `z.enum(OPEN_TARGET_IDS)` is what keeps
 * "which application" a closed set the daemon resolves for itself, so no part of a request
 * ever becomes part of an argv. The path takes the same route as a read - the daemon
 * realpaths it inside the session's checkout before anything is launched.
 */
export const OpenSessionFileSchema = z.object({
  path: z.string().min(1).max(4096),
  target: z.enum(OPEN_TARGET_IDS),
});
export type OpenSessionFile = z.infer<typeof OpenSessionFileSchema>;

/**
 * Open a terminal on a session's checkout - a shell, or that session's own agent CLI
 * resumed on its conversation.
 *
 * Both fields are CLOSED ENUMS, and neither carries anything that reaches an argv.
 * `backend` names a registered adapter the daemon resolves for itself, the way
 * `OpenSessionFileSchema.target` does. `payload` picks between two argvs the daemon
 * composes - the operator's shell from the DAEMON's environment, or the harness's own
 * resume argv - so a request can say which of two things to run and never what to run.
 * A free-text command here would be remote code execution on the daemon's host.
 */
export const EndManagedEpisodeSchema = z.object({
  expectedSessionId: z.string().min(1),
  expectedTaskId: z.string().min(1).nullable(),
  expectedDisposition: z.enum(MANAGED_END_DISPOSITIONS),
});

export type EndManagedEpisode = z.infer<typeof EndManagedEpisodeSchema>;

/** Restore a recovery diff to a separate checkout at an absolute path the daemon validates. */
export const RestoreRecoveryItemSchema = z.object({
  destination: z.string().min(1).max(4096),
}).strict();

export const LaunchSessionTerminalSchema = z.object({
  backend: z.enum(TERMINAL_BACKEND_IDS),
  payload: z.enum(["shell", "agent"]),
});
export type LaunchSessionTerminal = z.infer<typeof LaunchSessionTerminalSchema>;

// ---- Workflows and Personas -------------------------------------------------

const workflowUtf8 = new TextEncoder();
const utf8AtMost = (value: string, max: number): boolean => workflowUtf8.encode(value).byteLength <= max;
const jsonAtMost = (value: unknown, max: number): boolean =>
  utf8AtMost(JSON.stringify(value), max);

const PersonaNameSchema = z.string().trim().min(1).max(WORKFLOW_LIMITS.personaName);
const PersonaDescriptionSchema = z.string().max(WORKFLOW_LIMITS.personaDescription);

/** Exact Markdown: validation observes it but never transforms it. */
export const PersonaGuidanceSchema = z
  .string()
  .refine((value) => value.trim().length > 0, { message: "Persona guidance cannot be empty" })
  .refine((value) => utf8AtMost(value, WORKFLOW_LIMITS.personaGuidanceBytes), {
    message: `Persona guidance exceeds ${WORKFLOW_LIMITS.personaGuidanceBytes} UTF-8 bytes`,
  });


export const UpdatePersonaRepositoryAccessSchema = z.strictObject({
  expectedAccessRevision: z.number().int().nonnegative(),
  repositoryAccess: z.enum(PERSONA_REPOSITORY_ACCESS_MODES),
});

export const CreatePersonaSchema = z.object({
  repositoryAccess: z.enum(PERSONA_REPOSITORY_ACCESS_MODES).optional(),
  name: PersonaNameSchema,
  description: PersonaDescriptionSchema.optional().default(""),
  guidanceMarkdown: PersonaGuidanceSchema,
  runner: z.enum(LLM_RUNNER_IDS).nullable().optional().default(null),
  model: ModelIdSchema.nullable().optional().default(null),
  // Checked against the provider and model by `PersonaManager.create`, so a refusal carries the
  // same `persona_unsupported_effort` code an update's does.
  effort: EffortLevelSchema.nullable().optional().default(null),
});
export type CreatePersona = z.infer<typeof CreatePersonaSchema>;

const PERSONA_EDIT_FIELDS = ["name", "description", "guidanceMarkdown", "runner", "model", "effort"] as const;

export const UpdatePersonaSchema = z
  .object({
    expectedRevision: z.number().int().positive(),
    name: PersonaNameSchema.optional(),
    description: PersonaDescriptionSchema.optional(),
    guidanceMarkdown: PersonaGuidanceSchema.optional(),
    runner: z.enum(LLM_RUNNER_IDS).nullable().optional(),
    model: ModelIdSchema.nullable().optional(),
    // Checked against the MERGED provider and model by `PersonaManager.update`, since a patch
    // may name the effort without the runner or model it has to be valid for.
    effort: EffortLevelSchema.nullable().optional(),
  })
  .refine((value) => PERSONA_EDIT_FIELDS.some((field) => field in value), {
    message: "Persona update has no editable fields",
  });
export type UpdatePersona = z.infer<typeof UpdatePersonaSchema>;

export const ArchivePersonaSchema = z.object({
  expectedRevision: z.number().int().positive(),
});
export type ArchivePersona = z.infer<typeof ArchivePersonaSchema>;

/**
 * A path on the DAEMON's machine, as an import request body.
 *
 * Absolute and NUL-free is checked here, before any code touches the filesystem, because both
 * refusals are about the string and neither improves by being discovered mid-read. Everything
 * else a path can be wrong about - a directory, a dangling link, a 4MB file, bytes that are not
 * UTF-8 - can only be learned by looking, and the reader names each of those separately.
 *
 * A ceiling of 4096 is the common `PATH_MAX`; this is a bound on nonsense, not a portability
 * claim.
 */
export const PersonaSourcePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => !value.includes("\0"), { message: "path may not contain a NUL byte" })
  // Judged on the string exactly as POSIX does, rather than through `node:path`, so this
  // schema stays usable in a browser that has no `path` module to import.
  .refine((value) => value.startsWith("/"), {
    message: "path must be absolute - Mission Control reads it on the daemon's machine",
  });

export const ImportPersonaSchema = z.object({ path: PersonaSourcePathSchema });
export type ImportPersona = z.infer<typeof ImportPersonaSchema>;

/**
 * Re-import carries only the revision it believes it is replacing.
 *
 * Deliberately not the path: the path is provenance the daemon already stores, and accepting
 * one here would let a browser re-point a Persona at another file while calling it a refresh.
 * Changing where a Persona comes from is an import, which creates its own row.
 */
export const ReimportPersonaSchema = z.object({
  expectedRevision: z.number().int().positive(),
});
export type ReimportPersona = z.infer<typeof ReimportPersonaSchema>;

/**
 * The provenance blob as it is stored, and as it is read back.
 *
 * Bounded field by field because this is durable text that a later build parses: an unbounded
 * `sourceRepo` would let one malformed write make every read of that row expensive. Strict on
 * shape and tolerant in use - the store degrades a blob that fails this to null rather than
 * failing the Persona.
 */
export const PersonaProvenanceSchema = z.object({
  sourcePath: PersonaSourcePathSchema,
  sourceRepo: z.string().min(1).max(4096).nullable(),
  pluginVersion: z.string().min(1).max(200).nullable(),
  /**
   * `.default(null)` on both of these is what makes them additive rather than a migration.
   *
   * This schema parses blobs a PREVIOUS build wrote, and those blobs have no key here at all.
   * Without the default they would fail the shape, and the store's tolerant reader would
   * degrade every provenance record written before this build to null - silently stripping the
   * upstream badge off Personas an operator imported by hand and had working. A default reads
   * the absent key as what it means: this document was imported before catalogs existed, so it
   * belongs to no catalog.
   */
  sourceKey: z.string().min(1).max(4096).nullable().default(null),
  catalogLabel: z.string().min(1).max(200).nullable().default(null),
  contentSha256: z.string().regex(/^[0-9a-f]{64}$/, "contentSha256 must be lowercase hex sha256"),
  importedAt: z.number().int().nonnegative(),
});

const WorkflowIdSchema = z.string().min(1).max(200);
const WorkflowNodeIdSchema = z.string().min(1).max(200);
const WorkflowOutcomeSchema = z.string().min(1).max(200);
const WorkflowNameSchema = z.string().trim().min(1).max(WORKFLOW_LIMITS.workflowName);
const WorkflowDescriptionSchema = z.string().max(WORKFLOW_LIMITS.personaDescription);

export const WorkflowPointSchema = z.object({
  x: z.number().finite().min(-WORKFLOW_LIMITS.canvasCoordinateAbs).max(WORKFLOW_LIMITS.canvasCoordinateAbs),
  y: z.number().finite().min(-WORKFLOW_LIMITS.canvasCoordinateAbs).max(WORKFLOW_LIMITS.canvasCoordinateAbs),
});

export const PersonaSnapshotSchema = z.object({
  repositoryAccess: z.enum(PERSONA_REPOSITORY_ACCESS_MODES).default("none"),
  sourcePersonaId: WorkflowIdSchema,
  sourceRevision: z.number().int().positive(),
  name: PersonaNameSchema,
  description: PersonaDescriptionSchema,
  guidanceMarkdown: PersonaGuidanceSchema,
  runner: z.enum(LLM_RUNNER_IDS).nullable(),
  model: ModelIdSchema.nullable(),
  // Optional: every version published before effort existed has no key. Vocabulary only, never
  // a capability refine - a stored version must keep parsing if a later build narrows levels.
  effort: EffortLevelSchema.nullable().optional(),
});

/**
 * A workflow node's own provider/model choice, validated as ONE pair.
 *
 * `runner` is the headless runner registry, so an id this build cannot spawn is refused at
 * the boundary rather than discovered at attempt time. `model` reuses the persisted model-id
 * vocabulary every other stored id goes through, plus `.min(1)`: `ModelIdSchema`'s pattern
 * already rejects an empty string, and saying it here as well is what makes the refusal
 * legible when the message is read rather than the regex.
 *
 * Both keys are REQUIRED, which is the whole point of the pair being one object: a body
 * carrying only one half is refused here rather than completed from the Persona, the app
 * config or the environment. The optionality lives one level up, on the node, where absence
 * means inheritance.
 */
export const WorkflowNodeExecutionOverrideSchema = z.object({
  runner: z.enum(LLM_RUNNER_IDS),
  model: ModelIdSchema.min(1),
  // The vocabulary only. Whether THIS runner and model offer the level is a graph diagnostic
  // (`unsupported_effort`), which the editor shows and Publish refuses, rather than a parse
  // failure that would make a stored draft or version unreadable.
  effort: EffortLevelSchema.optional(),
});

export const WorkflowPersonaDirectiveFeedbackSchema = z.string().trim().min(1)
  .refine((value) => utf8AtMost(value, WORKFLOW_LIMITS.personaDirectiveBytes), {
    message: `Persona feedback exceeds ${WORKFLOW_LIMITS.personaDirectiveBytes} UTF-8 bytes`,
  });

export const WorkflowPersonaDirectiveSchema = z.object({
  nodeId: WorkflowNodeIdSchema,
  feedback: WorkflowPersonaDirectiveFeedbackSchema,
  revision: z.number().int().positive(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const WorkflowPersonaDirectiveSnapshotSchema = WorkflowPersonaDirectiveSchema.omit({
  nodeId: true,
});

// ---- SessionActions ----

const SessionActionNameSchema = z.string().trim().min(1).max(WORKFLOW_LIMITS.sessionActionName);
const SessionActionDescriptionSchema = z.string().max(WORKFLOW_LIMITS.sessionActionDescription);

/**
 * Exact Markdown: validation observes it but never transforms it.
 *
 * `.trim()` is deliberately absent where `PersonaNameSchema` has one. This string is TYPED
 * INTO a session verbatim, so a boundary that silently stripped its leading blank line would
 * deliver a packet different from the one the operator authored and the version snapshotted.
 */
export const SessionActionPromptSchema = z
  .string()
  .refine((value) => value.trim().length > 0, { message: "Session action prompt cannot be empty" })
  .refine((value) => utf8AtMost(value, WORKFLOW_LIMITS.sessionActionPromptBytes), {
    message: `Session action prompt exceeds ${WORKFLOW_LIMITS.sessionActionPromptBytes} UTF-8 bytes`,
  });

/**
 * A skill CAPABILITY id, bounded like the data it is.
 *
 * The character class is the load-bearing part, not the length: this value reaches the code
 * that resolves a harness-native invocation, so anything that could carry whitespace, a
 * shell metacharacter or a path separator has to be refused at the boundary rather than
 * relied on to be harmless later. A catalog id is a slug, and a slug is all this admits.
 */
export const SessionActionSkillIdSchema = z
  .string()
  .max(WORKFLOW_LIMITS.sessionActionSkillId)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, "A required skill is a catalog id, not a command");

/**
 * The closed, server-owned completion registry.
 *
 * Spelled arm by arm rather than as `z.object({ kind: z.enum(SESSION_ACTION_COMPLETION_KINDS) })`
 * so the parsed type is the discriminated union the shared contract declares, and so an
 * adapter that later carries a parameter gains it on one arm instead of all of them.
 * `session-action-contracts.test.ts` pins this against the tuple so the two cannot drift.
 */
export const SessionActionCompletionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("session_turn") }),
  z.object({ kind: z.literal("pull_request") }),
  z.object({ kind: z.literal("repo_commit") }),
]);

export const CreateSessionActionSchema = z.object({
  name: SessionActionNameSchema,
  description: SessionActionDescriptionSchema.optional().default(""),
  promptMarkdown: SessionActionPromptSchema,
  requiredSkillId: SessionActionSkillIdSchema.nullable().optional().default(null),
  // `session_turn` is the default because it is the only completion a freshly authored
  // action can honestly promise. `pull_request` proves something about a repository, and an
  // operator opts into that proof rather than inheriting it.
  completion: SessionActionCompletionSchema.prefault({ kind: "session_turn" }),
});
export type CreateSessionAction = z.infer<typeof CreateSessionActionSchema>;

const SESSION_ACTION_EDIT_FIELDS = [
  "name",
  "description",
  "promptMarkdown",
  "requiredSkillId",
  "completion",
] as const;

export const UpdateSessionActionSchema = z
  .object({
    expectedRevision: z.number().int().positive(),
    name: SessionActionNameSchema.optional(),
    description: SessionActionDescriptionSchema.optional(),
    promptMarkdown: SessionActionPromptSchema.optional(),
    requiredSkillId: SessionActionSkillIdSchema.nullable().optional(),
    completion: SessionActionCompletionSchema.optional(),
  })
  .refine((value) => SESSION_ACTION_EDIT_FIELDS.some((field) => field in value), {
    message: "Session action update has no editable fields",
  });
export type UpdateSessionAction = z.infer<typeof UpdateSessionActionSchema>;

export const ArchiveSessionActionSchema = z.object({
  expectedRevision: z.number().int().positive(),
});
export type ArchiveSessionAction = z.infer<typeof ArchiveSessionActionSchema>;

export const SessionActionSnapshotSchema = z.object({
  sourceSessionActionId: WorkflowIdSchema,
  sourceRevision: z.number().int().positive(),
  name: SessionActionNameSchema,
  description: SessionActionDescriptionSchema,
  promptMarkdown: SessionActionPromptSchema,
  requiredSkillId: SessionActionSkillIdSchema.nullable(),
  completion: SessionActionCompletionSchema,
});

/**
 * A git object id, in either width git produces: 40 hex for SHA-1, 64 for SHA-256.
 *
 * Kept in step with `FULL_SHA` in `src/server/workflows/commit-id.ts`, which is what actually
 * decides whether a resolved id is full. This is browser-safe shared code and that module is
 * server-only, so the rule is stated twice rather than imported - and
 * `session-action-pull-request-adapter.test.ts` asserts the two accept exactly the same set,
 * because a schema wider than its producer is a field that can never be filled and a schema
 * narrower than its producer refuses a row the runtime just wrote.
 */
const CommitOidSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);

export const OpeningChangesSchema = z.object({
  reviewedCommitOid: CommitOidSchema,
  openingTreeOid: CommitOidSchema,
  mainMerge: z.object({ changedFiles: z.int().nonnegative(), conflicts: z.int().nonnegative() }).optional(),
});

/**
 * What an adapter may require of a continuation capture, as a CLOSED discriminated union.
 *
 * This value is persisted on a waiting attempt and re-validated against a capture that may
 * happen after a daemon restart, so an `unknown` escape hatch would be a durable field
 * nothing can read back safely.
 *
 * The `pull_request` arm replaced a placeholder `head` arm that no adapter ever produced: the
 * only completion kind that could have written one refused before deciding, because its
 * capability shipped `available: false`. Nothing stored names it, so the union stays closed
 * over the shapes that are written. `no_change` retains positive Git absence proof.
 */
export const SessionActionContinuationExpectationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("no_change"), headOid: CommitOidSchema, treeOid: CommitOidSchema,
    baseOid: CommitOidSchema, baseRef: z.string().min(1).max(400) }),
  z.object({ kind: z.literal("none") }),
  z.object({
    kind: z.literal("pull_request"),
    pullRequestKey: z.string().min(1).max(400),
    pullRequestUrl: z.string().min(1).max(2_000),
    pullRequestNumber: z.number().int().positive(),
    repositoryRoot: z.string().min(1).max(4_000).nullable(),
    branch: z.string().min(1).max(400).nullable(),
    expectedHeadOid: CommitOidSchema.nullable(),
    acceptedContentTreeOid: CommitOidSchema.nullable().optional().default(null),
    mergedContentTreeOid: CommitOidSchema.nullable().optional(),
    verifiedBaseSha: CommitOidSchema.nullable().optional(),
    openingChanges: OpeningChangesSchema.optional(),
    unreviewedHeadOid: CommitOidSchema.optional(),
    observedAt: z.number().int(),
  }),
]);

export const SessionActionDeliveryAnchorSchema = z.object({
  deliveryId: WorkflowIdSchema,
  sessionId: z.string().min(1).max(200),
  noteKey: z.string().min(1).max(1_000),
  deliveredAt: z.number().int(),
  transcriptBytes: z.number().int().nonnegative().nullable(),
});

export const SessionActionWarningSchema = z.object({
  code: z.enum(SESSION_ACTION_WARNING_CODES),
  detail: z.string().min(1).max(2_000),
});

/**
 * A waiting action attempt's durable observation state, as it is stored in `output_json`.
 *
 * Strict rather than permissive: this is what a restart reads to decide whether a packet was
 * sent, whether the session picked it up, and whether a child segment already exists. A
 * shape that degraded on a malformed field could re-send a packet somebody already received.
 */
export const SessionActionAttemptStateSchema = z.object({
  wait: z.enum(SESSION_ACTION_WAIT_REASONS),
  deliveryId: WorkflowIdSchema.nullable(),
  anchor: SessionActionDeliveryAnchorSchema.nullable(),
  pickedUpAt: z.number().int().nullable(),
  settledAt: z.number().int().nullable(),
  expectation: SessionActionContinuationExpectationSchema.nullable(),
  continuationSubmissionId: WorkflowIdSchema.nullable(),
  blocked: z
    .object({ code: z.enum(SESSION_ACTION_BLOCK_CODES), detail: z.string().max(2_000) })
    .nullable(),
  warnings: z.array(SessionActionWarningSchema).max(8).optional().default([]),
  /**
   * When the observer first found the bound session missing or `exited`, or null while it is
   * live.
   *
   * A daemon restart or an update leaves a session briefly unavailable while it is restored,
   * and blocking on the first such sample turned a healthy run into one only `cancel` could
   * end. The observer blocks `session_lost` only once this is older than its grace window,
   * and clears it the moment the session is live again. Optional and defaulted so a row
   * written before the field existed keeps parsing.
   */
  sessionMissingSince: z.number().int().nullable().optional().default(null),
  /**
   * An agent setup task's Pull Request action only: the push its packet asks for, recorded when
   * the packet is prepared. `branch` is the one branch the packet tells the agent to push (null
   * when it names none and asks for a new branch). The packet's words are rendered from it and the
   * send-time pre-push check validates it, so neither reads the other. Absent on every other
   * action and on rows written before it existed.
   */
  setupPush: z.object({ branch: z.string().nullable() }).nullable().optional(),
});

/** The build's per-adapter answer, as the browser receives it. Never re-derived client-side. */
/**
 * What a COMPLETED action attempt's `output_json` holds, which is not the waiting shape.
 *
 * `completeSessionActionAttempt` replaces the observation state with a record of what
 * happened: the outcome, the action it was, the segment it authorized, and the three
 * timestamps worth keeping. Read-only and deliberately narrow - run detail needs the
 * timeline, and a reader that expected `SessionActionAttemptState` here gets `null` and
 * silently drops it.
 */
export const SessionActionCompletedOutputSchema = z.object({
  outcome: z.literal("complete"),
  anchor: SessionActionDeliveryAnchorSchema.nullable().optional().default(null),
  pickedUpAt: z.number().nullable().optional().default(null),
  settledAt: z.number().nullable().optional().default(null),
  continuationSubmissionId: WorkflowIdSchema.nullable().optional().default(null),
  /**
   * What the adapter observed before it let the graph advance, kept past completion.
   *
   * Optional and defaulted for the reason every field above is: a row written by an older
   * daemon carries none, and the reader draws the absence rather than failing the card.
   */
  expectation: SessionActionContinuationExpectationSchema.nullable().optional().default(null),
  warnings: z.array(SessionActionWarningSchema).max(8).optional().default([]),
});

export const SessionActionCompletionCapabilitySchema = z.object({
  kind: z.enum(SESSION_ACTION_COMPLETION_KINDS),
  available: z.boolean(),
  label: z.string().min(1).max(200),
  unavailableReason: z.string().max(1_000).nullable(),
});
export const SessionActionCapabilitiesSchema = z.object({
  completions: z.array(SessionActionCompletionCapabilitySchema),
});
export type SessionActionCapabilities = z.infer<typeof SessionActionCapabilitiesSchema>;

// Each draft node kind's fields apart from its position, declared once. The stored draft node
// requires a position; the MCP layout input leaves it optional for the daemon to fill.
const WORKFLOW_DRAFT_NODE_FIELDS = {
  session: { id: WorkflowNodeIdSchema, kind: z.literal("session") },
  persona: { id: WorkflowNodeIdSchema, kind: z.literal("persona"), personaId: WorkflowIdSchema },
  all_pass: { id: WorkflowNodeIdSchema, kind: z.literal("all_pass") },
  check: { id: WorkflowNodeIdSchema, kind: z.literal("check"), slot: z.enum(WORKFLOW_CHECK_SLOTS), optionalForRecovery: z.boolean().optional() },
  session_action: { id: WorkflowNodeIdSchema, kind: z.literal("session_action"), sessionActionId: WorkflowIdSchema },
  end: { id: WorkflowNodeIdSchema, kind: z.literal("end"), outcome: WorkflowOutcomeSchema },
} as const;

// A Persona node's fields that follow its position. Kept after it so a parsed draft keeps the key
// order it has always serialized with.
const WORKFLOW_PERSONA_NODE_TAIL = {
  // `.optional()` and deliberately NOT `.default(...)`: absence is the persisted spelling of
  // "inherit the Persona's own routing", and a default would write the field onto every
  // legacy graph the moment one was read back.
  executionOverride: WorkflowNodeExecutionOverrideSchema.optional(),
  recheckAfterRepair: z.boolean().optional(),
  optionalForRecovery: z.boolean().optional(),
} as const;

export const WorkflowDraftNodeSchema = z.discriminatedUnion("kind", [
  z.object({ ...WORKFLOW_DRAFT_NODE_FIELDS.session, position: WorkflowPointSchema }),
  z.object({ ...WORKFLOW_DRAFT_NODE_FIELDS.persona, position: WorkflowPointSchema, ...WORKFLOW_PERSONA_NODE_TAIL }),
  z.object({ ...WORKFLOW_DRAFT_NODE_FIELDS.all_pass, position: WorkflowPointSchema }),
  z.object({ ...WORKFLOW_DRAFT_NODE_FIELDS.check, position: WorkflowPointSchema }),
  z.object({ ...WORKFLOW_DRAFT_NODE_FIELDS.session_action, position: WorkflowPointSchema }),
  z.object({ ...WORKFLOW_DRAFT_NODE_FIELDS.end, position: WorkflowPointSchema }),
]);

/** A draft node a session may send without a position, for the daemon to place (MCP layout input). */
const LayoutPointSchema = WorkflowPointSchema.strict().optional();
export const WorkflowLayoutNodeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...WORKFLOW_DRAFT_NODE_FIELDS.session, position: LayoutPointSchema }),
  z.strictObject({ ...WORKFLOW_DRAFT_NODE_FIELDS.persona, position: LayoutPointSchema, ...WORKFLOW_PERSONA_NODE_TAIL }),
  z.strictObject({ ...WORKFLOW_DRAFT_NODE_FIELDS.all_pass, position: LayoutPointSchema }),
  z.strictObject({ ...WORKFLOW_DRAFT_NODE_FIELDS.check, position: LayoutPointSchema }),
  z.strictObject({ ...WORKFLOW_DRAFT_NODE_FIELDS.session_action, position: LayoutPointSchema }),
  z.strictObject({ ...WORKFLOW_DRAFT_NODE_FIELDS.end, position: LayoutPointSchema }),
]);

export const PublishedWorkflowNodeSchema = z.discriminatedUnion("kind", [
  z.object({ id: WorkflowNodeIdSchema, kind: z.literal("session"), position: WorkflowPointSchema }),
  z.object({
    id: WorkflowNodeIdSchema,
    kind: z.literal("persona"),
    persona: PersonaSnapshotSchema,
    position: WorkflowPointSchema,
    // Beside the snapshot, never inside it. See `PublishedWorkflowNode`.
    executionOverride: WorkflowNodeExecutionOverrideSchema.optional(),
    recheckAfterRepair: z.boolean().optional(),
    optionalForRecovery: z.boolean().optional(),
  }),
  z.object({ id: WorkflowNodeIdSchema, kind: z.literal("all_pass"), position: WorkflowPointSchema }),
  // Identical to the draft arm: a Check snapshots nothing, because its command is
  // deliberately not part of the version.
  z.object({
    id: WorkflowNodeIdSchema,
    kind: z.literal("check"),
    slot: z.enum(WORKFLOW_CHECK_SLOTS),
    position: WorkflowPointSchema,
    optionalForRecovery: z.boolean().optional(),
  }),
  // Unlike a Check, an action's published form DIFFERS from its draft: the exact text a run
  // types has to be frozen into the version, or an edit to the library would change what an
  // in-flight run says. `sessionActionId` alone is refused here for that reason.
  z.object({
    id: WorkflowNodeIdSchema,
    kind: z.literal("session_action"),
    action: SessionActionSnapshotSchema,
    position: WorkflowPointSchema,
  }),
  z.object({
    id: WorkflowNodeIdSchema,
    kind: z.literal("end"),
    outcome: WorkflowOutcomeSchema,
    position: WorkflowPointSchema,
  }),
]);

export const WorkflowEdgeSchema = z.object({
  id: WorkflowIdSchema,
  source: WorkflowNodeIdSchema,
  sourcePort: z.enum(WORKFLOW_SOURCE_PORTS),
  target: WorkflowNodeIdSchema,
  targetPort: z.enum(WORKFLOW_TARGET_PORTS),
});

const workflowGraph = <T extends z.ZodTypeAny>(node: T) =>
  z
    .object({
      nodes: z.array(node).max(WORKFLOW_LIMITS.graphNodes),
      edges: z.array(WorkflowEdgeSchema).max(WORKFLOW_LIMITS.graphEdges),
    })
    .refine((value) => jsonAtMost(value, WORKFLOW_LIMITS.graphJsonBytes), {
      message: `Workflow graph exceeds ${WORKFLOW_LIMITS.graphJsonBytes} UTF-8 bytes`,
    });

export const WorkflowDraftGraphSchema = workflowGraph(WorkflowDraftNodeSchema);
export const PublishedWorkflowGraphSchema = workflowGraph(PublishedWorkflowNodeSchema);

export const WorkflowCompletionPolicySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }),
  z.object({
    kind: z.literal("inspector"),
    onFindings: z.enum(INSPECTOR_FINDINGS_POLICIES),
    missingPrAction: z.enum(WORKFLOW_MISSING_PR_ACTIONS),
  }),
]);

export const WorkflowResumptionPolicySchema = z.enum(WORKFLOW_RESUMPTION_POLICIES);
export const WorkflowEvidenceReadinessPolicySchema = z.enum(
  WORKFLOW_EVIDENCE_READINESS_POLICIES,
);

const WorkflowRepairRoundCountSchema = z.number().int()
  .min(WORKFLOW_LIMITS.repairRoundsMin)
  .max(WORKFLOW_LIMITS.repairRoundsMax);

export const WorkflowJudgeRepairPolicySchema = z.object({
  maxRounds: WorkflowRepairRoundCountSchema,
  exhaustion: z.enum(WORKFLOW_JUDGE_EXHAUSTION_ACTIONS),
}).strict();

/** A stored version attribution (`WorkflowPublishedBy`), as backups and the store read it. */
export const WorkflowPublishedBySchema = z.union([
  z.strictObject({ source: z.literal("library") }),
  z.strictObject({
    source: z.literal("session"),
    sessionId: z.string().min(1).max(200),
    sessionName: z.string().max(400),
    reviewId: z.string().min(1).max(200),
    approvedBy: z.literal("human"),
  }),
]) satisfies z.ZodType<WorkflowPublishedBy>;

export const WorkflowBindingDefaultsSchema = z.object({
  triggerMode: z.enum(WORKFLOW_TRIGGER_MODES),
  deliveryMode: z.enum(WORKFLOW_DELIVERY_MODES),
  maxRepairRounds: WorkflowRepairRoundCountSchema,
  judgeRepairPolicy: WorkflowJudgeRepairPolicySchema.optional(),
});

/** Recursive, JSON-only durable payload validation for later-phase audit columns. */
export const WorkflowJsonSchema: z.ZodType<WorkflowJson, WorkflowJson> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string(),
    z.array(WorkflowJsonSchema),
    z.record(z.string(), WorkflowJsonSchema),
  ]),
);

const WorkflowVerdictTextSchema = z.string().trim().min(1);
export const WorkflowContextEvidenceRefSchema = z.object({
  kind: z.enum(CONTEXT_EVIDENCE_REF_KINDS),
  quote: WorkflowVerdictTextSchema.max(WORKFLOW_EXECUTION_LIMITS.verdictReason),
  path: z.string().max(WORKFLOW_EXECUTION_LIMITS.verdictPath).optional(),
  line: z.number().int().min(1).max(WORKFLOW_EXECUTION_LIMITS.verdictLine).optional(),
}).superRefine((value, ctx) => {
  if (value.kind !== "image" && value.kind !== "artifact") return;
  if (!value.path) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["path"],
      message: `${value.kind === "image" ? "Image" : "Artifact"} evidence requires a stable id`,
    });
  }
  if (value.line !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["line"],
      message: `${value.kind === "image" ? "Image" : "Artifact"} evidence has no line number`,
    });
  }
});

export const RepositoryEvidenceReferenceSchema = z.strictObject({
  kind: z.literal("repository"),
  operationId: z.uuid(),
  evidenceHandleId: z.uuid(),
});

export const WorkflowEvidenceRefSchema = z.discriminatedUnion("kind", [
  WorkflowContextEvidenceRefSchema, RepositoryEvidenceReferenceSchema,
]);

/**
 * A string pattern rather than `z.custom`: this schema is part of MCP tool input, and the MCP
 * SDK renders every tool's input with `z.toJSONSchema`, which refuses a custom predicate - one
 * unrepresentable field takes the whole `tools/list` down. The cast only narrows `string` to
 * the template type the pattern already guarantees.
 */
export const WorkflowEvidenceRepositoryScopeSchema = z
  .string()
  .regex(/^(?:all|repo-\d{2})$/, "Repository scope must be an issued repo slot") as z.ZodType<
    WorkflowEvidenceRepositoryScope,
    WorkflowEvidenceRepositoryScope
  >;

export const WorkflowEvidenceCoverageLinkSchema = z.object({
  clientItemId: z.string().min(1).max(WORKFLOW_IMAGE_LIMITS.clientItemIdChars),
  role: z.enum(WORKFLOW_EVIDENCE_PROOF_ROLES),
});

export const WorkflowEvidenceCoverageClaimSchema: z.ZodType<WorkflowEvidenceCoverageClaim, WorkflowEvidenceCoverageClaim> = z.object({
  clientCriterionId: z.string().min(1).max(
    WORKFLOW_EVIDENCE_COVERAGE_LIMITS.clientCriterionIdChars,
  ),
  criterion: z.string().trim().min(1)
    .max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.criterionBytes)
    .refine(
      (value) => utf8AtMost(value, WORKFLOW_EVIDENCE_COVERAGE_LIMITS.criterionBytes),
      `Workflow coverage criterion exceeds ${WORKFLOW_EVIDENCE_COVERAGE_LIMITS.criterionBytes} UTF-8 bytes`,
    ),
  criterionId: z.string().min(1).max(200).nullable().optional(),
  supersedes: z.array(z.string().min(1).max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.clientCriterionIdChars))
    .max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.maxClaims).optional(),
  proofClass: z.enum(WORKFLOW_EVIDENCE_PROOF_CLASSES),
  repositoryScope: WorkflowEvidenceRepositoryScopeSchema,
  links: z.array(WorkflowEvidenceCoverageLinkSchema)
    .max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.linksPerClaim)
    .refine(
      (links) => new Set(links.map((link) => `${link.clientItemId}\0${link.role}`)).size === links.length,
      "Workflow coverage links must be unique by evidence item and proof role",
    ),
  // Absent on every claim an author registers, and on every historical frozen row.
  inheritedFromSubmissionId: z.string().min(1).max(200).nullable().optional(),
});

export const WorkflowEvidenceCoverageClaimsSchema = z.array(WorkflowEvidenceCoverageClaimSchema)
  .max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.maxClaims)
  .refine(
    (claims) => new Set(claims.map((claim) => claim.clientCriterionId)).size === claims.length,
    "Workflow coverage criterion ids must be unique",
  )
  .refine(
    (claims) => jsonAtMost(claims, WORKFLOW_EVIDENCE_COVERAGE_LIMITS.aggregateJsonBytes),
    `Workflow coverage exceeds ${WORKFLOW_EVIDENCE_COVERAGE_LIMITS.aggregateJsonBytes} UTF-8 bytes`,
  );

export const WorkflowCanonicalCriterionSchema = z.object({
  fulfilledByAction: z.literal("pull_request").nullable().optional(),
  id: z.string().min(1).max(200),
  text: z.string().trim().min(1)
    .max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.criterionBytes)
    .refine(
      (value) => utf8AtMost(value, WORKFLOW_EVIDENCE_COVERAGE_LIMITS.criterionBytes),
      `Workflow canonical criterion exceeds ${WORKFLOW_EVIDENCE_COVERAGE_LIMITS.criterionBytes} UTF-8 bytes`,
  ),
  material: z.boolean(),
  suggestedProofClass: z.enum(WORKFLOW_EVIDENCE_PROOF_CLASSES).nullable(),
});

const WorkflowMatchedClientCriterionIdsSchema = z.array(
    z.string().min(1).max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.clientCriterionIdChars),
  ).max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.maxClaims);

export const WorkflowCriterionMappingSchema = z.object({
  criterionId: z.string().min(1).max(200),
  matchedClientCriterionIds: WorkflowMatchedClientCriterionIdsSchema,
});

const WorkflowCanonicalCriterionInputSchema = WorkflowCanonicalCriterionSchema.extend({
  /** Historical snapshots stored packet-specific mappings inside the stable criterion. */
  matchedClientCriterionIds: WorkflowMatchedClientCriterionIdsSchema.optional(),
});

export const WorkflowEvidenceReadinessResultSchema: z.ZodType<WorkflowEvidenceReadinessResult, WorkflowEvidenceReadinessResult> = z.object({
  evaluatorVersion: z.literal("criterion_mapped_v1"),
  status: z.enum(WORKFLOW_EVIDENCE_READINESS_STATUSES),
  criteria: z.array(z.object({
    criterionId: z.string().min(1).max(200),
    criterion: z.string().trim().min(1)
      .max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.criterionBytes)
      .refine(
        (criterion) => utf8AtMost(
          criterion,
          WORKFLOW_EVIDENCE_COVERAGE_LIMITS.criterionBytes,
        ),
        `Workflow readiness criterion exceeds ${WORKFLOW_EVIDENCE_COVERAGE_LIMITS.criterionBytes} UTF-8 bytes`,
      ),
    material: z.boolean(),
    matchedClientCriterionId: z.string().min(1)
      .max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.clientCriterionIdChars).nullable(),
    deferredToAction: z.literal("pull_request").optional(),
    // Absent on every readiness row written before the repair packet could name a contested
    // claim, so it defaults rather than failing those rows open.
    contestedClientCriterionIds: z.array(
      z.string().min(1).max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.clientCriterionIdChars),
    ).max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.maxClaims).optional(),
    authorProofClass: z.enum(WORKFLOW_EVIDENCE_PROOF_CLASSES).nullable(),
    suggestedProofClass: z.enum(WORKFLOW_EVIDENCE_PROOF_CLASSES).nullable(),
    links: z.array(z.object({
      clientItemId: z.string().min(1).max(WORKFLOW_IMAGE_LIMITS.clientItemIdChars),
      evidenceId: z.string().min(1).max(200),
      role: z.enum(WORKFLOW_EVIDENCE_PROOF_ROLES),
    })).max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.linksPerClaim),
    gaps: z.array(z.enum(WORKFLOW_EVIDENCE_READINESS_GAP_CODES))
      .max(WORKFLOW_EVIDENCE_READINESS_GAP_CODES.length),
    warnings: z.array(z.enum(WORKFLOW_EVIDENCE_READINESS_WARNING_CODES))
      .max(WORKFLOW_EVIDENCE_READINESS_WARNING_CODES.length),
  })).max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.maxClaims),
  // Absent on every readiness row written before a claim could cite a criterion.
  rejectedCitations: z.array(z.object({
    clientCriterionId: z.string().min(1)
      .max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.clientCriterionIdChars),
    criterionId: z.string().min(1).max(200),
  })).max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.maxClaims).optional(),
  gapCodes: z.array(z.enum(WORKFLOW_EVIDENCE_READINESS_GAP_CODES))
    .max(WORKFLOW_EVIDENCE_READINESS_GAP_CODES.length),
  warningCodes: z.array(z.enum(WORKFLOW_EVIDENCE_READINESS_WARNING_CODES))
    .max(WORKFLOW_EVIDENCE_READINESS_WARNING_CODES.length),
  unavailableReason: z.string().max(8_000).nullable(),
}).refine(
  (value) => jsonAtMost(value, WORKFLOW_EVIDENCE_COVERAGE_LIMITS.readinessJsonBytes),
  `Workflow readiness exceeds ${WORKFLOW_EVIDENCE_COVERAGE_LIMITS.readinessJsonBytes} UTF-8 bytes`,
);

/**
 * Where evidence came from when this submission did not capture it.
 *
 * All three fields describe the ORIGINAL capture, not the hand-off, so a Persona reading a
 * manifest can tell a screenshot taken against this tree from one taken three rounds and
 * several commits ago. Absent means the submission captured it itself.
 */
export const WorkflowEvidenceInheritanceSchema = z.object({
  submissionId: z.string().min(1).max(200),
  round: z.number().int().positive(),
  repositoryFingerprint: z.string().min(1).max(200).nullable(),
});

export const WorkflowEvidenceImageSchema = z.object({
  id: z.string().min(1).max(200),
  ordinal: z.number().int().nonnegative(),
  displayName: z.string().min(1).max(WORKFLOW_IMAGE_LIMITS.displayNameChars),
  caption: z.string().trim().min(1).max(WORKFLOW_IMAGE_LIMITS.captionChars),
  repositoryScope: WorkflowEvidenceRepositoryScopeSchema,
  mimeType: z.enum(RASTER_IMAGE_MIME_TYPES),
  bytes: z.number().int().positive().max(WORKFLOW_IMAGE_LIMITS.maxBytesPerImage),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  inheritedFrom: WorkflowEvidenceInheritanceSchema.nullable().optional().default(null),
  availability: z.enum(["retained", "pruned"]),
  prunedAt: z.number().int().nonnegative().nullable(),
  createdAt: z.number().int().nonnegative(),
}).superRefine((image, ctx) => {
  if ((image.availability === "retained") !== (image.prunedAt === null)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["prunedAt"],
      message: "Pruned image availability and timestamp must be present together",
    });
  }
});

export const WorkflowEvidenceTextArtifactSchema = z.object({
  id: z.string().min(1).max(200),
  ordinal: z.number().int().nonnegative(),
  displayName: z.string().min(1).max(WORKFLOW_TEXT_EVIDENCE_LIMITS.displayNameChars),
  caption: z.string().trim().min(1).max(WORKFLOW_TEXT_EVIDENCE_LIMITS.captionChars),
  repositoryScope: WorkflowEvidenceRepositoryScopeSchema,
  mimeType: z.literal("text/plain"),
  bytes: z.number().int().positive().max(WORKFLOW_TEXT_EVIDENCE_LIMITS.maxBytesPerArtifact),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  content: z.string(),
  inheritedFrom: WorkflowEvidenceInheritanceSchema.nullable().optional().default(null),
  availability: z.enum(["retained", "pruned"]),
  prunedAt: z.number().int().nonnegative().nullable(),
  createdAt: z.number().int().nonnegative(),
}).superRefine((artifact, ctx) => {
  if ((artifact.availability === "retained") !== (artifact.prunedAt === null)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["prunedAt"],
      message: "Pruned text artifact availability and timestamp must be present together",
    });
  }
  if (artifact.availability === "retained") {
    if (workflowUtf8.encode(artifact.content).byteLength !== artifact.bytes) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["content"],
        message: "Retained text artifact content does not match its byte count",
      });
    }
  } else if (artifact.content !== "") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["content"],
      message: "Pruned text artifact content must be empty",
    });
  }
});

const WorkflowEvidenceLocatorFields = {
  clientItemId: z.string().min(1).max(WORKFLOW_IMAGE_LIMITS.clientItemIdChars),
  caption: z.string().trim().min(1).max(WORKFLOW_IMAGE_LIMITS.captionChars),
  repositoryScope: WorkflowEvidenceRepositoryScopeSchema,
};

export const WorkflowAgentEvidenceLocatorSchema = z.object({
  kind: z.literal("agent"),
  ...WorkflowEvidenceLocatorFields,
  replacesClientItemId: WorkflowEvidenceLocatorFields.clientItemId.optional(),
  path: z.string().min(1).max(WORKFLOW_IMAGE_LIMITS.relativePathChars),
});

export const WorkflowAgentTextEvidenceLocatorSchema = z.object({
  kind: z.literal("text"),
  clientItemId: z.string().min(1).max(WORKFLOW_TEXT_EVIDENCE_LIMITS.clientItemIdChars),
  replacesClientItemId: z.string().min(1).max(WORKFLOW_TEXT_EVIDENCE_LIMITS.clientItemIdChars).optional(),
  caption: z.string().trim().min(1).max(WORKFLOW_TEXT_EVIDENCE_LIMITS.captionChars),
  repositoryScope: WorkflowEvidenceRepositoryScopeSchema,
  path: z.string().min(1).max(WORKFLOW_TEXT_EVIDENCE_LIMITS.relativePathChars),
});

/** SQLite-backed process statuses, including negative signal-termination values. */
export const WorkflowCommandExitCodeSchema = z.number().int()
  .min(-2_147_483_648)
  .max(2_147_483_647);

export const WorkflowAgentCommandEvidenceLocatorSchema = z.object({
  kind: z.literal("command"),
  clientItemId: z.string().min(1).max(WORKFLOW_TEXT_EVIDENCE_LIMITS.clientItemIdChars),
  caption: z.string().trim().min(1).max(WORKFLOW_TEXT_EVIDENCE_LIMITS.captionChars),
  repositoryScope: WorkflowEvidenceRepositoryScopeSchema,
  command: z.string().trim().min(1).max(WORKFLOW_LIMITS.checkCommandLength),
  exitCode: WorkflowCommandExitCodeSchema,
  // Character and byte bounds are both required: Zod counts UTF-16 code units, while storage
  // and model budgets count the canonical UTF-8 artifact containing command and exit metadata.
  output: z.string().max(WORKFLOW_TEXT_EVIDENCE_LIMITS.maxBytesPerArtifact),
}).superRefine((value, ctx) => {
  if (
    workflowUtf8.encode(workflowCommandEvidenceContent(value)).byteLength
    > WORKFLOW_TEXT_EVIDENCE_LIMITS.maxBytesPerArtifact
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["output"],
      message: `Workflow command evidence exceeds ${WORKFLOW_TEXT_EVIDENCE_LIMITS.maxBytesPerArtifact} UTF-8 bytes`,
    });
  }
});

export const WorkflowUploadEvidenceLocatorSchema = z.object({
  kind: z.literal("upload"),
  ...WorkflowEvidenceLocatorFields,
  uploadId: z.string().min(1).max(WORKFLOW_IMAGE_LIMITS.uploadIdChars),
});

export const WorkflowEvidenceLocatorSchema = z.discriminatedUnion("kind", [
  WorkflowAgentEvidenceLocatorSchema,
  WorkflowUploadEvidenceLocatorSchema,
]);

export const WorkflowRetainedEvidenceLocatorSchema = z.object({
  imageId: z.string().min(1).max(200),
  clientItemId: WorkflowEvidenceLocatorFields.clientItemId,
  caption: WorkflowEvidenceLocatorFields.caption,
  repositoryScope: WorkflowEvidenceRepositoryScopeSchema,
});
export type WorkflowRetainedEvidenceLocator = z.infer<typeof WorkflowRetainedEvidenceLocatorSchema>;

export const WorkflowEvidenceLocatorsSchema = z
  .array(WorkflowEvidenceLocatorSchema)
  .max(WORKFLOW_IMAGE_LIMITS.maxCount)
  .refine((value) => new Set(value.map((item) => item.clientItemId)).size === value.length, {
    message: "Workflow evidence client item ids must be unique",
  })
  .refine((value) => jsonAtMost(value, WORKFLOW_IMAGE_LIMITS.locatorJsonBytes), {
    message: `Workflow evidence locators exceed ${WORKFLOW_IMAGE_LIMITS.locatorJsonBytes} UTF-8 bytes`,
  });

export const WorkflowUploadEvidenceLocatorsSchema = z
  .array(WorkflowUploadEvidenceLocatorSchema)
  .max(WORKFLOW_IMAGE_LIMITS.maxCount)
  .refine((value) => new Set(value.map((item) => item.clientItemId)).size === value.length, {
    message: "Workflow evidence client item ids must be unique",
  })
  .refine((value) => jsonAtMost(value, WORKFLOW_IMAGE_LIMITS.locatorJsonBytes), {
    message: `Workflow evidence locators exceed ${WORKFLOW_IMAGE_LIMITS.locatorJsonBytes} UTF-8 bytes`,
  });

export const WorkflowTextWithdrawalIdsSchema = z.array(
  z.string().min(1).max(WORKFLOW_TEXT_EVIDENCE_LIMITS.clientItemIdChars),
).max(WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount);

export const SubmitWorkflowEvidenceSchema = z.object({
  env: EnvSchema,
  sessionId: z.string().nullable().optional().default(null),
  cwd: z.string().nullable().optional().default(null),
  images: z.array(WorkflowAgentEvidenceLocatorSchema)
    .max(WORKFLOW_IMAGE_LIMITS.maxCount)
    .refine((value) => new Set(value.map((item) => item.clientItemId)).size === value.length, {
      message: "Workflow evidence client item ids must be unique",
    }).optional().default([]),
  artifacts: z.array(WorkflowAgentTextEvidenceLocatorSchema)
    .max(WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount)
    .refine((value) => new Set(value.map((item) => item.clientItemId)).size === value.length, {
      message: "Workflow evidence client item ids must be unique",
    }).optional().default([]),
  commandOutputs: z.array(WorkflowAgentCommandEvidenceLocatorSchema)
    .max(WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount)
    .refine((value) => new Set(value.map((item) => item.clientItemId)).size === value.length, {
      message: "Workflow evidence client item ids must be unique",
    }).optional().default([]),
  coverage: WorkflowEvidenceCoverageClaimsSchema.optional().default([]),
  withdrawClientItemIds: WorkflowTextWithdrawalIdsSchema.optional().default([]),
  withdrawClientCriterionIds: z.array(z.string().min(1).max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.clientCriterionIdChars))
    .max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.maxClaims).optional().default([]),
}).superRefine((value, ctx) => {
  if (
    value.images.length === 0
    && value.artifacts.length === 0
    && value.commandOutputs.length === 0
    && value.coverage.length === 0
    && value.withdrawClientItemIds.length === 0
    && value.withdrawClientCriterionIds.length === 0
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "At least one workflow evidence item or coverage claim is required",
    });
  }
  const ids = [...value.images, ...value.artifacts, ...value.commandOutputs]
    .map((item) => item.clientItemId);
  if (value.withdrawClientItemIds.some(id => ids.includes(id))) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["withdrawClientItemIds"],
      message: "A workflow evidence item cannot be registered and withdrawn in the same call",
    });
  }
  if (new Set(ids).size !== ids.length) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["commandOutputs"],
      message: "Workflow evidence client item ids must be unique across all evidence channels",
    });
  }
  if (!jsonAtMost(value.images, WORKFLOW_IMAGE_LIMITS.locatorJsonBytes)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["images"],
      message: `Workflow evidence locators exceed ${WORKFLOW_IMAGE_LIMITS.locatorJsonBytes} UTF-8 bytes`,
    });
  }
  if (!jsonAtMost(value.artifacts, WORKFLOW_TEXT_EVIDENCE_LIMITS.locatorJsonBytes)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["artifacts"],
      message: `Workflow text evidence locators exceed ${WORKFLOW_TEXT_EVIDENCE_LIMITS.locatorJsonBytes} UTF-8 bytes`,
    });
  }
  if (value.artifacts.length + value.commandOutputs.length > WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["commandOutputs"],
      message: `At most ${WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount} workflow text evidence items may be registered`,
    });
  }
  const commandMetadata = value.commandOutputs.map(({ output: _output, ...item }) => item);
  if (!jsonAtMost(commandMetadata, WORKFLOW_TEXT_EVIDENCE_LIMITS.locatorJsonBytes)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["commandOutputs"],
      message: `Workflow command evidence metadata exceeds ${WORKFLOW_TEXT_EVIDENCE_LIMITS.locatorJsonBytes} UTF-8 bytes`,
    });
  }
  const directBytes = value.commandOutputs.reduce(
    (sum, item) => sum + workflowUtf8.encode(workflowCommandEvidenceContent(item)).byteLength,
    0,
  );
  if (directBytes > WORKFLOW_TEXT_EVIDENCE_LIMITS.maxAggregateBytes) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["commandOutputs"],
      message: `Workflow command evidence exceeds ${WORKFLOW_TEXT_EVIDENCE_LIMITS.maxAggregateBytes} aggregate UTF-8 bytes`,
    });
  }
});
export type SubmitWorkflowEvidence = z.infer<typeof SubmitWorkflowEvidenceSchema>;

export const WorkflowPersonaReviewInputSchema: z.ZodType<WorkflowPersonaReviewInput, WorkflowPersonaReviewInput> = z.object({
  fallbackRunner: z.literal("codex").optional(),
  autoInfrastructureRetry: z.literal(true).optional(),
  version: z.literal(1),
  citationManifest: z.object({
    images: z.array(WorkflowEvidenceImageSchema.shape.id).max(WORKFLOW_IMAGE_LIMITS.maxCount),
    artifacts: z.array(WorkflowEvidenceTextArtifactSchema.shape.id).max(WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount),
  }).optional(),
  operationId: z.string().min(1).max(200),
  submissionId: z.string().min(1).max(200),
  round: z.number().int().min(1),
  segment: z.number().int().nonnegative(),
  policy: WorkflowEvidenceReadinessPolicySchema,
  status: z.enum([...WORKFLOW_EVIDENCE_READINESS_STATUSES, "unknown"]),
  evaluatorVersion: z.literal("criterion_mapped_v1").nullable(),
  criteria: z.array(z.object({
    criterionId: z.string().min(1).max(200),
    material: z.boolean(),
    deferredToAction: z.literal("pull_request").optional(),
    claimId: z.string().min(1).max(200).nullable(),
    evidenceIds: z.array(z.string().min(1).max(200)).max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.linksPerClaim),
    gaps: z.array(z.enum(WORKFLOW_EVIDENCE_READINESS_GAP_CODES)).max(WORKFLOW_EVIDENCE_READINESS_GAP_CODES.length),
  })).max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.maxClaims),
}).superRefine((input, ctx) => {
  const { citationManifest: _manifest, ...readiness } = input;
  if (!utf8AtMost(JSON.stringify(readiness), 256 * 1_024)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Persona readiness input exceeds 256 KiB" });
  if (new Set(input.criteria.map((row) => row.criterionId)).size !== input.criteria.length
      || (input.status === "ready" && (input.evaluatorVersion === null || input.criteria.some((row) => row.material && row.gaps.length > 0)))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Incoherent Persona readiness input" });
  }
});

export const WorkflowRequestedChangeSchema = z.object({
  category: z.unknown().transform(workflowFindingReason).optional(),
  basis: z.enum(PERSONA_FINDING_BASES).optional(),
  title: WorkflowVerdictTextSchema.max(WORKFLOW_EXECUTION_LIMITS.verdictSummary),
  rationale: WorkflowVerdictTextSchema.max(WORKFLOW_EXECUTION_LIMITS.verdictReason),
  evidence: z
    .array(WorkflowEvidenceRefSchema)
    .min(1)
    .max(WORKFLOW_EXECUTION_LIMITS.verdictEvidence),
  path: z.string().max(WORKFLOW_EXECUTION_LIMITS.verdictPath).optional(),
  line: z.number().int().min(1).max(WORKFLOW_EXECUTION_LIMITS.verdictLine).optional(),
});

export const PersonaVerdictSchema = z
  .discriminatedUnion("verdict", [
    z.object({
      verdict: z.literal("pass"),
      summary: WorkflowVerdictTextSchema.max(WORKFLOW_EXECUTION_LIMITS.verdictSummary),
      approvalDetails: z.object({
        reason: WorkflowVerdictTextSchema.max(WORKFLOW_EXECUTION_LIMITS.verdictReason),
        evidence: z.array(WorkflowEvidenceRefSchema).max(WORKFLOW_EXECUTION_LIMITS.verdictEvidence),
      }),
      confidence: z.number().finite().min(0).max(1),
    }),
    z.object({
      verdict: z.literal("fail"),
      summary: WorkflowVerdictTextSchema.max(WORKFLOW_EXECUTION_LIMITS.verdictSummary),
      requestedChanges: z
        .array(WorkflowRequestedChangeSchema)
        .min(1)
        .max(WORKFLOW_EXECUTION_LIMITS.verdictChanges),
      confidence: z.number().finite().min(0).max(1),
    }),
  ])
  .refine((value) => jsonAtMost(value, WORKFLOW_EXECUTION_LIMITS.verdictJsonBytes), {
    message: `Persona verdict exceeds ${WORKFLOW_EXECUTION_LIMITS.verdictJsonBytes} UTF-8 bytes`,
  });

export const WorkflowHumanDecisionSchema = z.object({
  decision: z.string().max(16_000),
  rationale: z.string().max(16_000).nullable(),
  source: z.object({
    kind: z.enum(["transcript", "review", "foreman_episode"]),
    id: z.string().min(1).max(500),
  }),
  verified: z.boolean().optional(),
});

const WorkflowOperatorAnswerFields = z.object({
  answeredAt: z.number().int().nonnegative(),
  answer: z.string().min(1),
});
const WorkflowRunDecisionFields = WorkflowOperatorAnswerFields.extend({
  decisionId: z.uuid(),
  scope: z.object({
    runId: z.string().min(1),
    repositoryRoot: z.string().nullable(),
  }).optional(),
});
export const WorkflowRunDecisionSchema = WorkflowRunDecisionFields.refine(
  value => jsonAtMost(value, WORKFLOW_LIMITS.eventPayloadBytes),
  { message: "The complete decision exceeds the run event size limit" },
);
export const WorkflowOperatorAnswersSchema = z.array(z.union([
  WorkflowOperatorAnswerFields.extend({ reviewId: z.string().min(1).max(500), question: z.string() }),
  WorkflowRunDecisionFields,
])).refine(value => jsonAtMost(value, WORKFLOW_OPERATOR_ANSWERS_BYTES), {
  message: WORKFLOW_OPERATOR_ANSWERS_TOO_LARGE,
});

export { RecordWorkflowDecisionSchema, type RecordWorkflowDecision } from "./session-control-authorization.ts";

export const WorkflowCheckEvidenceSchema = z.object({
  nodeId: z.string().min(1).max(200),
  attemptId: z.string().min(1).max(200),
  attempt: z.number().int().positive(),
  slot: z.enum(WORKFLOW_CHECK_SLOTS),
  status: z.enum(WORKFLOW_CHECK_STATUSES),
  command: z.array(z.string().max(WORKFLOW_LIMITS.checkCommandArg))
    .max(WORKFLOW_LIMITS.checkCommandArgs)
    .nullable(),
  exitCode: z.number().int().nullable(),
  outputTail: z.string().max(WORKFLOW_EXECUTION_LIMITS.checkOutput),
  omittedBytes: z.number().int().nonnegative(),
  headSha: z.string().max(100).nullable(),
  note: z.string().min(1).max(WORKFLOW_EXECUTION_LIMITS.verdictSummary),
  artifacts: z.array(z.object({
    id: z.string().min(1).max(200),
    kind: z.enum(WORKFLOW_COMMAND_ARTIFACT_KINDS),
    retainedBytes: z.number().int().nonnegative(),
    observedBytes: z.number().int().nonnegative(),
    droppedBytes: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
    captureState: z.enum(["complete", "partial"]),
    availability: z.enum(WORKFLOW_COMMAND_ARTIFACT_AVAILABILITY),
    unavailableReason: z.string().max(2_000).nullable(),
  })).max(3).optional(),
});

const WorkflowIntentSourceSchema = z.object({
  objectiveVersion: z.number().int().nonnegative(),
  promptRevision: z.number().int().nonnegative(),
  resolvedPromptRevision: z.number().int().nonnegative(),
  relationship: z.enum(["initial", "steer", "amend", "replace", "unclear"]).nullable(),
});

export const WorkflowSteeringNoteSchema = z.object({
  revision: z.number().int().positive(),
  instruction: z.string().max(WORKFLOW_STEERING_LIMITS.instruction),
  relationship: z.literal("steer"),
  rationale: z.string().max(WORKFLOW_STEERING_LIMITS.rationale),
  timestamp: z.number().int().nonnegative(),
});

const WorkflowSteeringContextSchema = z.union([
  z.object({ steering: z.undefined().optional(), steeringResolvedRevision: z.undefined().optional() }),
  z.object({
    steering: z.array(WorkflowSteeringNoteSchema).max(WORKFLOW_STEERING_LIMITS.count)
      .refine((steering) => jsonAtMost(steering, WORKFLOW_STEERING_LIMITS.bytes), {
        message: `Workflow steering exceeds ${WORKFLOW_STEERING_LIMITS.bytes} UTF-8 bytes`,
      }),
    steeringResolvedRevision: z.number().int().nonnegative(),
  }),
]);

export const CodeRabbitConfigSnapshotSchema = z.object({
  source: z.enum([".coderabbit.yaml", ".coderabbit.config.ts"]), committed: z.boolean().optional(), digest: z.string().length(64).nullable(), enabled: z.boolean(),
  state: z.enum(["enabled", "disabled", "missing", "invalid", "unreadable"]), diagnostic: z.string().max(1000),
});
const WorkflowContextSnapshotFields = z.object({
  pullRequestScope: PullRequestPublicationScopeSchema.nullable().optional(),
  pullRequestDraft: PullRequestDraftSchema.nullable().optional(),
  pullRequestDraftContestations: z.array(PullRequestDraftContestationSchema).max(10).optional(),
  pullRequestBase: PullRequestReviewBaseSchema.optional(),
  primaryGoal: z.object({
    rawPrompt: z.string().max(16_000),
    openingAsk: z.string().nullable().optional(),
    intentSource: WorkflowIntentSourceSchema.nullable().optional(),
    refined: z.string().max(16_000).nullable(),
    sourceNoteKey: z.string().min(1).max(1_000),
  }),
  humanDecisions: z.array(WorkflowHumanDecisionSchema).max(200),
  operatorAnswers: WorkflowOperatorAnswersSchema.optional(),
  intentFingerprint: z.string().length(64).optional(),
  constraints: z.array(z.string().max(4_000)).max(100),
  acceptanceCriteria: z.array(z.string().max(4_000)).max(100),
  canonicalCriteria: z.array(WorkflowCanonicalCriterionInputSchema)
    .max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.maxClaims)
    .default([]),
  criterionMappings: z.array(WorkflowCriterionMappingSchema)
    .max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.maxClaims)
    .refine(
      (mappings) => new Set(mappings.map((mapping) => mapping.criterionId)).size === mappings.length,
      "Workflow criterion mappings must be unique by canonical criterion id",
    )
    .optional(),
  reconciliation: z.object({
    version: z.literal(1), fingerprint: z.string().length(64),
    status: z.enum(["pending", "complete", "failed"]),
    method: z.enum(["deterministic", "semantic"]),
    attempts: z.number().int().min(0).max(2),
    error: z.string().max(8_000).nullable(),
    cause: z.enum(["transport", "parse", "cancelled"]).nullable(),
  }).optional(),
  coverageSelection: z.object({
    version: z.literal(1),
    sourceSubmissionId: z.string().min(1).max(200).nullable(),
    criteria: z.array(WorkflowCriterionMappingSchema).max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.maxClaims)
      .refine((rows) => new Set(rows.map((row) => row.criterionId)).size === rows.length,
        "Coverage selection must be unique by criterion"),
  }).optional(),
  priorPersonaFeedback: z.array(z.object({
    omittedBefore: z.number().int().nonnegative().optional(),
    origin: z.object({ submissionId: z.string().max(200), round: z.number().int().positive(), segment: z.number().int().nonnegative(), attemptId: z.string().max(200), createdAt: z.number().int() }).optional(),
    personaName: z.string().max(WORKFLOW_LIMITS.personaName),
    summary: z.string().max(WORKFLOW_EXECUTION_LIMITS.verdictSummary),
    requestedChanges: z.array(z.string().max(WORKFLOW_EXECUTION_LIMITS.verdictSummary)).max(WORKFLOW_EXECUTION_LIMITS.verdictChanges),
  })).max(WORKFLOW_LIMITS.graphNodes),
  session: z.object({
    agent: z.string().min(1).max(100),
    name: z.string().max(500),
    cwd: z.string().max(4_000).nullable(),
    branch: z.string().max(1_000).nullable(),
  }),
  evidence: z.object({
    coderabbit: CodeRabbitConfigSnapshotSchema.optional(),
    localInspectorEnabled: z.boolean().optional(),
    localInspectorPolicy: z.enum(["automatic-v1", "reviewer-v1"]).optional(),
    headSha: z.string().max(100).nullable(),
    headOid: CommitOidSchema.nullable().optional(),
    contentTreeOid: CommitOidSchema.nullable().optional().default(null),
    publication: z.object({
      version: z.literal(1),
      treeOid: CommitOidSchema,
      unpublishedPaths: z.array(z.string().max(4_096)).max(500),
      artifactProblems: z.array(z.string().max(2_000)).max(100).default([]),
      pathsTruncated: z.boolean(),
      localArtifacts: z.array(z.object({
        path: z.string().min(1).max(WORKFLOW_TEXT_EVIDENCE_LIMITS.displayNameChars),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        bytes: z.number().int().positive().max(WORKFLOW_TEXT_EVIDENCE_LIMITS.maxBytesPerArtifact),
      })).max(WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount),
    }).optional(),
    reviewCommit: CommitOidSchema.nullable().optional().default(null),
    diffFingerprint: z.string().min(1).max(200),
    diff: z.string(),
    diffTruncated: z.boolean(),
    workingTreeDirty: z.boolean(),
    workingTreeStatus: z.array(z.string().max(2_000)).max(500),
    workingTreeStatusTruncated: z.boolean().default(false),
    transcript: z.array(z.object({
      role: z.enum(["user", "assistant"]),
      content: z.string().max(48_000),
      timestamp: z.number().int().nonnegative().optional(),
      omittedMiddleBytes: z.number().int().positive().optional(),
      nonOperator: z.literal(true).optional(),
    })).max(WORKFLOW_EXECUTION_LIMITS.transcriptTurns),
    transcriptAnchor: z.number().int().nonnegative().nullable(),
    transcriptSeal: z.object({ file: z.hash("sha256"), prefix: z.hash("sha256") }).nullable().optional(),
    transcriptTruncated: z.boolean(),
    transcriptOmittedHeadBytes: z.number().int().nonnegative().default(0),
    transcriptMiddleOmitted: z.boolean().default(false),
    standards: z.array(z.object({
      path: z.string().max(4_000),
      text: z.string(),
      truncated: z.boolean(),
      fingerprint: z.string().min(1).max(200),
    })).max(200),
    standardsTruncated: z.boolean(),
    images: z.array(WorkflowEvidenceImageSchema).default([]),
    artifacts: z.array(WorkflowEvidenceTextArtifactSchema).default([]),
    stagedImageGeneration: z.number().int().nonnegative().default(0),
    retention: z.discriminatedUnion("state", [
      z.object({ state: z.literal("full") }),
      z.object({
        state: z.literal("pruned"),
        prunedAt: z.number().int().nonnegative(),
        diffBytes: z.number().int().nonnegative(),
        workingTreeStatusEntries: z.number().int().nonnegative(),
        transcriptMessages: z.number().int().nonnegative(),
        standardsDocuments: z.number().int().nonnegative(),
        imageCount: z.number().int().nonnegative().default(0),
        imageBytes: z.number().int().nonnegative().default(0),
        textArtifactCount: z.number().int().nonnegative().default(0),
        textArtifactBytes: z.number().int().nonnegative().default(0),
      }),
    ]).prefault({ state: "full" }),
  }).superRefine((evidence, ctx) => {
    // Historical ledgers can exceed today's intake limits. Only a fully
    // pruned manifest may describe more items or bytes than a fresh capture.
    // The enclosing snapshot's serialized byte ceiling still applies.
    if (evidence.retention.state === "pruned"
      && evidence.images.every(image => image.availability === "pruned")
      && evidence.artifacts.every(artifact => artifact.availability === "pruned")) return;
    if (evidence.images.length > WORKFLOW_IMAGE_LIMITS.maxCount) {
      ctx.addIssue({ code: "custom", path: ["images"], message: "Workflow image count exceeds the intake limit" });
    }
    if (evidence.artifacts.length > WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount) {
      ctx.addIssue({ code: "custom", path: ["artifacts"], message: "Workflow text artifact count exceeds the intake limit" });
    }
    const artifactBytes = evidence.artifacts.reduce((sum, artifact) => sum + artifact.bytes, 0);
    if (artifactBytes > WORKFLOW_TEXT_EVIDENCE_LIMITS.maxAggregateBytes) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["artifacts"],
        message: "Workflow text evidence exceeds the aggregate byte limit",
      });
    }
  }),
  compaction: z.object({
    status: z.enum(["model", "fallback"]),
    runner: z.enum(LLM_RUNNER_IDS).nullable(),
    model: z.string().max(500).nullable(),
    error: z.string().max(8_000).nullable(),
    reusedFromSubmissionId: z.string().min(1).max(200).nullable().optional(),
  }),
});
const WorkflowContextSnapshotInputSchema = WorkflowContextSnapshotFields.and(WorkflowSteeringContextSchema);

const capturedEvidence = WorkflowContextSnapshotFields.shape.evidence.shape;
export const RepositoryProbeEvidenceSchema = z.object({
  headSha: capturedEvidence.headSha,
  headOid: capturedEvidence.headOid,
  diffFingerprint: capturedEvidence.diffFingerprint,
  contentTreeOid: capturedEvidence.contentTreeOid,
  stagedImageGeneration: capturedEvidence.stagedImageGeneration,
  workingTreeStatusDigest: z.string().regex(/^[0-9a-f]{64}$/),
  publication: capturedEvidence.publication.unwrap().pick({ version: true, localArtifacts: true }).optional(),
});

export const WorkflowContextSnapshotSchema = WorkflowContextSnapshotInputSchema.transform((value) => {
  const legacyMappings = value.canonicalCriteria.flatMap((criterion) =>
    criterion.matchedClientCriterionIds === undefined
      ? []
      : [{
          criterionId: criterion.id,
          matchedClientCriterionIds: criterion.matchedClientCriterionIds,
        }]);
  return {
    ...value,
    canonicalCriteria: value.canonicalCriteria.map((criterion) => {
      const { matchedClientCriterionIds: _legacyMapping, ...stable } = criterion;
      return stable;
    }),
    criterionMappings: value.criterionMappings ?? legacyMappings,
  };
}).superRefine((value, ctx) => {
  const criterionIds = new Set(value.canonicalCriteria.map((criterion) => criterion.id));
  for (const selection of value.coverageSelection?.criteria ?? []) {
    if (!criterionIds.has(selection.criterionId)) ctx.addIssue({
      code: z.ZodIssueCode.custom, path: ["coverageSelection"],
      message: "Coverage selection names an unknown canonical criterion",
    });
  }
  value.criterionMappings.forEach((mapping, index) => {
    if (criterionIds.has(mapping.criterionId)) return;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["criterionMappings", index, "criterionId"],
      message: "Workflow criterion mapping names an unknown canonical criterion",
    });
  });
}).refine((value) => jsonAtMost(value, WORKFLOW_EXECUTION_LIMITS.contextJsonBytes), {
  message: `Workflow context exceeds ${WORKFLOW_EXECUTION_LIMITS.contextJsonBytes} UTF-8 bytes`,
});

/**
 * The intent frozen onto a run at creation.
 *
 * Bounded exactly as `WorkflowContextSnapshotInputSchema` bounds the same fields, because
 * these ARE those fields: capture copies them straight into `primaryGoal` and
 * `humanDecisions`, and a snapshot that could hold more than the context snapshot accepts
 * would be a row that freezes fine and then fails every capture that reads it.
 */
export const WorkflowRunIntentSnapshotSchema = z.object({
  rawGoal: z.string().max(16_000),
  openingAsk: z.string().nullable().optional(),
  intentSource: WorkflowIntentSourceSchema.nullable().optional(),
  refinedGoal: z.string().max(16_000).nullable(),
  sourceNoteKey: z.string().min(1).max(1_000),
  decisions: z.array(WorkflowHumanDecisionSchema).max(200),
  fingerprint: z.string().length(64),
  frozenAt: z.number().int().nonnegative(),
  decisionOrderAtFreeze: z.number().int().nonnegative().optional(),
}).and(WorkflowSteeringContextSchema);

/**
 * One run's stable acceptance criteria. Per-submission mappings are deliberately absent.
 *
 * `status` is the LITERAL `model`, not the context snapshot's `model | fallback`. A fallback is
 * a record that compaction failed, and the run must retry it on the next submission rather than
 * freeze it: durable criteria written from one are empty criteria reused for the run's whole
 * life, which is the drift this mechanism exists to end, reached from the other direction.
 * Narrowing it here rather than only in the caller means the store REFUSES that payload at its
 * boundary, so a future writer cannot reintroduce the state by calling `freezeRunCriteria`
 * directly.
 */
/**
 * The freeze-time verdict on a run's ask, bounded so a damaged row cannot hide behind size.
 *
 * `reason` is prose the classifier composes from its own clauses, never operator or agent
 * text, so a small ceiling is a real bound rather than a guess: the widest sentence the three
 * checks can produce together is a few hundred characters.
 */
export const WorkflowRunIntentProvenanceSchema = z.object({
  verdict: z.enum(WORKFLOW_GOAL_PROVENANCE_VERDICTS),
  signals: z.array(z.enum(WORKFLOW_GOAL_PROVENANCE_SIGNALS))
    .max(WORKFLOW_GOAL_PROVENANCE_SIGNALS.length),
  reason: z.string().min(1).max(2_000),
  classifiedAt: z.number().int().nonnegative(),
}).superRefine((value, ctx) => {
  /*
   * The whole contract, at the boundary that persists it.
   *
   * `signals` is documented as every matched check IN PRECEDENCE ORDER, and `verdict` is
   * documented as the first of them - so the two fields state the same fact twice and a row
   * where they disagree is a verdict nobody can act on. Checking only `verdict === signals[0]`
   * left the rest representable: `["unreconciled", "automation"]` validated, published itself
   * as authoritative provenance, and left every future reader to decide for itself whether the
   * list or the order was the lie.
   *
   * Ordering is checked by strictly increasing position in the canonical list, which is one
   * test for two rules: out-of-precedence order fails, and so does a repeat.
   */
  const order = value.signals.map(
    (signal) => (WORKFLOW_GOAL_PROVENANCE_SIGNALS as readonly string[]).indexOf(signal),
  );
  if (order.some((position, index) => index > 0 && position <= order[index - 1]!)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["signals"],
      message: "Workflow goal provenance signals must be unique and in precedence order",
    });
    return;
  }
  // Empty exactly for `objective` falls out of this: an empty list expects `objective`, and a
  // non-empty one expects its own first entry, which is never `objective`.
  const expected = value.signals[0] ?? "objective";
  if (value.verdict === expected) return;
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    path: ["verdict"],
    message: "Workflow goal provenance verdict must be its highest-precedence matched signal",
  });
});

export const WorkflowRunCriteriaSchema = z.object({
  intentFingerprint: z.string().length(64),
  constraints: z.array(z.string().max(4_000)).max(100),
  acceptanceCriteria: z.array(z.string().max(4_000)).max(100),
  canonicalCriteria: z.array(WorkflowCanonicalCriterionSchema)
    .max(WORKFLOW_EVIDENCE_COVERAGE_LIMITS.maxClaims),
  compaction: z.object({
    status: z.literal("model"),
    runner: z.enum(LLM_RUNNER_IDS).nullable(),
    model: z.string().max(500).nullable(),
    error: z.string().max(8_000).nullable(),
    reusedFromSubmissionId: z.string().min(1).max(200).nullable().optional(),
  }),
  compactedFromSubmissionId: z.string().min(1).max(200),
  compactedAt: z.number().int().nonnegative(),
});

export const WorkflowInspectorOnlyContextSchema = z.object({
  bypassReason: z.string().min(1).max(16_000),
  failedHeadSha: z.string().min(1).max(100),
  newHeadSha: z.string().min(1).max(100),
  priorFindingFingerprints: z.array(z.string().min(1).max(200)).max(10_000),
}).refine((value) => jsonAtMost(value, WORKFLOW_EXECUTION_LIMITS.contextJsonBytes), {
  message: `GitHub Inspector-only context exceeds ${WORKFLOW_EXECUTION_LIMITS.contextJsonBytes} UTF-8 bytes`,
});

/** The draft a new workflow starts with: Session and End and no stages, the empty pipeline. */
export const NEW_WORKFLOW_DRAFT: WorkflowDraftGraph = {
  nodes: [
    { id: "session", kind: "session", position: { x: 0, y: 0 } },
    { id: "end", kind: "end", outcome: "Complete", position: { x: 360, y: 0 } },
  ],
  edges: [],
};

export const CreateWorkflowSchema = z.object({
  name: WorkflowNameSchema,
  description: WorkflowDescriptionSchema.optional().default(""),
  draft: WorkflowDraftGraphSchema.prefault(NEW_WORKFLOW_DRAFT),
  completionPolicy: WorkflowCompletionPolicySchema.prefault({ kind: "none" }),
  // A NEW draft, so `auto` rather than the `manual` a NULL column reads as - see
  // `WORKFLOW_RESUMPTION_POLICIES`. The two defaults answer different questions.
  resumptionPolicy: WorkflowResumptionPolicySchema.prefault(DEFAULT_WORKFLOW_RESUMPTION_POLICY),
  evidenceReadinessPolicy: WorkflowEvidenceReadinessPolicySchema
    .prefault(DEFAULT_WORKFLOW_EVIDENCE_READINESS_POLICY),
  bindingDefaults: WorkflowBindingDefaultsSchema.prefault(DEFAULT_WORKFLOW_BINDING_DEFAULTS),
  /** Which engine runs it, for good. Missing means V1. `v2` needs the `workflows-v2` flag. */
  engine: z.enum(WORKFLOW_ENGINES).optional(),
});
export type CreateWorkflow = z.infer<typeof CreateWorkflowSchema>;

const WORKFLOW_EDIT_FIELDS = [
  "name",
  "description",
  "draft",
  "completionPolicy",
  "resumptionPolicy",
  "evidenceReadinessPolicy",
  "bindingDefaults",
] as const;

export const UpdateWorkflowSchema = z
  .object({
    expectedDraftRevision: z.number().int().positive(),
    name: WorkflowNameSchema.optional(),
    description: WorkflowDescriptionSchema.optional(),
    draft: WorkflowDraftGraphSchema.optional(),
    completionPolicy: WorkflowCompletionPolicySchema.optional(),
    resumptionPolicy: WorkflowResumptionPolicySchema.optional(),
    evidenceReadinessPolicy: WorkflowEvidenceReadinessPolicySchema.optional(),
    bindingDefaults: WorkflowBindingDefaultsSchema.optional(),
  })
  .refine((value) => WORKFLOW_EDIT_FIELDS.some((field) => field in value), {
    message: "Workflow update has no editable fields",
  });
export type UpdateWorkflow = z.infer<typeof UpdateWorkflowSchema>;
export const UpdateWorkflowDraftSchema = UpdateWorkflowSchema;

/**
 * The whole of what an operator may change on a built-in workflow without duplicating it.
 *
 * Strict, so a body that also names a graph, policy or any other binding default is refused
 * rather than having the rest silently dropped. `null` returns to the shipped value.
 */
export const UpdateBuiltinWorkflowRoundLimitSchema = z.object({
  maxRepairRounds: WorkflowRepairRoundCountSchema.nullable(),
  judgeRepairPolicy: WorkflowJudgeRepairPolicySchema.nullable().optional(),
}).strict();
export type UpdateBuiltinWorkflowRoundLimit = z.infer<typeof UpdateBuiltinWorkflowRoundLimitSchema>;

export const ValidateWorkflowSchema = z.object({ expectedDraftRevision: z.number().int().positive() });
export const PublishWorkflowSchema = ValidateWorkflowSchema.extend({ requestId: WorkflowIdSchema.optional() });
export const ArchiveWorkflowSchema = ValidateWorkflowSchema;
export const UnarchiveWorkflowSchema = ValidateWorkflowSchema;
export const DeleteWorkflowSchema = ValidateWorkflowSchema;

export const CreateWorkflowBindingSchema = z.object({
  workflowVersionId: WorkflowIdSchema,
  sessionId: z.string().min(1).max(500),
  replaceBindingId: WorkflowIdSchema.optional(),
  triggerMode: z.enum(WORKFLOW_TRIGGER_MODES).optional(),
  deliveryMode: z.enum(WORKFLOW_DELIVERY_MODES).optional(),
  maxRepairRounds: z
    .number()
    .int()
    .min(WORKFLOW_LIMITS.repairRoundsMin)
    .max(WORKFLOW_LIMITS.repairRoundsMax)
    .optional(),
});
export type CreateWorkflowBinding = z.infer<typeof CreateWorkflowBindingSchema>;

export const UpdateWorkflowBindingSchema = z
  .object({
    checkDefault: z.object({ nodeId: WorkflowIdSchema, disabled: z.boolean() }).strict().optional(),
    triggerMode: z.enum(WORKFLOW_TRIGGER_MODES).optional(),
    deliveryMode: z.enum(WORKFLOW_DELIVERY_MODES).optional(),
    maxRepairRounds: z
      .number()
      .int()
      .min(WORKFLOW_LIMITS.repairRoundsMin)
      .max(WORKFLOW_LIMITS.repairRoundsMax)
      .optional(),
    state: z.enum(WORKFLOW_BINDING_STATES).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: "empty binding update" });
export type UpdateWorkflowBinding = z.infer<typeof UpdateWorkflowBindingSchema>;

export const ArchiveWorkflowBindingSchema = z.object({});

export const ReattachWorkflowBindingSchema = z.object({
  sessionId: z.string().min(1).max(500),
});
export type ReattachWorkflowBinding = z.infer<typeof ReattachWorkflowBindingSchema>;

export const SubmitWorkflowSchema = z.object({
  requestId: z.string().min(1).max(200),
  evidence: WorkflowUploadEvidenceLocatorsSchema
    .optional()
    .default([]),
});
export type SubmitWorkflow = z.input<typeof SubmitWorkflowSchema>;
export const ManualWorkflowSubmitSchema = SubmitWorkflowSchema;

/** **Ship it**. `engine` is the one the dialog named, so another one is refused and not started. */
export const ShipReviewSchema = SubmitWorkflowSchema.extend({ engine: z.enum(WORKFLOW_ENGINES).optional() });

export const ResubmitWorkflowSchema = z.object({
  requestId: z.string().min(1).max(200),
  captureSubmissionId: WorkflowIdSchema.optional(),
  expectedSubmissionId: WorkflowIdSchema.optional(),
  resubmitUnchanged: z.boolean().optional().default(false),
  expectedInboxStopKey: z.string().min(1).max(500).optional(),
  expectedInboxRevision: z.number().int().nonnegative().optional(),
  evidence: WorkflowUploadEvidenceLocatorsSchema
    .optional()
    .default([]),
});
export type ResubmitWorkflow = z.input<typeof ResubmitWorkflowSchema>;

/**
 * How many EXTRA repair rounds to add to a run that spent its budget.
 *
 * A delta rather than an absolute ceiling, because the operator is answering "give it
 * another go", not "set this run's budget to seven". The manager clamps the sum at
 * `WORKFLOW_LIMITS.repairRoundsMax`, the same ceiling the binding form enforces, and
 * answers a repeat of the same `requestId` with the grant that already landed.
 *
 * The delta does NOT make concurrent grants additive - the manager reads the current budget
 * and writes the sum outside a shared transaction, so two racing grants of two both settle
 * on the same +2 rather than +4. That is the safe direction (an operator gets fewer rounds
 * than two clicks suggest, never a budget nobody asked for) and the idempotency key makes
 * the realistic version of the race - one intent retried - exact.
 */
export const GrantWorkflowRepairRoundsSchema = z.object({
  requestId: z.string().min(1).max(200),
  rounds: z.number().int().min(1).max(WORKFLOW_LIMITS.repairRoundsMax),
});
export type GrantWorkflowRepairRounds = z.infer<typeof GrantWorkflowRepairRoundsSchema>;

export const RetryWorkflowRunSchema = z.object({
  requestId: z.string().min(1).max(200),
  nodeAttemptId: WorkflowIdSchema.optional(),
});
export type RetryWorkflowRun = z.infer<typeof RetryWorkflowRunSchema>;

export const RetryWorkflowEvidenceReadinessSchema = z.object({
  requestId: z.string().min(1).max(200),
}).strict();

export const OverrideWorkflowEvidenceReadinessSchema = z.object({
  requestId: z.string().min(1).max(200),
  reason: z.string().trim().min(1).max(WORKFLOW_LIMITS.readinessOverrideReason),
  acknowledgedRisk: z.literal(true),
}).strict();

export const CancelWorkflowRunSchema = z.object({
  requestId: z.string().min(1).max(200),
});

export const WorkflowRunActionSchema = z.object({
  requestId: z.string().min(1).max(200),
});
export const SkipWorkflowStageSchema = WorkflowRunActionSchema.extend({
  nodeId: WorkflowIdSchema,
  failedAttemptId: WorkflowIdSchema,
  expectedRevision: z.number().int().nonnegative(),
  expectedStopKey: z.string().min(1).max(500),
  expectedRound: z.number().int().positive(),
  expectedDisabledNodeIds: z.array(WorkflowIdSchema).max(WORKFLOW_LIMITS.graphNodes),
  grant: z.union([z.literal(0), z.literal(1)]),
}).strict();
export type SkipWorkflowStage = z.infer<typeof SkipWorkflowStageSchema>;
export const CancelAndPublishSchema = WorkflowRunActionSchema.extend({ publish: z.boolean().optional() }).strict();
export type WorkflowRunAction = z.infer<typeof WorkflowRunActionSchema>;

export const RecoverStaleInspectorGrantSchema = z.object({
  grantRequestId: z.string().min(1).max(200),
  submissionId: WorkflowIdSchema,
  staleHeadSha: z.string().min(1).max(100),
  currentHeadSha: z.string().min(1).max(100),
}).strict();
export type RecoverStaleInspectorGrant = z.infer<typeof RecoverStaleInspectorGrantSchema>;
export const WaiveWorkflowInspectorSchema = WorkflowRunActionSchema.extend({
  prKey: z.string().min(1).max(1000),
  head: z.string().regex(/^[0-9a-f]{40,64}$/),
  confirmed: z.literal(true),
}).strict();

export const RecheckWorkflowInspectorSchema = WorkflowRunActionSchema.extend({
  recoverStaleGrant: RecoverStaleInspectorGrantSchema.optional(),
  retryHead: z.string().min(1).max(100).optional(),
  retryAt: z.number().int().positive().optional(),
}).refine(data => (data.retryHead === undefined) === (data.retryAt === undefined)
  && !(data.retryHead && data.recoverStaleGrant), "A retry needs a head and a deadline and cannot also recover a grant.");

export const RestartFullWorkflowSchema = WorkflowRunActionSchema.extend({
  confirmation: z.string().max(200).optional(),
});
export type RestartFullWorkflow = z.infer<typeof RestartFullWorkflowSchema>;

/**
 * Toggle the operator-disabled (auto-pass) flag on verdict nodes of ONE run.
 *
 * An array rather than a single id so disabling a whole stage is one atomic request:
 * a stage half-disabled by a failed second POST would pass some of its members and run
 * the rest, which is neither of the states the operator asked for.
 *
 * Duplicate ids are refused rather than tolerated: the request drives one audit event
 * per named gate, and a repeated id would put the same toggle on the timeline twice.
 */
export const SetWorkflowNodesDisabledSchema = WorkflowRunActionSchema.extend({
  nodeIds: z.array(WorkflowIdSchema).min(1).max(WORKFLOW_LIMITS.graphNodes)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: "nodeIds must not repeat",
    }),
  disabled: z.boolean(),
});
export type SetWorkflowNodesDisabled = z.infer<typeof SetWorkflowNodesDisabledSchema>;

/** Set or replace persistent feedback for one Persona node of one live workflow run. */
export const SetWorkflowPersonaDirectiveSchema = WorkflowRunActionSchema.extend({
  nodeId: WorkflowIdSchema,
  feedback: WorkflowPersonaDirectiveFeedbackSchema,
});
export type SetWorkflowPersonaDirective = z.infer<typeof SetWorkflowPersonaDirectiveSchema>;

/** Remove the active persistent feedback without rewriting attempts that already used it. */
export const RemoveWorkflowPersonaDirectiveSchema = WorkflowRunActionSchema.extend({
  nodeId: WorkflowIdSchema,
});
export type RemoveWorkflowPersonaDirective = z.infer<typeof RemoveWorkflowPersonaDirectiveSchema>;

export const WorkflowInspectorGateStateSchema = z.object({
  prKey: z.string().min(1).max(1_000).nullable(),
  prUrl: z.string().url().max(4_000).nullable(),
  targetHeadSha: z.string().min(1).max(100).nullable(),
  failedHeadSha: z.string().min(1).max(100).nullable(),
  enteredAt: z.number().int().nonnegative(),
  lastObservedAt: z.number().int().nonnegative().nullable(),
  observedHeadSha: z.string().min(1).max(100).nullable(),
  reviewPosture: z.enum(INSPECTOR_POSTURES).nullable(),
  waitReason: z.enum(WORKFLOW_GATE_WAIT_REASONS).nullable(),
  findingFingerprints: z
    .array(z.string().min(1).max(200))
    .max(INSPECTOR_LIMITS.maxFindingFingerprints),
  // Gate CAS compares serialized state; append new optional fields in writer order.
  reviewedContent: z.object({
    submissionId: z.string().min(1).max(200),
    headSha: z.string().min(1).max(100).nullable(),
    treeOid: z.string().min(1).max(100),
    publishedTreeOid: z.string().min(1).max(100),
  }).optional(),
  grantObservation: z.object({
    minimumObservedAt: z.number().int().nonnegative(),
    requestedAt: z.number().int().nonnegative(),
    verifiedHeadSha: z.string().min(1).max(100).optional(),
  }).optional(),
  // Present only when the gate completed on a head matching a passed Local Inspector review.
  localReview: z.object({
    submissionId: z.string().min(1).max(200),
    attemptId: z.string().min(1).max(200),
    headSha: z.string().min(1).max(100),
    treeOid: z.string().min(1).max(100),
    baseRef: z.string().min(1).max(500),
  }).optional(),
  // Inspector verification of the later head is distinct from the original Persona review.
  postReviewRepair: z.object({
    reviewedSubmissionId: z.string().min(1).max(200),
    reviewedHeadSha: z.string().min(1).max(100).nullable(),
    reviewedTreeOid: z.string().min(1).max(100),
    initialPushHeadSha: z.string().min(1).max(100),
    openingChanges: OpeningChangesSchema.optional(),
    publishedTreeOid: z.string().min(1).max(100),
    verifiedHeadSha: z.string().min(1).max(100),
    verifiedBaseRef: z.string().min(1).max(500).nullable(),
    verifiedBaseSha: z.string().min(1).max(100).nullable().optional(),
    verifiedAt: z.number().int().nonnegative(),
    ciChecks: z.enum(["passing", "failing", "pending", "none"]),
  }).optional(),
  waivedHeadSha: z.string().min(1).max(100).optional(),
});

/**
 * One executable argv, in the one place every command surface bounds it.
 *
 * Bounded three ways because it is a durable blob an operator types: element count,
 * per-element length, and joined length. An unbounded argv is a blob nobody bounded, and the
 * joined bound is the one that matters - 32 arguments of 1,000 characters each is an argv no
 * `execve` will take anyway.
 *
 * Stated ONCE and reused by the legacy config shape and the Command catalog alike, so the
 * two write paths that now reach the same storage cannot disagree about what fits.
 */
export const WorkflowCommandArgvSchema = z
  .array(z.string().min(1).max(WORKFLOW_LIMITS.checkCommandArg))
  .min(1)
  .max(WORKFLOW_LIMITS.checkCommandArgs)
  .refine(
    (argv) => argv.join(" ").length <= WORKFLOW_LIMITS.checkCommandLength,
    { message: `Check command exceeds ${WORKFLOW_LIMITS.checkCommandLength} characters` },
  );

export const CodeRabbitCommandSchema = WorkflowCommandArgvSchema.refine(isCodeRabbitCommand, {
  message: CODERABBIT_COMMAND_HELP,
});

/** One repository's command for one slot, in the legacy flat shape. */
export const WorkflowCheckCommandSchema = z.object({
  repoRoot: z.string().min(1).max(WORKFLOW_LIMITS.checkRepoRoot),
  slot: z.enum(WORKFLOW_CHECK_SLOTS),
  command: WorkflowCommandArgvSchema,
}).refine((entry) => entry.slot !== "coderabbit" && entry.slot !== "inspector", { message: "Managed review slots do not accept legacy argv" });

/** One repository or subdirectory exception, inside the slot that owns it. */
export const CodeRabbitTuningSchema = z.object({
  kind: z.literal("coderabbit"),
  baseRef: z.string().min(1).max(500).regex(/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/).nullable(),
  severity: z.enum(["critical", "major", "minor", "trivial", "info"]),
  command: CodeRabbitCommandSchema.optional(),
}).strict();

export const WorkflowCommandOverrideSchema = z.object({
  repoRoot: z.string().min(1).max(WORKFLOW_LIMITS.checkRepoRoot),
  command: z.union([WorkflowCommandArgvSchema, z.tuple([])]),
  review: CodeRabbitTuningSchema.optional(),
}).superRefine((value, ctx) => {
  if (value.review ? value.command.length !== 0 : value.command.length === 0)
    ctx.addIssue({ code: "custom", message: "Use either typed review tuning or a nonempty argv" });
});

/**
 * One atomic replacement of a Command slot's COMPLETE state.
 *
 * Every field is required rather than defaulted, and that is the safety property: a caller
 * who omits `overrides` would otherwise silently clear every exception an operator wrote,
 * and a caller who omits `defaultCommand` would silently clear the machine-wide command. A
 * partial write of a slot is not expressible, so the halves can never be committed apart.
 *
 * `maxRuns` joins them under the same rule, and pointedly does NOT carry
 * `WORKFLOW_COMMAND_DEFAULT_MAX_RUNS` as a zod default. A default here would mean a caller
 * that has never heard of the run budget silently resets an operator's configured `5` to `1`
 * every time it saves an unrelated override - a slow suite quietly stops re-running and
 * nothing in the response says so. Refusing the write instead is a 400 an operator can read.
 *
 * `expectedRevision` is compare-and-swap, exactly as the Persona and SessionAction catalogs
 * do it: two open windows editing one slot must not silently overwrite one another.
 */
export const UpdateWorkflowCommandSchema = z.object({
  inspectorSeverity: z.enum(INSPECTOR_SEVERITIES).optional(),
  expectedRevision: z.number().int().min(1),
  defaultCommand: WorkflowCommandArgvSchema.nullable(),
  maxRuns: z
    .number()
    .int()
    .min(WORKFLOW_LIMITS.commandMaxRunsMin)
    .max(WORKFLOW_LIMITS.commandMaxRunsMax),
  timeoutMs: z.number().int()
    .min(WORKFLOW_COMMAND_TIMEOUT_MIN_MS)
    .max(WORKFLOW_COMMAND_TIMEOUT_MAX_MS)
    .nullable(),
  onUnavailable: z.enum(WORKFLOW_COMMAND_FAILURE_POLICIES),
  onBudgetExhausted: z.enum(WORKFLOW_COMMAND_FAILURE_POLICIES),
  overrides: z
    .array(WorkflowCommandOverrideSchema)
    .max(WORKFLOW_LIMITS.commandOverrides)
    // `repoRoot` is the KEY resolution picks by, so two overrides sharing one are two
    // commands an operator can see and only one that can ever run - which of them depends on
    // array order, a thing no surface displays. REFUSED rather than deduplicated: a write
    // that quietly dropped one of two is a caller who sent two and is never told which
    // survived. The store's composite key refuses it a second time.
    .refine(
      (overrides) => new Set(overrides.map((entry) => entry.repoRoot)).size === overrides.length,
      { message: "Each repository may configure a Command only once" },
    ),
});
export type UpdateWorkflowCommand = z.infer<typeof UpdateWorkflowCommandSchema>;

/**
 * One row per kind this app launches (`HARNESS_LAUNCHED_TASK_KINDS`). An absent key follows
 * the kind's built-in, `null` is an explicit None, and a string names a workflow identity.
 * `pipeline` has no key: Conductor owns what runs after its work.
 *
 * Allow unknown keys so a kind added by a newer build does not invalidate the repository grants.
 */
const KindWorkflowDefaultsSchema = z.object(
  Object.fromEntries(
    HARNESS_LAUNCHED_TASK_KINDS.map((kind) => [kind, z.string().min(1).max(500).nullable().optional()]),
  ) as Record<HarnessLaunchedTaskKind, z.ZodOptional<z.ZodNullable<z.ZodString>>>,
);

/**
 * The STRICT policy schema: everything about workflows that is still stored in `app_config`.
 *
 * No `.catch()` anywhere in it, deliberately: this is a write path, and `.catch()` on a
 * write turns an invalid value from the panel into a silent no-op - the field reverts on
 * the next poll and nothing says why - where a 400 is a refusal an operator can read. Read
 * tolerance is `StoredWorkflowPolicySchema` below, which is a different question asked of
 * the same shape.
 */
export const WorkflowPolicySchema = z.object({
  skipPassedJudges: z.boolean().default(DEFAULT_WORKFLOW_POLICY.skipPassedJudges),
  liveEnabled: z.boolean().default(DEFAULT_WORKFLOW_POLICY.liveEnabled),
  repoAllowlist: z.array(z.string().min(1).max(4_096)).max(500).default([]),
  kindWorkflowDefaults: KindWorkflowDefaultsSchema
    .default(DEFAULT_WORKFLOW_POLICY.kindWorkflowDefaults),
  // No default: missing means "never chosen", and a full save mustn't write a choice down.
  useV2ByDefault: z.boolean().optional(),
  retention: z.object({
    rawEvidenceDays: z.number().int().min(1).max(365)
      .default(DEFAULT_WORKFLOW_POLICY.retention.rawEvidenceDays),
    completedRunDays: z.number().int().min(30).max(3_650)
      .default(DEFAULT_WORKFLOW_POLICY.retention.completedRunDays),
    maxCompletedRuns: z.number().int().min(100).max(10_000)
      .default(DEFAULT_WORKFLOW_POLICY.retention.maxCompletedRuns),
  }).prefault(DEFAULT_WORKFLOW_POLICY.retention),
  checksEnabled: z.boolean().default(DEFAULT_WORKFLOW_POLICY.checksEnabled),
  autoTrustRepos: z.boolean().default(DEFAULT_WORKFLOW_POLICY.autoTrustRepos),
  checkConcurrency: z.number().int()
    .min(WORKFLOW_CHECK_CONCURRENCY_LIMITS.min).max(WORKFLOW_CHECK_CONCURRENCY_LIMITS.max)
    .default(DEFAULT_WORKFLOW_POLICY.checkConcurrency),
});
export type WorkflowPolicyInput = z.input<typeof WorkflowPolicySchema>;

export const WorkflowPolicyPatchSchema = partialPatch(WorkflowPolicySchema).strict().extend({
  retention: partialPatch(WorkflowPolicySchema.shape.retention.unwrap()).strict().optional(),
}).refine(patch => Object.keys(patch).length > 0, { message: "Supply at least one Workflow policy field" });
export type WorkflowPolicyPatch = z.output<typeof WorkflowPolicyPatchSchema>;

const WorkflowRetentionLimitsSchema = z.strictObject({
  rawEvidenceDays: WorkflowPolicySchema.shape.retention.unwrap().shape.rawEvidenceDays.unwrap(),
  completedRunDays: WorkflowPolicySchema.shape.retention.unwrap().shape.completedRunDays.unwrap(),
  maxCompletedRuns: WorkflowPolicySchema.shape.retention.unwrap().shape.maxCompletedRuns.unwrap(),
});
export const WorkflowSettingsPatchSchema = WorkflowPolicyPatchSchema.safeExtend({
  retentionRepairFrom: z.strictObject({
    mode: z.enum(WORKFLOW_RETENTION_MODES),
    limits: WorkflowRetentionLimitsSchema,
  }).optional(),
  retentionConfirmation: z.strictObject({
    mode: z.enum(WORKFLOW_RETENTION_MODES).optional(),
    current: WorkflowRetentionLimitsSchema,
    proposed: WorkflowRetentionLimitsSchema,
  }).optional(),
}).refine(patch => (!patch.retentionConfirmation && !patch.retentionRepairFrom) || patch.retention !== undefined, {
  message: "Retention confirmation or repair requires proposed limits",
});
export type WorkflowSettingsPatch = z.output<typeof WorkflowSettingsPatchSchema>;

/**
 * Carry a blob written before per-kind defaults into `kindWorkflowDefaults.ship`.
 *
 * The old single `defaultWorkflowId` was Ship's dispatch default. Every save wrote it, so it
 * cannot tell "chose No-Mistakes" from "never touched it"; both read as the built-in, which
 * behaves identically and lets an untouched install follow a later change to it. Any other
 * value, `null` included, becomes an explicit Ship row. A blob that already has the map
 * keeps it and the legacy key is dropped.
 *
 * Read-time, like `keepPreFieldCommandConsent`: a save writes the map, plus the legacy key as
 * a rollback mirror of the Ship row that this read then drops. Old settings backups restore
 * through this same schema, so they need no translation of their own.
 */
function migrateLegacyDefaultWorkflowId(blob: unknown): unknown {
  if (!blob || typeof blob !== "object" || Array.isArray(blob)) return blob;
  if (!Object.prototype.hasOwnProperty.call(blob, "defaultWorkflowId")) return blob;
  const { defaultWorkflowId: legacy, ...rest } = blob as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(rest, "kindWorkflowDefaults")) return rest;
  if (legacy === NO_MISTAKES_REVIEW_WORKFLOW_ID || legacy === undefined) return rest;
  return { ...rest, kindWorkflowDefaults: { ship: legacy } };
}

/**
 * `PUT /api/workflows/config`'s deprecated alias: a `defaultWorkflowId` in the body sets the
 * Ship row, by the same rule the stored read applies.
 *
 * A write that names the old field means to set Ship's default, so it wins over a Ship key
 * in the same body's map: a client that read the config, changed `defaultWorkflowId` and
 * wrote it all back would otherwise be a silent no-op. Every other row in the map stands.
 */
function aliasLegacyDefaultWorkflowId(body: unknown): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  if (!Object.prototype.hasOwnProperty.call(body, "defaultWorkflowId")) return body;
  const { defaultWorkflowId: legacy, ...rest } = body as Record<string, unknown>;
  if (legacy === undefined) return rest;
  const rows = rest.kindWorkflowDefaults ?? {};
  // Not a map, so there is no Ship row to set; the schema refuses the body as it stands.
  if (!rows || typeof rows !== "object" || Array.isArray(rows)) return rest;
  const { ship: _replaced, ...others } = rows as Record<string, unknown>;
  return {
    ...rest,
    kindWorkflowDefaults: legacy === NO_MISTAKES_REVIEW_WORKFLOW_ID ? others : { ...others, ship: legacy },
  };
}

/**
 * Policy PLUS the legacy flat command list: the complete body `PUT /api/workflows/config`
 * still accepts.
 *
 * `checkCommands` is validated here exactly as strictly as it always was, then handed to the
 * Command catalog rather than persisted beside the policy. Keeping the field on the write
 * schema is what lets the existing Settings form keep saving through one request while the
 * durable owner changes underneath it.
 */
const workflowConfigBody = WorkflowPolicySchema.extend({
  checkCommands: z
    .array(WorkflowCheckCommandSchema)
    .max(WORKFLOW_LIMITS.checkCommands)
    // `(repoRoot, slot)` is the KEY resolution picks by, so two entries sharing one are two
    // commands an operator can see and only one that can ever run - which of them depends on
    // array order, a thing no surface displays. The panel already replaces rather than
    // appends on a repeat; this is the same rule for a direct API write, which otherwise
    // stores a config the panel could not have produced.
    //
    // REFUSED, not silently deduplicated, for the reason this schema carries no `.catch()`:
    // a write that quietly dropped one of two commands is a caller who sent two and is
    // never told which survived.
    .refine(
      (commands) =>
        new Set(commands.map((entry) => `${entry.repoRoot}\u0000${entry.slot}`)).size
          === commands.length,
      { message: "Each repository may configure a slot only once" },
    )
    .default([]),
});

export function workflowRetentionSchema(defaultHistoryDays: number) {
  const fields = WorkflowPolicySchema.shape.retention.unwrap();
  return fields.extend({
    completedRunDays: fields.shape.completedRunDays.unwrap().default(defaultHistoryDays),
  }).prefault({});
}

// Keep omissions observable until the compatibility route resolves the stored overrides.
export const WorkflowConfigWriteSchema = z.preprocess(aliasLegacyDefaultWorkflowId, workflowConfigBody.extend({
  retention: WorkflowPolicyPatchSchema.shape.retention.unwrap().strip().optional(),
}));

export const WorkflowConfigSchema = z.preprocess(aliasLegacyDefaultWorkflowId, workflowConfigBody.extend({
  retentionMode: z.enum(WORKFLOW_RETENTION_MODES).default(DEFAULT_WORKFLOW_CONFIG.retentionMode),
  retentionNeedsRepair: z.boolean().optional(),
}));

/**
 * The policy read back off `app_config`, where a value this build cannot parse must not
 * throw.
 *
 * `.default()` already covers an UPGRADE - a blob written before a field existed simply
 * lacks it - so the fallback is only for a blob that is present and unreadable: a
 * downgrade from a newer build, or a hand-edited row. `getWorkflowPolicy` is on the path of
 * workflow reads and binding gates, so a throw there takes
 * all of them down over a preference.
 *
 * It falls back to defaults for authorization as a unit, and that is what makes it
 * safe. The falling-back field is `repoAllowlist`, not the consent booleans: the default
 * allowlist is EMPTY, and `repoAllowlisted(cwd, root, [])` is false for every path, so an
 * unreadable config authorises nothing in any repository whatever `liveEnabled` reads as.
 *
 * Stated that way round deliberately. `liveEnabled` now defaults ON, so an argument resting on
 * the boolean would already be wrong; the pair is the gate and only the pair. A field-by-field
 * fallback would be the dangerous one - it could keep a parsed allowlist beside a defaulted
 * consent flag and grant exactly what neither half was written to allow. An operator whose
 * config cannot be read sees authorization defaults. Independently valid retention limits remain visible.
 *
 * Commands are deliberately NOT in this fallback any more. An unreadable policy blob no
 * longer takes an operator's configured commands with it: those live in their own table with
 * their own revisions, and a preference this build cannot parse says nothing about them.
 */
function readStoredPolicyWith<Retention>(retentionSchema: z.ZodType<Retention>) {
  // A concurrency this build cannot accept reads as the default. It is not part of the
  // authorization pair above, so it must not drag the allowlist back to defaults with it.
  const preferences = WorkflowPolicySchema.omit({ retention: true }).extend({
    checkConcurrency: WorkflowPolicySchema.shape.checkConcurrency.unwrap().catch(DEFAULT_WORKFLOW_POLICY.checkConcurrency),
    useV2ByDefault: WorkflowPolicySchema.shape.useV2ByDefault.catch(undefined),
  });
  const readPreferences = z.preprocess(migrateLegacyDefaultWorkflowId, preferences).catch(() => preferences.parse({}));
  const container = z.object({ retention: z.unknown().optional() });
  return z.unknown().transform(input => {
    const stored = container.safeParse(input);
    return {
      ...readPreferences.parse(input),
      retention: retentionSchema.parse(stored.success ? stored.data.retention : null),
    };
  });
}

// The settings form displays defaults for damaged fields and keeps their valid siblings.
export function storedWorkflowPolicySchema<Retention>(retentionSchema: z.ZodType<Retention>) {
  const fields = WorkflowRetentionLimitsSchema.shape;
  return readStoredPolicyWith(z.object({
    rawEvidenceDays: fields.rawEvidenceDays.optional().catch(undefined),
    completedRunDays: fields.completedRunDays.optional().catch(undefined),
    maxCompletedRuns: fields.maxCompletedRuns.optional().catch(undefined),
  }).catch({}).transform(limits => retentionSchema.parse(limits)));
}

// A backup must preserve the distinction between absent (use the active policy default)
// and unreadable (pause the sweep). Store null for damage, including a damaged container.
const backupLimits = WorkflowPolicySchema.shape.retention.unwrap().shape;
export const StoredWorkflowPolicySchema = readStoredPolicyWith(z.object({
  rawEvidenceDays: backupLimits.rawEvidenceDays.nullable().catch(null),
  completedRunDays: backupLimits.completedRunDays.unwrap().optional().nullable().catch(null),
  maxCompletedRuns: backupLimits.maxCompletedRuns.nullable().catch(null),
}).prefault({}).nullable().catch(null));

export const CodeRabbitComparisonSchema = z.object({
  interpreterVersion: z.literal(1), yaml: CodeRabbitConfigSnapshotSchema,
  baseRef: z.string().max(500).nullable(), baseTip: CommitOidSchema.nullable(), mergeBase: CommitOidSchema.nullable(), head: CommitOidSchema.nullable(),
  empty: z.boolean(), severity: z.enum(["critical", "major", "minor", "trivial", "info"]), ruleRevision: z.number().int(),
  command: CodeRabbitCommandSchema.optional(),
  timeoutMs: z.number().int(), maxRuns: z.number().int(), error: z.string().max(2000).nullable(),
});
export const CodeRabbitReviewSummarySchema = z.object({
  comparison: CodeRabbitComparisonSchema, status: z.enum(["complete", "incomplete", "skipped"]),
  counts: z.object({critical: z.number(), major: z.number(), minor: z.number(), trivial: z.number(), info: z.number(), none: z.number()}),
  diagnostic: z.string().max(2000), titles: z.array(z.string().max(250)).max(8),
  unverified: z.number().int().nonnegative().optional(), unverifiedTitles: z.array(z.string().max(250)).max(8).optional(), remainingRuns: z.number().int().nonnegative().optional(), retryableConnection: z.literal(true).optional(), retryAt: z.number().nonnegative().optional(), expectedDuration: z.string().max(250).optional(),
});

/** What a Check node recorded, read back out of `workflow_node_attempts.output_json`. */
export const WorkflowCheckOutcomeSchema = z.object({
  changesRequested: z.literal(true).optional(),
  localInspector: LocalInspectorReviewSchema.optional(),
  review: CodeRabbitReviewSummarySchema.optional(),
  warning: z.string().max(2000).optional(),
  diagnosticError: z.string().max(2000).optional(),
  status: z.enum(WORKFLOW_CHECK_STATUSES),
  slot: z.enum(WORKFLOW_CHECK_SLOTS),
  command: z.array(z.string()).nullable(),
  commandSource: z.enum(WORKFLOW_COMMAND_SOURCES).nullable().optional(),
  misfitSignal: z.string().max(400).nullable().optional(),
  workingSubpath: z.string().max(2_000).optional(),
  exitCode: z.number().int().nullable(),
  output: z.string().max(WORKFLOW_EXECUTION_LIMITS.checkOutput),
  truncatedBytes: z.number().int().min(0),
  artifacts: z.array(z.object({
    id: z.string().min(1).max(200),
    kind: z.enum(WORKFLOW_COMMAND_ARTIFACT_KINDS),
    retainedBytes: z.number().int().nonnegative(),
    observedBytes: z.number().int().nonnegative(),
    droppedBytes: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
    captureState: z.enum(["complete", "partial"]),
    availability: z.enum(WORKFLOW_COMMAND_ARTIFACT_AVAILABILITY),
    unavailableReason: z.string().max(2_000).nullable(),
  })).max(3).optional().default([]),
  timeoutMs: z.number().int().min(WORKFLOW_COMMAND_TIMEOUT_MIN_MS)
    .max(WORKFLOW_COMMAND_TIMEOUT_MAX_MS).nullable().optional().default(null),
  note: z.string().min(1).max(WORKFLOW_EXECUTION_LIMITS.verdictSummary),
  handBack: z.object({ ok: z.literal(false), reason: z.string().max(2_000) }).optional(),
});

export const ReadWorkflowCommandOutputSchema = z.object({
  runId: z.string().min(1).max(500),
  attemptId: z.string().min(1).max(500),
  artifactId: z.string().min(1).max(500),
  cursor: z.string().max(WORKFLOW_COMMAND_OUTPUT_LIMITS.cursorChars).nullable().optional(),
  limit: z.number().int()
    .min(WORKFLOW_COMMAND_OUTPUT_LIMITS.readBytesMin)
    .max(WORKFLOW_COMMAND_OUTPUT_LIMITS.readBytesMax)
    .optional(),
}).strict();

/**
 * Foreman's proof that a completion episode is verified, offered to whatever workflow is
 * already bound to the conversation.
 *
 * The daemon selects the existing binding. A plan may supply its verified ownership as a
 * comparison guard, never as a request to select or create a binding.
 */
export const WorkflowCompletionClaimSchema = z.object({
  completionKind: z.enum(WORKFLOW_COMPLETION_KINDS),
  marker: z.string().regex(/^[a-f0-9]{64}$/),
  expectedWorkCycle: z.object({
    logicalKey: z.string().min(1).max(NOTE_KEY_MAX),
    generation: z.number().int().min(1),
  }).nullable().optional().default(null),
  summary: z.string().min(1).max(WORKFLOW_EXECUTION_LIMITS.verdictSummary),
  evidenceFingerprint: z.string().min(1).max(200),
  expectedIntent: SessionIntentGuardSchema.nullable().optional().default(null),
  expectedContinuationPacket: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  expectedOperatorAnswersDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  expectedPlanPublication: PlanPublicationContextSchema.optional(),
}).superRefine((claim, ctx) => {
  if (claim.completionKind === "prompted" && !claim.expectedWorkCycle) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Prompted completion requires a work cycle" });
  }
  if (claim.completionKind === "drain" && claim.expectedWorkCycle) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Drain completion cannot consume a work cycle" });
  }
});
export type WorkflowCompletionClaimInput = z.infer<typeof WorkflowCompletionClaimSchema>;

export const WorkflowCompletionClaimResultSchema = z.discriminatedUnion("claimed", [
  z.object({
    claimed: z.literal(false),
    reason: z.enum(["no_binding", "manual_trigger"]),
  }),
  z.object({
    claimed: z.literal(true),
    runId: z.string().min(1),
    submissionId: z.string().min(1).nullable(),
    state: z.enum(["started", "resubmitted", "already_claimed", "blocked"]),
  }),
]);

export const RetryWorkflowDeliverySchema = z.object({
  requestId: z.string().min(1).max(200),
  expectedSessionId: z.string().min(1),
  expectedNoteKey: z.string().min(1),
});
export type RetryWorkflowDelivery = z.infer<typeof RetryWorkflowDeliverySchema>;

export const ResolveWorkflowDeliverySchema = z.discriminatedUnion("resolution", [
  z.object({
    requestId: z.string().min(1).max(200),
    resolution: z.literal("mark_delivered"),
  }),
  z.object({
    requestId: z.string().min(1).max(200),
    resolution: z.literal("discard_and_new_round"),
    confirmation: z.string().max(200).optional(),
    expectedSessionId: z.string().min(1),
    expectedNoteKey: z.string().min(1),
  }),
]);
export type ResolveWorkflowDelivery = z.infer<typeof ResolveWorkflowDeliverySchema>;

export const WorkflowTriggerSourceSchema = z.enum(WORKFLOW_TRIGGER_SOURCES);
export const WorkflowExternalSourceKindSchema = z.enum(WORKFLOW_EXTERNAL_SOURCE_KINDS);

/**
 * What an externally sourced submission must observe before its evidence becomes durable.
 *
 * `expectedHeadSha` is a complete lowercase SHA-1 or SHA-256 commit id. An abbreviated one is
 * refused rather than resolved: the daemon compares it against exactly what it captured, so a
 * prefix would simply never match and the run would block with a message that blamed the
 * session rather than the request.
 *
 * `requireCleanWorktree` is `z.literal(true)`, matching the wire type: a matching HEAD with
 * uncommitted changes is not the artifact the caller selected, so there is no valid request
 * that turns the check off.
 */
export const WorkflowCaptureExpectationSchema = z.object({
  expectedHeadSha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  requireCleanWorktree: z.literal(true),
});

// Exported closed schemas make durable row parsers reject unknown values before constructing
// typed runtime records.
export const WorkflowRunStatusSchema = z.enum(WORKFLOW_RUN_STATUSES);
export const WorkflowSubmissionModeSchema = z.enum(WORKFLOW_SUBMISSION_MODES);
export const WorkflowSubmissionStatusSchema = z.enum(WORKFLOW_SUBMISSION_STATUSES);
export const WorkflowNodeAttemptStateSchema = z.enum(WORKFLOW_NODE_ATTEMPT_STATES);

// ---- multi-agent ensembles ----
//
// The durable half of `@shared/ensemble.ts`. Row parsers in `src/server/ensembles/store.ts`
// classify every TEXT enum and validate every JSON column before a typed record exists:
// unknown enums degrade to null for version skew, while malformed JSON fails at ONE boundary
// rather than surfacing as an undefined three call sites later. The store, read routes, MCP
// submission tool and eventual dashboard all consume these shapes rather than inventing a
// second wire vocabulary.

/**
 * Recursive, JSON-only payload validation, with an optional bound on every array and object in
 * the value. The durable rows below carry none: they are this daemon's own writes, already
 * capped in bytes. A value that arrives in a REQUEST does carry one, so an oversized container
 * is refused before Zod parses its entries (GHSA-mrhx-c7xc-m3w5).
 */
function ensembleJson(maxEntries: number | null): z.ZodType<EnsembleJson, EnsembleJson> {
  const value: z.ZodType<EnsembleJson, EnsembleJson> = z.lazy(() =>
    z.union([
      z.null(),
      z.boolean(),
      z.number().finite(),
      z.string(),
      maxEntries === null ? z.array(value) : z.array(value).max(maxEntries),
      maxEntries === null ? z.record(z.string(), value) : boundedRecord(z.string(), value, maxEntries),
    ]),
  );
  return value;
}

/** Recursive, JSON-only durable payload validation. */
export const EnsembleJsonSchema = ensembleJson(null);

export const EnsemblePayloadEnvelopeSchema: z.ZodType<EnsemblePayloadEnvelope, EnsemblePayloadEnvelope> = z.object({
  payloadVersion: z.literal(ENSEMBLE_PAYLOAD_VERSION),
  body: EnsembleJsonSchema,
});

export const EnsembleStatusSchema = z.enum(ENSEMBLE_STATUSES);
export const EnsembleMemberStatusSchema = z.enum(ENSEMBLE_MEMBER_STATUSES);
export const EnsembleAttemptStatusSchema = z.enum(ENSEMBLE_ATTEMPT_STATUSES);
export const EnsembleArtifactKindSchema = z.enum(ENSEMBLE_ARTIFACT_KINDS);
export const EnsembleArtifactStatusSchema = z.enum(ENSEMBLE_ARTIFACT_STATUSES);
export const EnsembleStageDriverKindSchema = z.enum(ENSEMBLE_STAGE_DRIVER_KINDS);
export const EnsembleStageStatusSchema = z.enum(ENSEMBLE_STAGE_STATUSES);
export const EnsembleEvaluationStatusSchema = z.enum(ENSEMBLE_EVALUATION_STATUSES);
export const EnsembleDecisionStatusSchema = z.enum(ENSEMBLE_DECISION_STATUSES);
export const EnsembleDecisionActorSchema = z.enum(ENSEMBLE_DECISION_ACTORS);
export const EnsembleLlmPurposeSchema = z.enum(ENSEMBLE_LLM_PURPOSES);
export const EnsembleLlmCallStateSchema = z.enum(ENSEMBLE_LLM_CALL_STATES);
export const EnsembleSourceKindSchema = z.enum(ENSEMBLE_SOURCE_KINDS);
export const EnsembleStrategyIdSchema = z.enum(ENSEMBLE_STRATEGY_IDS);
export const EnsembleDriverKeySchema = z.enum(ENSEMBLE_DRIVER_KEYS);

/**
 * The opaque `id@version` key a compiled plan persists.
 *
 * Deliberately a bounded STRING and not `EnsembleStrategyIdSchema`: this is the field that
 * lets a run written by a newer build load at all. Creation validates the id against the
 * exhaustive catalog; a plan read back off disk validates only that the key is bounded and
 * well-formed, and an id nobody recognises becomes a visible "this build cannot run it"
 * rather than a parse failure that hides the run entirely.
 */
const VERSIONED_KEY = /^[a-z][a-z0-9_]*@[1-9][0-9]{0,4}$/;

export const EnsembleStrategyKeySchema = z
  .string()
  .min(3)
  .max(ENSEMBLE_LIMITS.strategyKey)
  .regex(VERSIONED_KEY, "strategy key must be id@version");

/**
 * A stage's driver key as PERSISTED - bounded and well-formed, not checked against the
 * drivers this build ships.
 *
 * Same argument as `EnsembleStrategyKeySchema`: a plan naming `comparative_review@2` must
 * stay readable on a build that only has `@1`, so an operator can see what the run was
 * going to do and cancel it. `knownDriverKey` is where "readable" stops and "executable"
 * begins, and `EnsembleDriverKeySchema` above is what a COMPILER's output is checked
 * against, where naming a driver that does not exist is a bug rather than a version skew.
 */
export const EnsembleDriverKeyRefSchema = z
  .string()
  .min(3)
  .max(ENSEMBLE_LIMITS.strategyKey)
  .regex(VERSIONED_KEY, "driver key must be id@version");

const ensembleId = z.string().min(1).max(200);
const ensembleStageId = z.string().min(1).max(ENSEMBLE_LIMITS.stageId);
const ensembleRoleKey = z.string().min(1).max(ENSEMBLE_LIMITS.roleKey);

export const EnsembleBudgetSchema = z.object({
  maxMembers: z.number().int().min(1).max(ENSEMBLE_HARD_LIMITS.maxMembers),
  maxConcurrentMembers: z.number().int().min(1).max(ENSEMBLE_HARD_LIMITS.maxConcurrentMembers),
  maxWaves: z.number().int().min(1).max(ENSEMBLE_HARD_LIMITS.maxWaves),
  maxStageAttempts: z.number().int().min(1).max(ENSEMBLE_HARD_LIMITS.maxStageAttempts),
  deadlineMs: z.number().int().positive().nullable(),
});

export const EnsembleInformationPolicySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("isolated") }),
]);

export const EnsembleMemberInputSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("run_base") }),
  z.object({
    kind: z.literal("parent_artifacts"),
    roleKeys: z.array(ensembleRoleKey).min(1).max(ENSEMBLE_HARD_LIMITS.maxMembers),
  }),
]);

export const EnsembleRoleSpecSchema = z.object({
  key: ensembleRoleKey,
  label: z.string().min(1).max(ENSEMBLE_LIMITS.roleLabel),
  ordinal: z.number().int().positive(),
  wave: z.number().int().positive(),
  agent: z.enum(AGENT_TYPES).nullable(),
  model: ModelIdSchema.nullable(),
  effort: EffortLevelSchema.nullable(),
  approach: z.string().max(ENSEMBLE_LIMITS.approach).nullable(),
  promptTemplate: z.string().max(ENSEMBLE_LIMITS.rolePrompt),
  requiredArtifacts: z.array(EnsembleArtifactKindSchema).max(ENSEMBLE_ARTIFACT_KINDS.length),
  input: EnsembleMemberInputSchema,
});

export const EnsembleBarrierSpecSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }),
  z.object({
    kind: z.literal("members_settled"),
    roleKeys: z.array(ensembleRoleKey).min(1).max(ENSEMBLE_HARD_LIMITS.maxMembers),
    minEligible: z.number().int().min(1).max(ENSEMBLE_HARD_LIMITS.maxMembers),
    requiredArtifacts: z.array(EnsembleArtifactKindSchema).max(ENSEMBLE_ARTIFACT_KINDS.length),
  }),
  z.object({
    kind: z.literal("stages_succeeded"),
    stageIds: z.array(ensembleStageId).min(1).max(50),
  }),
  z.object({ kind: z.literal("human_decision") }),
]);

export const EnsembleEvaluatorGuidanceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("builtin"), rubricId: z.string().min(1).max(120) }),
  z.object({
    kind: z.literal("persona"),
    personaId: z.string().min(1).max(200),
    revision: z.number().int().positive(),
    name: z.string().min(1).max(200),
    // The pinned guidance bytes. Bounded to `reviewGuidanceBytes` rather than the Persona's
    // own 100 KiB ceiling because this text lives inside the byte-capped compiled plan; the
    // resolver truncates to this bound before the plan is ever validated.
    guidanceMarkdown: z
      .string()
      .refine((value) => utf8AtMost(value, ENSEMBLE_LIMITS.reviewGuidanceBytes), {
        message: `guidance exceeds ${ENSEMBLE_LIMITS.reviewGuidanceBytes} UTF-8 bytes`,
      }),
    runner: z.enum(LLM_RUNNER_IDS).nullable(),
    model: ModelIdSchema.nullable(),
    effort: EffortLevelSchema.optional(),
  }),
]);

export const EnsemblePanelJudgeSpecSchema = z.object({
  key: z.string().min(1).max(ENSEMBLE_LIMITS.roleKey),
  label: z.string().min(1).max(ENSEMBLE_LIMITS.roleLabel),
  ordinal: z.number().int().positive(),
  guidance: EnsembleEvaluatorGuidanceSchema,
  runner: z.enum(LLM_RUNNER_IDS).nullable(),
  model: ModelIdSchema.nullable(),
});

/**
 * A review stage's evaluator, as a discriminated union.
 *
 * The panel arm's `minSuccessfulJudges` is bounded at both ends against the judge count by the
 * refinement below rather than by a constant: a quorum of one is a panel that can recommend from a
 * single surviving ballot (whose disagreement measure is vacuously zero, which reads on screen as
 * unanimity), and a quorum above the judge count is a stage that can never succeed. Both are plans
 * the compiler must be unable to emit, and this is where an in-flight snapshot written by any
 * build is held to it.
 */
export const EnsembleEvaluatorPolicySchema = z
  .discriminatedUnion("kind", [
    z.object({
      kind: z.literal("comparative_llm"),
      guidance: EnsembleEvaluatorGuidanceSchema,
      runner: z.enum(LLM_RUNNER_IDS).nullable(),
      model: ModelIdSchema.nullable(),
      anonymizeSubjects: z.boolean(),
      materialBudgetBytes: z.number().int().positive(),
    }),
    z.object({
      kind: z.literal("consensus_llm"),
      guidance: EnsembleEvaluatorGuidanceSchema,
      runner: z.enum(LLM_RUNNER_IDS).nullable(),
      model: ModelIdSchema.nullable(),
      anonymizeSubjects: z.boolean(),
      materialBudgetBytes: z.number().int().positive(),
    }),
    z.object({
      kind: z.literal("panel_llm"),
      judges: z.array(EnsemblePanelJudgeSpecSchema).min(2).max(ENSEMBLE_HARD_LIMITS.maxMembers),
      minSuccessfulJudges: z.number().int().min(2).max(ENSEMBLE_HARD_LIMITS.maxMembers),
      anonymizeSubjects: z.boolean(),
      materialBudgetBytes: z.number().int().positive(),
    }),
  ])
  .superRefine((policy, ctx) => {
    if (policy.kind !== "panel_llm") return;
    if (policy.minSuccessfulJudges > policy.judges.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["minSuccessfulJudges"],
        message: "the quorum cannot exceed the number of judges on the panel",
      });
    }
    const keys = new Set(policy.judges.map((judge) => judge.key));
    if (keys.size !== policy.judges.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["judges"], message: "judge keys must be unique" });
    }
  });

export const EnsembleSubjectPolicySchema = z.object({
  kind: z.literal("ready_artifacts"),
  artifactKind: EnsembleArtifactKindSchema,
  minSubjects: z.number().int().min(1).max(ENSEMBLE_HARD_LIMITS.maxMembers),
  maxSubjects: z.number().int().min(1).max(ENSEMBLE_HARD_LIMITS.maxMembers),
});

/**
 * Both members carry the same two eligibility fields because the generic engine reads them
 * WITHOUT narrowing on the kind - see `EnsembleDecisionPolicy`. `answer_divergences` renders its
 * options from the decision stage's persisted input rather than from a static scorecard.
 */
export const EnsembleDecisionPolicySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("select_one"),
    eligibleArtifactKind: EnsembleArtifactKindSchema,
    minEligibleSubjects: z.number().int().min(1).max(ENSEMBLE_HARD_LIMITS.maxMembers),
  }),
  z.object({
    kind: z.literal("answer_divergences"),
    eligibleArtifactKind: EnsembleArtifactKindSchema,
    minEligibleSubjects: z.number().int().min(1).max(ENSEMBLE_HARD_LIMITS.maxMembers),
  }),
]);

/**
 * `requiresHumanDecision` is `z.literal(true)` on every member, matching the wire type and
 * `WorkflowCaptureExpectationSchema.requireCleanWorktree`. `select_one` finalization resets a
 * branch and reaps worktrees, so there is no valid plan that turns the confirmation off;
 * `retain_all` destroys nothing but its terminal outcome IS the human's answer, so a plan that
 * could reach it unattended would file a question set as settled.
 */
export const EnsembleFinalizationPolicySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("select_one"),
    requiresHumanDecision: z.literal(true),
    loserPolicy: z.literal("reap_worktrees"),
  }),
  z.object({
    kind: z.literal("retain_all"),
    requiresHumanDecision: z.literal(true),
    loserPolicy: z.literal("retain"),
  }),
]);

const ensembleStageBase = {
  id: ensembleStageId,
  ordinal: z.number().int().positive(),
  label: z.string().min(1).max(ENSEMBLE_LIMITS.stageLabel),
  driverKey: EnsembleDriverKeyRefSchema,
  dependsOn: z.array(ensembleStageId).max(50),
  barrier: EnsembleBarrierSpecSchema,
  maxAttempts: z.number().int().min(1).max(ENSEMBLE_HARD_LIMITS.maxStageAttempts),
};

export const EnsembleStageSpecSchema = z.discriminatedUnion("driverKind", [
  z.object({
    ...ensembleStageBase,
    driverKind: z.literal("member"),
    wave: z.number().int().positive(),
    roleKeys: z.array(ensembleRoleKey).min(1).max(ENSEMBLE_HARD_LIMITS.maxMembers),
  }),
  z.object({
    ...ensembleStageBase,
    driverKind: z.literal("review"),
    evaluator: EnsembleEvaluatorPolicySchema,
    subjects: EnsembleSubjectPolicySchema,
  }),
  z.object({
    ...ensembleStageBase,
    driverKind: z.literal("decision"),
    decision: EnsembleDecisionPolicySchema,
  }),
  z.object({
    ...ensembleStageBase,
    driverKind: z.literal("finalize"),
    finalization: EnsembleFinalizationPolicySchema,
  }),
]);

/**
 * The immutable plan a run executes for its whole life.
 *
 * `planVersion` is pinned to exactly what this build understands. A snapshot from the future
 * fails HERE, which is what turns it into a visible unreadable run rather than a plan
 * half-read through today's field names.
 */
export const CompiledEnsemblePlanSchema = z
  .object({
    planVersion: z.literal(ENSEMBLE_PLAN_VERSION),
    strategyKey: EnsembleStrategyKeySchema,
    budget: EnsembleBudgetSchema,
    information: EnsembleInformationPolicySchema,
    roles: z.array(EnsembleRoleSpecSchema).min(1).max(ENSEMBLE_HARD_LIMITS.maxMembers),
    stages: z.array(EnsembleStageSpecSchema).min(1).max(50),
  })
  // Structural integrity, checked once here rather than in each compiler and again in the
  // engine: a stage naming a role or a dependency that does not exist is a plan that would
  // block forever at a barrier nothing can satisfy, and it would do so only at runtime.
  .superRefine((plan, ctx) => {
    const roleKeys = new Set(plan.roles.map((role) => role.key));
    if (roleKeys.size !== plan.roles.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["roles"], message: "role keys must be unique" });
    }
    if (plan.roles.length > plan.budget.maxMembers) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["budget", "maxMembers"],
        message: "the compiled roster is larger than the plan's own hard member cap",
      });
    }
    if (plan.budget.maxConcurrentMembers > plan.budget.maxMembers) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["budget", "maxConcurrentMembers"],
        message: "concurrent members cannot exceed the plan's member cap",
      });
    }
    const waveOf = new Map(plan.roles.map((role) => [role.key, role.wave]));
    plan.roles.forEach((role, index) => {
      if (role.wave > plan.budget.maxWaves) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["roles", index, "wave"],
          message: `role ${role.key} exceeds the plan's wave cap`,
        });
      }
      // A parent-artifact input names the roles whose immutable artifacts this member starts
      // from. Each parent must exist and must launch in an EARLIER wave, or the launch runtime
      // would wait on an artifact from a member that has not run - the same forever-blocked
      // barrier the checks above rule out, arriving through the input edge instead.
      if (role.input.kind === "parent_artifacts") {
        for (const parentKey of role.input.roleKeys) {
          const parentWave = waveOf.get(parentKey);
          if (parentWave === undefined) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["roles", index, "input", "roleKeys"],
              message: `role ${role.key} starts from unknown role ${parentKey}`,
            });
          } else if (parentWave >= role.wave) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["roles", index, "input", "roleKeys"],
              message: `role ${role.key} starts from ${parentKey}, which is not in an earlier wave`,
            });
          }
        }
      }
    });
    const stageIds = new Set(plan.stages.map((stage) => stage.id));
    if (stageIds.size !== plan.stages.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["stages"], message: "stage ids must be unique" });
    }
    plan.stages.forEach((stage, index) => {
      if (stage.maxAttempts > plan.budget.maxStageAttempts) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["stages", index, "maxAttempts"],
          message: `stage ${stage.id} exceeds the plan's attempt cap`,
        });
      }
      for (const dependency of stage.dependsOn) {
        if (!stageIds.has(dependency)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["stages", index, "dependsOn"],
            message: `stage ${stage.id} depends on unknown stage ${dependency}`,
          });
        }
      }
      const named =
        stage.driverKind === "member"
          ? stage.roleKeys
          : stage.barrier.kind === "members_settled"
            ? stage.barrier.roleKeys
            : [];
      for (const key of named) {
        if (!roleKeys.has(key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["stages", index],
            message: `stage ${stage.id} names unknown role ${key}`,
          });
        }
      }
      if (stage.driverKind === "member") {
        if (stage.wave > plan.budget.maxWaves) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["stages", index, "wave"],
            message: `stage ${stage.id} exceeds the plan's wave cap`,
          });
        }
        if (new Set(stage.roleKeys).size !== stage.roleKeys.length) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["stages", index, "roleKeys"],
            message: `stage ${stage.id} role keys must be unique`,
          });
        }
      }
      if (stage.barrier.kind === "members_settled") {
        const barrierRoles = new Set(stage.barrier.roleKeys);
        if (barrierRoles.size !== stage.barrier.roleKeys.length) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["stages", index, "barrier", "roleKeys"],
            message: `stage ${stage.id} barrier role keys must be unique`,
          });
        }
        if (stage.barrier.minEligible > barrierRoles.size) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["stages", index, "barrier", "minEligible"],
            message: `stage ${stage.id} requires more eligible members than it names`,
          });
        }
      }
      if (stage.driverKind === "review") {
        if (stage.subjects.minSubjects > stage.subjects.maxSubjects) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["stages", index, "subjects", "minSubjects"],
            message: `stage ${stage.id} minimum subjects exceed its maximum`,
          });
        }
        if (stage.subjects.maxSubjects > plan.budget.maxMembers) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["stages", index, "subjects", "maxSubjects"],
            message: `stage ${stage.id} subjects exceed the plan's member cap`,
          });
        }
      }
      if (
        stage.driverKind === "decision" &&
        stage.decision.minEligibleSubjects > plan.budget.maxMembers
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["stages", index, "decision", "minEligibleSubjects"],
          message: `stage ${stage.id} eligible subjects exceed the plan's member cap`,
        });
      }
      if (stage.barrier.kind === "stages_succeeded") {
        for (const dependency of stage.barrier.stageIds) {
          if (!stageIds.has(dependency)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["stages", index, "barrier"],
              message: `stage ${stage.id} waits on unknown stage ${dependency}`,
            });
          }
        }
      }
    });

    const dependencies = new Map(
      plan.stages.map((stage) => [
        stage.id,
        [
          ...stage.dependsOn,
          ...(stage.barrier.kind === "stages_succeeded" ? stage.barrier.stageIds : []),
        ],
      ]),
    );
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const cyclic = new Set<string>();
    const visit = (stageId: string): void => {
      if (visited.has(stageId)) return;
      if (visiting.has(stageId)) {
        cyclic.add(stageId);
        return;
      }
      visiting.add(stageId);
      for (const dependency of dependencies.get(stageId) ?? []) {
        if (!dependencies.has(dependency)) continue;
        visit(dependency);
        if (cyclic.has(dependency)) cyclic.add(stageId);
      }
      visiting.delete(stageId);
      visited.add(stageId);
    };
    for (const stage of plan.stages) visit(stage.id);
    if (cyclic.size > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["stages"],
        message: `stage dependencies must be acyclic: ${[...cyclic].join(", ")}`,
      });
    }
  });

export const EnsembleOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("selected"),
    memberIds: z.array(ensembleId).max(ENSEMBLE_HARD_LIMITS.maxMembers),
    artifactIds: z.array(ensembleId).max(ENSEMBLE_HARD_LIMITS.maxMembers),
    materializedTaskId: ensembleId.nullable(),
  }),
  z.object({
    kind: z.literal("synthesized"),
    memberId: ensembleId,
    artifactId: ensembleId,
    materializedTaskId: ensembleId.nullable(),
  }),
  z.object({
    kind: z.literal("retained"),
    memberIds: z.array(ensembleId).max(ENSEMBLE_HARD_LIMITS.maxMembers),
    artifactIds: z.array(ensembleId).max(ENSEMBLE_HARD_LIMITS.maxMembers),
  }),
  z.object({
    kind: z.literal("no_consensus"),
    artifactIds: z.array(ensembleId).max(ENSEMBLE_HARD_LIMITS.maxMembers),
    reason: z.string().max(ENSEMBLE_LIMITS.rationale),
  }),
]);

export const EnsembleUnreadableSchema: z.ZodType<EnsembleUnreadable, EnsembleUnreadable> = z.object({
  reason: z.string(),
  fields: z.array(z.string()),
});

/**
 * The pinned post-selection Workflow handoff snapshot, validated on read.
 *
 * Full commit ids only for `expectedHeadSha` (the same 40/64-hex shape Workflow capture
 * expectations use) - a ref name would mean something different an hour later, which is the
 * drift a pin exists to remove. The mode fields are bounded free strings because they are a
 * display snapshot of the pinned defaults, not a live enum this build must be able to name.
 */
export const EnsembleWorkflowHandoffSchema: z.ZodType<EnsembleWorkflowHandoff, EnsembleWorkflowHandoff> = z.object({
  workflowId: z.string().min(1).max(200),
  workflowVersionId: z.string().min(1).max(200),
  workflowVersion: z.number().int(),
  workflowName: z.string().max(ENSEMBLE_LIMITS.strategyLabel),
  triggerMode: z.string().max(60),
  deliveryMode: z.string().max(60),
  maxRepairRounds: z.number().int(),
  completionPolicy: z.string().max(60),
  state: z.enum(ENSEMBLE_WORKFLOW_HANDOFF_STATES),
  sourceKey: z.string().max(ENSEMBLE_LIMITS.sourceKey).nullable(),
  expectedHeadSha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/).nullable(),
  restoreRetryRequired: z.boolean().optional(),
  previewResumePending: z.boolean().optional(),
  bindingId: z.string().min(1).max(200).nullable(),
  runId: z.string().min(1).max(200).nullable(),
  submissionId: z.string().min(1).max(200).nullable(),
  error: z.string().max(ENSEMBLE_LIMITS.errorText).nullable(),
});

export const EnsembleRunSchema: z.ZodType<EnsembleRun, EnsembleRun> = z.object({
  id: ensembleId,
  sourceKind: EnsembleSourceKindSchema.nullable(),
  sourceKey: z.string(),
  sourceId: z.string().nullable(),
  strategyId: EnsembleStrategyIdSchema.nullable(),
  strategyKey: z.string(),
  strategyVersion: z.number().int(),
  strategyLabel: z.string(),
  title: z.string(),
  intent: z.string(),
  repoRoot: z.string(),
  baseBranch: z.string().nullable(),
  baseSha: z.string().nullable(),
  plan: CompiledEnsemblePlanSchema.nullable(),
  strategyConfig: EnsembleJsonSchema,
  status: EnsembleStatusSchema.nullable(),
  activeStageId: z.string().nullable(),
  outcome: EnsembleOutcomeSchema.nullable(),
  workflowHandoff: EnsembleWorkflowHandoffSchema.nullable(),
  unreadable: EnsembleUnreadableSchema.nullable(),
  failureAcknowledgedAt: z.number().int().nullable(),
  error: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  completedAt: z.number().int().nullable(),
});

export const EnsembleMemberSchema: z.ZodType<EnsembleMember, EnsembleMember> = z.object({
  id: ensembleId,
  runId: ensembleId,
  roleKey: z.string(),
  roleLabel: z.string(),
  ordinal: z.number().int(),
  wave: z.number().int(),
  taskId: z.string().nullable(),
  status: EnsembleMemberStatusSchema.nullable(),
  selectedAttemptId: z.string().nullable(),
  resultLabel: z.string().nullable(),
  error: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});

export const EnsembleAttemptSchema: z.ZodType<EnsembleAttempt, EnsembleAttempt> = z.object({
  id: ensembleId,
  runId: ensembleId,
  memberId: ensembleId,
  attempt: z.number().int(),
  taskId: z.string().nullable(),
  sessionId: z.string().nullable(),
  agent: z.enum(AGENT_TYPES).nullable(),
  requestedModel: z.string().nullable(),
  requestedEffort: EffortLevelSchema.nullable(),
  observedModel: z.string().nullable(),
  baseSha: z.string().nullable(),
  worktreePath: z.string().nullable(),
  branch: z.string().nullable(),
  status: EnsembleAttemptStatusSchema.nullable(),
  error: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  startedAt: z.number().int().nullable(),
  finishedAt: z.number().int().nullable(),
});

export const EnsembleArtifactSchema: z.ZodType<EnsembleArtifact, EnsembleArtifact> = z.object({
  id: ensembleId,
  runId: ensembleId,
  attemptId: z.string().nullable(),
  kind: EnsembleArtifactKindSchema.nullable(),
  formatVersion: z.number().int(),
  attempt: z.number().int(),
  status: EnsembleArtifactStatusSchema.nullable(),
  locator: EnsembleJsonSchema,
  digest: z.string(),
  metadata: EnsembleJsonSchema,
  error: z.string().nullable(),
  createdAt: z.number().int(),
  readyAt: z.number().int().nullable(),
});

export const EnsembleStageAttemptSchema: z.ZodType<EnsembleStageAttempt, EnsembleStageAttempt> = z.object({
  id: ensembleId,
  runId: ensembleId,
  stageId: z.string(),
  driverKind: EnsembleStageDriverKindSchema.nullable(),
  driverKey: EnsembleDriverKeySchema.nullable(),
  attempt: z.number().int(),
  commandKey: z.string(),
  status: EnsembleStageStatusSchema.nullable(),
  input: EnsembleJsonSchema,
  output: EnsembleJsonSchema.nullable(),
  error: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  startedAt: z.number().int().nullable(),
  finishedAt: z.number().int().nullable(),
});

export const EnsembleEvaluationSchema: z.ZodType<EnsembleEvaluation, EnsembleEvaluation> = z.object({
  id: ensembleId,
  runId: ensembleId,
  stageAttemptId: ensembleId,
  attempt: z.number().int(),
  method: z.string(),
  runnerId: z.string().nullable(),
  modelId: z.string().nullable(),
  inputFingerprint: z.string(),
  subjectArtifactIds: z.array(z.string()),
  result: EnsemblePayloadEnvelopeSchema.nullable(),
  status: EnsembleEvaluationStatusSchema.nullable(),
  error: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  finishedAt: z.number().int().nullable(),
});

export const EnsembleLlmCallSchema: z.ZodType<EnsembleLlmCall, EnsembleLlmCall> = z.object({
  id: ensembleId,
  runId: ensembleId,
  stageAttemptId: z.string().nullable(),
  evaluationId: z.string().nullable(),
  purpose: EnsembleLlmPurposeSchema.nullable(),
  runnerId: z.string(),
  modelId: z.string(),
  attempt: z.number().int(),
  state: EnsembleLlmCallStateSchema.nullable(),
  startedAt: z.number().int(),
  finishedAt: z.number().int().nullable(),
  durationMs: z.number().int().nullable(),
  inputBytes: z.number().int(),
  outputBytes: z.number().int(),
  costUsd: z.number().nullable(),
  errorCode: z.string().nullable(),
});

export const EnsembleDecisionSchema: z.ZodType<EnsembleDecision, EnsembleDecision> = z.object({
  id: ensembleId,
  runId: ensembleId,
  version: z.number().int(),
  actor: EnsembleDecisionActorSchema.nullable(),
  actorId: z.string().nullable(),
  status: EnsembleDecisionStatusSchema.nullable(),
  selection: EnsemblePayloadEnvelopeSchema,
  rationale: z.string(),
  finalizationStageAttemptId: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});

export const EnsembleEventSchema: z.ZodType<EnsembleEvent, EnsembleEvent> = z.object({
  id: z.number().int(),
  runId: ensembleId,
  ts: z.number().int(),
  kind: z.string(),
  payload: EnsembleJsonSchema,
});

export const EnsembleSummarySchema: z.ZodType<EnsembleSummary, EnsembleSummary> = z.object({
  id: ensembleId,
  title: z.string(),
  repoRoot: z.string(),
  strategyId: EnsembleStrategyIdSchema.nullable(),
  strategyKey: z.string(),
  strategyLabel: z.string(),
  strategyVersion: z.number().int(),
  status: EnsembleStatusSchema.nullable(),
  activeStageId: z.string().nullable(),
  memberCount: z.number().int().nonnegative(),
  launchedMembers: z.number().int().nonnegative(),
  maxMembers: z.number().int().nonnegative(),
  readyArtifacts: z.number().int().nonnegative(),
  membersOut: z.number().int().nonnegative(),
  membersNeedingInput: z.number().int().nonnegative(),
  membersReady: z.number().int().nonnegative(),
  selectedMemberId: z.string().nullable(),
  outcomeKind: z.enum(ENSEMBLE_OUTCOME_KINDS).nullable(),
  unreadable: EnsembleUnreadableSchema.nullable(),
  failureAcknowledgedAt: z.number().int().nullable(),
  attention: z.boolean(),
  error: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  completedAt: z.number().int().nullable(),
});

export const EnsembleRunDetailSchema: z.ZodType<EnsembleRunDetail, EnsembleRunDetail> = z.object({
  run: EnsembleRunSchema,
  members: z.array(EnsembleMemberSchema),
  attempts: z.array(EnsembleAttemptSchema),
  artifacts: z.array(EnsembleArtifactSchema),
  stageAttempts: z.array(EnsembleStageAttemptSchema),
  evaluations: z.array(EnsembleEvaluationSchema),
  decisions: z.array(EnsembleDecisionSchema),
  llmCalls: z.array(EnsembleLlmCallSchema),
  events: z.array(EnsembleEventSchema),
});

/**
 * What a caller asks for.
 *
 * `strategyConfig` stays `unknown` here on purpose: the generic envelope must not know what
 * a roster is, and the chosen strategy's own schema is the only thing that can validate it.
 * The daemon re-parses it through the descriptor at creation, which is the one place the
 * config's type is known - the same split `TaskSourceInstanceSchema` makes.
 */
/**
 * An operator's optional choice to review the finalized winner through a published Workflow.
 *
 * Both a workflow id AND a version number: the daemon resolves them to one immutable published
 * version at creation and pins its display snapshot, so a later edit or archive cannot re-aim it.
 * A caller never supplies the version id, binding defaults, or mode - those are read off the
 * pinned version. An unavailable mode is a typed refusal.
 */
export const EnsembleWorkflowPlacementSchema = z.object({
  workflowId: z.string().min(1).max(200),
  workflowVersion: z.number().int().positive(),
});
export type EnsembleWorkflowPlacement = z.infer<typeof EnsembleWorkflowPlacementSchema>;

export const EnsembleCreateInputSchema = z.object({
  sourceKey: z.string().min(1).max(ENSEMBLE_LIMITS.sourceKey),
  sourceKind: EnsembleSourceKindSchema.default("manual"),
  sourceId: z.string().min(1).max(ENSEMBLE_LIMITS.sourceId).nullable().default(null),
  title: z.string().trim().min(1).max(ENSEMBLE_LIMITS.title),
  intent: z.string().min(1).max(ENSEMBLE_LIMITS.intent),
  repoRoot: z.string().min(1),
  strategyId: EnsembleStrategyIdSchema,
  /** Absent means "this build's current version for that strategy". */
  strategyVersion: z.number().int().positive().optional(),
  strategyConfig: z.unknown().default({}),
  /** Optional post-selection Workflow handoff; the daemon resolves it to an immutable version. */
  workflow: EnsembleWorkflowPlacementSchema.nullable().default(null),
  /** Optional open work stream id chosen at Ensemble Dispatch; null/absent means Default. */
  workStreamId: WorkStreamIdSchema.nullable().optional(),
});
export type EnsembleCreateBody = z.infer<typeof EnsembleCreateInputSchema>;

/**
 * A side-effect-free draft validation, sharing the create body's shape so an estimate the
 * preview shows can never drift from what create would accept. `sourceKey` stays required so
 * the two bodies are one shape; preview never persists it.
 */
export const EnsemblePreviewSchema = EnsembleCreateInputSchema;
export type EnsemblePreviewBody = z.infer<typeof EnsemblePreviewSchema>;

/**
 * Explicit terminal-history/ref deletion, confirmed by echoing the run id.
 *
 * The id is in the URL AND the body, and they must match: deletion removes generated private
 * refs, and a body-less DELETE is one accidental double-click from erasing a run's evidence.
 */
export const EnsembleDeleteSchema = z.object({ confirmId: ensembleId });
export type EnsembleDeleteBody = z.infer<typeof EnsembleDeleteSchema>;

/**
 * The generic operator authorities over one run.
 *
 * One discriminated union behind the actions route rather than a route family per verb: a
 * strategy composed only from existing primitives must add nothing here, so a proposal that
 * needs a new member is evidence of a new primitive rather than a new strategy.
 */
export const EnsembleActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("retry_stage"), stageId: ensembleStageId }),
  z.object({ kind: z.literal("retry_member"), memberId: ensembleId }),
  z.object({ kind: z.literal("withdraw_member"), memberId: ensembleId }),
  z.object({
    kind: z.literal("decide"),
    /** Client-stable idempotency key: a lost response returns the same recorded decision. */
    requestId: z.string().min(1).max(900),
    /** The state the caller believes it is deciding in. A mismatch is a `409`, never an act. */
    expectedStatus: EnsembleStatusSchema,
    /** The outcome, re-validated by the compiled decision driver against eligible artifacts. */
    selection: ensembleJson(ENSEMBLE_LIMITS.decisionSelectionEntries),
    rationale: z.string().max(ENSEMBLE_LIMITS.rationale).default(""),
    /** The literal `true`: destructive finalization is unreachable without explicit confirmation. */
    confirmDestructive: z.literal(true),
  }),
  z.object({
    kind: z.literal("resolve_finalization"),
    /** True abandons a blocked Workflow handoff and finishes with the normal continuation. */
    skipWorkflowHandoff: z.boolean().default(false),
  }),
  z.object({ kind: z.literal("cancel"), reason: z.string().max(ENSEMBLE_LIMITS.rationale).nullable().default(null) }),
  z.object({ kind: z.literal("dismiss_failure") }),
  z.object({ kind: z.literal("restore_artifact"), artifactId: ensembleId }),
]);
export type EnsembleActionBody = z.infer<typeof EnsembleActionSchema>;

/**
 * The `select_one` decision selection, mirrored here and in the server driver so both boundaries
 * reject the same bodies. Cancelling is a separate authority; a decision that destroys is never
 * accidental.
 */
export const EnsembleSelectOneSelectionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("selected"), artifactId: ensembleId }),
  z.object({ kind: z.literal("no_consensus"), reason: z.string().max(ENSEMBLE_LIMITS.rationale) }),
]);
export type EnsembleSelectOneSelectionBody = z.infer<typeof EnsembleSelectOneSelectionSchema>;

/**
 * The `answer_divergences` selection is NOT mirrored here.
 *
 * `ConsensusAnswersSelectionSchema` (`./ensemble-strategies/consensus.ts`) is the one spelling,
 * imported directly by the divergence decision driver the way the comparative reviewer imports
 * its own result schema. Restating it here would put a second copy on the wire boundary, and
 * re-exporting it would close an import cycle - that module imports `ModelIdSchema` from this
 * one, and a cycle between two files full of module-level zod schemas is an initialization order
 * bug waiting for the first importer that resolves them the other way round.
 */

// ---- Recurring Missions (schedule catalog) ----

/**
 * The mission a due instant files, validated to the SHAPE a `ScheduleTemplate` needs.
 *
 * `title` is required here for the reason it is required nowhere else a task is created: a
 * recurring mission files the same work over and over, and an untitled task takes the
 * model-titling path, spending an LLM call on every single run to derive the same string.
 * `labels` normalizes in the schema, like `TASK_TRIAGE_FIELDS`, so no writer reaches the
 * store with duplicated or unbounded tags.
 */
const ScheduleTemplateSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    intent: z.string().trim().min(1),
    repoRoot: z.string().min(1),
    kind: z
      .enum(TASK_KINDS)
      .refine(taskKindAllowsSchedule, { error: (issue) => taskKindBacklogRefusal(issue.input as TaskKind) })
      .default("ship"),
    /**
     * `null` means INHERIT - the kind's row on Settings -> Models decides, at the moment
     * each run files its task.
     *
     * Nullable rather than defaulted, and for the same reason `DispatchSchema.agent` is:
     * `.default("claude")` here turned "the operator never chose" into an explicit Claude
     * pin before the store could tell the two apart, which made a recurring mission the one
     * creator the kind default could never reach. An operator who DID choose still gets a
     * pin - that is what choosing means - and a stored template that names an agent keeps
     * it untouched, so nothing already scheduled changes behaviour.
     */
    agent: z.enum(AGENT_TYPES).nullable().default(null),
    priority: z.enum(TASK_PRIORITIES).nullable().default(null),
    labels: z.array(z.string()).max(MAX_LABELS).default([]).transform(normalizeLabels),
    model: ModelIdSchema.nullable().default(null),
    effort: EffortLevelSchema.nullable().default(null),
    /**
     * Defaults to NONE, unlike `DispatchSchema` where an omitted `workflowId` means the
     * dispatch default - see `ScheduleTemplate.workflowId` for why a template never
     * inherits. Not checked against the Workflow catalog: one can be archived between two
     * runs of a mission that names it, and refusing the save would block unrelated edits.
     */
    workflowId: z.string().min(1).nullable().default(null),
    /**
     * Optional work stream for future occurrences (`ws_...`), or `null` for Default.
     * Kept optional so older callers and flag-off edits preserve an existing selection.
     */
    workStreamId: z
      .string()
      .regex(WORK_STREAM_ID_PATTERN, "workStreamId must be a valid work stream id (ws_ and 26 Crockford base32 characters)")
      .nullable()
      .optional(),
  })
  // The same split the kind rows keep, because it is the same fact about the two fields: a
  // model id is agent-namespaced, so an inheriting template cannot name one; an effort is
  // one shared vocabulary, so it can, and is checked at launch against the harness the kind
  // actually resolved.
  .refine((t) => t.model === null || t.agent !== null, {
    path: ["model"],
    message: "a template that inherits its agent cannot pin a model",
  })
  .refine((t) => t.effort === null || t.agent === null || supportsEffort(t.agent, t.effort), {
    path: ["effort"],
    message: "reasoning effort is not supported by this harness",
  })
  // A chat mission exists so nothing reviews its runs. The editor stands After work down for
  // it; this keeps a direct API caller from storing one the editor would never offer.
  .refine((t) => taskKindAllowsBacklog(t.kind) || t.workflowId === null, {
    path: ["workflowId"],
    message: CHAT_WORKFLOW_REFUSAL,
  });

/**
 * The one editable definition preview, create, and update all share, so the browser can
 * never preview a value the save route would refuse.
 *
 * Shape only. The cron is checked for exactly five fields HERE - `cron-parser` accepts
 * three through six, so a six-field seconds expression would otherwise parse and schedule
 * a mission every second - but its semantics, the IANA zone, and the minimum interval stay
 * with the Phase 2 service, which owns the recurrence evaluator. `executionMode` and
 * `runnerId` are pinned to their only V1 values rather than dropped: a form that offered
 * `remote-runner` would be offering a promise this build does not keep, and the schema is
 * where that is refused, not the manager.
 */
const ScheduleDefinitionSchema = z.object({
  name: z.string().trim().min(1),
  expression: z
    .string()
    .min(1)
    .refine((expr) => cronFieldCount(expr) === SCHEDULE_CRON_FIELD_COUNT, {
      message: "a cron expression must have exactly five space-separated fields",
    }),
  timezone: z.string().trim().min(1),
  overlapPolicy: z.enum(SCHEDULE_OVERLAP_POLICIES),
  missedPolicy: z.enum(SCHEDULE_MISSED_POLICIES),
  /**
   * Optional with a `manual` default, unlike the two policies above it, and the asymmetry is
   * deliberate rather than an oversight: those two have always been on the wire, and this one
   * arrived later. A caller that predates it - an older dashboard, a script somebody wrote
   * against `/api/schedules` last month - must keep saving the behaviour it was written for,
   * and that behaviour is `manual`. Nothing here infers otherwise from the request's shape.
   */
  completionPolicy: z
    .enum(SCHEDULE_COMPLETION_POLICIES)
    .optional()
    .default("manual"),
  executionMode: z.literal("local-catchup").optional().default("local-catchup"),
  runnerId: z.null().optional().default(null),
  template: ScheduleTemplateSchema,
});
export type ScheduleDefinitionBody = z.infer<typeof ScheduleDefinitionSchema>;

/** Create a schedule. `enabled` defaults to true; save paused sends `enabled: false`. */
export const CreateScheduleSchema = ScheduleDefinitionSchema.extend({
  enabled: z.boolean().optional().default(true),
});
export type CreateScheduleBody = z.infer<typeof CreateScheduleSchema>;

/** Edit a schedule. The same definition, applied as a new immutable revision by the service. */
export const UpdateScheduleSchema = ScheduleDefinitionSchema;
export type UpdateScheduleBody = z.infer<typeof UpdateScheduleSchema>;

/**
 * Preview an unsaved definition, plus the knobs a preview alone needs.
 *
 * It IS the save definition with preview-only fields added, so the same shape validation
 * runs. `count` is bounded to the 10-50 the source plan promised. The standby simulation is
 * both-or-neither and ordered: a lone `sleepStartedAt` describes no window, and a
 * `resumedAt` before it describes one that ran backwards.
 */
export const SchedulePreviewSchema = ScheduleDefinitionSchema.extend({
  count: z.number().int().min(SCHEDULE_PREVIEW_DEFAULT_COUNT).max(SCHEDULE_PREVIEW_MAX_COUNT).optional(),
  after: z.number().int().nonnegative().optional(),
  sleepStartedAt: z.number().int().nonnegative().optional(),
  resumedAt: z.number().int().nonnegative().optional(),
  excludeScheduleId: z.string().min(1).optional(),
})
  .refine((v) => (v.sleepStartedAt === undefined) === (v.resumedAt === undefined), {
    path: ["resumedAt"],
    message: "a standby simulation needs both sleepStartedAt and resumedAt, or neither",
  })
  .refine((v) => v.sleepStartedAt === undefined || v.resumedAt === undefined || v.resumedAt > v.sleepStartedAt, {
    path: ["resumedAt"],
    message: "resumedAt must be after sleepStartedAt",
  });
export type SchedulePreviewBody = z.infer<typeof SchedulePreviewSchema>;

// MCP reuses the wire fields with repository omission and established policy defaults.
// The daemon parses the complete HTTP schemas above, including cross-field refinements,
// after the MCP process has supplied its checkout path.
const McpScheduleFields = {
  template: z.object({
    ...ScheduleTemplateSchema.shape,
    repoRoot: ScheduleTemplateSchema.shape.repoRoot.default(".").describe(
      "Absolute local checkout path. Omit to use the calling session's working directory.",
    ),
  }),
  overlapPolicy: ScheduleDefinitionSchema.shape.overlapPolicy.default("skip-active"),
  missedPolicy: ScheduleDefinitionSchema.shape.missedPolicy.default("coalesce-latest"),
};
const McpScheduleIdField = z.string().trim().min(1).describe("The schedule id list_schedules returns");
/** Pause or resume one live mission. */
export const McpSetScheduleEnabledSchema = z.object({
  scheduleId: McpScheduleIdField,
  enabled: z.boolean().describe("false pauses the mission; true resumes it from now, owing nothing for the pause"),
}).strict();
/** Archive one live mission: its clock stops and its history is kept. */
export const McpArchiveScheduleSchema = z.object({ scheduleId: McpScheduleIdField }).strict();
export const McpCreateScheduleSchema = CreateScheduleSchema.extend(McpScheduleFields);
/** Replace one live mission's definition, as the Missions page's edit does: a new revision. */
export const McpUpdateScheduleSchema = UpdateScheduleSchema.extend({ scheduleId: McpScheduleIdField, ...McpScheduleFields });
export const McpSchedulePreviewSchema = z.object({ ...SchedulePreviewSchema.shape, ...McpScheduleFields });

/** Pause or resume. The service recomputes the cursor from the correct anchor. */
export const SetScheduleEnabledSchema = z.object({ enabled: z.boolean() });
export type SetScheduleEnabledBody = z.infer<typeof SetScheduleEnabledSchema>;

/**
 * Run now and Archive carry no body, but they still go through `parseBody`: a `.strict()`
 * empty object refuses a stray key rather than hand-parsing arbitrary JSON, so a caller
 * that thinks it is passing an argument learns it is not.
 */
export const RunScheduleNowSchema = z.object({}).strict();
export const ArchiveScheduleSchema = z.object({}).strict();
/** Unarchive carries no body either; it always returns the mission paused. */
export const UnarchiveScheduleSchema = z.object({}).strict();
/**
 * Delete is permanent, so the caller must say so: `confirm: true` is required, and a bare
 * POST (or one from a client that thinks it is archiving) is refused before anything is
 * removed.
 */
export const DeleteScheduleSchema = z.object({ confirm: z.literal(true) }).strict();
export type DeleteScheduleBody = z.infer<typeof DeleteScheduleSchema>;

/**
 * The occurrence-history query. `before` is the opaque cursor a prior page returned - a
 * numeric instant - and `limit` is bounded; an unparseable cursor or an out-of-range limit
 * is REFUSED, not clamped, because a history route that silently reinterpreted a bad cursor
 * would page through the wrong window and look like it worked.
 */
export const ScheduleHistoryQuerySchema = z.object({
  before: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().min(1).max(SCHEDULE_HISTORY_MAX_LIMIT).optional(),
});
export type ScheduleHistoryQuery = z.infer<typeof ScheduleHistoryQuerySchema>;

/**
 * The bounded, member-authored content of one submission - and NOTHING that names a subject.
 *
 * There is no ensemble, member, task, session, worktree, artifact or ref id here, by design:
 * attribution is the daemon's job, derived from the authenticated runtime, and a caller-supplied
 * id would be an invitation to submit for a sibling by guessing its name. What a member CAN say
 * is what it did and which checks it actually ran, and both are labelled as CLAIMS downstream -
 * "reported by the member", never "observed by Mission Control".
 */
export const EnsembleSubmissionClaimsSchema = z.object({
  summary: z.string().trim().min(1).max(ENSEMBLE_LIMITS.submissionSummary),
  /** The checks the member says it ran. Claims, not evidence. */
  checks: z
    .array(z.string().trim().min(1).max(ENSEMBLE_LIMITS.submissionCheck))
    .max(ENSEMBLE_LIMITS.submissionChecks)
    .default([]),
  /** Optional free-text test output the member chose to include. */
  testEvidence: z.string().max(ENSEMBLE_LIMITS.submissionTestEvidence).nullable().default(null),
});
export type EnsembleSubmissionClaims = z.infer<typeof EnsembleSubmissionClaimsSchema>;

/**
 * The MCP `submit_ensemble_result` request.
 *
 * Carries the same pane/session/cwd evidence every other MCP tool sends - `findSessionByEnv`
 * turns it into the one live session, and the daemon walks that session to its Task and its
 * active member. The member NEVER names itself: the whole submission tool exists so that a
 * ready-for-comparison signal cannot be forged for a sibling, and the only way to keep that
 * true is to refuse to read an id off the wire.
 */
export const SubmitEnsembleResultSchema = z.object({
  env: EnvSchema,
  sessionId: z.string().nullable().optional().default(null),
  cwd: z.string().nullable().optional().default(null),
  result: EnsembleSubmissionClaimsSchema,
});
export type SubmitEnsembleResultInput = z.infer<typeof SubmitEnsembleResultSchema>;

/**
 * The manual submission fallback body.
 *
 * The member is named in the URL because this is an explicit operator action, not a message
 * from an agent - but the daemon still verifies the member is active and its Task and worktree
 * still match the record before it captures anything, and it labels the result `operator`
 * rather than impersonating a session's provenance. The content it accepts is the same claims
 * shape, so both paths run one capture service.
 */
export const EnsembleMemberSubmitSchema = z.object({
  result: EnsembleSubmissionClaimsSchema,
});
export type EnsembleMemberSubmitBody = z.infer<typeof EnsembleMemberSubmitSchema>;

/**
 * The archive library's list query.
 *
 * Every field is bounded at the schema edge, and an out-of-range `limit` or an unparseable
 * `cursor` is REFUSED rather than clamped, on `ScheduleHistoryQuerySchema`'s rule: a history
 * route that reinterpreted a bad cursor would page through a different window and look like
 * it worked. `producer` is a generated UUID and `status` is a closed vocabulary, so neither
 * can carry a path fragment into a filter. `kind` is the same closed vocabulary the manifest
 * declares, so a filter names a kind this build understands or is refused.
 */
export const ArchiveSearchQuerySchema = z.object({
  session: z.string().min(1).max(256).optional(),
  q: z.string().max(ARCHIVE_SEARCH_LIMITS.queryChars).optional(),
  producer: z.string().refine(isArchiveId, "not a producer id").optional(),
  repo: z.string().max(ARCHIVE_TEXT_LIMITS.label).optional(),
  agent: z.string().max(ARCHIVE_TEXT_LIMITS.label).optional(),
  kind: z.enum(ARCHIVE_KINDS).optional(),
  status: z.enum(ARCHIVE_INDEX_STATUSES).optional(),
  from: z.coerce.number().int().nonnegative().optional(),
  to: z.coerce.number().int().nonnegative().optional(),
  cursor: z.string().refine((value) => decodeArchiveCursor(value) !== null, "not a cursor").optional(),
  limit: z.coerce.number().int().min(1).max(ARCHIVE_SEARCH_LIMITS.maxLimit).optional(),
});
export type ArchiveSearchQueryInput = z.infer<typeof ArchiveSearchQuerySchema>;

/** A local display name for one immutable archive bundle. */
export const RenameArchiveSchema = z.object({
  title: z.string().trim().min(1).max(ARCHIVE_TEXT_LIMITS.title),
});
export type RenameArchiveBody = z.infer<typeof RenameArchiveSchema>;

/**
 * Deleting one archive.
 *
 * The body ECHOES the archive key that is already in the URL, and the daemon refuses a
 * mismatch before it resolves any path. That looks redundant and is not: a list is a live,
 * filtered, reconciled view, so a browser holding a stale page can name a row position whose
 * occupant has changed. Binding the typed key to the route key means a delete can only ever
 * remove the archive the operator was actually looking at.
 */
export const DeleteArchiveSchema = z.object({
  confirmArchiveKey: z.string().min(1).max(128),
});
export type DeleteArchiveBody = z.infer<typeof DeleteArchiveSchema>;

/** Handing one archived artifact to a registered "Open in" target. */
export const OpenArchiveArtifactSchema = z.object({
  target: z.enum(OPEN_TARGET_IDS),
});
export type OpenArchiveArtifactBody = z.infer<typeof OpenArchiveArtifactSchema>;

/**
 * One additional supporting file a scout asks to keep, located by a SERVER-ISSUED slot.
 *
 * The slot is validated as a generated `repo-NN` here rather than merely bounded, which is
 * what stops it from being a path fragment: it becomes a directory component under
 * `artifacts/` in the published bundle, and every other component below it comes from the
 * checkout-relative path after its own containment check.
 */
const ScoutSupportingLocatorSchema = z.object({
  repoSlot: z.string().refine(isArchiveRepoSlot, "not a repository slot issued for this task"),
  path: z.string().trim().min(1).max(SCOUT_SUBMISSION_LIMITS.sourcePathChars),
});

/**
 * The MCP `submit_scout_artifacts` request.
 *
 * The shape is the whole security argument, so read what is ABSENT: no environment, task id,
 * session id, cwd, work episode, producer id, archive id, destination, absolute source, digest,
 * or completion status. A scout says what it wrote and what is worth keeping; the daemon
 * derives which task that was, which episode, which checkouts, and where the bundle goes from
 * the signed checkout credential on the HTTP request. A field in this body could only ever be
 * a field used to archive on somebody else's behalf.
 *
 * `reportPath` is checked against the convention HERE, at the schema edge, so a path that is
 * not `docs/reports/<slug>/report.html` is refused with the required shape before any
 * filesystem work happens. That is a shape check and nothing more: containment, symlinks,
 * regular-file-ness, and ignore rules are the daemon's, against a realpath'd root it chose.
 *
 * The zod in `src/mcp/server.ts` is a hand-written mirror of this. They are duplicated
 * deliberately and change together; `test/mission-mcp.test.ts` catches a rename.
 */
// Patched Zod 4 rejects oversized arrays before parsing their elements (GHSA-mrhx-c7xc-m3w5).
export const SubmitScoutArtifactsSchema = z.object({
  sendToInbox: z.boolean().optional(),
  files: z.array(ScoutSupportingLocatorSchema).min(1).max(SCOUT_SUBMISSION_LIMITS.selectedFiles).optional(),
  title: z.string().trim().min(1).max(SCOUT_SUBMISSION_LIMITS.title).optional(),
  reportPath: z
    .string()
    .trim()
    .min(1)
    .max(SCOUT_SUBMISSION_LIMITS.sourcePathChars)
    .refine((value) => scoutReportSlug(value) !== null, `the report must be at ${SCOUT_REPORT_PATH_SHAPE}`),
  summary: z.string().trim().min(1).max(SCOUT_SUBMISSION_LIMITS.summary),
  tags: z
    .array(z.string().trim().min(1).max(SCOUT_SUBMISSION_LIMITS.tag))
    .max(SCOUT_SUBMISSION_LIMITS.tags)
    .optional()
    .default([]),
  supporting: z
    .array(ScoutSupportingLocatorSchema)
    .max(SCOUT_SUBMISSION_LIMITS.supportingFiles)
    .optional()
    .default([]),
});
export type SubmitScoutArtifactsInput = z.infer<typeof SubmitScoutArtifactsSchema>;

// ---- line comments in the Files workspace ----
//
// Every mutating route below has one of these and goes through `parseBody`. Every string is
// bounded, and the two fields a caller could use to describe an anchor it never took -
// `quoteHash` and `shortId` - are absent on purpose: the daemon computes the hash and mints
// the handle, exactly as `fingerprint()` is computed server-side and never supplied.
//
// One schema here is NOT a mutation: `HtmlBlockAnchorSchema` describes a read that answers
// which source lines a clicked preview block covers. It is a POST because a path is a list,
// and it is bounded and validated exactly like the rest.

/**
 * How deep a reported block path may be, and how wide a step may index.
 *
 * A path is a walk from `<body>` to a block a person clicked, so both bounds are far above
 * any real document and exist only so a malformed message costs one comparison rather than
 * a walk. They are bounds on an untrusted message, not a statement about HTML.
 */
export const HTML_BLOCK_PATH_LIMITS = { depth: 128, index: 65_536 } as const;

/**
 * One step of the structural path the HTML preview bridge reports.
 *
 * `index` is the position among the parent's ELEMENT children, and `tag` is that element's
 * lowercase tag name. The tag is carried so a resolution that has drifted is refused rather
 * than landing on a neighbour - see `resolveHtmlBlockAnchor`.
 */
export const HtmlBlockPathStepSchema = z.object({
  index: z.number().int().min(0).max(HTML_BLOCK_PATH_LIMITS.index),
  tag: z.string().trim().min(1).max(64).regex(/^[a-z0-9:-]+$/),
});
export type HtmlBlockPathStep = z.infer<typeof HtmlBlockPathStepSchema>;
export const HtmlBlockPathSchema = z
  .array(HtmlBlockPathStepSchema)
  .min(1)
  .max(HTML_BLOCK_PATH_LIMITS.depth);

/**
 * Resolving a clicked preview block to a source line range.
 *
 * A READ, and the route that takes it mutates nothing - phase 1 owns every mutation route
 * for file comments. It is a POST only because a path is a list, not a query string.
 */
export const HtmlBlockAnchorSchema = z.object({
  path: z.string().trim().min(1).max(FILE_COMMENT_TEXT_LIMITS.path),
  blockPath: HtmlBlockPathSchema,
  /**
   * The revision the render being clicked was built from, when the caller knows it.
   *
   * The daemon refuses if the file it reads is not that one. A path resolving is not enough
   * on its own: an edit that rewrites a block in place leaves the tree the same shape, so
   * the stale path walks to an element that now holds words the reader never saw.
   *
   * Nullable and optional because a file with no revision yet is a legitimate caller, and
   * because omitting it has to keep meaning "do not check" for anything that has not been
   * taught to send it.
   */
  revision: z.string().max(FILE_COMMENT_TEXT_LIMITS.path).nullable().optional(),
});
export type HtmlBlockAnchorBody = z.infer<typeof HtmlBlockAnchorSchema>;

/** Locate a source-anchored thread in the rendered HTML tree without changing either. */
export const HtmlBlockTargetSchema = z.object({
  path: z.string().trim().min(1).max(FILE_COMMENT_TEXT_LIMITS.path),
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1),
  quote: z.string().min(1).max(FILE_COMMENT_QUOTE_MAX).optional(),
  /** The server-validated browser-tree path captured when this HTML thread was created. */
  blockPath: HtmlBlockPathSchema.optional(),
  /** Exact source bytes for that element, used to validate or recover the structural path. */
  blockQuote: z.string().min(1).max(FILE_COMMENT_QUOTE_MAX).optional(),
  revision: z.string().max(FILE_COMMENT_TEXT_LIMITS.path).nullable().optional(),
}).refine((value) => value.endLine >= value.startLine, {
  message: "endLine must not precede startLine",
  path: ["endLine"],
});
export type HtmlBlockTargetBody = z.infer<typeof HtmlBlockTargetSchema>;

/** A new line-anchored comment thread, with its opening comment. */
export const CreateFileCommentSchema = z.object({
  path: z.string().trim().min(1).max(FILE_COMMENT_TEXT_LIMITS.path),
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1),
  /**
   * The anchored SOURCE text. Bounded here and clamped again on the way in, because this is
   * both a snapshot cost and a prompt cost - it is pasted verbatim into what the agent reads.
   *
   * Checked against `normalizeQuote`, not against `.trim()`, because normalization is what
   * `reanchor()` actually searches with: it folds CRLF, strips trailing whitespace per line,
   * and drops blank edges. A quote of only whitespace or blank lines passes a length check and
   * normalizes to empty, and `reanchor()` reports empty as `outdated` before it searches -
   * so the thread would be born unanchorable, marked stale the first time phase 3 looked at
   * it, with no edit that could ever repair it.
   *
   * Refused at the door rather than repaired, because there is nothing to repair to: an empty
   * quote names no text in the file.
   */
  quote: z
    .string()
    .min(1)
    .max(FILE_COMMENT_QUOTE_MAX)
    .refine((quote) => normalizeQuote(quote).length > 0, {
      message: "quote must contain text once normalized",
    }),
  /** The document revision the anchor was taken against; null when it was unknown. */
  revision: z.string().max(256).nullable().optional().default(null),
  surface: z.enum(FILE_COMMENT_SURFACES),
  /** Durable HTML-only identity returned by the server after resolving a preview click. */
  htmlBlockPath: HtmlBlockPathSchema.nullable().optional().default(null),
  /** Exact source bytes for the selected HTML element, separate from the line-wide quote. */
  htmlBlockQuote: z.string().min(1).max(FILE_COMMENT_QUOTE_MAX).nullable().optional().default(null),
  body: z.string().trim().min(1).max(FILE_COMMENT_TEXT_LIMITS.body),
}).superRefine((value, ctx) => {
  const hasHtmlPath = value.htmlBlockPath !== null;
  const hasHtmlQuote = value.htmlBlockQuote !== null;
  if (value.surface === "html" && hasHtmlPath !== hasHtmlQuote) {
    ctx.addIssue({
      code: "custom",
      path: hasHtmlPath ? ["htmlBlockQuote"] : ["htmlBlockPath"],
      message: "an HTML block anchor requires both its path and exact source quote",
    });
  } else if (value.surface !== "html" && (hasHtmlPath || hasHtmlQuote)) {
    ctx.addIssue({
      code: "custom",
      path: ["htmlBlockPath"],
      message: "only HTML comments carry a block anchor",
    });
  }
});
export type CreateFileCommentBody = z.infer<typeof CreateFileCommentSchema>;

/**
 * A reply a PERSON writes in a thread. Human-authored, and only ever human-authored.
 *
 * `author` is a literal rather than the `FILE_COMMENT_AUTHORS` enum, and that is the whole
 * point of the field existing at all: an agent reply is phase 4's, delivered through the
 * `respond_to_file_comments` MCP tool and its token-guarded `/mcp/*` route, where the session
 * is established by `findSessionByEnv` before anything is written. This route is reached by
 * any ordinary dashboard caller over loopback, so accepting `agent` here would let one forge
 * a reply the UI renders as the agent's answer - and, once phase 3 lands, hand the
 * walkthrough a false advance signal.
 *
 * Refused rather than silently rewritten to `human`: a caller that asked for `agent` is
 * asking for something this route does not do, and reattributing it would file a message
 * under an author nobody chose.
 *
 * The store's `appendFileCommentMessage` keeps its `author` parameter - that is the declared
 * cross-phase write seam, and phase 4 calls it with `agent` from its own trusted route. What
 * is closed here is the HTTP door, not the seam.
 */
export const AppendFileCommentMessageSchema = z.object({
  author: z.literal("human").optional().default("human"),
  body: z.string().trim().min(1).max(FILE_COMMENT_TEXT_LIMITS.body),
});
export type AppendFileCommentMessageBody = z.infer<typeof AppendFileCommentMessageSchema>;

/** Editing an undelivered comment. The store decides whether it still may be. */
export const EditFileCommentMessageSchema = z.object({
  body: z.string().trim().min(1).max(FILE_COMMENT_TEXT_LIMITS.body),
});
export type EditFileCommentMessageBody = z.infer<typeof EditFileCommentMessageSchema>;

/**
 * A new queue order for one session's review.
 *
 * Bounded at 500 threads: the collection is bounded by live sessions and a review is
 * normally tens of comments, so a longer list is not a review anybody is reordering by
 * hand. Ids the session does not own are ignored by the store rather than refused - a
 * reorder is a drag in a list that may have moved under the operator.
 */
export const ReorderFileCommentsSchema = z.object({
  order: z.array(z.string().trim().min(1).max(128)).max(500),
});
export type ReorderFileCommentsBody = z.infer<typeof ReorderFileCommentsSchema>;

/**
 * Set a thread's status. Phase 2's resolve control is what posts to this.
 *
 * `addressed` is deliberately not reachable from here and is not a status: only a person
 * closes a thread, and routing an agent's "I handled this" through a status transition is
 * exactly how a suggestion becomes a closure.
 *
 * `orphaned` is not reachable from here either, and for a different reason: it is not a
 * status anyone DECIDES. It is what a thread becomes when the session that owns it goes
 * away, written by session cleanup alone. See `HUMAN_SETTABLE_THREAD_STATUSES`, which is
 * the enum below and exists precisely so this route cannot reuse the persisted tuple.
 */
export const SetFileCommentStatusSchema = z.object({
  status: z.enum(HUMAN_SETTABLE_THREAD_STATUSES),
});
export type SetFileCommentStatusBody = z.infer<typeof SetFileCommentStatusSchema>;

/**
 * Start, pause, resume, or dismiss a session walkthrough warning.
 *
 * ONE route with an action rather than three, because "resume" and "start" differ in nothing
 * the machine can see - `started_at` is kept by the store on a resume rather than rewritten -
 * and splitting them into two doors would invite a caller to pick the wrong one and restart a
 * review's numbering halfway through it. Dismiss is distinct: it clears a visible pause reason
 * without resuming the review or changing the queued comment it describes.
 *
 * `reason` is the operator's own note on a pause, and is refused on the other actions: a reason
 * attached to "running" would be a pause reason on a review that is not paused, which is the
 * one state `pause_reason` must never hold.
 */
export const FileCommentReviewControlSchema = z
  .object({
    action: z.enum(["start", "pause", "dismiss"]),
    reason: z.string().trim().max(FILE_COMMENT_TEXT_LIMITS.pauseReason).optional(),
  })
  .refine((body) => body.action === "pause" || body.reason === undefined, {
    message: "only a pause carries a reason",
    path: ["reason"],
  });
export type FileCommentReviewControlBody = z.infer<typeof FileCommentReviewControlSchema>;

/**
 * The agent answering one delivered line comment, through `respond_to_file_comments`.
 *
 * The MCP door, not the dashboard's: `AppendFileCommentMessageSchema` above deliberately
 * refuses `agent`, because that route is reachable by any loopback caller and a forged reply
 * would render as the agent's answer. This one is token-guarded and resolves its session
 * through `findSessionByEnv` before anything is written, which is what makes `agent` an
 * attribution rather than a claim.
 *
 * `commentId` is the HANDLE the payload printed - `MC-a41f.2` - and never the row's uuid.
 * That is the only comment identifier an agent is ever shown. It is bounded but not shaped
 * here: `parseDeliveryHandle` owns the spelling, beside the function that mints it, so the
 * two cannot drift into a handle the payload prints and the schema refuses.
 *
 * `addressed` is a suggestion the agent acted on it, never a closure - only a person resolves
 * a thread - so it writes a timestamp and moves no status.
 */
export const RespondToFileCommentsSchema = z.object({
  env: EnvSchema,
  sessionId: z.string().nullable().optional().default(null),
  cwd: z.string().nullable().optional().default(null),
  commentId: z.string().trim().min(1).max(64),
  body: z.string().trim().min(1).max(FILE_COMMENT_TEXT_LIMITS.body),
  addressed: z.boolean().optional().default(false),
});
export type RespondToFileCommentsBody = z.infer<typeof RespondToFileCommentsSchema>;

/** Acknowledge the required setup rows shown by the browser's latest uncached read. */
export const SetupBannerDismissRequestSchema = z.object({
  snapshotToken: z.string().guid(),
  // One per required setup row the banner showed; the catalog is a few dozen rows.
  acknowledged: z.array(SetupRowIdSchema).max(500),
});
export type SetupBannerDismissRequest = z.infer<typeof SetupBannerDismissRequestSchema>;

/** A transfer recheck observes one attempt and never launches. */
export const RecheckSessionTransferSchema = z.object({}).strict();
export const ResolveSessionTransferSchema = z.object({
  revision: z.number().int().positive(),
  action: z.literal("end"),
  confirmUncertain: z.boolean().optional(),
}).strict();
export const SessionTransferQuerySchema = z.object({
  sourceSessionId: z.string().min(1).max(256).optional(),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(100),
});


// ---- Pausing sessions (`@shared/pause.ts`) ----

/** Pause one session: now, or once its current turn ends. */
export const PauseSessionRequestSchema = z.object({
  mode: z.enum(SESSION_PAUSE_MODES).default("now"),
}).strict();

/**
 * Pause all. `resumeAt` is an epoch ms the daemon resumes at, or null to wait for a person; it
 * must lie in the future and within a week, so a mistyped date cannot pause a fleet for a year.
 */
export const FleetPauseRequestSchema = z.object({
  holdDispatch: z.boolean().default(true),
  resumeAt: z.number().int().positive().nullable().default(null),
}).strict();

/** The longest automatic resume a Pause all may schedule, in ms. */
export const FLEET_PAUSE_MAX_MS = 7 * 24 * 60 * 60 * 1000;

/** How many paused-session records the stored pause state may hold. */
export const PAUSE_RECORDS_MAX = 1000;

/**
 * One paused session as the daemon persists it. `pids` is what was stopped, kept so a restart
 * can thaw a tree whose session it never sees again; `runtime` decides whether the tree
 * survives a daemon stop (a pane does, our SDK children do not).
 */
export const StoredSessionPauseSchema = z.object({
  reason: z.enum(SESSION_PAUSE_REASONS),
  phase: z.enum(["pending", "frozen"]),
  since: z.number(),
  interrupted: z.string().max(500).nullable().default(null),
  runtime: z.enum(SESSION_RUNTIMES),
  /**
   * Each stopped process with the digest of its start-and-command identity. A pid alone is not
   * enough: one can be reused by an unrelated process - across a restart above all - and a
   * resume must never SIGCONT that process. The identity is checked before every SIGCONT.
   */
  procs: z.array(z.object({
    pid: z.number().int().positive(),
    identity: z.string().regex(/^[0-9a-f]{64}$/),
  })).max(4096).default([]),
  /**
   * A resume was asked for and saved, and its SIGCONT may not have been sent or may not have
   * been saved as done. The record stays until both are true, so a restart that finds it
   * finishes the resume - it never freezes it again, and a pid that refused stays recorded.
   */
  resuming: z.boolean().default(false),
  /**
   * How the freeze was asked for. A `now` pause whose freeze failed is retried on its timer even
   * mid-turn; an `after-turn` one waits for the turn to end. Absent on a record written before
   * this was saved, which reads as `after-turn`, the behaviour it was written under.
   */
  mode: z.enum(SESSION_PAUSE_MODES).optional(),
  /**
   * When the pause first settled frozen - not when it was asked for (`since`). An after-turn
   * pause asked for early freezes when its turn ends, and the paused row stops its clock there.
   * Absent on records written before it was saved.
   */
  frozenAt: z.number().nullable().optional(),
});
export type StoredSessionPause = z.output<typeof StoredSessionPauseSchema>;

/** The `pause.state` app_config row: the fleet-wide half plus every paused session. */
export const StoredPauseStateSchema = z.object({
  fleet: z.object({
    since: z.number(),
    resumeAt: z.number().nullable(),
    holdDispatch: z.boolean(),
  }).nullable().default(null),
  priority: z.object({ sessionId: z.string().min(1).max(512), since: z.number() }).nullable().default(null),
  sessions: boundedRecord(z.string().min(1).max(512), StoredSessionPauseSchema, PAUSE_RECORDS_MAX).default({}),
  /**
   * When each recently resumed session resumed, epoch ms: the outbox counts a held message's
   * escalation from it. Kept only while it can still move a deadline, so it stays small.
   */
  resumed: boundedRecord(z.string().min(1).max(512), z.number(), PAUSE_RECORDS_MAX).default({}),
});
export type StoredPauseState = z.output<typeof StoredPauseStateSchema>;

/** A dashboard-only grant. No dispatch, task, schedule or global default accepts it. */
export const SessionControlGrantSchema = z.object({
  enabled: z.boolean(),
  requestId: z.string().guid().optional(),
  /**
   * The session's own pending ask this click accepts, when the click came from its card. Bound
   * only to which request is still on screen: the grant still needs the private click above,
   * and a request the session no longer holds refuses the grant rather than applying it to a
   * conversation that never asked.
   */
  controlRequestId: z.string().guid().optional(),
}).strict();
/** Longest reason a session may give for wanting Control other sessions. */
export const SESSION_CONTROL_REQUEST_REASON_MAX = 2_000;
/** `request_session_control`: the caller is the signed session credential, never a body id. */
export const RequestSessionControlSchema = z.object({
  reason: z.string().trim().min(1).max(SESSION_CONTROL_REQUEST_REASON_MAX),
}).strict();
/** Where one ask stands. Only `granted` means the session holds the grant. */
export const SESSION_CONTROL_REQUEST_STATUSES = ["pending", "granted", "declined", "expired"] as const;
export type SessionControlRequestStatus = (typeof SESSION_CONTROL_REQUEST_STATUSES)[number];
export interface SessionControlRequestResult {
  id: string;
  status: SessionControlRequestStatus;
  /** Why an ask ended without a decision; set only on `expired`. */
  detail?: string;
}
const ControlIdSchema = z.string().min(1).max(256);
/** A history cursor comes from the previous page of this live conversation. */
const SessionHistoryPageSchema = z.union([z.literal("latest"), z.object({
  before: z.number().int().safe().nonnegative(),
  remaining: z.number().int().safe().positive().optional(),
  conversationId: ControlIdSchema,
  fileId: z.string().min(1).max(256),
}).strict()]);
export type SessionHistoryPageRequest = z.infer<typeof SessionHistoryPageSchema>;
export const SessionControlReadSchema = z.object({
  sessionId: ControlIdSchema.optional(),
  transcript: z.boolean().optional().default(false),
  history: SessionHistoryPageSchema.optional(),
  /** List form only: true lists only sessions that stand on a blocker. */
  blocked: z.boolean().optional(),
  /** List form only: true lists only sessions that declared a wait on a background process. */
  awaiting: z.boolean().optional(),
}).strict();

/** Fixed operations, never arbitrary URLs or caller-supplied actor attribution. */
export const SessionControlActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("propose_goal_amendment"), edit: GoalAmendmentEditSchema, text: z.string().trim().min(1).max(4000) }).strict(),
  z.object({ action: z.literal("message"), text: z.string().min(1).max(CONVERSATION_TEXT_MAX_LENGTH) }).strict(),
  z.object({ action: z.literal("interrupt") }).strict(),
  z.object({ action: z.literal("select_option"), requestId: z.string().min(1), number: z.number().int().min(1).max(99), label: z.string().min(1) }).strict(),
  z.object({ action: z.literal("submit_options"), form: SubmitOptionsSchema.refine(
    (form) => !form.answers || Boolean(form.requestId),
    { message: "delegated SDK form answers require the current requestId", path: ["requestId"] },
  ) }).strict(),
  z.object({ action: z.literal("resolve_review"), reviewId: ControlIdSchema, resolution: ResolveReviewSchema }).strict(),
  z.object({ action: z.literal("pending_deliver"), turnId: ControlIdSchema, revision: z.number().int().min(0), delivery: z.enum(["steer", "interrupt"]) }).strict(),
  z.object({ action: z.literal("pending_recall"), turnId: ControlIdSchema, revision: z.number().int().min(0) }).strict(),
  z.object({ action: z.literal("pending_retry"), turnId: ControlIdSchema, revision: z.number().int().min(0) }).strict(),
  z.object({ action: z.literal("pending_resolve"), turnId: ControlIdSchema, revision: z.number().int().min(0) }).strict(),
  z.object({ action: z.literal("queue_add"), intent: AddWorkItemSchema.shape.intent }).strict(),
  z.object({ action: z.literal("queue_edit"), itemId: ControlIdSchema, intent: EditWorkItemSchema.shape.intent, revision: EditWorkItemSchema.shape.revision }).strict(),
  z.object({ action: z.literal("queue_remove"), itemId: ControlIdSchema }).strict(),
  z.object({ action: z.literal("queue_approve"), itemId: ControlIdSchema, revision: ApproveWorkItemSchema.shape.revision }).strict(),
  z.object({ action: z.literal("queue_reorder"), ids: ReorderQueueSchema.shape.ids }).strict(),
  z.object({ action: z.literal("rename"), name: RenameSchema.shape.name }).strict(),
  z.object({ action: z.literal("set_model"), model: SetSessionModelSchema.shape.model }).strict(),
  z.object({ action: z.literal("set_effort"), effort: SetSessionEffortSchema.shape.effort }).strict(),
  z.object({ action: z.literal("set_permission_mode"), mode: SetPermissionModeSchema.shape.mode }).strict(),
  z.object({ action: z.literal("flag_blocker_reply"), ...FlagBlockerReplySchema.shape }).strict(),
  z.object({ action: z.literal("clear_blocker"), ...ClearBlockerSchema.shape }).strict(),
  z.object({ action: z.literal("clear_awaiting"), ...ClearAwaitingSchema.shape }).strict(),
  /**
   * The dashboard's Complete dialog, delegated: record the target's task as done with the
   * outcome the controller supplies, then close the session when completion did not already
   * request it. The two confirmations mean exactly what the dialog's do (see
   * `CompleteTaskSchema`): neither is ever implied, and an incomplete scout is refused first.
   */
  z.object({
    action: z.literal("complete"),
    outcome: z.string().trim().max(CONVERSATION_TEXT_MAX_LENGTH).optional(),
    satisfyDependents: z.boolean().optional(),
    confirmIncompleteScout: z.boolean().optional(),
  }).strict(),
]);
export const SessionControlRequestSchema = z.object({
  sessionId: ControlIdSchema,
  command: SessionControlActionSchema,
}).strict();
export type SessionControlAction = z.infer<typeof SessionControlActionSchema>;

// ---- resident profiles ----

/** `POST /api/residents/profiles`: revision 1 of a new profile. */
export const CreateResidentProfileSchema = z
  .object({ settings: NewResidentProfileSettingsSchema })
  .strict();
export type CreateResidentProfile = z.infer<typeof CreateResidentProfileSchema>;

/** `PATCH /api/residents/profiles/:id`: a new revision, refused unless it follows `expectedRevision`. */
export const UpdateResidentProfileSchema = z
  .object({
    expectedRevision: z.number().int().positive(),
    settings: ResidentProfileRevisionRequestSchema,
  })
  .strict();
export type UpdateResidentProfile = z.infer<typeof UpdateResidentProfileSchema>;

/**
 * `PUT /api/residents/profiles/:id/overrides`: replace a system resident's overrides on its
 * shipped defaults (C5), compare-and-set on the profile revision the editor read.
 */
export const PutResidentProfileOverridesSchema = z
  .object({
    expectedRevision: z.number().int().positive(),
    /** The overrides revision the editor read; omitted, only the profile revision is compared. */
    expectedOverridesRevision: z.number().int().nonnegative().optional(),
    overrides: ResidentProfileOverridesSchema,
  })
  .strict();
export type PutResidentProfileOverrides = z.infer<typeof PutResidentProfileOverridesSchema>;

/** `DELETE /api/residents/profiles/:id/overrides`: Reset to defaults. */
export const ResetResidentProfileOverridesSchema = z
  .object({ expectedRevision: z.number().int().positive(), expectedOverridesRevision: z.number().int().nonnegative().optional() })
  .strict();
export type ResetResidentProfileOverrides = z.infer<typeof ResetResidentProfileOverridesSchema>;

/** `DELETE /api/residents/profiles/:id`: archive, compare-and-set on the revision the editor read. */
export const ResetResidentStateSchema = z.object({ confirm: z.literal(true) }).strict();

export const ArchiveResidentProfileSchema = z
  .object({ expectedRevision: z.number().int().positive() })
  .strict();
export type ArchiveResidentProfile = z.infer<typeof ArchiveResidentProfileSchema>;

/** `POST /api/residents/profiles/:id/launch`. Restart IDs belong only to the restart route. */
export const LaunchResidentRequestSchema = LaunchResidentSchema.refine(
  (input) => !isResidentRestartRequestId(input.requestId),
  { message: RESIDENT_RESTART_REQUEST_ID_REFUSAL, path: ["requestId"] },
).refine(
  (input) => !input.requestId.startsWith("copilot:"),
  { message: "This request ID is reserved for Mission Control's own Copilot launches.", path: ["requestId"] },
);

export { ScheduleNextIterationSchema as ScheduleNextIterationRequestSchema } from "./residents.ts";
/** Skill-source mutations share one validated config contract. */
export { UpdateResidentSkillSourcesSchema } from "./resident-skills.ts";
export const RescanResidentSkillsSchema = z.object({}).strict();

/**
 * Complete a session's task and close the session: the one operation behind the Complete dialog's
 * confirm button and `mctl complete`. The daemon owns the sequence (record the task, then stop the
 * session unless completion already requested the stop) and the outcome default (`completed`), so
 * neither surface keeps a copy. The choices are the dialog's: an optional note, whether to unblock
 * the tasks waiting on this one, and the second confirmation for a scout with no verifiable report.
 */
export const CompleteAndCloseSchema = z.object({
  outcome: z.string().optional(),
  satisfyDependents: z.boolean().optional(),
  confirmIncompleteScout: z.boolean().optional(),
});
export type CompleteAndClose = z.infer<typeof CompleteAndCloseSchema>;
