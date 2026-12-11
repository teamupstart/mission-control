import { mkdirSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { HARNESS_CAPABILITIES } from "@shared/harness-capabilities.ts";
import { skillIdFromDirName } from "@shared/skills.ts";
import { sessionSkillsRoot } from "../../skills/session-bundle.ts";
import { linkCodexHomeOverlay, linkCodexSessionSkills, operatorCodexHome, operatorRolloutPath } from "./resident-home.ts";

// A terminal Codex session's private `CODEX_HOME`, for session-scoped skills
// (`HARNESS_CAPABILITIES.codex.sessionSkills`, delivery `home-overlay`).
//
// Codex 0.172.0 has no flag or configuration key that adds a skill root, so a terminal session
// is handed its skills through its home instead. The overlay is the session bundle's `codex`
// folder: every entry of the operator's Codex home is linked into it unchanged - `config.toml`,
// `auth.json`, `sessions`, the databases - so the session reads and writes the operator's own
// state through the links, exactly as it would without the overlay. Only `skills` is a real
// folder, holding a link to each of the operator's own skills beside the session's copies.
//
// The only writes to the operator's home are two empty folders, each made only when missing: the
// home itself, on a machine where Codex has never run, and its `sessions` folder, on one where
// Codex has never recorded a session. Without them Codex would create that folder inside the
// overlay, where every rollout would be lost with the session. Codex makes the same folders itself
// on its first run, and the resident overlay already does this. The operator approved both
// exceptions to "nothing is written to the operator's Codex home". Nothing of the operator's home
// is changed or removed, and no folder above the home is created: a home whose parent is missing
// goes without the overlay instead (see `delivery.ts`).
//
// The overlay lives inside the bundle, so it goes when the bundle does - on `session_remove`
// and in the startup sweep - and removing it removes links, never what they point at.

/** The folder of the operator's home Codex writes rollouts into, linked into every overlay. */
const ROLLOUTS = "sessions";

/**
 * Build or refresh the overlay at `overlay` (the bundle root, already holding `skills/` with the
 * copies) and return the environment the launch runs with. Creates the operator's empty home and
 * `sessions` folder first when they are missing, so the link has something to point at; throws,
 * before anything is linked, when that cannot be done (a missing parent folder, a file of either
 * name, a home that cannot be written).
 *
 * `CODEX_SQLITE_HOME` keeps Codex's databases in the operator's home even when one does not
 * exist there yet. A `sqlite_home` in the operator's `config.toml` still wins over it (measured
 * against 0.172.0), and a value the daemon already carries is passed on as it is.
 */
export function prepareCodexSessionHome(
  overlay: string,
  options: { operatorHome?: string; env?: NodeJS.ProcessEnv } = {},
): { CODEX_HOME: string; CODEX_SQLITE_HOME: string } {
  const env = options.env ?? process.env;
  const operator = options.operatorHome ?? operatorCodexHome(env);
  ensureRolloutsFolder(operator);
  linkCodexHomeOverlay(overlay, operator, "session-skills");
  linkCodexSessionSkills(join(overlay, "skills"), operator, (name) => skillIdFromDirName(name) !== null);
  return { CODEX_HOME: overlay, CODEX_SQLITE_HOME: env.CODEX_SQLITE_HOME?.trim() || operator };
}

/** Make the operator's home and its `sessions` folder when missing, and nothing above the home. */
function ensureRolloutsFolder(operator: string): void {
  ensureFolder(operator, () => `the folder that would hold the Codex home ${operator} does not exist`);
  ensureFolder(join(operator, ROLLOUTS), () => `the Codex home ${operator} disappeared while its ${ROLLOUTS} folder was being made`);
}

/** Make one empty folder, not its parents; an existing folder is left as it is. */
function ensureFolder(path: string, missingParent: () => string): void {
  try {
    mkdirSync(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST" && statSync(path).isDirectory()) return;
    if (code === "ENOENT") throw new Error(missingParent());
    throw err;
  }
}

function spellings(root: string): string[] {
  try {
    const real = realpathSync(root);
    return real === root ? [root] : [root, real];
  } catch {
    return [root];
  }
}

/**
 * A path Codex reported through a session's private home - a hook's `transcript_path` - as the
 * operator's home spells it, which is where the linked `sessions` folder really is and how a
 * session without the overlay reports the same file. Any other path comes back unchanged.
 */
export function operatorPathFromCodexSessionHome(
  path: string | null | undefined,
  options: { root?: string; operatorHome?: string } = {},
): string | null | undefined {
  const layout = HARNESS_CAPABILITIES.codex.sessionSkills?.layout;
  if (!path || !layout) return path;
  for (const root of spellings(options.root ?? sessionSkillsRoot())) {
    if (!path.startsWith(`${root}${sep}`)) continue;
    const key = path.slice(root.length + 1).split(sep)[0];
    if (!key) return path;
    return operatorRolloutPath(path, join(root, key, ...layout.root), options.operatorHome ?? operatorCodexHome());
  }
  return path;
}
