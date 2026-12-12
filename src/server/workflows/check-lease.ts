import { storageUnitTouched, type StorageUnitSink } from "../storage-unit-sink.ts";
import type { DatabaseSync } from "node:sqlite";
import { LiveRunDraining } from "../live-run.ts";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { WorktreeProvider } from "@shared/types.ts";
import { CHECK_WORKTREES_DIR } from "../config.ts";
import { openDb } from "../db.ts";
import { verifyPinnedBase } from "../dispatcher.ts";
import { verifyHeadIs } from "../git/ensemble-snapshot.ts";
import {
  commandFailureText,
  describeCommandFailure,
  run,
  stubRun,
  unansweredOutcome,
  type RunResult,
} from "../util/exec.ts";
import { LegacyTreehouseService } from "../worktrees/legacy-treehouse.ts";
import type { WorktreeClaimWarning } from "../worktrees/claim.ts";
import { WorktreeManager } from "../worktrees/manager.ts";
import { canonicalWorktreePath } from "../worktrees/path.ts";
import { nativePlanFiles } from "../plans/native.ts";

function checkHolderToken(attemptId: string): string {
  return `mission-control-check-${attemptId}`;
}

/**
 * Who owns an isolated worktree while a Workflow check runs in it, and who hands it back.
 *
 * A check is a build running in a leased tree. It has no session and no task, and between
 * acquisition and spawn it has no processes either. Returning a reusable slot resets it, so
 * a reclaimer that judged such a tree a leak would kill the check and discard the work it
 * was checking. Durable rows and process-group recovery make that impossible. Historical
 * Treehouse rows remain behind a release-only compatibility provider. Their durable row and
 * in-memory pin keep domain ownership visible, while the provider requires persisted lease ID,
 * exact holder, clean checkout, and empty occupancy before conditional return. There is no
 * generic external-pool reaper and no Treehouse acquisition route.
 *
 * ## The question this module can answer, and the one it cannot
 *
 * Native rows have a random lease ID and exact owner. Most historical Treehouse rows predate
 * lease-ID persistence even when the installed v2.1.1 binary can observe one now. Observing it
 * later cannot manufacture durable ownership. Either ownership signal also says nothing about
 * whether anything is still WRITING in the tree. Those are different questions:
 *
 *  - Ownership alone authorises a return only for a row carrying the sentinel pid, because
 *    that sentinel is positive proof the supervisor gate was never released and no branch
 *    code ever ran.
 *  - For every other row, emptiness must be PROVEN before a return, and this module cannot
 *    prove it. That is `CheckGroupRecovery`, implemented by the process supervisor and
 *    injected here. Its default refuses, so an uninjected daemon keeps the tree rather than
 *    hard-resetting a live build.
 *
 * The reverse seam runs the other way: `CheckProcessRegistry` is how the supervisor makes
 * its process identity durable. Neither side can answer the other's question alone.
 */

/**
 * The lease's own lifecycle, which is not the attempt's.
 *
 *  - `held`      - we have the tree.
 *  - `returning` - a return was authorised and FAILED. The row stays here, the pin stays,
 *                  and reclamation retries with backoff. It must never delete the row or
 *                  permit a second lease for this attempt: an attempt rollover that erased
 *                  the row would erase the only record of a resource that is still owned.
 *  - `returned`  - confirmed back in the pool. Retained for audit unless a Command was
 *                  deferred before launch and will resume under the same attempt id.
 *  - `lost`      - the path is held by a token that is not ours. Terminal, retained for
 *                  audit, NO return issued, and the pin dropped. See `releaseForAttempt`.
 */
export type CheckLeaseState = "held" | "returning" | "returned" | "lost";

/**
 * The states in which this process still believes it is holding the tree - and therefore
 * the ONLY states that contribute a pin or block a retry.
 *
 * Named once and used by every query rather than spelled per call site, because the two
 * terminal states are retained deliberately and a query that forgot to exclude them would
 * re-pin every path this subsystem has ever leased: a successfully returned tree would
 * become unreapable forever, and a `lost` row would silently get its pin back on the next
 * sweep, undoing the one thing that keeps a mismatched path from costing a pool slot for
 * the life of the daemon.
 */
const LIVE_STATES: readonly CheckLeaseState[] = ["held", "returning"];

/** The sentinel pid meaning "the supervisor gate was never released". */
export const NO_SUPERVISOR_PID = 0;
/** The sentinel identity meaning the same; opaque to this module either way. */
export const NO_SUPERVISOR_TICKS = "";

export interface CheckLeaseRow {
  attemptId: string;
  submissionId: string;
  nodeId: string;
  repoRoot: string;
  leasePath: string;
  holderToken: string;
  cleanupState: CheckLeaseState;
  supervisorPid: number;
  supervisorStartTicks: string;
  /**
   * Which provider handed this tree over, and therefore the ONLY provider that may take it
   * back. Authoritative on release and never re-probed from the current machine - see
   * `providerFor`.
   */
  provider: WorktreeProvider;
  /** Opaque native allocator identity. Null for disposable Git and historical Treehouse. */
  leaseId: string | null;
  /** A disposable Git tree's `<dev>:<ino>` at creation; null for other providers and old rows. */
  treeIdentity: string | null;
  /** That tree's registration name under `worktrees/`, read at creation; null when unknown. */
  treeRegistration: string | null;
  /** That registration directory's `<dev>:<ino>` at creation; null when unknown. */
  treeRegistrationIdentity: string | null;
  /** What a person must do before this lease can settle; null whenever no one is needed. */
  attention: string | null;
  /** A pre-identity path barred from git's removal until the lease settles. */
  guarded: boolean;
  createdAt: number;
  updatedAt: number;
}

/**
 * Contract P: how the process supervisor makes its identity durable.
 *
 * `record` is called BEFORE branch code is allowed to run, so a crash between spawn and
 * persist is impossible to confuse with a group that never started - the row carries the
 * sentinel in exactly one of those cases. `clear` is called only after confirmed group
 * EMPTINESS, never on mere leader exit, because a leader can exit with descendants still
 * writing into the tree.
 *
 * `startTimeTicks` is OPAQUE here and never parsed: it is a composite the supervisor owns
 * (a start-time field plus a command line carrying the attempt id, because no
 * shell-reachable start-time has the resolution to stand alone). Storing it as a string it
 * only ever compares is what lets the supervisor change its composition without touching
 * this table.
 *
 * Synchronous by design - it is a single UPDATE, and the caller is a gate that must not be
 * allowed to yield between persisting identity and releasing branch code.
 */
export interface CheckProcessRegistry {
  /** Persist supervisor identity BEFORE branch code is allowed to run. */
  record(attemptId: string, pid: number, startTimeTicks: string): void;
  /** Clear after confirmed group emptiness, never merely leader exit. */
  clear(attemptId: string): void;
}

/**
 * The opposite-direction seam: can the supervisor prove this attempt's process group is
 * gone?
 *
 * Only `"empty"` authorises a destructive return. `"not-empty"` and `"unknown"` both keep
 * the row and the pin for a later pass, which is the fail-closed direction: keeping a tree
 * we own costs a pool slot until the next sweep, while returning one that is still being
 * written into terminates a live build and hard-resets its work.
 */
export type CheckGroupRecovery = (attemptId: string) => Promise<"empty" | "not-empty" | "unknown">;

/**
 * The default, and it refuses. The supervisor that can answer this ships in a later change,
 * and until it is injected the honest answer is "we cannot tell" - which keeps the lease.
 * Inert in practice today, because nothing acquires a lease yet.
 */
export const refusingGroupRecovery: CheckGroupRecovery = async () => "unknown";

/** What a release attempt actually did, so a caller can tell "clean" from "not yet". */
export type CheckLeaseRelease =
  /**
   * The tree is back in the pool, or was already back. Cleanup is complete. `rebuilding` says
   * the hand-back itself failed and the pool took the slot to rebuild it (Lease-owned slot
   * state): the lease is settled, and the reason is why the hand-back failed.
   */
  | { outcome: "returned"; rebuilding?: string }
  /** Someone else holds this path. No return issued, row kept for audit, pin dropped. */
  | { outcome: "lost"; holder: string | null }
  /** The return failed. Row and pin retained in `returning`; reclamation will retry. */
  | { outcome: "retry"; reason: string };

export interface CheckOperatorPreview {
  found: boolean;
  allowed: boolean;
  reason: string | null;
  row: CheckLeaseRow | null;
}

// ---- persistence -----------------------------------------------------------

function toRow(r: Record<string, unknown>): CheckLeaseRow {
  return {
    attemptId: String(r.attempt_id),
    submissionId: String(r.submission_id),
    nodeId: String(r.node_id),
    repoRoot: String(r.repo_root),
    leasePath: String(r.lease_path),
    holderToken: String(r.holder_token),
    cleanupState: String(r.cleanup_state) as CheckLeaseState,
    supervisorPid: Number(r.supervisor_pid),
    supervisorStartTicks: String(r.supervisor_start_ticks),
    // Read through, NOT validated here. A value this build cannot serve is refused at the
    // point it would be acted on (`providerFor`), where refusing means keeping the tree -
    // rather than coerced to a default here, where the coercion would be invisible and would
    // hand somebody else's tree to the wrong provider.
    provider: String(r.provider) as WorktreeProvider,
    leaseId: r.lease_id === null || r.lease_id === undefined ? null : String(r.lease_id),
    treeIdentity: r.tree_identity === null || r.tree_identity === undefined ? null : String(r.tree_identity),
    treeRegistration: r.tree_registration === null || r.tree_registration === undefined
      ? null
      : String(r.tree_registration),
    treeRegistrationIdentity: r.tree_registration_identity === null || r.tree_registration_identity === undefined
      ? null
      : String(r.tree_registration_identity),
    attention: r.attention === null || r.attention === undefined ? null : String(r.attention),
    guarded: Number(r.guarded ?? 0) === 1,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

const LIVE_PLACEHOLDERS = LIVE_STATES.map(() => "?").join(", ");

/**
 * The only reader and writer of `workflow_check_leases`. Kept a class of its own rather
 * than folded into `WorkflowStore` so "one module writes this table" is checkable by
 * looking at one file, and so the manager above can be driven against a temp database.
 */
export class CheckLeaseStore {
  constructor(private readonly db: DatabaseSync = openDb()) {}

  insertHeld(input: {
    attemptId: string;
    submissionId: string;
    nodeId: string;
    repoRoot: string;
    leasePath: string;
    holderToken: string;
    /** Written at acquisition and read on every release; never re-derived. */
    provider: WorktreeProvider;
    leaseId?: string | null;
    treeIdentity?: string | null;
    treeRegistration?: string | null;
    treeRegistrationIdentity?: string | null;
    now: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO workflow_check_leases
           (attempt_id, submission_id, node_id, repo_root, lease_path, holder_token,
            cleanup_state, supervisor_pid, supervisor_start_ticks, provider, lease_id,
            tree_identity, tree_registration, tree_registration_identity, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'held', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.attemptId,
        input.submissionId,
        input.nodeId,
        input.repoRoot,
        input.leasePath,
        input.holderToken,
        NO_SUPERVISOR_PID,
        NO_SUPERVISOR_TICKS,
        input.provider,
        input.leaseId ?? null,
        input.treeIdentity ?? null,
        input.treeRegistration ?? null,
        input.treeRegistrationIdentity ?? null,
        input.now,
        input.now,
      );
  }

  get(attemptId: string): CheckLeaseRow | null {
    const row = this.db
      .prepare(`SELECT * FROM workflow_check_leases WHERE attempt_id = ?`)
      .get(attemptId);
    return row ? toRow(row as Record<string, unknown>) : null;
  }

  /** Every row this process still believes it is holding. */
  listLive(): CheckLeaseRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM workflow_check_leases
          WHERE cleanup_state IN (${LIVE_PLACEHOLDERS})
          ORDER BY created_at`,
      )
      .all(...LIVE_STATES);
    return (rows as Record<string, unknown>[]).map(toRow);
  }

  /**
   * The pin query. The state filter is the whole point and belongs HERE, in the SQL, not in
   * a comment at the call site - see `LIVE_STATES`.
   */
  livePaths(): string[] {
    const rows = this.db
      .prepare(
        `SELECT lease_path FROM workflow_check_leases WHERE cleanup_state IN (${LIVE_PLACEHOLDERS})`,
      )
      .all(...LIVE_STATES);
    return (rows as Record<string, unknown>[]).map((r) => String(r.lease_path));
  }

  /** Look up durable provenance for a bounded, read-only scan of disposable paths. */
  statesForPaths(paths: readonly string[]): Map<string, CheckLeaseState> {
    if (!paths.length) return new Map();
    const rows = this.db.prepare(`
      SELECT lease_path, cleanup_state FROM workflow_check_leases
      WHERE lease_path IN (${paths.map(() => "?").join(",")})
      ORDER BY updated_at
    `).all(...paths);
    return new Map(rows.map((row) => [String(row.lease_path), row.cleanup_state as CheckLeaseState]));
  }

  /** Contract R's answer, from this table alone - never a join retention can break. */
  hasLiveForNode(submissionId: string, nodeId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM workflow_check_leases
          WHERE submission_id = ? AND node_id = ? AND cleanup_state IN (${LIVE_PLACEHOLDERS})
          LIMIT 1`,
      )
      .get(submissionId, nodeId, ...LIVE_STATES);
    return row !== undefined;
  }

  /** The live lease's request for a person, for one node of one submission, if it has one. */
  attentionForNode(submissionId: string, nodeId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT attention FROM workflow_check_leases
          WHERE submission_id = ? AND node_id = ? AND cleanup_state IN (${LIVE_PLACEHOLDERS})
            AND attention IS NOT NULL
          ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(submissionId, nodeId, ...LIVE_STATES) as { attention: string } | undefined;
    return row?.attention ?? null;
  }

  /** Records a registration found for a row that had none; a recorded one is never replaced. */
  recordRegistration(attemptId: string, name: string, identity: string, now: number): void {
    this.db
      .prepare(
        `UPDATE workflow_check_leases
            SET tree_registration = ?, tree_registration_identity = ?, updated_at = ?
          WHERE attempt_id = ? AND tree_registration IS NULL AND tree_registration_identity IS NULL`,
      )
      .run(name, identity, now, attemptId);
  }

  /** Bars a pre-identity path from git's removal until the lease settles. */
  recordGuard(attemptId: string, now: number): void {
    this.db
      .prepare(`UPDATE workflow_check_leases SET guarded = 1, updated_at = ? WHERE attempt_id = ? AND guarded = 0`)
      .run(now, attemptId);
  }

  setAttention(attemptId: string, attention: string | null, now: number): void {
    this.db
      .prepare(`UPDATE workflow_check_leases SET attention = ?, updated_at = ? WHERE attempt_id = ?`)
      .run(attention, now, attemptId);
  }

  setState(attemptId: string, state: CheckLeaseState, now: number): void {
    this.db
      .prepare(`UPDATE workflow_check_leases SET cleanup_state = ?, updated_at = ? WHERE attempt_id = ?`)
      .run(state, now, attemptId);
  }

  setSupervisor(attemptId: string, pid: number, ticks: string, now: number): void {
    this.db
      .prepare(
        `UPDATE workflow_check_leases
            SET supervisor_pid = ?, supervisor_start_ticks = ?, updated_at = ?
          WHERE attempt_id = ?`,
      )
      .run(pid, ticks, now, attemptId);
  }

  /**
   * Used only to unwind an acquisition whose pin failed and whose tree is CONFIRMED back in
   * the pool. Nothing else deletes: a row that survives is the record of a resource that may
   * still be owned, which is the property this table exists for.
   */
  delete(attemptId: string): void {
    this.db.prepare(`DELETE FROM workflow_check_leases WHERE attempt_id = ?`).run(attemptId);
  }

  deleteReturnedUnstarted(attemptId: string): boolean {
    return Number(this.db.prepare(`DELETE FROM workflow_check_leases WHERE attempt_id = ?
      AND cleanup_state = 'returned' AND supervisor_pid = ? AND supervisor_start_ticks = ?`)
      .run(attemptId, NO_SUPERVISOR_PID, NO_SUPERVISOR_TICKS).changes) === 1;
  }
}

// ---- the tree provider -----------------------------------------------------

/**
 * The three facts about a lease a provider is allowed to see: where the tree is, and what
 * this process's claim on it is called.
 *
 * Narrower than `CheckLeaseRow` deliberately, and in both directions. A `CheckLeaseRow`
 * satisfies it structurally, so the manager passes rows straight through - but a provider
 * cannot reach `cleanup_state` even to read it, which is the strongest available statement of
 * the rule that the manager owns the lifecycle and a provider is a mechanism. It is also what
 * lets the acquisition's own unwind call `handBack` for a tree whose row does not exist yet,
 * and could not exist - that path is reached precisely when the INSERT failed.
 */
export interface CheckTreeRef {
  attemptId: string;
  repoRoot: string;
  leasePath: string;
  holderToken: string;
  leaseId: string | null;
  /** The identity a provider recorded for the tree when it took it, if it records one. */
  treeIdentity?: string | null;
  /** The registration a provider recorded for the tree when it took it, if it records one. */
  treeRegistration?: string | null;
  /** That registration directory's identity when it was recorded. */
  treeRegistrationIdentity?: string | null;
  /** What an earlier hand-back asked a person to do, still unanswered; null when nothing. */
  attention?: string | null;
  /**
   * Records, once, the registration a lease created before tree registrations were recorded
   * was found to have, so every later pass checks that very directory rather than scanning.
   */
  recordRegistration?: (name: string, identity: string) => void;
  /** Whether git's removal is barred for this pre-identity path, whatever stands there later. */
  guarded?: boolean;
  /** Bars git's removal for this pre-identity path until the lease settles; never shown to anyone. */
  recordGuard?: () => void;
  /** Told, before ownership's first git read, what stood at a pre-identity path: identity or null. */
  observeTree?: (identity: string | null) => void;
  /** What `observeTree` was told this pass; undefined when nothing was observed. */
  observedTreeIdentity?: string | null;
}

/** What a provider found when it asked who holds a tree. See `CheckTreeProvider.ownership`. */
export type CheckTreeOwnership =
  /** We failed to LOOK. Proves nothing, authorises nothing - see `resolveLocked`. */
  | { state: "unreadable"; reason: string }
  /** The tree is not held at all: a prior return already succeeded. */
  | { state: "gone" }
  /** Held, under this label. The MANAGER compares it against the row's token, not us. */
  | { state: "held"; holder: string };

/** What a provider is asked for when it takes a tree for one attempt. */
export interface CheckTreeAcquireInput {
  repoRoot: string;
  attemptId: string;
  baseSha: string;
  /** Told when a dependency claim is about to run inside the acquisition. See `acquireForAttempt`. */
  onClaimStart?: () => void;
  /** Stops the acquisition's dependency claim, whether it is running or has yet to start. */
  signal?: AbortSignal;
  /** False takes the tree without the repository's dependency claim. See `acquireForAttempt`. */
  runClaim?: boolean;
}

/** A tree a provider took, and what its dependency claim said, when one ran inside the take. */
export interface CheckTreeTaken {
  path: string;
  holderToken: string;
  leaseId: string | null;
  /** The created tree's `<dev>:<ino>`, for a provider whose repair needs to know it later. */
  treeIdentity?: string | null;
  /** The created tree's registration name, for the same repair. */
  treeRegistration?: string | null;
  /** And that registration directory's `<dev>:<ino>`. */
  treeRegistrationIdentity?: string | null;
  /** Present only when a claim ran during the take and failed. The tree is still ours. */
  claimFailure?: CheckClaimFailure;
}

/** A failed dependency claim, with the fingerprint paths of the claim that ran. */
export interface CheckClaimFailure {
  warning: WorktreeClaimWarning;
  fingerprintPaths: string[];
}

/**
 * The dependency claim in an attempt's tree failed, so the check's Command must not run.
 *
 * Thrown by `acquireForAttempt` only AFTER the tree is confirmed back, so a caller that catches
 * it owns no lease and has nothing to clean up. A throw rather than a field on a returned path,
 * so that no caller can be handed a tree whose dependencies are known to be wrong and run in it
 * by forgetting to look. Who owns the failure, the change or the machine, is the runtime's
 * question: see `CheckRuntime`.
 */
export class CheckDependencyClaimError extends Error {
  constructor(readonly failure: CheckClaimFailure) {
    super(`the dependency claim failed at step ${failure.warning.step} of ${failure.warning.stepCount}`);
    this.name = "CheckDependencyClaimError";
  }
}

/**
 * Everything `CheckLeaseManager` needs from a worktree source, and the only route it has to
 * one.
 *
 * The manager's state machine - the four release outcomes, every `cleanup_state` write, the
 * pins, the backoff, the reclamation pass - is provider-agnostic and stays where it is. What
 * moves behind here is exactly the set of operations that name a specific mechanism, so that
 * a second mechanism is an implementation rather than a second copy of the state machine.
 *
 * `ownership` returns a shape rather than a boolean because the two mechanisms answer with
 * different authority. A pool SLOT is handed out over and over, so a path alone says nothing
 * about who holds it and the holder token is the whole of the available identity. A tree cut
 * for one attempt lives at a path derived from an attempt id, which is unique forever and
 * never reused, so presence at that path is ownership by construction. Collapsing that
 * asymmetry into a boolean would hide which of the two a given answer came from.
 */
export interface CheckTreeReleaseProvider {
  /** The EXISTING union `Task.provider` and `teardownWorktree` already use. */
  readonly kind: WorktreeProvider;
  /** Who holds this path now, read from the provider's own bookkeeping. */
  ownership(ref: CheckTreeRef): Promise<CheckTreeOwnership>;
  /** Hand the tree back using only the provider's exact persisted identity. */
  handBack(ref: CheckTreeRef): Promise<RunResult>;
  /** Serialize provider work when the provider needs it. */
  withLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T>;
}

/** Release providers selected for new checks. Legacy Treehouse intentionally cannot satisfy it. */
export interface CheckTreeProvider extends CheckTreeReleaseProvider {
  /**
   * Take a tree for one attempt, and answer with its realpath plus the token this process
   * will be known by. Throws with an operator-readable cause if no tree was taken.
   *
   * Deliberately does NOT bring the tree to `baseSha` - `pin` does, and the split is
   * load-bearing rather than stylistic. The manager writes its durable row between the two,
   * so a daemon killed during the reset still finds the resource it is holding, and the
   * acquisition's unwind can tell "we could not record it" from "we could not prepare it".
   * `baseSha` is passed here anyway because a provider that CREATES a tree (rather than
   * being handed a warm one) can start it at the right commit in one step.
   */
  acquire(input: CheckTreeAcquireInput): Promise<CheckTreeTaken>;
  /** Bring an already-taken tree to `baseSha`, or throw. Called once the row is durable. */
  pin(input: { repoRoot: string; path: string; baseSha: string }): Promise<void>;
}

/**
 * The pool, behind that interface, and nothing more than that.
 *
 * Every call here is the call this module made inline before the interface existed, including
 * the wording of its errors - the operator-facing string is part of the behaviour, and a
 * check that could not get a tree is read by whoever has to fix the machine.
 */
export class LegacyTreehouseCheckTreeProvider implements CheckTreeReleaseProvider {
  readonly kind: WorktreeProvider = "treehouse";

  constructor(private readonly legacy: LegacyTreehouseService) {}

  async ownership(ref: CheckTreeRef): Promise<CheckTreeOwnership> {
    const identity = await this.legacy.ownership({
      kind: "check",
      id: ref.attemptId,
      path: ref.leasePath,
      leaseId: ref.leaseId,
    });
    if (identity.state === "gone") return { state: "gone" };
    if (identity.state === "blocked") return { state: "unreadable", reason: identity.reason };
    return { state: "held", holder: identity.owner.expectedHolder };
  }

  async handBack(ref: CheckTreeRef): Promise<RunResult> {
    const returned = await this.legacy.executeReturn({
      kind: "check",
      id: ref.attemptId,
      path: ref.leasePath,
      leaseId: ref.leaseId,
    });
    return returned.outcome === "returned"
      ? stubRun({ stdout: "", stderr: "", code: 0 })
      : stubRun({ stdout: "", stderr: returned.reason, code: 1 });
  }

  withLock<T>(_repoRoot: string, fn: () => Promise<T>): Promise<T> {
    return fn();
  }
}

/** Long enough for git to take its shared repository locks on a busy developer machine. */
const GIT_WORKTREE_ADD_TIMEOUT_MS = 60_000;
/**
 * Removing a whole throwaway tree is the slow call. It matches the minute native removal and
 * dispatch's Git teardown already get, because a loaded machine took more than 30 s here. Only
 * an acquisition's own unwind and an intact tree of a lease recorded before tree identities are
 * still removed by git; see `clearInterruptedRemoval`.
 */
const GIT_WORKTREE_REMOVE_TIMEOUT_MS = 60_000;
/** Reading the worktree list and the common directory is quick. */
const GIT_WORKTREE_READ_TIMEOUT_MS = 30_000;

// Git does not lock .git/worktrees: `worktree add` and `list` die on a registration another call is
// creating or removing. So this daemon touches one repository's registrations one call at a time.
const registrationQueues = new Map<string, Promise<void>>();

export function withRegistrationLock<T>(repoRoot: string, operation: () => Promise<T>): Promise<T> {
  const key = canonicalWorktreePath(repoRoot);
  const result = (registrationQueues.get(key) ?? Promise.resolve()).then(operation);
  const settled = result.then(() => {}, () => {});
  registrationQueues.set(key, settled);
  void settled.then(() => { if (registrationQueues.get(key) === settled) registrationQueues.delete(key); });
  return result;
}

/**
 * A one-attempt detached Git worktree, used only after native policy is disabled or the
 * allocator positively refuses an acquisition.
 *
 * Unlike a pool slot, this path is derived from an attempt id that is unique forever and is
 * never reused. That difference is what lets `ownership` treat registration at the path as
 * proof that this is still our tree without an external holder ledger.
 */
export class GitCheckTreeProvider implements CheckTreeProvider {
  readonly kind: WorktreeProvider = "git";

  /**
   * `execute`, `removeEntry` and `beforeRegistrationRemoval` are test seams for the git
   * subprocesses, for the anchored removal of one directory entry, and for the moment between
   * finding a registration and removing it; production always uses the defaults.
   */
  constructor(private readonly deps: {
    execute?: typeof run;
    removeEntry?: EntryRemover;
    beforeRegistrationRemoval?: () => Promise<void> | void;
    storageUnitSink?: StorageUnitSink;
  } = {}) {
    this.execute = deps.execute ?? run;
  }

  private readonly execute: typeof run;

  acquire(input: CheckTreeAcquireInput): Promise<CheckTreeTaken> {
    return withRegistrationLock(input.repoRoot, () => this.addTree(input));
  }

  private async addTree(input: CheckTreeAcquireInput): Promise<CheckTreeTaken> {
    mkdirSync(CHECK_WORKTREES_DIR, { recursive: true });
    const path = join(CHECK_WORKTREES_DIR, input.attemptId);
    if (existsSync(path)) {
      throw new Error(
        `the check worktree path ${path} already exists for attempt ${input.attemptId} - ` +
          "refusing to reuse it",
      );
    }

    const added = await this.execute(
      "git",
      ["-C", input.repoRoot, "worktree", "add", "--detach", path, input.baseSha],
      { timeoutMs: GIT_WORKTREE_ADD_TIMEOUT_MS },
    );
    if (added.code !== 0) {
      throw new Error(describeCommandFailure("git worktree add", added));
    }

    try {
      const created = realpathSync(path);
      storageUnitTouched(created, "created", this.deps.storageUnitSink);
      return {
        path: created,
        // Git has no holder label. The manager still records its normal per-attempt token so
        // the lifecycle row keeps one shape across providers; `ownership` returns that same
        // token only after proving the unique attempt path is still registered.
        holderToken: checkHolderToken(input.attemptId),
        leaseId: null,
        // Recorded with the row, so a repair on any later pass, in any later daemon, deletes
        // only this directory and never whatever has come to occupy its path.
        treeIdentity: directoryIdentity(lstatSync(created, { bigint: true })),
        // And the registration git made for it, so a repair interrupted after the tree's own
        // `.git` is gone still finds it without scanning every other registration.
        ...createdRegistration(created),
      };
    } catch (err) {
      // The add succeeded but no row can name this tree yet. Remove it here, before the
      // manager sees an acquisition, so a failed canonicalisation cannot leak an untracked
      // worktree.
      const removed = await this.remove(input.repoRoot, path);
      const cause = err instanceof Error ? err.message : String(err);
      throw new Error(
        removed.code === 0
          ? cause
          : `${cause} - and the git worktree could not be removed: ${commandFailureText(removed)}`,
      );
    }
  }

  /** The detached add chose the commit; this re-read proves git actually landed there. */
  async pin(input: { repoRoot: string; path: string; baseSha: string }): Promise<void> {
    await verifyHeadIs(input.path, input.baseSha);
  }

  ownership(ref: CheckTreeRef): Promise<CheckTreeOwnership> {
    return withRegistrationLock(ref.repoRoot, () => this.readOwnership(ref));
  }

  private async readOwnership(ref: CheckTreeRef): Promise<CheckTreeOwnership> {
    // Before the first git read of any pass: a pre-identity remnant standing without its
    // `.git` is protected from here on, so a pointer that appears while git is consulted can
    // never route it to git's removal.
    if (!ref.treeIdentity) {
      // What stands at a pre-identity path before git is consulted. If git's own removal is
      // the way it ends, it must be this very directory that reaches it.
      const observed = lstatSync(ref.leasePath, { throwIfNoEntry: false, bigint: true });
      ref.observeTree?.(observed ? directoryIdentity(observed) : null);
    }
    if (!ref.treeIdentity && !ref.guarded) {
      // A pre-identity path standing without its `.git`, or with nothing at all, is barred from
      // git's removal from here on: whatever appears there later - even with a `.git` naming
      // the surviving registration - cannot be proven to be the check's tree. Only a guard is
      // recorded, not a request: nobody is asked anything until a pass finds something a
      // person can act on, so a path that simply stays empty still settles on its own.
      const standing = lstatSync(ref.leasePath, { throwIfNoEntry: false });
      if (!standing || (standing.isDirectory() && !lstatSync(join(ref.leasePath, ".git"), { throwIfNoEntry: false }))) {
        ref.recordGuard?.();
      }
    }
    const listing = await this.listsPath(ref.repoRoot, ref.leasePath);
    if (!listing.ok) return { state: "unreadable", reason: listing.reason };
    if (!listing.listed) {
      // Git no longer registers it - pruned, or a removal stopped after the registration went -
      // but the directory this attempt created may still stand there. Its recorded identity
      // makes it ours to finish, rather than a leftover the lease forgets.
      const standing = ref.treeIdentity ? lstatSync(ref.leasePath, { throwIfNoEntry: false, bigint: true }) : undefined;
      if (standing && standing.isDirectory() && directoryIdentity(standing) === ref.treeIdentity) {
        return { state: "held", holder: ref.holderToken };
      }
      // A pre-identity remnant is not forgotten either just because git stopped listing it - pruned
      // before any pass, or after a person was asked: the hand-back decides, without deleting
      // anything it cannot prove, and the lease stays open showing what is left until it is gone.
      if (!ref.treeIdentity && lstatSync(ref.leasePath, { throwIfNoEntry: false })) {
        return { state: "held", holder: ref.holderToken };
      }
      // Nor its recorded registration: a pass stopped after the registration's `gitdir` went
      // leaves a directory git no longer lists, and only a hand-back removes it.
      if (ref.treeRegistration && ref.treeRegistrationIdentity) {
        const stands = await this.registrationStands(ref.repoRoot, ref.treeRegistration, ref.treeRegistrationIdentity);
        if (stands === null) return { state: "unreadable", reason: "its repository could not be read" };
        if (stands) return { state: "held", holder: ref.holderToken };
      }
      return { state: "gone" };
    }

    // A pool slot is reused, so its path cannot identify its current holder. A git check
    // tree is different: its path contains an attempt id that is unique forever and never
    // reused. Presence in git's own worktree ledger is therefore ownership by construction.
    return { state: "held", holder: ref.holderToken };
  }

  /** Whether `git worktree list` lists this path, or why that could not be read. */
  private async listsPath(
    repoRoot: string,
    path: string,
  ): Promise<{ ok: true; listed: boolean } | { ok: false; reason: string }> {
    const listed = await this.execute(
      "git",
      ["-C", repoRoot, "worktree", "list", "--porcelain"],
      { timeoutMs: GIT_WORKTREE_READ_TIMEOUT_MS },
    );
    if (listed.code !== 0 || listed.outcomeUnknown) {
      return {
        ok: false,
        reason:
          `git worktree list ${
            unansweredOutcome(listed) ?? (listed.outcomeUnknown ? "did not complete" : `exited ${listed.code}`)
          }` +
          (listed.stderr.trim() ? `: ${listed.stderr.trim()}` : ""),
      };
    }
    const wanted = canonicalWorktreePath(path);
    return {
      ok: true,
      listed: listed.stdout
        .split(/\r?\n/)
        .filter((line) => line.startsWith("worktree "))
        .some((line) => canonicalWorktreePath(line.slice("worktree ".length)) === wanted),
    };
  }

  /** Whether the registration directory recorded for a tree is still there, unchanged; null if unknown. */
  private async registrationStands(repoRoot: string, name: string, identity: string): Promise<boolean | null> {
    const common = await readCommonDir(this.execute, repoRoot);
    if (!common.ok) return null;
    const worktrees = join(common.dir, "worktrees");
    // At its recorded name, or - moved within `worktrees/` - wherever its identity is.
    const stands = (entry: string) => {
      const standing = lstatSync(join(worktrees, entry), { throwIfNoEntry: false, bigint: true });
      return !!standing && standing.isDirectory() && directoryIdentity(standing) === identity;
    };
    if (stands(name)) return true;
    try {
      return readdirSync(worktrees).some(stands);
    } catch (err) {
      return errorCode(err) === "ENOENT" ? false : null;
    }
  }

  handBack(ref: CheckTreeRef): Promise<RunResult> {
    return withRegistrationLock(ref.repoRoot, () => this.removeTree(ref));
  }

  private async removeTree(ref: CheckTreeRef): Promise<RunResult> {
    const cleared = await clearInterruptedRemoval(
      ref.repoRoot,
      ref.leasePath,
      ref.treeIdentity ?? null,
      ref.treeRegistration ?? null,
      ref.treeRegistrationIdentity ?? null,
      ref.attention ?? null,
      this.execute,
      this.deps.removeEntry ?? removeEntryAnchored,
      this.deps.beforeRegistrationRemoval,
      ref.recordRegistration,
      ref.observedTreeIdentity,
      ref.guarded ?? false,
      ref.recordGuard,
    );
    if (!cleared.ok) return stubRun({ stdout: "", stderr: cleared.reason, code: 1 });
    if (cleared.cleared) {
      // Finished only when git itself no longer lists the path. A registration this check did
      // not make - under another name, still naming the path - is left intact, and the lease
      // stays open asking a person, rather than settling while git still lists the path.
      const listing = await this.listsPath(ref.repoRoot, ref.leasePath);
      if (!listing.ok) return stubRun({ stdout: "", stderr: `${ref.leasePath}: ${listing.reason}`, code: 1 });
      if (listing.listed) {
        return stubRun({
          stdout: "",
          stderr: `${CHECK_TREE_NEEDS_OPERATOR}Git still lists ${ref.leasePath} through a worktree registration this`
            + " check did not make, so that registration was left intact. Move it out of the repository's"
            + " .git/worktrees directory; the next reclamation pass then settles the lease.",
          code: 1,
        });
      }
      storageUnitTouched(ref.leasePath, "removed", this.deps.storageUnitSink);
      return stubRun({ stdout: "", stderr: "", code: 0 });
    }
    return this.remove(ref.repoRoot, ref.leasePath);
  }

  // Free on purpose: it spans pinning and dependency claims. Registration work is serialised
  // inside `acquire`, `ownership` and `handBack`; the manager's `busy` set guards each attempt.
  withLock<T>(_repoRoot: string, fn: () => Promise<T>): Promise<T> {
    return fn();
  }

  private async remove(repoRoot: string, path: string): Promise<RunResult> {
    // Keep this argv identical to dispatch teardown's git-provider arm.
    const result = await this.execute(
      "git",
      ["-C", repoRoot, "worktree", "remove", "--force", path],
      { timeoutMs: GIT_WORKTREE_REMOVE_TIMEOUT_MS },
    );
    if (result.code === 0) storageUnitTouched(path, "removed", this.deps.storageUnitSink);
    return result;
  }
}

/**
 * Finish a check tree that an interrupted `git worktree remove` left behind.
 *
 * Git removes the working directory first and its administrative directory second. A removal
 * killed part-way, by the timeout above, can delete the tree's `.git` pointer file and leave
 * some of the files and the registration behind. From then on every `git worktree remove
 * --force` exits 128 ("validation failed ... .git does not exist"), the registration stays in
 * `git worktree list`, so `ownership` keeps answering `held`, and the lease could never settle.
 *
 * Such a tree is finished here rather than handed back to git, and so is every other tree whose
 * identity the lease recorded, intact or not, because git only takes a path and resolves it
 * again: whatever stood at that path when it ran is what it would remove. Only an intact tree of
 * a lease recorded before identities, which nothing can bind a removal to, is still handed to
 * `git worktree remove`. The
 * work git would have done is done instead through held directory descriptors, with the
 * anchored native operations managed plans use (`src/server/plans/files.ts`), and it is bound to
 * the directories that were checked rather than to their names:
 *
 *  - The remnant is opened without following a symlink, and its missing `.git` is confirmed
 *    through that descriptor. Exactly one unlocked registration must name the path, every
 *    registration read completely and without blocking; anything else refuses and keeps every
 *    file.
 *  - What is deleted is the CONTENTS of the held remnant, entry by entry through its descriptor,
 *    so a directory or symlink put at the path meanwhile can never receive a delete meant for
 *    it. Only then is the now-empty name removed, with `rmdir`, which removes nothing but an
 *    empty directory: a replacement with anything in it refuses (`ENOTEMPTY`) and stays whole.
 *  - The registration is removed the same way: its directory is held while its `gitdir` is read
 *    and checked, emptied through that descriptor, and its name removed only if empty - the
 *    way `git worktree prune` drops a stale entry, but only this one.
 *
 * The remnant must also be the directory this attempt created: its `<dev>:<ino>` is recorded
 * on the lease row at acquisition, and anything else at the path is refused on every pass. A
 * row written before that column existed has no identity to compare and no other record of the
 * directory, so a non-empty remnant on such a row is never deleted: the refusal says whether it
 * holds files git checked out and what a person should do, and the lease records that request
 * for the run to show. Its empty remnant, or a missing one, is still finished here.
 *
 * Nothing is ever deleted because of the name it has. A failure at any step leaves the lease
 * `returning`, and the next pass starts again from what is left. It is safe only because this
 * path belongs to one attempt forever, which is also why it is refused for any path outside the
 * check worktree directory. A tree whose `.git` is present is left to git.
 */
async function clearInterruptedRemoval(
  repoRoot: string,
  path: string,
  treeIdentity: string | null,
  treeRegistration: string | null,
  treeRegistrationIdentity: string | null,
  attention: string | null,
  execute: typeof run,
  removeEntry: EntryRemover,
  beforeRegistrationRemoval: () => Promise<void> | void = () => {},
  recordRegistration?: (name: string, identity: string) => void,
  observedTreeIdentity?: string | null,
  guarded = false,
  recordGuard?: () => void,
): Promise<{ ok: true; cleared: boolean } | { ok: false; reason: string }> {
  const present = lstatSync(path, { throwIfNoEntry: false, bigint: true });
  const needsOperator = (sentence: string) => ({ ok: false as const, reason: `${CHECK_TREE_NEEDS_OPERATOR}${sentence}` });
  // A pre-identity remnant a person has been asked about stays theirs until they act: nothing
  // that appears in it - a `.git` naming the registration included - proves the directory is
  // the check's, so it is never handed to git, and every refusal keeps asking. The request
  // alone decides this, never what the directory looks like at some moment: while the path
  // exists it is removed only by `rmdir`, and only once it is gone does the registration go.
  // What it is said to hold is still worked out afresh below.
  const askedBefore = treeIdentity === null && attention !== null;
  // Barred from git's removal once any look - this pass's included - saw the path without its
  // `.git`, with nothing there, or with a directory it could not prove. The guard alone bars
  // it: a request for something else, such as unlocking, does not.
  const barredFromGit = treeIdentity === null && guarded;
  // Before EITHER way of removing it - git's, for a tree with its `.git`, or this repair's -
  // whatever stands at the path must be the directory this attempt created. A replacement is
  // never handed to `git worktree remove`, even one whose `.git` names this very registration.
  if (present && treeIdentity !== null && directoryIdentity(present) !== treeIdentity) {
    return needsOperator(occupiedRequest(path));
  }
  const hasGitFile = !!present && !!lstatSync(join(path, ".git"), { throwIfNoEntry: false });
  // Git removes by path, so it is used only where no identity was recorded to bind a removal
  // to: an intact tree of a lease from before identities. Every other tree is removed here,
  // through descriptors of the directory that passed the identity check.
  if (hasGitFile && !barredFromGit && treeIdentity === null) {
    // Git removes by path: only the directory ownership saw before it consulted git may go that
    // way. One that has taken its place since is kept, and a person is asked.
    if (observedTreeIdentity !== undefined && directoryIdentity(present!) !== observedTreeIdentity) {
      recordGuard?.();
      return needsOperator(legacyRequest(path, "it was replaced while this pass checked it, so it"));
    }
    // Git refuses a locked worktree, and no later pass would change that: say how to unlock it.
    const locked = lockedRegistrationOf(path);
    if (locked !== null) return needsOperator(lockRequest(repoRoot, path, locked, ""));
    return { ok: true, cleared: false };
  }
  // Set once this pass has seen a non-empty pre-identity remnant: from then on any refusal -
  // a repository that cannot be read, registrations that cannot be scanned - asks a person,
  // because that request is what keeps the remnant away from git on every later pass.
  let unverifiedRemnant = false;
  // A request is always kept; once this pass holds the remnant, it says what this pass found.
  const refuse = (why: string) => unverifiedRemnant
    ? needsOperator(legacyRequest(path, `this pass could not finish checking it (${why}), so it`))
    : askedBefore
      ? needsOperator(attention!)
      : {
        ok: false as const,
        reason: `${path} ${!present ? "is gone but still registered" : hasGitFile ? "could not be handed back" : "has no .git file"}, and ${why}`,
      };
  // Early refusals too: for an asked-about pre-identity lease, every unresolved outcome keeps
  // asking, so its protection lasts until the lease settles.
  if (present && !present.isDirectory()) {
    return askedBefore ? needsOperator(attention!) : { ok: false, reason: `${path} is not a directory - refusing to repair it` };
  }

  const target = canonicalWorktreePath(path);
  const checkRoot = canonicalWorktreePath(CHECK_WORKTREES_DIR);
  if (!target.startsWith(checkRoot + sep)) {
    return askedBefore
      ? needsOperator(attention!)
      : { ok: false, reason: `${path} is outside ${CHECK_WORKTREES_DIR} - refusing to repair it` };
  }
  const name = basename(target);
  const native = nativePlanFiles();

  const opened: number[] = [];
  const hold = (fd: number) => { opened.push(fd); return fd; };
  try {
    let parent: number | null = null;
    let tree: number | null = null;
    try {
      parent = hold(openDirectoryAnchored(dirname(target)));
    } catch (err) {
      // The check worktree directory itself is gone, and the tree with it: only the
      // registration is left to finish. Anything else - a symlink on the way, a non-directory -
      // is refused.
      if (errorCode(err) !== "ENOENT") {
        return refuse(`it could not be opened without following a symlink: ${errorText(err)}`);
      }
    }
    try {
      if (parent !== null) tree = openEntry(parent, name, constants.O_RDONLY | constants.O_DIRECTORY);
      if (tree !== null) hold(tree);
    } catch (err) {
      return refuse(`it could not be opened without following a symlink: ${errorText(err)}`);
    }
    // The tree we will empty is the one this attempt created, wherever a pass finds it. A
    // directory that has come to occupy the path - on this pass or any earlier one, before or
    // after a restart - is not ours, and stays whole on every pass.
    if (tree !== null && treeIdentity !== null && directoryIdentity(fstatSync(tree, { bigint: true })) !== treeIdentity) {
      return needsOperator(occupiedRequest(path));
    }
    // A pre-identity tree that had no `.git` when this pass began, and has one now: whatever put
    // it there proved nothing about the directory, so the remnant is kept and a person is asked
    // - which also keeps every later pass, and git, away from it until the lease settles.
    if (tree !== null && treeIdentity === null && !barredFromGit && !hasGitFile && entryPresent(tree, ".git")) {
      return needsOperator(legacyRequest(path, "a .git file appeared in it while it was being checked, so it"));
    }
    // Observed here, before anything else is awaited: a pre-identity remnant is removed only if
    // it is empty now, and then only by `rmdir`, which fails rather than delete anything added
    // to it since.
    const unprovenEmpty = tree !== null && treeIdentity === null && native.readPlanDirectory(tree).length === 0;
    // Any pre-identity remnant seen without its `.git` - empty or not - is protected from here
    // on. An empty one is still removed by `rmdir` later in this pass and settles; but if it
    // fills, or the pass fails, the request is already on the lease.
    unverifiedRemnant = tree !== null && treeIdentity === null;
    // Persisted now, before this pass waits on git: if the daemon stops before the pass ends,
    // the next one still finds the request and keeps git away from this remnant. The pass's own
    // outcome replaces the wording once it has one.
    if (unverifiedRemnant && !barredFromGit) recordGuard?.();

    const common = await readCommonDir(execute, repoRoot);
    if (!common.ok) return refuse(`its repository could not be read: ${common.reason}`);
    const commonDir = common.dir;
    const adminRoot = join(commonDir, "worktrees");

    let gitDirectory: number;
    try {
      gitDirectory = hold(openDirectoryAnchored(realpathSync(commonDir)));
    } catch (err) {
      return refuse(`its repository could not be opened without following a symlink: ${errorText(err)}`);
    }
    // A tree created with its registration recorded goes straight to that registration, which
    // must still name it back: an unrelated, malformed entry elsewhere in the repository cannot
    // hold up its hand-back on any pass, however far an earlier one got. Without that record
    // only a complete scan can establish that exactly one registration names the path.
    let admin: { name: string; locked: boolean; identity: string | null } | undefined;
    const replacedRegistration = (name: string) => needsOperator(
      `The Git worktree registration at ${join(adminRoot, name)} is not the one Git made for this check,`
        + ` so it was left intact${tree !== null ? `, and so was ${path}` : ""}. Move it out of ${adminRoot}`
        + (tree === null
          ? "; the next reclamation pass then settles the lease."
          : treeIdentity !== null
            ? `; the next reclamation pass then deletes ${path}, which is still this check's tree, and settles the lease.`
            // An unverified remnant still stands too, and needs its own step.
            : `. ${path} was leased before Mission Control recorded check tree identities and cannot be`
              + ` proven to be this check's tree: if it is the check's leftover, delete ${path}; otherwise`
              + ` move it out of ${path}. The next reclamation pass then settles the lease.`),
    );
    if (treeRegistration !== null && (treeIdentity !== null || treeRegistrationIdentity !== null)) {
      const recorded = await recordedRegistration(
        gitDirectory, adminRoot, treeRegistration, treeRegistrationIdentity, target, beforeRegistrationRemoval,
      );
      if (!recorded.ok) return recorded.replaced ? replacedRegistration(treeRegistration) : refuse(recorded.reason);
      admin = recorded.admin;
    } else {
      const scanned = registrationsNaming(gitDirectory, adminRoot, target);
      if (!scanned.ok) return refuse(`its Git worktree registrations could not be read: ${scanned.reason}`);
      if (scanned.admins.length > 1) {
        // Named, so a person can tell which ones this check did not make - and asked about now,
        // in place of whatever an earlier pass asked, since that step may already be done.
        const names = scanned.admins.map((found) => join(adminRoot, found.name)).sort().join(", ");
        const remnantStep = tree !== null && treeIdentity === null && !unprovenEmpty
          ? ` ${path} was leased before Mission Control recorded check tree identities and cannot be proven to be`
            + ` this check's tree, so it was left intact too: if it is the check's leftover, delete ${path};`
            + ` otherwise move it out of ${path}.`
          : "";
        return needsOperator(
          `${scanned.admins.length} Git worktree registrations name ${path}: ${names}. None was removed. Move`
            + ` the ones this check did not make out of ${adminRoot}.${remnantStep}`
            + " The next reclamation pass then settles the lease.",
        );
      }
      admin = scanned.admins[0];
      // The registration a lease without a record was found to have is recorded before anything
      // is removed, so a later pass checks that very directory - and a copy put at its name is
      // refused on every pass after this one, not taken for the only match.
      if (admin?.identity && treeRegistration === null) recordRegistration?.(admin.name, admin.identity);
    }
    // Confirmed absent - not unreadable, not mismatched, which refuse above. A tree whose
    // identity was verified is still this attempt's to delete without one; a pre-identity
    // remnant has nothing else to go on, and is refused.
    if (tree !== null && !admin && treeIdentity === null && !unprovenEmpty) {
      // What is left for a person to do now, not what an earlier pass asked: a request about a
      // registration that has since gone would only repeat a step already taken.
      return needsOperator(legacyRequest(path, "no Git worktree registration names it any more, so it"));
    }
    if (admin?.locked) {
      // Kept locked - the lock is someone's decision - and the request says how to lift it,
      // with the remnant's own step while an unverified one still stands, worked out afresh on
      // every pass so it never repeats a step already taken.
      const remnantStep = tree !== null && treeIdentity === null && !unprovenEmpty
        ? `${path} was leased before Mission Control recorded check tree identities and cannot be proven to be`
          + ` this check's tree, so it was left intact: if it is the check's leftover, delete ${path}; otherwise`
          + ` move it out of ${path}. `
        : "";
      return needsOperator(lockRequest(repoRoot, path, join(adminRoot, admin.name), remnantStep));
    }

    // A lease recorded before tree identities has no identity to compare, and git keeps no
    // record of the directory itself - only of the files it wrote into it. A file whose inode
    // is the one git recorded identifies that FILE, not the directory around it, so it informs
    // what the operator is told and never authorises a delete. An empty remnant has nothing to
    // lose, and its name is removed only while it is empty; anything else is kept.
    const unproven = async (state: string | null): Promise<{ ok: false; reason: string }> => {
      let evidence = state;
      if (evidence === null) {
        let compared: CheckoutComparison;
        try {
          compared = await compareWithCheckout(repoRoot, tree!, gitDirectory, admin!.name, execute);
        } catch (err) {
          compared = { outcome: "skipped", why: errorText(err) };
        }
        evidence = compared.outcome === "holds"
          ? "it holds files Git checked out for this attempt, but the directory itself"
          : compared.outcome === "none"
            ? "none of its files is one Git checked out for this attempt, so it"
            : `its files were not compared with Git's checkout (${compared.why}), so it`;
      }
      return needsOperator(legacyRequest(path, evidence));
    };
    if (tree !== null && treeIdentity === null) {
      if (!unprovenEmpty) return await unproven(null);
      if (removeEmptyName(parent!, name) !== null) {
        return await unproven("it was empty when this pass looked but not when it was removed, so it");
      }
    } else if (tree !== null) {
      try {
        await emptyHeld(tree, removeEntry);
      } catch (err) {
        return refuse(`its files could not be deleted: ${errorText(err)}`);
      }
      const removed = removeEmptyName(parent!, name);
      if (removed !== null) return refuse(removed);
    }
    if (!admin) return { ok: true, cleared: true };

    await beforeRegistrationRemoval();
    try {
      const worktrees = hold(native.openPlanEntry(gitDirectory, "worktrees", constants.O_RDONLY | constants.O_DIRECTORY));
      // The directory verified earlier - recorded at creation, or for a pre-identity lease the
      // one the scan matched - and not one put at its name since.
      const verified = treeRegistrationIdentity ?? admin.identity;
      let registration = openEntry(worktrees, admin.name, constants.O_RDONLY | constants.O_DIRECTORY);
      if (registration === null) {
        // Gone from its name since it was checked. Gone altogether is done; moved within
        // `worktrees/` is found by its identity and goes through every check below.
        const moved = verified !== null ? openByIdentity(worktrees, adminRoot, verified) : null;
        if (moved === null) return { ok: true, cleared: true };
        registration = moved.fd;
        admin = { ...admin, name: moved.name };
      }
      hold(registration);
      // Read again through the descriptor that will be emptied, so what was checked is what goes.
      if (verified !== null
          && directoryIdentity(fstatSync(registration, { bigint: true })) !== verified) {
        return replacedRegistration(admin.name);
      }
      const still = readRegistrationAt(registration);
      if (still.state !== "names" || still.locked || namedTree(adminRoot, admin.name, still.target) !== target) {
        return refuse(`its Git worktree registration ${admin.name} changed before it was removed - refusing to remove it`);
      }
      // `gitdir` last: until it goes, an interrupted pass leaves a registration the next can find.
      try {
        await emptyHeld(registration, removeEntry, "gitdir");
      } catch (err) {
        // Locked while it was being removed: the lock is someone's decision, so say how to lift it.
        if (err instanceof EntriesArrivedError && err.names.includes("locked")) {
          return needsOperator(lockRequest(repoRoot, path, join(adminRoot, admin.name), ""));
        }
        throw err;
      }
      const removed = removeEmptyName(worktrees, admin.name);
      if (removed !== null) return refuse(`its Git worktree registration ${removed}`);
      // The name is gone - but was it this directory that went? One moved away while it was
      // being emptied leaves the verified directory under another name; the next pass finds it.
      if (verified !== null) {
        const survivor = openByIdentity(worktrees, adminRoot, verified);
        if (survivor !== null) {
          closeSync(survivor.fd);
          return refuse(`its Git worktree registration moved to ${survivor.name} while it was being removed - the next pass finishes it`);
        }
      }
    } catch (err) {
      return refuse(`its Git worktree registration ${admin.name} could not be removed: ${errorText(err)}`);
    }
    // As `git worktree prune` does: an emptied `worktrees/` goes too. Not empty is fine.
    try { native.unlinkPlanEntry(gitDirectory, "worktrees", true); } catch { /* Other worktrees remain. */ }
    return { ok: true, cleared: true };
  } finally {
    for (const fd of opened.reverse()) closeSync(fd);
  }
}

/**
 * Marks a hand-back refusal that no later pass can resolve on its own: the text after it says
 * what a person has to do. The lease manager records it on the row, where the run reads it.
 */
export const CHECK_TREE_NEEDS_OPERATOR = "operator action needed: ";

/**
 * Prefixes a successful hand-back's stderr when the return itself failed and quarantined the
 * slot, so the pool rebuilds it (Lease-owned slot state). The lease is settled, so cleanup is
 * complete, but the check still notes that its worktree could not be handed back.
 */
export const CHECK_TREE_REBUILDING = "handed to the pool's rebuild: "

/**
 * The budget for the pre-identity diagnostic. It only chooses the wording of an instruction
 * that is already known, so it is kept small: past any of these the comparison is skipped and
 * the instruction is given without it, rather than stalling the daemon on a large checkout.
 */
const CHECKOUT_INDEX_LIMIT = 8 * 1024 * 1024;
/** `ls-files --debug` output budget for that index: six lines per tracked file. */
const CHECKOUT_LISTING_LIMIT = 16 * 1024 * 1024;
/** How many tracked paths one comparison may look up in the remnant. */
const CHECKOUT_ENTRY_LIMIT = 5_000;
/** The index keeps the low 32 bits of a file's device and inode, and of its ctime seconds. */
const INDEX_STAT_MASK = 0xffffffffn;
const NS_PER_SECOND = 1_000_000_000n;

type CheckoutComparison =
  | { outcome: "holds"; why?: never }
  | { outcome: "none"; why?: never }
  | { outcome: "skipped"; why: string };

type IndexEntry = { path: string; dev: bigint; ino: bigint; ctimeNs: bigint };
/** What an index lists, within the budget: its first entries, or why it could not be listed. */
type IndexListing = { entries: IndexEntry[]; truncated: boolean } | { skipped: string };

/**
 * Index listings already parsed, by registration and index. Listing an index is the expensive
 * step, and a remnant waiting on a person is retried on every pass, so it is done once per
 * index rather than once per pass. The remnant is NOT part of this: its files are looked up
 * again on every pass, so what the operator is told describes the remnant as it is now.
 */
const indexListings = new Map<string, IndexListing>();
const INDEX_LISTINGS_KEPT = 16;

/**
 * Whether a held remnant holds, right now, at least one file its registration's checkout
 * wrote: a tracked path whose device and inode are the ones git recorded when it wrote that
 * file, and that was born no later than git last recorded it. Evidence about files only, for
 * the operator's diagnostic; git records nothing about the directory.
 *
 * The registration's `index` is read through the held registration directory and handed to
 * git as a private copy, so git parses it (every index version and object format) without
 * being given a path anyone else controls. Tracked paths are then looked up inside the held
 * remnant one at a time, one component at a time without following a symlink, stopping at the
 * first match. Every step is inside the budget above.
 */
async function compareWithCheckout(
  repoRoot: string,
  tree: number,
  gitDirectory: number,
  adminName: string,
  execute: typeof run,
): Promise<CheckoutComparison> {
  const listing = await listCheckout(repoRoot, gitDirectory, adminName, execute);
  if ("skipped" in listing) return { outcome: "skipped", why: listing.skipped };
  for (const entry of listing.entries) {
    const stat = trackedFileStat(tree, entry.path);
    if (stat && isRecordedFile(stat, entry)) return { outcome: "holds" };
  }
  return listing.truncated
    ? { outcome: "skipped", why: `more than ${CHECKOUT_ENTRY_LIMIT} tracked files to compare` }
    : { outcome: "none" };
}

async function listCheckout(
  repoRoot: string,
  gitDirectory: number,
  adminName: string,
  execute: typeof run,
): Promise<IndexListing> {
  const native = nativePlanFiles();
  const worktrees = native.openPlanEntry(gitDirectory, "worktrees", constants.O_RDONLY | constants.O_DIRECTORY);
  let index: Buffer;
  let key: string;
  try {
    const registration = native.openPlanEntry(worktrees, adminName, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      const fd = openEntry(registration, "index", constants.O_RDONLY);
      if (fd === null) return { skipped: "its Git index is missing" };
      try {
        const stat = fstatSync(fd, { bigint: true });
        if (!stat.isFile()) return { skipped: "its Git index is not a regular file" };
        if (stat.size > BigInt(CHECKOUT_INDEX_LIMIT)) {
          return { skipped: `its Git index is larger than ${CHECKOUT_INDEX_LIMIT / 1024 / 1024} MiB` };
        }
        key = [adminName, directoryIdentity(stat), stat.size, stat.mtimeNs, stat.ctimeNs].join("|");
        const known = indexListings.get(key);
        if (known) return known;
        index = readFileSync(fd);
      } finally {
        closeSync(fd);
      }
    } finally {
      closeSync(registration);
    }
  } finally {
    closeSync(worktrees);
  }

  const listing = await parseIndex(repoRoot, index, execute);
  indexListings.set(key, listing);
  if (indexListings.size > INDEX_LISTINGS_KEPT) indexListings.delete(indexListings.keys().next().value!);
  return listing;
}

async function parseIndex(repoRoot: string, index: Buffer, execute: typeof run): Promise<IndexListing> {
  const scratch = mkdtempSync(join(tmpdir(), "mission-control-check-index-"));
  try {
    const copy = join(scratch, "index");
    writeFileSync(copy, index, { flag: "wx" });
    const listed = await execute("git", ["-C", repoRoot, "ls-files", "-z", "--debug"], {
      timeoutMs: GIT_WORKTREE_READ_TIMEOUT_MS,
      env: { ...process.env, GIT_INDEX_FILE: copy },
      maxBuffer: CHECKOUT_LISTING_LIMIT,
    });
    if (listed.overflowed) {
      return { skipped: `its Git index lists more than ${CHECKOUT_LISTING_LIMIT / 1024 / 1024} MiB of files` };
    }
    if (listed.code !== 0) return { skipped: `git ls-files: ${commandFailureText(listed)}` };
    const entries: IndexEntry[] = [];
    for (const entry of indexEntries(listed.stdout)) {
      if (entries.length === CHECKOUT_ENTRY_LIMIT) return { entries, truncated: true };
      entries.push(entry);
    }
    return { entries, truncated: false };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * The entries of `git ls-files -z --debug`, parsed lazily so only the budgeted number is
 * kept: each path ends in NUL, and is followed by exactly five newline-ended stat lines -
 * ctime, mtime, dev and ino, uid and gid, size and flags.
 */
function* indexEntries(listing: string): Generator<IndexEntry> {
  let cursor = 0;
  while (cursor < listing.length) {
    const end = listing.indexOf("\0", cursor);
    if (end < 0) return;
    const path = listing.slice(cursor, end);
    let next = end + 1;
    let ctimeLine = "";
    let statLine = "";
    for (let line = 0; line < 5; line++) {
      const newline = listing.indexOf("\n", next);
      if (newline < 0) return;
      if (line === 0) ctimeLine = listing.slice(next, newline);
      if (line === 2) statLine = listing.slice(next, newline);
      next = newline + 1;
    }
    cursor = next;
    const ctime = /ctime: (\d+):(\d+)/.exec(ctimeLine);
    const ids = /dev: (\d+)\s+ino: (\d+)/.exec(statLine);
    if (ctime && ids) {
      const ctimeNs = BigInt(ctime[1]!) * NS_PER_SECOND + BigInt(ctime[2]!);
      yield { path, dev: BigInt(ids[1]!), ino: BigInt(ids[2]!), ctimeNs };
    }
  }
}

// A deleted file's inode number is soon handed out again, so a match must also be born by the
// entry's ctime; where a filesystem keeps no birth time it reads 0 and the inode alone decides.
export function isRecordedFile(
  stat: Pick<BigIntStats, "dev" | "ino" | "birthtimeNs">,
  entry: Pick<IndexEntry, "dev" | "ino" | "ctimeNs">,
): boolean {
  if ((stat.dev & INDEX_STAT_MASK) !== entry.dev || (stat.ino & INDEX_STAT_MASK) !== entry.ino) return false;
  const birthNs = ((stat.birthtimeNs / NS_PER_SECOND) & INDEX_STAT_MASK) * NS_PER_SECOND + stat.birthtimeNs % NS_PER_SECOND;
  return birthNs <= entry.ctimeNs;
}

/** A tracked path's stat inside a held tree, reached without following a symlink, or null. */
function trackedFileStat(tree: number, path: string): BigIntStats | null {
  const parts = path.split("/");
  const opened: number[] = [];
  try {
    let directory = tree;
    for (const part of parts.slice(0, -1)) {
      const child = openEntry(directory, part, constants.O_RDONLY | constants.O_DIRECTORY, true);
      if (child === null) return null;
      opened.push(child);
      directory = child;
    }
    const file = openEntry(directory, parts.at(-1)!, constants.O_RDONLY, true);
    if (file === null) return null;
    try {
      const stat = fstatSync(file, { bigint: true });
      return stat.isFile() ? stat : null;
    } finally {
      closeSync(file);
    }
  } catch {
    return null;
  } finally {
    for (const fd of opened.reverse()) closeSync(fd);
  }
}

/**
 * What a person is asked to do about a locked registration. The unlock command comes last,
 * with nothing after it, so the text from it to the end is exactly what to paste.
 */
/**
 * The command goes last, on a line of its own, so the line a person copies is the command and
 * nothing else: no sentence punctuation can end up glued to the quoted path.
 */
function lockRequest(repoRoot: string, path: string, registration: string, before: string): string {
  return `${before}Its Git worktree registration ${registration} is locked, so it was left in place. The next`
    + " reclamation pass settles the lease once it is unlocked with this command:\n"
    + `git -C ${shellQuote(repoRoot)} worktree unlock ${shellQuote(path)}`;
}

/** The registration an intact tree's `.git` names, if that registration is locked; else null. */
function lockedRegistrationOf(path: string): string | null {
  try {
    const named = /^gitdir: (.+?)\r?\n?$/.exec(readFileSync(join(path, ".git"), "utf8"));
    if (!named) return null;
    const registration = resolve(path, named[1]!);
    return lstatSync(join(registration, "locked"), { throwIfNoEntry: false }) ? registration : null;
  } catch {
    return null;
  }
}

/** One POSIX shell word, so a command shown to a person can be pasted as it reads. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** `<dev>:<ino>:<birthtime ns>`, read as bigints so a large inode number keeps every digit. */
export function directoryIdentity(stat: Pick<BigIntStats, "dev" | "ino" | "birthtimeNs">): string {
  // The birth time too: a directory deleted and recreated can be given the same inode number,
  // but never the same moment of creation, so a recreated directory never passes for the one
  // that was recorded. Where a filesystem keeps no birth time this reads 0 on both sides.
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

/** The repository's common git directory, absolute - or why it could not be read. */
async function readCommonDir(
  execute: typeof run,
  repoRoot: string,
): Promise<{ ok: true; dir: string } | { ok: false; reason: string }> {
  const common = await execute(
    "git",
    ["-C", repoRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { timeoutMs: GIT_WORKTREE_READ_TIMEOUT_MS },
  );
  if (common.code !== 0) return { ok: false, reason: commandFailureText(common) };
  // Only git's line terminator: a git directory's own name may end in whitespace.
  return { ok: true, dir: common.stdout.replace(/\r?\n$/, "") };
}

/** What a person is asked to do about a directory at a tree's path that is not that tree. */
function occupiedRequest(path: string): string {
  return `${path} is occupied by a directory this check did not create, so it was left intact.`
    + ` Move it out of ${path}; the next reclamation pass then settles the lease.`;
}

/** What a person is asked to do about a pre-identity remnant that cannot be proven the check's. */
function legacyRequest(path: string, evidence: string): string {
  return `${path} was leased before Mission Control recorded check tree identities, and ${evidence}`
    + " cannot be proven to be this check's tree. It was left intact."
    + ` If it is the check's leftover, delete ${path}; otherwise move it out of ${path}.`
    + " The next reclamation pass then settles the lease.";
}

/** Removes one entry of a held directory, recursively and without following a symlink. */
export type EntryRemover = (directory: number, name: string) => Promise<void>;

/** A directory entry is removed recursively from its held parent; anything else is unlinked. */
export async function removeEntryAnchored(directory: number, name: string): Promise<void> {
  const native = nativePlanFiles();
  const child = openEntry(directory, name, constants.O_RDONLY | constants.O_DIRECTORY, true);
  if (child === null) {
    native.unlinkPlanEntry(directory, name, false);
    return;
  }
  closeSync(child);
  await native.removePlanDirectory(directory, name);
}

/**
 * Delete every entry of a held directory through its descriptor, leaving it empty. `last` goes
 * after everything else, so a pass interrupted part-way still leaves it to be recognised by.
 */
async function emptyHeld(directory: number, removeEntry: EntryRemover, last?: string): Promise<void> {
  const names = nativePlanFiles().readPlanDirectory(directory);
  for (const name of names) if (name !== last) await removeEntry(directory, name);
  if (last === undefined) return;
  // Listed again before `last` goes: anything that arrived meanwhile - a lock, say - stops the
  // removal while `last` still identifies the directory, rather than being stranded beside it.
  const arrived = nativePlanFiles().readPlanDirectory(directory).filter((name) => name !== last);
  if (arrived.length > 0) throw new EntriesArrivedError(arrived);
  if (names.includes(last)) await removeEntry(directory, last);
}

/** Entries that appeared in a directory while it was being emptied. */
class EntriesArrivedError extends Error {
  constructor(readonly names: string[]) {
    super(`${names.join(", ")} appeared while it was being removed`);
  }
}

/**
 * `rmdir` the name a held directory was opened by. It removes only an empty directory, so if
 * the name now holds something else with anything in it, that is left whole and refused.
 */
function removeEmptyName(parent: number, name: string): string | null {
  try {
    nativePlanFiles().unlinkPlanEntry(parent, name, true);
    return null;
  } catch (err) {
    return `was replaced after it was validated, and the replacement was left whole - refusing to remove it (${errorText(err)})`;
  }
}

/**
 * The registration a just-created tree's `.git` pointer names - its name and its directory's
 * identity - or nulls if it cannot be read. Read once, at creation, when the tree is this
 * attempt's by construction.
 */
function createdRegistration(tree: string): { treeRegistration: string | null; treeRegistrationIdentity: string | null } {
  try {
    const named = /^gitdir: (.+?)\r?\n?$/.exec(readFileSync(join(tree, ".git"), "utf8"));
    if (!named) return { treeRegistration: null, treeRegistrationIdentity: null };
    const registration = resolve(tree, named[1]!);
    return {
      treeRegistration: basename(registration) || null,
      treeRegistrationIdentity: directoryIdentity(lstatSync(registration, { bigint: true })),
    };
  } catch {
    return { treeRegistration: null, treeRegistrationIdentity: null };
  }
}

/**
 * The registration recorded for a tree, re-read through the held `worktrees/` directory. It
 * must be the directory recorded at creation, still name this tree, and be unlocked. Already gone - or emptied down to its name by an
 * interrupted pass, whose `gitdir` goes last - it is finished here and reads as no registration.
 */
async function recordedRegistration(
  gitDirectory: number,
  adminRoot: string,
  name: string,
  identity: string | null,
  target: string,
  beforeRemoval: () => Promise<void> | void = () => {},
): Promise<{ ok: true; admin: { name: string; locked: boolean; identity: string | null } | undefined } | { ok: false; reason: string; replaced?: true }> {
  const native = nativePlanFiles();
  let worktrees: number | null = null;
  let registration: number | null = null;
  try {
    worktrees = openEntry(gitDirectory, "worktrees", constants.O_RDONLY | constants.O_DIRECTORY);
    if (worktrees === null) return { ok: true, admin: undefined };
    registration = openEntry(worktrees, name, constants.O_RDONLY | constants.O_DIRECTORY);
    let found = name;
    if (registration === null) {
      // Nothing at the recorded name. The directory git made may still be in `worktrees/` under
      // another name - moved there by someone - and still name this tree; it is found by its
      // identity, never by its name, and checked like any other before it is removed.
      if (identity === null) return { ok: true, admin: undefined };
      const moved = openByIdentity(worktrees, adminRoot, identity);
      if (moved === null) return { ok: true, admin: undefined };
      registration = moved.fd;
      found = moved.name;
    } else if (identity !== null && directoryIdentity(fstatSync(registration, { bigint: true })) !== identity) {
      // The very directory git made, on every pass: one put at its name since - even a copy
      // that still names this tree - is someone else's, and is left alone however often this asks.
      return { ok: false, reason: `its Git worktree registration ${name} was replaced`, replaced: true };
    }
    const back = readRegistrationAt(registration);
    if (back.state !== "names") {
      if (native.readPlanDirectory(registration).length === 0) {
        await beforeRemoval();
        // `rmdir` by name removes only an empty directory - possibly one put there since. It is
        // done only once no directory with the verified identity remains; otherwise the
        // verified one moved, and the next pass finds it.
        try { native.unlinkPlanEntry(worktrees, found, true); } catch { /* Not empty now: left for the next pass. */ }
        if (identity !== null) {
          const survivor = openByIdentity(worktrees, adminRoot, identity);
          if (survivor !== null) {
            closeSync(survivor.fd);
            return { ok: false, reason: `its Git worktree registration moved to ${survivor.name} while it was being removed - the next pass finishes it` };
          }
        }
        return { ok: true, admin: undefined };
      }
      return { ok: false, reason: `its Git worktree registration ${found} has no gitdir - refusing to remove it` };
    }
    if (namedTree(adminRoot, found, back.target) !== target) {
      return { ok: false, reason: `its Git worktree registration ${found} does not name it back - refusing to remove it` };
    }
    return { ok: true, admin: { name: found, locked: back.locked, identity } };
  } catch (err) {
    return { ok: false, reason: `its Git worktree registration ${name} could not be read: ${errorText(err)}` };
  } finally {
    if (registration !== null) closeSync(registration);
    if (worktrees !== null) closeSync(worktrees);
  }
}

/**
 * The entry of a held directory that is the directory with this identity, held, or null.
 *
 * Identities are compared with `lstat` on each name, so unrelated entries are never opened: one
 * that cannot be opened - unreadable to this user, say - cannot fail a search that is not about
 * it. Only a match is opened, and its descriptor must show the same identity.
 */
function openByIdentity(directory: number, directoryPath: string, identity: string): { fd: number; name: string } | null {
  for (const entry of nativePlanFiles().readPlanDirectory(directory)) {
    let seen: BigIntStats | undefined;
    try {
      seen = lstatSync(join(directoryPath, entry), { throwIfNoEntry: false, bigint: true });
    } catch {
      continue;
    }
    if (!seen?.isDirectory() || directoryIdentity(seen) !== identity) continue;
    const candidate = openEntry(directory, entry, constants.O_RDONLY | constants.O_DIRECTORY, true);
    if (candidate === null) continue;
    if (directoryIdentity(fstatSync(candidate, { bigint: true })) === identity) return { fd: candidate, name: entry };
    closeSync(candidate);
  }
  return null;
}

/** Whether a held directory has an entry by this name, of any kind. Only ENOENT is absence. */
function entryPresent(directory: number, name: string): boolean {
  try {
    closeSync(nativePlanFiles().openPlanEntry(directory, name, constants.O_RDONLY));
    return true;
  } catch (err) {
    return errorCode(err) !== "ENOENT";
  }
}

/**
 * Open an entry of a held directory without following a symlink, or null if it is absent.
 * With `nonDirectoryAbsent`, an entry that is not a directory, or is a symlink, also reads as
 * absent; otherwise that is thrown.
 */
function openEntry(directory: number, name: string, flags: number, nonDirectoryAbsent = false): number | null {
  try {
    return nativePlanFiles().openPlanEntry(directory, name, flags);
  } catch (err) {
    const code = errorCode(err) ?? "";
    if (code === "ENOENT" || (nonDirectoryAbsent && (code === "ENOTDIR" || code === "ELOOP"))) return null;
    throw err;
  }
}

/** Open an absolute directory one component at a time, refusing a symlink anywhere on the way. */
function openDirectoryAnchored(absolute: string): number {
  const native = nativePlanFiles();
  let parent = openSync("/", constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    for (const name of absolute.split("/").filter(Boolean)) {
      const child = native.openPlanEntry(parent, name, constants.O_RDONLY | constants.O_DIRECTORY);
      closeSync(parent);
      parent = child;
    }
    return parent;
  } catch (err) {
    closeSync(parent);
    throw err;
  }
}

/** The most a `gitdir` file may hold: one path and its terminator. */
const REGISTRATION_GITDIR_LIMIT = 64 * 1024;

type Registration =
  | { state: "absent" }
  | { state: "names"; target: string; locked: boolean; identity?: string };

/**
 * One registration, read through its held directory without blocking.
 *
 * Git skips an entry with no `gitdir`, and so does this. Any other failure - including a
 * `gitdir` that is not a regular file, such as a FIFO, which is opened non-blocking and refused
 * rather than read - is thrown, because it leaves the scan unable to establish a unique match.
 */
function readRegistrationAt(admin: number): Registration {
  const native = nativePlanFiles();
  const file = openEntry(admin, "gitdir", constants.O_RDONLY);
  if (file === null) return { state: "absent" };
  let recorded: string;
  try {
    const stat = fstatSync(file);
    if (!stat.isFile()) throw new Error("not a regular file");
    if (stat.size > REGISTRATION_GITDIR_LIMIT) throw new Error(`larger than ${REGISTRATION_GITDIR_LIMIT} bytes`);
    recorded = readFileSync(file, "utf8").replace(/\r?\n$/, "");
  } finally {
    closeSync(file);
  }
  if (!recorded) return { state: "absent" };
  let locked = true;
  try {
    closeSync(native.openPlanEntry(admin, "locked", constants.O_RDONLY));
  } catch (err) {
    if (errorCode(err) !== "ENOENT") throw err;
    locked = false;
  }
  return { state: "names", target: recorded, locked };
}

/** As `readRegistrationAt`, opening the entry of `worktrees/`; a non-directory is no registration. */
function readRegistration(worktrees: number, name: string): Registration {
  let admin: number | null;
  try {
    admin = openEntry(worktrees, name, constants.O_RDONLY | constants.O_DIRECTORY);
  } catch (err) {
    if (errorCode(err) === "ENOTDIR") return { state: "absent" };
    throw err;
  }
  if (admin === null) return { state: "absent" };
  try {
    const read = readRegistrationAt(admin);
    return read.state === "names"
      ? { ...read, identity: directoryIdentity(fstatSync(admin, { bigint: true })) }
      : read;
  } finally {
    closeSync(admin);
  }
}

/**
 * The tree a registration's `gitdir` names. It names the tree's `.git` file, relative to
 * `worktrees/<id>` when the repository uses relative worktree paths.
 */
function namedTree(adminRoot: string, name: string, recorded: string): string {
  return canonicalWorktreePath(dirname(resolve(adminRoot, name, recorded)));
}

/**
 * The registrations whose `gitdir` names `target`, or why they could not all be read.
 *
 * Only absence is absence: a repository with no linked worktrees has no `worktrees/`, and an
 * entry can vanish or hold no `gitdir` while git works on it. Any other failure means the scan
 * cannot establish a unique match, so it is returned rather than read as "no registration".
 */
function registrationsNaming(
  gitDirectory: number,
  adminRoot: string,
  target: string,
): { ok: true; admins: { name: string; locked: boolean; identity: string | null }[] } | { ok: false; reason: string } {
  const native = nativePlanFiles();
  let worktrees: number;
  try {
    worktrees = native.openPlanEntry(gitDirectory, "worktrees", constants.O_RDONLY | constants.O_DIRECTORY);
  } catch (err) {
    if (errorCode(err) === "ENOENT") return { ok: true, admins: [] };
    return { ok: false, reason: `${adminRoot}: ${errorText(err)}` };
  }
  try {
    const admins: { name: string; locked: boolean; identity: string | null }[] = [];
    for (const name of native.readPlanDirectory(worktrees)) {
      let registration: Registration;
      try {
        registration = readRegistration(worktrees, name);
      } catch (err) {
        return { ok: false, reason: `${join(adminRoot, name, "gitdir")}: ${errorText(err)}` };
      }
      if (registration.state === "names" && namedTree(adminRoot, name, registration.target) === target) {
        admins.push({ name, locked: registration.locked, identity: registration.identity ?? null });
      }
    }
    return { ok: true, admins };
  } catch (err) {
    return { ok: false, reason: `${adminRoot}: ${errorText(err)}` };
  } finally {
    closeSync(worktrees);
  }
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

function errorText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const code = errorCode(err);
  return code && !message.startsWith(code) ? `${code}: ${message}` : message;
}

class NativeCheckNotAcquiredError extends Error {}
class NativeCheckOutcomeUnknownError extends Error {}

/** Native pooled checkout mechanism behind the existing check-domain state machine. */
export class MissionCheckTreeProvider implements CheckTreeProvider {
  readonly kind: WorktreeProvider = "mission";

  constructor(private readonly manager: WorktreeManager) {}

  async acquire(input: CheckTreeAcquireInput): Promise<CheckTreeTaken> {
    const acquired = await this.manager.acquire({
      repositoryPath: input.repoRoot,
      baseSha: input.baseSha,
      owner: { kind: "check", key: input.attemptId },
      awaitingDomainRecord: true,
      // The pool's claim runs inside this lease under the same rules as a task's: skipped on a
      // matching fingerprint, handed over with a warning when it fails.
      runClaim: input.runClaim ?? true,
      ...(input.onClaimStart ? { onClaimStart: input.onClaimStart } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (acquired.outcome === "notAcquired") {
      throw new NativeCheckNotAcquiredError(acquired.reason);
    }
    if (acquired.outcome === "outcomeUnknown") {
      throw new NativeCheckOutcomeUnknownError(acquired.reason);
    }
    return {
      path: acquired.lease.path,
      holderToken: acquired.lease.leaseId,
      leaseId: acquired.lease.leaseId,
      ...(acquired.claimWarning
        ? {
            claimFailure: {
              warning: acquired.claimWarning,
              fingerprintPaths: acquired.claimFingerprintPaths ?? [],
            },
          }
        : {}),
    };
  }

  async pin(input: { path: string; baseSha: string }): Promise<void> {
    // Acquisition already reset and verified the exact commit. Keep the check manager's
    // post-row pin seam as an independent read so its crash/order contract stays unchanged.
    await verifyHeadIs(input.path, input.baseSha);
  }

  async ownership(ref: CheckTreeRef): Promise<CheckTreeOwnership> {
    if (!ref.leaseId) return { state: "unreadable", reason: "native check lease ID is missing" };
    const found = this.manager.lookupLease({
      leaseId: ref.leaseId,
      path: ref.leasePath,
      owner: { kind: "check", key: ref.attemptId },
    });
    if (found.state === "mismatch") {
      return { state: "unreadable", reason: found.reason };
    }
    if (found.state === "missing" || found.state === "released") return { state: "gone" };
    return { state: "held", holder: ref.leaseId };
  }

  async handBack(ref: CheckTreeRef): Promise<RunResult> {
    if (!ref.leaseId) return stubRun({ stdout: "", stderr: "native check lease ID is missing", code: 1 });
    const found = this.manager.lookupLease({
      leaseId: ref.leaseId,
      path: ref.leasePath,
      owner: { kind: "check", key: ref.attemptId },
    });
    if (found.state === "released") {
      this.manager.settleDomainLease(ref.leaseId);
      return stubRun({ stdout: "", stderr: "", code: 0 });
    }
    if (found.state !== "active" || found.lease.owner.kind !== "check") {
      const reason = found.state === "mismatch" ? found.reason : "native check lease is unknown";
      return stubRun({ stdout: "", stderr: reason, code: 1 });
    }
    const released = await this.manager.release(found.lease, { ownerAuthorized: true });
    if (released.outcome === "released" || released.outcome === "alreadyReleased") {
      this.manager.settleDomainLease(ref.leaseId);
      return stubRun({ stdout: "", stderr: "", code: 0 });
    }
    // Lease-owned slot state: a hand-back that ended in quarantine is the pool's to rebuild.
    // The check lets the lease go, so the slot holds no lease anyone references and the next
    // maintenance pass removes and replaces it. Retrying the hand-back could only hold the slot,
    // and its disk, until the same failure stopped repeating.
    if (this.manager.quarantinedLease(found.lease)) {
      this.manager.settleDomainLease(ref.leaseId);
      return stubRun({ stdout: "", stderr: `${CHECK_TREE_REBUILDING}${released.outcome}: ${released.reason}`, code: 0 });
    }
    return stubRun({
      stdout: "",
      stderr: `${released.outcome}: ${released.reason}`,
      code: 1,
    });
  }

  withLock<T>(_repoRoot: string, fn: () => Promise<T>): Promise<T> {
    return fn();
  }
}

// ---- the manager -----------------------------------------------------------

export interface CheckLeaseDeps {
  storageUnitSink?: StorageUnitSink;
  /** `verifyPinnedBase` - the existing full-40-hex check, never a second regex. */
  verifyBase?: (repoRoot: string, baseSha: string) => Promise<string>;
  /**
   * State-machine test seam. Production always omits this and acquires from the native
   * provider; focused lifecycle tests may substitute a modeled provider without creating
   * real Git worktrees.
   */
  acquisitionProvider?: CheckTreeProvider;
  /** Historical release-only compatibility service. It has no acquisition operation. */
  legacy?: LegacyTreehouseService;
  /** The daemon's singleton native allocator. */
  manager?: WorktreeManager;
  now?: () => number;
  /** How many leaked rows one reclamation pass may work through. */
  maxReclaimPerPass?: number;
}

/** The first retry delay after a failed return; doubled per consecutive failure. */
const RECLAIM_BACKOFF_MS = 60_000;
/** The ceiling on that backoff - roughly an hour, after which it retries every pass. */
const RECLAIM_BACKOFF_MAX_MS = 3_600_000;

export class CheckLeaseManager {
  private readonly store: CheckLeaseStore;
  private readonly verifyBase: (repoRoot: string, baseSha: string) => Promise<string>;
  private readonly now: () => number;
  private readonly maxReclaimPerPass: number;

  /**
   * Paths pinned in memory, added SYNCHRONOUSLY the moment acquire returns a path and
   * removed only once the tree is confirmed no longer ours.
   *
   * The durable query already covers everything persisted, so this set exists for exactly
   * one window: between a provider returning a tree and the INSERT committing. That window
   * contains an `await`, so the union of the two sources makes the manager's ownership view
   * true from acquisition rather than only from persistence. Keeping it unconditional preserves
   * one lifecycle across native and disposable providers.
   */
  private readonly justAcquired = new Set<string>();

  /** Attempts whose lease this process handed out and has not been asked to release. */
  private readonly owned = new Set<string>();

  /** Attempts with a lease operation in flight, so reclamation never races the owner. */
  private readonly busy = new Set<string>();

  /** Consecutive failed returns per attempt, and when the next one may be tried. */
  private readonly backoff = new Map<string, { failures: number; nextAt: number }>();

  /** Legacy adapter retained only for rows that already record the Treehouse provider. */
  private readonly treehouse: CheckTreeReleaseProvider;
  /** The default provider for every new check attempt. */
  private readonly mission: CheckTreeProvider;
  private readonly missionManager: WorktreeManager;
  /** The cold, isolated fallback used only after a positive native refusal. */
  private readonly git: CheckTreeProvider;

  /**
   * Every provider this build can reach, keyed by the value a row records.
   *
   * A lookup that can MISS, with no fallback anywhere - which is the recorded-provider
   * contract expressed as code rather than as a comment. A row names the mechanism that
   * actually handed its tree over, and the release path must use that one or none: re-probing
   * the machine would hand a pooled tree to whatever is installed now, and defaulting would
   * do the same thing more quietly. See `providerFor`.
   */
  private readonly providers: ReadonlyMap<WorktreeProvider, CheckTreeReleaseProvider>;

  constructor(db: DatabaseSync = openDb(), deps: CheckLeaseDeps = {}) {
    this.store = new CheckLeaseStore(db);
    this.verifyBase = deps.verifyBase ?? verifyPinnedBase;
    this.now = deps.now ?? Date.now;
    this.maxReclaimPerPass = deps.maxReclaimPerPass ?? 8;
    this.treehouse = new LegacyTreehouseCheckTreeProvider(
      deps.legacy ?? new LegacyTreehouseService(db),
    );
    this.missionManager = deps.manager ?? new WorktreeManager(db, { storageUnitSink: deps.storageUnitSink });
    this.mission = deps.acquisitionProvider ?? new MissionCheckTreeProvider(this.missionManager);
    this.git = new GitCheckTreeProvider({ storageUnitSink: deps.storageUnitSink });
    this.providers = new Map([
      [this.treehouse.kind, this.treehouse],
      [this.mission.kind, this.mission],
      [this.git.kind, this.git],
    ]);
  }

  /**
   * The provider that must take a row's tree back: the one the row RECORDS.
   *
   * Never a fresh probe of this machine, and that is the entire reason the column exists.
   * Re-selecting at release time could strand a historical external lease or hand a disposable
   * worktree to a foreign release implementation.
   *
   * A row naming a provider this build cannot reach throws, which is the fail-closed
   * direction: the row stays live, the pin stays, the tree is kept. `CheckRuntime` already
   * treats a throw from `releaseForAttempt` as an unresolved cleanup and hands the attempt to
   * reclamation, so the tree is not forgotten - it is just not destroyed by a guess.
   */
  private providerFor(row: CheckLeaseRow): CheckTreeReleaseProvider {
    const provider = this.providers.get(row.provider);
    if (!provider) {
      throw new Error(
        `check attempt ${row.attemptId} took ${row.leasePath} from the "${row.provider}" ` +
          "provider, which this build cannot reach - refusing to hand it to a different one",
      );
    }
    return provider;
  }

  /**
   * Contract P, implemented against the two sentinel-defaulted columns. Handed out as an
   * interface so its consumer never reaches the table.
   */
  readonly processes: CheckProcessRegistry = {
    record: (attemptId, pid, startTimeTicks) =>
      this.store.setSupervisor(attemptId, pid, startTimeTicks, this.now()),
    clear: (attemptId) =>
      this.store.setSupervisor(attemptId, NO_SUPERVISOR_PID, NO_SUPERVISOR_TICKS, this.now()),
  };

  /** Every path a check is holding: the durable live rows, union the just-acquired set. */
  pinnedPaths(): string[] {
    return [...new Set([...this.store.livePaths(), ...this.justAcquired])];
  }

  /**
   * Contract R: does this node still own a lease that is not resolved? A retry carries a
   * NEW attempt id and would lease a DIFFERENT tree, so this has to be asked before one is
   * created rather than discovered afterwards.
   */
  unresolvedLeaseForNode(submissionId: string, nodeId: string): boolean {
    return this.store.hasLiveForNode(submissionId, nodeId);
  }

  /** What a person must do before that node's unresolved lease can settle, if anything. */
  cleanupAttentionForNode(submissionId: string, nodeId: string): string | null {
    return this.store.attentionForNode(submissionId, nodeId);
  }

  /**
   * Prove, after its Command finished and before its tree is handed back, that a check attempt's
   * run stood where it was pinned the whole time: its lease row is still `held` by this attempt
   * in this process, the provider still names this attempt's lease and path (for a native slot,
   * `WorktreeManager.lookupLease`), and the tree's HEAD is still the pinned commit. The caller
   * has already proved the process group empty.
   *
   * Only a native pool slot is proved: the other providers keep today's rule, where any cleanup
   * failure withholds the result.
   */
  async proveRun(attemptId: string, headSha: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const row = this.store.get(attemptId);
    if (!row || row.cleanupState !== "held" || !this.owned.has(attemptId)) {
      return { ok: false, reason: "the check lease is no longer held by this attempt" };
    }
    if (row.provider !== "mission") return { ok: false, reason: `a ${row.provider} check tree is not proved` };
    let ownership: CheckTreeOwnership;
    try {
      ownership = await this.providerFor(row).ownership(row);
    } catch (err) {
      return { ok: false, reason: `the check lease could not be looked up: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (ownership.state !== "held" || ownership.holder !== row.holderToken) {
      return { ok: false, reason: "the check lease no longer names this attempt's tree" };
    }
    try {
      await verifyHeadIs(row.leasePath, headSha);
    } catch (err) {
      return { ok: false, reason: `the check tree is no longer at its pinned commit: ${err instanceof Error ? err.message : String(err)}` };
    }
    return { ok: true };
  }

  /**
   * Stop claiming an attempt's lease WITHOUT returning its tree.
   *
   * The one exit a finished check has when its process group could not be proven empty.
   * `releaseForAttempt` is the ordinary exit and it drops this claim in its `finally`, but it
   * also ISSUES the return - and a return is exactly what an unproven group forbids. Without
   * this, a check whose build left something running would stay in `owned` for the life of
   * the daemon, and `reclaimLeaked` skips owned rows on the reasonable assumption that their
   * check is still going. Native maintenance cannot infer check ownership from process state,
   * which is why this class owns its own reclamation.
   *
   * So the claim is dropped and everything protective is kept - the row stays `held`, the pin
   * stays, `unresolvedLeaseForNode` keeps refusing a retry - and the next reclamation pass
   * asks the group-recovery seam again. That pass is the one that eventually proves the
   * stragglers gone and hands the tree back, which is the self-healing direction described on
   * `terminateCheckGroup`.
   */
  handOffForReclaim(attemptId: string): void {
    this.owned.delete(attemptId);
  }

  /**
   * Take an isolated worktree for one check attempt and pin it to the captured commit.
   *
   * Native allocation is the default. A positive refusal before native reservation uses a
   * detached Git worktree instead, preserving the isolation and exact-commit invariants so
   * the check still produces a real verdict. An ambiguous native outcome remains
   * infrastructure and never attempts a second acquisition.
   *
   * Every failure here is infrastructure and never a verdict, with one exception the caller
   * decides: the repository's dependency claim, which runs inside the native lease and against
   * the cold fallback's tree alike. A claim that fails hands the tree straight back and throws
   * `CheckDependencyClaimError`, so a returned path always has its claim behind it.
   */
  async acquireForAttempt(input: {
    attemptId: string;
    submissionId: string;
    nodeId: string;
    repoRoot: string;
    headSha: string;
    /**
     * Told once when a dependency claim is about to run for this attempt, synchronously and
     * never for a claim the fingerprint skips. The check runtime gives up its check slot here.
     */
    onClaimStart?: () => void;
    /**
     * Aborted when the attempt's run is cancelled. An attempt already aborted takes no tree at
     * all. Otherwise the dependency claim follows the signal in a pool slot and in the cold
     * fallback alike: a running claim stops, and one that registers after the abort stops before
     * its first step. Either way the attempt ends with the dependency failure a stop produces.
     */
    signal?: AbortSignal;
    /**
     * False for a Command that installs and runs nothing from the tree's dependencies - a
     * CodeRabbit review reads the commit only - so neither the pool slot nor the cold fallback
     * runs the repository's claim for it. Defaults to true.
     */
    runClaim?: boolean;
  }): Promise<string> {
    const { attemptId, repoRoot } = input;
    const runClaim = input.runClaim ?? true;
    // Claimed SYNCHRONOUSLY, before the first await, and this ordering is the guard rather
    // than a detail. Every check below reads state that a concurrent call for the same
    // attempt could still change: two callers that both got past `store.get` would each
    // lease a tree, the second would fail its INSERT on the primary key, and its unwind
    // would then act on `attemptId` - deleting the FIRST caller's row. That caller keeps a
    // live tree with no durable record of it, and domain recovery would have no row to collect.
    if (this.busy.has(attemptId)) {
      throw new Error(
        `check attempt ${attemptId} is already acquiring a lease - ` +
          "refusing to take a second lease for one attempt",
      );
    }
    this.busy.add(attemptId);
    try {
      if (input.signal?.aborted) {
        throw new Error(`check attempt ${attemptId} was cancelled before it took a worktree`);
      }
      // Resolved BEFORE anything is leased, so a caller naming a commit this repository does
      // not have costs an error rather than a pool slot that then has to be unwound.
      const baseSha = await this.verifyBase(repoRoot, input.headSha);
      // A live row means the resource is still owned. A terminal row means this attempt
      // has already had its turn, and its retry is a new attempt id. Only a proven
      // unstarted deferral can remove its returned row and reuse the same attempt.
      const existing = this.store.get(attemptId);
      if (existing) {
        throw new Error(
          `check attempt ${attemptId} already holds ${existing.leasePath} (${existing.cleanupState}) - ` +
            "refusing to take a second lease for one attempt",
        );
      }
      // Native is the only pooled provider selected for a new attempt. A positive refusal
      // before reservation degrades once to disposable Git; an ambiguous native outcome
      // fails closed so the same attempt cannot acquire twice.
      let provider = this.mission;
      let taken: CheckTreeTaken;
      const onClaimStart = input.onClaimStart;
      const signal = input.signal;
      try {
        taken = await provider.acquire({
          repoRoot,
          attemptId,
          baseSha,
          ...(onClaimStart ? { onClaimStart } : {}),
          ...(signal ? { signal } : {}),
          runClaim,
        });
      } catch (error) {
        if (!(error instanceof NativeCheckNotAcquiredError)) throw error;
        provider = this.git;
        console.warn(
          `[mission-control] native check worktree in ${repoRoot} was not acquired: ` +
            `${error.message} - falling back to a throwaway git worktree`,
        );
        taken = await provider.acquire({ repoRoot, attemptId, baseSha });
      }
      return await provider.withLock(repoRoot, async () => {
        const path = taken.path;
        // Pinned first and synchronously: from here on the reaper must see this path even
        // though the row below has not been written yet.
        this.justAcquired.add(path);
        // Our own pin speaks for this tree from here, so the acquisition's provisional
        // protection can stand down - see `settleLease`. Kept HERE, on this side of the
        // interface, because the two protections hand over to each other and an `await`
        // between them would be a window in which neither covers the tree. Inert for a
        // provider that installed no provisional protection of its own.
        // Whether the row under `attemptId` is OURS. The unwind below may only touch a row
        // this invocation actually wrote: an INSERT can fail because some other row already
        // owns this attempt id or this path, and in that case the row under that key belongs
        // to a live lease somebody else is holding. Deleting it, or flipping it to
        // `returning`, would strip a live tree of its only durable record.
        let inserted = false;
        try {
          this.store.insertHeld({
            attemptId,
            submissionId: input.submissionId,
            nodeId: input.nodeId,
            repoRoot,
            leasePath: path,
            holderToken: taken.holderToken,
            provider: provider.kind,
            leaseId: taken.leaseId,
            treeIdentity: taken.treeIdentity ?? null,
            treeRegistration: taken.treeRegistration ?? null,
            treeRegistrationIdentity: taken.treeRegistrationIdentity ?? null,
            now: this.now(),
          });
          inserted = true;
          if (taken.leaseId) this.missionManager.settleDomainLease(taken.leaseId);
          // AFTER the row, always. Bringing the tree to the commit is the expensive step and
          // the one that can be interrupted, so the record of what we are holding has to
          // exist before it starts - and the unwind below distinguishes "we could not record
          // it" from "we could not prepare it" on exactly that basis.
          await provider.pin({ repoRoot, path, baseSha });
          // The cold fallback runs the repository's claim too, against its own disposable
          // tree, once that tree is recorded and pinned: a failure or a stop in it then unwinds
          // through the same hand-back below as any other preparation failure.
          let claimFailure = taken.claimFailure;
          if (provider === this.git && runClaim) {
            const claimed = await this.missionManager.claimDisposableTree({
              repositoryPath: repoRoot,
              path,
              baseSha,
              owner: { kind: "check", key: attemptId },
              ...(onClaimStart ? { onClaimStart } : {}),
              ...(signal ? { signal } : {}),
            });
            if (claimed.kind === "deferred") throw new LiveRunDraining();
            if (claimed.kind === "unproven") throw new Error(claimed.reason);
            if (claimed.kind === "failed") {
              claimFailure = { warning: claimed.warning, fingerprintPaths: claimed.fingerprintPaths };
            }
          }
          // A failed claim does not run the Command, so the tree has no further use to this
          // attempt. It goes back through the unwind below, which confirms the return before
          // the typed error reaches the caller.
          if (claimFailure) throw new CheckDependencyClaimError(claimFailure);
        } catch (err) {
          // The lease is LIVE and we are about to throw, so nothing downstream will ever
          // record this tree - the pool would lose the slot permanently. Hand it back while
          // we still know it is ours and nothing has been launched into it, and only drop
          // the row and the pin once that return is CONFIRMED. A return that itself fails
          // rides along with the real cause instead of replacing it, and leaves the lease
          // recorded for reclamation rather than pretending it is gone.
          const cause = err instanceof Error ? err.message : String(err);
          // The same hand-back the release path uses, reached with no row to name it by -
          // which is why a provider takes a `CheckTreeRef` rather than a `CheckLeaseRow`.
          const returned = await provider.handBack({
            attemptId,
            repoRoot,
            leasePath: path,
            holderToken: taken.holderToken,
            leaseId: taken.leaseId,
          });
          if (returned.code === 0) {
            if (inserted) this.store.delete(attemptId);
            this.justAcquired.delete(path);
            // A dependency failure keeps its type, and only here, once the tree is confirmed
            // back: the caller turns it into a verdict, which it may only do with no lease left.
            if (err instanceof CheckDependencyClaimError || err instanceof LiveRunDraining) throw err;
            throw new Error(cause);
          }
          if (inserted) this.store.setState(attemptId, "returning", this.now());
          const mechanism = provider.kind === "mission"
            ? "native lease"
            : provider.kind === "treehouse"
              ? "pool lease"
              : "git worktree";
          throw new Error(
            `${cause} - and the ${mechanism} could not be returned: ` +
              `${commandFailureText(returned)} (${path} is still held` +
              // A tree we could neither record nor return. Naming it is all we can do: there
              // is no row to reclaim it from, so a human has to hand it back.
              (inserted ? ")" : ", and no lease row could be written for it)"),
          );
        }
        this.owned.add(attemptId);
        return path;
      });
    } finally {
      this.busy.delete(attemptId);
    }
  }

  /** Only call for a Command whose release gate stayed closed and whose tree is confirmed back. */
  forgetReturnedUnstartedAttempt(attemptId: string): boolean {
    return this.store.deleteReturnedUnstarted(attemptId);
  }

  /**
   * Hand a check's tree back, idempotently, and only if it is still ours.
   *
   * Four outcomes, and the fourth is the one that matters: a path held by a DIFFERENT token
   * is never returned. Without that rule, a daemon recovering from a crash between a
   * successful return and the row's deletion would return a tree the pool has since leased
   * to someone else, terminating their processes and hard-resetting their work.
   */
  async releaseForAttempt(attemptId: string): Promise<CheckLeaseRelease> {
    if (!this.liveRow(attemptId)) return this.releaseClaimed(attemptId);
    if (this.busy.has(attemptId)) {
      // Another pass is resolving this row, so the claim is not ours to take or drop. Ownership
      // still goes, as on every exit, so reclamation can pick the row up if that pass keeps it.
      this.owned.delete(attemptId);
      return { outcome: "retry", reason: "another pass is already resolving this check lease" };
    }
    this.busy.add(attemptId);
    try {
      return await this.releaseClaimed(attemptId);
    } finally {
      this.busy.delete(attemptId);
    }
  }

  private liveRow(attemptId: string): CheckLeaseRow | null {
    const row = this.store.get(attemptId);
    return row && LIVE_STATES.includes(row.cleanupState) ? row : null;
  }

  /** `releaseForAttempt` for a caller that already holds this attempt's `busy` claim. */
  private async releaseClaimed(attemptId: string): Promise<CheckLeaseRelease> {
    const row = this.liveRow(attemptId);
    // No row, or an already-terminal one: the prior return is accounted for. Complete
    // cleanup without invoking the recorded provider, because there is nothing left to return
    // and a return issued on a hunch is exactly the destructive mistake above.
    if (!row) {
      this.forget(attemptId, this.store.get(attemptId)?.leasePath ?? null);
      return { outcome: "returned" };
    }
    try {
      // From the ROW, never from a fresh probe of this machine - see `providerFor`. Inside the
      // try so a refusal still drops this process's claim on the way out.
      const provider = this.providerFor(row);
      return await provider.withLock(row.repoRoot, () => this.resolveLocked(row, provider));
    } finally {
      this.owned.delete(attemptId);
    }
  }

  /**
   * The identity comparison and the provider-authoritative return as one state-machine step.
   * Providers supply their own fencing: native release uses the durable lease CAS, legacy
   * Treehouse rechecks ID and holder before its externally locked conditional return, and a
   * disposable Git path is unique to the attempt.
   */
  private async resolveLocked(
    row: CheckLeaseRow,
    provider: CheckTreeReleaseProvider,
  ): Promise<CheckLeaseRelease> {
    // What a provider may record about this lease while it looks and while it hands back.
    let observedTreeIdentity: string | null | undefined;
    const records = {
      recordRegistration: (name: string, identity: string) =>
        this.store.recordRegistration(row.attemptId, name, identity, this.now()),
      observeTree: (identity: string | null) => { observedTreeIdentity = identity; },
      recordGuard: () => this.store.recordGuard(row.attemptId, this.now()),
    };
    const owner = await provider.ownership({ ...row, ...records });
    if (owner.state === "unreadable") {
      // A source we could not READ is not a return we attempted, and the difference is
      // load-bearing rather than pedantic. `returning` means AUTHORISED - startup recovery
      // retries such a row without re-consulting group emptiness, precisely because the
      // decision to return it was already made against a tree we had proven was ours and
      // finished. Here we proved neither: we failed to look. Writing `returning` would let
      // one unreadable moment during cleanup become a forced return after the next restart,
      // terminating a check that is still running and hard-resetting its tree - the exact
      // failure the group-recovery seam exists to prevent.
      //
      // So the row keeps whatever authorisation it already had: a `held` row stays `held`
      // and will be asked about its process group; a row that was already `returning`
      // stays authorised, because that verdict was reached honestly.
      return this.retryLater(row, owner.reason);
    }

    // Not held at all: the prior return already succeeded. Issue nothing - the tree is not
    // ours to act on any more - and complete cleanup.
    if (owner.state === "gone") {
      this.settle(row, "returned");
      return { outcome: "returned" };
    }
    // Held by a token that is not ours. Refuse the return, keep the row for audit, and DROP
    // the pin. Keeping the pin would be a different bug: the pin protects OUR lease, and a
    // mismatch is positive proof this tree is not ours, so holding it would outlive the
    // external holder's lease and permanently bar the ordinary reaper from that path - one
    // pool slot lost for the life of the daemon. Dropping it is safe in every sub-case: an
    // external re-lease is genuinely not ours; another check's lease is pinned by its own
    // row; and our own still-running check cannot reach this branch, because its holder
    // token matches by construction.
    if (owner.holder !== row.holderToken) {
      this.settle(row, "lost");
      return { outcome: "lost", holder: owner.holder };
    }
    // Read again: what ownership recorded while it looked is in force for the hand-back too.
    const current = this.store.get(row.attemptId) ?? row;
    const returned = await provider.handBack({ ...current, ...records, observedTreeIdentity });
    if (returned.code !== 0) {
      return this.failedReturn(current, commandFailureText(returned));
    }
    this.settle(row, "returned");
    return returned.stderr.startsWith(CHECK_TREE_REBUILDING)
      ? { outcome: "returned", rebuilding: returned.stderr.slice(CHECK_TREE_REBUILDING.length) }
      : { outcome: "returned" };
  }

  /**
   * A return we authorised and could not complete. The row stays live in `returning`, the
   * pin stays, and no second lease is possible for this attempt - because the resource is
   * still owned and saying otherwise is how an attempt rollover ends up with two writers in
   * one tree. Nothing downstream may treat this as clean.
   */
  private failedReturn(row: CheckLeaseRow, reason: string): CheckLeaseRelease {
    // Authorised: we read the pool, proved the tree was ours, issued the return, and it
    // failed. That verdict survives a restart, which is what `returning` records.
    this.store.setState(row.attemptId, "returning", this.now());
    // A refusal only a person can resolve is recorded where the blocked run reads it. Another
    // outcome clears it on a lease whose tree identity guards every later pass. On a lease
    // recorded before tree identities the request IS the guard - it keeps git and recursive
    // deletion away from a directory nobody has proven is the check's - so nothing short of
    // the lease settling clears it.
    const needsOperator = reason.startsWith(CHECK_TREE_NEEDS_OPERATOR);
    const said = needsOperator ? reason.slice(CHECK_TREE_NEEDS_OPERATOR.length) : reason;
    const guarded = row.treeIdentity === null && row.attention !== null;
    const next = needsOperator ? said : guarded ? row.attention : null;
    if (next !== row.attention) this.store.setAttention(row.attemptId, next, this.now());
    return this.retryLater(row, said);
  }

  /**
   * Back off and try again later, WITHOUT changing what this lease is authorised to do.
   *
   * Split from `failedReturn` so that "we could not look" can never be mistaken later for
   * "we decided and failed". Only the second may skip the group-emptiness question.
   */
  private retryLater(row: CheckLeaseRow, reason: string): CheckLeaseRelease {
    const prior = this.backoff.get(row.attemptId)?.failures ?? 0;
    const failures = prior + 1;
    this.backoff.set(row.attemptId, {
      failures,
      nextAt: this.now() + Math.min(RECLAIM_BACKOFF_MS * 2 ** prior, RECLAIM_BACKOFF_MAX_MS),
    });
    return { outcome: "retry", reason };
  }

  /** Move a row to a terminal state and stop pinning its path. */
  private settle(row: CheckLeaseRow, state: "returned" | "lost"): void {
    this.store.setState(row.attemptId, state, this.now());
    // A settled lease asks nobody anything, whatever a pass recorded on the way.
    this.store.setAttention(row.attemptId, null, this.now());
    this.forget(row.attemptId, row.leasePath);
  }

  private forget(attemptId: string, leasePath: string | null): void {
    if (leasePath !== null) this.justAcquired.delete(canonicalWorktreePath(leasePath));
    this.owned.delete(attemptId);
    this.backoff.delete(attemptId);
  }

  /**
   * Restore the pins durable rows imply, then resolve each row by whichever question it
   * actually needs answered.
   *
   * The pins are live before the first await, and every row is already durable, so its tree
   * stays its own while this runs. The caller may leave the rest running: releasing a tree can
   * take minutes.
   */
  async reconcileOnStartup(recovery: CheckGroupRecovery = refusingGroupRecovery): Promise<void> {
    const rows = this.store.listLive();
    // Synchronous, before the first await: the pins are live from this point even though
    // resolving them below takes subprocesses and time.
    for (const row of rows) this.justAcquired.add(canonicalWorktreePath(row.leasePath));
    for (const row of rows) {
      try {
        await this.resolveRecovered(row, recovery);
      } catch (err) {
        console.error(
          `[mission-control] could not reconcile check lease ${row.leasePath}:`,
          err instanceof Error ? err.message : err,
        );
      }
    }
  }

  /**
   * The rule that separates ownership from emptiness, applied to a row this process did not
   * acquire.
   *
   *  - A `returning` row already had its return AUTHORISED and recorded: the pool was read,
   *    the tree was proven ours, the return was issued, and it failed. Retrying it is all
   *    that is left, and re-asking about the group would strand it behind a seam that may
   *    not be injected. This is only sound because nothing else writes that state - a
   *    release that could not read the pool deliberately leaves the row where it was, so
   *    "unreadable" can never be mistaken for "decided". See `retryLater`.
   *  - A sentinel row never released the supervisor gate, so no branch code ever ran and
   *    there is no group to prove empty. Identity alone authorises its return.
   *  - Anything else may still have a live process group writing into the tree, and
   *    ownership says nothing about that. Only a proven-empty group authorises the return;
   *    `not-empty` and `unknown` keep the row and the pin for a later pass.
   */
  private async resolveRecovered(row: CheckLeaseRow, recovery: CheckGroupRecovery): Promise<void> {
    // Claimed before the group question: startup reconciliation runs un-awaited, so maintenance or
    // an operator recovery can reach this row mid-flight, and two returns can undo `returned`.
    if (this.busy.has(row.attemptId)) return;
    this.busy.add(row.attemptId);
    try {
      if (row.cleanupState === "returning") {
        await this.releaseClaimed(row.attemptId);
        return;
      }
      if (row.supervisorPid === NO_SUPERVISOR_PID && row.supervisorStartTicks === NO_SUPERVISOR_TICKS) {
        await this.releaseClaimed(row.attemptId);
        return;
      }
      if ((await recovery(row.attemptId)) === "empty") {
        await this.releaseClaimed(row.attemptId);
      }
    } finally {
      this.busy.delete(row.attemptId);
    }
  }

  /**
   * Collect check leases nobody is coming back for.
   *
   * Check rows are the only authority that may release their resources, so this bounded pass
   * is their restart recovery. The native manager supplies its cadence after slot reconciliation;
   * historical Treehouse rows route through the release-only compatibility provider.
   *
   * Bounded per pass, and it skips anything this process is actively working on: a lease
   * whose check is still running is not a leak, and a return whose retry is still in backoff
   * is not ready.
   */
  async reclaimLeaked(recovery: CheckGroupRecovery = refusingGroupRecovery): Promise<void> {
    const now = this.now();
    const due = this.store
      .listLive()
      .filter((row) => !this.owned.has(row.attemptId) && !this.busy.has(row.attemptId))
      .filter((row) => (this.backoff.get(row.attemptId)?.nextAt ?? 0) <= now)
      .slice(0, this.maxReclaimPerPass);
    for (const row of due) {
      try {
        await this.resolveRecovered(row, recovery);
      } catch (err) {
        console.error(
          `[mission-control] could not reclaim check lease ${row.leasePath}:`,
          err instanceof Error ? err.message : err,
        );
      }
    }
  }

  /**
   * Non-mutating operator preview through the check domain's own process-group authority.
   * A check this process still owns, an in-flight transition, and an unproven group all
   * remain blockers. The infrastructure panel never tries to infer those states itself.
   */
  async previewOperatorRecovery(
    attemptId: string,
    recovery: CheckGroupRecovery = refusingGroupRecovery,
  ): Promise<CheckOperatorPreview> {
    const row = this.store.get(attemptId);
    if (!row || !LIVE_STATES.includes(row.cleanupState)) {
      return { found: Boolean(row), allowed: false, reason: "check lease is already resolved", row };
    }
    if (this.owned.has(attemptId) || this.busy.has(attemptId)) {
      return { found: true, allowed: false, reason: "check attempt is still active", row };
    }
    if (
      row.cleanupState === "returning" ||
      (row.supervisorPid === NO_SUPERVISOR_PID && row.supervisorStartTicks === NO_SUPERVISOR_TICKS)
    ) {
      return { found: true, allowed: true, reason: null, row };
    }
    const group = await recovery(attemptId);
    return group === "empty"
      ? { found: true, allowed: true, reason: null, row }
      : {
          found: true,
          allowed: false,
          reason: group === "not-empty"
            ? "check process group is still running"
            : "check process-group state is unknown",
          row,
        };
  }

  /** Execute the same recovery decision under this manager's single-flight guard. */
  async recoverForOperator(
    attemptId: string,
    recovery: CheckGroupRecovery = refusingGroupRecovery,
  ): Promise<CheckLeaseRelease | { outcome: "blocked"; reason: string }> {
    if (this.owned.has(attemptId) || this.busy.has(attemptId)) {
      return { outcome: "blocked", reason: "check attempt is still active" };
    }
    this.busy.add(attemptId);
    try {
      const row = this.store.get(attemptId);
      if (!row || !LIVE_STATES.includes(row.cleanupState)) return { outcome: "returned" };
      if (
        row.cleanupState !== "returning" &&
        !(row.supervisorPid === NO_SUPERVISOR_PID && row.supervisorStartTicks === NO_SUPERVISOR_TICKS)
      ) {
        const group = await recovery(attemptId);
        if (group !== "empty") {
          return {
            outcome: "blocked",
            reason: group === "not-empty"
              ? "check process group is still running"
              : "check process-group state is unknown",
          };
        }
      }
      const provider = this.providerFor(row);
      return await provider.withLock(row.repoRoot, () => this.resolveLocked(row, provider));
    } finally {
      this.busy.delete(attemptId);
      this.owned.delete(attemptId);
    }
  }
}
