import { useState } from "react";
import { SWEEP_CLASSES, totalReclaimed, type AutomaticCleanupView, type SweepClass, type SweepSummary } from "@shared/worktree-automatic-cleanup.ts";
import type { WorktreeInventory } from "@shared/worktrees.ts";
import { restoreHeldCheckout, runAutomaticCleanup } from "../../lib/api.ts";
import { formatBytes, relativeTime } from "../../lib/format.ts";
import { counted } from "../../lib/worktree-action-copy.ts";
import { WORKTREE_CLEANUP_ANCHOR } from "../../lib/worktree-view.ts";
import { useHeldCheckouts } from "../../useHeldCheckouts.ts";
import type { WorktreeActions } from "../../useWorktreeActions.ts";
import { CleanupCases } from "../CleanupCases.tsx";
import { CleanupHistoryPanel } from "../CleanupResults.tsx";
import { IgnoredEvidence } from "../IgnoredEvidence.tsx";
import { Tooltip } from "../Tooltip.tsx";
import { LeftoverFolders } from "./LeftoverFolders.tsx";
import { StatusLabel } from "./parts.tsx";

const CLASS_WORDS: Record<SweepClass, string> = {
  "task-checkout": "Finished tasks",
  "pool-lease": "Worktrees in Repositories",
  "check-residue": "Finished checks",
  leftover: "Leftover folders",
};

function lastRun(last: SweepSummary, now: number): React.JSX.Element {
  const total = totalReclaimed(last);
  const left = last.skipped.reduce((sum, skip) => sum + skip.count, 0);
  const when = relativeTime(last.finishedAt, now);
  return last.mode === "dry-run"
    ? <>Last preview <b>{when}</b>: would clean up <b>{total.count}</b> ({formatBytes(total.bytes)}) and leave <b>{left}</b> alone. Nothing was deleted.</>
    : <>Last run <b>{when}</b>: cleaned up <b>{total.count}</b> ({formatBytes(total.bytes)}), left <b>{left}</b> alone.</>;
}

function LeftAlone({ last, shownReasons, onShowAttention }: {
  last: SweepSummary;
  shownReasons: ReadonlySet<string>;
  onShowAttention: () => void;
}): React.JSX.Element {
  return (
    <section className="wtv-block" aria-label="Left alone last time">
      <header><h3>Left alone last time</h3></header>
      {last.skipped.length === 0 ? <p className="wtv-empty">Nothing was left alone.</p> : (
        <ul className="wtv-list" aria-label="Left alone last time">
          {last.skipped.map((skip) => (
            <li key={`${skip.class}:${skip.reason}`}>
              <StatusLabel status={skip.needsOperator ? { label: "Needs you", tone: "danger" } : { label: "Waiting", tone: "neutral" }} />
              <span className="wtv-list-main"><span>{skip.reason}</span><small>{CLASS_WORDS[skip.class]}, {skip.count}</small></span>
              {skip.needsOperator && skip.class === "pool-lease" && shownReasons.has(skip.reason) && (
                <Tooltip label="Open Repositories, showing only those that need attention">
                  <button className="btn btn-sm" type="button" onClick={onShowAttention}>Show</button>
                </Tooltip>
              )}
            </li>
          ))}
        </ul>
      )}
      {last.errors.length > 0 && <ul className="settings-error wt-sweep-errors">{last.errors.map((error) => <li key={error}>{error}</li>)}</ul>}
    </section>
  );
}

function goneIn(purgeAt: number, now: number): string {
  if (purgeAt <= now) return "Gone at the next cleanup";
  const hours = Math.max(1, Math.ceil((purgeAt - now) / 3_600_000));
  return `Gone for good in ${hours < 48 ? counted(hours, "hour") : counted(Math.round(hours / 24), "day")}`;
}

function RecentlyDeleted({ view, now, pending, onRestore }: {
  view: AutomaticCleanupView;
  now: number;
  pending: string | null;
  onRestore: (id: string) => void;
}): React.JSX.Element {
  const { items, remaining, loading, loadFailed, loadMore } = useHeldCheckouts(view);
  return (
    <section className="wtv-block" aria-label="Recently deleted">
      <header>
        <div>
          <h3>Recently deleted {view.heldTotal.count > 0 && <small>{view.heldTotal.count}, {formatBytes(view.heldTotal.bytes)}</small>}</h3>
          <p className="wtv-note">Folders automatic cleanup removed. Restore puts one back where it was, up to {counted(view.holdDays, "day")} after it was deleted.</p>
        </div>
      </header>
      {items.length === 0 ? <p className="wtv-empty">Nothing to restore.</p> : (
        <ul className="wtv-list" aria-label="Recently deleted folders">
          {items.map((item) => (
            <li key={item.id}>
              <span className="wtv-list-main">
                <Tooltip label={item.originalPath}><span>{item.originalPath.split("/").filter(Boolean).slice(-2).join("/")}</span></Tooltip>
                <small>Deleted {relativeTime(item.heldAt, now)}. {goneIn(item.purgeAt, now)}</small>
              </span>
              <span className="wtv-list-size">{item.bytes === null ? "" : formatBytes(item.bytes)}</span>
              <Tooltip label="Put this folder back where it was">
                <button className="btn btn-ghost btn-sm" type="button" aria-label={`Restore ${item.originalPath}`} disabled={pending !== null} onClick={() => onRestore(item.id)}>
                  {pending === `restore:${item.id}` ? "Restoring…" : "Restore"}
                </button>
              </Tooltip>
            </li>
          ))}
        </ul>
      )}
      {(remaining > 0 || loadFailed) && (
        <div className="wtv-list-more">
          <span className="wtv-note">{loadFailed ? "Older folders could not be loaded." : `Showing ${items.length} of ${view.heldTotal.count}, newest first.`}</span>
          <Tooltip label={loadFailed ? "Ask for the older folders again" : "Load older deleted folders"}>
            <button className="btn btn-ghost btn-sm" type="button" disabled={loading} onClick={loadMore}>{loading ? "Loading…" : loadFailed ? "Try again" : "Show more"}</button>
          </Tooltip>
        </div>
      )}
    </section>
  );
}

/** What automatic cleanup did and left, what is left over, and what can still be put back. */
export function CleanupTab({ inventory, automatic, leftoversShown, actions, refresh, shownReasons, onShowAttention, onOpenSettings, now = Date.now() }: {
  inventory: WorktreeInventory;
  /** Whether automatic cleanup is switched on as a feature; its own mode is in the view. */
  automatic: boolean;
  leftoversShown: boolean;
  actions: WorktreeActions;
  refresh: () => Promise<void>;
  /** Why worktrees were left, for each reason Repositories lists one under Needs attention. */
  shownReasons: ReadonlySet<string>;
  onShowAttention: () => void;
  onOpenSettings: () => void;
  now?: number;
}): React.JSX.Element {
  const [pending, setPending] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const view = automatic ? inventory.automaticCleanup ?? null : null;
  const leftovers = leftoversShown ? inventory.leftovers ?? null : null;

  async function act(label: string, run: () => Promise<{ ok: boolean; error?: string }>): Promise<void> {
    setPending(label);
    setFailure(null);
    const result = await run();
    if (!result.ok) setFailure(result.error ?? "That did not work. Try again.");
    await refresh();
    setPending(null);
  }

  return (
    <div className="wtv-stack">
      <div className="wtv-lastrun" data-anchor={WORKTREE_CLEANUP_ANCHOR}>
        {!automatic ? <p>Automatic cleanup is turned off in Settings &gt; Feature flags.</p>
          : !view ? <p>Could not read what automatic cleanup last did. Refresh to try again.</p>
            : view.mode === "off" ? (
              <>
                <p>Automatic cleanup is off, so leftover folders stay until you delete them. {inventory.config.automaticCleanup.pauseRetention
                  ? "Finished tasks keep their worktrees too."
                  : `A finished task's worktree is still freed after ${counted(inventory.config.taskRetentionDays, "day")}.`}</p>
                <Tooltip label="Open the Settings tab, where automatic cleanup is turned on">
                  <button className="btn btn-sm" type="button" onClick={onOpenSettings}>Change in Settings</button>
                </Tooltip>
              </>
            ) : (
              <>
                <p role="status">{view.last ? lastRun(view.last, now) : "Automatic cleanup has not run yet. It runs after tasks finish."}</p>
                <Tooltip label={view.mode === "dry-run" ? "Check what would be cleaned up now. Deletes nothing" : "Clean up finished tasks and leftovers that pass every safety check"}>
                  <button className="btn btn-sm" type="button" disabled={pending !== null} onClick={() => void act("run", runAutomaticCleanup)}>
                    {pending === "run" || view.running ? "Working…" : view.mode === "dry-run" ? "Preview now" : "Clean up now"}
                  </button>
                </Tooltip>
              </>
            )}
      </div>
      {failure && <p className="settings-error" role="alert">{failure}</p>}
      {view?.last && (
        <details className="wtv-more">
          <Tooltip label="Show totals by kind and for the last day"><summary>Totals</summary></Tooltip>
          <ul>
            {SWEEP_CLASSES.map((cls) => <li key={cls}>{CLASS_WORDS[cls]}: {view.last!.reclaimed[cls].count}, {formatBytes(view.last!.reclaimed[cls].bytes)}</li>)}
            <li>In the last 24 hours: {counted(view.day.sweeps, "run")}, {view.day.reclaimed.count} cleaned up ({formatBytes(view.day.reclaimed.bytes)}), {view.day.purged.count} gone for good ({formatBytes(view.day.purged.bytes)})</li>
          </ul>
        </details>
      )}
      {view?.last && <LeftAlone last={view.last} shownReasons={shownReasons} onShowAttention={onShowAttention} />}
      {leftovers && <LeftoverFolders leftovers={leftovers} actions={actions} />}
      {view && <RecentlyDeleted view={view} now={now} pending={pending} onRestore={(id) => void act(`restore:${id}`, () => restoreHeldCheckout(id))} />}
      {view && <IgnoredEvidence view={view} layout="split" pending={pending} act={act} refresh={refresh} now={now} />}
      {automatic && <CleanupCases note="Worktrees waiting for you to decide. They also appear in Inbox. Dismissing one there only hides it. Its files and any unfinished archive stay." />}
      {automatic && <CleanupHistoryPanel />}
    </div>
  );
}
