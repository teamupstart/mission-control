import { HOME_DISPATCH_OFFERED_KINDS, recommendKind } from "@shared/dispatch-options.ts";
import { DEFAULT_TASK_KIND, type TaskKind } from "@shared/types.ts";

/**
 * What the launcher and `workflow_fix` share from the retired `start_dispatch` tool: the kind a
 * description suggests, who counts as the person replying, and the confirm rule for a pending proposal.
 * Claude now starts a task by running `mctl run` itself, guarded by `run-gate.ts`. Pure.
 */

/**
 * The kind proposed: the one named when the launcher offers it, else the recommendation, else the
 * default. `/mission-dispatch` with a brief and no kind picks its chip the same way.
 */
export function kindFor(named: unknown, words: string): TaskKind {
  const offered = HOME_DISPATCH_OFFERED_KINDS.find((kind) => kind === named);
  if (offered) return offered;
  const recommended = recommendKind(words);
  return recommended && HOME_DISPATCH_OFFERED_KINDS.includes(recommended) ? recommended : DEFAULT_TASK_KIND;
}

/** A proposal Claude has put to the person and not yet acted on. */
export interface PendingProposal {
  code: string;
  /** The person submitted a prompt after the proposal was made: their reply to it. */
  replied: boolean;
}

/** The parts of a `prompt.submit` that say who sent it. */
export interface SubmittedPrompt {
  command?: unknown;
  isMeta?: true;
  origin?: { kind: string };
}

/**
 * Whether a submitted prompt is the person's own message, which counts as their reply to a proposal:
 * typed at the terminal or sent through Remote Control. A slash command, a prompt the person does not
 * see as typed, and one a notification, a peer or a plugin delivered are not.
 */
export function isPersonReply(prompt: SubmittedPrompt): boolean {
  if (prompt.command || prompt.isMeta) return false;
  return prompt.origin?.kind === "composer" || prompt.origin?.kind === "bridge";
}

export const CONFIRM_UNKNOWN = "That confirmation code is not the latest proposal. Make the first call again and ask the person to confirm it. Nothing was created.";
export const CONFIRM_TOO_SOON = "The person has not replied to the proposal yet. Tell them the summary, ask them to go ahead or change it, and confirm only after they reply. Nothing was created.";

/**
 * Why a confirm may not act, or `null` when it may: the code must name the latest proposal, and the
 * person must have replied since it was made. The reply is the confirmation, so a confirm in the same
 * turn as its proposal is refused: Claude cannot approve its own proposal. `workflow_fix` says `nothing`
 * was run instead of created.
 */
export function confirmRefusal(pending: Pick<PendingProposal, "code" | "replied"> | null, code: string, nothing = "created"): string | null {
  const worded = (line: string): string => (nothing === "created" ? line : line.replace("Nothing was created.", `Nothing was ${nothing}.`));
  if (pending === null || pending.code !== code) return worded(CONFIRM_UNKNOWN);
  if (!pending.replied) return worded(CONFIRM_TOO_SOON);
  return null;
}
