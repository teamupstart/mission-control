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
 * With the `one-press-shortcuts` preview on, each screen also has one combination of its own, and the
 * two chords those replace go (`shortcutsFor`). See `docs/headless-mode.md#one-press-shortcuts-preview`.
 *
 * Browser safe: no `node:` imports.
 */

/** How many sessions, and how many residents, have a chord of their own. Past these, `]` and `[` reach them. */
export const SHORTCUT_SLOTS = 9;

/**
 * The one context every chord is bound in. Claude Code runs a `command:` binding only from `Chat`: it
 * warns about one in any other context ("must be in "Chat" context"), and one bound in `Global` or
 * `Pane` handed the keyboard back to the prompt as it ran, which dropped a full pane to its dock. A
 * `Chat` chord fires from the prompt and from the mod's pane alike.
 *
 * No context reaches a pane's text field: while one holds the keyboard, Claude Code runs no command
 * binding at all, so a chord waits until Esc or Shift+Tab moves off the field.
 */
export const SHORTCUT_CONTEXT = "Chat";

/**
 * The directory Claude Code reads `keybindings.json` from: `$CLAUDE_CONFIG_DIR`, else `~/.claude`, or
 * null with neither. The one owner of the rule, so `mctl setup` (the writer) and the mod (the reader)
 * cannot disagree about where the chords live.
 */
export function keybindingsDir(configDir: string | undefined | null, home: string | undefined | null): string | null {
  return configDir?.trim() || (home ? `${home}/.claude` : null);
}

/** The prefix of a keybinding action that runs a slash command. */
export const COMMAND_ACTION_PREFIX = "command:";

/** A screen of the mod with a combination of its own. Sessions and Inbox are one pane, entered two ways. */
export type Screen = "sessions" | "inbox" | "launcher" | "workflows" | "retro";

/** The choices a launcher chip lets a chord cycle from the prompt. */
export type ChipSlot = "agent" | "model" | "afterWork";

/** What a shortcut does, which the plugin dispatches on. */
export type ShortcutTarget =
  | { kind: "pane" }
  | { kind: "dispatch" }
  | { kind: "chip"; slot: ChipSlot }
  | { kind: "session"; slot: number }
  | { kind: "resident"; slot: number }
  | { kind: "step"; delta: 1 | -1 }
  | { kind: "sheet" }
  | { kind: "screen"; screen: Screen };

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
 * The pane chord's command. Its own, not the inbox's `/mission-control-inbox`: like every shortcut it
 * is hidden and immediate, so it runs while Claude is mid-turn and writes nothing into the
 * conversation, where the typed command queues behind the turn and answers in the transcript.
 */
export const PANE_SHORTCUT_COMMAND = "mission-key-inbox";

const slots = (make: (slot: number) => HeadlessShortcut): HeadlessShortcut[] =>
  Array.from({ length: SHORTCUT_SLOTS }, (_, i) => make(i + 1));

export const HEADLESS_SHORTCUTS: readonly HeadlessShortcut[] = [
  { chord: "ctrl+x i", command: PANE_SHORTCUT_COMMAND, description: "Open, close, or back to list", target: { kind: "pane" } },
  { chord: "ctrl+x d", command: "mission-key-dispatch", description: "Open the dispatch launcher", target: { kind: "dispatch" } },
  { chord: "ctrl+x a", command: "mission-key-agent", description: "Cycle the task's agent", target: { kind: "chip", slot: "agent" } },
  { chord: "ctrl+x m", command: "mission-key-model", description: "Cycle the task's model", target: { kind: "chip", slot: "model" } },
  { chord: "ctrl+x w", command: "mission-key-after-work", description: "Cycle the task's After work", target: { kind: "chip", slot: "afterWork" } },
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
  { chord: "ctrl+x ]", command: "mission-next", description: "Next session or resident", target: { kind: "step", delta: 1 } },
  { chord: "ctrl+x [", command: "mission-previous", description: "Previous session or resident", target: { kind: "step", delta: -1 } },
  { chord: "ctrl+x /", command: "mission-keys", description: "Show or hide these shortcuts", target: { kind: "sheet" } },
];

/** The command each screen's combination runs: hidden and immediate, as every shortcut command is. */
export const SCREEN_COMMANDS: Readonly<Record<Screen, string>> = {
  sessions: "mission-key-sessions",
  inbox: "mission-key-waiting",
  launcher: "mission-key-launcher",
  workflows: "mission-key-workflows",
  retro: "mission-key-retro",
};

const screen = (chord: string, name: Screen, description: string): HeadlessShortcut => ({
  chord,
  command: SCREEN_COMMANDS[name],
  description,
  target: { kind: "screen", screen: name },
});

/** One press per screen. Each replaces what Claude Code does with that key (`docs/headless-mode.md`). */
export const SCREEN_SHORTCUTS: readonly HeadlessShortcut[] = [
  screen("ctrl+s", "sessions", "Open or close Sessions"),
  screen("ctrl+q", "inbox", "Open or close the Inbox"),
  screen("ctrl+l", "launcher", "Open or close the launcher"),
  screen("ctrl+f", "workflows", "Open or close Workflows"),
  screen("ctrl+g", "retro", "Open or close Retro"),
];

/** The chords the screen combinations replace: `ctrl+x i` (the pane) and `ctrl+x d` (the launcher). */
export const REPLACED_SHORTCUTS: readonly HeadlessShortcut[] = HEADLESS_SHORTCUTS.filter(
  (shortcut) => shortcut.target.kind === "pane" || shortcut.target.kind === "dispatch",
);

const ONE_PRESS_SHORTCUTS: readonly HeadlessShortcut[] = [
  ...SCREEN_SHORTCUTS,
  ...HEADLESS_SHORTCUTS.filter((shortcut) => !REPLACED_SHORTCUTS.includes(shortcut)),
];

/** The shortcuts both modes bind. */
const SHARED_SHORTCUTS: readonly HeadlessShortcut[] = HEADLESS_SHORTCUTS.filter((shortcut) => !REPLACED_SHORTCUTS.includes(shortcut));

/**
 * The shortcuts `mctl setup` binds and the help sheet lists, with the one-press preview off or on.
 * `null` is a preview nobody can tell: only what both modes bind.
 */
export function shortcutsFor(onePress: boolean | null): readonly HeadlessShortcut[] {
  if (onePress === null) return SHARED_SHORTCUTS;
  return onePress ? ONE_PRESS_SHORTCUTS : HEADLESS_SHORTCUTS;
}

/** Every shortcut of either mode: what the mod registers a command for, and what counts as the mod's in a file. */
export const ALL_SHORTCUTS: readonly HeadlessShortcut[] = [...SCREEN_SHORTCUTS, ...HEADLESS_SHORTCUTS];

/**
 * A chord as Claude Code matches it: modifier spellings folded (`control` is `ctrl`, `opt` and `option`
 * are `alt`, `command` and `super` are `cmd`), modifiers in one order, key names lower case. Two
 * spellings of the same keystrokes compare equal, while a file keeps the person's own spelling.
 */
export function normalizeChord(chord: string): string {
  const alias: Record<string, string> = { control: "ctrl", ctl: "ctrl", opt: "alt", option: "alt", command: "cmd", super: "cmd" };
  return chord
    .trim()
    .split(/\s+/)
    .map((stroke) => {
      const parts = stroke.toLowerCase().split("+");
      const key = parts.pop() ?? "";
      return [...new Set(parts.map((mod) => alias[mod] ?? mod))].sort().concat(key).join("+");
    })
    .join(" ");
}

/** The keybinding action that runs `command`. */
export function commandAction(command: string): string {
  return `${COMMAND_ACTION_PREFIX}${command}`;
}

/** The shortcut whose command is `command`, or undefined. */
export function shortcutForCommand(command: string): HeadlessShortcut | undefined {
  return ALL_SHORTCUTS.find((shortcut) => shortcut.command === command);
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

/** The actions of the shortcut commands, which a keybindings entry is the mod's by. */
export function shortcutActions(): Set<string> {
  return new Set(ALL_SHORTCUTS.map((shortcut) => commandAction(shortcut.command)));
}

/**
 * The chord each shortcut command is bound to in a keybindings file, as the person bound it: a
 * rebinding wins over the default, and a command bound nowhere is absent. `Chat` is read first,
 * because that is the context Claude Code runs a command binding from.
 */
export function boundChords(file: unknown): Map<string, string> {
  const ours = shortcutActions();
  const chatFirst = (block: KeybindingBlock) => Number(block.context === SHORTCUT_CONTEXT);
  const blocks = keybindingBlocks(file).sort((a, b) => chatFirst(b) - chatFirst(a));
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
