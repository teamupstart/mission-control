import { useMemo, useState } from "react";
import { Clock, Search } from "lucide-react";
import type { MissionSchedule } from "@shared/schedules.ts";
import { Icon } from "../Icon.tsx";
import {
  cadenceLabel,
  scheduleHealthLabel,
  scheduleHealthTone,
  scheduleMatchesFilter,
  scheduleMatchesQuery,
  shortRepo,
  sortSchedulesForCatalog,
  type ScheduleCatalogFilter,
} from "../../lib/schedules.ts";
import { Tooltip } from "../Tooltip.tsx";

/**
 * The catalog rail: search, filter, and a selectable list of the live missions.
 *
 * It reads `MissionState.schedules` and NEVER fetches - the catalog is SSE-owned, so an
 * upsert reorders these rows live and a remove drops one, with no poll. Health is the
 * server's word (`schedule.health`); this only paints the tone. Its empty / no-match /
 * disconnected / loading states are all derived from the props it is handed, so it renders
 * a sensible screen before the first snapshot arrives without going and asking for the list.
 *
 * It is a RAIL, not a table. It used to be a five-column grid holding a cadence, a next
 * instant and an execution mode, given more width than the detail beside it and truncating
 * every one of them mid-word; the detail owns those facts, so a row here carries only what
 * picks one mission out of a list. Execution mode is not per-row information at all in V1 -
 * every mission has the same one - so it appears only when it is UNREADABLE, which is the
 * case a row genuinely has to flag.
 *
 * Archived missions are a second list. They are out of the SSE catalog, so the panel fetches
 * them on demand and hands them in as `schedules` while the Archived view is open; the rail
 * shows them under the same search, with their own empty state. Each live row also carries
 * an Archive action, so retiring a mission never depends on finding it in the detail.
 */

const FILTERS: { id: Exclude<ScheduleCatalogFilter, "archived">; label: string }[] = [
  { id: "all", label: "All" },
  { id: "healthy", label: "Healthy" },
  { id: "paused", label: "Paused" },
  { id: "attention", label: "Attention" },
];

export function ScheduleCatalog({
  schedules,
  selectedId,
  onSelect,
  connected,
  hasSnapshot,
  filter,
  onFilterChange,
  archivedCount,
  archivedLoading = false,
  archivedFailed = false,
  onRetryArchived,
  onRequestArchive,
}: {
  /** The live catalog, or the archived list while `filter` is `archived`. */
  schedules: MissionSchedule[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  connected: boolean;
  hasSnapshot: boolean;
  filter: ScheduleCatalogFilter;
  onFilterChange: (filter: ScheduleCatalogFilter) => void;
  /** How many missions are archived, when known. Labels the Archived toggle. */
  archivedCount: number | null;
  /** The archived list is being fetched. */
  archivedLoading?: boolean;
  /** The last archived read failed; what is shown, if anything, is the last good list. */
  archivedFailed?: boolean;
  /** Read the archived list again. */
  onRetryArchived?: () => void;
  /** Ask the panel to confirm and archive one live mission. */
  onRequestArchive: (schedule: MissionSchedule) => void;
}): React.JSX.Element {
  const [query, setQuery] = useState("");
  const archivedView = filter === "archived";

  const visible = useMemo(() => {
    const matching = schedules.filter(
      (schedule) => scheduleMatchesFilter(schedule, filter) && scheduleMatchesQuery(schedule, query),
    );
    // Archived missions keep the daemon's order, most recently archived first: health is
    // meaningless for a mission that no longer runs.
    return archivedView ? matching : sortSchedulesForCatalog(matching);
  }, [schedules, filter, query, archivedView]);

  return (
    <div className="rm-catalog">
      <div className="rm-catalog-toolbar">
        <div className="rm-search">
          <Icon icon={Search} size="md" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search name, repo, agent, labels…"
            aria-label="Search recurring missions"
          />
        </div>
        <div className="rm-seg" role="tablist" aria-label="Filter by health">
          {FILTERS.map((entry) => (
            <Tooltip key={entry.id} label={`Show ${entry.label.toLowerCase()} missions`}>
              <button
                role="tab"
                aria-selected={filter === entry.id}
                className={filter === entry.id ? "is-active" : ""}
                onClick={() => onFilterChange(entry.id)}
              >
                {entry.label}
              </button>
            </Tooltip>
          ))}
        </div>
      </div>

      {!connected && (
        <p className="rm-banner rm-banner-attention">
          Live connection lost - showing the last known catalog. It will refresh on reconnect.
        </p>
      )}

      {archivedView && (
        <p className="rm-archived-cap">
          Archived missions do not run. Open one to unarchive it or delete it.
        </p>
      )}

      {archivedView && archivedFailed && !archivedLoading && (
        <p className="rm-banner rm-banner-attention" role="alert">
          Archived missions could not be loaded.{" "}
          <Tooltip label="Load the archived missions again">
            <button className="btn" onClick={onRetryArchived}>
              Retry
            </button>
          </Tooltip>
        </p>
      )}

      {archivedView && archivedLoading && schedules.length === 0 ? (
        <p className="rm-empty">Loading archived missions…</p>
      ) : archivedView && archivedFailed && schedules.length === 0 ? null : archivedView &&
        schedules.length === 0 ? (
        <p className="rm-empty">No archived missions.</p>
      ) : !hasSnapshot && schedules.length === 0 ? (
        <p className="rm-empty">Loading catalog…</p>
      ) : schedules.length === 0 ? (
        <p className="rm-empty">
          No recurring missions yet. Create one to file a task on a cadence.
        </p>
      ) : visible.length === 0 ? (
        <p className="rm-empty">No missions match this search or filter.</p>
      ) : (
        /* A real list of real list items. The row used to be `<button role="listitem">`,
           where the explicit role REPLACES the implicit button role - so assistive tech was
           told the catalog's primary control was a list item and never that it could be
           activated. The semantics now come from the elements themselves. */
        <ul className="rm-catalog-rows">
          {visible.map((schedule) => (
            <li key={schedule.id} className="rm-row-item">
              <ScheduleRow
                schedule={schedule}
                selected={schedule.id === selectedId}
                onSelect={() => onSelect(schedule.id)}
              />
              {/* A sibling of the row button, never inside it: a button nested in a button
                  is invalid and unreachable by keyboard. Shown on hover, on focus and on the
                  selected row, so it neither crowds the rail nor hides from a keyboard. */}
              {!archivedView && (
                <Tooltip label={`Archive ${schedule.name}`}>
                  <button
                    className="rm-row-action"
                    aria-label={`Archive ${schedule.name}`}
                    onClick={() => onRequestArchive(schedule)}
                  >
                    Archive
                  </button>
                </Tooltip>
              )}
            </li>
          ))}
        </ul>
      )}

      <div className="rm-catalog-foot">
        <Tooltip
          label={
            archivedView
              ? "Back to the live missions"
              : "Show archived missions, where they can be unarchived or deleted"
          }
        >
          <button
            className={`rm-archived-toggle${archivedView ? " is-active" : ""}`}
            aria-pressed={archivedView}
            onClick={() => onFilterChange(archivedView ? "all" : "archived")}
          >
            {archivedView ? "← Live missions" : "Archived"}
            {!archivedView && archivedCount !== null && (
              <span className="rm-archived-count">{archivedCount}</span>
            )}
          </button>
        </Tooltip>
      </div>
    </div>
  );
}

function ScheduleRow({
  schedule,
  selected,
  onSelect,
}: {
  schedule: MissionSchedule;
  selected: boolean;
  onSelect: () => void;
}): React.JSX.Element {
  return (
    <Tooltip
      label={
        schedule.template?.repoRoot
          ? `${schedule.template.repoRoot} - open ${schedule.name}`
          : `Open ${schedule.name}`
      }
    >
      <button
        className={`rm-row${selected ? " is-selected" : ""}`}
        onClick={onSelect}
        aria-current={selected ? "true" : undefined}
      >
        <span className="rm-row-icon" aria-hidden>
          <Icon icon={Clock} size="sm" />
        </span>
        <span className="rm-row-main">
          <strong className="rm-row-name">{schedule.name}</strong>
          {/* What picks this mission out of a list, and nothing else. The next instant is
              the first thing the spine beside it draws, and squeezing it in here only cost
              a mid-word truncation. */}
          <span className="rm-row-sub">
            {cadenceLabel(schedule.expression)} · {shortRepo(schedule.template?.repoRoot)}
          </span>
        </span>
        {/* Not wrapped in a Tooltip: this row IS a Tooltip trigger, and a nested one inside
            it would fire both bubbles off the same hover. The detail pane carries the
            explanation. */}
        {schedule.executionMode === null && <span className="rm-row-flag">unreadable</span>}
        {/* A bare dot, not a text-less pill: the pill's rounded chrome around a lone dot
            read as a toggle switch in a rail this narrow. The health WORD is the dot's
            accessible name, so nothing is lost to anyone reading it aloud. */}
        <span
          className={`rm-row-dot rm-dot-${scheduleHealthTone(schedule.health)}`}
          role="img"
          aria-label={scheduleHealthLabel(schedule.health)}
        />
      </button>
    </Tooltip>
  );
}
