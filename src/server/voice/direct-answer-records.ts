import { createHash, randomUUID } from "node:crypto";
import { injectionFingerprint } from "../injections.ts";
import { sessionMessages, type SessionMessages } from "../harness/index.ts";
import type { ReplyEvidencePage } from "../harness/types.ts";
import type { Registry } from "../registry.ts";
import { openDb } from "../db.ts";
import type { TranscriptMessage } from "@shared/types.ts";
import { directAnswerEligible, directAnswerLine, parseRequestLine, writtenReplyReceipt, type DirectAnswerPolicy, type SpokenReplyKind, type SpokenReplyInput, type SpokenReplyOutcome } from "@shared/voice-direct-answers.ts";

// A relaunched resident can retain a profile and a voice. Only the original run may settle its request.
const currentResidentRun = `(resident_run_id IS NULL OR EXISTS (
  SELECT 1 FROM resident_runs r JOIN tasks t ON r.task_id = t.id
  WHERE r.id = resident_run_id AND r.ended_at IS NULL AND t.session_id = operator_request_deliveries.session_id))`;

export function verifiedAnswerDelivery(sessionId: string, requestId: string) {
  return openDb().prepare(`SELECT answer_policy, reply_kind, caller_identity, resident_run_id, staged_at FROM operator_request_deliveries
    WHERE session_id = ? AND request_id = ? AND final_record_id IS NOT NULL`).get(sessionId, requestId) as {
      answer_policy: DirectAnswerPolicy | null; reply_kind: SpokenReplyKind; caller_identity: string; resident_run_id: string | null; staged_at: number;
    } | undefined;
}

// Answer content lives in memory until final verification. A restarted daemon uses the generic cue.
const takeaways = new Map<string, { line: string; expires: number }>();
export function takeWrittenAnswerLine(requestId: string): string {
  const saved = takeaways.get(requestId);
  takeaways.delete(requestId);
  return directAnswerLine(saved && saved.expires > Date.now() ? saved.line : null);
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
interface Delivery {
  answer_policy: DirectAnswerPolicy | null;
  request_id: string; session_id: string; caller_identity: string; receipt: string | null; staged_at: number | null;
  request_record_id: string | null; request_fingerprints: string | null; request_seen: number;
  proposed_final_hash: string | null; legacy_final_hash: string | null; native_turn_id: string | null; native_reply_cursor: string | null;
  scan_file: string | null; scan_offset: number | null;
}
const deliveryFields = `answer_policy, request_id, session_id, caller_identity, receipt, staged_at, request_record_id,
  request_fingerprints, request_seen, proposed_final_hash, legacy_final_hash, native_turn_id, native_reply_cursor, scan_file, scan_offset`;

/** Select final-writing instructions from the grant persisted for this delivery. */
export function stageWrittenReply(sessionId: string, identity: string, input: SpokenReplyInput, transcript?: SessionMessages | null,
  threadId?: string | null): SpokenReplyOutcome | { pending: true; receipt?: never } | { needsWrittenAnswer: true; receipt?: never } | null {
  if (!input.final) return null;
  const d = openDb();
  const delivery = d.prepare(`SELECT ${deliveryFields} FROM operator_request_deliveries WHERE request_id = ?
    AND session_id = ? AND caller_identity = ? AND ${pendingDelivery}`).get(input.requestId, sessionId, identity) as unknown as Delivery | undefined;
  if (!delivery || (input.afterAdditionalInput && delivery.staged_at === null)) return null;
  // The MCP call can arrive before the periodic transcript reader sees the delivered prompt.
  const native = !delivery.receipt && transcript && scanDelivery(delivery, transcript, threadId);
  if (native === "more" || (input.afterAdditionalInput && native)) return { pending: true };
  // Bind the proposed prose while this is still the turn's only input. A later accepted
  // steer can precede the model's next read, so a plain-final grant must survive that race.
  const needsProposal = native === "single-input" && directAnswerEligible(delivery.answer_policy, input.kind);
  const digest = input.writtenAnswer?.trim() ? hashProse(input.writtenAnswer.trim()) : null;
  if (needsProposal && !digest && !delivery.proposed_final_hash) return { needsWrittenAnswer: true };
  if (delivery.proposed_final_hash && digest && digest !== delivery.proposed_final_hash && !input.afterAdditionalInput) return null;
  const issueReceipt = !native && (!!input.afterAdditionalInput || !delivery.proposed_final_hash);
  const row = d.prepare(`UPDATE operator_request_deliveries SET
    receipt = CASE WHEN staged_at IS NULL OR (receipt IS NULL AND ?) THEN ? ELSE receipt END,
    proposed_final_hash = COALESCE(proposed_final_hash, ?), reply_kind = ?, staged_at = COALESCE(staged_at, ?), scan_file = COALESCE(scan_file, ?)
    WHERE request_id = ? AND ${pendingDelivery} AND (reply_kind IS NULL OR reply_kind = ?) RETURNING receipt, proposed_final_hash`)
    .get(Number(issueReceipt), native ? null : randomUUID(), needsProposal ? digest : null,
      input.kind, Date.now(), transcript?.read.snapshot?.(transcript.path)?.fileId ?? null, input.requestId, input.kind) as { receipt: string | null; proposed_final_hash: string | null } | undefined;
  if (!row) return null;
  if (input.afterAdditionalInput && !row.receipt) return { pending: true };
  if (input.takeaway && !takeaways.has(input.requestId)) {
    takeaways.set(input.requestId, { line: directAnswerLine(input.takeaway), expires: Date.now() + 120_000 });
  }
  if (row.receipt) return { instruction: "append-receipt", receipt: row.receipt };
  return { instruction: row.proposed_final_hash ? "exact-prose" : "ordinary", receipt: null };
}

/** A native final can discharge one staged request once, including after a daemon restart. */
export function bindWrittenReply(identity: string, message: TranscriptMessage, expectedRequest?: string): string | null {
  if (message.role !== "assistant" || !message.writtenReplyReceipt || !message.id || message.tools.length) return null;
  return settleFinal(identity, message.id, message.writtenReplyReceipt, expectedRequest);
}

function settleFinal(identity: string, recordId: string, receipt: string | null, requestId?: string): string | null {
  const row = openDb().prepare(`UPDATE OR IGNORE operator_request_deliveries SET final_record_id = ?
    WHERE caller_identity = ? AND receipt IS ? AND staged_at IS NOT NULL AND (? IS NULL OR request_id = ?)
      AND ${pendingDelivery} RETURNING request_id`)
    .get(recordId, identity, receipt, requestId ?? null, requestId ?? null) as { request_id: string } | undefined;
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
  });
  return "searching";
}

/** Read only the native transcript located by the registered recipient. A replaced file or episode cannot settle its predecessor. */
export function scanWrittenReplies(registry: Pick<Registry, "sessionIds" | "getSession" | "operatorReplyIdentity">,
  onFinal: (sessionId: string, requestId: string) => void): void {
  // A cancelled request or a retired session stops polling its continuation.
  for (const [id, search] of oversizedSearches) {
    if (Date.now() - search.lastRead < 30_000) continue;
    search.controller.abort();
    oversizedSearches.delete(id);
  }
  for (const [id, entry] of takeaways) if (entry.expires <= Date.now()) takeaways.delete(id);
  const sessions = Array.from(registry.sessionIds());
  if (!sessions.length) return;
  const staged = openDb().prepare(`SELECT ${deliveryFields} FROM operator_request_deliveries
    WHERE session_id IN (SELECT value FROM json_each(?))
      AND (staged_at IS NOT NULL OR (request_fingerprints IS NOT NULL AND request_record_id IS NULL))
      AND ${pendingDelivery}`).all(JSON.stringify(sessions)) as unknown as Delivery[];
  for (const row of staged) {
    const session = registry.getSession(row.session_id);
    if (!session || registry.operatorReplyIdentity(session.id) !== row.caller_identity) continue;
    const transcript = sessionMessages(session);
    if (transcript) scanDelivery(row, transcript, session.agentSessionId, onFinal);
  }
}

/** Advance a bounded page. Only a proven chain caught up to the current EOF can waive a receipt at staging. */
function scanDelivery(row: Delivery, transcript: SessionMessages, threadId: string | null | undefined,
  onFinal?: (sessionId: string, requestId: string) => void): boolean | "single-input" | "more" {
  const d = openDb();
  const snapshot = transcript.read.snapshot?.(transcript.path);
  if (!snapshot?.fileId || (row.scan_file && snapshot.fileId !== row.scan_file)) return false;
  const offset = row.scan_offset ?? 0;
  let cursor = row.native_reply_cursor;
  // A start cursor has observed a Codex turn boundary but no input yet. A turn cursor
  // owns its only input. A shared turn can verify only its previously proposed prose.
  // An entry cursor names the tip of a Claude or Pi parent chain.
  const ownsRequest = () => !!cursor && (cursor.startsWith("turn:") || cursor.startsWith("entry:"));
  const binding = () => cursor?.startsWith("turn:") ? "single-input" as const : ownsRequest();
  const matchesProposal = (text: string) => !!cursor?.startsWith("shared:") && !!row.proposed_final_hash
    && hashProse(text.trim()) === row.proposed_final_hash;
  if (snapshot.size <= offset) return snapshot.size === offset && binding();
  let page;
  if (!transcript.read.replyEvidenceAfter) return false;
  try { page = readReplyPage(row.request_id, transcript, offset, snapshot); }
  catch { return false; }
  if (page === "searching") return "more";
  const after = transcript.read.snapshot?.(transcript.path);
  if (page.start !== offset || after?.fileId !== snapshot.fileId || (page.partialTailEnd ?? page.end) > after.size) return false;
  if (page.skippedRecord) cursor = null;
  let seen = !!row.request_seen;
  let turnId = row.native_turn_id;
  let legacyHash = row.legacy_final_hash;
  let cancelled = false;
  for (const record of page.records) {
    if (record.threadId && record.threadId !== threadId) continue;
    if (record.kind === "start") {
      if (seen && turnId !== record.turnId) { cancelled = true; break; }
      turnId = record.turnId;
      cursor = seen ? null : "start:" + turnId;
      legacyHash = null;
      continue;
    }
    // A handoff can begin between native turn boundaries. The verified user record
    // may establish its own turn before the scan sees a matching start event.
    if (record.turnId && turnId && record.turnId !== turnId && (seen || record.kind !== "message" || record.role !== "user")) continue;
    if (record.kind === "abort") {
      if (seen) { cancelled = true; break; }
      cursor = null;
      continue;
    }
    if (record.kind === "end") { cursor = null; continue; }
    if (record.kind === "link") {
      if (cursor?.startsWith("entry:")) {
        cursor = record.parentId !== null && cursor === "entry:" + record.parentId ? "entry:" + record.id : null;
      }
      continue;
    }

    let recordId: string;
    let receipt: string | null;
    let nativeFinal: boolean;
    if (record.kind === "complete") {
      nativeFinal = (ownsRequest() || matchesProposal(record.text)) && record.turnId === turnId;
      cursor = null;
      const [digest, proseId] = legacyHash?.split("/") ?? [];
      if (!seen || !digest) continue;
      // Older staged legacy records used the exact, untrimmed native text.
      const trimmed = record.text.trim();
      if (digest !== hashProse(trimmed) && (trimmed === record.text || digest !== hashProse(record.text))) continue;
      receipt = writtenReplyReceipt(record.text);
      recordId = receipt && proseId ? proseId : `turn:${record.turnId}:final`;
    } else {
      if (record.role === "user") {
        let ownsDelivery = false;
        if (parseRequestLine(record.text)?.requestId === row.request_id) {
          if (row.request_record_id === null && deliveredPayloadMatches(row.request_fingerprints, record.text)) {
            d.prepare("UPDATE operator_request_deliveries SET request_record_id = ? WHERE request_id = ? AND request_record_id IS NULL")
              .run(record.id, row.request_id);
            row.request_record_id = record.id;
          }
          ownsDelivery = !seen && row.request_record_id === record.id;
          if (!seen && (!row.request_record_id || ownsDelivery)) {
            turnId = record.turnId ?? turnId;
            seen = true;
          }
        }
        if (ownsDelivery && record.parentId !== undefined && !record.takenMidTurn) cursor = "entry:" + record.id;
        else if (ownsDelivery && turnId && cursor === "start:" + turnId) cursor = "turn:" + turnId;
        else if (turnId && row.proposed_final_hash && !row.receipt && (cursor === "turn:" + turnId || cursor === "shared:" + turnId)) {
          cursor = "shared:" + turnId;
        } else cursor = null;
        continue;
      }
      if (!seen) continue;
      if (cursor?.startsWith("entry:")) {
        cursor = typeof record.parentId === "string" && cursor === "entry:" + record.parentId ? "entry:" + record.id : null;
      }
      if (record.awaitsCompletion) {
        turnId ??= record.turnId ?? null;
        legacyHash = ownsRequest() || matchesProposal(record.text) || (row.receipt && writtenReplyReceipt(record.text) === row.receipt)
          ? hashProse(record.text.trim()) + "/" + record.id : null;
        continue;
      }
      nativeFinal = !!record.final && (ownsRequest() || matchesProposal(record.text));
      if (record.final) cursor = null;
      if (!record.final || !record.id) continue;
      recordId = record.id;
      receipt = writtenReplyReceipt(record.text);
    }
    const signed = !!row.receipt && receipt === row.receipt;
    if (!signed && !(nativeFinal && row.staged_at !== null && !row.receipt)) continue;
    if (!signed && receipt && d.prepare(`SELECT 1 FROM operator_request_deliveries
      WHERE caller_identity = ? AND receipt = ?`).get(row.caller_identity, receipt)) continue;
    // A tool retry can see the final before the periodic reader. Leave both settlement
    // and playback to that reader, which owns the notification.
    if (!onFinal) return true;
    const requestId = settleFinal(row.caller_identity, recordId, row.receipt, row.request_id);
    if (requestId) onFinal(row.session_id, requestId);
    break;
  }
  d.prepare(`UPDATE operator_request_deliveries SET scan_file = ?, scan_offset = ?, request_seen = ?,
    native_turn_id = ?, legacy_final_hash = ?, native_reply_cursor = ?, cancelled_at = ?
    WHERE request_id = ? AND final_record_id IS NULL`).run(snapshot.fileId, page.end, Number(seen), turnId, legacyHash,
      cursor, cancelled ? Date.now() : null, row.request_id);
  if (cancelled) takeaways.delete(row.request_id);
  if (!cancelled && page.end > offset && page.end < after.size && (!page.atEnd || after.size > snapshot.size)) return "more";
  return !cancelled && page.end === after.size && binding();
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
