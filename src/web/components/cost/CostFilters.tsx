import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import {
  COST_DIMENSION_LABELS, COST_FILTERS, COST_PART_LABELS, PR_COST_PARTS, addDays, costValueLabel,
  type CostFilter, type CostPeriod, type CostStatus,
} from "@shared/cost-query.ts";
import { hasFilters, narrow, withFilter, type CostView } from "../../lib/cost-view.ts";
import { Icon } from "../Icon.tsx";
import { Tooltip } from "../Tooltip.tsx";

const PERIODS: { value: CostPeriod; label: string }[] = [
  { value: "7d", label: "Last 7 days" }, { value: "30d", label: "Last 30 days" }, { value: "90d", label: "Last 90 days" },
  { value: "all", label: "All time" }, { value: "custom", label: "Custom" },
];

function today(): string {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

/** What the figures cover: the period, any of nine filters, and which parts a pull request pays for. */
export function CostFilters({ view, onView, status, streams }: {
  view: CostView;
  onView: (view: CostView) => void;
  status: CostStatus | null;
  /** Whether work streams are on. Without them, their filter shows only while it is set, so that it can be cleared. */
  streams: boolean;
}): React.JSX.Element {
  const setPeriod = (period: CostPeriod): void => onView(narrow(view, period === "custom"
    ? { period, from: view.from ?? addDays(today(), -29), to: view.to ?? today() } : { period, from: undefined, to: undefined }));
  const shown = COST_FILTERS.filter((filter) => view.filters[filter]
    || ((status?.options[filter].length ?? 0) > 1 && (filter !== "workStream" || streams)));
  return (
    <div className="cost-filters" role="group" aria-label="Filters">
      <div className="cost-filter-row">
        <label className="cost-field">
          <span>Period</span>
          <Tooltip label="Which pull requests count, by the day they merged, and which spending">
            <select className="settings-select" value={view.period} onChange={(event) => setPeriod(event.target.value as CostPeriod)}>
              {PERIODS.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
            </select>
          </Tooltip>
        </label>
        {view.period === "custom" && <CustomDays view={view} onView={onView} />}
        {shown.map((filter) => (
          <FilterMenu key={filter} filter={filter} status={status} chosen={view.filters[filter] ?? []}
            onChange={(values) => onView(withFilter(view, filter, values))} />
        ))}
        {hasFilters(view) && (
          <Tooltip label="Show every charge and pull request in the period">
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => onView(narrow(view, { filters: {}, exact: false }))}>Clear filters</button>
          </Tooltip>
        )}
      </div>
      <div className="cost-filter-row">
        <fieldset className="cost-parts">
          <legend>A pull request pays for</legend>
          {PR_COST_PARTS.map((part) => {
            const on = view.parts.includes(part), last = on && view.parts.length === 1;
            return (
              <Tooltip key={part} label={last ? "At least one part has to count" : PART_TIPS[part]}>
                <label className="cost-check">
                  <input type="checkbox" checked={on} disabled={last}
                    onChange={() => onView(narrow(view, { parts: PR_COST_PARTS.filter((each) => each === part ? !on : view.parts.includes(each)) }))} />
                  {COST_PART_LABELS[part]}
                </label>
              </Tooltip>
            );
          })}
        </fieldset>
        <Tooltip label="Leave out charges that were matched to their pull request, judge or effort afterwards. Those figures are marked ≈">
          <label className="cost-check">
            <input type="checkbox" checked={view.exact} onChange={(event) => onView(narrow(view, { exact: event.target.checked }))} />
            Hide estimates
          </label>
        </Tooltip>
      </div>
    </div>
  );
}

const PART_TIPS: Record<(typeof PR_COST_PARTS)[number], string> = {
  coding: "The sessions that wrote it",
  reviews: "Workflow judges, and GitHub Inspector reviews and replies",
  foreman: "Foreman's triage, checks and drafts for it",
  planning: "Its share of the plan it carried out, split across that plan's merged pull requests",
};

/** A date field reports a day for every digit of a year, so 2026 is typed by way of the years 2, 20 and 202. */
const EARLIEST = "2000-01-01";

/** Both days, saved together once they are whole and in order. The fields stay put, so typing is never cut off. */
function CustomDays({ view, onView }: { view: CostView; onView: (view: CostView) => void }): React.JSX.Element {
  const [days, setDays] = useState({ from: view.from ?? "", to: view.to ?? "" });
  useEffect(() => setDays({ from: view.from ?? "", to: view.to ?? "" }), [view.from, view.to]);
  const whole = ({ from, to }: typeof days) => from >= EARLIEST && to >= EARLIEST;
  const change = (part: Partial<typeof days>): void => {
    const next = { ...days, ...part };
    setDays(next);
    if (whole(next) && next.from <= next.to) onView(narrow(view, next));
  };
  const backwards = whole(days) && days.from > days.to;
  return (
    <>
      <label className="cost-field"><span>From</span>
        <Tooltip label="The first day that counts">
          <input type="date" className="settings-select" value={days.from} min={EARLIEST} max={today()} onChange={(event) => change({ from: event.target.value })} />
        </Tooltip></label>
      <label className="cost-field"><span>To</span>
        <Tooltip label="The last day that counts">
          <input type="date" className="settings-select" value={days.to} min={EARLIEST} aria-invalid={backwards} onChange={(event) => change({ to: event.target.value })} />
        </Tooltip></label>
      {backwards && <span className="settings-error" role="alert">The first day is after the last one.</span>}
    </>
  );
}

const SEARCHABLE = 10;

/** One filter's button and its list of values. */
function FilterMenu({ filter, status, chosen, onChange }: {
  filter: CostFilter;
  status: CostStatus | null;
  chosen: readonly string[];
  onChange: (values: string[]) => void;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const label = COST_DIMENSION_LABELS[filter];
  const nameOf = (value: string) => costValueLabel(filter, value, status?.names);
  // A value from a link stays listed when nothing has it, so that it can be taken off again.
  const values = [...new Set([...(status?.options[filter] ?? []), ...chosen])];
  const found = values.filter((value) => nameOf(value).toLowerCase().includes(search.trim().toLowerCase()));

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
    };
    const onAway = (event: Event): void => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onAway);
    document.addEventListener("focusin", onAway);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onAway);
      document.removeEventListener("focusin", onAway);
    };
  }, [open]);

  return (
    <div className="cost-filter" ref={root}>
      <Tooltip label={chosen.length > 0 ? `Only ${chosen.map(nameOf).join(", ")}` : `Filter by ${label === "PR size" ? label : label.toLowerCase()}`}>
        <button type="button" ref={trigger} className={`btn btn-sm cost-filter-button${chosen.length > 0 ? " is-on" : ""}`}
          aria-expanded={open} onClick={() => { setOpen(!open); setSearch(""); }}>
          <span className="cost-filter-text">
            {label}{chosen.length === 1 && `: ${nameOf(chosen[0]!)}`}{chosen.length > 1 && `: ${chosen.length}`}
          </span>
          <Icon icon={ChevronDown} size="xs" />
        </button>
      </Tooltip>
      {open && (
        <div className="cost-filter-menu" role="group" aria-label={`${label} filter`}>
          {values.length > SEARCHABLE && (
            <input type="search" className="settings-search" placeholder={`Find a ${label.toLowerCase()}`} aria-label={`Find a ${label.toLowerCase()}`}
              value={search} onChange={(event) => setSearch(event.target.value)} />
          )}
          <div className="cost-filter-values">
            {found.map((value) => {
              const on = chosen.includes(value);
              return (
                <Tooltip key={value} label={on ? `Stop showing only ${nameOf(value)}` : `Show only ${nameOf(value)}`}>
                  <label className="cost-check">
                    <input type="checkbox" checked={on} onChange={() => onChange(on ? chosen.filter((each) => each !== value) : [...chosen, value])} />
                    <span>{nameOf(value)}</span>
                  </label>
                </Tooltip>
              );
            })}
            {found.length === 0 && <span className="cost-note">Nothing matches.</span>}
          </div>
        </div>
      )}
    </div>
  );
}
