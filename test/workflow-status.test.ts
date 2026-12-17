import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-workflow-status-");
process.env.MISSION_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { clearWorkflowTables, WorkflowStore } = await import("../src/server/workflows/store.ts");
const db = openDb();

test("workflow status is on-demand, structured, bounded, and payload-free", () => {
  db.prepare(
    `INSERT INTO workflow_runs (
       id, binding_id, workflow_version_id, status, current_phase, max_repair_rounds,
       trigger_source, trigger_key, gate_state_json, started_at, updated_at
     ) VALUES ('run', 'binding', 'version', 'running', 'persona_review', 5,
               'manual', 'trigger', NULL, 1, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO workflow_submissions (
       id, run_id, round, mode, trigger_source, trigger_key, evidence_fingerprint,
       context_json, evidence_json, status, created_at, updated_at
     ) VALUES ('submission', 'run', 1, 'full_workflow', 'manual', 'submission-trigger',
               'fingerprint', '{}', '{}', 'running', 1, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO workflow_node_attempts (
       id, submission_id, node_id, attempt, state, persona_snapshot_json,
       input_fingerprint, created_at, updated_at
     ) VALUES ('attempt', 'submission', 'persona', 1, 'queued',
               '{"sourcePersonaId":"p","sourceRevision":1,"name":"P","description":"","guidanceMarkdown":"secret guidance","runner":"codex","model":"gpt"}',
               'fingerprint', 1, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO workflow_deliveries (
       id, run_id, submission_id, kind, session_id, note_key, payload, payload_sha256,
       state, created_at, updated_at
     ) VALUES ('delivery', 'run', 'submission', 'persona_feedback', 'session', 'note',
               'secret delivery payload', 'sha', 'uncertain', 1, 1)`,
  ).run();
  const store = new WorkflowStore(db);
  store.insertLlmCall({
    id: "call",
    runId: "run",
    submissionId: "submission",
    nodeAttemptId: "attempt",
    purpose: "persona_review",
    runner: "codex",
    model: "gpt",
    attempt: 1,
    state: "running",
    startedAt: 1,
    finishedAt: null,
    durationMs: null,
    inputBytes: 1_000,
    outputBytes: 0,
    costUsd: null,
    errorCode: null,
  });
  store.insertLlmCall({
    id: "compaction-call",
    runId: "run",
    submissionId: "submission",
    nodeAttemptId: null,
    purpose: "context_compaction",
    runner: "codex",
    model: "gpt",
    attempt: 1,
    state: "running",
    startedAt: 1,
    finishedAt: null,
    durationMs: null,
    inputBytes: 1_000,
    outputBytes: 0,
    costUsd: null,
    errorCode: null,
  });
  const manager = new WorkflowManager(new Registry(), store);
  const status = manager.status();
  assert.deepEqual(status, {
    activeRuns: 1,
    queuedPersonaCalls: 1,
    runningPersonaCalls: 1,
    waitingDeliveries: 0,
    uncertainDeliveries: 1,
    inspectorGates: 0,
    // The run here is `running`, so it is outside the population `maxCompletedRuns` ranks -
    // which is exactly the distinction `completedRunCount` exists to draw against
    // `retainedRunCount` below, and why a fixture with one active run reports 1 and 0.
    completedRunCount: 0,
    deliveredDeliveries: 0,
    lastRecoveryAt: null,
    lastRetentionAt: null,
    lastRetentionError: null,
    retainedRunCount: 1,
    retainedEvidenceImages: 0,
    retainedEvidenceImageBytes: 0,
    prunedEvidenceImages: 0,
    pendingEvidenceImageCleanup: 0,
    orphanedEvidenceImages: 0,
    lastRetentionCompacted: 0,
    lastRetentionDeleted: 0,
  });
  const serialized = JSON.stringify(status);
  assert.doesNotMatch(serialized, /secret|guidance|payload|prompt|diff|transcript/i);
});

test("status counts only blocked runs with a valid Inspector gate", () => {
  clearWorkflowTables(db);
  const insert = db.prepare(
    `INSERT INTO workflow_runs (
       id, binding_id, workflow_version_id, status, current_phase, max_repair_rounds,
       trigger_source, trigger_key, gate_state_json, started_at, updated_at
     ) VALUES (?, 'binding', 'version', 'blocked', 'gate', 5,
               'manual', ?, ?, 1, 1)`,
  );
  insert.run("delivery-block", "delivery-trigger", JSON.stringify({
    deliveryState: "uncertain",
  }));
  insert.run("inspector-block", "inspector-trigger", JSON.stringify({
    prKey: "owner/repo#213",
    prUrl: "https://github.com/owner/repo/pull/213",
    targetHeadSha: "a".repeat(40),
    failedHeadSha: null,
    enteredAt: 1,
    lastObservedAt: 1,
    observedHeadSha: "a".repeat(40),
    reviewPosture: "live",
    waitReason: "findings",
    findingFingerprints: [],
  }));

  const status = new WorkflowStore(db).workflowStatusCounts();
  assert.equal(status.inspectorGates, 1);
});

test("status exposes recovery and retention timing with a bounded failure class", async () => {
  clearWorkflowTables(db);
  const registry = new Registry();
  const manager = new WorkflowManager(registry, new WorkflowStore(db), {
    runRetention: () => {
      throw new Error("raw prompt and delivery payload must stay private");
    },
  });
  registry.applyDiscovery([]);
  const originalError = console.error;
  const originalInfo = console.info;
  console.error = () => {};
  console.info = () => {};
  try {
    manager.start();
    await manager.settleBackgroundWork();
    const status = manager.status();
    assert.ok(status.lastRecoveryAt);
    assert.ok(status.lastRetentionAt);
    assert.equal(status.lastRetentionError, "retention_failed");
    assert.doesNotMatch(JSON.stringify(status), /raw prompt|delivery payload/);
  } finally {
    console.error = originalError;
    console.info = originalInfo;
    await manager.stop();
  }
});

test("status reports partial retention failures without hiding committed work", async () => {
  clearWorkflowTables(db);
  const registry = new Registry();
  const manager = new WorkflowManager(registry, new WorkflowStore(db), {
    runRetention: () => ({
      compactedRunIds: ["compacted"],
      deletedRunIds: ["deleted"],
      failedRunCount: 1,
      finishedBatchFull: false,
    }),
  });
  registry.applyDiscovery([]);
  const originalError = console.error;
  console.error = () => {};
  try {
    manager.start();
    await manager.settleBackgroundWork();
    const status = manager.status();
    assert.equal(status.lastRetentionError, "retention_partial_failure");
    assert.equal(status.lastRetentionCompacted, 1);
    assert.equal(status.lastRetentionDeleted, 1);
  } finally {
    console.error = originalError;
    await manager.stop();
  }
});

test("artifact reconciliation leaves unused storage absent and reports failures separately from retention", async (t) => {
  clearWorkflowTables(db);
  const registry = new Registry();
  const manager = new WorkflowManager(registry, new WorkflowStore(db), {
    runRetention: () => ({ compactedRunIds: ["compacted"], deletedRunIds: ["deleted"], failedRunCount: 0, finishedBatchFull: false }),
  });
  const root = join(home, "workflow-repositories");
  await manager.repositoryArtifacts.reconcile();
  assert.equal(existsSync(root), false);
  writeFileSync(root, "reserved name occupied");
  const errors = t.mock.method(console, "error", () => {});
  registry.applyDiscovery([]);
  try {
    manager.start();
    await t.waitFor(() => assert.ok(errors.mock.calls.some(call =>
      call.arguments[0] === "[workflow] event=repository_reconcile_failed error=artifact_unavailable")));
    const status = manager.status();
    assert.equal(status.lastRetentionError, null);
    assert.equal(status.lastRetentionCompacted, 1);
    assert.equal(status.lastRetentionDeleted, 1);
  } finally {
    await manager.stop();
    rmSync(root);
  }
});

test("artifact reconciliation logs the SQLite error code without its message or retention failure", async (t) => {
  clearWorkflowTables(db);
  const registry = new Registry();
  const manager = new WorkflowManager(registry, new WorkflowStore(db));
  t.mock.method(manager.repositoryArtifacts, "reconcile", async () => {
    db.prepare("SELECT * FROM private_missing_table").get();
  });
  const errors = t.mock.method(console, "error", () => {});
  registry.applyDiscovery([]);
  try {
    manager.start();
    await manager.settleBackgroundWork();
    const messages = errors.mock.calls.map(call => String(call.arguments[0]));
    assert.ok(messages.includes("[workflow] event=repository_reconcile_failed error=ERR_SQLITE_ERROR"));
    assert.doesNotMatch(messages.join("\n"), /private_missing_table/);
    assert.equal(manager.status().lastRetentionError, null);
  } finally {
    await manager.stop();
  }
});
