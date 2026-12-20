import type { ServerEvent, Task, TaskStatus } from "@shared/types.ts";
import type { Registry } from "../registry.ts";
import { repoSetupTaskRepoKey } from "./guards.ts";

/**
 * Every status change of an agent setup task, announced as `repo_setup_changed { repoRoot }` for
 * the repository its `repo_setup_tasks` row names (`docs/repo-setup.md`), so an open dashboard
 * form or Claude Code row re-reads its view when a setup task starts, fails, finishes or goes.
 * The row is the identity, never the label, so an operator editing the label changes nothing,
 * and a removed task is still found by its row.
 */
export function subscribeRepoSetupTaskEvents(
  registry: Pick<Registry, "subscribe" | "listTasks" | "emitRepoSetupChanged">,
): () => void {
  const statuses = new Map<string, TaskStatus>();
  for (const task of registry.listTasks()) statuses.set(task.id, task.status);
  const announce = (taskId: string) => {
    const repoKey = repoSetupTaskRepoKey(taskId);
    if (repoKey) registry.emitRepoSetupChanged(repoKey);
  };
  return registry.subscribe((event: ServerEvent) => {
    if (event.type === "task_upsert") {
      const task: Task = event.task;
      const before = statuses.get(task.id);
      statuses.set(task.id, task.status);
      if (before !== task.status) announce(task.id);
    } else if (event.type === "task_remove") {
      statuses.delete(event.id);
      announce(event.id);
    }
  });
}
