import { createContext, type ReactNode, useCallback, useContext, useEffect, useState } from "react";
import {
  cleanupReasons, cleanupRetryProgress, retryStops, WORKTREE_CLEANUP_HISTORY_PAGE_SIZE,
  type CleanupReceipt, type CleanupTargetResult, type WorktreeCleanupAttentionState,
  type WorktreeCleanupIssue,
} from "@shared/worktree-automatic-cleanup.ts";
import {
  CleanupPreviewError, executeCleanup, prepareCleanup, checkOrdinaryCleanup, controlCleanupRetry, readCleanupHistory,
  readCleanupReceipt,
} from "../lib/api.ts";
import { missionRouteHash } from "../workflows/useWorkflowRoute.ts";
import { formatBytes } from "../lib/format.ts";
import { isIssueDeletable } from "../lib/cleanup-groups.ts";
import { CleanupContext, presence } from "./CleanupCases.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { useClickToDismiss } from "./VoiceCardView.tsx";

const unknownOutcome = "Outcome unknown. Check Cleanup history in Worktrees.";
export const cleanupOutcomes = {
  repaired: "record repaired", recovered: "archive recovered",
  ready: "ready", blocked: "blocked", skipped: "skipped", uncertain: "uncertain", failed: "failed",
  returned: "returned to pool", removed: "removed", absent: "already absent", running: "running", pending: "pending",
};

function Countdown({ due }: { due: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span>{now >= due ? "Due" : "In " + Math.ceil((due - now) / 1000) + "s"} · {new Date(due).toLocaleTimeString()}</span>;
}

function RetryStatus({ requestId, target, onReceipt }: {
  requestId: string; target: CleanupTargetResult; onReceipt?: (receipt: CleanupReceipt) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const { retry, id, generation } = target;
  if (!retry) return null;
  const { slot, running, paused, dueAt, stop } = retry;
  const { total, remaining } = cleanupRetryProgress(retry);
  async function control(action: "retry" | "stop") {
    setBusy(true);
    setFailed(false);
    try {
      const receipt = await controlCleanupRetry({ requestId, id, generation, slot, action });
      if (receipt) onReceipt?.(receipt);
      else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return <div className="wt-case-details">
    {running && <span>Checking again…</span>}
    {stop ? <strong>{retryStops[stop]}</strong> : <>
      {!running && <strong>Retry {slot} of {total} · {remaining} remaining · {paused ? "Paused for review" :
        dueAt !== null && <Countdown due={dueAt} />}</strong>}
      <div className="wt-slot-actions">
        <Tooltip label="Use the next scheduled check now">
          <button type="button" className="btn" disabled={busy || paused || running}
            onClick={() => void control("retry")}>Retry now</button>
        </Tooltip>
        <Tooltip label="Cancel future checks for this worktree">
          <button type="button" className="btn" disabled={busy}
            onClick={() => void control("stop")}>Stop retries</button>
        </Tooltip>
      </div>
    </>}
    {failed && <span role="alert">Couldn’t verify retry status. Refresh Cleanup history.</span>}
    <details>
      <Tooltip label="See each check and its result"><summary>{retry.attempts.length} recorded {retry.attempts.length === 1 ? "check" : "checks"}</summary></Tooltip>
      {retry.attempts.map((attempt, i) => <div key={i}>{new Date(attempt.at).toLocaleTimeString()} · {cleanupReasons[attempt.reason]}</div>)}
    </details>
  </div>;
}

function Batch({ receipt, history }: { receipt: CleanupReceipt; history?: boolean }) {
  const summary = Object.entries(cleanupOutcomes).flatMap(([key, text]) => {
    const count = receipt.targets.filter(t => t.outcome === key).length;
    return count ? [count + " " + text] : [];
  }).join(", ");
  return <div className="wt-case-details">
    <strong>{receipt.action === "save" && "Save files · "}{receipt.action === "delete" && "Delete worktree · "}
      {receipt.action === "force" && "Force removal · "}{new Date(receipt.startedAt).toLocaleString()} · {summary}</strong>
    {receipt.targets.map(t => <Target key={t.id} target={t} requestId={receipt.requestId} history={history} />)}
  </div>;
}

function Target({ target: t, requestId, history }: { target: CleanupTargetResult; requestId?: string; history?: boolean }) {
  const { openArchive } = useContext(CheckoutResultsContext);
  return <div>
      <code>{t.path || "Path unknown"}</code>
      {t.record && <div>{t.savedArchiveKey
        ? <Tooltip label="Open the saved files in Archives">
            <a href={missionRouteHash({ page: "scouts", archiveKey: t.savedArchiveKey })}
              onClick={event => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || !openArchive) return;
                event.preventDefault();
                openArchive(t.savedArchiveKey!);
              }}>{t.record}</a>
          </Tooltip>
        : t.record}</div>}
      {t.archiveIds?.map(id => <div key={id}>Archive {id}{t.recoverableArchiveIds?.includes(id) && " · Review archive recovery in Cleanup cases"}</div>)}
      {t.stagingPath && <div>Recovery location <code>{t.stagingPath}</code></div>}
      <div>{cleanupOutcomes[t.outcome]} · {presence[t.presence]}{t.freedBytes !== null && " · " + formatBytes(t.freedBytes) + " freed"}</div>
      {t.outcome !== "pending" && t.outcome !== "running" && <span>{cleanupReasons[t.reason]}</span>}
      {t.retry && (history && requestId ? <RetryStatus requestId={requestId} target={t} /> :
        t.retry.stop && <div>{retryStops[t.retry.stop]}</div>)}
  </div>;
}

/** What one click on a Delete button did, over the worktrees it counted. */
export interface DeletionSummary {
  deleted: number;
  freedBytes: number;
  /** Still there: each row says why. */
  kept: number;
  /** Started, but not known to have finished: it may be partly removed, so it is never called kept. */
  uncertain: number;
}

/** Why the last Delete of a case did not remove it. Shown on its row, with Try again. */
export interface DeleteFailure {
  reason: string;
  uncertain: boolean;
  /** The folder it was about, so the reason can follow it when the row's case changes. */
  path: string;
  folder: string | null;
}

/**
 * Each row's failure: its own case's, or one from a case no longer listed that was about this same
 * folder. Delete releases a task's lease before the files go, so a failed one returns as a new case.
 */
export function rowFailures(failures: ReadonlyMap<string, DeleteFailure>,
  issues: readonly WorktreeCleanupIssue[]): (issue: WorktreeCleanupIssue) => DeleteFailure | undefined {
  const listed = new Set(issues.map(issue => issue.recovery?.caseId));
  const moved = [...failures].flatMap(([caseId, failure]) => listed.has(caseId) ? [] : [failure]);
  return ({ path, recovery }) => recovery && (failures.get(recovery.caseId) ?? moved.find(failure =>
    failure.path === path && (!recovery.physical || recovery.physical === failure.folder)));
}

type FinalResult = CleanupReceipt | DeletionSummary | string;
const isSummary = (result: FinalResult | null): result is DeletionSummary =>
  typeof result === "object" && result !== null && "deleted" in result;

const worktrees = (count: number) => `${count} ${count === 1 ? "worktree" : "worktrees"}`;

/** The count of what went, and where to read about the rest. Reasons belong to the rows. */
export function Deletion({ result: { deleted, freedBytes, kept, uncertain } }: { result: DeletionSummary }) {
  const left = kept + uncertain;
  return <div>
    <strong>{deleted ? `Deleted ${worktrees(deleted)}${freedBytes > 0 ? `, ${formatBytes(freedBytes)} freed` : ""}.`
      : uncertain ? "No deletion was confirmed." : "No worktree was deleted."}</strong>
    {kept > 0 && (deleted > 0 || uncertain > 0) && ` ${kept} ${kept === 1 ? "was" : "were"} not deleted.`}
    {uncertain > 0 && ` ${uncertain} may be partly deleted.`}
    {left === 0 ? " Branches were kept." : left === 1 ? " The reason is on its row." : " Each row gives its reason."}
  </div>;
}

const noFailures: ReadonlyMap<string, DeleteFailure> = new Map();

const CheckoutResultsContext = createContext<{
  showFinal: (result: FinalResult | null) => void;
  openArchive?: (key: string) => void;
  /** How far a bulk delete is. Held here because the delete goes on after its card closes. */
  deleting: string | null;
  setDeleting: (progress: string | null) => void;
  /** The last delete, which an open card shows in its dock. It moves to the corner once the card closes. */
  summary: DeletionSummary | null;
  holdSummary: () => () => void;
  /** By case id, so a reason stays with its worktree while the case is read again. */
  failures: ReadonlyMap<string, DeleteFailure>;
  setFailure: (caseId: string, failure: DeleteFailure) => void;
  /** Forgets what the last Delete said about these folders, before the next one starts. */
  clearFailures: (paths: readonly string[]) => void;
}>({
  showFinal: () => {}, deleting: null, setDeleting: () => {}, summary: null, holdSummary: () => () => {},
  failures: noFailures, setFailure: () => {}, clearFailures: () => {},
});

/** Any checkout action can outlive the card, including when a peer dismisses the other rows. */
export function CleanupResults({ children, onOpenArchive }: { children: ReactNode; onOpenArchive: (key: string) => void }) {
  const [result, setResult] = useState<FinalResult | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [failures, setFailures] = useState(noFailures);
  const [cards, setCards] = useState(0);
  const click = useClickToDismiss();
  const dismiss = () => setResult(null);
  const openArchive = (key: string) => {
    dismiss();
    onOpenArchive(key);
  };
  const holdSummary = useCallback(() => {
    setCards(count => count + 1);
    return () => setCards(count => count - 1);
  }, []);
  const setFailure = useCallback((caseId: string, failure: DeleteFailure) => {
    setFailures(previous => new Map(previous).set(caseId, failure));
  }, []);
  const clearFailures = useCallback((paths: readonly string[]) => {
    setFailures(previous => new Map([...previous].filter(([, failure]) => !paths.includes(failure.path))));
  }, []);
  const summary = isSummary(result) ? result : null;
  return <CheckoutResultsContext.Provider value={{
    showFinal: setResult, openArchive, deleting, setDeleting, summary, holdSummary, failures, setFailure, clearFailures,
  }}>
    {children}
    {result && !(summary && cards > 0) && <div className="wt-checkout-result" role="status" {...click(dismiss)}>
      {typeof result === "string" ? result : isSummary(result) ? <Deletion result={result} /> : <Batch receipt={result} />}
      <Tooltip label={summary ? "Dismiss this notice. Cleanup history keeps each attempt"
        : "Dismiss this notice and keep the result in Cleanup history"}>
        <button type="button" className="btn btn-ghost" onClick={dismiss}>Dismiss</button>
      </Tooltip>
    </div>}
  </CheckoutResultsContext.Provider>;
}

/** The card's share of the last delete: the line in its dock and the reason on each row. */
export function useDeletionResults() {
  const { summary, holdSummary, showFinal, failures } = useContext(CheckoutResultsContext);
  useEffect(() => holdSummary(), [holdSummary]);
  return { summary, dismissSummary: () => showFinal(null), failures };
}

/** A status notice in the card's dock: a click hides it, and Dismiss does from the keyboard. */
export function DeletionLine({ result, onDismiss }: { result: DeletionSummary; onDismiss: () => void }) {
  const click = useClickToDismiss();
  return <div className="wt-delete-result" role="status" {...click(onDismiss)}>
    <Deletion result={result} />
    <Tooltip label="Hide this line. Cleanup history keeps each attempt">
      <button type="button" className="btn btn-ghost" onClick={onDismiss}>Dismiss</button>
    </Tooltip>
  </div>;
}

function useHistory(revision: number | undefined, offset: number) {
  const [page, setPage] = useState<Awaited<ReturnType<typeof readCleanupHistory>>>();
  useEffect(() => {
    if (revision === undefined) return;
    let stale = false;
    void readCleanupHistory(offset).then(result => { if (!stale) setPage(result); });
    return () => { stale = true; };
  }, [revision, offset]);
  return page;
}

export function CleanupHistoryPanel() {
  const state = useContext(CleanupContext);
  const [offset, setOffset] = useState(0);
  const revision = state?.capability ? state.revision : undefined;
  const page = useHistory(revision, offset);
  if (revision === undefined) return null;
  return <section className="wt-group" aria-label="Cleanup history">
    <h3>Cleanup history</h3>
    {page === null && <p role="alert">Cleanup history unavailable. Outcomes unknown.</p>}
    {page?.items.length === 0 && <p className="wt-group-note">No cleanup attempts on this page.</p>}
    {page?.items.map(item => <div key={item.requestId} className="wt-case"><Batch receipt={item} history /></div>)}
    {(offset > 0 || page?.more) && <div className="wt-slot-actions">
      <Tooltip label="Show newer cleanup attempts">
        <button type="button" className="btn" disabled={!offset}
          onClick={() => setOffset(offset - WORKTREE_CLEANUP_HISTORY_PAGE_SIZE)}>Newer attempts</button>
      </Tooltip>
      <Tooltip label="Show older cleanup attempts">
        <button type="button" className="btn" disabled={!page?.more}
          onClick={() => setOffset(offset + WORKTREE_CLEANUP_HISTORY_PAGE_SIZE)}>Older attempts</button>
      </Tooltip>
    </div>}
  </section>;
}

/**
 * The card's non-destructive checks: running one, following its receipt until it settles, and the
 * saved history the cases read their last check from. `enabled` is the recovery preview; without it
 * nothing is fetched.
 */
export function useCleanupChecks(
  state: WorktreeCleanupAttentionState, enabled: boolean, busy: boolean, setBusy: (checking: boolean) => void,
) {
  const { showFinal, deleting, setDeleting, failures, setFailure, clearFailures } = useContext(CheckoutResultsContext);
  const page = useHistory(enabled ? state.revision ?? state.receiptRevision ?? 0 : undefined, 0);
  const [result, setResult] = useState<CleanupReceipt | string | null>(null);
  // What is running right now. Unlike a result, it cannot be dismissed.
  const [progress, setProgress] = useState<string | null>(null);
  // History names the scheduled retries. Without it, the receipt on screen still does.
  const visible = new Set(state.issues.map(i => i.id));
  const active = (page?.active ?? (typeof result === "object" && result ? result.targets.flatMap(target =>
    target.retry && !target.retry.stop ? [{ requestId: result.requestId, target }] : []) : []))
    .filter(({ target }) => visible.has(target.id));
  const waiting = new Set(active.map(({ target }) => target.id));
  const shown = typeof result === "object" && result?.targets.some(t => t.retry)
    ? page?.items.find(item => item.requestId === result.requestId) ?? result : result;
  const pending = typeof result === "object" && result?.finishedAt === null ? result : null;
  const pendingId = pending?.requestId;
  const pendingAction = pending?.action;

  // The first history page may be unavailable or have moved past this attempt.
  // Refresh the receipt itself on notifications, with a fallback for missed events.
  useEffect(() => {
    if (!pendingId || !pendingAction) return;
    let stale = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      const receipt = await readCleanupReceipt(pendingId, pendingAction);
      if (stale) return;
      setResult(receipt ?? unknownOutcome);
      if (receipt?.finishedAt === null) timer = setTimeout(refresh, 10_000);
    };
    void refresh();
    return () => { stale = true; clearTimeout(timer); };
  }, [pendingId, pendingAction, state.receiptRevision]);

  async function run(ids: string[]) {
    const targets = state.issues.flatMap(issue => ids.includes(issue.id) && issue.recovery
      ? [{ id: issue.id, generation: issue.recovery.generation }] : []);
    if (busy || deleting || !targets.length) return;
    setProgress("Checking worktrees…");
    setBusy(true);
    setResult(null);
    try {
      const response = await checkOrdinaryCleanup(targets);
      setResult(response === "rejected" ? "Review changed. Check the current selection again."
        : response ?? unknownOutcome);
    } catch {
      setResult("Couldn’t prepare cleanup. Refresh and review the current cases.");
    } finally {
      setProgress(null);
      setBusy(false);
    }
  }

  async function saveCheckout(id: string) {
    const info = state.issues.find(issue => issue.id === id)?.recovery;
    if (busy || deleting || pending || !info?.checkout?.provider) return;
    setBusy(true);
    setResult(null);
    setProgress("Checking and saving local files…");
    try {
      const review = await prepareCleanup("save", [{ id, generation: info.generation }], undefined, info.checkout.revision);
      const target = review.targets[0]!;
      if (target.outcome !== "ready") return setResult(cleanupReasons[target.reason]);
      const receipt = await executeCleanup(review);
      const result = receipt === "rejected" ? cleanupReasons.changed : receipt ?? unknownOutcome;
      if (result === unknownOutcome || (typeof result !== "string" &&
          result.targets.some(t => t.outcome === "removed" || t.outcome === "returned" || t.outcome === "uncertain"))) {
        setResult(null);
        showFinal(result);
      } else setResult(result);
    } catch {
      setResult("Couldn’t prepare this worktree. Refresh and review the current case.");
    } finally {
      setProgress(null);
      setBusy(false);
    }
  }

  /**
   * Delete the cases among these that the button counted (`isIssueDeletable`), one at a time and through
   * one reviewed request each, so each still passes the daemon's own checks. The list is frozen at the
   * click: a case flagged meanwhile is never included, and one that changed is refused. There is no
   * confirmation: the row already says what is only there.
   */
  async function deleteCheckouts(ids: readonly string[]) {
    const failureOf = rowFailures(failures, state.issues);
    const targets = state.issues.filter(issue => ids.includes(issue.id) && isIssueDeletable(issue)).flatMap(issue => {
      const { id, path, recovery } = issue;
      const earlier = failureOf(issue);
      // A refused second try does not undo what the first one may have removed from this folder.
      const partly = !!earlier?.uncertain && (!recovery?.physical || recovery.physical === earlier.folder);
      return recovery?.checkout ? [{ id, path, folder: recovery.physical, caseId: recovery.caseId,
        generation: recovery.generation, revision: recovery.checkout.revision, partly }] : [];
    });
    if (busy || deleting || pending || !targets.length) return;
    setBusy(true);
    setResult(null);
    showFinal(null);
    clearFailures(targets.map(target => target.path));
    const summary: DeletionSummary = { deleted: 0, freedBytes: 0, kept: 0, uncertain: 0 };
    for (const [index, { id, path, folder, caseId, generation, revision, partly }] of targets.entries()) {
      setDeleting(`Deleting ${index + 1} of ${worktrees(targets.length)}…`);
      const fail = (reason: string, removing = false) => {
        const uncertain = removing || partly;
        summary[uncertain ? "uncertain" : "kept"]++;
        setFailure(caseId, { reason, uncertain, path, folder });
      };
      try {
        const review = await prepareCleanup("delete", [{ id, generation }], undefined, revision);
        const target = review.targets[0]!;
        if (target.outcome !== "ready") {
          fail(cleanupReasons[target.reason]);
          continue;
        }
        const receipt = await executeCleanup(review);
        const done = typeof receipt === "object" ? receipt?.targets[0] : undefined;
        if (done && (done.outcome === "removed" || done.outcome === "returned" || done.outcome === "absent")) {
          summary.deleted++;
          summary.freedBytes += done.freedBytes ?? 0;
        } else if (receipt === "rejected") {
          fail(cleanupReasons.changed);
        } else if (!done || done.outcome === "pending" || done.outcome === "running" || done.outcome === "uncertain") {
          fail(done?.detail ?? unknownOutcome, true);
        } else {
          fail(done.detail ?? cleanupReasons[done.reason]);
        }
      } catch (error) {
        const refusal = error instanceof CleanupPreviewError ? error : null;
        fail(refusal?.status === 409 ? cleanupReasons.changed
          : refusal?.detail ?? "Couldn’t prepare this worktree. Refresh and review the current case.");
      }
    }
    setDeleting(null);
    setBusy(false);
    showFinal(summary);
  }

  /** The newest saved result for one case. History is newest first. */
  const lastCheck = (id: string): CleanupTargetResult | undefined => {
    for (const item of page?.items ?? []) {
      const target = item.targets.find(t => t.id === id);
      if (target) return target;
    }
    return undefined;
  };
  /** What a check button says when one of its cases already has a check scheduled, which blocks it. */
  const waitingTip = (ids: string[]) =>
    ids.some(id => waiting.has(id)) ? "Use Retry now or stop the scheduled checks first" : null;

  return {
    run, saveCheckout, deleteCheckouts, progress: deleting ?? progress, deleting: deleting !== null, shown, setResult, page, active, lastCheck, waitingTip, pending: !!pendingId, setChecking: setBusy,
  };
}

/** The scheduled retries and what the last check did, beside the buttons that ran it. */
export function CleanupOutcome({ checks, state }: { checks: ReturnType<typeof useCleanupChecks>; state: WorktreeCleanupAttentionState }) {
  const { active, progress, shown, setResult, page, pending } = checks;
  const click = useClickToDismiss();
  const dismiss = () => setResult(null);
  const visible = new Set(state.issues.map(i => i.id));
  const latest = page?.items.find(item => item.targets.some(t => visible.has(t.id)));
  // One scroller for both: a scroller each would let the dock grow over the cases it acts on.
  return <div className="wt-dock-scroll">
    {active.map(({ requestId, target }) => <div className="wt-case wt-case-details" key={target.id}>
      <code>{target.path}</code>
      <span>{cleanupReasons[target.reason]}</span>
      <RetryStatus requestId={requestId} target={target} onReceipt={receipt =>
        setResult(current => typeof current === "object" && current?.requestId === receipt.requestId ? receipt : current)} />
    </div>)}
    {progress ? <p role="status">{progress}</p> : shown ?
      <div className="wt-case" role="status" {...click(pending ? undefined : dismiss)}>
        {typeof shown === "string" ? shown : <Batch receipt={shown} />}
        {!pending && <Tooltip label="Hide this result and keep its history">
          <button className="btn" type="button" onClick={dismiss}>Dismiss result</button>
        </Tooltip>}
      </div> : latest ? <details>
        <Tooltip label="Show or hide the last cleanup results">
          <summary>Last cleanup attempt · {new Date(latest.startedAt).toLocaleString()}</summary>
        </Tooltip>
        <Batch receipt={latest} />
      </details> : page === null && <p>Last outcome unknown. Check Cleanup history in Worktrees.</p>}
  </div>;
}
