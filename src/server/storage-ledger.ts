import { STORAGE_CATEGORIES, type StorageCategoryId } from "@shared/storage-health.ts";
import type { DiskUsageListing, StorageMeasurement } from "./storage-usage.ts";
import { POOLS_ROOT, isPoolSlotKey, storageUnitKey } from "./storage-unit-key.ts";

export interface StorageUnit {
  key: string;
  bytes: number;
  measuredAt: number;
  source: "reconcile" | "unit-walk" | "bookkeeping";
  walkMs: number | null;
  intervalMs: number | null;
  /** The walk saw this key as a top-level directory, even if it later disappears. */
  topLevelDirectory?: boolean;
}

export function categoryOf(key: string): StorageCategoryId {
  return STORAGE_CATEGORIES.find(category => category.roots.some(root => key === root || key.startsWith(root + "/")))?.id ?? "other";
}

export function walkedUnitBytes(listing: DiskUsageListing) {
  const walked = new Map<string, number>();
  for (const [key, bytes] of listing.directories) {
    if (storageUnitKey(["/"], "/" + key) === key) walked.set(key, bytes);
  }
  // Subtract inclusive child totals from each container, independently of listing order.
  for (const [key, bytes] of listing.directories) {
    if (!key || !walked.has(key)) continue;
    const parent = key.split("/").slice(0, -1).join("/");
    walked.set(parent, (walked.get(parent) ?? 0) - bytes);
  }
  return walked;
}

export class StorageLedger {
  private units: Map<string, StorageUnit>;
  private removed = new Map<string, number>();
  private touchedDuringWalk: Set<string> | null = null;
  private dirty = new Set<string>();

  constructor(entries: StorageUnit[] = []) {
    this.units = new Map(entries.map(entry => [entry.key, entry]));
  }

  /** Stage adoption separately so a rejected SQLite transaction cannot change live units. */
  copy() {
    const copy = new StorageLedger();
    copy.units = new Map(this.units);
    copy.dirty = new Set(this.dirty);
    copy.removed = new Map(this.removed);
    copy.touchedDuringWalk = this.touchedDuringWalk && new Set(this.touchedDuringWalk);
    return copy;
  }

  get(key: string) { return this.units.get(key); }

  entries() { return this.units.values(); }

  set(entry: StorageUnit) {
    this.touchedDuringWalk?.add(entry.key);
    const previous = this.units.get(entry.key);
    this.units.set(entry.key, entry.topLevelDirectory === undefined && previous?.topLevelDirectory
      ? { ...entry, topLevelDirectory: true } : entry);
    this.removed.delete(entry.key);
    this.dirty.add(entry.key);
  }

  remove(key: string, at: number) {
    this.units.delete(key);
    this.removed.set(key, at);
    this.dirty.add(key);
  }

  changedSince() {
    const changed: StorageUnit[] = [];
    const removedKeys: string[] = [];
    for (const key of this.dirty) {
      const entry = this.units.get(key);
      if (entry) changed.push(entry);
      else removedKeys.push(key);
    }
    return { changed, removedKeys };
  }

  markSaved() { this.dirty.clear(); }
  beginWalk() {
    this.removed.clear();
    this.touchedDuringWalk = new Set();
  }

  endWalk() {
    this.removed.clear();
    this.touchedDuringWalk = null;
  }

  fold(measuredAt = 0, durationMs = 0, partial: string | null = null): StorageMeasurement {
    const sums = new Map<StorageCategoryId, number>();
    const pools = new Map<string, number>();
    const slotBytes = new Map<string, number>();
    let totalBytes = 0;
    for (const { key, bytes } of this.entries()) {
      totalBytes += bytes;
      const category = categoryOf(key);
      sums.set(category, (sums.get(category) ?? 0) + bytes);
      const [prefix, pool] = key.split("/");
      if (prefix !== POOLS_ROOT || !pool) continue;
      pools.set(pool, (pools.get(pool) ?? 0) + bytes);
      if (isPoolSlotKey(key)) slotBytes.set(key, bytes);
    }
    return { measuredAt, durationMs, partial, totalBytes, slotBytes,
      categories: STORAGE_CATEGORIES.map(({ id }) => ({ id, bytes: sums.get(id) ?? 0 })),
      pools: Array.from(pools, ([name, bytes]) => ({ name, bytes }))
        .sort((a,b) => b.bytes - a.bytes || a.name.localeCompare(b.name)),
    };
  }

  /** rootFiles includes the root directory's own allocated bytes under the empty key. */
  adopt(listing: DiskUsageListing, rootFiles: ReadonlyMap<string, number>, started: number, finished = started, backupBytes: number | null = null) {
    const touched = this.touchedDuringWalk;
    this.touchedDuringWalk = null;
    const walked = walkedUnitBytes(listing);
    // du reports the root files and directory blocks together. A later lstat
    // can give different sizes, e.g. when the database grows during the walk.
    let inventoriedRootBytes = 0;
    const walkedRootBytes = walked.get("") ?? 0;
    for (const [key, bytes] of rootFiles) {
      // A file that replaced a walked directory was outside du's root remainder.
      if (key === "" || !walked.has(key)) inventoriedRootBytes += bytes;
    }
    const compareRootTogether = rootFiles.has("") && walkedRootBytes !== inventoriedRootBytes;
    let savedRootBytes = 0;
    let rootGroupComparable = true;
    let driftBytes = 0;
    let absDriftBytes = 0;
    let keptUnits = 0;
    let adoptedUnits = 0;
    const byCategory: Partial<Record<StorageCategoryId, number>> = {};
    const differences: { key: string; bytes: number }[] = [];
    const keys = new Set([...walked.keys(), ...rootFiles.keys(), ...this.units.keys()]);
    const backupKey = "backups/database";
    if (backupBytes !== null) keys.add(backupKey);
    for (const key of keys) {
      const previous = this.units.get(key);
      const directoryBytes = key === "" ? undefined : walked.get(key);
      const slash = key.indexOf("/");
      const parentIsFile = slash !== -1 && rootFiles.has(key.slice(0, slash));
      const closingBackup = key === backupKey ? backupBytes : null;
      const adoptedBytes = parentIsFile ? undefined : closingBackup ?? rootFiles.get(key) ?? walked.get(key);
      // Compare the directory and its children as walked, even if the ledger
      // will now adopt a replacement file and drop its former descendants.
      // When only the root aggregate is comparable, a saved directory's
      // walked size comes exclusively from du, even if lstat now finds a file.
      const observedBytes = closingBackup !== null || (compareRootTogether && previous?.topLevelDirectory)
        ? directoryBytes : directoryBytes ?? adoptedBytes;
      const file = key !== "" && rootFiles.has(key);
      // A known directory never contributes to the walked root-file remainder.
      const inRootGroup = compareRootTogether && !previous?.topLevelDirectory && directoryBytes === undefined &&
        (rootFiles.has(key) || (observedBytes === undefined && slash === -1));
      if (touched?.has(key) || (previous && previous.measuredAt > started) || (this.removed.get(key) ?? -1) >= started ||
        (listing.partial && previous && (adoptedBytes === undefined || (listing.unreadable?.has(key) && adoptedBytes < previous.bytes)))) {
        if (!file) keptUnits++;
        if (inRootGroup) rootGroupComparable = false;
        continue;
      }
      if (closingBackup !== null && closingBackup !== (directoryBytes ?? 0)) keptUnits++;
      else if (!file) adoptedUnits++;
      const delta = (observedBytes ?? 0) - (previous?.bytes ?? 0);
      if (inRootGroup) {
        savedRootBytes += previous?.bytes ?? 0;
      } else if (delta) {
        const category = categoryOf(key);
        byCategory[category] = (byCategory[category] ?? 0) + delta;
        differences.push({ key, bytes: delta });
        driftBytes += delta;
        absDriftBytes += Math.abs(delta);
      }
      if (adoptedBytes === undefined) this.remove(key, finished);
      else this.set({ key, bytes: adoptedBytes, measuredAt: finished, source: "reconcile",
        topLevelDirectory: key !== "" && slash === -1 && !file,
        walkMs: previous?.walkMs ?? null, intervalMs: previous?.intervalMs ?? null });
    }
    if (compareRootTogether && rootGroupComparable) {
      // Compare the saved root group to du's remainder. Only the total is
      // attributable to the walk when the closing inventory disagrees.
      const delta = walkedRootBytes - savedRootBytes;
      driftBytes += delta;
      absDriftBytes += Math.abs(delta);
    }
    const keptDeltaBytes = this.fold().totalBytes - (listing.directories.get("") ?? 0);
    return { driftBytes, absDriftBytes, adoptedUnits, keptUnits, keptDeltaBytes, byCategory,
      topUnits: differences.sort((a,b) => Math.abs(b.bytes) - Math.abs(a.bytes)).slice(0,5) };
  }
}
