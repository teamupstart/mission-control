import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  HEADLESS_SHORTCUTS,
  SHORTCUT_CONTEXTS,
  commandAction,
  keybindingBlocks,
  type KeybindingBlock,
} from "../shared/headless-shortcuts.ts";

/**
 * Claude Code's keybindings file, which `mctl setup` adds the mod's shortcuts to. The file is the
 * person's own: a chord they bound is never replaced, anything this does not understand is kept as
 * written, and `--off` takes away only the entries whose action is one of the mod's commands.
 */

const SCHEMA_URL = "https://www.schemastore.org/claude-code-keybindings.json";
const DOCS_URL = "https://code.claude.com/docs/en/keybindings";

/** Where Claude Code reads keybindings: `$CLAUDE_CONFIG_DIR/keybindings.json`, else `~/.claude/keybindings.json`. */
export function keybindingsPath(env: Readonly<Record<string, string | undefined>>, home: string): string {
  return join(env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude"), "keybindings.json");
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
  added: number;
  skipped: SkippedChord[];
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

/**
 * Adds every shortcut's chord, in every context the shortcuts need, where it is not already there.
 * A chord bound to something else (or unbound with `null`) is left as it is and reported. A file may
 * hold two blocks for one context; a chord in either counts, and a new one goes in the first.
 */
export function mergeShortcuts(file: unknown): MergeResult {
  const out = asFile(file);
  const list = copiedBindings(out);
  let added = 0;
  const skipped: SkippedChord[] = [];
  for (const context of SHORTCUT_CONTEXTS) {
    const blocks = blocksFor(list, context);
    for (const shortcut of HEADLESS_SHORTCUTS) {
      const wanted = commandAction(shortcut.command);
      const holder = blocks.find((block) => shortcut.chord in block.bindings);
      if (!holder) {
        blocks[0]!.bindings[shortcut.chord] = wanted;
        added += 1;
      } else if (holder.bindings[shortcut.chord] !== wanted) {
        skipped.push({ context, chord: shortcut.chord, action: holder.bindings[shortcut.chord] ?? null });
      }
    }
  }
  return { next: added > 0 ? { ...out, bindings: list } : null, added, skipped };
}

/** Takes away every entry, in any context, whose action runs one of the shortcuts' commands. */
export function removeShortcuts(file: unknown): RemoveResult {
  if (file === null || typeof file !== "object" || Array.isArray(file)) return { next: null, removed: 0 };
  const out = asFile(file);
  const ours = new Set(HEADLESS_SHORTCUTS.map((shortcut) => commandAction(shortcut.command)));
  const list = copiedBindings(out);
  let removed = 0;
  for (const block of list) {
    const read = keybindingBlocks({ bindings: [block] })[0];
    if (!read) continue;
    const bindings = (block as KeybindingBlock).bindings;
    for (const [chord, action] of Object.entries(bindings)) {
      if (typeof action === "string" && ours.has(action)) {
        delete bindings[chord];
        removed += 1;
      }
    }
  }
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
 * changes, never reads half of it.
 */
export async function writeKeybindings(path: string, file: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, `${JSON.stringify(file, null, 2)}\n`, "utf8");
  await rename(temp, path);
}
