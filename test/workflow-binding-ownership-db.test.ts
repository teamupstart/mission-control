import assert from "node:assert/strict";
import { after, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

process.env.MISSION_HOME = tempDir("mission-binding-upgrade-");
const { closeDb, openDb, CURRENT_DATABASE_SCHEMA_VERSION } = await import("../src/server/db.ts");
after(closeDb);

test("schema 186 recovers original launch ownership across slot reuse without relabelling past events", () => {
  const db = openDb();
  db.exec(`
    DROP INDEX idx_workflow_binding_owner_task;
    ALTER TABLE workflow_bindings DROP COLUMN owner_task_id;
    ALTER TABLE workflow_bindings DROP COLUMN owner_work_unit_id;
    ALTER TABLE workflow_bindings DROP COLUMN last_session_id;
    ALTER TABLE workflow_events DROP COLUMN owner_session_id;
    ALTER TABLE workflow_events DROP COLUMN owner_session_name;
    ALTER TABLE workflow_runs DROP COLUMN attachment_start_round;
    ALTER TABLE workflow_runs DROP COLUMN review_start_round;
    ALTER TABLE workflow_submissions DROP COLUMN owner_note_key;
    ALTER TABLE workflow_evidence_staging DROP COLUMN retained_submission_id;
    INSERT INTO sdk_sessions(id,agent,agent_session_id,cwd,task_id,status,created_at,updated_at)
      VALUES ('first','codex','first-note','/repo','original','exited',1,2),
             ('second','codex','next-note','/repo','unrelated','running',3,4),
             ('sdk:early','codex',NULL,'/repo','early-task','exited',1,4),
             ('sdk:later','codex','eventual-note','/repo','later-task','exited',1,4),
             ('ambiguous','codex',NULL,'/repo','one','exited',1,4),
             ('third','codex','ambiguous','/repo','two','exited',1,4);
    INSERT INTO session_launch_work_units VALUES ('first-note','original-unit',1), ('next-note','other-unit',3);
    INSERT INTO workflow_bindings(id,workflow_version_id,note_key,session_id,session_cwd,trigger_mode,delivery_mode,state,max_repair_rounds,created_at,updated_at)
      VALUES ('lost','v','first-note',NULL,'/repo','manual','preview','orphaned',5,1,2),
             ('early','v','sdk:early',NULL,'/repo','manual','preview','orphaned',5,1,2),
             ('later','v','sdk:later',NULL,'/repo','manual','preview','orphaned',5,1,2),
             ('collision','v','ambiguous',NULL,'/repo','manual','preview','orphaned',5,1,2),
             ('unknown','v','unknown-note',NULL,'/repo','manual','preview','orphaned',5,1,2),
             ('moved','v','next-note','second','/repo','manual','preview','active',5,1,4);
    INSERT INTO workflow_runs(id,binding_id,workflow_version_id,status,current_phase,max_repair_rounds,trigger_source,trigger_key,started_at,updated_at)
      VALUES ('run','moved','v','waiting_for_session','reattached_resubmit_required',5,'manual','first-round',1,4);
    INSERT INTO workflow_events(run_id,ts,event_kind,payload_json)
      VALUES ('run',4,'binding_reattached','{"priorNoteKey":"first-note","noteKey":"next-note","sessionId":"second"}');
    PRAGMA user_version=186;
  `);
  closeDb();
  const upgraded = openDb();
  assert.equal(upgraded.prepare("PRAGMA user_version").get()?.user_version, CURRENT_DATABASE_SCHEMA_VERSION);
  assert.deepEqual(upgraded.prepare(`SELECT id,owner_task_id,owner_work_unit_id,last_session_id
    FROM workflow_bindings ORDER BY id`).all().map(row => Object.values(row)), [
    ["collision", null, null, null],
    ["early", "early-task", null, "sdk:early"],
    ["later", "later-task", null, "sdk:later"],
    ["lost", "original", "original-unit", "first"],
    ["moved", "original", "original-unit", null],
    ["unknown", null, null, null],
  ]);
  assert.equal(upgraded.prepare("SELECT owner_session_id FROM workflow_events WHERE run_id='run'").get()?.owner_session_id, null);
  assert.equal(upgraded.prepare("SELECT attachment_start_round FROM workflow_runs WHERE id='run'").get()?.attachment_start_round, 1);
  closeDb();
  assert.equal(openDb().prepare("SELECT owner_task_id FROM workflow_bindings WHERE id='moved'").get()?.owner_task_id, "original");
});
