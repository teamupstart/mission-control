import { HEARD_LOG_RETENTION_DAYS, type HeardLogEntry, type HeardLogPage, type HeardLogStatus } from "@shared/voice-heard-log.ts";

// Show older in Recently heard: pages of the heard log, read by a cursor over the log alone, with
// any row the live, in-memory list already shows hidden by id. Nothing here depends on where the
// live list ends, so ties in time, late captures dated before the live list, new speech while the
// panel is open and a full log all read the same way.

/** The log rows Show older has read so far, newest first, and whether the log holds more past them. */
export interface OlderRows {
  rows: HeardLogEntry[];
  more: boolean;
  /** Whether a page has been read since the panel opened or the log was cleared. */
  loaded: boolean;
}

export const NO_OLDER_ROWS: OlderRows = { rows: [], more: false, loaded: false };

/** Where the next page starts: strictly below the last row read, by `(time, id)`. Null reads from the newest. */
export function nextOlderCursor(older: OlderRows): { before: number; beforeId: string } | null {
  const last = older.rows.at(-1);
  return last ? { before: last.time, beforeId: last.id } : null;
}

/** The rows read so far with `page` below them. A row already read is not added twice. */
export function addOlderPage(older: OlderRows, page: Pick<HeardLogPage, "entries" | "more">): OlderRows {
  const read = new Set(older.rows.map(row => row.id));
  return { rows: [...older.rows, ...page.entries.filter(row => !read.has(row.id))], more: page.more, loaded: true };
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
