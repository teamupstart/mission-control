import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { WorktreeOwnerReference } from "./manager.ts";
import { nativeWorktreeOwnerReferenced, releasedTaskDispatch } from "./owners.ts";
import { isLeaseEnvPath } from "./lease-env.ts";

export const WORKTREE_SLOT_STATES = [
  "provisioning",
  "available",
  "leased",
  "returning",
  "pruning",
  "quarantined",
] as const;
export type WorktreeSlotState = (typeof WORKTREE_SLOT_STATES)[number];

/**
 * A slot's dependency claim state. Append-only, like the slot states: a later build adds a
 * value, it never renames one. A NULL column is "never claimed".
 *
 * - `current`: every step of the last claim succeeded; the fingerprint beside it is trusted.
 * - `claiming`: the write-ahead before a claim's first step. Only a live claim holds it, so
 *   startup finding it means the claim was interrupted.
 * - `failed`: the last claim failed, timed out or was stopped; it left no fingerprint.
 * - `interrupted`: startup found `claiming` or `seeding`. The next claim reruns every step.
 * - `seeding`: retired. Dependency seeding, which held it as its write-ahead, was removed; the
 *   value stays because an older build may have written it, and startup marks such a row
 *   `interrupted` like a cut-off `claiming`.
 */
export const WORKTREE_DEPS_STATES = ["current", "claiming", "failed", "interrupted", "seeding"] as const;
export type WorktreeDepsState = (typeof WORKTREE_DEPS_STATES)[number];

/** The write-aheads. Only a live claim holds one, so one found with no claim running was cut off. */
export const WORKTREE_DEPS_WRITE_AHEAD_STATES = ["claiming", "seeding"] as const satisfies readonly WorktreeDepsState[];

export function isDepsWriteAhead(state: string | null): boolean {
  return (WORKTREE_DEPS_WRITE_AHEAD_STATES as readonly string[]).includes(state ?? "");
}

/**
 * Whether a slot's last claim was cut off, so nothing about its dependencies can be trusted:
 * `interrupted`, a write-ahead, or a state a later build wrote.
 * Only no state at all, `current` and `failed` are settled.
 */
export function depsCutOff(state: string | null): boolean {
  return state !== null && state !== "current" && state !== "failed";
}

/**
 * Why a slot was quarantined, as a category of fact rather than its prose. Persisted in
 * `worktree_slots.quarantine_category` and append-only, like the slot states: a later build adds
 * a value, it never renames, reorders or reuses one. A NULL column is a quarantine recorded
 * before categories existed that the migration could not classify, and it is never recovered
 * automatically.
 *
 * - `observation`: an observer did not answer - the process listing, a Git read, the worktree
 *   registration list, or a domain-ownership lookup. Nothing is known to be wrong with the slot.
 * - `state`: a positively observed fact makes the slot unsafe to hand out - dirty or untracked
 *   work, an occupant, a wrong path or common directory, a moved HEAD, a missing or unsafe
 *   registration, or lease identity that is stale or incomplete.
 * - `transition`: an allocator or operator-authored mutation failed or its outcome could not be
 *   proven - a reset, creation, setup command, dependency claim record, lease commit, return,
 *   removal, or an intent startup found interrupted.
 * - `env-ownership`: an older lease has no reliable env copy record and needs operator review
 *   before the slot can be returned or rebuilt.
 */
export const ENV_COPY_OWNERSHIP_QUARANTINE = "env-ownership";
export const WORKTREE_QUARANTINE_CATEGORIES = ["observation", "state", "transition", ENV_COPY_OWNERSHIP_QUARANTINE] as const;
export type WorktreeQuarantineCategory = (typeof WORKTREE_QUARANTINE_CATEGORIES)[number];

/**
 * Which categories reconciliation may return to `available` once every safety fact is proven
 * again. Only a failed observation: it never said anything about the slot, so a later
 * observation that proves it idle is the whole of the evidence. A positively bad fact or an
 * unproven mutation stays quarantined until an operator acts on it.
 */
const QUARANTINE_RECOVERABLE: Record<WorktreeQuarantineCategory, boolean> = {
  observation: true,
  state: false,
  transition: false,
  [ENV_COPY_OWNERSHIP_QUARANTINE]: false,
};

/** The recoverable categories, for the recovery compare-and-swap. */
export const RECOVERABLE_QUARANTINE_CATEGORIES = WORKTREE_QUARANTINE_CATEGORIES
  .filter((category) => QUARANTINE_RECOVERABLE[category]);

/**
 * Whether a stored category is one recovery may act on - a necessary condition only. A slot
 * that still holds a lease is never recovered whatever its category, so a caller asking whether
 * a slot will come back uses `quarantineAutoRecoverable`. Read as a string, so NULL and a value
 * a newer build wrote both fail closed.
 */
export function quarantineRecoverable(category: string | null): boolean {
  return (RECOVERABLE_QUARANTINE_CATEGORIES as readonly string[]).includes(category ?? "");
}

/** Historical Go scans stored a state quarantine with this exact diagnostic prefix. */
export function legacyGoQuarantine(slot: Pick<WorktreeSlotRow, "path" | "quarantineCategory" | "quarantineReason">): boolean {
  if (slot.quarantineCategory !== "state" && slot.quarantineCategory !== null) return false;
  const prefix = `Pool contamination in ${slot.path}: `;
  const reason = slot.quarantineReason;
  return !!reason?.startsWith(prefix) && /^[1-9]\d* ignored Go source file\(s\): /.test(reason.slice(prefix.length));
}

/**
 * Whether reconciliation could ever return this quarantined slot to `available` on its own: a
 * recoverable category or eligible legacy Go quarantine, with no active lease identity.
 * The recovery transition requires the same. A slot quarantined while it held a lease - a leased slot whose owner lookup did not
 * answer, or a legacy reservation stranded by an unanswered recheck - keeps that lease until
 * its owner returns it or an operator destroys it, so it is never promised a recovery.
 */
export function quarantineAutoRecoverable(slot: Pick<WorktreeSlotRow,
  "path" | "quarantineReason" | "quarantineCategory" | "activeLeaseId" | "activeOwnerKind" | "activeOwnerKey">,
  allowLegacyGo = false): boolean {
  return (quarantineRecoverable(slot.quarantineCategory) || (allowLegacyGo && legacyGoQuarantine(slot))) &&
    slot.activeLeaseId === null && slot.activeOwnerKind === null && slot.activeOwnerKey === null;
}

/**
 * Lease-owned slot state: what ends a quarantine reconciliation cannot. `rebuild` when
 * maintenance rebuilds the slot in the background; `task` when it waits for its task to end and
 * its archive to be saved (`TaskManager.destroyTerminalQuarantines`), unless the task is gone and
 * there is no archive left to capture; `operator` while a manual lease holds it, because a manual
 * lease is its operator's until they return it, or an env file needs an ownership decision.
 */
export function rebuildOutlook(slot: Pick<WorktreeSlotRow,
  "activeLeaseId" | "activeOwnerKind" | "lastReleasedOwnerKind" | "quarantineCategory">, taskOwnerGone = false): "rebuild" | "task" | "operator" {
  if (slot.quarantineCategory === ENV_COPY_OWNERSHIP_QUARANTINE) return "operator";
  if (slot.activeLeaseId !== null && slot.activeOwnerKind === "manual") return "operator";
  const lastOwnerKind = slot.activeLeaseId !== null ? slot.activeOwnerKind : slot.lastReleasedOwnerKind;
  if (lastOwnerKind === "task" && !taskOwnerGone) return "task";
  return "rebuild";
}

/**
 * A quarantined slot that never finished provisioning: no lease holds it and none was ever
 * returned from it, so its first reservation failed (a setup command that failed, say). It never
 * served the pool, so removing it owes the pool nothing and is no rebuild.
 */
export function neverProvisioned(slot: Pick<WorktreeSlotRow, "activeLeaseId" | "lastReleasedLeaseId">): boolean {
  return slot.activeLeaseId === null && slot.lastReleasedLeaseId === null;
}

export interface TerminalTaskHandoff {
  current(): boolean;
  /** Apply inside the prune transaction. Return any publication due after commit. */
  releaseInTransaction(db: DatabaseSync): (() => void) | void;
}

export interface WorktreePoolRow {
  id: string;
  gitCommonDirectory: string;
  mainCheckoutRoot: string;
  poolPath: string;
  ordinalHighWater: number;
  lastReconciledAt: number | null;
  reconciliationError: string | null;
  /**
   * Lease-owned slot state's automatic rebuilds of this pool's slots, oldest first, kept for
   * `REBUILD_HISTORY_MS`. A stored value that does not parse reads as empty.
   */
  recentRebuilds: WorktreeSlotRebuild[];
  /** Warm replacements this pool's rebuilds still owe it. Paid as each one is made. */
  replacementsOwed: number;
  createdAt: number;
  updatedAt: number;
}

/** One automatic rebuild: when, which slot ordinal was removed, and the finding that caused it. */
export interface WorktreeSlotRebuild {
  at: number;
  ordinal: number;
  finding: string;
}

/** How long a pool remembers its rebuilds: the notice's window. */
export const REBUILD_HISTORY_MS = 86_400_000;
/** Rebuilds of one pool within `REBUILD_HISTORY_MS` that raise its notice. */
export const REBUILD_NOTICE_THRESHOLD = 3;
/** The most rebuilds a pool remembers, so a pool that rebuilds in a loop cannot grow its row. */
const REBUILD_HISTORY_LIMIT = 50;

/**
 * Whether a slot uses its pool's capacity. Under Lease-owned slot state a quarantined slot does
 * not: it is either moments from its automatic rebuild or held for its task's archive, and
 * neither may block a launch. Otherwise every row counts, as it always has.
 */
export function countsTowardCapacity(slot: Pick<WorktreeSlotRow, "state">, leaseOwned: boolean): boolean {
  return !leaseOwned || slot.state !== "quarantined";
}

function recentRebuilds(value: unknown): WorktreeSlotRebuild[] {
  if (typeof value !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is WorktreeSlotRebuild =>
      typeof entry === "object" && entry !== null &&
      Number.isFinite((entry as WorktreeSlotRebuild).at) &&
      Number.isSafeInteger((entry as WorktreeSlotRebuild).ordinal) &&
      typeof (entry as WorktreeSlotRebuild).finding === "string");
  } catch {
    return [];
  }
}

export interface WorktreeSlotRow {
  id: string;
  poolId: string;
  ordinal: number;
  path: string;
  /** Read as string so a newer append-only state fails closed instead of being coerced. */
  state: string;
  version: number;
  requestedHeadSha: string | null;
  /** After checkout, a selective sweep's JSON path array or lease cleanup phase, copies and saved omissions. */
  returnCleanupIgnored: string | null;
  currentHeadSha: string | null;
  activeLeaseId: string | null;
  /** Null for older leases without a record. An empty list proves nothing was copied. */
  leaseEnvCopies: string[] | null | "invalid";
  activeOwnerKind: string | null;
  activeOwnerKey: string | null;
  leasedAt: number | null;
  killedTaskAttempt: string | null;
  releasedTaskDispatch: number | null;
  lastReleasedLeaseId: string | null;
  lastReleasedOwnerKind: string | null;
  lastReleasedOwnerKey: string | null;
  lastUsedAt: number | null;
  quarantineReason: string | null;
  /**
   * Read as string for the same fail-closed reason as `state`: only `quarantineRecoverable`
   * interprets it. Null on every slot that is not quarantined, and on a legacy quarantine.
   */
  quarantineCategory: string | null;
  /**
   * When the slot entered quarantine. Only that transition writes it, and every transition out
   * clears it; observation refreshes never touch it. Null on a legacy quarantine.
   */
  quarantinedAt: number | null;
  lastError: string | null;
  /** Read as string for the same fail-closed reason as `state`. Null is never claimed. */
  depsState: string | null;
  depsFingerprint: string | null;
  depsInstalledRoots: string | null;
  depsRequireSelectiveReset: boolean;
  returnedInstallProof: string | null;
  /** The sweep moved output out of this slot since its setup command last ran. */
  setupStale: boolean;
  /**
   * The prepared layer: sorted repository-relative paths, without trailing slashes, the slot
   * keeps between leases while Lease-owned slot state is on. Null is "unknown", and every ignored
   * entry is then lease output. A stored value that is not such an array also reads as null.
   */
  preparedLayer: string[] | null;
  /**
   * Lease-owned slot state's one hold: why this quarantined slot, whose last lease was a task,
   * waits for that task's completion archive before it is rebuilt. Null whenever it is not held.
   */
  heldReason: string | null;
  /** The commit the fingerprint was taken at. */
  depsFingerprintSha: string | null;
  depsClaimedAt: number | null;
  /** The last claim's failure: the failing step and its output tail. */
  depsLastError: string | null;
  createdAt: number;
  updatedAt: number;
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function poolRow(row: Record<string, unknown>): WorktreePoolRow {
  return {
    id: String(row.id),
    gitCommonDirectory: String(row.git_common_dir),
    mainCheckoutRoot: String(row.main_checkout_root),
    poolPath: String(row.pool_path),
    ordinalHighWater: Number(row.ordinal_high_water),
    lastReconciledAt: row.last_reconciled_at === null ? null : Number(row.last_reconciled_at),
    reconciliationError: row.reconciliation_error === null ? null : String(row.reconciliation_error),
    recentRebuilds: recentRebuilds(row.recent_rebuilds),
    replacementsOwed: Math.max(0, Number(row.replacements_owed ?? 0) || 0),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

// A preview grant marks its root proof when the install needs selective cleanup.
// The marker alone means there was no root proof for a subsequent preview skip.
const SELECTIVE_INSTALL = "selective:";

function preparedLayer(value: unknown): string[] | null {
  if (typeof value !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((path) => typeof path === "string" && path !== "")
      ? parsed as string[]
      : null;
  } catch {
    return null;
  }
}

function leaseEnvCopies(value: unknown): WorktreeSlotRow["leaseEnvCopies"] {
  if (value == null) return null;
  const paths = preparedLayer(value);
  return paths?.every(isLeaseEnvPath) ? paths : "invalid";
}

const LeaseCleanupSchema = z.object({
  phase: z.enum(["clean", "output"]),
  envCopies: z.array(z.string()).nullable(),
  omittedPaths: z.array(z.string().min(1)),
});
const ReturnCleanupSchema = z.union([LeaseCleanupSchema, z.array(z.string().min(1))]);
type LeaseCleanup = z.infer<typeof LeaseCleanupSchema>;
type LeaseCleanupInventory = Omit<LeaseCleanup, "phase">;

/** Only the original env record can resume a lease clean. Older selective returns store a path array. */
export function pendingReturnCleanup(slot: WorktreeSlotRow): LeaseCleanup | "invalid" | string[] | null {
  return parseReturnCleanup(slot.returnCleanupIgnored, slot.leaseEnvCopies);
}

function parseReturnCleanup(raw: string | null, expectedCopies: WorktreeSlotRow["leaseEnvCopies"]): LeaseCleanup | "invalid" | string[] | null {
  if (raw === null) return null;
  try {
    const parsed = ReturnCleanupSchema.parse(JSON.parse(raw));
    if (Array.isArray(parsed)) return parsed;
    return JSON.stringify(parsed.envCopies) === JSON.stringify(expectedCopies) ? parsed : "invalid";
  } catch {
    return "invalid";
  }
}

function slotRow(row: Record<string, unknown>): WorktreeSlotRow {
  const storedRoots = nullableString(row.deps_installed_roots);
  const depsRequireSelectiveReset = storedRoots?.startsWith(SELECTIVE_INSTALL) === true;
  return {
    id: String(row.id),
    poolId: String(row.pool_id),
    ordinal: Number(row.ordinal),
    path: String(row.path),
    state: String(row.state),
    version: Number(row.version),
    requestedHeadSha: row.requested_head_sha === null ? null : String(row.requested_head_sha),
    returnCleanupIgnored: nullableString(row.return_cleanup_ignored),
    currentHeadSha: row.current_head_sha === null ? null : String(row.current_head_sha),
    activeLeaseId: row.active_lease_id === null ? null : String(row.active_lease_id),
    leaseEnvCopies: leaseEnvCopies(row.lease_env_copies),
    activeOwnerKind: row.active_owner_kind === null ? null : String(row.active_owner_kind),
    activeOwnerKey: row.active_owner_key === null ? null : String(row.active_owner_key),
    leasedAt: row.leased_at === null ? null : Number(row.leased_at),
    killedTaskAttempt: nullableString(row.killed_task_attempt),
    releasedTaskDispatch: row.released_task_dispatch == null ? null : Number(row.released_task_dispatch),
    lastReleasedLeaseId:
      row.last_released_lease_id === null ? null : String(row.last_released_lease_id),
    lastReleasedOwnerKind:
      row.last_released_owner_kind === null ? null : String(row.last_released_owner_kind),
    lastReleasedOwnerKey:
      row.last_released_owner_key === null ? null : String(row.last_released_owner_key),
    lastUsedAt: row.last_used_at === null ? null : Number(row.last_used_at),
    quarantineReason: row.quarantine_reason === null ? null : String(row.quarantine_reason),
    quarantineCategory: nullableString(row.quarantine_category),
    quarantinedAt: row.quarantined_at === null || row.quarantined_at === undefined
      ? null
      : Number(row.quarantined_at),
    lastError: row.last_error === null ? null : String(row.last_error),
    depsState: nullableString(row.deps_state),
    depsFingerprint: nullableString(row.deps_fingerprint),
    depsInstalledRoots: depsRequireSelectiveReset ? storedRoots.slice(SELECTIVE_INSTALL.length) || null : storedRoots,
    depsRequireSelectiveReset,
    returnedInstallProof: nullableString(row.returned_install_proof),
    setupStale: Number(row.setup_stale ?? 0) === 1,
    preparedLayer: preparedLayer(row.prepared_layer),
    heldReason: nullableString(row.held_reason),
    depsFingerprintSha: nullableString(row.deps_fingerprint_sha),
    depsClaimedAt: row.deps_claimed_at === null || row.deps_claimed_at === undefined
      ? null
      : Number(row.deps_claimed_at),
    depsLastError: nullableString(row.deps_last_error),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/** The only reader/writer for native operational pool and slot rows. */
export class WorktreeStore {
  constructor(private readonly db: DatabaseSync) {}

  pools(): WorktreePoolRow[] {
    return (this.db.prepare(`SELECT * FROM worktree_pools ORDER BY created_at, id`).all() as unknown as Record<string, unknown>[])
      .map(poolRow);
  }

  poolCount(): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM worktree_pools`).get() as { n: number };
    return Number(row.n);
  }

  pool(id: string): WorktreePoolRow | null {
    const row = this.db.prepare(`SELECT * FROM worktree_pools WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? poolRow(row) : null;
  }

  poolByCommonDirectory(commonDirectory: string): WorktreePoolRow | null {
    const row = this.db.prepare(`SELECT * FROM worktree_pools WHERE git_common_dir = ?`).get(
      commonDirectory,
    ) as Record<string, unknown> | undefined;
    return row ? poolRow(row) : null;
  }

  ensurePool(input: {
    id: string;
    gitCommonDirectory: string;
    mainCheckoutRoot: string;
    poolPath: string;
    now: number;
  }): WorktreePoolRow {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO worktree_pools
           (id, git_common_dir, main_checkout_root, pool_path, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.gitCommonDirectory,
        input.mainCheckoutRoot,
        input.poolPath,
        input.now,
        input.now,
      );
    const existing = this.poolByCommonDirectory(input.gitCommonDirectory);
    if (!existing || existing.poolPath !== input.poolPath) {
      throw new Error("native pool identity conflicts with an existing common directory or pool path");
    }
    if (existing.mainCheckoutRoot !== input.mainCheckoutRoot) {
      this.db
        .prepare(`UPDATE worktree_pools SET main_checkout_root = ?, updated_at = ? WHERE id = ?`)
        .run(input.mainCheckoutRoot, input.now, existing.id);
      return this.pool(existing.id)!;
    }
    return existing;
  }

  slots(poolId?: string): WorktreeSlotRow[] {
    const rows = poolId
      ? this.db.prepare(`SELECT * FROM worktree_slots WHERE pool_id = ? ORDER BY ordinal`).all(poolId)
      : this.db.prepare(`SELECT * FROM worktree_slots ORDER BY pool_id, ordinal`).all();
    return (rows as unknown as Record<string, unknown>[]).map(slotRow);
  }

  slot(id: string): WorktreeSlotRow | null {
    const row = this.db.prepare(`SELECT * FROM worktree_slots WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? slotRow(row) : null;
  }

  slotByPath(path: string): WorktreeSlotRow | null {
    const row = this.db.prepare(`SELECT * FROM worktree_slots WHERE path = ?`).get(path) as
      | Record<string, unknown>
      | undefined;
    return row ? slotRow(row) : null;
  }

  slotByLeaseId(leaseId: string): WorktreeSlotRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM worktree_slots
          WHERE active_lease_id = ? OR last_released_lease_id = ?
          LIMIT 1`,
      )
      .get(leaseId, leaseId) as Record<string, unknown> | undefined;
    return row ? slotRow(row) : null;
  }

  poolForSlot(slotId: string): WorktreePoolRow | null {
    const row = this.db
      .prepare(
        `SELECT p.* FROM worktree_pools p
         JOIN worktree_slots s ON s.pool_id = p.id WHERE s.id = ?`,
      )
      .get(slotId) as Record<string, unknown> | undefined;
    return row ? poolRow(row) : null;
  }

  reserveNew(input: {
    poolId: string;
    maxSlots: number;
    id: string;
    pathForOrdinal: (ordinal: number) => string;
    leaseId: string;
    ownerKind: string;
    ownerKey: string;
    requestedHeadSha: string;
    now: number;
    /** Lease-owned slot state: quarantined rows do not use capacity (`countsTowardCapacity`). */
    excludeQuarantined?: boolean;
  }): WorktreeSlotRow | null {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      // The ordinal is taken past every row, counted or not: ordinals are never reused.
      const count = this.db
        .prepare(`SELECT ${input.excludeQuarantined ? "COALESCE(SUM(state <> 'quarantined'), 0)" : "COUNT(*)"} AS n,
          COALESCE(MAX(ordinal), 0) AS max_ordinal FROM worktree_slots WHERE pool_id = ?`)
        .get(input.poolId) as { n: number; max_ordinal: number };
      if (Number(count.n) >= input.maxSlots) {
        this.db.exec("COMMIT;");
        return null;
      }
      const pool = this.db
        .prepare(`SELECT ordinal_high_water FROM worktree_pools WHERE id = ?`)
        .get(input.poolId) as { ordinal_high_water: number } | undefined;
      const highWater = Number(pool?.ordinal_high_water);
      const maxOrdinal = Number(count.max_ordinal);
      if (
        !pool ||
        !Number.isSafeInteger(highWater) ||
        highWater < 0 ||
        !Number.isSafeInteger(maxOrdinal) ||
        maxOrdinal < 0
      ) {
        throw new Error("native pool ordinal high-water mark is invalid");
      }
      const ordinal = Math.max(highWater, maxOrdinal) + 1;
      if (!Number.isSafeInteger(ordinal)) {
        throw new Error("native pool ordinal space is exhausted");
      }
      const advanced = this.db
        .prepare(
          `UPDATE worktree_pools SET ordinal_high_water = ?, updated_at = ?
           WHERE id = ? AND ordinal_high_water = ?`,
        )
        .run(ordinal, input.now, input.poolId, highWater);
      if (Number(advanced.changes) !== 1) {
        throw new Error("native pool ordinal high-water mark could not be advanced");
      }
      this.db
        .prepare(
          `INSERT INTO worktree_slots
             (id, pool_id, ordinal, path, state, version, requested_head_sha,
              active_lease_id, active_owner_kind, active_owner_key, leased_at,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, 'provisioning', 1, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.poolId,
          ordinal,
          input.pathForOrdinal(ordinal),
          input.requestedHeadSha,
          input.leaseId,
          input.ownerKind,
          input.ownerKey,
          input.now,
          input.now,
          input.now,
        );
      this.db.exec("COMMIT;");
      return this.slot(input.id);
    } catch (error) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {}
      throw error;
    }
  }

  reserveAvailable(input: {
    slotId: string;
    version: number;
    leaseId: string;
    ownerKind: string;
    ownerKey: string;
    requestedHeadSha: string;
    now: number;
  }): WorktreeSlotRow | null {
    const changed = this.db
      .prepare(
        `UPDATE worktree_slots SET
           state = 'provisioning', version = version + 1, requested_head_sha = ?,
           active_lease_id = ?, active_owner_kind = ?, active_owner_key = ?, leased_at = ?,
           quarantine_reason = NULL, quarantine_category = NULL,
           quarantined_at = NULL, last_error = NULL, updated_at = ?
         WHERE id = ? AND state = 'available' AND version = ?`,
      )
      .run(
        input.requestedHeadSha,
        input.leaseId,
        input.ownerKind,
        input.ownerKey,
        input.now,
        input.now,
        input.slotId,
        input.version,
      );
    return Number(changed.changes) === 1 ? this.slot(input.slotId) : null;
  }

  finalizeLease(slotId: string, version: number, currentHeadSha: string, now: number, registration: string | null = null,
    requiresSelectiveReset = false): WorktreeSlotRow | null {
    const changed = this.db
      .prepare(
        `UPDATE worktree_slots SET
           state = 'leased', terminal_registration = ?, returned_install_proof = NULL,
           lease_env_copies = COALESCE(lease_env_copies, '[]'),
           deps_installed_roots = CASE
             WHEN ? AND deps_fingerprint IS NOT NULL AND COALESCE(deps_installed_roots, '') NOT LIKE '${SELECTIVE_INSTALL}%'
             THEN '${SELECTIVE_INSTALL}' || COALESCE(deps_installed_roots, '') ELSE deps_installed_roots END,
           task_claim_lease_id = CASE WHEN active_owner_kind = 'task' THEN active_lease_id END, task_claim_dispatch = NULL,
           released_task_dispatch = NULL, killed_task_attempt = NULL, setup_stale = 0, version = version + 1, current_head_sha = ?, last_used_at = ?,
           last_released_lease_id = NULL, last_released_owner_kind = NULL,
           last_released_owner_key = NULL, quarantine_reason = NULL, quarantine_category = NULL,
           quarantined_at = NULL, last_error = NULL,
           updated_at = ?
         WHERE id = ? AND state = 'provisioning' AND version = ?`,
      )
      .run(registration, Number(requiresSelectiveReset), currentHeadSha, now, now, slotId, version);
    return Number(changed.changes) === 1 ? this.slot(slotId) : null;
  }

  /** Record env paths only for the reservation that is installing them. */
  recordLeaseEnvCopies(slotId: string, version: number, leaseId: string, paths: readonly string[] | null): boolean {
    const changed = this.db.prepare(`UPDATE worktree_slots SET lease_env_copies = ?
      WHERE id = ? AND version = ? AND state = 'provisioning' AND active_lease_id = ?`)
      .run(paths === null ? null : JSON.stringify(paths), slotId, version, leaseId);
    return Number(changed.changes) === 1;
  }

  /** Only the lease grant can establish this identity. Legacy grants have no proof. */
  matchesLeaseRegistration(slot: WorktreeSlotRow, registration: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM worktree_slots
      WHERE id = ? AND version = ? AND state = 'quarantined' AND terminal_registration = ?`)
      .get(slot.id, slot.version, registration);
  }

  markReturning(slotId: string, version: number, targetSha: string, now: number): WorktreeSlotRow | null {
    const changed = this.db
      .prepare(
        `UPDATE worktree_slots SET
           state = 'returning', version = version + 1, requested_head_sha = ?,
           return_cleanup_ignored = NULL, last_error = NULL, updated_at = ?
         WHERE id = ? AND state IN ('leased', 'quarantined') AND version = ?`,
      )
      .run(targetSha, now, slotId, version);
    return Number(changed.changes) === 1 ? this.slot(slotId) : null;
  }

  recordReturnCleanup(slotId: string, version: number, ignored: readonly string[]): boolean {
    return this.beginReturnCleanup(slotId, version, ignored);
  }

  recordLeaseCleanPending(slotId: string, version: number, inventory: LeaseCleanupInventory): boolean {
    return this.beginReturnCleanup(slotId, version, { ...inventory, phase: "clean" });
  }

  private beginReturnCleanup(slotId: string, version: number, progress: readonly string[] | LeaseCleanup): boolean {
    const changed = this.db.prepare(`UPDATE worktree_slots SET return_cleanup_ignored = ?
      WHERE id = ? AND state = 'returning' AND version = ? AND return_cleanup_ignored IS NULL`)
      .run(JSON.stringify(progress), slotId, version);
    return Number(changed.changes) === 1;
  }

  /** A resumed clean may add omissions, but cannot drop an earlier archive obligation. */
  recordLeaseOutputPending(slotId: string, version: number, inventory: LeaseCleanupInventory): boolean {
    const slot = this.slot(slotId);
    if (!slot) return false;
    // Record the clean that actually ran. A changed live record still blocks output
    // deletion and retry when pendingReturnCleanup checks the slot's current copies.
    const prior = parseReturnCleanup(slot.returnCleanupIgnored, inventory.envCopies);
    if (!prior || prior === "invalid" || Array.isArray(prior) || prior.phase !== "clean") return false;
    const kept = new Set(inventory.omittedPaths);
    if (!prior.omittedPaths.every(path => kept.has(path))) return false;
    const changed = this.db.prepare(`UPDATE worktree_slots SET return_cleanup_ignored = ?
      WHERE id = ? AND state = 'returning' AND version = ? AND return_cleanup_ignored = ?`)
      .run(JSON.stringify({ ...inventory, phase: "output" }), slotId, version, slot.returnCleanupIgnored);
    return Number(changed.changes) === 1;
  }

  /**
   * The return's reset and cleanup finished and the slot passed exact verification, so a resumed
   * return has no cleanup left to run: it may only finish the accounting.
   */
  completeReturnCleanup(slotId: string, version: number): boolean {
    const changed = this.db.prepare(`UPDATE worktree_slots SET return_cleanup_ignored = NULL
      WHERE id = ? AND state = 'returning' AND version = ?`).run(slotId, version);
    return Number(changed.changes) === 1;
  }

  /** The provider proved checkout never started, so the exact prior lease can retry as a normal return. */
  cancelReturnBeforeCheckout(prior: WorktreeSlotRow, returningVersion: number, now: number): boolean {
    if (prior.state !== "leased" && prior.state !== "quarantined") return false;
    const changed = this.db.prepare(`UPDATE worktree_slots SET state = ?, version = version + 1,
      requested_head_sha = ?, last_error = ?, updated_at = ?
      WHERE id = ? AND state = 'returning' AND version = ? AND active_lease_id = ?
        AND return_cleanup_ignored IS NULL`)
      .run(prior.state, prior.requestedHeadSha, prior.lastError, now, prior.id, returningVersion, prior.activeLeaseId);
    return Number(changed.changes) === 1;
  }

  /**
   * Publish a returned slot as available. `receipt`, when given, runs in the same transaction with
   * the released row (its `lastReleased*` fields name the exact lease), so a durable record of this
   * release commits together with availability or not at all.
   */
  completeRelease(slotId: string, version: number, currentHeadSha: string, now: number, returnedInstallProof: string | null = null,
    receipt?: (released: WorktreeSlotRow, db: DatabaseSync) => void): WorktreeSlotRow | null {
    if (!receipt) return this.completeReleaseRow(slotId, version, currentHeadSha, now, returnedInstallProof);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const released = this.completeReleaseRow(slotId, version, currentHeadSha, now, returnedInstallProof);
      if (released) receipt(released, this.db);
      this.db.exec("COMMIT");
      return released;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* the BEGIN never took */ }
      throw error;
    }
  }

  private completeReleaseRow(slotId: string, version: number, currentHeadSha: string, now: number, returnedInstallProof: string | null): WorktreeSlotRow | null {
    const changed = this.db
      .prepare(
        `UPDATE worktree_slots SET
           state = 'available', version = version + 1, current_head_sha = ?, returned_install_proof = ?,
           last_released_lease_id = active_lease_id,
           last_released_owner_kind = active_owner_kind,
           last_released_owner_key = active_owner_key, released_task_dispatch = ${releasedTaskDispatch},
           active_lease_id = NULL, active_owner_kind = NULL, active_owner_key = NULL, lease_env_copies = NULL,
           leased_at = NULL, last_used_at = ?, quarantine_reason = NULL, quarantine_category = NULL,
           quarantined_at = NULL, return_cleanup_ignored = NULL, last_error = NULL,
           updated_at = ?
         WHERE id = ? AND state = 'returning' AND version = ?`,
      )
      .run(currentHeadSha, returnedInstallProof, now, now, slotId, version);
    return Number(changed.changes) === 1 ? this.slot(slotId) : null;
  }

  /**
   * Return a quarantined slot to `available` once the manager has re-proven every safety fact.
   * The compare-and-swap repeats the parts of that proof the row itself can state, so no caller
   * can recover a slot they do not cover: only a recoverable category, only a slot with no
   * active lease, and only at the HEAD the allocator last recorded for it. Release history is
   * kept, so a late return of the last lease still answers `alreadyReleased`.
   */
  recoverQuarantined(slotId: string, version: number, head: string, now: number, allowLegacyGo = false): WorktreeSlotRow | null {
    const slot = allowLegacyGo ? this.slot(slotId) : null;
    return this.completeQuarantineRecovery(slotId, version, head, now, false, slot && legacyGoQuarantine(slot) ? slot : null);
  }

  /** The token-authorized operator path may recover any category after the safety proof. */
  recoverQuarantinedForOperator(slotId: string, version: number, head: string, now: number): WorktreeSlotRow | null {
    return this.completeQuarantineRecovery(slotId, version, head, now, true);
  }

  private completeQuarantineRecovery(slotId: string, version: number, head: string, now: number, operator: boolean, legacyGo: WorktreeSlotRow | null = null): WorktreeSlotRow | null {
    const categories = RECOVERABLE_QUARANTINE_CATEGORIES;
    const quarantineMatch = legacyGo ? "AND quarantine_category IS ? AND quarantine_reason = ?"
      : `AND quarantine_category IN (${categories.map(() => "?").join(", ")})`;
    const quarantineArgs = legacyGo ? [legacyGo.quarantineCategory, legacyGo.quarantineReason] : categories;
    const changed = this.db.prepare(
      `UPDATE worktree_slots SET state = 'available', version = version + 1,
         quarantine_reason = NULL, quarantine_category = NULL, quarantined_at = NULL,
         held_reason = NULL, last_error = NULL, updated_at = ?
       WHERE id = ? AND state = 'quarantined' AND version = ?
         ${operator ? "" : quarantineMatch}
         AND current_head_sha = ?
         AND active_lease_id IS NULL AND active_owner_kind IS NULL AND active_owner_key IS NULL`,
    ).run(now, slotId, version, ...(operator ? [] : quarantineArgs), head);
    return Number(changed.changes) === 1 ? this.slot(slotId) : null;
  }

  /**
   * Undo an unused reservation, retaining release history. A successful acquisition reset
   * supplies the new HEAD when the subsequent sweep defers the check. Only
   * the reservation still provisioning at its own version, under its own lease, with no
   * dependency claim begun, can be undone.
   */
  cancelReservation(slotId: string, version: number, leaseId: string, now: number, resetHead?: string): WorktreeSlotRow | null {
    const changed = this.db.prepare(
      `UPDATE worktree_slots SET state = 'available', version = version + 1,
         active_lease_id = NULL, active_owner_kind = NULL, active_owner_key = NULL,
         current_head_sha = COALESCE(?, current_head_sha), leased_at = NULL, updated_at = ?
       WHERE id = ? AND state = 'provisioning' AND version = ? AND active_lease_id = ?
         AND COALESCE(deps_state, '') NOT IN (${WORKTREE_DEPS_WRITE_AHEAD_STATES.map(() => "?").join(", ")})`,
    ).run(resetHead ?? null, now, slotId, version, leaseId, ...WORKTREE_DEPS_WRITE_AHEAD_STATES);
    return Number(changed.changes) === 1 ? this.slot(slotId) : null;
  }

  /**
   * Hand an exact lease back from a slot Git no longer recognizes, without touching its files.
   * Nothing can reset such a slot, so its owner is released and the slot is held in a `state`
   * quarantine for the operator to Destroy. That category is the point: the slot is positively
   * unusable, and Reconcile must not promise to recover it. The time it first entered
   * quarantine stands. One compare-and-swap names the slot version and the whole lease.
   */
  releaseOrphaned(
    slotId: string,
    version: number,
    lease: { leaseId: string; ownerKind: string; ownerKey: string },
    reason: string,
    now: number,
  ): WorktreeSlotRow | null {
    const changed = this.db.prepare(
      `UPDATE worktree_slots SET state = 'quarantined', version = version + 1,
         last_released_lease_id = active_lease_id,
         last_released_owner_kind = active_owner_kind,
         last_released_owner_key = active_owner_key, released_task_dispatch = ${releasedTaskDispatch},
         active_lease_id = NULL, active_owner_kind = NULL, active_owner_key = NULL,
         leased_at = NULL, last_used_at = ?,
         quarantine_reason = ?, quarantine_category = 'state',
         quarantined_at = CASE WHEN state = 'quarantined' AND quarantined_at IS NOT NULL THEN quarantined_at ELSE ? END,
         updated_at = ?
       WHERE id = ? AND version = ? AND state IN ('leased', 'quarantined')
         AND active_lease_id = ? AND active_owner_kind = ? AND active_owner_key = ?`,
    ).run(now, reason, now, now, slotId, version, lease.leaseId, lease.ownerKind, lease.ownerKey);
    return Number(changed.changes) === 1 ? this.slot(slotId) : null;
  }

  /**
   * Check the version's active and last-released domain references in the same synchronous
   * write transaction as the prune intent. No owner can record a lease between this read and
   * the intent. The manager has already checked pending grants and live warm owners.
   */
  markPruning(slotId: string, version: number, now: number,
    unreferenced: readonly WorktreeOwnerReference[],
    staleLease?: { leaseId: string; ownerKind: string; ownerKey: string },
    handoff?: TerminalTaskHandoff,
  ): { slot: WorktreeSlotRow; publish?: () => void } | null {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      let pruning: { slot: WorktreeSlotRow; publish?: () => void } | null = null;
      if ((!handoff || handoff.current()) && unreferenced.every((reference) => !nativeWorktreeOwnerReferenced(reference, this.db))) {
        const changed = this.db
          .prepare(
            `UPDATE worktree_slots SET state = 'pruning', version = version + 1,
               last_error = NULL, updated_at = ?,
               ${handoff && staleLease ? `last_released_lease_id = active_lease_id,
               last_released_owner_kind = active_owner_kind, last_released_owner_key = active_owner_key,
               released_task_dispatch = ${releasedTaskDispatch},` : ""}
               active_lease_id = NULL, active_owner_kind = NULL, active_owner_key = NULL, leased_at = NULL
             WHERE id = ? AND state IN ('available', 'quarantined') AND version = ?
               AND ${staleLease
                 ? "state = 'quarantined' AND active_lease_id = ? AND active_owner_kind = ? AND active_owner_key = ?"
                 : "active_lease_id IS NULL AND active_owner_kind IS NULL AND active_owner_key IS NULL"}`,
          )
          .run(now, slotId, version, ...(staleLease ? [staleLease.leaseId, staleLease.ownerKind, staleLease.ownerKey] : []));
        if (Number(changed.changes) === 1) {
          const publish = handoff?.releaseInTransaction(this.db);
          pruning = { slot: this.slot(slotId)!, publish: publish || undefined };
        }
      }
      this.db.exec("COMMIT;");
      return pruning;
    } catch (error) {
      try { this.db.exec("ROLLBACK;"); } catch { /* Preserve the original failure. */ }
      throw error;
    }
  }

  /**
   * The one transition into quarantine. A slot already quarantined is refused rather than
   * rewritten, except when new evidence raises an env ownership hold. Its first quarantine
   * time always stands. A never-granted reservation may be cancelled in this same CAS,
   * but only while still provisioning at its expected version under that exact lease.
   */
  quarantine(
    slotId: string,
    category: WorktreeQuarantineCategory,
    reason: string,
    error: string | null,
    now: number,
    expectedVersion?: number,
    reservationLeaseId?: string,
    resetHead?: string,
  ): WorktreeSlotRow | null {
    if (reservationLeaseId && expectedVersion === undefined) return null;
    const where = expectedVersion === undefined ? "id = ?" : "id = ? AND version = ?";
    const reservationClear = reservationLeaseId
      ? ["active_lease_id", "active_owner_kind", "active_owner_key", "leased_at"]
        .map((column) => `, ${column} = CASE WHEN active_lease_id = ? THEN NULL ELSE ${column} END`).join("")
      : "";
    const args = [reason, category, now, error, now, resetHead ?? null,
      ...(reservationLeaseId ? Array<string>(4).fill(reservationLeaseId) : []),
      slotId, ...(expectedVersion === undefined ? [] : [expectedVersion])];
    // A return can find unproven env ownership while retrying an existing quarantine.
    const stateCheck = category === ENV_COPY_OWNERSHIP_QUARANTINE
      ? `(state <> 'quarantined' OR quarantine_category IS NOT '${ENV_COPY_OWNERSHIP_QUARANTINE}')`
      : "state <> 'quarantined'";
    const changed = this.db
      .prepare(
        `UPDATE worktree_slots SET state = 'quarantined', version = version + 1,
           quarantine_reason = ?, quarantine_category = ?,
           quarantined_at = CASE WHEN state = 'quarantined' THEN quarantined_at ELSE ? END,
           last_error = ?, updated_at = ?, current_head_sha = COALESCE(?, current_head_sha)
           ${reservationClear}
         WHERE ${where} AND ${stateCheck}
           ${reservationLeaseId ? "AND state = 'provisioning'" : ""}`,
      )
      .run(...args);
    return Number(changed.changes) === 1 ? this.slot(slotId) : null;
  }

  /**
   * Record why a quarantined slot waits for its task's archive. Not a transition: the version
   * stays, so the terminal-task removal that retries later still matches. False when the slot is
   * no longer quarantined at that version.
   */
  markArchiveHeld(slotId: string, version: number, reason: string): boolean {
    const changed = this.db.prepare(`UPDATE worktree_slots SET held_reason = ?
      WHERE id = ? AND version = ? AND state = 'quarantined'`).run(reason, slotId, version);
    return Number(changed.changes) === 1;
  }

  /** The archive was captured: the slot no longer waits for it. */
  clearArchiveHeld(slotId: string): void {
    this.db.prepare("UPDATE worktree_slots SET held_reason = NULL WHERE id = ? AND held_reason IS NOT NULL").run(slotId);
  }

  /**
   * Remember one automatic rebuild on its pool, dropping entries older than the notice window.
   * Kept on the pool because the rebuilt slot's row is already gone. Its replacement was owed
   * before the removal began (`oweReplacement`).
   */
  recordRebuild(poolId: string, rebuild: WorktreeSlotRebuild): void {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const row = this.db.prepare("SELECT recent_rebuilds FROM worktree_pools WHERE id = ?").get(poolId) as
        { recent_rebuilds: unknown } | undefined;
      if (row) {
        const kept = [...recentRebuilds(row.recent_rebuilds), rebuild]
          .filter((entry) => entry.at > rebuild.at - REBUILD_HISTORY_MS)
          .slice(-REBUILD_HISTORY_LIMIT);
        this.db.prepare("UPDATE worktree_pools SET recent_rebuilds = ? WHERE id = ?").run(JSON.stringify(kept), poolId);
      }
      this.db.exec("COMMIT;");
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  /**
   * Owe the pool one replacement, durably, BEFORE a rebuild removes a slot: a crash during the
   * removal can then only leave a replacement owed that the pool's maximum caps, never a removed
   * slot that nothing replaces. A removal that does not happen pays it back.
   */
  oweReplacement(poolId: string): void {
    this.db.prepare("UPDATE worktree_pools SET replacements_owed = replacements_owed + 1 WHERE id = ?").run(poolId);
  }

  /** One owed replacement was made, or the pool no longer wants it, or its removal did not happen. */
  payReplacement(poolId: string): void {
    this.db.prepare(`UPDATE worktree_pools SET replacements_owed = replacements_owed - 1
      WHERE id = ? AND replacements_owed > 0`).run(poolId);
  }

  /** A flag, not a transition: the version stays, so the caller's compare-and-swap still holds. */
  markSetupStale(slotId: string): void {
    this.db.prepare("UPDATE worktree_slots SET setup_stale = 1 WHERE id = ?").run(slotId);
  }

  /**
   * Record the slot's prepared layer. Not a transition: the version stays, so the caller's
   * compare-and-swap still holds. False when the slot moved on from that version.
   */
  recordPreparedLayer(slotId: string, version: number, layer: readonly string[]): boolean {
    const changed = this.db.prepare("UPDATE worktree_slots SET prepared_layer = ? WHERE id = ? AND version = ?")
      .run(JSON.stringify([...layer]), slotId, version);
    return Number(changed.changes) === 1;
  }

  /**
   * Forget the prepared layer, and with it the claim fingerprint that could skip reinstalling
   * it. The next lease keeps configured preservation paths and runs setup and claim again.
   */
  clearPreparedLayer(slotId: string, version: number): boolean {
    const changed = this.db.prepare(`UPDATE worktree_slots SET prepared_layer = NULL, deps_fingerprint = NULL,
      deps_installed_roots = NULL, deps_fingerprint_sha = NULL WHERE id = ? AND version = ?`).run(slotId, version);
    return Number(changed.changes) === 1;
  }

  /** Under the slot lock, retire both warm proofs before a sweep can displace the install. */
  invalidateClaim(slotId: string, version: number): void {
    const changed = this.db.prepare(`UPDATE worktree_slots SET deps_fingerprint = NULL, deps_installed_roots = NULL,
      deps_fingerprint_sha = NULL WHERE id = ? AND version = ?`).run(slotId, version);
    if (!changed.changes) throw new Error("Slot changed before invalidating the cached claim");
  }

  /**
   * The claim's write-ahead: ONE durable write that records the intent and clears the
   * fingerprint, before any step touches the tree. Only a reservation still provisioning at
   * the exact version its claim holds can take it. The version is deliberately left alone:
   * dependency state is not a slot transition, and the lease commit's compare-and-swap still
   * names the reservation it was granted.
   */
  beginClaim(slotId: string, version: number, now: number): boolean {
    const changed = this.db
      .prepare(
        `UPDATE worktree_slots SET deps_state = 'claiming', deps_fingerprint = NULL, deps_installed_roots = NULL,
           deps_fingerprint_sha = NULL, updated_at = ?
         WHERE id = ? AND state = 'provisioning' AND version = ?`,
      )
      .run(now, slotId, version);
    return Number(changed.changes) === 1;
  }

  /** Settle a claim that held the write-ahead. A failure records no fingerprint. */
  finishClaim(
    slotId: string,
    version: number,
    outcome:
      | { state: "current"; fingerprint: string | null; installedRoots: string | null; sha: string }
      | { state: "failed"; error: string },
    now: number,
  ): boolean {
    const current = outcome.state === "current";
    const changed = this.db
      .prepare(
        `UPDATE worktree_slots SET deps_state = ?, deps_fingerprint = ?, deps_installed_roots = ?, deps_fingerprint_sha = ?,
           deps_claimed_at = ?, deps_last_error = ?, updated_at = ?
         WHERE id = ? AND state = 'provisioning' AND version = ? AND deps_state = 'claiming'`,
      )
      .run(
        outcome.state,
        current ? outcome.fingerprint : null,
        current ? outcome.installedRoots : null,
        current ? outcome.sha : null,
        now,
        current ? null : outcome.error,
        now,
        slotId,
        version,
      );
    return Number(changed.changes) === 1;
  }

  /**
   * Startup found a claim's write-ahead with no live claim behind it. The
   * fingerprint was already cleared by the write-ahead; clearing it again here keeps that true
   * for a row an older build might have touched.
   */
  markClaimInterrupted(slotId: string, now: number): boolean {
    const changed = this.db
      .prepare(
        `UPDATE worktree_slots SET deps_state = 'interrupted', deps_fingerprint = NULL, deps_installed_roots = NULL,
           deps_fingerprint_sha = NULL, updated_at = ?
         WHERE id = ? AND deps_state IN (${WORKTREE_DEPS_WRITE_AHEAD_STATES.map(() => "?").join(", ")})`,
      )
      .run(now, slotId, ...WORKTREE_DEPS_WRITE_AHEAD_STATES);
    return Number(changed.changes) === 1;
  }

  /**
   * Record what an observation saw. Never a state transition, so it leaves the version and
   * every quarantine column alone: a quarantined slot keeps the reason, category and time it
   * entered with, however often it is observed.
   */
  updateObserved(slotId: string, currentHeadSha: string | null, error: string | null, now: number): void {
    this.db
      .prepare(`UPDATE worktree_slots SET current_head_sha = ?, last_error = ?, updated_at = ? WHERE id = ?`)
      .run(currentHeadSha, error, now, slotId);
  }

  removePruned(slotId: string, version: number): boolean {
    const changed = this.db
      .prepare(`DELETE FROM worktree_slots WHERE id = ? AND state = 'pruning' AND version = ?`)
      .run(slotId, version);
    return Number(changed.changes) === 1;
  }

  recordReconciliation(poolId: string, now: number, error: string | null): void {
    this.db
      .prepare(
        `UPDATE worktree_pools SET last_reconciled_at = ?, reconciliation_error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(now, error, now, poolId);
  }
}
