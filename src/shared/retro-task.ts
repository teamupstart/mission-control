import { MEMORY_DIR } from "./memory.ts";
import type { Task } from "./types.ts";

/**
 * How a retro task is told from any other, which the retro band and the inbox read: a retro the daemon
 * filed or dispatched has no relation row (only a post-merge follow-up does), so it is known by its
 * title and the first words of its intent. `src/server/retro.ts` writes them from these same constants.
 */
export const RETRO_TASK_TITLE_PREFIX = "Retro: ";
export const RETRO_SESSION_INTENT_LEAD = "Run a retrospective over a Mission Control session that can no longer be reached";
export const POST_MERGE_INTENT_LEAD = "Run the retrospective for the completed Mission Control work named below.";
/** The line of a dispatched retro's intent that names the session it is about. */
export const RETRO_TASK_SESSION_LABEL = "Session: ";

/** Whether a task's title and intent are those of a retro task the daemon filed. */
export function looksLikeRetroTask(task: Pick<Task, "title" | "intent">): boolean {
  return task.title.startsWith(RETRO_TASK_TITLE_PREFIX)
    && (task.intent.startsWith(RETRO_SESSION_INTENT_LEAD) || task.intent.startsWith(POST_MERGE_INTENT_LEAD));
}

/** The id of the session a dispatched retro task is about, read from its intent; null for any other task. */
export function retroTaskSessionId(task: Pick<Task, "title" | "intent">): string | null {
  if (!looksLikeRetroTask(task)) return null;
  const line = task.intent.split("\n").find((candidate) => candidate.startsWith(RETRO_TASK_SESSION_LABEL));
  return line ? /\(([^()\s]+)\)\s*$/.exec(line)?.[1] ?? null : null;
}

/** The option ids the retro skill gives every memory decision: the daemon recognises the review by them and the band answers with them. */
export const RETRO_ADD_OPTION = "add";
export const RETRO_SKIP_OPTION = "skip";

/** The memory file a retro decision writes: the retro skill names each decision by its memory's slug. */
export const retroMemoryFile = (decisionId: string): string => `${MEMORY_DIR}/${decisionId}.md`;
