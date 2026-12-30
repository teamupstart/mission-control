import { REPLACED_SHORTCUTS, SCREEN_SHORTCUTS, SHORTCUT_CONTEXT, commandAction, keybindingBlocks, shortcutsFor } from "../../shared/headless-shortcuts.ts";
import { normalizeChord, keybindingsPath, mergeShortcuts, readKeybindings, removeShortcuts, writeKeybindings, type SkippedChord } from "../keybindings.ts";
import { resolveDeps, type SetupDeps } from "./context.ts";
import { readOnePress } from "./flag.ts";
import type { DoctorCheck, SetupStepOptions, SetupStepResult } from "./types.ts";

export const id = "keys" as const;
export const owner = "P14" as const;
export const implemented = true;

/**
 * Binds the v2 mod's keyboard shortcuts (`ctrl+x i`, `ctrl+x 1` and the rest) in Claude Code's
 * keybindings file, because a mod cannot ship keybindings of its own. Setup is the operator's own
 * act, so it adds what is missing without asking, as the trust step grants without asking. A chord
 * the person bound to something else is theirs: it is left as it is and named. `--off` takes away
 * only this step's entries. Which set is bound follows the `one-press-shortcuts` preview.
 */
export async function run(options: SetupStepOptions): Promise<SetupStepResult> {
  const deps = resolveDeps(options.deps);
  const path = keybindingsPath(deps.env, deps.home);
  // Asked before the file is read: Settings > Keyboard writes this file too, and a daemon call
  // between the read and the write would give its save that long to be overwritten.
  const answered = options.off ? null : await readOnePress(deps);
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
    const onePress = await onePressFor(deps, file, answered);
    const { next, added, moved, removed, skipped } = mergeShortcuts(file, onePress);
    if (next) await writeKeybindings(path, next);
    const parts: string[] = [];
    if (added.length > 0) parts.push(`bound ${chordList(added, onePress)} in ${path}`);
    if (removed.length > 0) parts.push(`removed ${removed.join(", ")}`);
    if (moved.length > 0) parts.push(`moved ${chordList(moved, onePress)} into the ${SHORTCUT_CONTEXT} context, the one Claude Code runs commands from`);
    if (parts.length === 0) parts.push(next ? `tidied the keyboard shortcuts in ${path}` : `the keyboard shortcuts are already bound in ${path}`);
    const taken = skippedChords(skipped);
    if (taken.length > 0) parts.push(`left ${taken.join(", ")} as you bound ${taken.length === 1 ? "it" : "them"}`);
    return { id, status: "ok", message: parts.join("; ") };
  } catch (error) {
    return { id, status: "failed", message: `could not write ${path}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * Which set to bind. With no answer from the daemon the file says, so a daemon that is down never takes
 * bound keys away: screen combinations alone mean the preview was on at the last run. With the commands
 * of both modes bound (a combination the person moved outlives the preview) it cannot tell, and `null`
 * leaves both as they are.
 */
async function onePressFor(deps: SetupDeps, file: unknown, answered: boolean | null): Promise<boolean | null> {
  if (answered !== null) return answered;
  const bound = new Set(keybindingBlocks(file).flatMap((block) => Object.values(block.bindings)));
  const has = (shortcuts: typeof SCREEN_SHORTCUTS) => shortcuts.some((shortcut) => bound.has(commandAction(shortcut.command)));
  if (!has(SCREEN_SHORTCUTS)) return false;
  return has(REPLACED_SHORTCUTS) ? null : true;
}

/** The chords a person presses: the whole set in short on a first run, else each one, the first four named. */
function chordList(chords: readonly string[], onePress: boolean | null): string {
  if (onePress !== null && chords.length === shortcutsFor(onePress).length) {
    const screens = onePress ? "ctrl+s, ctrl+q, ctrl+l, ctrl+f, ctrl+g, ctrl+x a" : "ctrl+x i, d, a";
    return `${chords.length} chords (${screens}, m, w, 1-9, r 1-9, ], [, /)`;
  }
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
 * their choice.
 */
export async function checkKeys(deps: SetupDeps): Promise<DoctorCheck> {
  const path = keybindingsPath(deps.env, deps.home);
  const read = await readKeybindings(path);
  if (read.kind === "invalid") return { name: "keys", status: "warn", message: `cannot read ${path}: ${read.error}`, fix: "Fix or move that file, then run `mctl setup`." };
  const file = read.kind === "file" ? read.file : null;
  // Bound means a Chat entry for the command, on the default chord or one the person chose: Claude
  // Code runs a command binding from Chat and warns about one anywhere else.
  /** Each action bound in the wanted contexts, with a chord it is bound on. */
  const actionsIn = (inContext: (context: string) => boolean) =>
    new Map(keybindingBlocks(file).filter((block) => inContext(block.context)).flatMap((block) => Object.entries(block.bindings).map(([chord, action]) => [action, chord] as const)));
  const chat = actionsIn((context) => context === SHORTCUT_CONTEXT);
  const elsewhere = actionsIn((context) => context !== SHORTCUT_CONTEXT);
  const answered = await readOnePress(deps);
  const onePress = await onePressFor(deps, file, answered);
  const wanted = shortcutsFor(onePress);
  // Off again and setup not yet run since: those keys do nothing but say so. A daemon's "off" is what counts here.
  const inChat = keybindingBlocks(file).filter((block) => block.context === SHORTCUT_CONTEXT).flatMap((block) => Object.entries(block.bindings));
  const stillBound = (chord: string, command: string) => inChat.some(([bound, action]) => normalizeChord(bound) === normalizeChord(chord) && action === commandAction(command));
  const stale = answered !== false ? [] : SCREEN_SHORTCUTS.filter((shortcut) => stillBound(shortcut.chord, shortcut.command));
  if (stale.length > 0) {
    return { name: "keys", status: "warn", message: `one-press shortcuts are off, but ${stale.map((shortcut) => shortcut.chord).join(", ")} are still bound`, fix: "Run `mctl setup`, which gives those keys back to Claude Code." };
  }
  const missing = wanted.filter((shortcut) => !chat.has(commandAction(shortcut.command)));
  if (missing.length === 0) return { name: "keys", status: "ok", message: `all ${wanted.length} keyboard shortcuts are bound` };
  const named = missing.slice(0, 4).map((shortcut) => shortcut.chord).join(", ") + (missing.length > 4 ? ", …" : "");
  // An earlier build bound them in Global and Pane, which Claude Code warns about; say where they must go.
  const misplaced = missing.some((shortcut) => elsewhere.has(commandAction(shortcut.command)));
  const where = misplaced ? ` in the ${SHORTCUT_CONTEXT} context, the one Claude Code runs commands from` : "";
  return {
    name: "keys",
    status: "warn",
    message: `${missing.length} of ${wanted.length} keyboard shortcuts are not bound${where} (${named})`,
    fix: "Run `mctl setup`, which binds the missing ones in the Chat context and leaves chords you bound yourself.",
  };
}
