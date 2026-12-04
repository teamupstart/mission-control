import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { StorageCategoryUsageSchema, StoragePoolUsageSchema, StorageReconcileSchema, type StorageReconcile } from "@shared/storage-health.ts";
import type { StorageUnit } from "./storage-ledger.ts";
import type { StorageMeasurement } from "./storage-usage.ts";

const count = z.number().int().nonnegative();
const savedMeasurement = z.object({
  resolvedRoot: z.string().optional(), measuredAt: count, durationMs: count, totalBytes: count, partial: z.string().nullable(),
  categories: z.array(StorageCategoryUsageSchema), pools: z.array(StoragePoolUsageSchema),
  exclusiveSlots: z.array(z.string()).optional(),
  slotBytes: z.array(z.tuple([z.string(), count])).transform(entries => new Map(entries)),
});

export type UnitChanges = { changed: StorageUnit[]; removedKeys: string[] };

type Adoption = { resolvedRoot?: string; startedAt: number; finishedAt: number; partial?: string | null };
export type ReconcileResult =
  | ({kind: "adopt"} & UnitChanges & Pick<Adoption, "partial" | "resolvedRoot">)
  | {kind: "retain"; measurement: StorageMeasurement};

type WalkStart = Pick<StorageReconcile, "startedAt" | "trigger"> & { nextIntervalMs: number };
type WalkCompletion = Omit<StorageReconcile, "startedAt" | "trigger">;

export function completedReconcile<T extends WalkCompletion>(row: T, result?: ReconcileResult) {
  const adopted = result?.kind === "adopt";
  return {...row, detail: {...row.detail, adopted, adoptedUnits: adopted ? row.detail.adoptedUnits : 0}};
}

export function unfinishedReconcile({startedAt, trigger, nextIntervalMs}: WalkStart): StorageReconcile {
  return {
    startedAt, trigger, finishedAt: null, outcome: "failed", walkedBytes: null, ledgerBytes: null,
    driftBytes: null, absDriftBytes: null,
    detail: { adopted: false, adoptedUnits: 0, keptUnits: 0, keptDeltaBytes: 0, byCategory: {}, topUnits: [],
      unitWalks: 0, unitWalkMs: 0, failedUnitWalks: 0, partialUnitWalks: 0, watcher: "off", nextIntervalMs },
  };
}

export interface LedgerStore {
  readRetainedWalk(): { measurement: StorageMeasurement; updatedAt: number } | null;
  saveRetainedWalk(measurement: StorageMeasurement, updatedAt: number): void;
  readUnits(): StorageUnit[];
  lastUnitUpdate(): number | null;
  writeUnits(changed: StorageUnit[], removedKeys: string[], updatedAt?: number | null): void;
  importRetainedWalk(changes: UnitChanges, adoption: Adoption, updatedAt: number | null): void;
  scheduleBaseline(owner?: "current" | "previous"): number | null;
  setScheduleBaseline(start: number | null, state?: "active" | "handoff"): void;
  appendReconcile(start: WalkStart, ledgerEnabled?: boolean): number;
  finishReconcile(id: number, record: WalkCompletion, result?: ReconcileResult): StorageReconcile;
  latestReconcile(): StorageReconcile | null;
  lastAdoption(): Adoption | null;
  listReconciles(limit: number): StorageReconcile[];
}

export class StorageLedgerStore implements LedgerStore {
  constructor(private db: DatabaseSync, private generations: {current: string; previous: string | null}) {}

  readRetainedWalk() {
    const row = this.db.prepare("SELECT updated_at, measurement_json FROM storage_retained_walk WHERE singleton=1").get();
    if (!row) return null;
    const {exclusiveSlots, ...saved} = savedMeasurement.parse(JSON.parse(String(row.measurement_json)));
    // Older snapshots did not record which slot charges might be shared.
    const exclusive = new Set(exclusiveSlots);
    const measurement = {...saved, uncertainSlots: [...saved.slotBytes.keys()].filter(key => !exclusive.has(key))};
    return {measurement, updatedAt: Number(row.updated_at)};
  }

  saveRetainedWalk(measurement: StorageMeasurement, updatedAt: number) {
    const {uncertainSlots, ...figures} = measurement;
    const uncertain = new Set(uncertainSlots ?? measurement.slotBytes.keys());
    const exclusiveSlots = [...measurement.slotBytes.keys()].filter(key => !uncertain.has(key));
    const json = JSON.stringify({...figures, exclusiveSlots, slotBytes: [...measurement.slotBytes]});
    this.db.prepare("INSERT OR REPLACE INTO storage_retained_walk (singleton, updated_at, measurement_json) VALUES (1, ?, ?)").run(updatedAt, json);
  }

  readUnits(): StorageUnit[] {
    const rows = this.db.prepare(`SELECT key, bytes, measured_at AS measuredAt, source,
      walk_ms AS walkMs, interval_ms AS intervalMs, d.key IS NOT NULL AS is_directory, s.key IS NOT NULL AS exclusive
      FROM storage_units LEFT JOIN storage_top_level_directories d USING (key) LEFT JOIN storage_exclusive_slots s USING (key)`).all();
    return rows.map(({is_directory, exclusive, ...unit}) => ({...unit, topLevelDirectory: Boolean(is_directory), ...(exclusive ? {exclusiveSlot: true} : {})})) as unknown as StorageUnit[];
  }

  lastUnitUpdate() {
    const row = this.db.prepare("SELECT updated_at FROM storage_ledger_update WHERE singleton=1").get();
    return row ? Number(row.updated_at) : null;
  }

  writeUnits(changed: StorageUnit[], removedKeys: string[], updatedAt?: number | null) {
    if (!changed.length && !removedKeys.length) return;
    this.transaction(() => {
      this.applyChanges(changed, removedKeys);
      this.saveUpdateTime(updatedAt);
    });
  }

  importRetainedWalk(changes: UnitChanges, adoption: Adoption, updatedAt: number | null) {
    this.transaction(() => {
      this.applyChanges(changes.changed, changes.removedKeys);
      this.saveAdoption(adoption);
      this.saveUpdateTime(updatedAt);
    });
  }

  private saveUpdateTime(updatedAt?: number | null) {
    if (updatedAt != null) {
      this.db.prepare("INSERT OR REPLACE INTO storage_ledger_update (singleton, updated_at) VALUES (1, ?)").run(updatedAt);
    }
  }

  private applyChanges(changed: StorageUnit[], removedKeys: string[]) {
    const write = this.db.prepare("INSERT OR REPLACE INTO storage_units (key, bytes, measured_at, source, walk_ms, interval_ms) VALUES (?, ?, ?, ?, ?, ?)");
    const remove = this.db.prepare("DELETE FROM storage_units WHERE key = ?");
    const markDirectory = this.db.prepare("INSERT INTO storage_top_level_directories (key) VALUES (?)");
    const markExclusive = this.db.prepare("INSERT INTO storage_exclusive_slots (key) VALUES (?)");
    for (const e of changed) {
      // REPLACE clears the prior directory and exclusivity markers through their foreign keys.
      write.run(e.key, e.bytes, e.measuredAt, e.source, e.walkMs, e.intervalMs);
      if (e.exclusiveSlot) markExclusive.run(e.key);
      if (e.topLevelDirectory) markDirectory.run(e.key);
    }
    for (const key of removedKeys) remove.run(key);
  }

  private saveAdoption({ startedAt, finishedAt, partial, resolvedRoot }: Adoption) {
    // The committed units supersede the walk-only display in this transaction.
    this.db.exec("DELETE FROM storage_retained_walk");
    this.db.exec("DELETE FROM storage_ledger_update");
    this.db.prepare(`INSERT OR REPLACE INTO storage_ledger_adoption
      (singleton, started_at, finished_at, partial, resolved_root) VALUES (1, ?, ?, ?, ?)`).run(startedAt, finishedAt, partial ?? null, resolvedRoot ?? null);
  }

  private transaction<T>(action: () => T) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  scheduleBaseline(owner: "current" | "previous" = "current") {
    const generation = this.generations[owner];
    const row = this.db.prepare(`SELECT baseline FROM storage_schedule WHERE singleton=1 AND owner_generation=?
      AND (? = 'current' OR handed_off = 1)`).get(generation, owner);
    return row ? Number(row.baseline) : null;
  }

  setScheduleBaseline(start: number | null, state: "active" | "handoff" = "active") {
    if (start === null) this.db.exec("DELETE FROM storage_schedule");
    else this.db.prepare(`INSERT OR REPLACE INTO storage_schedule (singleton, baseline, owner_generation, handed_off)
      VALUES (1, ?, ?, ?)`).run(start, this.generations.current, Number(state === "handoff"));
  }

  appendReconcile(start: WalkStart, ledgerEnabled = false) {
    return this.transaction(() => {
      const inserted = this.db.prepare(`INSERT INTO storage_reconciles (started_at, trigger, outcome, detail_json)
        VALUES (?, ?, 'failed', ?)`).run(start.startedAt, start.trigger, JSON.stringify(unfinishedReconcile(start).detail));
      this.db.exec("DELETE FROM storage_reconciles WHERE id <= (SELECT id FROM storage_reconciles ORDER BY id DESC LIMIT 1 OFFSET 200)");
      if (ledgerEnabled) this.setScheduleBaseline(start.startedAt);
      return Number(inserted.lastInsertRowid);
    });
  }

  finishReconcile(id: number, r: WalkCompletion, result?: ReconcileResult) {
    const finishedAt = r.finishedAt;
    if (finishedAt === null) throw new Error("Cannot finish a storage walk without its finish time");
    const completion = completedReconcile(r, result);
    return this.transaction(() => {
      const attempt = this.db.prepare(`UPDATE storage_reconciles SET finished_at=?, outcome=?,
        walked_bytes=?, ledger_bytes=?, drift_bytes=?, abs_drift_bytes=?, detail_json=?
        WHERE id=? AND finished_at IS NULL RETURNING started_at, trigger`).get(r.finishedAt, r.outcome, r.walkedBytes,
        r.ledgerBytes, r.driftBytes, r.absDriftBytes, JSON.stringify(completion.detail), id);
      if (!attempt) throw new Error("Storage walk has no unfinished history row");
      const record = StorageReconcileSchema.parse({...completion, startedAt: attempt.started_at, trigger: attempt.trigger});
      if (result?.kind === "adopt") {
        this.applyChanges(result.changed, result.removedKeys);
        this.saveAdoption({startedAt: record.startedAt, finishedAt, partial: result.partial, resolvedRoot: result.resolvedRoot});
      } else if (result?.kind === "retain") {
        this.saveRetainedWalk(result.measurement, result.measurement.measuredAt);
      }
      return record;
    });
  }

  lastAdoption() {
    const row = this.db.prepare("SELECT started_at, finished_at, partial, resolved_root FROM storage_ledger_adoption WHERE singleton=1").get();
    return row ? { startedAt: Number(row.started_at), finishedAt: Number(row.finished_at), ...(row.resolved_root ? {resolvedRoot: String(row.resolved_root)} : {}), ...(row.partial ? {partial: String(row.partial)} : {}) } : null;
  }

  latestReconcile() { return this.listReconciles(1)[0] ?? null; }

  listReconciles(limit: number) {
    return this.db.prepare(`SELECT started_at AS startedAt, finished_at AS finishedAt, trigger, outcome,
      walked_bytes AS walkedBytes, ledger_bytes AS ledgerBytes, drift_bytes AS driftBytes,
      abs_drift_bytes AS absDriftBytes, detail_json FROM storage_reconciles ORDER BY id DESC LIMIT ?`).all(limit)
      .map(row => StorageReconcileSchema.parse({ ...row, detail: JSON.parse(String(row.detail_json)) }));
  }
}
