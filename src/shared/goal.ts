import type { ReviewItem, AgentType, SessionGoal, SessionIntentGuard } from "./types.ts";

/**
 * Why an agent's sessions can never carry a Goal, or null when they can.
 *
 * Shared because two layers need the same answer and must not drift: the card renders it as
 * the empty state, and the daemon's refiner uses it to skip sessions it could never
 * summarise. An entry and its harness's `transcript.messages` capability are one fact in two
 * files - `harness-transcript.test.ts` fails until they agree.
 *
 * All three shipped harnesses now read messages, so all three entries are null. Codex's
 * entry was a sentence for as long as its rollout parsed only model / effort / token
 * metadata; it reads turns now (`server/harness/codex/transcript.ts`) and reports the
 * prompt itself over a hook, so there is nothing left for that sentence to be true about.
 */
export const GOAL_UNSUPPORTED: Record<AgentType, string | null> = {
  claude: null,
  codex: null,
  // pi's transcript reads back as turns (`harness/pi/transcript.ts`), so its
  // `transcript.messages` capability is non-null and the refiner has a conversation to
  // summarise - null, paired with that capability by `harness-transcript.test.ts`.
  pi: null,
  // Gemini CLI writes readable session transcripts (`harness/gemini/transcript.ts`),
  // so `transcript.messages` is non-null and Goal refinement has turns to summarize.
  gemini: null,
  factory: null,
};

/** The daemon's single decision for a delivered amendment. Authority is bound separately to the review id. */
export const GOAL_AMENDMENT_DECISION = "confirm-relayed-goal-amendment";
export function isGoalAmendmentReview(review: Pick<ReviewItem, "kind"> & Partial<Pick<ReviewItem, "decisions">>): boolean {
  return review.kind === "input" && review.decisions?.[0]?.id === GOAL_AMENDMENT_DECISION;
}

/**
 * Longest goal a card will show.
 *
 * Tier 1 shows the human's prompt verbatim, and prompts run long (p50 371 chars, p90 5,515),
 * so without a bound one card could push every other card off the screen. Sized to hold a
 * real one-sentence goal - the refiner is told to stay under it - while cutting a pasted
 * paragraph down to a line or two.
 */
export const GOAL_MAX_CHARS = 180;

/**
 * Shorten text to a single displayable goal line.
 *
 * Cuts at a word boundary when there is one in the last quarter, so a truncated goal ends on
 * a word rather than mid-syllable. Whitespace is collapsed because a pasted prompt arrives
 * with newlines and bullets that would otherwise render as one run-on line anyway.
 */
export function goalLine(text: string, max = GOAL_MAX_CHARS): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.75 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * The rationale a person's "Accept objective as is" writes, on the goal and on every steering
 * note it records. A stable prefix ("Accepted by you:") so the drawer, tests and later phases
 * can tell a human-confirmed contract from a classifier verdict.
 */
export const GOAL_ACCEPTED_RATIONALE =
  "Accepted by you: the current objective is the completion contract.";

/**
 * The rationale prefix for an instruction the reconciler judged `unclear` while a newer one was
 * already queued. It is kept as steering rather than dropped, because the next resolution
 * replaces the only copy of its text.
 */
export const GOAL_KEPT_AS_STEERING_RATIONALE =
  "Kept as steering: a newer instruction arrived before this one was clear.";

/** A standalone objective clause reserved for a human's explicit stop or publication restriction. */
export const GOAL_OPERATOR_HANDOFF_ONLY = "Automatic handoff: operator only";

/** Visit objective lines that are outside Markdown code examples. */
export function mapUnfencedGoalLines(text: string, map: (line: string) => string): string[] {
  let fence: string | undefined;
  return text.split("\n").map((line) => {
    const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    const delimiter = match?.[1];
    if (fence) {
      if (delimiter && delimiter[0] === fence[0] && delimiter.length >= fence.length && !match?.[2]?.trim()) fence = undefined;
      return line;
    }
    if (delimiter) {
      fence = delimiter;
      return line;
    }
    return map(line);
  });
}

export function hasOperatorHandoffHold(objective: string | null): boolean {
  let held = false;
  if (objective) mapUnfencedGoalLines(objective, (line) => {
    if (line.trim() === GOAL_OPERATOR_HANDOFF_ONLY) held = true;
    return line;
  });
  return held;
}

/** A settled release with no deliverable leaves the queue's existing contract in force. */
export function isHandoffReleaseOnlyGoal(goal: SessionGoal | null): boolean {
  return Boolean(goal && goal.handoffReleasedAt !== undefined && !goal.objective &&
    goal.resolvedPromptRevision === goal.promptRevision && goal.pendingPrompts.length === 0 &&
    (goal.promptRevision === 0 || goal.relationship === "replace"));
}

export function resolvedSessionIntent(goal: SessionGoal | null): SessionIntentGuard | null {
  const objective = goal?.objective?.trim() ?? "";
  if (
    !goal ||
    !objective ||
    goal.objectiveVersion < 1 ||
    goal.promptRevision < 1 ||
    goal.resolvedPromptRevision !== goal.promptRevision ||
    !goal.relationship ||
    goal.relationship === "unclear"
  ) return null;
  return {
    objective,
    objectiveVersion: goal.objectiveVersion,
    promptRevision: goal.promptRevision,
    episodeKey: `intent:${goal.objectiveVersion}:${goal.promptRevision}`,
  };
}

export function sessionIntentMatches(
  goal: SessionGoal | null,
  expected: SessionIntentGuard,
): boolean {
  const current = resolvedSessionIntent(goal);
  return Boolean(
    current &&
    current.objective === expected.objective &&
    current.objectiveVersion === expected.objectiveVersion &&
    current.promptRevision === expected.promptRevision &&
    current.episodeKey === expected.episodeKey
  );
}

/** One adjacent literal continuation of a resolved, model-reconciled task contract.
 * The receipt also binds the original objective, binding, task, checkout and tray.
 */
export function continuationSource(goal: SessionGoal | null): string | null {
  if (!goal || !resolvedSessionIntent(goal) || goal.pendingPrompts.length ||
      goal.promptRevision < 2 || goal.relationship !== "steer" || goal.source !== "model" ||
      goal.prompt !== "continue" || goal.rationale?.startsWith(GOAL_ACCEPTED_RATIONALE) ||
      hasOperatorHandoffHold(goal.objective)) return null;
  return `intent:${goal.objectiveVersion}:${goal.promptRevision - 1}`;
}
