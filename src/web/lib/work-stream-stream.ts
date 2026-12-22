import type { ServerEvent } from "@shared/types.ts";
import {
  EMPTY_WORK_STREAM_SNAPSHOT,
  WORK_STREAM_SNAPSHOT_ARCHIVED_LIMIT,
  WORK_STREAM_SNAPSHOT_OPEN_LIMIT,
  type WorkStreamAutoReopenReason,
  type WorkStreamSnapshot,
  type WorkStreamSummary,
} from "@shared/work-stream.ts";

export type WorkStreamUpsertEvent = Extract<ServerEvent, { type: "work_stream_upsert" }>;
export type WorkStreamRemoveEvent = Extract<ServerEvent, { type: "work_stream_remove" }>;

export interface WorkStreamStreamState {
  snapshot: WorkStreamSnapshot | null;
  pagesRevision: number;
  latestAutoReopen: WorkStreamAutoReopenReason | null;
}

export const INITIAL_WORK_STREAM_STREAM_STATE: WorkStreamStreamState = {
  snapshot: null,
  pagesRevision: 0,
  latestAutoReopen: null,
};

function sortOpenSummaries(list: WorkStreamSummary[]): WorkStreamSummary[] {
  return [...list]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, WORK_STREAM_SNAPSHOT_OPEN_LIMIT);
}

function sortArchivedSummaries(list: WorkStreamSummary[]): WorkStreamSummary[] {
  return [...list]
    .sort((a, b) => {
      const timeDiff = (b.archivedAt ?? 0) - (a.archivedAt ?? 0);
      if (timeDiff !== 0) return timeDiff;
      return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
    })
    .slice(0, WORK_STREAM_SNAPSHOT_ARCHIVED_LIMIT);
}

/**
 * Replace the bounded reconnect window from a fresh SSE snapshot and invalidate cached pages.
 * Never carries an auto-reopen notice (reopen notices are live-only).
 */
export function applyWorkStreamSnapshot(
  prev: WorkStreamStreamState,
  snapshot: WorkStreamSnapshot | undefined,
): WorkStreamStreamState {
  return {
    snapshot: snapshot
      ? {
          open: sortOpenSummaries(snapshot.open),
          archived: sortArchivedSummaries(snapshot.archived),
          defaultCounts: snapshot.defaultCounts,
          totals: snapshot.totals,
          openCursor: snapshot.openCursor,
          archivedCursor: snapshot.archivedCursor,
          offPageNeedsYou: snapshot.offPageNeedsYou,
        }
      : null,
    pagesRevision: prev.pagesRevision + 1,
    latestAutoReopen: null,
  };
}

/**
 * Apply a `work_stream_remove` frame.
 * - `reason: "flag_disabled"` clears the entire projection in open windows.
 * - Otherwise removes the id from both bounded lists and updates envelope metadata/cursors.
 */
export function applyWorkStreamRemove(
  prev: WorkStreamStreamState,
  msg: WorkStreamRemoveEvent,
): WorkStreamStreamState {
  if (msg.reason === "flag_disabled") {
    return {
      snapshot: null,
      pagesRevision: prev.pagesRevision + 1,
      latestAutoReopen: null,
    };
  }
  const base = prev.snapshot ?? EMPTY_WORK_STREAM_SNAPSHOT;
  const open = base.open.filter((s) => s.id !== msg.id);
  const archived = base.archived.filter((s) => s.id !== msg.id);
  return {
    snapshot: {
      open,
      archived,
      defaultCounts: msg.defaultCounts ?? base.defaultCounts,
      totals: msg.totals ?? base.totals,
      openCursor: msg.openCursor !== undefined ? msg.openCursor : base.openCursor,
      archivedCursor: msg.archivedCursor !== undefined ? msg.archivedCursor : base.archivedCursor,
      offPageNeedsYou: msg.offPageNeedsYou ?? base.offPageNeedsYou,
    },
    pagesRevision: msg.invalidatePages ? prev.pagesRevision + 1 : prev.pagesRevision,
    latestAutoReopen: prev.latestAutoReopen,
  };
}

/**
 * Apply a `work_stream_upsert` frame:
 * - Removes any prior entry for `msg.stream.id` from both lists before inserting into its target
 *   status list, then enforces both snapshot caps (50 open / 20 archived) and canonical order.
 * - Updates Default counts, totals, cursors, and off-page attention.
 * - Bumps `pagesRevision` on membership/off-page invalidation so paged walks restart cleanly.
 * - Records one-time `autoReopen` notice when present.
 */
export function applyWorkStreamUpsert(
  prev: WorkStreamStreamState,
  msg: WorkStreamUpsertEvent,
): WorkStreamStreamState {
  const base = prev.snapshot ?? EMPTY_WORK_STREAM_SNAPSHOT;
  let open = base.open;
  let archived = base.archived;

  if (msg.stream) {
    const id = msg.stream.id;
    const openWithout = open.filter((s) => s.id !== id);
    const archivedWithout = archived.filter((s) => s.id !== id);
    if (msg.stream.status === "open") {
      open = sortOpenSummaries([...openWithout, msg.stream]);
      archived = archivedWithout;
    } else {
      open = openWithout;
      archived = sortArchivedSummaries([...archivedWithout, msg.stream]);
    }
  }

  return {
    snapshot: {
      open,
      archived,
      defaultCounts: msg.defaultCounts,
      totals: msg.totals,
      openCursor: msg.openCursor,
      archivedCursor: msg.archivedCursor,
      offPageNeedsYou: msg.offPageNeedsYou,
    },
    pagesRevision: msg.invalidatePages ? prev.pagesRevision + 1 : prev.pagesRevision,
    latestAutoReopen: msg.autoReopen ?? prev.latestAutoReopen,
  };
}
