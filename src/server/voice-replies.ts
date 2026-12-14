import { followUpTitle, replyRefusal, replyTarget, reportAgeText, reportAuthorLabel, type ReplyTarget, type ReportAuthor } from "@shared/reports.ts";
import { STORED_AUTHOR_NAME_FALLBACK } from "@shared/display-name.ts";
import type { PendingTurn } from "@shared/types.ts";
import { VOICE_FLAG, type VoiceConfig } from "@shared/voice.ts";
import { ANNOUNCEMENT_FRESH_MS, announcementKey, VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
import { directAnswerLine, SPOKEN_REPLY_TAKEAWAY_CHARS } from "@shared/voice-direct-answers.ts";
import {
  boundedReplyText,
  NO_SPOKEN_VERSION,
  REPLY_DAY_MS,
  REPLY_IN_CONVERSATION,
  REPLY_IN_INBOX,
  REPLY_MORE_IN_INBOX,
  replyComplete,
  replyPlaybackVersion,
  replyTitle,
  VOICE_INBOX_REPLIES_FLAG,
  type ReplyHandledBy,
  type ReplyMute,
  type ReplySpokenVersion,
  type VoiceReplyItem,
} from "@shared/voice-replies.ts";
import type { VoiceSpeechJob } from "@shared/voice-speech.ts";
import { DIRECT_ANSWER_FALLBACK, longAnswerLevel, SPOKEN_REPLY_ANSWER_CHARS, type SpokenAnswerLevel } from "@shared/voice-direct-answers.ts";
import { openDb } from "./db.ts";
import { featureEnabled, onFeatureFlagsChanged } from "./feature-flags/index.ts";
import { FollowUps, type FollowUpOwner, type FollowUpRun, type FollowUpStanding, type FollowUpTaskPort } from "./follow-ups.ts";
import type { Registry } from "./registry.ts";
import { sessionReportAuthor, type SubmitOperatorTurn } from "./reports.ts";
import { unref } from "./util/timers.ts";
import { resolveSpeaker } from "./voice/announcements.ts";
import { getVoiceConfig, onVoiceConfigChanged } from "./voice/config.ts";
import { answerLengthEnabled } from "./voice/direct-answer-policy.ts";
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

interface Row {
  request_id: string;
  session_id: string;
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
}

/** How far a chain of replies to Replies is followed when deciding scope. Rows are capped by retention anyway. */
const SCOPE_CHAIN_LIMIT = 32;

/** Why a Reply's reply was refused, with its status. */
export class ReplyRefusal extends Error {
  constructor(message: string, readonly status: 404 | 409) {
    super(message);
  }
}

const NOT_LISTED = "This reply is not in the inbox.";

/**
 * The message a reply delivers: a line naming the Reply it answers by its age, the written reply
 * restated, then the operator's words. Self-contained, as a report reply is, so the agent needs no
 * memory of its answer to act on the reply.
 */
export function voiceReplyText(reply: Pick<VoiceReplyItem, "text" | "truncated" | "filedAt">, words: string, now: number): string {
  return [
    `Reply to your answer, filed ${reportAgeText(reply.filedAt, now)}.`,
    "",
    "Your answer:",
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
export function voiceReplyFollowUpIntent(reply: Pick<VoiceReplyItem, "text" | "truncated" | "author">, words: string): string {
  return [
    words.trim(),
    "",
    `This follows up a reply that ${reply.author.name} wrote before its session ended. ` +
      "That session is not resumed; this is a new task, and the reply below is its context.",
    "",
    "Reply:",
    "",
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
  wait(): void;
  /** The line was handed to a listener speaking `version`: frozen for the outcome. */
  handedOff(version: ReplySpokenVersion): void;
  /** How the line ended. */
  settled(outcome: AnnouncementOutcome): void;
  /** No line will be queued, or its admission was refused: file now. */
  file(): void;
}

const INERT: Omit<ReplyFiling, "cue"> = { tail: () => null, wait() {}, handedOff() {}, settled() {}, file() {} };

/** Whether the whole feature is effective: its flag and the two it builds on. */
export function voiceRepliesEnabled(): boolean {
  return featureEnabled(VOICE_FLAG) && featureEnabled(VOICE_SPOKEN_REPLIES_FLAG) && featureEnabled(VOICE_INBOX_REPLIES_FLAG);
}

function settings(): VoiceConfig["spokenReplies"] {
  return getVoiceConfig().spokenReplies;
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

function item(row: Row): VoiceReplyItem {
  return {
    id: row.request_id,
    sessionId: row.session_id,
    taskId: row.task_id,
    repository: row.repository,
    author: author(row),
    voiceId: row.voice_id ?? "",
    channel: row.channel === "voice" ? "voice" : "typed",
    text: row.written_text ?? "",
    truncated: !!row.truncated,
    // Whether any stored version could be said: the spoken answer counts while answer length is on.
    playable: replyPlaybackVersion(versionsOf(row), { long: answerLengthEnabled() }) !== null,
    filedAt: Number(row.filed_at),
    followUpTaskId: row.state === "filed" ? row.follow_up_task_id : null,
  };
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
  /** Counts the times the preview turned off. A line confirmed before the latest one never files or points at the inbox. */
  private generation = 0;
  /** Outcome deadlines of awaiting rows this process queued, by request id. */
  private readonly deadlines = new Map<string, unknown>();
  private wasEnabled: boolean;
  private retentionDays: number;
  /** Start a follow-up task, on the state machine Replies share with reports. */
  private readonly followUps: FollowUps<Row>;
  private readonly stopTasks: () => void;

  constructor(private readonly registry: Registry, private readonly options: ReplyManagerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.timers = options.timers ?? REAL_TIMERS;
    this.speakers = options.speakers ?? speakerStore;
    this.wasEnabled = voiceRepliesEnabled();
    this.retentionDays = settings().replyRetentionDays;
    // Startup, before anything can read: whatever passed the cap while the daemon was down goes
    // first, so recovery cannot restart an expired row's age; then a row still awaiting its line's
    // outcome when the daemon stopped was not fully spoken, so it files. A checkpoint still pending
    // or blocked when the last daemon stopped is lost with it, so one is always scheduled here.
    this.guard("startup", () => {
      this.sweep();
      if (this.wasEnabled) this.fileAwaitingAtStartup();
      this.emptyWalSoon();
    });
    if (this.wasEnabled) this.publishAll();
    this.stopFlags = onFeatureFlagsChanged(() => this.flagsChanged());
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
    this.stopFlags();
    this.stopConfig();
    this.stopTasks();
    this.timers.clear(this.sweepTimer);
    if (this.walTimer !== undefined) this.timers.clear(this.walTimer);
    this.walTimer = undefined;
    for (const timer of this.deadlines.values()) this.timers.clear(timer);
    this.deadlines.clear();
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
   */
  stage(sessionId: string, requestId: string, input: { takeaway?: string; covers?: boolean; spokenAnswer?: string; level?: SpokenAnswerLevel | null }): void {
    if (!this.enabled) return;
    const takeaway = input.takeaway && input.takeaway.length <= SPOKEN_REPLY_TAKEAWAY_CHARS ? input.takeaway : null;
    const level = longAnswerLevel(input.level);
    const spokenAnswer = level && input.spokenAnswer?.trim() && input.spokenAnswer.length <= SPOKEN_REPLY_ANSWER_CHARS ? input.spokenAnswer.trim() : null;
    this.guard("stage", () => openDb().prepare(`INSERT INTO voice_replies (request_id, session_id, takeaway, spoken_answer, spoken_level, covers, state, staged_at)
      VALUES (?, ?, ?, ?, ?, ?, 'staged', ?)
      ON CONFLICT(request_id) DO UPDATE SET
        covers = CASE WHEN voice_replies.takeaway IS NULL AND voice_replies.spoken_answer IS NULL THEN excluded.covers ELSE voice_replies.covers END,
        spoken_level = CASE WHEN voice_replies.spoken_answer IS NULL THEN excluded.spoken_level ELSE voice_replies.spoken_level END,
        spoken_answer = COALESCE(voice_replies.spoken_answer, excluded.spoken_answer),
        takeaway = COALESCE(voice_replies.takeaway, excluded.takeaway)
      WHERE voice_replies.state = 'staged' AND voice_replies.session_id = excluded.session_id`)
      .run(requestId, sessionId, takeaway, spokenAnswer, spokenAnswer ? level : null, Number(input.covers === true), this.now()));
  }

  // ---- confirmation and filing ----

  /**
   * A final was confirmed for a delivered operator request. Null while the feature is off, so the
   * final line keeps its legacy words. Otherwise the written final is stored on the request's row
   * and the answer says how the line speaks and when the row files. A request out of scope, or one
   * a report stands in for, files nothing and its line says the reply is in the conversation.
   */
  confirm(sessionId: string, requestId: string, final: WrittenFinal, _evidence: WrittenFinalEvidence, queuedLine: string,
    queuedAnswer: string | null = null): ReplyFiling | null {
    if (!this.enabled) return null;
    const inert = { ...INERT, cue: REPLY_IN_CONVERSATION };
    try {
      return this.track(sessionId, requestId, final, queuedLine, queuedAnswer) ?? inert;
    } catch (error) {
      console.warn("[voice-replies] confirm failed:", error instanceof Error ? error.message : String(error));
      return inert;
    }
  }

  private track(sessionId: string, requestId: string, final: WrittenFinal, queuedLine: string, queuedAnswer: string | null): ReplyFiling | null {
    const d = openDb();
    const delivery = d.prepare("SELECT channel FROM operator_request_deliveries WHERE request_id = ? AND session_id = ?")
      .get(requestId, sessionId) as { channel: "voice" | "typed" } | undefined;
    const session = this.registry.getSession(sessionId);
    if (!delivery || !session) return null;
    // Under `voice`, the default, a typed request is out of scope unless it answers a Reply whose own
    // request is in scope now (`inheritsScope`). Under `voice-and-cued` it is in scope only once one
    // of its lines was handed off, decided at filing: the final line's words are said only if it is
    // handed off, so they assume it will be.
    const scope = settings().replyScope;
    if (delivery.channel !== "voice" && scope === "voice" && !this.inheritsScope(requestId)) return this.drop(requestId);
    if (this.reportBound(requestId)) return this.drop(requestId);
    const speaker = resolveSpeaker(this.registry, this.speakers, { sessionId });
    const written = boundedReplyText(final.text);
    const who = sessionReportAuthor(this.registry, session);
    const now = this.now();
    const stored = d.prepare(`INSERT INTO voice_replies (request_id, session_id, caller_identity, speaker_key, voice_id,
        author_name, author_spoken_name, author_is_reference_name, author_resident_profile_id, task_id, repository, channel,
        written_text, truncated, state, confirmed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'staged', ?)
      ON CONFLICT(request_id) DO UPDATE SET caller_identity = excluded.caller_identity, speaker_key = excluded.speaker_key,
        voice_id = excluded.voice_id, author_name = excluded.author_name, author_spoken_name = excluded.author_spoken_name,
        author_is_reference_name = excluded.author_is_reference_name, author_resident_profile_id = excluded.author_resident_profile_id,
        task_id = excluded.task_id, repository = excluded.repository, channel = excluded.channel,
        written_text = excluded.written_text, truncated = excluded.truncated, confirmed_at = excluded.confirmed_at
      WHERE voice_replies.state = 'staged' AND voice_replies.confirmed_at IS NULL AND voice_replies.session_id = excluded.session_id
      RETURNING takeaway, spoken_answer, covers`)
      .get(requestId, sessionId, this.registry.operatorReplyIdentity(sessionId) ?? null, speaker.sourceKey, speaker.voiceId,
        who.labels?.fallback ?? who.name, who.labels?.spoken ?? null, Number(who.referenceNameActive !== undefined),
        who.residentProfileId, session.task?.id ?? null, session.repoRoot ?? null, delivery.channel,
        written.text, Number(written.truncated), now) as { takeaway: string | null; spoken_answer: string | null; covers: number } | undefined;
    // Confirmed once already (a retried notification) or past staging: the first decision stands.
    if (!stored) return null;
    // `covers` attests the takeaway it was staged with. Phase 1 keeps the first takeaway it was
    // given, which may predate this row (staged while the preview was off): the attestation counts
    // only when the line queued is that takeaway's.
    // A stored spoken answer is attested only when it is the one the line will speak: one staged again
    // after the preview turned on can differ from the first, which is what memory keeps.
    const attested = stored.takeaway !== null && directAnswerLine(stored.takeaway) === queuedLine
      && (stored.spoken_answer === null || stored.spoken_answer === queuedAnswer);
    const versions = { takeaway: stored.takeaway, spokenAnswer: stored.spoken_answer, covers: !!stored.covers && attested };
    // Read at every render, so a Replies mute made while the line waits changes where it points.
    const muted = () => this.replyMuted(speaker.sourceKey);
    let decided = false;
    let spoken: ReplySpokenVersion | null = null;
    const decide = (file: boolean) => {
      if (decided) return;
      decided = true;
      const timer = this.deadlines.get(requestId);
      if (timer !== undefined) this.timers.clear(timer);
      this.deadlines.delete(requestId);
      // Turned off since, even if on again: the row was discarded then, and nothing files.
      if (!active()) return;
      this.guard("file", () => {
        if (file) this.fileRow(requestId);
        else this.discard(requestId);
      });
    };
    const generation = this.generation;
    const active = () => this.enabled && this.generation === generation;
    // A scope narrowed to spoken requests while a typed request's line waits files nothing for it,
    // unless it is a reply to a Reply whose own request is still in scope.
    const fileable = () => active() && (delivery.channel === "voice" || settings().replyScope !== "voice" || this.inheritsScope(requestId));
    return {
      // Read at every render: once the preview is off nothing files, so a queued line goes back to
      // the legacy words rather than pointing at an inbox Reply that will not exist; out of scope,
      // it says the reply is in the conversation, as a request out of scope at confirmation does.
      get cue() { return !active() ? DIRECT_ANSWER_FALLBACK : fileable() && !muted() ? REPLY_IN_INBOX : REPLY_IN_CONVERSATION; },
      // "More" only when the rest will be listed: a muted speaker's Reply is filed but hidden.
      // Completeness is judged on the whole written final, not the stored 64 KiB.
      tail: version => fileable() && version !== "cue" && !muted() && !replyComplete(versions, version, final.text) ? REPLY_MORE_IN_INBOX : null,
      wait: () => {
        if (decided) return;
        const deadline = now + ANNOUNCEMENT_FRESH_MS + REPLY_OUTCOME_MARGIN_MS;
        this.guard("wait", () => openDb().prepare(`UPDATE voice_replies SET state = 'awaiting-outcome', outcome_deadline = ?
          WHERE request_id = ? AND state = 'staged'`).run(deadline, requestId));
        this.deadlines.set(requestId, this.timers.set(() => decide(true), Math.max(0, deadline - this.now())));
      },
      handedOff: version => { spoken ??= version; },
      settled: outcome => decide(!(outcome === "finished" && spoken !== null && settings().replyFiling === "unspoken"
        && replyComplete(versions, spoken, final.text))),
      file: () => decide(true),
    };
  }

  /** Nothing will file for this request: its staged versions are deleted now. */
  private drop(requestId: string): null {
    this.discard(requestId);
    return null;
  }

  private discard(requestId: string): void {
    const deleted = secure(d => d.prepare("DELETE FROM voice_replies WHERE request_id = ? AND state IN ('staged', 'awaiting-outcome')").run(requestId).changes);
    if (deleted) this.emptyWalSoon();
  }

  private reportBound(requestId: string): boolean {
    return !!openDb().prepare("SELECT 1 FROM reports WHERE request_id = ? LIMIT 1").get(requestId);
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

  /** File a confirmed row, or discard it when it is out of scope or a report now stands in for it. */
  private fileRow(requestId: string): void {
    const row = readRow(requestId);
    if (!row || (row.state !== "staged" && row.state !== "awaiting-outcome") || row.confirmed_at === null) return;
    if (!this.inScope(requestId, row.channel, row.speaker_key) || this.reportBound(requestId)) return this.discard(requestId);
    const filed = openDb().prepare(`UPDATE voice_replies SET state = 'filed', filed_at = ?, outcome_deadline = NULL
      WHERE request_id = ? AND state IN ('staged', 'awaiting-outcome') RETURNING *`).get(this.now(), requestId) as Row | undefined;
    if (filed) this.registry.upsertVoiceReply(item(filed));
  }

  private fileAwaitingAtStartup(): void {
    const awaiting = openDb().prepare("SELECT request_id FROM voice_replies WHERE state = 'awaiting-outcome'").all() as Array<{ request_id: string }>;
    for (const { request_id } of awaiting) this.guard("file", () => this.fileRow(request_id));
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

  /** A report was bound to this request: a Reply already filed for it leaves the inbox, handled by `report`. */
  reportPosted(requestId: string): void {
    this.guard("report", () => this.handle(requestId, "report"));
  }

  // ---- the inbox ----

  /** Every filed Reply not yet handled, oldest first. Empty while the feature is off. */
  list(): VoiceReplyItem[] {
    if (!this.enabled) return [];
    return (openDb().prepare("SELECT * FROM voice_replies WHERE state = 'filed' ORDER BY filed_at, request_id").all() as unknown as Row[])
      .map(item);
  }

  /**
   * One speaker's Replies as the inbox lists them: filed, not handled, and not muted. The one
   * answer to "which Replies can this agent's mark read mean", so the voice target and its notice agree.
   */
  listedFor(sourceKey: string): VoiceReplyItem[] {
    if (!this.enabled || this.replyMuted(sourceKey)) return [];
    return (openDb().prepare("SELECT * FROM voice_replies WHERE state = 'filed' AND speaker_key = ? ORDER BY filed_at, request_id")
      .all(sourceKey) as unknown as Row[]).map(item);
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

  private handle(requestId: string, by: ReplyHandledBy): boolean {
    const changed = openDb().prepare(`UPDATE voice_replies SET state = 'handled', handled_at = ?, handled_by = ?
      WHERE request_id = ? AND state = 'filed'`).run(this.now(), by, requestId).changes > 0;
    if (changed) this.registry.removeVoiceReply(requestId);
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
   */
  reply(requestId: string, words: string, submit: SubmitOperatorTurn): { reply: VoiceReplyItem; sessionId: string; pendingTurn: PendingTurn | null } {
    const row = this.enabled ? readRow(requestId) : undefined;
    if (!row || (row.state !== "filed" && row.state !== "handled")) throw new ReplyRefusal(NOT_LISTED, 404);
    if (row.state === "handled") throw new ReplyRefusal("This reply has already left the inbox.", 409);
    const reply = item(row);
    const target = this.replyTargetFor(reply);
    if (target.kind !== "live") throw new ReplyRefusal(replyRefusal(target, reportAuthorLabel(reply.author)), 409);
    const sent = submit(target.sessionId, voiceReplyText(reply, words, this.now()));
    if (!sent.ok) throw new ReplyRefusal(sent.error ?? "the message could not be queued", 409);
    // Accepted: handled now, whatever happens to the message next, and the request it became is
    // the one whose answer inherits this Reply's scope.
    const pendingTurn = sent.pendingTurn ?? null;
    const handled = openDb().prepare(`UPDATE voice_replies SET state = 'handled', handled_at = ?, handled_by = 'reply', reply_request_id = ?
      WHERE request_id = ? AND state = 'filed'`).run(this.now(), pendingTurn?.id ?? null, requestId).changes > 0;
    if (handled) this.registry.removeVoiceReply(requestId);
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
    const outcome = await this.followUps.run(requestId, words, port);
    const reply = outcome.item ? item(outcome.item) : null;
    return outcome.ok ? { ok: true, item: reply!, taskId: outcome.taskId } : { ...outcome, item: reply };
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
      const listed = d.prepare(`SELECT request_id FROM voice_replies WHERE state = 'filed' AND ${age} <= ?`).all(cutoff) as Array<{ request_id: string }>;
      const deleted = d.prepare(`DELETE FROM voice_replies WHERE ${age} IS NULL OR ${age} <= ?`).run(cutoff).changes;
      for (const { request_id } of listed) {
        const timer = this.deadlines.get(request_id);
        if (timer !== undefined) this.timers.clear(timer);
        this.deadlines.delete(request_id);
        if (this.enabled) this.registry.removeVoiceReply(request_id);
      }
      if (deleted) this.emptyWalSoon();
      return Number(deleted);
    });
  }

  // ---- the flag ----

  private publishAll(): void {
    this.registry.setReplyMutes(this.listMutes());
    for (const reply of this.list()) this.registry.upsertVoiceReply(reply);
  }

  /**
   * On: every unexpired filed Reply is listed again; nothing is filed retroactively. Off: the
   * section empties; every row not yet filed is deleted, so neither a line still waiting nor a
   * restart files it, even once the preview is on again; filed rows stay hidden and are deleted at
   * their cap.
   */
  private flagsChanged(): void {
    const enabled = voiceRepliesEnabled();
    if (enabled === this.wasEnabled) return;
    this.wasEnabled = enabled;
    if (enabled) {
      this.guard("publish", () => this.publishAll());
      return;
    }
    this.generation++;
    for (const timer of this.deadlines.values()) this.timers.clear(timer);
    this.deadlines.clear();
    this.registry.clearVoiceReplies();
    this.guard("disable", () => {
      const deleted = secure(d => d.prepare("DELETE FROM voice_replies WHERE state IN ('staged', 'awaiting-outcome')").run().changes);
      if (deleted) this.emptyWalSoon();
    });
  }
}
