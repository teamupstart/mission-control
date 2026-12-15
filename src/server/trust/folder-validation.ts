// Which paths may enter a repository allowlist, and which may be trusted as a folder.
//
// Every gate asks one prefix matcher (`src/shared/allowlist.ts`), so an allowlist entry trusts
// everything beneath it. That makes the entry itself the thing to guard: an entry at the home
// directory, at `/`, or around Mission Control's own state would trust every repository on the
// machine, including every checkout the daemon makes. The folder routes, and while the
// `trusted-folders` preview is on the older allowlist writers too, check an entry when it is saved.
// Only a folder trusted through `/api/trust/folders` is stored as its resolved path, so a symlink
// re-pointed later cannot widen it; the older allowlist writers store entries as given.
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { stripTrailingSlash } from "@shared/allowlist.ts";
import { TRUSTED_FOLDERS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { CHECK_WORKTREES_DIR, STATE_DIR, WORKTREE_POOLS_DIR, WORKTREES_DIR } from "../config.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { InvalidSettingValue } from "../settings-dispatcher.ts";
import { canonicalize, expandHome, resolvesAtOrAboveHome } from "../repo-index-config.ts";
import { repositoryAtPath } from "../repos.ts";
import { sameOrInsideAny } from "../util/path-identity.ts";

/** Mission Control's own roots, each with the name a refusal reads it by. */
function missionControlRoots(): { path: string; name: string }[] {
  return [
    { path: STATE_DIR, name: "Mission Control's state directory" },
    { path: WORKTREES_DIR, name: "Mission Control's worktrees" },
    { path: WORKTREE_POOLS_DIR, name: "Mission Control's worktree pools" },
    { path: CHECK_WORKTREES_DIR, name: "Mission Control's check worktrees" },
  ];
}

/**
 * The refusal every allowlist writer shares, or null when `entry` may be stored: the filesystem
 * root, the home directory or anything above it, and a path that is or contains one of Mission
 * Control's roots. A repository inside a worktree pool is still an ordinary grant; only a folder
 * is refused there (`validateTrustedFolder`).
 */
export function broadAllowlistEntryRefusal(entry: string, shown: string = entry): string | null {
  const canonical = canonicalize(entry);
  if (canonical === "/") return `"${shown}" is the filesystem root. Name the folder that holds your repositories.`;
  // By spelling and by identity: on a case-insensitive volume `/Users/ALICE` is the home directory
  // `/Users/alice`, and a realpath keeps the spelling it was given.
  if (resolvesAtOrAboveHome(canonical) || sameOrInsideAny(canonicalize(homedir()), [canonical])) {
    return `"${shown}" is at or above your home directory. Name the folder that holds your repositories.`;
  }
  for (const root of missionControlRoots()) {
    const rootPath = canonicalize(root.path);
    if (!sameOrInsideAny(rootPath, [canonical])) continue;
    return sameOrInsideAny(canonical, [rootPath])
      ? `"${shown}" is ${root.name}.`
      : `"${shown}" contains ${root.name} (${root.path}).`;
  }
  return null;
}

/**
 * `broadAllowlistEntryRefusal` for the writers that existed before trusted folders: the Foreman,
 * Workflows, GitHub Inspector and Shipping config routes, `mctl trust` and auto-trust. It refuses
 * only while the `trusted-folders` preview is on, so with the flag off those writers behave
 * exactly as they did before it.
 */
export function existingWriterBroadEntryRefusal(entry: string): string | null {
  return featureEnabled(TRUSTED_FOLDERS_FLAG_ID) ? broadAllowlistEntryRefusal(entry) : null;
}

/**
 * The first entry in `next` that `previous` does not already hold and that fails
 * `existingWriterBroadEntryRefusal`, as its sentence. Entries already stored are left alone, so
 * an operator can still save an unrelated change to a list that holds one written before this
 * check. Null while the `trusted-folders` preview is off.
 */
export function newBroadAllowlistEntryRefusal(
  previous: readonly string[],
  next: readonly string[] | undefined,
): string | null {
  if (!next || !featureEnabled(TRUSTED_FOLDERS_FLAG_ID)) return null;
  const held = new Set(previous.map(stripTrailingSlash));
  for (const entry of next) {
    if (held.has(stripTrailingSlash(entry))) continue;
    const refusal = broadAllowlistEntryRefusal(entry);
    if (refusal) return refusal;
  }
  return null;
}

/**
 * A new broad entry refused by an allowlist owner. An `InvalidSettingValue`, so any settings
 * caller already treats it as a refused value; the config routes answer it with 400 and its
 * sentence.
 */
export class BroadAllowlistEntryError extends InvalidSettingValue {}

/**
 * Throw `BroadAllowlistEntryError` when `next` adds an entry `newBroadAllowlistEntryRefusal`
 * refuses. Called by each allowlist owner before it saves (the Foreman, Workflows, GitHub
 * Inspector and Shipping settings writers in `buildApp`), so every caller of an owner is guarded,
 * not only the route that happens to front it.
 */
export function refuseNewBroadAllowlistEntry(previous: readonly string[], next: readonly string[] | undefined): void {
  const refusal = newBroadAllowlistEntryRefusal(previous, next);
  if (refusal) throw new BroadAllowlistEntryError(refusal);
}

/**
 * A directory the index walk would record as a repository, asked through the walk's own rule
 * (`repositoryAt` in `repos.ts`) so validation and the index can never disagree: the top level of
 * a work tree or a linked worktree, or a bare repository. A directory whose Git metadata cannot be
 * read counts too, so a folder is never trusted on an answer the walk itself would not give. A
 * folder that only sits somewhere inside another work tree is none of these.
 */
export function isRepositoryDirectory(dir: string): boolean {
  return repositoryAtPath(dir).kind !== "none";
}

/**
 * Whether `dir` is confirmed to be a repository now. Unlike `isRepositoryDirectory`, an entry the
 * walk cannot read - its metadata, or a directory above it - is not confirmed: classifying a
 * stored entry, an unreadable one stays the folder it was trusted as.
 */
export function isConfirmedRepository(dir: string): boolean {
  try {
    return repositoryAtPath(dir).kind === "repository";
  } catch {
    return false;
  }
}

/** Whether `dir` exists now as a directory that is not a repository: a folder entry. */
export function isFolderDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory() && !isRepositoryDirectory(dir);
  } catch {
    return false;
  }
}

export type TrustedFolderValidation = { ok: true; path: string } | { ok: false; error: string };

/**
 * Validate a folder to trust and return the resolved path to store. Each refusal is its own
 * sentence, safe to show beside the field it came from.
 */
export function validateTrustedFolder(input: string): TrustedFolderValidation {
  const typed = input.trim();
  const expanded = expandHome(typed);
  if (!isAbsolute(expanded)) return refuse(`"${typed}" is not an absolute path. Start it with / or ~/.`);
  let canonical: string;
  try {
    // `native` answers with the folder's on-disk spelling, which is what the matcher compares
    // repositories' real paths against; the JavaScript realpath keeps a case alias as typed.
    canonical = realpathSync.native(resolve(expanded));
  } catch {
    return refuse(`"${typed}" does not exist. Name a folder that is already on disk.`);
  }
  let directory = false;
  try { directory = statSync(canonical).isDirectory(); } catch { /* answered below */ }
  if (!directory) return refuse(`"${typed}" is not a folder.`);
  const broad = broadAllowlistEntryRefusal(canonical, typed);
  if (broad) return refuse(broad);
  for (const root of missionControlRoots()) {
    if (sameOrInsideAny(canonical, [canonicalize(root.path)])) {
      return refuse(`"${typed}" is inside ${root.name} (${root.path}). Trust the repositories there on their own.`);
    }
  }
  if (isRepositoryDirectory(canonical)) return refuse(`"${typed}" is a repository; add it in Add repositories.`);
  return { ok: true, path: canonical };
}

function refuse(error: string): TrustedFolderValidation {
  return { ok: false, error };
}

