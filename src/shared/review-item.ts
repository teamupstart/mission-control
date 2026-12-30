// Which persisted reviews are part of the conversation, decided once for both sides.
//
// Browser-safe pure predicates only: no `node:` import may reach this module.
//
// The rule has two readers that must not drift. The daemon answers
// `/api/sessions/:id/resolved-reviews` from SQLite, which is the durable half - it is what
// a conversation reopened tomorrow, or after a daemon restart, is drawn from. The dashboard
// applies the same test to the reviews arriving live over SSE, which is the immediate half -
// it is what puts your answer in the log the instant you submit it, without a refetch. Two
// spellings of "does this belong in the transcript" would show an entry on submit that
// vanished on reload, or the reverse.

import type {
  PlanDecision,
  PlanDecisionAnswer,
  ReviewActor,
  ReviewClosedReason,
  ReviewItem,
  ReviewKind,
  ReviewStatus,
} from "./types.ts";
import { snoozedToolResultText } from "./review-snooze.ts";
import { isIntentProposalReview } from "./intent.ts";
import { isWorkflowRunCard } from "./workflow-v2/cards.ts";

/**
 * The terminal statuses a person can put a review into.
 *
 * `orphaned` is absent because the daemon writes it, not a human: it means the session that
 * asked went away before anyone answered. `pending` is absent because it is not terminal -
 * a question still on screen is not yet an answer.
 *
 * `dismissed` IS here. Closing a question without choosing is a decision the agent was told
 * about ("dismissed without a response"), so the conversation owes the reader the same
 * account of it - otherwise the log shows an agent asking, a silence, and a reply to
 * something never said.
 */
export const HUMAN_REVIEW_STATUSES: ReadonlySet<ReviewStatus> = new Set<ReviewStatus>([
  "approved",
  "rejected",
  "answered",
  "dismissed",
]);

/**
 * Does this review belong in the session's conversation as the human's answer?
 *
 * `resolvedBy === "human"` is asserted rather than inferred from the status, because
 * Foreman resolves reviews through the very same route the dashboard does. Its answers are
 * already in the conversation as their own episode card - drawn from the record of what
 * Foreman was asked and what it decided - so admitting them here would put the same moment
 * on screen twice, once as Foreman and once as if you had answered it yourself.
 *
 * A null actor (an `orphaned` settle, or a row written before the column existed) fails
 * this test. That is deliberate: the conversation states who spoke, and it may not put
 * words in the operator's mouth on the strength of a status alone.
 */
export function isHumanResolvedReview(review: ReviewItem): boolean {
  return review.resolvedBy === "human" && HUMAN_REVIEW_STATUSES.has(review.status);
}

/**
 * Delegated and standing-approval answers are conversational records, but never evidence of
 * direct human approval. A standing approval is logged here so the session shows every final
 * bundle it approved without asking.
 */
export function isConversationResolvedReview(review: ReviewItem): boolean {
  return (review.resolvedBy === "human" || review.resolvedBy === "standing-approval" || review.resolvedBy?.startsWith("session:") === true)
    && HUMAN_REVIEW_STATUSES.has(review.status);
}

/**
 * Whether the conversation records this question for itself, whatever became of it: a
 * message-mode question, which gets an Asked entry where it was filed and says
 * there how it ended, and any question a merge closed (`closedReason: "merged"`), whose closure
 * the operator's merge caused and the conversation must never leave silent.
 *
 * Read on both sides for the reason this module exists: the history route admits these rows by
 * the SQL mirror in `server/db.ts`, and the dashboard admits the live ones by this, so a question
 * shown on submit is still there on reload. Not an answer: `isConversationResolvedReview` still
 * decides which of them also gets the gold answer entry.
 */
export function isConversationQuestionRecord(review: Pick<ReviewItem, "waitMode" | "closedReason">): boolean {
  const { waitModes, closedReasons } = CONVERSATION_QUESTION_RECORDS;
  return (review.waitMode != null && (waitModes as readonly string[]).includes(review.waitMode))
    || (review.closedReason != null && (closedReasons as readonly string[]).includes(review.closedReason));
}

/**
 * The one statement of which questions the conversation records for itself: a review in any of
 * these wait modes, or closed for any of these reasons. `isConversationQuestionRecord` reads it in
 * memory, and the history query's SQL (`conversationQuestionRecordSql` in `server/db.ts`) is built
 * from it, so a new outcome is added here and the live and reloaded conversations agree on it.
 *
 * Every value is a fixed identifier, never input: the SQL builder quotes them as literals.
 */
export const CONVERSATION_QUESTION_RECORDS = {
  waitModes: ["message"],
  closedReasons: ["merged"],
} as const satisfies {
  waitModes: readonly NonNullable<ReviewItem["waitMode"]>[];
  closedReasons: readonly ReviewClosedReason[];
};

/**
 * Answers given from a home session or `mctl` (spec 7.8): `home:{sessionId}`,
 * `home-approval:{sessionId}` and `mctl`. They are never the human's own conversation, so
 * `isConversationResolvedReview` leaves them out, but plan publication must see them: a later
 * "needs revision" from any of them beats an earlier approval (7.9).
 */
export function isHomeDispatchResolvedReview(review: ReviewItem): boolean {
  return isHomeDispatchActor(review.resolvedBy) && HUMAN_REVIEW_STATUSES.has(review.status);
}

/**
 * Whether the person at a home session's pane answered or dismissed this review themselves
 * (`home-approval:`), which is how they answer a form of several decisions in place. The outcome
 * ledger accepts it beside the dashboard's own `human` answer.
 */
export function isHomeApprovedReview(review: ReviewItem): boolean {
  return review.resolvedBy?.startsWith("home-approval:") === true && HUMAN_REVIEW_STATUSES.has(review.status);
}

/**
 * The one list of who counts as a home-session or command-line actor: an exact name (`mctl`) or a
 * prefix (`home:{sessionId}`, `home-approval:{sessionId}`). The predicate below and the SQL in
 * `db.ts` both read it, so a new actor is added here and nowhere else.
 */
export const HOME_DISPATCH_ACTOR_NAMES = ["mctl"] as const;
export const HOME_DISPATCH_ACTOR_PREFIXES = ["home:", "home-approval:"] as const;

export function isHomeDispatchActor(by: ReviewItem["resolvedBy"] | undefined): boolean {
  if (!by) return false;
  return (HOME_DISPATCH_ACTOR_NAMES as readonly string[]).includes(by)
    || HOME_DISPATCH_ACTOR_PREFIXES.some((prefix) => by.startsWith(prefix));
}

/**
 * Whether the actor's answer can count as a human approval of a plan's final bundle: the
 * operator, their standing approval, or an accepted `home-approval:` (7.9). A plain `home:`,
 * `session:` or `mctl` answer never approves.
 */
export function isApprovingActor(by: ReviewItem["resolvedBy"] | undefined): boolean {
  return by === "human" || by === "standing-approval" || by?.startsWith("home-approval:") === true;
}

/**
 * Whose resolution of a review is owed to its agent as a message once no MCP call is waiting
 * for it. The one statement of that rule: `deliversContinuation` reads it in memory, and the
 * outbox's SQL eligibility (`continuationActorSql` in `server/db.ts`) is built from it, so a new
 * actor is added here and nowhere else.
 *
 * - `anyWait`: the operator, a session driving this one through session control, and a home
 *   session or `mctl` (`HOME_DISPATCH_ACTOR_NAMES`/`_PREFIXES`), whatever the review's wait mode.
 * - `messageWait`: Foreman and a standing approval, only for a message-mode question
 *  . A call-mode call returns those resolutions directly; a message-mode
 *   question has no call to return them through, so without this the agent never hears them.
 *
 * Every value is a fixed identifier, never input: the SQL builder quotes them as literals.
 */
export const CONTINUATION_ACTOR_POLICY = {
  anyWait: { actors: ["human", ...HOME_DISPATCH_ACTOR_NAMES], prefixes: ["session:", ...HOME_DISPATCH_ACTOR_PREFIXES] },
  messageWait: { actors: ["foreman", "standing-approval"] },
} as const satisfies {
  anyWait: { actors: readonly ReviewActor[]; prefixes: readonly string[] };
  messageWait: { actors: readonly ReviewActor[] };
};

/**
 * Whether a settled review's answer is owed to its agent through the continuation outbox: a
 * human status from an actor `CONTINUATION_ACTOR_POLICY` admits for the review's wait mode.
 *
 * Kept apart from `isConversationResolvedReview` on purpose: Foreman's answers are already in
 * the conversation as its own episode, so widening that predicate would show them twice.
 */
export function deliversContinuation(review: ReviewItem): boolean {
  const by = review.resolvedBy;
  if (!by || !HUMAN_REVIEW_STATUSES.has(review.status)) return false;
  // An intent card is the daemon's, not the session's: it waits in no call, and the session hears
  // its answer through an intent notice (docs/plans/editable-intent, finding F5), never this outbox.
  if (isIntentProposalReview(review)) return false;
  // Nor is a V2 run's card: the run acts on the answer.
  if (isWorkflowRunCard(review)) return false;
  const { anyWait, messageWait } = CONTINUATION_ACTOR_POLICY;
  if ((anyWait.actors as readonly string[]).includes(by) || anyWait.prefixes.some((prefix) => by.startsWith(prefix))) return true;
  return review.waitMode === "message" && (messageWait.actors as readonly string[]).includes(by);
}

/** The line a standing approval prefixes onto the agent's tool result and the logged record. */
export const STANDING_APPROVAL_NOTE = "Approved automatically: the operator chose to approve all future plan bundles for this task.";

/**
 * The semantic result a blocking review tool hands back to its caller.
 *
 * Shared by the MCP fast path and the durable continuation fallback. If these were two
 * spellings, a timeout would change the meaning of the human's answer depending only on
 * which transport happened to deliver it.
 */
export function reviewToolResult(review: ReviewItem): { text: string; isError: boolean } {
  const result = reviewResolutionResult(review);
  return review.resolvedBy?.startsWith("session:")
    ? { ...result, text: `Delegated response from session ${review.resolvedBy.slice(8)}:\n${result.text}` }
    : result;
}

function reviewResolutionResult(review: ReviewItem): { text: string; isError: boolean } {
  // Not an answer: the operator parked the question, and the call returns so the agent can
  // carry on. Read before every other branch, because a snoozed row has no response at all and
  // would otherwise fall through to "(no answer given)", which reads as a decision.
  if (review.status === "snoozed") {
    return { text: snoozedToolResultText(review), isError: false };
  }
  if (review.status === "orphaned" && review.closedReason === "merged") {
    return { text: "Closed unanswered: the task's pull request merged before a human answered.", isError: true };
  }
  if (review.status === "orphaned") {
    return { text: "Review channel went away before a human answered.", isError: true };
  }
  if (review.status === "withdrawn") {
    return { text: "Withdrawn without an answer: you took this question back, so the human no longer answers it.", isError: true };
  }
  if (review.status === "superseded") {
    return {
      text:
        "Withdrawn without an answer: you asked a newer request_input question after this call " +
        "ended, so the human answers that one instead.",
      isError: true,
    };
  }
  if (review.status === "dismissed") {
    return {
      text:
        review.kind === "plan-decisions"
          ? "Decision request dismissed without a response."
          : review.kind === "input"
            ? "Input request dismissed without a response."
            : "Review dismissed without a response.",
      isError: false,
    };
  }
  if (review.kind === "diff") {
    const verdict = review.status === "approved" ? "APPROVED" : "CHANGES REQUESTED";
    const note = review.response ? `\nReviewer note: ${review.response}` : "";
    return { text: `${verdict}${note}`, isError: false };
  }
  return {
    text:
      review.response ??
      (review.kind === "plan-decisions" ? "(no selections given)" : "(no answer given)"),
    isError: false,
  };
}

// ---- how a filled-in form reads as text, for both sides ----
//
// These moved out of `web/lib/reviews.ts` when the daemon acquired a second writer of
// answered reviews: an Agent SDK session's native `AskUserQuestion` is answered through
// `/submit-options`, and the record it leaves has to read exactly like the one the browser
// writes through `/api/reviews/:id/resolve`. Two spellings of "what did they pick" would
// put two different sentences in the same column of the same table.

/**
 * The options the human took, in the order the agent listed them.
 *
 * Driven off `decision.options` rather than off `answer.selected`, so the replayed form
 * reads down the page in the order it was asked however the clicks arrived, and an id that
 * no longer names an option (a review answered against a question since rewritten) is
 * dropped instead of rendering as a blank row.
 */
export function selectedOptions(
  decision: PlanDecision,
  answer: PlanDecisionAnswer | undefined,
): PlanDecision["options"] {
  if (!answer) return [];
  return decision.options.filter((o) => answer.selected.includes(o.id));
}

/**
 * The opening line of the response the agent receives when the form is submitted.
 *
 * Not cosmetic: the string is handed back as the tool result verbatim and lands in the
 * transcript. Telling a `request_input` caller that "Plan decisions" were submitted would
 * credit it with a plan it never wrote, and a later reader - Foreman included - would go
 * looking for one.
 */
export function decisionLead(kind: ReviewKind): string {
  return kind === "input" ? "Answered:" : "Plan decisions submitted:";
}

/**
 * Format the selections into the response string the agent receives verbatim as its tool
 * result. Deterministic and human-legible, one block per question with the chosen labels
 * and any free-text note.
 *
 * Derived from `PlanDecisionAnswer[]` - the same array that is persisted - rather than from
 * the form's own state, so the string the agent reads and the record the conversation
 * replays cannot describe different answers.
 *
 * `lead` names what was answered, because this form serves several askers: a
 * `plan-decisions` review resolving several choices about a plan, an `input` review where
 * `request_input` asked one question with options, and the record left behind when a driver
 * session's own `AskUserQuestion` form is answered from the dashboard. Telling the second
 * one "Plan decisions submitted" would hand the agent a plan it never wrote.
 */
export function formatResponse(
  decisions: PlanDecision[],
  answers: PlanDecisionAnswer[],
  lead: string,
): string {
  const byId = new Map(answers.map((a) => [a.decisionId, a]));
  const blocks = decisions.map((d) => {
    const answer = byId.get(d.id);
    const note = answer?.note?.trim() ?? "";
    const lines = [`• ${d.question}`];
    const other = answer?.other?.trim() ?? "";
    if (answer?.chat) {
      // Moved to the conversation: whatever was picked before the move is not an answer.
      lines.push(`  → ${CHAT_ABOUT_IT}`);
      if (d.allowOther && other) lines.push(`  Context: ${other}`);
    } else {
      const labels = selectedOptions(d, answer).map((o) => o.label);
      if (labels.length) lines.push(`  → ${labels.join(", ")}`);
      // The same box is an answer of its own when nothing is picked, and context for the
      // pick when something is - so the agent is told which, rather than reading "Other"
      // beside a single choice as a second, competing answer.
      if (d.allowOther && other) lines.push(`  ${labels.length ? "Context" : "Other"}: ${other}`);
      if (!labels.length && !(d.allowOther && other)) lines.push("  → (no selection)");
    }
    // Not gated on `allowOther`: the note box is drawn on every decision of the forms that
    // offer it, so dropping a typed note here would discard what the human sent. Beside a
    // question moved to chat it says what is unclear, which the agent's explanation should
    // start from.
    if (note) lines.push(`  Note: ${note}`);
    return lines.join("\n");
  });
  const moved = decisions.filter((d) => byId.get(d.id)?.chat);
  const body = `${lead}\n\n${blocks.join("\n\n")}`;
  return moved.length ? `${body}\n\n${chatInstruction(moved, decisions.length)}` : body;
}

export const CHAT_ABOUT_IT = "Chat about it";

/**
 * What the agent is told to do with the questions the human moved to chat.
 *
 * The gap it closes: before "Chat about it", a human who needed more context could only close
 * the dialog (the agent stays blocked and the card goes stale) or dismiss it (the agent may
 * decide on its own). This is the third outcome, and it has to be explicit in the tool result,
 * because an agent that reads "(no selection)" will reasonably pick something itself or ask
 * the same form again. So the instruction forbids both, lets the answered questions proceed
 * where they stand alone, asks for the explanation the human was missing, and ends the turn
 * so the conversation is where the decision gets made.
 */
function chatInstruction(moved: PlanDecision[], asked: number): string {
  const one = moved.length === 1;
  const it = one ? "it" : "them";
  const lines = [
    `The human wants to discuss ${one ? "this decision" : `these ${moved.length} decisions`} with you in conversation before choosing:`,
    ...moved.map((d) => `- ${d.question}`),
    "",
    `Do not choose ${it} yourself, and do not ask ${it} again with request_input or request_plan_decisions.` +
      (moved.length < asked ? ` Act on the other answers only where they do not depend on ${it}.` : ""),
    `Then, in your next message, explain ${one ? "it" : "each one"} in plain terms: the context behind ${it}, ` +
      "the trade-off you cannot settle on your own, and what you would need to know to decide. " +
      "End your turn after that message so the human can reply in this session.",
  ];
  return lines.join("\n");
}
