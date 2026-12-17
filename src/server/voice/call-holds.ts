import { createHash, randomUUID } from "node:crypto";
import { longAnswerLevel, type LongAnswerLevel } from "@shared/voice-direct-answers.ts";
import {
  CALL_HOLD_LIMIT, estimatedSpeechMs, HELD_LINE_KINDS, type CallHoldList, type CallHoldSummary, type HeldLine,
} from "@shared/voice-call-holds.ts";
import { REPLY_FILING_MODES, type ReplyFilingMode, type ReplySpokenVersion } from "@shared/voice-replies.ts";
import { openDb } from "../db.ts";
import {
  clearHeldCompletionFenceBeforeEpoch,
  clearHeldCompletionFenceForRequests,
  databaseProofEpochFence,
  readAppConfigProofEpoch,
  readHeldCompletionFences,
  recordAppConfigHeldCompletion,
  recordAppConfigHeldCompletions,
  recordFileHeldCompletions,
  recordHeldCompletionFence,
  writeAppConfigProofEpoch,
  type HeldCompletionFenceEntry,
  type ProofEpochFence,
  type ProofEpochReadResult,
} from "./reply-durability.ts";

// The one owner of spoken replies held during a call (schema 125, `voice_call_holds` and
// `voice_call_hold_state`). The voice state decides when a line is held and plays a line back
// through the speech manager; this module keeps the list, its bound and its read marks, and
// sequences Play all. Unlike every other spoken line, a held line's words are stored, because
// the operator reads and plays them after the call, possibly after a restart. They are deleted
// when the line is cleared or dropped, when the next call starts once the line was read, and all
// at once whenever Voice or the preview is off (`discardIfAny`).
//
// Server-only held-line proof (schema 160) binds a verified exact final to its held record so
// proven complete playback of that held audio can clear only its own duplicate written Reply
// under `unspoken`. Proof fields never leave the daemon and never appear in `HeldLine`.

/** Server-only proof linking one held audio line to its verified originating Reply. */
export interface HeldLineProof {
  requestId: string;
  conversationKey: string;
  spokenVersion: Exclude<ReplySpokenVersion, "cue">;
  coverageComplete: boolean;
  filingPolicy: ReplyFilingMode;
  renderFingerprint: string;
  /** In-process ReplyManager generation when bound. Undefined when loaded from SQLite after restart. */
  generation?: number;
}

const HEX_SHA256 = /^[0-9a-f]{64}$/u;

/** Stable SHA-256 fingerprint of the exact spoken payload rendered into a held line. */
export function heldRenderFingerprint(
  spokenVersion: Exclude<ReplySpokenVersion, "cue">,
  level: LongAnswerLevel | null,
  text: string,
): string {
  return createHash("sha256").update(JSON.stringify([spokenVersion, level, text])).digest("hex");
}

/** Where the list is kept. The daemon's is the database; a test hands in `memoryCallHoldStore`. */
export interface CallHoldStore {
  load(): {
    lines: HeldLine[];
    proofs?: ReadonlyMap<string, HeldLineProof>;
    verifiedFinishedAt?: ReadonlyMap<string, number>;
    dropped: number;
    proofEpoch?: number;
    proofFenceUnreadable?: boolean;
  };
  insert(line: HeldLine, proof?: HeldLineProof, proofEpoch?: number): void;
  remove(ids: readonly string[]): void;
  markRead(ids: readonly string[], at: number): void;
  /**
   * Atomically mark a played held line read and, when `verifiedProof` is provided, record
   * `reply_playback_finished_at` in the same row write so playback completion cannot split across
   * a crash or storage failure. Manual `markRead` never sets `reply_playback_finished_at`.
   */
  markPlayedRead?(id: string, at: number, verifiedProof?: { requestId: string; proofEpoch: number }): boolean;
  clear(preserveProofEpoch?: number): void;
  /** Return which of `ids` currently carry an unsettled verified playback completion in storage. */
  hasVerifiedCompletionIds?(ids: readonly string[]): ReadonlySet<string>;
  setDropped(count: number): void;
  setProofEpoch?(epoch: number): void;
  /** Durable out-of-band rollback fence used when SQLite rejects writes during rollback. */
  readProofEpochFence?(): number;
  readProofEpochFenceStrict?(): ProofEpochReadResult;
  setProofEpochFence?(epoch: number): boolean;
  /** Durable out-of-band held-completion fence used when a played row leaves voice_call_holds before Reply clearance commits. */
  writeHeldCompletionFence?(entry: HeldCompletionFenceEntry): boolean;
  clearProofForRequests?(requestIds: readonly string[]): void;
  clearAllProof?(beforeEpoch?: number): void;
  /** Persist verified complete playback of a held line so startup can reconcile a failed Reply update. */
  markPlaybackVerified?(heldLineId: string, requestId: string, at: number, proofEpoch?: number): boolean;
  /** Held lines with persisted read_at, intact epoch-valid proof, and verified playback completion (never manual Mark read). */
  verifiedCompletions?(minEpoch?: number): Array<{ line: HeldLine; proof: HeldLineProof; finishedAt: number }>;
  /** Epoch-valid held line and proof currently linked to one request id, if any. */
  proofForRequest?(requestId: string, minEpoch?: number): { line: HeldLine; proof: HeldLineProof } | null;
}

interface Row {
  id: string; held_at: number; speaker: string; name: string; voice_id: string; kind: string; text: string;
  estimated_ms: number; read_at: number | null; spoken_level: string | null;
  reply_request_id?: string | null;
  reply_conversation_key?: string | null;
  reply_spoken_version?: string | null;
  reply_coverage_complete?: number | null;
  reply_filing_policy?: string | null;
  reply_render_fingerprint?: string | null;
  reply_playback_finished_at?: number | null;
  reply_proof_epoch?: number | null;
}

function lineFromRow(row: Row): HeldLine | null {
  const kind = HELD_LINE_KINDS.find(candidate => candidate === row.kind);
  if (!kind) return null;
  const level = longAnswerLevel(row.spoken_level);
  return { id: row.id, heldAt: row.held_at, speaker: row.speaker, name: row.name, voiceId: row.voice_id, kind,
    text: row.text, ...(level && { level }), estimatedMs: row.estimated_ms, readAt: row.read_at };
}

function proofFromRow(row: Row, currentEpoch = 0): HeldLineProof | null {
  if ((row.reply_proof_epoch ?? 0) !== currentEpoch) return null;
  const requestId = row.reply_request_id;
  const conversationKey = row.reply_conversation_key;
  const version = row.reply_spoken_version;
  const coverage = row.reply_coverage_complete;
  const policy = row.reply_filing_policy;
  const fingerprint = row.reply_render_fingerprint;
  if (!requestId || !conversationKey || !fingerprint || !HEX_SHA256.test(fingerprint)) return null;
  if (version !== "takeaway" && version !== "spoken-answer") return null;
  if (coverage !== 0 && coverage !== 1) return null;
  const filingPolicy = REPLY_FILING_MODES.find(candidate => candidate === policy);
  if (!filingPolicy) return null;
  return {
    requestId,
    conversationKey,
    spokenVersion: version,
    coverageComplete: coverage === 1,
    filingPolicy,
    renderFingerprint: fingerprint,
  };
}

export function databaseCallHoldStore(options: {
  proofFence?: ProofEpochFence;
  heldCompletionFence?: (entry: HeldCompletionFenceEntry) => boolean;
} = {}): CallHoldStore {
  const fence = options.proofFence ?? databaseProofEpochFence();
  const writeSidecarBatch = (entries: readonly HeldCompletionFenceEntry[]): boolean => {
    if (!entries.length) return true;
    if (options.heldCompletionFence) {
      let ok = true;
      for (const entry of entries) {
        try { if (!options.heldCompletionFence(entry)) ok = false; }
        catch { ok = false; }
      }
      return ok;
    }
    return recordFileHeldCompletions(entries);
  };
  const placeholders = (ids: readonly string[]) => ids.map(() => "?").join(", ");
  const readSidecarEpoch = (): ProofEpochReadResult => {
    if (fence.readStrict) return fence.readStrict();
    return { kind: "ok", epoch: fence.read() };
  };
  const readDbProofEpoch = (d: ReturnType<typeof openDb>): number => {
    const state = d.prepare("SELECT proof_epoch FROM voice_call_hold_state WHERE id = 1").get() as { proof_epoch: number | null } | undefined;
    return Number(state?.proof_epoch ?? 0);
  };
  const readEffectiveProofEpoch = (d: ReturnType<typeof openDb>): { ok: true; epoch: number } | { ok: false; epoch: number } => {
    const base = Math.max(readDbProofEpoch(d), readAppConfigProofEpoch());
    const sidecar = readSidecarEpoch();
    if (sidecar.kind === "error") return { ok: false, epoch: base };
    return { ok: true, epoch: Math.max(base, sidecar.kind === "ok" ? sidecar.epoch : 0) };
  };
  return {
    load() {
      const d = openDb();
      // Insertion order breaks a tie: two lines held in the same millisecond keep the order they were held in.
      const rows = d.prepare("SELECT * FROM voice_call_holds ORDER BY held_at, rowid").all() as unknown as Row[];
      const state = d.prepare("SELECT dropped, proof_epoch FROM voice_call_hold_state WHERE id = 1").get() as { dropped: number; proof_epoch: number | null } | undefined;
      const dbEpoch = Number(state?.proof_epoch ?? 0);
      const effective = readEffectiveProofEpoch(d);
      const proofEpoch = effective.epoch;
      if (!effective.ok) {
        // Fail closed when the rollback sidecar exists but cannot be read/parsed: keep held audio
        // lines playable, withhold all proofs until the rollback epoch can be established.
        const lines: HeldLine[] = [];
        for (const row of rows) {
          const line = lineFromRow(row);
          if (line) lines.push(line);
        }
        return {
          lines,
          proofs: new Map(),
          verifiedFinishedAt: new Map(),
          dropped: state?.dropped ?? 0,
          proofEpoch,
          proofFenceUnreadable: true,
        };
      }
      if (proofEpoch > dbEpoch) {
        // Best-effort sync of a rollback fence recorded outside SQLite during a prior write outage.
        try {
          d.prepare(`INSERT INTO voice_call_hold_state (id, dropped, proof_epoch) VALUES (1, 0, ?)
            ON CONFLICT(id) DO UPDATE SET proof_epoch = MAX(COALESCE(voice_call_hold_state.proof_epoch, 0), excluded.proof_epoch)`).run(proofEpoch);
          d.prepare(`UPDATE voice_call_holds SET
              reply_request_id = NULL, reply_conversation_key = NULL, reply_spoken_version = NULL,
              reply_coverage_complete = NULL, reply_filing_policy = NULL, reply_render_fingerprint = NULL,
              reply_playback_finished_at = NULL, reply_proof_epoch = NULL
            WHERE (reply_request_id IS NOT NULL OR reply_playback_finished_at IS NOT NULL OR reply_proof_epoch IS NOT NULL)
              AND COALESCE(reply_proof_epoch, 0) < ?`).run(proofEpoch);
        } catch {
          /* SQLite may still be read-only; proofFromRow still fences every row against proofEpoch. */
        }
      }
      const lines: HeldLine[] = [];
      const proofs = new Map<string, HeldLineProof>();
      const verifiedFinishedAt = new Map<string, number>();
      const fenceByKey = new Map<string, number>();
      for (const entry of readHeldCompletionFences(proofEpoch)) {
        fenceByKey.set(`${entry.heldLineId}\0${entry.requestId}`, entry.finishedAt);
      }
      for (const row of rows) {
        const line = lineFromRow(row);
        if (!line) continue;
        lines.push(line);
        const proof = proofFromRow(row, proofEpoch);
        if (proof) {
          proofs.set(line.id, proof);
          const finishedAt = typeof row.reply_playback_finished_at === "number"
            ? row.reply_playback_finished_at
            : fenceByKey.get(`${line.id}\0${proof.requestId}`);
          if (line.readAt !== null && typeof finishedAt === "number") {
            verifiedFinishedAt.set(line.id, finishedAt);
          }
        }
      }
      return { lines, proofs, verifiedFinishedAt, dropped: state?.dropped ?? 0, proofEpoch };
    },
    insert(line, proof, proofEpoch = 0) {
      openDb().prepare(`INSERT INTO voice_call_holds (
          id, held_at, speaker, name, voice_id, kind, text, estimated_ms, read_at, spoken_level,
          reply_request_id, reply_conversation_key, reply_spoken_version, reply_coverage_complete,
          reply_filing_policy, reply_render_fingerprint, reply_proof_epoch
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        line.id, line.heldAt, line.speaker, line.name, line.voiceId, line.kind,
        line.text, line.estimatedMs, line.readAt, line.level ?? null,
        proof?.requestId ?? null,
        proof?.conversationKey ?? null,
        proof?.spokenVersion ?? null,
        proof ? Number(proof.coverageComplete) : null,
        proof?.filingPolicy ?? null,
        proof?.renderFingerprint ?? null,
        proof ? proofEpoch : null,
      );
    },
    remove(ids) {
      if (ids.length) openDb().prepare(`DELETE FROM voice_call_holds WHERE id IN (${placeholders(ids)})`).run(...ids);
    },
    markRead(ids, at) {
      if (ids.length) openDb().prepare(`UPDATE voice_call_holds SET read_at = ? WHERE read_at IS NULL AND id IN (${placeholders(ids)})`).run(at, ...ids);
    },
    markPlayedRead(id, at, verifiedProof) {
      if (verifiedProof) {
        const updated = openDb().prepare(`UPDATE voice_call_holds
          SET read_at = COALESCE(read_at, ?),
              reply_playback_finished_at = CASE
                WHEN reply_request_id = ? AND COALESCE(reply_proof_epoch, 0) = ?
                THEN COALESCE(reply_playback_finished_at, ?)
                ELSE reply_playback_finished_at
              END
          WHERE id = ?
          RETURNING reply_request_id, reply_proof_epoch, reply_playback_finished_at`)
          .get(at, verifiedProof.requestId, verifiedProof.proofEpoch, at, id) as
          | { reply_request_id: string | null; reply_proof_epoch: number | null; reply_playback_finished_at: number | null }
          | undefined;
        return Boolean(
          updated
          && updated.reply_request_id === verifiedProof.requestId
          && Number(updated.reply_proof_epoch ?? 0) === verifiedProof.proofEpoch
          && typeof updated.reply_playback_finished_at === "number",
        );
      }
      openDb().prepare("UPDATE voice_call_holds SET read_at = ? WHERE read_at IS NULL AND id = ?").run(at, id);
      return true;
    },
    hasVerifiedCompletionIds(ids) {
      if (!ids.length) return new Set();
      const rows = openDb().prepare(`SELECT id FROM voice_call_holds
        WHERE id IN (${placeholders(ids)}) AND read_at IS NOT NULL AND reply_playback_finished_at IS NOT NULL AND reply_request_id IS NOT NULL`)
        .all(...ids) as Array<{ id: string }>;
      return new Set(rows.map(row => row.id));
    },
    clear(preserveProofEpoch) {
      const d = openDb();
      const nested = d.isTransaction;
      d.exec(nested ? "SAVEPOINT voice_call_holds_clear" : "BEGIN IMMEDIATE");
      const mirrorToSidecar: HeldCompletionFenceEntry[] = [];
      try {
        if (preserveProofEpoch !== undefined) {
          const effective = readEffectiveProofEpoch(d);
          const rows = d.prepare(`SELECT * FROM voice_call_holds
            WHERE read_at IS NOT NULL AND reply_playback_finished_at IS NOT NULL AND reply_request_id IS NOT NULL`).all() as unknown as Row[];
          if (rows.length > 0 && !effective.ok) {
            throw new Error("Could not verify rollback fence while preserving verified held completion");
          }
          if (effective.ok) {
            const epoch = Math.max(effective.epoch, preserveProofEpoch);
            const toPreserve: HeldCompletionFenceEntry[] = [];
            for (const row of rows) {
              const proof = proofFromRow(row, epoch);
              if (!proof || typeof row.reply_playback_finished_at !== "number") continue;
              toPreserve.push({
                heldLineId: row.id,
                requestId: proof.requestId,
                conversationKey: proof.conversationKey,
                finishedAt: row.reply_playback_finished_at,
                proofEpoch: epoch,
              });
            }
            if (toPreserve.length) {
              if (recordAppConfigHeldCompletions(toPreserve)) {
                mirrorToSidecar.push(...toPreserve);
              } else if (!writeSidecarBatch(toPreserve)) {
                throw new Error("Could not preserve verified held completion before clearing held audio");
              }
            }
          }
        }
        d.exec("DELETE FROM voice_call_holds");
        d.exec("UPDATE voice_call_hold_state SET dropped = 0 WHERE id = 1");
        d.exec(nested ? "RELEASE SAVEPOINT voice_call_holds_clear" : "COMMIT");
      } catch (error) {
        try { d.exec(nested ? "ROLLBACK TO SAVEPOINT voice_call_holds_clear" : "ROLLBACK"); } catch { /* ignore */ }
        if (nested) {
          try { d.exec("RELEASE SAVEPOINT voice_call_holds_clear"); } catch { /* ignore */ }
        }
        throw error;
      }
      if (mirrorToSidecar.length) {
        try { writeSidecarBatch(mirrorToSidecar); } catch { /* app_config already persisted inside the transaction */ }
      }
    },
    setDropped(count) {
      openDb().prepare(`INSERT INTO voice_call_hold_state (id, dropped, proof_epoch) VALUES (1, ?, 0)
        ON CONFLICT(id) DO UPDATE SET dropped = excluded.dropped`).run(count);
    },
    setProofEpoch(epoch) {
      openDb().prepare(`INSERT INTO voice_call_hold_state (id, dropped, proof_epoch) VALUES (1, 0, ?)
        ON CONFLICT(id) DO UPDATE SET proof_epoch = MAX(COALESCE(voice_call_hold_state.proof_epoch, 0), excluded.proof_epoch)`).run(epoch);
    },
    readProofEpochFence() {
      const sidecar = readSidecarEpoch();
      return Math.max(readAppConfigProofEpoch(), sidecar.kind === "ok" ? sidecar.epoch : 0);
    },
    readProofEpochFenceStrict() {
      const sidecar = readSidecarEpoch();
      if (sidecar.kind === "error") return { kind: "error" };
      const appEpoch = readAppConfigProofEpoch();
      const epoch = Math.max(appEpoch, sidecar.kind === "ok" ? sidecar.epoch : 0);
      return sidecar.kind === "missing" && appEpoch === 0
        ? { kind: "missing" }
        : { kind: "ok", epoch };
    },
    setProofEpochFence(epoch) {
      const appSaved = writeAppConfigProofEpoch(epoch);
      const fileSaved = fence.write(epoch);
      return appSaved || fileSaved;
    },
    writeHeldCompletionFence(entry) {
      const appSaved = recordAppConfigHeldCompletion(entry);
      const fileSaved = writeSidecarBatch([entry]);
      return appSaved || fileSaved;
    },
    clearProofForRequests(requestIds) {
      if (!requestIds.length) return;
      clearHeldCompletionFenceForRequests(requestIds);
      openDb().prepare(`UPDATE voice_call_holds SET
          reply_request_id = NULL, reply_conversation_key = NULL, reply_spoken_version = NULL,
          reply_coverage_complete = NULL, reply_filing_policy = NULL, reply_render_fingerprint = NULL,
          reply_playback_finished_at = NULL, reply_proof_epoch = NULL
        WHERE reply_request_id IN (${placeholders(requestIds)})`).run(...requestIds);
    },
    clearAllProof(beforeEpoch) {
      clearHeldCompletionFenceBeforeEpoch(beforeEpoch);
      if (beforeEpoch !== undefined) {
        openDb().prepare(`UPDATE voice_call_holds SET
            reply_request_id = NULL, reply_conversation_key = NULL, reply_spoken_version = NULL,
            reply_coverage_complete = NULL, reply_filing_policy = NULL, reply_render_fingerprint = NULL,
            reply_playback_finished_at = NULL, reply_proof_epoch = NULL
          WHERE (reply_request_id IS NOT NULL OR reply_playback_finished_at IS NOT NULL OR reply_proof_epoch IS NOT NULL)
            AND COALESCE(reply_proof_epoch, 0) < ?`).run(beforeEpoch);
        return;
      }
      openDb().exec(`UPDATE voice_call_holds SET
          reply_request_id = NULL, reply_conversation_key = NULL, reply_spoken_version = NULL,
          reply_coverage_complete = NULL, reply_filing_policy = NULL, reply_render_fingerprint = NULL,
          reply_playback_finished_at = NULL, reply_proof_epoch = NULL
        WHERE reply_request_id IS NOT NULL OR reply_playback_finished_at IS NOT NULL OR reply_proof_epoch IS NOT NULL`);
    },
    markPlaybackVerified(heldLineId, requestId, at, proofEpoch = 0) {
      const result = openDb().prepare(`UPDATE voice_call_holds
        SET read_at = COALESCE(read_at, ?),
            reply_playback_finished_at = COALESCE(reply_playback_finished_at, ?)
        WHERE id = ? AND reply_request_id = ? AND COALESCE(reply_proof_epoch, 0) = ?`)
        .run(at, at, heldLineId, requestId, proofEpoch);
      return result.changes > 0;
    },
    verifiedCompletions(minEpoch) {
      const d = openDb();
      const effective = readEffectiveProofEpoch(d);
      if (!effective.ok) return [];
      const epoch = Math.max(effective.epoch, minEpoch ?? 0);
      const fenceEntries = readHeldCompletionFences(epoch);
      const fenceByKey = new Map<string, number>();
      for (const entry of fenceEntries) {
        fenceByKey.set(`${entry.heldLineId}\0${entry.requestId}`, entry.finishedAt);
      }
      const rows = d.prepare(`SELECT * FROM voice_call_holds
        WHERE read_at IS NOT NULL AND reply_request_id IS NOT NULL
        ORDER BY COALESCE(reply_playback_finished_at, read_at), rowid`).all() as unknown as Row[];
      const result: Array<{ line: HeldLine; proof: HeldLineProof; finishedAt: number }> = [];
      for (const row of rows) {
        const line = lineFromRow(row);
        const proof = proofFromRow(row, epoch);
        if (!line || !proof) continue;
        const finishedAt = typeof row.reply_playback_finished_at === "number"
          ? row.reply_playback_finished_at
          : fenceByKey.get(`${line.id}\0${proof.requestId}`);
        if (typeof finishedAt !== "number") continue;
        result.push({ line, proof, finishedAt });
      }
      return result;
    },
    proofForRequest(requestId, minEpoch) {
      const d = openDb();
      const effective = readEffectiveProofEpoch(d);
      if (!effective.ok) return null;
      const epoch = Math.max(effective.epoch, minEpoch ?? 0);
      const row = d.prepare("SELECT * FROM voice_call_holds WHERE reply_request_id = ? ORDER BY held_at DESC, rowid DESC LIMIT 1")
        .get(requestId) as Row | undefined;
      if (!row) return null;
      const line = lineFromRow(row);
      const proof = proofFromRow(row, epoch);
      if (!line || !proof) return null;
      return { line, proof };
    },
  };
}

/** A store that forgets on restart, for tests and for a store built without the daemon's. */
export function memoryCallHoldStore(seed: { lines?: HeldLine[]; proofs?: ReadonlyMap<string, HeldLineProof>; dropped?: number } = {}): CallHoldStore & { snapshot(): { lines: HeldLine[]; dropped: number } } {
  let lines = (seed.lines ?? []).map(line => ({ ...line }));
  const proofs = new Map<string, HeldLineProof>();
  const proofEpochs = new Map<string, number>();
  const verifiedAt = new Map<string, number>();
  let proofEpoch = 0;
  if (seed.proofs) {
    for (const [id, proof] of seed.proofs) {
      proofs.set(id, { ...proof });
      proofEpochs.set(id, proofEpoch);
    }
  }
  let dropped = seed.dropped ?? 0;
  return {
    load: () => ({
      lines: lines.map(line => ({ ...line })),
      proofs: new Map([...proofs.entries()].filter(([id]) => (proofEpochs.get(id) ?? 0) === proofEpoch).map(([id, proof]) => [id, { ...proof }])),
      verifiedFinishedAt: new Map([...verifiedAt.entries()].filter(([id]) => (proofEpochs.get(id) ?? 0) === proofEpoch)),
      dropped,
      proofEpoch,
    }),
    insert: (line, proof, epoch = 0) => {
      lines.push({ ...line });
      if (proof) {
        proofs.set(line.id, { ...proof });
        proofEpochs.set(line.id, epoch);
      }
    },
    remove: ids => {
      lines = lines.filter(line => !ids.includes(line.id));
      for (const id of ids) {
        proofs.delete(id);
        proofEpochs.delete(id);
        verifiedAt.delete(id);
      }
    },
    markRead: (ids, at) => { for (const line of lines) if (line.readAt === null && ids.includes(line.id)) line.readAt = at; },
    markPlayedRead: (id, at, verifiedProof) => {
      const line = lines.find(candidate => candidate.id === id);
      if (!line) return false;
      if (line.readAt === null) line.readAt = at;
      if (verifiedProof) {
        const proof = proofs.get(id);
        if (proof?.requestId === verifiedProof.requestId && (proofEpochs.get(id) ?? 0) === verifiedProof.proofEpoch) {
          verifiedAt.set(id, at);
          return true;
        }
        return false;
      }
      return true;
    },
    hasVerifiedCompletionIds: ids => new Set(ids.filter(id => verifiedAt.has(id))),
    clear: () => { lines = []; proofs.clear(); proofEpochs.clear(); verifiedAt.clear(); dropped = 0; },
    setDropped: count => { dropped = count; },
    setProofEpoch: epoch => { proofEpoch = Math.max(proofEpoch, epoch); },
    clearProofForRequests: requestIds => {
      for (const [id, proof] of proofs) {
        if (requestIds.includes(proof.requestId)) {
          proofs.delete(id);
          proofEpochs.delete(id);
          verifiedAt.delete(id);
        }
      }
    },
    clearAllProof: beforeEpoch => {
      if (beforeEpoch === undefined) {
        proofs.clear();
        proofEpochs.clear();
        verifiedAt.clear();
        return;
      }
      for (const id of proofs.keys()) {
        if ((proofEpochs.get(id) ?? 0) < beforeEpoch) {
          proofs.delete(id);
          proofEpochs.delete(id);
          verifiedAt.delete(id);
        }
      }
    },
    markPlaybackVerified: (heldLineId, requestId, at, epoch = 0) => {
      const line = lines.find(candidate => candidate.id === heldLineId);
      const proof = proofs.get(heldLineId);
      if (line && proof?.requestId === requestId && (proofEpochs.get(heldLineId) ?? 0) === epoch) {
        if (line.readAt === null) line.readAt = at;
        verifiedAt.set(heldLineId, at);
        return true;
      }
      return false;
    },
    verifiedCompletions: (minEpoch) => {
      const epoch = Math.max(proofEpoch, minEpoch ?? 0);
      const result: Array<{ line: HeldLine; proof: HeldLineProof; finishedAt: number }> = [];
      for (const [id, finishedAt] of verifiedAt) {
        const line = lines.find(candidate => candidate.id === id);
        const proof = proofs.get(id);
        if (line && line.readAt !== null && proof && (proofEpochs.get(id) ?? 0) === epoch) {
          result.push({ line: { ...line }, proof: { ...proof }, finishedAt });
        }
      }
      return result;
    },
    proofForRequest: (requestId, minEpoch) => {
      const epoch = Math.max(proofEpoch, minEpoch ?? 0);
      for (const [id, proof] of proofs) {
        if (proof.requestId !== requestId || (proofEpochs.get(id) ?? 0) !== epoch) continue;
        const line = lines.find(candidate => candidate.id === id);
        if (line) return { line: { ...line }, proof: { ...proof } };
      }
      return null;
    },
    snapshot: () => ({ lines: lines.map(line => ({ ...line })), dropped }),
  };
}

/** How a line played back ended, as the queue needs it. */
export type HeldPlaybackOutcome = "finished" | "stopped" | "failed";

/** Plays one held line through the speech manager. The voice state implements it. */
export interface HeldLinePlayer {
  /**
   * Start `line`, calling `done` exactly once when it ends, possibly before this returns. Returns
   * why it cannot start (and then never calls `done`), or null once it started.
   */
  play(line: HeldLine, done: (outcome: HeldPlaybackOutcome) => void): string | null;
  /** Stop the line `play` last started, if it is still playing. */
  stop(): void;
}

export interface CallHoldReplyHooks {
  /** Whether a finished playback of this held line is currently eligible to record verified completion. */
  shouldRecordVerifiedCompletion?(line: HeldLine, proof: HeldLineProof): boolean;
  /** Called after one held line finished playing and its audio read mark persisted. */
  onPlaybackFinished?(line: HeldLine, proof: HeldLineProof): void;
  /** Called when held lines carrying proof leave the queue (clear, eviction, next call). */
  onProofRemoved?(heldLineIds: readonly string[]): void;
}

export interface CallHoldDeps {
  store: CallHoldStore;
  wallNow(): number;
  /** Something the summary or the list shows changed: publish the voice state. */
  changed(): void;
  player?: HeldLinePlayer;
  replyHooks?: CallHoldReplyHooks;
}

export type HeldLineInput = Pick<HeldLine, "speaker" | "name" | "voiceId" | "kind" | "text" | "level">;

export class CallHoldQueue {
  private lines: HeldLine[] = [];
  /** Server-only proof map by held line ID. Never included in `HeldLine` or browser responses. */
  private readonly proofs = new Map<string, HeldLineProof>();
  /** Verified playback completions whose matching Reply clearance may still be pending. */
  private readonly verifiedLineCompletions = new Map<string, { requestId: string; conversationKey: string; finishedAt: number }>();
  /** Durable fencing epoch incremented on preview rollback so stale proofs cannot reload if cleanup failed. */
  private proofEpoch = 0;
  /** Fail closed when a preview rollback could not persist its durable epoch fence anywhere. */
  private proofUseDisabled = false;
  private dropped = 0;
  private since: number | null = null;
  private revision = 0;
  private sequence: string[] = [];
  private current: string | null = null;
  private playError: string | null = null;
  /** Advances whenever a playback is superseded, so a late `done` from it is ignored. */
  private playback = 0;
  private loaded = false;
  /** The stored list could not be read: its words may still be on disk, so a purge must still delete them. */
  private unreadableStore = false;
  private readonly source = randomUUID();
  private replyHooks: CallHoldReplyHooks | null;

  constructor(private readonly deps: CallHoldDeps) {
    this.replyHooks = deps.replyHooks ?? null;
  }

  /** Attach or detach the ReplyManager proof callbacks after construction. */
  setReplyHooks(hooks: CallHoldReplyHooks | null): void {
    this.replyHooks = hooks;
  }

  /** Read the stored list once, on first use, so a store that cannot be read yet fails late. */
  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    const strictFence = this.deps.store.readProofEpochFenceStrict?.();
    const fenceUnreadable = strictFence?.kind === "error";
    const fenceEpoch = strictFence?.kind === "ok"
      ? strictFence.epoch
      : (strictFence ? 0 : (this.deps.store.readProofEpochFence?.() ?? 0));
    this.proofEpoch = Math.max(this.proofEpoch, fenceEpoch);
    try {
      const stored = this.deps.store.load();
      this.proofEpoch = Math.max(this.proofEpoch, stored.proofEpoch ?? 0, fenceEpoch);
      this.lines = stored.lines.sort((a, b) => a.heldAt - b.heldAt);
      this.proofs.clear();
      this.verifiedLineCompletions.clear();
      if (fenceUnreadable || stored.proofFenceUnreadable) {
        this.proofUseDisabled = true;
      } else if (stored.proofs) {
        for (const [id, proof] of stored.proofs) {
          this.proofs.set(id, { ...proof });
          const finishedAt = stored.verifiedFinishedAt?.get(id);
          if (typeof finishedAt === "number") {
            this.verifiedLineCompletions.set(id, {
              requestId: proof.requestId,
              conversationKey: proof.conversationKey,
              finishedAt,
            });
          }
        }
      }
      this.dropped = stored.dropped;
    } catch (error) {
      this.unreadableStore = true;
      console.warn("[voice] held replies could not be read:", error instanceof Error ? error.message : error);
    }
  }

  private persist(write: (store: CallHoldStore) => void): boolean {
    try {
      write(this.deps.store);
      return true;
    } catch (error) {
      console.warn("[voice] held replies could not be saved:", error instanceof Error ? error.message : error);
      return false;
    }
  }

  private bump(): void {
    this.revision++;
    this.deps.changed();
  }

  private dropProofs(ids: readonly string[]): void {
    const removed: string[] = [];
    for (const id of ids) {
      this.verifiedLineCompletions.delete(id);
      if (this.proofs.delete(id)) removed.push(id);
    }
    if (removed.length) {
      try { this.replyHooks?.onProofRemoved?.(removed); }
      catch (error) { console.warn("[voice] held proof cleanup failed:", error instanceof Error ? error.message : error); }
    }
  }

  private persistHeldCompletionFence(entry: HeldCompletionFenceEntry): boolean {
    if (typeof this.deps.store.writeHeldCompletionFence === "function") {
      try { return this.deps.store.writeHeldCompletionFence(entry); }
      catch { return false; }
    }
    return recordHeldCompletionFence(
      entry.heldLineId,
      entry.requestId,
      entry.conversationKey,
      entry.finishedAt,
      entry.proofEpoch,
    );
  }

  /**
   * Partition held lines leaving the active list (on `callStarted` or queue eviction) into
   * unverified lines whose proofs can be dropped and rows that can be deleted from SQLite.
   * Verified playback completions are persisted to the content-free completion fence first;
   * if every durable fence write fails, the SQLite held row stays intact until settlement.
   */
  private preserveOrDropIds(ids: readonly string[]): { unverified: string[]; removable: string[] } {
    const unverified: string[] = [];
    const removable: string[] = [];
    let storedVerifiedWhenDisabled: ReadonlySet<string> | null = null;
    if (this.proofUseDisabled && ids.length) {
      try {
        storedVerifiedWhenDisabled = this.deps.store.hasVerifiedCompletionIds?.(ids) ?? new Set();
      } catch {
        // Fail closed while fence is unreadable and SQLite cannot report which rows hold verified completions.
        return { unverified: [], removable: [] };
      }
    }
    for (const id of ids) {
      if (storedVerifiedWhenDisabled?.has(id)) {
        // Keep the SQLite row intact until the rollback fence becomes readable and reconciliation can run.
        continue;
      }
      const verified = !this.proofUseDisabled ? this.verifiedLineCompletions.get(id) : undefined;
      const proof = !this.proofUseDisabled ? this.proofs.get(id) : undefined;
      if (verified && proof && proof.requestId === verified.requestId) {
        const fenceSaved = this.persistHeldCompletionFence({
          heldLineId: id,
          requestId: verified.requestId,
          conversationKey: verified.conversationKey,
          finishedAt: verified.finishedAt,
          proofEpoch: this.proofEpoch,
        });
        if (fenceSaved) {
          this.proofs.delete(id);
          this.verifiedLineCompletions.delete(id);
          removable.push(id);
        }
      } else {
        unverified.push(id);
        removable.push(id);
      }
    }
    return { unverified, removable };
  }

  /** A call began: hold from now. Lines the operator already played or read belong to the last call. */
  callStarted(): void {
    this.ensureLoaded();
    this.stopPlayback();
    this.since = this.deps.wallNow();
    const read = this.lines.filter(line => line.readAt !== null).map(line => line.id);
    if (read.length) {
      this.lines = this.lines.filter(line => line.readAt === null);
      const { unverified, removable } = this.preserveOrDropIds(read);
      if (unverified.length) this.dropProofs(unverified);
      if (removable.length) this.persist(store => store.remove(removable));
    }
    this.bump();
  }

  /** The call ended. Nothing plays on its own: the list waits for the operator. */
  callEnded(): void {
    this.since = null;
    this.bump();
  }

  get holding(): boolean { return this.since !== null; }

  /** Keep a line that would have spoken now. The oldest line goes first past `CALL_HOLD_LIMIT`. */
  hold(input: HeldLineInput, proof?: HeldLineProof): HeldLine {
    this.ensureLoaded();
    const line: HeldLine = { id: randomUUID(), heldAt: this.deps.wallNow(), ...input,
      estimatedMs: estimatedSpeechMs(input.text), readAt: null };
    const evicted: string[] = [];
    while (this.lines.length - evicted.length >= CALL_HOLD_LIMIT) {
      const remaining = this.lines.filter(candidate => !evicted.includes(candidate.id));
      const victim = remaining.find(candidate => candidate.readAt !== null) ?? remaining[0]!;
      if (victim.readAt === null) this.dropped++;
      evicted.push(victim.id);
    }
    if (evicted.length) {
      this.lines = this.lines.filter(candidate => !evicted.includes(candidate.id));
      const { unverified, removable } = this.preserveOrDropIds(evicted);
      if (unverified.length) this.dropProofs(unverified);
      this.persist(store => {
        if (removable.length) store.remove(removable);
        store.setDropped(this.dropped);
      });
    }
    this.lines.push(line);
    const attachProof = this.proofUseDisabled ? undefined : proof;
    const saved = this.persist(store => store.insert(line, attachProof, this.proofEpoch));
    // Fail closed: keep server-only proof only when proof use is enabled and the durable store accepted the row.
    if (saved && attachProof) this.proofs.set(line.id, { ...attachProof });
    this.bump();
    return { ...line };
  }

  has(id: string): boolean {
    this.ensureLoaded();
    return this.lines.some(line => line.id === id);
  }

  /** Server-only check for whether a held line currently carries reply proof. */
  hasProof(id: string): boolean {
    this.ensureLoaded();
    return !this.proofUseDisabled && this.proofs.has(id);
  }

  /** Whether proof issuance and clearance are paused because a rollback fence could not be persisted. */
  get proofDisabled(): boolean {
    return this.proofUseDisabled;
  }

  /** Clear proof bound to expired or removed Reply request IDs without removing the audio lines. */
  clearProofForRequests(requestIds: readonly string[]): void {
    if (!requestIds.length) return;
    this.ensureLoaded();
    for (const [id, proof] of this.proofs) {
      if (requestIds.includes(proof.requestId)) this.proofs.delete(id);
    }
    for (const [id, verified] of this.verifiedLineCompletions) {
      if (requestIds.includes(verified.requestId)) this.verifiedLineCompletions.delete(id);
    }
    this.persist(store => store.clearProofForRequests?.(requestIds));
  }

  /**
   * Clear every persisted held proof (preview invalidation) while keeping audio lines playable.
   * Persists the incremented `proofEpoch` to SQLite and the out-of-band rollback fence so even a
   * database-wide write outage followed by a daemon restart still fences old stored proofs. If
   * neither durable fence can be established, keeps proof use disabled until recovery succeeds.
   */
  clearAllProof(): { ok: boolean; epoch: number; fenceEstablished: boolean } {
    this.ensureLoaded();
    this.proofs.clear();
    this.verifiedLineCompletions.clear();
    const strictFence = this.deps.store.readProofEpochFenceStrict?.();
    const fenceUnreadable = strictFence?.kind === "error";
    const persistedBefore = strictFence?.kind === "ok"
      ? strictFence.epoch
      : (strictFence ? 0 : (this.deps.store.readProofEpochFence?.() ?? 0));
    const epoch = Math.max(this.proofEpoch + 1, persistedBefore);
    this.proofEpoch = epoch;
    const alreadyFenced = !fenceUnreadable && persistedBefore >= epoch;
    const hasDbEpoch = typeof this.deps.store.setProofEpoch === "function";
    const hasFence = typeof this.deps.store.setProofEpochFence === "function";
    const dbEpochSaved = hasDbEpoch ? this.persist(store => store.setProofEpoch!(epoch)) : false;
    let fenceEpochSaved = false;
    if (hasFence) {
      try { fenceEpochSaved = this.deps.store.setProofEpochFence!(epoch); }
      catch { fenceEpochSaved = false; }
    }
    const rowsCleared = this.persist(store => store.clearAllProof?.(epoch));
    const fenceRequired = hasDbEpoch || hasFence;
    const fenceEstablished = !this.unreadableStore && !fenceUnreadable && (!fenceRequired || alreadyFenced || dbEpochSaved || fenceEpochSaved);
    this.proofUseDisabled = !fenceEstablished;
    return { ok: fenceEstablished && (!hasDbEpoch || dbEpochSaved) && rowsCleared, epoch, fenceEstablished };
  }

  /** Retry durable proof-epoch and row cleanup ONLY for proofs older than `beforeEpoch`. */
  retryPendingProofCleanup(beforeEpoch: number): boolean {
    this.ensureLoaded();
    const strictFence = this.deps.store.readProofEpochFenceStrict?.();
    const fenceUnreadable = strictFence?.kind === "error";
    const targetEpoch = Math.max(this.proofEpoch, beforeEpoch, strictFence?.kind === "ok" ? strictFence.epoch : 0);
    const hasDbEpoch = typeof this.deps.store.setProofEpoch === "function";
    const hasFence = typeof this.deps.store.setProofEpochFence === "function";
    const dbEpochSaved = hasDbEpoch ? this.persist(store => store.setProofEpoch!(targetEpoch)) : true;
    let fenceEpochSaved = false;
    if (hasFence) {
      try { fenceEpochSaved = this.deps.store.setProofEpochFence!(targetEpoch); }
      catch { fenceEpochSaved = false; }
    }
    const rowsCleared = this.persist(store => store.clearAllProof?.(beforeEpoch));
    if (!this.unreadableStore && !fenceUnreadable && (dbEpochSaved || fenceEpochSaved)) {
      this.proofEpoch = targetEpoch;
      this.proofUseDisabled = false;
    }
    return !fenceUnreadable && dbEpochSaved && rowsCleared;
  }

  /** Persist verified playback completion on a held line so startup or a later call can still reconcile a failed Reply update. */
  markPlaybackVerified(heldLineId: string, requestId: string, at: number, conversationKey?: string): boolean {
    this.ensureLoaded();
    if (this.proofUseDisabled) return false;
    const resolvedKey = conversationKey ?? this.proofs.get(heldLineId)?.conversationKey;
    let dbSaved = false;
    if (typeof this.deps.store.markPlaybackVerified === "function") {
      this.persist(store => {
        dbSaved = store.markPlaybackVerified!(heldLineId, requestId, at, this.proofEpoch);
      });
    }
    const fenceSaved = resolvedKey
      ? this.persistHeldCompletionFence({
          heldLineId,
          requestId,
          conversationKey: resolvedKey,
          finishedAt: at,
          proofEpoch: this.proofEpoch,
        })
      : false;
    if ((dbSaved || fenceSaved) && resolvedKey) {
      this.verifiedLineCompletions.set(heldLineId, { requestId, conversationKey: resolvedKey, finishedAt: at });
    }
    return dbSaved || fenceSaved;
  }

  /** Return verified completions whose played audio row already left `voice_call_holds` (e.g. on `callStarted`). */
  detachedVerifiedCompletions(): HeldCompletionFenceEntry[] {
    this.ensureLoaded();
    if (this.proofUseDisabled) return [];
    return readHeldCompletionFences(this.proofEpoch);
  }

  /** All held line IDs that currently have a verified playback completion awaiting Reply settlement. */
  pendingVerifiedCompletionLineIds(): ReadonlySet<string> {
    this.ensureLoaded();
    if (this.proofUseDisabled) return new Set();
    const ids = new Set<string>(this.verifiedLineCompletions.keys());
    for (const entry of readHeldCompletionFences(this.proofEpoch)) {
      ids.add(entry.heldLineId);
    }
    return ids;
  }

  /** Return held lines with persisted verified playback completion (distinct from manual Mark read). */
  verifiedCompletions(): Array<{ line: HeldLine; proof: HeldLineProof; finishedAt: number }> {
    this.ensureLoaded();
    if (this.proofUseDisabled) return [];
    try {
      return this.deps.store.verifiedCompletions?.(this.proofEpoch) ?? [];
    } catch {
      return [];
    }
  }

  /** Return an epoch-valid held line and proof currently linked to one request id, if any. */
  proofForRequest(requestId: string): { line: HeldLine; proof: HeldLineProof } | null {
    this.ensureLoaded();
    if (this.proofUseDisabled) return null;
    try {
      return this.deps.store.proofForRequest?.(requestId, this.proofEpoch) ?? null;
    } catch {
      return null;
    }
  }

  /** Mark lines read without playing them: they leave the count and stay listed. All when no ids. */
  markRead(ids?: readonly string[]): void {
    this.ensureLoaded();
    const at = this.deps.wallNow();
    const marked = this.lines.filter(line => line.readAt === null && (!ids || ids.includes(line.id)));
    for (const line of marked) line.readAt = at;
    if (marked.length) this.persist(store => store.markRead(marked.map(line => line.id), at));
    this.playError = null;
    this.bump();
  }

  /**
   * The list is out of reach (Voice or the Spoken inbox announcements preview is off, so no panel or
   * route can show or clear it): delete what it holds, words included. Nothing happens when empty.
   */
  discardIfAny(): void {
    this.ensureLoaded();
    if (!this.lines.length && !this.dropped && !this.unreadableStore) return;
    // A failed delete is retried at the next publication.
    this.clear();
  }

  /**
   * Empty the list, stopping any line it is playing. The stored words go first: when they cannot
   * be deleted the list is kept, so a restart cannot bring back words reported cleared, and the
   * caller says so. Returns whether the list was emptied.
   */
  clear(): boolean {
    this.ensureLoaded();
    try { this.deps.store.clear(this.proofEpoch); }
    catch (error) {
      console.warn("[voice] held replies could not be deleted:", error instanceof Error ? error.message : error);
      return false;
    }
    const preservedVerifiedIds = new Set<string>();
    if (!this.proofUseDisabled) {
      for (const [id, verified] of this.verifiedLineCompletions) {
        const proof = this.proofs.get(id);
        if (proof && proof.requestId === verified.requestId) preservedVerifiedIds.add(id);
      }
    }
    const unverifiedIds = this.lines.map(line => line.id).filter(id => !preservedVerifiedIds.has(id));
    this.unreadableStore = false;
    this.stopPlayback();
    this.lines = [];
    for (const id of preservedVerifiedIds) {
      this.proofs.delete(id);
      this.verifiedLineCompletions.delete(id);
    }
    this.dropProofs(unverifiedIds);
    this.proofs.clear();
    this.verifiedLineCompletions.clear();
    this.dropped = 0;
    this.playError = null;
    this.bump();
    return true;
  }

  /**
   * Play the named lines, or every unread line, oldest first, one after another. A line played to
   * the end is marked read; any other ending stops the sequence. Returns why it cannot start.
   */
  play(ids?: readonly string[]): string | null {
    this.ensureLoaded();
    const wanted = this.lines.filter(line => ids ? ids.includes(line.id) : line.readAt === null);
    if (!wanted.length) return ids ? "That reply is no longer held." : "Nothing is waiting to play.";
    if (!this.deps.player) return "Playback is unavailable.";
    this.stopPlayback(false);
    this.playError = null;
    this.sequence = wanted.map(line => line.id);
    return this.next();
  }

  private next(): string | null {
    const id = this.sequence.shift();
    const line = id === undefined ? undefined : this.lines.find(candidate => candidate.id === id);
    if (id !== undefined && !line) return this.next();
    const token = ++this.playback;
    const startingProof = line ? this.proofs.get(line.id) : undefined;
    this.current = line?.id ?? null;
    this.bump();
    if (!line) return null;
    const refused = this.deps.player!.play({ ...line }, outcome => {
      if (token !== this.playback) return;
      this.current = null;
      if (outcome === "finished") {
        const at = this.deps.wallNow();
        const played = this.lines.find(candidate => candidate.id === line.id);
        if (played) {
          const liveProof = this.proofUseDisabled ? undefined : this.proofs.get(line.id);
          const proofMatches = Boolean(startingProof && liveProof === startingProof);
          const shouldVerify = proofMatches && Boolean(
            this.replyHooks?.shouldRecordVerifiedCompletion?.({ ...played }, { ...liveProof! }),
          );
          let audioPersisted = true;
          let verificationPersisted = false;
          if (played.readAt === null) {
            let verifiedSaved = false;
            audioPersisted = this.persist(store => {
              if (store.markPlayedRead) {
                verifiedSaved = store.markPlayedRead(
                  line.id,
                  at,
                  shouldVerify ? { requestId: liveProof!.requestId, proofEpoch: this.proofEpoch } : undefined,
                );
              } else {
                store.markRead([line.id], at);
                verifiedSaved = shouldVerify
                  ? Boolean(store.markPlaybackVerified?.(line.id, liveProof!.requestId, at, this.proofEpoch))
                  : true;
              }
            });
            if (audioPersisted) {
              played.readAt = at;
              verificationPersisted = shouldVerify && verifiedSaved;
              if (verificationPersisted && liveProof) {
                this.verifiedLineCompletions.set(line.id, {
                  requestId: liveProof.requestId,
                  conversationKey: liveProof.conversationKey,
                  finishedAt: at,
                });
              }
            }
          } else if (shouldVerify) {
            // Replaying a line that was previously marked read manually: require durable
            // verification persistence before authorizing Reply clearance.
            verificationPersisted = this.markPlaybackVerified(line.id, liveProof!.requestId, at, liveProof!.conversationKey);
          }
          // Fail closed on crash/storage splits: acknowledge the audio item (and verified
          // completion when eligible) first, then invoke Reply settlement only when verified
          // playback succeeded and the same live proof is still attached.
          const currentProof = this.proofUseDisabled ? undefined : this.proofs.get(line.id);
          if (audioPersisted && proofMatches && currentProof && currentProof === startingProof && shouldVerify && verificationPersisted) {
            try { this.replyHooks?.onPlaybackFinished?.({ ...played }, { ...currentProof }); }
            catch (error) { console.warn("[voice] held playback completion hook failed:", error instanceof Error ? error.message : error); }
          }
        }
        this.next();
        return;
      }
      this.sequence = [];
      if (outcome === "failed") this.playError = "The reply did not finish playing. Try again.";
      this.bump();
    });
    if (refused !== null) {
      this.playback++;
      this.current = null;
      this.sequence = [];
      this.playError = refused;
      this.bump();
    }
    return refused;
  }

  /** Stop playing and forget the rest of a Play all. */
  stopPlayback(publish = true): void {
    const playing = this.current !== null || this.sequence.length > 0;
    this.playback++;
    this.sequence = [];
    if (this.current !== null) {
      this.current = null;
      this.deps.player?.stop();
    }
    if (playing && publish) this.bump();
  }

  summary(): CallHoldSummary {
    this.ensureLoaded();
    return {
      active: this.since !== null, since: this.since,
      unread: this.lines.filter(line => line.readAt === null).length, total: this.lines.length,
      dropped: this.dropped, playing: this.current ?? this.sequence[0] ?? null, playError: this.playError,
      revision: this.revision, source: this.source,
    };
  }

  list(): CallHoldList {
    return { summary: this.summary(), lines: this.lines.map(line => ({ ...line })) };
  }
}
