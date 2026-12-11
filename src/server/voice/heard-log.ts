import { randomUUID } from "node:crypto";
import { isTypedCaptureId, type HeardEntry } from "@shared/voice-routing.ts";
import type { SpokenNameIdentity } from "@shared/voice-names.ts";
import {
  closestRosterName,
  HEARD_LOG_MAX_ENTRIES,
  HEARD_LOG_PAGE_DEFAULT,
  HEARD_LOG_RETENTION_DAYS,
  HEARD_LOG_RETENTION_MS,
  type HeardCaptureMode,
  type HeardLogEntry,
  type HeardLogPage,
  type HeardLogQuery,
  type HeardLogStatus,
  type HeardNameMatch,
} from "@shared/voice-heard-log.ts";
import { openDb } from "../db.ts";

// The daemon's one owner of `voice_heard_log` (schema 116): the text of what voice heard, kept on
// this machine so routing can be improved from real speech. Never audio. It holds ambient speech
// from an always-on microphone, so it is read only by the gated voice routes and the operator's own
// report script; diagnostics, telemetry and logs never read it, and nothing in it leaves the
// machine. A failed write is reported without the text and never stops routing.
//
// Writes follow three rules and nothing else, so no row's fate depends on what memory holds:
//   1. A capture is inserted when Recently heard records it, and then the log is pruned: rows
//      heard more than seven days ago go, then all but the newest 5,000 by (heard_at, id). A late
//      capture that ranks outside them is therefore stored and deleted at once, by design.
//   2. Every later change is an UPDATE of that row by the entry's id, however late it comes. It
//      never inserts, never prunes and never changes heard_at, so a row that is gone stays gone and
//      a kept row cannot move in or out of the newest 5,000.
//   3. While the log is off nothing is inserted or updated. Rows saved earlier stay readable until
//      they expire or are cleared.
// Pruning runs on insert, when the daemon starts, and on Clear, which deletes every row. A read
// shows nothing older than seven days, so a row past its age is invisible until the next prune.
// The status's epoch changes when rows a reader already holds may be gone or have a row saved
// among them: at startup, on Clear, and when a capture is saved below the newest row.

/** What `RecentlyHeard` tells the log. Each call is one write, by the entry's id. */
export interface HeardLogSink {
  /** A capture was recorded: insert its row, then prune. */
  insert(entry: HeardEntry, mode?: HeardCaptureMode): void;
  /** The entry changed: rewrite its row if it is still kept. */
  update(entry: HeardEntry): void;
  /** A card changed whose entry is no longer in memory: rewrite the row's outcome, and its detail when the card has one. */
  updateOutcome(id: string, outcome: HeardEntry["outcome"], detail?: string): void;
}

export interface VoiceHeardLogOptions {
  /** Whether the log records. Read on every write, so turning it off stops writes at once. */
  enabled: () => boolean;
  /** The names voice answers to now, for the nearest name within the first five words. */
  roster: () => readonly SpokenNameIdentity[];
  /** How the current capture opens, for an entry the router recorded without one. */
  mode: () => HeardCaptureMode | null;
  now?: () => number;
  maxEntries?: number;
  retentionMs?: number;
  /** How long to wait before emptying the write-ahead log again while a reader holds it open. */
  walRetryMs?: number;
}

const WAL_RETRY_MS = 5_000;

interface Row {
  id: string; heard_at: number; mode: HeardCaptureMode | null; text: string; outcome: HeardEntry["outcome"]; rule: string;
  matched_name: string | null; matched_reference_name: number; prefix: string | null; suggested_json: string | null;
  pause_ms: number | null; detail: string; closest_name: string | null; closest_position: number | null;
  closest_match: HeardNameMatch["match"] | null; closest_reference_name: number;
}

const COLUMNS = `id, heard_at, mode, text, outcome, rule, matched_name, matched_reference_name, prefix, suggested_json,
  pause_ms, detail, closest_name, closest_position, closest_match, closest_reference_name`;

function fromRow(row: Row): HeardLogEntry {
  const suggested = row.suggested_json ? JSON.parse(row.suggested_json) as string[] : undefined;
  return {
    id: row.id, time: row.heard_at, mode: row.mode, text: row.text, outcome: row.outcome, rule: row.rule,
    // A typed practice line stores no mode; its ID is what says it was typed.
    ...(isTypedCaptureId(row.id) ? { typed: true as const } : {}),
    matchedName: row.matched_name, ...(row.matched_reference_name ? { matchedReferenceName: true as const } : {}),
    ...(row.prefix !== null && { prefix: row.prefix }), ...(suggested && { suggested }),
    pauseMs: row.pause_ms, detail: row.detail,
    closest: row.closest_name === null || row.closest_position === null || row.closest_match === null ? null : {
      name: row.closest_name, position: row.closest_position, match: row.closest_match,
      ...(row.closest_reference_name ? { referenceName: true as const } : {}),
    },
  };
}

/** The fields routing can still change after a capture is recorded, in the UPDATE's order. */
function changing(entry: HeardEntry) {
  return [entry.outcome, entry.rule, entry.matchedName, entry.matchedReferenceName ? 1 : 0, entry.prefix ?? null,
    entry.suggested ? JSON.stringify(entry.suggested) : null, entry.pauseMs, entry.detail] as const;
}

export class VoiceHeardLog implements HeardLogSink {
  private readonly now: () => number;
  private readonly maxEntries: number;
  private readonly retentionMs: number;
  private readonly walRetryMs: number;
  private epoch = randomUUID();
  private walRetry: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: VoiceHeardLogOptions) {
    this.now = options.now ?? Date.now;
    this.maxEntries = options.maxEntries ?? HEARD_LOG_MAX_ENTRIES;
    this.retentionMs = options.retentionMs ?? HEARD_LOG_RETENTION_MS;
    this.walRetryMs = options.walRetryMs ?? WAL_RETRY_MS;
    // Startup: what aged out while the daemon was down goes before anything can read it.
    this.guard(() => this.secure(() => this.prune()));
  }

  insert(entry: HeardEntry, mode?: HeardCaptureMode): void {
    if (!this.options.enabled()) return;
    this.guard(() => this.secure(d => {
      const closest = closestRosterName(entry.text, this.options.roster());
      const newest = d.prepare("SELECT heard_at, id FROM voice_heard_log ORDER BY heard_at DESC, id DESC LIMIT 1")
        .get() as { heard_at: number; id: string } | undefined;
      // The same capture recorded again, as after a restart forgot its id, keeps its first row.
      const { changes } = d.prepare(`INSERT OR IGNORE INTO voice_heard_log (${COLUMNS}, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(entry.id, entry.time, entry.typed ? null : mode ?? this.options.mode(),
        entry.text, ...changing(entry), closest?.name ?? null, closest?.position ?? null, closest?.match ?? null,
        closest?.referenceName ? 1 : 0, this.now());
      // Saved below the newest row, the capture lands among rows a reader may already hold.
      if (changes && newest && (entry.time < newest.heard_at || (entry.time === newest.heard_at && entry.id < newest.id))) {
        this.epoch = randomUUID();
      }
      this.prune();
    }));
  }

  update(entry: HeardEntry): void {
    if (!this.options.enabled()) return;
    this.guard(() => this.secure(d => d.prepare(`UPDATE voice_heard_log SET outcome = ?, rule = ?, matched_name = ?,
      matched_reference_name = ?, prefix = ?, suggested_json = ?, pause_ms = ?, detail = ?, updated_at = ? WHERE id = ?`)
      .run(...changing(entry), this.now(), entry.id)));
  }

  updateOutcome(id: string, outcome: HeardEntry["outcome"], detail?: string): void {
    if (!this.options.enabled()) return;
    this.guard(() => this.secure(d => d.prepare(`UPDATE voice_heard_log SET outcome = ?, detail = COALESCE(?, detail),
      updated_at = ? WHERE id = ?`).run(outcome, detail ?? null, this.now(), id)));
  }

  /** The log's status. `stored` counts the rows a read can return. */
  status(): HeardLogStatus {
    const stored = this.guard(() => (openDb().prepare("SELECT COUNT(*) AS n FROM voice_heard_log WHERE heard_at >= ?")
      .get(this.cutoff()) as { n: number }).n) ?? 0;
    return { enabled: this.options.enabled(), retentionDays: HEARD_LOG_RETENTION_DAYS, maxEntries: this.maxEntries, stored,
      epoch: this.epoch };
  }

  /**
   * One page, newest first by `(heard_at, id)`: heard at or after `since`, strictly below the
   * `before`/`beforeId` cursor, never older than the retention.
   */
  list(query: HeardLogQuery = {}): HeardLogPage {
    const limit = query.limit ?? HEARD_LOG_PAGE_DEFAULT;
    const where = ["heard_at >= ?"];
    const params: (number | string)[] = [Math.max(this.cutoff(), query.since ?? 0)];
    if (query.before !== undefined && query.beforeId !== undefined) {
      where.push("(heard_at, id) < (?, ?)");
      params.push(query.before, query.beforeId);
    } else if (query.before !== undefined) {
      where.push("heard_at < ?");
      params.push(query.before);
    }
    if (query.ids) {
      where.push(`id IN (${query.ids.map(() => "?").join(", ")})`);
      params.push(...query.ids);
    }
    const rows = openDb().prepare(`SELECT ${COLUMNS} FROM voice_heard_log WHERE ${where.join(" AND ")}
      ORDER BY heard_at DESC, id DESC LIMIT ?`).all(...params, limit + 1) as unknown as Row[];
    return { ...this.status(), entries: rows.slice(0, limit).map(fromRow), more: rows.length > limit };
  }

  /**
   * Delete every stored entry. The deleted text is overwritten in the database file, and the
   * write-ahead log that held it is emptied. A later update for a cleared entry finds no row and
   * writes nothing.
   */
  clear(): void {
    this.secure(d => d.exec("DELETE FROM voice_heard_log"));
    this.epoch = randomUUID();
    this.emptyWal();
  }

  /**
   * Empty the write-ahead log, which still holds frames with the deleted text. Another connection
   * reading the database (a backup, the fleet worker's read transaction, the report script) blocks
   * this without an error, so it is tried again until it succeeds.
   */
  private emptyWal(): void {
    clearTimeout(this.walRetry);
    this.walRetry = undefined;
    const { busy } = openDb().prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number };
    if (busy) this.walRetry = setTimeout(() => this.guard(() => this.emptyWal()), this.walRetryMs).unref();
  }

  private cutoff(): number {
    return this.now() - this.retentionMs;
  }

  /** Delete what is older than the retention, then everything past the newest entries the cap allows. */
  private prune(): void {
    const d = openDb();
    d.prepare("DELETE FROM voice_heard_log WHERE heard_at < ?").run(this.cutoff());
    d.prepare(`DELETE FROM voice_heard_log WHERE id IN (
      SELECT id FROM voice_heard_log ORDER BY heard_at DESC, id DESC LIMIT -1 OFFSET ?)`).run(this.maxEntries);
  }

  /**
   * Change the log with SQLite's secure delete on, so the space a deleted or rewritten row frees
   * holds zeros rather than speech. The connection's own setting is restored after.
   */
  private secure<T>(work: (d: ReturnType<typeof openDb>) => T): T {
    const d = openDb();
    const previous = Number((d.prepare("PRAGMA secure_delete").get() as { secure_delete: number }).secure_delete);
    d.exec("PRAGMA secure_delete = ON");
    try {
      return work(d);
    } finally {
      d.exec(`PRAGMA secure_delete = ${previous === 1 ? "ON" : previous === 2 ? "FAST" : "OFF"}`);
    }
  }

  private guard<T>(work: () => T): T | undefined {
    try {
      return work();
    } catch (error) {
      // Never the text: the log holds speech, and the daemon log is not the place for it.
      console.warn("[voice] heard log write failed:", error instanceof Error ? error.name + ": " + error.message.slice(0, 200) : "unknown error");
      return undefined;
    }
  }
}
