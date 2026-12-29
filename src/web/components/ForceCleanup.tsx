import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  cleanupReasons, ordinaryCleanupBlocker, type CleanupReceipt, type CleanupReview, type WorktreeCleanupAttentionState,
} from "@shared/worktree-automatic-cleanup.ts";
import { cancelCleanupReview, executeCleanup, prepareCleanup, readForceChoices } from "../lib/api.ts";
import { Overlay, OVERLAY_IDS } from "./Overlay.tsx";
import { Tooltip } from "./Tooltip.tsx";

function Confirmation({ review, cancel, confirm, running }: {
  review: CleanupReview; cancel: () => void; confirm: () => void; running: boolean;
}) {
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setExpired(true), Math.max(0, review.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [review]);
  const count = review.targets.filter(t => t.outcome === "ready").length;
  const title = "Permanently remove " + count + (count === 1 ? " worktree" : " worktrees");
  return createPortal(<Overlay id={OVERLAY_IDS.worktreeAction} onClose={cancel} closable={!running}
    className="modal wt-force-modal" role="dialog" ariaLabel={title + "?"} ariaModal>
    <header className="modal-head"><h3>{title}?</h3></header>
    <div className="modal-body">
      <p>This deletes each listed checkout and everything inside it, including staged, unstaged, untracked and ignored files. Local settings and secrets may be lost. Detached commits may become unreachable. Nothing goes to the holding area. There is no Undo. Branches, remotes and the main checkout stay in place. Unsafe or changed worktrees will be skipped.</p>
      <strong>{review.targets.length} selected · {count} eligible · {review.targets.length - count} skipped</strong>
      {review.targets.map(t => <div className="wt-case wt-case-details" key={t.id}>
        <strong>{t.outcome === "ready" ? "Remove" : "Skip"} · {t.repository ?? "Repository unknown"}</strong>
        <code>{t.path}</code>
        {t.loss ? <span>{t.loss.branch ?? "Detached HEAD"} · {t.loss.files ?? "Unknown"} files · {t.loss.ignored ?? "Unknown"} ignored · {t.loss.unpublished ?? "Unknown"} unpublished commits
          {t.loss.unlock && " · Removes the managed lock"}{t.loss.heldCopy && " · Deletes the held copy"}</span>
          : <span>{cleanupReasons[t.reason]}</span>}
      </div>)}
    </div>
    <footer className="modal-foot">
      {running ? <strong role="status">Removing reviewed worktrees…</strong> : <>
        {expired && <span role="alert">Review expired. Cancel and review again.</span>}
        <Tooltip label="Close without removing worktrees">
          <button className="btn" type="button" onClick={cancel}>Cancel</button>
        </Tooltip>
        <Tooltip label="Permanently delete only the eligible worktrees listed above">
          <button className="btn btn-danger" type="button" disabled={!count || expired} onClick={confirm}>{title}</button>
        </Tooltip>
      </>}
    </footer>
  </Overlay>, document.body);
}

/**
 * The card's action row for its selection, and under it what force removal can reach, with why the
 * rest cannot be deleted here. Force removal is offered only where the storage allows it, and keeps
 * its own selection: a case ticked in the list is never carried into it.
 */
export function ForceCleanup({ state, busy, setBusy, report, summary, notes, children }: {
  state: WorktreeCleanupAttentionState; busy: boolean; setBusy: (busy: boolean) => void;
  report: (result: CleanupReceipt | string | null) => void;
  /** What is selected for the ordinary actions, at the start of the row. Null while nothing is. */
  summary: ReactNode;
  /** What the actions do. */
  notes: ReactNode;
  /** The ordinary actions, after the force one. */
  children: ReactNode;
}) {
  const [choices, setChoices] = useState<Awaited<ReturnType<typeof readForceChoices>>>([]);
  const [selection, setSelection] = useState<string[]>([]);
  const [review, setReview] = useState<CleanupReview>();
  const [running, setRunning] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const pending = useRef<CleanupReview | "preparing" | null>(null);
  // The card can outlive inspection mode. A confirmed execution owns busy until it settles.
  const abandonReview = useEffectEvent(() => {
    const abandoned = pending.current;
    if (!abandoned) return;
    pending.current = null;
    setBusy(false);
    if (abandoned !== "preparing") void cancelCleanupReview(abandoned);
  });
  useEffect(() => () => abandonReview(), []);
  useEffect(() => {
    let stale = false;
    void readForceChoices().then(rows => {
      if (stale) return;
      setChoices(rows);
      setSelection(prev => prev.filter(id => rows.some(r => r.id === id && !r.blocker)));
    });
    return () => { stale = true; };
  }, [state.revision]);
  // Until the daemon answers for a case, or when it cannot, the case is not eligible.
  const rows = state.issues.filter(issue => !issue.recovery?.checkout).map(issue => {
    const choice = choices.find(c => c.id === issue.id && c.generation === issue.recovery?.generation);
    return { issue, blocker: choice ? choice.blocker : ordinaryCleanupBlocker(issue) };
  });
  const eligible = rows.filter(row => row.blocker === null);
  const targets = eligible.flatMap(({ issue }) => selection.includes(issue.id) && issue.recovery
    ? [{ id: issue.id, generation: issue.recovery.generation }] : []);
  // The case's own blocker, which its details and the notice after a delete also give.
  const reasons = [...new Set(rows.map(row => ordinaryCleanupBlocker(row.issue)))];
  const undeletable = `${rows.length} can’t be deleted here.`;

  async function prepare() {
    if (busy || !targets.length) return;
    pending.current = "preparing";
    setBusy(true);
    try {
      const next = await prepareCleanup("force", targets);
      if (!pending.current) return void cancelCleanupReview(next);
      pending.current = next;
      setReview(next);
    } catch {
      if (!pending.current) return;
      pending.current = null;
      report("Couldn’t prepare force removal. Check the current cases again.");
      setBusy(false);
    }
  }

  function close() {
    if (pending.current && pending.current !== "preparing") void cancelCleanupReview(pending.current);
    pending.current = null;
    setReview(undefined);
    setBusy(false);
    requestAnimationFrame(() => opener.current?.focus());
  }

  async function confirm() {
    const approved = pending.current;
    if (!approved || approved === "preparing" || approved.expiresAt <= Date.now()) return;
    pending.current = null;
    setRunning(true);
    try {
      const result = await executeCleanup(approved);
      report(result === "rejected" ? "Review changed. Review the selection again."
        : result ?? "Outcome unknown. Check Cleanup history in Worktrees.");
    } finally {
      setSelection([]);
      setRunning(false);
      close();
    }
  }

  return <>
    {(summary || eligible.length > 0) && <div className="wt-dock-row">
      {summary}
      <span className="inbox-spacer" />
      {eligible.length > 0 && <Tooltip label="Review the selected paths and what will be lost">
        <button className="btn btn-danger-ghost" type="button" ref={opener} disabled={busy || !targets.length}
          onClick={() => void prepare()}>Force remove selected…</button>
      </Tooltip>}
      {children}
    </div>}
    <div className="wt-dock-notes">
      {notes}
      {rows.length > 0 && !eligible.length && (reasons.length > 1 ? <details className="wt-dock-scroll">
        <Tooltip label="Show each reason and the paths it affects">
          <summary>{undeletable} See the {reasons.length} reasons</summary>
        </Tooltip>
        <ul>{reasons.map(reason => {
          const affected = rows.filter(row => ordinaryCleanupBlocker(row.issue) === reason);
          return <li key={reason}>
            <strong>{cleanupReasons[reason]} ({affected.length})</strong>
            {affected.map(({ issue }) => <code key={issue.id}>{issue.path || issue.label}</code>)}
          </li>;
        })}</ul>
      </details> : <span>{undeletable} {cleanupReasons[reasons[0]!]}</span>)}
    </div>
    {eligible.length > 0 && <div className="wt-force wt-dock-scroll">
      <Tooltip label="Select all eligible worktrees on this page for review">
        <label>
          <input type="checkbox" checked={targets.length === eligible.length} disabled={busy}
            onChange={e => setSelection(e.target.checked ? eligible.map(r => r.issue.id) : [])} />
          Select all eligible for force removal ({eligible.length})
        </label>
      </Tooltip>
      {rows.map(({ issue, blocker }) => <Tooltip key={issue.id}
        label={blocker === null ? "Include this worktree in the force removal review" : cleanupReasons[blocker]}>
        <label>
          <input type="checkbox" aria-label={"Force remove " + issue.path} disabled={busy || blocker !== null}
            checked={targets.some(t => t.id === issue.id)}
            onChange={e => setSelection(e.target.checked ? [...selection, issue.id] : selection.filter(id => id !== issue.id))} />
          <code>{issue.path}</code>{blocker && " · " + cleanupReasons[blocker]}
        </label>
      </Tooltip>)}
    </div>}
    {review && <Confirmation review={review} cancel={close} confirm={() => void confirm()} running={running} />}
  </>;
}
