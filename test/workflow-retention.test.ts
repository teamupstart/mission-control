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
  phase = status === "blocked" ? "capture_interrupted" : "phase",
): void {
  db.prepare(
    `INSERT INTO workflow_runs (
       id, binding_id, workflow_version_id, status, current_phase, max_repair_rounds,
       trigger_source, trigger_key, started_at, updated_at, completed_at
     ) VALUES (?, 'binding', 'version', ?, ?, 5, 'manual', ?, 1, ?, ?)`,
  ).run(id, status, phase, `trigger:${id}`, completedAt ?? 1, completedAt);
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

for (const previousVersion of [73, 84, 88, 90, 91]) {
  test(`schema ${previousVersion} backfills only bindings with existing runs and preserves the marker after expiry`, async () => {
    const { upgradeDatabaseToCurrentSchema } = await import("../src/server/db.ts");
    seedReusableCatalog();
    store.insertBinding({
      ...store.getBinding("binding")!, id: "unused-binding", noteKey: "unused-note", sessionId: "unused", now: 1,
    });
    db.exec(`DROP TRIGGER workflow_binding_mark_run;
      ALTER TABLE workflow_bindings DROP COLUMN has_run;
      PRAGMA user_version = ${previousVersion}`);
    insertRun("previous", "completed", 1);
    upgradeDatabaseToCurrentSchema(db);
    assert.equal(store.bindingHasRun("binding"), true);
    assert.equal(store.bindingHasRun("unused-binding"), false);
    const sweep = store.runRetention({
      mode: "age-only", rawEvidenceBefore: 0, completedRunsBefore: 1, maxCompletedRuns: 1000, now: 2,
    });
    assert.deepEqual(sweep.deletedRunIds, ["previous"]);
    upgradeDatabaseToCurrentSchema(db);
    assert.equal(new WorkflowStore(db).bindingHasRun("binding"), true);
    assert.equal(store.bindingHasRun("unused-binding"), false);
  });
}

test("retention config defaults old blobs and rejects unsafe ranges", () => {
  assert.deepEqual(WorkflowConfigSchema.parse({}), DEFAULT_WORKFLOW_CONFIG);
  assert.throws(() => WorkflowConfigSchema.parse({
    retention: { rawEvidenceDays: 0, completedRunDays: 29, maxCompletedRuns: 99 },
  }));
});

test("standalone and store sweeps require an explicit retention mode before changing history", async () => {
  const { runWorkflowRetention } = await import("../src/server/workflows/retention.ts");
  insertRun("finished", "completed", 1);
  const now = 31 * 86_400_000;
  const limits = { rawEvidenceDays: 30, completedRunDays: 30, maxCompletedRuns: 1000 };
  // @ts-expect-error Check that an untyped caller cannot silently select a retention policy.
  assert.throws(() => runWorkflowRetention(store, { limits }, now), /retention mode is required/);
  // @ts-expect-error Direct store callers must select a policy too.
  assert.throws(() => store.runRetention({ rawEvidenceBefore: now, completedRunsBefore: now, maxCompletedRuns: 0, now }), /retention mode is required/);
  assert.equal(store.getRun("finished")?.evidencePrunedAt, null);
  assert.deepEqual(runWorkflowRetention(store, { mode: "legacy", limits }, now).deletedRunIds, []);
  assert.deepEqual(runWorkflowRetention(store, { mode: "age-only", limits }, now).deletedRunIds, ["finished"]);
});

test("a Foreman completion without an accepted publication ages out on a live binding", t => {
  seedReusableCatalog();
  db.exec("UPDATE workflow_bindings SET state='active', trigger_mode='foreman_complete', note_key='no-publication'");
  db.exec("INSERT INTO session_work_cycles(logical_key, generation, updated_at) VALUES ('no-publication', 4, 1)");
  t.after(() => db.exec("DELETE FROM session_work_cycles WHERE logical_key='no-publication'"));
  insertRun("finished", "completed", 1);
  insertSubmission("review", "finished");
  db.exec("UPDATE workflow_runs SET trigger_source='foreman', current_phase='complete', publication_handoff_generation=4");
  const limits = { mode: "age-only" as const, maxCompletedRuns: 1000, now: 2, rawEvidenceBefore: 1 };
  assert.deepEqual(store.runRetention({ ...limits, completedRunsBefore: 0 }).compactedRunIds, ["finished"]);
  assert.deepEqual(store.runRetention({ ...limits, completedRunsBefore: 1 }).deletedRunIds, ["finished"]);
});

test("Foreman retention preserves publication evidence through the armed CI follow-up generation", t => {
  seedReusableCatalog();
  const note = "ci-only-publication";
  const ciGeneration = 5;
  db.prepare("UPDATE workflow_bindings SET state='active', trigger_mode='foreman_complete', note_key=? WHERE id='binding'").run(note);
  db.prepare("INSERT INTO session_work_cycles(logical_key, generation, updated_at) VALUES (?, ?, 1)").run(note, ciGeneration - 1);
  t.after(() => db.prepare("DELETE FROM session_work_cycles WHERE logical_key=?").run(note));
  insertRun("published", "completed", 1);
  insertSubmission("review", "published");
  const rawEvidence = "accepted publication check output";
  insertTextArtifact("review", "accepted-proof", rawEvidence);
  // Isolate the CI window from both the initial handoff and a duplicate's recovery receipt.
  db.prepare(`UPDATE workflow_runs SET trigger_source='foreman', current_phase='complete',
    publication_handoff_generation=NULL, publication_ci_generation=? WHERE id='published'`).run(ciGeneration);
  db.prepare(`INSERT INTO workflow_node_attempts (id, submission_id, node_id, attempt, state,
    session_action_snapshot_json, output_json, input_fingerprint, created_at, updated_at)
    VALUES ('pr-action', 'review', 'publish', 1, 'completed', ?, ?, 'fp', 1, 1)`).run(
    JSON.stringify({ completion: { kind: "pull_request" } }),
    JSON.stringify({ expectation: { kind: "pull_request", acceptedContentTreeOid: "a".repeat(40) }, continuationSubmissionId: "publication" }),
  );
  db.exec(`INSERT INTO workflow_submissions (id, run_id, round, segment, parent_submission_id,
    continuation_node_id, continuation_node_attempt_id, mode, trigger_source, trigger_key,
    evidence_fingerprint, context_json, evidence_json, status, created_at, updated_at, completed_at)
    SELECT 'publication', run_id, round, 1, id, 'publish', 'pr-action', mode, trigger_source,
      'publication-key', evidence_fingerprint, context_json, evidence_json, status, 1, 1, 1
    FROM workflow_submissions WHERE id='review'`);

  const sweep = () => store.runRetention({
    mode: "age-only", completedRunsBefore: 10, rawEvidenceBefore: 10, maxCompletedRuns: 1000, now: 11,
  });
  const advance = () => db.prepare("UPDATE session_work_cycles SET generation=generation+1 WHERE logical_key=?").run(note);
  for (const generation of [ciGeneration - 1, ciGeneration]) {
    const result = sweep();
    assert.equal(result.failedRunCount, 0);
    assert.deepEqual(result.compactedRunIds, [], `generation ${generation}`);
    assert.deepEqual(result.deletedRunIds, [], `generation ${generation}`);
    assert.equal(store.getRun("published")?.evidencePrunedAt, null);
    assert.equal(store.listSubmissionTextArtifacts("review")[0]?.content, rawEvidence);
    advance();
  }
  assert.deepEqual(sweep().deletedRunIds, ["published"]);
  assert.equal(store.getRun("published"), null);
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
    mode: "legacy",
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
    mode: "legacy",
    rawEvidenceBefore: 10,
    completedRunsBefore: 0,
    maxCompletedRuns: 100,
    now: 21,
  });
  assert.deepEqual(repeated, {
    compactedRunIds: [],
    deletedRunIds: [],
    failedRunCount: 0,
    finishedBatchFull: false,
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
    mode: "legacy",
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
    mode: "legacy",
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
  const compact = () => store.runRetention({ mode: "legacy", rawEvidenceBefore: 10, completedRunsBefore: 0, maxCompletedRuns: 100, now: 10 }).compactedRunIds;
  const sweep = () => store.runRetention({ mode: "legacy", rawEvidenceBefore: 0, completedRunsBefore: 10, maxCompletedRuns: 0, now: 10 }).deletedRunIds;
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
    mode: "legacy",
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
        mode: "legacy",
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
    mode: "legacy",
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
    mode: "legacy",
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

test("upgrade applies 30-day cleanup automatically and measures blocked-run history from cancellation", async t => {
  const { getWorkflowPolicy } = await import("../src/server/workflows/config.ts");
  const { setAppConfig, deleteAppConfig } = await import("../src/server/db.ts");
  const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
  setAppConfig(APP_CONFIG_ENTRIES.workflows, { liveEnabled: false, repoAllowlist: [] });
  t.after(() => deleteAppConfig(APP_CONFIG_ENTRIES.workflows));
  const registry = new Registry();
  const day = 86_400_000;
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  let manager = new WorkflowManager(registry, store);
  try {
    assert.equal(getWorkflowPolicy().retention.completedRunDays, 30);
    seedReusableCatalog();
    insertRun("finished", "completed", now - 31 * day);
    insertRun("cancelled-old", "cancelled", now - 31 * day);
    insertRun("recent", "cancelled", now - 29 * day);
    insertRun("stale", "blocked", null);
    insertSubmission("stale-sub", "stale");
    db.exec("UPDATE workflow_runs SET current_phase='round_limit' WHERE id='stale'");
    db.exec("UPDATE workflow_submissions SET round=8 WHERE id='stale-sub'");
    assert.equal(manager.grantRepairRounds("stale", { requestId: "before-expiry", rounds: 1 }, 2).ok, true);
    insertRun("update-only", "blocked", null);
    db.prepare("UPDATE workflow_runs SET updated_at=? WHERE id='update-only'").run(now);
    insertRun("recent-activity", "blocked", null);
    store.appendEvent("recent-activity", "operator_note", {}, now);
    insertRun("pinned", "blocked", null);
    insertSubmission("pinned-sub", "pinned");
    db.exec(`INSERT INTO workflow_deliveries (id, run_id, submission_id, kind, session_id,
      note_key, payload, payload_sha256, state, created_at, updated_at)
      VALUES ('pending','pinned','pinned-sub','persona_feedback','s','n','p','sha','uncertain',1,1)`);
    registry.applyDiscovery([]);
    manager.start();
    assert.equal(store.getRun("finished"), null);
    assert.equal(store.getRun("cancelled-old"), null);
    assert.ok(store.getRun("recent"));
    assert.equal(store.getRun("stale")?.status, "cancelled");
    assert.equal(store.getRun("stale")?.completedAt, now);
    const denied = manager.grantRepairRounds("stale", { requestId: "after-expiry", rounds: 1 });
    assert.equal(denied.ok ? "granted" : denied.reason, "run_not_waiting");
    assert.equal(store.getRun("stale")?.status, "cancelled");
    assert.equal(store.getRun("recent-activity")?.status, "blocked");
    assert.equal(store.getRun("pinned")?.status, "blocked");
    // Restart against the same durable rows on either side of the deletion boundary.
    // Recovery performs the same sweep as the daily timer.
    const recoverAt = async (at: number) => {
      await manager.stop();
      t.mock.timers.setTime(at);
      manager = new WorkflowManager(registry, store);
      manager.start();
    };
    await recoverAt(now + 30 * day - 1);
    assert.equal(store.getRun("update-only")?.status, "blocked");
    assert.equal(store.getRun("stale")?.completedAt, now);
    assert.equal(store.getRun("recent-activity")?.status, "blocked");
    await recoverAt(now + 30 * day);
    assert.equal(store.getRun("update-only")?.status, "cancelled");
    assert.equal(store.getRun("stale"), null);
    assert.equal(store.getRun("recent-activity")?.status, "cancelled");
    assert.equal(store.getRun("recent-activity")?.completedAt, now + 30 * day);
    assert.equal(store.getRun("pinned")?.status, "blocked");
  } finally {
    await manager.stop();
  }
});

test("retention skips unknown blocked phases before selecting a batch for cancellation", async () => {
  seedReusableCatalog();
  for (let i = 0; i < WORKFLOW_RETENTION_BATCH_SIZE; i++) {
    insertRun(`legacy-${i}`, "blocked", null, "unrecognized_phase");
  }
  insertRun("z-known", "blocked", null);
  const registry = new Registry();
  registry.applyDiscovery([]);
  const manager = new WorkflowManager(registry, store);
  try {
    manager.start();
    assert.equal(store.getRun("z-known")?.status, "cancelled");
    const preserved = db.prepare(
      "SELECT COUNT(*) AS count FROM workflow_runs WHERE current_phase = 'unrecognized_phase' AND status = 'blocked' AND completed_at IS NULL",
    ).get();
    assert.equal(preserved?.count, WORKFLOW_RETENTION_BATCH_SIZE);
  } finally {
    await manager.stop();
  }
});

test("Inspector observation resets across restarts preserve a block's inactivity cutoff", async t => {
  const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
  const { enabled } = getInspectorConfig();
  setInspectorConfig({ enabled: false });
  t.after(() => { setInspectorConfig({ enabled }); });
  const blockedAt = Date.now();
  const day = 86_400_000;
  const cutoff = blockedAt + 30 * day;
  t.mock.timers.enable({ apis: ["Date"], now: blockedAt });
  seedReusableCatalog();
  const state = {
    prKey: "owner/repo#31", prUrl: "https://github.com/owner/repo/pull/31",
    targetHeadSha: "head-a", failedHeadSha: "head-a", enteredAt: blockedAt - 1,
    lastObservedAt: blockedAt, observedHeadSha: "head-b", reviewPosture: "live",
    waitReason: "head_mismatch", findingFingerprints: [],
  };
  for (const id of ["stale-gate", "recent-gate"]) {
    insertRun(id, "running", null);
    store.setRunState(id, "blocked", "inspector_head_mismatch", state, blockedAt);
  }
  insertRun("new-block", "running", null);
  store.setRunState("new-block", "waiting_for_inspector", "inspector_review",
    { ...state, waitReason: "review_pending" }, blockedAt);
  const registry = new Registry();
  registry.applyDiscovery([]);
  const restartAt = async (at: number) => {
    t.mock.timers.setTime(at);
    const manager = new WorkflowManager(registry, store);
    try { manager.start(); } finally { await manager.stop(); }
  };
  await restartAt(blockedAt + 10 * day);
  const recovered = store.getRun("stale-gate")!;
  assert.deepEqual(recovered.gateState, { ...state, lastObservedAt: null, observedHeadSha: null });
  assert.equal(recovered.updatedAt, blockedAt);
  const newlyBlocked = store.getRun("new-block")!;
  assert.equal(newlyBlocked.currentPhase, "inspector_disabled");
  assert.equal(newlyBlocked.updatedAt, blockedAt + 10 * day);
  store.appendEvent("recent-gate", "operator_note", {}, blockedAt + 10 * day);

  await restartAt(cutoff - 1);
  assert.equal(store.getRun("stale-gate")?.status, "blocked");
  await restartAt(cutoff);
  assert.equal(store.getRun("stale-gate")?.status, "cancelled");
  assert.equal(store.getRun("stale-gate")?.completedAt, cutoff);
  assert.equal(store.getRun("recent-gate")?.status, "blocked");
  assert.equal(store.getRun("new-block")?.status, "blocked");
  await restartAt(cutoff + 10 * day);
  assert.equal(store.getRun("new-block")?.completedAt, cutoff + 10 * day);
  assert.equal(store.getRun("recent-gate")?.completedAt, cutoff + 10 * day);
});

test("unreadable retention pauses cleanup until an hourly retry can use the saved limits independently", async t => {
  const { setAppConfig, deleteAppConfig } = await import("../src/server/db.ts");
  const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
  const entry = APP_CONFIG_ENTRIES.workflows;
  t.after(() => deleteAppConfig(entry));
  const hour = 3_600_000;
  const day = 24 * hour;
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now });
  seedReusableCatalog();
  insertRun("keep", "completed", now - 45 * day);
  insertSubmission("keep-proof", "keep");
  insertRun("expire", "completed", now - 76 * day);
  insertRun("blocked", "blocked", null);
  db.prepare("UPDATE workflow_runs SET updated_at=? WHERE id='blocked'").run(now - 45 * day);
  setAppConfig(entry, { retention: { completedRunDays: -1 } });
  const registry = new Registry();
  const manager = new WorkflowManager(registry, store, { resumptionIntervalMs: 48 * hour });
  const assertPaused = () => {
    assert.equal(manager.status().lastRetentionError, "retention_config_invalid");
    assert.equal(store.getRun("keep")?.evidencePrunedAt, null);
    assert.equal(store.getRun("expire")?.status, "completed");
    assert.equal(store.getRun("blocked")?.status, "blocked");
  };
  const tick = async () => {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(hour);
  };
  try {
    registry.applyDiscovery([]);
    manager.start();
    assertPaused();
    for (const unreadable of ["{", "null", "[]", '{"retention":null}']) {
      db.prepare("UPDATE app_config SET value=? WHERE key=?").run(unreadable, entry.key);
      await tick();
      assertPaused();
    }
    setAppConfig(entry, { checksEnabled: "unreadable", retention: { completedRunDays: 75, rawEvidenceDays: 90 } } as never);
    await tick();
    assert.equal(manager.status().lastRetentionError, null);
    assert.equal(store.getRun("keep")?.evidencePrunedAt, null);
    assert.equal(store.getRun("blocked")?.status, "blocked");
    assert.equal(store.getRun("expire"), null);
    setAppConfig(entry, { retention: null } as never);
    await tick();
    assert.equal(manager.status().lastRetentionError, "retention_config_invalid");
    setAppConfig(entry, { retention: { completedRunDays: 75 } });
    await tick();
    assert.equal(manager.status().lastRetentionError, null);
    assert.equal(manager.status().lastRetentionAt, Date.now());
  } finally { await manager.stop(); }
});

test("an hourly sweep retries publishing committed deletions before starting the daily interval", async t => {
  const hour = 3_600_000;
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  applyFeatureFlagIntent({ kind: "flag", id: "workflow-history-retention", enabled: true });
  seedReusableCatalog();
  insertRun("expired", "completed", 1);
  insertRun("healthy", "completed", 2);
  const registry = new Registry();
  registry.initializeWorkflowRuns(store.listRunSummaries());
  const manager = new WorkflowManager(registry, store, { resumptionIntervalMs: 48 * hour });
  t.after(() => manager.stop());
  const publishRemoval = registry.removeWorkflowRun.bind(registry);
  const remove = t.mock.method(registry, "removeWorkflowRun");
  let fault = true;
  remove.mock.mockImplementation((id: string) => {
    if (fault && id === "expired") throw new Error("publication failed");
    publishRemoval(id);
  });
  registry.applyDiscovery([]);
  manager.start();
  assert.equal(store.getRun("expired"), null);
  assert.equal(manager.status().lastRetentionError, "retention_partial_failure");
  assert.equal(manager.status().lastRetentionDeleted, 2);
  assert.deepEqual(remove.mock.calls.map(call => call.arguments[0]), ["expired", "healthy"]);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(hour);
  assert.equal(manager.status().lastRetentionError, "retention_partial_failure");
  fault = false;
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(hour);
  assert.deepEqual(remove.mock.calls.map(call => call.arguments[0]), ["expired", "healthy", "expired", "expired"]);
  assert.equal(manager.status().lastRetentionError, null);
});

test("an hourly sweep republishes a committed inactivity cancellation without cancelling again", async t => {
  const hour = 3_600_000;
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  applyFeatureFlagIntent({ kind: "flag", id: "workflow-history-retention", enabled: true });
  seedReusableCatalog();
  insertRun("inactive", "blocked", null);
  const registry = new Registry();
  registry.initializeWorkflowRuns(store.listRunSummaries());
  const manager = new WorkflowManager(registry, store, { resumptionIntervalMs: 48 * hour });
  t.after(() => manager.stop());
  const cancel = t.mock.method(store, "cancelRun");
  const publish = registry.upsertWorkflowRun.bind(registry);
  let attempts = 0;
  t.mock.method(registry, "upsertWorkflowRun", (run: Parameters<typeof publish>[0]) => {
    if (run.status === "cancelled" && ++attempts === 1) throw new Error("publication failed");
    publish(run);
  });
  registry.applyDiscovery([]);
  manager.start();
  assert.equal(store.getRun("inactive")?.status, "cancelled");
  assert.equal(manager.status().lastRetentionError, "retention_partial_failure");
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(hour);
  assert.equal(attempts, 2);
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal(manager.status().lastRetentionError, null);
});

test("manager publishes committed run removals and isolates retention sweep failure", async () => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  applyFeatureFlagIntent({ kind: "flag", id: "workflow-history-retention", enabled: false });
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
    mode: "legacy",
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

test("legacy retention sweeps finished history hourly and leaves stale blocked runs recoverable", async t => {
  const { applyFeatureFlagIntent, featureEnabled } = await import("../src/server/feature-flags/index.ts");
  const { WORKFLOW_HISTORY_RETENTION_FLAG: id } = await import("../src/shared/feature-flag-registry.ts");
  const previous = featureEnabled(id);
  assert.ok(applyFeatureFlagIntent({ kind: "flag", id, enabled: false }).ok);
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id, enabled: previous }); });
  const hour = 3_600_000;
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: start });
  seedReusableCatalog();
  // Two runs reach 180 days between sweeps. Only the oldest falls outside the newest 1,000.
  const finishedAt = start - 180 * 24 * hour + hour / 2;
  insertRun("oldest", "completed", finishedAt);
  insertRun("inside-floor", "completed", finishedAt + 1);
  for (let i = 0; i < 999; i++) insertRun(`recent-${i}`, "completed", start);
  insertRun("stale", "blocked", null);

  const registry = new Registry();
  registry.applyDiscovery([]);
  const manager = new WorkflowManager(registry, store, { resumptionIntervalMs: 48 * hour });
  try {
    manager.start();
    assert.equal(manager.status().lastRetentionAt, start);
    assert.equal(store.getRun("oldest")?.status, "completed");
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(hour - 1);
    assert.equal(store.getRun("oldest")?.status, "completed");
    t.mock.timers.tick(1);
    assert.equal(manager.status().lastRetentionAt, start + hour);
    assert.equal(manager.status().lastRetentionDeleted, 1);
    assert.equal(store.getRun("oldest"), null);
    assert.equal(store.getRun("inside-floor")?.status, "completed");
    const blocked = store.getRun("stale");
    assert.equal(blocked?.status, "blocked");
    assert.equal(blocked.completedAt, null);
  } finally { await manager.stop(); }
});

test("daily sweeps use the same saved 75-day cutoff for blocked and finished runs", async t => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { WORKFLOW_HISTORY_RETENTION_FLAG: id } = await import("../src/shared/feature-flag-registry.ts");
  const { patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
  const hour = 3_600_000;
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: start });
  applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
  patchWorkflowPolicy({ retention: { completedRunDays: 75 } });
  const registry = new Registry();
  const blocked = t.mock.method(store, "staleBlockedRuns");
  const finished = t.mock.method(store, "runRetention");
  const manager = new WorkflowManager(registry, store, { resumptionIntervalMs: 48 * hour });
  try {
    registry.applyDiscovery([]);
    manager.start();
    for (let i = 0; i < 24; i++) {
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(hour);
    }
    const sweeps = finished.mock.calls.map(call => call.arguments[0]);
    const epochs = [start, start + 24 * hour];
    const cutoffs = epochs.map(now => now - 75 * 24 * hour);
    assert.deepEqual(sweeps.map(sweep => sweep.now), epochs);
    assert.deepEqual(sweeps.map(sweep => sweep.completedRunsBefore), cutoffs);
    assert.deepEqual(blocked.mock.calls.map(call => call.arguments[0]), cutoffs);
  } finally {
    await manager.stop();
    applyFeatureFlagIntent({ kind: "flag", id, enabled: false });
  }
});

test("a sending delivery protects a stale blocked run until the send settles", () => {
  insertRun("sending-run", "blocked", null);
  insertSubmission("sending-sub", "sending-run");
  db.exec(`INSERT INTO workflow_deliveries (id, run_id, submission_id, kind, session_id,
      note_key, payload, payload_sha256, state, created_at, updated_at)
      VALUES ('sending-delivery','sending-run','sending-sub','persona_feedback','s','n','p','sha','sending',1,1)`);
  assert.deepEqual(store.staleBlockedRuns(10).map(row => row.id), []);
  assert.equal(store.getRun("sending-run")?.status, "blocked");
  db.exec("UPDATE workflow_deliveries SET state='delivered' WHERE id='sending-delivery'");
  assert.deepEqual(store.staleBlockedRuns(10).map(row => row.id), ["sending-run"]);
});

test("a repository workload and its local owner independently protect a stale block", () => {
  insertRun("owned", "blocked", null);
  insertSubmission("owned-sub", "owned");
  insertCommandArtifact("owned", "owned-sub", "owned-attempt");
  store.insertLlmCall({
    id: "owned-call", runId: "owned", submissionId: "owned-sub", nodeAttemptId: "owned-attempt",
    purpose: "persona_review", runner: "claude", model: "fixture", attempt: 1, state: "cancelled",
    startedAt: 1, finishedAt: 2, durationMs: 1, inputBytes: 0, outputBytes: 0, costUsd: null, errorCode: null,
  });
  db.exec(`INSERT INTO workflow_repository_workloads(id,attempt_id,digest,state,deadline)
    VALUES ('owned-call','owned-attempt','digest','cancellation_pending',1)`);
  assert.deepEqual(store.staleBlockedRuns(10).map(row => row.id), []);
  db.exec("INSERT INTO workflow_repository_local_owners(workload_id) VALUES('owned-call')");
  db.exec("UPDATE workflow_repository_workloads SET state='failed' WHERE id='owned-call'");
  assert.deepEqual(store.staleBlockedRuns(10).map(row => row.id), []);
  assert.equal(store.getRun("owned")?.status, "blocked");
  db.exec("DELETE FROM workflow_repository_local_owners WHERE workload_id='owned-call'");
  assert.deepEqual(store.staleBlockedRuns(10).map(row => row.id), ["owned"]);
});

test("a stale block with fresh activity during the cancellation batch stays recoverable", async t => {
  seedReusableCatalog();
  insertRun("a-first", "blocked", null);
  insertRun("b-active-again", "blocked", null);
  const registry = new Registry();
  const manager = new WorkflowManager(registry, store);
  t.after(() => manager.stop());
  const cancel = manager.cancel.bind(manager);
  t.mock.method(manager, "cancel", (id: string, reason: string, at: number) => {
    const result = cancel(id, reason, at);
    store.appendEvent("b-active-again", "inspector_recheck_requested", {}, at);
    return result;
  });
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { WORKFLOW_HISTORY_RETENTION_FLAG: id } = await import("../src/shared/feature-flag-registry.ts");
  applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
  registry.applyDiscovery([]);
  manager.start();
  assert.equal(store.getRun("a-first")?.status, "cancelled");
  assert.equal(store.getRun("b-active-again")?.status, "blocked");
});

for (const scenario of ["full batch", "rejected cancellation", "thrown cancellation"] as const) {
  test(`history sweep retries hourly after ${scenario}`, async t => {
    const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
    const { WORKFLOW_HISTORY_RETENTION_FLAG: id } = await import("../src/shared/feature-flag-registry.ts");
    const hour = 3_600_000;
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    const registry = new Registry();
    const manager = new WorkflowManager(registry, store, { resumptionIntervalMs: 48 * hour });
    try {
      seedReusableCatalog();
      if (scenario === "full batch") {
        for (let i = 0; i <= WORKFLOW_RETENTION_BATCH_SIZE; i++) {
          insertRun(`block-${String(i).padStart(3, "0")}`, "blocked", null);
        }
      } else {
        insertRun("a-failure", "blocked", null);
        insertRun("b-healthy", "blocked", null);
        const cancel = manager.cancel.bind(manager);
        t.mock.method(manager, "cancel", (run: string, request: string, at: number) => {
          if (run !== "a-failure") return cancel(run, request, at);
          if (scenario === "thrown cancellation") throw new Error("fixture failure");
          return { ok: false, reason: "conflict", message: "fixture rejection" };
        });
      }
      registry.applyDiscovery([]);
      manager.start();
      const remaining = () => store.staleBlockedRuns(Date.now()).map(row => row.id);
      if (scenario === "full batch") {
        assert.deepEqual(remaining(), [`block-${WORKFLOW_RETENTION_BATCH_SIZE}`]);
        assert.equal(manager.status().lastRetentionError, null);
      } else {
        assert.deepEqual(remaining(), ["a-failure"]);
        assert.equal(store.getRun("a-failure")?.status, "blocked");
        assert.equal(store.getRun("b-healthy")?.status, "cancelled");
        assert.equal(manager.status().lastRetentionError, "retention_partial_failure");
        t.mock.restoreAll();
      }
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(hour - 1);
      assert.ok(remaining().length > 0);
      if (scenario !== "full batch") assert.equal(store.getRun("a-failure")?.completedAt, null);
      t.mock.timers.tick(1);
      assert.deepEqual(remaining(), []);
      if (scenario !== "full batch") {
        const retried = store.getRun("a-failure");
        assert.equal(retried?.status, "cancelled");
        assert.equal(retried?.completedAt, Date.now());
      }
      assert.equal(manager.status().lastRetentionError, null);
    } finally {
      await manager.stop();
      applyFeatureFlagIntent({ kind: "flag", id, enabled: false });
    }
  });
}

for (const stage of ["deletion", "compaction"] as const) {
  test(`a full ${stage} batch schedules hourly catch-up even when a selected row becomes ineligible`, async t => {
    const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
    const { WORKFLOW_HISTORY_RETENTION_FLAG: id } = await import("../src/shared/feature-flag-registry.ts");
    const { patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
    const hour = 3_600_000;
    const start = Date.now();
    const deleting = stage === "deletion";
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: start });
    const registry = new Registry();
    const manager = new WorkflowManager(registry, store, { resumptionIntervalMs: 48 * hour });
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    try {
      seedReusableCatalog();
      // At 45 days only the stage with the 30-day threshold can produce a backlog.
      patchWorkflowPolicy({ retention: {
        rawEvidenceDays: deleting ? 90 : 30, completedRunDays: deleting ? 30 : 90,
      } });
      let lastId = "";
      for (let i = 0; i <= WORKFLOW_RETENTION_BATCH_SIZE; i++) {
        lastId = `finished-${i}`;
        insertRun(lastId, "completed", start - 45 * 24 * hour + i);
        insertSubmission(`submission-${i}`, lastId);
      }
      // After selection, move the second candidate inside the retention period.
      // Its transaction skips it without failing or contributing to the success count.
      const operation = deleting ? "DELETE" : "UPDATE OF evidence_pruned_at";
      db.exec(`CREATE TEMP TRIGGER skip_selected_run AFTER ${operation} ON workflow_runs
        WHEN OLD.id = 'finished-0' BEGIN UPDATE workflow_runs SET completed_at = ${start} WHERE id = 'finished-1'; END`);
      t.after(() => { db.exec("DROP TRIGGER skip_selected_run"); });
      registry.applyDiscovery([]);
      manager.start();
      assert.equal(manager.status().lastRetentionError, null);
      assert.equal(manager.status().lastRetentionDeleted, deleting ? WORKFLOW_RETENTION_BATCH_SIZE - 1 : 0);
      assert.equal(manager.status().lastRetentionCompacted, deleting ? 0 : WORKFLOW_RETENTION_BATCH_SIZE - 1);
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(hour - 1);
      const pending = store.getRun(lastId);
      assert.ok(pending);
      assert.equal(pending.evidencePrunedAt, null);
      t.mock.timers.tick(1);
      assert.equal(manager.status().lastRetentionDeleted, deleting ? 1 : 0);
      assert.equal(manager.status().lastRetentionCompacted, deleting ? 0 : 1);
      if (deleting) assert.equal(store.getRun(lastId), null);
      else assert.equal(store.getRun(lastId)?.evidencePrunedAt, start + hour);
    } finally {
      await manager.stop();
      applyFeatureFlagIntent({ kind: "flag", id, enabled: false });
    }
  });
}

test("a per-run deletion failure retries the finished run at the next hourly tick", async t => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { WORKFLOW_HISTORY_RETENTION_FLAG: id } = await import("../src/shared/feature-flag-registry.ts");
  const { patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
  const hour = 3_600_000;
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: start });
  const registry = new Registry();
  const manager = new WorkflowManager(registry, store, { resumptionIntervalMs: 48 * hour });
  applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
  try {
    seedReusableCatalog();
    patchWorkflowPolicy({ retention: { rawEvidenceDays: 90, completedRunDays: 30 } });
    insertRun("retry-deletion", "completed", start - 45 * 24 * hour);
    db.exec(`CREATE TEMP TRIGGER fail_finished_deletion BEFORE DELETE ON workflow_runs
      WHEN OLD.id = 'retry-deletion'
      BEGIN SELECT RAISE(ABORT, 'fixture deletion failure'); END`);
    registry.applyDiscovery([]);
    manager.start();
    assert.equal(manager.status().lastRetentionError, "retention_partial_failure");
    assert.equal(manager.status().lastRetentionDeleted, 0);
    assert.equal(manager.status().lastRetentionCompacted, 0);
    db.exec("DROP TRIGGER fail_finished_deletion");
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(hour - 1);
    assert.equal(store.getRun("retry-deletion")?.status, "completed");
    assert.equal(manager.status().lastRetentionAt, start);
    t.mock.timers.tick(1);
    assert.equal(store.getRun("retry-deletion"), null);
    assert.equal(manager.status().lastRetentionAt, start + hour);
    assert.equal(manager.status().lastRetentionDeleted, 1);
    assert.equal(manager.status().lastRetentionError, null);
  } finally {
    db.exec("DROP TRIGGER IF EXISTS fail_finished_deletion");
    await manager.stop();
    applyFeatureFlagIntent({ kind: "flag", id, enabled: false });
  }
});

test("persistent blocked cancellations rotate behind later eligible runs and remain retryable", async t => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { WORKFLOW_HISTORY_RETENTION_FLAG: id } = await import("../src/shared/feature-flag-registry.ts");
  const hour = 3_600_000;
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  const registry = new Registry();
  const manager = new WorkflowManager(registry, store, { resumptionIntervalMs: 48 * hour });
  applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
  try {
    seedReusableCatalog();
    for (let i = 0; i < WORKFLOW_RETENTION_BATCH_SIZE; i++) insertRun(`a-failure-${i}`, "blocked", null);
    insertRun("z-healthy", "blocked", null);
    const cancel = manager.cancel.bind(manager);
    const attempts = t.mock.method(manager, "cancel", (run: string, request: string, at: number) => {
      if (run.startsWith("a-failure-")) return { ok: false, reason: "conflict", message: "persistent failure" };
      return cancel(run, request, at);
    });
    registry.applyDiscovery([]);
    manager.start();
    assert.equal(attempts.mock.callCount(), WORKFLOW_RETENTION_BATCH_SIZE);
    assert.equal(store.getRun("z-healthy")?.status, "blocked");
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(hour);
    assert.equal(store.getRun("z-healthy")?.status, "cancelled");
    assert.equal(manager.status().lastRetentionError, "retention_partial_failure");
    assert.equal(attempts.mock.callCount(), 2 * WORKFLOW_RETENTION_BATCH_SIZE);
    attempts.mock.restore();
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(hour);
    assert.deepEqual(store.staleBlockedRuns(Date.now()), []);
    assert.equal(manager.status().lastRetentionError, null);
  } finally {
    await manager.stop();
    applyFeatureFlagIntent({ kind: "flag", id, enabled: false });
  }
});

test("artifact reconciliation recovery clears health without repeating age-only history cleanup", async t => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { WORKFLOW_HISTORY_RETENTION_FLAG: id } = await import("../src/shared/feature-flag-registry.ts");
  const { WorkflowCommandArtifactService } = await import("../src/server/workflows/command-artifacts.ts");
  const { getWorkflowPolicy } = await import("../src/server/workflows/config.ts");
  const artifacts = new WorkflowCommandArtifactService(db, tempDir("retention-reconcile-"));
  const reconcile = t.mock.method(artifacts, "reconcile");
  reconcile.mock.mockImplementationOnce(() => { throw new Error("temporary artifact failure"); });
  const hour = 3_600_000;
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: start });
  const registry = new Registry();
  const history = t.mock.fn(store.runRetention.bind(store));
  const manager = new WorkflowManager(registry, store, {
    commandArtifacts: artifacts, runRetention: history, resumptionIntervalMs: 48 * hour,
  });
  applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
  try {
    seedReusableCatalog();
    insertRun("expired", "completed", 1);
    registry.applyDiscovery([]);
    manager.start();
    const limits = getWorkflowPolicy().retention;
    assert.deepEqual(history.mock.calls[0]?.arguments, [{
      now: start, mode: "age-only", maxCompletedRuns: limits.maxCompletedRuns,
      rawEvidenceBefore: start - limits.rawEvidenceDays * 24 * hour,
      completedRunsBefore: start - limits.completedRunDays * 24 * hour,
    }]);
    assert.equal(manager.status().lastRetentionError, "retention_failed");
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(hour);
    assert.equal(reconcile.mock.callCount(), 2);
    assert.equal(history.mock.callCount(), 1);
    assert.equal(manager.status().lastRetentionError, null);
    assert.equal(manager.status().lastRetentionDeleted, 1);
    assert.equal(manager.status().lastRetentionAt, start);
  } finally {
    await manager.stop();
    applyFeatureFlagIntent({ kind: "flag", id, enabled: false });
  }
});

test("hourly compaction reaches newer evidence past a full batch of failures and retries the failed rows", async t => {
  const { applyFeatureFlagIntent, featureEnabled } = await import("../src/server/feature-flags/index.ts");
  const { WORKFLOW_HISTORY_RETENTION_FLAG: id } = await import("../src/shared/feature-flag-registry.ts");
  const { patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
  const previous = featureEnabled(id);
  applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id, enabled: previous }); });
  const hour = 3_600_000;
  const now = Date.now();
  const finishedAt = now - 45 * 24 * hour;
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now });
  seedReusableCatalog();
  patchWorkflowPolicy({ retention: { rawEvidenceDays: 30, completedRunDays: 90 } });
  for (let i = 0; i < WORKFLOW_RETENTION_BATCH_SIZE; i++) {
    insertRun(`fault-${i}`, "completed", finishedAt);
    insertRawSubmission(`sub-${i}`, `fault-${i}`, "full_workflow", "{", "completed");
  }
  insertRun("later", "completed", finishedAt + 1);
  insertSubmission("later-sub", "later");
  const registry = new Registry();
  registry.applyDiscovery([]);
  const manager = new WorkflowManager(registry, store, { resumptionIntervalMs: 48 * hour });
  try {
    manager.start();
    assert.equal(manager.status().lastRetentionError, "retention_partial_failure");
    assert.equal(manager.status().lastRetentionCompacted, 0);
    assert.equal(store.getRun("later")?.evidencePrunedAt, null);
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(hour);
    assert.equal(store.getRun("later")?.evidencePrunedAt, now + hour);
    const later = store.getSubmission("later-sub");
    assert.ok(later);
    assert.equal((later.context as unknown as WorkflowContextSnapshot).evidence.diff, "");
    assert.equal(manager.status().lastRetentionCompacted, 1);
    assert.equal(manager.status().lastRetentionError, "retention_partial_failure");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM workflow_runs WHERE evidence_pruned_at IS NULL").get()?.n,
      WORKFLOW_RETENTION_BATCH_SIZE);
    db.prepare("UPDATE workflow_submissions SET context_json = ? WHERE context_json = '{'").run(JSON.stringify(context));
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(hour);
    assert.equal(manager.status().lastRetentionCompacted, WORKFLOW_RETENTION_BATCH_SIZE);
    assert.equal(manager.status().lastRetentionError, null);
    for (let i = 0; i < WORKFLOW_RETENTION_BATCH_SIZE; i++) {
      assert.equal(store.getRun(`fault-${i}`)?.evidencePrunedAt, now + 2 * hour);
      const submission = store.getSubmission(`sub-${i}`);
      assert.ok(submission);
      const snapshot = submission.context as unknown as WorkflowContextSnapshot;
      assert.equal(snapshot.evidence.retention?.state, "pruned");
      assert.equal(snapshot.evidence.diff, "");
      assert.deepEqual(snapshot.evidence.transcript, []);
    }
  } finally { await manager.stop(); }
});

for (const mode of ["age-only", "legacy"] as const) {
  test(`${mode} deletion passes a full batch of persistent failures and retries them after recovery`, async t => {
    const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
    const { WORKFLOW_HISTORY_RETENTION_FLAG: id } = await import("../src/shared/feature-flag-registry.ts");
    const { patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
    const hour = 3_600_000;
    const now = Date.now();
    const finishedAt = now - 45 * 24 * hour;
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now });
    const registry = new Registry();
    const manager = new WorkflowManager(registry, store, { resumptionIntervalMs: 48 * hour });
    applyFeatureFlagIntent({ kind: "flag", id, enabled: mode === "age-only" });
    try {
      seedReusableCatalog();
      patchWorkflowPolicy({ retention: { rawEvidenceDays: 90, completedRunDays: 30, maxCompletedRuns: 100 } });
      for (let i = 0; i < WORKFLOW_RETENTION_BATCH_SIZE; i++) insertRun(`fault-${i}`, "completed", finishedAt);
      insertRun("later", "cancelled", finishedAt + 1);
      const floorSize = mode === "legacy" ? 100 : 0;
      for (let i = 0; i < floorSize; i++) insertRun(`keep-${i}`, "completed", finishedAt + 2);
      db.exec(`CREATE TEMP TRIGGER reject_oldest_deletions BEFORE DELETE ON workflow_runs
        WHEN OLD.id LIKE 'fault-%' BEGIN SELECT RAISE(ABORT, 'persistent deletion failure'); END`);
      registry.applyDiscovery([]);
      manager.start();
      assert.equal(manager.status().lastRetentionDeleted, 0);
      assert.equal(manager.status().lastRetentionError, "retention_partial_failure");
      assert.ok(store.getRun("later"));
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(hour);
      assert.equal(store.getRun("later"), null);
      assert.equal(manager.status().lastRetentionDeleted, 1);
      assert.equal(store.workflowStatusCounts().completedRunCount, floorSize + WORKFLOW_RETENTION_BATCH_SIZE);
      db.exec("DROP TRIGGER reject_oldest_deletions");
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(hour);
      assert.equal(manager.status().lastRetentionDeleted, WORKFLOW_RETENTION_BATCH_SIZE);
      assert.equal(manager.status().lastRetentionError, null);
      assert.equal(store.workflowStatusCounts().completedRunCount, floorSize);
      for (let i = 0; i < floorSize; i++) assert.ok(store.getRun(`keep-${i}`));
    } finally {
      db.exec("DROP TRIGGER IF EXISTS reject_oldest_deletions");
      await manager.stop();
      applyFeatureFlagIntent({ kind: "flag", id, enabled: false });
    }
  });
}
