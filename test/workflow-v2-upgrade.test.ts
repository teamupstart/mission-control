import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import { tempDir } from "./temp-root.mjs";

// Schema 197: a database that already has V1 runs gets V2's tables, and both views list both engines.

const home = tempDir("mission-workflow-v2-upgrade-");
process.env.MISSION_HOME = home;
const db = await import("../src/server/db.ts");
const { WorkflowStore } = await import("../src/server/workflows/store.ts");

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

const TABLES = ["bindings", "events", "evidence", "messages", "results", "rounds", "runs"].map((name) => `workflow2_${name}`);
const tablesOf = (d: DatabaseSync): string[] => (d.prepare(
  "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'workflow2!_%' ESCAPE '!' ORDER BY name",
).all() as Array<{ name: string }>).map((row) => row.name);
const rows = (d: DatabaseSync, sql: string): object[] => d.prepare(sql).all().map((row) => ({ ...row as object }));

test("a schema 196 database with V1 runs gains the V2 tables and keeps its runs in both views", () => {
  const before = db.openDb();
  const store = new WorkflowStore(before);
  const graph = JSON.stringify({ nodes: [], edges: [] });
  const defaults = JSON.stringify({ triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 3 });
  before.prepare(
    `INSERT INTO workflow_definitions (id, name, normalized_name, description, draft_graph_json, completion_policy_json,
       binding_defaults_json, draft_revision, current_version_id, archived_at, created_at, updated_at)
     VALUES ('w', 'Ship', 'ship', '', ?, '{"kind":"none"}', ?, 1, 'v', NULL, 1, 1)`,
  ).run(graph, defaults);
  before.prepare(
    `INSERT INTO workflow_versions (id, workflow_id, version, source_draft_revision, graph_json, completion_policy_json, binding_defaults_json, published_at)
     VALUES ('v', 'w', 1, 1, ?, '{"kind":"none"}', ?, 1)`,
  ).run(graph, defaults);
  const binding = store.insertBinding({
    id: "b1", workflowVersionId: "v", noteKey: "old", sessionId: "s1", sessionAgent: "claude", sessionName: "s1", sessionCwd: "/repo",
    sessionRepoRoot: "/repo", repoRoot: "", triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 3, now: 1,
  });
  store.createInitialSubmission(
    { id: "r1", binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "k", now: 2 },
    { id: "sub1", triggerSource: "manual", triggerKey: "k", context: {}, evidence: {}, now: 2 },
  );

  // Back to how it was: no V2 tables, and the views of schema 196, which only know V1. The upgrade has to replace them.
  before.exec("PRAGMA foreign_keys = OFF; DROP VIEW workflow_owners; DROP VIEW workflow_open_runs;");
  for (const table of TABLES) before.exec(`DROP TABLE ${table}`);
  before.exec(`
    CREATE VIEW workflow_owners AS
      SELECT 'v1' AS engine, id AS binding_id, workflow_version_id, note_key, session_id, session_cwd, repo_root, trigger_mode, state
      FROM workflow_bindings WHERE state <> 'archived';
    CREATE VIEW workflow_open_runs AS
      SELECT 'v1' AS engine, r.id AS run_id, r.binding_id AS binding_id, b.note_key AS note_key, b.session_id AS session_id,
        b.session_cwd AS session_cwd, b.repo_root AS repo_root
      FROM workflow_runs r JOIN workflow_bindings b ON b.id = r.binding_id
      WHERE r.status NOT IN ('completed', 'cancelled', 'failed');
  `);
  before.exec("PRAGMA foreign_keys = ON; PRAGMA user_version = 196;");
  assert.deepEqual(tablesOf(before), []);
  db.closeDb();

  const after = db.openDb();
  assert.equal((after.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, db.CURRENT_DATABASE_SCHEMA_VERSION);
  assert.deepEqual(tablesOf(after), TABLES);
  assert.deepEqual(rows(after, "SELECT engine, binding_id, note_key, state FROM workflow_owners"), [
    { engine: "v1", binding_id: "b1", note_key: "old", state: "active" },
  ]);
  assert.deepEqual(rows(after, "SELECT engine, run_id, note_key FROM workflow_open_runs"), [{ engine: "v1", run_id: "r1", note_key: "old" }]);

  const bind = after.prepare(
    `INSERT INTO workflow2_bindings (id, workflow_version_id, note_key, session_id, session_agent, session_name, session_cwd,
       trigger_mode, delivery_mode, max_repair_rounds, judge_limit_rounds, judge_limit_then, state, created_at, updated_at)
     VALUES (?, 'v', ?, 's2', 'claude', 's2', '/repo2', 'foreman_complete', 'live', 3, 3, 'pause', ?, 3, 3)`,
  );
  bind.run("v2-b2", "new", "active");
  bind.run("v2-b3", "gone", "archived");
  assert.throws(() => bind.run("v2-b4", "new", "active"), /UNIQUE/, "one active binding per conversation");
  const start = after.prepare(
    `INSERT INTO workflow2_runs (id, binding_id, workflow_version_id, state, round, extra_rounds, members_json, created_at, updated_at)
     VALUES (?, 'v2-b2', 'v', ?, 1, 0, '{}', 4, 4)`,
  );
  start.run("v2-r2", "judging");
  assert.throws(() => start.run("v2-r3", "working"), /UNIQUE/, "one open run per binding");

  assert.deepEqual(rows(after, "SELECT engine, binding_id, repo_root, state FROM workflow_owners WHERE engine = 'v2'"), [
    { engine: "v2", binding_id: "v2-b2", repo_root: "", state: "active" },
  ]);
  assert.deepEqual(rows(after, "SELECT engine, run_id FROM workflow_open_runs ORDER BY engine"), [
    { engine: "v1", run_id: "r1" }, { engine: "v2", run_id: "v2-r2" },
  ]);
  // A finished run lets go of its session, and isn't open any more.
  after.exec("UPDATE workflow2_runs SET state = 'finished', result = 'passed' WHERE id = 'v2-r2'");
  assert.deepEqual(rows(after, "SELECT state FROM workflow_owners WHERE engine = 'v2'"), [{ state: "paused" }]);
  assert.deepEqual(rows(after, "SELECT run_id FROM workflow_open_runs WHERE engine = 'v2'"), []);
});
