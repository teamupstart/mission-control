import { createHash } from "node:crypto";
import {
  followUpTitle,
  replyRefusal,
  replyTarget,
  briefLines,
  reportAgeText,
  reportAuthorLabel,
  type ReplyTarget,
  type ReportAuthor,
} from "@shared/reports.ts";
import { STORED_AUTHOR_NAME_FALLBACK } from "@shared/display-name.ts";
import { FOCUSED_INBOX_FLAG_ID, INBOX_TITLE_BAR_FLAG_ID, REPLY_BRIEFS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { PendingTurn } from "@shared/types.ts";
import { VOICE_FLAG, type VoiceConfig } from "@shared/voice.ts";
import { ANNOUNCEMENT_FRESH_MS, announcementKey, VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
import type { HeldLine } from "@shared/voice-call-holds.ts";
import {
  DIRECT_ANSWER_FALLBACK,
  directAnswerLine,
  longAnswerLevel,
  spokenAnswerLine,
  SPOKEN_REPLY_ANSWER_CHARS,
  SPOKEN_REPLY_TAKEAWAY_CHARS,
  type LongAnswerLevel,
  type SpokenAnswerLevel,
} from "@shared/voice-direct-answers.ts";
import {
  isVerifiedReplyConversationKey,
  replyBatchSnapshotToken,
  voiceReplyGroupKey,
} from "@shared/inbox/reply-groups.ts";
import { conversationsShareContinuity } from "@shared/inbox/report-pairs.ts";
import {
  boundedReplyText,
  longestSuppliedVersion,
  MAX_REPLY_DELIVERY_FAILURES,
  NO_SPOKEN_VERSION,
  REPLY_DAY_MS,
  REPLY_DELIVERY_REASONS,
  REPLY_IN_CONVERSATION,
  REPLY_IN_INBOX,
  REPLY_MORE_IN_INBOX,
  VOICE_REPLY_READ_BATCH_LIMIT,
  replyComplete,
  replyPlaybackVersion,
  replyTitle,
  VOICE_INBOX_REPLIES_FLAG,
  type ReplyDeliveryReason,
  type ReplyDiagnosticOutcome,
  type ReplyFilingMode,
  type ReplyHandledBy,
  type ReplyMute,
  type ReplySpokenVersion,
  type VoiceReplyItem,
  type VoiceReplyReadBatchRequest,
} from "@shared/voice-replies.ts";
import type { VoiceSpeechJob } from "@shared/voice-speech.ts";
import { openDb } from "./db.ts";
import { featureEnabled, onFeatureFlagsChanged } from "./feature-flags/index.ts";
import { FollowUps, type FollowUpOwner, type FollowUpRun, type FollowUpStanding, type FollowUpTaskPort } from "./follow-ups.ts";
import { harnessFor } from "./harness/index.ts";
import { configuredAgentEnvNames } from "./agent-environment.ts";
import { resolveSessionReplyProvider } from "./harness/reply-provider.ts";
import { geminiTransportChoice } from "./llm/config.ts";
import type { LlmRunnerId } from "@shared/llm.ts";
import type { Registry } from "./registry.ts";
import {
  listVisibleVerifiedReportsForRequest,
  briefOf,
  sessionReportAuthor,
  storedBrief,
  type PairReplyInspection,
  type ResolvedReportRequest,
  type SubmitOperatorTurn,
} from "./reports.ts";
import { getUiConfig, onUiConfigChanged } from "./ui-config.ts";
import { unref } from "./util/timers.ts";
import { resolveSpeaker } from "./voice/announcements.ts";
import { heldRenderFingerprint, type CallHoldQueue, type HeldLineProof } from "./voice/call-holds.ts";
import {
  clearDisabledReplyFence,
  clearImmediateCompletionFence,
  clearPendingSaveFailureFence,
  immediateCompletionFenceTime,
  pruneCompletionFences,
  readDisabledReplyFence,
  readPendingSaveFailureFences,
  recordDisabledReplyFence,
  recordImmediateCompletionFence,
  recordPendingSaveFailureFence,
} from "./voice/reply-durability.ts";
import { getVoiceConfig, onVoiceConfigChanged } from "./voice/config.ts";
import { conversationLine } from "./voice/conversation-answer.ts";
import { answerLengthEnabled } from "./voice/direct-answer-policy.ts";
import type { DictationFreshness } from "./voice/dictation-freshness.ts";
import type { WrittenFinal, WrittenFinalEvidence } from "./voice/direct-answer-records.ts";
import type { AnnouncementJob, AnnouncementOutcome } from "./voice/speech.ts";
import { speakerStore, type SpeakerStore } from "./voice/speakers.ts";

/**
 * Voice replies in the inbox (`voice-inbox-replies`): the one owner of `voice_replies` and
 * `reply_mutes`, and the one publisher of `voice_reply_upsert`, `voice_reply_remove`,
 * `reply_mutes` and the snapshot's `voiceReplies` and `replyMutes` (through the registry's cache,
 * as `ReportManager` publishes reports). No other module writes either table.
 *
 * A row is keyed by its operator request and moves through four states:
 *
 * - `staged`: the agent called `spoken_reply` and its brief takeaway and `covers` were kept. The
 *   in-memory takeaway speech uses is unchanged; this copy is what Play and a restart read.
 * - `awaiting-outcome`: the final was confirmed and its final-slot line was queued. The row files
 *   unless the line finished, was complete under O1 and filing is `unspoken`. A deadline, or a
 *   restart, files it: a line cut off by a restart was not fully spoken.
 * - `filed`: in the Replies section until handled.
 * - `handled`: marked read, replaced by a report bound to its request, answered with a reply the
 *   outbox accepted, or followed up with a dispatched task. Out of the inbox.
 *
 * A Reply is answered the way a report is. **Send reply** delivers the operator's words through
 * the agent's outbox as an operator request that names and restates the Reply, and handles it the
 * moment the outbox accepts; that request is recorded as `reply_request_id`, and its answer is in
 * scope whenever the Reply's own request is, so it files as a fresh row. **Start a follow-up task**
 * runs on the follow-up state machine reports share (`follow-ups.ts`), and a cancelled or
 * never-started deleted task reopens the Reply only while it is inside its retention cap.
 *
 * Every row is hard-deleted, with SQLite's secure delete, once its filing time (or staging time for
 * a row never filed) is older than `replyRetentionDays`, handled or not. The sweep runs at
 * construction, hourly and right after a retention write, whether or not the flag is on, so turning
 * the feature off never stretches retention. Text is never logged.
 */

/** Play's refusal when only a long spoken answer was stored and the listener cannot play it in parts. */
export const LONG_ANSWER_UNPLAYABLE = "This listener cannot play long spoken answers.";

/** How long past the final line's two-minute freshness an awaiting row waits for its outcome. */
export const REPLY_OUTCOME_MARGIN_MS = 60_000;
const SWEEP_EVERY_MS = 60 * 60_000;
/** How soon after a delete the write-ahead log is emptied, so deletes close together share one checkpoint. */
const WAL_CHECKPOINT_DELAY_MS = 1_000;
/** How long to wait before trying the checkpoint again while another connection's read blocks it. */
const WAL_RETRY_MS = 30_000;
/** An open request older than this is not what a report posted now answers. */
const REPORT_BINDING_WINDOW_MS = 24 * 60 * 60_000;
/** Bounded retry backoff delays (ms) when saving or filing a confirmed final fails transiently. */
const STORAGE_RETRY_DELAYS_MS = [2_000, 5_000, 10_000] as const;
/** Recovery window (ms) given to any storage retry, including one triggered when a playback deadline expires. */
const STORAGE_RETRY_WINDOW_MS = STORAGE_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0) + 5_000;
/** Bounded retry backoff delays (ms) when persisting a content-free failure notice fails transiently. */
const FAILURE_PERSIST_DELAYS_MS = [2_000, 5_000, 10_000, 30_000] as const;

interface Row {
  request_id: string;
  session_id: string;
  caller_identity: string | null;
  speaker_key: string | null;
  voice_id: string | null;
  author_name: string | null;
  author_spoken_name: string | null;
  author_is_reference_name: number;
  author_resident_profile_id: string | null;
  task_id: string | null;
  repository: string | null;
  channel: string | null;
  written_text: string | null;
  truncated: number;
  takeaway: string | null;
  spoken_answer: string | null;
  spoken_level: string | null;
  covers: number;
  state: "staged" | "awaiting-outcome" | "filed" | "handled";
  staged_at: number | null;
  confirmed_at: number | null;
  outcome_deadline: number | null;
  filed_at: number | null;
  handled_by: ReplyHandledBy | null;
  follow_up_task_id: string | null;
  reply_request_id: string | null;
  conversation_key: string | null;
  filing_policy: string | null;
  coverage_complete: number | null;
  delivery_reason: string | null;
  held_line_id: string | null;
  summary_epoch: number | null;
  provider_provenance: string | null;
  provider_runner: string | null;
  brief_json: string | null;
}

interface PendingHeldFiling {
  heldLineId: string | null;
  filingPolicy: ReplyFilingMode;
  coverageComplete: boolean;
  proofGeneration: number;
  settledAt: number | null;
  settledConversationKey: string | null;
}

interface PendingStorageRetry {
  timer: unknown;
  generation: number;
  deadline: number;
  attempt: number;
  sessionId: string;
  authorName: string;
  heldFiling?: PendingHeldFiling;
}

/** How far a chain of replies to Replies is followed when deciding scope. Rows are capped by retention anyway. */
const SCOPE_CHAIN_LIMIT = 32;

/** Why a Reply's reply was refused, with its status and optional structured metadata. */
export class ReplyRefusal extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export type ReplyBatchReadResult =
  | { ok: true; clearedIds: string[]; alreadyHandledIds: string[] }
  | {
      ok: false;
      status: 400 | 404 | 409;
      code?: "stale-snapshot" | "group-mismatch" | "expired" | "hidden" | "protected";
      error: string;
    };

const NOT_LISTED = "This reply is not in the inbox.";

/**
 * The message a reply delivers: a line naming the Reply it answers by its age, the written reply
 * restated, then the operator's words. Self-contained, as a report reply is, so the agent needs no
 * memory of its answer to act on the reply.
 */
export function voiceReplyText(reply: Pick<VoiceReplyItem, "text" | "brief" | "truncated" | "filedAt">, words: string, now: number): string {
  return [
    `Reply to your answer, filed ${reportAgeText(reply.filedAt, now)}.`,
    "",
    "Your answer:",
    ...briefLines(reply.brief),
    reply.text.trim(),
    ...(reply.truncated ? ["", "(Your answer was longer than the inbox keeps. Only its start is restated here.)"] : []),
    "",
    "Your operator's reply:",
    words.trim(),
  ].join("\n");
}

/**
 * A follow-up task's intent from a Reply: the operator's words, then the written reply as context.
 * The session that wrote it has ended, so the new session reads everything it needs here.
 */
export function voiceReplyFollowUpIntent(reply: Pick<VoiceReplyItem, "text" | "brief" | "truncated" | "author">, words: string): string {
  return [
    words.trim(),
    "",
    `This follows up a reply that ${reply.author.name} wrote before its session ended. ` +
      "That session is not resumed; this is a new task, and the reply below is its context.",
    "",
    "Reply:",
    "",
    ...briefLines(reply.brief),
    reply.text.trim(),
    ...(reply.truncated ? ["", "(The reply was longer than the inbox keeps. Only its start is here.)"] : []),
  ].join("\n");
}

export interface ReplyTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}
const REAL_TIMERS: ReplyTimers = {
  set: (fn, ms) => unref(setTimeout(fn, ms)),
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** The speech manager's admission, as Play needs it. */
export interface ReplySpeech {
  open(purpose: "reply", text: string, cardId: string, announcement: AnnouncementJob): VoiceSpeechJob | null;
}

export interface ReplyManagerOptions {
  now?: () => number;
  timers?: ReplyTimers;
  speakers?: SpeakerStore;
  /** Why a built-in voice cannot speak now, or null (`VoiceStateStore.speakerUnavailable`). */
  speakerUnavailable?: (voiceId: string) => string | null;
  /** The speech manager, read when Play is pressed. */
  speech?: () => ReplySpeech;
  /** Whether the live listener plays a job in parts, so Play may speak a stored long answer. */
  speechParts?: () => boolean;
  /** The call-hold queue, for proof invalidation and held-playback completion wiring. */
  callHolds?: () => Pick<CallHoldQueue, "clearProofForRequests" | "clearAllProof" | "setReplyHooks">
    & Partial<Pick<CallHoldQueue,
      | "verifiedCompletions"
      | "detachedVerifiedCompletions"
      | "pendingVerifiedCompletionLineIds"
      | "proofForRequest"
      | "retryPendingProofCleanup"
      | "proofDisabled"
    >>;
}

/**
 * What the final-slot line needs from a confirmed final: the words that say where the reply is,
 * and the hooks that settle filing once the line's outcome is known. Every method is idempotent
 * and the first decision stands.
 */
export interface ReplyFiling {
  /** The generic cue in place of "My reply is ready.". */
  readonly cue: string;
  /** Words after the rendered line: "More is in your inbox." after an incomplete takeaway. */
  tail(version: ReplySpokenVersion): string | null;
  /** A final-slot line is about to be queued: wait for its outcome, durably. */
  wait(freshness?: DictationFreshness): void;
  /** The line was handed to a listener speaking `version`: frozen for the outcome. */
  handedOff(version: ReplySpokenVersion): void;
  /** How the line ended. */
  settled(outcome: AnnouncementOutcome): void;
  /** No line will be queued, or its admission was refused: file now. */
  file(reason?: ReplyDeliveryReason): void;
  /** Server-only proof to bind when a call holds this rendered line, or null. */
  heldProof?(version: ReplySpokenVersion, rendered: { text: string; level: LongAnswerLevel | null }): HeldLineProof | null;
  /** Called immediately when the call-hold queue accepts this line, filing the fallback now. */
  held?(heldLineId: string, hasProof: boolean): void;
}

const INERT: Omit<ReplyFiling, "cue"> = {
  tail: () => null, wait() {}, handedOff() {}, settled() {}, file() {}, heldProof: () => null, held() {},
};

/** Internal outcome shared by initial confirmation and storage-failure recovery retries. */
type TrackOutcome =
  | { kind: "tracked"; filing: ReplyFiling }
  | { kind: "dropped" }
  | { kind: "unavailable" };

/** Whether the whole feature is effective: its flag and the two it builds on. */
export function voiceRepliesEnabled(): boolean {
  return featureEnabled(VOICE_FLAG) && featureEnabled(VOICE_SPOKEN_REPLIES_FLAG) && featureEnabled(VOICE_INBOX_REPLIES_FLAG);
}

/** Whether the Focused Inbox preview is live. */
export function focusedInboxEnabled(): boolean {
  return featureEnabled(FOCUSED_INBOX_FLAG_ID);
}

/** Whether the Reply briefs preview is live: it needs Focused Inbox, whose cards it changes. */
export function replyBriefsEnabled(): boolean {
  return focusedInboxEnabled() && featureEnabled(REPLY_BRIEFS_FLAG_ID);
}

/**
 * Whether automatic Inbox summaries are currently active: `focused-inbox` on, opt-out not set, and
 * `reply-briefs` off, because its conversation cards never draw one and none should be paid for.
 */
export function automaticSummariesActive(): boolean {
  if (!focusedInboxEnabled() || replyBriefsEnabled()) return false;
  return getUiConfig(false).inbox.automaticSummaries === true;
}

export interface SummaryActivationState {
  activeEpoch: number;
  recordingActive: boolean;
}

/** Read the current durable automatic-summary activation boundary without modifying it. */
export function readSummaryActivationState(): SummaryActivationState {
  const row = openDb()
    .prepare("SELECT active_epoch, recording_active FROM inbox_summary_state WHERE id = 1")
    .get() as { active_epoch: number; recording_active: number } | undefined;
  if (!row) return { activeEpoch: 0, recordingActive: false };
  return { activeEpoch: Number(row.active_epoch), recordingActive: Number(row.recording_active) === 1 };
}

/**
 * Synchronize the durable activation boundary (`inbox_summary_state`) with current flags and
 * `ui.inbox.automaticSummaries`.
 *
 * - Turning recording ON (initial enable or re-enable after opt-out/rollback) mints a fresh
 *   `active_epoch = active_epoch + 1`, so pre-activation and pre-opt-out Replies are never
 *   sent retroactively or combined with later filings.
 * - Staying ON across a daemon restart preserves `active_epoch` (still without backfilling).
 * - Turning recording OFF marks `recording_active = 0` so the next re-enable gets a fresh epoch.
 */
export function syncSummaryActivationState(now = Date.now()): SummaryActivationState {
  const active = automaticSummariesActive();
  const d = openDb();
  const row = d
    .prepare("SELECT active_epoch, recording_active FROM inbox_summary_state WHERE id = 1")
    .get() as { active_epoch: number; recording_active: number } | undefined;
  if (active) {
    if (!row) {
      d.prepare("INSERT INTO inbox_summary_state (id, active_epoch, recording_active, updated_at) VALUES (1, 1, 1, ?)")
        .run(now);
      return { activeEpoch: 1, recordingActive: true };
    }
    if (Number(row.recording_active) !== 1 || Number(row.active_epoch) < 1) {
      const nextEpoch = Math.max(0, Number(row.active_epoch)) + 1;
      d.prepare("UPDATE inbox_summary_state SET active_epoch = ?, recording_active = 1, updated_at = ? WHERE id = 1")
        .run(nextEpoch, now);
      return { activeEpoch: nextEpoch, recordingActive: true };
    }
    return { activeEpoch: Number(row.active_epoch), recordingActive: true };
  }
  if (!row) {
    return { activeEpoch: 0, recordingActive: false };
  }
  if (Number(row.recording_active) === 1) {
    d.prepare("UPDATE inbox_summary_state SET recording_active = 0, updated_at = ? WHERE id = 1")
      .run(now);
  }
  return { activeEpoch: Number(row.active_epoch), recordingActive: false };
}

/** Server-only per-Reply eligibility metadata used by the Phase 5 automatic summary scheduler. */
export interface ReplySummaryMetadata {
  requestId: string;
  summaryEpoch: number | null;
  providerProvenance: string | null;
  providerRunner: LlmRunnerId | null;
}

function settings(): VoiceConfig["spokenReplies"] {
  return getVoiceConfig().spokenReplies;
}

function perRequestConversationKey(requestId: string): string {
  return "req:" + createHash("sha256").update(JSON.stringify(["v1:req", requestId])).digest("hex").slice(0, 32);
}

function parseReplyIdentityTuple(callerIdentity: string | null): { agentSessionId: string; episodeId: string; taskId: string | null } | null {
  if (!callerIdentity) return null;
  try {
    const parsed: unknown = JSON.parse(callerIdentity);
    if (!Array.isArray(parsed) || parsed.length !== 5) return null;
    const [, agentSessionId, , episodeId, taskId] = parsed;
    if (typeof agentSessionId !== "string" || !agentSessionId.trim()) return null;
    if (typeof episodeId !== "string" || !episodeId.trim()) return null;
    if (taskId !== null && typeof taskId !== "string") return null;
    return { agentSessionId: agentSessionId.trim(), episodeId: episodeId.trim(), taskId };
  } catch {
    return null;
  }
}

/**
 * Trace an adopted terminal transfer chain back to its originating episode ID when the native
 * conversation ID matches and no post-transfer reset started a newer episode.
 */
function canonicalEpisodeId(sessionId: string, agentSessionId: string, episodeId: string): string {
  try {
    const d = openDb();
    let currentSessionId = sessionId;
    let currentEpisodeId = episodeId;
    const visited = new Set<string>([`${currentSessionId}\0${currentEpisodeId}`]);
    for (let hop = 0; hop < 16; hop++) {
      const transfer = d.prepare(`SELECT source_session_id, facts_json, updated_at FROM session_runtime_transfers
        WHERE successor_session_id = ? AND state = 'adopted' ORDER BY updated_at DESC LIMIT 1`)
        .get(currentSessionId) as { source_session_id: string; facts_json: string; updated_at: number } | undefined;
      if (!transfer) break;
      let facts: { nativeId?: unknown; sourceEpisodeId?: unknown; successorEpisodeId?: unknown } | null = null;
      try {
        facts = JSON.parse(transfer.facts_json) as { nativeId?: unknown; sourceEpisodeId?: unknown; successorEpisodeId?: unknown };
      } catch {
        break;
      }
      if (facts?.nativeId !== agentSessionId || typeof facts.sourceEpisodeId !== "string" || !facts.sourceEpisodeId.trim()) break;
      if (typeof facts.successorEpisodeId === "string" && facts.successorEpisodeId.trim()) {
        // Exact adopted successor episode recorded at transfer time: any post-transfer reset splits immediately.
        if (facts.successorEpisodeId.trim() !== currentEpisodeId) break;
      } else {
        // Legacy transfer row without successorEpisodeId: require proof in session_work_episodes
        // that this episode already existed at or before adoption (no post-adoption grace window).
        const ep = d.prepare("SELECT started_at FROM session_work_episodes WHERE session_id = ? AND episode_id = ?")
          .get(currentSessionId, currentEpisodeId) as { started_at: number } | undefined;
        if (!ep || ep.started_at > transfer.updated_at) break;
      }
      const nextKey = `${transfer.source_session_id}\0${facts.sourceEpisodeId}`;
      if (visited.has(nextKey)) break;
      visited.add(nextKey);
      currentSessionId = transfer.source_session_id;
      currentEpisodeId = facts.sourceEpisodeId.trim();
    }
    return currentEpisodeId;
  } catch {
    return episodeId;
  }
}

/**
 * Issue a stable opaque conversation key only when verified native binding, work episode and
 * resident run prove continuity (excluding mutable fields like PID and cwd). Unknowns and
 * unverifiable legacy rows get deterministic per-request keys.
 */
function deriveConversationKey(
  sessionId: string,
  requestId: string,
  callerIdentity: string | null,
  residentRunId: string | null | undefined,
  isResident: boolean,
  episodeCache?: Map<string, string>,
): string {
  const tuple = parseReplyIdentityTuple(callerIdentity);
  if (!tuple) return perRequestConversationKey(requestId);
  if (isResident && !residentRunId) return perRequestConversationKey(requestId);
  const cacheKey = `${sessionId}\0${tuple.agentSessionId}\0${tuple.episodeId}`;
  let episode = episodeCache?.get(cacheKey);
  if (episode === undefined) {
    episode = canonicalEpisodeId(sessionId, tuple.agentSessionId, tuple.episodeId);
    episodeCache?.set(cacheKey, episode);
  }
  const hash = createHash("sha256")
    .update(JSON.stringify(["v1", tuple.agentSessionId, episode, tuple.taskId ?? "", residentRunId ?? ""]))
    .digest("hex")
    .slice(0, 32);
  return "conv:" + hash;
}

/** Resolve a legacy unread row's opaque conversation key locally without scanning transcripts or rewriting DB history. */
function resolveLegacyConversationKey(row: Row): string {
  const isResident = row.author_resident_profile_id !== null;
  let residentRunId: string | null = null;
  try {
    const delivery = openDb().prepare("SELECT resident_run_id FROM operator_request_deliveries WHERE request_id = ?")
      .get(row.request_id) as { resident_run_id: string | null } | undefined;
    residentRunId = delivery?.resident_run_id ?? null;
  } catch {
    residentRunId = null;
  }
  return deriveConversationKey(row.session_id, row.request_id, row.caller_identity, residentRunId, isResident);
}

/** Batch legacy conversation-key resolution for list projections to avoid per-row N+1 delivery and transfer queries. */
function resolveLegacyConversationKeysBatch(rows: readonly Row[]): Map<string, string> {
  const legacy = rows.filter(row => row.conversation_key === null);
  const resolved = new Map<string, string>();
  if (!legacy.length) return resolved;
  const residentRuns = new Map<string, string | null>();
  try {
    const d = openDb();
    const chunkSize = 500;
    for (let i = 0; i < legacy.length; i += chunkSize) {
      const slice = legacy.slice(i, i + chunkSize);
      const placeholders = slice.map(() => "?").join(", ");
      const fetched = d.prepare(
        `SELECT request_id, resident_run_id FROM operator_request_deliveries WHERE request_id IN (${placeholders})`,
      ).all(...slice.map(row => row.request_id)) as Array<{ request_id: string; resident_run_id: string | null }>;
      for (const entry of fetched) residentRuns.set(entry.request_id, entry.resident_run_id ?? null);
    }
  } catch {
    /* Fall back to null residentRunId so per-request deterministic keys stay safe. */
  }
  const episodeCache = new Map<string, string>();
  for (const row of legacy) {
    resolved.set(
      row.request_id,
      deriveConversationKey(
        row.session_id,
        row.request_id,
        row.caller_identity,
        residentRuns.get(row.request_id) ?? null,
        row.author_resident_profile_id !== null,
        episodeCache,
      ),
    );
  }
  return resolved;
}

function isRowInvalidatedByDisabledFence(requestId: string, ts: number | null): boolean {
  const fence = readDisabledReplyFence();
  if (fence.requestIds.has(requestId)) return true;
  return fence.beforeAt !== null && ts !== null && ts <= fence.beforeAt;
}

function validDeliveryReason(reason: string | null | undefined): ReplyDeliveryReason | null {
  return REPLY_DELIVERY_REASONS.find(candidate => candidate === reason) ?? null;
}

function recordDiagnostic(requestId: string, outcome: ReplyDiagnosticOutcome, now: number): boolean {
  try {
    const result = openDb().prepare(
      `UPDATE operator_request_deliveries
       SET reply_outcome = ?, reply_outcome_at = ?,
           reply_failure_author = CASE WHEN ? = 'storage-failed' THEN reply_failure_author ELSE NULL END,
           reply_failure_dismissed_at = CASE WHEN ? = 'storage-failed' THEN reply_failure_dismissed_at ELSE NULL END
       WHERE request_id = ?`,
    ).run(outcome, now, outcome, outcome, requestId);
    return result.changes > 0;
  } catch {
    /* Delivery diagnostics are best-effort and never block filing or speech. */
    return false;
  }
}

function recordStorageFailure(requestId: string, authorName: string, now: number): boolean {
  try {
    openDb().prepare(
      `UPDATE operator_request_deliveries
       SET reply_outcome = 'storage-failed', reply_outcome_at = ?,
           reply_failure_author = ?, reply_failure_dismissed_at = NULL
       WHERE request_id = ?`,
    ).run(now, authorName, requestId);
    return true;
  } catch (error) {
    console.warn("[voice-replies] failure-notice persist failed:", error instanceof Error ? error.message : String(error));
    return false;
  }
}

/** Change the tables with secure delete on, so freed pages hold zeros rather than reply text. */
function secure<T>(work: (d: ReturnType<typeof openDb>) => T): T {
  const d = openDb();
  const previous = Number((d.prepare("PRAGMA secure_delete").get() as { secure_delete: number }).secure_delete);
  d.exec("PRAGMA secure_delete = ON");
  try {
    return work(d);
  } finally {
    d.exec(`PRAGMA secure_delete = ${previous === 1 ? "ON" : previous === 2 ? "FAST" : "OFF"}`);
  }
}

function author(row: Row): ReportAuthor {
  const fallback = row.author_name ?? STORED_AUTHOR_NAME_FALLBACK;
  const spoken = row.author_spoken_name;
  return {
    key: row.speaker_key ?? `session:${row.session_id}`,
    // Replies are drawn only while voice is on, so a call sign or reference name names the author.
    name: spoken ?? fallback,
    residentProfileId: row.author_resident_profile_id,
    ...(spoken ? { labels: { spoken, fallback } } : {}),
    ...(spoken && row.author_is_reference_name ? { referenceNameActive: true } : {}),
  };
}

function item(row: Row, resolvedLegacyKey?: string): VoiceReplyItem {
  const focused = focusedInboxEnabled();
  const deliveryReason = focused ? validDeliveryReason(row.delivery_reason) : null;
  const brief = briefOf(row);
  return {
    id: row.request_id,
    sessionId: row.session_id,
    taskId: row.task_id,
    repository: row.repository,
    author: author(row),
    voiceId: row.voice_id ?? "",
    channel: row.channel === "voice" ? "voice" : "typed",
    text: row.written_text ?? "",
    ...(brief ? { brief } : {}),
    truncated: !!row.truncated,
    // Whether any stored version could be said: the spoken answer counts while answer length is on.
    playable: replyPlaybackVersion(versionsOf(row), { long: answerLengthEnabled() }) !== null,
    filedAt: Number(row.filed_at),
    followUpTaskId: row.state === "filed" ? row.follow_up_task_id : null,
    ...(focused && { conversationKey: row.conversation_key ?? resolvedLegacyKey ?? resolveLegacyConversationKey(row) }),
    ...(focused && deliveryReason !== null && { deliveryReason }),
  };
}

function items(rows: readonly Row[]): VoiceReplyItem[] {
  if (!rows.length) return [];
  const legacyKeys = focusedInboxEnabled() ? resolveLegacyConversationKeysBatch(rows) : undefined;
  return rows.map(row => item(row, legacyKeys?.get(row.request_id)));
}

function versionsOf(row: Row) {
  return { takeaway: row.takeaway, spokenAnswer: row.spoken_answer, spokenLevel: row.spoken_level };
}

function readRow(requestId: string): Row | undefined {
  return openDb().prepare("SELECT * FROM voice_replies WHERE request_id = ?").get(requestId) as Row | undefined;
}

export class ReplyManager {
  private readonly now: () => number;
  private readonly timers: ReplyTimers;
  private readonly speakers: SpeakerStore;
  private readonly stopFlags: () => void;
  private readonly stopConfig: () => void;
  private sweepTimer: unknown;
  private walTimer: unknown;
  /** Counts the times `voice-inbox-replies` turned off. A line confirmed before the latest one never files or points at the inbox. */
  private generation = 0;
  /** Counts preview invalidations (`voice-inbox-replies` or `focused-inbox` off) for fencing held-playback proofs. */
  private proofGeneration = 0;
  /** Outcome deadlines of awaiting rows this process queued, by request id. */
  private readonly deadlines = new Map<string, unknown>();
  /** Bounded retries for confirmed finals whose DB write failed, by request id. */
  private readonly storageRetries = new Map<string, PendingStorageRetry>();
  /** Bounded retries to persist content-free failure notices when SQLite was unavailable at exhaustion. */
  private readonly failurePersistRetries = new Map<string, { timer: unknown; generation: number }>();
  /** Bounded retries to clear a filed Reply whose held-playback clearance UPDATE failed after markRead. */
  private readonly heldClearRetries = new Map<string, { timer: unknown; proofGeneration: number }>();
  /** Request IDs deferred during startup reconciliation (retained even if retries exhaust so Focused-only rollback can resume filing). */
  private readonly deferredStartupReconciles = new Set<string>();
  /** Bounded retries to delete a suppressed row when immediate-playback discard failed transiently. */
  private readonly discardRetries = new Map<string, { timer: unknown; generation: number }>();
  /** Bounded retry timer to finish durable proof cleanup after a failed preview rollback write. */
  private proofCleanupTimer: unknown;
  /**
   * Request IDs whose follow-up is in flight, with how many overlap, so a batch mark-read refuses them
   * as `protected`. Only `followUp()` needs it: it awaits, so a batch can run between its start and the
   * task being recorded. A second follow-up for the same Reply can start while the first is still
   * running, so the entry stays until the last one settles. `reply()` is synchronous and handles the
   * row before it returns, so no batch can interleave with it.
   */
  private readonly protectedActionIds = new Map<string, number>();
  private wasEnabled: boolean;
  private wasFocusedInbox: boolean;
  private retentionDays: number;
  /** Start a follow-up task, on the state machine Replies share with reports. */
  private readonly followUps: FollowUps<Row>;
  private readonly stopTasks: () => void;
  private readonly stopUiConfig: () => void;
  private readonly replyFiledListeners = new Set<(reply: VoiceReplyItem) => void>();

  constructor(private readonly registry: Registry, private readonly options: ReplyManagerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.timers = options.timers ?? REAL_TIMERS;
    this.speakers = options.speakers ?? speakerStore;
    this.wasEnabled = voiceRepliesEnabled();
    this.wasFocusedInbox = focusedInboxEnabled();
    this.retentionDays = settings().replyRetentionDays;
    // Startup, before anything can read: whatever passed the cap while the daemon was down goes
    // first, so recovery cannot restart an expired row's age; then a row still awaiting its line's
    // outcome when the daemon stopped was not fully spoken, so it files. A checkpoint still pending
    // or blocked when the last daemon stopped is lost with it, so one is always scheduled here.
    this.guard("startup", () => {
      syncSummaryActivationState(this.now());
      this.sweep();
      if (this.wasEnabled) {
        const deferred = this.wasFocusedInbox ? this.reconcileVerifiedHeldAtStartup() : new Set<string>();
        this.fileAwaitingAtStartup(deferred);
      }
      this.emptyWalSoon();
    });
    if (this.wasEnabled) this.publishAll();
    this.options.callHolds?.().setReplyHooks({
      shouldRecordVerifiedCompletion: (line, proof) => this.shouldRecordVerifiedHeldCompletion(line, proof),
      onPlaybackFinished: (line, proof) => this.handleHeldPlayback(line, proof),
      onProofRemoved: heldLineIds => this.clearHeldLinks(heldLineIds),
    });
    this.stopFlags = onFeatureFlagsChanged(() => this.flagsChanged());
    this.stopUiConfig = onUiConfigChanged(() => {
      this.guard("summary-epoch-sync", () => { syncSummaryActivationState(this.now()); });
    });
    this.stopConfig = onVoiceConfigChanged(config => {
      const days = config.spokenReplies.replyRetentionDays;
      if (days === this.retentionDays) return;
      this.retentionDays = days;
      this.guard("retention", () => this.sweep());
    });
    this.sweepTimer = this.timers.set(() => this.hourly(), SWEEP_EVERY_MS);
    // A Reply's follow-up follows its task, as a report's does, with the flag on or off, so a
    // Reply is right the moment the preview is on again. Checked once now for anything that
    // changed while the daemon was down; a deleted Reply's task outlives it.
    this.followUps = new FollowUps(registry, this.followUpOwner());
    this.stopTasks = this.followUps.watch();
  }

  stop(): void {
    this.options.callHolds?.().setReplyHooks(null);
    this.stopFlags();
    this.stopUiConfig();
    this.stopConfig();
    this.stopTasks();
    this.replyFiledListeners.clear();
    this.timers.clear(this.sweepTimer);
    if (this.walTimer !== undefined) this.timers.clear(this.walTimer);
    this.walTimer = undefined;
    for (const timer of this.deadlines.values()) this.timers.clear(timer);
    this.deadlines.clear();
    for (const retry of this.storageRetries.values()) this.timers.clear(retry.timer);
    this.storageRetries.clear();
    for (const retry of this.failurePersistRetries.values()) this.timers.clear(retry.timer);
    this.failurePersistRetries.clear();
    for (const retry of this.heldClearRetries.values()) this.timers.clear(retry.timer);
    this.heldClearRetries.clear();
    this.deferredStartupReconciles.clear();
    for (const retry of this.discardRetries.values()) this.timers.clear(retry.timer);
    this.discardRetries.clear();
    if (this.proofCleanupTimer !== undefined) this.timers.clear(this.proofCleanupTimer);
    this.proofCleanupTimer = undefined;
  }

  /**
   * Secure delete zeroes the freed pages, but the write-ahead log still holds frames with the
   * deleted text until a checkpoint copies them back and truncates it. Scheduled shortly after a
   * delete, so deletes close together share one checkpoint, and tried again while another
   * connection's read blocks it, as the heard log does.
   */
  private emptyWalSoon(delayMs = WAL_CHECKPOINT_DELAY_MS): void {
    if (this.walTimer !== undefined) return;
    this.walTimer = this.timers.set(() => {
      this.walTimer = undefined;
      this.guard("checkpoint", () => {
        const { busy } = openDb().prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number };
        if (busy) this.emptyWalSoon(WAL_RETRY_MS);
      });
    }, delayMs);
  }

  private hourly(): void {
    this.guard("sweep", () => this.sweep());
    this.sweepTimer = this.timers.set(() => this.hourly(), SWEEP_EVERY_MS);
  }

  /** Bookkeeping must never break the scan, a route or speech. Reports the step, never text. */
  private guard(step: string, work: () => void): void {
    try {
      work();
    } catch (error) {
      console.warn(`[voice-replies] ${step} failed:`, error instanceof Error ? error.message : String(error));
    }
  }

  get enabled(): boolean {
    return voiceRepliesEnabled();
  }

  // ---- staging ----

  /**
   * The agent's spoken versions for one request, while the flag is on. The first takeaway wins, as
   * it does in memory, and `covers` is the attestation made with it. The longer spoken answer and
   * the level it was asked for (`voice-answer-length`) are kept with the takeaway they came with.
   * The brief is the other way round: the operator reads it beside the written final, so the last
   * one sent wins, and a call without one keeps it.
   */
  stage(sessionId: string, requestId: string, input: { takeaway?: string; covers?: boolean; spokenAnswer?: string; level?: SpokenAnswerLevel | null;
    brief?: Parameters<typeof storedBrief>[0] }): void {
    if (!this.enabled) return;
    const takeaway = input.takeaway && input.takeaway.length <= SPOKEN_REPLY_TAKEAWAY_CHARS ? input.takeaway : null;
    const level = longAnswerLevel(input.level);
    const spokenAnswer = level && input.spokenAnswer?.trim() && input.spokenAnswer.length <= SPOKEN_REPLY_ANSWER_CHARS ? input.spokenAnswer.trim() : null;
    const brief = storedBrief(input.brief);
    this.guard("stage", () => openDb().prepare(`INSERT INTO voice_replies (request_id, session_id, takeaway, spoken_answer, spoken_level, covers, brief_json, state, staged_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'staged', ?)
      ON CONFLICT(request_id) DO UPDATE SET
        covers = CASE WHEN voice_replies.takeaway IS NULL AND voice_replies.spoken_answer IS NULL THEN excluded.covers ELSE voice_replies.covers END,
        spoken_level = CASE WHEN voice_replies.spoken_answer IS NULL THEN excluded.spoken_level ELSE voice_replies.spoken_level END,
        spoken_answer = COALESCE(voice_replies.spoken_answer, excluded.spoken_answer),
        takeaway = COALESCE(voice_replies.takeaway, excluded.takeaway),
        brief_json = COALESCE(excluded.brief_json, voice_replies.brief_json)
      WHERE voice_replies.state = 'staged' AND voice_replies.session_id = excluded.session_id`)
      .run(requestId, sessionId, takeaway, spokenAnswer, spokenAnswer ? level : null, Number(input.covers === true), brief ? JSON.stringify(brief) : null, this.now()));
  }

  // ---- confirmation and filing ----

  /**
   * A final was confirmed for a delivered operator request. Null while the feature is off, so the
   * final line keeps its legacy words. Otherwise the written final is stored on the request's row
   * and the answer says how the line speaks and when the row files. A request out of scope, or one
   * a report stands in for (when Focused Inbox is off), files nothing and its line says the reply
   * is in the conversation.
   */
  confirm(
    sessionId: string,
    requestId: string,
    final: WrittenFinal,
    evidence: WrittenFinalEvidence,
    queuedLine: string,
    queuedAnswer: string | null = null,
    options: { conversation?: boolean; coverageText?: string } = {},
  ): ReplyFiling | null {
    if (!this.enabled) return null;
    const inert: ReplyFiling = { ...INERT, cue: REPLY_IN_CONVERSATION };
    const pinnedCallerIdentity = this.registry.operatorReplyIdentity(sessionId) ?? null;
    try {
      const tracked = this.track(sessionId, requestId, final, evidence, queuedLine, queuedAnswer, { ...options, pinnedCallerIdentity });
      return tracked.kind === "tracked" ? tracked.filing : inert;
    } catch (error) {
      // Never log final text; stop promising Inbox delivery, persist a content-free failure marker
      // so a restart before the first retry still surfaces the failure, and schedule a bounded retry.
      console.warn("[voice-replies] confirm failed:", error instanceof Error ? error.message : String(error));
      const now = this.now();
      const deadline = now + ANNOUNCEMENT_FRESH_MS + REPLY_OUTCOME_MARGIN_MS;
      const session = this.registry.getSession(sessionId);
      const authorName = session ? sessionReportAuthor(this.registry, session).name : STORED_AUTHOR_NAME_FALLBACK;
      if (!recordStorageFailure(requestId, authorName, now)) {
        recordPendingSaveFailureFence({ requestId, sessionId, authorName, failedAt: now });
      }
      this.scheduleStorageRetry(requestId, sessionId, authorName, this.generation, deadline, () => {
        const retried = this.track(sessionId, requestId, final, evidence, queuedLine, queuedAnswer, { ...options, pinnedCallerIdentity });
        switch (retried.kind) {
          case "tracked":
            retried.filing.file(evidence === "unstaged-single-input" ? "unstaged" : "not-admitted");
            return true;
          case "dropped":
            clearPendingSaveFailureFence(requestId);
            return true;
          case "unavailable":
            return false;
        }
      });
      return inert;
    }
  }

  private repliesVisibleInInbox(speakerKey: string): boolean {
    if (this.replyMuted(speakerKey)) return false;
    if (!focusedInboxEnabled()) return true;
    try {
      return !featureEnabled(INBOX_TITLE_BAR_FLAG_ID) || getUiConfig(false).inbox.categories.replies !== false;
    } catch {
      return true;
    }
  }

  private visibleBoundReport(requestId: string): boolean {
    try {
      return listVisibleVerifiedReportsForRequest(requestId).length > 0;
    } catch {
      return false;
    }
  }

  private track(
    sessionId: string,
    requestId: string,
    final: WrittenFinal,
    evidence: WrittenFinalEvidence,
    queuedLine: string,
    queuedAnswer: string | null,
    options: { conversation?: boolean; coverageText?: string; pinnedCallerIdentity?: string | null } = {},
  ): TrackOutcome {
    const d = openDb();
    const delivery = d.prepare("SELECT channel, resident_run_id FROM operator_request_deliveries WHERE request_id = ? AND session_id = ?")
      .get(requestId, sessionId) as { channel: "voice" | "typed"; resident_run_id: string | null } | undefined;
    const session = this.registry.getSession(sessionId);
    if (!delivery || !session) return { kind: "unavailable" };
    // Reject any pre-disable staged row whose disable DELETE failed so re-enabling Replies can
    // never confirm or file it before cleanup runs.
    const existingStaged = d.prepare("SELECT staged_at, confirmed_at FROM voice_replies WHERE request_id = ? AND state = 'staged'")
      .get(requestId) as { staged_at: number | null; confirmed_at: number | null } | undefined;
    if (isRowInvalidatedByDisabledFence(requestId, existingStaged?.confirmed_at ?? existingStaged?.staged_at ?? null)) {
      try {
        this.discard(requestId);
        clearDisabledReplyFence([requestId]);
      } catch {
        /* Keep fence intact so startup/retry cleanup finishes deleting the invalidated row. */
      }
      return { kind: "dropped" };
    }
    // Under `voice`, the default, a typed request is out of scope unless it answers a Reply whose own
    // request is in scope now (`inheritsScope`). Under `voice-and-cued` it is in scope only once one
    // of its lines was handed off, decided at filing: the final line's words are said only if it is
    // handed off, so they assume it will be.
    const scope = settings().replyScope;
    if (delivery.channel !== "voice" && scope === "voice" && !this.inheritsScope(requestId)) {
      this.drop(requestId, "out-of-scope");
      return { kind: "dropped" };
    }
    // Under Focused Inbox (Phase 2 D1 preservation guard), a bound Report never discards an eligible Reply.
    if (!focusedInboxEnabled() && this.reportBound(requestId)) {
      this.drop(requestId, "report-bound");
      return { kind: "dropped" };
    }
    const speaker = resolveSpeaker(this.registry, this.speakers, { sessionId });
    const written = boundedReplyText(final.text);
    const who = sessionReportAuthor(this.registry, session);
    const now = this.now();
    const callerIdentity = options.pinnedCallerIdentity !== undefined
      ? options.pinnedCallerIdentity
      : (this.registry.operatorReplyIdentity(sessionId) ?? null);
    const conversationKey = deriveConversationKey(
      sessionId,
      requestId,
      callerIdentity,
      delivery.resident_run_id,
      who.residentProfileId !== null,
    );
    const originalPolicy: ReplyFilingMode = settings().replyFiling;
    const summaryActivation = syncSummaryActivationState(now);
    const verifiedProvider = summaryActivation.recordingActive
      ? resolveSessionReplyProvider(
          harnessFor(session.agent).replyProvider,
          session,
          final.generation ?? null,
          final.mixedProviders === true,
          process.env,
          geminiTransportChoice(),
          configuredAgentEnvNames(),
        )
      : null;
    const summaryEpoch = summaryActivation.recordingActive ? summaryActivation.activeEpoch : null;
    const providerProvenance = verifiedProvider?.provenanceKey ?? null;
    const providerRunner = verifiedProvider?.runner ?? null;
    const stored = d.prepare(`INSERT INTO voice_replies (request_id, session_id, caller_identity, speaker_key, voice_id,
        author_name, author_spoken_name, author_is_reference_name, author_resident_profile_id, task_id, repository, channel,
        written_text, truncated, state, confirmed_at, conversation_key, filing_policy,
        summary_epoch, provider_provenance, provider_runner)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'staged', ?, ?, ?, ?, ?, ?)
      ON CONFLICT(request_id) DO UPDATE SET caller_identity = excluded.caller_identity, speaker_key = excluded.speaker_key,
        voice_id = excluded.voice_id, author_name = excluded.author_name, author_spoken_name = excluded.author_spoken_name,
        author_is_reference_name = excluded.author_is_reference_name, author_resident_profile_id = excluded.author_resident_profile_id,
        task_id = excluded.task_id, repository = excluded.repository, channel = excluded.channel,
        written_text = excluded.written_text, truncated = excluded.truncated, confirmed_at = excluded.confirmed_at,
        conversation_key = excluded.conversation_key, filing_policy = excluded.filing_policy,
        summary_epoch = excluded.summary_epoch, provider_provenance = excluded.provider_provenance,
        provider_runner = excluded.provider_runner
      WHERE voice_replies.state = 'staged' AND voice_replies.confirmed_at IS NULL AND voice_replies.session_id = excluded.session_id
      RETURNING takeaway, spoken_answer, spoken_level, covers`)
      .get(requestId, sessionId, callerIdentity, speaker.sourceKey, speaker.voiceId,
        who.labels?.fallback ?? who.name, who.labels?.spoken ?? null, Number(who.referenceNameActive !== undefined),
        who.residentProfileId, session.task?.id ?? null, session.repoRoot ?? null, delivery.channel,
        written.text, Number(written.truncated), now, conversationKey, originalPolicy,
        summaryEpoch, providerProvenance, providerRunner) as
        { takeaway: string | null; spoken_answer: string | null; spoken_level: string | null; covers: number } | undefined;
    // Confirmed once already (a retried notification) or past staging: the first decision stands.
    if (!stored) return { kind: "dropped" };
    // `covers` attests the spoken version it was staged with. Phase 1 keeps the first spoken text
    // it was given, which may predate this row (staged while the preview was off): the attestation
    // counts only when the line queued matches what was staged (including `spoken_answer`-only
    // staging when no separate `takeaway` was supplied). Conversation mode attests the validated
    // <spoken> paragraph (1-3 short sentences, checked via `conversationLine`).
    const attested = options.conversation
      ? stored.takeaway !== null && queuedLine !== "" && conversationLine(stored.takeaway) === queuedLine
      : stored.spoken_answer !== null
        ? stored.spoken_answer === queuedAnswer
          && (stored.takeaway === null || directAnswerLine(stored.takeaway) === queuedLine)
        : stored.takeaway !== null && directAnswerLine(stored.takeaway) === queuedLine;
    const versions = { takeaway: stored.takeaway, spokenAnswer: stored.spoken_answer, covers: !!stored.covers && attested };
    const coverageText = options.coverageText ?? final.text;
    const isComplete = (version: ReplySpokenVersion) => replyComplete(versions, version, coverageText);
    const visible = () => this.repliesVisibleInInbox(speaker.sourceKey);
    const visibleReport = () => this.visibleBoundReport(requestId);
    const baseDeadline = now + ANNOUNCEMENT_FRESH_MS + REPLY_OUTCOME_MARGIN_MS;
    let deadline = baseDeadline;
    let unsubFreshness: (() => void) | undefined;
    const generation = this.generation;
    const proofGeneration = this.proofGeneration;
    const active = () => this.enabled && this.generation === generation;
    // A scope narrowed to spoken requests while a typed request's line waits files nothing for it,
    // unless it is a reply to a Reply whose own request is still in scope.
    const fileable = () => active() && (delivery.channel === "voice" || settings().replyScope !== "voice" || this.inheritsScope(requestId));
    let decided = false;
    let spoken: ReplySpokenVersion | null = null;
    let heldCoverageComplete: boolean | null = null;
    let heldFilingPolicy: ReplyFilingMode | null = null;
    const decide = (
      file: boolean,
      reason: ReplyDeliveryReason | null,
      heldLineId: string | null = null,
      coverage: boolean | null = null,
      policyOverride?: ReplyFilingMode,
    ) => {
      if (decided) return;
      decided = true;
      unsubFreshness?.();
      unsubFreshness = undefined;
      const timer = this.deadlines.get(requestId);
      if (timer !== undefined) this.timers.clear(timer);
      this.deadlines.delete(requestId);
      // Turned off since, even if on again: the row was discarded then, and nothing files.
      if (!active()) return;
      if (!file) {
        const finishedAt = this.now();
        const diagSaved = recordDiagnostic(requestId, "playback-finished", finishedAt);
        try {
          this.discard(requestId);
          clearImmediateCompletionFence(requestId);
        } catch (error) {
          console.warn("[voice-replies] discard failed:", error instanceof Error ? error.message : String(error));
          if (!diagSaved) {
            const fenceSaved = recordImmediateCompletionFence(requestId, finishedAt);
            if (!fenceSaved) {
              console.warn("[voice-replies] immediate completion fence failed; relying on in-process discard retry");
            }
          }
          this.scheduleDiscardRetry(requestId, finishedAt, generation);
        }
        return;
      }
      const effectivePolicy = policyOverride ?? originalPolicy;
      const resolvedCoverage = coverage ?? (spoken !== null ? isComplete(spoken) : false);
      try {
        this.fileRow(requestId, {
          reason: reason ?? (evidence === "unstaged-single-input" ? "unstaged" : "not-admitted"),
          filingPolicy: effectivePolicy,
          coverageComplete: resolvedCoverage,
          heldLineId,
        });
      } catch (error) {
        console.warn("[voice-replies] file failed:", error instanceof Error ? error.message : String(error));
        const heldFiling: PendingHeldFiling | undefined = heldLineId
          ? {
              heldLineId,
              filingPolicy: effectivePolicy,
              coverageComplete: resolvedCoverage,
              proofGeneration,
              settledAt: null,
              settledConversationKey: null,
            }
          : undefined;
        this.scheduleStorageRetry(
          requestId,
          sessionId,
          who.name,
          generation,
          Math.max(deadline, this.now() + STORAGE_RETRY_WINDOW_MS),
          () => {
            if (
              heldFiling?.settledAt !== null
              && heldFiling?.settledConversationKey
              && focusedInboxEnabled()
              && heldFiling.proofGeneration === this.proofGeneration
            ) {
              return this.settlePendingHeldPlayback(requestId, heldFiling.settledConversationKey, heldFiling.settledAt);
            }
            const liveHeldLineId = heldFiling && focusedInboxEnabled() && heldFiling.proofGeneration === this.proofGeneration
              ? heldFiling.heldLineId
              : null;
            this.fileRow(requestId, {
              reason: reason ?? (evidence === "unstaged-single-input" ? "unstaged" : "not-admitted"),
              filingPolicy: effectivePolicy,
              coverageComplete: resolvedCoverage,
              heldLineId: liveHeldLineId,
            });
            return true;
          },
          0,
          heldFiling,
        );
      }
    };
    const outcomeReason = (outcome: AnnouncementOutcome, complete: boolean): ReplyDeliveryReason => {
      switch (outcome) {
        case "stopped": return "interrupted";
        case "failed": return "playback-failed";
        case "timed-out": return "playback-timed-out";
        case "dropped": return "not-admitted";
        case "finished":
          if (spoken === null || spoken === "cue") return "cue-only";
          return complete ? "policy-always" : "incomplete-coverage";
      }
    };
    const filing: ReplyFiling = {
      // Read at every render (and therefore at handoff): once the preview is off nothing files, so
      // a queued line goes back to the legacy words; hidden or out of scope points to the
      // conversation unless a visible bound Report stands in under Focused Inbox.
      get cue() {
        if (!active()) return DIRECT_ANSWER_FALLBACK;
        if (fileable() && visible()) return REPLY_IN_INBOX;
        if (focusedInboxEnabled() && visibleReport()) return REPLY_IN_INBOX;
        return REPLY_IN_CONVERSATION;
      },
      // "More" when additional visible content (the filed Reply or a visible verified bound Report)
      // will be in the inbox. Completeness is judged on the whole written final, not the stored 64 KiB.
      tail: version => version !== "cue" && !isComplete(version)
        && ((fileable() && visible()) || (focusedInboxEnabled() && visibleReport()))
        ? REPLY_MORE_IN_INBOX
        : null,
      wait: (freshness) => {
        if (decided) return;
        const armDeadline = (updateRow: boolean) => {
          if (decided) return;
          const nextDeadline = freshness ? freshness.effectiveDeadline(baseDeadline) : baseDeadline;
          if (nextDeadline > deadline) {
            deadline = nextDeadline;
            if (updateRow) {
              this.guard("wait", () => openDb().prepare(`UPDATE voice_replies SET outcome_deadline = ?
                WHERE request_id = ? AND state = 'awaiting-outcome'`).run(deadline, requestId));
            }
          }
          const existing = this.deadlines.get(requestId);
          if (existing !== undefined) this.timers.clear(existing);
          const remaining = deadline - this.now();
          if (remaining <= 0) {
            decide(true, "deadline-expired");
            return;
          }
          this.deadlines.set(requestId, this.timers.set(() => {
            const effective = freshness ? freshness.effectiveDeadline(baseDeadline) : deadline;
            if (effective > deadline) {
              armDeadline(true);
              return;
            }
            decide(true, "deadline-expired");
          }, remaining));
        };
        deadline = freshness ? freshness.effectiveDeadline(baseDeadline) : baseDeadline;
        this.guard("wait", () => openDb().prepare(`UPDATE voice_replies SET state = 'awaiting-outcome', outcome_deadline = ?
          WHERE request_id = ? AND state = 'staged'`).run(deadline, requestId));
        unsubFreshness?.();
        unsubFreshness = freshness?.onCredit(() => armDeadline(true));
        armDeadline(false);
      },
      handedOff: version => { spoken ??= version; },
      settled: outcome => {
        const complete = outcome === "finished" && spoken !== null && isComplete(spoken);
        const suppress = complete && settings().replyFiling === "unspoken";
        decide(!suppress, suppress ? null : outcomeReason(outcome, complete), null, complete);
      },
      file: reason => decide(true, reason ?? (evidence === "unstaged-single-input" ? "unstaged" : "not-admitted")),
      heldProof: (version, rendered) => {
        if (!active() || !focusedInboxEnabled() || options.conversation || version === "cue" || !fileable()) return null;
        if (this.options.callHolds?.().proofDisabled) return null;
        if (evidence === "turn-only" || evidence === "unstaged-single-input") return null;
        const expectedLevel = version === "spoken-answer" ? longAnswerLevel(stored.spoken_level) : null;
        const expectedText = version === "spoken-answer"
          ? spokenAnswerLine(stored.spoken_answer, stored.spoken_level)
          : directAnswerLine(stored.takeaway);
        if (!expectedText || rendered.text !== expectedText || rendered.level !== expectedLevel) return null;
        const complete = isComplete(version);
        const holdPolicy: ReplyFilingMode = settings().replyFiling;
        heldCoverageComplete = complete;
        heldFilingPolicy = holdPolicy;
        return {
          requestId,
          conversationKey,
          spokenVersion: version,
          coverageComplete: complete,
          filingPolicy: holdPolicy,
          renderFingerprint: heldRenderFingerprint(version, rendered.level, rendered.text),
          generation: proofGeneration,
        };
      },
      held: (heldLineId, hasProof) => {
        // File immediately when a call holds the answer, binding eligibility to the policy active at hold time.
        decide(true, "held-during-call", hasProof ? heldLineId : null, heldCoverageComplete ?? false, heldFilingPolicy ?? settings().replyFiling);
      },
    };
    return { kind: "tracked", filing };
  }

  private clearStorageRetry(requestId: string): void {
    const existing = this.storageRetries.get(requestId);
    if (!existing) return;
    this.timers.clear(existing.timer);
    this.storageRetries.delete(requestId);
  }

  private clearFailurePersistRetry(requestId: string): void {
    const existing = this.failurePersistRetries.get(requestId);
    if (!existing) return;
    this.timers.clear(existing.timer);
    this.failurePersistRetries.delete(requestId);
  }

  private scheduleFailureRecordPersist(requestId: string, authorName: string, failedAt: number, generation: number, attempt = 0): void {
    if (!this.enabled || this.generation !== generation) return;
    const delayMs = FAILURE_PERSIST_DELAYS_MS[attempt];
    if (delayMs === undefined) return;
    this.clearFailurePersistRetry(requestId);
    if (this.failurePersistRetries.size >= MAX_REPLY_DELIVERY_FAILURES) {
      const oldest = this.failurePersistRetries.keys().next().value;
      if (oldest !== undefined) this.clearFailurePersistRetry(oldest);
    }
    const timer = this.timers.set(() => {
      const current = this.failurePersistRetries.get(requestId);
      if (!current || current.generation !== this.generation || !this.enabled) {
        this.clearFailurePersistRetry(requestId);
        return;
      }
      this.failurePersistRetries.delete(requestId);
      // Only persist if the notice is still live and undismissed in memory.
      if (!this.registry.voiceReplyDeliveryFailuresNow().some(item => item.id === requestId)) return;
      if (recordStorageFailure(requestId, authorName, failedAt)) {
        clearPendingSaveFailureFence(requestId);
      } else {
        this.scheduleFailureRecordPersist(requestId, authorName, failedAt, generation, attempt + 1);
      }
    }, delayMs);
    this.failurePersistRetries.set(requestId, { timer, generation });
  }

  private publishStorageFailure(requestId: string, sessionId: string, authorName: string): void {
    const now = this.now();
    this.registry.upsertVoiceReplyFailure({
      id: requestId,
      sessionId,
      authorName,
      reason: "storage-failed",
      failedAt: now,
    });
    if (!recordStorageFailure(requestId, authorName, now)) {
      // Persist the content-free fallback immediately so a restart before the notice-persistence
      // retry still restores the delivery failure in the restarted Inbox snapshot.
      recordPendingSaveFailureFence({ requestId, sessionId, authorName, failedAt: now });
      this.scheduleFailureRecordPersist(requestId, authorName, now, this.generation);
    }
  }

  private scheduleStorageRetry(
    requestId: string,
    sessionId: string,
    authorName: string,
    generation: number,
    deadline: number,
    work: () => boolean,
    attempt = 0,
    heldFiling?: PendingHeldFiling,
  ): void {
    if (!this.enabled || this.generation !== generation) return;
    const delayMs = STORAGE_RETRY_DELAYS_MS[attempt];
    if (delayMs === undefined || this.now() + delayMs > deadline) {
      this.clearStorageRetry(requestId);
      this.publishStorageFailure(requestId, sessionId, authorName);
      return;
    }
    this.clearStorageRetry(requestId);
    if (this.storageRetries.size >= MAX_REPLY_DELIVERY_FAILURES) {
      const oldest = this.storageRetries.entries().next().value;
      if (oldest !== undefined) {
        const [evictedId, evicted] = oldest;
        this.clearStorageRetry(evictedId);
        // Dropping a pending retry before it can save must still surface a delivery failure notice.
        this.publishStorageFailure(evictedId, evicted.sessionId, evicted.authorName);
      }
    }
    const timer = this.timers.set(() => {
      const current = this.storageRetries.get(requestId);
      if (!current || current.generation !== this.generation || !this.enabled) {
        this.clearStorageRetry(requestId);
        return;
      }
      this.storageRetries.delete(requestId);
      if (this.now() > deadline) {
        this.publishStorageFailure(requestId, sessionId, authorName);
        return;
      }
      try {
        if (work()) {
          this.registry.removeVoiceReplyFailure(requestId);
        } else {
          this.publishStorageFailure(requestId, sessionId, authorName);
        }
      } catch (error) {
        console.warn("[voice-replies] storage retry failed:", error instanceof Error ? error.message : String(error));
        this.scheduleStorageRetry(requestId, sessionId, authorName, generation, deadline, work, attempt + 1, heldFiling);
      }
    }, delayMs);
    this.storageRetries.set(requestId, {
      timer,
      generation,
      deadline,
      attempt,
      sessionId,
      authorName,
      ...(heldFiling ? { heldFiling } : {}),
    });
  }

  /**
   * Dismiss one content-free storage failure notice across all open windows and restarts.
   * Persists dismissal durably (to SQLite when a durable notice row exists, or by removing the
   * fallback file entry otherwise) BEFORE removing the live notice so a failed persistence write
   * never reports success or hides a notice that would reappear on restart.
   */
  dismissFailure(requestId: string): boolean {
    if (!this.enabled) return false;
    const inRegistry = this.registry.voiceReplyDeliveryFailuresNow().some(item => item.id === requestId);
    const durableExists = !!openDb().prepare(
      `SELECT 1 FROM operator_request_deliveries
       WHERE request_id = ? AND reply_outcome = 'storage-failed' AND reply_failure_dismissed_at IS NULL LIMIT 1`,
    ).get(requestId);
    if (durableExists) {
      const updated = openDb().prepare(
        `UPDATE operator_request_deliveries
         SET reply_failure_dismissed_at = ?
         WHERE request_id = ? AND reply_outcome = 'storage-failed' AND reply_failure_dismissed_at IS NULL`,
      ).run(this.now(), requestId).changes > 0;
      if (!updated && !inRegistry) return false;
    }
    const fenceResult = clearPendingSaveFailureFence(requestId);
    if (fenceResult === "failed" && !durableExists) {
      if (!inRegistry) return false;
      throw new Error("Could not persist delivery failure dismissal");
    }
    if (!inRegistry && !durableExists && fenceResult === "absent") return false;
    // Cancel only the notice's own persistence retry; leave any active Reply filing retry running.
    this.clearFailurePersistRetry(requestId);
    this.registry.removeVoiceReplyFailure(requestId);
    return true;
  }

  /** Nothing will file for this request: its staged versions are deleted now. */
  private drop(requestId: string, diagnostic?: ReplyDiagnosticOutcome): null {
    this.discard(requestId);
    clearPendingSaveFailureFence(requestId);
    if (diagnostic) recordDiagnostic(requestId, diagnostic, this.now());
    return null;
  }

  private discard(requestId: string): void {
    const deleted = secure(d => d.prepare("DELETE FROM voice_replies WHERE request_id = ? AND state IN ('staged', 'awaiting-outcome')").run(requestId).changes);
    if (deleted) this.emptyWalSoon();
  }

  /**
   * Whether a legacy substitution candidate report (written with `request_link_source IS NULL`
   * when `focused-inbox` is off) stands in for this request. Verified Phase 4 links carry
   * `request_link_source IS NOT NULL` and never suppress a pending supplemental Reply even if
   * `focused-inbox` is later turned off before that Reply settles.
   */
  private reportBound(requestId: string): boolean {
    return !!openDb()
      .prepare("SELECT 1 FROM reports WHERE request_id = ? AND request_link_source IS NULL LIMIT 1")
      .get(requestId);
  }

  /**
   * Whether a typed request was cued: its start or final line was handed to a listener. Decided at
   * filing, after the final line had its chance, from the claims ledger that records every handoff.
   */
  private cued(requestId: string, speakerKey: string): boolean {
    return !!openDb().prepare("SELECT 1 FROM voice_announcements WHERE event_key IN (?, ?) AND handed_at IS NOT NULL LIMIT 1")
      .get(announcementKey.start(speakerKey, requestId), announcementKey.final(speakerKey, requestId));
  }

  /**
   * Whether a request is in the current scope: a voice request always, a typed one under `all`, or
   * under `voice-and-cued` once one of its lines was handed off. A reply sent from a Reply inherits:
   * it is in scope whenever the Reply it answers is (`inheritsScope`).
   */
  private inScope(requestId: string, channel: string | null, speakerKey: string | null, depth = 0): boolean {
    const scope = settings().replyScope;
    if (channel === "voice" || scope === "all") return true;
    if (scope === "voice-and-cued" && !!speakerKey && this.cued(requestId, speakerKey)) return true;
    return this.inheritsScope(requestId, depth);
  }

  /**
   * Whether this request is a reply sent from a Reply (its `reply_request_id`) whose own request is
   * in scope now. Followed up a chain of replies to Replies, so the answer to an inbox reply to a
   * filed answer to an inbox reply still files. A Reply deleted at its cap passes nothing on.
   */
  private inheritsScope(requestId: string, depth = 0): boolean {
    if (depth >= SCOPE_CHAIN_LIMIT) return false;
    const parent = openDb().prepare("SELECT request_id, channel, speaker_key FROM voice_replies WHERE reply_request_id = ? LIMIT 1")
      .get(requestId) as { request_id: string; channel: string | null; speaker_key: string | null } | undefined;
    return !!parent && this.inScope(parent.request_id, parent.channel, parent.speaker_key, depth + 1);
  }

  /**
   * Subscribe to newly filed Replies (never fires on startup restore, restart recovery, unmute,
   * or feature-flag re-enable). Used by the Phase 5 automatic summary scheduler.
   */
  onReplyFiled(listener: (reply: VoiceReplyItem) => void): () => void {
    this.replyFiledListeners.add(listener);
    return () => { this.replyFiledListeners.delete(listener); };
  }

  /**
   * Read server-only summary eligibility metadata (`summary_epoch`, opaque `provider_provenance`,
   * `provider_runner`) for a bounded set of Reply request IDs. Never sent to the browser.
   */
  replySummaryMetadata(requestIds: readonly string[]): Map<string, ReplySummaryMetadata> {
    const out = new Map<string, ReplySummaryMetadata>();
    if (!requestIds.length) return out;
    const placeholders = requestIds.map(() => "?").join(", ");
    const rows = openDb().prepare(
      `SELECT request_id, summary_epoch, provider_provenance, provider_runner
       FROM voice_replies WHERE request_id IN (${placeholders})`,
    ).all(...requestIds) as Array<{
      request_id: string;
      summary_epoch: number | null;
      provider_provenance: string | null;
      provider_runner: string | null;
    }>;
    for (const row of rows) {
      const runner = row.provider_runner === "claude" || row.provider_runner === "codex" || row.provider_runner === "gemini"
        ? row.provider_runner
        : null;
      out.set(row.request_id, {
        requestId: row.request_id,
        summaryEpoch: row.summary_epoch === null ? null : Number(row.summary_epoch),
        providerProvenance: row.provider_provenance,
        providerRunner: runner,
      });
    }
    return out;
  }

  /** File a confirmed row, or discard it when it is out of scope or (with Focused Inbox off) a report stands in. */
  private fileRow(
    requestId: string,
    meta: {
      reason?: ReplyDeliveryReason;
      filingPolicy?: ReplyFilingMode;
      coverageComplete?: boolean;
      heldLineId?: string | null;
      triggerSummary?: boolean;
    } = {},
  ): void {
    const row = readRow(requestId);
    if (!row || (row.state !== "staged" && row.state !== "awaiting-outcome") || row.confirmed_at === null) return;
    if (isRowInvalidatedByDisabledFence(requestId, row.confirmed_at ?? row.staged_at)) {
      this.discard(requestId);
      clearDisabledReplyFence([requestId]);
      return;
    }
    if (!this.inScope(requestId, row.channel, row.speaker_key)) {
      this.discard(requestId);
      recordDiagnostic(requestId, "out-of-scope", this.now());
      return;
    }
    if (!focusedInboxEnabled() && this.reportBound(requestId)) {
      this.discard(requestId);
      recordDiagnostic(requestId, "report-bound", this.now());
      return;
    }
    const filingPolicy = meta.filingPolicy ?? (row.filing_policy === "always" || row.filing_policy === "unspoken" ? row.filing_policy : settings().replyFiling);
    const coverageComplete = meta.coverageComplete === undefined ? row.coverage_complete : Number(meta.coverageComplete);
    const reason = meta.reason ?? validDeliveryReason(row.delivery_reason);
    const heldLineId = meta.heldLineId === undefined ? row.held_line_id : meta.heldLineId;
    const now = this.now();
    const filed = openDb().prepare(`UPDATE voice_replies
      SET state = 'filed', filed_at = ?, outcome_deadline = NULL,
          filing_policy = COALESCE(?, filing_policy),
          coverage_complete = COALESCE(?, coverage_complete),
          delivery_reason = COALESCE(?, delivery_reason),
          held_line_id = ?
      WHERE request_id = ? AND state IN ('staged', 'awaiting-outcome') RETURNING *`)
      .get(now, filingPolicy, coverageComplete, reason, heldLineId, requestId) as Row | undefined;
    if (filed) {
      this.clearFailurePersistRetry(requestId);
      clearPendingSaveFailureFence(requestId);
      this.registry.removeVoiceReplyFailure(requestId);
      const published = item(filed);
      this.registry.upsertVoiceReply(published);
      recordDiagnostic(requestId, heldLineId ? "filed-held" : "filed", now);
      if (meta.triggerSummary !== false && reason !== "restart-recovery") {
        for (const listener of this.replyFiledListeners) {
          try { listener(published); }
          catch (error) { console.warn("[voice-replies] replyFiled listener failed:", error instanceof Error ? error.message : String(error)); }
        }
      }
    }
  }

  private clearHeldClearRetry(requestId: string): void {
    const existing = this.heldClearRetries.get(requestId);
    if (!existing) return;
    this.timers.clear(existing.timer);
    this.heldClearRetries.delete(requestId);
  }

  private clearDiscardRetry(requestId: string): void {
    const existing = this.discardRetries.get(requestId);
    if (!existing) return;
    this.timers.clear(existing.timer);
    this.discardRetries.delete(requestId);
  }

  private scheduleDiscardRetry(requestId: string, finishedAt: number, generation: number, attempt = 0): void {
    if (!this.enabled || this.generation !== generation) return;
    const delayMs = STORAGE_RETRY_DELAYS_MS[attempt];
    if (delayMs === undefined) {
      this.clearDiscardRetry(requestId);
      return;
    }
    this.clearDiscardRetry(requestId);
    if (this.discardRetries.size >= MAX_REPLY_DELIVERY_FAILURES) {
      const oldest = this.discardRetries.keys().next().value;
      if (oldest !== undefined) this.clearDiscardRetry(oldest);
    }
    const timer = this.timers.set(() => {
      const current = this.discardRetries.get(requestId);
      if (!current || current.generation !== this.generation || !this.enabled) {
        this.clearDiscardRetry(requestId);
        return;
      }
      this.discardRetries.delete(requestId);
      const diagSaved = recordDiagnostic(requestId, "playback-finished", finishedAt);
      try {
        this.discard(requestId);
        clearImmediateCompletionFence(requestId);
      } catch (error) {
        console.warn("[voice-replies] discard retry failed:", error instanceof Error ? error.message : String(error));
        if (!diagSaved) recordImmediateCompletionFence(requestId, finishedAt);
        this.scheduleDiscardRetry(requestId, finishedAt, generation, attempt + 1);
      }
    }, delayMs);
    this.discardRetries.set(requestId, { timer, generation });
  }

  private clearProofCleanupTimer(): void {
    if (this.proofCleanupTimer !== undefined) this.timers.clear(this.proofCleanupTimer);
    this.proofCleanupTimer = undefined;
  }

  private clearStaleHeldLinks(minEpoch?: number): boolean {
    try {
      if (minEpoch !== undefined) {
        openDb().prepare(`UPDATE voice_replies
          SET held_line_id = NULL
          WHERE held_line_id IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM voice_call_holds h
              WHERE h.id = voice_replies.held_line_id
                AND h.reply_request_id = voice_replies.request_id
                AND COALESCE(h.reply_proof_epoch, 0) >= ?
            )`).run(minEpoch);
      } else {
        openDb().exec("UPDATE voice_replies SET held_line_id = NULL WHERE held_line_id IS NOT NULL");
      }
      return true;
    } catch (error) {
      console.warn("[voice-replies] proof link cleanup failed:", error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  private deleteInvalidatedUnfiledReplies(requestIds: readonly string[], beforeAt: number | null): boolean {
    if (!requestIds.length && beforeAt === null) return true;
    try {
      let deleted = 0;
      if (requestIds.length) {
        const placeholders = requestIds.map(() => "?").join(", ");
        deleted += Number(secure(d => d.prepare(
          `DELETE FROM voice_replies WHERE state IN ('staged', 'awaiting-outcome') AND request_id IN (${placeholders})`,
        ).run(...requestIds).changes));
      }
      if (beforeAt !== null) {
        deleted += Number(secure(d => d.prepare(
          "DELETE FROM voice_replies WHERE state IN ('staged', 'awaiting-outcome') AND COALESCE(confirmed_at, staged_at, 0) <= ?",
        ).run(beforeAt).changes));
      }
      if (deleted > 0) this.emptyWalSoon();
      clearDisabledReplyFence(beforeAt === null ? requestIds : undefined);
      return true;
    } catch (error) {
      console.warn("[voice-replies] invalidated unfiled cleanup failed:", error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  private scheduleProofCleanupRetry(beforeEpoch?: number, attempt = 0): void {
    const delayMs = FAILURE_PERSIST_DELAYS_MS[attempt];
    if (delayMs === undefined) return;
    this.clearProofCleanupTimer();
    const expectedProofGen = this.proofGeneration;
    this.proofCleanupTimer = this.timers.set(() => {
      this.proofCleanupTimer = undefined;
      if (this.proofGeneration !== expectedProofGen) return;
      const holdsOk = beforeEpoch === undefined
        ? true
        : this.options.callHolds?.().retryPendingProofCleanup?.(beforeEpoch) !== false;
      const repliesOk = beforeEpoch === undefined ? true : this.clearStaleHeldLinks(beforeEpoch);
      const disabledFence = readDisabledReplyFence();
      const unfiledOk = this.deleteInvalidatedUnfiledReplies([...disabledFence.requestIds], disabledFence.beforeAt);
      if (!holdsOk || !repliesOk || !unfiledOk) {
        this.scheduleProofCleanupRetry(beforeEpoch, attempt + 1);
      }
    }, delayMs);
  }

  /**
   * Single shared validator matching a server-only HeldLineProof and HeldLine against a
   * `voice_replies` row (version, fingerprint, conversation key, speaker, longest supplied version,
   * exact stored text and spoken level).
   */
  private proofMatchesRow(row: Row, line: HeldLine, proof: HeldLineProof): boolean {
    if (proof.spokenVersion !== "takeaway" && proof.spokenVersion !== "spoken-answer") return false;
    const expectedFingerprint = heldRenderFingerprint(proof.spokenVersion, line.level ?? null, line.text);
    if (expectedFingerprint !== proof.renderFingerprint) return false;
    if (!row.conversation_key || row.conversation_key !== proof.conversationKey) return false;
    if (row.speaker_key !== line.speaker) return false;
    if (longestSuppliedVersion(versionsOf(row)) !== proof.spokenVersion) return false;
    const storedText = proof.spokenVersion === "spoken-answer"
      ? spokenAnswerLine(row.spoken_answer, row.spoken_level)
      : directAnswerLine(row.takeaway);
    const storedLevel = proof.spokenVersion === "spoken-answer" ? longAnswerLevel(row.spoken_level) : null;
    return Boolean(storedText && storedText === line.text && storedLevel === (line.level ?? null));
  }

  private validatedHoldForRow(row: Row): { line: HeldLine; proof: HeldLineProof } | null {
    if (!focusedInboxEnabled()) return null;
    const match = this.options.callHolds?.().proofForRequest?.(row.request_id) ?? null;
    if (!match) return null;
    const { line, proof } = match;
    // For already-filed rows, the row's filing_policy reflects the hold-time decision; for unfiled
    // confirmed rows whose filing UPDATE failed, proof.filingPolicy is the authoritative hold-time policy.
    if (row.state === "filed" && row.filing_policy && row.filing_policy !== proof.filingPolicy) return null;
    if (!this.proofMatchesRow(row, line, proof)) return null;
    return match;
  }

  private clearFiledFromHeldPlayback(
    requestId: string,
    conversationKey: string,
    heldLineId: string,
    at: number,
    emitRemoval: boolean,
  ): boolean {
    const cutoff = this.now() - settings().replyRetentionDays * REPLY_DAY_MS;
    const changed = openDb().prepare(`UPDATE voice_replies
      SET state = 'handled', handled_at = ?, handled_by = 'held-playback', held_line_id = NULL
      WHERE request_id = ?
        AND state = 'filed'
        AND filing_policy = 'unspoken'
        AND coverage_complete = 1
        AND conversation_key = ?
        AND held_line_id = ?
        AND follow_up_task_id IS NULL
        AND reply_request_id IS NULL
        AND filed_at > ?`)
      .run(at, requestId, conversationKey, heldLineId, cutoff).changes > 0;
    if (!changed) return false;
    this.clearHeldClearRetry(requestId);
    recordDiagnostic(requestId, "handled-held-playback", at);
    this.options.callHolds?.().clearProofForRequests([requestId]);
    // Emit removal only after SQLite persistence succeeded.
    if (emitRemoval) this.registry.removeVoiceReply(requestId, "held-playback");
    return true;
  }

  private scheduleHeldClearRetry(
    requestId: string,
    conversationKey: string,
    heldLineId: string,
    finishedAt: number,
    proofGen: number,
    attempt = 0,
  ): void {
    if (!this.enabled || !focusedInboxEnabled() || this.proofGeneration !== proofGen) return;
    const delayMs = STORAGE_RETRY_DELAYS_MS[attempt];
    if (delayMs === undefined) {
      this.clearHeldClearRetry(requestId);
      return;
    }
    this.clearHeldClearRetry(requestId);
    if (this.heldClearRetries.size >= MAX_REPLY_DELIVERY_FAILURES) {
      const oldest = this.heldClearRetries.keys().next().value;
      if (oldest !== undefined) this.clearHeldClearRetry(oldest);
    }
    const timer = this.timers.set(() => {
      const current = this.heldClearRetries.get(requestId);
      if (!current || current.proofGeneration !== this.proofGeneration || !this.enabled || !focusedInboxEnabled()) {
        this.clearHeldClearRetry(requestId);
        return;
      }
      this.heldClearRetries.delete(requestId);
      try {
        this.clearFiledFromHeldPlayback(requestId, conversationKey, heldLineId, finishedAt, true);
      } catch (error) {
        console.warn("[voice-replies] held-clear retry failed:", error instanceof Error ? error.message : String(error));
        this.scheduleHeldClearRetry(requestId, conversationKey, heldLineId, finishedAt, proofGen, attempt + 1);
      }
    }, delayMs);
    this.heldClearRetries.set(requestId, { timer, proofGeneration: proofGen });
  }

  private scheduleHeldUnfiledSettleRetry(
    requestId: string,
    conversationKey: string,
    finishedAt: number,
    proofGen: number,
    attempt = 0,
  ): void {
    if (!this.enabled || !focusedInboxEnabled() || this.proofGeneration !== proofGen) return;
    const delayMs = STORAGE_RETRY_DELAYS_MS[attempt];
    if (delayMs === undefined) {
      this.clearHeldClearRetry(requestId);
      return;
    }
    this.clearHeldClearRetry(requestId);
    if (this.heldClearRetries.size >= MAX_REPLY_DELIVERY_FAILURES) {
      const oldest = this.heldClearRetries.keys().next().value;
      if (oldest !== undefined) this.clearHeldClearRetry(oldest);
    }
    const timer = this.timers.set(() => {
      const current = this.heldClearRetries.get(requestId);
      if (!current || current.proofGeneration !== this.proofGeneration || !this.enabled || !focusedInboxEnabled()) {
        this.clearHeldClearRetry(requestId);
        return;
      }
      this.heldClearRetries.delete(requestId);
      try {
        this.settlePendingHeldPlayback(requestId, conversationKey, finishedAt);
      } catch (error) {
        console.warn("[voice-replies] held-settle retry failed:", error instanceof Error ? error.message : String(error));
        this.scheduleHeldUnfiledSettleRetry(requestId, conversationKey, finishedAt, proofGen, attempt + 1);
      }
    }, delayMs);
    this.heldClearRetries.set(requestId, { timer, proofGeneration: proofGen });
  }

  private scheduleStartupReconcileRetry(
    requestId: string,
    reconcile: () => boolean,
    generation: number,
    attempt = 0,
    trackForRollback = true,
  ): void {
    if (!this.enabled || this.generation !== generation) return;
    if (trackForRollback) this.deferredStartupReconciles.add(requestId);
    const delayMs = STORAGE_RETRY_DELAYS_MS[attempt];
    if (delayMs === undefined) {
      // Do not file on retry exhaustion: a failed reconciliation does not establish ineligibility,
      // so retain the durable completion (and deferredStartupReconciles entry) instead of risking a duplicate.
      this.clearHeldClearRetry(requestId);
      return;
    }
    this.clearHeldClearRetry(requestId);
    const timer = this.timers.set(() => {
      const current = this.heldClearRetries.get(requestId);
      if (!current || !this.enabled || this.generation !== generation) {
        this.clearHeldClearRetry(requestId);
        return;
      }
      this.heldClearRetries.delete(requestId);
      try {
        if (reconcile()) {
          this.deferredStartupReconciles.delete(requestId);
        } else {
          // Completion did not qualify or Focused Inbox turned off; resume ordinary filing if unfiled.
          this.deferredStartupReconciles.delete(requestId);
          this.fileRow(requestId, { reason: "restart-recovery" });
        }
      } catch (error) {
        console.warn("[voice-replies] reconcile-held retry failed:", error instanceof Error ? error.message : String(error));
        this.scheduleStartupReconcileRetry(requestId, reconcile, generation, attempt + 1, trackForRollback);
      }
    }, delayMs);
    this.heldClearRetries.set(requestId, { timer, proofGeneration: this.proofGeneration });
  }

  private reconcileVerifiedHeldAtStartup(): Set<string> {
    const deferred = new Set<string>();
    if (!focusedInboxEnabled()) return deferred;
    const completions = this.options.callHolds?.().verifiedCompletions?.() ?? [];
    const detached = this.options.callHolds?.().detachedVerifiedCompletions?.() ?? [];
    if (!completions.length && !detached.length) return deferred;
    const cutoff = this.now() - settings().replyRetentionDays * REPLY_DAY_MS;
    const seenRequestIds = new Set<string>();
    for (const { line, proof, finishedAt } of completions) {
      seenRequestIds.add(proof.requestId);
      const reconcileAttached = (): boolean => {
        if (!focusedInboxEnabled()) return false;
        if (proof.filingPolicy !== "unspoken" || !proof.coverageComplete) return false;
        const row = readRow(proof.requestId);
        if (!row) return true;
        if (row.follow_up_task_id !== null || row.reply_request_id !== null) return false;
        if (!this.proofMatchesRow(row, line, proof)) return false;
        if ((row.state === "staged" || row.state === "awaiting-outcome") && row.confirmed_at !== null) {
          if (row.confirmed_at <= cutoff) return false;
          this.settlePendingHeldPlayback(proof.requestId, proof.conversationKey, finishedAt);
          return true;
        }
        if (
          row.state === "filed"
          && row.filed_at !== null
          && row.filed_at > cutoff
          && row.filing_policy === "unspoken"
          && row.coverage_complete === 1
          && row.held_line_id === line.id
        ) {
          this.clearFiledFromHeldPlayback(proof.requestId, proof.conversationKey, line.id, finishedAt, true);
          return true;
        }
        return false;
      };
      let row: Row | undefined;
      try {
        if (proof.filingPolicy !== "unspoken" || !proof.coverageComplete) continue;
        row = readRow(proof.requestId);
        if (!row) continue;
        if (row.follow_up_task_id !== null || row.reply_request_id !== null) continue;
        if (!this.proofMatchesRow(row, line, proof)) continue;
      } catch (error) {
        console.warn("[voice-replies] reconcile-held read failed:", error instanceof Error ? error.message : String(error));
        deferred.add(proof.requestId);
        this.scheduleStartupReconcileRetry(proof.requestId, reconcileAttached, this.generation);
        continue;
      }

      if ((row.state === "staged" || row.state === "awaiting-outcome") && row.confirmed_at !== null) {
        if (row.confirmed_at <= cutoff) continue;
        try {
          this.settlePendingHeldPlayback(proof.requestId, proof.conversationKey, finishedAt);
        } catch (error) {
          console.warn("[voice-replies] reconcile-held settle failed:", error instanceof Error ? error.message : String(error));
          deferred.add(proof.requestId);
          const proofGen = this.proofGeneration;
          const heldFiling: PendingHeldFiling = {
            heldLineId: line.id,
            filingPolicy: proof.filingPolicy,
            coverageComplete: true,
            proofGeneration: proofGen,
            settledAt: finishedAt,
            settledConversationKey: proof.conversationKey,
          };
          this.scheduleStorageRetry(
            row.request_id,
            row.session_id,
            author(row).name,
            this.generation,
            this.now() + STORAGE_RETRY_WINDOW_MS,
            () => {
              if (
                heldFiling.settledAt !== null
                && heldFiling.settledConversationKey
                && focusedInboxEnabled()
                && heldFiling.proofGeneration === this.proofGeneration
              ) {
                return this.settlePendingHeldPlayback(row.request_id, heldFiling.settledConversationKey, heldFiling.settledAt);
              }
              const liveHeldLineId = focusedInboxEnabled() && heldFiling.proofGeneration === this.proofGeneration
                ? heldFiling.heldLineId
                : null;
              this.fileRow(row.request_id, {
                reason: "held-during-call",
                filingPolicy: proof.filingPolicy,
                coverageComplete: true,
                heldLineId: liveHeldLineId,
              });
              return true;
            },
            0,
            heldFiling,
          );
        }
        continue;
      }

      if (
        row.state === "filed"
        && row.filed_at !== null
        && row.filed_at > cutoff
        && row.filing_policy === "unspoken"
        && row.coverage_complete === 1
        && row.held_line_id === line.id
      ) {
        try {
          this.clearFiledFromHeldPlayback(proof.requestId, proof.conversationKey, line.id, finishedAt, false);
        } catch (error) {
          console.warn("[voice-replies] reconcile-held clear failed:", error instanceof Error ? error.message : String(error));
          this.scheduleHeldClearRetry(proof.requestId, proof.conversationKey, line.id, finishedAt, this.proofGeneration);
        }
      }
    }

    // Reconcile verified completions whose played audio row already left voice_call_holds (e.g.,
    // when a subsequent call started before the Reply clearance retry succeeded).
    for (const entry of detached) {
      if (seenRequestIds.has(entry.requestId)) continue;
      const reconcileDetached = (): boolean => {
        if (!focusedInboxEnabled()) return false;
        const row = readRow(entry.requestId);
        if (!row || row.state === "handled") {
          this.options.callHolds?.().clearProofForRequests([entry.requestId]);
          return true;
        }
        if (!row.conversation_key || row.conversation_key !== entry.conversationKey) return false;
        if (row.follow_up_task_id !== null || row.reply_request_id !== null) return false;
        if ((row.state === "staged" || row.state === "awaiting-outcome") && row.confirmed_at !== null) {
          if (row.confirmed_at <= cutoff) return false;
          this.settlePendingHeldPlayback(entry.requestId, entry.conversationKey, entry.finishedAt);
          return true;
        }
        if (
          row.state === "filed"
          && row.filed_at !== null
          && row.filed_at > cutoff
          && row.filing_policy === "unspoken"
          && row.coverage_complete === 1
          && row.held_line_id === entry.heldLineId
        ) {
          this.clearFiledFromHeldPlayback(entry.requestId, entry.conversationKey, entry.heldLineId, entry.finishedAt, true);
          return true;
        }
        return false;
      };
      let row: Row | undefined;
      try {
        row = readRow(entry.requestId);
      } catch (error) {
        console.warn("[voice-replies] reconcile-detached read failed:", error instanceof Error ? error.message : String(error));
        deferred.add(entry.requestId);
        this.scheduleStartupReconcileRetry(entry.requestId, reconcileDetached, this.generation);
        continue;
      }
      if (!row || row.state === "handled") {
        this.options.callHolds?.().clearProofForRequests([entry.requestId]);
        continue;
      }
      if (!row.conversation_key || row.conversation_key !== entry.conversationKey) continue;
      if (row.follow_up_task_id !== null || row.reply_request_id !== null) continue;
      if ((row.state === "staged" || row.state === "awaiting-outcome") && row.confirmed_at !== null) {
        if (row.confirmed_at <= cutoff) continue;
        try {
          this.settlePendingHeldPlayback(entry.requestId, entry.conversationKey, entry.finishedAt);
        } catch (error) {
          console.warn("[voice-replies] reconcile-detached settle failed:", error instanceof Error ? error.message : String(error));
          deferred.add(entry.requestId);
          const proofGen = this.proofGeneration;
          const heldFiling: PendingHeldFiling = {
            heldLineId: entry.heldLineId,
            filingPolicy: "unspoken",
            coverageComplete: true,
            proofGeneration: proofGen,
            settledAt: entry.finishedAt,
            settledConversationKey: entry.conversationKey,
          };
          this.scheduleStorageRetry(
            row.request_id,
            row.session_id,
            author(row).name,
            this.generation,
            this.now() + STORAGE_RETRY_WINDOW_MS,
            () => {
              if (
                heldFiling.settledAt !== null
                && heldFiling.settledConversationKey
                && focusedInboxEnabled()
                && heldFiling.proofGeneration === this.proofGeneration
              ) {
                return this.settlePendingHeldPlayback(row.request_id, heldFiling.settledConversationKey, heldFiling.settledAt);
              }
              this.fileRow(row.request_id, {
                reason: "held-during-call",
                filingPolicy: "unspoken",
                coverageComplete: true,
                heldLineId: null,
              });
              return true;
            },
            0,
            heldFiling,
          );
        }
        continue;
      }
      if (
        row.state === "filed"
        && row.filed_at !== null
        && row.filed_at > cutoff
        && row.filing_policy === "unspoken"
        && row.coverage_complete === 1
        && row.held_line_id === entry.heldLineId
      ) {
        try {
          this.clearFiledFromHeldPlayback(entry.requestId, entry.conversationKey, entry.heldLineId, entry.finishedAt, false);
        } catch (error) {
          console.warn("[voice-replies] reconcile-detached clear failed:", error instanceof Error ? error.message : String(error));
          this.scheduleHeldClearRetry(entry.requestId, entry.conversationKey, entry.heldLineId, entry.finishedAt, this.proofGeneration);
        }
      }
    }
    return deferred;
  }

  private immediatePlaybackFinishedAt(requestId: string): { kind: "finished"; finishedAt: number } | { kind: "none" } | { kind: "error" } {
    try {
      const row = openDb().prepare("SELECT reply_outcome, reply_outcome_at FROM operator_request_deliveries WHERE request_id = ?")
        .get(requestId) as { reply_outcome: string | null; reply_outcome_at: number | null } | undefined;
      if (row?.reply_outcome === "playback-finished") {
        return { kind: "finished", finishedAt: typeof row.reply_outcome_at === "number" ? row.reply_outcome_at : this.now() };
      }
      const fenceTime = immediateCompletionFenceTime(requestId);
      return fenceTime !== null ? { kind: "finished", finishedAt: fenceTime } : { kind: "none" };
    } catch {
      /* Fall back to the content-free completion fence if SQLite cannot be read; if absent there too, treat as unreadable. */
      const fenceTime = immediateCompletionFenceTime(requestId);
      return fenceTime !== null ? { kind: "finished", finishedAt: fenceTime } : { kind: "error" };
    }
  }

  private fileAwaitingAtStartup(skipRequestIds: ReadonlySet<string> = new Set()): void {
    // Recover both awaiting-outcome rows and confirmed staged rows (e.g. if the awaiting-outcome
    // UPDATE failed or the daemon crashed between confirmation and wait()). Unconfirmed staging
    // rows have confirmed_at IS NULL and stay untouched, except rows invalidated by a prior
    // voice-inbox-replies disable whose DELETE failed.
    const disabledFence = readDisabledReplyFence();
    const hasDisabledFence = disabledFence.requestIds.size > 0 || disabledFence.beforeAt !== null;
    const isInvalidatedByToggle = (row: Row): boolean =>
      disabledFence.requestIds.has(row.request_id)
      || (disabledFence.beforeAt !== null && (row.confirmed_at ?? row.staged_at ?? 0) <= disabledFence.beforeAt);
    const awaiting = openDb().prepare(
      "SELECT * FROM voice_replies WHERE state = 'awaiting-outcome' OR (state = 'staged' AND confirmed_at IS NOT NULL)",
    ).all() as unknown as Row[];
    let needsDisabledRetry = false;
    for (const row of awaiting) {
      if (skipRequestIds.has(row.request_id)) continue;
      // Replies confirmed before a voice-inbox-replies disable whose DELETE failed must never file
      // on restart; finish deleting them while leaving post-reenable rows eligible.
      if (isInvalidatedByToggle(row)) {
        try {
          this.discard(row.request_id);
          clearDisabledReplyFence([row.request_id]);
        } catch (error) {
          console.warn("[voice-replies] startup invalidated discard failed:", error instanceof Error ? error.message : String(error));
          needsDisabledRetry = true;
        }
        continue;
      }
      // If complete immediate playback already finished under unspoken and settlement writes failed
      // before restart, finish recording the diagnostic and deleting the suppressed row instead of
      // filing a duplicate Reply. If the diagnostic lookup itself cannot be read, defer filing and retry.
      const immediate = this.immediatePlaybackFinishedAt(row.request_id);
      if (immediate.kind === "error") {
        this.scheduleStartupReconcileRetry(
          row.request_id,
          () => {
            const check = this.immediatePlaybackFinishedAt(row.request_id);
            if (check.kind === "error") throw new Error("playback-finished diagnostic still unreadable");
            if (check.kind === "finished") {
              recordDiagnostic(row.request_id, "playback-finished", check.finishedAt);
              this.discard(row.request_id);
              clearImmediateCompletionFence(row.request_id);
              return true;
            }
            return false;
          },
          this.generation,
          0,
          false,
        );
        continue;
      }
      if (immediate.kind === "finished") {
        recordDiagnostic(row.request_id, "playback-finished", immediate.finishedAt);
        try {
          this.discard(row.request_id);
          clearImmediateCompletionFence(row.request_id);
        } catch (error) {
          console.warn("[voice-replies] startup discard failed:", error instanceof Error ? error.message : String(error));
          this.scheduleDiscardRetry(row.request_id, immediate.finishedAt, this.generation);
        }
        continue;
      }
      const matchedHold = this.validatedHoldForRow(row);
      const reason: ReplyDeliveryReason = matchedHold ? "held-during-call" : "restart-recovery";
      const filingPolicy: ReplyFilingMode | undefined = matchedHold?.proof.filingPolicy;
      const coverageComplete: boolean | undefined = matchedHold?.proof.coverageComplete;
      const heldLineId: string | null | undefined = matchedHold?.line.id;
      try {
        this.fileRow(row.request_id, {
          reason,
          ...(filingPolicy !== undefined ? { filingPolicy } : {}),
          ...(coverageComplete !== undefined ? { coverageComplete } : {}),
          ...(heldLineId !== undefined ? { heldLineId } : {}),
          triggerSummary: false,
        });
      } catch (error) {
        console.warn("[voice-replies] startup file failed:", error instanceof Error ? error.message : String(error));
        const proofGen = this.proofGeneration;
        const heldFiling: PendingHeldFiling | undefined = matchedHold
          ? {
              heldLineId: matchedHold.line.id,
              filingPolicy: matchedHold.proof.filingPolicy,
              coverageComplete: matchedHold.proof.coverageComplete,
              proofGeneration: proofGen,
              settledAt: null,
              settledConversationKey: null,
            }
          : undefined;
        this.scheduleStorageRetry(
          row.request_id,
          row.session_id,
          author(row).name,
          this.generation,
          this.now() + STORAGE_RETRY_WINDOW_MS,
          () => {
            if (
              heldFiling?.settledAt !== null
              && heldFiling?.settledConversationKey
              && focusedInboxEnabled()
              && heldFiling.proofGeneration === this.proofGeneration
            ) {
              return this.settlePendingHeldPlayback(row.request_id, heldFiling.settledConversationKey, heldFiling.settledAt);
            }
            const liveHeldLineId = heldFiling && focusedInboxEnabled() && heldFiling.proofGeneration === this.proofGeneration
              ? heldFiling.heldLineId
              : null;
            this.fileRow(row.request_id, {
              reason,
              ...(filingPolicy !== undefined ? { filingPolicy } : {}),
              ...(coverageComplete !== undefined ? { coverageComplete } : {}),
              ...(heldFiling ? { heldLineId: liveHeldLineId } : {}),
              triggerSummary: false,
            });
            return true;
          },
          0,
          heldFiling,
        );
      }
    }
    if (hasDisabledFence) {
      const remaining = readDisabledReplyFence();
      const cleaned = this.deleteInvalidatedUnfiledReplies([...remaining.requestIds], remaining.beforeAt);
      if (!cleaned || needsDisabledRetry) {
        this.scheduleProofCleanupRetry(undefined);
      }
    }
  }

  // ---- held playback completion ----

  /**
   * Settle a confirmed unfiled Reply whose held audio finished playing while its filing UPDATE
   * retry was still pending, preventing recovery from creating an unread duplicate.
   */
  private settlePendingHeldPlayback(requestId: string, conversationKey: string, at: number): boolean {
    const cutoff = this.now() - settings().replyRetentionDays * REPLY_DAY_MS;
    const changed = openDb().prepare(`UPDATE voice_replies
      SET state = 'handled',
          filed_at = COALESCE(filed_at, ?),
          outcome_deadline = NULL,
          filing_policy = 'unspoken',
          coverage_complete = 1,
          delivery_reason = COALESCE(delivery_reason, 'held-during-call'),
          handled_at = ?,
          handled_by = 'held-playback',
          held_line_id = NULL
      WHERE request_id = ?
        AND state IN ('staged', 'awaiting-outcome')
        AND confirmed_at IS NOT NULL
        AND confirmed_at > ?
        AND conversation_key = ?
        AND follow_up_task_id IS NULL
        AND reply_request_id IS NULL`)
      .run(at, at, requestId, cutoff, conversationKey).changes > 0;
    if (!changed) {
      const existing = readRow(requestId);
      if (existing?.state === "handled") return true;
      return false;
    }
    this.clearFailurePersistRetry(requestId);
    clearPendingSaveFailureFence(requestId);
    this.registry.removeVoiceReplyFailure(requestId);
    recordDiagnostic(requestId, "handled-held-playback", at);
    this.options.callHolds?.().clearProofForRequests([requestId]);
    return true;
  }

  /**
   * Synchronous eligibility check used by CallHoldQueue at the audio acknowledgment boundary so
   * `read_at` and `reply_playback_finished_at` commit atomically in one SQLite row update when
   * playback qualifies for verified clearance (and never under `always` or incomplete coverage).
   */
  private shouldRecordVerifiedHeldCompletion(heldLine: HeldLine, proof: HeldLineProof): boolean {
    if (!this.enabled || !focusedInboxEnabled()) return false;
    if (settings().replyFiling !== "unspoken" || proof.filingPolicy !== "unspoken") return false;
    if (!proof.coverageComplete) return false;
    if (proof.spokenVersion !== "takeaway" && proof.spokenVersion !== "spoken-answer") return false;
    if (proof.generation !== undefined && proof.generation !== this.proofGeneration) return false;
    return heldRenderFingerprint(proof.spokenVersion, heldLine.level ?? null, heldLine.text) === proof.renderFingerprint;
  }

  private scheduleHeldPlaybackRetry(
    heldLine: HeldLine,
    proof: HeldLineProof,
    finishedAt: number,
    proofGen: number,
    attempt = 0,
  ): void {
    if (!this.enabled || !focusedInboxEnabled() || this.proofGeneration !== proofGen) return;
    const delayMs = STORAGE_RETRY_DELAYS_MS[attempt];
    if (delayMs === undefined) {
      this.clearHeldClearRetry(proof.requestId);
      return;
    }
    this.clearHeldClearRetry(proof.requestId);
    if (this.heldClearRetries.size >= MAX_REPLY_DELIVERY_FAILURES) {
      const oldest = this.heldClearRetries.keys().next().value;
      if (oldest !== undefined) this.clearHeldClearRetry(oldest);
    }
    const timer = this.timers.set(() => {
      const current = this.heldClearRetries.get(proof.requestId);
      if (!current || current.proofGeneration !== this.proofGeneration || !this.enabled || !focusedInboxEnabled()) {
        this.clearHeldClearRetry(proof.requestId);
        return;
      }
      this.heldClearRetries.delete(proof.requestId);
      if (proof.generation !== undefined && proof.generation !== this.proofGeneration) return;
      if (proof.filingPolicy !== "unspoken" || !proof.coverageComplete) return;
      try {
        this.settleVerifiedHeldRow(heldLine, proof, finishedAt);
      } catch (error) {
        console.warn("[voice-replies] held-playback retry failed:", error instanceof Error ? error.message : String(error));
        this.scheduleHeldPlaybackRetry(heldLine, proof, finishedAt, proofGen, attempt + 1);
      }
    }, delayMs);
    this.heldClearRetries.set(proof.requestId, { timer, proofGeneration: proofGen });
  }

  private settleVerifiedHeldRow(heldLine: HeldLine, proof: HeldLineProof, now: number): boolean {
    const row = readRow(proof.requestId);
    if (!row) return false;
    const cutoff = this.now() - settings().replyRetentionDays * REPLY_DAY_MS;
    if (row.follow_up_task_id !== null || row.reply_request_id !== null) return false;
    if (!this.proofMatchesRow(row, heldLine, proof)) return false;

    if ((row.state === "staged" || row.state === "awaiting-outcome") && row.confirmed_at !== null) {
      const age = row.confirmed_at ?? row.staged_at;
      if (age === null || age <= cutoff) return false;
      const pending = this.storageRetries.get(proof.requestId);
      const heldFiling = pending?.heldFiling;
      if (pending && heldFiling) {
        if (pending.generation !== this.generation || heldFiling.proofGeneration !== this.proofGeneration) return false;
        if (heldFiling.filingPolicy !== "unspoken" || !heldFiling.coverageComplete) return false;
        if (!heldFiling.heldLineId || heldFiling.heldLineId !== heldLine.id) return false;
      } else {
        const durable = this.options.callHolds?.().proofForRequest?.(proof.requestId);
        if (!durable || durable.line.id !== heldLine.id) return false;
        if (durable.proof.filingPolicy !== "unspoken" || !durable.proof.coverageComplete) return false;
        if (
          durable.proof.conversationKey !== proof.conversationKey
          || durable.proof.spokenVersion !== proof.spokenVersion
          || durable.proof.renderFingerprint !== proof.renderFingerprint
        ) {
          return false;
        }
      }
      if (heldFiling) {
        heldFiling.settledAt = now;
        heldFiling.settledConversationKey = proof.conversationKey;
      }
      const settled = this.settlePendingHeldPlayback(proof.requestId, proof.conversationKey, now);
      if (!settled) return false;
      this.clearStorageRetry(proof.requestId);
      return true;
    }

    if (row.state !== "filed" || row.filed_at === null) return false;
    if (row.filed_at <= cutoff) return false;
    if (row.filing_policy !== "unspoken" || row.coverage_complete !== 1) return false;
    if (!row.held_line_id || row.held_line_id !== heldLine.id) return false;
    return this.clearFiledFromHeldPlayback(proof.requestId, proof.conversationKey, heldLine.id, now, true);
  }

  /**
   * Clear one filed written Reply (or reconcile a pending held-filing retry) after its matching
   * held audio line played completely to the end. Requires live preview + `unspoken` at both
   * filing and replay, live generation, unexpired row, exact proof and render fingerprint match,
   * complete version, and no follow-up or reply conflict. Never clears a Report, question,
   * neighboring Reply or uncertain match.
   */
  handleHeldPlayback(heldLine: HeldLine, proof: HeldLineProof): boolean {
    if (!this.shouldRecordVerifiedHeldCompletion(heldLine, proof)) return false;
    const now = this.now();
    // Mark any matching pending held-filing retry as verified BEFORE the first Reply read so a
    // transient read error cannot let the filing retry publish an unread duplicate while playback
    // settlement is retrying.
    const pendingBeforeRead = this.storageRetries.get(proof.requestId);
    const heldFilingBeforeRead = pendingBeforeRead?.heldFiling;
    if (
      pendingBeforeRead
      && heldFilingBeforeRead
      && pendingBeforeRead.generation === this.generation
      && heldFilingBeforeRead.proofGeneration === this.proofGeneration
      && heldFilingBeforeRead.filingPolicy === "unspoken"
      && heldFilingBeforeRead.coverageComplete
      && heldFilingBeforeRead.heldLineId === heldLine.id
    ) {
      heldFilingBeforeRead.settledAt = now;
      heldFilingBeforeRead.settledConversationKey = proof.conversationKey;
    }
    let row: Row | undefined;
    try {
      row = readRow(proof.requestId);
    } catch (error) {
      console.warn("[voice-replies] held-playback read failed:", error instanceof Error ? error.message : String(error));
      this.scheduleHeldPlaybackRetry(heldLine, proof, now, this.proofGeneration);
      return false;
    }
    if (!row) return false;
    const cutoff = now - settings().replyRetentionDays * REPLY_DAY_MS;
    if (row.follow_up_task_id !== null || row.reply_request_id !== null) return false;
    if (!this.proofMatchesRow(row, heldLine, proof)) return false;

    if ((row.state === "staged" || row.state === "awaiting-outcome") && row.confirmed_at !== null) {
      const age = row.confirmed_at ?? row.staged_at;
      if (age === null || age <= cutoff) return false;
      const pending = this.storageRetries.get(proof.requestId);
      const heldFiling = pending?.heldFiling;
      if (pending && heldFiling) {
        if (pending.generation !== this.generation || heldFiling.proofGeneration !== this.proofGeneration) return false;
        if (heldFiling.filingPolicy !== "unspoken" || !heldFiling.coverageComplete) return false;
        if (!heldFiling.heldLineId || heldFiling.heldLineId !== heldLine.id) return false;
      } else {
        // Filing retries may have already exhausted before the operator played the held answer.
        // Validate directly against the durable hold record so proven playback still settles the
        // Reply and clears any delivery failure notice instead of letting restart file a duplicate.
        const durable = this.options.callHolds?.().proofForRequest?.(proof.requestId);
        if (!durable || durable.line.id !== heldLine.id) return false;
        if (durable.proof.filingPolicy !== "unspoken" || !durable.proof.coverageComplete) return false;
        if (
          durable.proof.conversationKey !== proof.conversationKey
          || durable.proof.spokenVersion !== proof.spokenVersion
          || durable.proof.renderFingerprint !== proof.renderFingerprint
        ) {
          return false;
        }
      }
      // Record verified completion in memory BEFORE attempting the voice_replies UPDATE (the held
      // line's durable verification already committed atomically at audio acknowledgment) so a
      // pending filing retry settles the row instead of creating an unread duplicate.
      if (heldFiling) {
        heldFiling.settledAt = now;
        heldFiling.settledConversationKey = proof.conversationKey;
      }
      try {
        const settled = this.settlePendingHeldPlayback(proof.requestId, proof.conversationKey, now);
        if (!settled) return false;
        this.clearStorageRetry(proof.requestId);
        return true;
      } catch (error) {
        console.warn("[voice-replies] held-playback settle failed:", error instanceof Error ? error.message : String(error));
        if (!pending) {
          this.scheduleHeldUnfiledSettleRetry(proof.requestId, proof.conversationKey, now, this.proofGeneration);
        }
        return false;
      }
    }

    if (row.state !== "filed" || row.filed_at === null) return false;
    if (row.filed_at <= cutoff) return false;
    if (row.filing_policy !== "unspoken" || row.coverage_complete !== 1) return false;
    if (!row.held_line_id || row.held_line_id !== heldLine.id) return false;
    try {
      return this.clearFiledFromHeldPlayback(proof.requestId, proof.conversationKey, heldLine.id, now, true);
    } catch (error) {
      console.warn("[voice-replies] held-playback clear failed:", error instanceof Error ? error.message : String(error));
      // Audio read mark and verified playback proof already committed atomically on the held row.
      this.scheduleHeldClearRetry(proof.requestId, proof.conversationKey, heldLine.id, now, this.proofGeneration);
      return false;
    }
  }

  /** Clear `held_line_id` pointers when held audio lines leave the call-hold queue (keeping links with pending verified clearance). */
  clearHeldLinks(heldLineIds: readonly string[]): void {
    const pendingVerified = this.options.callHolds?.().pendingVerifiedCompletionLineIds?.();
    const clearable = pendingVerified?.size
      ? heldLineIds.filter(id => !pendingVerified.has(id))
      : heldLineIds;
    if (!clearable.length) return;
    for (const retry of this.storageRetries.values()) {
      if (retry.heldFiling?.heldLineId && clearable.includes(retry.heldFiling.heldLineId)) {
        retry.heldFiling.heldLineId = null;
      }
    }
    const placeholders = clearable.map(() => "?").join(", ");
    this.guard("clear-held-links", () => {
      openDb().prepare(`UPDATE voice_replies SET held_line_id = NULL WHERE held_line_id IN (${placeholders})`).run(...clearable);
    });
  }

  // ---- reports stand in ----

  /**
   * The one open operator request a report posted now answers: the caller's only delivered request
   * from the last day with no confirmed final, or null when there are none or several. Read while
   * the feature is on only, so with it off a report binds nothing.
   */
  openRequestFor(sessionId: string): string | null {
    if (!this.enabled) return null;
    const identity = this.registry.operatorReplyIdentity(sessionId);
    if (!identity) return null;
    const open = openDb().prepare(`SELECT request_id FROM operator_request_deliveries
      WHERE session_id = ? AND caller_identity = ? AND final_record_id IS NULL AND cancelled_at IS NULL AND delivered_at >= ?
      LIMIT 2`).all(sessionId, identity, this.now() - REPORT_BINDING_WINDOW_MS) as Array<{ request_id: string }>;
    return open.length === 1 ? open[0]!.request_id : null;
  }

  /**
   * Focused Inbox Phase 4: validate an originating request correlation for a Report posted by
   * `sessionId`.
   *
   * - Explicit `explicitRequestId`: validates against a delivered, uncancelled request within 24h
   *   belonging to the caller's verified conversation and resident run (allowing a final already
   *   confirmed for late posts, and resolving multiple open candidates). Rejects forged or
   *   unverifiable IDs by returning null without falling back or leaking other sessions.
   * - `inherited` (from `replaces`): carries the verified link only when the same uncancelled
   *   request within 24h, verified conversation, and resident run continue.
   * - Omitted `requestId`: links only when uniquely established by a single open uncancelled
   *   request within 24h for this caller in the episode that started the post.
   */
  resolveReportRequest(
    sessionId: string,
    options: {
      explicitRequestId?: string;
      inherited?: { requestId: string; conversationKey: string | null };
      startingEpisode?: { identity: string | null; residentRunId: string | null };
    } = {},
  ): ResolvedReportRequest | null {
    if (!this.enabled || !focusedInboxEnabled()) return null;
    const session = this.registry.getSession(sessionId);
    const liveIdentity = this.registry.operatorReplyIdentity(sessionId);
    if (!session || !liveIdentity) return null;
    const who = sessionReportAuthor(this.registry, session);
    const isResident = who.residentProfileId !== null;
    const liveRun = session.task?.id
      ? this.registry.listResidentRuns().find((run) => run.taskId === session.task!.id)
      : undefined;
    const liveResidentRunId = liveRun?.id ?? null;
    if (isResident && !liveResidentRunId) return null;
    const currentConvKey = deriveConversationKey(
      sessionId,
      "__report__",
      liveIdentity,
      liveResidentRunId,
      isResident,
    );
    const cutoff = this.now() - REPORT_BINDING_WINDOW_MS;

    interface DeliveryRow {
      request_id: string;
      session_id: string;
      caller_identity: string | null;
      resident_run_id: string | null;
      delivered_at: number;
      final_record_id: string | null;
      cancelled_at: number | null;
    }

    const verifyDelivery = (delivery: DeliveryRow, requireWindow: boolean): string | null => {
      if (delivery.cancelled_at !== null) return null;
      if (requireWindow && Number(delivery.delivered_at) < cutoff) return null;
      if (isResident) {
        if (delivery.resident_run_id !== liveResidentRunId) return null;
      } else if (delivery.resident_run_id !== null) {
        return null;
      }
      const callerConvKey = isVerifiedReplyConversationKey(currentConvKey)
        ? currentConvKey
        : deriveConversationKey(sessionId, delivery.request_id, liveIdentity, liveResidentRunId, isResident);
      const deliveryConvKey = deriveConversationKey(
        delivery.session_id,
        delivery.request_id,
        delivery.caller_identity,
        delivery.resident_run_id,
        isResident,
      );
      if (!conversationsShareContinuity(
        { conversationKey: callerConvKey, sessionId, ownerIdentity: liveIdentity },
        { conversationKey: deliveryConvKey, sessionId: delivery.session_id, ownerIdentity: delivery.caller_identity },
      )) {
        return null;
      }
      return deliveryConvKey;
    };

    const d = openDb();
    if (options.explicitRequestId !== undefined) {
      const delivery = d.prepare(
        `SELECT request_id, session_id, caller_identity, resident_run_id, delivered_at, final_record_id, cancelled_at
         FROM operator_request_deliveries WHERE request_id = ?`,
      ).get(options.explicitRequestId) as DeliveryRow | undefined;
      if (!delivery) return null;
      const convKey = verifyDelivery(delivery, true);
      return convKey ? { requestId: delivery.request_id, source: "explicit", conversationKey: convKey } : null;
    }

    if (options.inherited !== undefined) {
      const delivery = d.prepare(
        `SELECT request_id, session_id, caller_identity, resident_run_id, delivered_at, final_record_id, cancelled_at
         FROM operator_request_deliveries WHERE request_id = ?`,
      ).get(options.inherited.requestId) as DeliveryRow | undefined;
      if (!delivery) return null;
      const convKey = verifyDelivery(delivery, true);
      if (!convKey) return null;
      if (options.inherited.conversationKey && options.inherited.conversationKey !== convKey) return null;
      return { requestId: delivery.request_id, source: "inherited", conversationKey: convKey };
    }

    if (
      options.startingEpisode !== undefined
      && (
        options.startingEpisode.identity !== liveIdentity
        || options.startingEpisode.residentRunId !== liveResidentRunId
      )
    ) {
      return null;
    }

    const open = d.prepare(
      `SELECT request_id, session_id, caller_identity, resident_run_id, delivered_at, final_record_id, cancelled_at
       FROM operator_request_deliveries
       WHERE session_id = ? AND caller_identity = ? AND final_record_id IS NULL AND cancelled_at IS NULL AND delivered_at >= ?
       LIMIT 2`,
    ).all(sessionId, liveIdentity, cutoff) as unknown as DeliveryRow[];
    if (open.length !== 1) return null;
    const convKey = verifyDelivery(open[0]!, true);
    return convKey ? { requestId: open[0]!.request_id, source: "unique-open", conversationKey: convKey } : null;
  }

  /**
   * Inspect one Reply row inside an active SQLite transaction for `ReportManager.markReadWithReply`.
   * Performs no writes and publishes no events.
   */
  inspectReplyForPair(requestId: string): PairReplyInspection {
    if (!this.enabled || !focusedInboxEnabled()) return { status: "hidden" };
    const row = readRow(requestId);
    if (!row || (row.state !== "filed" && row.state !== "handled")) return { status: "missing" };
    const cutoff = this.now() - settings().replyRetentionDays * REPLY_DAY_MS;
    if (row.filed_at === null || Number(row.filed_at) <= cutoff) return { status: "expired" };
    if (row.state === "handled") return { status: "already-handled", reply: item(row) };
    if (!row.speaker_key || !this.repliesVisibleInInbox(row.speaker_key)) return { status: "hidden" };
    if (row.follow_up_task_id !== null || row.reply_request_id !== null || (this.protectedActionIds.get(requestId) ?? 0) > 0) {
      return { status: "protected" };
    }
    return { status: "ready", reply: item(row) };
  }

  /**
   * Guarded owner-level DB write for clearing one Reply inside a caller-managed joint transaction.
   * Never publishes SSE events or clears call-hold proof until the caller commits and calls
   * `publishReplyHandled`. Preserves the first `handled_at` / `handled_by`.
   */
  handleReplyForPairInTransaction(requestId: string, at: number): boolean {
    const cutoff = this.now() - settings().replyRetentionDays * REPLY_DAY_MS;
    return openDb().prepare(
      `UPDATE voice_replies
       SET state = 'handled', handled_at = ?, handled_by = 'read', held_line_id = NULL
       WHERE request_id = ?
         AND state = 'filed'
         AND follow_up_task_id IS NULL
         AND reply_request_id IS NULL
         AND filed_at > ?`,
    ).run(at, requestId, cutoff).changes > 0;
  }

  /** Post-commit publication for a Reply handled inside a joint transaction. */
  publishReplyHandled(requestId: string, by: ReplyHandledBy): void {
    this.options.callHolds?.().clearProofForRequests([requestId]);
    this.registry.removeVoiceReply(requestId, by);
  }

  /**
   * A report was bound to this request. With Focused Inbox off, legacy substitution handles any
   * filed Reply for that request. With Focused Inbox on (Phase 2 D1 preservation guard), the
   * candidate binding stays on the Report for Phase 4 while the Reply remains unread and intact.
   */
  reportPosted(requestId: string): void {
    if (focusedInboxEnabled()) return;
    this.guard("report", () => this.handle(requestId, "report"));
  }

  // ---- the inbox ----

  /** Every filed Reply not yet handled, oldest first. Empty while the feature is off. */
  list(): VoiceReplyItem[] {
    if (!this.enabled) return [];
    return items(openDb().prepare("SELECT * FROM voice_replies WHERE state = 'filed' ORDER BY filed_at, request_id").all() as unknown as Row[]);
  }

  /**
   * One speaker's Replies as the inbox lists them: filed, not handled, not muted, and visible under
   * the current Inbox category settings. The one answer to "which Replies can this agent's mark
   * read mean", so the voice target and its notice agree.
   */
  listedFor(sourceKey: string): VoiceReplyItem[] {
    if (!this.enabled || !this.repliesVisibleInInbox(sourceKey)) return [];
    return items(openDb().prepare("SELECT * FROM voice_replies WHERE state = 'filed' AND speaker_key = ? ORDER BY filed_at, request_id")
      .all(sourceKey) as unknown as Row[]);
  }

  /** Whether a filed Reply is currently visible in the Inbox (not muted and Replies category enabled). */
  isListedVisible(reply: Pick<VoiceReplyItem, "author">): boolean {
    return this.enabled && this.repliesVisibleInInbox(reply.author.key);
  }

  get(requestId: string): VoiceReplyItem | null {
    const row = this.enabled ? readRow(requestId) : undefined;
    return row?.state === "filed" ? item(row) : null;
  }

  /** Mark read: the Reply leaves the inbox. Its stored text stays until the cap. Null when not listed. */
  markRead(requestId: string): VoiceReplyItem | null {
    if (!this.enabled) return null;
    const row = readRow(requestId);
    if (row?.state !== "filed") return null;
    return this.handle(requestId, "read") ? item(row) : null;
  }

  /**
   * Transactional batch mark-read (`POST /api/voice/replies/read-batch`, Focused Inbox Phase 3).
   *
   * Validates the explicit named subset (at most 1,000 distinct IDs), opaque group identity, and
   * bounded snapshot token inside one SQLite `BEGIN IMMEDIATE` transaction without requiring the
   * rest of the live group to remain unchanged (fresh arrivals survive untouched). Already-handled
   * rows in the same group are treated idempotently; missing/expired, hidden/muted, wrong-group,
   * newly protected (a recorded reply or follow-up task, or a follow-up in flight), or stale-snapshot
   * rows roll back with 409/404 and zero side effects. Emits existing `voice_reply_remove` events only
   * after `COMMIT`.
   */
  markReadBatch(input: VoiceReplyReadBatchRequest): ReplyBatchReadResult {
    if (!this.enabled || !focusedInboxEnabled()) {
      return { ok: false, status: 404, error: NOT_LISTED };
    }
    const { ids, groupKey, snapshotToken } = input;
    if (ids.length === 0 || ids.length > VOICE_REPLY_READ_BATCH_LIMIT || new Set(ids).size !== ids.length) {
      return { ok: false, status: 400, error: "Invalid reply batch." };
    }
    const d = openDb();
    const now = this.now();
    const cutoff = now - settings().replyRetentionDays * REPLY_DAY_MS;
    const toClear: string[] = [];
    const alreadyHandled: string[] = [];
    let committed = false;

    d.exec("BEGIN IMMEDIATE");
    try {
      const placeholders = ids.map(() => "?").join(", ");
      const rows = d.prepare(`SELECT * FROM voice_replies WHERE request_id IN (${placeholders})`).all(...ids) as unknown as Row[];
      if (rows.length === 0) {
        d.exec("ROLLBACK");
        return { ok: false, status: 404, error: "None of those replies were found in the inbox." };
      }
      if (rows.length < ids.length) {
        d.exec("ROLLBACK");
        return {
          ok: false,
          status: 409,
          code: "stale-snapshot",
          error: "One or more replies expired or changed. Refresh and try again.",
        };
      }
      const byId = new Map(rows.map(row => [row.request_id, row]));
      // One batched conversion, so a thousand legacy rows resolve their keys in a few queries and
      // not a few queries each, inside the write transaction.
      const listed = new Map(items(rows).map(entry => [entry.id, entry]));
      const capturedItems: VoiceReplyItem[] = [];
      for (const id of ids) {
        const row = byId.get(id)!;
        if (row.state !== "filed" && row.state !== "handled") {
          d.exec("ROLLBACK");
          return {
            ok: false,
            status: 409,
            code: "stale-snapshot",
            error: "One or more replies are not listed in the inbox. Refresh and try again.",
          };
        }
        const replyItem = listed.get(id)!;
        if (voiceReplyGroupKey(replyItem) !== groupKey) {
          d.exec("ROLLBACK");
          return {
            ok: false,
            status: 409,
            code: "group-mismatch",
            error: "One or more replies belong to a different conversation. Refresh and try again.",
          };
        }
        if (row.filed_at === null || Number(row.filed_at) <= cutoff) {
          d.exec("ROLLBACK");
          return {
            ok: false,
            status: 409,
            code: "expired",
            error: "One or more replies expired. Refresh and try again.",
          };
        }
        if (row.state === "handled") {
          alreadyHandled.push(id);
          capturedItems.push(replyItem);
          continue;
        }
        if (!row.speaker_key || !this.repliesVisibleInInbox(row.speaker_key)) {
          d.exec("ROLLBACK");
          return {
            ok: false,
            status: 409,
            code: "hidden",
            error: "These replies are currently hidden or muted. Refresh and try again.",
          };
        }
        if (row.follow_up_task_id !== null || row.reply_request_id !== null || (this.protectedActionIds.get(id) ?? 0) > 0) {
          d.exec("ROLLBACK");
          return {
            ok: false,
            status: 409,
            code: "protected",
            error: "One or more replies have an active reply or follow-up task and were not cleared. Refresh and try again.",
          };
        }
        toClear.push(id);
        capturedItems.push(replyItem);
      }

      const expectedToken = replyBatchSnapshotToken(groupKey, capturedItems);
      if (expectedToken !== snapshotToken) {
        d.exec("ROLLBACK");
        return {
          ok: false,
          status: 409,
          code: "stale-snapshot",
          error: "Your view of these replies is out of date. Refresh and try again.",
        };
      }

      if (toClear.length > 0) {
        const clearPlaceholders = toClear.map(() => "?").join(", ");
        const updated = d.prepare(`UPDATE voice_replies
          SET state = 'handled', handled_at = ?, handled_by = 'read', held_line_id = NULL
          WHERE request_id IN (${clearPlaceholders})
            AND state = 'filed'
            AND follow_up_task_id IS NULL
            AND reply_request_id IS NULL
            AND filed_at > ?`).run(now, ...toClear, cutoff);
        if (Number(updated.changes) !== toClear.length) {
          d.exec("ROLLBACK");
          return {
            ok: false,
            status: 409,
            code: "stale-snapshot",
            error: "One or more replies changed while marking read. Refresh and try again.",
          };
        }
      }

      d.exec("COMMIT");
      committed = true;
    } catch (error) {
      if (!committed) {
        try { d.exec("ROLLBACK"); } catch { /* already rolled back */ }
      }
      throw error;
    }

    if (toClear.length > 0) {
      this.options.callHolds?.().clearProofForRequests(toClear);
      for (const id of toClear) this.registry.removeVoiceReply(id, "read");
    }
    return { ok: true, clearedIds: toClear, alreadyHandledIds: alreadyHandled };
  }

  private handle(requestId: string, by: ReplyHandledBy): boolean {
    const changed = openDb().prepare(`UPDATE voice_replies SET state = 'handled', handled_at = ?, handled_by = ?, held_line_id = NULL
      WHERE request_id = ? AND state = 'filed'`).run(this.now(), by, requestId).changes > 0;
    if (changed) {
      this.options.callHolds?.().clearProofForRequests([requestId]);
      this.registry.removeVoiceReply(requestId, by);
    }
    return changed;
  }

  // ---- answering a Reply ----

  /** Where a reply to this Reply goes now: the rule a report card draws from (`replyTarget`). */
  replyTargetFor(reply: VoiceReplyItem): ReplyTarget {
    return replyTarget(reply, this.registry.liveSessions(), this.registry.listResidentRuns());
  }

  /**
   * Send reply: deliver the operator's words as an operator request that names and restates the
   * Reply, through the agent's outbox, and handle the Reply the moment the outbox accepts it. A
   * busy session queues the message and the Reply is handled all the same; a target that cannot
   * take it refuses, and the Reply stays. The request the outbox assigned is recorded on the Reply,
   * so its answer is in scope whenever the Reply's own request is, and files as a fresh row.
   *
   * Under `focused-inbox`, if the originating conversation changed (for example after a reset,
   * task reassignment, or relaunched replacement resident) without verified transfer continuity,
   * refuse a silent send unless the caller explicitly confirmed `confirmTargetSessionId`.
   */
  reply(
    requestId: string,
    words: string,
    submit: SubmitOperatorTurn,
    options: { confirmTargetSessionId?: string } = {},
  ): { reply: VoiceReplyItem; sessionId: string; pendingTurn: PendingTurn | null } {
    const row = this.enabled ? readRow(requestId) : undefined;
    if (!row || (row.state !== "filed" && row.state !== "handled")) throw new ReplyRefusal(NOT_LISTED, 404);
    if (row.state === "handled") throw new ReplyRefusal("This reply has already left the inbox.", 409);
    const reply = item(row);
    const target = this.replyTargetFor(reply);
    if (target.kind !== "live") throw new ReplyRefusal(replyRefusal(target, reportAuthorLabel(reply.author)), 409);
    if (focusedInboxEnabled()) {
      const storedKey = row.conversation_key ?? resolveLegacyConversationKey(row);
      const targetSession = this.registry.getSession(target.sessionId);
      const liveResidentRun = targetSession?.task?.id
        ? this.registry.listResidentRuns().find(run => run.taskId === targetSession.task!.id)
        : undefined;
      const liveIdentity = this.registry.operatorReplyIdentity(target.sessionId) ?? null;
      const liveKey = liveIdentity
        ? deriveConversationKey(
            target.sessionId,
            "__live__",
            liveIdentity,
            liveResidentRun?.id ?? null,
            reply.author.residentProfileId !== null,
          )
        : null;
      const verifiedSameConversation =
        storedKey.startsWith("conv:")
        && liveKey !== null
        && liveKey.startsWith("conv:")
        && liveKey === storedKey;
      const targetChanged =
        target.sessionId !== reply.sessionId
          ? !verifiedSameConversation
          : (storedKey.startsWith("conv:") && !verifiedSameConversation);
      if (targetChanged && options.confirmTargetSessionId !== target.sessionId) {
        const currentTargetName = targetSession?.name || reportAuthorLabel(reply.author);
        throw new ReplyRefusal(
          `The originating conversation changed. ${reportAuthorLabel(reply.author)} is now running in "${currentTargetName}". Confirm handoff before sending.`,
          409,
          {
            code: "target-changed",
            currentTargetSessionId: target.sessionId,
            currentTargetName,
          },
        );
      }
    }
    const sent = submit(target.sessionId, voiceReplyText(reply, words, this.now()));
    if (!sent.ok) throw new ReplyRefusal(sent.error ?? "the message could not be queued", 409);
    // Accepted: handled now, whatever happens to the message next, and the request it became is
    // the one whose answer inherits this Reply's scope.
    const pendingTurn = sent.pendingTurn ?? null;
    const handled = openDb().prepare(`UPDATE voice_replies SET state = 'handled', handled_at = ?, handled_by = 'reply', reply_request_id = ?, held_line_id = NULL
      WHERE request_id = ? AND state = 'filed'`).run(this.now(), pendingTurn?.id ?? null, requestId).changes > 0;
    if (handled) {
      this.options.callHolds?.().clearProofForRequests([requestId]);
      this.registry.removeVoiceReply(requestId, "reply");
    }
    return { reply, sessionId: target.sessionId, pendingTurn };
  }

  /**
   * The operator recalled the queued reply a Send reply became and sent it again from the
   * composer, under a new request id. The Reply now names that one, so its answer still inherits
   * the Reply's scope. A recall is only possible before delivery, so no answer to the old id exists.
   */
  replyRequestResent(recalledRequestId: string, requestId: string): void {
    if (recalledRequestId === requestId) return;
    this.guard("resend", () => openDb().prepare("UPDATE voice_replies SET reply_request_id = ? WHERE reply_request_id = ?")
      .run(requestId, recalledRequestId));
  }

  /**
   * Start a follow-up task for a Reply whose agent has ended: a new task in the Reply's recorded
   * repository, with the operator's words and the written reply as its intent. The report rules,
   * on the same state machine: words required, created once, dispatched, Retry on a failed
   * dispatch, a resident told to relaunch. A dispatched follow-up handles the Reply.
   */
  async followUp(requestId: string, words: string, port: FollowUpTaskPort): Promise<FollowUpRun<VoiceReplyItem>> {
    if (!this.enabled) return { ok: false, status: 404, error: NOT_LISTED, item: null, taskId: null };
    this.protectedActionIds.set(requestId, (this.protectedActionIds.get(requestId) ?? 0) + 1);
    try {
      const outcome = await this.followUps.run(requestId, words, port);
      const reply = outcome.item ? item(outcome.item) : null;
      return outcome.ok ? { ok: true, item: reply!, taskId: outcome.taskId } : { ...outcome, item: reply };
    } finally {
      const remaining = (this.protectedActionIds.get(requestId) ?? 1) - 1;
      if (remaining > 0) this.protectedActionIds.set(requestId, remaining);
      else this.protectedActionIds.delete(requestId);
    }
  }

  /**
   * The `voice_replies` table's half of the follow-up state machine (`follow-ups.ts`). A Reply
   * waits while filed, is followed up when handled by `follow-up`, and is cleared when handled any
   * other way. Rows not yet filed are never follow-up items. Going back to the inbox (a cancelled
   * task, or a failed launch) happens only inside the Reply's retention cap: past it, the row is
   * the sweep's to delete, and a follow-up task outlives it.
   */
  private followUpOwner(): FollowUpOwner<Row> {
    const standing = (where: FollowUpStanding) => where === "waiting" ? "state = 'filed'"
      : where === "followed-up" ? "(state = 'handled' AND handled_by = 'follow-up')"
        : "(state = 'handled' AND handled_by IS NOT 'follow-up')";
    const withinCap = () => this.now() - settings().replyRetentionDays * REPLY_DAY_MS;
    return {
      get: (id) => {
        const row = readRow(id);
        return row && (row.state === "filed" || row.state === "handled") ? row : null;
      },
      subject: (row) => {
        const reply = item(row);
        return {
          followUpTaskId: row.follow_up_task_id,
          standing: row.state === "filed" ? "waiting" : row.handled_by === "follow-up" ? "followed-up" : "cleared",
          author: reply.author,
          repository: row.repository,
        };
      },
      target: (row) => this.replyTargetFor(item(row)),
      request: (row, words) => {
        const reply = item(row);
        return {
          repository: row.repository!,
          originalTaskId: row.task_id,
          intent: voiceReplyFollowUpIntent(reply, words),
          title: followUpTitle({ title: replyTitle(reply.text) }),
        };
      },
      refuseNew: () => null,
      recording: (taskId, standings) => (openDb()
        .prepare(`SELECT request_id FROM voice_replies WHERE follow_up_task_id = ? AND (${standings.map(standing).join(" OR ")})`)
        .all(taskId) as Array<{ request_id: string }>).map(row => row.request_id),
      tracked: () => (openDb()
        .prepare(`SELECT DISTINCT follow_up_task_id FROM voice_replies WHERE follow_up_task_id IS NOT NULL
          AND (state = 'filed' OR (state = 'handled' AND handled_by = 'follow-up'))`)
        .all() as Array<{ follow_up_task_id: string }>).map(row => row.follow_up_task_id),
      stamp: (id, taskId) => openDb()
        .prepare("UPDATE voice_replies SET follow_up_task_id = ? WHERE request_id = ? AND state = 'filed' AND follow_up_task_id IS NULL")
        .run(taskId, id).changes > 0,
      markFollowedUp: (id) => { this.handle(id, "follow-up"); },
      reopen: (id) => {
        const reopened = openDb().prepare(`UPDATE voice_replies SET state = 'filed', handled_at = NULL, handled_by = NULL
          WHERE request_id = ? AND state = 'handled' AND handled_by = 'follow-up' AND filed_at > ?`).run(id, withinCap()).changes > 0;
        if (reopened) this.publishReply(id);
      },
      forget: (id, taskId) => {
        const changed = openDb().prepare(`UPDATE voice_replies SET follow_up_task_id = NULL,
            state = CASE WHEN handled_by = 'follow-up' AND filed_at > ? THEN 'filed' ELSE state END,
            handled_at = CASE WHEN handled_by = 'follow-up' AND filed_at > ? THEN NULL ELSE handled_at END,
            handled_by = CASE WHEN handled_by = 'follow-up' AND filed_at > ? THEN NULL ELSE handled_by END
          WHERE request_id = ? AND follow_up_task_id = ?`).run(withinCap(), withinCap(), withinCap(), id, taskId).changes > 0;
        if (changed) this.publishReply(id);
      },
      publish: (id) => this.publishReply(id),
      text: {
        missing: NOT_LISTED,
        alreadyCleared: "This reply has already left the inbox.",
        noRepository: "This reply recorded no repository, so a follow-up task cannot be started from it.",
        alreadyStarted: "a follow-up task was already started for this reply",
      },
    };
  }

  /** Tell every window how a Reply stands: listed while filed. A handled one was removed when it was handled. */
  private publishReply(requestId: string): void {
    if (!this.enabled) return;
    const row = readRow(requestId);
    if (row?.state === "filed") this.registry.upsertVoiceReply(item(row));
  }

  // ---- Play ----

  /** Why Play cannot speak this Reply now, or null when it can. Undefined for a Reply not listed. */
  playUnavailable(requestId: string): string | null | undefined {
    const row = this.enabled ? readRow(requestId) : undefined;
    if (row?.state !== "filed") return undefined;
    if (!replyPlaybackVersion(versionsOf(row), { long: this.longPlayback() })) {
      // Only a long answer can be said, and this listener cannot play one in parts: that, not "none was written".
      return replyPlaybackVersion(versionsOf(row), { long: answerLengthEnabled() }) ? LONG_ANSWER_UNPLAYABLE : NO_SPOKEN_VERSION;
    }
    if (row.speaker_key && this.speakers.muted(row.speaker_key)) return "This speaker is muted.";
    return row.voice_id ? this.options.speakerUnavailable?.(row.voice_id) ?? null : "This voice is unavailable.";
  }

  /**
   * Speak the stored spoken version in the Reply's recorded voice. Repeatable, claims nothing, and
   * never clears the Reply. Answers the job id, or why it cannot play.
   */
  play(requestId: string): { ok: true; jobId: string } | { ok: false; status: 404 | 409; reason: string } {
    const reason = this.playUnavailable(requestId);
    if (reason === undefined) return { ok: false, status: 404, reason: "This reply is not in the inbox." };
    if (reason !== null) return { ok: false, status: 409, reason };
    const row = readRow(requestId)!;
    const version = replyPlaybackVersion(versionsOf(row), { long: this.longPlayback() })!;
    const speakerKey = row.speaker_key!;
    const voiceId = row.voice_id!;
    const job = this.options.speech?.().open("reply", "", requestId, {
      eventKey: `reply:${requestId}`,
      priority: "interactive",
      voice: { engine: "neural", id: voiceId },
      speaker: speakerKey,
      speakerName: author(row).name,
      kind: "reply",
      valid: () => this.enabled && readRow(requestId)?.state === "filed" && !this.speakers.muted(speakerKey)
        && (this.options.speakerUnavailable?.(voiceId) ?? null) === null,
      render: () => version.text,
      // A stored long answer plays in parts at the level it was written for (`voice-answer-length`).
      budget: () => version.level,
    });
    if (!job) return { ok: false, status: 409, reason: "Speech is busy. Try again after playback ends." };
    return { ok: true, jobId: job.id };
  }

  /** Play may speak a stored long answer: answer length is on and the listener plays parts. */
  private longPlayback(): boolean {
    return answerLengthEnabled() && (this.options.speechParts?.() ?? false);
  }

  // ---- mutes ----

  private replyMuted(sourceKey: string): boolean {
    return !!openDb().prepare("SELECT 1 FROM reply_mutes WHERE source_key = ?").get(sourceKey);
  }

  /** Speakers whose Replies are muted, oldest mute first. Empty while the feature is off. */
  listMutes(): ReplyMute[] {
    if (!this.enabled) return [];
    return (openDb().prepare("SELECT source_key, author_name, muted_at FROM reply_mutes ORDER BY muted_at, source_key").all() as
      Array<{ source_key: string; author_name: string; muted_at: number }>)
      .map(row => ({ sourceKey: row.source_key, authorName: row.author_name, mutedAt: Number(row.muted_at) }));
  }

  /**
   * Hide a speaker's Replies from the section and the figure, without marking any read. Named by
   * its latest Reply, so Settings can list it after its session is gone. Null when no Reply carries
   * that speaker. Filing continues.
   */
  mute(sourceKey: string): ReplyMute | null {
    if (!this.enabled) return null;
    const latest = openDb().prepare(`SELECT author_name, author_spoken_name FROM voice_replies
      WHERE speaker_key = ? AND filed_at IS NOT NULL ORDER BY filed_at DESC LIMIT 1`)
      .get(sourceKey) as { author_name: string | null; author_spoken_name: string | null } | undefined;
    if (!latest) return null;
    openDb().prepare("INSERT INTO reply_mutes (source_key, author_name, muted_at) VALUES (?, ?, ?) ON CONFLICT(source_key) DO NOTHING")
      .run(sourceKey, latest.author_spoken_name ?? latest.author_name ?? STORED_AUTHOR_NAME_FALLBACK, this.now());
    const mutes = this.listMutes();
    this.registry.setReplyMutes(mutes);
    return mutes.find(mute => mute.sourceKey === sourceKey) ?? null;
  }

  /** Unmute a speaker: its Replies still waiting are listed again. False when it was not muted. */
  unmute(sourceKey: string): boolean {
    if (!this.enabled) return false;
    const removed = openDb().prepare("DELETE FROM reply_mutes WHERE source_key = ?").run(sourceKey).changes > 0;
    if (removed) this.registry.setReplyMutes(this.listMutes());
    return removed;
  }

  // ---- retention ----

  /**
   * Hard-delete every row whose filing time, or staging time for a row never filed, plus the
   * current retention has passed. Lowering the setting deletes at once; raising it only extends the
   * rows still present. Runs with the flag on or off. Answers how many rows were deleted.
   */
  sweep(): number {
    const cutoff = this.now() - settings().replyRetentionDays * REPLY_DAY_MS;
    const age = "COALESCE(filed_at, staged_at, confirmed_at)";
    return secure(d => {
      const expiring = d.prepare(`SELECT request_id, state FROM voice_replies WHERE ${age} IS NULL OR ${age} <= ?`)
        .all(cutoff) as Array<{ request_id: string; state: Row["state"] }>;
      const deleted = d.prepare(`DELETE FROM voice_replies WHERE ${age} IS NULL OR ${age} <= ?`).run(cutoff).changes;
      if (expiring.length) {
        this.options.callHolds?.().clearProofForRequests(expiring.map(row => row.request_id));
      }
      for (const { request_id, state } of expiring) {
        const timer = this.deadlines.get(request_id);
        if (timer !== undefined) this.timers.clear(timer);
        this.deadlines.delete(request_id);
        this.clearStorageRetry(request_id);
        this.clearFailurePersistRetry(request_id);
        this.clearHeldClearRetry(request_id);
        this.clearDiscardRetry(request_id);
        clearImmediateCompletionFence(request_id);
        clearPendingSaveFailureFence(request_id);
        if (state === "filed" && this.enabled) this.registry.removeVoiceReply(request_id, "expired");
      }
      pruneCompletionFences(cutoff);
      for (const failure of this.registry.voiceReplyDeliveryFailuresNow()) {
        if (failure.failedAt <= cutoff) {
          this.clearFailurePersistRetry(failure.id);
          this.registry.removeVoiceReplyFailure(failure.id);
        }
      }
      if (deleted) this.emptyWalSoon();
      return Number(deleted);
    });
  }

  // ---- the flag ----

  /** Restore undismissed, unexpired content-free delivery failure notices from durable diagnostics. */
  private restoreDeliveryFailures(): void {
    if (!this.enabled || !focusedInboxEnabled()) return;
    const cutoff = this.now() - settings().replyRetentionDays * REPLY_DAY_MS;
    const rows = openDb().prepare(`SELECT d.request_id, d.session_id, d.reply_failure_author, d.reply_outcome_at
      FROM operator_request_deliveries d
      WHERE d.reply_outcome = 'storage-failed'
        AND d.reply_failure_dismissed_at IS NULL
        AND d.reply_outcome_at IS NOT NULL
        AND d.reply_outcome_at > ?
        AND NOT EXISTS (
          SELECT 1 FROM voice_replies vr
          WHERE vr.request_id = d.request_id AND vr.state IN ('filed', 'handled')
        )
      ORDER BY d.reply_outcome_at DESC, d.request_id DESC
      LIMIT ?`)
      .all(cutoff, MAX_REPLY_DELIVERY_FAILURES) as Array<{
        request_id: string;
        session_id: string;
        reply_failure_author: string | null;
        reply_outcome_at: number;
      }>;
    const restoredIds = new Set<string>();
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]!;
      restoredIds.add(row.request_id);
      const session = this.registry.getSession(row.session_id);
      const authorName = row.reply_failure_author
        ?? (session ? sessionReportAuthor(this.registry, session).name : STORED_AUTHOR_NAME_FALLBACK);
      this.registry.upsertVoiceReplyFailure({
        id: row.request_id,
        sessionId: row.session_id,
        authorName,
        reason: "storage-failed",
        failedAt: Number(row.reply_outcome_at),
      });
    }
    // Also restore content-free delivery failures captured in the out-of-band fence when SQLite
    // rejected durable notice persistence (after either initial save failure or filing-retry failure).
    for (const entry of readPendingSaveFailureFences(cutoff)) {
      if (restoredIds.has(entry.requestId)) {
        clearPendingSaveFailureFence(entry.requestId);
        continue;
      }
      const existing = readRow(entry.requestId);
      if (existing && (existing.state === "filed" || existing.state === "handled")) {
        clearPendingSaveFailureFence(entry.requestId);
        continue;
      }
      const delivery = openDb().prepare(
        "SELECT reply_failure_dismissed_at FROM operator_request_deliveries WHERE request_id = ?",
      ).get(entry.requestId) as { reply_failure_dismissed_at: number | null } | undefined;
      if (delivery?.reply_failure_dismissed_at !== null && delivery?.reply_failure_dismissed_at !== undefined) {
        clearPendingSaveFailureFence(entry.requestId);
        continue;
      }
      if (recordStorageFailure(entry.requestId, entry.authorName, entry.failedAt)) {
        clearPendingSaveFailureFence(entry.requestId);
      } else {
        this.scheduleFailureRecordPersist(entry.requestId, entry.authorName, entry.failedAt, this.generation);
      }
      this.registry.upsertVoiceReplyFailure({
        id: entry.requestId,
        sessionId: entry.sessionId,
        authorName: entry.authorName,
        reason: "storage-failed",
        failedAt: entry.failedAt,
      });
    }
  }

  private publishAll(): void {
    this.registry.setReplyMutes(this.listMutes());
    for (const reply of this.list()) this.registry.upsertVoiceReply(reply);
    if (focusedInboxEnabled()) this.guard("restore-failures", () => this.restoreDeliveryFailures());
  }

  /**
   * On: every unexpired filed Reply is listed again; nothing is filed retroactively. Off: the
   * section empties; every row not yet filed is deleted, so neither a line still waiting nor a
   * restart files it, even once the preview is on again; filed rows stay hidden and are deleted at
   * their cap. Turning off `focused-inbox` alone fences live proof callbacks, clears held proofs
   * without deleting audio lines, and re-publishes existing Replies without Phase 2 metadata.
   */
  private flagsChanged(): void {
    const enabled = voiceRepliesEnabled();
    const focused = focusedInboxEnabled();
    const enabledChanged = enabled !== this.wasEnabled;
    const focusedChanged = focused !== this.wasFocusedInbox;
    if (!enabledChanged && !focusedChanged) return;
    this.wasEnabled = enabled;
    this.wasFocusedInbox = focused;
    this.guard("summary-epoch-sync", () => { syncSummaryActivationState(this.now()); });
    if (!enabled) {
      this.generation++;
      this.proofGeneration++;
      for (const timer of this.deadlines.values()) this.timers.clear(timer);
      this.deadlines.clear();
      for (const retry of this.storageRetries.values()) this.timers.clear(retry.timer);
      this.storageRetries.clear();
      for (const retry of this.failurePersistRetries.values()) this.timers.clear(retry.timer);
      this.failurePersistRetries.clear();
      for (const retry of this.heldClearRetries.values()) this.timers.clear(retry.timer);
      this.heldClearRetries.clear();
      this.deferredStartupReconciles.clear();
      for (const retry of this.discardRetries.values()) this.timers.clear(retry.timer);
      this.discardRetries.clear();
      const cleared = this.options.callHolds?.().clearAllProof();
      const holdsCleared = cleared ? cleared.ok : true;
      const beforeEpoch = cleared?.epoch;
      this.registry.clearVoiceReplies();
      let unfiledIds: string[] = [];
      let unfiledScanFailed = false;
      try {
        unfiledIds = (openDb().prepare(
          "SELECT request_id FROM voice_replies WHERE state IN ('staged', 'awaiting-outcome')",
        ).all() as Array<{ request_id: string }>).map(row => row.request_id);
      } catch {
        unfiledIds = [];
        unfiledScanFailed = true;
      }
      let unfiledDeleted = true;
      let repliesCleared = true;
      try {
        const deleted = secure(d => d.prepare("DELETE FROM voice_replies WHERE state IN ('staged', 'awaiting-outcome')").run().changes);
        clearDisabledReplyFence();
        if (deleted) this.emptyWalSoon();
      } catch (error) {
        unfiledDeleted = false;
        recordDisabledReplyFence(unfiledIds, unfiledScanFailed || unfiledIds.length > 512 ? this.now() : null);
        console.warn("[voice-replies] disable delete failed:", error instanceof Error ? error.message : String(error));
      }
      repliesCleared = this.clearStaleHeldLinks(beforeEpoch);
      if (!holdsCleared || !repliesCleared || !unfiledDeleted) {
        this.scheduleProofCleanupRetry(beforeEpoch);
      }
      return;
    }
    if (focusedChanged && !focused) {
      // Preview shutdown: invalidate held proof and fence in-flight held-playback callbacks
      // and pending retries without erasing existing filed Replies, awaiting voice-inbox rows or held audio lines.
      this.proofGeneration++;
      for (const retry of this.storageRetries.values()) {
        if (retry.heldFiling) {
          retry.heldFiling.heldLineId = null;
          retry.heldFiling.settledAt = null;
          retry.heldFiling.settledConversationKey = null;
        }
      }
      for (const retry of this.heldClearRetries.values()) this.timers.clear(retry.timer);
      this.heldClearRetries.clear();
      const deferredStartupIds = [...this.deferredStartupReconciles];
      this.deferredStartupReconciles.clear();
      for (const reqId of deferredStartupIds) {
        try {
          this.fileRow(reqId, { reason: "restart-recovery", heldLineId: null });
        } catch (error) {
          console.warn("[voice-replies] rollback deferred file failed:", error instanceof Error ? error.message : String(error));
          let sessionId = "";
          let authorName = STORED_AUTHOR_NAME_FALLBACK;
          try {
            const row = readRow(reqId);
            if (row) {
              sessionId = row.session_id;
              authorName = author(row).name;
            }
          } catch { /* fall back to default author metadata if SQLite is unreadable */ }
          this.scheduleStorageRetry(
            reqId,
            sessionId,
            authorName,
            this.generation,
            this.now() + STORAGE_RETRY_WINDOW_MS,
            () => {
              this.fileRow(reqId, { reason: "restart-recovery", heldLineId: null });
              return true;
            },
          );
        }
      }
      this.registry.clearVoiceReplyFailures();
      const cleared = this.options.callHolds?.().clearAllProof();
      const holdsCleared = cleared ? cleared.ok : true;
      const beforeEpoch = cleared?.epoch;
      const repliesCleared = this.clearStaleHeldLinks(beforeEpoch);
      if ((!holdsCleared || !repliesCleared) && beforeEpoch !== undefined) this.scheduleProofCleanupRetry(beforeEpoch);
    }
    this.guard("publish", () => this.publishAll());
  }
}
