import { useRef, useState, type ReactNode } from "react";
import { capacityGeometry } from "../../lib/worktree-capacity.ts";
import { countParts, type RepositorySummary, type WorktreeStatus } from "../../lib/worktree-view.ts";
import { useSavedDaysDraft, type WorktreeSaveResult } from "../../useWorktrees.ts";
import { Tooltip } from "../Tooltip.tsx";
import { CapacityBar } from "../WorktreeSettingsPanel.tsx";

export function StatusLabel({ status }: { status: Pick<WorktreeStatus, "label" | "tone"> }): React.JSX.Element {
  return <span className={`wtv-status wtv-status-${status.tone}`}><i aria-hidden />{status.label}</span>;
}

/** How full one repository is, with every count in the label so colour carries nothing alone. */
export function RepositoryMeter({ summary }: { summary: RepositorySummary }): React.JSX.Element {
  const { repo, over } = summary;
  const geometry = capacityGeometry(repo.counts, repo.policy.maxSlots);
  const label = [
    ...countParts(summary).map((part) => `${part.count} ${part.words}`),
    ...(over > 0 ? [`${over} over the limit`] : []),
    `limit ${repo.policy.maxSlots}`,
  ].join(", ");
  // A worktree held back from reuse does not count towards the limit, so it never reads as over it.
  return <CapacityBar geometry={{ ...geometry, label, overflow: over > 0 ? geometry.overflow : null }} />;
}

export function RepositoryCounts({ summary }: { summary: RepositorySummary }): React.JSX.Element {
  const parts = countParts(summary);
  return (
    <span className="wtv-counts">
      {parts.length === 0 ? "No worktrees yet" : parts.map((part, index) => (
        <span key={part.key}>{index > 0 && " · "}<b className={part.danger ? "wtv-danger" : undefined}>{part.count}</b> {part.words}</span>
      ))}
    </span>
  );
}

export interface TabItem<T extends string> {
  id: T;
  label: string;
  tooltip: string;
  note?: string;
}

/** A tab strip the arrow, Home and End keys walk. The caller draws the panel it selects. */
export function TabStrip<T extends string>({ tabs, active, onSelect, label, idPrefix, className, tabClassName }: {
  tabs: ReadonlyArray<TabItem<T>>;
  active: T;
  onSelect: (id: T) => void;
  label: string;
  /** Tab ids are `<prefix>-tab-<id>`, and each names its panel `<prefix>-panel-<id>`. */
  idPrefix: string;
  className: string;
  tabClassName: string;
}): React.JSX.Element {
  const buttons = useRef(new Map<T, HTMLButtonElement>());
  function onKeyDown(event: React.KeyboardEvent): void {
    const at = tabs.findIndex((tab) => tab.id === active);
    const next = event.key === "ArrowRight" ? (at + 1) % tabs.length
      : event.key === "ArrowLeft" ? (at - 1 + tabs.length) % tabs.length
        : event.key === "Home" ? 0
          : event.key === "End" ? tabs.length - 1
            : null;
    if (next === null) return;
    event.preventDefault();
    const id = tabs[next]!.id;
    onSelect(id);
    buttons.current.get(id)?.focus();
  }
  return (
    <div className={className} role="tablist" aria-label={label}>
      {tabs.map((tab) => (
        <Tooltip key={tab.id} label={tab.tooltip}>
          <button
            type="button"
            role="tab"
            id={`${idPrefix}-tab-${tab.id}`}
            aria-controls={`${idPrefix}-panel-${tab.id}`}
            aria-selected={tab.id === active}
            tabIndex={tab.id === active ? 0 : -1}
            ref={(node) => { if (node) buttons.current.set(tab.id, node); else buttons.current.delete(tab.id); }}
            className={`${tabClassName}${tab.id === active ? " is-active" : ""}`}
            onClick={() => onSelect(tab.id)}
            onKeyDown={onKeyDown}
          >
            {tab.label}{tab.note && <small>{tab.note}</small>}
          </button>
        </Tooltip>
      ))}
    </div>
  );
}

/** A titled card of settings. `anchor` is what search and deep links land on. */
export function SettingsCard({ title, note, anchor, children }: {
  title: string;
  note?: string;
  anchor?: string;
  children: ReactNode;
}): React.JSX.Element {
  return (
    <section className="wtv-card-group" data-anchor={anchor} aria-label={title}>
      <h3>{title}</h3>
      {note && <p className="wtv-note">{note}</p>}
      <div className="wtv-card">{children}</div>
    </section>
  );
}

/** One setting: what it does in a sentence, its control, and the detail for whoever wants it. */
export function SettingRow({ label, htmlFor, desc, descId, more, children }: {
  label: string;
  htmlFor?: string;
  desc: ReactNode;
  descId?: string;
  more?: ReactNode;
  children?: ReactNode;
}): React.JSX.Element {
  return (
    <div className="kb-row">
      <div className="kb-row-text">
        {htmlFor ? <label className="kb-row-label" htmlFor={htmlFor}>{label}</label> : <span className="kb-row-label">{label}</span>}
        <span className="kb-row-desc" id={descId}>{desc}</span>
        {more && (
          <details className="wtv-more">
            <Tooltip label={`Read how "${label}" behaves`}><summary>How this works</summary></Tooltip>
            <p>{more}</p>
          </details>
        )}
      </div>
      {children && <div className="kb-row-controls">{children}</div>}
    </div>
  );
}

export function SwitchSetting({ id, label, desc, more, checked, disabled = false, onChange }: {
  id: string;
  label: string;
  desc: string;
  more?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => Promise<WorktreeSaveResult>;
}): React.JSX.Element {
  const [saving, setSaving] = useState(false);
  return (
    <SettingRow label={label} htmlFor={id} desc={desc} descId={`${id}-desc`} more={more}>
      <span className="skill-switch">
        <Tooltip label={checked ? `Turn off: ${label}` : `Turn on: ${label}`}>
          <input id={id} type="checkbox" role="switch" aria-describedby={`${id}-desc`} checked={checked} aria-checked={checked}
            disabled={disabled || saving}
            onChange={(event) => {
              setSaving(true);
              void onChange(event.target.checked).finally(() => setSaving(false));
            }} />
        </Tooltip>
      </span>
    </SettingRow>
  );
}

/**
 * A whole number that saves only when asked, so typing "12" never saves "1" on the way. Save
 * appears once the number differs from the saved one, and Enter does the same.
 */
export function NumberSetting({ id, label, desc, more, unit, value, min, max, onSave }: {
  id: string;
  label: string;
  desc: ReactNode;
  more?: ReactNode;
  unit?: string;
  value: number;
  min: number;
  max: number;
  onSave: (next: number) => Promise<WorktreeSaveResult>;
}): React.JSX.Element {
  const [draft, setDraft] = useSavedDaysDraft(value);
  const [saving, setSaving] = useState(false);
  const next = Number(draft);
  const valid = draft.trim() !== "" && Number.isInteger(next) && next >= min && next <= max;
  const changed = draft !== String(value);
  function save(): void {
    if (!valid || !changed || saving) return;
    setSaving(true);
    void onSave(next).finally(() => setSaving(false));
  }
  return (
    <SettingRow label={label} htmlFor={id} descId={`${id}-desc`} more={more} desc={<>
      {desc}
      {changed && !valid && <span className="wtv-invalid" role="alert"> Enter a whole number from {min} to {max}.</span>}
    </>}>
      <input id={id} className="wt-number" type="number" min={min} max={max} step={1} value={draft} disabled={saving}
        aria-describedby={`${id}-desc`} onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Enter") save(); }} />
      {unit && <span className="wtv-unit">{unit}</span>}
      {changed && (
        <Tooltip label={`Save "${label}"`}>
          <button className="btn btn-sm" type="button" aria-label={`Save ${label}`} disabled={!valid || saving} onClick={save}>{saving ? "Saving…" : "Save"}</button>
        </Tooltip>
      )}
    </SettingRow>
  );
}
