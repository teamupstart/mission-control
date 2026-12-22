import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Edit3,
  Filter,
  Plus,
  RotateCcw,
  Trash2,
} from "lucide-react";
import {
  WORK_STREAM_OPEN_CAP,
  type WorkStreamDefaultCounts,
  type WorkStreamSummary,
  type WorkStreamTaskHistoryItem,
} from "@shared/work-stream.ts";
import { api } from "../../lib/api.ts";
import { repoLeaf } from "../../lib/format.ts";
import { Icon } from "../Icon.tsx";
import { Tooltip } from "../Tooltip.tsx";
import { WorkStreamDiamond, WorkStreamRing, workStreamAccentStyle } from "./palette.tsx";

export interface WorkStreamsPageProps {
  openStreams: readonly WorkStreamSummary[];
  archivedStreams: readonly WorkStreamSummary[];
  defaultCounts: WorkStreamDefaultCounts;
  totals: { open: number; archived: number };
  hasMoreOpen: boolean;
  hasMoreArchived: boolean;
  loadingMoreOpen: boolean;
  loadingMoreArchived: boolean;
  openLoadError?: string | null;
  archivedLoadError?: string | null;
  initialSection?: "completed";
  getTouchedRepos: (id: string) => readonly string[] | null;
  ensureStreamDetail: (id: string) => Promise<unknown>;
  onFilterStream: (streamId: string | "default") => void;
  onCreateNew: () => void;
  onEditStream: (stream: WorkStreamSummary) => void;
  onCompleteStream: (stream: WorkStreamSummary) => void;
  onDeleteStream: (stream: WorkStreamSummary) => void;
  onLoadMoreOpen: () => void;
  onLoadMoreArchived: () => void;
}

interface ArchivedHistoryState {
  loading: boolean;
  error: string | null;
  tasks: WorkStreamTaskHistoryItem[];
  nextCursor: string | null;
  total: number;
  loaded: boolean;
  /** Snapshot signature at load time so reopening and re-archiving invalidates stale history. */
  archivedAt: number | null;
  finishedSignature: string;
}

function archivedHistorySignature(stream: WorkStreamSummary | undefined): {
  archivedAt: number | null;
  finishedSignature: string;
} {
  if (!stream) return { archivedAt: null, finishedSignature: "" };
  return {
    archivedAt: stream.archivedAt,
    finishedSignature: `${stream.counts.done}:${stream.counts.failed}:${stream.counts.cancelled}`,
  };
}

function formatArchivedDate(ts: number | null): string {
  if (!ts) return "Archived";
  try {
    return `Archived ${new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
  } catch {
    return "Archived";
  }
}

function progressCounts(s: WorkStreamSummary) {
  const finished = s.counts.done + s.counts.failed + s.counts.cancelled;
  const total = finished + s.counts.active + s.counts.backlog + s.counts.hibernated;
  const pct = total > 0 ? Math.round((finished / total) * 100) : 0;
  return { finished, total, pct };
}

function completionBlockerTooltip(s: WorkStreamSummary): string | null {
  const parts: string[] = [];
  if (s.counts.active > 0) parts.push(`${s.counts.active} active`);
  if (s.counts.hibernated > 0) parts.push(`${s.counts.hibernated} hibernated`);
  if (parts.length === 0) return null;
  return `Cannot complete yet: ${parts.join(", ")}`;
}

/**
 * Views 14 Option D & 15 Option B (D29): single scrolling `#/work-streams` page with
 * Default summary, paged Open list, Jump to Completed, and collapsible Completed accordion rows
 * that fetch task history on demand via `GET /api/work-streams/:id/tasks`.
 */
export function WorkStreamsPage({
  openStreams,
  archivedStreams,
  defaultCounts,
  totals,
  hasMoreOpen,
  hasMoreArchived,
  loadingMoreOpen,
  loadingMoreArchived,
  openLoadError = null,
  archivedLoadError = null,
  initialSection,
  getTouchedRepos,
  ensureStreamDetail,
  onFilterStream,
  onCreateNew,
  onEditStream,
  onCompleteStream,
  onDeleteStream,
  onLoadMoreOpen,
  onLoadMoreArchived,
}: WorkStreamsPageProps) {
  const [completedOpen, setCompletedOpen] = useState(initialSection === "completed");
  const [expandedArchived, setExpandedArchived] = useState<Set<string>>(() => new Set());
  const [historyByStream, setHistoryByStream] = useState<Record<string, ArchivedHistoryState>>({});
  const historyByStreamRef = useRef(historyByStream);
  historyByStreamRef.current = historyByStream;
  const [reopeningId, setReopeningId] = useState<string | null>(null);
  const [reopenError, setReopenError] = useState<string | null>(null);
  const completedRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (initialSection === "completed") {
      setCompletedOpen(true);
      window.requestAnimationFrame(() => {
        completedRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    }
  }, [initialSection]);

  // Lazily fetch touched repositories for visible open streams.
  useEffect(() => {
    for (const stream of openStreams) {
      if (getTouchedRepos(stream.id) === null && stream.firstTaskAt !== null) {
        void ensureStreamDetail(stream.id);
      }
    }
  }, [openStreams, getTouchedRepos, ensureStreamDetail]);

  // Invalidate cached completed task history whenever a stream leaves archived state or
  // re-enters it with updated archive metadata / task counts, collapsing invalidated rows so
  // an expanded row never goes blank.
  useEffect(() => {
    const byArchivedId = new Map(archivedStreams.map((s) => [s.id, s]));
    const invalidatedIds = new Set<string>();
    for (const [id, entry] of Object.entries(historyByStreamRef.current)) {
      const current = byArchivedId.get(id);
      if (!current) {
        invalidatedIds.add(id);
        continue;
      }
      const sig = archivedHistorySignature(current);
      if (
        entry.loaded &&
        (entry.archivedAt !== sig.archivedAt || entry.finishedSignature !== sig.finishedSignature)
      ) {
        invalidatedIds.add(id);
      }
    }
    if (invalidatedIds.size > 0) {
      setHistoryByStream((prev) => {
        let changed = false;
        const next: Record<string, ArchivedHistoryState> = {};
        for (const [id, entry] of Object.entries(prev)) {
          if (invalidatedIds.has(id)) {
            changed = true;
            continue;
          }
          next[id] = entry;
        }
        return changed ? next : prev;
      });
    }
    setExpandedArchived((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (byArchivedId.has(id) && !invalidatedIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [archivedStreams]);

  const loadHistory = useCallback(
    async (streamId: string, cursor: string | null = null) => {
      const targetStream = archivedStreams.find((s) => s.id === streamId);
      const sig = archivedHistorySignature(targetStream);
      setHistoryByStream((prev) => ({
        ...prev,
        [streamId]: {
          loading: true,
          error: null,
          tasks: cursor ? (prev[streamId]?.tasks ?? []) : [],
          nextCursor: prev[streamId]?.nextCursor ?? null,
          total: prev[streamId]?.total ?? 0,
          loaded: prev[streamId]?.loaded ?? false,
          archivedAt: sig.archivedAt,
          finishedSignature: sig.finishedSignature,
        },
      }));
      const res = await api.listWorkStreamTasks(streamId, cursor);
      if (!res.ok) {
        setHistoryByStream((prev) => ({
          ...prev,
          [streamId]: {
            loading: false,
            error: res.error,
            tasks: prev[streamId]?.tasks ?? [],
            nextCursor: prev[streamId]?.nextCursor ?? null,
            total: prev[streamId]?.total ?? 0,
            loaded: prev[streamId]?.loaded ?? false,
            archivedAt: sig.archivedAt,
            finishedSignature: sig.finishedSignature,
          },
        }));
        return;
      }
      setHistoryByStream((prev) => ({
        ...prev,
        [streamId]: {
          loading: false,
          error: null,
          tasks: cursor
            ? [...(prev[streamId]?.tasks ?? []), ...res.page.tasks]
            : res.page.tasks,
          nextCursor: res.page.nextCursor,
          total: res.page.total,
          loaded: true,
          archivedAt: sig.archivedAt,
          finishedSignature: sig.finishedSignature,
        },
      }));
    },
    [archivedStreams],
  );

  const toggleArchivedRow = (streamId: string) => {
    setExpandedArchived((prev) => {
      const next = new Set(prev);
      if (next.has(streamId)) {
        next.delete(streamId);
      } else {
        next.add(streamId);
        if (!historyByStream[streamId]?.loaded && !historyByStream[streamId]?.loading) {
          void loadHistory(streamId, null);
        }
      }
      return next;
    });
  };

  const handleReopen = async (stream: WorkStreamSummary) => {
    if (reopeningId) return;
    setReopeningId(stream.id);
    setReopenError(null);
    const res = await api.reopenWorkStream(stream.id);
    setReopeningId(null);
    if (!res.ok) {
      setReopenError(res.error);
    } else {
      setExpandedArchived((prev) => {
        if (!prev.has(stream.id)) return prev;
        const next = new Set(prev);
        next.delete(stream.id);
        return next;
      });
      setHistoryByStream((prev) => {
        if (!(stream.id in prev)) return prev;
        const next = { ...prev };
        delete next[stream.id];
        return next;
      });
    }
  };

  const jumpToCompleted = () => {
    setCompletedOpen(true);
    window.requestAnimationFrame(() => {
      completedRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  };

  return (
    <main className="ws-page" aria-label="Work streams">
      <div className="ws-page-inner">
        <header className="ws-page-head">
          <div>
            <h1>Work streams</h1>
            <p className="ws-page-sub">
              Group related tasks and sessions across repositories without changing your Fleet
              layout.
            </p>
          </div>
          <div className="ws-page-head-actions">
            <Tooltip label="Jump to Completed work streams below">
              <button type="button" className="btn btn-ghost" onClick={jumpToCompleted}>
                Jump to Completed ({totals.archived})
                <Icon icon={ArrowDown} size="xs" />
              </button>
            </Tooltip>
            <Tooltip label="Create a new work stream">
              <button type="button" className="btn btn-primary" onClick={onCreateNew}>
                <Icon icon={Plus} size="sm" />
                New
              </button>
            </Tooltip>
          </div>
        </header>

        {/* Default summary row */}
        <section className="ws-default-card" aria-label="Default work stream">
          <div className="ws-default-main">
            <div className="ws-row-title-line">
              <WorkStreamRing size={9} />
              <span className="ws-row-name">Default</span>
              {defaultCounts.needsYou > 0 && (
                <span className="pill pill-att">{defaultCounts.needsYou} ask</span>
              )}
            </div>
            <div className="ws-row-sub">
              Tasks created without a named stream · {defaultCounts.active} active ·{" "}
              {defaultCounts.backlog} backlog · {defaultCounts.hibernated} hibernated ·{" "}
              {defaultCounts.done} done
            </div>
          </div>
          <Tooltip label="Filter Fleet to Default tasks">
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => onFilterStream("default")}
            >
              <Icon icon={Filter} size="xs" />
              Filter
            </button>
          </Tooltip>
        </section>

        {/* Open work streams */}
        <section className="ws-section" aria-label="Open work streams">
          <div className="ws-section-head">
            <h2>Open work streams</h2>
            <span className="ws-section-meta">
              {totals.open} of {WORK_STREAM_OPEN_CAP}
            </span>
          </div>

          {openStreams.length === 0 ? (
            <div className="ws-empty-card">
              <p>No open work streams yet. Create one to group tasks across repositories.</p>
              <Tooltip label="Create your first work stream">
                <button type="button" className="btn btn-primary btn-sm" onClick={onCreateNew}>
                  <Icon icon={Plus} size="xs" />
                  Create work stream
                </button>
              </Tooltip>
            </div>
          ) : (
            <div className="ws-list">
              {openStreams.map((stream) => {
                const { finished, total, pct } = progressCounts(stream);
                const blockerTip = completionBlockerTooltip(stream);
                const repos = getTouchedRepos(stream.id);
                return (
                  <article
                    key={stream.id}
                    className="ws-open-row"
                    style={workStreamAccentStyle(stream.color)}
                  >
                    <div className="ws-row-main">
                      <div className="ws-row-title-line">
                        <WorkStreamDiamond color={stream.color} size={8} />
                        <span className="ws-row-name">{stream.name}</span>
                        {stream.needsYou > 0 && (
                          <span className="pill pill-att">{stream.needsYou} ask</span>
                        )}
                      </div>
                      <div className="ws-row-sub">
                        <span>
                          {stream.counts.active} active · {stream.counts.backlog} backlog ·{" "}
                          {stream.counts.hibernated} hibernated · {stream.counts.done} done
                        </span>
                        {repos && repos.length > 0 && (
                          <span className="ws-repo-chips">
                            {repos.slice(0, 4).map((r) => (
                              <span key={r} className="ws-repo-chip">
                                {repoLeaf(r)}
                              </span>
                            ))}
                            {repos.length > 4 && (
                              <span className="ws-repo-chip">+{repos.length - 4}</span>
                            )}
                          </span>
                        )}
                      </div>
                      <div className="ws-progress-wrap">
                        <div className="ws-progress-bar" aria-hidden="true">
                          <div className="ws-progress-fill" style={{ width: `${pct}%` }} />
                        </div>
                        <span className="ws-progress-txt">
                          {finished} / {total} finished
                        </span>
                      </div>
                    </div>

                    <div className="ws-row-actions">
                      <Tooltip label={`Filter Fleet to ${stream.name}`}>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          onClick={() => onFilterStream(stream.id)}
                        >
                          <Icon icon={Filter} size="xs" />
                          Filter
                        </button>
                      </Tooltip>
                      <Tooltip label={`Edit ${stream.name}`}>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          onClick={() => onEditStream(stream)}
                        >
                          <Icon icon={Edit3} size="xs" />
                          Edit
                        </button>
                      </Tooltip>
                      <Tooltip
                        label={blockerTip ?? `Mark ${stream.name} complete`}
                      >
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          disabled={blockerTip !== null}
                          onClick={() => onCompleteStream(stream)}
                        >
                          <Icon icon={CheckCircle2} size="xs" />
                          Complete
                        </button>
                      </Tooltip>
                      <Tooltip label={`Delete ${stream.name}`}>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          aria-label={`Delete ${stream.name}`}
                          onClick={() => onDeleteStream(stream)}
                        >
                          <Icon icon={Trash2} size="xs" />
                        </button>
                      </Tooltip>
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          {(hasMoreOpen || openLoadError) && (
            <div className="ws-more-bar">
              {openLoadError && (
                <div className="alert-inline ws-load-err" role="alert">
                  <Icon icon={AlertTriangle} size="xs" />
                  <span>{openLoadError}</span>
                </div>
              )}
              {hasMoreOpen && (
                <Tooltip label="Load more open work streams">
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    disabled={loadingMoreOpen}
                    onClick={onLoadMoreOpen}
                  >
                    {loadingMoreOpen
                      ? "Loading…"
                      : openLoadError
                        ? "Retry loading open streams"
                        : `Load more open (${openStreams.length} of ${totals.open})`}
                  </button>
                </Tooltip>
              )}
            </div>
          )}
        </section>

        {/* Collapsible Completed work streams section (View 14 Option D & View 15 Option B) */}
        <section
          ref={completedRef}
          id="ws-completed-section"
          className="ws-section ws-completed-section"
          aria-label="Completed work streams"
        >
          <div className="ws-section-head">
            <Tooltip
              label={
                completedOpen
                  ? "Collapse Completed work streams"
                  : "Expand Completed work streams"
              }
            >
              <button
                type="button"
                className="ws-collapse-btn"
                aria-expanded={completedOpen}
                onClick={() => setCompletedOpen((prev) => !prev)}
              >
                <Icon icon={completedOpen ? ChevronDown : ChevronRight} size="sm" />
                <span>Completed work streams ({totals.archived})</span>
              </button>
            </Tooltip>
          </div>

          {reopenError && (
            <div className="alert-inline ws-reopen-err" role="alert">
              <Icon icon={AlertTriangle} size="sm" />
              <span>{reopenError}</span>
            </div>
          )}

          {completedOpen && (
            <>
              {archivedStreams.length === 0 ? (
                <div className="ws-empty-card">
                  <p>No completed work streams yet.</p>
                </div>
              ) : (
                <div className="ws-list">
                  {archivedStreams.map((stream) => {
                    const isExpanded = expandedArchived.has(stream.id);
                    const history = historyByStream[stream.id];
                    return (
                      <div key={stream.id} className="ws-arch-row">
                        <div className="ws-arch-head">
                          <Tooltip
                            label={
                              isExpanded
                                ? `Collapse task history for ${stream.name}`
                                : `Expand task history for ${stream.name}`
                            }
                          >
                            <button
                              type="button"
                              className="ws-arch-toggle"
                              aria-expanded={isExpanded}
                              onClick={() => toggleArchivedRow(stream.id)}
                            >
                              <Icon
                                icon={isExpanded ? ChevronDown : ChevronRight}
                                size="sm"
                              />
                              <WorkStreamRing size={8} color={stream.color} />
                              <span className="ws-row-name">{stream.name}</span>
                              <span className="ws-arch-date">
                                {formatArchivedDate(stream.archivedAt)}
                              </span>
                              <span className="ws-arch-pills">
                                {stream.counts.done > 0 && (
                                  <span className="ws-status-pill is-done">
                                    {stream.counts.done} done
                                  </span>
                                )}
                                {stream.counts.failed > 0 && (
                                  <span className="ws-status-pill is-failed">
                                    {stream.counts.failed} failed
                                  </span>
                                )}
                                {stream.counts.cancelled > 0 && (
                                  <span className="ws-status-pill">
                                    {stream.counts.cancelled} cancelled
                                  </span>
                                )}
                              </span>
                            </button>
                          </Tooltip>
                          <Tooltip label={`Reopen ${stream.name}`}>
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              disabled={reopeningId !== null}
                              onClick={() => void handleReopen(stream)}
                            >
                              <Icon icon={RotateCcw} size="xs" />
                              {reopeningId === stream.id ? "Reopening…" : "Reopen"}
                            </button>
                          </Tooltip>
                        </div>

                        {isExpanded && (
                          <div className="ws-arch-body">
                            {history?.loading && history.tasks.length === 0 && (
                              <div className="ws-arch-loading">Loading task history…</div>
                            )}
                            {history?.error && (
                              <div className="alert-inline" role="alert">
                                <Icon icon={AlertTriangle} size="xs" />
                                <span>{history.error}</span>
                              </div>
                            )}
                            {history?.loaded && history.tasks.length === 0 && (
                              <div className="ws-arch-empty">
                                No tasks recorded in this work stream.
                              </div>
                            )}
                            {history && history.tasks.length > 0 && (
                              <>
                                <ul className="ws-arch-task-list">
                                  {history.tasks.map((t) => (
                                    <li key={t.id} className="ws-arch-task">
                                      <span className="ws-arch-task-title">{t.title}</span>
                                      <span className="ws-arch-task-meta">
                                        {t.repositories.length > 0 && (
                                          <span className="ws-arch-task-repos">
                                            {t.repositories.map(repoLeaf).join(", ")}
                                          </span>
                                        )}
                                        <span className={`ws-status-pill is-${t.status}`}>
                                          {t.status}
                                        </span>
                                      </span>
                                    </li>
                                  ))}
                                </ul>
                                {history.nextCursor && (
                                  <div className="ws-arch-more">
                                    <Tooltip label="Load more tasks from this completed work stream">
                                      <button
                                        type="button"
                                        className="btn btn-xs btn-ghost"
                                        disabled={history.loading}
                                        onClick={() =>
                                          void loadHistory(stream.id, history.nextCursor)
                                        }
                                      >
                                        {history.loading
                                          ? "Loading…"
                                          : `Load more tasks (${history.tasks.length} of ${history.total})`}
                                      </button>
                                    </Tooltip>
                                  </div>
                                )}
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {(hasMoreArchived || archivedLoadError) && (
                <div className="ws-more-bar">
                  {archivedLoadError && (
                    <div className="alert-inline ws-load-err" role="alert">
                      <Icon icon={AlertTriangle} size="xs" />
                      <span>{archivedLoadError}</span>
                    </div>
                  )}
                  {hasMoreArchived && (
                    <Tooltip label="Load more completed work streams">
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        disabled={loadingMoreArchived}
                        onClick={onLoadMoreArchived}
                      >
                        {loadingMoreArchived
                          ? "Loading…"
                          : archivedLoadError
                            ? "Retry loading completed streams"
                            : `Load more completed (${archivedStreams.length} of ${totals.archived})`}
                      </button>
                    </Tooltip>
                  )}
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </main>
  );
}
