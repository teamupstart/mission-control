import { defaultStoragePacing, type StoragePacing } from "./storage-pacing.ts";
import { databaseBackupStatusFrom, DEFAULT_DATABASE_BACKUPS_CONFIG, type DatabaseBackupStatus } from "@shared/database-backups.ts";
import {
  backupFailedProblems,
  STORAGE_PROBLEM_KINDS,
  type RemovedWorktrees,
  storageAlertConditions,
  storageAlertProblems,
  type StorageBackupCopy,
  type StorageHealth,
  type StorageUsage,
  type StorageVolume,
} from "@shared/storage-health.ts";
import {
  DEFAULT_STORAGE_LIMITS_CONFIG,
  storageAlertStateFrom,
  type StorageAlertState,
  type StorageLimitsConfig,
} from "@shared/storage-limits.ts";

interface StorageHealthDeps {
  pacing?: StoragePacing;
  backups: {
    status(): DatabaseBackupStatus;
    intervalHours?(): number;
    keptCopies(): StorageBackupCopy[];
    /**
     * The kept copies' allocated bytes, the basis the walk measured in. Absent: their file sizes,
     * which match it only for copies that are not sparse.
     */
    keptDiskBytes?(): number;
  };
  /** The state directory's last measurement and its volume. Absent: nothing measured. */
  usage?: {
    readonly walkOnlyRevision?: number;
    usage(): StorageUsage;
    volume(): StorageVolume | null;
  };
  /** What automatic cleanup holds, or null while its category is not shown or not read yet. */
  removedWorktrees?: () => RemovedWorktrees | null;
  /** The saved limits. Absent: the shipped defaults. */
  limits?: () => StorageLimitsConfig;
  /** Where each warning's occurrence start is kept across restarts. Absent: memory only. */
  alerts?: {
    read(): StorageAlertState;
    write(state: StorageAlertState): void;
  };
  now?: () => number;
  /** Called with each recomputed aggregate that differs from the last one published. */
  publish(health: StorageHealth): void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const KIND_ORDER = new Map(STORAGE_PROBLEM_KINDS.map((kind, index) => [kind, index]));

const UNMEASURED: StorageUsage = {
  root: "",
  measuredAt: null,
  durationMs: null,
  measuring: false,
  error: null,
  totalBytes: null,
  categories: [],
  pools: [],
};

/**
 * The backups category moved by however much the kept copies changed since the last walk, so
 * saving a lower backup limit shows in the totals at once. Only the change is applied: the walk
 * also measured what is not a kept copy (a capture's temporary file, a sidecar), and replacing
 * the category with the kept copies alone would drop those bytes from the total and from the
 * limit warning. The total moves by the same difference, which keeps the categories adding up.
 */
function withLiveBackups(usage: StorageUsage, rawDelta: number): StorageUsage {
  if (usage.totalBytes === null || rawDelta === 0) return usage;
  const measured = usage.categories.find((category) => category.id === "backups")?.bytes ?? 0;
  // Never take away more than the category held: anything past that belongs to other
  // categories, and removing it would understate the total and could clear a real warning.
  const delta = Math.max(rawDelta, -measured);
  return {
    ...usage,
    totalBytes: Math.max(0, usage.totalBytes + delta),
    categories: usage.categories.map((category) => category.id === "backups"
      ? { ...category, bytes: measured + delta }
      : category),
  };
}

/**
 * The one storage aggregate behind Settings > Storage. It recomputes after every capture and
 * prune, measurement and volume check, and limits save, and publishes only when the result
 * changed, so a quiet machine wakes no browser.
 */
export class StorageHealthService {
  private last: { health: StorageHealth; serialized: string } | null = null;
  /**
   * Each warning's current occurrence. Read from `deps.alerts` once, then held here as the source
   * of truth: the persisted copy only carries it across a restart. A write can fail exactly when
   * this matters most, on a full disk, and reading the older row back would start the standing
   * warning again under a new id, re-showing a dismissed banner and repeating the notification.
   */
  private alertState: StorageAlertState | null = null;
  private clearTimer?: NodeJS.Timeout;
  private overdueTimer?: NodeJS.Timeout;
  private clearSince: number | null = null;
  /** The last write of `alertState` failed, so it is written again on the next recompute. */
  private alertsUnsaved = false;
  /**
   * The kept copies' on-disk bytes when this service first saw the current walk: the baseline a
   * change in them is measured from, in the walk's own allocated-block basis.
   */
  private backupBaseline: { revision: number; keptBytes: number } | null = null;

  constructor(private readonly deps: StorageHealthDeps) {}

  /** The last published aggregate, computing one if none has been yet. */
  current(): StorageHealth {
    return this.last?.health ?? this.recompute();
  }

  recompute(): StorageHealth {
    const status = this.attempt(
      "backup status", () => this.deps.backups.status(), databaseBackupStatusFrom(undefined),
    );
    const copies = this.attempt("kept copies", () => this.deps.backups.keptCopies(), []);
    const backupBytes = copies.reduce((total, copy) => total + copy.bytes, 0);
    const limits = this.attempt("storage limits", () => this.deps.limits?.() ?? DEFAULT_STORAGE_LIMITS_CONFIG, DEFAULT_STORAGE_LIMITS_CONFIG);
    const measuredUsage = this.attempt("storage usage", () => this.deps.usage?.usage() ?? UNMEASURED, UNMEASURED);
    const backupDiskBytes = this.attempt(
      "backup disk bytes", () => this.deps.backups.keptDiskBytes?.() ?? backupBytes, backupBytes,
    );
    const ledger = measuredUsage.tracking?.mode === "ledger";
    const revision = this.deps.usage?.walkOnlyRevision ?? (ledger ? null : measuredUsage.measuredAt);
    if (revision != null && revision !== this.backupBaseline?.revision) {
      this.backupBaseline = { revision, keptBytes: backupDiskBytes };
    }
    const usage = ledger ? measuredUsage : withLiveBackups(
      measuredUsage,
      this.backupBaseline && measuredUsage.measuredAt !== null ? backupDiskBytes - this.backupBaseline.keptBytes : 0,
    );
    const volume = this.attempt("storage volume", () => this.deps.usage?.volume() ?? null, null);
    const alerts = this.advanceAlerts(storageAlertConditions({ limits, unconfirmedUnits: usage.tracking?.unconfirmedUnits, totalBytes: usage.totalBytes, volume }), ledger);

    const problems = [
      ...backupFailedProblems(status, this.overdueSchedule(status)),
      ...storageAlertProblems({ limits, unconfirmedUnits: usage.tracking?.unconfirmedUnits, totalBytes: usage.totalBytes, volume, alerts }),
    ];
    problems.sort((left, right) =>
      KIND_ORDER.get(left.kind)! - KIND_ORDER.get(right.kind)! || left.id.localeCompare(right.id));

    const removedWorktrees = this.attempt("removed worktrees", () => this.deps.removedWorktrees?.() ?? null, null);

    const health: StorageHealth = {
      backups: { status, copies, totalBytes: backupBytes },
      usage,
      volume,
      limits: { ...limits },
      problems,
      ...(removedWorktrees && { removedWorktrees }),
    };
    const serialized = JSON.stringify(health);
    if (serialized !== this.last?.serialized) {
      this.last = { health, serialized };
      this.deps.publish(health);
    }
    return health;
  }

  /** Wake an open dashboard at the boundary even if no capture or volume change occurs. */
  private overdueSchedule(status: DatabaseBackupStatus) {
    clearTimeout(this.overdueTimer);
    const since = status.scheduled.lastSuccessAt ?? status.scheduledSince ?? status.scheduled.failingSince;
    if (since === null) return;
    const hours = 2 * (this.deps.backups.intervalHours?.() ?? DEFAULT_DATABASE_BACKUPS_CONFIG.intervalHours);
    const now = this.deps.now?.() ?? Date.now();
    const deadline = Math.min(since, now) + hours * 3600_000;
    if (now > deadline) return { hours, deadline };
    this.overdueTimer = setTimeout(() => this.recompute(), deadline - now + 1);
    this.overdueTimer.unref();
  }

  /**
   * Start an occurrence when its condition begins and end it when the condition clears. A
   * condition with no reading to judge (nothing measured yet) neither starts nor ends one.
   */
  private advanceAlerts(conditions: { lowFreeSpace: boolean | null; storageLimit: boolean | null }, ledger: boolean): StorageAlertState {
    const current = this.alertState ??= this.attempt(
      "storage alerts", () => this.deps.alerts?.read() ?? storageAlertStateFrom(undefined), storageAlertStateFrom(undefined),
    );
    const now = this.deps.now?.() ?? Date.now();
    const since = (holds: boolean | null, started: number | null): number | null =>
      holds === null ? started : holds ? started ?? now : null;
    let holds = conditions.storageLimit;
    if (ledger && holds === false && current.storageLimitSince !== null) {
      this.clearSince ??= now;
      const remaining = this.clearSince + (this.deps.pacing ?? defaultStoragePacing).warningClearMs - now;
      if (remaining > 0) {
        holds = null;
        this.clearTimer ??= setTimeout(() => { this.clearTimer = undefined; this.recompute(); }, remaining);
        this.clearTimer.unref();
      }
    } else {
      this.clearSince = null;
      clearTimeout(this.clearTimer);
      this.clearTimer = undefined;
    }
    const next: StorageAlertState = {
      lowFreeSpaceSince: since(conditions.lowFreeSpace, current.lowFreeSpaceSince),
      storageLimitSince: since(holds, current.storageLimitSince),
    };
    const changed = next.lowFreeSpaceSince !== current.lowFreeSpaceSince || next.storageLimitSince !== current.storageLimitSince;
    this.alertState = next;
    if (changed || this.alertsUnsaved) {
      try {
        this.deps.alerts?.write(next);
        this.alertsUnsaved = false;
      } catch (error) {
        this.alertsUnsaved = true;
        console.warn(`[mission-control] storage health could not save storage alerts, will retry: ${errorMessage(error)}`);
      }
    }
    return next;
  }

  /** One input that fails is reported and left out; the rest of the aggregate still lands. */
  private attempt<T>(what: string, read: () => T, fallback: T): T {
    try {
      return read();
    } catch (error) {
      console.warn(`[mission-control] storage health could not read ${what}: ${errorMessage(error)}`);
      return fallback;
    }
  }
}
