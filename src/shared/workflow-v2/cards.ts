import type { PlanDecision, PlanDecisionAnswer, PlanDecisionOption } from "../types.ts";
import { isWorkflowAuthoringCard } from "../workflow-authoring-cards.ts";
import type { V2CardKind } from "./lists.ts";

// A V2 card is an `input` review with one decision that has this id, so every reader that holds
// only the review can tell it from a question an agent asked.

export const WORKFLOW_V2_DECISION = "workflow-v2";

export function isWorkflowRunCard(
  review: { kind: string; decisions?: ReadonlyArray<{ id: string }> | null },
): boolean {
  return review.kind === "input" && review.decisions?.[0]?.id === WORKFLOW_V2_DECISION;
}

/**
 * An inbox card Mission Control filed itself, which outlives the session it is about: a workflow
 * library approval, or a V2 run's question. No agent asked it, so none hears it or withdraws it.
 */
export function isDaemonWorkflowCard(
  review: { kind: string; decisions?: ReadonlyArray<{ id: string }> | null },
): boolean {
  return isWorkflowAuthoringCard(review) || isWorkflowRunCard(review);
}

export const V2_CARD_CHOICES = [
  "rounds_5", "rounds_15", "accept", "stop",
  "switch_off", "continue", "try_again", "skip", "ask_again", "close",
] as const;
export type V2CardChoice = (typeof V2_CARD_CHOICES)[number];

export const V2_CARD_TITLES: Record<V2CardKind, string> = {
  rounds_used_up: "Repair rounds used up",
  judge_limit: "A judge reached its limit",
  no_judge: "No judge could run",
  command_cant_run: "A Command can't run",
  no_pull_request: "No pull request",
};

const STOP: PlanDecisionOption = {
  id: "stop",
  label: "Stop the run",
  detail: "No pull request is opened. The work and the results are kept.",
};

const MORE_ROUNDS: PlanDecisionOption[] = [
  { id: "rounds_5", label: "Give it 5 more rounds", detail: "The open findings go back to the session, with your note if you add one.", recommended: true },
  { id: "rounds_15", label: "Give it 15 more rounds", detail: "The same, with more room." },
];

const OPTIONS: Record<V2CardKind, PlanDecisionOption[]> = {
  rounds_used_up: [
    ...MORE_ROUNDS,
    { id: "accept", label: "Accept the work as it is", detail: "No more judges or Commands run. The run goes on to its next step." },
    STOP,
  ],
  judge_limit: [
    ...MORE_ROUNDS,
    { id: "switch_off", label: "Switch it off", detail: "Its findings stay listed, and the run goes on without it." },
    STOP,
  ],
  no_judge: [
    { id: "continue", label: "Continue without review", detail: "The run is marked Not reviewed." },
    STOP,
  ],
  command_cant_run: [
    { id: "try_again", label: "Try again", detail: "This allows one more run.", recommended: true },
    { id: "skip", label: "Skip it for this run", detail: "The run goes on without its result." },
    STOP,
  ],
  no_pull_request: [
    { id: "ask_again", label: "Ask the session again", detail: "The finished run stays finished." },
    { id: "close", label: "Close this card" },
  ],
};

/** The choices a card takes a note with. The note goes to the session with the next findings. */
const TAKES_NOTE: ReadonlySet<V2CardKind> = new Set(["rounds_used_up", "judge_limit"]);

export function v2CardDecision(card: V2CardKind, question: string): PlanDecision {
  return {
    id: WORKFLOW_V2_DECISION,
    question,
    options: OPTIONS[card].map((option) => ({ ...option })),
    ...(TAKES_NOTE.has(card) ? { allowOther: true } : {}),
  };
}

export interface V2CardAnswer { choice: V2CardChoice; note: string | null }

/** What an answer chose, or null when it names no choice this card offers. */
export function readV2CardAnswer(
  card: V2CardKind,
  selections: readonly PlanDecisionAnswer[] | null | undefined,
): V2CardAnswer | null {
  const answer = selections?.find((item) => item.decisionId === WORKFLOW_V2_DECISION);
  const choice = OPTIONS[card].find((option) => option.id === answer?.selected[0])?.id;
  if (!answer || answer.selected.length !== 1 || !choice) return null;
  return { choice: choice as V2CardChoice, note: answer.other?.trim() || null };
}

/** How many repair rounds a choice adds, or 0. */
export function v2CardRounds(choice: V2CardChoice): number {
  return choice === "rounds_5" ? 5 : choice === "rounds_15" ? 15 : 0;
}
