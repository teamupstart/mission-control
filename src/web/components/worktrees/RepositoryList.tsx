import { useRef } from "react";
import { Search } from "lucide-react";
import {
  matchesFilter, matchesSearch, type RepositoryFilter, type RepositorySummary,
} from "../../lib/worktree-view.ts";
import { Icon } from "../Icon.tsx";
import { Tooltip } from "../Tooltip.tsx";
import { RepositoryCounts, RepositoryMeter } from "./parts.tsx";

const FILTERS: Array<{ id: RepositoryFilter; label: string; tooltip: string }> = [
  { id: "all", label: "All", tooltip: "Show every repository that has worktrees" },
  { id: "safe", label: "Can clean up", tooltip: "Show repositories with unused worktrees that are safe to delete" },
  { id: "attention", label: "Needs attention", tooltip: "Show repositories over their limit, or with a worktree only you can sort out" },
];

/** Find a repository by typing or by what needs doing, then open it beside the list. */
export function RepositoryList({ summaries, query, filter, selectedId, onQuery, onFilter, onSelect }: {
  /** Every repository, already in the order the list shows them. */
  summaries: readonly RepositorySummary[];
  query: string;
  filter: RepositoryFilter;
  selectedId: string | null;
  onQuery: (next: string) => void;
  onFilter: (next: RepositoryFilter) => void;
  onSelect: (id: string) => void;
}): React.JSX.Element {
  const list = useRef<HTMLUListElement>(null);
  const found = summaries.filter((summary) => matchesSearch(summary, query));
  const visible = found.filter((summary) => matchesFilter(summary, filter));

  function focusRow(at: number): void {
    const rows = [...(list.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
    rows[Math.max(0, Math.min(rows.length - 1, at))]?.focus();
  }

  return (
    <div className="wtv-side" data-anchor="worktrees/native-pools">
      <label className="wtv-search">
        <Icon icon={Search} size="sm" />
        <input type="search" className="settings-search" placeholder="Find a repository" aria-label="Find a repository" value={query}
          onChange={(event) => onQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && query) {
              event.preventDefault();
              onQuery("");
            } else if (event.key === "ArrowDown") {
              event.preventDefault();
              focusRow(0);
            } else if (event.key === "Enter" && visible[0]) onSelect(visible[0].repo.id);
          }} />
      </label>
      <div className="wtv-filters" role="group" aria-label="Show repositories">
        {FILTERS.map((entry) => (
          <Tooltip key={entry.id} label={entry.tooltip}>
            <button type="button" className={`display-sibling-tab${entry.id === filter ? " is-active" : ""}`} aria-pressed={entry.id === filter}
              onClick={() => onFilter(entry.id)}>
              {entry.label} <small>{found.filter((summary) => matchesFilter(summary, entry.id)).length}</small>
            </button>
          </Tooltip>
        ))}
      </div>
      <ul className="wtv-repos" ref={list} aria-label="Repositories">
        {visible.map((summary, index) => (
          <li key={summary.repo.id}>
            <Tooltip label={summary.repo.root}>
              <button type="button" className="wtv-repo" aria-current={summary.repo.id === selectedId ? "true" : undefined}
                onClick={() => onSelect(summary.repo.id)}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                  event.preventDefault();
                  focusRow(index + (event.key === "ArrowDown" ? 1 : -1));
                }}>
                <span className="wtv-repo-name"><span>{summary.repo.name}</span><small>{summary.counted} of {summary.repo.policy.maxSlots}</small></span>
                <RepositoryMeter summary={summary} />
                <span className="wtv-repo-counts">
                  {summary.repo.status === "unavailable" && <span className="wtv-over">Could not be read · </span>}
                  {summary.over > 0 && <span className="wtv-over">{summary.over} over the limit · </span>}
                  <RepositoryCounts summary={summary} />
                </span>
              </button>
            </Tooltip>
          </li>
        ))}
        {visible.length === 0 && (
          <li className="wtv-none">
            {query ? `No repository matches "${query}"${filter === "all" ? "." : " in this filter."}`
              : filter === "safe" ? "Nothing is safe to clean up right now." : "Nothing needs your attention."}
          </li>
        )}
      </ul>
      <p className="sr-only" role="status">{query || filter !== "all" ? `${visible.length} of ${summaries.length} repositories shown` : ""}</p>
    </div>
  );
}
