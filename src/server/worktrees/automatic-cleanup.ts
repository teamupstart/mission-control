import { lstat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { asDraft, classifyCleanupCases, previewCleanupCases, type CaptureObligation } from "./cleanup-cases.ts";
import { cleanupFrontPage, type CleanupProjection, type LegacyCleanupSnapshot } from "./cleanup-projection.ts";
import { taskResourceGeneration } from "../task-resource-generation.ts";
import { isTerminalTask } from "@shared/task-status.ts";
import { taskRepoRefs } from "@shared/task-repos.ts";
import type { Task } from "@shared/types.ts";
import { parseLeftoverCheckoutId, type LeftoverCheckoutView, type WorktreeLeftoversView } from "@shared/worktrees.ts";
import {
  cleanupCaseKey, emptyClassTally, emptyWorktreeCleanupAttention, HELD_PAGE_SIZE, IGNORED_EVIDENCE_PAGE_SIZE, parseCleanupIssueId, recordSweep, RESTORED_BY_OPERATOR, RESTORED_PATH_LIMIT, sweepDay, totalReclaimed,
  WORKTREE_CLEANUP_ISSUE_LIMIT, WORKTREE_CLEANUP_QA_HISTORY_LIMIT,
  type AutomaticCleanupConfig, type AutomaticCleanupView, type HeldCheckoutView, type HeldPage, type IgnoredEvidencePage, type IgnoredEvidenceSummary, type SweepClass, type SweepSkip, type SweepState,
  CLEANUP_CARD_ITEM_ID,
  type SweepSummary, type SweepTally, type SweepTrigger, type WorktreeCleanupAttentionState, type WorktreeCleanupIssue,
  type CleanupCase, type RecoveryIssue, type WorktreeCleanupQaExchange,
} from "@shared/worktree-automatic-cleanup.ts";
import type { RemovedWorktrees } from "@shared/storage-health.ts";
import { RETENTION_DAY_MS } from "@shared/worktree-retention.ts";
import type { TaskWorktreeRetentionRow } from "../db.ts";
import type { AutomaticLeftoverOutcome } from "./operations.ts";
import type { LeftoverDisposal, LeftoverRequest } from "./leftovers.ts";
import { HoldingRefusal, type StuckHoldingEntry, type WorktreeHolding } from "./holding.ts";
import type { IgnoredEvidenceStore } from "./ignored-evidence-store.ts";
import type { WorktreePoolRow, WorktreeSlotRow } from "./store.ts";
import { pathContains } from "./occupancy.ts";
import {
  attentionMoved, capIssues, deriveIssueFlags, finishIssues, holdingIssueDraft, leftoverIssueDraft, mapLimit, NO_PULL_REQUEST, sameAttention, slotIssueDraft,
  slotNeedsOperator, slotOwnerTaskId, slotOwnership, survivingSelection, taskCheckouts, taskIssueDraft, taskOwnership, taskPullRequest, withIssues,
  type CleanupIssueDraft, type CleanupPreviewReader, type TaskPullRequest,
} from "./cleanup-attention.ts";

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
  /** The pools, so a flagged slot can name its repository. */
  pools?: readonly (Pick<WorktreePoolRow, "id" | "mainCheckoutRoot"> & { poolPath?: string })[];
}

/**
 * Where the classifiers put a structured record for each skip only the operator can resolve.
 * Optional: without one they only count, as the run summary always has.
 */
export interface CleanupIssueSink {
  drafts: CleanupIssueDraft[];
  /** A task's pull request, for the record's ownership. */
  pr: (task: Task) => TaskPullRequest;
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
export function classifyOwnedCheckouts(facts: SweepFacts, tallies: SweepTallies, mode: "on" | "dry-run", issues?: CleanupIssueSink): {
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
      const operator = OPERATOR_BLOCKER.test(row.lastError);
      tallies.skip(cls, row.lastError, operator);
      if (operator) issues?.drafts.push(taskIssueDraft(task, cls, sanitizeReason(row.lastError), issues.pr(task), facts.sizes.get(task.id) ?? null));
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
  const pools = new Map((facts.pools ?? []).map((pool) => [pool.id, pool.mainCheckoutRoot]));
  for (const slot of facts.slots) {
    const attention = slotNeedsOperator(slot, (id) => tasks.has(id));
    if (slot.state === "quarantined") {
      quarantinedTotal += 1;
      const operator = attention !== null;
      if (operator) quarantinedOperator += 1;
      const reason = operator
        ? `quarantined, needs you in Settings > Worktrees: ${slot.quarantineReason ?? "no reason was recorded"}`
        : "quarantined until Reconcile re-proves it";
      tallies.skip("pool-lease", reason, operator);
      if (operator && issues) {
        const ownerTaskId = slotOwnerTaskId(slot);
        const owner = ownerTaskId ? tasks.get(ownerTaskId) ?? null : null;
        issues.drafts.push(slotIssueDraft({
          slot, ownerTaskId, task: owner, pr: owner ? issues.pr(owner) : NO_PULL_REQUEST, repoRoot: pools.get(slot.poolId) ?? null,
          reason: sanitizeReason(reason), risks: ["quarantined"],
        }));
      }
      continue;
    }
    if (slot.state !== "leased" || slot.activeOwnerKind !== "task" || !slot.activeOwnerKey) continue;
    const taskId = slotOwnerTaskId(slot);
    if (attention?.kind === "orphaned-lease") {
      const reason = "its owning task no longer exists; Return it in Settings > Worktrees";
      tallies.skip("pool-lease", reason, true);
      issues?.drafts.push(slotIssueDraft({
        slot, ownerTaskId: taskId, task: null, pr: NO_PULL_REQUEST, repoRoot: pools.get(slot.poolId) ?? null, reason, risks: [],
      }));
      continue;
    }
    const task = taskId ? tasks.get(taskId) : undefined;
    if (!task || accounted.has(task.id)) continue;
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
  lastTried: ReadonlyMap<string, number> = new Map(), issues?: Pick<CleanupIssueSink, "drafts">,
): PlannedLeftover[] {
  const candidates: PlannedLeftover[] = [];
  for (const entry of view.entries) {
    const cls: SweepClass = entry.root === "check" ? "check-residue" : "leftover";
    // A checkout Git still registers is planned by `planRegisteredLeftovers`: it needs Git.
    if (entry.kind === "registered") continue;
    if (!entry.removable) {
      const reason = entry.note ?? `a ${entry.kind} folder is not removable automatically`;
      tallies.skip(cls, reason, entry.kind === "unknown-repository");
      if (entry.kind === "unknown-repository") issues?.drafts.push(leftoverIssueDraft(entry, "unknown-repository", cls, sanitizeReason(reason)));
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
  recovery?: () => boolean;
  captures?: () => CaptureObligation[];
  holdCapture?: Parameters<typeof classifyCleanupCases>[5];
  readProjection?: () => CleanupProjection | null;
  saveProjection?: (projection: CleanupProjection, legacy?: LegacyCleanupSnapshot) =>
    { projection: CleanupProjection; migrated: boolean };
  dismissalsChanged?: () => void;
  dismissals?: () => ReadonlyMap<string, string>;
  /** Item ids a timed dismissal holds back (`cleanupSnoozed`). */
  snoozed?: () => ReadonlySet<string>;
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
  /** Whether the `worktree-evidence-cleanup` preview flag is on. */
  evidenceCleanupEnabled?: () => boolean;
  /** Retained ignored-evidence store (`MISSION_HOME/worktree-ignored-evidence`). */
  ignoredEvidence?: IgnoredEvidenceStore;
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
  changed: () => void;
  /** A task's own pull request, which the task row does not carry. Absent reads secondaries only. */
  taskPr?: (task: Task) => TaskPullRequest | null;
  /** The bounded read-only previews of a flagged worktree. Defaults to Git. */
  preview?: CleanupPreviewReader;
  /** Called with the whole attention state whenever it changes, for the registry to broadcast. */
  attentionChanged?: (state: WorktreeCleanupAttentionState) => void;
}

/** What `beginQuestion` decided. */
export type BeginQuestionResult =
  | { ok: true; state: WorktreeCleanupAttentionState }
  | { ok: false; reason: "question-pending" | "nothing-flagged"; state: WorktreeCleanupAttentionState };

/** What `acknowledgeLegacyEvidenceDrain` decided. */
export type AcknowledgeLegacyEvidenceResult =
  | { ok: true; listingFingerprint: string; acknowledgedAt: number }
  | { ok: false; status: 409; error: string; listingFingerprint: string | null };

/** The legacy report omits interrupted purges waiting for On. Recovery keeps
 * the same obligation in every mode, including during read-only rechecks. */
function holdingDrafts(stuck: StuckHoldingEntry[] | null, mode: AutomaticCleanupConfig["mode"], recovery: boolean) {
  return (stuck ?? []).flatMap(entry => {
    if (entry.state !== "purging" || mode === "on") return [holdingIssueDraft(entry)];
    if (!recovery) return [];
    return [{ ...holdingIssueDraft(entry), reason: "An interrupted purge is waiting for automatic cleanup to be On. Held files are kept." }];
  });
}

interface InventoryEvidence {
  view: WorktreeLeftoversView | null;
  stuck: StuckHoldingEntry[] | null;
  /** Only a sweep can prove that a listed entry's refusal cleared. */
  tried?: ReadonlySet<string>;
}

function inventoryIssue(issue: Pick<CleanupIssueDraft, "targetKind">): boolean {
  return issue.targetKind !== "task-checkout" && issue.targetKind !== "pool-slot";
}

/** Merge by source ID before assigning case generations. An incomplete listing
 * cannot discharge a refusal. In recovery even a complete listing must agree
 * with the filesystem and Git about an unlisted checkout. */
async function mergeInventory<T extends Pick<CleanupIssueDraft, "id" | "path" | "targetKind">>(
  prior: T[], fresh: T[], { view, stuck, tried }: InventoryEvidence, recovery: boolean,
): Promise<T[]> {
  const seen = new Set(fresh.map(issue => issue.id));
  const listed = new Map(view?.entries.map(entry => [entry.id, entry.kind]));
  const registered = new Set(view?.registrations.map(reg => reg.path));
  const keep = await mapLimit(prior, 4, async issue => {
    if (seen.has(issue.id) || !inventoryIssue(issue)) return false;
    if (issue.targetKind === "holding-entry") return stuck === null;
    if (!view) return true;
    const key = parseCleanupIssueId(issue.id)?.key;
    if (!key) return recovery;
    if (listed.has(key)) {
      if (issue.targetKind === "unknown-repository") return recovery && listed.get(key) === "unknown-repository";
      return !tried?.has(key);
    }
    const root = parseLeftoverCheckoutId(key)?.root;
    const status = root && view.roots[root];
    if (!recovery) return status !== "complete" && status !== "absent";
    return status !== "complete" || registered.has(issue.path) || anyPresent([issue.path]);
  });
  return [...fresh, ...prior.filter((_, index) => keep[index])];
}

interface SweepInspection extends InventoryEvidence {
  extras: CleanupIssueDraft[];
  finishedAt: number;
}

/** The sweep's daemon half: runs one sweep at a time, records it, and projects live inbox attention. */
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
  /**
   * The operator's attention, as last written. The persisted state is the durable copy; this is
   * the same value, kept so the registry's snapshot does not parse the whole run history.
   */
  private attention: WorktreeCleanupAttentionState | null = null;
  /** Recovery allows one slow preview to be overtaken. Once overtaken, the
   * newer inspection gets to publish before a burst can start another. */
  private leadingRecovery: Promise<WorktreeCleanupAttentionState> | null = null;
  private revalidating: Promise<WorktreeCleanupAttentionState> | null = null;
  private revalidateAgain = false;

  constructor(private readonly deps: WorktreeSweepDeps) {}

  /** The holding area owned by this sweep, shared so operator force-purges serialize with sweeps. */
  get holding(): WorktreeHolding {
    return this.deps.holding;
  }

  // ---- the operator's attention ---------------------------------------------------------------

  private projection: CleanupProjection | null = null;
  private pendingObservations?: ReadonlyMap<string, CleanupCase>;
  private pendingInventory: { drafts: Promise<CleanupIssueDraft[]>; finishedAt: number } | null = null;
  private observation = 0;
  private retryInspection: (() => void) | null = null;

  recoveryEnabled(): boolean {
    return Boolean(this.deps.recovery?.() && this.deps.enabled());
  }

  cleanupTarget(id: string) {
    return this.projection?.cases.find(issue => issue.id === id);
  }

  cleanupDismissed(issue: RecoveryIssue) {
    const key = cleanupCaseKey(issue.recovery);
    const snoozed = this.deps.snoozed?.();
    return this.deps.dismissals?.().get(key.itemId) === key.occurrence ||
      !!snoozed && (snoozed.has(key.itemId) || snoozed.has(CLEANUP_CARD_ITEM_ID));
  }

  recoveryTarget(id: string) {
    return this.projection?.cases.find(issue => issue.id === id && issue.recovery.recoveryAction);
  }

  /** Include dismissed and paged cases that still offer copy import in Settings. */
  recoverableArchivePaths() {
    const paths = new Map<string, string>();
    for (const { recovery, path } of this.projection?.cases ?? []) {
      if (recovery.recoveryAction === "recover" && recovery.submission?.files.length) {
        paths.set(recovery.submission.archiveId, path);
      }
    }
    return paths;
  }

  casePage(offset: number) {
    const cases = this.projection?.cases ?? [];
    return { issues: cases.slice(offset, offset + WORKTREE_CLEANUP_ISSUE_LIMIT),
      total: cases.length, revision: this.projection?.state.revision ?? 0 };
  }

  caseOccurrence(itemId: string): string | undefined {
    if (!this.recoveryEnabled()) return undefined;
    return this.projection?.cases.find(issue => cleanupCaseKey(issue.recovery).itemId === itemId)?.recovery.occurrence;
  }

  private publishCases(
    state: WorktreeCleanupAttentionState, cases: RecoveryIssue[], legacy?: LegacyCleanupSnapshot,
  ): WorktreeCleanupAttentionState {
    const previous = this.projection;
    const revision = previous?.state.revision ?? state.revision ?? 0;
    const front = cleanupFrontPage(cases, this.deps.dismissals?.() ?? new Map(), this.deps.snoozed?.());
    const next = { ...state, ...front, capability: "inspect" as const, revision };
    const changed = !previous || attentionMoved(previous.state, next) ||
      (cases !== previous.cases && !sameAttention({ ...next, issues: cases }, { ...next, issues: previous.cases }));
    if (changed) next.revision++;
    if (!changed && previous?.state.lastSweepAt === next.lastSweepAt) return previous.state;
    const projection = { state: next, cases };
    const saved = this.deps.saveProjection?.(projection, legacy);
    this.projection = saved?.projection ?? projection;
    if (saved?.migrated) this.deps.dismissalsChanged?.();
    if (changed) this.deps.attentionChanged?.(this.projection.state);
    return this.projection.state;
  }

  refreshDismissals(): void {
    if (!this.recoveryEnabled() || !this.projection) return;
    const { state, cases } = this.projection;
    this.publishCases(state, cases);
  }

  private capabilityEpoch = 0;
  private readonly invalidations = new Set<() => void>();

  onCleanupInvalidated(release: () => void) {
    this.invalidations.add(release);
  }

  get cleanupEpoch() { return this.capabilityEpoch; }

  /** Invalidate receipt reads without changing case or dismissal identity. */
  receiptsChanged(): void {
    if (!this.recoveryEnabled() || !this.projection) return;
    const { state, cases } = this.projection;
    this.publishCases({ ...state, receiptRevision: (state.receiptRevision ?? 0) + 1 }, cases);
  }

  async refreshCapability(): Promise<void> {
    this.capabilityEpoch++;
    for (const release of this.invalidations) release();
    this.observation++;
    this.leadingRecovery = null;
    this.revalidating = null;
    this.revalidateAgain = false;
    this.retryInspection?.();
    this.retryInspection = null;
    this.pendingInventory = null;
    this.pendingObservations = undefined;
    this.projection = null;
    if (this.recoveryEnabled()) {
      await this.revalidateAttention();
    } else {
      const before = this.attentionState();
      if (before.pendingQuestion) this.clearPendingQuestion();
      const current = await this.revalidateAttention();
      if (!this.recoveryEnabled() && !attentionMoved(before, current)) this.deps.attentionChanged?.(current);
    }
  }

  /** Read-only for every trigger. Full sweeps also supply fresh leftover refusal
   * proofs. Missing owners are never inferred from a failed inventory. */
  private async inspectCases(sweep?: SweepInspection, retry = true): Promise<WorktreeCleanupAttentionState> {
    const ticket = ++this.observation;
    const legacy = this.deps.readState().attention;
    const stored = this.projection ?? this.deps.readProjection?.();
    const prior = stored?.cases ?? legacy.issues;
    const facts: SweepFacts = { ...this.deps.facts(), now: this.deps.now(), sizes: this.sizes, reclaimed: [] };
    const tasks = new Map(facts.tasks.map(task => [task.id, task]));
    facts.retention = facts.retention.filter(row => {
      const task = tasks.get(row.taskId);
      return task && row.generation === taskResourceGeneration(task);
    });
    const sink: CleanupIssueSink = { drafts: [], pr: task => taskPullRequest(task, this.deps.taskPr?.(task) ?? null) };
    classifyOwnedCheckouts(facts, new SweepTallies(), "dry-run", sink);
    // A task can resume while its refusal is outstanding. Keep the inspection
    // locked to the owner while it is running, even without a pool alias.
    for (const row of facts.retention) {
      const task = tasks.get(row.taskId);
      if (task && !isTerminalTask(task.status) && row.lastError && OPERATOR_BLOCKER.test(row.lastError)) {
        sink.drafts.push(taskIssueDraft(task, "task-checkout", sanitizeReason(row.lastError), sink.pr(task), null));
      }
    }
    // A recheck can supersede a slow preview. Give it the still-unpublished
    // refusals as well so a new discovery cannot disappear between tickets.
    // A sweep with recovery off writes only the legacy report. Import its
    // refusals once, retaining off-page cases and the incidents in storage.
    // A later recovery sweep may already have cleared an older legacy refusal.
    const newerLegacy = stored && legacy.lastSweepAt !== null &&
      (stored.state.lastSweepAt === null || legacy.lastSweepAt > stored.state.lastSweepAt);
    const inventory = new Map(prior.filter(inventoryIssue).map(asDraft).map(draft => [draft.id, draft]));
    if (newerLegacy) {
      for (const issue of legacy.issues) {
        if (inventoryIssue(issue)) inventory.set(issue.id, asDraft(issue));
      }
    }
    const priorDrafts = [...inventory.values()];
    if (sweep) {
      this.pendingInventory = {
        drafts: mergeInventory(priorDrafts, sweep.extras, sweep, true),
        finishedAt: sweep.finishedAt,
      };
    }
    const pending = this.pendingInventory;
    let extras = pending ? await pending.drafts : priorDrafts;
    const stuck = sweep ? sweep.stuck : await this.deps.holding.listStuck().catch(() => null);
    if (!sweep) {
      const view = extras.some(issue => issue.targetKind !== "holding-entry")
        ? await this.deps.leftovers().catch(() => null) : null;
      const holding = holdingDrafts(stuck, this.deps.config().mode, true);
      extras = await mergeInventory(extras, holding, { view, stuck }, true);
    }
    sink.drafts.push(...extras);
    const classified = await classifyCleanupCases(sink.drafts, facts, this.deps.captures?.() ?? [], prior, this.pendingObservations,
      job => ticket === this.observation && this.recoveryEnabled() ? this.deps.holdCapture?.(job) ?? null : null);
    if (ticket !== this.observation || !this.recoveryEnabled()) return this.attentionState();
    // A newer inspection may overtake slow file previews. Chain its occurrences
    // from confirmed blockers without publishing any of the stale preview data.
    this.pendingObservations = classified.observations;
    const cases = await previewCleanupCases(classified, prior, facts.now, this.deps.preview);
    if (ticket !== this.observation || !this.recoveryEnabled()) return this.attentionState();
    // The older card ticks finished tasks by itself, and here a tick is one click from a delete.
    // So its saved selection is never carried over: only the operator ticks a case.
    const current = this.projection?.state ?? (stored ? { ...stored.state, pendingQuestion: null }
      : { ...legacy, pendingQuestion: null, savedSelectedIds: null });
    const state = withIssues(current, cases, pending?.finishedAt ?? (newerLegacy ? legacy.lastSweepAt : current.lastSweepAt));
    if (retry && !this.retryInspection && cases.some(issue => issue.recovery.presence === "unknown" && issue.repoRoot)) {
      this.retryInspection = this.deps.schedule(() => {
        this.retryInspection = null;
        if (this.recoveryEnabled() && !this.leadingRecovery && !this.revalidating) {
          this.startRecoveryCheck(false).catch(error => console.error("[worktrees] inspection failed", error));
        }
      }, 30_000);
    }
    const migration = stored ? undefined : { attention: legacy, stuck };
    const published = this.publishCases({
      ...state, revision: current.revision,
      ...(current.receiptRevision !== undefined && { receiptRevision: current.receiptRevision }),
    }, cases, migration);
    if (this.pendingObservations === classified.observations) this.pendingObservations = undefined;
    if (this.pendingInventory === pending) this.pendingInventory = null;
    return published;
  }

  /** What needs the operator now. The one copy: the registry's snapshot reads it from here. */
  attentionState(): WorktreeCleanupAttentionState {
    if (this.recoveryEnabled()) return this.projection?.state ?? { ...emptyWorktreeCleanupAttention(), capability: "inspect" };
    this.attention ??= this.deps.readState().attention;
    return this.attention;
  }

  /**
   * Write the attention state beside the rest of the sweep state, and announce it only when a
   * dashboard would see a difference (`attentionMoved`).
   * Synchronous from read to write, so it never overwrites a run summary recorded meanwhile.
   */
  private writeAttention(update: (current: WorktreeCleanupAttentionState) => WorktreeCleanupAttentionState): WorktreeCleanupAttentionState {
    if (this.recoveryEnabled()) {
      if (!this.projection) return this.attentionState();
      return this.publishCases(update(this.projection.state), this.projection.cases);
    }
    const state = this.deps.readState();
    const next = update(state.attention);
    this.attention = next;
    if (sameAttention(state.attention, next)) return next;
    this.deps.writeState({ ...state, attention: next });
    if (attentionMoved(state.attention, next)) this.deps.attentionChanged?.(next);
    return next;
  }

  private startRecoveryCheck(retry: boolean): Promise<WorktreeCleanupAttentionState> {
    const check = this.inspectCases(undefined, retry).finally(() => {
      if (this.leadingRecovery === check) this.leadingRecovery = null;
    });
    this.leadingRecovery = check;
    return check;
  }

  /** Revalidate without a sweep. A first overlap may supersede a stale recovery
   * preview. Further requests share that check and schedule one fresh read. */
  revalidateAttention(): Promise<WorktreeCleanupAttentionState> {
    if (this.revalidating) {
      this.revalidateAgain = true;
      return this.revalidating;
    }
    if (this.recoveryEnabled() && !this.leadingRecovery) return this.startRecoveryCheck(true);
    return this.coalescedCheck();
  }

  private coalescedCheck(): Promise<WorktreeCleanupAttentionState> {
    const inspection = this.recoveryEnabled() ? this.inspectCases() : this.revalidateNow();
    const check = inspection.finally(() => {
      // A capability change detaches the old checks and starts a new one.
      if (this.revalidating !== check) return;
      this.revalidating = null;
      if (this.revalidateAgain) {
        this.revalidateAgain = false;
        this.coalescedCheck().catch(error => console.error("[worktrees] cleanup attention re-validation failed:", error));
      }
    });
    this.revalidating = check;
    return check;
  }

  private async revalidateNow(): Promise<WorktreeCleanupAttentionState> {
    const before = this.deps.readState().attention;
    if (before.issues.length === 0) return this.attentionState();
    const facts = this.deps.facts();
    const tasks = new Map(facts.tasks.map((task) => [task.id, task]));
    const retention = new Map(facts.retention.map((row) => [row.taskId, row]));
    const slots = new Map(facts.slots.map((slot) => [slot.id, slot]));
    // Null when the holding area could not be read completely: its records are kept unproved.
    const stuck = before.issues.some((issue) => issue.targetKind === "holding-entry")
      ? await this.deps.holding.listStuck().then((entries) => new Set(entries.map((entry) => entry.id)), () => null)
      : null;
    const pr = (task: Task) => taskPullRequest(task, this.deps.taskPr?.(task) ?? null);
    const kept: WorktreeCleanupIssue[] = [];
    for (const issue of before.issues) {
      const parsed = parseCleanupIssueId(issue.id);
      if (!parsed) continue;
      switch (parsed.targetKind) {
        case "task-checkout": {
          const row = retention.get(parsed.key);
          // Retention no longer refuses it for the operator: it was returned, deleted, or proved.
          if (!row?.lastError || !OPERATOR_BLOCKER.test(row.lastError)) continue;
          const task = tasks.get(parsed.key);
          if (!task) {
            kept.push(issue);
            continue;
          }
          const checkouts = taskCheckouts(task);
          if (checkouts.length > 0 && !(await anyPresent(checkouts.map((checkout) => checkout.path)))) continue;
          kept.push(deriveIssueFlags({ ...issue, ownership: taskOwnership(task, pr(task)), label: task.title.slice(0, 500) || task.id }));
          break;
        }
        case "pool-slot": {
          const slot = slots.get(parsed.key);
          if (!slot) continue;
          // The same rule the sweep flagged it by: a slot that no longer meets it is resolved.
          if (!slotNeedsOperator(slot, (id) => tasks.has(id))) continue;
          const ownerId = slotOwnerTaskId(slot);
          const owner = ownerId ? tasks.get(ownerId) ?? null : null;
          kept.push(deriveIssueFlags({ ...issue, ownership: slotOwnership(ownerId, owner, owner ? pr(owner) : NO_PULL_REQUEST) }));
          break;
        }
        case "leftover":
        case "registered-leftover":
        case "unknown-repository":
          if (await anyPresent([issue.path])) kept.push(issue);
          break;
        case "holding-entry":
          if (!stuck || stuck.has(parsed.key)) kept.push(issue);
          break;
      }
    }
    // A sweep that finished while this ran wrote a newer projection: it wins.
    if (this.recoveryEnabled()) return this.attentionState();
    return this.writeAttention((current) => (sameAttention(current, before) ? withIssues(current, kept) : current));
  }

  /**
   * Record a question about the flagged worktrees as being investigated: the card leaves To
   * answer until `completeQuestion` (or `clearPendingQuestion`) brings it back. One at a time.
   */
  beginQuestion(input: { id: string; question: string; selectedIds: readonly string[]; now: number }): BeginQuestionResult {
    let result: BeginQuestionResult | null = null;
    const state = this.writeAttention((current) => {
      if (current.issues.length === 0) {
        result = { ok: false, reason: "nothing-flagged", state: current };
        return current;
      }
      if (current.pendingQuestion) {
        result = { ok: false, reason: "question-pending", state: current };
        return current;
      }
      return {
        ...current,
        pendingQuestion: { id: input.id, question: input.question.slice(0, 2000), askedAt: input.now },
        savedSelectedIds: [...new Set(input.selectedIds)].slice(0, WORKTREE_CLEANUP_ISSUE_LIMIT),
      };
    });
    return result ?? { ok: true, state };
  }

  /**
   * Attach an answer and bring the card back, after re-validating the records so a cleanup that
   * ran while the question was answered is seen. A strict no-op when nothing is flagged any more
   * or the question is no longer the pending one (it was cleared, or the stretch ended): a stale
   * answer never resurfaces an empty card. Otherwise the answer keeps only the records that are
   * still there, and the saved selection only those still cleanable.
   */
  async completeQuestion(exchange: WorktreeCleanupQaExchange): Promise<WorktreeCleanupAttentionState> {
    await this.revalidateAttention();
    return this.writeAttention((current) => {
      if (current.issues.length === 0 || current.pendingQuestion?.id !== exchange.id) return current;
      const live = new Set(current.issues.map((issue) => issue.id));
      const answered = { ...exchange, inspectedIds: exchange.inspectedIds.filter((id) => live.has(id)) };
      return {
        ...current,
        pendingQuestion: null,
        qaHistory: [...current.qaHistory, answered].slice(-WORKTREE_CLEANUP_QA_HISTORY_LIMIT),
        savedSelectedIds: survivingSelection(current.savedSelectedIds, current.issues),
        resurfaceRevision: current.resurfaceRevision + 1,
      };
    });
  }

  /** Bring the card back without an answer. */
  clearPendingQuestion(): WorktreeCleanupAttentionState {
    return this.writeAttention((current) => (current.pendingQuestion ? { ...current, pendingQuestion: null } : current));
  }

  /**
   * At daemon start: a question pending in stored state was being answered by a daemon that is
   * gone, so no answer is coming. Clearing it brings the card back instead of hiding it for good.
   */
  clearStalePendingOnBoot(): WorktreeCleanupAttentionState {
    return this.clearPendingQuestion();
  }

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

  private evidenceEnabled(): boolean {
    return Boolean(this.deps.enabled() && this.deps.evidenceCleanupEnabled?.() && this.deps.ignoredEvidence);
  }

  private isLegacyDrainApproved(currentFingerprint: string | null): boolean {
    return currentFingerprint !== null &&
      this.deps.readState().legacyEvidenceDrain?.listingFingerprint === currentFingerprint;
  }

  private async holdingProtection(): Promise<{ protectedCheckouts: Set<string>; protectedPaths: Set<string> }> {
    const [held, stuck] = await Promise.all([this.deps.holding.list(), this.deps.holding.listStuck()]);
    const protectedCheckouts = new Set<string>();
    const protectedPaths = new Set<string>();
    for (const entry of [...held, ...stuck]) {
      const resolved = resolve(entry.originalPath);
      protectedPaths.add(resolved);
      protectedCheckouts.add(basename(resolved));
    }
    return { protectedCheckouts, protectedPaths };
  }

  /** Summary and first page of due `worktree-ignored-evidence` batches, or null while disabled. */
  async ignoredEvidenceSummary(): Promise<IgnoredEvidenceSummary | null> {
    if (!this.evidenceEnabled()) return null;
    const holdMs = this.deps.config().holdDays * RETENTION_DAY_MS;
    const protection = await this.holdingProtection();
    const scan = await this.deps.ignoredEvidence!.scan({ holdMs, ...protection, measureBytes: true });
    const legacyPendingApproval = scan.legacyDueCount > 0 && !this.isLegacyDrainApproved(scan.listingFingerprint);
    return {
      totalCount: scan.totalCount,
      totalBytes: scan.totalBytes,
      nextPurgeAt: scan.nextPurgeAt,
      protectedCount: scan.protectedCount,
      dueCount: scan.dueCount,
      dueBytes: scan.dueBytes,
      legacyDueCount: scan.legacyDueCount,
      legacyPendingApproval,
      listingFingerprint: scan.listingFingerprint,
      dueEntries: scan.dueEntries.slice(0, IGNORED_EVIDENCE_PAGE_SIZE),
    };
  }

  /**
   * What the sweep holds and when the next of it goes, for Settings > Storage, or null while
   * `worktree-evidence-cleanup` is off. Counts only: the sizes are Storage's own measurement.
   * Read whatever the sweep's mode or flag, since what is held takes up space either way.
   */
  async removedWorktrees(): Promise<RemovedWorktrees | null> {
    if (!this.deps.evidenceCleanupEnabled?.() || !this.deps.ignoredEvidence) return null;
    const { mode, holdDays } = this.deps.config();
    const automaticCleanupMode = this.deps.enabled() ? mode : "disabled";
    const [held, protection] = await Promise.all([this.deps.holding.list(), this.holdingProtection()]);
    const scan = await this.deps.ignoredEvidence.scan({ holdMs: holdDays * RETENTION_DAY_MS, ...protection, measureBytes: false });
    const awaitingApproval = scan.legacyDueCount > 0 && !this.isLegacyDrainApproved(scan.listingFingerprint);
    const now = this.deps.now();
    const purges = [
      ...held.map((item) => item.purgeAt),
      ...scan.dueEntries.flatMap((entry) => (entry.legacy && awaitingApproval ? [] : [entry.purgeAt])),
      ...(scan.nextUndueAt === null ? [] : [scan.nextUndueAt]),
    ];
    const scheduled = automaticCleanupMode === "on" || automaticCleanupMode === "dry-run";
    return {
      automaticCleanupMode,
      holdDays,
      heldCount: held.length,
      evidenceCount: scan.totalCount,
      dueCount: scan.dueCount + held.filter((item) => item.purgeAt <= now).length,
      awaitingApprovalCount: awaitingApproval ? scan.legacyDueCount : 0,
      nextPurgeAt: scheduled && purges.length > 0 ? Math.min(...purges) : null,
    };
  }

  /** Due `worktree-ignored-evidence` batches from `offset`, oldest `purgeAt` first. */
  async ignoredEvidencePage(offset: number, limit = IGNORED_EVIDENCE_PAGE_SIZE): Promise<IgnoredEvidencePage> {
    if (!this.evidenceEnabled()) {
      return {
        items: [],
        offset,
        total: 0,
        legacyDueCount: 0,
        legacyPendingApproval: false,
        listingFingerprint: null,
      };
    }
    const holdMs = this.deps.config().holdDays * RETENTION_DAY_MS;
    const protection = await this.holdingProtection();
    const scan = await this.deps.ignoredEvidence!.scan({ holdMs, ...protection, measureBytes: true });
    const legacyPendingApproval = scan.legacyDueCount > 0 && !this.isLegacyDrainApproved(scan.listingFingerprint);
    return {
      items: scan.dueEntries.slice(offset, offset + limit),
      offset,
      total: scan.dueEntries.length,
      legacyDueCount: scan.legacyDueCount,
      legacyPendingApproval,
      listingFingerprint: scan.listingFingerprint,
    };
  }

  /**
   * Persist operator approval to drain the exact live set of due legacy ignored-evidence batches.
   * Refuses with 409 if the live due legacy set changed since the listing was read.
   */
  async acknowledgeLegacyEvidenceDrain(listingFingerprint: string): Promise<AcknowledgeLegacyEvidenceResult> {
    if (!this.evidenceEnabled()) {
      return {
        ok: false,
        status: 409,
        error: "ignored-evidence cleanup is not enabled",
        listingFingerprint: null,
      };
    }
    const holdMs = this.deps.config().holdDays * RETENTION_DAY_MS;
    const protection = await this.holdingProtection();
    return await this.deps.ignoredEvidence!.withLiveScan(
      { holdMs, ...protection, measureBytes: false },
      (scan) => {
        if (scan.listingFingerprint !== listingFingerprint) {
          return {
            ok: false as const,
            status: 409 as const,
            error: scan.listingFingerprint === null
              ? "no legacy ignored-evidence copies are currently due"
              : "the due legacy ignored-evidence list changed; refresh and review the current list before approving",
            listingFingerprint: scan.listingFingerprint,
          };
        }
        const acknowledgedAt = this.deps.now();
        const state = this.deps.readState();
        this.deps.writeState({
          ...state,
          legacyEvidenceDrain: { acknowledgedAt, listingFingerprint },
        });
        this.deps.changed();
        return { ok: true as const, listingFingerprint, acknowledgedAt };
      },
    );
  }

  async view(): Promise<AutomaticCleanupView> {
    const config = this.deps.config();
    const state = this.deps.readState();
    const held = await this.deps.holding.list();
    const ignoredEvidence = this.evidenceEnabled()
      ? await this.ignoredEvidenceSummary().catch(() => undefined)
      : undefined;
    return {
      mode: config.mode,
      holdDays: config.holdDays,
      pauseRetention: config.pauseRetention,
      running: this.busy,
      last: state.runs.at(-1) ?? null,
      day: sweepDay(state.recent, this.deps.now()),
      held: held.slice(0, HELD_PAGE_SIZE),
      heldTotal: { count: held.length, bytes: held.reduce((sum, item) => sum + (item.bytes ?? 0), 0) },
      ...(ignoredEvidence && { ignoredEvidence }),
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
    const evidenceActing = (): boolean => acting() && Boolean(this.deps.evidenceCleanupEnabled?.());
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
    const { recovered, evidenceRecovered } = await this.deps.exclusive(async () => {
      const holdingRecovered = await this.deps.holding.reconcile(this.deps.setAsideRoots, { purge: acting })
        .catch((error) => {
          console.error("[worktrees] holding reconcile failed:", error);
          return null;
        });
      const ignoredRecovered = this.evidenceEnabled()
        ? await this.deps.ignoredEvidence!.reconcile(evidenceActing).catch((error) => {
          console.error("[worktrees] ignored-evidence reconcile failed:", error);
          return null;
        })
        : null;
      return { recovered: holdingRecovered, evidenceRecovered: ignoredRecovered };
    });
    if (mode === "off") return null;
    const startedAt = this.deps.now();
    const facts: SweepFacts = {
      ...this.deps.facts(), now: startedAt, reclaimed, sizes: this.sizes,
    };
    const issues: CleanupIssueSink = { drafts: [], pr: (task) => taskPullRequest(task, this.deps.taskPr?.(task) ?? null) };
    const { quarantined, departed } = classifyOwnedCheckouts(facts, tallies, mode, issues);
    for (let i = 0; i < (recovered?.unrepaired ?? 0); i += 1) {
      tallies.skip("task-checkout", "a held checkout's move was interrupted and Git could not repair its registration; it is kept as it is and retried at each sweep", true);
    }
    if (mode === "dry-run") {
      for (let i = 0; i < (recovered?.unpurged ?? 0); i += 1) {
        tallies.skip("task-checkout", "an interrupted purge waits for On; its held files are kept", false);
      }
      for (let i = 0; i < (evidenceRecovered?.unpurged ?? 0); i += 1) {
        tallies.skip("task-checkout", "an interrupted ignored-evidence purge waits for On; its files are kept", false);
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
    // A flagged task is past its window, so it was just measured if it had not been.
    for (const draft of issues.drafts) {
      const key = draft.targetKind === "task-checkout" ? parseCleanupIssueId(draft.id)?.key : undefined;
      if (key !== undefined && draft.diskBytes === null) draft.diskBytes = this.sizes.get(key) ?? null;
    }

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
    // Leftovers a bounded sweep did not reach keep the record an earlier sweep made of them.
    const tried = new Set<string>();
    if (view) {
      const paths = new Map(view.entries.map((entry) => [entry.id, entry.path]));
      const entries = new Map(view.entries.map((entry) => [entry.id, entry]));
      const sweepNumber = ++this.sweepNumber;
      const current = new Set<string>();
      for (const planned of planLeftovers(view, this.deps.checkRoot, tallies, SWEEP_LEFTOVER_LIMIT, this.lastTried, issues)) {
        if (mode === "on" && !stillActing(planned.class)) break;
        this.lastTried.set(planKey(planned.request), sweepNumber);
        currentClass = planned.class;
        heldBytes = [];
        let threw = false;
        const outcome = await this.deps.runLeftover(planned.request, disposal, () => (acting() ? null : SWEEP_MODE_CHANGED))
          .catch((error): AutomaticLeftoverOutcome => {
            threw = true;
            return { kind: "skipped", reasons: [String(error)], targets: [] };
          });
        // A skipped request names the first blocker its preview gave; any targets it lists were
        // already moved before a later one refused. A proof that threw, or whose preview could not
        // complete a read it needed, proved nothing: an earlier record of its entries is kept.
        const proved = !threw && !(outcome.kind === "skipped" && outcome.inconclusive === true);
        if (proved && planned.request.action === "removeLeftovers") for (const id of planned.request.entries) tried.add(id);
        if (outcome.kind === "skipped") {
          const reason = outcome.reasons[0] ?? "its preview refused";
          tallies.skip(planned.class, reason, outcome.needsOperator === true);
          const entry = planned.request.action === "removeLeftovers" ? entries.get(planned.request.entries[0]!) : undefined;
          if (outcome.needsOperator === true && entry) issues.drafts.push(leftoverIssueDraft(entry, "leftover", planned.class, sanitizeReason(reason)));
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
        let threw = false;
        const outcome = await this.deps.runRegistered(planned.entry, hold).catch((error): AutomaticLeftoverOutcome => {
          threw = true;
          return { kind: "skipped", reasons: [String(error)], targets: [] };
        });
        // The same rule as above: a proof that threw or could not complete a read proved nothing.
        if (!threw && !(outcome.kind === "skipped" && outcome.inconclusive === true)) tried.add(planned.entry.id);
        if (outcome.kind === "skipped") {
          const reason = outcome.reasons[0] ?? "its proof refused";
          tallies.skip(planned.class, reason, outcome.needsOperator === true);
          const entry = entries.get(planned.entry.id);
          if (outcome.needsOperator === true && entry) {
            issues.drafts.push(leftoverIssueDraft(entry, "registered-leftover", planned.class, sanitizeReason(reason)));
          }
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
    if (mode === "on" && evidenceRecovered && evidenceRecovered.purged > 0) {
      purged = { count: purged.count + evidenceRecovered.purged, bytes: purged.bytes + evidenceRecovered.bytes };
    }
    if (this.evidenceEnabled()) {
      const holdMs = holdDays * RETENTION_DAY_MS;
      let protection: { protectedCheckouts: Set<string>; protectedPaths: Set<string> } | null = null;
      try {
        protection = await this.holdingProtection();
      } catch (error) {
        tallies.error(`ignored evidence cleanup skipped because the holding area could not be read: ${String(error)}`);
      }
      if (protection) {
        if (mode === "on" && !stopped && evidenceActing()) {
          const approvedFingerprint = this.deps.readState().legacyEvidenceDrain?.listingFingerprint ?? null;
          const evidenceResult = await this.deps.ignoredEvidence!.purgeDue({
            holdMs,
            ...protection,
            allowLegacy: approvedFingerprint !== null,
            expectedLegacyFingerprint: approvedFingerprint,
            allowed: evidenceActing,
          }).catch((error) => {
            tallies.error(`ignored evidence could not be purged: ${String(error)}`);
            return { count: 0, bytes: 0, failed: 0, skippedLegacy: 0 };
          });
          purged = { count: purged.count + evidenceResult.count, bytes: purged.bytes + evidenceResult.bytes };
          for (let i = 0; i < evidenceResult.skippedLegacy; i += 1) {
            tallies.skip(
              "task-checkout",
              "legacy ignored-evidence copies await dry-run review in Settings > Worktrees > Automatic cleanup",
              false,
            );
          }
          if (evidenceResult.failed > 0 || (evidenceRecovered?.failed ?? 0) > 0) {
            tallies.error("some ignored-evidence copies could not be purged; they will be retried at the next sweep");
          }
          if (approvedFingerprint !== null) {
            const remaining = await this.deps.ignoredEvidence!.scan({
              holdMs,
              ...protection,
              measureBytes: false,
            }).catch(() => null);
            if (remaining && remaining.legacyDueCount === 0) {
              const latest = this.deps.readState();
              if (latest.legacyEvidenceDrain?.listingFingerprint === approvedFingerprint) {
                this.deps.writeState({ ...latest, legacyEvidenceDrain: null });
              }
            }
          }
        } else if (mode === "dry-run") {
          const scan = await this.deps.ignoredEvidence!.scan({
            holdMs,
            ...protection,
            measureBytes: true,
          }).catch((error) => {
            tallies.error(`ignored evidence could not be scanned: ${String(error)}`);
            return null;
          });
          if (scan) {
            purged = { count: purged.count + scan.dueCount, bytes: purged.bytes + scan.dueBytes };
          }
        }
      }
    }
    const stuck = await this.deps.holding.listStuck().catch(() => null);
    const recovering = this.recoveryEnabled();
    issues.drafts.push(...holdingDrafts(stuck, mode, recovering));
    const evidence = { view, tried, stuck };
    let projected: WorktreeCleanupIssue[] = [];
    if (!recovering) {
      const prior = this.deps.readState().attention.issues;
      const finished = await finishIssues(issues.drafts, prior, this.deps.now(), this.deps.preview);
      projected = capIssues(await mergeInventory(prior, finished, evidence, false));
    }
    const summary: SweepSummary = {
      startedAt, finishedAt: this.deps.now(), trigger, mode,
      reclaimed: tallies.reclaimed, purged, skipped: tallies.skipped(), quarantined, errors: tallies.errors,
    };
    this.record(summary);
    if (this.recoveryEnabled()) {
      await this.inspectCases({ ...evidence, extras: issues.drafts.filter(inventoryIssue), finishedAt: summary.finishedAt });
    } else if (!recovering) this.writeAttention((current) => withIssues(current, projected, summary.finishedAt));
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
    this.deps.writeState({ ...state, runs, recent: recordSweep(state.recent, summary) });
  }
}

/** Whether any of these paths is there. A path that cannot be read counts as there. */
async function anyPresent(paths: readonly string[]): Promise<boolean> {
  for (const path of paths) {
    try {
      await lstat(path);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return true;
    }
  }
  return false;
}
