import { createHash } from "node:crypto";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { readFile, realpath as realpathAsync, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { WORKTREE_POOLS_DIR } from "../config.ts";
import { locateExecutableSync } from "../executables/locator.ts";
import { isolatedGitEnvironment } from "../git/worktree-tree.ts";
import { run, runUnanswered } from "./exec.ts";

const bareConfigCache = new Map<string, { source: string; bare: boolean }>();

/** Recognize only plain config syntax; null delegates every other form to Git. */
function literalBareConfig(source: string): boolean | null {
  const normalized = source.replace(/\r\n/g, "\n");
  if (/[^\t\n\x20-\x7e]/.test(normalized)) return null;
  let inSection = false;
  let inCore = false;
  let bare: boolean | undefined;
  for (const raw of normalized.split("\n")) {
    const line = raw.split(/[;#]/, 1)[0]!.trim();
    if (!line) continue;
    const section = /^\[([a-z][a-z0-9-]*)(?:[ \t]+"([^"\\]*)")?\]$/i.exec(line);
    if (section) {
      const name = section[1]!.toLowerCase();
      if (name === "include" || name === "includeif") return null;
      inSection = true;
      inCore = name === "core" && section[2] === undefined;
      continue;
    }
    const entry = /^([a-z][a-z0-9-]*)(?:[ \t]*=[ \t]*([^"\\]*))?$/i.exec(line);
    if (!inSection || !entry) return null;
    if (inCore && entry[1]!.toLowerCase() === "bare") {
      // Git owns duplicate precedence and alternate boolean spellings, including
      // implicit/empty values. Never accept the first match before reading the rest.
      const value = entry[2] ?? "";
      if (bare !== undefined || !/^(true|false)$/i.test(value)) return null;
      bare = value.toLowerCase() === "true";
    }
  }
  return bare ?? false;
}

/**
 * The one synchronous Git boundary in this module: the located Git, its environment, a short
 * timeout and a bounded output. Null when Git cannot be located.
 */
function runGitSync(args: string[], maxBuffer = 64 * 1024): SpawnSyncReturns<string> | null {
  const executable = locateExecutableSync("git");
  if (!executable) return null;
  return spawnSync(executable.path, args, { encoding: "utf8", env: executable.env, timeout: 4_000, maxBuffer });
}

/**
 * What a repository's config says about `core.bare` without asking Git: the plain-syntax answer,
 * or the cached one for an unchanged cacheable config. Undefined means only Git can say.
 */
function bareFromConfigSource(dir: string, source: string): boolean | undefined {
  const literal = literalBareConfig(source);
  if (literal !== null) return literal;
  const cached = bareConfigCache.get(dir);
  return bareConfigCacheable(source) && cached?.source === source ? cached.bare : undefined;
}

/**
 * Ordinary configs are stable across discovery ticks. Both include and includeIf can change
 * independently, so Git re-reads them rather than trusting the parent's cache.
 */
function bareConfigCacheable(source: string): boolean {
  return !/^\s*\[\s*include/im.test(source);
}

/** The Git call that reads `core.bare` the way Git itself would, includes and all. */
function bareConfigArgs(dir: string): string[] {
  return [`--git-dir=${dir}`, "config", "--file", join(dir, "config"), "--includes", "--type=bool", "--get", "core.bare"];
}

/** Git's answer to `bareConfigArgs`, remembered for a cacheable config. Null for any answer that is not one. */
function bareFromGitAnswer(dir: string, source: string, status: number, stdout: string, stderr: string): boolean | null {
  if (status !== 0 && status !== 1) return null;
  const value = stdout.trim();
  if (status === 0 && value !== "true" && value !== "false") return null;
  if (status === 1 && (value || stderr.trim())) return null;
  const bare = value === "true";
  if (bareConfigCacheable(source)) {
    if (bareConfigCache.size >= 256) bareConfigCache.delete(bareConfigCache.keys().next().value!);
    bareConfigCache.set(dir, { source, bare });
  }
  return bare;
}

/** Keep ordinary checkouts cheap; Git parses quoted, included, or unsupported configs. */
function bareGitDirectory(dir: string): boolean | null {
  let source: string;
  try {
    source = readFileSync(join(dir, "config"), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : null;
  }
  const known = bareFromConfigSource(dir, source);
  if (known !== undefined) return known;
  const result = runGitSync(bareConfigArgs(dir));
  if (!result || result.error || result.signal || result.status === null) return null;
  return bareFromGitAnswer(dir, source, result.status, result.stdout, result.stderr);
}

/** Preserve unknown metadata/config state so ownership walks cannot cross it. */
export function bareRepositoryStatus(dir: string): boolean | null {
  try {
    if (!statSync(join(dir, "HEAD")).isFile()
      || !statSync(join(dir, "objects")).isDirectory()
      || !statSync(join(dir, "refs")).isDirectory()) return false;
    return bareGitDirectory(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? false : null;
  }
}

/** A bare repository is Git metadata at the root, not a name ending in .git. */
export function isBareRepository(dir: string): boolean {
  return bareRepositoryStatus(dir) === true;
}

export interface GitInfo {
  branch: string | null;
  /**
   * The worktree root (the dir holding `.git`), resolved through symlinks so it
   * compares equal to git's own `rev-parse --show-toplevel`. Null when the dir
   * isn't in a working checkout (including bare repositories). Distinguishes the
   * same checkout from the same branch in another worktree.
   */
  root: string | null;
  /**
   * The root of the repo every linked worktree of this checkout SHARES - i.e. the
   * main checkout, derived from the common git dir. Equals `root` for a normal
   * checkout; for a linked worktree it points back at the main repo instead of at
   * the worktree's own throwaway directory. Null when the dir isn't in a repo.
   *
   * Exists so identity questions ("is this the ai-harness repo?") stop being asked
   * as location questions ("is this path under the ai-harness directory?"). A
   * worktree of an allowlisted repo lives nowhere near it on disk - under
   * `~/.treehouse/...` or the daemon's own worktrees dir - so a path prefix says
   * "no" about the very repo the user allowlisted. `repoRoot` is what makes
   * Foreman's allowlist mean the repo rather than the directory.
   */
  repoRoot: string | null;
}

/**
 * Read git info by walking up to the repo root, with Git's config parsing cached
 * between configuration changes.
 * Returns the branch (or null when detached) and the checkout/repository roots.
 *
 * Handles linked worktrees (and submodules), where `.git` is a FILE pointing at
 * the real git dir (`gitdir: <path>`) and shared config lives in the commondir -
 * without this, agents in a dispatched worktree show no branch and never gate.
 */
export function gitInfo(cwd: string | null): GitInfo {
  const none: GitInfo = { branch: null, root: null, repoRoot: null };
  if (!cwd) return none;
  const found = resolveGitDir(cwd);
  if (!found) return none;
  let head: string;
  try {
    head = readFileSync(join(found.gitDir, "HEAD"), "utf8").trim();
  } catch {
    return none;
  }
  const common = commonDir(found.gitDir);
  const owner = mainRootFromCommonDir(common);
  return {
    branch: branchFromHead(head),
    root: isBareRepository(common) && realPath(found.gitDir) === realPath(common)
      ? null : realPath(found.root),
    repoRoot: owner ? realPath(owner) : null,
  };
}

/**
 * The main checkout's root, from a common git dir.
 *
 * A non-bare repo's common dir is the main worktree's `.git`, so its parent is the
 * root that every linked worktree shares. A BARE repo has no worktree at all and
 * its common dir is the repo itself (`/srv/repo.git`) - taking the parent there
 * would name the directory that merely CONTAINS the repo, which for an allowlist
 * would silently clear every sibling repo next to it. A bare directory named `.git`
 * still owns itself; the name alone cannot prove that its parent is a checkout.
 */
function mainRootFromCommonDir(common: string): string | null {
  if (basename(common) !== ".git") return bareRepositoryStatus(common) === null ? null : common;
  const bare = bareGitDirectory(common);
  return bare === null ? null : bare ? common : dirname(common);
}

/**
 * The MAIN repo root behind a working dir - i.e. the checkout that owns the
 * shared git dir, not the linked worktree the caller happens to stand in.
 *
 * A pooled worktree's cwd resolves to itself under `gitInfo().root`; treehouse
 * (and `git worktree`) instead key a pool off the repo that owns it, so the pool
 * reaper has to walk from any tree back to that owner. The commondir pointer is
 * exactly that link: `<main-root>/.git`, so the main root is its parent.
 *
 * A bare owner is its Git directory, even when that directory is named `.git`.
 * Relocated non-bare metadata still has no provable owning checkout and returns null.
 */
export function mainRepoRoot(cwd: string | null): string | null {
  if (!cwd) return null;
  const found = resolveGitDir(cwd);
  if (!found) return null;
  const common = commonDir(found.gitDir);
  if (isBareRepository(common)) return realPath(common);
  // Non-bare metadata outside `<root>/.git` has no main checkout we can prove.
  if (basename(common) !== ".git" || bareGitDirectory(common) !== false) return null;
  return realPath(dirname(common));
}

/** How an asynchronous lookup asks Git: the runner (`run` by default) and a signal that ends it. */
export interface GitLookupOptions {
  signal?: AbortSignal;
  run?: typeof run;
}

/**
 * `mainRepoRoot` without blocking the event loop, for a caller with a deadline. The same walk,
 * through the same config decisions (`bareFromConfigSource`, `bareFromGitAnswer`) and cache, so the
 * two always agree; only the reads are asynchronous and the one Git fallback is a cancellable
 * child. A stopped lookup answers null, and its caller reads the signal to tell that apart.
 */
export async function mainRepoRootAsync(cwd: string | null, options: GitLookupOptions = {}): Promise<string | null> {
  if (!cwd) return null;
  const found = await resolveGitDirAsync(cwd, options);
  if (!found || options.signal?.aborted) return null;
  const common = await commonDirAsync(found.gitDir);
  if ((await bareRepositoryStatusAsync(common, options)) === true) return realPathAsync(common);
  if (options.signal?.aborted) return null;
  if (basename(common) !== ".git" || (await bareGitDirectoryAsync(common, options)) !== false) return null;
  return realPathAsync(dirname(common));
}

async function bareGitDirectoryAsync(dir: string, options: GitLookupOptions): Promise<boolean | null> {
  let source: string;
  try {
    source = await readFile(join(dir, "config"), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : null;
  }
  const known = bareFromConfigSource(dir, source);
  if (known !== undefined) return known;
  if (options.signal?.aborted) return null;
  const result = await (options.run ?? run)("git", bareConfigArgs(dir), {
    timeoutMs: 4_000,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (runUnanswered(result) || result.code === null) return null;
  return bareFromGitAnswer(dir, source, result.code, result.stdout, result.stderr);
}

async function bareRepositoryStatusAsync(dir: string, options: GitLookupOptions): Promise<boolean | null> {
  try {
    if (!(await stat(join(dir, "HEAD"))).isFile()
      || !(await stat(join(dir, "objects"))).isDirectory()
      || !(await stat(join(dir, "refs"))).isDirectory()) return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? false : null;
  }
  return bareGitDirectoryAsync(dir, options);
}

async function resolveGitDirAsync(cwd: string, options: GitLookupOptions): Promise<{ gitDir: string; root: string } | null> {
  let dir = cwd;
  for (;;) {
    if (options.signal?.aborted) return null;
    const bare = await bareRepositoryStatusAsync(dir, options);
    if (bare === null) return null;
    if (bare) return { gitDir: dir, root: dir };
    const dotGit = join(dir, ".git");
    let isDir: boolean;
    try {
      isDir = (await stat(dotGit)).isDirectory();
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
      continue;
    }
    if (isDir) return { gitDir: dotGit, root: dir };
    try {
      const gitDir = gitfileDirectory(dir, await readFile(dotGit, "utf8"));
      if (gitDir) return { gitDir, root: dir };
    } catch {
      /* unreadable .git file - fall through */
    }
    return null;
  }
}

async function commonDirAsync(gitDir: string): Promise<string> {
  try {
    const rel = (await readFile(join(gitDir, "commondir"), "utf8")).trim();
    return isAbsolute(rel) ? rel : resolve(gitDir, rel);
  } catch {
    return gitDir;
  }
}

async function realPathAsync(p: string): Promise<string> {
  try {
    return await realpathAsync(p);
  } catch {
    return p;
  }
}

/** Canonical identity used by the daemon-owned native worktree allocator. */
export interface WorktreeRepositoryIdentity {
  /** Physical main checkout or bare repository owning the linked-worktree family. */
  mainCheckoutRoot: string;
  /** Physical Git common directory. This, and only this, is native pool identity. */
  gitCommonDirectory: string;
  /** Checkout name; hidden bare metadata uses its containing repository directory. */
  repositoryName: string;
  /** Stable native pool directory under WORKTREE_POOLS_DIR. */
  poolPath: string;
}

/**
 * Resolve a path to a provable repository owner and its physical Git common dir.
 *
 * A main checkout and every linked worktree resolve identically. Separate clones of one
 * remote do not, because their common directories differ. Bare owners use the common
 * directory itself. Relocated non-bare metadata still returns null.
 */
export function worktreeRepositoryIdentity(
  cwd: string | null,
  poolsDirectory = WORKTREE_POOLS_DIR,
): WorktreeRepositoryIdentity | null {
  if (!cwd) return null;
  const found = resolveGitDir(cwd);
  if (!found) return null;
  const common = realPath(commonDir(found.gitDir));
  const mainCheckoutRoot = mainRepoRoot(cwd);
  if (!mainCheckoutRoot) return null;
  const bare = isBareRepository(common);
  if (!bare && realPath(join(mainCheckoutRoot, ".git")) !== common) return null;
  const leaf = basename(mainCheckoutRoot);
  const repositoryName = bare && (leaf === ".bare" || leaf === ".git")
    ? basename(dirname(mainCheckoutRoot)) : leaf;
  if (!repositoryName) return null;
  const digest = createHash("sha256").update(common).digest("hex").slice(0, 16);
  // The leaf need not exist yet, but its state-directory parent does. Physicalize that
  // parent now so the durable slot path later compares byte-for-byte with realpath and
  // Git's porcelain output (notably /var versus /private/var on macOS).
  const physicalPoolsDirectory = join(realPath(dirname(poolsDirectory)), basename(poolsDirectory));
  return {
    mainCheckoutRoot,
    gitCommonDirectory: common,
    repositoryName,
    poolPath: join(physicalPoolsDirectory, `${repositoryName}-${digest}`),
  };
}

/**
 * Does the checkout's HEAD contain the tip of local branch `branch`? True when that branch's
 * commit is an ancestor of (or equal to) HEAD, false when it is not, and null when Git cannot
 * say: no Git, no such branch, not a repository, or a timeout. Callers treat null as "no".
 */
export function headContainsBranch(cwd: string | null, branch: string | null): boolean | null {
  if (!cwd || !branch) return null;
  const result = runGitSync(["-C", cwd, "merge-base", "--is-ancestor", `refs/heads/${branch}`, "HEAD"]);
  if (!result || result.error || result.signal) return null;
  if (result.status === 0) return true;
  return result.status === 1 ? false : null;
}

/**
 * The URLs of every remote configured for the repository `cwd` is a checkout of, as Git
 * itself reads them: quoting, escapes, comments and includes are Git's to decode, not ours.
 * Null when `cwd` is not in a git checkout or Git cannot answer, so a caller can tell
 * "no remotes" from "could not look".
 */
export function gitRemoteUrls(cwd: string | null): string[] | null {
  if (!cwd || !resolveGitDir(cwd)) return null;
  const result = runGitSync(["-C", cwd, "config", "-z", "--get-regexp", "^remote\\..*\\.url$"], 256 * 1024);
  if (!result || result.error || result.signal) return null;
  // Exit 1 is Git's "no such key": a checkout with no remotes.
  if (result.status === 1) return [];
  if (result.status !== 0) return null;
  return result.stdout.split("\0").flatMap((entry) => {
    const newline = entry.indexOf("\n");
    return newline < 0 ? [] : [entry.slice(newline + 1)];
  });
}

/**
 * Resolve the git directory (where HEAD lives) and the worktree root that holds
 * it, by walking up from a working dir. A normal checkout has a `.git`
 * DIRECTORY; a linked worktree or submodule has a `.git` FILE whose `gitdir:`
 * line points at the real dir - in both cases the dir we found `.git` in is the
 * worktree root.
 */
function resolveGitDir(cwd: string): { gitDir: string; root: string } | null {
  let dir = cwd;
  for (;;) {
    const bare = bareRepositoryStatus(dir);
    if (bare === null) return null;
    if (bare) return { gitDir: dir, root: dir };
    const dotGit = join(dir, ".git");
    let isDir: boolean;
    try {
      isDir = statSync(dotGit).isDirectory();
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
      continue;
    }
    if (isDir) return { gitDir: dotGit, root: dir };
    try {
      const gitDir = gitfileDirectory(dir, readFileSync(dotGit, "utf8"));
      if (gitDir) return { gitDir, root: dir };
    } catch {
      /* unreadable .git file - fall through */
    }
    return null;
  }
}

/** Physical path, so a root compares equal to git's `rev-parse --show-toplevel`. */
function realPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * The common git dir (shared config/remotes) for a git dir. A linked worktree's
 * git dir has a `commondir` pointer to the main repo's git dir; without one, the
 * git dir is itself the common dir.
 */
function commonDir(gitDir: string): string {
  try {
    const rel = readFileSync(join(gitDir, "commondir"), "utf8").trim();
    return isAbsolute(rel) ? rel : resolve(gitDir, rel);
  } catch {
    return gitDir;
  }
}

function gitfileDirectory(cwd: string, contents: string): string | null {
  const pointer = /^gitdir:\s*(.+)$/m.exec(contents);
  if (!pointer) return null;
  const path = pointer[1]!.trim();
  return isAbsolute(path) ? path : resolve(cwd, path);
}

/** Only HEAD changes during a driver session. Avoid resolving either root or parsing config. */
export async function readCheckoutBranch(cwd: string): Promise<{ branch: string | null }> {
  const dotGit = join(cwd, ".git");
  try {
    return { branch: branchFromHead((await readFile(join(dotGit, "HEAD"), "utf8")).trim()) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") {
      try {
        const gitDir = gitfileDirectory(cwd, await readFile(dotGit, "utf8"));
        if (!gitDir) return { branch: null };
        const head = await readFile(join(gitDir, "HEAD"), "utf8");
        return { branch: branchFromHead(head.trim()) };
      } catch {
        return { branch: null };
      }
    }
  }
  // Git discovers the owner for nested directories and bare repositories.
  const result = await run("git", ["-C", cwd, "symbolic-ref", "--quiet", "--no-recurse", "HEAD"], {
    env: isolatedGitEnvironment(), timeoutMs: 4_000, maxBuffer: 64 * 1024,
  });
  if (result.timedOut) throw new Error("Git symbolic-ref timed out");
  return { branch: result.code === 0 ? branchFromHead(`ref: ${result.stdout.trim()}`) : null };
}

function branchFromHead(head: string): string | null {
  const ref = head.match(/^ref:\s*refs\/heads\/(.+)$/);
  if (ref) return ref[1] ?? null;
  // A detached checkout has no branch. Keeping this null lets the first real branch be
  // adopted in place instead of looking like a branch change that invalidates task ownership.
  return null;
}
