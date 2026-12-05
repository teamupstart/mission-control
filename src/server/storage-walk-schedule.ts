import { STORAGE_BASE_RECONCILE_MS, STORAGE_RECONCILE_HOURS } from "@shared/storage-health.ts";
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LedgerStore } from "./storage-ledger-store.ts";

const UNRECORDED_WALK_START = ".storage-walk-start";

interface ScheduleDeps {
  root: string;
  store?: LedgerStore;
  newStateDatabase?: boolean;
  now(): number;
  monotonicNow(): number;
  ledgerEnabled(): boolean;
  measure(trigger: "first" | "scheduled"): void;
  hasWalkBaseline(): boolean;
}

/** Full walks use monotonic elapsed time within a daemon and a wall-clock baseline across restarts. */
export class StorageWalkSchedule {
  private readonly inheritedBaseline: number | null;
  private startTick: number | null = null;
  private pendingDeletion = false;
  private boot: number | null = null;
  private activatedTick = 0;
  private firstMeasureMs = 0;
  private first?: NodeJS.Timeout;
  private legacyFirst?: NodeJS.Timeout;
  private legacyLoop?: NodeJS.Timeout;
  startedAt: number | null = null;
  nextDueAt: number | null = null;
  private baseInterval = STORAGE_BASE_RECONCILE_MS;
  private step = 0;
  get intervalHours() { return STORAGE_RECONCILE_HOURS[this.step]!; }
  get interval() { return this.baseInterval * (this.intervalHours / STORAGE_RECONCILE_HOURS[0]); }

  selectInterval(backOff: boolean) {
    this.step = backOff ? Math.min(this.step + 1, STORAGE_RECONCILE_HOURS.length - 1) : 0;
  }

  constructor(private readonly deps: ScheduleDeps) {
    try { this.inheritedBaseline = deps.store?.scheduleBaseline("previous") ?? null; }
    catch (error) {
      this.inheritedBaseline = null;
      console.warn("[mission-control] could not read inherited storage schedule", error);
    }
  }

  launched(startedAt: number, tick: number) {
    this.startedAt = startedAt;
    this.startTick = tick;
  }

  rememberStart(start: number | undefined) {
    if (start !== undefined && (this.startedAt === null || start > this.startedAt)) this.startedAt = start;
  }

  /** A walk-only launch may have no SQLite history row on a read-only database. */
  saveUnrecordedStart(start: number) {
    const path = join(this.deps.root, UNRECORDED_WALK_START);
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, String(start), {flag: "wx", mode: 0o600, flush: true});
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, {force: true});
    }
  }

  restoreUnrecordedStart() {
    const path = join(this.deps.root, UNRECORDED_WALK_START);
    try {
      const stat = lstatSync(path, {throwIfNoEntry: false});
      if (!stat) return;
      if (!stat.isFile() || stat.size > 16) throw new Error("invalid timestamp file");
      const value = readFileSync(path, "utf8");
      const start = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(start)) throw new Error("invalid timestamp");
      this.rememberStart(start);
    } catch (error) {
      console.warn("[mission-control] could not restore storage walk start:", error);
    }
  }

  activateLedger() {
    this.pendingDeletion = false;
    if (this.startTick === null || this.startedAt === null) return;
    try { this.deps.store?.setScheduleBaseline(this.startedAt); }
    catch (error) { console.warn("[mission-control] could not save storage schedule", error); }
  }

  deactivateLedger() { this.pendingDeletion = true; }

  flushDeactivation() {
    if (!this.pendingDeletion) return;
    this.deps.store?.setScheduleBaseline(null);
    this.pendingDeletion = false;
  }

  private baseline(boot: number) {
    if (this.startTick !== null) {
      return this.deps.now() - Math.floor(this.deps.monotonicNow() - this.startTick);
    }
    if (this.inheritedBaseline !== null) return this.inheritedBaseline;
    return this.deps.newStateDatabase ? this.startedAt : Math.max(boot, this.startedAt ?? boot);
  }

  start(firstMeasureMs: number, interval: number) {
    this.boot = this.deps.now();
    this.firstMeasureMs = firstMeasureMs;
    this.baseInterval = interval;
    this.step = 0;
    // The legacy timers stay anchored at startup across live flag changes.
    this.legacyFirst = setTimeout(() => { if (!this.deps.ledgerEnabled()) this.deps.measure("first"); }, firstMeasureMs);
    this.legacyLoop = setInterval(() => { if (!this.deps.ledgerEnabled()) this.deps.measure("scheduled"); }, interval);
    this.legacyFirst.unref?.();
    this.legacyLoop.unref?.();
    this.reset();
  }

  reset() {
    this.activatedTick = this.deps.monotonicNow();
    this.reschedule();
  }

  reschedule(rejectedStart = false) {
    clearTimeout(this.first);
    if (this.boot === null || !this.deps.ledgerEnabled()) return;
    const tick = this.deps.monotonicNow();
    const now = this.deps.now();
    let remaining = this.firstMeasureMs - (tick - this.activatedTick);
    if (this.startTick !== null) {
      remaining = Math.max(remaining, this.interval - (tick - this.startTick));
    } else {
      const baseline = this.baseline(this.boot);
      if (baseline !== null) remaining = Math.max(remaining, baseline + this.interval - now);
    }
    const delay = rejectedStart && remaining <= 0 ? this.firstMeasureMs : Math.max(0, Math.ceil(remaining));
    this.nextDueAt = now + delay;
    this.first = setTimeout(() => this.deps.measure(this.deps.hasWalkBaseline() ? "scheduled" : "first"), delay);
    this.first.unref?.();
  }

  stop() {
    clearTimeout(this.first);
    clearTimeout(this.legacyFirst);
    clearInterval(this.legacyLoop);
    if (this.boot === null) return;
    try { this.deps.store?.setScheduleBaseline(this.baseline(this.boot), "handoff"); }
    catch (error) { console.warn("[mission-control] could not hand off storage schedule", error); }
    this.boot = null;
  }
}
