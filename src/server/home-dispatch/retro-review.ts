import type { PlanDecision, ReviewItem, Task } from "@shared/types.ts";
import { looksLikeRetroTask } from "@shared/retro-task.ts";
import { loadRetroStartTimes, retroFollowupForTask } from "../db.ts";

// Owner: the retro band. Which review is a retro's memory review. The retro skill files one
// `request_plan_decisions` form with a decision per memory, each answered `add` or `skip`, so the
// shape alone cannot tell a retro from any other form: the daemon also knows which sessions a retro was
// started for, and which tasks are retro tasks. Read by the inbox (to mark the item) and by the retro
// band (to find the review a retro waits on), so the two cannot disagree.

/** The option ids the retro skill gives every memory decision. */
export const RETRO_ADD_OPTION = "add";
export const RETRO_SKIP_OPTION = "skip";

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

/** Whether a task is a retro task: a post-merge follow-up, or one filed or dispatched for a worker that could not be typed into. */
export function isRetroTask(task: Pick<Task, "id" | "title" | "intent">): boolean {
  return looksLikeRetroTask(task) || retroFollowupForTask(task.id) !== null;
}

/**
 * Whether this review is a retro's memory review. It has the retro form and either belongs to a retro
 * task, or was filed in a session a retro was started for after that start.
 */
export function isRetroReview(
  review: Pick<ReviewItem, "kind" | "decisions" | "sessionId" | "createdAt">,
  owner: Pick<Task, "id" | "title" | "intent"> | undefined,
  startedAt?: ReadonlyMap<string, number>,
): boolean {
  if (!hasMemoryReviewShape(review)) return false;
  if (owner && isRetroTask(owner)) return true;
  const started = (startedAt ?? loadRetroStartTimes()).get(review.sessionId);
  return started !== undefined && review.createdAt >= started;
}
