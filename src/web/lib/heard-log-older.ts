import { HEARD_LOG_RETENTION_DAYS, type HeardLogEntry, type HeardLogPage, type HeardLogStatus } from "@shared/voice-heard-log.ts";

// Show older in Recently heard: pages of the heard log, read by a cursor over the log alone, with
// any row the live, in-memory list already shows hidden by id. Nothing here depends on where the
// live list ends, so ties in time, late captures dated before the live list, new speech while the
// panel is open and a full log all read the same way.
//
// While rows are held, every poll reads the log again from the oldest live entry, or the newest
// row held if that is older, upward: rows saved since join the held rows above the newest one, and
// rows read again replace the copies held. A row new speech pushes out of the live list is
// therefore held before it leaves. Anything else that changes the rows below (Clear, from any
// window, a capture saved among them, a daemon restart) changes the log's epoch, and rows held
// under another epoch are dropped and read again from the newest.

/** The log rows Show older has read so far, newest first, and whether the log holds more past them. */
export interface OlderRows {
  rows: HeardLogEntry[];
  more: boolean;
  /** Whether a page has been read since the panel opened or the log was cleared. */
  loaded: boolean;
  /** The log's epoch when the rows were read. */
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

/** The rows read so far with `page` below them. A row already read is not added twice. */
export function addOlderPage(older: OlderRows, page: Pick<HeardLogPage, "entries" | "more" | "epoch">): OlderRows {
  // Read under another epoch, the page may not follow the rows held: read again from the newest.
  if (older.loaded && page.epoch !== older.epoch) return NO_OLDER_ROWS;
  const read = new Set(older.rows.map(row => row.id));
  return { rows: [...older.rows, ...page.entries.filter(row => !read.has(row.id))], more: page.more, loaded: true, epoch: page.epoch };
}

/** The rows held once the log's status is known: none when its epoch has changed since they were read. */
export function olderForStatus(older: OlderRows, log: HeardLogStatus | undefined): OlderRows {
  return older.loaded && log && log.epoch !== older.epoch ? NO_OLDER_ROWS : older;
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
 * The rows held with a page read by `newerRowsSince`: rows above the newest held join above it,
 * and rows read again replace the copies held. A page under another epoch, or one that could not
 * hold every row since, drops the held rows to be read again from the newest.
 */
export function addNewerRows(older: OlderRows, page: Pick<HeardLogPage, "entries" | "more" | "epoch">): OlderRows {
  if (!older.loaded) return older;
  if (page.epoch !== older.epoch || page.more) return NO_OLDER_ROWS;
  const fresh = new Map(page.entries.map(row => [row.id, row]));
  const head = older.rows[0];
  const newer = page.entries.filter(row => !head || above(row, head));
  const rows = [...newer, ...older.rows.map(row => fresh.get(row.id) ?? row)];
  return { ...older, rows };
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
