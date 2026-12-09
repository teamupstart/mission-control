import { randomUUID } from "node:crypto";
import { OUTCOME_LEDGER_FLAG_ID } from "@shared/outcome-ledger.ts";
import type { Task } from "@shared/types.ts";
import { openDb } from "../db.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { classifyCompletion } from "./classify.ts";
import { gatherCompletionEvidence } from "./evidence.ts";
import { insertTaskOutcome } from "./store.ts";

/**
 * What a completion write leaves for after its transaction commits. Empty in this phase: the
 * ledger emits no server event. Later phases fill it (the receipt's publication work), and both
 * writers of `done` already run it once their transaction has committed.
 */
export interface CompletionOutcomeStep {
  afterCommit(): void;
}

const NOTHING_AFTER_COMMIT: CompletionOutcomeStep = { afterCommit: () => {} };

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
 * It runs in its own SAVEPOINT, and that is the rule that lets it sit inside a completion: any
 * failure is rolled back to the savepoint, logged, and swallowed, so the ledger can never block
 * or roll back the completion it describes. Off while the `outcome-ledger` flag is off.
 */
export function recordCompletionOutcome(task: Task, previous: Task | null): CompletionOutcomeStep {
  if (!featureEnabled(OUTCOME_LEDGER_FLAG_ID)) return NOTHING_AFTER_COMMIT;
  if (task.status !== "done" || task.completedAt === null) return NOTHING_AFTER_COMMIT;
  if (previous?.status === "done") return NOTHING_AFTER_COMMIT;
  const d = openDb();
  try {
    d.exec("SAVEPOINT outcome_ledger");
  } catch (err) {
    console.error("[outcome-ledger] could not open a savepoint for task", task.id, err);
    return NOTHING_AFTER_COMMIT;
  }
  try {
    const evidence = gatherCompletionEvidence(task);
    const verdict = classifyCompletion(evidence.classify);
    if (verdict.record) {
      insertTaskOutcome({
        id: randomUUID(),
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
        reviewId: null,
        retroTaskId: null,
        workPrUrl: evidence.workPr?.url ?? null,
        workMergedAt: evidence.workPr?.mergedAt ?? null,
        workMergeSha: evidence.workPr?.mergeSha ?? null,
        recordedAt: Date.now(),
      });
    }
    d.exec("RELEASE outcome_ledger");
  } catch (err) {
    try {
      d.exec("ROLLBACK TO outcome_ledger");
      d.exec("RELEASE outcome_ledger");
    } catch (rollbackErr) {
      console.error("[outcome-ledger] could not roll back the savepoint for task", task.id, rollbackErr);
    }
    console.error("[outcome-ledger] could not record the outcome of task", task.id, err);
  }
  return NOTHING_AFTER_COMMIT;
}
