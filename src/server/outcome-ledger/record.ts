import { randomUUID } from "node:crypto";
import { OUTCOME_LEDGER_FLAG_ID } from "@shared/outcome-ledger.ts";
import type { Task } from "@shared/types.ts";
import { openDb, retroFollowupForTask } from "../db.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { RETRO_NO_CHANGE_OUTCOME } from "../retro-tool.ts";
import { classifyCompletion, NO_CHANGE_SETTLEMENT } from "./classify.ts";
import { gatherCompletionEvidence } from "./evidence.ts";
import { lessonPrUrlOf, queueLessonPublication } from "./publish.ts";
import {
  episodeKeyOf,
  insertReportLessons,
  insertTaskOutcome,
  markRetroReportAttached,
  newestTaskOutcomeRow,
  retireWaitingRetroReports,
  retroReportForOutcome,
  settleTaskOutcome,
  waitingRetroReportForCompletion,
} from "./store.ts";

/**
 * The one ledger write for a task completion, called by BOTH writers of `done` inside the
 * transaction that writes it: `TaskManager.finishCompletion` through its completion join, and
 * `endManagedEpisodeInTransaction` right after its task write.
 *
 * `task` is the row as it is being written (`done`, with its `completedAt`); `previous` is the
 * row it replaces. Only a TRANSITION to `done` is a completion: a task that was already done and
 * is written done again (a second Mark done, the managed end route re-stamping a done task) adds
 * nothing, and the `(task_id, completed_at)` key makes a second call for the same completion a
 * no-op as well.
 *
 * Two retro rules ride the same write, so both writers of `done` get them:
 *
 * - A retro report filed while the task ran settles the new row and has its lesson rows written
 *   under it, from the fields it computed when it was filed: no git read here. It is the report
 *   filed under this completion's episode, else the task's newest waiting report, for an episode
 *   that rolled over after the report (`waitingRetroReportForCompletion`). The report is then
 *   attached and never waits again.
 * - A post-merge retro follow-up gets no row of its own. When it completes with no approved
 *   change (`RETRO_NO_CHANGE_OUTCOME`) and its source row is still `retro-pending` with no
 *   report, the source row settles as `no-lesson`/`no-change`.
 *
 * It runs in its own SAVEPOINT, and that is the rule that lets it sit inside a completion: any
 * failure is rolled back to the savepoint, logged, and swallowed, so the ledger can never block
 * or roll back the completion it describes. Off while the `outcome-ledger` flag is off.
 *
 * It returns nothing and leaves its caller no work for after the commit: the ledger emits no
 * server event. Its one post-commit step belongs to the ledger itself, so no caller of either
 * writer of `done` has to remember to run it: lessons it attached are queued for publication
 * (`queueLessonPublication`), which runs after the completion's transaction has committed and
 * publishes those whose carrying pull request has already merged. That is the in-session case,
 * where the merge that completes the task is stamped just before this write attaches the report.
 */
export function recordCompletionOutcome(task: Task, previous: Task | null): void {
  if (!featureEnabled(OUTCOME_LEDGER_FLAG_ID)) return;
  if (task.status !== "done" || task.completedAt === null) return;
  if (previous?.status === "done") return;
  const d = openDb();
  try {
    d.exec("SAVEPOINT outcome_ledger");
  } catch (err) {
    console.error("[outcome-ledger] could not open a savepoint for task", task.id, err);
    return;
  }
  let attached: string | null = null;
  try {
    const evidence = gatherCompletionEvidence(task);
    const waiting = waitingRetroReportForCompletion(task.id, episodeKeyOf(evidence.episodeId));
    const verdict = classifyCompletion({ ...evidence.classify, report: waiting?.result ?? null });
    const now = Date.now();
    if (verdict.record) {
      const id = randomUUID();
      const inserted = insertTaskOutcome({
        id,
        taskId: task.id,
        completedAt: task.completedAt,
        episodeId: evidence.episodeId,
        sessionId: evidence.sessionId,
        repoRoot: task.repoRoot,
        taskTitle: task.title,
        taskKind: task.kind,
        origin: evidence.origin,
        outcome: verdict.outcome,
        reason: verdict.reason,
        retroReasons: verdict.retroReasons,
        reviewId: waiting?.reviewId ?? null,
        retroTaskId: waiting && waiting.reporterTaskId !== task.id ? waiting.reporterTaskId : null,
        workPrUrl: evidence.workPr?.url ?? null,
        workMergedAt: evidence.workPr?.mergedAt ?? null,
        workMergeSha: evidence.workPr?.mergeSha ?? null,
        recordedAt: now,
      });
      if (inserted && waiting) {
        insertReportLessons(id, waiting, now, lessonPrUrlOf(waiting, task.repoRoot));
        markRetroReportAttached(waiting.id, id, now);
        // This completion ends the cycle the other open reports were filed in.
        retireWaitingRetroReports(task.id, waiting.id, now);
        if (waiting.lessons.length > 0) attached = id;
      }
    } else if (verdict.skip === "retro-followup" && task.outcome === RETRO_NO_CHANGE_OUTCOME) {
      settleSourceWithoutReport(task, now);
    }
    d.exec("RELEASE outcome_ledger");
    // Queued, not run: it reads git, and runs once the completion's transaction has committed.
    if (attached !== null) queueLessonPublication({ outcomeIds: [attached] });
  } catch (err) {
    try {
      d.exec("ROLLBACK TO outcome_ledger");
      d.exec("RELEASE outcome_ledger");
    } catch (rollbackErr) {
      console.error("[outcome-ledger] could not roll back the savepoint for task", task.id, rollbackErr);
    }
    console.error("[outcome-ledger] could not record the outcome of task", task.id, err);
  }
}

/** A no-change follow-up with no report settles its source row, if that row still waits on it. */
function settleSourceWithoutReport(followup: Task, at: number): void {
  const relation = retroFollowupForTask(followup.id);
  if (!relation) return;
  const row = newestTaskOutcomeRow(relation.sourceTaskId, episodeKeyOf(relation.sourceEpisodeId));
  if (!row || row.reason !== "retro-pending" || retroReportForOutcome(row.id)) return;
  settleTaskOutcome(row.id, { ...NO_CHANGE_SETTLEMENT, reviewId: null, retroTaskId: followup.id, at });
}
