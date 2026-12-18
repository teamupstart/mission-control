import type { PlanDecision, ReviewItem, Task } from "@shared/types.ts";
import { RETRO_ADD_OPTION, RETRO_SKIP_OPTION, looksLikeRetroTask } from "@shared/retro-task.ts";
import { loadRetroStarts, loadRetroTaskIds, type RetroStart } from "../db.ts";

// Owner: the retro band. Which review is a retro's memory review. The retro skill files one
// `request_plan_decisions` form with a decision per memory, each answered `add` or `skip`, so the
// shape alone cannot tell a retro from any other form: the daemon also knows which sessions a retro was
// started for, and which tasks are retro tasks. Read by the inbox (to mark the item) and by the retro
// band (to find the review a retro waits on), so the two cannot disagree.

/** Whether a decision offers exactly the retro skill's two options, `add` and `skip`. */
function isMemoryDecision(decision: PlanDecision): boolean {
  const ids = decision.options.map((option) => option.id);
  return ids.length === 2 && ids.includes(RETRO_ADD_OPTION) && ids.includes(RETRO_SKIP_OPTION);
}

/** Whether a review has the retro skill's form: a plan-decisions review whose every decision is add or skip. */
export function hasMemoryReviewShape(review: Pick<ReviewItem, "kind" | "decisions">): boolean {
  const decisions = review.decisions ?? [];
  return review.kind === "plan-decisions" && decisions.length > 0 && decisions.every(isMemoryDecision);
}

/** What the daemon records about retros, read once per build so judging many tasks or reviews is not a query each. */
export interface RetroKnown {
  starts: ReadonlyMap<string, RetroStart>;
  /** The retro tasks a start linked and the post-merge follow-ups. */
  taskIds: ReadonlySet<string>;
}

export const loadRetroKnown = (): RetroKnown => ({ starts: loadRetroStarts(), taskIds: loadRetroTaskIds() });

/**
 * Whether a task is a retro task: one the records name (a start's link, or a post-merge follow-up), or one
 * filed before the link existed, told by its title and intent.
 */
export function isRetroTask(task: Pick<Task, "id" | "title" | "intent">, known: RetroKnown): boolean {
  return known.taskIds.has(task.id) || looksLikeRetroTask(task);
}

/**
 * Whether this review is a retro's memory review. It has the retro form and either belongs to a retro
 * task, or was filed in a session a retro was started for after that start.
 */
export function isRetroReview(
  review: Pick<ReviewItem, "kind" | "decisions" | "sessionId" | "createdAt">,
  owner: Pick<Task, "id" | "title" | "intent"> | undefined,
  known: RetroKnown,
): boolean {
  if (!hasMemoryReviewShape(review)) return false;
  if (owner && isRetroTask(owner, known)) return true;
  const started = known.starts.get(review.sessionId)?.startedAt;
  return started !== undefined && review.createdAt >= started;
}
