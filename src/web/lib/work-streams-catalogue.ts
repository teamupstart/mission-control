import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RestoringSession, Session, Task } from "@shared/types.ts";
import {
  EMPTY_WORK_STREAM_DEFAULT_COUNTS,
  isWorkStreamId,
  type WorkStreamColor,
  type WorkStreamDefaultCounts,
  type WorkStreamDetail,
  type WorkStreamSnapshot,
  type WorkStreamSummary,
} from "@shared/work-stream.ts";
import { api } from "./api.ts";

/**
 * Client-side Work streams catalogue, pagination, route-filter resolution, and fleet matching.
 *
 * The SSE reconnect snapshot carries a bounded window (50 open, 20 archived) plus totals and
 * cursors (`src/web/lib/work-stream-stream.ts`). This module overlays additional fetched pages
 * and on-demand stream detail probes (`GET /api/work-streams/:id`), invalidating stale page
 * walks whenever `pagesRevision` bumps.
 */

export const WORK_STREAM_DEFAULT_FILTER = "default" as const;

/** Active fleet filter: `"all"` (unfiltered), `"default"` (unassigned tasks), or a `ws_` id. */
export type WorkStreamFilter = "all" | typeof WORK_STREAM_DEFAULT_FILTER | string;

export type WorkStreamProbeEntry =
  | { kind: "loading" }
  | { kind: "found"; detail: WorkStreamDetail }
  | { kind: "not_found" }
  | { kind: "error"; error: string };

export type FleetWorkStreamResolution =
  | { kind: "all" }
  | { kind: "default" }
  | { kind: "stream"; stream: WorkStreamSummary; touchedRepos: readonly string[] | null }
  | { kind: "pending"; streamId: string; needsProbe: boolean; error?: string }
  | {
      kind: "fallback";
      reason: "archived";
      streamId: string;
      streamName: string;
      streamColor: WorkStreamColor;
    }
  | { kind: "fallback"; reason: "not_found"; streamId: string };

export function workStreamFilterFromRoute(
  streamParam: string | undefined,
  enabled: boolean,
): WorkStreamFilter {
  if (!enabled || !streamParam) return "all";
  const trimmed = streamParam.trim();
  if (!trimmed) return "all";
  return trimmed;
}

/** Merge bounded snapshot items with extra loaded pages, deduplicating by id. */
export function mergeWorkStreamPages(
  snapshotItems: readonly WorkStreamSummary[],
  extraPages: readonly WorkStreamSummary[],
): WorkStreamSummary[] {
  if (extraPages.length === 0) return [...snapshotItems];
  const seen = new Set(snapshotItems.map((s) => s.id));
  const merged = [...snapshotItems];
  for (const item of extraPages) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  return merged;
}

/**
 * Pure resolution of `#/fleet?stream=<param>` against the current snapshot, loaded pages, and
 * detail probes.
 *
 * Critical guarantees (Phase 2 plan Section 4 / View 20):
 * - While the first snapshot has not arrived, or an off-page valid `ws_` id is still loading,
 *   returns `pending` (never prematurely falls back).
 * - On transient fetch error (non-404), returns `pending` with `error` (never rewrites the URL
 *   to All streams on a network hiccup).
 * - Only falls back when a valid id is confirmed archived or 404 not found, or when the param
 *   is not `"default"` and not a valid `ws_` id.
 */
export function resolveFleetWorkStreamFilter(params: {
  streamParam: string | undefined;
  enabled: boolean;
  hasSnapshot: boolean;
  snapshot: WorkStreamSnapshot | null;
  openStreams: readonly WorkStreamSummary[];
  archivedStreams: readonly WorkStreamSummary[];
  probedDetails: ReadonlyMap<string, WorkStreamProbeEntry>;
}): FleetWorkStreamResolution {
  const { streamParam, enabled, hasSnapshot, snapshot, openStreams, archivedStreams, probedDetails } =
    params;
  if (!enabled) return { kind: "all" };
  const trimmed = streamParam?.trim() ?? "";
  if (!trimmed) return { kind: "all" };
  if (trimmed === WORK_STREAM_DEFAULT_FILTER) return { kind: "default" };
  if (!hasSnapshot || snapshot === null) {
    return { kind: "pending", streamId: trimmed, needsProbe: false };
  }

  const openMatch = openStreams.find((s) => s.id === trimmed);
  if (openMatch) {
    const probed = probedDetails.get(trimmed);
    const touchedRepos = probed?.kind === "found" ? probed.detail.touchedRepos : null;
    return { kind: "stream", stream: openMatch, touchedRepos };
  }

  const archivedMatch = archivedStreams.find((s) => s.id === trimmed);
  if (archivedMatch) {
    return {
      kind: "fallback",
      reason: "archived",
      streamId: archivedMatch.id,
      streamName: archivedMatch.name,
      streamColor: archivedMatch.color,
    };
  }

  if (!isWorkStreamId(trimmed)) {
    return { kind: "fallback", reason: "not_found", streamId: trimmed };
  }

  const probed = probedDetails.get(trimmed);
  if (!probed) {
    return { kind: "pending", streamId: trimmed, needsProbe: true };
  }
  if (probed.kind === "loading") {
    return { kind: "pending", streamId: trimmed, needsProbe: false };
  }
  if (probed.kind === "error") {
    return { kind: "pending", streamId: trimmed, needsProbe: false, error: probed.error };
  }
  if (probed.kind === "not_found") {
    return { kind: "fallback", reason: "not_found", streamId: trimmed };
  }
  const stream = probed.detail.stream;
  if (stream.status === "archived") {
    return {
      kind: "fallback",
      reason: "archived",
      streamId: stream.id,
      streamName: stream.name,
      streamColor: stream.color,
    };
  }
  return { kind: "stream", stream, touchedRepos: probed.detail.touchedRepos };
}

/**
 * Shared task/session membership predicate for the active Fleet work-stream filter.
 * Residents are always exempt (D10).
 */
export function taskMatchesWorkStreamFilter(
  task: Pick<Task, "workStreamId" | "kind"> | undefined,
  filter: WorkStreamFilter,
  isResident = false,
): boolean {
  if (filter === "all") return true;
  if (isResident || task?.kind === "resident") return true;
  if (filter === WORK_STREAM_DEFAULT_FILTER) {
    return !task || !task.workStreamId;
  }
  return task?.workStreamId === filter;
}

export function sessionMatchesWorkStreamFilter(
  session: Session,
  tasksById: ReadonlyMap<string, Task>,
  filter: WorkStreamFilter,
  isResident: boolean,
): boolean {
  if (filter === "all") return true;
  if (isResident) return true;
  const task = session.task ? (tasksById.get(session.task.id) ?? session.task) : undefined;
  return taskMatchesWorkStreamFilter(task, filter, isResident);
}

/**
 * Restoring placeholder filter rule (Phase 2 plan Section 4):
 * filter using known task membership when present; never infer membership from cwd.
 */
export function restoringMatchesWorkStreamFilter(
  restoring: RestoringSession,
  tasksById: ReadonlyMap<string, Task>,
  filter: WorkStreamFilter,
): boolean {
  if (filter === "all") return true;
  const task = restoring.taskId ? tasksById.get(restoring.taskId) : undefined;
  return taskMatchesWorkStreamFilter(task, filter, task?.kind === "resident");
}

/**
 * Collect valid work stream ids referenced by visible sessions or backlog/hibernated tasks
 * that are absent from the loaded catalogue and have not yet been probed, so off-page stream
 * card markers under All streams resolve via `ensureStreamDetail` instead of disappearing.
 */
export function missingWorkStreamMarkerIds(
  sessions: readonly Session[],
  tasksById: ReadonlyMap<string, Task>,
  extraTasks: readonly Pick<Task, "workStreamId">[],
  byId: ReadonlyMap<string, WorkStreamSummary>,
  probedDetails: ReadonlyMap<string, WorkStreamProbeEntry>,
): string[] {
  const missing = new Set<string>();
  const consider = (id: string | null | undefined): void => {
    if (!id || !isWorkStreamId(id) || byId.has(id) || probedDetails.has(id)) return;
    missing.add(id);
  };
  for (const session of sessions) {
    const task = session.task ? (tasksById.get(session.task.id) ?? session.task) : undefined;
    consider(task?.workStreamId);
  }
  for (const task of extraTasks) {
    consider(task.workStreamId);
  }
  return [...missing];
}

export interface WorkStreamsCatalogue {
  openStreams: WorkStreamSummary[];
  archivedStreams: WorkStreamSummary[];
  byId: ReadonlyMap<string, WorkStreamSummary>;
  defaultCounts: WorkStreamDefaultCounts;
  totals: { open: number; archived: number };
  offPageNeedsYou: number;
  hasMoreOpen: boolean;
  hasMoreArchived: boolean;
  loadingMoreOpen: boolean;
  loadingMoreArchived: boolean;
  openLoadError: string | null;
  archivedLoadError: string | null;
  probedDetails: ReadonlyMap<string, WorkStreamProbeEntry>;
  loadMoreOpen: () => Promise<WorkStreamSummary[] | null>;
  loadMoreArchived: () => Promise<WorkStreamSummary[] | null>;
  loadAllOpen: () => Promise<{ ok: true; streams: WorkStreamSummary[] } | { ok: false; error: string }>;
  loadAllArchived: () => Promise<{ ok: true; streams: WorkStreamSummary[] } | { ok: false; error: string }>;
  ensureStreamDetail: (id: string, opts?: { force?: boolean }) => Promise<WorkStreamDetail | null>;
  getTouchedRepos: (id: string) => readonly string[] | null;
}

export function useWorkStreamsCatalogue(
  enabled: boolean,
  snapshot: WorkStreamSnapshot | null,
  pagesRevision: number,
): WorkStreamsCatalogue {
  const [extraOpen, setExtraOpen] = useState<WorkStreamSummary[]>([]);
  const [extraArchived, setExtraArchived] = useState<WorkStreamSummary[]>([]);
  const [openCursor, setOpenCursor] = useState<string | null>(snapshot?.openCursor ?? null);
  const [archivedCursor, setArchivedCursor] = useState<string | null>(snapshot?.archivedCursor ?? null);
  const [loadingMoreOpen, setLoadingMoreOpen] = useState(false);
  const [loadingMoreArchived, setLoadingMoreArchived] = useState(false);
  const [openLoadError, setOpenLoadError] = useState<string | null>(null);
  const [archivedLoadError, setArchivedLoadError] = useState<string | null>(null);
  const [probedDetails, setProbedDetails] = useState<Map<string, WorkStreamProbeEntry>>(() => new Map());

  const generationRef = useRef(0);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const extraOpenRef = useRef(extraOpen);
  extraOpenRef.current = extraOpen;
  const extraArchivedRef = useRef(extraArchived);
  extraArchivedRef.current = extraArchived;
  const openCursorRef = useRef(openCursor);
  openCursorRef.current = openCursor;
  const archivedCursorRef = useRef(archivedCursor);
  archivedCursorRef.current = archivedCursor;
  const probedDetailsRef = useRef(probedDetails);
  probedDetailsRef.current = probedDetails;

  // Reset extra pages and cursors whenever the server invalidates pages or flag toggles off.
  useEffect(() => {
    generationRef.current += 1;
    setExtraOpen([]);
    setExtraArchived([]);
    setOpenCursor(enabled ? (snapshotRef.current?.openCursor ?? null) : null);
    setArchivedCursor(enabled ? (snapshotRef.current?.archivedCursor ?? null) : null);
    setLoadingMoreOpen(false);
    setLoadingMoreArchived(false);
    setOpenLoadError(null);
    setArchivedLoadError(null);
    setProbedDetails(new Map());
  }, [enabled, pagesRevision]);

  // Keep snapshot-driven cursors synchronized when no extra pages have been loaded yet.
  useEffect(() => {
    if (!enabled) return;
    if (extraOpenRef.current.length === 0) {
      setOpenCursor(snapshot?.openCursor ?? null);
    }
  }, [enabled, snapshot?.openCursor]);

  useEffect(() => {
    if (!enabled) return;
    if (extraArchived.length === 0) {
      setArchivedCursor(snapshot?.archivedCursor ?? null);
    }
  }, [enabled, snapshot?.archivedCursor, extraArchived.length]);

  const openStreams = useMemo(
    () => (enabled && snapshot ? mergeWorkStreamPages(snapshot.open, extraOpen) : []),
    [enabled, snapshot, extraOpen],
  );
  const archivedStreams = useMemo(
    () => (enabled && snapshot ? mergeWorkStreamPages(snapshot.archived, extraArchived) : []),
    [enabled, snapshot, extraArchived],
  );

  const byId = useMemo(() => {
    const map = new Map<string, WorkStreamSummary>();
    for (const s of openStreams) map.set(s.id, s);
    for (const s of archivedStreams) map.set(s.id, s);
    for (const entry of probedDetails.values()) {
      if (entry.kind === "found" && !map.has(entry.detail.stream.id)) {
        map.set(entry.detail.stream.id, entry.detail.stream);
      }
    }
    return map;
  }, [openStreams, archivedStreams, probedDetails]);

  const offPageNeedsYou = useMemo(() => {
    if (!enabled || !snapshot) return 0;
    if (extraOpen.length === 0) return snapshot.offPageNeedsYou;
    const loadedExtraNeedsYou = extraOpen.reduce((sum, s) => sum + s.needsYou, 0);
    return Math.max(0, snapshot.offPageNeedsYou - loadedExtraNeedsYou);
  }, [enabled, snapshot, extraOpen]);

  const loadMoreOpen = useCallback(async (): Promise<WorkStreamSummary[] | null> => {
    const cursor = openCursorRef.current;
    if (!enabled || !cursor) return null;
    const gen = generationRef.current;
    setLoadingMoreOpen(true);
    setOpenLoadError(null);
    const res = await api.listWorkStreams("open", cursor);
    if (generationRef.current !== gen) return null;
    setLoadingMoreOpen(false);
    if (!res.ok) {
      setOpenLoadError(res.error);
      return null;
    }
    setExtraOpen((prev) => mergeWorkStreamPages(prev, res.page.streams));
    setOpenCursor(res.page.nextCursor);
    return res.page.streams;
  }, [enabled]);

  const loadMoreArchived = useCallback(async (): Promise<WorkStreamSummary[] | null> => {
    const cursor = archivedCursorRef.current;
    if (!enabled || !cursor) return null;
    const gen = generationRef.current;
    setLoadingMoreArchived(true);
    setArchivedLoadError(null);
    const res = await api.listWorkStreams("archived", cursor);
    if (generationRef.current !== gen) return null;
    setLoadingMoreArchived(false);
    if (!res.ok) {
      setArchivedLoadError(res.error);
      return null;
    }
    setExtraArchived((prev) => mergeWorkStreamPages(prev, res.page.streams));
    setArchivedCursor(res.page.nextCursor);
    return res.page.streams;
  }, [enabled]);

  /**
   * Walk all remaining open stream pages so Voice Dispatch resolution and off-page attention
   * loaders have complete coverage beyond the 50-stream reconnect window.
   */
  const loadAllOpen = useCallback(async (): Promise<
    { ok: true; streams: WorkStreamSummary[] } | { ok: false; error: string }
  > => {
    if (!enabled) return { ok: true, streams: [] };
    const snap = snapshotRef.current;
    if (!snap) return { ok: false, error: "Work streams snapshot is not ready yet." };
    const gen = generationRef.current;
    let accumulated = mergeWorkStreamPages(snap.open, extraOpenRef.current);
    let cursor = openCursorRef.current;
    if (!cursor) return { ok: true, streams: accumulated };
    setLoadingMoreOpen(true);
    setOpenLoadError(null);
    const extraLoaded: WorkStreamSummary[] = [];
    while (cursor) {
      const res = await api.listWorkStreams("open", cursor);
      if (generationRef.current !== gen) {
        return { ok: false, error: "Work streams updated while loading; please retry." };
      }
      if (!res.ok) {
        setLoadingMoreOpen(false);
        setOpenLoadError(res.error);
        return { ok: false, error: res.error };
      }
      extraLoaded.push(...res.page.streams);
      accumulated = mergeWorkStreamPages(accumulated, res.page.streams);
      cursor = res.page.nextCursor;
    }
    setExtraOpen((prev) => mergeWorkStreamPages(prev, extraLoaded));
    setOpenCursor(null);
    setLoadingMoreOpen(false);
    return { ok: true, streams: accumulated };
  }, [enabled]);

  /**
   * Walk all remaining archived stream pages so Voice Dispatch can refuse exact archived-name
   * matches beyond the 20-stream archived reconnect window before partial open-stream matching.
   */
  const loadAllArchived = useCallback(async (): Promise<
    { ok: true; streams: WorkStreamSummary[] } | { ok: false; error: string }
  > => {
    if (!enabled) return { ok: true, streams: [] };
    const snap = snapshotRef.current;
    if (!snap) return { ok: false, error: "Work streams snapshot is not ready yet." };
    const gen = generationRef.current;
    let accumulated = mergeWorkStreamPages(snap.archived, extraArchivedRef.current);
    let cursor = archivedCursorRef.current;
    if (!cursor) return { ok: true, streams: accumulated };
    setLoadingMoreArchived(true);
    setArchivedLoadError(null);
    const extraLoaded: WorkStreamSummary[] = [];
    while (cursor) {
      const res = await api.listWorkStreams("archived", cursor);
      if (generationRef.current !== gen) {
        return { ok: false, error: "Work streams updated while loading; please retry." };
      }
      if (!res.ok) {
        setLoadingMoreArchived(false);
        setArchivedLoadError(res.error);
        return { ok: false, error: res.error };
      }
      extraLoaded.push(...res.page.streams);
      accumulated = mergeWorkStreamPages(accumulated, res.page.streams);
      cursor = res.page.nextCursor;
    }
    setExtraArchived((prev) => mergeWorkStreamPages(prev, extraLoaded));
    setArchivedCursor(null);
    setLoadingMoreArchived(false);
    return { ok: true, streams: accumulated };
  }, [enabled]);

  const ensureStreamDetail = useCallback(
    async (id: string, opts?: { force?: boolean }): Promise<WorkStreamDetail | null> => {
      if (!enabled || !isWorkStreamId(id)) return null;
      const existing = probedDetailsRef.current.get(id);
      // Do not automatically retry failed or not_found probes; callers must pass `{ force: true }`
      // for explicit user retries so persistent API errors never trigger a request loop.
      if (!opts?.force && existing) {
        return existing.kind === "found" ? existing.detail : null;
      }
      const gen = generationRef.current;
      setProbedDetails((prev) => {
        const next = new Map(prev);
        next.set(id, { kind: "loading" });
        return next;
      });
      const res = await api.getWorkStreamDetail(id);
      if (generationRef.current !== gen) return null;
      if (res.ok) {
        setProbedDetails((prev) => {
          const next = new Map(prev);
          next.set(id, { kind: "found", detail: res.detail });
          return next;
        });
        return res.detail;
      }
      setProbedDetails((prev) => {
        const next = new Map(prev);
        next.set(id, res.notFound ? { kind: "not_found" } : { kind: "error", error: res.error });
        return next;
      });
      return null;
    },
    [enabled],
  );

  const getTouchedRepos = useCallback(
    (id: string): readonly string[] | null => {
      const entry = probedDetails.get(id);
      return entry?.kind === "found" ? entry.detail.touchedRepos : null;
    },
    [probedDetails],
  );

  return {
    openStreams,
    archivedStreams,
    byId,
    defaultCounts: enabled && snapshot ? snapshot.defaultCounts : EMPTY_WORK_STREAM_DEFAULT_COUNTS,
    totals: enabled && snapshot ? snapshot.totals : { open: 0, archived: 0 },
    offPageNeedsYou,
    hasMoreOpen: enabled && openCursor !== null,
    hasMoreArchived: enabled && archivedCursor !== null,
    loadingMoreOpen,
    loadingMoreArchived,
    openLoadError,
    archivedLoadError,
    probedDetails,
    loadMoreOpen,
    loadMoreArchived,
    loadAllOpen,
    loadAllArchived,
    ensureStreamDetail,
    getTouchedRepos,
  };
}
