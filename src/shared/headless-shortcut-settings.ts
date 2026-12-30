import { z } from "zod";
import { CLAUDE_DEFAULT_KEYS, REFUSED_KEYS } from "./claude-default-keys.ts";
import {
  HEADLESS_SHORTCUTS,
  SCREEN_SHORTCUTS,
  SHORTCUT_CONTEXT,
  commandAction,
  keybindingBlocks,
  normalizeChord,
  shortcutActions,
  shortcutForCommand,
  type KeybindingBlock,
  type Screen,
} from "./headless-shortcuts.ts";

/**
 * The headless shortcuts as Settings > Keyboard reads and changes them, over the parsed contents of
 * Claude Code's `keybindings.json`. That file is the only place the shortcuts are stored; everything
 * here is pure, and the daemon does the reading and writing. Terminal chords and the dashboard's own
 * shortcuts are separate key spaces, so nothing here looks at the dashboard's.
 *
 * Browser safe: no `node:` imports.
 */

export const HEADLESS_ROW_IDS = ["sessions", "inbox", "launcher", "workflows", "retro", "jump"] as const;
export type HeadlessRowId = (typeof HEADLESS_ROW_IDS)[number];

export const HEADLESS_KEYBINDINGS_ROUTE = "/api/headless/keybindings";

/** One row bound to one keystroke. `confirmed` answers a warning that asks first. */
export const HeadlessKeybindingWriteSchema = z.object({
  row: z.enum(HEADLESS_ROW_IDS),
  chord: z.string().min(1).max(64).regex(/^\S+$/),
  confirmed: z.boolean().optional(),
}).strict();
export type HeadlessKeybindingWrite = z.infer<typeof HeadlessKeybindingWriteSchema>;

/** The file as Settings shows it. An `invalid` file is reported and never written. */
export type HeadlessKeybindingsView = { path: string; onePress: boolean } & (
  | { status: "ok"; rows: HeadlessRowValues }
  | { status: "invalid"; error: string }
);

export interface HeadlessRowDef {
  id: HeadlessRowId;
  label: string;
  description: string;
  defaultChord: string;
}

const screenRow = (id: Screen, label: string, description: string): HeadlessRowDef => ({
  id,
  label,
  description,
  defaultChord: SCREEN_SHORTCUTS.find((s) => s.target.kind === "screen" && s.target.screen === id)!.chord,
});

export const HEADLESS_ROWS: readonly HeadlessRowDef[] = [
  screenRow("sessions", "Sessions", "Open or close Sessions."),
  screenRow("inbox", "Inbox", "Open or close the Inbox."),
  screenRow("launcher", "Launcher", "Open or close the launcher."),
  screenRow("workflows", "Workflows", "Open or close Workflows."),
  screenRow("retro", "Retro", "Open or close Retro."),
  {
    id: "jump",
    label: "Jump to",
    description: "The starting key of every jump: sessions 1 to 9, residents (r 1 to 9), next ], previous [ and the sheet /.",
    defaultChord: "ctrl+x",
  },
];

/** The shortcuts "Jump to" moves. The chip chords (`ctrl+x a`, `m`, `w`) are not jumps. */
const JUMP_SHORTCUTS = HEADLESS_SHORTCUTS.filter((s) => ["session", "resident", "step", "sheet"].includes(s.target.kind));

export function headlessRow(id: HeadlessRowId): HeadlessRowDef {
  return HEADLESS_ROWS.find((row) => row.id === id)!;
}

export type ChordWarning =
  | { level: "refused"; message: string }
  | { level: "confirm" | "note"; message: string };

const MODIFIERS: ReadonlySet<string> = new Set(["ctrl", "alt", "cmd", "meta", "shift"]);

/**
 * What saving `chord` on `row` costs, or null for nothing. `chord` is one keystroke in Claude Code's
 * syntax. For "Jump to" it is the starting key, and `ctrl+x`, Claude Code's own leader, costs nothing.
 */
export function chordWarning(row: HeadlessRowId, chord: string): ChordWarning | null {
  const key = normalizeChord(chord);
  const refused = REFUSED_KEYS[key];
  if (refused) return { level: "refused", message: `Not saved: ${refused}.` };
  const parts = key.split("+");
  const name = parts[parts.length - 1]!;
  if (!name || MODIFIERS.has(name) || parts.slice(0, -1).some((part) => !MODIFIERS.has(part))) {
    return { level: "refused", message: "Not saved: that is not a key with its modifiers." };
  }
  if (!parts.some((mod) => mod === "ctrl" || mod === "alt") && !/^f\d{1,2}$/.test(name)) {
    return { level: "refused", message: "Not saved: use ctrl or alt, or the key could no longer be typed." };
  }
  // Without extended key reporting a terminal drops Shift from ctrl and a letter, so the key is
  // judged by what it may arrive as too. The daemon cannot know which terminal is in use.
  if (parts.includes("ctrl") && parts.includes("shift") && /^[a-z]$/.test(name)) {
    const plain = parts.filter((part) => part !== "shift").join("+");
    const lost = `many terminals send ${key} as ${plain}`;
    const never = REFUSED_KEYS[plain];
    if (never) return { level: "refused", message: `Not saved: ${lost}, and ${never}.` };
    const does = CLAUDE_DEFAULT_KEYS[plain]?.does;
    return {
      level: "confirm",
      message: `${lost[0]!.toUpperCase()}${lost.slice(1)}, so it may never fire there${does ? ` (${plain} is Claude Code's "${does}")` : ""}`,
    };
  }
  const known = CLAUDE_DEFAULT_KEYS[key];
  if (known) return { level: known.confirm ? "confirm" : "note", message: `Replaces Claude Code's "${known.does}"` };
  if (key === "ctrl+x" && row !== "jump") return { level: "note", message: `Replaces Claude Code's "ctrl+x shortcuts"` };
  if (parts.includes("cmd")) return { level: "note", message: "Most terminals never send ⌘ to Claude Code" };
  return null;
}

export interface HeadlessRowValue {
  /** What the row is bound to: a chord, or for "Jump to" the starting key. Null when bound nowhere. */
  chord: string | null;
  /** Further chords: a screen's other bindings, or the starting keys of jumps that disagree. */
  others: string[];
}

export type HeadlessRowValues = Record<HeadlessRowId, HeadlessRowValue>;

/** Why this file cannot be edited safely, or null. Writing over either shape would lose what is there. */
export function keybindingsShapeError(file: unknown): string | null {
  if (file === null) return null;
  if (typeof file !== "object" || Array.isArray(file)) return "the file is not a JSON object";
  const bindings = (file as { bindings?: unknown }).bindings;
  if (bindings === undefined) return null;
  if (!Array.isArray(bindings)) return `"bindings" is not a list`;
  const readable = keybindingBlocks(file).filter((block) =>
    Object.values(block.bindings).every((action) => action === null || typeof action === "string"));
  return readable.length === bindings.length ? null : `a block in "bindings" is not a context with its bindings`;
}

const chatBlocks = (file: unknown): KeybindingBlock[] => keybindingBlocks(file).filter((b) => b.context === SHORTCUT_CONTEXT);

/** The chords `Chat`, the one context Claude Code runs a command from, binds to `command`. */
function chordsFor(blocks: readonly KeybindingBlock[], command: string): string[] {
  const action = commandAction(command);
  return blocks.flatMap((block) => Object.entries(block.bindings).flatMap(([chord, bound]) => (bound === action ? [chord] : [])));
}

const firstStroke = (chord: string) => normalizeChord(chord).split(" ")[0]!;

/**
 * Every chord `command`'s jump is bound to. A single key added beside a chord is not a jump chord and
 * stays as it is; a jump bound only to single keys is moved from those.
 */
function jumpChords(chat: readonly KeybindingBlock[], command: string): string[] {
  const all = chordsFor(chat, command);
  const chords = all.filter((chord) => normalizeChord(chord).includes(" "));
  return chords.length > 0 ? chords : all;
}

export function headlessRowValues(file: unknown): HeadlessRowValues {
  const chat = chatBlocks(file);
  const out = {} as HeadlessRowValues;
  for (const shortcut of SCREEN_SHORTCUTS) {
    if (shortcut.target.kind !== "screen") continue;
    const [chord = null, ...others] = chordsFor(chat, shortcut.command);
    out[shortcut.target.screen] = { chord, others };
  }
  const starts = [...new Set(JUMP_SHORTCUTS.flatMap((s) => jumpChords(chat, s.command).map(firstStroke)))];
  out.jump = starts.length === 1 ? { chord: starts[0]!, others: [] } : { chord: null, others: starts };
  return out;
}

/** One entry to bind: in place of `from` where the command has one, else added. */
interface Change {
  command: string;
  from: string | undefined;
  to: string;
}

function whatRuns(action: string | null): string {
  if (action === null) return "is unbound with null";
  const ours = shortcutActions().has(action) ? shortcutForCommand(action.slice("command:".length)) : undefined;
  return ours ? `already does "${ours.description}"` : `already runs ${action}`;
}

/**
 * Why `chord` cannot take `command` among `blocks`: something else holds the chord itself, a key it
 * starts with, or a longer chord it starts. Null when it is free, or already runs `command`.
 */
function conflict(blocks: readonly KeybindingBlock[], chord: string, command: string): string | null {
  const wanted = normalizeChord(chord);
  const own = commandAction(command);
  for (const block of blocks) {
    for (const [bound, action] of Object.entries(block.bindings)) {
      const other = normalizeChord(bound);
      if (other === wanted && action !== own) return `${bound} ${whatRuns(action)}`;
      // An unbound key holds nothing back; only an active one makes a chord wait or never start.
      if (typeof action !== "string") continue;
      if (wanted.startsWith(`${other} `)) return `${bound} ${whatRuns(action)}`;
      if (other.startsWith(`${wanted} `)) return `${bound}, which starts with it, ${whatRuns(action)}`;
    }
  }
  return null;
}

/** Two commands the edit itself would put on one chord, or one chord on the way to the other. */
function collisions(changes: readonly Change[]): string[] {
  return changes.flatMap((a, i) => changes.slice(i + 1).flatMap((b) => {
    if (a.command === b.command) return [];
    const [x, y] = [`${normalizeChord(a.to)} `, `${normalizeChord(b.to)} `];
    if (!x.startsWith(y) && !y.startsWith(x)) return [];
    return [`${b.to} would clash between "${shortcutForCommand(a.command)!.description}" and "${shortcutForCommand(b.command)!.description}"`];
  }));
}

export type RowEdit =
  | { ok: true; next: Record<string, unknown> | null }
  | { ok: false; error: string };

/**
 * The file with `row` bound to `chord`, or `next: null` when it already is. Only the entry a row
 * shows is renamed, in its place; every other entry is carried over as written. A key bound to
 * anything else refuses the whole edit. Warnings are the caller's to apply (`chordWarning`).
 */
export function setHeadlessRow(file: unknown, row: HeadlessRowId, chord: string): RowEdit {
  const shape = keybindingsShapeError(file);
  if (shape) return { ok: false, error: shape };
  const chat = chatBlocks(file);
  const changes = row === "jump" ? jumpChanges(file, chat, chord) : screenChanges(chat, row, chord);
  // Judged against the file with the moving entries already gone, so chords may trade places.
  const moving = new Set(changes.flatMap((c) => (c.from === undefined ? [] : [`${commandAction(c.command)}\n${c.from}`])));
  const remaining = keybindingBlocks(file)
    .filter((block) => block.context === SHORTCUT_CONTEXT || block.context === "Global")
    .map((block) => ({
      context: block.context,
      bindings: Object.fromEntries(
        Object.entries(block.bindings).filter(([bound, action]) => !(block.context === SHORTCUT_CONTEXT && moving.has(`${action}\n${bound}`))),
      ),
    }));
  const taken = [...changes.flatMap((c) => conflict(remaining, c.to, c.command) ?? []), ...collisions(changes)];
  if (taken.length > 0) {
    const named = taken.slice(0, 3).join("; ") + (taken.length > 3 ? `; and ${taken.length - 3} more` : "");
    return { ok: false, error: `Not saved: ${named} in keybindings.json.` };
  }
  return { ok: true, next: changes.length > 0 ? apply(file, changes) : null };
}

function screenChanges(chat: readonly KeybindingBlock[], row: HeadlessRowId, chord: string): Change[] {
  const shortcut = SCREEN_SHORTCUTS.find((s) => s.target.kind === "screen" && s.target.screen === row)!;
  const from = chordsFor(chat, shortcut.command)[0];
  return from !== undefined && normalizeChord(from) === normalizeChord(chord) ? [] : [{ command: shortcut.command, from, to: chord }];
}

/**
 * Every jump moved to start with `start`, keeping the rest of a chord the person changed. A jump with
 * no entry is added, unless it was taken away on purpose: its default chord or its chord under the
 * current start is claimed, or a chord ending as it does is `null`, which an earlier move leaves behind.
 */
function jumpChanges(file: unknown, chat: readonly KeybindingBlock[], start: string): Change[] {
  const current = headlessRowValues(file).jump.chord ?? headlessRow("jump").defaultChord;
  const entries = chat.flatMap((block) => Object.entries(block.bindings)).map(([chord, action]) => [normalizeChord(chord), action] as const);
  const claimed = new Set(entries.map(([chord]) => chord));
  const unbound = new Set(entries.flatMap(([chord, action]) => (action === null ? [chord.split(" ").slice(1).join(" ")] : [])));
  return JUMP_SHORTCUTS.flatMap((shortcut): Change[] => {
    const defaultRest = shortcut.chord.split(" ").slice(1).join(" ");
    const bound = jumpChords(chat, shortcut.command);
    if (bound.length === 0) {
      const removed = unbound.has(defaultRest) || [current, headlessRow("jump").defaultChord].some((key) => claimed.has(normalizeChord(`${key} ${defaultRest}`)));
      return removed ? [] : [{ command: shortcut.command, from: undefined, to: `${start} ${defaultRest}` }];
    }
    return bound.flatMap((from) => {
      const to = `${start} ${from.trim().split(/\s+/).slice(1).join(" ") || defaultRest}`;
      return normalizeChord(from) === normalizeChord(to) ? [] : [{ command: shortcut.command, from, to }];
    });
  });
}

/** `file` with `changes` made in `Chat`, copying whatever it touches. */
function apply(file: unknown, changes: readonly Change[]): Record<string, unknown> {
  const out: Record<string, unknown> = file === null
    ? { $schema: "https://www.schemastore.org/claude-code-keybindings.json", $docs: "https://code.claude.com/docs/en/keybindings" }
    : { ...(file as Record<string, unknown>) };
  const list: unknown[] = Array.isArray(out.bindings) ? [...out.bindings] : [];
  const renames = new Map(changes.flatMap((c) => (c.from === undefined ? [] : [[`${commandAction(c.command)}\n${c.from}`, c.to] as const])));
  const chat: number[] = [];
  list.forEach((block, i) => {
    const read = chatBlocks({ bindings: [block] })[0];
    if (!read) return;
    chat.push(i);
    list[i] = {
      ...(block as object),
      bindings: Object.fromEntries(Object.entries(read.bindings).map(([bound, action]) => [renames.get(`${action}\n${bound}`) ?? bound, action])),
    };
  });
  const added = changes.filter((c) => c.from === undefined);
  if (added.length > 0) {
    if (chat.length === 0) chat.push(list.push({ context: SHORTCUT_CONTEXT, bindings: {} }) - 1);
    const first = list[chat[0]!] as KeybindingBlock;
    list[chat[0]!] = { ...first, bindings: { ...first.bindings, ...Object.fromEntries(added.map((c) => [c.to, commandAction(c.command)])) } };
  }
  return { ...out, bindings: list };
}

/** A browser key name as Claude Code spells it. */
const KEY_NAMES: Readonly<Record<string, string>> = {
  ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right", " ": "space",
};

/**
 * The keystroke of a keydown in Claude Code's syntax, or null for a modifier pressed alone. With alt,
 * the letter or digit the layout reports is used, and the physical key only where the event holds
 * none: macOS turns Option and a letter into a symbol or a dead key.
 */
export function terminalChordFromEvent(e: {
  key: string; code: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean;
}): string | null {
  if (["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock", "Dead"].includes(e.key) && !(e.key === "Dead" && e.altKey)) return null;
  const physical = e.altKey && !/^[a-z0-9]$/i.test(e.key) ? /^(?:Key([A-Z])|Digit([0-9]))$/.exec(e.code) : null;
  const raw = physical ? (physical[1] ?? physical[2])! : e.key;
  const key = KEY_NAMES[raw] ?? raw.toLowerCase();
  const character = raw.length === 1 && raw.toLowerCase() === raw.toUpperCase() && raw !== " " && !physical;
  const mods = [e.ctrlKey && "ctrl", e.altKey && "alt", e.metaKey && "cmd", e.shiftKey && !character && "shift"].filter(Boolean);
  return [...mods, key].join("+");
}
