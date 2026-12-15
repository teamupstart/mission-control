import type { ReviewActor, ReviewItem } from "@shared/types.ts";
import type { WorkflowRunDetail } from "@shared/workflow.ts";
import { recoveryChoicesFor, recoveryKeysIn } from "@shared/workflow-recovery-moves.ts";

/**
 * Who may add repair rounds to a run. The operator alone: a worker that could widen its own
 * review loop would have no limit on it. A session therefore runs a grant only when the operator
 * picked exactly that grant, for the offer the run makes now, in a recovery question.
 */
export const GRANT_OPERATOR_ONLY_ERROR =
  "Only the operator can grant repair rounds. To ask, call get_workflow_run and put its"
  + " recoveryChoices.ask to the operator with request_input (the workflow-session-recovery preview"
  + " must be on), then run the grant they pick. Otherwise leave the run blocked: the operator sees it"
  + " in the inbox and can grant rounds there. No rounds were granted.";

/**
 * Answers that count as the operator's. `session:` is another agent, `foreman` and
 * `standing-approval` are automation; none of them may spend the operator's say on rounds.
 */
function operatorAnswered(by: ReviewActor | null | undefined): boolean {
  return by === "human" || by === "mctl" || Boolean(by?.startsWith("home:")) || Boolean(by?.startsWith("home-approval:"));
}

/** The labels of the options an answered question's operator selected. */
function chosenLabels(review: ReviewItem): string[] {
  const options = review.decisions?.flatMap((decision) => decision.options) ?? [];
  const picked = new Set((review.selections ?? []).flatMap((answer) => answer.selected));
  return options.filter((option) => picked.has(option.id)).map((option) => option.label);
}

/**
 * Whether a session's grant request is the one the operator chose.
 *
 * Read from the daemon's own record of the answer, never from the request: an answered recovery
 * question names the offer it asked about (its marker key), and the request must be the exact
 * grant that offer makes now, with the count the operator saw in the option's label. Each of
 * those closes one route to a grant the operator did not pick:
 * - an answer to an earlier stop names an older key, so it no longer matches;
 * - a different count differs from the offered request's `rounds`;
 * - an answer given by another session is not the operator's.
 */
export function operatorChoseGrant(
  detail: WorkflowRunDetail,
  request: { runId: string; parameters: { requestId: string; rounds: number } },
  reviews: readonly ReviewItem[],
): boolean {
  const offer = recoveryChoicesFor(detail);
  const choice = offer?.choices.find((candidate) => candidate.kind === "grant-rounds" && candidate.mode === "session");
  if (!offer || !choice || choice.mode !== "session") return false;
  const offered = choice.request.parameters;
  if (offered.requestId !== request.parameters.requestId || offered.rounds !== request.parameters.rounds) return false;
  return reviews.some((review) =>
    review.kind === "input" && review.status === "answered" && operatorAnswered(review.resolvedBy)
    && recoveryKeysIn(review.body).includes(offer.key)
    && chosenLabels(review).includes(choice.label));
}
