import { DEFAULT_MOD } from "../../shared/mod-plugins.ts";
import { HEADLESS_SHORTCUTS, SHORTCUT_CONTEXTS, commandAction, keybindingBlocks } from "../../shared/headless-shortcuts.ts";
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
    const { next, added, skipped } = mergeShortcuts(file);
    if (next) await writeKeybindings(path, next);
    const parts = [next ? `bound ${chordCount(added)} in ${path}` : `the keyboard shortcuts are already bound in ${path}`];
    const taken = skippedChords(skipped);
    if (taken.length > 0) parts.push(`left ${taken.join(", ")} as you bound ${taken.length === 1 ? "it" : "them"}`);
    return { id, status: "ok", message: parts.join("; ") };
  } catch (error) {
    return { id, status: "failed", message: `could not write ${path}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function chordCount(entries: number): string {
  // Each chord is bound once per context, so a full first run reads as the chords a person presses.
  const chords = Math.ceil(entries / SHORTCUT_CONTEXTS.length);
  return entries === HEADLESS_SHORTCUTS.length * SHORTCUT_CONTEXTS.length
    ? `${chords} chords (ctrl+x i, d, 1-9, r 1-9, ], [, /)`
    : `${entries} missing chord entr${entries === 1 ? "y" : "ies"}`;
}

/** The skipped chords once each, whichever contexts they were skipped in. */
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
  // Bound from the prompt means a Global entry for the command, on the default chord or one the person chose.
  const global = new Set(
    keybindingBlocks(file)
      .filter((block) => block.context === "Global")
      .flatMap((block) => Object.values(block.bindings)),
  );
  const missing = HEADLESS_SHORTCUTS.filter((shortcut) => !global.has(commandAction(shortcut.command)));
  if (missing.length === 0) return { name: "keys", status: "ok", message: `all ${HEADLESS_SHORTCUTS.length} keyboard shortcuts are bound` };
  const named = missing.slice(0, 4).map((shortcut) => shortcut.chord).join(", ") + (missing.length > 4 ? ", …" : "");
  return {
    name: "keys",
    status: "warn",
    message: `${missing.length} of ${HEADLESS_SHORTCUTS.length} keyboard shortcuts are not bound (${named})`,
    fix: "Run `mctl setup`, which binds the missing ones and leaves chords you bound yourself.",
  };
}
