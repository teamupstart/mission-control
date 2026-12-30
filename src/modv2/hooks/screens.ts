import { SCREEN_SHORTCUTS, normalizeChord, type Screen } from "@shared/headless-shortcuts.ts";

/**
 * What a screen's combination does, as plain data. Pure: the open, close and switch rules are tested
 * without the engine, and `register.ts` applies them.
 */

/** Sessions and Inbox are one pane entered two ways, so moving between them never closes it. */
const inPane = (screen: Screen): boolean => screen === "sessions" || screen === "inbox";

/**
 * A screen's own combination closes it; another's switches straight to it, closing whatever else is
 * up. `open` is every screen showing now, which can be more than one: each has its own command too.
 */
export function screenMove(open: ReadonlySet<Screen>, pressed: Screen): { close: Screen[]; open: Screen | null } {
  if (open.has(pressed)) return { close: [pressed], open: null };
  return { close: [...open].filter((screen) => !(inPane(screen) && inPane(pressed))), open: pressed };
}

/** A key as `ui.key` carries it. */
export interface PressedKey {
  key: string;
  ctrl?: true;
  shift?: true;
  meta?: true;
}

/**
 * The screen whose bound combination `e` is, or null. For the mod's own pane, where Claude Code runs
 * no command binding while the pane holds the keyboard: the key arrives as an event instead. `chordOf`
 * answers the chord the person bound, so a rebinding works here too and a key setup skipped is left alone.
 */
export function screenForKey(e: PressedKey, chordOf: (command: string) => string | undefined): Screen | null {
  // A character typed on its own is the person's text, whatever it is bound to.
  if (!e.ctrl && !e.meta && e.key.length === 1) return null;
  const mods = [e.ctrl ? "ctrl" : null, e.shift ? "shift" : null, e.meta ? "alt" : null].filter(Boolean);
  const pressed = normalizeChord([...mods, e.key].join("+"));
  for (const shortcut of SCREEN_SHORTCUTS) {
    const chord = chordOf(shortcut.command);
    if (chord && shortcut.target.kind === "screen" && normalizeChord(chord) === pressed) return shortcut.target.screen;
  }
  return null;
}
