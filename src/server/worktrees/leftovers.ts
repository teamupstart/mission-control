import { createHash, randomUUID } from "node:crypto";
import { lstat, open, opendir, readdir, realpath, rename, rmdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { ARCHIVE_LIMITS } from "@shared/archives.ts";
import { taskRepoRefs } from "@shared/task-repos.ts";
import {
  hibernatedCheckoutPaths,
  hibernatedTaskOwningPath,
  hibernatedWorktreeRefusal,
  taskOwnedCheckoutPaths,
} from "../hibernation/worktree-guard.ts";
import type { Task } from "@shared/types.ts";
import {
  leftoverCheckoutId,
  parseLeftoverCheckoutId,
  type DeadWorktreeRegistrationView,
  type EmptyPoolOrdinalView,
  type LeftoverCheckoutKind,
  type LeftoverCheckoutRoot,
  type LeftoverCheckoutView,
  type WorktreeActionAffected,
  type WorktreeActionRequest,
  type WorktreeActionRisk,
  type WorktreeLeftoversView,
} from "@shared/worktrees.ts";
import { ordinaryCleanupBlocker, parseCleanupIssueId, type RecoveryIssue } from "@shared/worktree-automatic-cleanup.ts";
import { pinEmptyLeftover } from "./empty-leftover.ts";
import type { CheckoutPreservation } from "../archives/manager.ts";
import { isolatedGitEnvironment } from "../git/worktree-tree.ts";
import { run } from "../util/exec.ts";
import { worktreeRepositoryIdentity } from "../util/git.ts";
import { removeTree } from "../util/remove-tree.ts";
import type { WorktreeOccupancy } from "./occupancy.ts";
import { describeWorktreeOccupants, worktreeOccupancyBlocker } from "./occupancy.ts";
import { observeWorktreeLink } from "./orphan.ts";
import {
  answered,
  compareOrphanedCheckout,
  containsNestedRepository,
  hashFile,
  isRegenerableIgnoredSegment,
  isolatedGit,
  looksLikeBareRepository,
  type LocalOnlyFile,
} from "./orphaned-task-checkout.ts";
import { canonicalWorktreePath } from "./path.ts";
import type { WorktreePoolRow, WorktreeSlotRow } from "./store.ts";
import { reserveWorktreeCleanup } from "./use-reservation.ts";

// Leftover checkouts: what the four kinds of worktree residue nothing cleans up look like, and
// the only way they are removed.
//
// Task, slot and check rows drive every other removal. When a row is gone - a task deleted, a
// main checkout re-cloned, a check attempt that crashed before its lease was written - what it
// left behind has no owner to clean it, and an operator who finds it can only delete it by
// hand. This module is the in-app path for exactly that residue, and nothing else:
//
//  - **Ownerless directories** under `worktrees/` and `check-worktrees/`: empty folders, check
//    residues with no `.git`, and checkouts whose `.git` names an administrative directory a
//    re-clone threw away. A directory any task, check lease or managed session names is never
//    one of these, and neither is one Git still registers.
//  - **Dead registrations**: entries under `<git dir>/worktrees/` in a repository Mission
//    Control knows about, whose checkout no longer exists. They are dropped one by one, the way
//    `git worktree prune` drops a stale entry, but only the previewed ones.
//  - **Empty pool ordinals**: `<pool>/<n>/` with nothing in it, which no slot row names.
//
// Every removal is previewed first, and runs on the Settings > Worktrees cleanup queue, which
// rebuilds this preview and refuses a changed one before anything moves. Files that no commit
// holds are never deleted silently: they are archived to the library, the bundle is verified,
// and the delete runs while that archive is held - the orphaned task checkout path. Repositories
// Mission Control does not know about (a renamed old clone, say) are listed and never touched.

/** How many entries each root is listed to. The census reads 100; leftovers can be many more. */
const ENTRIES_PER_ROOT = 512;
/** Paths per owner query, below the 999 parameters an SQLite build may allow in one statement. */
const OWNER_QUERY_CHUNK = 900;
/** Paths per occupancy query, below the 256 the process-table probe reads in one pass. */
const OCCUPANCY_QUERY_CHUNK = 128;
/** A directory changed this recently may be a checkout being created right now. */
export const LEFTOVER_SETTLE_MS = 10 * 60_000;
/** How many entries a content walk visits before it refuses to vouch for a directory. */
const WALK_LIMIT = 200_000;
/** A `gitdir` file is one short line. */
const GITDIR_FILE_MAX_BYTES = 4_096;
/** One measurement of a leftover's size is reused for this long. */
const SIZE_TTL_MS = 30 * 60_000;

/** One leftover's size for the background measurement: a plain `du`, one at a time. */
export async function measureLeftoverBytes(path: string): Promise<number | null> {
  try {
    const result = await run("du", ["-sk", path], { timeoutMs: 120_000, maxBuffer: 16 * 1024 });
    if (result.code !== 0 || result.outcomeUnknown || result.overflowed) return null;
    const kib = Number(result.stdout.trim().split(/\s+/)[0]);
    return Number.isFinite(kib) && kib >= 0 ? kib * 1024 : null;
  } catch {
    return null;
  }
}

export interface LeftoverArchives {
  preserveCheckoutFiles(input: CheckoutPreservation): Promise<{ ok: true } | { ok: false; error: string }>;
  withCheckoutFilesHeld<T>(input: CheckoutPreservation, removal: () => Promise<T>): Promise<T>;
}

/** One `git -C <cwd> <args>` run for direct registered leftover removal. */
export type DirectLeftoverGit = (
  cwd: string,
  args: readonly string[],
) => Promise<{ ok: boolean; stdout: string; detail: string }>;

/** Outcome of one domain-owned direct leftover removal. */
export type DirectLeftoverRemovalResult =
  | { ok: true; path: string }
  /** `partial`: removal had started and did not finish, so some files may already be gone. */
  | { ok: false; code: "occupied" | "not-found" | "git-error" | "fs-error"; error: string; partial?: true };

async function defaultLeftoverGit(
  cwd: string,
  args: readonly string[],
): Promise<{ ok: boolean; stdout: string; detail: string }> {
  const result = await run("git", ["-C", cwd, ...args], {
    env: isolatedGitEnvironment(),
    timeoutMs: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const ok = result.code === 0 && !result.outcomeUnknown && !result.overflowed;
  return { ok, stdout: result.stdout, detail: ok ? "" : result.stderr.trim() || `exit ${String(result.code)}` };
}

export interface LeftoverDeps {
  roots: Record<LeftoverCheckoutRoot, string>;
  tasks: () => readonly Task[];
  ordinaryUseBlocker?: (path: string) => string | null;
  /** A journaled removal still needs reconciliation, regardless of active sessions. */
  unresolvedCleanup: (path: string, ownRequest?: string, action?: "delete") => boolean;
  unfinishedArchive: (path: string) => boolean;
  /** The paths, of those given, that a check lease row names. */
  checkOwned: (paths: readonly string[]) => ReadonlySet<string>;
  /** The paths, of those given, that a managed session's checkout or return intent names. */
  managedOwned: (paths: readonly string[]) => ReadonlySet<string>;
  pools: () => readonly WorktreePoolRow[];
  slots: () => readonly WorktreeSlotRow[];
  occupancy: (paths: readonly string[]) => Promise<Map<string, WorktreeOccupancy>>;
  archives: LeftoverArchives | null;
  diskBytes: (path: string) => Promise<number | null>;
  now: () => number;
  /** Sizes measured in the background changed what the view shows. */
  notifyChanged: () => void;
  /** The recursive delete. A seam so a test can make it fail after the rename. */
  remove: (path: string) => Promise<void>;
  /** Git runner for direct registered leftover removal. Defaults to `git -C` with isolated env. */
  git?: DirectLeftoverGit;
}

/**
 * The Inbox card's Delete. It removes with one click, so it keeps what the explicit
 * unlock-and-remove actions may discard: a Git lock, a mounted volume, and a folder that is no
 * longer the one its row listed.
 */
export interface CardRemoval {
  /** The card's journaled request, which must not block its own removal. */
  request: string;
  /** Why the folder at `path` must not be removed now, or null. Asked before the last process check. */
  refusal: (path: string) => Promise<string | null>;
  /** Why it is not the folder the row listed, or null. Nothing is awaited from here to the removal. */
  replaced: (path: string) => string | null;
}

/** One ownerless directory, with the facts a preview binds itself to. */
interface Entry {
  view: LeftoverCheckoutView;
  /** The common Git directory an orphan's link points into, when it is a known repository. */
  commonDir: string | null;
  modifiedAt: number | null;
}

interface Registration {
  view: DeadWorktreeRegistrationView;
  adminDir: string;
  gitdirTarget: string;
}

interface Observation {
  roots: WorktreeLeftoversView["roots"];
  owned: number;
  entries: Map<string, Entry>;
  registrations: Map<string, Registration>;
  ordinals: EmptyPoolOrdinalView[];
}

/** The local work one leftover directory holds, read without Git (residue) or against a commit. */
type Content =
  | { kind: "read"; digest: string; files: LocalOnlyFile[]; commit: string | null }
  | { kind: "blocked"; reason: string };

/** What the queue needs to remove one previewed entry. Bound by the preview's fingerprint. */
interface PlannedEntry {
  entry: Entry;
  content: Content;
}

export type { PlannedEntry as LeftoverPlannedEntry };

export interface LeftoverPreviewPart {
  affected: WorktreeActionAffected[];
  risks: WorktreeActionRisk[];
  blockers: string[];
  consequences: string[];
}

export type LeftoverRequest = Extract<WorktreeActionRequest, { action: "removeLeftovers" | "pruneRegistrations" | "removeEmptyOrdinals" }>;

/**
 * Where a removal sends what it takes, instead of deleting it: automatic worktree cleanup's
 * holding area. `source` is the folder to move and `original` the path it is listed under. While
 * a disposal is given, local files are not archived first, because the holding area keeps every
 * byte of the folder until its hold ends.
 */
export type LeftoverDisposal = (
  source: string, original: string, kind: "folder" | "registration",
  /** The leftover's own last checks, to run at the move itself, after the holding area's preparation. */
  beforeMove?: () => Promise<string | null>,
) => Promise<void>;

export function isLeftoverRequest(request: WorktreeActionRequest): request is LeftoverRequest {
  return request.action === "removeLeftovers" || request.action === "pruneRegistrations" ||
    request.action === "removeEmptyOrdinals";
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GiB`;
}

async function listRoot(root: string) {
  const paths: string[] = [];
  try {
    const info = await lstat(root);
    if (!info.isDirectory()) return { paths, state: "unreadable" as const };
    const physical = await realpath(root);
    let count = 0;
    for await (const entry of await opendir(physical)) {
      if (count++ === ENTRIES_PER_ROOT) return { paths, state: "truncated" as const };
      if (entry.isDirectory() || entry.isSymbolicLink()) paths.push(join(physical, entry.name));
    }
    return { paths, state: "complete" as const };
  } catch (error) {
    return { paths, state: missing(error) ? "absent" as const : "unreadable" as const };
  }
}

/** Whether a directory holds nothing but (possibly nested) empty directories. Null if unreadable. */
async function holdsNothing(path: string): Promise<boolean | null> {
  const pending = [path];
  let visited = 0;
  try {
    while (pending.length > 0) {
      const current = pending.pop()!;
      for await (const entry of await opendir(current)) {
        if (++visited > WALK_LIMIT) return null;
        if (!entry.isDirectory()) return false;
        pending.push(join(current, entry.name));
      }
    }
    return true;
  } catch {
    return null;
  }
}

/**
 * The files of a directory with no Git link that an archive must keep, read without following a
 * link. Directories named like regenerable output (`node_modules`, `dist`, ...) are dropped
 * whole, after a walk proves no repository is nested in them; every other regular file is local
 * work. A link, a special file, a nested repository, or more than one archive can hold blocks.
 */
async function readResidue(path: string): Promise<Content> {
  const files: Array<LocalOnlyFile & { mode: string }> = [];
  const regenerable: string[] = [];
  const pending = [""];
  let visited = 0;
  let bytes = 0;
  try {
    while (pending.length > 0) {
      const relative = pending.pop()!;
      const absolute = relative ? join(path, relative) : path;
      const info = await lstat(absolute);
      if (info.isSymbolicLink() || !info.isDirectory()) return { kind: "blocked", reason: "a folder in it changed while it was read" };
      const names = new Set<string>();
      for await (const entry of await opendir(absolute)) {
        if (++visited > WALK_LIMIT) return { kind: "blocked", reason: "it holds too many entries to read" };
        const child = relative ? `${relative}/${entry.name}` : entry.name;
        names.add(entry.name);
        if (entry.name === ".git") return { kind: "blocked", reason: "it holds a nested repository" };
        if (entry.name.includes("�")) return { kind: "blocked", reason: "it holds a path that is not representable as text" };
        if (entry.isDirectory()) {
          if (isRegenerableIgnoredSegment(entry.name)) regenerable.push(child);
          else pending.push(child);
          continue;
        }
        if (!entry.isFile()) return { kind: "blocked", reason: "it holds a symbolic link or special file outside regenerable folders" };
        const fileInfo = await lstat(join(path, child));
        if (!fileInfo.isFile()) return { kind: "blocked", reason: "a file in it changed while it was read" };
        // The archive's limits are checked from the size on disk before a byte is read, so a
        // folder that could never be archived is refused without hashing all of it.
        const size = Number(fileInfo.size);
        if (size > ARCHIVE_LIMITS.supportingFileBytes) return { kind: "blocked", reason: tooLargeFile(child) };
        if (files.length + 1 > ARCHIVE_LIMITS.entries || bytes + size > ARCHIVE_LIMITS.bundleBytes) {
          return { kind: "blocked", reason: "it holds more local files than one archive can keep; copy what you need and remove it by hand" };
        }
        const content = await hashFile(join(path, child));
        bytes += content.bytes;
        files.push({ path: child, ...content, mode: (fileInfo.mode & 0o111) !== 0 ? "x" : "-" });
      }
      // A bare repository has no `.git` entry, only its metadata; it is a repository all the same.
      if (looksLikeBareRepository(names)) return { kind: "blocked", reason: "it holds a nested repository" };
    }
  } catch {
    return { kind: "blocked", reason: "it could not be read completely" };
  }
  for (const directory of regenerable) {
    const nested = await containsNestedRepository(join(path, directory));
    if (nested !== false) {
      return { kind: "blocked", reason: nested === null
        ? "a regenerable folder in it could not be read"
        : "it holds a nested repository inside a regenerable folder" };
    }
  }
  if (files.length > ARCHIVE_LIMITS.entries || bytes > ARCHIVE_LIMITS.bundleBytes) {
    return { kind: "blocked", reason: `its ${plural(files.length, "local file")} (${formatBytes(bytes)}) are more than one archive can keep; copy what you need and remove it by hand` };
  }
  const oversized = files.find((file) => file.bytes > ARCHIVE_LIMITS.supportingFileBytes);
  if (oversized) return { kind: "blocked", reason: tooLargeFile(oversized.path) };
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  regenerable.sort();
  return {
    kind: "read",
    digest: digest({ files: files.map((file) => [file.path, file.mode, file.sha256]), regenerable }),
    files: files.map(({ path: filePath, sha256, bytes: size }) => ({ path: filePath, sha256, bytes: size })),
    commit: null,
  };
}

/** One local file the archive cannot keep: it refuses any single file over its per-file limit. */
function tooLargeFile(path: string): string {
  return `${path} is larger than the ${formatBytes(ARCHIVE_LIMITS.supportingFileBytes)} one archived file may be; copy it elsewhere and remove the folder by hand`;
}

/** The commit an orphan's content is compared with: its repository's HEAD right now. */
async function repositoryHead(commonDir: string): Promise<string | null> {
  const result = await isolatedGit([`--git-dir=${commonDir}`, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], commonDir);
  const sha = result.stdout.trim();
  return answered(result) && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha) ? sha : null;
}

/**
 * The local work in an orphaned checkout: every file whose content differs from its
 * repository's current HEAD, which can include files the task never touched when HEAD moved
 * since. Over-archiving is the safe side; a file identical to HEAD is in that commit already.
 * The orphan comparison's own rules hold: ignored files outside regenerable folders, nested
 * repositories, links and special files among the differences all block.
 */
async function readOrphan(path: string, commonDir: string): Promise<Content> {
  const head = await repositoryHead(commonDir);
  if (!head) return { kind: "blocked", reason: "its repository's HEAD commit could not be read" };
  const compared = await compareOrphanedCheckout(path, commonDir, head);
  if (compared.kind === "unknown") return { kind: "blocked", reason: compared.reason };
  if (compared.ignoredBlocker) return { kind: "blocked", reason: compared.ignoredBlocker };
  const oversized = compared.localOnly.find((file) => file.bytes > ARCHIVE_LIMITS.supportingFileBytes);
  if (oversized) return { kind: "blocked", reason: tooLargeFile(oversized.path) };
  const bytes = compared.localOnly.reduce((sum, file) => sum + file.bytes, 0);
  if (compared.localOnly.length > ARCHIVE_LIMITS.entries || bytes > ARCHIVE_LIMITS.bundleBytes) {
    return { kind: "blocked", reason: `its ${plural(compared.localOnly.length, "local file")} (${formatBytes(bytes)}) are more than one archive can keep; copy what you need and remove it by hand` };
  }
  return { kind: "read", digest: compared.digest, files: compared.localOnly, commit: head };
}

/**
 * Extract the canonical common Git directory from a worktree admin path
 * (`<common>/worktrees/<name>`), or null when the path does not name one.
 */
function worktreeCommonDirFromGitDir(gitDir: string): string | null {
  const adminParent = dirname(resolve(gitDir));
  if (basename(adminParent) !== "worktrees") return null;
  return canonicalWorktreePath(dirname(adminParent));
}

/**
 * Resolve a dangling worktree `.git` link against Mission Control's known repositories.
 * Shared by inventory classification (`classify`) and direct Inbox removers so both agree
 * on known-repository orphans vs `unknown-repository` leftovers.
 */
function resolveDanglingLinkRepo(
  gitDir: string,
  known: ReadonlyMap<string, string>,
): { commonDir: string; repository: string } | null {
  const commonDir = worktreeCommonDirFromGitDir(gitDir);
  const repository = commonDir ? known.get(commonDir) ?? null : null;
  return commonDir && repository ? { commonDir, repository } : null;
}

async function readGitdirFile(path: string): Promise<string | null> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(GITDIR_FILE_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > GITDIR_FILE_MAX_BYTES) return null;
    return buffer.subarray(0, bytesRead).toString("utf8").trim() || null;
  } finally {
    await handle.close();
  }
}

/** True when nothing is at the path. False when something is; null when lstat failed otherwise. */
async function absent(path: string): Promise<boolean | null> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    return missing(error) ? true : null;
  }
}

/**
 * Whether the repository at `commonDir` registers a worktree at `folder` or anywhere inside it:
 * a live checkout, or one `git worktree add` is creating right now. Null when the registrations
 * could not all be read, which a caller treats as "it may".
 */
async function registersWithin(commonDir: string, folder: string, strict = false): Promise<boolean | null> {
  const adminRoot = join(commonDir, "worktrees");
  let names: string[];
  try {
    names = await readdir(adminRoot);
  } catch (error) {
    return missing(error) ? false : null;
  }
  const inside = canonicalWorktreePath(folder);
  for (const name of names) {
    let text: string | null;
    try {
      text = await readGitdirFile(join(adminRoot, name, "gitdir"));
    } catch (error) {
      if (!strict && missing(error)) continue;
      return null;
    }
    // A partial move can leave an admin entry without a usable backlink.
    // Never resolve a relative Git backlink against the daemon's working directory.
    if (!text || (strict && (!isAbsolute(text) || basename(text) !== ".git"))) return null;
    const checkout = canonicalWorktreePath(dirname(resolve(text)));
    if (checkout === inside || checkout.startsWith(inside + sep)) return true;
  }
  return false;
}

/** `registersWithin` over several repositories: true if any does, null if any could not be read. */
async function registeredByAny(commonDirs: Iterable<string>, folder: string, strict = false): Promise<boolean | null> {
  let unknown = false;
  for (const commonDir of commonDirs) {
    const registered = await registersWithin(commonDir, folder, strict);
    if (registered) return true;
    if (registered === null) unknown = true;
  }
  return unknown ? null : false;
}

export class WorktreeLeftovers {
  private readonly deps: LeftoverDeps & { git: DirectLeftoverGit };
  private readonly sizes = new Map<string, { bytes: number | null; at: number }>();
  private measuring: Promise<void> | null = null;

  constructor(deps: Partial<LeftoverDeps> & Pick<LeftoverDeps, "roots" | "tasks" | "checkOwned" | "managedOwned" |
    "pools" | "slots" | "occupancy" | "archives" | "diskBytes" | "unresolvedCleanup" | "unfinishedArchive">) {
    this.deps = {
      now: Date.now,
      notifyChanged: () => {},
      remove: (path) => removeTree(path, { allowMissing: false }),
      git: defaultLeftoverGit,
      ...deps,
    };
  }

  /**
   * The bounded, read-only view Settings shows. Sizes fill in from a background measurement.
   *
   * It never offers a folder in use: one a process is in is left out of the list, as an owned
   * folder is, and one whose occupancy cannot be read is listed but not removable. Preview and
   * execution still check occupancy again for the folders they are given.
   */
  async inventory(): Promise<WorktreeLeftoversView> {
    const observed = await this.observe();
    const offered = [...observed.entries.values()].filter((entry) => entry.view.removable);
    const occupancy = new Map<string, WorktreeOccupancy>();
    for (let start = 0; start < offered.length; start += OCCUPANCY_QUERY_CHUNK) {
      const chunk = await this.inspectOccupancy(offered.slice(start, start + OCCUPANCY_QUERY_CHUNK).map((entry) => entry.view.path));
      for (const [path, seen] of chunk) occupancy.set(path, seen);
    }
    for (const entry of offered) {
      const seen = occupancy.get(entry.view.path);
      if (seen?.status === "known") {
        if (seen.occupants.length > 0) observed.entries.delete(entry.view.id);
        continue;
      }
      entry.view.removable = false;
      entry.view.note = `Whether a process is using it could not be checked (${seen?.reason ?? "occupancy was not inspected"}), so it is not offered.`;
    }
    const entries = [...observed.entries.values()].map((entry) => entry.view)
      .sort((a, b) => Number(b.removable) - Number(a.removable) || a.id.localeCompare(b.id));
    const paths: string[] = [];
    let bytes = 0;
    let unmeasured = 0;
    for (const entry of entries) {
      entry.diskBytes = this.cachedSize(entry.path);
      if (!entry.removable) continue;
      paths.push(entry.path);
      if (entry.diskBytes === null) unmeasured += 1;
      else bytes += entry.diskBytes;
    }
    this.measureInBackground(paths);
    return {
      roots: observed.roots,
      owned: observed.owned,
      entries,
      registrations: [...observed.registrations.values()].map((entry) => entry.view)
        .sort((a, b) => a.repository.localeCompare(b.repository) || a.name.localeCompare(b.name)),
      emptyOrdinals: observed.ordinals,
      bytes,
      unmeasured,
    };
  }

  /** Settles when the background size measurement started so far has finished. */
  async idle(): Promise<void> {
    while (this.measuring) await this.measuring;
  }

  // ------------------------------------------------------------------ observation

  /** No daemon reservation prevents an external Git process from updating an
   * earlier backlink while we inspect the next one. Even one repository can
   * change after inspection. Include unresolved roots, before Git discovery. */
  private registrationSourcesAbsent(): boolean {
    return this.deps.pools().length === 0 &&
      !this.deps.tasks().some(task => taskRepoRefs(task).some(ref => ref.repoRoot));
  }

  /** Refine a general refusal when a previously flagged leftover is now empty. */
  ordinaryInspection(issue: RecoveryIssue) {
    const reason = ordinaryCleanupBlocker(issue);
    if (reason !== "inspection" && reason !== "deletion" && reason !== "local") return null;
    const source = parseCleanupIssueId(issue.recovery.sourceId);
    const entry = source && parseLeftoverCheckoutId(source.key);
    if (!entry || source.targetKind !== "leftover" || issue.targetKind !== "leftover" ||
        issue.ownership.kind !== "unowned" || issue.repoRoot || !issue.recovery.physical ||
        issue.recovery.repository || issue.recovery.confirmedPresence === "registered" ||
        issue.recovery.confirmedPresence === "missing-registered" ||
        issue.path !== join(this.deps.roots[entry.root], entry.name) || !this.deps.ordinaryUseBlocker ||
        this.deps.unresolvedCleanup(issue.path)) return null;
    const physical = issue.recovery.physical;
    return {
      pin: () => this.registrationSourcesAbsent()
        ? pinEmptyLeftover(this.deps.roots[entry.root], entry.name, physical, this.deps.now() - LEFTOVER_SETTLE_MS)
        : null,
    };
  }

  /** Recheck use and ownership under the overlapping reservation. */
  async ordinaryBlocker(path: string) {
    if (await this.occupied(path)) return "occupied";
    if (!this.registrationSourcesAbsent()) {
      // A source appeared since pinning. Inspection distinguishes a conflict
      // or an unreadable link from a clean but unfenced scan. Both refuse.
      const known = this.knownRepositories(true);
      if (!known.size || await registeredByAny(known.keys(), path, true) !== false) return "inspection";
      return "deletion";
    }
    if (this.deps.ordinaryUseBlocker?.(path) !== null) return "occupied";
    const canonical = canonicalWorktreePath(path);
    if (this.ownedPaths([path]).has(canonical)) return "changed";
    if (this.deps.unfinishedArchive(path)) return "archive";
    return null;
  }

  private knownRepositories(strict = false): Map<string, string> {
    const known = new Map<string, string>();
    const add = (commonDir: string, root: string) => {
      known.set(canonicalWorktreePath(commonDir), root);
    };
    for (const pool of this.deps.pools()) add(pool.gitCommonDirectory, pool.mainCheckoutRoot);
    const roots = new Set<string>();
    for (const task of this.deps.tasks()) for (const ref of taskRepoRefs(task)) if (ref.repoRoot) roots.add(ref.repoRoot);
    for (const root of roots) {
      const identity = (() => {
        try {
          return worktreeRepositoryIdentity(root);
        } catch (error) {
          if (strict) throw error;
          return null;
        }
      })();
      if (identity && !known.has(canonicalWorktreePath(identity.gitCommonDirectory))) {
        add(identity.gitCommonDirectory, identity.mainCheckoutRoot);
      }
    }
    return known;
  }

  /** Every path something durable names: task checkouts, slots, check leases, managed sessions. */
  private ownedPaths(candidates: readonly string[]): Set<string> {
    const owned = new Set<string>();
    for (const task of this.deps.tasks()) {
      for (const path of taskOwnedCheckoutPaths(task)) owned.add(path);
    }
    for (const path of hibernatedCheckoutPaths()) owned.add(path);
    for (const slot of this.deps.slots()) owned.add(canonicalWorktreePath(slot.path));
    const spellings = [...new Set(candidates.flatMap((path) => [path, canonicalWorktreePath(path)]))];
    // The owner queries bind one SQL parameter per spelling: dead registrations across many
    // repositories can name more paths than SQLite accepts in one statement, so they are asked
    // in chunks.
    for (let start = 0; start < spellings.length; start += OWNER_QUERY_CHUNK) {
      const chunk = spellings.slice(start, start + OWNER_QUERY_CHUNK);
      for (const path of this.deps.checkOwned(chunk)) owned.add(canonicalWorktreePath(path));
      for (const path of this.deps.managedOwned(chunk)) owned.add(canonicalWorktreePath(path));
    }
    return owned;
  }

  private async observe(): Promise<Observation> {
    const known = this.knownRepositories();
    const [taskRoot, checkRoot] = await Promise.all([listRoot(this.deps.roots.task), listRoot(this.deps.roots.check)]);
    const listed = [
      ...taskRoot.paths.map((path) => ({ root: "task" as const, path })),
      ...checkRoot.paths.map((path) => ({ root: "check" as const, path })),
    ];
    const owned = this.ownedPaths(listed.map((entry) => entry.path));
    let ownedCount = 0;
    const entries = new Map<string, Entry>();
    for (const { root, path } of listed) {
      if (owned.has(canonicalWorktreePath(path))) {
        ownedCount += 1;
        continue;
      }
      const entry = await this.classify(root, path, known);
      if (entry) entries.set(entry.view.id, entry);
    }
    const registrations = await this.deadRegistrations(known);
    const ordinals = await this.emptyOrdinals();
    return {
      roots: { task: taskRoot.state, check: checkRoot.state },
      owned: ownedCount,
      entries,
      registrations,
      ordinals,
    };
  }

  private async classify(root: LeftoverCheckoutRoot, path: string, known: Map<string, string>): Promise<Entry | null> {
    const name = basename(path);
    const id = leftoverCheckoutId(root, name);
    if (!parseLeftoverCheckoutId(id)) return null;
    const make = (kind: LeftoverCheckoutKind, removable: boolean, note: string | null, extra: Partial<Entry> = {}): Entry => ({
      view: { id, root, name, path, kind, repository: null, diskBytes: null, removable, note },
      commonDir: null,
      modifiedAt: null,
      ...extra,
    });
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(path);
    } catch (error) {
      return missing(error) ? null : make("unreadable", false, "It could not be read.");
    }
    if (info.isSymbolicLink() || !info.isDirectory()) return make("unreadable", false, "It is not a plain folder.");
    const modifiedAt = Number(info.mtimeMs);
    const link = await observeWorktreeLink(path);
    if (link?.kind === "absent") return null;
    const settling = this.deps.now() - modifiedAt < LEFTOVER_SETTLE_MS;
    const settle = (entry: Entry): Entry => {
      entry.modifiedAt = modifiedAt;
      if (settling && entry.view.removable) {
        entry.view.removable = false;
        entry.view.note = "Changed in the last ten minutes, so it may still be being created. Check again later.";
      }
      return entry;
    };
    if (!link) {
      const gitLink = await lstat(join(path, ".git")).catch(() => null);
      if (gitLink?.isFile()) {
        return settle(make("registered", false, "Git still registers this checkout. Remove it with git worktree remove in its repository."));
      }
      return settle(make("unreadable", false, gitLink?.isDirectory()
        ? "It holds a repository of its own."
        : "What it is could not be settled without Git."));
    }
    if (link.kind === "no-link") {
      // A checkout whose `.git` file was deleted is still registered by its repository. That is
      // Git's claim on it, so it is not a residue to clear here.
      const registered = await registeredByAny(known.keys(), path);
      if (registered !== false) {
        return settle(make(registered ? "registered" : "unreadable", false, registered
          ? "A known repository still registers this folder as a worktree, though its .git link is gone. Remove it with git worktree remove in that repository."
          : "Whether a known repository still registers it could not be read."));
      }
      const empty = await holdsNothing(path);
      if (empty === null) return settle(make("unreadable", false, "It could not be read completely."));
      return settle(empty
        ? make("empty", true, null)
        : make("residue", true, "Not a Git checkout. Files outside regenerable folders are archived before removal."));
    }
    // A dangling link names `<common>/worktrees/<name>`. Only a known repository's own
    // administrative directory makes this an orphan Mission Control may clean.
    const matched = resolveDanglingLinkRepo(link.gitDir, known);
    if (!matched) {
      return settle(make("unknown-repository", false,
        "Its repository is not one Mission Control knows about, such as a renamed old clone, so it is not cleaned here."));
    }
    const entry = make("orphaned", true,
      "Its Git registration is gone, usually because the main checkout was re-cloned. Files that differ from the repository's HEAD are archived before removal.",
      { commonDir: matched.commonDir });
    entry.view.repository = matched.repository;
    return settle(entry);
  }

  private async deadRegistrations(known: Map<string, string>): Promise<Map<string, Registration>> {
    const candidates: Array<{ id: string; repository: string; name: string; checkout: string; adminDir: string; gitdirTarget: string }> = [];
    for (const [commonDir, repository] of known) {
      const adminRoot = join(commonDir, "worktrees");
      let names: string[];
      try {
        names = await readdir(adminRoot);
      } catch {
        continue;
      }
      for (const name of names.sort().slice(0, ENTRIES_PER_ROOT)) {
        const adminDir = join(adminRoot, name);
        const info = await lstat(adminDir).catch(() => null);
        if (!info?.isDirectory() || info.isSymbolicLink()) continue;
        // `git worktree add` holds a new registration locked while it is created; a locked
        // entry is someone's decision either way, and Git's own prune leaves it too.
        if ((await absent(join(adminDir, "locked"))) !== true) continue;
        const text = await readGitdirFile(join(adminDir, "gitdir")).catch(() => null);
        if (!text || !isAbsolute(text) || basename(text) !== ".git") continue;
        const checkout = dirname(text);
        if ((await absent(text)) !== true || (await absent(checkout)) !== true) continue;
        candidates.push({ id: digest({ commonDir, name }).slice(0, 24), repository, name, checkout, adminDir, gitdirTarget: text });
      }
    }
    // Owners are read once for every candidate: each read walks tasks and slots and queries the
    // check-lease and managed-checkout tables.
    const found = new Map<string, Registration>();
    if (candidates.length === 0) return found;
    const slotPaths = new Set(this.deps.slots().map((slot) => canonicalWorktreePath(slot.path)));
    const owned = this.ownedPaths(candidates.map((candidate) => candidate.checkout));
    for (const { id, repository, name, checkout, adminDir, gitdirTarget } of candidates) {
      const ownedBySlot = slotPaths.has(canonicalWorktreePath(checkout));
      const ownedByOther = !ownedBySlot && owned.has(canonicalWorktreePath(checkout));
      found.set(id, {
        view: {
          id, repository, name, path: checkout,
          removable: !ownedBySlot && !ownedByOther,
          note: ownedBySlot
            ? "A pool slot still names this checkout. Destroy the slot in its pool instead."
            : ownedByOther
              ? "A task, check or managed session still names this checkout, and is cleaned with it."
              : null,
        },
        adminDir,
        gitdirTarget,
      });
    }
    return found;
  }

  private async emptyOrdinals(poolId?: string): Promise<EmptyPoolOrdinalView[]> {
    const ordinals: EmptyPoolOrdinalView[] = [];
    const slots = this.deps.slots();
    for (const pool of this.deps.pools()) {
      if (poolId && pool.id !== poolId) continue;
      const named = new Set(slots.filter((slot) => slot.poolId === pool.id).map((slot) => slot.ordinal));
      let names: string[];
      try {
        names = await readdir(pool.poolPath);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!/^[1-9][0-9]{0,8}$/.test(name)) continue;
        const ordinal = Number(name);
        if (named.has(ordinal)) continue;
        const path = join(pool.poolPath, name);
        const info = await lstat(path).catch(() => null);
        if (!info?.isDirectory() || info.isSymbolicLink()) continue;
        const inside = await readdir(path).catch(() => null);
        if (inside === null || inside.length > 0) continue;
        // A Git registration naming the folder is Git's claim on it, whatever the slot rows say.
        if ((await registersWithin(pool.gitCommonDirectory, path)) !== false) continue;
        ordinals.push({ poolId: pool.id, ordinal, path });
      }
    }
    return ordinals.sort((a, b) => a.poolId.localeCompare(b.poolId) || a.ordinal - b.ordinal);
  }

  // ------------------------------------------------------------------ sizes

  private cachedSize(path: string): number | null {
    const cached = this.sizes.get(path);
    if (!cached || this.deps.now() - cached.at > SIZE_TTL_MS) return null;
    return cached.bytes;
  }

  /**
   * Sizes are context for the operator, never a safety fact, and a checkout with its
   * dependencies installed takes seconds to walk. So the view never waits for them: one walk
   * runs at a time in the background, and a finished batch invalidates the view once.
   */
  private measureInBackground(paths: readonly string[]): void {
    if (this.measuring) return;
    const due = paths.filter((path) => {
      const cached = this.sizes.get(path);
      return !cached || this.deps.now() - cached.at > SIZE_TTL_MS;
    });
    if (due.length === 0) return;
    this.measuring = (async () => {
      for (const path of due) {
        const bytes = await this.deps.diskBytes(path).catch(() => null);
        this.sizes.set(path, { bytes, at: this.deps.now() });
      }
    })().finally(() => {
      this.measuring = null;
      this.deps.notifyChanged();
    });
  }

  // ------------------------------------------------------------------ preview

  /**
   * The preview part for one leftover request, from a fresh observation. `pending` holds the
   * paths an accepted cleanup already covers. The facts each affected item carries are the
   * ones execution rebuilds and compares, so a changed directory refuses as stale.
   */
  async preview(request: LeftoverRequest, pending: ReadonlySet<string>): Promise<LeftoverPreviewPart & { plan: PlannedEntry[] }> {
    const part: LeftoverPreviewPart & { plan: PlannedEntry[] } = { affected: [], risks: [], blockers: [], consequences: [], plan: [] };
    const observed = await this.observe();
    if (request.action === "removeEmptyOrdinals") {
      if (!this.deps.pools().some((pool) => pool.id === request.poolId)) {
        part.blockers.push("This pool no longer exists.");
        return part;
      }
      const ordinals = observed.ordinals.filter((entry) => entry.poolId === request.poolId);
      const occupancy = await this.inspectOccupancy(ordinals.map((entry) => entry.path));
      for (const entry of ordinals) {
        const seen = occupancy.get(entry.path) ?? { status: "unknown" as const, reason: "process occupancy was not inspected" };
        part.affected.push({ provider: "leftover", id: `${entry.poolId}:${entry.ordinal}`, path: entry.path, owner: null,
          version: null, diskBytes: null, safetyRevision: digest({ path: entry.path, ordinal: entry.ordinal,
            occupancy: seen.status === "known" ? seen.occupants.length : seen.reason }) });
        this.occupancyRisk(part, entry.path, seen);
        if (pending.has(entry.path)) part.blockers.push(`${entry.path} already has a cleanup queued.`);
      }
      if (ordinals.length === 0) part.blockers.push("No empty slot folders are left in this pool.");
      part.consequences.push("Removes only these empty folders, and only while no slot record or Git registration names them and no process is in them. A folder that gains anything is left alone.");
      return part;
    }
    if (request.action === "pruneRegistrations") {
      const repositories = new Set<string>();
      const chosen = [...new Set(request.registrationIds)].map((id) => ({ id, found: observed.registrations.get(id) }));
      const occupancy = await this.inspectOccupancy(chosen.flatMap(({ found }) => found ? [found.adminDir] : []));
      for (const { id, found } of chosen) {
        if (!found) {
          part.blockers.push("A chosen registration is no longer a dead registration; refresh and choose again.");
          continue;
        }
        repositories.add(found.view.repository);
        const seen = occupancy.get(found.adminDir) ?? { status: "unknown" as const, reason: "process occupancy was not inspected" };
        part.affected.push({ provider: "leftover", id, path: found.adminDir, owner: null, version: null, diskBytes: null,
          safetyRevision: digest({ adminDir: found.adminDir, target: found.gitdirTarget, removable: found.view.removable,
            occupancy: seen.status === "known" ? seen.occupants.length : seen.reason }) });
        this.occupancyRisk(part, found.adminDir, seen);
        if (!found.view.removable) part.blockers.push(found.view.note ?? "This registration is not removable.");
        if (pending.has(found.adminDir)) part.blockers.push(`${found.adminDir} already has a cleanup queued.`);
        part.consequences.push(`${found.adminDir} names ${found.view.path}, which no longer exists.`);
      }
      for (const repository of repositories) {
        part.consequences.push(`Drops these dead entries from the Git worktree list of ${repository}, the way git worktree prune does, and only these. The repository's branches and commits are not touched.`);
      }
      part.consequences.push("A registration that is locked, whose checkout reappears, or whose administrative folder a process is in, is left alone.");
      return part;
    }

    const ids = [...new Set(request.entries)];
    const found: Entry[] = [];
    for (const id of ids) {
      const entry = observed.entries.get(id);
      if (!entry) {
        part.blockers.push(`${id} is no longer an ownerless leftover; refresh and choose again.`);
        continue;
      }
      found.push(entry);
    }
    const occupancy = await this.inspectOccupancy(found.map((entry) => entry.view.path));
    let localFiles = 0;
    let localBytes = 0;
    for (const entry of found) {
      const { view } = entry;
      const content = !view.removable
        ? { kind: "blocked" as const, reason: view.note ?? "it is not removable" }
        : view.kind === "orphaned"
          ? await readOrphan(view.path, entry.commonDir!)
          : await readResidue(view.path);
      const seen = occupancy.get(view.path) ?? { status: "unknown" as const, reason: "process occupancy was not inspected" };
      part.affected.push({
        provider: "leftover", id: view.id, path: view.path, owner: null, version: null,
        safetyRevision: digest({ kind: view.kind, path: view.path, commonDir: entry.commonDir, content,
          occupancy: seen.status === "known" ? seen.occupants.length : seen.reason }),
        diskBytes: null,
      });
      part.plan.push({ entry, content });
      if (content.kind === "blocked") {
        part.blockers.push(`${view.path}: ${content.reason.replace(/\.$/, "")}.`);
      } else if (content.files.length > 0) {
        localFiles += content.files.length;
        localBytes += content.files.reduce((sum, file) => sum + file.bytes, 0);
        if (!this.deps.archives) part.blockers.push(`${view.path}: its local files need the archive library, which is not available.`);
        part.consequences.push(`Archives ${plural(content.files.length, "local file")} from ${view.path} to the library as a checkout archive, verifies the bundle, then removes the folder while that archive is held.`);
      } else {
        part.consequences.push(view.kind === "empty"
          ? `Removes the empty folder ${view.path}.`
          : `Removes ${view.path}. It holds nothing an archive needs to keep.`);
      }
      this.occupancyRisk(part, view.path, seen);
      if (pending.has(view.path)) part.blockers.push(`${view.path} already has a cleanup queued.`);
    }
    if (localFiles > 0) {
      part.risks.push({
        key: "local-files",
        label: `${plural(localFiles, "local file")} (${formatBytes(localBytes)}) that no commit holds will be archived, and the checkout removed`,
        acknowledgeable: true,
      });
    }
    part.consequences.push("Each folder is set aside under a private name, checked again, and only then deleted. A refusal puts it back.");
    return part;
  }

  private async inspectOccupancy(paths: readonly string[]): Promise<Map<string, WorktreeOccupancy>> {
    if (paths.length === 0) return new Map();
    try {
      return await this.deps.occupancy(paths);
    } catch (error) {
      const reason = `process occupancy inspection failed: ${String(error).slice(0, 200)}`;
      return new Map(paths.map((path) => [path, { status: "unknown" as const, reason }]));
    }
  }

  private occupancyRisk(part: LeftoverPreviewPart, path: string, seen: WorktreeOccupancy): void {
    if (seen.status === "unknown") {
      part.risks.push({ key: "unknown-occupancy", label: "Process occupancy is unknown", acknowledgeable: false });
      part.blockers.push(seen.reason);
    } else if (seen.occupants.length > 0) {
      part.risks.push({ key: "occupied", label: `${seen.occupants.length} process(es) occupy a target path`, acknowledgeable: false });
      part.blockers.push(`${path}: ${describeWorktreeOccupants(seen.occupants) ?? "processes are using it"}; they must exit first.`);
    }
  }

  // ------------------------------------------------------------------ execution

  /**
   * Execute an accepted preview. The operations service has just rebuilt it and matched its
   * fingerprint, so `plan` describes what is on disk now; every step below re-proves what it
   * needs right before it acts, and `removed` hears each target the moment it is gone.
   */
  async execute(
    request: LeftoverRequest,
    affected: readonly WorktreeActionAffected[],
    plan: readonly PlannedEntry[],
    removed: (target: WorktreeActionAffected) => void,
    disposal?: LeftoverDisposal,
    /**
     * Asked immediately before each removal an automatic sweep makes without the holding area
     * (an empty pool folder holds nothing to restore). A reason stops the removal there.
     */
    beforeRemove?: () => string | null,
  ): Promise<void> {
    if (request.action === "removeEmptyOrdinals") {
      for (const target of affected) {
        const [poolId, ordinalText] = [target.id.slice(0, target.id.lastIndexOf(":")), target.id.slice(target.id.lastIndexOf(":") + 1)];
        const ordinal = Number(ordinalText);
        const pool = this.deps.pools().find((entry) => entry.id === poolId);
        if (!pool) throw new LeftoverRefusal(`the pool that held ${target.path} no longer exists`);
        const info = await lstat(target.path).catch(() => null);
        if (info && (!info.isDirectory() || info.isSymbolicLink())) throw new LeftoverRefusal(`${target.path} changed after its preview`);
        // Owner, Git and processes, each read again right before the rmdir, which itself refuses
        // a folder that gained anything.
        const registered = await registersWithin(pool.gitCommonDirectory, target.path);
        if (registered !== false) {
          throw new LeftoverRefusal(registered
            ? `a Git worktree registration now names ${target.path}`
            : `the Git worktree registrations naming ${target.path} could not be read`);
        }
        if (info) {
          const busy = await this.occupied(target.path);
          if (busy) throw new LeftoverRefusal(busy);
        }
        if (this.deps.slots().some((slot) => slot.poolId === poolId && slot.ordinal === ordinal)) {
          throw new LeftoverRefusal(`a slot record now names ${target.path}`);
        }
        const stop = beforeRemove?.();
        if (stop) throw new LeftoverRefusal(stop);
        try {
          await rmdir(target.path);
        } catch (error) {
          if (!missing(error)) {
            throw new LeftoverRefusal((error as NodeJS.ErrnoException).code === "ENOTEMPTY"
              ? `${target.path} is no longer empty`
              : `${target.path} could not be removed`);
          }
        }
        removed(target);
      }
      return;
    }
    if (request.action === "pruneRegistrations") {
      const observed = await this.observe();
      for (const target of affected) {
        const current = observed.registrations.get(target.id);
        if (!current || current.adminDir !== target.path || !current.view.removable) {
          throw new LeftoverRefusal(`the registration at ${target.path} changed before it was removed`);
        }
        // Read again right before the delete: still unlocked, still naming the same missing
        // checkout, and nothing in it. A hold runs the same proof again at the move itself.
        const stillDead = async (): Promise<string | null> => {
          if ((await absent(join(current.adminDir, "locked"))) !== true ||
            await readGitdirFile(join(current.adminDir, "gitdir")).catch(() => null) !== current.gitdirTarget ||
            (await absent(current.gitdirTarget)) !== true || (await absent(dirname(current.gitdirTarget))) !== true) {
            return `the registration at ${target.path} changed before it was removed`;
          }
          return await this.occupied(current.adminDir);
        };
        const blocked = await stillDead();
        if (blocked) throw new LeftoverRefusal(blocked);
        try {
          if (disposal) await disposal(current.adminDir, current.adminDir, "registration", stillDead);
          else await this.deps.remove(current.adminDir);
        } catch (error) {
          throw new LeftoverRefusal(error instanceof Error && disposal
            ? `the registration at ${target.path} could not be held: ${error.message.slice(0, 160)}`
            : `the registration at ${target.path} could not be removed`);
        }
        removed(target);
      }
      return;
    }
    for (const target of affected) {
      const planned = plan.find((entry) => entry.entry.view.id === target.id);
      if (!planned || planned.content.kind !== "read") throw new LeftoverRefusal(`${target.path} changed after its preview`);
      await this.removeEntry(planned.entry, planned.content, disposal);
      removed(target);
    }
  }

  /**
   * Whether the Git state of a leftover, now at `at`, is still what made it one: an orphan's
   * `.git` still names a missing administrative folder of the same repository, a folder with no
   * Git link still has none, and no repository it could belong to registers a worktree at its
   * path: the orphan's own, or for a folder with no link every known repository.
   */
  private async gitStateChanged(entry: Entry, at: string): Promise<string | null> {
    const { path } = entry.view;
    const link = await observeWorktreeLink(at);
    if (entry.view.kind === "orphaned") {
      const commonDir = link?.kind === "dangling-link" ? worktreeCommonDirFromGitDir(link.gitDir) : null;
      if (!commonDir || commonDir !== entry.commonDir) {
        return `the Git link of ${path} changed after its preview`;
      }
    } else if (link?.kind !== "no-link") {
      return `${path} gained a Git link after its preview`;
    }
    {
      // An orphan's own repository, and every known one for a folder with no link at all.
      const repositories = entry.commonDir ? [entry.commonDir] : [...this.knownRepositories().keys()];
      const registered = await registeredByAny(repositories, path);
      if (registered !== false) {
        return registered
          ? `a Git worktree registration names ${path} again`
          : `the Git worktree registrations naming ${path} could not be read`;
      }
    }
    return null;
  }

  /** Git state, then content, of the set-aside folder against the previewed content. */
  private async stateChanged(entry: Entry, aside: string, content: Extract<Content, { kind: "read" }>): Promise<string | null> {
    const git = await this.gitStateChanged(entry, aside);
    if (git) return git;
    const again = await this.contentAt(entry, aside);
    return again.kind === "read" && again.digest === content.digest ? null : `${entry.view.path} changed after its preview`;
  }

  private async contentAt(entry: Entry, path: string): Promise<Content> {
    return entry.view.kind === "orphaned" ? readOrphan(path, entry.commonDir!) : readResidue(path);
  }

  private occupied(path: string): Promise<string | null> {
    return worktreeOccupancyBlocker((paths) => this.deps.occupancy(paths), [path]);
  }

  /**
   * Remove one ownerless directory. The order is the safety argument, and it is the orphaned
   * task checkout's:
   *
   *  1. Nothing durable names it now, no process is in it, and its content is the previewed
   *     content. Its local files, if any, are archived and the bundle verified - read from the
   *     folder where it stands, so the archive holds exactly those bytes.
   *  2. It is renamed within its parent to a private name, and what moved must be the very
   *     directory read in step 1.
   *  3. On the set-aside folder: owners, occupancy, the same Git state and content again, then -
   *     while the archive is held present and re-verified - occupancy, owners, Git state and
   *     content a last time, and the delete.
   *     Owners are also read again right after the archive is published.
   *  4. Any refusal, and a delete that fails part-way, renames it back first.
   */
  private async removeEntry(entry: Entry, content: Extract<Content, { kind: "read" }>, disposal?: LeftoverDisposal): Promise<void> {
    const { path, name } = entry.view;
    const changed = `${path} changed after its preview`;
    // Durable owners are read again at every step that takes time or destroys: a task, check or
    // managed return may begin naming the path while its files are archived.
    const owner = (): string | null => {
      const hibernated = hibernatedTaskOwningPath(path);
      if (hibernated) return hibernatedWorktreeRefusal(hibernated);
      if (this.deps.unresolvedCleanup(path)) return "a previous removal needs reconciliation";
      if (this.ownedPaths([path]).has(canonicalWorktreePath(path))) {
        return `${path} is now owned by a task, check or managed session`;
      }
      return null;
    };
    if (owner()) throw new LeftoverRefusal(owner()!);
    const busy = await this.occupied(path);
    if (busy) throw new LeftoverRefusal(busy);
    let identity: { dev: number; ino: number };
    try {
      const info = await lstat(path);
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(changed);
      identity = { dev: Number(info.dev), ino: Number(info.ino) };
    } catch {
      throw new LeftoverRefusal(changed);
    }
    const preservation: CheckoutPreservation | null = content.files.length === 0 || disposal ? null : {
      taskId: name,
      title: `Local files left in leftover checkout ${name}`.slice(0, 200),
      repoLabel: entry.view.repository ? basename(entry.view.repository) || null : null,
      checkout: path,
      commit: content.commit,
      files: content.files,
      source: "leftover-checkout",
    };
    if (preservation) {
      if (!this.deps.archives) throw new LeftoverRefusal("local files need the archive library, which is not available");
      const archived = await this.deps.archives.preserveCheckoutFiles(preservation);
      if (!archived.ok) throw new LeftoverRefusal(archived.error);
      if (owner()) throw new LeftoverRefusal(owner()!);
    }
    const aside = join(dirname(path), `.${name}.leftover-${randomUUID()}`);
    try {
      await rename(path, aside);
    } catch {
      throw new LeftoverRefusal(`${path} could not be set aside for removal`);
    }
    const restore = async (reason: string): Promise<never> => {
      try {
        await rename(aside, path);
      } catch {
        throw new LeftoverRefusal(`${reason}; the folder was kept beside it as ${basename(aside)}`);
      }
      throw new LeftoverRefusal(reason);
    };
    // Every check from here on runs with the folder set aside: one that throws is a refusal
    // like any other, so the folder is put back rather than left under its private name.
    const refusal = await (async (): Promise<string | null> => {
      const moved = await lstat(aside).catch(() => null);
      if (!moved || Number(moved.dev) !== identity.dev || Number(moved.ino) !== identity.ino) return changed;
      if (owner()) return owner();
      const inside = await this.occupied(aside);
      if (inside) return inside;
      return await this.stateChanged(entry, aside, content) ?? null;
    })().catch((error: unknown) => `${path} could not be checked again after it was set aside: ${String(error).slice(0, 200)}`);
    if (refusal) return restore(refusal);
    let finished = false;
    // Processes, owners, then Git and content a last time: the hold can take a while, and what
    // is deleted must be what was archived and previewed.
    const lastChecks = async (): Promise<string | null> => {
      const last = await this.occupied(aside);
      if (last) return last;
      const claimed = owner();
      if (claimed) return claimed;
      return await this.stateChanged(entry, aside, content) ?? null;
    };
    const finish = async (): Promise<void> => {
      finished = true;
      const blocked = await lastChecks();
      if (blocked) throw new Error(blocked);
      try {
        // A hold runs the same checks again at the move itself, after its own preparation.
        if (disposal) await disposal(aside, path, "folder", lastChecks);
        else await this.deps.remove(aside);
      } catch (error) {
        throw new Error(disposal && error instanceof Error
          ? `${path} could not be held: ${error.message.slice(0, 160)}`
          : `${path} could not be removed`);
      }
    };
    try {
      if (preservation) await this.deps.archives!.withCheckoutFilesHeld(preservation, finish);
      else await finish();
    } catch (error) {
      if (await absent(aside) === true) return;
      return restore(error instanceof Error ? error.message.slice(0, 200) : changed);
    }
    if (!finished) return restore(`${path} was not removed`);
    if (await absent(aside) !== true) return restore(`removal of ${path} could not be verified`);
    this.sizes.delete(path);
  }

  // ------------------------------------------------------------------ direct inbox removal

  /**
   * Validate a direct child directory strictly inside `roots[root]`, verify it is not a symlink,
   * verify nothing durable owns it, reserve it against concurrent launches/cleanups, and verify
   * zero live process occupancy. Caller disposes the returned reservation.
   */
  private async resolveDirectTarget(
    root: LeftoverCheckoutRoot,
    name: string,
    card?: CardRemoval,
  ): Promise<
    | { ok: true; targetPath: string; reservation: Disposable }
    | { ok: false; code: "occupied" | "not-found" | "fs-error"; error: string }
  > {
    if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\") || name.includes("\0")) {
      return { ok: false, code: "fs-error", error: "target path escapes its worktree root" };
    }
    if (!parseLeftoverCheckoutId(leftoverCheckoutId(root, name))) {
      return { ok: false, code: "fs-error", error: "invalid leftover folder identifier" };
    }
    const rootPath = this.deps.roots[root];
    const rootInfo = await lstat(rootPath).catch(() => null);
    if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      return { ok: false, code: "not-found", error: "worktree root folder does not exist" };
    }
    const physicalRoot = await realpath(rootPath).catch(() => null);
    if (!physicalRoot) return { ok: false, code: "fs-error", error: "worktree root folder could not be resolved" };
    const targetPath = join(physicalRoot, name);
    if (dirname(targetPath) !== physicalRoot || basename(targetPath) !== name) {
      return { ok: false, code: "fs-error", error: "target path escapes its worktree root" };
    }
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(targetPath);
    } catch (error) {
      return missing(error)
        ? { ok: false, code: "not-found", error: "leftover folder no longer exists" }
        : { ok: false, code: "fs-error", error: "leftover folder could not be read" };
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      return { ok: false, code: "fs-error", error: "target is a symbolic link or not a plain directory" };
    }
    const physicalTarget = await realpath(targetPath).catch(() => null);
    if (!physicalTarget || physicalTarget !== targetPath || dirname(physicalTarget) !== physicalRoot) {
      return { ok: false, code: "fs-error", error: "target path resolves outside its worktree root" };
    }
    const hibernated = hibernatedTaskOwningPath(targetPath);
    if (hibernated) {
      return { ok: false, code: "fs-error", error: hibernatedWorktreeRefusal(hibernated) };
    }
    if (this.ownedPaths([targetPath]).has(canonicalWorktreePath(targetPath))) {
      return { ok: false, code: "fs-error", error: "folder is owned by a task, check, slot, or managed session" };
    }
    // The Inbox card's Delete is journaled as running before it gets here, so it names its own
    // request. As on the card, a finished delete that ended uncertain does not block another try.
    if (this.deps.unresolvedCleanup(targetPath, card?.request, card ? "delete" : undefined)) {
      return { ok: false, code: "occupied", error: "a previous removal needs reconciliation" };
    }
    const reservation = reserveWorktreeCleanup([targetPath]);
    if (!reservation) {
      return { ok: false, code: "occupied", error: "a launch, resume, dispatch, or cleanup has reserved this folder" };
    }
    const busy = await this.occupied(targetPath);
    if (busy) {
      reservation[Symbol.dispose]();
      return { ok: false, code: "occupied", error: busy };
    }
    return { ok: true, targetPath, reservation };
  }

  /** Re-verify ownership and occupancy immediately before a destructive mutation. */
  private async recheckDirectGuard(targetPath: string): Promise<{ code: "occupied" | "fs-error"; error: string } | null> {
    const hibernated = hibernatedTaskOwningPath(targetPath);
    if (hibernated) {
      return { code: "fs-error", error: hibernatedWorktreeRefusal(hibernated) };
    }
    if (this.ownedPaths([targetPath]).has(canonicalWorktreePath(targetPath))) {
      return { code: "fs-error", error: "folder is now owned by a task, check, slot, or managed session" };
    }
    const busy = await this.occupied(targetPath);
    if (busy) return { code: "occupied", error: busy };
    return null;
  }

  /** Re-check guards, remove `targetPath` without following symlinks, verify absence, and clear cached size. */
  private async removeVerified(targetPath: string, label: string, card?: CardRemoval): Promise<DirectLeftoverRemovalResult> {
    const kept = await card?.refusal(targetPath);
    if (kept) return { ok: false, code: "occupied", error: kept };
    // The process check comes last: one can start in the folder during the card's checks.
    const guard = await this.recheckDirectGuard(targetPath);
    if (guard) return { ok: false, ...guard };
    const replaced = card?.replaced(targetPath);
    if (replaced) return { ok: false, code: "occupied", error: replaced };
    try {
      await this.deps.remove(targetPath);
    } catch (error) {
      return { ok: false, code: "fs-error", error: error instanceof Error ? error.message : String(error), partial: true };
    }
    if ((await absent(targetPath)) !== true) {
      return { ok: false, code: "fs-error", error: `removal of ${label} could not be verified`, partial: true };
    }
    this.sizes.delete(targetPath);
    return { ok: true, path: targetPath };
  }

  /** Remove a plain ownerless leftover (`empty`, `residue`, or known-repo `orphaned`) directly without archiving. */
  async removeDirectLeftover(root: LeftoverCheckoutRoot, name: string, card?: CardRemoval): Promise<DirectLeftoverRemovalResult> {
    const resolved = await this.resolveDirectTarget(root, name, card);
    if (!resolved.ok) return resolved;
    using _reservation = resolved.reservation;
    const { targetPath } = resolved;
    const link = await observeWorktreeLink(targetPath);
    if (link?.kind === "absent") return { ok: false, code: "not-found", error: "leftover folder no longer exists" };
    if (!link) return { ok: false, code: "git-error", error: "folder is registered as a Git worktree or holds a repository" };
    const known = this.knownRepositories();
    if (link.kind === "no-link") {
      const registered = await registeredByAny(known.keys(), targetPath);
      if (registered !== false) {
        return {
          ok: false,
          code: "git-error",
          error: registered
            ? "a known repository still registers this folder as a worktree"
            : "whether a known repository registers this folder could not be verified",
        };
      }
    } else if (!resolveDanglingLinkRepo(link.gitDir, known)) {
      return { ok: false, code: "fs-error", error: "folder belongs to an unknown repository" };
    }
    return await this.removeVerified(targetPath, "leftover folder", card);
  }

  /**
   * Remove an ownerless leftover that Git still registers (including dirty or unpushed
   * worktrees). Unlocks if locked, runs `git -C <repoRoot> worktree remove --force <path>`, and
   * falls back to containment-verified `removeTree` + `git worktree prune` only when admin
   * metadata is broken. The card's Delete keeps a locked checkout instead of unlocking it.
   */
  async removeRegisteredLeftover(root: LeftoverCheckoutRoot, name: string, card?: CardRemoval): Promise<DirectLeftoverRemovalResult> {
    const resolved = await this.resolveDirectTarget(root, name, card);
    if (!resolved.ok) return resolved;
    using _reservation = resolved.reservation;
    const { targetPath } = resolved;
    const gitEntry = await lstat(join(targetPath, ".git")).catch(() => null);
    if (gitEntry?.isDirectory()) {
      return { ok: false, code: "fs-error", error: "folder holds a standalone repository, not a registered worktree" };
    }
    if (gitEntry?.isSymbolicLink()) {
      return { ok: false, code: "fs-error", error: "folder .git entry is a symbolic link" };
    }
    const { repoRoot, locked, brokenMetadata } = await this.locateRegisteredRepo(targetPath, Boolean(gitEntry?.isFile()));
    if (!repoRoot) {
      return { ok: false, code: "git-error", error: "could not determine the Git repository registering this worktree" };
    }
    const kept = card && (await this.lockRefusal(repoRoot, targetPath) ?? await card.refusal(targetPath));
    if (kept) return { ok: false, code: "occupied", error: kept };
    // The process check comes last, as in `removeVerified`.
    const guard = await this.recheckDirectGuard(targetPath);
    if (guard) return { ok: false, ...guard };
    const replaced = card?.replaced(targetPath);
    if (replaced) return { ok: false, code: "occupied", error: replaced };

    if (!card && (locked || brokenMetadata)) {
      await this.deps.git(repoRoot, ["worktree", "unlock", targetPath]).catch(() => null);
    }
    let removed = await this.deps.git(repoRoot, ["worktree", "remove", "--force", targetPath]);
    // A lock taken since the card looked still holds: Git refuses it before it removes anything.
    if (card && !removed.ok && /locked working tree/i.test(removed.detail)) {
      return { ok: false, code: "occupied", error: removed.detail };
    }
    if (!removed.ok && !locked && /locked/i.test(removed.detail)) {
      // Registration became locked between inspection and remove: unlock once and retry.
      await this.deps.git(repoRoot, ["worktree", "unlock", targetPath]).catch(() => null);
      removed = await this.deps.git(repoRoot, ["worktree", "remove", "--force", targetPath]);
    }
    if (removed.ok && (await absent(targetPath)) === true) {
      this.sizes.delete(targetPath);
      return { ok: true, path: targetPath };
    }

    const adminBroken = brokenMetadata || !gitEntry?.isFile() ||
      /not a working tree|not a git repository|validation failed|bad gitdir|does not exist|not a valid|missing/i.test(removed.detail);
    if (!adminBroken) {
      // With `--force`, Git refuses a lock before it removes anything. Its other failures come from
      // removing the files, and it drops the registration even then.
      return { ok: false, code: "git-error", error: removed.detail || "git worktree remove failed",
        ...(/locked working tree/i.test(removed.detail) ? {} : { partial: true as const }) };
    }
    const fallback = await this.removeVerified(targetPath, "registered leftover", card);
    if (!fallback.ok) return fallback;
    await this.deps.git(repoRoot, ["worktree", "prune"]).catch(() => null);
    return fallback;
  }

  /** Remove an ownerless `unknown-repository` folder directly inside a worktree root via symlink-safe `removeTree`. */
  async removeUnknownRepositoryLeftover(root: LeftoverCheckoutRoot, name: string, card?: CardRemoval): Promise<DirectLeftoverRemovalResult> {
    const resolved = await this.resolveDirectTarget(root, name, card);
    if (!resolved.ok) return resolved;
    using _reservation = resolved.reservation;
    const { targetPath } = resolved;
    const link = await observeWorktreeLink(targetPath);
    if (link?.kind === "absent") return { ok: false, code: "not-found", error: "leftover folder no longer exists" };
    if (link?.kind !== "dangling-link") {
      return { ok: false, code: "fs-error", error: "folder is not an unknown-repository leftover" };
    }
    const known = this.knownRepositories();
    if (resolveDanglingLinkRepo(link.gitDir, known)) {
      return { ok: false, code: "fs-error", error: "folder belongs to a known repository" };
    }
    const registered = await registeredByAny(known.keys(), targetPath);
    if (registered !== false) {
      return {
        ok: false,
        code: "git-error",
        error: registered
          ? "a known repository still registers this folder as a worktree"
          : "whether a known repository registers this folder could not be verified",
      };
    }
    return await this.removeVerified(targetPath, "unknown-repository folder", card);
  }

  /** Why Git's own record keeps this checkout. Read from the repository, so a broken `.git` file hides no lock. */
  private async lockRefusal(repoRoot: string, targetPath: string): Promise<string | null> {
    const listed = await this.deps.git(repoRoot, ["worktree", "list", "--porcelain"]);
    if (!listed.ok) return listed.detail || "Git could not list this repository's worktrees";
    const own = porcelainBlock(porcelainBlocks(listed.stdout), canonicalWorktreePath(targetPath));
    return own?.some(isLockLine) ? "Git has this checkout locked" : null;
  }

  /** Locate the main repository root that registers `targetPath`, plus lock/broken-metadata signals. */
  private async locateRegisteredRepo(
    targetPath: string,
    hasGitFile: boolean,
  ): Promise<{ repoRoot: string | null; locked: boolean; brokenMetadata: boolean }> {
    const canonicalTarget = canonicalWorktreePath(targetPath);
    if (hasGitFile) {
      const listed = await this.deps.git(targetPath, ["worktree", "list", "--porcelain"]);
      if (listed.ok) {
        const blocks = porcelainBlocks(listed.stdout);
        const main = blocks[0]?.find((line) => line.startsWith("worktree "))?.slice("worktree ".length) ?? null;
        const own = porcelainBlock(blocks, canonicalTarget);
        if (main && own) return { repoRoot: main, locked: own.some(isLockLine), brokenMetadata: false };
      }
      // Admin metadata may be broken while `.git` still points under `<commonDir>/worktrees/<name>`.
      const text = await readGitdirFile(join(targetPath, ".git")).catch(() => null);
      const match = text ? /^gitdir:\s*(.+)$/i.exec(text) : null;
      if (match) {
        const gitDir = resolve(targetPath, match[1]!.trim());
        const commonDir = worktreeCommonDirFromGitDir(gitDir);
        if (commonDir) {
          const known = this.knownRepositories();
          const fromKnown = known.get(commonDir) ?? null;
          if (fromKnown) return { repoRoot: fromKnown, locked: true, brokenMetadata: true };
          const identity = (() => {
            try { return worktreeRepositoryIdentity(commonDir); } catch { return null; }
          })();
          if (identity) return { repoRoot: identity.mainCheckoutRoot, locked: true, brokenMetadata: true };
        }
      }
    }
    // `.git` file missing or unreadable: check whether any known repository still registers this path.
    const known = this.knownRepositories();
    for (const [commonDir, repoRoot] of known) {
      if (await registersWithin(commonDir, targetPath) === true) {
        return { repoRoot, locked: true, brokenMetadata: true };
      }
    }
    return { repoRoot: null, locked: false, brokenMetadata: true };
  }
}

/** `git worktree list --porcelain` as one list of lines per worktree. */
const porcelainBlocks = (stdout: string) => stdout.split("\n\n").map((block) => block.split("\n").filter(Boolean));

const porcelainBlock = (blocks: string[][], canonicalTarget: string) => blocks.find((block) => block.some((line) =>
  line.startsWith("worktree ") && canonicalWorktreePath(line.slice("worktree ".length)) === canonicalTarget));

const isLockLine = (line: string) => line === "locked" || line.startsWith("locked ");

/** A leftover removal that refused. The operations service reports it as a stale, changed state. */
export class LeftoverRefusal extends Error {}
