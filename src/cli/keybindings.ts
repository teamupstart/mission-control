import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  PANE_SHORTCUT_COMMAND,
  REPLACED_SHORTCUTS,
  SCREEN_SHORTCUTS,
  SHORTCUT_CONTEXT,
  commandAction,
  keybindingBlocks,
  keybindingsDir,
  normalizeChord,
  shortcutActions,
  shortcutsFor,
  type KeybindingBlock,
} from "../shared/headless-shortcuts.ts";

/**
 * Claude Code's keybindings file, which `mctl setup` adds the mod's shortcuts to. The file is the
 * person's own: a chord they bound is never replaced, anything this does not understand is kept as
 * written, and `--off` takes away only the entries whose action is one of the mod's commands.
 */

export { normalizeChord };

/** The contexts an earlier build wrote its entries in. Its typed-command entry is the mod's only there. */
const EARLIER_CONTEXTS: ReadonlySet<string> = new Set(["Global", "Pane"]);

/**
 * What an earlier build wrote for the pane chord, before it had a command of its own: the inbox's
 * typed command. Only this exact chord and action, in the contexts that build wrote (`EARLIER_CONTEXTS`),
 * is taken as the mod's, so a person who bound `/mission-control-inbox` to a chord of their own, in
 * `Chat` or anywhere else, keeps it.
 */
const EARLIER_ENTRIES: Readonly<Record<string, string>> = { "ctrl+x i": "command:mission-control-inbox" };

const SCHEMA_URL = "https://www.schemastore.org/claude-code-keybindings.json";
const DOCS_URL = "https://code.claude.com/docs/en/keybindings";

/** Where Claude Code reads keybindings: `$CLAUDE_CONFIG_DIR/keybindings.json`, else `~/.claude/keybindings.json`. */
export function keybindingsPath(env: Readonly<Record<string, string | undefined>>, home: string): string {
  return join(keybindingsDir(env.CLAUDE_CONFIG_DIR, home) ?? join(home, ".claude"), "keybindings.json");
}

/** A chord the person already bound to something else, so the shortcut was left unbound there. */
export interface SkippedChord {
  context: string;
  chord: string;
  /** What the chord runs now; `null` is a chord the person unbound on purpose. */
  action: string | null;
}

export interface MergeResult {
  /** The file to write, or `null` when nothing changed. */
  next: Record<string, unknown> | null;
  /** The default chords newly bound. */
  added: string[];
  /** The mod's chords taken out of another context and bound in `Chat` on the chord they had. */
  moved: string[];
  skipped: SkippedChord[];
  /** The chords taken away because the other mode binds them and this one does not. */
  removed: string[];
}

export interface RemoveResult {
  next: Record<string, unknown> | null;
  removed: number;
}

/** The file as an object to edit, or an empty one with Claude Code's own header. */
function asFile(file: unknown): Record<string, unknown> {
  if (file !== null && typeof file === "object" && !Array.isArray(file)) return { ...(file as Record<string, unknown>) };
  return { $schema: SCHEMA_URL, $docs: DOCS_URL, bindings: [] };
}

/**
 * The file's `bindings` list with each block copied, so editing one never edits the caller's. A
 * block this cannot read is carried over untouched.
 */
function copiedBindings(file: Record<string, unknown>): unknown[] {
  const list = Array.isArray(file.bindings) ? file.bindings : [];
  return list.map((block) => {
    const read = keybindingBlocks({ bindings: [block] })[0];
    return read ? { ...(block as object), bindings: { ...read.bindings } } : block;
  });
}

/** The blocks of `context`, copies already, creating one at the end when the file has none. */
function blocksFor(list: unknown[], context: string): KeybindingBlock[] {
  const found = list.filter((block): block is KeybindingBlock => keybindingBlocks({ bindings: [block] })[0]?.context === context);
  if (found.length > 0) return found;
  const made: KeybindingBlock = { context, bindings: {} };
  list.push(made);
  return [made];
}

/** What an entry of the mod's runs now, or null when the entry is not the mod's. */
function modAction(context: string, chord: string, action: string | null, ours: ReadonlySet<string>): string | null {
  if (typeof action !== "string") return null;
  if (ours.has(action)) return action;
  return EARLIER_CONTEXTS.has(context) && EARLIER_ENTRIES[normalizeChord(chord)] === action ? commandAction(PANE_SHORTCUT_COMMAND) : null;
}

/**
 * Takes the mod's entries out of the file, in file order, and drops a block that leaves empty. With
 * `keepRight`, an entry already as the mod wants it (a current command, in `Chat`) stays. Returns each
 * one taken, its action as the mod runs it now.
 */
function takeModEntries(list: unknown[], keepRight: boolean): { chord: string; action: string }[] {
  const ours = shortcutActions();
  const taken: { chord: string; action: string }[] = [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const read = keybindingBlocks({ bindings: [list[i]] })[0];
    if (!read) continue;
    const bindings = (list[i] as KeybindingBlock).bindings;
    const before = Object.keys(bindings).length;
    const here: { chord: string; action: string }[] = [];
    for (const [chord, action] of Object.entries(bindings)) {
      const now = modAction(read.context, chord, action, ours);
      if (now === null || (keepRight && read.context === SHORTCUT_CONTEXT && now === action)) continue;
      delete bindings[chord];
      here.push({ chord, action: now });
    }
    taken.unshift(...here);
    if (before > 0 && Object.keys(bindings).length === 0) list.splice(i, 1);
  }
  return taken;
}

/**
 * Takes out the entries only the other mode binds, on their default chords: with the one-press preview
 * on, `ctrl+x i` and `ctrl+x d`; with it off, the screen combinations, so their keys go back to Claude
 * Code. An entry on a chord the person chose is theirs and stays. Returns the chords taken.
 */
function takeOtherMode(list: unknown[], onePress: boolean): string[] {
  const others = new Map((onePress ? REPLACED_SHORTCUTS : SCREEN_SHORTCUTS).map((s) => [normalizeChord(s.chord), commandAction(s.command)]));
  const ours = shortcutActions();
  const taken: string[] = [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const read = keybindingBlocks({ bindings: [list[i]] })[0];
    if (!read) continue;
    const bindings = (list[i] as KeybindingBlock).bindings;
    const before = Object.keys(bindings).length;
    for (const [chord, action] of Object.entries(bindings)) {
      const now = modAction(read.context, chord, action, ours);
      if (now === null || others.get(normalizeChord(chord)) !== now) continue;
      delete bindings[chord];
      taken.push(chord);
    }
    if (before > 0 && Object.keys(bindings).length === 0) list.splice(i, 1);
  }
  return taken;
}

/** What `chord` runs in `blocks`, first block first; `undefined` when none binds it. */
function boundIn(blocks: readonly KeybindingBlock[], chord: string): string | null | undefined {
  const wanted = normalizeChord(chord);
  for (const block of blocks) {
    for (const [bound, action] of Object.entries(block.bindings)) if (normalizeChord(bound) === wanted) return action;
  }
  return undefined;
}

/**
 * An active single-key binding on the first stroke of a chord (`ctrl+x` for `ctrl+x d`): the person
 * reclaimed the prefix by unbinding its default chords, and a longer chord under it would make that
 * key wait for a second stroke again. Returns the binding, or undefined.
 */
function prefixBinding(blocks: readonly KeybindingBlock[], chord: string): string | undefined {
  const strokes = normalizeChord(chord).split(" ");
  if (strokes.length < 2) return undefined;
  const action = boundIn(blocks, strokes[0]!);
  return typeof action === "string" ? action : undefined;
}

/**
 * The first binding that starts with the single key `chord` (`ctrl+s x`): binding the key alone would
 * take the person's longer chord away. Undefined for a chord of two strokes or more, or when none does.
 */
function chordUnder(blocks: readonly KeybindingBlock[], chord: string): { chord: string; action: string } | undefined {
  const wanted = normalizeChord(chord);
  if (wanted.includes(" ")) return undefined;
  for (const block of blocks) {
    for (const [bound, action] of Object.entries(block.bindings)) {
      if (typeof action === "string" && normalizeChord(bound).startsWith(`${wanted} `)) return { chord: bound, action };
    }
  }
  return undefined;
}

/**
 * Binds every shortcut in the `Chat` context, where Claude Code runs a command binding.
 *
 * - The mod's entries in any other context (an earlier build's `Global` and `Pane`) move to `Chat` on
 *   the chord they had, so a chord the person moved there stays moved.
 * - A shortcut whose command `Chat` already binds, on any chord, is bound: a rebinding is the
 *   person's, and its default chord is not added back beside it.
 * - A default chord bound to something else in `Chat` or `Global` (or unbound with `null`) is left as
 *   it is and reported. A file may hold two blocks for one context; a new chord goes in the first.
 * - `onePress` picks the set (`shortcutsFor`): the other set's default chords are taken away first.
 *   `null` takes neither mode's own chords away and adds neither.
 */
export function mergeShortcuts(file: unknown, onePress: boolean | null = false): MergeResult {
  const out = asFile(file);
  const list = copiedBindings(out);
  const removed = onePress === null ? [] : takeOtherMode(list, onePress);
  const misplaced = takeModEntries(list, true);
  const chat = blocksFor(list, SHORTCUT_CONTEXT);
  const global = keybindingBlocks({ bindings: list }).filter((block) => block.context === "Global");
  const chatActions = () => new Set(chat.flatMap((block) => Object.values(block.bindings)));

  const moved: string[] = [];
  const skipped: SkippedChord[] = [];
  // A person's `Global` entry applies in `Chat` too, so both are checked.
  const applicable = [...chat, ...global];
  for (const { chord, action } of misplaced) {
    if (chatActions().has(action)) continue;
    const taken = boundIn(chat, chord);
    const takenGlobal = boundIn(global, chord);
    const prefix = prefixBinding(applicable, chord);
    if (taken !== undefined) skipped.push({ context: SHORTCUT_CONTEXT, chord, action: taken });
    else if (takenGlobal !== undefined) skipped.push({ context: "Global", chord, action: takenGlobal });
    else if (prefix !== undefined) skipped.push({ context: SHORTCUT_CONTEXT, chord: chord.split(/\s+/)[0]!, action: prefix });
    else {
      chat[0]!.bindings[chord] = action;
      moved.push(chord);
    }
  }

  const added: string[] = [];
  for (const shortcut of shortcutsFor(onePress)) {
    const wanted = commandAction(shortcut.command);
    if (chatActions().has(wanted)) continue;
    const inChat = boundIn(chat, shortcut.chord);
    const inGlobal = boundIn(global, shortcut.chord);
    if (inChat !== undefined) skipped.push({ context: SHORTCUT_CONTEXT, chord: shortcut.chord, action: inChat });
    else if (inGlobal !== undefined) skipped.push({ context: "Global", chord: shortcut.chord, action: inGlobal });
    else if (chordUnder(applicable, shortcut.chord) !== undefined) {
      const under = chordUnder(applicable, shortcut.chord)!;
      skipped.push({ context: SHORTCUT_CONTEXT, chord: under.chord, action: under.action });
    } else if (prefixBinding(applicable, shortcut.chord) !== undefined) {
      skipped.push({ context: SHORTCUT_CONTEXT, chord: shortcut.chord.split(/\s+/)[0]!, action: prefixBinding(applicable, shortcut.chord)! });
    } else {
      chat[0]!.bindings[shortcut.chord] = wanted;
      added.push(shortcut.chord);
    }
  }
  const changed = added.length > 0 || misplaced.length > 0 || removed.length > 0;
  return { next: changed ? { ...out, bindings: list } : null, added, moved, removed, skipped };
}

/**
 * Takes away every entry, in any context, whose action runs one of the shortcuts' commands (and an
 * earlier build's pane entry), and a block that leaves empty.
 */
export function removeShortcuts(file: unknown): RemoveResult {
  if (file === null || typeof file !== "object" || Array.isArray(file)) return { next: null, removed: 0 };
  const out = asFile(file);
  const list = copiedBindings(out);
  const removed = takeModEntries(list, false).length;
  return { next: removed > 0 ? { ...out, bindings: list } : null, removed };
}

/** What reading the file found: its contents, nothing there yet, or a file that is not JSON. */
export type KeybindingsRead = { kind: "file"; file: unknown } | { kind: "missing" } | { kind: "invalid"; error: string };

export async function readKeybindings(path: string): Promise<KeybindingsRead> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "invalid", error: error instanceof Error ? error.message : String(error) };
  }
  if (text.trim() === "") return { kind: "missing" };
  try {
    return { kind: "file", file: JSON.parse(text) };
  } catch (error) {
    return { kind: "invalid", error: `not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * Writes the file through a temporary sibling and a rename, so Claude Code, which reloads it as it
 * changes, never reads half of it. A symlinked file is resolved first and its target is replaced, so
 * the link (into a dotfiles checkout, say) stays in place. An existing file keeps its permissions and
 * a new one is owner-only, whatever the umask.
 */
export async function writeKeybindings(path: string, file: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  let target = path;
  let mode = 0o600;
  try {
    target = await realpath(path);
    mode = (await stat(target)).mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temp = `${target}.${randomUUID()}.tmp`;
  await writeFile(temp, `${JSON.stringify(file, null, 2)}\n`, { encoding: "utf8", mode });
  await chmod(temp, mode);
  await rename(temp, target);
}
