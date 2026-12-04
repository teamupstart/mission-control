/**
 * The keyboard shortcuts of the modv2 Claude Code plugin: one table that the plugin registers its
 * commands from, that `mctl setup` writes into Claude Code's keybindings file, and that the pane's
 * cheat sheet lists. See `docs/plans/headless-keyboard-shortcuts/plan.md`.
 *
 * Why chords and commands rather than keys the plugin hears: Claude Code never hands a plugin a Cmd
 * key or a chord, and a plugin cannot ship keybindings of its own. Claude Code's keybindings can run
 * a slash command (`"ctrl+x 1": "command:mission-session-1"`), but pass it no arguments, so every
 * slot is its own command.
 *
 * Browser safe: no `node:` imports.
 */

/** How many sessions, and how many residents, have a chord of their own. Past these, `]` and `[` reach them. */
export const SHORTCUT_SLOTS = 9;

/** Every chord is bound in both: the `Pane` context reserves the `ctrl+x` prefix while a pane holds the keys. */
export const SHORTCUT_CONTEXTS = ["Global", "Pane"] as const;

/** The prefix of a keybinding action that runs a slash command. */
export const COMMAND_ACTION_PREFIX = "command:";

/** What a shortcut does, which the plugin dispatches on. */
export type ShortcutTarget =
  | { kind: "pane" }
  | { kind: "dispatch" }
  | { kind: "session"; slot: number }
  | { kind: "resident"; slot: number }
  | { kind: "step"; delta: 1 | -1 }
  | { kind: "sheet" };

export interface HeadlessShortcut {
  /** The default chord, in Claude Code's keybinding syntax. */
  chord: string;
  /** The slash command the chord runs, without its slash. */
  command: string;
  /** The cheat sheet's line, and the command's description. */
  description: string;
  target: ShortcutTarget;
}

/**
 * The inbox pane's own show-and-hide command (`COMPONENTS.inbox.command` in the plugin). The plugin
 * already registers it; the shortcut only binds a chord to it. A test pins the two together.
 */
export const PANE_TOGGLE_COMMAND = "mission-control-inbox";

const slots = (make: (slot: number) => HeadlessShortcut): HeadlessShortcut[] =>
  Array.from({ length: SHORTCUT_SLOTS }, (_, i) => make(i + 1));

export const HEADLESS_SHORTCUTS: readonly HeadlessShortcut[] = [
  { chord: "ctrl+x i", command: PANE_TOGGLE_COMMAND, description: "Open or close the inbox pane", target: { kind: "pane" } },
  { chord: "ctrl+x d", command: "mission-key-dispatch", description: "Open the dispatch launcher", target: { kind: "dispatch" } },
  ...slots((slot) => ({
    chord: `ctrl+x ${slot}`,
    command: `mission-session-${slot}`,
    description: `Open running session ${slot}`,
    target: { kind: "session", slot },
  })),
  ...slots((slot) => ({
    chord: `ctrl+x r ${slot}`,
    command: `mission-resident-${slot}`,
    description: `Open resident chat ${slot}`,
    target: { kind: "resident", slot },
  })),
  { chord: "ctrl+x ]", command: "mission-next", description: "Next session, or next resident while in one", target: { kind: "step", delta: 1 } },
  { chord: "ctrl+x [", command: "mission-previous", description: "Previous session, or previous resident while in one", target: { kind: "step", delta: -1 } },
  { chord: "ctrl+x /", command: "mission-keys", description: "Show or hide these shortcuts", target: { kind: "sheet" } },
];

/** The keybinding action that runs `command`. */
export function commandAction(command: string): string {
  return `${COMMAND_ACTION_PREFIX}${command}`;
}

/** The shortcut whose command is `command`, or undefined. */
export function shortcutForCommand(command: string): HeadlessShortcut | undefined {
  return HEADLESS_SHORTCUTS.find((shortcut) => shortcut.command === command);
}

/** The command that opens session (or resident) `slot`, from 1. */
export function slotCommand(kind: "session" | "resident", slot: number): string {
  return `mission-${kind}-${slot}`;
}

/** One context's block in a keybindings file, as Claude Code writes it. */
export interface KeybindingBlock {
  context: string;
  bindings: Record<string, string | null>;
}

/**
 * The `bindings` blocks of a keybindings file, read defensively: the file is the person's own and
 * any other tool may have written it, so anything that is not a context with a bindings object is
 * passed over.
 */
export function keybindingBlocks(file: unknown): KeybindingBlock[] {
  const list = (file as { bindings?: unknown } | null)?.bindings;
  if (!Array.isArray(list)) return [];
  return list.flatMap((block) => {
    const context = (block as { context?: unknown } | null)?.context;
    const bindings = (block as { bindings?: unknown } | null)?.bindings;
    if (typeof context !== "string" || bindings === null || typeof bindings !== "object" || Array.isArray(bindings)) return [];
    return [{ context, bindings: bindings as Record<string, string | null> }];
  });
}

/**
 * The chord each shortcut command is bound to in a keybindings file, as the person bound it: a
 * rebinding wins over the default, and a command bound nowhere is absent. `Global` is read first,
 * because that is the chord that works from the prompt.
 */
export function boundChords(file: unknown): Map<string, string> {
  const ours = new Set(HEADLESS_SHORTCUTS.map((shortcut) => commandAction(shortcut.command)));
  const blocks = keybindingBlocks(file).sort((a, b) => Number(b.context === "Global") - Number(a.context === "Global"));
  const out = new Map<string, string>();
  for (const block of blocks) {
    for (const [chord, action] of Object.entries(block.bindings)) {
      if (typeof action !== "string" || !ours.has(action)) continue;
      const command = action.slice(COMMAND_ACTION_PREFIX.length);
      if (!out.has(command)) out.set(command, chord);
    }
  }
  return out;
}

const MODIFIER_GLYPH: Readonly<Record<string, string>> = { ctrl: "⌃", alt: "⌥", opt: "⌥", option: "⌥", meta: "⌥", shift: "⇧", cmd: "⌘", super: "⌘" };

/**
 * A chord as a card's keycap draws it: modifiers as their glyphs, keystrokes separated by a space,
 * so `ctrl+x 2` reads `⌃x 2` and `ctrl+x r 2` reads `⌃x r 2`.
 */
export function keycap(chord: string): string {
  return chord
    .trim()
    .split(/\s+/)
    .map((stroke) => {
      const parts = stroke.split("+");
      const key = parts.pop() ?? "";
      return parts.map((mod) => MODIFIER_GLYPH[mod.toLowerCase()] ?? `${mod}+`).join("") + key;
    })
    .join(" ");
}
