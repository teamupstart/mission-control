import { Check, File, Lock, Minus, Search, type LucideIcon } from "lucide-react";
import { useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type { CleanupSnoozeDelayId, WorktreeCleanupAttentionState } from "@shared/worktree-automatic-cleanup.ts";
import { askInboxWorktreeQuestion, cleanupInboxWorktrees } from "../lib/api.ts";
import { cleanupGroups, diskSize, isIssueCleanable, isIssueDeletable, isIssueSelectable, type CleanupGroupId } from "../lib/cleanup-groups.ts";
import { useDockClearance } from "../lib/dock-clearance.ts";
import { relativeTime } from "../lib/format.ts";
import { CleanupSnoozesContext } from "./CleanupCases.tsx";
import { CleanupDismissMenu } from "./CleanupDismissMenu.tsx";
import { CleanupOutcome, DeletionLine, rowFailures, useCleanupChecks, useDeletionResults } from "./CleanupResults.tsx";
import { ForceCleanup } from "./ForceCleanup.tsx";
import { Icon } from "./Icon.tsx";
import { InboxHead } from "./InboxHead.tsx";
import { Markdown } from "./Markdown.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { WorktreeCaseRow } from "./WorktreeCaseRow.tsx";

const GROUP_ICONS: Record<CleanupGroupId, LucideIcon> = {
  shipped: Check, unmerged: Check, stopped: Minus, keep: File, inspect: Search, locked: Lock,
};

/** A group's Delete, naming what it takes: exactly the rows of the group that can be deleted. */
const groupDeleteLabel = (group: CleanupGroupId, count: number) =>
  group === "shipped" ? `Delete shipped (${count})` : count === 1 ? "Delete this (1)" : `Delete these (${count})`;

/** Only the older card ticks anything by itself. Under recovery a tick is one click from a delete. */
const isPreChecked = (issue: WorktreeCleanupAttentionState["issues"][number]): boolean =>
  !issue.recovery && isIssueCleanable(issue) && issue.defaultSelected;

export function initialWorktreeSelection(state: WorktreeCleanupAttentionState): Set<string> {
  const cleanableIds = new Set(state.issues.filter(isIssueSelectable).map((issue) => issue.id));
  if (state.savedSelectedIds !== null) {
    return new Set(state.savedSelectedIds.filter((id) => cleanableIds.has(id)));
  }
  return new Set(
    state.issues
      .filter(isPreChecked)
      .map((issue) => issue.id),
  );
}

/**
 * Reconcile checkbox selections across live SSE updates and Q&A resurfaces:
 * - When `resurfaceRevision` advances after a Q&A inquiry and `savedSelectedIds` is present,
 *   restore the saved selection intersected with still-cleanable issues.
 * - Otherwise preserve manual operator toggles for surviving cleanable issues, drop removed or
 *   no-longer-cleanable IDs, and pre-check newly arriving completed-task issues. A recovery case
 *   always arrives unticked.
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
    if (!previousKnownIds.has(issue.id) && isPreChecked(issue)) {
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
  /** Hide these cases until each changes, or every visible case, listed here or not, without ids. */
  onDismissCases?: (ids?: string[]) => void;
  /** The row's plain Dismiss, for the card without the recovery preview. */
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

  const visibleIssues = useMemo(
    () => state.issues.filter((issue) => !(issue.ownership.kind === "task" && issue.ownership.taskStatus === "hibernated")),
    [state.issues],
  );
  const cleanableIssues = useMemo(() => visibleIssues.filter(isIssueSelectable), [visibleIssues]);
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

  const activeCount = visibleIssues.length - cleanableIssues.length;
  const hasUnknownRepo = visibleIssues.some((issue) => issue.targetKind === "unknown-repository");
  const groups = useMemo(() => cleanupGroups(visibleIssues, inspect), [visibleIssues, inspect]);
  const totalSize = diskSize(visibleIssues);
  const reclaimableSize = diskSize(cleanableIssues);
  const selectedSize = diskSize(cleanableIssues.filter((issue) => selected.has(issue.id)));
  const hiddenHibernated = state.issues.length - visibleIssues.length;
  const visibleCases = Math.max((state.visibleCases ?? 0) - hiddenHibernated, visibleIssues.length);
  const noun = inspect ? ["worktree", "worktrees"] : ["case", "cases"];
  const caseCount = visibleCases > visibleIssues.length ? `${visibleIssues.length} of ${visibleCases} ${noun[1]}`
    : `${visibleCases} ${noun[visibleCases === 1 ? 0 : 1]}`;
  const checks = useCleanupChecks(state, inspect, busy !== null, checking => setBusy(checking ? "cleaning" : null));
  const { snoozeCleanup } = useContext(CleanupSnoozesContext);
  const deletion = useDeletionResults();
  const failureOf = rowFailures(deletion.failures, state.issues);
  const locked = busy !== null || checks.pending || checks.deleting;
  const deletable = visibleIssues.filter(isIssueDeletable);
  const selectedDeletable = deletable.filter((issue) => selected.has(issue.id));
  const allSelected = cleanableIds.length > 0 && selectedCleanableIds.length === cleanableIds.length;
  const skips = (count: number) => (count > 0 ? ` Leaves ${count} in use or waiting on recovery.` : "");
  const deleteCases = (issues: readonly WorktreeCleanupAttentionState["issues"][number][]) =>
    void checks.deleteCheckouts(issues.map((issue) => issue.id));
  const selectedWaiting = checks.waitingTip(selectedCleanableIds);

  const canAsk = question.trim().length > 0 && !locked && visibleIssues.length > 0;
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

  /** Hide the card, or these cases, for a period. A refusal stays on the card it did not hide. */
  const snooze = async (target: "card" | readonly string[], delay: CleanupSnoozeDelayId) => {
    setFeedback(null);
    const caseIds = target === "card" ? target
      : visibleIssues.flatMap((issue) => (issue.recovery && target.includes(issue.id) ? [issue.recovery.caseId] : []));
    const error = await snoozeCleanup(caseIds, delay);
    if (error) setFeedback({ cleanedCount: 0, failed: [], error });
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
    if (!trimmed || locked || visibleIssues.length === 0) return;
    setBusy("asking");
    setFeedback(null);
    try {
      const res = await askInboxWorktreeQuestion({
        question: trimmed,
        itemIds: visibleIssues.map((issue) => issue.id),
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
          {inspect ? <>
            <Tooltip label={allSelected ? "Untick every worktree" : "Tick every worktree here that is not in use"}>
              <button className="btn" type="button" disabled={locked || !cleanableIds.length}
                onClick={() => setSelected(new Set(allSelected ? [] : cleanableIds))}>
                {allSelected ? "Clear selection" : `Select all (${cleanableIds.length})`}
              </button>
            </Tooltip>
            <Tooltip label={deletable.length
              ? `Delete every finished worktree listed here, with its local files, right away. No undo.${skips(visibleIssues.length - deletable.length)}`
              : "Nothing here can be deleted right now"}>
              <button className="btn btn-danger-outline" type="button" disabled={locked || !deletable.length}
                onClick={() => deleteCases(deletable)}>Delete all ({deletable.length})</button>
            </Tooltip>
            <CleanupDismissMenu className="btn btn-ghost" text="Dismiss" label="Dismiss Worktree cleanup from the inbox"
              title="Hide this whole card for" change="Comes back when a worktree changes or a new one is flagged"
              onTimed={(delay) => void snooze("card", delay)}
              onUntilChange={() => onDismissCases?.()} />
          </> : dismissButton}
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

      <table className={`wt-case-table${inspect ? " is-inspect" : ""}`} aria-label="Flagged worktrees">
        <thead className="sr-only">
          <tr>
            <th scope="col">Select</th>
            <th scope="col">Task or worktree</th>
            {!inspect && <th scope="col">Task status</th>}
            <th scope="col">Local work</th>
            <th scope="col">Size</th>
            <th scope="col">Details</th>
          </tr>
        </thead>
        {/* One body: a case that changes group moves as a sibling and keeps its open details. */}
        <tbody>
          {groups.flatMap((group) => {
            const removable = inspect ? group.issues.filter(isIssueDeletable) : [];
            return [
              <tr key={`group:${group.id}`} className={`wt-group-row is-${group.id}`}>
                <th scope="row" colSpan={inspect ? 5 : 6}>
                  <div>
                    <Icon icon={GROUP_ICONS[group.id]} />
                    <strong>{group.title}</strong>
                    <span className="wt-group-count">{group.issues.length}</span>
                    <span className="wt-group-say">{group.note}</span>
                    {removable.length > 0 && <Tooltip
                      label={`Delete ${removable.length === 1 ? "this worktree" : "these worktrees"}, with local files, right away. No undo.`}>
                      <button type="button" className="btn btn-sm btn-danger-outline wt-group-delete" disabled={locked}
                        onClick={() => deleteCases(removable)}>{groupDeleteLabel(group.id, removable.length)}</button>
                    </Tooltip>}
                  </div>
                </th>
              </tr>,
              ...group.issues.map((issue) => (
                <WorktreeCaseRow
                  key={issue.id}
                  issue={issue}
                  inspect={inspect}
                  checked={isIssueSelectable(issue) && selected.has(issue.id)}
                  busy={locked}
                  onSave={(id) => void checks.saveCheckout(id)}
                  onDelete={(id) => void checks.deleteCheckouts([id])}
                  failure={failureOf(issue)}
                  lastCheck={checks.lastCheck(issue.id)}
                  now={now}
                  onToggle={toggleIssue}
                  onDismiss={onDismissCases}
                  onSnooze={(ids, delay) => void snooze(ids, delay)}
                  onOpenSession={onOpenSession}
                  onOpenWorktreeSettings={onOpenWorktreeSettings}
                />
              )),
            ];
          })}
        </tbody>
      </table>
      <div className="wt-list-foot">
        {visibleCases > visibleIssues.length && <span>Showing {visibleIssues.length} of {visibleCases}. See all cases in Worktrees.</span>}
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
        {inspect && deletion.summary && <DeletionLine result={deletion.summary} onDismiss={deletion.dismissSummary} />}
        {inspect ? (
          <ForceCleanup state={state} busy={locked} setBusy={checks.setChecking} report={checks.setResult}
            summary={selectedCleanableIds.length > 0 && <>
              <strong>{selectedCleanableIds.length} selected</strong>
              {selectedSize && <span className="dim">{selectedSize}</span>}
            </>}
            notes={<>
              {selectedCleanableIds.length > 0 && <p><b>Check</b> looks again for local files, unpushed commits and running tasks. It changes nothing.</p>}
              {deletable.length > 0 && <p><b>Delete</b> removes the worktree and its local files right away, ignored files included, with no undo. Branches stay.</p>}
            </>}>
            {selectedCleanableIds.length > 0 && <>
              <Tooltip label={selectedWaiting ?? "Look again at the selected worktrees and save what is found. No files change"}>
                <button className="btn" type="button" disabled={locked || selectedWaiting !== null}
                  onClick={() => void checks.run(selectedCleanableIds)}>Check selected ({selectedCleanableIds.length})</button>
              </Tooltip>
              <CleanupDismissMenu className="btn" text="Dismiss selected" label={`Dismiss selected (${selectedCleanableIds.length})`}
                title={`Hide the ${selectedCleanableIds.length} selected for`} change="Each comes back when it changes" disabled={locked}
                onTimed={(delay) => void snooze(selectedCleanableIds, delay)}
                onUntilChange={() => onDismissCases?.(selectedCleanableIds)} />
              <Tooltip label={selectedDeletable.length
                ? `Delete the selected worktrees with their local files, right away. No undo.${skips(selectedCleanableIds.length - selectedDeletable.length)}`
                : "Nothing selected can be deleted right now"}>
                <button className="btn btn-danger" type="button" disabled={locked || !selectedDeletable.length}
                  onClick={() => deleteCases(selectedDeletable)}>Delete selected ({selectedDeletable.length})</button>
              </Tooltip>
            </>}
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
            disabled={locked}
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
