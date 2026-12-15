import { z } from "zod";

/**
 * Automatic worktree cleanup (`automatic-worktree-cleanup`): the background sweep that runs on
 * the retention schedule and when a task ends, over four classes of checkout. Browser-safe: the
 * daemon's sweep and the Settings > Worktrees panel share these shapes.
 *
 * See `docs/worktrees-and-checks.md#automatic-worktree-cleanup-preview`.
 */

/**
 * `on` acts on whatever passes every proof, `dry-run` runs every proof and reports what it would
 * have done, `off` runs nothing. Whether Dry run and Off also pause task worktree retention's
 * returns is the operator's to decide, through `pauseRetention`. It starts unanswered (null), and
 * while it is unanswered Dry run and Off cannot be chosen: in On the question does not arise, so
 * nothing ever decides it for the operator.
 */
export const AUTOMATIC_CLEANUP_MODES = ["on", "dry-run", "off"] as const;
export type AutomaticCleanupMode = (typeof AUTOMATIC_CLEANUP_MODES)[number];

/** How long a removed leftover stays restorable in the holding area before it is purged. */
export const CLEANUP_HOLD_DEFAULT_DAYS = 3;
export const CLEANUP_HOLD_MIN_DAYS = 1;
export const CLEANUP_HOLD_MAX_DAYS = 30;

const HoldDaysSchema = z.number().int().min(CLEANUP_HOLD_MIN_DAYS).max(CLEANUP_HOLD_MAX_DAYS);

export const AutomaticCleanupConfigSchema = z
  .object({
    mode: z.enum(AUTOMATIC_CLEANUP_MODES).default("on"),
    holdDays: HoldDaysSchema.default(CLEANUP_HOLD_DEFAULT_DAYS),
    /**
     * The operator's answer to whether Dry run and Off also pause task worktree retention's
     * returns. Null until they answer; Dry run and Off need an answer first.
     */
    pauseRetention: z.boolean().nullable().default(null),
  })
  .strict();
export type AutomaticCleanupConfig = z.infer<typeof AutomaticCleanupConfigSchema>;

export const AutomaticCleanupPatchSchema = z
  .object({
    mode: z.enum(AUTOMATIC_CLEANUP_MODES).optional(),
    holdDays: HoldDaysSchema.optional(),
    pauseRetention: z.boolean().nullable().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, "automatic cleanup patch must change at least one field");

/** Why a mode cannot be saved yet, or null. Dry run and Off wait for the retention answer. */
export function automaticCleanupModeRefusal(config: Pick<AutomaticCleanupConfig, "mode" | "pauseRetention">): string | null {
  return config.mode !== "on" && config.pauseRetention === null
    ? "Choose whether Dry run and Off also pause task worktree retention before choosing Dry run or Off."
    : null;
}

/** Tolerate damaged stored configuration: an unreadable mode falls back to the default. */
export function normalizeAutomaticCleanup(value: unknown): AutomaticCleanupConfig {
  const parsed = AutomaticCleanupConfigSchema.safeParse(value ?? {});
  return parsed.success ? parsed.data : AutomaticCleanupConfigSchema.parse({});
}

/**
 * The four classes, in the order the sweep visits them:
 *  - `task-checkout`: a finished task's checkout past its retention window (task worktree retention);
 *  - `pool-lease`: a pool slot whose lease outlived its owner;
 *  - `check-residue`: check worktrees and registrations a finished check left behind;
 *  - `leftover`: task-root folders, dead registrations and empty pool folders nothing references.
 */
export const SWEEP_CLASSES = ["task-checkout", "pool-lease", "check-residue", "leftover"] as const;
export type SweepClass = (typeof SWEEP_CLASSES)[number];

export const SWEEP_CLASS_LABELS: Record<SweepClass, string> = {
  "task-checkout": "Finished task checkouts",
  "pool-lease": "Pool slot leases",
  "check-residue": "Check worktrees",
  leftover: "Leftover folders and registrations",
};

export const SWEEP_TRIGGERS = ["schedule", "task-end", "manual"] as const;
export type SweepTrigger = (typeof SWEEP_TRIGGERS)[number];

const Count = z.number().int().min(0);
const Bytes = z.number().int().min(0);

export const SweepTallySchema = z.object({ count: Count, bytes: Bytes }).strict();
export type SweepTally = z.infer<typeof SweepTallySchema>;

/** Every checkout the sweep left alone, grouped by class and by the bounded reason it gave. */
export const SweepSkipSchema = z
  .object({
    class: z.enum(SWEEP_CLASSES),
    reason: z.string().max(200),
    count: Count,
    /** True when only the operator can resolve it (a dirty tree, a state quarantine). */
    needsOperator: z.boolean(),
  })
  .strict();
export type SweepSkip = z.infer<typeof SweepSkipSchema>;

const classTally = () => z.object(Object.fromEntries(SWEEP_CLASSES.map((c) => [c, SweepTallySchema])) as
  Record<SweepClass, typeof SweepTallySchema>).strict();

export const SweepSummarySchema = z
  .object({
    startedAt: z.number().int(),
    finishedAt: z.number().int(),
    trigger: z.enum(SWEEP_TRIGGERS),
    mode: z.enum(["on", "dry-run"]),
    /** What was returned, removed or moved to the holding area, by class. In Dry run, what would have been. */
    reclaimed: classTally(),
    /** Held leftovers purged this sweep: the bytes the holding area gave back. */
    purged: SweepTallySchema,
    skipped: z.array(SweepSkipSchema).max(64),
    quarantined: z.object({ total: Count, needsOperator: Count }).strict(),
    /** Bounded and path-free. */
    errors: z.array(z.string().max(200)).max(16),
  })
  .strict();
export type SweepSummary = z.infer<typeof SweepSummarySchema>;

/**
 * One finished sweep as the daily figure counts it: when it ended and, in On, what it did. The
 * daily figure is read from these rather than from the kept run summaries: a sweep after every
 * task end can run far more often than the summaries keep, and a day's totals must not shrink
 * because the detail rolled over. Each keeps its own end time, so the window is exactly the
 * last 24 hours, to the millisecond.
 */
export const SweepRecordSchema = z
  .object({
    /** When the sweep finished. */
    at: z.number().int().nonnegative(),
    /** Sweeps this record stands for: 1, unless the limit below folded older ones into it. */
    sweeps: Count,
    reclaimed: SweepTallySchema,
    purged: SweepTallySchema,
  })
  .strict();
export type SweepRecord = z.infer<typeof SweepRecordSchema>;

/**
 * The most sweep records kept. A sweep takes seconds at the least (each removal re-runs the
 * process scan), and task ends share one sweep a minute, so a real day stays far below this.
 * Past it, the oldest record is folded into the next, keeping the later end time: the figure
 * then may count one sweep that just left the window, and never drops one still inside it.
 */
export const SWEEP_RECORD_LIMIT = 4096;

/**
 * A path the operator restored from the holding area. Restoring is the operator overruling a
 * removal, so the sweep never takes that path again: it is left for them, and listed as skipped.
 * Recorded before the move back, so a stop part-way cannot leave a restored checkout unprotected.
 */
export const RestoredPathSchema = z
  .object({
    path: z.string().min(1).max(4096),
    /** When the restore was asked for. A record whose path is gone is dropped once it is old. */
    at: z.number().int().nonnegative(),
  })
  .strict();
export type RestoredPath = z.infer<typeof RestoredPathSchema>;

/** The most restored paths kept; past it the oldest go first. */
export const RESTORED_PATH_LIMIT = 1000;

/** Why the sweep leaves a restored path alone. */
export const RESTORED_BY_OPERATOR = "you restored it from the holding area, so automatic cleanup leaves it for you; remove it in Leftover checkouts when you are done";

/** Persisted daemon state: a bounded run history, the last day's sweeps, the paths the operator restored and the digest of the last inbox notice. */
export const SweepStateSchema = z
  .object({
    runs: z.array(SweepSummarySchema).max(64).default([]),
    recent: z.array(SweepRecordSchema).max(SWEEP_RECORD_LIMIT).default([]),
    restored: z.array(RestoredPathSchema).max(RESTORED_PATH_LIMIT).default([]),
    noticeDigest: z.string().max(128).nullable().default(null),
  })
  .strict();
export type SweepState = z.infer<typeof SweepStateSchema>;

/** Read persisted sweep state; anything that does not parse reads as no history rather than failing the sweep. */
export function readSweepState(raw: unknown): SweepState {
  const parsed = SweepStateSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : SweepStateSchema.parse({});
}

export const HELD_KINDS = ["checkout", "folder", "registration"] as const;
export type HeldKind = (typeof HELD_KINDS)[number];

/** One leftover in the holding area, restorable until `purgeAt`. */
export interface HeldCheckoutView {
  id: string;
  kind: HeldKind;
  class: SweepClass;
  originalPath: string;
  heldAt: number;
  purgeAt: number;
  bytes: number | null;
}

/** Held entries per page: the view carries the newest page, and `GET .../held?offset=` the rest. */
export const HELD_PAGE_SIZE = 50;

/** One page of the holding area, newest first. */
export interface HeldPage {
  items: HeldCheckoutView[];
  offset: number;
  total: number;
}

/** The last 24 hours of sweeps, for Settings and for `worktrees.automaticCleanup.summary`. */
export type SweepDay = {
  sweeps: number;
  reclaimed: SweepTally;
  purged: SweepTally;
};

export interface AutomaticCleanupView {
  mode: AutomaticCleanupMode;
  holdDays: number;
  pauseRetention: boolean | null;
  running: boolean;
  last: SweepSummary | null;
  day: SweepDay;
  /** The newest `HELD_PAGE_SIZE` held entries; `heldTotal.count` says how many there are in all. */
  held: HeldCheckoutView[];
  heldTotal: SweepTally;
}

export function emptyClassTally(): Record<SweepClass, SweepTally> {
  return Object.fromEntries(SWEEP_CLASSES.map((c) => [c, { count: 0, bytes: 0 }])) as Record<SweepClass, SweepTally>;
}

export function totalReclaimed(summary: Pick<SweepSummary, "reclaimed">): SweepTally {
  return SWEEP_CLASSES.reduce((sum, c) => ({
    count: sum.count + summary.reclaimed[c].count,
    bytes: sum.bytes + summary.reclaimed[c].bytes,
  }), { count: 0, bytes: 0 });
}

const DAY_MS = 24 * 60 * 60 * 1000;

const addTally = (a: SweepTally, b: SweepTally): SweepTally => ({ count: a.count + b.count, bytes: a.bytes + b.bytes });

/**
 * Record one finished sweep, dropping records older than a day. Dry runs reclaim and purge
 * nothing, so they count only as sweeps.
 */
export function recordSweep(recent: readonly SweepRecord[], run: SweepSummary): SweepRecord[] {
  const none = { count: 0, bytes: 0 };
  const next: SweepRecord = {
    at: run.finishedAt,
    sweeps: 1,
    reclaimed: run.mode === "on" ? totalReclaimed(run) : none,
    purged: run.mode === "on" ? run.purged : none,
  };
  const kept = [...recent.filter((record) => record.at > run.finishedAt - DAY_MS), next].sort((a, b) => a.at - b.at);
  while (kept.length > SWEEP_RECORD_LIMIT) {
    const [oldest, following] = kept as [SweepRecord, SweepRecord];
    kept.splice(0, 2, {
      at: following.at,
      sweeps: oldest.sweeps + following.sweeps,
      reclaimed: addTally(oldest.reclaimed, following.reclaimed),
      purged: addTally(oldest.purged, following.purged),
    });
  }
  return kept;
}

/** The sweeps that finished in the 24 hours before `now`, summed. */
export function sweepDay(recent: readonly SweepRecord[], now: number): SweepDay {
  return recent.filter((record) => record.at > now - DAY_MS && record.at <= now).reduce<SweepDay>((day, record) => ({
    sweeps: day.sweeps + record.sweeps,
    reclaimed: addTally(day.reclaimed, record.reclaimed),
    purged: addTally(day.purged, record.purged),
  }), { sweeps: 0, reclaimed: { count: 0, bytes: 0 }, purged: { count: 0, bytes: 0 } });
}
