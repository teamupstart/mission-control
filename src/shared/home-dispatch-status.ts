import type { HomeDispatchGlobal } from "./home-dispatch.ts";

/**
 * The one compact status string of headless mode: `Mission Control  3 running · 1 waiting · 4/20 slots`.
 * `mctl status --line` prints it, and the in-prompt band will read the same function, so a user's own
 * statusline script and the band never word the same facts differently. Running and waiting always
 * show; blocked, ready and queued appear only when above zero; slots close the line. Pure and
 * browser safe: no `node:` imports.
 */
export function statusLine(global: HomeDispatchGlobal): string {
  const parts = [`${global.running} running`, `${global.waiting} waiting`];
  if (global.blocked > 0) parts.push(`${global.blocked} blocked`);
  if (global.ready > 0) parts.push(`${global.ready} ready`);
  if (global.queued > 0) parts.push(`${global.queued} queued`);
  parts.push(`${global.slots.used}/${global.slots.ceiling} slots`);
  return `Mission Control  ${parts.join(" · ")}`;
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
