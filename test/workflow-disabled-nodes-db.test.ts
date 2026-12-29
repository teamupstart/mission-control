// What is at stake: `disabled_nodes_json` is the per-run operator override that lets a gate
// auto-pass. The database below is deliberately an UPGRADED one, not a fresh one: it seeds
// `workflow_runs` exactly as it stood before this feature - no `disabled_nodes_json` column -
// and then hands it to `openDb()`. A fresh-schema test would pass with the `addColumn` call
// deleted, because the CREATE TABLE block already names the column; this one cannot. Same
// reason `workflow-resumption-db.test.ts` seeds a pre-feature database.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

// MISSION_HOME must be set before anything that resolves the state dir is imported, which is
// why every import that reaches it below is dynamic - a static import is hoisted above this
// assignment and would resolve the operator's real directory.
const home = tempDir("workflow-disabled-nodes-db-");
process.env.MISSION_HOME = home;
const { closeDb } = await import("../src/server/db.ts");
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

/** `workflow_runs` exactly as it stood before this feature, with one live and one done run. */
function seedPreFeatureDb(): void {
  const raw = new DatabaseSync(join(home, "harness.db"));
  raw.exec(`
    CREATE TABLE IF NOT EXISTS workflow_runs (
      id                    TEXT PRIMARY KEY,
      binding_id            TEXT NOT NULL,
      workflow_version_id   TEXT NOT NULL,
      status                TEXT NOT NULL,
      current_phase         TEXT NOT NULL,
      max_repair_rounds     INTEGER NOT NULL,
      trigger_source        TEXT NOT NULL,
      trigger_key           TEXT NOT NULL,
      inspector_pr_key      TEXT,
      inspector_head_sha    TEXT,
      gate_state_json       TEXT,
      started_at            INTEGER NOT NULL,
      updated_at            INTEGER NOT NULL,
      completed_at          INTEGER,
      evidence_pruned_at    INTEGER
    );
  `);
  const insert = raw.prepare(`
    INSERT INTO workflow_runs (
      id, binding_id, workflow_version_id, status, current_phase, max_repair_rounds,
      trigger_source, trigger_key, started_at, updated_at, completed_at
    ) VALUES (?, ?, ?, ?, ?, 5, 'manual', ?, 1, 2, ?)
  `);
  insert.run("legacy-run", "binding", "version", "running", "persona_review", "legacy-run-key", null);
  insert.run("finished-run", "binding", "version", "completed", "complete", "finished-run-key", 2);
  raw.close();
}

test("a pre-feature run row upgrades, reads as nothing-disabled, and round-trips the set", async () => {
  seedPreFeatureDb();
  const { openDb } = await import("../src/server/db.ts");
  openDb();
  const { WorkflowStore } = await import("../src/server/workflows/store.ts");
  const store = new WorkflowStore();

  // NULL from the migration truthfully means "nothing was disabled before the column existed".
  const legacy = store.getRun("legacy-run");
  assert.ok(legacy);
  assert.deepEqual(legacy.disabledNodeIds, []);

  // The set persists with its audit events in one transaction, bumps updated_at, and
  // clears back to NULL rather than to "[]" bytes.
  const disabled = store.setRunDisabledNodes(
    "legacy-run",
    ["judge"],
    [{ kind: "node_disabled", payload: { nodeId: "judge", requestId: "r-1" } }],
    99,
  );
  assert.ok(disabled);
  assert.deepEqual(disabled.disabledNodeIds, ["judge"]);
  assert.equal(disabled.updatedAt, 99);
  assert.equal(store.listEvents("legacy-run").filter((event) => event.kind === "node_disabled").length, 1);
  assert.deepEqual(store.setRunDisabledNodes("legacy-run", [], [], 100)?.disabledNodeIds, []);

  // A finished run's history must read exactly as it ran: the guarded UPDATE refuses the
  // write, reports it with null so a caller cannot claim success, and the refused
  // toggle's events never reach the timeline - they ride the same transaction.
  const finished = store.setRunDisabledNodes(
    "finished-run",
    ["judge"],
    [{ kind: "node_disabled", payload: { nodeId: "judge", requestId: "r-2" } }],
    101,
  );
  assert.equal(finished, null);
  assert.deepEqual(store.getRun("finished-run")?.disabledNodeIds, []);
  assert.equal(store.getRun("finished-run")?.updatedAt, 2);
  assert.equal(store.listEvents("finished-run").some((event) => event.kind === "node_disabled"), false);
});

test("the scoped migration preserves pre-upgrade omissions and unknown failures across reopening", async () => {
  const { CURRENT_DATABASE_SCHEMA_VERSION, openDb } = await import("../src/server/db.ts");
  const { WorkflowStore } = await import("../src/server/workflows/store.ts");
  const store = new WorkflowStore();
  store.setRunDisabledNodes("legacy-run", ["legacy-check"]);
  const db = openDb();
  db.exec(`
    ALTER TABLE workflow_bindings DROP COLUMN default_disabled_nodes_json;
    DROP TABLE workflow_stage_exceptions;
    ALTER TABLE workflow_node_attempts DROP COLUMN failure_kind;
    INSERT INTO workflow_node_attempts
      (id, submission_id, node_id, attempt, state, output_json, input_fingerprint, error, created_at, updated_at)
      VALUES ('legacy-attempt', 'old-submission', 'legacy-check', 1, 'error', '{"timeout":true}', 'old', 'timeout', 1, 2);
    PRAGMA user_version = 182;
  `);
  closeDb();
  const backupRoot = join(home, "backups", "database");
  const backups = () => readdirSync(backupRoot).filter(name => name.startsWith("pre-migration-"));
  const previousBackups = backups();
  assert.ok(CURRENT_DATABASE_SCHEMA_VERSION > 182);
  for (let reopen = 0; reopen < 2; reopen++) {
    const upgraded = openDb();
    assert.equal(upgraded.prepare("PRAGMA user_version").get()?.user_version, CURRENT_DATABASE_SCHEMA_VERSION);
    const [backupName] = backups().filter(name => !previousBackups.includes(name));
    assert.ok(backupName);
    assert.equal(backups().length, previousBackups.length + 1);
    const backup = new DatabaseSync(join(backupRoot, backupName), { readOnly: true });
    try {
      assert.equal(backup.prepare("PRAGMA user_version").get()?.user_version, 182);
      assert.equal(backup.prepare("SELECT 1 FROM sqlite_master WHERE name = 'workflow_stage_exceptions'").get(), undefined);
      assert.equal(backup.prepare("SELECT 1 FROM pragma_table_info('workflow_node_attempts') WHERE name = 'failure_kind'").get(), undefined);
    } finally {
      backup.close();
    }
    assert.equal(upgraded.prepare("SELECT count(*) AS n FROM pragma_table_info('workflow_bindings') WHERE name = 'default_disabled_nodes_json'")
      .get()?.n, 1);
    const reader = new WorkflowStore();
    assert.deepEqual(reader.getRun("legacy-run")?.disabledNodeIds, ["legacy-check"]);
    assert.equal(reader.getAttempt("legacy-attempt")?.failureKind, null);
    assert.equal(reader.getAttempt("legacy-attempt")?.error, "timeout");
    assert.deepEqual(reader.stageExceptions("legacy-run"), []);
    assert.equal(upgraded.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = ?")
      .get("idx_workflow_stage_exceptions_submission")?.n, 1);
    closeDb();
  }
});

test("an upgraded run persists a new exception receipt beside its existing exclusions", async () => {
  const { openDb } = await import("../src/server/db.ts");
  const { WorkflowStore } = await import("../src/server/workflows/store.ts");
  openDb();
  const store = new WorkflowStore();
  store.insertBinding({
    id: "binding", workflowVersionId: "version", noteKey: "upgraded", sessionId: "upgraded",
    sessionAgent: "claude", sessionName: "upgraded", sessionCwd: home, sessionRepoRoot: home,
    triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 5, now: 102,
  });
  const run = store.getRun("legacy-run")!;
  const operation: import("../src/shared/workflow-stage-exceptions.ts").WorkflowStageException = {
    runId: run.id, requestId: "upgraded-scope", submissionId: "upgraded-reserved",
    failedSubmissionId: "old-submission", versionId: run.workflowVersionId,
    stopKey: "upgraded-stop", revision: run.updatedAt, nodeId: "new-check", name: "New Command",
    failedAttemptId: "typed-error", reason: "command_timeout", repoRoot: home, checkout: home,
    round: 2, failedRound: 1, grant: 0, acceptedAt: 103, actor: "operator", surface: "inbox",
    exclusions: ["Legacy Command"], excludedNodeIds: ["legacy-check"],
  };
  store.reserveStageException(operation, run, "manual:binding:upgraded-scope");
  closeDb();
  const reopened = new WorkflowStore();
  assert.deepEqual(reopened.stageExceptionForRequest(run.id, operation.requestId), operation);
  assert.deepEqual(reopened.getRun(run.id)?.disabledNodeIds, ["legacy-check", "new-check"]);
  assert.equal(reopened.getSubmission(operation.submissionId)?.status, "capturing");
});
