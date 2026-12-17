// A malformed historical payload must not prevent the daemon from opening,
// and retention lookups must seek even when thousands of unrelated rows exist.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import { CURRENT_DATABASE_SCHEMA_VERSION, upgradeDatabaseToCurrentSchema } from "../src/server/db.ts";
import { WorkflowStore, WORKFLOW_RETENTION_BATCH_SIZE } from "../src/server/workflows/store.ts";
import { actionPullRequestKey, lastRejectionSql, retainedCommandSql, retainedImageSql } from "../src/server/workflows/lookup-queries.ts";

test("workflow lookup indexes upgrade populated databases twice and seek by path, command key, activity, operation and PR", t => {
  const db = new DatabaseSync(join(tempDir("workflow-index-"), "old.db"));
  t.after(() => db.close());
  upgradeDatabaseToCurrentSchema(db);
  db.exec(`DROP INDEX idx_workflow_images_path;
    DROP INDEX idx_workflow_pending_turns;
    DROP INDEX idx_workflow_pruned_receipts;
    DROP INDEX idx_workflow_retained_command_key;
    DROP INDEX idx_workflow_events_run_ts;
    DROP INDEX idx_workflow_retention_newest;
    DROP INDEX idx_workflow_rejected_operation;
    DROP INDEX idx_workflow_action_pr;
    DROP INDEX idx_workflow_active_binding_page;
    DROP INDEX idx_workflow_open_binding;
    ALTER TABLE workflow_runs DROP COLUMN retention_delete_keep;
    PRAGMA user_version = 162;
    INSERT INTO workflow_submission_images (id, submission_id, staging_id, ordinal, display_name, caption,
      repository_scope, mime_type, bytes, sha256, storage_relative_path, availability, created_at)
    VALUES ('image', 'sub', 'stage', 1, 'image', 'caption', 'repo-01', 'image/png', 1, 'sha', 'retained/shared', 'retained', 1);
    INSERT INTO workflow_node_attempts (id, submission_id, node_id, attempt, state, input_fingerprint,
      review_input_json, review_rejections_json, output_json, created_at, updated_at)
    VALUES ('bad', 'sub', 'persona', 4, 'error', 'fp', '{', '[]', '{', 1, 1);`);
  const input = JSON.stringify({ version: 1, operationId: "op", submissionId: "sub", round: 1, segment: 0,
    policy: "off", status: "unknown", evaluatorVersion: null, criteria: [] });
  for (const attempt of [1, 2, 3]) {
    db.prepare(`INSERT INTO workflow_node_attempts (id, submission_id, node_id, attempt, state, input_fingerprint,
      review_input_json, review_rejections_json, created_at, updated_at)
      VALUES (?, 'sub', 'persona', ?, 'error', 'fp', ?, ?, 1, 1)`)
      .run(String(attempt), attempt, input, attempt === 3 ? null :
        JSON.stringify([{ execution: 1, basis: "retry", raw: String(attempt), rawTruncated: false }]));
  }
  for (let pass = 0; pass < 2; pass++) {
    upgradeDatabaseToCurrentSchema(db);
    assert.equal(db.prepare("PRAGMA user_version").get()!.user_version, CURRENT_DATABASE_SCHEMA_VERSION);
    assert.ok(db.prepare("SELECT 1 FROM pragma_table_info('workflow_runs') WHERE name='retention_delete_keep'").get());
    assert.ok(db.prepare(retainedImageSql).get("retained/shared"));
    const store = new WorkflowStore(db);
    assert.equal(store.lastPersonaOperationRejection("op")?.raw, "2");
    // Exercise the exact live floor check, including its correlated exclusions.
    const prepare = t.mock.method(db, "prepare");
    assert.equal(store.legacyDeletionAllowed({ kind: "legacyRetention", runId: "missing", keep: 100 }), false);
    prepare.mock.restore();
    const floorSql = prepare.mock.calls[0]!.arguments[0];
    const floor = db.prepare("EXPLAIN QUERY PLAN " + floorSql).all("missing", 99)
      .filter(row => row.parent === 0).map(row => row.detail).join("\n");
    assert.match(floor, /SEARCH r USING (COVERING )?INDEX idx_workflow_retention_newest/);
    assert.doesNotMatch(floor, /SCAN r\b|TEMP B-TREE/);
    if (!pass) t.diagnostic(floor.split("\n")[0]!);
    store.shippingScan();
    const shipping = t.mock.method(db, "prepare");
    store.shippingOwnerPage({ after: 1, through: 5000 });
    shipping.mock.restore();
    const ownerSql = shipping.mock.calls[0]!.arguments[0];
    const owners = db.prepare("EXPLAIN QUERY PLAN " + ownerSql).all(5000, 1, 128)
      .map(row => row.detail).join("\n");
    assert.match(owners, /SEARCH b USING (COVERING )?INDEX idx_workflow_active_binding_page/);
    assert.match(owners, /SEARCH workflow_runs USING (COVERING )?INDEX idx_workflow_open_binding/);
    assert.doesNotMatch(owners, /SCAN |TEMP B-TREE/);
    if (!pass) t.diagnostic(owners.split("\n")[0]!);
    const activePrepare = t.mock.method(db, "prepare");
    store.activeRunForBinding("missing");
    activePrepare.mock.restore();
    const activeSql = activePrepare.mock.calls[0]!.arguments[0];
    const activePlan = db.prepare("EXPLAIN QUERY PLAN " + activeSql).all("missing")
      .map(row => row.detail).join("\n");
    assert.match(activePlan, /SEARCH workflow_runs USING (COVERING )?INDEX idx_workflow_open_binding/);
    assert.doesNotMatch(activePlan, /SCAN |TEMP B-TREE/);
    if (!pass) t.diagnostic(activePlan);
    for (const [sql, index] of [
      [retainedImageSql, "idx_workflow_images_path"],
      [retainedCommandSql, "idx_workflow_retained_command_key"],
      ["SELECT rowid FROM workflow_delivery_turns WHERE delivery_id=? AND discarded_at IS NULL",
        "idx_workflow_pending_turns"],
      ["SELECT id FROM workflow_deliveries WHERE run_id=? AND has_transcript_receipt=1 AND payload_pruned_at IS NOT NULL",
        "idx_workflow_pruned_receipts"],
      ["SELECT 1 FROM workflow_events WHERE run_id = ? AND ts > 1", "idx_workflow_events_run_ts"],
      [lastRejectionSql, "idx_workflow_rejected_operation"],
      [`SELECT submission_id FROM workflow_node_attempts WHERE ${actionPullRequestKey} = ?`, "idx_workflow_action_pr"],
    ] as const) {
      const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all("key").map(row => row.detail).join("\n");
      assert.match(plan, new RegExp(`SEARCH .*USING (COVERING )?INDEX ${index}`));
      assert.doesNotMatch(plan, /SCAN |TEMP B-TREE/);
      if (!pass) t.diagnostic(plan);
    }
  }
  // An older database can lack both columns. The index must follow their ALTERs.
  db.exec(`DROP INDEX idx_workflow_rejected_operation;
    ALTER TABLE workflow_node_attempts DROP COLUMN review_input_json;
    ALTER TABLE workflow_node_attempts DROP COLUMN review_rejections_json;`);
  upgradeDatabaseToCurrentSchema(db);
  assert.equal(new WorkflowStore(db).lastPersonaOperationRejection("op"), null);
});

test("cleanup rechecks shared paths after yielding, keeps failed trash for retry and caps each batch", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  upgradeDatabaseToCurrentSchema(db);
  const store = new WorkflowStore(db);
  for (let i = 0; i <= WORKFLOW_RETENTION_BATCH_SIZE; i++) {
    db.prepare("INSERT INTO workflow_image_cleanup VALUES (?, ?, NULL, 'pending', ?, 1)").run(String(i), "path" + i, i);
  }
  const removed: string[] = [];
  const attempted: Array<[string, string]> = [];
  await store.processWorkflowImageCleanup(async (path, trash) => {
    attempted.push([path, trash]);
    if (path === "path0") {
      await new Promise<void>(resolve => setImmediate(resolve));
      db.exec(`INSERT INTO workflow_submission_images (id, submission_id, staging_id, ordinal, display_name,
        caption, repository_scope, mime_type, bytes, sha256, storage_relative_path, availability, created_at)
        VALUES ('image', 'sub', 'stage', 1, 'image', 'caption', 'repo-01', 'image/png', 1, 'sha', 'path1', 'retained', 1)`);
    }
    if (path === "path2") throw new Error("temporary failure");
    removed.push(trash);
  });
  assert.equal(removed.length, WORKFLOW_RETENTION_BATCH_SIZE - 2);
  assert.ok(!removed.includes(".trash/1"));
  assert.deepEqual(db.prepare("SELECT id FROM workflow_image_cleanup ORDER BY created_at").all().map(row => row.id), ["2", String(WORKFLOW_RETENTION_BATCH_SIZE)]);
  assert.equal(store.untrackedImageCount(["path1", "path2", "missing"]), 1);
  await store.processWorkflowImageCleanup((path, trash) => {
    attempted.push([path, trash]);
    removed.push(trash);
  });
  assert.deepEqual(attempted.filter(([path]) => path === "path2"), [
    ["path2", ".trash/2"], ["path2", ".trash/2"],
  ]);
  assert.ok(removed.includes(".trash/2"));
  assert.ok(!attempted.some(([path]) => path === "path1"));
  assert.ok(db.prepare(retainedImageSql).get("path1"));
  assert.equal(db.prepare("SELECT 1 FROM workflow_image_cleanup").get(), undefined);
});
