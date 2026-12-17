import { randomUUID } from "node:crypto";
import type { RetroReportResult } from "@shared/outcome-ledger.ts";
import { isHomeApprovedReview, isHumanResolvedReview } from "@shared/review-item.ts";
import { taskRepoRefs } from "@shared/task-repos.ts";
import type { Task } from "@shared/types.ts";
import { isTourDemoTask } from "../achievements/exclusions.ts";
import { getTask, inTransaction, loadReview, retroFollowupForTask, taskWorkEpisodeForTask } from "../db.ts";
import { withinRoot } from "../util/repo-doc.ts";
import { REPORT_SETTLEMENT } from "./classify.ts";
import { readMemoryCommits, type MemoryCheckout } from "./git.ts";
import { lessonPrUrlOf, queueLessonPublication } from "./publish.ts";
import { checkLessonReceipts } from "./receipt.ts";
import {
  episodeKeyOf,
  insertReportLessons,
  insertRetroReport,
  newestTaskOutcomeRow,
  retroReportForOutcome,
  settleTaskOutcome,
  taskOutcomeRowForCompletion,
  unattachedRetroReport,
  type LessonDraft,
  type OutcomeRowHead,
  type ReportCommit,
  type RetroReport,
} from "./store.ts";

// The one place a retro report is checked: `POST /mcp/retros/outcome` (the `report_retro_outcome`
// MCP tool) calls it after attributing the caller's session. The agent names only a result, its
// review and, for a commit, the shas. The daemon decides which completion the report belongs to,
// checks the review, reads what the commits changed itself, and checks each lesson's receipt: the
// human's answer for it, and the `approval:` key in the committed file (`receipt.ts`). See
// `docs/outcome-ledger.md#retro-reports` and `docs/outcome-ledger.md#the-receipt`.

export interface RetroReportClaims {
  /** The attributed calling session (`Registry.findSessionByEnv`). */
  sessionId: string;
  cwd: string | null;
  /** The calling session's task (`Registry.taskForSession`). */
  task: Task;
  result: RetroReportResult;
  reviewId: string | null;
  commits: readonly string[];
}

export type RetroReportOutcome =
  | {
      ok: true;
      /** An identical report was already stored; nothing changed. */
      replayed: boolean;
      /** The id of the outcome row the report settled, or null while it waits for completion. */
      outcomeId: string | null;
      /** The task whose row the report settles: the source task, for a post-merge follow-up. */
      targetTaskId: string;
      lessons: number;
    }
  | { ok: false; status: 404 | 409; error: string };

interface Target {
  task: Task;
  /** A post-merge follow-up's source episode; the row must be that episode's, exactly. */
  episodeKey: string | null;
  followup: boolean;
}

/** Where a report goes right now: onto a completed row, or waiting for the next completion. */
type Placement =
  | { kind: "attach"; row: OutcomeRowHead }
  | { kind: "wait"; episodeKey: string }
  | { kind: "replay"; report: RetroReport }
  | { kind: "refuse"; error: string };

export async function reportRetroOutcome(claims: RetroReportClaims): Promise<RetroReportOutcome> {
  const reporter = claims.task;
  const target = targetOf(reporter);
  if (!target.ok) return target;
  const excluded = exclusionOf(target.task);
  if (excluded) return { ok: false, status: 409, error: excluded };

  const reviewProblem = checkReview(claims);
  if (reviewProblem) return { ok: false, status: 409, error: reviewProblem };

  // Answer a replay, or refuse a conflict, before any git read: a replay must not depend on a
  // checkout that may since have been cleaned up.
  const early = placementFor(target, (report) => sameClaims(report, claims));
  if (early.kind === "replay") return replayed(early.report, target);
  if (early.kind === "refuse") return { ok: false, status: 409, error: early.error };

  let commits: ReportCommit[] = [];
  let lessons: LessonDraft[] = [];
  if (claims.result === "committed") {
    const read = await readMemoryCommits(checkoutsOf(reporter, claims.cwd), claims.commits);
    if (!read.ok) return { ok: false, status: 409, error: read.error };
    // `checkReview` has already loaded and accepted this review.
    const review = loadReview(claims.reviewId!)!;
    // The reporting task's episode now is the one whose pull request carries these commits.
    const receipts = checkLessonReceipts(review, read.lessons, taskWorkEpisodeForTask(reporter.id)?.episodeId ?? null);
    if (!receipts.ok) return { ok: false, status: 409, error: receipts.error };
    commits = read.commits;
    lessons = receipts.lessons;
  }

  const outcome = inTransaction((): RetroReportOutcome => {
    // Read again under the write lock: the task may have completed, or another report landed,
    // while git ran. Completion takes the same lock, so neither can move until this commits.
    const current = { ...target, task: getTask(target.task.id) ?? target.task };
    const placement = placementFor(current, (report) => sameResolved(report, claims, commits));
    if (placement.kind === "replay") return replayed(placement.report, current);
    if (placement.kind === "refuse") return { ok: false, status: 409, error: placement.error };

    const now = Date.now();
    const rowId = placement.kind === "attach" ? placement.row.id : null;
    const report: RetroReport = {
      id: randomUUID(),
      taskId: current.task.id,
      episodeKey: placement.kind === "attach" ? episodeKeyOf(placement.row.episodeId) : placement.episodeKey,
      sessionId: claims.sessionId,
      reporterTaskId: reporter.id,
      reviewId: claims.reviewId,
      result: claims.result,
      commits,
      lessons,
      // A report filed after completion is stored already attached; one filed before waits.
      outcomeId: rowId,
      reportedAt: now,
      attachedAt: rowId === null ? null : now,
      updatedAt: now,
    };
    insertRetroReport(report);
    if (rowId === null) {
      return { ok: true, replayed: false, outcomeId: null, targetTaskId: current.task.id, lessons: lessons.length };
    }
    if (!settleTaskOutcome(rowId, {
      ...REPORT_SETTLEMENT[claims.result],
      reviewId: claims.reviewId,
      retroTaskId: reporter.id === current.task.id ? null : reporter.id,
      at: now,
    })) {
      throw new Error(`outcome row ${rowId} could not be settled`);
    }
    insertReportLessons(rowId, report, now, lessonPrUrlOf(report, current.task.repoRoot));
    return { ok: true, replayed: false, outcomeId: rowId, targetTaskId: current.task.id, lessons: lessons.length };
  });
  // A report filed after its pull request merged (a follow-up's report, say) publishes now.
  if (outcome.ok && outcome.outcomeId !== null && !outcome.replayed && outcome.lessons > 0) {
    queueLessonPublication({ outcomeIds: [outcome.outcomeId] });
  }
  return outcome;
}

/**
 * Whose completion a report belongs to. A post-merge follow-up reports for its source task's
 * merged episode; any other task for itself (`placementFor` picks the completion).
 */
function targetOf(reporter: Task): ({ ok: true } & Target) | { ok: false; status: 404; error: string } {
  const relation = retroFollowupForTask(reporter.id);
  if (!relation) return { ok: true, task: reporter, episodeKey: null, followup: false };
  const source = getTask(relation.sourceTaskId);
  if (!source) return { ok: false, status: 404, error: "the source task of this retro follow-up no longer exists" };
  return { ok: true, task: source, episodeKey: episodeKeyOf(relation.sourceEpisodeId), followup: true };
}

/** The same exclusions as the completion write: neither ever has a row to settle. */
function exclusionOf(task: Task): string | null {
  if (task.kind === "resident") return "a resident's retro changes its standing instructions, not repository memory, so the ledger records no outcome for it";
  if (isTourDemoTask(task)) return "a tour's demo task has no outcome to report";
  return null;
}

/**
 * The review must be this session's own `request_plan_decisions` form, answered or dismissed
 * by the human (`isHumanResolvedReview`: Foreman's answers do not count), with a status that
 * matches the result. `nothing-to-propose` had no form.
 */
function checkReview(claims: RetroReportClaims): string | null {
  if (claims.result === "nothing-to-propose") return null;
  const id = claims.reviewId;
  if (id === null) return `${claims.result} requires the retro's review id`;
  const review = loadReview(id);
  if (!review || review.sessionId !== claims.sessionId) return `review ${id} is not a review this session filed`;
  if (review.kind !== "plan-decisions") return `review ${id} is not a request_plan_decisions form`;
  if (!isHumanResolvedReview(review) && !isHomeApprovedReview(review)) {
    return review.status === "pending" || review.status === "snoozed"
      ? `review ${id} has not been answered yet`
      : `review ${id} was not answered by a human`;
  }
  if (claims.result === "dismissed" && review.status !== "dismissed") return `review ${id} was answered, not dismissed`;
  if (claims.result !== "dismissed" && review.status !== "answered") return `review ${id} was ${review.status}, not answered`;
  return null;
}

/**
 * Which completion row the report settles, or whether it waits for one. Read from the database
 * each time it is called, so the call inside the write lock sees the state the report is stored
 * against.
 *
 * - A post-merge follow-up never waits. Its target is a completion that already happened, the
 *   source's merged episode, so it settles that episode's row. When that completion was not
 *   recorded (the ledger was off), the report is refused, even if the source task has since
 *   been reopened: a later completion of the source is a different completion.
 * - Any other task that is done settles the row of its current completion, matched on
 *   `(task, completedAt)`. An older row is never settled in its place, so a completion recorded
 *   while the ledger was off refuses the report.
 * - Any other task that is not done waits. It waits under the episode bound now, inside the
 *   lock, which is the episode the task's next completion records. If the episode rolls over
 *   after that, the completion still takes the report (`waitingRetroReportForCompletion`).
 */
function placementFor(target: Target, identical: (report: RetroReport) => boolean): Placement {
  if (!target.followup && target.task.status !== "done") {
    const episodeKey = episodeKeyOf(taskWorkEpisodeForTask(target.task.id)?.episodeId ?? null);
    const waiting = unattachedRetroReport(target.task.id, episodeKey);
    if (!waiting) return { kind: "wait", episodeKey };
    return identical(waiting)
      ? { kind: "replay", report: waiting }
      : { kind: "refuse", error: "this completion already has a different retro report waiting for it" };
  }
  const row = target.followup
    ? newestTaskOutcomeRow(target.task.id, target.episodeKey ?? "none")
    : target.task.completedAt === null ? null : taskOutcomeRowForCompletion(target.task.id, target.task.completedAt);
  if (!row) {
    return {
      kind: "refuse",
      error: target.followup
        ? "the source task's merged completion was not recorded (the outcome ledger was off), so there is no row for the report to settle"
        : "this task completed while the outcome ledger was off, so there is no recorded completion for the report to settle",
    };
  }
  const attached = retroReportForOutcome(row.id);
  if (attached) {
    return identical(attached)
      ? { kind: "replay", report: attached }
      : { kind: "refuse", error: "this completion already has a different retro report" };
  }
  if (row.reason !== "retro-pending" && row.reason !== "clean") {
    return { kind: "refuse", error: `this completion was already settled as ${row.reason}` };
  }
  return { kind: "attach", row };
}

function replayed(report: RetroReport, target: Target): RetroReportOutcome {
  return { ok: true, replayed: true, outcomeId: report.outcomeId, targetTaskId: target.task.id, lessons: report.lessons.length };
}

/** Before git: the claimed shas may be abbreviated, so each must prefix one stored sha, and cover them all. */
function sameClaims(report: RetroReport, claims: RetroReportClaims): boolean {
  if (report.result !== claims.result || report.reviewId !== claims.reviewId) return false;
  const claimed = claims.commits.map((sha) => sha.toLowerCase());
  const matched = new Set<string>();
  for (const sha of claimed) {
    const hit = report.commits.filter((commit) => commit.sha.startsWith(sha));
    if (hit.length === 0) return false;
    for (const commit of hit) matched.add(`${commit.repoRoot}\0${commit.sha}`);
  }
  return matched.size === report.commits.length;
}

/** After git: the same result, review and resolved commits. */
function sameResolved(report: RetroReport, claims: RetroReportClaims, commits: readonly ReportCommit[]): boolean {
  if (report.result !== claims.result || report.reviewId !== claims.reviewId) return false;
  const key = (commit: ReportCommit) => `${commit.repoRoot}\0${commit.sha}`;
  const stored = new Set(report.commits.map(key));
  return stored.size === commits.length && commits.every((commit) => stored.has(key(commit)));
}

/**
 * The reporting task's checkouts, the one the session stands in first: a lesson about an
 * attached repository is committed in that repository's worktree.
 */
function checkoutsOf(task: Task, cwd: string | null): MemoryCheckout[] {
  const checkouts = taskRepoRefs(task).map((ref) => ({ repoRoot: ref.repoRoot, path: ref.worktreePath ?? ref.repoRoot }));
  const here = cwd ? checkouts.findIndex((checkout) => withinRoot(checkout.path, cwd)) : -1;
  if (here > 0) checkouts.unshift(...checkouts.splice(here, 1));
  return checkouts;
}
