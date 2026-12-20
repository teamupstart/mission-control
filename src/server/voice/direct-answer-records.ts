import { createHash, randomUUID } from "node:crypto";
import { ANNOUNCEMENT_FRESH_MS } from "@shared/voice-announcements.ts";
import type { VoiceConversationCoordinator } from "./conversation.ts";
import { spokenFinalEligibility } from "./direct-answer-policy.ts";
import { injectionFingerprint } from "../injections.ts";
import { sessionMessages, type SessionMessages } from "../harness/index.ts";
import type { ReplyEvidencePage, ReplyGenerationEvidence } from "../harness/types.ts";
import type { Registry } from "../registry.ts";
import { openDb } from "../db.ts";
import { noteAchievementActivity } from "../achievements/activity.ts";
import type { Session, TranscriptMessage } from "@shared/types.ts";
import { directAnswerLine, finalReceiptLine, parseRequestLine, parseWrittenReply, writtenReplyReceipt, type DirectAnswerPolicy, type SpokenAnswerLevel, type SpokenReplyKind, type SpokenReplyInput, type SpokenReplyOutcome } from "@shared/voice-direct-answers.ts";

// A relaunched resident can retain a profile and a voice. Only the original run may settle its request.
const currentResidentRun = `(resident_run_id IS NULL OR EXISTS (
  SELECT 1 FROM resident_runs r JOIN tasks t ON r.task_id = t.id
  WHERE r.id = resident_run_id AND r.ended_at IS NULL AND t.session_id = operator_request_deliveries.session_id))`;

export function verifiedAnswerDelivery(sessionId: string, requestId: string) {
  return openDb().prepare(`SELECT answer_policy, answer_level, reply_kind, caller_identity, resident_run_id, staged_at, work_started_at FROM operator_request_deliveries
    WHERE session_id = ? AND request_id = ? AND final_record_id IS NOT NULL`).get(sessionId, requestId) as {
      // Null only for an unstaged final settled as `unstaged-single-input`.
      answer_policy: DirectAnswerPolicy | null;
      /** The answer length recorded at delivery while `voice-answer-length` was on; null reads as Brief. */
      answer_level: SpokenAnswerLevel | null;
      reply_kind: SpokenReplyKind | null; caller_identity: string; resident_run_id: string | null; staged_at: number | null; work_started_at: number | null;
    } | undefined;
}

/** The answer length a delivered request was given, or null (Brief) for one recorded without it. */
export function deliveredAnswerLevel(requestId: string): SpokenAnswerLevel | null {
  const row = openDb().prepare("SELECT answer_level FROM operator_request_deliveries WHERE request_id = ?").get(requestId) as
    { answer_level: SpokenAnswerLevel | null } | undefined;
  return row?.answer_level ?? null;
}

// Answer content lives in memory until final verification. A restarted daemon uses the generic cue.
const takeaways = new Map<string, { line: string; spokenAnswer: string | null; expires: number }>();
/**
 * The staged answer for a confirmed final, taken once: the takeaway as a direct answer speaks it
 * (or the fallback), and the longer spoken answer as the agent wrote it, unchecked, or null.
 */
export function takeWrittenAnswer(requestId: string): { line: string; spokenAnswer: string | null } {
  const saved = takeaways.get(requestId);
  takeaways.delete(requestId);
  const live = saved && saved.expires > Date.now() ? saved : null;
  return { line: directAnswerLine(live?.line ?? null), spokenAnswer: live?.spokenAnswer ?? null };
}

/** A fast responder can see the prompt while its outbox pickup or launch is still settling. */
export function operatorDeliveryPending(sessionId: string, taskId: string | null, requestId: string): boolean {
  return !!openDb().prepare(`SELECT 1 FROM pending_turns WHERE id = ? AND operator_session_id = ? AND state = 'sending'
    UNION ALL SELECT 1 FROM tasks WHERE id = ? AND operator_dispatch_request_id = ?
      AND (session_id = ? OR (session_id IS NULL AND status = 'dispatching'))
      AND NOT EXISTS (SELECT 1 FROM operator_request_deliveries WHERE request_id = ?)
    LIMIT 1`).get(requestId, sessionId, taskId, requestId, sessionId, requestId);
}

const pendingDelivery = `final_record_id IS NULL AND cancelled_at IS NULL AND ${currentResidentRun}`;
const awaitingStart = `work_started_at IS NULL AND staged_at IS NULL AND work_turn_ended_at IS NULL AND ${pendingDelivery}`;
/** Catch up one bounded transcript page. Only the periodic reader can publish a verified final. */
function checkWorkStartTranscript(session: Session, delivery: Delivery): boolean | "pending" {
  if (!delivery.request_fingerprints && !delivery.scan_file && !delivery.request_record_id) return true;
  const transcript = sessionMessages(session);
  const progress = transcript && scanDelivery(delivery, transcript, session.agentSessionId);
  if (progress === "written-final") return false;
  // Reaching EOF can precede the native echo. The scanner binds request_record_id
  // only when the user record matches the delivered request and its fingerprint.
  if (progress == null || progress === "more" || !delivery.request_record_id) return "pending";
  // The user record stays bound after another input takes over its native turn.
  return progress === true || progress === "single-input" || progress === "uptake";
}

/** Consume the first processing receipt even when playback is disabled, so retries stay silent. */
export function recordWorkStart(session: Session, identity: string, requestId: string) {
  const d = openDb();
  const delivery = d.prepare(`SELECT ${deliveryFields} FROM operator_request_deliveries
    WHERE request_id = ? AND session_id = ? AND caller_identity = ? AND ${awaitingStart}`)
    .get(requestId, session.id, identity) as unknown as Delivery | undefined;
  if (delivery) {
    const ready = checkWorkStartTranscript(session, delivery);
    if (ready !== true) return ready === "pending" ? "pending" : null;
    const row = d.prepare(`UPDATE operator_request_deliveries SET work_started_at = ?
      WHERE request_id = ? AND session_id = ? AND caller_identity = ? AND ${awaitingStart}
      RETURNING resident_run_id, caller_identity`)
      .get(Date.now(), requestId, session.id, identity) as { resident_run_id: string | null; caller_identity: string } | undefined;
    if (row) return { ...row, conversation: delivery.answer_policy === "conversation" };
  }
  const previous = d.prepare(`SELECT 1 FROM operator_request_deliveries WHERE request_id = ?
    AND session_id = ? AND caller_identity = ? AND work_started_at IS NOT NULL AND ${currentResidentRun}`)
    .get(requestId, session.id, identity);
  return previous ? "duplicate" : null;
}

export function workStartCurrent(requestId: string, alreadyDelivered = false): boolean {
  return !!openDb().prepare(`SELECT 1 FROM operator_request_deliveries WHERE request_id = ?
    AND cancelled_at IS NULL AND ${currentResidentRun}
    AND (? OR (work_turn_ended_at IS NULL AND final_record_id IS NULL))`).get(requestId, Number(alreadyDelivered));
}

/** The native turn can end while a start is queued or synthesizing, between periodic scans. */
export function workStartHandoffReady(session: Session, identity: string, requestId: string): boolean | "pending" {
  const row = openDb().prepare(`SELECT ${deliveryFields} FROM operator_request_deliveries
    WHERE request_id = ? AND session_id = ? AND caller_identity = ? AND work_started_at IS NOT NULL
      AND work_turn_ended_at IS NULL AND ${pendingDelivery}`).get(requestId, session.id, identity) as unknown as Delivery | undefined;
  if (!row) return false;
  const progress = checkWorkStartTranscript(session, row);
  return workStartCurrent(requestId) && progress;
}

/** A live update must still own its native input. An older work receipt alone
 * is insufficient, even within the same work episode. */
export function liveWorkRequest(session: Session, identity: string, requestId: string, granted: boolean) {
  const cycle = session.workCycle;
  if (!cycle?.active || !session.stateConfirmed || session.state !== "working") return false;
  const row = openDb().prepare(`SELECT answer_policy, delivered_at FROM operator_request_deliveries
    WHERE request_id = ? AND session_id = ? AND caller_identity = ? AND staged_at IS NULL
      AND work_started_at IS NOT NULL AND request_record_id IS NOT NULL AND work_turn_ended_at IS NULL AND ${pendingDelivery}`)
    .get(requestId, session.id, identity) as { answer_policy: string | null; delivered_at: number } | undefined;
  if (!row || (row.answer_policy === "conversation" ? !granted :
    cycle.completedAt !== null && row.delivered_at <= cycle.completedAt)) return false;
  return workStartHandoffReady(session, identity, requestId);
}

interface Delivery {
  answer_policy: DirectAnswerPolicy | null;
  request_id: string; session_id: string; caller_identity: string; receipt: string | null; staged_at: number | null;
  request_record_id: string | null; request_fingerprints: string | null; request_seen: number;
  proposed_final_hash: string | null; legacy_final_hash: string | null; native_turn_id: string | null; native_reply_cursor: string | null;
  legacy_untagged_hash: string | null;
  scan_file: string | null; scan_offset: number | null; scan_generation_json: string | null; delivered_at: number;
}
const deliveryFields = `answer_policy, request_id, session_id, caller_identity, receipt, staged_at, request_record_id,
  request_fingerprints, request_seen, proposed_final_hash, legacy_final_hash, legacy_untagged_hash, native_turn_id, native_reply_cursor, scan_file, scan_offset, scan_generation_json, delivered_at`;

interface ScanGenerationState {
  generation: ReplyGenerationEvidence | null;
  turnId: string | null;
  providerKey: string | null;
  mixedProviders: boolean;
}

function parseScanGenerationState(raw: string | null): ScanGenerationState {
  if (!raw) return { generation: null, turnId: null, providerKey: null, mixedProviders: false };
  try {
    const parsed = JSON.parse(raw) as Partial<ScanGenerationState>;
    const gen = parsed.generation && typeof parsed.generation === "object"
      ? {
          provider: typeof parsed.generation.provider === "string" ? parsed.generation.provider : null,
          model: typeof parsed.generation.model === "string" ? parsed.generation.model : null,
          endpoint: typeof parsed.generation.endpoint === "string" ? parsed.generation.endpoint : null,
        }
      : null;
    return {
      generation: gen,
      turnId: typeof parsed.turnId === "string" ? parsed.turnId : null,
      providerKey: typeof parsed.providerKey === "string" ? parsed.providerKey : null,
      mixedProviders: parsed.mixedProviders === true,
    };
  } catch {
    return { generation: null, turnId: null, providerKey: null, mixedProviders: false };
  }
}

/** Select final-writing instructions from the grant persisted for this delivery. */
export function stageWrittenReply(sessionId: string, identity: string, input: SpokenReplyInput, transcript?: SessionMessages | null,
  threadId?: string | null, conversation?: Pick<VoiceConversationCoordinator, "requestCorrection" | "replyEligibility">): SpokenReplyOutcome |
  { needsSummary: true; receipt?: never } | { pending: true; receipt?: never } | { needsWrittenAnswer: true; receipt?: never } | null {
  if (!input.final) return null;
  const d = openDb();
  const delivery = d.prepare(`SELECT ${deliveryFields} FROM operator_request_deliveries WHERE request_id = ?
    AND session_id = ? AND caller_identity = ? AND ${pendingDelivery}`).get(input.requestId, sessionId, identity) as unknown as Delivery | undefined;
  if (!delivery || (input.afterAdditionalInput && delivery.staged_at === null)) return null;
  const eligibility = delivery.answer_policy === "conversation" ? conversation?.replyEligibility(sessionId, input.requestId) : undefined;
  if (eligibility?.status === "pending") return { pending: true };
  if (eligibility?.status === "unconfirmed") return null;
  // The MCP call can arrive before the periodic transcript reader sees the delivered prompt.
  const progress = !delivery.receipt && transcript && scanDelivery(delivery, transcript, threadId);
  // Reading a steer can authorize its start. Its written reply still needs independent evidence.
  const native = progress === "uptake" ? false : progress;
  if (native === "more" || (input.afterAdditionalInput && native)) return { pending: true };
  // Bind the proposed prose while this is still the turn's only input. A later accepted
  // steer can precede the model's next read, so a plain-final grant must survive that race.
  const inCall = eligibility?.status === "eligible";
  const needsProposal = inCall || (native === "single-input" && Object.values(spokenFinalEligibility(delivery.answer_policy, input.kind)).some(Boolean));
  const digest = input.writtenAnswer?.trim() ? hashProse(input.writtenAnswer.trim()) : null;
  if (needsProposal && !digest && !delivery.proposed_final_hash) return { needsWrittenAnswer: true };
  if (delivery.proposed_final_hash && digest && digest !== delivery.proposed_final_hash && !input.afterAdditionalInput) return null;
  if (inCall && delivery.staged_at === null && input.writtenAnswer &&
      conversation?.requestCorrection(sessionId, input.requestId, input.writtenAnswer)) return { needsSummary: true };
  const issueReceipt = !native && (!!input.afterAdditionalInput || !delivery.proposed_final_hash);
  const row = d.prepare(`UPDATE operator_request_deliveries SET
    receipt = CASE WHEN staged_at IS NULL OR (receipt IS NULL AND ?) THEN ? ELSE receipt END,
    proposed_final_hash = COALESCE(proposed_final_hash, ?), reply_kind = ?, staged_at = COALESCE(staged_at, ?), scan_file = COALESCE(scan_file, ?)
    WHERE request_id = ? AND ${pendingDelivery} AND (reply_kind IS NULL OR reply_kind = ?) RETURNING receipt, proposed_final_hash`)
    .get(Number(issueReceipt), native ? null : randomUUID(), needsProposal ? digest : null,
      input.kind, Date.now(), transcript?.read.snapshot?.(transcript.path)?.fileId ?? null, input.requestId, input.kind) as { receipt: string | null; proposed_final_hash: string | null } | undefined;
  if (!row) return null;
  if (input.afterAdditionalInput && !row.receipt) return { pending: true };
  // The first staging wins: a spoken answer is kept beside the takeaway it was given with.
  if ((input.takeaway || input.spokenAnswer) && !takeaways.has(input.requestId)) {
    takeaways.set(input.requestId, { line: directAnswerLine(input.takeaway), spokenAnswer: input.spokenAnswer?.trim() || null,
      expires: Date.now() + 120_000 });
  }
  if (row.receipt) return { instruction: "append-receipt", receipt: row.receipt };
  return { instruction: row.proposed_final_hash ? "exact-prose" : "ordinary", receipt: null };
}

/** A native final can discharge one staged request once, including after a daemon restart. */
export function bindWrittenReply(identity: string, message: TranscriptMessage, expectedRequest?: string): string | null {
  if (message.role !== "assistant" || !message.writtenReplyReceipt || !message.id || message.tools.length) return null;
  return settleFinal(identity, message.id, message.writtenReplyReceipt, "receipt", expectedRequest);
}

/** Only `unstaged-single-input` settles an unstaged row, and it never settles a staged one. */
function settleFinal(identity: string, recordId: string, receipt: string | null, evidence: WrittenFinalEvidence, requestId?: string): string | null {
  const row = openDb().prepare(`UPDATE OR IGNORE operator_request_deliveries
    SET final_record_id = ?, final_evidence = ?, settle_blocker = NULL, settle_blocker_at = NULL, scan_generation_json = NULL
    WHERE caller_identity = ? AND receipt IS ? AND (staged_at IS NULL) = (? = 'unstaged-single-input') AND (? IS NULL OR request_id = ?)
      AND ${pendingDelivery} RETURNING request_id, channel = 'voice' AND resident_run_id IS NOT NULL AS spokenToResident`)
    .get(recordId, evidence, identity, receipt, evidence, requestId ?? null, requestId ?? null) as
    { request_id: string; spokenToResident: number } | undefined;
  // A resident answering a spoken message raises no registry event, and it is what All stations counts.
  if (row?.spokenToResident) noteAchievementActivity();
  return row?.request_id ?? null;
}

// Boundary searches perform file I/O only. Settlement always happens on a fresh
// synchronous scan, after rechecking the recipient, delivery and file identity.
interface BoundarySearch {
  fileId: string; path: string; start: number; size: number; version: string;
  controller: AbortController; lastRead: number; result?: ReplyEvidencePage;
}
const oversizedSearches = new Map<string, BoundarySearch>();

function readReplyPage(requestId: string, transcript: SessionMessages, start: number,
  snapshot: { fileId?: string; size: number; version: string }): ReplyEvidencePage | "searching" {
  const read = transcript.read.replyEvidenceAfter!;
  let through: number | undefined;
  const existing = oversizedSearches.get(requestId);
  if (existing) {
    if (existing.path === transcript.path && existing.fileId === snapshot.fileId && existing.start === start
        && (existing.version === snapshot.version || snapshot.size > existing.size)) {
      existing.lastRead = Date.now();
      if (!existing.result) return "searching";
      through = existing.result.partialTailEnd;
      if (through === undefined || through === snapshot.size) return existing.result;
      if (through > snapshot.size) through = undefined;
    }
    existing.controller.abort();
    oversizedSearches.delete(requestId);
  }
  const page = read(transcript.path, start, 40, through);
  if (!page.finishOversizedRecord) return page;
  const search: BoundarySearch = { path: transcript.path, start, size: snapshot.size, version: snapshot.version,
    fileId: snapshot.fileId!, controller: new AbortController(), lastRead: Date.now() };
  oversizedSearches.set(requestId, search);
  void page.finishOversizedRecord(search.controller.signal).then(result => { search.result = result; }, () => {
    if (oversizedSearches.get(requestId) === search) oversizedSearches.delete(requestId);
    // An abort is the scan replacing or retiring its own search, not a failed one. This runs
    // outside the periodic scan's guard, so a failed write must not become an unhandled rejection.
    if (search.controller.signal.aborted) return;
    try { recordBlocker(requestId, "oversized-abandoned"); } catch { /* The code is diagnostic only. */ }
  });
  return "searching";
}

/**
 * How a written final was attributed to its request, persisted as `final_evidence`.
 * `unstaged-single-input` settles a request whose agent never called spoken_reply, only
 * from a native turn that held this request alone (a `turn:` or `entry:` cursor). It has
 * no reply kind, so nothing speaks for it.
 */
export type WrittenFinalEvidence = "receipt" | "exact-prose" | "parent-chain" | "turn-only" | "unstaged-single-input";
/** The confirmed final: its native record id, text with any trailing receipt removed, and optional harness generation evidence. Never logged. */
export interface WrittenFinal {
  recordId: string;
  text: string;
  generation?: ReplyGenerationEvidence | null;
  mixedProviders?: boolean;
}
export type OnWrittenFinal = (sessionId: string, requestId: string, evidence: WrittenFinalEvidence, final: WrittenFinal) => void;

/**
 * Why the periodic scan is not settling a pending row, persisted as `settle_blocker`. Metadata
 * only: never transcript text, request words or a takeaway. Two kinds:
 * - A read condition (`READ_BLOCKERS`) describes the scan failing to reach or read the
 *   transcript. The next read of the row that succeeds clears it, so it names a current cause.
 * - A final outcome (the rest) describes a final the scan saw and could not accept. It stays
 *   until a later final settles the row, because the row then waits for another final. A later
 *   read condition never replaces it; a later final outcome does.
 * Settlement clears either kind. No code means no blocker was recorded, not that the row is
 * still watched: an unstaged row stops being watched without a code when it loses its turn.
 * `shared-turn` covers every final that could not be attributed to this request alone,
 * including one final carrying several receipts.
 */
export type SettleBlocker = "session-gone" | "identity-changed" | "transcript-unavailable" | "file-replaced" | "transcript-shrunk"
  | "page-misaligned" | "oversized-abandoned" | "receipt-missing" | "prose-mismatch" | "shared-turn" | "cancelled" | "scan-error";

const RECEIPT_LINE_PREFIX = finalReceiptLine("").slice(0, -1);

const READ_BLOCKERS: readonly SettleBlocker[] = ["session-gone", "identity-changed", "transcript-unavailable",
  "file-replaced", "transcript-shrunk", "page-misaligned", "oversized-abandoned", "scan-error"];

/** A read of the row succeeded: a read condition recorded earlier no longer holds. */
function clearReadBlocker(requestId: string): void {
  openDb().prepare(`UPDATE operator_request_deliveries SET settle_blocker = NULL, settle_blocker_at = NULL
    WHERE request_id = ? AND settle_blocker IN (SELECT value FROM json_each(?))`).run(requestId, JSON.stringify(READ_BLOCKERS));
}

/** SQL guard: a read condition never replaces a final outcome, which only a later final may clear. */
const READ_CODE_MAY_WRITE = `(settle_blocker IS NULL OR settle_blocker IN (SELECT value FROM json_each('${JSON.stringify(READ_BLOCKERS)}')))`;

function recordBlocker(requestId: string, code: SettleBlocker): void {
  const guard = READ_BLOCKERS.includes(code) ? `AND ${READ_CODE_MAY_WRITE}` : "";
  openDb().prepare(`UPDATE operator_request_deliveries SET settle_blocker = ?, settle_blocker_at = ?
    WHERE request_id = ? AND final_record_id IS NULL AND settle_blocker IS NOT ? ${guard}`).run(code, Date.now(), requestId, code);
}

/** An unstaged request stays watched for its own final this long after delivery (D7). */
export const UNSTAGED_FINAL_WATCH_MS = 24 * 60 * 60_000;
/** A session that left the registry this recently marks its staged rows `session-gone`. */
const SESSION_GONE_WINDOW_MS = UNSTAGED_FINAL_WATCH_MS;

// An `entry:` cursor holds the records proven to descend from the delivered request through
// native parent links, newest last. Claude branches inside one turn: each of several parallel
// tool results names its own tool_use record as parent, and the next assistant record follows
// whichever result was written last. Descent from any member is the same proof as descent
// from the newest one. Only recent members are kept; a parent older than that breaks the chain.
const ENTRY_CHAIN_LIMIT = 64;
function entryChain(cursor: string | null): string[] | null {
  if (!cursor?.startsWith("entry:")) return null;
  const rest = cursor.slice("entry:".length);
  // Before the chain was a list, the cursor named one record.
  if (!rest.startsWith("[")) return [rest];
  try {
    const ids: unknown = JSON.parse(rest);
    return Array.isArray(ids) && ids.length && ids.every(id => typeof id === "string") ? ids as string[] : null;
  } catch { return null; }
}
const entryCursor = (ids: string[]) => "entry:" + JSON.stringify(ids.slice(-ENTRY_CHAIN_LIMIT));
/** Extend the owned chain with a record whose parent descends from the request, or lose ownership. */
function extendEntry(cursor: string | null, parentId: string | null | undefined, id: string): string | null {
  const chain = entryChain(cursor);
  if (!chain || typeof parentId !== "string" || !chain.includes(parentId)) return null;
  return entryCursor([...chain.filter(member => member !== id), id]);
}

/** Read only the native transcript located by the registered recipient. A replaced file or episode cannot settle its predecessor. */
export function scanWrittenReplies(registry: Pick<Registry, "sessionIds" | "getSession" | "operatorReplyIdentity">,
  onFinal: OnWrittenFinal): void {
  // A cancelled request or a retired session stops polling its continuation.
  for (const [id, search] of oversizedSearches) {
    if (Date.now() - search.lastRead < 30_000) continue;
    search.controller.abort();
    oversizedSearches.delete(id);
    recordBlocker(id, "oversized-abandoned");
  }
  for (const [id, entry] of takeaways) if (entry.expires <= Date.now()) takeaways.delete(id);
  const now = Date.now();
  const sessions = JSON.stringify(Array.from(registry.sessionIds()));
  const d = openDb();
  d.prepare(`UPDATE operator_request_deliveries SET settle_blocker = 'session-gone', settle_blocker_at = ?
    WHERE staged_at >= ? AND final_record_id IS NULL AND settle_blocker IS NOT 'session-gone' AND ${READ_CODE_MAY_WRITE}
      AND session_id NOT IN (SELECT value FROM json_each(?)) AND ${pendingDelivery}`).run(now, now - SESSION_GONE_WINDOW_MS, sessions);
  if (sessions === "[]") return;
  // An unstaged request stays watched while its native turn holds it alone, for its own
  // final (D7). A shared, uptake or lost cursor or a cancel stops the watch. An ended turn
  // stops it through the cursor, which a consumed end resets: a work-start check can record
  // the end and still leave the final unread for this reader. A bound request never marked seen
  // was bound by a catch-up read that stopped at its final before saving any progress; it
  // replays from the saved offset. Any read that gets past the request saves it as seen.
  const staged = d.prepare(`SELECT ${deliveryFields} FROM operator_request_deliveries
    WHERE session_id IN (SELECT value FROM json_each(?))
      AND ((work_started_at >= ? AND work_turn_ended_at IS NULL) OR staged_at IS NOT NULL OR (request_fingerprints IS NOT NULL AND request_record_id IS NULL)
        OR (staged_at IS NULL AND request_record_id IS NOT NULL AND delivered_at >= ?
          AND (native_reply_cursor LIKE 'turn:%' OR native_reply_cursor LIKE 'entry:%' OR request_seen = 0)))
      AND ${pendingDelivery}`).all(sessions, now - ANNOUNCEMENT_FRESH_MS, now - UNSTAGED_FINAL_WATCH_MS) as unknown as Delivery[];
  for (const row of staged) {
    const session = registry.getSession(row.session_id);
    if (!session) continue;
    if (registry.operatorReplyIdentity(session.id) !== row.caller_identity) {
      recordBlocker(row.request_id, "identity-changed");
      continue;
    }
    const transcript = sessionMessages(session);
    if (transcript) scanDelivery(row, transcript, session.agentSessionId, onFinal);
    else recordBlocker(row.request_id, "transcript-unavailable");
  }
}

/** Advance a bounded page. Null means the transcript could not be checked through a stable boundary. */
function scanDelivery(row: Delivery, transcript: SessionMessages, threadId: string | null | undefined,
  onFinal?: OnWrittenFinal): boolean | "single-input" | "uptake" | "more" | "written-final" | null {
  const d = openDb();
  // Only the periodic reader records why it gave up. A tool call's catch-up read never does.
  const blocked = (code: SettleBlocker) => {
    if (onFinal) recordBlocker(row.request_id, code);
    return null;
  };
  const snapshot = transcript.read.snapshot?.(transcript.path);
  if (!snapshot?.fileId) return blocked("transcript-unavailable");
  if (row.scan_file && snapshot.fileId !== row.scan_file) return blocked("file-replaced");
  const offset = row.scan_offset ?? 0;
  let cursor = row.native_reply_cursor;
  // A start cursor has observed a Codex turn boundary but no input yet. A turn cursor
  // owns its only input. A shared turn can verify only its previously proposed prose.
  // An entry cursor names the tip of a Claude or Pi parent chain. Uptake proves only a work start.
  const ownsRequest = () => !!cursor && (cursor.startsWith("turn:") || cursor.startsWith("entry:"));
  const binding = () => {
    if (cursor === "uptake") return "uptake" as const;
    return cursor?.startsWith("turn:") ? "single-input" as const : ownsRequest();
  };
  // An exact-prose grant binds even a single-input turn to the proposed words.
  // A shared turn also needs that grant to identify which input the final answers.
  const proseEvidence = (text: string): WrittenFinalEvidence | null => {
    if (row.proposed_final_hash) {
      return (ownsRequest() || cursor?.startsWith("shared:")) && hashProse(text.trim()) === row.proposed_final_hash
        ? "exact-prose" : null;
    }
    if (cursor?.startsWith("entry:")) return "parent-chain";
    return cursor?.startsWith("turn:") ? "turn-only" : null;
  };
  if (snapshot.size < offset) return blocked("transcript-shrunk");
  if (snapshot.size === offset) {
    if (onFinal) clearReadBlocker(row.request_id);
    return binding();
  }
  let page;
  if (!transcript.read.replyEvidenceAfter) return blocked("transcript-unavailable");
  try { page = readReplyPage(row.request_id, transcript, offset, snapshot); }
  catch { return blocked("scan-error"); }
  if (page === "searching") return "more";
  const after = transcript.read.snapshot?.(transcript.path);
  if (page.start !== offset || after?.fileId !== snapshot.fileId || (page.partialTailEnd ?? page.end) > after.size) return blocked("page-misaligned");
  // The transcript was reached and read through a stable boundary.
  if (onFinal) clearReadBlocker(row.request_id);
  if (page.skippedRecord) cursor = null;
  let seen = !!row.request_seen;
  let turnId = row.native_turn_id;
  let legacyHash = row.legacy_final_hash;
  let untaggedHash = row.legacy_untagged_hash;
  let cancelled = false;
  const initialGenState = parseScanGenerationState(row.scan_generation_json);
  let turnGeneration: ReplyGenerationEvidence | null = initialGenState.generation;
  let turnGenerationTurnId: string | null = initialGenState.turnId;
  let turnProviderKey: string | null = initialGenState.providerKey;
  let mixedProviders = initialGenState.mixedProviders;
  const resetGeneration = (nextTurnId: string | null = null) => {
    turnGeneration = null;
    turnGenerationTurnId = nextTurnId;
    turnProviderKey = null;
    mixedProviders = false;
  };
  const noteGeneration = (gen: ReplyGenerationEvidence | undefined, recordTurnId?: string) => {
    if (!gen) return;
    if (recordTurnId && turnGenerationTurnId && recordTurnId !== turnGenerationTurnId) {
      resetGeneration(recordTurnId);
    } else if (recordTurnId && !turnGenerationTurnId) {
      turnGenerationTurnId = recordTurnId;
    }
    const provider = gen.provider?.trim().toLowerCase() ?? "";
    const endpoint = gen.endpoint?.trim().toLowerCase() ?? "";
    const key = provider || endpoint ? `${provider}|${endpoint}` : null;
    if (key) {
      if (turnProviderKey !== null && turnProviderKey !== key) mixedProviders = true;
      turnProviderKey = key;
    }
    turnGeneration = {
      provider: gen.provider ?? turnGeneration?.provider ?? null,
      model: gen.model ?? turnGeneration?.model ?? null,
      endpoint: gen.endpoint ?? turnGeneration?.endpoint ?? null,
    };
  };
  // Ending processing retires its start even when the final has no proposal or its prose differs.
  // Keep settlement separate: only the verified final path below can admit final speech.
  const endOwnedTurn = (recordTurnId?: string, keepAncestry = false) => {
    // A steer bound to a known turn needs a matching end. With no turn ID to match,
    // its uptake lasts only until the first terminal boundary.
    if (cursor === "uptake") {
      if (turnId && recordTurnId !== turnId) return;
    } else if (recordTurnId !== undefined && recordTurnId !== turnId) return;
    if (cursor === "uptake" || ownsRequest() || (seen && row.request_record_id && turnId && recordTurnId === turnId) || cursor?.startsWith("shared:")) {
      d.prepare(`UPDATE operator_request_deliveries SET work_turn_ended_at = ?
        WHERE request_id = ? AND work_turn_ended_at IS NULL`).run(Date.now(), row.request_id);
    }
    if (!keepAncestry) cursor = null;
  };
  for (const record of page.records) {
    if (record.threadId && record.threadId !== threadId) continue;
    if (record.kind === "context") {
      if (seen && turnId && record.turnId && record.turnId !== turnId) continue;
      noteGeneration(record.generation, record.turnId);
      continue;
    }
    if (record.kind === "start") {
      if (seen && turnId !== record.turnId) { cancelled = true; break; }
      turnId = record.turnId;
      cursor = seen ? null : "start:" + turnId;
      legacyHash = null;
      untaggedHash = null;
      // Preserve a turn's own pre-start context (tagged for this turn, or emitted after the
      // previous turn ended) while never carrying an earlier turn's generation forward.
      const contextBelongsToThisTurn =
        turnGeneration !== null
        && (turnGenerationTurnId === record.turnId || turnGenerationTurnId === null);
      if (contextBelongsToThisTurn) {
        turnGenerationTurnId = record.turnId;
      } else {
        resetGeneration(record.turnId);
      }
      continue;
    }
    // A handoff can begin between native turn boundaries. The verified user record
    // may establish its own turn before the scan sees a matching start event.
    if (record.turnId && turnId && record.turnId !== turnId && (seen || record.kind !== "message" || record.role !== "user")) continue;
    if (record.kind === "abort") {
      if (seen) { cancelled = true; break; }
      cursor = null;
      resetGeneration(null);
      continue;
    }
    if (record.kind === "end") {
      endOwnedTurn(record.turnId);
      if (!seen || record.turnId === undefined || record.turnId === turnId) {
        resetGeneration(null);
      }
      continue;
    }
    if (record.kind === "link") {
      if (cursor?.startsWith("entry:")) cursor = extendEntry(cursor, record.parentId, record.id);
      continue;
    }

    let recordId: string;
    let receipt: string | null;
    let evidence: WrittenFinalEvidence | null;
    // Why a final seen after the request could not settle it, decided with the evidence,
    // before the turn's end retires the cursor that explains it.
    let miss: SettleBlocker;
    // A final naming this receipt beside another request's answers several requests at once.
    const receiptMiss = (text: string): SettleBlocker =>
      row.receipt && text.includes(finalReceiptLine(row.receipt)) ? "shared-turn" : "receipt-missing";
    const proseMiss = (): SettleBlocker =>
      row.proposed_final_hash && (ownsRequest() || cursor?.startsWith("shared:")) ? "prose-mismatch" : "shared-turn";
    if (record.kind === "complete") {
      evidence = record.turnId === turnId ? proseEvidence(record.text) : null;
      miss = proseMiss();
      endOwnedTurn(record.turnId);
      const [digest, proseId] = legacyHash?.split("/") ?? [];
      if (!seen) {
        resetGeneration(null);
        continue;
      }
      noteGeneration(record.generation, record.turnId);
      // Older staged legacy records used the exact, untrimmed native text.
      const trimmed = record.text.trim();
      const completedHash = hashProse(trimmed);
      const untrimmedHash = trimmed === record.text ? completedHash : hashProse(record.text);
      const matchesCandidate = digest === completedHash || digest === untrimmedHash;
      const confirmsUntagged = evidence === "turn-only" && !row.receipt && (untaggedHash === completedHash || untaggedHash === untrimmedHash);
      if (!matchesCandidate && !confirmsUntagged) {
        blocked(row.receipt ? receiptMiss(record.text) : miss);
        resetGeneration(null);
        continue;
      }
      receipt = writtenReplyReceipt(record.text);
      recordId = matchesCandidate && receipt && proseId ? proseId : `turn:${record.turnId}:final`;
    } else {
      if (record.role === "user") {
        let ownsDelivery = false;
        if (parseRequestLine(record.text)?.requestId === row.request_id) {
          const matchesPayload = deliveredPayloadMatches(row.request_fingerprints, record.text);
          // Some harnesses echo a taken steer twice. The second copy keeps the same start-only grant.
          if (cursor === "uptake" && matchesPayload) continue;
          if (row.request_record_id === null && matchesPayload) {
            d.prepare("UPDATE operator_request_deliveries SET request_record_id = ? WHERE request_id = ? AND request_record_id IS NULL")
              .run(record.id, row.request_id);
            row.request_record_id = record.id;
          }
          ownsDelivery = !seen && row.request_record_id === record.id;
          if (!seen && (ownsDelivery || (!row.request_record_id && !row.request_fingerprints))) {
            turnId = record.turnId ?? turnId;
            seen = true;
          }
        }
        if (ownsDelivery && record.parentId !== undefined && !record.confirmsUptake) cursor = entryCursor([record.id]);
        else if (ownsDelivery && turnId && cursor === "start:" + turnId) cursor = "turn:" + turnId;
        else if (ownsDelivery && record.confirmsUptake) cursor = "uptake";
        else if (turnId && row.proposed_final_hash && !row.receipt && (cursor === "turn:" + turnId || cursor === "shared:" + turnId)) {
          cursor = "shared:" + turnId;
        } else cursor = null;
        continue;
      }
      if (!seen) continue;
      if (record.role === "assistant") noteGeneration(record.generation, record.turnId);
      if (cursor?.startsWith("entry:")) cursor = extendEntry(cursor, record.parentId, record.id);
      // The owning completion must confirm untagged Codex prose. A shared turn
      // can contribute a candidate only if the prose matches its pre-steer proposal.
      const turnBound = cursor?.startsWith("turn:") || cursor?.startsWith("shared:");
      const awaitsCompletion = record.awaitsCompletion ||
        (record.final && record.turnId === undefined && !row.receipt && turnBound);
      // A conversation also requires exact prose on parent-linked harnesses without a turn id.
      const parentLinked = row.answer_policy === "conversation" && cursor?.startsWith("entry:");
      if ((turnBound || (row.proposed_final_hash && !parentLinked)) && !row.receipt && record.turnId !== turnId) {
        // Untagged prose needs confirmation from the owning completion. It
        // can supersede earlier untagged ordinary prose, but never an owned candidate.
        if (!awaitsCompletion || record.turnId !== undefined) continue;
        if (legacyHash !== null && row.proposed_final_hash) continue;
      }
      if (awaitsCompletion) {
        turnId ??= record.turnId ?? null;
        const proof = proseEvidence(record.text);
        if (proof || (row.receipt && writtenReplyReceipt(record.text) === row.receipt)) {
          const digest = hashProse(record.text.trim());
          if (proof === "turn-only" && record.turnId === undefined && !row.receipt) untaggedHash = digest;
          else legacyHash = digest + "/" + record.id;
        } else legacyHash = null;
        continue;
      }
      evidence = record.final ? proseEvidence(record.text) : null;
      miss = proseMiss();
      if (record.final) {
        // A mismatched parent-linked final ends the work but cannot consume the proposal.
        // Keep its bounded ancestry for an exact match. Another input or a broken link still clears it.
        const keepAncestry = parentLinked && !row.receipt && miss === "prose-mismatch" && !evidence;
        endOwnedTurn(record.turnId, keepAncestry);
      }
      if (!record.final || !record.id) continue;
      recordId = record.id;
      receipt = writtenReplyReceipt(record.text);
    }
    // One final answering several requests carries several receipt lines, which parse as no
    // receipt at all. It cannot settle any one of them, on a receipt or on ownership.
    if (record.text.split(RECEIPT_LINE_PREFIX).length > 2) {
      blocked("shared-turn");
      continue;
    }
    if (row.receipt) {
      if (receipt !== row.receipt) {
        blocked(receiptMiss(record.text));
        continue;
      }
      if (row.answer_policy === "conversation" && row.proposed_final_hash &&
          hashProse(parseWrittenReply(record.text)?.answer.trim() ?? "") !== row.proposed_final_hash) {
        blocked("prose-mismatch");
        continue;
      }
      evidence = "receipt";
    }
    if (!evidence) {
      blocked(miss);
      continue;
    }
    // An unstaged request settles only on the ownership kinds that need no proposal (D7), and
    // only within its watch window, even when a late read binds the request and finds its final
    // on the same page. It has no reply kind, so the callback speaks nothing for it.
    if (row.staged_at === null) {
      if ((evidence !== "parent-chain" && evidence !== "turn-only") || Date.now() - row.delivered_at >= UNSTAGED_FINAL_WATCH_MS) continue;
      evidence = "unstaged-single-input";
    }
    if (evidence !== "receipt" && receipt && d.prepare(`SELECT 1 FROM operator_request_deliveries
      WHERE caller_identity = ? AND receipt = ?`).get(row.caller_identity, receipt)) continue;
    // A tool retry or a work-start check can see the final before the periodic reader. Stop
    // without consuming it, staged or not, and leave settlement and playback to that reader,
    // which owns the notification.
    if (!onFinal) return "written-final";
    const requestId = settleFinal(row.caller_identity, recordId, row.receipt, evidence, row.request_id);
    if (requestId) {
      onFinal(row.session_id, requestId, evidence, {
        recordId,
        text: parseWrittenReply(record.text)?.answer ?? record.text,
        ...(turnGeneration ? { generation: turnGeneration } : {}),
        ...(mixedProviders ? { mixedProviders: true } : {}),
      });
    }
    break;
  }
  const scanGenerationJson = !cancelled && (turnGeneration !== null || turnProviderKey !== null || mixedProviders)
    ? JSON.stringify({
        generation: turnGeneration,
        turnId: turnGenerationTurnId,
        providerKey: turnProviderKey,
        mixedProviders,
      } satisfies ScanGenerationState)
    : null;
  d.prepare(`UPDATE operator_request_deliveries SET scan_file = ?, scan_offset = ?, request_seen = ?,
    native_turn_id = ?, legacy_final_hash = ?, legacy_untagged_hash = ?, native_reply_cursor = ?, scan_generation_json = ?, cancelled_at = ?
    WHERE request_id = ? AND final_record_id IS NULL`).run(snapshot.fileId, page.end, Number(seen), turnId, legacyHash, untaggedHash,
      cursor, scanGenerationJson, cancelled ? Date.now() : null, row.request_id);
  if (cancelled) {
    takeaways.delete(row.request_id);
    blocked("cancelled");
  }
  if (!cancelled && page.end > offset && page.end < after.size && (!page.atEnd || after.size > snapshot.size)) return "more";
  if (page.end !== after.size) return null;
  return !cancelled && binding();
}

function hashProse(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}


/** The dashboard may elide only a receipt the scanner bound to this visible final. */
export function writtenReplyDisclosure(sessionId: string, message: TranscriptMessage): string | "pending" | null {
  if (message.role !== "assistant" || message.tools.length) return null;
  const receipt = message.writtenReplyReceipt ?? message.writtenReplyReceiptCandidate;
  if (!receipt) return null;
  const row = openDb().prepare(`SELECT final_record_id FROM operator_request_deliveries
    WHERE session_id = ? AND receipt = ? AND cancelled_at IS NULL`).get(sessionId, receipt);
  if (!row) return null;
  if (row.final_record_id === null) return "pending";
  return row.final_record_id === message.id ? receipt : null;
}

function deliveredPayloadMatches(fingerprints: string | null, text: string): boolean {
  return fingerprints !== null && (JSON.parse(fingerprints) as string[]).includes(injectionFingerprint(text));
}

/** Copied request lines can name a real delivery. Only its bound native user turn owns the line. */
export function operatorRequestDisclosure(sessionId: string, message: TranscriptMessage): { requestId: string } | "pending" | null {
  if (message.role !== "user") return null;
  const parsed = parseRequestLine(message.text);
  if (!parsed) return null;
  const row = openDb().prepare(`SELECT request_record_id, request_fingerprints, cancelled_at, final_record_id FROM operator_request_deliveries
    WHERE session_id = ? AND request_id = ?`).get(sessionId, parsed.requestId) as {
      request_record_id: string | null; request_fingerprints: string | null; cancelled_at: number | null; final_record_id: string | null;
    } | undefined;
  if (!row) return operatorDeliveryPending(sessionId, null, parsed.requestId) ? "pending" : null;
  if (!deliveredPayloadMatches(row.request_fingerprints, message.text)) return null;
  if (row.request_record_id === message.id) return { requestId: parsed.requestId };
  if (row.request_record_id === null && row.cancelled_at === null && row.final_record_id === null) return "pending";
  return null;
}
