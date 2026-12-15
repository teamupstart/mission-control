import type { TaskRepoRef } from "@shared/task-repos.ts";
import { removeOrphanedTaskCheckout, type OrphanRemovalGuard } from "./orphaned-task-checkout.ts";
import { storageUnitTouched, type StorageReason, type StorageUnitSink } from "../storage-unit-sink.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { managedReturnAuthorizedForLease } from "../recovery/return-intents.ts";
import type { WorktreeClaim } from "@shared/protocol.ts";
import type { WorktreeProvider } from "@shared/types.ts";
import { isWorktreeOwnerKind, type WorktreeOwnerKind, type WorktreeRecoveryCheck } from "@shared/worktrees.ts";
import { cleanupAgentSubprocessEnv } from "../agent-subprocess-env.ts";
import { WORKTREE_POOLS_DIR, envVar } from "../config.ts";
import { openDb } from "../db.ts";
import { liveRun } from "../live-run.ts";
import { run, unansweredOutcome } from "../util/exec.ts";
import { removeTree } from "../util/remove-tree.ts";
import { unref } from "../util/timers.ts";
import {
  worktreeRepositoryIdentity,
  type WorktreeRepositoryIdentity,
} from "../util/git.ts";
import {
  ClaimRegistry,
  claimEnvironment,
  claimFingerprint,
  claimVariableNames,
  describeClaimFailure,
  encodeClaimFailure,
  readTreeBlobs,
  redactClaimValues,
  runClaimStep,
  runClaimSteps,
  type ClaimEnvironment,
  type ClaimStepRequest,
  type ClaimStepResult,
  type RunningClaim,
  type TreeBlob,
  type WorktreeClaimWarning,
} from "./claim.ts";
import { MANUAL_PICKUP_WINDOW_MS, ManualAcquireRequests } from "./manual-requests.ts";
import { resolveWorktreePolicy, type WorktreePolicy } from "./config.ts";
import { withWorktreeCleanupLock } from "./cleanup-lock.ts";
import { cleanupEnvCopies, hasUnrecordedEnvFiles, mainCheckoutEnvFiles, provisionEnvFiles, type EnvProvisionOptions } from "./lease-env.ts";
import { ignoredSweepMode, leaseOwnedSlotState, type NativeReturnTarget, type NativeReturnRetention } from "./native-lease-return.ts";
import {
  deleteLeaseOutput,
  layerIntact,
  leaseResetPreservation,
  listIgnoredTopLevel,
  listOrdinaryTopLevel,
  matchPreservedPaths,
  mountWithin,
  nextPreparedLayer,
  pathsCoveredByPreservation,
  systemMountPoints,
  pendingLeaseOutput,
  removeLayer,
  type LeaseOutputFailure,
} from "./lease-output.ts";
import { installedRootFingerprint, pruneIgnoredEvidence, sweepIgnored } from "./ignored-sweep.ts";
import { inspectPooledCheckInputs, type ShippedNodePackageGo } from "./check-inputs.ts";
import {
  NativeWorktreeGit,
  type GitResult,
  type LeasePreservation,
  type WorktreeGit,
  type WorktreeInspection,
  type SelectiveReset,
  type PreparedWorktreeRemoval,
  type WorktreeRegistration,
} from "./git.ts";
import {
  ensureWorktreePoolMarker,
  observeWorktreePoolMarker,
  readWorktreePoolMarker,
  type WorktreePoolMarkerReading,
} from "./marker.ts";
import { bothAttempts, OBSERVATION_RETRY_DELAY_MS, pauseFor } from "./observation-retry.ts";
import { observeSlotOrphan, type SlotOrphanEvidence } from "./orphan.ts";
import { checkoutRegistration } from "./registration.ts";
import { taskOwner } from "./owners.ts";
import {
  inspectWorktreeOccupancy,
  describeWorktreeOccupants,
  pathContains,
  type WorktreeOccupancy,
} from "./occupancy.ts";
import {
  ENV_COPY_OWNERSHIP_QUARANTINE,
  WORKTREE_SLOT_STATES,
  WorktreeStore,
  countsTowardCapacity,
  isDepsWriteAhead,
  pendingReturnCleanup,
  legacyGoQuarantine,
  quarantineRecoverable,
  neverProvisioned,
  rebuildOutlook,
  type WorktreePoolRow,
  type WorktreeQuarantineCategory,
  type TerminalTaskHandoff,
  type WorktreeSlotRow,
} from "./store.ts";

const SHA = /^[0-9a-f]{40}$/;
const MAX_OWNER_BYTES = 512;
const MAX_ERROR_BYTES = 2048;
const DEFAULT_SWEEP_MS = 300_000;
// Cover automatic retries and short bursts of parallel checks with the same residue.
const CONTAMINATION_WINDOW_MS = 5 * 60_000;
const MIN_SWEEP_MS = 30_000;
const MAX_SWEEP_MS = 604_800_000;
const STOPPING_REASON = "the daemon is stopping, so no dependency claim can start";
const STOPPED_REASON = "the daemon stopped during this slot's dependency claim, so nothing was granted";
const INTERRUPTED_RETURN_RESIDUE = "Ignored files appeared in the slot after its interrupted reset, while exclusive access had lapsed. The slot stays unavailable and its files are kept.";
const INTERRUPTED_PROVISIONING = "startup found an interrupted provisioning intent";
const RETENTION_PLAN_CHANGED = "pool return target, dependency policy, or env copy record changed after local work was archived";

/** Where a removed dependency seed staged its clones, inside the pool's directory. */
const LEGACY_SEED_STAGING_DIRECTORY = ".seed-staging";

// `warm` is maintenance, never a task: a slot held for a moment by an operation running in this
// daemon. Its key is the operation's own id, and the owner is referenced exactly while that
// operation runs here. An older build's dependency seed held its source slot this way.
export type { WorktreeOwnerKind };
export interface WorktreeOwner {
  kind: WorktreeOwnerKind;
  key: string;
}

export interface NativeWorktreeLease {
  slotId: string;
  poolId: string;
  path: string;
  provider: Extract<WorktreeProvider, "mission">;
  leaseId: string;
  owner: WorktreeOwner;
  baseSha: string;
  slotVersion: number;
}

export interface WorktreeOwnerReference {
  slotId: string;
  leaseId: string;
  owner: WorktreeOwner;
}

export type WorktreeAcquireResult =
  | {
      outcome: "acquired";
      lease: NativeWorktreeLease;
      /**
       * Present only when the pool's dependency claim ran and failed. The lease is granted
       * anyway: a failed claim hands the slot over with this warning, never quarantines it.
       */
      claimWarning?: WorktreeClaimWarning;
      /**
       * The fingerprint paths of the claim that failed, beside `claimWarning` only. A check
       * decides who owns its failure by these, and reading them from the claim that actually
       * ran keeps a settings edit made meanwhile from changing the answer.
       */
      claimFingerprintPaths?: string[];
    }
  | { outcome: "notAcquired"; reason: string }
  | { outcome: "outcomeUnknown"; reason: string };

export type WorktreeReleaseResult =
  | { outcome: "released" }
  | { outcome: "alreadyReleased" }
  | { outcome: "refused"; reason: string }
  | { outcome: "outcomeUnknown"; reason: string };

export type NativeLeaseLookup =
  | { state: "active" | "released"; lease: NativeWorktreeLease }
  | { state: "missing" }
  | { state: "mismatch"; reason: string };

export interface NativeSlotStatus {
  slot: WorktreeSlotRow;
  nativePath: boolean;
  registered: boolean | null;
  repositoryMatches: boolean | null;
  observedHead: string | null;
  dirty: boolean | null;
  occupancy: WorktreeOccupancy;
  ownerReferenced: boolean | null;
  mergedIntoDefault: boolean | null;
  /**
   * Proven only for an exact native path in a pool whose identity and marker hold, when a
   * `git worktree list` that answered does not name it. See `observeSlotOrphan`. Null is
   * "not proven", never "fine".
   */
  orphaned: SlotOrphanEvidence | null;
}

export interface NativePoolStatus {
  pool: WorktreePoolRow;
  policy: WorktreePolicy;
  identityValid: boolean;
  markerValid: boolean;
  observedDefaultSha: string | null;
  /**
   * The pool claim's fingerprint at `observedDefaultSha`, which is the last FETCHED default
   * ref: reading it never fetches. Null when the pool has no claim, its claim lists no
   * fingerprint paths, no default ref is known, or the tree could not be read. A slot whose
   * recorded fingerprint differs from this one is stale against the default branch.
   */
  defaultFingerprint: string | null;
  slots: NativeSlotStatus[];
}

interface TerminalTaskRemoval {
  slotId: string;
  expectedVersion: number;
  leaseId: string;
  ownerKey: string;
  handoff: TerminalTaskHandoff;
}

interface RemoveSlotOptions {
  slotId: string;
  expectedVersion?: number;
  allowDirty: boolean;
  allowUnmerged: boolean;
  /** Delete a slot Git no longer recognizes, whose files nothing can verify. */
  allowUnverifiable?: boolean;
  /** Preview-first Destroy alone may discard a positively unreferenced quarantine lease. */
  allowStaleLease?: boolean;
  /**
   * Skip observing the remote default for the merge proof. Only a rebuild asks: like a return,
   * it discards whatever the slot's HEAD holds, so an unreachable remote must not keep it.
   */
  skipMergeProof?: boolean;
  /**
   * Refuse while a volume is mounted at or below the slot, or the mount table cannot be read:
   * removal crosses mount points. Unattended removals ask (a rebuild, and a task slot's under
   * Lease-owned slot state); an operator's Destroy, chosen from its preview, does not.
   */
  refuseMounts?: boolean;
}

export type WorktreeRemoveResult =
  | { outcome: "removed" }
  | { outcome: "alreadyRemoved" }
  | { outcome: "refused"; reason: string }
  | { outcome: "conflict"; reason: string }
  | { outcome: "outcomeUnknown"; reason: string };

export interface NativeMaintenanceCandidate {
  poolId: string;
  slotId: string;
  slotVersion: number;
  path: string;
  rightSize: boolean;
  safe: boolean;
  reason: string | null;
}

interface SetupResult {
  ok: boolean;
  reason: string | null;
  outcomeUnknown: boolean;
}

interface ContaminationFinding {
  fingerprint: string;
  reason: string;
  summary: string;
}

interface SweepPolicy {
  mode: "report-only" | "enforce";
  preservePaths: readonly string[];
}

export interface WorktreeManagerDeps {
  storageUnitSink?: StorageUnitSink;
  git: WorktreeGit;
  occupancy: (paths: readonly string[]) => Promise<Map<string, WorktreeOccupancy>>;
  resolvePolicy: (commonDirectory: string) => WorktreePolicy;
  ownerReferenced: (reference: WorktreeOwnerReference) => Promise<boolean>;
  /** Reconciliation's read of a pool root's marker, which tells "absent" from "unreadable". */
  observeMarker: (poolPath: string) => Promise<WorktreePoolMarkerReading>;
  /**
   * `env` is the scrubbed check base with the pool's claim variables on top. The manager
   * builds it and releases its disposable home afterwards.
   */
  runSetup: (argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv) => Promise<SetupResult>;
  /** The scrubbed check base plus these names' values. */
  claimEnvironment: (names: readonly string[]) => Promise<ClaimEnvironment>;
  runClaimStep: (request: ClaimStepRequest) => Promise<ClaimStepResult>;
  /** The blobs recorded at a commit, read from objects, for the claim fingerprint. */
  treeBlobs: (cwd: string, sha: string) => Promise<GitResult<TreeBlob[]>>;
  publishChanged: () => void;
  now: () => number;
  randomId: () => string;
  poolsDirectory: string;
  /** The wait before an owner lookup that threw is tried once more. */
  pause: (ms: number) => Promise<void>;
  /** How long a manual grant acquired in the background waits for its poller. */
  manualPickupWindowMs: number;
  /**
   * The pinned shipped Go files a check slot's contamination scan exempts. The built-in list
   * unless a test pins its own fixture bytes.
   */
  shippedDependencyGo?: readonly ShippedNodePackageGo[];
  inspectCheckInputs?: typeof inspectPooledCheckInputs;
  sweepObservation?: Parameters<typeof sweepIgnored>[1];
  /**
   * Whether another owner, the guarded return of a managed end obligation, must finish this
   * lease's interrupted return. Reconciliation leaves such a slot alone.
   */
  managedReturnPending: (db: DatabaseSync, leaseId: string) => boolean;
  /**
   * Every mount point on the system, which an unattended rebuild checks before it removes a
   * slot. Defaults to the system mount table; a test can model a volume mounted in a slot.
   */
  mountPoints?: () => Promise<string[]>;
}

const DEFAULT_DEPS: WorktreeManagerDeps = {
  managedReturnPending: managedReturnAuthorizedForLease,
  git: new NativeWorktreeGit(),
  occupancy: inspectWorktreeOccupancy,
  resolvePolicy: resolveWorktreePolicy,
  // Focused callers may have no domain tables. Production injects the durable task/check
  // resolver so reconciliation never treats this permissive test seam as authority.
  ownerReferenced: async () => false,
  observeMarker: observeWorktreePoolMarker,
  runSetup: async (argv, cwd, env) => {
    const result = await run(argv[0]!, argv.slice(1), {
      cwd,
      env,
      timeoutMs: 120_000,
      maxBuffer: 64 * 1024,
    });
    const unanswered = unansweredOutcome(result);
    return result.code === 0 && !result.outcomeUnknown && !result.overflowed
      ? { ok: true, reason: null, outcomeUnknown: false }
      : {
          ok: false,
          reason: (unanswered ? `setup ${unanswered}` : result.stderr.trim()) ||
            (result.outcomeUnknown ? "setup outcome could not be proven" : `setup exited ${result.code}`),
          outcomeUnknown: result.outcomeUnknown,
        };
  },
  claimEnvironment,
  runClaimStep,
  treeBlobs: readTreeBlobs,
  publishChanged: () => {},
  now: Date.now,
  randomId: randomUUID,
  poolsDirectory: WORKTREE_POOLS_DIR,
  pause: pauseFor,
  manualPickupWindowMs: MANUAL_PICKUP_WINDOW_MS,
};

type ClaimRun =
  | { kind: "skipped" }
  | { kind: "succeeded" }
  | { kind: "failed"; warning: WorktreeClaimWarning }
  /** The daemon is stopping: nothing is recorded past the write-ahead and nothing is granted. */
  | { kind: "shutdown" }
  /** The write-ahead or its settlement could not be recorded. */
  | { kind: "unrecorded"; reason: string };

/** What `claimDisposableTree` did. */
export type DisposableClaimResult =
  /** The repository has no claim. The tree is used as it is. */
  | { kind: "none" }
  /** The check will return the tree without running its Command. */
  | { kind: "deferred" }
  | { kind: "succeeded" }
  /** A step failed, timed out or was stopped. The tree is proven, but its dependencies are not. */
  | { kind: "failed"; warning: WorktreeClaimWarning; fingerprintPaths: string[] }
  /** The tree cannot be used: the daemon is stopping, or the final proof failed. */
  | { kind: "unproven"; reason: string };

/** The physical Git common directory of a repository, from Git itself, or why it could not be read. */
async function gitCommonDirectory(
  repositoryPath: string,
): Promise<{ ok: true; value: string } | { ok: false; reason: string }> {
  const result = await run(
    "git",
    ["-C", repositoryPath, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { timeoutMs: 15_000 },
  );
  const reported = result.stdout.trim();
  if (result.code !== 0 || result.outcomeUnknown || !reported) {
    return {
      ok: false,
      reason: `git rev-parse --git-common-dir failed: ${bounded(result.stderr.trim() || `exit ${result.code}`)}`,
    };
  }
  try {
    return { ok: true, value: await realpath(reported) };
  } catch (error) {
    return { ok: false, reason: `the common directory ${reported} could not be resolved: ${bounded(String(error))}` };
  }
}

/**
 * Null when a disposable check tree is at exactly `sha`, detached, and clean with untracked
 * files counted, as a slot must be before its grant. Otherwise why not.
 */
async function proveDisposableTree(path: string, sha: string): Promise<string | null> {
  const [head, status, branch] = await Promise.all([
    run("git", ["-C", path, "rev-parse", "HEAD"], { timeoutMs: 15_000 }),
    run("git", ["-C", path, "status", "--porcelain=v1", "--untracked-files=all"], { timeoutMs: 15_000 }),
    run("git", ["-C", path, "symbolic-ref", "--quiet", "HEAD"], { timeoutMs: 15_000 }),
  ]);
  if (head.code !== 0 || head.outcomeUnknown || status.code !== 0 || status.outcomeUnknown || branch.outcomeUnknown) {
    return "the check worktree's state could not be read";
  }
  if (head.stdout.trim() !== sha) return "the check worktree is no longer at its exact commit";
  if (status.stdout.trim() !== "") return "the check worktree failed its cleanliness verification";
  if (branch.code === 0) return "the check worktree has a branch attached";
  return null;
}

/**
 * Make a claim's controller follow its caller's signal, and return the unsubscribe. A signal
 * that is already aborted aborts the claim at once, so a stop requested before the claim
 * registered still lands: its first step sees it and never starts.
 */
function followSignal(signal: AbortSignal | undefined, control: AbortController): () => void {
  if (!signal) return () => {};
  const abort = (): void => control.abort("stopped");
  if (signal.aborted) {
    abort();
    return () => {};
  }
  signal.addEventListener("abort", abort, { once: true });
  return () => signal.removeEventListener("abort", abort);
}

/**
 * Tell a caller its claim is about to run. A hook that throws must not fail a claim, or leave a
 * slot reserved behind it, so its error is logged and dropped.
 */
function notifyClaimStart(onClaimStart: (() => void) | undefined): void {
  try {
    onClaimStart?.();
  } catch (error) {
    console.warn(`[worktrees] claim start hook failed: ${bounded(String(error))}`);
  }
}

const SLOT_OBSERVATION_CONCURRENCY = 8;

/**
 * How long an observation quarantine keeps its own automatic recovery before Lease-owned slot
 * state rebuilds it instead. An observation said nothing about the slot, so a later pass that
 * proves it idle usually recovers it; one still quarantined this long is not going to be.
 */
export const OBSERVATION_REBUILD_AFTER_MS = 30 * 60_000;

/**
 * Why a slot is to be rebuilt under Lease-owned slot state, or null when it is not maintenance's
 * to rebuild. The rebuildable-slot rule, in the parts the row can state:
 *
 * - a quarantined slot, including a legacy uncategorized one, unless env ownership needs review;
 * - never one whose last lease, active or released, was a task: the task's completion archive
 *   is captured first, and `TaskManager.destroyTerminalQuarantines` alone removes those;
 * - an observation quarantine only once it has had `OBSERVATION_REBUILD_AFTER_MS` to recover.
 *
 * The rest of the rule is proved by the removal itself, under the slot lock: an active lease
 * must be one no domain owner references any longer (the stale lease Destroy may clear), and
 * process occupancy must be known and empty. A slot that fails either waits for a later pass.
 */
export function rebuildFinding(slot: WorktreeSlotRow, now: number, taskOwnerGone = false): string | null {
  if (slot.state !== "quarantined") return null;
  // A task's slot waits for its archive, and a manual lease for its operator (`rebuildOutlook`).
  if (rebuildOutlook(slot, taskOwnerGone) !== "rebuild") return null;
  if (slot.quarantineCategory === "observation" && slot.quarantinedAt !== null &&
      now - slot.quarantinedAt < OBSERVATION_REBUILD_AFTER_MS) return null;
  const kind = slot.quarantineCategory === null ? "an uncategorized legacy" : `a ${bounded(slot.quarantineCategory)}`;
  return bounded(`${kind} quarantine: ${slot.quarantineReason ?? "no reason was recorded"}`);
}

/** Maps with at most `limit` callbacks in flight, keeping the input order in the output. */
async function mapBounded<T, R>(items: readonly T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
  const output: R[] = Array.from({ length: items.length });
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next;
      next += 1;
      output[index] = await map(items[index]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return output;
}

function bounded(value: string): string {
  return Buffer.from(value, "utf8").subarray(0, MAX_ERROR_BYTES).toString("utf8");
}

function validOwner(owner: WorktreeOwner): boolean {
  return (
    isWorktreeOwnerKind(owner.kind) &&
    owner.key.length > 0 &&
    Buffer.byteLength(owner.key, "utf8") <= MAX_OWNER_BYTES
  );
}

/**
 * Why a slot whose lease was handed back without a reset is held in quarantine. Shown on its
 * card, so it says what happened and what the operator can do about it.
 */
export const ORPHANED_SLOT_REASON =
  "Git no longer recognizes this slot: its worktree registration is gone, as happens when the main checkout is re-cloned or moved. Destroy removes it.";

const ORPHAN_NOT_PHYSICAL = "orphaned slot path is not its exact physical directory";

export async function pathAbsent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
  }
}

/**
 * `exactSlotPath` compares strings, and every filesystem call resolves each component of the
 * path it is given. A symbolic link anywhere along it would aim a recursive delete outside the
 * pool, so the path must be a real directory that resolves to exactly itself (the same bar
 * `validateResetTarget` holds a reset to).
 */
async function physicalDirectory(path: string): Promise<boolean> {
  try {
    const [stat, physical] = await Promise.all([lstat(path), realpath(path)]);
    return stat.isDirectory() && !stat.isSymbolicLink() && physical === resolve(path);
  } catch {
    return false;
  }
}

function registrationFor(
  registrations: readonly WorktreeRegistration[],
  path: string,
): WorktreeRegistration | null {
  return registrations.find((registration) => registration.path === path) ?? null;
}

function referenceFrom(
  slotId: string,
  leaseId: string | null,
  ownerKind: string | null,
  ownerKey: string | null,
): WorktreeOwnerReference | null | "invalid" {
  const fields = [leaseId, ownerKind, ownerKey];
  if (fields.every((field) => field === null)) return null;
  if (fields.some((field) => field === null)) return "invalid";
  const owner = { kind: ownerKind! as WorktreeOwnerKind, key: ownerKey! };
  if (!leaseId || !validOwner(owner)) return "invalid";
  return {
    slotId,
    leaseId,
    owner,
  };
}

function lastReference(slot: WorktreeSlotRow): WorktreeOwnerReference | null | "invalid" {
  return referenceFrom(
    slot.id,
    slot.lastReleasedLeaseId,
    slot.lastReleasedOwnerKind,
    slot.lastReleasedOwnerKey,
  );
}

function activeReference(slot: WorktreeSlotRow): WorktreeOwnerReference | null | "invalid" {
  return referenceFrom(
    slot.id,
    slot.activeLeaseId,
    slot.activeOwnerKind,
    slot.activeOwnerKey,
  );
}

function exactSlotPath(
  pool: WorktreePoolRow,
  identity: WorktreeRepositoryIdentity,
  slot: WorktreeSlotRow,
): boolean {
  return (
    identity.gitCommonDirectory === pool.gitCommonDirectory &&
    identity.poolPath === pool.poolPath &&
    pathContains(pool.poolPath, slot.path) &&
    slot.path === join(pool.poolPath, String(slot.ordinal), identity.repositoryName)
  );
}

function matchesReturnTarget(checkout: WorktreeInspection, slot: WorktreeSlotRow, pool: WorktreePoolRow, target: string | null): boolean {
  return checkout.path === slot.path && checkout.commonDirectory === pool.gitCommonDirectory &&
    checkout.detached && checkout.head === target;
}

/** Native worktree sweep interval, or null when MISSION_WORKTREE_SWEEP_MS disables it. */
export function worktreeSweepIntervalMs(raw = envVar("WORKTREE_SWEEP_MS")): number | null {
  if (raw === undefined || raw.trim() === "") return DEFAULT_SWEEP_MS;
  const value = Number(raw);
  if (!Number.isFinite(value)) return DEFAULT_SWEEP_MS;
  if (value <= 0) return null;
  return Math.min(Math.max(value, MIN_SWEEP_MS), MAX_SWEEP_MS);
}

/** What a lease under Lease-owned slot state carries from before setup to after the claim. */
interface PreparedLeaseLayer {
  ok: true;
  /** The recorded layer after the heal; null when it was unknown or was just removed. */
  previous: string[] | null;
  /** Configured paths that survived the cleanup before setup and the claim. */
  keptBefore: string[];
  /** The slot's ignored entries just before setup and the claim ran. */
  before: string[];
  /** The env files this lease's copy actually wrote; never recorded as layer. */
  envCopies: string[];
}

/**
 * Whether the slot still holds what its last claim installed, so a matching fingerprint may
 * skip the claim. Without Lease-owned slot state (`layer` null) nothing deletes the install
 * between leases. Under it the prepared layer is the install's proof: an unknown layer was
 * deleted with the lease output, so the claim runs again whatever the fingerprint says.
 */
function installPresent(layer: PreparedLeaseLayer | null): boolean {
  return layer === null || layer.previous !== null;
}

interface ClaimRunOptions {
  control: AbortController;
  onClaimStart: (() => void) | undefined;
  /** The ignored-file sweep's preserved paths; their installed roots must match too. */
  preservePaths?: readonly string[];
  /** From `installPresent`: required, so no call site can fall back to the fingerprint alone. */
  installPresent: boolean;
  workflowCheck: boolean;
}

/**
 * The daemon's single allocator authority for native pooled worktrees. Database state changes
 * are short and synchronous. Pool reservation locks cover only candidate CAS/allocation, while
 * per-slot locks and durable intent states isolate Git/process work to the exact slot.
 * New Git registrations serialize per repository because their metadata directory is shared.
 */
export class WorktreeManager {
  reportCheckoutChange(path: string, reason: StorageReason) {
    storageUnitTouched(path, reason, this.deps.storageUnitSink);
  }

  async removeOrphanedTaskCheckout(
    ref: TaskRepoRef, slotPath: string, expectedDigest: string | undefined,
    occupied: (path: string) => Promise<string | null>, guard: OrphanRemovalGuard,
    /** Automatic worktree cleanup's holding area, in place of the delete. */
    remove?: (path: string, beforeMove?: () => Promise<string | null>) => Promise<void>,
  ) {
    const result = await removeOrphanedTaskCheckout(ref, slotPath, expectedDigest, occupied, guard, remove);
    if (result === "removed") this.reportCheckoutChange(slotPath, "removed");
    return result;
  }

  readonly store: WorktreeStore;
  private readonly deps: WorktreeManagerDeps;
  private readonly db: DatabaseSync;
  private readonly queues = new Map<string, Promise<void>>();
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private maintenance: Promise<void> | null = null;
  private reclaimDomainLeases: () => Promise<void> = async () => {};
  /** Grants protected until their task/check row durably records the random lease ID. */
  private readonly pendingDomainLeases = new Set<string>();
  /** Dependency claims running right now. Maintenance skips their slots; shutdown stops them. */
  readonly claims = new ClaimRegistry();
  /**
   * The last default-branch fingerprint per pool, keyed by the sha and claim it was taken
   * for. A default ref moves only on a fetch, so every observation in between reuses one
   * `ls-tree` instead of reading the whole tree again.
   */
  private readonly defaultFingerprints = new Map<string, { key: string; fingerprint: string | null }>();
  /** Retry suppression is daemon-local; the actual quarantines remain in the store. */
  private readonly recentContamination = new Map<string, {
    slotId: string; ordinal: number; path: string; version: number; expiresAt: number;
  }>();
  private readonly changeBatch = new AsyncLocalStorage<{ pending: boolean }>();
  /**
   * The `warm` owners whose operation is running in this daemon right now. In memory by
   * design: no maintenance operation survives a restart, so startup reconciliation, which runs
   * before anything can add to this, finds every `warm` owner definitely unreferenced.
   */
  private readonly liveWarmOwners = new Set<string>();
  /**
   * Replacement slots being provisioned in the background after a rebuild, one per pool. Kept
   * so a second rebuild in the same pool does not start a second one, and so `stop` waits.
   */
  private readonly replacements = new Map<string, Promise<void>>();

  /**
   * Manual acquires running in the background because their pool has a claim. `make session`
   * polls them through the manual request route.
   */
  readonly manualRequests: ManualAcquireRequests;

  constructor(db: DatabaseSync = openDb(), deps: Partial<WorktreeManagerDeps> = {}) {
    this.db = db;
    this.store = new WorktreeStore(db);
    this.deps = { ...DEFAULT_DEPS, ...deps };
    this.manualRequests = new ManualAcquireRequests(this, {
      now: () => this.deps.now(),
      pickupWindowMs: this.deps.manualPickupWindowMs,
    });
  }

  /**
   * The dependency claim a lease of this repository would run, or null when its pool has none,
   * is disabled, or its policy cannot be read. The manual route asks before it acquires: a pool
   * with a claim is acquired in the background, and one without is answered synchronously.
   */
  poolClaim(repositoryPath: string): WorktreeClaim | null {
    const identity = this.identity(repositoryPath);
    if (!identity) return null;
    try {
      const policy = this.deps.resolvePolicy(identity.gitCommonDirectory);
      return policy.enabled ? policy.claim ?? null : null;
    } catch {
      return null;
    }
  }

  /** Select the reset and cleanup together with the omissions they can guarantee. */
  private returnPolicy(commonDirectory: string, slot: WorktreeSlotRow | null, mode: "release" | "reconcile" = "release") {
    const leaseOwned = leaseOwnedSlotState();
    const sweep = leaseOwned ? undefined : this.sweepPolicy(commonDirectory);
    // Only a fresh release through the exact lease may resume ordinary file cleanup.
    const interrupted = slot?.state === "returning" ? pendingReturnCleanup(slot) : null;
    const progress = interrupted && interrupted !== "invalid" && !Array.isArray(interrupted) ? interrupted : null;
    const pendingSweep = mode === "release" && Array.isArray(interrupted) ? interrupted : null;
    // An interrupted selective reset still needs its saved roots after sweep opt-out.
    const offPreservePaths = pendingSweep && !sweep
      ? this.deps.resolvePolicy(commonDirectory).preservePaths ?? [] : undefined;
    const leaseReset = leaseOwned && slot && (interrupted === null || progress)
      ? this.leasePreservation(commonDirectory) ?? { savedPaths: [] } : undefined;
    // A pending sweep followed by lease-output deletion cannot promise sweep-only omissions.
    const leasePaths = leaseReset?.savedPaths.length ? leaseReset.savedPaths : undefined;
    const preservePaths = leaseOwned ? leasePaths : sweep?.mode === "enforce" ? sweep.preservePaths : offPreservePaths;
    const copies = slot?.leaseEnvCopies;
    const unverifiedEnv = copies === null && (leaseOwned || slot?.quarantineCategory === ENV_COPY_OWNERSHIP_QUARANTINE);
    const retention: Omit<NativeReturnTarget, "sha"> | null = copies === "invalid" || interrupted === "invalid" ? null : {
      ...(preservePaths !== undefined && { preservePaths }),
      ...(leaseReset && { leaseOwned: true }),
      ...(unverifiedEnv ? { envCopies: null } : copies?.length ? { envCopies: copies } : {}),
    };
    return { leaseOwned, leaseReset, sweep, pendingSweep, progress, offPreservePaths, retention };
  }

  private matchesRetentionPlan(plan: NativeReturnTarget, sha: string | null, current: Omit<NativeReturnTarget, "sha"> | null): boolean {
    return current !== null && plan.sha === sha && plan.leaseOwned === current.leaseOwned &&
      JSON.stringify(plan.preservePaths) === JSON.stringify(current.preservePaths) &&
      JSON.stringify(plan.envCopies) === JSON.stringify(current.envCopies);
  }

  /** Access checks can yield while the persisted env record changes without a version bump. */
  private verifiedRetentionReturn(commonDirectory: string, slot: WorktreeSlotRow, leaseId: string, plan: NativeReturnRetention,
    freshTarget?: string) {
    const current = this.store.slot(slot.id);
    if (!current || current.state !== slot.state || current.version !== slot.version || current.activeLeaseId !== leaseId ||
        current.path !== slot.path || current.poolId !== slot.poolId) {
      return null;
    }
    // Fresh opt-out cleanup precedes markReturning, so only the fetched target is available then.
    const target = current.state === "returning" ? current.requestedHeadSha : freshTarget ?? null;
    const { retention } = this.returnPolicy(commonDirectory, current);
    return this.matchesRetentionPlan(plan, target, retention) ? current : null;
  }

  /** Plan the retention archive against the same default commit and roots as release. */
  async retentionReturnTarget(repositoryPath: string, lease?: { leaseId: string; path: string }): Promise<NativeReturnTarget | null> {
    const identity = this.identity(repositoryPath);
    if (!identity) throw new Error("Could not identify retention repository");
    const candidate = lease ? this.store.slotByLeaseId(lease.leaseId) : null;
    const pool = candidate ? this.store.poolForSlot(candidate.id) : null;
    const slot = lease && candidate && candidate.activeLeaseId === lease.leaseId && candidate.path === lease.path &&
      pool?.gitCommonDirectory === identity.gitCommonDirectory && exactSlotPath(pool, identity, candidate) ? candidate : null;
    if (lease && !slot) throw new Error("The active lease no longer matches the checkout");

    const { retention: plan } = this.returnPolicy(identity.gitCommonDirectory, slot);
    if (!plan) throw new Error("The slot has an invalid env copy record");
    if (plan.preservePaths === undefined && plan.envCopies === undefined) return null;
    const returning = slot?.state === "returning" ? slot : null;
    if (returning) {
      if (!returning.requestedHeadSha || !SHA.test(returning.requestedHeadSha)) throw new Error("Interrupted return has no exact target HEAD");
      return { ...plan, sha: returning.requestedHeadSha };
    }
    const target = await this.deps.git.fetchDefaultSha(identity);
    if (!target.ok) throw new Error(target.reason);
    return { ...plan, sha: target.value };
  }

  private async acquireLock(key: string): Promise<() => void> {
    const prior = this.queues.get(key) ?? Promise.resolve();
    let releaseHold!: () => void;
    const hold = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    const tail = prior.catch(() => {}).then(() => hold);
    this.queues.set(key, tail);
    await prior.catch(() => {});
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseHold();
      if (this.queues.get(key) === tail) this.queues.delete(key);
    };
  }

  private async withLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const release = await this.acquireLock(key);
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private withPoolReservation<T>(commonDirectory: string, operation: () => Promise<T>): Promise<T> {
    return this.withLock(`pool:${commonDirectory}`, operation);
  }

  private withSlot<T>(slotId: string, operation: () => Promise<T>): Promise<T> {
    return this.withLock(`slot:${slotId}`, operation);
  }

  private acquireSlotLock(slotId: string): Promise<() => void> {
    return this.acquireLock(`slot:${slotId}`);
  }

  private deliverPublish(publishChanged: () => void = this.deps.publishChanged): void {
    try {
      publishChanged();
    } catch (error) {
      console.warn("[worktrees] change publication failed:", error);
    }
  }

  private publish(): void {
    const batch = this.changeBatch.getStore();
    if (batch) {
      batch.pending = true;
      return;
    }
    this.deliverPublish();
  }

  /** Coalesces every visible mutation in one operator action into one invalidation. */
  async runChangeBatch<T>(
    operation: () => Promise<T>,
    publishOnSuccess = true,
    publishChanged?: () => void,
  ): Promise<T> {
    if (this.changeBatch.getStore()) return operation();
    const batch = { pending: false };
    try {
      const result = await this.changeBatch.run(batch, operation);
      if (publishOnSuccess) batch.pending = true;
      return result;
    } finally {
      if (batch.pending) this.deliverPublish(publishChanged);
    }
  }

  private identity(repositoryPath: string): WorktreeRepositoryIdentity | null {
    return worktreeRepositoryIdentity(repositoryPath, this.deps.poolsDirectory);
  }

  private quarantine(
    slot: WorktreeSlotRow,
    category: WorktreeQuarantineCategory,
    reason: string,
    error: string | null = null,
    resetHead?: string,
  ): boolean {
    try {
      const quarantined = this.store.quarantine(
        slot.id,
        category,
        bounded(reason),
        error ? bounded(error) : null,
        this.deps.now(),
        slot.version,
        // A provisioning reservation was never granted. Drop only that exact reservation
        // in the quarantine CAS; a granted or returning lease still belongs to its owner.
        slot.state === "provisioning" ? slot.activeLeaseId ?? undefined : undefined,
        resetHead,
      );
      if (quarantined) {
        this.logSlot(slot, "quarantined", reason, error);
        this.publish();
        return true;
      }
    } catch (quarantineError) {
      console.error(`[worktrees] could not quarantine slot ${slot.id}:`, quarantineError);
    }
    return false;
  }

  private quarantineGitFailure(slot: WorktreeSlotRow, result: GitResult<unknown>, transition?: string, detail?: string) {
    if (!result.ok && "kind" in result && result.kind === "inventoryFailure") {
      this.quarantine(slot, "observation", result.reason);
    } else if (transition) {
      this.quarantine(slot, "transition", transition, result.ok ? detail : result.reason);
    }
  }

  private sweepPolicy(commonDirectory: string): SweepPolicy | undefined {
    // Lease-owned slot state takes precedence on native slots and deletes lease output whole.
    if (leaseOwnedSlotState()) return undefined;
    const mode = ignoredSweepMode();
    if (mode === "off") return undefined;
    // Swept setup output is rebuilt: a slot the sweep moved files out of runs setup at its next lease.
    return { mode, preservePaths: this.deps.resolvePolicy(commonDirectory).preservePaths ?? [] };
  }

  private sweepPolicyBlocker(commonDirectory: string, expected: SweepPolicy | undefined,
    offPreservePaths?: readonly string[]): string | null {
    try {
      const sameSweep = JSON.stringify(this.sweepPolicy(commonDirectory)) === JSON.stringify(expected);
      if (sameSweep && (offPreservePaths === undefined ||
          JSON.stringify(this.deps.resolvePolicy(commonDirectory).preservePaths ?? []) === JSON.stringify(offPreservePaths))) {
        return null;
      }
    } catch {
      return "Pool sweep policy could not be verified. Retry after checking the saved settings.";
    }
    return "Pool sweep policy changed during preparation. Retry with the saved settings.";
  }

  private inspectIdleInstall(slot: WorktreeSlotRow, pool: WorktreePoolRow) {
    const policy = this.sweepPolicy(pool.gitCommonDirectory);
    const proof = policy?.mode !== "report-only" && !slot.activeLeaseId && slot.returnedInstallProof;
    return this.deps.git.inspect(slot.path, policy?.preservePaths ?? this.leasePreservation(pool.gitCommonDirectory),
      proof ? { expected: proof } : undefined);
  }

  private leasePreservation(commonDirectory: string): LeasePreservation | undefined {
    if (!leaseOwnedSlotState()) return undefined;
    const savedPaths = this.deps.resolvePolicy(commonDirectory).preservePaths;
    return savedPaths?.length ? { savedPaths } : undefined;
  }

  private leaseResetOptions(commonDirectory: string, checkAccess: () => Promise<string | null>, release?: LeasePreservation & {
    envCopies: readonly string[];
    returning: WorktreeSlotRow;
    leaseId: string;
    retainedUnder?: NativeReturnRetention;
    resumeCleanup?: boolean;
  }) {
    const savedPaths = release?.savedPaths ?? this.leasePreservation(commonDirectory)?.savedPaths ?? [];
    const progress = release?.retainedUnder && {
      envCopies: release.returning.leaseEnvCopies === null ? null : [...release.envCopies],
      omittedPaths: [...release.retainedUnder.omittedPaths],
    };
    const checkRetention = () => {
      if (release?.retainedUnder &&
          !this.verifiedRetentionReturn(commonDirectory, release.returning, release.leaseId, release.retainedUnder)) {
        return RETENTION_PLAN_CHANGED;
      }
      return null;
    };
    return {
      savedPaths,
      resumeCleanup: release?.resumeCleanup,
      recordCleanup: release && progress ? () => {
        const { returning } = release;
        if (!this.store.recordReturnCleanup(returning.id, returning.version, { ...progress, phase: "clean" })) {
          throw new Error("lease cleanup progress could not be persisted");
        }
      } : undefined,
      completeCleanup: release && progress ? () => {
        if (!this.store.recordLeaseOutputPending(release.returning.id, release.returning.version, { ...progress, phase: "output" })) {
          throw new Error("completed lease clean could not be recorded");
        }
      } : undefined,
      envCopies: release?.envCopies,
      omittedPaths: release?.retainedUnder?.omittedPaths,
      beforeCheckout: async () => {
        const blocker = await checkAccess();
        if (blocker) return blocker;
        if (!leaseOwnedSlotState() ||
            JSON.stringify(this.leasePreservation(commonDirectory)?.savedPaths ?? []) !== JSON.stringify(savedPaths)) {
          return "Pool preservation policy changed before reset. Retry with the saved settings.";
        }
        return null;
      },
      // Recheck the persisted plan after the index read and again before Git clean.
      checkRetention,
    };
  }

  private resetOptions(slot: WorktreeSlotRow, targetSha: string, policy?: SweepPolicy, omittedPaths?: readonly string[],
    preserveBeforeClean?: SelectiveReset["preserveBeforeClean"],
    cleanupProgress?: Pick<SelectiveReset, "recordCleanup" | "resumeCleanup" | "beforeResumedCleanup"> & {
      offPreservePaths?: readonly string[];
    }) {
    const { offPreservePaths, ...progress } = cleanupProgress ?? {};
    const preservePaths = policy?.preservePaths ?? offPreservePaths;
    if (preservePaths === undefined) {
      if (slot.depsFingerprint && (slot.depsRequireSelectiveReset || slot.returnedInstallProof)) {
        this.store.invalidateClaim(slot.id, slot.version);
      } else if (slot.depsInstalledRoots !== null && slot.depsFingerprint && slot.currentHeadSha !== targetSha) {
        return { invalidateLegacyClaim: () => this.store.invalidateClaim(slot.id, slot.version) };
      }
      return undefined;
    }
    const preserveBeforeCleanOrHold: SelectiveReset["preserveBeforeClean"] = !policy
      ? async () => ({ ok: false, category: "capacity",
        reason: "Pool sweep is off. Save preservation paths for the previously ignored output before retrying cleanup." })
      : preserveBeforeClean;
    return { ...progress, preservePaths, omittedPaths, preserveBeforeClean: preserveBeforeCleanOrHold,
      installedProof: slot.depsInstalledRoots,
      policyBlocker: () => {
        const pool = this.store.poolForSlot(slot.id);
        return pool ? this.sweepPolicyBlocker(pool.gitCommonDirectory, policy, offPreservePaths)
          : "Pool no longer exists. Retry after checking the slot.";
      },
      invalidateClaim: () => { if (slot.depsFingerprint) this.store.invalidateClaim(slot.id, slot.version); } };
  }

  private sweepSlot(slot: WorktreeSlotRow, pool: WorktreePoolRow, sha: string, policy: SweepPolicy,
    attribution: { lease: string | null; owner: string | null; kind: string | null }, phase: "beforeReset" | "afterReset", beforeMove: () => Promise<string | null>, formerlyIgnored?: string[]) {
    const policyBlocker = () => this.sweepPolicyBlocker(pool.gitCommonDirectory, policy);
    return sweepIgnored({ path: slot.path, pool: pool.poolPath, commonDirectory: pool.gitCommonDirectory, sha, preservePaths: policy.preservePaths,
      beforeReset: phase === "beforeReset", formerlyIgnored, reportOnly: policy.mode === "report-only", installedProof: slot.depsInstalledRoots,
      beforeMove: async (installChanged) => {
        const blocker = await beforeMove() ?? policyBlocker();
        if (!blocker && installChanged && slot.depsFingerprint) this.store.invalidateClaim(slot.id, slot.version);
        // Setup output may be among the moved files. Its next lease rebuilds it.
        if (!blocker) this.store.markSetupStale(slot.id);
        return blocker;
      },
      policyBlocker,
      log: (manifest) => this.logSlot(slot, "ignored_sweep", JSON.stringify(attribution), manifest),
    }, this.deps.sweepObservation);
  }

  private async sweepReturnSlot(slot: WorktreeSlotRow, pool: WorktreePoolRow, sha: string,
    policy: SweepPolicy, reference: WorktreeOwnerReference, phase: "beforeReset" | "afterReset", beforeMove: () => Promise<string | null>) {
    const attribution = { lease: reference.leaseId, owner: reference.owner.key, kind: reference.owner.kind };
    const result = await this.sweepSlot(slot, pool, sha, policy, attribution, phase, beforeMove);
    return this.returnSweepRefusal(slot, result, phase);
  }

  private returnSweepRefusal(slot: WorktreeSlotRow, result: Awaited<ReturnType<typeof sweepIgnored>>,
    phase: "beforeReset" | "beforeClean" | "afterReset") {
    if (result.ok) {
      if ("wouldSweep" in result && phase === "beforeClean") {
        return { outcome: "refused", reason: "Report-only sweep found previously ignored residue. Return deferred before cleanup." } as const;
      }
      // Reset can replace an ignored file or install ignore rules that let clean delete it.
      if ("wouldSweep" in result && result.wouldSweep && phase === "beforeReset") {
        return { outcome: "refused", reason: "Report-only sweep found ignored residue. Return deferred before reset." } as const;
      }
      return null;
    }
    if (result.category === "capacity") return { outcome: "refused", reason: result.reason } as const;
    if (result.category === "state") {
      const decision = this.quarantineContamination(slot, result);
      const reason = decision.status === "duplicate"
        ? decision.reason + " Lease return deferred. " + decision.remediation : decision.reason;
      return { outcome: "outcomeUnknown", reason } as const;
    }
    this.quarantine(slot, "observation", result.reason);
    return { outcome: "outcomeUnknown", reason: result.reason } as const;
  }

  /**
   * Why a reserved slot cannot be used, whether it is settled (quarantined or back to available),
   * and whether it was only report-only residue.
   */
  private checkInputRefusal(reservation: WorktreeSlotRow, leaseId: string,
    inputs: Awaited<ReturnType<typeof sweepIgnored | typeof inspectPooledCheckInputs>>, resetHead?: string,
  ): { reason: string; settled: boolean; residue?: true } | null {
    const cancel = (reason: string) => this.cancelledReservation(reservation, leaseId, reason, resetHead);
    if (!inputs.ok) {
      if (inputs.category === "state") {
        const decision = this.quarantineContamination(reservation, inputs, resetHead);
        if (decision.status === "quarantined") return { reason: decision.reason, settled: true };
        return cancel(decision.status === "duplicate"
          ? decision.reason + " Slot not used. " + decision.remediation : decision.reason);
      }
      if (inputs.category === "capacity") return cancel(inputs.reason);
      return this.quarantine(reservation, "observation", inputs.reason, null, resetHead)
        ? { reason: inputs.reason, settled: true }
        : cancel(inputs.reason + " The slot's quarantine could not be confirmed.");
    }
    if ("wouldSweep" in inputs && inputs.wouldSweep) {
      return { ...cancel("Report-only sweep found ignored residue. Slot not used."), residue: true };
    }
    return null;
  }

  private quarantineContamination(slot: WorktreeSlotRow, finding: ContaminationFinding, resetHead?: string) {
    const { fingerprint, reason, summary } = finding;
    const now = this.deps.now();
    const key = `${slot.poolId}:${fingerprint}`;
    for (const [seen, finding] of this.recentContamination) {
      if (finding.expiresAt <= now) this.recentContamination.delete(seen);
    }
    // This lookup and the quarantine CAS run synchronously in the single allocator, so
    // concurrent check scans cannot both quarantine a slot for the same finding.
    const prior = this.recentContamination.get(key);
    if (!prior) {
      const quarantinedReason = reason + " Slot quarantined. Inspect and preserve the artifacts before recovering or destroying the slot.";
      if (this.quarantine(slot, "state", quarantinedReason, null, resetHead)) {
        this.recentContamination.set(key, {
          slotId: slot.id, ordinal: slot.ordinal, path: slot.path, version: slot.version + 1,
          expiresAt: now + CONTAMINATION_WINDOW_MS,
        });
        return { status: "quarantined", reason: quarantinedReason } as const;
      }
      return { status: "unconfirmed", reason: reason + " The slot's quarantine could not be confirmed." } as const;
    }

    const earlier = this.store.slot(prior.slotId);
    const recovery = earlier?.state === "quarantined" && earlier.version === prior.version
      ? " Inspect that slot as well and use Recover once it is safe."
      : " The earlier quarantine has cleared.";
    return { status: "duplicate",
      reason: `Pool contamination in ${slot.path} matches the finding that quarantined slot ${prior.ordinal} (${prior.path}).`,
      remediation: "Inspect and preserve the artifacts in this checkout, then clear the residue before retrying." + recovery + ` Found ${summary}.`,
    } as const;
  }

  /** Cancel an unused reservation; settled when the slot is confirmed back to available. */
  private cancelledReservation(slot: WorktreeSlotRow, leaseId: string, reason: string, resetHead?: string) {
    const cancelled = this.cancelUnusedReservation(slot, leaseId, reason, resetHead);
    return { reason: cancelled, settled: cancelled === reason };
  }

  private cancelUnusedReservation(slot: WorktreeSlotRow, leaseId: string, reason: string, resetHead?: string): string {
    try {
      if (this.store.cancelReservation(slot.id, slot.version, leaseId, this.deps.now(), resetHead)) {
        this.logSlot(slot, "reservation_cancelled", reason);
        this.publish();
        return reason;
      }
    } catch (error) {
      console.error(`[worktrees] could not cancel unused reservation for slot ${slot.id}:`, error);
    }
    return reason + " The slot's reservation could not be confirmed cancelled.";
  }

  private logSlot(slot: WorktreeSlotRow, event: string, reason: string, detail: string | null = null): void {
    console.info(`[worktrees] ${JSON.stringify({ event, poolId: slot.poolId, slotOrdinal: slot.ordinal,
      reason: bounded(reason), detail: detail ? bounded(detail) : null })}`);
  }

  private async occupancy(paths: readonly string[]): Promise<Map<string, WorktreeOccupancy>> {
    try {
      return await this.deps.occupancy(paths);
    } catch (error) {
      const reason = `slot occupancy query failed: ${bounded(String(error))}`;
      return new Map(paths.map((path) => [path, { status: "unknown" as const, reason }]));
    }
  }

  private async releaseBlocker(
    reference: WorktreeOwnerReference,
    path: string,
  ): Promise<string | null> {
    try {
      if (await this.ownerReferenced(reference)) {
        return "domain owner still references this lease";
      }
    } catch (error) {
      return `domain ownership is unknown: ${bounded(String(error))}`;
    }
    return this.occupancyBlocker(path);
  }

  /**
   * A point check before a mutation. Only the process read itself takes the observation
   * lock, so it cannot overlap an inventory observation's Git reads inside this slot; the
   * mutation around it runs unlocked, so a slow removal never holds up a preview.
   */
  private async occupancyBlocker(path: string): Promise<string | null> {
    const occupancy = (await this.withObservation(() => this.occupancy([path]))).get(path);
    if (!occupancy || occupancy.status === "unknown") {
      return occupancy?.status === "unknown" ? occupancy.reason : "slot occupancy is unknown";
    }
    return occupancy.occupants.length > 0
      ? `one or more processes still occupy the worktree: ${describeWorktreeOccupants(occupancy.occupants)}`
      : null;
  }

  /** A domain lookup that throws is tried once more (`observation-retry.ts`) before it is unknown. */
  private async ownerReferenced(reference: WorktreeOwnerReference): Promise<boolean> {
    if (this.pendingDomainLeases.has(reference.leaseId)) return true;
    // A `warm` owner has no domain row: its operation's life in this daemon is its reference.
    if (reference.owner.kind === "warm") return this.liveWarmOwners.has(reference.owner.key);
    try {
      return await this.deps.ownerReferenced(reference);
    } catch (first) {
      await this.deps.pause(OBSERVATION_RETRY_DELAY_MS);
      try {
        return await this.deps.ownerReferenced(reference);
      } catch (second) {
        const text = (error: unknown) => (error instanceof Error ? error.message : String(error));
        throw new Error(bothAttempts(text(first), text(second)));
      }
    }
  }

  /** Whether this `warm` owner's operation is running in this daemon right now. */
  warmOwnerLive(key: string): boolean {
    return this.liveWarmOwners.has(key);
  }

  /** Complete the in-memory handoff after a task/check row durably records this lease. */
  settleDomainLease(leaseId: string): void {
    this.pendingDomainLeases.delete(leaseId);
  }

  private async validateResetTarget(
    pool: WorktreePoolRow,
    identity: WorktreeRepositoryIdentity,
    slot: WorktreeSlotRow,
  ): Promise<GitResult<void>> {
    try {
      const [stat, physical] = await Promise.all([lstat(slot.path), realpath(slot.path)]);
      if (!stat.isDirectory() || stat.isSymbolicLink() || physical !== resolve(slot.path)) {
        return {
          ok: false,
          reason: "slot path is not an exact physical directory",
          outcomeUnknown: false,
        };
      }
    } catch (error) {
      return {
        ok: false,
        reason: `slot path could not be physically verified: ${bounded(String(error))}`,
        outcomeUnknown: false,
      };
    }

    let listed: Awaited<ReturnType<WorktreeGit["list"]>>;
    try {
      listed = await this.deps.git.list(identity);
    } catch (error) {
      return {
        ok: false,
        reason: `Git worktree registrations could not be read: ${bounded(String(error))}`,
        outcomeUnknown: true,
      };
    }
    if (!listed.ok) return listed;
    const registration = registrationFor(listed.value, slot.path);
    if (!registration || registration.bare || registration.locked || registration.prunable) {
      return {
        ok: false,
        reason: "slot has no safe Git worktree registration",
        outcomeUnknown: false,
      };
    }

    let inspected: Awaited<ReturnType<WorktreeGit["inspect"]>>;
    try {
      inspected = await this.deps.git.inspect(slot.path);
    } catch (error) {
      return {
        ok: false,
        reason: `slot Git state could not be inspected: ${bounded(String(error))}`,
        outcomeUnknown: true,
      };
    }
    if (!inspected.ok) return inspected;
    if (
      inspected.value.path !== slot.path ||
      inspected.value.commonDirectory !== pool.gitCommonDirectory
    ) {
      return {
        ok: false,
        reason: "slot is not the registered worktree owned by its native pool",
        outcomeUnknown: false,
      };
    }
    return { ok: true, value: undefined };
  }

  /**
   * Which available slots are idle. State quarantine requires a wrong path or
   * common directory, lease identity an available slot must not carry, an occupant, an unsafe
   * registration, or dirty work. An incomplete preview dependency inventory records observation
   * quarantine for that slot. A general probe that did not answer - the registration list, the
   * process listing, a domain-ownership lookup, or a Git read - is not evidence against any
   * slot, so it only makes that slot ineligible for this screen; `unknown` names why, and the
   * caller defers rather than growing the pool or falling back. A slot whose last owner still
   * references it stays available but is not idle. `head` is the commit each idle slot was
   * observed at.
   */
  private async screenIdleSlots(
    pool: WorktreePoolRow,
    identity: WorktreeRepositoryIdentity,
    available: readonly WorktreeSlotRow[],
  ): Promise<
    | { ok: true; idle: Array<{ slot: WorktreeSlotRow; head: string }>; unknown: string | null }
    | { ok: false; reason: string; outcomeUnknown: true }
  > {
    if (available.length === 0) return { ok: true, idle: [], unknown: null };
    let registrations: Awaited<ReturnType<WorktreeGit["list"]>>;
    try {
      registrations = await this.deps.git.list(identity);
    } catch (error) {
      return { ok: false, reason: `Git registrations could not be read: ${bounded(String(error))}`, outcomeUnknown: true };
    }
    if (!registrations.ok) {
      return { ok: false, reason: `Git registrations could not be read: ${registrations.reason}`, outcomeUnknown: true };
    }
    const occupancy = await this.occupancy(available.map((slot) => slot.path));
    const idle: Array<{ slot: WorktreeSlotRow; head: string }> = [];
    let unknown: string | null = null;
    const unobserved = (reason: string) => {
      unknown ??= bounded(reason);
    };
    for (const slot of available) {
      if (!exactSlotPath(pool, identity, slot)) {
        this.quarantine(slot, "state", "slot path is not the exact path owned by its native pool");
        continue;
      }
      const active = activeReference(slot);
      if (active !== null) {
        this.quarantine(
          slot,
          "state",
          active === "invalid"
            ? "available slot has incomplete active lease identity"
            : "available slot still carries active lease identity",
        );
        continue;
      }
      const priorReference = lastReference(slot);
      if (priorReference === "invalid") {
        this.quarantine(slot, "state", "last-released lease identity is incomplete");
        continue;
      }
      if (priorReference) {
        try {
          if (await this.ownerReferenced(priorReference)) {
            // This is the recoverable release/domain-row crash window. Keep the slot
            // available but ineligible until the exact owner clears its durable row.
            continue;
          }
        } catch (error) {
          unobserved(`last-released domain ownership could not be read: ${String(error)}`);
          continue;
        }
      }
      const observedOccupancy = occupancy.get(slot.path);
      if (!observedOccupancy || observedOccupancy.status === "unknown") {
        // The listing is machine-wide, so this is every slot at once, never one slot's fault.
        unobserved(observedOccupancy?.reason ?? "slot occupancy was not observed");
        continue;
      }
      if (observedOccupancy.occupants.length > 0) {
        this.quarantine(slot, "state", "an available slot has process occupancy");
        continue;
      }
      const registration = registrationFor(registrations.value, slot.path);
      if (!registration || registration.bare || registration.locked || registration.prunable) {
        this.quarantine(slot, "state", "slot has no safe Git worktree registration");
        continue;
      }
      let inspection: Awaited<ReturnType<WorktreeGit["inspect"]>>;
      try {
        inspection = await this.inspectIdleInstall(slot, pool);
      } catch (error) {
        unobserved(`slot Git state could not be inspected: ${String(error)}`);
        continue;
      }
      if (!inspection.ok) {
        this.quarantineGitFailure(slot, inspection);
        unobserved(`slot Git state could not be inspected: ${inspection.reason}`);
        continue;
      }
      if (
        inspection.value.path !== slot.path ||
        inspection.value.commonDirectory !== identity.gitCommonDirectory
      ) {
        this.quarantine(slot, "state", "slot belongs to a different Git common directory");
        continue;
      }
      if (inspection.value.dirty) {
        this.quarantine(slot, "state", "available slot has dirty or untracked work");
        continue;
      }
      idle.push({ slot, head: inspection.value.head });
    }
    return { ok: true, idle, unknown };
  }

  /**
   * Null when no process entered a reserved, formerly available slot. `before` names what the
   * reservation was about to do. An occupant is a positive fact, so the slot is quarantined.
   * An occupancy read that did not answer says nothing about the slot, and nothing has touched
   * it yet, so the reservation is undone and the slot goes back to available as it was
   * screened. Only a reservation that cannot be undone is quarantined, as an unproven
   * transition. Either way the reason comes back, and nothing is granted.
   */
  private async enteredSinceReservation(reservation: WorktreeSlotRow, before: string): Promise<string | null> {
    const fresh = (await this.occupancy([reservation.path])).get(reservation.path);
    if (!fresh || fresh.status === "unknown") {
      const reason = fresh?.status === "unknown" ? fresh.reason : "slot occupancy was not observed";
      const leaseId = reservation.activeLeaseId;
      const cancelled = leaseId !== null
        ? this.store.cancelReservation(reservation.id, reservation.version, leaseId, this.deps.now())
        : null;
      if (cancelled) {
        this.logSlot(reservation, "reservation_cancelled", `slot occupancy became unknown before ${before}`, reason);
        this.publish();
      } else {
        this.quarantine(reservation, "transition", `slot occupancy became unknown before ${before}`, reason);
      }
      return reason;
    }
    if (fresh.occupants.length > 0) {
      const reason = `a process entered the available slot before ${before}`;
      this.quarantine(reservation, "state", reason);
      return reason;
    }
    return null;
  }

  async acquire(input: {
    repositoryPath: string;
    baseSha: string;
    owner: WorktreeOwner;
    /** Protect the grant until its task/check row is durably written. */
    awaitingDomainRecord?: boolean;
    /**
     * Run the pool's dependency claim inside this lease. Task dispatch, check attempts and the
     * background manual acquire ask for it. The synchronous manual acquire, for a pool with no
     * claim, does not.
     */
    runClaim?: boolean;
    /**
     * Told once, synchronously, when the claim's steps are about to run: after the fingerprint
     * check decided they must, before the write-ahead. Never told for a claim that is skipped.
     * A check attempt gives up its check-concurrency slot here, since an install is not a build.
     */
    onClaimStart?: () => void;
    /**
     * The caller's own stop for this lease's claim. The claim follows it from the moment it
     * registers: aborted already, the claim stops before its first step; aborted later, the
     * running step is stopped. Either way it settles as a failed claim and the lease is granted
     * with the warning, as for a Stop. A check attempt passes its run's cancel here.
     */
    signal?: AbortSignal;
    /**
     * Asked once, as the claim registers: true stops it as `signal` would. A task dispatch
     * passes whether its task is cancelled, since a cancel that finished before the claim
     * registered had no claim for `stopTaskClaims` to find.
     */
    abandoned?: () => boolean;
    /**
     * Create a new slot rather than reuse an available one. Only a rebuild's replacement asks:
     * it exists to give back the warm slot the rebuild removed.
     */
    freshSlot?: boolean;
  }): Promise<WorktreeAcquireResult> {
    if (!SHA.test(input.baseSha)) {
      return { outcome: "notAcquired", reason: "baseSha must be a full 40-character commit id" };
    }
    if (!validOwner(input.owner)) {
      return { outcome: "notAcquired", reason: "owner kind/key is invalid or exceeds its bound" };
    }
    const identity = this.identity(input.repositoryPath);
    if (!identity) {
      return { outcome: "notAcquired", reason: "repository ownership cannot be proven" };
    }
    let policy: WorktreePolicy;
    try {
      policy = this.deps.resolvePolicy(identity.gitCommonDirectory);
    } catch (error) {
      return { outcome: "notAcquired", reason: `native worktree policy is invalid: ${bounded(String(error))}` };
    }
    if (!policy.enabled) return { outcome: "notAcquired", reason: "native worktrees are disabled for this repository" };
    const claim = input.runClaim ? policy.claim ?? null : null;
    if (claim && this.claims.stopping) {
      // Not `notAcquired`: a task refused that way falls back to a disposable worktree, and
      // the daemon is going away, not declining this repository.
      return { outcome: "outcomeUnknown", reason: STOPPING_REASON };
    }

    const now = this.deps.now();
    let pool: WorktreePoolRow;
    try {
      pool = this.store.ensurePool({
        id: this.deps.randomId(),
        gitCommonDirectory: identity.gitCommonDirectory,
        mainCheckoutRoot: identity.mainCheckoutRoot,
        poolPath: identity.poolPath,
        now,
      });
      await ensureWorktreePoolMarker(pool.poolPath, pool.id);
    } catch (error) {
      return { outcome: "notAcquired", reason: bounded(String(error)) };
    }

    const screened = input.freshSlot
      ? { ok: true as const, idle: [], unknown: null }
      : await this.screenIdleSlots(
        pool,
        identity,
        this.store.slots(pool.id).filter((slot) => slot.state === "available"),
      );
    if (!screened.ok) return { outcome: "outcomeUnknown", reason: screened.reason };
    const skipped: string[] = [];
    for (;;) {
      const result = await this.acquireCandidate(input, identity, pool, policy, claim, screened);
      if (result.outcome !== "skipSlot") {
        if (result.outcome !== "notAcquired" || !skipped.length) return result;
        // Skipped slots were left unreserved or quarantined. A task falls back to a disposable
        // worktree; a check keeps failing closed rather than running beside a held slot.
        const reason = bounded(`${result.reason}; skipped ${skipped.join("; ")}`);
        return { outcome: input.owner.kind === "task" ? "notAcquired" : "outcomeUnknown", reason };
      }
      skipped.push(result.reason);
    }
  }

  private async acquireCandidate(input: Parameters<WorktreeManager["acquire"]>[0], identity: WorktreeRepositoryIdentity,
    pool: WorktreePoolRow, policy: WorktreePolicy, claim: WorktreeClaim | null,
    screened: { idle: Array<{ slot: WorktreeSlotRow; head: string }>; unknown: string | null },
  ): Promise<WorktreeAcquireResult | { outcome: "skipSlot"; reason: string }> {
    const leaseId = this.deps.randomId();
    let allocation: { reservation: WorktreeSlotRow | null; screenedSlot?: { slot: WorktreeSlotRow; head: string } };
    try {
      allocation = await this.withPoolReservation(identity.gitCommonDirectory, async () => {
        let reservation: WorktreeSlotRow | null = null;
        while (screened.idle.length) {
          const candidate = screened.idle.shift()!;
          reservation = this.store.reserveAvailable({
            slotId: candidate.slot.id,
            version: candidate.slot.version,
            leaseId,
            ownerKind: input.owner.kind,
            ownerKey: input.owner.key,
            requestedHeadSha: input.baseSha,
            now: this.deps.now(),
          });
          if (reservation) return { reservation, screenedSlot: candidate };
        }
        // An unobserved idle slot is not proof that the pool needs more capacity.
        if (screened.unknown !== null) return { reservation: null };
        const slotId = this.deps.randomId();
        reservation = this.store.reserveNew({
          poolId: pool.id,
          maxSlots: policy.maxSlots,
          id: slotId,
          pathForOrdinal: (ordinal) => join(pool.poolPath, String(ordinal), identity.repositoryName),
          leaseId,
          ownerKind: input.owner.kind,
          ownerKey: input.owner.key,
          requestedHeadSha: input.baseSha,
          now: this.deps.now(),
          excludeQuarantined: leaseOwnedSlotState(),
        });
        return { reservation };
      });
    } catch (error) {
      return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
    }
    const { reservation, screenedSlot } = allocation;
    if (!reservation) {
      return screened.unknown !== null
        ? { outcome: "outcomeUnknown", reason: screened.unknown }
        : { outcome: "notAcquired", reason: `native pool capacity ${policy.maxSlots} is exhausted` };
    }
    const created = !screenedSlot;
    // Registered BEFORE the slot lock is taken, in the same synchronous run as the
    // reservation's return: maintenance asks the registry before it queues on a slot lock, so
    // it can never queue behind a claim it did not see.
    const claimControl = claim ? this.claims.register(reservation.id, input.owner, this.deps.now()) : null;
    if (claim && !claimControl) {
      // Shutdown began between the check above and the reservation. Startup quarantines the
      // provisioning reservation; nothing was granted and nothing ran.
      return { outcome: "outcomeUnknown", reason: STOPPING_REASON };
    }
    const unfollow = claimControl ? followSignal(input.signal, claimControl) : () => {};
    if (claimControl && input.abandoned?.()) claimControl.abort("stopped");
    return this.withSlot(reservation.id, async () => {
      try {
        const leaseOwned = leaseOwnedSlotState();
        const sweepPolicy = leaseOwned ? undefined : this.sweepPolicy(pool.gitCommonDirectory);
        // A reused slot is swept before and after its reset for every owner, so debris goes to evidence.
        const preview = created ? undefined : sweepPolicy;
        const attribution = { lease: reservation.lastReleasedLeaseId, owner: reservation.lastReleasedOwnerKey, kind: reservation.lastReleasedOwnerKind };
        // A settled slot can be passed over for other capacity. A task must start, so it passes over
        // any settled slot; a check keeps its one-finding-per-attempt contamination breaker.
        const skipOrFail = (refusal: { reason: string; settled: boolean; residue?: true }) =>
          refusal.settled && (input.owner.kind === "task" || refusal.residue)
          ? { outcome: "skipSlot", reason: `slot ${reservation.ordinal}: ${refusal.reason}` } as const
          : { outcome: "outcomeUnknown", reason: refusal.reason } as const;
        if (screenedSlot) {
          const current = await this.inspectIdleInstall(screenedSlot.slot, pool);
          if (!current.ok) {
            const quarantined = current.kind === "inventoryFailure" &&
              this.quarantine(reservation, "observation", current.reason);
            return { outcome: "outcomeUnknown", reason: quarantined
              ? current.reason
              : this.cancelUnusedReservation(reservation, leaseId, current.reason) };
          }
          if (current.value.dirty || current.value.head !== screenedSlot.head ||
              current.value.path !== reservation.path || current.value.commonDirectory !== pool.gitCommonDirectory) {
            const reason = "idle checkout changed before the reservation could reset it";
            this.quarantine(reservation, "state", reason);
            return { outcome: "outcomeUnknown", reason };
          }
          const entered = await this.enteredSinceReservation(reservation, "reset");
          if (entered) return { outcome: "outcomeUnknown", reason: entered };
          // An abandoned provisioning attempt or an orphan can leave a durable copy record.
          // Clear those copies before any sweep or preservation decision for the next lease.
          const previousCopies = reservation.leaseEnvCopies;
          if (previousCopies !== null) {
            const refusal = await withWorktreeCleanupLock(() => this.cleanLeaseEnvCopies(
              reservation, pool, "delete", () => this.occupancyBlocker(reservation.path), undefined,
            ));
            if (refusal?.outcome === "refused") {
              return { outcome: "outcomeUnknown", reason: this.cancelUnusedReservation(reservation, leaseId, refusal.reason) };
            }
            if (refusal) return refusal;
            if (!this.store.recordLeaseEnvCopies(reservation.id, reservation.version, leaseId, null)) {
              throw new Error("the previous env copy record could not be cleared");
            }
          }
          const inspectInputs = this.deps.inspectCheckInputs ?? inspectPooledCheckInputs;
          const inputs = preview
            ? await this.sweepSlot(reservation, pool, input.baseSha, preview, attribution, "beforeReset", () => this.occupancyBlocker(reservation.path))
            // Lease-owned slot state deletes ignored entries whole, so there is nothing to scan.
            : input.owner.kind === "check" && !leaseOwned
              ? await inspectInputs(reservation.path, this.deps.shippedDependencyGo, { poolId: reservation.poolId })
              : null;
          if (inputs) {
            const refusal = this.checkInputRefusal(reservation, leaseId, inputs);
            if (refusal) return skipOrFail(refusal);
            // The scan can take seconds. Do not reset using the earlier occupancy proof.
            const enteredAfterScan = await this.enteredSinceReservation(reservation, "reset");
            if (enteredAfterScan) return { outcome: "outcomeUnknown", reason: enteredAfterScan };
          }
          const blocker = this.sweepPolicyBlocker(pool.gitCommonDirectory, sweepPolicy);
          if (blocker) return { outcome: "outcomeUnknown", reason: this.cancelUnusedReservation(reservation, leaseId, blocker) };
        }

        const leaseReset = leaseOwned && !created
          ? this.leaseResetOptions(pool.gitCommonDirectory, () => this.occupancyBlocker(reservation.path)) : undefined;
        const mutation: Awaited<ReturnType<WorktreeGit["reset"]>> = created
          // Git can enumerate another add's registration before its commondir is written.
          // Serialize only creation, separately from the short pool reservation lock.
          ? await this.withLock(`git-add:${identity.gitCommonDirectory}`, () =>
              this.deps.git.add(identity, reservation.path, input.baseSha))
          : await this.deps.git.reset(reservation.path, input.baseSha, leaseReset ??
              this.resetOptions(reservation, input.baseSha, sweepPolicy, undefined,
                preview ? entries => this.sweepSlot(reservation, pool, input.baseSha, preview, attribution, "afterReset",
                  () => this.occupancyBlocker(reservation.path), entries) : undefined));
        if (!mutation.ok) {
          if (mutation.kind === "sweepRefused") {
            const refusal = this.checkInputRefusal(reservation, leaseId, mutation.sweep, mutation.beforeCheckout ? undefined : input.baseSha);
            return refusal ? skipOrFail(refusal) : { outcome: "outcomeUnknown", reason: mutation.reason };
          }
          this.quarantineGitFailure(reservation, mutation, created ? "worktree creation failed" : "worktree reset failed");
          return { outcome: "outcomeUnknown", reason: mutation.reason };
        }

        // Reset installs the target's .gitignore files. Its clean leaves newly
        // ignored residue in place, so inventory it before claims, setup or check commands run.
        if (preview) {
          const inputs = await this.sweepSlot(reservation, pool, input.baseSha, preview, attribution, "afterReset",
            () => this.occupancyBlocker(reservation.path));
          const refusal = this.checkInputRefusal(reservation, leaseId, inputs, input.baseSha);
          if (refusal) return skipOrFail(refusal);
        }

        // Lease-owned slot state: delete the last lease's output, heal the layer, then list what
        // the slot holds before setup and the claim run, so only what they produce is recorded.
        let leaseLayer: PreparedLeaseLayer | null = null;
        if (leaseOwned) {
          const prepared = await this.prepareLeaseLayer(reservation, leaseId, created, input.baseSha, pool);
          if (!prepared.ok) return skipOrFail(prepared.refusal);
          leaseLayer = prepared;
        }

        // Setup normally runs once per slot. A sweep that moved files may have taken its output,
        // and an unknown prepared layer was deleted with the lease output, setup's included.
        const setupStale = !created && (this.store.slot(reservation.id)?.setupStale === true ||
          leaseLayer?.previous === null);
        if ((created || setupStale) && policy.setupArgv) {
          // The same base as a claim step, with the union of every name the pool's claim
          // lists. A setup command that relied on an unlisted credential from the daemon's
          // environment no longer receives it.
          const setupEnvironment = await this.deps.claimEnvironment(claimVariableNames(policy.claim));
          const received = setupEnvironment.received
            .map((name) => ({ name, value: String(setupEnvironment.env[name] ?? "") }));
          let setup: SetupResult;
          try {
            setup = await this.deps.runSetup(policy.setupArgv, reservation.path, setupEnvironment.env);
          } finally {
            cleanupAgentSubprocessEnv(setupEnvironment.env);
          }
          if (!setup.ok || setup.outcomeUnknown) {
            // Setup receives every claim variable, so its failure text is redacted like a step's
            // before it is stored as the quarantine reason and shown by the inventory.
            const reason = setup.reason !== null
              ? redactClaimValues(setup.reason, received)
              : setup.outcomeUnknown ? "setup outcome could not be proven" : "setup failed";
            if (setupStale) {
              // A rerun can fail transiently (a registry outage). A slot it left clean stays
              // available and stale, so its next lease retries setup.
              const left = await this.deps.git.inspect(reservation.path,
                sweepPolicy?.preservePaths ?? this.leasePreservation(pool.gitCommonDirectory));
              if (!left.ok) {
                // An unanswered inspection proves nothing about the files; reconciliation can recover it.
                const unanswered = `Setup argv failed on a swept slot and Git could not inspect it afterwards. ${reason}`;
                return skipOrFail({ reason: unanswered, settled: this.quarantine(reservation, "observation", left.reason, reason, input.baseSha) });
              }
              if (!left.value.dirty) {
                return skipOrFail(this.cancelledReservation(reservation, leaseId,
                  `Setup argv failed on a swept slot; it will run again at the slot's next lease. ${reason}`, input.baseSha));
              }
              // Files the failed run left that Git tracks or does not ignore are kept in place.
              const held = `Setup argv failed on a swept slot and left changes Git does not ignore; the slot is held with them. ${reason}`;
              return skipOrFail({ reason: held, settled: this.quarantine(reservation, "state", held, reason, input.baseSha) });
            }
            this.quarantine(
              reservation,
              "transition",
              setup.outcomeUnknown
                ? "operator-authored setup command outcome is unknown"
                : "operator-authored setup command failed",
              reason,
            );
            return { outcome: "outcomeUnknown", reason };
          }
        }

        let claimWarning: WorktreeClaimWarning | undefined;
        if (claim && claimControl) {
          const claimed = await this.claimDependencies(reservation, claim, input.baseSha, {
            control: claimControl,
            onClaimStart: input.onClaimStart,
            preservePaths: sweepPolicy?.preservePaths,
            workflowCheck: input.owner.kind === "check",
            installPresent: installPresent(leaseLayer),
          });
          if (claimed.kind === "shutdown") {
            // Left exactly as the write-ahead left it. Startup finds the slot provisioning with
            // `deps_state = claiming`, quarantines it and marks it interrupted: the same cost a
            // restart during setup has.
            return { outcome: "outcomeUnknown", reason: STOPPED_REASON };
          }
          if (claimed.kind === "unrecorded") {
            this.quarantine(reservation, "transition", "dependency claim state could not be recorded", claimed.reason);
            return { outcome: "outcomeUnknown", reason: claimed.reason };
          }
          if (claimed.kind === "failed") claimWarning = claimed.warning;
        }
        if (leaseLayer) {
          if (claimWarning) await this.discardLeaseLayer(reservation, pool.gitCommonDirectory, leaseLayer);
          else await this.recordLeaseLayer(reservation, pool.gitCommonDirectory, leaseLayer);
        }

        // A claim step that modified a tracked file, or attached a branch, fails this proof and
        // quarantines the slot like any other unproven materialization.
        const inspection = await this.deps.git.inspect(reservation.path,
          sweepPolicy?.preservePaths ?? this.leasePreservation(pool.gitCommonDirectory));
        if (
          !inspection.ok ||
          inspection.value.path !== reservation.path ||
          inspection.value.commonDirectory !== identity.gitCommonDirectory ||
          inspection.value.head !== input.baseSha ||
          inspection.value.dirty ||
          // Independent of `add`/`reset` having reported success. Creation detaches and the
          // pool reset now detaches, but this is the durable proof taken immediately before
          // the grant, so a slot can only be leased attached if BOTH the mutation and this
          // observation are wrong at once. A warm slot left branch-attached by an older
          // build is repaired by that reset and then proved here, on its next use.
          !inspection.value.detached
        ) {
          const reason = inspection.ok
            ? "materialized slot failed path, repository, exact HEAD, cleanliness, or detached-HEAD verification"
            : inspection.reason;
          this.quarantineGitFailure(reservation, inspection, "materialized slot verification failed", reason);
          return { outcome: "outcomeUnknown", reason };
        }
        // Shutdown grants no claimed lease, including one whose claim finished just before it.
        if (claim && this.claims.stopping) return { outcome: "outcomeUnknown", reason: STOPPED_REASON };

        const leased = this.store.finalizeLease(
          reservation.id,
          reservation.version,
          input.baseSha,
          this.deps.now(),
          input.owner.kind === "task" ? checkoutRegistration(reservation.path, identity.gitCommonDirectory) : null,
          inspection.value.hasUntrackedDependencies,
        );
        if (!leased) {
          this.quarantine(reservation, "transition", "lease commit lost its slot compare-and-swap");
          return { outcome: "outcomeUnknown", reason: "lease commit could not be proven" };
        }
        this.reportCheckoutChange(dirname(leased.path), created ? "created" : "reset");
        this.publish();
        if (input.awaitingDomainRecord) this.pendingDomainLeases.add(leaseId);
        return {
          outcome: "acquired",
          lease: {
            slotId: leased.id,
            poolId: pool.id,
            path: leased.path,
            provider: "mission",
            leaseId,
            owner: input.owner,
            baseSha: input.baseSha,
            slotVersion: leased.version,
          },
          ...(claimWarning && claim
            ? { claimWarning, claimFingerprintPaths: [...claim.fingerprintPaths] }
            : {}),
        };
      } catch (error) {
        const reason = bounded(String(error));
        this.quarantine(reservation, "transition", "native worktree materialization outcome is unknown", reason);
        return { outcome: "outcomeUnknown", reason };
      } finally {
        unfollow();
        if (claimControl) this.claims.unregister(reservation.id, claimControl);
      }
    });
  }

  /**
   * Lease-owned slot state, run under the reservation's slot lock right after its reset (or,
   * for a new slot, right after `git worktree add`), in this fixed order:
   *
   * 1. the last lease's output is deleted, keeping the recorded layer and saved preservation paths;
   * 2. the layer is checked. A layer with a missing path is cleared around the saved paths.
   *    A missing or incomplete layer record retires the claim fingerprint that could skip setup;
   * 3. the main checkout's Git-ignored env files are copied in (`provisionEnvFiles`);
   * 4. the slot's ignored entries are listed as `before`.
   *
   * Because env copies arrive before `before`, they are lease output. Provisioning keeps existing
   * files covered by saved preservation rules, including during an upgrade. A copy may replace
   * other files in the prepared layer. Return removes copies (`cleanupEnvCopies`), and a copy
   * never fails a lease.
   *
   * A failure of any other step quarantines through today's categories and is settled like a
   * sweep refusal.
   */
  private async prepareLeaseLayer(reservation: WorktreeSlotRow, leaseId: string, created: boolean, baseSha: string,
    pool: WorktreePoolRow,
  ): Promise<PreparedLeaseLayer | { ok: false; refusal: { reason: string; settled: boolean } }> {
    const refuse = (category: WorktreeQuarantineCategory, reason: string) => ({
      ok: false as const,
      refusal: { reason, settled: this.quarantine(reservation, category, reason, null, baseSha) },
    });
    let previous = created ? null : this.store.slot(reservation.id)?.preparedLayer ?? null;
    let keptBefore: string[] = [];
    const envFiles = await this.leaseEnvFiles(reservation, pool.mainCheckoutRoot);
    if (!created) {
      const failure = await withWorktreeCleanupLock(async () => {
        try {
          keptBefore = await this.configuredPreservation(reservation.path, pool.gitCommonDirectory);
          // The reset and path matching can take a while. Recheck occupancy before deleting.
          const blocker = await this.occupancyBlocker(reservation.path);
          if (blocker) return { ok: false as const, refusal: this.cancelledReservation(reservation, leaseId, blocker, baseSha) };
          const deleted = await deleteLeaseOutput(reservation.path, [...(previous ?? []), ...keptBefore]);
          if (!deleted.ok) return refuse(deleted.category, `Lease output could not be deleted before the lease: ${deleted.reason}`);
          if (deleted.deleted) this.logSlot(reservation, "lease_output_deleted", "before the lease", JSON.stringify({ deleted: deleted.deleted }));
          if (previous !== null && !(await layerIntact(reservation.path, previous))) {
            const removed = await removeLayer(reservation.path, previous, { keep: keptBefore });
            if (!removed.ok) return refuse(removed.category, `An incomplete prepared layer could not be removed: ${removed.reason}`);
            this.logSlot(reservation, "layer_healed", "a recorded prepared layer path was missing; the layer is reinstalled");
            previous = null;
          }
          return null;
        } catch (error) {
          return refuse("observation", `The prepared layer could not be checked: ${bounded(String(error))}`);
        }
      });
      if (failure) return failure;
    }
    if (previous === null && !this.store.clearPreparedLayer(reservation.id, reservation.version)) {
      return refuse("transition", "prepared layer state could not be recorded");
    }
    const envCopies = await this.provisionLeaseEnv(reservation, leaseId, pool.mainCheckoutRoot, {
      layer: previous ?? [], preservedPaths: keptBefore, candidates: envFiles,
    });
    let before: string[];
    try {
      before = await listIgnoredTopLevel(reservation.path);
    } catch (error) {
      return refuse("observation", `The slot's ignored entries could not be listed before setup: ${bounded(String(error))}`);
    }
    return { ok: true, previous, keptBefore, before, envCopies };
  }

  /** Match the saved policy under the cleanup lock, including paths absent from the layer record. */
  private async configuredPreservation(path: string, commonDirectory: string, beforeEnvCleanup?: readonly string[]): Promise<string[]> {
    const globs = this.deps.resolvePolicy(commonDirectory).preservePaths ?? [];
    if (!globs.length) return [];
    return matchPreservedPaths(path, globs,
      [...(beforeEnvCleanup ?? []), ...await listIgnoredTopLevel(path), ...await listOrdinaryTopLevel(path)]);
  }

  /** The main checkout's env files; none, logged, when they cannot be listed. */
  private async leaseEnvFiles(reservation: WorktreeSlotRow, mainCheckoutRoot: string): Promise<string[]> {
    try {
      return await mainCheckoutEnvFiles(mainCheckoutRoot);
    } catch (error) {
      this.logSlot(reservation, "env_provision_failed", "the main checkout's env files could not be listed", bounded(String(error)));
      return [];
    }
  }

  /**
   * Copy the main checkout's current env files into the slot. Only relative paths and counts
   * are logged, never what a file holds. A lease needs a durable record of the paths it wrote.
   */
  private async provisionLeaseEnv(reservation: WorktreeSlotRow, leaseId: string, mainCheckoutRoot: string,
    options: Omit<EnvProvisionOptions, "beforeCopy">): Promise<string[]> {
    const record = (paths: readonly string[]) => {
      if (!this.store.recordLeaseEnvCopies(reservation.id, reservation.version, leaseId, paths)) {
        throw new Error("the env copy paths could not be recorded");
      }
    };
    const provisioned = await provisionEnvFiles(mainCheckoutRoot, reservation.path, {
      ...options,
      beforeCopy: record,
    });
    // A completed reservation lists exactly the copies it wrote, including a known-empty list.
    record(provisioned.copied);
    if (provisioned.copied.length) {
      this.logSlot(reservation, "env_provisioned", `${provisioned.copied.length} env file(s) copied from the main checkout`,
        JSON.stringify({ paths: provisioned.copied }));
    }
    for (const failure of provisioned.failed) {
      this.logSlot(reservation, "env_provision_failed", `${failure.path} was not copied from the main checkout`, failure.reason);
    }
    return provisioned.copied;
  }

  /** Remove or observe the recorded copies under the caller's slot and cleanup locks. */
  private async cleanLeaseEnvCopies(slot: WorktreeSlotRow, pool: WorktreePoolRow, mode: "delete" | "observe",
    recheck: () => Promise<string | null>, retainedUnder: NativeReturnRetention | undefined, freshTarget?: string,
  ): Promise<Extract<WorktreeReleaseResult, { outcome: "refused" | "outcomeUnknown" }> | null> {
    const paths = slot.leaseEnvCopies ?? [];
    if (paths === "invalid") {
      const reason = "The slot has an invalid env copy record";
      this.quarantine(slot, ENV_COPY_OWNERSHIP_QUARANTINE, reason);
      return { outcome: "outcomeUnknown", reason };
    }
    if (!paths.length) return null;
    // Both return policies must still own every copy omitted from the archive.
    const checkRetention = () => {
      if (!retainedUnder) return null;
      const current = slot.activeLeaseId &&
        this.verifiedRetentionReturn(pool.gitCommonDirectory, slot, slot.activeLeaseId, retainedUnder, freshTarget);
      return current ? null : RETENTION_PLAN_CHANGED;
    };
    if (mode === "delete") {
      const blocker = await recheck() ?? checkRetention();
      if (blocker) return { outcome: "refused", reason: blocker };
    }
    const env = await cleanupEnvCopies(slot.path, paths, mode, checkRetention);
    if (env.failed.length) {
      for (const failure of env.failed) {
        this.logSlot(slot, "env_provision_failed", `${failure.path} could not be checked or removed at return`, failure.reason);
      }
      const reason = "Env file copies could not be checked or removed at return";
      this.quarantine(slot, "observation", reason);
      return { outcome: "outcomeUnknown", reason };
    }
    if (env.copies.length) {
      if (mode === "observe") return { outcome: "refused", reason: INTERRUPTED_RETURN_RESIDUE };
      this.logSlot(slot, "env_copies_removed", "env file copies leave with their lease", JSON.stringify({ paths: env.copies }));
    }
    return env.blocker ? { outcome: "refused", reason: env.blocker } : null;
  }

  /** Older leases have no provenance. Neither a matching source nor its absence proves a copy. */
  private async unrecordedEnvRefusal(slot: WorktreeSlotRow): Promise<Extract<WorktreeReleaseResult, { outcome: "refused" }> | null> {
    if (Array.isArray(slot.leaseEnvCopies)) return null;
    let reason: string;
    if (slot.leaseEnvCopies === "invalid") {
      reason = "The slot has an invalid env copy record";
    } else {
      try {
        if (!(await hasUnrecordedEnvFiles(slot.path))) return null;
        reason = "This older lease has untracked env files with unknown ownership. Inspect and preserve them outside the slot before retrying return.";
      } catch {
        reason = "The slot's untracked env files could not be verified. Retry return after checking the checkout.";
      }
    }
    this.quarantine(slot, ENV_COPY_OWNERSHIP_QUARANTINE, reason);
    return { outcome: "refused", reason };
  }

  /** Setup and the claim succeeded, or did not run: record what the slot keeps from now on. */
  private async recordLeaseLayer(reservation: WorktreeSlotRow, commonDirectory: string, layer: PreparedLeaseLayer): Promise<void> {
    try {
      await withWorktreeCleanupLock(async () => {
        const after = await listIgnoredTopLevel(reservation.path);
        const preservePaths = this.deps.resolvePolicy(commonDirectory).preservePaths ?? [];
        // A copy that replaced a layer file is lease output. A candidate that was skipped
        // keeps setup's file, which stays in the layer.
        const next = await nextPreparedLayer(reservation.path, { ...layer, previous: layer.previous ?? [], after, preservePaths });
        if (!this.store.recordPreparedLayer(reservation.id, reservation.version, next)) throw new Error("the slot changed before its layer was recorded");
      });
      this.publish();
    } catch (error) {
      // With an unknown layer the next lease reinstalls, keeping the configured paths.
      console.warn(`[worktrees] prepared layer of ${reservation.path} could not be recorded: ${bounded(String(error))}`);
      this.store.clearPreparedLayer(reservation.id, reservation.version);
    }
  }

  /**
   * The claim failed. Clear the old layer around configured paths and this lease's env copies
   * so the next lease reinstalls. This still grants the lease with its claim warning.
   */
  private async discardLeaseLayer(reservation: WorktreeSlotRow, commonDirectory: string, layer: PreparedLeaseLayer): Promise<void> {
    try {
      await withWorktreeCleanupLock(async () => {
        const keep = await this.configuredPreservation(reservation.path, commonDirectory);
        const removed = await removeLayer(reservation.path, layer.previous ?? [], { keep: [...keep, ...layer.envCopies] });
        if (!removed.ok) throw new Error(removed.reason);
      });
    } catch (error) {
      console.warn(`[worktrees] prepared layer of ${reservation.path} could not be removed after a failed claim: ${bounded(String(error))}`);
    }
    if (!this.store.clearPreparedLayer(reservation.id, reservation.version)) {
      console.warn(`[worktrees] prepared layer of ${reservation.path} could not be cleared after a failed claim`);
    }
    this.publish();
  }

  /**
   * Return under Lease-owned slot state: keep the prepared layer and configured preservation paths.
   * `observe` only refuses when there is something to delete, for a resume whose exclusive
   * access lapsed. A failed deletion quarantines through today's categories.
   */
  private async returnLeaseOutput(returning: WorktreeSlotRow, pool: WorktreePoolRow, reference: WorktreeOwnerReference,
    { mode, retainedUnder }: { mode: "delete" | "observe"; retainedUnder?: NativeReturnRetention },
    recheck: () => Promise<string | null>): Promise<WorktreeReleaseResult | null> {
    const failed = (result: LeaseOutputFailure): WorktreeReleaseResult => {
      this.quarantine(returning, result.category, `Lease output could not be deleted at return: ${result.reason}`);
      return { outcome: "outcomeUnknown", reason: result.reason };
    };
    return withWorktreeCleanupLock(async () => {
      // The returning row predates checkout. Re-read ownership after checkout and after
      // each asynchronous access check before deleting copies or other lease output.
      const verifiedReturn = () => retainedUnder
        ? this.verifiedRetentionReturn(pool.gitCommonDirectory, returning, reference.leaseId, retainedUnder) : returning;
      const checkCleanup = async () => await recheck() ?? (verifiedReturn() ? null : RETENTION_PLAN_CHANGED);
      const verified = verifiedReturn();
      if (!verified) return { outcome: "refused", reason: RETENTION_PLAN_CHANGED };
      const unrecorded = await this.unrecordedEnvRefusal(verified);
      if (unrecorded) return unrecorded;
      const envPaths = verified.leaseEnvCopies ?? [];
      let beforeEnvCleanup: string[] | undefined;
      if (mode === "delete" && Array.isArray(envPaths) && envPaths.length) {
        try {
          beforeEnvCleanup = await listIgnoredTopLevel(returning.path);
        } catch (error) {
          return failed({ ok: false, category: "observation", reason: `The slot's lease output could not be listed: ${bounded(String(error))}` });
        }
      }
      // Copies leave before applying any preservation rule, even when it covers their parent.
      const copyRefusal = await this.cleanLeaseEnvCopies(verified, pool, mode, recheck, retainedUnder);
      if (copyRefusal) return copyRefusal;
      let keep: string[];
      try {
        keep = await this.configuredPreservation(returning.path, pool.gitCommonDirectory, beforeEnvCleanup);
      } catch (error) {
        return failed({ ok: false, category: "observation", reason: `Preserved dependency paths could not be checked: ${bounded(String(error))}` });
      }
      if (retainedUnder && pathsCoveredByPreservation(retainedUnder.omittedPaths, keep).size !== retainedUnder.omittedPaths.length) {
        return { outcome: "refused", reason: "Return cleanup could not verify a path omitted from the archive" };
      }
      const layer = [...(this.store.slot(returning.id)?.preparedLayer ?? []), ...keep];
      if (mode === "observe") {
        const pending = await pendingLeaseOutput(returning.path, layer);
        if (!pending.ok) return failed(pending);
        return pending.paths.length ? { outcome: "refused", reason: INTERRUPTED_RETURN_RESIDUE } : null;
      }
      const blocker = await checkCleanup();
      if (blocker) return { outcome: "refused", reason: blocker };
      const deleted = await deleteLeaseOutput(returning.path, layer, { beforeEnvCleanup });
      if (!deleted.ok) return failed(deleted);
      if (deleted.deleted) {
        this.logSlot(returning, "lease_output_deleted", "at return", JSON.stringify({
          deleted: deleted.deleted, lease: reference.leaseId, owner: reference.owner.key, kind: reference.owner.kind,
        }));
      }
      return null;
    });
  }

  /**
   * Rebuild the layer of an idle slot around its saved preservation paths and forget the
   * claim fingerprint. The slot's next lease runs its setup and claim again.
   */
  async rebuildLayer(slotId: string, expectedVersion: number): Promise<void> {
    await this.withSlot(slotId, async () => {
      if (!leaseOwnedSlotState()) throw new Error("Lease-owned slot state is off");
      const slot = this.store.slot(slotId);
      if (!slot || slot.version !== expectedVersion) throw new Error("the slot changed after the preview");
      if (slot.state !== "available" || slot.activeLeaseId !== null) {
        throw new Error("only an available slot holding no lease can rebuild its layer");
      }
      // The same proof a return needs before it resets: this is the pool's own registered
      // worktree at its exact physical path, so a slot path replaced by a link to some other
      // directory can never aim the removal there.
      const pool = this.store.poolForSlot(slot.id);
      if (!pool) throw new Error("native slot no longer exists");
      const identity = this.identity(pool.mainCheckoutRoot);
      if (!identity || !exactSlotPath(pool, identity, slot)) throw new Error("pool repository identity can no longer be proven");
      if ((await readWorktreePoolMarker(pool.poolPath))?.poolId !== pool.id) {
        throw new Error("native pool marker is missing or does not match");
      }
      const physical = await this.validateResetTarget(pool, identity, slot);
      if (!physical.ok) throw new Error(physical.reason);
      await withWorktreeCleanupLock(async () => {
        const keep = await this.configuredPreservation(slot.path, pool.gitCommonDirectory);
        const blocker = await this.occupancyBlocker(slot.path);
        if (blocker) throw new Error(blocker);
        const removed = await removeLayer(slot.path, slot.preparedLayer ?? [], { keep });
        if (!removed.ok) throw new Error(removed.reason);
        if (!this.store.clearPreparedLayer(slot.id, slot.version)) throw new Error("the slot changed before its layer was cleared");
      });
      this.logSlot(slot, "layer_rebuilt", "the operator cleared the layer around saved paths; the next lease reinstalls it");
      this.publish();
    });
  }

  /**
   * The claim, under the reservation's slot lock. A slot whose recorded fingerprint matches
   * this commit's skips the steps, while the caller reports the install still present. Otherwise one durable write records the intent and clears
   * the fingerprint before anything touches the tree, so a crash anywhere after it leaves
   * nothing for a later lease to trust. Success records `current` with the new fingerprint;
   * failure records `failed` and comes back as a warning, never as a quarantine.
   */
  private async claimDependencies(
    reservation: WorktreeSlotRow,
    claim: WorktreeClaim,
    sha: string,
    { control, onClaimStart, preservePaths, installPresent, workflowCheck }: ClaimRunOptions,
  ): Promise<ClaimRun> {
    const fingerprint = await this.commitFingerprint(reservation.path, claim, sha);
    const recorded = this.store.slot(reservation.id);
    if (
      installPresent &&
      fingerprint !== null &&
      recorded?.depsState === "current" &&
      recorded.depsFingerprint === fingerprint &&
      (preservePaths === undefined ||
        recorded.depsInstalledRoots && recorded.depsInstalledRoots === await installedRootFingerprint(reservation.path, sha, preservePaths))
    ) {
      return { kind: "skipped" };
    }
    // The fingerprint read can outlast check admission. Keep the slot untouched and let
    // CheckRuntime return the pinned lease through its ordinary drain path.
    if (workflowCheck && !liveRun.allowsStart()) return { kind: "skipped" };
    notifyClaimStart(onClaimStart);
    // The whole claim spends one deadline.
    const deadline = this.deps.now() + claim.timeoutMinutes * 60_000;
    if (!this.store.beginClaim(reservation.id, reservation.version, this.deps.now())) {
      return { kind: "unrecorded", reason: "the dependency claim intent could not be recorded" };
    }
    this.publish();
    const settleFailed = (warning: WorktreeClaimWarning): ClaimRun => {
      const settled = this.store.finishClaim(
        reservation.id,
        reservation.version,
        { state: "failed", error: encodeClaimFailure(warning) },
        this.deps.now(),
      );
      if (!settled) return { kind: "unrecorded", reason: "the dependency claim outcome could not be recorded" };
      this.publish();
      const summary = describeClaimFailure(warning).split("\n", 1)[0];
      console.warn(`[worktrees] dependency claim failed in ${reservation.path}: ${summary}`);
      return { kind: "failed", warning };
    };

    const outcome = await runClaimSteps({
      claim,
      cwd: reservation.path,
      signal: control.signal,
      environment: this.deps.claimEnvironment,
      runStep: this.deps.runClaimStep,
      now: this.deps.now,
      deadline,
      // Settings shows the running step and how long it has run. The registry holds it, and a
      // bump per step is what tells the dashboard to read it again.
      onStep: (step) => {
        this.claims.progress(reservation.id, control, step);
        this.publish();
      },
    });
    if (!outcome.ok && this.claims.stopping) return { kind: "shutdown" };
    if (!outcome.ok) return settleFailed(outcome.warning);
    // An empty proof cannot authorize a preview skip. It still identifies an
    // install created under the preview if the next reset uses legacy cleanup.
    const installedRoots = fingerprint && preservePaths
      ? await installedRootFingerprint(reservation.path, sha, preservePaths) ?? ""
      : null;
    const settled = this.store.finishClaim(
      reservation.id,
      reservation.version,
      { state: "current", fingerprint, installedRoots, sha },
      this.deps.now(),
    );
    if (!settled) return { kind: "unrecorded", reason: "the dependency claim outcome could not be recorded" };
    this.publish();
    return { kind: "succeeded" };
  }

  /**
   * The claim's fingerprint at `sha`, read from objects. Null when the claim lists no
   * fingerprint paths or the tree cannot be read: then the steps run, and nothing a later lease
   * could skip on is recorded.
   */
  private async commitFingerprint(cwd: string, claim: WorktreeClaim, sha: string): Promise<string | null> {
    if (claim.fingerprintPaths.length === 0) return null;
    let blobs: GitResult<TreeBlob[]>;
    try {
      blobs = await this.deps.treeBlobs(cwd, sha);
    } catch (error) {
      blobs = { ok: false, reason: bounded(String(error)), outcomeUnknown: true };
    }
    if (blobs.ok) return claimFingerprint(claim, blobs.value);
    console.warn(`[worktrees] claim fingerprint unavailable for ${cwd}: ${blobs.reason}`);
    return null;
  }

  /**
   * A claim's write-ahead with no claim running behind it: the daemon that wrote it is gone.
   * The write already cleared the fingerprint, so nothing can skip on it; this records that the
   * claim was interrupted, and the slot's next claim starts cold. Called under the slot lock on
   * every reconciliation path, the pool-wide failure included, before any quarantine decision.
   */
  private markInterruptedClaim(slot: WorktreeSlotRow, now: number): void {
    if (!isDepsWriteAhead(slot.depsState) || this.claims.has(slot.id)) return;
    if (this.store.markClaimInterrupted(slot.id, now)) this.publish();
  }

  /** Shutdown: stop every running claim and start none. Called before anything else stops. */
  stopClaims(): void {
    this.claims.stopAll();
  }

  /**
   * Stop one running claim, found through the claim registry by its slot and its own id. The
   * step's process group is killed and the claim fails, so its acquire hands the slot over
   * with a warning, as for any failed claim: `deps_state` becomes `failed` and the next claim
   * reruns the steps in place. Null when that claim is no longer running.
   */
  stopClaim(slotId: string, claimId: string): RunningClaim | null {
    const stopped = this.claims.stop(slotId, claimId);
    if (stopped) {
      console.warn(
        `[worktrees] dependency claim stopped in slot ${slotId} (${stopped.owner.kind} ${stopped.owner.key})`,
      );
    }
    return stopped;
  }

  /**
   * Stop every claim a task's dispatch is waiting on, across all of its repositories. Task
   * cancel calls this once the task is cancelled, so the dispatch stops waiting the claim out
   * and tears down as it does for any cancel it notices.
   */
  stopTaskClaims(taskId: string): RunningClaim[] {
    const stopped = this.claims.stopOwned(
      (owner) => owner.kind === "task" && taskOwner(owner.key)?.taskId === taskId,
    );
    for (const claim of stopped) {
      console.warn(`[worktrees] dependency claim stopped in slot ${claim.slotId}: task ${taskId} was cancelled`);
    }
    return stopped;
  }

  /**
   * The claim a task's dispatch is waiting on right now, with the repository position it
   * belongs to, or null. A dispatch provisions its repositories one at a time, so at most one
   * of a task's claims runs at once.
   */
  runningTaskClaim(taskId: string): { claim: RunningClaim; position: number } | null {
    for (const claim of this.claims.list()) {
      if (claim.owner.kind !== "task") continue;
      const owner = taskOwner(claim.owner.key);
      if (owner?.taskId === taskId) return { claim, position: owner.position };
    }
    return null;
  }

  /** The claim running for exactly this owner right now, or null. */
  runningClaimFor(owner: WorktreeOwner): RunningClaim | null {
    return this.claims.list().find((claim) =>
      claim.owner.kind === owner.kind && claim.owner.key === owner.key) ?? null;
  }

  /** Told whenever any claim starts, moves to its next step, or ends. Returns the unsubscribe. */
  onClaimChange(listener: (claim: RunningClaim) => void): () => void {
    return this.claims.subscribe(listener);
  }

  /**
   * The pool's claim, run against a tree the pool does not own: the cold, disposable worktree
   * a check falls back to when the pool refuses it. The same steps, environment, deadline, Stop
   * and shutdown rules as a slot's claim. What it lacks is a slot row, so nothing is recorded
   * about it and nothing durable is written ahead: the tree was created for this one attempt
   * and is removed with it. It is therefore always cold, and always runs every step.
   *
   * Runs whenever the repository's policy carries a claim, whether or not native pooling is
   * enabled for it, since the claim describes the repository's dependencies rather than the
   * pool. It fails closed: a repository whose common directory or policy cannot be read is
   * `unproven`, never `none`, because only a policy that was read and has no claim says the
   * Command may run without one. The common directory comes from the pool's own identity when
   * that resolves, and from Git otherwise, so a repository the pool refuses because its
   * metadata is relocated still finds the claim configured for it.
   */
  async claimDisposableTree(input: {
    repositoryPath: string;
    path: string;
    baseSha: string;
    owner: WorktreeOwner;
    onClaimStart?: () => void;
    /** As for `acquire`: the claim follows it from the moment it registers. */
    signal?: AbortSignal;
  }): Promise<DisposableClaimResult> {
    const pooled = this.identity(input.repositoryPath)?.gitCommonDirectory;
    const commonDirectory = pooled
      ? { ok: true as const, value: pooled }
      : await gitCommonDirectory(input.repositoryPath);
    if (!commonDirectory.ok) {
      return {
        kind: "unproven",
        reason: `the repository's dependency claim could not be looked up: ${commonDirectory.reason}`,
      };
    }
    let claim: WorktreeClaim | null;
    try {
      claim = this.deps.resolvePolicy(commonDirectory.value).claim ?? null;
    } catch (error) {
      return {
        kind: "unproven",
        reason: `the repository's dependency claim could not be looked up: ${bounded(String(error))}`,
      };
    }
    if (!claim) return { kind: "none" };
    if (input.owner.kind === "check" && !liveRun.allowsStart()) return { kind: "deferred" };
    // Keyed by the tree's path, which no slot id can equal. Maintenance and the slot view look
    // only at slot ids, while shutdown and a run cancel find this claim like any other.
    const key = `disposable:${input.path}`;
    const control = this.claims.register(key, input.owner, this.deps.now());
    if (!control) return { kind: "unproven", reason: STOPPING_REASON };
    const unfollow = followSignal(input.signal, control);
    try {
      notifyClaimStart(input.onClaimStart);
      const deadline = this.deps.now() + claim.timeoutMinutes * 60_000;
      const outcome = await runClaimSteps({
        claim,
        cwd: input.path,
        signal: control.signal,
        environment: this.deps.claimEnvironment,
        runStep: this.deps.runClaimStep,
        now: this.deps.now,
        deadline,
        onStep: (step) => this.claims.progress(key, control, step),
      });
      if (!outcome.ok && this.claims.stopping) return { kind: "unproven", reason: STOPPED_REASON };
      if (!outcome.ok) {
        // A failed claim is reported as one, with its tail, even when the step also left the
        // tree dirty: the Command does not run either way, and the tree is removed with the
        // attempt, so the proof below has nothing left to protect.
        const summary = describeClaimFailure(outcome.warning).split("\n", 1)[0];
        console.warn(`[worktrees] dependency claim failed in ${input.path}: ${summary}`);
        return { kind: "failed", warning: outcome.warning, fingerprintPaths: [...claim.fingerprintPaths] };
      }
      // The same proof a slot takes before its grant, asked of Git directly because this tree
      // is not the pool's: a step that rewrote a tracked file, left an untracked file Git does
      // not ignore, moved HEAD or attached a branch has left a tree the Command must not run in.
      const proof = await proveDisposableTree(input.path, input.baseSha);
      if (proof) return { kind: "unproven", reason: `${proof} after its dependency claim` };
      return { kind: "succeeded" };
    } finally {
      unfollow();
      this.claims.unregister(key, control);
    }
  }

  /**
   * Resolve durable consumer identity back to the allocator's full compare-and-swap lease.
   * Task and check rows intentionally persist only the random lease ID; slot/version remain
   * allocator facts and are re-read immediately before release.
   */
  lookupLease(input: {
    leaseId?: string;
    path?: string;
    owner?: WorktreeOwner;
  }): NativeLeaseLookup {
    const slot = input.leaseId
      ? this.store.slotByLeaseId(input.leaseId)
      : input.path
        ? this.store.slotByPath(resolve(input.path))
        : null;
    if (!slot) return { state: "missing" };
    if (input.path && slot.path !== resolve(input.path)) {
      return { state: "mismatch", reason: "lease path no longer matches the native slot" };
    }
    const active = activeReference(slot);
    const released = lastReference(slot);
    if (active === "invalid" || released === "invalid") {
      return { state: "mismatch", reason: "native lease identity is incomplete" };
    }
    const wanted = input.leaseId ?? active?.leaseId;
    const match = active?.leaseId === wanted ? active : released?.leaseId === wanted ? released : null;
    if (!match) return { state: "mismatch", reason: "lease ID is not active or last released" };
    if (
      input.owner &&
      (match.owner.kind !== input.owner.kind || match.owner.key !== input.owner.key)
    ) {
      return { state: "mismatch", reason: "native lease owner no longer matches" };
    }
    const pool = this.store.poolForSlot(slot.id);
    if (!pool) return { state: "mismatch", reason: "native lease pool no longer exists" };
    const baseSha = slot.requestedHeadSha ?? slot.currentHeadSha;
    if (!baseSha || !SHA.test(baseSha)) {
      return { state: "mismatch", reason: "native lease exact commit is unavailable" };
    }
    return {
      state: match === active ? "active" : "released",
      lease: {
        slotId: slot.id,
        poolId: pool.id,
        path: slot.path,
        provider: "mission",
        leaseId: match.leaseId,
        owner: match.owner,
        baseSha,
        slotVersion: slot.version,
      },
    };
  }

  /** Whether this exact lease's slot is mid-return (its reset intent is persisted). */
  returningLease(lease: NativeWorktreeLease): boolean {
    const slot = this.store.slot(lease.slotId);
    return slot?.state === "returning" && slot.activeLeaseId === lease.leaseId && slot.version === lease.slotVersion;
  }

  async release(
    lease: NativeWorktreeLease,
    options: {
      ownerAuthorized?: boolean;
      requireClean?: boolean;
      retainedUnder?: NativeReturnRetention;
      /** Task policy rechecked under the slot lock, after all provider awaits. */
      beforeReset?: () => Promise<string | null>;
      /** Recheck ownership and write exclusion on the reset tree before a fresh or resumed
       * lease-owned return deletes output. Only beforeReset may compare pre-reset activity. */
      beforeLeaseCleanup?: () => Promise<string | null>;
      /**
       * Rechecked after the final Git verification and immediately before the slot is published
       * as available. A blocker leaves the slot `returning` (unavailable) with its verified
       * target, so a later release through the same lease finishes the accounting without
       * another reset.
       */
      beforePublish?: () => Promise<string | null>;
      /** Written in the same transaction that publishes availability. */
      releaseReceipt?: (released: WorktreeSlotRow, db: DatabaseSync) => void;
      /**
       * Resume an interrupted return only when nothing destructive is left: the checkout must
       * already be clean at the recorded target with no pending cleanup and no ignored file to
       * move. For a caller whose write exclusion lapsed between attempts, so nothing establishes
       * what was written to the slot since its reset began.
       */
      accountingOnly?: boolean;
    } = {},
  ): Promise<WorktreeReleaseResult> {
    if (lease.provider !== "mission") return { outcome: "refused", reason: "lease provider is not mission" };
    if (!this.store.poolForSlot(lease.slotId)) return { outcome: "refused", reason: "native slot no longer exists" };
    return this.withSlot(lease.slotId, () => this.releaseLocked(lease, options));
  }

  /** `release`, for a caller that already holds this slot's lock. */
  private async releaseLocked(
    lease: NativeWorktreeLease,
    options: Parameters<WorktreeManager["release"]>[1] = {},
  ): Promise<WorktreeReleaseResult> {
    const pool = this.store.poolForSlot(lease.slotId);
    if (!pool) return { outcome: "refused", reason: "native slot no longer exists" };
    const slot = this.store.slot(lease.slotId);
    if (!slot) return { outcome: "refused", reason: "native slot no longer exists" };
    if (
      slot.lastReleasedLeaseId === lease.leaseId &&
      slot.lastReleasedOwnerKind === lease.owner.kind &&
      slot.lastReleasedOwnerKey === lease.owner.key
    ) {
      return { outcome: "alreadyReleased" };
    }
    // Quarantine blocks reuse, not exact owner-authorized disposal. Destroy first asks
    // the domain owner to release its lease, and every path, marker, registration,
    // process, and Git check below is repeated before the reset intent is persisted.
    // Refusing solely because a prior observation was uncertain made an exact
    // quarantined lease impossible to destroy through the only UI that offers it.
    const resuming = slot.state === "returning";
    if (
      (!resuming && slot.state !== "leased" && slot.state !== "quarantined") ||
      slot.path !== lease.path ||
      pool.id !== lease.poolId ||
      slot.activeLeaseId !== lease.leaseId ||
      slot.activeOwnerKind !== lease.owner.kind ||
      slot.activeOwnerKey !== lease.owner.key ||
      slot.version !== lease.slotVersion
    ) {
      return { outcome: "refused", reason: "slot, lease ID, owner, or observed version no longer matches" };
    }
    const reference = activeReference(slot);
    if (!reference || reference === "invalid") {
      return { outcome: "refused", reason: "active lease identity is incomplete or invalid" };
    }
    const initialBlocker = options.ownerAuthorized
      ? await this.occupancyBlocker(slot.path)
      : await this.releaseBlocker(reference, slot.path);
    if (initialBlocker) return { outcome: "refused", reason: initialBlocker };

    const identity = this.identity(pool.mainCheckoutRoot);
    if (!identity || !exactSlotPath(pool, identity, slot)) {
      return { outcome: "refused", reason: "pool repository identity can no longer be proven" };
    }
    const marker = await readWorktreePoolMarker(pool.poolPath);
    if (marker?.poolId !== pool.id) {
      return { outcome: "refused", reason: "native pool marker is missing or does not match" };
    }
    if (resuming) {
      const safe = await this.validateResetTarget(pool, identity, slot);
      if (!safe.ok) return { outcome: safe.outcomeUnknown ? "outcomeUnknown" : "refused", reason: safe.reason };
      return this.resumeReturning(slot, pool, reference, options);
    }
    if (options.ownerAuthorized && slot.quarantineCategory !== ENV_COPY_OWNERSHIP_QUARANTINE) {
      // A slot Git no longer recognizes can never be reset, so the reset below would refuse
      // forever and pin its owner's lease with it. Release the owner and keep the files.
      const orphaned = await this.orphanEvidence(identity, slot);
      if (orphaned) return this.releaseOrphanedLocked(slot, lease, orphaned, options);
    }
    let target: Awaited<ReturnType<WorktreeGit["fetchDefaultSha"]>>;
    try {
      target = await this.deps.git.fetchDefaultSha(identity);
    } catch (error) {
      return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
    }
    if (!target.ok) {
      return target.outcomeUnknown
        ? { outcome: "outcomeUnknown", reason: target.reason }
        : { outcome: "refused", reason: target.reason };
    }
    const resetTarget = await this.validateResetTarget(pool, identity, slot);
    if (!resetTarget.ok) {
      return resetTarget.outcomeUnknown
        ? { outcome: "outcomeUnknown", reason: resetTarget.reason }
        : { outcome: "refused", reason: resetTarget.reason };
    }
    // Fetch and target validation may take long enough for a process or domain reference
    // to appear. Re-read both immediately before persisting the destructive reset intent.
    const freshBlocker = options.ownerAuthorized
      ? await this.occupancyBlocker(slot.path)
      : await this.releaseBlocker(reference, slot.path);
    if (freshBlocker) return { outcome: "refused", reason: freshBlocker };
    const { leaseOwned, leaseReset, sweep: sweepPolicy, retention } = this.returnPolicy(pool.gitCommonDirectory, slot);
    const expected = options.retainedUnder;
    const envCopies = slot.leaseEnvCopies;
    const recordedCopies = Array.isArray(envCopies) ? envCopies : [];
    if (expected && !this.matchesRetentionPlan(expected, target.value, retention)) {
      return { outcome: "refused", reason: RETENTION_PLAN_CHANGED };
    }
    if (options.requireClean) {
      let clean: Awaited<ReturnType<WorktreeGit["inspect"]>>;
      try {
        clean = await this.deps.git.inspect(slot.path, sweepPolicy?.preservePaths ?? this.leasePreservation(pool.gitCommonDirectory));
      } catch (error) {
        return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
      }
      if (!clean.ok) {
        return clean.outcomeUnknown
          ? { outcome: "outcomeUnknown", reason: clean.reason }
          : { outcome: "refused", reason: clean.reason };
      }
      if (clean.value.dirty) {
        return { outcome: "refused", reason: "manual worktree is dirty" };
      }
    }
    const policyBlocker = await options.beforeReset?.();
    if (policyBlocker) return { outcome: "refused", reason: policyBlocker };
    const checkAccess = () => options.ownerAuthorized
      ? this.occupancyBlocker(slot.path) : this.releaseBlocker(reference, slot.path);
    const recheck = async () => await checkAccess() ?? await options.beforeReset?.() ??
      this.sweepPolicyBlocker(pool.gitCommonDirectory, sweepPolicy);
    if ((leaseOwned || slot.quarantineCategory === ENV_COPY_OWNERSHIP_QUARANTINE) && !Array.isArray(slot.leaseEnvCopies)) {
      const unrecorded = await this.unrecordedEnvRefusal(slot);
      if (unrecorded) return unrecorded;
      const blocker = await recheck();
      if (blocker) return { outcome: "refused", reason: blocker };
    }
    if (!leaseOwned && envCopies !== null) {
      // Opting out changes the slot's return policy, but copies from the existing lease
      // still leave before the legacy sweep can move or preserve them.
      const refusal = await withWorktreeCleanupLock(() =>
        this.cleanLeaseEnvCopies(slot, pool, "delete", recheck, expected, target.value));
      if (refusal) return refusal;
    }
    if (sweepPolicy) {
      const refusal = await this.sweepReturnSlot(slot, pool, target.value, sweepPolicy, reference, "beforeReset", recheck);
      if (refusal) return refusal;
    }
    if (sweepPolicy) {
      const blocker = await recheck();
      if (blocker) return { outcome: "refused", reason: blocker };
    }
    let returning: WorktreeSlotRow | null;
    try {
      returning = this.store.markReturning(slot.id, slot.version, target.value, this.deps.now());
    } catch (error) {
      return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
    }
    if (!returning) return { outcome: "outcomeUnknown", reason: "return intent could not be persisted" };
    let reset: Awaited<ReturnType<WorktreeGit["reset"]>>;
    try {
      const leaseOptions = leaseReset && this.leaseResetOptions(pool.gitCommonDirectory, recheck, {
        ...leaseReset, envCopies: recordedCopies, returning, leaseId: reference.leaseId, retainedUnder: expected,
      });
      const resetOptions = leaseOptions ??
        this.resetOptions(returning, target.value, sweepPolicy, expected?.omittedPaths,
          sweepPolicy ? entries => this.sweepSlot(returning, pool, target.value, sweepPolicy,
            { lease: reference.leaseId, owner: reference.owner.key, kind: reference.owner.kind }, "afterReset", recheck, entries) : undefined,
          { recordCleanup: ignored => {
            if (!this.store.recordReturnCleanup(returning.id, returning.version, ignored)) {
              throw new Error("return cleanup progress could not be persisted");
            }
          } });
      reset = await this.deps.git.reset(slot.path, target.value, expected?.omittedEnvCopies.length
        ? { ...resetOptions, omittedEnvCopies: expected.omittedEnvCopies } : resetOptions);
    } catch (error) {
      const reason = bounded(String(error));
      this.quarantine(returning, "transition", "return reset failed", reason);
      return { outcome: "outcomeUnknown", reason };
    }
    if (!reset.ok) {
      if (reset.kind === "sweepRefused") {
        if (reset.beforeCheckout) {
          if (!this.store.cancelReturnBeforeCheckout(slot, returning.version, this.deps.now())) {
            return { outcome: "outcomeUnknown", reason: "unstarted return could not be cancelled" };
          }
          this.publish();
        }
        return this.returnSweepRefusal(returning, reset.sweep, "beforeClean") ?? { outcome: "outcomeUnknown", reason: reset.reason };
      }
      this.quarantineGitFailure(returning, reset, "return reset failed");
      return { outcome: "outcomeUnknown", reason: reset.reason };
    }
    const beforeLeaseCleanup = options.beforeLeaseCleanup;
    const recheckCleanup = leaseOwned ? async () => {
      if (!beforeLeaseCleanup) return checkAccess();
      // The pre-reset fingerprint can no longer match. Prove the checkout is at the exact
      // reset target before invoking the caller's current-ownership guard in its place.
      const inspected = await this.deps.git.inspect(slot.path, this.leasePreservation(pool.gitCommonDirectory), undefined, recordedCopies);
      if (!inspected.ok) return inspected.reason;
      if (!matchesReturnTarget(inspected.value, slot, pool, target.value) || inspected.value.dirty) {
        return "checkout changed after the return reset";
      }
      return await beforeLeaseCleanup() ?? await checkAccess() ?? this.sweepPolicyBlocker(pool.gitCommonDirectory, sweepPolicy);
    } : recheck;
    return this.finishReturning(returning, pool, target.value, sweepPolicy, reference, recheckCleanup, undefined, undefined, options,
      leaseOwned ? "delete" : undefined);
  }

  /** Finish the persisted return without fetching a newer target or resetting the checkout again. */
  private async resumeReturning(slot: WorktreeSlotRow, pool: WorktreePoolRow, reference: WorktreeOwnerReference,
    request: Parameters<WorktreeManager["release"]>[1] = {},
    authorizeSweep?: () => Promise<string | null>): Promise<WorktreeReleaseResult> {
    const { beforeReset, requireClean, accountingOnly } = request;
    const target = slot.requestedHeadSha;
    const { leaseOwned, leaseReset, sweep: policy, pendingSweep, progress, offPreservePaths, retention } =
      this.returnPolicy(pool.gitCommonDirectory, slot, authorizeSweep ? "reconcile" : "release");
    if (!retention) {
      return { outcome: "refused", reason: "interrupted return has an invalid cleanup inventory or changed env copy record" };
    }
    if (accountingOnly && (pendingSweep || progress)) {
      return { outcome: "refused", reason: "The interrupted reset still has cleanup to run, and exclusive access lapsed since it stopped. The slot stays unavailable and its files are kept." };
    }
    // The write-ahead already passed authorization for this lease. The same domain reference
    // can remain until the caller observes completion; the checkout still has to be empty.
    const occupancy = async () => await this.occupancyBlocker(slot.path) ?? await beforeReset?.() ?? null;
    const leaseClean = progress?.phase === "clean";
    const resumeCleanup = leaseClean || pendingSweep !== null;
    if (progress && (!leaseReset || authorizeSweep || (leaseClean && !beforeReset))) {
      return { outcome: "refused", reason: "An interrupted lease clean needs a fresh retention check under lease-owned slot state" };
    }
    const envCopies = slot.leaseEnvCopies;
    const returningEnvCopies = Array.isArray(envCopies) ? envCopies : undefined;
    // A previously omitted path can become ignored and disappear from a fresh archive.
    // Carry both sets of obligations through Git clean and ignored-output deletion.
    const currentPlan = request.retainedUnder ?? (progress && target
      ? { ...retention, sha: target, omittedPaths: [], omittedEnvCopies: [] } : undefined);
    const retainedUnder = progress && currentPlan ? {
      ...currentPlan, omittedPaths: [...new Set([...progress.omittedPaths, ...currentPlan.omittedPaths])],
    } : currentPlan;
    const options = { ...request, retainedUnder };
    if (retainedUnder && !this.matchesRetentionPlan(retainedUnder, target, retention)) {
      return { outcome: "refused", reason: RETENTION_PLAN_CHANGED };
    }
    // An interrupted checkout can make a recorded copy unignored before the return cleans
    // it up. Allow only those exact untracked files through the pre-cleanup proof.
    const verify = async (allowPendingCleanup = false): Promise<string | null> => {
      const observed = await this.deps.git.inspect(slot.path,
        policy?.preservePaths ?? offPreservePaths ?? this.leasePreservation(pool.gitCommonDirectory), undefined, returningEnvCopies);
      if (!observed.ok) return observed.reason;
      const checkout = observed.value;
      if (!matchesReturnTarget(checkout, slot, pool, target) ||
          (checkout.dirty && !(allowPendingCleanup && !requireClean && checkout.trackedDirty === false))) {
        return "interrupted return failed exact verification";
      }
      // After a resumed clean the archived files are gone. Only the pre-clean
      // check can compare the activity fingerprint against that archive.
      return leaseClean && !allowPendingCleanup ? this.occupancyBlocker(slot.path) : occupancy();
    };
    try {
      if (!target || !SHA.test(target)) return { outcome: "refused", reason: "interrupted return has no exact target HEAD" };
      if (leaseOwned || slot.quarantineCategory === ENV_COPY_OWNERSHIP_QUARANTINE) {
        const unrecorded = await this.unrecordedEnvRefusal(slot);
        if (unrecorded) return unrecorded;
      }
      const blocker = await verify(resumeCleanup);
      if (blocker) return { outcome: "refused", reason: blocker };
      if (progress?.phase === "output" && retainedUnder?.omittedPaths.length) {
        const { protectedPaths } = await leaseResetPreservation(slot.path, leaseReset!.savedPaths, returningEnvCopies ?? []);
        if (pathsCoveredByPreservation(retainedUnder.omittedPaths, protectedPaths).size !== retainedUnder.omittedPaths.length) {
          return { outcome: "refused", reason: "Return cleanup could not verify a path omitted from the archive" };
        }
      }
      if (!leaseOwned && envCopies !== null) {
        const refusal = await withWorktreeCleanupLock(() => this.cleanLeaseEnvCopies(
          slot, pool, accountingOnly ? "observe" : "delete", async () => await authorizeSweep?.() ?? await verify(resumeCleanup),
          retainedUnder,
        ));
        if (refusal) return refusal;
      }
      if (resumeCleanup) {
        const recheck = async () => await verify(true) ?? this.sweepPolicyBlocker(pool.gitCommonDirectory, policy, offPreservePaths);
        const resetOptions = pendingSweep === null
          ? this.leaseResetOptions(pool.gitCommonDirectory, async () => await options.beforeLeaseCleanup?.() ?? await recheck(), {
            ...leaseReset!, returning: slot, leaseId: reference.leaseId, envCopies: returningEnvCopies ?? [],
            retainedUnder, resumeCleanup: true,
          })
          : this.resetOptions(slot, target, policy, retainedUnder?.omittedPaths,
            policy && (entries => this.sweepSlot(slot, pool, target, policy,
              { lease: reference.leaseId, owner: reference.owner.key, kind: reference.owner.kind }, "afterReset", recheck, entries)),
            { resumeCleanup: pendingSweep, beforeResumedCleanup: recheck, offPreservePaths });
        const reset = await this.deps.git.reset(slot.path, target, resetOptions);
        if (!reset.ok) {
          if (reset.kind === "sweepRefused") {
            return this.returnSweepRefusal(slot, reset.sweep, "beforeClean") ?? { outcome: "outcomeUnknown", reason: reset.reason };
          }
          this.quarantineGitFailure(slot, reset, "return cleanup failed");
          return { outcome: "outcomeUnknown", reason: reset.reason };
        }
      }
      const beforeSweep = async () => await authorizeSweep?.() ?? await verify();
      if (accountingOnly && policy) {
        // Observe only: a file written since the reset began must not be moved by this resume.
        const residue = await this.sweepSlot(slot, pool, target, { ...policy, mode: "report-only" },
          { lease: reference.leaseId, owner: reference.owner.key, kind: reference.owner.kind }, "afterReset", beforeSweep);
        if (!residue.ok) return this.returnSweepRefusal(slot, residue, "afterReset") ?? { outcome: "outcomeUnknown", reason: residue.reason };
        if ("wouldSweep" in residue && residue.wouldSweep) {
          return { outcome: "refused", reason: INTERRUPTED_RETURN_RESIDUE };
        }
      }
      // Successful cleanup changes the archive's activity fingerprint itself.
      // Recheck occupancy before committing the return, and require the full
      // guard again if the final sweep still needs to move files.
      const beforeRelease = resumeCleanup ? () => this.occupancyBlocker(slot.path) : occupancy;
      const beforeDelete = async () => await beforeSweep() ?? await options.beforeLeaseCleanup?.() ?? null;
      return await this.finishReturning(slot, pool, target, policy, reference, leaseOwned ? beforeDelete : beforeSweep,
        beforeRelease, offPreservePaths, options,
        // A resume whose exclusive access lapsed may only observe: what appeared since is kept.
        leaseOwned ? accountingOnly ? "observe" : "delete" : undefined);
    } catch (error) {
      return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
    }
  }

  private async finishReturning(returning: WorktreeSlotRow, pool: WorktreePoolRow, target: string,
    sweepPolicy: SweepPolicy | undefined, reference: WorktreeOwnerReference,
    recheck: () => Promise<string | null>, resumeGuard?: () => Promise<string | null>,
    offPreservePaths?: readonly string[],
    publish: Pick<NonNullable<Parameters<WorktreeManager["release"]>[1]>, "beforePublish" | "releaseReceipt" | "retainedUnder"> = {},
    mode?: "delete" | "observe"): Promise<WorktreeReleaseResult> {
    const leaseOutput = mode && { mode, retainedUnder: publish.retainedUnder };
    if (leaseOutput) {
      // Lease-owned slot state: everything ignored outside the prepared layer leaves with the
      // lease, while the returning row still holds it and before the slot is made available.
      // Both policies can be off, so an unchanged sweep policy alone cannot authorize deletion.
      // Check the flag after the caller's last await, for env copies and other output alike.
      const beforeDelete = async () => await recheck() ??
        (leaseOwnedSlotState() ? null : "Lease-owned slot state was turned off during reset. The slot's files are kept.");
      const refusal = await this.returnLeaseOutput(returning, pool, reference, leaseOutput, beforeDelete);
      if (refusal) return refusal;
    }
    if (sweepPolicy) {
      // The reset target can introduce ignore rules. Attribute those files while
      // the returning row still holds the exact lease and before making it available.
      const refusal = await this.sweepReturnSlot(returning, pool, target, sweepPolicy, reference, "afterReset", recheck);
      if (refusal) return refusal;
    }
    let inspected: Awaited<ReturnType<WorktreeGit["inspect"]>>;
    try {
      inspected = await this.deps.git.inspect(returning.path,
        sweepPolicy?.preservePaths ?? offPreservePaths ?? this.leasePreservation(pool.gitCommonDirectory), { capture: true });
    } catch (error) {
      const reason = bounded(String(error));
      this.quarantine(returning, "transition", "return verification failed", reason);
      return { outcome: "outcomeUnknown", reason };
    }
    const policyBlocker = this.sweepPolicyBlocker(pool.gitCommonDirectory, sweepPolicy, offPreservePaths);
    if (policyBlocker) return { outcome: "refused", reason: policyBlocker };
    // Prove detachment here as well as at acquisition so an attached checkout can never sit
    // in the pool looking available.
    if (!inspected.ok || !matchesReturnTarget(inspected.value, returning, pool, target) || inspected.value.dirty) {
      const reason = inspected.ok ? "returned slot failed exact verification" : inspected.reason;
      this.quarantineGitFailure(returning, inspected, resumeGuard && inspected.ok ? reason : "return verification failed", reason);
      return { outcome: "outcomeUnknown", reason };
    }
    if (resumeGuard) {
      const blocker = await resumeGuard() ?? this.sweepPolicyBlocker(pool.gitCommonDirectory, sweepPolicy, offPreservePaths);
      if (blocker) return { outcome: "refused", reason: blocker };
    }
    if (publish.beforePublish) {
      // A guarded caller may defer publication after this point. Record that cleanup is done so
      // its replay finishes the accounting without running the reset's cleanup again.
      if (!this.store.completeReturnCleanup(returning.id, returning.version)) {
        return { outcome: "outcomeUnknown", reason: "verified return cleanup could not be recorded" };
      }
      const unpublished = await publish.beforePublish();
      if (unpublished) return { outcome: "refused", reason: unpublished };
    }
    let available: WorktreeSlotRow | null;
    try {
      available = this.store.completeRelease(
        returning.id,
        returning.version,
        target,
        this.deps.now(),
        inspected.value.returnedInstallProof,
        publish.releaseReceipt,
      );
    } catch (error) {
      return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
    }
    if (!available) return { outcome: "outcomeUnknown", reason: "completed return could not be recorded" };
    this.reportCheckoutChange(dirname(available.path), "released");
    this.logSlot(available, "released", "return reset positively verified");
    this.publish();
    return { outcome: "released" };
  }

  async reconcile(): Promise<void> {
    await this.runChangeBatch(async () => {
      for (const pool of this.store.pools()) {
        await this.reconcilePool(pool);
      }
    }, false);
  }

  /**
   * Remove `<pool>/.seed-staging`, which a daemon from before dependency seeding was removed may
   * have left behind after a crash. It needs none of the pool's Git or marker proofs, because it
   * touches no checkout, and it runs only when the pool's durable directory lies inside this
   * daemon's pools directory and the staging root is a real directory there, never a symlink
   * out of it.
   */
  private async removeLegacySeedStaging(pool: WorktreePoolRow): Promise<void> {
    const root = join(pool.poolPath, LEGACY_SEED_STAGING_DIRECTORY);
    try {
      const stat = await lstat(root).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
        throw error;
      });
      if (!stat?.isDirectory()) return;
      // The pool's durable path is physical (its identity resolves the pools directory's parent),
      // so it is compared with the pools directory spelled the same way.
      const poolsDirectory = join(await realpath(dirname(this.deps.poolsDirectory)), basename(this.deps.poolsDirectory));
      if (!pathContains(poolsDirectory, pool.poolPath) || resolve(pool.poolPath) === poolsDirectory) return;
      if ((await realpath(root)) !== resolve(root)) return;
      await removeTree(root);
    } catch (error) {
      console.warn(`[worktrees] leftover seed staging in ${pool.poolPath} could not be removed: ${bounded(String(error))}`);
    }
  }

  /**
   * Positive evidence, under the caller's slot lock, that the slot is no Git worktree any more:
   * a registration list that answered does not name it, and what is on disk proves it is not
   * one. Any failure is null, which authorizes nothing.
   */
  private async orphanEvidence(
    identity: WorktreeRepositoryIdentity,
    slot: WorktreeSlotRow,
  ): Promise<SlotOrphanEvidence | null> {
    try {
      const listed = await this.deps.git.list(identity);
      if (!listed.ok || registrationFor(listed.value, slot.path)) return null;
    } catch {
      return null;
    }
    return observeSlotOrphan(slot.path);
  }

  private async releaseOrphanedLocked(
    slot: WorktreeSlotRow,
    lease: NativeWorktreeLease,
    orphaned: SlotOrphanEvidence,
    options: Parameters<WorktreeManager["release"]>[1] = {},
  ): Promise<WorktreeReleaseResult> {
    if (orphaned === "unregistered") {
      const blocker = await this.occupancyBlocker(slot.path);
      if (blocker) return { outcome: "refused", reason: blocker };
    }
    const policyBlocker = await options.beforeReset?.();
    if (policyBlocker) return { outcome: "refused", reason: policyBlocker };
    let released: WorktreeSlotRow | null;
    try {
      released = this.store.releaseOrphaned(
        slot.id,
        slot.version,
        { leaseId: lease.leaseId, ownerKind: lease.owner.kind, ownerKey: lease.owner.key },
        ORPHANED_SLOT_REASON,
        this.deps.now(),
      );
    } catch (error) {
      // The write's outcome is unknown after a throw, exactly as on the reset path.
      return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
    }
    if (!released) return { outcome: "outcomeUnknown", reason: "orphaned slot release lost its compare-and-swap" };
    this.logSlot(slot, "orphan_released", "lease released without a reset; the slot's files are kept in quarantine", orphaned);
    this.publish();
    return { outcome: "released" };
  }

  /**
   * `removeSlot` for a slot the registration list positively does not name. Git cannot remove
   * what it does not know, so an `unregistered` directory is deleted here, and only once the
   * operator has acknowledged that nothing in it can be verified. An `absent` slot has nothing
   * on disk and only its row goes.
   */
  private async removeOrphanLocked(
    slot: WorktreeSlotRow,
    allowUnverifiable: boolean,
    [active, prior]: [WorktreeOwnerReference | null, WorktreeOwnerReference | null],
    ownershipBlocker: () => Promise<WorktreeRemoveResult | null>,
    refuseMounts = false,
  ): Promise<WorktreeRemoveResult> {
    const orphaned = await observeSlotOrphan(slot.path);
    if (!orphaned) return { outcome: "refused", reason: "slot has no safe Git worktree registration" };
    if (orphaned === "unregistered") {
      if (refuseMounts) {
        const reason = "Git no longer recognizes this slot, so its env files need operator review before removal";
        this.quarantine(slot, ENV_COPY_OWNERSHIP_QUARANTINE, reason);
        return { outcome: "refused", reason };
      }
      if (!allowUnverifiable) {
        return { outcome: "refused", reason: "Git no longer recognizes this slot, so its files cannot be verified before deletion" };
      }
      if (!(await physicalDirectory(slot.path))) {
        return { outcome: "refused", reason: ORPHAN_NOT_PHYSICAL };
      }
    }
    // Same order as a registered removal: mounts, ownership, then occupancy as the last awaited
    // check, then the store re-proves ownership atomically with the prune intent.
    const mounted = refuseMounts ? await this.mountBlocker(slot.path) : null;
    if (mounted) return { outcome: "refused", reason: mounted };
    const finalOwnershipBlocker = await ownershipBlocker();
    if (finalOwnershipBlocker) return finalOwnershipBlocker;
    if (orphaned === "unregistered") {
      const blocker = await this.occupancyBlocker(slot.path);
      if (blocker) return { outcome: "refused", reason: blocker };
    }
    let pruning: WorktreeSlotRow | null;
    try {
      pruning = this.store.markPruning(slot.id, slot.version, this.deps.now(),
        [active, prior].filter((reference) => reference !== null),
        active
          ? { leaseId: active.leaseId, ownerKind: active.owner.kind, ownerKey: active.owner.key }
          : undefined)?.slot ?? null;
    } catch (error) {
      return { outcome: "outcomeUnknown", reason: `prune ownership transaction failed: ${bounded(String(error))}` };
    }
    if (!pruning) return { outcome: "conflict", reason: "slot or domain ownership changed before prune intent" };
    this.publish();
    if (orphaned === "unregistered") {
      // The occupancy read and the intent write both took time. Prove it once more at the
      // boundary: a `.git` link that reappeared means somebody made it a worktree again.
      if ((await observeSlotOrphan(slot.path)) !== "unregistered") {
        this.quarantine(pruning, "transition", "orphaned slot changed before its removal");
        return { outcome: "outcomeUnknown", reason: "orphaned slot changed before its removal" };
      }
      if (!(await physicalDirectory(slot.path))) {
        this.quarantine(pruning, "transition", ORPHAN_NOT_PHYSICAL);
        return { outcome: "outcomeUnknown", reason: ORPHAN_NOT_PHYSICAL };
      }
      // A process may have entered while those reads awaited. Occupancy is the last awaited
      // check before the delete, as it is everywhere else.
      const occupied = await this.occupancyBlocker(slot.path);
      if (occupied) {
        this.quarantine(pruning, "transition", "orphaned slot was occupied before its removal", occupied);
        return { outcome: "outcomeUnknown", reason: occupied };
      }
      try {
        // Never `fs.rm`: under Electron it cannot delete the `default_app.asar` a checkout with
        // dependencies installed holds, and the slot is quarantined for good. See `removeTree`.
        await removeTree(slot.path, { allowMissing: false });
      } catch (error) {
        this.quarantine(pruning, "transition", "orphaned slot removal failed", bounded(String(error)));
        return { outcome: "outcomeUnknown", reason: `orphaned slot removal failed: ${bounded(String(error))}` };
      }
    }
    // `existsSync` follows links, so a dangling one would read as gone. Only `lstat` answering
    // ENOENT proves nothing is left at the path.
    if (!(await pathAbsent(slot.path))) {
      this.quarantine(pruning, "transition", "orphaned slot removal could not be verified");
      return { outcome: "outcomeUnknown", reason: "orphaned slot removal could not be verified" };
    }
    if (!this.store.removePruned(pruning.id, pruning.version)) {
      return { outcome: "outcomeUnknown", reason: "removed slot row could not be settled" };
    }
    this.reportCheckoutChange(dirname(slot.path), "removed");
    this.logSlot(slot, "orphan_removed", "operator destroyed a slot Git no longer recognizes", orphaned);
    this.publish();
    return { outcome: "removed" };
  }

  /** Read-only proof for the preview. Execution repeats it under the same slot lock. */
  async previewQuarantineRecovery(slotId: string) {
    const release = await this.acquireSlotLock(slotId);
    try {
      const slot = this.store.slot(slotId);
      const pool = slot && this.store.pool(slot.poolId);
      if (!slot || !pool) return null;
      return { slot, ...await this.proveQuarantineRecovery(pool, slot) };
    } finally { release(); }
  }

  /** Called only after WorktreeOperations has claimed and revalidated an operator token. */
  async recoverQuarantineForOperator(slotId: string, expectedVersion: number): Promise<void> {
    const release = await this.acquireSlotLock(slotId);
    try {
      const slot = this.store.slot(slotId);
      const pool = slot && this.store.pool(slot.poolId);
      if (!slot || !pool || slot.version !== expectedVersion) throw new Error("quarantine recovery raced");
      const proof = await this.proveQuarantineRecovery(pool, slot);
      const failed = proof.checks.find((check) => check.status !== "passed");
      if (failed) throw new Error(`${failed.label}: ${failed.detail}`);
      if (!this.store.recoverQuarantinedForOperator(slot.id, slot.version, slot.currentHeadSha!, this.deps.now())) {
        throw new Error("quarantine recovery raced");
      }
      this.logSlot(slot, "quarantine_recovered", "operator authorized recovery; all recovery safety checks passed", slot.quarantineReason);
      this.publish();
    } finally { release(); }
  }

  /** One fail-closed proof shared by automatic and operator recovery; never modifies files. */
  private async proveQuarantineRecovery(pool: WorktreePoolRow, slot: WorktreeSlotRow): Promise<{ checks: WorktreeRecoveryCheck[] }> {
    const checks: WorktreeRecoveryCheck[] = [];
    const check = (label: string, passed: boolean | null, detail: string) => {
      checks.push({ label, status: passed === null ? "unavailable" : passed ? "passed" : "failed", detail });
    };
    check("Quarantine state", slot.state === "quarantined", slot.state === "quarantined" ? "Slot is quarantined" : "slot is not quarantined");
    const identity = this.identity(pool.mainCheckoutRoot);
    const identityValid = !!identity && identity.gitCommonDirectory === pool.gitCommonDirectory && identity.poolPath === pool.poolPath;
    check("Pool identity", identityValid, identityValid ? "Pool identity matches" : "pool repository identity no longer matches its durable row");
    const marker = await this.deps.observeMarker(pool.poolPath);
    const markerValid = marker.kind === "present" && marker.marker.poolId === pool.id;
    check("Pool marker", markerValid, markerValid ? "Pool marker matches" : "pool marker is missing, malformed, unreadable, or belongs to another pool");
    const exact = identityValid && exactSlotPath(pool, identity!, slot);
    check("Exact path", exact, exact ? "Exact native slot path" : "slot path is not the exact path owned by its native pool");
    // Never inspect an unproven path. Dependent checks remain explicitly unavailable.
    let registration: WorktreeRegistration | undefined;
    if (identityValid && markerValid && exact) {
      try {
        const listed = await this.deps.git.list(identity!);
        if (listed.ok) registration = registrationFor(listed.value, slot.path) ?? undefined;
      } catch { /* An unanswered read authorizes nothing. */ }
    }
    const registered = !!registration && !registration.bare && !registration.locked && !registration.prunable && existsSync(slot.path);
    check("Git registration", registered, registered ? "Safe Git registration" : "slot path or safe Git registration is missing or unknown");
    let inspection: Awaited<ReturnType<WorktreeGit["inspect"]>> | null = null;
    if (registered) {
      try { inspection = await this.inspectIdleInstall(slot, pool); } catch { /* Unknown. */ }
    }
    const git = inspection?.ok ? inspection.value : null;
    const matching = git ? git.path === slot.path && git.commonDirectory === pool.gitCommonDirectory : null;
    check("Git common directory", matching, matching ? "Git common directory matches" : "slot belongs to a different Git common directory or Git state is unknown");
    check("Clean tree", git ? !git.dirty : null, git && !git.dirty ? "Slot is clean" : "quarantined slot is dirty or Git state is unknown");
    check("Detached HEAD", git ? git.detached : null, git?.detached ? "HEAD is detached" : "quarantined slot HEAD is attached to a branch or unknown");
    const recorded = git ? !!slot.currentHeadSha && git.head === slot.currentHeadSha : null;
    check("Recorded HEAD", recorded, recorded ? "HEAD equals the allocator's recorded commit" : "quarantined slot HEAD moved from the commit the allocator last recorded");
    let merge: boolean | null = null;
    if (matching && identityValid) {
      try {
        const target = await this.deps.git.observedDefaultSha(identity!);
        if (target.ok) {
          const merged = await this.deps.git.mergedInto(slot.path, target.value, git!.head);
          if (merged.ok) merge = merged.value;
        }
      } catch { /* Unknown. */ }
    }
    check("Merged into remote default", merge, merge ? "HEAD is merged into the observed remote default" : merge === false ? "slot HEAD is not merged into the observed remote default" : "slot merge relationship is unknown");
    const active = activeReference(slot);
    check("No active lease", active === null, active === null ? "No active lease identity" : "quarantined slot still carries active lease identity");
    const prior = lastReference(slot);
    check("Complete release history", prior !== "invalid", prior !== "invalid" ? "Last-released lease identity is complete or absent" : "last-released lease identity is incomplete");
    let referenced: boolean | null = null;
    if (prior !== "invalid") {
      try { referenced = prior ? await this.ownerReferenced(prior) : false; } catch { /* Unknown. */ }
    }
    check("Released owner", referenced === null ? null : !referenced, referenced === false ? "No domain owner references the released lease" : referenced ? "domain owner still references this lease" : "last-released domain ownership is unknown");
    const occupancy = registered ? await this.occupancyBlocker(slot.path) : "slot occupancy was not observed";
    // External Git writes do not advance the durable version. Inspect again at the boundary.
    let final: Awaited<ReturnType<WorktreeGit["inspect"]>> | null = null;
    if (matching) {
      try { final = await this.inspectIdleInstall(slot, pool); } catch { /* Unknown. */ }
    }
    const unchanged = final?.ok ? final.value.path === slot.path && final.value.commonDirectory === pool.gitCommonDirectory &&
      final.value.head === git!.head && !final.value.dirty && final.value.detached : null;
    // The final Git read can outlive the earlier empty process observation. Require an
    // empty observation after it too, while retaining any failure from the earlier check.
    const finalOccupancy = registered ? await this.occupancyBlocker(slot.path) : "slot occupancy was not observed";
    const occupancyFailure = occupancy ?? finalOccupancy;
    check("Process occupancy", registered ? !occupancyFailure : null, occupancyFailure ?? "Process occupancy is known and empty");
    check("Final Git recheck", unchanged, unchanged ? "Git state still matches the proof" : "slot Git state changed after the merge proof or is unknown at recovery");
    return { checks };
  }

  async reconcilePoolById(poolId: string): Promise<boolean> {
    const pool = this.store.pool(poolId);
    if (!pool) return false;
    await this.reconcilePool(pool);
    return true;
  }

  private async reconcilePool(pool: WorktreePoolRow): Promise<void> {
    // First, before any check that can fail the whole pool: staging is what a crash left, and a
    // pool whose identity or marker cannot be proven is exactly the one nobody will clean up.
    await this.removeLegacySeedStaging(pool);
    const now = this.deps.now();
    const identity = this.identity(pool.mainCheckoutRoot);
    const slots = this.store.slots(pool.id);
    // A slot whose claim holds its lock is skipped, never waited on: a claim may run for hours,
    // and maintenance reschedules only once a pass finishes. The next pass retries it.
    const skipped: string[] = [];
    const skipClaiming = (slot: WorktreeSlotRow): boolean => {
      if (!this.claims.has(slot.id)) return false;
      skipped.push(`slot ${slot.ordinal}: skipped while its dependency claim runs`);
      return true;
    };
    // `category` null is a pool-wide observation that did not answer: it proves nothing about
    // any slot, so the pass records why it stopped and leaves every slot's state alone.
    const failPool = async (reason: string, category: WorktreeQuarantineCategory | null) => {
      for (const original of slots) {
        if (skipClaiming(original)) continue;
        const releaseSlot = await this.acquireSlotLock(original.id);
        try {
          const slot = this.store.slot(original.id);
          if (slot) this.markInterruptedClaim(slot, now);
          if (category && slot?.version === original.version && slot.state !== "quarantined") {
            this.quarantine(slot, category, reason);
          }
        } finally {
          releaseSlot();
        }
      }
      this.store.recordReconciliation(pool.id, now, bounded([reason, ...skipped].join("; ")));
    };
    if (
      !identity ||
      identity.gitCommonDirectory !== pool.gitCommonDirectory ||
      identity.poolPath !== pool.poolPath
    ) {
      await failPool("pool repository identity no longer matches its durable row", "state");
      return;
    }
    const marker = await this.deps.observeMarker(pool.poolPath);
    if (marker.kind === "unreadable") {
      // A read that did not answer proves nothing about the pool, exactly like an unreadable
      // registration list below: defer the pass and leave every slot as it is. Nothing is
      // authorized meanwhile - acquisition, return and removal each re-read the marker and
      // refuse a pool whose marker they cannot verify.
      await failPool(`pool marker could not be read: ${bounded(marker.reason)}`, null);
      return;
    }
    if (marker.kind !== "present" || marker.marker.poolId !== pool.id) {
      await failPool("pool marker is missing, malformed, or belongs to another pool", "state");
      return;
    }
    // Lease-owned slot state writes no evidence, so what earlier sweeps left only ages out.
    if (ignoredSweepMode() === "enforce" || leaseOwnedSlotState()) {
      await pruneIgnoredEvidence(pool.poolPath).catch((error) => console.warn("[worktrees] evidence prune failed", error));
    }
    let listed: Awaited<ReturnType<WorktreeGit["list"]>>;
    try {
      listed = await this.deps.git.list(identity);
    } catch (error) {
      await failPool(`Git worktree registrations are unknown: ${bounded(String(error))}`, null);
      return;
    }
    if (!listed.ok) {
      await failPool(`Git worktree registrations are unknown: ${listed.reason}`, null);
      return;
    }
    const occupancy = await this.occupancy(
      slots.filter((slot) => existsSync(slot.path)).map((slot) => slot.path),
    );
    const errors: string[] = [];
    for (const original of slots) {
      if (skipClaiming(original)) continue;
      const releaseSlot = await this.acquireSlotLock(original.id);
      try {
        const current = this.store.slot(original.id);
        if (current) this.markInterruptedClaim(current, now);
        if (!current || current.version !== original.version) continue;
        const slot = current;
        const reject = (category: WorktreeQuarantineCategory, reason: string, detail: string | null = null) => {
          if (slot.state !== "quarantined") this.quarantine(slot, category, reason, detail);
          errors.push(`slot ${slot.ordinal}: ${reason}`);
        };
        if (slot.state === "quarantined") {
          const retiredGoRule = ignoredSweepMode() === "enforce" && legacyGoQuarantine(slot);
          if (!retiredGoRule && !quarantineRecoverable(slot.quarantineCategory)) {
            // Lease-owned slot state: maintenance rebuilds it right after this pass, or the
            // task's archive owns it. Neither needs a person, so neither is an error here.
            if (leaseOwnedSlotState()) continue;
            errors.push(`slot ${slot.ordinal}: ${slot.quarantineCategory === null
              ? "an uncategorized legacy quarantine"
              : `a ${bounded(slot.quarantineCategory)} quarantine`} needs operator action; Reconcile does not recover it`);
            continue;
          }
          const observed = occupancy.get(slot.path);
          if (!observed || observed.status === "unknown" || observed.occupants.length > 0) {
            errors.push(`slot ${slot.ordinal}: slot process occupancy is unknown or occupied`);
            continue;
          }
          const proof = await this.proveQuarantineRecovery(pool, slot);
          const failed = proof.checks.find((check) => check.status !== "passed");
          if (failed) errors.push(`slot ${slot.ordinal}: ${failed.detail}`);
          else if (retiredGoRule && ignoredSweepMode() !== "enforce") {
            errors.push(`slot ${slot.ordinal}: ignored file sweep is disabled or report only`);
          } else if (this.store.recoverQuarantined(slot.id, slot.version, slot.currentHeadSha!, now, retiredGoRule)) {
            this.logSlot(slot, "quarantine_recovered", "all recovery safety checks passed",
              retiredGoRule ? "retired ignored Go scan" : slot.quarantineReason);
            this.publish();
          } else errors.push(`slot ${slot.ordinal}: quarantine recovery raced`);
          continue;
        }
        if (!WORKTREE_SLOT_STATES.includes(slot.state as (typeof WORKTREE_SLOT_STATES)[number])) {
          reject("state", `unknown append-only slot state ${JSON.stringify(slot.state)}`);
          continue;
        }
        if (!exactSlotPath(pool, identity, slot)) {
          reject("state", "slot path is not the exact path owned by its native pool");
          continue;
        }
        const registration = registrationFor(listed.value, slot.path);
        if (slot.state === "pruning" && !registration) {
          if (!(await pathAbsent(slot.path))) {
            reject("state", "Git registration was removed but checkout files remain; inspect the files and use explicit Destroy to remove the unregistered checkout");
            continue;
          }
          if (!this.store.removePruned(slot.id, slot.version)) errors.push(`slot ${slot.ordinal}: prune completion raced`);
          else {
            this.reportCheckoutChange(dirname(slot.path), "removed");
            this.publish();
          }
          continue;
        }
        if (!existsSync(slot.path) || !registration) {
          reject("state", "slot path or Git registration is missing");
          continue;
        }
        if (registration.bare || registration.locked || registration.prunable) {
          reject("state", "slot Git registration is bare, locked, or prunable");
          continue;
        }
        let inspection: Awaited<ReturnType<WorktreeGit["inspect"]>>;
        try {
          inspection = await this.inspectIdleInstall(slot, pool);
        } catch (error) {
          reject("observation", "slot Git state is unknown", String(error));
          continue;
        }
        if (!inspection.ok) {
          reject("observation", "slot Git state is unknown", inspection.reason);
          continue;
        }
        if (
          inspection.value.path !== slot.path ||
          inspection.value.commonDirectory !== pool.gitCommonDirectory
        ) {
          reject("state", "slot belongs to a different Git common directory");
          continue;
        }
        const observedOccupancy = occupancy.get(slot.path) ?? {
          status: "unknown" as const,
          reason: "slot occupancy was not observed",
        };
        if (observedOccupancy.status === "unknown") {
          // An unavailable observer cannot prove a slot unsafe. Keep its durable state and
          // lease version, but do not recover it or complete any pending mutation this pass.
          errors.push(`slot ${slot.ordinal}: slot process occupancy is unknown: ${observedOccupancy.reason}`);
          continue;
        }

        if (slot.state === "provisioning") {
          if (leaseOwnedSlotState()) {
            const unrecorded = await this.unrecordedEnvRefusal(slot);
            if (unrecorded) {
              errors.push(`slot ${slot.ordinal}: ${unrecorded.reason}`);
              continue;
            }
          }
          reject("transition", INTERRUPTED_PROVISIONING);
          continue;
        }
        if (slot.state === "pruning") {
          reject("transition", "startup found an interrupted prune with filesystem state still present");
          continue;
        }
        if (slot.state === "returning") {
          // A managed end obligation's return publishes availability with its release receipt,
          // under its own guards and mode check. Leave that slot to its coordinator.
          if (slot.activeLeaseId && this.deps.managedReturnPending(this.db, slot.activeLeaseId)) {
            errors.push(`slot ${slot.ordinal}: interrupted managed return waits for its guarded replay`);
            continue;
          }
          if (leaseOwnedSlotState() && inspection.value.dirty) {
            // A return started before the upgrade can already contain unignored env files.
            // Hold them before the dirty-checkout branch can schedule a rebuild.
            const unrecorded = await this.unrecordedEnvRefusal(slot);
            if (unrecorded) {
              errors.push(`slot ${slot.ordinal}: ${unrecorded.reason}`);
              continue;
            }
          }
          const returningReference = activeReference(slot);
          if (!returningReference || returningReference === "invalid") {
            reject("state", "interrupted return has incomplete active lease identity");
            continue;
          }
          if (!inspection.value.detached) {
            reject("transition", "interrupted return is attached to a branch");
            continue;
          }
          if (!slot.requestedHeadSha || inspection.value.head !== slot.requestedHeadSha) {
            reject("transition", "interrupted return did not reach its requested exact HEAD");
            continue;
          }
          if (inspection.value.dirty) {
            if (inspection.value.trackedDirty === false && (slot.returnCleanupIgnored !== null ||
                (Array.isArray(slot.leaseEnvCopies) && slot.leaseEnvCopies.length > 0))) {
              errors.push(`slot ${slot.ordinal}: interrupted cleanup needs a fresh release for the exact lease`);
            } else {
              reject("state", "interrupted return is dirty");
            }
            continue;
          }
          const resumed = await this.resumeReturning(slot, pool, returningReference, undefined, async () => {
            return await this.ownerReferenced(returningReference)
              ? "a referenced return with pending sweep output needs an owner-authorized retry"
              : null;
          });
          if (resumed.outcome !== "released" && resumed.outcome !== "alreadyReleased") {
            errors.push(`slot ${slot.ordinal}: ${resumed.reason}`);
          }
          continue;
        }
        if (slot.state === "available") {
          const active = activeReference(slot);
          if (active !== null) {
            reject(
              "state",
              active === "invalid"
                ? "available slot has incomplete active lease identity"
                : "available slot still carries active lease identity",
            );
            continue;
          }
          if (observedOccupancy.occupants.length > 0 || inspection.value.dirty) {
            reject("state", "available slot is occupied or dirty");
            continue;
          }
          if (slot.currentHeadSha && slot.currentHeadSha !== inspection.value.head) {
            // One inconsistent observation is not a durable state fact. Confirm under
            // the same slot lock, without replacing the allocator's recorded HEAD.
            const detail = `recorded=${slot.currentHeadSha}; observed=${inspection.value.head}`;
            let confirmation: Awaited<ReturnType<WorktreeGit["inspect"]>>;
            try {
              confirmation = await this.inspectIdleInstall(slot, pool);
            } catch (error) {
              reject("observation", "available slot HEAD mismatch could not be confirmed", `${detail}; confirmation failed: ${String(error)}`);
              continue;
            }
            if (!confirmation.ok) {
              reject("observation", "available slot HEAD mismatch could not be confirmed", `${detail}; confirmation failed: ${confirmation.reason}`);
              continue;
            }
            const confirmedDetail = `${detail}; confirmed=${confirmation.value.head}`;
            if (
              confirmation.value.path !== slot.path ||
              confirmation.value.commonDirectory !== pool.gitCommonDirectory
            ) {
              reject("observation", "available slot HEAD mismatch could not be confirmed", `${confirmedDetail}; confirmation repository identity did not match`);
              continue;
            }
            if (confirmation.value.head !== inspection.value.head) {
              reject("observation", "available slot HEAD observations disagree", confirmedDetail);
              continue;
            }
            reject("state", "available slot HEAD moved outside an allocator transition", confirmedDetail);
            continue;
          }
          const prior = lastReference(slot);
          if (prior === "invalid") {
            reject("state", "last-released lease identity is incomplete");
            continue;
          }
          try {
            if (prior && (await this.ownerReferenced(prior))) {
              // Release completed before the domain row cleared. Preserve this exact,
              // idempotently releasable state while keeping it unavailable to acquisition.
              this.store.updateObserved(slot.id, inspection.value.head, null, now);
              continue;
            }
          } catch (error) {
            reject("observation", "last-released domain ownership is unknown", String(error));
            continue;
          }
          this.store.updateObserved(slot.id, inspection.value.head, null, now);
          continue;
        }

        // A valid active lease can legitimately be dirty and occupied after restart. Exact
        // durable owner identity keeps it leased; a stale reference is quarantined, while
        // an unknown occupancy scan defers the pass. This preserves live work while preventing reuse.
        const active = activeReference(slot);
        if (!active || active === "invalid") {
          reject("state", "leased slot has incomplete active identity");
          continue;
        }
        if (active.owner.kind === "warm" && !(await this.ownerReferenced(active))) {
          // A `warm` owner whose operation is gone, such as an older build's seed source left
          // leased by a crash: no maintenance operation survives a restart, so this is definite.
          // The ordinary owner-authorized return runs, with its occupancy check, its reset to
          // origin's default and its clean, detached proof. Anything it cannot prove is
          // quarantined.
          const returned = await this.releaseLocked(
            {
              slotId: slot.id,
              poolId: pool.id,
              path: slot.path,
              provider: "mission",
              leaseId: active.leaseId,
              owner: active.owner,
              baseSha: inspection.value.head,
              slotVersion: slot.version,
            },
            { ownerAuthorized: true, requireClean: true },
          );
          if (returned.outcome !== "released" && returned.outcome !== "alreadyReleased") {
            reject("transition", "an interrupted warm lease could not be returned", returned.reason);
          }
          continue;
        }
        try {
          if (!(await this.ownerReferenced(active))) {
            reject("state", "leased slot has no matching domain owner reference");
            continue;
          }
        } catch (error) {
          reject("observation", "leased domain ownership is unknown", String(error));
          continue;
        }
        this.store.updateObserved(slot.id, inspection.value.head, null, now);
      } finally {
        releaseSlot();
      }
    }
    const record = [...errors, ...skipped];
    this.store.recordReconciliation(pool.id, now, record.length > 0 ? bounded(record.join("; ")) : null);
  }

  /**
   * Observations never overlap, and within one the process read finishes before any Git read
   * starts. Occupancy is "a process whose cwd is inside the slot", and `git -C <slot>` runs
   * with exactly that cwd: a process read taken while this daemon's own Git reads are in
   * flight - from this observation or a concurrent one - sees them as occupants. A slot then
   * looks occupied for a moment, a preview and its recheck disagree, and a cleanup is refused
   * as stale for a change that was only ever us looking.
   */
  async status(): Promise<NativePoolStatus[]> {
    return this.withObservation(() => this.observeStatus());
  }

  private withObservation<T>(operation: () => Promise<T>): Promise<T> {
    return this.withLock("observation", operation);
  }

  private async observeStatus(): Promise<NativePoolStatus[]> {
    const pools = this.store.pools();
    const allSlots = this.store.slots();
    // `occupancy()` turns any failure into unknown occupancy for every slot, which blocks
    // cleanup rather than permitting it, and it is awaited here before anything else starts.
    const occupancy = await this.occupancy(
      allSlots.filter((slot) => existsSync(slot.path)).map((slot) => slot.path),
    );
    const output: NativePoolStatus[] = [];
    for (const pool of pools) {
      const identity = this.identity(pool.mainCheckoutRoot);
      const identityValid = Boolean(
        identity &&
        identity.gitCommonDirectory === pool.gitCommonDirectory &&
        identity.poolPath === pool.poolPath,
      );
      const marker = await readWorktreePoolMarker(pool.poolPath);
      const markerValid = marker?.poolId === pool.id;
      let listed: Awaited<ReturnType<WorktreeGit["list"]>> | null = null;
      let observedDefaultSha: string | null = null;
      if (identityValid && identity) {
        const [registrations, observed] = await Promise.all([
          (async () => this.deps.git.list(identity))().catch(() => null),
          (async () => this.deps.git.observedDefaultSha(identity))().catch(() => null),
        ]);
        listed = registrations;
        if (observed?.ok) observedDefaultSha = observed.value;
      }
      // Each slot's reads are independent Git processes, so a pool of sixteen slots is
      // observed concurrently rather than as sixteen serial waits. Order is preserved.
      const slots = await mapBounded(allSlots.filter((candidate) => candidate.poolId === pool.id), SLOT_OBSERVATION_CONCURRENCY, async (slot): Promise<NativeSlotStatus> => {
        let inspection: Awaited<ReturnType<WorktreeGit["inspect"]>> | null = null;
        if (existsSync(slot.path)) {
          try {
            // Maintenance must use the same cleanliness proof as unforced Git removal.
            inspection = await this.deps.git.inspect(slot.path);
          } catch {
            inspection = null;
          }
        }
        const active = activeReference(slot);
        const priorReference = lastReference(slot);
        const invalidReference = active === "invalid" || priorReference === "invalid";
        const reference = invalidReference ? null : active ?? priorReference;
        let referenced: boolean | null = invalidReference ? null : false;
        if (reference) {
          try {
            referenced = await this.ownerReferenced(reference);
          } catch {
            referenced = null;
          }
        }
        const nativePath = Boolean(identity && exactSlotPath(pool, identity, slot));
        const registration = listed?.ok === true
          ? registrationFor(listed.value, slot.path)
          : null;
        const orphaned = identityValid && markerValid && nativePath && listed?.ok === true && !registration
          ? await observeSlotOrphan(slot.path)
          : null;
        let mergedIntoDefault: boolean | null = null;
        if (inspection?.ok === true && observedDefaultSha) {
          try {
            const merged = await this.deps.git.mergedInto(slot.path, observedDefaultSha);
            if (merged.ok) mergedIntoDefault = merged.value;
          } catch {}
        }
        return {
          slot,
          nativePath,
          registered: listed?.ok === true
            ? Boolean(registration && !registration.bare && !registration.locked && !registration.prunable)
            : null,
          repositoryMatches: inspection?.ok === true
            ? nativePath &&
              inspection.value.path === slot.path &&
              inspection.value.commonDirectory === pool.gitCommonDirectory
            : null,
          observedHead: inspection?.ok === true ? inspection.value.head : null,
          dirty: inspection?.ok === true ? inspection.value.dirty : null,
          occupancy: occupancy.get(slot.path) ?? { status: "unknown", reason: "path is missing" },
          ownerReferenced: referenced,
          mergedIntoDefault,
          orphaned,
        };
      });
      const policy = this.deps.resolvePolicy(pool.gitCommonDirectory);
      output.push({
        pool,
        policy,
        identityValid,
        markerValid,
        observedDefaultSha,
        defaultFingerprint: identityValid && identity
          ? await this.defaultFingerprint(pool.id, identity.mainCheckoutRoot, policy.claim ?? null, observedDefaultSha)
          : null,
        slots,
      });
    }
    return output;
  }

  /**
   * The claim's fingerprint at the cached default-branch commit, read from objects in the
   * main checkout. An unreadable tree is not cached, so the next observation tries again.
   */
  private async defaultFingerprint(
    poolId: string,
    mainCheckoutRoot: string,
    claim: WorktreeClaim | null,
    defaultSha: string | null,
  ): Promise<string | null> {
    if (!claim || claim.fingerprintPaths.length === 0 || !defaultSha) {
      this.defaultFingerprints.delete(poolId);
      return null;
    }
    const key = JSON.stringify([defaultSha, claim]);
    const cached = this.defaultFingerprints.get(poolId);
    if (cached?.key === key) return cached.fingerprint;
    let blobs: GitResult<TreeBlob[]>;
    try {
      blobs = await this.deps.treeBlobs(mainCheckoutRoot, defaultSha);
    } catch {
      return null;
    }
    if (!blobs.ok) return null;
    const fingerprint = claimFingerprint(claim, blobs.value);
    this.defaultFingerprints.set(poolId, { key, fingerprint });
    return fingerprint;
  }

  /**
   * Remove one exact manager-owned slot after rechecking every destructive boundary.
   * Dirty or unmerged work may be explicitly acknowledged; unknown identity, ownership,
   * registration, or process state is never overrideable.
   */
  removeSlot(input: RemoveSlotOptions): Promise<WorktreeRemoveResult> {
    return this.removeSlotWithPolicy(input);
  }

  async removeTerminalTaskSlot(input: TerminalTaskRemoval): Promise<WorktreeRemoveResult> {
    const before = this.store.slot(input.slotId);
    // Under Lease-owned slot state this is an unattended rebuild, so it refuses a mounted volume.
    const remove = () => this.removeSlotWithPolicy({
      slotId: input.slotId, expectedVersion: input.expectedVersion,
      allowStaleLease: true, allowDirty: true, allowUnmerged: true, refuseMounts: leaseOwnedSlotState(),
    }, input);
    const removed = before && leaseOwnedSlotState() ? await this.owingReplacement(before.poolId, remove) : await remove();
    // Under Lease-owned slot state this is the rebuild of a task's slot, once its archive is
    // captured: logged and replaced like any other.
    if (removed.outcome === "removed" && before && leaseOwnedSlotState()) {
      this.recordRebuilt(before, bounded(`a task slot quarantine, after its task's archive was captured: ${
        before.quarantineReason ?? "no reason was recorded"}`));
    }
    return removed;
  }

  private async removeSlotWithPolicy(input: RemoveSlotOptions,
    authority?: TerminalTaskRemoval,
  ): Promise<WorktreeRemoveResult> {
    // Its occupancy checks take the observation lock for the process read alone (see
    // `occupancyBlocker`). The Git removal itself is not under it: a slow `git worktree
    // remove` must never make an unrelated preview wait. Lock order is slot, then
    // observation; nothing holding the observation lock takes a slot lock.
    return this.withSlot(input.slotId, async (): Promise<WorktreeRemoveResult> => {
      const slot = this.store.slot(input.slotId);
      if (!slot) return { outcome: "alreadyRemoved" };
      if (input.expectedVersion !== undefined && slot.version !== input.expectedVersion) {
        return { outcome: "conflict", reason: "slot version changed after preview" };
      }
      if (slot.state !== "available" && slot.state !== "quarantined") {
        return { outcome: "refused", reason: `slot is ${slot.state}, not removable` };
      }
      if ((authority || input.refuseMounts) && slot.quarantineCategory === ENV_COPY_OWNERSHIP_QUARANTINE) {
        return { outcome: "refused", reason: slot.quarantineReason ?? "The env files need operator review before removal" };
      }
      const active = activeReference(slot);
      if (active !== null && (active === "invalid" || !input.allowStaleLease || slot.state !== "quarantined")) {
        return { outcome: "refused", reason: "slot still carries active lease identity" };
      }
      const prior = lastReference(slot);
      if (prior === "invalid") {
        return { outcome: "refused", reason: "last-released lease identity is incomplete" };
      }
      const reference = active ?? prior;
      if (authority && (slot.state !== "quarantined" || !reference || (active && prior) ||
          reference.owner.kind !== "task" || reference.owner.key !== authority.ownerKey ||
          reference.leaseId !== authority.leaseId || !authority.handoff.current())) {
        return { outcome: "conflict", reason: "terminal task ownership changed" };
      }
      const unreferenced = [active, prior].filter((ref): ref is WorktreeOwnerReference => ref !== null && !(authority && ref === reference));
      const ownershipBlocker = async (): Promise<WorktreeRemoveResult | null> => {
        for (const reference of unreferenced) {
          try {
            if (await this.ownerReferenced(reference) !== false) {
              return { outcome: "refused", reason: "domain owner still references this lease" };
            }
          } catch (error) {
            return { outcome: "outcomeUnknown", reason: `domain ownership is unknown: ${bounded(String(error))}` };
          }
        }
        return null;
      };
      const initialOwnershipBlocker = await ownershipBlocker();
      if (initialOwnershipBlocker) return initialOwnershipBlocker;
      const blocker = await this.occupancyBlocker(slot.path);
      if (blocker) return { outcome: "refused", reason: blocker };
      const pool = this.store.poolForSlot(slot.id);
      if (!pool) return { outcome: "refused", reason: "native slot pool no longer exists" };
      const identity = this.identity(pool.mainCheckoutRoot);
      if (!identity || !exactSlotPath(pool, identity, slot)) {
        return { outcome: "refused", reason: "pool repository identity can no longer be proven" };
      }
      const marker = await readWorktreePoolMarker(pool.poolPath);
      if (marker?.poolId !== pool.id) {
        return { outcome: "refused", reason: "native pool marker is missing or does not match" };
      }
      let listed: Awaited<ReturnType<WorktreeGit["list"]>>;
      try {
        listed = await this.deps.git.list(identity);
      } catch (error) {
        return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
      }
      if (!listed.ok) return { outcome: listed.outcomeUnknown ? "outcomeUnknown" : "refused", reason: listed.reason };
      const registration = registrationFor(listed.value, slot.path);
      if (!registration) {
        if (authority) return { outcome: "refused", reason: "terminal cleanup requires a registered checkout" };
        return this.removeOrphanLocked(slot, input.allowUnverifiable === true, [active, prior], ownershipBlocker,
          input.refuseMounts === true);
      }
      let registrationCurrent: (() => boolean) | undefined;
      if (authority) {
        const expected = checkoutRegistration(slot.path, identity.gitCommonDirectory);
        if (!expected || !this.store.matchesLeaseRegistration(slot, expected)) {
          return { outcome: "conflict", reason: "terminal checkout registration cannot be verified" };
        }
        registrationCurrent = () => checkoutRegistration(slot.path, identity.gitCommonDirectory) === expected;
      }
      let inspection: Awaited<ReturnType<WorktreeGit["inspect"]>>;
      try {
        inspection = await this.deps.git.inspect(slot.path);
      } catch (error) {
        return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
      }
      if (registration.bare || registration.locked || registration.prunable) {
        return { outcome: "refused", reason: "slot has no safe Git worktree registration" };
      }
      if (!inspection.ok) {
        return { outcome: inspection.outcomeUnknown ? "outcomeUnknown" : "refused", reason: inspection.reason };
      }
      if (inspection.value.path !== slot.path || inspection.value.commonDirectory !== pool.gitCommonDirectory) {
        return { outcome: "refused", reason: "slot repository ownership is not proven" };
      }
      if ((authority || input.refuseMounts) && leaseOwnedSlotState()) {
        const unrecorded = await this.unrecordedEnvRefusal(slot);
        if (unrecorded) return unrecorded;
      }
      if (inspection.value.dirty && !input.allowDirty) {
        return { outcome: "refused", reason: "slot is dirty" };
      }
      if (!authority && !input.skipMergeProof) {
        try {
          const target = await this.deps.git.observedDefaultSha(identity);
          if (!target.ok) return { outcome: target.outcomeUnknown ? "outcomeUnknown" : "refused", reason: target.reason };
          const merged = await this.deps.git.mergedInto(slot.path, target.value);
          if (!merged.ok) return { outcome: merged.outcomeUnknown ? "outcomeUnknown" : "refused", reason: merged.reason };
          if (!merged.value && !input.allowUnmerged) {
            return { outcome: "refused", reason: "slot HEAD is not merged into the observed remote default" };
          }
        } catch (error) {
          return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
        }
      }
      let remove: PreparedWorktreeRemoval = () => this.deps.git.remove(identity, slot.path, inspection.value.dirty);
      if (registrationCurrent) {
        try {
          const prepared = await this.deps.git.prepareTerminalRemoval(identity, slot.path, inspection.value.dirty, registrationCurrent);
          if (!prepared.ok) return { outcome: prepared.outcomeUnknown ? "outcomeUnknown" : "refused", reason: prepared.reason };
          remove = prepared.value;
        } catch (error) {
          return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
        }
      }
      // Under the slot lock and after every Git read, so a mount made while the removal waited
      // for them still refuses it.
      const mounted = input.refuseMounts ? await this.mountBlocker(slot.path) : null;
      if (mounted) return { outcome: "refused", reason: mounted };
      const finalOwnershipBlocker = await ownershipBlocker();
      if (finalOwnershipBlocker) return finalOwnershipBlocker;
      // A process can enter while the domain lookup awaits its answer. Occupancy must be
      // the last awaited safety check. The store rechecks durable ownership atomically
      // with the versioned prune intent, without yielding after the process scan.
      const finalBlocker = await this.occupancyBlocker(slot.path);
      if (finalBlocker) return { outcome: "refused", reason: finalBlocker };
      if (registrationCurrent && !registrationCurrent()) {
        return { outcome: "conflict", reason: "terminal checkout registration changed before prune intent" };
      }
      let intent: ReturnType<WorktreeStore["markPruning"]>;
      try {
        intent = this.store.markPruning(slot.id, slot.version, this.deps.now(),
          unreferenced,
          active
            ? { leaseId: active.leaseId, ownerKind: active.owner.kind, ownerKey: active.owner.key }
            : undefined,
          authority ? {
            current: () => !this.pendingDomainLeases.has(authority.leaseId) && authority.handoff.current(),
            releaseInTransaction: authority.handoff.releaseInTransaction,
          } : undefined);
      } catch (error) {
        return { outcome: "outcomeUnknown", reason: `prune ownership transaction failed: ${bounded(String(error))}` };
      }
      if (!intent) return { outcome: "conflict", reason: "slot or domain ownership changed before prune intent" };
      const pruning = intent.slot;
      let removed: Awaited<ReturnType<WorktreeGit["remove"]>>;
      try {
        // Start the command before notifying subscribers that the checkout was handed off.
        // Even a synchronous subscriber must not slip a new owner into that gap.
        let pending;
        try {
          pending = remove();
        } finally {
          intent.publish?.();
          this.publish();
        }
        removed = await pending;
      } catch (error) {
        return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
      }
      if (!removed.ok) {
        return { outcome: "outcomeUnknown", reason: removed.reason };
      }
      let after: Awaited<ReturnType<WorktreeGit["list"]>>;
      try {
        after = await this.deps.git.list(identity);
      } catch (error) {
        return { outcome: "outcomeUnknown", reason: bounded(String(error)) };
      }
      if (!after.ok) {
        return { outcome: "outcomeUnknown", reason: after.reason };
      }
      if (registrationFor(after.value, slot.path) || !(await pathAbsent(slot.path))) {
        this.quarantine(pruning, "transition", "worktree removal could not be verified");
        return { outcome: "outcomeUnknown", reason: "worktree removal could not be verified" };
      }
      if (!this.store.removePruned(pruning.id, pruning.version)) {
        return { outcome: "outcomeUnknown", reason: "removed worktree row could not be settled" };
      }
      this.reportCheckoutChange(dirname(slot.path), "removed");
      this.publish();
      return { outcome: "removed" };
    });
  }

  /** Preview-only safe prune and right-size candidates. No filesystem mutation occurs. */
  async planMaintenance(): Promise<NativeMaintenanceCandidate[]> {
    return maintenanceCandidates(await this.status());
  }

  startMaintenance(reclaimDomainLeases: () => Promise<void> = async () => {}): void {
    this.reclaimDomainLeases = reclaimDomainLeases;
    this.stopped = false;
    this.claims.resume();
    this.manualRequests.resume();
    const interval = worktreeSweepIntervalMs();
    if (interval === null || this.timer) return;
    const schedule = () => {
      if (this.stopped) return;
      this.timer = unref(setTimeout(() => {
        this.timer = null;
        this.maintenance = this.runMaintenance().finally(() => {
          this.maintenance = null;
          schedule();
        });
      }, interval));
    };
    schedule();
  }

  private async runMaintenance(): Promise<void> {
    let hasNativePools = false;
    try {
      hasNativePools = this.store.poolCount() > 0;
    } catch (error) {
      console.error("[worktrees] maintenance could not read native pools:", error);
    }
    if (hasNativePools) {
      try {
        await this.reconcile();
      } catch (error) {
        console.error("[worktrees] maintenance reconciliation failed:", error);
      }
      try {
        this.retryOwedReplacements();
        await this.rebuildQuarantined();
      } catch (error) {
        console.error("[worktrees] maintenance rebuild failed:", error);
      }
    }
    try {
      await this.reclaimDomainLeases();
    } catch (error) {
      console.error("[worktrees] domain lease reclamation failed:", error);
    }
  }

  async stop(): Promise<void> {
    this.stopClaims();
    this.manualRequests.stop();
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.maintenance;
    await this.settleReplacements();
  }

  /**
   * Lease-owned slot state's maintenance step, after `reconcile()`: rebuild every slot
   * `rebuildFinding` names, one at a time per pool. The first pass after the flag is turned on
   * therefore takes every quarantine already in the pool. A slot whose removal is refused, such
   * as one a process occupies, stays quarantined and is tried again next pass.
   */
  async rebuildQuarantined(): Promise<void> {
    if (!leaseOwnedSlotState()) return;
    for (const pool of this.store.pools()) {
      for (const slot of this.store.slots(pool.id)) {
        // A running claim holds its slot's lock for as long as it runs; never queue behind one.
        if (this.claims.has(slot.id)) continue;
        const finding = rebuildFinding(slot, this.deps.now());
        if (!finding) continue;
        const result = await this.rebuildSlot(slot.id, finding, slot.version);
        if (result.outcome !== "removed" && result.outcome !== "alreadyRemoved") {
          console.info(`[worktrees] ${JSON.stringify({ event: "rebuild_deferred", poolId: pool.id,
            slotOrdinal: slot.ordinal, reason: bounded(result.reason) })}`);
        }
      }
    }
  }

  /**
   * Rebuild one lease-free slot whose state cannot be proved: remove it with its Git
   * registration, through the same checks as Destroy, then provision a warm replacement in the
   * background. Ordinals are never reused, so the replacement takes the pool's next ordinal.
   * Removal acknowledges dirty, unmerged and unverifiable files and a stale lease, exactly as a
   * return would discard them, and never proceeds while a process occupies the slot or a domain
   * owner references its lease.
   */
  async rebuildSlot(
    slotId: string,
    finding: string,
    expectedVersion?: number,
    options: { taskOwnerGone?: boolean } = {},
  ): Promise<WorktreeRemoveResult> {
    if (!leaseOwnedSlotState()) return { outcome: "refused", reason: "Lease-owned slot state is off" };
    const slot = this.store.slot(slotId);
    if (!slot) return { outcome: "alreadyRemoved" };
    if (expectedVersion !== undefined && slot.version !== expectedVersion) {
      return { outcome: "conflict", reason: "slot version changed before its rebuild" };
    }
    if (rebuildFinding(slot, this.deps.now(), options.taskOwnerGone === true) === null) {
      return { outcome: "refused", reason: "slot is not one maintenance rebuilds" };
    }
    // Removing a slot crosses mount points, and no operator is there to see what a volume
    // mounted inside it would lose. A slot that holds one waits for an operator's Destroy: the
    // removal refuses it under the slot lock, at its last check before the prune intent.
    const remove = () => this.removeSlotWithPolicy({
      slotId, expectedVersion: slot.version, allowDirty: true, allowUnmerged: true,
      allowUnverifiable: true, allowStaleLease: true, skipMergeProof: true, refuseMounts: true,
    });
    if (neverProvisioned(slot)) {
      // It never served the pool, so the pool is owed nothing for it, and its removal is no
      // rebuild. A replacement whose setup fails therefore leaves its one request owed, retried
      // each pass, instead of adding another and a rebuild record on every pass.
      const removed = await remove();
      if (removed.outcome === "removed") {
        this.logSlot(slot, "never_provisioned_removed", finding);
        this.publish();
      }
      return removed;
    }
    const removed = await this.owingReplacement(slot.poolId, remove);
    if (removed.outcome === "removed") this.recordRebuilt(slot, finding);
    return removed;
  }

  /**
   * The slots, of `paths`, that `rebuildSlot` would refuse for a volume mounted at or below
   * them, or for a mount table it cannot read. The table is read once for all of them. The
   * inventory asks, so such a slot's card asks for an operator instead of promising a rebuild.
   */
  /** Why an unattended removal must not run at `path` now, or null: see `refuseMounts`. */
  private async mountBlocker(path: string): Promise<string | null> {
    try {
      const mounted = await mountWithin(path, this.deps.mountPoints);
      return mounted === null ? null : bounded(`another volume is mounted at ${mounted} in the slot, so nothing was removed`);
    } catch (error) {
      return bounded(`the mount table could not be read, so nothing was removed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async rebuildsBlockedByMounts(paths: readonly string[]): Promise<Set<string>> {
    const blocked = new Set<string>();
    if (!paths.length) return blocked;
    const read = this.deps.mountPoints ?? systemMountPoints;
    let table: Promise<string[]> | null = null;
    const mountPoints = () => (table ??= read());
    for (const path of paths) {
      try {
        if (await mountWithin(path, mountPoints) !== null) blocked.add(path);
      } catch {
        blocked.add(path);
      }
    }
    return blocked;
  }

  /**
   * Run a rebuild's removal with its replacement already owed (`WorktreeStore.oweReplacement`).
   * The debt is written first so a crash between the removal and its record cannot lose the
   * replacement. It is paid back only when the slot was certainly not removed by this call: a
   * refusal, a conflict, or a slot already gone. An unknown outcome or a throw keeps it, because
   * the slot may be gone, and an extra replacement is capped by the pool's maximum.
   */
  private async owingReplacement(
    poolId: string,
    remove: () => Promise<WorktreeRemoveResult>,
  ): Promise<WorktreeRemoveResult> {
    this.store.oweReplacement(poolId);
    const removed = await remove();
    if (removed.outcome === "refused" || removed.outcome === "conflict" || removed.outcome === "alreadyRemoved") {
      this.store.payReplacement(poolId);
    }
    return removed;
  }

  /** A rebuilt slot is gone: log it, remember it on the pool, and provision its replacement. */
  private recordRebuilt(slot: WorktreeSlotRow, finding: string): void {
    this.logSlot(slot, "rebuilt", finding);
    try {
      this.store.recordRebuild(slot.poolId, { at: this.deps.now(), ordinal: slot.ordinal, finding: bounded(finding) });
    } catch (error) {
      console.warn(`[worktrees] rebuild of slot ${slot.ordinal} could not be recorded on its pool:`, error);
    }
    this.publish();
    this.provisionReplacement(slot.poolId);
  }

  /**
   * Give a pool back the warm slots its rebuilds removed, in the background: a `warm` lease on a
   * new slot, with the pool's setup and dependency claim, handed straight back through the
   * ordinary return. What a pool is owed is durable (`worktree_pools.replacements_owed`, added
   * with the rebuild's record), so neither a failure nor a restart loses it. One run per pool
   * at a time makes each owed slot in turn, and a rebuild while it runs is picked up by it. A
   * request is paid only once its replacement is made, or the pool no longer wants one; a
   * failure, such as an unreachable remote or a repository that cannot be identified, is logged
   * and stays owed for the next maintenance pass. Launches never wait on it, because they create
   * a slot of their own when none is available.
   */
  private provisionReplacement(poolId: string): void {
    if (this.stopped || this.replacements.has(poolId)) return;
    const run = async (): Promise<void> => {
      // Yield before the first read, so this run is registered below before anything here can
      // end it. Otherwise a first read that finds nothing owed would drop the entry before it
      // was stored, leaving a finished run registered that blocks every later one.
      await Promise.resolve();
      try {
        for (;;) {
          let owed = 0;
          try {
            owed = this.store.pool(poolId)?.replacementsOwed ?? 0;
          } catch (error) {
            console.warn(`[worktrees] replacements owed to pool ${poolId} could not be read:`, error);
          }
          if (owed <= 0 || this.stopped) return;
          try {
            await this.replaceSlot(poolId);
            this.store.payReplacement(poolId);
          } catch (error) {
            console.warn(`[worktrees] replacement slot for pool ${poolId} failed, and is retried on the next maintenance pass:`, error);
            return;
          }
        }
      } finally {
        // In the same turn as the last read, so a rebuild recorded after it starts a new run.
        // Only this run's own entry: a later run may already hold the pool.
        if (this.replacements.get(poolId) === replacement) this.replacements.delete(poolId);
      }
    };
    const replacement = run();
    this.replacements.set(poolId, replacement);
  }

  /**
   * Start every replacement a pool is still owed: after a failure, or after a restart that
   * interrupted one. Run by maintenance.
   */
  retryOwedReplacements(): void {
    if (!leaseOwnedSlotState()) return;
    for (const pool of this.store.pools()) {
      if (pool.replacementsOwed > 0) this.provisionReplacement(pool.id);
    }
  }

  /**
   * Make one owed replacement. Returns when the request is paid: the slot was made, or the
   * pool no longer wants one (it is gone, disabled or already at its maximum). Throws when the
   * replacement could not be made, so the request stays owed.
   */
  private async replaceSlot(poolId: string): Promise<void> {
    if (!leaseOwnedSlotState()) throw new Error("Lease-owned slot state is off");
    const pool = this.store.pool(poolId);
    if (!pool) return;
    const identity = this.identity(pool.mainCheckoutRoot);
    if (!identity) throw new Error(`the repository at ${pool.mainCheckoutRoot} could not be identified`);
    if (identity.gitCommonDirectory !== pool.gitCommonDirectory) {
      throw new Error(`${pool.mainCheckoutRoot} is no longer the repository this pool serves`);
    }
    const policy = this.deps.resolvePolicy(pool.gitCommonDirectory);
    if (!policy.enabled) return;
    const counted = this.store.slots(poolId).filter((slot) => countsTowardCapacity(slot, true)).length;
    if (counted >= policy.maxSlots) return;
    const base = await this.deps.git.observedDefaultSha(identity);
    if (!base.ok) throw new Error(`the remote default is unknown: ${base.reason}`);
    const owner = { kind: "warm" as const, key: `replace:${poolId}` };
    this.liveWarmOwners.add(owner.key);
    try {
      const acquired = await this.acquire({
        repositoryPath: pool.mainCheckoutRoot, baseSha: base.value, owner, runClaim: true, freshSlot: true,
      });
      if (acquired.outcome !== "acquired") throw new Error(acquired.reason);
      const released = await this.release(acquired.lease, { ownerAuthorized: true });
      if (released.outcome !== "released" && released.outcome !== "alreadyReleased") {
        // The slot exists, so this request is paid. Its warm lease is unreferenced once this
        // operation ends: reconcile returns it, or quarantines it and the rebuild owes another.
        console.warn(`[worktrees] replacement slot for pool ${poolId} was made but could not be returned; reconcile takes it over: ${released.reason}`);
        return;
      }
      const slot = this.store.slot(acquired.lease.slotId);
      if (slot) this.logSlot(slot, "replacement_ready", "a rebuilt slot's replacement is warm and available");
    } finally {
      this.liveWarmOwners.delete(owner.key);
    }
  }

  /** Wait for every replacement in flight. For shutdown and tests. */
  async settleReplacements(): Promise<void> {
    while (this.replacements.size) await Promise.all(this.replacements.values());
  }

  /** What resolves this lease's quarantine under Lease-owned slot state, if it still holds the slot. */
  quarantinedLeaseOutlook(lease: Pick<NativeWorktreeLease, "slotId" | "leaseId">): ReturnType<typeof rebuildOutlook> | null {
    if (!leaseOwnedSlotState()) return null;
    const slot = this.store.slot(lease.slotId);
    return slot?.state === "quarantined" && slot.activeLeaseId === lease.leaseId ? rebuildOutlook(slot) : null;
  }
}

/**
 * Every slot of an observation judged against the Safe prune bar, with the first reason a slot
 * fails it. Pure over one `status()` result, so a caller that already observed (Settings >
 * Storage's idle-cache plan) judges exactly what it shows without observing twice.
 */
export function maintenanceCandidates(status: NativePoolStatus[], leaseOwned = leaseOwnedSlotState()): NativeMaintenanceCandidate[] {
  const candidates: NativeMaintenanceCandidate[] = [];
  for (const poolStatus of status) {
    const counted = poolStatus.slots.filter((entry) => countsTowardCapacity(entry.slot, leaseOwned));
    const overCapacity = Math.max(0, counted.length - poolStatus.policy.maxSlots);
    const rightSizeIds = new Set(
      [...counted]
        .sort((a, b) => b.slot.ordinal - a.slot.ordinal)
        .slice(0, overCapacity)
        .map((entry) => entry.slot.id),
    );
    for (const entry of poolStatus.slots) {
      let reason: string | null = null;
      if (!poolStatus.identityValid) reason = "pool repository identity is not proven";
      else if (!poolStatus.markerValid) reason = "native pool marker is not proven";
      else if (!entry.nativePath) reason = "slot path is outside its exact native pool location";
      else if (entry.repositoryMatches !== true) reason = "slot repository ownership is not proven";
      else if (entry.slot.state !== "available") reason = `slot is ${entry.slot.state}`;
      else if (entry.ownerReferenced !== false) reason = "domain ownership is referenced or unknown";
      else if (entry.registered !== true) reason = "Git registration is not proven";
      else if (entry.dirty !== false) reason = "slot cleanliness is not proven";
      else if (entry.occupancy.status === "unknown") reason = entry.occupancy.reason;
      else if (entry.occupancy.occupants.length > 0) reason = "slot is occupied";
      else if (!poolStatus.observedDefaultSha) reason = "remote default branch is unknown";
      else if (entry.mergedIntoDefault !== true) {
        reason = entry.mergedIntoDefault === false
          ? "slot HEAD is not merged into the observed remote default"
          : "slot merge relationship is unknown";
      }
      candidates.push({
        poolId: poolStatus.pool.id,
        slotId: entry.slot.id,
        slotVersion: entry.slot.version,
        path: entry.slot.path,
        rightSize: rightSizeIds.has(entry.slot.id),
        safe: reason === null,
        reason,
      });
    }
  }
  return candidates;
}
