import { File, Lock, Search, Wrench, type LucideIcon } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type { WorktreeCleanupAttentionState } from "@shared/worktree-automatic-cleanup.ts";
import { askInboxWorktreeQuestion, cleanupInboxWorktrees } from "../lib/api.ts";
import { cleanupGroups, diskSize, isIssueCleanable, isIssueSelectable, type CleanupGroupId } from "../lib/cleanup-groups.ts";
import { useDockClearance } from "../lib/dock-clearance.ts";
import { relativeTime } from "../lib/format.ts";
import { CleanupOutcome, useCleanupChecks } from "./CleanupResults.tsx";
import { ForceCleanup } from "./ForceCleanup.tsx";
import { Icon } from "./Icon.tsx";
import { InboxHead } from "./InboxHead.tsx";
import { Markdown } from "./Markdown.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { WorktreeCaseRow } from "./WorktreeCaseRow.tsx";

const GROUP_ICONS: Record<CleanupGroupId, LucideIcon> = { repair: Wrench, keep: File, inspect: Search, locked: Lock };

export function initialWorktreeSelection(state: WorktreeCleanupAttentionState): Set<string> {
  const cleanableIds = new Set(state.issues.filter(isIssueSelectable).map((issue) => issue.id));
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
  const cleanableIds = new Set(nextState.issues.filter(isIssueSelectable).map((issue) => issue.id));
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
  const dock = useDockClearance<HTMLDivElement>();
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

  const cleanableIssues = useMemo(() => state.issues.filter(isIssueSelectable), [state.issues]);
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
  const groups = useMemo(() => cleanupGroups(state.issues, inspect), [state.issues, inspect]);
  const totalSize = diskSize(state.issues);
  const reclaimableSize = diskSize(cleanableIssues);
  const selectedSize = diskSize(cleanableIssues.filter((issue) => selected.has(issue.id)));
  const visibleCases = Math.max(state.visibleCases ?? 0, state.issues.length);
  const caseCount = visibleCases > state.issues.length ? `${state.issues.length} of ${visibleCases} cases`
    : `${visibleCases} ${visibleCases === 1 ? "case" : "cases"}`;
  const checks = useCleanupChecks(state, inspect, busy !== null, checking => setBusy(checking ? "cleaning" : null));
  const allWaiting = checks.waitingTip(cleanableIds);
  const selectedWaiting = checks.waitingTip(selectedCleanableIds);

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
          caseCount,
          totalSize && `${totalSize} on disk`,
          state.lastSweepAt ? `Last sweep ${relativeTime(state.lastSweepAt, now)}` : null,
          latestQa ? (
            <span key="updated" className="wt-inbox-updated-badge">
              Updated with your requested detail
            </span>
          ) : null,
        ]}
        actions={<>
          {inspect && <Tooltip label={allWaiting ?? "Check all unlocked cases on this page without removing files"}>
            <button className="btn btn-ghost" type="button" disabled={busy !== null || !cleanableIds.length || allWaiting !== null}
              onClick={() => void checks.run(cleanableIds)}>Check all displayed ({cleanableIds.length})</button>
          </Tooltip>}
          {dismissButton}
        </>}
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

      {!inspect && <div className="wt-inbox-toolbar">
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
      </div>}

      <table className="wt-case-table" aria-label="Flagged worktrees">
        <thead className="sr-only">
          <tr>
            <th scope="col">Select</th>
            <th scope="col">Task or worktree</th>
            <th scope="col">Task status</th>
            <th scope="col">Local work</th>
            <th scope="col">Size</th>
            <th scope="col">Details</th>
          </tr>
        </thead>
        {/* One body: a case that changes group moves as a sibling and keeps its open details. */}
        <tbody>
          {groups.flatMap((group) => [
            <tr key={`group:${group.id}`} className={`wt-group-row is-${group.id}`}>
              <th scope="row" colSpan={6}>
                <div>
                  <Icon icon={GROUP_ICONS[group.id]} />
                  <strong>{group.title}</strong>
                  <span className="wt-group-count">{group.issues.length}</span>
                  <span className="wt-group-say">{group.note}</span>
                </div>
              </th>
            </tr>,
            ...group.issues.map((issue) => (
              <WorktreeCaseRow
                key={issue.id}
                issue={issue}
                inspect={inspect}
                checked={isIssueSelectable(issue) && selected.has(issue.id)}
                busy={busy !== null || checks.pending}
                onCheckout={checks.cleanupCheckout}
                lastCheck={checks.lastCheck(issue.id)}
                now={now}
                onToggle={toggleIssue}
                onDismiss={onDismissCases}
                onOpenSession={onOpenSession}
                onOpenWorktreeSettings={onOpenWorktreeSettings}
              />
            )),
          ])}
        </tbody>
      </table>
      <div className="wt-list-foot">
        {visibleCases > state.issues.length && <span>Showing {state.issues.length} of {visibleCases}. See all cases in Worktrees.</span>}
        {onOpenWorktreeSettings && (
          <Tooltip label="Open Settings > Worktrees to inspect pools, holding area, and leftovers">
            <button type="button" className="btn btn-ghost" onClick={onOpenWorktreeSettings}>
              Settings &gt; Worktrees
            </button>
          </Tooltip>
        )}
      </div>

      <div className="inbox-card-dock wt-dock" ref={dock}>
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
          <div className="wt-inbox-alert wt-dock-scroll" role="alert">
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
        {inspect && <CleanupOutcome checks={checks} state={state} />}
        {inspect ? (
          <ForceCleanup state={state} busy={busy !== null || checks.pending} setBusy={checks.setChecking} report={checks.setResult}
            summary={<>
              <strong>{selectedCleanableIds.length} selected</strong>
              {selectedSize && <span className="dim">{selectedSize}</span>}
            </>}
            note={state.issues.some(issue => issue.recovery?.checkout)
              ? "Checking and dismissing keep files and records. Save and Delete apply only to the named checkout."
              : "Checking or dismissing keeps files and records. Local storage cannot safely remove folders or reset Git checkouts."}>
            <Tooltip label="Hide the selected cases from Inbox and keep their files">
              <button className="btn" type="button" disabled={busy !== null || !selectedCleanableIds.length}
                onClick={() => onDismissCases?.(selectedCleanableIds)}>Dismiss selected ({selectedCleanableIds.length})</button>
            </Tooltip>
            <Tooltip label={selectedWaiting ?? "Recheck selected cases and save the results without removing files"}>
              <button className={canAsk ? "btn" : "btn btn-primary"} type="button"
                disabled={busy !== null || !selectedCleanableIds.length || selectedWaiting !== null}
                onClick={() => void checks.run(selectedCleanableIds)}>Check selected ({selectedCleanableIds.length})</button>
            </Tooltip>
          </ForceCleanup>
        ) : <>
          <div className="wt-dock-row">
            <strong>{selectedCleanableIds.length} of {cleanableIds.length} removable selected</strong>
            {reclaimableSize && <span className="dim">{reclaimableSize} reclaimable</span>}
            <span className="inbox-spacer" />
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
          </div>
          <p className="wt-inbox-warning" role="note">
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
          </p>
        </>}
        <div className="wt-dock-ask">
          <label className="sr-only" htmlFor={questionInputId}>Ask a question about these worktrees (optional)</label>
          <textarea
            id={questionInputId}
            className="wt-inbox-composer-input"
            data-dialog-default-button={askButtonId}
            rows={1}
            value={question}
            disabled={busy !== null}
            placeholder="Ask what an untracked file holds or whether a case is safe to delete"
            onChange={(event) => setQuestion(event.target.value)}
          />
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
        </div>
      </div>
    </section>
  );
}
