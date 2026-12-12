import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readlink, realpath, rename, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, matchesGlob, normalize, relative } from "node:path";
import { removeTree } from "../util/remove-tree.ts";
import { answered, isolatedGit } from "./orphaned-task-checkout.ts";
import { pathContains } from "./occupancy.ts";
import { STATE_DIR } from "../config.ts";
import { readFailureClass } from "../git/worktree-activity.ts";

const conventions: ReadonlyArray<[string, string[]]> = [
  ["package.json", ["node_modules"]], ["Package.swift", [".build"]],
  ["Cargo.toml", ["target"]], ["pyproject.toml", [".venv", "venv"]],
  ["requirements*.txt", [".venv", "venv"]], ["Gemfile", ["vendor/bundle"]],
  ["Podfile", ["Pods"]], ["Cartfile", ["Carthage"]], ["composer.json", ["vendor"]],
  ["mix.exs", ["deps", "_build"]], ["build.gradle*", [".gradle"]],
];

export class DependencyInventoryError extends Error {}

async function records(path: string, args: string[], git: typeof isolatedGit): Promise<string[]> {
  const result = await git(args, path);
  if (!answered(result) || result.stderr || result.stdout.includes("\uFFFD") ||
      (result.stdout && !result.stdout.endsWith("\0"))) {
    throw new Error(`Incomplete git ${args[0]} inventory: ${result.stderr.slice(0, 256)}`);
  }
  return result.stdout.split("\0").filter(Boolean);
}

function listUntracked(path: string, ignored: boolean, git: typeof isolatedGit, collapse = true) {
  return records(path, ["ls-files", "--others", ...(ignored ? ["--ignored"] : []), "--exclude-standard", ...(collapse ? ["--directory"] : []), "-z"], git);
}

/** Remember ignored paths before checkout installs the destination's ignore rules. */
export function outgoingIgnoredPaths(path: string) {
  return listUntracked(path, true, isolatedGit);
}

/** Either Git listing can collapse a parent that the other lists by child. */
export async function overlappingEntries(path: string, previous: readonly string[], current: readonly string[]) {
  const budget = createSweepBudget();
  const normalized = (names: readonly string[]) => new Set(names.map(name => name.replace(/\/$/, "")));
  const before = normalized(previous);
  const after = normalized(current);
  const overlap = new Set<string>();
  const collect = (entries: Set<string>, roots: Set<string>) => {
    for (const entry of entries) {
      for (let parent = entry; parent !== "."; parent = dirname(parent)) {
        budget();
        if (roots.has(parent)) { overlap.add(entry); break; }
      }
    }
  };
  collect(before, after);
  collect(after, before);
  const present: string[] = [];
  for (const entry of overlap) {
    // A former child of a now-collapsed directory may already have been moved.
    budget();
    if (after.has(entry)) { present.push(entry); continue; }
    const parent = dirname(join(path, entry));
    const physical = await realpath(parent).catch(missingPath);
    if (physical === null) continue;
    if (physical !== parent) throw new UnsafeEntry(entry, `Indirect parent of ${entry}`);
    if (await lstat(join(path, entry)).catch(missingPath)) present.push(entry);
  }
  return present;
}

async function dependencyTree(path: string, sha: string, git: typeof isolatedGit) {
  const roots = new Set<string>();
  const trackedLinks = new Map<string, string>();
  const directories = new Set<string>();
  const gitlinks = new Set<string>();
  const files = new Set<string>();
  const venvConfigs = new Map<string, string>();
  for (const record of await records(path, ["ls-tree", "-rtz", sha], git)) {
    const tab = record.indexOf("\t");
    const file = record.slice(tab + 1);
    if (record.startsWith("040000 tree ")) directories.add(file);
    if (record.startsWith("160000 commit ")) gitlinks.add(file);
    // Regular files and symlinks are both blobs. Match the tracked name without following it.
    if (!/^\d+ blob /.test(record)) continue;
    if (record.startsWith("120000 blob ")) trackedLinks.set(file, record.slice("120000 blob ".length, tab));
    else {
      files.add(file);
      if (basename(file) === "pyvenv.cfg") venvConfigs.set(file, record.slice(record.indexOf(" blob ") + " blob ".length, tab));
    }
    for (const [marker, names] of conventions) {
      const filename = basename(file);
      if (marker.includes("*") ? matchesGlob(filename, marker) : filename === marker) {
        for (const name of names) roots.add(join(dirname(file), name));
      }
    }
  }
  const targets = new Map<string, string>();
  async function committedTarget(oid: string) {
    const cached = targets.get(oid);
    if (cached !== undefined) return cached;
    const result = await git(["cat-file", "blob", oid], path);
    if (!answered(result) || result.stderr || !result.stdout || result.stdout.includes("\0") || result.stdout.includes("\uFFFD")) {
      throw new Error(`Incomplete Git dependency link blob: ${oid}`);
    }
    targets.set(oid, result.stdout);
    return result.stdout;
  }
  const sourceDirectories = new Map<string, boolean>();
  async function isSourceDirectory(entry: string) {
    if (entry === ".") return true; // ls-tree omits the checkout root itself.
    if (!directories.has(entry)) return false;
    const cached = sourceDirectories.get(entry);
    if (cached !== undefined) return cached;
    // An ignored install can itself contain a tracked link. Test the directory's
    // ignore rule independently of its index entries to distinguish it from source.
    const result = await git(["check-ignore", "--no-index", "-q", "--", entry + "/"], path);
    if (result.stderr || result.overflowed || result.outcomeUnknown || (result.code !== 0 && result.code !== 1)) {
      throw new Error(`Incomplete Git ignore check for dependency directory: ${entry}`);
    }
    const source = result.code === 1;
    sourceDirectories.set(entry, source);
    return source;
  }
  // Git trees are byte-sensitive. The slot filesystem decides whether two
  // spellings name the same entry. Fold only to find candidates, then confirm
  // identity without following the leaf (which may itself be a symlink).
  const fold = (entry: string) => entry.normalize("NFD").toUpperCase();
  let spellings: Map<string, string[]> | undefined;
  const aliases = new Map<string, string>();
  async function trackedName(entry: string): Promise<string | undefined> {
    if (files.has(entry) || trackedLinks.has(entry) || gitlinks.has(entry) || directories.has(entry)) return entry;
    const known = aliases.get(entry);
    if (known) return known;
    if (!spellings) {
      spellings = new Map();
      for (const collection of [files, trackedLinks.keys(), gitlinks, directories]) {
        for (const name of collection) {
          const key = fold(name);
          const group = spellings.get(key);
          if (group) group.push(name);
          else spellings.set(key, [name]);
        }
      }
    }
    const candidates = spellings.get(fold(entry));
    if (!candidates) return;
    const parent = await realpath(join(path, dirname(entry))).catch(missingPath);
    if (!parent || !pathContains(path, parent)) return;
    const local = await lstat(join(path, entry), { bigint: true }).catch(missingPath);
    if (!local) return;
    for (const candidate of candidates) {
      if (await realpath(join(path, dirname(candidate))).catch(missingPath) !== parent) continue;
      const item = await lstat(join(path, candidate), { bigint: true }).catch(missingPath);
      if (!item || item.dev !== local.dev || item.ino !== local.ino) continue;
      // Two distinctly named hard links do not overwrite one another.
      if (!item.isDirectory() && item.nlink > 1n && basename(candidate) !== basename(entry)) {
        const names = await readdir(parent);
        if (names.includes(basename(candidate)) && names.includes(basename(entry))) continue;
      }
      aliases.set(entry, candidate);
      return candidate;
    }
  }
  // A target leaf replaces any local entry at or below it. A target directory
  // can merge with a local directory, but replaces a local file or link.
  async function resetEntry(entry: string) {
    for (let part = entry; part !== "."; part = dirname(part)) {
      const name = await trackedName(part);
      if (!name) continue;
      if (!directories.has(name)) return part === entry ? "leaf" : "blocked";
      return part === entry ? "directory" : undefined;
    }
  }
  async function suppliesSource(entry: string) {
    if (entry === ".") return true;
    const name = await trackedName(entry);
    return !!name && (files.has(name) || await isSourceDirectory(name));
  }
  let childrenByDirectory: Map<string, string[]> | undefined;
  async function resetChildren(entry: string): Promise<readonly string[]> {
    const name = await trackedName(entry);
    if (!name || !directories.has(name)) return [];
    if (!childrenByDirectory) {
      childrenByDirectory = new Map();
      for (const child of [...files, ...trackedLinks.keys(), ...gitlinks, ...directories]) {
        const parent = dirname(child);
        const children = childrenByDirectory.get(parent) ?? [];
        children.push(basename(child));
        childrenByDirectory.set(parent, children);
      }
    }
    return childrenByDirectory.get(name) ?? [];
  }
  return { roots, trackedLinks, directories, files, venvConfigs, committedTarget, suppliesSource, resetEntry, resetChildren };
}

const evidenceName = ".ignored-evidence";
const ageLimit = 7 * 86_400_000;

/** Preserve everything Git marked ignored. Disposable worktrees have no next lease to keep warm. */
export async function preserveDisposableIgnored(
  checkout: string, entries: readonly string[], blocker: () => string | null,
): Promise<string | null> {
  try {
    const path = join(await realpath(dirname(checkout)), basename(checkout));
    if (await realpath(path) !== path || !(await lstat(path)).isDirectory()) {
      return "disposable checkout path changed before ignored files could be preserved";
    }
    const state = await realpath(STATE_DIR);
    const evidence = join(state, "worktree-ignored-evidence");
    const slot = join(evidence, basename(path));
    for (const dir of [evidence, slot]) {
      await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      if (await realpath(dir) !== dir || !(await lstat(dir)).isDirectory()) throw new Error("Indirect evidence directory");
    }
    const batch = join(slot, `${Date.now()}-${randomUUID()}`);
    await mkdir(batch, { mode: 0o700 });
    for (const entry of entries) {
      if (entry.includes("\uFFFD") || entry.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
        return "ignored checkout paths could not be verified";
      }
      const source = join(path, entry);
      const dest = join(batch, entry);
      await mkdir(dirname(dest), { recursive: true });
      if (await realpath(dirname(source)) !== dirname(source) || await realpath(dirname(dest)) !== dirname(dest)) {
        return "an ignored checkout path changed before it could be preserved";
      }
      const held = blocker();
      if (held) return held;
      await rename(source, dest);
    }
    return null;
  } catch (error) {
    // A partial sweep leaves the moved entries in evidence and everything else in the checkout.
    const reason = readFailureClass(error);
    return reason === "unknown" ? "ignored checkout files could not be preserved"
      : `ignored checkout files could not be preserved (${reason})`;
  }
}

export async function pruneIgnoredEvidence(pool: string): Promise<void> {
  const root = join(pool, evidenceName);
  const physical = await realpath(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!physical) return;
  if (physical !== root) throw new Error("Evidence directory is not physical");
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\d{13}-[\da-f-]{36}$/.test(entry.name)) continue;
    if (Number(entry.name.slice(0, 13)) < Date.now() - ageLimit) await removeTree(join(root, entry.name));
  }
}

// A positive finding participates in the per-pool breaker. Incomplete reads are observations.
class RetiredTrackedLink extends Error {}

class UnsafeEntry extends Error {
  constructor(readonly entry: string, message: string) { super(message); }
}

function missingPath(error: NodeJS.ErrnoException): null {
  if (error.code === "ENOENT") return null;
  throw error;
}

interface SweepRequest {
  path: string;
  pool: string;
  commonDirectory: string;
  sha: string;
  preservePaths: readonly string[];
  reportOnly: boolean;
  beforeReset: boolean;
  formerlyIgnored?: readonly string[];
  beforeMove: (displacesInstall: boolean) => Promise<string | null>;
  policyBlocker?: () => string | null;
  installedProof: string | null;
  log: (manifest: string) => void;
}

/** Charges one visit by default. `budget(0)` checks only the deadline, for work that costs no lookup. */
export type SweepBudget = (visits?: number) => void;

export function createSweepBudget(): SweepBudget {
  const deadline = Date.now() + 30_000;
  let visited = 0;
  return (visits = 1) => {
    visited += visits;
    if (visited > 250_000 || Date.now() > deadline) throw new Error("Ignored entry inventory exceeded its observation budget");
  };
}

interface MoveBatch {
  path: string;
  moved: Set<string>;
  budget: SweepBudget;
  containsAbsoluteLinks: boolean;
}

// A successful rename can make a previously valid link appear dangling. Replay its
// components in the original checkout namespace, switching to evidence only at a
// root this batch already moved. A missing or replaced hop anywhere else still fails.
async function verifyBatchLink(path: string, entry: string, batch: MoveBatch) {
  const dirs = [{ logical: ".", physical: path }];
  let parts = entry.split("/").reverse();
  let links = 0;
  while (parts.length) {
    batch.budget();
    const part = parts.pop()!;
    if (!part || part === ".") continue;
    if (part === "..") {
      if (dirs.length === 1) throw new UnsafeEntry(entry, `Symlink escapes checkout: ${entry}`);
      dirs.pop();
      continue;
    }
    const parent = dirs[dirs.length - 1]!;
    const logical = join(parent.logical, part);
    let physical = join(parent.physical, part);
    if (batch.moved.has(logical)) {
      if (await lstat(physical).catch(missingPath)) throw new Error(`Moved source reappeared: ${logical}`);
      physical = join(batch.path, logical);
    }
    if (await realpath(dirname(physical)) !== dirname(physical)) throw new UnsafeEntry(entry, `Changed parent of ${logical}`);
    const item = await lstat(physical);
    if (item.isSymbolicLink()) {
      if (++links > 40) throw new Error(`Cannot resolve sweep link: ${entry}`);
      let target = await readlink(physical);
      if (isAbsolute(target)) {
        if (target !== path && !target.startsWith(path + "/")) throw new UnsafeEntry(entry, `Symlink escapes checkout: ${entry}`);
        dirs.length = 1;
        target = target.slice(path.length);
      }
      parts = parts.concat(target.split("/").reverse());
    } else if (parts.length) {
      if (!item.isDirectory()) throw new Error(`Not a directory in sweep link: ${logical}`);
      dirs.push({ logical, physical });
    } else {
      return logical;
    }
  }
  return dirs[dirs.length - 1]!.logical;
}

// CPython 3.14 also installs the mathematical-pi alias beside python and python3.
const pythonInterpreter = /^(?:python(?:3(?:\.\d+)?t?)?|𝜋thon)$/u;
const maxVenvConfig = 16 * 1024;

function sweepInventory(path: string, { roots, trackedLinks, directories, files, venvConfigs, committedTarget, suppliesSource, resetEntry }: Awaited<ReturnType<typeof dependencyTree>>,
  preservePaths: readonly string[], device: number, budget: SweepBudget, outgoingTree?: () => ReturnType<typeof dependencyTree>, archive = false) {
  const ancestors = new Set<string>();
  for (const root of roots) {
    for (let dir = dirname(root); dir !== "."; dir = dirname(dir)) ancestors.add(dir);
  }
  // Match each segment as the former seed expander did. Dot directories need an explicit dot.
  const matchesSegment = (name: string, segment: string) =>
    /[*?[{]/.test(segment) ? matchesGlob(name, segment) : name === segment;
  const patterns = preservePaths.map((glob) => glob.split("/"));
  function matchRoots(parts: string[]) {
    const prefixes = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
    const declared = patterns.filter(pattern => pattern.every((seg, i) => i >= parts.length || matchesSegment(parts[i]!, seg)));
    const match = declared.find(pattern => pattern.length <= parts.length);
    return { prefixes, declared, declaredRoot: match && prefixes[match.length - 1],
      conventionalRoot: prefixes.find(prefix => roots.has(prefix)) };
  }
  const trackedLinkRoots = new Set<string>();
  const dependencyLinks: string[] = [];
  const linksBelow = new Map<string, string[]>();
  for (const link of trackedLinks.keys()) {
    const { declaredRoot, conventionalRoot } = matchRoots(link.split("/"));
    if (declaredRoot) trackedLinkRoots.add(declaredRoot);
    if (conventionalRoot) trackedLinkRoots.add(conventionalRoot);
    if (conventionalRoot || declaredRoot) dependencyLinks.push(link);
    for (let dir = dirname(link); dir !== "."; dir = dirname(dir)) {
      const links = linksBelow.get(dir);
      if (links) links.push(link);
      else linksBelow.set(dir, [link]);
    }
  }
  const keptRoots = new Set<string>();
  const retainedEntries = new Set<string>();
  // These aliases may temporarily lose their outgoing target between rename and
  // checkout. Only accept that gap when both the saved chain and the incoming
  // destination still agree with the observations made before the batch.
  const plannedAliases = new Map<string, { outgoing: string; incoming: string }>();
  let movedBatch: MoveBatch | undefined;
  const retiredLinks = new Map<string, string>();
  const incomingInstallHops = new Map<string, string>();
  const linkedRoots = new Set<string>();
  const linkDirectories = new Set<string>();
  function keepDirectory(dir: string) {
    for (; dir !== "." && !linkDirectories.has(dir); dir = dirname(dir)) linkDirectories.add(dir);
  }
  const selectedPaths = new Map<string, number>();
  const seen = new Map<string, { dev: number; ino: number; mtimeMs: number; ctimeMs: number }>();
  const children = async (entry: string) => {
    const names = await readdir(join(path, entry));
    if (names.some((name) => name.includes("\uFFFD"))) throw new Error("Directory contains an unrepresentable filename");
    return names;
  };
  // Record the subtree during inventory. At the rename boundary, walk it again
  // against the recorded identities, including the destinations of existing symlinks.
  async function inspectMoveTree(entry: string, recheck?: MoveBatch): Promise<number> {
    (recheck?.budget ?? budget)();
    const absolute = join(path, entry);
    const stat = await lstat(absolute);
    if (stat.dev !== device) throw new UnsafeEntry(entry, `Another volume is mounted at ${entry}`);
    if (stat.isSymbolicLink()) {
      const target = await realpath(absolute).catch(error => {
        if (recheck?.moved.size) return missingPath(error);
        throw error;
      });
      if (target === null && recheck) await verifyBatchLink(path, entry, recheck);
      else if (!target || !pathContains(path, target)) throw new UnsafeEntry(entry, `Symlink escapes checkout: ${entry}`);
      if (recheck) {
        const text = await readlink(absolute);
        if (isAbsolute(text)) recheck.containsAbsoluteLinks = true;
      }
    }
    const expected = recheck ? seen.get(entry) : stat;
    if (!expected || expected.dev !== stat.dev || expected.ino !== stat.ino) {
      throw new Error(`Sweep source changed: ${entry}`);
    }
    if (!recheck) seen.set(entry, stat);
    let bytes = stat.size;
    if (stat.isDirectory()) {
      bytes = 0;
      for (const name of await children(entry)) bytes += await inspectMoveTree(join(entry, name), recheck);
    }
    if (recheck) {
      const final = stat.isDirectory() ? await lstat(absolute) : stat;
      if (final.dev !== expected.dev || final.ino !== expected.ino ||
          final.mtimeMs !== expected.mtimeMs || final.ctimeMs !== expected.ctimeMs) {
        throw new Error(`Sweep source changed: ${entry}`);
      }
    }
    return bytes;
  }
  async function verifyTargetParent(entry: string) {
    // An install may create several missing directories. Verify the nearest
    // existing ancestor before looking up the next component in the live tree.
    for (let parent = dirname(join(path, entry)); parent !== path; parent = dirname(parent)) {
      budget();
      const physical = await realpath(parent).catch(missingPath);
      if (physical === parent) return;
      if (physical !== null || await lstat(parent).catch(missingPath)) {
        throw new UnsafeEntry(entry, `Indirect parent of incoming dependency: ${entry}`);
      }
    }
  }
  // Keep every hop needed to resolve a retained link. A path such as cache/../deps
  // needs cache to remain a directory, but its unrelated contents can still move.
  async function traceLink(entry: string, view: "installed" | "target" | "probe" | "uninstalled" | "retiring", depth = 0, hops = linkedRoots): Promise<string> {
    if (depth >= 40) throw new Error(`Cannot resolve dependency link: ${entry}`);
    const useTarget = view === "target" || view === "probe";
    const oid = useTarget ? trackedLinks.get(entry) : undefined;
    if ((archive || view === "probe") && !oid && outgoingTree && (await outgoingTree()).trackedLinks.has(entry)) {
      // The link exists on disk but reset removes or replaces it.
      throw new RetiredTrackedLink();
    }
    let target = oid ? await committedTarget(oid) : await readlink(join(path, entry));
    let dir = dirname(entry);
    if (isAbsolute(target)) {
      if (target !== path && !target.startsWith(path + "/")) throw new UnsafeEntry(entry, `Dependency link leaves checkout: ${entry}`);
      target = target.slice(path.length);
      dir = ".";
    }
    if (!oid && view !== "probe") {
      hops.add(entry);
      if (view !== "retiring") keepDirectory(dirname(entry));
    }
    for (const segment of target.split("/")) {
      budget();
      if (!segment || segment === ".") continue;
      if (segment === "..") {
        if (dir === ".") throw new UnsafeEntry(entry, `Dependency link leaves checkout: ${entry}`);
        dir = dirname(dir);
        continue;
      }
      if (segment.toLowerCase() === ".git") throw new UnsafeEntry(entry, `Dependency link uses Git metadata: ${entry}`);
      dir = join(dir, segment);
      // Reset can install an intermediate directory or link which has no
      // counterpart in the outgoing checkout. Resolve those hops from Git.
      if (useTarget && trackedLinks.has(dir)) {
        dir = await traceLink(dir, view, depth + 1, hops);
        continue;
      }
      if (useTarget && (directories.has(dir) || files.has(dir))) continue;
      if (useTarget) await verifyTargetParent(dir);
      const lookup = lstat(join(path, dir));
      const item = await (view === "installed" || view === "retiring" ? lookup : lookup.catch(missingPath));
      if (!item) continue;
      seen.set(dir, item);
      if (item.isSymbolicLink()) dir = await traceLink(dir, view, depth + 1, hops);
      else if (item.isDirectory() && view !== "retiring" && view !== "probe") keepDirectory(dir);
    }
    if (view === "target" && !oid) incomingInstallHops.set(entry, dir);
    return dir;
  }
  async function readLocalVenvConfig(config: string) {
    await verifyTargetParent(config);
    const absolute = join(path, config);
    const item = await lstat(absolute).catch(missingPath);
    if (!item?.isFile() || item.size > maxVenvConfig) return null;
    const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat();
      if (opened.ino !== item.ino || opened.dev !== item.dev || !opened.isFile()) return null;
      const buffer = Buffer.alloc(maxVenvConfig + 1);
      const { bytesRead } = await handle.read(buffer);
      if (bytesRead !== item.size) throw new Error(`Virtual environment configuration changed: ${config}`);
      seen.set(config, item);
      return buffer.toString("utf8", 0, bytesRead);
    } finally { await handle.close(); }
  }
  // Only interpreter entries directly in a preserved virtual environment's bin
  // directory may name a host executable. Inspect local aliases and configuration
  // as data. Never resolve, open, or traverse the configured host path.
  async function isHostInterpreter(entry: string, incoming: boolean) {
    const bin = dirname(entry);
    if (basename(bin) !== "bin" || !pythonInterpreter.test(basename(entry))) return false;
    const root = dirname(bin);
    const { declaredRoot } = matchRoots(root.split("/"));
    if (declaredRoot !== root && !(roots.has(root) && [".venv", "venv"].includes(basename(root)))) return false;
    const config = join(root, "pyvenv.cfg");
    if (incoming && trackedLinks.has(config)) return false;
    let link = entry;
    const visited = new Set<string>();
    while (!visited.has(link) && visited.size < 40) {
      budget();
      visited.add(link);
      const oid = incoming && trackedLinks.get(link);
      let target: string;
      if (oid) target = await committedTarget(oid);
      else {
        if (incoming && files.has(link)) return false;
        await verifyTargetParent(link);
        const absolute = join(path, link);
        const item = await lstat(absolute).catch(missingPath);
        if (!item?.isSymbolicLink()) return false;
        seen.set(link, item);
        target = await readlink(absolute);
      }
      if (pythonInterpreter.test(target)) {
        link = join(bin, target);
        continue;
      }
      if (!isAbsolute(target) || normalize(target) !== target || pathContains(path, target) ||
          !pythonInterpreter.test(basename(target))) return false;
      let contents: string;
      const configOid = incoming && venvConfigs.get(config);
      if (configOid) contents = await committedTarget(configOid);
      else {
        if (incoming && outgoingTree && (await outgoingTree()).files.has(config)) return false;
        const local = await readLocalVenvConfig(config);
        if (local === null) return false;
        contents = local;
      }
      if (contents.length > maxVenvConfig) return false;
      const home = /^home[ \t]*=[ \t]*(.+)$/m.exec(contents)?.[1]?.trim();
      const executable = /^executable[ \t]*=[ \t]*(.+)$/m.exec(contents)?.[1]?.trim();
      return dirname(target) === home || target === executable;
    }
    return false;
  }
  async function retainDependency(entry: string) {
    // Reset installs the tracked link from the incoming tree. Its outgoing target
    // can be retired debris even while the outgoing link still resolves.
    if (outgoingTree && trackedLinks.has(entry)) return;
    const absolute = join(path, entry);
    if (archive && (await lstat(absolute)).isSymbolicLink()) {
      // The install's own alias can survive while a tracked hop in the middle changes.
      await retainIncoming(entry);
      return;
    }
    if (await isHostInterpreter(entry, false)) return;
    const lookup = realpath(absolute);
    const planned = movedBatch && plannedAliases.get(entry);
    const physical = await (trackedLinks.has(entry) || planned ? lookup.catch(missingPath) : lookup);
    if (physical === null) {
      if (planned && movedBatch) {
        if (await verifyBatchLink(path, entry, movedBatch) !== planned.outgoing || await retainIncoming(entry) !== planned.incoming) {
          throw new Error(`Dependency changed after preserving its target: ${entry}`);
        }
        return;
      }
      // A fresh checkout can contain a tracked link before its install creates
      // the backing package. Check the path and existing hops for escapes.
      await traceLink(entry, "uninstalled");
      return;
    }
    if (!pathContains(path, physical)) throw new UnsafeEntry(entry, `Dependency root escapes checkout: ${entry}`);
    if (physical === absolute) {
      retainedEntries.add(entry);
      return;
    }
    seen.set(entry, await lstat(absolute));
    const backing = relative(path, physical) || ".";
    const supplied = await suppliesSource(backing);
    let retiring = false;
    if (outgoingTree) {
      const outgoing = await outgoingTree();
      // A link created by the install can outlive the tracked workspace it uses.
      // Archive it and let its other untracked hops be classified independently.
      if (!outgoing.trackedLinks.has(entry) && !outgoing.files.has(entry)) {
        const incoming = await resetEntry(backing);
        retiring = incoming === "blocked" || (incoming === "leaf" && (await lstat(physical)).isDirectory()) ||
          (!incoming && !supplied && await outgoing.suppliesSource(backing));
      }
    }
    const installedHops = new Set<string>();
    if (await traceLink(entry, retiring ? "retiring" : "installed", 0, installedHops) !== backing) {
      throw new Error(`Cannot confirm dependency link target: ${entry}`);
    }
    if (outgoingTree && installedHops.size > 1) {
      const outgoing = await outgoingTree();
      if (!outgoing.trackedLinks.has(entry) && !outgoing.files.has(entry) &&
          [...installedHops].some(hop => outgoing.trackedLinks.has(hop) &&
            outgoing.trackedLinks.get(hop) !== trackedLinks.get(hop))) {
        // Resolve the install alias through the incoming tracked hops. A changed
        // hop can point to a different package or bypass a deleted hop.
        try {
          const destination = await traceLink(entry, "probe");
          if (destination !== backing && await retainIncoming(entry) === destination) {
            plannedAliases.set(entry, { outgoing: backing, incoming: destination });
            return;
          }
        } catch (error) {
          if (!(error instanceof RetiredTrackedLink)) throw error;
          retiring = true;
        }
      }
    }
    if (retiring) {
      retiredLinks.set(entry, backing);
      return;
    }
    for (const hop of installedHops) linkedRoots.add(hop);
    // Tracked workspace sources keep their own cleanup policy.
    if (supplied) {
      if (outgoingTree && await resetEntry(backing) === "leaf") plannedAliases.set(entry, { outgoing: backing, incoming: backing });
      return;
    }
    linkedRoots.add(backing);
    retainedEntries.add(backing);
  }
  async function keepConventionalRoot(root: string) {
    const lookup = stat(join(path, root));
    const item = await (trackedLinks.has(root) ? lookup.catch(missingPath) : lookup);
    // A tracked dependency link can precede the package that the claim installs.
    return item === null || item.isDirectory();
  }
  async function retainIncoming(link: string) {
    budget();
    if (await isHostInterpreter(link, true)) return;
    if (archive) {
      // A tracked replacement can remove this installed link or its containing directory.
      if (!trackedLinks.has(link) && await resetEntry(link)) return;
    }
    const hops = archive ? new Set<string>() : linkedRoots;
    const backing = await traceLink(link, "target", 0, hops).catch(error => {
      if (error instanceof RetiredTrackedLink) return null;
      throw error;
    });
    if (backing === null) return;
    if (outgoingTree && await resetEntry(backing) === "blocked") {
      if (archive && !trackedLinks.has(link)) return;
      throw new UnsafeEntry(link, `Incoming dependency link ${link} needs ${backing} below a tracked replacement`);
    }
    const source = await suppliesSource(backing);
    if (archive) {
      // Only publish hops from a complete, surviving chain. A retired install alias
      // can still lead to ordinary local files that need an archive.
      if (!source && outgoingTree && !trackedLinks.has(link) && await (await outgoingTree()).suppliesSource(backing)) return;
      for (const hop of hops) linkedRoots.add(hop);
    }
    if (source) return backing;
    const { declaredRoot, conventionalRoot } = matchRoots(link.split("/"));
    if (!directories.has(backing)) {
      const item = await lstat(join(path, backing)).catch(missingPath);
      if (!item || (!declaredRoot && conventionalRoot === link && !item.isDirectory())) return;
    }
    linkedRoots.add(backing);
    keepDirectory(dirname(backing));
    retainedEntries.add(backing);
    return backing;
  }
  async function discoverInstalledLinks(emptyListing: boolean) {
    const inspected = new Set<string>();
    async function visitIncoming(link: string) {
      if (inspected.has(link)) return;
      inspected.add(link);
      await retainIncoming(link);
    }
    for (const link of dependencyLinks) await visitIncoming(link);
    // A root containing only tracked files may be absent from the ignored listing.
    // Observe its installed links before making the first move in this checkout.
    for (const root of trackedLinkRoots) {
      if (retainedEntries.has(root)) continue;
      budget();
      const item = await lstat(join(path, root)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
        return null;
      });
      if (!item) continue;
      if (item.isDirectory() || (item.isSymbolicLink() &&
          (emptyListing || matchRoots(root.split("/")).declaredRoot || await keepConventionalRoot(root)))) {
        await retainDependency(root);
      }
    }
    // The set is also the worklist: links can lead to another installed package
    // and packages can link back to one already visited.
    for (const entry of retainedEntries) {
      budget();
      for (const link of linksBelow.get(entry) ?? []) await visitIncoming(link);
      const absolute = join(path, entry);
      const item = await lstat(absolute).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" && directories.has(entry)) return null;
        throw error;
      });
      if (!item) continue; // A committed directory may first appear at reset.
      if (item.isSymbolicLink() || await realpath(absolute) !== absolute) throw new Error(`Dependency changed during observation: ${entry}`);
      if (!item.isDirectory()) continue;
      if (item.dev !== device) throw new UnsafeEntry(entry, `Another volume is mounted at ${entry}`);
      seen.set(entry, item);
      // Only links and directories need another lookup. An installed package's
      // regular files stay in place and are never resolved, so they cost no visit:
      // a large dependency tree is bounded by its directories and links, not its files.
      // Still apply the deadline once the read returns, which a large directory can cross.
      const listing = await readdir(absolute, { withFileTypes: true });
      budget(0);
      for (const child of listing) {
        if (child.name.includes("\uFFFD")) throw new Error("Directory contains an unrepresentable filename");
        const name = join(entry, child.name);
        if (child.isSymbolicLink()) {
          budget();
          await retainDependency(name);
        } else if (child.isDirectory()) retainedEntries.add(name);
      }
    }
  }
  async function classify(entry: string, keepLinkTargets: boolean): Promise<boolean> {
    budget();
    const parts = entry.split("/");
    if (parts.some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
      throw new Error("Unexpected path in ignored inventory");
    }
    const { prefixes, declared, declaredRoot, conventionalRoot } = matchRoots(parts);
    const absolute = join(path, entry);
    if (await realpath(dirname(absolute)) !== dirname(absolute)) throw new UnsafeEntry(entry, `Indirect parent of ${entry}`);
    if (keepLinkTargets && prefixes.some((prefix) => linkedRoots.has(prefix))) return true;
    if (declaredRoot || (conventionalRoot && await keepConventionalRoot(conventionalRoot))) {
      await retainDependency(entry);
      // Tracked children can keep Git from collapsing an entire dependency root.
      // Its other installed links can still depend on a directory slated for removal.
      const root = declaredRoot ?? conventionalRoot!;
      keptRoots.add(root);
      if (root !== entry) retainedEntries.add(root);
      return true;
    }
    const neededDirectory = keepLinkTargets && linkDirectories.has(entry);
    if ((declared.length || ancestors.has(entry) || neededDirectory) && (await lstat(absolute)).isDirectory()) {
      const names = await children(entry);
      let retainedChild = false;
      for (const name of names) {
        const child = join(entry, name);
        if (name.toLowerCase() === ".git") {
          // This child came from readdir inside an ignored directory. Preserve nested
          // Git metadata in one rename, subject to the usual volume and symlink checks.
          selectedPaths.set(child, 0);
        } else if (await classify(child, keepLinkTargets)) {
          retainedChild = true;
        }
      }
      if (retainedChild || neededDirectory) return true;
      // An unmatched deeper glob does not preserve an empty parent directory.
      // Each fully swept child has already collapsed its own descendants.
      for (const name of names) selectedPaths.delete(join(entry, name));
    }
    selectedPaths.set(entry, 0);
    return false;
  }
  // Git may collapse an entire ignored install to one directory. Descend only along
  // incoming tracked paths, stopping at the first entry that reset would replace.
  async function findResetCollisions(entry: string, collisions: Set<string>) {
    if (selectedPaths.has(entry)) return;
    budget();
    const incoming = await resetEntry(entry);
    if (!incoming) return;
    if (incoming === "directory") {
      const absolute = join(path, entry);
      if (await realpath(dirname(absolute)) !== dirname(absolute)) throw new UnsafeEntry(entry, `Indirect parent of ${entry}`);
      const item = await lstat(absolute);
      if (item.isDirectory()) {
        seen.set(entry, item);
        for (const name of await children(entry)) await findResetCollisions(join(entry, name), collisions);
        return;
      }
    }
    collisions.add(entry);
  }
  function outermost(listed: string[]) {
    const entries = new Set(listed.map((name) => name.replace(/\/$/, "")));
    // Git can report both a collapsed directory and the files inside it.
    return [...entries].filter(entry => {
      const parts = entry.split("/");
      return !parts.some((_, i) => i > 0 && entries.has(parts.slice(0, i).join("/")));
    });
  }
  async function inventory(listings: { ignored: string[]; ordinary: string[] }, select: "ignored" | "ordinary", measure = true, batch?: MoveBatch) {
    movedBatch = batch;
    let displacesInstall = false;
    keptRoots.clear();
    retainedEntries.clear();
    retiredLinks.clear();
    incomingInstallHops.clear();
    linkedRoots.clear();
    linkDirectories.clear();
    // A dependency directory can be ignored on one side of reset and ordinary
    // untracked content on the other. Discover links from both lists before
    // selecting paths, including links into the other list's collapsed directories.
    for (const entry of outermost(select === "ignored" ? listings.ordinary : listings.ignored)) await classify(entry, false);
    selectedPaths.clear();
    const topLevel = outermost(listings[select]);
    for (const entry of topLevel) await classify(entry, false);
    await discoverInstalledLinks(listings.ignored.length === 0 && listings.ordinary.length === 0);
    if (selectedPaths.size && (linkedRoots.size || linkDirectories.size)) {
      selectedPaths.clear();
      for (const entry of topLevel) await classify(entry, true);
    }
    for (const [link, outgoing] of retiredLinks) {
      const incoming = incomingInstallHops.get(link);
      if (incoming !== undefined) {
        // Reset can retarget a tracked hop later in the chain. Keep the install
        // link leading to it, or hold before touching its only backing workspace.
        if (incoming === outgoing) {
          throw new UnsafeEntry(link, `Incoming dependency link ${link} still needs retiring workspace ${outgoing}`);
        }
        continue;
      }
      let parent = dirname(link);
      while (parent !== "." && !selectedPaths.has(parent)) parent = dirname(parent);
      if (parent === ".") selectedPaths.set(link, 0);
      displacesInstall = true;
    }
    if (select === "ignored" && measure) {
      if (outgoingTree) {
        const collisions = new Set<string>();
        for (const entry of topLevel) await findResetCollisions(entry, collisions);
        // Ordinary untracked install files have the same exposure to forced
        // checkout. Ignore ordinary debris here: selective clean owns it.
        const protectedRoots = new Set([...keptRoots, ...linkedRoots]);
        const ordinary = new Set(outermost(listings.ordinary));
        const within = (entry: string, parents: Set<string>) => {
          for (let part = entry; part !== "."; part = dirname(part)) if (parents.has(part)) return true;
          return false;
        };
        const ordinaryInstalls = [...protectedRoots].filter(root => within(root, ordinary))
          .concat([...ordinary].filter(entry => within(entry, protectedRoots)));
        for (const entry of outermost(ordinaryInstalls)) await findResetCollisions(entry, collisions);
        if (collisions.size) {
          displacesInstall = true;
          // A directory replaced as a unit supersedes any previously selected children.
          for (const selected of selectedPaths.keys()) {
            for (let dir = dirname(selected); dir !== "."; dir = dirname(dir)) {
              if (collisions.has(dir)) { selectedPaths.delete(selected); break; }
            }
          }
          for (const entry of collisions) selectedPaths.set(entry, 0);
        }
      }
      for (const entry of selectedPaths.keys()) selectedPaths.set(entry, await inspectMoveTree(entry));
    }
    return displacesInstall;
  }
  return { selectedPaths, keptRoots, linkedRoots, seen, inventory, inspectMoveTree };
}

async function fingerprintRoots(path: string, preservePaths: readonly string[],
  { keptRoots, linkedRoots }: { keptRoots: Set<string>; linkedRoots: Set<string> }, budget: SweepBudget) {
  const hash = createHash("sha256").update(JSON.stringify([...new Set(preservePaths)].sort()));
  for (const entry of [...new Set([...keptRoots, ...linkedRoots])].sort()) {
    budget();
    const root = await lstat(join(path, entry), { bigint: true });
    hash.update(JSON.stringify([entry, String(root.dev), String(root.ino)]));
  }
  return hash.digest("hex");
}

async function invalidatesInstall(displaced: boolean, installedProof: string | null,
  path: string, preservePaths: readonly string[], scan: ReturnType<typeof sweepInventory>, budget: SweepBudget) {
  return displaced || !installedProof || installedProof !== await fingerprintRoots(path, preservePaths, scan, budget);
}

/** Verify that a completed install can survive cleanup. Only root identities are
 * fingerprinted: unrelated output created later does not invalidate a warm install. */
export async function installedRootFingerprint(path: string, sha: string, preservePaths: readonly string[]) {
  try {
    const tree = await dependencyTree(path, sha, isolatedGit);
    const listings = { ordinary: await listUntracked(path, false, isolatedGit), ignored: await listUntracked(path, true, isolatedGit) };
    const budget = createSweepBudget();
    const scan = sweepInventory(path, tree, preservePaths, (await lstat(path)).dev, budget);
    for (const selection of ["ignored", "ordinary"] as const) {
      if (!listings[selection].length) continue;
      await scan.inventory(listings, selection, false);
      if (scan.selectedPaths.size) return null;
    }
    return await fingerprintRoots(path, preservePaths, scan, budget);
  } catch {
    // Incomplete observations can never authorize a subsequent warm skip.
    return null;
  }
}

async function classifyOrdinaryPaths(path: string, sha: string, preservePaths: readonly string[], ordinary: string[], archive = false, installedProof?: string | null) {
  const ignored = await listUntracked(path, true, isolatedGit);
  const tree = await dependencyTree(path, sha, isolatedGit);
  let outgoing: ReturnType<typeof dependencyTree> | undefined;
  const outgoingTree = archive ? () => outgoing ??= dependencyTree(path, "HEAD", isolatedGit) : undefined;
  const budget = createSweepBudget();
  const scan = sweepInventory(path, tree, preservePaths, (await lstat(path)).dev, budget, outgoingTree, archive);
  const displacesInstall = await scan.inventory({ ordinary, ignored }, "ordinary");
  const cleanable = [...scan.selectedPaths.keys()];
  const invalidate = cleanable.length > 0 && installedProof !== undefined
    ? await invalidatesInstall(displacesInstall, installedProof, path, preservePaths, scan, budget)
    : displacesInstall;
  return { tree, cleanable, displacesInstall: invalidate };
}

/** Only omit paths the return target can keep through both hard reset and selective clean. */
export async function retainedArchiveDependencies(path: string, sha: string, preservePaths: readonly string[], ordinary: string[]) {
  const { tree, cleanable } = await classifyOrdinaryPaths(path, sha, preservePaths, ordinary, true);
  const removed = new Set(cleanable);
  const retained = new Set<string>();
  for (const entry of ordinary) {
    // A collapsed nested repository may contain both kept and cleanable children.
    // Only omit it if the entire directory survives.
    if (entry.endsWith("/") && cleanable.some(name => name.startsWith(entry))) continue;
    let part = entry.replace(/\/$/, "");
    if (await tree.resetEntry(part)) continue;
    while (part !== "." && !removed.has(part)) {
      part = dirname(part);
    }
    if (part === ".") retained.add(entry);
  }
  return retained;
}

/** Verify archive omissions against the pinned tree before checkout can overwrite them. */
export async function verifyArchiveOmissions(path: string, sha: string, omitted: readonly string[]) {
  const tree = await dependencyTree(path, sha, isolatedGit);
  for (const entry of omitted) {
    if (await tree.resetEntry(entry.replace(/\/$/, ""))) {
      throw new Error(`Reset would replace a dependency omitted from the archive: ${entry}`);
    }
  }
}

/** Return individual ordinary paths for scratch inspection, or collapsed paths for selective cleanup. */
export async function untrackedDependencyInventory(path: string, sha: string, preservePaths: readonly string[] | undefined, collapse = true, installedProof?: string | null) {
  try {
    const ordinary = await listUntracked(path, false, isolatedGit, collapse);
    // With the preview off, only the exact inventory verified at return can clear idle screening.
    if (!preservePaths || !ordinary.length) return { ordinary, cleanable: ordinary, displacesInstall: false };
    const { cleanable, displacesInstall } = await classifyOrdinaryPaths(path, sha, preservePaths, ordinary, false, installedProof);
    return { ordinary, cleanable, displacesInstall };
  } catch (error) {
    throw new DependencyInventoryError(error instanceof Error ? error.message : String(error), { cause: error });
  }
}

export async function sweepIgnored(request: SweepRequest, {
  git = isolatedGit, createBudget = createSweepBudget,
}: { git?: typeof isolatedGit; createBudget?: typeof createSweepBudget } = {}) {
  const { path, pool, sha, preservePaths, reportOnly } = request;
  try {
    if (await realpath(path) !== path || await realpath(pool) !== pool || !pathContains(pool, path) ||
        dirname(dirname(path)) !== pool || !/^\d+$/.test(basename(dirname(path)))) throw new Error("Unexpected physical slot path");
    const identity = await isolatedGit(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"], path);
    if (!answered(identity) || identity.stderr || identity.stdout !== path + "\n" + request.commonDirectory + "\n") {
      throw new Error("Git did not identify the expected slot and repository");
    }
    const slotStat = await lstat(path);
    const ignored = await listUntracked(path, true, git);
    const dependencies = await dependencyTree(path, sha, git);
    const untracked = await listUntracked(path, false, git);
    if (!ignored.length && !untracked.length && !dependencies.trackedLinks.size) return { ok: true } as const;
    const budget = createBudget();
    let outgoing: ReturnType<typeof dependencyTree> | undefined;
    const outgoingTree = request.beforeReset ? () => outgoing ??= dependencyTree(path, "HEAD", git) : undefined;
    const scan = sweepInventory(path, dependencies, preservePaths, slotStat.dev, budget, outgoingTree);
    const { selectedPaths: moves, seen, inventory, inspectMoveTree } = scan;
    const candidates = async (ignored: string[], ordinary: string[]) => {
      const former = request.formerlyIgnored;
      if (!former) return { ignored, ordinary };
      // This pass runs inside selective reset. Current ignored entries still
      // inform dependency discovery, but only former ignored output faces clean.
      return { ignored: await overlappingEntries(path, former, ordinary), ordinary: [...ignored, ...ordinary] };
    };
    const displacesInstall = await inventory(await candidates(ignored, untracked), "ignored");
    if (!moves.size) return { ok: true } as const;
    const candidateCount = moves.size;
    const sample: { path: string; bytes: number }[] = [];
    for (const [name, bytes] of moves) {
      sample.push({ path: name.slice(0, 64), bytes });
      if (sample.length === 5) break;
    }
    if (reportOnly) {
      request.log(JSON.stringify({ reportOnly, evidence: null, count: candidateCount, entries: sample }));
      return { ok: true, wouldSweep: true } as const;
    }
    const latest = await listUntracked(path, true, git);
    if (latest.length !== ignored.length || latest.some((entry, i) => entry !== ignored[i])) {
      throw new Error("Ignored inventory changed during observation");
    }
    const latestUntracked = await listUntracked(path, false, git);
    if (latestUntracked.length !== untracked.length || latestUntracked.some((entry, i) => entry !== untracked[i])) {
      throw new Error("Untracked inventory changed during observation");
    }
    for (const [entry, expected] of seen) {
      budget();
      const current = await lstat(join(path, entry));
      if (current.ino !== expected.ino || current.dev !== expected.dev ||
          current.mtimeMs !== expected.mtimeMs || current.ctimeMs !== expected.ctimeMs) {
        throw new Error(`Ignored entry changed during observation: ${entry}`);
      }
    }
    const installChanged = await invalidatesInstall(displacesInstall, request.installedProof, path, preservePaths, scan, budget);
    const blocker = await request.beforeMove(installChanged);
    if (blocker) return { ok: false, category: "capacity", reason: blocker } as const;
    const batch = join(pool, evidenceName, `${Date.now()}-${randomUUID()}`);
    await mkdir(dirname(batch), { recursive: true, mode: 0o700 });
    if (await realpath(dirname(batch)) !== dirname(batch)) throw new Error("Indirect evidence directory");
    await mkdir(batch, { mode: 0o700 });
    let preservedCount = 0;
    let complete = false;
    let containsAbsoluteLinks = false;
    try {
      const recheck: MoveBatch = { path: batch, moved: new Set<string>(), budget: createSweepBudget(), containsAbsoluteLinks: false };
      for (const entry of moves.keys()) {
        const source = join(path, entry);
        const dest = join(batch, entry);
        await mkdir(dirname(dest), { recursive: true });
        if (await realpath(dirname(source)) !== dirname(source) || await realpath(dirname(dest)) !== dirname(dest)) {
          throw new UnsafeEntry(entry, `Changed parent before moving ${entry}`);
        }
        recheck.containsAbsoluteLinks = false;
        await inspectMoveTree(entry, recheck);
        const policyBlocker = request.policyBlocker?.();
        if (policyBlocker) return { ok: false, category: "capacity", reason: policyBlocker } as const;
        try {
          await rename(source, dest);
        } catch (error) {
          throw new UnsafeEntry(entry, `Could not preserve ${entry}: ${String(error)}`);
        }
        containsAbsoluteLinks ||= recheck.containsAbsoluteLinks;
        recheck.moved.add(entry);
        preservedCount++;
      }
      moves.clear();
      seen.clear();
      await inventory(await candidates(await listUntracked(path, true, git), await listUntracked(path, false, git)), "ignored", true, recheck);
      if (moves.size) throw new Error("Ignored residue remained after sweep");
      complete = true;
    } finally {
      // Renames follow inventory order and stop at the first failure. Only the
      // successful prefix is in the batch, including when the final scan fails.
      request.log(JSON.stringify({ reportOnly, evidence: batch, status: complete ? "complete" : "incomplete",
        ...(containsAbsoluteLinks ? { absoluteLinkSource: path } : {}),
        candidateCount, count: preservedCount, entries: sample.slice(0, preservedCount) }));
    }
    return { ok: true } as const;
  } catch (error) {
    const reason = String(error);
    if (error instanceof UnsafeEntry) return { ok: false, category: "state", reason,
      fingerprint: "ignored-sweep:" + error.entry, summary: error.entry } as const;
    return { ok: false, category: "observation", reason } as const;
  }
}
