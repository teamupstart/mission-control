import { z } from "zod";
import {
  DatabaseBackupsConfigSchema,
  DatabaseBackupStatusSchema,
  RECORDED_DATABASE_BACKUP_KINDS,
  type DatabaseBackupStatus,
} from "./database-backups.ts";
import { formatBytes } from "./format-bytes.ts";
import {
  StorageLimitsConfigSchema,
  storageWarnAtBytes,
  type StorageAlertState,
  type StorageLimitsConfig,
} from "./storage-limits.ts";
import { AUTOMATIC_CLEANUP_MODES } from "./worktree-automatic-cleanup.ts";

/**
 * What Settings > Storage measures, in the order it lists them, and which state-directory
 * entries each one owns. Roots are relative to the state directory; an entry no category names
 * is counted under `other`, so the categories always add up to the measured total.
 *
 * `cleanup` names the Storage tab whose limit can shrink the category, or null when nothing in
 * Storage removes any of it.
 *
 * These eight are also the only categories a saved measurement ever names. While
 * `worktree-evidence-cleanup` is on, `EXPANDED_STORAGE_CATEGORIES` is what the page shows
 * instead, worked out from the same measurement as it is published.
 */
export const STORAGE_CATEGORIES = [
  {
    id: "pools",
    label: "Native worktree pools",
    roots: ["worktree-pools"],
    description: "Warm checkouts kept between leases, with their installed dependencies and build output",
    policy: "Idle-cache budget",
    cleanup: "pools",
  },
  {
    id: "backups",
    label: "Database backups",
    roots: ["backups/database"],
    description: "Full copies of the database",
    policy: "Count, age and size limits",
    cleanup: "backups",
  },
  {
    id: "updates",
    label: "App updates",
    roots: ["app-src", "update-runtimes", "update-downloads", "install-attempts"],
    description: "The updater's source clone, runtimes and downloads",
    policy: "Managed by the updater",
    cleanup: null,
  },
  {
    id: "database",
    label: "Live database",
    roots: ["harness.db", "harness.db-wal", "harness.db-shm"],
    description: "Open by the daemon",
    policy: "Never removed",
    cleanup: null,
  },
  {
    id: "evidence",
    label: "Workflow evidence and output",
    roots: ["workflow-v2-evidence", "workflow-evidence", "workflow-command-output"],
    description: "Kept with the runs that produced it",
    policy: "Follows its run",
    cleanup: null,
  },
  {
    id: "worktrees",
    label: "Disposable and check worktrees",
    roots: ["worktrees", "check-worktrees", "workflow-v2-checkouts"],
    description: "Each removed with the task or check that made it",
    policy: "Removed with its owner",
    cleanup: null,
  },
  {
    id: "archives",
    label: "Archives",
    roots: ["archives", "scouts"],
    description: "Portable archive bundles",
    policy: "Not cleaned here",
    cleanup: null,
  },
  {
    id: "other",
    label: "Everything else",
    roots: [],
    description: "Logs, uploads, plans, settings snapshots and the rest of the state directory",
    policy: "Not cleaned here",
    cleanup: null,
  },
] as const;

/** A category a measurement is counted and saved under. */
export type MeasuredStorageCategoryId = (typeof STORAGE_CATEGORIES)[number]["id"];
/** Any category the page can show. */
export type StorageCategoryId = MeasuredStorageCategoryId | "removed-worktrees";

export interface StorageCategory {
  id: StorageCategoryId;
  label: string;
  roots: readonly string[];
  description: string;
  policy: string;
  cleanup: "pools" | "backups" | null;
}

/**
 * The ids a saved measurement may name. An older daemon refuses a row naming any other, so a
 * category added for display must never join this list while its flag can still be rolled back.
 */
export const MEASURED_STORAGE_CATEGORY_IDS = STORAGE_CATEGORIES.map((category) => category.id) as [
  MeasuredStorageCategoryId,
  ...MeasuredStorageCategoryId[],
];

const REMOVED_WORKTREES_CATEGORY: StorageCategory = {
  id: "removed-worktrees",
  label: "Removed worktrees",
  roots: ["worktree-ignored-evidence", "worktree-holding"],
  description: "Ignored files and restorable checkouts held after worktree removal",
  policy: "Automatic cleanup hold",
  cleanup: null,
};

/** The categories shown while `worktree-evidence-cleanup` is on: what they add leaves `other`. */
const EXPANDED_STORAGE_CATEGORIES: readonly StorageCategory[] = STORAGE_CATEGORIES.flatMap(
  (category): StorageCategory[] => {
    if (category.id === "evidence") return [{ ...category, roots: [...category.roots, "workflow-repositories"] }];
    return category.id === "worktrees" ? [category, REMOVED_WORKTREES_CATEGORY] : [category];
  },
);

/** The categories to show, in order, for the resolved `worktree-evidence-cleanup` flag. */
export function storageCategoriesFor(expanded: boolean): readonly StorageCategory[] {
  return expanded ? EXPANDED_STORAGE_CATEGORIES : STORAGE_CATEGORIES;
}

export const STORAGE_CATEGORY_IDS = EXPANDED_STORAGE_CATEGORIES.map((category) => category.id) as [
  StorageCategoryId,
  ...StorageCategoryId[],
];

/** The most entries the Everything else breakdown lists, largest first. */
export const STORAGE_OTHER_ENTRIES_LIMIT = 10;

/** The most pools one aggregate lists, largest first; the rest are still in the category total. */
export const STORAGE_USAGE_POOL_LIMIT = 64;

/**
 * Every kind of storage problem the daemon can report, in the order Settings > Storage lists
 * them.
 */
export const STORAGE_PROBLEM_KINDS = ["backup-failed", "low-free-space", "storage-limit"] as const;

export type StorageProblemKind = (typeof STORAGE_PROBLEM_KINDS)[number];

/** Where a problem's fix lives: one of Storage's own tabs. */
export const StorageProblemLinkSchema = z.discriminatedUnion("target", [
  z.object({ target: z.literal("backups"), kind: z.enum(RECORDED_DATABASE_BACKUP_KINDS).optional() }),
  z.object({ target: z.literal("cleanup") }),
  z.object({ target: z.literal("limits") }),
]);

export type StorageProblemLink = z.output<typeof StorageProblemLinkSchema>;

/**
 * One occurrence of a problem. The id joins the subject with the moment this occurrence
 * began, and every part of it comes from durable state, so a daemon restart never changes
 * it and a problem that clears and later recurs gets a new one.
 */
export const StorageProblemSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(STORAGE_PROBLEM_KINDS),
  message: z.string(),
  link: StorageProblemLinkSchema,
});

export type StorageProblem = z.output<typeof StorageProblemSchema>;

/** `<kind>:<subject>:<when the occurrence began>`. A subject may itself contain colons. */
export function storageProblemId(
  kind: StorageProblemKind,
  subject: string,
  occurrence: number | string,
): string {
  return `${kind}:${subject}:${occurrence}`;
}

export function storageProblem(
  kind: StorageProblemKind,
  subject: string,
  occurrence: number | string,
  message: string,
  link: StorageProblemLink,
): StorageProblem {
  return {
    id: storageProblemId(kind, subject, occurrence),
    kind,
    message,
    link,
  };
}

/** Older persisted failures have only a message and no backup-folder measurement. */
function scheduledGuidance(reason: string, overdueHours?: number): string {
  const overdue = overdueHours ? `No scheduled backup has succeeded in more than ${overdueHours} hours. ` : "";
  const space = /Insufficient backup workspace for [^:]+: need (\d+) bytes, (\d+) available(?:\. Backup folder holds (\d+) bytes)?/.exec(reason);
  if (space || /ENOSPC|no space left on device|database or disk is full/i.test(reason)) {
    const detail = space
      ? `The last attempt needed ${formatBytes(Number(space[1]))} free and had ${formatBytes(Number(space[2]))}.`
      : "Scheduled backup failed because the disk is full.";
    const held = space?.[3] ? ` The backup folder held ${formatBytes(Number(space[3]))}.` : "";
    return `${overdue}${detail}${held} Free up disk space. Mission Control retries automatically.`;
  }
  const failure = reason ? `Scheduled database backup failed: ${reason}` : "";
  if (!overdue) return failure || "Scheduled database backup failed";
  return `${overdue}Check disk space and backup folder permissions.${failure ? " " + failure : ""}`;
}

/** One problem per kind. An overdue schedule can outlive a failure streak cleared by a manual copy. */
export function backupFailedProblems(
  status: DatabaseBackupStatus,
  overdue?: { hours: number; deadline: number },
): StorageProblem[] {
  return RECORDED_DATABASE_BACKUP_KINDS.flatMap((kind) => {
    const { failingSince, lastFailure } = status[kind];
    const occurrence = failingSince ?? (kind === "scheduled" ? overdue?.deadline : undefined);
    if (occurrence === undefined) return [];
    const reason = lastFailure?.message ? `: ${lastFailure.message}` : "";
    return [storageProblem(
      "backup-failed",
      kind,
      occurrence,
      kind === "scheduled" ? scheduledGuidance(lastFailure?.message ?? "", overdue?.hours) : `Manual database backup failed${reason}`,
      { target: "backups", kind },
    )];
  });
}

const epochMs = z.number().int().nonnegative();
const byteCount = z.number().int().nonnegative();


/** One category's measured size. */
export const StorageCategoryUsageSchema = z.object({
  id: z.enum(STORAGE_CATEGORY_IDS),
  bytes: byteCount,
});

/** One top-level entry of the state directory that no category names. */
export const StorageOtherEntrySchema = z.object({
  /** Its name, or `""` for loose files the measurement did not list by name. */
  key: z.string(),
  bytes: byteCount,
});

export type StorageOtherEntry = z.output<typeof StorageOtherEntrySchema>;

/** One native pool directory's measured size. */
export const StoragePoolUsageSchema = z.object({
  /** The pool directory's name beneath `worktree-pools/`. */
  name: z.string(),
  bytes: byteCount,
});

/**
 * The last measurement of the state directory. Measuring walks every file, which takes minutes
 * on a large pool, so it runs in the background on a schedule and on request, and the page
 * shows when it last finished. `measuredAt` is null until the first one does.
 */
const reconcileTiming = z.object({
  /** SQLite's increasing walk id, available as soon as the start is recorded. */
  sequence: z.number().int().positive().optional(),
  startedAt: epochMs, finishedAt: epochMs.nullable(),
  trigger: z.enum(["manual", "scheduled", "first"]),
  outcome: z.enum(["complete", "partial", "failed"]),
  driftBytes: z.number().int().nullable(), absDriftBytes: byteCount.nullable(),
});

export const STORAGE_RECONCILE_HOURS = [6, 12, 24] as const;
export type StorageReconcileHours = typeof STORAGE_RECONCILE_HOURS[number];
export const StorageReconcileHoursSchema = z.literal(STORAGE_RECONCILE_HOURS);
export const STORAGE_BASE_RECONCILE_MS = STORAGE_RECONCILE_HOURS[0] * 3600_000;

export const StorageReconcileSchema = reconcileTiming.extend({
  durationMs: byteCount.nullable().default(null),
  walkedBytes: byteCount.nullable(), ledgerBytes: byteCount.nullable(),
  detail: z.object({
    adopted: z.boolean(), adoptionError: z.string().optional(), adoptedUnits: byteCount, keptUnits: byteCount, keptDeltaBytes: z.number().int(),
    byCategory: z.record(z.string(), z.number()), topUnits: z.array(z.object({key: z.string(), bytes: z.number()})),
    unitWalks: byteCount, unitWalkMs: byteCount, partialUnitWalks: byteCount, failedUnitWalks: byteCount,
    watcher: z.enum(["off", "live", "unavailable"]), nextIntervalMs: byteCount,
    // Older history has only the scheduled delay. New rows also record the selected back-off step.
    nextIntervalHours: StorageReconcileHoursSchema.optional(),
  }),
});
export type StorageReconcile = z.output<typeof StorageReconcileSchema>;
export const StorageReconcilesSchema = z.object({ reconciles: z.array(StorageReconcileSchema) });

export const StorageUsageSchema = z.object({
  updatedAt: epochMs.nullable().optional(),
  nextDueAt: epochMs.nullable().optional(),
  tracking: z.object({
    mode: z.enum(["ledger", "walk-only"]), watcher: z.enum(["off", "live", "unavailable"]),
    pendingUnits: byteCount, unconfirmedUnits: byteCount, restored: z.boolean(),
  }).optional(),
  reconcile: reconcileTiming.extend({durationMs: byteCount.nullable(), nextDueAt: epochMs.nullable()}).nullable().optional(),
  /** The state directory measured, as an absolute path. */
  root: z.string(),
  measuredAt: epochMs.nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  /** A measurement is running now. */
  measuring: z.boolean(),
  /** Wall-clock start of the most recent walk, or null/absent before the first. */
  startedAt: epochMs.nullable().optional(),
  /** Why the last measurement failed or came back partial, or null. */
  error: z.string().nullable(),
  totalBytes: byteCount.nullable(),
  /** Every category in `storageCategoriesFor` order, once measured; empty before. */
  categories: z.array(StorageCategoryUsageSchema).max(STORAGE_CATEGORY_IDS.length),
  /** The largest parts of `other`, largest first. Only while `worktree-evidence-cleanup` is on. */
  otherEntries: z.array(StorageOtherEntrySchema).max(STORAGE_OTHER_ENTRIES_LIMIT).optional(),
  /** Largest first, at most `STORAGE_USAGE_POOL_LIMIT`. */
  pools: z.array(StoragePoolUsageSchema).max(STORAGE_USAGE_POOL_LIMIT),
});

export type StorageUsage = z.output<typeof StorageUsageSchema>;

/** The volume holding the state directory, checked often because checking it is cheap. */
export const StorageVolumeSchema = z.object({
  checkedAt: epochMs,
  totalBytes: byteCount,
  /** Space an unprivileged process can still write. */
  freeBytes: byteCount,
});

export type StorageVolume = z.output<typeof StorageVolumeSchema>;

/**
 * The size and free-space warnings, each present exactly while its condition holds, under an
 * id built from when that occurrence began.
 */
export function storageAlertProblems(input: {
  unconfirmedUnits?: number;
  limits: StorageLimitsConfig;
  totalBytes: number | null;
  volume: StorageVolume | null;
  alerts: StorageAlertState;
}): StorageProblem[] {
  const { limits, totalBytes, volume, alerts } = input;
  const problems: StorageProblem[] = [];
  if (volume && limits.freeFloorBytes !== null && alerts.lowFreeSpaceSince !== null &&
    volume.freeBytes < limits.freeFloorBytes) {
    problems.push(storageProblem(
      "low-free-space",
      "volume",
      alerts.lowFreeSpaceSince,
      `The volume holding Mission Control has ${formatBytes(volume.freeBytes)} free, below your ${formatBytes(limits.freeFloorBytes)} floor.`,
      { target: "cleanup" },
    ));
  }
  const uncertain = input.unconfirmedUnits ?? 0;
  if (uncertain && limits.limitBytes !== null && alerts.storageLimitSince !== null) {
    problems.push(storageProblem("storage-limit", "state", alerts.storageLimitSince,
      `Mission Control may be over your ${formatBytes(limits.limitBytes)} limit: ${uncertain} folder${uncertain === 1 ? "" : "s"} that changed could not be measured yet.`,
      {target: "cleanup"}));
    return problems;
  }
  const warnAt = storageWarnAtBytes(limits);
  if (warnAt !== null && limits.limitBytes !== null && totalBytes !== null &&
    alerts.storageLimitSince !== null) {
    const share = Math.round((totalBytes / limits.limitBytes) * 100);
    const message = totalBytes < warnAt
      ? `Mission Control uses ${formatBytes(totalBytes)}, below your ${formatBytes(warnAt)} warning threshold. The warning clears after five continuous minutes below it.`
      : totalBytes >= limits.limitBytes
      ? `Mission Control uses ${formatBytes(totalBytes)}, over your ${formatBytes(limits.limitBytes)} limit.`
      : `Mission Control uses ${formatBytes(totalBytes)}, ${share}% of your ${formatBytes(limits.limitBytes)} limit.`;
    problems.push(storageProblem("storage-limit", "state", alerts.storageLimitSince, message, { target: "cleanup" }));
  }
  return problems;
}

/**
 * Whether each warning's condition holds now, which is what advances `StorageAlertState`.
 * `null` is "no reading to judge": a limit is set but nothing has been measured or checked yet,
 * as right after a restart. It neither starts nor ends an occurrence, so a restart keeps the
 * one already standing under the same id. A limit that is switched off is `false`: it ends one.
 */
export function storageAlertConditions(input: {
  unconfirmedUnits?: number;
  limits: StorageLimitsConfig;
  totalBytes: number | null;
  volume: StorageVolume | null;
}): { lowFreeSpace: boolean | null; storageLimit: boolean | null } {
  const { limits, totalBytes, volume } = input;
  const warnAt = storageWarnAtBytes(limits);
  return {
    lowFreeSpace: limits.freeFloorBytes === null
      ? false
      : volume === null ? null : volume.freeBytes < limits.freeFloorBytes,
    storageLimit: warnAt === null ? false : input.unconfirmedUnits ? true : totalBytes === null ? null : totalBytes >= warnAt,
  };
}

export const STORAGE_BACKUP_COPY_KINDS = ["scheduled", "preMigration", "manual"] as const;

/** One kept full-database copy, as the Storage section lists it. */
export const StorageBackupCopySchema = z.object({
  kind: z.enum(STORAGE_BACKUP_COPY_KINDS),
  filename: z.string(),
  /** The capture time its filename names. */
  at: epochMs,
  /** Its file size: what the backup limits' counts and size budget are judged by. */
  bytes: z.number().int().nonnegative(),
  /**
   * What it occupies on disk, in allocated blocks: the space deleting it frees, and the basis a
   * state-directory measurement counts in. Below `bytes` only for a sparse file.
   */
  diskBytes: z.number().int().nonnegative(),
});

export type StorageBackupCopy = z.output<typeof StorageBackupCopySchema>;

/** What automatic worktree cleanup holds and when it goes, for the Removed worktrees row. */
export const RemovedWorktreesSchema = z.object({
  /** The sweep's mode, or `disabled` while the `automatic-worktree-cleanup` flag is off. */
  automaticCleanupMode: z.enum([...AUTOMATIC_CLEANUP_MODES, "disabled"]),
  holdDays: z.number().int().positive(),
  /** Restorable checkouts and folders in `worktree-holding`. */
  heldCount: byteCount,
  /** Copies of ignored files in `worktree-ignored-evidence`. */
  evidenceCount: byteCount,
  /** Of both, how many are past their hold. In Dry run, what On would delete. */
  dueCount: byteCount,
  /** Due copies from before the manifest, which wait for the operator's approval. */
  awaitingApprovalCount: byteCount,
  /** When the next one goes. Null when nothing will: none held, the sweep off, or all waiting. */
  nextPurgeAt: epochMs.nullable(),
});

export type RemovedWorktrees = z.output<typeof RemovedWorktreesSchema>;

/**
 * The one storage aggregate: what the backups did, what they keep, and every current
 * problem. The `storage_health` event and `GET /api/storage` carry this same value.
 */
export const StorageHealthSchema = z.object({
  backups: z.object({
    status: DatabaseBackupStatusSchema,
    /** Newest first. */
    copies: z.array(StorageBackupCopySchema),
    totalBytes: z.number().int().nonnegative(),
  }),
  usage: StorageUsageSchema,
  /** Null until the first check, or while the volume cannot be read. */
  volume: StorageVolumeSchema.nullable(),
  /** The limits the problems were judged against, so every window shows the same thresholds. */
  limits: StorageLimitsConfigSchema,
  problems: z.array(StorageProblemSchema),
  /** Only while `worktree-evidence-cleanup` is on, once first read. */
  removedWorktrees: RemovedWorktreesSchema.optional(),
});

export type StorageHealth = z.output<typeof StorageHealthSchema>;

/** `GET /api/storage`: the aggregate plus the backup config the Backups band edits. */
export const StorageViewSchema = z.object({
  health: StorageHealthSchema,
  config: DatabaseBackupsConfigSchema,
});

export type StorageView = z.output<typeof StorageViewSchema>;


/** One idle native slot in the idle-cache plan. */
export interface IdleCacheSlot {
  slotId: string;
  poolId: string;
  /** The repository folder the pool belongs to. */
  poolName: string;
  path: string;
  /** Measured by the last state-directory measurement, or null if it was not measured. */
  bytes: number | null;
  /** When the slot was last released, which is when it was last used. */
  lastUsedAt: number | null;
}

/** An idle slot the budget would remove but that does not pass the Safe prune bar now. */
export interface IdleCacheBlockedSlot extends IdleCacheSlot {
  reason: string;
}

export interface IdleCachePoolView {
  poolId: string;
  name: string;
  path: string;
  maxSlots: number;
  leased: number;
  idle: number;
  quarantined: number;
  /** Provisioning, returning or pruning: on its way in or out. */
  other: number;
  bytes: number | null;
  /** The measured idle slots' bytes. A lower bound while `unmeasuredIdle` is above 0. */
  idleBytes: number;
  /** Idle slots the last measurement did not size. */
  unmeasuredIdle: number;
  /** Idle slots the plan removes from this pool, and their size. */
  remove: number;
  removeBytes: number;
  blocked: number;
}

/**
 * What the idle-cache budget would remove right now: `GET /api/storage/pool-caches`. Read on
 * demand because it observes every slot through Git, and never acted on by itself.
 *
 * Within each pool the `keepWarm` most recently used idle slots stay. The rest are taken least
 * recently used first, across pools, until the idle total fits the budget. A slot that does
 * not pass the Safe prune bar is listed under `blocked` with its reason and skipped; so is one
 * the last measurement did not size, since removing it proves nothing against the budget.
 */
export interface IdleCachePlan {
  observedAt: number;
  /** When the slot sizes were measured, or null when nothing has been measured yet. */
  sizesMeasuredAt: number | null;
  budgetBytes: number | null;
  keepWarm: number;
  pools: IdleCachePoolView[];
  /** The measured idle slots' bytes. A lower bound while `unmeasuredIdle` is above 0. */
  idleBytes: number;
  /**
   * Idle slots, warm ones included, that the last measurement did not size. While any remain,
   * whether the idle caches fit the budget is unknown, and the page says so rather than reporting
   * a fit it cannot know.
   */
  unmeasuredIdle: number;
  /** Least recently used first. */
  remove: IdleCacheSlot[];
  blocked: IdleCacheBlockedSlot[];
  freesBytes: number;
  /** A lower bound while `unmeasuredIdle` is above 0. */
  afterIdleBytes: number;
  untouched: {
    leased: number;
    leasedBytes: number;
    quarantined: number;
    quarantinedBytes: number;
    warm: number;
    warmBytes: number;
  };
}

/** Why the pool-cache plan could not be built, as `GET /api/storage/pool-caches` answers it. */
export interface IdleCachePlanUnavailable {
  error: "worktrees_unavailable";
  message: string;
}
