import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { StorageCategoryUsageSchema, StoragePoolUsageSchema, StorageReconcileSchema, type StorageReconcile, type StorageReconcileHours } from "@shared/storage-health.ts";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { getAppConfig, setAppConfig } from "./db.ts";
import { isPoolSlotKey } from "./storage-unit-key.ts";
import type { StorageUnit } from "./storage-ledger.ts";
import type { StorageMeasurement } from "./storage-usage.ts";

const count = z.number().int().nonnegative();
const savedMeasurement = z.object({
  measuredAt: count, durationMs: count, totalBytes: count, partial: z.string().nullable(),
  categories: z.array(StorageCategoryUsageSchema), pools: z.array(StoragePoolUsageSchema),
  rebuildingWorktrees: z.literal(true).optional(),
  retainedUnitBytes: z.array(z.tuple([z.string(), count])).transform(entries => new Map(entries)).optional(),
  slotBytes: z.array(z.tuple([z.string(), count])).transform(entries => new Map(entries)),
});

export type UnitChanges = { changed: StorageUnit[]; removedKeys: string[] };

type Adoption = { startedAt: number; finishedAt: number; partial?: string | null };
export type ReconcileAdoption = UnitChanges & Pick<Adoption, "partial">;

export type ScheduledReconcile = StorageReconcile & { detail: { nextIntervalHours: StorageReconcileHours } };
type WalkStart = Pick<StorageReconcile, "startedAt" | "trigger">
  & Pick<ScheduledReconcile["detail"], "nextIntervalMs" | "nextIntervalHours">
  & { watcher?: StorageReconcile["detail"]["watcher"] };
type WalkCompletion = Omit<StorageReconcile, "startedAt" | "trigger">;

export function unfinishedReconcile({startedAt, trigger, nextIntervalMs, nextIntervalHours, watcher = "off"}: WalkStart): ScheduledReconcile {
  return {
    startedAt, trigger, finishedAt: null, outcome: "failed", walkedBytes: null, ledgerBytes: null,
    driftBytes: null, absDriftBytes: null,
    detail: { adopted: false, adoptedUnits: 0, keptUnits: 0, keptDeltaBytes: 0, byCategory: {}, topUnits: [],
      unitWalks: 0, unitWalkMs: 0, failedUnitWalks: 0, partialUnitWalks: 0, watcher, nextIntervalMs, nextIntervalHours },
  };
}

export interface LedgerStore {
  readRetainedWalk(): { measurement: StorageMeasurement; updatedAt: number } | null;
  saveRetainedWalk(measurement: StorageMeasurement, updatedAt: number): void;
  readUnits(): StorageUnit[];
  readPoolSlotRetries(): string[];
  lastUnitUpdate(): number | null;
  writeUnits(changed: StorageUnit[], removedKeys: string[], updatedAt?: number | null, poolSlotRetries?: string[]): void;
  importRetainedWalk(changes: UnitChanges, adoption: Adoption, updatedAt: number | null): void;
  scheduleBaseline(owner?: "current" | "previous"): number | null;
  setScheduleBaseline(start: number | null, state?: "active" | "handoff"): void;
  appendReconcile(start: WalkStart, ledgerEnabled?: boolean): number;
  finishReconcile(id: number, record: WalkCompletion, adoption?: ReconcileAdoption): void;
  latestReconcile(): StorageReconcile | null;
  lastAdoption(): Adoption | null;
  listReconciles(limit: number): StorageReconcile[];
}

export class StorageLedgerStore implements LedgerStore {
  constructor(private db: DatabaseSync, private generations: {current: string; previous: string | null}) {}

  readRetainedWalk() {
    const row = this.db.prepare("SELECT updated_at, measurement_json FROM storage_retained_walk WHERE singleton=1").get();
    if (!row) return null;
    const measurement = savedMeasurement.parse(JSON.parse(String(row.measurement_json)));
    if (measurement.retainedUnitBytes === undefined) {
      // Phase 1's Database backups category contained only backups/database.
      // Recover the baseline before startup bookkeeping observes a newer size.
      const bytes = measurement.categories.find(category => category.id === "backups")?.bytes ?? 0;
      measurement.retainedUnitBytes = new Map([["backups/database", bytes]]);
      if (measurement.categories.some(category => category.id === "worktrees")) measurement.rebuildingWorktrees = true;
    }
    return {measurement, updatedAt: Number(row.updated_at)};
  }

  saveRetainedWalk(measurement: StorageMeasurement, updatedAt: number) {
    const json = JSON.stringify({...measurement, retainedUnitBytes: measurement.retainedUnitBytes && [...measurement.retainedUnitBytes], slotBytes: [...measurement.slotBytes]});
    this.db.prepare("INSERT OR REPLACE INTO storage_retained_walk (singleton, updated_at, measurement_json) VALUES (1, ?, ?)").run(updatedAt, json);
  }

  readUnits(): StorageUnit[] {
    const rows = this.db.prepare(`SELECT key, bytes, measured_at AS measuredAt, source,
      walk_ms AS walkMs, interval_ms AS intervalMs, d.key IS NOT NULL AS is_directory
      FROM storage_units LEFT JOIN storage_top_level_directories d USING (key)`).all();
    return rows.map(({is_directory, ...unit}) => ({...unit, topLevelDirectory: Boolean(is_directory)})) as unknown as StorageUnit[];
  }

  readPoolSlotRetries() {
    const entry = APP_CONFIG_ENTRIES.storagePoolSlotRetries;
    const saved = entry.schema.safeParse(getAppConfig(entry, this.db));
    return saved.success ? saved.data.filter(isPoolSlotKey) : [];
  }

  lastUnitUpdate() {
    const row = this.db.prepare("SELECT updated_at FROM storage_ledger_update WHERE singleton=1").get();
    return row ? Number(row.updated_at) : null;
  }

  writeUnits(changed: StorageUnit[], removedKeys: string[], updatedAt?: number | null, poolSlotRetries?: string[]) {
    if (!changed.length && !removedKeys.length && !poolSlotRetries) return;
    this.transaction(() => {
      this.applyChanges(changed, removedKeys);
      if (poolSlotRetries) setAppConfig(APP_CONFIG_ENTRIES.storagePoolSlotRetries, poolSlotRetries, this.db);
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
    for (const e of changed) {
      // REPLACE also clears any previous directory marker through its foreign key.
      write.run(e.key, e.bytes, e.measuredAt, e.source, e.walkMs, e.intervalMs);
      if (e.topLevelDirectory) markDirectory.run(e.key);
    }
    for (const key of removedKeys) remove.run(key);
  }

  private saveAdoption({ startedAt, finishedAt, partial }: Adoption) {
    // The committed units supersede the walk-only display in this transaction.
    this.db.exec("DELETE FROM storage_retained_walk");
    this.db.exec("DELETE FROM storage_ledger_update");
    this.db.prepare(`INSERT OR REPLACE INTO storage_ledger_adoption
      (singleton, started_at, finished_at, partial) VALUES (1, ?, ?, ?)`).run(startedAt, finishedAt, partial ?? null);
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

  finishReconcile(id: number, r: WalkCompletion, adoption?: ReconcileAdoption) {
    const finishedAt = r.finishedAt;
    if (finishedAt === null) throw new Error("Cannot finish a storage walk without its finish time");
    const detail = {...r.detail, adopted: Boolean(adoption), adoptedUnits: adoption ? r.detail.adoptedUnits : 0};
    this.transaction(() => {
      const result = this.db.prepare(`UPDATE storage_reconciles SET finished_at=?, outcome=?,
        walked_bytes=?, ledger_bytes=?, drift_bytes=?, abs_drift_bytes=?, detail_json=?
        WHERE id=? AND finished_at IS NULL RETURNING started_at`).get(r.finishedAt, r.outcome, r.walkedBytes,
        r.ledgerBytes, r.driftBytes, r.absDriftBytes, JSON.stringify(detail), id);
      if (!result) throw new Error("Storage walk has no unfinished history row");
      if (adoption) {
        this.applyChanges(adoption.changed, adoption.removedKeys);
        this.saveAdoption({startedAt: Number(result.started_at), finishedAt, partial: adoption.partial});
      }
    });
  }

  lastAdoption() {
    const row = this.db.prepare("SELECT started_at, finished_at, partial FROM storage_ledger_adoption WHERE singleton=1").get();
    return row ? { startedAt: Number(row.started_at), finishedAt: Number(row.finished_at), ...(row.partial ? {partial: String(row.partial)} : {}) } : null;
  }

  latestReconcile() { return this.listReconciles(1)[0] ?? null; }

  listReconciles(limit: number) {
    return this.db.prepare(`SELECT started_at AS startedAt, finished_at AS finishedAt, trigger, outcome,
      walked_bytes AS walkedBytes, ledger_bytes AS ledgerBytes, drift_bytes AS driftBytes,
      abs_drift_bytes AS absDriftBytes, detail_json FROM storage_reconciles ORDER BY id DESC LIMIT ?`).all(limit)
      .map(row => StorageReconcileSchema.parse({ ...row, detail: JSON.parse(String(row.detail_json)) }));
  }
}
