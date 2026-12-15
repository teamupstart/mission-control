import type { RetroReason, Session } from "./types.ts";
import type { WorkflowRunSummary } from "./workflow.ts";
import { inspectorChipView } from "./inspector-chip.ts";
import { isResidentSession } from "./session-end-actions.ts";

// WHEN a memory retro is worth offering, said once. The dashboard's Run retro button and the
// daemon's headless inbox both read this, so they cannot disagree about which task is offered one.
//
// The moment is "the work is done": the pull request exists and the Inspector has nothing left to
// say about it. By then the session holds the coding, the human's corrections and the
// findings-and-fixes cycle, and the branch is usually still open so approved memories can ride the
// same pull request.

/**
 * The reasons a session's retro is worth offering right now, or null when it is not.
 *
 * Three conditions, all required:
 *  - the session is not a resident (a resident's retro edits its standing instructions and is
 *    offered where a resident ends, not here);
 *  - the session is worth retrospecting at all: the daemon found at least one reason
 *    (`Session.retro`), and it withdraws them once a retro has started for the session;
 *  - the moment has arrived, which is a disjunction: the bound run's Inspector gate reads `clean`,
 *    or the session's own Inspector chip does. The second arm is what covers a session with no
 *    workflow, and the auto-merge case where the run is blocked on `inspector_pr_closed` while the
 *    session's own review outcome still says the findings were addressed. Deliberately not "the
 *    run is bound, so ignore the chip": that would withdraw the offer where it is wanted.
 *
 * `run` is an option rather than a subject because one surface has no workflow run in scope.
 */
export function retroOfferReasons(
  session: Session,
  run: Pick<WorkflowRunSummary, "gate"> | null | undefined,
): RetroReason[] | null {
  if (isResidentSession(session)) return null;
  const reasons = session.retro?.reasons ?? [];
  if (reasons.length === 0) return null;
  const inspectorClean = inspectorChipView(session.inspector)?.tone === "insp-clean";
  if (run?.gate !== "clean" && !inspectorClean) return null;
  return reasons;
}

/**
 * Each reason in the words a person on the command line reads, with no dashboard vocabulary.
 * A reason this build does not know (a newer daemon's) is dropped here, never guessed at.
 */
export const RETRO_REASON_WORDS: Readonly<Record<RetroReason, string>> = {
  corrections: "you steered it",
  findings: "it resolved Inspector findings",
};

export function retroReasonWords(reasons: readonly RetroReason[]): string[] {
  return reasons.map((reason) => RETRO_REASON_WORDS[reason]).filter((words): words is string => typeof words === "string");
}
