import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowRight, Layers, Plus, Search, SlidersVertical } from "lucide-react";
import type { WorkStreamDefaultCounts, WorkStreamSummary } from "@shared/work-stream.ts";
import { WORK_STREAM_DEFAULT_FILTER, type WorkStreamFilter } from "../../lib/work-streams-catalogue.ts";
import { Icon } from "../Icon.tsx";
import { Tooltip } from "../Tooltip.tsx";
import { WorkStreamDiamond, WorkStreamRing, workStreamAccentStyle } from "./palette.tsx";

const RAIL_COMPACT_CAP = 7;

/**
 * Compute the collapsed rail slice (capped at 7, swapping an active stream beyond the cap into
 * the last slot) and the matching unfiltered flyout order so every visible collapsed swatch lines
 * up 1-to-1 with its expanded row.
 */
export function orderWorkStreamRailLists(
  openStreams: readonly WorkStreamSummary[],
  activeFilter: WorkStreamFilter,
): { railStreams: readonly WorkStreamSummary[]; flyoutStreams: readonly WorkStreamSummary[] } {
  if (openStreams.length <= RAIL_COMPACT_CAP) {
    return { railStreams: openStreams, flyoutStreams: openStreams };
  }
  const base = openStreams.slice(0, RAIL_COMPACT_CAP);
  let railStreams: readonly WorkStreamSummary[] = base;
  if (
    activeFilter !== "all" &&
    activeFilter !== WORK_STREAM_DEFAULT_FILTER &&
    !base.some((s) => s.id === activeFilter)
  ) {
    const active = openStreams.find((s) => s.id === activeFilter);
    if (active) railStreams = [...base.slice(0, RAIL_COMPACT_CAP - 1), active];
  }
  const railIds = new Set(railStreams.map((s) => s.id));
  const flyoutStreams = [...railStreams, ...openStreams.filter((s) => !railIds.has(s.id))];
  return { railStreams, flyoutStreams };
}

export interface WorkStreamRailProps {
  activeFilter: WorkStreamFilter;
  openStreams: readonly WorkStreamSummary[];
  defaultCounts: WorkStreamDefaultCounts;
  totals: { open: number; archived: number };
  totalSessions: number;
  totalNeedsYou: number;
  offPageNeedsYou: number;
  hasMoreOpen: boolean;
  loadingMoreOpen: boolean;
  openLoadError?: string | null;
  onSelectFilter: (filter: WorkStreamFilter) => void;
  onOpenNew: () => void;
  onOpenManage: () => void;
  onLoadMoreOpen: () => void;
  onLoadAllOpen: () => void;
}

/**
 * View 01 Option F (D27): always-on 44px left-column swatch rail on `--shell-frame` with a
 * 228px hover/focus-within flyout overlay positioned over the canvas edge (zero layout shift).
 */
export function WorkStreamRail({
  activeFilter,
  openStreams,
  defaultCounts,
  totals,
  totalSessions,
  totalNeedsYou,
  offPageNeedsYou,
  hasMoreOpen,
  loadingMoreOpen,
  openLoadError = null,
  onSelectFilter,
  onOpenNew,
  onOpenManage,
  onLoadMoreOpen,
  onLoadAllOpen,
}: WorkStreamRailProps) {
  const [flyoutOpen, setFlyoutOpen] = useState(false);
  const flyoutOpenRef = useRef(false);
  const [query, setQuery] = useState("");
  const containerRef = useRef<HTMLElement>(null);
  const railMainRef = useRef<HTMLDivElement>(null);
  const flyoutRef = useRef<HTMLDivElement>(null);
  const flyListRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const railBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const setRailBtnRef = (key: string) => (el: HTMLButtonElement | null) => {
    if (el) railBtnRefs.current.set(key, el);
    else railBtnRefs.current.delete(key);
  };

  const moveFocusOutOfFlyout = useCallback(
    (preferredKey?: WorkStreamFilter) => {
      const flyout = flyoutRef.current;
      if (!flyout || !flyout.contains(document.activeElement)) return;
      const target =
        (preferredKey ? railBtnRefs.current.get(preferredKey) : undefined) ??
        railBtnRefs.current.get(activeFilter) ??
        railBtnRefs.current.get("all");
      target?.focus();
    },
    [activeFilter],
  );

  const { railStreams, flyoutStreams: orderedFlyoutStreams } = useMemo(
    () => orderWorkStreamRailLists(openStreams, activeFilter),
    [openStreams, activeFilter],
  );

  const hiddenRailCount = Math.max(0, totals.open - railStreams.length);
  const hiddenRailNeedsYou = useMemo(() => {
    const shownIds = new Set(railStreams.map((s) => s.id));
    let hidden = offPageNeedsYou;
    for (const s of openStreams) {
      if (!shownIds.has(s.id)) hidden += s.needsYou;
    }
    return hidden;
  }, [railStreams, openStreams, offPageNeedsYou]);

  const trimmedQuery = query.trim().toLowerCase();
  const filteredFlyoutStreams = useMemo(() => {
    if (!trimmedQuery) return orderedFlyoutStreams;
    return openStreams.filter((s) => s.name.toLowerCase().includes(trimmedQuery));
  }, [openStreams, orderedFlyoutStreams, trimmedQuery]);

  const syncFlyoutScroll = useCallback(() => {
    const railMain = railMainRef.current;
    const flyList = flyListRef.current;
    if (railMain && flyList) {
      flyList.scrollTop = railMain.scrollTop;
    }
  }, []);

  const openFlyout = useCallback(() => {
    if (!flyoutOpenRef.current) {
      syncFlyoutScroll();
      flyoutOpenRef.current = true;
    }
    setFlyoutOpen(true);
  }, [syncFlyoutScroll]);

  const closeFlyout = useCallback(() => {
    flyoutOpenRef.current = false;
    setFlyoutOpen(false);
    setQuery("");
  }, []);

  const selectAndClose = (next: WorkStreamFilter) => {
    moveFocusOutOfFlyout(next);
    onSelectFilter(next);
    closeFlyout();
  };

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    // Ignore touch pointerenter so tapping near the left edge never leaves a hover flyout stuck open.
    const onEnter = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      openFlyout();
    };
    const onLeave = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      if (!el.contains(document.activeElement)) closeFlyout();
    };
    const onFocusIn = () => openFlyout();
    const onFocusOut = (e: FocusEvent) => {
      if (!el.contains(e.relatedTarget as Node | null)) closeFlyout();
    };
    el.addEventListener("pointerenter", onEnter);
    el.addEventListener("pointerleave", onLeave);
    el.addEventListener("focusin", onFocusIn);
    el.addEventListener("focusout", onFocusOut);
    return () => {
      el.removeEventListener("pointerenter", onEnter);
      el.removeEventListener("pointerleave", onLeave);
      el.removeEventListener("focusin", onFocusIn);
      el.removeEventListener("focusout", onFocusOut);
    };
  }, [openFlyout, closeFlyout]);

  // Dismiss the canvas-covering flyout on Escape (WCAG 1.4.13 content on hover or focus) or
  // any pointer press outside the rail (e.g. touch taps or clicks after a pointer rested at x=0).
  // Use bubble phase and defer to any open foreground dialog or resident band when focus is outside the rail.
  useEffect(() => {
    if (!flyoutOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const focusInsideRail = Boolean(containerRef.current?.contains(document.activeElement));
      if (!focusInsideRail && document.querySelector('[role="dialog"], .resident-band')) return;
      e.preventDefault();
      e.stopPropagation();
      moveFocusOutOfFlyout();
      closeFlyout();
    };
    const onPointerDown = (e: PointerEvent) => {
      if (!containerRef.current?.contains(e.target as Node | null)) closeFlyout();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [flyoutOpen, moveFocusOutOfFlyout, closeFlyout]);

  return (
    <nav
      ref={containerRef}
      className={`lc-rail-shell${flyoutOpen ? " is-expanded" : ""}`}
      aria-label="Work streams switcher"
    >
      {/* Always-visible 44px swatch rail (zero layout shift) */}
      <div className="lc-rail">
        <div className="lc-rail-head" aria-hidden="true">
          <span className="lc-rail-count">{totals.open}</span>
        </div>

        <div className="lc-rail-search">
          <Tooltip label="Search work streams">
            <button
              type="button"
              className="lc-rail-btn lc-rail-search-btn"
              aria-label="Open work stream search"
              onClick={() => {
                openFlyout();
                window.setTimeout(() => searchInputRef.current?.focus(), 0);
              }}
            >
              <Icon icon={Search} size="sm" />
            </button>
          </Tooltip>
        </div>

        <div ref={railMainRef} className="lc-rail-main">
          <Tooltip label={`All streams (${totalSessions} active)`}>
            <button
              ref={setRailBtnRef("all")}
              type="button"
              className={`lc-rail-btn${activeFilter === "all" ? " is-active has-bar" : ""}`}
              aria-label="All streams"
              aria-current={activeFilter === "all" ? "true" : undefined}
              onClick={() => selectAndClose("all")}
            >
              <Icon icon={Layers} size="sm" />
              {totalNeedsYou > 0 && activeFilter !== "all" && (
                <span className="lc-badge-dot" aria-hidden="true" />
              )}
            </button>
          </Tooltip>

          <Tooltip label={`Default (${defaultCounts.openSessions} active)`}>
            <button
              ref={setRailBtnRef(WORK_STREAM_DEFAULT_FILTER)}
              type="button"
              className={`lc-rail-btn${activeFilter === WORK_STREAM_DEFAULT_FILTER ? " is-active has-bar" : ""}`}
              aria-label="Default work stream"
              aria-current={activeFilter === WORK_STREAM_DEFAULT_FILTER ? "true" : undefined}
              onClick={() => selectAndClose(WORK_STREAM_DEFAULT_FILTER)}
            >
              <WorkStreamRing size={9} />
              {defaultCounts.needsYou > 0 && (
                <span className="lc-badge-num" aria-hidden="true">
                  {defaultCounts.needsYou > 9 ? "9+" : defaultCounts.needsYou}
                </span>
              )}
            </button>
          </Tooltip>

          {railStreams.length > 0 && <div className="lc-sep" aria-hidden="true" />}

          {railStreams.map((stream) => {
            const isActive = activeFilter === stream.id;
            const label =
              stream.needsYou > 0
                ? `${stream.name} (${stream.needsYou} waiting, ${stream.openSessions} active)`
                : `${stream.name} (${stream.openSessions} active)`;
            return (
              <Tooltip key={stream.id} label={label}>
                <button
                  ref={setRailBtnRef(stream.id)}
                  type="button"
                  className={`lc-rail-btn${isActive ? " is-active has-bar" : ""}`}
                  style={workStreamAccentStyle(stream.color)}
                  aria-label={stream.name}
                  aria-current={isActive ? "true" : undefined}
                  onClick={() => selectAndClose(stream.id)}
                >
                  <WorkStreamDiamond color={stream.color} size={9} />
                  {stream.needsYou > 0 && (
                    <span className="lc-badge-num" aria-hidden="true">
                      {stream.needsYou > 9 ? "9+" : stream.needsYou}
                    </span>
                  )}
                </button>
              </Tooltip>
            );
          })}

          {hiddenRailCount > 0 && (
            <Tooltip
              label={
                hiddenRailNeedsYou > 0
                  ? `${hiddenRailCount} more open streams (${hiddenRailNeedsYou} waiting)`
                  : `${hiddenRailCount} more open streams`
              }
            >
              <button
                type="button"
                className="lc-rail-btn lc-rail-more"
                aria-label={`${hiddenRailCount} more open work streams`}
                onClick={() => {
                  openFlyout();
                  window.setTimeout(() => searchInputRef.current?.focus(), 0);
                }}
              >
                <span className="lc-more-txt">+{hiddenRailCount}</span>
                {hiddenRailNeedsYou > 0 && <span className="lc-badge-dot" aria-hidden="true" />}
              </button>
            </Tooltip>
          )}
        </div>

        <div className="lc-rail-foot">
          <Tooltip label="New work stream">
            <button
              type="button"
              className="lc-rail-btn"
              aria-label="New work stream"
              onClick={() => {
                closeFlyout();
                onOpenNew();
              }}
            >
              <Icon icon={Plus} size="sm" />
            </button>
          </Tooltip>
          <Tooltip label="Manage work streams">
            <button
              type="button"
              className="lc-rail-btn"
              aria-label="Manage work streams"
              onClick={() => {
                closeFlyout();
                onOpenManage();
              }}
            >
              <Icon icon={SlidersVertical} size="sm" />
            </button>
          </Tooltip>
        </div>
      </div>

      {/* 228px floating flyout overlay over canvas edge (zero layout shift) */}
      <div
        ref={flyoutRef}
        className={`lc-flyout${flyoutOpen ? " is-open" : ""}`}
        aria-hidden={!flyoutOpen}
      >
        <div className="lc-fly-head">
          <span className="lc-fly-title">Work streams</span>
          <span className="lc-fly-count">{totals.open} open</span>
        </div>

        <label className="lc-fly-search">
          <Icon icon={Search} size="xs" className="lc-fly-search-ico" />
          <input
            ref={searchInputRef}
            type="search"
            className="lc-fly-input"
            placeholder="Search streams…"
            aria-label="Search work streams"
            value={query}
            tabIndex={flyoutOpen ? 0 : -1}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>

        <div ref={flyListRef} className="lc-fly-list">
          {(!trimmedQuery || "all streams".includes(trimmedQuery)) && (
            <Tooltip label="Show all work streams on Fleet">
              <button
                type="button"
                className={`lc-fly-row${activeFilter === "all" ? " is-active" : ""}`}
                aria-current={activeFilter === "all" ? "true" : undefined}
                tabIndex={flyoutOpen ? 0 : -1}
                onClick={() => selectAndClose("all")}
              >
                <span className="lc-fly-mark">
                  <Icon icon={Layers} size="xs" />
                </span>
                <span className="lc-fly-name">All streams</span>
                <span className="lc-fly-meta">
                  {totalNeedsYou > 0 && (
                    <span className="pill pill-att">{totalNeedsYou} ask</span>
                  )}
                  <span className="lc-fly-num">{totalSessions}</span>
                </span>
              </button>
            </Tooltip>
          )}

          {(!trimmedQuery || "default".includes(trimmedQuery)) && (
            <Tooltip label="Filter Fleet to Default (unassigned tasks)">
              <button
                type="button"
                className={`lc-fly-row${activeFilter === WORK_STREAM_DEFAULT_FILTER ? " is-active" : ""}`}
                aria-current={activeFilter === WORK_STREAM_DEFAULT_FILTER ? "true" : undefined}
                tabIndex={flyoutOpen ? 0 : -1}
                onClick={() => selectAndClose(WORK_STREAM_DEFAULT_FILTER)}
              >
                <span className="lc-fly-mark">
                  <WorkStreamRing size={8} />
                </span>
                <span className="lc-fly-name">Default</span>
                <span className="lc-fly-meta">
                  {defaultCounts.needsYou > 0 && (
                    <span className="pill pill-att">{defaultCounts.needsYou} ask</span>
                  )}
                  <span className="lc-fly-num">{defaultCounts.openSessions}</span>
                </span>
              </button>
            </Tooltip>
          )}

          {filteredFlyoutStreams.length > 0 && <div className="lc-fly-sep" aria-hidden="true" />}

          {filteredFlyoutStreams.map((stream) => {
            const isActive = activeFilter === stream.id;
            return (
              <Tooltip
                key={stream.id}
                label={`Filter Fleet to ${stream.name}`}
              >
                <button
                  type="button"
                  className={`lc-fly-row${isActive ? " is-active" : ""}`}
                  style={workStreamAccentStyle(stream.color)}
                  aria-current={isActive ? "true" : undefined}
                  tabIndex={flyoutOpen ? 0 : -1}
                  onClick={() => selectAndClose(stream.id)}
                >
                  <span className="lc-fly-mark">
                    <WorkStreamDiamond color={stream.color} size={7} />
                  </span>
                  <span className="lc-fly-name">{stream.name}</span>
                  <span className="lc-fly-meta">
                    {stream.needsYou > 0 && (
                      <span className="pill pill-att">{stream.needsYou} ask</span>
                    )}
                    <span className="lc-fly-num">{stream.openSessions}</span>
                  </span>
                </button>
              </Tooltip>
            );
          })}

          {trimmedQuery && filteredFlyoutStreams.length === 0 && (
            <div className="lc-fly-empty">No open streams match “{query.trim()}”.</div>
          )}

          {openLoadError && (
            <div className="alert-inline ws-load-err lc-fly-err" role="alert">
              <Icon icon={AlertTriangle} size="xs" />
              <span>{openLoadError}</span>
            </div>
          )}

          {offPageNeedsYou > 0 && (
            <div className="lc-fly-offpage">
              <span className="lc-fly-offpage-txt">
                +{offPageNeedsYou} need you on later pages
              </span>
              <Tooltip label="Load remaining open work streams">
                <button
                  type="button"
                  className="btn btn-xs"
                  disabled={loadingMoreOpen}
                  tabIndex={flyoutOpen ? 0 : -1}
                  onClick={onLoadAllOpen}
                >
                  {loadingMoreOpen ? "Loading…" : openLoadError ? "Retry" : "Load"}
                </button>
              </Tooltip>
            </div>
          )}

          {hasMoreOpen && offPageNeedsYou === 0 && (
            <div className="lc-fly-more">
              <Tooltip label="Load the next page of open work streams">
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  disabled={loadingMoreOpen}
                  tabIndex={flyoutOpen ? 0 : -1}
                  onClick={onLoadMoreOpen}
                >
                  {loadingMoreOpen
                    ? "Loading…"
                    : openLoadError
                      ? "Retry loading streams"
                      : `Load more (${openStreams.length} of ${totals.open})`}
                </button>
              </Tooltip>
            </div>
          )}
        </div>

        <div className="lc-fly-foot">
          <Tooltip label="Create a new work stream">
            <button
              type="button"
              className="btn btn-xs"
              tabIndex={flyoutOpen ? 0 : -1}
              onClick={() => {
                moveFocusOutOfFlyout();
                closeFlyout();
                onOpenNew();
              }}
            >
              <Icon icon={Plus} size="xs" />
              New stream
            </button>
          </Tooltip>
          <Tooltip label="Open the Work streams management page">
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              tabIndex={flyoutOpen ? 0 : -1}
              onClick={() => {
                moveFocusOutOfFlyout();
                closeFlyout();
                onOpenManage();
              }}
            >
              Manage
              <Icon icon={ArrowRight} size="xs" />
            </button>
          </Tooltip>
        </div>
      </div>
    </nav>
  );
}
