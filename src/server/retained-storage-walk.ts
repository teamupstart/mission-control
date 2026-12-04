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
    const view = new RetainedStorageWalk(measurement);
    // An interrupted Phase 1 upgrade needs fresh measurements of all current siblings.
    view.invalidateWorktreeInventory();
    return view;
  }

  invalidateWorktreeInventory() {
    const last = this.measurement;
    if (!last.rebuildingWorktrees) return false;
    this.inventoryKeys = undefined;
    this.revision++;
    if (last.retainedUnitBytes) {
      const units = new Map(last.retainedUnitBytes);
      for (const key of units.keys()) if (categoryOf(key) === "worktrees") units.delete(key);
      this.measurement = {...last, retainedUnitBytes: units};
    }
    return true;
  }

  bytes(key: string) {
    const known = this.measurement.retainedUnitBytes?.get(key);
    return isPoolSlotKey(key) ? this.measurement.slotBytes.get(key) ?? known : known;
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
    const units = new Map(last.retainedUnitBytes);
    for (const key of units.keys()) {
      if (categoryOf(key) === "worktrees" && !keys.has(key)) units.delete(key);
    }
    const previous = last.categories.find(category => category.id === "worktrees")!.bytes;
    this.measurement = {...last, retainedUnitBytes: units, rebuildingWorktrees: undefined, totalBytes: last.totalBytes + bytes - previous,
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
    // Older snapshots lack some contributions. Anchor the first observation without charging it twice.
    if (last.retainedUnitBytes?.get(key) !== next) {
      const units = new Map(last.retainedUnitBytes);
      units.set(key, next);
      this.measurement = {...last, retainedUnitBytes: units};
      this.dirty = true;
    }
    if (this.rebuilding(key)) return this.finishRebuild();
    const [root, pool] = key.split("/");
    const slot = isPoolSlotKey(key);
    if (!delta && !(slot && last.slotBytes.has(key) !== (bytes !== null))) return false;
    const category = categoryOf(key);
    const slotBytes = new Map(last.slotBytes);
    const pools = new Map(last.pools.map(pool => [pool.name, pool.bytes]));
    let reclassified = 0;
    if (root === POOLS_ROOT && pool) {
      pools.set(pool, Math.max(0, (pools.get(pool) ?? 0) + delta));
      if (slot && bytes === null) slotBytes.delete(key);
      else if (slot && bytes !== null) slotBytes.set(key, bytes);
      if (slot && previous === undefined && next > 0) {
        // A total-only walk may have placed these blocks in Other. Attribute
        // only what the retained pool and category do not already account for.
        let knownPool = last.retainedUnitBytes?.get(`${root}/${pool}`) ?? 0;
        for (const [name, size] of slotBytes) if (name.split("/")[1] === pool) knownPool += size;
        pools.set(pool, Math.max(pools.get(pool) ?? 0, knownPool));
        let knownCategory = last.retainedUnitBytes?.get(root) ?? 0;
        for (const size of pools.values()) knownCategory += size;
        const accounted = last.categories.find(c => c.id === category)?.bytes ?? 0;
        const other = last.categories.find(c => c.id === "other")?.bytes ?? 0;
        reclassified = Math.min(other, Math.max(0, knownCategory - accounted));
      }
    }
    this.measurement = {...this.measurement, totalBytes: Math.max(0, last.totalBytes + delta), slotBytes,
      categories: last.categories.map(c => {
        if (c.id === category) return {...c, bytes: Math.max(0, c.bytes + delta + reclassified)};
        if (c.id === "other" && reclassified) return {...c, bytes: c.bytes - reclassified};
        return c;
      }),
      pools: Array.from(pools, ([name, size]) => ({name, bytes: size})).sort((a,b) => b.bytes - a.bytes || a.name.localeCompare(b.name))};
    this.dirty = true;
    return true;
  }
}
