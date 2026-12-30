/**
 * The one Esc rule, under one-press shortcuts: Esc goes back one level in whatever of the mod's is
 * open, closes it at its top level, and reaches Claude (which stops a turn) only with nothing open.
 * Pure: `register.ts` reads what is up and applies the answer.
 *
 * The launcher's menu and steps answer their own Esc first (`launcher-model.ts`), so they are not here.
 */

/** What is up besides the launcher's menu and steps. */
export interface EscState {
  /** A task is being created: the launcher is on screen and has no level to go back to. */
  filing: boolean;
  /** The retro band's memory reader. */
  reader: boolean;
  retro: boolean;
  workflows: boolean;
  /** The Sessions pane, on either tab. */
  pane: boolean;
}

export type EscTarget = "filing" | "reader" | "retro" | "workflows" | "pane";

/**
 * Which of them Esc acts on, or null to let it go on. Nearest first: what is above the prompt, then
 * the pane beside it, so a pane that opened itself for a new ask never outranks what the person opened.
 */
export function escTarget(state: EscState): EscTarget | null {
  if (state.filing) return "filing";
  if (state.reader) return "reader";
  if (state.retro) return "retro";
  if (state.workflows) return "workflows";
  return state.pane ? "pane" : null;
}

/** Esc alone: with a modifier it is another binding's. */
export function isPlainEscape(e: { key: string; ctrl?: boolean; shift?: boolean; meta?: boolean }): boolean {
  return e.key === "escape" && !e.ctrl && !e.shift && !e.meta;
}
