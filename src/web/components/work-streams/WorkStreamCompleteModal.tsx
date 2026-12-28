import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, RefreshCw, X } from "lucide-react";
import type {
  WorkStreamBacklogCompletionChoice,
  WorkStreamCancelFailure,
  WorkStreamDetail,
  WorkStreamSessionCloseFailure,
  WorkStreamSummary,
} from "@shared/work-stream.ts";
import { api } from "../../lib/api.ts";
import { Icon } from "../Icon.tsx";
import { OVERLAY_IDS, Overlay } from "../Overlay.tsx";
import { Tooltip } from "../Tooltip.tsx";
import { WorkStreamDiamond } from "./palette.tsx";

export interface WorkStreamCompleteModalProps {
  stream: WorkStreamSummary;
  onCompleted: (stream: WorkStreamSummary) => void;
  onClose: () => void;
}

/**
 * View 18 Option A: single-sheet Mark complete modal backed by `GET /api/work-streams/:id`.
 * - Backlog disposition radios start unselected whenever backlog tasks exist.
 * - Open sessions with finished tasks offer an opt-in Complete & close checkbox.
 * - Handles stale revision conflicts with inline Refresh state, and surfaces partial failures.
 */
export function WorkStreamCompleteModal({
  stream,
  onCompleted,
  onClose,
}: WorkStreamCompleteModalProps) {
  const [detail, setDetail] = useState<WorkStreamDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [backlogChoice, setBacklogChoice] = useState<WorkStreamBacklogCompletionChoice | null>(null);
  const [closeSessions, setCloseSessions] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [staleError, setStaleError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [partialCancelFailures, setPartialCancelFailures] = useState<WorkStreamCancelFailure[]>([]);
  const [sessionCloseWarnings, setSessionCloseWarnings] = useState<WorkStreamSessionCloseFailure[]>(
    [],
  );
  const [completedStream, setCompletedStream] = useState<WorkStreamSummary | null>(null);

  const loadDetail = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    setStaleError(null);
    setSubmitError(null);
    setPartialCancelFailures([]);
    const res = await api.getWorkStreamDetail(stream.id);
    setLoading(false);
    if (!res.ok) {
      setLoadError(res.error);
      return;
    }
    setDetail(res.detail);
    setBacklogChoice(null);
    setCloseSessions(false);
  }, [stream.id]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail]);

  const completion = detail?.completion ?? null;
  const readiness = completion?.readiness ?? null;
  const backlogCount = completion?.backlogTasks.length ?? 0;
  const openSessions = completion?.openSessions ?? [];

  const canSubmit =
    !loading &&
    !submitting &&
    completedStream === null &&
    completion !== null &&
    readiness?.ready === true &&
    (!readiness.needsBacklogChoice || backlogChoice !== null);

  const ctaLabel =
    backlogCount > 0 && backlogChoice === "move-to-default"
      ? `Move ${backlogCount} & mark complete`
      : backlogCount > 0 && backlogChoice === "cancel"
        ? `Cancel ${backlogCount} & mark complete`
        : "Mark complete";

  const handleSubmit = async () => {
    if (!completion || !canSubmit) return;
    setSubmitting(true);
    setStaleError(null);
    setSubmitError(null);
    setPartialCancelFailures([]);
    const res = await api.completeWorkStream(stream.id, {
      revision: completion.revision,
      ...(backlogCount > 0 && backlogChoice ? { backlog: backlogChoice } : {}),
      ...(openSessions.length > 0 ? { closeSessions } : {}),
    });
    setSubmitting(false);

    if (res.ok) {
      if (res.sessionCloseFailures.length > 0) {
        setCompletedStream(res.stream);
        setSessionCloseWarnings(res.sessionCloseFailures);
        return;
      }
      onCompleted(res.stream);
      return;
    }

    if (res.detail) {
      setDetail(res.detail);
      setBacklogChoice(null);
    }
    if (res.reason === "stale") {
      setStaleError(res.error);
    } else if (res.reason === "partial_cancel_failure") {
      setSubmitError(res.error);
      setPartialCancelFailures(res.failedCancellations ?? []);
    } else {
      setSubmitError(res.error);
    }
  };

  return (
    <Overlay
      id={OVERLAY_IDS.workStreamComplete}
      className="modal ws-complete-modal"
      role="dialog"
      ariaLabel={`Mark ${stream.name} complete`}
      ariaModal
      closable={!submitting}
      onClose={() => {
        if (completedStream) onCompleted(completedStream);
        else onClose();
      }}
    >
      <div className="modal-head">
        <h2 className="ws-modal-title-row">
          <WorkStreamDiamond color={stream.color} size={9} />
          <span>Mark “{stream.name}” complete</span>
        </h2>
        <Tooltip label="Close without completing (Escape)">
          <button
            type="button"
            className="icon-btn"
            aria-label="Close"
            disabled={submitting}
            onClick={() => {
              if (completedStream) onCompleted(completedStream);
              else onClose();
            }}
          >
            <Icon icon={X} size="md" />
          </button>
        </Tooltip>
      </div>

      <div className="modal-body ws-complete-body">
        {loading && <div className="ws-complete-loading">Checking live stream state…</div>}

        {!loading && loadError && (
          <div className="alert-inline" role="alert">
            <Icon icon={AlertTriangle} size="sm" />
            <span>{loadError}</span>
          </div>
        )}

        {completedStream && sessionCloseWarnings.length > 0 && (
          <div className="warn-inline" role="status">
            <Icon icon={AlertTriangle} size="sm" />
            <div>
              <strong>{completedStream.name} was marked complete</strong>, but{" "}
              {sessionCloseWarnings.length}{" "}
              {sessionCloseWarnings.length === 1 ? "session" : "sessions"} could not be closed:
              <ul className="ws-complete-list">
                {sessionCloseWarnings.map((f) => (
                  <li key={f.sessionId}>
                    <code>{f.sessionId}</code>: {f.error}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        )}

        {!loading && !loadError && completion && readiness && completedStream === null && (
          <>
            {!readiness.ready ? (
              <div className="ws-complete-blocked">
                <div className="alert-inline" role="alert">
                  <Icon icon={AlertTriangle} size="sm" />
                  <span>Cannot complete yet: {readiness.reason}.</span>
                </div>
                <ul className="ws-complete-list">
                  {completion.blockers.map((b) => (
                    <li key={b.taskId} className="ws-complete-row">
                      <span className="ws-complete-row-title">{b.title}</span>
                      <span className="ws-status-pill">{b.status}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <>
                {backlogCount === 0 && openSessions.length === 0 && (
                  <p className="ws-modal-lead">
                    All tasks in <strong>{stream.name}</strong> are finished. Marking it complete
                    moves it to Completed work streams while keeping its task history searchable.
                  </p>
                )}

                {backlogCount > 0 && (
                  <div className="ws-complete-section">
                    <div className="ws-complete-sec-title">
                      Backlog tasks ({backlogCount})
                    </div>
                    <p className="ws-complete-sec-desc">
                      Choose what should happen to the queued backlog{" "}
                      {backlogCount === 1 ? "task" : "tasks"} in this stream before archiving:
                    </p>
                    <div
                      className="ws-radio-cards"
                      role="radiogroup"
                      aria-label="Backlog tasks disposition"
                    >
                      <label
                        htmlFor="ws-complete-move"
                        className={`ws-radio-card${backlogChoice === "move-to-default" ? " is-selected" : ""}`}
                        aria-label={`Move ${backlogCount} ${backlogCount === 1 ? "task" : "tasks"} to Default`}
                      >
                        <Tooltip label="Move remaining backlog tasks to Default before completing">
                          <input
                            id="ws-complete-move"
                            type="radio"
                            name="ws-backlog-choice"
                            value="move-to-default"
                            checked={backlogChoice === "move-to-default"}
                            disabled={submitting}
                            onChange={() => setBacklogChoice("move-to-default")}
                          />
                        </Tooltip>
                        <span className="ws-radio-copy">
                          <span className="ws-radio-title">
                            Move {backlogCount} {backlogCount === 1 ? "task" : "tasks"} to Default
                          </span>
                          <span className="ws-radio-sub">
                            Keeps them queued under Default without losing their order.
                          </span>
                        </span>
                      </label>

                      <label
                        htmlFor="ws-complete-cancel"
                        className={`ws-radio-card${backlogChoice === "cancel" ? " is-selected" : ""}`}
                        aria-label={`Cancel ${backlogCount} backlog ${backlogCount === 1 ? "task" : "tasks"}`}
                      >
                        <Tooltip label="Cancel remaining backlog tasks before completing">
                          <input
                            id="ws-complete-cancel"
                            type="radio"
                            name="ws-backlog-choice"
                            value="cancel"
                            checked={backlogChoice === "cancel"}
                            disabled={submitting}
                            onChange={() => setBacklogChoice("cancel")}
                          />
                        </Tooltip>
                        <span className="ws-radio-copy">
                          <span className="ws-radio-title">
                            Cancel {backlogCount} backlog {backlogCount === 1 ? "task" : "tasks"}
                          </span>
                          <span className="ws-radio-sub">
                            Cancels each queued task and retains it in this stream’s history.
                          </span>
                        </span>
                      </label>
                    </div>
                  </div>
                )}

                {openSessions.length > 0 && (
                  <div className="ws-complete-section">
                    <div className="ws-complete-sec-title">
                      Open sessions with finished tasks ({openSessions.length})
                    </div>
                    <label
                      htmlFor="ws-complete-close-sessions"
                      className="ws-checkbox-card"
                      aria-label={`Close ${openSessions.length} open ${openSessions.length === 1 ? "session" : "sessions"} (Complete & close)`}
                    >
                      <Tooltip label="Optionally close open sessions whose tasks have already finished">
                        <input
                          id="ws-complete-close-sessions"
                          type="checkbox"
                          checked={closeSessions}
                          disabled={submitting}
                          onChange={(e) => setCloseSessions(e.target.checked)}
                        />
                      </Tooltip>
                      <span className="ws-radio-copy">
                        <span className="ws-radio-title">
                          Close {openSessions.length} open{" "}
                          {openSessions.length === 1 ? "session" : "sessions"} (Complete &amp;
                          close)
                        </span>
                        <span className="ws-radio-sub">
                          Declining leaves {openSessions.length === 1 ? "it" : "them"} under All.
                        </span>
                      </span>
                    </label>
                    <ul className="ws-complete-list">
                      {openSessions.map((s) => (
                        <li key={s.sessionId} className="ws-complete-row">
                          <span className="ws-complete-row-title">{s.name}</span>
                          <span className="ws-status-pill">{s.taskStatus}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </>
            )}

            {staleError && (
              <div className="alert-inline ws-stale-banner" role="alert">
                <Icon icon={AlertTriangle} size="sm" />
                <span>{staleError}</span>
                <Tooltip label="Reload current work stream state">
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={() => void loadDetail()}
                  >
                    <Icon icon={RefreshCw} size="xs" />
                    Refresh state
                  </button>
                </Tooltip>
              </div>
            )}

            {submitError && (
              <div className="warn-inline" role="alert">
                <Icon icon={AlertTriangle} size="sm" />
                <div>
                  <span>{submitError}</span>
                  {partialCancelFailures.length > 0 && (
                    <ul className="ws-complete-list">
                      {partialCancelFailures.map((f) => (
                        <li key={f.taskId}>
                          {f.title}: {f.error}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </div>

      <div className="modal-foot">
        {completedStream ? (
          <Tooltip label="Done">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => onCompleted(completedStream)}
            >
              <Icon icon={CheckCircle2} size="xs" />
              Done
            </button>
          </Tooltip>
        ) : (
          <>
            {readiness && !readiness.ready && (
              <Tooltip label="Re-check whether blockers have finished">
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={loading}
                  onClick={() => void loadDetail()}
                >
                  <Icon icon={RefreshCw} size="xs" />
                  Refresh state
                </button>
              </Tooltip>
            )}
            <Tooltip label="Close without completing">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={submitting}
                onClick={onClose}
              >
                Cancel
              </button>
            </Tooltip>
            <Tooltip label="Mark this work stream complete">
              <button
                type="button"
                className="btn btn-primary"
                disabled={!canSubmit}
                onClick={() => void handleSubmit()}
              >
                {submitting ? "Completing…" : ctaLabel}
              </button>
            </Tooltip>
          </>
        )}
      </div>
    </Overlay>
  );
}
