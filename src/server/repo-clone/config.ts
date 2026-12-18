// The clone folder (`repoClone.directory`): where clones from GitHub land. One app-config entry,
// empty until the operator confirms a folder, with D3's suggestion beside it. Every write and every
// clone goes through `validateCloneDirectory`, so a folder restored from a backup written on
// another machine, or one that became unsafe since it was saved, is judged again when it is used.
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { DEFAULT_INDEXED_DIRECTORIES } from "@shared/repo-index.ts";
import {
  RepoCloneConfigSchema,
  suggestCloneDirectory,
  type CloneDirectorySuggestion,
  type RepoCloneConfig,
  type RepoCloneConfigView,
  type RepoCloneErrorCode,
} from "@shared/repo-clone.ts";
import { indexedRootFor } from "@shared/trusted-folders.ts";
import { getAppConfig, setAppConfig } from "../db.ts";
import {
  canonicalize,
  expandHome,
  indexedDirectories,
  repositoryIndexEnvironmentOverride,
} from "../repo-index-config.ts";
import { isScanUnavailable, listRepos } from "../repos.ts";
import { broadAllowlistEntryRefusal, missionControlRoots } from "../trust/folder-validation.ts";
import { sameOrInsideAny } from "../util/path-identity.ts";

const CONFIG_ENTRY = APP_CONFIG_ENTRIES.repoClone;

export type CloneDirectoryValidation =
  | { ok: true; path: string }
  | { ok: false; code: Extract<RepoCloneErrorCode, "directory" | "index-managed">; error: string };

export function getRepoCloneConfig(): RepoCloneConfig {
  return RepoCloneConfigSchema.parse(getAppConfig(CONFIG_ENTRY) ?? {});
}

/** `path` with its existing part resolved through symlinks, so a folder not yet created is judged where it will land. */
function canonicalFuture(path: string): string {
  const absolute = resolve(path);
  const missing: string[] = [];
  let at = absolute;
  for (;;) {
    try {
      return join(realpathSync.native(at), ...missing.reverse());
    } catch {
      const parent = dirname(at);
      if (parent === at) return absolute;
      missing.push(basename(at));
      at = parent;
    }
  }
}

/** The nearest ancestor (or the folder itself) that has a `.git` entry: a clone must not nest in a work tree. */
function enclosingWorkTree(path: string): string | null {
  for (let at = path; ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return at;
    if (dirname(at) === at) return null;
  }
}

/**
 * The refusal sentence for a clone folder, or the resolved path to use. Absolute after `~`, not
 * the filesystem root, not at or above home, not Mission Control's own state, not inside a
 * git work tree, an existing folder rather than a file, and - while `MISSION_WORKSPACE_DIRS`
 * manages the index - inside one of its directories, because a clone the index cannot see would
 * be invisible.
 */
export function validateCloneDirectory(input: string): CloneDirectoryValidation {
  const typed = input.trim();
  if (!typed) return refuse("Name a folder.");
  const expanded = expandHome(typed);
  if (!isAbsolute(expanded)) return refuse(`"${typed}" is not an absolute path. Start it with / or ~/.`);
  const path = canonicalFuture(expanded);
  if (existsSync(path)) {
    let directory = false;
    try { directory = statSync(path).isDirectory(); } catch { /* answered below */ }
    if (!directory) return refuse(`"${typed}" is not a folder.`);
  }
  const broad = broadAllowlistEntryRefusal(path, typed);
  if (broad) return refuse(broad);
  for (const mcRoot of missionControlRoots()) {
    if (sameOrInsideAny(path, [canonicalize(mcRoot.path)])) {
      return refuse(`"${typed}" is inside ${mcRoot.name} (${mcRoot.path}). Choose a folder of your own.`);
    }
  }
  const workTree = enclosingWorkTree(path);
  if (workTree) {
    return refuse(`"${typed}" is inside the git repository at ${workTree}. Choose a folder that is not part of another repository.`);
  }
  const override = repositoryIndexEnvironmentOverride();
  if (override && indexedRootFor(path, indexedDirectories().map(canonicalize)) === null) {
    return {
      ok: false,
      code: "index-managed",
      error: `"${typed}" is not inside the indexed directories, which ${override.variable} sets, so a clone there would be invisible. Choose a folder inside one of them, or change ${override.variable}.`,
    };
  }
  return { ok: true, path };
}

function refuse(error: string): CloneDirectoryValidation {
  return { ok: false, code: "directory", error };
}

/** The saved clone folder if it still passes validation, else null: unsaved, or no longer safe. */
export function savedCloneDirectory(): string | null {
  const { directory } = getRepoCloneConfig();
  if (!directory) return null;
  const valid = validateCloneDirectory(directory);
  return valid.ok ? valid.path : null;
}

/** Store a validated folder, returning what was stored. */
export function saveCloneDirectory(path: string): string {
  setAppConfig(CONFIG_ENTRY, { directory: path });
  return path;
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/** D3's suggestion from what is indexed now. A scan that cannot answer counts as nothing indexed. */
export async function cloneDirectorySuggestion(): Promise<CloneDirectorySuggestion> {
  let repos: string[] = [];
  try {
    repos = await listRepos();
  } catch (error) {
    if (!isScanUnavailable(error)) throw error;
  }
  const home = canonicalize(homedir());
  return suggestCloneDirectory({
    repos,
    existingDefaults: DEFAULT_INDEXED_DIRECTORIES.map((entry) => canonicalize(entry)).filter(isDirectory),
    home,
  });
}

export async function cloneConfigView(): Promise<RepoCloneConfigView> {
  const suggested = await cloneDirectorySuggestion();
  const saved = savedCloneDirectory();
  return {
    directory: saved ?? suggested.path,
    source: saved ? "saved" : "suggested",
    suggested,
    indexManagedBy: repositoryIndexEnvironmentOverride() ? "environment" : null,
  };
}
