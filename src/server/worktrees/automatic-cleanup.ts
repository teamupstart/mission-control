import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import { isTerminalTask } from "@shared/task-status.ts";
import { taskRepoRefs } from "@shared/task-repos.ts";
import type { Task } from "@shared/types.ts";
import type { LeftoverCheckoutView, WorktreeLeftoversView } from "@shared/worktrees.ts";
import {
  emptyClassTally, HELD_PAGE_SIZE, recordSweep, RESTORED_BY_OPERATOR, RESTORED_PATH_LIMIT, sweepDay, totalReclaimed,
  type AutomaticCleanupConfig, type AutomaticCleanupView, type HeldCheckoutView, type HeldPage, type SweepClass, type SweepSkip, type SweepState,
  type SweepSummary, type SweepTally, type SweepTrigger,
} from "@shared/worktree-automatic-cleanup.ts";
import { RETENTION_DAY_MS } from "@shared/worktree-retention.ts";
import type { TaskWorktreeRetentionRow } from "../db.ts";
import type { AutomaticLeftoverOutcome } from "./operations.ts";
import type { LeftoverDisposal, LeftoverRequest } from "./leftovers.ts";
import { HoldingRefusal, type WorktreeHolding } from "./holding.ts";
import type { WorktreeSlotRow } from "./store.ts";
import { pathContains } from "./occupancy.ts";

/**
 * Automatic worktree cleanup: one sweep over every class of checkout Mission Control leaves on
 * disk, run after each task worktree retention pass - on its schedule and when a task ends.
 *
 * It is not a second remover. Each class is acted on by the code that already owns it:
 *
 *  - **task-checkout** and **pool-lease** (a finished task's checkout or pool slot): task worktree
 *    retention claims, proves and returns them, through `TaskManager`'s provider-aware teardown,
 *    on its own policy. While the preview is on, a disposable checkout it removes goes to the
 *    holding area instead (`checkoutHolding`). A running task whose slot no live session works
 *    in, and whose agent is provably gone, is settled through `TaskManager`'s own departure path,
 *    after which retention's proofs decide whether its slot goes back.
 *  - **check-residue** and **leftover** (folders, registrations and empty pool folders nothing
 *    references): the Leftover checkouts code, through the worktree operations queue, with every
 *    owner, process, Git and content proof its preview runs. Instead of deleting, it moves what it
 *    takes to the holding area, which purges after the configured hold.
 *  - **Quarantined slots** are reported, never cleared here. Reconcile already returns the one
 *    category that is provably safe to clear (an observation quarantine re-proven clean).
 *
 * Every checkout that fails a proof is skipped and listed with its reason. Nothing is forced.
 */

/** The least time between two sweeps a task ending asked for. Scheduled and manual sweeps always run. */
export const SWEEP_TASK_END_INTERVAL_MS = 60_000;
/** How many leftover removals one sweep attempts, so a large backlog stays background work. */
export const SWEEP_LEFTOVER_LIMIT = 64;

/** How long a restored path that is not there is kept, so a restore still in flight stays protected. */
const RESTORED_PRUNE_MS = 60 * 60 * 1000;

/** Hold one registered leftover, running `beforeMove` immediately before the move. */
export type RegisteredHold = (path: string, repoRoot: string, beforeMove: () => Promise<string | null>) => Promise<void>;

/** Why a sweep in On stopped acting part-way. */
export const SWEEP_MODE_CHANGED = "the sweep stopped acting: it was switched to Dry run or Off, or its preview turned off, while it ran";
/** How many run summaries are kept, and for how long. */
const RUN_HISTORY = 64;
const RUN_HISTORY_MS = 14 * RETENTION_DAY_MS;

/** A retention blocker that only the operator can resolve: local work, a refusing archive. */
const OPERATOR_BLOCKER = /unpublished|not published|unpushed|tracked change|untracked|uncommitted|hidden change|local work|local commit|archive/i;

export interface SweepFacts {
  now: number;
  /** Every task the daemon knows. */
  tasks: readonly Task[];
  retention: readonly TaskWorktreeRetentionRow[];
  slots: readonly WorktreeSlotRow[];
  /** Sessions that are not exited, with where they work. */
  liveSessions: readonly { id: string; cwd: string | null }[];
  /** The tasks the retention pass that triggered this sweep returned, and whether only pool slots. */
  reclaimed: readonly ReclaimedTask[];
  /** Report-only retention's marker for a due checkout that passed every read-only proof. */
  reportOnlyEligible: string;
  /** Sizes measured for task checkouts before they were returned. */
  sizes: ReadonlyMap<string, number>;
}

export interface ReclaimedTask {
  taskId: string;
  poolOnly: boolean;
}

/** Accumulates one sweep's result. */
export class SweepTallies {
  readonly reclaimed = emptyClassTally();
  private readonly skips = new Map<string, SweepSkip>();
  readonly errors: string[] = [];

  act(cls: SweepClass, bytes = 0): void {
    this.reclaimed[cls].count += 1;
    this.reclaimed[cls].bytes += bytes;
  }

  skip(cls: SweepClass, reason: string, needsOperator: boolean): void {
    const clean = sanitizeReason(reason);
    const key = `${cls}\0${clean}`;
    const current = this.skips.get(key);
    if (current) current.count += 1;
    else this.skips.set(key, { class: cls, reason: clean, count: 1, needsOperator });
  }

  error(message: string): void {
    if (this.errors.length < 16) this.errors.push(sanitizeReason(message));
  }

  skipped(): SweepSkip[] {
    return [...this.skips.values()]
      .sort((a, b) => Number(b.needsOperator) - Number(a.needsOperator) || b.count - a.count)
      .slice(0, 64);
  }
}

/** Reasons are stored and shown: keep them bounded and free of absolute paths. */
export function sanitizeReason(reason: string): string {
  // An absolute or home path goes. A path with spaces in it is several runs, so a run holding a
  // slash that continues one goes too, and no folder name survives into history, the summary or
  // a notice. A relative path inside a checkout, such as `.evidence/bin/pnpm`, is the operator's
  // clue and stays.
  let out = reason.replace(/(^|[\s(:'"`])[/~][^\s'"`),;:]*/g, "$1…");
  for (let previous = ""; previous !== out;) {
    previous = out;
    out = out.replace(/…\s+[^\s'"`(),;:]*\/[^\s'"`(),;:]*/g, "…");
  }
  return out.replace(/\s+/g, " ").trim().slice(0, 200) || "no reason was given";
}

function holdsOnlyPoolSlots(task: Task): boolean {
  const held = taskRepoRefs(task).filter((ref) => ref.worktreePath);
  return held.length > 0 && held.every((ref) => ref.provider === "mission");
}

/**
 * Classes a and b, from task worktree retention's ledger, plus the pool leases no ledger row
 * accounts for, plus the quarantine report. Pure over the facts it is given. The read-only
 * dry-run report does not call it: it classifies a copy of the database with its own summary
 * rules, sharing only the checkout-use rule (`checkoutUseBlocker`), so its counts are an
 * estimate of what this would decide, not the same decision.
 */
export function classifyOwnedCheckouts(facts: SweepFacts, tallies: SweepTallies, mode: "on" | "dry-run"): {
  quarantined: { total: number; needsOperator: number };
  /** Running tasks whose leased slot no live session works in: candidates for a proved departure. */
  departed: string[];
} {
  const tasks = new Map(facts.tasks.map((task) => [task.id, task]));
  const accounted = new Set<string>();
  for (const { taskId, poolOnly } of facts.reclaimed) {
    accounted.add(taskId);
    tallies.act(poolOnly ? "pool-lease" : "task-checkout", poolOnly ? 0 : facts.sizes.get(taskId) ?? 0);
  }
  for (const row of facts.retention) {
    const task = tasks.get(row.taskId);
    if (!task || !isTerminalTask(task.status) || accounted.has(task.id)) continue;
    accounted.add(task.id);
    const cls: SweepClass = holdsOnlyPoolSlots(task) ? "pool-lease" : "task-checkout";
    if (row.lastError === facts.reportOnlyEligible) {
      if (mode === "dry-run") tallies.act(cls, cls === "task-checkout" ? facts.sizes.get(task.id) ?? 0 : 0);
    } else if (row.lastError) {
      tallies.skip(cls, row.lastError, OPERATOR_BLOCKER.test(row.lastError));
    } else if (row.unownedSince === null || row.cleanupDueAt === 0) {
      tallies.skip(cls, "its departure has not been verified yet", false);
    } else if (row.cleanupDueAt > facts.now) {
      tallies.skip(cls, "its retention window has not passed", false);
    }
  }

  const live = new Set(facts.liveSessions.map((session) => session.id));
  const departed: string[] = [];
  let quarantinedTotal = 0;
  let quarantinedOperator = 0;
  for (const slot of facts.slots) {
    if (slot.state === "quarantined") {
      quarantinedTotal += 1;
      const operator = slot.quarantineCategory !== "observation" || slot.activeLeaseId !== null;
      if (operator) quarantinedOperator += 1;
      tallies.skip("pool-lease", operator
        ? `quarantined, needs you in Settings > Worktrees: ${slot.quarantineReason ?? "no reason was recorded"}`
        : "quarantined until Reconcile re-proves it", operator);
      continue;
    }
    if (slot.state !== "leased" || slot.activeOwnerKind !== "task" || !slot.activeOwnerKey) continue;
    const taskId = slot.activeOwnerKey.slice(0, slot.activeOwnerKey.lastIndexOf(":"));
    const task = tasks.get(taskId);
    if (!task) {
      tallies.skip("pool-lease", "its owning task no longer exists; Return it in Settings > Worktrees", true);
      continue;
    }
    if (accounted.has(task.id)) continue;
    if (isTerminalTask(task.status)) {
      tallies.skip("pool-lease", "waiting for task worktree retention to observe its finished task", false);
      continue;
    }
    const inUse = (task.sessionId !== null && live.has(task.sessionId)) ||
      facts.liveSessions.some((session) => session.cwd !== null && pathContains(slot.path, session.cwd));
    if (!inUse && !departed.includes(task.id)) departed.push(task.id);
  }
  return { quarantined: { total: quarantinedTotal, needsOperator: quarantinedOperator }, departed };
}

/** One leftover removal the sweep will ask the operations queue for. */
export interface PlannedLeftover {
  class: SweepClass;
  request: LeftoverRequest;
  bytes: number;
}

/**
 * Classes c and d, from the Leftover checkouts inventory. Removable entries become one request
 * each, so one blocked folder never holds back the rest. Everything else is skipped with the
 * inventory's own note.
 *
 * `lastTried` maps each candidate to the sweep that last tried it. Candidates never tried come
 * first, then the least recently tried, in inventory order: a round-robin. However many
 * candidates keep failing a later proof - local files, a process - every one, and everything
 * behind them, is tried within `ceil(candidates / limit)` sweeps.
 */
export function planLeftovers(
  view: WorktreeLeftoversView, checkRoot: string, tallies: SweepTallies, limit = SWEEP_LEFTOVER_LIMIT,
  lastTried: ReadonlyMap<string, number> = new Map(),
): PlannedLeftover[] {
  const candidates: PlannedLeftover[] = [];
  for (const entry of view.entries) {
    const cls: SweepClass = entry.root === "check" ? "check-residue" : "leftover";
    // A checkout Git still registers is planned by `planRegisteredLeftovers`: it needs Git.
    if (entry.kind === "registered") continue;
    if (!entry.removable) {
      tallies.skip(cls, entry.note ?? `a ${entry.kind} folder is not removable automatically`,
        entry.kind === "unknown-repository");
    } else {
      candidates.push({ class: cls, request: { action: "removeLeftovers", entries: [entry.id] }, bytes: entry.diskBytes ?? 0 });
    }
  }
  for (const registration of view.registrations) {
    const cls: SweepClass = pathContains(checkRoot, registration.path) ? "check-residue" : "leftover";
    if (!registration.removable) tallies.skip(cls, registration.note ?? "this registration is not removable", false);
    else candidates.push({ class: cls, request: { action: "pruneRegistrations", registrationIds: [registration.id] }, bytes: 0 });
  }
  for (const poolId of new Set(view.emptyOrdinals.map((ordinal) => ordinal.poolId))) {
    candidates.push({ class: "leftover", request: { action: "removeEmptyOrdinals", poolId }, bytes: 0 });
  }
  for (const [root, state] of Object.entries(view.roots)) {
    if (state === "truncated") tallies.skip(root === "check" ? "check-residue" : "leftover", "more folders than one listing holds; the rest wait for a later sweep", false);
    if (state === "unreadable") tallies.error(`the ${root} worktree folder could not be read`);
  }
  return leastRecentlyTried(candidates, (plan) => planKey(plan.request), lastTried).slice(0, limit);
}

/** A stable name for one planned removal, so the next sweep can recognise what it skipped. */
export function planKey(request: LeftoverRequest | { action: "registered"; id: string }): string {
  switch (request.action) {
    case "removeLeftovers": return `leftover:${request.entries.join(",")}`;
    case "pruneRegistrations": return `registration:${request.registrationIds.join(",")}`;
    case "removeEmptyOrdinals": return `ordinals:${request.poolId}`;
    case "registered": return `registered:${request.id}`;
  }
}

/** Never-tried candidates first, then the least recently tried; inventory order breaks ties. */
function leastRecentlyTried<T>(candidates: readonly T[], key: (candidate: T) => string, lastTried: ReadonlyMap<string, number>): T[] {
  return candidates
    .map((candidate, index) => ({ candidate, index, tried: lastTried.get(key(candidate)) ?? Number.NEGATIVE_INFINITY }))
    .sort((a, b) => a.tried - b.tried || a.index - b.index)
    .map(({ candidate }) => candidate);
}

/** One registered leftover the sweep will prove and hold, with Git, on the cleanup queue. */
export interface PlannedRegisteredLeftover {
  class: SweepClass;
  entry: Pick<LeftoverCheckoutView, "id" | "path" | "diskBytes">;
}

/** The registered checkouts nothing references, one plan each, within the same bound. */
export function planRegisteredLeftovers(
  view: WorktreeLeftoversView, limit = SWEEP_LEFTOVER_LIMIT, lastTried: ReadonlyMap<string, number> = new Map(),
): PlannedRegisteredLeftover[] {
  const candidates = view.entries.filter((entry) => entry.kind === "registered").map((entry) => ({
    class: entry.root === "check" ? "check-residue" as const : "leftover" as const,
    entry: { id: entry.id, path: entry.path, diskBytes: entry.diskBytes },
  }));
  return leastRecentlyTried(candidates, (plan) => planKey({ action: "registered", id: plan.entry.id }), lastTried).slice(0, limit);
}

export interface WorktreeSweepDeps {
  enabled: () => boolean;
  config: () => AutomaticCleanupConfig;
  now: () => number;
  facts: () => Omit<SweepFacts, "now" | "reclaimed" | "sizes">;
  checkRoot: string;
  leftovers: () => Promise<WorktreeLeftoversView | null>;
  /** `beforeRemove` is asked right before each removal that bypasses the holding area. */
  runLeftover: (
    request: LeftoverRequest, disposal: LeftoverDisposal | null, beforeRemove?: () => string | null,
  ) => Promise<AutomaticLeftoverOutcome>;
  /**
   * Prove and hold one registered leftover on the cleanup queue; without `hold`, Dry run.
   * `beforeMove` is the caller's last proof, run by the holding area at the move itself.
   */
  runRegistered: (
    entry: PlannedRegisteredLeftover["entry"],
    hold: RegisteredHold | null,
  ) => Promise<AutomaticLeftoverOutcome>;
  holding: WorktreeHolding;
  /** Measure a checkout before retention returns it, so the summary can say what it freed. */
  measure: (path: string) => Promise<number | null>;
  /** Why a running task's agent is not provably gone, or null. Read-only. */
  departedBlocker: (taskId: string) => string | null;
  /** Settle a provably departed task through its owner. Returns the blocker if it is not proved. */
  settleDeparted: (taskId: string) => string | null;
  /** Timer seam for a deferred task-end sweep. Returns a canceller. */
  schedule: (run: () => void, ms: number) => () => void;
  /** Run on the cleanup queue, after and before every other cleanup. */
  exclusive: <T>(run: () => Promise<T>) => Promise<T>;
  /** Where Leftover checkouts sets folders aside, so a crash before the holding manifest is undone. */
  setAsideRoots: readonly string[];
  readState: () => SweepState;
  writeState: (state: SweepState) => void;
  notice: (notice: { title: string; body: string }) => void;
  changed: () => void;
}

/** The sweep's daemon half: runs one sweep at a time, records it, and raises the inbox notice. */
export class WorktreeSweep {
  private running: Promise<SweepSummary | null> | null = null;
  private pending: SweepTrigger | null = null;
  private readonly owed: ReclaimedTask[] = [];
  /** When each leftover candidate was last tried, by sweep number: the round-robin's memory. */
  private lastTried = new Map<string, number>();
  private sweepNumber = 0;
  private finishedAt = Number.NEGATIVE_INFINITY;
  private cancelDeferred: (() => void) | null = null;
  private readonly sizes = new Map<string, number>();

  constructor(private readonly deps: WorktreeSweepDeps) {}

  /**
   * Run a sweep, or join the one in flight. A trigger that arrives while one runs is coalesced
   * into exactly one follow-up, so a burst of finishing tasks is one extra sweep, not one each.
   */
  run(trigger: SweepTrigger, reclaimed: readonly ReclaimedTask[] = []): Promise<SweepSummary | null> {
    // Returns retention made are accounted by the next sweep that runs, whichever it is.
    this.owed.push(...reclaimed);
    if (this.running) {
      this.pending = this.pending === "manual" ? "manual" : trigger;
      return this.running;
    }
    // A burst of task-end nudges is one sweep a minute at most. One that arrives inside that
    // minute is not dropped: it is deferred to the minute's end, once, so every task end still
    // gets a sweep after it. A return retention just made is accounted at once.
    const wait = SWEEP_TASK_END_INTERVAL_MS - (this.deps.now() - this.finishedAt);
    if (trigger === "task-end" && this.owed.length === 0 && wait > 0) {
      this.cancelDeferred ??= this.deps.schedule(() => {
        this.cancelDeferred = null;
        this.run("task-end").catch((error) => console.error("[worktrees] deferred automatic cleanup sweep failed:", error));
      }, wait);
      return Promise.resolve(null);
    }
    this.cancelDeferred?.();
    this.cancelDeferred = null;
    const owed = this.owed.splice(0);
    this.running = this.sweep(trigger, owed).finally(() => {
      this.finishedAt = this.deps.now();
      this.running = null;
      const next = this.pending;
      this.pending = null;
      if (next) this.run(next).catch((error) => console.error("[worktrees] follow-up automatic cleanup sweep failed:", error));
    });
    return this.running;
  }

  /**
   * The holding area as task worktree retention removes through it. Read per removal, so the
   * preview being switched off returns retention to plain removal at once.
   */
  checkoutHolding() {
    const holdMs = () => this.deps.config().holdDays * RETENTION_DAY_MS;
    return {
      enabled: () => this.deps.enabled(),
      hold: async (path: string, repoRoot: string, beforeMove: () => Promise<string | null>) => {
        await this.deps.holding.hold({ source: path, originalPath: path, kind: "checkout", class: "task-checkout", repoRoot,
          holdMs: holdMs(), beforeMove });
      },
      holdFolder: async (source: string, originalPath: string, beforeMove?: () => Promise<string | null>) => {
        await this.deps.holding.hold({ source, originalPath, kind: "folder", class: "task-checkout", holdMs: holdMs(), beforeMove });
      },
    };
  }

  /** Put one held leftover back where it was taken from. */
  private restoreChain: Promise<unknown> = Promise.resolve();

  /**
   * Restores run one after another, each as one unit: the lookup, the restored record, the move
   * back and any rollback. Two overlapping restores of one item cannot interleave, so the one
   * that finds nothing to move never rolls back the record the other one's restore wrote.
   */
  restore(id: string): Promise<HeldCheckoutView> {
    const result = this.restoreChain.then(() => this.restoreNow(id));
    this.restoreChain = result.catch(() => {});
    return result;
  }

  private async restoreNow(id: string): Promise<HeldCheckoutView> {
    // Recorded first: once the move back happens, the path is the operator's, and a stop between
    // the move and a later write must not leave it for the next sweep to take again.
    const entry = (await this.deps.holding.list()).find((item) => item.id === id);
    if (entry) this.noteRestored(entry.originalPath);
    let restored: HeldCheckoutView;
    try {
      restored = await this.deps.holding.restore(id);
    } catch (error) {
      // A refusal before anything moved: nothing was restored, so nothing is the operator's.
      // A checkout that moved back with Git unfinished is restored; its record stays.
      const movedBack = error instanceof HoldingRefusal && error.moved;
      if (entry && !movedBack) this.forgetRestored(entry.originalPath);
      throw error;
    }
    console.info(`[worktrees] ${JSON.stringify({ event: "automatic_cleanup_restored", kind: restored.kind, class: restored.class })}`);
    this.deps.changed();
    return restored;
  }

  private forgetRestored(path: string): void {
    const state = this.deps.readState();
    const key = resolve(path);
    this.deps.writeState({ ...state, restored: state.restored.filter((item) => resolve(item.path) !== key) });
  }

  private noteRestored(path: string): void {
    const state = this.deps.readState();
    const key = resolve(path);
    const restored = [...state.restored.filter((item) => resolve(item.path) !== key), { path: key, at: this.deps.now() }]
      .slice(-RESTORED_PATH_LIMIT);
    this.deps.writeState({ ...state, restored });
  }

  /**
   * The restored paths still in force. One whose path is gone (the operator removed it, or a
   * restore that never happened) is dropped once it is an hour old, so a restore in flight keeps it.
   */
  private async restoredPaths(): Promise<Set<string>> {
    const now = this.deps.now();
    const stale = new Set<string>();
    for (const item of this.deps.readState().restored) {
      const present = await lstat(item.path).then(() => true, () => false);
      if (!present && now - item.at >= RESTORED_PRUNE_MS) stale.add(`${item.path}\0${item.at}`);
    }
    // Read again after the awaits: a restore recorded meanwhile is kept, and only the records
    // found stale above are dropped from what is current now.
    const latest = this.deps.readState();
    const kept = latest.restored.filter((item) => !stale.has(`${item.path}\0${item.at}`));
    if (kept.length !== latest.restored.length) this.deps.writeState({ ...latest, restored: kept });
    return new Set(kept.map((item) => resolve(item.path)));
  }

  get busy(): boolean {
    return this.running !== null;
  }

  async view(): Promise<AutomaticCleanupView> {
    const config = this.deps.config();
    const state = this.deps.readState();
    const held = await this.deps.holding.list();
    return {
      mode: config.mode,
      holdDays: config.holdDays,
      pauseRetention: config.pauseRetention,
      running: this.busy,
      last: state.runs.at(-1) ?? null,
      day: sweepDay(state.recent, this.deps.now()),
      held: held.slice(0, HELD_PAGE_SIZE),
      heldTotal: { count: held.length, bytes: held.reduce((sum, item) => sum + (item.bytes ?? 0), 0) },
    };
  }

  /** Held entries from `offset`, newest first, so every one stays reachable for Restore. */
  async heldPage(offset: number, limit = HELD_PAGE_SIZE): Promise<HeldPage> {
    const held = await this.deps.holding.list();
    return { items: held.slice(offset, offset + limit), offset, total: held.length };
  }

  private async sweep(trigger: SweepTrigger, reclaimed: readonly ReclaimedTask[]): Promise<SweepSummary | null> {
    if (!this.deps.enabled()) return null;
    const { mode, holdDays } = this.deps.config();
    // The mode decides what this sweep reports; whether it may still ACT is asked again at every
    // destructive step, so switching to Dry run or Off (or the preview off) mid-sweep stops it.
    const acting = (): boolean => mode === "on" && this.deps.enabled() && this.deps.config().mode === "on";
    let stopped = false;
    const stillActing = (cls: SweepClass): boolean => {
      if (acting()) return true;
      if (!stopped) tallies.skip(cls, SWEEP_MODE_CHANGED, false);
      stopped = true;
      return false;
    };
    const atMove = async (): Promise<string | null> => (acting() ? null : SWEEP_MODE_CHANGED);
    // Crash recovery runs at every sweep, on the cleanup queue, so anything left unfinished is
    // retried. Completing or undoing a move is never destructive and runs in every mode. Finishing
    // an interrupted purge deletes held files, so only On may do it; otherwise it waits, untouched.
    const tallies = new SweepTallies();
    const recovered = await this.deps.exclusive(() => this.deps.holding.reconcile(this.deps.setAsideRoots, { purge: acting }))
      .catch((error) => {
        console.error("[worktrees] holding reconcile failed:", error);
        return null;
      });
    if (mode === "off") return null;
    const startedAt = this.deps.now();
    const facts: SweepFacts = {
      ...this.deps.facts(), now: startedAt, reclaimed, sizes: this.sizes,
    };
    const { quarantined, departed } = classifyOwnedCheckouts(facts, tallies, mode);
    for (let i = 0; i < (recovered?.unrepaired ?? 0); i += 1) {
      tallies.skip("task-checkout", "a held checkout's move was interrupted and Git could not repair its registration; it is kept as it is and retried at each sweep", true);
    }
    if (mode === "dry-run") {
      for (let i = 0; i < (recovered?.unpurged ?? 0); i += 1) {
        tallies.skip("task-checkout", "an interrupted purge waits for On; its held files are kept", false);
      }
    }
    for (const taskId of departed) {
      const blocker = this.deps.departedBlocker(taskId);
      if (blocker) {
        // Waiting, not "needs you": these resolve on their own (a launch registering, a settle in
        // flight, a transfer or provider finishing) or are settled by session removal.
        tallies.skip("pool-lease", `its task is still running with no live session in it, and its departure is not proved: ${blocker}`, false);
      } else if (mode === "dry-run") {
        tallies.skip("pool-lease", "its task's session is gone; On settles the task so retention can return the slot", false);
      } else if (!stillActing("pool-lease")) {
        break;
      } else {
        const refused = this.deps.settleDeparted(taskId);
        tallies.skip("pool-lease", refused
          ? `its task is still running with no live session in it, and its departure is not proved: ${refused}`
          : "its task's session is gone, so the task was settled; retention returns the slot once it is proved clean and published", false);
      }
    }
    for (const { taskId } of reclaimed) this.sizes.delete(taskId);
    await this.measureDueCheckouts(facts);

    let currentClass: SweepClass = "leftover";
    // What the holding area measured as it took each item: the summary's sizes are the held sizes.
    let heldBytes: number[] = [];
    const disposal: LeftoverDisposal | null = mode === "on"
      ? async (source, original, kind, ownChecks) => {
        const held = await this.deps.holding.hold({ source, originalPath: original, kind, class: currentClass,
          holdMs: holdDays * RETENTION_DAY_MS,
          // The mode, then the leftover's own checks, then the mode again: those checks take time.
          beforeMove: async () => (await atMove()) ?? (ownChecks ? await ownChecks() : null) ?? atMove() });
        heldBytes.push(held.bytes ?? 0);
      }
      : null;
    const listed = await this.deps.leftovers().catch((error) => {
      tallies.error(`leftover checkouts could not be listed: ${String(error)}`);
      return null;
    });
    // What the operator restored is theirs: never planned again, and listed as skipped.
    const restoredPaths = listed ? await this.restoredPaths() : new Set<string>();
    const view = listed && {
      ...listed,
      entries: listed.entries.filter((entry) => {
        if (!restoredPaths.has(resolve(entry.path))) return true;
        tallies.skip(entry.root === "check" ? "check-residue" : "leftover", RESTORED_BY_OPERATOR, false);
        return false;
      }),
    };
    if (view) {
      const paths = new Map(view.entries.map((entry) => [entry.id, entry.path]));
      const sweepNumber = ++this.sweepNumber;
      const current = new Set<string>();
      for (const planned of planLeftovers(view, this.deps.checkRoot, tallies, SWEEP_LEFTOVER_LIMIT, this.lastTried)) {
        if (mode === "on" && !stillActing(planned.class)) break;
        this.lastTried.set(planKey(planned.request), sweepNumber);
        currentClass = planned.class;
        heldBytes = [];
        const outcome = await this.deps.runLeftover(planned.request, disposal, () => (acting() ? null : SWEEP_MODE_CHANGED))
          .catch((error): AutomaticLeftoverOutcome =>
          ({ kind: "skipped", reasons: [String(error)], targets: [] }));
        // A skipped request names the first blocker its preview gave; any targets it lists were
        // already moved before a later one refused.
        if (outcome.kind === "skipped") {
          tallies.skip(planned.class, outcome.reasons[0] ?? "its preview refused", outcome.needsOperator === true);
        }
        // Dry run has no held size, and the inventory's background measurement may not have
        // finished, so a folder it would move is measured here.
        const unmeasured = outcome.kind === "would-act" && planned.bytes === 0 && planned.request.action === "removeLeftovers"
          ? paths.get(planned.request.entries[0]!) : undefined;
        const wouldBytes = unmeasured ? (await this.deps.measure(unmeasured).catch(() => null)) ?? 0 : planned.bytes;
        outcome.targets.forEach((_target, index) =>
          tallies.act(planned.class, outcome.kind === "acted" ? heldBytes[index] ?? 0 : index === 0 ? wouldBytes : 0));
      }
      for (const planned of planRegisteredLeftovers(view, SWEEP_LEFTOVER_LIMIT, this.lastTried)) {
        if (mode === "on" && (stopped || !stillActing(planned.class))) break;
        this.lastTried.set(planKey({ action: "registered", id: planned.entry.id }), sweepNumber);
        let held = 0;
        const hold: RegisteredHold | null = mode === "on"
          ? async (path, repoRoot, beforeMove) => {
            const view = await this.deps.holding.hold({ source: path, originalPath: path, kind: "checkout", class: planned.class,
              repoRoot, holdMs: holdDays * RETENTION_DAY_MS,
              // The mode is asked before the final proofs and again after them, immediately
              // before the move: those proofs take time, and a switch meanwhile wins.
              beforeMove: async () => (await atMove()) ?? (await beforeMove()) ?? atMove() });
            held = view.bytes ?? 0;
          }
          : null;
        const outcome = await this.deps.runRegistered(planned.entry, hold).catch((error): AutomaticLeftoverOutcome =>
          ({ kind: "skipped", reasons: [String(error)], targets: [] }));
        if (outcome.kind === "skipped") {
          tallies.skip(planned.class, outcome.reasons[0] ?? "its proof refused", outcome.needsOperator === true);
        } else {
          const bytes = outcome.kind === "acted" ? held
            : planned.entry.diskBytes ?? (await this.deps.measure(planned.entry.path).catch(() => null)) ?? 0;
          tallies.act(planned.class, bytes);
        }
      }
      // Forget candidates the inventory no longer lists, so the memory stays as large as it is.
      for (const entry of view.entries) current.add(entry.kind === "registered"
        ? planKey({ action: "registered", id: entry.id }) : planKey({ action: "removeLeftovers", entries: [entry.id] }));
      for (const registration of view.registrations) current.add(planKey({ action: "pruneRegistrations", registrationIds: [registration.id] }));
      for (const ordinal of view.emptyOrdinals) current.add(planKey({ action: "removeEmptyOrdinals", poolId: ordinal.poolId }));
      for (const key of this.lastTried.keys()) if (!current.has(key)) this.lastTried.delete(key);
    }

    let purged: SweepTally;
    if (mode === "on" && !stopped && stillActing("task-checkout")) {
      // Asked again before every entry: a switch to Dry run or Off mid-purge stops it there.
      const result = await this.deps.holding.purgeDue(acting).catch((error) => {
        tallies.error(`the holding area could not be purged: ${String(error)}`);
        return { count: 0, bytes: 0, failed: 0 };
      });
      purged = { count: result.count, bytes: result.bytes };
      // A held checkout Git would not remove is kept with its files and tried again next sweep.
      for (let i = 0; i < result.failed + (recovered?.unpurged ?? 0); i += 1) {
        tallies.skip("task-checkout", "Git could not remove a held checkout's registration, so it is kept with its files and purged again at the next sweep", true);
      }
    } else {
      // Dry run reports what On would purge. An On sweep that stopped acting purged nothing.
      purged = mode === "on" ? { count: 0, bytes: 0 } : await this.deps.holding.due();
    }
    const summary: SweepSummary = {
      startedAt, finishedAt: this.deps.now(), trigger, mode,
      reclaimed: tallies.reclaimed, purged, skipped: tallies.skipped(), quarantined, errors: tallies.errors,
    };
    this.record(summary);
    this.deps.changed();
    const total = totalReclaimed(summary);
    console.info(`[worktrees] ${JSON.stringify({ event: "automatic_cleanup", trigger, mode,
      reclaimed: total.count, bytes: total.bytes, purged: purged.count, skipped: summary.skipped.reduce((n, s) => n + s.count, 0) })}`);
    return summary;
  }

  /** Size the task checkouts whose window ends soon, at most a few per sweep. */
  private async measureDueCheckouts(facts: SweepFacts): Promise<void> {
    const tasks = new Map(facts.tasks.map((task) => [task.id, task]));
    const soon = facts.now + 2 * 6 * 60 * 60 * 1000;
    let measured = 0;
    for (const row of facts.retention) {
      if (measured >= 8) break;
      if (this.sizes.has(row.taskId) || row.cleanupDueAt === 0 || row.cleanupDueAt > soon) continue;
      const task = tasks.get(row.taskId);
      if (!task || holdsOnlyPoolSlots(task)) continue;
      let bytes = 0;
      for (const ref of taskRepoRefs(task)) {
        if (ref.worktreePath) bytes += (await this.deps.measure(ref.worktreePath).catch(() => null)) ?? 0;
      }
      this.sizes.set(row.taskId, bytes);
      measured += 1;
    }
  }

  private record(summary: SweepSummary): void {
    const state = this.deps.readState();
    const runs = [...state.runs, summary]
      .filter((run) => run.finishedAt > summary.finishedAt - RUN_HISTORY_MS)
      .slice(-RUN_HISTORY);
    const operator = summary.skipped.filter((skip) => skip.needsOperator);
    const digest = operator.length === 0 ? null : createHash("sha256")
      .update(JSON.stringify(operator.map((skip) => [skip.class, skip.reason, skip.count]))).digest("hex");
    if (digest !== null && digest !== state.noticeDigest && summary.mode === "on") {
      this.deps.notice({ title: "Worktree cleanup needs you", body: noticeBody(operator) });
    }
    // The digest records what was last noticed. Only On notices, so only On moves it: a Dry run
    // that sees an operator-only skip leaves it, and On's first sight of that skip still notices.
    const noticeDigest = summary.mode === "on" ? digest : state.noticeDigest;
    this.deps.writeState({ ...state, runs, recent: recordSweep(state.recent, summary), noticeDigest });
  }
}

function noticeBody(skips: readonly SweepSkip[]): string {
  const lines = skips.slice(0, 12).map((skip) => `- ${skip.count} × ${skip.reason}`);
  return [
    "Automatic worktree cleanup left these checkouts alone because only you can resolve them:",
    "",
    ...lines,
    "",
    "Open Settings > Worktrees to inspect them. Nothing was removed.",
  ].join("\n").slice(0, 4000);
}
