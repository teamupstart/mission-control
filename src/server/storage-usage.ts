import { StorageWatch, type ChangeEstimate, type ChangeReport, type WatchState } from "./storage-watch.ts";
import { measureUnit, StorageUnitQueue, storagePaceDivisor, type UnitMeasurer, type UnitResult } from "./storage-unit-queue.ts";
import { refreshUnitInventory } from "./storage-unit-inventory.ts";
import type { StorageReason } from "./storage-unit-sink.ts";
import { priorityDuCommand } from "./storage-du.ts";
import { categoryOf, StorageLedger, walkedUnitBytes } from "./storage-ledger.ts";
import { unfinishedReconcile, type LedgerStore, type ReconcileAdoption, type ScheduledReconcile, type UnitChanges } from "./storage-ledger-store.ts";
import { isUnitContainer, MAX_UNIT_DEPTH, POOLS_ROOT, isCheckoutUnitKey, isPoolSlotKey, storageUnitKey } from "./storage-unit-key.ts";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { lstat, readdir, statfs } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import {
  STORAGE_CATEGORIES,
  STORAGE_BASE_RECONCILE_MS,
  STORAGE_RECONCILE_HOURS,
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
 * Directories whose contents can change while a walk is still running elsewhere, re-summed the
 * moment it finishes. A backup capture that lands after `du` has passed `backups/database` but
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

const MIN_UNIT_INTERVAL_MS = 2 * 60_000;
const NEAR_LIMIT_INTERVAL_MS = 4 * 60_000;
const MAX_DIRTY_WAIT_MS = 2 * 60_000;
const RECONCILE_DRIFT_LIMIT_BYTES = 2 ** 30;
const RECONCILE_DRIFT_LIMIT_FRACTION = 0.01;

function significantUnitChange(deltaBytes: number, previousBytes: number) {
  return deltaBytes > 0 && (deltaBytes >= 16 * 2 ** 20 || deltaBytes >= previousBytes / 100);
}

function resetsChangeInterval(change: ChangeEstimate, previousBytes: number) {
  return change.burst || change.unsized || significantUnitChange(change.growthBytes + change.unbasedBytes, previousBytes);
}

function nearStorageThreshold(total: number, threshold: number, limit: number) {
  return Math.abs(threshold - total) <= Math.max(2 ** 30, limit * 0.02);
}

export interface StorageMeasurement {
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
  externalLinks: Map<string, string>;
  directories: ReadonlySet<string>;
}

export interface DiskUsageListing {
  /** The directory passed to du, kept for root file accounting on this listing. */
  resolvedRoot?: string;
  walkOnly?: boolean;
  traversal?: "plain" | "root-files-first";
  /** Classify the walk's directory lines for adoption using a later root inventory. */
  accountDirectories?: (closing: ClosingInventory) => Map<string, number> | null;
  unreadable?: Set<string>;
  /** Path relative to the root (`""` for the root itself) to bytes. */
  directories: Map<string, number>;
  partial: string | null;
}

interface PendingChange extends ChangeEstimate {
  first: number;
  latest: number;
  clock?: number;
  /** Allocation already published by partial walks since the last settled report. */
  partial: number;
  retryAt: number;
  catchUp?: boolean;
}

export interface StorageUsageDeps {
  createWatch?(transition: (state: WatchState) => void, report: (message: ChangeReport) => void): Pick<StorageWatch, "state" | "start" | "stop" | "walked">;
  reconciled?(id: number, row: ScheduledReconcile): void;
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
  listDirectories?: (root: string) => Promise<DiskUsageListing>;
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

function accountedListing(listing: DiskUsageListing, closing: ClosingInventory): DiskUsageListing | null {
  if (!listing.accountDirectories) return closing.externalLinks.size ? null : listing;
  const directories = listing.accountDirectories(closing);
  return directories && {...listing, directories};
}

function accountDirectories(
  lines: Map<string, number>, opening: ClosingInventory | null, closing: ClosingInventory, rootFilesFirst: boolean,
) {
  if (!opening || (!rootFilesFirst && opening.externalLinks.size)) return null;
  let directories = lines;
  if (rootFilesFirst) {
    directories = new Map(lines);
    for (const [name, inode] of opening.fileInodes) {
      if (!lines.has(name) || closing.directories.has(name)) continue;
      if (closing.fileInodes.get(name) !== inode) return null;
      directories.delete(name);
    }
  }
  for (const [name, inode] of closing.externalLinks) {
    if (!rootFilesFirst || opening.fileInodes.get(name) !== inode || !lines.has(name)) return null;
  }

  // An alias can appear and vanish between the inventories. Its blocks might
  // already be charged to a child even when the closing link count is one.
  let remainder = lines.get("")!;
  for (const [name, bytes] of directories) {
    if (name && !name.includes("/")) remainder -= bytes;
  }
  let rootBytes = 0;
  for (const [name, bytes] of closing.files) {
    if (!name || !directories.has(name)) rootBytes += bytes;
  }
  return remainder === rootBytes ? directories : null;
}

async function duListing(resolved: string, ledgerEnabled: boolean): Promise<DiskUsageListing> {
  const inventory = await rootInventory(resolved).catch(error => {
    if (ledgerEnabled) throw error;
    return null; // A failed comparison inventory must still allow the ordinary walk.
  });
  // When a root file also has a name elsewhere, give its blocks to the root
  // file first. One du process then deduplicates the same inode in all subtrees.
  let operands: string | string[] = resolved;
  if (ledgerEnabled && inventory?.externalLinks.size) {
    operands = [...inventory.files.keys()].filter(Boolean).map(name => join(resolved, name));
    for (const name of inventory.directories) {
      const path = join(resolved, name);
      // A mount passed as an operand would defeat du -x at the home boundary.
      const stat = await lstat(path, { bigint: true });
      if (stat.dev === inventory.device) operands.push(path);
    }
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
  return {
    resolvedRoot: resolved,
    directories,
    walkOnly: !ledgerEnabled,
    traversal: rootFilesFirst ? "root-files-first" : "plain",
    accountDirectories: closing => accountDirectories(directories, inventory, closing, rootFilesFirst),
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
}

const databaseFiles = new Set<string>(STORAGE_CATEGORIES.find(category => category.id === "database")!.roots);

async function rootInventory(root: string) {
  const rootStat = await lstat(root, { bigint: true });
  const files = new Map<string, number>([["", Number(rootStat.blocks * 512n)]]);
  const directories = new Set<string>();
  const fileInodes = new Map<string, string>();
  const links = new Map<string, {name: string; remaining: bigint}>();
  const entries = await readdir(root, { withFileTypes: true });
  // Give the live database its blocks even if a differently named alias sorts first.
  entries.sort((a, b) => Number(databaseFiles.has(b.name)) - Number(databaseFiles.has(a.name))
    || a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      directories.add(entry.name);
      continue;
    }
    try {
      const stat = await lstat(join(root, entry.name), { bigint: true });
      if (stat.isDirectory()) continue;
      let bytes = Number(stat.blocks * 512n);
      const inode = `${stat.dev}:${stat.ino}`;
      fileInodes.set(entry.name, inode);
      if (stat.nlink > 1n) {
        const group = links.get(inode);
        if (group) {
          bytes = 0;
          group.remaining--;
        } else {
          links.set(inode, {name: entry.name, remaining: stat.nlink - 1n});
        }
      }
      files.set(entry.name, bytes);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const externalLinks = new Map<string, string>();
  for (const [inode, {name, remaining}] of links) {
    if (remaining > 0n) externalLinks.set(name, inode);
  }
  return { files, directories, fileInodes, device: rootStat.dev, externalLinks };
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
  settled: readonly string[] = SETTLED_AT_FINISH,
): DiskUsageListing {
  const directories = new Map(listing.directories);
  for (const rel of settled) {
    // Absent from the listing: the folder did not exist when du passed its parent (the first
    // capture creates it), so it held nothing the walk counted. A folder still missing now
    // (`null`) is skipped.
    const listed = directories.get(rel) ?? 0;
    const now = directoryBytes(join(root, rel));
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
  return { ...listing, directories };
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
  const { root, listing, fileBytes } = input;
  const total = listing.directories.get("") ?? 0;
  const categories: Array<{ id: StorageCategoryId; bytes: number }> = [];
  let claimed = 0;
  for (const category of STORAGE_CATEGORIES) {
    if (category.id === "other") continue;
    let bytes = 0;
    for (const entry of category.roots) {
      const listed = listing.directories.get(entry);
      bytes += listed ?? (entry.includes("/") ? 0 : fileBytes(join(root, entry)) ?? 0);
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
    measuredAt: input.measuredAt,
    durationMs: input.durationMs,
    totalBytes: total,
    categories,
    pools,
    slotBytes,
    partial: listing.partial,
  };
}

/** Apply a known deletion to the retained walk-only view as well as the live ledger. */
function withoutSlots(measurement: StorageMeasurement, removed: readonly string[]): StorageMeasurement {
  if (!removed.length) return measurement;
  const slotBytes = new Map(measurement.slotBytes);
  const byPool = new Map<string, number>();
  let freed = 0;
  for (const key of removed) {
    const bytes = slotBytes.get(key);
    if (bytes === undefined) continue;
    slotBytes.delete(key);
    freed += bytes;
    const pool = key.split("/")[1]!;
    byPool.set(pool, (byPool.get(pool) ?? 0) + bytes);
  }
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
  private readonly listDirectories: (root: string) => Promise<DiskUsageListing>;
  private readonly directoryBytes: (path: string) => number | null;
  private readonly fileBytes: (path: string) => number | null;
  private readonly readVolume: (root: string) => Promise<Omit<StorageVolume, "checkedAt">>;
  private readonly slotPresent: (path: string) => boolean;
  private readonly now: () => number;

  private ledger: StorageLedger | null = null;
  private pendingUnitWrite: (UnitChanges & {updatedAt: number | null; poolSlotRetries?: string[]}) | null = null;
  private pendingScheduleDeletion = false;
  private restored = false;
  private hasWalkBaseline = false;
  private showingRetainedWalk = false;
  private retainedDirty = false;
  private worktreeInventoryKeys?: Set<string>;
  private worktreeRevision = 0;
  private updatedAt: number | null = null;
  private record: StorageReconcile | null = null;
  private readonly pendingSlotRemovals = new Map<string, number>();
  private pendingListing: (DiskUsageListing & {settledBackupBytes: number}) | null = null;
  private walkMeasurement: StorageMeasurement | null = null;
  private inactiveSlotKeys: string[] = [];
  private reschedule?: (reset: boolean, rejectedStart?: boolean) => void;
  private nextDueAt: number | null = null;
  private baseInterval = STORAGE_BASE_RECONCILE_MS;
  private reconcileStep = 0;
  private get intervalHours() { return STORAGE_RECONCILE_HOURS[this.reconcileStep]!; }
  private get interval() { return this.baseInterval * (this.intervalHours / STORAGE_RECONCILE_HOURS[0]); }

  private queue: StorageUnitQueue;
  private publishTimer?: NodeJS.Timeout;
  private changeTimer?: NodeJS.Timeout;
  private watchedRoot?: string;
  private rotation?: NodeJS.Timeout;
  private inventory?: Promise<void>;
  private retryPoolSlots = new Set<string>();
  private retryPoolSlotsDirty = false;
  private unsized = new Map<string, { measuredAt: number; intervalMs: number }>();
  private counts = {unitWalks: 0, unitWalkMs: 0, partialUnitWalks: 0, failedUnitWalks: 0};

  private continuous = false;
  private watch: Pick<StorageWatch, "state" | "start" | "stop" | "walked">;
  private dirty = new Map<string, PendingChange>();
  private unconfirmed = new Set<string>();

  private wasLive = false;

  private watchTransition(state: WatchState) {
    const lost = this.wasLive;
    this.wasLive = state === "live";
    clearInterval(this.changeTimer);
    if (state !== "live") {
      this.continuous = false;
      this.reconcileStep = 0;
      this.dirty.clear();
      if (lost && this.ledger && !this.stopped) {
        this.rotate(true);
        this.reschedule?.(false);
      }
      if (!this.ledger) this.unconfirmed.clear();
    } else {
      this.changeTimer = setInterval(() => this.checkDirty(), Math.max(100, 1000 / storagePaceDivisor()));
      this.changeTimer.unref();
      const roots = [this.root, this.queue.root];
      const keys = new Set([...this.ledger!.entries()].filter(unit => unit.topLevelDirectory && !isUnitContainer(unit.key)).map(unit => unit.key));
      for (const path of this.deps.leasedUnitPaths?.() ?? []) {
        const key = storageUnitKey(roots, path);
        if (key && isCheckoutUnitKey(key)) keys.add(key);
      }
      const now = this.now();
      const mark = (key: string) => {
        if (!this.dirty.has(key)) this.dirty.set(key, {first: now, latest: now, events: 0, burst: false,
          catchUp: true, unsized: false, unbased: false, unbasedBytes: 0, growthBytes: 0, partial: 0, retryAt: 0});
      };
      for (const key of keys) mark(key);
      const root = this.queue.root;
      void readdir(root, {withFileTypes: true}).then(entries => {
        if (this.watch.state !== "live" || this.stopped || this.queue.root !== root) return;
        for (const entry of entries) if (entry.isDirectory() && !isUnitContainer(entry.name)) mark(entry.name);
      }).catch(() => {});
    }
    this.changed();
  }

  private watchReport(report: ChangeReport) {
    const ledger = this.ledger;
    if (!ledger || this.stopped) return;
    for (const container of report.containers) {
      void refreshUnitInventory(this.queue.root, ledger, false, {
        current: () => this.ledger === ledger && !this.stopped,
        book: (key, bytes, directory) => this.book(key, bytes, directory),
        remove: key => this.removeUnit(key), changed: () => {},
      }, container).catch(() => {});
    }
    for (const [key, estimate] of report.units) {
      const old = this.dirty.get(key);
      const size = ledger.get(key)?.bytes ?? 0;
      const accelerated = resetsChangeInterval(estimate, size);
      this.dirty.set(key, {...estimate, first: old?.first ?? report.postedAt, latest: report.postedAt,
        catchUp: old?.catchUp, clock: old?.clock, partial: old?.partial ?? 0, retryAt: accelerated ? 0 : old?.retryAt ?? 0});
      if (!key.includes("/")) void this.checkRootFile(key, report.postedAt);
    }
    this.checkDirty(report.postedAt);
  }

  private async checkRootFile(key: string, postedAt: number) {
    const root = this.queue.root;
    const stat = await lstat(join(root, key)).catch(() => null);
    if (!stat || stat.isDirectory() || this.queue.root !== root || this.dirty.get(key)?.latest !== postedAt) return;
    if (stat.nlink > 1) await this.refreshInventory();
    else this.book(key, stat.blocks * 512);
    this.measured(key, postedAt);
  }

  private checkDirty(reportedAt = this.now()) {
    if (!this.ledger || !this.dirty.size) return;
    const now = this.now();
    const pace = storagePaceDivisor();
    const thresholds = this.deps.storageThresholds?.();
    const total = this.last?.totalBytes ?? 0;
    const next = thresholds && (total < thresholds.warning ? thresholds.warning : thresholds.limit);
    let estimated = total;
    for (const unit of this.dirty.values()) estimated += Math.max(0, unit.growthBytes + unit.unbasedBytes - unit.partial);
    for (const [key, unit] of this.dirty) {
      const entry = this.ledger.get(key);
      const growth = unit.growthBytes + unit.unbasedBytes;
      const candidate = next !== null && next !== undefined && (unit.burst || unit.unsized || growth > 0 && estimated >= next);
      const reset = unit.catchUp || candidate || resetsChangeInterval(unit, entry?.bytes ?? 0);
      if (!thresholds) unit.clock = undefined;
      if (candidate && unit.events > 0) unit.clock ??= reportedAt;
      if (unit.clock !== undefined && now - unit.clock >= 180_000 / pace && !this.unconfirmed.has(key)) {
        if (unit.unbased || unit.burst || unit.unsized || !entry) this.unconfirmed.add(key);
        else {
          const bytes = entry.bytes + Math.max(0, unit.growthBytes - unit.partial);
          if (bytes !== entry.bytes) {
            this.ledger.set({...entry, bytes, measuredAt: now, source: "bookkeeping"});
            this.refold(key, bytes);
          }
          this.watch.walked(key, unit.latest, "raised");
          unit.growthBytes = unit.partial = 0;
          unit.clock = undefined;
        }
        this.changed();
      }
      let interval = reset ? MIN_UNIT_INTERVAL_MS / pace : entry?.intervalMs ?? 0;
      if (thresholds && next != null && nearStorageThreshold(estimated, next, thresholds.limit)) interval = Math.min(interval, NEAR_LIMIT_INTERVAL_MS / pace);
      if (entry?.intervalMs != null && Math.ceil(interval) < entry.intervalMs && !unit.retryAt) {
        this.ledger.set({...entry, intervalMs: Math.ceil(interval)});
      }
      if (now < unit.retryAt || (now - unit.latest < 30_000 / pace && now - unit.first < MAX_DIRTY_WAIT_MS / pace)) continue;
      if (entry && interval > MIN_UNIT_INTERVAL_MS / pace && now - entry.measuredAt < interval) continue;
      this.queue.request(key, candidate || (unit.catchUp && thresholds) || unit.clock !== undefined || this.unconfirmed.has(key) ? "deadline" : "change");
    }
  }

  private measured(key: string, started: number) {
    this.watch.walked(key, started, "measured");
    const unit = this.dirty.get(key);
    if (!unit || unit.latest <= started) {
      this.dirty.delete(key);
      this.unconfirmed.delete(key);
    } else {
      unit.catchUp = false;
      unit.unbased = true;
      unit.unbasedBytes += unit.growthBytes;
      unit.growthBytes = unit.partial = 0;
      unit.first = unit.latest;
      if (unit.clock !== undefined && unit.clock <= started) {
        this.unconfirmed.delete(key);
        // A later report can still be waiting on this same walk. Preserve
        // its deadline independently of when the earlier walk returned.
        unit.clock = this.deps.storageThresholds?.() && (unit.unsized || unit.burst || unit.unbasedBytes > 0)
          ? unit.latest : undefined;
      }
    }
  }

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

  private backupUnitBytes(root: string, reconciling = false): number | null {
    const path = join(root, DATABASE_BACKUP_UNIT);
    if (this.deps.directoryBytes) return this.deps.directoryBytes(path);
    const links = new Map<string, {remaining: bigint; bytes: number}>();
    let bytes = allocatedTreeBytes(path, links);
    if (bytes === null || !links.size) return bytes;
    // Some names are outside this unit. Preserve du's attribution on a full check.
    if (reconciling) return null;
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

  private removeUnit(key: string) {
    this.dirty.delete(key);
    this.unconfirmed.delete(key);
    this.queue.forget(key);
    this.clearPoolSlotRetry(key);
    this.unsized.delete(key);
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
      this.restored = false;
      this.updatedAt = this.now();
      if (this.pendingListing || this.running) this.pendingSlotRemovals.set(key, this.now());
      if (this.walkMeasurement?.slotBytes.has(key)) this.walkMeasurement = withoutSlots(this.walkMeasurement, [key]);
      this.removeUnit(key);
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
    const near = thresholds && next != null && nearStorageThreshold(total, next, thresholds.limit);
    const cap = near ? NEAR_LIMIT_INTERVAL_MS : (this.watch.state === "live" ? 60 : 15) * 60_000;
    return cap / storagePaceDivisor();
  }

  private finishUnit(key: string, result: UnitResult, started: number) {
    if (!this.ledger) return;
    this.counts.unitWalks++;
    this.counts.unitWalkMs += result.durationMs;
    if (result.kind === "partial") this.counts.partialUnitWalks++;
    if (result.kind === "failed") this.counts.failedUnitWalks++;
    this.restored = false;
    if (result.kind === "gone") { this.removeUnit(key); return; }
    // A release can be the last event for an idle slot. Keep incomplete slot walks
    // eligible at their backed-off interval even after the lease disappears.
    if (result.kind === "ok") {
      this.measured(key, started);
      this.clearPoolSlotRetry(key);
    }
    const previous = this.ledger.get(key);
    const minimum = MIN_UNIT_INTERVAL_MS / storagePaceDivisor();
    const delta = result.kind === "ok" && previous ? Math.abs(previous.bytes - result.bytes) : Infinity;
    const quiet = previous && !significantUnitChange(delta, previous.bytes);
    const oldInterval = this.unsized.get(key)?.intervalMs ?? previous?.intervalMs ?? minimum;
    const intervalMs = Math.ceil(result.kind !== "ok" || quiet ? Math.min(this.intervalCap(), oldInterval * 2) : minimum);
    const measuredAt = this.now();
    const dirty = this.dirty.get(key);
    if (dirty && result.kind !== "ok") {
      dirty.retryAt = measuredAt + intervalMs;
      if (result.kind === "partial") dirty.partial += Math.max(0, result.bytes - (previous?.bytes ?? 0));
    }
    const needsWorktreeSize = this.last?.rebuildingWorktrees && categoryOf(key) === "worktrees" && this.retainedBytes(key) === undefined;
    if ((!previous && result.kind === "failed") || (needsWorktreeSize && result.kind !== "ok")) {
      this.unsized.set(key, {intervalMs, measuredAt});
    } else {
      this.unsized.delete(key);
      const bytes = result.kind === "ok" ? result.bytes : Math.max(this.retainedBytes(key) ?? previous?.bytes ?? 0, "bytes" in result ? result.bytes : 0);
      this.ledger.set({key, bytes, source: "unit-walk", measuredAt, intervalMs, walkMs: result.durationMs,
        topLevelDirectory: !key.includes("/")});
      this.refold(key, bytes);
    }
    // Save a newly owed retry and its interval before a restart can strand an idle slot.
    // Success clears the marker in the same flush that saves the resulting size.
    if (result.kind !== "ok" && isPoolSlotKey(key)) this.savePoolSlotRetry(key);
  }

  private requestDue(key: string, force = false) {
    const entry = this.unsized.get(key) ?? this.ledger?.get(key);
    if (force || !entry || this.now() - entry.measuredAt >= Math.min(this.intervalCap(), entry.intervalMs ?? MIN_UNIT_INTERVAL_MS / storagePaceDivisor())) {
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
    if (!this.ledger || this.inventory) return this.inventory;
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
        if (this.watch.state !== "live" || !ledger.get(key)) this.requestDue(key);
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
    const createWatch = deps.createWatch ?? ((transition, report) => new StorageWatch(transition, report));
    this.watch = createWatch(state => this.watchTransition(state), report => this.watchReport(report));
    this.listDirectories = deps.listDirectories ?? (root => duListing(walkRoot(root), this.ledger !== null));
    this.directoryBytes = deps.directoryBytes ?? allocatedTreeBytes;
    this.fileBytes = deps.fileBytes ?? allocatedBytes;
    this.readVolume = deps.volume ?? volumeOf;
    this.slotPresent = deps.slotPresent ?? slotDirectoryPresent;
    this.now = deps.now ?? Date.now;
    this.queue = new StorageUnitQueue({resolveRoot: () => walkRoot(deps.root), now: this.now, measure: deps.measureUnit ?? measureUnit,
      rank: (key, kind) => {
        const unit = this.dirty.get(key);
        if (unit?.burst || (unit?.unsized || unit?.catchUp) && kind === "deadline") return Number.MAX_SAFE_INTEGER;
        if (unit?.unsized || unit?.catchUp) return Number.MAX_SAFE_INTEGER - 1;
        return unit ? unit.growthBytes + unit.unbasedBytes : 0;
      },
      result: (key, result, started) => this.finishUnit(key, result, started), skipped: key => {
        this.clearPoolSlotRetry(key);
        this.dirty.delete(key);
      },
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
    this.ledger = new StorageLedger(entries);
    this.retryPoolSlots = new Set(this.pendingUnitWrite?.poolSlotRetries ?? this.deps.store?.readPoolSlotRetries() ?? []);
    this.retryPoolSlotsDirty = this.pendingUnitWrite?.poolSlotRetries !== undefined;
    this.record = this.deps.store?.latestReconcile() ?? null;
    const adopted = this.deps.store?.lastAdoption() ?? null;
    const unitUpdate = this.deps.store?.lastUnitUpdate() ?? null;
    const retained = this.deps.store?.readRetainedWalk();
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
      this.rememberWalkStart(this.last.measuredAt - this.last.durationMs);
    } else if (this.restored) {
      this.updatedAt = entries.reduce((at, e) => Math.max(at, e.measuredAt), Math.max(unitUpdate ?? 0, adopted?.finishedAt ?? 0));
      this.last = this.ledger.fold(adopted?.finishedAt ?? this.updatedAt,
        adopted ? adopted.finishedAt - adopted.startedAt : 0, adopted?.partial);
    }
  }

  /** Preserve the displayed walk until a full set of unit sizes can replace it. */
  private retainWalk(measurement: StorageMeasurement, updatedAt: number, listing?: DiskUsageListing, settledBackupBytes = listing?.directories.get(DATABASE_BACKUP_UNIT) ?? 0) {
    if (listing) {
      const units = walkedUnitBytes(listing);
      // The walk combines root files with the root directory's own blocks.
      units.delete("");
      // A partial directory listing can leave a child without its parent.
      for (const [key, value] of units) if (value < 0) units.delete(key);
      // Record the closing sum already included in the displayed walk, including an absent directory.
      units.set(DATABASE_BACKUP_UNIT, settledBackupBytes);
      measurement = {...measurement, retainedUnitBytes: units};
    }
    this.last = measurement;
    this.updatedAt = updatedAt;
    this.hasWalkBaseline = true;
    this.showingRetainedWalk = true;
    this.rememberWalkStart(measurement.measuredAt - measurement.durationMs);
    try {
      this.deps.store?.saveRetainedWalk(measurement, updatedAt);
      return true;
    } catch (error) {
      this.error = `Could not save the retained storage measurement: ${errorMessage(error)}`;
      console.warn(`[mission-control] ${this.error}`);
      return false;
    }
  }

  private recordDuration() {
    return this.record?.finishedAt == null ? null : this.record.finishedAt - this.record.startedAt;
  }

  private async rootFileInventory(root = walkRoot(this.root)) {
    if (this.deps.rootFiles) return {
      files: await this.deps.rootFiles(root), externalLinks: new Map<string, string>(),
      fileInodes: new Map<string, string>(), directories: new Set<string>(),
    };
    return rootInventory(root);
  }

  private savedBaseline() {
    try {
      const retained = this.deps.store?.readRetainedWalk();
      if (retained) return {units: null, retainedBytes: retained.measurement.totalBytes};
      const saved = this.deps.store?.readUnits();
      return saved?.length ? {units: new StorageLedger(saved), retainedBytes: null} : null;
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
      const liveUpdatedAt = this.updatedAt;
      this.restore();
      // Resume any unsaved slot removals. Clearing the old scheduling row is
      // only needed while walk-only mode can accept a walk without a history row.
      this.pendingScheduleDeletion = false;
      if (this.pendingUnitWrite) {
        const pending = this.pendingUnitWrite;
        for (const key of pending.removedKeys) {
          if (!this.pendingSlotRemovals.has(key)) this.pendingSlotRemovals.set(key, pending.updatedAt!);
        }
        this.pendingUnitWrite = null;
      }
      if (this.observedWalk && this.lastMeasureStartedAt !== null) {
        try { this.deps.store?.setScheduleBaseline(this.lastMeasureStartedAt); }
        catch (error) { console.warn("[mission-control] could not save storage schedule", error); }
      }
      const ledger = this.ledger!;
      this.inactiveSlotKeys = [];
      // Walk-only mode never writes units. Apply its observed deletions before
      // publishing the restored fold or importing a retained walk.
      for (const [key, at] of this.pendingSlotRemovals) ledger.remove(key, at);
      if (this.walkMeasurement) {
        this.restored = false;
        this.updatedAt = Math.max(this.updatedAt ?? 0, liveUpdatedAt ?? 0);
      }
      if (this.pendingSlotRemovals.size) {
        this.restored = false;
        for (const at of this.pendingSlotRemovals.values()) this.updatedAt = Math.max(this.updatedAt ?? 0, at);
      }
      if (this.last && this.pendingSlotRemovals.size) {
        if (this.showingRetainedWalk) {
          this.retainWalk(withoutSlots(this.last, [...this.pendingSlotRemovals.keys()]), this.updatedAt!);
        } else {
          this.last = ledger.fold(this.last.measuredAt, this.last.durationMs, this.last.partial);
        }
        try { this.flush(); }
        catch (error) { console.warn("[mission-control] storage ledger flush failed", error); }
      }
      if (this.pendingListing && this.walkMeasurement) {
        // Use the last walk immediately. Its root files have to be sized separately.
        const listing = this.pendingListing;
        const measurement = this.walkMeasurement;
        const retained = this.retainWalk(measurement, Math.max(this.updatedAt ?? 0, measurement.measuredAt), listing, listing.settledBackupBytes);
        importing = this.rootFileInventory(listing.resolvedRoot).then(inventory => {
          if (this.ledger !== ledger || this.pendingListing !== listing || this.running) return;
          const accounted = accountedListing(listing, inventory);
          if (!accounted) return;
          const imported = ledger.copy();
          const startedAt = measurement.measuredAt - measurement.durationMs;
          imported.adopt(accounted, inventory.files, startedAt, measurement.measuredAt);
          const folded = imported.fold(measurement.measuredAt, measurement.durationMs, listing.partial);
          // Import only if the later root inventory reproduces the displayed walk.
          const displayed = this.last!;
          if (folded.totalBytes !== displayed.totalBytes ||
              folded.categories.some((category, i) => category.bytes !== displayed.categories[i]?.bytes)) return;
          this.deps.store?.importRetainedWalk(imported.changedSince(), {
            startedAt, finishedAt: measurement.measuredAt, partial: measurement.partial,
          }, this.updatedAt);
          if (!retained) this.error = null; // The unit transaction saved the measurement.
          imported.markSaved();
          this.ledger = imported;
          this.last = folded;
          this.showingRetainedWalk = false;
          this.reschedule?.(false);
          this.pendingListing = null;
          this.pendingSlotRemovals.clear();
          this.changed();
        }).catch(error => console.warn("[mission-control] storage ledger initialization failed", error));
      } else if (!this.running) {
        this.pendingSlotRemovals.clear();
      }
    } else {
      if (this.retainedDirty && this.last && this.showingRetainedWalk) this.retainWalk(this.last, this.updatedAt ?? this.now());
      this.retainedDirty = false;
      this.inactiveSlotKeys = [...(this.last?.slotBytes.keys() ?? [])];
      const changes = this.ledger!.changedSince();
      if (changes.changed.length || changes.removedKeys.length || this.retryPoolSlotsDirty) {
        this.pendingUnitWrite = {...changes, updatedAt: this.updatedAt,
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
    this.reschedule?.(true);
    this.changed();
    return importing;
  }

  listReconciles() { return this.deps.store?.listReconciles(200) ?? []; }

  private finishDeactivation() {
    try {
      this.flushPendingUnits();
    } finally {
      if (this.pendingScheduleDeletion) {
        this.deps.store?.setScheduleBaseline(null);
        this.pendingScheduleDeletion = false;
      }
    }
  }

  private flushPendingUnits() {
    const pending = this.pendingUnitWrite;
    if (!pending) return;
    this.deps.store?.writeUnits(pending.changed, pending.removedKeys, pending.updatedAt, pending.poolSlotRetries);
    this.pendingUnitWrite = null;
  }

  private flush() {
    if (!this.ledger || !this.deps.store) return;
    if (this.retainedDirty && this.showingRetainedWalk && this.last) {
      this.deps.store.saveRetainedWalk(this.last, this.updatedAt ?? this.now());
      this.retainedDirty = false;
    }
    const { changed, removedKeys } = this.ledger.changedSince();
    this.deps.store.writeUnits(changed, removedKeys, this.updatedAt, this.retryPoolSlotsDirty ? [...this.retryPoolSlots] : undefined);
    this.retryPoolSlotsDirty = false;
    this.ledger.markSaved();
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
    const direct = storageUnitKey([this.root, this.queue.root], path);
    if (direct !== null && sizes.has(direct)) return sizes.get(direct)!;
    try {
      const roots = [this.queue.root];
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
      tracking: { mode: this.ledger ? "ledger" : "walk-only", restored: this.restored, watcher: this.watch.state, pendingUnits: this.ledger ? this.queue.count : 0, unconfirmedUnits: this.unconfirmed.size },
      reconcile: this.record && {
        startedAt: this.record.startedAt, finishedAt: this.record.finishedAt, durationMs: this.recordDuration(),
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

  private finishWalkHistory(id: number | undefined, row: ScheduledReconcile, adoption?: ReconcileAdoption) {
    row.detail.watcher = this.watch.state;
    const small = row.absDriftBytes !== null && row.absDriftBytes < RECONCILE_DRIFT_LIMIT_BYTES
      && row.absDriftBytes < (row.walkedBytes ?? 0) * RECONCILE_DRIFT_LIMIT_FRACTION;
    this.reconcileStep = adoption && this.continuous && small && row.outcome === "complete"
      ? Math.min(this.reconcileStep + 1, STORAGE_RECONCILE_HOURS.length - 1) : 0;
    this.continuous = this.watch.state === "live";
    row.detail.nextIntervalMs = this.interval;
    row.detail.nextIntervalHours = this.intervalHours;
    if (id !== undefined) {
      this.writeWalkHistory(() => {
        this.deps.store!.finishReconcile(id, row, adoption);
        try { this.deps.reconciled?.(id, row); }
        catch (error) { console.warn("[mission-control] storage telemetry capture failed", error); }
      });
    }
  }

  /** Start a measurement, or join the one already running. Never rejects. */
  measure(trigger: StorageReconcile["trigger"] = "manual"): Promise<void> {
    if (this.running) return this.running;
    if (this.stopped) return Promise.resolve();
    const started = this.now();
    const startedWithLedger = this.ledger !== null;
    const previouslyRemoved = new Map(this.pendingSlotRemovals);
    this.running = (async () => {
      const start = {startedAt: started, trigger, watcher: this.watch.state, nextIntervalMs: this.interval, nextIntervalHours: this.intervalHours};
      const row = unfinishedReconcile(start);
      if (this.ledger) {
        Object.assign(row.detail, this.counts);
        this.counts = {unitWalks: 0, unitWalkMs: 0, partialUnitWalks: 0, failedUnitWalks: 0};
      }
      let attemptId: number | undefined;
      let launched = false;
      let adoptionWrite: ReconcileAdoption | undefined;
      console.info(`[mission-control] storage walk started trigger=${trigger} started_at=${started}`);
      this.ledger?.beginWalk();
      try {
        const store = this.deps.store;
        if (store) {
          attemptId = this.writeWalkHistory(() => store.appendReconcile(start, this.ledger !== null));
          if (attemptId === undefined) this.writeWalkHistory(() => this.saveUnrecordedStart(started));
        }
        this.lastMeasureStartedAt = started;
        this.observedWalk = true;
        launched = true;
        this.record = { ...row };
        const listing = await this.listDirectories(this.deps.root);
        const walkFinished = this.now();
        row.walkedBytes = listing.directories.get("") ?? 0;
        const saved = this.ledger ? undefined : this.savedBaseline();
        let inventory;
        let inventoryError: string | undefined;
        if (this.ledger || saved?.units) {
          try {
            inventory = await this.rootFileInventory(listing.resolvedRoot);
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
        const accounted = inventory && accountedListing(listing, inventory);
        const adoption = this.ledger && canPersist && accounted ? candidate : null;
        const root = listing.resolvedRoot ?? this.root;
        const backupPath = join(root, "backups/database");
        const backupBytes = adoption ? this.backupUnitBytes(root, true) : null;
        const counters = row.detail;
        row.finishedAt = finished;
        row.ledgerBytes = baseline?.retainedBytes ?? (candidate && !candidate.entries().next().done ? candidate.fold().totalBytes : null);
        if (candidate && accounted && inventory) {
          // Keep history relative to du, but settle backup allocation alongside the live copy list.
          const { driftBytes, absDriftBytes, ...detail } = candidate.adopt(accounted, inventory.files, started, finished, backupBytes);
          row.detail = { ...row.detail, ...detail, adoptedUnits: adoption ? detail.adoptedUnits : 0 };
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
        if (inventoryError !== undefined) throw new Error(inventoryError);
        // A plain walk can supply the walk-only view after deactivation. Reuse
        // the closing allocation when adoption already measured this directory.
        const rootFilesFirst = listing.traversal === "root-files-first";
        const settled = rootFilesFirst ? accounted ?? listing : settleListing(listing, root, path =>
          path === backupPath && adoption ? backupBytes : this.directoryBytes(path));
        const measurement = rootFilesFirst && !this.ledger ? null : measurementFrom({
          root, listing: settled, fileBytes: this.fileBytes, measuredAt: finished, durationMs: duration,
        });
        if ((startedWithLedger || this.ledger) && listing.resolvedRoot && listing.resolvedRoot !== this.queue.refreshRoot()) {
          // The listing belongs in history, but its drift is unrelated to this home.
          row.detail = counters;
          row.driftBytes = row.absDriftBytes = null;
          throw new Error("The state directory target changed during the storage check.");
        }
        row.outcome = listing.partial ? "partial" : "complete";
        if (adoption) adoptionWrite = {...adoption.changedSince(), partial: listing.partial};
        this.finishWalkHistory(attemptId, row, adoptionWrite);
        row.detail.adopted = Boolean(adoptionWrite);
        this.record = row;
        this.error = null;
        // History describes the walk that ran. A root-files-first result cannot
        // replace the last plain-du figures, even if the flag changed mid-walk.
        if (!measurement) return;
        if (this.ledger && !listing.walkOnly && inventory && !accounted) {
          // Keep the previous ledger and age. Only a plain traversal can
          // also supply the fallback for walk-only mode.
          if (!rootFilesFirst) this.walkMeasurement = withoutSlots(measurement, [...this.pendingSlotRemovals.keys()]);
          this.pendingListing = null;
          return;
        }
        this.queue.refreshRoot(this.ledger ? undefined : listing.resolvedRoot);
        this.pendingListing = rootFilesFirst ? null : {...listing, settledBackupBytes: settled.directories.get(DATABASE_BACKUP_UNIT) ?? 0};
        // A newer walk can measure a newly allocated slot at the same path.
        for (const [key, at] of previouslyRemoved) {
          if (this.pendingSlotRemovals.get(key) === at && (!listing.partial || listing.directories.has(key))) {
            this.pendingSlotRemovals.delete(key);
          }
        }
        const observed = withoutSlots(measurement, [...this.pendingSlotRemovals.keys()]);
        if (!rootFilesFirst) this.walkMeasurement = observed;
        this.last = observed;
        if (adoption) {
          for (const entry of adoptionWrite!.changed) {
            if (entry !== this.ledger?.get(entry.key) && entry.source === "reconcile") this.measured(entry.key, started);
          }
          for (const key of adoptionWrite!.removedKeys) {
            this.dirty.delete(key);
            this.unconfirmed.delete(key);
          }
          adoption.markSaved();
          this.ledger = adoption;
          const folded = adoption.fold(finished, duration, listing.partial);
          this.last = folded;
          this.pendingListing = null;
          this.pendingSlotRemovals.clear();
          if (this.walkMeasurement) {
            const vanished = [...this.walkMeasurement.slotBytes.keys()].filter(key => !folded.slotBytes.has(key));
            this.walkMeasurement = withoutSlots(this.walkMeasurement, vanished);
          }
          this.updatedAt = finished;
          this.restored = false;
          this.hasWalkBaseline = true;
          this.showingRetainedWalk = false;
        } else if (this.ledger) {
          // The flag can turn on while a walk-only du is still running.
          this.retainWalk(observed, finished, settled);
          this.restored = false;
        }
      } catch (error) {
        this.error = errorMessage(error);
        console.warn(`[mission-control] storage measurement failed: ${this.error}`);
        if (this.record !== row && (attemptId !== undefined || !this.deps.store)) {
          row.finishedAt ??= this.now();
          // A failed adoption rolls back the history update too. Finalize the
          // same attempt with the walk's observations and no unit writes.
          if (adoptionWrite) {
            row.detail = {...row.detail, adopted: false, adoptedUnits: 0, adoptionError: this.error};
          }
          try {
            this.finishWalkHistory(attemptId, row);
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

  /**
   * Drop measured slots that are gone from disk, so a cleanup shows in the totals at once
   * instead of at the next measurement. Only ever lowers the numbers; a slot created since the
   * measurement is counted by the next one.
   */
  forgetRemovedSlots(): void {
    const last = this.last;
    const keys = new Set([...(last?.slotBytes.keys() ?? []), ...this.inactiveSlotKeys.filter(key => !this.pendingSlotRemovals.has(key))]);
    const removed = [...keys].filter(key => !this.slotPresent(join(this.root, key)));
    if (!removed.length) return;
    const now = this.now();
    if (this.ledger) {
      this.updatedAt = now;
      this.restored = false;
    }
    for (const key of removed) {
      this.dirty.delete(key);
      this.unconfirmed.delete(key);
      this.ledger?.remove(key, now);
      if (!this.ledger || this.pendingListing || this.running) this.pendingSlotRemovals.set(key, now);
    }
    if (this.walkMeasurement) this.walkMeasurement = withoutSlots(this.walkMeasurement, removed);
    if (last && this.showingRetainedWalk) {
      this.retainWalk(withoutSlots(last, removed), now);
    } else if (this.ledger && last && !this.pendingListing) {
      this.last = this.ledger.fold(last.measuredAt, last.durationMs, last.partial);
    } else {
      this.last = this.walkMeasurement;
    }
    this.changed();
  }

  private schedulingBaseline(boot: number) {
    if (this.observedWalk) return this.lastMeasureStartedAt;
    const floor = this.inheritedBaseline ?? (this.deps.newStateDatabase ? null : boot);
    return floor === null ? this.lastMeasureStartedAt : Math.max(floor, this.lastMeasureStartedAt ?? floor);
  }

  /** Begin the schedule. Returns the function that stops it. */
  start(schedule: { firstMeasureMs: number; measureEveryMs: number; volumeEveryMs: number }): () => void {
    this.baseInterval = schedule.measureEveryMs;
    this.reconcileStep = 0;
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
        clearInterval(this.rotation);
        clearInterval(flushLoop);
        if (!this.ledger) this.watch.stop();
        if (this.ledger) {
          this.watchedRoot = this.queue.refreshRoot();
          this.watch.start(this.watchedRoot);
          this.backupsChanged();
          // A restored release can still have the long interval from its last leased size.
          for (const key of this.retryPoolSlots) this.queue.request(key, "change");
          void this.refreshInventory(true);
          let firstRotation = true;
          this.rotation = setInterval(() => {
            const root = this.queue.refreshRoot();
            if (root !== this.watchedRoot) {
              this.watch.stop();
              this.watchedRoot = root;
              this.watch.start(root);
            }
            if (this.watch.state === "live") {
              for (const key of this.retryPoolSlots) this.requestDue(key);
              return;
            }
            this.rotate(firstRotation);
            firstRotation = false;
          }, Math.max(1, 60_000 / storagePaceDivisor()));
          this.rotation.unref();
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
    void this.checkVolume(false);
    const volumeLoop = setInterval(() => void this.checkVolume(), schedule.volumeEveryMs);
    volumeLoop.unref?.();
    return () => {
      if (this.stopped) return;
      this.stopped = true;
      this.watch.stop();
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
        if (this.ledger) this.flush();
        else this.flushPendingUnits();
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
