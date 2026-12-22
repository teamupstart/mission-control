import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Check, ChevronDown, ChevronLeft, Plus, Search } from "lucide-react";
import {
  WORK_STREAM_ARCHIVED_NAME_GUIDANCE,
  WORK_STREAM_COLORS,
  WORK_STREAM_NAME_MAX,
  validateWorkStreamName,
  type WorkStreamColor,
  type WorkStreamSummary,
} from "@shared/work-stream.ts";
import { api } from "../../lib/api.ts";
import { Icon } from "../Icon.tsx";
import { Tooltip } from "../Tooltip.tsx";
import {
  WORK_STREAM_PALETTE_OPTIONS,
  WorkStreamDiamond,
  WorkStreamRing,
} from "./palette.tsx";

export interface WorkStreamComboboxBaseProps {
  id?: string;
  ariaLabel?: string;
  openStreams: readonly WorkStreamSummary[];
  totals: { open: number; archived: number };
  hasMoreOpen: boolean;
  loadingMoreOpen: boolean;
  disabled?: boolean;
  onLoadMoreOpen: () => void;
}

export interface WorkStreamSelectComboboxProps extends WorkStreamComboboxBaseProps {
  mode?: "select";
  /** `null` means Default. */
  value: string | null;
  allowCreate?: boolean;
  onChange: (streamId: string | null, createdStream?: WorkStreamSummary) => void;
}

export interface WorkStreamBulkComboboxProps extends WorkStreamComboboxBaseProps {
  mode: "bulk";
  /** `undefined` = Leave as is, `null` = Default (clear stream), string = open stream id. */
  value: string | null | undefined;
  onChange: (next: string | null | undefined) => void;
}

export type WorkStreamComboboxProps =
  | WorkStreamSelectComboboxProps
  | WorkStreamBulkComboboxProps;

const POPOVER_MIN_WIDTH = 260;
const EDGE_MARGIN = 10;

/**
 * Searchable Work stream combobox shared across Dispatch / Edit task (View 07), inline creation
 * (View 08 Option A in-popover swap), and Backlog Bulk Edit (View 13 Option A).
 */
export function WorkStreamCombobox(props: WorkStreamComboboxProps) {
  const {
    id,
    ariaLabel = "Work stream",
    openStreams,
    totals,
    hasMoreOpen,
    loadingMoreOpen,
    disabled = false,
    onLoadMoreOpen,
  } = props;
  const isBulk = props.mode === "bulk";
  const allowCreate = !isBulk && props.allowCreate !== false;

  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [query, setQuery] = useState("");
  const [newName, setNewName] = useState("");
  const [newColor, setNewColor] = useState<WorkStreamColor>(WORK_STREAM_COLORS[0]);
  const [createError, setCreateError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number; width: number } | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const createInputRef = useRef<HTMLInputElement>(null);

  const selectedStream = useMemo(() => {
    if (!props.value) return null;
    return openStreams.find((s) => s.id === props.value) ?? null;
  }, [props.value, openStreams]);

  useEffect(() => {
    if (!open) {
      setCreating(false);
      setQuery("");
      setNewName("");
      setCreateError(null);
      setSaving(false);
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      if (creating) createInputRef.current?.focus();
      else searchRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, creating]);

  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const width = Math.max(POPOVER_MIN_WIDTH, rect.width);
    const panelH = panelRef.current?.offsetHeight ?? 300;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = rect.left;
    if (left + width > vw - EDGE_MARGIN) left = Math.max(EDGE_MARGIN, vw - width - EDGE_MARGIN);
    if (left < EDGE_MARGIN) left = EDGE_MARGIN;
    let top = rect.bottom + 4;
    if (top + panelH > vh - EDGE_MARGIN && rect.top - panelH - 4 >= EDGE_MARGIN) {
      top = rect.top - panelH - 4;
    }
    setPos({ left, top, width });
  }, [open, creating, openStreams.length, createError]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (triggerRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (creating) {
          setCreating(false);
          setCreateError(null);
        } else {
          setOpen(false);
          triggerRef.current?.focus();
        }
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, creating]);

  const trimmed = query.trim().toLowerCase();
  const filteredStreams = useMemo(() => {
    if (!trimmed) return openStreams;
    return openStreams.filter((s) => s.name.toLowerCase().includes(trimmed));
  }, [openStreams, trimmed]);

  const handleSelect = (next: string | null | undefined) => {
    if (isBulk) {
      props.onChange(next);
    } else {
      props.onChange(next ?? null);
    }
    setOpen(false);
  };

  const handleCreateSubmit = async () => {
    if (isBulk || saving) return;
    const validated = validateWorkStreamName(newName);
    if (!validated.ok) {
      setCreateError(validated.error);
      return;
    }
    setSaving(true);
    setCreateError(null);
    const res = await api.createWorkStream({ name: validated.name, color: newColor });
    setSaving(false);
    if (!res.ok) {
      if (res.reason === "archived_name") {
        setCreateError(
          `${validated.name} is archived. ${WORK_STREAM_ARCHIVED_NAME_GUIDANCE.replace("Reopen it", "Reopen it from Work streams")}`,
        );
      } else {
        setCreateError(res.error);
      }
      return;
    }
    props.onChange(res.stream.id, res.stream);
    setOpen(false);
  };

  const triggerText =
    isBulk && props.value === undefined
      ? "Leave as is"
      : selectedStream
        ? selectedStream.name
        : isBulk && props.value === null
          ? "Default (clear stream)"
          : "Default";

  const showDefault = !trimmed || "default".includes(trimmed) || "no stream".includes(trimmed);
  const showLeaveAsIs = isBulk && (!trimmed || "leave as is".includes(trimmed));

  return (
    <div className="ws-combo">
      <Tooltip label={`Choose ${ariaLabel.toLowerCase()}`}>
        <button
          ref={triggerRef}
          id={id}
          type="button"
          className={`ws-combo-trigger${open ? " is-open" : ""}`}
          aria-label={ariaLabel}
          aria-haspopup="listbox"
          aria-expanded={open}
          disabled={disabled}
          onClick={() => setOpen((prev) => !prev)}
        >
          <span className="ws-combo-val">
            {selectedStream ? (
              <WorkStreamDiamond color={selectedStream.color} size={7} />
            ) : !(isBulk && props.value === undefined) ? (
              <WorkStreamRing size={8} />
            ) : null}
            <span className="ws-combo-label">{triggerText}</span>
          </span>
          <Icon icon={ChevronDown} size="xs" className="ws-combo-chev" />
        </button>
      </Tooltip>

      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={panelRef}
            className="ws-combo-popover"
            role="dialog"
            aria-label={creating ? "New work stream" : ariaLabel}
            style={{
              left: `${pos?.left ?? 16}px`,
              top: `${pos?.top ?? 16}px`,
              width: `${pos?.width ?? POPOVER_MIN_WIDTH}px`,
            }}
          >
            {!creating ? (
              <>
                <div className="ws-combo-search">
                  <Icon icon={Search} size="xs" className="ws-combo-search-ico" />
                  <input
                    ref={searchRef}
                    type="search"
                    className="ws-combo-input"
                    placeholder="Search open streams…"
                    aria-label="Search open streams"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </div>

                <div className="ws-combo-list" role="listbox" aria-label={ariaLabel}>
                  {showLeaveAsIs && (
                    <Tooltip label="Keep each selected task's current work stream">
                      <button
                        type="button"
                        role="option"
                        aria-selected={props.value === undefined}
                        className={`ws-combo-opt${props.value === undefined ? " is-selected" : ""}`}
                        onClick={() => handleSelect(undefined)}
                      >
                        <span className="ws-combo-opt-name">Leave as is</span>
                        {props.value === undefined && <Icon icon={Check} size="xs" />}
                      </button>
                    </Tooltip>
                  )}

                  {showDefault && (
                    <Tooltip label="Assign to Default (no named work stream)">
                      <button
                        type="button"
                        role="option"
                        aria-selected={props.value === null}
                        className={`ws-combo-opt${props.value === null ? " is-selected" : ""}`}
                        onClick={() => handleSelect(null)}
                      >
                        <WorkStreamRing size={8} />
                        <span className="ws-combo-opt-name">
                          {isBulk ? "Default (clear stream)" : "Default"}
                        </span>
                        {props.value === null && <Icon icon={Check} size="xs" />}
                      </button>
                    </Tooltip>
                  )}

                  {filteredStreams.map((stream) => {
                    const isSelected = props.value === stream.id;
                    return (
                      <Tooltip key={stream.id} label={`Select ${stream.name}`}>
                        <button
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          className={`ws-combo-opt${isSelected ? " is-selected" : ""}`}
                          onClick={() => handleSelect(stream.id)}
                        >
                          <WorkStreamDiamond color={stream.color} size={7} />
                          <span className="ws-combo-opt-name">{stream.name}</span>
                          {isSelected && <Icon icon={Check} size="xs" />}
                        </button>
                      </Tooltip>
                    );
                  })}

                  {!showDefault && !showLeaveAsIs && filteredStreams.length === 0 && (
                    <div className="ws-combo-empty">No open streams match “{query.trim()}”.</div>
                  )}
                </div>

                {(hasMoreOpen || allowCreate) && (
                  <div className="ws-combo-foot">
                    {hasMoreOpen && (
                      <Tooltip label="Load more open work streams">
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost ws-combo-more"
                          disabled={loadingMoreOpen}
                          onClick={onLoadMoreOpen}
                        >
                          {loadingMoreOpen
                            ? "Loading…"
                            : `Load more (${openStreams.length} of ${totals.open})`}
                        </button>
                      </Tooltip>
                    )}
                    {allowCreate && (
                      <Tooltip label="Create a new work stream and select it">
                        <button
                          type="button"
                          className="ws-combo-new"
                          onClick={() => {
                            setCreating(true);
                            setNewName(query.trim());
                            setCreateError(null);
                          }}
                        >
                          <Icon icon={Plus} size="xs" />
                          <span>New work stream…</span>
                        </button>
                      </Tooltip>
                    )}
                  </div>
                )}
              </>
            ) : (
              /* View 08 Option A: in-popover swap inline creation form (zero modal stacking) */
              <div className="ws-inline-create">
                <div className="ws-inline-head">
                  <Tooltip label="Back to work stream list">
                    <button
                      type="button"
                      className="ws-inline-back"
                      onClick={() => {
                        setCreating(false);
                        setCreateError(null);
                      }}
                    >
                      <Icon icon={ChevronLeft} size="xs" />
                      <span>New work stream</span>
                    </button>
                  </Tooltip>
                  <span className="ws-char-count">
                    {newName.trim().length} / {WORK_STREAM_NAME_MAX}
                  </span>
                </div>

                <label className="ws-inline-field">
                  <span className="ws-inline-label">Name</span>
                  <input
                    ref={createInputRef}
                    type="text"
                    className="ws-inline-input"
                    placeholder="e.g. Payments v2"
                    maxLength={WORK_STREAM_NAME_MAX}
                    value={newName}
                    disabled={saving}
                    onChange={(e) => {
                      setNewName(e.target.value);
                      if (createError) setCreateError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void handleCreateSubmit();
                      }
                    }}
                  />
                </label>

                <div className="ws-inline-field">
                  <span className="ws-inline-label">Colour</span>
                  <div
                    className="ws-swatch-row"
                    role="radiogroup"
                    aria-label="Work stream colour"
                  >
                    {WORK_STREAM_PALETTE_OPTIONS.map((opt) => {
                      const active = newColor === opt.color;
                      return (
                        <Tooltip key={opt.color} label={opt.name}>
                          <button
                            type="button"
                            role="radio"
                            aria-checked={active}
                            aria-label={opt.name}
                            className={`ws-swatch-dot${active ? " is-selected" : ""}`}
                            style={{ backgroundColor: opt.color }}
                            disabled={saving}
                            onClick={() => setNewColor(opt.color)}
                          >
                            {active && <Icon icon={Check} size="xs" />}
                          </button>
                        </Tooltip>
                      );
                    })}
                  </div>
                </div>

                {createError && (
                  <div className="alert-inline" role="alert">
                    <Icon icon={AlertTriangle} size="xs" />
                    <span>{createError}</span>
                  </div>
                )}

                <div className="ws-inline-foot">
                  <Tooltip label="Cancel creating a work stream">
                    <button
                      type="button"
                      className="btn btn-xs btn-ghost"
                      disabled={saving}
                      onClick={() => {
                        setCreating(false);
                        setCreateError(null);
                      }}
                    >
                      Cancel
                    </button>
                  </Tooltip>
                  <Tooltip label="Create this work stream and select it">
                    <button
                      type="button"
                      className="btn btn-xs btn-primary"
                      disabled={saving || newName.trim().length === 0}
                      onClick={() => void handleCreateSubmit()}
                    >
                      {saving ? "Creating…" : "Create & select"}
                    </button>
                  </Tooltip>
                </div>
              </div>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
