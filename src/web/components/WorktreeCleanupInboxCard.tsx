import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  canSelectCleanupCase, isInboxCleanableTaskStatus,
  type WorktreeCleanupAttentionState,
  type WorktreeCleanupIssue,
} from "@shared/worktree-automatic-cleanup.ts";
import { askInboxWorktreeQuestion, cleanupInboxWorktrees } from "../lib/api.ts";
import { formatBytes, relativeTime } from "../lib/format.ts";
import { CleanupResults } from "./CleanupResults.tsx";
import { CleanupDetails } from "./CleanupCases.tsx";
import { InboxHead } from "./InboxHead.tsx";
import { Markdown } from "./Markdown.tsx";
import { Tooltip } from "./Tooltip.tsx";

export type WorktreeRowTone = "completed" | "risky" | "active" | "unowned";

export interface WorktreeStatusBadge {
  label: string;
  tone: "completed" | "failed" | "cancelled" | "active" | "unowned" | "danger";
}

export function isIssueCleanable(issue: WorktreeCleanupIssue): boolean {
  if (!issue.cleanable) return false;
  if (issue.ownership.kind === "task") {
    return isInboxCleanableTaskStatus(issue.ownership.taskStatus);
  }
  return true;
}

function selectable(issue: WorktreeCleanupIssue): boolean {
  return issue.recovery ? canSelectCleanupCase(issue.recovery) : isIssueCleanable(issue);
}

export function initialWorktreeSelection(state: WorktreeCleanupAttentionState): Set<string> {
  const cleanableIds = new Set(state.issues.filter(selectable).map((issue) => issue.id));
  if (state.savedSelectedIds !== null) {
    return new Set(state.savedSelectedIds.filter((id) => cleanableIds.has(id)));
  }
  return new Set(
    state.issues
      .filter((issue) => isIssueCleanable(issue) && issue.defaultSelected)
      .map((issue) => issue.id),
  );
}

/**
 * Reconcile checkbox selections across live SSE updates and Q&A resurfaces:
 * - When `resurfaceRevision` advances after a Q&A inquiry and `savedSelectedIds` is present,
 *   restore the saved selection intersected with still-cleanable issues.
 * - Otherwise preserve manual operator toggles for surviving cleanable issues, drop removed or
 *   no-longer-cleanable IDs, and pre-check newly arriving completed-task issues.
 */
export function reconcileWorktreeSelection(
  previous: ReadonlySet<string>,
  previousKnownIds: ReadonlySet<string>,
  previousResurfaceRevision: number,
  nextState: WorktreeCleanupAttentionState,
): Set<string> {
  const cleanableIds = new Set(nextState.issues.filter(selectable).map((issue) => issue.id));
  if (nextState.resurfaceRevision !== previousResurfaceRevision && nextState.savedSelectedIds !== null) {
    return new Set(nextState.savedSelectedIds.filter((id) => cleanableIds.has(id)));
  }
  const next = new Set<string>();
  for (const id of previous) {
    if (cleanableIds.has(id)) next.add(id);
  }
  for (const issue of nextState.issues) {
    if (!previousKnownIds.has(issue.id) && isIssueCleanable(issue) && issue.defaultSelected) {
      next.add(issue.id);
    }
  }
  return next;
}

export function issueRowTone(issue: WorktreeCleanupIssue): WorktreeRowTone {
  if (!selectable(issue)) return "active";
  if (issue.ownership.kind === "task" && issue.ownership.completed) return "completed";
  if (
    issue.targetKind === "unknown-repository"
    || issue.targetKind === "holding-entry"
    || (issue.ownership.kind === "task" && !issue.ownership.completed)
  ) {
    return "risky";
  }
  return "unowned";
}

export function issueStatusBadge(issue: WorktreeCleanupIssue): WorktreeStatusBadge {
  if (issue.ownership.kind === "task") {
    switch (issue.ownership.taskStatus) {
      case "done":
        return { label: "Completed", tone: "completed" };
      case "failed":
        return { label: "Failed", tone: "failed" };
      case "cancelled":
        return { label: "Cancelled", tone: "cancelled" };
      case "running":
        return { label: "Active · Running", tone: "active" };
      case "dispatching":
        return { label: "Active · Dispatching", tone: "active" };
      case "hibernated":
        return { label: "Hibernated", tone: "active" };
      case "backlog":
        return { label: "Backlog", tone: "active" };
    }
  }
  if (issue.ownership.kind === "deleted-task") {
    return { label: "Deleted task", tone: "unowned" };
  }
  switch (issue.targetKind) {
    case "registered-leftover":
      return { label: "Unowned · Registered", tone: "unowned" };
    case "unknown-repository":
      return { label: "Unknown repo", tone: "danger" };
    case "holding-entry":
      return { label: "Holding error", tone: "danger" };
    case "pool-slot":
      return { label: "Quarantined slot", tone: "unowned" };
    default:
      return { label: "Unowned · Leftover", tone: "unowned" };
  }
}

function inlineRiskCallout(issue: WorktreeCleanupIssue): string | null {
  if (issue.targetKind === "unknown-repository") {
    return "Unknown repository folder: removing it deletes this directory from disk permanently.";
  }
  if (issue.targetKind === "holding-entry") {
    return "Stuck holding-area entry: force-purging permanently deletes its remaining held files.";
  }
  if (issue.ownership.kind === "task" && issue.ownership.terminal && !issue.ownership.completed) {
    return "Incomplete task: local changes or unpushed commits may contain unfinished work.";
  }
  return null;
}

function detailsSummaryLabel(issue: WorktreeCleanupIssue): string {
  const parts: string[] = [];
  if (issue.blockingFilesTotal > 0) {
    parts.push(`${issue.blockingFilesTotal} ${issue.blockingFilesTotal === 1 ? "file" : "files"}`);
  }
  if (issue.unpushedCommitsTotal > 0) {
    parts.push(`${issue.unpushedCommitsTotal} unpushed ${issue.unpushedCommitsTotal === 1 ? "commit" : "commits"}`);
  }
  return parts.length > 0 ? `Details (${parts.join(", ")})` : "Worktree path & details";
}

function prStateLabel(state: "open" | "merged" | "closed" | null): string {
  if (state === "merged") return "Merged";
  if (state === "closed") return "Closed";
  return "Open";
}

interface CleanupFeedback {
  cleanedCount: number;
  failed: Array<{ id: string; label: string; error: string }>;
  error: string | null;
}

export interface WorktreeCleanupInboxCardProps {
  state: WorktreeCleanupAttentionState;
  onDismissCases?: (ids: string[]) => void;
  dismissButton?: ReactNode;
  onOpenSession?: (sessionId: string) => void;
  onOpenWorktreeSettings?: () => void;
  /** Initial question text (for render tests; defaults to empty). */
  initialQuestion?: string;
  /** Clock override for deterministic relative times in tests. */
  now?: number;
}

let persistedSelection: {
  selected: ReadonlySet<string>;
  knownIds: ReadonlySet<string>;
  resurfaceRevision: number;
} | null = null;

export function WorktreeCleanupInboxCard({
  state,
  onDismissCases,
  dismissButton,
  onOpenSession,
  onOpenWorktreeSettings,
  initialQuestion = "",
  now = Date.now(),
}: WorktreeCleanupInboxCardProps): React.JSX.Element {
  const inspect = state.capability === "inspect";
  const baseId = useId();
  const questionInputId = `${baseId}-question`;
  const askButtonId = `${baseId}-ask-submit`;

  const [selected, setSelected] = useState<ReadonlySet<string>>(() =>
    persistedSelection
      ? reconcileWorktreeSelection(
          persistedSelection.selected,
          persistedSelection.knownIds,
          persistedSelection.resurfaceRevision,
          state,
        )
      : initialWorktreeSelection(state),
  );
  const knownIdsRef = useRef<ReadonlySet<string>>(new Set(state.issues.map((issue) => issue.id)));
  const resurfaceRef = useRef<number>(state.resurfaceRevision);

  useEffect(() => {
    const previousKnownIds = knownIdsRef.current;
    const previousResurfaceRevision = resurfaceRef.current;
    const nextKnownIds = new Set(state.issues.map((issue) => issue.id));
    knownIdsRef.current = nextKnownIds;
    resurfaceRef.current = state.resurfaceRevision;
    setSelected((prev) =>
      reconcileWorktreeSelection(prev, previousKnownIds, previousResurfaceRevision, state),
    );
  }, [state]);

  useEffect(() => {
    persistedSelection = {
      selected: new Set(selected),
      knownIds: new Set(state.issues.map((issue) => issue.id)),
      resurfaceRevision: state.resurfaceRevision,
    };
  }, [selected, state]);

  const [question, setQuestion] = useState(initialQuestion);
  const [busy, setBusy] = useState<"cleaning" | "asking" | null>(null);
  const [cleaningMode, setCleaningMode] = useState<"selected" | "all" | null>(null);
  const [cleaningCount, setCleaningCount] = useState(0);
  const [feedback, setFeedback] = useState<CleanupFeedback | null>(null);

  const cleanableIssues = useMemo(() => state.issues.filter(selectable), [state.issues]);
  const cleanableIds = useMemo(() => cleanableIssues.map((issue) => issue.id), [cleanableIssues]);
  const completedIds = useMemo(
    () => cleanableIssues
      .filter((issue) => issue.ownership.kind === "task" && issue.ownership.completed)
      .map((issue) => issue.id),
    [cleanableIssues],
  );
  const selectedCleanableIds = useMemo(
    () => cleanableIds.filter((id) => selected.has(id)),
    [cleanableIds, selected],
  );

  const activeCount = state.issues.length - cleanableIssues.length;
  const hasUnknownRepo = state.issues.some((issue) => issue.targetKind === "unknown-repository");
  const knownCleanableBytes = cleanableIssues.filter((issue) => issue.diskBytes !== null);
  const totalCleanableBytes = knownCleanableBytes.reduce((sum, issue) => sum + (issue.diskBytes ?? 0), 0);

  const canAsk = question.trim().length > 0 && busy === null && state.issues.length > 0;
  const latestQa = state.qaHistory.at(-1) ?? null;
  const priorQa = state.qaHistory.length > 1 ? state.qaHistory.slice(0, -1).reverse() : [];

  const toggleIssue = (id: string, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const runCleanup = async (ids: readonly string[], mode: "selected" | "all") => {
    if (inspect || ids.length === 0 || busy !== null) return;
    setBusy("cleaning");
    setCleaningMode(mode);
    setCleaningCount(ids.length);
    setFeedback(null);
    try {
      const res = await cleanupInboxWorktrees(ids);
      if (!res.ok) {
        setFeedback({ cleanedCount: 0, failed: [], error: res.error || "Could not clean up those worktrees." });
        return;
      }
      if (res.failed.length > 0) {
        setFeedback({
          cleanedCount: res.cleaned.length,
          failed: res.failed.map((entry) => ({ id: entry.id, label: entry.label, error: entry.error })),
          error: null,
        });
      } else {
        setFeedback(null);
      }
    } catch (error) {
      setFeedback({
        cleanedCount: 0,
        failed: [],
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusy(null);
      setCleaningMode(null);
      setCleaningCount(0);
    }
  };

  const submitQuestion = async () => {
    const trimmed = question.trim();
    if (!trimmed || busy !== null || state.issues.length === 0) return;
    setBusy("asking");
    setFeedback(null);
    try {
      const res = await askInboxWorktreeQuestion({
        question: trimmed,
        itemIds: state.issues.map((issue) => issue.id),
        selectedIds: selectedCleanableIds,
      });
      if (!res.ok) {
        setFeedback({ cleanedCount: 0, failed: [], error: res.error || "Could not start the worktree inspection." });
        return;
      }
      setQuestion("");
    } catch (error) {
      setFeedback({
        cleanedCount: 0,
        failed: [],
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="inbox-item inbox-worktree-cleanup" aria-label="Worktree cleanup">
      <InboxHead
        subject={{ name: "Worktree cleanup", colorId: null, glyph: "⑂" }}
        facts={[
          "Mission Control",
          state.lastSweepAt ? `Last sweep ${relativeTime(state.lastSweepAt, now)}` : null,
          latestQa ? (
            <span key="updated" className="wt-inbox-updated-badge">
              Updated with your requested detail
            </span>
          ) : null,
        ]}
        actions={dismissButton}
      />

      {latestQa && (
        <section className="wt-inbox-qa-banner" aria-label="Requested worktree detail">
          <div className="wt-inbox-qa-head">
            <strong>Requested detail</strong>
            <span className="wt-inbox-qa-meta">
              {relativeTime(latestQa.answeredAt, now)}
              {latestQa.inspectedIds.length > 0
                ? ` · Inspected ${latestQa.inspectedIds.length} ${latestQa.inspectedIds.length === 1 ? "worktree" : "worktrees"} read-only`
                : " · Read-only inspection"}
            </span>
            {latestQa.fallbackReason && (
              <Tooltip label={latestQa.fallbackReason}>
                <span className="wt-inbox-qa-fallback">Deterministic Git/FS fallback</span>
              </Tooltip>
            )}
          </div>
          <p className="wt-inbox-qa-question">
            <span className="dim">You asked: </span>
            {latestQa.question}
          </p>
          <div className="wt-inbox-qa-answer">
            <Markdown>{latestQa.answerMarkdown}</Markdown>
          </div>
          {priorQa.length > 0 && (
            <details className="wt-inbox-qa-prior">
              <Tooltip label="Show or hide earlier questions and answers for this cleanup card">
                <summary>
                  Previous {priorQa.length === 1 ? "question" : `questions (${priorQa.length})`}
                </summary>
              </Tooltip>
              <div className="wt-inbox-qa-prior-list">
                {priorQa.map((exchange) => (
                  <div key={exchange.id} className="wt-inbox-qa-prior-item">
                    <p className="wt-inbox-qa-question">
                      <span className="dim">{relativeTime(exchange.answeredAt, now)} · You asked: </span>
                      {exchange.question}
                    </p>
                    <div className="wt-inbox-qa-answer">
                      <Markdown>{exchange.answerMarkdown}</Markdown>
                    </div>
                  </div>
                ))}
              </div>
            </details>
          )}
        </section>
      )}

      {inspect && <CleanupResults state={state} selected={selectedCleanableIds} available={cleanableIds}
        busy={busy !== null} setBusy={checking => setBusy(checking ? "cleaning" : null)} />}
      {inspect ? <div className="wt-inbox-toolbar">
        <Tooltip label="Hide the selected cases from Inbox and keep their files">
          <button className="btn" type="button" disabled={busy !== null || !selectedCleanableIds.length}
            onClick={() => onDismissCases?.(selectedCleanableIds)}>Dismiss selected ({selectedCleanableIds.length})</button>
        </Tooltip>
        <span className="dim">Checking or dismissing keeps files and records.</span>
        {(state.visibleCases ?? 0) > state.issues.length && <span>Showing {state.issues.length} of {state.visibleCases}. See all cases in Worktrees.</span>}
      </div> : <div className="wt-inbox-toolbar">
        <div className="wt-inbox-quick-select" role="group" aria-label="Quick select worktrees">
          <span className="dim wt-inbox-quick-label">Select:</span>
          <Tooltip label="Select only completed tasks for cleanup">
            <button
              type="button"
              className="btn btn-ghost wt-inbox-quick-btn"
              disabled={busy !== null || completedIds.length === 0}
              onClick={() => setSelected(new Set(completedIds))}
            >
              Completed ({completedIds.length})
            </button>
          </Tooltip>
          <Tooltip label="Select every removable worktree listed below">
            <button
              type="button"
              className="btn btn-ghost wt-inbox-quick-btn"
              disabled={busy !== null || cleanableIds.length === 0}
              onClick={() => setSelected(new Set(cleanableIds))}
            >
              All removable ({cleanableIds.length})
            </button>
          </Tooltip>
          <Tooltip label="Clear all worktree selections">
            <button
              type="button"
              className="btn btn-ghost wt-inbox-quick-btn"
              disabled={busy !== null || selectedCleanableIds.length === 0}
              onClick={() => setSelected(new Set())}
            >
              None
            </button>
          </Tooltip>
        </div>
        <div className="wt-inbox-toolbar-stats">
          <span>
            {selectedCleanableIds.length} of {cleanableIds.length} removable selected
          </span>
          {knownCleanableBytes.length > 0 && (
            <span> · {formatBytes(totalCleanableBytes)} reclaimable</span>
          )}
        </div>
      </div>}

      <div className={inspect ? "wt-inbox-table-wrap wt-inspect" : "wt-inbox-table-wrap"}>
        <table className="wt-inbox-table" aria-label="Flagged worktrees">
          <thead>
            <tr>
              <th scope="col" className="wt-inbox-col-sel">Sel</th>
              <th scope="col">Task / Worktree</th>
              <th scope="col">Task Status</th>
              <th scope="col">Why Automatic Cleanup Skipped</th>
              <th scope="col" className="wt-inbox-col-size">Size</th>
            </tr>
          </thead>
          <tbody>
            {state.issues.map((issue) => {
              const cleanable = selectable(issue);
              const checked = cleanable && selected.has(issue.id);
              const tone = issueRowTone(issue);
              const status = issueStatusBadge(issue);
              const riskNote = inspect ? null : inlineRiskCallout(issue);
              const metaParts = [
                issue.repoName,
                issue.branch,
                issue.slotOrdinal !== null ? `slot #${issue.slotOrdinal}` : null,
                issue.checkoutCount > 1 ? `${issue.checkoutCount} checkouts` : null,
              ].filter((part): part is string => Boolean(part));
              const taskOwnership = issue.ownership.kind === "task" ? issue.ownership : null;

              return (
                <tr key={issue.id} className={`wt-inbox-row is-${tone}${checked ? " is-selected" : ""}`}>
                  <td className="wt-inbox-col-sel">
                    <Tooltip
                      label={
                        cleanable
                          ? inspect ? `Select ${issue.label} for inspection or dismissal` : `Select ${issue.label} for permanent cleanup`
                          : `${status.label} tasks cannot be cleaned up from the inbox`
                      }
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!cleanable || busy !== null}
                        aria-label={
                          cleanable
                            ? inspect ? `Select ${issue.label} for inspection or dismissal` : `Select ${issue.label} for cleanup`
                            : `Cannot select ${issue.label} (${status.label})`
                        }
                        onChange={(event) => toggleIssue(issue.id, event.target.checked)}
                      />
                    </Tooltip>
                  </td>
                  <td className="wt-inbox-col-worktree">
                    <div className="wt-inbox-label">{issue.label}</div>
                    {metaParts.length > 0 && (
                      <div className="wt-inbox-meta">{metaParts.join(" · ")}</div>
                    )}
                    {inspect && <Tooltip label="Hide only this case from Inbox and keep its files">
                      <button type="button" className="wt-inbox-inline-link" disabled={busy !== null}
                        aria-label={`Dismiss ${issue.label}`} onClick={() => onDismissCases?.([issue.id])}>Dismiss</button>
                    </Tooltip>}
                    {(!cleanable || (inspect && taskOwnership?.sessionId)) && (
                      <div className="wt-inbox-row-actions">
                        {taskOwnership?.sessionId && onOpenSession ? (
                          <Tooltip label="Open this active task's session">
                            <button
                              type="button"
                              className="wt-inbox-inline-link"
                              onClick={() => onOpenSession(taskOwnership.sessionId!)}
                            >
                              Open session
                            </button>
                          </Tooltip>
                        ) : onOpenWorktreeSettings ? (
                          <Tooltip label="Open Settings > Worktrees to inspect this worktree">
                            <button
                              type="button"
                              className="wt-inbox-inline-link"
                              onClick={onOpenWorktreeSettings}
                            >
                              Settings &gt; Worktrees
                            </button>
                          </Tooltip>
                        ) : null}
                      </div>
                    )}
                  </td>
                  <td className="wt-inbox-col-status">
                    <div className="wt-inbox-status-stack">
                      <span className={`wt-inbox-status is-${status.tone}`}>{status.label}</span>
                      {taskOwnership && (taskOwnership.prState || taskOwnership.prNumber !== null) && (
                        taskOwnership.prUrl ? (
                          <Tooltip label="Open pull request on GitHub">
                            <a
                              className={`wt-inbox-pr is-${taskOwnership.prState ?? "open"}`}
                              href={taskOwnership.prUrl}
                              target="_blank"
                              rel="noreferrer noopener"
                            >
                              PR {taskOwnership.prNumber !== null ? `#${taskOwnership.prNumber} ` : ""}
                              {prStateLabel(taskOwnership.prState)}
                            </a>
                          </Tooltip>
                        ) : (
                          <span className={`wt-inbox-pr is-${taskOwnership.prState ?? "open"}`}>
                            PR {taskOwnership.prNumber !== null ? `#${taskOwnership.prNumber} ` : ""}
                            {prStateLabel(taskOwnership.prState)}
                          </span>
                        )
                      )}
                    </div>
                  </td>
                  <td className="wt-inbox-col-reason">
                    <div className="wt-inbox-reason">{issue.reason}</div>
                    {inspect && <CleanupDetails issue={issue} />}
                    {riskNote && <div className="wt-inbox-risk-callout">{riskNote}</div>}
                    {(!inspect || issue.blockingFilesTotal > 0 || issue.unpushedCommitsTotal > 0) && <details className="wt-inbox-details">
                      <Tooltip label="Show blocking files, unpushed commits, and worktree path">
                        <summary className="wt-inbox-details-summary">{detailsSummaryLabel(issue)}</summary>
                      </Tooltip>
                      <div className="wt-inbox-details-body">
                        {issue.blockingFiles.length > 0 && (
                          <div className="wt-inbox-detail-group">
                            <div className="wt-inbox-detail-heading">
                              Blocking files ({issue.blockingFilesTotal})
                            </div>
                            <ul className="wt-inbox-file-list">
                              {issue.blockingFiles.map((file, idx) => (
                                <li key={`${file.status}:${file.path}:${idx}`}>
                                  <span className="wt-inbox-file-status">{file.status}</span>
                                  <code className="wt-inbox-file-path">{file.path}</code>
                                  {file.bytes !== null && (
                                    <span className="dim"> ({formatBytes(file.bytes)})</span>
                                  )}
                                </li>
                              ))}
                            </ul>
                            {issue.blockingFilesTotal > issue.blockingFiles.length && (
                              <div className="dim wt-inbox-detail-more">
                                +{issue.blockingFilesTotal - issue.blockingFiles.length} more files
                              </div>
                            )}
                          </div>
                        )}
                        {issue.unpushedCommits.length > 0 && (
                          <div className="wt-inbox-detail-group">
                            <div className="wt-inbox-detail-heading">
                              Unpushed commits ({issue.unpushedCommitsTotal})
                            </div>
                            <ul className="wt-inbox-commit-list">
                              {issue.unpushedCommits.map((commit) => (
                                <li key={commit.sha}>
                                  <code className="wt-inbox-commit-sha">{commit.sha}</code>{" "}
                                  <span>{commit.subject}</span>
                                </li>
                              ))}
                            </ul>
                            {issue.unpushedCommitsTotal > issue.unpushedCommits.length && (
                              <div className="dim wt-inbox-detail-more">
                                +{issue.unpushedCommitsTotal - issue.unpushedCommits.length} more commits
                              </div>
                            )}
                          </div>
                        )}
                        <div className="wt-inbox-detail-group">
                          <div className="wt-inbox-detail-heading">Worktree path</div>
                          <code className="wt-inbox-path">{issue.path}</code>
                        </div>
                      </div>
                    </details>}
                  </td>
                  <td className="wt-inbox-col-size">
                    {issue.diskBytes !== null ? formatBytes(issue.diskBytes) : "-"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="wt-inbox-composer">
        <div className="wt-inbox-composer-head">
          <label className="wt-inbox-composer-label" htmlFor={questionInputId}>
            Ask a question about these worktrees (optional)
          </label>
          <span className="wt-inbox-composer-hint">
            Card advances while investigating and returns here with the answer
          </span>
        </div>
        <textarea
          id={questionInputId}
          className="wt-inbox-composer-input"
          data-dialog-default-button={askButtonId}
          rows={2}
          value={question}
          disabled={busy !== null}
          placeholder="Ask what is in an untracked file, what an unpushed commit changes, or whether it looks safe to delete..."
          onChange={(event) => setQuestion(event.target.value)}
        />
      </div>

      {!inspect && <p className="wt-inbox-warning" role="note">
        {cleanableIds.length > 0 ? (
          <>
            <strong>Immediate permanent removal:</strong> Clicking Clean up discards uncommitted
            changes and unpushed commits without a second confirmation. &apos;Clean up all
            flagged&apos; removes only the {cleanableIds.length} removable{" "}
            {cleanableIds.length === 1 ? "item" : "items"} shown above
            {activeCount > 0 ? " (skips active tasks)" : ""}.
            {hasUnknownRepo ? " Unknown-repository folders are deleted directly from disk." : ""}
          </>
        ) : (
          <>
            <strong>Active tasks cannot be cleaned up here:</strong> No flagged worktrees are
            currently removable from the inbox. Open the active session or manage pools in Settings
            &gt; Worktrees.
          </>
        )}
      </p>}

      {!inspect && busy === "cleaning" && (
        <p className="inbox-line wt-inbox-progress" role="status">
          Cleaning up {cleaningCount} {cleaningCount === 1 ? "worktree" : "worktrees"}…
        </p>
      )}
      {busy === "asking" && (
        <p className="inbox-line wt-inbox-progress" role="status">
          Starting read-only inspection…
        </p>
      )}

      {feedback && (feedback.error || feedback.failed.length > 0) && (
        <div className="wt-inbox-alert" role="alert">
          {feedback.error && <p>{feedback.error}</p>}
          {feedback.failed.length > 0 && (
            <>
              <p>
                {feedback.cleanedCount > 0
                  ? `Cleaned ${feedback.cleanedCount} ${feedback.cleanedCount === 1 ? "worktree" : "worktrees"}; `
                  : ""}
                {feedback.failed.length}{" "}
                {feedback.failed.length === 1 ? "worktree could not be removed:" : "worktrees could not be removed:"}
              </p>
              <ul className="wt-inbox-alert-list">
                {feedback.failed.map((item) => (
                  <li key={item.id}>
                    <strong>{item.label}:</strong> {item.error}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}

      <div className="wt-inbox-actions">
        {!inspect && <>
        <Tooltip label="Immediately remove the checked worktrees permanently without a second confirmation (Cmd+Enter while no question is typed)">
          <button
            type="button"
            className="btn btn-danger"
            // The card's default for Cmd+Enter, by the operator's decision, only while no question is
            // typed: a typed question owns the shortcut for Respond with question, and the question
            // box itself always does, so a chord typed in the box never reaches this button.
            data-dialog-default={canAsk ? undefined : "keep-open"}
            disabled={busy !== null || selectedCleanableIds.length === 0}
            onClick={() => void runCleanup(selectedCleanableIds, "selected")}
          >
            {busy === "cleaning" && cleaningMode === "selected"
              ? `Cleaning up ${cleaningCount}...`
              : selectedCleanableIds.length > 0
                ? `Clean up selected (${selectedCleanableIds.length})`
                : "Clean up selected"}
          </button>
        </Tooltip>
        <Tooltip label="Immediately remove every removable worktree currently listed above (skips active tasks and never includes items added later)">
          <button
            type="button"
            className="btn btn-danger-ghost"
            disabled={busy !== null || cleanableIds.length === 0}
            onClick={() => void runCleanup(cleanableIds, "all")}
          >
            {busy === "cleaning" && cleaningMode === "all"
              ? `Cleaning up ${cleaningCount}...`
              : `Clean up all flagged (${cleanableIds.length})`}
          </button>
        </Tooltip>
        </>}
        <Tooltip
          label={
            canAsk
              ? "Inspect flagged worktrees read-only and resurface this card with your answer (Cmd+Enter)"
              : "Type a question above to inspect these worktrees read-only"
          }
        >
          <button
            id={askButtonId}
            type="button"
            className={`btn wt-inbox-ask-btn${canAsk ? " btn-primary is-illuminated" : " btn-ghost"}`}
            data-dialog-default={canAsk ? "true" : undefined}
            disabled={!canAsk}
            onClick={() => void submitQuestion()}
          >
            {busy === "asking" ? "Asking..." : "Respond with question"}
          </button>
        </Tooltip>
        <span className="inbox-spacer" />
        {onOpenWorktreeSettings && (
          <Tooltip label="Open Settings > Worktrees to inspect pools, holding area, and leftovers">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={onOpenWorktreeSettings}
            >
              Settings &gt; Worktrees
            </button>
          </Tooltip>
        )}
      </div>
    </section>
  );
}
