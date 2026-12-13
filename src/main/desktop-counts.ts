// The desktop's count surfaces - the tray title, the tray tooltip and the macOS dock badge - as
// one view of the daemon's counts stream. No `electron` import, so tests drive it with stub
// surfaces; `tray.ts` hands it the `Tray` methods and `app.dock.setBadge`.

import type { TrayCounts } from "./tray-counts.ts";

/** What each surface shows for one counts reading. */
export interface DesktopCountsView {
  /** Beside the tray icon. Empty when there is nothing to draw the eye to. */
  title: string;
  /** The tray icon's hover text, and the summary row of its menu. */
  summary: string;
  tooltip: string;
  /** The dock badge. Empty clears it. */
  dockBadge: string;
}

/** The surfaces a view is written to. `setDockBadge` is absent where there is no dock. */
export interface DesktopCountsSurfaces {
  setTitle: (title: string) => void;
  setToolTip: (tooltip: string) => void;
  setDockBadge?: (badge: string) => void;
}

const UNAVAILABLE = "Session counts unavailable · Update daemon";

/**
 * The view of one counts reading.
 *
 * With the daemon's Inbox figures (`counts.inbox`, sent while the `inbox-title-bar` preview is
 * on), the title and the dock badge show the asks owed, in full - no `99+` cap, which is the
 * title-bar mark's rule and not this one - and are empty at 0. The tooltip reads
 * "6 to answer · 3 need you · 5 working", and begins "Inbox held" while the daemon could not read
 * its dismissals, when the figure is the held fold's. Without them (the flag off, an older daemon)
 * the title and tooltip are the session counts they always were, and the dock shows nothing.
 */
export function desktopCountsView(counts: TrayCounts | null): DesktopCountsView {
  if (!counts) return { title: "", summary: UNAVAILABLE, tooltip: `Mission Control - ${UNAVAILABLE}`, dockBadge: "" };
  const inbox = counts.inbox;
  if (!inbox) {
    const summary = `${counts.needsYou} need you · ${counts.working} working · ${counts.idle} idle`;
    return {
      // A short title next to the icon draws the eye when something needs you.
      title: counts.needsYou > 0 ? ` ${counts.needsYou}` : "",
      summary,
      tooltip: `Mission Control - ${summary}`,
      // The dock shows the Inbox figure only while the preview is on (`docs/plans/inbox-title-bar/plan.md`).
      dockBadge: "",
    };
  }
  const figures = `${inbox.asks} to answer · ${inbox.needYou ?? counts.needsYou} need you · ${inbox.working ?? counts.working} working`;
  const summary = inbox.held ? `Inbox held · ${figures}` : figures;
  return {
    title: inbox.asks > 0 ? ` ${inbox.asks}` : "",
    summary,
    tooltip: `Mission Control - ${summary}`,
    dockBadge: inbox.asks > 0 ? String(inbox.asks) : "",
  };
}

/**
 * Write one reading's view to the surfaces. `held` is the voice tray's mark for spoken replies
 * held during a call: it follows the count in the title (" 3 · 4 held") and the tooltip, never
 * the dock badge, which counts asks only.
 */
export function applyDesktopCounts(counts: TrayCounts | null, surfaces: DesktopCountsSurfaces,
  held?: { title: string; tooltip: string } | null): DesktopCountsView {
  const counted = desktopCountsView(counts);
  const view = held ? { ...counted, title: " " + [counted.title.trim(), held.title].filter(Boolean).join(" · "),
    tooltip: `${counted.tooltip} · ${held.tooltip}` } : counted;
  surfaces.setToolTip(view.tooltip);
  surfaces.setTitle(view.title);
  surfaces.setDockBadge?.(view.dockBadge);
  return view;
}

/**
 * Whether a new reading changes anything the surfaces show: the session counts the tray always
 * watched, the asks figure, and its held state, so the held tooltip appears and clears even when
 * every count is the same.
 */
export function countsChanged(prev: TrayCounts | null, next: TrayCounts | null): boolean {
  return prev?.needsYou !== next?.needsYou
    || prev?.working !== next?.working
    || prev?.idle !== next?.idle
    || prev?.inbox?.asks !== next?.inbox?.asks
    || prev?.inbox?.held !== next?.inbox?.held
    || prev?.inbox?.needYou !== next?.inbox?.needYou
    || prev?.inbox?.working !== next?.inbox?.working;
}

/** Clear the dock badge, as the app quits: a badge must not outlive the counts it showed. */
export function clearDesktopCounts(surfaces: Pick<DesktopCountsSurfaces, "setDockBadge">): void {
  surfaces.setDockBadge?.("");
}
