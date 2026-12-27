import { useContext, useEffect, useState } from "react";
import {
  cleanupReasons, WORKTREE_CLEANUP_HISTORY_PAGE_SIZE, type CleanupReceipt, type CleanupTargetResult, type WorktreeCleanupAttentionState,
} from "@shared/worktree-automatic-cleanup.ts";
import { checkOrdinaryCleanup, readCleanupHistory, readCleanupReceipt } from "../lib/api.ts";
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

function Batch({ receipt }: { receipt: CleanupReceipt }) {
  const summary = Object.entries(cleanupOutcomes).flatMap(([key, text]) => {
    const count = receipt.targets.filter(t => t.outcome === key).length;
    return count ? [count + " " + text] : [];
  }).join(", ");
  return <div className="wt-case-details">
    <strong>{receipt.action === "force" && "Force removal · "}{new Date(receipt.startedAt).toLocaleString()} · {summary}</strong>
    {receipt.targets.map(t => <div key={t.id}>
      <code>{t.path || "Path unknown"}</code>
      {t.record && <div>{t.record}</div>}
      {t.archiveIds?.map(id => <div key={id}>Archive {id}{t.recoverableArchiveIds?.includes(id) && " · Review archive recovery in Cleanup cases"}</div>)}
      {t.stagingPath && <div>Recovery location <code>{t.stagingPath}</code></div>}
      <div>{cleanupOutcomes[t.outcome]} · {presence[t.presence]}{t.freedBytes !== null && " · " + formatBytes(t.freedBytes) + " freed"}</div>
      {t.outcome !== "pending" && t.outcome !== "running" && <span>{cleanupReasons[t.reason]}</span>}
    </div>)}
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
    {page?.items.map(item => <div key={item.requestId} className="wt-case"><Batch receipt={item} /></div>)}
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
  const page = useHistory(enabled ? state.revision ?? state.receiptRevision ?? 0 : undefined, 0);
  const [result, setResult] = useState<CleanupReceipt | string | null>(null);
  const [checking, setChecking] = useState(false);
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
    if (busy || !targets.length) return;
    setChecking(true);
    setBusy(true);
    setResult(null);
    try {
      const response = await checkOrdinaryCleanup(targets);
      setResult(response === "rejected" ? "Review changed. Check the current selection again."
        : response ?? unknownOutcome);
    } catch {
      setResult("Couldn’t prepare cleanup. Refresh and review the current cases.");
    } finally {
      setChecking(false);
      setBusy(false);
    }
  }

  /** The newest saved result for one case. History is newest first. */
  const lastCheck = (id: string): CleanupTargetResult | undefined => {
    for (const item of page?.items ?? []) {
      const target = item.targets.find(t => t.id === id);
      if (target) return target;
    }
    return undefined;
  };

  return { run, checking, result, setResult, page, lastCheck, pending: !!pendingId, setChecking: setBusy };
}

/** What the last check did, beside the buttons that ran it. */
export function CleanupOutcome({ checks, state }: { checks: ReturnType<typeof useCleanupChecks>; state: WorktreeCleanupAttentionState }) {
  const { checking, result, setResult, page, pending } = checks;
  const click = useClickToDismiss();
  const dismiss = () => setResult(null);
  const visible = new Set(state.issues.map(i => i.id));
  const latest = page?.items.find(item => item.targets.some(t => visible.has(t.id)));
  return checking ? <p role="status">Checking worktrees…</p> : result ?
    <div className="wt-case wt-dock-scroll" role="status" {...click(pending ? undefined : dismiss)}>
      {typeof result === "string" ? result : <Batch receipt={result} />}
      {!pending && <Tooltip label="Hide this result and keep its history">
        <button className="btn" type="button" onClick={dismiss}>Dismiss result</button>
      </Tooltip>}
    </div> : latest ? <details className="wt-dock-scroll">
      <Tooltip label="Show or hide the last cleanup results">
        <summary>Last cleanup attempt · {new Date(latest.startedAt).toLocaleString()}</summary>
      </Tooltip>
      <Batch receipt={latest} />
    </details> : page === null ? <p>Last outcome unknown. Check Cleanup history in Worktrees.</p> : null;
}
