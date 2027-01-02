import type { Session, Task } from "@shared/types.ts";
import { primaryRepoPrForTask, recordedPullRequestEnd } from "../db.ts";
import { taskOutcomeRowsForTask } from "../outcome-ledger/store.ts";
import { normalizePrState, prNumberFromUrl, type TaskPullRequest } from "./cleanup-attention.ts";

/**
 * The pull request the work of one task checkout went to, from records that outlive its
 * session. Position 0 is the primary repository. Null when nothing recorded one.
 */
export function recordedTaskPullRequest(task: Task, position: number): TaskPullRequest | null {
  let url: string | null = null;
  let state: string | null = null;
  if (position === 0) {
    const primary = primaryRepoPrForTask(task.id);
    ({ prUrl: url, prState: state } = primary);
    if (state !== "merged") {
      // The outcome record stays when the work episode that opened the pull request is gone.
      const work = taskOutcomeRowsForTask(task.id).flatMap(row => row.workPr ?? []);
      const merged = work.find(pr => pr.mergedAt !== null);
      if (merged) ({ url, state } = { url: merged.url, state: "merged" });
      else if (!url && work[0]) ({ url, state } = { url: work[0].url, state: "open" });
    }
  } else {
    const entry = task.extraRepos[position - 1];
    url = entry?.prUrl ?? null;
    state = entry?.prState ?? null;
  }
  if (!url) return null;
  const end = state === "merged" ? "merged" : recordedPullRequestEnd(url);
  return { prUrl: url, prNumber: prNumberFromUrl(url), prState: end ?? normalizePrState(state) };
}

/**
 * The pull request the cleanup card shows for one task checkout: the durable record, else what
 * the task's live session reports. The grouped card lists a row as Shipped from this, so there a
 * merge the session reports but nothing recorded shows no state.
 */
export function cardTaskPullRequest(task: Task, position: number,
  liveSession: (id: string) => Pick<Session, "prUrl" | "prNumber" | "prState"> | undefined,
  grouped: boolean): TaskPullRequest | null {
  const recorded = recordedTaskPullRequest(task, position);
  if (recorded) return recorded;
  const session = position === 0 && task.sessionId ? liveSession(task.sessionId) : undefined;
  if (!session?.prUrl) return null;
  const state = normalizePrState(session.prState);
  return { prUrl: session.prUrl, prNumber: session.prNumber ?? prNumberFromUrl(session.prUrl),
    prState: grouped && state === "merged" ? null : state };
}
