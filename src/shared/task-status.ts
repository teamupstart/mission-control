import { TASK_STATUSES, type TaskStatus } from "./types.ts";

/** Every new status must deliberately define whether an agent is executing the task. */
const TASK_ACTIVITY = {
  backlog: false,
  dispatching: true,
  running: true,
  done: false,
  cancelled: false,
  failed: false,
  // The agent was stopped on purpose and nothing runs until the operator resumes it.
  hibernated: false,
} as const satisfies Record<TaskStatus, boolean>;

/** An executing task, including provisioning. Backlog work is not active yet. */
export function isActiveTask(status: TaskStatus): boolean {
  return TASK_ACTIVITY[status] === true;
}

/** SQL and broader policies compose this list instead of restating the active pair. */
export const ACTIVE_TASK_STATUSES: readonly TaskStatus[] = TASK_STATUSES.filter(isActiveTask);

/**
 * The task statuses with no further lifecycle: the agent is gone, nothing will move the row
 * on again by itself.
 *
 * One definition, in `src/shared` and browser-safe, because three subsystems now decide
 * something durable from it and a fourth spelling would be a silent policy fork. The registry
 * evicts on it, the SQL that reloads resource-holding tasks lists the same three, and worktree
 * retention will only ever run its clock for a task in one of them - so a status added to two
 * of those readers and not the third would either keep a live task's tree under a deletion
 * deadline or leave a finished one with no clock at all.
 */
export const TERMINAL_TASK_STATUSES = ["done", "failed", "cancelled"] as const satisfies
  readonly TaskStatus[];

/** A task in a terminal state has no further lifecycle - safe to evict from memory. */
export function isTerminalTask(status: TaskStatus): status is (typeof TERMINAL_TASK_STATUSES)[number] {
  return (TERMINAL_TASK_STATUSES as readonly TaskStatus[]).includes(status);
}
