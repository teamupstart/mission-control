import { measureUnit, StorageUnitQueue, storagePaceDivisor, type UnitMeasurer, type UnitResult } from "./storage-unit-queue.ts";
import { refreshUnitInventory } from "./storage-unit-inventory.ts";
import type { StorageReason } from "./storage-unit-sink.ts";
import { priorityDuCommand } from "./storage-du.ts";
import { canForgetLedgerSlot, categoryOf, StorageLedger, walkedUnitBytes } from "./storage-ledger.ts";
import { completedReconcile, unfinishedReconcile, type LedgerStore, type ReconcileResult, type UnitChanges } from "./storage-ledger-store.ts";
import { MAX_UNIT_DEPTH, POOLS_ROOT, isCheckoutUnitKey, isPoolSlotKey, storageUnitKey } from "./storage-unit-key.ts";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { lstat, readdir, statfs } from "node:fs/promises";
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

const UNRECORDED_WALK_START = ".storage-walk-start";

/**
 * Directories re-summed for the walk-only display when a walk finishes. A backup capture that lands after `du` has passed `backups/database` but
 * before the walk ends would otherwise be missing from the measurement, while the kept-copies
 * baseline Storage takes at that moment includes it, and the backups figure and the limit warning
 * would stay low until the next walk. Re-summed synchronously, in the same step that publishes the
 * measurement, the directory and the baseline describe the same instant.
 */
const DATABASE_BACKUP_UNIT = "backups/database";
const SETTLED_AT_FINISH = [DATABASE_BACKUP_UNIT];

/**
 * Free space moves with every write on the machine. A reading is replaced only once it has
 * moved this far, so a quiet machine does not publish a new aggregate to every open window each
 * minute. A reading on the other side of a threshold (`volumeThresholds`, the free-space floor)
 * is always taken at once, however small the move, so the floor is judged on every check.
 */
const VOLUME_STEP_BYTES = 64 * 1024 * 1024;

// Older retained snapshots stored only the finish time and a wall-clock duration.
function measurementStart(measurement: StorageMeasurement): number {
  return measurement.startedAt ?? measurement.measuredAt - measurement.durationMs;
}

export interface StorageMeasurement {
  startedAt?: number;
  /** Absent on measurements restored from before directory provenance was recorded. */
  resolvedRoot?: string;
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
  /** Per-unit contributions known in a retained aggregate, independent of older ledger rows. */
  retainedUnitBytes?: Map<string, number>;
  /** Phase 1 retained only the combined size of both Git checkout roots. */
  rebuildingWorktrees?: true;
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
  measureUnit?: UnitMeasurer;
  leasedUnitPaths?: () => string[];
  storageThresholds?: () => { warning: number; limit: number } | null;
  store?: LedgerStore;
  /** True only on the daemon launch that created the database. */
  newStateDatabase?: boolean;
  ledgerEnabled?: boolean;
  rootFiles?: (root: string) => Promise<Map<string, number>>;
  /** The state directory. */
  root: string;
  /** Lists directory sizes to `MAX_UNIT_DEPTH` beneath `root`. Defaults to `du`. */
  listDirectories?: (root: string) => Promise<WalkListing>;
  /**
   * The allocated bytes beneath one directory right now, or null when it cannot be read. Used for
   * `SETTLED_AT_FINISH`. Defaults to a synchronous `lstat` sum that follows no symlink.
   */
  directoryBytes?: (path: string) => number | null;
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
  /** Monotonic milliseconds for walk duration and scheduling within this daemon. */
  monotonicNow?: () => number;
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
  const depth = typeof root === "string" ? MAX_UNIT_DEPTH : MAX_UNIT_DEPTH - 1;
  const du = ["du", "-k", "-x", ...(typeof root === "string" ? [] : ["-c"]), "-d", String(depth), ...operands];
  return priorityDuCommand(platform, du.slice(1), launcherPresent);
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
  return {kind: "total-only", fallback: {...measuredSizes(fallback), retainedUnitBytes: fallback === listing ? retainedUnits(fallback) : new Map<string, number>()}, refresh} as const;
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
  return { files, directories, fileInodes, operandChangedAt, rootChangedAt: rootStat.ctimeNs, externalLinks };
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

/** Walk-only settlement tolerates missing entries. Ledger settlement requires a complete, inode-deduplicated count. */
function allocatedTreeBytes(path: string, links?: Map<string, {remaining: bigint; bytes: number}>): number | null {
  try {
    const stat = lstatSync(path, {bigint: true});
    if (stat.isSymbolicLink()) return 0;
    let total = Number(stat.blocks * 512n);
    if (!stat.isDirectory()) {
      if (links && stat.nlink > 1n) {
        const inode = `${stat.dev}:${stat.ino}`;
        const seen = links.get(inode);
        if (seen) {
          seen.remaining--;
          if (seen.remaining === 0n) links.delete(inode);
          return 0;
        }
        links.set(inode, {remaining: stat.nlink - 1n, bytes: total});
      }
      return total;
    }
    for (const entry of readdirSync(path)) {
      const bytes = allocatedTreeBytes(join(path, entry), links);
      if (bytes === null && links) return null;
      total += bytes ?? 0;
    }
    return total;
  } catch {
    return null;
  }
}

/**
 * Replace each settled directory's size in a finished listing with what it holds now, moving its
 * ancestors (the root included) by the same difference so everything still adds up.
 */
export function settleListing(
  listing: DiskUsageListing,
  root: string,
  directoryBytes: (path: string) => number | null,
) {
  let directories = listing.directories;
  for (const rel of SETTLED_AT_FINISH) {
    // Absent from the listing: the folder did not exist when du passed its parent (the first
    // capture creates it), so it held nothing the walk counted. A folder still missing now
    // (`null`) is skipped.
    const listed = directories.get(rel) ?? 0;
    const path = join(root, rel);
    const now = directoryBytes(path);
    if (now === null || now === listed) continue;
    if (directories === listing.directories) directories = new Map(directories);
    const delta = now - listed;
    directories.set(rel, now);
    const parts = rel.split("/");
    for (let depth = parts.length - 1; depth >= 0; depth -= 1) {
      const ancestor = parts.slice(0, depth).join("/");
      const size = directories.get(ancestor);
      if (size !== undefined) directories.set(ancestor, Math.max(0, size + delta));
    }
  }
  return directories === listing.directories ? listing : {...listing, directories};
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

function retainedUnits(listing: DiskUsageListing) {
  const units = walkedUnitBytes(listing);
  units.delete("");
  for (const [key, bytes] of units) if (bytes < 0) units.delete(key);
  units.set(DATABASE_BACKUP_UNIT, listing.directories.get(DATABASE_BACKUP_UNIT) ?? 0);
  return units;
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
    else if (isPoolSlotKey(path)) slotBytes.set(path, bytes);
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

// Once a slot is gone, its measured size cannot prove how many blocks were freed.
// The durable slot charge itself supplies the policy across restart, including for legacy rows.
type SlotRemovalMode = "ledger" | "walk-only";
function canForgetSlot(bytes: number, mode: SlotRemovalMode) {
  return mode === "walk-only" || canForgetLedgerSlot(bytes);
}

function withoutSlots(measurement: StorageMeasurement, removed: readonly string[], mode: SlotRemovalMode): StorageMeasurement {
  if (!removed.length) return measurement;
  const slotBytes = new Map(measurement.slotBytes);
  const byPool = new Map<string, number>();
  let freed = 0;
  for (const key of removed) {
    const bytes = slotBytes.get(key);
    if (bytes === undefined || !canForgetSlot(bytes, mode)) continue;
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
  private lastWalkStartTick: number | null = null;
  private readonly inheritedBaseline: number | null;
  private stopped = false;
  private readonly listDirectories: (root: string) => Promise<WalkListing>;
  private readonly directoryBytes: (path: string) => number | null;
  private readonly fileBytes: (path: string) => number | null;
  private readonly readVolume: (root: string) => Promise<Omit<StorageVolume, "checkedAt">>;
  private readonly slotPresent: (path: string) => boolean;
  private readonly now: () => number;
  private readonly monotonicNow: () => number;

  private ledger: StorageLedger | null = null;
  private pendingUnitWrite: (UnitChanges & {updatedAt: number | null; resolvedRoot?: string; poolSlotRetries?: string[]}) | null = null;
  private pendingRetainedWrite: {measurement: StorageMeasurement; updatedAt: number; error: string | null} | null = null;
  private pendingScheduleDeletion = false;
  private restored = false;
  private hasWalkBaseline = false;
  private showingRetainedWalk = false;
  private retainedDirty = false;
  private worktreeInventoryKeys?: Set<string>;
  private worktreeRevision = 0;
  private updatedAt: number | null = null;
  private record: StorageReconcile | null = null;
  private readonly pendingSlotRemovals = new Map<string, Map<string, number>>();
  private pendingListing: CompletedWalkListing | null = null;
  private walkMeasurement: StorageMeasurement | null = null;
  private inactiveMeasurement: {measurement: StorageMeasurement; restored: boolean} | null = null;
  private reschedule?: (reset: boolean, rejectedStart?: boolean, importing?: Promise<void>) => void;
  private nextDueAt: number | null = null;
  private interval = 6 * 3600_000;

  private queue: StorageUnitQueue;
  private publishTimer?: NodeJS.Timeout;
  private rotation?: NodeJS.Timeout;
  private inventory?: Promise<void>;
  private awaitingWalkImport = false;
  private retryPoolSlots = new Set<string>();
  private retryPoolSlotsDirty = false;
  private unsized = new Map<string, { measuredAt: number; intervalMs: number }>();
  private counts = {unitWalks: 0, unitWalkMs: 0, partialUnitWalks: 0, failedUnitWalks: 0};

  private publishSoon() {
    if (this.publishTimer || this.stopped || !this.ledger) return;
    this.publishTimer = setTimeout(() => {
      this.publishTimer = undefined;
      this.changed();
    }, 5000);
    this.publishTimer.unref();
  }

  private retainedBytes(key: string) {
    if (!this.showingRetainedWalk || !this.last) return undefined;
    if (isPoolSlotKey(key)) return this.last.slotBytes.get(key) ?? 0;
    return this.last.retainedUnitBytes?.get(key);
  }

  private finishWorktreeBaseline() {
    const last = this.last;
    const keys = this.worktreeInventoryKeys;
    if (!last?.rebuildingWorktrees || !keys || !last.retainedUnitBytes) return;
    let bytes = 0;
    for (const key of keys) {
      const size = last.retainedUnitBytes.get(key);
      if (size === undefined) return;
      bytes += size;
    }
    // Drop stale observations of siblings that disappeared before the inventory completed.
    for (const key of last.retainedUnitBytes.keys()) {
      if (categoryOf(key) === "worktrees" && !keys.has(key)) last.retainedUnitBytes.delete(key);
    }
    const previous = last.categories.find(category => category.id === "worktrees")!.bytes;
    this.last = {...last, rebuildingWorktrees: undefined, totalBytes: last.totalBytes + bytes - previous,
      categories: last.categories.map(category => category.id === "worktrees" ? {...category, bytes} : category)};
    this.worktreeInventoryKeys = undefined;
    this.retainedDirty = true;
    if (!this.restored) this.updatedAt = this.now();
    this.publishSoon();
  }

  private refold(key: string, bytes: number | null) {
    if (!this.ledger) return;
    if (this.showingRetainedWalk && this.last) {
      const last = this.last;
      const next = bytes ?? 0;
      const previous = this.retainedBytes(key);
      const delta = next - (previous ?? next);
      const units = last.retainedUnitBytes ?? new Map<string, number>();
      // Older retained rows lack a breakdown for some units. Anchor their first
      // observation without charging their already included allocation twice.
      if (units.get(key) !== next) this.retainedDirty = true;
      units.set(key, next);
      this.last = {...last, retainedUnitBytes: units};
      if (last.rebuildingWorktrees && categoryOf(key) === "worktrees") {
        this.finishWorktreeBaseline();
        return;
      }
      const [root, pool] = key.split("/");
      const slot = isPoolSlotKey(key);
      if (!delta && !(slot && last.slotBytes.has(key) !== (bytes !== null))) return;
      const category = categoryOf(key);
      const slotBytes = new Map(last.slotBytes);
      const pools = new Map(last.pools.map(pool => [pool.name, pool.bytes]));
      if (root === POOLS_ROOT && pool) {
        pools.set(pool, Math.max(0, (pools.get(pool) ?? 0) + delta));
        if (slot && bytes === null) slotBytes.delete(key);
        else if (slot && bytes !== null) slotBytes.set(key, bytes);
      }
      this.last = {...this.last, totalBytes: Math.max(0, last.totalBytes + delta), slotBytes,
        categories: last.categories.map(c => c.id === category ? {...c, bytes: Math.max(0, c.bytes + delta)} : c),
        pools: Array.from(pools, ([name, size]) => ({name, bytes: size})).sort((a,b) => b.bytes - a.bytes || a.name.localeCompare(b.name))};
      this.retainedDirty = true;
    } else {
      this.last = this.ledger.fold(this.last?.measuredAt, this.last?.durationMs, this.last?.partial);
    }
    if (!this.restored) this.updatedAt = this.now();
    this.publishSoon();
  }

  private book(key: string, bytes: number, directory = false) {
    if (!this.ledger) return;
    if (this.ledger.get(key)?.bytes === bytes && (!this.showingRetainedWalk || this.retainedBytes(key) === bytes)) return;
    this.ledger.set({key, bytes, measuredAt: this.now(), source: "bookkeeping", walkMs: null,
      intervalMs: null, topLevelDirectory: directory && !key.includes("/") && !!key});
    this.refold(key, bytes);
  }

  private backupUnitBytes(root: string): number | null {
    const path = join(root, DATABASE_BACKUP_UNIT);
    if (this.deps.directoryBytes) return this.deps.directoryBytes(path);
    const links = new Map<string, {remaining: bigint; bytes: number}>();
    let bytes = allocatedTreeBytes(path, links);
    if (bytes === null || !links.size) return bytes;
    // Between checks top-level files own their blocks, even if a backup shares them.
    try {
      for (const entry of readdirSync(root, {withFileTypes: true})) {
        if (!entry.isFile()) continue;
        const stat = lstatSync(join(root, entry.name), {bigint: true});
        const inode = `${stat.dev}:${stat.ino}`;
        const seen = links.get(inode);
        if (!seen) continue;
        bytes -= seen.bytes;
        links.delete(inode);
        if (!links.size) break;
      }
      return bytes;
    } catch {
      return null;
    }
  }

  backupsChanged() {
    if (!this.ledger) return;
    const path = join(this.root, DATABASE_BACKUP_UNIT);
    const bytes = this.backupUnitBytes(this.root);
    if (bytes !== null) this.book(DATABASE_BACKUP_UNIT, bytes);
    else {
      try {
        if (!lstatSync(path, {throwIfNoEntry: false})) {
          if (this.ledger.get(DATABASE_BACKUP_UNIT) || (this.showingRetainedWalk && this.retainedBytes(DATABASE_BACKUP_UNIT) !== 0)) {
            this.removeUnit(DATABASE_BACKUP_UNIT);
          }
        }
      } catch { /* An unreadable directory keeps its last measurement. */ }
    }
  }

  private clearPoolSlotRetry(key: string) {
    if (this.retryPoolSlots.delete(key)) this.retryPoolSlotsDirty = true;
  }

  private savePoolSlotRetry(key: string) {
    if (!this.retryPoolSlots.has(key)) {
      this.retryPoolSlots.add(key);
      this.retryPoolSlotsDirty = true;
    }
    try { this.flush(); }
    catch (error) { console.warn("[mission-control] could not save storage slot retry", error); }
  }

  private removeUnit(key: string, lifecycle = false) {
    this.queue.forget(key);
    this.clearPoolSlotRetry(key);
    this.unsized.delete(key);
    if (isPoolSlotKey(key)) {
      // A full walk can have charged the slot for links surviving in another
      // unit. Only a standalone unit size can be retired independently.
      const charge = this.last?.slotBytes.get(key);
      const sized = this.ledger?.get(key);
      if (!canForgetLedgerSlot(charge) && !(sized?.source === "unit-walk" && sized.bytes === charge)) return;
    }
    if (lifecycle) {
      this.restored = false;
      this.updatedAt = this.now();
      if (this.pendingListing || this.running) this.rememberRemovedSlots(this.queue.root, [key], this.now());
    }
    this.ledger?.remove(key, this.now());
    this.refold(key, null);
  }

  touched(path: string, reason: StorageReason) {
    if (!this.ledger || this.stopped) return;
    const key = storageUnitKey([this.root, this.queue.refreshRoot()], path);
    if (!key || !isCheckoutUnitKey(key)) return;
    if (this.last?.rebuildingWorktrees && categoryOf(key) === "worktrees") {
      this.worktreeRevision++;
      this.worktreeInventoryKeys?.add(key);
    }
    if (reason === "removed") {
      if (this.walkMeasurement?.resolvedRoot === this.queue.root) this.walkMeasurement = withoutSlots(this.walkMeasurement, [key], "walk-only");
      this.removeUnit(key, true);
    }
    else {
      if (reason === "released" && isPoolSlotKey(key)) {
        // An older in-flight walk cannot settle the size owed by this release.
        this.queue.forget(key);
        this.savePoolSlotRetry(key);
      }
      if (reason === "created" && this.showingRetainedWalk && this.last && this.retainedBytes(key) === undefined) {
        this.refold(key, 0);
      }
      this.queue.request(key, "lifecycle");
    }
  }

  private intervalCap() {
    const thresholds = this.deps.storageThresholds?.();
    const total = this.last?.totalBytes ?? 0;
    const next = thresholds && (total < thresholds.warning ? thresholds.warning : thresholds.limit);
    const near = thresholds && next != null && Math.abs(next - total) <= Math.max(2 ** 30, thresholds.limit * 0.02);
    return (near ? 4 : 15) * 60_000 / storagePaceDivisor();
  }

  private finishUnit(key: string, result: UnitResult) {
    if (!this.ledger) return;
    this.counts.unitWalks++;
    this.counts.unitWalkMs += result.durationMs;
    if (result.kind === "partial") this.counts.partialUnitWalks++;
    if (result.kind === "failed") this.counts.failedUnitWalks++;
    if (result.kind === "gone") { this.removeUnit(key, true); return; }
    this.restored = false;
    // A release can be the last event for an idle slot. Keep incomplete slot walks
    // eligible at their backed-off interval even after the lease disappears.
    if (result.kind === "ok") {
      this.clearPoolSlotRetry(key);
    }
    const previous = this.ledger.get(key);
    const minimum = 120_000 / storagePaceDivisor();
    const delta = result.kind === "ok" && previous ? Math.abs(previous.bytes - result.bytes) : Infinity;
    const quiet = previous && delta < 16 * 2 ** 20 && (delta === 0 || delta < previous.bytes / 100);
    const oldInterval = this.unsized.get(key)?.intervalMs ?? previous?.intervalMs ?? minimum;
    const intervalMs = Math.ceil(result.kind !== "ok" || quiet ? Math.min(this.intervalCap(), oldInterval * 2) : minimum);
    const measuredAt = this.now();
    const needsWorktreeSize = this.last?.rebuildingWorktrees && categoryOf(key) === "worktrees" && this.retainedBytes(key) === undefined;
    if ((!previous && result.kind === "failed") || (needsWorktreeSize && result.kind !== "ok")) {
      this.unsized.set(key, {intervalMs, measuredAt});
    } else {
      this.unsized.delete(key);
      const bytes = result.kind === "ok" ? result.bytes : Math.max(this.retainedBytes(key) ?? previous?.bytes ?? 0, "bytes" in result ? result.bytes : 0);
      this.ledger.set({key, bytes, source: "unit-walk", measuredAt, intervalMs, walkMs: result.durationMs,
        resolvedRoot: result.kind === "ok" ? this.queue.root : previous?.resolvedRoot, topLevelDirectory: !key.includes("/")});
      this.refold(key, bytes);
    }
    // Save a newly owed retry and its interval before a restart can strand an idle slot.
    // Success clears the marker in the same flush that saves the resulting size.
    if (result.kind !== "ok" && isPoolSlotKey(key)) this.savePoolSlotRetry(key);
  }

  private requestDue(key: string, force = false) {
    const entry = this.unsized.get(key) ?? this.ledger?.get(key);
    if (force || !entry || this.now() - entry.measuredAt >= Math.min(this.intervalCap(), entry.intervalMs ?? 120_000 / storagePaceDivisor())) {
      this.queue.request(key, "change");
    }
  }

  private rotate(force = false) {
    const roots = [this.root, this.queue.refreshRoot()];
    for (const key of this.retryPoolSlots) this.requestDue(key);
    for (const path of this.deps.leasedUnitPaths?.() ?? []) {
      const key = storageUnitKey(roots, path);
      if (key && isCheckoutUnitKey(key)) this.requestDue(key, force);
    }
  }

  private refreshInventory(startup = false): Promise<void> | undefined {
    if (!this.ledger || this.awaitingWalkImport || this.inventory) return this.inventory;
    const ledger = this.ledger;
    const revision = this.worktreeRevision;
    this.worktreeInventoryKeys = undefined;
    const root = this.queue.refreshRoot();
    this.inventory = refreshUnitInventory(root, ledger, startup, {
      current: () => !this.stopped && this.ledger === ledger && this.queue.root === root,
      book: (key, bytes, directory) => this.book(key, bytes, directory),
      remove: key => this.removeUnit(key),
      worktreeInventory: this.last?.rebuildingWorktrees ? keys => {
        if (revision !== this.worktreeRevision || !this.last?.rebuildingWorktrees) return;
        this.worktreeInventoryKeys = keys;
        this.finishWorktreeBaseline();
      } : undefined,
      changed: key => {
        if (this.last?.rebuildingWorktrees && categoryOf(key) === "worktrees") {
          if (this.retainedBytes(key) === undefined) this.requestDue(key, !this.unsized.has(key));
          return;
        }
        if (startup && this.showingRetainedWalk && this.last?.slotBytes.has(key)) return;
        this.requestDue(key);
      },
    }).catch(error => console.warn("[mission-control] storage inventory failed", error))
      .finally(() => {
        this.inventory = undefined;
        if (!this.stopped && this.ledger === ledger && this.last?.rebuildingWorktrees && revision !== this.worktreeRevision) {
          return this.refreshInventory(true);
        }
      });
    return this.inventory;
  }

  oldestIdleMeasurement(status: import("./worktrees/manager.ts").NativePoolStatus[]) {
    if (!this.ledger) return this.last?.measuredAt ?? null;
    let oldest: number | null = null;
    for (const pool of status) for (const {slot} of pool.slots) {
      if (slot.state !== "available") continue;
      const key = storageUnitKey([this.root, this.queue.root], slot.path);
      const unit = key && this.ledger.get(key);
      if (unit) oldest = Math.min(oldest ?? Infinity, unit.measuredAt);
    }
    return oldest;
  }

  constructor(private readonly deps: StorageUsageDeps) {
    this.listDirectories = deps.listDirectories ?? (root => duListing(walkRoot(root), this.ledger !== null));
    this.directoryBytes = deps.directoryBytes ?? allocatedTreeBytes;
    this.fileBytes = deps.fileBytes ?? allocatedBytes;
    this.readVolume = deps.volume ?? volumeOf;
    this.slotPresent = deps.slotPresent ?? slotDirectoryPresent;
    this.now = deps.now ?? Date.now;
    this.monotonicNow = deps.monotonicNow ?? (() => performance.now());
    this.queue = new StorageUnitQueue({resolveRoot: () => walkRoot(deps.root), now: this.now, measure: deps.measureUnit ?? measureUnit,
      result: (key, result) => this.finishUnit(key, result), skipped: key => this.clearPoolSlotRetry(key),
      changed: () => this.publishSoon()});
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
    this.retryPoolSlots = new Set(this.pendingUnitWrite?.poolSlotRetries ?? this.deps.store?.readPoolSlotRetries() ?? []);
    this.retryPoolSlotsDirty = this.pendingUnitWrite?.poolSlotRetries !== undefined;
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
      this.worktreeInventoryKeys = undefined;
      if (this.last.rebuildingWorktrees && this.last.retainedUnitBytes) {
        // Resume an interrupted upgrade with fresh observations of the current siblings.
        for (const key of this.last.retainedUnitBytes.keys()) {
          if (categoryOf(key) === "worktrees") this.last.retainedUnitBytes.delete(key);
        }
      }
      this.updatedAt = retained.updatedAt;
      this.rememberWalkStart(measurementStart(this.last));
    } else if (this.restored) {
      this.updatedAt = unitUpdate ?? adopted?.finishedAt ?? entries.reduce((at, e) => Math.max(at, e.measuredAt), 0);
      this.last = this.ledger.fold(adopted?.finishedAt ?? this.updatedAt,
        adopted?.durationMs ?? 0, adopted?.partial);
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
    this.rememberWalkStart(measurementStart(measurement));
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
      // Reopening the ledger during a toggle does not predate this daemon if
      // the same measurement was already published live before deactivation.
      const inactive = this.inactiveMeasurement;
      if (inactive && !inactive.restored && this.last?.measuredAt === inactive.measurement.measuredAt &&
          this.last.resolvedRoot === inactive.measurement.resolvedRoot) this.restored = false;
      // Resume any unsaved slot removals. Clearing the old scheduling row is
      // only needed while walk-only mode can accept a walk without a history row.
      this.pendingScheduleDeletion = false;
      if (this.pendingUnitWrite) {
        const pending = this.pendingUnitWrite;
        if (pending.resolvedRoot) this.rememberRemovedSlots(pending.resolvedRoot, pending.removedKeys, pending.updatedAt!);
        this.pendingUnitWrite = null;
      }
      if (this.lastWalkStartTick !== null && this.lastMeasureStartedAt !== null) {
        try { this.deps.store?.setScheduleBaseline(this.lastMeasureStartedAt); }
        catch (error) { console.warn("[mission-control] could not save storage schedule", error); }
      }
      const ledger = this.ledger!;
      this.inactiveMeasurement = null;
      const unitRemovals = this.pendingSlotRemovals.get(ledger.resolvedRoot ?? "");
      if (unitRemovals) for (const [key, at] of unitRemovals) ledger.removeUnchargedSlot(key, at);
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
      this.inactiveMeasurement = this.last && {measurement: this.last, restored: this.restored};
      if (this.retainedDirty && this.last && this.showingRetainedWalk) this.retainWalk(this.last, this.updatedAt ?? this.now());
      this.retainedDirty = false;
      const changes = this.ledger!.changedSince();
      if (changes.changed.length || changes.removedKeys.length || this.retryPoolSlotsDirty) {
        this.pendingUnitWrite = {...changes, updatedAt: this.updatedAt, resolvedRoot: this.ledger!.resolvedRoot,
          poolSlotRetries: this.retryPoolSlotsDirty ? [...this.retryPoolSlots] : undefined};
      }
      this.pendingScheduleDeletion = true;
      this.queue.clear();
      this.unsized.clear();
      this.retryPoolSlots.clear();
      clearTimeout(this.publishTimer);
      this.publishTimer = undefined;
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
    this.reschedule?.(true, false, importing);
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
    const startedAt = measurementStart(measurement);
    imported.adopt({...attribution, resolvedRoot: measurement.resolvedRoot}, startedAt, measurement.measuredAt);
    const folded = imported.fold(measurement.measuredAt, measurement.durationMs, measurement.partial);
    // Later root-file observations may only seed units if they reproduce the displayed walk.
    if (folded.totalBytes !== measurement.totalBytes ||
        folded.categories.some((category, i) => category.bytes !== measurement.categories[i]?.bytes) ||
        folded.slotBytes.size !== measurement.slotBytes.size ||
        [...folded.slotBytes].some(([key, bytes]) => measurement.slotBytes.get(key) !== bytes)) return;
    this.deps.store?.importRetainedWalk(imported.changedSince(), {
      startedAt, finishedAt: measurement.measuredAt, durationMs: measurement.durationMs, partial: measurement.partial, resolvedRoot: measurement.resolvedRoot,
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
        if (this.retainedDirty && this.showingRetainedWalk && this.last) {
          this.pendingRetainedWrite = {measurement: this.last, updatedAt: this.updatedAt ?? this.now(), error: this.pendingRetainedWrite?.error ?? null};
          this.retainedDirty = false;
        }
        const {changed, removedKeys} = this.ledger.changedSince();
        this.deps.store.writeUnits(changed, removedKeys, this.updatedAt, this.retryPoolSlotsDirty ? [...this.retryPoolSlots] : undefined);
        this.retryPoolSlotsDirty = false;
        this.ledger.markSaved();
      } else if (this.pendingUnitWrite) {
        const {changed, removedKeys, updatedAt} = this.pendingUnitWrite;
        this.deps.store?.writeUnits(changed, removedKeys, updatedAt, this.pendingUnitWrite.poolSlotRetries);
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
    const baselineRoot = this.last?.resolvedRoot ?? this.root;
    const lookup = this.ledger && storageUnitKey([this.root, this.queue.root, baselineRoot], path);
    const unit = lookup ? this.ledger?.get(lookup) : undefined;
    const measuredRoot = unit?.resolvedRoot && unit.bytes === sizes.get(unit.key) ? unit.resolvedRoot : baselineRoot;
    const roots = [measuredRoot];
    if (this.root !== measuredRoot && storageUnitKey([this.root], path) !== null) {
      if (walkRoot(this.root) !== measuredRoot) return null;
      roots.unshift(this.root);
    }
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
      tracking: { mode: this.ledger ? "ledger" : "walk-only", restored: this.restored, watcher: "off", pendingUnits: this.ledger ? this.queue.count : 0, unconfirmedUnits: 0 },
      reconcile: this.record && {
        sequence: this.record.sequence,
        startedAt: this.record.startedAt, finishedAt: this.record.finishedAt, durationMs: this.record.durationMs,
        outcome: this.record.outcome, trigger: this.record.trigger,
        driftBytes: this.ledger ? this.record.driftBytes : null,
        absDriftBytes: this.ledger ? this.record.absDriftBytes : null, nextDueAt: this.ledger ? this.nextDueAt : null,
      },
      measuredAt: this.ledger && !this.hasWalkBaseline ? null : last?.measuredAt ?? null,
      durationMs: this.ledger && !this.hasWalkBaseline ? null : last?.durationMs ?? null,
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
    const startedWithLedger = this.ledger !== null;
    const startTick = this.monotonicNow();
    const elapsedMs = () => Math.round(this.monotonicNow() - startTick);
    const previouslyRemoved = new Map([...this.pendingSlotRemovals].map(([root, keys]) => [root, new Map(keys)]));
    this.running = (async () => {
      const start = {startedAt: started, trigger, nextIntervalMs: this.interval};
      let row = unfinishedReconcile(start);
      if (this.ledger) {
        Object.assign(row.detail, this.counts);
        this.counts = {unitWalks: 0, unitWalkMs: 0, partialUnitWalks: 0, failedUnitWalks: 0};
      }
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
          row.sequence = attemptId;
          if (attemptId === undefined) this.writeWalkHistory(() => this.saveUnrecordedStart(started));
        }
        // Every launched walk needs a finished live record, including one without a SQLite row.
        completionPending = true;
        this.lastMeasureStartedAt = started;
        this.lastWalkStartTick = startTick;
        launched = true;
        this.record = { ...row };
        const listing = await this.listDirectories(this.deps.root);
        const walkFinished = this.now();
        const walkDuration = elapsedMs();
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
        const duration = this.ledger ? elapsedMs() : walkDuration;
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
        if ((startedWithLedger || this.ledger) && listing.resolvedRoot && listing.resolvedRoot !== this.queue.refreshRoot()) {
          throw new Error("The state directory target changed during the storage check.");
        }
        row.finishedAt = finished;
        row.durationMs = duration;
        row.ledgerBytes = baseline?.retainedBytes ?? (candidate && !candidate.entries().next().done ? candidate.fold().totalBytes : null);
        if (candidate && accounted) {
          const { driftBytes, absDriftBytes, ...detail } = candidate.adopt({...accounted, resolvedRoot: root}, started, finished);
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
        const walked = accounted ?? listing;
        const measureListing = (source: DiskUsageListing) => measurementFrom({
          root, listing: source, fileBytes: this.fileBytes, measuredAt: finished, durationMs: duration,
        });
        const measurement = rootFilesFirst && (!this.ledger || !accounted) ? null : measureListing(walked);
        // Only the ordinary display re-sums backups. A surviving link at close can own
        // blocks that du already charged to another directory, even with nlink == 1.
        const ordinary = rootFilesFirst ? walked : settleListing(walked, root, this.directoryBytes);
        const walkOnlyMeasurement = ordinary === walked ? measurement : measureListing(ordinary);
        const ambiguousLedgerWalk = this.ledger &&
          (attribution?.kind === "total-only" || attribution?.kind === "unverified-total") ? attribution : null;
        // One eligibility decision for immediate retention and later activation.
        const firstUnitEstimate = this.ledger && !this.hasWalkBaseline &&
          !Array.from(this.ledger.entries()).some(unit => unit.source === "reconcile");
        const fallback = attribution?.kind === "total-only" && (row.ledgerBytes === null || firstUnitEstimate || attribution.refresh)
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
        const observed = walkOnlyMeasurement && withoutSlots({...walkOnlyMeasurement, resolvedRoot: root}, removed, "walk-only");
        const retainDisplayed = accounted || (fallback && !this.ledger);
        const retainable = retainDisplayed && measurement ? {...measurement, retainedUnitBytes: retainedUnits(walked), startedAt: started, resolvedRoot: root}
          : fallback ? {...fallback, startedAt: started, resolvedRoot: root, measuredAt: walkFinished, durationMs: walkDuration} : null;
        if (adoption) {
          result = {kind: "adopt", ...adoption.changedSince(), resolvedRoot: root, partial: listing.partial};
        } else if (this.ledger && retainable) {
          result = {kind: "retain", measurement: withoutSlots(retainable, removed, "ledger")};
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
        if (!this.ledger) this.last = observed;
        if (adoption) {
          adoption.markSaved();
          this.ledger = adoption;
          const folded = adoption.fold(finished, duration, listing.partial);
          this.last = folded;
          this.pendingListing = null;
          this.pendingSlotRemovals.clear();
          if (this.walkMeasurement?.resolvedRoot === root) {
            const vanished = [...this.walkMeasurement.slotBytes.keys()].filter(key => !folded.slotBytes.has(key));
            this.walkMeasurement = withoutSlots(this.walkMeasurement, vanished, "walk-only");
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
          row.durationMs ??= elapsedMs();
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
        console.info(`[mission-control] storage walk finished trigger=${trigger} outcome=${row.outcome} duration_ms=${row.durationMs ?? elapsedMs()} total_bytes=${row.walkedBytes} drift_bytes=${row.driftBytes} abs_drift_bytes=${row.absDriftBytes} kept_units=${row.detail.keptUnits} kept_delta_bytes=${row.detail.keptDeltaBytes}`);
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
  async checkVolume(checkEntries = true): Promise<void> {
    try {
      if (this.ledger && checkEntries) await this.refreshInventory();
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

  /** Apply disappearances to each view according to the allocation evidence that view requires. */
  forgetRemovedSlots(): void {
    const last = this.last;
    // Each view can describe a different target of the configured symlink.
    // A legacy snapshot with no recorded directory must wait for the next walk.
    const removedFrom = (measurement: StorageMeasurement | null, mode: SlotRemovalMode) => {
      if (!measurement?.resolvedRoot) return [];
      const root = measurement.resolvedRoot;
      return [...measurement.slotBytes].flatMap(([key, bytes]) =>
        canForgetSlot(bytes, mode) && !this.slotPresent(join(root, key)) ? [key] : []);
    };
    const removed = removedFrom(last, this.ledger ? "ledger" : "walk-only");
    const walkRemoved = this.walkMeasurement === last ? removed : removedFrom(this.walkMeasurement, "walk-only");
    const inactive = this.inactiveMeasurement?.measurement ?? null;
    const inactiveRemoved = removedFrom(inactive, "ledger");
    if (!removed.length && !walkRemoved.length && !inactiveRemoved.length) return;
    const now = this.now();
    if (inactive?.resolvedRoot && inactiveRemoved.length) {
      this.rememberRemovedSlots(inactive.resolvedRoot, inactiveRemoved, now);
      this.inactiveMeasurement = {measurement: withoutSlots(inactive, inactiveRemoved, "ledger"), restored: false};
    }
    if (this.walkMeasurement?.resolvedRoot && walkRemoved.length) {
      if (this.pendingListing) this.rememberRemovedSlots(this.walkMeasurement.resolvedRoot, walkRemoved, now);
      this.walkMeasurement = withoutSlots(this.walkMeasurement, walkRemoved, "walk-only");
    }
    if (!last?.resolvedRoot || !removed.length) return;
    if (!this.ledger || this.pendingListing || this.running) this.rememberRemovedSlots(last.resolvedRoot, removed, now);
    if (this.ledger) {
      this.updatedAt = now;
      this.restored = false;
      if (this.ledger.resolvedRoot === last.resolvedRoot) {
        for (const key of removed) this.ledger.removeUnchargedSlot(key, now);
      }
      if (this.showingRetainedWalk) this.retainWalk(withoutSlots(last, removed, "ledger"), now);
      else this.last = this.ledger.fold(last.measuredAt, last.durationMs, last.partial);
    } else {
      this.last = this.walkMeasurement;
    }
    this.changed();
  }

  private applyPendingSlotRemovals(original: StorageMeasurement, updatedAt: number) {
    const removals = this.pendingSlotRemovals.get(original.resolvedRoot ?? "");
    if (!removals) return {measurement: original, updatedAt};
    const measurement = withoutSlots(original, [...removals.keys()], "ledger");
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
    if (this.lastWalkStartTick !== null) {
      // Project the elapsed interval onto the wall clock the successor will read.
      const elapsed = this.monotonicNow() - this.lastWalkStartTick;
      return this.now() - Math.floor(elapsed);
    }
    if (this.inheritedBaseline !== null) return this.inheritedBaseline;
    return this.deps.newStateDatabase ? this.lastMeasureStartedAt : Math.max(boot, this.lastMeasureStartedAt ?? boot);
  }

  /** Begin the schedule. Returns the function that stops it. */
  start(schedule: { firstMeasureMs: number; measureEveryMs: number; volumeEveryMs: number }): () => void {
    this.interval = schedule.measureEveryMs;
    const boot = this.now();
    let first: NodeJS.Timeout;
    let flushLoop: NodeJS.Timeout;
    // Keep the legacy schedule anchored at startup across live flag changes.
    const legacyFirst = setTimeout(() => { if (!this.ledger) void this.measure("first"); }, schedule.firstMeasureMs);
    const measureLoop = setInterval(() => { if (!this.ledger) void this.measure("scheduled"); }, this.interval);
    legacyFirst.unref?.();
    measureLoop.unref?.();
    let activatedTick = 0;
    this.reschedule = (reset, rejectedStart, importing) => {
      clearTimeout(first);
      const tick = this.monotonicNow();
      if (reset) {
        activatedTick = tick;
        clearInterval(this.rotation);
        clearInterval(flushLoop);
        if (this.ledger) {
          this.awaitingWalkImport = Boolean(importing);
          let firstRotation = true;
          const rotation = this.rotation = setInterval(() => {
            if (this.awaitingWalkImport) return;
            this.rotate(firstRotation);
            firstRotation = false;
          }, Math.max(1, 60_000 / storagePaceDivisor()));
          rotation.unref();
          const initialize = () => {
            if (this.stopped || !this.ledger || rotation !== this.rotation) return;
            this.awaitingWalkImport = false;
            this.backupsChanged();
            // A restored release can still have the long interval from its last leased size.
            for (const key of this.retryPoolSlots) this.queue.request(key, "change");
            void this.refreshInventory(true);
          };
          // A pending walk import may already contain the idle slots. Inventory
          // against the empty ledger would queue independent walks of shared blocks.
          if (importing) void importing.then(initialize);
          else initialize();
          flushLoop = setInterval(() => {
            try { this.flush(); }
            catch (error) { console.warn("[mission-control] storage ledger flush failed", error); }
          }, 30_000);
          flushLoop.unref?.();
        }
      }
      if (this.ledger) {
        const now = this.now();
        let remaining = schedule.firstMeasureMs - (tick - activatedTick);
        if (this.lastWalkStartTick !== null) {
          remaining = Math.max(remaining, this.interval - (tick - this.lastWalkStartTick));
        } else {
          // Only the restart baseline crosses daemon lifetimes, in wall-clock milliseconds.
          const baseline = this.schedulingBaseline(boot);
          if (baseline !== null) remaining = Math.max(remaining, baseline + this.interval - now);
        }
        const delay = rejectedStart && remaining <= 0 ? schedule.firstMeasureMs : Math.max(0, Math.ceil(remaining));
        this.nextDueAt = now + delay;
        first = setTimeout(() => void this.measure(this.hasWalkBaseline ? "scheduled" : "first"), delay);
        first.unref?.();
      }
    };
    this.reschedule(true);
    void this.checkVolume(false);
    const volumeLoop = setInterval(() => void this.checkVolume(), schedule.volumeEveryMs);
    volumeLoop.unref?.();
    return () => {
      if (this.stopped) return;
      this.stopped = true;
      this.queue.clear();
      clearTimeout(this.publishTimer);
      clearInterval(this.rotation);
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
