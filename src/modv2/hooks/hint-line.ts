import { SCREEN_SHORTCUTS, type Screen } from "@shared/headless-shortcuts.ts";

/**
 * The line of screen keys above the prompt, under one-press shortcuts: each screen's bound
 * combination and name, with what is waiting. Pure: chords, counts and width in, one line out.
 *
 *   Ctrl+S Sessions · Ctrl+Q Inbox (1) · Ctrl+L Launch · Ctrl+F Flows · Ctrl+G Retro
 */

const LABELS: Readonly<Record<Screen, string>> = { sessions: "Sessions", inbox: "Inbox", launcher: "Launch", workflows: "Flows", retro: "Retro" };
const SEPARATOR = " · ";
/** The first detail to go: enough for all five screens to stay on an 80-column terminal. */
const TIGHT = " ";
const SETUP = "mctl setup";

const MODIFIERS: Readonly<Record<string, string>> = { ctrl: "Ctrl", control: "Ctrl", alt: "Alt", opt: "Alt", option: "Alt", meta: "Alt", shift: "Shift", cmd: "Cmd", super: "Cmd", command: "Cmd" };

/** A chord spelled out, `ctrl+s` as `Ctrl+S`: the line never uses the modifier glyphs. */
export function spelledChord(chord: string): string {
  const capital = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);
  return chord
    .trim()
    .split(/\s+/)
    .map((stroke) => {
      const parts = stroke.split("+");
      const key = parts.pop() ?? "";
      return [...parts.map((mod) => MODIFIERS[mod.toLowerCase()] ?? capital(mod)), capital(key)].join("+");
    })
    .join(" ");
}

export interface HintInput {
  /** The chord each command is bound to, as the keybindings file has it. */
  chords: ReadonlyMap<string, string>;
  /** What is waiting on a screen; a screen with nothing waiting shows no number. */
  counts: Partial<Record<Screen, number>>;
  columns: number;
}

/**
 * The line in `columns`. A narrow terminal loses the dots between screens, then whole screens, rather
 * than wrapping or cutting a name: those with nothing waiting go first, from the right. A screen with no key bound is named
 * with `mctl setup`, which binds it.
 */
export function hintLine({ chords, counts, columns }: HintInput): string {
  const entries: { text: string; waiting: boolean }[] = [];
  const unbound: string[] = [];
  for (const shortcut of SCREEN_SHORTCUTS) {
    if (shortcut.target.kind !== "screen") continue;
    const { screen } = shortcut.target;
    const chord = chords.get(shortcut.command);
    if (!chord) {
      unbound.push(LABELS[screen]);
      continue;
    }
    const count = counts[screen] ?? 0;
    entries.push({ text: `${spelledChord(chord)} ${LABELS[screen]}${count > 0 ? ` (${count})` : ""}`, waiting: count > 0 });
  }
  if (entries.length === 0) {
    const long = `Run ${SETUP} to bind Mission Control keys`;
    return long.length <= columns ? long : SETUP;
  }
  let note = unbound.length > 0 ? `${SETUP} binds ${unbound.join(", ")}` : null;
  // The note keeps its dot when the screens close up, so it never reads as part of the last name.
  const joined = (separator: string): string => [entries.map((entry) => entry.text).join(separator), ...(note ? [note] : [])].join(SEPARATOR);
  const line = (): string => (joined(SEPARATOR).length <= columns ? joined(SEPARATOR) : joined(TIGHT));
  if (note && line().length > columns) note = SETUP;
  while (entries.length > 1 && line().length > columns) {
    const quiet = entries.findLastIndex((entry) => !entry.waiting);
    entries.splice(quiet < 0 ? entries.length - 1 : quiet, 1);
  }
  return line();
}
