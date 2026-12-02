import type { DatabaseSync } from "node:sqlite";
import { taskHasRepository } from "@shared/task.ts";
import type { Task } from "@shared/types.ts";
import { taskRepoRefs } from "@shared/task-repos.ts";
import type { WorktreeOwnerReference } from "./manager.ts";
import { canonicalWorktreePath } from "./path.ts";

const taskOwnerSeparator = ":";

export function taskOwnerKey(taskId: string, position: number): string {
  return `${taskId}${taskOwnerSeparator}${position}`;
}

export function killedTaskAttempt(taskId: string, dispatch: number | null, leaseId: string): string {
  return JSON.stringify([taskId, dispatch, leaseId]);
}

// One durable mapping from task repository rows to allocator positions. Keep orphaned
// secondary references visible to conflict checks even when their task history is missing.
const taskCheckouts = `(SELECT r.*, r.task_id || '${taskOwnerSeparator}' || r.position AS owner_key FROM (
  SELECT id AS task_id, 0 AS position, repo_root, dispatched_at, provider, worktree_path, worktree_lease_id FROM tasks
  UNION ALL
  SELECT r.task_id, r.position + 1, r.repo_root, t.dispatched_at, r.provider, r.worktree_path, r.worktree_lease_id
    FROM task_repos r LEFT JOIN tasks t ON t.id = r.task_id
) r)`;

const namesCheckout = `r.provider = 'mission' AND r.worktree_path = s.path`;

/** The task write that first names a new grant binds its dispatch in the same
 * transaction. A first claim with no dispatch closes the grant without proof. */
export function bindTaskLeaseDispatch(db: DatabaseSync, task: Task): void {
  for (const ref of taskRepoRefs(task)) {
    if (ref.provider !== "mission" || !ref.worktreeLeaseId || !ref.worktreePath) continue;
    db.prepare(`UPDATE worktree_slots SET task_claim_dispatch = ?,
        task_claim_lease_id = CASE WHEN ? IS NULL THEN NULL ELSE active_lease_id END
      WHERE active_lease_id = ? AND active_owner_kind = 'task' AND active_owner_key = ? AND path = ?
        AND task_claim_lease_id = active_lease_id AND task_claim_dispatch IS NULL`)
      .run(task.dispatchedAt, task.dispatchedAt, ref.worktreeLeaseId, taskOwnerKey(task.id, ref.position), ref.worktreePath);
  }
}

/** Evaluated by the releasing slot's UPDATE before it clears the active lease. */
export const releasedTaskDispatch = `(SELECT worktree_slots.task_claim_dispatch FROM ${taskCheckouts} r
  WHERE worktree_slots.active_owner_kind = 'task' AND r.owner_key = worktree_slots.active_owner_key
    AND r.provider = 'mission' AND r.worktree_path = worktree_slots.path
    AND r.worktree_lease_id = worktree_slots.active_lease_id
    AND worktree_slots.task_claim_lease_id = worktree_slots.active_lease_id
    AND worktree_slots.task_claim_dispatch = r.dispatched_at)`;

export interface TaskSlotIdentity {
  slotId: string;
  leaseId: string;
  position: number;
  path: string;
}

/** Resolve the same ownership proof at Kill start, verified departure, and prune. */
export function exactTaskSlots(db: DatabaseSync, task: Task, slotId?: string): TaskSlotIdentity[] {
  if (!taskHasRepository(task)) return [];
  const slots = db.prepare(`SELECT s.id, s.path, r.position, r.repo_root, p.main_checkout_root,
      COALESCE(s.active_lease_id, s.last_released_lease_id) AS lease_id
    FROM ${taskCheckouts} r JOIN worktree_slots s ON (
      (s.active_owner_kind = 'task' AND s.active_owner_key = r.owner_key
        AND ${namesCheckout} AND r.worktree_lease_id = s.active_lease_id)
      OR (s.active_lease_id IS NULL AND s.active_owner_kind IS NULL AND s.active_owner_key IS NULL
        AND s.last_released_owner_kind = 'task' AND s.last_released_owner_key = r.owner_key
        AND s.last_released_lease_id IS NOT NULL AND s.released_task_dispatch = r.dispatched_at
        AND ((${namesCheckout} AND r.worktree_lease_id = s.last_released_lease_id)
          OR (r.provider IS NULL AND r.worktree_path IS NULL AND r.worktree_lease_id IS NULL)))
    ) JOIN worktree_pools p ON p.id = s.pool_id
    WHERE s.task_claim_lease_id = COALESCE(s.active_lease_id, s.last_released_lease_id)
      AND s.task_claim_dispatch = r.dispatched_at AND r.task_id = ? AND r.dispatched_at IS ? ${slotId === undefined ? "" : "AND s.id = ?"}
      AND NOT EXISTS (SELECT 1 FROM ${taskCheckouts} other WHERE other.owner_key <> r.owner_key
        AND (other.worktree_path = s.path OR other.worktree_lease_id = COALESCE(s.active_lease_id, s.last_released_lease_id)))`)
    .all(task.id, task.dispatchedAt, ...(slotId === undefined ? [] : [slotId]));
  return slots.filter(row => typeof row.repo_root === "string" &&
    canonicalWorktreePath(row.repo_root) === row.main_checkout_root)
    .map(row => ({ slotId: String(row.id), leaseId: String(row.lease_id), position: Number(row.position),
      path: String(row.path) }));
}

/**
 * A task owner's key, `<taskId>:<position>`, read back. Position 0 is the task's primary
 * repository and n > 0 its nth attached repository. Null for a key no task lease would carry.
 */
export function taskOwner(key: string): { taskId: string; position: number } | null {
  const split = key.lastIndexOf(taskOwnerSeparator);
  if (split <= 0) return null;
  const position = Number(key.slice(split + 1));
  if (!Number.isSafeInteger(position) || position < 0) return null;
  return { taskId: key.slice(0, split), position };
}

/**
 * The durable domain half of native slot ownership. Slot rows decide allocation; these rows
 * decide whether task/check/manual work still exists and therefore whether a released slot
 * may be reused after a crash before its consumer cleared the lease ID.
 */
export function nativeWorktreeOwnerReferenced(
  reference: WorktreeOwnerReference,
  db: DatabaseSync,
): boolean {
  switch (reference.owner.kind) {
    case "task": {
      const owner = taskOwner(reference.owner.key);
      if (!owner) return false;
      return !!db.prepare(`SELECT 1 FROM ${taskCheckouts} WHERE task_id = ? AND position = ?
        AND provider = 'mission' AND worktree_lease_id = ? LIMIT 1`)
        .get(owner.taskId, owner.position, reference.leaseId);
    }
    case "check":
      return db
        .prepare(
          `SELECT 1 FROM workflow_check_leases
            WHERE attempt_id = ? AND provider = 'mission' AND lease_id = ?
              AND cleanup_state IN ('held', 'returning')
            LIMIT 1`,
        )
        .get(reference.owner.key, reference.leaseId) !== undefined;
    case "manual":
      // A manual lease has no second domain row by design. Its durable slot owner is its
      // complete lifetime record and must survive daemon restart until an explicit return.
      return db
        .prepare(
          `SELECT 1 FROM worktree_slots
            WHERE id = ? AND active_lease_id = ?
              AND active_owner_kind = 'manual' AND active_owner_key = ?
            LIMIT 1`,
        )
        .get(reference.slotId, reference.leaseId, reference.owner.key) !== undefined;
    case "warm":
      // A `warm` owner is maintenance running in this daemon, and has no row anywhere.
      // The manager answers for the ones running now before it asks here, so reaching this
      // means the operation is gone. That is definite: at startup reconcile, which runs
      // before anything can start one, every `warm` owner is unreferenced, never unknown.
      return false;
  }
}
