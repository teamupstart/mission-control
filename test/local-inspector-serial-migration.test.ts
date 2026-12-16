// Upgrade a pre-ledger store without rewriting its existing Inspector attempt.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { upgradeDatabaseToCurrentSchema, CURRENT_DATABASE_SCHEMA_VERSION } from "../src/server/db.ts";

for (const old of [null, 149, 152, 153, 154]) test("serial Inspector ledger opens twice on " + (old ? "schema " + old : "a fresh database"), () => {
  const db = new DatabaseSync(":memory:");
  try {
    if (old) {
      db.exec(`PRAGMA user_version=${old};
        CREATE TABLE workflow_llm_calls (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, submission_id TEXT NOT NULL,
          node_attempt_id TEXT, purpose TEXT NOT NULL, runner_id TEXT NOT NULL, model_id TEXT NOT NULL, effort TEXT,
          attempt INTEGER NOT NULL, state TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER, duration_ms INTEGER,
          input_bytes INTEGER NOT NULL DEFAULT 0, output_bytes INTEGER NOT NULL DEFAULT 0, cost_usd REAL, error_code TEXT);
        INSERT INTO workflow_llm_calls (id,run_id,submission_id,purpose,runner_id,model_id,attempt,state,started_at,cost_usd)
          VALUES ('legacy','run','submission','inspector_review','codex','fixture',1,'succeeded',10,1.25);`);
    }
    for (let i = 0; i < 2; i++) {
      upgradeDatabaseToCurrentSchema(db);
      assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, CURRENT_DATABASE_SCHEMA_VERSION);
      assert.equal(db.prepare("SELECT count(*) AS n FROM workflow_inspector_operations").get()?.n, 0);
      assert.equal(db.prepare("SELECT name FROM pragma_table_info('workflow_inspector_operations') WHERE name='next_wake'").get(), undefined);
      assert.equal(db.prepare("SELECT count(*) AS n FROM workflow_inspector_units").get()?.n, 0);
      for (const name of ["workflow_inspector_recovery", "workflow_inspector_retries"])
        assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name=?").get(name)?.name, name);
      const retries = db.prepare("SELECT sql FROM sqlite_master WHERE name='workflow_inspector_retries'").get();
      assert.match(String(retries?.sql), /REFERENCES workflow_llm_calls\(id\) DEFERRABLE INITIALLY DEFERRED/);
      assert.equal(db.prepare("SELECT on_delete FROM pragma_foreign_key_list('workflow_inspector_retries') WHERE \"from\"='attempt_id'").get()?.on_delete, "CASCADE");
      if (old) assert.equal(db.prepare("SELECT cost_usd FROM workflow_llm_calls WHERE id='legacy'").get()?.cost_usd, 1.25);
      assert.equal(db.prepare("SELECT count(*) AS n FROM pragma_index_list('workflow_repository_workloads') WHERE name='idx_repository_current_workload' AND \"unique\"=1 AND partial=1").get()?.n, 1);
    }
  } finally { db.close(); }
});
