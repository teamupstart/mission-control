import { lstat, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import {
  WORKTREE_CLEANUP_COMMIT_SUBJECT_LIMIT, type WorktreeBlockingFile, type WorktreeUnpushedCommit,
} from "@shared/worktree-automatic-cleanup.ts";
import { isolatedGitEnvironment } from "../git/worktree-tree.ts";
import { run } from "../util/exec.ts";
import { ENV_FILE_LIMIT_BYTES, isLeaseEnvPath } from "./lease-env.ts";

/**
 * Read-only facts about a flagged worktree: which files hold it and which commits are not on
 * origin. One module for the sweep's bounded previews and for the Inbox's question inspector,
 * so both say the same thing about the same checkout.
 *
 * Nothing here writes. Git runs with `--no-optional-locks` (no index refresh written back),
 * `core.fsmonitor=false` (no daemon or hook started), an environment with no inherited
 * `GIT_DIR`-style overrides, and a ceiling at the worktree's parent, so a folder that is not a
 * checkout is never read as part of whatever repository happens to contain it. Every failure
 * and every timeout reads as nothing found: a preview is a courtesy, never a reason a sweep
 * stalls or fails.
 */

export interface ReadOnlyGitOptions {
  timeoutMs: number;
  maxBuffer?: number;
}

export interface ReadOnlyGitResult {
  timedOut?: boolean;
  ok: boolean;
  stdout: string;
}

/** One `git <args>` in `path`, read-only and bounded. Never throws. */
export async function runReadOnlyWorktreeGit(path: string, args: readonly string[], options: ReadOnlyGitOptions): Promise<ReadOnlyGitResult> {
  try {
    const result = await run("git", [
      "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "log.showSignature=false", "-c", "color.ui=false",
      "-C", path, ...args,
    ], {
      env: isolatedGitEnvironment({ GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_CEILING_DIRECTORIES: dirname(path) }),
      timeoutMs: options.timeoutMs,
      maxBuffer: options.maxBuffer ?? 1024 * 1024,
    });
    const ok = result.code === 0 && !result.outcomeUnknown && !result.overflowed;
    return { ok, stdout: ok ? result.stdout : "", ...(result.timedOut && { timedOut: true }) };
  } catch {
    return { ok: false, stdout: "" };
  }
}

export interface WorktreeStatusPreview {
  /** `git` when Git answered, `folder` for a plain listing, `none` when nothing could be read. */
  source: "git" | "folder" | "none";
  files: WorktreeBlockingFile[];
  ignoredPaths?: string[];
  /** Every ignored entry, uncapped, for `inspectIgnoredFiles`. A directory ends with "/". */
  ignored?: string[];
  /** Every entry `total` counts, uncapped, for `countHeldElsewhere`. */
  changes?: Array<{ status: string; path: string }>;
  /** Every entry found, of which `files` is the first `limit`. */
  total: number;
}

export interface WorktreeUnpushedPreview {
  unavailable?: boolean;
  commits: Array<WorktreeUnpushedCommit & { stat?: string }>;
  /** Every commit on HEAD that origin does not have, of which `commits` is the first `limit`. */
  total: number;
  /** The branch HEAD is on, the one ref that keeps those commits. Null when detached or unreadable. */
  branch?: string | null;
  /** HEAD is detached and a local branch still holds it, so its commits outlive the checkout. */
  held?: true;
}

const NOTHING: WorktreeStatusPreview = { source: "none", files: [], total: 0 };

/**
 * The files that keep a worktree from being removed: `git status --porcelain=v1 -uall` in a
 * checkout, or the top-level entries of a folder Git does not track. Paths are relative to the
 * worktree. Symlinks are listed, never followed.
 */
export async function inspectWorktreeStatus(path: string, options: { limit: number; timeoutMs: number; includeIgnored?: boolean }): Promise<WorktreeStatusPreview> {
  const root = await lstat(path).catch(() => null);
  if (!root || root.isSymbolicLink() || !root.isDirectory()) return NOTHING;
  if (await lstat(join(path, ".git")).then(() => true, () => false)) {
    const status = await runReadOnlyWorktreeGit(path, ["status", "--porcelain=v1", "-z", "-uall",
      ...(options.includeIgnored ? ["--ignored=matching"] : [])], { timeoutMs: options.timeoutMs });
    if (status.ok) {
      const entries = parsePorcelainZ(status.stdout);
      // Ignored names explain Save refusals. Never count them as files to archive.
      const ignored: string[] = [];
      const files: WorktreeBlockingFile[] = [];
      const changes: Array<{ status: string; path: string }> = [];
      let total = 0;
      for (const entry of entries) {
        if (entry.status === "!!") {
          ignored.push(entry.path);
          continue;
        }
        total++;
        if (options.includeIgnored) changes.push(entry);
        if (files.length < options.limit) {
          files.push({ status: entry.status, path: entry.path, bytes: await regularFileBytes(path, entry.path) });
        }
      }
      const ignoredPaths = ignored.slice(0, options.limit).map(entry => entry.slice(0, 1024));
      return { source: "git", files, total, ...(ignored.length && { ignoredPaths, ignored }),
        ...(changes.length && { changes }) };
    }
    // A checkout whose status failed or timed out reads as nothing found. Its top-level entries
    // are not what blocks it, and listing them would flag local changes it may not have.
    return NOTHING;
  }
  return listFolder(path, options.limit);
}

/**
 * Whether the main checkout holds the same file at `relative`: the same bytes, and executable
 * alike, which is the permission Git keeps. Git hashes both, so no file contents reach the daemon.
 * Null when Git did not answer.
 */
async function copiedInMain(path: string, mainCheckout: string | null, relative: string,
  here: { size: number; mode: number }, timeoutMs: number): Promise<boolean | null> {
  const other = mainCheckout ? join(mainCheckout, relative) : null;
  const there = other ? await lstat(other).catch(() => null) : null;
  if (!other || !there?.isFile() || there.size !== here.size || here.size > ENV_FILE_LIMIT_BYTES ||
      (there.mode & 0o100) !== (here.mode & 0o100)) return false;
  const hashes = await runReadOnlyWorktreeGit(path, ["hash-object", "--no-filters", "--", relative, other], { timeoutMs });
  if (!hashes.ok) return null;
  const [mine, theirs] = hashes.stdout.trim().split("\n");
  return mine === theirs;
}

/** Comparing starts a Git process for a file, so the changes past this many count as only here. */
const COMPARED_CHANGES_LIMIT = 100;

/**
 * How many listed changes lose nothing with the checkout: a deletion, which holds no bytes, or a
 * file the main checkout holds as it is. A file whose staged version differs from it has two
 * letters of status and is not one. Anything that cannot be compared counts as only here.
 */
export async function countHeldElsewhere(path: string, mainCheckout: string | null,
  changes: readonly { status: string; path: string }[], timeoutMs: number): Promise<number> {
  let held = 0;
  for (const { status, path: relative } of changes.slice(0, COMPARED_CHANGES_LIMIT)) {
    if (status === "D") { held++; continue; }
    if (status.length > 1 && status !== "??") continue;
    const here = await lstat(join(path, relative)).catch(() => null);
    if (here?.isFile() && await copiedInMain(path, mainCheckout, relative, here, timeoutMs)) held++;
  }
  return held;
}

/**
 * Ignored env files whose only copy may be this checkout: missing from the main checkout, or
 * different there. Installed packages are not searched. Null when Git did not answer.
 */
export async function inspectEnvFiles(path: string, mainCheckout: string | null, timeoutMs: number): Promise<number | null> {
  const listed = await runReadOnlyWorktreeGit(path, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z",
    "--", ":(glob)**/.env", ":(glob)**/.env.*", ":(exclude,glob)**/node_modules/**"], { timeoutMs });
  if (!listed.ok) return null;
  let only = 0;
  for (const relative of listed.stdout.split("\0").filter(isLeaseEnvPath)) {
    const here = await lstat(join(path, relative)).catch(() => null);
    // A link's target stays where it is. Only the link goes with the checkout.
    if (!here?.isFile()) continue;
    const copied = await copiedInMain(path, mainCheckout, relative, here, timeoutMs);
    if (copied === null) return null;
    if (!copied) only++;
  }
  return only;
}

/**
 * Folders that tools fill and refill. An ignored entry inside one raises no warning, including
 * a file someone put there by hand.
 */
const BUILD_OUTPUT_FOLDERS = new Set([
  "node_modules", "bower_components", "dist", "build", ".build", "out", "target", "coverage", ".next", ".nuxt",
  ".turbo", ".cache", ".parcel-cache", ".gradle", ".venv", "venv", "__pycache__", ".pytest_cache",
  ".mypy_cache", ".ruff_cache", ".tox", "test-results", "playwright-report", ".artifacts",
]);
const BUILD_OUTPUT_FILE = /(?:^|\/)\.DS_Store$|\.(?:pyc|tsbuildinfo)$/;

/** A directory entry ends with "/", so its own name counts among its folders. A file's does not. */
const isBuildOutput = (entry: string) =>
  BUILD_OUTPUT_FILE.test(entry) || entry.split("/").slice(0, -1).some(folder => BUILD_OUTPUT_FOLDERS.has(folder));

/**
 * The ignored entries, other than build output, whose only copy may be this checkout: a folder,
 * which is not compared, or a file the main checkout does not hold byte for byte. Env files are
 * counted by `inspectEnvFiles`. Null when Git did not answer.
 */
export async function inspectIgnoredFiles(path: string, mainCheckout: string | null, ignored: readonly string[],
  timeoutMs: number): Promise<string[] | null> {
  const only: string[] = [];
  for (const relative of ignored) {
    if (isBuildOutput(relative) || isLeaseEnvPath(relative)) continue;
    if (relative.endsWith("/")) { only.push(relative); continue; }
    const here = await lstat(join(path, relative)).catch(() => null);
    if (!here?.isFile()) continue;
    const copied = await copiedInMain(path, mainCheckout, relative, here, timeoutMs);
    if (copied === null) return null;
    if (!copied) only.push(relative);
  }
  return only;
}

/**
 * Commits on HEAD that origin does not have: the same `HEAD --not --remotes=origin` rule the
 * return proofs use (`worktreeReturnBlocker`), so the preview names exactly what they refused.
 */
export async function inspectUnpushedCommits(
  path: string, options: { limit: number; includeStat: boolean; timeoutMs: number },
): Promise<WorktreeUnpushedPreview> {
  const empty: WorktreeUnpushedPreview = { commits: [], total: 0 };
  const root = await lstat(path).catch(() => null);
  if (!root || root.isSymbolicLink() || !root.isDirectory()) return empty;
  if (!(await lstat(join(path, ".git")).then(() => true, () => false))) return empty;
  const [count, head] = await Promise.all([
    runReadOnlyWorktreeGit(path, ["rev-list", "--count", "HEAD", "--not", "--remotes=origin"], { timeoutMs: options.timeoutMs }),
    runReadOnlyWorktreeGit(path, ["symbolic-ref", "--quiet", "HEAD"], { timeoutMs: options.timeoutMs }),
  ]);
  const branch = (head.ok && /^refs\/heads\/(.+)$/.exec(head.stdout.trim())?.[1]?.slice(0, 500)) || null;
  const total = Number.parseInt(count.stdout.trim(), 10);
  if (!count.ok || !Number.isSafeInteger(total)) return { ...empty, unavailable: true };
  if (total <= 0) return { ...empty, branch };
  const holder = branch ? null : await runReadOnlyWorktreeGit(path,
    ["for-each-ref", "--count=1", "--contains=HEAD", "--format=%(refname)", "refs/heads"], { timeoutMs: options.timeoutMs });
  const held = holder?.ok && holder.stdout.trim() ? { held: true as const } : {};
  const limit = Math.max(0, Math.floor(options.limit));
  if (limit === 0) return { commits: [], total, branch, ...held };
  const log = await runReadOnlyWorktreeGit(path, [
    "log", "--no-decorate", `-n${limit}`, "--format=%x00%h%x09%s", ...(options.includeStat ? ["--stat"] : []),
    "HEAD", "--not", "--remotes=origin",
  ], { timeoutMs: options.timeoutMs });
  if (!log.ok) return { commits: [], total, unavailable: true };
  const commits = log.stdout.split("\0").filter((chunk) => chunk.trim() !== "").map((chunk) => {
    const newline = chunk.indexOf("\n");
    const head = newline === -1 ? chunk : chunk.slice(0, newline);
    const tab = head.indexOf("\t");
    const sha = (tab === -1 ? head : head.slice(0, tab)).trim();
    const subject = (tab === -1 ? "" : head.slice(tab + 1)).trim().slice(0, WORKTREE_CLEANUP_COMMIT_SUBJECT_LIMIT);
    const stat = newline === -1 ? "" : chunk.slice(newline + 1).trim();
    return options.includeStat ? { sha, subject, stat } : { sha, subject };
  }).filter((commit) => /^[0-9a-f]{4,64}$/.test(commit.sha));
  return { commits: commits.slice(0, limit), total, branch, ...held };
}

/** `XY path\0`, with a rename or copy followed by its source path, which is skipped. */
export function parsePorcelainZ(stdout: string): Array<{ status: string; path: string }> {
  const records = stdout.split("\0");
  const out: Array<{ status: string; path: string }> = [];
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i]!;
    if (record.length < 4) continue;
    const code = record.slice(0, 2);
    const path = record.slice(3);
    // A rename or copy, staged or in the worktree, writes its source as the next record.
    if (code[0] === "R" || code[0] === "C" || code[1] === "R" || code[1] === "C") i += 1;
    if (path.startsWith("/")) continue;
    out.push({ status: code.trim() || code, path });
  }
  return out;
}

async function listFolder(path: string, limit: number): Promise<WorktreeStatusPreview> {
  let names: Array<{ name: string; dir: boolean }>;
  try {
    names = (await readdir(path, { withFileTypes: true }))
      .map((entry) => ({ name: entry.name, dir: entry.isDirectory() }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return NOTHING;
  }
  const files: WorktreeBlockingFile[] = [];
  for (const entry of names.slice(0, limit)) {
    files.push({ status: "local", path: entry.dir ? `${entry.name}/` : entry.name, bytes: entry.dir ? null : await regularFileBytes(path, entry.name) });
  }
  return { source: "folder", files, total: names.length };
}

/** A regular file's size, without following a link; null for anything else. */
async function regularFileBytes(root: string, relative: string): Promise<number | null> {
  const info = await lstat(join(root, relative)).catch(() => null);
  return info?.isFile() ? info.size : null;
}

// A persistent worktree lock protects the checkout. Only the index writer's
// transient lock is contention. Never remove a lock or infer one from stderr.
export async function ordinaryGitBlocker(path: string) {
  const index = await runReadOnlyWorktreeGit(path, ["rev-parse", "--path-format=absolute", "--git-path", "index.lock"],
    { timeoutMs: 5000 });
  // This command reads metadata only. A timeout in a mutating command would
  // instead leave an uncertain outcome.
  if (index.timedOut) return "checkTimeout";
  const lock = index.stdout.trimEnd();
  if (!index.ok || !isAbsolute(lock) || !lock.endsWith("/index.lock")) return "inspection";
  try {
    return (await lstat(lock)).isFile() ? "gitBusy" : "inspection";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "inspection";
  }
}
