import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { DEFAULT_WORKFLOW_CONFIG } from "../src/shared/workflow.ts";
import type { WorkflowContextSnapshot } from "../src/shared/workflow.ts";
import { WorkflowConfigSchema } from "../src/shared/protocol.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-workflow-retention-");
process.env.MISSION_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { openDb } = await import("../src/server/db.ts");
const {
  clearWorkflowTables,
  WorkflowStore,
  WORKFLOW_RETENTION_BATCH_SIZE,
} = await import("../src/server/workflows/store.ts");
const { Registry } = await import("../src/server/registry.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { workflowDeliveryLedger, WORKFLOW_TRANSCRIPT_ANCHOR_LIMIT } = await import("../src/server/delivery-ledgers.ts");
const db = openDb();
const store = new WorkflowStore(db);

beforeEach(() => clearWorkflowTables(db));

const context = {
  primaryGoal: { rawPrompt: "Keep this goal", refined: null, sourceNoteKey: "note" },
  humanDecisions: [],
  constraints: ["Keep this constraint"],
  acceptanceCriteria: [],
  priorPersonaFeedback: [],
  session: { agent: "codex", name: "worker", cwd: "/repo", branch: "feature" },
  evidence: {
    headSha: "a".repeat(40),
    diffFingerprint: "diff-fingerprint",
    diff: "secret diff body",
    diffTruncated: false,
    workingTreeDirty: true,
    workingTreeStatus: ["M secret.ts"],
    workingTreeStatusTruncated: false,
    transcript: [{ role: "user", content: "secret transcript" }],
    transcriptAnchor: 10,
    transcriptTruncated: false,
    standards: [{
      path: "AGENTS.md",
      text: "secret standards body",
      truncated: false,
      fingerprint: "standards-fingerprint",
    }],
    standardsTruncated: false,
    retention: { state: "full" },
  },
  compaction: { status: "fallback", runner: null, model: null, error: null },
};

function insertRun(
  id: string,
  status: "completed" | "cancelled" | "failed" | "blocked" | "running",
  completedAt: number | null,
): void {
  db.prepare(
    `INSERT INTO workflow_runs (
       id, binding_id, workflow_version_id, status, current_phase, max_repair_rounds,
       trigger_source, trigger_key, started_at, updated_at, completed_at
     ) VALUES (?, 'binding', 'version', ?, 'phase', 5, 'manual', ?, 1, ?, ?)`,
  ).run(id, status, `trigger:${id}`, completedAt ?? 1, completedAt);
}

function insertSubmission(id: string, runId: string): void {
  db.prepare(
    `INSERT INTO workflow_submissions (
       id, run_id, round, mode, trigger_source, trigger_key, evidence_fingerprint,
       context_json, evidence_json, status, created_at, updated_at, completed_at
     ) VALUES (?, ?, 1, 'full_workflow', 'manual', ?, 'fingerprint', ?, ?,
               'completed', 1, 1, 1)`,
  ).run(id, runId, `submission:${id}`, JSON.stringify(context), JSON.stringify(context.evidence));
}

function insertRawSubmission(
  id: string,
  runId: string,
  mode: "full_workflow" | "inspector_only",
  contextJson: string,
  status: "capturing" | "running" | "waiting_for_session" | "completed" | "cancelled" | "failed" = "completed",
): void {
  db.prepare(
    `INSERT INTO workflow_submissions (
       id, run_id, round, mode, trigger_source, trigger_key, evidence_fingerprint,
       context_json, evidence_json, status, created_at, updated_at, completed_at
     ) VALUES (?, ?, 1, ?, 'manual', ?, 'fingerprint', ?, '{}',
               ?, 1, 1, 1)`,
  ).run(id, runId, mode, `submission:${id}`, contextJson, status);
}

function insertTextArtifact(submissionId: string, id: string, content: string): void {
  store.finalizeSubmissionTextArtifacts(submissionId, [{
    id,
    stagingId: `staging-${id}`,
    ordinal: 0,
    displayName: "focused.tap",
    caption: "Focused test evidence",
    repositoryScope: "repo-01",
    mimeType: "text/plain",
    bytes: Buffer.byteLength(content),
    sha256: "a".repeat(64),
    content,
    createdAt: 1,
  }]);
}

function insertCommandArtifact(runId: string, submissionId: string, attemptId: string): void {
  db.prepare(
    `INSERT INTO workflow_node_attempts
       (id, submission_id, node_id, attempt, state, input_fingerprint, created_at, updated_at)
     VALUES (?, ?, 'check', 1, 'completed', 'fp', 1, 1)`,
  ).run(attemptId, submissionId);
  db.prepare(
    `INSERT INTO workflow_command_artifact_reservations
       (attempt_id, run_id, reserved_bytes, retained_bytes, state, created_at, updated_at)
     VALUES (?, ?, 100, 7, 'finalized', 1, 1)`,
  ).run(attemptId, runId);
  db.prepare(
    `INSERT INTO workflow_command_artifacts
       (id, run_id, submission_id, attempt_id, kind, retained_bytes, observed_bytes,
        dropped_bytes, sha256, capture_state, availability, unavailable_reason,
        storage_key, created_at, finalized_at, pruned_at)
     VALUES (?, ?, ?, ?, 'stdout', 7, 7, 0, ?, 'complete', 'retained', NULL,
             ?, 1, 1, NULL)`,
  ).run(`artifact-${attemptId}`, runId, submissionId, attemptId, "a".repeat(64), `${attemptId}.log`);
}

function seedReusableCatalog(): void {
  store.insertPersona({
    id: "persona",
    name: "Retained Persona",
    normalizedName: "retained persona",
    description: "",
    guidanceMarkdown: "Immutable guidance",
    runner: null,
    model: null,
    createdAt: 1,
    updatedAt: 1,
  });
  const graph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      {
        id: "persona-node",
        kind: "persona",
        position: { x: 180, y: 0 },
        persona: {
          sourcePersonaId: "persona",
          sourceRevision: 1,
          name: "Retained Persona",
          description: "",
          guidanceMarkdown: "Immutable guidance",
          runner: null,
          model: null,
        },
      },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 360, y: 0 } },
    ],
    edges: [
      {
        id: "start",
        source: "session",
        sourcePort: "submitted",
        target: "persona-node",
        targetPort: "activate",
      },
      {
        id: "pass",
        source: "persona-node",
        sourcePort: "pass",
        target: "end",
        targetPort: "terminal",
      },
      {
        id: "fail",
        source: "persona-node",
        sourcePort: "fail",
        target: "session",
        targetPort: "return_for_changes",
      },
    ],
  };
  db.prepare(
    `INSERT INTO workflow_definitions (
       id, name, normalized_name, description, draft_graph_json, completion_policy_json,
       binding_defaults_json, draft_revision, current_version_id, created_at, updated_at
     ) VALUES ('workflow', 'Retained workflow', 'retained workflow', '', ?,
               '{"kind":"none"}',
               '{"triggerMode":"manual","deliveryMode":"preview","maxRepairRounds":5}',
               1, 'version', 1, 1)`,
  ).run(JSON.stringify({ nodes: [], edges: [] }));
  db.prepare(
    `INSERT INTO workflow_versions (
       id, workflow_id, version, source_draft_revision, graph_json,
       completion_policy_json, binding_defaults_json, published_at
     ) VALUES ('version', 'workflow', 1, 1, ?, '{"kind":"none"}',
               '{"triggerMode":"manual","deliveryMode":"preview","maxRepairRounds":5}', 1)`,
  ).run(JSON.stringify(graph));
  db.prepare(
    `INSERT INTO workflow_bindings (
       id, workflow_version_id, note_key, session_id, session_agent, session_name,
       trigger_mode, delivery_mode, state, max_repair_rounds, created_at, updated_at
     ) VALUES ('binding', 'version', 'note', NULL, 'codex', 'Worker',
               'manual', 'preview', 'orphaned', 5, 1, 1)`,
  ).run();
}

test("retention config defaults old blobs and rejects unsafe ranges", () => {
  assert.deepEqual(WorkflowConfigSchema.parse({}), DEFAULT_WORKFLOW_CONFIG);
  assert.throws(() => WorkflowConfigSchema.parse({
    retention: { rawEvidenceDays: 0, completedRunDays: 29, maxCompletedRuns: 99 },
  }));
});

test("stage one prunes only eligible terminal evidence and records a sentinel first", () => {
  insertRun("compact", "completed", 1);
  insertSubmission("submission-compact", "compact");
  insertCommandArtifact("compact", "submission-compact", "attempt-compact");
  const focusedLog = "TAP version 13\nok 13 - focused regression\n";
  insertTextArtifact("submission-compact", "artifact-compact", focusedLog);
  db.prepare(
    `INSERT INTO workflow_deliveries (
       id, run_id, submission_id, kind, session_id, note_key, payload, payload_sha256,
       state, error, created_at, updated_at, delivered_at
     ) VALUES ('delivery', 'compact', 'submission-compact', 'persona_feedback',
               'session', 'note', 'secret delivery packet', 'sha', 'delivered',
               'provider included a sensitive detail', 1, 1, 1)`,
  ).run();

  insertRun("uncertain", "completed", 1);
  insertSubmission("submission-uncertain", "uncertain");
  db.prepare(
    `INSERT INTO workflow_deliveries (
       id, run_id, submission_id, kind, session_id, note_key, payload, payload_sha256,
       state, created_at, updated_at
     ) VALUES ('uncertain-delivery', 'uncertain', 'submission-uncertain',
               'persona_feedback', 'session', 'note', 'must remain exact', 'sha-2',
               'uncertain', 1, 1)`,
  ).run();
  insertRun("failed", "failed", 1);
  for (const id of ["delivery", "uncertain-delivery"]) {
    db.prepare(`INSERT INTO workflow_delivery_turns(id, delivery_id, note_key, fingerprint, delivered_at, contested)
                VALUES (?, ?, 'note', ?, ?, 0)`).run(id, id, id, Date.now());
  }
  db.prepare("UPDATE workflow_deliveries SET updated_at = ? WHERE id = 'uncertain-delivery'").run(Date.now());
  workflowDeliveryLedger.forgetConversation("note");
  assert.deepEqual(workflowDeliveryLedger.rows("note").map(r => r.id), ["delivery", "uncertain-delivery"]);
  insertRun("blocked", "blocked", null);
  insertRun("active", "running", null);
  insertSubmission("submission-active", "active");
  insertCommandArtifact("active", "submission-active", "attempt-active");

  assert.deepEqual(
    store.listAttemptsForRun("compact")[0]?.commandArtifacts?.map((artifact) => ({
      kind: artifact.kind,
      availability: artifact.availability,
      retainedBytes: artifact.retainedBytes,
    })),
    [{ kind: "stdout", availability: "retained", retainedBytes: 7 }],
    "run detail must expose attempt-owned retained output descriptors",
  );

  const result = store.runRetention({
    rawEvidenceBefore: 10,
    completedRunsBefore: 0,
    maxCompletedRuns: 100,
    now: 20,
  });
  assert.deepEqual(result.compactedRunIds, ["compact"]);
  assert.deepEqual(workflowDeliveryLedger.rows("note").map(r => r.id), ["uncertain-delivery"]);
  assert.equal(db.prepare("SELECT id FROM workflow_delivery_turns WHERE id = 'delivery'").get(), undefined);
  const submission = store.getSubmission("submission-compact")!;
  const compacted = submission.context as unknown as WorkflowContextSnapshot;
  const retention = compacted.evidence.retention;
  assert.equal(retention?.state, "pruned");
  if (retention?.state !== "pruned") assert.fail("retention sentinel was not persisted");
  assert.equal(compacted.evidence.diff, "");
  assert.deepEqual(compacted.evidence.workingTreeStatus, []);
  assert.deepEqual(compacted.evidence.transcript, []);
  assert.equal(compacted.evidence.standards[0]?.text, "");
  assert.equal(compacted.evidence.artifacts?.[0]?.content, "");
  assert.equal(compacted.evidence.artifacts?.[0]?.availability, "pruned");
  assert.equal(retention.textArtifactCount, 1);
  assert.equal(retention.textArtifactBytes, Buffer.byteLength(focusedLog));
  assert.equal(store.listSubmissionTextArtifacts("submission-compact")[0]?.content, "");
  assert.equal(store.listSubmissionTextArtifacts("submission-compact")[0]?.availability, "pruned");
  assert.equal(
    (db.prepare(`SELECT availability FROM workflow_command_artifacts WHERE attempt_id = ?`)
      .get("attempt-compact") as { availability: string }).availability,
    "pruned",
  );
  assert.equal(
    store.listAttemptsForRun("compact")[0]?.commandArtifacts?.[0]?.availability,
    "pruned",
  );
  assert.equal(compacted.primaryGoal.rawPrompt, "Keep this goal");
  assert.equal(compacted.evidence.headSha, context.evidence.headSha);
  assert.equal(store.getDelivery("delivery")?.payload, "");
  assert.equal(store.getDelivery("delivery")?.payloadPrunedAt, 20);
  const pruneEvent = store.listEvents("compact").at(-1);
  assert.equal(pruneEvent?.kind, "evidence_pruned");
  assert.equal((pruneEvent?.payload as { textArtifactCount?: number })?.textArtifactCount, 1);
  assert.equal((store.getSubmission("submission-uncertain")!.context as typeof context).evidence.diff, "secret diff body");
  assert.equal(store.getDelivery("uncertain-delivery")?.payload, "must remain exact");
  assert.equal(store.getRun("failed")?.evidencePrunedAt ?? null, null);
  assert.equal(
    (db.prepare(`SELECT availability FROM workflow_command_artifacts WHERE attempt_id = ?`)
      .get("attempt-active") as { availability: string }).availability,
    "retained",
  );
  const repeated = store.runRetention({
    rawEvidenceBefore: 10,
    completedRunsBefore: 0,
    maxCompletedRuns: 100,
    now: 21,
  });
  assert.deepEqual(repeated, {
    compactedRunIds: [],
    deletedRunIds: [],
    failedRunCount: 0,
  });
  assert.equal(
    store.listEvents("compact").filter((event) => event.kind === "evidence_pruned").length,
    1,
  );
});

test("a cold receipt lookup keeps active sends and recent uncertainty while excluding expired unresolved history", async t => {
  const key = "long-receipt-history";
  const delivery = db.prepare(`INSERT INTO workflow_deliveries
    (id, run_id, submission_id, kind, session_id, note_key, payload, payload_sha256, state, created_at, updated_at, delivered_at)
    VALUES (?, 'run', 'submission', 'persona_feedback', 'session', ?, 'packet', ?, ?, 1, 1, ?)`);
  const receipt = db.prepare(`INSERT INTO workflow_delivery_turns
    (id, delivery_id, note_key, fingerprint, delivered_at, contested) VALUES (?, ?, ?, 'packet', 1, 0)`);
  for (let i = 0; i < WORKFLOW_TRANSCRIPT_ANCHOR_LIMIT + 2; i++) {
    const id = String(i);
    delivery.run(id, key, id, "delivered", i);
    receipt.run(id, id, key);
  }
  delivery.run("pending", key, "pending", "sending", null);
  receipt.run("pending", "pending", key);
  const now = Date.now();
  for (const id of ["recent-uncertain", "old-uncertain", "old-recovered-today", "already-refused"]) {
    delivery.run(id, key, id, id === "already-refused" ? "refused" : "uncertain", null);
    receipt.run(id, id, key);
    if (id !== "old-uncertain") db.prepare("UPDATE workflow_deliveries SET updated_at = ? WHERE id = ?").run(now, id);
    if (id === "recent-uncertain" || id === "already-refused") {
      db.prepare("UPDATE workflow_delivery_turns SET delivered_at = ? WHERE id = ?").run(now, id);
    }
  }
  // Existing delivery rows predate the receipt index. The upgrade restores their membership.
  db.exec("UPDATE workflow_deliveries SET has_transcript_receipt = 0; PRAGMA user_version = 57");
  const { upgradeDatabaseToCurrentSchema } = await import("../src/server/db.ts");
  upgradeDatabaseToCurrentSchema(db);
  const prepare = db.prepare.bind(db);
  const plans: string[] = [];
  t.mock.method(db, "prepare", (sql: string) => {
    if (sql.includes("has_transcript_receipt") && sql.includes("SELECT")) {
      const parameters = Array.from(sql.matchAll(/\?/g), () => null);
      plans.push(...prepare("EXPLAIN QUERY PLAN " + sql).all(...parameters).map(row => String(row.detail)));
    }
    return prepare(sql);
  });
  const ids = workflowDeliveryLedger.rows(key).map(r => r.id);
  assert.equal(ids.length, WORKFLOW_TRANSCRIPT_ANCHOR_LIMIT + 2);
  assert.deepEqual(ids.slice(0, 2), ["2", "3"]);
  assert.deepEqual(ids.slice(-2), ["pending", "recent-uncertain"]);
  assert.ok(plans.some(p => p.includes("idx_workflow_receipt_unresolved") && p.includes("updated_at")), plans.join("\n"));
  assert.ok(plans.some(p => p.includes("idx_workflow_receipt_window") && p.includes("session_id>?")), plans.join("\n"));
  assert.ok(plans.some(p => p.includes("idx_workflow_receipt_window") && p.includes("delivered_at")), plans.join("\n"));
  assert.ok(!plans.some(p => /SCAN workflow_(deliveries|delivery_turns)/.test(p)), plans.join("\n"));
});

test("stage one skips non-evidence contexts and isolates malformed rows by run", () => {
  insertRun("a-inspector-only", "completed", 1);
  insertRawSubmission(
    "submission-inspector-only",
    "a-inspector-only",
    "inspector_only",
    JSON.stringify({ bypassReason: "Published policy", newHeadSha: "head" }),
  );
  insertRun("b-cancelled-before-capture", "cancelled", 1);
  insertRawSubmission(
    "submission-cancelled-before-capture",
    "b-cancelled-before-capture",
    "full_workflow",
    "{}",
    "cancelled",
  );
  insertRun("c-malformed", "completed", 1);
  insertRawSubmission(
    "submission-malformed",
    "c-malformed",
    "full_workflow",
    "{",
  );
  insertRun("d-valid", "completed", 1);
  insertSubmission("submission-valid", "d-valid");

  const result = store.runRetention({
    rawEvidenceBefore: 10,
    completedRunsBefore: 0,
    maxCompletedRuns: 100,
    now: 20,
  });

  assert.deepEqual(result.compactedRunIds, [
    "a-inspector-only",
    "b-cancelled-before-capture",
    "d-valid",
  ]);
  assert.equal(result.failedRunCount, 1);
  assert.deepEqual(
    store.getSubmission("submission-inspector-only")?.context,
    { bypassReason: "Published policy", newHeadSha: "head" },
  );
  assert.deepEqual(
    store.getSubmission("submission-cancelled-before-capture")?.context,
    {},
  );
  assert.equal(
    (store.getSubmission("submission-valid")?.context as typeof context)?.evidence.retention.state,
    "pruned",
  );
  assert.equal(store.getRun("c-malformed")?.evidencePrunedAt, null);
});

test("stage two isolates a malformed run and deletes later eligible families", () => {
  insertRun("delete-corrupt", "completed", 1);
  insertRun("delete-next", "completed", 2);
  insertSubmission("submission-delete-next", "delete-next");
  insertCommandArtifact("delete-next", "submission-delete-next", "attempt-delete-next");
  insertRun("delete-kept", "completed", 3);
  db.prepare(
    `UPDATE workflow_runs SET gate_state_json = '{' WHERE id = 'delete-corrupt'`,
  ).run();

  const result = store.runRetention({
    rawEvidenceBefore: 0,
    completedRunsBefore: 10,
    maxCompletedRuns: 1,
    now: 20,
  });

  assert.deepEqual(result.deletedRunIds, ["delete-next"]);
  assert.equal(result.failedRunCount, 1);
  assert.ok(
    db.prepare(`SELECT 1 FROM workflow_runs WHERE id = 'delete-corrupt'`).get(),
  );
  assert.equal(store.getRun("delete-next"), null);
  assert.equal(db.prepare(
    `SELECT 1 FROM workflow_command_artifacts WHERE run_id = 'delete-next'`,
  ).get(), undefined);
  assert.equal(db.prepare(
    `SELECT 1 FROM workflow_command_artifact_reservations WHERE run_id = 'delete-next'`,
  ).get(), undefined);
  assert.ok(store.getRun("delete-kept"));
});

test("retention preserves unconfirmed external workloads and local owners until cleanup", () => {
  const run = "cancelled-repository-run", sub = "retention-sub", attempt = "retention-attempt";
  insertRun(run, "cancelled", 1);
  insertSubmission(sub, run);
  insertCommandArtifact(run, sub, attempt);
  store.insertLlmCall({
    id: "retention-call", runId: run, submissionId: sub, nodeAttemptId: attempt, purpose: "persona_review",
    runner: "claude", model: "fixture", attempt: 1, state: "cancelled", startedAt: 1, finishedAt: 2,
    durationMs: 1, inputBytes: 0, outputBytes: 0, costUsd: null, errorCode: null,
  });
  db.prepare(`INSERT INTO workflow_repository_workloads(id,attempt_id,digest,state,deadline)
    VALUES('retention-call',?,'digest','cancellation_pending',1)`).run(attempt);
  db.exec(`INSERT INTO workflow_repository_artifacts(digest,locator,metadata_json,state,created_at)
    VALUES('digest','retention-locator','{}','ready',1);
    INSERT INTO workflow_repository_snapshot_claims(submission_id,digest,state,created_at)
    VALUES('retention-sub','digest','active',1)`);
  const claim = () => db.prepare("SELECT state FROM workflow_repository_snapshot_claims WHERE submission_id=?").get(sub)?.state;
  const compact = () => store.runRetention({ rawEvidenceBefore: 10, completedRunsBefore: 0, maxCompletedRuns: 100, now: 10 }).compactedRunIds;
  const sweep = () => store.runRetention({ rawEvidenceBefore: 0, completedRunsBefore: 10, maxCompletedRuns: 0, now: 10 }).deletedRunIds;
  assert.deepEqual(compact(), []);
  assert.equal(store.workflowStatusCounts().completedRunCount, 0);
  assert.deepEqual(sweep(), []);
  db.exec("INSERT INTO workflow_repository_local_owners(workload_id) VALUES('retention-call')");
  db.exec("UPDATE workflow_repository_workloads SET state='failed' WHERE id='retention-call'");
  assert.deepEqual(sweep(), []);
  assert.ok(store.repositoryLocalOwner("retention-call"));
  assert.equal(claim(), "active");
  assert.deepEqual(compact(), []);
  db.exec("DELETE FROM workflow_repository_local_owners WHERE workload_id='retention-call'");
  assert.equal(store.workflowStatusCounts().completedRunCount, 1);
  assert.deepEqual(compact(), [run]);
  assert.equal(claim(), "released");
  assert.deepEqual(sweep(), [run]);
});

test("stage two keeps the newest cap and never deletes failed or uncertain families", () => {
  seedReusableCatalog();
  for (let index = 1; index <= 102; index += 1) {
    insertRun(`run-${String(index).padStart(3, "0")}`, "completed", index);
  }
  insertSubmission("submission-001", "run-001");
  insertTextArtifact("submission-001", "artifact-001", "focused output\n");
  db.prepare(
    `INSERT INTO workflow_node_attempts (
       id, submission_id, node_id, attempt, state, persona_snapshot_json,
       input_fingerprint, created_at, updated_at
     ) VALUES ('attempt-001', 'submission-001', 'persona-node', 1, 'completed',
               NULL, 'fingerprint', 1, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO workflow_edge_receipts (
       submission_id, edge_id, source_attempt_id, payload_json, created_at
     ) VALUES ('submission-001', 'pass', 'attempt-001', '{}', 1)`,
  ).run();
  db.prepare(
    `INSERT INTO workflow_deliveries (
       id, run_id, submission_id, kind, session_id, note_key, payload, payload_sha256,
       state, created_at, updated_at, delivered_at
     ) VALUES ('delivery-001', 'run-001', 'submission-001', 'persona_feedback',
               'session', 'note', 'packet', 'sha', 'delivered', 1, 1, 1)`,
  ).run();
  store.insertLlmCall({
    id: "call-001",
    runId: "run-001",
    submissionId: "submission-001",
    nodeAttemptId: "attempt-001",
    purpose: "persona_review",
    runner: "codex",
    model: "gpt-test",
    attempt: 1,
    state: "succeeded",
    startedAt: 1,
    finishedAt: 2,
    durationMs: 1,
    inputBytes: 10,
    outputBytes: 5,
    costUsd: null,
    errorCode: null,
  });
  store.appendEvent("run-001", "completed_audit", {}, 1);
  insertRun("failed-old", "failed", 1);
  insertRun("uncertain-old", "completed", 1);
  insertSubmission("submission-uncertain-old", "uncertain-old");
  db.prepare(
    `INSERT INTO workflow_deliveries (
       id, run_id, submission_id, kind, session_id, note_key, payload, payload_sha256,
       state, created_at, updated_at
     ) VALUES ('delivery-uncertain-old', 'uncertain-old', 'submission-uncertain-old',
               'persona_feedback', 'session', 'note', 'exact packet', 'sha-uncertain',
               'uncertain', 1, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO inspector_prs (
       key, url, owner, repo, number, source, state, round, fail_count,
       adopted_at, updated_at
     ) VALUES ('owner/repo#1', 'https://github.com/owner/repo/pull/1',
               'owner', 'repo', 1, 'retired-provenance', 'open', 1, 0, 1, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO inspector_comments (
       id, pr_key, fingerprint, title, severity, round, status, created_at, updated_at
     ) VALUES ('comment', 'owner/repo#1', 'finding', 'Retained finding',
               'medium', 1, 'open', 1, 1)`,
  ).run();
  const result = store.runRetention({
    rawEvidenceBefore: 0,
    completedRunsBefore: 200,
    maxCompletedRuns: 100,
    now: 300,
  });
  assert.deepEqual(result.deletedRunIds, ["run-001", "run-002"]);
  assert.equal(store.getRun("run-001"), null);
  assert.ok(store.getRun("run-003"));
  assert.ok(store.getRun("failed-old"));
  assert.ok(store.getRun("uncertain-old"));
  for (const table of [
    "workflow_llm_calls",
    "workflow_deliveries",
    "workflow_edge_receipts",
    "workflow_node_attempts",
    "workflow_submission_text_artifacts",
    "workflow_submissions",
    "workflow_events",
  ]) {
    const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${
      table === "workflow_edge_receipts"
        || table === "workflow_node_attempts"
        || table === "workflow_submission_text_artifacts"
        ? "submission_id = 'submission-001'"
        : table === "workflow_submissions"
          ? "id = 'submission-001'"
          : "run_id = 'run-001'"
    }`).get() as { count: number };
    assert.equal(row.count, 0, `${table} child survived run-family deletion`);
  }
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS count FROM workflow_versions`).get() as { count: number }).count,
    1,
  );
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS count FROM personas`).get() as { count: number }).count,
    1,
  );
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS count FROM inspector_prs`).get() as { count: number }).count,
    1,
  );
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS count FROM inspector_comments`).get() as { count: number }).count,
    1,
  );
});

test("each retention stage processes a fixed-size batch", () => {
  for (let index = 1; index <= WORKFLOW_RETENTION_BATCH_SIZE + 1; index += 1) {
    insertRun(`compact-${String(index).padStart(3, "0")}`, "completed", index);
  }
  const originalInfo = console.info;
  console.info = () => {};
  const compacted = (() => {
    try {
      return store.runRetention({
        rawEvidenceBefore: WORKFLOW_RETENTION_BATCH_SIZE + 1,
        completedRunsBefore: 0,
        maxCompletedRuns: 100,
        now: 1_000,
      });
    } finally {
      console.info = originalInfo;
    }
  })();
  assert.equal(compacted.compactedRunIds.length, WORKFLOW_RETENTION_BATCH_SIZE);
  const uncompacted = db.prepare(
    `SELECT COUNT(*) AS count FROM workflow_runs WHERE evidence_pruned_at IS NULL`,
  ).get() as { count: number };
  assert.equal(uncompacted.count, 1);
  assert.equal(store.runRetention({
    rawEvidenceBefore: WORKFLOW_RETENTION_BATCH_SIZE + 1,
    completedRunsBefore: 0,
    maxCompletedRuns: 100,
    now: 1_001,
  }).compactedRunIds.length, 1);

  clearWorkflowTables(db);
  for (let index = 1; index <= WORKFLOW_RETENTION_BATCH_SIZE + 101; index += 1) {
    insertRun(`delete-${String(index).padStart(3, "0")}`, "completed", index);
  }
  const deleted = store.runRetention({
    rawEvidenceBefore: 0,
    completedRunsBefore: WORKFLOW_RETENTION_BATCH_SIZE + 101,
    maxCompletedRuns: 100,
    now: 1_000,
  });
  assert.equal(deleted.deletedRunIds.length, WORKFLOW_RETENTION_BATCH_SIZE);
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS count FROM workflow_runs`).get() as { count: number }).count,
    101,
  );
});

test("manager publishes committed run removals and isolates retention sweep failure", async () => {
  seedReusableCatalog();
  for (let index = 1; index <= 1_002; index += 1) {
    insertRun(`sse-${String(index).padStart(3, "0")}`, "completed", index);
  }
  const registry = new Registry();
  registry.initializeWorkflowRuns(store.listRunSummaries());
  const manager = new WorkflowManager(registry, store, {
    retentionIntervalMs: 60 * 60 * 1_000,
  });
  registry.applyDiscovery([]);
  const removed: string[] = [];
  const unsubscribe = registry.subscribe((event) => {
    if (event.type === "workflow_run_remove") removed.push(event.id);
  });
  const originalInfo = console.info;
  console.info = () => {};
  try {
    manager.start();
    assert.deepEqual(removed, ["sse-001", "sse-002"]);
  } finally {
    console.info = originalInfo;
    unsubscribe();
    await manager.stop();
  }

  clearWorkflowTables(db);
  const isolatedRegistry = new Registry();
  const isolated = new WorkflowManager(isolatedRegistry, store, {
    retentionIntervalMs: 60 * 60 * 1_000,
    runRetention: () => {
      throw new Error("payload-shaped secret must not escape");
    },
  });
  isolatedRegistry.applyDiscovery([]);
  const originalError = console.error;
  const logs: string[] = [];
  console.error = (value?: unknown) => { logs.push(String(value)); };
  try {
    isolated.start();
    assert.equal(isolated.status().lastRetentionError, "retention_failed");
    assert.ok(isolated.status().lastRecoveryAt);
    assert.doesNotMatch(logs.join("\n"), /payload-shaped secret/);
  } finally {
    console.error = originalError;
    await isolated.stop();
  }
});

function insertCoverageStaging(stagingId: string, submissionId: string | null, state = "reserved"): void {
  db.prepare(
    `INSERT INTO workflow_evidence_coverage_staging (
       id, note_key, client_criterion_id, criterion, proof_class, repository_scope,
       source_root, links_json, generation, state, created_at, updated_at
     ) VALUES (?, 'note', ?, 'criterion', 'observed', 'repo-01', '/repo', '[]', 1, ?, 1, 1)`,
  ).run(stagingId, `criterion-${stagingId}`, state);
  if (submissionId === null) return;
  db.prepare(
    `INSERT INTO workflow_submission_evidence_coverage (
       submission_id, staging_id, client_criterion_id, criterion, proof_class,
       repository_scope, links_json, generation, created_at, updated_at
     ) VALUES (?, ?, ?, 'criterion', 'observed', 'repo-01', '[]', 1, 1, 1)`,
  ).run(submissionId, stagingId, `criterion-${stagingId}`);
}

test("deleting runs drops their orphaned reserved coverage staging and keeps rows still in use", () => {
  for (const id of ["gone-1", "gone-2"]) {
    insertRun(id, "completed", 1);
    insertSubmission(`submission-${id}`, id);
    insertCoverageStaging(`coverage-${id}`, `submission-${id}`);
  }
  insertRun("kept", "completed", 5);
  insertSubmission("submission-kept", "kept");
  insertCoverageStaging("coverage-kept", "submission-kept");
  insertCoverageStaging("coverage-staged", null, "staged");

  const result = store.runRetention({
    rawEvidenceBefore: 0,
    completedRunsBefore: 2,
    maxCompletedRuns: 1,
    now: 20,
  });

  assert.deepEqual([...result.deletedRunIds].sort(), ["gone-1", "gone-2"]);
  const remaining = (db.prepare(
    `SELECT id FROM workflow_evidence_coverage_staging ORDER BY id`,
  ).all() as Array<{ id: string }>).map((row) => row.id);
  assert.deepEqual(remaining, ["coverage-kept", "coverage-staged"]);
});

test("the orphaned coverage staging sweep finds coverage by index, not by table scan", () => {
  const plan = (db.prepare(
    `EXPLAIN QUERY PLAN
     DELETE FROM workflow_evidence_coverage_staging
      WHERE state = 'reserved'
        AND NOT EXISTS (
          SELECT 1 FROM workflow_submission_evidence_coverage c
           WHERE c.staging_id = workflow_evidence_coverage_staging.id
        )`,
  ).all() as Array<{ detail: string }>).map((row) => row.detail);
  assert.ok(
    plan.some((detail) => detail.includes("idx_workflow_submission_evidence_coverage_staging")),
    plan.join("\n"),
  );
});
