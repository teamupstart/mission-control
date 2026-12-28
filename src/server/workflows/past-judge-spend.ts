import { setTimeout as sleep } from "node:timers/promises";
import type { DatabaseSync } from "node:sqlite";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import type { LlmSpendRole } from "@shared/llm-spend.ts";
import { getAppConfig, inTransaction, insertSpendContext, openDb, setAppConfig } from "../db.ts";
import type { WorkflowStore } from "./store.ts";

// Judge runs recorded before a charge said what it was for.
//
// The ledger kept only "a judge ran, at this time, on this provider". The workflow history
// still knows which judge that was, but only until workflow retention deletes it, so this runs
// at startup rather than waiting for something to read the answer.
//
// The two records meet in time: a runner reports its spend, then the engine closes the call,
// a few milliseconds later. On one real history of 6,412 judge runs, 99.8% had exactly one
// call finishing within the window below, and both a wider window and one that looks backwards
// matched fewer.

const JUDGE_ROLE: LlmSpendRole = "workflow:persona";
/** How long after the charge its call can close. The measured 99.9th percentile is 49 ms. */
const CLOSE_WINDOW_MS = 50;
const BATCH_RUNS = 100;

interface PastRun {
  runId: string;
  ts: number;
  runner: string;
  models: string[];
}

interface PastCall {
  id: string;
  runId: string;
  attemptId: string;
  runner: string;
  model: string;
  finishedAt: number;
  round: number;
  judgeKey: string | null;
  judgeName: string | null;
  verdict: string | null;
}

/**
 * Pair each past judge run with the one workflow call it can have been, and record the judge,
 * workflow, round and verdict as `matched`. A run with no candidate, or with several that the
 * model cannot separate, is left without a judge rather than given a guess.
 *
 * Works in small transactions and yields between them. The cursor commits with each batch, so
 * a restart resumes and a repeated pass finds nothing left to look at.
 */
export async function matchPastJudgeSpend(store: WorkflowStore): Promise<{ matched: number; unmatched: number }> {
  const db = openDb();
  const total = { matched: 0, unmatched: 0 };
  while (db.isOpen) {
    const batch = inTransaction(() => matchBatch(db, store));
    if (!batch) break;
    total.matched += batch.matched;
    total.unmatched += batch.unmatched;
    await sleep(0);
  }
  return total;
}

function matchBatch(db: DatabaseSync, store: WorkflowStore): { matched: number; unmatched: number } | null {
  const entry = APP_CONFIG_ENTRIES.pastJudgeSpendCursor;
  const saved = entry.schema.safeParse(getAppConfig(entry, db));
  const cursor = saved.success ? saved.data : { ts: 0, runId: "" };
  const runs = unlinkedRuns(db, "(ts, window_end_ns) > (?, ?)", [cursor.ts, cursor.runId], BATCH_RUNS);
  const last = runs.at(-1);
  if (!last) return null;

  // A run just outside the batch can be the better owner of a call just inside it.
  const from = runs[0]!.ts - CLOSE_WINDOW_MS;
  const to = last.ts + CLOSE_WINDOW_MS;
  const neighbours = unlinkedRuns(db, "ts BETWEEN ? AND ?", [from, to]);
  const calls = unclaimedCalls(db, from, to + CLOSE_WINDOW_MS);
  const soleRuns = new Map<string, string[]>();
  const soleCall = new Map<string, PastCall>();
  for (const run of neighbours) {
    const call = onlyCandidate(run, calls);
    if (!call) continue;
    soleCall.set(run.runId, call);
    soleRuns.set(call.id, [...(soleRuns.get(call.id) ?? []), run.runId]);
  }

  let matched = 0;
  for (const run of runs) {
    const call = soleCall.get(run.runId);
    // Two charges cannot both be one call, and nothing here says which of them is.
    if (!call || soleRuns.get(call.id)!.length > 1) continue;
    const owner = store.getRun(call.runId);
    if (!owner) continue;
    // Not the task or pull request: those are read from the session as it is now, and a past
    // run may have belonged to an earlier one. The conversation is the link that lasts.
    const { workflowId, workflowName, workflowRunId, round, conversationKey } = store.spendLinks(owner, call.round);
    if (insertSpendContext({
      role: JUDGE_ROLE, runId: run.runId, link: "matched",
      workflowId, workflowName, workflowRunId, round, conversationKey,
      attemptId: call.attemptId, callId: call.id,
      judgeKey: call.judgeKey ?? undefined, judgeName: call.judgeName ?? undefined,
      verdict: call.verdict,
    })) matched++;
  }
  setAppConfig(entry, { ts: last.ts, runId: last.runId }, db);
  return { matched, unmatched: runs.length - matched };
}

function onlyCandidate(run: PastRun, calls: readonly PastCall[]): PastCall | null {
  const fits = calls.filter((call) => call.runner === run.runner
    && call.finishedAt >= run.ts && call.finishedAt <= run.ts + CLOSE_WINDOW_MS);
  const candidates = fits.length > 1 ? fits.filter((call) => run.models.includes(call.model)) : fits;
  return candidates.length === 1 ? candidates[0]! : null;
}

function unlinkedRuns(db: DatabaseSync, where: string, params: Array<string | number>, limit = -1): PastRun[] {
  const rows = db.prepare(`SELECT window_end_ns AS runId, ts, agent AS runner, json_group_array(model_id) AS models
      FROM usage_ledger INDEXED BY idx_ledger_key
     WHERE note_key = ? AND ${where}
       AND NOT EXISTS (SELECT 1 FROM spend_context c WHERE c.role = note_key AND c.run_id = window_end_ns)
     GROUP BY ts, window_end_ns ORDER BY ts, window_end_ns LIMIT ?`)
    .all(JUDGE_ROLE, ...params, limit) as unknown as Array<Omit<PastRun, "models"> & { models: string }>;
  return rows.map((row) => ({ ...row, models: JSON.parse(row.models) as string[] }));
}

function unclaimedCalls(db: DatabaseSync, from: number, to: number): PastCall[] {
  return db.prepare(`SELECT c.id, c.run_id AS runId, c.node_attempt_id AS attemptId,
        c.runner_id AS runner, c.model_id AS model, c.finished_at AS finishedAt, s.round,
        json_extract(a.persona_snapshot_json, '$.sourcePersonaId') AS judgeKey,
        json_extract(a.persona_snapshot_json, '$.name') AS judgeName,
        -- Only the accepted call of a finished review gave a verdict, and that is its last:
        -- a call succeeds when it answers, even if its answer was then turned down. A judge
        -- skipped at its repair limit is routed as a pass and keeps what it really said beside it.
        CASE WHEN c.state = 'succeeded' AND a.state = 'completed' AND NOT EXISTS (
            SELECT 1 FROM workflow_llm_calls later WHERE later.submission_id = c.submission_id
              AND later.purpose = c.purpose AND later.node_attempt_id = c.node_attempt_id
              AND later.attempt > c.attempt)
          THEN COALESCE(json_extract(a.output_json, '$.originalVerdict.verdict'),
            json_extract(a.verdict_json, '$.verdict')) END AS verdict
      FROM workflow_llm_calls c
      JOIN workflow_node_attempts a ON a.id = c.node_attempt_id
      JOIN workflow_submissions s ON s.id = c.submission_id
     WHERE c.purpose = 'persona_review' AND c.finished_at BETWEEN ? AND ?
       AND NOT EXISTS (SELECT 1 FROM spend_context linked WHERE linked.call_id = c.id)`)
    .all(from, to) as unknown as PastCall[];
}
