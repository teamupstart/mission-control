import { HEADLESS_SHORTCUTS, type HeadlessShortcut } from "@shared/headless-shortcuts.ts";
import { parseKey } from "./keys.ts";

/**
 * Pi reads the v2 mod's keyboard shortcuts (`HEADLESS_SHORTCUTS`: `ctrl+x i`, `ctrl+x d`,
 * `ctrl+x 1` to `9`, `ctrl+x r 1` to `9`, `ctrl+x ]`, `ctrl+x [` and `ctrl+x /`) from raw terminal
 * input, so the same chords do the same things in both clients. Claude Code runs them through its
 * keybindings file; Pi hands an extension every key, so the chords are read here and nothing is
 * written into Pi's settings. They are the defaults: Pi has no file to rebind them in.
 *
 * `ctrl+x` alone is Pi's copy key. It starts a chord here, and a key that continues no chord sends
 * both keys on to Pi, so `ctrl+x ctrl+x` copies.
 */

const ESC = String.fromCharCode(27);
/** `ctrl+x` as a legacy terminal sends it, and as the kitty keyboard protocol does. */
const CTRL_X = new Set(["\u0018", `${ESC}[120;5u`]);
/** A chord the person abandoned halfway is dropped after this long. */
export const CHORD_TIMEOUT_MS = 1500;

/** The default chords, by command: what the inbox's keycaps and the shortcut sheet name. */
export const PI_CHORDS: ReadonlyMap<string, string> = new Map(HEADLESS_SHORTCUTS.map((s) => [s.command, s.chord]));

const strokes = (chord: string): string[] => chord.trim().split(/\s+/);

/** The stroke `data` is, in the table's spelling, or null when it is none a chord uses. */
function strokeOf(data: string): string | null {
  if (CTRL_X.has(data)) return "ctrl+x";
  const key = parseKey(data);
  return key?.name === "char" ? key.char : null;
}

export interface ChordReader {
  /** Raw input: consumed while it starts or continues a chord, rewritten to replay one it broke. */
  feed(data: string): { consume: true } | { data: string } | undefined;
  reset(): void;
}

export function createChordReader(
  run: (shortcut: HeadlessShortcut) => void,
  after: (ms: number, fn: () => void) => { cancel: () => void },
  shortcuts: readonly HeadlessShortcut[] = HEADLESS_SHORTCUTS,
): ChordReader {
  let typed: string[] = [];
  let raw = "";
  let timer: { cancel: () => void } | null = null;
  const reset = () => {
    typed = [];
    raw = "";
    timer?.cancel();
    timer = null;
  };
  return {
    reset,
    feed(data) {
      const stroke = strokeOf(data);
      if (typed.length === 0) {
        if (stroke !== "ctrl+x") return undefined;
        typed = [stroke];
        raw = data;
        timer = after(CHORD_TIMEOUT_MS, reset);
        return { consume: true };
      }
      const next = stroke === null ? null : [...typed, stroke];
      const whole = next && shortcuts.find((s) => strokes(s.chord).join(" ") === next.join(" "));
      if (whole) {
        reset();
        run(whole);
        return { consume: true };
      }
      const prefix = next && shortcuts.some((s) => strokes(s.chord).slice(0, next.length).join(" ") === next.join(" "));
      if (prefix) {
        typed = next;
        raw += data;
        return { consume: true };
      }
      // Not a chord: Pi gets the keys it would have had. `ctrl+x ctrl+x` is one copy.
      const replay = stroke === "ctrl+x" && typed.length === 1 ? raw : raw + data;
      reset();
      return { data: replay };
    },
  };
}
