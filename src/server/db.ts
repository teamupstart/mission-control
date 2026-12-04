import { repositoryProbeEvidence } from "./workflows/repository-probe-evidence.ts";
import { isWorkDependency, type WorkDependency } from "@shared/task-dependency.ts";
import { workflowGraphFingerprint } from "./workflows/graph-fingerprint.ts";
import { RETENTION_OBSERVE_INTERVAL_MS, worktreeRetentionCutoff } from "@shared/worktree-retention.ts";
import type { SdkUsage, TranscriptBoundary, TranscriptSession } from "./harness/types.ts";
import { cumulativeUsageBaseline, cumulativeUsageDelta, cumulativeUsageReset, cumulativeModelUsageReset } from "./sdk/cumulative-usage.ts";
import { randomUUID } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { CodeRabbitRecordSchema, type CodeRabbitRecord } from "./inspector/code-rabbit-state.ts";
import type { CodeRabbitFinding, CodeRabbitSummary } from "@shared/code-rabbit.ts";
import { TaskPlanInputsSchema, ManagedPlanPolicySchema, PlanIdentitySchema } from "@shared/managed-plans.ts";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { ACTIVE_TASK_STATUSES } from "@shared/task-status.ts";
import { bindTaskLeaseDispatch } from "./worktrees/owners.ts";
import { taskHasWorktrees, taskRepoRefs } from "@shared/task-repos.ts";
import { z } from "zod";
import { TaskShapingSchema, TaskSkillPromptSchema, type TaskShaping, type TaskSkillPrompt } from "@shared/shaping.ts";
import type { PlanPublicationContext } from "@shared/plan-publication.ts";
import type { TaskSourceRef } from "@shared/task-source.ts";
import { createHash } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { WORKFLOW_STEERING_LIMITS, type WorkflowSteeringNote } from "@shared/workflow.ts";
import {
  APP_CONFIG_ENTRIES,
  type AppConfigEntry,
  type AppConfigInput,
  type AppConfigValue,
} from "@shared/app-config-entries.ts";
import { DB_PATH, envVar } from "./config.ts";
import { adoptedPrCount, automationRoles, automationWindow, installFleetUsageTotals, installPrAdoptionTotals, sessionWindow } from "./fleet-usage-totals.ts";
import { restoreMismatchedSessionSpend, sessionHasNoAutomationTwin } from "./fleet-session-attribution.ts";
import { installSessionUsageTotals } from "./session-usage-totals.ts";
import { RESUMPTION_INDEX } from "./workflows/resumption-query.ts";
import { createTelemetryTables, migrateTelemetry } from "./telemetry/schema.ts";
import { assertTestStateIsolation } from "./state/isolation.ts";
import { DatabaseBackupService, type DatabaseBackupRecord } from "./database-backups/service.ts";
import { RANK_STEP, repairBacklogRanks } from "./backlog-rank.ts";
import { supportsAdvisor, supportsEffort } from "@shared/harness-capabilities.ts";
import type { LaunchTurnMarker } from "./launch-presentation.ts";
import {
  STANDING_INSTRUCTIONS_MECHANISMS,
  type RepoTaskSkillRecord,
  type StandingInstructionsMechanism,
  type StandingInstructionsSource,
} from "@shared/standing-instructions.ts";
import {
  isPipelineProviderId,
  isPipelineStepState,
  MAX_PIPELINE_COMMISSION_ATTEMPTS,
  PIPELINE_ATTEMPT_ORIGINS,
  PIPELINE_COMMISSION_ATTEMPT_STATES,
  PIPELINE_COMMISSION_LIFECYCLES,
  PIPELINE_EVIDENCE_COMMIT_PROVENANCES,
  PIPELINE_RECOVERY_STATES,
  pipelineRecoveryIsActive,
  type PipelineCommission,
  type PipelineCommissionAttempt,
  type PipelineCommissionAttemptState,
  type PipelineRecoveryGuard,
  type PipelineRecoveryResultCode,
  type PipelineProviderId,
  type PipelineRun,
} from "@shared/pipeline.ts";
import { AFTER_WORK_SKILLS_TURN_PREFIX, MESSAGE_DELIVERY_MODES, type MessageDeliveryMode } from "@shared/message-delivery.ts";
import type {
  EpisodeAuthor,
  ForemanEpisode,
  ForemanEpisodeSummary,
  InspectorComment,
  FileCommentMessage,
  FileCommentReview,
  FileCommentThread,
  InspectorCommentStatus,
  InspectorFailKind,
  InspectorInspection,
  InspectorPr,
  InspectorPrState,
  InspectorSeverity,
  NoteDisposition,
  PaneDialogSummary,
  PendingTurn,
  PendingTurnState,
  PlanDecision,
  PlanDecisionAnswer,
  ReviewActor,
  ReviewItem,
  ReviewKind,
  ReviewSnooze,
  ReviewClosedReason,
  ReviewStatus,
  PrState,
  SessionCost,
  CostBasis,
  SessionGoal,
  SessionNote,
  PromptedCompletionDecision,
  PromptedCompletionOutcome,
  PromptedDirectHandoff,
  PromptedDirectHandoffKind,
  PromptedRecoveryState,
  SessionQueue,
  Task,
  TaskAutomaticCleanup,
  TaskPriority,
  TaskResidentRestart,
  TaskRepoEntry,
  StackEdgeFields,
  StackLineage,
  TaskStatus,
  TrackedGap,
  WorkItem,
  WorkItemState,
  WorkCycleSummary,
  WorktreeProvider,
  SessionAwaiting,
  SessionAwaitingWakeSource,
  SessionBlocker,
  SessionBlockerKind,
  SessionBlockerReply,
} from "@shared/types.ts";
import {
  DEFAULT_TASK_KIND,
  PROMPTED_COMPLETION_OUTCOMES,
  REVIEW_CLOSED_REASONS,
  REVIEW_SNOOZE_MODES,
  SESSION_AWAITING_WAKE_SOURCES,
  SESSION_BLOCKER_KINDS,
  TASK_KINDS,
} from "@shared/types.ts";
import { RESIDENT_RESTART_PAUSE_REASON, residentRestartRequestId } from "@shared/residents.ts";
import { SpokenNameSchema } from "@shared/voice-names.ts";
import {
  PROMPTED_DECISION_GAPS_MAX,
  PROMPTED_DECISION_GAP_DETAIL_MAX,
  PROMPTED_DECISION_GAP_ID_MAX,
  PROMPTED_DECISION_GAP_PATH_MAX,
  PROMPTED_DECISION_SUMMARY_MAX,
  HtmlBlockPathSchema,
  WorkflowSteeringNoteSchema,
  PromptedRecoveryStateSchema,
  PromptedCompletionDispositionSchema,
  type HtmlBlockPathStep,
  type InspectorReviewGrant,
  type PromptedCompletionDisposition,
  type PromptedRecoveryClaim,
  type PromptedRecoveryDelivery,
} from "@shared/protocol.ts";
import { shipRecoveryMarker } from "@shared/ship-recovery.ts";
import { isInspectorLegacyPosted } from "@shared/inspector-findings.ts";
import { INSPECTOR_MAX_EXTRA_REVIEWS } from "@shared/inspector.ts";
import { nextShipRecoveryAt } from "./foreman/ship-shepherd.ts";
import { readPersistedEnum } from "@shared/schedules.ts";
import {
  WRITEBACK_ACTIONS,
  WRITEBACK_SIGNALS,
  type TaskSourceWritebackStatus,
  type WritebackAction,
  type WritebackNotice,
  type WritebackSignal,
} from "@shared/task-source.ts";
import {
  CONTINUATION_ACTOR_POLICY,
  HOME_DISPATCH_ACTOR_NAMES,
  HOME_DISPATCH_ACTOR_PREFIXES,
  HUMAN_REVIEW_STATUSES,
  CONVERSATION_QUESTION_RECORDS,
  isConversationQuestionRecord,
  isConversationResolvedReview,
  isHomeDispatchResolvedReview,
} from "@shared/review-item.ts";
import { restoreRequestInputText } from "@shared/request-input.ts";
import { IN_FLIGHT_ITEM_STATES, TERMINAL_ITEM_STATES } from "@shared/queue.ts";
import {
  FILE_COMMENT_MESSAGES_PER_THREAD_MAX,
  FILE_COMMENT_THREAD_MESSAGE_CAP,
  FILE_COMMENT_THREADS_PER_SESSION_MAX,
  OUTSTANDING_THREAD_STATUSES,
  REQUEUEABLE_THREAD_STATUSES,
  holdsQueuePosition,
  isFileCommentThreadStatus,
  isOutstandingThreadStatus,
  type FileCommentAuthor,
  type FileCommentReviewState,
  type FileCommentThreadStatus,
} from "@shared/file-comments.ts";
import { isFileCommentSurface, type FileCommentSurface } from "@shared/file-comment-anchor.ts";
import { readCheapAction, readDivergence, readSkipReason } from "@shared/foreman.ts";
import { askPreviewForWire } from "@shared/foreman-ask.ts";
import type { CheapAction, Divergence, SkipReason } from "@shared/foreman.ts";
import { normalizeLabels } from "@shared/task.ts";
import { isWorkUnitId } from "@shared/work-unit.ts";
import { parseLaunchFailure, PendingTerminalLaunchSchema, type PendingTerminalLaunch } from "@shared/launch-failure.ts";
import { parseTaskHibernation } from "@shared/hibernation.ts";
import { TASK_AUTOMATIC_CLEANUP_DETAIL_LIMIT } from "@shared/types.ts";
import type { GoalRecentPrompt } from "@shared/types.ts";
import { parseStackObservation, type StackObservation } from "@shared/stacking.ts";
import {
  parseReviewEnvelope,
  REVIEW_MESSAGE_TURN_PREFIX,
  wrapReviewEnvelope,
  type ReviewEnvelopeKind,
} from "@shared/review-message-envelope.ts";
import {
  isRetentionCandidate,
  isRetentionRetryable,
  taskHoldsCleanupResources,
  taskResourceGeneration,
} from "./task-resource-generation.ts";

/**
 * Durable state. Live sessions are intentionally NOT persisted - they're rebuilt
 * from the OS on every poll. What survives a restart is state the OS can't rebuild:
 * pending review items (a human decision may be waiting), dispatched tasks (their
 * backlog, running intent, and recent outcomes), current work-cycle projections, and the
 * session event log.
 */
let db: DatabaseSync | undefined;

/**
 * The durable marker for the forward migration contract below.
 *
 * Increment this whenever `upgradeDatabaseToCurrentSchema` gains a schema or data migration.
 * The old value is what makes `openDb` capture one verified recovery point before that upgrade.
 * The new value is written only after the entire upgrade succeeds, so an interrupted migration
 * remains pending on the next start. A database from a newer build is never stamped backwards.
 *
 * 2: the general telemetry facility's tables (`src/server/telemetry/schema.ts`). Additive and
 *    default-off: an upgraded database gains empty tables and captures nothing until an
 *    operator enables collection.
 */
// 3: bounded telemetry source checkpoints for immutable workflow context and timing.
// 4: explicit final-completion worktree-return obligations, with no historical backfill.
// 5: immutable managed plan bundles and recoverable checkout publication.
// 6: pinned task plan inputs, local policy, final approval and artifact receipts.
// 7: claim-version retirement identities and immutable retirement sequence boundaries.
// 8: repository-specific retirement of shared coverage claim versions.
// 9: retain staged claim versions still applicable to sibling repositories.
// 10: repository-free resident task markers and durable workspace cleanup obligations.
// 11: resident loop state, generation delivery claims and durable pacing receipts.
// 12: bind resident wake attribution to its recorded conversation and native turn.
// 13: retain a resident SDK session's measured native compaction limit across resumes.
// 14: resident MCP secrets, per-run MCP snapshots and the run's snapshot marker.
// 15: a task's launch-failure record (`tasks.launch_failure`) and a Report bug session's
//     marker (`tasks.launch_report_for`), with no historical backfill.
// 16: task work-episode ownership end times and retained branch commits.
// 17: retain per-repository episode change evidence across checkout teardown.
// 18: a task's advisor pin (`tasks.advisor_model`) and the SDK driver row's copy of it
//     (`sdk_sessions.advisor_model`), nullable with no backfill: NULL inherits.
// 19: durable driver usage checkpoints, result receipts, and legacy replay flags.
// 20: Stacked pull requests: a task's stack pin (`tasks.stack_parent_task_id`,
//     `stack_base_branch`, `stack_base_sha`, `stack_pr_url`) and a pull request's base,
//     review base and stack lineage on `inspector_prs`. All nullable with no backfill: NULL is
//     unstacked, and a row with no recorded base counts only on the default branch.
// 21: Stacked pull requests lifecycle: a child's last stack observation
//     (`inspector_prs.stack_state`), the operator's *Wait for a replacement* choice
//     (`stack_await_replacement_at`), and the catch-up / restack prompt claims
//     (`stack_prompt_claims`). Nullable, no backfill: a Phase 1 row reads as unobserved.
// 22: a task's dispatch Persona (`tasks.persona_id`), nullable with no backfill: NULL is a
//     task that launches with no Persona, which is what every older task did.
// 23: enable the Mockups skill once, preserving the master switch and later opt-outs.
// 24: attention-inbox dismissals (`attention_dismissals`), a new empty table: nothing was
//     dismissed before the inbox could dismiss.
// 25: durable session blockers (`session_blockers`), keyed by note key. Additive: an
//     upgraded database gains an empty table and no session reads as blocked.
// 26: a swept item's parent (`tasks.source_parent`), nullable with no backfill: NULL is an item
//     with no recorded parent, which is what every older task has.
// 27: whether each GitHub Inspector finding was posted (`inspector_comments.posted_at`,
//     `github_url`, `legacy_posted`), draft refusals (`post_refusals`, `last_post_error`),
//     and the adopting session's note key (`inspector_prs.note_key`, nullable, no backfill).
//     `legacy_posted` is backfilled once, so this one rewrites rows.
// 28: dependency claims (`worktree_slots.deps_state`, `deps_fingerprint`, `deps_fingerprint_sha`,
//     `deps_claimed_at`, `deps_last_error`, and `tasks.claim_warnings`), nullable with no
//     backfill: no slot was claimed and no task warned before these existed.
// 29: resident instruction proposals (`resident_instruction_proposals`), a new empty table: no
//     resident proposed a change to its own instructions before this existed.
// 30: a task's Grill me first pin (`tasks.grill_first`), 0 with no backfill: every task filed
//     before it started without grilling; and the Grill action's operator text
//     (`builtin_session_action_overrides`), a new empty table on an upgraded database.
// 31: quarantine categories and times (`worktree_slots.quarantine_category`, `quarantined_at`).
//     The category is backfilled once for quarantines whose recorded reason is one this
//     allocator only ever wrote for an observer that did not answer, so this one rewrites rows.
//     Every other legacy quarantine, and every legacy time, stays NULL: neither was recorded.
// 32: resident compaction epochs (`resident_runs.compaction_epoch`, `reanchored_epoch`) and a
//     restating wake's exact text (`resident_iterations.wake_text`, `reanchor_epoch`). Zero and
//     NULL with no backfill: no run owes a restatement until its conversation next compacts.
// 33: the applied task retention window (`task_worktree_retention.retention_ms`). Existing
//     rows keep their deadlines and gain the original 30-day window (2592000000 ms).
// 34: "Remind me later" on request_input questions (`reviews.snoozable`, `snoozed_at`,
//     `snoozed_until`, `snooze_mode`, `snooze_option_id`, `snooze_reminded_at`,
//     `snooze_instruction_owed_at`, `snooze_instruction_queued_at`), nullable with no backfill:
//     no question offered or used a snooze before these existed.
// 35: the attached repositories a resident launch spelled (`resident_runs.launch_extra_repo_spellings`),
//     '[]' with no backfill: no run attached a repository before this existed.
// 36: headless mode (FR-05). Where a task came from (`tasks.origin_surface`, `origin_repo`,
//     `origin_session_id`), the home sessions that registered (`home_dispatch_sessions`), the
//     receipt of each answer given from one (`home_dispatch_receipts`) and what repository task
//     skill text a launch included (`session_standing_instructions.repo_task_skills`). New
//     tables and nullable columns with no backfill: no task has an origin before this existed,
//     and nothing writes any of it while the `headless-mode` flag is off.
// 37: a hibernated task's record (`tasks.hibernation`, @shared/hibernation.ts), nullable with no
//     backfill: no task was hibernated before it existed.
// 38: enable CodeRabbit follow-up (`shipping.codeRabbitAutoResolve`) once, preserving every
//     other Shipping setting and any later opt-out.
// 39: the asynchronous input inbox (`reviews.wait_mode`, `meanwhile`, `closed_reason`), nullable
//     with no backfill: every existing row is a question its agent waited for inside the call,
//     filed no meanwhile line, and was never closed by a merge.
// 40: a task's work unit id (`tasks.work_unit_id`, @shared/work-unit.ts) and its index, nullable
//     with no backfill: an older task gets its id at its next dispatch or assign, and nothing is
//     inferred for it. Written once, enforced by `upsertTask`.
// 41: review-message deliveries (`session_review_deliveries`), a new empty table: no turn was
//     drawn as a delivered answer card before it existed, so older turns render as they did.
// 42: task shaping's record of the latest launch that reached a worker (`tasks.shaping`,
//     @shared/shaping.ts) and the section it delivered (`task_shaping_text`). Nullable and a new
//     table, with no backfill: no launch was shaped before they existed.
// 43: the work unit each session's agent was started with (`session_launch_work_units`), a new
//     empty table keyed by note key: a session running before it has no record and emits no
//     work unit until its next start. No existing row is migrated.
// 44: declared waits on background processes (`session_awaitings`), keyed by note key. A new
//     empty table: no session declared a wait before it existed.
// 45: each launch's after-work skills prompt (`task_skill_prompts`), keyed by task and session
//     and replaced in the same transaction as each launch's shaping commit. A new empty table:
//     no skill was routed before it existed.
// 46: agent reports (`reports`, @shared/reports.ts), a new empty table: no agent posted a report
//     before it existed. Its follow-up, announce and publication columns stay NULL until the
//     later phases that write them.
// 47: revised plan forms (`reviews.revises_review_id`, `revision`) and the index that keeps one
//     revision per form, nullable with no backfill: every existing row is a form that revises
//     nothing.
// 48: the delivery id a task's binding was last written with (`tasks.shaping_delivery`), which
//     a current shaping record carries too (`TaskShaping.deliveryId`). Backfilled once: a record
//     naming the task's bound session shares a fresh id with its row, so what readers showed
//     still shows; every other record gains an id no binding carries, so it stays hidden.
// 49: `reports.counted_in_digest_at`, when a return digest counted a report (agent reports
//     phase 6). Nullable, no backfill: no digest counted a report before it existed.
// 50: muted report authors (`report_mutes`, agent reports phase 7), a new empty table: no
//     author was muted before it existed, so every report notifies and is listed as before.
// 51: a task's call sign (`tasks.call_sign`, @shared/voice-names.ts), nullable with no backfill:
//     no task was given a spoken name before it existed.
// 52: remember a stopped task's displaced roster name until it runs or changes names.
// 53: reports and their mute records keep the spoken label alongside the fallback.
// 54: content-addressed repository artifacts, durable cleanup intent and submission claims.
//     Historical submissions acquire no claim. Readiness is checked on first activation.
// 55: spoken outbox composition, transcript binding and the receiving work cycle's Foreman hold.
// 56: unique identities for spoken outbox claims before runtime handoff.
// 57: native transcript turn receipts for workflow packet sends. Historical sends keep their offsets.
// 58: index retained workflow deliveries that have an active native receipt.
// 59: seek unresolved workflow receipts by delivery state and age on cold reads.
// 60: durable receipt replay for a blocking question filed by voice.
// 61: remember accepted spoken outbox IDs after retirement.
// 62: frozen Persona access, graph fingerprints, reviewer ownership and body-free query audit.
// 63: replace the previously materialized Voice mute shortcut default once.
// 64: retain handoff release, accepted Goal instruction and initial queue delivery times.
// 65: preserve resident reference-name provenance in reports and mutes.
// 66: remember verified departure for task worktree retention.
// 67: preserve additional SDK checkout grants across driver and daemon lifetimes.
// 68: missing variable names for one terminal launch, bound to its discovered process.
// 69: pin a terminal dispatch's recovery receipt on its task before backend submission.
// 70: record the goal-context policy, pending reply recheck and recent instruction provenance.
// 71: persist a workflow run's resumption failure streak (parked run or evidence readiness).
// 72: record one operator-authorized review allowance grant per adopted GitHub pull request.
// 73: distinguish unread login-shell variables from confirmed missing names on terminal launches.
// 74: spoken reply speaker voices and mutes (`voice_speakers`) and announcement claims
//     (`voice_announcements`), new empty tables: a speaker is assigned on first need.
// 75: bind terminal quarantine cleanup to the checkout registration, releasing dispatch,
//     and durable acknowledgement and departure evidence for the killed attempt.
// 76: persist the exact checkout leases observed when a task Kill began.
// 77: bind each native task lease to its original claiming dispatch.
// 78: bind confirmed operator deliveries and native written finals to their originating request.
// 79: retain launch request identity, composer choice and written-turn scan progress.
// 80: separate text-derived intent, pin initial SDK delivery binding and retain it through process restore.
// 81: bind generated operator request markers to the native user records that received them.
// 82: retain native request-to-final ancestry while scanning and stage replies with or without a receipt.
// 83: retain the digest of a plain final proposed before a Codex turn received another input.
// 84: maintain history aggregates and index workflow resumption and repository probe reads.
// 85: journal snapshot removal and retain released repository summaries.
// 86: consume the first authenticated work-start receipt per operator delivery.
// 87: retain the observed end of a work turn independently of its verified written final.
// 88: keep untagged legacy reply evidence until its owning Codex turn confirms the final.
// 89: retain the OTel session identity for resumed Persona turns and refresh fleet attribution triggers.
// 90: keep unrelated session spend visible when a Claude correction returns the wrong session.
// 91: retain first-run evidence eligibility on the binding after run history expires.
// 92: keep manual request identities and external artifact pins after workflow history expires.
// 93: remember superseding Local Inspector owners after their workflow history expires.
// 94: preserve the newest expired review owner even before a pull request is adopted.
// 95: retain the primary PR poll's disposition and observation time across restarts.
// 96: persist managed episode enrollment, provisional completion, delivery, launch and verified shutdown.
// 97: persist supervisor lease cleanup claims and confirmed lease deletion.
// 98: verify the roots of a cached dependency installation after pooled checkout cleanup.
// 99: remember the ordinary install files verified at the last completed return.
// 100: persist the published citation on every frozen text artifact, including historical rows.
export const CURRENT_DATABASE_SCHEMA_VERSION = 101;

function databaseSchemaVersion(d: DatabaseSync): number {
  const row = d.prepare("PRAGMA user_version").get() as { user_version: number };
  const version = Number(row.user_version);
  if (!Number.isSafeInteger(version)) {
    throw new TypeError(`Database user_version is not an integer: ${String(row.user_version)}`);
  }
  return version;
}

function databaseHasPendingMigration(d: DatabaseSync): boolean {
  return databaseSchemaVersion(d) < CURRENT_DATABASE_SCHEMA_VERSION;
}

function markDatabaseSchemaCurrent(d: DatabaseSync): void {
  if (!databaseHasPendingMigration(d)) return;
  d.exec(`PRAGMA user_version = ${CURRENT_DATABASE_SCHEMA_VERSION};`);
}

export function openDb(): DatabaseSync {
  // BEFORE the singleton return, not after. A cached handle is how a late override change
  // would otherwise keep writing to a state dir the process no longer names - the caller
  // believes it redirected itself, and every statement still lands in the previous one.
  assertTestStateIsolation(DB_PATH);
  if (db) return db;
  let existingDatabase = false;
  try {
    existingDatabase = statSync(DB_PATH).size > 0;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  mkdirSync(dirname(DB_PATH), { recursive: true });
  const opened = new DatabaseSync(DB_PATH);
  let recoveryPoint: DatabaseBackupRecord | undefined;
  const pendingMigration = existingDatabase && databaseHasPendingMigration(opened);
  if (pendingMigration) {
    try {
      recoveryPoint = new DatabaseBackupService(opened).capturePreMigration();
    } catch (error) {
      try {
        opened.close();
      } catch {}
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Database startup stopped before migrations because its recovery backup failed: ${reason}`,
        { cause: error },
      );
    }
  }

  try {
    upgradeDatabaseToCurrentSchema(opened);
  } catch (error) {
    try {
      opened.close();
    } catch {}
    const reason = error instanceof Error ? error.message : String(error);
    const recovery = recoveryPoint
      ? ` Recovery point: ${recoveryPoint.path}.`
      : existingDatabase
        ? " No schema migration was pending, so no pre-migration recovery point was created."
        : " No earlier database state existed to back up.";
    throw new Error(
      `Database startup or migration failed: ${reason}.${recovery} Healthy live state was not replaced automatically.`,
      { cause: error },
    );
  }
  createdOnOpen = !existingDatabase;
  ranMigrationOnOpen = pendingMigration;
  db = opened;
  return opened;
}

let createdOnOpen = false;

/** Whether this daemon opened a new state database. An empty walk history alone cannot prove first use. */
export function databaseCreatedOnOpen(): boolean {
  return createdOnOpen;
}

let ranMigrationOnOpen = false;

/**
 * Whether THIS process's open ran a forward schema migration.
 *
 * Read by the daemon's own start observation, so a slow first boot after an upgrade is
 * distinguishable from a slow boot generally. Derived here rather than guessed at by comparing
 * versions afterwards, because by then the marker has already been advanced.
 */
export function databaseMigratedOnOpen(): boolean {
  return ranMigrationOnOpen;
}

const CREATE_SUBMISSION_TEXT_ARTIFACTS = `
  CREATE TABLE IF NOT EXISTS workflow_submission_text_artifacts (
    id                    TEXT PRIMARY KEY,
    citation_id           TEXT NOT NULL,
    submission_id         TEXT NOT NULL,
    staging_id            TEXT NOT NULL,
    ordinal               INTEGER NOT NULL,
    display_name          TEXT NOT NULL,
    caption               TEXT NOT NULL,
    repository_scope      TEXT NOT NULL,
    mime_type             TEXT NOT NULL,
    bytes                 INTEGER NOT NULL,
    sha256                TEXT NOT NULL,
    content               TEXT NOT NULL,
    availability          TEXT NOT NULL,
    pruned_at             INTEGER,
    -- Carry-forward provenance. NULL on every row this submission captured itself.
    inherited_from_submission_id TEXT,
    origin_round                 INTEGER,
    origin_repository_fingerprint TEXT,
    created_at            INTEGER NOT NULL,
    UNIQUE(submission_id, ordinal),
    UNIQUE(submission_id, staging_id)
  );
`;

const CREATE_APP_CONFIG = `
  CREATE TABLE IF NOT EXISTS app_config (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

function createAppConfig(d: DatabaseSync): void {
  const fresh = databaseSchemaVersion(d) === 0 && !d.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get();
  if (!fresh) {
    d.exec(CREATE_APP_CONFIG);
    return;
  }

  // Commit the first table and the install default together. An interrupted first start
  // either retries as a fresh database or resumes with the default already recorded. The
  // transaction that does it is the schema's own (`upgradeDatabaseToCurrentSchema`), which
  // this runs first inside, so it opens none of its own.
  d.exec(CREATE_APP_CONFIG);
  d.prepare("INSERT INTO app_config (key, value) VALUES (?, ?)")
    .run(APP_CONFIG_ENTRIES.inspector.key, JSON.stringify({ enabled: true, mode: "live" }));
}

/**
 * The one forward-upgrade contract for both the live database and disposable restore
 * verification. Callers must provide a database they own and may mutate.
 */
export function upgradeDatabaseToCurrentSchema(d: DatabaseSync): void {
  const version = databaseSchemaVersion(d);
  if (version > CURRENT_DATABASE_SCHEMA_VERSION) {
    throw new Error(`Database schema ${version} requires a newer Mission Control build`);
  }
  d.exec("PRAGMA journal_mode = WAL;");
  // No `busy_timeout` beside it, and that is a decision rather than an omission.
  //
  // This process is the only one that writes here. Everything else that needs state reaches
  // it over loopback HTTP and never links `node:sqlite`: the Foreman worker (`foreman/
  // client.ts`, whose outbox is a FILE for exactly this reason), the MCP server, both agent
  // hooks, the statusline, and the Electron main process - which runs the daemon as a forked
  // utility process rather than in-process. `scripts/db-shell.mjs` opens the file `-readonly`,
  // which in WAL allows the daemon to keep writing. The daemon serializes operations on
  // its cached writer connection. The fleet worker's read-only WAL transaction sees one
  // snapshot across its queries, even when the writer commits between them.
  //
  // The daemon entry acquires the state-directory ownership lock before reaching this call,
  // so the one-writer contract does not depend on the API port. A second daemon pointed at
  // this home exits before SQLite is opened, even if it names a different port. On the
  // writer, `BEGIN IMMEDIATE` takes the write lock up front and fails immediately if
  // another process already holds it.
  //
  // A timeout would turn those into a wait, which is why it reads as the missing line. It is
  // deliberately not added: it would make a second writer look supported when the answer is
  // to not have one, and it would hide the collision rather than the fix. The place a second
  // writer IS legitimate is the e2e suite, which seeds this database beside a running daemon
  // - `e2e/fixtures/daemon-db.ts` sets the pragma there, on that connection, where it belongs.

  // SQLite parses REFERENCES clauses whatever this says and enforces them only when it is
  // on, so declaring a foreign key without this line is a comment that looks like a
  // constraint. The ensemble family and task_source_sync declare foreign keys; other
  // tables relate by convention. Turning the pragma on cannot retroactively constrain a
  // relation the schema never declared. A new REFERENCES clause on an older table becomes
  // live the moment it is written, which is the point.
  d.exec("PRAGMA foreign_keys = ON;");
  // One transaction for every CREATE, not one per statement. Outside a transaction each of the
  // few hundred tables and indexes a fresh database gains is its own commit, and under WAL with
  // the default `synchronous=FULL` every commit syncs the WAL to disk: on ext4 that was over a
  // second before a fresh daemon could listen, and every e2e test boots one. On an existing
  // database every statement is a no-op and the commit writes nothing. `migrateTelemetry`,
  // `migrate` and the one-time rollouts after them stay outside: their steps take their own
  // transactions.
  d.exec("BEGIN IMMEDIATE;");
  try {
    // Earlier artifact previews installed a broader running-status guard. Replace it atomically
    // with the current definition below, preserving existing claims and submissions.
    if (databaseSchemaVersion(d) < 54) d.exec("DROP TRIGGER IF EXISTS repository_activation_required");
    if (databaseSchemaVersion(d) < 62) d.exec("DROP TRIGGER IF EXISTS repository_capture_failed");
    createSchemaObjects(d);
    d.exec("COMMIT;");
  } catch (error) {
    // As in `rebuildDerivedPartialIndexIfStale`: a failed ROLLBACK must not bury the real error.
    try {
      d.exec("ROLLBACK;");
    } catch {}
    throw error;
  }
  migrateTelemetry(d);
  migrate(d);
  installSessionUsageTotals(d);
  // Early retention and managed completion previews used schema numbers 89-93 before the fleet migrations landed.
  // Their legacy spend index also identifies them if a previous upgrade stopped partway.
  const legacySpendIndex = version < 94 && d.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'idx_ledger_automation_window'",
  ).get() !== undefined;
  installFleetUsageTotals(d, version < 90 || legacySpendIndex);
  if (version < 90 || legacySpendIndex) restoreMismatchedSessionSpend(d);
  if (legacySpendIndex) d.exec("DROP INDEX idx_ledger_automation_window");
  installPrAdoptionTotals(d);
  migrateMockupsSkill(d);
  migrateCodeRabbitFollowUp(d);
  if (databaseSchemaVersion(d) < 63) {
    const key = APP_CONFIG_ENTRIES.voice.key;
    const row = d.prepare("SELECT value FROM app_config WHERE key = ?").get(key) as { value: string } | undefined;
    // Old saves materialized defaults without recording which fields the operator chose.
    // Change only that exact legacy value. Future explicit selections survive every reopen.
    const next = row && withTopLevelLiteral(row.value, "hotkey", '"ctrl+alt+m"', '"cmd+ctrl+alt+v"');
    if (next) d.prepare("UPDATE app_config SET value = ? WHERE key = ?").run(next, key);
  }
  markDatabaseSchemaCurrent(d);
}

/**
 * Every table and index the current schema declares, created where missing. The one row it
 * writes is a fresh database's install default (`createAppConfig`), which has to commit with
 * the first table; upgrade steps still belong in `migrate`.
 */
function createSchemaObjects(d: DatabaseSync): void {
  createStorageLedgerTables(d);
  createAppConfig(d);
  d.exec(`
    CREATE TABLE IF NOT EXISTS pr_branch_update_attempts (
      pr_url TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      base_sha TEXT NOT NULL,
      status TEXT NOT NULL,
      reason TEXT,
      attempted_at INTEGER NOT NULL,
      PRIMARY KEY (pr_url, head_sha, base_sha)
    );
    CREATE TABLE IF NOT EXISTS reviews (
      id                     TEXT PRIMARY KEY,
      session_id             TEXT NOT NULL,
      kind                   TEXT NOT NULL,
      title                  TEXT NOT NULL,
      body                   TEXT NOT NULL,
      status                 TEXT NOT NULL,
      response               TEXT,
      created_at             INTEGER NOT NULL,
      resolved_at            INTEGER,
      mcp_wait_detached_at   INTEGER,
      filed_by_voice_at      INTEGER,
      voice_conversion_blocked INTEGER NOT NULL DEFAULT 1,
      continuation_queued_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_reviews_session ON reviews(session_id);
    CREATE INDEX IF NOT EXISTS idx_reviews_status ON reviews(status);

    CREATE TABLE IF NOT EXISTS session_events (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      ts         INTEGER NOT NULL,
      kind       TEXT NOT NULL,
      payload    TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_events_session ON session_events(session_id, ts);

    CREATE TABLE IF NOT EXISTS terminal_launch_warnings (
      launch_home TEXT PRIMARY KEY,
      directory_id TEXT NOT NULL,
      session_id TEXT UNIQUE,
      missing_names TEXT NOT NULL,
      unread_names TEXT
    );

    CREATE TABLE IF NOT EXISTS session_agent_bindings (
      session_id       TEXT PRIMARY KEY,  -- the synthetic id (tty+pid+start)
      agent_session_id TEXT NOT NULL,     -- what the agent calls itself: the note/queue key
      updated_at       INTEGER NOT NULL
    );

    -- Current lifecycle projection for one logical conversation. This is deliberately
    -- separate from session_events: that table is hook-only evidence and its any-row query
    -- drives Session.hooksSeen. It is also separate from session_work_episodes, whose rows
    -- own task and pull-request provenance rather than individual agent turns.
    --
    -- One row per logical key keeps restart state bounded by conversations, not turns.
    -- The active bit survives a daemon restart so a later turn end can advance exactly once.
    CREATE TABLE IF NOT EXISTS session_work_cycles (
      logical_key  TEXT PRIMARY KEY,                 -- noteKeyFor(session)
      generation  INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
      active       INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0, 1)),
      completed_at INTEGER,
      updated_at   INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id            TEXT PRIMARY KEY,
      -- The work unit, wu_ and a ULID (@shared/work-unit.ts). Written once. NULL for a resident
      -- run, and for a task filed before the column until its next dispatch or assign.
      work_unit_id  TEXT,
      title         TEXT NOT NULL,
      intent        TEXT NOT NULL,
      kind          TEXT NOT NULL,
      agent         TEXT NOT NULL,
      priority      TEXT,               -- low|med|high|blocker, NULL = nobody set one
      labels        TEXT,               -- JSON array of strings, NULL = none
      plan_inputs TEXT, plan_policy TEXT,
      -- Grill me first (resolveGrillFirstPin). 0 on every kind that does not offer it.
      grill_first   INTEGER NOT NULL DEFAULT 0,
      dependencies  TEXT,               -- JSON TaskDependency[], NULL = none
      -- May the backlog autopilot schedule this? 1 unless somebody switched it off.
      -- NOT NULL DEFAULT 1 rather than nullable: there is no third state, and a NULL
      -- read as falsy would silently park every task filed before the toggle existed.
      enabled       INTEGER NOT NULL DEFAULT 1,
      model         TEXT,
      effort        TEXT,
      -- Advisor override (opus | sonnet | off). NULL inherits the operator's Claude settings.
      advisor_model TEXT,
      -- Library Persona whose guidance the launch carries as standing instructions. NULL is none.
      persona_id    TEXT,
      -- The call sign: a short name the operator says to address the task's session by voice
      -- (@shared/voice-names.ts). NULL is none. Annotation: it may change while the agent runs.
      call_sign     TEXT,
      retired_call_sign TEXT,
      -- Published Workflow identity armed for this task's completion. The immutable
      -- version is selected only when the launched session can be bound.
      workflow_id   TEXT,
      -- Where a task source swept this task from. The LINK BACK only: identity for
      -- de-duplication lives in task_source_seen below, whose rows outlive the task.
      -- NULL on every task a human typed, which is nearly all of them.
      source_id     TEXT,
      external_id   TEXT,
      source_url    TEXT,
      -- JSON TaskSourceRef of the item the source item is a sub-issue of. Display only,
      -- never a dependency edge. NULL when it has none or nobody swept this.
      source_parent TEXT,
      repo_root     TEXT NOT NULL,
      workspace_kind TEXT,
      -- Provider-owned lifecycle key for a pipeline task. repo_root is the third
      -- coordinate, so only provider and slug need their own nullable columns.
      pipeline_provider TEXT,
      pipeline_slug TEXT,
      pipeline_commission_id TEXT,
      pipeline_workspace_path TEXT,
      worktree_path TEXT,
      branch        TEXT,
      provider      TEXT,
      -- Opaque native allocator identity. NULL for historical treehouse and disposable git.
      worktree_lease_id TEXT,
      -- The full 40-char commit the PRIMARY repo's branch was cut at. Here rather than in a
      -- task_repos row so "a single-repo task has zero task_repos rows" stays true; a reader
      -- that iterates task_repos alone therefore cannot see the primary and must read this.
      -- Nullable: every task dispatched before this column existed genuinely has no baseline.
      base_sha      TEXT,
      -- Stacked pull requests: what the CURRENT episode's primary repository was cut on.
      -- Written at every dispatch (NULL for an unstacked one). See Task.stackParentTaskId.
      stack_parent_task_id TEXT,
      stack_base_branch    TEXT,
      stack_base_sha       TEXT,
      stack_pr_url         TEXT,
      home_name     TEXT,               -- name of the terminal home, any backend (was tmux_session)
      home_backend  TEXT,               -- exact creator, NULL for automatic or legacy launches
      terminal_resource_id TEXT,
      terminal_launch TEXT,
      pending_terminal_submission TEXT,
      session_id    TEXT,
      -- Which recurring mission filed this task, and for which instant. All three NULL
      -- on every task a human dispatched, an MCP call created, or a task source swept -
      -- which is every task that existed before Recurring Missions. Deliberately NOT
      -- folded into source_id/external_id above: a task source reads an EXTERNAL system
      -- and dedupes against task_source_seen, where a schedule is internal state whose
      -- identity is (schedule_id, scheduled_for) and lives in its own occurrence ledger.
      schedule_id            TEXT,
      schedule_occurrence_id TEXT,
      scheduled_for          INTEGER,
      status        TEXT NOT NULL,
      outcome       TEXT,
      outcome_url   TEXT,
      error         TEXT,
      -- JSON TaskLaunchFailure (@shared/launch-failure.ts): this attempt failed before its
      -- session started. NULL on every other task, including one whose session ran and was
      -- later lost - the dispatcher writes it at the failure and nothing infers it later.
      launch_failure TEXT,
      -- A Report bug session: the failed task it was started to report. NULL on every other.
      launch_report_for TEXT,
      -- JSON TaskHibernation (@shared/hibernation.ts): the embedded session that resumes, the
      -- conversation it reopens and the blocker it carried. Written only while the task is
      -- 'hibernated' and NULL on every other row.
      hibernation TEXT,
      -- JSON TaskClaimWarning[]: the dependency claims that failed in this task's worktrees
      -- when they were leased. NULL when none failed, which is nearly every task.
      claim_warnings TEXT,
      -- JSON TaskShaping (@shared/shaping.ts): what task shaping added to the latest launch
      -- that reached a worker, naming its session. Written only by commitTaskShaping().
      shaping       TEXT,
      -- The turn-one delivery this row's binding was last written with; a current record
      -- carries the same id (see currentShaping). Written only by commitTaskShaping() and
      -- by a turn-one binding (upsertTask with a delivery id), never by an ordinary upsert.
      shaping_delivery TEXT,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL,
      dispatched_at INTEGER,
      completed_at  INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_status   ON tasks(status);
    CREATE INDEX IF NOT EXISTS idx_tasks_worktree ON tasks(worktree_path);

    -- The SECONDARY repositories attached to a multi-repo task, one row each. The primary
    -- is never in here - it stays on the tasks row above - so a single-repo task has zero
    -- rows and an old database upgrades by gaining an empty table.
    --
    -- position is the entry's slot as well as its display order: the git-fallback
    -- worktree path is derived from it, so nothing may renumber a provisioned entry
    -- without moving its tree.
    CREATE TABLE IF NOT EXISTS task_repos (
      task_id       TEXT NOT NULL,
      repo_root     TEXT NOT NULL,
      worktree_path TEXT,
      branch        TEXT,
      provider      TEXT,
      worktree_lease_id TEXT,
      base_sha      TEXT,
      position      INTEGER NOT NULL,
      PRIMARY KEY (task_id, repo_root)
    );
    CREATE INDEX IF NOT EXISTS idx_task_repos_worktree ON task_repos(worktree_path);

    CREATE TABLE IF NOT EXISTS managed_launches (
      home TEXT PRIMARY KEY, session_id TEXT, pid INTEGER, started_at INTEGER, extra_dirs TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_managed_launch_session ON managed_launches(session_id,pid,started_at);
    CREATE TABLE IF NOT EXISTS managed_episodes (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, task_id TEXT, source TEXT NOT NULL,
      name TEXT NOT NULL, grants TEXT NOT NULL, attachments TEXT NOT NULL, provenance TEXT NOT NULL,
      refusal TEXT, state TEXT NOT NULL, disposition TEXT, ended_at INTEGER, end_session_id TEXT,
      receipt TEXT UNIQUE, launcher TEXT, claim_state TEXT, submitted_at INTEGER, resume_hook_at INTEGER, launcher_joined INTEGER NOT NULL DEFAULT 0,
      delivery_at INTEGER, delivery_outcome TEXT, shutdown_at INTEGER, shutdown_session_id TEXT, hold_reason TEXT
    );
    CREATE TABLE IF NOT EXISTS managed_episode_checkouts (
      episode_id TEXT NOT NULL REFERENCES managed_episodes(id), repo_root TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE, generation TEXT NOT NULL, end_requested_at INTEGER, end_session_id TEXT, shutdown_at INTEGER, shutdown_session_id TEXT,
      PRIMARY KEY(episode_id,repo_root)
    );
    CREATE INDEX IF NOT EXISTS idx_managed_episode_session ON managed_episodes(session_id,state);
    CREATE INDEX IF NOT EXISTS idx_managed_episode_task ON managed_episodes(task_id);
    CREATE INDEX IF NOT EXISTS idx_managed_episode_history ON managed_episodes(state,shutdown_at) WHERE refusal IS NULL;

    CREATE TABLE IF NOT EXISTS session_work_episodes (
      session_id       TEXT PRIMARY KEY,
      episode_id       TEXT NOT NULL UNIQUE,
      agent_session_id TEXT NOT NULL,
      branch           TEXT,
      pr_url           TEXT,
      pr_head_sha      TEXT,
      pr_observed_state TEXT,
      pr_observed_at    INTEGER,
      merged_at        INTEGER,
      prompted_at      INTEGER,
      awaiting_agent_rebind INTEGER NOT NULL DEFAULT 0,
      rebind_from_transcript_path TEXT,
      started_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_work_episode_prompts (
      session_id  TEXT NOT NULL,
      episode_id  TEXT NOT NULL,
      prompted_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, episode_id, prompted_at)
    );

    -- One episode's pull request in a SECONDARY repository, one row per repo.
    --
    -- The same additive split task_repos makes, on the other axis: the primary repo's pull
    -- request stays on session_work_episodes.pr_url (and the binding rows that mirror it), so
    -- a single-repo task writes zero rows here and every existing reader keeps its meaning.
    -- One owner per repo, never two - nothing writes the primary's URL into this table, and
    -- nothing reads a secondary's from the scalar.
    --
    -- Keyed on the EPISODE rather than the task because that is what the refusal guard is
    -- about: within one episode a repo holds at most one pull request, and a second one for
    -- the same repo is refused exactly as the scalar guard refuses it for the primary. A new
    -- episode is new work and may open a new one.
    --
    -- task_id is carried so the row can be cleaned up with its task and harvested for the
    -- completion quorum without walking every historical binding; it is nullable because the
    -- episode, not the task, owns the row's identity.
    CREATE TABLE IF NOT EXISTS work_episode_prs (
      episode_id  TEXT NOT NULL,
      repo_root   TEXT NOT NULL,
      session_id  TEXT NOT NULL,
      task_id     TEXT,
      pr_url      TEXT NOT NULL,
      pr_state    TEXT,               -- open | merged, as of the last observation
      pr_head_sha TEXT,
      merged_at   INTEGER,
      updated_at  INTEGER NOT NULL,
      PRIMARY KEY (episode_id, repo_root)
    );
    CREATE INDEX IF NOT EXISTS idx_work_episode_prs_task ON work_episode_prs(task_id);
    CREATE INDEX IF NOT EXISTS idx_work_episode_prs_url ON work_episode_prs(pr_url);

    CREATE TABLE IF NOT EXISTS task_work_episode_bindings (
      task_id          TEXT PRIMARY KEY,
      episode_id       TEXT NOT NULL,
      session_id       TEXT NOT NULL,
      agent_session_id TEXT NOT NULL,
      branch           TEXT,
      pr_url           TEXT,
      pr_head_sha      TEXT,
      work_head_sha    TEXT,
      repo_changes     TEXT,
      merged_at        INTEGER,
      bound_at         INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_task_work_episode_session
      ON task_work_episode_bindings(session_id);

    CREATE TABLE IF NOT EXISTS historical_task_work_episode_bindings (
      task_id          TEXT NOT NULL,
      episode_id       TEXT NOT NULL,
      session_id       TEXT NOT NULL,
      agent_session_id TEXT NOT NULL,
      branch           TEXT,
      pr_url           TEXT,
      pr_head_sha      TEXT,
      work_head_sha    TEXT,
      repo_changes     TEXT,
      merged_at        INTEGER,
      bound_at         INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL,
      ended_at         INTEGER,
      PRIMARY KEY (task_id, episode_id)
    );
    CREATE INDEX IF NOT EXISTS idx_historical_task_work_episode_session
      ON historical_task_work_episode_bindings(session_id, episode_id);

    -- One post-merge retro task per source work episode. The relation is written before the
    -- ordinary Task row so a retry after a crash reconstructs the same reserved task id
    -- instead of filing a duplicate. It deliberately carries no task lifecycle state: the
    -- Task row remains the single source of truth for dispatch, completion, and pull requests.
    CREATE TABLE IF NOT EXISTS retro_followups (
      source_task_id    TEXT NOT NULL,
      source_episode_id TEXT NOT NULL,
      source_session_id TEXT NOT NULL,
      retro_task_id     TEXT NOT NULL,
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL,
      PRIMARY KEY (source_task_id, source_episode_id),
      UNIQUE (retro_task_id)
    );

    -- Every decision Foreman has faced on a session, append-only: the question it
    -- was asked, what it concluded, and what was actually sent back.
    --
    -- Its own table rather than columns on session_notes, and for a sharper reason
    -- than "history needs rows". session_notes is a CURRENT STATE row: one
    -- disposition and one updated_at, both meaning "what Foreman decided, and when".
    -- It is keyed note_key PRIMARY KEY and upserted, so each write destroys its
    -- predecessor - and the UI's Approve deliberately nulls brief/recommendation,
    -- because after you answer there IS no current recommendation. All three of
    -- those are correct for a live pointer and fatal for a record.
    --
    -- What makes this buildable is that the marker already exists: classifyPending
    -- computes a stable id for each waiting episode and the worker already sends it
    -- as handledMarker for its own idempotency. So episode identity costs nothing,
    -- and (note_key, marker) is unique BY CONSTRUCTION - the worker refuses to
    -- re-handle a marker it has stamped, and a human's later Approve updates that
    -- same row rather than appending a second one.
    --
    -- The pane is the load-bearing column. For a terminal ask - a permission prompt,
    -- an AskUserQuestion menu - the child's screen is the ONLY place the question
    -- ever exists: Claude appends the assistant turn when a tool call COMPLETES, so
    -- a blocked dialog is not in the transcript, and the worker reads the pane once
    -- and drops it. Not capturing it here does not defer the question, it loses it.
    --
    -- session_id is provenance only, never joined on: it is synthetic (tty+pid+start)
    -- and re-mints on restart, which is why note_key is the key here as it is there.
    CREATE TABLE IF NOT EXISTS foreman_episodes (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      note_key       TEXT NOT NULL,
      session_id     TEXT NOT NULL,
      marker         TEXT NOT NULL,  -- Pending.marker: this waiting episode's identity
      situation      TEXT NOT NULL,  -- PendingSituation
      surface        TEXT NOT NULL,  -- input-review | terminal | pipeline
      question       TEXT NOT NULL,  -- the ask, verbatim
      pane           TEXT,           -- the child's screen at decision time (terminal only)
      menu           TEXT,           -- JSON PaneDialog: the rows the model chose among
      review_id      TEXT,           -- reviews.id when the ask arrived as a review
      purpose        TEXT,
      brief          TEXT,
      recommendation TEXT,
      classification TEXT,
      confidence     REAL,
      tier           INTEGER,
      -- The shadow measurement: what the cheap tier would have done, and how that compared
      -- with the full review that actually acted. Written only under the shadow posture,
      -- and NULL everywhere else - which is "not measured", not "agreed". Deliberately
      -- separate from tier, which keeps reporting the tier whose verdict was USED (2 under
      -- shadow). Also ALTERed in migrate(), for a db that predates them.
      cheap_action   TEXT,           -- answer | escalate | skip | route-up
      divergence     TEXT,           -- deferred | agree | cheap-over-eager | cheap-too-cautious | minor
      -- Why the tier ladder landed where it did: TriageOutcome.reason, verbatim. The
      -- cheap tier has always computed this and always dropped it on the next log line.
      -- Free text rather than a CHECKed vocabulary because one arm interpolates an error
      -- ('tier1-failed: <err>'). Also ALTERed in migrate().
      triage_reason  TEXT,
      -- Why a skipped row was skipped, when the disposition alone does not say. Today only
      -- 'stale': the reviewer reached a verdict and the session moved on before it could be
      -- delivered, which is a race rather than a judgment and was 74% of the skip pile.
      skip_reason    TEXT,           -- stale
      disposition    TEXT NOT NULL,
      last_action    TEXT,
      sent_text      TEXT,           -- what was actually delivered
      sent_option    TEXT,           -- JSON {number,label} for a menu selection
      sent_by        TEXT,           -- foreman | you: who authored what was delivered
      created_at     INTEGER NOT NULL,
      resolved_at    INTEGER,
      -- Who DECIDED the episode, which is a different question from who sent the text
      -- and has a different answer on every path where nothing was sent. A dismissal
      -- resolves an episode without delivering a word, so sent_by is null there while
      -- resolved_by is 'you'; folding the two together made a dismissal indistinguishable
      -- from an approval, and the card read "You approved" over a header saying you
      -- dismissed it. Null while the episode is still open.
      resolved_by    TEXT            -- foreman | you
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_foreman_episodes_marker
      ON foreman_episodes(note_key, marker);
    CREATE INDEX IF NOT EXISTS idx_foreman_episodes_key
      ON foreman_episodes(note_key, created_at DESC);

    CREATE TABLE IF NOT EXISTS session_notes (
      note_key       TEXT PRIMARY KEY,
      purpose        TEXT,
      brief          TEXT,
      recommendation TEXT,
      disposition    TEXT NOT NULL,
      last_action    TEXT,
      handled_marker TEXT,
      updated_at     INTEGER NOT NULL
    );

    -- What each session is currently attempting to solve. Keyed exactly like session_notes
    -- (noteKeyFor = agentSessionId ?? synthetic id) so it shares that lifecycle, but kept
    -- in its own row: the note has one disposition and one updated_at that mean "what
    -- Foreman decided, and when", and a second writer sharing them would corrupt both.
    CREATE TABLE IF NOT EXISTS session_goals (
      note_key                TEXT PRIMARY KEY,
      text                    TEXT,              -- compact durable objective for the card
      source                  TEXT,              -- 'heuristic' (initial raw ask) | 'model'
      opening_prompt          TEXT,              -- first accepted human instruction, write-once
      handoff_released_at     INTEGER,
      deliverable_updated_at  INTEGER,
      objective               TEXT,              -- durable completion contract
      prompt                  TEXT,              -- latest filtered human instruction
      latest_prompt_accepted_at INTEGER,
      focus                   TEXT,              -- compact latest instruction
      relationship            TEXT,              -- initial | steer | amend | replace | unclear
      rationale               TEXT,              -- why the latest relationship was chosen
      context_policy          INTEGER,           -- goal-context policy that judged it; NULL before one
      context_pending         INTEGER,           -- 1: judged unclear while its answered reply was missing
      recent_prompts          TEXT NOT NULL DEFAULT '[]', -- recent accepted revisions: digest + time
      objective_version       INTEGER NOT NULL DEFAULT 0,
      prompt_revision         INTEGER NOT NULL DEFAULT 0,
      resolved_prompt_revision INTEGER NOT NULL DEFAULT 0,
      pending_prompts         TEXT NOT NULL DEFAULT '[]', -- unresolved revisions, oldest first
      updated_at              INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_goal_steering (
      note_key TEXT NOT NULL,
      revision INTEGER NOT NULL,
      instruction TEXT NOT NULL,
      relationship TEXT NOT NULL CHECK (relationship = 'steer'),
      rationale TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      PRIMARY KEY (note_key, revision)
    );

    CREATE INDEX IF NOT EXISTS idx_session_goal_steering_instruction
      ON session_goal_steering(note_key, instruction, revision);

    -- Whether Foreman is invited to act in a session. Keyed like session_notes so the
    -- invite shares that lifecycle (rotation, reset, prune), and one row per key holds
    -- the latest explicit state: 'dispatch' (Mission Control launched this terminal
    -- session for a task), 'operator' (a human invited Foreman), or 'withdrawn' - the
    -- tombstone an operator's withdrawal writes. The tombstone is a stored fact rather
    -- than a deleted row because withdrawal must beat the IMPLICIT grant an SDK-runtime
    -- session re-derives on every resolution, and must survive a restart. SDK sessions
    -- otherwise store nothing: their invite is implied by the runtime. The source domain
    -- is append-only from the moment it shipped - see docs/agent-guides/change-contracts.md.
    CREATE TABLE IF NOT EXISTS foreman_invites (
      note_key   TEXT PRIMARY KEY,   -- noteKeyFor(s), same key as session_notes
      source     TEXT NOT NULL CHECK (source IN ('dispatch','operator','withdrawn')),
      created_at INTEGER NOT NULL
    );

    -- How the DASHBOARD presents the turn that STARTED a Mission Control-managed
    -- conversation. Keyed like session_notes and session_goals (noteKeyFor = agentSessionId
    -- ?? synthetic id) so it shares that lifecycle, and its own row for the same reason the
    -- goal has one: a second writer sharing the note's disposition and updated_at would
    -- corrupt both meanings.
    --
    -- What is deliberately absent is the composed prompt. The agent's own transcript already
    -- holds it in full and is authoritative for every server-side evidence consumer; a copy
    -- here would be a second source of transcript truth that could drift from the first.
    -- The fingerprint column is launchTextFingerprint of that delivered text - enough to
    -- recognize one turn and nothing else - and display_text is the operator's request as it
    -- stood at dispatch, frozen so a later task edit cannot rewrite visible history. A null
    -- display_text means the launch had no distinct human request, which OMITS the turn from
    -- the visible log rather than exposing the platform contract.
    --
    -- message_id is the OCCURRENCE anchor, null until a decorated read identifies the turn
    -- (at dispatch the prompt has not been written yet, so it has no id). Once set, only that
    -- turn projects and the fingerprint is no longer consulted - which is what keeps a later
    -- turn carrying identical bytes, such as a delivery retry, rendering as the real message
    -- it is rather than being replaced by the projection.
    --
    -- An empty table is the shipped state of every existing installation, and absence means
    -- current rendering: no backfill, and no heuristic guessing which historical turn was a
    -- launch.
    CREATE TABLE IF NOT EXISTS session_launch_turns (
      note_key     TEXT PRIMARY KEY,   -- noteKeyFor(s), same key as session_notes
      fingerprint  TEXT NOT NULL,      -- sha256 of the trimmed prompt delivered to the agent
      echo_fingerprint TEXT,           -- sha256 of that prompt whitespace-collapsed, or NULL
      display_text TEXT,               -- the human request, or NULL to omit the turn
      message_id   TEXT,               -- native id of the projected turn, NULL until seen
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_session_launch_turns_age
      ON session_launch_turns(updated_at);

    -- Operator's spoken words and the payload matched to the native transcript.
    CREATE TABLE IF NOT EXISTS session_spoken_turns (
      id TEXT PRIMARY KEY, note_key TEXT NOT NULL, fingerprint TEXT NOT NULL,
      spoken_words TEXT NOT NULL, received TEXT NOT NULL, delivered_at INTEGER NOT NULL, transcript_offset INTEGER,
      contested INTEGER NOT NULL DEFAULT 0, message_id TEXT, message_ts INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_spoken_turns_key ON session_spoken_turns(note_key);
    -- Reconsider the other senders of these words after the outbox removal commits.
    CREATE TABLE IF NOT EXISTS session_spoken_releases (
      note_key TEXT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY (note_key, fingerprint)
    );

    -- WHICH SESSION SENT A DELEGATED MESSAGE, one row per delivery.
    --
    -- A message one session sends another through session control lands in the target's
    -- transcript as an ordinary user turn, so without this the target's log credits the
    -- operator with it as soon as the in-memory label is gone. One row per DELIVERY rather
    -- than per text, because two controllers can send identical words and each turn must
    -- still name its own sender. transcript_offset is the target transcript's byte size
    -- when the message was sent: the row binds to the first matching user turn written
    -- after it, in rowid (reservation) order, and message_id is never re-pointed after.
    CREATE TABLE IF NOT EXISTS session_delegated_turns (
      id              TEXT PRIMARY KEY,
      note_key        TEXT NOT NULL,   -- the TARGET's noteKeyFor(s)
      fingerprint     TEXT NOT NULL,   -- injectionFingerprint of the delivered text
      controller_id   TEXT NOT NULL,   -- the sending session's id
      controller_name TEXT NOT NULL,   -- its name when it sent the message
      delivered_at    INTEGER NOT NULL,
      transcript_offset INTEGER,        -- target transcript size at send; NULL if none was located or its size was unreadable
      contested       INTEGER NOT NULL DEFAULT 0, -- 1: another send of the same words raced it
      message_id      TEXT,            -- native id of the bound turn, NULL until seen
      message_ts      INTEGER          -- that turn's timestamp, for re-synthesized ids
    );
    CREATE INDEX IF NOT EXISTS idx_session_delegated_turns_key
      ON session_delegated_turns(note_key, fingerprint);
    CREATE INDEX IF NOT EXISTS idx_session_delegated_turns_age
      ON session_delegated_turns(delivered_at);

    -- NON-DELEGATED SENDS STILL IN THEIR RACE WINDOW, so a delegated message of the same words
    -- is contested even after a restart. A pasted, unsubmitted draft is one: the operator's Enter
    -- turns it into a message outside Mission Control, perhaps after the daemon has restarted.
    -- No message text, only its fingerprint; rows expire after the 24-hour race window.
    CREATE TABLE IF NOT EXISTS session_other_sends (
      id                TEXT PRIMARY KEY,
      note_key          TEXT NOT NULL,   -- the target's noteKeyFor(s)
      fingerprint       TEXT NOT NULL,   -- injectionFingerprint of the sent text
      sent_at           INTEGER NOT NULL,
      transcript_offset INTEGER          -- target transcript size at send; NULL if unknown
    );
    CREATE INDEX IF NOT EXISTS idx_session_other_sends_key
      ON session_other_sends(note_key);
    CREATE INDEX IF NOT EXISTS idx_session_other_sends_age
      ON session_other_sends(sent_at);

    -- WHICH TURN A REVIEW MESSAGE WROTE, one row per delivery of a marked outbox message
    --: an answer, or a snoozed question's "carry on". Reserved before the send and
    -- bound by the same rule as session_delegated_turns (delivery-binding.ts). Only a turn a
    -- bound row names is drawn as an answer card; a pasted marker never is. Bound rows are never
    -- pruned, so an old conversation keeps its cards. Contested rows and rows with no offset are
    -- never pruned either: they can never bind, and they are the record that a turn with their
    -- words could be Mission Control's. Only an ordinary unbound row past the delivery window is
    -- pruned: once a binding walk (the prune tick walks live conversations) has expired it, or
    -- once no live session holds its conversation and delivered_at is older than the goal table's
    -- prune age (an old row can go on the first tick after its session exits). No message text,
    -- only its fingerprint.
    --
    -- echo_* is the one prompt-hook echo the delivery owes the Goal reader, so a restart cannot
    -- let it through as the operator's Goal. Cleared when it arrives, when the work cycle it
    -- belongs to (echo_turn_generation) completes, or HUMAN_ECHO_TTL_MS after echo_eligible_at.
    CREATE TABLE IF NOT EXISTS session_review_deliveries (
      id                   TEXT PRIMARY KEY,
      note_key             TEXT NOT NULL,   -- the conversation's noteKeyFor(s)
      fingerprint          TEXT NOT NULL,   -- injectionFingerprint of the delivered text
      envelope             TEXT NOT NULL,   -- 'answer' | 'remind-later'
      review_ids           TEXT NOT NULL,   -- JSON array, in delivery order
      delivered_at         INTEGER NOT NULL,
      transcript_offset    INTEGER,         -- transcript size at send; NULL if unknown, never binds
      contested            INTEGER NOT NULL DEFAULT 0,
      confirmed_at         INTEGER,         -- NULL until the runtime accepted it
      message_id           TEXT,            -- native id of the bound turn
      message_ts           INTEGER,
      echo_owed            INTEGER NOT NULL DEFAULT 1,
      echo_turn_generation INTEGER NOT NULL DEFAULT 0,
      echo_eligible_at     INTEGER,
      steer_echo           TEXT,            -- a steered delivery's plain echo turn: NULL undecided, '' none
      handed_at            INTEGER          -- when the runtime was handed the text; NULL never handed, owes no echo
    );
    CREATE INDEX IF NOT EXISTS idx_session_review_deliveries_key
      ON session_review_deliveries(note_key, fingerprint);
    CREATE INDEX IF NOT EXISTS idx_session_review_deliveries_age
      ON session_review_deliveries(delivered_at);

    -- WHAT STANDING INSTRUCTIONS THIS SESSION ACTUALLY RECEIVED, recorded at launch.
    --
    -- A session outlives the setting that launched it. Reading live configuration back to a
    -- session header would quote a running session text it never saw the moment the operator
    -- edits the rule, or show nothing at all once the override is removed - and a marker that
    -- lies is worse than no marker, because it sends the operator looking for the cause of a
    -- behaviour in a rule that was not in effect. So this is a RECORD of something that
    -- happened, which is also why it has no updated_at: a row that can be updated is a row
    -- that can be made to disagree with the launch it describes.
    --
    -- text and sources are therefore immutable, and so is created_at. The ONE field that can
    -- be corrected afterwards is mechanism, and only toward prompt-prefix: a resumed Codex
    -- session can find developerInstructions unusable on the new connection and be sent the
    -- same stored block as prose instead. That is not a disagreement with the launch, it is
    -- the launch's own delivery being re-decided by the same rule start applies - and the
    -- field is not decoration, because tasks.ts reads it to decide whether a later assignment
    -- repeats the rule, and a prefix governs only the turn it rode in. Still no updated_at:
    -- the correction says what happened, and re-aging the row would only hide it from the
    -- prune window it belongs to.
    --
    -- text is the WHOLE composed block, multi-repo labelled parts included, byte for byte
    -- as the agent read it - not one repository's resolution. One row rather than one per
    -- repository, so nothing has to re-assemble the labelled blocks anywhere else; the
    -- provenance that is still needed, which stored key produced each repository's part,
    -- is the sources JSON beside it (session_goals.pending_prompts is the precedent for
    -- a small ordered JSON column here).
    --
    -- mechanism is an APPEND-ONLY vocabulary from STANDING_INSTRUCTIONS_MECHANISMS,
    -- queried back by exact value - see docs/agent-guides/change-contracts.md.
    --
    -- Keyed like session_notes, session_goals and foreman_invites (noteKeyFor = agentSessionId
    -- ?? synthetic id). Its own table rather than a column on one of those for the reason
    -- session_goals records: a second writer sharing another table's disposition and
    -- updated_at corrupts both meanings.
    --
    -- An empty table is the shipped state of every existing installation, and a session with
    -- no standing instruction writes no row at all.
    CREATE TABLE IF NOT EXISTS session_standing_instructions (
      note_key   TEXT PRIMARY KEY,   -- noteKeyFor(s), same key as session_notes
      text       TEXT NOT NULL,      -- the composed block EXACTLY as delivered
      mechanism  TEXT NOT NULL,      -- which channel carried it
      sources    TEXT NOT NULL,      -- JSON, manifest order: [{repoPath, matchedKey|null}]
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_session_standing_instructions_age
      ON session_standing_instructions(created_at);

    -- Daemon-owned plans retain attribution without cascading on task/session deletion.
    CREATE TABLE IF NOT EXISTS managed_plans (
      id TEXT PRIMARY KEY, repo_root TEXT NOT NULL, repo_key TEXT NOT NULL,
      store_path TEXT NOT NULL, slug TEXT NOT NULL, policy TEXT NOT NULL,
      session_id TEXT NOT NULL, task_id TEXT, episode_id TEXT, repo_slot TEXT NOT NULL,
      current_revision INTEGER NOT NULL DEFAULT 0,
      UNIQUE(repo_key, slug)
    );
    CREATE TABLE IF NOT EXISTS managed_plan_revisions (
      plan_id TEXT NOT NULL REFERENCES managed_plans(id), revision INTEGER NOT NULL,
      request_id TEXT NOT NULL, request_hash TEXT NOT NULL,
      manifest_hash TEXT NOT NULL, status TEXT NOT NULL,
      checkout_root TEXT NOT NULL, intent TEXT NOT NULL,
      session_id TEXT NOT NULL, task_id TEXT, episode_id TEXT, repo_slot TEXT NOT NULL,
      PRIMARY KEY(plan_id, revision), UNIQUE(request_id)
    );
    CREATE INDEX IF NOT EXISTS idx_managed_plan_task ON managed_plan_revisions(task_id, episode_id);
    CREATE TABLE IF NOT EXISTS managed_plan_reservations (
      task_id TEXT NOT NULL, repo_key TEXT NOT NULL, plan_id TEXT NOT NULL UNIQUE,
      policy TEXT NOT NULL, PRIMARY KEY(task_id, repo_key)
    );
    CREATE TABLE IF NOT EXISTS managed_plan_reviews (
      review_id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, revision INTEGER NOT NULL,
      session_id TEXT NOT NULL, task_id TEXT, episode_id TEXT, manifest_hash TEXT NOT NULL,
      binding_id TEXT, workflow_version_id TEXT
    );
    -- One row per task whose operator ticked "approve all future bundles for this task".
    -- review_id is the human answer that granted it, kept as provenance.
    CREATE TABLE IF NOT EXISTS managed_plan_standing_approvals (
      task_id TEXT PRIMARY KEY, review_id TEXT NOT NULL, granted_at INTEGER NOT NULL
    );
    -- The remaining questions of a request whose final bundle a standing approval settled,
    -- keyed to that approval so the agent's answer can say the bundle is already approved.
    CREATE TABLE IF NOT EXISTS managed_plan_standing_follow_ups (
      review_id TEXT PRIMARY KEY, approval_review_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS managed_plan_validations (
      submission_id TEXT NOT NULL, plan_id TEXT NOT NULL, revision INTEGER NOT NULL,
      review_id TEXT NOT NULL, binding_id TEXT NOT NULL, workflow_version_id TEXT NOT NULL,
      manifest_hash TEXT NOT NULL, PRIMARY KEY(submission_id, plan_id)
    );
    CREATE TABLE IF NOT EXISTS managed_plan_publications (
      plan_id TEXT NOT NULL, revision INTEGER NOT NULL, receipt TEXT NOT NULL,
      PRIMARY KEY(plan_id, revision)
    );
    -- Operational identity for daemon-owned native worktree pools. Policy does not live
    -- here: app_config.worktrees is the sole source for enablement, capacity and setup argv.
    -- The physical Git common directory is the pool identity, not a remote URL, so two local
    -- clones of one remote can never share Git worktree bookkeeping.
    CREATE TABLE IF NOT EXISTS worktree_pools (
      id                     TEXT    NOT NULL PRIMARY KEY,
      git_common_dir         TEXT    NOT NULL,
      main_checkout_root     TEXT    NOT NULL,
      pool_path              TEXT    NOT NULL,
      ordinal_high_water     INTEGER NOT NULL DEFAULT 0,
      last_reconciled_at     INTEGER,
      reconciliation_error  TEXT,
      created_at             INTEGER NOT NULL,
      updated_at             INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_worktree_pools_common_dir
      ON worktree_pools(git_common_dir);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_worktree_pools_path
      ON worktree_pools(pool_path);

    -- One durable native slot. State identifiers are intentionally unconstrained TEXT:
    -- their vocabulary is append-only, and adding a later state must not require rebuilding
    -- an operational table while worktrees are live.
    --
    -- Every filesystem mutation is preceded by provisioning/returning/pruning. The version
    -- rises on every state transition and is part of the release compare-and-swap. Active
    -- identity is cleared only after a proven return; last-released identity closes the
    -- crash window before a domain owner clears its own row.
    CREATE TABLE IF NOT EXISTS worktree_slots (
      id                        TEXT    NOT NULL PRIMARY KEY,
      pool_id                   TEXT    NOT NULL,
      ordinal                   INTEGER NOT NULL,
      path                      TEXT    NOT NULL,
      state                     TEXT    NOT NULL,
      version                   INTEGER NOT NULL,
      requested_head_sha        TEXT,
      current_head_sha          TEXT,
      active_lease_id           TEXT,
      active_owner_kind         TEXT,
      active_owner_key          TEXT,
      leased_at                 INTEGER,
      last_released_lease_id    TEXT,
      last_released_owner_kind  TEXT,
      last_released_owner_key   TEXT,
      last_used_at              INTEGER,
      quarantine_reason         TEXT,
      -- Why and when the slot entered quarantine. The category vocabulary is append-only
      -- (WORKTREE_QUARANTINE_CATEGORIES) and decides whether reconciliation may recover it.
      -- Only the transition into quarantine writes either; every transition out clears both.
      quarantine_category       TEXT,
      quarantined_at            INTEGER,
      last_error                TEXT,
      -- Dependency claim state. NULL is "never claimed". The vocabulary is append-only
      -- (WORKTREE_DEPS_STATES). A claim writes its intent and clears the fingerprint in one
      -- write before any step runs, so a crash never leaves a fingerprint to trust.
      deps_state                TEXT,
      deps_fingerprint          TEXT,
      deps_fingerprint_sha      TEXT,
      deps_installed_roots      TEXT,
      returned_install_proof    TEXT,
      deps_claimed_at           INTEGER,
      deps_last_error           TEXT,
      created_at                INTEGER NOT NULL,
      updated_at                INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_worktree_slots_pool_ordinal
      ON worktree_slots(pool_id, ordinal);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_worktree_slots_path
      ON worktree_slots(path);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_worktree_slots_active_lease
      ON worktree_slots(active_lease_id) WHERE active_lease_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_worktree_slots_pool_state
      ON worktree_slots(pool_id, state, ordinal);
    CREATE INDEX IF NOT EXISTS idx_worktree_slots_last_release
      ON worktree_slots(last_released_lease_id);

    -- Reusable workflow judges. guidance_md is exact operator-authored Markdown: no
    -- normalized copy exists and every write names this column directly.
    --
    -- import_provenance_json records where an IMPORTED Persona's guidance was read from
    -- (PersonaProvenance: path, repo, plugin version, content hash, imported-at). NULL is the
    -- ordinary case and means "authored here", which is also what every row written before the
    -- column existed genuinely was - hence nullable with no default. It is live-catalog data
    -- only: published versions carry their own guidance copy and never consult this.
    CREATE TABLE IF NOT EXISTS personas (
      id              TEXT PRIMARY KEY,
      name            TEXT NOT NULL,
      normalized_name TEXT NOT NULL,
      description     TEXT NOT NULL DEFAULT '',
      guidance_md     TEXT NOT NULL,
      runner_id       TEXT,
      model_id        TEXT,
      revision        INTEGER NOT NULL DEFAULT 1,
      archived_at     INTEGER,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL,
      import_provenance_json TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_personas_normalized_name
      ON personas(normalized_name);

    -- Reusable instructions a workflow types into its bound session. prompt_md is exact
    -- operator-authored Markdown: no normalized copy exists and every write names this
    -- column directly, because this text is DELIVERED verbatim rather than summarized.
    --
    -- A table of its own rather than columns on personas, because the two answer different
    -- questions: a Persona picks a model and returns a verdict, an action picks a prompt and
    -- a proof. Sharing a row would give every Persona reader a nullable completion kind to
    -- ignore and every action a runner it never uses.
    --
    -- completion_kind is a closed, server-owned adapter id (see
    -- SESSION_ACTION_COMPLETION_KINDS). It is deliberately NOT tolerant on read: a value this
    -- build cannot interpret fails the row rather than degrading to session_turn, which would
    -- complete a historical action under a weaker proof than it was written with.
    --
    -- required_skill_id names a skill CAPABILITY and never a command. The harness-native
    -- invocation is resolved immediately before send, so an argv can never be persisted here
    -- and can never reach an exported published version.
    CREATE TABLE IF NOT EXISTS session_actions (
      id                TEXT PRIMARY KEY,
      name              TEXT NOT NULL,
      normalized_name   TEXT NOT NULL,
      description       TEXT NOT NULL DEFAULT '',
      prompt_md         TEXT NOT NULL,
      required_skill_id TEXT,
      completion_kind   TEXT NOT NULL,
      revision          INTEGER NOT NULL DEFAULT 1,
      archived_at       INTEGER,
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_session_actions_normalized_name
      ON session_actions(normalized_name);

    -- The operator's instruction for an editable built-in session action (today only Grill),
    -- overlaid on the shipped one by WorkflowStore. prompt_md NULL is "reset to the shipped
    -- text"; the row stays so the revision only ever moves forward.
    CREATE TABLE IF NOT EXISTS builtin_session_action_overrides (
      action_id  TEXT PRIMARY KEY,
      prompt_md  TEXT,
      revision   INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    -- The Global Command catalog: what each portable workflow slot runs on this machine.
    --
    -- One row per built-in slot, seeded on first open, holding the repository-NEUTRAL default
    -- argv. Normalized out of the workflows app_config blob it used to share, because a
    -- command is no longer a preference: it has its own revision, its own compare-and-swap
    -- write path, and its own live projection, none of which a JSON blob under one key can
    -- give four independently edited slots.
    --
    -- The slot column carries NO CHECK constraint on purpose. The slot list is append-only,
    -- and a CHECK would make shipping a fifth slot an ALTER-and-rebuild of a table holding
    -- operator data rather than one line in a TypeScript array.
    --
    -- default_command_json is nullable and stores an argv array; NULL is "no machine-wide
    -- command", which is a different fact from an empty argv and is the fresh-install state.
    --
    -- max_runs is how many times this command may actually execute inside one workflow run,
    -- across every repair round. It defaults to 1 in the column as well as in the schema, so
    -- an upgrading database adopts the same budget a fresh install gets rather than keeping
    -- the old unbounded behaviour under a column that claims to bound it.
    CREATE TABLE IF NOT EXISTS workflow_commands (
      slot                 TEXT PRIMARY KEY,
      default_command_json TEXT,
      max_runs             INTEGER NOT NULL DEFAULT 1,
      timeout_ms           INTEGER,
      on_unavailable       TEXT NOT NULL DEFAULT 'skip',
      on_budget_exhausted  TEXT NOT NULL DEFAULT 'skip',
      revision             INTEGER NOT NULL DEFAULT 1,
      created_at           INTEGER NOT NULL,
      updated_at           INTEGER NOT NULL
    );

    -- One repository or subdirectory exception to a slot's default command.
    --
    -- Separate rows rather than a JSON array on the slot, because these elements have
    -- identity: (slot, repo_root) is the key resolution picks by and the key a duplicate
    -- write has to be refused on, and a composite PRIMARY KEY is the only place that
    -- refusal cannot be forgotten. repo_root is a repository root OR a path beneath one -
    -- the monorepo override - and the longest match wins at resolution time.
    CREATE TABLE IF NOT EXISTS workflow_command_overrides (
      slot         TEXT NOT NULL,
      repo_root    TEXT NOT NULL,
      command_json TEXT NOT NULL,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL,
      PRIMARY KEY (slot, repo_root)
    );

    -- The operator's maximum repair rounds for one built-in workflow.
    --
    -- A built-in is not a row: its definition and versions ship with the build and stay
    -- read-only. The round budget is the one setting an operator may change on one without
    -- duplicating it, so it lives beside the catalog rather than in it, keyed by the
    -- built-in's stable id. No row, or a NULL count, means the shipped value; a reset keeps
    -- its row with a NULL count so the time of the reset still dates the definition.
    CREATE TABLE IF NOT EXISTS workflow_builtin_round_limits (
      workflow_id       TEXT PRIMARY KEY,
      max_repair_rounds INTEGER,
      updated_at        INTEGER NOT NULL
    );

    -- The complete workflow family is front-loaded in Phase 1 so published definitions,
    -- executions, delivery identity and later audit data all share one migration boundary.
    CREATE TABLE IF NOT EXISTS workflow_definitions (
      id                     TEXT PRIMARY KEY,
      name                   TEXT NOT NULL,
      normalized_name        TEXT NOT NULL,
      description            TEXT NOT NULL DEFAULT '',
      draft_graph_json       TEXT NOT NULL,
      completion_policy_json TEXT NOT NULL,
      resumption_policy      TEXT,
      evidence_readiness_policy TEXT NOT NULL DEFAULT 'off',
      binding_defaults_json  TEXT NOT NULL,
      draft_revision         INTEGER NOT NULL DEFAULT 1,
      current_version_id     TEXT,
      archived_at            INTEGER,
      created_at             INTEGER NOT NULL,
      updated_at             INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_definitions_normalized_name
      ON workflow_definitions(normalized_name);

    CREATE TABLE IF NOT EXISTS workflow_versions (
      id                     TEXT PRIMARY KEY,
      workflow_id            TEXT NOT NULL,
      version                INTEGER NOT NULL,
      source_draft_revision  INTEGER NOT NULL,
      graph_json             TEXT NOT NULL,
      completion_policy_json TEXT NOT NULL,
      resumption_policy      TEXT,
      evidence_readiness_policy TEXT NOT NULL DEFAULT 'off',
      binding_defaults_json  TEXT NOT NULL,
      published_at           INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_versions_number
      ON workflow_versions(workflow_id, version);
    CREATE TABLE IF NOT EXISTS workflow_publish_requests (
      workflow_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      version_id TEXT NOT NULL REFERENCES workflow_versions(id),
      PRIMARY KEY(workflow_id, request_id)
    );

    -- repo_root is WHICH CHECKOUT this binding reviews, and the second column of the
    -- active-binding key. Empty string means "the session's own checkout" - every row ever
    -- written, and every single-repo binding still. A non-empty value names a secondary
    -- repository of the session's multi-repo task, and session_cwd/session_repo_root then
    -- hold that repository's worktree and root.
    --
    -- NOT NULL with an empty-string default, never nullable: SQLite treats nulls as distinct
    -- in a unique index, so a null here would let two active bindings own one conversation.
    -- The default is also the whole backfill - every pre-feature row IS a session's own
    -- checkout - which is why no UPDATE accompanies the ALTER in migrate().
    CREATE TABLE IF NOT EXISTS workflow_bindings (
      id                  TEXT PRIMARY KEY,
      workflow_version_id TEXT NOT NULL,
      note_key            TEXT NOT NULL,
      session_id          TEXT,
      session_agent       TEXT NOT NULL DEFAULT '',
      session_name        TEXT NOT NULL DEFAULT '',
      session_cwd         TEXT,
      session_repo_root   TEXT,
      repo_root           TEXT NOT NULL DEFAULT '',
      trigger_mode        TEXT NOT NULL,
      has_run             INTEGER NOT NULL DEFAULT 0,
      delivery_mode       TEXT NOT NULL,
      state               TEXT NOT NULL,
      max_repair_rounds   INTEGER NOT NULL,
      created_at          INTEGER NOT NULL,
      updated_at          INTEGER NOT NULL
    );
    -- idx_workflow_bindings_active_note_repo is created by migrate(), NOT here, for the same
    -- reason idx_workflow_submissions_segment is: this block runs first and its CREATE TABLE
    -- is a no-op on an existing database, so an index over repo_root here would be built
    -- against a table that does not have the column yet.
    CREATE INDEX IF NOT EXISTS idx_workflow_bindings_session ON workflow_bindings(session_id);
    CREATE INDEX IF NOT EXISTS idx_workflow_bindings_version
      ON workflow_bindings(workflow_version_id);

    CREATE TABLE IF NOT EXISTS workflow_runs (
      id                    TEXT PRIMARY KEY,
      binding_id            TEXT NOT NULL,
      workflow_version_id   TEXT NOT NULL,
      status                TEXT NOT NULL,
      current_phase         TEXT NOT NULL,
      max_repair_rounds     INTEGER NOT NULL,
      trigger_source        TEXT NOT NULL,
      trigger_key           TEXT NOT NULL,
      inspector_pr_key      TEXT,
      inspector_head_sha    TEXT,
      gate_state_json       TEXT,
      started_at            INTEGER NOT NULL,
      updated_at            INTEGER NOT NULL,
      completed_at          INTEGER,
      evidence_pruned_at    INTEGER,
      publication_handoff_generation INTEGER,
      publication_ci_generation INTEGER,
      disabled_nodes_json   TEXT,
      persona_directives_json TEXT,
      check_budget_epoch_round INTEGER,
      intent_json           TEXT,
      run_criteria_json     TEXT,
      intent_provenance_json TEXT,
      resumption_failure_json TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_runs_trigger
      ON workflow_runs(trigger_key);
    CREATE INDEX IF NOT EXISTS idx_workflow_runs_binding
      ON workflow_runs(binding_id, updated_at);
    CREATE INDEX IF NOT EXISTS idx_workflow_runs_updated
      ON workflow_runs(updated_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_workflow_runs_status_updated
      ON workflow_runs(status, updated_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_workflow_runs_version_updated
      ON workflow_runs(workflow_version_id, updated_at DESC, id DESC);

    -- One immutable evidence snapshot, identified by (round, segment).
    --
    -- round counts REPAIR and nothing else, so max_repair_rounds compares it alone.
    -- segment counts the successive evidence snapshots inside one repair round that a
    -- completed session action creates. The two are separate columns rather than one
    -- ordinal because they answer to different budgets: an arbitrary number of actions must
    -- never consume a repair round, and a repair must always restart the graph at Session.
    --
    -- The three continuation columns are all-or-nothing with a nonzero segment, enforced at
    -- the row boundary in store.ts. continuation_node_attempt_id deliberately names an
    -- attempt in the PARENT submission: that attempt ran against the parent evidence and its
    -- completion is what authorized downstream work against this one.
    CREATE TABLE IF NOT EXISTS workflow_submissions (
      id                   TEXT PRIMARY KEY,
      run_id               TEXT NOT NULL,
      round                INTEGER NOT NULL,
      segment              INTEGER NOT NULL DEFAULT 0,
      parent_submission_id TEXT,
      continuation_node_id TEXT,
      continuation_node_attempt_id TEXT,
      refinement_reason    TEXT,
      mode                 TEXT NOT NULL,
      trigger_source       TEXT NOT NULL,
      trigger_key          TEXT NOT NULL,
      evidence_group_key   TEXT NOT NULL DEFAULT '',
      staged_image_generation INTEGER NOT NULL DEFAULT 0,
      evidence_fingerprint TEXT NOT NULL,
      context_json         TEXT NOT NULL,
      evidence_json        TEXT NOT NULL,
      readiness_json       TEXT,
      pr_head_sha          TEXT,
      coderabbit_json      TEXT,
      status               TEXT NOT NULL,
      created_at           INTEGER NOT NULL,
      updated_at           INTEGER NOT NULL,
      completed_at         INTEGER
    );
    -- idx_workflow_submissions_segment is created by migrate(), NOT here. This block runs
    -- before migrate(), and on an upgraded database the CREATE TABLE above is a no-op - so
    -- an index over the segment column here would be built against a table that lacks the
    -- column yet, and every daemon start on an existing machine would fail to open the
    -- database. It lives beside its ALTER, which is the house rule for exactly this reason.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_submissions_trigger
      ON workflow_submissions(trigger_key);

    -- Retained on history expiry, released when the owning binding is reset.
    CREATE TABLE IF NOT EXISTS workflow_expired_review_owners (
      pr_key TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      started_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workflow_expired_submission_receipts (
      trigger_key TEXT PRIMARY KEY NOT NULL,
      binding_id TEXT NOT NULL REFERENCES workflow_bindings(id) ON DELETE CASCADE,
      expected_head_sha TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_expired_receipts_binding
      ON workflow_expired_submission_receipts(binding_id);

    CREATE TABLE IF NOT EXISTS workflow_repository_workloads (
      id TEXT PRIMARY KEY REFERENCES workflow_llm_calls(id) ON DELETE CASCADE,
      attempt_id TEXT NOT NULL REFERENCES workflow_node_attempts(id) ON DELETE CASCADE,
      digest TEXT NOT NULL, state TEXT NOT NULL, deadline INTEGER NOT NULL,
      cancellation_generation INTEGER NOT NULL DEFAULT 0, error_code TEXT, usage_json TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_repository_current_workload ON workflow_repository_workloads(attempt_id) WHERE state='running';
    CREATE TABLE IF NOT EXISTS workflow_repository_local_owners (
      workload_id TEXT PRIMARY KEY REFERENCES workflow_repository_workloads(id) ON DELETE CASCADE,
      group_pid INTEGER, group_identity TEXT, lease_id TEXT UNIQUE, lease_nonce TEXT,
      lease_cleanup_claimed INTEGER NOT NULL DEFAULT 0, lease_deleted INTEGER NOT NULL DEFAULT 0,
      home_path TEXT, home_dev TEXT, home_ino TEXT,
      CHECK ((group_pid IS NULL) = (group_identity IS NULL)),
      CHECK (group_pid > 1 AND length(group_identity) > 0),
      CHECK ((lease_id IS NULL) = (lease_nonce IS NULL)),
      CHECK ((home_path IS NULL) = (home_dev IS NULL) AND (home_path IS NULL) = (home_ino IS NULL))
    );
    CREATE TABLE IF NOT EXISTS workflow_repository_events (
      workload_id TEXT NOT NULL REFERENCES workflow_repository_workloads(id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL, event_id TEXT NOT NULL UNIQUE, hash TEXT NOT NULL,
      kind TEXT NOT NULL, received_at INTEGER NOT NULL, PRIMARY KEY(workload_id,sequence)
    );
    CREATE TABLE IF NOT EXISTS workflow_repository_queries (
      id INTEGER PRIMARY KEY AUTOINCREMENT, workload_id TEXT NOT NULL REFERENCES workflow_repository_workloads(id) ON DELETE CASCADE,
      operation_id TEXT NOT NULL UNIQUE, audit_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_repository_queries_workload ON workflow_repository_queries(workload_id,id);
    CREATE TABLE IF NOT EXISTS workflow_repository_handles (
      id TEXT PRIMARY KEY, operation_id TEXT NOT NULL REFERENCES workflow_repository_queries(operation_id) ON DELETE CASCADE,
      audit_index INTEGER NOT NULL CHECK(audit_index >= 0), UNIQUE(operation_id, audit_index)
    );
    CREATE TABLE IF NOT EXISTS workflow_repository_artifacts (
      digest TEXT PRIMARY KEY, locator TEXT NOT NULL UNIQUE, metadata_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('creating','ready','failed','cleanup_pending')),
      created_at INTEGER NOT NULL, verified_at INTEGER, verification_error TEXT, cleanup_requested_at INTEGER,
      cleanup_attempted_at INTEGER, cleanup_error TEXT
    );
    -- A superseded removal can outlive the newly published artifact for the same digest.
    CREATE TABLE IF NOT EXISTS workflow_repository_manifest_objects (
      digest TEXT PRIMARY KEY NOT NULL, object_hashes_json TEXT NOT NULL, published_device TEXT, published_inode TEXT
    );
    CREATE TABLE IF NOT EXISTS workflow_repository_digest_removals (
      id TEXT PRIMARY KEY NOT NULL, digest TEXT NOT NULL, device TEXT, inode TEXT, byte_count INTEGER NOT NULL,
      detached INTEGER NOT NULL DEFAULT 0, superseded INTEGER NOT NULL DEFAULT 0, cleanup_attempted_at INTEGER, cleanup_error TEXT,
      directory_removed INTEGER NOT NULL DEFAULT 0, receipt_inode TEXT, transit_guard TEXT,
      transit_revision INTEGER NOT NULL DEFAULT 0, rollback_nonce TEXT, rollback_phase TEXT NOT NULL DEFAULT 'reserved',
      rollback_entry TEXT NOT NULL DEFAULT 'previous', quarantined INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS workflow_repository_removal_files (
      removal_id TEXT PRIMARY KEY NOT NULL REFERENCES workflow_repository_digest_removals(id) ON DELETE CASCADE,
      inventory_json TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0, phase TEXT NOT NULL DEFAULT 'reserved' CHECK(phase IN ('reserved','moving','staged'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_repository_current_removal
      ON workflow_repository_digest_removals(digest) WHERE superseded=0;
    CREATE TABLE IF NOT EXISTS workflow_repository_snapshot_claims (
      submission_id TEXT PRIMARY KEY REFERENCES workflow_submissions(id) ON DELETE CASCADE,
      digest TEXT NOT NULL REFERENCES workflow_repository_artifacts(digest) ON DELETE RESTRICT,
      state TEXT NOT NULL CHECK(state IN ('provisional','active','release_pending','released')),
      created_at INTEGER NOT NULL, activated_at INTEGER, released_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_repository_claim_digest
      ON workflow_repository_snapshot_claims(digest,state);
    -- Cascaded submission deletion and explicit release share the same durable cleanup intent.
    CREATE TRIGGER IF NOT EXISTS repository_claim_removed AFTER DELETE ON workflow_repository_snapshot_claims
    WHEN NOT EXISTS (SELECT 1 FROM workflow_repository_snapshot_claims WHERE digest=OLD.digest AND state!='released')
    BEGIN
      UPDATE workflow_repository_artifacts SET state='cleanup_pending',
        cleanup_requested_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE digest=OLD.digest;
    END;
    CREATE TRIGGER IF NOT EXISTS repository_claim_released AFTER UPDATE OF state ON workflow_repository_snapshot_claims
    WHEN NEW.state='released' AND NOT EXISTS (
      SELECT 1 FROM workflow_repository_snapshot_claims WHERE digest=NEW.digest AND state!='released')
    BEGIN
      UPDATE workflow_repository_artifacts SET state='cleanup_pending',
        cleanup_requested_at=NEW.released_at WHERE digest=NEW.digest;
    END;
    CREATE TRIGGER IF NOT EXISTS repository_capture_failed AFTER UPDATE OF status ON workflow_submissions
    WHEN OLD.status IN ('capturing','waiting_for_evidence_readiness') AND NEW.status IN ('cancelled','failed')
      AND NOT EXISTS (SELECT 1 FROM workflow_runs WHERE id=NEW.run_id AND current_phase='evidence_reconciliation_error' AND NEW.status='failed')
    BEGIN
      UPDATE workflow_repository_snapshot_claims SET state='released', released_at=NEW.updated_at
        WHERE submission_id=NEW.id AND state='provisional';
    END;
    CREATE TRIGGER IF NOT EXISTS repository_activation_required BEFORE UPDATE OF status ON workflow_submissions
    WHEN OLD.status='capturing' AND NEW.status='running' AND EXISTS (
      SELECT 1 FROM workflow_repository_snapshot_claims c JOIN workflow_repository_artifacts a ON a.digest=c.digest
       WHERE c.submission_id=NEW.id AND (c.state!='active' OR a.state!='ready'))
    BEGIN SELECT RAISE(ABORT,'repository claim is not active'); END;

    -- Mutable, conversation-owned evidence remains separate from immutable submissions.
    -- Source roots and inline bodies are server-only. Child-supplied locators may enter the
    -- staged-evidence API, but never immutable context_json without capture and validation.
    CREATE TABLE IF NOT EXISTS workflow_evidence_owners (
      note_key              TEXT PRIMARY KEY,
      generation            INTEGER NOT NULL DEFAULT 0,
      all_generation        INTEGER NOT NULL DEFAULT 0,
      updated_at            INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workflow_evidence_scope_generations (
      note_key              TEXT NOT NULL,
      source_root           TEXT NOT NULL,
      generation            INTEGER NOT NULL,
      updated_at            INTEGER NOT NULL,
      PRIMARY KEY(note_key, source_root)
    );

    CREATE TABLE IF NOT EXISTS workflow_evidence_staging (
      id                    TEXT PRIMARY KEY,
      note_key              TEXT NOT NULL,
      client_item_id        TEXT NOT NULL,
      source_kind           TEXT NOT NULL,
      evidence_kind         TEXT NOT NULL DEFAULT 'image',
      source_root           TEXT NOT NULL,
      source_locator        TEXT NOT NULL,
      inline_content        TEXT,
      command_exit_code     INTEGER,
      episode_key           TEXT,
      display_name          TEXT NOT NULL,
      caption               TEXT NOT NULL,
      repository_scope      TEXT NOT NULL,
      mime_type             TEXT NOT NULL,
      bytes                 INTEGER NOT NULL,
      sha256                TEXT NOT NULL,
      generation            INTEGER NOT NULL,
      state                 TEXT NOT NULL,
      reserved_group_key    TEXT,
      created_at            INTEGER NOT NULL,
      updated_at            INTEGER NOT NULL,
      UNIQUE(note_key, client_item_id)
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_evidence_staging_owner
      ON workflow_evidence_staging(note_key, state, generation, created_at, id);
    CREATE INDEX IF NOT EXISTS idx_workflow_evidence_staging_reservation
      ON workflow_evidence_staging(reserved_group_key, state);

    CREATE TABLE IF NOT EXISTS workflow_evidence_coverage_staging (
      id                    TEXT PRIMARY KEY,
      note_key              TEXT NOT NULL,
      client_criterion_id   TEXT NOT NULL,
      criterion             TEXT NOT NULL,
      -- The canonical criterion the author cited, or NULL when it was never told one.
      criterion_id          TEXT,
      proof_class           TEXT NOT NULL,
      repository_scope      TEXT NOT NULL,
      source_root           TEXT NOT NULL,
      links_json            TEXT NOT NULL,
      episode_key           TEXT,
      generation            INTEGER NOT NULL,
      state                 TEXT NOT NULL,
      reserved_group_key    TEXT,
      created_at            INTEGER NOT NULL,
      updated_at            INTEGER NOT NULL,
      is_current            INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_evidence_coverage_staging_owner
      ON workflow_evidence_coverage_staging(note_key, state, generation, created_at, id);
    CREATE INDEX IF NOT EXISTS idx_workflow_evidence_coverage_staging_reservation
      ON workflow_evidence_coverage_staging(reserved_group_key, state);

    -- Conversation-owned retirement markers suppress ancestry without rewriting frozen history.
    CREATE TABLE IF NOT EXISTS workflow_evidence_coverage_retirements (
      note_key              TEXT NOT NULL,
      client_criterion_id   TEXT NOT NULL,
      generation            INTEGER NOT NULL,
      source_roots_json     TEXT,
      PRIMARY KEY(note_key, client_criterion_id, generation)
    );

    CREATE TABLE IF NOT EXISTS workflow_evidence_reservations (
      staging_id            TEXT NOT NULL,
      submission_id         TEXT NOT NULL,
      ordinal               INTEGER NOT NULL,
      created_at            INTEGER NOT NULL,
      PRIMARY KEY(staging_id, submission_id),
      UNIQUE(submission_id, ordinal)
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_evidence_reservations_submission
      ON workflow_evidence_reservations(submission_id, ordinal);

    CREATE TABLE IF NOT EXISTS workflow_submission_images (
      id                    TEXT PRIMARY KEY,
      submission_id         TEXT NOT NULL,
      staging_id            TEXT NOT NULL,
      ordinal               INTEGER NOT NULL,
      display_name          TEXT NOT NULL,
      caption               TEXT NOT NULL,
      repository_scope      TEXT NOT NULL,
      mime_type             TEXT NOT NULL,
      bytes                 INTEGER NOT NULL,
      sha256                TEXT NOT NULL,
      storage_relative_path TEXT NOT NULL,
      availability          TEXT NOT NULL,
      pruned_at             INTEGER,
      -- Carry-forward provenance. NULL on every row this submission captured itself.
      inherited_from_submission_id TEXT,
      origin_round                 INTEGER,
      origin_repository_fingerprint TEXT,
      created_at            INTEGER NOT NULL,
      UNIQUE(submission_id, ordinal),
      UNIQUE(submission_id, staging_id)
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_submission_images_submission
      ON workflow_submission_images(submission_id, ordinal);
    CREATE INDEX IF NOT EXISTS idx_workflow_submission_images_availability
      ON workflow_submission_images(availability, created_at, id);

    CREATE TABLE IF NOT EXISTS workflow_submission_evidence_coverage (
      submission_id         TEXT NOT NULL,
      staging_id            TEXT NOT NULL,
      client_criterion_id   TEXT NOT NULL,
      criterion             TEXT NOT NULL,
      -- The canonical criterion the author cited, frozen with the rest of the claim.
      criterion_id          TEXT,
      proof_class           TEXT NOT NULL,
      repository_scope      TEXT NOT NULL,
      links_json            TEXT NOT NULL,
      -- Carry-forward provenance. NULL on every claim its own author declared here.
      inherited_from_submission_id TEXT,
      generation            INTEGER NOT NULL,
      created_at            INTEGER NOT NULL,
      updated_at            INTEGER NOT NULL,
      PRIMARY KEY(submission_id, client_criterion_id)
    );
    -- Retention's orphaned-staging sweep and coverage-retirement cleanup look rows up by
    -- staging_id. Without this index each lookup scans the table, and a sweep over a few
    -- thousand staging rows took over ten seconds on the event loop.
    CREATE INDEX IF NOT EXISTS idx_workflow_submission_evidence_coverage_staging
      ON workflow_submission_evidence_coverage(staging_id);

    ${CREATE_SUBMISSION_TEXT_ARTIFACTS}

    -- A database-first cleanup ledger makes every body deletion retryable after a crash.
    CREATE TABLE IF NOT EXISTS workflow_image_cleanup (
      id                    TEXT PRIMARY KEY,
      storage_relative_path TEXT NOT NULL UNIQUE,
      trash_relative_path   TEXT,
      state                 TEXT NOT NULL,
      created_at            INTEGER NOT NULL,
      updated_at            INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_image_cleanup_state
      ON workflow_image_cleanup(state, created_at, id);

    CREATE TABLE IF NOT EXISTS workflow_node_attempts (
      id                    TEXT PRIMARY KEY,
      submission_id         TEXT NOT NULL,
      node_id               TEXT NOT NULL,
      attempt               INTEGER NOT NULL,
      state                 TEXT NOT NULL,
      persona_snapshot_json TEXT,
      -- The action this attempt executes, frozen from the run's immutable version. Its own
      -- column rather than a reuse of persona_snapshot_json: every reader of that column
      -- treats the record as something that produces a verdict, and an action produces none.
      session_action_snapshot_json TEXT,
      -- Exact run-scoped feedback this Persona attempt claimed. NULL for every non-Persona
      -- attempt and for a Persona that started while no directive was active.
      operator_directive_json TEXT,
      -- Same-submission Check outcomes frozen when a Persona first became runnable.
      check_evidence_json     TEXT,
      review_input_json       TEXT,
      review_rejections_json  TEXT,
      -- The Command slot this attempt RESERVED an execution of, or NULL for every attempt
      -- that never reached one. It is the durable claim on a Command's per-run budget, and
      -- it is a slot rather than a flag because the budget belongs to the Command: two check
      -- nodes naming the same slot spend one shared allowance, so the count has to be
      -- answerable without knowing which node asked.
      check_run_slot          TEXT,
      runner_id             TEXT,
      model_id              TEXT,
      verdict_json          TEXT,
      output_json           TEXT,
      retry_at              INTEGER,
      input_fingerprint     TEXT NOT NULL,
      error                 TEXT,
      created_at            INTEGER NOT NULL,
      updated_at            INTEGER NOT NULL,
      started_at            INTEGER,
      finished_at           INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_node_attempts_identity
      ON workflow_node_attempts(submission_id, node_id, attempt);
    CREATE INDEX IF NOT EXISTS idx_workflow_node_attempts_state
      ON workflow_node_attempts(state, retry_at);

    -- Attempt-owned retained Command bodies. Bodies live under the daemon state directory;
    -- this table is the durable identity, integrity and lifecycle authority.
    CREATE TABLE IF NOT EXISTS workflow_command_artifact_reservations (
      attempt_id      TEXT PRIMARY KEY,
      run_id          TEXT NOT NULL,
      reserved_bytes  INTEGER NOT NULL,
      retained_bytes  INTEGER NOT NULL DEFAULT 0,
      state           TEXT NOT NULL,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_command_artifact_reservations_run
      ON workflow_command_artifact_reservations(run_id, state);

    CREATE TABLE IF NOT EXISTS workflow_command_artifacts (
      id                 TEXT PRIMARY KEY,
      run_id             TEXT NOT NULL,
      submission_id      TEXT NOT NULL,
      attempt_id         TEXT NOT NULL,
      kind               TEXT NOT NULL,
      retained_bytes     INTEGER NOT NULL,
      observed_bytes     INTEGER NOT NULL,
      dropped_bytes      INTEGER NOT NULL,
      sha256             TEXT,
      capture_state      TEXT NOT NULL,
      availability       TEXT NOT NULL,
      unavailable_reason TEXT,
      storage_key        TEXT,
      created_at         INTEGER NOT NULL,
      finalized_at       INTEGER,
      pruned_at          INTEGER,
      UNIQUE(attempt_id, kind)
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_command_artifacts_run
      ON workflow_command_artifacts(run_id, availability, created_at, id);
    CREATE INDEX IF NOT EXISTS idx_workflow_command_artifacts_attempt
      ON workflow_command_artifacts(attempt_id, kind);

    CREATE TABLE IF NOT EXISTS workflow_edge_receipts (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      submission_id     TEXT NOT NULL,
      edge_id            TEXT NOT NULL,
      source_attempt_id  TEXT NOT NULL,
      payload_json       TEXT NOT NULL,
      created_at         INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_edge_receipts_identity
      ON workflow_edge_receipts(submission_id, edge_id, source_attempt_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_edge_receipts_edge
      ON workflow_edge_receipts(submission_id, edge_id);

    CREATE TABLE IF NOT EXISTS workflow_deliveries (
      id             TEXT PRIMARY KEY,
      run_id         TEXT NOT NULL,
      submission_id  TEXT NOT NULL,
      kind           TEXT NOT NULL,
      -- The node attempt that owns this packet, for 'session_action' only. NULL for every
      -- other kind, including every historical pr_handoff row, and required for an action -
      -- both enforced at the row boundary in store.ts. Two action nodes in one submission
      -- could legitimately render the same payload, so (submission_id, kind, payload_sha256)
      -- alone would deduplicate two genuinely distinct packets into one.
      node_attempt_id TEXT,
      session_id     TEXT NOT NULL,
      note_key       TEXT NOT NULL,
      payload        TEXT NOT NULL,
      payload_sha256 TEXT NOT NULL,
      state          TEXT NOT NULL,
      error          TEXT,
      created_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL,
      delivered_at   INTEGER,
      payload_pruned_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_deliveries_identity
      ON workflow_deliveries(submission_id, kind, payload_sha256);
    CREATE INDEX IF NOT EXISTS idx_workflow_deliveries_run
      ON workflow_deliveries(run_id, created_at);
    -- The two node_attempt_id indexes are created by migrate() beside their ALTER, for the
    -- reason spelled out on workflow_submissions above.

    CREATE TABLE IF NOT EXISTS workflow_delivery_turns (
      id                TEXT PRIMARY KEY,
      delivery_id       TEXT NOT NULL REFERENCES workflow_deliveries(id) ON DELETE CASCADE,
      transcript_path   TEXT,
      note_key          TEXT NOT NULL,
      fingerprint       TEXT NOT NULL,
      delivered_at      INTEGER NOT NULL,
      transcript_offset INTEGER,
      contested         INTEGER NOT NULL,
      message_id        TEXT,
      discarded_at      INTEGER,
      message_ts        INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_delivery_turns_key ON workflow_delivery_turns(note_key);
    CREATE INDEX IF NOT EXISTS idx_workflow_delivery_turns_delivery ON workflow_delivery_turns(delivery_id);

    CREATE TABLE IF NOT EXISTS workflow_llm_calls (
      id               TEXT PRIMARY KEY,
      run_id           TEXT NOT NULL,
      submission_id    TEXT NOT NULL,
      node_attempt_id  TEXT,
      purpose          TEXT NOT NULL,
      runner_id        TEXT NOT NULL,
      model_id         TEXT NOT NULL,
      attempt          INTEGER NOT NULL,
      state            TEXT NOT NULL,
      started_at       INTEGER NOT NULL,
      finished_at      INTEGER,
      duration_ms      INTEGER,
      input_bytes      INTEGER NOT NULL DEFAULT 0,
      output_bytes     INTEGER NOT NULL DEFAULT 0,
      cost_usd         REAL,
      error_code       TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_llm_calls_run
      ON workflow_llm_calls(run_id, started_at);
    CREATE INDEX IF NOT EXISTS idx_workflow_llm_calls_submission
      ON workflow_llm_calls(submission_id, purpose);

    CREATE TABLE IF NOT EXISTS workflow_events (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id     TEXT,
      run_id       TEXT NOT NULL,
      ts           INTEGER NOT NULL,
      event_kind   TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_events_run
      ON workflow_events(run_id, id);
    -- Reconciliation needs only the latest reattachment or fresh round, even on a long run.
    CREATE INDEX IF NOT EXISTS idx_workflow_events_reattachment_boundary
      ON workflow_events(run_id, id) WHERE event_kind IN ('binding_reattached','submission_created','inspector_persona_bypass_used');
    -- The fleet-wide read: the newest events OF ONE KIND, across every run. The run index
    -- above cannot serve it - it is ordered by run first - so the test_evidence_audit
    -- aggregate would otherwise scan the busiest table this subsystem writes on every poll.
    CREATE INDEX IF NOT EXISTS idx_workflow_events_kind
      ON workflow_events(event_kind, id);

    CREATE TABLE IF NOT EXISTS workflow_submission_readiness_overrides (
      id             TEXT PRIMARY KEY,
      submission_id  TEXT NOT NULL,
      request_id     TEXT NOT NULL UNIQUE,
      actor          TEXT NOT NULL,
      reason         TEXT NOT NULL,
      acknowledged_risk INTEGER NOT NULL CHECK (acknowledged_risk IN (0, 1)),
      created_at     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_readiness_overrides_submission
      ON workflow_submission_readiness_overrides(submission_id, created_at);

    -- One external orchestrator's durable claim on exactly one Workflow binding.
    --
    -- source_key is the PRIMARY KEY because it is the idempotency key: a caller that lost
    -- our response, or that retried after a daemon restart, derives the same key and gets
    -- the same binding back instead of creating a second one. binding_id is UNIQUE because
    -- a binding has at most one owner, so two orchestrators cannot both believe they
    -- started the same review.
    --
    -- source_id is stored separately and is display identity only. Nothing parses the
    -- opaque source_key back into ids; that spelling is internal and may change.
    --
    -- Every column is NOT NULL: SQLite treats NULLs as distinct inside a unique index, so a
    -- nullable half would let the row multiply on retry rather than collide. source_key says
    -- NOT NULL explicitly even though it is the primary key, because on a non-STRICT rowid
    -- table SQLite does NOT imply it - a long-standing compatibility quirk - so PRIMARY KEY
    -- alone would admit several NULL keys and lose the one-claim-per-source identity.
    CREATE TABLE IF NOT EXISTS workflow_binding_claims (
      source_key  TEXT NOT NULL PRIMARY KEY,
      source_kind TEXT NOT NULL,
      source_id   TEXT NOT NULL,
      binding_id  TEXT NOT NULL,
      created_at  INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_binding_claims_binding
      ON workflow_binding_claims(binding_id);

    -- The durable owner of a pooled worktree a Workflow check is holding.
    --
    -- Not workflow_node_attempts.output_json, which holds the final CheckOutcome and
    -- nothing else. A lease is a RESOURCE, and a resource outlives the row that asked for
    -- it: a daemon killed mid-check has to be able to find the tree it was holding, prove
    -- it is still ours, and hand it back - long after attempt retention would have removed
    -- the attempt itself.
    --
    -- NO FOREIGN KEY to workflow_node_attempts, deliberately, and it must stay that way.
    -- PRAGMA foreign_keys = ON is set above, so a REFERENCES clause here would be
    -- ENFORCED, and both enforcement modes are wrong: ON DELETE CASCADE would delete this
    -- row when retention removes the attempt, destroying the only record of a tree that is
    -- still held; RESTRICT would make retention fail outright on a leaked lease. The
    -- requirement is precisely that this table outlives both. The ensemble family and
    -- task_source_sync declare foreign keys; these leases deliberately do not.
    --
    -- submission_id and node_id are CARRIED rather than joined for, for the same reason.
    -- Before a check node may retry, it has to answer "does this node still own an
    -- unresolved lease?" - because a retry is a NEW attempt id, so it carries a new holder
    -- token and would happily lease a DIFFERENT tree while the first group may still be
    -- writing into the original. There is no natural collision to rely on. A join through
    -- workflow_node_attempts would answer that correctly right up until the moment it
    -- matters, which is exactly when retention has deleted the attempt.
    --
    -- Every column is NOT NULL, and attempt_id says so explicitly even though it is the
    -- primary key: on a non-STRICT rowid table SQLite does NOT imply it (a long-standing
    -- compatibility quirk), so PRIMARY KEY alone would admit several NULL keys - see
    -- workflow_binding_claims above.
    --
    -- supervisor_pid = 0 and supervisor_start_ticks = '' are SENTINELS meaning "the gate
    -- was never released", and that state is load-bearing rather than filler. A row
    -- carrying the sentinel is positive proof that branch code never started, which is the
    -- one thing that distinguishes a crash between spawn and persist from a process group
    -- that is still alive - and only the first of those may have its tree returned on
    -- ownership alone. Do NOT "clean these up" into nullable columns: a NULL is
    -- indistinguishable from a row written by a build that did not set the column, and the
    -- distinction is what authorises a destructive return.
    --
    -- cleanup_state is the lease's own lifecycle: 'held' -> 'returning' -> 'returned', plus
    -- the terminal 'lost'. A failed return moves to 'returning' and STAYS there; it must
    -- never delete the row, release its reaper pin, or permit a second lease for the same
    -- attempt. 'lost' is the holder-mismatch terminal: the path is held by a token that is
    -- not ours, so no return is issued, the row is kept for audit, and the pin IS dropped
    -- (see check-lease.ts for why those two are compatible).
    CREATE TABLE IF NOT EXISTS workflow_check_leases (
      attempt_id             TEXT    NOT NULL PRIMARY KEY,
      submission_id          TEXT    NOT NULL,
      node_id                TEXT    NOT NULL,
      repo_root              TEXT    NOT NULL,
      lease_path             TEXT    NOT NULL,
      holder_token           TEXT    NOT NULL,
      cleanup_state          TEXT    NOT NULL,
      supervisor_pid         INTEGER NOT NULL,
      supervisor_start_ticks TEXT    NOT NULL,
      -- WHICH provider handed this tree over, and therefore which one must take it back.
      -- Read from the row on every release and NEVER re-probed from the current machine:
      -- that is the entire reason the column exists. A tree taken from the pool has to go
      -- back to the pool after the operator uninstalls treehouse, and a plain git worktree
      -- must never be handed to "treehouse return" because the binary reappeared.
      --
      -- NOT NULL DEFAULT 'treehouse', which is historically ACCURATE rather than merely
      -- convenient - see the migration in migrate(), and the warning about nullable columns
      -- a few lines above, which this default is what keeps clear of.
      provider               TEXT    NOT NULL DEFAULT 'treehouse',
      -- Opaque native allocator identity. NULL on every historical provider row.
      lease_id                TEXT,
      -- The "<dev>:<ino>" a disposable Git check tree had when it was created. The repair of
      -- a tree whose removal was interrupted deletes nothing whose identity differs. NULL on
      -- every other provider, and on Git rows written before the column existed.
      tree_identity           TEXT,
      -- The name of that tree's registration under the repository's worktrees directory, read
      -- from its .git file when it was created, so a repair finds it without scanning the rest.
      tree_registration       TEXT,
      -- That registration's dev:ino when it was created, so a retry removes only that very
      -- directory and never one that has come to stand at its name.
      tree_registration_identity TEXT,
      -- What a person must do before this lease can settle, when a hand-back was refused for
      -- a reason no later pass resolves on its own. NULL whenever no one is needed.
      attention               TEXT,
      -- 1 once a pre-identity path was seen without its .git, or with nothing there: git's
      -- removal is barred for it until the lease settles. Never shown to anyone.
      guarded                 INTEGER NOT NULL DEFAULT 0,
      created_at             INTEGER NOT NULL,
      updated_at             INTEGER NOT NULL
    );
    -- UNIQUE over LIVE rows only. Two attempts believing they hold the same tree is the
    -- corruption this whole subsystem exists to prevent, so it fails at the insert - but
    -- the uniqueness has to be scoped to the states that mean "we are holding it", because
    -- terminal rows are retained for audit and the pool hands the SAME slot out again and
    -- again. Unscoped, the second check to ever use pool slot 3 would fail its insert
    -- against slot 3's retained 'returned' row, and would keep failing forever. This is the
    -- same seam that keeps the reaper's checkLeasePaths honest: retaining a row for audit
    -- and treating the table as a live index are different jobs, and the state filter is
    -- what makes both claims true at once. Write it as the WHERE, not as a convention.
    --
    -- Do not "restore" the unscoped index this was written as. The failure is not
    -- hypothetical and it is not recoverable: it strands a pool slot for every future run.
    -- Proven by "a pool slot can be leased again after an earlier lease of it went terminal"
    -- in test/workflow-check-lease.test.ts, which fails with UNIQUE constraint failed the
    -- moment the WHERE is removed.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_check_leases_path
      ON workflow_check_leases(lease_path) WHERE cleanup_state IN ('held', 'returning');
    CREATE INDEX IF NOT EXISTS idx_workflow_check_leases_node
      ON workflow_check_leases(submission_id, node_id);

    -- What each task source has already filed, and will never file again.
    --
    -- Its OWN table rather than de-duplicating against the three columns on tasks, and
    -- this is the load-bearing decision of the whole feature:
    --
    --   A TASK YOU DELETED MUST STAY DELETED. Dedupe against tasks means deleting a
    --   swept task makes it un-seen, so the next sweep files it again - the source
    --   becomes impossible to say no to, and the delete button becomes a snooze button
    --   that does not even snooze.
    --
    -- So a row here OUTLIVES the task it produced, and holds no reference to one: there
    -- is nothing to join on, which is what stops the next reader from re-introducing the
    -- bug. Re-filing an item you deleted is a deliberate act - "Forget seen items" on the
    -- source, which clears its rows.
    --
    -- Both key columns are NOT NULL, which the ON CONFLICT depends on: SQLite treats
    -- NULLs as DISTINCT inside a unique index, so a nullable half would make the upsert
    -- silently become an insert and the row would multiply on every sweep.
    CREATE TABLE IF NOT EXISTS task_source_seen (
      source_id   TEXT NOT NULL,   -- TaskSourceInstance.id
      external_id TEXT NOT NULL,   -- stable id in the EXTERNAL system, e.g. owner/repo#123
      url         TEXT,            -- deep link, kept for provenance; never matched on
      seen_at     INTEGER NOT NULL,
      PRIMARY KEY (source_id, external_id)
    );

    -- Task-linked content history, separate from deletion suppression in task_source_seen.
    CREATE TABLE IF NOT EXISTS task_source_sync (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      source_id TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_source_sync_source ON task_source_sync(source_id);

    -- One owed write-back to an external item: a comment to post, an issue to close.
    --
    -- A LEDGER rather than a listener, and three facts force that. The two places a
    -- write-back is observed - a pull request first linked to a task, and a task
    -- completing - are synchronous and on hot paths that are documented "listeners must
    -- not throw", so neither can await a subprocess. An external write fails routinely
    -- (gh signed out, the VPN down, Jira 503) and a signal that fires once and is lost
    -- is a link that silently never appears. And a completion is REVERSIBLE:
    -- settleIfEpisodeFinished concludes a task on an idle agent and reopenIfWorkResumed
    -- puts it back, so a resolve has to wait out a settle window and re-check.
    --
    -- A row OUTLIVES the task that caused it, and holds no reference to one: payload is
    -- a snapshot, so the PR-LINKED comment still delivers what was true when it was
    -- observed even if the task was deleted in between. Same stance as task_source_seen
    -- above, for a different reason - there it is "a task you deleted stays deleted", here
    -- it is "a fact you observed stays true". task_id is provenance, never joined on.
    --
    -- The rows that assert the task FINISHED are deliberately not covered by that, and the
    -- asymmetry is the point. "A pull request opened for this" stays true whatever became
    -- of the task; "this finished" can stop being true, because a completion inferred from
    -- an idle agent is reversible. So BOTH the completion comment and the resolve wait out
    -- a settle window and are re-checked against the live task, and both are cancelled if
    -- it was reopened, rescheduled or deleted. A public "finished" on somebody's tracker is
    -- no easier to walk back than a closed issue. See recheck() in
    -- task-sources/writeback.ts.
    CREATE TABLE IF NOT EXISTS task_source_writeback (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id    TEXT NOT NULL,      -- TaskSourceInstance.id
      external_id  TEXT NOT NULL,      -- the item upstream, e.g. owner/repo#123 or MC-431
      signal       TEXT NOT NULL,      -- pr-opened | task-completed
      action       TEXT NOT NULL,      -- annotate | resolve
      -- What makes this delivery ONE delivery: the pull request url for pr-opened, and the
      -- task id PLUS its completedAt for task-completed. The instant is load-bearing rather
      -- than decoration. A completion inferred from an idle agent can be reversed by
      -- reopenIfWorkResumed, and the task then completes again for real. Keyed on the task id
      -- alone, that second, GENUINE completion collides with the first cycle's row - whatever
      -- state it reached - and ON CONFLICT DO NOTHING discards it in silence, so the issue is
      -- never resolved at all. Keyed with the instant, each completion cycle is its own
      -- delivery, while a repeated observation of the SAME completion still dedupes to
      -- nothing. NOT NULL and never empty, because SQLite treats NULLs as DISTINCT inside a
      -- unique index, and a nullable half would let the same comment be enqueued twice.
      dedupe_key   TEXT NOT NULL,
      task_id      TEXT,               -- provenance only; never joined on
      payload      TEXT NOT NULL,      -- the WritebackNotice, as JSON
      state        TEXT NOT NULL,      -- pending | delivered | failed | unknown | cancelled
      attempts     INTEGER NOT NULL DEFAULT 0,
      next_at      INTEGER NOT NULL,   -- earliest attempt; the settle window lives here
      last_error   TEXT,
      last_detail  TEXT,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL
    );
    -- The idempotency guarantee, and what makes a restart, a re-observed pull request and a
    -- repeated poller tick all cost nothing: enqueue is INSERT ... ON CONFLICT DO NOTHING,
    -- so a second observation of the same fact is the normal case rather than an error.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_writeback_identity
      ON task_source_writeback(source_id, external_id, signal, action, dedupe_key);
    CREATE INDEX IF NOT EXISTS idx_writeback_due ON task_source_writeback(state, next_at);

    -- API-equivalent estimates and token usage, one row per source event or export window.
    --
    -- Its OWN table rather than a new kind in session_events, and the reason is written
    -- down at logEvent below: that table has exactly one writer, and hooksEverSeen asks
    -- "any row for this session?" - not "any row of a hook kind". A second writer would
    -- make every session it touched claim hooks it never emitted, which is the
    -- installation fact the work queue gates on. Non-hook records need their own
    -- tables for exactly this reason.
    --
    -- Keyed on note_key, never on session_id: a session id is synthetic (tty+pid+start)
    -- and re-mints on every restart, while this record is meant to outlive the session
    -- that made it. OTel's session.id attribute IS the agent session id, which is what
    -- noteKeyFor already prefers.
    CREATE TABLE IF NOT EXISTS usage_ledger (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      note_key      TEXT NOT NULL,           -- agentSessionId (OTel session.id)
      session_id    TEXT,                    -- provenance only; never joined on
      otel_session_id TEXT,                  -- automation's OTel identity when it differs from its turn key
      agent         TEXT NOT NULL DEFAULT 'claude',
      -- Both NOT NULL with an empty-string "unknown", and that is load-bearing rather
      -- than tidiness: SQLite treats NULLs as DISTINCT inside a UNIQUE index, so a
      -- nullable model_id would make the ON CONFLICT below never fire for a datapoint
      -- that carried no model attribute - every retry of that export would insert a new
      -- row and the total would climb on its own. The writer coalesces; nothing stores null.
      model_id      TEXT NOT NULL DEFAULT '',  -- raw, e.g. claude-opus-4-8[1m]
      query_source  TEXT NOT NULL DEFAULT '',  -- main | subagent | auxiliary
      -- The datapoint's dedup identity, as TEXT. timeUnixNano is ~1.78e18, well past
      -- Number.MAX_SAFE_INTEGER (9.007e15), so parsing it as a JS number would silently
      -- collide adjacent windows. Holds timeUnixNano for a delta datapoint (each export
      -- is a distinct window, and the rows accumulate) and startTimeUnixNano for a
      -- cumulative one (the series has one fixed start, so every export replaces the same
      -- row with the newer running total). SUM over rows is correct in both cases.
      window_end_ns TEXT NOT NULL,
      ts            INTEGER NOT NULL,        -- window end in epoch ms, for range queries
      -- Who the spend belongs to: 'session' for work a human asked a card to do,
      -- 'automation' for a headless run one of the autonomous loops made on its own.
      --
      -- A column rather than a prefix test on note_key, because four separate aggregate
      -- queries need the distinction and 'note_key LIKE ''foreman:%'' OR ...' repeated in
      -- each is a convention enforced nowhere - the fifth query would silently omit a role.
      -- The DEFAULT is what makes the migration correct on an existing database: every row
      -- written before this column existed came from a session's OTel or rollout stream.
      --
      -- Automation stores its per-turn spend key in window_end_ns for idempotent delivery.
      -- A resumed Claude turn keeps its original OTel identity in otel_session_id.
      spend_kind    TEXT NOT NULL DEFAULT 'session',
      -- Which ingest wrote the row: 'otel' | 'driver' | 'rollout' | 'report' | 'conductor'.
      -- See the addColumn in migrate() for why this cannot be derived from the columns
      -- beside it, and why '' (the upgrade default) means "predates the column" and nothing
      -- else. APPEND-ONLY - see the persisted-identifier contract.
      --
      -- 'conductor' is the one writer whose subject is not this app: an observed external
      -- pipeline engine, whose per-feature totals are automation spend under nobody's card.
      -- It deliberately has NO backfill arm in migrate(), because the arm above it already
      -- claims every legacy automation row for 'report' and a second claim on the same rows
      -- would relabel history that 'report' did write.
      writer        TEXT NOT NULL DEFAULT '',
      cost_usd      REAL NOT NULL DEFAULT 0,
      cost_basis    TEXT NOT NULL DEFAULT 'reported',
      cost_known    INTEGER NOT NULL DEFAULT 1,
      pricing_version TEXT NOT NULL DEFAULT '',
      input         INTEGER NOT NULL DEFAULT 0,
      output        INTEGER NOT NULL DEFAULT 0,
      reasoning_output INTEGER NOT NULL DEFAULT 0,
      cache_read    INTEGER NOT NULL DEFAULT 0,
      cache_write   INTEGER NOT NULL DEFAULT 0,
      UNIQUE(note_key, model_id, query_source, window_end_ns)
    );
    CREATE INDEX IF NOT EXISTS idx_ledger_key ON usage_ledger(note_key, ts);
    CREATE INDEX IF NOT EXISTS idx_ledger_ts  ON usage_ledger(ts);
    -- The index on spend_kind is NOT here: this block runs before migrate() adds that
    -- column, so an existing database would fail to open on a CREATE naming it. See the
    -- addColumn beside it.

    -- Conversation checkpoints survive driver replacement and ledger retention. The ledger
    -- rows and checkpoint advance in one transaction, never in the adapter's event pump.
    CREATE TABLE IF NOT EXISTS driver_usage_snapshots (
      note_key TEXT PRIMARY KEY,
      snapshot_json TEXT NOT NULL,
      baseline_gap_turn_id TEXT,
      unpriced_baseline_models_json TEXT NOT NULL DEFAULT '[]',
      updated_at INTEGER NOT NULL
    );

    -- Durable byte cursors for harness-owned append-only usage sources. The event rows
    -- and cursor move in one transaction, so a crash can replay but cannot skip usage.
    CREATE TABLE IF NOT EXISTS usage_sources (
      source_key   TEXT PRIMARY KEY,
      agent        TEXT NOT NULL,
      offset       INTEGER NOT NULL,
      model_id     TEXT NOT NULL DEFAULT '',
      discard_partial INTEGER NOT NULL DEFAULT 0,
      file_id      TEXT NOT NULL DEFAULT '',
      updated_at   INTEGER NOT NULL
    );

    -- The last skills generation each session was told about. Durable on purpose:
    -- held in memory, a daemon restart would forget every ack while the generation
    -- stayed put, and the next idle moment would type /reload-skills into every
    -- claude on the machine at once.
    CREATE TABLE IF NOT EXISTS skills_acks (
      note_key   TEXT PRIMARY KEY,   -- noteKeyFor(s), same key as session_notes
      generation INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    -- Sessions the daemon RUNS rather than finds: one row per embedded (SDK-runtime)
    -- session. Live sessions are otherwise never persisted because the OS can rebuild
    -- them, but not these: terminal discovery deliberately excludes daemon-owned
    -- subprocesses. Without this row a daemon restart loses the session, its harness-native
    -- thread id (the only way to resume the conversation), and any task bound to it.
    --
    -- The id is the supervisor's own sdk:<uuid>, which is why it is durable: it is the
    -- registry's map key AND this primary key, so a restored row registers the same card
    -- rather than a second one. agent_session_id is nullable because it does not exist
    -- until the harness mints it - that is the driver bound event, and a row written before
    -- it lands is a session that was starting when the daemon died.
    --
    -- Ordinary table with no REFERENCES clause (unlike the ensemble family and
    -- task_source_sync) and no index: the only reads are by primary key and the
    -- whole-table restore sweep, which runs once at startup over the embedded-session ledger.
    -- Runtime handoff reservations outlive either session. No cascading foreign keys:
    -- removal must not erase the guard protecting an uncertain external launch.
    CREATE TABLE IF NOT EXISTS session_runtime_transfers (
      id TEXT PRIMARY KEY NOT NULL,
      revision INTEGER NOT NULL,
      source_session_id TEXT NOT NULL,
      note_key TEXT NOT NULL,
      task_id TEXT,
      state TEXT NOT NULL,
      reason TEXT NOT NULL,
      successor_session_id TEXT,
      facts_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_transfer_conversation
      ON session_runtime_transfers(note_key) WHERE state NOT IN ('adopted', 'aborted', 'failed');
    CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_transfer_source
      ON session_runtime_transfers(source_session_id) WHERE state NOT IN ('adopted', 'aborted', 'failed');
    CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_transfer_task
      ON session_runtime_transfers(task_id) WHERE task_id IS NOT NULL AND state NOT IN ('adopted', 'aborted', 'failed');

    CREATE TABLE IF NOT EXISTS sdk_child_lifetimes (
      id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, driver_instance TEXT NOT NULL, daemon_instance TEXT NOT NULL,
      pid INTEGER NOT NULL, birth TEXT, closed INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_sdk_child_lifetimes_session ON sdk_child_lifetimes(session_id);
    CREATE TABLE IF NOT EXISTS sdk_sessions (
      id                TEXT PRIMARY KEY NOT NULL,
      agent             TEXT NOT NULL,
      agent_session_id  TEXT,
      cwd               TEXT NOT NULL,
      task_id           TEXT,
      model             TEXT,
      effort            TEXT,
      advisor_model     TEXT,
      permission_mode   TEXT,
      status            TEXT NOT NULL,
      -- Independent of lifecycle status: a suspended driver may owe a continuation turn.
      turn_in_progress  INTEGER NOT NULL DEFAULT 0,
      -- The name a PERSON gave this session, and only that. NULL is not "unnamed" - it means
      -- nobody has renamed this card, so its name is still derived (see restoredName: the
      -- bound task's title, else the cwd basename, else the id). The distinction is the whole
      -- point of the column rather than caching the launch name here: a dispatch's title is
      -- refined by an async model call afterwards, so a persisted launch name would make a
      -- restart revert every card to its pre-refinement guess. A rename outranks both.
      display_name      TEXT,
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL,
      extra_dirs_json   TEXT
    );

    -- Human turns the daemon still owns. Unlike a harness's internal queue, rows here have
    -- not been accepted by Claude or Codex and can therefore be recalled into the composer.
    -- note_key follows session notes and work queues so a transient pane replacement does
    -- not strand the outbox. A claimed row remains durable until delivery is acknowledged.
    CREATE TABLE IF NOT EXISTS pending_turns (
      id          TEXT PRIMARY KEY NOT NULL,
      note_key    TEXT NOT NULL,
      seq         INTEGER NOT NULL,
      text        TEXT NOT NULL,
      state       TEXT NOT NULL,
      revision    INTEGER NOT NULL DEFAULT 0,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL,
      claimed_at  INTEGER,
      last_error  TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_turns_order
      ON pending_turns(note_key, seq);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_turns_sending
      ON pending_turns(note_key) WHERE state = 'sending';

    CREATE TABLE IF NOT EXISTS operator_request_deliveries (
      request_id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT NOT NULL,
      resident_run_id TEXT,
      channel TEXT NOT NULL CHECK(channel IN ('voice', 'typed')),
      delivered_at INTEGER NOT NULL,
      caller_identity TEXT,
      answer_policy TEXT,
      receipt TEXT UNIQUE,
      reply_kind TEXT,
      scan_file TEXT,
      scan_offset INTEGER,
      staged_at INTEGER,
      final_record_id TEXT,
      UNIQUE(caller_identity, final_record_id)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS spoken_outbox_ids (
      turn_id TEXT PRIMARY KEY NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS spoken_turn_review_waits (
      review_id TEXT NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
      turn_id TEXT NOT NULL REFERENCES pending_turns(id) ON DELETE CASCADE,
      PRIMARY KEY (review_id, turn_id)
    );
    CREATE INDEX IF NOT EXISTS idx_spoken_turn_review_waits_turn ON spoken_turn_review_waits(turn_id);

    CREATE TABLE IF NOT EXISTS foreman_queues (
      note_key        TEXT PRIMARY KEY,   -- noteKeyFor(s) = agentSessionId ?? synthetic id
      cwd             TEXT,               -- + branch: the re-attach hint when the key dies
      branch          TEXT,
      wrapup_asked_at INTEGER,            -- the drain ask fires exactly once
      wrapup_answer   TEXT,
      prompted_goal   TEXT,               -- historical intent guard for upgrade bootstrap
      prompted_evidence TEXT,             -- historical evidence guard, compatibility only
      prompted_activity_at INTEGER,       -- historical activity watermark, compatibility only
      prompted_legacy_cutover_generation INTEGER, -- conservative ceiling for ambiguous legacy guards
      prompted_consumed_generation INTEGER, -- latest work-cycle generation handled
      -- The prompted DIRECT SHIPPING latch: which handoff was made, the intent episode
      -- that authorized it, and the generation spent making it. Written only in the same
      -- statement that consumes that generation, so it can never claim a handoff that
      -- was not paid for. See consumePromptedGeneration below.
      prompted_direct_handoff_kind TEXT,
      prompted_direct_handoff_episode TEXT,
      prompted_direct_handoff_generation INTEGER,
      -- WHY the current prompted_consumed_generation stopped where it did, as one
      -- validated JSON payload. One column rather than a scalar group because the record
      -- is all-or-nothing by nature and nothing queries its parts: a partially-written
      -- reason is not a reason, and a column set that could disagree with itself would be
      -- one more thing for a reader to reconcile. See toPromptedDecision below, which
      -- refuses a payload whose logical key or generation is not this row's own.
      prompted_decision TEXT,
      -- Current bounded pre-PR recovery projection. History remains in foreman_episodes.
      prompted_recovery TEXT,
      updated_at      INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS foreman_queue_items (
      id                TEXT PRIMARY KEY,
      note_key          TEXT NOT NULL,
      seq               INTEGER NOT NULL,  -- whole-list renumber on reorder, in a txn
      intent            TEXT NOT NULL,
      state             TEXT NOT NULL,
      round             INTEGER NOT NULL DEFAULT 0,
      base_sha          TEXT,              -- HEAD at delivery -> scopes the diff
      transcript_anchor INTEGER,           -- transcript byte offset at delivery -> scopes it
      gaps              TEXT,              -- JSON TrackedGap[]
      send_attempts     INTEGER NOT NULL DEFAULT 0,
      verify_failures   INTEGER NOT NULL DEFAULT 0,
      escalation_reason TEXT,
      last_verdict      TEXT,
      approved_at       INTEGER,           -- set when a human approves a 'proposed' item
      proposed_payload  TEXT,              -- the exact text a 'proposed' item would send
      recovered_at      INTEGER,           -- adopted mid-send after a restart -> never resend
      revision          INTEGER NOT NULL DEFAULT 0,  -- CAS token for edits
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL,
      sent_at           INTEGER,
      first_delivered_at INTEGER,
      delivery_runtime  TEXT,              -- runtime that accepted this delivery attempt
      completed_at      INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_fqi_queue ON foreman_queue_items(note_key, seq);
    -- The re-attach hint asks "any queue at THIS cwd?" once per discovered session
    -- per sweep, several times a second, on the one synchronous handle that also
    -- serves hook ingest and SSE. Unindexed that is a full scan per session per
    -- sweep, and the table only ever grows: every /clear mints a new note key and so
    -- a new row.
    CREATE INDEX IF NOT EXISTS idx_fq_cwd ON foreman_queues(cwd);

    -- The Inspector's ADOPTION ledger. A row here is the permission to comment on a
    -- pull request, and the absence of one is why we don't comment on everyone else's.
    -- Rows are written only from a signal that PROVES we opened the PR, and they
    -- outlive the session that did (a PR is not done when its session exits).
    CREATE TABLE IF NOT EXISTS inspector_prs (
      key              TEXT PRIMARY KEY,  -- "owner/repo#123"
      code_rabbit_state TEXT,
      url              TEXT NOT NULL,
      owner            TEXT NOT NULL,
      repo             TEXT NOT NULL,
      number           INTEGER NOT NULL,
      repo_root        TEXT,              -- INSPECTOR.md + standards + the allowlist check
      cwd              TEXT,              -- a checkout to run gh from
      session_id       TEXT,              -- nullable: the PR outlives the session
      source           TEXT NOT NULL,     -- hook | legacy
      state            TEXT NOT NULL,     -- open | closed
      head_sha         TEXT,              -- head as of the last completed review
      review_posture   TEXT,              -- consent posture that produced head_sha
      review_complete  INTEGER,           -- all verdict findings retained; null for legacy reviews
      clean_review_head_sha TEXT,         -- confirmed final clean review on GitHub
      round            INTEGER NOT NULL DEFAULT 0,
      last_reviewed_at INTEGER,
      last_error       TEXT,
      fail_count       INTEGER NOT NULL DEFAULT 0,  -- consecutive failures, for the backoff
      last_fail_kind   TEXT,              -- push-fixable | persistent (may a push skip the wait)
      next_attempt_at  INTEGER,          -- not before this; null = due now
      last_attempt_sha TEXT,             -- the head the backoff was earned on
      merged_at        INTEGER,          -- when YOLO mode landed it; null = we did not
      merge_block      TEXT,             -- why it has not merged itself (see shipping.ts)
      -- What the LAST poll saw on GitHub, as opposed to what the last completed REVIEW was
      -- about. head_sha above only advances when a review finishes, so it cannot answer
      -- "has the branch reached the PR yet" - which is exactly the question a pull_request
      -- session action has to answer before it lets downstream stages read fresh evidence.
      -- Written every tick from the snapshot fetchPr already pays for, so this is the
      -- durable form of a signal that was otherwise transient, not a second poller.
      observed_head_sha  TEXT,
      observed_state     TEXT,           -- OPEN | CLOSED | MERGED
      observed_at        INTEGER,
      head_ref_name      TEXT,           -- the branch the PR is opened FROM
      title              TEXT,           -- as of the last poll; NULL until one happens
      base_ref_name      TEXT,           -- the branch the PR targets, as of the last poll
      reviewed_base_ref  TEXT,           -- the base head_sha's review was made against
      reviewed_base_sha  TEXT,           -- that base's tip, for the merge-base check
      merge_commit_sha   TEXT,           -- GitHub's merge commit once it merged
      -- Stack lineage (Stacked pull requests). Written once at adoption for a stacked
      -- task's primary repository; stack_parent_pr_url NULL = no lineage. See StackLineage.
      stack_task_id      TEXT,
      stack_episode      TEXT,
      stack_adopted_at   INTEGER,
      stack_parent_pr_url TEXT,
      stack_base_sha     TEXT,
      stack_released_head_sha TEXT,
      stack_released_basis TEXT,         -- merged | closed: the parent state the release was granted under
      stack_lineage_history TEXT,
      stack_note         TEXT,
      stack_state        TEXT,           -- JSON StackObservation: the last lifecycle observation
      stack_await_replacement_at INTEGER, -- the operator chose Wait for a replacement
      local_review_head_sha TEXT,        -- head matched to a passed Local Inspector review
      adopted_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_inspector_prs_adopted ON inspector_prs(adopted_at);
    CREATE INDEX IF NOT EXISTS idx_inspector_prs_state ON inspector_prs(state);

    -- One immutable recovery receipt per PR, independent of review and workflow history.
    CREATE TABLE IF NOT EXISTS inspector_review_grants (
      pr_key TEXT PRIMARY KEY NOT NULL REFERENCES inspector_prs(key),
      request_id TEXT NOT NULL UNIQUE,
      expected_head_sha TEXT NOT NULL,
      additional_reviews INTEGER NOT NULL CHECK (additional_reviews BETWEEN 1 AND ${INSPECTOR_MAX_EXTRA_REVIEWS}),
      reason TEXT NOT NULL,
      granted_at INTEGER NOT NULL,
      granted_by TEXT NOT NULL CHECK (granted_by = 'operator')
    );

    -- Spoken replies (voice-spoken-replies): the built-in voice each speaker was assigned
    -- once, keyed by the speaker's durable identity (session:<id> or resident:<profile>),
    -- and its live mute. Created only on first need, so a legacy session draws once.
    CREATE TABLE IF NOT EXISTS voice_speakers (
      source_key TEXT PRIMARY KEY NOT NULL,
      voice_id   TEXT NOT NULL,
      muted_at   INTEGER,
      created_at INTEGER NOT NULL
    );

    -- Spoken replies: one claim per logical announcement, so a retry or a second producer call
    -- can never be heard twice. Never holds the spoken words. handed_at is written before
    -- a listener can receive audio; a claim with it set is never played again.
    CREATE TABLE IF NOT EXISTS voice_announcements (
      event_key  TEXT PRIMARY KEY NOT NULL,
      claimed_at INTEGER NOT NULL,
      handed_at  INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_voice_announcements_claimed ON voice_announcements(claimed_at);

    -- The Inspector's PROVENANCE ledger: one row per ISSUE per PR, not per comment.
    --
    -- The unique index is the dedup, and it is here rather than in code on purpose:
    -- "don't post the same complaint twice" is the rule that keeps an automated
    -- reviewer tolerable, and a rule enforced by a code path is a rule someone
    -- eventually routes around. The fingerprint deliberately excludes the line number,
    -- so a push that shifts code down doesn't re-raise everything.
    CREATE TABLE IF NOT EXISTS inspector_comments (
      id                  TEXT PRIMARY KEY,  -- our uuid, also embedded in the marker
      pr_key              TEXT NOT NULL,
      fingerprint         TEXT NOT NULL,     -- sha1(path + normalized title)
      path                TEXT,
      line                INTEGER,
      title               TEXT NOT NULL,
      body                TEXT,
      severity            TEXT NOT NULL,
      round               INTEGER NOT NULL,
      status              TEXT NOT NULL,     -- drafted | posting | open | resolved
      replies             INTEGER NOT NULL DEFAULT 0,
      answered_comment_id INTEGER,           -- newest foreign comment we've answered
      created_at          INTEGER NOT NULL,
      resolution_pending INTEGER NOT NULL DEFAULT 0,
      updated_at          INTEGER NOT NULL
    );
    -- No index on (pr_key) alone: it is the leftmost prefix of the unique index below,
    -- so it can serve no query that one cannot, and it costs a write per row.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_inspector_comments_fp
      ON inspector_comments(pr_key, fingerprint);

    -- ---- resident profiles ----
    --
    -- A profile is a name over an immutable revision chain, like a recurring mission: the
    -- body lives on the revision so a run can say exactly what it launched with. Created on
    -- every open, so an upgrading database gains the three tables empty. No REFERENCES
    -- clauses: these relate by convention, like every non-ensemble family.
    CREATE TABLE IF NOT EXISTS resident_profiles (
      id               TEXT PRIMARY KEY NOT NULL,
      name             TEXT NOT NULL,
      normalized_name  TEXT NOT NULL,
      revision         INTEGER NOT NULL,  -- -> resident_profile_revisions.revision
      archived_at      INTEGER,
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL
    );
    -- A name is unique among LIVE profiles only, so archiving one frees its name.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_resident_profiles_live_name
      ON resident_profiles(normalized_name) WHERE archived_at IS NULL;

    -- Immutable. An edit inserts revision n+1 and repoints the profile; nothing here is
    -- ever updated, because a live run reads only the revision it pinned.
    CREATE TABLE IF NOT EXISTS resident_profile_revisions (
      profile_id     TEXT NOT NULL,
      revision       INTEGER NOT NULL,
      settings_json  TEXT NOT NULL,
      created_at     INTEGER NOT NULL,
      PRIMARY KEY (profile_id, revision)
    );

    -- One row per launch: the resident's durable identity. The row is written BEFORE the
    -- task, with the task id reserved, so a crash between the two leaves a pending run that
    -- startup reconciliation settles from evidence rather than a task nothing owns.
    --
    -- launch_request_id is NOT NULL so its unique index is the idempotency key itself: two
    -- requests with one id collide here and exactly one reservation wins. launch_input is
    -- the normalized request as canonical JSON, so a replay is compared from this row alone.
    -- launch_state is an append-only vocabulary (RESIDENT_LAUNCH_STATES).
    CREATE TABLE IF NOT EXISTS resident_runs (
      id                 TEXT PRIMARY KEY NOT NULL,
      profile_id         TEXT NOT NULL,
      profile_revision   INTEGER NOT NULL,
      task_id            TEXT NOT NULL,
      launch_request_id  TEXT NOT NULL,
      launch_input       TEXT NOT NULL,
      -- The repository exactly as the request spelled it, trimmed. Not compared while the
      -- repository resolves (launch_input holds the real path); it is what lets an exact
      -- replay be recognized once the repository no longer resolves.
      launch_repo_spelling TEXT NOT NULL DEFAULT '',
      -- The attached repositories exactly as the request spelled them, trimmed, as a JSON array
      -- in request order. The same role as launch_repo_spelling, for each attachment.
      launch_extra_repo_spellings TEXT NOT NULL DEFAULT '[]',
      workspace_dir      TEXT,
      launch_state       TEXT NOT NULL,
      launch_error       TEXT,
      persona_snapshot   TEXT NOT NULL,
      run_instructions   TEXT NOT NULL DEFAULT '',
      created_at         INTEGER NOT NULL,
      ended_at           INTEGER,
      -- The session-control grant a desktop Launch click gave this run, all NULL when it has
      -- none. control_authorized_at is when the daemon consumed the click; the other three
      -- are the Registry grant's identity when it was applied. A restart re-applies the grant
      -- only when all four are set and the restored session still matches them, so every run
      -- from before these columns existed stays ungranted. Mirrored in migrate().
      control_authorized_at   INTEGER,
      control_conversation_id TEXT,
      control_cwd             TEXT,
      control_episode_id      TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_resident_runs_request
      ON resident_runs(launch_request_id);
    CREATE INDEX IF NOT EXISTS idx_resident_runs_task ON resident_runs(task_id);
    CREATE INDEX IF NOT EXISTS idx_resident_runs_open
      ON resident_runs(launch_state) WHERE ended_at IS NULL;

    -- ---- resident MCP servers ----
    --
    -- Custom server DEFINITIONS live in app_config (residents.mcpServers) and travel with
    -- settings snapshots. Their SECRET VALUES live only here: written by a save, read only by
    -- a launch's snapshot, never returned by a route, published, logged or captured by a
    -- backup (WRITE_ONLY_SECRET_TABLES in database-backups/publication.ts). Keyed by the
    -- server's id and the field ("env:NAME", "header:Name", "query:name").
    CREATE TABLE IF NOT EXISTS resident_mcp_secrets (
      server_id   TEXT NOT NULL,
      field       TEXT NOT NULL,
      value       TEXT NOT NULL,
      updated_at  INTEGER NOT NULL,
      PRIMARY KEY (server_id, field)
    );

    -- A run's MCP snapshot: its effective server set, resolved once at launch and read by
    -- every start and resume, so no later edit to a profile, a custom server, a secret or the
    -- harness's own configuration reaches a live run. Daemon-private like the secrets: a
    -- global server's whole definition is here, because native configuration does not mark
    -- which of its parts are credentials. Keyed by (source, name); removed when the run ends.
    CREATE TABLE IF NOT EXISTS resident_run_mcp_servers (
      run_id           TEXT NOT NULL,
      source           TEXT NOT NULL,  -- 'global' | 'custom'
      name             TEXT NOT NULL,
      position         INTEGER NOT NULL,
      definition_json  TEXT NOT NULL,
      PRIMARY KEY (run_id, source, name)
    );
    CREATE TABLE IF NOT EXISTS resident_run_mcp_secrets (
      run_id  TEXT NOT NULL,
      source  TEXT NOT NULL,
      server  TEXT NOT NULL,
      field   TEXT NOT NULL,
      value   TEXT NOT NULL,
      PRIMARY KEY (run_id, source, server, field)
    );

    -- ---- recurring missions ----
    --
    -- One row per schedule the operator created. The TEMPLATE is not here: it lives on
    -- the immutable revision this row points at, because history has to be able to say
    -- what a run was configured to do at the moment it ran, and a rename must not
    -- rewrite what already happened.
    CREATE TABLE IF NOT EXISTS mission_schedules (
      id             TEXT PRIMARY KEY,
      name           TEXT NOT NULL,
      enabled        INTEGER NOT NULL DEFAULT 0,
      archived_at    INTEGER,           -- archived: hidden from the catalog, deletes nothing
      expression     TEXT NOT NULL,     -- five cron fields, canonical spacing
      timezone       TEXT NOT NULL,     -- canonical IANA id, as Intl resolved it
      overlap_policy TEXT NOT NULL,
      missed_policy  TEXT NOT NULL,
      -- Whether Foreman's own settled verdict may conclude the task a run files. Defaulted
      -- rather than nullable, because an upgrading database ALTERs this column in and every
      -- row it lands on was written under the only behaviour that existed: manual.
      completion_policy TEXT NOT NULL DEFAULT 'manual',
      execution_mode TEXT NOT NULL,
      runner_id      TEXT,              -- always NULL in V1; the always-on host, later
      revision       INTEGER NOT NULL,  -- -> mission_schedule_revisions.revision
      -- The durable cursor, in UTC epoch milliseconds. This, not an in-memory timer, is
      -- what makes catch-up correct: timers stop when the laptop sleeps and are lost on
      -- restart, and neither event may lose a due instant. NULL only for paused,
      -- archived, or uncomputable.
      next_run_at    INTEGER,
      created_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL
    );
    -- The tick asks "which enabled, unarchived schedules are due?" on a bounded loop.
    CREATE INDEX IF NOT EXISTS idx_mission_schedules_due
      ON mission_schedules(enabled, next_run_at);

    -- Immutable. An edit inserts revision n+1 and repoints the schedule; nothing here is
    -- ever updated. Cadence and policies are COPIED rather than joined because they are
    -- what explain a historical decision, and the schedule's current values do not.
    CREATE TABLE IF NOT EXISTS mission_schedule_revisions (
      schedule_id    TEXT NOT NULL,
      revision       INTEGER NOT NULL,
      template_json  TEXT NOT NULL,
      expression     TEXT NOT NULL,
      timezone       TEXT NOT NULL,
      overlap_policy TEXT NOT NULL,
      missed_policy  TEXT NOT NULL,
      completion_policy TEXT NOT NULL DEFAULT 'manual',
      execution_mode TEXT NOT NULL,
      runner_id      TEXT,
      created_at     INTEGER NOT NULL,
      PRIMARY KEY (schedule_id, revision)
    );

    -- The exactly-once ledger. One row per (schedule, instant), and the UNIQUE index is
    -- the guarantee itself rather than a check somewhere in TypeScript: two ticks, two
    -- processes or a restart mid-claim all collide on the same key, and exactly one wins.
    --
    -- Both key columns are NOT NULL, which is load-bearing. SQLite treats NULLs as
    -- distinct, so a nullable column in an index you ON CONFLICT against turns the upsert
    -- back into an insert and the row multiplies on every retry - here that would be a
    -- duplicate agent task per tick.
    CREATE TABLE IF NOT EXISTS mission_schedule_occurrences (
      id                TEXT PRIMARY KEY,
      schedule_id       TEXT NOT NULL,
      schedule_revision INTEGER NOT NULL,  -- the revision in force at claim time
      scheduled_for     INTEGER NOT NULL,  -- the instant this is FOR, not when it ran
      trigger_kind      TEXT NOT NULL,     -- scheduled | manual (Run now)
      -- The intent RESERVED with the claim, before any task exists. Immutable, and the
      -- reason recovery can finish a crashed claim at all: without it, a restart would
      -- have to recompute policy from a schedule the operator may have edited in the
      -- meantime, and a pending coalesce would come back as something else.
      decision_kind     TEXT NOT NULL,
      claimed_at        INTEGER NOT NULL,
      finished_at       INTEGER,
      status            TEXT NOT NULL,     -- claimed is the only non-terminal value
      task_id           TEXT,              -- preallocated at claim, so recovery can find it
      covered_by_id     TEXT,              -- the later occurrence that represented this one
      blocking_task_id  TEXT,              -- the still-active task behind a skipped_overlap
      delay_ms          INTEGER NOT NULL DEFAULT 0,
      error             TEXT,
      created_at        INTEGER NOT NULL,
      UNIQUE (schedule_id, scheduled_for)
    );
    -- History is drawn newest-first and paged on scheduled_for; the UNIQUE index above is
    -- (schedule_id, scheduled_for) already, so this exists only for the DESC scan.
    CREATE INDEX IF NOT EXISTS idx_mission_occurrences_history
      ON mission_schedule_occurrences(schedule_id, scheduled_for DESC);
    -- Crash recovery sweeps every unfinished reservation, across all schedules.
    CREATE INDEX IF NOT EXISTS idx_mission_occurrences_recovery
      ON mission_schedule_occurrences(status, claimed_at);
    -- A generated task deep-links back to the run that filed it.
    CREATE INDEX IF NOT EXISTS idx_mission_occurrences_task
      ON mission_schedule_occurrences(task_id);

    -- ---- multi-agent ensembles ----
    --
    -- One family, generic on purpose. Nothing below says candidate, judge, diff or winner:
    -- Best-of-N is a strategy that COMPILES into these rows, and a tournament, a critique
    -- round or a synthesis has to persist through the same ones. A strategy that needed a
    -- column here would be introducing a new primitive, not a new strategy.
    --
    -- This is the one table family in this file that declares FOREIGN KEYs, and they are
    -- live: the pragma above is on. A member row whose run does not exist is unreachable
    -- garbage - nothing can render it, cancel it or clean up after it - so the constraint
    -- is worth more than the freedom to write one. Deletion cascades DOWNWARD from a run
    -- only; nothing here references tasks, because ensemble history has to outlive the task
    -- cleanup that reaps a worktree.
    --
    -- Every TEXT primary key below says NOT NULL explicitly, for the reason spelled out on
    -- workflow_binding_claims: a non-STRICT rowid table does NOT imply it, so PRIMARY KEY
    -- alone would admit several NULL ids and lose the identity the whole family joins on.
    CREATE TABLE IF NOT EXISTS ensemble_runs (
      id                   TEXT NOT NULL PRIMARY KEY,
      -- Who asked. source_key is the caller's idempotency key: a create request that lost
      -- its response, or was retried after a restart, derives the same key and gets the same
      -- run back instead of launching another N agents. Both columns are NOT NULL because
      -- SQLite treats NULLs as DISTINCT inside a unique index, so a nullable half would let
      -- the row multiply on exactly the retry it exists to absorb.
      source_kind          TEXT NOT NULL,
      source_key           TEXT NOT NULL,
      -- Display identity of the external record. NULL, not empty string: an operator-created
      -- ensemble genuinely has no external record, and this column is in no uniqueness key,
      -- so there is nothing an empty-string normalization would buy.
      source_id            TEXT,
      -- id and version separately, plus the id@version key the compiled plan carries. The
      -- key is what a newer build's run is still identifiable by when strategy_id names
      -- nothing this build has.
      strategy_id          TEXT NOT NULL,
      strategy_version     INTEGER NOT NULL,
      strategy_key         TEXT NOT NULL,
      strategy_label       TEXT NOT NULL,
      title                TEXT NOT NULL,
      intent               TEXT NOT NULL,
      repo_root            TEXT NOT NULL,
      -- Informational. base_sha is the fact that matters, and it is NULL until the launch
      -- runtime resolves and pins one full commit - a phase this schema deliberately
      -- precedes. Comparison between members is meaningless if their starting points differ.
      base_branch          TEXT,
      base_sha             TEXT,
      -- The immutable compiled plan and the validated config it came from. A run executes
      -- THIS for its whole life; recovery never recompiles with current defaults, because a
      -- compiler whose defaults moved would silently re-aim a run that is already launched.
      compiled_plan_json   TEXT NOT NULL,
      strategy_config_json TEXT NOT NULL,
      status               TEXT NOT NULL,
      active_stage_id      TEXT,
      outcome_json         TEXT,
      -- The optional post-selection Workflow handoff snapshot, pinned at creation and updated
      -- as the handoff runs. Nullable: most runs choose no handoff, and the linkage lives here
      -- rather than on workflow_bindings so Workflow retention never reaches an ensemble ref.
      workflow_handoff_json TEXT,
      -- A stable fingerprint of the raw create request. A retry that reuses a source key with any
      -- different field (a different repository, title, config, or workflow) is a conflict rather
      -- than a silent idempotent replay of the old run. Empty string on rows written before it.
      request_fingerprint    TEXT NOT NULL DEFAULT '',
      -- A failed run remains durable history after the operator has seen it. This timestamp
      -- retires only its attention signal; NULL means the failure has not been acknowledged.
      failure_acknowledged_at INTEGER,
      created_at           INTEGER NOT NULL,
      updated_at           INTEGER NOT NULL,
      completed_at         INTEGER,
      error                TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ensemble_runs_source
      ON ensemble_runs(source_kind, source_key);
    -- Restart reconciliation asks "which runs are not terminal?" once per start.
    CREATE INDEX IF NOT EXISTS idx_ensemble_runs_status
      ON ensemble_runs(status, updated_at);

    -- One logical member per compiled role. Created with the run, before any process exists,
    -- because every member of a wave has to be durable before the first task in that wave is
    -- dispatched - otherwise a crash mid-launch leaves agents nothing owns.
    --
    -- Deliberately holds no score, rank or winner flag. Those belong to an evaluation or the
    -- terminal outcome: one artifact may be judged in several panels, pairs or rounds, and a
    -- column here could only hold the last of them.
    CREATE TABLE IF NOT EXISTS ensemble_members (
      id                  TEXT NOT NULL PRIMARY KEY,
      run_id              TEXT NOT NULL REFERENCES ensemble_runs(id) ON DELETE CASCADE,
      role_key            TEXT NOT NULL,
      role_label          TEXT NOT NULL,
      ordinal             INTEGER NOT NULL,
      wave                INTEGER NOT NULL,
      -- Empty string means "no task yet", and unlike source_id above this one IS in a
      -- uniqueness key, which is why it is normalized rather than nullable. The partial
      -- index enforces at most one member per task while leaving every unlaunched member
      -- free to share the empty value.
      task_id             TEXT NOT NULL DEFAULT '',
      status              TEXT NOT NULL,
      selected_attempt_id TEXT,
      result_label        TEXT,
      created_at          INTEGER NOT NULL,
      updated_at          INTEGER NOT NULL,
      error               TEXT,
      UNIQUE (id, run_id),
      UNIQUE (run_id, ordinal),
      UNIQUE (run_id, role_key)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ensemble_members_task
      ON ensemble_members(task_id) WHERE task_id <> '';

    -- One launch of one member. A retry appends an attempt; it never rewrites the member,
    -- so what was tried and what it was pinned to stays readable afterwards.
    CREATE TABLE IF NOT EXISTS ensemble_attempts (
      id               TEXT NOT NULL PRIMARY KEY,
      run_id           TEXT NOT NULL REFERENCES ensemble_runs(id) ON DELETE CASCADE,
      member_id        TEXT NOT NULL,
      attempt          INTEGER NOT NULL,
      task_id          TEXT,
      session_id       TEXT,
      -- Launch facts as RESOLVED, not as requested: requested_model records what was asked
      -- for and observed_model what the harness reported, and reading one as the other is
      -- how a comparison credits a model that never ran.
      agent            TEXT,
      requested_model  TEXT,
      requested_effort TEXT,
      observed_model   TEXT,
      base_sha         TEXT,
      worktree_path    TEXT,
      branch           TEXT,
      status           TEXT NOT NULL,
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL,
      started_at       INTEGER,
      finished_at      INTEGER,
      error            TEXT,
      UNIQUE (id, run_id),
      FOREIGN KEY (member_id, run_id)
        REFERENCES ensemble_members(id, run_id) ON DELETE CASCADE,
      UNIQUE (member_id, attempt)
    );
    CREATE INDEX IF NOT EXISTS idx_ensemble_attempts_run
      ON ensemble_attempts(run_id, member_id);

    -- Immutable submitted evidence. LOCATORS and digests only - a ref, a commit id, a path -
    -- never the bytes. A full patch belongs in Git, which already stores it exactly once and
    -- can hand it back on demand; storing it here would put megabytes into a row that a
    -- detail read has to page and an SSE summary must never carry.
    CREATE TABLE IF NOT EXISTS ensemble_artifacts (
      id             TEXT NOT NULL PRIMARY KEY,
      run_id         TEXT NOT NULL REFERENCES ensemble_runs(id) ON DELETE CASCADE,
      -- Attempt ownership, or the empty string for an artifact the RUN owns (a synthesis
      -- input, an evaluation record) that belongs to no single attempt. Normalized rather
      -- than nullable because it is half of the uniqueness key below.
      attempt_id     TEXT NOT NULL DEFAULT '',
      kind           TEXT NOT NULL,
      format_version INTEGER NOT NULL,
      attempt        INTEGER NOT NULL,
      status         TEXT NOT NULL,
      locator_json   TEXT NOT NULL,
      digest         TEXT NOT NULL,
      metadata_json  TEXT NOT NULL,
      -- Stable per-capture key, so a repeated submission returns the artifact it already
      -- made rather than a second row describing the same commit.
      operation_key  TEXT NOT NULL,
      created_at     INTEGER NOT NULL,
      ready_at       INTEGER,
      error          TEXT,
      UNIQUE (run_id, attempt_id, kind, attempt)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ensemble_artifacts_operation
      ON ensemble_artifacts(operation_key);
    CREATE INDEX IF NOT EXISTS idx_ensemble_artifacts_status
      ON ensemble_artifacts(run_id, status);

    -- One attempt at one compiled stage. command_key is persisted BEFORE the side effect it
    -- authorizes, which is what makes a crash mid-wave replayable: the same command derives
    -- the same key, collides, and does not launch a second set of agents.
    CREATE TABLE IF NOT EXISTS ensemble_stage_attempts (
      id          TEXT NOT NULL PRIMARY KEY,
      run_id      TEXT NOT NULL REFERENCES ensemble_runs(id) ON DELETE CASCADE,
      stage_id    TEXT NOT NULL,
      driver_kind TEXT NOT NULL,
      -- The exact id@version the plan named, not whatever this build considers current for
      -- that stage kind. A driver version removed while a non-terminal run still names it is
      -- a startup health error, never permission to invoke the latest one.
      driver_key  TEXT NOT NULL,
      attempt     INTEGER NOT NULL,
      command_key TEXT NOT NULL,
      status      TEXT NOT NULL,
      input_json  TEXT NOT NULL,
      output_json TEXT,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL,
      started_at  INTEGER,
      finished_at INTEGER,
      error       TEXT,
      UNIQUE (id, run_id),
      UNIQUE (run_id, stage_id, attempt)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ensemble_stage_attempts_command
      ON ensemble_stage_attempts(command_key);

    -- What a review stage decided, and about exactly which artifacts. input_fingerprint is
    -- the digest of the bounded evidence actually presented, so a retry can prove it judged
    -- the same thing rather than a re-materialized approximation of it.
    CREATE TABLE IF NOT EXISTS ensemble_evaluations (
      id                TEXT NOT NULL PRIMARY KEY,
      run_id            TEXT NOT NULL REFERENCES ensemble_runs(id) ON DELETE CASCADE,
      stage_attempt_id  TEXT NOT NULL,
      attempt           INTEGER NOT NULL,
      method            TEXT NOT NULL,
      runner_id         TEXT,
      model_id          TEXT,
      input_fingerprint TEXT NOT NULL,
      subjects_json     TEXT NOT NULL,
      result_json       TEXT,
      status            TEXT NOT NULL,
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL,
      finished_at       INTEGER,
      error             TEXT,
      UNIQUE (id, run_id),
      FOREIGN KEY (stage_attempt_id, run_id)
        REFERENCES ensemble_stage_attempts(id, run_id) ON DELETE CASCADE,
      UNIQUE (stage_attempt_id, attempt)
    );

    -- Model calls the ENSEMBLE made - never the member agents' own work, whose cost is
    -- session telemetry. cost_usd stays nullable and authoritative-only: a provider that
    -- does not report a cost gets NULL, and reading that as zero is how a total quietly
    -- understates itself.
    CREATE TABLE IF NOT EXISTS ensemble_llm_calls (
      id               TEXT NOT NULL PRIMARY KEY,
      run_id           TEXT NOT NULL REFERENCES ensemble_runs(id) ON DELETE CASCADE,
      stage_attempt_id TEXT,
      evaluation_id    TEXT,
      purpose          TEXT NOT NULL,
      runner_id        TEXT NOT NULL,
      model_id         TEXT NOT NULL,
      attempt          INTEGER NOT NULL,
      operation_key    TEXT NOT NULL,
      state            TEXT NOT NULL,
      started_at       INTEGER NOT NULL,
      finished_at      INTEGER,
      duration_ms      INTEGER,
      input_bytes      INTEGER NOT NULL DEFAULT 0,
      output_bytes     INTEGER NOT NULL DEFAULT 0,
      cost_usd         REAL,
      error_code       TEXT,
      FOREIGN KEY (stage_attempt_id, run_id)
        REFERENCES ensemble_stage_attempts(id, run_id) ON DELETE CASCADE,
      FOREIGN KEY (evaluation_id, run_id)
        REFERENCES ensemble_evaluations(id, run_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_ensemble_llm_calls_run
      ON ensemble_llm_calls(run_id, started_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ensemble_llm_calls_operation
      ON ensemble_llm_calls(operation_key);

    -- The operator-visible audit trail. Append-only and bounded: what changed, not why an
    -- agent said it did. operation_key is UNIQUE so a replayed transition writes one row.
    CREATE TABLE IF NOT EXISTS ensemble_events (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id        TEXT NOT NULL REFERENCES ensemble_runs(id) ON DELETE CASCADE,
      ts            INTEGER NOT NULL,
      event_kind    TEXT NOT NULL,
      payload_json  TEXT NOT NULL,
      operation_key TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ensemble_events_run
      ON ensemble_events(run_id, id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ensemble_events_operation
      ON ensemble_events(operation_key);

    -- What a person chose. Versioned rather than updated, so history explains a promotion
    -- under the evidence that was on screen when it was made. An LLM ranking is evidence and
    -- reaches this table only as the rationale beside a human actor.
    CREATE TABLE IF NOT EXISTS ensemble_decisions (
      id                            TEXT NOT NULL PRIMARY KEY,
      run_id                        TEXT NOT NULL REFERENCES ensemble_runs(id) ON DELETE CASCADE,
      version                       INTEGER NOT NULL,
      actor                         TEXT NOT NULL,
      actor_id                      TEXT,
      status                        TEXT NOT NULL,
      selection_json                TEXT NOT NULL,
      rationale                     TEXT NOT NULL DEFAULT '',
      finalization_stage_attempt_id TEXT,
      operation_key                 TEXT NOT NULL,
      created_at                    INTEGER NOT NULL,
      updated_at                    INTEGER NOT NULL,
      FOREIGN KEY (finalization_stage_attempt_id, run_id)
        REFERENCES ensemble_stage_attempts(id, run_id) ON DELETE CASCADE,
      UNIQUE (run_id, version)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ensemble_decisions_operation
      ON ensemble_decisions(operation_key);

    -- One in-progress explicit deletion per run. run_id is the PRIMARY KEY, so a repeated
    -- Delete resumes the same intent rather than opening a second. It CASCADES with its run:
    -- deletion's last durable step is deleteRun, and after it the intent is gone too, so
    -- recovery only ever finds intents whose run still exists - "there are refs still to
    -- delete". A pre-completion crash leaves this row; a post-completion one leaves nothing.
    CREATE TABLE IF NOT EXISTS ensemble_deletion_intents (
      run_id     TEXT NOT NULL PRIMARY KEY REFERENCES ensemble_runs(id) ON DELETE CASCADE,
      status     TEXT NOT NULL,
      error      TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    -- The archive library's DISPOSABLE index. Every row here is derived from a bundle
    -- directory under a library root and can be thrown away: delete this database and the
    -- background reconciler rebuilds all three tables from the filesystem, which is the
    -- source of truth. That is why there is no foreign key to tasks or sessions and no
    -- cascade - a completed archive outlives its task, its session, and its worktree, and a
    -- reference to any of them would make the durable thing depend on the disposable one.
    --
    -- Nothing here may hold state that is not IN the bundle. A label, an annotation, or a
    -- "seen" flag stored only in SQLite would be silently lost the first time the index was
    -- rebuilt, which is a data-loss bug that only appears on the recovery path.
    --
    -- producer_id and archive_id are generated UUIDs, and the key column is their composite.
    -- The composite is stored rather than derived so every query, cursor, and join uses one
    -- string; the pair is kept beside it so filtering by producer is an equality test on a
    -- column rather than a LIKE over the key.
    CREATE TABLE IF NOT EXISTS archives (
      key                TEXT NOT NULL PRIMARY KEY,
      producer_id        TEXT NOT NULL,
      archive_id         TEXT NOT NULL,
      producer_label     TEXT,
      -- What the bundle preserves, from its manifest. NULLABLE on purpose: an unreadable
      -- bundle is exactly the case where nothing about its contents is known, and a row
      -- that guessed would be an index inventing provenance. A kind filter therefore
      -- excludes unreadable rows, which is the honest answer rather than a side effect.
      kind               TEXT,
      format_version     INTEGER NOT NULL DEFAULT 0,
      status             TEXT NOT NULL,
      capture_status     TEXT,
      title              TEXT NOT NULL DEFAULT '',
      question           TEXT,
      -- Rebuildable prompt detail copied from the verified manifest. Null for bundles that
      -- predate the additive v1 prompt contract and for unreadable rows.
      prompts_json       TEXT,
      summary            TEXT,
      tags_json          TEXT,
      agent              TEXT,
      model              TEXT,
      source             TEXT,
      source_session_id TEXT,
      source_session_json TEXT,
      repositories_json  TEXT,
      -- Every repository label this archive names, lowercased and pipe-delimited, as in
      -- |mission-control|docs| . A filter is instr(repo_labels, ?) with a pipe-wrapped
      -- needle, which is an exact label match with no JSON1 extension and no second table.
      -- JSON1 is a compile-time option like FTS5, and a filter that failed on a shipped
      -- SQLite without it would be a runtime error rather than a missing feature.
      repo_labels        TEXT NOT NULL DEFAULT '',
      missing_json       TEXT,
      primary_artifact_id TEXT,
      content_digest     TEXT,
      -- SHA-256 of the manifest FILE, which is what "this key is immutable" is judged on.
      -- content_digest covers only the archived files, so a manifest whose title was
      -- rewritten over unchanged evidence would hash identically and the rewrite would be
      -- adopted in silence; hashing the bytes means a same-key change is always seen, while
      -- an identical copy from a sync tool still reconciles as the archive it already was.
      manifest_digest    TEXT NOT NULL DEFAULT '',
      -- Which library root this bundle was discovered under. There is more than one - new
      -- bundles are written under the archives root, and bundles published before archives
      -- declared a kind stay under the scouts root for ever - so the absolute directory of a
      -- row is not derivable from the write root alone. Server-derived on every pass; never
      -- a claim from a manifest, and re-checked before any file below it is opened.
      library_root       TEXT NOT NULL DEFAULT '',
      relative_path      TEXT NOT NULL,
      manifest_bytes     INTEGER NOT NULL DEFAULT 0,
      manifest_mtime_ns  TEXT NOT NULL DEFAULT '',
      artifact_count     INTEGER NOT NULL DEFAULT 0,
      bytes              INTEGER NOT NULL DEFAULT 0,
      error              TEXT,
      created_at         INTEGER,
      completed_at       INTEGER,
      -- completed_at when known, else created_at, else indexed_at. Stored rather than
      -- computed so the list's ORDER BY and its keyset cursor read one column: a cursor
      -- comparing against an expression is a cursor that skips rows when the expression
      -- changes shape.
      sort_at            INTEGER NOT NULL,
      indexed_at         INTEGER NOT NULL,
      -- Which complete discovery pass last saw this bundle. Pruning is "not seen in the pass
      -- that finished", never "the file was missing when I looked", so an interrupted walk
      -- cannot delete the half of the library it never reached.
      last_seen_epoch    INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_archives_sort ON archives(sort_at DESC, key DESC);
    CREATE INDEX IF NOT EXISTS idx_archives_producer ON archives(producer_id);
    CREATE INDEX IF NOT EXISTS idx_archives_status ON archives(status);
    CREATE INDEX IF NOT EXISTS idx_archives_kind ON archives(kind);

    -- One archived file. Identity is (archive key, generated artifact id); the browser asks
    -- for a body by that pair and never by a path, so archive_path is a verified server-side
    -- detail rather than an addressable input.
    CREATE TABLE IF NOT EXISTS archive_artifacts (
      key           TEXT NOT NULL,
      artifact_id   TEXT NOT NULL,
      ordinal       INTEGER NOT NULL DEFAULT 0,
      role          TEXT NOT NULL,
      repo_slot     TEXT,
      original_path TEXT,
      archive_path  TEXT NOT NULL,
      media_type    TEXT NOT NULL DEFAULT '',
      bytes         INTEGER NOT NULL DEFAULT 0,
      sha256        TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (key, artifact_id)
    );
    CREATE INDEX IF NOT EXISTS idx_archive_artifacts_key ON archive_artifacts(key, ordinal);

    -- The bounded text a literal search scans. Segments rather than one blob so a hit can
    -- say WHERE it matched, and so the report body is searchable without loading a manifest
    -- summary and a 256 KiB report into the same row. Deliberately NOT an FTS5 table: FTS5 is
    -- a compile-time option, and a shipped SQLite without it would turn a search feature into
    -- a startup failure.
    --
    -- The text column is what a snippet is cut from; text_fold is the same string lowercased
    -- in JavaScript and is the only thing a query matches against. SQLite's own lower() folds
    -- ASCII only, so a search for a name with an accent or a non-Latin script would silently
    -- match nothing - a search feature that is wrong rather than absent.
    CREATE TABLE IF NOT EXISTS archive_search_segments (
      key         TEXT NOT NULL,
      ordinal     INTEGER NOT NULL,
      source_kind TEXT NOT NULL,
      text        TEXT NOT NULL,
      text_fold   TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (key, ordinal)
    );
    CREATE INDEX IF NOT EXISTS idx_archive_segments_key ON archive_search_segments(key);

    -- Capture COORDINATION for archives this daemon is producing, and nothing a reader of a
    -- finished bundle ever needs. The three tables above are a projection of the library; this
    -- one is the opposite - purely local bookkeeping about work in flight, keyed by an
    -- operation key that is stable for one task work episode.
    --
    -- That key is what makes submission idempotent across a lost HTTP response, an MCP retry,
    -- and a daemon restart: the first call reserves the row and generates the archive identity,
    -- and every later call for the same episode finds it and returns the same answer instead of
    -- publishing a second archive of the same evidence.
    --
    -- task_id and session_id are VALUES here, deliberately with no foreign key and no cascade.
    -- A published archive must survive its task being deleted, so a constraint pointing at the
    -- tasks table would make the durable thing depend on the disposable one - and a row that
    -- outlives its task is exactly what lets a replay answer "already archived, here it is".
    --
    -- The source locators (repos_json) are SERVER-DERIVED checkout roots recorded while the
    -- session still exists, because the whole point of reserving on exit is that they are about
    -- to stop being derivable. Nothing an agent typed reaches this table.
    CREATE TABLE IF NOT EXISTS archive_capture_jobs (
      operation_key   TEXT NOT NULL PRIMARY KEY,
      task_id         TEXT,
      session_id      TEXT,
      episode_id      TEXT,
      -- What this capture will produce, frozen at reservation. NOT NULL with a 'scout'
      -- default, which is a FACT rather than a fallback: every row that can exist without
      -- it was written by a build in which a scout's report was the only thing this daemon
      -- archived. The migration below carries the same value onto rows copied from the
      -- table this one replaces.
      kind            TEXT NOT NULL DEFAULT 'scout',
      -- reserved | submitted | published | failed | deleted. Append-only: a status this build does not
      -- know is treated as unfinished rather than as done, which is the safe direction.
      status          TEXT NOT NULL,
      producer_id     TEXT,
      archive_id      TEXT,
      -- What the agent submitted, when it has. Null on a job reserved by an unexpected exit.
      report_path     TEXT,
      summary         TEXT,
      tags_json       TEXT,
      supporting_json TEXT,
      -- Display and provenance the manifest needs, frozen at reservation time.
      title           TEXT,
      question        TEXT,
      -- Portable human prompt context frozen at reservation. Null on jobs written before
      -- the prompt contract existed; recovery must not attempt to reconstruct those rows.
      prompts_json    TEXT,
      origin_json     TEXT,
      repos_json      TEXT,
      -- WHICH unit of work in those checkouts this job captures, for a kind that can produce
      -- more than one archive from one task. Null for a scout, whose whole episode is one
      -- archive. Frozen at reservation for the same reason the kind above is: a plan job
      -- names the directory that was in the task's diff WHEN THE JOB WAS RESERVED, so a
      -- capture resumed after a restart archives what was reserved rather than whatever the
      -- tree happens to hold by then.
      scope_json      TEXT,
      -- Where the published bundle landed under the library root, once it did.
      relative_path   TEXT,
      capture_status  TEXT,
      error           TEXT,
      attempts        INTEGER NOT NULL DEFAULT 0,
      last_attempt_at INTEGER,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_archive_capture_jobs_task ON archive_capture_jobs(task_id);
    CREATE INDEX IF NOT EXISTS idx_archive_capture_jobs_status ON archive_capture_jobs(status);

    -- ---- scout prompt context ----

    -- Where a scout's conversation STARTED, frozen at the task-delivery seam, plus the
    -- session name that was on the card at that instant. Terminal dispatch and assignment
    -- freeze immediately BEFORE the prompt crosses into the runtime, because the anchor is
    -- the transcript's size right then; embedded dispatch freezes immediately AFTER the
    -- driver starts, because there the prompt IS the start and the anchor is byte zero.
    --
    -- Local capture coordination, exactly like archive_capture_jobs above and on the same
    -- (task, episode) key, so a re-dispatch of the same task is genuinely new work with its
    -- own boundary rather than a second write onto the first attempt's. Not a read model:
    -- nothing renders these rows, and the portable manifest is the durable answer once
    -- capture freezes one.
    --
    -- The two locators are nullable independently, and they answer different questions.
    --
    -- transcript_path is null when no file could be located at freeze time - an embedded
    -- session is created BY this delivery, so there is nothing to name until it writes one.
    -- A collector re-locates it from the live session later; the null is "not yet", not
    -- "gone".
    --
    -- transcript_offset is where this episode BEGINS, and its two values are a real
    -- distinction rather than a fallback. Zero means the episode owns the file from its
    -- first byte, which is the truth whenever the prompt travelled with the process (pi's
    -- positional argument, an embedded session's opening turn) - true whether or not the
    -- path is known yet, so it is recorded either way rather than thrown away for want of a
    -- filename. Null means NO anchor could be established: a delivery into a session that
    -- already held a conversation whose transcript could not be located or measured. A
    -- collector may page from a zero; it must treat a null as completeness it cannot
    -- establish, and say so.
    --
    -- session_name is NOT NULL because it is the archive's title of last resort: a session
    -- that has since been evicted cannot be asked, and a null here would mean the archive
    -- silently falls back to the long task title this whole feature exists to stop showing.
    --
    -- No foreign keys, for the reason archive_capture_jobs states: sessions are disposable
    -- and this row has to outlive the one it names.
    CREATE TABLE IF NOT EXISTS scout_prompt_contexts (
      task_id           TEXT NOT NULL,
      episode_id        TEXT NOT NULL,
      session_id        TEXT,
      session_name      TEXT NOT NULL,
      transcript_path   TEXT,
      transcript_offset INTEGER,
      -- Whether any bound below was reached, so a collector reports an incomplete trail as
      -- incomplete instead of presenting what survived as the whole conversation.
      truncated         INTEGER NOT NULL DEFAULT 0,
      created_at        INTEGER NOT NULL,
      updated_at        INTEGER NOT NULL,
      PRIMARY KEY (task_id, episode_id)
    );
    -- The rename path refreshes the frozen name by session, not by task.
    CREATE INDEX IF NOT EXISTS idx_scout_prompt_contexts_session
      ON scout_prompt_contexts(session_id);

    -- One user-role turn this daemon SAW DELIVERED into a scout episode, in delivery order.
    --
    -- The point of persisting it is attribution that survives a restart. src/server/injections.ts
    -- remembers who typed what in memory only, so a daemon restarted between a Foreman
    -- instruction and the capture that reads the transcript would archive that instruction as
    -- if a human had written it. That is the one failure this table exists to prevent, which
    -- is why a non-human row keeps only the fingerprint: its payload is needed to EXCLUDE a
    -- transcript turn, never to archive one. A human row keeps its text - trimmed, and
    -- clipped to the per-entry byte bound, which marks the context truncated when it bites -
    -- because it is also the fallback when the transcript is rotated, missing or not yet
    -- flushed.
    --
    -- id is the delivery's own id where one exists (PendingTurn.id) and a generated one
    -- otherwise, and the insert is ON CONFLICT DO NOTHING against it. That is what makes a
    -- pending turn retried after an uncertain delivery one prompt rather than two.
    --
    -- seq is assigned per episode at insert and is what orders the trail. It is not a
    -- timestamp: two turns can share a millisecond, and delivered_at is what was observed
    -- rather than what came first.
    CREATE TABLE IF NOT EXISTS scout_prompt_turns (
      id           TEXT PRIMARY KEY,
      task_id      TEXT NOT NULL,
      episode_id   TEXT NOT NULL,
      seq          INTEGER NOT NULL,
      -- human | foreman | workflow | harness. Append-only, and read defensively: an origin
      -- this build does not know reads as null, which excludes the turn from a human trail
      -- rather than admitting it. That is the safe direction for a privacy bound.
      origin       TEXT NOT NULL,
      -- Null for every non-human row, by design rather than by omission.
      text         TEXT,
      fingerprint  TEXT NOT NULL,
      delivered_at INTEGER NOT NULL,
      UNIQUE (task_id, episode_id, seq)
    );
    -- Every read of this table is "one episode's trail, in order".
    CREATE INDEX IF NOT EXISTS idx_scout_prompt_turns_episode
      ON scout_prompt_turns(task_id, episode_id, seq);

    -- The pipeline projection: what an external SDLC engine's own files say about each
    -- feature it is driving, in the shape the dashboard reads.
    --
    -- A CACHE, in the same family as the three archive index tables above and for the same
    -- reason: every column here is derived from files the engine owns and rewrites, so
    -- deleting this table - or the whole database - costs one refresh pass and nothing else.
    -- Nothing may be stored here that is not already on disk under the engine's control. A
    -- label, an annotation or an operator's own note would be lost the first time the
    -- projection was rebuilt, which is why none may be added: they belong on a task.
    --
    -- It exists at all so that a dashboard connecting before the watcher's first pass sees
    -- the last known truth instead of an empty page, and so that the events tail can resume
    -- at the byte it stopped at rather than re-reading a feature's whole ledger on every
    -- daemon start.
    --
    -- The key is (provider, repo_root, slug): the engine's own identity for a feature. All
    -- three are NOT NULL because the UNIQUE index below is an ON CONFLICT target and SQLite
    -- treats nulls as distinct - two rows for one feature would each be half its history.
    -- The slug is the plan stem, which is the engine's canonical key and not ours; nothing
    -- here mints an id, because a rebuild could not reproduce one.
    CREATE TABLE IF NOT EXISTS pipeline_runs (
      -- An id from PIPELINE_PROVIDER_IDS. Append-only: a row written under a spelling this
      -- build does not know is dropped and re-projected, never guessed at.
      provider      TEXT NOT NULL,
      repo_root     TEXT NOT NULL,
      slug          TEXT NOT NULL,
      -- The serialized PipelineRun. A blob rather than a column per field because every one
      -- of them is re-derived whole on each pass; there is no partial update to express, and
      -- no query here selects on a step's state.
      run_json      TEXT NOT NULL,
      -- Where the events tail stopped in this feature's events.jsonl, in bytes. NOT NULL with
      -- a 0 default, which is exact: a row written before anything was tailed has read none
      -- of it. A file shorter than this offset is a rewritten ledger and restarts at 0.
      events_offset INTEGER NOT NULL DEFAULT 0,
      -- Which FILE that offset is an offset into - dev:ino:birthtime - which changes when
      -- the path is re-created. An offset without it is meaningless across a worktree being
      -- cut again under the same slug, because the replacement is a different file that
      -- happens to sit at the same path. Empty string means "not recorded", which is what
      -- every row written before this column carries - and a nonzero offset beside one is
      -- treated as UNVERIFIABLE rather than as an append: the first pass over such a row
      -- rebuilds from byte zero, because a cursor that cannot be checked is not a cursor.
      events_identity TEXT NOT NULL DEFAULT '',
      updated_at    INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_runs_key
      ON pipeline_runs(provider, repo_root, slug);
    CREATE INDEX IF NOT EXISTS idx_pipeline_runs_repo ON pipeline_runs(provider, repo_root);

    -- The pipeline event ledger: every engine event Mission Control has OBSERVED, from
    -- whichever path observed it first.
    --
    -- Append-only, and the write contract is exact about what that allows: a row's identity,
    -- its ordinal and its body are written once and never rewritten. The single mutation is
    -- also_seq below - the SECOND path to see an event stamping its own coordinate on the row
    -- the first one wrote, NULL to a value, once. That records an observation; it does not
    -- edit an event. Rows are retired only with the run they belong to - a worktree the engine
    -- tore down, or a repository whose consent was withdrawn - plus a per-run cap, so the table
    -- is bounded by the runs that still exist rather than by how long the daemon has been up.
    --
    -- Two writers reach it and they see the same events by two different routes: the file
    -- tail reads each worktree's events.jsonl, and the visualizer plugin pushes over
    -- POST /ingest/conductor. Both are the daemon (the plugin's events arrive as an HTTP
    -- request the daemon serves), so the daemon remains the only SQLite writer.
    --
    -- The key is (provider, repo_root, slug, seq), all NOT NULL because the UNIQUE index is
    -- an INSERT-OR-IGNORE target and SQLite treats nulls as distinct.
    CREATE TABLE IF NOT EXISTS pipeline_events (
      -- An id from PIPELINE_PROVIDER_IDS, as in pipeline_runs. Append-only.
      provider     TEXT NOT NULL,
      repo_root    TEXT NOT NULL,
      slug         TEXT NOT NULL,
      -- MISSION CONTROL'S OWN per-run ordinal, assigned on insert as max+1, never supplied
      -- by a producer. That is a deliberate correction to the obvious design and the reason
      -- is arithmetic: ai-conductor stamps no sequence number on its events, so the tail's
      -- coordinate is a BYTE OFFSET and the plugin's is a counter of its own. Keying on a
      -- producer's number would mean one space where two unrelated ones were being written,
      -- and the failure is silent in both directions - a pushed event whose counter happened
      -- to equal an old byte offset is dropped as a duplicate, and the same event seen twice
      -- under two numbers is stored twice. What each producer said is kept in producer_seq
      -- below; what makes two observations of ONE event converge is fingerprint.
      seq          INTEGER NOT NULL,
      -- The engine's own discriminant (type on the record), or 'unknown' for a record that
      -- names none. Mission Control keeps NO copy of the engine's event union - it is
      -- TypeScript-only, unversioned and 70-odd members long - so every kind is carried
      -- through verbatim and nothing is ever refused for being unrecognised.
      kind         TEXT NOT NULL,
      -- The writer's own ISO-8601 instant. Null when the record carries none, which is a
      -- real case and not a defect: received_at below is always ours.
      ts           TEXT,
      -- 'tail' or 'ingest' - which path saw it FIRST. Diagnostic, and the honest answer to
      -- "is the plugin actually delivering anything".
      source       TEXT NOT NULL,
      -- What that path called it: the byte offset for the tail, the envelope's seq for the
      -- plugin. Kept because it is the producer's own ordering evidence and lets a gap be
      -- noticed; never a key, for the reason seq states.
      producer_seq INTEGER,
      -- The OTHER path's coordinate for the same event, once it has seen it, and NULL until
      -- then. Written once, by convergence, and never changed again.
      --
      -- It is what makes a repeated event survive. Conductor stamps no sequence number, so two
      -- genuine occurrences of one record - a step_started for a step that was retried, a
      -- gate_verdict on a second attempt - are byte-identical and hash alike. Convergence on
      -- the fingerprint ALONE therefore cannot tell "the other path is describing the event I
      -- already have" from "this happened twice", and the ledger used to answer the second by
      -- discarding it. For the 28 kinds conductor never persists this is the only record there
      -- is, so that answer traded away the exact thing the table exists for.
      --
      -- With this column the question is answerable: an event converges onto the oldest row
      -- with its fingerprint that the other path wrote and this path has not yet claimed, and
      -- when there is no such row it is a new occurrence and gets a row of its own. Both paths
      -- see occurrences in order, so the Nth from one lands on the Nth from the other however
      -- they interleave, and neither has to remember anything between batches.
      --
      -- What it costs is stated rather than hidden: a source re-offering an event under a NEW
      -- coordinate - a rewritten events.jsonl whose lines have shifted - is no longer
      -- recognised, and stores a second row for one event. That is the trade taken on purpose.
      -- A duplicate row here is a diagnostic wart and nothing derives from it; a dropped event
      -- is gone.
      also_seq     INTEGER,
      -- sha256 of the record body with its keys in a stable order. The identity of an EVENT
      -- as against the identity of an observation of one, and therefore what makes the two
      -- paths converge on a single row.
      fingerprint  TEXT NOT NULL,
      -- The record itself, verbatim. Opaque by design: this table stores what the engine
      -- said, not this build's reading of it.
      body         TEXT NOT NULL,
      received_at  INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_events_key
      ON pipeline_events(provider, repo_root, slug, seq);
    -- One row per OBSERVATION a path has already recorded: the same path offering the same
    -- event under the same coordinate again cannot mint a second row. The convergence above
    -- is decided in appendPipelineEvents because it needs a claim rather than a comparison;
    -- this index is the backstop under it, so a bug there degrades to an ignored insert rather
    -- than to a ledger that says one event happened twice. Unique alongside the key, so a
    -- plain INSERT OR IGNORE still answers to both without naming a conflict target.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_events_observation
      ON pipeline_events(provider, repo_root, slug, source, fingerprint, producer_seq);

    -- A Mission Control-owned lifecycle that precedes and later links one provider run.
    -- Kept separate from pipeline_runs because this row is durable task state, while that
    -- table is a rebuildable projection of worktrees the provider currently owns.
    CREATE TABLE IF NOT EXISTS pipeline_commissions (
      id             TEXT PRIMARY KEY,
      task_id        TEXT NOT NULL UNIQUE,
      provider       TEXT NOT NULL,
      repo_root      TEXT NOT NULL,
      correlation_id TEXT NOT NULL,
      state_json     TEXT NOT NULL,
      active_attempt INTEGER,
      run_slug       TEXT,
      created_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_commissions_correlation
      ON pipeline_commissions(provider, correlation_id);
    CREATE INDEX IF NOT EXISTS idx_pipeline_commissions_repo
      ON pipeline_commissions(provider, repo_root);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_commissions_run
      ON pipeline_commissions(provider, repo_root, run_slug) WHERE run_slug IS NOT NULL;

    -- One cursor per provider Engineer run. A successor attempt starts at revision zero and
    -- never rewrites or reopens its predecessor.
    CREATE TABLE IF NOT EXISTS pipeline_commission_attempts (
      commission_id     TEXT NOT NULL,
      attempt           INTEGER NOT NULL CHECK (attempt > 0),
      origin            TEXT,
      launch_key        TEXT NOT NULL,
      engineer_run_id   TEXT,
      previous_engineer_run_id TEXT,
      provider_revision INTEGER NOT NULL DEFAULT 0 CHECK (provider_revision >= 0),
      state             TEXT NOT NULL,
      terminal_reason   TEXT,
      evidence_commit   TEXT,
      evidence_commit_provenance TEXT,
      evidence_frozen_at INTEGER,
      updated_at        INTEGER NOT NULL,
      PRIMARY KEY (commission_id, attempt),
      UNIQUE (commission_id, launch_key),
      UNIQUE (commission_id, engineer_run_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_commission_attempts_engineer_run
      ON pipeline_commission_attempts(engineer_run_id) WHERE engineer_run_id IS NOT NULL;

    -- Bounded opaque evidence. Projection state is reduced in the same transaction, but
    -- unknown kinds remain here without being allowed to mutate it.
    CREATE TABLE IF NOT EXISTS pipeline_commission_events (
      commission_id  TEXT NOT NULL,
      seq            INTEGER NOT NULL,
      engineer_attempt INTEGER,
      provider_revision INTEGER,
      kind           TEXT NOT NULL,
      body           TEXT NOT NULL,
      observed_at    INTEGER NOT NULL,
      PRIMARY KEY (commission_id, seq)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_commission_events_revision
      ON pipeline_commission_events(commission_id, engineer_attempt, provider_revision)
      WHERE engineer_attempt IS NOT NULL AND provider_revision IS NOT NULL;

    -- The task-worktree retention ledger: how long a TERMINAL task's checkouts have gone
    -- without a Git-visible change, and when that makes them reclaimable.
    --
    -- One row per task, and it is the ONLY durable activity clock for this. tasks.updated_at
    -- is not one and cannot be made into one: dependency reconciliation, pull request polling
    -- and title edits all move it without anyone touching a checkout, while an agent editing a
    -- file in a worktree moves nothing on the row at all. So the clock is kept where it can be
    -- derived from the checkouts themselves, and re-derived after a restart.
    --
    -- A row can report a blocker before the clock starts. Only a verified owner-free
    -- observation grants a deadline. Older rows have no verified departure.
    CREATE TABLE IF NOT EXISTS task_worktree_retention (
      task_id         TEXT PRIMARY KEY,
      -- The RESOURCE GENERATION this observation was taken against - taskResourceGeneration's
      -- digest over the task's attempt boundary and every cleanup-relevant resource fact. Not a
      -- second source of truth about those facts (nothing reads them back out of it); it is the
      -- answer to one question asked before any write: "is the thing I observed still the thing
      -- the task owns?" A re-dispatch, a reschedule, a replaced path, a re-leased slot or a
      -- released terminal home all change it, and an observation whose generation no longer
      -- matches is discarded rather than carried onto whatever replaced it.
      generation      TEXT NOT NULL,
      -- The aggregate Git-visible fingerprint across every worktree the task owns, combined in
      -- persisted repository-position order. A digest and nothing else: no path, no file
      -- content, no Git output. Comparing it with the next observation's is the whole of "did
      -- anything change".
      fingerprint     TEXT NOT NULL,
      -- When the fingerprint last changed, or when a new clock was first seeded.
      -- Seeded at first observation (see above) and reset by any changed fingerprint. An
      -- unknown read never moves it, because "we could not look" is not evidence of quiet.
      last_changed_at INTEGER NOT NULL,
      -- When a successful observation last happened. Diagnostic: it says the clock is being
      -- read, which is the difference between a tree that is genuinely quiet and one nothing
      -- has managed to probe for a week.
      observed_at     INTEGER NOT NULL,
      -- The later of departure and Git activity, plus the applied window. Zero while held.
      cleanup_due_at  INTEGER NOT NULL,
      retention_ms    INTEGER NOT NULL DEFAULT 2592000000,
      unowned_since   INTEGER,
      -- Everything from here down is Phase 2's claim/retry state, declared now so activating
      -- automatic reclamation needs no second migration. Phase 1 writes 'observing' and NULL
      -- to all of it and never transitions a claim; task-worktree-retention.ts has no
      -- reference to any cleanup path, and its tests assert that.
      cleanup_state   TEXT NOT NULL DEFAULT 'observing',
      claim_token     TEXT,
      claimed_at      INTEGER,
      last_attempt_at INTEGER,
      retry_at        INTEGER,
      -- Bounded internal diagnosis of the last failed observation or cleanup. Truncated on
      -- write, never widened onto the wire, and never the original error MESSAGE - a
      -- filesystem error stringifies to "EACCES: permission denied, open '<path>'", and git
      -- names paths in its diagnostics, so a message written through verbatim would make this
      -- column a record of filenames the ledger otherwise never holds. Producers send a
      -- bounded classification instead; see readFailureClass in git/worktree-activity.ts.
      last_error      TEXT,
      updated_at      INTEGER NOT NULL
    );
    -- Phase 2 selects due rows by time. Cheap, and it keeps that scan off a table walk once a
    -- long-lived install has a row per terminal task it ever ran.
    CREATE INDEX IF NOT EXISTS idx_task_worktree_retention_due
      ON task_worktree_retention(cleanup_due_at);

    -- ---- closing a concluded recurring mission's agent session ----
    --
    -- The durable half of one terminal product boundary. When Foreman concludes a recurring
    -- mission run whose policy is auto-on-conclusion, the task is done AND its agent is
    -- finished with; the completion used to be recorded on its own and the session was left
    -- live, holding its context and free to accept a prompt that reopened work already
    -- called finished.
    --
    -- A row here is an OWED CLOSURE and nothing else. It is written when the completion
    -- lands, it is cleared only once the daemon has OBSERVED that no live session answers to
    -- session_id, and until then every restart finds it and carries on - which is the only
    -- reason it is in SQLite rather than in a map. A stop request that was serviced is not
    -- proof the agent is gone, so it never clears a row by itself.
    --
    -- deadline_at is the published guarantee (requested_at plus four minutes): the session is
    -- out of the registry by then whether or not its backend cooperated, because a closure that
    -- is still owed shortly before it escalates to retiring the session through the ordinary
    -- eviction. While it is outstanding the task's automatic-cleanup summary says so, because a
    -- closure nobody can confirm has to be visible rather than assumed. Stored rather than
    -- computed on read for the reason the retention ledger stores its own deadline: a restart
    -- resumes the boundary that was actually granted.
    --
    -- retired_at records forced registry retirement, NOT confirmed runtime shutdown. Keep
    -- retrying until the runtime is observed gone, including after a daemon restart.
    CREATE TABLE IF NOT EXISTS task_session_closures (
      task_id      TEXT NOT NULL PRIMARY KEY,
      session_id   TEXT NOT NULL,
      requested_at INTEGER NOT NULL,
      deadline_at  INTEGER NOT NULL,
      attempts     INTEGER NOT NULL DEFAULT 0,
      retired_at   INTEGER,
      -- Bounded internal diagnosis of the last attempt that did not stop the session, or NULL
      -- while every attempt so far has been serviced. Same rule as the retention ledger's
      -- column: what crosses to a browser is a sentence, never provider output or a path.
      last_error   TEXT,
      updated_at   INTEGER NOT NULL
    );
    -- The prompt-delivery boundary asks "is this session being closed?" before every send.
    CREATE INDEX IF NOT EXISTS idx_task_session_closures_session
      ON task_session_closures(session_id);

    -- Explicit authorization for final-completion return. Existing done tasks must never
    -- be backfilled: they completed under the policy that retained their local work.
    -- The completion and dispatch timestamps bind this obligation to one task attempt.
    CREATE TABLE IF NOT EXISTS task_worktree_returns (
      task_id       TEXT NOT NULL PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      completed_at  INTEGER NOT NULL,
      dispatched_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS task_kill_receipts (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      generation TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS task_kill_receipt_leases (
      receipt_id TEXT NOT NULL REFERENCES task_kill_receipts(id) ON DELETE CASCADE,
      slot_id TEXT NOT NULL,
      lease_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      path TEXT NOT NULL,
      PRIMARY KEY (receipt_id, slot_id)
    );

    -- ---- line comments in the Files workspace ----
    --
    -- A comment anchored to a line of a file a session is working in, and the review queue
    -- those comments form. The rule these three tables enforce is that an anchor is
    -- (path, line range, quoted text) and NOT a line number: the agent edits the file
    -- between deliveries, so a stored number is stale by the time the next comment goes.
    -- That is the Inspector's rule - its fingerprint deliberately excludes the line - applied
    -- to a live working file, and the re-anchor pass is the part it does not have.
    --
    -- Threads are SESSION-SCOPED and end with the session that owns them: session_remove
    -- settles them to orphaned by UPDATE, never by DELETE, and never keyed on
    -- state === 'exited'. See FileCommentManager for the three mechanisms that complete it.
    CREATE TABLE IF NOT EXISTS file_comment_threads (
      id           TEXT PRIMARY KEY,  -- our uuid, minted at the call site
      -- MC-a41f: the stable handle the payload cites, the reply tool takes as its
      -- commentId, and the transcript fallback matches out of free text. Unique PER
      -- SESSION, never global - so every lookup by it is session-scoped, and a lookup
      -- without a session would land a reply on another session's thread.
      short_id     TEXT NOT NULL,
      session_id   TEXT NOT NULL,     -- the session this thread belongs to
      path         TEXT NOT NULL,     -- repository-relative, as the Files tab lists it
      start_line   INTEGER NOT NULL,  -- 1-based, inclusive, in the file's source
      end_line     INTEGER NOT NULL,
      quote        TEXT NOT NULL,     -- the anchored source text, bounded
      quote_hash   TEXT NOT NULL,     -- sha256(path + LF + normalized quote); excludes the line
      revision     TEXT,              -- file revision the anchor was last VALID against
      surface      TEXT NOT NULL,     -- editor | markdown | html
      html_block_path  TEXT,           -- JSON browser-tree path for an HTML preview block
      html_block_quote TEXT,           -- exact source bytes for that HTML element
      -- draft | queued | sending | awaiting | answered | unanswered | resolved | orphaned.
      -- unanswered is outside the outstanding tuple on purpose: auto-advance sends the
      -- next comment while this one has never been answered, and a timed-out thread left
      -- awaiting would collide on the index below and deadlock the queue it protects.
      status       TEXT NOT NULL,
      -- 1 when the quote no longer resolves. A FLAG BESIDE THE STATUS, not one of its
      -- values, and reversible: a thread that goes outdated keeps its place in the review,
      -- and if the quoted text comes back it re-anchors and this clears.
      outdated     INTEGER NOT NULL DEFAULT 0,
      queue_seq    INTEGER,           -- position in the review; NULL once terminal
      -- The correlation pending_turns cannot carry (its row is id/note_key/seq/text/state
      -- and nothing else). It lives here instead, so that table needs no new column, and it
      -- is what lets the walkthrough recognise its own turn in the outbox after a restart.
      delivery_id  TEXT,
      sent_at      INTEGER,
      answered_at  INTEGER,
      addressed_at INTEGER,           -- the agent's "I handled this"; never a closure
      resolved_at  INTEGER,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_file_comment_threads_short
      ON file_comment_threads(session_id, short_id);
    -- The gutter asks "what threads does this file have?" on every open, and the
    -- walkthrough asks "what is this session's queue?" before every send.
    CREATE INDEX IF NOT EXISTS idx_file_comment_threads_session
      ON file_comment_threads(session_id, path);
    -- Deliberately NOT a UNIQUE index on (session_id, queue_seq). The closest analogue
    -- that also reorders is foreman_queue_items, which has none, because a full rewrite
    -- passes through states where two rows share a seq - see the two-pass scratch offset
    -- in reorderFileCommentQueue. pending_turns can afford idx_pending_turns_order only
    -- because it never reorders. Recorded so a later change does not "fix" this.
    CREATE INDEX IF NOT EXISTS idx_file_comment_threads_queue
      ON file_comment_threads(session_id, queue_seq);

    -- The messages of a thread: the opening comment, agent replies, and human follow-ups.
    -- The BODY lives here rather than on the thread, which is what makes a draft a draft -
    -- and what makes updateFileCommentMessageBody's refusal the contract it is.
    CREATE TABLE IF NOT EXISTS file_comment_messages (
      id            TEXT PRIMARY KEY,
      thread_id     TEXT NOT NULL,
      author        TEXT NOT NULL,    -- human | agent
      session_id    TEXT,             -- the session that wrote or received it
      body          TEXT NOT NULL,
      -- When it reached the agent. Stamped from CONFIRMED delivery, never from submitting,
      -- which only enqueues a turn that can still be recalled or turned uncertain.
      delivered_at  INTEGER,
      read_at       INTEGER,          -- when a human read it; NULL while it counts toward the pip
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL  -- editable until delivered or outstanding, frozen after
    );
    CREATE INDEX IF NOT EXISTS idx_file_comment_messages_thread
      ON file_comment_messages(thread_id, created_at);

    -- Last reported account quota survives restarts, separately from billable usage.
    CREATE TABLE IF NOT EXISTS claude_rate_limit_cache (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      reading_json TEXT NOT NULL
    );

    -- The walkthrough's run state: one row per session, and a TABLE rather than a derived
    -- value. "Paused" and "never started" are the same set of rows - everything queued,
    -- nothing outstanding - so the walkthrough cannot tell them apart by looking at
    -- threads, and between two comments the outstanding set is briefly empty, which would
    -- make a derived "running" flicker. Keyed by session_id because there is exactly one
    -- review per session and inventing a second id would only create a way to have two.
    CREATE TABLE IF NOT EXISTS file_comment_reviews (
      session_id    TEXT PRIMARY KEY,
      state         TEXT NOT NULL,    -- idle | running | paused
      pause_reason  TEXT,             -- why it stopped; NULL unless paused
      started_at    INTEGER,
      updated_at    INTEGER NOT NULL
    );
  `);
  d.exec(inFlightIndexSql());
  d.exec(outstandingFileCommentIndexSql());
  // The general telemetry facility's tables and their own forward migrations, on THIS upgrade
  // path rather than in a second database with a second version lifecycle. The SQL lives in
  // `telemetry/schema.ts`, which documents why the store shares this file - the short version
  // is that a projection checkpoint, its aggregate state and its output batch must commit in
  // one transaction with the writer that already serializes everything else here.
  createTelemetryTables(d);
}

/** One rollout, not a default applied again whenever the app is upgraded. */
function migrateMockupsSkill(d: DatabaseSync): void {
  // Keep this boundary fixed when CURRENT_DATABASE_SCHEMA_VERSION advances.
  if (databaseSchemaVersion(d) >= 23) return;
  const entry = APP_CONFIG_ENTRIES.skills;
  const row = d.prepare("SELECT value FROM app_config WHERE key = ?").get(entry.key) as
    | { value: string }
    | undefined;
  // Missing settings already default on. Corrupt settings must still fail closed.
  if (!row) return;
  try {
    if (!entry.schema.safeParse(JSON.parse(row.value)).success) return;
  } catch {
    return;
  }
  // Preserve all other values, including sparse-map policy and reload generation.
  // Startup reconciliation owns symlinks and advances the generation if they change.
  d.prepare("UPDATE app_config SET value = json_set(value, '$.skills.mockups', json('true')) WHERE key = ?")
    .run(entry.key);
}

/**
 * One rollout of CodeRabbit follow-up's default-on, not a default applied again on every
 * upgrade. Every Shipping save wrote the old schema default, so a stored `false` from before
 * schema 38 cannot be told apart from "never chose" and is switched on. A stored `false`
 * written after this upgrade is an opt-out and survives every later start.
 */
function migrateCodeRabbitFollowUp(d: DatabaseSync): void {
  // Keep this boundary fixed when CURRENT_DATABASE_SCHEMA_VERSION advances.
  if (databaseSchemaVersion(d) >= 38) return;
  const entry = APP_CONFIG_ENTRIES.shipping;
  const row = d.prepare("SELECT value FROM app_config WHERE key = ?").get(entry.key) as
    | { value: string }
    | undefined;
  // Missing settings already default on. Corrupt settings must still fail closed.
  if (!row) return;
  let stored: unknown;
  try {
    stored = JSON.parse(row.value);
  } catch {
    return;
  }
  if (!entry.schema.safeParse(stored).success) return;
  // Only an explicit stored `false` changes. An absent key already reads as the new default,
  // and writing it would rewrite a row that holds nothing to migrate.
  if ((stored as Record<string, unknown>).codeRabbitAutoResolve !== false) return;
  // The schema ignores unknown properties, so a valid blob can carry one nested arbitrarily
  // deep - deeper than SQLite's JSON functions accept, and deeper than `JSON.stringify` can
  // recurse. A throw here aborts startup before the schema is marked current, so every restart
  // would hit it again. So the stored text is edited in place: only the top-level value changes,
  // and every other byte, known property or not, is kept.
  const next = withTopLevelLiteral(row.value, "codeRabbitAutoResolve", "false", "true");
  if (next === null) return;
  d.prepare("UPDATE app_config SET value = ? WHERE key = ?").run(next, entry.key);
}

/**
 * Replace one top-level member's literal value in a JSON object's text, without recursion.
 *
 * A single pass tracks nesting depth and string escapes, so it is safe at any depth. The last
 * top-level occurrence of `key` is the one `JSON.parse` keeps, so that is the one replaced.
 * Returns null when that member's value is not exactly `from`, or when the edited text does
 * not parse back with the new value; the caller then writes nothing.
 */
function withTopLevelLiteral(text: string, key: string, from: string, to: string): string | null {
  let depth = 0;
  let target = -1;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\"") {
      const start = i;
      for (i += 1; i < text.length && text[i] !== "\""; i += text[i] === "\\" ? 2 : 1);
      const token = text.slice(start, i + 1);
      i += 1;
      if (depth !== 1) continue;
      let j = i;
      while (j < text.length && /\s/.test(text[j]!)) j += 1;
      if (text[j] !== ":") continue;
      let name: unknown;
      try { name = JSON.parse(token); } catch { return null; }
      if (name !== key) continue;
      for (j += 1; j < text.length && /\s/.test(text[j]!); j += 1);
      target = j;
      continue;
    }
    if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") depth -= 1;
    i += 1;
  }
  if (target < 0 || text.slice(target, target + from.length) !== from) return null;
  const next = text.slice(0, target) + to + text.slice(target + from.length);
  try {
    if ((JSON.parse(next) as Record<string, unknown>)[key] !== JSON.parse(to)) return null;
  } catch {
    return null;
  }
  return next;
}

/** Close the daemon's singleton connection before releasing state-directory ownership. */
export function closeDb(): void {
  if (!db) return;
  db.close();
  db = undefined;
  taskTitleLookup = undefined;
  taskTitleCache.clear();
  notATask.clear();
  checkSpokenReleases = true;
}

/**
 * Single-flight per queue, enforced by the DB rather than by hope: at most one item
 * per note_key may be mid-cycle. The stakes are a duplicated WORK INSTRUCTION typed
 * into a live agent, so this is a constraint, not a comment.
 *
 * The predicate is BUILT from IN_FLIGHT_ITEM_STATES rather than restated here, so
 * the enforcement and its two TypeScript readers cannot drift apart. `state` is a
 * closed enum of identifiers, so quoting them into SQL is safe by construction.
 */
function inFlightIndexSql(): string {
  const states = IN_FLIGHT_ITEM_STATES.map((s) => `'${s}'`).join(",");
  return `CREATE UNIQUE INDEX IF NOT EXISTS one_inflight_per_queue ON foreman_queue_items(note_key)
      WHERE state IN (${states});`;
}

/**
 * One comment outstanding per SESSION, enforced by the database rather than by the
 * walkthrough's bookkeeping. Same argument as `inFlightIndexSql` above: the stakes are a
 * second comment typed into a live agent while the first is still unanswered, which is the
 * one thing one-at-a-time exists to prevent, so this is a constraint and not a comment.
 *
 * The predicate is BUILT from `OUTSTANDING_THREAD_STATUSES` rather than restated here, so
 * the enforcement and its TypeScript readers - `queueFileCommentThread`'s refusal and
 * `updateFileCommentMessageBody`'s freeze - cannot drift apart. `status` is a closed enum
 * of identifiers, so quoting them into SQL is safe by construction.
 */
function outstandingFileCommentIndexSql(): string {
  const states = OUTSTANDING_THREAD_STATUSES.map((s) => `'${s}'`).join(",");
  return `CREATE UNIQUE INDEX IF NOT EXISTS one_outstanding_file_comment
      ON file_comment_threads(session_id) WHERE status IN (${states});`;
}

// Frozen for the v79 -> v80 outbox backfill. An old row must recall the same way
// regardless of which release first opens the database.
const V80_ANSWER_COMMAND = String.raw`(?:please\s+)?(?:answer|reply|respond)\s+(?:aloud|out\s+loud)(?:,?\s+please)?`;
const V80_LEADING_COMMAND = new RegExp(String.raw`^${V80_ANSWER_COMMAND}(?:\s*[:,.!;–\u2014-]|\s*$|\s+(?=(?:who|what|when|where|why|how|did|do|does|is|are|can|could|will|would)\b))`, "iu");
const V80_TRAILING_COMMAND = new RegExp(String.raw`(?:^|[.!?;:]\s+|,\s+)${V80_ANSWER_COMMAND}[\s.!]*$`, "iu");

function explicitAnswerCommandV80(text: string): boolean {
  const unquoted = text.replace(/(?:```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$))/gu, "\n")
    .replace(/"[^"]*(?:"|$)|“[^”]*(?:”|$)|‘[^’]*(?:’|$)|(?<![\p{L}\p{N}])'[^'\n]+'(?![\p{L}\p{N}])|`[^`\n]*(?:`|$)/gu, " ");
  const lines = unquoted.split(/\r?\n/u)
    .filter(line => !/^(?:\s*>| {4}|\t)/u.test(line))
    .map(line => line.trim().replace(/\s+/gu, " "))
    .filter(Boolean);
  return V80_LEADING_COMMAND.test(lines[0] ?? "") || V80_TRAILING_COMMAND.test(lines.at(-1) ?? "");
}

/** Upgrade the outbox and its confirmed-delivery ledger together. */
function migrateOperatorDeliveries(d: DatabaseSync): void {
  d.exec("BEGIN IMMEDIATE");
  try {
    addColumn(d, "tasks", "operator_dispatch_request_id", "TEXT");
    if (!hasColumn(d, "operator_request_deliveries", "request_seen")) {
      addColumn(d, "operator_request_deliveries", "request_seen", "INTEGER NOT NULL DEFAULT 0");
      // Prior cursors started at proposal time. Re-read the originating written request.
      d.exec("UPDATE operator_request_deliveries SET scan_offset = 0 WHERE final_record_id IS NULL");
    }
    // A pre-upgrade delivery has no payload proof. Its transcript remains literal.
    addColumn(d, "operator_request_deliveries", "request_record_id", "TEXT");
    addColumn(d, "operator_request_deliveries", "request_fingerprints", "TEXT");
    addColumn(d, "pending_turns", "operator_fingerprint", "TEXT");
    d.exec("CREATE INDEX IF NOT EXISTS idx_operator_marker_waiting ON operator_request_deliveries(session_id) WHERE request_fingerprints IS NOT NULL AND request_record_id IS NULL");
    addColumn(d, "operator_request_deliveries", "native_turn_id", "TEXT");
    addColumn(d, "operator_request_deliveries", "cancelled_at", "INTEGER");
    if (!hasColumn(d, "operator_request_deliveries", "native_reply_cursor")) {
      addColumn(d, "operator_request_deliveries", "native_reply_cursor", "TEXT");
      // A v81 reader may already have passed the verified user record without retaining its
      // ancestry. Replay that exact record for unstaged requests. Keep already issued receipts.
      d.exec(`UPDATE operator_request_deliveries SET scan_offset = 0, request_seen = 0, native_turn_id = NULL
        WHERE request_record_id IS NOT NULL AND staged_at IS NULL AND cancelled_at IS NULL AND final_record_id IS NULL`);
      d.exec("DROP INDEX IF EXISTS idx_operator_requests_staged");
    }
    d.exec(`CREATE INDEX IF NOT EXISTS idx_operator_requests_staged ON operator_request_deliveries(staged_at)
      WHERE final_record_id IS NULL AND staged_at IS NOT NULL`);
    addColumn(d, "pending_turns", "operator_scan_file", "TEXT");
    addColumn(d, "pending_turns", "operator_scan_offset", "INTEGER");
    d.exec(`CREATE INDEX IF NOT EXISTS idx_operator_reply_scan_session ON operator_request_deliveries(session_id)
      WHERE final_record_id IS NULL AND cancelled_at IS NULL`);
    addColumn(d, "operator_request_deliveries", "work_started_at", "INTEGER");
    addColumn(d, "operator_request_deliveries", "work_turn_ended_at", "INTEGER");
    addColumn(d, "operator_request_deliveries", "legacy_final_hash", "TEXT");
    addColumn(d, "operator_request_deliveries", "proposed_final_hash", "TEXT");
    if (addColumn(d, "operator_request_deliveries", "legacy_untagged_hash", "TEXT")) {
      // v87 stored provisional ordinary prose as a bare digest and tagged prose as digest/id.
      d.exec(`UPDATE operator_request_deliveries SET legacy_untagged_hash = legacy_final_hash, legacy_final_hash = NULL
        WHERE final_record_id IS NULL AND receipt IS NULL AND proposed_final_hash IS NULL
          AND native_reply_cursor LIKE 'turn:%' AND instr(legacy_final_hash, '/') = 0`);
    }
    addColumn(d, "pending_turns", "operator_initial_identity", "TEXT");
    addColumn(d, "pending_turns", "answer_command", "INTEGER");
    addColumn(d, "pending_turns", "answer_choice", "INTEGER");
    if (databaseSchemaVersion(d) < 80) {
      // SDK reply bindings keep the native conversation, cwd, episode and task across process restore.
      d.exec(`UPDATE operator_request_deliveries SET caller_identity = json_set(caller_identity, '$[0]', NULL)
        WHERE session_id LIKE 'sdk:%' AND final_record_id IS NULL AND json_valid(caller_identity)
          AND json_array_length(caller_identity) = 5 AND json_type(caller_identity, '$[0]') = 'integer'`);
      // Version 79 recorded the effective override as a checkbox. For a trailing command
      // followed by attachment paths it cannot prove a click. Keep the original send's
      // policy and restore that intent as editable words on recall.
      const choices = d.prepare("SELECT id, text FROM pending_turns WHERE answer_choice = 1 AND instr(text, char(10) || char(10)) > 0")
        .all() as Array<{ id: string; text: string }>;
      const restoreCommand = d.prepare("UPDATE pending_turns SET answer_command = 1, answer_choice = NULL WHERE id = ?");
      for (const { id, text } of choices) {
        if (explicitAnswerCommandV80(text)) continue;
        const split = text.lastIndexOf("\n\n");
        if (text.slice(split + 2).split("\n").every(line => /^"?\//u.test(line)) && explicitAnswerCommandV80(text.slice(0, split))) {
          restoreCommand.run(id);
        }
      }
    }
    addColumn(d, "pending_turns", "answer_policy", "TEXT");
    addColumn(d, "pending_turns", "operator_session_id", "TEXT");
    addColumn(d, "pending_turns", "operator_run_id", "TEXT");
    d.exec("COMMIT");
  } catch (error) {
    d.exec("ROLLBACK");
    throw error;
  }
}

/** Freeze the historical public ID once, before any reader uses the new schema. */
function migrateTextArtifactCitations(d: DatabaseSync): void {
  const citation = d.prepare(
    `SELECT "notnull" AS required FROM pragma_table_info('workflow_submission_text_artifacts') WHERE name = 'citation_id'`,
  ).get();
  const indexes = `
    CREATE INDEX IF NOT EXISTS idx_workflow_submission_text_artifacts_submission
      ON workflow_submission_text_artifacts(submission_id, ordinal);
    CREATE INDEX IF NOT EXISTS idx_workflow_submission_text_artifacts_availability
      ON workflow_submission_text_artifacts(availability, created_at, id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_submission_text_citation
      ON workflow_submission_text_artifacts(submission_id, citation_id);
  `;
  if (citation?.required) {
    d.exec(indexes);
    return;
  }
  // SQLite cannot add a required column with a row-dependent default. Rebuild so
  // upgraded and fresh databases enforce the same constraint on subsequent writes.
  const publishedId = citation ? "COALESCE(citation_id, id)" : "id";
  const fields = `submission_id, staging_id, ordinal, display_name, caption, repository_scope,
    mime_type, bytes, sha256, content, availability, pruned_at, inherited_from_submission_id,
    origin_round, origin_repository_fingerprint, created_at`;
  d.exec("BEGIN IMMEDIATE");
  try {
    d.exec(`ALTER TABLE workflow_submission_text_artifacts RENAME TO workflow_text_artifacts_before_citations;
      ${CREATE_SUBMISSION_TEXT_ARTIFACTS}
      INSERT INTO workflow_submission_text_artifacts (id, citation_id, ${fields})
        SELECT id, ${publishedId}, ${fields} FROM workflow_text_artifacts_before_citations;
      DROP TABLE workflow_text_artifacts_before_citations;`);
    d.exec(indexes);
    d.exec("COMMIT");
  } catch (error) {
    d.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Schema migrations, run once per open after the CREATE TABLEs. Each must be
 * idempotent - this block runs on every start, not just on an upgrade.
 */
function createStorageLedgerTables(d: DatabaseSync): void {
  d.exec(`
    CREATE TABLE IF NOT EXISTS storage_units (
      key TEXT PRIMARY KEY, bytes INTEGER NOT NULL, measured_at INTEGER NOT NULL,
      source TEXT NOT NULL, walk_ms INTEGER, interval_ms INTEGER
    );
    CREATE TABLE IF NOT EXISTS storage_top_level_directories (
      key TEXT PRIMARY KEY REFERENCES storage_units(key) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS storage_reconciles (
      id INTEGER PRIMARY KEY AUTOINCREMENT, started_at INTEGER NOT NULL, finished_at INTEGER,
      trigger TEXT NOT NULL, outcome TEXT NOT NULL, walked_bytes INTEGER, ledger_bytes INTEGER,
      drift_bytes INTEGER, abs_drift_bytes INTEGER, detail_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS storage_schedule (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), baseline INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS storage_retained_walk (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      updated_at INTEGER NOT NULL, measurement_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS storage_ledger_update (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS storage_ledger_adoption (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      started_at INTEGER NOT NULL, finished_at INTEGER NOT NULL
    );
    INSERT INTO storage_ledger_adoption (singleton, started_at, finished_at)
      SELECT 1, started_at, finished_at FROM storage_reconciles
      WHERE NOT EXISTS (SELECT 1 FROM storage_ledger_adoption)
        AND finished_at IS NOT NULL AND json_extract(detail_json, '$.adopted') = 1
      ORDER BY id DESC LIMIT 1;
  `);
  addColumn(d, "storage_schedule", "owner_generation", "TEXT");
  addColumn(d, "storage_schedule", "handed_off", "INTEGER NOT NULL DEFAULT 0");
}

function migrate(d: DatabaseSync): void {
  if (databaseSchemaVersion(d) < 101) createStorageLedgerTables(d);
  // Preview databases already have these tables. Enforce the key invariant there
  // without rebuilding tables that own outstanding removal charges.
  if (databaseSchemaVersion(d) < 85) {
    for (const [table, key] of [
      ["workflow_repository_manifest_objects", "digest"],
      ["workflow_repository_digest_removals", "id"],
      ["workflow_repository_removal_files", "removal_id"],
    ] as const) {
      if (d.prepare(`SELECT 1 FROM pragma_table_info(?) WHERE name=? AND "notnull"=0`).get(table, key)) {
        for (const [suffix, event] of [["insert", "INSERT"], ["update", `UPDATE OF ${key}`]]) {
          d.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_require_key_${suffix} BEFORE ${event} ON ${table}
            WHEN NEW.${key} IS NULL BEGIN SELECT RAISE(ABORT, 'repository key is required'); END`);
        }
      }
    }
  }
  addColumn(d, "workflow_repository_manifest_objects", "published_device", "TEXT");
  addColumn(d, "workflow_repository_manifest_objects", "published_inode", "TEXT");
  addColumn(d, "workflow_repository_removal_files", "verified", "INTEGER NOT NULL DEFAULT 0");
  addColumn(d, "workflow_repository_digest_removals", "directory_removed", "INTEGER NOT NULL DEFAULT 0");
  addColumn(d, "workflow_repository_digest_removals", "quarantined", "INTEGER NOT NULL DEFAULT 0");
  addColumn(d, "workflow_repository_digest_removals", "rollback_nonce", "TEXT");
  addColumn(d, "workflow_repository_digest_removals", "rollback_entry", "TEXT NOT NULL DEFAULT 'previous'");
  addColumn(d, "workflow_repository_digest_removals", "rollback_phase", "TEXT NOT NULL DEFAULT 'reserved'");
  addColumn(d, "workflow_repository_digest_removals", "receipt_inode", "TEXT");
  addColumn(d, "workflow_repository_digest_removals", "transit_guard", "TEXT");
  addColumn(d, "workflow_repository_digest_removals", "transit_revision", "INTEGER NOT NULL DEFAULT 0");
  d.exec("CREATE INDEX IF NOT EXISTS idx_repository_removal_transit ON workflow_repository_digest_removals(transit_guard) WHERE transit_guard IS NOT NULL");
  addColumn(d, "terminal_launch_warnings", "unread_names", "TEXT");
  addColumn(d, "workflow_versions", "source_snapshot_fingerprint", "TEXT");
  const pending = d.prepare(`SELECT id, graph_json FROM workflow_versions
    WHERE source_snapshot_fingerprint IS NULL AND id > ? ORDER BY id LIMIT 32`);
  const setFingerprint = d.prepare("UPDATE workflow_versions SET source_snapshot_fingerprint=? WHERE id=?");
  let after = "";
  for (;;) {
    const rows = pending.all(after);
    if (!rows.length) break;
    for (const row of rows) {
      const raw = String(row.graph_json);
      let fingerprint: string;
      try {
        fingerprint = workflowGraphFingerprint(JSON.parse(raw));
      } catch {
        // Preserve unreadable historical rows for diagnosis without blocking database startup.
        fingerprint = "unreadable:" + createHash("sha256").update(raw).digest("hex");
      }
      after = String(row.id);
      setFingerprint.run(fingerprint, after);
    }
  }
  d.exec(`DROP INDEX IF EXISTS idx_workflow_versions_draft;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_versions_snapshot
      ON workflow_versions(workflow_id, source_draft_revision, source_snapshot_fingerprint)`);
  addColumn(d, "personas", "repository_access", "TEXT NOT NULL DEFAULT 'none' CHECK(repository_access IN ('none','read'))");
  d.exec(`
    CREATE TABLE IF NOT EXISTS persona_builtin_overrides (
    persona_id TEXT PRIMARY KEY,
    repository_access TEXT NOT NULL CHECK(repository_access IN ('none','read')),
    revision INTEGER NOT NULL
  )`);

  migrateHomeDispatch(d);
  migrateTaskWorkUnit(d);
  migrateLaunchWorkUnits(d);
  // Added within version 41, before it shipped: a database this branch already opened lacks it.
  addColumn(d, "session_review_deliveries", "handed_at", "INTEGER");
  addColumn(d, "task_worktree_retention", "retention_ms", "INTEGER NOT NULL DEFAULT 2592000000");
  addColumn(d, "task_worktree_retention", "unowned_since", "INTEGER");
  addColumn(d, "tasks", "workspace_kind", "TEXT");
  addColumn(d, "tasks", "hibernation", "TEXT");
  addColumn(d, "resident_runs", "workspace_dir", "TEXT");
  addColumn(d, "resident_runs", "launch_repo_spelling", "TEXT NOT NULL DEFAULT ''");
  addColumn(d, "resident_runs", "launch_extra_repo_spellings", "TEXT NOT NULL DEFAULT '[]'");
  addColumn(d, "resident_runs", "loop_state", "TEXT NOT NULL DEFAULT 'waiting'");
  addColumn(d, "resident_runs", "iteration", "INTEGER NOT NULL DEFAULT 0");
  addColumn(d, "resident_runs", "last_seq", "INTEGER NOT NULL DEFAULT 0");
  for (const column of ["next_wake_at", "consumed_generation", "wake_request_delay_s", "wake_request_generation"]) {
    addColumn(d, "resident_runs", column, "INTEGER");
  }
  for (const column of ["pause_reason", "wake_reason", "wake_request_reason"]) {
    addColumn(d, "resident_runs", column, "TEXT");
  }
  d.exec(`
    CREATE TABLE IF NOT EXISTS resident_iterations (
      run_id TEXT NOT NULL REFERENCES resident_runs(id) ON DELETE CASCADE, seq INTEGER NOT NULL,
      trigger TEXT NOT NULL, delivery TEXT NOT NULL, transcript_offset INTEGER,
      claimed_at INTEGER NOT NULL, sent_at INTEGER, PRIMARY KEY (run_id, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_resident_iterations_window ON resident_iterations(run_id, claimed_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_resident_iterations_claim ON resident_iterations(run_id) WHERE delivery = 'claimed';
    CREATE TABLE IF NOT EXISTS resident_pacing_calls (
      run_id TEXT NOT NULL REFERENCES resident_runs(id) ON DELETE CASCADE, call_id TEXT NOT NULL,
      receipt TEXT NOT NULL, recorded_at INTEGER NOT NULL, PRIMARY KEY (run_id, call_id)
    );
  `);
  addColumn(d, "resident_iterations", "conversation_key", "TEXT");
  addColumn(d, "resident_iterations", "message_id", "TEXT");
  addColumn(d, "resident_iterations", "message_ts", "INTEGER");
  // A resident's proposed instruction changes, bound to the review that shows them. The review
  // is what the human answers; this row is what the answer applies, so a proposal survives a
  // daemon restart exactly as long as its review does. `outcome` is written in the same
  // transaction as the review's resolution and never rewritten.
  d.exec(`
    CREATE TABLE IF NOT EXISTS resident_instruction_proposals (
      review_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      profile_revision INTEGER NOT NULL,
      persona_id TEXT,
      persona_revision INTEGER,
      proposal TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      outcome TEXT,
      settled_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_resident_instruction_proposals_profile
      ON resident_instruction_proposals(profile_id, created_at);
  `);

  // Nullable with no default: a run launched before these existed reads as never granted.
  addColumn(d, "resident_runs", "control_authorized_at", "INTEGER");
  addColumn(d, "resident_runs", "control_conversation_id", "TEXT");
  addColumn(d, "resident_runs", "control_cwd", "TEXT");
  addColumn(d, "resident_runs", "control_episode_id", "TEXT");
  // When the run's MCP snapshot was taken. NULL on a run launched before snapshots existed,
  // which keeps the native MCP behaviour it launched with; set (even for an empty set) on
  // every run since, which starts exactly its snapshot.
  addColumn(d, "resident_runs", "mcp_snapshot_at", "INTEGER");
  // Run now pressed while the resident was busy: fires once on the next idle observation.
  addColumn(d, "resident_runs", "run_requested_at", "INTEGER");
  // Consecutive failed compactions before a wake; reset by a measured success or Resume.
  addColumn(d, "resident_runs", "compaction_failures", "INTEGER NOT NULL DEFAULT 0");
  // Compactions of the run's conversation, and the newest one a delivered wake has restated
  // the standing task after. Zero on every existing run, which owes nothing until it compacts.
  addColumn(d, "resident_runs", "compaction_epoch", "INTEGER NOT NULL DEFAULT 0");
  addColumn(d, "resident_runs", "reanchored_epoch", "INTEGER NOT NULL DEFAULT 0");
  // A wake's exact text when it restated the standing task, and the compaction it restated
  // after. NULL on every other wake, whose text is still its marker and the loop prompt.
  addColumn(d, "resident_iterations", "wake_text", "TEXT");
  addColumn(d, "resident_iterations", "reanchor_epoch", "INTEGER");
  addColumn(d, "pending_turns", "delivery_mode", "TEXT NOT NULL DEFAULT 'after-turn'");
  addColumn(d, "pending_turns", "spoken_words", "TEXT");
  migrateOperatorDeliveries(d);
  addColumn(d, "pending_turns", "composed_at", "INTEGER");
  addColumn(d, "pending_turns", "spoken_handoff_key", "TEXT");
  addColumn(d, "pending_turns", "spoken_handoff_generation", "INTEGER");
  addColumn(d, "pending_turns", "spoken_handoff_at", "INTEGER");
  d.exec("CREATE INDEX IF NOT EXISTS idx_pending_spoken_handoff ON pending_turns(spoken_handoff_key) WHERE spoken_handoff_key IS NOT NULL");
  addColumn(d, "pending_turns", "spoken_reservation_id", "TEXT");
  addColumn(d, "pending_turns", "spoken_claim_id", "TEXT");
  addColumn(d, "pending_turns", "spoken_requires_guard", "INTEGER");
  addColumn(d, "session_other_sends", "spoken_boundary", "TEXT");
  addColumn(d, "pending_turns", "spoken_proof_failures", "INTEGER NOT NULL DEFAULT 0");
  addColumn(d, "session_spoken_turns", "outbox_turn_id", "TEXT");
  if (databaseSchemaVersion(d) < 61) {
    d.exec(`INSERT OR IGNORE INTO spoken_outbox_ids SELECT id FROM pending_turns WHERE spoken_words IS NOT NULL;
      INSERT OR IGNORE INTO spoken_outbox_ids SELECT outbox_turn_id FROM session_spoken_turns WHERE outbox_turn_id IS NOT NULL;`);
  }
  addColumn(d, "session_spoken_turns", "outbox_revision", "INTEGER");
  addColumn(d, "session_spoken_turns", "transcript_boundary", "TEXT");
  addColumn(d, "session_spoken_turns", "transcript_agent", "TEXT");
  addColumn(d, "session_spoken_turns", "transcript_cwd", "TEXT");
  addColumn(d, "session_spoken_turns", "transcript_path", "TEXT");
  addColumn(d, "session_spoken_turns", "runtime_confirmed_at", "INTEGER");
  addColumn(d, "session_spoken_turns", "text_receipt_order", "INTEGER");
  d.exec("CREATE INDEX IF NOT EXISTS idx_spoken_text_receipt ON session_spoken_turns(note_key, text_receipt_order) WHERE text_receipt_order IS NOT NULL");
  addColumn(d, "session_spoken_turns", "abandoned_at", "INTEGER");
  d.exec("CREATE INDEX IF NOT EXISTS idx_spoken_abandoned ON session_spoken_turns(abandoned_at) WHERE abandoned_at IS NOT NULL");
  d.exec("CREATE INDEX IF NOT EXISTS idx_spoken_unbound_confirmed ON session_spoken_turns(runtime_confirmed_at) WHERE message_id IS NULL AND runtime_confirmed_at IS NOT NULL");
  d.exec("CREATE INDEX IF NOT EXISTS idx_spoken_unobserved_sdk ON session_spoken_turns(runtime_confirmed_at) WHERE message_id = id AND message_ts IS NULL AND runtime_confirmed_at IS NOT NULL");
  addColumn(d, "session_work_cycles", "spoken_hold", "INTEGER NOT NULL DEFAULT 0");
  addColumn(d, "session_work_cycles", "spoken_hold_since", "INTEGER");
  addColumn(d, "pending_turns", "deadline_at", "INTEGER");
  addColumn(d, "pending_turns", "interrupt_attempted_at", "INTEGER");
  addColumn(d, "task_session_closures", "retired_at", "INTEGER");
  migrateWorktreeOrdinalHighWater(d);
  addColumn(d, "worktree_slots", "task_claim_lease_id", "TEXT");
  addColumn(d, "worktree_slots", "task_claim_dispatch", "INTEGER");
  if (hasColumn(d, "task_kill_receipt_leases", "referenced")) {
    d.exec("ALTER TABLE task_kill_receipt_leases DROP COLUMN referenced");
  }
  addColumn(d, "worktree_slots", "terminal_registration", "TEXT");
  addColumn(d, "worktree_slots", "killed_task_attempt", "TEXT");
  addColumn(d, "worktree_slots", "released_task_dispatch", "INTEGER");
  // Dependency claims. Null on every existing slot, which is exact: no slot was ever claimed
  // before these columns existed, so each one's next claim runs every step.
  addColumn(d, "worktree_slots", "deps_state", "TEXT");
  addColumn(d, "worktree_slots", "deps_fingerprint", "TEXT");
  addColumn(d, "worktree_slots", "deps_fingerprint_sha", "TEXT");
  addColumn(d, "worktree_slots", "deps_installed_roots", "TEXT");
  addColumn(d, "worktree_slots", "returned_install_proof", "TEXT");
  addColumn(d, "worktree_slots", "deps_claimed_at", "INTEGER");
  addColumn(d, "worktree_slots", "deps_last_error", "TEXT");
  migrateWorktreeQuarantineCategory(d);
  addColumn(d, "worktree_slots", "quarantined_at", "INTEGER");

  // HTML preview comments originally persisted only a line-wide quote. When compact HTML
  // puts several elements on one line, that cannot distinguish a paragraph from its inline
  // child. Existing rows remain nullable and keep the legacy resolver; new rows carry the
  // server-validated browser path plus the exact element source used to validate it.
  addColumn(d, "file_comment_threads", "html_block_path", "TEXT");
  addColumn(d, "file_comment_threads", "html_block_quote", "TEXT");

  // Which file each pipeline run's events offset indexes into. Added after `pipeline_runs`
  // shipped, so an existing row carries the empty-string default - which is exact: those
  // rows were written by a build that recorded no identity. The tail treats an empty
  // identity beside a NONZERO offset as an unverifiable cursor and rebuilds that run from
  // byte zero once, which costs one extra read and recomputes the token total from the
  // ledger rather than trusting a figure accumulated by a build that could not tell a
  // replaced ledger from an appended one.
  addColumn(d, "pipeline_runs", "events_identity", "TEXT NOT NULL DEFAULT ''");

  // The other path's coordinate for an event this one already recorded. Nullable with no
  // default, which is exact for every existing row: a build without this column recorded no
  // second observation, so "the other path has not been seen here" is the truth about all of
  // them - and it leaves each of those rows claimable, which is what lets a ledger written by
  // that build converge normally from the next pass on.
  addColumn(d, "pipeline_events", "also_seq", "INTEGER");
  // And the index that used to make a repeated event impossible. Dropped rather than left
  // beside its replacement: while it exists, the second occurrence of a byte-identical event
  // is still refused by SQLite before `appendPipelineEvents` can store it, so an upgraded
  // database would keep the defect the column above exists to fix.
  d.exec(`DROP INDEX IF EXISTS idx_pipeline_events_identity`);

  // An embedded driver can be relaunched from `status` plus `agent_session_id`, but those
  // facts cannot say whether the old process died in the middle of a turn. Existing rows
  // default idle: no older build recorded proof that they owe an automatic continuation.
  addColumn(d, "sdk_sessions", "turn_in_progress", "INTEGER NOT NULL DEFAULT 0");

  // The operator's own name for an embedded session. Nullable with NO default, and that is
  // exact rather than convenient: every row written before this column existed was named by
  // derivation, which is precisely what NULL means here, so an upgraded database keeps
  // deriving until someone actually renames a card.
  addColumn(d, "sdk_sessions", "display_name", "TEXT");

  // A completed event stream is not child-exit proof. Older rows have no captured lifetime.
  addColumn(d, "sdk_sessions", "recovery_process_json", "TEXT");
  addColumn(d, "sdk_sessions", "resident_compaction_token_limit", "INTEGER");
  // The task's advisor pin, kept on the driver row so a relaunch renders the same flag
  // layer the first launch did. NULL inherits, which is what every older row did.
  addColumn(d, "sdk_sessions", "advisor_model", "TEXT");
  // Consecutive restores that deferred this row because its decision tool could not be
  // confirmed (`ResumeDeferred` in sdk/supervisor.ts). Bounded there, so a bundle that never
  // builds turns into a visible refusal instead of a silent retry on every restart. 0 on
  // every older row, which is what they all were.
  addColumn(d, "sdk_sessions", "resume_deferrals", "INTEGER NOT NULL DEFAULT 0");
  addColumn(d, "sdk_sessions", "extra_dirs_json", "TEXT");

  // Phase 3 pins the compatibility facts used by explicit reattachment and records the
  // actual provider/model selected when each Persona attempt starts. Existing Phase 1/2
  // databases can contain table shells but no executable bindings, so empty identity
  // defaults truthfully mean "not captured by an executable build".
  addColumn(d, "workflow_bindings", "session_agent", "TEXT NOT NULL DEFAULT ''");
  addColumn(d, "workflow_bindings", "session_name", "TEXT NOT NULL DEFAULT ''");
  addColumn(d, "workflow_bindings", "session_cwd", "TEXT");
  addColumn(d, "workflow_bindings", "session_repo_root", "TEXT");
  addColumn(d, "workflow_bindings", "has_run", "INTEGER NOT NULL DEFAULT 0");
  // The cleanup preview also used version 91, before it had this marker or trigger.
  // The trigger is installed after the backfill, so an interrupted upgrade can retry.
  const bindingsVersion = databaseSchemaVersion(d);
  if (bindingsVersion < 91 || (bindingsVersion === 91 && !d.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='workflow_binding_mark_run'",
  ).get())) {
    d.exec(`UPDATE workflow_bindings SET has_run = 1 WHERE has_run = 0 AND EXISTS (
      SELECT 1 FROM workflow_runs r WHERE r.binding_id = workflow_bindings.id)`);
  }
  // Both manual submissions and Foreman claims insert the run in a transaction.
  // The marker commits with that insert and survives retention on this binding.
  d.exec(`CREATE TRIGGER IF NOT EXISTS workflow_binding_mark_run AFTER INSERT ON workflow_runs
    BEGIN UPDATE workflow_bindings SET has_run = 1 WHERE id = NEW.binding_id AND has_run = 0; END`);

  // ---- The binding's repository dimension ---------------------------------------------
  //
  // A conversation owns one active binding PER REPOSITORY, so a multi-repo task's session
  // can run one full review per repository it changed. `repo_root` is that second key
  // column: empty string for the session's own checkout, a secondary repository's root
  // otherwise.
  //
  // NOT NULL DEFAULT '' is exact rather than convenient, and it is the entire backfill.
  // Every binding written before this column existed reviewed the session's own checkout,
  // which is precisely what the empty string means, so SQLite's own ALTER fills each row
  // with the true value and no UPDATE follows. Nullable would have been wrong twice over: a
  // pre-feature row would carry "unknown" rather than a fact, and SQLite treats nulls as
  // distinct in a unique index - two active bindings per conversation, which is the
  // invariant this widens rather than removes. Backfilling from `session_repo_root` instead
  // was rejected for the same reason: that column is nullable, so a session outside a
  // repository would land a null in the key.
  addColumn(d, "workflow_bindings", "repo_root", "TEXT NOT NULL DEFAULT ''");
  // The index replacement, both halves, in this order and only here - the
  // idx_workflow_submissions_segment idiom above, for the same reason. Dropped by exact
  // name after the column exists, and both statements idempotent: on a fresh database the
  // dropped name was never used, and on an upgraded one it cannot come back.
  //
  // A single-repo fleet's rows all carry '', so the widened index refuses exactly what the
  // narrow one refused: a second active binding on one conversation.
  d.exec(`DROP INDEX IF EXISTS idx_workflow_bindings_active_note;`);
  d.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_bindings_active_note_repo
      ON workflow_bindings(note_key, repo_root) WHERE state = 'active';
  `);

  addColumn(d, "workflow_node_attempts", "runner_id", "TEXT");
  addColumn(d, "workflow_node_attempts", "model_id", "TEXT");
  // Phase 6 retention markers are nullable because pre-retention rows contain full
  // evidence and delivery payloads. The sweep fills them only after its transaction
  // has appended the durable audit event and compacted that exact run family.
  addColumn(d, "workflow_runs", "evidence_pruned_at", "INTEGER");
  addColumn(d, "workflow_runs", "publication_handoff_generation", "INTEGER");
  addColumn(d, "workflow_runs", "publication_ci_generation", "INTEGER");
  addColumn(d, "workflow_delivery_turns", "discarded_at", "INTEGER");
  d.exec("CREATE INDEX IF NOT EXISTS idx_workflow_discarded_turns ON workflow_delivery_turns(discarded_at) WHERE discarded_at IS NOT NULL");
  addColumn(d, "workflow_deliveries", "payload_pruned_at", "INTEGER");
  addColumn(d, "workflow_deliveries", "has_transcript_receipt", "INTEGER NOT NULL DEFAULT 0");
  if (databaseSchemaVersion(d) < 58) {
    d.exec(`UPDATE workflow_deliveries SET has_transcript_receipt = 1
      WHERE id IN (SELECT delivery_id FROM workflow_delivery_turns WHERE discarded_at IS NULL)`);
  }
  d.exec(`
    CREATE INDEX IF NOT EXISTS idx_workflow_receipt_window
      ON workflow_deliveries(note_key, session_id, delivered_at DESC, id DESC)
      WHERE has_transcript_receipt = 1 AND payload_pruned_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_workflow_receipt_unresolved
      ON workflow_deliveries(note_key, session_id, state, updated_at)
      WHERE has_transcript_receipt = 1 AND payload_pruned_at IS NULL AND delivered_at IS NULL;
    CREATE TRIGGER IF NOT EXISTS workflow_receipt_inserted AFTER INSERT ON workflow_delivery_turns
      WHEN NEW.discarded_at IS NULL BEGIN
        UPDATE workflow_deliveries SET has_transcript_receipt = 1 WHERE id = NEW.delivery_id;
      END;
    CREATE TRIGGER IF NOT EXISTS workflow_receipt_removed AFTER DELETE ON workflow_delivery_turns
      WHEN OLD.discarded_at IS NULL BEGIN
        UPDATE workflow_deliveries SET has_transcript_receipt = EXISTS(
          SELECT 1 FROM workflow_delivery_turns WHERE delivery_id = OLD.delivery_id AND discarded_at IS NULL
        ) WHERE id = OLD.delivery_id;
      END;
    CREATE TRIGGER IF NOT EXISTS workflow_receipt_discarded AFTER UPDATE OF discarded_at ON workflow_delivery_turns
      WHEN OLD.discarded_at IS NULL AND NEW.discarded_at IS NOT NULL BEGIN
        UPDATE workflow_deliveries SET has_transcript_receipt = EXISTS(
          SELECT 1 FROM workflow_delivery_turns WHERE delivery_id = OLD.delivery_id AND discarded_at IS NULL
        ) WHERE id = OLD.delivery_id;
      END;
    CREATE INDEX IF NOT EXISTS idx_workflow_deliveries_transcript_attribution
      ON workflow_deliveries(session_id, note_key, delivered_at DESC)
      WHERE delivered_at IS NOT NULL AND payload_pruned_at IS NULL;
  `);
  // Per-run operator-disabled verdict nodes (auto-pass). Nullable with no default: a run
  // written before the column existed genuinely had nothing disabled, and NULL is exactly
  // that. It lives on the run rather than the immutable version because the disable is
  // scoped to one run and must never leak into other runs of the same published workflow.
  addColumn(d, "workflow_runs", "disabled_nodes_json", "TEXT");
  // Persistent operator feedback for Persona nodes is run-scoped and editable. Historical
  // attempts snapshot the bytes they used separately, so changing this active set never
  // rewrites a completed review.
  addColumn(d, "workflow_runs", "persona_directives_json", "TEXT");

  // ---- Command run budgets ------------------------------------------------------------
  //
  // How many times one Command may execute inside a single run. NOT NULL DEFAULT 1 gives an
  // upgrading catalog the same budget a fresh install gets - deliberately a behaviour change,
  // since a gate that re-ran on every repair round is the cost this bounds - and it needs no
  // backfill because the default IS the migrated value for every existing slot.
  addColumn(d, "workflow_commands", "max_runs", "INTEGER NOT NULL DEFAULT 1");
  addColumn(d, "workflow_commands", "timeout_ms", "INTEGER");
  addColumn(d, "workflow_commands", "on_unavailable", "TEXT NOT NULL DEFAULT 'skip'");
  addColumn(d, "workflow_commands", "on_budget_exhausted", "TEXT NOT NULL DEFAULT 'skip'");
  addColumn(d, "workflow_commands", "inspector_severity", "TEXT");
  // One attempt's claim on a Command's per-run execution budget. Nullable with no default and
  // no backfill: an attempt written before this column existed reserved nothing, and inventing
  // a reservation for it would spend a budget against work whose cost is already paid.
  addColumn(d, "workflow_node_attempts", "check_run_slot", "TEXT");
  // Where the run's command budget starts counting from, as a repair round number.
  //
  // Nullable with no default, and the two absences mean the same thing on purpose: a run
  // written before this column existed, and a run nobody has granted rounds to, both count
  // every execution the run has ever made. A grant or a full restart writes the round its
  // new submission will carry, which is what makes those two escape hatches able to buy a
  // real re-validation instead of handing an operator more rounds that all skip the gate.
  addColumn(d, "workflow_runs", "check_budget_epoch_round", "INTEGER");

  // ---- Run intent snapshot --------------------------------------------------------------
  //
  // The human's ask, frozen when the run is created, and the acceptance criteria compacted
  // once from it. Both nullable with no default and no backfill, and the absence is load
  // bearing rather than a gap to fill in later: a run created before these columns existed
  // was reviewed against the LIVE session Goal, and the only honest snapshot of what it was
  // asked for at creation is gone. Reading the Goal now to fill it in would freeze whatever
  // the run has since been told - which is precisely the substitution the snapshot exists to
  // prevent - so a pre-migration run keeps the live-read path for its whole life and only new
  // runs freeze.
  addColumn(d, "workflow_runs", "intent_json", "TEXT");
  addColumn(d, "workflow_runs", "run_criteria_json", "TEXT");

  // ---- Goal provenance verdict ----------------------------------------------------------
  //
  // What KIND of ask the run above froze, written by the same transaction that inserts the
  // run. Nullable, no default and NO BACKFILL, and the absence means "never classified"
  // rather than "healthy": the verdict describes the moment of a freeze, and inventing one
  // now for a row frozen last year would make the record claim something nobody measured.
  // A separate axis from the intent state beside it - `unreadable` means the row is damaged,
  // this means the row is intact and suspicious - so it is a column of its own rather than a
  // value folded into the other.
  addColumn(d, "workflow_runs", "intent_provenance_json", "TEXT");

  // ---- Resumption failure streak --------------------------------------------------------
  //
  // The consecutive failures the resumption sweep has seen for one run, on either branch: a
  // parked `waiting_for_session` run or an evidence-readiness handoff, told apart by the
  // stored kind. Two counts: the run of one identical reason, and every failure whatever the
  // reason. Only the parked-run streak blocks, after `RESUMPTION_FAILURE_BLOCK_AFTER`
  // identical failures or `RESUMPTION_FAILURE_BLOCK_AFTER_ANY` of any reason, and storing it
  // is what lets those counts survive daemon restarts; a readiness streak only paces the
  // summarized log lines and Timeline entries.
  // Nullable with no default and no backfill: a run written before this column existed has
  // no streak, which is exactly what it had in memory.
  addColumn(d, "workflow_runs", "resumption_failure_json", "TEXT");
  d.exec(`CREATE INDEX IF NOT EXISTS ${RESUMPTION_INDEX.name}
    ON workflow_runs(updated_at DESC, id DESC) WHERE ${RESUMPTION_INDEX.predicate};
    DROP INDEX IF EXISTS idx_workflow_runs_resumption;
    DROP INDEX IF EXISTS idx_workflow_runs_resumption_v79`);
  // A parked run's streak ends with the parked state, in the same write that ends it, whoever
  // makes that write. Without this, a run that left `waiting_for_session` and came back before
  // the sweep next looked would carry its old count into the new parked state.
  d.exec(`
    CREATE TRIGGER IF NOT EXISTS workflow_run_resumption_streak_leaves_parked
    AFTER UPDATE OF status ON workflow_runs
    WHEN OLD.status = 'waiting_for_session' AND NEW.status <> 'waiting_for_session'
      AND NEW.resumption_failure_json IS NOT NULL
    BEGIN
      UPDATE workflow_runs SET resumption_failure_json = NULL WHERE id = NEW.id;
    END;
  `);

  // ---- SessionAction continuation segments -------------------------------------------
  //
  // `segment` splits one repair round into successive immutable evidence snapshots. NOT
  // NULL DEFAULT 0 is exact rather than convenient: every submission written before this
  // column existed WAS the round's only evidence, so zero is what it genuinely is, and no
  // id changes. The three continuation columns are nullable with no default for the mirror
  // reason - a pre-feature row continued nothing.
  addColumn(d, "workflow_submissions", "segment", "INTEGER NOT NULL DEFAULT 0");
  addColumn(d, "workflow_submissions", "parent_submission_id", "TEXT");
  addColumn(d, "workflow_submissions", "continuation_node_id", "TEXT");
  addColumn(d, "workflow_submissions", "continuation_node_attempt_id", "TEXT");
  // Phase 2 image evidence. Empty evidence groups preserve historical rows without
  // inventing a completion boundary, and generation zero means no staged set was observed.
  addColumn(d, "workflow_submissions", "evidence_group_key", "TEXT NOT NULL DEFAULT ''");
  addColumn(d, "workflow_submissions", "staged_image_generation", "INTEGER NOT NULL DEFAULT 0");
  migrateCoverageRetirements(d);
  d.exec("SAVEPOINT repository_probe_migration");
  try {
    if (addColumn(d, "workflow_submissions", "repository_probe_json", "TEXT")) {
      const update = d.prepare("UPDATE workflow_submissions SET repository_probe_json=? WHERE id=?");
      for (const row of d.prepare("SELECT id, context_json FROM workflow_submissions WHERE json_valid(context_json) ORDER BY rowid").iterate()) {
        const evidence = repositoryProbeEvidence(JSON.parse(String(row.context_json)));
        if (evidence) update.run(JSON.stringify(evidence), String(row.id));
      }
    }
    // Keep probe reads on compact index pages, including for rows with overflow payloads.
    d.exec(`CREATE INDEX IF NOT EXISTS idx_workflow_submission_probe
      ON workflow_submissions(id,round,evidence_fingerprint,repository_probe_json)`);
    d.exec("RELEASE repository_probe_migration");
  } catch (error) {
    d.exec("ROLLBACK TO repository_probe_migration; RELEASE repository_probe_migration");
    throw error;
  }
  // The same capture hashed without its transcript anchor, so "has the work changed since the
  // round that asked for a fix?" stops being answered by the submission's identity. Nullable
  // with no default and no backfill on purpose: a row written before this column existed has
  // no such hash, and inventing one would be inventing a comparison. The unchanged-evidence
  // guard falls back to the full fingerprint for those rows, which is exactly what it did
  // before, so an upgraded database keeps its historical behaviour on historical rows.
  addColumn(d, "workflow_submissions", "repository_fingerprint", "TEXT");
  addColumn(d, "workflow_submissions", "repository_snapshot_summary_json", "TEXT");
  addColumn(d, "workflow_evidence_owners", "continuation_packet", "TEXT");
  addColumn(d, "workflow_evidence_owners", "continuation_checkout", "TEXT");
  addColumn(d, "workflow_evidence_owners", "all_generation", "INTEGER NOT NULL DEFAULT 0");
  // Existing staged rows are images. The append-only kind lets text/log evidence share the
  // reservation and generation lifecycle without changing any historical row's meaning.
  addColumn(d, "workflow_evidence_staging", "evidence_kind", "TEXT NOT NULL DEFAULT 'image'");
  // Direct command evidence uses the same reservation lifecycle as path-backed logs, but the
  // bounded content is already present at registration and therefore must survive until capture.
  // NULL means every historical row and every path/image source exactly as before.
  addColumn(d, "workflow_evidence_staging", "inline_content", "TEXT");
  // Command status is structured evidence metadata. Keeping it beside the immutable content
  // prevents compaction from reverse-parsing a human-readable retained artifact.
  addColumn(d, "workflow_evidence_staging", "command_exit_code", "INTEGER");
  // Evidence belongs to the resolved human-intent episode current at registration.
  // NULL preserves legacy rows and unresolved intent without inventing provenance.
  addColumn(d, "workflow_evidence_staging", "episode_key", "TEXT");
  // Evidence carried into a later submission instead of re-collected. Three columns rather
  // than one flag because a Persona judging staleness needs to know WHEN the bytes were
  // captured and against WHICH tree, not merely that they were not captured here. NULL on
  // every historical row, which is exactly what those rows are: self-captured.
  //
  // All three follow the ORIGINAL capture through any number of carries, so a three-round-old
  // screenshot still names the submission and round that took it rather than the one that last
  // passed it along. They move together or the record contradicts itself.
  for (const table of ["workflow_submission_images", "workflow_submission_text_artifacts"]) {
    addColumn(d, table, "inherited_from_submission_id", "TEXT");
    addColumn(d, table, "origin_round", "INTEGER");
    addColumn(d, table, "origin_repository_fingerprint", "TEXT");
  }
  migrateTextArtifactCitations(d);
  // Coverage carries the same provenance for a different reason. A carried claim is retained
  // in full, and this column is what lets readiness tell a claim the author declared HERE from
  // the ancestry standing behind it, rather than reading the two as competing declarations.
  addColumn(d, "workflow_submission_evidence_coverage", "inherited_from_submission_id", "TEXT");
  // A claim may now name the canonical criterion it answers rather than being matched back by
  // prose. Both halves of the coverage lifecycle carry it, because a staged claim is what a
  // submission freezes and the mapping has to survive that copy.
  addColumn(d, "workflow_evidence_coverage_staging", "criterion_id", "TEXT");
  addColumn(d, "workflow_submission_evidence_coverage", "criterion_id", "TEXT");
  // The caller id still identifies one mutable registration. Earlier versions can remain
  // applicable to siblings when that registration narrows its scope before their capture.
  // Replace the table's inline uniqueness constraint with a current-registration index.
  if (!(d.prepare("PRAGMA table_info(workflow_evidence_coverage_staging)").all() as Array<{ name: string }>)
    .some(column => column.name === "is_current")) {
    d.exec("BEGIN IMMEDIATE;");
    try {
      d.exec(`
        CREATE TABLE workflow_evidence_coverage_staging_versioned (
          id TEXT PRIMARY KEY, note_key TEXT NOT NULL, client_criterion_id TEXT NOT NULL,
          criterion TEXT NOT NULL, criterion_id TEXT, proof_class TEXT NOT NULL,
          repository_scope TEXT NOT NULL, source_root TEXT NOT NULL, links_json TEXT NOT NULL,
          episode_key TEXT, generation INTEGER NOT NULL, state TEXT NOT NULL,
          reserved_group_key TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          is_current INTEGER NOT NULL DEFAULT 1
        );
        INSERT INTO workflow_evidence_coverage_staging_versioned
          SELECT id, note_key, client_criterion_id, criterion, criterion_id, proof_class,
            repository_scope, source_root, links_json, episode_key, generation, state,
            reserved_group_key, created_at, updated_at, 1
          FROM workflow_evidence_coverage_staging;
        DROP TABLE workflow_evidence_coverage_staging;
        ALTER TABLE workflow_evidence_coverage_staging_versioned RENAME TO workflow_evidence_coverage_staging;
      `);
      d.exec("COMMIT;");
    } catch (error) {
      d.exec("ROLLBACK;");
      throw error;
    }
  }
  d.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_coverage_current
      ON workflow_evidence_coverage_staging(note_key, client_criterion_id) WHERE is_current = 1;
    CREATE INDEX IF NOT EXISTS idx_workflow_evidence_coverage_staging_owner
      ON workflow_evidence_coverage_staging(note_key, state, generation, created_at, id);
    CREATE INDEX IF NOT EXISTS idx_workflow_evidence_coverage_staging_reservation
      ON workflow_evidence_coverage_staging(reserved_group_key, state);
  `);
  // The one verified index replacement, both halves, in this order and only here.
  //
  // `idx_workflow_submissions_round` was UNIQUE on (run_id, round), and it is precisely what
  // makes a second evidence snapshot inside a repair round impossible - so it is dropped by
  // that exact name, after the column exists. The replacement is created here rather than in
  // the schema block above because that block runs FIRST and its CREATE TABLE is a no-op on
  // an existing database: an index over `segment` there would be built against a table that
  // does not have the column yet, and the daemon would fail to open every upgraded database.
  //
  // Both statements are idempotent, as every start of the daemon requires: on a fresh
  // database the dropped name was never used, and on an upgraded one it cannot come back.
  d.exec(`DROP INDEX IF EXISTS idx_workflow_submissions_round;`);
  d.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_submissions_segment
      ON workflow_submissions(run_id, round, segment);
    CREATE INDEX IF NOT EXISTS idx_workflow_submissions_evidence_group
      ON workflow_submissions(evidence_group_key, run_id);
  `);

  // Un-strand runs parked in the phase a string interpolation invented.
  //
  // The GitHub Inspector gate built its entry phase as `inspector_${waitReason}`, and one of
  // those reasons is itself `inspector_disabled` - so a run that reached the gate while
  // GitHub Inspector was switched off was written as `inspector_inspector_disabled`. Both
  // routes back into a blocked gate test for `inspector_disabled` exactly, so those runs are
  // permanently stopped: re-enabling GitHub Inspector never re-evaluates them and Recheck
  // refuses them. The writer is fixed; this is the rows it already wrote, and it must run here
  // because nothing else will ever look at them again.
  //
  // Narrow on purpose - one exact phase, one exact replacement, and the status is left alone,
  // because `blocked` is what a gate parked behind a disabled GitHub Inspector genuinely is.
  d.exec(`
    UPDATE workflow_runs
       SET current_phase = 'inspector_disabled'
     WHERE current_phase = 'inspector_inspector_disabled';
  `);

  // The action a waiting attempt is executing, frozen from the run's immutable version.
  addColumn(d, "workflow_node_attempts", "session_action_snapshot_json", "TEXT");
  // The exact active directive a Persona attempt claimed. Nullable means no feedback was
  // active at claim time; retries of the same attempt retain a non-null snapshot.
  addColumn(d, "workflow_node_attempts", "operator_directive_json", "TEXT");
  addColumn(d, "workflow_node_attempts", "check_evidence_json", "TEXT");
  addColumn(d, "workflow_node_attempts", "review_input_json", "TEXT");
  addColumn(d, "workflow_submissions", "local_inspector_comparison_json", "TEXT");
  addColumn(d, "workflow_submissions", "coderabbit_json", "TEXT");
  addColumn(d, "workflow_node_attempts", "review_rejections_json", "TEXT");

  // Where an imported Persona was read from, so an upstream edit can be SEEN rather than
  // silently adopted. Nullable with no default because a Persona authored in the editor
  // genuinely has no source file, and that is exactly what every pre-feature row is. No index:
  // provenance is read with the row it belongs to and never searched by.
  addColumn(d, "personas", "import_provenance_json", "TEXT");

  // The reasoning effort a Persona's calls ask for. Nullable with no default: NULL is the
  // provider's own default, which is exactly what every Persona written before it ran at.
  addColumn(d, "personas", "effort", "TEXT");
  // The effort a Persona call actually ran at, beside the runner and model it was resolved
  // with. NULL is the provider default, which every historical attempt and call ran at.
  addColumn(d, "workflow_node_attempts", "effort", "TEXT");
  // A configured effort the resolved model could not run, so the attempt ran at the provider
  // default. NULL whenever nothing was dropped, which every historical attempt is.
  addColumn(d, "workflow_node_attempts", "effort_unsupported", "TEXT");
  addColumn(d, "workflow_llm_calls", "effort", "TEXT");

  // The delivery-to-attempt link. Nullable with no default so every historical row - every
  // persona_feedback, inspector_feedback, unchanged_evidence_nudge and pr_handoff ever
  // written - stays valid and recoverable exactly as it is.
  addColumn(d, "workflow_deliveries", "node_attempt_id", "TEXT");
  d.exec(`
    -- Recovery reads "does this waiting attempt already own a delivery, and in what state?"
    CREATE INDEX IF NOT EXISTS idx_workflow_deliveries_attempt
      ON workflow_deliveries(node_attempt_id, state);
    -- At most ONE live packet per action attempt, enforced by the database rather than by
    -- whichever caller happened to check first. 'uncertain' counts as live on purpose: an
    -- uncertain write may have landed, so preparing a second packet for the same attempt is
    -- exactly the double-type this index exists to prevent. Refused and cancelled rows are
    -- excluded so an explicit retry can prepare again.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_deliveries_action_live
      ON workflow_deliveries(node_attempt_id)
      WHERE node_attempt_id IS NOT NULL
        AND state IN ('prepared', 'sending', 'delivered', 'uncertain');
  `);
  // The optional post-selection Workflow handoff snapshot. Editing the CREATE TABLE block above
  // is not enough - it is IF NOT EXISTS, so an operator upgrading from a Phase 3-5 build keeps
  // the ensemble_runs they already have, and every run write would fail on a column that never
  // appeared. Nullable with no default: a run created before handoffs existed genuinely pinned
  // none, and NULL is exactly that.
  addColumn(d, "ensemble_runs", "workflow_handoff_json", "TEXT");
  // The create-request idempotency fingerprint. NOT NULL DEFAULT '' so a pre-feature row reads as
  // "no recorded fingerprint"; a replay against such a run compares against '' and, when the new
  // request carries a real fingerprint, is a conflict rather than a silent adoption of a stranger.
  addColumn(d, "ensemble_runs", "request_fingerprint", "TEXT NOT NULL DEFAULT ''");
  // Acknowledging a failed run is deliberately separate from deletion: historical rows begin
  // unacknowledged, and the nullable timestamp records the operator action without changing the
  // terminal status or touching any artifacts.
  addColumn(d, "ensemble_runs", "failure_acknowledged_at", "INTEGER");

  // `queued` -> `backlog`: the task backlog stopped calling itself a queue, so
  // "queue" now only ever means a session's work queue. Rows persisted before the
  // rename still say 'queued', and `loadActiveTasks` would silently drop them from
  // the backlog on the next start. `tasks.status` is bare TEXT with no CHECK
  // constraint, so rewriting the value in place is safe.
  d.exec(`UPDATE tasks SET status='backlog' WHERE status='queued';`);

  // `priority` / `labels`: the optional triage fields, added to `tasks` long after it
  // shipped - so every existing install only gets them through these ALTERs, and
  // without them every task write on an upgraded db would fail. Both nullable with no
  // default, which reads truthfully rather than merely harmlessly: a task filed before
  // triage existed has no priority and no labels, and NULL is exactly that. It is also
  // a different answer from `low` and from `[]`-set-deliberately, which is why the
  // column is not `TEXT NOT NULL DEFAULT ''`.
  addColumn(d, "tasks", "priority", "TEXT");
  addColumn(d, "tasks", "labels", "TEXT");
  addColumn(d, "tasks", "dependencies", "TEXT");
  addColumn(d, "tasks", "plan_inputs", "TEXT");
  addColumn(d, "tasks", "plan_policy", "TEXT");
  // A task's Grill me first pin. NOT NULL DEFAULT 0 is the whole migration: every task filed
  // before it started without grilling, and reads back exactly as it was.
  addColumn(d, "tasks", "grill_first", "INTEGER NOT NULL DEFAULT 0");
  addColumn(d, "tasks", "workflow_id", "TEXT");
  // `enabled`: the backlog's autopilot toggle. NOT NULL DEFAULT 1, which is the whole
  // migration - every task already in an operator's backlog was schedulable before this
  // column existed, so backfilling anything else would park their backlog on upgrade
  // and the autopilot would go quiet with nothing on screen to explain it.
  addColumn(d, "tasks", "enabled", "INTEGER NOT NULL DEFAULT 1");
  // `backlog_rank`: the operator's backlog order, and the only one - see
  // `docs/plans/backlog-manual-order/plan.md`. Nullable rather than defaulted, because
  // there is no honest default: a rank is a position among the OTHER backlog rows, which a
  // column default cannot express. `addColumn` returning true is the repo's established
  // one-time-backfill hook (`migrateTaskHomeName` is the worked example), and the backfill
  // is what makes upgrade day invisible: today's backlog is numbered in the order the board
  // was already drawing it.
  if (addColumn(d, "tasks", "backlog_rank", "INTEGER")) backfillBacklogRank(d);
  // Beside its column and never in the CREATE TABLE block above - that block is
  // `IF NOT EXISTS`, so it does not run on an existing database and this statement would
  // reference a column the ALTER had not added yet. The pair is what the ordered read wants.
  d.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_backlog_rank ON tasks(status, backlog_rank);`);
  // Deliberately NOT gated on `addColumn`'s return. The backfill runs exactly once, and a
  // row can lose its rank long after it - an older build opening this database writes NULL
  // into the column it does not know about, a restored or hand-edited row can carry
  // anything. An unranked row does not sort harmlessly to the bottom; it pushes every task
  // filed after it above itself (see `appendRank`). One repair, at every start, and a
  // SELECT-and-nothing-else once the backlog is clean.
  //
  // `repairBacklogRanks`, which HEALS the rows that have no rank and touches nothing else.
  // It cannot renumber the column - a repair with no room reports that instead - because
  // reaching for the full renormalize here would quietly undo the operator's spacing on a
  // start that happened to find one NULL row.
  repairBacklogRanks(d);
  addColumn(d, "tasks", "terminal_resource_id", "TEXT");
  addColumn(d, "tasks", "terminal_launch", "TEXT");
  addColumn(d, "tasks", "pending_terminal_submission", "TEXT");
  // The exact backend an explicitly configured dispatch used. Nullable with no backfill:
  // every historical row used Automatic, and preserving that answer keeps its existing
  // multi-backend liveness and cleanup policy intact.
  addColumn(d, "tasks", "home_backend", "TEXT");
  // The dependency claims that failed in a task's worktrees, as the task card shows them.
  // Nullable with no backfill: no task leased a claimed slot before this column existed.
  addColumn(d, "tasks", "claim_warnings", "TEXT");
  // Task shaping's record of the latest launch that reached a worker, and the section that
  // launch delivered. Nullable with no backfill: no launch was shaped before this column. The
  // text has its own table so a task read never carries up to 64 KiB of prompt it did not ask
  // for; it is replaced or deleted in the same transaction as the summary.
  addColumn(d, "tasks", "shaping", "TEXT");
  // The delivery id a current shaping record shares with its task's binding. Backfilled once,
  // when the column is added: a record that names the task's bound session now is the one
  // readers showed before delivery ids existed, so it and its row share a fresh id and keep
  // showing; every other record gains an id no binding carries and stays hidden, as it was.
  // The column and both updates commit together: the column's presence is what says the
  // backfill ran, so an upgrade interrupted between them must leave no column behind, and the
  // next start runs the whole step again.
  if (!hasColumn(d, "tasks", "shaping_delivery")) {
    d.exec("BEGIN IMMEDIATE;");
    try {
      addColumn(d, "tasks", "shaping_delivery", "TEXT");
      d.exec(`
        UPDATE tasks SET shaping_delivery = lower(hex(randomblob(16)))
          WHERE shaping IS NOT NULL AND json_valid(shaping) AND session_id IS NOT NULL
            AND json_extract(shaping, '$.sessionId') = session_id;
        UPDATE tasks SET shaping = json_set(shaping, '$.deliveryId', COALESCE(shaping_delivery, lower(hex(randomblob(16)))))
          WHERE shaping IS NOT NULL AND json_valid(shaping);
      `);
      d.exec("COMMIT;");
    } catch (err) {
      try { d.exec("ROLLBACK;"); } catch {}
      throw err;
    }
  }
  // A task's call sign (schema 51). Nullable with no backfill: no task had a spoken name before
  // this column existed, so every existing row reads as having none.
  addColumn(d, "tasks", "call_sign", "TEXT");
  addColumn(d, "tasks", "retired_call_sign", "TEXT");
  d.exec(`
    CREATE TABLE IF NOT EXISTS task_shaping_text (
      task_id    TEXT PRIMARY KEY,
      text       TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  // A launch's after-work skills prompt (task shaping's route stage). Keyed by task AND session,
  // so a later launch of the task into another session gets its own row and never collides with
  // the first launch's, and the key is what makes the prompt once per launch. `turn_id` is the
  // outbox row it was queued as, which never changes once written, even when a resume re-keys
  // the row to its successor session. Not part of `tasks.shaping`, which keeps one writer.
  d.exec(`
    CREATE TABLE IF NOT EXISTS task_skill_prompts (
      task_id      TEXT NOT NULL,
      session_id   TEXT NOT NULL,
      state        TEXT NOT NULL,
      reason       TEXT,
      skills       TEXT NOT NULL,
      turn_id      TEXT,
      created_at   INTEGER NOT NULL,
      delivered_at INTEGER,
      PRIMARY KEY (task_id, session_id)
    );
  `);
  // Set on a held row in the same transaction as the wrap-up answer that releases it, so a
  // daemon that stops before the release still releases it at its next start. 0 otherwise.
  addColumn(d, "task_skill_prompts", "wrapup_answered", "INTEGER NOT NULL DEFAULT 0");
  // Recurring Missions provenance. Editing the CREATE TABLE block above is not enough:
  // it is `IF NOT EXISTS`, so an operator upgrading into this build keeps the table they
  // already have and every task write would fail on three columns that never appeared.
  // All three nullable with no default, and no backfill: there were no scheduled tasks
  // before this feature, so NULL is the true answer for every existing row rather than a
  // placeholder standing in for one.
  addColumn(d, "tasks", "schedule_id", "TEXT");
  addColumn(d, "tasks", "schedule_occurrence_id", "TEXT");
  addColumn(d, "tasks", "scheduled_for", "INTEGER");
  // The one index in this file that cannot live beside its table. The CREATE TABLE block
  // runs BEFORE migrate(), so on an upgrading database this statement would reference a
  // column the ALTER above has not added yet and openDb() would throw on first start -
  // for every existing operator, not just for a fresh install nobody would notice.
  //
  // The overlap check ("is this schedule's previous work still in flight?") runs once per
  // due instant per tick and is bounded by schedule, so it wants the pair. Nullable
  // columns are fine here: unlike the occurrence ledger's UNIQUE index this one is never
  // conflicted against, so SQLite treating NULLs as distinct costs nothing.
  d.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_schedule ON tasks(schedule_id, status);`);
  // The completion guardrail, added to the schedule and to every immutable revision for the
  // same reason the other three policies live on both: the schedule row is what the next tick
  // reads, and the revision row is what explains a decision already taken.
  //
  // NOT NULL DEFAULT 'manual' rather than nullable, and the default is the load-bearing half.
  // `readPolicies` fails a schedule CLOSED on any policy value it cannot read, so a NULL here
  // would take every mission an operator already owns off the clock on the first start after
  // an upgrade - and 'manual' is not a placeholder, it is exactly what those missions have
  // always done.
  addColumn(d, "mission_schedules", "completion_policy", "TEXT NOT NULL DEFAULT 'manual'");
  addColumn(
    d,
    "mission_schedule_revisions",
    "completion_policy",
    "TEXT NOT NULL DEFAULT 'manual'",
  );
  addColumn(d, "session_work_episodes", "awaiting_agent_rebind", "INTEGER NOT NULL DEFAULT 0");
  addColumn(d, "session_work_episodes", "rebind_from_transcript_path", "TEXT");
  addColumn(d, "session_work_episodes", "merged_at", "INTEGER");
  addColumn(d, "session_work_episodes", "prompted_at", "INTEGER");
  addColumn(d, "session_work_episodes", "pr_observed_state", "TEXT");
  addColumn(d, "session_work_episodes", "pr_observed_at", "INTEGER");
  addColumn(d, "task_work_episode_bindings", "merged_at", "INTEGER");
  // Unknown historical end times stay null: a reused branch is not ownership evidence.
  addColumn(d, "historical_task_work_episode_bindings", "ended_at", "INTEGER");
  addColumn(d, "task_work_episode_bindings", "work_head_sha", "TEXT");
  addColumn(d, "historical_task_work_episode_bindings", "work_head_sha", "TEXT");
  addColumn(d, "task_work_episode_bindings", "repo_changes", "TEXT");
  addColumn(d, "historical_task_work_episode_bindings", "repo_changes", "TEXT");
  d.exec("SAVEPOINT managed_episode_upgrade");
  try {
    addColumn(d, "sdk_sessions", "driver_instance", "TEXT");
    addColumn(d, "sdk_sessions", "observed_boot", "TEXT");
    addColumn(d, "sdk_sessions", "retired_child_earliest", "INTEGER");
    addColumn(d, "sdk_sessions", "retired_child_latest", "INTEGER");
    addColumn(d, "sdk_sessions", "retired_owner_json", "TEXT");
    addColumn(d, "sdk_sessions", "runtime_closed_at", "INTEGER");
    if (addColumn(d, "sdk_sessions", "tracked_child_daemon", "TEXT")) {
      // Save the current driver's tracking provenance before compacting historical closes.
      d.exec(`UPDATE sdk_sessions AS s SET tracked_child_daemon=c.daemon_instance
        FROM sdk_child_lifetimes c WHERE c.session_id=s.id AND c.driver_instance=s.driver_instance;
        DELETE FROM sdk_child_lifetimes WHERE closed=1`);
    }
    addColumn(d, "managed_episodes", "provisional_completed_at", "INTEGER");
    addColumn(d, "managed_episodes", "observed_pr_url", "TEXT");
    if (addColumn(d, "managed_episodes", "observed_pr_state", "TEXT")) {
      // Older bindings attest the URL and merge time, but cannot distinguish open from closed.
      d.exec(`WITH known AS (
        SELECT episode_id, session_id, pr_url, merged_at FROM session_work_episodes WHERE pr_url IS NOT NULL
        UNION ALL SELECT episode_id, session_id, pr_url, merged_at FROM task_work_episode_bindings WHERE pr_url IS NOT NULL
        UNION ALL SELECT episode_id, session_id, pr_url, merged_at FROM historical_task_work_episode_bindings WHERE pr_url IS NOT NULL
      ), primary_pr AS (
        SELECT episode_id, session_id, MIN(pr_url) AS pr_url, MAX(merged_at) AS merged_at
        FROM known GROUP BY episode_id, session_id HAVING COUNT(DISTINCT pr_url)=1
      ) UPDATE managed_episodes AS e SET observed_pr_url=k.pr_url,
        observed_pr_state=CASE WHEN k.merged_at IS NULL THEN 'observed' ELSE 'merged' END
        FROM primary_pr k WHERE e.id=k.episode_id AND e.session_id=k.session_id`);
    }
    d.exec(`CREATE INDEX IF NOT EXISTS idx_managed_observed_pr ON managed_episodes(observed_pr_url)
      WHERE observed_pr_url IS NOT NULL`);
    d.exec(`
      CREATE INDEX IF NOT EXISTS idx_current_pending_merge ON task_work_episode_bindings(task_id)
        WHERE pr_url IS NOT NULL AND merged_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_historical_pending_merge ON historical_task_work_episode_bindings(task_id)
        WHERE pr_url IS NOT NULL AND merged_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_secondary_pending_merge ON work_episode_prs(task_id)
        WHERE task_id IS NOT NULL AND merged_at IS NULL;
    `);
    d.exec("RELEASE managed_episode_upgrade");
  } catch (error) {
    d.exec("ROLLBACK TO managed_episode_upgrade; RELEASE managed_episode_upgrade");
    throw error;
  }
  d.exec(`
    WITH ranked AS (
      SELECT id, ROW_NUMBER() OVER (
        PARTITION BY session_id
        ORDER BY
          CASE WHEN dispatched_at IS NULL THEN 1 ELSE 0 END,
          dispatched_at DESC,
          created_at DESC,
          updated_at DESC,
          id DESC
      ) AS position
      FROM tasks
      WHERE session_id IS NOT NULL
    )
    UPDATE tasks SET session_id = NULL
    WHERE id IN (SELECT id FROM ranked WHERE position > 1);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_session
      ON tasks(session_id) WHERE session_id IS NOT NULL;
  `);

  // Usage provenance and immutable pricing metadata. Old rows are Claude's reported
  // telemetry, so the defaults are the truthful migration rather than a placeholder.
  addColumn(d, "usage_ledger", "cost_basis", "TEXT NOT NULL DEFAULT 'reported'");
  addColumn(d, "usage_ledger", "cost_known", "INTEGER NOT NULL DEFAULT 1");
  addColumn(d, "usage_ledger", "pricing_version", "TEXT NOT NULL DEFAULT ''");
  addColumn(d, "usage_ledger", "reasoning_output", "INTEGER NOT NULL DEFAULT 0");
  // Every row that predates headless spend accounting came from a session's own stream, so
  // 'session' is the truthful backfill rather than an unknown bucket. The one population it
  // gets wrong is the orphan OTel rows a `claude -p` Foreman run left behind before this
  // existed; those stay counted as session spend, because relabelling them would mean
  // guessing which uuid was a headless run from the shape of its rows.
  addColumn(d, "usage_ledger", "spend_kind", "TEXT NOT NULL DEFAULT 'session'");
  addColumn(d, "usage_ledger", "otel_session_id", "TEXT");
  // Look up the OTel session even when the correction has a distinct per-turn spend key.
  d.exec(`CREATE INDEX IF NOT EXISTS idx_ledger_automation_twin
    ON usage_ledger(COALESCE(otel_session_id, window_end_ns)) WHERE spend_kind = 'automation'`);
  d.exec("CREATE INDEX IF NOT EXISTS idx_ledger_kind ON usage_ledger(spend_kind, ts)");
  // WHICH INGEST PRODUCED THE ROW. Not provenance for its own sake: it is the only way to
  // answer "has Claude Code's OTel export ever delivered anything", and that question has to
  // be answerable separately from "is session spend landing" now that a second writer can
  // satisfy the second one. Without it, a driver-written row makes the Cost panel report
  // healthy telemetry while every passively-discovered terminal session silently reads $0 -
  // the exact failure mode that made session spend vanish in the first place.
  //
  // A column rather than a test on (spend_kind, cost_basis), for the reason spend_kind is a
  // column: the pair distinguishes three of the four writers and leaves the two that matter
  // most - Claude's OTel and Claude's driver, both 'session' and both 'reported' - identical.
  //
  // DEFAULT '' plus an explicit backfill, rather than a default that names one writer. Every
  // real writer sets this from now on, so '' can only mean "row predates the column", and
  // the backfill below is what stops that meaning "unknown" forever.
  addColumn(d, "usage_ledger", "writer", "TEXT NOT NULL DEFAULT ''");
  // Idempotent and exact - each arm is decidable from columns the row already had, so this is
  // a relabelling and not a guess. Ordered narrowest-first: automation rows are the only
  // ones `recordAutomationUsage` writes, locally-priced rows are the only ones the rollout
  // reader writes, and what remains is Claude's reported session telemetry, which before this
  // change had exactly one possible source.
  d.exec(`
    UPDATE usage_ledger SET writer = 'report'
      WHERE writer = '' AND spend_kind = 'automation';
    UPDATE usage_ledger SET writer = 'rollout'
      WHERE writer = '' AND cost_basis IN ('api-equivalent', 'unpriced');
    UPDATE usage_ledger SET writer = 'otel' WHERE writer = '';
  `);
  // One-time uncertainty flag, not a guessed repair: pre-checkpoint Claude driver rows
  // may include resumed conversation history. Prices remain the provider's reported prices.
  if (addColumn(d, "usage_ledger", "accounting_issue", "TEXT NOT NULL DEFAULT ''")) {
    d.exec(`UPDATE usage_ledger SET accounting_issue = 'possible_resume_replay'
      WHERE agent = 'claude' AND writer = 'driver' AND spend_kind = 'session'`);
  }
  // Receipts have no retention deadline: a conversation may resume after its economic
  // rows have aged out. Create and seed atomically so an interrupted upgrade cannot leave
  // an empty receipt table that appears migrated on the next startup.
  if (!d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'driver_usage_receipts'").get()) {
    d.exec("BEGIN IMMEDIATE;");
    try {
      d.exec(`
        CREATE TABLE IF NOT EXISTS driver_usage_receipts (
          note_key TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          PRIMARY KEY(note_key, turn_id)
        ) WITHOUT ROWID;
        INSERT OR IGNORE INTO driver_usage_receipts (note_key, turn_id)
          SELECT note_key, window_end_ns FROM usage_ledger
          WHERE writer = 'driver' AND spend_kind = 'session';
        INSERT OR IGNORE INTO driver_usage_receipts (note_key, turn_id)
          SELECT note_key, json_extract(snapshot_json, '$.turnId') FROM driver_usage_snapshots
          WHERE json_extract(snapshot_json, '$.turnId') IS NOT NULL;
        INSERT OR IGNORE INTO driver_usage_receipts (note_key, turn_id)
          SELECT note_key, baseline_gap_turn_id FROM driver_usage_snapshots
          WHERE baseline_gap_turn_id IS NOT NULL;
      `);
      d.exec("COMMIT;");
    } catch (err) {
      try { d.exec("ROLLBACK;"); } catch {}
      throw err;
    }
  }
  addColumn(d, "usage_sources", "discard_partial", "INTEGER NOT NULL DEFAULT 0");
  addColumn(d, "usage_sources", "file_id", "TEXT NOT NULL DEFAULT ''");

  // `proposed_payload`: what a drafted item would actually type. CREATE TABLE IF
  // NOT EXISTS won't add a column to a table that already exists, so an ALTER is
  // the only way an upgraded DB gets it. Nullable with no default, so existing
  // rows read as "no draft recorded" - and the machine re-drafts on the next tick
  // rather than showing a card with nothing under it.
  addColumn(d, "foreman_queue_items", "proposed_payload", "TEXT");

  // `recovered_at`: whether this item was adopted mid-send after a restart, which is
  // what stops it from ever resending. Same exposure and same reason as the ALTER
  // above - both were added to the CREATE TABLE after it had already shipped, and
  // `CREATE TABLE IF NOT EXISTS` will not add a column to a table that exists, so a
  // db created between the two would fail EVERY queue-item write. Nullable with no
  // default, so an existing row reads as "never crash-recovered" - which is the
  // truthful answer for a row written before the daemon could recover one.
  addColumn(d, "foreman_queue_items", "recovered_at", "INTEGER");

  // Capture the attempt's runtime before delivery. Legacy rows have no acknowledgement
  // evidence and retain the conservative pickup-verification path.
  addColumn(d, "foreman_queue_items", "delivery_runtime", "TEXT");
  addColumn(d, "foreman_queue_items", "first_delivered_at", "INTEGER");
  if (databaseSchemaVersion(d) < 64) {
    // Older queues only retain the latest known send. Keep that stamp across future retries.
    d.exec("UPDATE foreman_queue_items SET first_delivered_at = sent_at WHERE first_delivered_at IS NULL AND sent_at IS NOT NULL");
  }

  // `prompted_goal`: the historical resolved-intent guard used before prompted
  // completion consumed work-cycle generations. It remains readable for one-time
  // compatibility bootstrap and is no longer written by current completion paths.
  // Same exposure as the two ALTERs above: added to the CREATE TABLE after
  // `foreman_queues` shipped, and CREATE TABLE IF NOT EXISTS will not add a column to
  // an existing table, so without this every queue write on an upgraded db would fail.
  //
  // Nullable with no default: NULL means no legacy guard needs compatibility handling.
  addColumn(d, "foreman_queues", "prompted_goal", "TEXT");

  // `prompted_evidence`: the historical proof axis paired with `prompted_goal`.
  // Current completion claims carry their own evidence fingerprint, while lifecycle
  // selection reads only `prompted_consumed_generation`. Keep the column readable for
  // wire and database compatibility; do not revive it as a fallback trigger.
  addColumn(d, "foreman_queues", "prompted_evidence", "TEXT");

  // The historical activity watermark paired with `prompted_evidence`. Retained only
  // for compatibility after the work-cycle cutover.
  addColumn(d, "foreman_queues", "prompted_activity_at", "INTEGER");

  // Very old prompted guards predate the immutable activity watermark. Their queue
  // `updated_at` can move after later work and therefore cannot identify what the guard
  // actually retired. Record the current settled generation as a conservative cutover
  // ceiling instead: it cannot be claimed, while a later generation naturally re-arms.
  addColumn(d, "foreman_queues", "prompted_legacy_cutover_generation", "INTEGER");

  // The current prompted completion guard. A generation is meaningful only beside the
  // `session_work_cycles` row for this queue's logical note key. NULL means no completed
  // generation has been consumed yet; legacy rows are bootstrapped lazily only when their
  // historical `prompted_goal` still matches the resolved intent.
  addColumn(d, "foreman_queues", "prompted_consumed_generation", "INTEGER");

  // The prompted direct-shipping latch. `prompted_consumed_generation` answers "has this
  // settled completion been handled", which by design re-arms on the NEXT generation so a
  // background task notification or an item-less Workflow repair packet can complete under
  // unchanged human intent. Direct shipping cannot use that guard: the instruction it types
  // is itself what produces the next generation, so a generation-only guard re-arms on the
  // turn it caused and types the instruction again.
  //
  // These three columns record the handoff against the human INTENT EPISODE instead. NULL on
  // every upgraded row, which is the truthful answer for a queue written before the latch
  // existed: no handoff is recorded, so the exact-payload Goal guard in
  // `decidePromptedWrapup` remains the compatibility backstop for one already-shipped
  // episode, exactly as it was before this column.
  addColumn(d, "foreman_queues", "prompted_direct_handoff_kind", "TEXT");
  addColumn(d, "foreman_queues", "prompted_direct_handoff_episode", "TEXT");
  addColumn(d, "foreman_queues", "prompted_direct_handoff_generation", "INTEGER");

  // The prompted completion REASON for the current consumed generation.
  //
  // `prompted_consumed_generation` says a settled completion was handled and deliberately
  // says nothing about how, which is what made a false hold invisible: the generation was
  // spent, every later tick skipped it as handled, and what the verifier believed was
  // missing existed only in a log line. This column keeps that reason durable.
  //
  // Nullable with no default, and NULL is the truthful answer for a row written before the
  // column existed: consumed, reason unknown. That is deliberately NOT the same as fresh
  // work - `prompted_consumed_generation` remains the replay guard - so an upgrade cannot
  // re-run a spent generation merely because nobody recorded why it stopped.
  addColumn(d, "foreman_queues", "prompted_decision", "TEXT");

  // Current pre-PR ship recovery claim. One validated JSON object because every field is
  // one CAS identity and a partial scalar group has no safe interpretation.
  addColumn(d, "foreman_queues", "prompted_recovery", "TEXT");

  // `decisions`: the structured questions of a `plan-decisions` review, as a JSON
  // array. Added to `reviews` after it shipped, so an upgraded DB only gets it via
  // this ALTER. Nullable with no default: every existing review, and every review of
  // another kind, reads as "no decisions" - which is exactly what they are.
  addColumn(d, "reviews", "decisions", "TEXT");

  // `selections`: which option ids the human actually picked, as a JSON array of
  // `PlanDecisionAnswer`. The `response` beside it has always held the FLATTENED answer the
  // agent reads, which names the chosen labels and nothing else - so the conversation
  // cannot replay the question from it. Nullable with no default: an existing row, and
  // every resolution with no form behind it, reads as "no selections", and the transcript
  // falls back to showing the response prose.
  addColumn(d, "reviews", "selections", "TEXT");

  // `resolved_by`: who settled the review. Needed because Foreman resolves through the same
  // route the dashboard does, and only the human's answers belong in the conversation -
  // Foreman's are already there as its own episode. Nullable with no default, so a row
  // written before this column reads as "unattributed" rather than being credited to the
  // operator on the strength of its status alone.
  addColumn(d, "reviews", "resolved_by", "TEXT");

  // A blocking MCP request is only a transport, not durable ownership of the answer. Once
  // its host cancels the request, `mcp_wait_detached_at` records that a later human answer
  // must leave through the pending-turn outbox instead. `continuation_queued_at` is the
  // transaction guard that makes that handoff idempotent across daemon restarts.
  addColumn(d, "reviews", "mcp_wait_detached_at", "INTEGER");
  addColumn(d, "reviews", "continuation_queued_at", "INTEGER");

  // "Remind me later" on a `request_input` question. `snoozable` marks the questions that
  // offer it (only the tool's own asks), and the `snooze*` columns carry the operator's choice
  // through the snoozed stretch and after the question comes back. All nullable with no
  // default: an existing row reads as a question that was never snoozed and does not offer it,
  // which is exactly what every row written before this was.
  addColumn(d, "reviews", "snoozable", "INTEGER");
  addColumn(d, "reviews", "snoozed_at", "INTEGER");
  addColumn(d, "reviews", "snoozed_until", "INTEGER");
  addColumn(d, "reviews", "snooze_mode", "TEXT");
  addColumn(d, "reviews", "snooze_option_id", "TEXT");
  addColumn(d, "reviews", "snooze_reminded_at", "INTEGER");
  // A snooze made after the agent's MCP wait had already ended has nobody to hand the "carry on"
  // instruction to as a tool result, so it is owed as a message. `snooze_instruction_owed_at`
  // records that debt; `snooze_instruction_queued_at` is its own outbox guard, apart from
  // `continuation_queued_at`, so delivering the instruction never suppresses the later answer.
  addColumn(d, "reviews", "snooze_instruction_owed_at", "INTEGER");
  addColumn(d, "reviews", "snooze_instruction_queued_at", "INTEGER");

  // The asynchronous input inbox. `wait_mode = 'message'` marks a
  // `request_input` question whose call returned at once, so its answer can only reach the agent
  // as a message; `meanwhile` is the agent's own line on what it does while the question is
  // open; `closed_reason` records why the daemon closed a question nobody answered ('merged').
  // All nullable with no default: an existing row is a call-mode question with no meanwhile line
  // that no merge closed, which is exactly what every row written before this was.
  addColumn(d, "reviews", "wait_mode", "TEXT");
  addColumn(d, "reviews", "filed_by_voice_at", "INTEGER");
  // Existing rows may already have a legacy call. New reviews start without one in insertReview.
  addColumn(d, "reviews", "voice_conversion_blocked", "INTEGER NOT NULL DEFAULT 1");
  addColumn(d, "reviews", "meanwhile", "TEXT");
  addColumn(d, "reviews", "closed_reason", "TEXT");

  // Revised plan forms (`request_plan_decisions` with `revises`). `revises_review_id` names the
  // form a revision replaced and `revision` is its place in the chain (2 for the first). Both
  // nullable with no default: an existing row is a form that revises nothing. The partial unique
  // index is the durable half of "a form is revised at most once"; the review manager refuses a
  // second revision with a reason before the insert would trip it. The self-reference is enforced
  // (`PRAGMA foreign_keys = ON`), so a link always names a review that exists; SET NULL rather than
  // RESTRICT, so a future pruning of old reviews is never blocked by a revision chain, and a row
  // whose predecessor went away reads as revising nothing.
  addColumn(d, "reviews", "revises_review_id", "TEXT REFERENCES reviews(id) ON DELETE SET NULL");
  addColumn(d, "reviews", "revision", "INTEGER");
  d.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_reviews_revises ON reviews(revises_review_id) WHERE revises_review_id IS NOT NULL");

  // `resolved_by`: who decided the episode, split back out of `sent_by`. Unlike the
  // ALTERs above this covers a window rather than a shipped release - `foreman_episodes`
  // is new enough that the only dbs carrying it are the ones this feature was developed
  // against - but the CREATE TABLE above still won't add the column to them, and every
  // episode write would fail on a db that has the table without it. Nullable with no
  // default, so an episode written before the split reads as "still open", which is the
  // only honest answer: its `sent_by` cannot say whether a human dismissed it.
  addColumn(d, "foreman_episodes", "resolved_by", "TEXT");

  // `cheap_action` / `divergence`: what the cheap tier decided under `shadow`, and how it
  // compared with the full review. Same exposure as `resolved_by` above - the INSERT names
  // both columns, so without these every episode write on an existing db would fail.
  //
  // Nullable with no default, and null is a CLAIM here rather than a gap: "not measured".
  // Every row written before this shipped has no answer, and neither does any row written
  // under `off` (no cheap call is made) or `on` (the cheap tier decided, so there is no
  // second opinion to compare it against). Defaulting either to 'agree' would manufacture
  // evidence for the one question this measurement exists to answer.
  addColumn(d, "foreman_episodes", "cheap_action", "TEXT");
  addColumn(d, "foreman_episodes", "divergence", "TEXT");

  // `triage_reason` / `skip_reason`: WHY a decision came out the way it did, which the
  // record has never carried. Same exposure as the pair above - the INSERT names both, so
  // an existing db without them fails every episode write.
  //
  // Null on every row written before this, and that is a gap rather than a claim, which is
  // the opposite of the shadow pair. A historical `skipped` row genuinely cannot say
  // whether it was declined or went stale, so `episodeOutcome` reads a null skip reason as
  // `declined` - the reading the panel has been making all along, now stated rather than
  // assumed. Backfilling it by matching on `last_action` prose was considered and refused:
  // that string is a rendering, it has already changed once, and a migration that guesses
  // at history is indistinguishable afterwards from one that knew.
  addColumn(d, "foreman_episodes", "triage_reason", "TEXT");
  addColumn(d, "foreman_episodes", "skip_reason", "TEXT");

  // The index `recentEpisodes` needs: the fleet-wide read has no `note_key` predicate, so
  // `idx_foreman_episodes_key` cannot serve it and the query is a full scan plus a sort.
  //
  // It lives HERE, under the ALTERs, and NOT beside the CREATE TABLE, which is the rule
  // `idx_tasks_schedule` exists to demonstrate: the CREATE block runs in full before
  // `migrate()` does. An index there naming a column an ALTER has not added yet throws in
  // `openDb()` on first start - for every existing operator, and never on the fresh install
  // it was tested against. This one indexes `created_at` only, which the CREATE block does
  // define, so it would have survived that ordering by luck; it sits here with the columns
  // it was added for so the next person moves the pair together. Test: `foreman-episodes-db.test.ts`.
  d.exec(
    `CREATE INDEX IF NOT EXISTS idx_foreman_episodes_recent
       ON foreman_episodes(created_at DESC, id DESC)`,
  );

  // `model`: the per-task model override, added to `tasks` after it shipped - so on an
  // upgraded db this ALTER is the only way the column arrives, and without it EVERY
  // task write would fail (the INSERT names the column). Nullable with no default, and
  // that reads correctly rather than merely harmlessly: NULL means "no override, follow
  // the harness default", which is the truthful answer for every task dispatched before
  // a model could be chosen at all.
  addColumn(d, "tasks", "model", "TEXT");
  // `effort`: the per-task reasoning override. NULL follows the launch-time harness
  // default, which is also the truthful value for every task created before it existed.
  addColumn(d, "tasks", "effort", "TEXT");
  // `advisor_model`: the per-task advisor override. NULL inherits the operator's own
  // Claude settings, which is exactly what every task dispatched before it existed did.
  addColumn(d, "tasks", "advisor_model", "TEXT");
  // `persona_id`: the Library Persona a task launches with. NULL launches with none, which is
  // exactly what every task filed before a dispatch could name a Persona did.
  addColumn(d, "tasks", "persona_id", "TEXT");
  // Schema 25: what a session is waiting on outside the operator. Keyed like
  // session_standing_instructions (noteKeyFor = agentSessionId ?? synthetic id), so a resumed
  // conversation comes back blocked; `task_id` is recorded for reference and for the
  // terminal-task clear. `reply` is a JSON object or NULL. Created here, beside its upgrade
  // path, so a database from before schema 25 gains the table on its next open.
  d.exec(`
    CREATE TABLE IF NOT EXISTS session_blockers (
      note_key      TEXT PRIMARY KEY,
      task_id       TEXT,
      kind          TEXT NOT NULL,
      reason        TEXT NOT NULL,
      waiting_on    TEXT NOT NULL,
      resume_when   TEXT NOT NULL,
      details       TEXT,
      reference_url TEXT,
      started_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL,
      checked_at    INTEGER,
      reply         TEXT,
      last_held_at  INTEGER,
      blocker_id    TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_session_blockers_task ON session_blockers(task_id);
  `);
  // When a live session was last seen holding the key, so pruning measures OBSERVED absence
  // across restarts rather than restarting the clock from an empty process.
  addColumn(d, "session_blockers", "last_held_at", "INTEGER");
  // Each blocker's identity, kept across re-reports. A row written before it existed reads
  // back with an id derived from its key and start (see `rowToSessionBlocker`).
  addColumn(d, "session_blockers", "blocker_id", "TEXT");
  // Schema 44: a session idle on purpose while a background process finishes. Keyed like
  // session_blockers, so a daemon restart reloads it; `task_id` is recorded for the
  // terminal-task clear. `settled_at` is when the declaring turn was seen to end, which is what
  // tells the session's NEXT turn (the wake) from the rest of the turn that declared it.
  // `pending_nudges` is a JSON array of the deliveries Mission Control's own automation claimed
  // into the session while the wait stood, or shortly before it was declared with their prompt
  // not yet back (`outstandingAutomatedClaims`), each `{ at, key }` with the delivered text's
  // fingerprint and not yet matched to its turn: a turn whose prompt is one of them is that
  // nudge, not the wake. Stored so a daemon restart between a delivery and its turn cannot
  // forget whose turn it was.
  // Created here, beside its upgrade path, so an older database gains the table on next open.
  d.exec(`
    CREATE TABLE IF NOT EXISTS session_awaitings (
      note_key      TEXT PRIMARY KEY,
      task_id       TEXT,
      awaiting_id   TEXT NOT NULL,
      what          TEXT NOT NULL,
      wake_source   TEXT NOT NULL,
      expected_by   INTEGER NOT NULL,
      reference_url TEXT,
      details       TEXT,
      started_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL,
      settled_at    INTEGER,
      pending_nudges TEXT,
      undecided_turn INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_session_awaitings_task ON session_awaitings(task_id);
  `);
  addColumn(d, "session_awaitings", "pending_nudges", "TEXT");
  // `undecided_turn`: a turn started while a delivery was pending and its prompt has not been
  // reported yet. Stored so a restart before the prompt arrives can still decide that turn.
  addColumn(d, "session_awaitings", "undecided_turn", "INTEGER");
  // `redeclared_in_turn`: the session declared its wait again during that undecided turn. The
  // turn may still use up the delivery that started it, but it can no longer be the wake, since
  // the agent has just said it is still waiting. Stored for the same restart.
  addColumn(d, "session_awaitings", "redeclared_in_turn", "INTEGER");
  // `session_id`: the last session seen holding the wait, so a clear with no live holder (a
  // prune after a restart, the preview switched off) still logs its audit row under a session.
  addColumn(d, "session_awaitings", "session_id", "TEXT");
  // `judged_turn_at`: the transcript time of the latest turn start the wait has judged, so a turn
  // marker is compared in transcript time rather than against when a sweep happened to look.
  addColumn(d, "session_awaitings", "judged_turn_at", "INTEGER");

  // `source_id` / `external_id` / `source_url`: where a task source swept a task from,
  // added to `tasks` long after it shipped. Same exposure as `model` above and the same
  // consequence - the INSERT names all three, so without these EVERY task write on an
  // upgraded db would fail, human-typed ones included. All nullable with no default,
  // which reads truthfully: NULL means "nobody swept this", the right answer for every
  // task filed before sources existed and for every one a human will ever type.
  //
  // Note what these are NOT: they are the link back, not identity. De-duplication is
  // decided against `task_source_seen`, whose rows outlive the task (see its comment) -
  // so nothing here is ever read to answer "have we filed this before?".
  addColumn(d, "tasks", "source_id", "TEXT");
  addColumn(d, "tasks", "external_id", "TEXT");
  addColumn(d, "tasks", "source_url", "TEXT");
  // `source_parent`: the JSON TaskSourceRef of the item's parent (a GitHub sub-issue's
  // parent), shown beside the upstream link. Display only - it never becomes a dependency
  // edge. Nullable: every older task genuinely has no recorded parent.
  addColumn(d, "tasks", "source_parent", "TEXT");
  // The provider-run identity learned after a pipeline dispatch's first child agent appears.
  // Both nullable with no default: old and non-pipeline tasks have no provider lifecycle to
  // follow, and a half-written pair fails closed when the row is read.
  addColumn(d, "tasks", "pipeline_provider", "TEXT");
  addColumn(d, "tasks", "pipeline_slug", "TEXT");
  addColumn(d, "tasks", "pipeline_commission_id", "TEXT");
  addColumn(d, "pipeline_commission_attempts", "previous_engineer_run_id", "TEXT");
  addColumn(d, "pipeline_commission_attempts", "terminal_reason", "TEXT");
  addColumn(d, "pipeline_commission_attempts", "origin", "TEXT");
  addColumn(d, "pipeline_commission_attempts", "evidence_commit", "TEXT");
  addColumn(d, "pipeline_commission_attempts", "evidence_commit_provenance", "TEXT");
  addColumn(d, "pipeline_commission_attempts", "evidence_frozen_at", "INTEGER");
  // A provider-owned authoring checkout is visibility state, not a daemon-owned worktree.
  // Keeping it out of `worktree_path` prevents cleanup from reclaiming another tool's tree.
  addColumn(d, "tasks", "pipeline_workspace_path", "TEXT");
  // The primary repo's baseline for multi-repo tasks. Nullable with no default because
  // that is the honest reading of an existing row: nothing recorded where its branch was
  // cut, and a fabricated value would be indistinguishable from a measured one to every
  // rule that later compares a head against it. `task_repos` needs no entry here - a new
  // TABLE is covered by the CREATE TABLE IF NOT EXISTS block, which runs on every open.
  addColumn(d, "tasks", "base_sha", "TEXT");
  addColumn(d, "tasks", "worktree_lease_id", "TEXT");
  // Stacked pull requests. Nullable with no default: an existing row was never stacked, and
  // NULL is exactly that reading. Every dispatch writes all four, so a rescheduled task's next
  // episode records its own parent or none.
  addColumn(d, "tasks", "stack_parent_task_id", "TEXT");
  addColumn(d, "tasks", "stack_base_branch", "TEXT");
  addColumn(d, "tasks", "stack_base_sha", "TEXT");
  addColumn(d, "tasks", "stack_pr_url", "TEXT");
  // A dispatch that failed before its session started. NULL on an upgraded row is the honest
  // reading: nothing recorded whether its failure, if any, was a launch failure, and drawing
  // every historical failed task as a fresh "did not start" would bury the board.
  addColumn(d, "tasks", "launch_failure", "TEXT");
  addColumn(d, "tasks", "launch_report_for", "TEXT");
  addColumn(d, "task_repos", "worktree_lease_id", "TEXT");

  // `home_name`: the terminal home a dispatched agent lives in, renamed from the
  // tmux-specific `tmux_session` now that the name is resolved against ANY backend
  // (`killHome` / `homeAlive`), not assumed to be tmux. This is the destructive one: the
  // name drives `teardownWorktree`'s kill and `reconcileOnStartup`'s reclaim, and a real
  // user's upgraded db carries live agents' home names in the old column. So this is a
  // schema migration, not just a rename.
  //
  // Nullable with no default: NULL is "no home yet" (a backlog task, or one whose home was
  // reclaimed), a distinct and truthful answer that `homeName ? … : …` reads directly.
  //
  // The backfill runs EXACTLY ONCE - gated on the migration having just added the column -
  // and never again. `tmux_session` becomes a frozen fossil after this rename (no write
  // path names it), so re-running the copy on every open would RESURRECT a home name onto a
  // task that had since been reclaimed to NULL, re-aiming its teardown at a stranger. Gated
  // on the add, it copies each live name across on the one start after upgrade and then the
  // fossil is inert forever. `hasColumn` guards the pre-triage-fresh-db path where
  // `tmux_session` never existed to copy from.
  migrateTaskHomeName(d);

  // `fail_count` / `next_attempt_at`: the Inspector's retry backoff. Same window as
  // `foreman_episodes.resolved_by` above - `inspector_prs` has never shipped, so the
  // only dbs carrying it are the ones this feature was developed against - but CREATE
  // TABLE IF NOT EXISTS still will not add a column to a table that exists, and the
  // INSERT names both, so without these every adoption on such a db would fail.
  //
  // `fail_count` defaults to 0 and `next_attempt_at` is nullable, so a row written
  // before the backoff existed reads as "no failures, due now" - which is the truthful
  // answer for a row nothing had yet counted failures for.
  addColumn(d, "inspector_prs", "fail_count", "INTEGER NOT NULL DEFAULT 0");
  addColumn(d, "inspector_prs", "next_attempt_at", "INTEGER");
  // `last_attempt_sha`: the head a backoff was earned on, so a new push can cut the wait
  // short. Same unshipped-table window as the two above, and nullable for the same
  // reason - a row written before it existed has attempted nothing we can name, and the
  // backoff on it stays fully in force until something does.
  addColumn(d, "inspector_prs", "last_attempt_sha", "TEXT");
  // `last_fail_kind`: which of the two failure classes earned the wait now in force, so
  // the push-escape can be unlimited for the class a push is the remedy for and capped
  // for the class it cannot touch. Same unshipped-table window as the three above.
  // Nullable, and NULL reads as "nothing has failed" - which is also the safe reading if
  // it somehow survives alongside a non-zero `fail_count`, since an unnamed class falls
  // under the cap rather than escaping it.
  addColumn(d, "inspector_prs", "last_fail_kind", "TEXT");
  // `merged_at` / `merge_block`: YOLO mode's half of the ledger - when we landed a PR
  // ourselves, and why we have not. Both nullable, and NULL reads as "never merged by us,
  // and nothing has evaluated it yet", which is the truthful answer for every row written
  // before the feature existed. Unlike the four above these DO land on shipped databases,
  // so the migration is not optional: the adoption INSERT names both columns.
  addColumn(d, "inspector_prs", "merged_at", "INTEGER");
  addColumn(d, "inspector_prs", "merge_block", "TEXT");
  // A current live setting must not retroactively promote a dry-run review. Nullable is
  // fail-closed for rows written by older builds: their reviewed head must be run again
  // before it can authorize a merge.
  addColumn(d, "inspector_prs", "review_posture", "TEXT");
  addColumn(d, "inspector_prs", "review_complete", "INTEGER");
  addColumn(d, "inspector_comments", "resolution_pending", "INTEGER NOT NULL DEFAULT 0");
  addColumn(d, "inspector_prs", "clean_review_head_sha", "TEXT");
  // What the last poll SAW, as against what the last review was about.
  //
  // All four nullable with no default, and NULL reads as "this build has not looked at this
  // pull request since the columns existed" - which is the only truthful answer for a row
  // written before them. It is also the fail-closed one for the reader that needs them: a
  // `pull_request` session action waits when it cannot name the pull request's remote head,
  // so an unobserved legacy row makes it wait for the next tick rather than completing on
  // an assumption. The tick fills all four within one poll interval of the daemon starting.
  addColumn(d, "inspector_prs", "observed_head_sha", "TEXT");
  addColumn(d, "inspector_prs", "observed_state", "TEXT");
  addColumn(d, "inspector_prs", "observed_at", "INTEGER");
  addColumn(d, "inspector_prs", "head_ref_name", "TEXT");
  // The pull request's title, on the same terms as the four above: written by the poll,
  // NULL for "not looked at since the column existed". It lands on shipped databases and
  // the adoption INSERT names it, so like `merged_at` the migration is not optional.
  //
  // Nullable with no default because there is no truthful default. A legacy row's title is
  // whatever GitHub says it is, which only a poll can find out; inventing one - the branch,
  // the empty string - would be indistinguishable on the wire from a poll having reported
  // it, and the reader's fallback to `head_ref_name` is what makes null render honestly.
  // Rows already closed or merged when this ships stay null for ever, since the tick only
  // polls open ones. That is accepted: no network sweep backfills history.
  //
  // No index. The table gains single-digit rows a day and nothing selects on the title;
  // if one is ever wanted it belongs here, beside the ALTER, never in the CREATE block.
  addColumn(d, "inspector_prs", "title", "TEXT");
  addColumn(d, "inspector_prs", "code_rabbit_state", "TEXT");
  // Stacked pull requests. All nullable with no default. A row written before these existed
  // has no recorded base (its review counts only while the base is the default branch), no
  // merge commit, and no stack lineage - so neither stacking gate ever evaluates it.
  addColumn(d, "inspector_prs", "base_ref_name", "TEXT");
  addColumn(d, "inspector_prs", "reviewed_base_ref", "TEXT");
  addColumn(d, "inspector_prs", "reviewed_base_sha", "TEXT");
  addColumn(d, "inspector_prs", "merge_commit_sha", "TEXT");
  addColumn(d, "inspector_prs", "stack_task_id", "TEXT");
  addColumn(d, "inspector_prs", "stack_episode", "TEXT");
  addColumn(d, "inspector_prs", "stack_adopted_at", "INTEGER");
  addColumn(d, "inspector_prs", "stack_parent_pr_url", "TEXT");
  addColumn(d, "inspector_prs", "stack_base_sha", "TEXT");
  addColumn(d, "inspector_prs", "stack_released_head_sha", "TEXT");
  addColumn(d, "inspector_prs", "stack_released_basis", "TEXT");
  addColumn(d, "inspector_prs", "stack_lineage_history", "TEXT");
  addColumn(d, "inspector_prs", "stack_note", "TEXT");
  // Stacked pull requests lifecycle (schema 21). Nullable with no default: a row stacked
  // before this has no observation yet and reads as `current` until the first tick, and no
  // operator has chosen to wait for a replacement parent.
  addColumn(d, "inspector_prs", "stack_state", "TEXT");
  addColumn(d, "inspector_prs", "stack_await_replacement_at", "INTEGER");
  // The head the worker matched to a passed Local Inspector review, in any posture. Nullable
  // with no default: a row written before it was never matched, so it reads as reviewed (or
  // not) on GitHub exactly as before.
  addColumn(d, "inspector_prs", "local_review_head_sha", "TEXT");
  if (databaseSchemaVersion(d) < 94 && hasColumn(d, "inspector_prs", "expired_review_run_id")) {
    d.exec(`INSERT INTO workflow_expired_review_owners (pr_key, run_id, started_at)
      SELECT key, expired_review_run_id, expired_review_started_at FROM inspector_prs
      WHERE expired_review_run_id IS NOT NULL AND expired_review_started_at IS NOT NULL
      ON CONFLICT(pr_key) DO NOTHING`);
  }
  // One row per (pull request, prompt kind, condition tip): the claim taken BEFORE a catch-up
  // or restack prompt is typed, exactly as CodeRabbit's receipts are. `outcome` is
  // `uncertain` from the claim until delivery is confirmed (`delivered`); a confirmed
  // non-delivery deletes the row. Never re-armed by a restart, a push or a setting toggle:
  // only a new tip is a new key. A new table, so it is created here beside its upgrade path.
  d.exec(`CREATE TABLE IF NOT EXISTS stack_prompt_claims (
    pr_key     TEXT NOT NULL,
    kind       TEXT NOT NULL,      -- catch-up | restack | a recovery action kind
    tip        TEXT NOT NULL,      -- parent head (catch-up), parent merge commit (restack), or the stack state an action was offered in
    claim_id   TEXT NOT NULL,
    outcome    TEXT NOT NULL,      -- uncertain | delivered
    session_id TEXT,
    claimed_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (pr_key, kind, tip)
  )`);
  // Finding bodies were historically posted and then discarded locally. Persist only
  // the already-scrubbed planner output; NULL truthfully identifies legacy rows.
  addColumn(d, "inspector_comments", "body", "TEXT");
  // Whether, and when, a finding was published on GitHub. `status` cannot say it once a row
  // is `resolved`, and a resolved finding that was posted must keep reading as posted.
  //
  // `posted_at` is stamped by the worker when GitHub confirms a post, and never cleared:
  // the upsert keeps the stored value when a caller omits it. Nullable with no default,
  // because a build that never tracked posting cannot say when anything was posted, and
  // inventing a time for a legacy row would break the rule that NULL stays truthful.
  addColumn(d, "inspector_comments", "posted_at", "INTEGER");
  // The finding's GitHub comment, or for a finding demoted into the review body, the review
  // that carried it. NULL until a tick captures it from the PR snapshot.
  addColumn(d, "inspector_comments", "github_url", "TEXT");
  // What a row written before `posted_at` existed can prove about posting: `posted`,
  // `unposted` or `unknown`. A NULL `posted_at` can carry only one of those three answers,
  // so the other two live here. Written ONCE, by this backfill: the upsert never names the
  // column, so `ON CONFLICT DO UPDATE` leaves it alone, and every row this build creates
  // keeps it NULL.
  migrateInspectorLegacyPosted(d);
  // Validation refusals GitHub pinned on a drafted finding the planner offered after a switch
  // to live, and GitHub's reason for the newest one. Zero and NULL are the truthful values for
  // every existing row: no build before this one offered a draft again, so none was refused.
  // Written only by `upsertInspectorComment`, as a pair, and carried forward like `replies`.
  // No index: nothing selects on either column.
  addColumn(d, "inspector_comments", "post_refusals", "INTEGER NOT NULL DEFAULT 0");
  addColumn(d, "inspector_comments", "last_post_error", "TEXT");
  // The adopting session's agent id (its note key), written once at adoption like
  // `session_id`. The session id re-mints on every restart and the agent id does not, so
  // Foreman also matches adopted pull requests on this. NULL when the agent id was not yet
  // bound, or for a row adopted before the column; either still matches on `session_id`.
  addColumn(d, "inspector_prs", "note_key", "TEXT");

  // Whether a parked repair round resumes itself. NULLABLE with NO default on purpose: a
  // NULL is the truthful record of a draft authored, or a version PUBLISHED, by a build
  // that had no such setting, and the store reads it as `manual` so every already-published
  // version keeps behaving exactly as it was published (see
  // `LEGACY_WORKFLOW_RESUMPTION_POLICY`). A `DEFAULT 'auto'` here would have rewritten that
  // history in place and started resubmitting runs on every machine that upgraded. No index:
  // the resumption observer sweeps the handful of non-terminal runs it already holds and
  // never selects on this column.
  addColumn(d, "workflow_definitions", "resumption_policy", "TEXT");
  addColumn(d, "workflow_versions", "resumption_policy", "TEXT");
  // Criterion readiness remains disabled for every historical draft and version. The enum is
  // frozen now so the enforcement phase can consume it without rewriting old rows.
  addColumn(
    d,
    "workflow_definitions",
    "evidence_readiness_policy",
    "TEXT NOT NULL DEFAULT 'off'",
  );
  addColumn(
    d,
    "workflow_versions",
    "evidence_readiness_policy",
    "TEXT NOT NULL DEFAULT 'off'",
  );
  addColumn(d, "workflow_submissions", "readiness_json", "TEXT");
  addColumn(d, "workflow_submissions", "refinement_reason", "TEXT");
  addColumn(d, "workflow_events", "event_id", "TEXT");
  // Pre-release Phase 2 checkouts could already have written an override row without the
  // acknowledgement field. Keep those rows readable as historical unacknowledged actions;
  // every request accepted by this build must explicitly write true.
  addColumn(
    d,
    "workflow_submission_readiness_overrides",
    "acknowledged_risk",
    "INTEGER NOT NULL DEFAULT 0 CHECK (acknowledged_risk IN (0, 1))",
  );
  d.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_events_event_id
            ON workflow_events(event_id) WHERE event_id IS NOT NULL;`);

  // Which provider handed a check its worktree. Editing the CREATE TABLE block above is not
  // enough - it is IF NOT EXISTS, so an operator upgrading into this build keeps the table
  // they already have and every lease write would fail on a column that never appeared.
  //
  // NOT NULL DEFAULT 'treehouse' is a FACT rather than a fallback, and that distinction is
  // the whole migration. Every row that can exist before this column did was written by a
  // build in which the pool was the only way a check could get a tree, so 'treehouse' is
  // what those rows genuinely are - which is what keeps this clear of the trap the table's
  // own comment warns about, where a NULL is indistinguishable from a row written by a build
  // that did not set the column. Here the release path would have to guess, and a wrong
  // guess hands a git worktree to `treehouse return` or abandons a pool slot for good.
  //
  // No backfill statement and no index: the default IS the backfill, and the only reader
  // selects the row it already has by primary key.
  addColumn(d, "workflow_check_leases", "provider", "TEXT NOT NULL DEFAULT 'treehouse'");
  addColumn(d, "workflow_check_leases", "lease_id", "TEXT");
  // Nullable on purpose: NULL is exactly "a build that did not record it", the only kind of
  // row that can exist before this column. Those Git rows keep the registration as their
  // evidence of ownership; see `clearInterruptedRemoval` in check-lease.ts.
  addColumn(d, "workflow_check_leases", "tree_identity", "TEXT");
  addColumn(d, "workflow_check_leases", "attention", "TEXT");
  addColumn(d, "workflow_check_leases", "tree_registration", "TEXT");
  addColumn(d, "workflow_check_leases", "tree_registration_identity", "TEXT");
  // 0 is the truth about every earlier row: no build before this one barred a path.
  addColumn(d, "workflow_check_leases", "guarded", "INTEGER NOT NULL DEFAULT 0");
  addColumn(d, "workflow_repository_local_owners", "lease_cleanup_claimed", "INTEGER NOT NULL DEFAULT 0");
  addColumn(d, "workflow_repository_local_owners", "lease_deleted", "INTEGER NOT NULL DEFAULT 0");

  // `inspector_comments(pr_key)` is the leftmost prefix of the unique index on
  // (pr_key, fingerprint), so it can serve no query that one cannot. Dropped rather
  // than merely removed from the CREATE, or a db created before this build keeps
  // paying for it forever. `comment_id` / `thread_id` are left where they are: SQLite
  // column drops are the expensive kind of migration, the columns are nullable, and
  // every INSERT names its columns, so a leftover one is inert.
  d.exec(`DROP INDEX IF EXISTS idx_inspector_comments_pr;`);

  // Goal intent was originally one sentence plus the latest prompt. Keep the existing row as
  // the best recoverable objective and let the next prompt reconcile it. Numeric defaults make
  // legacy rows explicitly pre-versioned rather than inventing a prompt history they never had.
  addColumn(d, "session_goals", "objective", "TEXT");
  addColumn(d, "session_goals", "opening_prompt", "TEXT");
  addColumn(d, "session_goals", "handoff_released_at", "INTEGER");
  addColumn(d, "session_goals", "deliverable_updated_at", "INTEGER");
  addColumn(d, "session_goals", "latest_prompt_accepted_at", "INTEGER");
  addColumn(d, "session_goals", "focus", "TEXT");
  addColumn(d, "session_goals", "relationship", "TEXT");
  addColumn(d, "session_goals", "rationale", "TEXT");
  // Which goal-context policy judged the stored relationship. NULL on every row written before
  // the classifier saw the reply an instruction answers; the refiner reads that as policy 0.
  addColumn(d, "session_goals", "context_policy", "INTEGER");
  // An `unclear` verdict judged before the reply it answers could be read; rechecked once it can.
  addColumn(d, "session_goals", "context_pending", "INTEGER");
  // Recently accepted instructions (revision, text digest, capture time), kept after they
  // resolve so an identical turn typed just before or after one can be told from its own.
  addColumn(d, "session_goals", "recent_prompts", "TEXT NOT NULL DEFAULT '[]'");
  addColumn(d, "session_goals", "objective_version", "INTEGER NOT NULL DEFAULT 0");
  addColumn(d, "session_goals", "prompt_revision", "INTEGER NOT NULL DEFAULT 0");
  addColumn(d, "session_goals", "resolved_prompt_revision", "INTEGER NOT NULL DEFAULT 0");
  addColumn(d, "session_goals", "pending_prompts", "TEXT NOT NULL DEFAULT '[]'");
  // Nullable with no backfill, and both halves of that are the design. The value is a
  // fingerprint of the prompt that was delivered, which is deliberately not stored, so an
  // existing row cannot be recomputed - and a guessed one would suppress a real instruction.
  // A marker written before this column simply cannot recognize its echo, which is the
  // behaviour that shipped without it.
  addColumn(d, "session_launch_turns", "echo_fingerprint", "TEXT");
  //
  // `usage_sources` is new; its defensive cursor-state migrations above also make
  // intermediate development databases safe to reopen. `usage_ledger` does need a user
  // migration: its provenance/pricing defaults identify every old Claude row as reported
  // rather than retroactively estimating or repricing it.

  // --- the archive library's rename, and the one table it cannot rebuild ---------------
  //
  // The three index tables are a PROJECTION of bundle directories, and the reconciler is
  // built to rebuild them from disk - a deleted database simply has no fingerprints, so
  // every bundle looks new. So the disposable half is dropped rather than copied. Copying
  // it would carry a fingerprint and a `last_seen_epoch` from a read this build never
  // performed, and a cache that vouches for bytes nobody verified is worse than no cache:
  // an unchanged fingerprint is exactly what makes a pass skip re-reading a bundle. The
  // operator pays one background re-index, bounded by the existing candidate cap.
  //
  // `scout_capture_jobs` is the opposite kind of table and is COPIED. It is the idempotency
  // and resume ledger, and its `repos_json` holds server-derived checkout roots recorded
  // while the session still existed - "the whole point of reserving on exit is that they are
  // about to stop being derivable". Dropping it would strand an in-flight capture that was
  // reserved but not published, with no way to rebuild the paths it needed.
  //
  // INSERT ... SELECT names every column, so a row arriving from the old table gets
  // `kind = 'scout'`, which is what every such row is: no other kind could be reserved by
  // the build that wrote it.
  if (tableExists(d, "scout_capture_jobs")) {
    d.exec(`
      INSERT OR IGNORE INTO archive_capture_jobs
        (operation_key, task_id, session_id, episode_id, kind, status, producer_id, archive_id,
         report_path, summary, tags_json, supporting_json, title, question, origin_json,
         repos_json, relative_path, capture_status, error, attempts, last_attempt_at,
         created_at, updated_at)
      SELECT
        operation_key, task_id, session_id, episode_id, 'scout', status, producer_id, archive_id,
        report_path, summary, tags_json, supporting_json, title, question, origin_json,
        repos_json, relative_path, capture_status, error, attempts, last_attempt_at,
        created_at, updated_at
      FROM scout_capture_jobs;
      DROP TABLE scout_capture_jobs;
    `);
  }
  d.exec(`
    DROP TABLE IF EXISTS scout_search_segments;
    DROP TABLE IF EXISTS scout_artifacts;
    DROP TABLE IF EXISTS scout_archives;
  `);

  // Which unit of work a capture job covers, for the kinds that can reserve more than one job
  // per task episode. Additive and nullable: every existing row is a scout's, and a scout's
  // job has always covered the whole episode, so null reads as "the episode" rather than as a
  // value that went missing.
  addColumn(d, "archive_capture_jobs", "scope_json", "TEXT");
  // Null preserves legacy directory capture; [] is an explicit (invalid) selection, never discovery.
  addColumn(d, "archive_capture_jobs", "files_json", "TEXT");

  // Prompt context is additive in both places. The capture row is immutable recovery
  // coordination; the archive row is a disposable projection rebuilt from manifests.
  // Null means the row predates prompt retention, never an empty conversation inferred now.
  addColumn(d, "archive_capture_jobs", "prompts_json", "TEXT");
  addColumn(d, "archives", "prompts_json", "TEXT");

  makeArchiveCaptureTaskOptional(d);
  addColumn(d, "archives", "source_session_id", "TEXT");
  addColumn(d, "archives", "source_session_json", "TEXT");
  d.exec("CREATE INDEX IF NOT EXISTS idx_archives_session ON archives(producer_id, source_session_id, sort_at DESC, key DESC)");
  d.exec("CREATE INDEX IF NOT EXISTS idx_archive_capture_jobs_session ON archive_capture_jobs(session_id)");
  // `sessionsBoundToAgents` reads bindings by agent session id, once per discovery sweep
  // while a dispatch invite has no live card.
  d.exec("CREATE INDEX IF NOT EXISTS idx_agent_bindings_agent ON session_agent_bindings(agent_session_id)");

  // Attention-inbox items the operator dismissed without resolving them (schema 24). One row per
  // dismissal key (`attentionDismissalKeys`): an inbox row's item id, or for a row of questions
  // each question's own `review:<id>`. `occurrence` is the fold's fingerprint of what it said
  // when it was dismissed, so it comes back only when it says something new. Rows never expire and are
  // never pruned (`src/server/attention-dismissals.ts`). `revision` is assigned afresh on every
  // write, which rewrites the row, and AUTOINCREMENT never reuses a number - not even the one
  // that rewrite just deleted - so a write that names an older revision than the one stored was
  // made without seeing the newer dismissal and is refused rather than allowed to overwrite it.
  // A new table, so it is created here beside its upgrade path.
  d.exec(`
    CREATE TABLE IF NOT EXISTS attention_dismissals (
      revision     INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id      TEXT NOT NULL UNIQUE,
      occurrence   TEXT NOT NULL,
      dismissed_at INTEGER NOT NULL
    );
  `);

  // Agent reports (schema 46, `src/server/reports.ts`). One row per posted report, never deleted:
  // a report outlives the session that posted it, so nothing here is keyed to a live session and
  // nothing prunes on eviction. `seq` is the number in the public id `r-<seq>`; AUTOINCREMENT so a
  // number is never handed out twice. A replacing report points at the first report of its chain
  // (`root_id`) and marks the one it replaced `superseded_by`; `read_at` is written once, by
  // `ReportManager.markRead`. A new table, so it is created here beside its upgrade path.
  d.exec(`
    CREATE TABLE IF NOT EXISTS reports (
      seq                        INTEGER PRIMARY KEY AUTOINCREMENT,
      id                         TEXT NOT NULL UNIQUE,
      session_id                 TEXT NOT NULL,
      task_id                    TEXT,
      repository                 TEXT,
      author_key                 TEXT NOT NULL,
      author_name                TEXT NOT NULL,
      author_resident_profile_id TEXT,
      title                      TEXT NOT NULL,
      body                       TEXT NOT NULL,
      url                        TEXT,
      document_name              TEXT,
      document_kind              TEXT,
      root_id                    TEXT NOT NULL,
      version                    INTEGER NOT NULL,
      superseded_by              TEXT,
      created_at                 INTEGER NOT NULL,
      root_created_at            INTEGER NOT NULL,
      opened_at                  INTEGER,
      read_at                    INTEGER,
      read_by                    TEXT,
      follow_up_task_id          TEXT,
      announced_as               TEXT,
      announced_at               INTEGER,
      published_archive_key      TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_reports_session ON reports(session_id, seq);
    CREATE INDEX IF NOT EXISTS idx_reports_to_read ON reports(read_at, superseded_by);
  `);
  // Schema 49: when a return digest counted a report, so it notifies no window afterwards. Written
  // once a dashboard claims the digest, so the stamp stays quiet for a window that reconnects or a
  // daemon that restarts before it lands (`ReportManager.digestClaimed`).
  addColumn(d, "reports", "counted_in_digest_at", "INTEGER");
  // Schema 50: muted report authors (`ReportManager.mute`). One row per author key, deleted on
  // Unmute. A mute only hides: it never touches `reports`, so unmuting brings back every report
  // still waiting to be read. A new table, so it is created here beside its upgrade path.
  d.exec(`
    CREATE TABLE IF NOT EXISTS report_mutes (
      author_key  TEXT PRIMARY KEY,
      author_name TEXT NOT NULL,
      muted_at    INTEGER NOT NULL
    );
  `);

  addColumn(d, "reports", "author_spoken_name", "TEXT");
  addColumn(d, "report_mutes", "author_spoken_name", "TEXT");

  addColumn(d, "reports", "author_is_reference_name", "INTEGER NOT NULL DEFAULT 0");
  addColumn(d, "report_mutes", "author_is_reference_name", "INTEGER NOT NULL DEFAULT 0");
  // Recover the source using the profile revision at post time. A profile rename alone
  // can also make the stored spoken and pinned fallback names differ.
  if (databaseSchemaVersion(d) < 65) {
    d.function("normalized_spoken_name", { deterministic: true }, value => {
      const parsed = SpokenNameSchema.safeParse(value);
      return parsed.success ? parsed.data : null;
    });
    d.exec(`
      UPDATE reports SET author_is_reference_name = 1,
        author_spoken_name = COALESCE(author_spoken_name, author_name)
      WHERE author_resident_profile_id IS NOT NULL AND COALESCE(author_spoken_name, author_name) = (
        SELECT CASE WHEN json_valid(settings_json) THEN normalized_spoken_name(json_extract(settings_json, '$.identity.referenceName')) END
        FROM resident_profile_revisions WHERE profile_id = reports.author_resident_profile_id
          AND created_at <= reports.created_at ORDER BY revision DESC LIMIT 1
      );
      UPDATE report_mutes SET author_is_reference_name = 1
      WHERE (SELECT author_is_reference_name FROM reports WHERE reports.author_key = report_mutes.author_key
        AND reports.author_name = report_mutes.author_name
        AND COALESCE(reports.author_spoken_name, reports.author_name) = COALESCE(report_mutes.author_spoken_name, report_mutes.author_name)
        AND created_at <= report_mutes.muted_at ORDER BY seq DESC LIMIT 1) = 1;
    `);
  }

  rebuildInFlightIndexIfStale(d);
  rebuildOutstandingFileCommentIndexIfStale(d);
}

/** Preserve the capture ledger and its indexes while allowing genuinely taskless owners. */
function makeArchiveCaptureTaskOptional(d: DatabaseSync): void {
  const columns = d.prepare("PRAGMA table_info(archive_capture_jobs)").all() as unknown as Array<{ name: string; notnull: number }>;
  if (!columns.find((column) => column.name === "task_id")?.notnull) return;
  const schema = d.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'archive_capture_jobs'").get() as { sql: string };
  const indexes = d.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'archive_capture_jobs' AND sql IS NOT NULL").all() as unknown as Array<{ sql: string }>;
  const replacement = schema.sql.replace(/CREATE TABLE(?: IF NOT EXISTS)? ["`]?archive_capture_jobs["`]?/i, "CREATE TABLE archive_capture_jobs_nullable")
    .replace(/(task_id\s+TEXT)\s+NOT NULL/i, "$1");
  const names = columns.map(({ name }) => `"${name.replaceAll('"', '""')}"`).join(", ");
  d.exec("SAVEPOINT archive_capture_task_optional");
  try {
    d.exec(replacement);
    d.exec(`INSERT INTO archive_capture_jobs_nullable (${names}) SELECT ${names} FROM archive_capture_jobs`);
    d.exec("DROP TABLE archive_capture_jobs");
    d.exec("ALTER TABLE archive_capture_jobs_nullable RENAME TO archive_capture_jobs");
    for (const index of indexes) d.exec(index.sql);
    d.exec("RELEASE archive_capture_task_optional");
  } catch (error) {
    d.exec("ROLLBACK TO archive_capture_task_optional; RELEASE archive_capture_task_optional");
    throw error;
  }
}

/** Whether a table exists in this database, for a migration that has to read the old one. */
function tableExists(d: DatabaseSync, name: string): boolean {
  const row = d
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(name) as { name?: string } | undefined;
  return row?.name === name;
}

/**
 * Rebuild the single-flight index when its stored predicate no longer names the
 * states IN_FLIGHT_ITEM_STATES does.
 *
 * Deriving the SQL only makes the index agree with its readers on a FRESH db:
 * `CREATE UNIQUE INDEX IF NOT EXISTS` leaves an existing index untouched, so a db
 * created before a lifecycle state was added would go on enforcing the old
 * predicate while both TypeScript readers used the new one - exactly the silent
 * drift the shared constant exists to prevent, just deferred to upgrade time.
 *
 * A rebuild can legitimately fail: widening the set can surface rows that already
 * violate single-flight. That's worth reporting, but not worth bricking every
 * subsequent start over - the old index still enforces something, so keep it and
 * say so rather than refusing to open the db.
 *
 * That promise is what makes the TRANSACTION load-bearing rather than tidy. DDL is
 * transactional in SQLite, and without a transaction the DROP commits on its own:
 * the CREATE then fails on the violating rows, the catch logs, and the table is left
 * with NO index at all. Single-flight enforcement is silently gone, and - worse -
 * the next openDb() runs `db.exec(inFlightIndexSql())` against those same rows with
 * nothing to make it a no-op, throws uncaught, and the daemon refuses to start.
 * Failing to rebuild would brick every subsequent start: the exact outcome the catch
 * was written to prevent. Rolling back keeps the old index, so the CREATE stays a
 * no-op and the daemon opens.
 */
function rebuildInFlightIndexIfStale(d: DatabaseSync): void {
  rebuildDerivedPartialIndexIfStale(
    d,
    "one_inflight_per_queue",
    IN_FLIGHT_ITEM_STATES,
    inFlightIndexSql,
    "single-flight",
  );
}

/**
 * The same rebuild for the line-comment outstanding index, for the same reason and with the
 * same failure posture.
 *
 * It exists BEFORE any phase widens the tuple, deliberately: the outstanding-status tuple
 * is a declared cross-phase contract that no later phase may widen, and this is what makes
 * that rule survivable rather than a comment - a build that did widen it would otherwise
 * ship a database still enforcing the old predicate while every TypeScript reader used the
 * new one.
 */
function rebuildOutstandingFileCommentIndexIfStale(d: DatabaseSync): void {
  rebuildDerivedPartialIndexIfStale(
    d,
    "one_outstanding_file_comment",
    OUTSTANDING_THREAD_STATUSES,
    outstandingFileCommentIndexSql,
    "one-outstanding",
  );
}

/**
 * Shared body for the two partial unique indices whose predicate is DERIVED from a
 * TypeScript tuple. The long-form rationale is on `rebuildInFlightIndexIfStale` above; the
 * three properties worth restating where the code is:
 *
 * - `CREATE UNIQUE INDEX IF NOT EXISTS` leaves an EXISTING index untouched, so deriving
 *   the SQL only makes the index agree with its readers on a fresh database. Without this,
 *   the drift the shared constant prevents is merely deferred to upgrade time.
 * - The TRANSACTION is load-bearing, not tidy. DDL is transactional in SQLite; without it
 *   the DROP commits alone, the CREATE fails on rows that already violate the new
 *   predicate, and the table is left with NO index - after which the next `openDb()` runs
 *   the same CREATE against the same rows, throws uncaught, and the daemon refuses to
 *   start. Rolling back keeps the old index, so the CREATE stays a no-op and it opens.
 * - Failing is REPORTED, never fatal. Widening a set can legitimately surface rows that
 *   already violate it, and that is worth saying rather than worth bricking every start.
 */
function rebuildDerivedPartialIndexIfStale(
  d: DatabaseSync,
  name: string,
  want: readonly string[],
  sql: () => string,
  label: string,
): void {
  const row = d
    .prepare(`SELECT sql FROM sqlite_master WHERE type='index' AND name=?`)
    .get(name) as { sql: string | null } | undefined;
  if (!row?.sql) return;
  // SQLite stores the CREATE text with `IF NOT EXISTS` stripped, so compare the one
  // thing that carries meaning: which states the WHERE clause names.
  const stored = new Set([...row.sql.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]));
  const wanted = new Set<string>(want);
  if (stored.size === wanted.size && [...wanted].every((s) => stored.has(s))) return;
  try {
    d.exec("BEGIN IMMEDIATE;");
    d.exec(`DROP INDEX ${name};`);
    d.exec(sql());
    d.exec("COMMIT;");
  } catch (err) {
    // Put the old index back. Swallowing a rollback failure is deliberate: the
    // original error is the one worth reporting, and masking it with "cannot
    // rollback - no transaction is active" would bury the actual cause.
    try {
      d.exec("ROLLBACK;");
    } catch {}
    console.error(
      `[db] could not rebuild ${name} (rows may already violate ` +
        `${label}); keeping the previous index: ${String(err)}`,
    );
  }
}

/**
 * Preserve every native slot ordinal ever issued, including after its row is pruned.
 *
 * The backfill is intentionally idempotent rather than conditional on ADD COLUMN. A build
 * interrupted between an older branch adding the column and filling it can therefore recover,
 * while MAX never lowers a high-water mark after the highest live row has been deleted.
 */
function migrateWorktreeOrdinalHighWater(d: DatabaseSync): void {
  d.exec("BEGIN IMMEDIATE;");
  try {
    addColumn(d, "worktree_pools", "ordinal_high_water", "INTEGER NOT NULL DEFAULT 0");
    d.exec(`
      UPDATE worktree_pools
         SET ordinal_high_water = MAX(
           ordinal_high_water,
           COALESCE((
             SELECT MAX(s.ordinal) FROM worktree_slots s WHERE s.pool_id = worktree_pools.id
           ), 0)
         );
    `);
    d.exec("COMMIT;");
  } catch (error) {
    try {
      d.exec("ROLLBACK;");
    } catch {}
    throw error;
  }
}

/**
 * Number today's backlog the first time `backlog_rank` exists, in the order the board was
 * already drawing - most urgent first, oldest first inside a priority - so an operator who
 * upgrades into manual ordering sees exactly the column they saw yesterday, and only then
 * starts rearranging it.
 *
 * Runs once, hung off `addColumn`'s did-it-add return. A row that loses its rank LATER is
 * not this function's problem and cannot be: see the unconditional `repairBacklogRanks`
 * call at the call site.
 *
 * The `CASE` is a hand-copy of `PRIORITY_RANK`/`UNSET_RANK` from `src/shared/task.ts` into
 * SQL - `blocker` 4, `high` 3, `med` 2, unset 1, `low` 0, with unset deliberately ABOVE
 * `low` - because `byPriorityThenAge` cannot be called from inside a SQL statement and
 * loading the whole backlog to sort it in JS would be a second ordering to keep in step.
 * Nothing but a test will notice the two drifting, so `test/backlog-rank.test.ts` asserts
 * they agree for every priority including unset. Ties break on `created_at` then `id`, the
 * same total order the comparator uses, so the numbering is deterministic.
 */
function backfillBacklogRank(d: DatabaseSync): void {
  d.exec(`
    WITH ranked AS (
      SELECT id, ROW_NUMBER() OVER (
        ORDER BY CASE priority
                   WHEN 'blocker' THEN 4
                   WHEN 'high' THEN 3
                   WHEN 'med' THEN 2
                   WHEN 'low' THEN 0
                   ELSE 1
                 END DESC,
                 created_at ASC,
                 id ASC
      ) AS n
      FROM tasks WHERE status = 'backlog'
    )
    UPDATE tasks SET backlog_rank = (SELECT n FROM ranked WHERE ranked.id = tasks.id) * ${RANK_STEP}
    WHERE id IN (SELECT id FROM ranked);
  `);
}

/** Keep retirement identities and their snapshot cutoffs atomic across interrupted upgrades. */
function migrateCoverageRetirements(d: DatabaseSync): void {
  d.exec("BEGIN IMMEDIATE;");
  try {
    const retirementBoundaryAdded = addColumn(d, "workflow_submissions", "coverage_retirement_sequence", "INTEGER NOT NULL DEFAULT 0");
    const retirementSequenceAdded = addColumn(d, "workflow_evidence_coverage_retirements", "sequence", "INTEGER NOT NULL DEFAULT 0");
    addColumn(d, "workflow_evidence_coverage_retirements", "staging_ids_json", "TEXT NOT NULL DEFAULT '[]'");
    // NULL keeps historical withdrawals global; scoped replacement preserves sibling proof.
    addColumn(d, "workflow_evidence_coverage_retirements", "source_roots_json", "TEXT");
    if (retirementSequenceAdded) {
      d.exec(`UPDATE workflow_evidence_coverage_retirements AS retirement
        SET sequence = rowid, staging_ids_json = (
          SELECT json_group_array(DISTINCT c.staging_id)
          FROM workflow_submission_evidence_coverage c
          JOIN workflow_submissions s ON s.id = c.submission_id
          JOIN workflow_runs r ON r.id = s.run_id
          JOIN workflow_bindings b ON b.id = r.binding_id
          WHERE c.client_criterion_id = retirement.client_criterion_id AND c.generation <= retirement.generation
            AND (b.note_key = retirement.note_key OR EXISTS (
              SELECT 1 FROM workflow_events e WHERE e.run_id = r.id AND e.event_kind = 'binding_reattached'
                AND json_extract(e.payload_json, '$.priorNoteKey') = retirement.note_key AND c.created_at <= e.ts
            ))
        )`);
    }
    if (retirementBoundaryAdded) {
      d.exec(`UPDATE workflow_submissions AS s SET coverage_retirement_sequence = COALESCE((
        SELECT MAX(retirement.sequence) FROM workflow_evidence_coverage_retirements retirement
        JOIN workflow_runs r ON r.id = s.run_id JOIN workflow_bindings b ON b.id = r.binding_id
        WHERE retirement.note_key = b.note_key AND retirement.generation <= s.staged_image_generation
      ), 0)`);
    }
    d.exec("CREATE INDEX IF NOT EXISTS idx_workflow_coverage_retirement_sequence ON workflow_evidence_coverage_retirements(sequence)");
    d.exec("CREATE INDEX IF NOT EXISTS idx_workflow_submission_retirement_sequence ON workflow_submissions(coverage_retirement_sequence)");
    d.exec("COMMIT;");
  } catch (error) {
    try { d.exec("ROLLBACK;"); } catch {}
    throw error;
  }
}

function migrateTaskHomeName(d: DatabaseSync): void {
  try {
    d.exec("BEGIN IMMEDIATE;");
    if (addColumn(d, "tasks", "home_name", "TEXT") && hasColumn(d, "tasks", "tmux_session")) {
      d.exec(`UPDATE tasks SET home_name = tmux_session WHERE home_name IS NULL AND tmux_session IS NOT NULL;`);
    }
    d.exec("COMMIT;");
  } catch (err) {
    try {
      d.exec("ROLLBACK;");
    } catch {}
    throw err;
  }
}

/** Whether a table already has a column. The building block of an idempotent migration. */
function hasColumn(d: DatabaseSync, table: string, column: string): boolean {
  const cols = d.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>;
  return cols.some((c) => c.name === column);
}

/**
 * Add a column unless it's already there. The idempotent half of a migration.
 *
 * Returns whether it ADDED the column (false when it was already present), so a caller can
 * hang a one-time data backfill off "the column is new" rather than re-running it on every
 * open - see the `home_name` migration.
 */
/**
 * Add `legacy_posted` and run its backfill in one transaction. `addColumn` answers "added" only
 * once, so a column committed without its backfill would leave every legacy row NULL for good.
 */
function migrateInspectorLegacyPosted(d: DatabaseSync): void {
  try {
    d.exec("BEGIN IMMEDIATE;");
    if (addColumn(d, "inspector_comments", "legacy_posted", "TEXT")) backfillInspectorLegacyPosted(d);
    d.exec("COMMIT;");
  } catch (err) {
    try {
      d.exec("ROLLBACK;");
    } catch {}
    throw err;
  }
}

/**
 * Classify every finding that predates `posted_at` by what its row proves.
 *
 * - `posted`: an `open` row is confirmed on GitHub, and replies or an answered comment
 *   exist only on a GitHub thread.
 * - `unposted`: a `drafted` row was never posted.
 * - `unknown`: everything else - a resolved row with no replies, or one left in `posting`.
 *
 * Runs once, in the migration that adds the column, so it can only ever see legacy rows.
 */
function backfillInspectorLegacyPosted(d: DatabaseSync): void {
  d.exec(`UPDATE inspector_comments
             SET legacy_posted = CASE
               WHEN status = 'open' OR replies > 0 OR answered_comment_id IS NOT NULL THEN 'posted'
               WHEN status = 'drafted' THEN 'unposted'
               ELSE 'unknown'
             END`);
}

/**
 * Add `quarantine_category` and run its backfill in one transaction, for the same reason as
 * `migrateInspectorLegacyPosted`: the column is new exactly once.
 */
function migrateWorktreeQuarantineCategory(d: DatabaseSync): void {
  try {
    d.exec("BEGIN IMMEDIATE;");
    if (addColumn(d, "worktree_slots", "quarantine_category", "TEXT")) backfillWorktreeQuarantineCategory(d);
    d.exec("COMMIT;");
  } catch (err) {
    try {
      d.exec("ROLLBACK;");
    } catch {}
    throw err;
  }
}

/**
 * The quarantine reasons earlier builds wrote only when an observer did not answer: the
 * process listing, a Git read, the registration list, or a domain-ownership lookup. Exact text,
 * or a prefix where the reason carried its detail. This is the one place reason text is ever
 * read for meaning, and only because a legacy row has nothing else; a new quarantine records
 * its category directly and is never classified from prose.
 */
const LEGACY_OBSERVATION_QUARANTINE_REASONS = [
  "slot process occupancy is unknown",
  "slot Git state is unknown",
  "slot Git state could not be inspected",
  "Git registrations could not be read",
  "last-released domain ownership could not be read",
  "last-released domain ownership is unknown",
  "leased domain ownership is unknown",
] as const;
const LEGACY_OBSERVATION_QUARANTINE_PREFIXES = [
  "slot occupancy became unknown before ",
  "Git worktree registrations are unknown: ",
] as const;

/**
 * Classify the quarantines that predate the category. Runs once, in the migration that adds
 * the column, so it only ever sees legacy rows. A legacy reason it does not recognize stays
 * NULL, which is never recovered automatically. Recovery still re-proves every fact, so a
 * classified slot that is in fact dirty, occupied, moved or leased stays quarantined.
 */
//
// Category is not the whole of recoverability. The "slot occupancy became unknown before ..."
// rows this classifies as observations usually still hold the reservation an older build never
// undid, and recovery never releases a lease, so they can never come back on their own. Any
// consumer asking "will Reconcile recover this slot?" must use `quarantineAutoRecoverable`
// (category AND no active lease, the same rule `recoverQuarantined` enforces), never
// `quarantineRecoverable` on the category alone.
function backfillWorktreeQuarantineCategory(d: DatabaseSync): void {
  const exact = LEGACY_OBSERVATION_QUARANTINE_REASONS.map(() => "?").join(", ");
  // `substr` rather than LIKE: a reason may contain `%` or `_`, and this must be exact.
  const prefixes = LEGACY_OBSERVATION_QUARANTINE_PREFIXES.map(() => "substr(quarantine_reason, 1, ?) = ?").join(" OR ");
  d.prepare(
    `UPDATE worktree_slots SET quarantine_category = 'observation'
      WHERE state = 'quarantined' AND (quarantine_reason IN (${exact}) OR ${prefixes})`,
  ).run(
    ...LEGACY_OBSERVATION_QUARANTINE_REASONS,
    ...LEGACY_OBSERVATION_QUARANTINE_PREFIXES.flatMap((prefix) => [prefix.length, prefix]),
  );
}

/**
 * Schema 36: headless mode's tables and columns (spec 2.4). Idempotent, because `migrate` runs
 * on every start. The table is created before any index on it, and a column is added before any
 * index that names it, so an upgraded database never indexes a column it does not have yet.
 */
function migrateHomeDispatch(d: DatabaseSync): void {
  addColumn(d, "tasks", "origin_surface", "TEXT");
  addColumn(d, "tasks", "origin_repo", "TEXT");
  addColumn(d, "tasks", "origin_session_id", "TEXT");
  addColumn(d, "session_standing_instructions", "repo_task_skills", "TEXT");
  d.exec(`
    CREATE TABLE IF NOT EXISTS home_dispatch_sessions (
      session_id          TEXT PRIMARY KEY,
      harness             TEXT NOT NULL,
      cwd                 TEXT NOT NULL,
      repo_root           TEXT,
      client_version      TEXT,
      start_source        TEXT,
      entrypoint          TEXT,
      launcher_offered_at INTEGER,
      launcher_disabled   INTEGER NOT NULL DEFAULT 0,
      started_at          INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_home_dispatch_sessions_repo
      ON home_dispatch_sessions(repo_root);
    -- One row per answer, keyed by the review it settled, so a retry finds its own receipt.
    CREATE TABLE IF NOT EXISTS home_dispatch_receipts (
      review_id  TEXT PRIMARY KEY,
      task_id    TEXT NOT NULL,
      session_id TEXT,
      surface    TEXT NOT NULL,
      sent       TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_home_dispatch_receipts_age
      ON home_dispatch_receipts(created_at);
  `);
}

/**
 * Schema 40: a task's work unit id. The column before the index that names it, so an upgraded
 * database never indexes a column it does not have yet. No backfill (decision D3).
 */
function migrateTaskWorkUnit(d: DatabaseSync): void {
  addColumn(d, "tasks", "work_unit_id", "TEXT");
  d.exec("CREATE INDEX IF NOT EXISTS idx_tasks_work_unit ON tasks(work_unit_id)");
}

/**
 * Schema 43: the launch record - the work unit each session's agent was started with.
 *
 * Its own table, keyed like `session_standing_instructions` (noteKeyFor = agentSessionId ??
 * synthetic id) and for the same reason: it describes the PROCESS, which a `/clear` or an
 * assign does not end, so the row follows the session across every note-key rotation. One row
 * per session whose agent carries a work unit; an agent started with none has no row.
 * Additive: an upgraded database gains an empty table.
 */
function migrateLaunchWorkUnits(d: DatabaseSync): void {
  d.exec(`
    CREATE TABLE IF NOT EXISTS session_launch_work_units (
      note_key     TEXT PRIMARY KEY,
      work_unit_id TEXT NOT NULL,
      created_at   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_session_launch_work_units_age
      ON session_launch_work_units(created_at);
  `);
}

function addColumn(d: DatabaseSync, table: string, column: string, decl: string): boolean {
  if (hasColumn(d, table, column)) return false;
  d.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl};`);
  return true;
}

interface ReviewRow {
  id: string;
  session_id: string;
  kind: string;
  title: string;
  body: string;
  status: string;
  response: string | null;
  decisions: string | null;
  selections: string | null;
  resolved_by: string | null;
  created_at: number;
  resolved_at: number | null;
  mcp_wait_detached_at: number | null;
  continuation_queued_at: number | null;
  snoozable?: number | null;
  snoozed_at?: number | null;
  snoozed_until?: number | null;
  snooze_mode?: string | null;
  snooze_option_id?: string | null;
  snooze_reminded_at?: number | null;
  snooze_instruction_owed_at?: number | null;
  snooze_instruction_queued_at?: number | null;
  filed_by_voice_at?: number | null;
  wait_mode?: string | null;
  meanwhile?: string | null;
  closed_reason?: string | null;
  revises_review_id?: string | null;
  revision?: number | null;
}

function rowToReview(r: ReviewRow): ReviewItem {
  const snooze = rowToSnooze(r);
  const closedReason = readPersistedEnum(REVIEW_CLOSED_REASONS, r.closed_reason);
  const kind = r.kind as ReviewKind;
  const status = r.status as ReviewStatus;
  const decisions = parseJsonArray<PlanDecision>(r.decisions);
  return {
    id: r.id,
    sessionId: r.session_id,
    kind,
    title: r.title,
    body: r.body,
    status,
    response: r.response,
    // Add text entry to open questions while preserving the stored conversation history.
    decisions: status === "pending" || status === "snoozed"
      ? restoreRequestInputText(kind, decisions)
      : decisions,
    selections: parseJsonArray<PlanDecisionAnswer>(r.selections),
    resolvedBy: (r.resolved_by as ReviewActor | null) ?? null,
    // Spread only when set, so a row that never offered or used "Remind me later" decodes to
    // exactly the item it always did.
    ...(r.snoozable === 1 ? { snoozable: true } : {}),
    ...(snooze ? { snooze } : {}),
    // Spread only when set, like the snooze, so a call-mode row decodes exactly as it always did.
    // An unknown wait mode reads as call mode: the conservative reading holds and delivers less.
    ...(r.filed_by_voice_at != null ? { filedByVoiceAt: r.filed_by_voice_at } : {}),
    ...(r.wait_mode === "message" ? { waitMode: "message" as const } : {}),
    ...(r.meanwhile ? { meanwhile: r.meanwhile } : {}),
    ...(closedReason ? { closedReason } : {}),
    // Spread only when both halves are stored, so a form that revises nothing decodes exactly as
    // it always did.
    ...(r.revises_review_id && typeof r.revision === "number" && Number.isSafeInteger(r.revision) && r.revision >= 2
      ? { revision: { number: r.revision, previousId: r.revises_review_id } } : {}),
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
  };
}

/**
 * A row's "Remind me later", or null when it was never snoozed. A mode this build cannot read
 * decodes as best judgment: the agent was told whatever it was told when the snooze was made,
 * and the dashboard only needs a reading it can render.
 */
function rowToSnooze(r: ReviewRow): ReviewSnooze | null {
  if (r.snoozed_at == null || r.snoozed_until == null) return null;
  return {
    at: r.snoozed_at,
    until: r.snoozed_until,
    mode: readPersistedEnum(REVIEW_SNOOZE_MODES, r.snooze_mode) ?? "judgment",
    optionId: r.snooze_option_id ?? null,
    remindedAt: r.snooze_reminded_at ?? null,
    // A recorded mode is what the agent was told. Only a silent message-mode "Keep doing what it
    // said" snooze leaves it unrecorded (`snoozeReviewRow`); a judgment snooze stored before that
    // rule did tell its agent, and keeps reading as told. Spread only when false, so every other
    // row decodes exactly as it always did.
    ...(r.snooze_mode == null ? { instructed: false } : {}),
  };
}

/**
 * Decode one of the review table's JSON array columns (`decisions`, `selections`). A
 * malformed blob returns null rather than throwing: one corrupt row must not take down
 * `loadPendingReviews` and every review with it, and "absent" is the safe degradation for
 * both - the card renders as a plain plan, and the transcript falls back to the response
 * prose instead of replaying a form it cannot trust.
 */
function parseJsonArray<T>(raw: string | null): T[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : null;
  } catch {
    return null;
  }
}

/**
 * Write a new review row.
 *
 * A message-mode question is born detached: `mcp_wait_detached_at` is its creation time, in the
 * same statement, because no MCP call is waiting for its answer. That is what lets the existing
 * continuation outbox, startup recovery, runtime transfer and orphaning carry it without a path
 * of their own.
 */
export function insertReview(r: ReviewItem): void {
  const message = r.waitMode === "message";
  openDb()
    .prepare(
      `INSERT INTO reviews (id, session_id, kind, title, body, status, response, decisions, snoozable, created_at, resolved_at,
                            wait_mode, meanwhile, mcp_wait_detached_at, revises_review_id, revision, voice_conversion_blocked)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    )
    .run(
      r.id,
      r.sessionId,
      r.kind,
      r.title,
      r.body,
      r.status,
      r.response,
      jsonArrayColumn(r.decisions),
      r.snoozable === true ? 1 : null,
      r.createdAt,
      r.resolvedAt,
      message ? "message" : null,
      r.meanwhile ?? null,
      message ? r.createdAt : null,
      r.revision?.previousId ?? null,
      r.revision?.number ?? null,
    );
}

/** One review row by id, whatever its status or age, or null when no review has that id. */
export function loadReview(id: string): ReviewItem | null {
  return loadReviewsByIds([id])[0] ?? null;
}

/** The id of the form that revises this one (`revises_review_id`), or null when none does. */
export function reviewRevisedBy(id: string): string | null {
  const row = openDb().prepare("SELECT id FROM reviews WHERE revises_review_id = ?").get(id) as { id: string } | undefined;
  return row?.id ?? null;
}

/**
 * Park a pending question until `until`: the operator chose "Remind me later".
 *
 * One statement, conditioned on `status = 'pending'`, so a snooze racing an answer can only
 * land on a question still open. It also records the MCP wait as detached, because the agent's
 * blocking call returns with this snooze: whatever the operator says later can only reach the
 * agent through the continuation outbox (`loadReviewContinuationCandidates`).
 *
 * `snooze_mode` and `snooze_option_id` are written only on the FIRST snooze. That is the one
 * time the agent is told what to do meanwhile; a second snooze of a question that came back
 * moves `until` and nothing the agent was told.
 *
 * A message-mode question (`wait_mode = 'message'`) is always unheard and
 * detached, yet snoozing it in `judgment` mode owes the agent nothing: that choice reads "Keep
 * doing what it said", and the agent was already told to carry on when the question was filed.
 * Telling it again would interrupt a turn to repeat its own receipt. `option` and `hold` change
 * what it does, so they are owed exactly as for any other detached question.
 *
 * Because that silent snooze tells the agent nothing, it does not use up the first-snooze slot:
 * `snooze_mode` and `snooze_option_id` stay NULL (and read back as `judgment`), so when the
 * question comes back and is snoozed again on Hold or a provisional option, that choice is
 * stored and sent exactly as a first snooze's would be.
 */
export function snoozeReviewRow(
  id: string,
  snooze: {
    at: number;
    until: number;
    mode: ReviewSnooze["mode"];
    optionId: string | null;
    /** An MCP wait is attached right now, so the agent hears this snooze as its tool result. */
    listening: boolean;
  },
): { review: ReviewItem; instructionOwed: boolean } | null {
  // Every SET expression reads the row as it was BEFORE this statement, so the instruction is
  // owed exactly when this is the first snooze, nothing is listening, and the wait had already
  // been recorded as detached - the one case in which the agent would otherwise never be told.
  const row = openDb()
    .prepare(
      `UPDATE reviews
          SET status = 'snoozed',
              snoozed_at = ?,
              snoozed_until = ?,
              snooze_instruction_owed_at = CASE
                WHEN ? = 0 AND snooze_mode IS NULL AND mcp_wait_detached_at IS NOT NULL
                  AND NOT (wait_mode IS 'message' AND ? = 'judgment') THEN ?
                ELSE snooze_instruction_owed_at END,
              snooze_option_id = CASE
                WHEN snooze_mode IS NULL AND NOT (wait_mode IS 'message' AND ? = 'judgment') THEN ?
                ELSE snooze_option_id END,
              snooze_mode = CASE
                WHEN snooze_mode IS NULL AND NOT (wait_mode IS 'message' AND ? = 'judgment') THEN ?
                ELSE snooze_mode END,
              mcp_wait_detached_at = COALESCE(mcp_wait_detached_at, ?)
        WHERE id = ? AND status = 'pending'
        RETURNING *`,
    )
    .get(
      snooze.at,
      snooze.until,
      snooze.listening ? 1 : 0,
      snooze.mode,
      snooze.at,
      snooze.mode,
      snooze.optionId,
      snooze.mode,
      snooze.mode,
      snooze.at,
      id,
    ) as unknown as ReviewRow | undefined;
  if (!row) return null;
  return {
    review: rowToReview(row),
    instructionOwed: row.snooze_instruction_owed_at != null && row.snooze_instruction_queued_at == null,
  };
}

/**
 * Snoozed questions whose "carry on" instruction is owed to the agent as a message and not yet
 * queued. Still unanswered (snoozed, or back as a reminder) and with no answer queued either:
 * once the answer is on its way the interim instruction has nothing left to say.
 */
export function loadSnoozeInstructionCandidates(id?: string): ReviewItem[] {
  const suffix = id === undefined ? "" : " AND id = ?";
  const rows = openDb()
    .prepare(
      `SELECT * FROM reviews
        WHERE snooze_instruction_owed_at IS NOT NULL
          AND snooze_instruction_queued_at IS NULL
          AND continuation_queued_at IS NULL
          AND status IN ('snoozed', 'pending')${suffix}
        ORDER BY snooze_instruction_owed_at ASC, created_at ASC`,
    )
    .all(...(id === undefined ? [] : [id])) as unknown as ReviewRow[];
  return rows.map(rowToReview);
}

/** Bring a snoozed question back to the operator: pending again, stamped as a reminder. */
export function wakeReviewRow(id: string, at: number): ReviewItem | null {
  const row = openDb()
    .prepare(
      `UPDATE reviews
          SET status = 'pending', snooze_reminded_at = ?
        WHERE id = ? AND status = 'snoozed'
        RETURNING *`,
    )
    .get(at, id) as unknown as ReviewRow | undefined;
  return row ? rowToReview(row) : null;
}

/**
 * Settle a review: its status, what the human said, what they picked, and who they were.
 *
 * All five move together in one statement because they describe a single event. Splitting
 * the two new columns into a second UPDATE would leave a window in which the row is
 * `answered` but unattributed, and the conversation reads that as "not a human's answer".
 */
export function updateReviewStatus(
  id: string,
  status: ReviewStatus,
  response: string | null,
  resolvedAt: number | null,
  selections: PlanDecisionAnswer[] | null = null,
  resolvedBy: ReviewActor | null = null,
  /** Why the daemon closed it unanswered, written in the same statement as the settle. */
  closedReason: ReviewClosedReason | null = null,
): void {
  openDb()
    .prepare(
      `UPDATE reviews
          SET status = ?, response = ?, resolved_at = ?, selections = ?, resolved_by = ?, closed_reason = ?
        WHERE id = ?`,
    )
    .run(status, response, resolvedAt, jsonArrayColumn(selections), resolvedBy, closedReason, id);
}

/**
 * Record that the MCP host stopped waiting for this review's tool result.
 *
 * Idempotent because cancellation can be observed both by the MCP child and by startup
 * recovery. The first timestamp is the useful one: it says when the direct result channel
 * ceased to be authoritative.
 */
export function markReviewWaitDetached(id: string, at: number): ReviewItem | null {
  const d = openDb();
  d.prepare(
    `UPDATE reviews
        SET mcp_wait_detached_at = COALESCE(mcp_wait_detached_at, ?)
      WHERE id = ?`,
  ).run(at, id);
  const row = d.prepare(`SELECT * FROM reviews WHERE id = ?`).get(id) as unknown as
    | ReviewRow
    | undefined;
  return row ? rowToReview(row) : null;
}

/** A legacy call has no per-caller identity to release its hold, even between polls or across restart. */
export function blockReviewVoiceConversion(id: string): void {
  openDb().prepare(`UPDATE reviews SET voice_conversion_blocked = 1
    WHERE id = ? AND status = 'pending' AND voice_conversion_blocked = 0
      AND (kind = 'plan-decisions' OR (kind = 'input' AND snoozable = 1))`).run(id);
}

/** Speech queued for this conversation while this call was open, still awaiting delivery. */
export function hasQueuedSpeechForReview(reviewId: string, noteKey: string): boolean {
  return Boolean(openDb().prepare(`SELECT 1 FROM spoken_turn_review_waits w
    JOIN pending_turns t ON t.id = w.turn_id
    WHERE w.review_id = ? AND t.note_key = ? AND t.state = 'queued' LIMIT 1`).get(reviewId, noteKey));
}

/** File the pending ask and route its eventual answer through the outbox in the same write. */
export function fileReviewByVoice(id: string, at: number): ReviewItem | null {
  const row = openDb().prepare(`UPDATE reviews
    SET wait_mode = 'message', filed_by_voice_at = ?, mcp_wait_detached_at = ?
    WHERE id = ? AND status = 'pending' AND wait_mode IS NULL AND voice_conversion_blocked = 0
      AND (kind = 'plan-decisions' OR (kind = 'input' AND snoozable = 1))
    RETURNING *`).get(at, at, id) as unknown as ReviewRow | undefined;
  return row ? rowToReview(row) : null;
}

/**
 * A call has started waiting on a message-mode question: an MCP child from an older build
 * re-attached to it (`ReviewManager.attachCall`). From here it is a call-mode question: the
 * wait mode is cleared, with the `meanwhile` line that no longer describes a blocked agent, and
 * so is the detach it was born with, so it counts as a pending review,
 * its answer is that call's result, and it reaches the outbox only if the call later detaches,
 * exactly as any call-mode question's does. Only while still pending and not yet handed to the
 * outbox. Returns whether the row changed.
 */
export function markReviewWaitAttached(id: string): boolean {
  const result = openDb()
    .prepare(
      `UPDATE reviews SET mcp_wait_detached_at = NULL, wait_mode = NULL, meanwhile = NULL
        WHERE id = ? AND status = 'pending' AND continuation_queued_at IS NULL AND filed_by_voice_at IS NULL`,
    )
    .run(id);
  return Number(result.changes) > 0;
}

/**
 * A call still owns this review's answer: its wait was never recorded as detached. True from the
 * ask until a cancellation, a restart or a snooze detaches it, including before the first poll.
 */
export function reviewWaitAttached(id: string): boolean {
  const row = openDb().prepare("SELECT mcp_wait_detached_at FROM reviews WHERE id = ?").get(id) as
    | { mcp_wait_detached_at: number | null }
    | undefined;
  return row !== undefined && row.mcp_wait_detached_at === null;
}

/** Quote fixed identifiers from a shared policy as SQL string literals. Never pass input here. */
function sqlLiterals(values: Iterable<string>): string {
  return [...values].map((value) => `'${value.replaceAll("'", "''")}'`).join(", ");
}

/**
 * `isConversationQuestionRecord` over a review row, built from `CONVERSATION_QUESTION_RECORDS`, so
 * the history route admits exactly the questions the dashboard admits live. Exported so a test can
 * show the two agree over every defined case.
 */
export function conversationQuestionRecordSql(): string {
  const { waitModes, closedReasons } = CONVERSATION_QUESTION_RECORDS;
  return `(wait_mode IN (${sqlLiterals(waitModes)}) OR closed_reason IN (${sqlLiterals(closedReasons)}))`;
}

/**
 * The outbox's eligibility over a review row, built from the shared `CONTINUATION_ACTOR_POLICY`
 * and `HUMAN_REVIEW_STATUSES` that `deliversContinuation` reads, so the in-memory publish
 * decision and the atomic queue check cannot drift. Kept in SQL so `queueReviewPendingTurn`
 * still decides inside its transaction.
 */
const CONTINUATION_ACTOR_SQL = (() => {
  const { anyWait, messageWait } = CONTINUATION_ACTOR_POLICY;
  return `(resolved_by IN (${sqlLiterals(anyWait.actors)})
            ${anyWait.prefixes.map((prefix) => `OR resolved_by LIKE ${sqlLiterals([`${prefix}%`])}`).join(" ")}
            OR (wait_mode = 'message' AND resolved_by IN (${sqlLiterals(messageWait.actors)})))`;
})();
const CONTINUATION_STATUS_SQL = `status IN (${sqlLiterals(HUMAN_REVIEW_STATUSES)})`;

/**
 * SQL for "settled by a home session or mctl", built from the same list `isHomeDispatchActor` reads
 * (`@shared/review-item.ts`), so the TypeScript predicate and every query below cannot drift. The
 * values are fixed literals from that list, never request data.
 */
const HOME_DISPATCH_ACTOR_SQL = [
  ...HOME_DISPATCH_ACTOR_NAMES.map((name) => `resolved_by = '${name}'`),
  ...HOME_DISPATCH_ACTOR_PREFIXES.map((prefix) => `resolved_by LIKE '${prefix}%'`),
].join(" OR ");

/** Resolutions that have lost (or never had) their MCP result channel and still need a session turn. */
export function loadReviewContinuationCandidates(id?: string): ReviewItem[] {
  const suffix = id === undefined ? "" : " AND id = ?";
  const rows = openDb()
    .prepare(
      `SELECT * FROM reviews
        WHERE mcp_wait_detached_at IS NOT NULL
          AND continuation_queued_at IS NULL
          AND ${CONTINUATION_ACTOR_SQL}
          AND ${CONTINUATION_STATUS_SQL}${suffix}
        ORDER BY resolved_at ASC, created_at ASC`,
    )
    .all(...(id === undefined ? [] : [id])) as unknown as ReviewRow[];
  return rows.map(rowToReview);
}

/**
 * Atomically hand one detached review answer to the durable human-turn outbox.
 *
 * The review stamp and pending-turn insert are one transaction. A daemon crash can leave
 * neither or both, never a review claiming delivery with no queued turn and never two turns
 * for one review after startup reconciliation retries it.
 */
export function createReviewContinuationPendingTurn(input: ReviewPendingTurnInput): PendingTurn | null {
  // A message-mode question's answer is daemon-written news, whoever resolved
  // it, so it takes its own id under the shared prefix. Only a pending ask can change wait mode, so the
  // resolved row already carries its final mode.
  const mode = openDb().prepare("SELECT wait_mode FROM reviews WHERE id = ?").get(input.reviewId) as
    | { wait_mode: string | null }
    | undefined;
  return queueReviewPendingTurn(input, {
    turnId: `${mode?.wait_mode === "message" ? MESSAGE_ANSWER_TURN_PREFIX : REVIEW_MESSAGE_TURN_PREFIX}${input.reviewId}`,
    eligible: `mcp_wait_detached_at IS NOT NULL
            AND continuation_queued_at IS NULL
            AND ${CONTINUATION_ACTOR_SQL}
            AND ${CONTINUATION_STATUS_SQL}`,
    stamp: "continuation_queued_at",
    coalesce: mode?.wait_mode === "message",
    envelope: "answer",
  });
}

/**
 * The turn id prefix of an answer to a message-mode question. Recorded as
 * daemon-authored (`daemonAuthorOf` in `pending-turns.ts`): it is never captured as a Goal
 * revision or echoed as an operator turn, because the operator's answer is already in the
 * conversation as the answer entry and Foreman's or a standing approval's was never theirs.
 * It keeps the `review-continuation:` prefix, which resident pacing reads. A call-mode answer
 * that lost its call keeps the bare `review-continuation:<id>` and operator authorship.
 */
export const MESSAGE_ANSWER_TURN_PREFIX = `${REVIEW_MESSAGE_TURN_PREFIX}answer:`;

/**
 * Atomically hand a snoozed question's owed "carry on" instruction to the same outbox.
 *
 * Its own turn id and its own stamp, so it can never stand in for the answer's continuation.
 * The id keeps the `review-continuation:` prefix on purpose: it is daemon-written news about a
 * review, which every reader of that prefix (a resident's pacing) already treats correctly.
 */
export const SNOOZE_INSTRUCTION_TURN_PREFIX = `${REVIEW_MESSAGE_TURN_PREFIX}snooze:`;

/** Cancel only an unclaimed instruction; return its conversation key for publication after commit. */
export function cancelUnclaimedSnoozeInstruction(reviewId: string): string | null {
  const row = openDb().prepare(`DELETE FROM pending_turns
    WHERE id = ? AND state = 'queued' AND claimed_at IS NULL
    RETURNING note_key`).get(`${SNOOZE_INSTRUCTION_TURN_PREFIX}${reviewId}`) as { note_key: string } | undefined;
  return row?.note_key ?? null;
}

export function createSnoozeInstructionPendingTurn(input: ReviewPendingTurnInput): PendingTurn | null {
  return queueReviewPendingTurn(input, {
    turnId: `${SNOOZE_INSTRUCTION_TURN_PREFIX}${input.reviewId}`,
    eligible: `snooze_instruction_owed_at IS NOT NULL
            AND snooze_instruction_queued_at IS NULL
            AND continuation_queued_at IS NULL
            AND status IN ('snoozed', 'pending')`,
    stamp: "snooze_instruction_queued_at",
    envelope: "remind-later",
  });
}

/** One review message for the outbox. `text` is what the agent receives below any marker line. */
export interface ReviewPendingTurnInput {
  reviewId: string;
  noteKey: string;
  text: string;
  now: number;
}

function queueReviewPendingTurn(
  input: ReviewPendingTurnInput,
  kind: {
    turnId: string;
    coalesce?: boolean;
    /** SQL over the review row: whether this turn is still owed. */
    eligible: string;
    /** The review column that records it was queued, which `eligible` must test as NULL. */
    stamp: "continuation_queued_at" | "snooze_instruction_queued_at";
    /** The marker line this message carries when it is marked (`review-message-envelope.ts`). */
    envelope: ReviewEnvelopeKind;
  },
): PendingTurn | null {
  const d = openDb();
  d.exec("BEGIN IMMEDIATE");
  try {
    const eligible = d
      .prepare(`SELECT wait_mode FROM reviews WHERE id = ? AND ${kind.eligible}`)
      .get(input.reviewId) as unknown as { wait_mode: string | null } | undefined;
    if (!eligible) {
      d.exec("COMMIT");
      return null;
    }
    // The marker line is composed here, where the row's final text is written, so a fold
    // below can rewrite it to name every review the row carries. The text under it is exactly
    // what the agent received before the marker existed.
    const text = wrapReviewEnvelope(kind.envelope, [input.reviewId], input.text);
    // Only untouched answer rows may grow. Preserve the first answer's escalation clock,
    // prefix and authorship; never rewrite a claimed or uncertain delivery. Look only at
    // the conversation's tail: appending to an earlier answer would pass intervening turns.
    if (kind.coalesce) {
      const existing = d.prepare(`SELECT * FROM pending_turns
        WHERE note_key = ? ORDER BY seq DESC LIMIT 1`).get(input.noteKey) as unknown as PendingTurnRow | undefined;
      // A marked row names every answer it carries, in delivery order. One queued before the
      // marker existed has no line to extend, so a marked answer never folds into it: folding
      // would drop the new answer's marker, and with it its delivery record and its card. The
      // legacy row is left exactly as it was, and the new answer is queued as its own row.
      // A review id the marker grammar refuses carries no marker (`wrapReviewEnvelope`), so it
      // folds as plain text, as it always has.
      const prior = existing ? parseReviewEnvelope(existing.text) : null;
      const carriesMarker = text !== input.text;
      if (existing?.id.startsWith(MESSAGE_ANSWER_TURN_PREFIX) && existing.state === "queued" && existing.claimed_at === null
        && (prior !== null || !carriesMarker)) {
        const folded = prior
          ? wrapReviewEnvelope(prior.kind, [...prior.reviewIds, input.reviewId], `${prior.rest}\n\n---\n\n${input.text}`)
          : `${existing.text}\n\n---\n\n${input.text}`;
        const row = d.prepare(`UPDATE pending_turns SET text = ?, revision = revision + 1, updated_at = ?
          WHERE id = ? RETURNING *`).get(folded, input.now, existing.id) as unknown as PendingTurnRow;
        d.prepare(`UPDATE reviews SET ${kind.stamp} = ? WHERE id = ?`).run(input.now, input.reviewId);
        d.exec("COMMIT");
        return rowToPendingTurn(row);
      }
    }
    const sequence = d
      .prepare(`SELECT COALESCE(MAX(seq), -1) + 1 AS seq FROM pending_turns WHERE note_key = ?`)
      .get(input.noteKey) as unknown as { seq: number };
    d.prepare(
      `INSERT INTO pending_turns
         (id, note_key, seq, text, state, revision, created_at, updated_at, claimed_at, last_error)
       VALUES (?, ?, ?, ?, 'queued', 0, ?, ?, NULL, NULL)`,
    ).run(kind.turnId, input.noteKey, sequence.seq, text, input.now, input.now);
    d.prepare(`UPDATE reviews SET ${kind.stamp} = ? WHERE id = ?`).run(input.now, input.reviewId);
    d.exec("COMMIT");
    return {
      id: kind.turnId,
      noteKey: input.noteKey,
      seq: sequence.seq,
      text,
      state: "queued",
      revision: 0,
      createdAt: input.now,
      updatedAt: input.now,
      claimedAt: null,
      lastError: null,
    };
  } catch (error) {
    try {
      d.exec("ROLLBACK");
    } catch {}
    throw error;
  }
}

/** Store a JSON array column, collapsing both "absent" and "empty" to NULL. */
function jsonArrayColumn(rows: unknown[] | null | undefined): string | null {
  return rows && rows.length ? JSON.stringify(rows) : null;
}

/** Reviews still awaiting a human decision - reloaded into the registry on start. */
/** Move only unanswered requests; answered history retains its original attribution. */
export function transferPendingReviews(sourceId: string, successorId: string, now = Date.now()): ReviewItem[] {
  const db = openDb();
  if (!db.isTransaction) throw new Error("Review transfer requires an ownership transaction");
  // A snoozed question is as unanswered as a pending one, so it moves with the session too.
  const rows = db.prepare(`UPDATE reviews SET session_id = ?, mcp_wait_detached_at = COALESCE(mcp_wait_detached_at, ?)
    WHERE session_id = ? AND status IN ('pending', 'snoozed') RETURNING *`).all(successorId, now, sourceId) as unknown as ReviewRow[];
  return withStandingApprovalEligibility(rows.map(rowToReview));
}

/**
 * Every review still awaiting a human, reloaded into the registry on start: the pending ones,
 * and the snoozed ones, which are just as unanswered and must come back on time after a restart.
 */
export function loadPendingReviews(): ReviewItem[] {
  const rows = openDb()
    .prepare(`SELECT * FROM reviews WHERE status IN ('pending', 'snoozed') ORDER BY created_at ASC`)
    .all() as unknown as ReviewRow[];
  return withStandingApprovalEligibility(rows.map(rowToReview));
}

/** Re-derive which pending reviews can grant a standing plan-bundle approval: bound to a task. */
function withStandingApprovalEligibility(reviews: ReviewItem[]): ReviewItem[] {
  const eligible = openDb().prepare("SELECT 1 FROM managed_plan_reviews WHERE review_id = ? AND task_id IS NOT NULL");
  return reviews.map((review) => (eligible.get(review.id) ? { ...review, standingApprovalEligible: true } : review));
}

/**
 * The reviews a session's conversation replays: the ones a HUMAN settled, directly or through
 * a standing approval for its task, oldest first.
 *
 * Separate from `loadResolvedWorkflowReviews` rather than sharing its query, because the
 * two ask different questions of the same table. That one gathers evidence of intent, so it
 * takes only the kinds that carry a plan or an answer and drops a dismissal outright. This
 * one reconstructs a conversation, so it takes every kind - an approved `diff` is a thing
 * you said - and keeps dismissals, which are the record of a question closed unanswered.
 *
 * The status/actor filter is `isHumanResolvedReview` expressed in SQL, and the predicate is
 * asserted over the result so the two can be shown to agree rather than assumed to.
 *
 * The bound is applied to the NEWEST rows and the page is then flipped back to ascending, so
 * the two orders in play are kept apart: the conversation is READ oldest-first, but when a
 * session has more answers than the cap, the ones worth keeping are the recent ones.
 *
 * Selecting ascending and then limiting - which this did first - keeps the oldest page
 * instead, so past the cap the newest answer silently stops appearing. That is the one
 * failure this whole feature exists to prevent, and it lands on the answer a reader is most
 * likely to have opened the session to check. It cannot be waved off as unreachable either:
 * these rows are never restored to the live registry (`loadPendingReviews` reloads only
 * pending ones), so this query IS the conversation after a restart, with no live half to
 * paper over the gap.
 */
export function loadHumanResolvedReviews(sessionId: string, limit = 500): ReviewItem[] {
  // A standing approval is the operator's own earlier, explicit grant for this task, so the
  // final-bundle gate counts it. A delegated session's answer never does.
  return loadConversationReviewHistory(sessionId, limit, false);
}

/**
 * The conversation replay: every review `loadHumanResolvedReviews` would return for a delegated
 * session too, plus every question the conversation records for itself whatever became of it
 * (`isConversationQuestionRecord`): a message-mode question, so its Asked entry and how it ended
 * (answered, closed by a merge, withdrawn) survive a reload, and a call-mode question a merge
 * closed. Those extra rows are never evidence of intent, so the evidence read never sees them.
 */
export function loadConversationResolvedReviews(sessionId: string, limit = 500): ReviewItem[] {
  return loadConversationReviewHistory(sessionId, limit, true);
}

function loadConversationReviewHistory(sessionId: string, limit: number, includeDelegated: boolean): ReviewItem[] {
  const statuses = [...HUMAN_REVIEW_STATUSES];
  // `isConversationQuestionRecord` in SQL, from its one definition. An open or unanswered row has
  // no `resolved_at`, so both orders read its creation time instead; every answered row orders
  // exactly as before.
  const questionRecord = includeDelegated ? ` OR ${conversationQuestionRecordSql()}` : "";
  const rows = openDb()
    .prepare(
      `SELECT * FROM (
         SELECT * FROM reviews
          WHERE session_id = ?
            AND (((resolved_by IN ('human', 'standing-approval')${includeDelegated ? " OR resolved_by LIKE 'session:%'" : ` OR ${HOME_DISPATCH_ACTOR_SQL}`})
            AND status IN (${statuses.map(() => "?").join(", ")}))${questionRecord})
          ORDER BY COALESCE(resolved_at, created_at) DESC, created_at DESC
          LIMIT ?
       ) ORDER BY COALESCE(resolved_at, created_at) ASC, created_at ASC`,
    )
    .all(sessionId, ...statuses, limit) as unknown as ReviewRow[];
  // The evidence-of-human-intent read (`includeDelegated` false) also returns the answers given from a
  // home session or `mctl` (headless mode, 7.9), so plan publication can see a later refusal from
  // any of them. Which of them APPROVE is decided by `isApprovingActor`, not here. The
  // conversation replay (`includeDelegated`) never sees them.
  return rows.map(rowToReview).filter((review) =>
    isConversationResolvedReview(review)
    || (includeDelegated ? isConversationQuestionRecord(review) : isHomeDispatchResolvedReview(review)));
}

/**
 * Has this session had at least one review a HUMAN settled?
 *
 * The existence half of `loadHumanResolvedReviews`, and it exists because retro worthiness
 * asks a yes/no question that the conversation query answers by materializing up to 500 rows
 * with every column on them. This runs once per session the Registry newly introduces - a
 * daemon restart is the case it is for, since a human decision made yesterday is still the
 * evidence that this session was steered - so the row bodies would be read and thrown away.
 *
 * The filter is spelled from the SAME `HUMAN_REVIEW_STATUSES` set for the same reason the
 * conversation query is: two hand-written status lists drift, and the drift would be a
 * session that replays your answer in its log while claiming nobody steered it. `resolved_by`
 * is asserted rather than inferred from the status, exactly as `isHumanResolvedReview` does -
 * Foreman settles reviews through the same route the dashboard does, and its decisions are
 * not human steering.
 *
 * `SELECT 1 ... LIMIT 1` over the existing `idx_reviews_session` index, so no migration and
 * no new index are needed for it.
 */
export function hasHumanResolvedReview(sessionId: string): boolean {
  const statuses = [...HUMAN_REVIEW_STATUSES];
  return Boolean(
    openDb()
      .prepare(
        `SELECT 1 FROM reviews
          WHERE session_id = ?
            AND resolved_by = 'human'
            AND status IN (${statuses.map(() => "?").join(", ")})
          LIMIT 1`,
      )
      .get(sessionId, ...statuses),
  );
}

/** Human-resolved plan/input records retained as workflow intent evidence. */
export function loadResolvedWorkflowReviews(sessionId: string, limit = 100): ReviewItem[] {
  const rows = openDb()
    .prepare(
      `SELECT * FROM reviews
        WHERE session_id = ?
          AND kind IN ('plan', 'plan-decisions', 'input')
          AND status IN ('approved', 'rejected', 'answered')
        ORDER BY resolved_at DESC, created_at DESC
        LIMIT ?`,
    )
    .all(sessionId, limit) as unknown as ReviewRow[];
  return rows.map(rowToReview);
}

export function logEvent(sessionId: string, ts: number, kind: string, payload: unknown): void {
  openDb()
    .prepare(`INSERT INTO session_events (session_id, ts, kind, payload) VALUES (?, ?, ?, ?)`)
    .run(sessionId, ts, kind, payload === undefined ? null : JSON.stringify(payload));
}

interface WorkCycleRow {
  logical_key: string;
  generation: number;
  active: number;
  completed_at: number | null;
  updated_at: number;
}

function rowToWorkCycle(row: WorkCycleRow): WorkCycleSummary {
  return {
    logicalKey: row.logical_key,
    generation: row.generation,
    active: row.active === 1,
    completedAt: row.completed_at,
    updatedAt: row.updated_at,
  };
}

/** Latest durable lifecycle state for one logical conversation, if any was observed. */
export function workCycleFor(logicalKey: string): WorkCycleSummary | null {
  const row = openDb()
    .prepare(`SELECT * FROM session_work_cycles WHERE logical_key = ?`)
    .get(logicalKey) as unknown as WorkCycleRow | undefined;
  return row ? rowToWorkCycle(row) : null;
}

export function hasDeliveredSpokenHold(logicalKey: string): boolean {
  return !!openDb().prepare("SELECT 1 FROM session_work_cycles WHERE logical_key = ? AND spoken_hold = 1").get(logicalKey);
}

/** A first native binding names the same receiving turn. A later /clear uses its own cycle. */
export function workCycleForBoundSession(sessionId: string, logicalKey: string): WorkCycleSummary | null {
  if (sessionId === logicalKey) return workCycleFor(logicalKey);
  const d = openDb();
  const held = hasDeliveredSpokenHold(sessionId);
  const handoff = d.prepare(`SELECT 1 FROM pending_turns WHERE note_key IN (?, ?) AND spoken_handoff_key = ?
    AND state IN ('sending', 'uncertain') LIMIT 1`).get(sessionId, logicalKey, sessionId);
  if (held || handoff) {
    const bind = () => {
      let movedHandoff = false;
      if (handoff) {
        // Each key has its own generation counter. Translate an unfinished handoff before
        // processing the first native event, which can itself be the receiving turn's end.
        const moved = d.prepare(`UPDATE pending_turns SET spoken_handoff_key = ?, spoken_handoff_generation =
          COALESCE((SELECT generation FROM session_work_cycles WHERE logical_key = ?), 0)
          WHERE note_key IN (?, ?) AND spoken_handoff_key = ? AND state IN ('sending', 'uncertain')
          AND spoken_handoff_generation = COALESCE((SELECT generation FROM session_work_cycles WHERE logical_key = ?), 0)`)
          .run(logicalKey, logicalKey, sessionId, logicalKey, sessionId, sessionId);
        movedHandoff = moved.changes > 0;
      }
      if (!held && !movedHandoff) return;
      // The first event on the native key can be Stop. Move the active bit along with
      // the handoff so that event can complete it before a late receipt arrives.
      d.prepare(`INSERT INTO session_work_cycles (logical_key, updated_at, active, spoken_hold, spoken_hold_since)
        SELECT ?, updated_at, 1, spoken_hold, spoken_hold_since FROM session_work_cycles WHERE logical_key = ? AND active = 1
        ON CONFLICT(logical_key) DO UPDATE SET active = 1,
          updated_at = MAX(updated_at, excluded.updated_at),
          spoken_hold_since = COALESCE(MAX(spoken_hold_since, excluded.spoken_hold_since), excluded.spoken_hold_since, spoken_hold_since),
          spoken_hold = MAX(spoken_hold, excluded.spoken_hold)`).run(logicalKey, sessionId);
      d.prepare("UPDATE session_work_cycles SET active = 0, spoken_hold = 0, spoken_hold_since = NULL WHERE logical_key = ?").run(sessionId);
    };
    if (d.isTransaction) bind();
    else inTransaction(bind);
  }
  return workCycleFor(logicalKey);
}

/**
 * True when work observed at `occurredAt` happened before `cycle`'s last recorded completion.
 *
 * Signals reach the daemon on more than one path - an SDK driver's stream and a hook process
 * that has to start and POST - so a hook stamped before a turn's end can land after it. Such a
 * signal describes the turn that already completed, never a new one: arming on it leaves a
 * cycle active that no later completion will close, and everything that waits for an idle
 * conversation (a resident's next wake, a queued Run now) then waits forever.
 */
export function workStartPredatesCompletion(cycle: WorkCycleSummary | null | undefined, occurredAt: number): boolean {
  return !!cycle && !cycle.active && cycle.completedAt !== null && occurredAt < cycle.completedAt;
}

/**
 * Arm a logical conversation after normalized work activity.
 *
 * Repeated activity keeps the same generation. The write time still moves because it is
 * the current-state projection's latest observation, not a completion identity. Activity
 * that happened before the last completion is a late delivery and leaves the row unchanged;
 * `occurredAt` defaults to the write time for a signal observed as it happened.
 */
export function markWorkCycleActive(logicalKey: string, updatedAt: number, occurredAt = updatedAt): WorkCycleSummary {
  const current = workCycleFor(logicalKey);
  if (current && workStartPredatesCompletion(current, occurredAt)) return current;
  openDb()
    .prepare(
      `INSERT INTO session_work_cycles
         (logical_key, generation, active, completed_at, updated_at)
       VALUES (?, 0, 1, NULL, ?)
       ON CONFLICT(logical_key) DO UPDATE SET
         active = 1,
         updated_at = excluded.updated_at`,
    )
    .run(logicalKey, updatedAt);
  return workCycleFor(logicalKey)!;
}

/**
 * Complete an armed cycle, advancing its generation once.
 *
 * A stamped spoken handoff can be the only evidence of work before a terminal's first Stop.
 * It closes only the generation stamped at handoff, so duplicate ends and idle noise do nothing.
 */
export function completeWorkCycle(
  logicalKey: string,
  completedAt: number,
  updatedAt: number,
): WorkCycleSummary | null {
  openDb()
    .prepare(
      `WITH cycle AS (SELECT * FROM session_work_cycles WHERE logical_key = $key),
            handoff AS (
              SELECT MAX(COALESCE(p.spoken_handoff_at, s.delivered_at)) AS at
              FROM pending_turns p JOIN session_spoken_turns s ON s.id = p.spoken_reservation_id AND s.outbox_turn_id = p.id
              WHERE p.spoken_handoff_key = $key AND p.state IN ('sending', 'uncertain')
                AND p.spoken_handoff_generation = COALESCE((SELECT generation FROM cycle), 0)
            )
        INSERT INTO session_work_cycles (logical_key, generation, active, completed_at, updated_at)
        SELECT $key, 1, 0, $completedAt, $updatedAt FROM handoff
         WHERE (at IS NOT NULL OR EXISTS (SELECT 1 FROM cycle WHERE active = 1))
           AND (at IS NULL OR at <= $completedAt)
           AND NOT EXISTS (SELECT 1 FROM cycle WHERE spoken_hold_since > $completedAt)
        ON CONFLICT(logical_key) DO UPDATE SET generation = generation + 1, active = 0,
          spoken_hold = 0, spoken_hold_since = NULL, completed_at = excluded.completed_at, updated_at = excluded.updated_at`,
    )
    .run({ key: logicalKey, completedAt, updatedAt });
  return workCycleFor(logicalKey);
}

/**
 * Longest pane capture kept per episode.
 *
 * A pane is a whole terminal screen and the only copy of a terminal ask, so this is
 * generous - but it is not unbounded, because a pane is whatever the child happened
 * to be printing and a scrolling build log would otherwise land here in full. The
 * ask is at the BOTTOM of a pane (the dialog is the foreground - see
 * `parsePaneDialog`), so when this bites, the tail is the half worth keeping.
 */
const MAX_EPISODE_PANE = 16_000;

/** Longest free-text field (question / brief / recommendation / sent text) per episode. */
const MAX_EPISODE_TEXT = 8000;

/** What the worker records once it has acted on a waiting episode. */
export interface EpisodeWrite {
  noteKey: string;
  sessionId: string;
  marker: string;
  situation: string;
  surface: string;
  question: string;
  pane: string | null;
  menu: PaneDialogSummary | null;
  reviewId: string | null;
  purpose: string | null;
  brief: string | null;
  recommendation: string | null;
  classification: string | null;
  confidence: number | null;
  tier: number | null;
  /** The shadow measurement. Both null unless the posture was `shadow`. */
  cheapAction: CheapAction | null;
  divergence: Divergence | null;
  /** Why the ladder landed here - `TriageOutcome.reason`. See `ForemanEpisode.triageReason`. */
  triageReason: string | null;
  /** Why a skip was not a judgment. Null on an ordinary declined skip. */
  skipReason: SkipReason | null;
  disposition: NoteDisposition;
  lastAction: string | null;
  sentText: string | null;
  sentOption: { number: number; label: string } | null;
  /** Who authored what reached the child; null when nothing was delivered. */
  sentBy: EpisodeAuthor | null;
  createdAt: number;
  resolvedAt: number | null;
  /** Who decided the episode; null while it is still waiting on someone. */
  resolvedBy: EpisodeAuthor | null;
}

/** Clamp a nullable free-text field to what the DB carries. */
function episodeText(v: string | null | undefined, max = MAX_EPISODE_TEXT): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t.slice(0, max) : null;
}

/**
 * Record what Foreman was asked and what it did about it.
 *
 * Upserts on (note_key, marker) rather than always inserting, and the distinction
 * matters: the pair is unique by construction (the worker refuses to re-handle a
 * marker it has stamped), so a second write for the same pair is not a second
 * episode - it is the SAME episode reaching a later state, which is exactly what a
 * human's Approve does minutes after Foreman escalated. Inserting there would split
 * one decision across two rows, the second holding the outcome and the first the
 * question, with nothing in the UI to rejoin them.
 *
 * `created_at` is therefore preserved on conflict while everything else is
 * overwritten: the episode began when Foreman first faced it, not when the human got
 * round to it.
 */
export function recordEpisode(e: EpisodeWrite): number {
  const res = openDb()
    .prepare(
      `INSERT INTO foreman_episodes
         (note_key, session_id, marker, situation, surface, question, pane, menu, review_id,
          purpose, brief, recommendation, classification, confidence, tier, cheap_action,
          divergence, triage_reason, skip_reason, disposition,
          last_action, sent_text, sent_option, sent_by, created_at, resolved_at, resolved_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(note_key, marker) DO UPDATE SET
         session_id     = excluded.session_id,
         situation      = excluded.situation,
         surface        = excluded.surface,
         question       = excluded.question,
         pane           = COALESCE(excluded.pane, foreman_episodes.pane),
         menu           = COALESCE(excluded.menu, foreman_episodes.menu),
         review_id      = excluded.review_id,
         purpose        = excluded.purpose,
         brief          = excluded.brief,
         recommendation = excluded.recommendation,
         classification = excluded.classification,
         confidence     = excluded.confidence,
         tier           = excluded.tier,
         -- Overwritten wholesale, NOT coalesced like pane/menu above, and the split is
         -- deliberate. Those two are the captured ASK, which a later write may simply not
         -- have re-read - so keeping the earlier copy is keeping evidence. These two are
         -- part of the ANSWER, beside classification/confidence/tier: they describe the
         -- verdict this row now stores. Coalescing them would leave a measurement taken
         -- under shadow attached to a decision later re-made under off, which reads as
         -- a divergence nobody measured. (No backticks in here: this is a template
         -- literal, and one would end it mid-statement.)
         cheap_action   = excluded.cheap_action,
         divergence     = excluded.divergence,
         -- Overwritten on the same terms, and for the same reason: both describe the
         -- verdict this row now stores, not the ask it was captured from. A re-decision
         -- that no longer went stale must not keep the earlier stale mark, or the ledger
         -- reports a race that this row is the proof did not happen.
         triage_reason  = excluded.triage_reason,
         skip_reason    = excluded.skip_reason,
         disposition    = excluded.disposition,
         last_action    = excluded.last_action,
         sent_text      = excluded.sent_text,
         sent_option    = excluded.sent_option,
         sent_by        = excluded.sent_by,
         resolved_at    = excluded.resolved_at,
         resolved_by    = excluded.resolved_by`,
    )
    .run(
      e.noteKey,
      e.sessionId,
      e.marker,
      e.situation,
      e.surface,
      episodeText(e.question) ?? "",
      episodeText(e.pane, MAX_EPISODE_PANE),
      e.menu ? JSON.stringify(e.menu) : null,
      e.reviewId,
      episodeText(e.purpose),
      episodeText(e.brief),
      episodeText(e.recommendation),
      e.classification,
      e.confidence,
      e.tier,
      e.cheapAction,
      e.divergence,
      episodeText(e.triageReason),
      e.skipReason,
      e.disposition,
      episodeText(e.lastAction),
      episodeText(e.sentText),
      e.sentOption ? JSON.stringify(e.sentOption) : null,
      e.sentBy,
      e.createdAt,
      e.resolvedAt,
      e.resolvedBy,
    );
  return Number(res.lastInsertRowid);
}

/**
 * Stamp the human's answer onto an episode Foreman left open.
 *
 * Separate from `recordEpisode` because the caller is different in kind: the worker
 * writes a whole episode from everything it has in hand, while the dashboard knows
 * only the marker and what the human just did. Routing the UI through the full write
 * would make it invent a question and a pane it never saw, and the COALESCE above
 * would then be load-bearing for correctness rather than for belt-and-braces.
 *
 * A marker with no row is a no-op: an episode written before this shipped (or swept)
 * has nothing to stamp, and failing the Approve over a missing audit row would put a
 * bookkeeping gap in front of the human's actual decision.
 */
export function resolveEpisode(p: {
  noteKey: string;
  marker: string;
  disposition: NoteDisposition;
  sentText: string | null;
  /** Who decided it. Whether they SENT anything is read off `sentText`, not asserted. */
  resolvedBy: EpisodeAuthor;
  resolvedAt: number;
}): void {
  const sent = episodeText(p.sentText);
  openDb()
    .prepare(
      `UPDATE foreman_episodes
          SET disposition = ?, sent_text = ?, sent_by = ?, resolved_at = ?, resolved_by = ?
        WHERE note_key = ? AND marker = ?`,
    )
    .run(
      p.disposition,
      sent,
      // Derived, never taken from the caller: a dismissal resolves the episode without
      // delivering anything, so there is no author to name. Attributing a send that
      // never happened is how the record came to claim the human had approved something
      // they had in fact thrown away.
      sent === null ? null : p.resolvedBy,
      p.resolvedAt,
      p.resolvedBy,
      p.noteKey,
      p.marker,
    );
}

/** The columns both episode reads select, so the two cannot drift apart. */
const EPISODE_COLUMNS = `id, note_key, session_id, marker, situation, surface, question, pane,
        menu, review_id, purpose, brief, recommendation, classification, confidence, tier,
        cheap_action, divergence, triage_reason, skip_reason, disposition, last_action,
        sent_text, sent_option, sent_by, created_at, resolved_at, resolved_by`;

/**
 * One stored row back to the wire shape.
 *
 * Shared by `episodesFor` and `recentEpisodes` rather than written twice: the per-field
 * `?? 0` / `typeof` defence below is the point of it. These rows outlive the daemon that
 * wrote them, so every field is read as "whatever is actually there" rather than trusted,
 * and a second copy of that reasoning would be a second place for it to be got wrong.
 */
function episodeFromRow(r: Record<string, unknown>): ForemanEpisode {
  return {
    id: Number(r.id ?? 0),
    noteKey: String(r.note_key ?? ""),
    sessionId: String(r.session_id ?? ""),
    marker: String(r.marker ?? ""),
    situation: String(r.situation ?? ""),
    surface:
      r.surface === "input-review" || r.surface === "pipeline" ? r.surface : "terminal",
    question: String(r.question ?? ""),
    pane: typeof r.pane === "string" ? r.pane : null,
    menu: parseMenu(r.menu),
    reviewId: typeof r.review_id === "string" ? r.review_id : null,
    purpose: typeof r.purpose === "string" ? r.purpose : null,
    brief: typeof r.brief === "string" ? r.brief : null,
    recommendation: typeof r.recommendation === "string" ? r.recommendation : null,
    classification: typeof r.classification === "string" ? r.classification : null,
    confidence: typeof r.confidence === "number" ? r.confidence : null,
    tier: typeof r.tier === "number" ? r.tier : null,
    // Unknown reads as null - "not measured" - never as a nearest match. A row written by
    // a newer build with a divergence kind this one has no word for must render blank
    // rather than be rounded to `agree`, which is the one reading that would flatter the
    // cheap tier on exactly the evidence an operator is using to decide whether to trust it.
    cheapAction: readCheapAction(r.cheap_action),
    divergence: readDivergence(r.divergence),
    // Read as whatever is there, unlike the two above: this is the ladder's own diagnosis
    // and a build that has not learned a newer reason should still print the reason it was
    // given. Rounding it to a known value is what the shadow columns must not do, because
    // there the vocabulary IS the measurement; here the string is the evidence.
    triageReason: typeof r.triage_reason === "string" ? r.triage_reason : null,
    skipReason: readSkipReason(r.skip_reason),
    disposition: episodeDisposition(r.disposition),
    lastAction: typeof r.last_action === "string" ? r.last_action : null,
    sentText: typeof r.sent_text === "string" ? r.sent_text : null,
    sentOption: parseSentOption(r.sent_option),
    sentBy: r.sent_by === "foreman" || r.sent_by === "you" ? r.sent_by : null,
    createdAt: Number(r.created_at ?? 0),
    resolvedAt: typeof r.resolved_at === "number" ? r.resolved_at : null,
    resolvedBy: r.resolved_by === "foreman" || r.resolved_by === "you" ? r.resolved_by : null,
  };
}

/** Every episode recorded for one session key, newest first. */
export function episodesFor(noteKey: string, limit = 100): ForemanEpisode[] {
  const rows = openDb()
    .prepare(
      `SELECT ${EPISODE_COLUMNS}
         FROM foreman_episodes WHERE note_key = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .all(noteKey, limit) as unknown as Array<Record<string, unknown>>;
  return rows.map(episodeFromRow);
}

/** Whether a synthetic or live note key already owns this episode marker. */
export function foremanEpisodeExists(noteKey: string, marker: string): boolean {
  return Boolean(
    openDb()
      .prepare(`SELECT 1 FROM foreman_episodes WHERE note_key = ? AND marker = ? LIMIT 1`)
      .get(noteKey, marker),
  );
}

/**
 * The newest episodes ACROSS every session, for the Foreman settings ledger.
 *
 * The cross-session counterpart to `episodesFor`, and the direct analogue of
 * `loadInspectorInspections`. Until this existed the table could only be read one
 * `note_key` at a time, so the richest record in the app - what Foreman was asked, what it
 * concluded, and what reached the child - was visible only by opening one session's drawer
 * at a time, and the fleet-wide question ("what has Foreman been doing?") had no answer.
 *
 * Ordered `created_at DESC, id DESC`, matching `episodesFor`: `created_at` is preserved
 * across the upsert, so two episodes recorded in the same millisecond still come back in
 * the order they were written rather than in whatever order the scan happens to reach them.
 *
 * **Returns a SUMMARY, not the stored row, and that is the point.** The first cut reused
 * `episodeFromRow` and therefore put up to a hundred captured terminal screens on a
 * 4-second poll: on a real 631-episode database `pane` was 50.6% of the response and the
 * drawer-only fields came to 82KB per poll, about 72MB an hour with the Settings page
 * open. That is the same cost this feature already refused to pay on the SSE channel (see
 * `Registry.recordEpisode`), just reached by a different transport - a poll is not a
 * loophole in that argument. The pane and menu are still READ here, because the ask is
 * derived from them, but they are reduced to one line by the shared `askPreview` and only
 * that line is returned. The full capture stays on `episodesFor`, which is the read for a
 * surface that shows one decision at a time.
 */
export function recentEpisodes(limit = 100): ForemanEpisodeSummary[] {
  const rows = openDb()
    .prepare(
      `SELECT id, note_key, marker, question, pane, menu, purpose, tier, cheap_action,
              divergence, classification, triage_reason, skip_reason, disposition,
              resolved_by, created_at
         FROM foreman_episodes ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .all(limit) as unknown as Array<Record<string, unknown>>;
  return rows.map(
    (r): ForemanEpisodeSummary => ({
      id: Number(r.id ?? 0),
      noteKey: String(r.note_key ?? ""),
      marker: String(r.marker ?? ""),
      // Reduced HERE rather than in the browser, which is the whole saving: the inputs
      // are the two biggest columns in the table and the output is one clipped line.
      ask: askPreviewForWire({
        pane: typeof r.pane === "string" ? r.pane : null,
        menu: parseMenu(r.menu),
        question: String(r.question ?? ""),
      }),
      purpose: typeof r.purpose === "string" ? r.purpose : null,
      tier: typeof r.tier === "number" ? r.tier : null,
      cheapAction: readCheapAction(r.cheap_action),
      divergence: readDivergence(r.divergence),
      // The three the row's WHY column is built from - short scalars, not the drawer's
      // free text. See `ForemanEpisodeSummary` for the measurement that says these are
      // affordable where `brief`, `recommendation` and the pane are not.
      classification: typeof r.classification === "string" ? r.classification : null,
      triageReason: typeof r.triage_reason === "string" ? r.triage_reason : null,
      skipReason: readSkipReason(r.skip_reason),
      disposition: episodeDisposition(r.disposition),
      resolvedBy: r.resolved_by === "foreman" || r.resolved_by === "you" ? r.resolved_by : null,
      createdAt: Number(r.created_at ?? 0),
    }),
  );
}

/**
 * One episode in full, by id - the detail read behind a ledger row.
 *
 * The counterpart to `recentEpisodes` deliberately keeping the pane off the wire: the
 * ledger ships a hundred summaries every four seconds, and this ships one whole episode
 * when a reader asks for one. Same shape as `episodesFor` returns, so the settings ledger,
 * the session drawer and the transcript are all reading the identical record through
 * `ForemanEpisodeCard` rather than three near-copies of it.
 *
 * By `id` rather than by `(note_key, marker)` because the ledger row already has the id and
 * a fleet-wide surface has no session to scope the read to - most of the keys in a 30-day
 * ledger name sessions that no longer exist.
 */
export function episodeById(id: number): ForemanEpisode | null {
  const row = openDb()
    .prepare(`SELECT ${EPISODE_COLUMNS} FROM foreman_episodes WHERE id = ?`)
    .get(id) as Record<string, unknown> | undefined;
  return row ? episodeFromRow(row) : null;
}

/**
 * A stored disposition back to the union, defaulting to `skipped`.
 *
 * `skipped` and not `escalated` on an unrecognised value: these rows outlive the
 * daemon that wrote them, so a disposition minted by a newer build is a real
 * upgrade-window state. Reading it as `escalated` would put a decision in front of
 * the human that nothing established was theirs to make, and the strip would show a
 * live Approve for it. "Left for you" is the claim that stays true either way.
 */
function episodeDisposition(v: unknown): NoteDisposition {
  return v === "answered" || v === "pending" || v === "escalated" ? v : "skipped";
}

/** A stored `menu` blob back to its rows; a bad blob costs the menu, not the read. */
function parseMenu(raw: unknown): PaneDialogSummary | null {
  if (typeof raw !== "string") return null;
  try {
    const v = JSON.parse(raw) as PaneDialogSummary;
    if (!v || !Array.isArray(v.options)) return null;
    return {
      options: v.options
        .filter((o) => o && typeof o.number === "number" && typeof o.label === "string")
        .map((o) => ({ number: o.number, label: o.label })),
      highlighted: typeof v.highlighted === "number" ? v.highlighted : 0,
    };
  } catch {
    return null;
  }
}

/** A stored `sent_option` blob back to the row that was selected. */
function parseSentOption(raw: unknown): { number: number; label: string } | null {
  if (typeof raw !== "string") return null;
  try {
    const v = JSON.parse(raw) as { number?: unknown; label?: unknown };
    if (typeof v?.number !== "number" || typeof v?.label !== "string") return null;
    return { number: v.number, label: v.label };
  } catch {
    return null;
  }
}

/**
 * Age out episodes. Returns how many rows went.
 *
 * Aged rather than session-scoped because the record is most interesting once the
 * session is over, so dropping it when the session exits would delete it exactly
 * when it starts being read.
 */
export function pruneEpisodes(cutoff: number): number {
  return Number(
    openDb().prepare(`DELETE FROM foreman_episodes WHERE created_at < ?`).run(cutoff).changes,
  );
}

/**
 * Whether this session has ever emitted a hook event - the durable half of
 * `Session.hooksSeen`.
 *
 * `session_events` is written by exactly one caller (`applyHook`) and never
 * pruned, so a row here means "hooks reached us from this session" for as long as
 * the DB lives.
 *
 * That single writer is LOad-BEARING, not incidental: this asks "any row?", not
 * "any row of a hook kind", so a second writer would make every session it
 * touched claim hooks it never emitted, silently, in a fact that decides whether a
 * session looks uninstrumented. Anything logged against a session that is NOT a
 * hook needs a different table, or this query needs to name the kinds it counts.
 *
 * The durability outlasts the process, which is the whole point: overlays are
 * in-memory, so on a daemon restart a live, healthy, hook-instrumented session
 * that happens to be quiet looks identical to one with no integrations at all -
 * and anything that escalates on the latter would fire on the former. The
 * synthetic session id is tty+pid+start, so it's stable across a daemon restart
 * for the same agent process and mints fresh for a genuinely new one.
 */
export function hooksEverSeen(sessionId: string): boolean {
  const row = openDb()
    .prepare(`SELECT 1 AS hit FROM session_events WHERE session_id = ? LIMIT 1`)
    .get(sessionId) as { hit: number } | undefined;
  return row !== undefined;
}

/**
 * Remember which agent session a discovered session is running - the durable half
 * of `Session.agentSessionId`, and the same shape as `hooksEverSeen` above.
 *
 * The binding is not decoration: `noteKeyFor` is `agentSessionId ?? syntheticId`,
 * so it is the identity a session's note and WORK QUEUE are stored under. Only a
 * live hook/statusLine reports it, so without this a daemon restart rebuilds every
 * session under its synthetic id, no stored queue matches a live key, and the
 * orphan sweep terminally escalates the in-flight item of every healthy session in
 * the sessions. The synthetic id is tty+pid+start, so it's stable across a restart for
 * the same agent process and mints fresh for a genuinely new one; a `/clear` mints
 * a new agent session id on the same pane and overwrites the row, which is exactly
 * right - the queue it just left behind SHOULD orphan.
 */
export function recordAgentBinding(sessionId: string, agentSessionId: string, now: number): void {
  openDb()
    .prepare(
      `INSERT INTO session_agent_bindings (session_id, agent_session_id, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         agent_session_id = excluded.agent_session_id,
         updated_at       = excluded.updated_at`,
    )
    .run(sessionId, agentSessionId, now);
}

/** The last agent session id bound to this session, or null if none ever was. */
export function lastAgentBinding(sessionId: string): string | null {
  const row = openDb()
    .prepare(`SELECT agent_session_id AS id FROM session_agent_bindings WHERE session_id = ?`)
    .get(sessionId) as { id: string } | undefined;
  return row?.id ?? null;
}

/**
 * The synthetic ids whose last binding is one of these agent session ids: `lastAgentBinding`
 * read backwards, for a whole set of keys in one query. "Last" needs no ordering here:
 * `session_id` is the table's primary key and `recordAgentBinding` upserts it, so a rebind
 * (a `/clear`) replaces the earlier row, and an invite left on an earlier binding can never
 * lead back to the session. Discovery admission asks it once per
 * sweep for the dispatch invites no live card accounts for, rather than asking
 * `lastAgentBinding` once per refused candidate. `idx_agent_bindings_agent` keeps it off a
 * table scan, because bindings are never pruned.
 */
export function sessionsBoundToAgents(agentSessionIds: Iterable<string>): Set<string> {
  const keys = [...agentSessionIds];
  if (keys.length === 0) return new Set();
  const rows = openDb()
    .prepare(
      `SELECT session_id AS id FROM session_agent_bindings
        WHERE agent_session_id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(keys)) as { id: string }[];
  return new Set(rows.map((row) => row.id));
}

// ---- tasks ----

interface TaskRow {
  workspace_kind: string | null;
  id: string;
  /** Optional: a row read before `migrate` added the column has none. */
  work_unit_id?: string | null;
  title: string;
  intent: string;
  kind: string;
  agent: string;
  priority: string | null;
  labels: string | null;
  dependencies: string | null;
  plan_inputs: string | null;
  plan_policy: string | null;
  grill_first: number | null;
  enabled: number;
  // `unknown`, not `number | null`: the column is bare INTEGER affinity, so anything a
  // build or a hand edit wrote is what comes back. `rowToTask` validates rather than casts.
  backlog_rank: unknown;
  model: string | null;
  effort: string | null;
  advisor_model: string | null;
  persona_id: string | null;
  /** Optional: a row read before `migrate` added the column has none. */
  call_sign?: string | null;
  workflow_id: string | null;
  source_id: string | null;
  external_id: string | null;
  source_url: string | null;
  source_parent: string | null;
  repo_root: string;
  pipeline_provider: string | null;
  pipeline_slug: string | null;
  pipeline_commission_id: string | null;
  pipeline_workspace_path: string | null;
  worktree_path: string | null;
  branch: string | null;
  provider: string | null;
  worktree_lease_id: string | null;
  base_sha: string | null;
  stack_parent_task_id?: string | null;
  stack_base_branch?: string | null;
  stack_base_sha?: string | null;
  stack_pr_url?: string | null;
  home_name: string | null;
  home_backend: string | null;
  terminal_resource_id: string | null;
  terminal_launch: string | null;
  session_id: string | null;
  claim_warnings?: string | null;
  shaping?: string | null;
  shaping_delivery?: string | null;
  schedule_id: string | null;
  schedule_occurrence_id: string | null;
  scheduled_for: number | null;
  status: string;
  outcome: string | null;
  outcome_url: string | null;
  error: string | null;
  launch_failure: string | null;
  launch_report_for: string | null;
  hibernation?: string | null;
  created_at: number;
  updated_at: number;
  dispatched_at: number | null;
  completed_at: number | null;
}

interface TaskRepoRow {
  task_id: string;
  repo_root: string;
  worktree_path: string | null;
  branch: string | null;
  provider: string | null;
  worktree_lease_id: string | null;
  base_sha: string | null;
  position: number;
}

/**
 * The pull request to show for one repository, out of everything its task's episodes
 * recorded for it.
 *
 * `primaryRepoPrForTask`'s rule, on the other half of the data shape, and it has to be the
 * SAME rule or the two halves of one card disagree about what "this repo's pull request"
 * means. A task can have several episodes (an agent that restarted, a fix-forward run), so
 * one repository can carry more than one row over its life, and nothing prunes the old ones -
 * deliberately, because a merge on a rolled-off episode is still the outcome.
 *
 * So: a MERGED row counts from ANY episode, newest merge winning. An UNMERGED one counts only
 * from the CURRENT episode. Without that second clause a repo the agent opened a pull request
 * in, then restarted and never touched again, keeps reporting that abandoned pull request for
 * ever - and because `repoChangeVerdict` reads any `prUrl` as "changed" while the url can
 * never merge, the all-merged quorum would hold on it permanently and the task could never
 * complete. Scoping it is what makes "no pull request opened here yet" the honest answer, and
 * hands the repo's membership back to the head-against-baseline clause that exists for it.
 */
function pickRepoPr(
  rows: readonly WorkEpisodeRepoPr[],
  currentEpisodeId: string | null,
): WorkEpisodeRepoPr | null {
  let merged: WorkEpisodeRepoPr | null = null;
  let current: WorkEpisodeRepoPr | null = null;
  for (const row of rows) {
    if (row.mergedAt !== null) {
      if (merged === null || row.mergedAt > (merged.mergedAt ?? 0)) merged = row;
      continue;
    }
    // Rows arrive newest-written first, so the first match is the one to keep.
    if (current === null && currentEpisodeId !== null && row.episodeId === currentEpisodeId) {
      current = row;
    }
  }
  return merged ?? current;
}

function rowToTaskRepo(
  r: TaskRepoRow,
  prs: readonly WorkEpisodeRepoPr[] = [],
  currentEpisodeId: string | null = null,
): TaskRepoEntry {
  const pr = pickRepoPr(
    prs.filter((entry) => entry.repoRoot === r.repo_root),
    currentEpisodeId,
  );
  return {
    repoRoot: r.repo_root,
    worktreePath: r.worktree_path,
    branch: r.branch,
    provider: r.provider as WorktreeProvider | null,
    worktreeLeaseId: r.worktree_lease_id,
    baseSha: r.base_sha,
    // Projected on read from `work_episode_prs` rather than stored on this row, so there is
    // one writer of a repository's pull request and one reader of it. Deriving any of this
    // from the PRIMARY's pull request would report the wrong repository's work.
    prUrl: pr?.prUrl ?? null,
    prState: pr?.prState ?? null,
    mergedAt: pr?.mergedAt ?? null,
  };
}

/** One task's secondary repos, in `position` order. Empty for a single-repo task. */
export function taskReposFor(taskId: string): TaskRepoEntry[] {
  const rows = openDb()
    .prepare(`SELECT * FROM task_repos WHERE task_id = ? ORDER BY position`)
    .all(taskId) as unknown as TaskRepoRow[];
  if (rows.length === 0) return [];
  const prs = workEpisodeRepoPrsForTask(taskId);
  const currentEpisodeId = taskWorkEpisodeForTask(taskId)?.episodeId ?? null;
  return rows.map((row) => rowToTaskRepo(row, prs, currentEpisodeId));
}

/**
 * Every task's secondary repos in one read, grouped by task id.
 *
 * One query rather than one per row: `listTasks` and its siblings map whole tables, and a
 * per-task lookup there would put a statement behind every card on the board. The whole
 * table is read because it is empty on a single-repo install and small on any other - far
 * cheaper than assembling an `IN (?, ?, …)` list that would also have to be chunked.
 */
function taskReposByTask(): Map<string, TaskRepoEntry[]> {
  const rows = openDb()
    .prepare(`SELECT * FROM task_repos ORDER BY task_id, position`)
    .all() as unknown as TaskRepoRow[];
  const out = new Map<string, TaskRepoEntry[]>();
  if (rows.length === 0) return out;
  const prsByTask = workEpisodeRepoPrsByTask();
  // One read for every task's current episode, for the same reason the pull requests are read
  // whole: the batch reader must reach the same answer as `taskReposFor`, and a per-row lookup
  // would put a statement behind every card on the board.
  const currentEpisodeByTask = new Map(
    (
      openDb()
        .prepare(`SELECT task_id, episode_id FROM task_work_episode_bindings`)
        .all() as unknown as Array<{ task_id: string; episode_id: string }>
    ).map((r) => [r.task_id, r.episode_id]),
  );
  for (const row of rows) {
    const entry = rowToTaskRepo(
      row,
      prsByTask.get(row.task_id) ?? [],
      currentEpisodeByTask.get(row.task_id) ?? null,
    );
    const list = out.get(row.task_id);
    if (list) list.push(entry);
    else out.set(row.task_id, [entry]);
  }
  return out;
}

/**
 * Map task rows to `Task`s, attaching each one's secondary repos.
 *
 * Exists so no caller can write `rows.map(rowToTask)` and silently produce tasks whose
 * `extraRepos` is empty - which for a multi-repo task is not a missing display detail but
 * a set of worktrees whose durable owners would silently disappear.
 */
function rowsToTasks(rows: TaskRow[]): Task[] {
  if (rows.length === 0) return [];
  const byTask = taskReposByTask();
  // One query for the whole batch, exactly as the repos are, and for the same reason: a
  // per-task read here would be an N+1 on every `listTasks`, and this runs on the snapshot
  // every browser gets on connect. The map is almost always empty - only a task whose
  // automatic cleanup is mid-retry has a row that projects to anything.
  const cleanup = taskAutomaticCleanupSummaries(rows.map((r) => r.id));
  const restarts = taskResidentRestartSummaries(rows.map((r) => r.id));
  return rows.map((r) => rowToTask(r, byTask.get(r.id) ?? [], cleanup.get(r.id) ?? null, restarts.get(r.id) ?? null));
}

const TerminalLaunchSchema = z.object({ resourceId: z.string().min(1), sessionId: z.string().min(1) });

/**
 * The stored form of `Task.claimWarnings`. A tail is at most the claim's 4,000-byte ring and a
 * command is rendered to 512 bytes plus its suffix; these caps sit above both, so they refuse
 * only a row no build of this feature wrote.
 */
const TaskClaimWarningsSchema = z.array(z.object({
  repoRoot: z.string().max(4_096),
  step: z.number().int().min(1),
  stepCount: z.number().int().min(1),
  command: z.string().max(1_024),
  reason: z.string().max(8_192),
  tail: z.string().max(16_384),
  truncatedBytes: z.number().int().min(0),
}).strict()).max(64);

/**
 * `tasks.claim_warnings` read back, as the key `rowToTask` spreads: absent when there is
 * nothing to say, so a task no claim failed for reads exactly as it did before the column.
 * An unreadable blob is no warnings, because one bad row must not take out `listTasks`.
 */
function readTaskClaimWarnings(raw: string | null): Pick<Task, "claimWarnings"> {
  if (!raw) return {};
  try {
    const parsed = TaskClaimWarningsSchema.safeParse(JSON.parse(raw));
    return parsed.success && parsed.data.length > 0 ? { claimWarnings: parsed.data } : {};
  } catch {
    return {};
  }
}

/**
 * `tasks.shaping` read back, as the key `rowToTask` spreads: absent when there is no record,
 * so an unshaped task reads exactly as it did before the column. An unreadable blob is no
 * record, because one bad row must not take out `listTasks`.
 */
function readTaskShaping(raw: string | null, delivery: string | null): Pick<Task, "shaping" | "shapingDelivery"> {
  const binding = delivery ? { shapingDelivery: delivery } : {};
  if (!raw) return binding;
  try {
    const parsed = TaskShapingSchema.safeParse(JSON.parse(raw));
    return parsed.success ? { shaping: parsed.data, ...binding } : binding;
  } catch {
    return binding;
  }
}

function parseTerminalLaunch(raw: string | null): Task["terminalLaunch"] {
  if (!raw) return null;
  try {
    const parsed = TerminalLaunchSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

/** Read a `tasks.labels` blob back as a clean string array; anything unusable is none. */
function parseLabels(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return normalizeLabels(parsed.filter((v): v is string => typeof v === "string"));
  } catch {
    return [];
  }
}

/**
 * The stacked-pull-request fields of one stored edge. Every one is optional: an edge written
 * before stacking existed has none, and reads as "inherit, unstamped" - the fields absent,
 * the same shape as an edge created in memory. An unknown `mode` is dropped to "inherit"
 * rather than failing the whole row.
 */
function parseStackEdgeFields(row: Record<string, unknown>): StackEdgeFields {
  const out: StackEdgeFields = {};
  if (row.mode === "merge" || row.mode === "stack") out.mode = row.mode;
  // A stamp is all four facts or none: half a stamp could not have been written by the
  // daemon, and reading it as stamped would release a dependent on a guess.
  if (
    typeof row.stackReadyAt === "number" &&
    typeof row.stackBaseBranch === "string" && row.stackBaseBranch &&
    typeof row.stackBaseSha === "string" && row.stackBaseSha &&
    typeof row.stackPrUrl === "string" && row.stackPrUrl
  ) {
    out.stackReadyAt = row.stackReadyAt;
    out.stackBaseBranch = row.stackBaseBranch;
    out.stackBaseSha = row.stackBaseSha;
    out.stackPrUrl = row.stackPrUrl;
  }
  return out;
}

/** Read dependency JSON defensively: one stale row must not take down the backlog. */
function parseTaskDependencies(raw: string | null): Task["dependencies"] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) throw new Error("Invalid dependencies");
    const out: Task["dependencies"] = [];
    const seen = new Set<string>();
    for (const value of parsed) {
      if (!value || typeof value !== "object") throw new Error("Invalid dependency");
      const row = value as Record<string, unknown>;
      const selectedAt = typeof row.selectedAt === "number" ? row.selectedAt : null;
      const satisfiedAt = typeof row.satisfiedAt === "number" ? row.satisfiedAt : null;
      const stack = parseStackEdgeFields(row);
      if (row.type === "plan") {
        const identity = PlanIdentitySchema.parse({ repoKey: row.repoKey, planId: row.planId, revision: row.revision });
        out.push({ ...identity, type: "plan", title: typeof row.title === "string" ? row.title : "Plan publication",
          sessionId: null, episodeId: null, agentSessionId: null, branch: null, prUrl: null, selectedAt, satisfiedAt });
      } else if (row.type === "task" && typeof row.taskId === "string" && typeof row.title === "string") {
        const key = `task:${row.taskId}`;
        if (!seen.has(key)) {
          out.push({
            type: "task",
            taskId: row.taskId,
            title: row.title,
            sessionId: typeof row.sessionId === "string" ? row.sessionId : null,
            episodeId: typeof row.episodeId === "string" ? row.episodeId : null,
            agentSessionId: typeof row.agentSessionId === "string" ? row.agentSessionId : null,
            branch: typeof row.branch === "string" ? row.branch : null,
            prUrl: typeof row.prUrl === "string" ? row.prUrl : null,
            selectedAt,
            satisfiedAt,
            ...stack,
          });
        }
        seen.add(key);
      } else if (
        row.type === "session" &&
        typeof row.sessionId === "string" &&
        typeof row.title === "string"
      ) {
        const key = `session:${row.sessionId}`;
        if (!seen.has(key)) {
          out.push({
            type: "session",
            sessionId: row.sessionId,
            title: row.title,
            episodeId: typeof row.episodeId === "string" ? row.episodeId : null,
            agentSessionId: typeof row.agentSessionId === "string" ? row.agentSessionId : null,
            branch: typeof row.branch === "string" ? row.branch : null,
            prUrl: typeof row.prUrl === "string" ? row.prUrl : null,
            selectedAt,
            satisfiedAt,
            ...stack,
          });
        }
        seen.add(key);
      } else if (
        row.type === "source" &&
        typeof row.sourceId === "string" &&
        typeof row.externalId === "string"
      ) {
        const key = `source:${row.sourceId}:${row.externalId}`;
        if (!seen.has(key)) {
          out.push({
            type: "source",
            sourceId: row.sourceId,
            externalId: row.externalId,
            url: typeof row.url === "string" ? row.url : null,
            title: typeof row.title === "string" ? row.title : row.externalId,
            state:
              row.state === "completed" || row.state === "not_planned" ? row.state : "open",
            checkedAt: typeof row.checkedAt === "number" ? row.checkedAt : null,
            selectedAt,
            satisfiedAt,
          });
        }
        seen.add(key);
      } else if (row.type !== "task" && row.type !== "session" && row.type !== "source") {
        // A type this build does not know - a newer build wrote it. Kept, unsatisfied, and
        // written back verbatim: dropping it here would release work the newer build was
        // holding back, the moment anybody ran this one. A malformed KNOWN type still fails
        // closed below: this build does know what that edge should look like.
        const key = JSON.stringify(row);
        if (!seen.has(`unknown:${key}`)) {
          const edgeType = typeof row.type === "string" ? row.type : "unknown";
          out.push({
            type: "unknown",
            edgeType,
            key,
            title:
              typeof row.title === "string" ? row.title : `Unrecognized dependency (${edgeType})`,
            raw: row,
            selectedAt: null,
            satisfiedAt: null,
          });
        }
        seen.add(`unknown:${key}`);
      } else { throw new Error("Invalid dependency"); }
    }
    return out;
  } catch {
    return [{ type: "session", sessionId: "unsupported-prerequisite", title: "Unsupported or corrupt prerequisite; repair this task",
      episodeId: null, agentSessionId: null, branch: null, prUrl: null, selectedAt: null, satisfiedAt: null }];
  }
}

/**
 * Dependency edges as the JSON the column stores, or null for none.
 *
 * An edge of a type this build does not know is written back as the object it was read
 * from, so a newer build finds its own edge again - see `parseTaskDependencies`.
 */
export function serializeTaskDependencies(dependencies: Task["dependencies"]): string | null {
  if (dependencies.length === 0) return null;
  return JSON.stringify(
    dependencies.map((dependency) => (dependency.type === "unknown" ? dependency.raw : dependency)),
  );
}

function readTaskPlans(inputs: string | null, policy: string | null): Pick<Task, "planInputs" | "planPolicy" | "planInputError" | "planPolicyError"> {
  const result: ReturnType<typeof readTaskPlans> = { planInputs: [], planPolicy: null, planInputError: null, planPolicyError: null };
  try {
    result.planInputs = TaskPlanInputsSchema.parse(inputs ? JSON.parse(inputs) : []);
  } catch { result.planInputError = "Stored plan inputs are corrupt or unsupported; repair the task before dispatch"; }
  try {
    result.planPolicy = policy ? ManagedPlanPolicySchema.parse(JSON.parse(policy)) : null;
  } catch { result.planPolicyError = "Stored plan policy is corrupt or unsupported; repair the task before dispatch"; }
  return result;
}

/** A stored call sign as `rowToTask` spreads it: present only when it is one a writer could store. */
function readCallSign(raw: string | null | undefined): { callSign?: string } {
  if (!raw) return {};
  const parsed = SpokenNameSchema.safeParse(raw);
  return parsed.success ? { callSign: parsed.data } : {};
}

/** A stale/newer effort value cannot be trusted as a harness launch option. */
function parseEffort(agent: Task["agent"], raw: string | null): Task["effort"] {
  return raw && supportsEffort(agent, raw as NonNullable<Task["effort"]>)
    ? (raw as Task["effort"])
    : null;
}

/**
 * The same rule for the advisor pin: a value this harness no longer offers reads back as
 * Inherit rather than reaching a launch.
 */
function parseAdvisor(agent: Task["agent"], raw: string | null): Task["advisorModel"] {
  return raw && supportsAdvisor(agent, raw as NonNullable<Task["advisorModel"]>)
    ? (raw as Task["advisorModel"])
    : null;
}

/**
 * `extraRepos` is a REQUIRED argument with no default, which is what keeps
 * `rows.map(rowToTask)` from compiling: `map` would pass the index there, and the
 * resulting type error is the whole point - see `rowsToTasks`.
 */
function rowToTask(
  r: TaskRow,
  extraRepos: TaskRepoEntry[],
  automaticCleanup: TaskAutomaticCleanup | null = null,
  residentRestart: TaskResidentRestart | null = null,
): Task {
  return {
    id: r.id,
    // Validated, not cast, like `kind` below: a hand-edited or malformed value reads as no work
    // unit rather than reaching a consumer that would send it to another service.
    workUnitId: isWorkUnitId(r.work_unit_id) ? r.work_unit_id : null,
    title: r.title,
    intent: r.intent,
    // Validated, not cast. The column is unconstrained TEXT, so the value is whatever
    // some build wrote there, and `as TaskKind` let an unknown string flow into typed
    // code as a kind that does not exist - reaching a `Record<TaskKind, …>` lookup as an
    // `undefined` nobody's types warned about.
    //
    // `ship` and not null, which is where this deliberately differs from the schedule
    // store's identical validation (`schedules/store.ts`): a template that cannot be read
    // can be dropped, and a task row cannot. One unreadable row must not remove a task
    // from the backlog, so it degrades to the kind every automated writer already
    // defaults to. The cost is stated plainly - a `plan` row read by a build that predates
    // the kind is a `ship` row on that build, and SAVING it there writes `ship` back.
    kind: readPersistedEnum(TASK_KINDS, r.kind) ?? DEFAULT_TASK_KIND,
    agent: r.agent as Task["agent"],
    priority: r.priority as TaskPriority | null,
    // Re-normalized on the way out, not merely parsed. The column is plain TEXT and
    // this row may predate the cap (or have been written by an older build), so the
    // shared cleaner is what guarantees a caller never sees a duplicate or an
    // unbounded tag. A malformed blob reads as no labels rather than throwing - one
    // bad row must not take out `listTasks` and with it the whole backlog.
    labels: parseLabels(r.labels),
    dependencies: parseTaskDependencies(r.dependencies),
    ...readTaskPlans(r.plan_inputs, r.plan_policy),
    grillFirst: r.grill_first === 1,
    // Only an explicit 0 parks a task. A row written by an older build, or one whose
    // column somehow reads NULL, is schedulable - the direction that degrades to the
    // behaviour every install already had rather than to a silently frozen backlog.
    enabled: r.enabled !== 0,
    // Validated, not cast, for the reason `kind` above is - but with a stricter question,
    // because this value is ARITHMETIC downstream. `typeof === "number"` is not enough: a
    // REAL, a fraction and `NaN` all satisfy it, and each would poison the allocator that
    // reads `max(backlog_rank)` and adds a step to it. Anything else reads as unranked,
    // which sorts last and is what `healUnranked` then places properly.
    //
    // This protects what the daemon SERVES and nothing more: the allocator asks the column
    // directly through `backlogRankRows` and never comes through here, which is why the
    // write path carries the same check rather than trusting this one.
    backlogRank: Number.isSafeInteger(r.backlog_rank) ? (r.backlog_rank as number) : null,
    model: r.model,
    effort: parseEffort(r.agent as Task["agent"], r.effort),
    advisorModel: parseAdvisor(r.agent as Task["agent"], r.advisor_model),
    personaId: r.persona_id || null,
    // Present only when set, so a task with none decodes exactly as it did before the column.
    // Validated, not cast: a value no build would write (blank, or past the limit) reads as none.
    ...readCallSign(r.call_sign),
    workflowId: r.workflow_id,
    // Both key columns or nothing: half a provenance would render as a link to an item
    // nobody can name, and `source_id` alone cannot be matched back to anything.
    source:
      r.source_id && r.external_id
        ? { sourceId: r.source_id, externalId: r.external_id, url: r.source_url }
        : null,
    sourceParent: parseSourceParent(r.source_parent),
    repoRoot: r.repo_root,
    workspaceKind: r.workspace_kind === "resident-workspace" ? r.workspace_kind : null,
    pipelineRun:
      r.pipeline_provider && isPipelineProviderId(r.pipeline_provider) && r.pipeline_slug
        ? { provider: r.pipeline_provider, repoRoot: r.repo_root, slug: r.pipeline_slug }
        : null,
    pipelineCommissionId: r.pipeline_commission_id,
    pipelineWorkspacePath: r.pipeline_workspace_path,
    worktreePath: r.worktree_path,
    branch: r.branch,
    provider: r.provider as WorktreeProvider | null,
    worktreeLeaseId: r.worktree_lease_id,
    baseSha: r.base_sha,
    stackParentTaskId: r.stack_parent_task_id ?? null,
    stackBaseBranch: r.stack_base_branch ?? null,
    stackBaseSha: r.stack_base_sha ?? null,
    stackPrUrl: r.stack_pr_url ?? null,
    extraRepos,
    homeName: r.home_name,
    homeBackend: r.home_backend,
    terminalResourceId: r.terminal_resource_id,
    terminalLaunch: parseTerminalLaunch(r.terminal_launch),
    sessionId: r.session_id,
    scheduleId: r.schedule_id,
    scheduleOccurrenceId: r.schedule_occurrence_id,
    scheduledFor: r.scheduled_for,
    status: r.status as TaskStatus,
    outcome: r.outcome,
    outcomeUrl: r.outcome_url,
    error: r.error,
    launchFailure: parseLaunchFailure(r.launch_failure),
    launchReportFor: r.launch_report_for,
    // Read only for a hibernated row, so a record can never outlive the status it describes.
    hibernation: r.status === "hibernated" ? parseTaskHibernation(r.hibernation) : null,
    automaticCleanup,
    residentRestart,
    ...readTaskClaimWarnings(r.claim_warnings ?? null),
    ...readTaskShaping(r.shaping ?? null, r.shaping_delivery ?? null),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    dispatchedAt: r.dispatched_at,
    completedAt: r.completed_at,
  };
}

/**
 * A stored `source_parent` blob, or null. A malformed one reads as no parent rather than
 * throwing: it is display data, and one bad row must not take out `listTasks`.
 */
function parseSourceParent(raw: string | null): TaskSourceRef | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<TaskSourceRef> | null;
    if (!v || typeof v.sourceId !== "string" || typeof v.externalId !== "string") return null;
    return { sourceId: v.sourceId, externalId: v.externalId, url: typeof v.url === "string" ? v.url : null };
  } catch {
    return null;
  }
}

export function upsertTask(
  t: Task,
  /**
   * Set only by a turn-one binding: the delivery id written with the row in this same
   * transaction (`Task.shapingDelivery`). Every other write leaves the column alone, whatever
   * the copy of the task it was handed carries, so a stale copy never brings an earlier id back.
   */
  binding: { shapingDelivery: string } | null = null,
): string[] {
  const d = openDb();
  const ownsTransaction = !d.isTransaction;
  if (ownsTransaction) d.exec("BEGIN IMMEDIATE");
  try {
    // `session_id` is "currently executing on" (see `Task.sessionId`), and this is where
    // that is made EXCLUSIVE: writing the pointer onto one task takes it off every other
    // row in the same transaction, so a session names at most one task at a time and the
    // pointer simply MOVES when an agent takes its next task. It is a pointer and not a
    // record: what the displaced task produced is its own row's outcome and its own work
    // episodes, neither of which this touches. `idx_tasks_session` (a partial UNIQUE index)
    // is the same rule stated where it cannot be skipped; this statement is what keeps the
    // write from hitting it. The ids are returned so the caller can unbind those rows in
    // memory too - a Registry that kept a stale pointer would draw a card for a task the
    // database says is no longer running there.
    const displaced = t.sessionId
      ? (d
          .prepare(`SELECT id FROM tasks WHERE session_id = ? AND id <> ?`)
          .all(t.sessionId, t.id) as unknown as Array<{ id: string }>).map((row) => row.id)
      : [];
    if (t.sessionId) {
      d.prepare(`UPDATE tasks SET session_id = NULL WHERE session_id = ? AND id <> ?`).run(
        t.sessionId,
        t.id,
      );
    }
    d.prepare(
      `INSERT INTO tasks (
         id, work_unit_id, title, intent, kind, agent, priority, labels, dependencies, plan_inputs, plan_policy, grill_first, enabled, backlog_rank,
         model, effort, advisor_model, persona_id, call_sign,
         workflow_id, source_id, external_id, source_url, source_parent, repo_root, workspace_kind,
         pipeline_provider, pipeline_slug, pipeline_commission_id, pipeline_workspace_path,
         worktree_path, branch, provider, worktree_lease_id,
         base_sha, stack_parent_task_id, stack_base_branch, stack_base_sha, stack_pr_url,
         home_name, home_backend, terminal_resource_id, terminal_launch, session_id,
         schedule_id, schedule_occurrence_id, scheduled_for,
         status, outcome, outcome_url, error, launch_failure, launch_report_for, claim_warnings, hibernation,
         created_at, updated_at, dispatched_at, completed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         -- Written once. A stored id is never replaced, whatever this copy of the task carries:
         -- a writer holding a copy read before the id was given must not erase or change it.
         work_unit_id=COALESCE(tasks.work_unit_id, excluded.work_unit_id),
         title=excluded.title, intent=excluded.intent, kind=excluded.kind, agent=excluded.agent,
         priority=excluded.priority, labels=excluded.labels, dependencies=excluded.dependencies,
         plan_inputs=excluded.plan_inputs, plan_policy=excluded.plan_policy,
         grill_first=excluded.grill_first, enabled=excluded.enabled, backlog_rank=excluded.backlog_rank,
         model=excluded.model, effort=excluded.effort, advisor_model=excluded.advisor_model,
         persona_id=excluded.persona_id, call_sign=excluded.call_sign,
         retired_call_sign=CASE WHEN excluded.call_sign IS NULL THEN NULL ELSE tasks.retired_call_sign END,
         workflow_id=excluded.workflow_id,
         source_id=excluded.source_id, external_id=excluded.external_id,
         source_url=excluded.source_url, source_parent=excluded.source_parent,
         repo_root=excluded.repo_root, workspace_kind=excluded.workspace_kind,
         pipeline_provider=excluded.pipeline_provider, pipeline_slug=excluded.pipeline_slug,
         pipeline_commission_id=CASE
           WHEN ? THEN excluded.pipeline_commission_id
           ELSE tasks.pipeline_commission_id
         END,
         pipeline_workspace_path=excluded.pipeline_workspace_path,
         worktree_path=excluded.worktree_path, branch=excluded.branch,
         provider=excluded.provider, worktree_lease_id=excluded.worktree_lease_id,
         base_sha=excluded.base_sha, home_name=excluded.home_name,
         stack_parent_task_id=excluded.stack_parent_task_id,
         stack_base_branch=excluded.stack_base_branch,
         stack_base_sha=excluded.stack_base_sha, stack_pr_url=excluded.stack_pr_url,
         home_backend=excluded.home_backend,
         terminal_resource_id=excluded.terminal_resource_id, session_id=excluded.session_id,
         terminal_launch=excluded.terminal_launch,
         pending_terminal_submission=CASE WHEN excluded.status='dispatching' AND excluded.home_name IS NULL
           AND excluded.session_id IS NULL AND excluded.dispatched_at IS tasks.dispatched_at
           THEN tasks.pending_terminal_submission END,
         schedule_id=excluded.schedule_id,
         schedule_occurrence_id=excluded.schedule_occurrence_id,
         scheduled_for=excluded.scheduled_for,
         status=excluded.status, outcome=excluded.outcome, outcome_url=excluded.outcome_url,
         error=excluded.error, launch_failure=excluded.launch_failure,
         launch_report_for=excluded.launch_report_for, claim_warnings=excluded.claim_warnings,
         hibernation=excluded.hibernation,
         updated_at=excluded.updated_at, dispatched_at=excluded.dispatched_at,
         completed_at=excluded.completed_at`,
    ).run(
      t.id, t.workUnitId ?? null, t.title, t.intent, t.kind, t.agent, t.priority,
      // Stored as NULL rather than "[]" when empty, so the column reads the same for a
      // task filed before labels existed and one filed today with none - there is no
      // third state to tell apart, and `parseLabels` maps both back to [].
      t.labels.length > 0 ? JSON.stringify(t.labels) : null,
      serializeTaskDependencies(t.dependencies),
      t.planInputError ? JSON.stringify({ error: t.planInputError }) : t.planInputs?.length ? JSON.stringify(t.planInputs) : null,
      t.planPolicyError ? JSON.stringify({ error: t.planPolicyError }) : t.planPolicy ? JSON.stringify(t.planPolicy) : null,
      t.grillFirst ? 1 : 0,
      t.enabled ? 1 : 0,
      t.backlogRank,
      t.model,
      t.effort,
      t.advisorModel,
      t.personaId,
      t.callSign ?? null,
      t.workflowId,
      t.source?.sourceId ?? null, t.source?.externalId ?? null, t.source?.url ?? null,
      t.sourceParent ? JSON.stringify(t.sourceParent) : null,
      t.repoRoot, t.workspaceKind ?? null, t.pipelineRun?.provider ?? null, t.pipelineRun?.slug ?? null,
      t.pipelineCommissionId ?? null,
      t.pipelineWorkspacePath ?? null,
      t.worktreePath, t.branch, t.provider, t.worktreeLeaseId, t.baseSha,
      t.stackParentTaskId ?? null, t.stackBaseBranch ?? null, t.stackBaseSha ?? null, t.stackPrUrl ?? null,
      t.homeName, t.homeBackend ?? null, t.terminalResourceId,
      t.terminalLaunch ? JSON.stringify(t.terminalLaunch) : null, t.sessionId,
      t.scheduleId, t.scheduleOccurrenceId, t.scheduledFor,
      t.status, t.outcome, t.outcomeUrl, t.error,
      t.launchFailure ? JSON.stringify(t.launchFailure) : null,
      t.launchReportFor ?? null,
      t.claimWarnings && t.claimWarnings.length > 0 ? JSON.stringify(t.claimWarnings) : null,
      // Stored only while hibernated: a status change that forgot to clear it clears it here.
      t.status === "hibernated" && t.hibernation ? JSON.stringify(t.hibernation) : null,
      t.createdAt,
      t.updatedAt, t.dispatchedAt, t.completedAt,
      t.pipelineCommissionId !== undefined ? 1 : 0,
    );
    // The secondary repos are REPLACED, in this same transaction, because `Task` carries
    // the whole collection: a caller that dropped an entry expects the row to go, and a
    // stale row would keep pinning a worktree nothing is using. Delete-then-insert rather
    // than an upsert per entry so a shrunk set actually shrinks. `position` is the array
    // index, which is what the git-fallback worktree path is derived from - so this must
    // stay a faithful rewrite of the same order, never a re-sort.
    d.prepare(`DELETE FROM task_repos WHERE task_id = ?`).run(t.id);
    if (t.extraRepos.length > 0) {
      const insert = d.prepare(
        `INSERT INTO task_repos
           (task_id, repo_root, worktree_path, branch, provider, worktree_lease_id, base_sha, position)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      t.extraRepos.forEach((entry, position) => {
        insert.run(
          t.id,
          entry.repoRoot,
          entry.worktreePath,
          entry.branch,
          entry.provider,
          entry.worktreeLeaseId,
          entry.baseSha,
          position,
        );
      });
    }
    bindTaskLeaseDispatch(d, t);
    // A reopened/replaced attempt or a fully reclaimed task cannot retain an old return
    // authorization. Partial returns keep it until the last owned checkout is released.
    d.prepare(`DELETE FROM task_worktree_returns WHERE task_id = ? AND
      (? <> 'done' OR completed_at IS NOT ? OR dispatched_at IS NOT ? OR ? = 0)`)
      .run(t.id, t.status, t.completedAt, t.dispatchedAt, taskHasWorktrees(t) ? 1 : 0);
    // A turn-one binding carries its delivery id in the same transaction as the row naming the
    // session, so the binding never lands without it (see `currentShaping`).
    if (binding) d.prepare(`UPDATE tasks SET shaping_delivery = ? WHERE id = ?`).run(binding.shapingDelivery, t.id);
    if (ownsTransaction) d.exec("COMMIT");
    taskTitleCache.delete(t.id);
    notATask.delete(t.id);
    return displaced;
  } catch (error) {
    if (ownsTransaction && d.isTransaction) d.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Give task `taskId` the work unit `candidate` unless it already has one, and return the id it
 * has afterwards: `candidate` when this write was first, the stored one when another write got
 * there first, or null when no such task exists. A caller uses the returned value and never its
 * own candidate, so two operations initializing the same task at once end up with one id.
 */
export function claimTaskWorkUnitId(taskId: string, candidate: string): string | null {
  if (!isWorkUnitId(candidate)) throw new TypeError(`not a work unit id: ${candidate}`);
  const d = openDb();
  d.prepare(`UPDATE tasks SET work_unit_id = ? WHERE id = ? AND work_unit_id IS NULL`).run(candidate, taskId);
  return storedTaskWorkUnitId(taskId);
}

/** The work unit id stored for `taskId`, or null when it has none or no such task exists. */
export function storedTaskWorkUnitId(taskId: string): string | null {
  const row = openDb().prepare(`SELECT work_unit_id FROM tasks WHERE id = ?`).get(taskId) as
    | { work_unit_id: string | null }
    | undefined;
  return isWorkUnitId(row?.work_unit_id) ? row.work_unit_id : null;
}

const TASK_TITLE_CACHE_LIMIT = 4096;
const taskTitleCache = new Map<string, string>();
// Unknown IDs have their own budget so a burst of misses cannot evict saved titles.
const notATask = new Set<string>();
let taskTitleLookup: StatementSync | undefined;

/**
 * The titles of whichever of `ids` name a task, in any status. Ids that name nothing are
 * absent from the result. Keep hits and misses beside the writes that invalidate them, including
 * writes to archived tasks that may never appear in the live registry.
 */
export function getTaskTitles(ids: readonly string[]): Map<string, string> {
  const titles = new Map<string, string>();
  if (ids.length === 0) return titles;
  const d = openDb();
  // A read inside a caller's transaction can see a title that rolls back.
  const cacheable = !d.isTransaction;
  const missing = new Set<string>();
  for (const id of ids) {
    if (cacheable && notATask.has(id)) continue;
    const title = cacheable ? taskTitleCache.get(id) : undefined;
    if (title === undefined) missing.add(id);
    else titles.set(id, title);
  }
  if (missing.size === 0) return titles;

  const lookup = taskTitleLookup ??= d.prepare(
    `SELECT id, title FROM tasks WHERE id IN (SELECT value FROM json_each(?))`,
  );
  const rows = lookup.all(JSON.stringify([...missing])) as unknown as { id: string; title: string }[];
  for (const row of rows) titles.set(row.id, row.title);
  if (cacheable) {
    for (const id of missing) {
      const title = titles.get(id);
      if (title === undefined) {
        if (notATask.size >= TASK_TITLE_CACHE_LIMIT) notATask.delete(notATask.values().next().value!);
        notATask.add(id);
      } else {
        if (taskTitleCache.size >= TASK_TITLE_CACHE_LIMIT) taskTitleCache.delete(taskTitleCache.keys().next().value!);
        taskTitleCache.set(id, title);
      }
    }
  }
  return titles;
}

/** This journal belongs to the attempt. The task write that records a home or failure clears it atomically. */
export function recordTerminalSubmission(taskId: string, submission: PendingTerminalLaunch): void {
  const result = openDb().prepare(`UPDATE tasks SET pending_terminal_submission = ?
    WHERE id = ? AND status = 'dispatching' AND home_name IS NULL AND session_id IS NULL`)
    .run(JSON.stringify(submission), taskId);
  if (!result.changes) throw new Error("Terminal dispatch is no longer awaiting submission");
}

export function pendingTerminalSubmissions(): Map<string, PendingTerminalLaunch> {
  const result = new Map<string, PendingTerminalLaunch>();
  for (const row of openDb().prepare(`SELECT id, pending_terminal_submission FROM tasks
    WHERE pending_terminal_submission IS NOT NULL AND status = 'dispatching' AND home_name IS NULL AND session_id IS NULL`).all()) {
    try { result.set(String(row.id), PendingTerminalLaunchSchema.parse(JSON.parse(String(row.pending_terminal_submission)))); }
    catch { /* An unreadable receipt cannot authorize recovery. */ }
  }
  return result;
}

export function getTask(id: string): Task | undefined {
  const r = openDb().prepare(`SELECT * FROM tasks WHERE id = ?`).get(id) as unknown as
    | TaskRow
    | undefined;
  if (!r) return undefined;
  return rowToTask(
    r,
    taskReposFor(r.id),
    taskAutomaticCleanupSummaries([r.id]).get(r.id) ?? null,
    taskResidentRestartSummaries([r.id]).get(r.id) ?? null,
  );
}

export function taskIdForSession(sessionId: string): string | null {
  const row = openDb()
    .prepare(
      `SELECT id FROM tasks
       WHERE session_id = ? AND status NOT IN ('backlog', 'cancelled')`,
    )
    .get(sessionId) as { id: string } | undefined;
  return row?.id ?? null;
}

export interface SessionWorkEpisode {
  episodeId: string;
  sessionId: string;
  agentSessionId: string;
  branch: string | null;
  prUrl: string | null;
  prHeadSha: string | null;
  prObservation?: { state: PrState; observedAt: number };
  mergedAt: number | null;
  promptedAt: number | null;
  awaitingAgentRebind: boolean;
  rebindFromTranscriptPath: string | null;
  startedAt: number;
  updatedAt: number;
}

export interface TaskWorkEpisodeBinding {
  taskId: string;
  episodeId: string;
  sessionId: string;
  agentSessionId: string;
  branch: string | null;
  prUrl: string | null;
  prHeadSha: string | null;
  /** Branch commit observed while this task still owned the active episode. */
  workHeadSha?: string | null;
  repoChanges?: Array<{ repoRoot: string; verdict: "changed" | "unchanged" | "unknown"; final?: boolean }> | null;
  mergedAt: number | null;
  boundAt: number;
  updatedAt: number;
}

/** Durable ownership of the one retro follow-up allowed for a merged source episode. */
export interface RetroFollowupRelation {
  sourceTaskId: string;
  sourceEpisodeId: string;
  sourceSessionId: string;
  retroTaskId: string;
  createdAt: number;
  updatedAt: number;
}

type RetroFollowupRow = {
  source_task_id: string;
  source_episode_id: string;
  source_session_id: string;
  retro_task_id: string;
  created_at: number;
  updated_at: number;
};

function retroFollowupFromRow(row: RetroFollowupRow): RetroFollowupRelation {
  return {
    sourceTaskId: row.source_task_id,
    sourceEpisodeId: row.source_episode_id,
    sourceSessionId: row.source_session_id,
    retroTaskId: row.retro_task_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

type SessionWorkEpisodeRow = {
  episode_id: string;
  session_id: string;
  agent_session_id: string;
  branch: string | null;
  pr_url: string | null;
  pr_head_sha: string | null;
  pr_observed_state: PrState | null;
  pr_observed_at: number | null;
  merged_at: number | null;
  prompted_at: number | null;
  awaiting_agent_rebind: number;
  rebind_from_transcript_path: string | null;
  started_at: number;
  updated_at: number;
};

type TaskWorkEpisodeRow = {
  task_id: string;
  episode_id: string;
  session_id: string;
  agent_session_id: string;
  branch: string | null;
  pr_url: string | null;
  pr_head_sha: string | null;
  work_head_sha: string | null;
  repo_changes: string | null;
  merged_at: number | null;
  bound_at: number;
  updated_at: number;
};

function sessionWorkEpisodeFromRow(row: SessionWorkEpisodeRow): SessionWorkEpisode {
  return {
    episodeId: row.episode_id,
    sessionId: row.session_id,
    agentSessionId: row.agent_session_id,
    branch: row.branch,
    prUrl: row.pr_url,
    prHeadSha: row.pr_head_sha,
    ...(row.pr_observed_state && row.pr_observed_at !== null && {
      prObservation: { state: row.pr_observed_state, observedAt: row.pr_observed_at },
    }),
    mergedAt: row.merged_at,
    promptedAt: row.prompted_at,
    awaitingAgentRebind: Boolean(row.awaiting_agent_rebind),
    rebindFromTranscriptPath: row.rebind_from_transcript_path,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
  };
}

function parseRepoChanges(raw: string | null): TaskWorkEpisodeBinding["repoChanges"] {
  const parsed = parseJsonArray<unknown>(raw);
  if (!parsed || !parsed.every((v) => v && typeof v === "object" && "repoRoot" in v &&
    typeof v.repoRoot === "string" && "verdict" in v &&
    (v.verdict === "changed" || v.verdict === "unchanged" || v.verdict === "unknown"))) return null;
  return parsed as NonNullable<TaskWorkEpisodeBinding["repoChanges"]>;
}

function taskWorkEpisodeFromRow(row: TaskWorkEpisodeRow): TaskWorkEpisodeBinding {
  return {
    taskId: row.task_id,
    episodeId: row.episode_id,
    sessionId: row.session_id,
    agentSessionId: row.agent_session_id,
    branch: row.branch,
    prUrl: row.pr_url,
    prHeadSha: row.pr_head_sha,
    workHeadSha: row.work_head_sha,
    repoChanges: parseRepoChanges(row.repo_changes),
    mergedAt: row.merged_at,
    boundAt: row.bound_at,
    updatedAt: row.updated_at,
  };
}

export function sessionWorkEpisodeFor(sessionId: string): SessionWorkEpisode | null {
  const row = openDb()
    .prepare(`SELECT * FROM session_work_episodes WHERE session_id = ?`)
    .get(sessionId) as unknown as SessionWorkEpisodeRow | undefined;
  return row ? sessionWorkEpisodeFromRow(row) : null;
}

export interface TaskDependencyRewrite {
  taskId: string;
  dependencies: Task["dependencies"];
  updatedAt: number;
}

function writeSessionWorkEpisode(d: DatabaseSync, episode: SessionWorkEpisode): void {
  d.prepare(
    `INSERT INTO session_work_episodes
       (session_id, episode_id, agent_session_id, branch, pr_url, pr_head_sha, merged_at, prompted_at,
        awaiting_agent_rebind, rebind_from_transcript_path, started_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       episode_id       = excluded.episode_id,
       agent_session_id = excluded.agent_session_id,
       branch           = excluded.branch,
       pr_url            = excluded.pr_url,
       pr_head_sha       = excluded.pr_head_sha,
       pr_observed_state = CASE WHEN episode_id = excluded.episode_id AND pr_url = excluded.pr_url THEN pr_observed_state END,
       pr_observed_at    = CASE WHEN episode_id = excluded.episode_id AND pr_url = excluded.pr_url THEN pr_observed_at END,
       merged_at         = excluded.merged_at,
       prompted_at       = excluded.prompted_at,
       awaiting_agent_rebind = excluded.awaiting_agent_rebind,
       rebind_from_transcript_path = excluded.rebind_from_transcript_path,
       started_at       = excluded.started_at,
       updated_at       = excluded.updated_at`,
  ).run(
    episode.sessionId,
    episode.episodeId,
    episode.agentSessionId,
    episode.branch,
    episode.prUrl,
    episode.prHeadSha,
    episode.mergedAt,
    episode.promptedAt,
    episode.awaitingAgentRebind ? 1 : 0,
    episode.rebindFromTranscriptPath,
    episode.startedAt,
    episode.updatedAt,
  );
  if (episode.promptedAt !== null) {
    d.prepare(
      `INSERT OR IGNORE INTO session_work_episode_prompts
         (session_id, episode_id, prompted_at)
       VALUES (?, ?, ?)`,
    ).run(episode.sessionId, episode.episodeId, episode.promptedAt);
  }
}

function writeTaskDependencyRewrites(
  d: DatabaseSync,
  rewrites: TaskDependencyRewrite[],
): void {
  const update = d.prepare(
    `UPDATE tasks SET dependencies = ?, updated_at = ? WHERE id = ?`,
  );
  for (const rewrite of rewrites) {
    const result = update.run(
      serializeTaskDependencies(rewrite.dependencies),
      rewrite.updatedAt,
      rewrite.taskId,
    );
    if (Number(result.changes) !== 1) {
      throw new Error(`task disappeared during dependency rebind: ${rewrite.taskId}`);
    }
  }
}

// Closed, code-owned status identifiers, shared with the in-memory lifecycle policy.
const ACTIVE_TASK_STATUSES_SQL = ACTIVE_TASK_STATUSES.map((status) => `'${status}'`).join(",");

function invalidateTaskOwnershipInTransaction(
  d: DatabaseSync,
  sessionId: string,
  at: number,
): string[] {
  const rows = d
    .prepare(
      `SELECT task_id FROM task_work_episode_bindings WHERE session_id = ?
       UNION SELECT id AS task_id FROM tasks WHERE session_id = ?`,
    )
    .all(sessionId, sessionId) as unknown as Array<{ task_id: string }>;
  // KNOWN GAP, deliberately left: this is the ONE binding-deleting path that does not
  // archive first. `bindTaskWorkEpisode` archives on both of its keys precisely so a
  // task's merge evidence outlives a rebind, and the same argument reads as if it applied
  // here - a task whose pull request merges after its session's work identity rotated has
  // no current binding and no historical one, so `mergedPrFor` reads null, the row this
  // statement just cancelled can never be upgraded, and `taskPrPollTargets` does not even
  // watch the url. Archiving here was tried and reverted: it makes exactly that upgrade
  // happen, and `complete(..., satisfyDependents)` then releases EVERY dependent of the
  // upgraded task - including edges the selection-time boundary in
  // `reconcileWorkEpisodeMerge` deliberately refuses, which is a different rule about who
  // a merge speaks for. Reconciling those two is a decision in its own right and not one
  // to make as a side effect. See `task-dependencies.test.ts`, which pins the boundary.
  d.prepare(`DELETE FROM task_work_episode_bindings WHERE session_id = ?`).run(sessionId);
  d.prepare(
    `UPDATE tasks SET
       session_id = NULL,
       status = CASE WHEN status IN (${ACTIVE_TASK_STATUSES_SQL}) THEN 'cancelled' ELSE status END,
       completed_at = CASE
         WHEN status IN (${ACTIVE_TASK_STATUSES_SQL}) THEN COALESCE(completed_at, ?)
         ELSE completed_at
       END,
       updated_at = MAX(updated_at, ?)
     WHERE session_id = ?`,
  ).run(at, at, sessionId);
  return rows.map((row) => row.task_id);
}

/** Move a verified successor's bindings and open dependency edges in the caller's adoption transaction. */
export function rebindWorkEpisodeSession(episodeId: string, sourceSessionId: string, successorId: string,
  nativeId: string, taskId: string | null) {
  const db = openDb();
  if (!db.isTransaction) throw new Error("Work episode adoption requires a transaction");
  for (const table of ["session_work_episodes", "session_work_episode_prompts", "task_work_episode_bindings", "work_episode_prs"]) {
    db.prepare(`UPDATE ${table} SET session_id=? WHERE session_id=? AND episode_id=?`).run(successorId, sourceSessionId, episodeId);
  }
  const changes: {updated: Task; displaced: string[]}[] = [];
  const now = Date.now();
  const candidates = db.prepare("SELECT * FROM tasks WHERE instr(dependencies,?)>0").all(episodeId) as unknown as TaskRow[];
  for (const dependent of rowsToTasks(candidates)) {
    const belongs = (edge: Task["dependencies"][number]): edge is WorkDependency => isWorkDependency(edge) && edge.satisfiedAt === null &&
      edge.sessionId === sourceSessionId && edge.episodeId === episodeId && edge.agentSessionId === nativeId &&
      (edge.type === "session" || edge.taskId === taskId);
    if (!dependent.dependencies.some(belongs)) continue;
    const dependencies = dependent.dependencies.map(edge => belongs(edge) ? { ...edge, sessionId: successorId } : edge);
    writeTaskDependencyRewrites(db, [{taskId: dependent.id, dependencies, updatedAt: now}]);
    changes.push({ updated: { ...dependent, dependencies, updatedAt: now }, displaced: [] as string[] });
  }
  recordAgentBinding(successorId, nativeId, now);
  return changes;
}

export function replaceSessionWorkEpisodeWithDependencies(
  episode: SessionWorkEpisode,
  rewrites: TaskDependencyRewrite[],
  invalidateOwnershipSessionId: string | null = null,
): string[] {
  const d = openDb();
  const ownsTransaction = !d.isTransaction;
  if (ownsTransaction) d.exec("BEGIN IMMEDIATE");
  try {
    const invalidatedTaskIds = invalidateOwnershipSessionId === null
      ? []
      : invalidateTaskOwnershipInTransaction(d, invalidateOwnershipSessionId, episode.updatedAt);
    writeSessionWorkEpisode(d, episode);
    writeTaskDependencyRewrites(d, rewrites);
    if (ownsTransaction) d.exec("COMMIT");
    return invalidatedTaskIds;
  } catch (error) {
    if (ownsTransaction && d.isTransaction) d.exec("ROLLBACK");
    throw error;
  }
}

export function replaceSessionWorkEpisode(episode: SessionWorkEpisode): void {
  replaceSessionWorkEpisodeWithDependencies(episode, []);
}

export function deleteSessionWorkEpisodeWithOwnership(
  sessionId: string,
  at = Date.now(),
): string[] {
  const d = openDb();
  const ownsTransaction = !d.isTransaction;
  if (ownsTransaction) d.exec("BEGIN IMMEDIATE");
  try {
    const invalidatedTaskIds = invalidateTaskOwnershipInTransaction(d, sessionId, at);
    d.prepare(`DELETE FROM session_work_episodes WHERE session_id = ?`).run(sessionId);
    if (ownsTransaction) d.exec("COMMIT");
    return invalidatedTaskIds;
  } catch (error) {
    if (ownsTransaction && d.isTransaction) d.exec("ROLLBACK");
    throw error;
  }
}

export interface PendingSessionWorkEpisodeRebindResult {
  rebound: boolean;
  invalidatedTaskIds: string[];
}

export function rebindPendingSessionWorkEpisodeWithDependencies(
  sessionId: string,
  episodeId: string,
  agentSessionId: string,
  now: number,
  rewrites: TaskDependencyRewrite[],
  invalidateOwnershipSessionId: string | null = null,
): PendingSessionWorkEpisodeRebindResult {
  const d = openDb();
  const ownsTransaction = !d.isTransaction;
  if (ownsTransaction) d.exec("BEGIN IMMEDIATE");
  try {
    const pending = d
      .prepare(
        `SELECT 1 FROM session_work_episodes
         WHERE session_id = ? AND episode_id = ? AND awaiting_agent_rebind = 1`,
      )
      .get(sessionId, episodeId);
    if (!pending) {
      if (ownsTransaction) d.exec("COMMIT");
      return { rebound: false, invalidatedTaskIds: [] };
    }
    const invalidatedTaskIds = invalidateOwnershipSessionId === null
      ? []
      : invalidateTaskOwnershipInTransaction(d, invalidateOwnershipSessionId, now);
    const result = d
      .prepare(
        `UPDATE session_work_episodes
         SET agent_session_id = ?, awaiting_agent_rebind = 0,
             rebind_from_transcript_path = NULL, updated_at = ?
         WHERE session_id = ? AND episode_id = ? AND awaiting_agent_rebind = 1`,
      )
      .run(agentSessionId, now, sessionId, episodeId);
    if (Number(result.changes) !== 1) {
      throw new Error(`pending work episode disappeared during rebind: ${sessionId}`);
    }
    if (invalidateOwnershipSessionId === null) {
      d.prepare(
        `UPDATE task_work_episode_bindings
         SET agent_session_id = ?, updated_at = ?
        WHERE session_id = ? AND episode_id = ?`,
      ).run(agentSessionId, now, sessionId, episodeId);
    }
    writeTaskDependencyRewrites(d, rewrites);
    if (ownsTransaction) d.exec("COMMIT");
    return { rebound: true, invalidatedTaskIds };
  } catch (error) {
    if (ownsTransaction && d.isTransaction) d.exec("ROLLBACK");
    throw error;
  }
}

export function rebindPendingSessionWorkEpisode(
  sessionId: string,
  episodeId: string,
  agentSessionId: string,
  now: number,
): boolean {
  return rebindPendingSessionWorkEpisodeWithDependencies(
    sessionId,
    episodeId,
    agentSessionId,
    now,
    [],
  ).rebound;
}

export function deleteSessionWorkEpisode(sessionId: string): void {
  openDb().prepare(`DELETE FROM session_work_episodes WHERE session_id = ?`).run(sessionId);
}

export function deleteWorkEpisodePrompts(sessionId: string, episodeId: string): void {
  openDb()
    .prepare(
      `DELETE FROM session_work_episode_prompts WHERE session_id = ? AND episode_id = ?`,
    )
    .run(sessionId, episodeId);
}

export function workEpisodePromptIdentities(): Array<{
  sessionId: string;
  episodeId: string;
}> {
  const rows = openDb()
    .prepare(
      `SELECT DISTINCT session_id, episode_id FROM session_work_episode_prompts`,
    )
    .all() as unknown as Array<{ session_id: string; episode_id: string }>;
  return rows.map((row) => ({ sessionId: row.session_id, episodeId: row.episode_id }));
}

export function bindTaskWorkEpisode(binding: TaskWorkEpisodeBinding): void {
  const d = openDb();
  const ownsTransaction = !d.isTransaction;
  if (ownsTransaction) d.exec("BEGIN IMMEDIATE");
  try {
    // Archive the outgoing binding before this write overwrites it. On a rollover the SAME
    // task_id row is upserted with a NEW episode_id, so the episode the task is rolling OFF
    // - and the pr_url / merged_at that are the only durable proof its work landed - would
    // be lost. `mergedPrFor` reads current AND historical bindings precisely so that a merge
    // on a rolled-past episode still completes the task; that read is inert unless the old
    // binding is preserved here. A branch without an observed PR also needs archival:
    // unresolved dependencies may still need to discover that episode's PR after completion.
    // Registry cleanup keeps only branch evidence those edges reference. COALESCE keeps
    // a merge already recorded on the historical row rather than letting a re-archival clear it.
    d.prepare(
      `INSERT INTO historical_task_work_episode_bindings
         (task_id, episode_id, session_id, agent_session_id, branch, pr_url, pr_head_sha,
          merged_at, bound_at, updated_at, ended_at, work_head_sha, repo_changes)
       SELECT task_id, episode_id, session_id, agent_session_id, branch, pr_url, pr_head_sha,
              merged_at, bound_at, updated_at, ?, work_head_sha, repo_changes
       FROM task_work_episode_bindings
       WHERE task_id = ? AND episode_id <> ? AND (pr_url IS NOT NULL OR branch IS NOT NULL)
       ON CONFLICT(task_id, episode_id) DO UPDATE SET
         session_id       = excluded.session_id,
         agent_session_id = excluded.agent_session_id,
         branch           = excluded.branch,
         pr_url           = excluded.pr_url,
         pr_head_sha      = excluded.pr_head_sha,
         work_head_sha    = excluded.work_head_sha,
         repo_changes     = excluded.repo_changes,
         merged_at        = COALESCE(excluded.merged_at, historical_task_work_episode_bindings.merged_at),
         bound_at         = excluded.bound_at,
         updated_at       = excluded.updated_at,
         ended_at         = COALESCE(historical_task_work_episode_bindings.ended_at, excluded.ended_at)`,
    ).run(binding.boundAt, binding.taskId, binding.episodeId);
    // And archive any OTHER task's PR- or branch-carrying binding that the cross-task DELETE below is
    // about to drop. A session rebound from task A to task B removes A's current binding
    // here; if A's PR had merged while A was still active, losing that row leaves A with
    // neither a current nor a historical merge, so a later departure fails it. This is the
    // same durable-record contract as the rollover archival above, on the other key
    // (session_id, task_id <>) - #167 archived by both keys for exactly this reason.
    d.prepare(
      `INSERT INTO historical_task_work_episode_bindings
         (task_id, episode_id, session_id, agent_session_id, branch, pr_url, pr_head_sha,
          merged_at, bound_at, updated_at, ended_at, work_head_sha, repo_changes)
       SELECT task_id, episode_id, session_id, agent_session_id, branch, pr_url, pr_head_sha,
              merged_at, bound_at, updated_at, ?, work_head_sha, repo_changes
       FROM task_work_episode_bindings
       WHERE session_id = ? AND task_id <> ? AND (pr_url IS NOT NULL OR branch IS NOT NULL)
       ON CONFLICT(task_id, episode_id) DO UPDATE SET
         session_id       = excluded.session_id,
         agent_session_id = excluded.agent_session_id,
         branch           = excluded.branch,
         pr_url           = excluded.pr_url,
         pr_head_sha      = excluded.pr_head_sha,
         work_head_sha    = excluded.work_head_sha,
         repo_changes     = excluded.repo_changes,
         merged_at        = COALESCE(excluded.merged_at, historical_task_work_episode_bindings.merged_at),
         bound_at         = excluded.bound_at,
         updated_at       = excluded.updated_at,
         ended_at         = COALESCE(historical_task_work_episode_bindings.ended_at, excluded.ended_at)`,
    ).run(binding.boundAt, binding.sessionId, binding.taskId);
    d.prepare(
      `DELETE FROM task_work_episode_bindings WHERE session_id = ? AND task_id <> ?`,
    ).run(binding.sessionId, binding.taskId);
    d.prepare(
      `INSERT INTO task_work_episode_bindings
         (task_id, episode_id, session_id, agent_session_id, branch, pr_url, pr_head_sha,
          merged_at, bound_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(task_id) DO UPDATE SET
         episode_id       = excluded.episode_id,
         session_id       = excluded.session_id,
         agent_session_id = excluded.agent_session_id,
         branch           = excluded.branch,
         pr_url           = excluded.pr_url,
         pr_head_sha      = excluded.pr_head_sha,
         repo_changes     = CASE WHEN task_work_episode_bindings.episode_id = excluded.episode_id
           AND task_work_episode_bindings.session_id = excluded.session_id
           AND task_work_episode_bindings.agent_session_id = excluded.agent_session_id
           AND task_work_episode_bindings.branch IS excluded.branch
           THEN task_work_episode_bindings.repo_changes ELSE NULL END,
         work_head_sha    = CASE WHEN task_work_episode_bindings.episode_id = excluded.episode_id
           AND task_work_episode_bindings.session_id = excluded.session_id
           AND task_work_episode_bindings.agent_session_id = excluded.agent_session_id
           AND task_work_episode_bindings.branch IS excluded.branch
           THEN task_work_episode_bindings.work_head_sha ELSE NULL END,
         merged_at        = excluded.merged_at,
         bound_at         = excluded.bound_at,
         updated_at       = excluded.updated_at`,
    ).run(
      binding.taskId,
      binding.episodeId,
      binding.sessionId,
      binding.agentSessionId,
      binding.branch,
      binding.prUrl,
      binding.prHeadSha,
      binding.mergedAt,
      binding.boundAt,
      binding.updatedAt,
    );
    if (ownsTransaction) d.exec("COMMIT");
  } catch (error) {
    if (ownsTransaction && d.isTransaction) d.exec("ROLLBACK");
    throw error;
  }
}

/** Persist only a still-active, unchanged binding; late poll results cannot rewrite history. */
/** Release only an unmerged link whose completed task and episode still own it. */
export function clearClosedCompletedPr(binding: TaskWorkEpisodeBinding, url: string): boolean {
  const d = openDb();
  const ownsTransaction = !d.isTransaction;
  if (ownsTransaction) d.exec("BEGIN IMMEDIATE");
  try {
    let changed = 0;
    for (const table of ["task_work_episode_bindings", "historical_task_work_episode_bindings"]) {
      changed += Number(d.prepare(`UPDATE ${table} SET pr_url = NULL, pr_head_sha = NULL
        WHERE task_id = ? AND episode_id = ? AND session_id = ? AND agent_session_id = ?
          AND branch IS ? AND pr_url = ? AND merged_at IS NULL
          AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND status = 'done')`)
        .run(binding.taskId, binding.episodeId, binding.sessionId, binding.agentSessionId, binding.branch, url, binding.taskId).changes);
    }
    if (changed > 0) d.prepare(`UPDATE session_work_episodes SET pr_url = NULL, pr_head_sha = NULL,
      pr_observed_state = NULL, pr_observed_at = NULL
      WHERE session_id = ? AND episode_id = ? AND agent_session_id = ? AND branch IS ?
        AND pr_url = ? AND merged_at IS NULL`)
      .run(binding.sessionId, binding.episodeId, binding.agentSessionId, binding.branch, url);
    if (ownsTransaction) d.exec("COMMIT");
    return changed > 0;
  } catch (error) {
    if (ownsTransaction && d.isTransaction) d.exec("ROLLBACK");
    throw error;
  }
}

export function recordTaskRepoChanges(binding: TaskWorkEpisodeBinding, changes: NonNullable<TaskWorkEpisodeBinding["repoChanges"]>, final = false): boolean {
  // A poll begun before teardown must not overwrite the quiescent final snapshot.
  const current = taskWorkEpisodeForTask(binding.taskId);
  if (!final && current?.repoChanges?.some(v => v.final)) return false;
  const result = openDb().prepare(`UPDATE task_work_episode_bindings SET repo_changes = ?
    WHERE task_id = ? AND episode_id = ? AND session_id = ? AND agent_session_id = ? AND branch IS ?`)
    .run(JSON.stringify(changes.map(v => ({ ...v, final }))), binding.taskId, binding.episodeId, binding.sessionId, binding.agentSessionId, binding.branch);
  return Number(result.changes) > 0;
}

export function recordTaskWorkEpisodeHead(binding: TaskWorkEpisodeBinding, headSha: string): void {
  openDb().prepare(`UPDATE task_work_episode_bindings SET work_head_sha = ?
    WHERE task_id = ? AND episode_id = ? AND session_id = ? AND agent_session_id = ?
      AND branch IS ? AND EXISTS (SELECT 1 FROM tasks WHERE id = ?
        AND status NOT IN ('done', 'cancelled', 'backlog'))`)
    .run(headSha, binding.taskId, binding.episodeId, binding.sessionId,
      binding.agentSessionId, binding.branch, binding.taskId);
}

export function taskWorkEpisodeForSession(sessionId: string): TaskWorkEpisodeBinding | null {
  const row = openDb()
    .prepare(
      `SELECT b.* FROM task_work_episode_bindings b
       JOIN tasks t ON t.id = b.task_id
       WHERE b.session_id = ? AND t.status NOT IN ('backlog', 'cancelled')`,
    )
    .get(sessionId) as unknown as TaskWorkEpisodeRow | undefined;
  return row ? taskWorkEpisodeFromRow(row) : null;
}

export function taskWorkEpisodeForTask(taskId: string): TaskWorkEpisodeBinding | null {
  const row = openDb()
    .prepare(`SELECT * FROM task_work_episode_bindings WHERE task_id = ?`)
    .get(taskId) as unknown as TaskWorkEpisodeRow | undefined;
  return row ? taskWorkEpisodeFromRow(row) : null;
}

/** An exact primary binding can introduce a URL. By-URL polling only updates its existing
 * associations. Once merged, that URL cannot regress on a later open or closed observation. */
export function recordManagedPrObservation(url: string, state: PrState, binding?: Pick<SessionWorkEpisode, "episodeId" | "sessionId">, source: "creation" | "poll" = "poll"): boolean {
  const predicate = binding ? "id=? AND session_id=?" : "observed_pr_url=?";
  const key = binding ? [binding.episodeId, binding.sessionId] : [url];
  // Creation seeds the first state for a URL. Only polling changes that URL's state.
  const changed = source === "creation" ? "observed_pr_url IS NOT ?" :
    "(observed_pr_url IS NOT ? OR (observed_pr_state IS NOT ? AND observed_pr_state IS NOT 'merged'))";
  return !!openDb().prepare(`UPDATE managed_episodes SET observed_pr_url=?, observed_pr_state=?
    WHERE refusal IS NULL AND ${predicate} AND ${changed}`)
    .run(url, state, ...key, url, ...(source === "creation" ? [] : [state])).changes;
}

/** Keep each pending PR with its owning episode. Delivery by the current binding settles
 * the task even when an older managed episode left an unmerged PR. Unresolved edges
 * retain their own historical sources through Registry.completedDependencySources(). */
export function managedTasksAwaitingPrMerge(): string[] {
  return openDb().prepare(`WITH pending AS (
    SELECT task_id, session_id, episode_id FROM task_work_episode_bindings WHERE pr_url IS NOT NULL AND merged_at IS NULL
    UNION ALL SELECT task_id, session_id, episode_id FROM historical_task_work_episode_bindings WHERE pr_url IS NOT NULL AND merged_at IS NULL
    UNION ALL SELECT task_id, session_id, episode_id FROM work_episode_prs WHERE task_id IS NOT NULL AND merged_at IS NULL
  ) SELECT DISTINCT e.task_id FROM pending p JOIN managed_episodes e
    ON e.id=p.episode_id AND e.session_id=p.session_id AND e.task_id=p.task_id
    WHERE e.refusal IS NULL AND e.state <> 'superseded' AND e.delivery_outcome IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM task_work_episode_bindings current JOIN managed_episodes delivered
          ON delivered.id=current.episode_id AND delivered.session_id=current.session_id AND delivered.task_id=current.task_id
        WHERE current.task_id=e.task_id AND delivered.delivery_outcome IS NOT NULL
      )`).all().map(row => String(row.task_id));
}

export function historicalTaskWorkEpisodeBindings(): Array<TaskWorkEpisodeBinding & { endedAt: number | null }> {
  const rows = openDb()
    .prepare(`SELECT * FROM historical_task_work_episode_bindings ORDER BY updated_at DESC`)
    .all() as unknown as Array<TaskWorkEpisodeRow & { ended_at: number | null }>;
  return rows.map((row) => ({ ...taskWorkEpisodeFromRow(row), endedAt: row.ended_at }));
}

export function historicalTaskWorkEpisodeBindingsForTask(
  taskId: string,
): Array<TaskWorkEpisodeBinding & { endedAt: number | null }> {
  const rows = openDb()
    .prepare(
      `SELECT * FROM historical_task_work_episode_bindings
       WHERE task_id = ? ORDER BY bound_at DESC`,
    )
    .all(taskId) as unknown as Array<TaskWorkEpisodeRow & { ended_at: number | null }>;
  return rows.map((row) => ({ ...taskWorkEpisodeFromRow(row), endedAt: row.ended_at }));
}

/** The retro task already reserved for this source episode, when one exists. */
export function retroFollowupForSource(
  sourceTaskId: string,
  sourceEpisodeId: string,
): RetroFollowupRelation | null {
  const row = openDb()
    .prepare(
      `SELECT * FROM retro_followups
       WHERE source_task_id = ? AND source_episode_id = ?`,
    )
    .get(sourceTaskId, sourceEpisodeId) as unknown as RetroFollowupRow | undefined;
  return row ? retroFollowupFromRow(row) : null;
}

/** The source episode for a retro task, used by the no-change completion boundary. */
export function retroFollowupForTask(retroTaskId: string): RetroFollowupRelation | null {
  const row = openDb()
    .prepare(`SELECT * FROM retro_followups WHERE retro_task_id = ?`)
    .get(retroTaskId) as unknown as RetroFollowupRow | undefined;
  return row ? retroFollowupFromRow(row) : null;
}

/**
 * Reserve one stable retro task id for a source episode.
 *
 * The caller supplies the candidate id, then creates an ordinary Task with the returned id.
 * If the process stops between those writes, the next click reads this relation and recreates
 * that exact Task. `BEGIN IMMEDIATE` serializes two clicks before either can observe a gap.
 */
export function reserveRetroFollowup(input: {
  sourceTaskId: string;
  sourceEpisodeId: string;
  sourceSessionId: string;
  retroTaskId: string;
  now: number;
}): { relation: RetroFollowupRelation; created: boolean } {
  const d = openDb();
  const ownsTransaction = !d.isTransaction;
  if (ownsTransaction) d.exec("BEGIN IMMEDIATE");
  try {
    const existing = d
      .prepare(
        `SELECT * FROM retro_followups
         WHERE source_task_id = ? AND source_episode_id = ?`,
      )
      .get(input.sourceTaskId, input.sourceEpisodeId) as unknown as RetroFollowupRow | undefined;
    if (existing) {
      if (ownsTransaction) d.exec("COMMIT");
      return { relation: retroFollowupFromRow(existing), created: false };
    }
    d.prepare(
      `INSERT INTO retro_followups
         (source_task_id, source_episode_id, source_session_id, retro_task_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      input.sourceTaskId,
      input.sourceEpisodeId,
      input.sourceSessionId,
      input.retroTaskId,
      input.now,
      input.now,
    );
    const relation: RetroFollowupRelation = {
      sourceTaskId: input.sourceTaskId,
      sourceEpisodeId: input.sourceEpisodeId,
      sourceSessionId: input.sourceSessionId,
      retroTaskId: input.retroTaskId,
      createdAt: input.now,
      updatedAt: input.now,
    };
    if (ownsTransaction) d.exec("COMMIT");
    return { relation, created: true };
  } catch (error) {
    if (ownsTransaction && d.isTransaction) d.exec("ROLLBACK");
    throw error;
  }
}

export function deleteHistoricalTaskWorkEpisodeBinding(
  taskId: string,
  episodeId: string,
): void {
  openDb()
    .prepare(
      `DELETE FROM historical_task_work_episode_bindings
       WHERE task_id = ? AND episode_id = ?`,
    )
    .run(taskId, episodeId);
}

/** Associate a newly discovered PR only with the exact retained historical task episode. */
export function updateHistoricalTaskWorkEpisodePr(
  binding: TaskWorkEpisodeBinding,
  prUrl: string,
  prHeadSha: string,
  now: number,
): boolean {
  const result = openDb().prepare(
    `UPDATE historical_task_work_episode_bindings
     SET pr_url = ?, pr_head_sha = ?, updated_at = MAX(updated_at, ?)
     WHERE task_id = ? AND episode_id = ? AND session_id = ? AND agent_session_id = ?
       AND branch = ? AND pr_url IS NULL`,
  ).run(prUrl, prHeadSha, now, binding.taskId, binding.episodeId, binding.sessionId,
    binding.agentSessionId, binding.branch);
  return Number(result.changes) === 1;
}

export function updateWorkEpisodePr(
  sessionId: string,
  episodeId: string,
  branch: string,
  prUrl: string,
  prHeadSha: string | null,
  state: PrState,
  now: number,
  observedAt = now,
): boolean {
  const d = openDb();
  const result = d
    .prepare(
      `UPDATE session_work_episodes
       SET branch = ?, pr_url = ?, pr_head_sha = ?, pr_observed_state = ?, pr_observed_at = ?, updated_at = ?
       WHERE session_id = ? AND episode_id = ? AND (pr_url IS NULL OR pr_url = ?)`,
    )
    .run(branch, prUrl, prHeadSha, state, observedAt, now, sessionId, episodeId, prUrl);
  if (Number(result.changes) === 0) return false;
  d.prepare(
    `UPDATE task_work_episode_bindings
     SET branch = ?, pr_url = ?, pr_head_sha = ?, updated_at = ?
     WHERE session_id = ? AND episode_id = ? AND (pr_url IS NULL OR pr_url = ?)`,
  ).run(branch, prUrl, prHeadSha, now, sessionId, episodeId, prUrl);
  return true;
}

/** One secondary repository's pull request on one work episode. */
export interface WorkEpisodeRepoPr {
  episodeId: string;
  repoRoot: string;
  sessionId: string;
  taskId: string | null;
  prUrl: string;
  prState: string | null;
  prHeadSha: string | null;
  mergedAt: number | null;
  updatedAt: number;
}

interface WorkEpisodeRepoPrRow {
  episode_id: string;
  repo_root: string;
  session_id: string;
  task_id: string | null;
  pr_url: string;
  pr_state: string | null;
  pr_head_sha: string | null;
  merged_at: number | null;
  updated_at: number;
}

function rowToWorkEpisodeRepoPr(r: WorkEpisodeRepoPrRow): WorkEpisodeRepoPr {
  return {
    episodeId: r.episode_id,
    repoRoot: r.repo_root,
    sessionId: r.session_id,
    taskId: r.task_id,
    prUrl: r.pr_url,
    prState: r.pr_state,
    prHeadSha: r.pr_head_sha,
    mergedAt: r.merged_at,
    updatedAt: r.updated_at,
  };
}

/**
 * Associate a pull request with one SECONDARY repository of a work episode.
 *
 * The per-repo twin of `updateWorkEpisodePr`, refusal guard included and for the same
 * reason: within one episode a repository holds at most one pull request, so a SECOND,
 * different URL arriving for a repo that already has one is refused rather than
 * overwriting - `false` back to the caller, which then declines to treat it as this
 * episode's deliverable. The same URL arriving again is an update (state and head move as
 * the poller re-observes it), which is what the `WHERE pr_url = excluded.pr_url` clause
 * says: conflict on the key, proceed only if it is the same pull request.
 *
 * Nothing writes the PRIMARY repo's URL here. That lives on `session_work_episodes.pr_url`
 * and the binding rows that mirror it, and one owner per repo is what keeps the two tables
 * from disagreeing about the same pull request.
 */
export function recordWorkEpisodeRepoPr(
  entry: Omit<WorkEpisodeRepoPr, "mergedAt" | "updatedAt">,
  now: number,
): boolean {
  const result = openDb()
    .prepare(
      `INSERT INTO work_episode_prs
         (episode_id, repo_root, session_id, task_id, pr_url, pr_state, pr_head_sha,
          merged_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
       ON CONFLICT(episode_id, repo_root) DO UPDATE SET
         session_id  = excluded.session_id,
         task_id     = COALESCE(excluded.task_id, work_episode_prs.task_id),
         pr_state    = excluded.pr_state,
         pr_head_sha = excluded.pr_head_sha,
         updated_at  = excluded.updated_at
       WHERE work_episode_prs.pr_url = excluded.pr_url`,
    )
    .run(
      entry.episodeId,
      entry.repoRoot,
      entry.sessionId,
      entry.taskId,
      entry.prUrl,
      entry.prState,
      entry.prHeadSha,
      now,
    );
  return Number(result.changes) > 0;
}

/** Every secondary-repo pull request recorded against a task, newest write first. */
export function workEpisodeRepoPrsForTask(taskId: string): WorkEpisodeRepoPr[] {
  const rows = openDb()
    .prepare(
      `SELECT * FROM work_episode_prs WHERE task_id = ? ORDER BY updated_at DESC`,
    )
    .all(taskId) as unknown as WorkEpisodeRepoPrRow[];
  return rows.map(rowToWorkEpisodeRepoPr);
}

/**
 * Every secondary-repo pull request, grouped by task.
 *
 * One read for the whole table, exactly as `taskReposByTask` reads all of `task_repos`: the
 * table is empty on a single-repo install and small on any other, so a per-task statement
 * behind every card would cost far more than reading it whole.
 */
export function workEpisodeRepoPrsByTask(): Map<string, WorkEpisodeRepoPr[]> {
  const rows = openDb()
    .prepare(
      `SELECT * FROM work_episode_prs WHERE task_id IS NOT NULL ORDER BY updated_at DESC`,
    )
    .all() as unknown as WorkEpisodeRepoPrRow[];
  const out = new Map<string, WorkEpisodeRepoPr[]>();
  for (const row of rows) {
    const entry = rowToWorkEpisodeRepoPr(row);
    const list = out.get(row.task_id as string);
    if (list) list.push(entry);
    else out.set(row.task_id as string, [entry]);
  }
  return out;
}

/** The secondary-repo pull request one episode holds for one repository, if any. */
export function workEpisodeRepoPr(
  episodeId: string,
  repoRoot: string,
): WorkEpisodeRepoPr | null {
  const row = openDb()
    .prepare(`SELECT * FROM work_episode_prs WHERE episode_id = ? AND repo_root = ?`)
    .get(episodeId, repoRoot) as unknown as WorkEpisodeRepoPrRow | undefined;
  return row ? rowToWorkEpisodeRepoPr(row) : null;
}

/** One repository's pull request on a task, in the shape every per-repo surface reads. */
export interface TaskRepoPrRecord {
  prUrl: string | null;
  prState: string | null;
  mergedAt: number | null;
}

/**
 * The PRIMARY repository's pull request on a task, read from the same bindings
 * `mergedPrFor` reads.
 *
 * The primary has no `work_episode_prs` row - its pull request lives on the episode scalar
 * and the binding rows that mirror it - so this is where a per-repo reader gets it, and it
 * is why nothing may build a repo list by iterating `task_repos` alone.
 *
 * Two passes, and the asymmetry between them is the whole rule.
 *
 * A MERGED pull request counts from ANY of the task's episodes, current or rolled-off, for
 * the reason `mergedPrFor` gives: a merge on an episode the task has already rolled past is
 * still the outcome, and the newest one wins among several.
 *
 * An UNMERGED one counts only from the CURRENT episode. A rolled-off episode's open pull
 * request is work this task walked away from - the agent restarted, cut a new branch, and the
 * poller's branch-based re-association will never re-attach the old one - so reporting it as
 * what the primary repo holds is wrong twice over: the card names a pull request nobody is
 * working on, and the completion quorum says the task is waiting for a url that is never
 * going to move. "No pull request opened here yet" is the true answer in that window, and
 * the quorum then decides the primary's membership from its head against its baseline, which
 * is the clause that exists for exactly this - changes with no live pull request.
 *
 * `prState` is derived rather than stored: a binding exists only for a pull request this
 * task opened, and the only transition the daemon records against it is the merge. A pull
 * request closed unmerged therefore still reads `open` in this binding-only projection.
 * Session summaries overlay the matching live poll observation to surface closure.
 */
export function primaryRepoPrForTask(taskId: string): TaskRepoPrRecord {
  const current = taskWorkEpisodeForTask(taskId);
  let merged: TaskWorkEpisodeBinding | null = null;
  for (const binding of [
    ...(current ? [current] : []),
    ...historicalTaskWorkEpisodeBindingsForTask(taskId),
  ]) {
    if (binding.prUrl === null || binding.mergedAt === null) continue;
    if (merged === null || binding.mergedAt > (merged.mergedAt ?? 0)) merged = binding;
  }
  if (merged !== null) {
    return { prUrl: merged.prUrl, prState: "merged", mergedAt: merged.mergedAt };
  }
  if (current?.prUrl) return { prUrl: current.prUrl, prState: "open", mergedAt: null };
  return { prUrl: null, prState: null, mergedAt: null };
}

/**
 * Pull-request posture used only to decide where a requested retro belongs.
 *
 * An open CURRENT pull request wins over every historical merge because it is the review the
 * live source session can still add a memory commit to. Only when no current review is open
 * does the newest merged binding move the retro into its own task and pull request. This is
 * intentionally separate from `primaryRepoPrForTask`, whose completion-oriented merged-first
 * rule must not change.
 */
export type RetroPrPosture =
  | { kind: "open"; binding: TaskWorkEpisodeBinding }
  | {
      kind: "merged";
      binding: TaskWorkEpisodeBinding;
      prUrl: string;
      mergedAt: number;
    };

export function retroPrPostureForTask(taskId: string): RetroPrPosture | null {
  const current = taskWorkEpisodeForTask(taskId);
  if (current?.prUrl && current.mergedAt === null) return { kind: "open", binding: current };

  const repoPrs = workEpisodeRepoPrsForTask(taskId);
  if (
    current &&
    repoPrs.some(
      (row) =>
        row.episodeId === current.episodeId &&
        row.mergedAt === null &&
        row.prState?.toLowerCase() !== "closed",
    )
  ) {
    return { kind: "open", binding: current };
  }

  const bindings = [
    ...(current ? [current] : []),
    ...historicalTaskWorkEpisodeBindingsForTask(taskId),
  ];
  const bindingByEpisode = new Map(bindings.map((binding) => [binding.episodeId, binding]));
  let merged: Extract<RetroPrPosture, { kind: "merged" }> | null = null;
  for (const binding of bindings) {
    if (binding.prUrl === null || binding.mergedAt === null) continue;
    if (merged === null || binding.mergedAt > merged.mergedAt) {
      merged = {
        kind: "merged",
        binding,
        prUrl: binding.prUrl,
        mergedAt: binding.mergedAt,
      };
    }
  }
  // Secondary-repository reviews have their own durable table. They still belong to the
  // task's work episode, so retain that binding as the follow-up key while carrying the
  // actual merged review URL separately. A row without a surviving binding cannot safely
  // name the source session or episode and is ignored rather than guessed at.
  for (const row of repoPrs) {
    if (row.mergedAt === null) continue;
    const binding = bindingByEpisode.get(row.episodeId);
    if (!binding) continue;
    if (merged === null || row.mergedAt > merged.mergedAt) {
      merged = {
        kind: "merged",
        binding,
        prUrl: row.prUrl,
        mergedAt: row.mergedAt,
      };
    }
  }
  return merged;
}

export function recordWorkEpisodePrompt(
  sessionId: string,
  episodeId: string,
  promptedAt: number,
): boolean {
  const d = openDb();
  const ownsTransaction = !d.isTransaction;
  if (ownsTransaction) d.exec("BEGIN IMMEDIATE");
  try {
    const result = d.prepare(
      `UPDATE session_work_episodes
       SET prompted_at = MAX(COALESCE(prompted_at, 0), ?), updated_at = MAX(updated_at, ?)
       WHERE session_id = ? AND episode_id = ?`,
    ).run(promptedAt, promptedAt, sessionId, episodeId);
    if (Number(result.changes) > 0) {
      d.prepare(
        `INSERT OR IGNORE INTO session_work_episode_prompts
           (session_id, episode_id, prompted_at)
         VALUES (?, ?, ?)`,
      ).run(sessionId, episodeId, promptedAt);
    }
    if (ownsTransaction) d.exec("COMMIT");
    return Number(result.changes) > 0;
  } catch (error) {
    if (ownsTransaction && d.isTransaction) d.exec("ROLLBACK");
    throw error;
  }
}

export function firstWorkEpisodePromptAfter(
  sessionId: string,
  episodeId: string,
  after: number,
): number | null {
  const row = openDb()
    .prepare(
      `SELECT prompted_at FROM session_work_episode_prompts
       WHERE session_id = ? AND episode_id = ? AND prompted_at > ?
       ORDER BY prompted_at ASC
       LIMIT 1`,
    )
    .get(sessionId, episodeId, after) as { prompted_at: number } | undefined;
  return row?.prompted_at ?? null;
}

export function markWorkEpisodeMerged(
  sessionId: string,
  episodeId: string,
  prUrl: string,
  now: number,
): boolean {
  const d = openDb();
  const ownsTransaction = !d.isTransaction;
  if (ownsTransaction) d.exec("BEGIN IMMEDIATE");
  try {
    const session = d
      .prepare(
        `UPDATE session_work_episodes
         SET merged_at = COALESCE(merged_at, ?), updated_at = MAX(updated_at, ?)
         WHERE session_id = ? AND episode_id = ? AND pr_url = ?`,
      )
      .run(now, now, sessionId, episodeId, prUrl);
    const binding = d
      .prepare(
        `UPDATE task_work_episode_bindings
         SET merged_at = COALESCE(merged_at, ?), updated_at = MAX(updated_at, ?)
         WHERE session_id = ? AND episode_id = ? AND pr_url = ?`,
      )
      .run(now, now, sessionId, episodeId, prUrl);
    // The SAME stamp over the historical row, in this one transaction. A binding that
    // rolled to a new episode before the merge was seen keeps its provenance ONLY here -
    // the current binding was overwritten with the new episode, and session_work_episodes
    // followed it - so a by-URL merge observed for that old episode (Phase 2's harvest)
    // would land nowhere durable without this. `mergedAt` is COALESCEd so an id that
    // already recorded the merge is never restamped. No column check is needed:
    // `merged_at` has been in this table's CREATE block since it shipped (#167).
    const historical = d
      .prepare(
        `UPDATE historical_task_work_episode_bindings
         SET merged_at = COALESCE(merged_at, ?), updated_at = MAX(updated_at, ?)
         WHERE session_id = ? AND episode_id = ? AND pr_url = ?`,
      )
      .run(now, now, sessionId, episodeId, prUrl);
    // And the SECONDARY repositories' row for the same episode, in the same transaction and
    // on the same key. A url either belongs to the primary (the three statements above) or
    // to exactly one secondary (this one), never both - one owner per repo - so this is a
    // fourth place the same merge can land rather than a second copy of the same fact.
    const repo = d
      .prepare(
        `UPDATE work_episode_prs
         SET merged_at = COALESCE(merged_at, ?), pr_state = 'merged', updated_at = MAX(updated_at, ?)
         WHERE session_id = ? AND episode_id = ? AND pr_url = ?`,
      )
      .run(now, now, sessionId, episodeId, prUrl);
    if (session.changes || binding.changes || historical.changes) {
      recordManagedPrObservation(prUrl, "merged", {episodeId, sessionId});
    }
    if (ownsTransaction) d.exec("COMMIT");
    return (
      Number(session.changes) > 0 ||
      Number(binding.changes) > 0 ||
      Number(historical.changes) > 0 ||
      Number(repo.changes) > 0
    );
  } catch (error) {
    if (ownsTransaction && d.isTransaction) d.exec("ROLLBACK");
    throw error;
  }
}

export function invalidateTaskWorkEpisodeBindings(sessionId: string): string[] {
  const d = openDb();
  const ownsTransaction = !d.isTransaction;
  if (ownsTransaction) d.exec("BEGIN IMMEDIATE");
  try {
    const taskIds = invalidateTaskOwnershipInTransaction(d, sessionId, Date.now());
    if (ownsTransaction) d.exec("COMMIT");
    return taskIds;
  } catch (error) {
    if (ownsTransaction && d.isTransaction) d.exec("ROLLBACK");
    throw error;
  }
}

/** Delete a task and everything keyed on it. True when a task row was there to delete. */
export function deleteTask(id: string): boolean {
  const d = openDb();
  const ownsTransaction = !d.isTransaction;
  if (ownsTransaction) d.exec("BEGIN IMMEDIATE");
  try {
    d.prepare(
      `DELETE FROM pipeline_commission_events
       WHERE commission_id IN (SELECT id FROM pipeline_commissions WHERE task_id = ?)`,
    ).run(id);
    d.prepare(
      `DELETE FROM pipeline_commission_attempts
       WHERE commission_id IN (SELECT id FROM pipeline_commissions WHERE task_id = ?)`,
    ).run(id);
    d.prepare(`DELETE FROM pipeline_commissions WHERE task_id = ?`).run(id);
    d.prepare(`DELETE FROM task_repos WHERE task_id = ?`).run(id);
    d.prepare(`DELETE FROM work_episode_prs WHERE task_id = ?`).run(id);
    d.prepare(`DELETE FROM task_work_episode_bindings WHERE task_id = ?`).run(id);
    d.prepare(`DELETE FROM historical_task_work_episode_bindings WHERE task_id = ?`).run(id);
    // The retention ledger is keyed on a task that is about to stop existing. Left behind it
    // would be an orphan whose generation can never match anything again - harmless, but the
    // table would then only ever grow, and `listOrphanedTaskWorktreeRetentionIds` would be
    // cleaning up after this function forever instead of after genuine surprises.
    d.prepare(`DELETE FROM task_worktree_retention WHERE task_id = ?`).run(id);
    d.prepare(`DELETE FROM task_source_sync WHERE task_id = ?`).run(id);
    d.prepare(`DELETE FROM task_shaping_text WHERE task_id = ?`).run(id);
    d.prepare(`DELETE FROM task_skill_prompts WHERE task_id = ?`).run(id);
    const deleted = Number(d.prepare(`DELETE FROM tasks WHERE id = ?`).run(id).changes) > 0;
    if (ownsTransaction) d.exec("COMMIT");
    taskTitleCache.delete(id);
    return deleted;
  } catch (error) {
    if (ownsTransaction && d.isTransaction) d.exec("ROLLBACK");
    throw error;
  }
}

// ---- task shaping record ----

/**
 * Settle one launch's shaping record: the summary, its delivery id and the delivered text, in
 * ONE transaction.
 *
 * The only writer of `tasks.shaping` besides `rekeyTaskShaping`; `upsertTask` never names
 * the column, so a task written from an older snapshot cannot bring a superseded record back.
 * Called once turn one has been handed to the worker, whether or not shaping ran:
 *
 * - `summary` replaces the record, or clears it when null (no shaper applied, or the flag
 *   was off). A record is stamped with this delivery's id.
 * - The delivery id is written to the task's binding (`shaping_delivery`) either way, so a
 *   record shows only while it is this delivery's (`currentShaping`), and a delivery that
 *   recorded nothing still binds under its own id.
 * - `text` replaces the delivered section, or deletes it when empty. A launch whose only
 *   shaper failed keeps its degraded summary and has no text.
 *
 * Returns whether the record, the text or an after-work prompt row changed: a task with no
 * record and no text, settled with neither, gains only its delivery id.
 */
export function commitTaskShaping(
  taskId: string,
  summary: TaskShaping | null,
  text: string,
  at = Date.now(),
  /**
   * The session this launch was delivered to. Its after-work prompt row, left by an earlier
   * launch of the task into the same session (a handover back to the agent it already ran on),
   * describes a launch this commit supersedes: it is removed here, with its outbox turn while no
   * delivery has claimed it, so the new launch writes its own. Defaults to the summary's session.
   */
  deliveredTo: string | null = summary?.sessionId ?? null,
  /** This delivery's id. Defaults to the summary's own, or a fresh one. */
  deliveryId: string = summary?.deliveryId ?? randomUUID(),
): boolean {
  const d = openDb();
  const ownsTransaction = !d.isTransaction;
  if (ownsTransaction) d.exec("BEGIN IMMEDIATE");
  try {
    // A task deleted while its worker started has nothing left to own a record: write neither
    // half, so no delivered text outlives the row `deleteTask` already removed.
    if (!d.prepare(`SELECT 1 FROM tasks WHERE id = ?`).get(taskId)) {
      if (ownsTransaction) d.exec("COMMIT");
      return false;
    }
    let changes = 0;
    if (summary) {
      const record = TaskShapingSchema.parse({ ...summary, deliveryId });
      changes += Number(d.prepare(`UPDATE tasks SET shaping = ? WHERE id = ?`).run(JSON.stringify(record), taskId).changes);
    } else {
      changes += Number(d.prepare(`UPDATE tasks SET shaping = NULL WHERE id = ? AND shaping IS NOT NULL`).run(taskId).changes);
    }
    d.prepare(`UPDATE tasks SET shaping_delivery = ? WHERE id = ?`).run(deliveryId, taskId);
    if (text) {
      changes += Number(d.prepare(
        `INSERT INTO task_shaping_text (task_id, text, created_at) VALUES (?, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET text = excluded.text, created_at = excluded.created_at`,
      ).run(taskId, text, at).changes);
    } else {
      changes += Number(d.prepare(`DELETE FROM task_shaping_text WHERE task_id = ?`).run(taskId).changes);
    }
    if (deliveredTo) changes += clearSupersededSkillPrompt(d, taskId, deliveredTo);
    if (ownsTransaction) d.exec("COMMIT");
    return changes > 0;
  } catch (error) {
    if (ownsTransaction && d.isTransaction) d.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Carry a task's record from one session to its successor in the same work episode, such as a
 * resumed or transferred conversation. Only a record that names `fromSessionId` moves, so a
 * record left by an earlier launch never attaches to a later one. Returns whether it moved.
 */
export function rekeyTaskShaping(taskId: string, fromSessionId: string, toSessionId: string): boolean {
  if (fromSessionId === toSessionId) return false;
  const r = openDb()
    .prepare(
      `UPDATE tasks SET shaping = json_set(shaping, '$.sessionId', ?)
         WHERE id = ? AND shaping IS NOT NULL AND json_extract(shaping, '$.sessionId') = ?`,
    )
    .run(toSessionId, taskId, fromSessionId);
  return Number(r.changes) > 0;
}

// ---- task shaping: after-work skills prompts ----

interface TaskSkillPromptRow {
  task_id: string;
  session_id: string;
  state: string;
  reason: string | null;
  skills: string;
  turn_id: string | null;
  created_at: number;
  delivered_at: number | null;
}

/** A stored prompt row, as reads carry it, or null when it does not parse under this build. */
function rowToTaskSkillPrompt(row: TaskSkillPromptRow): (TaskSkillPrompt & { taskId: string; turnId: string | null }) | null {
  let skills: unknown;
  try { skills = JSON.parse(row.skills); } catch { return null; }
  const parsed = TaskSkillPromptSchema.safeParse({
    sessionId: row.session_id, state: row.state, reason: row.reason, skills,
    createdAt: row.created_at, deliveredAt: row.delivered_at,
  });
  return parsed.success ? { ...parsed.data, taskId: row.task_id, turnId: row.turn_id } : null;
}

/** One launch's after-work prompt, or null when none was written for that task and session. */
export function getTaskSkillPrompt(taskId: string, sessionId: string): (TaskSkillPrompt & { taskId: string; turnId: string | null }) | null {
  const row = openDb().prepare(`SELECT * FROM task_skill_prompts WHERE task_id = ? AND session_id = ?`)
    .get(taskId, sessionId) as TaskSkillPromptRow | undefined;
  return row ? rowToTaskSkillPrompt(row) : null;
}

/**
 * Inside the shaping commit: drop the prompt row an earlier launch of `taskId` into `sessionId`
 * left, and its outbox turn while it is still queued and unclaimed. A turn a delivery already
 * claimed cannot be deleted under it; with its row gone it is no longer owed, and the outbox's
 * delivery guard refuses it before the agent takes it (`afterWorkTurnOwed`). A guard that cannot
 * read the row holds the turn back rather than deliver it. Returns the rows changed.
 */
function clearSupersededSkillPrompt(d: DatabaseSync, taskId: string, sessionId: string): number {
  const row = d.prepare(`DELETE FROM task_skill_prompts WHERE task_id = ? AND session_id = ? RETURNING turn_id`)
    .get(taskId, sessionId) as { turn_id: string | null } | undefined;
  if (!row) return 0;
  const turn = row.turn_id
    ? Number(d.prepare(`DELETE FROM pending_turns WHERE id = ? AND state = 'queued' AND claimed_at IS NULL`).run(row.turn_id).changes)
    : 0;
  return 1 + turn;
}

/**
 * Whether an after-work outbox turn is still owed: its prompt row exists and is `queued` under
 * this turn id. A later launch's shaping commit removes the row, so a turn it left in flight
 * answers false, and the outbox refuses to deliver it.
 */
export function afterWorkTurnOwed(turnId: string): boolean {
  return Boolean(openDb().prepare(`SELECT 1 FROM task_skill_prompts WHERE turn_id = ? AND state = 'queued'`).get(turnId));
}

/**
 * Drop a queued after-work turn that is about to be delivered after task shaping was turned
 * off, and record its prompt row as not delivered, in one transaction. Only an unclaimed queued
 * turn: one a delivery already took is left to finish. True when the turn was dropped.
 */
export function dropQueuedAfterWorkTurn(turnId: string, reason: string): boolean {
  const d = openDb();
  d.exec("BEGIN IMMEDIATE");
  try {
    const dropped = Number(d.prepare(`DELETE FROM pending_turns WHERE id = ? AND state = 'queued' AND claimed_at IS NULL`)
      .run(turnId).changes) > 0;
    if (dropped) {
      d.prepare(`UPDATE task_skill_prompts SET state = 'not_delivered', reason = ?, delivered_at = NULL
                   WHERE turn_id = ? AND state = 'queued'`).run(reason, turnId);
    }
    d.exec("COMMIT");
    return dropped;
  } catch (error) {
    try { d.exec("ROLLBACK"); } catch {}
    throw error;
  }
}

/** The prompt rows still owed to a session: held, queued or waiting. */
export function listOpenTaskSkillPrompts(sessionId: string): Array<TaskSkillPrompt & { taskId: string; turnId: string | null }> {
  const rows = openDb().prepare(`SELECT * FROM task_skill_prompts WHERE session_id = ? AND state IN ('held', 'queued', 'waiting')`)
    .all(sessionId) as unknown as TaskSkillPromptRow[];
  return rows.map(rowToTaskSkillPrompt).filter((row) => row !== null);
}

/** The sessions that have a prompt the outbox refused for a reason that can clear. */
export function listWaitingTaskSkillPromptSessions(): string[] {
  const rows = openDb().prepare(`SELECT DISTINCT session_id FROM task_skill_prompts WHERE state = 'waiting'`)
    .all() as unknown as Array<{ session_id: string }>;
  return rows.map((row) => row.session_id);
}

/**
 * Record that the outbox refused a launch's prompt for a reason that can clear. A launch with no
 * row gets one (`from` null); otherwise only a row still in `from` moves, and a row already
 * waiting keeps waiting with the latest reason. True when written.
 */
export function markTaskSkillPromptWaiting(input: {
  taskId: string;
  sessionId: string;
  from: "held" | "waiting" | null;
  skills: readonly string[];
  reason: string;
  now: number;
}): boolean {
  const d = openDb();
  const r = input.from === null
    ? d.prepare(
      `INSERT INTO task_skill_prompts (task_id, session_id, state, reason, skills, turn_id, created_at, delivered_at)
         VALUES (?, ?, 'waiting', ?, ?, NULL, ?, NULL)
       ON CONFLICT(task_id, session_id) DO NOTHING`,
    ).run(input.taskId, input.sessionId, input.reason, JSON.stringify(input.skills), input.now)
    : d.prepare(
      `UPDATE task_skill_prompts SET state = 'waiting', reason = ?, skills = ?
         WHERE task_id = ? AND session_id = ? AND state = ?`,
    ).run(input.reason, JSON.stringify(input.skills), input.taskId, input.sessionId, input.from);
  return Number(r.changes) > 0;
}

/** The prompt row an outbox row was queued as. */
export function taskSkillPromptForTurn(turnId: string): (TaskSkillPrompt & { taskId: string; turnId: string | null }) | null {
  const row = openDb().prepare(`SELECT * FROM task_skill_prompts WHERE turn_id = ?`).get(turnId) as TaskSkillPromptRow | undefined;
  return row ? rowToTaskSkillPrompt(row) : null;
}

/**
 * Write a launch's prompt row in a state that queues nothing: `held`, `skipped` or
 * `not_delivered`. Only when the launch has none yet, so it is written once per launch whoever
 * asks. True when this call wrote it.
 */
export function insertTaskSkillPrompt(input: {
  taskId: string;
  sessionId: string;
  state: "held" | "skipped" | "not_delivered";
  reason: string | null;
  skills: readonly string[];
  now: number;
}): boolean {
  const r = openDb().prepare(
    `INSERT INTO task_skill_prompts (task_id, session_id, state, reason, skills, turn_id, created_at, delivered_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, NULL)
     ON CONFLICT(task_id, session_id) DO NOTHING`,
  ).run(input.taskId, input.sessionId, input.state, input.reason, JSON.stringify(input.skills), input.now);
  return Number(r.changes) > 0;
}

/**
 * Mark a session's held prompts as answered: called inside the transaction that records its
 * wrap-up answer, so the release they are owed survives a daemon that stops before it runs.
 */
export function markHeldTaskSkillPromptsAnswered(sessionId: string): number {
  return Number(openDb().prepare(`UPDATE task_skill_prompts SET wrapup_answered = 1 WHERE session_id = ? AND state = 'held'`)
    .run(sessionId).changes);
}

/** The sessions with a held prompt whose wrap-up was answered and not yet released. For startup. */
export function listAnsweredHeldTaskSkillPromptSessions(): string[] {
  const rows = openDb().prepare(`SELECT DISTINCT session_id FROM task_skill_prompts WHERE state = 'held' AND wrapup_answered = 1`)
    .all() as unknown as Array<{ session_id: string }>;
  return rows.map((row) => row.session_id);
}

/**
 * Queue a launch's after-work prompt: the outbox row and the prompt row marked `queued`, in ONE
 * transaction, so a crash leaves neither or both and a retry never queues a second turn. A launch
 * with no row yet gets one (`from` null); otherwise only a row still in `from` - `held` behind a
 * wrap-up, or `waiting` after a refusal that could clear - moves. Null when the prompt is no
 * longer owed: a row exists already, or the row has moved on.
 */
export function queueTaskSkillPromptTurn(input: {
  taskId: string;
  sessionId: string;
  noteKey: string;
  turnId: string;
  text: string;
  skills: readonly string[];
  from: "held" | "waiting" | null;
  now: number;
}): PendingTurn | null {
  const d = openDb();
  d.exec("BEGIN IMMEDIATE");
  try {
    const owed = input.from !== null
      ? d.prepare(
        `UPDATE task_skill_prompts SET state = 'queued', reason = NULL, skills = ?, turn_id = ?
           WHERE task_id = ? AND session_id = ? AND state = ?`,
      ).run(JSON.stringify(input.skills), input.turnId, input.taskId, input.sessionId, input.from)
      : d.prepare(
        `INSERT INTO task_skill_prompts (task_id, session_id, state, reason, skills, turn_id, created_at, delivered_at)
           VALUES (?, ?, 'queued', NULL, ?, ?, ?, NULL)
         ON CONFLICT(task_id, session_id) DO NOTHING`,
      ).run(input.taskId, input.sessionId, JSON.stringify(input.skills), input.turnId, input.now);
    if (Number(owed.changes) !== 1 || d.prepare(`SELECT 1 FROM pending_turns WHERE id = ?`).get(input.turnId)) {
      d.exec("ROLLBACK");
      return null;
    }
    const sequence = d
      .prepare(`SELECT COALESCE(MAX(seq), -1) + 1 AS seq FROM pending_turns WHERE note_key = ?`)
      .get(input.noteKey) as unknown as { seq: number };
    d.prepare(
      `INSERT INTO pending_turns
         (id, note_key, seq, text, state, revision, created_at, updated_at, claimed_at, last_error, delivery_mode, deadline_at)
       VALUES (?, ?, ?, ?, 'queued', 0, ?, ?, NULL, NULL, 'after-turn', NULL)`,
    ).run(input.turnId, input.noteKey, sequence.seq, input.text, input.now, input.now);
    const row = d.prepare(`SELECT * FROM pending_turns WHERE id = ?`).get(input.turnId) as unknown as PendingTurnRow;
    d.exec("COMMIT");
    return rowToPendingTurn(row);
  } catch (error) {
    try { d.exec("ROLLBACK"); } catch {}
    throw error;
  }
}

/**
 * Settle a prompt row that is still `from` one of the given states. A final state is written
 * once: a row already delivered, skipped or not delivered is never moved again. True when moved.
 */
export function settleTaskSkillPrompt(input: {
  taskId: string;
  sessionId: string;
  from: readonly TaskSkillPrompt["state"][];
  state: "delivered" | "skipped" | "not_delivered";
  reason: string | null;
  at: number;
}): boolean {
  if (input.from.length === 0) return false;
  const r = openDb().prepare(
    `UPDATE task_skill_prompts SET state = ?, reason = ?, delivered_at = ?
       WHERE task_id = ? AND session_id = ? AND state IN (${input.from.map(() => "?").join(", ")})`,
  ).run(input.state, input.reason, input.state === "delivered" ? input.at : null, input.taskId, input.sessionId, ...input.from);
  return Number(r.changes) > 0;
}

/**
 * Carry a launch's prompt row to its successor session, where the shaping record is re-keyed
 * (`rekeyTaskShaping`): the same conversation continuing is the same launch, so it is not
 * prompted again. A row the successor already holds is from an earlier launch into it, which
 * the record now replaces, so it goes first, with its unclaimed outbox turn.
 */
export function rekeyTaskSkillPrompt(taskId: string, fromSessionId: string, toSessionId: string): boolean {
  if (fromSessionId === toSessionId) return false;
  const d = openDb();
  clearSupersededSkillPrompt(d, taskId, toSessionId);
  const r = d.prepare(`UPDATE task_skill_prompts SET session_id = ? WHERE task_id = ? AND session_id = ?`)
    .run(toSessionId, taskId, fromSessionId);
  return Number(r.changes) > 0;
}

/**
 * Carry a launch to its successor session on resume: the shaping record and the launch's
 * after-work prompt row move together or not at all. Moved apart, a restart between them would
 * leave the record on the successor with no prompt row there, and the same launch could be
 * prompted again. Inside a caller's transaction this is a savepoint, so a failure undoes both
 * moves without undoing the caller's own writes. Returns whether the record moved.
 */
export function rekeyTaskLaunch(taskId: string, fromSessionId: string, toSessionId: string): boolean {
  if (fromSessionId === toSessionId) return false;
  const d = openDb();
  const nested = d.isTransaction;
  d.exec(nested ? "SAVEPOINT rekey_task_launch" : "BEGIN IMMEDIATE");
  try {
    const moved = rekeyTaskShaping(taskId, fromSessionId, toSessionId);
    if (moved) rekeyTaskSkillPrompt(taskId, fromSessionId, toSessionId);
    d.exec(nested ? "RELEASE rekey_task_launch" : "COMMIT");
    return moved;
  } catch (error) {
    try {
      d.exec(nested ? "ROLLBACK TO rekey_task_launch; RELEASE rekey_task_launch" : "ROLLBACK");
    } catch {}
    throw error;
  }
}

/** The stored record and the delivery id its binding carries, for a task that is not in memory. */
export function taskShapingState(taskId: string): Pick<Task, "shaping" | "shapingDelivery"> {
  const row = openDb().prepare(`SELECT shaping, shaping_delivery FROM tasks WHERE id = ?`).get(taskId) as
    { shaping: string | null; shaping_delivery: string | null } | undefined;
  return readTaskShaping(row?.shaping ?? null, row?.shaping_delivery ?? null);
}

/** The stored record alone, for a task that is not in memory. */
export function taskShapingRecord(taskId: string): TaskShaping | null {
  return taskShapingState(taskId).shaping ?? null;
}

/** The section the task's latest shaped launch delivered, when it delivered one. */
export function getTaskShapingText(taskId: string): { text: string; createdAt: number } | null {
  const row = openDb()
    .prepare(`SELECT text, created_at FROM task_shaping_text WHERE task_id = ?`)
    .get(taskId) as { text: string; created_at: number } | undefined;
  return row ? { text: row.text, createdAt: row.created_at } : null;
}

export function listTasks(): Task[] {
  const rows = openDb()
    .prepare(`SELECT * FROM tasks ORDER BY created_at DESC`)
    .all() as unknown as TaskRow[];
  return rowsToTasks(rows);
}

/** Source-linked backlog tasks with no recorded execution, including legacy imports. */
export function listTaskSourceBacklog(sourceId: string): Task[] {
  const rows = openDb().prepare(`SELECT * FROM tasks WHERE source_id = ? AND status = 'backlog'
    AND NOT EXISTS (SELECT 1 FROM task_work_episode_bindings WHERE task_id = tasks.id)
    AND NOT EXISTS (SELECT 1 FROM historical_task_work_episode_bindings WHERE task_id = tasks.id)`)
    .all(sourceId) as unknown as TaskRow[];
  return rowsToTasks(rows);
}

/**
 * Tasks still in flight (backlog/dispatching/running) and hibernated ones, which wait for the
 * operator's Resume - reloaded into the registry on start.
 */
export function loadActiveTasks(): Task[] {
  const rows = openDb()
    .prepare(
      `SELECT * FROM tasks WHERE status IN ('backlog', 'hibernated') OR status IN (${ACTIVE_TASK_STATUSES_SQL})
       ORDER BY created_at ASC`,
    )
    .all() as unknown as TaskRow[];
  return rowsToTasks(rows);
}

/**
 * The most recent terminal tasks (done/failed/cancelled), so the roundup report's
 * "recent outcomes" survives a daemon restart instead of vanishing even though
 * the row is still stored. Bounded so a long-lived history doesn't bloat memory.
 */
export function loadRecentTerminalTasks(limit: number): Task[] {
  const rows = openDb()
    .prepare(
      `SELECT * FROM tasks WHERE status IN ('done','failed','cancelled')
       ORDER BY updated_at DESC LIMIT ?`,
    )
    .all(limit) as unknown as TaskRow[];
  return rowsToTasks(rows);
}

/** Roster retirement belongs to the task row and leaves its configured call sign intact. */
export const taskNameRetirement = {
  read(id: string): string | null {
    const row = openDb().prepare("SELECT retired_call_sign FROM tasks WHERE id = ?").get(id);
    return typeof row?.retired_call_sign === "string" ? row.retired_call_sign : null;
  },
  write(id: string, name: string | null): void {
    openDb().prepare("UPDATE tasks SET retired_call_sign = ? WHERE id = ?").run(name, id);
  },
};

/**
 * Finished tasks with a call sign that stopped at or after `since`, from storage rather than the
 * Registry's 50 most recent finished tasks: the voice roster keeps such a name for 24 hours from
 * when its task stopped (`@server/voice/names.ts`), and a restart reloads only those 50, so it
 * reads the rest of that day's named tasks here without widening the board's cache. Stopped is
 * `completed_at`, or `updated_at` on a row with none, the time the roster counts from.
 */
export function loadFinishedTasksWithCallSign(since: number): Task[] {
  const rows = openDb()
    .prepare(
      `SELECT * FROM tasks WHERE call_sign IS NOT NULL AND status IN ('done','failed','cancelled')
       AND COALESCE(completed_at, updated_at) >= ?`,
    )
    .all(since) as unknown as TaskRow[];
  return rowsToTasks(rows);
}

/**
 * Terminal tasks that still hold resources (a task awaiting reclaim, or a
 * failed-but-alive dispatch). Loaded regardless of the recent cap so their live
 * resources are always reconciled on start rather than orphaned once newer terminal
 * tasks push them past the cap.
 */
export function loadResourceHoldingTerminalTasks(): Task[] {
  const rows = openDb()
    .prepare(
      // The EXISTS clause is the ATTACHED half, and it is not a widening for its own sake.
      // Multi-repo teardown clears each repository's recorded path as that repository's tree
      // is actually released, so a run that released the primary and then failed on a second
      // repository leaves a terminal row with `worktree_path IS NULL` and a real checkout
      // still on disk under `task_repos`. Without this clause that task was not loaded on
      // restart at all: nothing reconciled the survivor, nothing offered to clean it up, and
      // the slot it holds was leaked for as long as the row lived. `taskHasWorktrees` is the
      // same predicate in TypeScript - see `src/shared/task-repos.ts`.
      `SELECT * FROM tasks t
       WHERE t.status IN ('done','failed','cancelled')
         AND (
           t.worktree_path IS NOT NULL
           OR t.home_name IS NOT NULL
           OR EXISTS (
             SELECT 1 FROM task_repos r
             WHERE r.task_id = t.id AND r.worktree_path IS NOT NULL
           )
         )`,
    )
    .all() as unknown as TaskRow[];
  return rowsToTasks(rows);
}

/**
 * Terminal tasks a merged pull request could still complete: `failed` or `cancelled`,
 * carrying a pull request on some work episode of theirs.
 *
 * The same argument as `loadResourceHoldingTerminalTasks` above, about a different kind of
 * loose end. That one keeps a task whose RESOURCES still need reconciling; this one keeps a
 * task whose OUTCOME does. A reclaimed `failed` row holds no worktree, so once fifty newer
 * terminal tasks exist it is not loaded at all - and then nothing polls the pull request it
 * left behind, nothing observes the merge, and it stays a `stopped` blocker over every
 * dependent for work that shipped. `running` and `dispatching` candidates need no query of
 * their own: `loadActiveTasks` already loads every one of them.
 *
 * Both binding tables, because a merge can land on an episode the task rolled past long
 * before anyone looked. `done` is excluded (its outcome is recorded) and so is `backlog`
 * (a rescheduled task is being re-run, so its previous attempt's pull request is not this
 * run's outcome) - the same rule `completableByMerge` states for the harvest itself.
 */
export function loadPrPendingTerminalTasks(): Task[] {
  const rows = openDb()
    .prepare(
      `SELECT * FROM tasks t
       WHERE t.status IN ('failed','cancelled')
         AND EXISTS (
           SELECT 1 FROM task_work_episode_bindings b
           WHERE b.task_id = t.id AND b.pr_url IS NOT NULL
           UNION ALL
           SELECT 1 FROM historical_task_work_episode_bindings h
           WHERE h.task_id = t.id AND h.pr_url IS NOT NULL
         )`,
    )
    .all() as unknown as TaskRow[];
  return rowsToTasks(rows);
}

/**
 * Does this task carry a pull request on any of its work episodes?
 *
 * What `pruneTerminalTasks` asks before dropping a terminal row from memory: a task with an
 * unresolved pull request is one the completion reconciler is still waiting on, so evicting
 * it would silently stop the polling that was going to settle it - undoing the load above
 * on the very next terminal task to arrive.
 */
export function taskHasPrCarryingBinding(taskId: string): boolean {
  const row = openDb()
    .prepare(
      `SELECT 1 AS present FROM task_work_episode_bindings
       WHERE task_id = ? AND pr_url IS NOT NULL
       UNION ALL
       SELECT 1 AS present FROM historical_task_work_episode_bindings
       WHERE task_id = ? AND pr_url IS NOT NULL
       LIMIT 1`,
    )
    .get(taskId, taskId) as { present: number } | undefined;
  return row !== undefined;
}

// ---- task worktree retention: the durable Git-visible activity clock ----
//
// Read the `task_worktree_retention` CREATE TABLE above before touching any of this. Two
// rules, and both are about not fabricating quiet:
//
//  1. A row is only ever written from a SUCCESSFUL observation. An unknown read - Git failed,
//     a path vanished, output was too large to trust - records diagnosis and nothing else. It
//     can never create a row, and it can never move `last_changed_at` or `cleanup_due_at`.
//  2. Every write is guarded by the generation the observation was taken against. A pass that
//     started before a task was re-dispatched cannot land its fingerprint on the replacement.

/** Bytes of diagnosis kept on a ledger row. Long enough to name a cause, short enough to store. */
const RETENTION_ERROR_LIMIT = 500;

/** One retention ledger row, exactly as stored. Internal server state - never the wire. */
export interface TaskWorktreeRetentionRow {
  taskId: string;
  generation: string;
  fingerprint: string;
  lastChangedAt: number;
  unownedSince: number | null;
  observedAt: number;
  cleanupDueAt: number;
  cleanupState: string;
  claimToken: string | null;
  claimedAt: number | null;
  lastAttemptAt: number | null;
  retryAt: number | null;
  lastError: string | null;
  updatedAt: number;
}

interface TaskWorktreeRetentionDbRow {
  task_id: string;
  generation: string;
  fingerprint: string;
  last_changed_at: number;
  observed_at: number;
  cleanup_due_at: number;
  retention_ms: number;
  unowned_since: number | null;
  cleanup_state: string;
  claim_token: string | null;
  claimed_at: number | null;
  last_attempt_at: number | null;
  retry_at: number | null;
  last_error: string | null;
  updated_at: number;
}

function toRetentionRow(row: TaskWorktreeRetentionDbRow): TaskWorktreeRetentionRow {
  return {
    taskId: row.task_id,
    generation: row.generation,
    fingerprint: row.fingerprint,
    lastChangedAt: row.last_changed_at,
    unownedSince: row.unowned_since,
    observedAt: row.observed_at,
    cleanupDueAt: row.cleanup_due_at,
    cleanupState: row.cleanup_state,
    claimToken: row.claim_token,
    claimedAt: row.claimed_at,
    lastAttemptAt: row.last_attempt_at,
    retryAt: row.retry_at,
    lastError: row.last_error,
    updatedAt: row.updated_at,
  };
}

export function getTaskWorktreeRetention(taskId: string): TaskWorktreeRetentionRow | null {
  const row = openDb()
    .prepare(`SELECT * FROM task_worktree_retention WHERE task_id = ?`)
    .get(taskId) as unknown as TaskWorktreeRetentionDbRow | undefined;
  return row ? toRetentionRow(row) : null;
}

/** Every ledger row, one query. The observer's whole-table view for diagnosis and pruning. */
export function listTaskWorktreeRetention(): TaskWorktreeRetentionRow[] {
  const rows = openDb()
    .prepare(`SELECT * FROM task_worktree_retention ORDER BY cleanup_due_at ASC`)
    .all() as unknown as TaskWorktreeRetentionDbRow[];
  return rows.map(toRetentionRow);
}

/**
 * Rows whose deadline has arrived - Phase 2's work queue, and Phase 1's proof that the clock
 * it persists is readable in the shape the next phase needs.
 *
 * Nothing in this phase acts on the result. It is exported and tested now so that activating
 * cleanup adds a consumer rather than a second query with a subtly different predicate.
 */
export function listDueTaskWorktreeRetention(now: number): TaskWorktreeRetentionRow[] {
  const rows = openDb()
    .prepare(
      `SELECT * FROM task_worktree_retention
       WHERE cleanup_due_at > 0 AND cleanup_due_at <= ? AND (retry_at IS NULL OR retry_at <= ?)
       ORDER BY cleanup_due_at ASC`,
    )
    .all(now, now) as unknown as TaskWorktreeRetentionDbRow[];
  return rows.map(toRetentionRow);
}

/**
 * Ledger rows that no longer describe anything: the task was deleted out from under them, it
 * is no longer terminal (a reschedule put it back in the backlog), or it holds nothing this
 * cleanup is responsible for releasing.
 *
 * That last clause is `taskHoldsCleanupResources`, not `taskHasWorktrees`: a row whose cleanup
 * released the final checkout and then failed on the terminal home still describes something,
 * and pruning it would silently drop the retry that finishes the job.
 *
 * One query rather than a row-per-task probe, and answered from SQLite rather than from the
 * registry's in-memory map on purpose - the map is bounded and evicts, so "the registry does
 * not have it" is not proof a task is gone, and deleting a live task's clock would silently
 * hand it a fresh 30-day grace period.
 *
 * The worktree half mirrors `taskHasWorktrees`: primary path, or any attached row's.
 */
export function listOrphanedTaskWorktreeRetentionIds(): string[] {
  const rows = openDb()
    .prepare(
      `SELECT l.task_id AS task_id FROM task_worktree_retention l
       LEFT JOIN tasks t ON t.id = l.task_id
       WHERE t.id IS NULL
          OR t.status NOT IN ('done','failed','cancelled')
          OR (
            t.worktree_path IS NULL
            AND t.home_name IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM task_repos r
              WHERE r.task_id = t.id AND r.worktree_path IS NOT NULL
            )
          )`,
    )
    .all() as unknown as Array<{ task_id: string }>;
  return rows.map((r) => r.task_id);
}

export function deleteTaskWorktreeRetention(taskId: string): void {
  openDb().prepare(`DELETE FROM task_worktree_retention WHERE task_id = ?`).run(taskId);
}

/** A tracked user or an unverified first observation invalidates the clock and any claim. */
export function holdTaskWorktreeRetention(taskId: string, reason: string, now: number, expectedGeneration?: string): void {
  const task = getTask(taskId);
  if (!task || !isRetentionRetryable(task)) return;
  const generation = taskResourceGeneration(task);
  if (expectedGeneration && generation !== expectedGeneration) return;
  const error = reason.slice(0, RETENTION_ERROR_LIMIT);
  openDb().prepare(`
    INSERT INTO task_worktree_retention
      (task_id, generation, fingerprint, last_changed_at, observed_at, cleanup_due_at,
       cleanup_state, last_error, updated_at)
    VALUES (?, ?, '', ?, 0, 0, 'observing', ?, ?)
    ON CONFLICT(task_id) DO UPDATE SET
      generation = excluded.generation, unowned_since = NULL, cleanup_due_at = 0, cleanup_state = 'observing',
      claim_token = NULL, claimed_at = NULL, retry_at = NULL, last_attempt_at = NULL,
      last_error = excluded.last_error, updated_at = excluded.updated_at
    WHERE generation <> excluded.generation OR unowned_since IS NOT NULL OR cleanup_due_at <> 0
       OR last_error IS NOT excluded.last_error
  `).run(taskId, generation, now, error, now);
}

/** What one observation did to the ledger. Returned so a caller can log or assert it. */
export type RetentionObservationOutcome =
  /** No row existed for this generation: the conservative full window starts NOW. */
  | "seeded"
  /** A row existed for a DIFFERENT generation: it described other resources, so it is replaced
   *  and the conservative full window starts now for the current ones. */
  | "replaced"
  /** Same generation, different fingerprint: Git-visible work happened, so the clock resets. */
  | "changed"
  /**
   * A different generation on a row a failed cleanup left in `retry`: the resources SHRANK
   * under that cleanup, so the row adopts them and keeps its already-expired deadline.
   */
  | "retry-adopted"
  /** Same generation, same fingerprint: only `observed_at` moves. */
  | "unchanged"
  /** An unknown read against an existing matching row: diagnosis recorded, clock untouched. */
  | "unknown-recorded"
  /** An unknown read with no matching row to annotate: nothing is written at all. */
  | "unknown-skipped"
  /**
   * The task no longer owns the resources this observation was taken against, as re-derived
   * INSIDE the write transaction. Nothing is written - see the note on the guard below.
   */
  | "generation-moved";

export interface RetentionObservationInput {
  taskId: string;
  /** `taskResourceGeneration(task)` for the task as it was read for this observation. */
  generation: string;
  /** The aggregate fingerprint, or null when the probe could not produce a trustworthy one. */
  fingerprint: string | null;
  /** Bounded diagnosis for an unknown read. Ignored when `fingerprint` is present. */
  reason?: string | null;
  now: number;
  /** How long a quiet tree is kept. Passed in so policy lives with the observer, not here. */
  retentionMs: number;
  /** This observation followed a verified absence of checkout users. */
  verifyDeparture?: boolean;
}

/**
 * Apply one observation to the ledger, atomically.
 *
 * The four success transitions and the two unknown ones are here in one transaction rather
 * than as six exported writers because they are decided by a COMPARISON with the row that is
 * already there - split across calls, a concurrent pass could read "no row" and then insert
 * over a row another pass had just seeded, handing a tree a second full grace period.
 *
 * Nothing here can move a cleanup claim. `cleanup_state`, `claim_token` and `claimed_at` are
 * written only as the inert defaults a new or replaced row carries; an existing row's claim
 * columns are left exactly as found. That is Phase 1's zero-cleanup boundary expressed in the
 * one place that could otherwise cross it.
 *
 * The caller's generation is re-derived HERE, from the task as it stands inside this
 * transaction, and a mismatch writes nothing. That is deliberately a second check: the observer
 * already re-read the task before calling, but that check protects the write only for as long
 * as nothing can run between the two - which is true today (both calls are synchronous, and the
 * daemon is the only writer) and is exactly the kind of invariant that a later refactor
 * silently repeals. A stale fingerprint landing on a re-dispatched task hands a brand new
 * checkout an age it never lived, and the phase that consumes this ledger deletes on that age,
 * so the guard belongs where the write happens rather than where the caller last looked.
 */
export function recordTaskWorktreeObservation(
  input: RetentionObservationInput,
): { outcome: RetentionObservationOutcome; row: TaskWorktreeRetentionRow | null } {
  const d = openDb();
  const { taskId, generation, fingerprint, now, retentionMs } = input;
  const error = input.reason ? input.reason.slice(0, RETENTION_ERROR_LIMIT) : null;
  d.exec("BEGIN IMMEDIATE");
  try {
    const existing = d
      .prepare(`SELECT * FROM task_worktree_retention WHERE task_id = ?`)
      .get(taskId) as unknown as TaskWorktreeRetentionDbRow | undefined;

    // Does the task STILL own what this observation describes? Asked of the row as it is right
    // now, under the same transaction that is about to write, so no interleaving between the
    // question and the answer is possible regardless of what the caller did or did not check.
    // A task that vanished, went non-terminal, released its last checkout, or was re-dispatched
    // all land here, and all of them write nothing at all.
    const current = getTask(taskId);
    if (
      !current
      || !isRetentionCandidate(current)
      || taskResourceGeneration(current) !== generation
    ) {
      d.exec("COMMIT");
      return { outcome: "generation-moved", row: existing ? toRetentionRow(existing) : null };
    }

    if (fingerprint === null) {
      // An unreadable tree is not a quiet tree. Record why, move nothing, and - when there is
      // no row for this generation - write nothing at all, because a row invented from a
      // failed read would be a deadline derived from an observation that never happened.
      if (!existing || existing.generation !== generation) {
        d.exec("COMMIT");
        return { outcome: "unknown-skipped", row: existing ? toRetentionRow(existing) : null };
      }
      d.prepare(
        `UPDATE task_worktree_retention SET last_error = ?, updated_at = ? WHERE task_id = ?`,
      ).run(error, now, taskId);
      const row = d
        .prepare(`SELECT * FROM task_worktree_retention WHERE task_id = ?`)
        .get(taskId) as unknown as TaskWorktreeRetentionDbRow;
      d.exec("COMMIT");
      return { outcome: "unknown-recorded", row: toRetentionRow(row) };
    }

    let outcome: RetentionObservationOutcome;
    if (!existing) outcome = "seeded";
    else if (input.verifyDeparture && existing.unowned_since === null) outcome = "replaced";
    else if (existing.generation !== generation) {
      // A generation change on a row that is already in RETRY is not an external replacement,
      // and treating it as one is the bug this branch exists to prevent. A row only reaches
      // `retry` because a cleanup that was already DUE ran on this task and did not finish, and
      // the shapes that shrink a task's resources from there - a partial provider release, a
      // terminal home stopped before an archive refused - are that cleanup's own doing. A
      // re-dispatch cannot land here at all: it puts the task back in the backlog, and a
      // non-terminal task's row is pruned before any of this. So the survivor ADOPTS: new
      // generation, new fingerprint, same activity boundary, same deadline. It was 30 days
      // quiet before the failed attempt and it does not earn another month by surviving one.
      outcome = !input.verifyDeparture && existing.cleanup_state === "retry" ? "retry-adopted" : "replaced";
    } else if (existing.fingerprint !== fingerprint) outcome = "changed";
    else outcome = "unchanged";

    if (outcome === "retry-adopted") {
      d.prepare(
        `UPDATE task_worktree_retention
         SET generation = ?, fingerprint = ?, observed_at = ?, updated_at = ?
         WHERE task_id = ?`,
      ).run(generation, fingerprint, now, now, taskId);
    } else if (outcome === "unchanged") {
      d.prepare(
        `UPDATE task_worktree_retention
         SET observed_at = ?, last_error = CASE WHEN cleanup_state = 'retry' THEN last_error END,
             updated_at = ?
         WHERE task_id = ?`,
      ).run(now, now, taskId);
    } else if (outcome === "changed") {
      // Changed work outranks every cleanup state there is. A row that was mid-retry after a
      // failed automatic reclaim, or one a claim is sitting on right now, goes back to plain
      // observing with a full new window: somebody edited that checkout, so the tree is not
      // stale any more and the backoff schedule its previous quiet earned no longer describes
      // anything. Clearing `claim_token` here is also what makes an in-flight attempt's own
      // later transition a no-op - every one of them requires the token it no longer holds -
      // so a cleanup that was already running cannot finish against work that arrived under it.
      d.prepare(
        `UPDATE task_worktree_retention
         SET fingerprint = ?, last_changed_at = ?, observed_at = ?, cleanup_due_at = ?,
             cleanup_state = 'observing', claim_token = NULL, claimed_at = NULL, retry_at = NULL,
             last_error = NULL, updated_at = ?
         WHERE task_id = ?`,
      ).run(fingerprint, now, now, now + retentionMs, now, taskId);
    } else {
      // Seed and replace are the same write: a generation nobody has successfully observed
      // before starts its window now, whether or not some other generation's row was sitting
      // in its place. REPLACE rather than UPDATE so the claim columns of the row being
      // superseded cannot survive onto resources they were never claimed against.
      d.prepare(
        `INSERT OR REPLACE INTO task_worktree_retention
           (task_id, generation, fingerprint, last_changed_at, observed_at, cleanup_due_at,
            cleanup_state, claim_token, claimed_at, last_attempt_at, retry_at, last_error,
            updated_at, unowned_since)
         VALUES (?, ?, ?, ?, ?, ?, 'observing', NULL, NULL, NULL, NULL, NULL, ?, ?)`,
      ).run(taskId, generation, fingerprint, now, now, now + retentionMs, now, input.verifyDeparture ? now : null);
    }
    // Rebase only after a successful probe, and never change a claimed deadline. Store the
    // applied window separately: a grace-clamped deadline cannot tell us which policy made it.
    // Starting the shortening grace at observation is conservative (at least six hours after
    // saving), survives restart, and cannot slide forward again on each unchanged pass.
    if (!existing || existing.cleanup_state !== "claimed" || outcome === "changed" || outcome === "replaced") {
      const fresh = outcome === "seeded" || outcome === "changed" || outcome === "replaced";
      const windowChanged = existing && existing.retention_ms !== retentionMs;
      if (fresh || windowChanged) {
        const cutoff = fresh ? worktreeRetentionCutoff(now, null, retentionMs)
          : worktreeRetentionCutoff(existing!.last_changed_at, existing!.unowned_since, retentionMs);
        const due = fresh ? cutoff
          : retentionMs < existing!.retention_ms
            ? Math.max(cutoff, now + RETENTION_OBSERVE_INTERVAL_MS)
            : Math.max(cutoff, existing!.cleanup_due_at);
        d.prepare(`UPDATE task_worktree_retention SET cleanup_due_at = ?, retention_ms = ? WHERE task_id = ?`)
          .run(due, retentionMs, taskId);
      }
    }
    if (input.verifyDeparture) {
      d.prepare(`DELETE FROM task_worktree_returns WHERE task_id = ?`).run(taskId);
    }
    const row = d
      .prepare(`SELECT * FROM task_worktree_retention WHERE task_id = ?`)
      .get(taskId) as unknown as TaskWorktreeRetentionDbRow;
    d.exec("COMMIT");
    return { outcome, row: toRetentionRow(row) };
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
}

// ---- task worktree retention: the cleanup claim state machine (Phase 2) ----
//
// Everything above records WHEN a terminal task's checkouts last changed. Everything below
// decides who is allowed to act on that, and it is the half that deletes work.
//
// One rule holds all of it together: **the ledger row is the authority, and every transition
// is a compare-and-swap against it inside a transaction.** The daemon also holds an in-memory
// reservation in `TaskManager` (see `reserveTaskCleanup`), and that is not redundant with
// this - the reservation closes overlap between two in-process callers within one daemon
// life, and the row closes overlap across a restart, where the previous daemon's reservation
// no longer exists but its claim is still written down.
//
// The claim states, and there are only three:
//
//   observing - the ordinary resting state. The clock runs, nobody is touching the trees.
//   claimed   - one cleanup attempt owns this task's resources right now. Its `claim_token`
//               is a value only that attempt holds, so a stale attempt from before a restart
//               cannot finish someone else's work.
//   retry     - a due attempt ran and did not fully release. The activity boundary is
//               PRESERVED (this was already due; a failed cleanup is not new user activity),
//               and `retry_at` holds it off with exponential backoff.
//
// A changed fingerprint always wins over any of them - see `recordTaskWorktreeObservation`,
// which clears claim and retry state when it sees real work. Somebody edited that tree; it
// gets a full new window, not the retry schedule its previous quiet earned.

/** The three cleanup states a ledger row can rest in. Persisted verbatim in `cleanup_state`. */
export type RetentionCleanupState = "observing" | "claimed" | "retry";

/** Why a claim attempt was refused. Never surfaced to a browser - internal diagnosis only. */
export type RetentionClaimRefusal =
  /** No ledger row: nothing has successfully observed these resources yet. */
  | "no-row"
  /** The task vanished, went non-terminal, or released its last checkout. */
  | "not-a-candidate"
  /** The task no longer owns what the caller observed, or the row describes other resources. */
  | "generation-moved"
  /** Git-visible work landed since the caller's probe. The clock restarts, not the cleanup. */
  | "activity-changed"
  /** The deadline has not arrived, or backoff has not elapsed. */
  | "not-due"
  /** Another attempt already holds this row. */
  | "already-claimed";

export interface RetentionClaimInput {
  taskId: string;
  /** The generation the caller just proved, from a re-read of the task. */
  generation: string;
  /** The fingerprint from the caller's FRESH probe. Must equal the row's, or no claim. */
  fingerprint: string;
  /** A value only this attempt holds. Every later transition must present it. */
  token: string;
  now: number;
  requireDeparture?: boolean;
  /**
   * Claim before `cleanup_due_at`, for a task the caller just proved safe to return early. It
   * waives only the deadline: the fingerprint, the generation, the retry delay and a verified
   * departure are all still required, and a held row (`cleanup_due_at = 0`) is still refused.
   */
  early?: boolean;
}

/** A previously queued job may carry an older task binding for a path now held by an episode. */
export function managedCheckoutHeld(task: Task, paths: readonly string[] = []): boolean {
  const reserved = openDb().prepare("SELECT 1 FROM managed_episode_checkouts WHERE path=?");
  return paths.some(path => !!reserved.get(path)) || taskRepoRefs(task).some(ref => !!ref.worktreePath && !!reserved.get(ref.worktreePath));
}

/**
 * Take exclusive durable ownership of one task's cleanup, or say exactly why not.
 *
 * The fingerprint equality check is the load-bearing one and it is why this takes a
 * fingerprint at all rather than reading the row's. The caller must have probed the trees
 * moments ago; if what it saw differs from what the ledger's deadline was granted against,
 * somebody worked in that checkout after the last observation and the row is about to be
 * reset by the ordinary observation path. Claiming anyway would delete work that arrived
 * between the last pass and this one - the exact window the 30-day rule exists to protect.
 *
 * An `unknown` probe cannot reach here at all: it has no digest to present, and there is
 * deliberately no overload that lets a caller claim without one. "We could not read the tree"
 * is never permission to remove it.
 */
export function claimTaskWorktreeCleanup(
  input: RetentionClaimInput,
): { claimed: true; row: TaskWorktreeRetentionRow } | { claimed: false; refusal: RetentionClaimRefusal } {
  const d = openDb();
  const { taskId, generation, fingerprint, token, now } = input;
  d.exec("BEGIN IMMEDIATE");
  try {
    const refuse = (refusal: RetentionClaimRefusal) => {
      d.exec("COMMIT");
      return { claimed: false as const, refusal };
    };
    const existing = d
      .prepare(`SELECT * FROM task_worktree_retention WHERE task_id = ?`)
      .get(taskId) as unknown as TaskWorktreeRetentionDbRow | undefined;
    if (!existing) return refuse("no-row");
    // Re-derived here rather than trusted from the caller, for `recordTaskWorktreeObservation`'s
    // reason: the comparison that authorizes a destructive act belongs in the transaction that
    // writes, not in whatever the caller last looked at.
    // The KEEPING rule, not the seeding one: a row whose cleanup released the last checkout
    // and then failed on the terminal home is still this row's unfinished job, and judging it
    // by `isRetentionCandidate` here would refuse every attempt that could finish it.
    const current = getTask(taskId);
    if (!current || !isRetentionRetryable(current)) return refuse("not-a-candidate");
    if (managedCheckoutHeld(current)) return refuse("not-a-candidate");
    if (taskResourceGeneration(current) !== generation) return refuse("generation-moved");
    if (existing.generation !== generation) return refuse("generation-moved");
    if (existing.fingerprint !== fingerprint) return refuse("activity-changed");
    if (
      existing.cleanup_due_at === 0
      || (existing.cleanup_due_at > now && !input.early)
      || ((input.requireDeparture || input.early) && existing.unowned_since === null)
    ) {
      return refuse("not-due");
    }
    if (existing.retry_at !== null && existing.retry_at > now) return refuse("not-due");
    if (existing.cleanup_state === "claimed") return refuse("already-claimed");
    d.prepare(
      `UPDATE task_worktree_retention
       SET cleanup_state = 'claimed', claim_token = ?, claimed_at = ?, last_attempt_at = ?,
           updated_at = ?
       WHERE task_id = ?`,
    ).run(token, now, now, now, taskId);
    const row = d
      .prepare(`SELECT * FROM task_worktree_retention WHERE task_id = ?`)
      .get(taskId) as unknown as TaskWorktreeRetentionDbRow;
    d.exec("COMMIT");
    return { claimed: true, row: toRetentionRow(row) };
  } catch (err) {
    if (d.isTransaction) d.exec("ROLLBACK");
    throw err;
  }
}

/**
 * The claim is finished and the task holds no checkout: drop the clock.
 *
 * The "holds no checkout" half is re-derived here rather than taken on the caller's word,
 * because deleting the row is what grants a FULL FRESH 30-day window to whatever is observed
 * next. A row deleted while a tree was still standing would silently restart that tree's
 * clock - the one failure mode where a bug in cleanup makes the product forget instead of
 * making it retry.
 */
export function completeTaskWorktreeCleanup(
  taskId: string,
  token: string,
): { kind: "deleted" | "still-held" | "not-claimed" } {
  const d = openDb();
  d.exec("BEGIN IMMEDIATE");
  try {
    const existing = d
      .prepare(`SELECT * FROM task_worktree_retention WHERE task_id = ?`)
      .get(taskId) as unknown as TaskWorktreeRetentionDbRow | undefined;
    if (!existing || existing.claim_token !== token) {
      d.exec("COMMIT");
      return { kind: "not-claimed" };
    }
    // Deleted only when there is genuinely nothing left for this cleanup to release. A
    // teardown that handed back the last checkout and then failed on the terminal home has not
    // finished, and deleting here would take the retry mechanism away while a live resource is
    // still recorded - so that row is reported as still held and defers instead.
    const current = getTask(taskId);
    if (current && taskHoldsCleanupResources(current)) {
      d.exec("COMMIT");
      return { kind: "still-held" };
    }
    d.prepare(`DELETE FROM task_worktree_retention WHERE task_id = ?`).run(taskId);
    d.exec("COMMIT");
    return { kind: "deleted" };
  } catch (err) {
    if (d.isTransaction) d.exec("ROLLBACK");
    throw err;
  }
}

export interface RetentionDeferInput {
  taskId: string;
  token: string;
  now: number;
  /** When this task may be attempted again. Exponential, capped - the service owns the curve. */
  retryAt: number;
  /** Bounded internal classification. Never a raw provider exception - see `last_error`. */
  error: string | null;
  /**
   * The generation of the resources STILL STANDING, when this attempt itself shrank the set.
   *
   * A partial release, or a quiescence that stopped a terminal home before a provider refused,
   * both leave the task owning less than the claim was taken against. That is this cleanup's
   * own mutation and not new user activity, so the row adopts it and KEEPS its due boundary:
   * the remaining tree was already 30 days quiet and does not earn another month by having
   * been half-released. Omit when nothing moved.
   */
  generation?: string;
  /** The aggregate fingerprint of what remains, alongside `generation`. */
  fingerprint?: string;
}

/**
 * The attempt did not fully release: keep every fact, keep the due boundary, back off.
 *
 * `last_changed_at` and `cleanup_due_at` are deliberately untouched in every branch. The tree
 * is past its deadline and stays past it; a provider refusal, an unreadable final probe, or an
 * archive that would not settle are all reasons to try again later, never reasons to hand the
 * checkout another 30 days of life.
 */
export function deferTaskWorktreeCleanup(
  input: RetentionDeferInput,
): { deferred: boolean; row: TaskWorktreeRetentionRow | null } {
  const d = openDb();
  const { taskId, token, now, retryAt } = input;
  const error = input.error ? input.error.slice(0, RETENTION_ERROR_LIMIT) : null;
  d.exec("BEGIN IMMEDIATE");
  try {
    const existing = d
      .prepare(`SELECT * FROM task_worktree_retention WHERE task_id = ?`)
      .get(taskId) as unknown as TaskWorktreeRetentionDbRow | undefined;
    if (!existing || existing.claim_token !== token) {
      d.exec("COMMIT");
      return { deferred: false, row: existing ? toRetentionRow(existing) : null };
    }
    if (input.generation !== undefined && input.fingerprint !== undefined) {
      d.prepare(
        `UPDATE task_worktree_retention
         SET generation = ?, fingerprint = ?, cleanup_state = 'retry', claim_token = NULL,
             claimed_at = NULL, retry_at = ?, last_error = ?, updated_at = ?
         WHERE task_id = ? AND claim_token = ?`,
      ).run(input.generation, input.fingerprint, retryAt, error, now, taskId, token);
    } else {
      d.prepare(
        `UPDATE task_worktree_retention
         SET cleanup_state = 'retry', claim_token = NULL, claimed_at = NULL, retry_at = ?,
             last_error = ?, updated_at = ?
         WHERE task_id = ? AND claim_token = ?`,
      ).run(retryAt, error, now, taskId, token);
    }
    const row = d
      .prepare(`SELECT * FROM task_worktree_retention WHERE task_id = ?`)
      .get(taskId) as unknown as TaskWorktreeRetentionDbRow;
    d.exec("COMMIT");
    return { deferred: true, row: toRetentionRow(row) };
  } catch (err) {
    if (d.isTransaction) d.exec("ROLLBACK");
    throw err;
  }
}

/**
 * Let go without acting and without penalty: the world moved on under this claim.
 *
 * Used for the two outcomes that are not failures at all - a fresh probe found Git-visible
 * work, or the task was re-dispatched/rescheduled/replaced while the attempt was in flight.
 * Both hand the row straight back to ordinary observation, which is what then writes the
 * correct new window from a real observation rather than from this attempt's guess.
 */
export function releaseTaskWorktreeCleanupClaim(taskId: string, token: string, now: number): boolean {
  const changes = openDb()
    .prepare(
      `UPDATE task_worktree_retention
       SET cleanup_state = 'observing', claim_token = NULL, claimed_at = NULL, retry_at = NULL,
           updated_at = ?
       WHERE task_id = ? AND claim_token = ?`,
    )
    .run(now, taskId, token).changes;
  return Number(changes) > 0;
}

/**
 * Reopen claims held by a daemon that is no longer running.
 *
 * Called once at startup, before the observer's first pass. A `claimed` row at that moment
 * cannot belong to anyone: this process has just started and holds no claims, so the token on
 * it was minted by a daemon that died mid-attempt. It becomes retryable rather than
 * immediately claimable, because a crash during provider teardown is genuinely ambiguous -
 * the tree may be half-removed, the lease may or may not have been returned - and the retry
 * runs AFTER startup reconciliation has re-established what the task actually still owns.
 *
 * The deadline is untouched. The tree was due before the crash and is still due.
 *
 * `last_attempt_at` moves to now alongside `retry_at`, which resets the retry SCHEDULE to its
 * base. Those two columns are the endpoints `nextRetryDelayMs` measures the last interval
 * between, and leaving the crashed claim's timestamp in place would make the length of the
 * outage read as the length of the last backoff - so a daemon that was off for a day would
 * come back and immediately grant the maximum delay. An interrupted attempt is not a refusal,
 * and it should not inherit a backoff it never earned.
 */
export function recoverAbandonedTaskWorktreeCleanups(now: number): number {
  const changes = openDb()
    .prepare(
      `UPDATE task_worktree_retention
       SET cleanup_state = 'retry', claim_token = NULL, claimed_at = NULL, retry_at = ?,
           last_attempt_at = ?,
           last_error = 'cleanup was interrupted by a daemon restart', updated_at = ?
       WHERE cleanup_state = 'claimed'`,
    )
    .run(now, now, now).changes;
  return Number(changes);
}

interface TaskRetentionSettlement {
  /** Exact old aggregate and its surviving components during partial slot removal. */
  fingerprintProjection?: { before: string; after: string };
  /** The post-settlement task to persist, exactly as the caller wants it written. */
  settled: Task;
  /** The status the caller froze before probing. Not in the generation, so checked here. */
  expectedStatus: TaskStatus;
  /** `taskResourceGeneration` of the frozen pre-settlement task. */
  expectedGeneration: string;
  now: number;
}

/**
 * Settle a task whose agent restart proved gone, and carry its retention clock across, in ONE
 * transaction.
 *
 * This exists because of a collision between two correct designs. The resource generation
 * includes the bound session id, terminal home and terminal resource - it has to, because
 * cleanup can clear all three, and a generation blind to them would survive a mutation that
 * changed what cleanup would do. But restart reconciliation ALSO clears the session binding,
 * for the unrelated reason that the session is provably dead. Left alone, that write moves the
 * generation, the next observation calls the row "replaced", and a checkout 29 days into its
 * window silently receives a fresh 30. Every restart would push the deadline out, and a daemon
 * restarted weekly would never reclaim anything at all.
 *
 * So the settlement adopts the row instead: exact pre-settlement generation in, computed
 * post-settlement generation out, and `fingerprint`, `last_changed_at`, `cleanup_due_at` and
 * `retry_at` all preserved untouched. Nothing else about the row moves, and claim recovery
 * stays the only thing that transitions claim state.
 *
 * One transaction rather than two writes, because the crash window between them is exactly the
 * bug: a settled task on disk with the pre-settlement generation still on its row would be
 * read by the next observation as an external replacement, which is the outcome this function
 * exists to prevent.
 *
 * Three refusals, all of which write nothing:
 *
 *  - the task is gone, or no longer matches the frozen pre-settlement status and generation.
 *    Something else moved it while the terminal probe was in flight; the caller re-reads.
 *  - there is no row at all. That is not a failure: the settlement commits, and the first
 *    successful observation of the settled resources grants the conservative full period. It
 *    is reported as `adopted: false` so a caller can say which happened.
 *  - the row belongs to a different generation than the one being settled from. It describes
 *    resources this task does not own, so ordinary observation replaces it under the normal
 *    external-generation rule rather than having this settlement adopt someone else's clock.
 */
export function settleTaskWithRetentionAdoption(input: TaskRetentionSettlement) {
  const { applied, adopted, displaced } = inTransaction(() =>
    applyTaskSettlementInTransaction(openDb(), input));
  return { committed: applied, adopted, displaced };
}

/** Apply the handoff under the caller's write transaction. Publish only after its commit. */
export function applyTaskSettlementInTransaction(d: DatabaseSync, input: TaskRetentionSettlement): {
  applied: boolean; adopted: boolean; displaced: readonly string[];
} {
  if (!d.isTransaction || d !== openDb()) throw new Error("task settlement requires the active daemon transaction");
  const { settled, expectedStatus, expectedGeneration, now } = input;
  const current = getTask(settled.id);
  if (
    !current
    || current.status !== expectedStatus
    || taskResourceGeneration(current) !== expectedGeneration
  ) {
    return { applied: false, adopted: false, displaced: [] };
  }
  const existing = d
    .prepare(`SELECT * FROM task_worktree_retention WHERE task_id = ?`)
    .get(settled.id) as unknown as TaskWorktreeRetentionDbRow | undefined;
  if (input.fingerprintProjection && existing && existing.fingerprint !== input.fingerprintProjection.before) {
    return { applied: false, adopted: false, displaced: [] };
  }
  // `upsertTask` joins this transaction rather than opening its own - see its
  // `ownsTransaction` guard - which is what makes the pair atomic.
  const displaced = upsertTask(settled);
  const after = taskResourceGeneration(settled);
  let adopted = false;
  if (existing && existing.generation === expectedGeneration) {
    adopted = true;
    if (after !== expectedGeneration) {
      d.prepare(
        `UPDATE task_worktree_retention SET generation = ?, fingerprint = ?, updated_at = ?
         WHERE task_id = ? AND generation = ?`,
      ).run(after, input.fingerprintProjection?.after ?? existing.fingerprint, now, settled.id, expectedGeneration);
    }
  }
  return { applied: true, adopted, displaced };
}

// ---- closing a concluded recurring mission's agent session ----
//
// Read the `task_session_closures` CREATE TABLE above before touching any of this. Two rules
// hold the whole thing together: a row is cleared only by an OBSERVED absence, and nothing
// here ever extends a deadline that was already granted.

export interface TaskSessionClosureRow {
  taskId: string;
  sessionId: string;
  requestedAt: number;
  deadlineAt: number;
  attempts: number;
  retiredAt: number | null;
  lastError: string | null;
  updatedAt: number;
}

interface TaskSessionClosureDbRow {
  task_id: string;
  session_id: string;
  requested_at: number;
  deadline_at: number;
  attempts: number;
  retired_at: number | null;
  last_error: string | null;
  updated_at: number;
}

function rowToTaskSessionClosure(r: TaskSessionClosureDbRow): TaskSessionClosureRow {
  return {
    taskId: r.task_id,
    sessionId: r.session_id,
    requestedAt: r.requested_at,
    deadlineAt: r.deadline_at,
    attempts: r.attempts,
    retiredAt: r.retired_at,
    lastError: r.last_error,
    updatedAt: r.updated_at,
  };
}

/**
 * Record that this task's agent session is owed a closure, and answer the row that now holds.
 *
 * Idempotent, and deliberately NOT a plain replace. Re-recording the SAME session keeps the
 * deadline, the attempt count and the last failure it already had: the guarantee is measured
 * from the completion the operator can see, so a second signal about the same closure must not
 * quietly buy another four minutes. A row naming a DIFFERENT session is a different closure -
 * the previous agent went away and a new one took the task - and starts clean.
 */
export function openTaskSessionClosure(
  taskId: string,
  sessionId: string,
  requestedAt: number,
  deadlineAt: number,
): TaskSessionClosureRow {
  const d = openDb();
  d.prepare(
    `INSERT INTO task_session_closures
       (task_id, session_id, requested_at, deadline_at, attempts, last_error, updated_at)
     VALUES (?, ?, ?, ?, 0, NULL, ?)
     ON CONFLICT(task_id) DO UPDATE SET
       session_id   = excluded.session_id,
       requested_at = CASE WHEN task_session_closures.session_id = excluded.session_id
                           THEN task_session_closures.requested_at ELSE excluded.requested_at END,
       deadline_at  = CASE WHEN task_session_closures.session_id = excluded.session_id
                           THEN task_session_closures.deadline_at ELSE excluded.deadline_at END,
       attempts     = CASE WHEN task_session_closures.session_id = excluded.session_id
                           THEN task_session_closures.attempts ELSE 0 END,
       retired_at   = CASE WHEN task_session_closures.session_id = excluded.session_id
                           THEN task_session_closures.retired_at ELSE NULL END,
       last_error   = CASE WHEN task_session_closures.session_id = excluded.session_id
                           THEN task_session_closures.last_error ELSE NULL END,
       updated_at   = excluded.updated_at`,
  ).run(taskId, sessionId, requestedAt, deadlineAt, requestedAt);
  return getTaskSessionClosure(taskId)!;
}

/**
 * Persist a completed task, its worktree-return obligation and optional session closure
 * in ONE transaction. An existing done row alone never authorizes worktree return.
 *
 * The ordering problem this removes. The completion and the closure used to be two writes -
 * the task row, then the ledger from the completion's callback - and a daemon that died
 * between them left a durable `done` task with no record that anything was owed. That is the
 * one interruption restart recovery cannot repair, because the surviving session is then
 * indistinguishable from any other live agent: the task is terminal, so no sweep revisits it,
 * and the ledger the closure sweep reads is empty. The mission's agent would run on for ever,
 * which is the exact failure this whole path exists to end.
 *
 * So they commit together or not at all, exactly as `settleTaskWithRetentionAdoption` commits
 * a settlement and its retention adoption. `upsertTask` joins this transaction rather than
 * opening its own - see its `ownsTransaction` guard - which is what makes the pair atomic, and
 * `displaced` is handed back so the caller still unbinds the session pointers that write moved.
 *
 * The deadline is computed by the caller from the `completedAt` it is writing in the same
 * breath, so the guarantee is anchored to the completion time the operator can see.
 */
export function completeTaskWithSessionClosure(
  task: Task,
  closure: { sessionId: string; requestedAt: number; deadlineAt: number } | null,
  /** Other durable state that must commit with this completion or not at all. */
  alsoPersist?: () => void,
): readonly string[] {
  const d = openDb();
  d.exec("BEGIN IMMEDIATE");
  try {
    alsoPersist?.();
    const displaced = upsertTask(task);
    if (taskHasWorktrees(task)) {
      d.prepare(`INSERT OR REPLACE INTO task_worktree_returns (task_id, completed_at, dispatched_at)
        VALUES (?, ?, ?)`).run(task.id, task.completedAt, task.dispatchedAt);
    }
    if (closure) openTaskSessionClosure(task.id, closure.sessionId, closure.requestedAt, closure.deadlineAt);
    d.exec("COMMIT");
    return displaced;
  } catch (err) {
    if (d.isTransaction) d.exec("ROLLBACK");
    throw err;
  }
}

/** Whether this completion is still owed a handoff to the retention ledger. */
export function taskOwesWorktreeReturn(task: Task): boolean {
  if (task.status !== "done" || !taskHasWorktrees(task) || task.completedAt === null) return false;
  return Boolean(openDb().prepare(`SELECT 1 FROM task_worktree_returns
    WHERE task_id = ? AND completed_at = ? AND dispatched_at IS ?`)
    .get(task.id, task.completedAt, task.dispatchedAt));
}

export function getTaskSessionClosure(taskId: string): TaskSessionClosureRow | null {
  const r = openDb()
    .prepare(`SELECT * FROM task_session_closures WHERE task_id = ?`)
    .get(taskId) as unknown as TaskSessionClosureDbRow | undefined;
  return r ? rowToTaskSessionClosure(r) : null;
}

/**
 * Every closure still owed, oldest deadline first.
 *
 * Read whole rather than filtered by due-ness: the table holds one row per mission run whose
 * agent has not been confirmed gone yet, which is normally none and never many, and the sweep
 * wants all of them on every pass anyway.
 */
export function listTaskSessionClosures(): TaskSessionClosureRow[] {
  const rows = openDb()
    .prepare(`SELECT * FROM task_session_closures ORDER BY deadline_at ASC, task_id ASC`)
    .all() as unknown as TaskSessionClosureDbRow[];
  return rows.map(rowToTaskSessionClosure);
}

/** The closure owed by a live session, if one is - the prompt boundary's question. */
export function taskSessionClosureForSession(sessionId: string): TaskSessionClosureRow | null {
  const r = openDb()
    .prepare(`SELECT * FROM task_session_closures WHERE session_id = ? LIMIT 1`)
    .get(sessionId) as unknown as TaskSessionClosureDbRow | undefined;
  return r ? rowToTaskSessionClosure(r) : null;
}

/**
 * Count one attempt against an owed closure.
 *
 * `error` is the bounded classification of an attempt that was REFUSED; null says the stop was
 * serviced and the daemon is now waiting to observe the session leave. Either way the row
 * stays: only an observed absence closes one.
 */
export function recordTaskSessionClosureAttempt(
  taskId: string,
  at: number,
  error: string | null,
): void {
  openDb()
    .prepare(
      `UPDATE task_session_closures
          SET attempts = attempts + 1, last_error = ?, updated_at = ?
        WHERE task_id = ?`,
    )
    .run(error === null ? null : error.slice(0, TASK_AUTOMATIC_CLEANUP_DETAIL_LIMIT), at, taskId);
}

/** Close the ledger on a task whose session has been observed gone, or that no longer owes one. */
export function clearTaskSessionClosure(taskId: string): void {
  openDb().prepare(`DELETE FROM task_session_closures WHERE task_id = ?`).run(taskId);
}

/** Persist retirement before eviction, so discovery cannot readopt a surviving process. */
export function retireTaskSessionClosure(taskId: string, sessionId: string, at: number): void {
  openDb().prepare(`UPDATE task_session_closures SET retired_at = COALESCE(retired_at, ?)
    WHERE task_id = ? AND session_id = ?`).run(at, taskId, sessionId);
}

/**
 * Each still-open resident task whose run Restart on new profile ended, with the replacement
 * that restart's request id names. See `TaskResidentRestart`.
 *
 * Selected from the ended runs themselves rather than `IN (...)` over the caller's ids, for the
 * reason `taskAutomaticCleanupSummaries` gives: `listTasks` passes every task ever filed. Only
 * open tasks join, so the rows are the replaced sessions nobody has completed yet - normally none.
 * The replacement's request id is built in SQL from the shared helper's prefix, bound as a
 * parameter, so the two spellings cannot drift apart.
 */
export function taskResidentRestartSummaries(
  taskIds: readonly string[],
): Map<string, TaskResidentRestart> {
  const out = new Map<string, TaskResidentRestart>();
  if (taskIds.length === 0) return out;
  const wanted = new Set(taskIds);
  const rows = openDb().prepare(
    `SELECT old.task_id AS task_id, rep.task_id AS replacement_task_id, rep.profile_revision AS revision
       FROM resident_runs old
       JOIN tasks t ON t.id = old.task_id AND t.status NOT IN ('done', 'cancelled', 'failed')
       LEFT JOIN resident_runs rep ON rep.launch_request_id = (? || old.id)
      WHERE old.ended_at IS NOT NULL AND old.pause_reason = ?
      ORDER BY old.created_at`,
  ).all(residentRestartRequestId(""), RESIDENT_RESTART_PAUSE_REASON) as Array<{
    task_id: string; replacement_task_id: string | null; revision: number | null;
  }>;
  for (const row of rows) {
    if (!wanted.has(row.task_id)) continue;
    out.set(row.task_id, { replacementTaskId: row.replacement_task_id, revision: row.revision });
  }
  return out;
}

/**
 * The bounded, browser-safe view of a task's automatic cleanup, or null.
 *
 * Null is the ordinary case and covers every task that is observing quietly, every task with
 * no ledger row at all, and every task whose cleanup succeeded - so a dashboard that renders
 * this only when non-null shows nothing until there is genuinely something to say.
 *
 * What crosses is the state, when it will be tried again, and a sentence a person can read.
 * What does not cross, ever: the fingerprint, the generation, the claim token, raw git or
 * provider output, and any path the task row does not already carry. This is a maintenance
 * note on a card, not a debugging channel.
 *
 * TWO ledgers project here, not one, and that is on purpose: "automatic cleanup is retrying"
 * is the one line the board has for maintenance the daemon owns and a person did not ask for,
 * and an owed session closure is exactly that. A parallel field would have said the same
 * sentence in a second place. They cannot meaningfully collide - a retention row only reaches
 * `retry` thirty days after its task went terminal, and a session closure is resolved or
 * visibly overdue within minutes of one - and where they somehow do, the closure wins: a live
 * agent nobody could stop outranks a checkout that has been sitting quietly for a month.
 */
export function taskAutomaticCleanupSummaries(
  taskIds: readonly string[],
): Map<string, TaskAutomaticCleanup> {
  const out = new Map<string, TaskAutomaticCleanup>();
  if (taskIds.length === 0) return out;
  const d = openDb();
  // No `IN (?, ?, …)` over the caller's ids, and that is not a style preference: `listTasks`
  // passes EVERY task a long-lived install has ever filed, which would blow past SQLite's host
  // parameter ceiling and turn the whole task list into an error. Selecting the retry rows
  // themselves cannot: there is at most one row per resource-holding terminal task, and only
  // the ones whose automatic cleanup is actually mid-retry are in this state - normally none.
  // The single-id case still takes the indexed primary-key path, because `getTask` is hot.
  const rows = (taskIds.length === 1
    ? d.prepare(
      `SELECT task_id, retry_at, last_error FROM task_worktree_retention
       WHERE task_id = ? AND cleanup_state = 'retry'`,
    ).all(taskIds[0]!)
    : d.prepare(
      `SELECT task_id, retry_at, last_error FROM task_worktree_retention
       WHERE cleanup_state = 'retry'`,
    ).all()) as unknown as Array<{
      task_id: string;
      retry_at: number | null;
      last_error: string | null;
    }>;
  const wanted = new Set(taskIds);
  for (const row of rows) {
    if (!wanted.has(row.task_id)) continue;
    out.set(row.task_id, {
      state: "retrying",
      retryAt: row.retry_at,
      detail: row.last_error ? row.last_error.slice(0, TASK_AUTOMATIC_CLEANUP_DETAIL_LIMIT) : null,
    });
  }
  applySessionClosureSummaries(d, wanted, Date.now(), out);
  return out;
}

/**
 * Fold owed session closures into the automatic-cleanup projection.
 *
 * A closure that has been REFUSED, forcibly retired, or passed its four-minute guarantee
 * needs a visible warning. The ordinary case - a stop that was serviced and a session the
 * daemon is about to watch disappear - is a second or two long and is not a maintenance note;
 * announcing it would put "automatic cleanup is retrying" onto the card of every recurring
 * mission run that finished perfectly.
 */
function applySessionClosureSummaries(
  d: DatabaseSync,
  wanted: Set<string>,
  now: number,
  out: Map<string, TaskAutomaticCleanup>,
): void {
  // Whole table for the reason the retention read above is: `listTasks` passes every task a
  // long-lived install ever filed, which no `IN (?, …)` can take. There is at most one row per
  // mission run whose agent is not confirmed gone, which is normally none. The single-id case
  // still takes the primary key, because `getTask` is hot.
  const one = wanted.size === 1 ? [...wanted][0]! : null;
  const rows = (one === null
    ? d.prepare(
      `SELECT task_id, deadline_at, attempts, last_error, retired_at FROM task_session_closures
        WHERE last_error IS NOT NULL OR retired_at IS NOT NULL OR deadline_at <= ?`,
    ).all(now)
    : d.prepare(
      `SELECT task_id, deadline_at, attempts, last_error, retired_at FROM task_session_closures
        WHERE task_id = ? AND (last_error IS NOT NULL OR retired_at IS NOT NULL OR deadline_at <= ?)`,
    ).all(one, now)) as unknown as Array<{
      task_id: string;
      deadline_at: number;
      attempts: number;
      last_error: string | null;
      retired_at: number | null;
    }>;
  for (const row of rows) {
    if (!wanted.has(row.task_id)) continue;
    const overdue = row.deadline_at <= now;
    const reason = row.last_error ?? "the agent has not gone away yet";
    const detail = row.retired_at !== null
      ? `this run's session was retired; agent cleanup is still unconfirmed - ${reason}`
      : `${overdue ? "this run's agent session is still open past its close deadline" : "closing this run's agent session"} - ${reason}`;
    out.set(row.task_id, {
      state: "retrying",
      // The closure sweep runs on a fixed cadence rather than a scheduled instant, so there is
      // no honest "next attempt at" to publish. Null is what the field already means when the
      // daemon is ready now, which is the truthful answer here.
      retryAt: null,
      detail: detail.slice(0, TASK_AUTOMATIC_CLEANUP_DETAIL_LIMIT),
    });
  }
}

// ---- task sources: what has already been filed ----
//
// Read the `task_source_seen` CREATE TABLE above before touching any of this. The one
// rule: a seen row outlives the task it produced, so nothing here consults `tasks`.

/**
 * Every external id this source has already filed, as one set.
 *
 * Read whole rather than probed per candidate, for the reason `getSkillsAcks` is: it
 * keeps the dedupe in `ingest.ts` a pure decision over data the caller already holds,
 * with no I/O in the middle of the loop. One source's set is a handful of short strings
 * per item it has ever filed.
 */
export function seenExternalIds(sourceId: string): Set<string> {
  const rows = openDb()
    .prepare(`SELECT external_id FROM task_source_seen WHERE source_id = ?`)
    .all(sourceId) as unknown as Array<{ external_id: string }>;
  return new Set(rows.map((r) => r.external_id));
}

/** How many items this source has filed and will not file again - the panel's figure. */
export function countTaskSourceSeen(sourceId: string): number {
  const row = openDb()
    .prepare(`SELECT COUNT(*) AS n FROM task_source_seen WHERE source_id = ?`)
    .get(sourceId) as { n: number } | undefined;
  return row?.n ?? 0;
}

/**
 * Record that this source has filed this item.
 *
 * Upserts rather than inserts, so a re-file after "Forget seen items" cannot fail on a
 * row a concurrent sweep had already put back.
 */
export function recordTaskSourceSeen(
  sourceId: string,
  externalId: string,
  url: string | null,
  now = Date.now(),
): void {
  openDb()
    .prepare(
      `INSERT INTO task_source_seen (source_id, external_id, url, seen_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(source_id, external_id) DO UPDATE SET url=excluded.url, seen_at=excluded.seen_at`,
    )
    .run(sourceId, externalId, url, now);
}

/**
 * Forget everything one source has filed, so its items can be filed again. The
 * deliberate act that answers "a task you deleted stays deleted" - the only way back.
 *
 * Also what retires a source's rows when it is removed from the config: without that,
 * deleting and re-adding a source under the SAME id would file nothing at all, forever.
 */
export function forgetTaskSourceSeen(sourceId: string): number {
  const before = countTaskSourceSeen(sourceId);
  openDb().prepare(`DELETE FROM task_source_seen WHERE source_id = ?`).run(sourceId);
  return before;
}

// ---- the write-back delivery ledger ----
//
// Read the `task_source_writeback` CREATE TABLE above before touching any of this. These
// helpers are plain SQL over that table and decide nothing: which rows are owed, what a
// refusal means, when a resolve may fire, and what an unknown outcome forbids all live in
// `src/server/task-sources/writeback.ts`, which is the only caller on the write path.

/**
 * Where one owed delivery has got to.
 *
 * **APPEND-ONLY**, persisted in `state`. The five are not degrees of failure - they are
 * four different things a caller must do next:
 *
 *  - `pending`: owed. Either never attempted, or backing off, or waiting out a settle
 *    window. `next_at` says when it may be tried.
 *  - `delivered`: upstream took it.
 *  - `failed`: refused until the attempts ran out. NOTHING was written, so a retry is safe.
 *  - `unknown`: it MAY have landed and we cannot tell. Never retried automatically; an
 *    operator retrying one is asserting they have gone and looked. See `WritebackResult`.
 *  - `cancelled`: the world moved on before it was spent - the trigger was switched off,
 *    the kind lost the capability, or the task that was about to be resolved reopened.
 */
export const WRITEBACK_STATES = [
  "pending",
  "delivered",
  "failed",
  "unknown",
  "cancelled",
] as const;
export type WritebackState = (typeof WRITEBACK_STATES)[number];

/** One ledger row, as the worker reads it. */
export interface WritebackRow {
  id: number;
  sourceId: string;
  externalId: string;
  signal: WritebackSignal;
  action: WritebackAction;
  dedupeKey: string;
  /** Provenance. Present for both signals; never joined on. */
  taskId: string | null;
  /**
   * The snapshot to deliver, or null when the stored payload cannot be read as one.
   *
   * Null rather than a throw, and rather than dropping the row: a payload this build
   * cannot parse is a delivery that will never succeed, and the worker has to be able to
   * settle it `failed` and say so. Skipping it silently would leave it `pending` forever,
   * re-claimed on every tick.
   */
  notice: WritebackNotice | null;
  state: WritebackState;
  attempts: number;
  nextAt: number;
}

/** What one row is enqueued with. Everything else is the table's own default. */
export interface WritebackEnqueueRow {
  sourceId: string;
  externalId: string;
  signal: WritebackSignal;
  action: WritebackAction;
  dedupeKey: string;
  taskId: string | null;
  notice: WritebackNotice;
  /** Earliest attempt. `now` for an annotate; a settle window later for a resolve. */
  nextAt: number;
}

interface WritebackDbRow {
  id: number;
  source_id: string;
  external_id: string;
  signal: string;
  action: string;
  dedupe_key: string;
  task_id: string | null;
  payload: string;
  state: string;
  attempts: number;
  next_at: number;
}

const asText = (v: unknown): string | null => (typeof v === "string" ? v : null);

/**
 * Read a stored payload as a notice that AGREES with the row it came from, or null.
 *
 * Strict about the fields a delivery is BUILT from and lenient about nothing, because
 * every one of them ends up in text somebody else reads: an item id, a title, a link. A
 * row that cannot supply them has nothing honest to say upstream.
 *
 * And strict about the three facts this row stores TWICE. `signal`, `action` and
 * `external_id` are columns - all three are part of the identity index, so they have to be
 * - and all three are also inside the serialized notice, because the notice is a
 * self-contained snapshot an implementation reads without the row. Nothing in SQLite keeps
 * the copies in step, and the worker reads them from DIFFERENT PLACES than the
 * implementation does:
 *
 *   - the verb is dispatched from the COLUMN (`row.action`), while `writebackCommentBody`
 *     branches on the PAYLOAD (`notice.signal`);
 *   - the queue is grouped, de-duplicated, ordered and counted by the COLUMN
 *     (`row.externalId` - the identity index, `claimDueWritebacks`'s per-item cap and its
 *     resolve guard, `countWritebacks`), while `issueTargetFor` builds the argv `gh` is
 *     actually pointed at from the PAYLOAD (`notice.externalId`).
 *
 * So a row whose copies disagree - hand-repaired, restored from a partial backup, or
 * written by a build that spelled one of them differently - would run one verb while
 * announcing the other, or, worse, be tracked and displayed as one issue while PUBLISHING
 * TO ANOTHER. The second is the one that cannot be taken back: a comment or a close lands
 * on somebody else's issue, and every record here says it went where it did not.
 *
 * Refused here rather than reconciled, because there is no honest way to pick a winner.
 * The column is what the row is indexed and de-duplicated as; the payload is what would be
 * published; a rule preferring either one publishes something nobody wrote. The caller
 * settles such a row `failed` and says so, which is a row an operator can see and fix.
 */
function readWritebackNotice(
  json: string,
  signal: WritebackSignal,
  action: WritebackAction,
  externalId: string,
): WritebackNotice | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const n = parsed as Record<string, unknown>;
  // Read through the same persisted-enum guard the columns get, then compared against
  // them: a copy this build cannot read and a copy that contradicts the row are the same
  // refusal, because neither can be acted on without guessing.
  if (readPersistedEnum(WRITEBACK_SIGNALS, asText(n.signal)) !== signal) return null;
  if (readPersistedEnum(WRITEBACK_ACTIONS, asText(n.action)) !== action) return null;
  // EQUALITY, not merely "nonempty". A nonempty check accepts a payload naming a different
  // issue entirely, which is the one disagreement that publishes to the wrong place.
  if (n.externalId !== externalId) return null;
  if (typeof n.taskTitle !== "string" || typeof n.repoRoot !== "string") return null;
  return {
    signal,
    action,
    // The row's own value, so what is published and what the queue is keyed on are the
    // same string by construction rather than by two reads agreeing.
    externalId,
    externalUrl: typeof n.externalUrl === "string" ? n.externalUrl : null,
    taskTitle: n.taskTitle,
    prUrl: typeof n.prUrl === "string" ? n.prUrl : null,
    repoRoot: n.repoRoot,
    outcome: typeof n.outcome === "string" ? n.outcome : null,
    observedAt: typeof n.observedAt === "number" ? n.observedAt : 0,
  };
}

function toWritebackRow(r: WritebackDbRow): WritebackRow {
  // The row was written by this build's own enqueue, so these read back - but they come
  // off disk, and a row written by a build that knew a signal this one does not must not
  // be coerced into a verb it never asked for. An unreadable half therefore lands as a
  // NULL notice, which the worker settles `failed` and says so, rather than as a
  // plausible-looking delivery against the wrong item. The row's `external_id` goes down
  // with them, because the payload's copy is what decides which issue `gh` is pointed at.
  const signal = readPersistedEnum(WRITEBACK_SIGNALS, r.signal);
  const action = readPersistedEnum(WRITEBACK_ACTIONS, r.action);
  return {
    id: r.id,
    sourceId: r.source_id,
    externalId: r.external_id,
    signal: signal ?? "task-completed",
    action: action ?? "annotate",
    dedupeKey: r.dedupe_key,
    taskId: r.task_id,
    notice:
      signal && action
        ? readWritebackNotice(r.payload, signal, action, r.external_id)
        : null,
    state: readPersistedEnum(WRITEBACK_STATES, r.state) ?? "pending",
    attempts: r.attempts,
    nextAt: r.next_at,
  };
}

/**
 * Owe one write-back, and report whether this observation was the first.
 *
 * `ON CONFLICT DO NOTHING` against the identity index, so a re-observed pull request, a
 * repeated poller tick and a daemon restart all cost one refused insert and change
 * nothing - including a row that has already been delivered, failed, or cancelled, which
 * must not be resurrected by observing the same fact again.
 *
 * The boolean is for logging, not for control flow: "first time we saw this" is worth a
 * line, and "the two hundredth tick saw it again" is not.
 */
export function enqueueWriteback(row: WritebackEnqueueRow, now = Date.now()): boolean {
  const res = openDb()
    .prepare(
      `INSERT INTO task_source_writeback
         (source_id, external_id, signal, action, dedupe_key, task_id, payload,
          state, attempts, next_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)
       ON CONFLICT(source_id, external_id, signal, action, dedupe_key) DO NOTHING`,
    )
    .run(
      row.sourceId,
      row.externalId,
      row.signal,
      row.action,
      row.dedupeKey,
      row.taskId,
      JSON.stringify(row.notice),
      row.nextAt,
      now,
      now,
    );
  return Number(res.changes) > 0;
}

/**
 * The rows due right now: at most one per `(source_id, external_id)`, and never a resolve
 * that still has unfinished business ahead of it.
 *
 * Two separate rules, because they answer two different questions and one of them used to
 * be doing both jobs badly.
 *
 * The per-item cap stops one item taking several of a tick's slots, and stops two writes
 * racing at the same issue.
 *
 * The resolve guard is what actually orders a comment before a close, and it has to look
 * at rows that are NOT due as well as rows that are. The cap alone cannot: it only
 * considers rows that are pending AND due, so a completion comment that was refused and
 * backed off has its `next_at` pushed into the future and drops out of the comparison
 * entirely. The resolve, whose settle window has meanwhile expired, becomes the only due
 * row for that item and is delivered first - closing somebody's issue with no explanation
 * on the thread, and leaving the comment to arrive later or never. That is the one
 * ordering this feature actually promises, so it is enforced against the earlier rows'
 * STATE rather than against their due time.
 *
 * A resolve therefore waits until every earlier row for its item is `delivered` or
 * `cancelled`. `pending` blocks because the comment may still land; `failed` and `unknown`
 * block because it did not land, or may not have, and an issue closed without it is the
 * harm. A blocked resolve simply is not claimed - it stays visible in the source's pending
 * count, and the operator's Retry, which moves `failed` and `unknown` rows back to
 * `pending`, is what unblocks it by letting the comment go out first. `cancelled` does not
 * block: that row is no longer owed at all.
 *
 * An annotate is deliberately not held behind an earlier annotate. Two comments on one
 * item (a multi-repo task's per-repository pull requests share an `external_id`) have no
 * order between them, and blocking the second on the first's failure would suppress a true
 * statement for no benefit.
 *
 * THE ORDER THE TWO RULES ARE APPLIED IN IS LOAD-BEARING, and getting it wrong is how an
 * annotate ends up held behind a resolve after all. The per-item cap must be taken over
 * the rows that are DELIVERABLE, not over every due pending row with the resolve guard
 * applied afterwards. Filtering second means a blocked resolve can occupy the minimum slot
 * for its item and be struck out, and every LATER row for that item - which necessarily
 * carries a higher id - is then excluded by the cap and never claimed at all. That is
 * reachable: a completion comment fails, its resolve comes due and is blocked, and a pull
 * request is linked afterwards. The new comment is owed, deliverable, and about a
 * different fact entirely, and it would wait behind a close that is itself waiting on a
 * comment that already gave up. Hence the CTE: deliverability is decided first, and the
 * cap picks the first row that survives it.
 *
 * Ordered by `id` - insertion order - because that is the order the facts were observed.
 */
export function claimDueWritebacks(now: number, limit: number): WritebackRow[] {
  const rows = openDb()
    .prepare(
      `WITH deliverable AS (
         SELECT w.* FROM task_source_writeback AS w
          WHERE w.state = 'pending'
            AND w.next_at <= ?
            AND NOT (
              w.action = 'resolve'
              AND EXISTS (
                SELECT 1 FROM task_source_writeback AS w3
                 WHERE w3.source_id = w.source_id
                   AND w3.external_id = w.external_id
                   AND w3.id < w.id
                   AND w3.state IN ('pending', 'failed', 'unknown')
              )
            )
       )
       SELECT * FROM deliverable AS d
        WHERE d.id = (
          SELECT MIN(d2.id) FROM deliverable AS d2
           WHERE d2.source_id = d.source_id
             AND d2.external_id = d.external_id
        )
        ORDER BY d.id
        LIMIT ?`,
    )
    .all(now, limit) as unknown as WritebackDbRow[];
  return rows.map(toWritebackRow);
}

/** How one attempt ended. `nextAt` moves only when the row stays `pending`. */
export interface WritebackSettlement {
  attempts?: number;
  nextAt?: number;
  lastError?: string | null;
  lastDetail?: string | null;
}

/** Record one attempt's outcome. The single write that moves a row out of a tick. */
export function settleWriteback(
  id: number,
  state: WritebackState,
  patch: WritebackSettlement = {},
  now = Date.now(),
): void {
  openDb()
    .prepare(
      `UPDATE task_source_writeback
          SET state = ?,
              attempts = COALESCE(?, attempts),
              next_at = COALESCE(?, next_at),
              last_error = ?,
              last_detail = ?,
              updated_at = ?
        WHERE id = ?`,
    )
    .run(
      state,
      patch.attempts ?? null,
      patch.nextAt ?? null,
      patch.lastError ?? null,
      patch.lastDetail ?? null,
      now,
      id,
    );
}

/** One source's queue, as the panel reads it. Derived on every read, never cached. */
export function countWritebacks(sourceId: string): TaskSourceWritebackStatus {
  const db = openDb();
  const rows = db
    .prepare(
      `SELECT state, COUNT(*) AS n FROM task_source_writeback
        WHERE source_id = ? GROUP BY state`,
    )
    .all(sourceId) as unknown as Array<{ state: string; n: number }>;
  const by = new Map(rows.map((r) => [r.state, r.n]));
  // The most recent failure of either kind, so the panel's one line can name a reason
  // whether the row exhausted its retries or stopped short of a guess.
  const err = db
    .prepare(
      `SELECT last_error FROM task_source_writeback
        WHERE source_id = ? AND state IN ('failed', 'unknown') AND last_error IS NOT NULL
        ORDER BY updated_at DESC, id DESC LIMIT 1`,
    )
    .get(sourceId) as { last_error: string } | undefined;
  const delivered = db
    .prepare(
      `SELECT updated_at FROM task_source_writeback
        WHERE source_id = ? AND state = 'delivered'
        ORDER BY updated_at DESC, id DESC LIMIT 1`,
    )
    .get(sourceId) as { updated_at: number } | undefined;
  return {
    sourceId,
    pending: by.get("pending") ?? 0,
    failed: by.get("failed") ?? 0,
    unknown: by.get("unknown") ?? 0,
    delivered: by.get("delivered") ?? 0,
    lastError: err?.last_error ?? null,
    lastDeliveredAt: delivered?.updated_at ?? null,
  };
}

/**
 * Put this source's stalled rows back in the queue, and report how many moved.
 *
 * Two flags rather than one, and `unknown` is behind the second on purpose: retrying a
 * failure costs nothing, because a failure is proof that nothing was written. Retrying an
 * unknown may write a second comment, or re-close an issue somebody deliberately
 * reopened. So including them is an operator asserting they have looked upstream, and
 * that assertion has to be something they said rather than something a default did.
 *
 * `cancelled` is never retried by either flag: the world moved on, and re-running a
 * delivery against a trigger that is off is not a retry, it is a new decision.
 */
export function retryWritebacks(sourceId: string, includeUnknown: boolean, now = Date.now()): number {
  const states = includeUnknown ? ["failed", "unknown"] : ["failed"];
  const res = openDb()
    .prepare(
      `UPDATE task_source_writeback
          SET state = 'pending', attempts = 0, next_at = ?, last_error = NULL, updated_at = ?
        WHERE source_id = ? AND state IN (${states.map(() => "?").join(", ")})`,
    )
    .run(now, now, sourceId, ...states);
  return Number(res.changes);
}

/**
 * Drop this source's whole queue, and report how many rows went.
 *
 * The counterpart to "Forget seen items", for the operator who turned a switch on by
 * mistake - and it is also what a REMOVED source's rows go through, for the reason that
 * one does: rows kept past a removal would still be there if the source were re-added
 * under the same id, and the identity index would then silently swallow the new
 * deliveries as duplicates of deliveries nobody remembers. Deleted rather than marked
 * `cancelled` for exactly that reason.
 */
export function discardWritebacks(sourceId: string): number {
  const res = openDb()
    .prepare(`DELETE FROM task_source_writeback WHERE source_id = ?`)
    .run(sourceId);
  return Number(res.changes);
}

// ---- pipelines: the projection of an external engine's own files ----
//
// Read the `pipeline_runs` CREATE TABLE above before touching any of this. Two rules, and
// both are about the same thing: this table holds nothing that is not already on disk under
// the engine's control, and nothing here ever writes an engine-owned file.

/** One projection row as it is stored: the run, plus where its events tail stopped. */
export interface PipelineRunRow {
  run: PipelineRun;
  eventsOffset: number;
  /** Identity of the file `eventsOffset` indexes into. Empty when never recorded. */
  eventsIdentity: string;
}

/**
 * Whether a stored blob is still a run this build can read.
 *
 * Deliberately strict on the KEY fields and lenient on everything else. The key is what a
 * row is addressed by, and a row whose provider this build does not know cannot be matched
 * against anything - so it is dropped and re-projected from files, which is always possible
 * and is exactly the guarantee this table is built on. Being lenient about the rest would
 * be lenient about display, and the next pass overwrites the display anyway.
 */
function readPipelineRun(json: string): PipelineRun | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const run = parsed as Partial<PipelineRun>;
  if (typeof run.provider !== "string" || !isPipelineProviderId(run.provider)) return null;
  if (typeof run.repoRoot !== "string" || run.repoRoot === "") return null;
  if (typeof run.slug !== "string" || run.slug === "") return null;
  if (!Array.isArray(run.steps)) return null;
  return run as PipelineRun;
}

/**
 * Every projected run, for the boot-time seed of the live catalog.
 *
 * A row this build cannot read is DELETED rather than skipped. Skipping would leave it to
 * shadow the next write's `ON CONFLICT` under a key nothing can address, and the cost of
 * being wrong is one refresh - the whole reason this is a cache.
 */
export function loadPipelineRuns(): PipelineRunRow[] {
  const d = openDb();
  const rows = d
    .prepare(
      `SELECT provider, repo_root, slug, run_json, events_offset, events_identity
         FROM pipeline_runs`,
    )
    .all() as unknown as Array<{
    provider: string;
    repo_root: string;
    slug: string;
    run_json: string;
    events_offset: number;
    events_identity: string;
  }>;
  const out: PipelineRunRow[] = [];
  const unreadable: Array<[string, string, string]> = [];
  for (const row of rows) {
    const run = readPipelineRun(row.run_json);
    if (run === null) {
      unreadable.push([row.provider, row.repo_root, row.slug]);
      continue;
    }
    out.push({
      run,
      eventsOffset: row.events_offset,
      eventsIdentity: row.events_identity ?? "",
    });
  }
  for (const [provider, repoRoot, slug] of unreadable) {
    d.prepare(
      `DELETE FROM pipeline_runs WHERE provider = ? AND repo_root = ? AND slug = ?`,
    ).run(provider, repoRoot, slug);
  }
  if (unreadable.length > 0) {
    console.warn(
      `[pipelines] dropped ${unreadable.length} unreadable projection row(s); they will be re-read from the engine's files`,
    );
  }
  return out;
}

/** Where the events tail stopped, and in WHICH file, for each run in one repository. */
export interface PipelineEventCursor {
  offset: number;
  /** `dev:ino:birthtime` of the file that offset indexes. Empty when never recorded. */
  identity: string;
}

/**
 * The resume cursor per slug.
 *
 * Offset and identity travel together and are never read apart: an offset is a promise about
 * a position in a particular file, and handing one back without saying which file it came
 * from is how a re-cut worktree gets read from the middle of its new ledger.
 */
export function pipelineEventCursors(
  provider: PipelineProviderId,
  repoRoot: string,
): Map<string, PipelineEventCursor> {
  const rows = openDb()
    .prepare(
      `SELECT slug, events_offset, events_identity
         FROM pipeline_runs WHERE provider = ? AND repo_root = ?`,
    )
    .all(provider, repoRoot) as unknown as Array<{
    slug: string;
    events_offset: number;
    events_identity: string;
  }>;
  return new Map(
    rows.map((r) => [r.slug, { offset: r.events_offset, identity: r.events_identity ?? "" }]),
  );
}

/** Store one run's projection. Upsert on the engine's own key. */
export function upsertPipelineRunRow(row: PipelineRunRow): void {
  openDb()
    .prepare(
      `INSERT INTO pipeline_runs
         (provider, repo_root, slug, run_json, events_offset, events_identity, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(provider, repo_root, slug) DO UPDATE SET
         run_json=excluded.run_json,
         events_offset=excluded.events_offset,
         events_identity=excluded.events_identity,
         updated_at=excluded.updated_at`,
    )
    .run(
      row.run.provider,
      row.run.repoRoot,
      row.run.slug,
      JSON.stringify(row.run),
      row.eventsOffset,
      row.eventsIdentity,
      row.run.updatedAt,
    );
}

/** Forget one run - its worktree is gone, so there is nothing left to project. */
export function deletePipelineRunRow(
  provider: PipelineProviderId,
  repoRoot: string,
  slug: string,
): void {
  openDb()
    .prepare(`DELETE FROM pipeline_runs WHERE provider = ? AND repo_root = ? AND slug = ?`)
    .run(provider, repoRoot, slug);
}

/**
 * Forget a whole repository's runs, and say which slugs went.
 *
 * What withdrawing consent means on disk: an operator who switches a repository off is
 * owed a dashboard with nothing of that repository left on it, and the caller needs the
 * slugs to emit a `pipeline_remove` for each.
 */
export function deletePipelineRunsForRepo(
  provider: PipelineProviderId,
  repoRoot: string,
): string[] {
  const d = openDb();
  const rows = d
    .prepare(`SELECT slug FROM pipeline_runs WHERE provider = ? AND repo_root = ?`)
    .all(provider, repoRoot) as unknown as Array<{ slug: string }>;
  d.prepare(`DELETE FROM pipeline_runs WHERE provider = ? AND repo_root = ?`).run(
    provider,
    repoRoot,
  );
  return rows.map((r) => r.slug);
}

/**
 * Every (provider, repoRoot) pair this daemon holds ANY durable pipeline rows for.
 *
 * Both tables, unioned, because this is what consent is reconciled against - and the two
 * are not written at the same moment. A pushed batch lands in the ledger the instant it is
 * accepted, while a `pipeline_runs` row appears only once a pass has run; a repository that
 * was switched on, pushed to, and switched off inside one debounce window therefore has
 * ledger rows and no projection row at all. Asking only the projection would walk straight
 * past it and leave those rows behind for good, written under a consent that no longer
 * exists - the same shape as a run whose slug no pass enumerates, one level up.
 *
 * The reverse case is just as real and is why this is a union rather than a swap: a
 * repository read by a pass that pushed nothing has runs and an empty ledger.
 */
export function pipelineStoredRepos(): Array<{
  provider: PipelineProviderId;
  repoRoot: string;
}> {
  const rows = openDb()
    .prepare(
      `SELECT provider, repo_root FROM pipeline_runs
       UNION
       SELECT provider, repo_root FROM pipeline_events`,
    )
    .all() as unknown as Array<{ provider: string; repo_root: string }>;
  return rows
    .filter((r): r is { provider: PipelineProviderId; repo_root: string } =>
      isPipelineProviderId(r.provider),
    )
    .map((r) => ({ provider: r.provider, repoRoot: r.repo_root }));
}

// ---- pipeline commissions --------------------------------------------------------------

/** A commission's bounded durable Engineer evidence. */
export const MAX_PIPELINE_COMMISSION_EVENTS = 2000;

function projectedPipelineCommission(commission: PipelineCommission): PipelineCommission {
  if (commission.attempts.length <= MAX_PIPELINE_COMMISSION_ATTEMPTS) return commission;
  return {
    ...commission,
    attempts: commission.attempts.slice(-MAX_PIPELINE_COMMISSION_ATTEMPTS),
  };
}

function pipelineCommissionStateJson(commission: PipelineCommission): string {
  return JSON.stringify(projectedPipelineCommission(commission));
}

function validCommissionProjection(value: unknown): value is PipelineCommission {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const row = value as Partial<PipelineCommission>;
  const nullableString = (field: unknown): boolean => field === null || typeof field === "string";
  const attemptsValid =
    Array.isArray(row.attempts) &&
    row.attempts.every(
      (value) =>
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value) &&
        Number.isInteger(value.attempt) &&
        (value.origin === undefined ||
          (typeof value.origin === "string" &&
            (PIPELINE_ATTEMPT_ORIGINS as readonly string[]).includes(value.origin))) &&
        typeof value.launchKey === "string" &&
        nullableString(value.engineerRunId) &&
        nullableString(value.previousEngineerRunId) &&
        Number.isInteger(value.providerRevision) &&
        typeof value.state === "string" &&
        (PIPELINE_COMMISSION_ATTEMPT_STATES as readonly string[]).includes(value.state) &&
        nullableString(value.terminalReason) &&
        (value.evidenceCommit === undefined || nullableString(value.evidenceCommit)) &&
        (value.evidenceCommitProvenance === undefined ||
          value.evidenceCommitProvenance === null ||
          (typeof value.evidenceCommitProvenance === "string" &&
            (PIPELINE_EVIDENCE_COMMIT_PROVENANCES as readonly string[]).includes(
              value.evidenceCommitProvenance,
            ))) &&
        (value.evidenceFrozenAt === undefined ||
          value.evidenceFrozenAt === null ||
          typeof value.evidenceFrozenAt === "number") &&
        typeof value.updatedAt === "number",
    );
  const stepsValid =
    Array.isArray(row.steps) &&
    row.steps.every(
      (value) =>
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value) &&
        typeof value.name === "string" &&
        typeof value.state === "string" &&
        isPipelineStepState(value.state),
    );
  const linkedRunValid =
    row.linkedRun === null ||
    (typeof row.linkedRun === "object" &&
      row.linkedRun !== null &&
      isPipelineProviderId(row.linkedRun.provider) &&
      typeof row.linkedRun.repoRoot === "string" &&
      typeof row.linkedRun.slug === "string");
  const handoffValid =
    row.handoff === null ||
    (typeof row.handoff === "object" &&
      row.handoff !== null &&
      typeof row.handoff.planSlug === "string" &&
      typeof row.handoff.branch === "string" &&
      nullableString(row.handoff.prUrl) &&
      (row.handoff.outcome === "pr_opened" || row.handoff.outcome === "local_commit"));
  const blocker = row.blocker;
  const blockerValid =
    blocker === undefined ||
    blocker === null ||
    (typeof blocker === "object" &&
      !Array.isArray(blocker) &&
      ((blocker.kind === "land_refused" && typeof blocker.reason === "string") ||
        (blocker.kind === "step_failed" &&
          typeof blocker.step === "string" &&
          typeof blocker.reason === "string")));
  const capabilities = row.capabilities;
  const capabilitiesValid = capabilities === undefined || (
    typeof capabilities === "object" && capabilities !== null &&
    typeof capabilities.supported === "boolean" &&
    [capabilities.readiness, capabilities.worktreeRetirement,
      capabilities.retainedReviewWorktrees, capabilities.ownedAttempts]
      .every((value) => value === undefined || typeof value === "boolean")
  );
  const readiness = row.readiness;
  const readinessValid = readiness === undefined || readiness === null || (
    typeof readiness === "object" &&
    ["ready", "blocked", "inconclusive"].includes(readiness.status) &&
    typeof readiness.code === "string" && typeof readiness.summary === "string" &&
    Array.isArray(readiness.checkedCapabilities) &&
    readiness.checkedCapabilities.every((value) => typeof value === "string") &&
    typeof readiness.retryable === "boolean" && nullableString(readiness.remedy) &&
    nullableString(readiness.diagnostic) && typeof readiness.fingerprint === "string" &&
    typeof readiness.permitted === "boolean" && typeof readiness.checkedAt === "string"
  );
  const failure = row.failure;
  const failureValid = failure === undefined || failure === null || (
    typeof failure === "object" && typeof failure.error === "string" &&
    ["authentication", "authorization", "remote", "workspace", "tooling", "provider", "unknown"]
      .includes(failure.class) &&
    typeof failure.code === "string" && typeof failure.summary === "string" &&
    typeof failure.retryable === "boolean" && nullableString(failure.remedy) &&
    nullableString(failure.diagnostic)
  );
  const retention = row.retention;
  const retentionValid = retention === undefined || retention === null || (
    typeof retention === "object" && typeof retention.retainedCommit === "string" &&
    typeof retention.retainedAt === "string" && typeof retention.retentionDeadline === "string"
  );
  const retirement = row.retirement;
  const retirementValid = retirement === undefined || retirement === null || (
    typeof retirement === "object" && typeof retirement.worktreePath === "string" &&
    typeof retirement.branch === "string" && typeof retirement.planSlug === "string" &&
    ["spec_merged", "spec_closed", "task_cancelled", "retention_expired", "operator_cleanup"]
      .includes(retirement.reason) && nullableString(retirement.retainedCommit) &&
    typeof retirement.retiredAt === "string"
  );
  const successor = row.successorCandidate;
  const successorValid = successor === undefined || successor === null || (
    typeof successor === "object" && typeof successor.engineerRunId === "string" &&
    Number.isInteger(successor.attempt) && typeof successor.previousEngineerRunId === "string" &&
    typeof successor.attemptKey === "string" && Number.isInteger(successor.providerRevision) &&
    typeof successor.state === "string" &&
    ["created", "authoring", "failed", "cancelled", "awaiting_spec_merge", "settled"]
      .includes(successor.state) &&
    nullableString(successor.integrationOwner) &&
    (successor.fingerprint === undefined || typeof successor.fingerprint === "string") &&
    (successor.validation === undefined || ["valid", "invalid"].includes(successor.validation)) &&
    (successor.validationReason === undefined || nullableString(successor.validationReason)) &&
    (successor.branch === undefined || nullableString(successor.branch)) &&
    (successor.planSlug === undefined || nullableString(successor.planSlug)) &&
    (successor.handoff === undefined || successor.handoff === null || (
      typeof successor.handoff === "object" && typeof successor.handoff.planSlug === "string" &&
      typeof successor.handoff.branch === "string" && nullableString(successor.handoff.prUrl) &&
      ["pr_opened", "local_commit"].includes(successor.handoff.outcome)
    )) &&
    (successor.evidenceCommit === undefined || nullableString(successor.evidenceCommit)) &&
    (successor.evidenceCommitProvenance === undefined ||
      successor.evidenceCommitProvenance === null ||
      (typeof successor.evidenceCommitProvenance === "string" &&
        (PIPELINE_EVIDENCE_COMMIT_PROVENANCES as readonly string[])
          .includes(successor.evidenceCommitProvenance)))
  );
  const recovery = row.recovery;
  const recoveryValid = recovery === undefined || recovery === null || (
    typeof recovery === "object" && ["retry", "adoption"].includes(recovery.kind) &&
    Number.isInteger(recovery.predecessorAttempt) &&
    typeof recovery.predecessorEngineerRunId === "string" &&
    Number.isInteger(recovery.predecessorProviderRevision) && Number.isInteger(recovery.attempt) &&
    typeof recovery.state === "string" &&
    (PIPELINE_RECOVERY_STATES as readonly string[]).includes(recovery.state) &&
    nullableString(recovery.candidateFingerprint) && nullableString(recovery.error) &&
    typeof recovery.startedAt === "number" && typeof recovery.updatedAt === "number"
  );
  const projectionDrift = row.projectionDrift;
  const projectionDriftValid = projectionDrift === undefined || projectionDrift === null || (
    typeof projectionDrift === "object" &&
    ["retirement_identity", "retirement_commit"].includes(projectionDrift.kind) &&
    typeof projectionDrift.detail === "string"
  );
  return (
    typeof row.id === "string" &&
    typeof row.taskId === "string" &&
    typeof row.repoRoot === "string" &&
    typeof row.correlationId === "string" &&
    typeof row.provider === "string" &&
    isPipelineProviderId(row.provider) &&
    typeof row.lifecycle === "string" &&
    (PIPELINE_COMMISSION_LIFECYCLES as readonly string[]).includes(row.lifecycle) &&
    (row.activeAttempt === null || Number.isInteger(row.activeAttempt)) &&
    attemptsValid &&
    stepsValid &&
    nullableString(row.currentStep) &&
    nullableString(row.tier) &&
    nullableString(row.track) &&
    nullableString(row.project) &&
    nullableString(row.authoringWorktree) &&
    (row.authoringBranch === undefined || nullableString(row.authoringBranch)) &&
    (row.planSlug === undefined || nullableString(row.planSlug)) &&
    handoffValid &&
    linkedRunValid &&
    blockerValid &&
    capabilitiesValid &&
    (row.integrationOwner === undefined || nullableString(row.integrationOwner)) &&
    (row.readinessRequired === undefined || typeof row.readinessRequired === "boolean") &&
    readinessValid &&
    failureValid &&
    retentionValid &&
    retirementValid &&
    successorValid &&
    recoveryValid &&
    projectionDriftValid &&
    nullableString(row.error) &&
    typeof row.createdAt === "number" &&
    typeof row.updatedAt === "number"
  );
}

function fallbackCommission(row: {
  id: string;
  task_id: string;
  provider: PipelineProviderId;
  repo_root: string;
  correlation_id: string;
  active_attempt: number | null;
  run_slug: string | null;
  created_at: number;
  updated_at: number;
}, attempts: PipelineCommissionAttempt[], reason: string): PipelineCommission {
  return {
    id: row.id,
    taskId: row.task_id,
    provider: row.provider,
    repoRoot: row.repo_root,
    correlationId: row.correlation_id,
    lifecycle: "unsupported",
    attempts,
    activeAttempt: row.active_attempt,
    steps: [],
    currentStep: null,
    tier: null,
    track: null,
    project: null,
    authoringWorktree: null,
    authoringBranch: null,
    planSlug: null,
    handoff: null,
    capabilities: {
      supported: false,
      readiness: false,
      worktreeRetirement: false,
      retainedReviewWorktrees: false,
      ownedAttempts: false,
    },
    integrationOwner: null,
    readinessRequired: false,
    readiness: null,
    failure: null,
    retention: null,
    retirement: null,
    successorCandidate: null,
    recovery: null,
    projectionDrift: null,
    linkedRun: row.run_slug
      ? { provider: row.provider, repoRoot: row.repo_root, slug: row.run_slug }
      : null,
    blocker: null,
    error: reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function commissionAttemptsById(commissionId?: string): {
  attempts: Map<string, PipelineCommissionAttempt[]>;
  unsupported: Map<string, string>;
} {
  const filter = commissionId === undefined ? "" : "WHERE commission_id = ?";
  const rows = openDb()
    .prepare(
      `SELECT commission_id, attempt, origin, launch_key, engineer_run_id, previous_engineer_run_id,
              provider_revision, state, terminal_reason, evidence_commit,
              evidence_commit_provenance, evidence_frozen_at, updated_at
         FROM (
           SELECT commission_id, attempt, origin, launch_key, engineer_run_id, previous_engineer_run_id,
                  provider_revision, state, terminal_reason, evidence_commit,
                  evidence_commit_provenance, evidence_frozen_at, updated_at,
                  ROW_NUMBER() OVER (
                    PARTITION BY commission_id ORDER BY attempt DESC
                  ) AS retained_position
             FROM pipeline_commission_attempts
             ${filter}
         )
        WHERE retained_position <= ?
        ORDER BY commission_id, attempt`,
    )
    .all(...(commissionId === undefined
      ? [MAX_PIPELINE_COMMISSION_ATTEMPTS]
      : [commissionId, MAX_PIPELINE_COMMISSION_ATTEMPTS])) as unknown as Array<{
    commission_id: string;
    attempt: number;
    origin: string | null;
    launch_key: string;
    engineer_run_id: string | null;
    previous_engineer_run_id: string | null;
    provider_revision: number;
    state: string;
    terminal_reason: string | null;
    evidence_commit: string | null;
    evidence_commit_provenance: string | null;
    evidence_frozen_at: number | null;
    updated_at: number;
  }>;
  const out = new Map<string, PipelineCommissionAttempt[]>();
  const unsupported = new Map<string, string>();
  for (const row of rows) {
    const origin = row.origin ?? "mission_control";
    if (!(PIPELINE_ATTEMPT_ORIGINS as readonly string[]).includes(origin)) {
      unsupported.set(row.commission_id, `unsupported stored attempt origin ${origin}`);
      continue;
    }
    if (
      row.evidence_commit_provenance !== null &&
      !(PIPELINE_EVIDENCE_COMMIT_PROVENANCES as readonly string[]).includes(
        row.evidence_commit_provenance,
      )
    ) {
      unsupported.set(
        row.commission_id,
        `unsupported stored evidence provenance ${row.evidence_commit_provenance}`,
      );
      continue;
    }
    const state = (PIPELINE_COMMISSION_ATTEMPT_STATES as readonly string[]).includes(row.state)
      ? (row.state as PipelineCommissionAttemptState)
      : "failed";
    const attempt: PipelineCommissionAttempt = {
      attempt: row.attempt,
      origin: origin as PipelineCommissionAttempt["origin"],
      launchKey: row.launch_key,
      engineerRunId: row.engineer_run_id,
      previousEngineerRunId: row.previous_engineer_run_id,
      providerRevision: row.provider_revision,
      state,
      terminalReason:
        state === row.state ? row.terminal_reason : `unsupported stored attempt state ${row.state}`,
      evidenceCommit: row.evidence_commit,
      evidenceCommitProvenance:
        row.evidence_commit_provenance as PipelineCommissionAttempt["evidenceCommitProvenance"],
      evidenceFrozenAt: row.evidence_frozen_at,
      updatedAt: row.updated_at,
    };
    const list = out.get(row.commission_id);
    if (list) list.push(attempt);
    else out.set(row.commission_id, [attempt]);
  }
  return { attempts: out, unsupported };
}

type PipelineCommissionRow = {
  id: string;
  task_id: string;
  provider: string;
  repo_root: string;
  correlation_id: string;
  state_json: string;
  active_attempt: number | null;
  run_slug: string | null;
  created_at: number;
  updated_at: number;
};

function hydratePipelineCommission(
  row: PipelineCommissionRow,
  attemptState: ReturnType<typeof commissionAttemptsById>,
): { commission: PipelineCommission | null; unsupported: boolean } {
  if (!isPipelineProviderId(row.provider)) return { commission: null, unsupported: true };
  const attemptRows = attemptState.attempts.get(row.id) ?? [];
  const unsupportedAttempt = attemptState.unsupported.get(row.id);
  if (unsupportedAttempt) {
    return {
      commission: fallbackCommission(
        row as PipelineCommissionRow & { provider: PipelineProviderId },
        attemptRows,
        unsupportedAttempt,
      ),
      unsupported: true,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.state_json);
  } catch {
    parsed = null;
  }
  if (!validCommissionProjection(parsed)) {
    return {
      commission: fallbackCommission(
        row as PipelineCommissionRow & { provider: PipelineProviderId },
        attemptRows,
        "stored commission projection is unreadable",
      ),
      unsupported: true,
    };
  }
  if (
    parsed.id !== row.id ||
    parsed.taskId !== row.task_id ||
    parsed.provider !== row.provider ||
    parsed.repoRoot !== row.repo_root ||
    parsed.correlationId !== row.correlation_id
  ) {
    return {
      commission: fallbackCommission(
        row as PipelineCommissionRow & { provider: PipelineProviderId },
        attemptRows,
        "stored commission identity does not match its key columns",
      ),
      unsupported: true,
    };
  }
  return {
    commission: {
      ...parsed,
      blocker: parsed.blocker ?? null,
      capabilities: parsed.capabilities ?? {
        supported: true,
        readiness: false,
        worktreeRetirement: false,
        retainedReviewWorktrees: false,
        ownedAttempts: false,
      },
      integrationOwner: parsed.integrationOwner ?? null,
      readinessRequired: parsed.readinessRequired ?? false,
      readiness: parsed.readiness ?? null,
      failure: parsed.failure ?? null,
      retention: parsed.retention ?? null,
      retirement: parsed.retirement ?? null,
      successorCandidate: parsed.successorCandidate ? {
        ...parsed.successorCandidate,
        fingerprint: parsed.successorCandidate.fingerprint ?? "",
        validation: parsed.successorCandidate.validation ?? "invalid",
        validationReason: parsed.successorCandidate.validationReason === undefined
          ? "Refresh this legacy successor before adoption."
          : parsed.successorCandidate.validationReason,
        branch: parsed.successorCandidate.branch ?? null,
        planSlug: parsed.successorCandidate.planSlug ?? null,
        handoff: parsed.successorCandidate.handoff ?? null,
        evidenceCommit: parsed.successorCandidate.evidenceCommit ?? null,
        evidenceCommitProvenance:
          parsed.successorCandidate.evidenceCommitProvenance ?? null,
      } : null,
      recovery: parsed.recovery ?? null,
      projectionDrift: parsed.projectionDrift ?? null,
      authoringBranch: parsed.authoringBranch ?? parsed.handoff?.branch ?? null,
      planSlug: parsed.planSlug ?? parsed.handoff?.planSlug ?? null,
      attempts: attemptRows.map((attempt) => {
        const projected = parsed.attempts.find((entry) => entry.attempt === attempt.attempt);
        return projected ? { ...projected, ...attempt } : attempt;
      }),
      activeAttempt: row.active_attempt,
      linkedRun: row.run_slug
        ? { provider: row.provider, repoRoot: row.repo_root, slug: row.run_slug }
        : null,
    },
    unsupported: false,
  };
}

/** Load every durable commission, degrading one malformed projection without taking down boot. */
export function loadPipelineCommissions(): PipelineCommission[] {
  const attemptState = commissionAttemptsById();
  const rows = openDb()
    .prepare(
      `SELECT id, task_id, provider, repo_root, correlation_id, state_json, active_attempt,
              run_slug, created_at, updated_at
         FROM pipeline_commissions ORDER BY created_at, id`,
    )
    .all() as unknown as PipelineCommissionRow[];
  const out: PipelineCommission[] = [];
  let unsupported = 0;
  for (const row of rows) {
    const hydrated = hydratePipelineCommission(row, attemptState);
    if (hydrated.unsupported) unsupported += 1;
    if (hydrated.commission) out.push(hydrated.commission);
  }
  if (unsupported > 0) {
    console.warn(`[pipelines] found ${unsupported} unsupported commission row(s)`);
  }
  return out;
}

export function getPipelineCommission(id: string): PipelineCommission | null {
  const row = openDb()
    .prepare(
      `SELECT id, task_id, provider, repo_root, correlation_id, state_json, active_attempt,
              run_slug, created_at, updated_at
         FROM pipeline_commissions WHERE id = ?`,
    )
    .get(id) as unknown as PipelineCommissionRow | undefined;
  if (!row) return null;
  return hydratePipelineCommission(row, commissionAttemptsById(id)).commission;
}

export function pipelineCommissionForEngineerRun(engineerRunId: string): PipelineCommission | null {
  const row = openDb()
    .prepare(`SELECT commission_id FROM pipeline_commission_attempts WHERE engineer_run_id = ?`)
    .get(engineerRunId) as { commission_id: string } | undefined;
  return row ? getPipelineCommission(row.commission_id) : null;
}

/** Create one commission and its first reserved attempt in one durable task-binding write. */
export function createPipelineCommissionRow(
  commission: PipelineCommission,
  attempt: PipelineCommissionAttempt,
): void {
  const d = openDb();
  const ownsTransaction = !d.isTransaction;
  if (ownsTransaction) d.exec("BEGIN IMMEDIATE");
  try {
    const task = d.prepare(`SELECT repo_root FROM tasks WHERE id = ?`).get(commission.taskId) as
      | { repo_root: string }
      | undefined;
    if (!task) throw new Error(`pipeline commission task ${commission.taskId} does not exist`);
    if (task.repo_root !== commission.repoRoot) {
      throw new Error("pipeline commission repository does not match its task");
    }
    d.prepare(
      `INSERT INTO pipeline_commissions
         (id, task_id, provider, repo_root, correlation_id, state_json, active_attempt,
          run_slug, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      commission.id,
      commission.taskId,
      commission.provider,
      commission.repoRoot,
      commission.correlationId,
      pipelineCommissionStateJson(commission),
      commission.activeAttempt,
      commission.linkedRun?.slug ?? null,
      commission.createdAt,
      commission.updatedAt,
    );
    d.prepare(
      `INSERT INTO pipeline_commission_attempts
         (commission_id, attempt, origin, launch_key, engineer_run_id, previous_engineer_run_id,
          provider_revision, state, terminal_reason, evidence_commit,
          evidence_commit_provenance, evidence_frozen_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      commission.id,
      attempt.attempt,
      attempt.origin,
      attempt.launchKey,
      attempt.engineerRunId,
      attempt.previousEngineerRunId,
      attempt.providerRevision,
      attempt.state,
      attempt.terminalReason,
      attempt.evidenceCommit,
      attempt.evidenceCommitProvenance,
      attempt.evidenceFrozenAt,
      attempt.updatedAt,
    );
    d.prepare(
      `UPDATE tasks
          SET pipeline_commission_id = ?, pipeline_provider = NULL, pipeline_slug = NULL
        WHERE id = ?`,
    ).run(commission.id, commission.taskId);
    if (ownsTransaction) d.exec("COMMIT");
  } catch (err) {
    if (ownsTransaction) {
      try { d.exec("ROLLBACK"); } catch {}
    }
    throw err;
  }
}

/** Persist an explicit reserved-attempt transition, separate from event reduction. */
export function upsertPipelineCommissionAttempt(
  commission: PipelineCommission,
  attempt: PipelineCommissionAttempt,
): void {
  const d = openDb();
  const ownsTransaction = !d.isTransaction;
  if (ownsTransaction) d.exec("BEGIN IMMEDIATE");
  try {
    d.prepare(
      `INSERT INTO pipeline_commission_attempts
         (commission_id, attempt, origin, launch_key, engineer_run_id, previous_engineer_run_id,
          provider_revision, state, terminal_reason, evidence_commit,
          evidence_commit_provenance, evidence_frozen_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(commission_id, attempt) DO UPDATE SET
         origin=excluded.origin,
         engineer_run_id=excluded.engineer_run_id,
         previous_engineer_run_id=excluded.previous_engineer_run_id,
         provider_revision=excluded.provider_revision,
         state=excluded.state,
         terminal_reason=excluded.terminal_reason,
         evidence_commit=excluded.evidence_commit,
         evidence_commit_provenance=excluded.evidence_commit_provenance,
         evidence_frozen_at=excluded.evidence_frozen_at,
         updated_at=excluded.updated_at`,
    ).run(
      commission.id,
      attempt.attempt,
      attempt.origin,
      attempt.launchKey,
      attempt.engineerRunId,
      attempt.previousEngineerRunId,
      attempt.providerRevision,
      attempt.state,
      attempt.terminalReason,
      attempt.evidenceCommit,
      attempt.evidenceCommitProvenance,
      attempt.evidenceFrozenAt,
      attempt.updatedAt,
    );
    d.prepare(
      `UPDATE pipeline_commissions
          SET state_json = ?, active_attempt = ?, run_slug = ?, updated_at = ? WHERE id = ?`,
    ).run(
      pipelineCommissionStateJson(commission),
      commission.activeAttempt,
      commission.linkedRun?.slug ?? null,
      commission.updatedAt,
      commission.id,
    );
    d.prepare(
      `UPDATE tasks SET pipeline_provider = ?, pipeline_slug = ? WHERE id = ?`,
    ).run(
      commission.linkedRun?.provider ?? null,
      commission.linkedRun?.slug ?? null,
      commission.taskId,
    );
    if (ownsTransaction) d.exec("COMMIT");
  } catch (err) {
    if (ownsTransaction) {
      try { d.exec("ROLLBACK"); } catch {}
    }
    throw err;
  }
}

export type PipelineRecoveryDbResult =
  | { ok: true; commission: PipelineCommission; idempotent: boolean }
  | { ok: false; code: PipelineRecoveryResultCode; error: string };

function recoveryGuardMatches(
  commission: PipelineCommission,
  guard: PipelineRecoveryGuard,
): boolean {
  const attempt = commission.attempts.find((entry) => entry.attempt === guard.activeAttempt);
  return commission.id === guard.commissionId && commission.activeAttempt === guard.activeAttempt &&
    attempt?.engineerRunId === guard.engineerRunId &&
    attempt.providerRevision === guard.providerRevision;
}

function sameRecoveryPredecessor(
  commission: PipelineCommission,
  guard: PipelineRecoveryGuard,
  kind: "retry" | "adoption",
): boolean {
  const recovery = commission.recovery;
  return recovery?.kind === kind && recovery.predecessorAttempt === guard.activeAttempt &&
    recovery.predecessorEngineerRunId === guard.engineerRunId &&
    recovery.predecessorProviderRevision === guard.providerRevision;
}

/** Reserve exactly one Mission Control retry under a serialized predecessor guard. */
export function reservePipelineCommissionRetry(input: {
  guard: PipelineRecoveryGuard;
  launchKey: string;
  now?: number;
}): PipelineRecoveryDbResult {
  const d = openDb();
  const ownsTransaction = !d.isTransaction;
  if (ownsTransaction) d.exec("BEGIN IMMEDIATE");
  try {
    const held = getPipelineCommission(input.guard.commissionId);
    if (!held) {
      if (ownsTransaction) d.exec("ROLLBACK");
      return { ok: false, code: "stale_guard", error: "the Pipeline commission no longer exists" };
    }
    if (sameRecoveryPredecessor(held, input.guard, "retry")) {
      if (ownsTransaction) d.exec("COMMIT");
      return { ok: true, commission: held, idempotent: true };
    }
    if (!recoveryGuardMatches(held, input.guard)) {
      if (ownsTransaction) d.exec("ROLLBACK");
      return { ok: false, code: "stale_guard", error: "the failed Engineer attempt changed" };
    }
    const task = d.prepare(
      `SELECT status, repo_root, pipeline_commission_id FROM tasks WHERE id = ?`,
    ).get(held.taskId) as {
      status: string;
      repo_root: string;
      pipeline_commission_id: string | null;
    } | undefined;
    if (!task || task.pipeline_commission_id !== held.id || task.repo_root !== held.repoRoot ||
        !["running", "failed"].includes(task.status)) {
      if (ownsTransaction) d.exec("ROLLBACK");
      return { ok: false, code: "task_conflict", error: "the task no longer owns this Pipeline commission" };
    }
    const predecessor = held.attempts.find((entry) => entry.attempt === held.activeAttempt);
    if (held.lifecycle !== "failed" || predecessor?.state !== "failed" ||
        held.failure?.retryable !== true) {
      if (ownsTransaction) d.exec("ROLLBACK");
      return { ok: false, code: "not_retryable", error: "the active Engineer failure is not retryable" };
    }
    if (!held.capabilities?.readiness || !held.capabilities.ownedAttempts) {
      if (ownsTransaction) d.exec("ROLLBACK");
      return { ok: false, code: "unsupported_provider", error: "the provider cannot safely reserve owned recovery attempts" };
    }
    if (held.successorCandidate || pipelineRecoveryIsActive(held.recovery)) {
      if (ownsTransaction) d.exec("ROLLBACK");
      return { ok: false, code: "recovery_in_flight", error: "another Pipeline successor already exists" };
    }
    const now = input.now ?? Date.now();
    const attempt: PipelineCommissionAttempt = {
      attempt: predecessor.attempt + 1,
      origin: "mission_control",
      launchKey: input.launchKey,
      engineerRunId: null,
      previousEngineerRunId: predecessor.engineerRunId,
      providerRevision: 0,
      state: "reserved",
      terminalReason: null,
      evidenceCommit: null,
      evidenceCommitProvenance: null,
      evidenceFrozenAt: null,
      updatedAt: now,
    };
    const next: PipelineCommission = {
      ...held,
      lifecycle: "created",
      attempts: [...held.attempts, attempt].slice(-MAX_PIPELINE_COMMISSION_ATTEMPTS),
      activeAttempt: attempt.attempt,
      steps: held.steps.map((step) => ({ ...step, state: "pending" })),
      currentStep: null,
      project: null,
      authoringWorktree: null,
      authoringBranch: null,
      planSlug: null,
      handoff: null,
      readiness: null,
      failure: null,
      retention: null,
      retirement: null,
      successorCandidate: null,
      projectionDrift: null,
      linkedRun: null,
      blocker: null,
      error: null,
      recovery: {
        kind: "retry",
        predecessorAttempt: predecessor.attempt,
        predecessorEngineerRunId: predecessor.engineerRunId!,
        predecessorProviderRevision: predecessor.providerRevision,
        attempt: attempt.attempt,
        state: "reserved",
        candidateFingerprint: null,
        error: null,
        startedAt: now,
        updatedAt: now,
      },
      updatedAt: now,
    };
    upsertPipelineCommissionAttempt(next, attempt);
    if (ownsTransaction) d.exec("COMMIT");
    return { ok: true, commission: next, idempotent: false };
  } catch (error) {
    if (ownsTransaction) {
      try { d.exec("ROLLBACK"); } catch {}
    }
    throw error;
  }
}

/** Insert a validated provider successor before its existing journal is replayed. */
export function reservePipelineCommissionAdoption(input: {
  guard: PipelineRecoveryGuard;
  candidate: NonNullable<PipelineCommission["successorCandidate"]>;
  now?: number;
}): PipelineRecoveryDbResult {
  const d = openDb();
  const ownsTransaction = !d.isTransaction;
  if (ownsTransaction) d.exec("BEGIN IMMEDIATE");
  try {
    const held = getPipelineCommission(input.guard.commissionId);
    if (!held) {
      if (ownsTransaction) d.exec("ROLLBACK");
      return { ok: false, code: "stale_guard", error: "the Pipeline commission no longer exists" };
    }
    if (sameRecoveryPredecessor(held, input.guard, "adoption")) {
      if (held.recovery?.candidateFingerprint !== input.candidate.fingerprint) {
        if (ownsTransaction) d.exec("ROLLBACK");
        return { ok: false, code: "candidate_changed", error: "the provider successor changed during adoption" };
      }
      if (ownsTransaction) d.exec("COMMIT");
      return { ok: true, commission: held, idempotent: true };
    }
    if (!recoveryGuardMatches(held, input.guard)) {
      if (ownsTransaction) d.exec("ROLLBACK");
      return { ok: false, code: "stale_guard", error: "the failed Engineer attempt changed" };
    }
    const task = d.prepare(
      `SELECT status, repo_root, pipeline_commission_id FROM tasks WHERE id = ?`,
    ).get(held.taskId) as {
      status: string;
      repo_root: string;
      pipeline_commission_id: string | null;
    } | undefined;
    if (!task || task.pipeline_commission_id !== held.id || task.repo_root !== held.repoRoot ||
        !["running", "failed"].includes(task.status)) {
      if (ownsTransaction) d.exec("ROLLBACK");
      return { ok: false, code: "task_conflict", error: "the task no longer owns this Pipeline commission" };
    }
    const predecessor = held.attempts.find((entry) => entry.attempt === held.activeAttempt);
    const candidate = held.successorCandidate;
    if (!predecessor?.engineerRunId || predecessor.state !== "failed" ||
        !candidate || candidate.validation !== "valid") {
      if (ownsTransaction) d.exec("ROLLBACK");
      return { ok: false, code: "lineage_mismatch", error: "no validated direct successor is available" };
    }
    if (candidate.fingerprint !== input.candidate.fingerprint ||
        candidate.engineerRunId !== input.candidate.engineerRunId ||
        candidate.providerRevision !== input.candidate.providerRevision) {
      if (ownsTransaction) d.exec("ROLLBACK");
      return { ok: false, code: "candidate_changed", error: "the provider successor changed during adoption" };
    }
    const now = input.now ?? Date.now();
    const attempt: PipelineCommissionAttempt = {
      attempt: candidate.attempt,
      origin: "provider_reconciled",
      launchKey: candidate.attemptKey,
      engineerRunId: candidate.engineerRunId,
      previousEngineerRunId: candidate.previousEngineerRunId,
      providerRevision: 0,
      state: "reserved",
      terminalReason: null,
      evidenceCommit: candidate.evidenceCommit ?? null,
      evidenceCommitProvenance: candidate.evidenceCommitProvenance ?? null,
      evidenceFrozenAt: candidate.evidenceCommit ? now : null,
      updatedAt: now,
    };
    const next: PipelineCommission = {
      ...held,
      lifecycle: "created",
      attempts: [...held.attempts, attempt].slice(-MAX_PIPELINE_COMMISSION_ATTEMPTS),
      activeAttempt: attempt.attempt,
      steps: held.steps.map((step) => ({ ...step, state: "pending" })),
      currentStep: null,
      project: null,
      authoringWorktree: null,
      authoringBranch: null,
      planSlug: null,
      handoff: null,
      readiness: null,
      failure: null,
      retention: null,
      retirement: null,
      projectionDrift: null,
      linkedRun: null,
      blocker: null,
      error: null,
      recovery: {
        kind: "adoption",
        predecessorAttempt: predecessor.attempt,
        predecessorEngineerRunId: predecessor.engineerRunId,
        predecessorProviderRevision: predecessor.providerRevision,
        attempt: attempt.attempt,
        state: "adoption_replaying",
        candidateFingerprint: candidate.fingerprint ?? null,
        error: null,
        startedAt: now,
        updatedAt: now,
      },
      updatedAt: now,
    };
    upsertPipelineCommissionAttempt(next, attempt);
    if (ownsTransaction) d.exec("COMMIT");
    return { ok: true, commission: next, idempotent: false };
  } catch (error) {
    if (ownsTransaction) {
      try { d.exec("ROLLBACK"); } catch {}
    }
    throw error;
  }
}

/** Advance only the bounded saga cursor for one already-reserved attempt. */
export function updatePipelineCommissionRecovery(input: {
  commissionId: string;
  attempt: number;
  expectedState?: NonNullable<PipelineCommission["recovery"]>["state"];
  state: NonNullable<PipelineCommission["recovery"]>["state"];
  error?: string | null;
  clearCandidate?: boolean;
  now?: number;
}): PipelineCommission | null {
  const d = openDb();
  const ownsTransaction = !d.isTransaction;
  if (ownsTransaction) d.exec("BEGIN IMMEDIATE");
  try {
    const held = getPipelineCommission(input.commissionId);
    const attempt = held?.attempts.find((entry) => entry.attempt === input.attempt);
    if (
      !held?.recovery || held.recovery.attempt !== input.attempt || !attempt ||
      (input.expectedState !== undefined && held.recovery.state !== input.expectedState)
    ) {
      if (ownsTransaction) d.exec("ROLLBACK");
      return null;
    }
    const now = input.now ?? Date.now();
    const next: PipelineCommission = {
      ...held,
      successorCandidate: input.clearCandidate ? null : held.successorCandidate,
      recovery: {
        ...held.recovery,
        state: input.state,
        error: input.error === undefined ? held.recovery.error : input.error?.slice(0, 500) ?? null,
        updatedAt: now,
      },
      updatedAt: now,
    };
    upsertPipelineCommissionAttempt(next, attempt);
    if (ownsTransaction) d.exec("COMMIT");
    return next;
  } catch (error) {
    if (ownsTransaction) {
      try { d.exec("ROLLBACK"); } catch {}
    }
    throw error;
  }
}

export type PipelineEvidenceAdvance = "stored" | "stale" | "frozen";

/**
 * Advance one attempt's immutable Git evidence with predecessor-and-freeze compare-and-swap.
 * Validation of repository identity and ancestry belongs to the workspace resolver; this
 * function owns only the serialized database boundary.
 */
export function advancePipelineCommissionEvidence(input: {
  commissionId: string;
  attempt: number;
  previousCommit: string | null;
  commit: string;
  provenance: PipelineCommissionAttempt["evidenceCommitProvenance"];
  frozenAt?: number | null;
}): PipelineEvidenceAdvance {
  const d = openDb();
  const ownsTransaction = !d.isTransaction;
  if (ownsTransaction) d.exec("BEGIN IMMEDIATE");
  try {
    const current = d.prepare(
      `SELECT evidence_commit, evidence_frozen_at
         FROM pipeline_commission_attempts
        WHERE commission_id = ? AND attempt = ?`,
    ).get(input.commissionId, input.attempt) as {
      evidence_commit: string | null;
      evidence_frozen_at: number | null;
    } | undefined;
    if (!current || current.evidence_commit !== input.previousCommit) {
      if (ownsTransaction) d.exec("ROLLBACK");
      return "stale";
    }
    if (current.evidence_frozen_at !== null) {
      if (ownsTransaction) d.exec("ROLLBACK");
      return "frozen";
    }
    const changed = d.prepare(
      `UPDATE pipeline_commission_attempts
          SET evidence_commit = ?, evidence_commit_provenance = ?, evidence_frozen_at = ?
        WHERE commission_id = ? AND attempt = ?
          AND evidence_frozen_at IS NULL
          AND ((?6 IS NULL AND evidence_commit IS NULL) OR evidence_commit = ?6)`,
    ).run(
      input.commit,
      input.provenance,
      input.frozenAt ?? null,
      input.commissionId,
      input.attempt,
      input.previousCommit,
    );
    if (Number(changed.changes) !== 1) {
      if (ownsTransaction) d.exec("ROLLBACK");
      return "stale";
    }
    const commission = getPipelineCommission(input.commissionId);
    if (!commission) throw new Error(`pipeline commission ${input.commissionId} disappeared`);
    d.prepare(`UPDATE pipeline_commissions SET state_json = ? WHERE id = ?`).run(
      pipelineCommissionStateJson(commission),
      input.commissionId,
    );
    if (ownsTransaction) d.exec("COMMIT");
    return "stored";
  } catch (error) {
    if (ownsTransaction) {
      try { d.exec("ROLLBACK"); } catch {}
    }
    throw error;
  }
}

export type PipelineCommissionEventCommit = "stored" | "duplicate" | "stale" | "conflict";

/**
 * Commit one already-reduced provider event. Revision compare, evidence append, attempt cursor,
 * projection, exact task run link, and cap all share one transaction.
 */
export function commitPipelineCommissionEvent(input: {
  previousRevision: number;
  attempt: PipelineCommissionAttempt;
  commission: PipelineCommission;
  kind: string;
  body: Record<string, unknown>;
  observedAt: number;
}): PipelineCommissionEventCommit {
  const d = openDb();
  const ownsTransaction = !d.isTransaction;
  if (ownsTransaction) d.exec("BEGIN IMMEDIATE");
  try {
    const current = d.prepare(
      `SELECT provider_revision, evidence_commit, evidence_commit_provenance,
              evidence_frozen_at
         FROM pipeline_commission_attempts
        WHERE commission_id = ? AND attempt = ?`,
    ).get(input.commission.id, input.attempt.attempt) as {
      provider_revision: number;
      evidence_commit: string | null;
      evidence_commit_provenance: PipelineCommissionAttempt["evidenceCommitProvenance"];
      evidence_frozen_at: number | null;
    } | undefined;
    if (!current) {
      if (ownsTransaction) d.exec("ROLLBACK");
      return "conflict";
    }
    if (input.attempt.providerRevision <= current.provider_revision) {
      const duplicate = d.prepare(
        `SELECT body FROM pipeline_commission_events
          WHERE commission_id = ? AND engineer_attempt = ? AND provider_revision = ?`,
      ).get(
        input.commission.id,
        input.attempt.attempt,
        input.attempt.providerRevision,
      ) as { body: string } | undefined;
      if (ownsTransaction) d.exec("ROLLBACK");
      return duplicate && duplicate.body === JSON.stringify(input.body) ? "duplicate" : "stale";
    }
    if (
      current.provider_revision !== input.previousRevision ||
      input.attempt.providerRevision !== input.previousRevision + 1
    ) {
      if (ownsTransaction) d.exec("ROLLBACK");
      return "conflict";
    }
    const head = d.prepare(
      `SELECT COALESCE(MAX(seq), 0) AS top FROM pipeline_commission_events WHERE commission_id = ?`,
    ).get(input.commission.id) as { top: number } | undefined;
    const seq = Number(head?.top ?? 0) + 1;
    d.prepare(
      `INSERT INTO pipeline_commission_events
         (commission_id, seq, engineer_attempt, provider_revision, kind, body, observed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.commission.id,
      seq,
      input.attempt.attempt,
      input.attempt.providerRevision,
      input.kind,
      JSON.stringify(input.body),
      input.observedAt,
    );
    const committedAttempt: PipelineCommissionAttempt = {
      ...input.attempt,
      evidenceCommit: current.evidence_commit ?? input.attempt.evidenceCommit,
      evidenceCommitProvenance:
        current.evidence_commit_provenance ?? input.attempt.evidenceCommitProvenance,
      evidenceFrozenAt:
        current.evidence_frozen_at ?? input.attempt.evidenceFrozenAt,
    };
    const committedCommission: PipelineCommission = {
      ...input.commission,
      attempts: input.commission.attempts.map((attempt) =>
        attempt.attempt === committedAttempt.attempt ? committedAttempt : attempt,
      ),
    };
    d.prepare(
      `UPDATE pipeline_commission_attempts
          SET engineer_run_id = ?, previous_engineer_run_id = ?, provider_revision = ?,
              state = ?, terminal_reason = ?, evidence_commit = ?,
              evidence_commit_provenance = ?, evidence_frozen_at = ?, updated_at = ?
        WHERE commission_id = ? AND attempt = ?`,
    ).run(
      committedAttempt.engineerRunId,
      committedAttempt.previousEngineerRunId,
      committedAttempt.providerRevision,
      committedAttempt.state,
      committedAttempt.terminalReason,
      committedAttempt.evidenceCommit,
      committedAttempt.evidenceCommitProvenance,
      committedAttempt.evidenceFrozenAt,
      committedAttempt.updatedAt,
      input.commission.id,
      committedAttempt.attempt,
    );
    d.prepare(
      `UPDATE pipeline_commissions
          SET state_json = ?, active_attempt = ?, run_slug = ?, updated_at = ? WHERE id = ?`,
    ).run(
      pipelineCommissionStateJson(committedCommission),
      committedCommission.activeAttempt,
      committedCommission.linkedRun?.slug ?? null,
      committedCommission.updatedAt,
      committedCommission.id,
    );
    d.prepare(
      `UPDATE tasks SET pipeline_provider = ?, pipeline_slug = ? WHERE id = ?`,
    ).run(
      input.commission.linkedRun?.provider ?? null,
      input.commission.linkedRun?.slug ?? null,
      input.commission.taskId,
    );
    d.prepare(
      `DELETE FROM pipeline_commission_events
        WHERE commission_id = ? AND seq <= ?`,
    ).run(input.commission.id, seq - MAX_PIPELINE_COMMISSION_EVENTS);
    if (ownsTransaction) d.exec("COMMIT");
    return "stored";
  } catch (err) {
    if (ownsTransaction) {
      try { d.exec("ROLLBACK"); } catch {}
    }
    throw err;
  }
}

export function countPipelineCommissionEvents(commissionId: string): number {
  const row = openDb()
    .prepare(`SELECT COUNT(*) AS n FROM pipeline_commission_events WHERE commission_id = ?`)
    .get(commissionId) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

export function deletePipelineCommissionRow(id: string): void {
  const d = openDb();
  const ownsTransaction = !d.isTransaction;
  if (ownsTransaction) d.exec("BEGIN IMMEDIATE");
  try {
    d.prepare(`UPDATE tasks SET pipeline_commission_id = NULL WHERE pipeline_commission_id = ?`).run(id);
    d.prepare(`DELETE FROM pipeline_commission_events WHERE commission_id = ?`).run(id);
    d.prepare(`DELETE FROM pipeline_commission_attempts WHERE commission_id = ?`).run(id);
    d.prepare(`DELETE FROM pipeline_commissions WHERE id = ?`).run(id);
    if (ownsTransaction) d.exec("COMMIT");
  } catch (err) {
    if (ownsTransaction) {
      try { d.exec("ROLLBACK"); } catch {}
    }
    throw err;
  }
}

// ---- the pipeline event ledger ----
//
// Read the `pipeline_events` CREATE TABLE above before touching any of this. The one rule
// that is not obvious from the DDL: nothing in the projection is DERIVED from this table.
// A run's cost, group, steps and halt all come from the engine's own files by way of the
// tail and the state readers, exactly as they did before this table existed. That is what
// makes a duplicate row here a wart rather than a wrong number, and it is why the ledger
// could be dropped whole without the dashboard changing what it says.

/** How many events one run keeps. Older ones are trimmed as newer ones arrive. */
export const MAX_PIPELINE_EVENTS_PER_RUN = 2000;

/** Which path first observed an event. */
export type PipelineEventSource = "tail" | "ingest";

/** One engine event, in the shape the ledger stores it. */
export interface PipelineEventInput {
  /** The engine's discriminant, or null for a record that names none. */
  kind: string | null;
  /** The writer's own ISO-8601 instant, or null. */
  ts: string | null;
  /** The producer's own coordinate - a byte offset, or the envelope's `seq`. */
  producerSeq: number | null;
  /** The record itself, as the producer wrote it. */
  body: Record<string, unknown>;
}

/** One stored ledger row, for the readers that walk a run's history. */
export interface PipelineEventRow {
  seq: number;
  kind: string;
  ts: string | null;
  source: PipelineEventSource;
  producerSeq: number | null;
  /**
   * The other path's coordinate, once it has seen this event, and null until then.
   *
   * The honest answer to "did both paths see this one", which `source` cannot give: null on a
   * pushed event means a kind conductor never wrote to a file, and null on a tailed event
   * means one the plugin never delivered.
   */
  alsoSeq: number | null;
  body: Record<string, unknown>;
  receivedAt: number;
}

/**
 * Fields a WRITER adds to an event, which are therefore not part of its identity.
 *
 * This is the load-bearing list, and it was measured rather than guessed: ai-conductor's
 * `EventPersister` does not write the event it was handed. It writes
 * `{ ...event, activeInterval?, observedIntervals?, ts }` - a stamped instant plus the
 * durations it measured while holding the event. So the record in `events.jsonl` and the
 * record on the bus are DIFFERENT OBJECTS describing one event, and a hash over either one
 * whole can never match the other.
 *
 * Stripping them is not a workaround for that; it is the definition it forces into the open.
 * The identity of an event is what the engine emitted. When it was written down, and how
 * long the writer had been holding it, are facts about the observation.
 *
 * The cost is stated rather than hidden: two events in one run that are byte-identical once
 * these are removed - a `step_started` for a step that was retried, say - are one fingerprint.
 * That is why the fingerprint is not the whole of convergence. `also_seq` carries the rest,
 * so a repeat is kept as its own row instead of being read as an event already stored; see
 * `appendPipelineEvents`. If conductor ever stamps a sequence number on persisted events
 * (proposed alongside the visualizer wiring upstream), the identity becomes exact by itself
 * and both this list and the claim can go.
 */
const OBSERVATION_ONLY_FIELDS = ["ts", "activeInterval", "observedIntervals"] as const;

/**
 * The identity of an EVENT, as against the identity of one observation of it.
 *
 * Keys are sorted at every level before hashing, because the two paths do not build the
 * object the same way: the tail gets it back from `JSON.parse` of a line the engine wrote,
 * and the plugin hands over an object the engine's own bus constructed. Both round-trip to
 * the same *values*; only the key order is an accident of construction, and a hash over
 * `JSON.stringify` alone would make that accident decide whether an event is a duplicate.
 *
 * This is a convergence aid and never a validity check. Two observations that hash apart
 * cost one extra row and nothing else - see the section header.
 */
function pipelineEventFingerprint(body: Record<string, unknown>): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (typeof value === "object" && value !== null) {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(value as Record<string, unknown>).sort()) {
        out[key] = canonical((value as Record<string, unknown>)[key]);
      }
      return out;
    }
    return value;
  };
  const stripped: Record<string, unknown> = { ...body };
  for (const field of OBSERVATION_ONLY_FIELDS) delete stripped[field];
  return createHash("sha256").update(JSON.stringify(canonical(stripped))).digest("hex");
}

/**
 * Append what one path observed of one run, and say how much of it was new.
 *
 * Every event takes one of three outcomes, decided in this order:
 *
 *  1. **This path has already recorded it**, under this very coordinate - a re-read of a
 *     replaced `events.jsonl` from byte zero, or a batch the plugin re-sent after a failed
 *     delivery. Nothing is stored and nothing is claimed.
 *  2. **The other path recorded it and this one had not been counted.** The oldest such row
 *     is claimed by stamping this coordinate into `also_seq`. One event, one row, seen twice.
 *  3. **Otherwise it is an occurrence nobody has recorded**, and it gets a row.
 *
 * Rule 2 is what keeps convergence exact while rule 3 keeps a REPEAT. Those two pull against
 * each other - conductor stamps no sequence number, so a retried step emits a record
 * byte-identical to its first attempt - and a fingerprint comparison alone has to answer both
 * with one verdict. Claiming is what separates them: a row may be converged onto once, so the
 * second occurrence finds nothing to claim and is stored. See `also_seq` in the DDL.
 *
 * An event that converges does not consume an ordinal, so `seq` stays gapless and means "the
 * Nth distinct occurrence Mission Control has recorded for this run". `INSERT OR IGNORE`
 * rather than a named `ON CONFLICT` target, deliberately: two UNIQUE indexes have to hold at
 * once - the key, and the observation - and a bare ignore is the only form that answers to
 * both.
 *
 * One transaction for the batch, because a first pass over an existing ledger is up to a few
 * thousand rows and a commit each would be a few thousand fsyncs.
 */
export function appendPipelineEvents(
  provider: PipelineProviderId,
  repoRoot: string,
  slug: string,
  source: PipelineEventSource,
  events: readonly PipelineEventInput[],
  now = Date.now(),
): number {
  if (events.length === 0) return 0;
  const d = openDb();
  const ownsTransaction = !d.isTransaction;
  if (ownsTransaction) d.exec("BEGIN IMMEDIATE");
  try {
    const head = d
      .prepare(
        `SELECT COALESCE(MAX(seq), 0) AS top FROM pipeline_events
          WHERE provider = ? AND repo_root = ? AND slug = ?`,
      )
      .get(provider, repoRoot, slug) as unknown as { top: number } | undefined;
    let next = Number(head?.top ?? 0);
    const insert = d.prepare(
      `INSERT OR IGNORE INTO pipeline_events
         (provider, repo_root, slug, seq, kind, ts, source, producer_seq, also_seq, fingerprint,
          body, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    );
    /** Rule 1: this path's own coordinate for this event is already on a row. */
    const recorded = d.prepare(
      `SELECT 1 AS hit FROM pipeline_events
        WHERE provider = ? AND repo_root = ? AND slug = ? AND fingerprint = ?
          AND (CASE WHEN source = ? THEN producer_seq ELSE also_seq END) = ?
        LIMIT 1`,
    );
    /** Rule 1 for a producer that offered no coordinate at all - see below. */
    const anyRow = d.prepare(
      `SELECT 1 AS hit FROM pipeline_events
        WHERE provider = ? AND repo_root = ? AND slug = ? AND fingerprint = ? LIMIT 1`,
    );
    /** Rule 2: the oldest occurrence the other path recorded and this one has not claimed. */
    const claimable = d.prepare(
      `SELECT seq FROM pipeline_events
        WHERE provider = ? AND repo_root = ? AND slug = ? AND fingerprint = ?
          AND source <> ? AND also_seq IS NULL
        ORDER BY seq LIMIT 1`,
    );
    const claim = d.prepare(
      `UPDATE pipeline_events SET also_seq = ?
        WHERE provider = ? AND repo_root = ? AND slug = ? AND seq = ?`,
    );
    let stored = 0;
    for (const event of events) {
      const fingerprint = pipelineEventFingerprint(event.body);
      const at = event.producerSeq;
      if (at === null) {
        // No coordinate, so this path cannot tell its own repeat from its own re-offer, and
        // converging on the fingerprint alone is the only honest answer left - which is what
        // every observation did before repeats were kept. Neither producer here is in this
        // case: the tail's coordinate is a byte offset and the plugin's envelope requires a
        // `seq`, so this is the branch for a producer that has not been written yet.
        if (anyRow.get(provider, repoRoot, slug, fingerprint)) continue;
      } else {
        if (recorded.get(provider, repoRoot, slug, fingerprint, source, at)) continue;
        const row = claimable.get(provider, repoRoot, slug, fingerprint, source) as unknown as
          | { seq: number }
          | undefined;
        if (row) {
          claim.run(at, provider, repoRoot, slug, Number(row.seq));
          continue;
        }
      }
      const result = insert.run(
        provider,
        repoRoot,
        slug,
        next + 1,
        event.kind && event.kind !== "" ? event.kind : "unknown",
        event.ts,
        source,
        at,
        fingerprint,
        JSON.stringify(event.body),
        now,
      );
      if (Number(result.changes) > 0) {
        next += 1;
        stored += 1;
      }
    }
    if (stored > 0) {
      // Bounded by the runs that exist, not by uptime. The cap is per run and the trim runs
      // only on a batch that actually stored something, so a quiet ledger costs no DELETE.
      d.prepare(
        `DELETE FROM pipeline_events
          WHERE provider = ? AND repo_root = ? AND slug = ? AND seq <= ?`,
      ).run(provider, repoRoot, slug, next - MAX_PIPELINE_EVENTS_PER_RUN);
    }
    if (ownsTransaction) d.exec("COMMIT");
    return stored;
  } catch (err) {
    if (ownsTransaction) {
      try {
        d.exec("ROLLBACK");
      } catch {}
    }
    throw err;
  }
}

/** One run's observed history, oldest first. Bounded by `limit`, newest kept. */
export function pipelineEvents(
  provider: PipelineProviderId,
  repoRoot: string,
  slug: string,
  limit = MAX_PIPELINE_EVENTS_PER_RUN,
): PipelineEventRow[] {
  const rows = openDb()
    .prepare(
      `SELECT seq, kind, ts, source, producer_seq, also_seq, body, received_at
         FROM pipeline_events
        WHERE provider = ? AND repo_root = ? AND slug = ?
        ORDER BY seq DESC LIMIT ?`,
    )
    .all(provider, repoRoot, slug, limit) as unknown as Array<{
    seq: number;
    kind: string;
    ts: string | null;
    source: string;
    producer_seq: number | null;
    also_seq: number | null;
    body: string;
    received_at: number;
  }>;
  const out: PipelineEventRow[] = [];
  for (const row of rows.reverse()) {
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(row.body);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
      body = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    out.push({
      seq: row.seq,
      kind: row.kind,
      ts: row.ts,
      source: row.source === "ingest" ? "ingest" : "tail",
      producerSeq: row.producer_seq,
      alsoSeq: row.also_seq,
      body,
      receivedAt: row.received_at,
    });
  }
  return out;
}

/** How many events one run's ledger holds. For the tests and the health line. */
export function countPipelineEvents(
  provider: PipelineProviderId,
  repoRoot: string,
  slug: string,
): number {
  const row = openDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM pipeline_events
        WHERE provider = ? AND repo_root = ? AND slug = ?`,
    )
    .get(provider, repoRoot, slug) as unknown as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

/**
 * Retire one run's ledger.
 *
 * Called wherever the run itself is retired, and that pairing is the whole retention story:
 * the ledger describes runs, so it lives exactly as long as they do. Separate from
 * `deletePipelineRunRow` rather than folded into it because the projection is a cache that
 * is legitimately rebuilt from files, and a rebuild must not throw away the observed history
 * of runs that are still there.
 */
export function deletePipelineEventsForRun(
  provider: PipelineProviderId,
  repoRoot: string,
  slug: string,
): void {
  openDb()
    .prepare(`DELETE FROM pipeline_events WHERE provider = ? AND repo_root = ? AND slug = ?`)
    .run(provider, repoRoot, slug);
}

/**
 * Every slug this repository has ledger rows under.
 *
 * Retirement's own question, and it has to be asked of the LEDGER rather than of the
 * projection's cursors. A cursor exists only once a pass has read a run's files; a pushed
 * event can be accepted for a run that is torn down before that pass ever happens. Walking
 * cursors alone would leave those rows with nothing that could ever visit them, so this is
 * what makes "bounded by the runs that exist" true for rows that arrived by either path.
 */
export function pipelineEventSlugs(
  provider: PipelineProviderId,
  repoRoot: string,
): string[] {
  return openDb()
    .prepare(`SELECT DISTINCT slug FROM pipeline_events WHERE provider = ? AND repo_root = ?`)
    .all(provider, repoRoot)
    .map((row) => String((row as { slug: unknown }).slug));
}

/** Retire a whole repository's ledger - its consent was withdrawn. */
export function deletePipelineEventsForRepo(
  provider: PipelineProviderId,
  repoRoot: string,
): void {
  openDb()
    .prepare(`DELETE FROM pipeline_events WHERE provider = ? AND repo_root = ?`)
    .run(provider, repoRoot);
}

/**
 * Run `fn` inside one SQLite transaction, rolling back if it throws.
 *
 * Written for ingest, where the seen row and the task row have to land together: a task
 * with no seen row is re-filed on every sweep forever, and a seen row with no task is an
 * item silently swallowed. Neither is fixed by retrying, so they are not allowed to
 * happen separately.
 */
export function inTransaction<T>(fn: () => T): T {
  const d = openDb();
  d.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    d.exec("COMMIT");
    return out;
  } catch (err) {
    // Guarded like `reorderQueueItems`': if the BEGIN itself never took there is no
    // transaction to roll back, and an unguarded ROLLBACK throws over the original
    // error - which is the one the caller needs to see.
    try {
      d.exec("ROLLBACK");
    } catch {}
    throw err;
  }
}

// ---- Foreman session notes ----

interface SessionNoteRow {
  note_key: string;
  purpose: string | null;
  brief: string | null;
  recommendation: string | null;
  disposition: string;
  last_action: string | null;
  handled_marker: string | null;
  updated_at: number;
}

function rowToNote(r: SessionNoteRow): SessionNote {
  return {
    noteKey: r.note_key,
    purpose: r.purpose,
    brief: r.brief,
    recommendation: r.recommendation,
    disposition: r.disposition as NoteDisposition,
    lastAction: r.last_action,
    handledMarker: r.handled_marker,
    updatedAt: r.updated_at,
  };
}

export function upsertSessionNote(n: SessionNote): void {
  openDb()
    .prepare(
      `INSERT INTO session_notes (
         note_key, purpose, brief, recommendation, disposition, last_action, handled_marker, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(note_key) DO UPDATE SET
         purpose=excluded.purpose, brief=excluded.brief, recommendation=excluded.recommendation,
         disposition=excluded.disposition, last_action=excluded.last_action,
         handled_marker=excluded.handled_marker, updated_at=excluded.updated_at`,
    )
    .run(
      n.noteKey, n.purpose, n.brief, n.recommendation, n.disposition, n.lastAction,
      n.handledMarker, n.updatedAt,
    );
}

export function getSessionNote(noteKey: string): SessionNote | undefined {
  const r = openDb().prepare(`SELECT * FROM session_notes WHERE note_key = ?`).get(noteKey) as
    | unknown as SessionNoteRow | undefined;
  return r ? rowToNote(r) : undefined;
}

/** All notes, reloaded into the registry on start so Purpose survives a restart. */
export function loadSessionNotes(): SessionNote[] {
  const rows = openDb()
    .prepare(`SELECT * FROM session_notes ORDER BY updated_at DESC`)
    .all() as unknown as SessionNoteRow[];
  return rows.map(rowToNote);
}

// ---- session goals ----

interface SessionGoalRow {
  handoff_released_at: number | null;
  deliverable_updated_at: number | null;
  latest_prompt_accepted_at: number | null;
  context_policy: number | null;
  context_pending: number | null;
  recent_prompts: string | null;
  opening_prompt: string | null;
  note_key: string;
  text: string | null;
  source: string | null;
  objective: string | null;
  prompt: string | null;
  focus: string | null;
  relationship: string | null;
  rationale: string | null;
  objective_version: number;
  prompt_revision: number;
  resolved_prompt_revision: number;
  pending_prompts: string;
  updated_at: number;
}

function pendingGoalPrompts(r: SessionGoalRow): SessionGoal["pendingPrompts"] {
  const promptRevision = r.prompt_revision || (r.prompt ? 1 : 0);
  const resolvedRevision =
    r.resolved_prompt_revision || (r.prompt && r.source === "model" ? 1 : 0);
  try {
    const parsed = JSON.parse(r.pending_prompts || "[]") as unknown;
    if (Array.isArray(parsed)) {
      const valid = parsed.flatMap((entry) => {
        if (!entry || typeof entry !== "object") return [];
        const { revision, prompt, acceptedAt } = entry as { revision?: unknown; prompt?: unknown; acceptedAt?: unknown };
        return Number.isInteger(revision) && Number(revision) > 0 &&
          (typeof prompt === "string" || prompt === null)
          ? [{ revision: Number(revision), prompt,
            ...(typeof acceptedAt === "number" && Number.isSafeInteger(acceptedAt) ? { acceptedAt } : {}),
          }]
          : [];
      });
      const unresolved = valid
        .filter((entry) => entry.revision > resolvedRevision && entry.revision <= promptRevision)
        .sort((a, b) => a.revision - b.revision)
        .filter((entry, index, entries) => index === 0 || entry.revision !== entries[index - 1]!.revision);
      if (unresolved.length > 0) return unresolved;
    }
  } catch {
    // Fall through to the conservative legacy reconstruction below.
  }

  if (promptRevision <= resolvedRevision) return [];
  if (promptRevision === resolvedRevision + 1) {
    return [{ revision: promptRevision, prompt: r.prompt }];
  }
  // Older builds retained only the latest prompt. The missing earlier instruction cannot be
  // reconstructed safely, so preserve an unresolved barrier instead of allowing the latest
  // prompt to mark the whole gap complete against a potentially stale objective.
  return [
    { revision: resolvedRevision + 1, prompt: null },
    ...(r.prompt ? [{ revision: promptRevision, prompt: r.prompt }] : []),
  ];
}

/**
 * `{ since, entries }`, or a bare entry list. A malformed or legacy value reads as empty:
 * provenance this build did not write is unknown, which `promptProvenance` treats as incomplete.
 */
function recentGoalPrompts(raw: string | null): { recentPrompts?: GoalRecentPrompt[]; recentPromptsSince?: number } {
  try {
    const value = JSON.parse(raw || "[]") as unknown;
    const record = value && typeof value === "object" && !Array.isArray(value)
      ? value as { since?: unknown; entries?: unknown } : { entries: value };
    const parsed = record.entries;
    if (!Array.isArray(parsed)) return {};
    const since = Number.isSafeInteger(record.since) ? { recentPromptsSince: record.since as number } : {};
    const valid = parsed.flatMap((entry): GoalRecentPrompt[] => {
      const { revision, digest, acceptedAt } = (entry ?? {}) as Partial<GoalRecentPrompt>;
      return Number.isSafeInteger(revision) && Number(revision) > 0 && typeof digest === "string" &&
        Number.isSafeInteger(acceptedAt) ? [{ revision: revision!, digest, acceptedAt: acceptedAt! }] : [];
    });
    return valid.length ? { recentPrompts: valid, ...since } : {};
  } catch {
    return {};
  }
}

function rowToGoal(r: SessionGoalRow): SessionGoal {
  return {
    noteKey: r.note_key,
    text: r.text,
    // Narrowed, not cast blind: a row written by a newer build (or hand-edited) could carry
    // a source this build doesn't know, and typing it as one we do would put an unrenderable
    // value on a card. An unknown source reads as "no source", which the UI handles already.
    source: r.source === "heuristic" || r.source === "model" ? r.source : null,
    objective: r.objective ?? r.text ?? r.prompt,
    openingPrompt: r.opening_prompt ?? null,
    prompt: r.prompt,
    focus: r.focus,
    relationship:
      r.relationship === "initial" || r.relationship === "steer" ||
        r.relationship === "amend" || r.relationship === "replace" ||
        r.relationship === "unclear"
        ? r.relationship
        : null,
    rationale: r.rationale,
    objectiveVersion: r.objective_version || (r.text || r.prompt ? 1 : 0),
    promptRevision: r.prompt_revision || (r.prompt ? 1 : 0),
    resolvedPromptRevision:
      r.resolved_prompt_revision || (r.prompt && r.source === "model" ? 1 : 0),
    pendingPrompts: pendingGoalPrompts(r),
    ...(r.latest_prompt_accepted_at === null ? {} : { latestPromptAcceptedAt: r.latest_prompt_accepted_at }),
    ...(Number.isSafeInteger(r.context_policy) ? { contextPolicy: r.context_policy! } : {}),
    ...(r.context_pending === 1 ? { contextPending: true as const } : {}),
    ...recentGoalPrompts(r.recent_prompts),
    ...(r.handoff_released_at === null ? {} : { handoffReleasedAt: r.handoff_released_at }),
    ...(r.deliverable_updated_at === null ? {} : { deliverableUpdatedAt: r.deliverable_updated_at }),
    updatedAt: r.updated_at,
  };
}

export function upsertSessionGoal(g: SessionGoal): void {
  openDb()
    .prepare(
      `INSERT INTO session_goals
         (note_key, text, source, objective, opening_prompt, prompt, focus, relationship, rationale,
          objective_version, prompt_revision, resolved_prompt_revision, pending_prompts, updated_at,
          handoff_released_at, deliverable_updated_at, latest_prompt_accepted_at, context_policy,
          recent_prompts, context_pending)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(note_key) DO UPDATE SET
         text=excluded.text, source=excluded.source, objective=excluded.objective,
         opening_prompt=COALESCE(session_goals.opening_prompt, excluded.opening_prompt),
         prompt=excluded.prompt, focus=excluded.focus, relationship=excluded.relationship,
         rationale=excluded.rationale, objective_version=excluded.objective_version,
         prompt_revision=excluded.prompt_revision,
         resolved_prompt_revision=excluded.resolved_prompt_revision,
         pending_prompts=excluded.pending_prompts,
         handoff_released_at=excluded.handoff_released_at,
         deliverable_updated_at=excluded.deliverable_updated_at,
         latest_prompt_accepted_at=excluded.latest_prompt_accepted_at,
         context_policy=excluded.context_policy, recent_prompts=excluded.recent_prompts,
         context_pending=excluded.context_pending,
         updated_at=excluded.updated_at`,
    )
    .run(
      g.noteKey, g.text, g.source, g.objective, g.openingPrompt, g.prompt, g.focus, g.relationship,
      g.rationale, g.objectiveVersion, g.promptRevision, g.resolvedPromptRevision,
      JSON.stringify(g.pendingPrompts), g.updatedAt, g.handoffReleasedAt ?? null,
      g.deliverableUpdatedAt ?? null, g.latestPromptAcceptedAt ?? null, g.contextPolicy ?? null,
      JSON.stringify({ since: g.recentPromptsSince ?? null, entries: g.recentPrompts ?? [] }),
      g.contextPending ? 1 : null,
    );
}

/** Commit the classification and its steering record together, before Registry publishes it. */
export function upsertSessionGoalWithSteering(g: SessionGoal, note: WorkflowSteeringNote): void {
  const parsed = WorkflowSteeringNoteSchema.parse(note);
  if (g.relationship !== "steer" || g.resolvedPromptRevision !== parsed.revision) {
    throw new Error("Steering must belong to the resolved goal revision");
  }
  const db = openDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    upsertSessionGoal(g);
    db.prepare(`INSERT INTO session_goal_steering
      (note_key, revision, instruction, relationship, rationale, timestamp)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(note_key, revision) DO NOTHING`)
      .run(g.noteKey, parsed.revision, parsed.instruction, parsed.relationship, parsed.rationale, parsed.timestamp);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Commit a goal and several steering records together: a person accepting the objective as
 * is resolves every pending revision at once. Same transaction and conflict rule as the
 * single-note writer, which stays the refiner's path; this one never replaces it.
 */
export function upsertSessionGoalWithSteeringNotes(g: SessionGoal, notes: WorkflowSteeringNote[]): void {
  const parsed = notes.map((note) => WorkflowSteeringNoteSchema.parse(note));
  if (
    g.relationship !== "steer" ||
    parsed.length === 0 ||
    parsed.some((note) => note.revision > g.resolvedPromptRevision)
  ) {
    throw new Error("Steering must belong to the resolved goal revision");
  }
  const db = openDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    upsertSessionGoal(g);
    const insert = db.prepare(`INSERT INTO session_goal_steering
      (note_key, revision, instruction, relationship, rationale, timestamp)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(note_key, revision) DO NOTHING`);
    for (const note of parsed) {
      insert.run(g.noteKey, note.revision, note.instruction, note.relationship, note.rationale, note.timestamp);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Select newest revisions first, then return the retained suffix in conversation order. */
export function readSessionGoalSteering(noteKey: string, resolvedRevision: number): WorkflowSteeringNote[] {
  const rows = openDb().prepare(`SELECT revision, instruction, relationship, rationale, timestamp
    FROM session_goal_steering WHERE note_key = ? AND revision <= ?
    ORDER BY revision DESC LIMIT ?`).all(noteKey, resolvedRevision, WORKFLOW_STEERING_LIMITS.count);
  const notes: WorkflowSteeringNote[] = [];
  for (const row of rows) {
    const note = WorkflowSteeringNoteSchema.parse(row);
    if (Buffer.byteLength(JSON.stringify([note, ...notes])) > WORKFLOW_STEERING_LIMITS.bytes) break;
    notes.unshift(note);
  }
  return notes;
}

/** Also covers notes too old to fit the prompt's bounded steering suffix. */
export function isSessionGoalSteering(noteKey: string, revision: number, instruction: string): boolean {
  return !!openDb().prepare(`SELECT 1 FROM session_goal_steering
    WHERE note_key = ? AND revision <= ? AND instruction = ? LIMIT 1`)
    .get(noteKey, revision, instruction);
}

/** The caller must have observed sessions; an empty live-key set then means none remain. */
export function pruneSessionGoalSteering(liveKeys: Iterable<string>, olderThan: number): number {
  const keys = [...new Set(liveKeys)];
  const protectLiveKeys = keys.length ? ` AND note_key NOT IN (${keys.map(() => "?").join(",")})` : "";
  return Number(openDb().prepare(`DELETE FROM session_goal_steering
    WHERE timestamp < ?${protectLiveKeys}`)
    .run(olderThan, ...keys).changes);
}

export function getSessionGoal(noteKey: string): SessionGoal | undefined {
  const r = openDb().prepare(`SELECT * FROM session_goals WHERE note_key = ?`).get(noteKey) as
    | unknown as SessionGoalRow | undefined;
  return r ? rowToGoal(r) : undefined;
}

/** All goals, reloaded into the registry on start so a card keeps its Goal across one. */
export function loadSessionGoals(): SessionGoal[] {
  const rows = openDb()
    .prepare(`SELECT * FROM session_goals ORDER BY updated_at DESC`)
    .all() as unknown as SessionGoalRow[];
  return rows.map(rowToGoal);
}

/**
 * Delete goals that belong to no live session and have gone stale. Returns how many went.
 *
 * The table needs this and `session_notes` does not, despite the identical shape: a note is
 * written only when Foreman inspects a session, whereas a goal row is written for every
 * instrumented session on every substantive prompt, and `loadSessionGoals` pulls all of them
 * into memory at boot. Every `/clear` rotates `noteKeyFor` and strands the old row for good,
 * so the orphans accumulate for as long as the daemon is used.
 *
 * BOTH conditions are load-bearing, and the live-key one is the safety property: a row whose
 * key still belongs to a session is never touched no matter how old it is, so a long-running
 * card cannot have the sentence deleted out from under it. Age alone would do exactly that.
 * `liveKeys` is `noteKeyFor` over the registry's live sessions.
 *
 * An EMPTY `liveKeys` means "liveness unknown", never "nothing is live", and so deletes
 * nothing. The distinction is the whole safety of the call: an empty set read as a fact turns
 * this into `WHERE updated_at < ?`, which is precisely the query the paragraph above says must
 * never run - and every caller is one await away from that state, because a daemon holds a
 * full goal table from `loadSessionGoals` before it has discovered a single session. Refusing
 * here costs one sweep on genuinely no sessions (there is nothing to strand anyway, and the
 * next hour retries); reading it as a fact costs a parked session its goal, permanently, since
 * only a new prompt rebuilds one.
 */
export function pruneSessionGoals(liveKeys: Iterable<string>, olderThan: number): number {
  const keys = [...new Set(liveKeys)];
  if (!keys.length) return 0;
  const placeholders = keys.map(() => "?").join(",");
  const r = openDb()
    .prepare(
      `DELETE FROM session_goals WHERE updated_at < ? AND note_key NOT IN (${placeholders})`,
    )
    .run(olderThan, ...keys);
  return Number(r.changes);
}

// ---- foreman invites (whether Foreman may act in a session) ----

/**
 * The persisted invite domain. `'withdrawn'` is the tombstone and never surfaces on
 * `Session.foremanInvite` - the registry resolves it to `null`. Append-only, like the
 * shared `FOREMAN_INVITES` tuple it extends.
 */
export type ForemanInviteSource = "dispatch" | "operator" | "withdrawn";

export interface ForemanInviteRow {
  noteKey: string;
  source: ForemanInviteSource;
  createdAt: number;
}

export function upsertForemanInvite(
  noteKey: string,
  source: ForemanInviteSource,
  now = Date.now(),
): void {
  openDb()
    .prepare(
      `INSERT INTO foreman_invites (note_key, source, created_at) VALUES (?, ?, ?)
       ON CONFLICT(note_key) DO UPDATE SET source=excluded.source, created_at=excluded.created_at`,
    )
    .run(noteKey, source, now);
}

/** Every source this build can read. See the change-contracts entry before extending. */
const KNOWN_FOREMAN_INVITE_SOURCES = new Set<string>(["dispatch", "operator", "withdrawn"]);

/**
 * Narrow a stored row to one this build can read, or undefined - REPORTING the drop
 * rather than guessing, the same rule `resolveDispatchRuntime` holds for a persisted
 * runtime. An unreadable source exists after a downgrade: a newer build widened the
 * CHECK (this build's own CREATE is a no-op on an existing table) and wrote a value
 * these types never named. Passing it through would put a raw string on
 * `Session.foremanInvite` and out over SSE as if it were a valid `ForemanInvite`;
 * narrowing to "no row" means the session resolves from its runtime alone. The row
 * itself is deliberately left in place - it belongs to the build that understands it.
 */
function readForemanInviteRow(r: {
  note_key: string;
  source: string;
  created_at: number;
}): ForemanInviteRow | undefined {
  if (!KNOWN_FOREMAN_INVITE_SOURCES.has(r.source)) {
    console.warn(
      `[db] ignoring the foreman invite for ${r.note_key}: ` +
        `unreadable source "${r.source}" (written by a newer build?)`,
    );
    return undefined;
  }
  return { noteKey: r.note_key, source: r.source as ForemanInviteSource, createdAt: r.created_at };
}

export function getForemanInvite(noteKey: string): ForemanInviteRow | undefined {
  const r = openDb()
    .prepare(`SELECT note_key, source, created_at FROM foreman_invites WHERE note_key = ?`)
    .get(noteKey) as unknown as
    | { note_key: string; source: string; created_at: number }
    | undefined;
  return r ? readForemanInviteRow(r) : undefined;
}

/** Restore-then-elevate's first half: dropping a tombstone lets implicit grants resume. */
export function deleteForemanInvite(noteKey: string): void {
  openDb().prepare(`DELETE FROM foreman_invites WHERE note_key = ?`).run(noteKey);
}

/** All READABLE invites, reloaded into the registry on start - the notes/goals boot pattern. */
export function loadForemanInvites(): ForemanInviteRow[] {
  const rows = openDb()
    .prepare(`SELECT note_key, source, created_at FROM foreman_invites`)
    .all() as unknown as Array<{ note_key: string; source: string; created_at: number }>;
  return rows.flatMap((r) => {
    const row = readForemanInviteRow(r);
    return row ? [row] : [];
  });
}

/**
 * Carry an invite across a note-key rotation - the binding of an agent session id, a
 * Pi launch rebind, or a reset - so a dispatched session does not silently lose Foreman
 * the moment its hooks land. `session_notes` and `session_goals` strand their rows on
 * rotation and live with it; an invite stranding is a policy change, not stale prose.
 *
 * Last-write-wins with the moved row's own `created_at`: the row followed the pane, and
 * a row already sitting under the target key is the same pane's earlier state.
 */
export function moveForemanInvite(fromKey: string, toKey: string): void {
  if (fromKey === toKey) return;
  const d = openDb();
  const row = getForemanInvite(fromKey);
  if (!row) return;
  d.exec("BEGIN IMMEDIATE");
  try {
    d.prepare(
      `INSERT INTO foreman_invites (note_key, source, created_at) VALUES (?, ?, ?)
       ON CONFLICT(note_key) DO UPDATE SET source=excluded.source, created_at=excluded.created_at`,
    ).run(toKey, row.source, row.createdAt);
    d.prepare(`DELETE FROM foreman_invites WHERE note_key = ?`).run(fromKey);
    d.exec("COMMIT");
  } catch (err) {
    if (d.isTransaction) d.exec("ROLLBACK");
    throw err;
  }
}

/**
 * Delete invites that belong to no live session and have gone stale. Returns how many.
 *
 * The same shape and the same safety property as `pruneSessionGoals` above: a row whose
 * key still belongs to a session is never touched no matter how old, and an EMPTY
 * `liveKeys` means "liveness unknown", never "nothing is live", and so deletes nothing.
 */
export function pruneForemanInvites(liveKeys: Iterable<string>, olderThan: number): number {
  const keys = [...new Set(liveKeys)];
  if (!keys.length) return 0;
  const placeholders = keys.map(() => "?").join(",");
  const r = openDb()
    .prepare(
      `DELETE FROM foreman_invites WHERE created_at < ? AND note_key NOT IN (${placeholders})`,
    )
    .run(olderThan, ...keys);
  return Number(r.changes);
}

// ---- session launch turns (how the dashboard presents a managed launch) ----

interface SessionLaunchTurnRow {
  note_key: string;
  fingerprint: string;
  echo_fingerprint: string | null;
  display_text: string | null;
  message_id: string | null;
  created_at: number;
  updated_at: number;
}

function rowToLaunchTurn(r: SessionLaunchTurnRow): LaunchTurnMarker {
  return {
    noteKey: r.note_key,
    fingerprint: r.fingerprint,
    echoFingerprint: r.echo_fingerprint,
    displayText: r.display_text,
    messageId: r.message_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/**
 * Record (or replace) the launch marker for one logical conversation.
 *
 * A plain upsert, because a second dispatch into a key that already holds a marker IS the
 * later launch: the earlier conversation it described has been replaced, and the row that
 * survives has to be the one whose prompt is actually at the top of the transcript now.
 * `created_at` is preserved across a replacement so pruning cannot be reset by a rewrite.
 */
export function upsertSessionLaunchTurn(marker: LaunchTurnMarker): void {
  openDb()
    .prepare(
      `INSERT INTO session_launch_turns
         (note_key, fingerprint, echo_fingerprint, display_text, message_id,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(note_key) DO UPDATE SET
         fingerprint=excluded.fingerprint,
         echo_fingerprint=excluded.echo_fingerprint,
         display_text=excluded.display_text,
         message_id=excluded.message_id,
         updated_at=excluded.updated_at`,
    )
    .run(
      marker.noteKey,
      marker.fingerprint,
      marker.echoFingerprint,
      marker.displayText,
      marker.messageId,
      marker.createdAt,
      marker.updatedAt,
    );
}

export function getSessionLaunchTurn(noteKey: string): LaunchTurnMarker | undefined {
  const r = openDb()
    .prepare(
      `SELECT note_key, fingerprint, echo_fingerprint, display_text, message_id,
              created_at, updated_at
         FROM session_launch_turns WHERE note_key = ?`,
    )
    .get(noteKey) as unknown as SessionLaunchTurnRow | undefined;
  return r ? rowToLaunchTurn(r) : undefined;
}

/** All markers, reloaded into the registry on start - the notes/goals/invites boot pattern. */
export function loadSessionLaunchTurns(): LaunchTurnMarker[] {
  const rows = openDb()
    .prepare(
      `SELECT note_key, fingerprint, echo_fingerprint, display_text, message_id,
              created_at, updated_at
         FROM session_launch_turns ORDER BY updated_at DESC`,
    )
    .all() as unknown as SessionLaunchTurnRow[];
  return rows.map(rowToLaunchTurn);
}

/**
 * Drop a marker whose launch did not happen - the rollback half of recording one BEFORE
 * the prompt crosses into the runtime.
 *
 * A marker with no delivery behind it is worse than no marker: it says the dashboard should
 * project a turn that will never be written, and the next real human message to land under
 * that key is the one it would be compared against.
 */
export function deleteSessionLaunchTurn(noteKey: string): void {
  openDb().prepare(`DELETE FROM session_launch_turns WHERE note_key = ?`).run(noteKey);
}

/**
 * Carry a marker from the provisional session key to the harness-native conversation key.
 *
 * Called ONLY for that first bind - see `Registry.moveLaunchTurnOnInitialBind` for why a
 * native-to-native rotation (a `/clear`) must strand the row instead. Last-write-wins on
 * the destination for the same reason `moveForemanInvite` does it: the moved row followed
 * the conversation, and anything already under the target key is that conversation's own
 * earlier state.
 */
export function moveSessionLaunchTurn(fromKey: string, toKey: string): void {
  if (fromKey === toKey) return;
  const d = openDb();
  const row = getSessionLaunchTurn(fromKey);
  if (!row) return;
  d.exec("BEGIN IMMEDIATE");
  try {
    d.prepare(
      `INSERT INTO session_launch_turns
         (note_key, fingerprint, display_text, message_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(note_key) DO UPDATE SET
         fingerprint=excluded.fingerprint,
         display_text=excluded.display_text,
         message_id=excluded.message_id,
         created_at=excluded.created_at,
         updated_at=excluded.updated_at`,
    ).run(toKey, row.fingerprint, row.displayText, row.messageId, row.createdAt, row.updatedAt);
    d.prepare(`DELETE FROM session_launch_turns WHERE note_key = ?`).run(fromKey);
    d.exec("COMMIT");
  } catch (err) {
    if (d.isTransaction) d.exec("ROLLBACK");
    throw err;
  }
}

/**
 * Delete markers that belong to no live session and have gone stale. Returns how many.
 *
 * The same shape and the same safety property as `pruneSessionGoals` and
 * `pruneForemanInvites`: a row whose key still belongs to a session is never touched no
 * matter how old it is, and an EMPTY `liveKeys` means "liveness unknown", never "nothing is
 * live", so it deletes nothing. Stranding is the ordinary end of one of these rows - every
 * `/clear` rotates the key past it deliberately - so the accumulation this answers is the
 * goal table's, and it answers it on the goal table's tick.
 */
export function pruneSessionLaunchTurns(liveKeys: Iterable<string>, olderThan: number): number {
  const keys = [...new Set(liveKeys)];
  if (!keys.length) return 0;
  const placeholders = keys.map(() => "?").join(",");
  const r = openDb()
    .prepare(
      `DELETE FROM session_launch_turns
         WHERE updated_at < ? AND note_key NOT IN (${placeholders})`,
    )
    .run(olderThan, ...keys);
  return Number(r.changes);
}

/** The columns shared by deliveries that can bind to a native transcript turn. */
export interface BindableDelivery {
  id: string;
  noteKey: string;
  fingerprint: string;
  deliveredAt: number;
  /** The target transcript's size at send; null when none was located or its size could not be read, and the row never binds. */
  transcriptOffset: number | null;
  /** Another send of the same words was in flight with it, so its turn cannot be told apart. */
  contested: boolean;
  messageId: string | null;
  messageTs: number | null;
}

// ---- spoken turns (operator words and the exact payload delivered) ----

export interface SpokenTranscriptLocator {
  transcriptAgent: TranscriptSession["agent"] | null;
  transcriptCwd: string | null;
  transcriptPath: string | null;
}

export interface SpokenTurnRow extends BindableDelivery, SpokenTranscriptLocator {
  transcriptBoundary: string | null;
  spokenWords: string;
  received: string;
  outboxTurnId: string | null;
  outboxRevision: number | null;
}

export function insertSpokenTurn(row: SpokenTurnRow): void {
  openDb().prepare(
    `INSERT INTO session_spoken_turns
       (id, note_key, fingerprint, spoken_words, received, delivered_at, transcript_offset, contested, message_id, message_ts,
        outbox_turn_id, outbox_revision, transcript_boundary, transcript_agent, transcript_cwd, transcript_path)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.noteKey, row.fingerprint, row.spokenWords, row.received,
    row.deliveredAt, row.transcriptOffset, Number(row.contested), row.messageId, row.messageTs,
    row.outboxTurnId, row.outboxRevision, row.transcriptBoundary, row.transcriptAgent, row.transcriptCwd, row.transcriptPath);
}

export function loadSpokenTurns(noteKey: string): SpokenTurnRow[] {
  // Older reservations have no attempt identity. Keep their native bindings and client receipts,
  // but a text match alone cannot prove that an unbound legacy attempt reached its guard.
  const rows = openDb().prepare(
    `SELECT id, note_key AS noteKey, fingerprint, spoken_words AS spokenWords, received,
            delivered_at AS deliveredAt, transcript_offset AS transcriptOffset, contested,
            message_id AS messageId, message_ts AS messageTs, outbox_turn_id AS outboxTurnId, outbox_revision AS outboxRevision,
            transcript_boundary AS transcriptBoundary, transcript_agent AS transcriptAgent,
            transcript_cwd AS transcriptCwd, transcript_path AS transcriptPath
       FROM session_spoken_turns WHERE note_key = ? AND (message_id IS NOT NULL OR runtime_confirmed_at IS NOT NULL
         OR EXISTS (SELECT 1 FROM pending_turns p WHERE p.id = outbox_turn_id AND p.spoken_reservation_id = session_spoken_turns.id
           AND p.state IN ('sending', 'uncertain') AND p.spoken_handoff_generation IS NOT NULL))
       ORDER BY rowid`,
  ).all(noteKey) as unknown as Array<Omit<SpokenTurnRow, "contested"> & { contested: number }>;
  return rows.map(row => ({ ...row, contested: row.contested === 1 }));
}

export function moveSpokenTurns(fromKey: string, toKey: string): number {
  if (fromKey === toKey) return 0;
  const d = openDb();
  const move = () => {
    // A native key can already owe the same fingerprint. Merge before deleting the
    // provisional key so a crash cannot separate its reservations from their release.
    d.prepare(`INSERT OR IGNORE INTO session_spoken_releases (note_key, fingerprint)
      SELECT ?, fingerprint FROM session_spoken_releases WHERE note_key = ?`).run(toKey, fromKey);
    if (d.prepare("DELETE FROM session_spoken_releases WHERE note_key = ?").run(fromKey).changes) checkSpokenReleases = true;
    const moved = d.prepare("UPDATE session_other_sends SET note_key = ? WHERE note_key = ? AND spoken_boundary IS NOT NULL").run(toKey, fromKey);
    if (moved.changes) {
      otherSendChanges.add(fromKey);
      otherSendChanges.add(toKey);
    }
    return Number(d.prepare("UPDATE session_spoken_turns SET note_key = ? WHERE note_key = ?").run(toKey, fromKey).changes);
  };
  return d.isTransaction ? move() : inTransaction(move);
}

export function deleteSpokenTurn(id: string): void {
  openDb().prepare("DELETE FROM session_spoken_turns WHERE id = ?").run(id);
}

type ReleasedDelivery = { noteKey: string; fingerprint: string };
let checkSpokenReleases = true;

function rememberSpokenRelease(d: DatabaseSync, row: ReleasedDelivery): void {
  discardedSpokenKeys.add(row.noteKey);
  d.prepare("INSERT OR IGNORE INTO session_spoken_releases (note_key, fingerprint) VALUES (?, ?)").run(row.noteKey, row.fingerprint);
  checkSpokenReleases = true;
}

/** A crash or failed reconciliation leaves the committed release available for the next ledger read. */
export function processSpokenReleases(reconsider: (rows: ReleasedDelivery[]) => void): void {
  if (!checkSpokenReleases || openDb().isTransaction) return;
  inTransaction(() => {
    const rows = openDb().prepare("DELETE FROM session_spoken_releases RETURNING note_key AS noteKey, fingerprint")
      .all() as ReleasedDelivery[];
    if (rows.length) reconsider(rows);
  });
  checkSpokenReleases = false;
}

/** A client UUID can still appear in the transcript after a crash. Start its reconciliation window once. */
function discardUnconfirmedSpokenReservation(d: DatabaseSync, reservationId: string | null, now: number, withdrawn: boolean): void {
  if (!reservationId) return;
  const row = d.prepare(`DELETE FROM session_spoken_turns
    WHERE id = ? AND message_id IS NULL AND runtime_confirmed_at IS NULL
    RETURNING id, note_key AS noteKey, fingerprint, delivered_at AS sentAt, transcript_offset AS transcriptOffset,
      transcript_boundary AS spokenBoundary`)
    .get(reservationId) as OtherSendRow | undefined;
  if (row) {
    if (withdrawn) rememberSpokenRelease(d, row);
    else {
      // Manual settlement cannot establish a native receipt. Keep the original send boundary
      // in the shared arbitration ledger while dropping the undisclosed payload.
      insertOtherSend({ ...row, spokenBoundary: row.spokenBoundary ?? "unknown" });
      otherSendChanges.add(row.noteKey);
      discardedSpokenKeys.add(row.noteKey);
    }
  } else d.prepare(`UPDATE session_spoken_turns SET abandoned_at = ?
    WHERE id = ? AND message_id = id AND message_ts IS NULL AND runtime_confirmed_at IS NULL AND abandoned_at IS NULL`)
    .run(now, reservationId);
}

export function observeSpokenClientReceipt(id: string, messageTs: number): number | null {
  const d = openDb();
  const updated = d.prepare(`UPDATE session_spoken_turns SET message_ts = ?, abandoned_at = NULL
    WHERE id = ? AND message_id = id AND message_ts IS NULL RETURNING message_ts`).get(messageTs, id);
  if (updated) return Number(updated.message_ts);
  const existing = d.prepare("SELECT message_ts FROM session_spoken_turns WHERE id = ? AND message_id = id").get(id);
  if (!existing) return null;
  if (existing.message_ts === null) throw new Error("Native spoken receipt observation was not saved");
  return Number(existing.message_ts);
}

// Runtime confirmation and native text binding can land in different transactions, in any
// turn order. Each change gets a new position in the conversation's durable attribution history.
const nextSpokenAttributionOrder = `(SELECT COALESCE(MAX(other.text_receipt_order), 0) + 1
  FROM session_spoken_turns other WHERE other.note_key = session_spoken_turns.note_key AND other.text_receipt_order IS NOT NULL)`;

/** A stream cursor covers file bytes. This opaque receipt also changes when a native turn binds. */
export function spokenTranscriptState(noteKey: string): { receipt: string | null } | null {
  // A reserved SDK UUID can already be displayed before a text-only handoff ever occurs.
  const row = openDb().prepare(`SELECT (SELECT id || ':' || text_receipt_order FROM session_spoken_turns WHERE note_key = ?
    AND text_receipt_order IS NOT NULL ORDER BY text_receipt_order DESC, rowid DESC LIMIT 1) AS receipt
    FROM session_spoken_turns WHERE note_key = ? LIMIT 1`).get(noteKey, noteKey);
  return row ? { receipt: row.receipt as string | null } : null;
}

export function expiredSpokenConversationKeys(cutoff: number): string[] {
  return openDb().prepare(`SELECT DISTINCT note_key FROM session_spoken_turns
    WHERE abandoned_at <= ? OR (message_id IS NULL AND runtime_confirmed_at <= ?)
      OR (message_id = id AND message_ts IS NULL AND runtime_confirmed_at <= ?)`)
    .all(cutoff, cutoff, cutoff).map(row => String(row.note_key));
}

export function spokenTranscriptLocators(noteKey: string): SpokenTranscriptLocator[] {
  return openDb().prepare(`SELECT DISTINCT transcript_agent AS transcriptAgent, transcript_cwd AS transcriptCwd,
    transcript_path AS transcriptPath FROM session_spoken_turns WHERE note_key = ?`).all(noteKey) as unknown as SpokenTranscriptLocator[];
}

export function deleteExpiredSpokenReservations(noteKey: string, candidates: string[], sdkCutoff: number | null, textCutoff: number | null): number {
  const removed = openDb().prepare(`DELETE FROM session_spoken_turns
    WHERE note_key = ? AND id IN (SELECT value FROM json_each(?)) AND message_ts IS NULL AND (
      (abandoned_at <= ? AND runtime_confirmed_at IS NULL) OR
      (runtime_confirmed_at <= ? AND message_id = id) OR
      (runtime_confirmed_at <= ? AND message_id IS NULL))`)
    .run(noteKey, JSON.stringify(candidates), sdkCutoff, sdkCutoff, textCutoff);
  if (removed.changes) discardedSpokenKeys.add(noteKey);
  return Number(removed.changes);
}

const discardedSpokenKeys = new Set<string>();

/** Reload the committed view on the next ledger read. A rolled-back deletion just reloads the original rows. */
export function takeDiscardedSpokenKeys(): string[] | undefined {
  if (!discardedSpokenKeys.size || openDb().isTransaction) return;
  const keys = [...discardedSpokenKeys];
  discardedSpokenKeys.clear();
  return keys;
}

export function contestSpokenTurn(id: string, contested: boolean): void {
  openDb().prepare("UPDATE session_spoken_turns SET contested = ? WHERE id = ? AND message_id IS NULL")
    .run(Number(contested), id);
}

export function bindSpokenTurn(id: string, messageId: string, messageTs: number, boundary: TranscriptBoundary): boolean {
  // A text-only match needs a positive runtime receipt for this attempt. Check it on the write
  // as well as the read: a cached reservation can outlive a retry, discard, or manual settlement.
  const result = openDb().prepare(
    `UPDATE session_spoken_turns SET message_id = ?, message_ts = ?, transcript_offset = ?, transcript_boundary = ?,
      text_receipt_order = ${nextSpokenAttributionOrder}
      WHERE id = ? AND message_id IS NULL AND runtime_confirmed_at IS NOT NULL`,
  ).run(messageId, messageTs, boundary.offset, boundary.proof, id);
  return Number(result.changes) > 0;
}

// ---- delegated turns (which controlling session sent a message) ----

/** One delegated delivery into a target conversation, bound to its turn once seen. */
export interface DelegatedTurnRow extends BindableDelivery {
  controllerId: string;
  controllerName: string;
}

export function insertDelegatedTurn(row: DelegatedTurnRow): void {
  openDb()
    .prepare(
      `INSERT INTO session_delegated_turns
         (id, note_key, fingerprint, controller_id, controller_name, delivered_at,
          transcript_offset, contested, message_id, message_ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(row.id, row.noteKey, row.fingerprint, row.controllerId, row.controllerName,
      row.deliveredAt, row.transcriptOffset, row.contested ? 1 : 0, row.messageId, row.messageTs);
}

/** Drop a delivery that provably did not land. */
export function deleteDelegatedTurn(id: string): void {
  openDb().prepare(`DELETE FROM session_delegated_turns WHERE id = ?`).run(id);
}

/** In reservation order: rowid, not a timestamp two senders can share or a random id. */
export function loadDelegatedTurns(noteKey: string): DelegatedTurnRow[] {
  const rows = openDb()
    .prepare(
      `SELECT id, note_key AS noteKey, fingerprint, controller_id AS controllerId,
              controller_name AS controllerName, delivered_at AS deliveredAt,
              transcript_offset AS transcriptOffset, contested, message_id AS messageId, message_ts AS messageTs
         FROM session_delegated_turns WHERE note_key = ? ORDER BY rowid ASC`,
    )
    .all(noteKey) as unknown as Array<Omit<DelegatedTurnRow, "contested"> & { contested: number }>;
  return rows.map((row) => ({ ...row, contested: row.contested === 1 }));
}

/**
 * Mark an unbound delivery as raced by another send of its words, so it is never bound; or
 * clear that mark when the only send that raced it provably did not land.
 */
export function contestDelegatedTurn(id: string, contested = true): void {
  openDb()
    .prepare(`UPDATE session_delegated_turns SET contested = ? WHERE id = ? AND message_id IS NULL`)
    .run(contested ? 1 : 0, id);
}

/** Write-once: a bound delivery is never re-pointed at a later turn with the same words. */
export function bindDelegatedTurn(id: string, messageId: string, messageTs: number): boolean {
  const r = openDb()
    .prepare(
      `UPDATE session_delegated_turns SET message_id = ?, message_ts = ?
         WHERE id = ? AND message_id IS NULL`,
    )
    .run(messageId, messageTs, id);
  return Number(r.changes) > 0;
}

/**
 * Delete rows older than `olderThan` whose conversation holds no live key. A live key is never
 * touched. `liveKeys` null means liveness is unknown and deletes nothing; an EMPTY list is a
 * known answer - every session has exited - and prunes every old row.
 */
export function pruneDelegatedTurns(liveKeys: Iterable<string> | null, olderThan: number): number {
  if (liveKeys === null) return 0;
  const keys = [...new Set(liveKeys)];
  const placeholders = keys.map(() => "?").join(",");
  const r = openDb()
    .prepare(
      `DELETE FROM session_delegated_turns
         WHERE delivered_at < ?${keys.length ? ` AND note_key NOT IN (${placeholders})` : ""}`,
    )
    .run(olderThan, ...keys);
  return Number(r.changes);
}

const otherSendChanges = new Set<string>();

/** Outbox settlement or first native binding can change the shared sends behind a warm ledger. */
export function takeOtherSendChanges(): string[] {
  if (!otherSendChanges.size) return [];
  const keys = [...otherSendChanges];
  // A reader inside the write transaction must reload again after commit or rollback.
  if (!openDb().isTransaction) otherSendChanges.clear();
  return keys;
}

/** One non-delegated send still inside its race window. */
export interface OtherSendRow {
  id: string;
  noteKey: string;
  fingerprint: string;
  sentAt: number;
  transcriptOffset: number | null;
  spokenBoundary?: string | null;
}

export function insertOtherSend(row: OtherSendRow): void {
  openDb()
    .prepare(
      `INSERT INTO session_other_sends (id, note_key, fingerprint, sent_at, transcript_offset, spoken_boundary)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(row.id, row.noteKey, row.fingerprint, row.sentAt, row.transcriptOffset, row.spokenBoundary ?? null);
}

/** Take back a send with positive evidence that nothing landed. */
export function deleteOtherSend(id: string): void {
  openDb().prepare(`DELETE FROM session_other_sends WHERE id = ?`).run(id);
}

/** A conversation's sends newer than `since`, oldest first. */
export function loadOtherSends(noteKey: string, since: number): OtherSendRow[] {
  return openDb()
    .prepare(
      `SELECT id, note_key AS noteKey, fingerprint, sent_at AS sentAt, transcript_offset AS transcriptOffset, spoken_boundary AS spokenBoundary
         FROM session_other_sends WHERE note_key = ? AND sent_at >= ? ORDER BY rowid ASC`,
    )
    .all(noteKey, since) as unknown as OtherSendRow[];
}

/** Drop sends past the race window, for every conversation. */
export function pruneOtherSends(olderThan: number): number {
  return Number(openDb().prepare(`DELETE FROM session_other_sends WHERE sent_at < ?`).run(olderThan).changes);
}

// ---- review-message deliveries (which turn carried an answer to the agent) ----

/** One delivery of a marked review message into a conversation, bound to its turn once seen. */
export interface ReviewDeliveryRow extends BindableDelivery {
  envelope: ReviewEnvelopeKind;
  /** In delivery order, from the row's marker line when it was sent. */
  reviewIds: string[];
  /** When the runtime accepted it; null while only reserved, or when the outcome is uncertain. */
  confirmedAt: number | null;
  /** Whether the one prompt-hook echo this delivery produces is still owed to the Goal reader. */
  echoOwed: boolean;
  /** The work-cycle generation whose completion ends the wait for that echo. */
  echoTurnGeneration: number;
  /** When the echo's wait started aging toward `HUMAN_ECHO_TTL_MS`; null until its turn is next. */
  echoEligibleAt: number | null;
  /**
   * The plain record that echoes a steered delivery's mid-turn turn: null until decided, "" when
   * it has none (including when another send of the same words could have written it).
   */
  steerEcho: string | null;
  /**
   * When the runtime was handed the text (`stampReviewDeliveryHandoff`), stamped before the write.
   * Null for a delivery never handed over, which wrote nothing, so it owes no echo to anyone.
   */
  handedAt: number | null;
}

type ReviewDeliverySqlRow = Omit<ReviewDeliveryRow, "contested" | "reviewIds" | "echoOwed" | "envelope"> & {
  contested: number;
  reviewIds: string;
  echoOwed: number;
  envelope: string;
};

export function insertReviewDelivery(row: ReviewDeliveryRow): void {
  openDb()
    .prepare(
      `INSERT INTO session_review_deliveries
         (id, note_key, fingerprint, envelope, review_ids, delivered_at, transcript_offset, contested,
          confirmed_at, message_id, message_ts, echo_owed, echo_turn_generation, echo_eligible_at, steer_echo, handed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(row.id, row.noteKey, row.fingerprint, row.envelope, JSON.stringify(row.reviewIds), row.deliveredAt,
      row.transcriptOffset, row.contested ? 1 : 0, row.confirmedAt, row.messageId, row.messageTs,
      row.echoOwed ? 1 : 0, row.echoTurnGeneration, row.echoEligibleAt, row.steerEcho, row.handedAt);
}

/** Carry every delivery recorded under one conversation key to another, as one statement. */
export function moveReviewDeliveries(fromKey: string, toKey: string): number {
  if (fromKey === toKey) return 0;
  return Number(openDb().prepare(`UPDATE session_review_deliveries SET note_key = ? WHERE note_key = ?`).run(toKey, fromKey).changes);
}

/** Drop a delivery that provably did not land. */
export function deleteReviewDelivery(id: string): void {
  openDb().prepare(`DELETE FROM session_review_deliveries WHERE id = ?`).run(id);
}

/** In reservation order. A row whose stored ids or envelope no longer parse is skipped. */
export function loadReviewDeliveries(noteKey: string): ReviewDeliveryRow[] {
  const rows = openDb()
    .prepare(
      `SELECT id, note_key AS noteKey, fingerprint, envelope, review_ids AS reviewIds, delivered_at AS deliveredAt,
              transcript_offset AS transcriptOffset, contested, confirmed_at AS confirmedAt,
              message_id AS messageId, message_ts AS messageTs, echo_owed AS echoOwed,
              echo_turn_generation AS echoTurnGeneration, echo_eligible_at AS echoEligibleAt,
              steer_echo AS steerEcho, handed_at AS handedAt
         FROM session_review_deliveries WHERE note_key = ? ORDER BY rowid ASC`,
    )
    .all(noteKey) as unknown as ReviewDeliverySqlRow[];
  return rows.flatMap((row) => {
    let ids: unknown;
    try {
      ids = JSON.parse(row.reviewIds);
    } catch {
      return [];
    }
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) return [];
    if (row.envelope !== "answer" && row.envelope !== "remind-later") return [];
    return [{
      ...row,
      envelope: row.envelope,
      reviewIds: ids as string[],
      contested: row.contested === 1,
      echoOwed: row.echoOwed === 1,
    }];
  });
}

export function contestReviewDelivery(id: string, contested = true): void {
  openDb()
    .prepare(`UPDATE session_review_deliveries SET contested = ? WHERE id = ? AND message_id IS NULL`)
    .run(contested ? 1 : 0, id);
}

/** Write-once: a bound delivery is never re-pointed at a later turn with the same words. */
export function bindReviewDelivery(id: string, messageId: string, messageTs: number): boolean {
  const r = openDb()
    .prepare(
      `UPDATE session_review_deliveries SET message_id = ?, message_ts = ?
         WHERE id = ? AND message_id IS NULL`,
    )
    .run(messageId, messageTs, id);
  return Number(r.changes) > 0;
}

/** These reviews, whatever their status or age; ids that name no review are skipped. */
export function loadReviewsByIds(ids: readonly string[]): ReviewItem[] {
  if (!ids.length) return [];
  const rows = openDb()
    .prepare(`SELECT * FROM reviews WHERE id IN (${ids.map(() => "?").join(",")})`)
    .all(...ids) as unknown as ReviewRow[];
  return rows.map(rowToReview);
}

/** Write-once: a steered delivery's echo decision, "" for none. */
export function settleReviewDeliverySteerEcho(id: string, echo: string): void {
  openDb().prepare(`UPDATE session_review_deliveries SET steer_echo = ? WHERE id = ? AND steer_echo IS NULL`).run(echo, id);
}

/** The runtime accepted it. */
export function confirmReviewDelivery(id: string, at: number): void {
  openDb().prepare(`UPDATE session_review_deliveries SET confirmed_at = ? WHERE id = ?`).run(at, id);
}

/** Record, once, that the runtime was handed this delivery's text. */
export function markReviewDeliveryHanded(id: string, at: number): void {
  openDb().prepare(`UPDATE session_review_deliveries SET handed_at = ? WHERE id = ? AND handed_at IS NULL`).run(at, id);
}

/** Persist a delivery's echo debt as `review-deliveries.ts` settled it. */
export function updateReviewDeliveryEcho(
  id: string,
  echo: { owed: boolean; turnGeneration: number; eligibleAt: number | null },
): void {
  openDb()
    .prepare(
      `UPDATE session_review_deliveries SET echo_owed = ?, echo_turn_generation = ?, echo_eligible_at = ?
         WHERE id = ?`,
    )
    .run(echo.owed ? 1 : 0, echo.turnGeneration, echo.eligibleAt, id);
}

/**
 * Ordinary unbound deliveries older than `olderThan`: the only rows that may ever be pruned. A
 * bound row is never pruned, so an old conversation keeps its answer cards; nor is a contested
 * or offset-less row, which can never bind and is what keeps a turn with its words from being
 * read as the operator's (`DeliveryLedger.bound`). Age alone does not make one of these
 * prunable: the caller deletes only those a binding walk has actually expired.
 */
export function loadPrunableReviewDeliveries(olderThan: number): Array<{ id: string; noteKey: string; deliveredAt: number }> {
  return openDb()
    .prepare(`SELECT id, note_key AS noteKey, delivered_at AS deliveredAt FROM session_review_deliveries
       WHERE message_id IS NULL AND contested = 0 AND transcript_offset IS NOT NULL AND delivered_at < ?`)
    .all(olderThan) as unknown as Array<{ id: string; noteKey: string; deliveredAt: number }>;
}

/** Delete these deliveries, each only if it is still unbound. */
export function deleteUnboundReviewDeliveries(ids: readonly string[]): number {
  if (!ids.length) return 0;
  return Number(
    openDb()
      .prepare(`DELETE FROM session_review_deliveries WHERE message_id IS NULL AND id IN (${ids.map(() => "?").join(",")})`)
      .run(...ids).changes,
  );
}

// ---- session standing instructions (what a launch actually delivered) ----

/** One session's launch snapshot: what was delivered, how, and from which stored keys. */
export interface StandingInstructionsSnapshot {
  noteKey: string;
  /** The composed block exactly as the agent received it. */
  text: string;
  mechanism: StandingInstructionsMechanism;
  /** One entry per contributing repository, in the launch manifest's order. */
  sources: StandingInstructionsSource[];
  createdAt: number;
  /** What repository task skills this launch included or skipped (spec 7.15). Absent when none applied. */
  repoTaskSkills?: RepoTaskSkillRecord | null;
}

interface StandingInstructionsRow {
  note_key: string;
  text: string;
  mechanism: string;
  sources: string;
  created_at: number;
  repo_task_skills: string | null;
}

/** Parse the stored skill record, tolerating anything a newer build wrote: unreadable is null. */
function parseRepoTaskSkills(raw: string | null): RepoTaskSkillRecord | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const { included, skipped } = parsed as { included?: unknown; skipped?: unknown };
    if (!Array.isArray(included) || !Array.isArray(skipped)) return null;
    // Entries are checked by field TYPE, not against today's vocabularies: a newer build may
    // add a kind or a skip reason, and an entry that is merely unfamiliar must survive. One
    // that lacks the fields a reader dereferences is dropped rather than surfaced as typed.
    const isStr = (v: unknown): v is string => typeof v === "string";
    const keptIncluded = included.filter(
      (e): e is RepoTaskSkillRecord["included"][number] =>
        typeof e === "object" && e !== null &&
        isStr((e as { repo?: unknown }).repo) && isStr((e as { kind?: unknown }).kind) &&
        isStr((e as { path?: unknown }).path) &&
        typeof (e as { bytes?: unknown }).bytes === "number" &&
        typeof (e as { truncated?: unknown }).truncated === "boolean",
    );
    const keptSkipped = skipped.filter(
      (e): e is RepoTaskSkillRecord["skipped"][number] =>
        typeof e === "object" && e !== null &&
        isStr((e as { repo?: unknown }).repo) && isStr((e as { kind?: unknown }).kind) &&
        isStr((e as { path?: unknown }).path) && isStr((e as { reason?: unknown }).reason),
    );
    return { included: keptIncluded, skipped: keptSkipped };
  } catch {
    return null;
  }
}

/**
 * Read a row back, tolerating anything a NEWER build could have written.
 *
 * An unreadable `sources` degrades to an empty array and an unknown `mechanism` degrades to
 * `"prompt-prefix"` rather than dropping the row: the text is the part that matters here -
 * it is what an assignment replays and what the header shows - and discarding a real
 * delivery record because its provenance column could not be parsed would lose the only
 * evidence of what a session was told.
 */
function rowToStandingInstructions(r: StandingInstructionsRow): StandingInstructionsSnapshot {
  let sources: StandingInstructionsSource[] = [];
  try {
    const parsed: unknown = JSON.parse(r.sources);
    if (Array.isArray(parsed)) {
      sources = parsed.flatMap((entry): StandingInstructionsSource[] => {
        if (typeof entry !== "object" || entry === null) return [];
        const repoPath = (entry as { repoPath?: unknown }).repoPath;
        const matchedKey = (entry as { matchedKey?: unknown }).matchedKey;
        if (typeof repoPath !== "string") return [];
        return [{ repoPath, matchedKey: typeof matchedKey === "string" ? matchedKey : null }];
      });
    }
  } catch {
    sources = [];
  }
  const mechanism = (STANDING_INSTRUCTIONS_MECHANISMS as readonly string[]).includes(r.mechanism)
    ? (r.mechanism as StandingInstructionsMechanism)
    : "prompt-prefix";
  return {
    noteKey: r.note_key,
    text: r.text,
    mechanism,
    sources,
    createdAt: r.created_at,
    repoTaskSkills: parseRepoTaskSkills(r.repo_task_skills),
  };
}

/**
 * Record what a launch delivered, or correct the CHANNEL a recovery had to use.
 *
 * A row already under this key belongs to an earlier launch into the same pane and is
 * replaced whole. The only in-place amendment is `Registry.markStandingInstructionsPrefixed`,
 * which rewrites `mechanism` alone and preserves the text, sources and `created_at` - see the
 * table comment for why there is still no `updated_at`.
 */
export function insertStandingInstructions(snapshot: StandingInstructionsSnapshot): void {
  openDb()
    .prepare(
      `INSERT INTO session_standing_instructions (note_key, text, mechanism, sources, created_at, repo_task_skills)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(note_key) DO UPDATE SET
         text=excluded.text,
         mechanism=excluded.mechanism,
         sources=excluded.sources,
         created_at=excluded.created_at,
         repo_task_skills=excluded.repo_task_skills`,
    )
    .run(
      snapshot.noteKey,
      snapshot.text,
      snapshot.mechanism,
      JSON.stringify(snapshot.sources),
      snapshot.createdAt,
      snapshot.repoTaskSkills ? JSON.stringify(snapshot.repoTaskSkills) : null,
    );
}

/** One session's snapshot, by note key. */
export function getStandingInstructions(noteKey: string): StandingInstructionsSnapshot | undefined {
  const row = openDb()
    .prepare(
      `SELECT note_key, text, mechanism, sources, created_at, repo_task_skills
         FROM session_standing_instructions WHERE note_key = ?`,
    )
    .get(noteKey) as unknown as StandingInstructionsRow | undefined;
  return row ? rowToStandingInstructions(row) : undefined;
}

/** All snapshots, reloaded into the registry on start - the notes/goals/invites boot pattern. */
export function loadStandingInstructions(): StandingInstructionsSnapshot[] {
  const rows = openDb()
    .prepare(
      `SELECT note_key, text, mechanism, sources, created_at, repo_task_skills
         FROM session_standing_instructions ORDER BY created_at DESC`,
    )
    .all() as unknown as StandingInstructionsRow[];
  return rows.map(rowToStandingInstructions);
}

/** Drop a snapshot whose launch did not happen. */
export function deleteStandingInstructions(noteKey: string): void {
  openDb().prepare(`DELETE FROM session_standing_instructions WHERE note_key = ?`).run(noteKey);
}

/**
 * Carry a snapshot across a note-key rotation - EVERY rotation, not only the first bind.
 *
 * `moveForemanInvite`'s policy, deliberately, and NOT `moveSessionLaunchTurn`'s. The launch
 * turn is a projection into one conversation and must not be carried into the next, so it
 * strands on a native-to-native rotation. This is a record of what governs the PROCESS -
 * `--append-system-prompt` is a flag on the running CLI, and Codex's value lives on the
 * mutated `LaunchConfig` that survives `clearContext` - and a `/clear` does not end the
 * process. Attach this to the initial-bind policy instead and the header goes blank on the
 * first `/clear` while the instruction it described is still in force.
 *
 * Last-write-wins on the destination, for `moveForemanInvite`'s reason: the moved row
 * followed the process, and anything already under the target key is that process's own
 * earlier state.
 */
export function moveStandingInstructions(fromKey: string, toKey: string): void {
  if (fromKey === toKey) return;
  const d = openDb();
  const row = getStandingInstructions(fromKey);
  if (!row) return;
  d.exec("BEGIN IMMEDIATE");
  try {
    d.prepare(
      `INSERT INTO session_standing_instructions (note_key, text, mechanism, sources, created_at, repo_task_skills)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(note_key) DO UPDATE SET
         text=excluded.text,
         mechanism=excluded.mechanism,
         sources=excluded.sources,
         created_at=excluded.created_at,
         repo_task_skills=excluded.repo_task_skills`,
    ).run(
      toKey,
      row.text,
      row.mechanism,
      JSON.stringify(row.sources),
      row.createdAt,
      row.repoTaskSkills ? JSON.stringify(row.repoTaskSkills) : null,
    );
    d.prepare(`DELETE FROM session_standing_instructions WHERE note_key = ?`).run(fromKey);
    d.exec("COMMIT");
  } catch (err) {
    if (d.isTransaction) d.exec("ROLLBACK");
    throw err;
  }
}

/**
 * Delete snapshots that belong to no live session and have gone stale. Returns how many.
 *
 * A row whose key still belongs to a session is never touched however old it is - that half
 * is `pruneSessionLaunchTurns`' and it is the half that matters.
 *
 * The other half is DELIBERATELY different, and the difference is the whole comment. Its
 * neighbours treat an empty `liveKeys` as "liveness unknown" and delete nothing, because
 * they are reachable from callers that cannot prove the session map has been swept. This one
 * is not: its only caller is `Registry.pruneStandingInstructions`, which returns early unless
 * `sweptSessions` is true, so by the time the set arrives here an empty one MEANS nothing is
 * live. Repeating the neighbours' guard would make the table unprunable in exactly the state
 * that most needs it - a daemon whose sessions have all exited - and every completed launch
 * that carried standing text would leave up to 8,000 characters behind for good.
 *
 * So liveness is proven by the CALLER and stated once, rather than inferred twice from the
 * shape of the argument.
 */
export function pruneStandingInstructions(liveKeys: Iterable<string>, olderThan: number): number {
  const keys = [...new Set(liveKeys)];
  const placeholders = keys.map(() => "?").join(",");
  const r = openDb()
    .prepare(
      `DELETE FROM session_standing_instructions
         WHERE created_at < ?${keys.length ? ` AND note_key NOT IN (${placeholders})` : ""}`,
    )
    .run(olderThan, ...keys);
  return Number(r.changes);
}

// ---- session launch work units (what each agent was started with) ----

/** One session's launch record: the work unit its agent's environment carries. */
export interface LaunchWorkUnitRecord {
  noteKey: string;
  workUnitId: string;
  createdAt: number;
}

interface LaunchWorkUnitRow {
  note_key: string;
  work_unit_id: string;
  created_at: number;
}

/**
 * Record what a launch that succeeded carries, replacing any earlier launch's row under this
 * key - an agent's environment belongs to its latest start. A launch that carries none deletes
 * the row instead (`deleteLaunchWorkUnit`); there is no "none" row.
 */
export function upsertLaunchWorkUnit(record: LaunchWorkUnitRecord): void {
  openDb()
    .prepare(
      `INSERT INTO session_launch_work_units (note_key, work_unit_id, created_at) VALUES (?, ?, ?)
       ON CONFLICT(note_key) DO UPDATE SET work_unit_id=excluded.work_unit_id, created_at=excluded.created_at`,
    )
    .run(record.noteKey, record.workUnitId, record.createdAt);
}

export function deleteLaunchWorkUnit(noteKey: string): void {
  openDb().prepare(`DELETE FROM session_launch_work_units WHERE note_key = ?`).run(noteKey);
}

/**
 * Every record, reloaded into the registry on start. A row whose id is not well formed - which
 * nothing in this build writes - is skipped rather than trusted: it could only tag a session
 * with something that is not a work unit.
 */
export function loadLaunchWorkUnits(): LaunchWorkUnitRecord[] {
  const rows = openDb()
    .prepare(`SELECT note_key, work_unit_id, created_at FROM session_launch_work_units`)
    .all() as unknown as LaunchWorkUnitRow[];
  return rows
    .filter((row) => isWorkUnitId(row.work_unit_id))
    .map((row) => ({ noteKey: row.note_key, workUnitId: row.work_unit_id, createdAt: row.created_at }));
}

/**
 * Carry a record across a note-key rotation - every rotation, as `moveStandingInstructions`
 * does and for its reason: a `/clear` or an assign starts a new conversation, not a new
 * process, and the variable is on the process. Last-write-wins on the destination.
 */
export function moveLaunchWorkUnit(fromKey: string, toKey: string): void {
  if (fromKey === toKey) return;
  const d = openDb();
  d.exec("BEGIN IMMEDIATE");
  try {
    const row = d
      .prepare(`SELECT work_unit_id, created_at FROM session_launch_work_units WHERE note_key = ?`)
      .get(fromKey) as { work_unit_id: string; created_at: number } | undefined;
    if (row) {
      d.prepare(
        `INSERT INTO session_launch_work_units (note_key, work_unit_id, created_at) VALUES (?, ?, ?)
         ON CONFLICT(note_key) DO UPDATE SET work_unit_id=excluded.work_unit_id, created_at=excluded.created_at`,
      ).run(toKey, row.work_unit_id, row.created_at);
      d.prepare(`DELETE FROM session_launch_work_units WHERE note_key = ?`).run(fromKey);
    }
    d.exec("COMMIT");
  } catch (err) {
    if (d.isTransaction) d.exec("ROLLBACK");
    throw err;
  }
}

/**
 * Delete records that belong to no live session and have gone stale. Returns how many.
 * `pruneStandingInstructions`' twin, with the same contract: its only caller,
 * `Registry.pruneLaunchWorkUnits`, proves liveness first, so an empty `liveKeys` means nothing
 * is live.
 */
export function pruneLaunchWorkUnits(liveKeys: Iterable<string>, olderThan: number): number {
  const keys = [...new Set(liveKeys)];
  const placeholders = keys.map(() => "?").join(",");
  const r = openDb()
    .prepare(
      `DELETE FROM session_launch_work_units
         WHERE created_at < ?${keys.length ? ` AND note_key NOT IN (${placeholders})` : ""}`,
    )
    .run(olderThan, ...keys);
  return Number(r.changes);
}

// ---- session blockers ----

/** A stored blocker and the two columns the wire record does not carry. */
export interface SessionBlockerRecord {
  noteKey: string;
  taskId: string | null;
  blocker: SessionBlocker;
  /** When a live session was last seen holding this key; null until first observed. */
  lastHeldAt: number | null;
}

interface SessionBlockerRow {
  note_key: string;
  task_id: string | null;
  kind: string;
  reason: string;
  waiting_on: string;
  resume_when: string;
  details: string | null;
  reference_url: string | null;
  started_at: number;
  updated_at: number;
  checked_at: number | null;
  reply: string | null;
  last_held_at: number | null;
  blocker_id: string | null;
}

const SESSION_BLOCKER_COLUMNS = `note_key, task_id, kind, reason, waiting_on, resume_when, details,
  reference_url, started_at, updated_at, checked_at, reply, last_held_at, blocker_id`;

function parseBlockerReply(raw: string | null): SessionBlockerReply | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<SessionBlockerReply> | null;
    if (!v || typeof v.flaggedAt !== "number" || typeof v.flaggedBy !== "string") return null;
    return {
      flaggedAt: v.flaggedAt,
      flaggedBy: v.flaggedBy,
      note: typeof v.note === "string" ? v.note : null,
      referenceUrl: typeof v.referenceUrl === "string" ? v.referenceUrl : null,
    };
  } catch {
    return null;
  }
}

function rowToSessionBlocker(r: SessionBlockerRow): SessionBlockerRecord {
  // An unknown kind (a newer build appended one) reads as `other` rather than dropping the
  // blocker: the hold is the part that must survive a downgrade, not the label.
  const kind = (SESSION_BLOCKER_KINDS as readonly string[]).includes(r.kind)
    ? (r.kind as SessionBlockerKind)
    : "other";
  return {
    noteKey: r.note_key,
    taskId: r.task_id,
    blocker: {
      id: r.blocker_id ?? `legacy:${r.note_key}:${r.started_at}`,
      kind,
      reason: r.reason,
      waitingOn: r.waiting_on,
      resumeWhen: r.resume_when,
      details: r.details,
      referenceUrl: r.reference_url,
      startedAt: r.started_at,
      updatedAt: r.updated_at,
      checkedAt: r.checked_at,
      reply: parseBlockerReply(r.reply),
    },
    lastHeldAt: r.last_held_at,
  };
}

/** Every stored blocker, reloaded into the registry on start. */
export function loadSessionBlockers(): SessionBlockerRecord[] {
  const rows = openDb()
    .prepare(`SELECT ${SESSION_BLOCKER_COLUMNS} FROM session_blockers ORDER BY started_at`)
    .all() as unknown as SessionBlockerRow[];
  return rows.map(rowToSessionBlocker);
}

/** Write a blocker whole: a first report, a re-report, a reply flag. */
export function upsertSessionBlocker(record: SessionBlockerRecord): void {
  const b = record.blocker;
  openDb()
    .prepare(
      `INSERT INTO session_blockers (${SESSION_BLOCKER_COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(note_key) DO UPDATE SET
         task_id=excluded.task_id, kind=excluded.kind, reason=excluded.reason,
         waiting_on=excluded.waiting_on, resume_when=excluded.resume_when,
         details=excluded.details, reference_url=excluded.reference_url,
         started_at=excluded.started_at, updated_at=excluded.updated_at,
         checked_at=excluded.checked_at, reply=excluded.reply, last_held_at=excluded.last_held_at,
         blocker_id=excluded.blocker_id`,
    )
    .run(
      record.noteKey, record.taskId, b.kind, b.reason, b.waitingOn, b.resumeWhen, b.details,
      b.referenceUrl, b.startedAt, b.updatedAt, b.checkedAt,
      b.reply ? JSON.stringify(b.reply) : null, record.lastHeldAt, b.id,
    );
}

/** Record that a live session holds each of these keys right now. */
export function touchSessionBlockersHeld(noteKeys: readonly string[], now: number): void {
  if (!noteKeys.length) return;
  openDb()
    .prepare(`UPDATE session_blockers SET last_held_at = ? WHERE note_key IN (${noteKeys.map(() => "?").join(",")})`)
    .run(now, ...noteKeys);
}

export function deleteSessionBlocker(noteKey: string): void {
  openDb().prepare(`DELETE FROM session_blockers WHERE note_key = ?`).run(noteKey);
}

/**
 * Carry a blocker across a note-key rotation - every rotation, as standing instructions move:
 * a `/clear` inside the same task does not resolve what the task is waiting on.
 */
export function moveSessionBlocker(fromKey: string, toKey: string): void {
  if (fromKey === toKey) return;
  const d = openDb();
  d.exec("BEGIN IMMEDIATE");
  try {
    d.prepare(`DELETE FROM session_blockers WHERE note_key = ? AND EXISTS
      (SELECT 1 FROM session_blockers WHERE note_key = ?)`).run(toKey, fromKey);
    d.prepare(`UPDATE session_blockers SET note_key = ? WHERE note_key = ?`).run(toKey, fromKey);
    d.exec("COMMIT");
  } catch (err) {
    if (d.isTransaction) d.exec("ROLLBACK");
    throw err;
  }
}

// ---- session awaitings (idle on purpose while a background process finishes) ----

/** A stored wait and the columns the wire record does not carry. */
export interface SessionAwaitingRecord {
  noteKey: string;
  taskId: string | null;
  /** The last session seen holding the wait; null for a row written before this was stored. */
  sessionId: string | null;
  awaiting: SessionAwaiting;
  /**
   * When the turn that declared the wait was seen to end, or null while it is still running.
   * Only a turn that starts after this is the session's wake.
   */
  settledAt: number | null;
  /**
   * The deliveries Mission Control's own automation (Foreman, a workflow, the harness, a
   * resident) claimed into the session while the wait stood, or shortly before it was declared
   * with their prompt not yet back, oldest first, each not yet matched to its turn: when it was claimed, and the delivered text's fingerprint
   * (`injectionFingerprint`). A turn whose prompt is one of them is that nudge and uses it up;
   * any other turn is the session's wake. A claim that provably never landed is removed.
   */
  pendingNudges: PendingNudge[];
  /**
   * A turn started while a delivery was pending and its prompt has not been reported yet: the
   * prompt decides whose turn it was, or, if none comes, the turn's end does.
   */
  undecidedTurn: boolean;
  /**
   * The session declared its wait again during that undecided turn. The turn is still decided,
   * so a delivery that started it is used up, but it no longer ends the wait: the agent has
   * just said it is still waiting. False whenever `undecidedTurn` is.
   */
  redeclaredInTurn: boolean;
  /**
   * The transcript time of the latest turn start the wait has judged or settled, or null before
   * any was read. A transcript's turn marker counts as a new turn only past this, in the
   * transcript's own time.
   */
  judgedTurnAt: number | null;
}

interface SessionAwaitingRow {
  note_key: string;
  task_id: string | null;
  awaiting_id: string;
  what: string;
  wake_source: string;
  expected_by: number;
  reference_url: string | null;
  details: string | null;
  started_at: number;
  updated_at: number;
  settled_at: number | null;
  pending_nudges: string | null;
  undecided_turn: number | null;
  redeclared_in_turn: number | null;
  session_id: string | null;
  judged_turn_at: number | null;
}

const SESSION_AWAITING_COLUMNS = `note_key, task_id, awaiting_id, what, wake_source, expected_by,
  reference_url, details, started_at, updated_at, settled_at, pending_nudges, undecided_turn, redeclared_in_turn, session_id, judged_turn_at`;

/** One automated delivery a waiting session has not yet started a turn for. */
export interface PendingNudge {
  at: number;
  /** `injectionFingerprint` of the delivered text, matched against the turn's prompt. */
  key: string;
  /**
   * The ids of the person sends (`notePersonDelivery`) in exactly these words made while this
   * delivery was pending. While any stands, the turn whose prompt matches cannot be told apart
   * from that person's and is read as the wake. Stored per send, so a send taken back after a
   * restart removes only its own claim. Absent when uncontested.
   */
  contestedBy?: string[];
}


/** A stored `pending_nudges` array, or empty for NULL or anything that is not one. */
function parsePendingNudges(raw: string | null): PendingNudge[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    if (!Array.isArray(v)) return [];
    return v.filter((n): n is PendingNudge =>
      typeof n === "object" && n !== null
      && typeof (n as PendingNudge).at === "number" && Number.isFinite((n as PendingNudge).at)
      && typeof (n as PendingNudge).key === "string")
      .map((n) => {
        const by = Array.isArray(n.contestedBy) ? n.contestedBy.filter((id): id is string => typeof id === "string") : [];
        return { at: n.at, key: n.key, ...(by.length > 0 ? { contestedBy: by } : {}) };
      });
  } catch {
    return [];
  }
}

function rowToSessionAwaiting(r: SessionAwaitingRow): SessionAwaitingRecord {
  // An unknown wake source (a newer build appended one) reads as `other` rather than dropping
  // the wait: the deadline is the part that must survive a downgrade, not the label.
  const wakeSource = (SESSION_AWAITING_WAKE_SOURCES as readonly string[]).includes(r.wake_source)
    ? (r.wake_source as SessionAwaitingWakeSource)
    : "other";
  return {
    noteKey: r.note_key,
    taskId: r.task_id,
    sessionId: r.session_id,
    awaiting: {
      id: r.awaiting_id,
      what: r.what,
      wakeSource,
      expectedBy: r.expected_by,
      referenceUrl: r.reference_url,
      details: r.details,
      startedAt: r.started_at,
      updatedAt: r.updated_at,
    },
    settledAt: r.settled_at,
    pendingNudges: parsePendingNudges(r.pending_nudges),
    undecidedTurn: r.undecided_turn === 1,
    redeclaredInTurn: r.undecided_turn === 1 && r.redeclared_in_turn === 1,
    judgedTurnAt: r.judged_turn_at,
  };
}

/** Every stored wait, reloaded into the registry on start. */
export function loadSessionAwaitings(): SessionAwaitingRecord[] {
  const rows = openDb()
    .prepare(`SELECT ${SESSION_AWAITING_COLUMNS} FROM session_awaitings ORDER BY started_at`)
    .all() as unknown as SessionAwaitingRow[];
  return rows.map(rowToSessionAwaiting);
}

/** Write a wait whole: a first declaration, a re-declaration, or the declaring turn's end. */
export function upsertSessionAwaiting(record: SessionAwaitingRecord): void {
  const a = record.awaiting;
  openDb()
    .prepare(
      `INSERT INTO session_awaitings (${SESSION_AWAITING_COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(note_key) DO UPDATE SET
         task_id=excluded.task_id, awaiting_id=excluded.awaiting_id, what=excluded.what,
         wake_source=excluded.wake_source, expected_by=excluded.expected_by,
         reference_url=excluded.reference_url, details=excluded.details,
         started_at=excluded.started_at, updated_at=excluded.updated_at, settled_at=excluded.settled_at,
         pending_nudges=excluded.pending_nudges, undecided_turn=excluded.undecided_turn,
         redeclared_in_turn=excluded.redeclared_in_turn, session_id=excluded.session_id,
         judged_turn_at=excluded.judged_turn_at`,
    )
    .run(
      record.noteKey, record.taskId, a.id, a.what, a.wakeSource, a.expectedBy, a.referenceUrl,
      a.details, a.startedAt, a.updatedAt, record.settledAt,
      record.pendingNudges.length ? JSON.stringify(record.pendingNudges) : null,
      record.undecidedTurn ? 1 : 0,
      record.undecidedTurn && record.redeclaredInTurn ? 1 : 0,
      record.sessionId,
      record.judgedTurnAt,
    );
}

export function deleteSessionAwaiting(noteKey: string): void {
  openDb().prepare(`DELETE FROM session_awaitings WHERE note_key = ?`).run(noteKey);
}

/**
 * Carry a wait across a note-key rotation, as `moveSessionBlocker` carries a blocker: the
 * process that declared it is the same one, so what it is waiting for has not changed.
 */
export function moveSessionAwaiting(fromKey: string, toKey: string): void {
  if (fromKey === toKey) return;
  const d = openDb();
  d.exec("BEGIN IMMEDIATE");
  try {
    d.prepare(`DELETE FROM session_awaitings WHERE note_key = ? AND EXISTS
      (SELECT 1 FROM session_awaitings WHERE note_key = ?)`).run(toKey, fromKey);
    d.prepare(`UPDATE session_awaitings SET note_key = ? WHERE note_key = ?`).run(toKey, fromKey);
    d.exec("COMMIT");
  } catch (err) {
    if (d.isTransaction) d.exec("ROLLBACK");
    throw err;
  }
}

// ---- usage ledger (API-equivalent estimates and token usage) ----

/**
 * The columns an OTel datapoint may land in, keyed by the name the ingest uses.
 *
 * A WHITELIST, and the only reason `upsertUsageCell` can interpolate a column name into
 * SQL at all: the value is looked up here, never taken from the wire. A `type` attribute
 * the exporter invents tomorrow finds no entry and is dropped, which is the right answer
 * for a tier we cannot price into a column that does not exist.
 */
const USAGE_COLS = {
  costUsd: "cost_usd",
  input: "input",
  output: "output",
  cacheRead: "cache_read",
  cacheWrite: "cache_write",
} as const;
export type UsageCol = keyof typeof USAGE_COLS;

/** The identity of one export window, as the ingest resolves it. */
export interface UsageCell {
  noteKey: string;
  /** Provenance only - which live session we believed this key belonged to. */
  sessionId: string | null;
  agent: string;
  /** Empty string when the datapoint carried no such attribute; never null. See the table. */
  modelId: string;
  querySource: string;
  /** The datapoint's dedup identity, as text. Never parsed as a JS number. */
  windowEndNs: string;
  /** Window end in epoch ms, derived with BigInt division. */
  ts: number;
}

/**
 * Record one metric's value for one export window.
 *
 * REPLACE on conflict, never SUM, and the direction is the whole point. OTel delta
 * datapoints carry a unique `(start, end)` window, so a retried or duplicated POST
 * arrives with the same `window_end_ns` and overwrites the row with an identical value -
 * it cannot double-count. An additive upsert would double-count on exactly that retry,
 * which is the failure this is here to make impossible. The cumulative total is `SUM`
 * over rows at read time.
 *
 * One COLUMN at a time, because `cost.usage` and `token.usage` are separate metrics
 * sharing one window: each datapoint updates only its own column, which makes the writes
 * order-independent and lets a partial export (cost arrived, tokens didn't) still be
 * correct for what it carried.
 *
 * `ts` is also refreshed, so a cumulative series - whose rows are replaced rather than
 * accumulated - still reports the freshness of its LATEST export rather than of its first.
 */
export function upsertUsageCell(k: UsageCell, col: UsageCol, value: number): void {
  const c = USAGE_COLS[col];
  if (!c) throw new Error(`refusing to write an unknown usage column: ${String(col)}`);
  openDb()
    .prepare(
      `INSERT INTO usage_ledger
         (note_key, session_id, agent, model_id, query_source, window_end_ns, ts, writer, ${c})
       VALUES (?, ?, ?, ?, ?, ?, ?, 'otel', ?)
       ON CONFLICT(note_key, model_id, query_source, window_end_ns)
         DO UPDATE SET ${c} = excluded.${c},
                       ts = MAX(usage_ledger.ts, excluded.ts),
                       writer = excluded.writer,
                       session_id = COALESCE(excluded.session_id, usage_ledger.session_id)`,
    )
    .run(k.noteKey, k.sessionId, k.agent, k.modelId, k.querySource, k.windowEndNs, k.ts, value);
}

export interface UsageSourceCursor {
  offset: number;
  modelId: string | null;
  discardPartial: boolean;
  fileId: string | null;
}

export interface DurableUsageEvent {
  identity: string;
  ts: number;
  modelId: string | null;
  querySource: string;
  input: number;
  output: number;
  reasoningOutput: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number | null;
  pricingVersion: string;
}

/**
 * Fill previously unknown estimates without changing tokens, cursors, or priced history.
 * This deliberately scans and prices a harness's backlog synchronously in one transaction:
 * an estimator failure must roll back every update in that pass. A large unpriced backlog
 * can therefore delay HTTP, SSE, and live ingestion on the daemon's event loop. If recovery
 * volume warrants batching, use resumable bounded passes with an explicit partial-commit
 * contract rather than yielding while this transaction holds the shared connection.
 */
export function priceUnpricedUsage(
  agent: string,
  estimate: import("./harness/types.ts").UsageSpec["estimate"],
): string[] {
  const d = openDb();
  const changed = new Set<string>();
  const rows = d.prepare(`SELECT rowid AS rowId, note_key AS noteKey,
      model_id AS modelId, window_end_ns AS identity, ts, query_source AS querySource,
      input, output, reasoning_output AS reasoningOutput,
      cache_read AS cacheRead, cache_write AS cacheWrite
    FROM usage_ledger WHERE agent = ? AND cost_known = 0 AND cost_basis = 'unpriced'
      AND writer IN ('rollout', 'report')`).all(agent) as unknown as Array<
        import("./harness/types.ts").HarnessUsageEvent & { rowId: number; noteKey: string }
      >;
  const update = d.prepare(`UPDATE usage_ledger SET cost_usd = ?, cost_known = 1,
    cost_basis = 'api-equivalent', pricing_version = ?
    WHERE rowid = ? AND cost_known = 0 AND cost_basis = 'unpriced'`);
  try {
    d.exec("BEGIN IMMEDIATE;");
    for (const row of rows) {
      const priced = estimate({ ...row, vendorCostUsd: null });
      if (!priced) continue;
      if (update.run(priced.costUsd, priced.pricingVersion, row.rowId).changes > 0) {
        changed.add(row.noteKey);
      }
    }
    d.exec("COMMIT;");
  } catch (err) {
    try { d.exec("ROLLBACK;"); } catch {}
    throw err;
  }
  return [...changed];
}

/** Last committed byte position for a harness-owned usage stream. */
export function usageCursorFor(sourceKey: string): UsageSourceCursor {
  const row = openDb()
    .prepare(`SELECT offset, model_id, discard_partial, file_id FROM usage_sources WHERE source_key = ?`)
    .get(sourceKey) as { offset: number; model_id: string; discard_partial: number; file_id: string } | undefined;
  return row
    ? {
      offset: row.offset,
      modelId: row.model_id || null,
      discardPartial: row.discard_partial === 1,
      fileId: row.file_id || null,
    }
    : { offset: 0, modelId: null, discardPartial: false, fileId: null };
}

/** Keep an observed source's cursor alive without changing its committed byte position. */
export function touchUsageSource(sourceKey: string, observedAt: number): boolean {
  return openDb()
    .prepare(`UPDATE usage_sources SET updated_at = ? WHERE source_key = ?`)
    .run(observedAt, sourceKey).changes > 0;
}

/**
 * Commit request events and their new cursor atomically.
 *
 * Event identity is immutable economic history: a replay may fill missing live-session
 * provenance, but never recalculates tokens or dollars with a newer price snapshot.
 */
export function commitUsageRead(input: {
  sourceKey: string;
  noteKey: string;
  sessionId: string | null;
  agent: string;
  cursor: UsageSourceCursor;
  events: DurableUsageEvent[];
  updatedAt: number;
}): void {
  const d = openDb();
  const insert = d.prepare(
    `INSERT INTO usage_ledger
       (note_key, session_id, agent, model_id, query_source, window_end_ns, ts,
        cost_usd, cost_basis, cost_known, pricing_version, input, output,
        reasoning_output, cache_read, cache_write, writer)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'rollout')
     ON CONFLICT(note_key, model_id, query_source, window_end_ns)
       DO UPDATE SET session_id = COALESCE(usage_ledger.session_id, excluded.session_id)`,
  );
  try {
    d.exec("BEGIN IMMEDIATE;");
    for (const event of input.events) {
      insert.run(
        input.noteKey,
        input.sessionId,
        input.agent,
        event.modelId ?? "",
        event.querySource,
        event.identity,
        event.ts,
        event.costUsd ?? 0,
        event.costUsd === null ? "unpriced" : "api-equivalent",
        event.costUsd === null ? 0 : 1,
        event.pricingVersion,
        event.input,
        event.output,
        event.reasoningOutput,
        event.cacheRead,
        event.cacheWrite,
      );
    }
    d.prepare(
      `INSERT INTO usage_sources
         (source_key, agent, offset, model_id, discard_partial, file_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_key) DO UPDATE SET
         offset = excluded.offset,
         model_id = excluded.model_id,
         discard_partial = excluded.discard_partial,
         file_id = excluded.file_id,
         updated_at = excluded.updated_at`,
    ).run(
      input.sourceKey,
      input.agent,
      input.cursor.offset,
      input.cursor.modelId ?? "",
      input.cursor.discardPartial ? 1 : 0,
      input.cursor.fileId ?? "",
      input.updatedAt,
    );
    d.exec("COMMIT;");
  } catch (err) {
    try { d.exec("ROLLBACK;"); } catch {}
    throw err;
  }
}

/** One model's usage from a headless run, already valued by its runner. */
export interface AutomationUsageRow {
  modelId: string;
  input: number;
  output: number;
  reasoningOutput: number;
  cacheRead: number;
  cacheWrite: number;
  /** Null when the runner declined to value it; stored as cost_known = 0. */
  costUsd: number | null;
  basis: string;
  pricingVersion: string;
}

/**
 * Record one finished headless run: a row per model, keyed to the ROLE that spent it.
 *
 * `note_key` is the role rather than a session, which is the whole point - these runs have
 * no card, and until they had a key of their own their spend was either absent from the
 * ledger (Codex, which exports nothing from an ephemeral run) or present under a uuid
 * belonging to nothing (Claude, whose headless runs still export OTel under a fresh session
 * id). Either way it was unanswerable. A stable key per role makes "what does the Inspector
 * cost" a query.
 *
 * `session_id` is NULL by construction. The column is provenance - which live card we
 * believed the key belonged to - and asserting one here would be inventing the very link
 * this whole path exists because it does not exist.
 *
 * ON CONFLICT DO NOTHING, unlike `upsertUsageCell`'s replace and `commitUsageRead`'s
 * provenance fill. The conflict target is (note_key, model_id, query_source, window_end_ns)
 * and `window_end_ns` holds the RUN's own id, so a conflict means precisely "this exact run
 * was already recorded" - which happens when the Foreman worker retries a POST it never saw
 * the response to. The row is immutable economic history and the retry carries identical
 * numbers, so the correct action is to keep the first and add nothing.
 */
export function recordAutomationUsage(input: {
  role: string;
  agent: string;
  runId: string;
  otelSessionId?: string;
  ts: number;
  models: AutomationUsageRow[];
}): void {
  const d = openDb();
  const insert = d.prepare(
    `INSERT INTO usage_ledger
       (note_key, session_id, agent, model_id, query_source, window_end_ns, otel_session_id, ts,
        cost_usd, cost_basis, cost_known, pricing_version, input, output,
        reasoning_output, cache_read, cache_write, spend_kind, writer)
     VALUES (?, NULL, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'automation', 'report')
     ON CONFLICT(note_key, model_id, query_source, window_end_ns) DO NOTHING`,
  );
  try {
    d.exec("BEGIN IMMEDIATE;");
    for (const m of input.models) {
      insert.run(
        input.role,
        input.agent,
        m.modelId,
        input.runId,
        input.otelSessionId ?? null,
        input.ts,
        m.costUsd ?? 0,
        m.costUsd === null ? "unpriced" : m.basis,
        m.costUsd === null ? 0 : 1,
        m.pricingVersion,
        m.input,
        m.output,
        m.reasoningOutput,
        m.cacheRead,
        m.cacheWrite,
      );
    }
    d.exec("COMMIT;");
  } catch (err) {
    try { d.exec("ROLLBACK;"); } catch {}
    throw err;
  }
}

/**
 * Record one driven turn's usage: a row per model, keyed to the card that spent it.
 *
 * The third ledger writer, and the one that makes Claude session spend not depend on an
 * exporter. `recordAutomationUsage` reads a headless run's envelope; this reads the SAME
 * envelope off a supervised session's `result` frame. The difference is only what the row is
 * keyed to - a role there, a real note key here - so a card's chip and the fleet total both
 * find it through the queries they already use.
 *
 * `window_end_ns` holds the TURN's own uuid, exactly as an automation row holds the run's.
 * That is what makes ON CONFLICT DO NOTHING correct rather than lossy: a conflict means "this
 * turn is already recorded", which happens when a driver re-emits a `result` it already
 * reported - a resumed stream replaying its tail, a supervisor reconnecting. The numbers are
 * identical and the row is immutable economic history, so keeping the first is the answer.
 *
 * `cost_basis` is 'reported' and `pricing_version` is empty because Claude Code priced this
 * itself, from rates the account has and this repo does not. Same provenance as an OTel row,
 * because it is the same arithmetic by the same CLI - only the transport differs, and the
 * transport is what was broken.
 */
export function recordDriverSessionUsage(input: {
  noteKey: string;
  sessionId: string | null;
  agent: string;
  turnId: string;
  ts: number;
  snapshot?: { usage: SdkUsage; resumed: boolean };
  models: readonly {
    modelId: string;
    input: number;
    output: number;
    reasoningOutput: number;
    cacheRead: number;
    cacheWrite: number;
    reportedCostUsd: number | null;
  }[];
}): readonly import("@shared/llm-spend.ts").LlmSpendModelUsage[] {
  if (input.models.length === 0) return [];
  const d = openDb();
  const insert = d.prepare(
    `INSERT INTO usage_ledger
       (note_key, session_id, agent, model_id, query_source, window_end_ns, ts,
        cost_usd, cost_basis, cost_known, pricing_version, input, output,
        reasoning_output, cache_read, cache_write, spend_kind, writer)
     VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, 'session', 'driver')
     ON CONFLICT(note_key, model_id, query_source, window_end_ns) DO NOTHING`,
  );
  try {
    d.exec("BEGIN IMMEDIATE;");
    // Claim the result before interpreting lower counters as a reset. Unlike economic
    // rows, receipts survive retention, including baseline-only results with no ledger row.
    // This claim rolls back with the snapshot/ledger write if any part fails.
    const receipt = d.prepare(`INSERT OR IGNORE INTO driver_usage_receipts (note_key, turn_id)
      VALUES (?, ?)`).run(input.noteKey, input.turnId);
    if (receipt.changes === 0) {
      d.exec("COMMIT;");
      return [];
    }
    const previousRow = d.prepare("SELECT snapshot_json, baseline_gap_turn_id, unpriced_baseline_models_json FROM driver_usage_snapshots WHERE note_key = ?")
      .get(input.noteKey) as { snapshot_json: string; baseline_gap_turn_id: string | null; unpriced_baseline_models_json: string } | undefined;
    const previous = previousRow ? JSON.parse(previousRow.snapshot_json) as SdkUsage : null;
    // A legacy/imported resume has no trustworthy starting point. Its ledger may
    // already be inflated, so summing those rows would merely hide the next few turns.
    // Establish a baseline once, retaining an explicit gap rather than booking history.
    const baselineOnly = !!input.snapshot?.resumed && previous === null;
    let models = baselineOnly ? [] : input.snapshot
      ? cumulativeUsageDelta(input.snapshot.usage, previous).models ?? []
      : input.models;
    let unpricedBaselineModels: string[] = baselineOnly
      ? (input.snapshot?.usage.models ?? []).filter(m => m.reportedCostUsd === null).map(m => m.modelId)
      : previousRow ? JSON.parse(previousRow.unpriced_baseline_models_json) : [];
    if (input.snapshot && previous && unpricedBaselineModels.length) {
      const current = input.snapshot.usage;
      const priorModels = new Map(previous.models?.map(m => [m.modelId, m]));
      // A proven reset retires the legacy cost uncertainty even if this result is still
      // unpriced. Use the same reset predicates as the cumulative delta/baseline logic.
      unpricedBaselineModels = cumulativeUsageReset(current, previous) ? []
        : unpricedBaselineModels.filter(id => {
          const prior = priorModels.get(id);
          const model = current.models?.find(m => m.modelId === id);
          return !prior || !model || !cumulativeModelUsageReset(model, prior);
        });
    }
    if (unpricedBaselineModels.length) {
      // If the initial legacy snapshot had no price, the first later price is also
      // a baseline, not new spend. Preserve token deltas while marking price unknown.
      models = models.map(m => unpricedBaselineModels.includes(m.modelId)
        ? { ...m, reportedCostUsd: null } : m);
    }
    for (const m of models) {
      insert.run(
        input.noteKey,
        input.sessionId,
        input.agent,
        m.modelId,
        input.turnId,
        input.ts,
        m.reportedCostUsd ?? 0,
        m.reportedCostUsd === null ? "unpriced" : "reported",
        m.reportedCostUsd === null ? 0 : 1,
        m.input,
        m.output,
        m.reasoningOutput,
        m.cacheRead,
        m.cacheWrite,
      );
    }
    if (input.snapshot) {
      const baseline = cumulativeUsageBaseline(input.snapshot.usage, previous);
      d.prepare(`INSERT INTO driver_usage_snapshots
        (note_key, snapshot_json, baseline_gap_turn_id, unpriced_baseline_models_json, updated_at)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(note_key) DO UPDATE SET
        snapshot_json = excluded.snapshot_json,
        unpriced_baseline_models_json = excluded.unpriced_baseline_models_json,
        updated_at = excluded.updated_at`)
        .run(input.noteKey, JSON.stringify(baseline), baselineOnly ? input.turnId : null,
          JSON.stringify(unpricedBaselineModels.filter(id =>
            !baseline.models?.some(m => m.modelId === id && m.reportedCostUsd !== null))), input.ts);
    }
    d.exec("COMMIT;");
    if (baselineOnly) {
      console.warn(`[usage] ${input.noteKey}: resumed without a usage checkpoint; result ${input.turnId} establishes the baseline only (transition usage unknown)`);
    }
    return models;
  } catch (err) {
    try { d.exec("ROLLBACK;"); } catch {}
    throw err;
  }
}

/**
 * Record what one feature of an external pipeline engine cost.
 *
 * The FIFTH ledger writer, and the first whose subject is not this app. An observed engine
 * spends on its own schedule, in its own worktrees, under no card and no dispatch of ours -
 * which is exactly the property `spend_kind = 'automation'` selects for, so these rows fold
 * into the automation strip beside the Foreman's and stay out of fleet session spend without
 * any query learning that pipelines exist.
 *
 * **The row is REPLACED, not summed, and that is the whole idempotency story.** `window_end_ns`
 * holds the feature's own key, and the value written is the engine's own whole-feature total
 * as it committed it - so a re-projection re-reads the same record and writes the same row.
 * The other three automation-shaped writers can use DO NOTHING because their subject is one
 * finished run whose numbers never move again; a feature's committed record CAN be rewritten
 * by the engine (a re-ship, a repair), and DO NOTHING would pin the first figure for ever
 * while DO UPDATE with addition would double it on the next rebuild of a cache this database
 * is allowed to lose at any time.
 *
 * `ts` is when the ENGINE wrote the record rather than when we read it, which is what keeps a
 * feature that shipped last week out of today's automation figure after a daemon restart
 * re-reads it.
 *
 * `model_id` and `query_source` are empty strings rather than null, for the reason stated on
 * the table: they are in the UNIQUE index this upsert targets, and SQLite treats NULLs there
 * as distinct - one nullable half turns every upsert into an insert.
 */
export function recordPipelineUsage(input: {
  /** The spend role, from `PIPELINE_SPEND_ROLES`. Lands in `note_key`. */
  role: string;
  /**
   * The engine's own writer id, from `PIPELINE_SPEND_WRITERS` - `conductor` today.
   * Passed rather than hardcoded here so that appending a second engine cannot silently
   * file its rows under the first one's provenance.
   */
  writer: string;
  /** The feature's own key - `pipelineRunKey`. The dedup key, in `window_end_ns`. */
  featureKey: string;
  /** Which engine, for the `agent` column. */
  agent: string;
  ts: number;
  costUsd: number;
  /** Every dispatch behind `costUsd` was priced. False stores it as unpriced. */
  costKnown: boolean;
  input: number;
  output: number;
  reasoningOutput: number;
  cacheRead: number;
  cacheWrite: number;
}): void {
  openDb()
    .prepare(
      `INSERT INTO usage_ledger
         (note_key, session_id, agent, model_id, query_source, window_end_ns, ts,
          cost_usd, cost_basis, cost_known, pricing_version, input, output,
          reasoning_output, cache_read, cache_write, spend_kind, writer)
       VALUES (?, NULL, ?, '', '', ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, 'automation', ?)
       ON CONFLICT(note_key, model_id, query_source, window_end_ns) DO UPDATE SET
         ts=excluded.ts,
         cost_usd=excluded.cost_usd,
         cost_basis=excluded.cost_basis,
         cost_known=excluded.cost_known,
         input=excluded.input,
         output=excluded.output,
         reasoning_output=excluded.reasoning_output,
         cache_read=excluded.cache_read,
         cache_write=excluded.cache_write`,
    )
    .run(
      input.role,
      input.agent,
      input.featureKey,
      input.ts,
      input.costKnown ? input.costUsd : 0,
      // 'reported' because the engine's own provider priced it - the same provenance a
      // driver row has, and for the same reason: the arithmetic was done by the CLI that
      // holds the account's rates, not by a price snapshot in this repository.
      input.costKnown ? "reported" : "unpriced",
      input.costKnown ? 1 : 0,
      input.input,
      input.output,
      input.reasoningOutput,
      input.cacheRead,
      input.cacheWrite,
      input.writer,
    );
}

/**
 * Whether this note key's spend is already owned by a session's DRIVER.
 *
 * The guard that keeps one writer per note key now that Claude has two candidates. A driven
 * session's subprocess is ordinary Claude Code, so it exports OTel for the same turns its
 * driver already reported; without this, both land and the card reads double.
 *
 * Durable rather than a walk over live sessions, and that is the load-bearing part: OTel
 * arrives on an export interval, so a datapoint routinely lands AFTER the session it belongs
 * to has exited and left the live map. A liveness test would admit exactly those late
 * datapoints and double-count the end of every driven session.
 *
 * TWO clauses, because neither is airtight alone and they fail at opposite ends of a session:
 *
 *   1. The key belongs to a driven session (`sdk_sessions`). This is what covers the FIRST
 *      turn, where no driver row exists yet: the supervisor records the binding when the
 *      driver binds, on the `init` frame, long before a turn completes. Matches `id` as well
 *      as `agent_session_id` because `noteKeyFor` falls back to the session id until the
 *      binding lands, so an early turn's rows are keyed to `sdk:<uuid>`.
 *   2. The ledger already holds a driver row for the key. This covers the other end - a
 *      datapoint that lands after the session went quiet, or after a `/clear` rotation retired
 *      an `agent_session_id`.
 *
 * BOTH ARE BOUNDED IN TIME, and that bound is not tidiness - without it this guard silently
 * becomes the very bug it was added to prevent. A conversation driven through the Agent SDK can
 * later be continued as a plain terminal `claude --resume <id>`: a DISCOVERED session, with no
 * driver, whose note key is that same id. Neither table forgets - `sdk_sessions` rows are never
 * deleted and driver rows live for the ledger's 180 days - so an unbounded test would keep
 * dropping that session's datapoints for months, and the exporter is the ONLY party that can
 * ever report a discovered session's cost. Its spend would vanish permanently and silently,
 * which is exactly the failure this change exists to close, relocated one workflow sideways.
 *
 * The window only has to outlast the gap between a turn happening and its export arriving.
 * Exports are pushed on `exportIntervalMs`, capped at 60s by `COST_EXPORT_INTERVAL_MAX_MS`, and
 * stop entirely once the subprocess exits - so an hour is generous by orders of magnitude while
 * bounding the wrong-way cost to "a hand-off to a terminal in the same hour may lose up to an
 * hour of that session's export", instead of losing all of it forever.
 *
 * A turn STARTING refreshes `sdk_sessions.updated_at` - `setSdkSessionTurnInProgress` in
 * `src/server/sdk/store.ts`, called by the supervisor as it accepts the turn - which is what
 * keeps clause 1 true through a long turn whose own driver row does not exist yet.
 */
const DRIVER_OWNERSHIP_WINDOW_MS = 60 * 60 * 1000;

export function sdkOwnedNoteKey(noteKey: string, now = Date.now()): boolean {
  const since = now - DRIVER_OWNERSHIP_WINDOW_MS;
  const r = openDb()
    .prepare(
      `SELECT 1 AS x FROM sdk_sessions
         WHERE (agent_session_id = ? OR id = ?) AND updated_at >= ?
       UNION ALL
       SELECT 1 AS x FROM usage_ledger
         WHERE note_key = ? AND writer = 'driver' AND ts >= ?
       LIMIT 1`,
    )
    .get(noteKey, noteKey, since, noteKey, since) as { x: number } | undefined;
  return Boolean(r);
}

/** Where the last observed OTLP export is remembered, so a restart does not forget it. */
const OTEL_SEEN_ENTRY = APP_CONFIG_ENTRIES.costOtelLastSeen;

/**
 * How often the last-seen stamp is actually persisted.
 *
 * Exports arrive every `exportIntervalMs` - 15s by default, per live session - so writing on
 * each one would turn a passive health signal into a steady stream of database writes for a
 * value nothing reads more than once every few seconds. A minute of granularity is far finer
 * than the staleness window that consumes it.
 */
const OTEL_SEEN_WRITE_THROTTLE_MS = 60_000;

/**
 * Remember that an attributable OTLP export ARRIVED, whatever became of its datapoints.
 *
 * Called from the ingest before any datapoint is filtered, and that position is the whole
 * point. The obvious implementation of "is the exporter working" is to look for rows it wrote,
 * and it is unsound here for two independent reasons:
 *
 *   - Rows are DROPPED for a driven session, deliberately, by `sdkOwnedNoteKey`. A fleet of
 *     embedded sessions with a perfectly healthy exporter writes no `otel` row at all, so a
 *     row test would report a broken exporter and the panel would cry wolf. (In practice
 *     headless automation twins land under un-owned keys and mask this, which is luck rather
 *     than design - it disappears the moment the loops are switched off.)
 *   - Rows are PRUNED at 180 days and, worse, an unbounded "has one ever existed" test never
 *     goes back to false. An exporter that worked and then silently stopped - exactly the
 *     failure this whole change exists to make visible - would keep reporting healthy for
 *     months while every terminal session read $0.
 *
 * Arrival is what the flag claims to measure, so arrival is what it measures.
 */
export function noteOtelExportSeen(now: number): void {
  const previous = getAppConfig(OTEL_SEEN_ENTRY);
  // One comparison, two properties, and both are wanted. It throttles a rewrite that is sooner
  // than the granularity anything reads, AND it refuses to move the stamp BACKWARDS - a clock
  // that steps back must not be able to age a live exporter into looking dead.
  if (typeof previous === "number" && now - previous < OTEL_SEEN_WRITE_THROTTLE_MS) return;
  setAppConfig(OTEL_SEEN_ENTRY, now);
}

/** When an OTLP export was last observed arriving, or null if one never has. */
export function lastOtelExportSeenAt(): number | null {
  const stored = getAppConfig(OTEL_SEEN_ENTRY);
  return typeof stored === "number" ? stored : null;
}

/**
 * Whether any CLAUDE session spend was recorded on or after `tsMs`.
 *
 * Pairs with the stamp above to answer "is the exporter silent while there is work to report".
 * Silence on its own proves nothing - a machine nobody has used since Friday has no exports
 * because it has no sessions, and warning about that would be noise that teaches an operator
 * to ignore the panel.
 *
 * `agent = 'claude'` is the whole point of the name, and leaving it out defeats the pairing it
 * exists to serve. Codex's rollout reader writes `spend_kind = 'session'` rows too, so an
 * unscoped test counts a fleet whose only recent work was CODEX as "active" - and since no
 * Claude session ran, no Claude export arrived either, so the panel would announce that Claude
 * Code's exporter is broken on a machine where it simply had nothing to report. That is the
 * exact false alarm the activity half was added to prevent, so the activity has to be measured
 * for the same harness whose exporter is being judged.
 *
 * The column is trustworthy for this: the OTel ingest writes `'claude'`, the driver writes the
 * session's own agent, and the rollout reader writes the source session's.
 */
export function hasClaudeSessionUsageSince(tsMs: number): boolean {
  const r = openDb()
    .prepare(
      `SELECT 1 AS x FROM usage_ledger
        WHERE ${SESSION_SPEND_ONLY} AND agent = 'claude' AND ts >= ? LIMIT 1`,
    )
    .get(tsMs) as { x: number } | undefined;
  return Boolean(r);
}

/**
 * The SQL predicate for "this row is a card's spend, not the app's own".
 *
 * Two clauses, and the second is the subtle one. Excluding automation rows is obvious. The
 * subquery excludes their TWINS: a headless `claude -p` run is Claude Code, so it exports
 * OTel exactly as a human's session does, under the fresh session id it minted for itself.
 * Those datapoints arrive with a real `session.id`, so `applyOtelMetrics` accepts them - as
 * it should, it cannot tell - and they land as ordinary session rows under a note key that
 * matches no card and never will. They were being counted as fleet session spend before
 * this existed; now that the same run is recorded properly under its role, counting them
 * too would bill it twice.
 *
 * A resumed turn records its provider's OTel session ID alongside its distinct spend key.
 * Historical and first-turn reports already use the session ID as their spend key.
 * The lookup works regardless of which report arrives first.
 *
 * `sessionCostFor` applies the first clause only. A card cannot hold a role as its note key,
 * so the filter is belt-and-braces rather than load-bearing - but it makes "automation
 * spend never appears on a card" a property of the query instead of a property of what
 * callers happen to pass. The twin subquery is deliberately NOT added there: that is a
 * per-card read on a hot path, and a twin's note key is a uuid no session ever holds.
 */
const SESSION_SPEND_ONLY = `spend_kind = 'session' AND ${sessionHasNoAutomationTwin("usage_ledger.note_key")}`;

/** One role's headless spend over a window. */
export interface AutomationRoleSpend {
  role: string;
  costUsd: number | null;
  tokens: number;
  runs: number;
}

/** Session-ledger spend strictly inside a rolling window; any unpriced row makes the total unknown. */
export function sessionSpendSince(noteKeys: readonly string[], tsMs: number): {
  costUsd: number | null; entries: Array<{ at: number; costUsd: number | null }>;
} {
  if (noteKeys.length === 0) return { costUsd: 0, entries: [] };
  const rows = openDb().prepare(`SELECT ts, cost_usd, cost_known FROM usage_ledger
    WHERE spend_kind = 'session' AND note_key IN (${noteKeys.map(() => "?").join(",")}) AND ts > ?
    ORDER BY ts`).all(...noteKeys, tsMs) as Array<{ ts: number; cost_usd: number; cost_known: number }>;
  const entries = rows.map((r) => ({ at: r.ts, costUsd: r.cost_known === 1 ? r.cost_usd : null }));
  return { costUsd: entries.some((r) => r.costUsd === null) ? null : entries.reduce((sum, r) => sum + r.costUsd!, 0), entries };
}

/**
 * What each role spent since `tsMs`, newest-heaviest first.
 *
 * Grouped by role rather than returned as one figure because the roles are the answerable
 * unit: "the loops cost $9 today" prompts no action, while "Foreman verify cost $6 of it"
 * points at the 106 KB prompt that did it. `runs` counts DISTINCT run ids rather than rows,
 * since a run that used two models writes two.
 *
 * Cost is null for a role whose window contains an unpriced row, on exactly the rule
 * `fleetEstimatedCostSince` uses: a subtotal of the priced rows would read as a total.
 */
export function automationSpendSince(tsMs: number): AutomationRoleSpend[] {
  return automationRoles(openDb(), tsMs);
}

/**
 * One session's estimated API-equivalent cost, or null when the ledger has never heard
 * of its key.
 *
 * Null rather than a zeroed summary, deliberately: "we have not been told" and "it cost
 * nothing" are different claims, and only the first is ever true of a session with no
 * rows. A card that showed `$0.00` for an untracked session would be asserting the one
 * of the two that is false.
 *
 * The per-field `?? 0` is the same defence `episodesFor`'s row mapper takes: these rows
 * outlive the daemon that wrote them, so a column added later reads as absent on an old
 * row rather than as `undefined` arriving on the wire.
 */
export function sessionCostFor(noteKey: string): SessionCost | null {
  const rows = openDb()
    .prepare(
      `SELECT cost_basis, unknown = 0 AS cost_known, cost_usd, input, output, reasoning_output,
              cache_read, cache_write, model_id, pricing_version,
              (SELECT ts FROM usage_ledger INDEXED BY idx_session_usage_latest
                WHERE note_key = $key AND spend_kind = 'session' ORDER BY ts DESC LIMIT 1) AS ts
         FROM session_usage_totals WHERE note_key = $key`,
    )
    .all({ $key: noteKey }) as unknown as Array<{
      cost_basis: string; cost_known: number; cost_usd: number; input: number; output: number;
      reasoning_output: number; cache_read: number; cache_write: number; model_id: string;
      pricing_version: string; ts: number;
    }>;
  if (!rows.length) return null;
  const bases = new Set(rows.map((r) => r.cost_basis));
  const mixed = bases.size !== 1;
  const rawBasis = mixed ? "unpriced" : rows[0]!.cost_basis;
  const basis: CostBasis = rawBasis === "reported" || rawBasis === "api-equivalent"
    ? rawBasis
    : "unpriced";
  const known = !mixed && rows.every((r) => r.cost_known === 1);
  return {
    costUsd: known ? rows.reduce((n, r) => n + r.cost_usd, 0) : null,
    basis: known ? basis : "unpriced",
    pricingModels: [...new Set(rows.map((r) => r.model_id).filter(Boolean))].sort(),
    pricingVersions: [...new Set(rows.map((r) => r.pricing_version).filter(Boolean))].sort(),
    input: rows.reduce((n, r) => n + r.input, 0),
    output: rows.reduce((n, r) => n + r.output, 0),
    reasoningOutput: rows.reduce((n, r) => n + r.reasoning_output, 0),
    cacheRead: rows.reduce((n, r) => n + r.cache_read, 0),
    cacheWrite: rows.reduce((n, r) => n + r.cache_write, 0),
    updatedAt: rows[0]!.ts,
  };
}

/**
 * Fleet-wide API-equivalent estimate since `tsMs`, regardless of who calculated it.
 *
 * Null when even one row is unpriced: returning the sum of known rows would present a
 * partial subtotal as the fleet's total. Zero remains the truthful answer for no rows.
 *
 * SESSION spend only. The autonomous loops' own runs are reported separately by
 * `automationSpendSince` and deliberately not folded in here: session cost is work an
 * operator asked for, and the loops are overhead they did not. Adding the two into one
 * headline would make the number that answers "what is my fleet costing me" move when
 * nobody asked for anything, and there would be no way to see which half had moved.
 */
export function fleetEstimatedCostSince(tsMs: number): number | null {
  return sessionWindow(openDb(), tsMs).costUsd;
}

export function automationEstimatedCostSince(tsMs: number): number | null {
  return automationWindow(openDb(), tsMs).estimatedCostToday;
}

export function automationTokensSince(tsMs: number): number {
  return automationWindow(openDb(), tsMs).tokensToday;
}

export function fleetTokensSince(tsMs: number): number {
  return sessionWindow(openDb(), tsMs).tokens;
}

/**
 * How many pull requests we PROVED we opened since `tsMs`.
 *
 * `adopted_at` is the right column and the only one: a row exists here because a hook
 * caught the `gh pr create` hook, which is exactly the provenance rule the Inspector posts
 * under. Counting `inspector_prs` rows by
 * any other date - or counting `prUrl` off live sessions - would fold in pull requests we
 * merely stood next to.
 */
export function prsOpenedSince(tsMs: number): number {
  return adoptedPrCount(openDb(), tsMs);
}

/** True when the ledger holds any reported or locally-derived usage row. */
export function usageLedgerHasRows(): boolean {
  const r = openDb().prepare(`SELECT 1 AS x FROM usage_ledger LIMIT 1`).get() as
    | { x: number }
    | undefined;
  return Boolean(r);
}

/** True only after Claude's reported session telemetry has arrived; Codex rows are automatic. */
export function reportedUsageLedgerHasRows(): boolean {
  const r = openDb()
    .prepare(
      `SELECT 1 AS x FROM usage_ledger
        WHERE cost_basis = 'reported' AND spend_kind = 'session' LIMIT 1`,
    )
    .get() as { x: number } | undefined;
  return Boolean(r);
}

/**
 * Age out ledger rows. Returns how many went.
 *
 * Pruned by AGE and nothing else because these are keyed to a session that will be
 * long gone, and the record becomes
 * interesting PRECISELY once it is - "what did last week cost?" is a question you ask
 * about finished work. Session-scoped pruning would delete the answer at the moment it
 * started to matter.
 */
export async function pruneUsageLedger(cutoff: number): Promise<number> {
  const db = openDb();
  const batchSize = 32;
  const expire = db.prepare(`DELETE FROM usage_ledger WHERE id IN (
    SELECT id FROM usage_ledger INDEXED BY idx_ledger_ts WHERE ts < ? ORDER BY ts LIMIT ?
  )`);
  let removed = 0;
  while (db.isOpen) {
    const count = Number(expire.run(cutoff, batchSize).changes);
    removed += count;
    if (count < batchSize) break;
    // Each statement commits its ledger and bucket changes before serving other work.
    await yieldToEventLoop();
  }
  return removed;
}

/** Cursor retention is independent of event retention and deliberately age-only. */
export function pruneUsageSources(cutoff: number): number {
  return Number(openDb().prepare(`DELETE FROM usage_sources WHERE updated_at < ?`).run(cutoff).changes);
}

/** Persist the originating id before a human dispatch crosses any launch boundary. */
export function reserveOperatorDispatch(taskId: string): string {
  const id = randomUUID();
  if (!openDb().prepare("UPDATE tasks SET operator_dispatch_request_id = ? WHERE id = ?").run(id, taskId).changes) {
    throw new Error("Cannot reserve a request for a missing dispatch");
  }
  return id;
}

export function confirmOperatorDispatch(taskId: string, requestId: string, sessionId: string, identity: string | null, policy: string | null, fingerprint: string | null): void {
  openDb().prepare(`INSERT INTO operator_request_deliveries
    (request_id, session_id, channel, delivered_at, caller_identity, answer_policy, request_fingerprints)
    SELECT operator_dispatch_request_id, ?, 'typed', ?, ?, ?, ? FROM tasks
    WHERE id = ? AND operator_dispatch_request_id = ? AND session_id = ? ON CONFLICT(request_id) DO NOTHING`)
    .run(sessionId, Date.now(), identity, policy, fingerprint ? JSON.stringify([fingerprint]) : null, taskId, requestId, sessionId);
}

// A guarded write reached this fresh SDK session before it acquired a native conversation.
export const AWAITING_INITIAL_SDK_IDENTITY = "awaiting-initial-sdk-binding";

export function bindInitialSdkOperatorRequests(sessionId: string, identity: string): void {
  // Binding and acceptance can arrive in either order. The pending row carries the first
  // binding through a later retirement, including a delayed SQLite settlement retry.
  const db = openDb();
  const bind = () => {
    db.prepare(`UPDATE pending_turns SET operator_initial_identity = ? WHERE operator_session_id = ?
      AND state = 'sending' AND operator_initial_identity IS NULL AND operator_scan_offset IS NOT NULL`).run(identity, sessionId);
    db.prepare(`UPDATE operator_request_deliveries SET caller_identity = ? WHERE session_id = ?
      AND caller_identity = ?`).run(identity, sessionId, AWAITING_INITIAL_SDK_IDENTITY);
  };
  if (db.isTransaction) bind();
  else inTransaction(bind);
}

/** The embedded driver can bind its native conversation after accepting turn one. */
export function bindOperatorDispatchIdentity(taskId: string, sessionId: string, identity: string): void {
  openDb().prepare(`UPDATE operator_request_deliveries SET caller_identity = ?
    WHERE request_id = (SELECT operator_dispatch_request_id FROM tasks WHERE id = ? AND session_id = ?)
    AND session_id = ? AND caller_identity IS NULL`).run(identity, taskId, sessionId, sessionId);
}

// ---- Editable pending conversation turns ----

interface PendingTurnRow {
  operator_session_id: string | null;
  answer_choice: number | null;
  answer_command: number | null;
  answer_policy: string | null;
  spoken_words: string | null;
  spoken_reservation_id: string | null;
  composed_at: number | null;
  id: string;
  note_key: string;
  seq: number;
  text: string;
  state: string;
  revision: number;
  created_at: number;
  updated_at: number;
  claimed_at: number | null;
  last_error: string | null;
  delivery_mode: string;
  deadline_at: number | null;
  interrupt_attempted_at: number | null;
}

const PENDING_TURN_STATE_SET = new Set<PendingTurnState>(["queued", "sending", "uncertain"]);

function rowToPendingTurn(row: PendingTurnRow): PendingTurn {
  const validMode = MESSAGE_DELIVERY_MODES.includes(row.delivery_mode as MessageDeliveryMode);
  const state = validMode && PENDING_TURN_STATE_SET.has(row.state as PendingTurnState)
    ? (row.state as PendingTurnState)
    : "uncertain";
  return {
    id: row.id,
    noteKey: row.note_key,
    seq: row.seq,
    ...(row.spoken_words != null && { spokenWords: row.spoken_words }),
    ...(row.answer_command != null && { answerCommand: !!row.answer_command }),
    ...(row.answer_choice != null && { answerChoice: !!row.answer_choice }),
    text: row.text,
    state,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    claimedAt: row.claimed_at,
    deliveryMode: validMode ? row.delivery_mode as MessageDeliveryMode : "after-turn",
    deadlineAt: row.deadline_at,
    interruptAttemptedAt: row.interrupt_attempted_at,
    lastError:
      !validMode ? `unrecognized delivery mode: ${row.delivery_mode}` :
      state === "uncertain" && !PENDING_TURN_STATE_SET.has(row.state as PendingTurnState)
        ? `unrecognized pending-turn state: ${row.state}`
        : row.last_error,
  };
}

export function listPendingTurns(noteKey: string): PendingTurn[] {
  const rows = openDb()
    .prepare(`SELECT * FROM pending_turns WHERE note_key = ? ORDER BY seq ASC`)
    .all(noteKey) as unknown as PendingTurnRow[];
  return rows.map(rowToPendingTurn);
}

/**
 * Every message is queued on the standard policy. `delivery_mode` and `deadline_at` carry an
 * operator's later explicit action on this row; the timed escalation is derived from
 * `created_at` instead, so it needs nothing written here to survive a restart.
 */
export function createPendingTurn(input: {
  operatorTarget?: { sessionId: string; residentTaskId?: string; answerPolicy?: string | null; answerChoice?: boolean; answerCommand?: boolean };
  spokenWords?: string;
  spokenSessionId?: string;
  id: string;
  noteKey: string;
  text: string;
  now: number;
}): PendingTurn {
  const d = openDb();
  d.exec("BEGIN IMMEDIATE");
  try {
    if (input.spokenWords !== undefined) {
      const existing = d.prepare("SELECT * FROM pending_turns WHERE id = ?").get(input.id) as PendingTurnRow | undefined;
      if (existing) {
        if (existing.note_key !== input.noteKey || existing.spoken_words !== input.spokenWords
          || (existing.operator_session_id != null && existing.operator_session_id !== input.operatorTarget?.sessionId)) {
          throw new Error("This capture ID already belongs to a different outbox message.");
        }
        d.exec("COMMIT");
        return rowToPendingTurn(existing);
      }
    }
    // Only listener submissions have a capture identity. Reconstructed lower-level handoffs may reuse an outbox ID.
    if (input.spokenSessionId !== undefined && input.spokenWords !== undefined) {
      if (!d.prepare("INSERT OR IGNORE INTO spoken_outbox_ids (turn_id) VALUES (?)").run(input.id).changes) {
        throw new Error("This spoken capture was already queued and has left the outbox.");
      }
    }
    const row = d
      .prepare(`SELECT COALESCE(MAX(seq), -1) + 1 AS seq FROM pending_turns WHERE note_key = ?`)
      .get(input.noteKey) as unknown as { seq: number };
    d.prepare(
      `INSERT INTO pending_turns
         (id, note_key, seq, text, state, revision, created_at, updated_at, claimed_at, last_error, delivery_mode, deadline_at, spoken_words)
       VALUES (?, ?, ?, ?, 'queued', 0, ?, ?, NULL, NULL, 'after-turn', NULL, ?)`,
    ).run(input.id, input.noteKey, row.seq, input.text, input.now, input.now, input.spokenWords ?? null);
    if (input.operatorTarget) {
      // The outbox owns the operation ID until a confirmed handoff. A recall drops its
      // recipient binding with the row. Legacy and internally generated rows keep NULL.
      d.prepare(`UPDATE pending_turns SET answer_policy = ?, answer_command = ?, answer_choice = ?, operator_session_id = ?, operator_run_id = (
        SELECT r.id FROM resident_runs r JOIN tasks t ON t.id = r.task_id
        WHERE r.task_id = ? AND t.session_id = ? AND r.ended_at IS NULL
      ) WHERE id = ?`).run(input.operatorTarget.answerPolicy ?? null, input.operatorTarget.answerCommand == null ? null : Number(input.operatorTarget.answerCommand), input.operatorTarget.answerChoice == null ? null : Number(input.operatorTarget.answerChoice), input.operatorTarget.sessionId, input.operatorTarget.residentTaskId ?? null,
        input.operatorTarget.sessionId, input.id);
    }
    if (input.spokenWords !== undefined && input.spokenSessionId !== undefined) {
      // Snapshot only asks that existed when these words were queued. A replay returns above;
      // recalling or delivering the turn removes these links with its outbox row.
      d.prepare(`INSERT INTO spoken_turn_review_waits(review_id, turn_id)
        SELECT id, ? FROM reviews WHERE session_id = ? AND status = 'pending' AND wait_mode IS NULL
          AND (kind = 'plan-decisions' OR (kind = 'input' AND snoozable = 1))`).run(input.id, input.spokenSessionId);
    }
    d.exec("COMMIT");
    return {
      id: input.id,
      noteKey: input.noteKey,
      seq: row.seq,
      ...(input.operatorTarget?.answerChoice !== undefined && { answerChoice: input.operatorTarget.answerChoice }),
      ...(input.operatorTarget?.answerCommand !== undefined && { answerCommand: input.operatorTarget.answerCommand }),
      ...(input.spokenWords != null && { spokenWords: input.spokenWords }),
      text: input.text,
      state: "queued",
      revision: 0,
      createdAt: input.now,
      updatedAt: input.now,
      claimedAt: null,
      lastError: null,
      deliveryMode: "after-turn",
      deadlineAt: null,
      interruptAttemptedAt: null,
    };
  } catch (err) {
    try {
      d.exec("ROLLBACK");
    } catch {}
    throw err;
  }
}

export type ClaimedPendingTurn = PendingTurn & { spokenClaimId: string | null; operatorSessionId?: string; operatorWords?: string; answerPolicy?: string };

/** Claim the FIFO head or an explicitly selected row, never past an unresolved delivery. */
export function claimNextPendingTurn(
  noteKey: string,
  now: number,
  selected?: { id: string; revision: number },
  composeSpoken?: (words: string) => string,
): ClaimedPendingTurn | null {
  const d = openDb();
  d.exec("BEGIN IMMEDIATE");
  try {
    const unresolved = d
      .prepare(
        `SELECT 1 AS present FROM pending_turns
          WHERE note_key = ? AND (state <> 'queued' OR
            delivery_mode NOT IN (${MESSAGE_DELIVERY_MODES.map(() => "?").join(",")})) LIMIT 1`,
      )
      .get(noteKey, ...MESSAGE_DELIVERY_MODES) as unknown as { present: number } | undefined;
    if (unresolved) {
      d.exec("COMMIT");
      return null;
    }
    const row = d
      .prepare(
        `SELECT * FROM pending_turns
          WHERE note_key = ? AND state = 'queued'
          ${selected ? "AND id = ? AND revision = ?" : ""} ORDER BY seq ASC LIMIT 1`,
      )
      .get(...(selected ? [noteKey, selected.id, selected.revision] : [noteKey])) as unknown as PendingTurnRow | undefined;
    if (!row || rowToPendingTurn(row).state !== "queued") {
      d.exec("COMMIT");
      return null;
    }
    if (row.spoken_words !== null && row.composed_at === null) {
      if (!composeSpoken) throw new Error("Missing spoken delivery composer");
      row.text = composeSpoken(row.spoken_words);
      row.composed_at = now;
    } else if (row.spoken_words !== null) {
      // A pre-upgrade claim froze this suffix after the words and routing notes.
      // Change only the next send, leaving any earlier delivery receipt intact.
      const legacySuffix = "\n\nWhen you have finished this, post a report.";
      if (row.text.slice(row.spoken_words.length).endsWith(legacySuffix)) {
        row.text = row.text.slice(0, -legacySuffix.length);
      }
    }
    const spokenClaimId = row.spoken_words === null ? null : randomUUID();
    const changed = d
      .prepare(
        `UPDATE pending_turns
            SET state = 'sending', revision = revision + 1, updated_at = ?,
                claimed_at = ?, spoken_claim_id = ?, last_error = NULL, text = ?, composed_at = ?,
                spoken_requires_guard = CASE WHEN spoken_words IS NOT NULL THEN 1 END,
                spoken_handoff_key = NULL, spoken_handoff_generation = NULL, spoken_handoff_at = NULL, spoken_reservation_id = NULL
          WHERE id = ? AND state = 'queued' AND revision = ?`,
      )
      .run(now, now, spokenClaimId, row.text, row.composed_at, row.id, row.revision).changes;
    if (changed !== 1) {
      d.exec("ROLLBACK");
      return null;
    }
    d.exec("COMMIT");
    return {
      ...rowToPendingTurn(row),
      state: "sending",
      revision: row.revision + 1,
      updatedAt: now,
      claimedAt: now,
      spokenClaimId,
      ...(row.answer_policy && { answerPolicy: row.answer_policy }),
      ...(row.operator_session_id && { operatorSessionId: row.operator_session_id }),
      lastError: null,
    };
  } catch (err) {
    try {
      d.exec("ROLLBACK");
    } catch {}
    throw err;
  }
}

/** Only queued, non-spoken rows accept an explicit steer or interrupt. */
export function expeditePendingTurn(
  noteKey: string, id: string, revision: number, action: "steer" | "interrupt", now: number,
): PendingTurn | null {
  const d = openDb();
  const changed = d.prepare(`UPDATE pending_turns SET delivery_mode = ?, deadline_at = ?,
    interrupt_attempted_at = NULL, last_error = NULL, updated_at = ?, revision = revision + 1
    WHERE note_key = ? AND id = ? AND revision = ? AND state = 'queued' AND spoken_words IS NULL`)
    .run(action === "steer" ? "steer" : "interrupt-after-wait", now, now, noteKey, id, revision).changes;
  if (changed !== 1) return null;
  return rowToPendingTurn(d.prepare("SELECT * FROM pending_turns WHERE id = ?").get(id) as unknown as PendingTurnRow);
}

export function recordPendingTurnInterrupt(id: string, revision: number, now: number): boolean {
  return openDb().prepare(`UPDATE pending_turns SET interrupt_attempted_at = ?
    WHERE id = ? AND revision = ? AND state = 'sending' AND interrupt_attempted_at IS NULL`)
    .run(now, id, revision).changes === 1;
}

/** Recall the newest editable row, or the exact spoken turn named by a held voice card. */
export function recallPendingTurn(
  noteKey: string,
  id: string,
  revision: number,
  heldVoiceTurn = false,
): PendingTurn | null {
  const row = openDb().prepare(`DELETE FROM pending_turns
    WHERE note_key = ? AND id = ? AND state = 'queued' AND revision = ?
      AND ((? = 1 AND spoken_words IS NOT NULL) OR id = (
        SELECT id FROM pending_turns WHERE note_key = ? AND state = 'queued' ORDER BY seq DESC LIMIT 1
      ))
    RETURNING *`).get(noteKey, id, revision, Number(heldVoiceTurn), noteKey) as PendingTurnRow | undefined;
  return row ? rowToPendingTurn(row) : null;
}

function transitionPendingTurn(
  id: string,
  revision: number,
  from: PendingTurnState,
  to: PendingTurnState,
  now: number,
  lastError: string | null,
  refusedReservationId: string | null = null,
): PendingTurn | null {
  const d = openDb();
  const transition = () => {
    const row = d.prepare(`UPDATE pending_turns
          SET state = ?, revision = revision + 1, updated_at = ?,
              claimed_at = CASE WHEN ? = 'queued' THEN NULL ELSE claimed_at END,
              last_error = ?
        WHERE id = ? AND state = ? AND revision = ? AND (? IS NULL OR spoken_reservation_id = ?) RETURNING *`)
      .get(to, now, to, lastError, id, from, revision, refusedReservationId, refusedReservationId) as PendingTurnRow | undefined;
    if (!row) {
      if (refusedReservationId && d.prepare("SELECT 1 FROM pending_turns WHERE id = ? AND state = ? AND revision = ? AND spoken_reservation_id = ?")
          .get(id, from, revision, refusedReservationId)) throw new Error("The spoken refusal was not saved");
      return null;
    }
    if (to === "queued" && row.spoken_reservation_id) {
      if (from === "sending") {
        // A positive refusal withdraws the actual attempt, including its unused SDK UUID.
        // A crash or a manual retry of an uncertain row lacks this evidence.
        const released = d.prepare(`DELETE FROM session_spoken_turns WHERE id = ? AND outbox_turn_id = ?
          AND outbox_revision = ? AND runtime_confirmed_at IS NULL RETURNING note_key AS noteKey, fingerprint`)
          .get(row.spoken_reservation_id, id, revision) as ReleasedDelivery | undefined;
        if (released) rememberSpokenRelease(d, released);
        else if (d.prepare("SELECT 1 FROM session_spoken_turns WHERE id = ?").get(row.spoken_reservation_id)) {
          throw new Error("The refused spoken reservation was not withdrawn");
        }
        const cleared = d.prepare(`UPDATE pending_turns SET spoken_handoff_key = NULL, spoken_handoff_at = NULL,
          spoken_handoff_generation = NULL, spoken_reservation_id = NULL WHERE id = ?`).run(id);
        if (!cleared.changes) throw new Error("The refused spoken handoff stamp was not cleared");
      } else discardUnconfirmedSpokenReservation(d, row.spoken_reservation_id, now, true);
    }
    return rowToPendingTurn(row);
  };
  return to === "queued" && !d.isTransaction ? inTransaction(transition) : transition();
}

export function releasePendingTurn(
  id: string,
  revision: number,
  error: string,
  now: number,
  reservationId?: string,
): PendingTurn | null {
  return transitionPendingTurn(id, revision, "sending", "queued", now, error, reservationId);
}

export function markPendingTurnUncertain(
  id: string,
  revision: number,
  error: string,
  now: number,
): PendingTurn | null {
  return transitionPendingTurn(id, revision, "sending", "uncertain", now, error);
}

export function retryPendingTurn(
  id: string,
  revision: number,
  now: number,
): PendingTurn | null {
  return transitionPendingTurn(id, revision, "uncertain", "queued", now, null);
}

export function deleteClaimedPendingTurn(id: string, revision: number): boolean {
  return (
    openDb()
      .prepare(`DELETE FROM pending_turns WHERE id = ? AND state = 'sending' AND revision = ?`)
      .run(id, revision).changes === 1
  );
}

type SpokenClaim = Pick<ClaimedPendingTurn, "id" | "revision" | "spokenClaimId">;
// A capture can be replayed with the same id and revision. A refusal before the guard
// applies only to the sending row originally claimed, while it still has no handoff.
const unreservedSpokenClaim = `id = ? AND state = 'sending' AND revision = ? AND spoken_claim_id = ?
  AND spoken_words IS NOT NULL AND spoken_reservation_id IS NULL`;

export function releaseUnreservedSpokenClaim(turn: SpokenClaim, error: string, now: number): PendingTurn | null {
  return inTransaction(() => {
    const { id, revision, spokenClaimId } = turn;
    if (!openDb().prepare(`SELECT 1 FROM pending_turns WHERE ${unreservedSpokenClaim}`).get(id, revision, spokenClaimId)) return null;
    const row = releasePendingTurn(id, revision, error, now);
    if (!row) throw new Error("The spoken refusal was not saved");
    return row;
  });
}

/** Verification failed before the runtime guard. Share one retry budget across worker and revision failures. */
export function failSpokenPreparation(turn: SpokenClaim, now: number, retryDetail: string):
  { noteKey: string; exhausted: boolean } | null {
  return inTransaction(() => {
    const { id, revision, spokenClaimId } = turn;
    const d = openDb();
    const row = d.prepare(`UPDATE pending_turns SET spoken_proof_failures = spoken_proof_failures + 1
      WHERE ${unreservedSpokenClaim} RETURNING note_key AS noteKey, spoken_proof_failures AS failures`).get(id, revision, spokenClaimId) as
      { noteKey: string; failures: number } | undefined;
    if (!row) {
      if (d.prepare(`SELECT 1 FROM pending_turns WHERE ${unreservedSpokenClaim}`).get(id, revision, spokenClaimId)) {
        throw new Error("Could not record the failed spoken preparation");
      }
      return null;
    }
    const exhausted = row.failures >= 3;
    const settled = exhausted ? deleteClaimedPendingTurn(id, revision) : releasePendingTurn(id, revision, retryDetail, now);
    if (!settled) throw new Error("Could not settle the failed spoken preparation");
    return { noteKey: row.noteKey, exhausted };
  });
}

/** Stamp the receiving cycle and mint one reservation for this write, even if a capture ID is reused. */
export function recordSpokenHandoff(id: string, revision: number, generation: number, now = Date.now()): string | null {
  const reservationId = randomUUID();
  const updated = openDb().prepare(`UPDATE pending_turns SET spoken_handoff_key = note_key, spoken_handoff_generation = ?,
    spoken_handoff_at = ?, spoken_reservation_id = ? WHERE id = ? AND revision = ? AND state = 'sending'
    AND spoken_words IS NOT NULL AND spoken_reservation_id IS NULL`).run(generation, now, reservationId, id, revision);
  return updated.changes === 1 ? reservationId : null;
}

/**
 * Retire a claimed turn whose bytes the agent took, and, for an after-work skills turn, settle
 * its prompt row `delivered` in the same transaction. The delivery and its record therefore
 * commit together or not at all: a confirmed delivery can never leave the row `queued`, which
 * nothing at startup would revisit. A row a session-end notice moved to `not_delivered` first is
 * settled too, since delivery is the fact. Returns whether the turn was retired.
 */
export function retireDeliveredPendingTurn(id: string, revision: number, deliveredAt: number, reservationId: string | null = null): boolean {
  return retireDeliveredPendingTurnKey(id, revision, deliveredAt, reservationId) !== null;
}

/** Adoption moves only operator turns still waiting for their first delivery attempt. */
export function rebindQueuedOperatorTurns(noteKey: string, sourceId: string, successorId: string): void {
  openDb().prepare(`UPDATE pending_turns SET operator_session_id = ?
    WHERE note_key = ? AND operator_session_id = ? AND state = 'queued'`).run(successorId, noteKey, sourceId);
}

export function anchorOperatorRequest(id: string, revision: number, file: string | null, offset: number, fingerprint: string): void {
  openDb().prepare(`UPDATE pending_turns SET operator_scan_file = ?, operator_scan_offset = ?, operator_fingerprint = ?
    WHERE id = ? AND revision = ? AND state = 'sending'`).run(file, offset, fingerprint, id, revision);
}

/** The outbox can move after runtime acceptance. Return the key on the row SQLite actually retired. */
export function retireDeliveredPendingTurnKey(id: string, revision: number, deliveredAt: number, reservationId: string | null = null, receivingSessionId?: string, callerIdentity?: string | null): string | null {
  return settleDeliveredPendingTurn(id, revision, deliveredAt, "sending", reservationId, receivingSessionId, callerIdentity);
}

/** Marking an uncertain turn sent confirms the same delivery after a restart. */
export function resolveUncertainPendingTurn(id: string, revision: number, resolvedAt = Date.now()): boolean {
  return settleDeliveredPendingTurn(id, revision, resolvedAt, "uncertain") !== null;
}

function settleDeliveredPendingTurn(id: string, revision: number, deliveredAt: number, state: "sending" | "uncertain",
  reservationId: string | null = null, receivingSessionId?: string, callerIdentity?: string | null): string | null {
  const d = openDb();
  const nested = d.isTransaction;
  d.exec(nested ? "SAVEPOINT retire_delivered_turn" : "BEGIN IMMEDIATE");
  try {
    const retired = d.prepare(`DELETE FROM pending_turns WHERE id = ? AND state = ? AND revision = ?
      AND (state = 'uncertain' OR spoken_reservation_id IS ?)
      RETURNING note_key AS noteKey, COALESCE(spoken_handoff_key, note_key) AS receivingKey,
                spoken_words IS NOT NULL AS spoken,
                CASE WHEN EXISTS (SELECT 1 FROM session_spoken_turns s WHERE s.id = pending_turns.spoken_reservation_id
                  AND s.outbox_turn_id = pending_turns.id) THEN spoken_handoff_generation END AS generation,
                COALESCE(spoken_handoff_at, (SELECT delivered_at FROM session_spoken_turns WHERE id = spoken_reservation_id)) AS handoffAt,
                operator_fingerprint AS fingerprint, operator_scan_file AS scanFile, operator_scan_offset AS scanOffset, operator_initial_identity AS initialIdentity,
                answer_policy AS answerPolicy, operator_session_id AS operatorSessionId, operator_run_id AS operatorRunId,
                spoken_reservation_id AS reservationId`)
      .get(id, state, revision, reservationId) as {
        fingerprint: string | null; initialIdentity: string | null; scanFile: string | null; scanOffset: number | null; answerPolicy: string | null; operatorSessionId: string | null; operatorRunId: string | null;
        noteKey: string; receivingKey: string; spoken: number; generation: number | null; reservationId: string | null; handoffAt: number | null;
      } | undefined;
    if (retired?.operatorSessionId && retired.operatorSessionId === receivingSessionId && state === "sending") {
      d.prepare(`INSERT INTO operator_request_deliveries
        (request_id, session_id, resident_run_id, channel, delivered_at, caller_identity, answer_policy, scan_file, scan_offset, request_fingerprints) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, retired.operatorSessionId, retired.operatorRunId, retired.spoken ? "voice" : "typed", deliveredAt, callerIdentity === AWAITING_INITIAL_SDK_IDENTITY ? retired.initialIdentity ?? callerIdentity : callerIdentity ?? null, retired.answerPolicy, retired.scanFile, retired.scanOffset, retired.fingerprint ? JSON.stringify([retired.fingerprint]) : null);
    }
    if (retired && state === "uncertain") discardUnconfirmedSpokenReservation(d, retired.reservationId, deliveredAt, false);
    if (retired?.spoken && retired.generation !== null) {
      if (reservationId !== null) {
        // Only a text-only reservation needs a receipt before its already-streamed native turn can bind.
        d.prepare(`UPDATE session_spoken_turns SET runtime_confirmed_at = ?, text_receipt_order = CASE WHEN message_id IS NULL THEN
          ${nextSpokenAttributionOrder} END
          WHERE id = ?`).run(deliveredAt, reservationId);
      }
      // If the receiving cycle completed before acknowledgement (or during a retire retry),
      // its generation already advanced. Never put a hold on the following turn.
      d.prepare(`INSERT INTO session_work_cycles (logical_key, updated_at, active, spoken_hold, spoken_hold_since)
        VALUES (?, ?, 1, 1, ?)
        ON CONFLICT(logical_key) DO UPDATE SET spoken_hold = 1, active = 1,
          spoken_hold_since = COALESCE(MAX(spoken_hold_since, excluded.spoken_hold_since), excluded.spoken_hold_since, spoken_hold_since)
        WHERE session_work_cycles.generation = ?`)
        .run(retired.receivingKey, deliveredAt, retired.handoffAt, retired.generation);
    }
    if (retired && id.startsWith(AFTER_WORK_SKILLS_TURN_PREFIX)) {
      d.prepare(`UPDATE task_skill_prompts SET state = 'delivered', reason = NULL, delivered_at = ?
                   WHERE turn_id = ? AND state IN ('queued', 'not_delivered')`).run(deliveredAt, id);
    }
    d.exec(nested ? "RELEASE retire_delivered_turn" : "COMMIT");
    return retired?.noteKey ?? null;
  } catch (error) {
    if (d.isTransaction) {
      d.exec(nested ? "ROLLBACK TO retire_delivered_turn; RELEASE retire_delivered_turn" : "ROLLBACK");
    }
    throw error;
  }
}

/**
 * Drop every still-editable row in one conversation's outbox, and nothing else.
 *
 * What an interrupt does to the queue, in SQL. `state = 'queued'` is the whole predicate
 * and the exclusions are the point: a `sending` row has already left for the harness, so
 * deleting it here would erase Mission Control's only record of a message that may be
 * mid-flight, and an `uncertain` row exists precisely because nobody knows whether it
 * landed - it is a question waiting for a human, and this is not the human answering it.
 *
 * Distinct from `clearPendingTurns`, which is reset's tool: that one empties the outbox and
 * takes an explicit preserve list, because reset is discarding the conversation those rows
 * were written for. An interrupt keeps the conversation.
 *
 * Returns how many rows went, so the caller can say so.
 */
export function dropQueuedPendingTurns(noteKey: string): number {
  return Number(
    openDb()
      .prepare(`DELETE FROM pending_turns WHERE note_key = ? AND state = 'queued'`)
      .run(noteKey).changes,
  );
}

export function clearPendingTurns(noteKey: string, preserveIds: readonly string[] = []): { count: number; spokenIds: string[] } {
  const d = openDb();
  const clear = () => {
    const preserve = preserveIds.length ? `AND id NOT IN (${preserveIds.map(() => "?").join(", ")})` : "";
    const rows = d.prepare(`DELETE FROM pending_turns WHERE note_key = ? ${preserve}
      RETURNING id, spoken_words IS NOT NULL AS spoken, spoken_reservation_id AS reservationId`)
      .all(noteKey, ...preserveIds) as { id: string; spoken: number; reservationId: string | null }[];
    const now = Date.now();
    for (const row of rows) discardUnconfirmedSpokenReservation(d, row.reservationId, now, true);
    return { count: rows.length, spokenIds: rows.filter(row => row.spoken).map(row => row.id) };
  };
  return d.isTransaction ? clear() : inTransaction(clear);
}

/** Carry pre-binding outbox rows from a synthetic session id onto the real conversation. */
export function rekeyPendingTurns(fromKey: string, toKey: string, now: number): boolean {
  if (fromKey === toKey) return true;
  const d = openDb();
  d.exec("BEGIN IMMEDIATE");
  try {
    const source = d
      .prepare(`SELECT COUNT(*) AS n FROM pending_turns WHERE note_key = ?`)
      .get(fromKey) as unknown as { n: number };
    if (source.n === 0) {
      d.exec("COMMIT");
      return true;
    }
    const sending = d
      .prepare(
        `SELECT note_key FROM pending_turns
          WHERE note_key IN (?, ?) AND state = 'sending' GROUP BY note_key`,
      )
      .all(fromKey, toKey) as unknown as Array<{ note_key: string }>;
    if (sending.length > 1) {
      d.exec("COMMIT");
      return false;
    }
    const target = d
      .prepare(`SELECT COALESCE(MAX(seq), -1) + 1 AS seq FROM pending_turns WHERE note_key = ?`)
      .get(toKey) as unknown as { seq: number };
    d.prepare(
      `UPDATE pending_turns
          SET note_key = ?, seq = seq + ?, updated_at = ?
        WHERE note_key = ?`,
    ).run(toKey, target.seq, now, fromKey);
    d.exec("COMMIT");
    return true;
  } catch (err) {
    try {
      d.exec("ROLLBACK");
    } catch {}
    throw err;
  }
}

/** A daemon crash can leave delivery possible but unacknowledged, so never auto-resend it. */
export function recoverSendingPendingTurns(now: number): number {
  const d = openDb();
  const recover = () => {
    // Only a claim made by the guarded protocol proves absence of a write before its stamp.
    // Earlier builds and every attempt with handoff evidence still need operator confirmation.
    const unhanded = d.prepare(`UPDATE pending_turns SET state = 'queued', revision = revision + 1,
      updated_at = ?, claimed_at = NULL, last_error = NULL
      WHERE state = 'sending' AND spoken_words IS NOT NULL AND spoken_requires_guard = 1
        AND spoken_reservation_id IS NULL AND spoken_handoff_key IS NULL
        AND spoken_handoff_at IS NULL AND spoken_handoff_generation IS NULL
        AND NOT EXISTS (SELECT 1 FROM session_spoken_turns s WHERE s.outbox_turn_id = pending_turns.id
          AND s.outbox_revision = pending_turns.revision)`).run(now);
    const updated = d.prepare(`UPDATE pending_turns
            SET state = 'uncertain', revision = revision + 1, updated_at = ?,
                last_error = 'Mission Control restarted during delivery; confirm before retrying.'
          WHERE state = 'sending'`).run(now);
    // Older guards could commit the outbox stamp and crash before recording the reservation.
    // Keep the operator's uncertain row, but it cannot establish that a receiving turn exists.
    d.prepare(`UPDATE pending_turns SET spoken_handoff_key = NULL, spoken_handoff_generation = NULL,
        spoken_handoff_at = NULL, spoken_reservation_id = NULL
      WHERE state = 'uncertain' AND spoken_words IS NOT NULL AND spoken_handoff_generation IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM session_spoken_turns s WHERE s.id = pending_turns.spoken_reservation_id
          AND s.outbox_turn_id = pending_turns.id)`).run();
    // Early text-only binding trusted append order. An older timestamp proves that
    // a buffered record predates handoff. Reopen its receipt for the real native turn.
    const reopened = d.prepare(`UPDATE session_spoken_turns SET message_id = NULL, message_ts = NULL,
        text_receipt_order = ${nextSpokenAttributionOrder}
      WHERE message_id <> id AND message_ts < delivered_at AND runtime_confirmed_at IS NOT NULL
      RETURNING note_key`).all() as { note_key: string }[];
    for (const row of reopened) discardedSpokenKeys.add(row.note_key);
    // Earlier builds could leave unbindable rows behind after their outbox attempts were removed.
    const removed = d.prepare(`DELETE FROM session_spoken_turns
      WHERE message_id IS NULL AND runtime_confirmed_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM pending_turns p WHERE p.id = session_spoken_turns.outbox_turn_id
          AND p.spoken_reservation_id = session_spoken_turns.id AND p.state IN ('sending', 'uncertain')
      ) RETURNING note_key AS noteKey, fingerprint`).all() as ReleasedDelivery[];
    for (const row of removed) rememberSpokenRelease(d, row);
    // Older builds retained abandoned client UUIDs indefinitely. Preserve time to find their native receipt.
    d.prepare(`UPDATE session_spoken_turns SET abandoned_at = ?
      WHERE message_id = id AND message_ts IS NULL AND runtime_confirmed_at IS NULL AND abandoned_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM pending_turns p WHERE p.id = session_spoken_turns.outbox_turn_id
          AND p.spoken_reservation_id = session_spoken_turns.id AND p.state IN ('sending', 'uncertain'))`).run(now);
    return Number(unhanded.changes) + Number(updated.changes);
  };
  return d.isTransaction ? recover() : inTransaction(recover);
}

// ---- Foreman session work queues ----

interface QueueRow {
  note_key: string;
  cwd: string | null;
  branch: string | null;
  wrapup_asked_at: number | null;
  wrapup_answer: string | null;
  prompted_goal: string | null;
  prompted_evidence: string | null;
  prompted_activity_at: number | null;
  prompted_legacy_cutover_generation: number | null;
  prompted_consumed_generation: number | null;
  prompted_direct_handoff_kind: string | null;
  prompted_direct_handoff_episode: string | null;
  prompted_direct_handoff_generation: number | null;
  prompted_decision: string | null;
  prompted_recovery: string | null;
  updated_at: number;
}

/**
 * One row -> object mapping, shared by every queue reader.
 *
 * Spelled once because it was spelled four times, and a column added to the table
 * reached whichever copies its author happened to grep. Missing the current consumed
 * generation in one reader would make the same completed cycle appear eligible again.
 */
function toQueueRow(r: QueueRow): Omit<SessionQueue, "items"> {
  return {
    noteKey: r.note_key,
    cwd: r.cwd,
    branch: r.branch,
    wrapupAskedAt: r.wrapup_asked_at,
    wrapupAnswer: r.wrapup_answer,
    promptedGoal: r.prompted_goal,
    promptedEvidence: r.prompted_evidence,
    promptedActivityAt: r.prompted_activity_at,
    promptedLegacyCutoverGeneration: r.prompted_legacy_cutover_generation,
    promptedConsumedGeneration: r.prompted_consumed_generation,
    promptedDirectHandoff: toPromptedDirectHandoff(r),
    promptedDecision: toPromptedDecision(r),
    promptedRecovery: toPromptedRecovery(r),
    updatedAt: r.updated_at,
  };
}

/**
 * The stored prompted decision, or null - and null for BOTH "there is none" and "what is
 * there cannot be trusted".
 *
 * FAIL CLOSED, and fail closed loudly for the second case. Every rejection below describes
 * state that no writer in this build can produce, so it is either a hand-edited database
 * or a payload from a build whose vocabulary this one does not have. Coercing any of it
 * into a readable decision would hand Phase 2 recovery a reason to act on that nothing
 * ever decided:
 *
 * - unparseable JSON, or a non-object;
 * - an `outcome` this build cannot interpret (the vocabulary is append-only, so a NEWER
 *   build's value lands here and must read as unknown rather than as the nearest match);
 * - a `logicalKey` that is not this row's own - a decision never migrates across keys, and
 *   a context clear selects a different row entirely;
 * - a `generation` that is not the row's current consumed generation, which is the whole
 *   invariant: a decision is about the generation the queue says was spent, or it is
 *   about nothing;
 * - a reason that does not satisfy `PromptedCompletionDispositionSchema` - most sharply, a
 *   non-`held` outcome carrying gaps. Only a verifier verdict produces gaps, so gaps on a
 *   `retired` or `empty` consumption are feedback no model ever wrote, and Phase 2 reads
 *   exactly this field to decide what to send back to an agent.
 *
 * That last check runs the WRITE schema over the stored payload rather than restating its
 * rules here. A reader with its own idea of what a decision may contain is a second
 * contract that drifts from the first, and it drifts in the one direction that matters:
 * accepting what the writer would have refused. Silently normalizing instead - dropping a
 * malformed gap, or clearing gaps the outcome may not carry - is worse than refusing,
 * because it manufactures a decision that is well-formed, actionable, and not what the row
 * says.
 *
 * Bounds are the deliberate exception, clamped rather than refused: an over-long summary
 * from a build with a larger bound is the same decision, described at greater length, and
 * the write bound only ever held for payloads this build wrote. The rule is that LENGTH is
 * clamped and CONTRADICTION is refused.
 */
function toPromptedDecision(r: QueueRow): PromptedCompletionDecision | null {
  const raw = r.prompted_decision;
  if (!raw) return null;
  const reject = (why: string): null => {
    // Bounded, and once per read: this runs on every queue read the worker polls.
    warnOnce(
      `prompted-decision:${r.note_key}:${why}`,
      `foreman_queues ${r.note_key}: ignoring unreadable prompted decision (${why})`,
    );
    return null;
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return reject("invalid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return reject("not an object");
  const d = parsed as Record<string, unknown>;
  if (typeof d.outcome !== "string" || !isPromptedCompletionOutcome(d.outcome)) {
    return reject("unknown outcome");
  }
  if (d.logicalKey !== r.note_key) return reject("logical key mismatch");
  if (typeof d.generation !== "number" || d.generation !== r.prompted_consumed_generation) {
    return reject("generation does not match the consumed generation");
  }
  if (typeof d.decidedAt !== "number" || !Number.isFinite(d.decidedAt)) {
    return reject("missing decision time");
  }
  // Clamp first, then validate: a length this build would not have written is trimmed to
  // one it would, and everything the schema still refuses after that is a contradiction
  // rather than an overflow. Non-strings are passed through untouched for the schema to
  // reject - coercing them here is the silent normalization this reader exists to avoid.
  const clamp = (value: unknown, max: number): unknown =>
    typeof value === "string" ? value.slice(0, max) : value;
  const clampGap = (gap: unknown): unknown => {
    if (!gap || typeof gap !== "object" || Array.isArray(gap)) return gap;
    const g = gap as Record<string, unknown>;
    return {
      ...g,
      id: clamp(g.id, PROMPTED_DECISION_GAP_ID_MAX),
      path: clamp(g.path, PROMPTED_DECISION_GAP_PATH_MAX),
      detail: clamp(g.detail, PROMPTED_DECISION_GAP_DETAIL_MAX),
    };
  };
  const reason = PromptedCompletionDispositionSchema.safeParse({
    outcome: d.outcome,
    summary: clamp(d.summary, PROMPTED_DECISION_SUMMARY_MAX),
    gaps: Array.isArray(d.gaps) ? d.gaps.slice(0, PROMPTED_DECISION_GAPS_MAX).map(clampGap) : d.gaps,
  });
  if (!reason.success) {
    return reject(`invalid reason: ${reason.error.issues[0]?.message ?? "unreadable"}`);
  }
  const hasEpisodeKey = Object.prototype.hasOwnProperty.call(d, "episodeKey");
  if (
    hasEpisodeKey
    && d.episodeKey !== null
    && (typeof d.episodeKey !== "string" || d.episodeKey.length < 1 || d.episodeKey.length > 200)
  ) {
    return reject("invalid episode key");
  }
  const hasHeldRound = Object.prototype.hasOwnProperty.call(d, "heldRound");
  if (
    hasHeldRound
    && (
      d.outcome !== "held"
      || typeof d.episodeKey !== "string"
      || !Number.isSafeInteger(d.heldRound)
      || (d.heldRound as number) < 1
    )
  ) {
    return reject("invalid held round");
  }
  return {
    logicalKey: r.note_key,
    generation: d.generation,
    ...(hasEpisodeKey ? { episodeKey: d.episodeKey as string | null } : {}),
    outcome: reason.data.outcome,
    summary: reason.data.summary,
    gaps: reason.data.gaps,
    ...(hasHeldRound ? { heldRound: d.heldRound as number } : {}),
    decidedAt: d.decidedAt,
  };
}

/**
 * Diagnostics for unreadable persisted state, at most once per distinct fact.
 *
 * `toPromptedDecision` runs on EVERY queue read, and the worker polls queues on every
 * tick, so an unbounded warn would turn one hand-edited row into a log flood that hides
 * the very thing it is reporting. The set is process-local and unbounded only in the
 * number of distinct broken rows, which is bounded by the table.
 */
const warnedOnce = new Set<string>();
function warnOnce(key: string, message: string): void {
  if (warnedOnce.has(key)) return;
  warnedOnce.add(key);
  console.warn(`[queues] ${message}`);
}

function isPromptedCompletionOutcome(value: string): value is PromptedCompletionOutcome {
  return (PROMPTED_COMPLETION_OUTCOMES as readonly string[]).includes(value);
}

/**
 * Serialize one decision for storage, from values the writer has already verified.
 *
 * One serializer, module-private, paired with `toPromptedDecision` above: both write paths
 * - the consume statement and an ordinary row refresh - go through it, so there is exactly
 * one shape the reader has to accept.
 */
function serializePromptedDecision(decision: PromptedCompletionDecision): string {
  return JSON.stringify(decision);
}

/** Read one all-or-nothing recovery projection, failing closed on every contradiction. */
function toPromptedRecovery(r: QueueRow): PromptedRecoveryState | null {
  if (!r.prompted_recovery) return null;
  const reject = (why: string): null => {
    warnOnce(
      `prompted-recovery:${r.note_key}:${why}`,
      `foreman_queues ${r.note_key}: ignoring unreadable prompted recovery (${why})`,
    );
    return null;
  };
  let value: unknown;
  try {
    value = JSON.parse(r.prompted_recovery);
  } catch {
    return reject("invalid JSON");
  }
  const parsed = PromptedRecoveryStateSchema.safeParse(value);
  if (!parsed.success) return reject(parsed.error.issues[0]?.message ?? "invalid state");
  const state = parsed.data;
  if (state.logicalKey !== r.note_key) return reject("logical key mismatch");
  if (state.marker !== shipRecoveryMarker(state)) return reject("marker mismatch");
  return state;
}

function serializePromptedRecovery(state: PromptedRecoveryState): string {
  return JSON.stringify(state);
}

/**
 * The three latch columns as the one all-or-nothing fact they are.
 *
 * A partially-set triple is not a handoff anyone can act on, so it reads back as none at
 * all rather than as a latch with a missing field. Only `consumePromptedGeneration` writes
 * these, and it writes all three together, so a partial row means a hand-edited database.
 */
function toPromptedDirectHandoff(r: QueueRow): PromptedDirectHandoff | null {
  const kind = r.prompted_direct_handoff_kind;
  const episodeKey = r.prompted_direct_handoff_episode;
  const generation = r.prompted_direct_handoff_generation;
  if (kind !== "direct-ship" || !episodeKey || generation === null) return null;
  return { kind, episodeKey, generation };
}

interface QueueItemRow {
  id: string;
  note_key: string;
  seq: number;
  intent: string;
  state: string;
  round: number;
  base_sha: string | null;
  transcript_anchor: number | null;
  gaps: string | null;
  send_attempts: number;
  verify_failures: number;
  escalation_reason: string | null;
  last_verdict: string | null;
  approved_at: number | null;
  proposed_payload: string | null;
  recovered_at: number | null;
  revision: number;
  created_at: number;
  updated_at: number;
  sent_at: number | null;
  first_delivered_at: number | null;
  delivery_runtime: "terminal" | "sdk" | null;
  completed_at: number | null;
}

function rowToItem(r: QueueItemRow): WorkItem {
  return {
    id: r.id,
    noteKey: r.note_key,
    seq: r.seq,
    intent: r.intent,
    state: r.state as WorkItemState,
    round: r.round,
    baseSha: r.base_sha,
    transcriptAnchor: r.transcript_anchor,
    gaps: parseGaps(r.gaps),
    sendAttempts: r.send_attempts,
    verifyFailures: r.verify_failures,
    escalationReason: r.escalation_reason,
    lastVerdict: r.last_verdict,
    approvedAt: r.approved_at,
    proposedPayload: r.proposed_payload,
    recoveredAt: r.recovered_at,
    revision: r.revision,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    sentAt: r.sent_at,
    ...(r.first_delivered_at === null ? {} : { firstDeliveredAt: r.first_delivered_at }),
    ...(r.delivery_runtime ? { deliveryRuntime: r.delivery_runtime } : {}),
    completedAt: r.completed_at,
  };
}

/** Corrupt/absent gap JSON reads as "no gaps" - never throws out of a row read. */
function parseGaps(raw: string | null): TrackedGap[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? (v as TrackedGap[]) : [];
  } catch {
    return [];
  }
}

export function upsertQueue(q: Omit<SessionQueue, "items">): void {
  openDb()
    .prepare(
      `INSERT INTO foreman_queues
         (note_key, cwd, branch, wrapup_asked_at, wrapup_answer, prompted_goal,
          prompted_evidence, prompted_activity_at, prompted_legacy_cutover_generation,
          prompted_consumed_generation, prompted_direct_handoff_kind,
          prompted_direct_handoff_episode, prompted_direct_handoff_generation,
          prompted_decision, prompted_recovery, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(note_key) DO UPDATE SET
         cwd=excluded.cwd, branch=excluded.branch, wrapup_asked_at=excluded.wrapup_asked_at,
         wrapup_answer=excluded.wrapup_answer, prompted_goal=excluded.prompted_goal,
         prompted_evidence=excluded.prompted_evidence,
         prompted_activity_at=excluded.prompted_activity_at,
         prompted_legacy_cutover_generation=excluded.prompted_legacy_cutover_generation,
         prompted_consumed_generation=excluded.prompted_consumed_generation,
         prompted_direct_handoff_kind=excluded.prompted_direct_handoff_kind,
         prompted_direct_handoff_episode=excluded.prompted_direct_handoff_episode,
         prompted_direct_handoff_generation=excluded.prompted_direct_handoff_generation,
         prompted_decision=excluded.prompted_decision,
         -- Undefined is the rolling-upgrade shape from a caller that does not know this
         -- projection. It has learned nothing that can release an unknown delivery claim.
         -- Null remains the explicit clear; objects remain explicit replacements.
         prompted_recovery=CASE
           WHEN ? = 1 THEN foreman_queues.prompted_recovery
           ELSE excluded.prompted_recovery
         END,
         updated_at=excluded.updated_at`,
    )
    .run(
      q.noteKey,
      q.cwd,
      q.branch,
      q.wrapupAskedAt,
      q.wrapupAnswer,
      q.promptedGoal,
      q.promptedEvidence,
      q.promptedActivityAt,
      q.promptedLegacyCutoverGeneration,
      q.promptedConsumedGeneration,
      q.promptedDirectHandoff?.kind ?? null,
      q.promptedDirectHandoff?.episodeKey ?? null,
      q.promptedDirectHandoff?.generation ?? null,
      // Re-serialized from the READ model, which already refused anything it could not
      // trust - so a row rewritten by an ordinary cwd/branch refresh cannot launder an
      // unreadable payload back into storage, and cannot carry a decision onto a row whose
      // consumed generation has moved.
      q.promptedDecision ? serializePromptedDecision(q.promptedDecision) : null,
      q.promptedRecovery ? serializePromptedRecovery(q.promptedRecovery) : null,
      q.updatedAt,
      q.promptedRecovery === undefined ? 1 : 0,
    );
}

export function getQueueRow(noteKey: string): Omit<SessionQueue, "items"> | undefined {
  const r = openDb().prepare(`SELECT * FROM foreman_queues WHERE note_key = ?`).get(noteKey) as
    | unknown as QueueRow | undefined;
  return r ? toQueueRow(r) : undefined;
}

/**
 * Lazily translate one matching legacy prompted guard into the generation it had spent.
 *
 * A null legacy guard stays eligible. A mismatched guard means intent advanced after the
 * historical decision and also stays eligible. Missing lifecycle state changes nothing so
 * the current reader can fail closed and try the bootstrap again after state is known. An
 * active row is not a completed cutover boundary even when it retains an older completion
 * timestamp, so compatibility must not consume its generation while work is in progress.
 * The historical activity watermark associates the guard with the completion it examined. A later
 * completed cycle stays unconsumed instead of letting an old intent guard advance onto new work.
 * Rows from before the immutable watermark existed fail closed by recording the current settled
 * generation as a separate cutover ceiling. That generation cannot be claimed, but the next one can.
 */
export function bootstrapPromptedConsumedGeneration(
  noteKey: string,
  resolvedEpisodeKey: string,
  d: DatabaseSync = openDb(),
): boolean {
  const result = d.prepare(
    `UPDATE foreman_queues
        SET prompted_consumed_generation = CASE
              WHEN prompted_activity_at IS NOT NULL THEN (
                SELECT generation FROM session_work_cycles
                 WHERE logical_key = foreman_queues.note_key
                   AND generation > 0
                   AND active = 0
                   AND completed_at IS NOT NULL
                   AND completed_at <= foreman_queues.prompted_activity_at
              )
              ELSE prompted_consumed_generation
            END,
            prompted_legacy_cutover_generation = CASE
              WHEN prompted_activity_at IS NULL THEN (
                SELECT generation FROM session_work_cycles
                 WHERE logical_key = foreman_queues.note_key
                   AND generation > 0
                   AND active = 0
                   AND completed_at IS NOT NULL
              )
              ELSE prompted_legacy_cutover_generation
            END
      WHERE note_key = ?
        AND prompted_consumed_generation IS NULL
        AND prompted_legacy_cutover_generation IS NULL
        AND prompted_goal = ?
        AND EXISTS (
          SELECT 1 FROM session_work_cycles
           WHERE logical_key = foreman_queues.note_key
             AND generation > 0
             AND active = 0
             AND completed_at IS NOT NULL
             AND (
               foreman_queues.prompted_activity_at IS NULL
               OR completed_at <= foreman_queues.prompted_activity_at
             )
        )`,
  ).run(noteKey, resolvedEpisodeKey);
  return Number(result.changes) === 1;
}

export interface ConsumePromptedGenerationInput {
  noteKey: string;
  sessionCwd: string | null;
  generation: number;
  /** Compared inside the consumption statement, never an authority to select a workflow. */
  expectedPlanPublication?: PlanPublicationContext;
  /** Daemon-verified intent episode. Absent only for legacy in-process callers. */
  episodeKey?: string | null;
  ask: boolean;
  /**
   * Record a prompted handoff in the SAME statement that consumes the generation, or
   * null to consume without recording one.
   *
   * MARK BEFORE INJECT. Foreman calls this immediately before it types the direct
   * shipping instruction, never after: a crash between the two must leave the handoff
   * recorded, because a retried direct injection is a second push on a branch that may
   * already have one. The existing human Ship it? fallback is the recovery, and it is
   * the only one - nothing here retries an injection.
   *
   * `episodeKey` is the authorizing INTENT episode rather than the generation, because
   * the instruction itself makes the agent work and park, which completes the next
   * generation under exactly the same human intent. A generation-keyed latch would
   * re-arm on the turn it caused. Workflow claims pass null: claiming a Complete
   * workflow is not a direct-shipping handoff and must not latch one.
   */
  directHandoff: { kind: PromptedDirectHandoffKind; episodeKey: string } | null;
  /**
   * WHY this generation is being consumed, written in the SAME statement, or null to
   * consume without recording one.
   *
   * Required of every in-repository caller and defaulted nowhere: a synthesized reason is
   * indistinguishable from a decided one once it is on the row, and Phase 2's recovery
   * reads exactly this field to choose what to send back. Null is reserved for a wire
   * caller from a build that predates the field, and it CLEARS any stored decision - the
   * previous one described an older generation, and a decision that outlives its
   * generation is precisely the state `toPromptedDecision` refuses to return.
   */
  decision: PromptedCompletionDisposition | null;
  now: number;
}

/**
 * Compare and consume one currently completed work-cycle generation in one SQL statement.
 *
 * This is the shared daemon-owned action boundary for direct prompted handoffs and Workflow
 * claims. The INSERT arm lets a queue-less prompted session record its first consumption;
 * the conflict arm advances only to a newer generation. Both arms require the durable
 * lifecycle row to still be the exact settled generation the caller observed.
 */
export function consumePromptedGeneration(
  input: ConsumePromptedGenerationInput,
  d: DatabaseSync = openDb(),
): boolean {
  const ask = input.ask ? 1 : 0;
  const handoffKind = input.directHandoff?.kind ?? null;
  const handoffEpisode = input.directHandoff?.episodeKey ?? null;
  const publication = input.expectedPlanPublication;
  const currentRow = d.prepare(`SELECT * FROM foreman_queues WHERE note_key = ?`)
    .get(input.noteKey) as unknown as QueueRow | undefined;
  const previousDecision = currentRow ? toPromptedDecision(currentRow) : null;
  const previousRecovery = currentRow ? toPromptedRecovery(currentRow) : null;
  const heldRound = input.decision?.outcome === "held" && typeof input.episodeKey === "string"
    ? previousDecision?.outcome === "held"
        && previousDecision.episodeKey === input.episodeKey
        && previousDecision.heldRound !== undefined
      ? previousDecision.heldRound + 1
      : 1
    : undefined;
  // Composed from the arguments this statement is ABOUT to compare, not from anything the
  // caller labelled it with: the stored key and generation are therefore the ones actually
  // spent, which is what lets every reader treat placement as proof.
  const decision = input.decision
    ? serializePromptedDecision({
      logicalKey: input.noteKey,
      generation: input.generation,
      ...(input.episodeKey !== undefined ? { episodeKey: input.episodeKey } : {}),
      outcome: input.decision.outcome,
      summary: input.decision.summary,
      gaps: input.decision.gaps,
      ...(heldRound !== undefined ? { heldRound } : {}),
      decidedAt: input.now,
    })
    : null;
  const recovery = typeof input.episodeKey === "string"
      && previousRecovery?.episodeKey === input.episodeKey
    ? serializePromptedRecovery(previousRecovery)
    : null;
  const result = d.prepare(
    `INSERT INTO foreman_queues (
       note_key, cwd, branch, wrapup_asked_at, wrapup_answer, prompted_goal,
       prompted_evidence, prompted_activity_at, prompted_legacy_cutover_generation,
       prompted_consumed_generation, prompted_direct_handoff_kind,
       prompted_direct_handoff_episode, prompted_direct_handoff_generation,
       prompted_decision, prompted_recovery, updated_at
     )
     SELECT ?, ?, NULL,
            CASE WHEN ? = 1 THEN ? ELSE NULL END,
            NULL, NULL, NULL, NULL, NULL, generation,
            ?, ?, CASE WHEN ? IS NULL THEN NULL ELSE generation END,
            ?, ?, ?
       FROM session_work_cycles
      WHERE logical_key = ?
        AND generation = ?
        AND generation > 0
        AND active = 0
        AND completed_at IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM foreman_queue_items WHERE note_key = ?
        )
        -- The read before this request is not a lock. Compare plan ownership in the
        -- same statement as both INSERT and UPDATE consumption. A bound owner may
        -- record a Manual ask, but can never authorize a direct-shipping latch.
        AND (
          ? IS NULL
          OR (? = 'skill' AND NOT EXISTS (
            SELECT 1 FROM workflow_bindings
             WHERE note_key = ? AND repo_root = '' AND state <> 'archived'
          ))
          OR (? = 'workflow' AND ? IS NULL AND EXISTS (
            SELECT 1 FROM workflow_bindings
             WHERE note_key = ? AND repo_root = '' AND state = 'active'
               AND id = ? AND workflow_version_id = ? AND trigger_mode = ?
          ))
        )
     ON CONFLICT(note_key) DO UPDATE SET
       prompted_consumed_generation = excluded.prompted_consumed_generation,
       -- ASSIGNMENT, not COALESCE, and the opposite choice from the handoff latch three
       -- lines below - deliberately. The latch records an instruction that was already
       -- TYPED and must survive a later consumption that types nothing. This records why
       -- the CURRENT generation stopped, so it moves with that generation or it lies: a
       -- preserved older reason would describe work the session has since finished, and
       -- Phase 2 would send its gaps back into a session that already addressed them.
       -- Clearing on a null decision is the same rule, applied to a caller that gave none.
       prompted_decision = excluded.prompted_decision,
       -- Recovery attempts are one budget per intent episode. Preserve only a validated
       -- projection carrying this daemon-verified episode key; legacy state and a changed
       -- human intent retain the old clear-on-generation behavior.
       prompted_recovery = excluded.prompted_recovery,
       -- COALESCE, not assignment: a consumption that makes no handoff must not ERASE
       -- one. It would be erasing the record of an instruction that was already typed,
       -- and the next tick would type it again. Preserving is safe because eligibility
       -- compares the stored episode against the current one, so a stale latch under a
       -- newer episode is already inert. All three move together or none do, so the
       -- triple can never be left half-written.
       prompted_direct_handoff_kind = COALESCE(
         excluded.prompted_direct_handoff_kind, foreman_queues.prompted_direct_handoff_kind),
       prompted_direct_handoff_episode = COALESCE(
         excluded.prompted_direct_handoff_episode, foreman_queues.prompted_direct_handoff_episode),
       prompted_direct_handoff_generation = COALESCE(
         excluded.prompted_direct_handoff_generation,
         foreman_queues.prompted_direct_handoff_generation),
       wrapup_asked_at = CASE
         WHEN ? = 1 THEN excluded.wrapup_asked_at ELSE foreman_queues.wrapup_asked_at END,
       wrapup_answer = CASE
         WHEN ? = 1 THEN NULL ELSE foreman_queues.wrapup_answer END,
       updated_at = excluded.updated_at
     WHERE (
         foreman_queues.prompted_consumed_generation IS NULL
         OR foreman_queues.prompted_consumed_generation < excluded.prompted_consumed_generation
       )
       AND (
         foreman_queues.prompted_legacy_cutover_generation IS NULL
         OR foreman_queues.prompted_legacy_cutover_generation < excluded.prompted_consumed_generation
       )`,
  ).run(
    input.noteKey,
    input.sessionCwd,
    ask,
    input.now,
    handoffKind,
    handoffEpisode,
    handoffKind,
    decision,
    recovery,
    input.now,
    input.noteKey,
    input.generation,
    input.noteKey,
    publication?.owner ?? null,
    publication?.owner ?? null,
    input.noteKey,
    publication?.owner ?? null,
    handoffKind,
    input.noteKey,
    publication?.owner === "workflow" ? publication.bindingId : null,
    publication?.owner === "workflow" ? publication.workflowVersionId : null,
    publication?.owner === "workflow" ? publication.triggerMode : null,
    ask,
    ask,
  );
  return Number(result.changes) === 1;
}

/**
 * Claim one exact pre-PR recovery attempt before injection.
 *
 * This is the durable CAS half only. The Registry/route boundary re-resolves task,
 * authorization, human, queue, Workflow, PR and idle ownership before it calls here. This
 * statement then makes a lost worker response conservative: the claim is already `unknown`
 * and a restart cannot send it again.
 */
export function claimPromptedRecovery(
  input: PromptedRecoveryClaim,
  now: number,
  d: DatabaseSync = openDb(),
): PromptedRecoveryState | null {
  d.exec("BEGIN IMMEDIATE");
  try {
    const row = d.prepare(`SELECT * FROM foreman_queues WHERE note_key = ?`)
      .get(input.logicalKey) as unknown as QueueRow | undefined;
    if (!row) {
      d.exec("ROLLBACK");
      return null;
    }
    const expectedMarker = shipRecoveryMarker(input);
    const decision = toPromptedDecision(row);
    const decisionMatches = input.decisionGeneration === null
      ? decision === null && input.decisionOutcome === null
      : decision?.generation === input.decisionGeneration
        && decision.outcome === input.decisionOutcome;
    const cycle = d.prepare(
      `SELECT generation, active, completed_at FROM session_work_cycles WHERE logical_key = ?`,
    ).get(input.logicalKey) as unknown as {
      generation: number;
      active: number;
      completed_at: number | null;
    } | undefined;
    if (
      expectedMarker !== input.marker
      || !decisionMatches
      || !cycle
      || cycle.generation !== input.generation
      || cycle.active !== 0
      || cycle.completed_at === null
    ) {
      d.exec("ROLLBACK");
      return null;
    }

    const previous = toPromptedRecovery(row);
    // Null in storage is the legacy/no-attempt case. Non-null storage that the validated
    // reader rejected is a different fact: this build cannot prove which attempt was
    // spent, so it must not overwrite the evidence with a fresh attempt-one claim.
    if (row.prompted_recovery !== null && previous === null) {
      d.exec("ROLLBACK");
      return null;
    }
    const sameEpisodeSequence = previous !== null
      && typeof previous.episodeKey === "string"
      && previous.episodeKey === input.episodeKey;
    const sameLegacySequence = previous !== null
      && typeof previous.episodeKey !== "string"
      && previous.generation === input.generation
      && previous.decisionGeneration === input.decisionGeneration
      && previous.decisionOutcome === input.decisionOutcome;
    const sameSequence = previous !== null
      && previous.taskId === input.taskId
      && previous.logicalKey === input.logicalKey
      && previous.reason === input.reason
      && (sameEpisodeSequence || sameLegacySequence);
    let allowed = false;
    if (!sameSequence) {
      allowed = input.attempt === 1
        || (input.attempt === 4 && input.reason === "verification_failed");
    } else if (previous.lastDelivery !== "escalated") {
      const due = previous.nextEligibleAt !== null && now >= previous.nextEligibleAt;
      allowed = due && (
        (previous.lastDelivery === "confirmed_undelivered"
          ? input.attempt === previous.attempt
          : input.attempt === previous.attempt + 1)
      );
    }
    if (
      !allowed
      || (
        input.attempt === 4
        && input.reason !== "verification_failed"
        && previous?.attempt !== 3
      )
    ) {
      d.exec("ROLLBACK");
      return null;
    }

    const next: PromptedRecoveryState = {
      taskId: input.taskId,
      logicalKey: input.logicalKey,
      generation: input.generation,
      ...(input.episodeKey !== undefined ? { episodeKey: input.episodeKey } : {}),
      decisionGeneration: input.decisionGeneration,
      decisionOutcome: input.decisionOutcome,
      reason: input.reason,
      marker: input.marker,
      attempt: input.attempt,
      payloadSummary: input.payloadSummary,
      claimedAt: now,
      nextEligibleAt: input.attempt === 4 ? null : nextShipRecoveryAt(input.attempt, now),
      lastDelivery: input.attempt === 4 ? "escalated" : "unknown",
    };
    const parsed = PromptedRecoveryStateSchema.safeParse(next);
    if (!parsed.success) {
      d.exec("ROLLBACK");
      return null;
    }
    const changed = d.prepare(
      `UPDATE foreman_queues SET prompted_recovery = ?, updated_at = ? WHERE note_key = ?`,
    ).run(serializePromptedRecovery(next), now, input.logicalKey);
    if (Number(changed.changes) !== 1) {
      d.exec("ROLLBACK");
      return null;
    }
    d.exec("COMMIT");
    return next;
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
}

/** Confirm success or positively release one exact recovery delivery claim. */
export function resolvePromptedRecoveryDelivery(
  input: PromptedRecoveryDelivery,
  now: number,
  d: DatabaseSync = openDb(),
): PromptedRecoveryState | null {
  d.exec("BEGIN IMMEDIATE");
  try {
    const row = d.prepare(`SELECT * FROM foreman_queues WHERE note_key = ?`)
      .get(input.logicalKey) as unknown as QueueRow | undefined;
    const current = row ? toPromptedRecovery(row) : null;
    if (
      !current
      || current.taskId !== input.taskId
      || current.logicalKey !== input.logicalKey
      || current.generation !== input.generation
      || current.episodeKey !== input.episodeKey
      || current.decisionGeneration !== input.decisionGeneration
      || current.decisionOutcome !== input.decisionOutcome
      || current.reason !== input.reason
      || current.attempt !== input.attempt
      || current.marker !== input.marker
      || current.marker !== shipRecoveryMarker(input)
      || current.lastDelivery === "escalated"
    ) {
      d.exec("ROLLBACK");
      return null;
    }
    const desired = input.delivery;
    if (current.lastDelivery !== "unknown" && current.lastDelivery !== desired) {
      d.exec("ROLLBACK");
      return null;
    }
    const next: PromptedRecoveryState = {
      ...current,
      lastDelivery: desired,
      nextEligibleAt: desired === "confirmed_undelivered" ? now : current.nextEligibleAt,
    };
    d.prepare(
      `UPDATE foreman_queues SET prompted_recovery = ?, updated_at = ? WHERE note_key = ?`,
    ).run(serializePromptedRecovery(next), now, input.logicalKey);
    d.exec("COMMIT");
    return next;
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
}

/**
 * Downgrade a `direct_handoff` decision to `direct_handoff_undelivered`, for the generation
 * that already recorded it.
 *
 * The one amendment to a stored decision, and it exists because the mark it corrects CANNOT
 * be rolled back. Direct shipping is mark-before-inject on purpose: the latch is durable
 * before the instruction types, because a retried direct injection is the double push. So
 * when the injection then fails, the honest options are to leave a record saying Foreman
 * handed the task off when the agent received nothing, or to say what actually happened.
 * This says what happened. The generation stays consumed, the latch stays latched, and the
 * Ship it? card the caller raises alongside remains the recovery.
 *
 * It NARROWS; it can never create. The update requires the row's consumed generation to be
 * the named one, and the stored decision to be a `direct_handoff` for that same generation,
 * so it cannot invent a decision for a generation that was never spent, cannot touch a
 * different generation's reason, and cannot overwrite a `held` or a `workflow_claimed`. A
 * second call after the first is a no-op rather than an error, which is what makes the
 * caller's retry safe. Everything else about the row - the latch triple, the ask stamp, the
 * summary and gaps of the decision itself - is left exactly as it was.
 *
 * Read-modify-write inside one transaction because the amendment is a function of the
 * stored payload: SQLite's JSON functions could express it, but the payload is validated
 * TypeScript on the way in and on the way out, and a second, SQL-shaped definition of the
 * record's shape is the drift this file has already paid for once.
 */
export function markPromptedHandoffUndelivered(
  noteKey: string,
  generation: number,
  now: number,
  d: DatabaseSync = openDb(),
): boolean {
  d.exec("BEGIN IMMEDIATE");
  try {
    const row = d
      .prepare(`SELECT * FROM foreman_queues WHERE note_key = ?`)
      .get(noteKey) as unknown as QueueRow | undefined;
    const decision = row ? toPromptedDecision(row) : null;
    if (
      !row ||
      !decision ||
      row.prompted_consumed_generation !== generation ||
      decision.generation !== generation ||
      decision.outcome !== "direct_handoff"
    ) {
      d.exec("ROLLBACK");
      return false;
    }
    d.prepare(
      `UPDATE foreman_queues SET prompted_decision = ?, updated_at = ? WHERE note_key = ?`,
    ).run(
      serializePromptedDecision({ ...decision, outcome: "direct_handoff_undelivered" }),
      now,
      noteKey,
    );
    d.exec("COMMIT");
    return true;
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
}

/** Every stored queue (without items) - for the orphan sweep + the session list. */
export function listQueueRows(): Omit<SessionQueue, "items">[] {
  const rows = openDb()
    .prepare(`SELECT * FROM foreman_queues ORDER BY updated_at DESC`)
    .all() as unknown as QueueRow[];
  return rows.map(toQueueRow);
}

/** Queues recorded at one cwd - the re-attach hint's question, asked as a lookup. */
export function listQueueRowsForCwd(cwd: string): Omit<SessionQueue, "items">[] {
  const rows = openDb()
    .prepare(`SELECT * FROM foreman_queues WHERE cwd = ? ORDER BY updated_at DESC`)
    .all(cwd) as unknown as QueueRow[];
  return rows.map(toQueueRow);
}

/**
 * How many of a queue's items are still open, without loading any of them.
 *
 * The hint needs a count, and `listQueueItems` was hydrating every row - gaps JSON,
 * verdicts, drafted payloads and all - to take its length. The predicate is DERIVED
 * from TERMINAL_ITEM_STATES rather than restated, for the reason @shared/queue.ts
 * gives: a lifecycle state added without updating a hand-copied SQL list makes this
 * silently miscount. `state` is a closed enum of identifiers, so quoting them into
 * SQL is safe by construction (same argument as `inFlightIndexSql`).
 */
export function countOpenQueueItems(noteKey: string): number {
  const states = TERMINAL_ITEM_STATES.map((s) => `'${s}'`).join(",");
  const r = openDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM foreman_queue_items
        WHERE note_key = ? AND state NOT IN (${states})`,
    )
    .get(noteKey) as unknown as { n: number };
  return r.n;
}

/**
 * Age out queues nothing can reach any more. Returns how many rows went.
 *
 * Nothing pruned these before, so they accumulated for the DB's lifetime - and every
 * `/clear` mints a new note key, hence a new row, so the floor rose with use and
 * never came back down.
 *
 * Deliberately conservative about WHAT goes, because the failure mode on this side is
 * deleting a human's backlog:
 *  - a queue with ANY open item is untouchable at any age. That's precisely what the
 *    re-attach affordance exists to resume - the orphan sweep leaves `queued` items
 *    intact on purpose so a human can pick them up later, and a retention policy that
 *    ate them would be a bug wearing a safety hat.
 *  - a live session's queue is untouchable, whatever its items say: `liveKeys` is
 *    passed in rather than inferred from `updated_at`, because a drained queue on a
 *    session you are still sitting in is not garbage - it's the card's own history,
 *    and the wrap-up ask still hangs off that row.
 * So this only ever drops a fully-finished batch whose session is gone and which
 * nothing has touched since `cutoff`.
 *
 * The second branch collects rows that hold NOTHING: no items and no wrap-up or
 * prompted compatibility/current guard fields - the direct-shipping latch included,
 * so a row whose only content is "Foreman already shipped this episode" is never
 * collected out from under the episode it retires - regardless of age. `ensureQueue` mints
 * a row for any
 * session whose wrap-up state is merely touched, and the `prompted` trigger touches
 * every session it ever considers, so this is now the common shape of a row rather than
 * a rarity. Waiting out `cutoff` for a row with nothing in it buys no safety: there is
 * no backlog to resume, no ask to answer and no episode to keep retired, and if the
 * session comes back `ensureQueue` mints it again for free. The `liveKeys` guard still
 * applies to both branches, which is what keeps this away from the row a live session is
 * mid-write on. A live direct consume can create and populate this row atomically.
 */
export function pruneDeadQueues(liveKeys: Set<string>, cutoff: number): number {
  const db = openDb();
  const states = TERMINAL_ITEM_STATES.map((s) => `'${s}'`).join(",");
  const dead = db
    .prepare(
      `SELECT note_key FROM foreman_queues q
        WHERE (
                q.updated_at < ?
                AND NOT EXISTS (
                  SELECT 1 FROM foreman_queue_items i
                   WHERE i.note_key = q.note_key AND i.state NOT IN (${states})
                )
              )
           OR (
                q.wrapup_asked_at IS NULL
                AND q.wrapup_answer IS NULL
                AND q.prompted_goal IS NULL
                AND q.prompted_evidence IS NULL
                AND q.prompted_activity_at IS NULL
                AND q.prompted_legacy_cutover_generation IS NULL
                AND q.prompted_consumed_generation IS NULL
                AND q.prompted_direct_handoff_kind IS NULL
                AND NOT EXISTS (
                  SELECT 1 FROM foreman_queue_items i WHERE i.note_key = q.note_key
                )
              )`,
    )
    .all(cutoff) as unknown as Array<{ note_key: string }>;
  const drop = dead.map((r) => r.note_key).filter((k) => !liveKeys.has(k));
  if (drop.length === 0) return 0;
  // All-or-nothing, like `rekeyQueue`: a queue row outliving its items is a card
  // claiming a batch it can no longer show, and orphaned items outliving their row
  // are invisible to every reader here (all of which start from the row).
  db.exec("BEGIN");
  try {
    const delItems = db.prepare(`DELETE FROM foreman_queue_items WHERE note_key = ?`);
    const delQueue = db.prepare(`DELETE FROM foreman_queues WHERE note_key = ?`);
    for (const key of drop) {
      delItems.run(key);
      delQueue.run(key);
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw err;
  }
  return drop.length;
}

export function upsertQueueItem(i: WorkItem): void {
  openDb()
    .prepare(
      `INSERT INTO foreman_queue_items (
         id, note_key, seq, intent, state, round, base_sha, transcript_anchor, gaps,
         send_attempts, verify_failures, escalation_reason, last_verdict, approved_at,
         proposed_payload, recovered_at, revision, created_at, updated_at, sent_at,
         completed_at, delivery_runtime, first_delivered_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         note_key=excluded.note_key, seq=excluded.seq, intent=excluded.intent,
         state=excluded.state, round=excluded.round, base_sha=excluded.base_sha,
         transcript_anchor=excluded.transcript_anchor, gaps=excluded.gaps,
         send_attempts=excluded.send_attempts, verify_failures=excluded.verify_failures,
         escalation_reason=excluded.escalation_reason, last_verdict=excluded.last_verdict,
         approved_at=excluded.approved_at, proposed_payload=excluded.proposed_payload,
         recovered_at=excluded.recovered_at, revision=excluded.revision,
         updated_at=excluded.updated_at, sent_at=excluded.sent_at,
         completed_at=excluded.completed_at, delivery_runtime=excluded.delivery_runtime,
         first_delivered_at=CASE WHEN foreman_queue_items.intent = excluded.intent
           THEN COALESCE(foreman_queue_items.first_delivered_at, excluded.first_delivered_at)
           ELSE excluded.first_delivered_at END`,
    )
    .run(
      i.id, i.noteKey, i.seq, i.intent, i.state, i.round, i.baseSha, i.transcriptAnchor,
      JSON.stringify(i.gaps), i.sendAttempts, i.verifyFailures, i.escalationReason,
      i.lastVerdict, i.approvedAt, i.proposedPayload, i.recoveredAt, i.revision,
      i.createdAt, i.updatedAt, i.sentAt, i.completedAt, i.deliveryRuntime ?? null,
      i.firstDeliveredAt ?? null,
    );
}

export function getQueueItem(id: string): WorkItem | undefined {
  const r = openDb().prepare(`SELECT * FROM foreman_queue_items WHERE id = ?`).get(id) as
    | unknown as QueueItemRow | undefined;
  return r ? rowToItem(r) : undefined;
}

/** A queue's items in authored order. */
export function listQueueItems(noteKey: string): WorkItem[] {
  const rows = openDb()
    .prepare(`SELECT * FROM foreman_queue_items WHERE note_key = ? ORDER BY seq ASC`)
    .all(noteKey) as unknown as QueueItemRow[];
  return rows.map(rowToItem);
}

export function deleteQueueItem(id: string): void {
  openDb().prepare(`DELETE FROM foreman_queue_items WHERE id = ?`).run(id);
}

/** Drop a queue row (its items are re-keyed or deleted by the caller first). */
export function deleteQueue(noteKey: string): void {
  openDb().prepare(`DELETE FROM foreman_queues WHERE note_key = ?`).run(noteKey);
}

/**
 * Clear a whole queue on demand - every item AND the row - in ONE transaction.
 *
 * The bulk clear a session RESET needs, and deliberately unlike its two neighbours:
 * `deleteQueue` drops only the row, and `pruneDeadQueues` only ever collects a queue
 * whose session is already gone AND whose items are all terminal. This drops OPEN and
 * even IN-FLIGHT items too, because a reset is the explicit "discard this task" action
 * - the branch the items targeted is gone and the agent's context is /cleared, so
 * there is nothing left to run them against. (A bare /clear is the opposite case: its
 * backlog survives, orphaned, for the re-attach affordance.)
 *
 * All-or-nothing, like `pruneDeadQueues`: a row outliving its items is a card claiming
 * a batch it can't show, and items outliving their row are invisible to every reader
 * here (all of which start from the row). Returns true when anything was cleared.
 */
export function clearQueue(noteKey: string): boolean {
  const db = openDb();
  db.exec("BEGIN");
  try {
    const items = db.prepare(`DELETE FROM foreman_queue_items WHERE note_key = ?`).run(noteKey);
    const queue = db.prepare(`DELETE FROM foreman_queues WHERE note_key = ?`).run(noteKey);
    db.exec("COMMIT");
    return Number(items.changes) + Number(queue.changes) > 0;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw err;
  }
}

/**
 * Move a whole queue onto a new note key, in ONE transaction: write the target
 * row, re-key every item, drop the source row.
 *
 * Atomic for the same reason `reorderQueueItems` is. This is a re-key of N rows
 * that is only correct all-or-nothing: a throw or a crash partway through the
 * statement sequence leaves the batch SPLIT across two keys, with some items under
 * a queue row that has already been deleted and the rest still on the old one -
 * a state no reader models and the re-attach button cannot repair, since the hint
 * it keys off is computed from the very rows that got half-moved.
 *
 * `items` arrive already re-keyed and renumbered; the caller owns that policy
 * (which seqs, which target row), this owns only the all-or-nothing.
 */
export function rekeyQueue(
  fromKey: string,
  toRow: Omit<SessionQueue, "items">,
  items: WorkItem[],
): void {
  const d = openDb();
  d.exec("BEGIN");
  try {
    upsertQueue(toRow);
    for (const i of items) {
      // Delete-then-insert rather than an in-place re-key: an in-flight item would
      // otherwise have to pass through a moment where both keys hold it, which is
      // exactly what the single-flight partial index forbids.
      deleteQueueItem(i.id);
      upsertQueueItem(i);
    }
    deleteQueue(fromKey);
    d.exec("COMMIT");
  } catch (err) {
    try {
      d.exec("ROLLBACK");
    } catch {}
    throw err;
  }
}

/** The next authored position for a queue (max(seq) + 1, or 0 when empty). */
export function nextQueueSeq(noteKey: string): number {
  const r = openDb()
    .prepare(`SELECT COALESCE(MAX(seq), -1) AS m FROM foreman_queue_items WHERE note_key = ?`)
    .get(noteKey) as { m: number } | undefined;
  return (r?.m ?? -1) + 1;
}

/**
 * Renumber a whole queue to the given id order, in ONE transaction. Whole-list
 * (not a swap) because a partial renumber can transiently collide on seq, and the
 * authored order is the queue's entire contract - it must never be observable
 * half-applied. Ids not in `ids` keep their rows and are pushed after, so a stale
 * client list can't silently drop an item.
 */
export function reorderQueueItems(noteKey: string, ids: string[], now: number): void {
  const d = openDb();
  d.exec("BEGIN");
  try {
    // Rows the client didn't list - a concurrent add that raced the drop, or a
    // caller that legitimately sent a subset (the route only validates that each
    // id it WAS given is known). They're selected explicitly rather than inferred
    // from a seq range: they never moved, so nothing distinguishes them by seq, and
    // an earlier attempt to catch them by `seq >= scratch` matched nothing at all.
    // Left where they were, an unlisted row collides at seq 0 with the reordered
    // head, and `nextSendable`'s strict `<` then breaks the tie by arbitrary row
    // order - i.e. which work instruction gets typed becomes luck.
    const placeholders = ids.map(() => "?").join(", ");
    const unlisted = (
      d
        .prepare(
          `SELECT id FROM foreman_queue_items
           WHERE note_key = ?${ids.length ? ` AND id NOT IN (${placeholders})` : ""}
           ORDER BY seq ASC`,
        )
        .all(noteKey, ...ids) as unknown as Array<{ id: string }>
    ).map((r) => r.id);

    // Their authored order is preserved, and they land after the reordered block.
    const order = [...ids, ...unlisted];

    const upd = d.prepare(
      `UPDATE foreman_queue_items SET seq = ?, updated_at = ? WHERE id = ? AND note_key = ?`,
    );
    // Two passes over a scratch offset: seq has no UNIQUE constraint, but writing
    // the final numbers directly still means the list passes through states where
    // two rows share a seq. Ordering by the scratch pass keeps the intermediate
    // rows unambiguous if anything reads mid-transaction.
    const scratch = 1_000_000;
    order.forEach((id, i) => upd.run(scratch + i, now, id, noteKey));
    order.forEach((id, i) => upd.run(i, now, id, noteKey));
    d.exec("COMMIT");
  } catch (err) {
    // Guarded like rekeyQueue's: if the BEGIN itself never took there is no
    // transaction to roll back, and an unguarded ROLLBACK throws over the original
    // error - which is the one the caller needs to see.
    try {
      d.exec("ROLLBACK");
    } catch {}
    throw err;
  }
}

// ---- generic app config (Foreman config, future singletons) ----

/** Whether a value is stored for this entry, readable or not. */
export function hasAppConfig(entry: AppConfigEntry): boolean {
  return openDb().prepare(`SELECT 1 FROM app_config WHERE key = ?`).get(entry.key) !== undefined;
}

/** Read a registered JSON-encoded config blob, or undefined when unset/corrupt JSON. */
export function getAppConfig<Entry extends AppConfigEntry>(
  entry: Entry,
): AppConfigValue<Entry> | undefined {
  const r = openDb().prepare(`SELECT value FROM app_config WHERE key = ?`).get(entry.key) as
    | { value: string }
    | undefined;
  if (!r) return undefined;
  try {
    return JSON.parse(r.value) as AppConfigValue<Entry>;
  } catch {
    return undefined;
  }
}

// ---- skills acks (which generation each session has been told about) ----

/**
 * Every session's acked generation, as one map.
 *
 * Read whole rather than per-session because the reload loop's selector is a pure
 * function over the sessions and wants no I/O inside it - the same discipline
 * `decideQueueTick` holds. The table is one row per session ever seen, integers
 * only, so reading it on a 1.5s tick is noise.
 */
export function getSkillsAcks(): Map<string, number> {
  const rows = openDb().prepare(`SELECT note_key, generation FROM skills_acks`).all() as unknown as
    Array<{ note_key: string; generation: number }>;
  return new Map(rows.map((r) => [r.note_key, r.generation]));
}

/**
 * Record that a session has been told about `generation`.
 *
 * Also the ROLLBACK: pass the prior value to undo an ack written before a delivery
 * that turned out never to reach the pane. Absent and 0 are the same fact ("never
 * acked"), because generation 0 means the symlink set has never changed and so
 * nothing is owed to anybody.
 */
export function setSkillsAck(noteKey: string, generation: number, now = Date.now()): void {
  openDb()
    .prepare(
      `INSERT INTO skills_acks (note_key, generation, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(note_key) DO UPDATE SET generation=excluded.generation, updated_at=excluded.updated_at`,
    )
    .run(noteKey, generation, now);
}

const appConfigRevisions = new Map<string, number>();
const appConfigRevisionSource = randomUUID();

/** A daemon-local generation for conditional setting replacement. */
export function appConfigRevision(entry: AppConfigEntry): string {
  return `${appConfigRevisionSource}:${appConfigRevisions.get(entry.key) ?? 0}`;
}

function bumpAppConfigRevision(entry: AppConfigEntry): void {
  appConfigRevisions.set(entry.key, (appConfigRevisions.get(entry.key) ?? 0) + 1);
}

export function setAppConfig<Entry extends AppConfigEntry>(
  entry: Entry,
  value: AppConfigInput<Entry>,
  db = openDb(),
): void {
  db
    .prepare(
      `INSERT INTO app_config (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    )
    .run(entry.key, JSON.stringify(value));
  bumpAppConfigRevision(entry);
}

/**
 * Whether a row exists for this entry, readable or not. `getAppConfig` answers undefined for
 * both "never set" and "set to something that is not JSON"; this tells them apart.
 */
export function hasAppConfigRow(entry: AppConfigEntry): boolean {
  return openDb().prepare(`SELECT 1 FROM app_config WHERE key = ?`).get(entry.key) !== undefined;
}

/** Remove a registered config blob, so a later read answers undefined as if never set. */
export function deleteAppConfig(entry: AppConfigEntry): void {
  openDb().prepare(`DELETE FROM app_config WHERE key = ?`).run(entry.key);
  bumpAppConfigRevision(entry);
}

// ---- Inspector: the adoption + provenance ledgers ----
//
// Everything below is read and written ONLY by the Inspector (daemon-side). The two
// tables answer the two questions that make automated PR review safe to run at all:
// "is this PR ours to comment on?" and "is this comment ours to resolve?".

interface InspectorPrRow {
  key: string;
  url: string;
  owner: string;
  repo: string;
  number: number;
  repo_root: string | null;
  cwd: string | null;
  session_id: string | null;
  note_key?: string | null;
  source: string;
  state: string;
  head_sha: string | null;
  review_posture: string | null;
  review_complete: number | null;
  clean_review_head_sha: string | null;
  round: number;
  last_reviewed_at: number | null;
  last_error: string | null;
  fail_count: number;
  last_fail_kind: string | null;
  next_attempt_at: number | null;
  last_attempt_sha: string | null;
  merged_at: number | null;
  merge_block: string | null;
  observed_head_sha: string | null;
  observed_state: string | null;
  observed_at: number | null;
  head_ref_name: string | null;
  title: string | null;
  base_ref_name?: string | null;
  reviewed_base_ref?: string | null;
  reviewed_base_sha?: string | null;
  merge_commit_sha?: string | null;
  stack_task_id?: string | null;
  stack_episode?: string | null;
  stack_adopted_at?: number | null;
  stack_parent_pr_url?: string | null;
  stack_base_sha?: string | null;
  stack_released_head_sha?: string | null;
  stack_released_basis?: string | null;
  stack_lineage_history?: string | null;
  stack_note?: string | null;
  stack_state?: string | null;
  stack_await_replacement_at?: number | null;
  local_review_head_sha?: string | null;
  adopted_at: number;
  updated_at: number;
}

/** A lineage history blob read defensively: a malformed one reads as empty, never throws. */
function parseLineageHistory(raw: string | null | undefined): StackLineage["history"] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      const row = entry as Record<string, unknown> | null;
      return row && typeof row.from === "string" && typeof row.to === "string" && typeof row.at === "number"
        ? [{ from: row.from, to: row.to, at: row.at }]
        : [];
    });
  } catch {
    return [];
  }
}

function rowToStackLineage(r: InspectorPrRow): StackLineage | null {
  if (!r.stack_parent_pr_url || !r.stack_task_id) return null;
  return {
    taskId: r.stack_task_id,
    episode: r.stack_episode ?? null,
    adoptedAt: r.stack_adopted_at ?? r.adopted_at,
    parentPrUrl: r.stack_parent_pr_url,
    baseSha: r.stack_base_sha ?? null,
    releasedHeadSha: r.stack_released_head_sha ?? null,
    releasedBasis: r.stack_released_basis === "merged" || r.stack_released_basis === "closed" ? r.stack_released_basis : null,
    history: parseLineageHistory(r.stack_lineage_history),
    note: r.stack_note ?? null,
    observation: parseStackObservation(r.stack_state),
    awaitReplacementAt: r.stack_await_replacement_at ?? null,
  };
}

function rowToInspectorPr(r: InspectorPrRow): InspectorPr {
  return {
    key: r.key,
    url: r.url,
    owner: r.owner,
    repo: r.repo,
    number: r.number,
    repoRoot: r.repo_root,
    cwd: r.cwd,
    sessionId: r.session_id,
    noteKey: r.note_key ?? null,
    source: r.source === "hook" || r.source === "pipeline" ? r.source : "legacy",
    state: r.state as InspectorPrState,
    headSha: r.head_sha,
    reviewPosture: (r.review_posture as InspectorPr["reviewPosture"]) ?? null,
    reviewComplete: r.review_complete === null ? null : r.review_complete === 1,
    cleanReviewHeadSha: r.clean_review_head_sha,
    round: r.round,
    lastReviewedAt: r.last_reviewed_at,
    lastError: r.last_error,
    failCount: r.fail_count,
    lastFailKind: (r.last_fail_kind as InspectorFailKind | null) ?? null,
    nextAttemptAt: r.next_attempt_at,
    lastAttemptSha: r.last_attempt_sha,
    mergedAt: r.merged_at,
    mergeBlock: r.merge_block,
    observedHeadSha: r.observed_head_sha,
    observedState: (r.observed_state as InspectorPr["observedState"]) ?? null,
    observedAt: r.observed_at,
    headRefName: r.head_ref_name,
    title: r.title,
    baseRefName: r.base_ref_name ?? null,
    reviewedBaseRef: r.reviewed_base_ref ?? null,
    reviewedBaseSha: r.reviewed_base_sha ?? null,
    mergeCommitSha: r.merge_commit_sha ?? null,
    localReviewHeadSha: r.local_review_head_sha ?? null,
    stack: rowToStackLineage(r),
    adoptedAt: r.adopted_at,
    updatedAt: r.updated_at,
  };
}

/**
 * Adopt a PR for review, idempotently. Returns true when this call is what adopted it.
 *
 * `DO NOTHING` rather than an upsert, and that is the whole design of the function:
 * adoption is a fact about the past ("we opened this"), so a later sighting must never
 * be able to rewrite it. Repeated hook delivery is a no-op instead of a re-adoption
 * that would reset the head sha and re-review a PR from scratch.
 */
export function adoptInspectorPr(pr: InspectorPr): boolean {
  const res = openDb()
    .prepare(
      `INSERT INTO inspector_prs
         (key, url, owner, repo, number, repo_root, cwd, session_id, note_key, source, state,
          head_sha, review_posture, review_complete, clean_review_head_sha, round, last_reviewed_at, last_error, fail_count, last_fail_kind,
          next_attempt_at, last_attempt_sha, merged_at, merge_block,
          observed_head_sha, observed_state, observed_at, head_ref_name, title,
          adopted_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO NOTHING`,
    )
    .run(
      pr.key,
      pr.url,
      pr.owner,
      pr.repo,
      pr.number,
      pr.repoRoot,
      pr.cwd,
      pr.sessionId,
      pr.noteKey ?? null,
      pr.source,
      pr.state,
      pr.headSha,
      pr.reviewPosture,
      pr.reviewComplete == null ? null : Number(pr.reviewComplete),
      pr.cleanReviewHeadSha ?? null,
      pr.round,
      pr.lastReviewedAt,
      pr.lastError,
      pr.failCount,
      pr.lastFailKind,
      pr.nextAttemptAt,
      pr.lastAttemptSha,
      pr.mergedAt,
      pr.mergeBlock,
      pr.observedHeadSha,
      pr.observedState,
      pr.observedAt,
      pr.headRefName,
      pr.title,
      pr.adoptedAt,
      pr.updatedAt,
    );
  return Number(res.changes) > 0;
}

/**
 * Refresh the mutable half of a ledger row after a tick.
 *
 * `cwd` and `repo_root` are deliberately NOT writable here. They record where the PR was
 * opened from, which is a fact about the past; the worktree behind `cwd` gets reaped and
 * pooled worktrees get reused, so the value is only ever a hint. Resolving a directory
 * that still exists is the tick's job, once per pass, and it falls back to `repo_root`
 * because git's common dir outlives any worktree of the repo - see `liveDir` in
 * `inspector/worker.ts`. Identity columns (key/owner/repo/number/source/adopted_at) are
 * untouched by construction.
 */
export function updateInspectorPr(
  key: string,
  patch: {
    state?: InspectorPrState;
    headSha?: string | null;
    reviewPosture?: InspectorPr["reviewPosture"];
    reviewComplete?: boolean | null;
    cleanReviewHeadSha?: string | null;
    round?: number;
    lastReviewedAt?: number | null;
    lastError?: string | null;
    failCount?: number;
    lastFailKind?: InspectorFailKind | null;
    nextAttemptAt?: number | null;
    lastAttemptSha?: string | null;
    mergedAt?: number | null;
    mergeBlock?: string | null;
    observedHeadSha?: string | null;
    observedState?: InspectorPr["observedState"];
    observedAt?: number | null;
    headRefName?: string | null;
    /** Re-recorded every tick, so a retitled pull request stops being stale. */
    title?: string | null;
    baseRefName?: string | null;
    /** Written beside `headSha` by a completed review. */
    reviewedBaseRef?: string | null;
    /** Written beside `reviewedBaseRef`; advanced when GitHub confirms the same merge base. */
    reviewedBaseSha?: string | null;
    mergeCommitSha?: string | null;
    /** The head matched to a passed Local Inspector review, or null once a head is not. */
    localReviewHeadSha?: string | null;
  },
  now: number,
): void {
  const cur = getInspectorPr(key);
  if (!cur) return;
  const next = { ...cur, ...patch };
  openDb()
    .prepare(
      `UPDATE inspector_prs
          SET state = ?, head_sha = ?, review_posture = ?, round = ?,
              review_complete = ?, clean_review_head_sha = ?,
              last_reviewed_at = ?, last_error = ?, fail_count = ?, last_fail_kind = ?,
              next_attempt_at = ?, last_attempt_sha = ?,
              merged_at = ?, merge_block = ?,
              observed_head_sha = ?, observed_state = ?, observed_at = ?, head_ref_name = ?,
              title = ?, base_ref_name = ?, reviewed_base_ref = ?, reviewed_base_sha = ?, merge_commit_sha = ?,
              local_review_head_sha = ?, updated_at = ?
        WHERE key = ?`,
    )
    .run(
      next.state,
      next.headSha,
      next.reviewPosture,
      next.round,
      next.reviewComplete == null ? null : Number(next.reviewComplete),
      next.cleanReviewHeadSha ?? null,
      next.lastReviewedAt,
      next.lastError,
      next.failCount,
      next.lastFailKind,
      next.nextAttemptAt,
      next.lastAttemptSha,
      next.mergedAt,
      next.mergeBlock,
      next.observedHeadSha,
      next.observedState,
      next.observedAt,
      next.headRefName,
      next.title,
      next.baseRefName ?? null,
      next.reviewedBaseRef ?? null,
      next.reviewedBaseSha ?? null,
      next.mergeCommitSha ?? null,
      next.localReviewHeadSha ?? null,
      now,
      key,
    );
}

/**
 * Write a pull request row's stack lineage, once.
 *
 * Guarded in SQL on the lineage still being absent, so a repeated adoption signal, a restart
 * or a second writer can never rewrite what the row is built on. The current parent changes
 * only through the replacement-parent transition, which is not this function.
 */
export function recordInspectorPrLineage(key: string, lineage: Omit<StackLineage, "releasedHeadSha" | "releasedBasis" | "note">): boolean {
  const result = openDb()
    .prepare(
      `UPDATE inspector_prs
          SET stack_task_id = ?, stack_episode = ?, stack_adopted_at = ?,
              stack_parent_pr_url = ?, stack_base_sha = ?, stack_lineage_history = ?,
              stack_released_head_sha = NULL, stack_released_basis = NULL
        WHERE key = ? AND stack_parent_pr_url IS NULL`,
    )
    .run(
      lineage.taskId,
      lineage.episode,
      lineage.adoptedAt,
      lineage.parentPrUrl,
      lineage.baseSha,
      lineage.history.length > 0 ? JSON.stringify(lineage.history) : null,
      key,
    );
  return Number(result.changes) > 0;
}

/**
 * The lineage a later child pull request of the same task inherits: the most recently
 * adopted earlier row for this task, repository and work episode. Highest `stack_adopted_at`
 * wins, and the higher rowid breaks a tie. Never crosses an episode, so a rescheduled task's
 * first pull request is seeded from its new dispatch instead.
 */
export function latestStackLineage(
  taskId: string,
  owner: string,
  repo: string,
  episode: string | null,
  exceptKey: string,
): StackLineage | null {
  return latestStackedPr(taskId, owner, repo, episode, exceptKey)?.stack ?? null;
}

/** The row `latestStackLineage` reads, whole: its current base is what a review diffs against. */
export function latestStackedPr(
  taskId: string,
  owner: string,
  repo: string,
  episode: string | null,
  exceptKey = "",
): InspectorPr | null {
  const row = openDb()
    .prepare(
      `SELECT * FROM inspector_prs
        WHERE stack_task_id = ? AND lower(owner) = lower(?) AND lower(repo) = lower(?)
          AND stack_episode IS ? AND stack_parent_pr_url IS NOT NULL AND key <> ?
        ORDER BY stack_adopted_at DESC, rowid DESC
        LIMIT 1`,
    )
    .get(taskId, owner, repo, episode, exceptKey) as InspectorPrRow | undefined;
  return row ? rowToInspectorPr(row) : null;
}

/**
 * The most recently adopted stacked pull request of a task in one repository, in ANY work
 * episode. A child merged into its parent's branch is recovered from a new branch, which is a
 * new episode, so its replacement is not found by `latestStackedPr`'s episode match.
 */
export function latestStackedPrForTask(taskId: string, owner: string, repo: string, exceptKey = ""): InspectorPr | null {
  const row = openDb()
    .prepare(
      `SELECT * FROM inspector_prs
        WHERE stack_task_id = ? AND lower(owner) = lower(?) AND lower(repo) = lower(?)
          AND stack_parent_pr_url IS NOT NULL AND key <> ?
        ORDER BY stack_adopted_at DESC, rowid DESC
        LIMIT 1`,
    )
    .get(taskId, owner, repo, exceptKey) as InspectorPrRow | undefined;
  return row ? rowToInspectorPr(row) : null;
}

/**
 * Record that the stack release check passed for exactly this child head, and under which
 * parent state (`basis`). Rewritten when either changes: a release first granted under a
 * closed parent that later merged is re-recorded as merged once that ancestry is verified.
 */
export function releaseInspectorPrStack(key: string, headSha: string, basis: "merged" | "closed", now: number): boolean {
  const result = openDb()
    .prepare(
      `UPDATE inspector_prs SET stack_released_head_sha = ?, stack_released_basis = ?, updated_at = ?
        WHERE key = ? AND stack_parent_pr_url IS NOT NULL
          AND (stack_released_head_sha IS NULL OR stack_released_head_sha <> ?
               OR stack_released_basis IS NULL OR stack_released_basis <> ?)`,
    )
    .run(headSha, basis, now, key, headSha, basis);
  return Number(result.changes) > 0;
}

/**
 * Withdraw a stack release that no longer holds (its parent was reopened, or can no longer be
 * confirmed). The next release check has to pass again before the row may merge.
 */
export function revokeInspectorPrStack(key: string, now: number): boolean {
  const result = openDb()
    .prepare(
      `UPDATE inspector_prs SET stack_released_head_sha = NULL, stack_released_basis = NULL, updated_at = ?
        WHERE key = ? AND stack_released_head_sha IS NOT NULL`,
    )
    .run(now, key);
  return Number(result.changes) > 0;
}

/** Record the stack lifecycle's latest observation of a child row. */
export function recordStackObservation(key: string, observation: StackObservation, now: number): void {
  openDb()
    .prepare(`UPDATE inspector_prs SET stack_state = ?, updated_at = ? WHERE key = ? AND stack_parent_pr_url IS NOT NULL`)
    .run(JSON.stringify(observation), now, key);
}

/** The operator's *Wait for a replacement* choice for one child row; null withdraws it. */
export function setStackAwaitReplacement(key: string, at: number | null, now: number): boolean {
  const result = openDb()
    .prepare(`UPDATE inspector_prs SET stack_await_replacement_at = ?, updated_at = ? WHERE key = ? AND stack_parent_pr_url IS NOT NULL`)
    .run(at, now, key);
  return Number(result.changes) > 0;
}

/**
 * The replacement-parent transition: the ONLY writer that changes `stack_parent_pr_url`.
 *
 * Writes the open child's own row and nothing else, in one statement guarded on the parent it
 * is replacing, so it is idempotent: run again with the same replacement it finds the parent
 * already swapped and changes nothing. Appends `{from, to, at}` to the lineage history, makes
 * the replacement the current parent and clears the release, which was verified against the
 * old parent. `stack_base_sha` - the commit the child was cut at - is never touched. The
 * operator's wait choice is spent by the swap.
 */
export function transitionStackParent(key: string, from: string, to: string, now: number, childHeadSha: string | null = null): boolean {
  return stackAtomically(() => {
    const row = openDb()
      .prepare(
        `SELECT stack_parent_pr_url, stack_lineage_history, state, stack_await_replacement_at, stack_released_head_sha
           FROM inspector_prs WHERE key = ?`,
      )
      .get(key) as {
        stack_parent_pr_url: string | null;
        stack_lineage_history: string | null;
        state: string;
        stack_await_replacement_at: number | null;
        stack_released_head_sha: string | null;
      } | undefined;
    if (!row || row.stack_parent_pr_url !== from || from === to) return false;
    // Re-checked HERE, in the transaction that writes, not only where the caller decided: the
    // replacement's read is awaited in between, and in that gap the operator can withdraw the
    // choice, the child can close, or the release check can release this very head. Any of
    // those makes the swap wrong.
    if (row.state !== "open" || row.stack_await_replacement_at === null) return false;
    if (childHeadSha && row.stack_released_head_sha === childHeadSha) return false;
    const history = [...parseLineageHistory(row.stack_lineage_history), { from, to, at: now }];
    const result = openDb()
      .prepare(
        `UPDATE inspector_prs
            SET stack_parent_pr_url = ?, stack_lineage_history = ?,
                stack_released_head_sha = NULL, stack_released_basis = NULL,
                stack_await_replacement_at = NULL, updated_at = ?
          WHERE key = ? AND stack_parent_pr_url = ? AND state = 'open' AND stack_await_replacement_at IS NOT NULL`,
      )
      .run(to, JSON.stringify(history), now, key, from);
    return Number(result.changes) > 0;
  });
}

/** `inTransaction`, or the caller's own transaction when one is already open. */
function stackAtomically<T>(fn: () => T): T {
  return openDb().isTransaction ? fn() : inTransaction(fn);
}

/**
 * One page of the stacked children the ledger retired as closed (not merged): the rows whose
 * recovery action still depends on a parent that can move. Ordered by key and resumed after
 * `afterKey`, so a caller walking the pages reaches every row in turn. Ordering by recency
 * would starve the oldest rows, since observing a row makes it recent again.
 *
 * Also a child that merged while its parent could not be read, or whose base or default branch
 * GitHub did not report, or that merged into its finished parent's branch without a merge commit
 * or merge times yet: whether its merge reached the default branch, or needs the recovery
 * prompt, is unresolved until those are read again.
 */
export function loadClosedStackChildren(afterKey = "", limit = 50): InspectorPr[] {
  const rows = openDb()
    .prepare(
      `SELECT * FROM inspector_prs
        WHERE state = 'closed' AND stack_parent_pr_url IS NOT NULL
          -- Closed without merging: its recovery action follows a parent that can still move.
          AND ((merged_at IS NULL AND (observed_state IS NULL OR observed_state <> 'MERGED'))
            -- Merged, whoever recorded the merge time, with its landing still unresolved.
            OR (CASE WHEN json_valid(stack_state) THEN CASE WHEN json_extract(stack_state, '$.childState') = 'MERGED' THEN
                  json_extract(stack_state, '$.parentUnreadSince') IS NOT NULL
                  OR json_extract(stack_state, '$.baseRefName') IS NULL
                  OR json_extract(stack_state, '$.defaultBranch') IS NULL
                  -- Merged into its finished parent's branch, with a fact the recovery prompt
                  -- needs still unreported (\`strayMergeUndecided\`).
                  OR (json_extract(stack_state, '$.parentState') = 'MERGED'
                    AND json_extract(stack_state, '$.baseRefName') = json_extract(stack_state, '$.parentHeadRefName')
                    AND (json_extract(stack_state, '$.childMergeCommitSha') IS NULL
                      OR json_extract(stack_state, '$.childMergedAt') IS NULL
                      OR json_extract(stack_state, '$.parentMergedAt') IS NULL))
                END END) = 1)
          AND key > ?
        ORDER BY key ASC LIMIT ?`,
    )
    .all(afterKey, limit) as unknown as InspectorPrRow[];
  return rows.map(rowToInspectorPr);
}

/** One catch-up or restack prompt claim. */
export interface StackPromptClaim {
  prKey: string;
  /** A prompt (`catch-up`, `restack`) or a broken-stack recovery action typed as one. */
  kind: "catch-up" | "restack" | "recover-merge" | "move-onto-main" | "reopen-against-main" | "reopen-on-parent";
  tip: string;
  claimId: string;
  outcome: "uncertain" | "delivered";
  sessionId: string | null;
  claimedAt: number;
}

export function readStackPromptClaim(prKey: string, kind: StackPromptClaim["kind"], tip: string): StackPromptClaim | null {
  const row = openDb()
    .prepare(`SELECT * FROM stack_prompt_claims WHERE pr_key = ? AND kind = ? AND tip = ?`)
    .get(prKey, kind, tip) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    prKey: String(row.pr_key),
    kind: (["catch-up", "restack", "recover-merge", "move-onto-main", "reopen-against-main", "reopen-on-parent"] as const)
      .find((kind) => kind === row.kind) ?? "catch-up",
    tip: String(row.tip),
    claimId: String(row.claim_id),
    outcome: row.outcome === "delivered" ? "delivered" : "uncertain",
    sessionId: typeof row.session_id === "string" ? row.session_id : null,
    claimedAt: Number(row.claimed_at),
  };
}

/**
 * Claim one prompt before it is typed. Null when it is already claimed - delivered, or
 * uncertain - so nothing is ever sent twice for the same condition. `rearm` is the operator's
 * explicit re-arm: it finishes an UNCERTAIN claim, or a DELIVERED one whose session is no longer
 * the one sending (it exited before acting, and the task was resumed), and claims afresh for
 * `sessionId`. A prompt delivered to the very session asking again is never re-sent.
 */
export function claimStackPrompt(
  prKey: string,
  kind: StackPromptClaim["kind"],
  tip: string,
  sessionId: string | null,
  now: number,
  rearm = false,
): string | null {
  return stackAtomically(() => {
    const existing = readStackPromptClaim(prKey, kind, tip);
    const rearmable = existing !== null && rearm
      && (existing.outcome === "uncertain" || (existing.sessionId !== null && existing.sessionId !== sessionId));
    if (existing && !rearmable) return null;
    if (existing) {
      openDb().prepare(`DELETE FROM stack_prompt_claims WHERE pr_key = ? AND kind = ? AND tip = ? AND claim_id = ?`)
        .run(prKey, kind, tip, existing.claimId);
    }
    const claimId = randomUUID();
    openDb()
      .prepare(
        `INSERT INTO stack_prompt_claims (pr_key, kind, tip, claim_id, outcome, session_id, claimed_at, updated_at)
         VALUES (?, ?, ?, ?, 'uncertain', ?, ?, ?)`,
      )
      .run(prKey, kind, tip, claimId, sessionId, now, now);
    return claimId;
  });
}

/**
 * Settle a claim by its id: `delivered` confirms it, `refused` - a delivery the transport
 * POSITIVELY reported as not having landed - releases it so the prompt can be sent again.
 * Anything else leaves it uncertain.
 */
export function finishStackPrompt(claimId: string, outcome: "delivered" | "refused", now: number): void {
  if (outcome === "refused") {
    openDb().prepare(`DELETE FROM stack_prompt_claims WHERE claim_id = ? AND outcome = 'uncertain'`).run(claimId);
    return;
  }
  openDb().prepare(`UPDATE stack_prompt_claims SET outcome = 'delivered', updated_at = ? WHERE claim_id = ?`).run(now, claimId);
}

/** One line about the last stacked-base correction, shown in the merge queue. */
export function noteInspectorPrStack(key: string, note: string | null, now: number): void {
  openDb()
    .prepare(`UPDATE inspector_prs SET stack_note = ?, updated_at = ? WHERE key = ? AND stack_parent_pr_url IS NOT NULL`)
    .run(note, now, key);
}

export function getInspectorPr(key: string, db = openDb()): InspectorPr | null {
  const r = db.prepare(`SELECT * FROM inspector_prs WHERE key = ?`).get(key) as
    | InspectorPrRow
    | undefined;
  return r ? rowToInspectorPr(r) : null;
}

export function getInspectorReviewGrant(by: "pr" | "request", key: string): InspectorReviewGrant | null {
  return (openDb().prepare(
    `SELECT pr_key AS prKey, request_id AS requestId, expected_head_sha AS expectedHeadSha,
            additional_reviews AS additionalReviews, reason, granted_at AS grantedAt, granted_by AS grantedBy
       FROM inspector_review_grants WHERE ${by === "pr" ? "pr_key" : "request_id"} = ?`,
  ).get(key) as InspectorReviewGrant | undefined) ?? null;
}

export function insertInspectorReviewGrant(grant: InspectorReviewGrant): void {
  openDb().prepare(
    `INSERT INTO inspector_review_grants
       (pr_key, request_id, expected_head_sha, additional_reviews, reason, granted_at, granted_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(grant.prKey, grant.requestId, grant.expectedHeadSha, grant.additionalReviews,
    grant.reason, grant.grantedAt, grant.grantedBy);
}

/**
 * Point an adopted pull request at the checkout it actually belongs to.
 *
 * Deliberately narrow, and separate from `updateInspectorPr`, because `repo_root` is not a
 * poll observation - it decides which `INSPECTOR.md` and which standards a review is written
 * against, and which directory `gh` and the reviewer run in.
 *
 * It exists because adoption cannot always know. The proving signal is a hook or a driver
 * event carrying a URL and the SESSION's identity, and on a multi-repo task the session's
 * repo is the primary - so a pull request the agent opened in a secondary repository is
 * adopted against the primary's checkout. The branch poller later finds that same URL by
 * asking `gh` inside one specific worktree, which is not a guess about which repository it
 * belongs to but a measurement, and this is how that measurement gets recorded. Single-repo
 * adoption never moves: it is already correct, and this writes only when the value differs.
 */
export function retargetInspectorPrCheckout(
  key: string,
  repoRoot: string,
  cwd: string | null,
  now: number,
): boolean {
  const result = openDb()
    .prepare(
      `UPDATE inspector_prs
          SET repo_root = ?, cwd = ?, updated_at = ?
        WHERE key = ? AND (repo_root IS NULL OR repo_root <> ?)`,
    )
    .run(repoRoot, cwd, now, key, repoRoot);
  return Number(result.changes) > 0;
}

/** Every PR still worth polling - what the tick iterates. */
export function loadOpenInspectorPrs(): InspectorPr[] {
  const rows = openDb()
    .prepare(`SELECT * FROM inspector_prs WHERE state = 'open' ORDER BY adopted_at ASC`)
    .all() as unknown as InspectorPrRow[];
  return rows.map(rowToInspectorPr);
}

/** Session-scoped adoption hint for a workflow reviewing a secondary checkout. */
export function newestOpenInspectorPr(sessionId: string, repoRoot: string, exceptKey?: string): InspectorPr | null {
  const row = openDb().prepare(`
    SELECT * FROM inspector_prs
    WHERE state = 'open' AND session_id = ? AND repo_root = ? AND key IS NOT ?
      AND merged_at IS NULL AND observed_state IS NOT 'MERGED' AND observed_state IS NOT 'CLOSED'
    ORDER BY adopted_at DESC, rowid ASC LIMIT 1
  `).get(sessionId, repoRoot, exceptKey ?? null) as unknown as InspectorPrRow | undefined;
  return row ? rowToInspectorPr(row) : null;
}

/**
 * A page of open adoptions, recent retirements, and historical merges on the action branch.
 *
 * The open set alone cannot answer a `pull_request` session action, and the reason is a
 * one-tick race in the poller: it records what it saw - including `observed_state = 'CLOSED'` -
 * and then, in the very next statement, sets `state = 'closed'` to retire the row. So a pull
 * request closed while an action was waiting for it leaves the open set on the same tick that
 * first observed the closure, and the adapter never sees the state it is supposed to BLOCK on.
 * It would report an ordinary "no pull request yet" wait for a durable contradiction that
 * needs a human, and wait for ever.
 *
 * Bounded by the caller's own instant rather than by a window constant, because there is a
 * principled one available: an action asks about pull requests observed since its instruction
 * was delivered. That keeps the extra set at approximately zero rows in the ordinary case,
 * which matters - the caller resolves a repository identity per distinct root, and that is a
 * git subprocess.
 *
 * Older merged rows are included only for the requested branch. The caller still verifies
 * repository identity and published content; an old merge alone never proves current work.
 * Older closed-unmerged rows stay out. Walk pages using the last row as the cursor; the key
 * breaks adoption-time ties without skipping candidates or loading the entire ledger at once.
 */
export function loadAdoptedInspectorPrsSince(
  observedSince: number,
  mergedBranch: string | null,
  after: { adoptedAt: number; key: string } | null,
): InspectorPr[] {
  const rows = openDb()
    .prepare(
      `SELECT * FROM inspector_prs
        WHERE (state = 'open'
           OR (observed_at IS NOT NULL AND observed_at >= ?)
           OR (observed_state = 'MERGED' AND head_ref_name = ?))
          AND (? IS NULL OR (adopted_at, key) > (?, ?))
        ORDER BY adopted_at ASC, key ASC LIMIT 50`,
    )
    .all(observedSince, mergedBranch, after?.key ?? null, after?.adoptedAt ?? null, after?.key ?? null) as unknown as InspectorPrRow[];
  return rows.map(rowToInspectorPr);
}

interface InspectorCommentRow {
  id: string;
  pr_key: string;
  fingerprint: string;
  path: string | null;
  line: number | null;
  title: string;
  body: string | null;
  severity: string;
  round: number;
  status: string;
  replies: number;
  answered_comment_id: number | null;
  resolution_pending: number;
  posted_at: number | null;
  github_url: string | null;
  legacy_posted: string | null;
  post_refusals: number;
  last_post_error: string | null;
  created_at: number;
  updated_at: number;
}

function rowToInspectorComment(r: InspectorCommentRow): InspectorComment {
  return {
    id: r.id,
    prKey: r.pr_key,
    fingerprint: r.fingerprint,
    path: r.path,
    line: r.line,
    title: r.title,
    body: r.body,
    severity: r.severity as InspectorSeverity,
    round: r.round,
    status: r.status as InspectorCommentStatus,
    replies: r.replies,
    answeredCommentId: r.answered_comment_id,
    ...(r.resolution_pending === 1 ? { resolutionPending: true } : {}),
    postedAt: r.posted_at,
    githubUrl: r.github_url,
    legacyPosted: isInspectorLegacyPosted(r.legacy_posted) ? r.legacy_posted : null,
    postRefusals: r.post_refusals,
    lastPostError: r.last_post_error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/**
 * Record (or re-record) one issue on one PR.
 *
 * The conflict target is `(pr_key, fingerprint)` - the ISSUE's identity - so a finding
 * the reviewer raises again in a later round updates its row instead of minting a
 * second one. That is also what lets a resolved-then-regressed issue come back: the
 * row flips out of `resolved` and gets a fresh comment id, rather than being blocked
 * by a primary key it can't reuse.
 *
 * `posted_at` and `github_url` are kept, never cleared, when the caller passes null or
 * omits them: a finding confirmed on GitHub stays confirmed through resolution and
 * re-raising, and a writer that forgot to carry the field cannot erase the record.
 * `legacy_posted` is never named here, so only its one-time backfill ever writes it.
 *
 * `post_refusals` and `last_post_error` are written as a pair. A caller that passes
 * `postRefusals` writes both as given; one that omits it keeps both stored values, so a
 * writer that forgot to carry the refusal record cannot reset a draft's count toward the cap.
 */
export function upsertInspectorComment(c: InspectorComment): void {
  openDb()
    .prepare(
      `INSERT INTO inspector_comments
         (id, pr_key, fingerprint, path, line, title, body, severity,
          round, status, replies, answered_comment_id, resolution_pending, posted_at, github_url,
          created_at, updated_at, post_refusals, last_post_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?18, 0), ?19)
       ON CONFLICT(pr_key, fingerprint) DO UPDATE SET
         path = excluded.path,
         line = excluded.line,
         title = excluded.title,
         body = excluded.body,
         severity = excluded.severity,
         round = excluded.round,
         status = excluded.status,
         replies = excluded.replies,
         answered_comment_id = excluded.answered_comment_id,
         resolution_pending = excluded.resolution_pending,
         posted_at = COALESCE(excluded.posted_at, inspector_comments.posted_at),
         github_url = COALESCE(excluded.github_url, inspector_comments.github_url),
         post_refusals = COALESCE(?18, inspector_comments.post_refusals),
         last_post_error = CASE WHEN ?18 IS NULL THEN inspector_comments.last_post_error ELSE ?19 END,
         updated_at = excluded.updated_at`,
    )
    .run(
      c.id,
      c.prKey,
      c.fingerprint,
      c.path,
      c.line,
      c.title,
      c.body,
      c.severity,
      c.round,
      c.status,
      c.replies,
      c.answeredCommentId,
      Number(c.resolutionPending ?? false),
      c.postedAt ?? null,
      c.githubUrl ?? null,
      c.createdAt,
      c.updatedAt,
      c.postRefusals ?? null,
      c.postRefusals === undefined ? null : (c.lastPostError ?? null),
    );
}

/**
 * Close every finding still counted as open on one pull request, at an operator's word.
 * Returns how many rows actually changed.
 *
 * The recovery route for a ledger the Inspector cannot correct itself. `closeRow` in the
 * worker is driven by the model - by a review round listing a fingerprint as resolved, or
 * by a follow-up reply dropping its own finding - and neither can reach a finding whose
 * fix was pushed, reviewed once, and then simply never mentioned again: the review round
 * returns early on a head it has already reviewed, so no later round exists to list it.
 * That left `mergeBlock: findings` permanent, with no path out at all, and pull requests
 * had to be merged by hand.
 *
 * What this deliberately does NOT do is weaken the gate. `mergeVerdict` still refuses on
 * any open finding, `openFindings` still counts every non-resolved row, and a merge still
 * has to clear the `threads` gate - which counts unresolved review threads from GITHUB's
 * own snapshot, ours and everyone else's. So this closes our ledger's opinion and nothing
 * else: an operator who clicks it while the review threads are still open has moved the
 * pull request from `findings` to `threads`, not to merged.
 *
 * Every row NOT already `resolved` is closed, rather than only the `open` ones: `drafted`
 * (previewed in dry run, never posted) and `posting` (a round whose response was lost) are
 * the two other ways a row is counted open by `openFindings`, and both strand a pull
 * request in exactly the same way.
 *
 * A pull request that has CLOSED is refused, and the refusal lives here rather than only at
 * the route or in the panel that hides the control. A retired row is out of the sweep for
 * good, so resolving it can unblock nothing - all it can do is overwrite the record of what
 * the Inspector said about work that has already landed, which this ledger deliberately
 * keeps (see `inspectionSummary`, and `docs/inspector-and-shipping.md`). The guard belongs
 * to the WRITER because a UI check is not enforcement: it does not bind a direct caller of
 * the route, and it does not survive the window between the panel's 4s poll and the click,
 * in which the pull request can close under the operator. Returns 0, which is the truthful
 * count - the caller decides whether that is an error worth a status code.
 *

 * Written row-by-row through `upsertInspectorComment` rather than as one `UPDATE ... SET
 * status`, and that is the point rather than an oversight. There are two POLICIES that
 * resolve a finding - the worker's `closeRow`, driven by the model, and this one, driven by
 * an operator - and they must not become two independent answers to "what a resolved row
 * looks like". Sharing the one upsert keeps a single statement in the whole tree that can
 * write this column, so the two paths cannot drift on the status vocabulary or on what
 * `updated_at` means; `test/inspector-resolution-writer.test.ts` pins that. The cost is one
 * statement per open finding instead of one per pull request, on an operator's click rather
 * than in the sweep, against a set the round cap bounds at 20.
 */
export function resolveInspectorFindings(prKey: string, now: number): number {
  const pr = getInspectorPr(prKey);
  if (!pr || pr.state !== "open") return 0;
  const open = loadInspectorComments(prKey).filter((c) => c.status !== "resolved");
  for (const row of open) {
    upsertInspectorComment({ ...row, status: "resolved", updatedAt: now });
  }
  return open.length;
}

export function loadInspectorComments(prKey: string): InspectorComment[] {
  const rows = openDb()
    .prepare(`SELECT * FROM inspector_comments WHERE pr_key = ? ORDER BY created_at ASC`)
    .all(prKey) as unknown as InspectorCommentRow[];
  return rows.map(rowToInspectorComment);
}

/**
 * The tally half of every inspection read: ledger row plus its finding counts, in ONE
 * grouped query rather than a load-then-count-per-row loop. This runs on the daemon's
 * single synchronous SQLite handle - the same one serving hook ingest and SSE - and the
 * panels poll it.
 *
 * Shared by the two orderings below so their tallies cannot drift apart. Everything after
 * the join (the WHERE, the GROUP BY, the ORDER BY) belongs to the caller, which is the
 * only thing the two differ in.
 */
const INSPECTION_TALLY_FROM = `SELECT p.*,
              COALESCE(SUM(CASE WHEN c.status IN ('open','drafted','posting') THEN 1 ELSE 0 END), 0) AS open_findings,
              COALESCE(SUM(CASE WHEN c.status = 'open' THEN 1 ELSE 0 END), 0) AS posted_open_findings,
              COALESCE(SUM(CASE WHEN c.status = 'resolved' THEN 1 ELSE 0 END), 0) AS resolved_findings
         FROM inspector_prs p
         LEFT JOIN inspector_comments c ON c.pr_key = p.key`;

type InspectionTallyRow = InspectorPrRow & {
  open_findings: number;
  posted_open_findings: number;
  resolved_findings: number;
};

function rowToInspection(r: InspectionTallyRow): InspectorInspection {
  return {
    ...rowToInspectorPr(r),
    codeRabbit: codeRabbitSummary(r.key),
    openFindings: Number(r.open_findings),
    postedOpenFindings: Number(r.posted_open_findings),
    resolvedFindings: Number(r.resolved_findings),
  };
}

/** One ledger row with its finding tallies, through the same grouped query, or null. */
export function loadInspectorInspection(prKey: string): InspectorInspection | null {
  const row = openDb()
    .prepare(
      `${INSPECTION_TALLY_FROM}
        WHERE p.key = ?
        GROUP BY p.key`,
    )
    .get(prKey) as unknown as InspectionTallyRow | undefined;
  return row ? rowToInspection(row) : null;
}

/**
 * Every ledger row with its finding tallies, most recently REVIEWED first - the settings
 * panel's list, and what the per-session chip is derived from.
 *
 * `limit` is OPTIONAL, and the default is "all of them", because the two callers want
 * different things. The settings panel is a display and wants the recent slice; the
 * registry builds the per-session chip out of this and must not be truncated - rows are
 * never deleted, so a cap would eventually drop live PRs off the bottom, and an absent
 * chip is documented in three places as meaning "that PR came from somewhere else".
 *
 * Review recency is the wrong order for "what shipped in the last week" - see
 * `loadInspectionsAdoptedSince`.
 */
export function loadInspectorInspections(limit?: number): InspectorInspection[] {
  const rows = openDb()
    .prepare(
      `${INSPECTION_TALLY_FROM}
        GROUP BY p.key
        ORDER BY COALESCE(p.last_reviewed_at, p.adopted_at) DESC
        LIMIT ?`,
    )
    .all(limit ?? -1) as unknown as InspectionTallyRow[];
  return rows.map(rowToInspection);
}

/**
 * Every OPEN ledger row with its tallies, ordered like `loadInspectorInspections`.
 *
 * Foreman's PR follow-through reads this to find an open pull request the Inspector adopted
 * under a session whose card no longer carries it. Uncapped, because a cap would silently drop
 * an open PR off the bottom; closed rows are excluded, which is what keeps it small.
 */
export function loadOpenInspectorInspections(): InspectorInspection[] {
  const rows = openDb()
    .prepare(
      `${INSPECTION_TALLY_FROM}
        WHERE p.state = 'open'
        GROUP BY p.key
        ORDER BY COALESCE(p.last_reviewed_at, p.adopted_at) DESC`,
    )
    .all() as unknown as InspectionTallyRow[];
  return rows.map(rowToInspection);
}

/**
 * The same rows windowed and ordered by ADOPTION instead - "every pull request we opened
 * since T, newest first".
 *
 * `adopted_at` is not a stylistic choice of column. It is the provenance rule the Line's
 * Shipped count is already made of (`prsOpenedSince`): a row exists here because a hook
 * caught `gh pr create`, so adoption time is the one instant that means "we shipped this".
 * A surface listing what that count counted has to filter and sort on the same column, or
 * it can disagree with the number the operator clicked - the exact failure the panel's
 * `COALESCE(last_reviewed_at, adopted_at)` ordering produces, since a review is not a
 * ship and a re-review reorders a settled week.
 *
 * Uncapped, and that is the point rather than an oversight: a cap is a truncation the
 * caller cannot see, so a busy week would silently render short against a count that
 * included everything. The window is the bound, the ledger gains single-digit rows a day,
 * and the caller chooses how far back to look.
 *
 * NOT to be confused with `loadAdoptedInspectorPrsSince`, whose bound is `observed_at` and
 * whose subject is the retire race a `pull_request` session action has to survive.
 */
export function loadInspectionsAdoptedSince(sinceMs: number): InspectorInspection[] {
  const rows = openDb()
    .prepare(
      `${INSPECTION_TALLY_FROM}
        WHERE p.adopted_at >= ?
        GROUP BY p.key
        ORDER BY p.adopted_at DESC`,
    )
    .all(sinceMs) as unknown as InspectionTallyRow[];
  return rows.map(rowToInspection);
}

// ---- line comments in the Files workspace ----
//
// Shape A (module-level exported functions), like `upsertInspectorComment` above.
//
// Every operation here is DECLARED rather than composable, and that is the design rather
// than a preference: a thread joining the queue is two writes (status and position), and a
// caller composing them out of the generic status route plus the reorder route makes two
// HTTP requests with a window between them where a second submit takes the same number.
// The race is created by the missing operation, not by SQLite - `DatabaseSync` is fully
// synchronous and the daemon is the only writer, so two statements inside ONE store
// function cannot interleave.

interface FileCommentThreadRow {
  id: string;
  short_id: string;
  session_id: string;
  path: string;
  start_line: number;
  end_line: number;
  quote: string;
  quote_hash: string;
  revision: string | null;
  surface: string;
  html_block_path: string | null;
  html_block_quote: string | null;
  status: string;
  outdated: number;
  queue_seq: number | null;
  delivery_id: string | null;
  sent_at: number | null;
  answered_at: number | null;
  addressed_at: number | null;
  resolved_at: number | null;
  created_at: number;
  updated_at: number;
}

interface FileCommentMessageRow {
  id: string;
  thread_id: string;
  author: string;
  session_id: string | null;
  body: string;
  delivered_at: number | null;
  read_at: number | null;
  created_at: number;
  updated_at: number;
}

interface FileCommentReviewRow {
  session_id: string;
  state: string;
  pause_reason: string | null;
  started_at: number | null;
  updated_at: number;
}

/**
 * A status this build does not recognise reads as `orphaned`, which is terminal and inert.
 *
 * The forward-compatibility seam `readEnsembleEnum` establishes, resolved the safe way for
 * this table: a newer build could write a status this one has never heard of, and the two
 * wrong answers would be to crash the read or to let the value through onto a thread the
 * walkthrough then tries to deliver. Reading it as terminal means an older build shows the
 * thread as settled and never sends it - it does not rewrite the row, so the build that
 * understands it still can.
 */
function readThreadStatus(raw: string): FileCommentThreadStatus {
  return isFileCommentThreadStatus(raw) ? raw : "orphaned";
}

function readHtmlBlockPath(raw: string | null): HtmlBlockPathStep[] | null {
  if (raw === null) return null;
  try {
    const parsed = HtmlBlockPathSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function rowToFileCommentMessage(row: FileCommentMessageRow): FileCommentMessage {
  return {
    id: row.id,
    threadId: row.thread_id,
    // `human` is the safe fall-through: an unknown author is not attributed to the agent,
    // because "the agent said this" is a claim the dashboard renders as an answer.
    author: row.author === "agent" ? "agent" : "human",
    sessionId: row.session_id,
    body: row.body,
    deliveredAt: row.delivered_at,
    readAt: row.read_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToFileCommentThread(
  row: FileCommentThreadRow,
  messages: FileCommentMessage[],
  messageCount: number,
): FileCommentThread {
  return {
    id: row.id,
    shortId: row.short_id,
    sessionId: row.session_id,
    path: row.path,
    startLine: row.start_line,
    endLine: row.end_line,
    quote: row.quote,
    quoteHash: row.quote_hash,
    revision: row.revision,
    surface: (isFileCommentSurface(row.surface) ? row.surface : "editor") as FileCommentSurface,
    htmlBlockPath: readHtmlBlockPath(row.html_block_path),
    htmlBlockQuote: row.html_block_quote,
    status: readThreadStatus(row.status),
    outdated: row.outdated !== 0,
    queueSeq: row.queue_seq,
    deliveryId: row.delivery_id,
    sentAt: row.sent_at,
    answeredAt: row.answered_at,
    addressedAt: row.addressed_at,
    resolvedAt: row.resolved_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    messages,
    messageCount,
  };
}

/**
 * Hydrate a set of threads with their messages in ONE pass rather than per thread.
 *
 * A thread arrives on the wire with its messages (phase 2 renders from one frame, phase 4
 * delivers a reply through one), and the snapshot hydrates every thread the daemon holds,
 * so a per-thread query here would be one statement per thread on every boot.
 *
 * `cap` is what makes the wire budget a budget: with it on, a thread carries the NEWEST
 * `FILE_COMMENT_THREAD_MESSAGE_CAP` messages and `messageCount` reports the true total, so a
 * surface can tell it is looking at a tail. It is off for exactly one caller - the
 * single-thread route, which is the declared escape hatch a surface reaches for once
 * `messageCount` has told it the frame was truncated. A cap that could not be turned off
 * would make that route unable to answer the question it exists for.
 */
function hydrateFileCommentThreads(
  rows: FileCommentThreadRow[],
  cap = true,
): FileCommentThread[] {
  if (!rows.length) return [];
  const placeholders = rows.map(() => "?").join(",");
  const messageRows = openDb()
    .prepare(
      `SELECT * FROM file_comment_messages WHERE thread_id IN (${placeholders})
         ORDER BY created_at ASC, rowid ASC`,
    )
    .all(...rows.map((r) => r.id)) as unknown as FileCommentMessageRow[];
  const byThread = new Map<string, FileCommentMessage[]>();
  for (const row of messageRows) {
    const list = byThread.get(row.thread_id) ?? [];
    list.push(rowToFileCommentMessage(row));
    byThread.set(row.thread_id, list);
  }
  return rows.map((row) => {
    const all = byThread.get(row.id) ?? [];
    const messages =
      !cap || all.length <= FILE_COMMENT_THREAD_MESSAGE_CAP
        ? all
        : all.slice(all.length - FILE_COMMENT_THREAD_MESSAGE_CAP);
    return rowToFileCommentThread(row, messages, all.length);
  });
}

/**
 * Every thread this build should hold live, in queue order within a session.
 *
 * Excludes `orphaned`, which is what a thread becomes when its session went away: those
 * rows are kept for the record and for the prune, and there is nothing left to draw. The
 * registry's boot load is this query, and its first completed sweep is what settles rows
 * whose session vanished while the daemon was down.
 */
export function loadFileCommentThreads(): FileCommentThread[] {
  const rows = openDb()
    .prepare(
      `SELECT * FROM file_comment_threads WHERE status <> 'orphaned'
         ORDER BY session_id ASC, queue_seq ASC, created_at ASC`,
    )
    .all() as unknown as FileCommentThreadRow[];
  return hydrateFileCommentThreads(rows);
}

/** One thread as it rides the wire: its message list capped, `messageCount` exact. */
export function loadFileCommentThread(id: string): FileCommentThread | null {
  return readFileCommentThread(id, true);
}

/**
 * One thread with its WHOLE history, however long. The single-thread route's read.
 *
 * This is the other half of the message cap being a cap rather than a loss: the snapshot and
 * every incremental frame carry a bounded tail plus the true `messageCount`, and a surface
 * that sees `messageCount > messages.length` fetches the rest from here. Without an uncapped
 * path the cap would silently make a long thread unreadable, which is the failure the budget
 * was supposed to avoid rather than cause.
 *
 * Deliberately NOT what the registry or any frame uses - see `hydrateFileCommentThreads`.
 */
export function loadFileCommentThreadWithFullHistory(id: string): FileCommentThread | null {
  return readFileCommentThread(id, false);
}

function readFileCommentThread(id: string, cap: boolean): FileCommentThread | null {
  const row = openDb()
    .prepare(`SELECT * FROM file_comment_threads WHERE id = ?`)
    .get(id) as unknown as FileCommentThreadRow | undefined;
  if (!row) return null;
  return hydrateFileCommentThreads([row], cap)[0] ?? null;
}

export function loadFileCommentThreadsForSession(
  sessionId: string,
  path?: string,
): FileCommentThread[] {
  const d = openDb();
  const rows = (
    path === undefined
      ? d
          .prepare(
            `SELECT * FROM file_comment_threads WHERE session_id = ?
               ORDER BY queue_seq ASC, created_at ASC`,
          )
          .all(sessionId)
      : d
          .prepare(
            `SELECT * FROM file_comment_threads WHERE session_id = ? AND path = ?
               ORDER BY queue_seq ASC, created_at ASC`,
          )
          .all(sessionId, path)
  ) as unknown as FileCommentThreadRow[];
  return hydrateFileCommentThreads(rows);
}

/**
 * Resolve a thread by the handle the agent was shown. ALWAYS session-scoped.
 *
 * `short_id` is unique per session, not globally, so a lookup without a session could land
 * a reply on another session's thread. There is deliberately no global variant of this
 * function for a later phase to reach for.
 */
export function findFileCommentThreadByShortId(
  sessionId: string,
  shortId: string,
): FileCommentThread | null {
  const row = openDb()
    .prepare(`SELECT * FROM file_comment_threads WHERE session_id = ? AND short_id = ?`)
    .get(sessionId, shortId) as unknown as FileCommentThreadRow | undefined;
  if (!row) return null;
  return hydrateFileCommentThreads([row])[0] ?? null;
}

/** True when an error is `one_outstanding_file_comment` refusing a second outstanding row. */
export function isOutstandingFileCommentViolation(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  // Matches ONE named index rather than "a UNIQUE failure", the way
  // `isSingleFlightViolation` does. The negative lookahead is load-bearing rather than
  // decorative: the short_id index is on `(session_id, short_id)`, so SQLite reports it as
  // `...file_comment_threads.session_id, file_comment_threads.short_id` and a bare
  // `session_id` match would swallow a mint collision as an outstanding violation - which
  // would refuse to save a comment a human just wrote and report the wrong reason.
  return /UNIQUE constraint failed: file_comment_threads\.session_id(?!\s*,)/i.test(msg);
}

function isShortIdCollision(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /file_comment_threads\.short_id/i.test(msg) ||
    /idx_file_comment_threads_short/i.test(msg);
}

/**
 * `MC-` plus hex. Four characters is 65,536 handles per session, so by the birthday bound a
 * session is around a 1% collision risk at ~36 comments and roughly even odds at ~300. A
 * review is normally tens of comments, so the first candidate nearly always wins - the
 * retry loop exists for the tail, not the common case, and the width is recorded here as a
 * decision rather than left to look accidental.
 */
function mintFileCommentShortId(width: number): string {
  let out = "";
  for (let i = 0; i < width; i += 1) out += Math.floor(Math.random() * 16).toString(16);
  return `MC-${out}`;
}

const SHORT_ID_ATTEMPTS = 8;

export interface CreateFileCommentThreadInput {
  id: string;
  messageId: string;
  sessionId: string;
  path: string;
  startLine: number;
  endLine: number;
  quote: string;
  quoteHash: string;
  revision: string | null;
  surface: FileCommentSurface;
  htmlBlockPath?: HtmlBlockPathStep[] | null;
  htmlBlockQuote?: string | null;
  /** The opening comment. Written through `appendFileCommentMessage`, not a second insert. */
  body: string;
  now: number;
}

/**
 * Create a thread and its opening message, in one transaction.
 *
 * The thread starts as a `draft`: comments are persisted from the first keystroke, because
 * the integrated Files tab and the extracted Files window are two live workspaces that
 * converge only through the daemon, so a comment kept in browser state is wrong in the
 * other one. Submitting is `queueFileCommentThread`, which is a separate, deliberate act.
 *
 * **Minting attempts the insert and inspects the failure; it never pre-checks with a
 * SELECT.** A read-then-write races another create in the same session, and it is the
 * natural wrong fix. If the bounded loop is exhausted the handle WIDENS rather than
 * failing: the column is TEXT and the transcript fallback matches it out of free text, so a
 * longer id costs nothing and is still quotable, whereas refusing to save a comment a human
 * just wrote is a far worse outcome than an id two characters longer.
 */
export function createFileCommentThread(input: CreateFileCommentThreadInput): FileCommentThread {
  const d = openDb();
  for (let attempt = 0; ; attempt += 1) {
    // Widen past the bounded loop rather than fail. Attempt 0-7 are four hex characters;
    // anything after that grows, and a session that reached there has tens of thousands of
    // comments and deserves the wider handle anyway.
    const width = attempt < SHORT_ID_ATTEMPTS ? 4 : 4 + (attempt - SHORT_ID_ATTEMPTS + 1);
    const shortId = mintFileCommentShortId(width);
    d.exec("BEGIN IMMEDIATE");
    try {
      // Inside the transaction, not before it: a pre-check outside would be a racy read, and
      // two concurrent creates could both pass it. `BEGIN IMMEDIATE` is already held for the
      // short-id mint, so this costs one more read on a lock we are taking anyway.
      const held = d
        .prepare(
          `SELECT COUNT(*) AS n FROM file_comment_threads
            WHERE session_id = ? AND status <> 'orphaned'`,
        )
        .get(input.sessionId) as unknown as { n: number };
      if (Number(held.n) >= FILE_COMMENT_THREADS_PER_SESSION_MAX) {
        // Thrown, not rolled back here: the catch below already rolls back and rethrows
        // anything that is not a short-id collision, so one unwind path rather than two.
        throw new FileCommentStoreError(
          `this session already holds ${FILE_COMMENT_THREADS_PER_SESSION_MAX} comments; ` +
            `resolve or delete some before adding another`,
        );
      }
      d.prepare(
        `INSERT INTO file_comment_threads
           (id, short_id, session_id, path, start_line, end_line, quote, quote_hash, revision,
            surface, html_block_path, html_block_quote, status, outdated, queue_seq,
            delivery_id, sent_at, answered_at,
            addressed_at, resolved_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 0, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
      ).run(
        input.id,
        shortId,
        input.sessionId,
        input.path,
        input.startLine,
        input.endLine,
        input.quote,
        input.quoteHash,
        input.revision,
        input.surface,
        input.htmlBlockPath == null ? null : JSON.stringify(input.htmlBlockPath),
        input.htmlBlockQuote ?? null,
        input.now,
        input.now,
      );
      // One insert path for messages, not two that can drift: thread creation calls the
      // same writer phase 2's reply box and phase 4's MCP tool call.
      insertFileCommentMessageRow(d, {
        id: input.messageId,
        threadId: input.id,
        author: "human",
        sessionId: input.sessionId,
        body: input.body,
        now: input.now,
      });
      d.exec("COMMIT");
      break;
    } catch (err) {
      // Minting is INSIDE the transaction, so a retry cannot leave a half-created thread
      // behind - the rollback takes the message row with it.
      try {
        d.exec("ROLLBACK");
      } catch {}
      if (!isShortIdCollision(err)) throw err;
    }
  }
  const created = loadFileCommentThread(input.id);
  if (!created) throw new Error("file comment thread vanished immediately after creation");
  return created;
}

function insertFileCommentMessageRow(
  d: DatabaseSync,
  input: {
    id: string;
    threadId: string;
    author: FileCommentAuthor;
    sessionId: string | null;
    body: string;
    now: number;
  },
): void {
  d.prepare(
    `INSERT INTO file_comment_messages
       (id, thread_id, author, session_id, body, delivered_at, read_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
  ).run(input.id, input.threadId, input.author, input.sessionId, input.body, input.now, input.now);
}

/**
 * The ONLY insert into `file_comment_messages`, by either author.
 *
 * Phase 2's reply box passes `human`, phase 4's MCP tool passes `agent`, and thread
 * creation above calls the same row writer - so there is one insert path rather than three
 * that can drift on what a message row looks like.
 */
export function appendFileCommentMessage(input: {
  id: string;
  threadId: string;
  author: FileCommentAuthor;
  sessionId: string | null;
  body: string;
  now: number;
}): FileCommentMessage | null {
  const d = openDb();
  const exists = d
    .prepare(`SELECT id FROM file_comment_threads WHERE id = ?`)
    .get(input.threadId) as { id?: string } | undefined;
  if (!exists?.id) return null;
  const held = d
    .prepare(`SELECT COUNT(*) AS n FROM file_comment_messages WHERE thread_id = ?`)
    .get(input.threadId) as unknown as { n: number };
  if (Number(held.n) >= FILE_COMMENT_MESSAGES_PER_THREAD_MAX) {
    throw new FileCommentStoreError(
      `this comment already holds ${FILE_COMMENT_MESSAGES_PER_THREAD_MAX} messages; ` +
        `start a new comment rather than continuing this one`,
    );
  }
  insertFileCommentMessageRow(d, input);
  touchFileCommentThread(input.threadId, input.now);
  const row = d
    .prepare(`SELECT * FROM file_comment_messages WHERE id = ?`)
    .get(input.id) as unknown as FileCommentMessageRow | undefined;
  return row ? rowToFileCommentMessage(row) : null;
}

/** The thread moved because something about it did. Keeps `updated_at` one statement away. */
function touchFileCommentThread(threadId: string, now: number): void {
  openDb()
    .prepare(`UPDATE file_comment_threads SET updated_at = ? WHERE id = ?`)
    .run(now, threadId);
}

/**
 * One message row, for the caller that holds a message id and needs the thread it belongs
 * to. The edit route is that caller: it has to resolve the OWNER before it writes, so a
 * message id cannot be a way around the thread's own lifetime guard.
 */
export function loadFileCommentMessage(id: string): FileCommentMessage | null {
  const row = openDb()
    .prepare(`SELECT * FROM file_comment_messages WHERE id = ?`)
    .get(id) as unknown as FileCommentMessageRow | undefined;
  return row ? rowToFileCommentMessage(row) : null;
}

export class FileCommentStoreError extends Error {}

/**
 * Edit a comment body. The ONLY way any comment body is edited - phase 2's
 * drafts-from-the-first-keystroke and phase 3's edit-unsent are both this function.
 *
 * **It refuses a delivered message AND one whose thread is merely outstanding**, and both
 * halves are needed because they are two different moments. Submitting only enqueues a
 * turn, so a comment's bytes sit in `pending_turns.text` while its thread is `sending` and
 * before `delivered_at` exists. Refusing on `delivered_at` alone would leave that window
 * editable, and an edit inside it changes the dashboard's copy of a comment already
 * committed to the outbox - the exact divergence the rule exists to prevent.
 *
 * The outstanding statuses are read from the same exported tuple the partial unique index
 * is built from, never respelled here.
 */
export function updateFileCommentMessageBody(
  id: string,
  body: string,
  now: number,
): FileCommentMessage | null {
  const d = openDb();
  const row = d
    .prepare(
      `SELECT m.*, t.status AS thread_status FROM file_comment_messages m
         JOIN file_comment_threads t ON t.id = m.thread_id
        WHERE m.id = ?`,
    )
    .get(id) as unknown as (FileCommentMessageRow & { thread_status: string }) | undefined;
  if (!row) return null;
  // An agent's reply is a RECORD, not a draft, and nothing edits it - not this route, not
  // phase 4's own tool. The two refusals below are both about the SEND window, and an agent
  // reply is on the wrong side of it for either to fire: it arrives undelivered (nobody sends
  // it anywhere) and it moves its thread to `answered`, which is not outstanding. So without
  // this check any caller holding a message id could rewrite what the agent said, which is
  // the same forgery `AppendFileCommentMessageSchema` refuses at creation - a reply the UI
  // renders as the agent's answer, written by somebody else - only worse, because it destroys
  // a real answer instead of inventing one beside it.
  if (row.author !== "human") {
    throw new FileCommentStoreError("an agent's reply is a record and cannot be edited");
  }
  if (row.delivered_at !== null) {
    throw new FileCommentStoreError("a message the agent has already been sent cannot be edited");
  }
  if ((OUTSTANDING_THREAD_STATUSES as readonly string[]).includes(row.thread_status)) {
    throw new FileCommentStoreError(
      "this comment is already committed to the outbox and cannot be edited",
    );
  }
  d.prepare(`UPDATE file_comment_messages SET body = ?, updated_at = ? WHERE id = ?`).run(
    body,
    now,
    id,
  );
  touchFileCommentThread(row.thread_id, now);
  const updated = d
    .prepare(`SELECT * FROM file_comment_messages WHERE id = ?`)
    .get(id) as unknown as FileCommentMessageRow | undefined;
  return updated ? rowToFileCommentMessage(updated) : null;
}

/**
 * Place a thread at the TAIL of its session's queue, setting `queued` and allocating
 * `queue_seq` in one call.
 *
 * **It is the only way a thread enters the queue, first time or not.** Three callers need
 * exactly this - phase 2 submitting a `draft`, a human follow-up on an `answered` or
 * `unanswered` thread, and phase 3 requeueing a thread whose turn resolved with undelivered
 * human messages left - and declaring it once is what stops the second and third being
 * improvised out of the generic status route, which cannot allocate a position at all.
 *
 * **A fresh tail number every time; the prior `queue_seq` is discarded, never reused.**
 * Reusing it would put a follow-up back in the original comment's old position, ahead of
 * comments queued in between, and "re-enters the queue at the end" is the contract.
 *
 * The source-status guard lives on the OPERATION rather than at each of its three callers,
 * and the route is exposed, so it has to hold against a caller that is not one of them. See
 * `REQUEUEABLE_THREAD_STATUSES` for why it is an allow-list and not "anything not
 * outstanding".
 *
 * Modelled on `createPendingTurn`: the allocating SELECT and the UPDATE are one
 * `BEGIN IMMEDIATE`, the house style every transaction in this file follows.
 */
export function queueFileCommentThread(threadId: string, now: number): FileCommentThread | null {
  return inTransaction(() => queueFileCommentThreadRow(threadId, now));
}

/**
 * `queueFileCommentThread`'s body, WITHOUT the transaction.
 *
 * Split out for exactly one caller: `recordAgentFileCommentReply`, which has to release a
 * thread and requeue it in the SAME transaction as the reply that justifies both.
 * `inTransaction` issues `BEGIN IMMEDIATE`, which SQLite refuses inside an open transaction,
 * so composing the exported form would throw rather than nest. Splitting the body is what
 * keeps the tail-allocation and the source-status allow-list to one implementation instead
 * of a second, subtly different copy inside the reply path.
 */
function queueFileCommentThreadRow(threadId: string, now: number): FileCommentThread | null {
  const d = openDb();
  const row = d
    .prepare(`SELECT session_id, status FROM file_comment_threads WHERE id = ?`)
    .get(threadId) as { session_id?: string; status?: string } | undefined;
  if (!row?.session_id) return null;
  const status = readThreadStatus(row.status ?? "");
  if (!(REQUEUEABLE_THREAD_STATUSES as readonly string[]).includes(status)) {
    throw new FileCommentStoreError(`a ${status} comment cannot be queued`);
  }
  const seq = d
    .prepare(
      `SELECT COALESCE(MAX(queue_seq), -1) + 1 AS seq FROM file_comment_threads
         WHERE session_id = ?`,
    )
    .get(row.session_id) as unknown as { seq: number };
  d.prepare(
    `UPDATE file_comment_threads
        SET status = 'queued', queue_seq = ?, updated_at = ?
      WHERE id = ?`,
  ).run(seq.seq, now, threadId);
  return loadFileCommentThread(threadId);
}

/**
 * Rewrite a session's queue order from an explicit list of thread ids.
 *
 * **Two passes with a scratch offset**, exactly as `reorderQueueItems` does for
 * `foreman_queue_items`: the list is written once far above every live value and once back
 * down, so it never passes through an ambiguous order for anything reading mid-transaction.
 * That two-pass shape is also why this table carries no UNIQUE index on
 * `(session_id, queue_seq)` - the first pass legitimately holds values a unique constraint
 * would refuse.
 *
 * Ids that do not belong to this session, or that are not queueable, are ignored rather
 * than refused: a reorder is a drag in a list that may have moved under the operator, and
 * dropping the whole gesture because one row was answered in the meantime is worse than
 * ordering the rows that are still there.
 */
export function reorderFileCommentQueue(
  sessionId: string,
  orderedIds: readonly string[],
  now: number,
): FileCommentThread[] {
  return inTransaction(() => {
    const d = openDb();
    const live = d
      .prepare(
        `SELECT id, status FROM file_comment_threads
          WHERE session_id = ? AND queue_seq IS NOT NULL
          ORDER BY queue_seq`,
      )
      .all(sessionId) as unknown as { id: string; status: string }[];
    const eligible = new Set(live.map((r) => r.id));
    // DEDUPED, first occurrence winning. A drag list is assembled by a browser and arrives
    // over HTTP, so `[a, a, b]` is a reachable body - and writing `a` twice would advance the
    // running index twice, leaving `a` at 1 and `b` at 2 with position 0 unfilled. The
    // consecutive-order contract this function promises is what a later phase reads to find
    // the head of the review, so a hole is not cosmetic.
    const ordered = [...new Set(orderedIds.filter((id) => eligible.has(id)))];
    // Anything the caller did not name keeps its relative order behind the named ones, so a
    // partial list is a promotion rather than a silent truncation of the queue.
    const rest = live
      .map((r) => r.id)
      .filter((id) => !ordered.includes(id));
    const final = [...ordered, ...rest];
    const scratch = 1_000_000;
    const setSeq = d.prepare(
      `UPDATE file_comment_threads SET queue_seq = ?, updated_at = ? WHERE id = ?`,
    );
    final.forEach((id, index) => setSeq.run(scratch + index, now, id));
    final.forEach((id, index) => setSeq.run(index, now, id));
    return loadFileCommentThreadsForSession(sessionId);
  });
}

/**
 * Move a thread to `sending` and record the correlation in `delivery_id`. Phase 3's write
 * at SUBMIT time.
 *
 * It deliberately does NOT stamp `delivered_at`: `pendingTurns.submit()` only enqueues a
 * turn, so from here the thread is outstanding but not yet delivered, and the bytes can
 * still be recalled, dropped, or turned `uncertain` by a restart.
 *
 * **It is also the re-point.** Valid from `queued` for a first send and from `sending` when
 * an `uncertain` delivery is being retried and the correlation is being replaced. It
 * refuses every other status. The single-flight index is unaffected by the retry case
 * (`sending` is outstanding both before and after), and re-pointing through this function
 * rather than a second writer is what keeps `delivery_id` to one declared writer.
 *
 * This is also where the partial unique index bites, which is the point: the index refuses
 * a second outstanding row for the session rather than trusting phase 3's bookkeeping.
 *
 * It writes NO anchor column, deliberately. The phase plan sketched a `deliveryRevision`
 * argument here; taking one would make this a second writer of `revision`, whose single
 * declared writer is `updateFileCommentThreadAnchor`. It is also unnecessary: the
 * re-anchor pass runs over every unsent comment immediately BEFORE each send, so the
 * anchor's revision is already current by the time this is called, and a second write would
 * only be able to disagree with it.
 */
export function beginFileCommentDelivery(
  threadId: string,
  deliveryId: string,
  now: number,
): FileCommentThread | null {
  const d = openDb();
  const row = d
    .prepare(`SELECT status FROM file_comment_threads WHERE id = ?`)
    .get(threadId) as { status?: string } | undefined;
  if (!row?.status) return null;
  const status = readThreadStatus(row.status);
  if (status !== "queued" && status !== "sending") {
    throw new FileCommentStoreError(`a ${status} comment cannot be delivered`);
  }
  // `sent_at` records the FIRST send, so an uncertain-delivery retry re-points the
  // correlation without rewriting when the comment went out.
  d.prepare(
    `UPDATE file_comment_threads
        SET status = 'sending', delivery_id = ?, sent_at = COALESCE(sent_at, ?), updated_at = ?
      WHERE id = ?`,
  ).run(deliveryId, now, now, threadId);
  return loadFileCommentThread(threadId);
}

/**
 * Stamp `delivered_at` on a message and complete the transition `sending` -> `awaiting`.
 *
 * Phase 3 calls this from the CONFIRMED-delivery signal - the one the two sites that retire
 * a claimed pending turn already raise - and never at submit. Stamping at submit would mark
 * a comment delivered while it was still queued in the outbox, and `delivered_at` is what
 * freezes the body and what stops the same message being sent twice.
 */
export function markFileCommentMessageDelivered(id: string, at: number): FileCommentThread | null {
  return inTransaction(() => {
    const d = openDb();
    const row = d
      .prepare(`SELECT thread_id FROM file_comment_messages WHERE id = ?`)
      .get(id) as { thread_id?: string } | undefined;
    if (!row?.thread_id) return null;
    d.prepare(
      `UPDATE file_comment_messages SET delivered_at = ?, updated_at = ?
        WHERE id = ? AND delivered_at IS NULL`,
    ).run(at, at, id);
    d.prepare(
      `UPDATE file_comment_threads SET status = 'awaiting', updated_at = ?
        WHERE id = ? AND status = 'sending'`,
    ).run(at, row.thread_id);
    touchFileCommentThread(row.thread_id, at);
    return loadFileCommentThread(row.thread_id);
  });
}

/**
 * Put a `sending` thread back in the queue because its outbox row went away UNDELIVERED.
 *
 * `recallPendingTurn` and `dropQueuedPendingTurns` both remove rows that never reached the
 * agent, so a row's absence is not proof of delivery - which is why delivery is stamped from
 * the confirmed-delivery signal and never from here. This is the other side of that rule: the
 * signal did not fire, the row is gone, so the comment did not go.
 *
 * **It keeps `queue_seq`, and that is the whole difference from `queueFileCommentThread`.**
 * That operation refuses an outstanding thread and allocates a fresh TAIL position; neither
 * is right for a recall. A recalled comment did not lose its place in the review, and pushing
 * it behind everything queued since would silently reorder a review the operator arranged.
 *
 * `delivery_id` clears, `sent_at` is kept as the record that a send was attempted, and
 * `delivered_at` on the message is untouched - it was never stamped, which is what makes the
 * comment editable again.
 *
 * Refuses anything but `sending`: an `awaiting` thread's bytes provably reached the agent.
 */
export function returnFileCommentDeliveryToQueue(
  threadId: string,
  now: number,
): FileCommentThread | null {
  const d = openDb();
  const changed = d
    .prepare(
      `UPDATE file_comment_threads
          SET status = 'queued', delivery_id = NULL, updated_at = ?
        WHERE id = ? AND status = 'sending'`,
    )
    .run(now, threadId);
  if (!Number(changed.changes)) return null;
  return loadFileCommentThread(threadId);
}

/**
 * The durable half of the re-anchor pass, and the ONLY writer of `start_line`, `end_line`,
 * `revision` and `outdated` after creation.
 *
 * `reanchor()` is pure and returns only an outcome, so without this a thread that moved
 * would be recomputed from its original anchor on every send and `revision` could never
 * leave the value creation gave it.
 *
 * **It changes no status.** `outdated` is a flag beside the status, and whether to hold a
 * comment at the head of the queue is phase 3's decision, not this function's.
 */
export function updateFileCommentThreadAnchor(
  threadId: string,
  patch: { startLine?: number; endLine?: number; revision?: string | null; outdated: boolean },
  now: number,
): FileCommentThread | null {
  const d = openDb();
  const row = d
    .prepare(`SELECT id FROM file_comment_threads WHERE id = ?`)
    .get(threadId) as { id?: string } | undefined;
  if (!row?.id) return null;
  d.prepare(
    `UPDATE file_comment_threads
        SET start_line = COALESCE(?, start_line),
            end_line = COALESCE(?, end_line),
            revision = CASE WHEN ? = 1 THEN ? ELSE revision END,
            outdated = ?,
            updated_at = ?
      WHERE id = ?`,
  ).run(
    patch.startLine ?? null,
    patch.endLine ?? null,
    // `revision` is nullable, so "not supplied" and "supplied as null" cannot be told apart
    // by COALESCE. The explicit flag is what keeps an outdated outcome - which must NOT
    // advance the column - from being indistinguishable from clearing it.
    patch.revision === undefined ? 0 : 1,
    patch.revision ?? null,
    patch.outdated ? 1 : 0,
    now,
    threadId,
  );
  return loadFileCommentThread(threadId);
}

/**
 * The agent's "I handled this". Stamps `addressed_at` and **changes no status**.
 *
 * `addressed` is deliberately not a status - only a person closes a thread - so it cannot
 * ride the status route, which would have to move the thread somewhere in order to write a
 * timestamp, and that is exactly how an agent's suggestion becomes a closure. Phase 4's
 * reply route calls this in the same transaction as its reply insert, so a thread is never
 * seen as addressed by a reply that failed to persist.
 */
export function markFileCommentThreadAddressed(
  threadId: string,
  at: number,
): FileCommentThread | null {
  const d = openDb();
  const changed = d
    .prepare(`UPDATE file_comment_threads SET addressed_at = ?, updated_at = ? WHERE id = ?`)
    .run(at, at, threadId);
  if (!Number(changed.changes)) return null;
  return loadFileCommentThread(threadId);
}

/**
 * Stamp `read_at` on a thread's unread AGENT messages. What clears the Files tab's pip,
 * which counts agent-authored messages where it is NULL.
 *
 * A column rather than browser state for the same reason drafts are: the integrated tab and
 * the extracted Files window are two live workspaces that converge only through the daemon,
 * so a badge kept in one of them is wrong in the other.
 */
export function markFileCommentMessagesRead(threadId: string, at: number): FileCommentThread | null {
  const d = openDb();
  const exists = d
    .prepare(`SELECT id FROM file_comment_threads WHERE id = ?`)
    .get(threadId) as { id?: string } | undefined;
  if (!exists?.id) return null;
  d.prepare(
    `UPDATE file_comment_messages SET read_at = ?, updated_at = ?
      WHERE thread_id = ? AND author = 'agent' AND read_at IS NULL`,
  ).run(at, at, threadId);
  touchFileCommentThread(threadId, at);
  return loadFileCommentThread(threadId);
}

/**
 * Set a thread's status. Phase 2's resolve control is what posts to this; `addressed` never
 * does, and neither does phase 4.
 *
 * Terminal statuses drop the thread out of the queue (`queue_seq` to NULL) because there is
 * no longer a position for it to hold; a re-open through this route therefore requeues
 * through `queueFileCommentThread` like anything else, which is the deliberate two-step.
 */
export function setFileCommentThreadStatus(
  threadId: string,
  status: FileCommentThreadStatus,
  now: number,
): FileCommentThread | null {
  const d = openDb();
  const exists = d
    .prepare(`SELECT id FROM file_comment_threads WHERE id = ?`)
    .get(threadId) as { id?: string } | undefined;
  if (!exists?.id) return null;
  // A queue position is meaningful only while the thread holds one. Clearing it here is what
  // keeps a withdrawn thread from sitting in the order as a `draft`, and a closed one from
  // leaving a permanent hole in it.
  const keepsPosition = holdsQueuePosition(status);
  // `delivery_id` names the `pending_turns` row a comment is correlated to, and it is only
  // meaningful while the comment is outstanding. A thread that has left that set - answered
  // by the agent, timed out to `unanswered`, resolved by a person - is correlated to nothing,
  // and a stale correlation is worse than none: `outstandingDelivery` matches on it, so a
  // recycled turn id would let an unrelated retry lift a pause about a comment that is no
  // longer in flight. `beginFileCommentDelivery` is still the only writer that SETS it.
  const outstanding = isOutstandingThreadStatus(status);
  d.prepare(
    `UPDATE file_comment_threads
        SET status = ?,
            queue_seq = CASE WHEN ? = 1 THEN queue_seq ELSE NULL END,
            delivery_id = CASE WHEN ? = 1 THEN delivery_id ELSE NULL END,
            answered_at = CASE WHEN ? = 'answered' THEN COALESCE(answered_at, ?) ELSE answered_at END,
            resolved_at = CASE WHEN ? = 'resolved' THEN ? ELSE NULL END,
            updated_at = ?
      WHERE id = ?`,
  ).run(
    status,
    keepsPosition ? 1 : 0,
    outstanding ? 1 : 0,
    status,
    now,
    status,
    now,
    now,
    threadId,
  );
  return loadFileCommentThread(threadId);
}

/**
 * Which of a thread's human messages the CURRENT delivery carried, as the ordinal the
 * payload printed - or null when nothing on this thread has been delivered.
 *
 * The greatest `delivered_at` rather than the last message: a thread can be delivered more
 * than once (it times out, a person follows up, it goes round again), and the turn being
 * answered is the most recent one that actually reached the agent. Derived from the message
 * list exactly as `renderFileCommentPayload` derives what it prints, so no column stores it
 * and the two cannot disagree.
 *
 * Read from a thread hydrated WITHOUT the message cap: the ordinal counts every human
 * message, so a capped read past fifty replies would compute a number the payload never
 * printed.
 */
function deliveredOrdinal(thread: FileCommentThread): number | null {
  let ordinal = 0;
  let best: { ordinal: number; at: number } | null = null;
  for (const message of thread.messages) {
    if (message.author !== "human") continue;
    ordinal += 1;
    if (message.deliveredAt === null) continue;
    // `>=`, so a tie goes to the LATER message. Two deliveries of one thread can share a
    // millisecond - a timeout, a follow-up, and its send all inside one tick is ordinary on a
    // fast machine, and `Date.now()` cannot separate them. Messages arrive here in creation
    // order, so among equal stamps the greatest ordinal is the most recent delivery; strict
    // `>` handed a tie to the FIRST one and released the queue on a reply that answered an
    // earlier delivery. Node 26 CI hit exactly that.
    if (!best || message.deliveredAt >= best.at) best = { ordinal, at: message.deliveredAt };
  }
  return best?.ordinal ?? null;
}

export interface AgentFileCommentReply {
  thread: FileCommentThread;
  message: FileCommentMessage;
  /**
   * The reply answered the delivery that is outstanding, so the turn was released.
   *
   * False is an ordinary outcome, not a failure: a late reply, and a reply whose citation
   * carried no ordinal (what the transcript fallback recovers), both persist and release
   * nothing.
   */
  released: boolean;
  /** The released thread went straight back to the queue's tail, owing another turn. */
  requeued: boolean;
}

/**
 * The agent's answer to one delivered comment: persisted, and - only when it answers the
 * delivery that is actually outstanding - the turn released with it.
 *
 * **One transaction, and the insert is the only unconditional part of it.** A reply is real
 * content the agent produced, so it is stored whatever else is true; dropping a late one
 * would lose work. Everything after it is conditional, and TWO INDEPENDENT QUESTIONS decide
 * it - collapsing them is how this deadlocked once already:
 *
 * 1. *Does this reply answer the outstanding delivery?* decides whether the turn is
 *    released. The cited ordinal must name the message the current delivery carried, and
 *    the thread must still be outstanding. Nothing else qualifies: a reply naming an earlier
 *    delivery of a thread that is outstanding AGAIN would otherwise mark the follow-up's
 *    delivery answered and release the next comment having answered nothing.
 * 2. *Does the thread still owe another turn?* decides only where it goes afterwards, and is
 *    asked ONLY once the first has already released it.
 *
 * **Releasing first is what makes the requeue legal.** `queueFileCommentThreadRow` refuses
 * an outstanding thread, so leaving a thread `awaiting` because it has a follow-up on it
 * would wedge the whole review: `awaiting` is in the partial unique index's WHERE clause, so
 * no later comment could ever be delivered, behind a comment that had in fact been answered.
 * `answered` is in `REQUEUEABLE_THREAD_STATUSES`, so the two-step needs no exception.
 *
 * `addressed` is stamped through `markFileCommentThreadAddressed` and never through the
 * status route: it is a suggestion, not a closure, and it must be writable without moving
 * the thread anywhere.
 */
export function recordAgentFileCommentReply(input: {
  messageId: string;
  threadId: string;
  sessionId: string;
  body: string;
  /** The delivery ordinal the reply cited, or null when it cited a bare handle. */
  ordinal: number | null;
  addressed: boolean;
  now: number;
}): AgentFileCommentReply | null {
  return inTransaction(() => {
    // Read BEFORE the insert, uncapped. The insert is agent-authored so it moves no human
    // ordinal, but the status and the delivery stamps are what the two questions turn on and
    // they must be the ones that were true when the reply arrived.
    const before = loadFileCommentThreadWithFullHistory(input.threadId);
    if (!before) return null;
    const message = appendFileCommentMessage({
      id: input.messageId,
      threadId: input.threadId,
      author: "agent",
      sessionId: input.sessionId,
      body: input.body,
      now: input.now,
    });
    if (!message) return null;
    if (input.addressed) markFileCommentThreadAddressed(input.threadId, input.now);

    // `awaiting` specifically, not "outstanding". A `sending` thread's current delivery has
    // not been CONFIRMED, so its message carries no `delivered_at` and the greatest one names
    // an EARLIER delivery - releasing on that would mark the thread answered, and clear the
    // correlation, while its turn is genuinely live in `pending_turns`. `awaiting` is exactly
    // "the outstanding delivery is confirmed", which is what the ordinal can speak about.
    const released =
      input.ordinal !== null
      && before.status === "awaiting"
      && input.ordinal === deliveredOrdinal(before);
    let requeued = false;
    if (released) {
      setFileCommentThreadStatus(input.threadId, "answered", input.now);
      // A person replied while the comment was out. The turn is over, so the follow-up is
      // owed a turn of its own: back to the TAIL, never its old position, because "at the
      // end" is the contract and a reused number would send it ahead of everything queued
      // since.
      if (before.messages.some((m) => m.author === "human" && m.deliveredAt === null)) {
        queueFileCommentThreadRow(input.threadId, input.now);
        requeued = true;
      }
    }
    const thread = loadFileCommentThread(input.threadId);
    return thread ? { thread, message, released, requeued } : null;
  });
}

export function deleteFileCommentThread(threadId: string): boolean {
  return inTransaction(() => {
    const d = openDb();
    d.prepare(`DELETE FROM file_comment_messages WHERE thread_id = ?`).run(threadId);
    const r = d.prepare(`DELETE FROM file_comment_threads WHERE id = ?`).run(threadId);
    return Number(r.changes) > 0;
  });
}

/**
 * Settle every thread a removed session owned to `orphaned`, by UPDATE.
 *
 * **Not a DELETE, and never keyed on `state === 'exited'`** - the standing rule for durable
 * cleanup in this repository, and why there is no second eviction path here. A session that
 * is merely idle, disconnected, or restarting keeps every thread it owns. Returns the ids
 * that MOVED, so the caller emits exactly the frames a browser needs and no more.
 */
export function orphanFileCommentThreadsForSession(sessionId: string, now: number): string[] {
  return inTransaction(() => {
    const d = openDb();
    const rows = d
      .prepare(`SELECT id FROM file_comment_threads WHERE session_id = ? AND status <> 'orphaned'`)
      .all(sessionId) as unknown as { id: string }[];
    if (!rows.length) return [];
    d.prepare(
      `UPDATE file_comment_threads
          SET status = 'orphaned', queue_seq = NULL, updated_at = ?
        WHERE session_id = ? AND status <> 'orphaned'`,
    ).run(now, sessionId);
    // The review's run state goes with them: there is nothing left to walk through, and a
    // row left `running` would resume a review for a session that no longer exists.
    d.prepare(`DELETE FROM file_comment_reviews WHERE session_id = ?`).run(sessionId);
    return rows.map((r) => r.id);
  });
}

/**
 * Finally delete settled threads whose session key is gone.
 *
 * The same shape and the same safety property as `pruneSessionGoals`: BOTH conditions are
 * load-bearing, and the live-key one is the safety property - a thread whose session is
 * still here is never touched no matter how old it is. Only TERMINAL rows are eligible, so
 * a queued comment can never be pruned out from under a review.
 *
 * An empty `liveSessionIds` deletes nothing, for `pruneSessionGoals`' reason.
 */
export function pruneFileCommentThreads(
  liveSessionIds: Iterable<string>,
  olderThan: number,
): number {
  const keys = [...new Set(liveSessionIds)];
  if (!keys.length) return 0;
  return inTransaction(() => {
    const d = openDb();
    const placeholders = keys.map(() => "?").join(",");
    const doomed = d
      .prepare(
        `SELECT id FROM file_comment_threads
          WHERE status IN ('resolved', 'orphaned') AND updated_at < ?
            AND session_id NOT IN (${placeholders})`,
      )
      .all(olderThan, ...keys) as unknown as { id: string }[];
    if (!doomed.length) return 0;
    const ids = doomed.map((r) => r.id);
    const idHoles = ids.map(() => "?").join(",");
    d.prepare(`DELETE FROM file_comment_messages WHERE thread_id IN (${idHoles})`).run(...ids);
    d.prepare(`DELETE FROM file_comment_threads WHERE id IN (${idHoles})`).run(...ids);
    return ids.length;
  });
}

// ---- the walkthrough's run state (phase 3 is its only writer) ----

function rowToFileCommentReview(row: FileCommentReviewRow): FileCommentReview {
  return {
    sessionId: row.session_id,
    state: (["idle", "running", "paused"] as readonly string[]).includes(row.state)
      ? (row.state as FileCommentReviewState)
      : "idle",
    pauseReason: row.pause_reason,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
  };
}

/**
 * A session's review state. An absent row reads as `idle` rather than null: "never started"
 * is a real answer the walkthrough and the toolbar both need, and making every caller
 * handle an absence would invite each of them to pick its own default.
 */
export function loadFileCommentReview(sessionId: string): FileCommentReview {
  const row = openDb()
    .prepare(`SELECT * FROM file_comment_reviews WHERE session_id = ?`)
    .get(sessionId) as unknown as FileCommentReviewRow | undefined;
  return row
    ? rowToFileCommentReview(row)
    : { sessionId, state: "idle", pauseReason: null, startedAt: null, updatedAt: 0 };
}

/**
 * Every session's review state, for the registry's boot-time projection.
 *
 * Bounded by `file_comment_reviews`, which holds at most one row per session and is DELETED
 * outright when a session's threads are orphaned - so it is bounded by live sessions in the
 * strictest of the two senses the thread collection uses.
 */
export function loadFileCommentReviews(): FileCommentReview[] {
  const rows = openDb()
    .prepare(`SELECT * FROM file_comment_reviews`)
    .all() as unknown as FileCommentReviewRow[];
  return rows.map(rowToFileCommentReview);
}

export function setFileCommentReviewState(
  sessionId: string,
  state: FileCommentReviewState,
  pauseReason: string | null,
  now: number,
): FileCommentReview {
  openDb()
    .prepare(
      `INSERT INTO file_comment_reviews (session_id, state, pause_reason, started_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         state = excluded.state,
         pause_reason = excluded.pause_reason,
         -- The first start is what started_at records; a pause and resume do not restart
         -- the review, so it is kept rather than rewritten. Returning to idle ends it: the
         -- review ran dry, and the next comment sent starts a new one numbered from 1.
         started_at = CASE
           WHEN excluded.state = 'idle' THEN NULL
           ELSE COALESCE(file_comment_reviews.started_at, excluded.started_at)
         END,
         updated_at = excluded.updated_at`,
    )
    .run(sessionId, state, pauseReason, state === "running" ? now : null, now);
  return loadFileCommentReview(sessionId);
}


// CodeRabbit extends the adoption row, so it cannot discover PRs or outlive deletion of
// its owner. Retain at most 2,000 root identities and 10,000 conversation/episode receipts
// per PR; exceeding either holds observation/delivery instead of evicting replay protection.
const codeRabbitProcessId = randomUUID();
export function readCodeRabbit(prKey: string, db = openDb()): CodeRabbitRecord | null {
  const row = db.prepare("SELECT code_rabbit_state FROM inspector_prs WHERE key = ?").get(prKey) as { code_rabbit_state: string | null } | undefined;
  try {
    const parsed = CodeRabbitRecordSchema.safeParse(JSON.parse(row?.code_rabbit_state ?? "null"));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

function writeCodeRabbit(prKey: string, record: CodeRabbitRecord): void {
  openDb().prepare("UPDATE inspector_prs SET code_rabbit_state = ? WHERE key = ?")
    .run(JSON.stringify(CodeRabbitRecordSchema.parse(record)), prKey);
}

export function recordCodeRabbit(prKey: string, input: {
  headSha: string; state: "OPEN" | "CLOSED" | "MERGED"; draft: boolean;
  findings: Omit<CodeRabbitFinding, "generation">[];
}, now = Date.now()): void {
  const previous = readCodeRabbit(prKey);
  // Corrupt history is unknown, never a fresh empty receipt ledger.
  if (!previous && openDb().prepare("SELECT code_rabbit_state FROM inspector_prs WHERE key = ?").get(prKey)?.code_rabbit_state != null) return;
  const findings = new Map((previous?.findings ?? []).map((f) => [f.id, { ...f, present: false }]));
  for (const finding of input.findings) {
    const old = findings.get(finding.id);
    const changed = !finding.resolved && (!old || old.resolved || old.identity !== finding.identity);
    findings.set(finding.id, { ...finding, present: true, generation: (old?.generation ?? 0) + Number(changed) });
  }
  if (findings.size > 2000) { failCodeRabbit(prKey, "CodeRabbit root history limit reached", now); return; }
  writeCodeRabbit(prKey, {
    version: 1, observationId: randomUUID(), processId: codeRabbitProcessId,
    observedAt: now, headSha: input.headSha, state: input.state, draft: input.draft,
    error: null, findings: [...findings.values()], receipts: previous?.receipts ?? [],
  });
}

export function failCodeRabbit(prKey: string, error: string, now = Date.now()): void {
  const previous = readCodeRabbit(prKey);
  if (!previous && openDb().prepare("SELECT code_rabbit_state FROM inspector_prs WHERE key = ?").get(prKey)?.code_rabbit_state != null) return;
  writeCodeRabbit(prKey, {
    version: 1, observationId: randomUUID(), processId: "", observedAt: now,
    headSha: "", state: "OPEN", draft: true, findings: [], receipts: [],
    ...previous, error: error.slice(0, 400),
  });
}

export function codeRabbitSummary(prKey: string, owner?: { noteKey: string; episodeKey: string }, now = Date.now(), freshnessMs = Math.max(1_000, 3 * Number(envVar("INSPECTOR_POLL_MS") ?? 90_000))): CodeRabbitSummary {
  const record = readCodeRabbit(prKey);
  const threads = record?.findings.filter((f) => f.present && !f.resolved) ?? [];
  const fresh = !!record && record.processId === codeRabbitProcessId && !record.error
    && record.observedAt <= now && now - record.observedAt <= freshnessMs;
  const receipts = record?.receipts.filter((r) => r.noteKey === owner?.noteKey && r.episodeKey === owner?.episodeKey) ?? [];
  const pending = threads.filter((f) => !receipts.some((r) => r.threadId === f.id && r.generation === f.generation)).length;
  const uncertain = receipts.some((r) => r.outcome === "uncertain" && threads.some((f) => f.id === r.threadId && f.generation === r.generation));
  return {
    status: record?.error ? "error" : fresh ? "complete" : "unknown",
    observationId: record?.observationId ?? null, headSha: record?.headSha || null,
    observedAt: record?.headSha ? record.observedAt : null,
    freshUntil: fresh ? record!.observedAt + freshnessMs : null,
    unresolved: record?.headSha ? threads.length : null, error: record?.error ?? null,
    threads: threads.slice(0, 12).map(({ id, url, path }) => ({ id, url, path })),
    pending: fresh && owner && record?.state === "OPEN" && !record.draft ? pending : 0,
    delivery: uncertain ? "Delivery uncertain; manual messaging remains available"
      : !fresh ? "Waiting for a complete fresh observation"
      : record?.state !== "OPEN" || record.draft ? "PR is closed or draft"
      : !threads.length ? "No unresolved CodeRabbit findings"
      : !owner ? "Waiting for an eligible owning session"
      : pending ? "Waiting for an eligible session" : "Feedback delivered",
  };
}

export function claimCodeRabbit(prKey: string, owner: { noteKey: string; episodeKey: string }, observationId: string, now = Date.now()): string | null {
  // All reads and the compare-and-set run synchronously in the sole daemon writer.
  const record = readCodeRabbit(prKey);
  if (!record || record.observationId !== observationId || codeRabbitSummary(prKey, owner, now).pending === 0) return null;
  const pending = record.findings.filter((f) => f.present && !f.resolved && !record.receipts.some((r) =>
    r.noteKey === owner.noteKey && r.episodeKey === owner.episodeKey && r.threadId === f.id && r.generation === f.generation));
  if (!pending.length) return null;
  const claimId = randomUUID();
  const previous = JSON.stringify(record);
  record.receipts = record.receipts.filter((r) => !(r.noteKey === owner.noteKey && r.episodeKey === owner.episodeKey && pending.some((f) => f.id === r.threadId)));
  for (const f of pending) record.receipts.push({ ...owner, threadId: f.id, generation: f.generation, observationId, headSha: record.headSha, claimId, at: now, outcome: "uncertain" });
  if (record.receipts.length > 10000) return null;
  const result = openDb().prepare("UPDATE inspector_prs SET code_rabbit_state = ? WHERE key = ? AND code_rabbit_state = ?")
    .run(JSON.stringify(CodeRabbitRecordSchema.parse(record)), prKey, previous);
  return result.changes === 1 ? claimId : null;
}

export function finishCodeRabbit(prKey: string, claimId: string, outcome: "delivered" | "refused"): void {
  const record = readCodeRabbit(prKey);
  if (!record) return;
  if (outcome === "refused") record.receipts = record.receipts.filter((r) => r.claimId !== claimId);
  else for (const receipt of record.receipts) if (receipt.claimId === claimId) receipt.outcome = "delivered";
  writeCodeRabbit(prKey, record);
}
