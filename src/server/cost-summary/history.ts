import type { DatabaseSync } from "node:sqlite";
import type { LlmSpendRole } from "@shared/llm-spend.ts";
import { isAskedModel } from "@shared/model.ts";
import { sessionHasNoAutomationTwin } from "../fleet-session-attribution.ts";
import { costDaySql } from "./schema.ts";
import { costPrKey } from "./copies.ts";
import { costState, historyDone } from "./state.ts";
import { prepared } from "./statements.ts";

// Filling in charges recorded before the summary existed.
//
// Each step does one small batch inside the refresher's transaction and saves its cursor in the
// same one, so a restart resumes and a repeat finds nothing to do. Every step writes ordinary
// rows, and the triggers mark what they change, so no step touches the summary itself.

const LEDGER_BATCH = 200;
/** Ledger rows to look through for runs to share. Bounded by rows, since most are not such runs. */
const SHARE_BATCH = 100;

/** A Foreman check reads the sessions that have just worked. Backlog picks belong to none. */
const FOREMAN_WINDOW_MS = 5 * 60_000;
const FOREMAN_ROLES: readonly LlmSpendRole[] = [
  "foreman:triage", "foreman:review", "foreman:verify", "foreman:ship-recovery", "foreman:intent-draft",
];
const INSPECTOR_ROLES: readonly LlmSpendRole[] = ["inspector:review", "inspector:reply"];
const SHARED_ROLES = [...FOREMAN_ROLES, ...INSPECTOR_ROLES].map((role) => `'${role}'`).join(", ");

/** Do the next batch. False when there is none left. */
export function historyStep(db: DatabaseSync): boolean {
  const state = costState(db);
  if (historyDone(state)) return false;
  if (!state.copiesMarked) {
    db.exec(`INSERT INTO cost_dirty (kind, day, key) SELECT 'task', '', id FROM tasks WHERE true ON CONFLICT DO NOTHING;
      INSERT INTO cost_dirty (kind, day, key) SELECT 'pr', '', key FROM inspector_prs WHERE true ON CONFLICT DO NOTHING;
      UPDATE cost_state SET copies_marked = 1`);
  } else if (state.ledgerCursor < state.historyThrough) {
    fillLedger(db, state.ledgerCursor, state.historyThrough);
  } else {
    shareRuns(db, state.sharesCursor, state.historyThrough);
  }
  return true;
}

interface PastCharge {
  id: number;
  model: string;
  conversation: string | null;
  sessionId: string | null;
}

/** The last model and effort a session, or a task, was set to. */
interface Setting {
  model: string | null;
  effort: string;
}

/**
 * Give each past charge its day, and the last effort its session or task is known to have used.
 * That effort may have changed since, so it is marked estimated, and it is used only when the
 * charge is for the model it was set on.
 */
function fillLedger(db: DatabaseSync, after: number, through: number): void {
  const rows = prepared(db, `SELECT id, model_id AS model, session_id AS sessionId,
      CASE WHEN spend_kind = 'session' AND effort IS NULL THEN note_key END AS conversation
    FROM usage_ledger WHERE id > ? AND id <= ? ORDER BY id LIMIT ${LEDGER_BATCH}`)
    .all(after, through) as unknown as PastCharge[];
  const fill = prepared(db, `UPDATE usage_ledger SET cost_day = COALESCE(cost_day, ${costDaySql("ts")}),
    effort = COALESCE(effort, ?1), effort_source = CASE WHEN effort IS NULL AND ?1 IS NOT NULL THEN 'estimated' ELSE effort_source END
    WHERE id = ?2`);
  // Neither table is indexed by conversation, and a batch is usually about a few of them.
  const known = new Map<string, Setting[]>();
  for (const row of rows) {
    let settings: Setting[] = [];
    if (row.conversation !== null) {
      const key = JSON.stringify([row.conversation, row.sessionId]);
      settings = known.get(key) ?? lastSettings(db, row.conversation, row.sessionId);
      known.set(key, settings);
    }
    fill.run(settings.find((setting) => isAskedModel(row.model, setting.model))?.effort ?? null, row.id);
  }
  const reached = rows.length < LEDGER_BATCH ? through : rows.at(-1)!.id;
  prepared(db, "UPDATE cost_state SET ledger_cursor = ? WHERE id = 1").run(reached);
}

/** The session's own setting first, then the setting of the last task it was bound to. */
function lastSettings(db: DatabaseSync, conversation: string, sessionId: string | null): Setting[] {
  const session = prepared(db, `SELECT model, effort FROM sdk_sessions WHERE id = ?1 OR agent_session_id = ?2
    ORDER BY id = ?1 DESC, updated_at DESC LIMIT 1`).get(sessionId, conversation);
  const task = prepared(db, `SELECT t.model, t.effort FROM (
      SELECT task_id, bound_at FROM task_work_episode_bindings WHERE agent_session_id = ?1
      UNION ALL SELECT task_id, bound_at FROM historical_task_work_episode_bindings WHERE agent_session_id = ?1
    ) b JOIN tasks t ON t.id = b.task_id ORDER BY b.bound_at DESC LIMIT 1`).get(conversation);
  return [session, task].filter((row) => row?.effort) as unknown as Setting[];
}

/**
 * Split each past Inspector and Foreman run evenly across what it can have been for: the pull
 * requests open at that moment, or the sessions charged just before it. A run with no candidate
 * gets no shares and stays unlinked.
 */
function shareRuns(db: DatabaseSync, after: number, through: number): void {
  const reached = Math.min(after + SHARE_BATCH, through);
  const rows = prepared(db, `SELECT note_key AS role, window_end_ns AS runId, ts FROM usage_ledger NOT INDEXED
    WHERE id > ? AND id <= ? AND spend_kind = 'automation' AND note_key IN (${SHARED_ROLES})
      AND NOT EXISTS (SELECT 1 FROM spend_context c WHERE c.role = note_key AND c.run_id = window_end_ns)
      AND NOT EXISTS (SELECT 1 FROM spend_shares s WHERE s.role = note_key AND s.run_id = window_end_ns)
    ORDER BY id`)
    .all(after, reached) as unknown as { role: LlmSpendRole; runId: string; ts: number }[];
  const share = prepared(db, `INSERT INTO spend_shares (role, run_id, kind, key, share) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT DO NOTHING`);
  const shared = new Set<string>();
  for (const row of rows) {
    // A run that used two models has two rows, and is still one run.
    const run = JSON.stringify([row.role, row.runId]);
    if (shared.has(run)) continue;
    shared.add(run);
    const [kind, keys] = INSPECTOR_ROLES.includes(row.role)
      ? ["pr", activePrs(db, row.ts)] as const : ["conversation", busyConversations(db, row.ts)] as const;
    for (const key of keys) share.run(row.role, row.runId, kind, key, 1 / keys.length);
  }
  prepared(db, "UPDATE cost_state SET shares_cursor = ? WHERE id = 1").run(reached);
}

/** Pull requests the Inspector was following: adopted, and not yet merged or closed. */
function activePrs(db: DatabaseSync, at: number): string[] {
  const urls = prepared(db, `SELECT url FROM inspector_prs WHERE adopted_at <= ?1 AND observed_at IS NOT NULL
    AND (COALESCE(merged_at, CASE WHEN state = 'open' AND COALESCE(observed_state, 'OPEN') = 'OPEN' THEN NULL ELSE observed_at END, ?1) >= ?1)`)
    .all(at) as unknown as { url: string }[];
  return [...new Set(urls.map(({ url }) => costPrKey(url)).filter((key) => key !== null))];
}

function busyConversations(db: DatabaseSync, at: number): string[] {
  return prepared(db, `SELECT DISTINCT l.note_key AS key FROM usage_ledger l INDEXED BY idx_ledger_ts
    WHERE l.ts BETWEEN ?1 - ${FOREMAN_WINDOW_MS} AND ?1 AND l.spend_kind = 'session'
      AND ${sessionHasNoAutomationTwin("l.note_key")}`)
    .all(at).map((row) => String(row.key));
}
