import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { resolveStateDir } from "@shared/harness-runtime.mjs";

/**
 * One directory, spelled the single way the filesystem would spell it.
 *
 * `resolve` fixes the spelling; `realpathSync` resolves symlinks. When the leaf does
 * not exist yet, walks up to the deepest ancestor that exists and re-appends the rest.
 */
export function canonicalDirectoryPath(path: string): string {
  let head = resolve(path);
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(head), ...tail);
    } catch {
      const parent = dirname(head);
      if (parent === head) return join(head, ...tail);
      tail.unshift(basename(head));
      head = parent;
    }
  }
}

/**
 * `dev:ino` for a directory that exists, or null when nothing is there to identify.
 *
 * Uses `statSync` (follows a symlink at the path) and `bigint` so large inodes never
 * round past `Number.MAX_SAFE_INTEGER`.
 */
export function directoryIdentity(path: string): string | null {
  const stat = statSync(path, { throwIfNoEntry: false, bigint: true });
  return stat ? `${stat.dev}:${stat.ino}` : null;
}

/**
 * Whether a candidate state home is the one this account's daemon uses when no override
 * is set (`resolveStateDir({}, home)`), so a state dir still under an older name counts
 * and a stale older dir beside the current one does not.
 *
 * Uses filesystem `dev:ino` identity when both paths exist, falling back to canonical
 * path equality without case folding. Shared by skills reconciliation (so a packaged app
 * launched with `MISSION_HOME=~/.mission-control` reconciles the operator's real folders)
 * and Copilot's daemon environment reflection (so desktop users are not told they have a
 * custom state directory).
 */
export function isDefaultStateHome(candidate: string, home: string = homedir()): boolean {
  const standard = resolveStateDir({}, home);
  const explicitId = directoryIdentity(candidate);
  const standardId = directoryIdentity(standard);
  if (explicitId !== null && standardId !== null) return explicitId === standardId;
  return canonicalDirectoryPath(candidate) === canonicalDirectoryPath(standard);
}
