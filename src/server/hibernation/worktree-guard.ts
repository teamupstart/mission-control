import type { DatabaseSync } from "node:sqlite";
import { sep } from "node:path";
import { taskRepoRefs, type TaskRepoSource } from "@shared/task-repos.ts";
import type { Task } from "@shared/types.ts";
import { openDb } from "../db.ts";
import { taskOwner } from "../worktrees/owners.ts";
import { canonicalWorktreePath } from "../worktrees/path.ts";
import type { WorktreeSlotRow } from "../worktrees/store.ts";

export interface HibernatedWorktreeOwner {
  taskId: string;
  taskTitle: string;
}

export interface HibernatedWorktreeQuery {
  taskId?: string | null;
  leaseId?: string | null;
  paths?: readonly (string | null | undefined)[];
  slot?: Pick<WorktreeSlotRow, "path" | "activeLeaseId" | "activeOwnerKind" | "activeOwnerKey"> | null;
  /**
   * Deliberate operator cancel or delete of one specific hibernated task may authorize tearing
   * down that exact task's own worktrees, while still refusing any other hibernated task.
   */
  allowHibernatedTaskId?: string | null;
}

function hasTasksTable(db: DatabaseSync): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tasks' LIMIT 1")
      .get() !== undefined
  );
}

function hasTaskReposTable(db: DatabaseSync): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_repos' LIMIT 1")
      .get() !== undefined
  );
}

function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
}

function parseHibernationCheckoutPath(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as { checkout?: { path?: unknown } | null };
    return typeof parsed?.checkout?.path === "string" && parsed.checkout.path.length > 0
      ? parsed.checkout.path
      : null;
  } catch {
    return null;
  }
}

/**
 * Every canonicalized checkout path a task currently owns, across its primary worktree,
 * every attached repository worktree, and its saved hibernation checkout identity.
 */
export function taskOwnedCheckoutPaths(
  task: TaskRepoSource & Pick<Task, "hibernation">,
): string[] {
  const paths = new Set<string>();
  for (const ref of taskRepoRefs(task)) {
    if (ref.worktreePath) paths.add(canonicalWorktreePath(ref.worktreePath));
  }
  const hibernatedPath = task.hibernation?.checkout?.path;
  if (hibernatedPath) paths.add(canonicalWorktreePath(hibernatedPath));
  return [...paths];
}

export function hibernatedWorktreeRefusal(owner: HibernatedWorktreeOwner): string {
  return `Worktree belongs to hibernated task "${owner.taskTitle}" and is kept until it is resumed, cancelled, or deleted.`;
}

export function hibernatedCheckoutResetRefusal(owner: HibernatedWorktreeOwner): string {
  return `Checkout belongs to hibernated task "${owner.taskTitle}" and cannot be reset while hibernated.`;
}

/** Durable lookup for one task id, returning its identity when it is currently hibernated. */
export function hibernatedTaskById(
  taskId: string,
  db: DatabaseSync = openDb(),
  excludeTaskId?: string | null,
): HibernatedWorktreeOwner | null {
  if (!taskId || taskId === excludeTaskId || !hasTasksTable(db)) return null;
  const row = db
    .prepare("SELECT id, title FROM tasks WHERE id = ? AND status = 'hibernated' LIMIT 1")
    .get(taskId) as { id?: unknown; title?: unknown } | undefined;
  if (!row || typeof row.id !== "string") return null;
  return {
    taskId: row.id,
    taskTitle: typeof row.title === "string" && row.title.length > 0 ? row.title : row.id,
  };
}

/** Durable lookup for a worktree lease id held by any currently hibernated task (primary or attached). */
export function hibernatedTaskOwningLease(
  leaseId: string,
  db: DatabaseSync = openDb(),
  excludeTaskId?: string | null,
): HibernatedWorktreeOwner | null {
  if (!leaseId || !hasTasksTable(db)) return null;
  const primary = db
    .prepare("SELECT id, title FROM tasks WHERE status = 'hibernated' AND worktree_lease_id = ?")
    .all(leaseId) as Array<{ id?: unknown; title?: unknown }>;
  for (const row of primary) {
    if (typeof row.id === "string" && row.id !== excludeTaskId) {
      return {
        taskId: row.id,
        taskTitle: typeof row.title === "string" && row.title.length > 0 ? row.title : row.id,
      };
    }
  }
  if (!hasTaskReposTable(db)) return null;
  const attached = db
    .prepare(
      `SELECT t.id, t.title
         FROM task_repos r
         JOIN tasks t ON t.id = r.task_id
        WHERE t.status = 'hibernated' AND r.worktree_lease_id = ?`,
    )
    .all(leaseId) as Array<{ id?: unknown; title?: unknown }>;
  for (const row of attached) {
    if (typeof row.id === "string" && row.id !== excludeTaskId) {
      return {
        taskId: row.id,
        taskTitle: typeof row.title === "string" && row.title.length > 0 ? row.title : row.id,
      };
    }
  }
  return null;
}

interface HibernatedPathRecord {
  owner: HibernatedWorktreeOwner;
  paths: string[];
}

function listHibernatedPathRecords(db: DatabaseSync): HibernatedPathRecord[] {
  if (!hasTasksTable(db)) return [];
  const taskRows = db
    .prepare("SELECT id, title, worktree_path, hibernation FROM tasks WHERE status = 'hibernated'")
    .all() as Array<{ id?: unknown; title?: unknown; worktree_path?: unknown; hibernation?: unknown }>;
  if (taskRows.length === 0) return [];
  const byTask = new Map<string, HibernatedPathRecord>();
  for (const row of taskRows) {
    if (typeof row.id !== "string") continue;
    const owner: HibernatedWorktreeOwner = {
      taskId: row.id,
      taskTitle: typeof row.title === "string" && row.title.length > 0 ? row.title : row.id,
    };
    const paths: string[] = [];
    if (typeof row.worktree_path === "string" && row.worktree_path.length > 0) {
      paths.push(canonicalWorktreePath(row.worktree_path));
    }
    const checkoutPath = parseHibernationCheckoutPath(row.hibernation);
    if (checkoutPath) paths.push(canonicalWorktreePath(checkoutPath));
    byTask.set(row.id, { owner, paths });
  }
  if (hasTaskReposTable(db)) {
    const repoRows = db
      .prepare(
        `SELECT r.task_id, r.worktree_path
           FROM task_repos r
           JOIN tasks t ON t.id = r.task_id
          WHERE t.status = 'hibernated' AND r.worktree_path IS NOT NULL`,
      )
      .all() as Array<{ task_id?: unknown; worktree_path?: unknown }>;
    for (const row of repoRows) {
      if (typeof row.task_id !== "string" || typeof row.worktree_path !== "string" || !row.worktree_path) continue;
      const entry = byTask.get(row.task_id);
      if (entry) entry.paths.push(canonicalWorktreePath(row.worktree_path));
    }
  }
  return [...byTask.values()];
}

/** Durable lookup for a checkout path overlapping any hibernated task's primary, attached, or saved checkout. */
export function hibernatedTaskOwningPath(
  path: string,
  db: DatabaseSync = openDb(),
  excludeTaskId?: string | null,
): HibernatedWorktreeOwner | null {
  if (!path) return null;
  const canonical = canonicalWorktreePath(path);
  for (const record of listHibernatedPathRecords(db)) {
    if (record.owner.taskId === excludeTaskId) continue;
    if (record.paths.some((held) => pathsOverlap(held, canonical))) {
      return record.owner;
    }
  }
  return null;
}

/** All canonicalized checkout paths currently held by hibernated tasks in SQLite. */
export function hibernatedCheckoutPaths(db: DatabaseSync = openDb()): Set<string> {
  const owned = new Set<string>();
  for (const record of listHibernatedPathRecords(db)) {
    for (const path of record.paths) owned.add(path);
  }
  return owned;
}

/** Durable check of whether a native pool slot is owned by a hibernated task via owner key, lease id, or path. */
export function hibernatedTaskOwningSlot(
  slot: Pick<WorktreeSlotRow, "path" | "activeLeaseId" | "activeOwnerKind" | "activeOwnerKey">,
  db: DatabaseSync = openDb(),
  excludeTaskId?: string | null,
): HibernatedWorktreeOwner | null {
  if (slot.activeOwnerKind === "task" && slot.activeOwnerKey) {
    const parsed = taskOwner(slot.activeOwnerKey);
    if (parsed) {
      const byOwner = hibernatedTaskById(parsed.taskId, db, excludeTaskId);
      if (byOwner) return byOwner;
    }
  }
  if (slot.activeLeaseId) {
    const byLease = hibernatedTaskOwningLease(slot.activeLeaseId, db, excludeTaskId);
    if (byLease) return byLease;
  }
  return hibernatedTaskOwningPath(slot.path, db, excludeTaskId);
}

/**
 * Single shared durable ownership guard for all worktree removal, reset, reassignment,
 * and cleanup paths. Returns the owning hibernated task if any input refers to one.
 */
export function hibernatedTaskOwningAny(
  input: HibernatedWorktreeQuery,
  db: DatabaseSync = openDb(),
): HibernatedWorktreeOwner | null {
  const exclude = input.allowHibernatedTaskId ?? null;
  if (input.taskId) {
    const byId = hibernatedTaskById(input.taskId, db, exclude);
    if (byId) return byId;
  }
  if (input.slot) {
    const bySlot = hibernatedTaskOwningSlot(input.slot, db, exclude);
    if (bySlot) return bySlot;
  }
  if (input.leaseId) {
    const byLease = hibernatedTaskOwningLease(input.leaseId, db, exclude);
    if (byLease) return byLease;
  }
  if (input.paths) {
    for (const path of input.paths) {
      if (!path) continue;
      const byPath = hibernatedTaskOwningPath(path, db, exclude);
      if (byPath) return byPath;
    }
  }
  return null;
}

/**
 * In-flight git reset reservations keyed by canonical checkout path. Held from before the
 * pre-mutation hibernation check in `resetToOrigin` through `git clean -fd` so another
 * session sharing or nested inside the same checkout cannot hibernate mid-reset.
 */
const activeResetCheckouts = new Map<string, number>();

export function acquireResetCheckoutReservation(path: string): () => void {
  const canonical = canonicalWorktreePath(path);
  activeResetCheckouts.set(canonical, (activeResetCheckouts.get(canonical) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = activeResetCheckouts.get(canonical) ?? 0;
    if (count <= 1) activeResetCheckouts.delete(canonical);
    else activeResetCheckouts.set(canonical, count - 1);
  };
}

export function checkoutResetInProgress(paths: readonly (string | null | undefined)[]): boolean {
  if (activeResetCheckouts.size === 0) return false;
  for (const raw of paths) {
    if (!raw) continue;
    const candidate = canonicalWorktreePath(raw);
    for (const reserved of activeResetCheckouts.keys()) {
      if (pathsOverlap(candidate, reserved)) return true;
    }
  }
  return false;
}
