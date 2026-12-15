import type { CliIo } from "../commands/types.ts";

/**
 * Terminal etiquette, in one place: whether output may carry colour, and the few styles every
 * command draws with. A command asks `colorFor` once and passes the answer on, so no command reads
 * `NO_COLOR` or a terminal itself and the rule cannot drift between commands.
 */

/**
 * Colour is on only for a terminal stdout, with `NO_COLOR` unset or empty (https://no-color.org),
 * a terminal that is not `dumb`, and no `--no-color`. Anything else is plain text with no escape
 * sequence in it.
 */
export function colorFor(io: Pick<CliIo, "env" | "stdoutIsTty">, noColorFlag = false): boolean {
  if (noColorFlag || io.stdoutIsTty !== true) return false;
  if ((io.env.NO_COLOR ?? "") !== "") return false;
  return io.env.TERM !== "dumb";
}

/** A style wraps already-padded text, so colour never changes a column's width. */
export type Style = (text: string) => string;

const ESC = String.fromCharCode(27);
const sgr = (open: number, close: number): Style => (text) => ESC + "[" + open + "m" + text + ESC + "[" + close + "m";

export const bold: Style = sgr(1, 22);
export const dim: Style = sgr(2, 22);
export const red: Style = sgr(31, 39);
export const green: Style = sgr(32, 39);
export const yellow: Style = sgr(33, 39);
export const magenta: Style = sgr(35, 39);
export const cyan: Style = sgr(36, 39);

/** The needs-you accent: bold yellow, the one colour that means "this is waiting on you". */
export const needsYouAccent: Style = (text) => bold(yellow(text));

/**
 * The colour of a session or task state, by name. An unknown state is left unstyled, so a state a
 * later release adds reads plainly instead of failing.
 */
export function stateStyle(state: string): Style {
  switch (state) {
    case "working": return green;
    case "starting": return cyan;
    case "awaiting_input":
    case "awaiting_review":
    case "stopping": return yellow;
    case "recoverable": return magenta;
    case "idle":
    case "ended": return dim;
    case "failed": return red;
    default: return (text) => text;
  }
}

const ANSI_SEQUENCE = new RegExp(ESC + "\\[[0-9;]*m", "g");

/** Removes escape sequences, for the width of styled text and for tests that compare plain content. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_SEQUENCE, "");
}
