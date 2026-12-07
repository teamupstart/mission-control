import { DEFAULT_MOD } from "../../shared/mod-plugins.ts";
import { HEADLESS_SHORTCUTS, SHORTCUT_CONTEXT, commandAction, keybindingBlocks } from "../../shared/headless-shortcuts.ts";
import { keybindingsPath, mergeShortcuts, readKeybindings, removeShortcuts, writeKeybindings, type SkippedChord } from "../keybindings.ts";
import { resolveDeps, type SetupDeps } from "./context.ts";
import type { DoctorCheck, SetupStepOptions, SetupStepResult } from "./types.ts";

export const id = "keys" as const;
export const owner = "P14" as const;
export const implemented = true;

/**
 * Binds the v2 mod's keyboard shortcuts (`ctrl+x i`, `ctrl+x 1` and the rest) in Claude Code's
 * keybindings file, because a mod cannot ship keybindings of its own. Setup is the operator's own
 * act, so it adds what is missing without asking, as the trust step grants without asking. A chord
 * the person bound to something else is theirs: it is left as it is and named. `--off` takes away
 * only this step's entries. With `--mod v1` there is nothing to bind: v1 has no shortcuts.
 */
export async function run(options: SetupStepOptions): Promise<SetupStepResult> {
  const deps = resolveDeps(options.deps);
  if (!options.off && (deps.mod ?? DEFAULT_MOD) !== "v2") return { id, status: "ok", message: "the v1 mod has no keyboard shortcuts to bind" };
  const path = keybindingsPath(deps.env, deps.home);
  const read = await readKeybindings(path);
  if (read.kind === "invalid") {
    return { id, status: "failed", message: `could not read ${path} (${read.error}); fix or move it, then run \`mctl setup\` again` };
  }
  const file = read.kind === "file" ? read.file : null;
  try {
    if (options.off) {
      const { next, removed } = removeShortcuts(file);
      if (!next) return { id, status: "ok", message: "no Mission Control keyboard shortcuts were bound" };
      await writeKeybindings(path, next);
      return { id, status: "ok", message: `removed ${removed} Mission Control keyboard shortcut${removed === 1 ? "" : "s"} from ${path}` };
    }
    const { next, added, moved, skipped } = mergeShortcuts(file);
    if (next) await writeKeybindings(path, next);
    const parts: string[] = [];
    if (added.length > 0) parts.push(`bound ${chordList(added)} in ${path}`);
    if (moved.length > 0) parts.push(`moved ${chordList(moved)} into the ${SHORTCUT_CONTEXT} context, the one Claude Code runs commands from`);
    if (parts.length === 0) parts.push(next ? `tidied the keyboard shortcuts in ${path}` : `the keyboard shortcuts are already bound in ${path}`);
    const taken = skippedChords(skipped);
    if (taken.length > 0) parts.push(`left ${taken.join(", ")} as you bound ${taken.length === 1 ? "it" : "them"}`);
    return { id, status: "ok", message: parts.join("; ") };
  } catch (error) {
    return { id, status: "failed", message: `could not write ${path}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** The chords a person presses: the whole set in short on a first run, else each one, the first four named. */
function chordList(chords: readonly string[]): string {
  if (chords.length === HEADLESS_SHORTCUTS.length) return `${chords.length} chords (ctrl+x i, d, 1-9, r 1-9, ], [, /)`;
  const named = chords.slice(0, 4).join(", ") + (chords.length > 4 ? ", …" : "");
  return chords.length === 1 ? named : `${chords.length} chords (${named})`;
}

/** The skipped chords once each. */
function skippedChords(skipped: readonly SkippedChord[]): string[] {
  return [...new Set(skipped.map((s) => s.chord))];
}

/**
 * `mctl doctor`'s `keys` line: whether every shortcut is bound from the prompt. A warning, never a
 * failure: the mod works without its shortcuts, and a chord the person took for something else is
 * their choice. The v1 mod has none to check.
 */
export async function checkKeys(deps: SetupDeps, mod: string): Promise<DoctorCheck> {
  if (mod !== "v2") return { name: "keys", status: "ok", message: "the v1 mod has no keyboard shortcuts" };
  const path = keybindingsPath(deps.env, deps.home);
  const read = await readKeybindings(path);
  if (read.kind === "invalid") return { name: "keys", status: "warn", message: `cannot read ${path}: ${read.error}`, fix: "Fix or move that file, then run `mctl setup`." };
  const file = read.kind === "file" ? read.file : null;
  // Bound means a Chat entry for the command, on the default chord or one the person chose: Claude
  // Code runs a command binding from Chat and warns about one anywhere else.
  const actionsIn = (wanted: (context: string) => boolean) =>
    new Set(keybindingBlocks(file).filter((block) => wanted(block.context)).flatMap((block) => Object.values(block.bindings)));
  const chat = actionsIn((context) => context === SHORTCUT_CONTEXT);
  const elsewhere = actionsIn((context) => context !== SHORTCUT_CONTEXT);
  const missing = HEADLESS_SHORTCUTS.filter((shortcut) => !chat.has(commandAction(shortcut.command)));
  if (missing.length === 0) return { name: "keys", status: "ok", message: `all ${HEADLESS_SHORTCUTS.length} keyboard shortcuts are bound` };
  const named = missing.slice(0, 4).map((shortcut) => shortcut.chord).join(", ") + (missing.length > 4 ? ", …" : "");
  // An earlier build bound them in Global and Pane, which Claude Code warns about; say where they must go.
  const misplaced = missing.some((shortcut) => elsewhere.has(commandAction(shortcut.command)));
  const where = misplaced ? ` in the ${SHORTCUT_CONTEXT} context, the one Claude Code runs commands from` : "";
  return {
    name: "keys",
    status: "warn",
    message: `${missing.length} of ${HEADLESS_SHORTCUTS.length} keyboard shortcuts are not bound${where} (${named})`,
    fix: "Run `mctl setup`, which binds the missing ones in the Chat context and leaves chords you bound yourself.",
  };
}
