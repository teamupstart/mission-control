import type { PlanDecisionAnswer, ReviewActor, ReviewItem } from "@shared/types.ts";
import type { WorkflowRunDetail } from "@shared/workflow.ts";
import { inputReviewFullBody, requestInputReview } from "@shared/request-input.ts";
import { inputReviewBody } from "@shared/decision-asks.ts";
import { decisionLead, formatResponse } from "@shared/review-item.ts";
import { recoveryChoicesFor, recoveryKeysIn, sessionActionRedeliveryOffered } from "@shared/workflow-recovery-moves.ts";

/**
 * Who may add repair rounds to a run. The operator alone: a worker that could widen its own
 * review loop would have no limit on it. A session therefore runs a grant only when the operator
 * picked exactly that grant, for the offer the run makes now, in a recovery question.
 */
export const GRANT_OPERATOR_ONLY_ERROR =
  "Only the operator can grant repair rounds. To ask, call get_workflow_run and put its"
  + " recoveryChoices.ask to the operator with request_input (the workflow-session-recovery flag"
  + " must be on, as it is by default), then run the grant they pick. Otherwise leave the run blocked: the operator sees it"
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
 * Whether the question the operator answered is the one the daemon would have built for this
 * offer, word for word: title, body (which carries the run's marker) and every option. The
 * marker alone would not do, since the agent writes the card: it could describe one run to the
 * operator while carrying another run's marker. An exact match means what the operator read
 * named this run, this stop and this count.
 */
function isTheOffersQuestion(review: ReviewItem, ask: { question: string; context: string;
  options: Array<{ label: string; detail: string; recommended?: boolean }> }): boolean {
  const expected = requestInputReview(ask);
  const shown = review.decisions?.[0]?.options ?? [];
  return review.title === expected.title
    && review.decisions?.length === 1
    && review.decisions[0]?.question === ask.question
    && inputReviewFullBody(review) === inputReviewBody(ask.question, ask.context)
    && shown.length === ask.options.length
    && ask.options.every((option, index) => shown[index]?.label === option.label
      && (shown[index]?.detail ?? "") === option.detail
      && Boolean(shown[index]?.recommended) === Boolean(option.recommended));
}

/**
 * Whether a session's grant request is the one the operator chose.
 *
 * Read from the daemon's own record of the answer, never from the request: the answered question
 * must be the daemon's own wording of the offer the run makes now (`isTheOffersQuestion`, which
 * binds it to the run, stop and count), the operator must have picked the grant's label, and the
 * request must be the exact grant that offer carries. Each closes one route to a grant the
 * operator did not pick:
 * - an answer to an earlier stop has other wording (its marker key), so it no longer matches;
 * - a different count differs from the offered request's `rounds`;
 * - a card an agent worded differently from the offer is not what the operator agreed to;
 * - an answer given by another session is not the operator's.
 */
export function operatorChoseGrant(
  detail: WorkflowRunDetail,
  request: { runId: string; parameters: { requestId: string; rounds: number } },
  reviews: readonly ReviewItem[],
): boolean {
  const offer = recoveryChoicesFor(detail);
  const choice = offer?.choices.find((candidate) => candidate.kind === "grant-rounds" && candidate.mode === "session");
  if (!offer?.ask || !choice || choice.mode !== "session") return false;
  const ask = offer.ask;
  const offered = choice.request.parameters;
  if (offered.requestId !== request.parameters.requestId || offered.rounds !== request.parameters.rounds) return false;
  return reviews.some((review) =>
    review.kind === "input" && review.status === "answered" && operatorAnswered(review.resolvedBy)
    && isTheOffersQuestion(review, ask)
    && chosenLabels(review).includes(choice.label));
}

/**
 * Whether the run already recorded a grant under this request id, so a retry after a lost
 * response replays it. Only a grant event counts: a request id spent on another action (a
 * resubmit's trigger key, a cancel) is not a grant the operator chose, and reusing it must not
 * open the grant route.
 */
export function grantRecorded(events: readonly { kind: string; payload: unknown }[], requestId: string): boolean {
  return events.some((event) => event.kind === "repair_rounds_granted"
    && typeof event.payload === "object" && event.payload !== null
    && (event.payload as Record<string, unknown>).requestId === requestId);
}

/** Only a verified selection on the current, daemon-worded retry form is
 * operational. A quoted marker, free text or an amended answer is still intent. */
export function isRecoveryRetryAnswer(
  review: ReviewItem, selections: PlanDecisionAnswer[] | null, response: string,
  manager: { run(id: string): { kind: "found"; detail: WorkflowRunDetail } | { kind: "missing" | "corrupt" } } | null,
): boolean {
  const answer = selections?.[0];
  if (!manager || !answer || selections?.length !== 1 || answer.selected.length !== 1
    || answer.other || answer.note || answer.chat) return false;
  const keys = recoveryKeysIn(review.body);
  if (keys.length !== 1) return false;
  const found = manager.run(keys[0]!.split(":")[0]!);
  if (found.kind !== "found" || found.detail.binding.sessionId !== review.sessionId
    || found.detail.run.currentPhase === "session_action_blocked" || sessionActionRedeliveryOffered(found.detail)) return false;
  const offer = recoveryChoicesFor(found.detail);
  if (!offer?.ask || !isTheOffersQuestion(review, offer.ask)) return false;
  const form = requestInputReview(offer.ask);
  const decision = form.decisions![0]!;
  const shown = review.decisions![0]!;
  if (answer.decisionId !== decision.id || shown.id !== decision.id || shown.question !== decision.question
    || !shown.allowOther || shown.multiSelect || !decision.options.every((o, i) => o.id === shown.options[i]?.id)) return false;
  const selected = decision.options.find(o => o.id === answer.selected[0]);
  return offer.choices.some(choice => choice.mode === "session" && choice.kind === "retry" && choice.label === selected?.label)
    && response === formatResponse([decision], [answer], decisionLead("input"));
}
