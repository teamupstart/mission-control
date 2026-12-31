import { useState } from "react";
import type { EmptyPoolOrdinalView } from "@shared/worktrees.ts";
import { counted } from "../../lib/worktree-action-copy.ts";
import { heldByHibernatedTask, stopsRunningTask, type RepositorySummary } from "../../lib/worktree-view.ts";
import type { WorktreeActions } from "../../useWorktreeActions.ts";
import type { WorktreesState } from "../../useWorktrees.ts";
import { Tooltip } from "../Tooltip.tsx";
import { ActionMenu, type MenuAction } from "./ActionMenu.tsx";
import { RepositoryCounts, RepositoryMeter, TabStrip } from "./parts.tsx";
import { RepositorySettings } from "./RepositorySettings.tsx";
import { WorktreeTable } from "./WorktreeTable.tsx";

const VIEWS = [
  { id: "worktrees", label: "Worktrees", tooltip: "See this repository's worktrees and act on them" },
  { id: "settings", label: "Repository settings", tooltip: "Set a limit, kept paths and a setup command for this repository alone" },
] as const;

/** The repository chosen in the list: its state, the one cleanup worth offering, and its worktrees. */
export function RepositoryDetail({ summary, emptyFolders, overridden, actions, updateConfig }: {
  summary: RepositorySummary;
  /** Empty folders deleted worktrees left behind; null while leftover folders are switched off. */
  emptyFolders: readonly EmptyPoolOrdinalView[] | null;
  overridden: boolean;
  actions: WorktreeActions;
  updateConfig: WorktreesState["updateConfig"];
}): React.JSX.Element {
  const [view, setView] = useState<(typeof VIEWS)[number]["id"]>("worktrees");
  const { repo, safe, safeOver, over } = summary;
  const total = repo.slots.length;
  const hibernated = repo.slots.filter(heldByHibernatedTask).length;
  const running = new Set(repo.slots.filter(stopsRunningTask).map((slot) => slot.owner!.key.replace(/:\d+$/, ""))).size;
  const clean = (source: HTMLButtonElement) => actions.request({ action: "prune", poolId: repo.id, mode: "safe" }, source);
  const menu: MenuAction[] = [
    { label: "Recheck status…", note: "Compares this list with what is on disk. Deletes nothing",
      tooltip: "Review rechecking every worktree in this repository", run: (source) => actions.request({ action: "reconcile", poolId: repo.id }, source) },
    ...(total > 0 ? [{ label: "Delete unused worktrees…", note: "Only those with nothing unsaved or unmerged",
      tooltip: "Review which unused worktrees are safe to delete", run: clean }] : []),
    ...(emptyFolders?.length ? [{ label: `Remove ${counted(emptyFolders.length, "empty folder")}…`, note: "Left behind by deleted worktrees. Nothing is in them",
      tooltip: "Review removing empty folders that no worktree uses",
      run: (source: HTMLButtonElement) => actions.request({ action: "removeEmptyOrdinals", poolId: repo.id }, source) }] : []),
    ...(total > 0 && hibernated === 0 ? [{ label: `Delete all ${counted(total, "worktree")}…`, danger: true,
      note: running > 0 ? `Stops ${counted(running, "task")} first. Your main checkout stays` : "Your main checkout is not touched",
      tooltip: "Review every worktree in this repository before deleting them all",
      run: (source: HTMLButtonElement) => actions.request({ action: "destroy", target: { kind: "pool", poolId: repo.id } }, source) }] : []),
  ];
  const id = `wtv-${repo.id}`;
  return (
    <section className="wtv-detail" aria-label={repo.name}>
      <header className="wtv-head">
        <div>
          <h3>{repo.name}</h3>
          <code>{repo.root}</code>
        </div>
        {safe > 0 && (
          <Tooltip label="Review deleting the worktrees here with nothing unsaved or unmerged in them">
            <button className="btn" type="button" onClick={(event) => clean(event.currentTarget)}>Delete {safe} unused…</button>
          </Tooltip>
        )}
        <ActionMenu label={`More actions for ${repo.name}`} title={repo.name} actions={menu} />
      </header>
      <div className="wtv-summary">
        <RepositoryMeter summary={summary} />
        <span className="wtv-counts"><RepositoryCounts summary={summary} /> · limit <b>{repo.policy.maxSlots}</b></span>
        <TabStrip tabs={VIEWS} active={view} onSelect={setView} label={`${repo.name} views`} idPrefix={id}
          className="display-sibling-nav" tabClassName="display-sibling-tab" />
      </div>
      {repo.status === "unavailable" && (
        <p className="wtv-banner" role="status">Mission Control could not confirm this repository&rsquo;s worktrees are its own, so it is leaving them alone. What you see may be out of date.</p>
      )}
      {repo.reconciliationError && <p className="wtv-banner" role="status">The last check found a problem: {repo.reconciliationError}</p>}
      {over > 0 && (
        <div className="wtv-banner">
          <span><b>{over} over the limit of {repo.policy.maxSlots}.</b> {safeOver > 0 ? "Nothing is deleted until you choose." : "The extra worktrees are in use or have work in them, so none is ready to delete."}</span>
          <Tooltip label="Review deleting only unused worktrees above the limit">
            <button className="btn btn-sm" type="button" onClick={(event) => actions.request({ action: "prune", poolId: repo.id, mode: "rightSize" }, event.currentTarget)}>
              {safeOver === 0 ? "Check again…" : safeOver >= over ? `Delete ${safeOver} to get under it…` : `Delete ${safeOver} of them…`}
            </button>
          </Tooltip>
        </div>
      )}
      <div role="tabpanel" id={`${id}-panel-${view}`} aria-labelledby={`${id}-tab-${view}`} className="wtv-panel">
        {view === "settings" ? <RepositorySettings repo={repo} overridden={overridden} updateConfig={updateConfig} />
          : total === 0 ? <div className="wt-state"><p><strong>No worktrees yet.</strong> Mission Control creates one the next time a task needs it in {repo.name}.</p></div>
            : <WorktreeTable name={repo.name} slots={repo.slots} left={summary.left} actions={actions} />}
        {view === "worktrees" && repo.rebuildNotice && (
          <p className="wtv-note" role="status">{repo.rebuildNotice.count} worktrees were rebuilt automatically in the last day. Nothing needs doing.</p>
        )}
      </div>
    </section>
  );
}
