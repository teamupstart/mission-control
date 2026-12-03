import type { DatabaseSync } from "node:sqlite";
import { builtinWorkflowVersionId, NO_MISTAKES_REVIEW_WORKFLOW_SLUG } from "../../src/shared/builtin-workflow.ts";
import { freezeWorkflowRunIntent } from "../../src/server/workflows/intent-fingerprint.ts";

export const peerNotes = Array.from({ length: 24 }, (_, i) => "concurrent-twin-" + i);
export const peerTurns = 2048;
export const deliveryBacklog = 60_000;
export const retainedPrs = 90_000;
export const noteKey = "busy-history-session";
// Set MISSION_TEST_MULTI_GB_HISTORY=1 to exercise the incident-scale SQLite fixture.
export const multiGbHistory = process.env.MISSION_TEST_MULTI_GB_HISTORY === "1";
export const workflowCount = multiGbHistory ? 1312 : 32;
export const expiredUsageRows = multiGbHistory ? 100_000 : 1024;

export function seedHistory(db: DatabaseSync) {
  const intent = JSON.stringify(freezeWorkflowRunIntent({
    rawGoal: "Review", refinedGoal: null, sourceNoteKey: noteKey, frozenAt: 1,
    decisions: Array.from({ length: 100 }, (_, i) => ({
      decision: i + "d".repeat(9000), rationale: "r".repeat(9000), source: { kind: "review", id: String(i) },
    })),
  }));
  const version = builtinWorkflowVersionId(NO_MISTAKES_REVIEW_WORKFLOW_SLUG, 7);
  const created = Date.now();
  const insert = db.prepare(`INSERT INTO workflow_runs
      (id, binding_id, workflow_version_id, status, current_phase, max_repair_rounds, trigger_source,
       trigger_key, started_at, updated_at, intent_json)
      VALUES (?, 'binding',?,'completed','completed',5,'manual',?,?,?,?)`);
  // Checkpoint each batch so a multi-GB fixture does not require a second copy in the WAL.
  for (let first = 0; first < workflowCount; first += 32) {
    db.exec("BEGIN");
    try {
      for (let i = first; i < Math.min(first + 32, workflowCount); i++) insert.run(String(i), version, String(i), created, created, intent);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }
  db.exec("BEGIN");
  try {
    db.exec("UPDATE workflow_runs SET status='waiting_for_session', current_phase='persona_feedback' WHERE id IN ('0','1','2','3')");
    db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<50000)
      INSERT INTO telemetry_resources SELECT i, printf('%0512d', i), 1 FROM n`);
    db.prepare(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM n WHERE i<?)
      INSERT INTO telemetry_batches(id,profile,signal,destination_generation,policy_epoch,catalog_version,envelope_version,
        payload_json,digest,item_count,bytes,created_at,oldest_event_at)
      SELECT 'backlog-'||i,'user','metrics',1,1,1,1,'{}','digest',1,2,?-i,1 FROM n`).run(deliveryBacklog, Date.now());
    db.exec(`INSERT INTO telemetry_delivery(batch_id,profile,signal,state,next_attempt_at,updated_at)
      SELECT id,profile,signal,CASE CAST(substr(id,9) AS INTEGER)%3 WHEN 0 THEN 'pending' WHEN 1 THEN 'retry' ELSE 'leased' END,0,0
      FROM telemetry_batches WHERE id GLOB 'backlog-*'`);
    db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100000)
      INSERT INTO usage_ledger(note_key,window_end_ns,ts,input) SELECT ?, i, ? - i, 1 FROM n`).run(noteKey, Date.now());
    // Equal cohorts from today, yesterday and outside the seven-day window.
    db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?)
      INSERT INTO inspector_prs(key,url,owner,repo,number,source,state,adopted_at,updated_at)
      SELECT 'fixture/pr#'||i,'','fixture','pr',i,'hook','closed',
        ? - i - (CASE i%3 WHEN 0 THEN 0 WHEN 1 THEN 1 ELSE 8 END)*86400000,0 FROM n`).run(retainedPrs, Date.now());
    db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?)
      INSERT INTO usage_ledger(note_key,window_end_ns,ts,input,cost_usd)
      SELECT 'expired-session',i,i,1,0.10 FROM n`).run(expiredUsageRows);
    const peerHistory = db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?)
      INSERT INTO usage_ledger(note_key,window_end_ns,ts,input,cost_usd) SELECT ?, i, ?-i, 2, 0.5 FROM n`);
    for (const peer of peerNotes) peerHistory.run(peerTurns, peer, Date.now());
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// The health endpoint measures unpruned rows beyond the slowest checkpoint.
export function seedJournalBacklog(db: DatabaseSync, count: number) {
  db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?)
    INSERT INTO telemetry_journal(event_id,envelope_version,name,event_version,source_kind,source_id,
      source_revision,occurred_at,observed_at,resource_id,context_id,actor_json,refs_json,facts_json,
      profiles_json,epochs_json,bytes)
    SELECT 'lag-'||i,1,'observed',1,'fixture',i,1,1,1,'resource','context','{}','{}','{}','[]','{}',2 FROM n`).run(count);
}
