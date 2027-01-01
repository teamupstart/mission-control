import { cleanupOwned } from "./cleanup-receipts.ts";
import { discardCase, type CaseDiscardDeps } from "./case-discard.ts";
import { absentSlotIdentity } from "./marker.ts";
import { ArchiveCaptureStore } from "../archives/capture-store.ts";
import { getTask, getTaskWorktreeRetention, taskWorkEpisodeForTask } from "../db.ts";
import {
  hibernatedTaskById,
  hibernatedTaskOwningAny,
  hibernatedTaskOwningSlot,
  hibernatedWorktreeRefusal,
} from "../hibernation/worktree-guard.ts";
import { LEFTOVER_CHECKOUTS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { isRetentionCandidate, taskResourceGeneration } from "../task-resource-generation.ts";
import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import { taskRepoRefs } from "@shared/task-repos.ts";
import type { WorktreesConfig, WorktreesConfigPatch } from "@shared/protocol.ts";
import {
  WORKTREE_INVENTORY_LIMITS,
  type LegacyWorktreeClassification,
  type WorktreeActionAffected,
  type WorktreeActionExecuteResult,
  type WorktreeActionPreview,
  type WorktreeActionRequest,
  type WorktreeActionRisk,
  type WorktreeActionSubmitResult,
  type WorktreeClaimVariableView,
  type WorktreeInventory,
  type WorktreeLeftoversView,
  type WorktreeOperationView,
  type WorktreeOwnerView,
  type WorktreeRepositoryView,
  type WorktreeRiskKey,
  type WorktreeSlotDependenciesView,
  isWorktreeOwnerKind,
} from "@shared/worktrees.ts";
import { run } from "../util/exec.ts";
import { worktreeRepositoryIdentity } from "../util/git.ts";
import type {
  CheckGroupRecovery,
  CheckLeaseManager,
} from "../workflows/check-lease.ts";
import {
  claimVariableNames,
  claimVariablePresence,
  decodeClaimFailure,
  renderClaimArgv,
  type RunningClaim,
} from "./claim.ts";
import { taskOwnerKey } from "./owners.ts";
import { getWorktreesConfig, setWorktreesConfig } from "./config.ts";
import {
  classifyInboxCleanupFailure,
  isInboxCleanableTaskStatus,
  type InboxWorktreeCleanupFailureCode, parseCleanupIssueId, type RecoveryIssue,
} from "@shared/worktree-automatic-cleanup.ts";
import { slotOwnerTaskId } from "./cleanup-attention.ts";
import { withWorktreeCleanupLock } from "./cleanup-lock.ts";
import { reserveWorktreeCleanup, worktreePathsOverlap } from "./use-reservation.ts";
import {
  LegacyTreehouseService,
  type LegacyInventoryItem,
  type LegacyOwnerRef,
} from "./legacy-treehouse.ts";
import {
  NativeWorktreeGit,
  type WorktreeGit,
} from "./git.ts";
import {
  maintenanceCandidates,
  WorktreeManager,
  type NativePoolStatus,
  type NativeSlotStatus,
} from "./manager.ts";
import {
  countsTowardCapacity,
  depsCutOff,
  pendingReturnCleanup,
  quarantineAutoRecoverable,
  rebuildOutlook,
  REBUILD_HISTORY_MS,
  REBUILD_NOTICE_THRESHOLD,
  type WorktreePoolRow,
  type WorktreeSlotRow,
} from "./store.ts";
import {
  isLeftoverRequest,
  LeftoverRefusal,
  type LeftoverPlannedEntry,
  type LeftoverDisposal,
  type LeftoverRequest,
  type WorktreeLeftovers,
} from "./leftovers.ts";

/** What one automatic leftover removal did. Reasons are the preview's own blockers. */
export type AutomaticLeftoverOutcome =
  | { kind: "acted"; targets: Array<{ id: string; path: string }> }
  | { kind: "would-act"; targets: Array<{ id: string; path: string }> }
  /**
   * `targets` lists only what was already moved before a refusal: a blocked preview moves
   * nothing. `needsOperator` marks a skip only a person can resolve, such as local work.
   * `inconclusive` marks a preview that could not complete a read it needed, such as process
   * occupancy: it proves nothing about the folder, either way.
   */
  | { kind: "skipped"; reasons: string[]; targets: Array<{ id: string; path: string }>; needsOperator?: boolean; inconclusive?: boolean };
import {
  inspectWorktreeOccupancy,
  describeWorktreeOccupants,
  worktreeOccupancyBlocker,
  type WorktreeOccupancy,
} from "./occupancy.ts";

const TOKEN_TTL_MS = 2 * 60_000;

export class WorktreeOperationError extends Error {
  constructor(
    readonly status: 404 | 409 | 422 | 503,
    message: string,
    readonly code: "not-found" | "changed" | "blocked" | "unavailable",
  ) {
    super(message);
  }
}

export interface WorktreeTaskOwner {
  withArchiveRecovery?: import("../tasks.ts").TaskManager["withArchiveRecovery"];
  cleanupTaskCheckout?: import("../tasks.ts").TaskManager["cleanupTaskCheckout"];
  discardTaskCheckout?: import("../tasks.ts").TaskManager["discardTaskCheckout"];
  leftoverUseBlocker?: import("../tasks.ts").TaskManager["leftoverUseBlocker"];
  repairMissingSlot?: import("../tasks.ts").TaskManager["repairMissingSlot"];
  get(id: string): WorktreeTaskView | null;
  reclaim(id: string): Promise<{ ok: boolean; error?: string }>;
}

export interface WorktreeTaskResource {
  position: number;
  repoRoot: string;
  path: string;
  provider: "mission" | "treehouse" | "git" | null;
  leaseId: string | null;
  branch: string | null;
}

export interface WorktreeTaskView {
  id: string;
  title: string;
  resources: WorktreeTaskResource[];
}

export interface WorktreeOperationsDeps {
  retryUseBlocker?: (issue: RecoveryIssue) => boolean;
  legacy: LegacyTreehouseService;
  tasks: WorktreeTaskOwner;
  checks: CheckLeaseManager;
  checkRecovery: CheckGroupRecovery;
  notifyChanged: () => void;
  now: () => number;
  randomId: () => string;
  diskBytes: (path: string) => Promise<number | null>;
  git: Pick<WorktreeGit, "inspect" | "observedDefaultSha" | "mergedInto">;
  occupancy: (paths: readonly string[]) => Promise<Map<string, WorktreeOccupancy>>;
  /** Wall-clock budget for measuring every path one preview shows, together. */
  diskMeasureBudgetMs: number;
  /** Schedule that budget's deadline. Injectable so tests do not measure host contention. */
  scheduleDiskMeasureDeadline: (delayMs: number, expire: () => void) => () => void;
  /**
   * Whether each claim variable name would reach a step, and from where: the daemon's
   * environment, else the login-shell snapshot. Never a value.
   */
  claimVariablePresence: (names: readonly string[]) => Promise<WorktreeClaimVariableView[]>;
  /**
   * Operations listed at once - queued, running, and failed reports nobody has dismissed.
   * Further submissions are refused; nothing listed is ever dropped to make room.
   */
  maxOperations: number;
  /**
   * The slots Settings > Storage's idle-cache budget removes right now, judged from the
   * observation a `trimIdle` preview is built from; null where nothing supplies it. A named slot
   * the current budget no longer removes blocks the preview, and because Execute rebuilds the
   * preview before removing anything, a budget saved after the dialog opened refuses the run
   * there, on the daemon, whatever the browser has heard.
   */
  trimIdleSelection: ((status: NativePoolStatus[]) => ReadonlySet<string>) | null;
  /**
   * Settings > Worktrees > Leftover checkouts: directories, registrations and pool folders no
   * owner holds. Null where nothing supplies it; its actions then answer not-found.
   */
  leftovers: WorktreeLeftovers | null;
}

interface Observation {
  inventory: WorktreeInventory;
  native: NativePoolStatus[];
  legacy: LegacyInventoryItem[];
  /** Paths an accepted, unfinished cleanup already covers. Set per build, never shared. */
  pending: ReadonlySet<string>;
}

interface HeldPreview {
  preview: WorktreeActionPreview;
  fingerprint: string;
  /**
   * The removal targets Git did not recognize when the operator was shown this preview. Only
   * these may be deleted unverified: a target that was registered then, and loses its
   * registration before its turn, is refused instead of riding on someone else's
   * acknowledgement.
   */
  unverifiable: ReadonlySet<string>;
}

type BuiltPreview = Omit<WorktreeActionPreview, "token" | "expiresAt">;

/**
 * One request's preview, built from what is on disk now, and how to carry it out. `prepare`
 * is the one place that chooses an action family; preview and execute both go through it, so a
 * family is added there and nowhere else.
 */
interface PreparedAction {
  built: BuiltPreview;
  /** Slots Git did not recognize while this was built; only the native family reports any. */
  unregistered: ReadonlySet<string>;
  run(held: HeldPreview, acknowledgements: Set<WorktreeRiskKey>, removed: (target: WorktreeActionAffected) => void): Promise<void>;
}

interface HeldOperation {
  view: WorktreeOperationView;
  held: HeldPreview;
  acknowledgements: Set<WorktreeRiskKey>;
}

interface NativeTarget {
  pool: NativePoolStatus;
  slot: NativeSlotStatus;
}

function compact(value: string | null, max = WORKTREE_INVENTORY_LIMITS.textBytes): string | null {
  if (value === null) return null;
  const normalized = value.trim().replace(/\s+/g, " ");
  return normalized.length <= max ? normalized : `${normalized.slice(0, max - 1)}…`;
}

/**
 * The pool rebuild notice: three or more automatic rebuilds in the last day, counted from the
 * pool's own record of them because the rebuilt slots' rows are gone. Null below the threshold.
 */
export function poolRebuildNotice(pool: Pick<WorktreePoolRow, "recentRebuilds">, now: number): { count: number; since: number } | null {
  const recent = pool.recentRebuilds.filter((rebuild) => rebuild.at > now - REBUILD_HISTORY_MS);
  if (recent.length < REBUILD_NOTICE_THRESHOLD) return null;
  return { count: recent.length, since: Math.min(...recent.map((rebuild) => rebuild.at)) };
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function previewFingerprint(
  preview: Omit<WorktreeActionPreview, "token" | "expiresAt">,
): string {
  // Inventory freshness spans every pool. Execution is bound to the rebuilt target set
  // and its safety facts, so unrelated process churn or reconciliation cannot stale it.
  const { inventoryRevision: _inventoryRevision, ...scoped } = preview;
  return digest({
    ...scoped,
    affected: preview.affected.map(({ diskBytes: _diskBytes, ...target }) => target),
  });
}

function taskIdentity(key: string): { id: string; position: number } | null {
  const split = key.lastIndexOf(":");
  if (split <= 0) return null;
  const position = Number(key.slice(split + 1));
  if (!Number.isSafeInteger(position) || position < 0) return null;
  return { id: key.slice(0, split), position };
}

/**
 * Whether a slot's task, the owner of its active lease or else its last one, no longer exists.
 * The same durable lookup `TaskManager` makes before it rebuilds a deleted task's slot, so the
 * card never says a slot waits for an archive nobody will capture.
 */
function taskOwnerGone(slot: WorktreeSlotRow): boolean {
  const active = slot.activeLeaseId !== null;
  const kind = active ? slot.activeOwnerKind : slot.lastReleasedOwnerKind;
  const key = active ? slot.activeOwnerKey : slot.lastReleasedOwnerKey;
  if (kind !== "task" || !key) return false;
  const parsed = taskIdentity(key);
  return parsed !== null && !getTask(parsed.id);
}

/** Only the pool's own proven path can be orphaned: anything else stays exactly as blocked. */
function provenOrphan(pool: NativePoolStatus, slot: NativeSlotStatus): boolean {
  return pool.identityValid && pool.markerValid && slot.nativePath && slot.orphaned !== null;
}

/**
 * A quarantined orphan whose owner still holds it. A failed Git read can quarantine a slot
 * while its lease is live, and Return is how that owner lets go while the files are kept. A
 * lease no domain owner references is stale, and only Destroy clears it; a `warm` lease ends
 * with its maintenance operation.
 */
function orphanReturnable(pool: NativePoolStatus, slot: NativeSlotStatus): boolean {
  return provenOrphan(pool, slot) && slot.slot.state === "quarantined" &&
    slot.slot.activeLeaseId !== null && slot.slot.activeOwnerKind !== null && slot.slot.activeOwnerKey !== null &&
    slot.slot.activeOwnerKind !== "warm" && slot.ownerReferenced === true;
}

function legacyReturnAwaitingVerification(slot: WorktreeSlotRow): boolean {
  return slot.state === "returning" && pendingReturnCleanup(slot) === "legacy";
}

/** Only a positive domain lookup can detach an orphan from task/check cleanup. */
function staleQuarantineLease(status: NativeSlotStatus): boolean {
  return status.slot.state === "quarantined" && status.slot.activeLeaseId !== null &&
    status.ownerReferenced === false;
}

function ownerView(
  status: NativeSlotStatus,
  task: WorktreeTaskOwner,
): WorktreeOwnerView | null {
  const kind = status.slot.activeOwnerKind;
  const key = status.slot.activeOwnerKey;
  if (!isWorktreeOwnerKind(kind) || !key) return null;
  if (kind === "task") {
    const parsed = taskIdentity(key);
    const row = parsed ? task.get(parsed.id) : null;
    const retainedTask = parsed ? getTask(parsed.id) : null;
    const hibernated = status.hibernatedOwner !== undefined
      ? Boolean(status.hibernatedOwner)
      : Boolean((parsed && hibernatedTaskById(parsed.id)) || hibernatedTaskOwningSlot(status.slot));
    const retention = !hibernated && retainedTask && isRetentionCandidate(retainedTask)
      ? getTaskWorktreeRetention(retainedTask.id)
      : null;
    return {
      kind, key, label: row?.title ?? `Task ${parsed?.id ?? key}`,
      ...(hibernated ? { hibernated: true } : {}),
      ...(retainedTask && retention && retention.cleanupDueAt > 0 && retention.generation === taskResourceGeneration(retainedTask)
        ? { cleanupDueAt: retention.cleanupDueAt } : {}),
    };
  }
  return {
    kind,
    key,
    label: kind === "check"
      ? `Check ${key}`
      : kind === "warm"
        ? "Held for worktree maintenance"
        : `Manual lease ${key.slice(0, 8)}`,
  };
}

/**
 * A warm slot carries its dependency install, so a full `du` is routinely seconds per path -
 * measured at seven on a 1.3 GiB checkout - and it used to sit in front of every preview
 * dialog. The size is context for the operator, not a safety fact (the fingerprint ignores
 * it), so it gets a short budget and reads "size unknown" when the walk cannot finish.
 */
const DISK_MEASURE_BUDGET_MS = 1_500;
/**
 * A bulk selection can name up to `bulkSlots` paths. Walking all of them at once is its own
 * disk storm, so a preview runs at most this many walks at a time and starts none after its
 * budget is spent: the rest read "size unknown" and the dialog opens on time.
 */
const DISK_MEASURE_CONCURRENCY = 4;

async function defaultDiskBytes(path: string): Promise<number | null> {
  try {
    const result = await run("du", ["-sk", path], { timeoutMs: DISK_MEASURE_BUDGET_MS, maxBuffer: 16 * 1024 });
    if (result.code !== 0 || result.outcomeUnknown || result.overflowed) return null;
    const kib = Number(result.stdout.trim().split(/\s+/)[0]);
    return Number.isFinite(kib) && kib >= 0 ? kib * 1024 : null;
  } catch {
    return null;
  }
}

function risk(
  key: WorktreeRiskKey,
  label: string,
  acknowledgeable: boolean,
): WorktreeActionRisk {
  return { key, label, acknowledgeable };
}

function uniqRisks(risks: WorktreeActionRisk[]): WorktreeActionRisk[] {
  const unique = new Map<WorktreeRiskKey, WorktreeActionRisk>();
  for (const entry of risks) {
    const current = unique.get(entry.key);
    unique.set(entry.key, current
      ? { ...current, acknowledgeable: current.acknowledgeable && entry.acknowledgeable }
      : entry);
  }
  return [...unique.values()];
}

/**
 * A slot's dependency state for Settings, from the durable row, the claim running in it right
 * now (if any) and the pool claim's fingerprint at the last fetched default branch. Pure: the
 * inventory never fetches and never runs a claim to answer this.
 *
 * Null when the pool has no claim configured, because then there is nothing to be current or
 * stale against.
 */
export function slotDependencies(input: {
  hasClaim: boolean;
  slot: Pick<WorktreeSlotRow, "depsState" | "depsFingerprint" | "depsFingerprintSha" | "depsClaimedAt" | "depsLastError">;
  running: RunningClaim | null;
  defaultSha: string | null;
  defaultFingerprint: string | null;
}): WorktreeSlotDependenciesView | null {
  if (!input.hasClaim) return null;
  const { slot, running } = input;
  const base = { fingerprintSha: slot.depsFingerprintSha, claimedAt: slot.depsClaimedAt };
  if (running) {
    return {
      ...base,
      state: "installing",
      claimId: running.id,
      startedAt: running.startedAt,
      step: running.step
        ? {
            step: running.step.step,
            stepCount: running.step.stepCount,
            command: renderClaimArgv(running.step.argv),
            startedAt: running.step.startedAt,
          }
        : null,
    };
  }
  // A write-ahead with no claim running, `interrupted`, or a state a later build wrote: the
  // slot's last claim was cut off, and nothing about it can be trusted as current.
  // Startup records a write-ahead as interrupted; the next claim starts cold either way.
  if (depsCutOff(slot.depsState)) return { ...base, state: "interrupted" };
  switch (slot.depsState) {
    case null:
      return { ...base, state: "never" };
    case "current": {
      // Judged only when both sides have a fingerprint and the default commit is known. A claim
      // with no fingerprint paths runs on every lease, so it is never stale; an unknown default
      // is not evidence of staleness.
      if (slot.depsFingerprint === null || input.defaultFingerprint === null || input.defaultSha === null) {
        return { ...base, state: "current", defaultSha: null };
      }
      return slot.depsFingerprint === input.defaultFingerprint
        ? { ...base, state: "current", defaultSha: input.defaultSha }
        : { ...base, state: "stale", defaultSha: input.defaultSha };
    }
    default:
      // Decoded and bounded where the record is written; values were redacted before it was.
      return { ...base, state: "failed", failure: decodeClaimFailure(slot.depsLastError ?? "") };
  }
}

export class WorktreeOperationsService {
  private readonly deps: WorktreeOperationsDeps;
  private readonly tokens = new Map<string, HeldPreview>();
  private legacyVisibleRevision: string | null = null;
  private observing: Promise<Observation> | null = null;
  private nextObservation: Promise<Observation> | null = null;
  private readonly operations = new Map<string, HeldOperation>();
  private queue: Promise<void> = Promise.resolve();

  constructor(
    readonly manager: WorktreeManager,
    deps: Partial<WorktreeOperationsDeps> &
      Pick<WorktreeOperationsDeps, "tasks" | "checks" | "checkRecovery" | "notifyChanged">,
  ) {
    this.deps = {
      legacy: new LegacyTreehouseService(),
      now: Date.now,
      randomId: randomUUID,
      diskBytes: defaultDiskBytes,
      git: new NativeWorktreeGit(),
      occupancy: inspectWorktreeOccupancy,
      diskMeasureBudgetMs: DISK_MEASURE_BUDGET_MS,
      scheduleDiskMeasureDeadline: (delayMs, expire) => {
        const timer = setTimeout(expire, delayMs);
        return () => clearTimeout(timer);
      },
      maxOperations: WORKTREE_INVENTORY_LIMITS.operations,
      claimVariablePresence,
      trimIdleSelection: null,
      leftovers: null,
      ...deps,
    };
  }

  config(): WorktreesConfig {
    return getWorktreesConfig();
  }

  async setConfig(patch: WorktreesConfigPatch): Promise<WorktreesConfig> {
    return withWorktreeCleanupLock(() => this.applyConfig(patch));
  }

  /** The settings tool edits scalar limits in the same turn as authorization. */
  setLimits(patch: WorktreesConfigPatch): WorktreesConfig {
    for (const override of Object.values(patch.repositories ?? {})) {
      if (!override || override.setupArgv !== undefined || override.preservePaths !== undefined || override.claim !== undefined) {
        throw new Error("Repository setup, preservation, and claim settings require a serialized save.");
      }
    }
    return this.applyConfig(patch);
  }

  private applyConfig(patch: WorktreesConfigPatch): WorktreesConfig {
    const config = setWorktreesConfig(patch);
    this.tokens.clear();
    this.deps.notifyChanged();
    return config;
  }

  async inventory(): Promise<WorktreeInventory> {
    const { inventory } = await this.sharedObservation();
    return { ...inventory, operations: this.operationViews() };
  }

  /** Leftover checkouts, or null while the preview is off or nothing supplies them. */
  async leftoverInventory(): Promise<WorktreeLeftoversView | null> {
    if (!this.deps.leftovers || !featureEnabled(LEFTOVER_CHECKOUTS_FLAG_ID)) return null;
    return this.deps.leftovers.inventory();
  }

  /** Leftover checkouts owner, exposed for direct Inbox cleanup without duplicating guards. */
  get leftovers(): WorktreeLeftovers | null {
    return this.deps.leftovers;
  }

  async cleanupOccupied(issue: RecoveryIssue) {
    return !!await worktreeOccupancyBlocker(this.deps.occupancy, [issue.path]) ||
      !!this.deps.retryUseBlocker?.(issue);
  }

  cleanupPending(path: string): boolean {
    return worktreePathsOverlap([path], [...this.pendingPaths(null)]);
  }

  async withArchiveRecovery(taskId: string, path: string, publish: () => Promise<boolean>) {
    return this.deps.tasks.withArchiveRecovery?.(taskId, path, publish) ?? false;
  }

  get cleanupTaskCheckout() {
    return this.deps.tasks.cleanupTaskCheckout;
  }

  /** The Inbox card's Delete, through whichever owner holds the case. */
  discardCase(issue: RecoveryIssue, requestId: string, holding: CaseDiscardDeps["holding"], reviewed: () => boolean) {
    return discardCase(issue, requestId, reviewed, {
      manager: this.manager, leftovers: this.deps.leftovers, holding, occupancy: this.deps.occupancy,
      discardTaskCheckout: this.deps.tasks.discardTaskCheckout, useBlocker: this.deps.tasks.leftoverUseBlocker,
    });
  }

  async repairRecord(issue: RecoveryIssue, commit: boolean, current: () => boolean) {
    const id = parseCleanupIssueId(issue.recovery.sourceId);
    const slot = id && id.targetKind === "pool-slot" && this.manager.store.slot(id.key);
    if (!slot || slot.path !== issue.path || !issue.repoRoot || !issue.recovery.repository ||
        !this.deps.tasks.repairMissingSlot) return false;
    return this.deps.tasks.repairMissingSlot(slot, issue.repoRoot, issue.recovery.repository, commit, current);
  }

  /** Fingerprint the selected owner's safety inputs without including volatile
   * size estimates or widening the operation to sibling checkouts. */
  cleanupRevision(issue: RecoveryIssue): string {
    const task = issue.ownership.kind === "task" ? getTask(issue.ownership.taskId) : null;
    const slotId = parseCleanupIssueId(issue.recovery.sourceId);
    const slot = slotId?.targetKind === "pool-slot" ? this.manager.store.slot(slotId.key)
      : this.manager.store.slots().find(row => row.path === issue.path);
    const pool = issue.recovery.recoveryAction === "repair" && slot && this.manager.store.poolForSlot(slot.id);
    return digest([
      pool && [pool.id, pool.mainCheckoutRoot, pool.gitCommonDirectory, absentSlotIdentity(pool.poolPath, pool.id, issue.path)],
      issue.recovery.recoveryAction && task && [taskWorkEpisodeForTask(task.id)?.episodeId,
        new ArchiveCaptureStore().forTask(task.id).map(job => [job.archiveId, job.status, job.sourceUnavailable])],
      this.config(), issue.recovery, issue.repoRoot, issue.path, issue.branch, issue.risks,
      issue.blockingFilesTotal, issue.unpushedCommitsTotal, issue.blockingFiles, issue.unpushedCommits,
      task && [task.status, taskResourceGeneration(task)],
      slot && [slot.id, slot.version, slot.activeLeaseId, slot.activeOwnerKey],
    ]);
  }

  /** Run `work` on the cleanup queue: after every cleanup accepted before it, before any after. */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  /**
   * Directly return or destroy one native pool slot for the Attention Inbox, reusing this
   * service's pool-slot ownership, occupancy, and release/destroy paths without requiring an
   * interactive Settings preview token round-trip. Callers serialize via `exclusive(...)`.
   */
  async resetOrDestroySlotForInbox(slotId: string): Promise<
    | { ok: true; reclaimedTaskId?: string }
    | { ok: false; code: InboxWorktreeCleanupFailureCode; error: string }
  > {
    const slot = this.manager.store.slot(slotId);
    if (!slot) return { ok: false, code: "not-found", error: "pool slot no longer exists" };
    if (slot.activeOwnerKind === "warm") {
      return { ok: false, code: "occupied", error: "worktree maintenance holds this slot and returns it when it ends" };
    }
    const ownerTaskId = slotOwnerTaskId(slot);
    const ownerTask = ownerTaskId ? getTask(ownerTaskId) : null;
    const hibernated = hibernatedTaskOwningSlot(slot);
    if (hibernated) {
      return {
        ok: false,
        code: "active-task",
        error: hibernatedWorktreeRefusal(hibernated),
      };
    }
    if (ownerTask && !isInboxCleanableTaskStatus(ownerTask.status)) {
      return {
        ok: false,
        code: "active-task",
        error: `slot is owned by non-terminal task "${ownerTask.title}" (${ownerTask.status})`,
      };
    }
    // Reclaiming a task-owned slot tears down every checkout that task owns (including any
    // secondary Git checkouts), so reserve and verify occupancy across all of them together.
    const guardPaths = [...new Set([
      slot.path,
      ...(ownerTask
        ? taskRepoRefs(ownerTask).map((ref) => ref.worktreePath).filter((path): path is string => Boolean(path))
        : []),
    ])];
    using reservation = reserveWorktreeCleanup(guardPaths);
    if (!reservation) {
      return { ok: false, code: "occupied", error: "a launch, resume, dispatch, or cleanup has reserved this slot" };
    }
    const occupancy = await worktreeOccupancyBlocker(this.deps.occupancy, guardPaths);
    if (occupancy) return { ok: false, code: "occupied", error: occupancy };

    let reclaimedTaskId: string | undefined;
    const outcome = await this.manager.runChangeBatch(async (): Promise<
      | { ok: true; reclaimedTaskId?: string }
      | { ok: false; code: InboxWorktreeCleanupFailureCode; error: string }
    > => {
      const current = this.manager.store.slot(slotId);
      if (!current) return { ok: true };
      const hibernatedNow = hibernatedTaskOwningSlot(current);
      if (hibernatedNow) {
        return {
          ok: false,
          code: "active-task",
          error: hibernatedWorktreeRefusal(hibernatedNow),
        };
      }
      if (current.activeLeaseId !== null && current.activeOwnerKind && current.activeOwnerKey) {
        if (current.activeOwnerKind === "task") {
          const liveOwnerId = slotOwnerTaskId(current);
          const liveTask = liveOwnerId ? getTask(liveOwnerId) : null;
          if (liveTask) {
            if (!isInboxCleanableTaskStatus(liveTask.status)) {
              return {
                ok: false,
                code: "active-task",
                error: `slot is owned by non-terminal task "${liveTask.title}" (${liveTask.status})`,
              };
            }
            const livePaths = taskRepoRefs(liveTask)
              .map((ref) => ref.worktreePath)
              .filter((path): path is string => Boolean(path));
            const extraPaths = livePaths.filter((path) => !guardPaths.includes(path));
            let extraReservation: Disposable | null = null;
            if (extraPaths.length > 0) {
              extraReservation = reserveWorktreeCleanup(extraPaths);
              if (!extraReservation) {
                return {
                  ok: false,
                  code: "occupied",
                  error: "a launch, resume, dispatch, or cleanup has reserved a task checkout",
                };
              }
            }
            try {
              const taskOccupancy = await worktreeOccupancyBlocker(this.deps.occupancy, livePaths);
              if (taskOccupancy) return { ok: false, code: "occupied", error: taskOccupancy };
              const reclaimed = await this.deps.tasks.reclaim(liveTask.id);
              if (!reclaimed.ok) {
                const err = reclaimed.error ?? "task cleanup was refused";
                return { ok: false, code: classifyInboxCleanupFailure(err), error: err };
              }
              reclaimedTaskId = liveTask.id;
            } finally {
              extraReservation?.[Symbol.dispose]();
            }
          } else if (current.state === "leased" || current.state === "returning") {
            const released = await this.releaseLeaseForInbox(slotId, current.path, "task", current.activeOwnerKey);
            if (released !== "continue") return released;
          }
        } else if (current.activeOwnerKind === "check") {
          const recovered = await this.deps.checks.recoverForOperator(current.activeOwnerKey, this.deps.checkRecovery);
          if (recovered.outcome !== "returned" && recovered.outcome !== "lost") {
            return { ok: false, code: classifyInboxCleanupFailure(recovered.reason), error: recovered.reason };
          }
        } else if (current.activeOwnerKind === "manual") {
          const released = await this.releaseLeaseForInbox(slotId, current.path, "manual", current.activeOwnerKey);
          if (released !== "continue") return released;
        } else {
          return { ok: false, code: "occupied", error: "worktree maintenance holds this slot and returns it when it ends" };
        }
      }

      const afterRelease = this.manager.store.slot(slotId);
      if (!afterRelease || afterRelease.state === "available") {
        return reclaimedTaskId ? { ok: true, reclaimedTaskId } : { ok: true };
      }
      if (afterRelease.state !== "quarantined") {
        return { ok: false, code: "git-error", error: `slot is ${afterRelease.state}, not removable` };
      }
      const freshOccupancy = await worktreeOccupancyBlocker(this.deps.occupancy, [afterRelease.path]);
      if (freshOccupancy) return { ok: false, code: "occupied", error: freshOccupancy };
      const removed = await this.manager.removeSlot({
        slotId: afterRelease.id,
        expectedVersion: afterRelease.version,
        allowStaleLease: true,
        allowDirty: "including-preserved",
        allowUnmerged: true,
        allowUnverifiable: true,
        skipMergeProof: true,
      });
      if (removed.outcome === "removed" || removed.outcome === "alreadyRemoved") {
        return reclaimedTaskId ? { ok: true, reclaimedTaskId } : { ok: true };
      }
      return { ok: false, code: classifyInboxCleanupFailure(removed.reason), error: removed.reason };
    }, true, this.deps.notifyChanged);
    return outcome;
  }

  /**
   * Release an active deleted-task or manual lease on a slot; returns `{ ok: true }` when the
   * slot returned cleanly to available, a failure result when blocked, or `"continue"` when the
   * slot remains quarantined and should fall through to `removeSlot`.
   */
  private async releaseLeaseForInbox(
    slotId: string,
    path: string,
    ownerKind: "task" | "manual",
    ownerKey: string,
  ): Promise<
    | "continue"
    | { ok: true }
    | { ok: false; code: InboxWorktreeCleanupFailureCode; error: string }
  > {
    const found = this.manager.lookupLease({ path, owner: { kind: ownerKind, key: ownerKey } });
    if (found.state !== "active") return "continue";
    const released = await this.manager.release(found.lease, {
      ownerAuthorized: true,
      requireClean: false,
    });
    if (released.outcome === "released" || released.outcome === "alreadyReleased") {
      const after = this.manager.store.slot(slotId);
      return !after || after.state === "available" ? { ok: true } : "continue";
    }
    const code = classifyInboxCleanupFailure(released.reason);
    if (code === "occupied") return { ok: false, code, error: released.reason };
    // If release failed and left/moved the slot into quarantine, fall through to destroy.
    const after = this.manager.store.slot(slotId);
    return after && after.state === "quarantined" ? "continue" : { ok: false, code, error: released.reason };
  }

  /** The same view for automatic worktree cleanup, which its own preview flag gates. */
  async leftoverInventoryForSweep(): Promise<WorktreeLeftoversView | null> {
    return this.deps.leftovers ? this.deps.leftovers.inventory() : null;
  }

  /**
   * One automatic leftover removal, on the SAME ordered queue as every operator cleanup, so the
   * two never race through one folder. It builds the ordinary preview from current state (every
   * owner, process, Git and content check a person's preview runs), and a preview with any
   * blocker, or with local files no commit holds, is skipped with its reason, never forced.
   * `disposal` moves what is taken to the holding area instead of deleting it. Without a
   * disposal it only reports what it would do (Dry run).
   */
  /** `beforeRemove` is asked right before each removal that bypasses the holding area. */
  automaticLeftover(
    request: LeftoverRequest, disposal: LeftoverDisposal | null, beforeRemove?: () => string | null,
  ): Promise<AutomaticLeftoverOutcome> {
    const run = async (): Promise<AutomaticLeftoverOutcome> => {
      const leftovers = this.deps.leftovers;
      if (!leftovers) return { kind: "skipped", reasons: ["leftover checkouts are not available"], targets: [] };
      const part = await leftovers.preview(request, this.pendingPaths(null));
      const targets = part.affected.map(({ id, path }) => ({ id, path }));
      if (cleanupOwned(targets.map(target => target.path))) {
        return { kind: "skipped", reasons: ["Inbox cleanup is pending"], targets: [], inconclusive: true };
      }
      if (part.blockers.length > 0) {
        // The sweep plans only folders its listing called removable. One that no longer is has
        // changed since, as when a Delete failed part way through it, so this proved nothing.
        const inconclusive = part.plan.some((planned) => !planned.entry.view.removable) ||
          part.risks.some((risk) => risk.key === "unknown-occupancy");
        return { kind: "skipped", reasons: part.blockers, targets: [], ...(inconclusive ? { inconclusive } : {}) };
      }
      // Files no commit holds are uncommitted work. An operator's removal archives them after an
      // acknowledgement; an automatic one never decides that for them, so it leaves the folder.
      if (part.risks.some((risk) => risk.key === "local-files")) {
        return {
          kind: "skipped", targets: [], needsOperator: true,
          reasons: ["it holds files no commit holds; review it in Settings > Worktrees > Leftover checkouts"],
        };
      }
      if (!disposal) return { kind: "would-act", targets };
      const removed: Array<{ id: string; path: string }> = [];
      try {
        await leftovers.execute(request, part.affected, part.plan, (target) => removed.push({ id: target.id, path: target.path }),
          disposal, beforeRemove);
      } catch (error) {
        return { kind: "skipped", reasons: [error instanceof Error ? error.message : String(error)], targets: removed };
      } finally {
        // Only a move is news. A refusal that put everything back changed nothing on disk.
        if (removed.length > 0) this.deps.notifyChanged();
      }
      return { kind: "acted", targets: removed };
    };
    const result = this.queue.then(run);
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  /**
   * Inventory reads share observations. Every open window refreshes on the same
   * invalidation, and each full observation is Git and process work across every pool;
   * running one per caller is how the pane slowed itself down.
   *
   * A caller never joins an observation that was already running when it asked - that one
   * may predate the change it is refreshing for. It waits for the next one instead, and every
   * caller arriving meanwhile shares that same next one: at most one running and one queued.
   * Previews and execute's safety rebuild bypass this and always observe fresh.
   */
  private sharedObservation(): Promise<Observation> {
    if (!this.observing) return this.startObservation();
    this.nextObservation ??= this.observing.then(() => {}, () => {}).then(() => {
      this.nextObservation = null;
      return this.startObservation();
    });
    return this.nextObservation;
  }

  private startObservation(): Promise<Observation> {
    const running: Promise<Observation> = this.observe().finally(() => {
      if (this.observing === running) this.observing = null;
    });
    this.observing = running;
    return running;
  }

  private async observe(): Promise<Observation> {
    let native: NativePoolStatus[];
    try {
      native = await this.manager.status();
    } catch (error) {
      throw new WorktreeOperationError(503, `native worktree inventory unavailable: ${compact(String(error))}`, "unavailable");
    }
    let legacyCapability: Awaited<ReturnType<LegacyTreehouseService["capabilities"]>>;
    let legacy: LegacyInventoryItem[];
    try {
      [legacyCapability, legacy] = await Promise.all([
        this.deps.legacy.capabilities(),
        this.deps.legacy.inventory(),
      ]);
    } catch (error) {
      throw new WorktreeOperationError(503, `legacy worktree inventory unavailable: ${compact(String(error))}`, "unavailable");
    }
    const shown = native.slice(0, WORKTREE_INVENTORY_LIMITS.repositories);
    // One presence read for every pool together, so a login-shell probe is asked at most once.
    const claimNames = [...new Set(shown.flatMap((pool) => claimVariableNames(pool.policy.claim)))].sort();
    let presence = new Map<string, WorktreeClaimVariableView>();
    if (claimNames.length > 0) {
      try {
        presence = new Map((await this.deps.claimVariablePresence(claimNames)).map((entry) => [entry.name, entry]));
      } catch {
        presence = new Map();
      }
    }
    const running = new Map(this.manager.claims.list().map((claim) => [claim.slotId, claim]));
    // A slot the rebuild would refuse for a mounted volume needs its operator, not a promise:
    // a maintenance rebuild, or a task slot's once its archive is captured, which refuses too.
    const mountBlocked = await this.manager.rebuildsBlockedByMounts(shown
        .flatMap((pool) => pool.slots.slice(0, WORKTREE_INVENTORY_LIMITS.slotsPerRepository))
        .filter((entry) => entry.slot.state === "quarantined" && rebuildOutlook(entry.slot, taskOwnerGone(entry.slot), entry.dirty === true) !== "operator")
        .map((entry) => entry.slot.path));
    const repositories: WorktreeRepositoryView[] = [];
    for (const pool of shown) {
      const slots = pool.slots
        .slice(0, WORKTREE_INVENTORY_LIMITS.slotsPerRepository)
        .map((entry) => {
          const owner = ownerView(entry, this.deps.tasks);
          const processes = entry.occupancy.status === "known"
            ? { state: "known" as const, count: entry.occupancy.occupants.length, reason: describeWorktreeOccupants(entry.occupancy.occupants) }
            : { state: "unknown" as const, count: null, reason: compact(entry.occupancy.reason) };
          const exact = pool.identityValid && pool.markerValid && entry.nativePath &&
            entry.registered === true && entry.repositoryMatches === true;
          // Git cannot speak for an orphaned slot, so `exact` never holds for one. Destroy is
          // the one way out, and the preview names exactly what it cannot verify.
          const orphaned = provenOrphan(pool, entry);
          const hibernated = Boolean(entry.hibernatedOwner ?? hibernatedTaskOwningSlot(entry.slot));
          const preparedLayer = entry.slot.preparedLayer;
          const actions: Array<"return" | "destroy" | "recover" | "rebuildLayer"> = [];
          // A `warm` lease belongs to a maintenance operation, which returns it the moment it
          // ends. A hibernated task's worktree is kept for Resume and never offered for cleanup.
          if (!hibernated) {
            if (entry.slot.state === "leased") {
              if (entry.slot.activeOwnerKind !== "warm") actions.push("return", "destroy");
            }
            else if (exact && legacyReturnAwaitingVerification(entry.slot) && owner && owner.kind !== "warm") {
              actions.push("return");
            }
            else if ((entry.slot.state === "available" || entry.slot.state === "quarantined") && (exact || orphaned)) {
              if (orphanReturnable(pool, entry)) actions.push("return");
              actions.push("destroy");
            }
            // Recovery re-proves the slot through Git, which an orphaned slot can never pass.
            if (entry.slot.state === "quarantined" && !orphaned && entry.slot.activeLeaseId === null &&
              entry.slot.activeOwnerKind === null && entry.slot.activeOwnerKey === null) actions.push("recover");
            if (preparedLayer?.length && entry.slot.state === "available" && entry.slot.activeLeaseId === null && exact) {
              actions.push("rebuildLayer");
            }
          }
          return {
            id: entry.slot.id,
            poolId: pool.pool.id,
            provider: "mission" as const,
            ordinal: entry.slot.ordinal,
            state: entry.slot.state,
            version: entry.slot.version,
            path: entry.slot.path,
            owner,
            leaseAgeMs: entry.slot.leasedAt === null ? null : Math.max(0, this.deps.now() - entry.slot.leasedAt),
            head: entry.observedHead,
            defaultRelation: entry.mergedIntoDefault === null
              ? "unknown" as const
              : entry.mergedIntoDefault
                ? "merged" as const
                : "unmerged" as const,
            dirty: entry.dirty,
            processes,
            // Recursive size walks are intentionally absent from inventory. Large warm
            // dependency caches made one settings read launch a `du` over every slot,
            // saturating disk and holding the page for seconds. A destructive preview
            // measures only the fixed paths it is about to show.
            diskBytes: null,
            quarantineReason: compact(entry.slot.quarantineReason),
            quarantinedAt: entry.slot.quarantinedAt,
            quarantineRecoverable: entry.slot.state === "quarantined"
              ? !orphaned && quarantineAutoRecoverable(entry.slot)
              : null,
            diagnostic: compact(entry.slot.lastError),
            orphaned,
            actions,
            ...(preparedLayer && { preparedLayer }),
            // A deleted task has no archive left to wait for: its slot is rebuilt, never held.
            ...(entry.slot.state === "quarantined" && entry.slot.heldReason !== null && !taskOwnerGone(entry.slot) &&
              { heldReason: compact(entry.slot.heldReason) ?? entry.slot.heldReason }),
            ...(entry.slot.state === "quarantined" && {
              rebuildOutlook: mountBlocked.has(entry.slot.path) ? "operator" as const : rebuildOutlook(entry.slot, taskOwnerGone(entry.slot), entry.dirty === true),
            }),
            dependencies: slotDependencies({
              hasClaim: Boolean(pool.policy.claim),
              slot: entry.slot,
              running: running.get(entry.slot.id) ?? null,
              defaultSha: pool.observedDefaultSha,
              defaultFingerprint: pool.defaultFingerprint,
            }),
          };
        });
      const counts = {
        total: pool.slots.length,
        leased: pool.slots.filter((entry) => entry.slot.state === "leased").length,
        available: pool.slots.filter((entry) => entry.slot.state === "available").length,
        quarantined: pool.slots.filter((entry) => entry.slot.state === "quarantined").length,
        overCapacity: Math.max(0,
          pool.slots.filter((entry) => countsTowardCapacity(entry.slot)).length - pool.policy.maxSlots),
      };
      const rebuildNotice = poolRebuildNotice(pool.pool, this.deps.now());
      repositories.push({
        id: pool.pool.id,
        name: basename(pool.pool.mainCheckoutRoot),
        root: pool.pool.mainCheckoutRoot,
        commonDirectory: pool.pool.gitCommonDirectory,
        poolPath: pool.pool.poolPath,
        policy: {
          enabled: pool.policy.enabled,
          maxSlots: pool.policy.maxSlots,
          ...(pool.policy.preservePaths && { preservePaths: [...pool.policy.preservePaths] }),
          setupArgv: pool.policy.setupArgv ? [...pool.policy.setupArgv] : null,
          claim: pool.policy.claim ?? null,
        },
        claimVariables: claimVariableNames(pool.policy.claim).map((name) =>
          presence.get(name) ?? { name, present: false, source: null }),
        counts,
        diskBytes: null,
        lastReconciledAt: pool.pool.lastReconciledAt,
        reconciliationError: compact(pool.pool.reconciliationError),
        ...(rebuildNotice && { rebuildNotice }),
        status: !pool.identityValid || !pool.markerValid
          ? "unavailable"
          : counts.quarantined > 0 || counts.overCapacity > 0
            ? "attention"
            : "ready",
        slots,
      });
    }
    const legacyItems = legacy.slice(0, WORKTREE_INVENTORY_LIMITS.legacyItems).map((item) => {
      const owner = item.owners[0] ?? null;
      const hibernated = hibernatedTaskOwningAny({
        taskId: owner?.kind === "task" ? owner.id : null,
        leaseId: item.leaseId,
        paths: [item.path],
      }) !== null;
      return {
        id: digest({ path: item.path, leaseId: item.leaseId, owner }).slice(0, 24),
        classification: item.classification,
        repoRoot: item.repoRoot,
        path: item.path,
        owner,
        leaseId: item.leaseId,
        holder: item.holder,
        acquiredAt: item.acquiredAt,
        processes: item.occupancy.status === "known"
          ? { state: "known" as const, count: item.occupancy.occupants.length, reason: null }
          : { state: "unknown" as const, count: null, reason: compact(item.occupancy.reason) },
        dirty: item.dirty,
        canReturn: !hibernated && item.canConditionalReturn && owner !== null,
        diagnostic: compact(item.diagnostic),
      };
    });
    const totals: Record<LegacyWorktreeClassification, number> = {
      ownedExact: 0,
      identityUnverifiable: 0,
      foreign: 0,
      unreadable: 0,
    };
    for (const item of legacy) totals[item.classification] += 1;
    const config = this.config();
    const revisionFacts = {
      config,
      repositories: repositories.map((repo) => ({
        ...repo,
        diskBytes: null,
        slots: repo.slots.map((slot) => ({ ...slot, diskBytes: null, leaseAgeMs: null })),
      })),
      legacy: { capability: legacyCapability, totals, items: legacyItems },
    };
    const inventory: WorktreeInventory = {
      config,
      repositories,
      operations: [],
      observedAt: this.deps.now(),
      revision: digest(revisionFacts),
      legacy: {
        capability: {
          kind: legacyCapability.kind,
          version: "version" in legacyCapability ? legacyCapability.version : null,
          diagnostic: legacyCapability.kind === "conditional-json" ? null : compact(legacyCapability.diagnostic),
        },
        totals,
        items: legacyItems,
      },
    };
    const legacyVisibleRevision = digest(inventory.legacy);
    if (this.legacyVisibleRevision !== null && this.legacyVisibleRevision !== legacyVisibleRevision) {
      this.deps.notifyChanged();
    }
    this.legacyVisibleRevision = legacyVisibleRevision;
    return { inventory, native, legacy, pending: new Set() };
  }

  async preview(request: WorktreeActionRequest): Promise<WorktreeActionPreview> {
    this.pruneTokens();
    const { built, unregistered } = await this.prepare(request, null);
    // Sizes are measured only here, for every action family, for the fixed paths this dialog
    // shows, within one bounded budget. Execute's safety rebuild never walks the disk: the
    // fingerprint excludes size.
    const sizes = await this.measureSizes(built.affected.map((target) => target.path));
    built.affected = built.affected.map((target, index) => ({ ...target, diskBytes: sizes[index] ?? null }));
    return this.hold(built, unregistered);
  }

  /**
   * Build `request`'s preview from current state and pair it with the family's executor.
   * `excludeOperation` is the queued operation whose own recheck this is.
   */
  private async prepare(request: WorktreeActionRequest, excludeOperation: string | null): Promise<PreparedAction> {
    if (isLeftoverRequest(request)) {
      const { built, plan } = await this.buildLeftoverPreview(request, excludeOperation);
      return {
        built,
        unregistered: new Set(),
        run: (_held, _acknowledgements, removed) => this.executeLeftovers(request, built.affected, plan, removed),
      };
    }
    const observed = await this.observe();
    const built = await this.buildPreview(request, observed, excludeOperation);
    const unregistered = new Set(this.nativeTargets(observed)
      .filter((target) => this.orphanedTarget(target) && target.slot.orphaned === "unregistered")
      .map((target) => target.slot.slot.id));
    return {
      built,
      unregistered,
      run: (held, acknowledgements, removed) => this.dispatch(held.preview, acknowledgements, held.unverifiable, removed),
    };
  }

  /** Mint a token for, and keep, one built and measured preview. */
  private async hold(built: BuiltPreview, unregistered: ReadonlySet<string>): Promise<WorktreeActionPreview> {
    const token = this.deps.randomId();
    const preview = { ...built, token, expiresAt: this.deps.now() + TOKEN_TTL_MS };
    const fingerprint = previewFingerprint(built);
    const unverifiable = new Set(this.removalTargets(preview)
      .map((target) => target.id)
      .filter((id) => unregistered.has(id)));
    this.tokens.set(token, { preview, fingerprint, unverifiable });
    while (this.tokens.size > WORKTREE_INVENTORY_LIMITS.previewTokens) {
      this.tokens.delete(this.tokens.keys().next().value!);
    }
    return preview;
  }

  /**
   * A leftover preview never needs the native observation: its targets are named by no slot,
   * task or check. The plan it returns stays on the daemon; only the preview leaves it.
   */
  private async buildLeftoverPreview(
    request: LeftoverRequest,
    excludeOperation: string | null,
  ): Promise<{ built: BuiltPreview; plan: LeftoverPlannedEntry[] }> {
    const leftovers = this.deps.leftovers;
    if (!leftovers || !featureEnabled(LEFTOVER_CHECKOUTS_FLAG_ID)) {
      throw new WorktreeOperationError(404, "leftover checkout cleanup is not enabled", "not-found");
    }
    const part = await leftovers.preview(request, this.pendingPaths(excludeOperation));
    const built = this.finish(request, "leftovers", part.affected, part.risks, part.blockers, part.consequences);
    return { built, plan: part.plan };
  }

  private async executeLeftovers(
    request: LeftoverRequest,
    affected: readonly WorktreeActionAffected[],
    plan: readonly LeftoverPlannedEntry[],
    removed: (target: WorktreeActionAffected) => void,
  ): Promise<void> {
    try {
      await this.deps.leftovers!.execute(request, affected, plan, removed);
    } catch (error) {
      if (error instanceof LeftoverRefusal) throw new WorktreeOperationError(409, error.message, "changed");
      throw error;
    }
  }

  /**
   * At most `DISK_MEASURE_CONCURRENCY` walks in flight, and one wall-clock budget for the
   * whole set. When it expires the preview stops waiting and starts nothing new; each walk
   * still in flight is bounded by its own `du` timeout. Anything unmeasured is null.
   */
  private async measureSizes(paths: readonly string[]): Promise<Array<number | null>> {
    const sizes: Array<number | null> = paths.map(() => null);
    if (paths.length === 0) return sizes;
    let expired = false;
    let cancelDeadline = (): void => {};
    const deadline = new Promise<"expired">((resolve) => {
      cancelDeadline = this.deps.scheduleDiskMeasureDeadline(this.deps.diskMeasureBudgetMs, () => {
        expired = true;
        resolve("expired");
      });
    });
    let next = 0;
    const worker = async (): Promise<void> => {
      while (!expired && next < paths.length) {
        const index = next;
        next += 1;
        const measured = await Promise.race([
          this.deps.diskBytes(paths[index]!).catch(() => null),
          deadline,
        ]);
        if (measured === "expired") return;
        sizes[index] = measured;
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(DISK_MEASURE_CONCURRENCY, paths.length) }, worker));
    } finally {
      cancelDeadline();
    }
    return sizes;
  }

  private taskOwner(task: WorktreeTaskView, position: number): WorktreeOwnerView {
    return { kind: "task", key: taskOwnerKey(task.id, position), label: task.title };
  }

  private nativeTargets(observed: Observation): NativeTarget[] {
    return observed.native.flatMap((pool) => pool.slots.map((slot) => ({ pool, slot })));
  }

  /**
   * TaskManager reclaims the primary and every attached repository as one domain operation.
   * Mirror that exact scope in the preview so no secondary resource can ride behind the
   * selected path without appearing in the token fingerprint and risk set.
   */
  private async expandTaskResources(
    task: WorktreeTaskView,
    observed: Observation,
    affected: WorktreeActionAffected[],
    risks: WorktreeActionRisk[],
    blockers: string[],
    consequences: string[],
  ): Promise<NativeTarget[]> {
    const native: NativeTarget[] = [];
    const allNative = this.nativeTargets(observed);
    const gitResources = task.resources.filter((resource) =>
      resource.provider === "git" || resource.provider === null);
    let gitOccupancy = new Map<string, WorktreeOccupancy>();
    if (gitResources.length > 0) {
      try {
        gitOccupancy = await this.deps.occupancy(gitResources.map((resource) => resource.path));
      } catch (error) {
        const reason = `task worktree occupancy inspection failed: ${compact(String(error))}`;
        gitOccupancy = new Map(gitResources.map((resource) => [
          resource.path,
          { status: "unknown" as const, reason },
        ]));
      }
    }

    for (const resource of task.resources) {
      const owner = this.taskOwner(task, resource.position);
      if (resource.provider === "mission") {
        const matches = allNative.filter(({ slot }) =>
          slot.slot.path === resource.path &&
          slot.slot.activeOwnerKind === "task" &&
          slot.slot.activeOwnerKey === owner.key &&
          slot.slot.activeLeaseId === resource.leaseId);
        if (matches.length === 1) {
          native.push(matches[0]!);
        } else {
          affected.push({
            provider: "mission",
            id: digest({ task: task.id, position: resource.position, path: resource.path }).slice(0, 24),
            path: resource.path,
            owner,
            version: null,
            safetyRevision: digest(resource),
            diskBytes: null,
          });
          blockers.push(
            matches.length === 0
              ? `Task ${task.id} repository ${resource.position} no longer maps to its exact native lease.`
              : `Task ${task.id} repository ${resource.position} maps to more than one native lease.`,
          );
        }
        continue;
      }

      if (resource.provider === "treehouse") {
        const matches = observed.legacy.filter((item) =>
          item.path === resource.path && item.leaseId === resource.leaseId &&
          item.owners.some((candidate) => candidate.kind === "task" &&
            candidate.id === task.id && candidate.position === resource.position));
        const item = matches.length === 1 ? matches[0]! : null;
        affected.push({
          provider: "treehouse",
          id: digest({ task: task.id, position: resource.position, path: resource.path }).slice(0, 24),
          path: resource.path,
          owner,
          version: null,
          safetyRevision: digest({ resource, item }),
          diskBytes: null,
        });
        if (!item) {
          blockers.push(
            matches.length === 0
              ? `Task ${task.id} repository ${resource.position} no longer maps to its exact legacy lease.`
              : `Task ${task.id} repository ${resource.position} maps to more than one legacy lease.`,
          );
          continue;
        }
        if (item.classification !== "ownedExact") {
          risks.push(risk("legacy-unverifiable", "Legacy identity is not exact", false));
          blockers.push(item.diagnostic ?? "Legacy identity is not exact.");
        }
        if (item.occupancy.status === "unknown") {
          risks.push(risk("unknown-occupancy", "Process occupancy is unknown", false));
          blockers.push(item.occupancy.reason);
        } else if (item.occupancy.occupants.length > 0) {
          risks.push(risk("occupied", `${item.occupancy.occupants.length} process(es) occupy a legacy task path`, false));
          blockers.push("Legacy task worktrees must be process-free before cleanup.");
        }
        if (item.dirty === true) {
          risks.push(risk("dirty", "A legacy task worktree is dirty", false));
          blockers.push("Legacy task worktrees must be clean before cleanup.");
        } else if (item.dirty === null) {
          blockers.push("Legacy task worktree cleanliness is unknown.");
        }
        continue;
      }

      const occupancy = gitOccupancy.get(resource.path) ?? {
        status: "unknown" as const,
        reason: "task worktree occupancy was not inspected",
      };
      const inspected = await this.deps.git.inspect(resource.path).catch(() => null);
      const identity = worktreeRepositoryIdentity(resource.repoRoot);
      let mergedIntoDefault: boolean | null = null;
      if (!identity || !inspected?.ok || inspected.value.path !== resource.path ||
        inspected.value.commonDirectory !== identity.gitCommonDirectory) {
        blockers.push(`Disposable Git worktree identity is not exact for task repository ${resource.position}.`);
      } else {
        if (inspected.value.dirty) {
          risks.push(risk("dirty", "Dirty or untracked task work will be discarded", true));
        }
        const defaultSha = await this.deps.git.observedDefaultSha(identity);
        if (!defaultSha.ok) {
          blockers.push(`Default-branch relationship is unknown for task repository ${resource.position}.`);
        } else {
          const merged = await this.deps.git.mergedInto(resource.path, defaultSha.value);
          if (!merged.ok) {
            blockers.push(`Default-branch relationship is unknown for task repository ${resource.position}.`);
          } else if (!merged.value) {
            mergedIntoDefault = false;
            risks.push(risk("unlanded", "Task work is not merged into the observed default branch", true));
          } else {
            mergedIntoDefault = true;
          }
        }
      }
      affected.push({
        provider: "git",
        id: digest({ task: task.id, position: resource.position, path: resource.path }).slice(0, 24),
        path: resource.path,
        owner,
        version: null,
        safetyRevision: digest({ resource, inspected, mergedIntoDefault, occupancy }),
        diskBytes: null,
      });
      if (occupancy.status === "unknown") {
        risks.push(risk("unknown-occupancy", "Process occupancy is unknown", false));
        blockers.push(occupancy.reason);
      } else if (occupancy.occupants.length > 0) {
        // TaskManager stops the task's owned agent before provider cleanup. Recording and
        // rendering the count binds it into the preview that execute rebuilds immediately
        // before entering that domain cleanup.
        risks.push(risk("occupied", `${occupancy.occupants.length} process(es) occupy a task-owned path`, false));
        consequences.push(
          `${occupancy.occupants.length} process(es) currently occupy ${resource.path}; TaskManager stops its owned agent before cleanup.`,
        );
      }
    }
    return native;
  }

  private async appendNativeTarget(
    target: NativeTarget,
    action: "return" | "destroy",
    /** This slot is in the fixed set Destroy removes, not only released through its owner. */
    removes: boolean,
    observed: Observation,
    affected: WorktreeActionAffected[],
    risks: WorktreeActionRisk[],
    blockers: string[],
    consequences: string[],
  ): Promise<void> {
    const { pool, slot } = target;
    const staleLease = action === "destroy" && staleQuarantineLease(slot);
    const owner = staleLease ? null : ownerView(slot, this.deps.tasks);
    const legacyReturn = action === "return" && legacyReturnAwaitingVerification(slot.slot);
    const dirty = removes ? slot.dirtyForRemoval : slot.dirty;
    if (staleLease) consequences.push(`Clears the stale lease for slot ${slot.slot.ordinal}, which no domain owner references, before removing the slot.`);
    affected.push({
      provider: "mission",
      id: slot.slot.id,
      path: slot.slot.path,
      owner,
      version: slot.slot.version,
      safetyRevision: digest({
        state: slot.slot.state,
        leaseId: slot.slot.activeLeaseId,
        ownerKind: slot.slot.activeOwnerKind,
        ownerKey: slot.slot.activeOwnerKey,
        path: slot.slot.path,
        head: slot.observedHead,
        dirty,
        mergedIntoDefault: slot.mergedIntoDefault,
        occupancy: slot.occupancy,
        orphaned: slot.orphaned,
        ownerReferenced: slot.ownerReferenced,
        legacyReturn: legacyReturn ? slot.legacyReturnBlockers : null,
      }),
      diskBytes: null,
    });
    // Only the pool's own proven path can be orphaned: anything else stays exactly as blocked.
    const orphaned = this.orphanedTarget(target) ? slot.orphaned : null;
    if (orphaned) {
      // Cleanliness and the default-branch relationship are Git's answers, and Git has none
      // here. Waiting for them would block this slot forever. Only a slot Destroy removes is
      // deleted, so only that one asks the operator to accept what cannot be checked; Return,
      // and a sibling released through its task, keep both the files and the row.
      if (removes) {
        if (orphaned === "unregistered") {
          risks.push(risk(
            "unverifiable",
            "Git no longer recognizes a target slot, so any uncommitted or unpushed work in it cannot be checked and will be deleted",
            true,
          ));
          consequences.push(`Slot ${slot.slot.ordinal} is deleted from disk directly, because Git no longer recognizes it as a worktree.`);
        } else {
          consequences.push(`Slot ${slot.slot.ordinal} has nothing left on disk; only its record is removed.`);
        }
      } else {
        consequences.push(orphaned === "unregistered"
          ? `Slot ${slot.slot.ordinal} cannot be reset because Git no longer recognizes it; its lease is released and it stays quarantined with its files until it is destroyed.`
          : `Slot ${slot.slot.ordinal} has nothing left on disk; its lease is released and its record stays quarantined until it is destroyed.`);
      }
    } else if (legacyReturn) {
      consequences.push("Finishes the interrupted return without resetting or deleting files once the checkout needs no cleanup.");
      blockers.push(...slot.legacyReturnBlockers);
    } else {
      if (dirty === true) risks.push(risk("dirty", "Dirty or untracked work will be discarded", true));
      else if (dirty === null) blockers.push(`Git cleanliness is unknown for slot ${slot.slot.ordinal}.`);
      if (slot.mergedIntoDefault === false) {
        risks.push(risk("unlanded", "HEAD is not merged into the observed default branch", true));
      } else if (slot.mergedIntoDefault === null) {
        blockers.push(`Default-branch relationship is unknown for slot ${slot.slot.ordinal}.`);
      }
    }
    if (orphaned === "absent") {
      // Nothing is on disk, so there is nothing a process could be using.
    } else if (slot.occupancy.status === "unknown") {
      risks.push(risk("unknown-occupancy", "Process occupancy is unknown", false));
      blockers.push(slot.occupancy.reason);
    } else if (slot.occupancy.occupants.length > 0) {
      risks.push(risk("occupied", `${slot.occupancy.occupants.length} process(es) occupy a target path`, false));
      if (owner?.kind !== "task") {
        blockers.push("Known processes must exit before this action can run.");
      } else {
        consequences.push(
          `${slot.occupancy.occupants.length} process(es) currently occupy ${slot.slot.path}; TaskManager stops its owned agent before final provider checks.`,
        );
      }
    }
    if (!pool.identityValid || !pool.markerValid || !slot.nativePath ||
      (!orphaned && (slot.registered !== true || slot.repositoryMatches !== true))) {
      blockers.push("Exact native pool, marker, Git registration, and repository ownership are not all proven.");
    }
    if (observed.pending.has(slot.slot.path)) {
      blockers.push(`Slot ${slot.slot.ordinal} already has a cleanup queued; wait for it to finish or leave it out of this action.`);
    }
    const hibernated = slot.hibernatedOwner ?? hibernatedTaskOwningSlot(slot.slot);
    if (hibernated) {
      blockers.push(hibernatedWorktreeRefusal(hibernated));
    }
    if (slot.slot.state === "quarantined") risks.push(risk("quarantined", "A target slot is quarantined", false));
    if (action === "return" && slot.slot.state !== "leased" && !legacyReturn && !orphanReturnable(pool, slot)) {
      blockers.push(`Slot ${slot.slot.ordinal} is ${slot.slot.state}, not leased.`);
    }
    if (action === "destroy" && !["leased", "available", "quarantined"].includes(slot.slot.state)) {
      blockers.push(`Slot ${slot.slot.ordinal} is in the ${slot.slot.state} transition and cannot be destroyed.`);
    }

    if (owner) {
      risks.push(risk("leased", "A target slot has an active lease", false));
      risks.push(risk("domain-owned", `${owner.label} owns a target lease`, false));
      if (owner.kind === "task") {
        const task = taskIdentity(owner.key);
        if (!task || !this.deps.tasks.get(task.id)) blockers.push("The task owner can no longer be resolved exactly.");
        consequences.push("Stops the task agent, captures required archives and snapshots, and clears every task repository through TaskManager.");
      } else if (owner.kind === "check") {
        const check = await this.deps.checks.previewOperatorRecovery(owner.key, this.deps.checkRecovery);
        if (!check.allowed) blockers.push(check.reason ?? "Check cleanup is not currently safe.");
        consequences.push("Uses check process-group recovery and the recorded provider before releasing the lease.");
      } else if (owner.kind === "warm") {
        blockers.push(`Worktree maintenance holds slot ${slot.slot.ordinal} and returns it when it ends.`);
      } else if (!legacyReturn) {
        consequences.push("Returns the exact durable manual lease before any slot removal.");
      }
    } else if (slot.ownerReferenced !== false) {
      blockers.push("Domain ownership is referenced or unknown.");
    }
    if (action === "return" && !owner) blockers.push("This slot has no active owner to return.");
  }

  /**
   * `excludeOperation` is the queued operation whose own recheck this is: its targets are
   * pending precisely because it is the one running, and must not block itself.
   */
  private async buildPreview(
    request: Exclude<WorktreeActionRequest, LeftoverRequest>,
    observation: Observation,
    excludeOperation: string | null = null,
  ): Promise<BuiltPreview> {
    const observed: Observation = { ...observation, pending: this.pendingPaths(excludeOperation) };
    const affected: WorktreeActionAffected[] = [];
    const risks: WorktreeActionRisk[] = [];
    const blockers: string[] = [];
    const consequences: string[] = [];

    if (request.action === "recover") {
      const proof = await this.manager.previewQuarantineRecovery(request.slotId);
      if (!proof) throw new WorktreeOperationError(404, "native worktree target was not found", "not-found");
      const { slot, checks } = proof;
      const hibernated = hibernatedTaskOwningSlot(slot);
      if (hibernated) blockers.push(hibernatedWorktreeRefusal(hibernated));
      if (observed.pending.has(slot.path)) blockers.push("A cleanup for this slot is already queued.");
      for (const check of checks) {
        if (check.status !== "passed") blockers.push(`${check.label}: ${check.detail}`);
      }
      affected.push({ provider: "mission", id: slot.id, path: slot.path, owner: null,
        version: slot.version, safetyRevision: digest({ slot, checks }), diskBytes: null });
      consequences.push("Returns this slot to warm capacity without resetting or removing files. Release history and installed dependencies are retained.");
      return { ...this.finish(request, observed.inventory.revision, affected, risks, blockers, consequences),
        recovery: { reason: slot.quarantineReason, category: slot.quarantineCategory,
          quarantinedAt: slot.quarantinedAt, checks } };
    }

    if (request.action === "rebuildLayer") {
      const target = this.nativeTargets(observed).find(({ slot }) => slot.slot.id === request.slotId);
      if (!target) throw new WorktreeOperationError(404, "native worktree target was not found", "not-found");
      const { slot, occupancy } = target.slot;
      const hibernated = target.slot.hibernatedOwner ?? hibernatedTaskOwningSlot(slot);
      if (hibernated) blockers.push(hibernatedWorktreeRefusal(hibernated));
      const layer = slot.preparedLayer ?? [];
      if (slot.state !== "available" || slot.activeLeaseId !== null) blockers.push("Only an available slot holding no lease can rebuild its layer.");
      if (occupancy.status !== "known") blockers.push(`Slot processes are unknown: ${occupancy.reason}`);
      else if (occupancy.occupants.length > 0) blockers.push(`One or more processes occupy the slot: ${describeWorktreeOccupants(occupancy.occupants)}`);
      if (observed.pending.has(slot.path)) blockers.push("A cleanup for this slot is already queued.");
      if (layer.length === 0) blockers.push("This slot has no recorded prepared layer to rebuild.");
      affected.push({ provider: "mission", id: slot.id, path: slot.path, owner: null, version: slot.version,
        safetyRevision: digest({ id: slot.id, version: slot.version, state: slot.state, lease: slot.activeLeaseId, layer }),
        diskBytes: null });
      consequences.push(`Clears the prepared layer (${layer.join(", ") || "none"}) and keeps saved preservation paths. The slot's next lease runs its setup and dependency claim again and records a new layer.`);
      return this.finish(request, observed.inventory.revision, affected, risks, blockers, consequences);
    }

    if (request.action === "legacyReturn") {
      const ref: LegacyOwnerRef = request.owner;
      const item = observed.legacy.find((candidate) => candidate.owners.some((owner) =>
        owner.kind === ref.kind && owner.id === ref.id &&
        (owner.kind !== "task" || owner.position === (ref.position ?? 0)))) ?? null;
      if (!item) throw new WorktreeOperationError(404, "legacy owner was not found", "not-found");
      const hibernated = hibernatedTaskOwningAny({
        taskId: request.owner.kind === "task" ? request.owner.id : null,
        leaseId: item.leaseId,
        paths: [item.path],
      });
      if (hibernated) blockers.push(hibernatedWorktreeRefusal(hibernated));
      if (request.owner.kind === "task") {
        const task = this.deps.tasks.get(request.owner.id);
        if (!task) {
          blockers.push("The task owner can no longer be resolved exactly.");
        } else {
          const position = request.owner.position ?? 0;
          const selected = task.resources.find((resource) => resource.position === position);
          if (!selected || selected.provider !== "treehouse" || selected.path !== item.path ||
            selected.leaseId !== item.leaseId) {
            blockers.push("The selected legacy lease no longer matches the task's durable resource.");
          }
          const native = await this.expandTaskResources(task, observed, affected, risks, blockers, consequences);
          for (const target of native) {
            await this.appendNativeTarget(target, "return", false, observed, affected, risks, blockers, consequences);
          }
          risks.push(risk("domain-owned", `${task.title} owns every affected task resource`, false));
          consequences.push("Stops the task agent, captures required archives and snapshots, and clears every task repository through TaskManager.");
        }
      } else {
        const preview = await this.deps.legacy.previewReturn(ref);
        const owner = item.owners[0] ?? null;
        affected.push({
          provider: "treehouse",
          id: digest({ ref, path: item.path }).slice(0, 24),
          path: item.path,
          owner: owner ? { kind: owner.kind, key: owner.id, label: `Check ${owner.id}` } : null,
          version: null,
          safetyRevision: digest(item),
          diskBytes: null,
        });
        if (!preview.allowed) blockers.push(preview.reason);
        if (item.classification !== "ownedExact") {
          risks.push(risk("legacy-unverifiable", "Legacy identity is not exact", false));
        }
        consequences.push("Returns only the exact persisted Treehouse lease through its check owner.");
      }
      return this.finish(request, observed.inventory.revision, affected, risks, blockers, consequences);
    }

    if (request.action === "trimIdle") {
      return this.buildTrimIdle(request, observed, affected, risks, blockers, consequences);
    }

    const poolId = request.action === "prune" || request.action === "reconcile"
      ? request.poolId
      : request.action === "destroy" && request.target.kind === "pool"
        ? request.target.poolId
        : null;
    const slotId = request.action === "return"
      ? request.slotId
      : request.action === "destroy" && request.target.kind === "slot"
        ? request.target.slotId
        : null;
    if (request.action === "destroy" && request.target.kind === "slots") {
      // A bulk selection may span pools. It is still one fixed set: every id is resolved now,
      // shown in the preview, and bound into the token, so nothing joins it after the fact.
      const selected = new Set(request.target.slotIds);
      const found = this.nativeTargets(observed).filter(({ slot }) => selected.has(slot.slot.id));
      const missing = selected.size - found.length;
      if (missing > 0) {
        blockers.push(`${missing} selected ${missing === 1 ? "slot no longer exists" : "slots no longer exist"}; clear the selection and choose again.`);
      }
      // Even a selection that lost every slot answers with a blocked preview, not a 404: the
      // operator is looking at that selection and needs to be told it has to change.
      if (found.length === 0) return this.finish(request, observed.inventory.revision, affected, risks, blockers, consequences);
      return this.buildSlotTargets(request, observed, found, affected, risks, blockers, consequences);
    }

    const pool = poolId
      ? observed.native.find((entry) => entry.pool.id === poolId)
      : observed.native.find((entry) => entry.slots.some((slot) => slot.slot.id === slotId));
    if (!pool) throw new WorktreeOperationError(404, "native worktree target was not found", "not-found");

    if (request.action === "reconcile") {
      consequences.push("Re-observes durable rows, Git registration, ownership, and processes. Uncertainty remains quarantined.");
      return this.finish(request, observed.inventory.revision, affected, risks, blockers, consequences);
    }

    if (request.action === "prune") {
      const candidates = (await this.manager.planMaintenance())
        .filter((candidate) => candidate.poolId === request.poolId)
        .filter((candidate) => request.mode === "safe" || candidate.rightSize)
        .filter((candidate) => candidate.safe)
        // Already on its way out through an accepted cleanup; pruning it again would only
        // race that removal.
        .filter((candidate) => !observed.pending.has(candidate.path));
      for (const candidate of candidates) {
        affected.push({
          provider: "mission",
          id: candidate.slotId,
          path: candidate.path,
          owner: null,
          version: candidate.slotVersion,
          safetyRevision: digest({
            ...candidate,
            // Safe candidates are necessarily clean and empty, but their HEAD can still
            // move between two merged commits without changing eligibility or version.
            head: pool.slots.find((entry) => entry.slot.id === candidate.slotId)?.observedHead ?? null,
          }),
          diskBytes: null,
        });
      }
      if (candidates.length === 0) blockers.push("No clean, merged, process-free, unreferenced slots are safe to prune.");
      if (pool.slots.filter((entry) => countsTowardCapacity(entry.slot)).length > pool.policy.maxSlots) {
        risks.push(risk("over-capacity", "Pool is above its configured capacity", false));
      }
      consequences.push("Removes only the fixed safe candidate set shown here; leased or uncertain slots are preserved.");
      return this.finish(request, observed.inventory.revision, affected, risks, blockers, consequences);
    }

    const initialTargets: NativeTarget[] = (request.action === "destroy" && request.target.kind === "pool"
      ? pool.slots
      : [pool.slots.find((entry) => entry.slot.id === slotId)!])
      .filter(Boolean)
      .map((slot) => ({ pool, slot }));
    if (initialTargets.length === 0) blockers.push("The fixed pool target contains no slots to destroy.");
    return this.buildSlotTargets(request, observed, initialTargets, affected, risks, blockers, consequences);
  }

  /**
   * The idle slots Settings > Storage's budget chose, held to exactly the bar Safe prune holds
   * a slot to (`maintenanceCandidates`): available, unreferenced by any task or check lease, clean,
   * merged into the remote default, registered, and with no process in it. The set is fixed by
   * the request rather than re-chosen from sizes, because Execute rebuilds this preview without
   * measuring anything. A slot that no longer qualifies, or that the current idle-cache budget
   * no longer removes (`trimIdleSelection`), blocks the preview instead of quietly leaving it,
   * so what runs is always what the operator was shown and what the budget still asks for.
   */
  private buildTrimIdle(
    request: Extract<WorktreeActionRequest, { action: "trimIdle" }>,
    observed: Observation,
    affected: WorktreeActionAffected[],
    risks: WorktreeActionRisk[],
    blockers: string[],
    consequences: string[],
  ): Omit<WorktreeActionPreview, "token" | "expiresAt"> {
    // Judged against the observation this preview was built from, not a second one, so every
    // version, head and safety reason below describes the same moment.
    const candidates = new Map(maintenanceCandidates(observed.native)
      .map((candidate) => [candidate.slotId, candidate]));
    const heads = new Map(observed.native.flatMap((pool) => pool.slots)
      .map((entry) => [entry.slot.id, entry.observedHead]));
    const selected = this.deps.trimIdleSelection?.(observed.native) ?? null;
    for (const slotId of new Set(request.slotIds)) {
      const candidate = candidates.get(slotId);
      if (!candidate) {
        blockers.push("A chosen slot no longer exists; measure and plan again.");
        continue;
      }
      if (!candidate.safe) {
        blockers.push(`${candidate.path}: ${candidate.reason}.`);
        continue;
      }
      if (observed.pending.has(candidate.path)) {
        blockers.push(`${candidate.path}: a cleanup is already queued for it.`);
        continue;
      }
      if (selected && !selected.has(slotId)) {
        blockers.push(`${candidate.path}: the current idle-cache budget no longer removes it; preview again from the current plan.`);
        continue;
      }
      affected.push({
        provider: "mission",
        id: candidate.slotId,
        path: candidate.path,
        owner: null,
        version: candidate.slotVersion,
        safetyRevision: digest({ ...candidate, head: heads.get(candidate.slotId) ?? null }),
        diskBytes: null,
      });
    }
    consequences.push("Removes each idle slot whole, with git worktree remove. Ignored files inside a slot are never cleaned one by one.");
    consequences.push("The next session in these repositories may start in a fresh slot and install its dependencies again.");
    return this.finish(request, observed.inventory.revision, affected, risks, blockers, consequences);
  }

  /** Mirrors `appendNativeTarget`: only the pool's own proven path can be orphaned. */
  private orphanedTarget({ pool, slot }: NativeTarget): boolean {
    return provenOrphan(pool, slot);
  }

  /** Return or destroy a fixed set of native slots, widened to every resource their tasks own. */
  private async buildSlotTargets(
    request: Extract<WorktreeActionRequest, { action: "return" | "destroy" }>,
    observed: Observation,
    initialTargets: NativeTarget[],
    affected: WorktreeActionAffected[],
    risks: WorktreeActionRisk[],
    blockers: string[],
    consequences: string[],
  ): Promise<Omit<WorktreeActionPreview, "token" | "expiresAt">> {
    const targets = new Map(initialTargets.map((target) => [target.slot.slot.id, target]));
    const taskIds = new Set<string>();
    for (const target of initialTargets) {
      if (request.action === "destroy" && staleQuarantineLease(target.slot)) continue;
      if (target.slot.slot.activeOwnerKind !== "task" || !target.slot.slot.activeOwnerKey) continue;
      const identity = taskIdentity(target.slot.slot.activeOwnerKey);
      if (identity) taskIds.add(identity.id);
    }
    for (const taskId of taskIds) {
      const task = this.deps.tasks.get(taskId);
      if (!task) {
        blockers.push(`Task ${taskId} can no longer be resolved exactly.`);
        continue;
      }
      const expanded = await this.expandTaskResources(task, observed, affected, risks, blockers, consequences);
      for (const target of expanded) targets.set(target.slot.slot.id, target);
      for (const target of initialTargets.filter((candidate) =>
        candidate.slot.slot.activeOwnerKey?.startsWith(`${taskId}:`) &&
        !(request.action === "destroy" && staleQuarantineLease(candidate.slot)))) {
        const identity = taskIdentity(target.slot.slot.activeOwnerKey!);
        const resource = identity
          ? task.resources.find((candidate) => candidate.position === identity.position)
          : null;
        if (!resource || resource.provider !== "mission" ||
          resource.path !== target.slot.slot.path || resource.leaseId !== target.slot.slot.activeLeaseId) {
          blockers.push(`The selected native lease no longer matches task ${taskId}'s durable resource set.`);
        }
      }
    }
    // Only the requested set is removed. A sibling reached through its task is released, so
    // it must never be described as deleted or ask for acknowledgement of a deletion.
    const removing = new Set(initialTargets.map((target) => target.slot.slot.id));
    for (const target of targets.values()) {
      await this.appendNativeTarget(
        target,
        request.action,
        request.action === "destroy" && removing.has(target.slot.slot.id),
        observed,
        affected,
        risks,
        blockers,
        consequences,
      );
    }
    if (request.action === "destroy") {
      consequences.push(request.target.kind === "slot"
        ? "Removes this exact manager-owned Git worktree and its slot row after final revalidation."
        : "Removes only the fixed manager-owned slot set shown here after final revalidation.");
    } else if ([...targets.values()].some((target) =>
      !this.orphanedTarget(target) && !legacyReturnAwaitingVerification(target.slot.slot))) {
      consequences.push("Resets native slots that need a fresh return to the fetched remote default and retains them as warm capacity.");
    }
    return this.finish(request, observed.inventory.revision, affected, risks, blockers, consequences);
  }

  private finish(
    request: WorktreeActionRequest,
    inventoryRevision: string,
    affected: WorktreeActionAffected[],
    risks: WorktreeActionRisk[],
    blockers: string[],
    consequences: string[],
  ): Omit<WorktreeActionPreview, "token" | "expiresAt"> {
    const unique = uniqRisks(risks);
    return {
      request,
      inventoryRevision,
      affected,
      risks: unique,
      requiredAcknowledgements: unique.filter((entry) => entry.acknowledgeable).map((entry) => entry.key),
      allowed: blockers.length === 0,
      blockers: [...new Set(blockers.map((entry) => compact(entry) ?? "operation is blocked"))],
      consequences: [...new Set(consequences)],
    };
  }

  /** Execute and wait for the outcome. The route uses `submit`; this is the same work, inline. */
  async execute(
    token: string,
    acknowledgements: readonly WorktreeRiskKey[],
  ): Promise<WorktreeActionExecuteResult> {
    const { held, acknowledgementSet } = this.claim(token, acknowledgements);
    return this.perform(held, acknowledgementSet);
  }

  /**
   * Accept an Execute and answer at once. Everything cheap and final - the token exists, it
   * is allowed, the acknowledgements are exactly the ones it asked for - is checked before
   * this returns. The fresh safety rebuild and the mutation it guards run afterwards on one
   * ordered queue, so an operator can keep selecting and destroying while earlier removals
   * finish, and two cleanups never race each other through Git.
   */
  submit(
    token: string,
    acknowledgements: readonly WorktreeRiskKey[],
  ): WorktreeActionSubmitResult {
    this.pruneTokens();
    if (this.operations.size >= this.deps.maxOperations) {
      // Refused before the token is claimed, so the same preview can be executed again once
      // there is room. Nothing listed is dropped to make it: accepted work runs to the end,
      // and a failure report - possibly the only record of a partial removal - leaves only
      // through Dismiss or an accepted retry.
      const failed = [...this.operations.values()].filter((entry) => entry.view.state === "failed").length;
      const queued = this.operations.size - failed;
      throw new WorktreeOperationError(
        503,
        failed > 0
          ? `${this.operations.size} cleanups are listed (${failed} failed, ${queued} queued); dismiss a failed report or wait for queued cleanups to finish, then execute again`
          : `${queued} cleanups are already queued; execute again when some have finished`,
        "unavailable",
      );
    }
    const pendingPaths = this.pendingPaths(null);
    const candidate = this.tokens.get(token);
    const overlap = candidate?.preview.affected.find((target) => pendingPaths.has(target.path));
    if (overlap) {
      this.tokens.delete(token);
      throw new WorktreeOperationError(409, `${overlap.path} already has a cleanup queued; wait for it to finish`, "changed");
    }
    const { held, acknowledgementSet } = this.claim(token, acknowledgements);
    const view: WorktreeOperationView = {
      id: this.deps.randomId(),
      request: held.preview.request,
      state: "queued",
      targets: held.preview.affected.map(({ provider, id, path }) => ({ provider, id, path })),
      error: null,
      changed: false,
      removals: this.removalTargets(held.preview).map(({ id, path }) => ({ id, path })),
      completed: [],
      queuedAt: this.deps.now(),
      finishedAt: null,
    };
    const entry: HeldOperation = { view, held, acknowledgements: acknowledgementSet };
    this.operations.set(view.id, entry);
    // A throwing publisher must not wedge every later operation behind a rejected link.
    this.queue = this.queue.then(() => this.runQueued(entry)).catch(() => {});
    this.deps.notifyChanged();
    return { ok: true, operation: { ...view } };
  }

  /** Settles when every operation accepted so far has finished, whatever its outcome. */
  idle(): Promise<void> {
    return this.queue;
  }

  /** Forget a failed operation the operator has read. Queued and running work cannot be dismissed. */
  dismiss(id: string): boolean {
    const entry = this.operations.get(id);
    if (!entry || entry.view.state !== "failed") return false;
    this.operations.delete(id);
    this.deps.notifyChanged();
    return true;
  }

  private async runQueued(entry: HeldOperation): Promise<void> {
    entry.view.state = "running";
    try {
      await this.perform(entry.held, entry.acknowledgements, entry.view.id, (target) => {
        entry.view.completed.push({ id: target.id, path: target.path });
      });
      // Success needs no record: the slots are gone or returned, which the inventory shows.
      this.operations.delete(entry.view.id);
    } catch (error) {
      entry.view.state = "failed";
      entry.view.finishedAt = this.deps.now();
      entry.view.changed = error instanceof WorktreeOperationError && error.code === "changed";
      entry.view.error = compact(error instanceof Error ? error.message : String(error)) ?? "operation failed";
      if (!(error instanceof WorktreeOperationError)) {
        console.error("[worktrees] background operation failed:", error);
      }
    } finally {
      this.deps.notifyChanged();
    }
  }

  /** Every path a queued or running operation covers, optionally without one operation's own. */
  private pendingPaths(excludeOperation: string | null): Set<string> {
    return new Set([...this.operations.values()]
      .filter((entry) => entry.view.state !== "failed" && entry.view.id !== excludeOperation)
      .flatMap((entry) => entry.view.targets.map((target) => target.path)));
  }

  private operationViews(): WorktreeOperationView[] {
    return [...this.operations.values()].map(({ view }) => ({
      ...view,
      targets: view.targets.map((target) => ({ ...target })),
      removals: view.removals.map((target) => ({ ...target })),
      completed: view.completed.map((target) => ({ ...target })),
    }));
  }


  private claim(
    token: string,
    acknowledgements: readonly WorktreeRiskKey[],
  ): { held: HeldPreview; acknowledgementSet: Set<WorktreeRiskKey> } {
    this.pruneTokens();
    const held = this.tokens.get(token);
    this.tokens.delete(token);
    if (!held) throw new WorktreeOperationError(409, "preview expired or is no longer valid; refresh it", "changed");
    if (!held.preview.allowed) throw new WorktreeOperationError(422, held.preview.blockers[0] ?? "operation is blocked", "blocked");
    const acknowledgementSet = new Set(acknowledgements);
    if (acknowledgementSet.size !== acknowledgements.length) {
      throw new WorktreeOperationError(422, "acknowledgement keys must be unique", "blocked");
    }
    const missing = held.preview.requiredAcknowledgements.filter((key) => !acknowledgements.includes(key));
    if (missing.length > 0) {
      throw new WorktreeOperationError(422, `missing acknowledgement: ${missing.join(", ")}`, "blocked");
    }
    const unexpected = acknowledgements.filter((key) => !held.preview.requiredAcknowledgements.includes(key));
    if (unexpected.length > 0) {
      throw new WorktreeOperationError(422, `unexpected acknowledgement: ${unexpected.join(", ")}`, "blocked");
    }
    return { held, acknowledgementSet };
  }

  private async perform(
    held: HeldPreview,
    acknowledgementSet: Set<WorktreeRiskKey>,
    operationId: string | null = null,
    removed: (target: WorktreeActionAffected) => void = () => {},
  ): Promise<WorktreeActionExecuteResult> {
    const prepared = await this.prepare(held.preview.request, operationId);
    if (cleanupOwned(held.preview.affected.map(target => target.path))) {
      throw new WorktreeOperationError(409, "Stop retries or close the Inbox review first.", "changed");
    }
    if (previewFingerprint(prepared.built) !== held.fingerprint) {
      throw new WorktreeOperationError(409, "worktree state changed after preview; refresh before executing", "changed");
    }
    // publishOnSuccess covers legacy-only actions where no native manager method calls
    // publish(). Supplying the service publisher also coalesces native mutations through the
    // same content-free invalidation path instead of emitting once from each dependency.
    await this.manager.runChangeBatch(
      () => prepared.run(held, acknowledgementSet, removed),
      true,
      this.deps.notifyChanged,
    );
    if (held.preview.request.action === "legacyReturn") this.legacyVisibleRevision = null;
    return { ok: true, action: held.preview.request.action, message: this.successMessage(held.preview.request.action) };
  }

  /** `removed` hears each slot the moment its removal is confirmed, so a later failure is partial, not silent. */
  private async dispatch(
    preview: WorktreeActionPreview,
    acknowledgements: Set<WorktreeRiskKey>,
    unverifiable: ReadonlySet<string>,
    removed: (target: WorktreeActionAffected) => void,
  ): Promise<void> {
    const request = preview.request;
    if (request.action === "recover") {
      const target = preview.affected[0]!;
      try {
        await this.manager.recoverQuarantineForOperator(target.id, target.version!);
      } catch (error) {
        throw new WorktreeOperationError(409, error instanceof Error ? error.message : String(error), "changed");
      }
      return;
    }
    if (request.action === "rebuildLayer") {
      const target = preview.affected[0]!;
      try {
        await this.manager.rebuildLayer(target.id, target.version!);
      } catch (error) {
        throw new WorktreeOperationError(409, error instanceof Error ? error.message : String(error), "changed");
      }
      return;
    }
    if (request.action === "reconcile") {
      if (!(await this.manager.reconcilePoolById(request.poolId))) {
        throw new WorktreeOperationError(409, "native pool disappeared before reconciliation", "changed");
      }
      return;
    }
    if (request.action === "prune" || request.action === "trimIdle") {
      for (const target of preview.affected) {
        const result = await this.manager.removeSlot({
          slotId: target.id,
          expectedVersion: target.version ?? undefined,
          allowDirty: false,
          allowUnmerged: false,
        });
        this.assertRemoved(result);
        removed(target);
      }
      return;
    }
    if (request.action === "legacyReturn") {
      // TaskManager owns agent quiescence, archive capture, durable task fields, and the
      // provider-aware teardown. Its daemon instance receives this same legacy service, so
      // reclaim reaches the exact conditional adapter once and clears task ownership only
      // after Treehouse confirms the path disappeared. Calling executeReturn here as well
      // would run after the durable owner was cleared and would turn success into a false
      // conflict. Check recovery owns the equivalent ordering for check leases.
      if (request.owner.kind === "task") await this.reclaimTask(request.owner.id);
      else await this.recoverCheck(request.owner.id);
      return;
    }
    const recoveredOwners = new Set<string>();
    for (const target of preview.affected) {
      const hibernated = hibernatedTaskOwningAny({
        taskId: target.owner?.kind === "task" ? taskIdentity(target.owner.key)?.id ?? null : null,
        paths: [target.path],
      });
      if (hibernated) throw new WorktreeOperationError(409, hibernatedWorktreeRefusal(hibernated), "changed");
      const owner = target.owner;
      const parsedTask = owner?.kind === "task" ? taskIdentity(owner.key) : null;
      const ownerIdentity = owner
        ? owner.kind === "task"
          ? parsedTask ? `task:${parsedTask.id}` : null
          : `${owner.kind}:${owner.key}`
        : null;
      if (!owner || (ownerIdentity && recoveredOwners.has(ownerIdentity))) continue;
      if (owner.kind === "task") {
        if (!parsedTask) throw new WorktreeOperationError(409, "task owner changed after preview", "changed");
        await this.reclaimTask(parsedTask.id);
      } else if (owner.kind === "check") {
        await this.recoverCheck(owner.key);
      } else if (owner.kind === "warm") {
        throw new WorktreeOperationError(409, "worktree maintenance holds this slot and returns it when it ends", "changed");
      } else {
        const found = this.manager.lookupLease({ path: target.path, owner: { kind: "manual", key: owner.key } });
        if (found.state !== "active") throw new WorktreeOperationError(409, "manual lease changed after preview", "changed");
        const released = await this.manager.release(found.lease, {
          ownerAuthorized: true,
          requireClean: !acknowledgements.has("dirty"),
        });
        if (released.outcome !== "released" && released.outcome !== "alreadyReleased") {
          throw new WorktreeOperationError(released.outcome === "outcomeUnknown" ? 503 : 409, released.reason, released.outcome === "outcomeUnknown" ? "unavailable" : "changed");
        }
      }
      if (ownerIdentity) recoveredOwners.add(ownerIdentity);
    }
    if (request.action === "destroy") {
      for (const target of this.removalTargets(preview)) {
        const result = await this.manager.removeSlot({
          slotId: target.id,
          expectedVersion: target.owner ? undefined : target.version ?? undefined,
          allowStaleLease: target.owner === null,
          allowDirty: acknowledgements.has("dirty") ? "including-preserved" : false,
          allowUnmerged: acknowledgements.has("unlanded"),
          allowUnverifiable: acknowledgements.has("unverifiable") && unverifiable.has(target.id),
        });
        this.assertRemoved(result);
        removed(target);
      }
    }
  }

  /**
   * The exact slots an accepted preview will remove, fixed when it is accepted. Owners of
   * other affected paths are recovered, not removed. A retry after a partial failure is built
   * from this set, so nothing that joined a pool afterwards can ride along.
   */
  private removalTargets(preview: WorktreeActionPreview): WorktreeActionAffected[] {
    const request = preview.request;
    if (request.action === "prune" || request.action === "trimIdle" || isLeftoverRequest(request)) return preview.affected;
    if (request.action !== "destroy") return [];
    return preview.affected.filter((target) => {
      if (target.provider !== "mission") return false;
      if (request.target.kind === "slot") return target.id === request.target.slotId;
      if (request.target.kind === "slots") return request.target.slotIds.includes(target.id);
      return this.manager.store.slot(target.id)?.poolId === request.target.poolId;
    });
  }

  private async reclaimTask(id: string): Promise<void> {
    const result = await this.deps.tasks.reclaim(id);
    if (!result.ok) throw new WorktreeOperationError(409, result.error ?? "task cleanup was refused", "changed");
  }

  private async recoverCheck(id: string): Promise<void> {
    const result = await this.deps.checks.recoverForOperator(id, this.deps.checkRecovery);
    if (result.outcome === "returned" || result.outcome === "lost") return;
    throw new WorktreeOperationError(409, result.reason, "changed");
  }

  private assertRemoved(result: Awaited<ReturnType<WorktreeManager["removeSlot"]>>): void {
    if (result.outcome === "removed" || result.outcome === "alreadyRemoved") return;
    throw new WorktreeOperationError(
      result.outcome === "outcomeUnknown" ? 503 : result.outcome === "refused" ? 422 : 409,
      result.reason,
      result.outcome === "outcomeUnknown" ? "unavailable" : result.outcome === "refused" ? "blocked" : "changed",
    );
  }

  async slotPath(slotId: string): Promise<string | null> {
    const pool = (await this.manager.status()).find((entry) =>
      entry.slots.some((slot) => slot.slot.id === slotId));
    if (!pool || !pool.identityValid || !pool.markerValid) return null;
    const slot = pool.slots.find((entry) => entry.slot.id === slotId);
    return slot?.nativePath && slot.registered === true && slot.repositoryMatches === true
      ? slot.slot.path
      : null;
  }

  private pruneTokens(): void {
    const now = this.deps.now();
    for (const [token, held] of this.tokens) {
      if (held.preview.expiresAt <= now) this.tokens.delete(token);
    }
  }

  private successMessage(action: WorktreeActionRequest["action"]): string {
    switch (action) {
      case "recover": return "Quarantined worktree recovered to warm capacity.";
      case "return": return "Worktree returned to warm capacity.";
      case "rebuildLayer": return "Prepared layer cleared. Saved preservation paths are kept and the next lease reinstalls the layer.";
      case "prune": return "Safe candidate set pruned.";
      case "reconcile": return "Pool re-observed; uncertainty remains quarantined.";
      case "destroy": return "Fixed worktree target destroyed.";
      case "legacyReturn": return "Exact legacy lease returned through its domain owner.";
      case "trimIdle": return "Idle slots over the cache budget removed.";
      case "removeLeftovers": return "Leftover checkouts removed.";
      case "pruneRegistrations": return "Dead worktree registrations pruned.";
      case "removeEmptyOrdinals": return "Empty slot folders removed.";
    }
  }
}
