import { createHash } from "node:crypto";
import { z } from "zod";
import { WORK_STREAMS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { McpListTasks, McpTaskSnapshot, McpTaskStackedPr } from "@shared/protocol.ts";
import type { Task } from "@shared/types.ts";
import { taskRepoPrSummaries, taskRepoRefs } from "@shared/task-repos.ts";
import { featureEnabled } from "./feature-flags/index.ts";
import { taskAfterWorkForReads, taskShapingForReads } from "./shaping/reads.ts";
import {
  listTasks,
  primaryRepoPrForTask,
  siblingPrIsUnresolved,
  stackOwnershipConflictsForTask,
  stackDecisionPrsForTask,
  workEpisodeSiblingPrsForTask,
} from "./db.ts";

const CursorSchema = z.object({
  version: z.literal(1),
  filters: z.string(),
  createdAt: z.number().int().nonnegative(),
  id: z.string().min(1),
}).strict();

export class InvalidTaskCursorError extends Error {
  constructor() {
    super("Invalid task cursor or changed filters");
  }
}

export function taskReadSnapshot(task: Task): McpTaskSnapshot {
  const primary = primaryRepoPrForTask(task.id);
  const prUrl = primary.prUrl ?? task.outcomeUrl;
  // Both callers read durable tasks: getDurable -> taskReposFor and listTasks ->
  // taskReposByTask already load extraRepos' PR bindings from work_episode_prs.
  // The callback supplies only live review feedback, never the attached PR URLs;
  // omit that session-private feedback while preserving the durable PR projection.
  const shown = taskShapingForReads(task);
  const workStreamsEnabled = featureEnabled(WORK_STREAMS_FLAG_ID);
  const { workStreamId: rawWorkStreamId, ...shownWithoutWorkStream } = shown;
  const afterWork = taskAfterWorkForReads(shown);
  const stackedPrs = stackedPrsForRead(task.id);
  const stackDecisionPrs = stackDecisionPrsForTask(task.id);
  const stackOwnershipConflicts = stackOwnershipConflictsForTask(task.id)
    .map((conflict) => ({ prUrl: conflict.prUrl, otherTaskIds: conflict.otherTaskIds }));
  return {
    ...shownWithoutWorkStream,
    ...(workStreamsEnabled ? { workStreamId: rawWorkStreamId ?? null } : {}),
    ...(afterWork ? { shapingAfterWork: afterWork } : {}),
    prUrl,
    repoPrs: taskRepoPrSummaries(task, { ...primary, prUrl }, () => null),
    ...(stackedPrs.length > 0 ? { stackedPrs } : {}),
    ...(stackOwnershipConflicts.length > 0 ? { stackOwnershipConflicts } : {}),
    ...(stackDecisionPrs.length > 0 ? { stackDecisionPrs } : {}),
  };
}

/** The same-session stacked pull requests recorded for a task, with what each one holds. */
function stackedPrsForRead(taskId: string): McpTaskStackedPr[] {
  return workEpisodeSiblingPrsForTask(taskId).map((row) => ({
    prUrl: row.prUrl,
    state: row.mergedAt !== null ? "merged" : row.closedAt !== null ? "closed" : row.resolvedAt !== null ? "resolved" : "open",
    holdsCompletion: siblingPrIsUnresolved(row),
    awaitingDecision: row.needsDecision && siblingPrIsUnresolved(row),
  }));
}

/** Reads durable rows, including completed tasks no longer in the Registry. */
export function readTaskPage(query: McpListTasks) {
  const hasWorkStreamFilter = query.workStreamId !== undefined;
  const normalizedWorkStreamId = query.workStreamId === "default" ? null : query.workStreamId;
  // Keep the unfiltered filter-hash payload identical to pre-work-streams callers so existing
  // cursors stay valid; distinguish omitted (`undefined`), explicit Default (`null`), and a named id.
  const filters = createHash("sha256").update(JSON.stringify({
    status: query.status, kind: query.kind, repository: query.repository,
    labels: [...new Set(query.labels ?? [])].sort(), priority: query.priority,
    enabled: query.enabled, dependsOnTaskId: query.dependsOnTaskId, workUnitId: query.workUnitId,
    ...(hasWorkStreamFilter ? { workStreamId: normalizedWorkStreamId } : {}),
  })).digest("hex");
  let after: z.infer<typeof CursorSchema> | undefined;
  if (query.cursor) {
    try {
      after = CursorSchema.parse(JSON.parse(Buffer.from(query.cursor, "base64url").toString("utf8")));
      if (after.filters !== filters) throw new Error("changed filters");
    } catch {
      throw new InvalidTaskCursorError();
    }
  }
  // Reuse the durable task reader's normalization of historical labels/dependencies.
  // The registry is only the live board and can omit finished tasks after a restart.
  const matching = listTasks().filter((task) =>
    (query.status === undefined || task.status === query.status) &&
    (query.kind === undefined || task.kind === query.kind) &&
    (query.repository === undefined || taskRepoRefs(task).some((repo) => repo.repoRoot === query.repository)) &&
    (query.labels ?? []).every((label) => task.labels.includes(label)) &&
    (query.priority === undefined || task.priority === query.priority) &&
    (query.enabled === undefined || task.enabled === query.enabled) &&
    (query.dependsOnTaskId === undefined || task.dependencies.some((edge) => edge.type === "task" && edge.taskId === query.dependsOnTaskId)) &&
    (query.workUnitId === undefined || task.workUnitId === query.workUnitId) &&
    (!hasWorkStreamFilter || (task.workStreamId ?? null) === normalizedWorkStreamId) &&
    (!after || task.createdAt < after.createdAt || (task.createdAt === after.createdAt && task.id < after.id)),
  ).sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  const tasks = matching.slice(0, query.limit);
  const last = tasks.at(-1);
  return {
    tasks: tasks.map(taskReadSnapshot),
    nextCursor: matching.length > tasks.length && last
      ? Buffer.from(JSON.stringify({ version: 1, filters, createdAt: last.createdAt, id: last.id })).toString("base64url")
      : null,
  };
}
