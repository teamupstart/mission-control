import { lstat as fsLstat, readdir } from "node:fs/promises";
import { join, matchesGlob } from "node:path";
import { removeTree } from "../util/remove-tree.ts";
import { answered, isolatedGit } from "./orphaned-task-checkout.ts";

/**
 * Lease-owned slot state (preview): what a native pool slot keeps between leases.
 *
 * A slot holds two kinds of ignored content. Its **prepared layer** is what the pool's setup
 * command and dependency claim produced, plus any saved Preserved dependency paths; it is
 * recorded by path and kept. Every other ignored entry is **lease output**: it belongs to the
 * lease that made it and is deleted, as whole entries, when that lease returns. Nothing here
 * walks a tree file by file: the only directories ever read are the ones on a layer path, so
 * the time a return takes does not grow with the size of what it keeps or deletes.
 */

const REASON_LIMIT = 512;
const LISTED_LIMIT = 5;

/** A test can stand in for `lstat`, as the one way to model another volume mounted in a slot. */
export interface LeaseOutputFs {
  lstat?: typeof fsLstat;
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
export async function listIgnoredTopLevel(path: string): Promise<string[]> {
  const result = await isolatedGit(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], path);
  if (!answered(result) || result.stderr || result.stdout.includes("�") ||
      (result.stdout && !result.stdout.endsWith("\0"))) {
    throw new Error(`git ls-files did not list the slot's ignored entries completely: ${result.stderr.slice(0, 256)}`);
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
  const device = (await lstat(root)).dev;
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

/**
 * Delete every ignored entry outside `layer`. A symbolic link is removed as a link and never
 * followed (`removeTree` runs `rm -rf`). Afterwards the slot is listed again, and any lease
 * output still there is an `observation` failure.
 */
export async function deleteLeaseOutput(path: string, layer: readonly string[], fs: LeaseOutputFs = {}): Promise<LeaseOutputResult> {
  const lstat = fs.lstat ?? fsLstat;
  const kept = normalizeLayer(layer);
  let targets: string[];
  try {
    targets = await leaseOutputTargets(path, kept, await listIgnoredTopLevel(path), lstat);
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
 * Remove every layer path, so a reinstall starts from nothing. Each directory above a layer
 * path must be a real directory on the slot's device, so a symbolic link planted where one
 * stood can never aim the removal outside the slot. A failed check removes nothing.
 */
export async function removeLayer(path: string, layer: readonly string[], fs: LeaseOutputFs = {}): Promise<LeaseOutputResult> {
  const lstat = fs.lstat ?? fsLstat;
  const targets: string[] = [];
  try {
    const device = (await lstat(path)).dev;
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
      targets.push(relative);
    }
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
 * The paths on disk that saved Preserved dependency paths name and that Git ignores: each one
 * is an ignored entry, or lies inside one, such as `.next/cache` inside an ignored `.next`.
 * Patterns are matched one segment at a time, reading only the directories a pattern names,
 * and never through a symbolic link.
 */
export async function matchPreservedPaths(path: string, globs: readonly string[], ignored: readonly string[]): Promise<string[]> {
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
          if (!info || (!last && (info.isSymbolicLink() || !info.isDirectory()))) continue;
          next.push(relative);
        }
      }
      current = next;
    }
    for (const relative of current) if (ignored.some((entry) => within(relative, entry))) found.add(relative);
  }
  return [...found];
}

/**
 * The layer a lease records once its setup and claim succeed:
 * `(previous layer that still exists) ∪ (after − before) ∪ (paths matching saved Preserved
 * dependency paths)`, where `before` and `after` are the slot's ignored entries listed just
 * before and just after setup and the claim ran. Anything placed in the slot before `before`
 * was listed, such as copied env files, can therefore never enter the layer.
 */
export async function nextPreparedLayer(path: string, input: {
  previous: readonly string[];
  before: readonly string[];
  after: readonly string[];
  preservePaths: readonly string[];
}): Promise<string[]> {
  const before = new Set(input.before);
  const produced = input.after.filter((entry) => !before.has(entry));
  return normalizeLayer([
    ...await existingLayerPaths(path, input.previous),
    ...produced,
    ...await matchPreservedPaths(path, input.preservePaths, input.after),
  ]);
}
