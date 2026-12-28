import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import {
  cleanupReasons, cleanupRetryProgress, ordinaryCleanupBlocker, retryStops, WORKTREE_CLEANUP_HISTORY_PAGE_SIZE,
  type CleanupReceipt, type CleanupTargetResult, type WorktreeCleanupAttentionState,
} from "@shared/worktree-automatic-cleanup.ts";
import { executeCleanup, prepareCleanup, checkOrdinaryCleanup, controlCleanupRetry, readCleanupHistory, readCleanupReceipt } from "../lib/api.ts";
import { missionRouteHash } from "../workflows/useWorkflowRoute.ts";
import { isIssueDeletable } from "../lib/cleanup-groups.ts";
import { formatBytes } from "../lib/format.ts";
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

/** What one click on Delete selected or Delete all did, over every worktree it covered. */
export interface DeletionSummary {
  deleted: number;
  freedBytes: number;
  /** Started, but not known to have finished: it may be partly removed, so it is never called kept. */
  uncertain: { id: string; label: string; target?: CleanupTargetResult }[];
  /** Everything else that was selected or listed, with why it is still there. */
  kept: { id: string; label: string; reason: string }[];
}
type FinalResult = CleanupReceipt | DeletionSummary | string;

const worktrees = (count: number) => `${count} ${count === 1 ? "worktree" : "worktrees"}`;

export function Deletion({ result: { deleted, freedBytes, uncertain, kept } }: { result: DeletionSummary }) {
  return <div className="wt-case-details">
    <strong>{deleted ? `Deleted ${worktrees(deleted)}` : uncertain.length ? "No deletion was confirmed" : "No worktree was deleted"}
      {freedBytes > 0 && ` · ${formatBytes(freedBytes)} freed`}</strong>
    {deleted > 0 && <span>Branches were kept.</span>}
    {uncertain.length > 0 && <>
      <strong>{worktrees(uncertain.length)} may be partly deleted</strong>
      {uncertain.map(({ id, label, target }) => <div key={id}>{label}: {target
        ? <Target target={target} /> : unknownOutcome}</div>)}
    </>}
    {kept.length > 0 && <>
      <strong>{worktrees(kept.length)} not deleted</strong>
      {kept.map(({ id, label, reason }) => <div key={id}>{label}: {reason}</div>)}
    </>}
  </div>;
}

const CheckoutResultsContext = createContext<{
  showFinal: (result: FinalResult) => void;
  openArchive?: (key: string) => void;
  /** How far a bulk delete is. Held here because the delete goes on after its card closes. */
  deleting: string | null;
  setDeleting: (progress: string | null) => void;
}>({ showFinal: () => {}, deleting: null, setDeleting: () => {} });

/** Any checkout action can outlive the card, including when a peer dismisses the other rows. */
export function CleanupResults({ children, onOpenArchive }: { children: ReactNode; onOpenArchive: (key: string) => void }) {
  const [result, setResult] = useState<FinalResult | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const click = useClickToDismiss();
  const dismiss = () => setResult(null);
  const openArchive = (key: string) => {
    dismiss();
    onOpenArchive(key);
  };
  return <CheckoutResultsContext.Provider value={{ showFinal: setResult, openArchive, deleting, setDeleting }}>
    {children}
    {result && <div className="wt-checkout-result" role="status" {...click(dismiss)}>
      {typeof result === "string" ? result : "deleted" in result ? <Deletion result={result} /> : <Batch receipt={result} />}
      <Tooltip label={typeof result === "object" && "deleted" in result ? "Dismiss this notice. Cleanup history keeps each attempt, not the skipped worktrees"
        : "Dismiss this notice and keep the result in Cleanup history"}>
        <button type="button" className="btn btn-ghost" onClick={dismiss}>Dismiss</button>
      </Tooltip>
    </div>}
  </CheckoutResultsContext.Provider>;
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
  const { showFinal, deleting, setDeleting } = useContext(CheckoutResultsContext);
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

  async function cleanupCheckout(id: string, action: "save" | "delete") {
    const info = state.issues.find(issue => issue.id === id)?.recovery;
    if (busy || deleting || pending || !info?.checkout) return;
    setBusy(true);
    setResult(null);
    setProgress(action === "save" ? "Checking and saving local files…" : "Checking the worktree before deletion…");
    try {
      const review = await prepareCleanup(action, [{ id, generation: info.generation }], undefined, info.checkout.revision);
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
   * the same reviewed request as Delete worktree, so each still passes the daemon's own checks. The list is frozen at the
   * click: a case flagged meanwhile is never included, and one that changed is refused and named.
   */
  async function deleteCheckouts(ids: readonly string[]) {
    const cases = state.issues.filter(issue => ids.includes(issue.id));
    const targets = cases.filter(isIssueDeletable).flatMap(({ id, label, recovery }) =>
      recovery?.checkout ? [{ id, label, generation: recovery.generation, revision: recovery.checkout.revision }] : []);
    if (busy || deleting || pending || !targets.length) return;
    setBusy(true);
    setResult(null);
    const summary: DeletionSummary = { deleted: 0, freedBytes: 0, uncertain: [], kept: [] };
    for (const [index, { id, label, generation, revision }] of targets.entries()) {
      setDeleting(`Deleting ${index + 1} of ${worktrees(targets.length)}…`);
      const keep = (reason: string) => summary.kept.push({ id, label, reason });
      try {
        const review = await prepareCleanup("delete", [{ id, generation }], undefined, revision);
        const target = review.targets[0]!;
        if (target.outcome !== "ready") {
          keep(cleanupReasons[target.reason]);
          continue;
        }
        const receipt = await executeCleanup(review);
        const done = typeof receipt === "object" ? receipt?.targets[0] : undefined;
        if (done && (done.outcome === "removed" || done.outcome === "returned" || done.outcome === "absent")) {
          summary.deleted++;
          summary.freedBytes += done.freedBytes ?? 0;
        } else if (receipt === "rejected") {
          keep(cleanupReasons.changed);
        } else if (!done || done.outcome === "pending" || done.outcome === "running" || done.outcome === "uncertain") {
          summary.uncertain.push({ id, label, target: done });
        } else {
          keep(cleanupReasons[done.reason]);
        }
      } catch {
        keep("Couldn’t prepare this worktree. Refresh and review the current case.");
      }
    }
    for (const issue of cases) {
      if (!isIssueDeletable(issue)) summary.kept.push({ id: issue.id, label: issue.label, reason: cleanupReasons[ordinaryCleanupBlocker(issue)] });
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
    run, cleanupCheckout, deleteCheckouts, progress: deleting ?? progress, deleting: deleting !== null, shown, setResult, page, active, lastCheck, waitingTip, pending: !!pendingId, setChecking: setBusy,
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
