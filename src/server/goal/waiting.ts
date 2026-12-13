import { hasOperatorHandoffHold } from "@shared/goal.ts";
import type { GoalPromptRevision, SessionGoal } from "@shared/types.ts";
import { explicitHandoffRestriction, isStandaloneHandoffRelease } from "./handoff-restrictions.ts";

/**
 * The instructions a person's decision about the objective settles: every captured revision the
 * refiner has not resolved, or, after an `unclear` verdict left nothing queued, the instruction it
 * judged. Empty when the Goal is settled. Shared by **Accept objective as is** and the operator's
 * intent edit, which record these as steering rather than as a change to the objective.
 */
export function waitingInstructions(goal: SessionGoal): GoalPromptRevision[] {
  if (goal.promptRevision < 1) return [];
  const pending = goal.pendingPrompts.filter(
    (p) => p.revision > goal.resolvedPromptRevision && p.revision <= goal.promptRevision,
  );
  if (pending.length > 0) return pending;
  const settled = goal.resolvedPromptRevision >= goal.promptRevision && goal.relationship !== "unclear";
  return settled ? [] : [{ revision: goal.promptRevision, prompt: goal.prompt }];
}

/**
 * Whether one of `waiting` changes who may hand the work off: a standalone release, or a new
 * restriction while the objective holds none. Neither a confirmation nor an edit may settle such an
 * instruction as steering, so the previous contract cannot ship before it is reconciled.
 */
export function waitingHandoffChange(goal: SessionGoal, waiting: readonly GoalPromptRevision[]): boolean {
  const held = hasOperatorHandoffHold(goal.objective) || explicitHandoffRestriction(goal.objective);
  return waiting.some(({ prompt }) => prompt &&
    (isStandaloneHandoffRelease(prompt) || (!held && explicitHandoffRestriction(prompt))));
}

/**
 * Whether saving `objective` would drop a handoff restriction an instruction in `waiting` still
 * carries. Capture copies the opening instruction into the provisional objective, so a restriction
 * there ("Do not open a PR.") counts as held and `waitingHandoffChange` lets an edit proceed; this
 * keeps that edit from settling the instruction as steering with the restriction deleted.
 */
export function editDropsWaitingRestriction(waiting: readonly GoalPromptRevision[], objective: string): boolean {
  if (hasOperatorHandoffHold(objective) || explicitHandoffRestriction(objective)) return false;
  return waiting.some(({ prompt }) => !!prompt && !!explicitHandoffRestriction(prompt));
}
