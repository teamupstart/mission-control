import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Check, Search } from "lucide-react";
import type { WorkStreamSummary } from "@shared/work-stream.ts";
import { Icon } from "../Icon.tsx";
import { Tooltip } from "../Tooltip.tsx";
import { WorkStreamDiamond, WorkStreamRing } from "./palette.tsx";

export interface WorkStreamMovePickerAnchor {
  x: number;
  y: number;
}

export interface WorkStreamMovePickerProps {
  open: boolean;
  anchor: WorkStreamMovePickerAnchor | null;
  /** Number of tasks being moved (1 for a single task/session, >1 for bulk selection). */
  taskCount: number;
  /** Current stream id if uniform (`null` for Default), or `"mixed"` when bulk selection spans streams. */
  currentStreamId: string | null | "mixed";
  openStreams: readonly WorkStreamSummary[];
  totals: { open: number; archived: number };
  hasMoreOpen: boolean;
  loadingMoreOpen: boolean;
  openLoadError?: string | null;
  busy?: boolean;
  error?: string | null;
  onSelect: (targetStreamId: string | null) => void;
  onLoadMoreOpen: () => void;
  onClose: () => void;
}

const POPOVER_WIDTH = 290;
const EDGE_MARGIN = 10;

/**
 * View 11 Option A: anchored 290px viewport-safe portal popover for moving one task/session or a
 * Backlog selection to Default or any open work stream, with search, pagination, and stale refusal.
 */
export function WorkStreamMovePicker({
  open,
  anchor,
  taskCount,
  currentStreamId,
  openStreams,
  totals,
  hasMoreOpen,
  loadingMoreOpen,
  openLoadError = null,
  busy = false,
  error = null,
  onSelect,
  onLoadMoreOpen,
  onClose,
}: WorkStreamMovePickerProps) {
  const [query, setQuery] = useState("");
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const focusOptionAt = (index: number) => {
    const options = Array.from(
      listRef.current?.querySelectorAll<HTMLButtonElement>('button[role="option"]:not(:disabled)') ??
        [],
    );
    if (options.length === 0) return;
    const bounded = ((index % options.length) + options.length) % options.length;
    options[bounded]?.focus();
  };

  const handleListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const options = Array.from(
      listRef.current?.querySelectorAll<HTMLButtonElement>('button[role="option"]:not(:disabled)') ??
        [],
    );
    if (options.length === 0) return;
    const activeIndex = options.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusOptionAt(activeIndex < 0 ? 0 : activeIndex + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focusOptionAt(activeIndex <= 0 ? options.length - 1 : activeIndex - 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      focusOptionAt(0);
    } else if (e.key === "End") {
      e.preventDefault();
      focusOptionAt(options.length - 1);
    }
  };

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    const frame = window.requestAnimationFrame(() => searchRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  useLayoutEffect(() => {
    if (!open || !anchor) return;
    const panel = panelRef.current;
    const h = panel?.offsetHeight ?? 320;
    const w = panel?.offsetWidth ?? POPOVER_WIDTH;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = anchor.x;
    let top = anchor.y;
    if (left + w > vw - EDGE_MARGIN) left = Math.max(EDGE_MARGIN, vw - w - EDGE_MARGIN);
    if (left < EDGE_MARGIN) left = EDGE_MARGIN;
    if (top + h > vh - EDGE_MARGIN) top = Math.max(EDGE_MARGIN, anchor.y - h - 8);
    if (top < EDGE_MARGIN) top = EDGE_MARGIN;
    setPos({ left, top });
  }, [open, anchor, openStreams.length, error]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!panelRef.current?.contains(e.target as Node | null)) onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, onClose]);

  const trimmed = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!trimmed) return openStreams;
    return openStreams.filter((s) => s.name.toLowerCase().includes(trimmed));
  }, [openStreams, trimmed]);

  if (!open || !anchor || typeof document === "undefined") return null;

  const showDefault = !trimmed || "default".includes(trimmed) || "no stream".includes(trimmed);
  const heading = taskCount > 1 ? `Move ${taskCount} tasks to…` : "Move task to…";

  return createPortal(
    <div
      ref={panelRef}
      className="ws-move-popover"
      role="dialog"
      aria-label={heading}
      style={{
        left: `${pos?.left ?? anchor.x}px`,
        top: `${pos?.top ?? anchor.y}px`,
        width: `${POPOVER_WIDTH}px`,
      }}
    >
      <div className="ws-move-head">
        <span className="ws-move-title">{heading}</span>
        <span className="ws-move-sub">Any status</span>
      </div>

      <div className="ws-move-search">
        <Icon icon={Search} size="xs" className="ws-move-search-ico" />
        <input
          ref={searchRef}
          type="search"
          className="ws-move-input"
          placeholder="Search open streams…"
          aria-label="Search open streams"
          value={query}
          disabled={busy}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              focusOptionAt(0);
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              focusOptionAt(-1);
            }
          }}
        />
      </div>

      {error && (
        <div className="alert-inline ws-move-err" role="alert">
          <Icon icon={AlertTriangle} size="xs" />
          <span>{error}</span>
        </div>
      )}

      {/* oxlint-disable-next-line jsx-a11y/interactive-supports-focus -- Listbox delegates keyboard navigation to its focusable option buttons. */}
      <div
        ref={listRef}
        className="ws-move-list"
        role="listbox"
        aria-label="Open work streams"
        onKeyDown={handleListKeyDown}
      >
        {showDefault && (
          <Tooltip label="Move to Default (no work stream)">
            <button
              type="button"
              role="option"
              aria-selected={currentStreamId === null}
              className={`ws-move-row${currentStreamId === null ? " is-current" : ""}`}
              disabled={busy}
              onClick={() => onSelect(null)}
            >
              <WorkStreamRing size={8} />
              <span className="ws-move-row-name">Default</span>
              <span className="ws-move-row-meta">
                {currentStreamId === null ? (
                  <>
                    <span className="ws-move-cur">Current</span>
                    <Icon icon={Check} size="xs" />
                  </>
                ) : (
                  <span className="ws-move-hint">No stream</span>
                )}
              </span>
            </button>
          </Tooltip>
        )}

        {filtered.map((stream) => {
          const isCurrent = currentStreamId === stream.id;
          return (
            <Tooltip key={stream.id} label={`Move to ${stream.name}`}>
              <button
                type="button"
                role="option"
                aria-selected={isCurrent}
                className={`ws-move-row${isCurrent ? " is-current" : ""}`}
                disabled={busy}
                onClick={() => onSelect(stream.id)}
              >
                <WorkStreamDiamond color={stream.color} size={7} />
                <span className="ws-move-row-name">{stream.name}</span>
                <span className="ws-move-row-meta">
                  {isCurrent && (
                    <>
                      <span className="ws-move-cur">Current</span>
                      <Icon icon={Check} size="xs" />
                    </>
                  )}
                </span>
              </button>
            </Tooltip>
          );
        })}

        {!showDefault && filtered.length === 0 && (
          <div className="ws-move-empty">No open streams match “{query.trim()}”.</div>
        )}
      </div>

      {(hasMoreOpen || openLoadError) && (
        <div className="ws-move-foot">
          {openLoadError ? (
            <div className="alert-inline ws-load-err" role="alert">
              <Icon icon={AlertTriangle} size="xs" />
              <span>{openLoadError}</span>
            </div>
          ) : (
            <span className="ws-move-foot-meta">
              Showing {openStreams.length} of {totals.open}
            </span>
          )}
          {hasMoreOpen && (
            <Tooltip label="Load more open work streams">
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                disabled={loadingMoreOpen || busy}
                onClick={onLoadMoreOpen}
              >
                {loadingMoreOpen ? "Loading…" : openLoadError ? "Retry" : "Load more"}
              </button>
            </Tooltip>
          )}
        </div>
      )}
    </div>,
    document.body,
  );
}
