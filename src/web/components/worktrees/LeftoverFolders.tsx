import type { LeftoverCheckoutKind, WorktreeLeftoversView } from "@shared/worktrees.ts";
import { leftoverRootsComplete } from "@shared/worktrees.ts";
import { formatBytes } from "../../lib/format.ts";
import { counted } from "../../lib/worktree-action-copy.ts";
import { BULK_SELECTION_LIMIT } from "../../lib/worktree-selection.ts";
import type { WorktreeActions } from "../../useWorktreeActions.ts";
import { Tooltip } from "../Tooltip.tsx";

const KINDS: Record<LeftoverCheckoutKind, string> = {
  empty: "Empty folder",
  residue: "Files left behind, not a Git checkout",
  orphaned: "Its repository no longer knows about it",
  "unknown-repository": "From a repository Mission Control does not know",
  registered: "Git still lists it as a worktree",
  unreadable: "Could not be read",
};

function name(path: string): string {
  return path.split("/").filter(Boolean).at(-1) ?? path;
}

/** Folders and Git records that no task or check owns. Every removal is reviewed first. */
export function LeftoverFolders({ leftovers, actions }: { leftovers: WorktreeLeftoversView; actions: WorktreeActions }): React.JSX.Element {
  const removable = leftovers.entries.filter((entry) => entry.removable && !actions.pendingPaths.has(entry.path));
  // One request names at most this many; a longer list goes in batches.
  const batch = removable.slice(0, BULK_SELECTION_LIMIT);
  const gone = leftovers.registrations.filter((entry) => entry.removable);
  const goneBatch = gone.slice(0, BULK_SELECTION_LIMIT);
  const partial = Object.values(leftovers.roots);
  const nothing = leftovers.entries.length === 0 && leftovers.registrations.length === 0 && leftoverRootsComplete(leftovers);
  const size = leftovers.bytes > 0 ? `${leftovers.unmeasured > 0 ? "at least " : ""}${formatBytes(leftovers.bytes)}` : null;
  return (
    <section className="wtv-block" data-anchor="worktrees/leftovers" aria-label="Leftover folders">
      <header>
        <div>
          <h3>Leftover folders {leftovers.entries.length > 0 && <small>{leftovers.entries.length}{size && `, ${size}`}</small>}</h3>
          <p className="wtv-note">They belong to no task or check. Files Git does not have are archived to the library before anything is deleted.</p>
        </div>
        {removable.length > 1 && (
          <Tooltip label={removable.length > batch.length ? `Review the first ${batch.length}. The rest follow in the next batch` : "Review deleting every leftover folder that can be deleted"}>
            <button className="btn btn-sm" type="button" onClick={(event) => actions.request({ action: "removeLeftovers", entries: batch.map((entry) => entry.id) }, event.currentTarget)}>
              {removable.length > batch.length ? `Delete ${batch.length} of ${removable.length}…` : `Delete all ${removable.length}…`}
            </button>
          </Tooltip>
        )}
      </header>
      {partial.includes("unreadable") && <p className="wtv-banner">One of the folders worktrees are kept in could not be read, so some leftovers may be missing here.</p>}
      {partial.includes("truncated") && <p className="wtv-note">There are too many to list at once. Delete some, then refresh to see the rest.</p>}
      {nothing && <p className="wtv-empty">Nothing is left over.</p>}
      {leftovers.entries.length > 0 && (
        <ul className="wtv-list" aria-label="Leftover folders">
          {leftovers.entries.map((entry) => {
            const pending = actions.pendingPaths.has(entry.path);
            return (
              <li key={entry.id}>
                <span className="wtv-list-main">
                  <Tooltip label={entry.path}><span>{entry.name}</span></Tooltip>
                  <small>{entry.note ?? KINDS[entry.kind]}{entry.repository && `. From ${name(entry.repository)}`}</small>
                </span>
                <span className="wtv-list-size">{entry.diskBytes === null ? "Measuring" : formatBytes(entry.diskBytes)}</span>
                {pending ? <span className="wtv-note">Waiting to be deleted</span> : entry.removable ? (
                  <Tooltip label="Review deleting this folder">
                    <button className="btn btn-ghost btn-sm" type="button" aria-label={`Delete ${entry.name}…`} onClick={(event) => actions.request({ action: "removeLeftovers", entries: [entry.id] }, event.currentTarget)}>Delete…</button>
                  </Tooltip>
                ) : <span className="wtv-note">Listed only</span>}
              </li>
            );
          })}
        </ul>
      )}
      {leftovers.registrations.length > 0 && (
        <details className="wtv-more">
          <Tooltip label="Show worktrees that Git still lists although their folders are gone">
            <summary>{counted(leftovers.registrations.length, "missing worktree")} still in Git&rsquo;s list</summary>
          </Tooltip>
          <p>Their folders are already gone. Removing them from the list deletes no files, branches or commits.</p>
          <ul className="wtv-list" aria-label="Missing worktrees in Git's list">
            {leftovers.registrations.map((entry) => (
              <li key={entry.id}>
                <span className="wtv-list-main">
                  <Tooltip label={entry.path}><span>{entry.name}</span></Tooltip>
                  <small>{entry.note ?? `In ${name(entry.repository)}`}</small>
                </span>
                {entry.removable && (
                  <Tooltip label="Review removing this entry from Git's list">
                    <button className="btn btn-ghost btn-sm" type="button" aria-label={`Remove ${entry.name} from Git's list…`}
                      onClick={(event) => actions.request({ action: "pruneRegistrations", registrationIds: [entry.id] }, event.currentTarget)}>Remove…</button>
                  </Tooltip>
                )}
              </li>
            ))}
          </ul>
          {gone.length > 1 && (
            <Tooltip label="Review removing these entries from Git's list">
              <button className="btn btn-sm" type="button" onClick={(event) => actions.request({ action: "pruneRegistrations", registrationIds: goneBatch.map((entry) => entry.id) }, event.currentTarget)}>
                {gone.length > goneBatch.length ? `Remove ${goneBatch.length} of ${gone.length}…` : `Remove all ${gone.length}…`}
              </button>
            </Tooltip>
          )}
        </details>
      )}
    </section>
  );
}
