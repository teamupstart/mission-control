import { HEARD_LOG_IDS_MAX, HEARD_LOG_RETENTION_DAYS, type HeardLogEntry, type HeardLogPage, type HeardLogStatus } from "@shared/voice-heard-log.ts";

// Show older in Recently heard: pages of the heard log, read by a cursor over the log alone, with
// any row the live, in-memory list already shows hidden by id. Nothing here depends on where the
// live list ends, so ties in time, late captures dated before the live list, new speech while the
// panel is open and a full log all read the same way.
//
// While rows are held, every poll reads the log again from the oldest live entry, or the newest
// row held if that is older, upward: rows saved since join the held rows above the newest one, and
// rows read again replace the copies held. A row new speech pushes out of the live list is
// therefore held before it leaves. Held rows whose outcome can still change, such as a message
// queued behind a busy agent, are read again by ID. Anything else that changes the rows below
// (Clear, from any window, a capture saved among them, a daemon restart) changes the log's epoch:
// the latest one seen is kept, and rows or pages read under another are dropped. The held rows
// never exceed the log's own age and count limits.

/** The log rows Show older has read so far, newest first, and whether the log holds more past them. */
export interface OlderRows {
  rows: HeardLogEntry[];
  more: boolean;
  /** Whether a page has been read since the panel opened or the log was cleared. */
  loaded: boolean;
  /** The latest log epoch seen, by a status or a page. The rows held were read under it. */
  epoch: string | null;
}

export const NO_OLDER_ROWS: OlderRows = { rows: [], more: false, loaded: false, epoch: null };

type Key = Pick<HeardLogEntry, "time" | "id">;
/** Whether `row` sorts above `other` in the log's `(time, id)` order. */
const above = (row: Key, other: Key) => row.time > other.time || (row.time === other.time && row.id > other.id);

/** Where the next page starts: strictly below the last row read, by `(time, id)`. Null reads from the newest. */
export function nextOlderCursor(older: OlderRows): { before: number; beforeId: string } | null {
  const last = older.rows.at(-1);
  return last ? { before: last.time, beforeId: last.id } : null;
}

/** No rows held, keeping the latest epoch seen so a page read under an earlier one is still refused. */
const dropRows = (older: OlderRows): OlderRows => ({ ...NO_OLDER_ROWS, epoch: older.epoch });

/** Whether a page was read under another epoch than the latest seen: it may hold rows since deleted. */
const stale = (older: OlderRows, page: Pick<HeardLogPage, "epoch">) => older.epoch !== null && page.epoch !== older.epoch;

/**
 * The rows read so far with `page` below them. A row already read is not added twice. A page read
 * under another epoch is refused and drops the rows held: one of the two is out of date.
 */
export function addOlderPage(older: OlderRows, page: Pick<HeardLogPage, "entries" | "more" | "epoch">): OlderRows {
  if (stale(older, page)) return dropRows(older);
  const read = new Set(older.rows.map(row => row.id));
  return { rows: [...older.rows, ...page.entries.filter(row => !read.has(row.id))], more: page.more, loaded: true, epoch: page.epoch };
}

/** The rows held once the log's status is known: its epoch is kept, and the rows go when it changed. */
export function olderForStatus(older: OlderRows, log: HeardLogStatus | undefined): OlderRows {
  return log && log.epoch !== older.epoch ? { ...NO_OLDER_ROWS, epoch: log.epoch } : older;
}

/**
 * Where the poll's read of newer rows starts: the oldest live entry, or the newest row held if
 * that is older. Null while nothing is held.
 */
export function newerRowsSince(older: OlderRows, live: readonly Key[] | null): number | null {
  if (!older.loaded) return null;
  const since = Math.min(older.rows[0]?.time ?? Infinity, ...(live ?? []).map(entry => entry.time));
  return Number.isFinite(since) ? since : 0;
}

/**
 * The rows held with a page read by `newerRowsSince` or `settlingRowIds`: rows above the newest
 * held join above it, and rows read again replace the copies held. A page under another epoch, or
 * one that could not hold every row it was asked for, drops the held rows to be read again from
 * the newest. Rows past the log's age or count limits at `now` go, as the log deletes them too,
 * and nothing past them is offered.
 */
export function addNewerRows(older: OlderRows,
  page: Pick<HeardLogPage, "entries" | "more" | "epoch" | "retentionDays" | "maxEntries">, now: number): OlderRows {
  if (!older.loaded) return older;
  if (stale(older, page) || page.more) return dropRows(older);
  const fresh = new Map(page.entries.map(row => [row.id, row]));
  const head = older.rows[0];
  const newer = page.entries.filter(row => !head || above(row, head));
  const notBefore = now - page.retentionDays * 86_400_000;
  const rows = [...newer, ...older.rows.map(row => fresh.get(row.id) ?? row)];
  const kept = rows.filter(row => row.time >= notBefore).slice(0, page.maxEntries);
  return { ...older, rows: kept, more: kept.length < rows.length ? false : older.more };
}

/** Whether an outcome is final. A row with one that is not can still be rewritten by its card. */
const SETTLED: Record<HeardLogEntry["outcome"], boolean> = {
  pending: false, resolving: false, unsure: false, held: false, queued: false,
  sent: true, "not-running": true, failed: true, cancelled: true, control: true, ignored: true,
};

/**
 * The IDs of every held row below the live list whose outcome can still change, newest first, in
 * batches one read can name, for the poll to read again. A card that settles after its entry left
 * the live list rewrites only the log.
 */
export function settlingRowIds(older: OlderRows, live: readonly { id: string }[] | null): string[][] {
  const shown = new Set(live?.map(entry => entry.id));
  const ids = older.rows.filter(row => !SETTLED[row.outcome] && !shown.has(row.id)).map(row => row.id);
  return Array.from({ length: Math.ceil(ids.length / HEARD_LOG_IDS_MAX) },
    (_, batch) => ids.slice(batch * HEARD_LOG_IDS_MAX, (batch + 1) * HEARD_LOG_IDS_MAX));
}

/**
 * The read rows to show under the live list at `now`: those whose id the live list does not hold,
 * heard within the log's retention. A row read earlier that has since aged past it is hidden, as
 * the log no longer returns it.
 */
export function olderRowsToShow(older: OlderRows, live: readonly { id: string }[] | null, log: HeardLogStatus | undefined,
  now: number): HeardLogEntry[] {
  const shown = new Set(live?.map(entry => entry.id));
  const notBefore = now - (log?.retentionDays ?? HEARD_LOG_RETENTION_DAYS) * 86_400_000;
  return older.rows.filter(row => !shown.has(row.id) && row.time >= notBefore);
}

/** Show older is offered while the last page said more remain, or before the first read while the log holds rows. */
export function canShowOlder(older: OlderRows, log: HeardLogStatus | undefined): boolean {
  return older.loaded ? older.more : (log?.stored ?? 0) > 0;
}
