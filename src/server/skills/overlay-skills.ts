import { lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { skillIdFromDirName } from "@shared/skills.ts";

// The skills folder of a launch's private copy of a harness home (`SessionSkillsDelivery`
// `home-overlay`): a REAL folder, where the operator's home has a folder the harness reads one
// level deep. It holds a link to each of the operator's own entries, so everything the operator
// installed still loads, and a link to each of the session bundle's `mission-<id>` copies.
//
// Links, not copies, in both directions: the bundle owns its copies and rewrites them in place
// (`session-bundle.ts`), and the operator owns their entries. What a toggle changes on either
// side reaches this folder the next time it is synced, which the daemon does on every skills
// change (`refreshSessionSkillOverlays`), before the reload loop tells the session to re-read it.

/**
 * Make `folder` hold exactly a link to each entry of `operatorSkills` and to each of our copies
 * in `bundleSkills`, a bundle copy taking the name when both have one. The duplicate rule keeps
 * a bundle from holding a skill one of our live links already delivers, so a clash means the
 * operator's entry under our prefix delivers nothing we ship.
 *
 * Only links are ever removed. Anything else in the folder was written there by the harness
 * itself (an install while the session ran) and is left alone, as is any link whose name it
 * would otherwise take. A link at `folder` itself, left by a launch that linked the operator's
 * whole folder, is replaced. Returns whether anything moved.
 */
export function syncOverlaySkillsFolder(folder: string, operatorSkills: string, bundleSkills: string | null): boolean {
  let changed = false;
  try {
    if (lstatSync(folder).isSymbolicLink()) {
      rmSync(folder, { force: true });
      changed = true;
    }
  } catch {
    // Absent: made below.
  }
  mkdirSync(folder, { recursive: true, mode: 0o700 });

  const wanted = new Map<string, string>();
  for (const name of entries(operatorSkills)) wanted.set(name, join(operatorSkills, name));
  if (bundleSkills) {
    for (const name of entries(bundleSkills)) {
      if (skillIdFromDirName(name) !== null) wanted.set(name, join(bundleSkills, name));
    }
  }

  for (const name of entries(folder)) {
    const path = join(folder, name);
    let link: string | null = null;
    try {
      if (lstatSync(path).isSymbolicLink()) link = readlinkSync(path);
    } catch {
      continue;
    }
    if (link === null) {
      // The harness's own write: never ours to remove, and no link can take its place.
      wanted.delete(name);
      continue;
    }
    if (wanted.get(name) === link) {
      wanted.delete(name);
      continue;
    }
    rmSync(path, { force: true });
    changed = true;
  }
  for (const [name, target] of wanted) {
    symlinkSync(target, join(folder, name));
    changed = true;
  }
  return changed;
}

function entries(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}
