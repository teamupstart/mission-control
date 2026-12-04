import { categoryOf } from "./storage-ledger.ts";
import { isPoolSlotKey, POOLS_ROOT } from "./storage-unit-key.ts";
import type { StorageMeasurement } from "./storage-usage.ts";

/** A walk whose total is known but whose allocations could not all be adopted as ledger rows. */
export class RetainedStorageWalk {
  private inventoryKeys?: Set<string>;
  private revision = 0;
  dirty = false;

  constructor(public measurement: StorageMeasurement) {}

  static restore(measurement: StorageMeasurement) {
    if (measurement.rebuildingWorktrees && measurement.retainedUnitBytes) {
      // An interrupted Phase 1 upgrade needs fresh measurements of all current siblings.
      for (const key of measurement.retainedUnitBytes.keys()) {
        if (categoryOf(key) === "worktrees") measurement.retainedUnitBytes.delete(key);
      }
    }
    return new RetainedStorageWalk(measurement);
  }

  bytes(key: string) {
    return isPoolSlotKey(key) ? this.measurement.slotBytes.get(key) ?? 0 : this.measurement.retainedUnitBytes?.get(key);
  }

  rebuilding(key: string) {
    return this.measurement.rebuildingWorktrees && categoryOf(key) === "worktrees";
  }

  touched(key: string) {
    if (this.rebuilding(key)) {
      this.revision++;
      this.inventoryKeys?.add(key);
    }
  }

  beginInventory() {
    if (!this.measurement.rebuildingWorktrees) return;
    this.inventoryKeys = undefined;
    const revision = this.revision;
    const stale = () => this.measurement.rebuildingWorktrees === true && this.revision !== revision;
    return {
      stale,
      finish: (keys: Set<string>) => {
        if (stale() || !this.measurement.rebuildingWorktrees) return false;
        this.inventoryKeys = keys;
        return this.finishRebuild();
      },
    };
  }

  private finishRebuild() {
    const last = this.measurement;
    const keys = this.inventoryKeys;
    if (!keys || !last.retainedUnitBytes) return false;
    let bytes = 0;
    for (const key of keys) {
      const size = last.retainedUnitBytes.get(key);
      if (size === undefined) return false;
      bytes += size;
    }
    for (const key of last.retainedUnitBytes.keys()) {
      if (categoryOf(key) === "worktrees" && !keys.has(key)) last.retainedUnitBytes.delete(key);
    }
    const previous = last.categories.find(category => category.id === "worktrees")!.bytes;
    this.measurement = {...last, rebuildingWorktrees: undefined, totalBytes: last.totalBytes + bytes - previous,
      categories: last.categories.map(category => category.id === "worktrees" ? {...category, bytes} : category)};
    this.inventoryKeys = undefined;
    this.dirty = true;
    return true;
  }

  /** Record the unit contribution. Only a changed display advances the published timestamp. */
  update(key: string, bytes: number | null): boolean {
    const last = this.measurement;
    const next = bytes ?? 0;
    const previous = this.bytes(key);
    const delta = next - (previous ?? next);
    const units = last.retainedUnitBytes ?? new Map<string, number>();
    // Older snapshots lack some contributions. Anchor the first observation without charging it twice.
    if (units.get(key) !== next) this.dirty = true;
    units.set(key, next);
    this.measurement = {...last, retainedUnitBytes: units};
    if (this.rebuilding(key)) return this.finishRebuild();
    const [root, pool] = key.split("/");
    const slot = isPoolSlotKey(key);
    if (!delta && !(slot && last.slotBytes.has(key) !== (bytes !== null))) return false;
    const category = categoryOf(key);
    const slotBytes = new Map(last.slotBytes);
    const pools = new Map(last.pools.map(pool => [pool.name, pool.bytes]));
    if (root === POOLS_ROOT && pool) {
      pools.set(pool, Math.max(0, (pools.get(pool) ?? 0) + delta));
      if (slot && bytes === null) slotBytes.delete(key);
      else if (slot && bytes !== null) slotBytes.set(key, bytes);
    }
    this.measurement = {...this.measurement, totalBytes: Math.max(0, last.totalBytes + delta), slotBytes,
      categories: last.categories.map(c => c.id === category ? {...c, bytes: Math.max(0, c.bytes + delta)} : c),
      pools: Array.from(pools, ([name, size]) => ({name, bytes: size})).sort((a,b) => b.bytes - a.bytes || a.name.localeCompare(b.name))};
    this.dirty = true;
    return true;
  }
}
