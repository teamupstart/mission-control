import type { PlanDecisionAnswer, ReviewActor, ReviewItem } from "@shared/types.ts";
import {
  V2_CARD_TITLES, isWorkflowRunCard, readV2CardAnswer, v2CardDecision, v2CardRounds, type V2CardAnswer,
} from "@shared/workflow-v2/cards.ts";
import { v2RunIsOpen, type V2CardKind } from "@shared/workflow-v2/lists.ts";
import type { ReviewManager } from "../reviews.ts";
import type { CommandParts } from "./command-rows.ts";
import type { BindingRow, RunRow, V2Store } from "./store.ts";

// The inbox cards a run opens when it can't go on without you. A card and the run's state are
// written together, so there is never one without the other.

export interface CardText {
  kind: V2CardKind;
  nodeId: string | null;
  question: string;
  body: string;
  /** When the run looks again whether the card is still needed. */
  nextAt?: number;
}

/** What `resolve-review.ts` needs: nothing, a refusal, or the write that belongs to the answer. */
export type CardResolution =
  | { refusal: { status: 403 | 409; error: string } }
  | { persist: () => void; publish: () => void };

export interface CardsDeps {
  store: V2Store;
  reviews: Pick<ReviewManager, "create" | "closeSuperseded">;
  now: () => number;
  /** An answer was committed. The run decides again. */
  answered(runId: string): void;
  /** The write that asks a finished run's session again, or why it can't be asked. */
  askAgain(run: RunRow): string | (() => void);
}

export class V2Cards {
  constructor(private readonly deps: CardsDeps) {}

  open(run: RunRow, binding: BindingRow, card: CardText): ReviewItem {
    const { store, reviews, now } = this.deps;
    return reviews.create(
      binding.sessionId ?? binding.noteKey, "input", V2_CARD_TITLES[card.kind], card.body,
      [v2CardDecision(card.kind, card.question)],
      {
        // Nobody waits for it in a call, and two runs can ask in the same words.
        waitMode: "message",
        noReuse: true,
        now: now(),
        persistWith: (review) => {
          store.runs.update(run.id, {
            state: "asking", cardReviewId: review.id, cardKind: card.kind, cardNodeId: card.nodeId,
            waitKind: "card", nextAt: card.nextAt ?? null, updatedAt: now(),
          });
          store.event(binding.id, run.id, "card_opened", V2_CARD_TITLES[card.kind], now(), { reviewId: review.id, nodeId: card.nodeId });
        },
      },
    );
  }

  /** Tell you something the run doesn't wait for. `persist` is the run's own write, in the same transaction. */
  tell(run: RunRow, binding: BindingRow, card: CardText, persist: () => void): void {
    const { store, reviews, now } = this.deps;
    reviews.create(
      binding.sessionId ?? binding.noteKey, "input", V2_CARD_TITLES[card.kind], card.body,
      [v2CardDecision(card.kind, card.question)],
      {
        waitMode: "message", noReuse: true, now: now(),
        persistWith: (review) => {
          persist();
          store.runs.update(run.id, { cardReviewId: review.id, cardKind: card.kind, cardNodeId: card.nodeId });
          store.event(binding.id, run.id, "card_opened", V2_CARD_TITLES[card.kind], now(), { reviewId: review.id, nodeId: card.nodeId });
        },
      },
    );
  }

  /** The run no longer needs its answer. `persist` belongs in the caller's write, `publish` after it. */
  close(run: RunRow): { persist: () => void; publish: () => void } {
    const closing = run.cardReviewId ? this.deps.reviews.closeSuperseded(run.cardReviewId) : null;
    return {
      persist: () => {
        closing?.persist();
        this.closed(run);
        this.deps.store.runs.update(run.id, { ...NO_CARD, nextAt: null });
      },
      publish: () => closing?.publish(),
    };
  }

  /** Null when the review isn't one of these cards. */
  resolution(
    review: ReviewItem | null | undefined,
    action: string,
    by: ReviewActor,
    selections: readonly PlanDecisionAnswer[] | null,
  ): CardResolution | null {
    if (!review || !isWorkflowRunCard(review)) return null;
    if (by !== "human") return refuse(403, "Only the operator can answer a workflow run's card.");
    const { store, now } = this.deps;
    const run = store.runOfCard(review.id);
    // The run went on or was removed while the card was on its way. It has nothing left to change.
    const told = run?.cardKind === "no_pull_request";
    if (!run || !run.cardKind || (!told && !v2RunIsOpen(run.state))) return { persist: () => {}, publish: () => {} };
    if (action !== "answer") {
      return refuse(409, told ? "This card can't be dismissed. Pick an answer, or choose Remind me later."
        : "A run is waiting for this card, so it can't be dismissed. Pick an answer, or choose Remind me later.");
    }
    const answer = readV2CardAnswer(run.cardKind, selections);
    if (!answer) return refuse(409, "Pick one of the card's choices. A note alone doesn't tell the run what to do.");
    if (told) return this.answerMissing(run, review.id, answer);
    return {
      persist: () => {
        const current = store.runs.get(run.id)!;
        this.closed(current);
        store.runs.update(run.id, { ...NO_CARD, ...answered(current, answer, now()), waitKind: null, nextAt: null, updatedAt: now() });
        if (run.cardKind === "command_cant_run") this.answerCommand(current, answer);
        if (answer.choice === "continue") this.leaveJudges(current);
        store.event(run.bindingId, run.id, "card_answered", answerText(run, answer), now(), {
          reviewId: review.id, choice: answer.choice, note: answer.note, round: current.round,
        });
      },
      publish: () => this.deps.answered(run.id),
    };
  }

  /** The run is over, so its answer changes nothing about it. */
  private answerMissing(run: RunRow, reviewId: string, answer: V2CardAnswer): CardResolution {
    const { store, now } = this.deps;
    const ask = answer.choice === "ask_again" ? this.deps.askAgain(run) : null;
    if (typeof ask === "string") return refuse(409, ask);
    return {
      persist: () => {
        ask?.();
        store.runs.update(run.id, { ...NO_CARD, updatedAt: now() });
        store.event(run.bindingId, run.id, "card_answered", ask ? "You asked the session for its pull request again." : "You closed the card.",
          now(), { reviewId, choice: answer.choice });
      },
      publish: () => this.deps.answered(run.id),
    };
  }

  /** Time a run spent waiting for you doesn't count against a session that is gone. */
  private closed(run: RunRow): void {
    const { store, now } = this.deps;
    const binding = run.cardReviewId ? store.bindings.get(run.bindingId) : null;
    if (binding?.sessionLeftAt == null) return;
    const opened = store.events.first("run_id = ? AND kind = 'card_opened' ORDER BY created_at DESC, rowid DESC", run.id)?.createdAt ?? now();
    store.bindings.update(binding.id, { sessionLeftAt: now() - Math.max(0, opened - binding.sessionLeftAt) });
  }

  /**
   * The judge that is being tried again when you go on without one is left out like the others.
   * When you stop the run instead, the end of the run cancels it.
   */
  private leaveJudges(run: RunRow): void {
    const at = this.deps.now();
    for (const row of this.deps.store.resultsOf(run.id)) {
      if (row.round !== run.round || row.state === "done") continue;
      this.deps.store.results.update(row.id, {
        state: "done", outcome: "skipped", note: row.note ?? "It couldn't run.", nextAt: null, finishedAt: at, updatedAt: at,
      });
    }
  }

  /** The Command that asked runs once more, or is left out. */
  private answerCommand(run: RunRow, answer: V2CardAnswer): void {
    const row = run.cardNodeId ? this.deps.store.resultOf(run.id, run.round, run.cardNodeId) : null;
    if (!row || row.state !== "asking") return;
    const at = this.deps.now();
    this.deps.store.results.update(row.id, answer.choice === "skip"
      ? { state: "done", outcome: "skipped", note: SKIPPED, finishedAt: at, updatedAt: at }
      // One more run is allowed, whatever it has used up.
      : { state: "retry", nextAt: at, error: null, parts: { again: true } satisfies CommandParts, updatedAt: at });
  }
}

const SKIPPED = "You skipped it for this run.";

const NO_CARD = { cardReviewId: null, cardKind: null, cardNodeId: null } as const;

const refuse = (status: 403 | 409, error: string): CardResolution => ({ refusal: { status, error } });

/** What an answer changes about its run. `decide` does the rest. */
function answered(run: RunRow, answer: V2CardAnswer, at: number): Partial<RunRow> {
  const rounds = v2CardRounds(answer.choice);
  const member = run.cardNodeId ? run.members[run.cardNodeId] : undefined;
  if (rounds > 0 && run.cardKind === "judge_limit" && member) {
    return { state: "judging", members: { ...run.members, [run.cardNodeId!]: { ...member, limit: (member.limit ?? 0) + rounds } } };
  }
  if (rounds > 0) return { state: "judging", extraRounds: run.extraRounds + rounds };
  if (answer.choice === "accept") return { state: "judging", acceptedAt: at };
  if (answer.choice === "switch_off" && member) {
    return { state: "judging", members: { ...run.members, [run.cardNodeId!]: { ...member, off: true, offNote: "You switched it off after it reached its limit." } } };
  }
  // For this run, so its later rounds don't ask you the same again.
  if (answer.choice === "skip" && member) {
    return { state: "judging", members: { ...run.members, [run.cardNodeId!]: { ...member, off: true, offNote: SKIPPED } } };
  }
  if (answer.choice === "continue") return { state: "judging", result: "not_reviewed" };
  if (answer.choice === "stop") return { state: "stopped", endedReason: "You stopped it.", endedAt: at };
  return { state: "judging" };
}

function answerText(run: RunRow, answer: V2CardAnswer): string {
  const rounds = v2CardRounds(answer.choice);
  if (rounds > 0) return `You gave it ${rounds} more rounds.`;
  switch (answer.choice) {
    case "accept": return "You accepted the work as it is.";
    case "stop": return "You stopped the run.";
    case "switch_off": return `You switched off ${run.members[run.cardNodeId ?? ""]?.name ?? "the judge"}.`;
    case "skip": return "You skipped the Command for this run.";
    case "continue": return "You let the run go on without a review.";
    case "try_again": return "You let the Command run again.";
    default: return "You answered the card.";
  }
}
