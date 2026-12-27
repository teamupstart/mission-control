import { useMemo, useState } from "react";
import type { WorktreeInventory } from "@shared/worktrees.ts";
import { counted, locateWorktrees } from "../../lib/worktree-action-copy.ts";
import { BULK_SELECTION_LIMIT } from "../../lib/worktree-selection.ts";
import {
  matchesFilter, matchesSearch, sortRepositories, summarizeRepository, type LeftForPerson, type RepositoryFilter,
} from "../../lib/worktree-view.ts";
import type { WorktreeActions } from "../../useWorktreeActions.ts";
import type { WorktreesState } from "../../useWorktrees.ts";
import { Tooltip } from "../Tooltip.tsx";
import { RepositoryDetail } from "./RepositoryDetail.tsx";
import { RepositoryList } from "./RepositoryList.tsx";

/** What is ticked, across every repository, and the one action it is for. */
function SelectionBar({ inventory, actions }: { inventory: WorktreeInventory; actions: WorktreeActions }): React.JSX.Element | null {
  const { selected, unavailable, refused } = actions;
  if (selected.size === 0) return null;
  const byId = locateWorktrees(inventory);
  const names = [...new Set([...selected].flatMap((id) => byId.get(id)?.repo.name ?? []))].sort();
  return (
    <div className="wtv-selection" role="region" aria-label="Selected worktrees">
      <span>
        <b>{selected.size} selected</b>
        {names.length > 0 && <> in {names.length > 3 ? `${names.length} repositories` : names.join(", ")}</>}
        {unavailable > 0 && <em>{unavailable} can no longer be deleted</em>}
        {selected.size >= BULK_SELECTION_LIMIT && (
          <em>{BULK_SELECTION_LIMIT} is the most you can delete at once{refused > 0 ? `, so ${counted(refused, "worktree was", "worktrees were")} not added` : ""}</em>
        )}
      </span>
      <Tooltip label="Clear the selection. Deletes nothing">
        <button className="btn btn-ghost" type="button" onClick={actions.clearSelection}>Clear</button>
      </Tooltip>
      <Tooltip label="Review exactly these worktrees before deleting them">
        <button className="btn btn-danger" type="button"
          onClick={(event) => actions.request({ action: "destroy", target: { kind: "slots", slotIds: [...selected] } }, event.currentTarget)}>
          Delete {counted(selected.size, "worktree")}…
        </button>
      </Tooltip>
    </div>
  );
}

/** Repositories on the left, the chosen one on the right. */
export function RepositoriesTab({ inventory, left, actions, leftoversShown, filter, onFilter, updateConfig }: {
  inventory: WorktreeInventory;
  left: LeftForPerson;
  actions: WorktreeActions;
  leftoversShown: boolean;
  /** Owned by the page, so the Cleanup tab can open this one already filtered. */
  filter: RepositoryFilter;
  onFilter: (next: RepositoryFilter) => void;
  updateConfig: WorktreesState["updateConfig"];
}): React.JSX.Element {
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<string | null>(null);
  const summaries = useMemo(
    () => sortRepositories(inventory.repositories.map((repo) => summarizeRepository(repo, actions.pendingBySlot, left))),
    [inventory, actions.pendingBySlot, left],
  );
  if (summaries.length === 0) {
    return (
      <div className="wt-state" data-anchor="worktrees/native-pools">
        <p><strong>No worktrees yet.</strong> A worktree is a separate copy of a repository that a task works in. Mission Control creates the first one when a task needs it.</p>
      </div>
    );
  }
  const visible = (nextQuery: string, nextFilter: RepositoryFilter) => summaries
    .filter((summary) => matchesSearch(summary, nextQuery) && matchesFilter(summary, nextFilter));
  // The chosen repository stays open while its own state changes, so deleting its last unused
  // worktree never swaps the page underneath. Only typing or filtering moves on from it.
  const current = summaries.find((summary) => summary.repo.id === chosen) ?? visible(query, filter)[0] ?? summaries[0]!;
  // The one opened by default is held the same way, or the first read after an action could re-sort it away.
  if (chosen !== current.repo.id) setChosen(current.repo.id);
  function narrow(nextQuery: string, nextFilter: RepositoryFilter): void {
    const shown = visible(nextQuery, nextFilter);
    if (shown.length > 0 && !shown.some((summary) => summary.repo.id === current.repo.id)) setChosen(shown[0]!.repo.id);
    else setChosen(current.repo.id);
  }
  const { repo } = current;
  return (
    <>
      <div className="wtv-split">
        <RepositoryList summaries={summaries} query={query} filter={filter} selectedId={repo.id}
          onQuery={(next) => { setQuery(next); narrow(next, filter); }}
          onFilter={(next) => { onFilter(next); narrow(query, next); }}
          onSelect={setChosen} />
        <RepositoryDetail key={repo.id} summary={current} actions={actions} updateConfig={updateConfig}
          overridden={Boolean(inventory.config.repositories[repo.commonDirectory])}
          emptyFolders={leftoversShown && inventory.leftovers
            ? inventory.leftovers.emptyOrdinals.filter((entry) => entry.poolId === repo.id && !actions.pendingPaths.has(entry.path))
            : null} />
      </div>
      <SelectionBar inventory={inventory} actions={actions} />
    </>
  );
}
