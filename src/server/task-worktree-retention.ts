import { cleanupOwned } from "./worktrees/cleanup-receipts.ts";
import type { OrdinaryCleanup } from "./worktrees/ordinary-cleanup.ts";
import { ArchiveCaptureStore } from "./archives/capture-store.ts";
import type { Registry } from "./registry.ts";
import type { TaskManager } from "./tasks.ts";
import { checkoutDiagnosticClass, orphanedWorktreeReclaimMode, worktreeCleanupReportOnly } from "./worktrees/orphaned-task-checkout.ts";
import { getWorktreesConfig } from "./worktrees/config.ts";
import { holdsOnlyNativeLeases, nativeLeaseAutoReturnEnabled, nativeLeaseAutoReturnMode } from "./worktrees/native-lease-return.ts";
import { RETENTION_DAY_MS, TASK_RETENTION_DEFAULT_DAYS, RETENTION_OBSERVE_INTERVAL_MS, worktreeRetentionCutoff } from "@shared/worktree-retention.ts";
import {
  claimTaskWorktreeCleanup,
  completeTaskWorktreeCleanup,
  deferTaskWorktreeCleanup,
  deleteTaskWorktreeRetention,
  getTask,
  getTaskWorktreeRetention,
  taskOwesWorktreeReturn,
  holdTaskWorktreeRetention,
  listTaskWorktreeRetention,
  listOrphanedTaskWorktreeRetentionIds,
  recordTaskWorktreeObservation,
  recoverAbandonedTaskWorktreeCleanups,
  releaseTaskWorktreeCleanupClaim,
  type RetentionObservationOutcome,
  type TaskWorktreeRetentionRow,
} from "./db.ts";
import {
  defaultWorktreeActivityDeps,
  readFailureClass,
  taskActivityFingerprint,
  type ActivityFingerprint,
} from "./git/worktree-activity.ts";
import { unref } from "./util/timers.ts";
import { randomUUID } from "node:crypto";
import type { AutomaticReclaimOutcome, AutomaticReclaimRequest } from "./tasks.ts";
// Re-exported below: the generation and the eligibility rule live in their own module because
// the database writer derives them too, inside the transaction that protects a ledger row.
import {
  isRetentionCandidate,
  isRetentionRetryable,
  taskResourceGeneration,
} from "./task-resource-generation.ts";
import { taskHasWorktrees, taskRepoRefs } from "@shared/task-repos.ts";
import { isTerminalTask } from "@shared/task-status.ts";
import { AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { featureEnabled } from "./feature-flags/index.ts";
import type { Task } from "@shared/types.ts";

function logRetentionOutcome(taskId: string, blocker?: string): void {
  // Production blockers are path-free sentences. Keep unexpected dependency text out of logs.
  const reason = blocker && /[/\\\r\n]/.test(blocker) ? "checkout return could not be verified" : blocker?.slice(0, 180);
  console.info(`[worktrees] ${JSON.stringify({ event: "retention", taskId: taskId.slice(0, 80),
    outcome: blocker === undefined ? "removed" : "held", blocker: reason ?? null })}`);
}

// The daemon's durable, task-level worktree activity clock, and the sweep that acts on it.
//
// It answers one question on a slow loop - "when did anything Git-visible last change in this
// terminal task's checkouts?" - writes the answer and the configured deadline it implies to the
// `task_worktree_retention` ledger, and once that deadline passes without a change, hands the
// task to `TaskManager` to be reclaimed.
//
// **It still removes nothing itself.** Not a slot reset, not a Treehouse return, not a
// `git worktree remove`, not a terminal home stop, not a task field cleared. Every destructive
// act goes through the reclaim core `TaskManager` already owns, reached through ONE injected
// dependency (`RetentionCleanupDeps.reclaim`) - so this module imports no provider, no
// allocator and no teardown function, and a source scan in
// `test/task-worktree-retention-observer.test.ts` keeps it that way. The ownership direction
// is fixed: terminal task -> this sweep -> `TaskManager` -> provider-aware teardown.
//
// The sweep is deliberately boring and its bias is always toward keeping a tree alive:
//
//  - It only ever looks at `done` / `failed` / `cancelled` tasks that still hold a worktree.
//  - It seeds a full window at the FIRST successful observation of a set of resources, never
//    from `updated_at`, `completedAt`, or a file mtime - none of which can prove when a
//    checkout was last touched, and all of which would silently backdate a tree that this
//    build has never actually looked at.
//  - An unreadable tree records a reason and moves no deadline, and can never be claimed: a
//    claim requires a FRESH successful probe that still matches the fingerprint the deadline
//    was granted against, so "we could not look" is never permission to delete.
//  - A stale pass cannot write onto resources that were replaced while it was running.
//  - Anything uncertain - an unknown probe, a refusing provider, an unpublishable archive, a
//    partial release - keeps every durable resource fact and retries with backoff. The tree
//    stays past due; a failure to clean it is never converted into another full window of life.

export { isRetentionCandidate, taskResourceGeneration };

/** The blocker report-only retention records on a due checkout that passed every read-only proof. */
export const REPORT_ONLY_ELIGIBLE = "report only: checkout passed read-only eligibility checks";

export function backgroundWorktreeCleanupMode(): "report-only" | "enforce" {
  return worktreeCleanupReportOnly() ? "report-only" : "enforce";
}

/**
 * Existing Worktrees diagnostics, with bounded output and no checkout paths or private claim
 * data.
 *
 * `slotPath` is the dispatcher's `worktreeSlotPath`, supplied by the caller so this module
 * imports nothing that owns teardown.
 */
export async function backgroundWorktreeRetentionStatus(
  tasks: readonly Task[],
  slotPath: (taskId: string, position: number) => string,
) {
  const owners = new Map(tasks.filter(isRetentionRetryable).map((task) => [task.id, task]));
  const rows = listTaskWorktreeRetention().flatMap((row) => {
    const task = owners.get(row.taskId);
    if (!task || row.generation !== taskResourceGeneration(task)) return [];
    return [{ task, row }];
  });
  const entries = await Promise.all(rows.slice(0, 100).map(async ({ task, row }) => {
    const refs = taskRepoRefs(task).filter((ref) => ref.worktreePath);
    return {
      taskId: task.id,
      // One entry per held checkout, identified by its repository position, never by path.
      // `class` is what is on disk there right now, read from the filesystem for this response
      // and never cached. `dangling-link` is what an orphan looks like; the blocker below says
      // whether its full proof passed.
      checkouts: await Promise.all(refs.map(async (ref) => ({
        position: ref.position,
        provider: ref.provider,
        class: await checkoutDiagnosticClass(ref, slotPath(task.id, ref.position)),
      }))),
      unownedSince: row.unownedSince,
      cleanupDueAt: row.unownedSince !== null ? row.cleanupDueAt : null,
      blocker: row.lastError,
    };
  }));
  return {
    mode: backgroundWorktreeCleanupMode(),
    orphanReclaim: orphanedWorktreeReclaimMode(),
    nativeLeaseReturn: nativeLeaseAutoReturnMode(),
    entries,
    total: rows.length,
  };
}

/** Default window, retained for callers that need the shipped policy rather than current config. */
export const RETENTION_WINDOW_MS = TASK_RETENTION_DEFAULT_DAYS * RETENTION_DAY_MS;

/**
 * How often the observer looks.
 *
 * Fixed, internal, and materially shorter than the window so a change late in a tree's life is
 * seen well before the deadline it resets. Deliberately NOT `MISSION_WORKTREE_SWEEP_MS`: that
 * setting tunes native pool maintenance and can be set to 0 to switch it off entirely, and the
 * approved policy has no off switch. A retention clock that stopped whenever an operator
 * quietened pool reconciliation would freeze every deadline in place without saying so.
 */
export { RETENTION_OBSERVE_INTERVAL_MS };

/** How many checkouts are probed at once. Bounded so a large stale fleet stays background work. */
export const RETENTION_PROBE_CONCURRENCY = 4;

/**
 * How long a nudge waits before it runs, so the burst of events a finishing task produces is
 * one targeted pass rather than one per event.
 */
export const RETENTION_NUDGE_DELAY_MS = 3_000;

/**
 * The first retry delay after a due cleanup fails, and the ceiling it doubles toward.
 *
 * The intervals are 1h, 2h, 4h, … capped at a day - a true doubling from the FIRST failure,
 * not from the second. That matters because every retry is another destructive attempt against
 * a provider that has already refused once, and an interval that repeats before it doubles buys
 * an extra early one.
 *
 * The observation cadence is the real floor: a retry cannot happen sooner than the next pass.
 */
export const RETENTION_RETRY_BASE_MS = 60 * 60 * 1000;
export const RETENTION_RETRY_MAX_MS = 24 * 60 * 60 * 1000;

/**
 * How long to wait before attempting this task again, doubling each time it fails.
 *
 * Derived from the row rather than from an `attempts` column, and the two numbers it reads are
 * the exact endpoints of the interval that just elapsed: `retry_at` is when this attempt became
 * allowed, and `last_attempt_at` is when the PREVIOUS one ran. Their difference is the delay
 * that was granted last time, so doubling it is a real attempt progression - 1h, 2h, 4h - and
 * not an approximation of one.
 *
 * The row is the one read during observation, BEFORE the claim: claiming overwrites
 * `last_attempt_at` with the current time, which would erase the interval this needs.
 *
 * A row with no prior retry starts at the base. So does one whose endpoints cannot describe an
 * interval - a first failure, a claim reopened after a daemon death (which resets
 * `last_attempt_at` for exactly this reason, so a long outage is not mistaken for a long
 * backoff), or a clock that moved backwards. Starting over at an hour is the conservative
 * direction for a schedule whose only job is to stop hammering a provider.
 */
export function nextRetryDelayMs(
  row: Pick<TaskWorktreeRetentionRow, "retryAt" | "lastAttemptAt">,
  baseMs: number,
  maxMs: number,
): number {
  const previous =
    row.retryAt !== null && row.lastAttemptAt !== null ? row.retryAt - row.lastAttemptAt : 0;
  if (previous < baseMs) return Math.min(baseMs, maxMs);
  return Math.min(maxMs, previous * 2);
}

/**
 * The only route from this module to anything destructive, stated as data.
 *
 * There is exactly one function here that removes anything, `reclaim`, and it is `TaskManager`'s
 * queued automatic entry - not a provider, not the allocator, not `teardownWorktree`. The rest
 * are ledger transitions and one browser-facing refresh. Nothing in this file may import a
 * teardown path directly, and the source scan in the observer's tests enforces that, so the
 * shape below is the complete inventory of what automatic retention is able to do.
 *
 * Optional on `RetentionObserverDeps`: an observer constructed without it behaves exactly as
 * the observation-only build did, which is what the zero-cleanup tests continue to drive.
 */
export interface RetentionCleanupDeps {
  /** A held submission can only be released by reviewed recovery. */
  cleanupOwned?: (taskId: string) => boolean;
  sourceUnavailable?: (taskId: string) => boolean;
  /** CAS the ledger row into a claim, given a generation and a FRESH matching fingerprint. */
  claim: typeof claimTaskWorktreeCleanup;
  /** Hand the task to `TaskManager`'s repository-serialized automatic reclaim. */
  reclaim: (
    request: AutomaticReclaimRequest,
  ) => Promise<AutomaticReclaimOutcome | { kind: "not-queued" }>;
  /** Drop the row once the task provably holds nothing left to release. */
  complete: typeof completeTaskWorktreeCleanup;
  /** Read a row without writing one. Used only to find an unfinished cleanup to resume. */
  readRow: typeof getTaskWorktreeRetention;
  /** Keep the due boundary, record a bounded reason, back off. */
  defer: typeof deferTaskWorktreeCleanup;
  /** Hand the row back to plain observation, unpenalised. */
  release: typeof releaseTaskWorktreeCleanupClaim;
  /** Reopen claims left behind by a daemon that died mid-attempt. Once, at start. */
  recoverAbandoned: typeof recoverAbandonedTaskWorktreeCleanups;
  /** Re-derive the browser-safe summary and emit the ordinary whole-task update. */
  refreshSummary: (taskId: string) => void;
  /** A value only one attempt holds. Seam so a test can assert on exact tokens. */
  mintToken: () => string;
  retryBaseMs: number;
  retryMaxMs: number;
}

export const defaultRetentionCleanupDeps: Omit<RetentionCleanupDeps, "reclaim" | "refreshSummary"> = {
  cleanupOwned: id => {
    const task = getTask(id);
    return !!task && cleanupOwned(taskRepoRefs(task).flatMap(ref => ref.worktreePath ? [ref.worktreePath] : []));
  },
  sourceUnavailable: id => new ArchiveCaptureStore().heldForTask(id),
  claim: claimTaskWorktreeCleanup,
  complete: completeTaskWorktreeCleanup,
  readRow: getTaskWorktreeRetention,
  defer: deferTaskWorktreeCleanup,
  release: releaseTaskWorktreeCleanupClaim,
  recoverAbandoned: recoverAbandonedTaskWorktreeCleanups,
  mintToken: () => randomUUID(),
  retryBaseMs: RETENTION_RETRY_BASE_MS,
  retryMaxMs: RETENTION_RETRY_MAX_MS,
};

/**
 * Everything the retention sweep can do, stated as data.
 *
 * Note what is still absent and cannot be added without changing this shape: there is no
 * `WorktreeManager`, no `teardownWorktree`, no provider, no allocator, no filesystem removal.
 * The single destructive capability lives behind `cleanup.reclaim`, which is `TaskManager`'s
 * own guarded entry - so this service is structurally incapable of releasing anything except
 * by asking the class that owns the lifecycle to do it.
 */
export interface RetentionObserverDeps {
  destroyTerminalQuarantines?: () => Promise<void>;
  /**
   * Automatic worktree cleanup, run after every full pass (`schedule`) and every targeted pass a
   * finishing task or departing session asked for (`task-end`). One scheduler for both: the sweep
   * has no timer of its own, so it can never run against a half-finished retention pass.
   */
  afterPass?: (result: RetentionPassResult, trigger: "schedule" | "task-end") => Promise<void>;
  /** The in-memory task set. The registry's map, which startup reconciliation has filled. */
  listTasks: () => Task[];
  /** Authoritative re-read immediately before a write. SQLite, not the map. */
  reloadTask: (id: string) => Task | undefined;
  probe: (task: Task) => Promise<ActivityFingerprint>;
  record: typeof recordTaskWorktreeObservation;
  listOrphans: () => string[];
  deleteRow: (taskId: string) => void;
  now: () => number;
  intervalMs: number;
  /** Read after the async probe so a setting changed during a pass wins before claim. */
  retentionMs: () => number;
  concurrency: number;
  /** Timer seam. Returns a canceller, so a test drives passes without real time. */
  schedule: (fn: () => void, ms: number) => () => void;
  /**
   * The due-cleanup half. Absent means observe only - no claim is ever taken and no task is
   * ever handed to `TaskManager`, which is the shape the zero-cleanup tests construct.
   */
  departure?: {
    useBlocker: (task: Task) => string | null;
    occupancyBlocker: (task: Task) => Promise<string | null>;
    /** `early` is a claim taken before the window ended, which the window cannot veto. */
    canReclaim?: (row: TaskWorktreeRetentionRow, early?: boolean) => boolean;
    readonly reportOnlyBlocker?: (task: Task, path: string) => Promise<string | null>;
    /**
     * Null when this task's checkouts can go back before the window ends: it holds only native
     * pool slots and each is proved clean and published right now. Otherwise a reason, and the
     * window decides as it always did. Absent means no task is ever returned early.
     */
    earlyReturnBlocker?: (task: Task) => Promise<string | null>;
    /**
     * Null when a task whose window has ended may be returned. Otherwise the reason it is held
     * instead: with automatic worktree cleanup on, a pool slot goes back at its deadline only on
     * the same proof as an early return (clean and published), never archived and reset over
     * local work. Absent means the window alone decides, as it always did.
     */
    windowReturnBlocker?: (task: Task) => Promise<string | null>;
  };
  cleanup?: RetentionCleanupDeps;
}

export const defaultRetentionObserverDeps: Omit<RetentionObserverDeps, "listTasks"> = {
  reloadTask: getTask,
  probe: (task) => taskActivityFingerprint(task, defaultWorktreeActivityDeps),
  record: recordTaskWorktreeObservation,
  listOrphans: listOrphanedTaskWorktreeRetentionIds,
  deleteRow: deleteTaskWorktreeRetention,
  now: Date.now,
  intervalMs: RETENTION_OBSERVE_INTERVAL_MS,
  retentionMs: () => getWorktreesConfig().taskRetentionDays * RETENTION_DAY_MS,
  concurrency: RETENTION_PROBE_CONCURRENCY,
  schedule: (fn, ms) => {
    const timer = unref(setTimeout(fn, ms));
    return () => clearTimeout(timer);
  },
};

/** Read live rollout settings during observation and before provider return. */
export function createDaemonRetentionObserver(
  registry: Pick<Registry, "listTasks" | "refreshTaskAutomaticCleanup">,
  tasks: Pick<TaskManager, "backgroundWorktreeUseBlocker" | "backgroundWorktreeOccupancyBlocker" |
    "backgroundWorktreeReportOnly" | "backgroundWorktreeActivity" | "enqueueRetentionCleanup" |
    "backgroundNativeEarlyReturnBlocker" | "backgroundPoolSlotWindowBlocker"> & Partial<Pick<TaskManager, "destroyTerminalQuarantines">>,
  now = Date.now,
  afterPass?: RetentionObserverDeps["afterPass"],
): TaskWorktreeRetentionObserver {
  const { retentionMs } = defaultRetentionObserverDeps;
  const reportOnlyBlocker = (task: Task, path: string) => tasks.backgroundWorktreeReportOnly(task, path);
  return new TaskWorktreeRetentionObserver({
    ...defaultRetentionObserverDeps,
    destroyTerminalQuarantines: tasks.destroyTerminalQuarantines?.bind(tasks),
    afterPass,
    // Orphan-aware: the default Git probe, plus the orphaned-checkout class. The same probe
    // re-reads the checkouts inside TaskManager's guards.
    probe: (task) => tasks.backgroundWorktreeActivity(task),
    listTasks: () => registry.listTasks(),
    now,
    retentionMs,
    departure: {
      useBlocker: (task) => tasks.backgroundWorktreeUseBlocker(task),
      occupancyBlocker: (task) => tasks.backgroundWorktreeOccupancyBlocker(task),
      canReclaim: (row, early) => backgroundWorktreeCleanupMode() !== "report-only"
        && row.unownedSince !== null
        && (early === true || worktreeRetentionCutoff(row.lastChangedAt, row.unownedSince, retentionMs()) <= now()),
      earlyReturnBlocker: (task) => tasks.backgroundNativeEarlyReturnBlocker(task),
      windowReturnBlocker: (task) => featureEnabled(AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID)
        ? tasks.backgroundPoolSlotWindowBlocker(task)
        : Promise.resolve(null),
      get reportOnlyBlocker() {
        return backgroundWorktreeCleanupMode() === "report-only" ? reportOnlyBlocker : undefined;
      },
    },
    cleanup: {
      ...defaultRetentionCleanupDeps,
      reclaim: (request) => tasks.enqueueRetentionCleanup(request),
      refreshSummary: (taskId) => registry.refreshTaskAutomaticCleanup(taskId),
    },
  });
}

/** What one pass did, for logging and for tests to assert against. */
export interface RetentionPassResult {
  observed: number;
  pruned: number;
  outcomes: Record<string, number>;
  /** Per due-task cleanup result, keyed by the transition it produced. */
  cleanups: Record<string, number>;
  /** The tasks whose checkouts this pass returned, and whether they held only pool slots. */
  reclaimed: Array<{ taskId: string; poolOnly: boolean }>;
}

export class TaskWorktreeRetentionObserver {
  private readonly deps: RetentionObserverDeps;
  private stopped = false;
  private started = false;
  private cancelTimer: (() => void) | null = null;
  /**
   * Every pass, full or targeted, runs after all those queued before it. Passes never overlap,
   * so no tree is probed by two at once, and none waits on one queued AFTER it, so there is no
   * cycle to deadlock on. Never rejects.
   */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly nudged = new Set<string>();
  private cancelNudge: (() => void) | null = null;

  constructor(deps: RetentionObserverDeps) {
    this.deps = deps;
  }

  /**
   * Begin observing: one pass now, then the next scheduled from the COMPLETION of the current
   * one rather than on a fixed interval, so a slow pass over a large fleet delays its successor
   * instead of overlapping it.
   *
   * Call this only after the first completed discovery sweep. Before that, session and task
   * reconciliation has not established who owns what, and a pass run against a half-filled map
   * would seed windows for resources whose ownership is about to change - costing every one of
   * them a needless replacement on the very next pass.
   */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    const cleanup = this.deps.cleanup;
    if (cleanup) {
      // A `claimed` row at this exact moment cannot belong to anybody: this process has just
      // started and holds no claims, so whoever minted that token died mid-attempt. Reopened
      // as RETRY rather than as plain observing, because a crash during provider teardown is
      // genuinely ambiguous - the tree may be half-removed and the lease may or may not be
      // back - and the retry then runs after startup reconciliation has re-established what
      // the task actually still owns. The deadline is untouched either way.
      const reopened = cleanup.recoverAbandoned(this.deps.now());
      if (reopened > 0) {
        console.log(`[retention] reopened ${reopened} cleanup claim(s) left by a previous run`);
      }
    }
    this.armRetry();
    void this.tick();
  }

  private retries?: Pick<OrdinaryCleanup, "connectRetries" | "nextRetry" | "runDueRetries">;
  private cancelRetry?: () => void;
  private drainingRetries = false;

  attachRetries(owner: NonNullable<TaskWorktreeRetentionObserver["retries"]>) {
    this.retries = owner;
    owner.connectRetries(() => this.armRetry());
  }

  private armRetry() {
    this.cancelRetry?.();
    this.cancelRetry = undefined;
    const owner = this.retries;
    if (!owner || !this.started || this.stopped || this.drainingRetries) return;
    const due = owner.nextRetry();
    if (due === null) return;
    this.cancelRetry = this.deps.schedule(() => {
      this.drainingRetries = true;
      void this.serialized(async () => {
        if (!this.stopped) await owner.runDueRetries();
      }).catch(error => console.error("[retention] ordinary check failed", error))
        .finally(() => {
          this.drainingRetries = false;
          this.armRetry();
        });
    }, Math.max(0, due - this.deps.now()));
  }

  private tick(): void {
    if (this.stopped) return;
    void this.serialized(() => this.runPass())
      .catch((err) => {
        console.error("[retention] observation pass failed:", err);
      })
      .finally(() => {
        if (this.stopped) return;
        this.cancelTimer = this.deps.schedule(() => {
          this.cancelTimer = null;
          this.tick();
        }, this.deps.intervalMs);
      });
  }

  private serialized<T>(run: () => Promise<T>): Promise<T> {
    const result = this.queue.then(run);
    this.queue = result.catch(() => {});
    return result;
  }

  /**
   * Observe these tasks soon, instead of at the next scheduled pass. Used when something just
   * happened that can end a task's use of its checkouts: it finished, or its session left.
   *
   * Nothing here is authorization. The targeted pass runs the same observation, the same
   * departure proof and the same guarded reclaim as the full one; it only runs sooner. Calls
   * inside the delay coalesce into one pass, which queues behind any pass already in flight.
   */
  nudge(taskIds: Iterable<string>, quarantineScope?: string | null): void {
    if (!this.started || this.stopped) return;
    for (const id of taskIds) this.nudged.add(id);
    if (quarantineScope !== undefined) this.quarantineScopes.add(quarantineScope);
    if ((!this.nudged.size && !this.quarantineScopes.size) || this.cancelNudge) return;
    this.cancelNudge = this.deps.schedule(() => {
      this.cancelNudge = null;
      this.serialized(() => this.runNudged())
        .catch((err) => console.error("[retention] targeted pass failed:", err));
    }, RETENTION_NUDGE_DELAY_MS);
  }

  private readonly quarantineScopes = new Set<string | null>();

  private async runNudged(): Promise<void> {
    const ids = new Set(this.nudged);
    this.nudged.clear();
    const scopes = new Set(this.quarantineScopes);
    this.quarantineScopes.clear();
    if (this.stopped) return;
    const scan = scopes.size > 0 && !worktreeCleanupReportOnly();
    if (scan) {
      const candidates = scopes.has(null) ? this.deps.listTasks() : Array.from(scopes, id => id && this.deps.reloadTask(id));
      for (const task of candidates) {
        if (task && task.status === "done" && taskRepoRefs(task).some(ref => ref.provider === "mission") &&
            taskOwesWorktreeReturn(task)) ids.add(task.id);
      }
    }
    const result = ids.size ? await this.runPass(ids, false) : { observed: 0, pruned: 0, outcomes: {}, cleanups: {}, reclaimed: [] };
    if (scan && !this.stopped) await this.deps.destroyTerminalQuarantines?.();
    if (!this.stopped) await this.afterPass(result, "task-end");
  }

  private async afterPass(result: RetentionPassResult, trigger: "schedule" | "task-end"): Promise<void> {
    try {
      await this.deps.afterPass?.(result, trigger);
    } catch (error) {
      console.error("[retention] automatic cleanup sweep failed:", error);
    }
  }

  /**
   * Stop, and wait for a pass already in flight.
   *
   * Awaited in daemon shutdown BEFORE `worktrees.stop()`, for the same reason the workflow
   * engine is: a probe is reading checkouts the allocator is about to reconcile, and a read
   * left running past the allocator's teardown would report `unknown` about trees that were
   * perfectly healthy when it started - writing a diagnosis nobody can act on.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    this.cancelRetry?.();
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.cancelNudge?.();
    this.cancelNudge = null;
    this.nudged.clear();
    await this.queue;
  }

  /**
   * One full observation pass. Exposed for tests, which drive it directly rather than through
   * the timer.
   *
   * Order matters: prune first, observe second. Pruning is answered from SQLite (a task that
   * was deleted, rescheduled out of a terminal state, or has no checkout left), so doing it
   * first means the observation loop never spends a Git probe on a task whose row is about to
   * be dropped anyway.
   */
  async runPass(only?: ReadonlySet<string>, sweep = !only): Promise<RetentionPassResult> {
    const outcomes: Record<string, number> = {};
    const cleanups: Record<string, number> = {};
    const reclaimed: RetentionPassResult["reclaimed"] = [];
    let pruned = 0;
    // A targeted pass only ever observes the tasks it was asked about; the full pass prunes.
    for (const id of only ? [] : this.deps.listOrphans()) {
      if (this.stopped) break;
      this.deps.deleteRow(id);
      pruned += 1;
    }

    // The KEEPING rule, not the seeding one. A task whose cleanup released its final checkout
    // and then failed on the terminal home holds no worktree, so the seeding rule would drop it
    // from the sweep entirely and its row would sit in `retry` with nothing ever coming back
    // for it. `observe` refuses to seed a clock for one of these; it only finishes them.
    const candidates = this.deps.listTasks().filter((task) => isRetentionRetryable(task) && (!only || only.has(task.id)));
    let next = 0;
    const worker = async (): Promise<void> => {
      while (!this.stopped) {
        const task = candidates[next++];
        if (!task) return;
        try {
          if (this.deps.cleanup?.sourceUnavailable?.(task.id)) continue;
          const observed = await this.observe(task);
          if (observed.outcome) {
            outcomes[observed.outcome] = (outcomes[observed.outcome] ?? 0) + 1;
          }
          if (!observed.due) continue;
          const cleanup = await this.reclaimDue(observed.due);
          if (cleanup) cleanups[cleanup] = (cleanups[cleanup] ?? 0) + 1;
          if (cleanup === "reclaimed") reclaimed.push({ taskId: task.id, poolOnly: holdsOnlyNativeLeases(task) });
        } catch (error) {
          outcomes.failed = (outcomes.failed ?? 0) + 1;
          logRetentionOutcome(task.id, `retention observation or cleanup failed (${readFailureClass(error)})`);
        }
      }
    };
    const workers = Array.from(
      { length: Math.max(1, Math.min(this.deps.concurrency, candidates.length)) },
      worker,
    );
    await Promise.all(workers);
    if (!only && !this.stopped) await this.deps.destroyTerminalQuarantines?.();
    const result = { observed: candidates.length, pruned, outcomes, cleanups, reclaimed };
    if (sweep && !this.stopped) await this.afterPass(result, only ? "task-end" : "schedule");
    return result;
  }

  /**
   * Observe one task: hash its checkouts, then write the result against the generation the
   * task ACTUALLY has at write time.
   *
   * The re-read is the whole race guard, and it is a re-read from SQLite rather than from the
   * registry map because the map is a projection that a concurrent event may not have reached
   * yet. Between the generation computed before the probe and the one computed after it, a
   * re-dispatch, a reschedule or a partial release can have happened; when it has, the write is
   * abandoned rather than retargeted, because the fingerprint in hand describes trees that are
   * no longer the ones the task owns.
   */
  private async observe(task: Task): Promise<{
    outcome: RetentionObservationOutcome | null;
    due: DueCleanup | null;
  }> {
    const departure = this.deps.departure;
    const before = taskResourceGeneration(task);
    const hold = (reason: string) => {
      holdTaskWorktreeRetention(task.id, reason, this.deps.now(), before);
      this.deps.cleanup?.refreshSummary(task.id);
      logRetentionOutcome(task.id, reason);
      return { outcome: "unknown-recorded" as const, due: null };
    };
    const blocked = departure?.useBlocker(task);
    if (blocked) return hold(blocked);
    // No checkout left: this task is not being CLOCKED any more - there is nothing Git-visible
    // to read and no window that could move - but its cleanup may still be unfinished, because
    // a teardown can hand back the final tree and then fail on the terminal home. That row
    // stays retryable until the release completes. `record` is deliberately not reached from
    // here, so nothing ever seeds a clock for a home that never had one.
    if (!taskHasWorktrees(task)) return { outcome: null, due: this.unfinishedCleanup(task) };

    const prior = departure ? getTaskWorktreeRetention(task.id) : null;
    let occupancyBlocker: string | null = null;
    if (departure && (prior?.unownedSince == null || prior.generation !== before)) {
      occupancyBlocker = await departure.occupancyBlocker(task);
    }
    let fingerprint: ActivityFingerprint;
    try {
      fingerprint = occupancyBlocker ? { kind: "unknown", reason: occupancyBlocker } : await this.deps.probe(task);
    } catch (err) {
      // Classified, never `String(err)`: a filesystem error's message carries the path of the
      // file it failed on, and this reason is persisted. See `readFailureClass`.
      fingerprint = { kind: "unknown", reason: `probe threw (${readFailureClass(err)})` };
    }
    if (this.stopped) return { outcome: null, due: null };

    const current = this.deps.reloadTask(task.id);
    if (!current || !isRetentionCandidate(current)) return { outcome: null, due: null };
    const after = taskResourceGeneration(current);
    if (after !== before) return { outcome: null, due: null };
    const stillBlocked = departure?.useBlocker(current);
    if (stillBlocked) return hold(stillBlocked);
    if (departure && fingerprint.kind === "unknown" &&
        (prior?.unownedSince == null || prior.generation !== before)) return hold(fingerprint.reason);

    const now = this.deps.now();
    const result = this.deps.record({
      taskId: task.id,
      generation: after,
      fingerprint: fingerprint.kind === "known" ? fingerprint.digest : null,
      reason: fingerprint.kind === "unknown" ? fingerprint.reason : null,
      now,
      retentionMs: this.deps.retentionMs(),
      verifyDeparture: Boolean(departure),
    });

    // Is this task now due, and did THIS observation establish the fact a claim needs?
    //
    // The fingerprint handed forward is the one that was just read from the real checkouts, so
    // the claim below is never taken on a value the ledger merely remembers. Every path that
    // did not produce a trustworthy fresh digest - an unknown read, a refused write, a
    // generation that moved under the pass - yields no candidate at all, which is what makes
    // "we could not look" structurally unable to authorize a deletion.
    const row = result.row;
    if (fingerprint.kind === "unknown") logRetentionOutcome(task.id, fingerprint.reason);
    const reportOnlyBlocker = departure?.reportOnlyBlocker;
    if (departure && reportOnlyBlocker && row && fingerprint.kind === "known" &&
        row.unownedSince !== null && row.cleanupDueAt <= now) {
      let reason = await departure.occupancyBlocker(current);
      for (const ref of taskRepoRefs(current)) {
        if (reason) break;
        if (ref.worktreePath) reason = await reportOnlyBlocker(current, ref.worktreePath);
      }
      const protectedAgain = departure.useBlocker(current);
      if (protectedAgain) return hold(protectedAgain);
      const blocker = reason ?? REPORT_ONLY_ELIGIBLE;
      this.deps.record({
        taskId: task.id, generation: after, fingerprint: null, now, retentionMs: this.deps.retentionMs(),
        reason: blocker,
      });
      logRetentionOutcome(task.id, blocker);
      return { outcome: result.outcome, due: null };
    }
    if (
      !this.deps.cleanup
      || !row
      || fingerprint.kind !== "known"
      || row.generation !== after
      || row.fingerprint !== fingerprint.digest
      || (row.retryAt !== null && row.retryAt > now)
      || row.cleanupState === "claimed"
    ) {
      return { outcome: result.outcome, due: null };
    }
    if (row.cleanupDueAt > now) {
      // Not due by the window. A task whose native pool slots are all proved clean and
      // published right now does not have to wait for it: the slot is a shared, bounded
      // resource and holding it for a finished task is what starves the pool. This only ever
      // brings a return forward after a verified departure; whatever the proof refuses leaves
      // the window exactly as it was.
      const early = row.unownedSince !== null && row.cleanupDueAt !== 0 && departure?.earlyReturnBlocker
        ? (await departure.earlyReturnBlocker(current)) === null
        : false;
      if (!early) return { outcome: result.outcome, due: null };
      return {
        outcome: result.outcome,
        due: { taskId: task.id, generation: after, fingerprint: fingerprint.digest, row, early: true },
      };
    }
    const windowBlocker = departure?.windowReturnBlocker ? await departure.windowReturnBlocker(current) : null;
    if (windowBlocker) {
      // Held, not forced: the deadline stays where it is, and the reason is what Settings and
      // the sweep's summary report until the work is published or the operator acts.
      this.deps.record({
        taskId: task.id, generation: after, fingerprint: null, now, retentionMs: this.deps.retentionMs(),
        reason: windowBlocker,
      });
      logRetentionOutcome(task.id, windowBlocker);
      return { outcome: result.outcome, due: null };
    }
    return {
      outcome: result.outcome,
      due: { taskId: task.id, generation: after, fingerprint: fingerprint.digest, row },
    };
  }

  /**
   * The due form of an unfinished cleanup: no probe, no clock, only the row's own retry.
   *
   * There is no fingerprint to take and none is needed. What a fingerprint buys is "never
   * destroy a checkout somebody has worked in", and this task has no checkout left - what
   * remains is a terminal home, which holds no unpushed work. The row's stored value is handed
   * back unchanged so the claim still compares against exactly what it recorded.
   *
   * Returns nothing unless a row already exists and a previous attempt already put it in
   * `retry`. A home-only task that never had a row gets none here.
   */
  private unfinishedCleanup(task: Task): DueCleanup | null {
    const cleanup = this.deps.cleanup;
    if (!cleanup || !task.homeName || this.deps.departure?.reportOnlyBlocker) return null;
    const row = cleanup.readRow(task.id);
    if (!row || row.cleanupState !== "retry") return null;
    const now = this.deps.now();
    if (row.retryAt !== null && row.retryAt > now) return null;
    // The row must already name what the task holds now. A cleanup that shrank the resource set
    // adopts it on the way into `retry`, so this matches for the case that produced it and
    // refuses anything else rather than acting on a stale identity.
    if (row.generation !== taskResourceGeneration(task)) return null;
    return { taskId: task.id, generation: row.generation, fingerprint: row.fingerprint, row };
  }

  /**
   * One due task: claim it durably, ask `TaskManager` to reclaim it, and record what happened.
   *
   * Every branch below either finishes the clock, hands it back to plain observation, or leaves
   * it exactly where it was and schedules a retry. None of them ever moves `last_changed_at` or
   * `cleanup_due_at` forward - the only thing in the product that may do that is a successful
   * observation of genuinely changed Git state, which is the whole reason a failed cleanup
   * cannot quietly buy a checkout another month.
   */
  private async reclaimDue(due: DueCleanup): Promise<string | null> {
    const cleanup = this.deps.cleanup;
    if (!cleanup || this.stopped || cleanup.sourceUnavailable?.(due.taskId)) return null;
    const departure = this.deps.departure;
    const policyAllowsReturn = () => !cleanup.cleanupOwned?.(due.taskId) && (departure?.canReclaim?.(due.row, due.early) ?? true);
    if (!policyAllowsReturn()) {
      logRetentionOutcome(due.taskId, "retention policy no longer allows return");
      return null;
    }
    const token = cleanup.mintToken();
    const claim = cleanup.claim({
      taskId: due.taskId,
      generation: due.generation,
      fingerprint: due.fingerprint,
      token,
      now: this.deps.now(),
      requireDeparture: Boolean(this.deps.departure),
      early: due.early,
    });
    // Refused claims are ordinary, not errors: another pass or another daemon got there first,
    // the deadline moved, or the task was replaced between the probe and the transaction.
    if (!claim.claimed) {
      logRetentionOutcome(due.taskId, "cleanup eligibility changed before return");
      return `claim-refused:${claim.refusal}`;
    }

    const outcome = await cleanup.reclaim({
      taskId: due.taskId,
      generation: due.generation,
      fingerprint: due.fingerprint,
      probe: (task) => this.deps.probe(task),
      abandoned: () => this.stopped,
      claimIsCurrent: departure ? () => policyAllowsReturn() && cleanup.readRow(due.taskId)?.claimToken === token : undefined,
      early: due.early,
    });

    const now = this.deps.now();
    const finish = (result: string, blocker?: string) => {
      logRetentionOutcome(due.taskId, blocker);
      return result;
    };
    switch (outcome.kind) {
      case "not-queued": {
        // The repository is busy with another cleanup, or this task already has one waiting.
        // Nothing was attempted, so nothing is penalised - the claim simply goes back.
        cleanup.release(due.taskId, token, now);
        return finish("not-queued", "the repository cleanup queue is busy");
      }
      case "reclaimed": {
        const result = cleanup.complete(due.taskId, token);
        cleanup.refreshSummary(due.taskId);
        // `still-held` would mean teardown reported success while a checkout is still recorded,
        // which the row must survive: deleting it would grant that tree a brand new 30 days.
        if (result.kind === "still-held") {
          await this.deferWithRemaining(due, token, now, "cleanup left a checkout behind");
          return finish("reclaimed-partial", "cleanup left a checkout behind");
        }
        return finish("reclaimed");
      }
      case "activity-changed": {
        // Work landed in the checkout between this pass's probe and the cleanup's own. The
        // claim is dropped without penalty; the next successful observation is what grants the
        // new full window, from a real reading rather than from this attempt's guess.
        cleanup.release(due.taskId, token, now);
        cleanup.refreshSummary(due.taskId);
        return finish("activity-changed", "Git activity changed during cleanup");
      }
      case "ownership-changed": {
        // A re-dispatch, a reschedule, a manual reclaim. The old deadline describes resources
        // this task no longer has, so ordinary observation reseeds under the replacement rule.
        cleanup.release(due.taskId, token, now);
        cleanup.refreshSummary(due.taskId);
        return finish("ownership-changed", outcome.detail);
      }
      default: {
        // An early attempt refused before anything moved is not a failed cleanup: the window was
        // never up, so there is nothing to back off from. The claim goes back and the deadline
        // stays exactly where it was. Once the window is up, the ordinary backoff applies, and
        // so it does to an early attempt that failed part-way, which needs its survivors adopted.
        if (due.early && (outcome.kind === "validation-unknown" || outcome.kind === "archive-refused")) {
          cleanup.release(due.taskId, token, now);
          cleanup.refreshSummary(due.taskId);
          return finish(`early-${outcome.kind}`, outcome.detail);
        }
        await this.deferWithRemaining(due, token, now, outcome.detail);
        cleanup.refreshSummary(due.taskId);
        return finish(outcome.kind, outcome.detail);
      }
    }
  }

  /**
   * Record a failed attempt: keep the due boundary, adopt whatever is still standing, back off.
   *
   * The adoption is the subtle half. A partial release, or a quiescence that stopped the
   * terminal home before a provider refused, leaves the task owning LESS than the claim was
   * taken against - so its generation has moved, and left alone the next observation would call
   * that an external replacement and hand the survivor a fresh 30 days. It is not a
   * replacement: this cleanup caused it, under its own claim, and the remaining tree was
   * already 30 days quiet. So the row adopts the current generation and the current aggregate
   * fingerprint of what remains, and keeps its deadline.
   *
   * When the remaining trees cannot be read at all, nothing is adopted and the row keeps the
   * generation it had. `recordTaskWorktreeObservation` covers that case from the other side:
   * a generation change found on a row that is already in `retry` is adopted rather than
   * replaced, because a row only reaches `retry` after a due cleanup already ran on it.
   */
  private async deferWithRemaining(
    due: DueCleanup,
    token: string,
    now: number,
    detail: string,
  ): Promise<void> {
    const cleanup = this.deps.cleanup;
    if (!cleanup) return;
    const retryAt = now + nextRetryDelayMs(due.row, cleanup.retryBaseMs, cleanup.retryMaxMs);
    const current = this.deps.reloadTask(due.taskId);
    if (current && isRetentionRetryable(current)) {
      const generation = taskResourceGeneration(current);
      if (generation === due.generation) {
        cleanup.defer({ taskId: due.taskId, token, now, retryAt, error: detail });
        return;
      }
      if (this.deps.departure && taskHasWorktrees(current)) {
        cleanup.release(due.taskId, token, now);
        return;
      }
      await this.adoptRemaining(due, token, now, retryAt, detail, current, generation);
      return;
    }
    // Nothing left that this cleanup is responsible for - or no task at all. `complete`
    // re-derives that inside its own transaction before deleting, and reports `still-held` if
    // anything reappeared, so a resource acquired since this attempt began defers instead of
    // losing its row.
    if (cleanup.complete(due.taskId, token).kind !== "deleted") {
      cleanup.defer({ taskId: due.taskId, token, now, retryAt, error: detail });
    }
  }

  /** The async tail of `deferWithRemaining`: re-probe what survived, then adopt it. */
  private async adoptRemaining(
    due: DueCleanup,
    token: string,
    now: number,
    retryAt: number,
    detail: string,
    current: Task,
    generation: string,
  ): Promise<void> {
    const cleanup = this.deps.cleanup;
    if (!cleanup) return;
    // Every tree came back and something else did not - the terminal home. There is nothing
    // left to fingerprint and nothing a fingerprint would protect, so adopt the identity of
    // what is STILL held and leave the stored value alone. That is what lets a later pass claim
    // this row against the task as it is now and finish the release.
    if (!taskHasWorktrees(current)) {
      // The row's own stored fingerprint is re-sent unchanged: `defer` adopts a generation only
      // alongside one, and that pairing is right - the two describe the same observation and
      // must never be written apart. There is simply no NEW reading to offer, so the recorded
      // value stands and only the identity moves.
      cleanup.defer({
        taskId: due.taskId,
        token,
        now,
        retryAt,
        error: detail,
        generation,
        fingerprint: due.row.fingerprint,
      });
      return;
    }
    let fingerprint: ActivityFingerprint;
    try {
      fingerprint = await this.deps.probe(current);
    } catch (err) {
      fingerprint = { kind: "unknown", reason: `probe threw (${readFailureClass(err)})` };
    }
    if (fingerprint.kind === "known") {
      cleanup.defer({
        taskId: due.taskId,
        token,
        now,
        retryAt,
        error: detail,
        generation,
        fingerprint: fingerprint.digest,
      });
    } else {
      cleanup.defer({ taskId: due.taskId, token, now, retryAt, error: detail });
    }
  }
}

/** A task whose deadline has arrived, carried with the fresh reading that proved it quiet. */
interface DueCleanup {
  taskId: string;
  generation: string;
  fingerprint: string;
  row: TaskWorktreeRetentionRow;
  /** Brought forward by `earlyReturnBlocker`, not by the window. */
  early?: boolean;
}

/**
 * Whether the daemon's retention nudger listens: for native pool returns, or for automatic
 * worktree cleanup's task-end sweep, which needs the nudge even while returns are report-only.
 * The daemon and its tests share this one predicate.
 */
export function retentionNudgesEnabled(): boolean {
  return nativeLeaseAutoReturnEnabled() || featureEnabled(AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID);
}

/**
 * Schedule quarantine scans and early native lease returns when checkout ownership or use changes.
 */
export function subscribeNativeLeaseReturns(
  registry: Pick<Registry, "listTasks" | "subscribe">,
  observer: Pick<TaskWorktreeRetentionObserver, "nudge">,
  enabled: () => boolean = nativeLeaseAutoReturnEnabled,
): () => void {
  const nativeOnly = (task: Task): boolean => isRetentionRetryable(task) && holdsOnlyNativeLeases(task);
  // Observing a task refreshes its cleanup summary, which is itself a `task_upsert`. Only a
  // change to the task's status or its resources can end its use of a pool slot, so only that
  // nudges; without this each observation could ask for the next.
  const seen = new Map<string, string>();
  return registry.subscribe((event) => {
    if (!enabled() || (event.type === "task_upsert" && event.source === "automatic_cleanup_summary") ||
        (event.type === "worktrees_changed" && event.source === "automatic_cleanup")) return;
    if (event.type === "worktrees_changed" || event.type === "session_remove" ||
        event.type === "workflow_run_upsert" || (event.type === "task_upsert" && isTerminalTask(event.task.status))) {
      // Let retention adopt any outstanding completion before the slot scan. Released
      // slots still need a scan even when there is no resource-holding task on the board.
      observer.nudge([], event.type === "task_upsert" ? event.task.id : null);
    }
    if (event.type === "task_upsert") {
      const task = event.task;
      if (!nativeOnly(task)) {
        seen.delete(task.id);
        return;
      }
      const key = `${task.status}\0${taskResourceGeneration(task)}`;
      if (seen.get(task.id) === key) return;
      seen.set(task.id, key);
      observer.nudge([task.id]);
    } else if (event.type === "session_remove") {
      observer.nudge(registry.listTasks().filter(nativeOnly).map((task) => task.id));
    }
  });
}
