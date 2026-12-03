import type { HomeDispatchGlobal } from "./home-dispatch.ts";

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

/**
 * The one compact status string of headless mode: `Mission Control  3 running · 1 waiting · 4/20 slots`.
 * `mctl status --line` prints it and the in-prompt band reads the same segments, so a user's own
 * statusline script and the band never word the same facts differently. Pure and browser safe:
 * no `node:` imports.
 */
export function statusLine(global: HomeDispatchGlobal): string {
  return `${STATUS_LABEL}${STATUS_LEAD}${statusSegments(global).map((s) => s.text).join(STATUS_SEPARATOR)}`;
}

/** The multi-line form `mctl status` prints by default. */
export function statusLines(global: HomeDispatchGlobal): string[] {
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
