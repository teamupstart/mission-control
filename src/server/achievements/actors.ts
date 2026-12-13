import type { ReviewActor } from "@shared/types.ts";
import { HOME_DISPATCH_ACTOR_NAMES, isHomeDispatchActor } from "@shared/review-item.ts";

/**
 * Whether a review's `resolved_by` names the operator acting by their own hand, the test every
 * "you did it" achievement applies to a review.
 *
 * True for `human` (the dashboard, which includes an answer given by voice), `mctl` (the operator's
 * command line) and `home-approval:*` (an approval the operator accepted from a home session).
 * False for everything that acted for them: `foreman`, `standing-approval`, a session driving
 * another through session control (`session:*`), a plain home-session answer (`home:*`), and a
 * null actor, which is an `orphaned` settle or a row written before the column existed. The record
 * must name the operator; a status alone never puts an action in their hands.
 *
 * Built on the review module's own actor lists, so a new home-dispatch spelling is classified
 * there once.
 */
export function isAchievementOperator(resolvedBy: ReviewActor | string | null | undefined): boolean {
  if (!resolvedBy) return false;
  if (resolvedBy === "human") return true;
  if ((HOME_DISPATCH_ACTOR_NAMES as readonly string[]).includes(resolvedBy)) return true;
  return isHomeDispatchActor(resolvedBy as ReviewActor) && resolvedBy.startsWith("home-approval:");
}
