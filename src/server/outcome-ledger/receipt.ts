import { basename } from "node:path";
import type { PlanDecisionAnswer, ReviewItem } from "@shared/types.ts";
import type { MemoryChange } from "./git.ts";
import {
  LESSON_FOREIGN_APPROVAL_KEY,
  LESSON_MISSING_APPROVAL_KEY,
  LESSON_NO_DECISION,
  withProblem,
} from "./problems.ts";
import type { LessonDraft } from "./store.ts";

// A lesson's receipt at report time: did the human approve this file, and does the committed file
// name the review that approved it. Pure: the review row and what git read are handed in. The
// results are stored in the report's `lessons` and copied onto the lesson rows when the report
// attaches, so a lesson is `approved` or `committed` from the moment it has a row and never moves
// between them later. See `docs/outcome-ledger.md#the-receipt`.

/** The option id that approves a memory decision. Every memory decision offers `add` and `skip`. */
export const APPROVE_OPTION_ID = "add";

/** A lesson's decision id: its file's slug, the name without `.md` (`skills/retro/SKILL.md` step 3). */
export function lessonDecisionId(path: string): string {
  return basename(path).replace(/\.md$/i, "");
}

/**
 * Whether one answer approved its memory: it chose `add` (with or without a rewrite in "Other"),
 * or it chose nothing and typed a rewrite. Choosing any other option, `skip` or an id a deletion
 * or promotion was labelled with, is not approval, even beside `add` or free text: the human picked
 * something that is not "make this change". "Chat about it" chooses nothing and types nothing.
 */
export function answerApproves(answer: PlanDecisionAnswer): boolean {
  if (answer.chat) return false;
  if (answer.selected.some((id) => id !== APPROVE_OPTION_ID)) return false;
  return answer.selected.includes(APPROVE_OPTION_ID) || (answer.other?.trim() ?? "") !== "";
}

export type LessonReceipts =
  | { ok: true; lessons: LessonDraft[] }
  | { ok: false; error: string };

/**
 * Check each memory change a `committed` report's commits made against the human's answers on
 * `review`, and the committed file's `approval:` key against the review's id.
 *
 * - A lesson whose decision the human answered with anything but approval refuses the whole
 *   report, naming the path: nothing the report says is written.
 * - A lesson with no decision of its id (a retro that loaded the skill before slug ids) is held at
 *   `approved` with `no decision for this lesson`.
 * - An added or updated file whose `approval:` key is missing, or names another review, is held at
 *   `approved` with `missing approval key` or `approval key names another review`.
 * - Otherwise the lesson is `committed`. A removed file has no key to check.
 *
 * `carrierEpisodeId` is the reporting task's work episode when the report was filed: its pull
 * request in the lesson's repository is the one that carries the commit.
 */
export function checkLessonReceipts(
  review: Pick<ReviewItem, "id" | "decisions" | "selections">,
  changes: readonly MemoryChange[],
  carrierEpisodeId: string | null,
): LessonReceipts {
  const decided = new Set((review.decisions ?? []).map((decision) => decision.id));
  const answers = new Map((review.selections ?? []).map((answer) => [answer.decisionId, answer]));
  const lessons: LessonDraft[] = [];
  for (const change of changes) {
    const decisionId = lessonDecisionId(change.path);
    const answer = answers.get(decisionId);
    let problem: string | null = null;
    if (decided.has(decisionId) || answer) {
      if (!answer || !answerApproves(answer)) {
        return {
          ok: false,
          error: `${change.path}: the human did not approve this change in review ${review.id} (${describe(answer)}), so the report is refused`,
        };
      }
    } else {
      problem = LESSON_NO_DECISION;
    }
    if (change.change !== "removed") {
      if (change.approval === null) problem = withProblem(problem, LESSON_MISSING_APPROVAL_KEY);
      else if (change.approval !== review.id) problem = withProblem(problem, LESSON_FOREIGN_APPROVAL_KEY);
    }
    lessons.push({
      repoRoot: change.repoRoot,
      path: change.path,
      change: change.change,
      contentSha256: change.contentSha256,
      commit: change.commit,
      approval: change.approval,
      state: problem === null ? "committed" : "approved",
      receiptProblem: problem,
      carrierEpisodeId,
    });
  }
  return { ok: true, lessons };
}

function describe(answer: PlanDecisionAnswer | undefined): string {
  if (!answer) return "its decision has no answer";
  if (answer.chat) return "it was moved to the conversation";
  if (answer.selected.length === 0) return "nothing was chosen";
  return `chose ${answer.selected.map((id) => `"${id}"`).join(", ")}`;
}
