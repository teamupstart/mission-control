import { StorageLedger } from "./storage-ledger.ts";
import { completedReconcile, unfinishedReconcile, type LedgerStore, type ReconcileResult, type UnitChanges } from "./storage-ledger-store.ts";
import { storageUnitKey } from "./storage-unit-key.ts";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { lstat, opendir, readdir, statfs } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import {
  STORAGE_CATEGORIES,
  STORAGE_USAGE_POOL_LIMIT,
  type StorageReconcile,
  type StorageCategoryId,
  type StorageUsage,
  type StorageVolume,
} from "@shared/storage-health.ts";
import { run, type RunResult } from "./util/exec.ts";

/**
 * Measuring walks every file in the state directory, which on a machine with large native
 * pools is millions of files and minutes of disk reads. It runs in a `du` child, so the walk
 * never touches the daemon's event loop or libuv's file threads, and it is stopped after this
 * long rather than left running. The walk runs at background priority, which yields the disk to
 * everything else: on a loaded machine one that took 2.6 minutes at normal priority took 10.3,
 * so the bound is generous, and still well inside the six hours between scheduled walks.
 */
const MEASURE_TIMEOUT_MS = 60 * 60 * 1_000;

/** A depth-3 listing of a large state directory runs to tens of thousands of lines. */
const MEASURE_MAX_BUFFER = 64 * 1024 * 1024;

/** Directories are listed three levels down: `worktree-pools/<pool>/<slot>` is the deepest wanted. */
const MEASURE_DEPTH = 3;

const POOLS_ROOT = "worktree-pools";
const UNRECORDED_WALK_START = ".storage-walk-start";

/**
 * Directories whose contents can change while a walk is still running elsewhere, re-summed the
 * moment it finishes. A backup capture that lands after `du` has passed `backups/database` but
 * before the walk ends would otherwise be missing from the measurement, while the kept-copies
 * baseline Storage takes at that moment includes it, and the backups figure and the limit warning
 * would stay low until the next walk. Re-summed synchronously, in the same step that publishes the
 * measurement, the directory and the baseline describe the same instant.
 */
const SETTLED_AT_FINISH = ["backups/database"];

/**
 * Free space moves with every write on the machine. A reading is replaced only once it has
 * moved this far, so a quiet machine does not publish a new aggregate to every open window each
 * minute. A reading on the other side of a threshold (`volumeThresholds`, the free-space floor)
 * is always taken at once, however small the move, so the floor is judged on every check.
 */
const VOLUME_STEP_BYTES = 64 * 1024 * 1024;

export interface StorageMeasurement {
  /** Absent on measurements restored from before directory provenance was recorded. */
  resolvedRoot?: string;
  /** Slots whose du total could include blocks still linked elsewhere. */
  uncertainSlots?: string[];
  measuredAt: number;
  durationMs: number;
  totalBytes: number;
  categories: Array<{ id: StorageCategoryId; bytes: number }>;
  /** Largest first, every pool. */
  pools: Array<{ name: string; bytes: number }>;
  /**
   * `worktree-pools/<pool>/<ordinal>` relative path to its size: the directory that holds one
   * slot's checkout (`<ordinal>/<repository>`), and everything else that slot keeps. Daemon-only.
   */
  slotBytes: Map<string, number>;
  /** The walk could not read everything, so some sizes may be low. */
  partial: string | null;
}

interface ClosingInventory {
  files: Map<string, number>;
  fileInodes: Map<string, string>;
  rootChangedAt: bigint;
  operandChangedAt: Map<string, bigint>;
  externalLinks: Map<string, string>;
  directories: ReadonlyMap<string, string>;
}

export interface DiskUsageListing {
  /** The directory passed to du, kept for root file accounting on this listing. */
  resolvedRoot?: string;
  traversal?: "plain" | "root-files-first";
  /** Slot charges accounted for entirely by exclusive blocks at walk completion. */
  exclusiveSlots?: ReadonlySet<string>;
  /** Root blocks witnessed separately from directories by explicit du operands, including the root inode. */
  measuredRootFiles?: ReadonlyMap<string, number>;
  unreadable?: Set<string>;
  /** Path relative to the root (`""` for the root itself) to bytes. */
  directories: Map<string, number>;
  partial: string | null;
}

type AggregateAttribution = {kind: "unverified-total"} | {kind: "total-only"; fallback: Omit<StorageMeasurement, "measuredAt" | "durationMs">; refresh?: boolean} | {kind: "incomplete"; directory: string};
type RootAttribution = AccountedListing | AggregateAttribution;

/** A directory listing alone is insufficient to attribute shared blocks to units. */
export type WalkListing = AccountedListing | (DiskUsageListing & (
  AggregateAttribution | {kind: "pending"; resolve(closing: ClosingInventory): RootAttribution}
));

interface CompletedWalkListing {
  listing: WalkListing;
  measurement: StorageMeasurement;
}

export interface StorageUsageDeps {
  store?: LedgerStore;
  /** True only on the daemon launch that created the database. */
  newStateDatabase?: boolean;
  ledgerEnabled?: boolean;
  rootFiles?: (root: string) => Promise<Map<string, number>>;
  /** The state directory. */
  root: string;
  /** Lists directory sizes to `MEASURE_DEPTH` beneath `root`. Defaults to `du`. */
  listDirectories?: (root: string) => Promise<WalkListing>;
  /**
   * The allocated bytes beneath one directory right now, or null when it cannot be read. Used for
   * `SETTLED_AT_FINISH`. Defaults to a synchronous `lstat` sum that follows no symlink.
   */
  directoryBytes?: (path: string, requireUnambiguous?: boolean) => number | null;
  /** Allocated bytes of one top-level file, or null when it cannot be read. */
  fileBytes?: (path: string) => number | null;
  volume?: (root: string) => Promise<Omit<StorageVolume, "checkedAt">>;
  /** Whether a measured slot directory still holds anything. */
  slotPresent?: (path: string) => boolean;
  /**
   * Free-space levels a reading must never be held across: the free-space floor. A reading on
   * the other side of one replaces the held one at once, whatever the 64 MiB step says.
   */
  volumeThresholds?: () => number[];
  now?: () => number;
  /** Called whenever the measurement, its state or the volume moved. */
  onChange: () => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Parse `du -k` output into sizes relative to `root`. Lines it cannot read are skipped. */
export function parseDiskUsage(stdout: string, root: string): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const line of stdout.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const kib = Number(line.slice(0, tab).trim());
    const path = line.slice(tab + 1);
    if (!Number.isFinite(kib) || kib < 0 || !isAbsolute(path)) continue;
    const rel = relative(root, path);
    if (rel.startsWith("..") || isAbsolute(rel)) continue;
    sizes.set(rel.split(sep).join("/"), kib * 1024);
  }
  return sizes;
}

/**
 * The state directory as `du` must be given it. `du` does not follow a symlink named on its
 * command line, so a `MISSION_HOME` that is a link would measure the link and nothing in it. The
 * root is resolved first, and every path `du` prints is read back against that same resolved
 * root. Symlinks inside the directory are still not followed.
 */
function walkRoot(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
}

/** macOS's QoS launcher and Linux's I/O scheduler class tool, where each platform ships them. */
const TASKPOLICY = "/usr/sbin/taskpolicy";
const IONICE = "/usr/bin/ionice";

/**
 * The walk's command line, at the lowest priority the platform offers. A walk is millions of
 * metadata reads. At normal priority it saturates the disk for minutes and starves everything
 * else on the machine, the daemon's own synchronous SQLite reads included, so it is clamped to
 * background: on macOS the `background` QoS clamp, which throttles its disk I/O and keeps it
 * off the performance cores; on Linux the idle I/O class, which is served only when no other
 * process wants the disk. Where neither launcher exists the walk runs as plain `du`.
 */
export function throttledDuCommand(
  platform: NodeJS.Platform,
  root: string | readonly string[],
  launcherPresent: (path: string) => boolean = existsSync,
): { bin: string; args: string[] } {
  const operands = typeof root === "string" ? [root] : root;
  const depth = typeof root === "string" ? MEASURE_DEPTH : MEASURE_DEPTH - 1;
  const du = ["du", "-k", "-x", ...(typeof root === "string" ? [] : ["-c"]), "-d", String(depth), ...operands];
  if (platform === "darwin" && launcherPresent(TASKPOLICY)) {
    return { bin: TASKPOLICY, args: ["-c", "background", ...du] };
  }
  if (platform === "linux" && launcherPresent(IONICE)) {
    return { bin: IONICE, args: ["-c", "3", ...du] };
  }
  return { bin: du[0]!, args: du.slice(1) };
}

/** Root files and directory lines are comparable only under the same classification. */
function rootRemainder(listing: DiskUsageListing) {
  let walkedRootBytes = listing.directories.get("") ?? 0;
  for (const [name, bytes] of listing.directories) {
    if (name && !name.includes("/")) walkedRootBytes -= bytes;
  }
  return walkedRootBytes;
}

export function totalOnly(listing: DiskUsageListing, refresh = false) {
  // Plain du identifies directory lines. Explicit operands may be files or
  // directories, so only their grand total can survive uncertain attribution.
  const fallback = listing.traversal === "root-files-first" || listing.measuredRootFiles
    ? {...listing, directories: new Map([["", listing.directories.get("")!]])} : listing;
  return {kind: "total-only", fallback: withSlotEvidence(measuredSizes(fallback), listing), refresh} as const;
}

export function accountRoot(listing: DiskUsageListing, rootFiles: ReadonlyMap<string, number>) {
  const walkedRootBytes = rootRemainder(listing);
  let closingRootBytes = 0;
  for (const [name, bytes] of rootFiles) {
    if (!name || !listing.directories.has(name)) closingRootBytes += bytes;
  }
  let comparison: "units" | "root-group" = "units";
  if (listing.measuredRootFiles) {
    let operandBytes = 0;
    for (const [name, bytes] of listing.measuredRootFiles) {
      operandBytes += bytes;
      if (rootFiles.get(name) !== bytes) comparison = "root-group";
    }
    if (operandBytes !== walkedRootBytes) return totalOnly(listing);
    if (walkedRootBytes !== closingRootBytes) comparison = "root-group";
  } else if (walkedRootBytes !== closingRootBytes) {
    return totalOnly(listing);
  }
  return {...listing, kind: "adoptable", comparison, rootFiles, walkedRootBytes} as const;
}

export type AccountedListing = Extract<ReturnType<typeof accountRoot>, {kind: "adoptable"}>;

function classifyDirectories(
  listing: DiskUsageListing, opening: ClosingInventory, closing: ClosingInventory,
): RootAttribution {
  const lines = listing.directories;
  for (const name of closing.directories.keys()) {
    if (listing.traversal === "root-files-first" && !opening.directories.has(name) && !opening.files.has(name)) return {kind: "incomplete", directory: name};
  }
  // A rename away and back leaves the endpoint inode unchanged, but changes
  // both the operand ctime and its parent's ctime.
  const possiblyReplaced = (name: string) => opening.rootChangedAt !== closing.rootChangedAt &&
    opening.operandChangedAt.get(name) !== closing.operandChangedAt.get(name);
  for (const [name, inode] of opening.directories) {
    if (closing.directories.get(name) !== inode || possiblyReplaced(name)) return {kind: "unverified-total"};
  }
  if (listing.traversal !== "root-files-first") {
    if (opening.externalLinks.size || closing.externalLinks.size) {
      const stableLinks = !listing.partial && opening.externalLinks.size === closing.externalLinks.size &&
        [...opening.externalLinks].every(([name, inode]) => closing.externalLinks.get(name) === inode);
      return totalOnly(listing, stableLinks);
    }
    if (opening.files.size !== closing.files.size) return totalOnly(listing);
    let shrank = false;
    let unchangedFileTouched = false;
    let openingBytes = 0;
    let closingBytes = 0;
    for (const [name, bytes] of opening.files) {
      const after = closing.files.get(name);
      if (after === undefined || closing.fileInodes.get(name) !== opening.fileInodes.get(name)) return totalOnly(listing);
      if (after < bytes) shrank = true;
      if (after === bytes && opening.operandChangedAt.get(name) !== closing.operandChangedAt.get(name)) unchangedFileTouched = true;
      closingBytes += after;
      openingBytes += bytes;
    }
    if (shrank) {
      // A transient hard link changes the source inode's ctime even if the
      // closing inventory sees the original link count and allocated bytes.
      return totalOnly(listing, !listing.partial && !unchangedFileTouched && rootRemainder(listing) === closingBytes);
    }
    // Plain du covered the whole tree. If only allocations grew, and its root
    // remainder includes their opening blocks, the walked total can be refreshed.
    if (closingBytes > openingBytes) {
      const walked = rootRemainder(listing);
      return totalOnly(listing, !listing.partial && walked >= openingBytes && walked <= closingBytes);
    }
    return accountRoot(listing, closing.files);
  }
  const directories = new Map(lines);
  const measuredRootFiles = new Map([["", opening.files.get("")!]]);
  let ambiguousDirectory = false;
  const walkedParents = new Set<string>();
  for (const name of lines.keys()) {
    const slash = name.indexOf("/");
    if (slash >= 0) walkedParents.add(name.slice(0, slash));
  }
  for (const [name, inode] of opening.fileInodes) {
    if (!lines.has(name)) continue;
    if (closing.directories.has(name)) {
      // du prints an explicit operand for either type. A descendant line
      // proves it visited the replacement as a directory.
      if (!walkedParents.has(name)) ambiguousDirectory = true;
    } else {
      if (closing.fileInodes.get(name) !== inode || possiblyReplaced(name)) return {kind: "unverified-total"};
      measuredRootFiles.set(name, lines.get(name)!);
      directories.delete(name);
    }
  }
  // Any additional closing root file may already have been charged inside a directory.
  for (const [name, bytes] of closing.files) {
    if (name && bytes && !lines.has(name)) return {kind: "unverified-total"};
  }
  for (const [name, inode] of closing.externalLinks) {
    if (opening.fileInodes.get(name) !== inode || !lines.has(name)) return {kind: "unverified-total"};
  }
  return ambiguousDirectory ? totalOnly(listing) : accountRoot({...listing, directories, measuredRootFiles}, closing.files);
}

/** du deduplicates links across subtrees but its directory totals do not identify shared inodes.
 * Certify small slots from shallow metadata only. Larger or unreadable checkouts wait for du. */
async function exclusiveSlotCharges(root: string, directories: Map<string, number>, device: bigint) {
  const exclusive = new Set<string>();
  let remaining = 256;
  async function exclusiveBytes(path: string, depth: number): Promise<number | null> {
    if (remaining-- <= 0) return null;
    const stat = await lstat(path, {bigint: true});
    if (stat.dev !== device) return null;
    let bytes = Number(stat.blocks * 512n);
    if (!stat.isDirectory()) return depth < 2 && stat.nlink === 1n ? bytes : null;
    if (depth === 0) return null;
    for await (const entry of await opendir(path)) {
      const child = await exclusiveBytes(join(path, entry.name), depth - 1);
      if (child === null) return null;
      bytes += child;
    }
    return bytes;
  }
  for (const [key, bytes] of directories) {
    if (remaining <= 0) break;
    if (!/^worktree-pools\/[^/]+\/[^/]+$/.test(key)) continue;
    // Read the ordinal and its checkout's immediate entries only. Compare to
    // the actual du line so a partial or changed allocation cannot qualify.
    try {
      if (await exclusiveBytes(join(root, key), 2) === bytes) exclusive.add(key);
    } catch { /* A missing or unreadable slot has no proof of exclusivity. */ }
  }
  return exclusive;
}

async function duListing(resolved: string, ledgerEnabled: boolean): Promise<WalkListing> {
  const inventory = await rootInventory(resolved).catch(error => {
    if (ledgerEnabled) throw error;
    return null; // A failed comparison inventory must still allow the ordinary walk.
  });
  // When a root file also has a name elsewhere, give its blocks to the root
  // file first. One du process then deduplicates the same inode in all subtrees.
  let operands: string | string[] = resolved;
  if (ledgerEnabled && inventory?.externalLinks.size) {
    operands = [...inventory.files.keys()].filter(Boolean).map(name => join(resolved, name));
    for (const name of inventory.directories.keys()) operands.push(join(resolved, name));
  }
  const command = throttledDuCommand(process.platform, operands);
  const result: RunResult = await run(
    command.bin,
    command.args,
    { timeoutMs: MEASURE_TIMEOUT_MS, maxBuffer: MEASURE_MAX_BUFFER },
  );
  if (result.outcomeUnknown) {
    throw new Error(`Measuring took longer than ${MEASURE_TIMEOUT_MS / 60_000} minutes and was stopped.`);
  }
  if (result.overflowed) throw new Error("The state directory listing was too large to read.");
  const directories = parseDiskUsage(result.stdout, resolved);
  const rootFilesFirst = Array.isArray(operands);
  if (rootFilesFirst && inventory && directories.size > 0) {
    // Use du's grand total; individual KiB lines can be rounded separately.
    const grandTotal = /(?:^|\n)(\d+)\t[^/\n]+\n?$/.exec(result.stdout);
    if (!grandTotal) throw new Error("du returned no total for the state directory entries.");
    const total = Number(grandTotal[1]) * 1024 + inventory.files.get("")!;
    directories.set("", total);
  }
  if (!directories.has("")) {
    throw new Error(result.stderr.trim().split("\n")[0] || "du returned no total for the state directory.");
  }
  const listing: DiskUsageListing = {
    resolvedRoot: resolved,
    directories,
    exclusiveSlots: inventory && result.code === 0 ? await exclusiveSlotCharges(resolved, directories, inventory.device) : undefined,
    traversal: rootFilesFirst ? "root-files-first" : "plain",
    unreadable: new Set(result.stderr.split("\n").flatMap(line => {
      const start = line.indexOf(resolved);
      const end = line.lastIndexOf(": ");
      if (start < 0 || end <= start) return [];
      const key = storageUnitKey([resolved], line.slice(start, end).replace(/[’'"]$/, ""));
      return key === null ? [] : [key];
    })),
    // `du` exits 1 when it could not read some entries but still prints what it could.
    partial: result.code === 0 ? null : "Some files could not be read, so sizes may be low.",
  };
  if (!inventory) return {...listing, kind: "unverified-total"};
  return {...listing, kind: "pending", resolve: closing => classifyDirectories(listing, inventory, closing)};
}

const databaseFiles = new Set<string>(STORAGE_CATEGORIES.find(category => category.id === "database")!.roots);

async function rootInventory(root: string) {
  const rootStat = await lstat(root, { bigint: true });
  const files = new Map<string, number>([["", Number(rootStat.blocks * 512n)]]);
  const directories = new Map<string, string>();
  const fileInodes = new Map<string, string>();
  const operandChangedAt = new Map<string, bigint>();
  const links = new Map<string, {name: string; remaining: bigint}>();
  const entries = await readdir(root);
  // Give the live database its blocks even if a differently named alias sorts first.
  entries.sort((a, b) => Number(databaseFiles.has(b)) - Number(databaseFiles.has(a))
    || a.localeCompare(b));
  for (const name of entries) {
    try {
      const stat = await lstat(join(root, name), { bigint: true });
      const inode = `${stat.dev}:${stat.ino}`;
      operandChangedAt.set(name, stat.ctimeNs);
      if (stat.isDirectory()) {
        // An explicit mount operand would defeat du -x at the home boundary.
        if (stat.dev === rootStat.dev) directories.set(name, inode);
        continue;
      }
      let bytes = Number(stat.blocks * 512n);
      fileInodes.set(name, inode);
      if (stat.nlink > 1n) {
        const group = links.get(inode);
        if (group) {
          bytes = 0;
          group.remaining--;
        } else {
          links.set(inode, {name, remaining: stat.nlink - 1n});
        }
      }
      files.set(name, bytes);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const externalLinks = new Map<string, string>();
  for (const [inode, {name, remaining}] of links) {
    if (remaining > 0n) externalLinks.set(name, inode);
  }
  return { device: rootStat.dev, files, directories, fileInodes, operandChangedAt, rootChangedAt: rootStat.ctimeNs, externalLinks };
}

function allocatedBytes(path: string): number | null {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() ? null : stat.blocks * 512;
  } catch {
    return null;
  }
}

/** A slot's directory is gone once it is missing or empty: removal can leave the empty ordinal. */
function slotDirectoryPresent(path: string): boolean {
  try {
    return readdirSync(path).length > 0;
  } catch {
    return false;
  }
}

/** Allocated bytes beneath `path`, counted as `du` counts them: every file once, no link followed. */
function allocatedTreeBytes(path: string, requireUnambiguous = false): number | null {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return 0;
    if (!stat.isDirectory()) return requireUnambiguous && stat.nlink > 1 ? null : stat.blocks * 512;
    let total = stat.blocks * 512;
    for (const entry of readdirSync(path)) {
      const bytes = allocatedTreeBytes(join(path, entry), requireUnambiguous);
      if (bytes === null && requireUnambiguous) return null;
      total += bytes ?? 0;
    }
    return total;
  } catch {
    return null;
  }
}

export type SettledAllocation = {walkedBytes: number; closingBytes: number};

/**
 * Replace each settled directory's size in a finished listing with what it holds now, moving its
 * ancestors (the root included) by the same difference so everything still adds up.
 */
export function settleListing(
  listing: DiskUsageListing,
  root: string,
  directoryBytes: (path: string, requireUnambiguous?: boolean) => number | null,
  forAdoption = false,
) {
  const directories = new Map(listing.directories);
  const allocations = new Map<string, SettledAllocation>();
  for (const rel of SETTLED_AT_FINISH) {
    // Absent from the listing: the folder did not exist when du passed its parent (the first
    // capture creates it), so it held nothing the walk counted. A folder still missing now
    // (`null`) is skipped.
    const listed = directories.get(rel) ?? 0;
    const path = join(root, rel);
    const closing = directoryBytes(path, forAdoption);
    if (closing !== null) allocations.set(rel, {walkedBytes: listed, closingBytes: closing});
    // An ambiguous hard link cannot update a unit. A plain scan still supplies
    // the ordinary backup reading for the walk-only view on deactivation.
    const now = closing ?? (forAdoption && listing.traversal !== "root-files-first" ? directoryBytes(path) : null);
    if (now === null || now === listed) continue;
    const delta = now - listed;
    directories.set(rel, now);
    const parts = rel.split("/");
    for (let depth = parts.length - 1; depth >= 0; depth -= 1) {
      const ancestor = parts.slice(0, depth).join("/");
      const size = directories.get(ancestor);
      if (size !== undefined) directories.set(ancestor, Math.max(0, size + delta));
    }
  }
  return { ...listing, directories, allocations };
}

async function volumeOf(root: string): Promise<Omit<StorageVolume, "checkedAt">> {
  const stats = await statfs(root);
  return {
    totalBytes: Math.max(0, Math.round(stats.blocks * stats.bsize)),
    freeBytes: Math.max(0, Math.round(stats.bavail * stats.bsize)),
  };
}

/**
 * Turn one directory listing into category sizes. Each category owns its roots; whatever no
 * category names, including top-level files such as logs, lands in `other`, so the categories
 * add up to the measured total.
 */
export function measurementFrom(input: {
  root: string;
  listing: DiskUsageListing;
  fileBytes: (path: string) => number | null;
  measuredAt: number;
  durationMs: number;
}): StorageMeasurement {
  return {...measuredSizes(input.listing, entry => input.fileBytes(join(input.root, entry))),
    measuredAt: input.measuredAt, durationMs: input.durationMs};
}

function measuredSizes(listing: DiskUsageListing, rootFileBytes?: (entry: string) => number | null) {
  const total = listing.directories.get("") ?? 0;
  const categories: Array<{ id: StorageCategoryId; bytes: number }> = [];
  let claimed = 0;
  for (const category of STORAGE_CATEGORIES) {
    if (category.id === "other") continue;
    let bytes = 0;
    for (const entry of category.roots) {
      const listed = listing.directories.get(entry);
      bytes += listed ?? (entry.includes("/") ? 0 : rootFileBytes?.(entry) ?? 0);
    }
    claimed += bytes;
    categories.push({ id: category.id, bytes });
  }
  categories.push({ id: "other", bytes: Math.max(0, total - claimed) });

  const pools: Array<{ name: string; bytes: number }> = [];
  const slotBytes = new Map<string, number>();
  for (const [path, bytes] of listing.directories) {
    const parts = path.split("/");
    if (parts[0] !== POOLS_ROOT) continue;
    if (parts.length === 2) pools.push({ name: parts[1]!, bytes });
    else if (parts.length === 3) slotBytes.set(path, bytes);
  }
  pools.sort((left, right) => right.bytes - left.bytes || left.name.localeCompare(right.name));
  return {
    totalBytes: total,
    categories,
    pools,
    slotBytes,
    partial: listing.partial,
  };
}

function withSlotEvidence<T extends {slotBytes: Map<string, number>}>(measurement: T, listing: DiskUsageListing) {
  const uncertainSlots = [...measurement.slotBytes.keys()].filter(key => !listing.exclusiveSlots?.has(key));
  return {...measurement, uncertainSlots};
}

/** Apply a known deletion to the retained walk-only view as well as the live ledger. */
function withoutSlots(measurement: StorageMeasurement, removed: readonly string[]): StorageMeasurement {
  if (!removed.length) return measurement;
  const slotBytes = new Map(measurement.slotBytes);
  const byPool = new Map<string, number>();
  let freed = 0;
  for (const key of removed) {
    const bytes = slotBytes.get(key);
    if (bytes === undefined || measurement.uncertainSlots?.includes(key)) continue;
    slotBytes.delete(key);
    freed += bytes;
    const pool = key.split("/")[1]!;
    byPool.set(pool, (byPool.get(pool) ?? 0) + bytes);
  }
  if (slotBytes.size === measurement.slotBytes.size) return measurement;
  return {
    ...measurement,
    slotBytes,
    totalBytes: Math.max(0, measurement.totalBytes - freed),
    categories: measurement.categories.map(category => category.id === "pools"
      ? { ...category, bytes: Math.max(0, category.bytes - freed) } : category),
    pools: measurement.pools.map(pool => ({ ...pool, bytes: Math.max(0, pool.bytes - (byPool.get(pool.name) ?? 0)) }))
      .sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name)),
  };
}

/**
 * The state directory's measured size and its volume's free space, behind Settings > Storage.
 *
 * A measurement is one background `du` walk, single-flight, on a schedule and on request; the
 * last one stays shown, with when it finished, until the next replaces it. The volume is a
 * `statfs` call, cheap enough to repeat every minute, which is what lets a low-space warning
 * arrive while it can still help.
 */
export class StorageUsageMonitor {
  private last: StorageMeasurement | null = null;
  private running: Promise<void> | null = null;
  private error: string | null = null;
  private volumeReading: StorageVolume | null = null;
  private lastMeasureStartedAt: number | null = null;
  private observedWalk = false;
  private readonly inheritedBaseline: number | null;
  private stopped = false;
  private readonly listDirectories: (root: string) => Promise<WalkListing>;
  private readonly directoryBytes: (path: string, requireUnambiguous?: boolean) => number | null;
  private readonly fileBytes: (path: string) => number | null;
  private readonly readVolume: (root: string) => Promise<Omit<StorageVolume, "checkedAt">>;
  private readonly slotPresent: (path: string) => boolean;
  private readonly now: () => number;

  private ledger: StorageLedger | null = null;
  private pendingUnitWrite: (UnitChanges & {updatedAt: number | null; resolvedRoot?: string}) | null = null;
  private pendingRetainedWrite: {measurement: StorageMeasurement; updatedAt: number; error: string | null} | null = null;
  private pendingScheduleDeletion = false;
  private restored = false;
  private hasWalkBaseline = false;
  private showingRetainedWalk = false;
  private updatedAt: number | null = null;
  private record: StorageReconcile | null = null;
  private readonly pendingSlotRemovals = new Map<string, Map<string, number>>();
  private pendingListing: CompletedWalkListing | null = null;
  private walkMeasurement: StorageMeasurement | null = null;
  private inactiveMeasurement: StorageMeasurement | null = null;
  private reschedule?: (reset: boolean, rejectedStart?: boolean) => void;
  private nextDueAt: number | null = null;
  private interval = 6 * 3600_000;

  constructor(private readonly deps: StorageUsageDeps) {
    this.listDirectories = deps.listDirectories ?? (root => duListing(walkRoot(root), this.ledger !== null));
    this.directoryBytes = deps.directoryBytes ?? allocatedTreeBytes;
    this.fileBytes = deps.fileBytes ?? allocatedBytes;
    this.readVolume = deps.volume ?? volumeOf;
    this.slotPresent = deps.slotPresent ?? slotDirectoryPresent;
    this.now = deps.now ?? Date.now;
    try { this.inheritedBaseline = deps.store?.scheduleBaseline("previous") ?? null; }
    catch (error) {
      this.inheritedBaseline = null;
      console.warn("[mission-control] could not read inherited storage schedule", error);
    }
    if (deps.ledgerEnabled) this.restore();
    // A walk-only launch cannot publish a baseline until it stops accepting walks.
    // The ownership lock already advanced the generation, even with SQLite read-only.
  }

  // A walk-only start can be newer than SQLite when its history insert failed.
  private rememberWalkStart(startedAt: number | undefined) {
    if (startedAt !== undefined && (this.lastMeasureStartedAt === null || startedAt > this.lastMeasureStartedAt)) {
      this.lastMeasureStartedAt = startedAt;
    }
  }

  /** SQLite itself may be read-only. Save only the clock before launching a walk without a history row. */
  private saveUnrecordedStart(startedAt: number) {
    const path = join(this.root, UNRECORDED_WALK_START);
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, String(startedAt), {flag: "wx", mode: 0o600, flush: true});
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, {force: true});
    }
  }

  private restoreUnrecordedStart() {
    const path = join(this.root, UNRECORDED_WALK_START);
    try {
      const stat = lstatSync(path, {throwIfNoEntry: false});
      if (!stat) return;
      if (!stat.isFile() || stat.size > 16) throw new Error("invalid timestamp file");
      const value = readFileSync(path, "utf8");
      const start = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(start)) throw new Error("invalid timestamp");
      this.rememberWalkStart(start);
    } catch (error) {
      console.warn(`[mission-control] could not restore storage walk start: ${errorMessage(error)}`);
    }
  }

  private restore() {
    const entries = this.deps.store?.readUnits() ?? [];
    this.record = this.deps.store?.latestReconcile() ?? null;
    const adopted = this.deps.store?.lastAdoption() ?? null;
    this.ledger = new StorageLedger(entries, adopted?.resolvedRoot);
    const unitUpdate = this.deps.store?.lastUnitUpdate() ?? null;
    const retained = this.pendingRetainedWrite ?? this.deps.store?.readRetainedWalk();
    this.hasWalkBaseline = Boolean(adopted || retained || this.record?.detail.adoptionError);
    this.showingRetainedWalk = Boolean(retained);
    this.restored = Boolean(entries.length || retained || adopted || unitUpdate != null);
    this.restoreUnrecordedStart();
    this.rememberWalkStart(this.record?.startedAt);
    this.rememberWalkStart(adopted?.startedAt);
    if (retained) {
      this.last = retained.measurement;
      this.updatedAt = retained.updatedAt;
      this.rememberWalkStart(this.last.measuredAt - this.last.durationMs);
    } else if (this.restored) {
      this.updatedAt = entries.reduce((at, e) => Math.max(at, e.measuredAt), Math.max(unitUpdate ?? 0, adopted?.finishedAt ?? 0));
      this.last = this.ledger.fold(adopted?.finishedAt ?? this.updatedAt,
        adopted ? adopted.finishedAt - adopted.startedAt : 0, adopted?.partial);
    } else {
      this.last = null;
      this.updatedAt = null;
    }
  }

  private displayRetainedWalk(measurement: StorageMeasurement, updatedAt: number) {
    this.last = measurement;
    this.updatedAt = updatedAt;
    this.hasWalkBaseline = true;
    this.showingRetainedWalk = true;
    this.rememberWalkStart(measurement.measuredAt - measurement.durationMs);
  }

  private retainWalk(measurement: StorageMeasurement, updatedAt: number) {
    this.displayRetainedWalk(measurement, updatedAt);
    this.pendingRetainedWrite = {measurement, updatedAt, error: this.pendingRetainedWrite?.error ?? null};
    try {
      this.flushRetainedWalk();
      return true;
    } catch (error) {
      console.warn(`[mission-control] ${errorMessage(error)}`);
      return false;
    }
  }

  private flushRetainedWalk() {
    const pending = this.pendingRetainedWrite;
    if (!pending) return;
    try {
      this.deps.store?.saveRetainedWalk(pending.measurement, pending.updatedAt);
    } catch (error) {
      pending.error = `Could not save the retained storage measurement: ${errorMessage(error)}`;
      this.error = pending.error;
      throw new Error(pending.error, {cause: error});
    }
    this.pendingRetainedWrite = null;
    if (pending.error && this.error === pending.error) {
      this.error = null;
      this.changed();
    }
  }

  private recordDuration() {
    return this.record?.finishedAt == null ? null : this.record.finishedAt - this.record.startedAt;
  }

  private async rootFileInventory(root = walkRoot(this.root)) {
    if (this.deps.rootFiles) return {
      files: await this.deps.rootFiles(root), externalLinks: new Map<string, string>(),
      fileInodes: new Map<string, string>(), operandChangedAt: new Map<string, bigint>(), rootChangedAt: 0n, directories: new Map<string, string>(),
    };
    return rootInventory(root);
  }

  private async resolveAttribution(listing: WalkListing) {
    if (listing.kind !== "pending") return listing;
    return listing.resolve(await this.rootFileInventory(listing.resolvedRoot));
  }

  private savedBaseline() {
    try {
      const retained = this.deps.store?.readRetainedWalk();
      if (retained) return {units: null, retainedBytes: retained.measurement.totalBytes};
      const saved = this.deps.store?.readUnits();
      return saved?.length ? {units: new StorageLedger(saved, this.deps.store?.lastAdoption()?.resolvedRoot), retainedBytes: null} : null;
    } catch (error) {
      console.warn("[mission-control] storage walk comparison failed", error);
      return null;
    }
  }

  setLedgerEnabled(enabled: boolean) {
    if (this.stopped) return;
    if (enabled === Boolean(this.ledger)) {
      if (!enabled) this.finishDeactivation();
      return;
    }
    let importing: Promise<void> | undefined;
    if (enabled) {
      this.restore();
      // Resume any unsaved slot removals. Clearing the old scheduling row is
      // only needed while walk-only mode can accept a walk without a history row.
      this.pendingScheduleDeletion = false;
      if (this.pendingUnitWrite) {
        const pending = this.pendingUnitWrite;
        if (pending.resolvedRoot) this.rememberRemovedSlots(pending.resolvedRoot, pending.removedKeys, pending.updatedAt!);
        this.pendingUnitWrite = null;
      }
      if (this.observedWalk && this.lastMeasureStartedAt !== null) {
        try { this.deps.store?.setScheduleBaseline(this.lastMeasureStartedAt); }
        catch (error) { console.warn("[mission-control] could not save storage schedule", error); }
      }
      const ledger = this.ledger!;
      this.inactiveMeasurement = null;
      const unitRemovals = this.pendingSlotRemovals.get(ledger.resolvedRoot ?? "");
      if (unitRemovals) for (const [key, at] of unitRemovals) ledger.removeExclusiveSlot(key, at);
      if (this.last) {
        const adjusted = this.applyPendingSlotRemovals(this.last, this.updatedAt ?? this.last.measuredAt);
        if (adjusted.measurement !== this.last) {
          this.restored = false;
          this.updatedAt = adjusted.updatedAt;
          if (this.showingRetainedWalk) this.retainWalk(adjusted.measurement, adjusted.updatedAt);
          else this.last = ledger.fold(this.last.measuredAt, this.last.durationMs, this.last.partial);
        }
      }
      if (unitRemovals?.size) {
        try { this.flush(); }
        catch (error) { console.warn("[mission-control] storage ledger flush failed", error); }
      }
      if (this.pendingListing) {
        importing = this.importCompletedWalk(ledger, this.pendingListing)
          .catch(error => console.warn("[mission-control] storage ledger initialization failed", error))
          .finally(() => this.changed());
      } else if (!this.running) {
        this.pendingSlotRemovals.clear();
      }
    } else {
      this.inactiveMeasurement = this.last;
      const changes = this.ledger!.changedSince();
      if (changes.changed.length || changes.removedKeys.length) this.pendingUnitWrite = {...changes, updatedAt: this.updatedAt, resolvedRoot: this.ledger!.resolvedRoot};
      this.pendingScheduleDeletion = true;
      this.ledger = null;
      this.showingRetainedWalk = false;
      this.last = this.walkMeasurement;
      this.restored = false;
      try {
        this.finishDeactivation();
      } finally {
        this.reschedule?.(true);
        this.changed();
      }
      return;
    }
    this.reschedule?.(true);
    this.changed();
    return importing;
  }

  private async importCompletedWalk(ledger: StorageLedger, pending: CompletedWalkListing) {
    let attribution: RootAttribution | undefined;
    try {
      attribution = await this.resolveAttribution(pending.listing);
    } catch (error) {
      // A failed second inventory cannot invalidate a total verified at walk completion.
      console.warn("[mission-control] storage ledger initialization failed", error);
    }
    if (this.ledger !== ledger || this.pendingListing !== pending || this.running) return;
    const verified = pending.measurement;
    const sameWalk = this.last?.measuredAt === verified.measuredAt && this.last.resolvedRoot === verified.resolvedRoot;
    const {measurement, updatedAt} = this.applyPendingSlotRemovals(verified,
      sameWalk ? Math.max(this.updatedAt ?? 0, verified.measuredAt) : verified.measuredAt);
    this.restored = false;
    const retained = this.retainWalk(measurement, updatedAt);
    if (attribution?.kind !== "adoptable") return;

    const imported = ledger.copy();
    const startedAt = measurement.measuredAt - measurement.durationMs;
    imported.adopt({...attribution, resolvedRoot: measurement.resolvedRoot}, startedAt, measurement.measuredAt);
    const folded = imported.fold(measurement.measuredAt, measurement.durationMs, measurement.partial);
    // Later root-file observations may only seed units if they reproduce the displayed walk.
    if (folded.totalBytes !== measurement.totalBytes ||
        folded.categories.some((category, i) => category.bytes !== measurement.categories[i]?.bytes) ||
        folded.slotBytes.size !== measurement.slotBytes.size ||
        [...folded.slotBytes].some(([key, bytes]) => measurement.slotBytes.get(key) !== bytes)) return;
    this.deps.store?.importRetainedWalk(imported.changedSince(), {
      startedAt, finishedAt: measurement.measuredAt, partial: measurement.partial, resolvedRoot: measurement.resolvedRoot,
    }, updatedAt);
    this.pendingRetainedWrite = null;
    if (!retained) this.error = null;
    imported.markSaved();
    this.ledger = imported;
    this.last = folded;
    this.showingRetainedWalk = false;
    this.reschedule?.(false);
    this.pendingListing = null;
    this.pendingSlotRemovals.clear();
  }

  listReconciles() { return this.deps.store?.listReconciles(200) ?? []; }

  private finishDeactivation() {
    try {
      this.flush();
    } finally {
      if (this.pendingScheduleDeletion) {
        this.deps.store?.setScheduleBaseline(null);
        this.pendingScheduleDeletion = false;
      }
    }
  }

  private flush() {
    try {
      if (this.ledger && this.deps.store) {
        const {changed, removedKeys} = this.ledger.changedSince();
        this.deps.store.writeUnits(changed, removedKeys, this.updatedAt);
        this.ledger.markSaved();
      } else if (this.pendingUnitWrite) {
        const {changed, removedKeys, updatedAt} = this.pendingUnitWrite;
        this.deps.store?.writeUnits(changed, removedKeys, updatedAt);
        this.pendingUnitWrite = null;
      }
    } finally {
      this.flushRetainedWalk();
    }
  }

  get root(): string {
    return this.deps.root;
  }

  /** The last measurement, including the per-slot sizes only the daemon reads. */
  measurement(): StorageMeasurement | null {
    return this.last;
  }

  /**
   * One native slot's measured size, from its recorded checkout path, or null when the last
   * measurement did not reach it. The recorded path and the measured root may be spelled
   * differently (a symlinked home, such as macOS's `/var` and `/private/var`), so a path that is
   * not beneath the root as spelled is tried again through `realpath`.
   */
  slotBytes(path: string): number | null {
    const sizes = this.last?.slotBytes;
    if (!sizes) return null;
    const roots = this.last?.resolvedRoot ? [this.root, this.last.resolvedRoot] : [this.root];
    const direct = storageUnitKey(roots, path);
    if (direct !== null && sizes.has(direct)) return sizes.get(direct)!;
    try {
      const key = storageUnitKey(roots, realpathSync(path));
      return key === null ? null : sizes.get(key) ?? null;
    } catch {
      return null;
    }
  }

  usage(): StorageUsage {
    const last = this.last;
    return {
      root: this.deps.root,
      updatedAt: this.ledger ? this.updatedAt : undefined,
      nextDueAt: this.ledger ? this.nextDueAt : undefined,
      tracking: { mode: this.ledger ? "ledger" : "walk-only", restored: this.restored, watcher: "off", pendingUnits: 0, unconfirmedUnits: 0 },
      reconcile: this.record && {
        startedAt: this.record.startedAt, finishedAt: this.record.finishedAt, durationMs: this.recordDuration(),
        outcome: this.record.outcome, trigger: this.record.trigger,
        driftBytes: this.ledger ? this.record.driftBytes : null,
        absDriftBytes: this.ledger ? this.record.absDriftBytes : null, nextDueAt: this.ledger ? this.nextDueAt : null,
      },
      measuredAt: last?.measuredAt ?? null,
      durationMs: last?.durationMs ?? null,
      measuring: this.running !== null,
      startedAt: this.lastMeasureStartedAt,
      error: this.error ?? last?.partial ?? null,
      totalBytes: last?.totalBytes ?? null,
      categories: last?.categories ?? [],
      pools: last?.pools.slice(0, STORAGE_USAGE_POOL_LIMIT) ?? [],
    };
  }

  volume(): StorageVolume | null {
    return this.volumeReading;
  }

  // Ledger adoption requires a durable history row. In walk-only mode the log
  // still records the walk if SQLite cannot accept its diagnostic history.
  private writeWalkHistory<T>(write: () => T) {
    try {
      return write();
    } catch (error) {
      if (this.ledger) throw error;
      console.warn(`[mission-control] storage walk history write failed: ${errorMessage(error)}`);
    }
  }

  private finishWalkHistory(id: number | undefined, row: StorageReconcile, result?: ReconcileResult) {
    if (id !== undefined) {
      const committed = this.writeWalkHistory(() => this.deps.store!.finishReconcile(id, row, result));
      if (committed) return committed;
    }
    return completedReconcile(row, result);
  }

  /** Start a measurement, or join the one already running. Never rejects. */
  measure(trigger: StorageReconcile["trigger"] = "manual"): Promise<void> {
    if (this.running) return this.running;
    if (this.stopped) return Promise.resolve();
    const started = this.now();
    const previouslyRemoved = new Map([...this.pendingSlotRemovals].map(([root, keys]) => [root, new Map(keys)]));
    this.running = (async () => {
      const start = {startedAt: started, trigger, nextIntervalMs: this.interval};
      let row = unfinishedReconcile(start);
      let attemptId: number | undefined;
      let completionPending = false;
      let launched = false;
      let result: ReconcileResult | undefined;
      console.info(`[mission-control] storage walk started trigger=${trigger} started_at=${started}`);
      this.ledger?.beginWalk();
      try {
        const store = this.deps.store;
        if (store) {
          attemptId = this.writeWalkHistory(() => store.appendReconcile(start, this.ledger !== null));
          if (attemptId === undefined) this.writeWalkHistory(() => this.saveUnrecordedStart(started));
        }
        completionPending = attemptId !== undefined || !store;
        this.lastMeasureStartedAt = started;
        this.observedWalk = true;
        launched = true;
        this.record = { ...row };
        const listing = await this.listDirectories(this.deps.root);
        const walkFinished = this.now();
        row.walkedBytes = listing.directories.get("") ?? 0;
        const saved = this.ledger ? undefined : this.savedBaseline();
        let attribution: RootAttribution | undefined;
        let inventoryError: string | undefined;
        if (this.ledger || this.deps.store) {
          try {
            attribution = await this.resolveAttribution(listing);
          } catch (error) {
            if (this.ledger) inventoryError = errorMessage(error);
            else console.warn("[mission-control] storage walk comparison failed", error);
          }
        }
        const finished = this.ledger ? this.now() : walkFinished;
        const duration = Math.max(0, finished - started);
        // Decide against the live flag after async I/O. Only publish staged units
        // once both the history update and the adoption have committed.
        const baseline = this.ledger
          ? {units: this.ledger.copy(), retainedBytes: this.showingRetainedWalk ? this.last?.totalBytes : null}
          : (saved === undefined ? this.savedBaseline() : saved);
        const candidate = baseline?.units;
        const canPersist = !this.deps.store || attemptId !== undefined;
        const accounted = attribution?.kind === "adoptable" ? attribution : null;
        const adoption = this.ledger && canPersist && accounted ? candidate : null;
        const root = listing.resolvedRoot ?? walkRoot(this.root);
        const rootFilesFirst = listing.traversal === "root-files-first";
        const settled = !inventoryError && (adoption || !rootFilesFirst)
          ? settleListing(accounted ?? listing, root, this.directoryBytes, Boolean(adoption)) : null;
        row.finishedAt = finished;
        row.ledgerBytes = baseline?.retainedBytes ?? (candidate && !candidate.entries().next().done ? candidate.fold().totalBytes : null);
        if (candidate && accounted) {
          // Keep history relative to du, but settle backup allocation alongside the live copy list.
          const { driftBytes, absDriftBytes, ...detail } = candidate.adopt({...accounted, resolvedRoot: root}, started, finished, adoption ? settled?.allocations : undefined);
          row.detail = { ...row.detail, ...detail };
          if (baseline.retainedBytes == null && row.ledgerBytes != null) {
            row.driftBytes = driftBytes;
            row.absDriftBytes = absDriftBytes;
          } else {
            row.detail.byCategory = {};
            row.detail.topUnits = [];
          }
        }
        // Without comparable unit sizes, report the observable change in the total.
        if (row.driftBytes == null && row.ledgerBytes != null) {
          row.driftBytes = row.walkedBytes - row.ledgerBytes;
          row.absDriftBytes = Math.abs(row.driftBytes);
        }
        if (attribution?.kind === "incomplete") throw new Error(`The walk did not include the directory ${attribution.directory}.`);
        if (inventoryError !== undefined) throw new Error(inventoryError);
        const measurement = rootFilesFirst && (!this.ledger || !accounted) ? null : measurementFrom({
          root, listing: settled ?? accounted ?? listing, fileBytes: this.fileBytes, measuredAt: finished, durationMs: duration,
        });
        const ambiguousLedgerWalk = this.ledger &&
          (attribution?.kind === "total-only" || attribution?.kind === "unverified-total") ? attribution : null;
        // One eligibility decision for immediate retention and later activation.
        const fallback = attribution?.kind === "total-only" && (row.ledgerBytes === null || attribution.refresh)
          ? attribution.fallback : null;
        // Stage slot changes so the retained SQLite snapshot and live view use
        // the same removals. A newer walk may find a reallocated slot.
        const remeasured: string[] = [];
        const removed: string[] = [];
        for (const [key, at] of this.pendingSlotRemovals.get(root) ?? []) {
          if ((!ambiguousLedgerWalk || !rootFilesFirst) && previouslyRemoved.get(root)?.get(key) === at && (!listing.partial || listing.directories.has(key))) {
            remeasured.push(key);
          } else removed.push(key);
        }
        const observed = measurement && withoutSlots({...measurement, resolvedRoot: root}, removed);
        const retainDisplayed = accounted || (fallback && !this.ledger);
        const retainable = retainDisplayed && measurement ? withSlotEvidence({...measurement, resolvedRoot: root}, listing)
          : fallback ? {...fallback, resolvedRoot: root, measuredAt: walkFinished, durationMs: Math.max(0, walkFinished - started)} : null;
        if (adoption) {
          result = {kind: "adopt", ...adoption.changedSince(), resolvedRoot: root, partial: listing.partial};
        } else if (this.ledger && retainable) {
          result = {kind: "retain", measurement: withoutSlots(retainable, removed)};
        }
        row.outcome = listing.partial ? "partial" : "complete";
        row = this.finishWalkHistory(attemptId, row, result);
        completionPending = false;
        this.record = row;
        // A committed adoption or retained result supersedes any older pending snapshot.
        if (result && attemptId !== undefined) this.pendingRetainedWrite = null;
        this.error = this.pendingRetainedWrite?.error ?? null;
        if (result?.kind === "retain") {
          const retained = result.measurement;
          if (attemptId !== undefined) this.displayRetainedWalk(retained, retained.measuredAt);
          else this.retainWalk(retained, retained.measuredAt);
          this.restored = false;
        }
        if (observed && (!ambiguousLedgerWalk || fallback)) {
          for (const key of remeasured) this.pendingSlotRemovals.get(root)?.delete(key);
        }
        if (ambiguousLedgerWalk) {
          if (!rootFilesFirst) this.walkMeasurement = observed;
          this.pendingListing = null;
          return;
        }
        if (!observed || !measurement) return;
        // Keep the measured bytes with the evidence for importing them. The
        // walk-only display may independently subtract slots before activation.
        this.pendingListing = !rootFilesFirst && retainable ? {listing, measurement: retainable} : null;
        if (!rootFilesFirst) this.walkMeasurement = observed;
        this.last = observed;
        if (adoption) {
          adoption.markSaved();
          this.ledger = adoption;
          const folded = adoption.fold(finished, duration, listing.partial);
          this.last = folded;
          this.pendingListing = null;
          this.pendingSlotRemovals.clear();
          if (this.walkMeasurement?.resolvedRoot === root) {
            const vanished = [...this.walkMeasurement.slotBytes.keys()].filter(key => !folded.slotBytes.has(key));
            this.walkMeasurement = withoutSlots(this.walkMeasurement, vanished);
          }
          this.updatedAt = finished;
          this.restored = false;
          this.hasWalkBaseline = true;
          this.showingRetainedWalk = false;
        }
      } catch (error) {
        this.error = errorMessage(error);
        console.warn(`[mission-control] storage measurement failed: ${this.error}`);
        if (completionPending) {
          row.finishedAt ??= this.now();
          // The snapshot transaction rolled back. Keep the walk observations
          // in history, recording a retention failure if its total could not be saved.
          if (result?.kind === "retain") row.outcome = "failed";
          if (result) {
            row.detail = {...row.detail, adoptionError: this.error};
          }
          try {
            row = this.finishWalkHistory(attemptId, row);
            this.record = row;
          } catch (writeError) {
            console.warn(`[mission-control] storage walk history write failed: ${errorMessage(writeError)}`);
          }
        }
      } finally {
        this.ledger?.endWalk();
        console.info(`[mission-control] storage walk finished trigger=${trigger} outcome=${row.outcome} duration_ms=${(row.finishedAt ?? this.now())-started} total_bytes=${row.walkedBytes} drift_bytes=${row.driftBytes} abs_drift_bytes=${row.absDriftBytes} kept_units=${row.detail.keptUnits} kept_delta_bytes=${row.detail.keptDeltaBytes}`);
        if (this.ledger) this.reschedule?.(false, !launched);
      }
    })().finally(() => {
      this.running = null;
      this.changed();
    });
    this.changed();
    return this.running;
  }

  /** Read the volume's free space now. A failure keeps the last reading. Never rejects. */
  async checkVolume(): Promise<void> {
    try {
      const reading = await this.readVolume(this.deps.root);
      const previous = this.volumeReading;
      const crossed = previous !== null && (this.deps.volumeThresholds?.() ?? [])
        .some((level) => (previous.freeBytes < level) !== (reading.freeBytes < level));
      if (previous && !crossed && previous.totalBytes === reading.totalBytes &&
        Math.abs(previous.freeBytes - reading.freeBytes) < VOLUME_STEP_BYTES) {
        return;
      }
      this.volumeReading = { ...reading, checkedAt: this.now() };
      this.changed();
    } catch (error) {
      console.warn(`[mission-control] storage volume check failed: ${errorMessage(error)}`);
    }
  }

  /**
   * Drop measured slots that are gone from disk, so a cleanup shows in the totals at once
   * instead of at the next measurement. Only ever lowers the numbers; a slot created since the
   * measurement is counted by the next one.
   */
  forgetRemovedSlots(): void {
    const last = this.last;
    // Each view can describe a different target of the configured symlink.
    // A legacy snapshot with no recorded directory must wait for the next walk.
    const removedFrom = (measurement: StorageMeasurement | null) => {
      if (!measurement?.resolvedRoot) return [];
      const root = measurement.resolvedRoot;
      return [...measurement.slotBytes.keys()].filter(key => !measurement.uncertainSlots?.includes(key) && !this.slotPresent(join(root, key)));
    };
    const removed = removedFrom(last);
    const walkRemoved = this.walkMeasurement === last ? removed : removedFrom(this.walkMeasurement);
    const inactiveRemoved = removedFrom(this.inactiveMeasurement);
    if (!removed.length && !walkRemoved.length && !inactiveRemoved.length) return;
    const now = this.now();
    if (this.inactiveMeasurement?.resolvedRoot && inactiveRemoved.length) {
      this.rememberRemovedSlots(this.inactiveMeasurement.resolvedRoot, inactiveRemoved, now);
      this.inactiveMeasurement = withoutSlots(this.inactiveMeasurement, inactiveRemoved);
    }
    if (this.walkMeasurement?.resolvedRoot && walkRemoved.length) {
      if (this.pendingListing) this.rememberRemovedSlots(this.walkMeasurement.resolvedRoot, walkRemoved, now);
      this.walkMeasurement = withoutSlots(this.walkMeasurement, walkRemoved);
    }
    if (!last?.resolvedRoot || !removed.length) return;
    if (!this.ledger || this.pendingListing || this.running) this.rememberRemovedSlots(last.resolvedRoot, removed, now);
    if (this.ledger) {
      this.updatedAt = now;
      this.restored = false;
      if (this.ledger.resolvedRoot === last.resolvedRoot) {
        for (const key of removed) this.ledger.removeExclusiveSlot(key, now);
      }
      if (this.showingRetainedWalk) this.retainWalk(withoutSlots(last, removed), now);
      else this.last = this.ledger.fold(last.measuredAt, last.durationMs, last.partial);
    } else {
      this.last = this.walkMeasurement;
    }
    this.changed();
  }

  private applyPendingSlotRemovals(original: StorageMeasurement, updatedAt: number) {
    const removals = this.pendingSlotRemovals.get(original.resolvedRoot ?? "");
    if (!removals) return {measurement: original, updatedAt};
    const measurement = withoutSlots(original, [...removals.keys()]);
    for (const [key, at] of removals) {
      if (original.slotBytes.has(key) && !measurement.slotBytes.has(key)) updatedAt = Math.max(updatedAt, at);
    }
    return {measurement, updatedAt};
  }

  private rememberRemovedSlots(root: string, keys: string[], at: number) {
    const removals = this.pendingSlotRemovals.get(root) ?? new Map<string, number>();
    for (const key of keys) removals.set(key, at);
    this.pendingSlotRemovals.set(root, removals);
  }

  private schedulingBaseline(boot: number) {
    if (this.observedWalk) return this.lastMeasureStartedAt;
    const floor = this.inheritedBaseline ?? (this.deps.newStateDatabase ? null : boot);
    return floor === null ? this.lastMeasureStartedAt : Math.max(floor, this.lastMeasureStartedAt ?? floor);
  }

  /** Begin the schedule. Returns the function that stops it. */
  start(schedule: { firstMeasureMs: number; measureEveryMs: number; volumeEveryMs: number }): () => void {
    void this.checkVolume();
    this.interval = schedule.measureEveryMs;
    const boot = this.now();
    let first: NodeJS.Timeout;
    let flushLoop: NodeJS.Timeout;
    // Keep the legacy schedule anchored at startup across live flag changes.
    const legacyFirst = setTimeout(() => { if (!this.ledger) void this.measure("first"); }, schedule.firstMeasureMs);
    const measureLoop = setInterval(() => { if (!this.ledger) void this.measure("scheduled"); }, this.interval);
    legacyFirst.unref?.();
    measureLoop.unref?.();
    let activated = boot;
    this.reschedule = (reset, rejectedStart) => {
      clearTimeout(first);
      if (reset) {
        activated = this.now();
        clearInterval(flushLoop);
        if (this.ledger) {
          flushLoop = setInterval(() => {
            try { this.flush(); }
            catch (error) { console.warn("[mission-control] storage ledger flush failed", error); }
          }, 30_000);
          flushLoop.unref?.();
        }
      }
      if (this.ledger) {
        const graceEndsAt = activated + schedule.firstMeasureMs;
        // If a previous daemon lost both start writes, its walk could have run
        // right up to this boot. Use that bound only for scheduling, never as a measurement.
        const baseline = this.schedulingBaseline(boot);
        this.nextDueAt = baseline === null ? graceEndsAt : Math.max(graceEndsAt, baseline + this.interval);
        if (rejectedStart && this.nextDueAt <= this.now()) this.nextDueAt = this.now() + schedule.firstMeasureMs;
        first = setTimeout(() => void this.measure(this.hasWalkBaseline ? "scheduled" : "first"), Math.max(0, this.nextDueAt - this.now()));
        first.unref?.();
      }
    };
    this.reschedule(true);
    const volumeLoop = setInterval(() => void this.checkVolume(), schedule.volumeEveryMs);
    volumeLoop.unref?.();
    return () => {
      if (this.stopped) return;
      this.stopped = true;
      this.reschedule = undefined;
      clearTimeout(first);
      clearInterval(measureLoop);
      clearInterval(flushLoop);
      clearTimeout(legacyFirst);
      clearInterval(volumeLoop);
      try {
        this.flush();
      } catch (error) {
        console.warn("[mission-control] could not save pending storage ledger changes at shutdown", error);
      }
      // Only now is the last start final. A surviving active baseline may predate
      // a walk-only start whose history and timestamp writes both failed.
      try { this.deps.store?.setScheduleBaseline(this.schedulingBaseline(boot), "handoff"); }
      catch (error) { console.warn("[mission-control] could not hand off storage schedule", error); }
    };
  }

  private changed(): void {
    try {
      this.deps.onChange();
    } catch (error) {
      console.warn(`[mission-control] storage change listener failed: ${errorMessage(error)}`);
    }
  }
}
