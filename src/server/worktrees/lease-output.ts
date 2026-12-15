import { execFile } from "node:child_process";
import { lstat as fsLstat, readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, matchesGlob, resolve } from "node:path";
import { promisify } from "node:util";
import { removeTree } from "../util/remove-tree.ts";
import { answered, isolatedGit } from "./orphaned-task-checkout.ts";

/** Refuse a checkout that would replace an omitted file or a saved dependency path. */
export async function verifyResetKeepsPaths(path: string, commit: string, kept: readonly string[], description: string): Promise<void> {
  if (!kept.length) return;
  const result = await isolatedGit(["ls-tree", "-rtz", commit], path);
  if (!answered(result) || result.stderr || (result.stdout && !result.stdout.endsWith("\0")) || result.stdout.includes("\uFFFD")) {
    throw new Error("The reset target's tracked paths could not be verified");
  }
  const tree = new Map<string, boolean>();
  const spellings = new Map<string, string[]>();
  const fold = (entry: string) => entry.normalize("NFD").toUpperCase();
  for (const record of result.stdout.split("\0").filter(Boolean)) {
    const tab = record.indexOf("\t");
    if (tab < 0) throw new Error("The reset target returned an invalid tree entry");
    const entry = record.slice(tab + 1);
    tree.set(entry, record.startsWith("040000 tree "));
    const key = fold(entry);
    const names = spellings.get(key);
    if (names) names.push(entry);
    else spellings.set(key, [entry]);
  }
  const exactOrAlias = async (entry: string) => {
    if (tree.has(entry)) return entry;
    const candidates = spellings.get(fold(entry));
    if (!candidates) return;
    const parent = await realpath(join(path, dirname(entry))).catch(missing);
    if (!parent || (parent !== path && !parent.startsWith(`${path}/`))) return;
    const local = await fsLstat(join(path, entry), { bigint: true }).catch(missing);
    if (!local) return;
    for (const candidate of candidates) {
      if (await realpath(join(path, dirname(candidate))).catch(missing) !== parent) continue;
      const item = await fsLstat(join(path, candidate), { bigint: true }).catch(missing);
      if (!item || item.dev !== local.dev || item.ino !== local.ino) continue;
      if (!item.isDirectory() && item.nlink > 1n && basename(candidate) !== basename(entry)) {
        const names = await readdir(parent);
        if (names.includes(basename(candidate)) && names.includes(basename(entry))) continue;
      }
      return candidate;
    }
  };
  let indexed: Map<string, string> | undefined;
  const indexedPaths = async () => {
    if (indexed) return indexed;
    const listed = await isolatedGit(["ls-files", "--stage", "-z", "--",
      ...kept.map(entry => `:(literal)${entry.replace(/\/$/, "")}`)], path);
    if (!answered(listed) || listed.stderr || listed.stdout.includes("\uFFFD") ||
        (listed.stdout && !listed.stdout.endsWith("\0"))) {
      throw new Error("The current index could not be verified");
    }
    indexed = new Map();
    for (const record of listed.stdout.split("\0").filter(Boolean)) {
      const match = /^([0-7]{6}) [0-9a-f]+ ([0-3])\t([\s\S]+)$/.exec(record);
      if (!match) throw new Error("The current index returned an invalid entry");
      if (match[2] === "0") indexed.set(match[3]!, match[1]!);
    }
    return indexed;
  };
  for (const relative of kept) {
    const entry = relative.replace(/\/$/, "");
    if (entry.split("/").some(part => !part || part === "." || part === "..")) throw new Error("Invalid saved path");
    for (let part = entry; part !== "."; part = dirname(part)) {
      const tracked = await exactOrAlias(part);
      if (tracked === undefined) continue;
      if (!tree.get(tracked)) throw new Error(`Reset would replace ${description}: ${relative}`);
      if (part === entry) {
        // Git can add files alongside saved files. Probe just the target tree's paths in
        // order, which also detects an obstructing file or symlink before probing its children.
        if (!(await fsLstat(join(path, entry)).catch(missing))?.isDirectory()) {
          throw new Error(`Reset would replace ${description}: ${relative}`);
        }
        for (const [candidate, directory] of tree) {
          if (candidate === tracked || !within(candidate, tracked)) continue;
          const local = await fsLstat(join(path, candidate)).catch(missing);
          if (!local || (directory && local.isDirectory())) continue;
          // A collapsed ignored listing may include a path the index already tracks. It is
          // outside the saved untracked contents, even when another file beside it is saved.
          const mode = !directory ? (await indexedPaths()).get(candidate) : undefined;
          if ((mode?.startsWith("100") && local.isFile()) || (mode === "120000" && local.isSymbolicLink())) continue;
          throw new Error(`Reset would replace ${description}: ${candidate}`);
        }
      }
      break;
    }
  }
}

/** Detect what checkout or clean can change without walking the prepared directories. */
export async function resetMayChangeLayer(path: string, commit: string, layer: readonly string[],
  ordinary: readonly string[], saved: readonly string[], resuming: boolean): Promise<boolean> {
  // Be conservative about aliases on case-insensitive and Unicode-normalizing filesystems.
  const fold = (entry: string) => entry.normalize("NFD").toUpperCase();
  const roots = layer.map(fold);
  const intersects = (entry: string) => {
    const name = fold(entry);
    return roots.some(root => within(name, root) || within(root, name));
  };
  const kept = pathsCoveredByPreservation(ordinary, saved);
  if (ordinary.some(entry => !kept.has(entry) && intersects(entry))) return true;
  if (resuming) return false;

  // Read Git's metadata in the direction of checkout, from both HEAD and the current working
  // tree to the target. Represent a rename as a deletion and addition.
  const diffs = await Promise.all([["HEAD", commit], ["-R", commit]].map(revisions =>
    isolatedGit(["diff", "--raw", "--no-renames", "--no-ext-diff", "-z", ...revisions, "--"], path)));
  for (const result of diffs) {
    if (!answered(result) || result.stderr || result.stdout.includes("\uFFFD") ||
        (result.stdout && !result.stdout.endsWith("\0"))) return true;
    const fields = result.stdout.split("\0");
    for (let index = 0; index < fields.length - 1; index += 2) {
      const metadata = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+ [0-9a-f]+ [AMDT]$/.exec(fields[index]!);
      const entry = fields[index + 1];
      if (!metadata || !entry) return true;
      if (intersects(entry)) return true;
      const parent = dirname(entry);
      if (fold(basename(entry)) === ".GITIGNORE" && (parent === "." || intersects(parent))) return true;
      // A prepared symlink can reach any tracked path. Reinstall if checkout can remove or
      // change the mode of that path, redirect a symlink, or change a submodule checkout.
      const [, previousMode, targetMode] = metadata;
      if (previousMode !== "000000" &&
          (previousMode !== targetMode || previousMode === "120000" || previousMode === "160000")) return true;
    }
  }
  return false;
}

/**
 * Lease-owned slot state: what a native pool slot keeps between leases.
 *
 * A slot holds two kinds of ignored content. Its **prepared layer** is what the pool's setup
 * command and dependency claim produced, plus any saved Preserved dependency paths; it is
 * recorded by path and kept. Every other ignored entry is **lease output**: it belongs to the
 * lease that made it and is deleted, as whole entries, when that lease returns. Deciding what
 * to delete never walks a tree file by file: the only directories ever read are the ones on a
 * layer path, and a volume mounted inside a target is found in the system's mount table. The
 * deletion itself (`rm -rf`) still removes every file it deletes.
 */

const REASON_LIMIT = 512;
const LISTED_LIMIT = 5;

/** A test can stand in for these, as the one way to model another volume mounted in a slot. */
export interface LeaseOutputFs {
  lstat?: typeof fsLstat;
  /** Every mount point on the system, as absolute paths. Defaults to `systemMountPoints`. */
  mountPoints?: () => Promise<string[]>;
}

const MOUNT_TABLE_TIMEOUT_MS = 10_000;
const MOUNT_TABLE_MAX_BYTES = 4 * 1024 * 1024;
// macOS reports a path under the Data volume's firmlinks, such as `/Users`, at its mount point.
const DARWIN_DATA_VOLUME = "/System/Volumes/Data";

/**
 * The system's mount points, read once from the mount table: `/proc/self/mountinfo` on Linux,
 * `mount` on macOS. Its cost does not depend on what the slot holds. Throws when the table
 * cannot be read, so a caller deletes nothing it could not check.
 */
export async function systemMountPoints(): Promise<string[]> {
  if (process.platform === "linux") {
    const table = await readFile("/proc/self/mountinfo", "utf8");
    // The fifth field is the mount point, with space, tab, newline and backslash octal-escaped.
    return table.split("\n").filter(Boolean)
      .map((line) => (line.split(" ")[4] ?? "").replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8))))
      .filter(Boolean);
  }
  if (process.platform === "darwin") {
    const { stdout } = await promisify(execFile)("/sbin/mount", [], { timeout: MOUNT_TABLE_TIMEOUT_MS, maxBuffer: MOUNT_TABLE_MAX_BYTES });
    return stdout.split("\n").map((line) => / on (.+) \([^()]*\)$/.exec(line)?.[1]).filter((path): path is string => Boolean(path));
  }
  throw new Error(`the mount table cannot be read on ${process.platform}`);
}

/**
 * Refuse, before anything is deleted, when a volume is mounted at or below any target. `rm -rf`
 * crosses mount points, and `--one-file-system` would still delete the target's other files
 * before failing, so the check has to come first.
 */
async function refuseMountedTargets(root: string, targets: readonly string[], mountPoints: () => Promise<string[]>,
  verb: "deleted" | "removed"): Promise<void> {
  if (!targets.length) return;
  const roots = [...new Set([resolve(root), await realpath(root)])];
  const mounts = withDataVolumeAliases(await mountPoints());
  for (const base of roots) {
    for (const target of targets) {
      const absolute = join(base, target);
      const mounted = mounts.find((mount) => mount === absolute || mount.startsWith(`${absolute}/`));
      if (mounted) {
        throw new LeaseOutputError("state", `Another volume is mounted at ${mounted.slice(base.length + 1)}; nothing was ${verb}.`);
      }
    }
  }
}

function withDataVolumeAliases(mounts: readonly string[]): string[] {
  return mounts.flatMap((mount) => mount.startsWith(`${DARWIN_DATA_VOLUME}/`)
    ? [mount, mount.slice(DARWIN_DATA_VOLUME.length)] : [mount]);
}

/**
 * The first mount point at or below `root`, relative to it (`.` for the root itself), or null.
 * Removing a whole slot (`git worktree remove`, `rm -rf`) crosses mount points, so an unattended
 * removal asks this first. A root that does not exist holds no mount. Throws when the mount table
 * cannot be read, so a caller removes nothing it could not check.
 */
export async function mountWithin(root: string, mountPoints: () => Promise<string[]> = systemMountPoints): Promise<string | null> {
  let real: string;
  try {
    real = await realpath(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const mounts = withDataVolumeAliases(await mountPoints());
  for (const base of new Set([resolve(root), real])) {
    const mounted = mounts.find((mount) => mount === base || mount.startsWith(`${base}/`));
    if (mounted) return mounted === base ? "." : mounted.slice(base.length + 1);
  }
  return null;
}

/** The slot root itself must be a real directory, so no path below it resolves somewhere else. */
async function slotDevice(root: string, lstat: typeof fsLstat, verb: "deleted" | "removed"): Promise<number> {
  const info = await lstat(root);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new LeaseOutputError("state", `The slot path is not a real directory; nothing was ${verb}.`);
  }
  return info.dev;
}

export type LeaseOutputFailure = { ok: false; category: "state" | "observation"; reason: string };
export type LeaseOutputResult = { ok: true; deleted: number } | LeaseOutputFailure;

class LeaseOutputError extends Error {
  constructor(readonly category: LeaseOutputFailure["category"], message: string) {
    super(message);
  }
}

function bounded(value: string): string {
  return value.length <= REASON_LIMIT ? value : `${value.slice(0, REASON_LIMIT - 1)}…`;
}

function failure(error: unknown, context: string): LeaseOutputFailure {
  if (error instanceof LeaseOutputError) return { ok: false, category: error.category, reason: bounded(error.message) };
  const message = error instanceof Error ? error.message : String(error);
  return { ok: false, category: "observation", reason: bounded(`${context}: ${message}`) };
}

function missing(error: unknown): null {
  if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
  throw error;
}

function named(paths: readonly string[]): string {
  const shown = paths.slice(0, LISTED_LIMIT).join(", ");
  return paths.length > LISTED_LIMIT ? `${shown} and ${paths.length - LISTED_LIMIT} more` : shown;
}

/** `child` is `parent` or lies below it. Both are repository-relative, without trailing slashes. */
function within(child: string, parent: string): boolean {
  return child === parent || child.startsWith(`${parent}/`);
}

/**
 * The layer as it is stored: repository-relative, no trailing slash, no duplicates, no path
 * that lies inside another one, sorted.
 */
export function normalizeLayer(paths: Iterable<string>): string[] {
  const unique = [...new Set([...paths].map((path) => path.replace(/\/+$/, "")).filter(Boolean))].sort();
  return unique.filter((path) => !unique.some((other) => other !== path && within(path, other)));
}

/**
 * Every ignored entry in the slot, as Git collapses them: an ignored directory is one entry,
 * and a nested ignored directory such as `packages/a/node_modules` is its own entry. Runs
 * through the isolated Git runner and throws when Git did not answer completely.
 */
export function listIgnoredTopLevel(path: string): Promise<string[]> {
  return listUntrackedEntries(path, "ignored");
}

export function listOrdinaryTopLevel(path: string, { includeEmptyDirectories = true } = {}): Promise<string[]> {
  return listUntrackedEntries(path, "non-ignored", includeEmptyDirectories);
}

async function listUntrackedEntries(path: string, kind: "ignored" | "non-ignored", includeEmptyDirectories = true): Promise<string[]> {
  const extra = kind === "ignored" ? ["--ignored"] : [];
  if (!includeEmptyDirectories) extra.push("--no-empty-directory");
  const result = await isolatedGit(["ls-files", "--others", ...extra, "--exclude-standard", "--directory", "-z"], path);
  if (!answered(result) || result.stderr || result.stdout.includes("�") ||
      (result.stdout && !result.stdout.endsWith("\0"))) {
    throw new Error(`git ls-files did not list the slot's ${kind} entries completely: ${result.stderr.slice(0, 256)}`);
  }
  return [...new Set(result.stdout.split("\0").filter(Boolean).map((entry) => entry.replace(/\/+$/, "")))];
}

/**
 * The lease output among `entries`, as the paths to delete. An entry that is a layer path, or
 * inside one, is kept. One that holds a layer path, such as `.next` holding `.next/cache`, is
 * opened one directory at a time along that path only: off-path children are lease output,
 * and the child on the path is opened in turn or kept. Every path to delete is checked with
 * `lstat` and must be on the slot's own device; every directory opened must be a real
 * directory. Either check failing is a `state` finding, raised before anything is deleted.
 */
async function leaseOutputTargets(root: string, layer: readonly string[], entries: readonly string[],
  lstat: typeof fsLstat): Promise<string[]> {
  const device = await slotDevice(root, lstat, "deleted");
  const targets: string[] = [];
  const keep = (relative: string) => layer.some((path) => within(relative, path));
  const holdsLayer = (relative: string) => layer.some((path) => within(path, relative));
  const deletable = async (relative: string): Promise<void> => {
    const info = await lstat(join(root, relative)).catch(missing);
    if (!info) return;
    if (info.dev !== device) throw new LeaseOutputError("state", `Another volume is mounted at ${relative}; nothing was deleted.`);
    targets.push(relative);
  };
  const open = async (relative: string): Promise<void> => {
    const info = await lstat(join(root, relative)).catch(missing);
    if (!info) return;
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new LeaseOutputError("state", `${relative} holds prepared layer paths but is not a real directory; nothing was deleted.`);
    }
    if (info.dev !== device) throw new LeaseOutputError("state", `Another volume is mounted at ${relative}; nothing was deleted.`);
    const names = await readdir(join(root, relative));
    if (names.some((name) => name.includes("�"))) {
      throw new LeaseOutputError("observation", `${relative} holds a name that is not representable as text.`);
    }
    for (const name of names.sort()) await classify(`${relative}/${name}`);
  };
  const classify = async (relative: string): Promise<void> => {
    if (keep(relative)) return;
    if (holdsLayer(relative)) return open(relative);
    return deletable(relative);
  };
  for (const entry of entries) await classify(entry);
  return targets;
}

/** Keep the saved contents around recorded env copies when checking for checkout conflicts. */
async function preservationWithoutEnvCopies(path: string, saved: readonly string[], copies: readonly string[]): Promise<readonly string[]> {
  const present: string[] = [];
  for (const copy of copies) {
    if (!saved.some(entry => within(copy, entry))) continue;
    const info = await fsLstat(join(path, copy)).catch(missing);
    if (info && !info.isDirectory()) present.push(copy);
  }
  return present.length ? leaseOutputTargets(path, present, saved, fsLstat) : saved;
}

/** The same concrete paths drive the archive plan and the guarded checkout. */
export async function leaseResetPreservation(path: string, globs: readonly string[], copies: readonly string[]) {
  const saved = globs.length ? await matchPreservedPaths(path, globs,
    [...await listIgnoredTopLevel(path), ...await listOrdinaryTopLevel(path)]) : [];
  const protectedPaths = await preservationWithoutEnvCopies(path, saved, copies);
  return { saved, protectedPaths };
}

/** Match exact paths and descendants without exploring the contents of a kept directory. */
export function pathsCoveredByPreservation(paths: readonly string[], kept: readonly string[]): Set<string> {
  const roots = new Set(kept);
  return new Set(paths.filter((path) => {
    for (let entry = path.replace(/\/$/, ""); entry; ) {
      if (roots.has(entry)) return true;
      const slash = entry.lastIndexOf("/");
      entry = slash === -1 ? "" : entry.slice(0, slash);
    }
    return false;
  }));
}

/**
 * Delete every ignored entry outside `layer`. A symbolic link is removed as a link and never
 * followed (`removeTree` runs `rm -rf`). A volume mounted at or below any target refuses the
 * whole deletion before it starts. Afterwards the slot is listed again, and any lease output
 * still there is an `observation` failure.
 */
export async function deleteLeaseOutput(path: string, layer: readonly string[],
  fs: LeaseOutputFs & { beforeEnvCleanup?: readonly string[] } = {}): Promise<LeaseOutputResult> {
  const lstat = fs.lstat ?? fsLstat;
  const kept = normalizeLayer(layer);
  let targets: string[];
  try {
    // An env copy can have been a directory's last ignored file. Include that directory
    // in the usual cleanup even if Git no longer lists the now-empty directory.
    const entries = await listIgnoredTopLevel(path);
    const ignored = fs.beforeEnvCleanup ? [...new Set([...fs.beforeEnvCleanup, ...entries])] : entries;
    targets = await leaseOutputTargets(path, kept, ignored, lstat);
    await refuseMountedTargets(path, targets, fs.mountPoints ?? systemMountPoints, "deleted");
  } catch (error) {
    return failure(error, "The slot's lease output could not be listed");
  }
  let deleted = 0;
  for (const target of targets) {
    try {
      await removeTree(join(path, target));
      deleted++;
    } catch (error) {
      return failure(error, `Lease output ${target} could not be deleted`);
    }
  }
  try {
    const left = await leaseOutputTargets(path, kept, await listIgnoredTopLevel(path), lstat);
    if (left.length) return { ok: false, category: "observation", reason: bounded(`Lease output remains after deletion: ${named(left)}.`) };
  } catch (error) {
    return failure(error, "The slot's lease output could not be listed after deletion");
  }
  return { ok: true, deleted };
}

/**
 * Lease output that a deletion would remove, without deleting it. For a return whose exclusive
 * access lapsed: it may account for a clean slot, never remove what appeared since.
 */
export async function pendingLeaseOutput(path: string, layer: readonly string[]): Promise<{ ok: true; paths: string[] } | LeaseOutputFailure> {
  try {
    return { ok: true, paths: await leaseOutputTargets(path, normalizeLayer(layer), await listIgnoredTopLevel(path), fsLstat) };
  } catch (error) {
    return failure(error, "The slot's lease output could not be listed");
  }
}

/** Whether every recorded layer path is still there. One `lstat` per path, no walk. */
export async function layerIntact(path: string, layer: readonly string[]): Promise<boolean> {
  for (const relative of layer) {
    if (!(await fsLstat(join(path, relative)).catch(missing))) return false;
  }
  return true;
}

/** The layer paths that are still there, in order. */
export async function existingLayerPaths(path: string, layer: readonly string[]): Promise<string[]> {
  const present: string[] = [];
  for (const relative of layer) if (await fsLstat(join(path, relative)).catch(missing)) present.push(relative);
  return present;
}

/**
 * Remove the layer for a reinstall. Automatic cleanup can keep configured paths inside it.
 * Each directory above a layer path must be a real directory on the slot's device, so a
 * symbolic link planted where one stood can never aim the removal outside the slot. A layer path that holds files Git tracks,
 * as one can after a reset to a commit that commits into it, and a volume mounted at or below
 * a layer path, both refuse. A failed check removes nothing.
 */
export async function removeLayer(path: string, layer: readonly string[], fs: LeaseOutputFs & { keep?: readonly string[] } = {}): Promise<LeaseOutputResult> {
  const lstat = fs.lstat ?? fsLstat;
  let targets: string[];
  try {
    const device = await slotDevice(path, lstat, "removed");
    const candidates: string[] = [];
    paths: for (const relative of normalizeLayer(layer)) {
      const segments = relative.split("/");
      for (let depth = 1; depth < segments.length; depth++) {
        const parent = segments.slice(0, depth).join("/");
        const info = await lstat(join(path, parent)).catch(missing);
        if (!info) continue paths;
        if (info.isSymbolicLink() || !info.isDirectory() || info.dev !== device) {
          throw new LeaseOutputError("state", `${parent} holds a prepared layer path but is not a real directory in the slot; nothing was removed.`);
        }
      }
      const info = await lstat(join(path, relative)).catch(missing);
      if (!info) continue;
      if (info.dev !== device) throw new LeaseOutputError("state", `Another volume is mounted at ${relative}; nothing was removed.`);
      candidates.push(relative);
    }
    targets = fs.keep?.length ? await leaseOutputTargets(path, fs.keep, candidates, lstat) : candidates;
    await refuseTrackedLayer(path, targets);
    await refuseMountedTargets(path, targets, fs.mountPoints ?? systemMountPoints, "removed");
  } catch (error) {
    return failure(error, "The prepared layer could not be checked");
  }
  let deleted = 0;
  for (const target of targets) {
    try {
      await removeTree(join(path, target));
      deleted++;
    } catch (error) {
      return failure(error, `Prepared layer path ${target} could not be removed`);
    }
  }
  return { ok: true, deleted };
}

/** Refuse a layer path that holds any file the slot's current commit tracks. */
async function refuseTrackedLayer(root: string, targets: readonly string[]): Promise<void> {
  if (!targets.length) return;
  const result = await isolatedGit(["ls-files", "-z", "--", ...targets.map((target) => `:(literal)${target}`)], root);
  if (!answered(result) || result.stderr) {
    throw new Error(`git ls-files could not list the tracked files in the prepared layer: ${result.stderr.slice(0, 256)}`);
  }
  const tracked = result.stdout.split("\0").filter(Boolean);
  if (tracked.length) {
    throw new LeaseOutputError("state", `The prepared layer holds files Git tracks (${named(tracked)}); nothing was removed.`);
  }
}

const GLOB_SEGMENT = /[*?[{]/;

// One segment at a time, as the sweep matches them: a dot directory needs an explicit dot.
function matchesSegment(name: string, segment: string): boolean {
  return GLOB_SEGMENT.test(segment) ? matchesGlob(name, segment) : name === segment;
}

async function realDirectoryNames(absolute: string): Promise<string[]> {
  const info = await fsLstat(absolute).catch(missing);
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return [];
  return (await readdir(absolute)).filter((name) => !name.includes("�"));
}

/**
 * The untracked paths covered by saved Preserved dependency paths. A match inside a collapsed
 * entry keeps just the matched path. A match on a directory with tracked contents keeps the
 * untracked entries beneath it. Patterns are matched one segment at a time, reading
 * only the directories a pattern names, and never through a symbolic link.
 */
export async function matchPreservedPaths(path: string, globs: readonly string[], entries: readonly string[]): Promise<string[]> {
  const found = new Set<string>();
  for (const glob of globs) {
    const segments = glob.split("/").filter(Boolean);
    let current = [""];
    for (let index = 0; index < segments.length && current.length; index++) {
      const segment = segments[index]!;
      const last = index === segments.length - 1;
      const next: string[] = [];
      for (const directory of current) {
        const names = GLOB_SEGMENT.test(segment) ? await realDirectoryNames(join(path, directory)) : [segment];
        for (const name of names.sort()) {
          if (!matchesSegment(name, segment)) continue;
          const relative = directory ? `${directory}/${name}` : name;
          const info = await fsLstat(join(path, relative)).catch(missing);
          if (!info) continue;
          if (!last) {
            if (info.isDirectory()) next.push(relative);
          } else if (entries.some((entry) => within(relative, entry))) {
            found.add(relative);
          } else if (info.isDirectory()) {
            for (const entry of entries) if (within(entry, relative)) found.add(entry);
          }
        }
      }
      current = next;
    }
  }
  return [...found];
}

/**
 * The layer a lease records once its setup and claim succeed:
 * `(previous layer that still exists) ∪ (after − before) ∪ (paths matching saved Preserved
 * dependency paths)`, where `before` and `after` are the slot's ignored entries listed just
 * before and just after setup and the claim ran. A kept path, including a previous layer entry
 * or env copy, can make Git collapse its parent in both listings. Inspect the siblings to
 * record new setup or claim output without promoting the parent to a layer root.
 */
export async function nextPreparedLayer(path: string, input: {
  previous: readonly string[];
  before: readonly string[];
  after: readonly string[];
  preservePaths: readonly string[];
  keptBefore?: readonly string[];
  envCopies?: readonly string[];
}): Promise<string[]> {
  const before = new Set(input.before);
  const produced = input.after.filter((entry) => !before.has(entry));
  const previous = await existingLayerPaths(path, input.previous);
  const preserved = await matchPreservedPaths(path, input.preservePaths, input.after);
  const copies = input.envCopies ?? [];
  const keptBefore = [...previous, ...(input.keptBefore ?? []), ...copies];
  const collapsed = input.after.filter((entry) => before.has(entry) &&
    keptBefore.some((kept) => kept !== entry && within(kept, entry)));
  const producedBesideKept = collapsed.length
    ? await leaseOutputTargets(path, [...preserved, ...keptBefore], collapsed, fsLstat)
    : [];
  const copyPaths = new Set(copies);
  return normalizeLayer([...previous, ...preserved, ...produced, ...producedBesideKept]).filter((entry) => !copyPaths.has(entry));
}
