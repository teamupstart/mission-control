import type { HomeDispatchGlobal } from "./home-dispatch.ts";
import { sessionsNoun, type SessionFigures } from "./session-figures.ts";

/** What a piece of the status line counts, so a coloured view can give each its own role. */
export type StatusSegmentKind = "running" | "waiting" | "blocked" | "ready" | "queued" | "slots";

export interface StatusSegment {
  kind: StatusSegmentKind;
  text: string;
}

/** The label that opens the line and the separator between its pieces. */
export const STATUS_LABEL = "Mission Control";
export const STATUS_LEAD = "  ";
export const STATUS_SEPARATOR = " · ";

/**
 * The pieces of the status line, in order. Running and waiting always show; blocked, ready and
 * queued appear only when above zero; slots close the line. This is the one place those numbers
 * and that rule are decided: `statusLine` joins it, and the in-prompt band colours it.
 */
export function statusSegments(global: HomeDispatchGlobal, options: { cap?: number } = {}): StatusSegment[] {
  // `cap` is for a surface with a hard width (the start-up banner): a larger count reads `999+`.
  const { cap } = options;
  const n = (count: number): string => (cap !== undefined && count > cap ? `${cap}+` : String(count));
  const segments: StatusSegment[] = [
    { kind: "running", text: `${n(global.running)} running` },
    { kind: "waiting", text: `${n(global.waiting)} waiting` },
  ];
  if (global.blocked > 0) segments.push({ kind: "blocked", text: `${n(global.blocked)} blocked` });
  if (global.ready > 0) segments.push({ kind: "ready", text: `${n(global.ready)} ready` });
  if (global.queued > 0) segments.push({ kind: "queued", text: `${n(global.queued)} queued` });
  segments.push({ kind: "slots", text: `${global.slots.used}/${global.slots.ceiling} slots` });
  return segments;
}

/** A piece of the line that carries the session figures: the band's pieces, and the figures' own. */
export interface FigureSegment {
  kind: StatusSegmentKind | "sessions" | "needsYou" | "kind" | "backlog";
  text: string;
}

/** What draws apart the backlog, which counts tasks and is not part of the sessions' sum: the banner's own mark. */
export const STATUS_APART = " │ ";

/**
 * The pieces of the status line when the daemon sends the session figures: the banner's own figures
 * (session total, Needs you, sessions by kind), the backlog apart, then the `ready`, `queued` and
 * `slots` of `global` as they have always read. `running`, `waiting` and `blocked` give way to the
 * sessions and Needs you, which count what the banner counts. Without figures it is `statusSegments`,
 * unchanged. The in-prompt band keeps calling `statusSegments`.
 */
export function statusSegmentsWith(global: HomeDispatchGlobal, figures: SessionFigures | null): FigureSegment[] {
  if (!figures) return statusSegments(global);
  const tail = statusSegments(global).filter((s) => s.kind === "ready" || s.kind === "queued" || s.kind === "slots");
  return [
    { kind: "sessions", text: `${figures.total} ${sessionsNoun(figures.total)}` },
    { kind: "needsYou", text: `${figures.needsYou} needs you` },
    ...figures.entries.map((e): FigureSegment => ({ kind: "kind", text: `${e.label} ${e.count}` })),
    { kind: "backlog", text: `backlog ${figures.backlog}` },
    ...tail,
  ];
}

/** Joins the pieces with the status separator, except the backlog, which follows the banner's apart mark so it reads as set apart from the sum before it. */
function joinSegments(segments: readonly FigureSegment[]): string {
  return segments.reduce((line, s, i) => (i === 0 ? s.text : `${line}${s.kind === "backlog" ? STATUS_APART : STATUS_SEPARATOR}${s.text}`), "");
}

/**
 * The one compact status string of headless mode: `Mission Control  3 running · 1 waiting · 4/20 slots`.
 * `mctl status --line` prints it and the in-prompt band reads the same segments, so a user's own
 * statusline script and the band never word the same facts differently. With the daemon's session
 * `figures` (the ones the banner shows) it leads with them, see `statusSegmentsWith`. Pure and browser
 * safe: no `node:` imports.
 */
export function statusLine(global: HomeDispatchGlobal, figures: SessionFigures | null = null): string {
  return `${STATUS_LABEL}${STATUS_LEAD}${joinSegments(statusSegmentsWith(global, figures))}`;
}

/**
 * The multi-line form `mctl status` prints by default. With the session `figures` it lists the
 * banner's own figures first and keeps `ready`, `queued` and `slots`; the backlog follows the sessions
 * after a blank line, apart because it is not part of their sum.
 */
export function statusLines(global: HomeDispatchGlobal, figures: SessionFigures | null = null): string[] {
  if (!figures) {
    return [
      "Mission Control",
      `  running  ${global.running}`,
      `  waiting  ${global.waiting}`,
      `  blocked  ${global.blocked}`,
      `  ready    ${global.ready}`,
      `  queued   ${global.queued}`,
      `  slots    ${global.slots.used}/${global.slots.ceiling}`,
    ];
  }
  const row = (label: string, value: string | number): string => `  ${label.padEnd(9)}  ${value}`;
  return [
    "Mission Control",
    row(sessionsNoun(figures.total), figures.total),
    row("needs you", figures.needsYou),
    ...figures.entries.map((e) => row(e.label, e.count)),
    "",
    row("backlog", figures.backlog),
    row("ready", global.ready),
    row("queued", global.queued),
    row("slots", `${global.slots.used}/${global.slots.ceiling}`),
  ];
}
